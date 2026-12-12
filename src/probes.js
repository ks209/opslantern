'use strict';

/**
 * Synthetic endpoint probes.
 *
 * The poller asks each service's own actuator whether it is healthy. A probe
 * asks the question a client would: it calls a real URL through DNS, the load
 * balancer and TLS, checks the HTTP status (and optionally the body), and
 * times each phase separately - DNS, TCP, TLS, server wait (time to first
 * byte), download. That is how a 502 from the ingress, a slow TLS handshake
 * or a DNS problem shows up even while /actuator/health still says UP.
 *
 * Probes are defined in probes.json (see probes.example.json); with no file
 * there are no probes and nothing runs. Only GET and HEAD are allowed - a
 * monitor must never POST to production.
 *
 * Results feed the alert engine as pseudo-snapshots with id "probe:<id>"
 * carrying only probeOk / probeMs / probeTtfbMs, the same arrangement as
 * src/sslMonitor.js. A single failed request reports "unknown" rather than a
 * failure: probeOk only flips to 0 after PROBE_FAILURES_TO_ALERT consecutive
 * failures, so one dropped packet doesn't page anyone.
 */

const http = require('http');
const https = require('https');
const config = require('./config');
const logger = require('./logger');
const alertEngine = require('./alertEngine');
const { mapLimit } = require('./util');

const RUN_CONCURRENCY = 5;
const BOOT_DELAY_MS = 8000;
const HISTORY_POINTS = 60;      // recent results kept per probe (for the UI strip)
const MAX_BODY_BYTES = 65536;   // only this much body is kept for expectBody checks

const probes = config.probes; // changed in place by config.reload()

/* Latest result + recent history + consecutive failure count, per probe id. */
const latest = new Map();
const history = new Map();
const failures = new Map();

let lastRunAt = null;
let inFlight = null;
let timer = null;

/** Per-phase durations in ms; a phase that didn't happen (no DNS, no TLS) is null. */
function phases(marks, t0, endedAt) {
  const { lookup, connect, secure, firstByte } = marks;
  const connectStart = lookup || t0;
  const waitStart = secure || connect || t0;
  return {
    dnsMs: lookup ? lookup - t0 : null,
    tcpMs: connect ? connect - connectStart : null,
    tlsMs: secure && connect ? secure - connect : null,
    waitMs: firstByte ? firstByte - waitStart : null,
    downloadMs: firstByte ? endedAt - firstByte : null,
    ttfbMs: firstByte ? firstByte - t0 : null,
  };
}

/** Did the response match what the probe expects? */
function verify(probe, status, body) {
  if (!probe.expectStatus.includes(status)) {
    return { ok: false, reason: `HTTP ${status} (expected ${probe.expectStatus.join('/')})` };
  }
  if (probe.expectBody && !body.includes(probe.expectBody)) {
    return { ok: false, reason: `response body does not contain "${probe.expectBody}"` };
  }
  return { ok: true, reason: null };
}

/** One request with a per-phase timing breakdown. Never rejects. */
function execute(probe) {
  return new Promise((resolve) => {
    const url = new URL(probe.url);
    const lib = url.protocol === 'https:' ? https : http;
    const timeoutMs = probe.timeoutMs || config.probeTimeoutMs;
    const t0 = Date.now();
    const marks = {};
    let req = null;
    let done = false;

    const finish = (fields) => {
      if (done) return;
      done = true;
      clearTimeout(deadline);
      if (req) req.destroy();
      const endedAt = Date.now();
      resolve({
        checkedAt: new Date(t0).toISOString(),
        totalMs: endedAt - t0,
        ...phases(marks, t0, endedAt),
        ...fields,
      });
    };

    // One deadline for the whole request, including DNS and the body.
    const deadline = setTimeout(
      () => finish({ ok: false, error: `Timeout after ${timeoutMs}ms` }),
      timeoutMs
    );

    try {
      req = lib.request(
        url,
        {
          method: probe.method,
          headers: { 'User-Agent': 'ops-dashboard-probe', ...probe.headers },
          agent: false, // a fresh socket every time, so the timings are real
        },
        (res) => {
          marks.firstByte = Date.now();
          let bytes = 0;
          const chunks = [];
          let kept = 0;
          res.on('data', (chunk) => {
            bytes += chunk.length;
            if (kept < MAX_BODY_BYTES) {
              chunks.push(chunk);
              kept += chunk.length;
            }
          });
          res.on('end', () => {
            const body = probe.expectBody ? Buffer.concat(chunks).toString('utf8') : '';
            finish({
              error: null,
              status: res.statusCode,
              bytes,
              redirectTo: res.headers.location || null,
              ...verify(probe, res.statusCode, body),
            });
          });
          res.on('error', (err) => finish({ ok: false, error: err.message }));
        }
      );
    } catch (err) {
      finish({ ok: false, error: err.message });
      return;
    }

    req.on('socket', (socket) => {
      socket.once('lookup', () => { marks.lookup = Date.now(); });
      socket.once('connect', () => { marks.connect = Date.now(); });
      socket.once('secureConnect', () => { marks.secure = Date.now(); });
    });
    req.on('error', (err) => finish({ ok: false, error: err.message }));
    req.end();
  });
}

/**
 * Alert-engine view of one probe. probeOk stays null until a failure has
 * repeated PROBE_FAILURES_TO_ALERT times - null means "unknown", which never
 * opens or resolves an alert, so a single blip is ignored.
 */
function toSnapshot(probe, result) {
  const failed = failures.get(probe.id) || 0;
  const confirmed = failed >= config.probeFailuresToAlert;
  return {
    id: `probe:${probe.id}`,
    name: probe.name,
    probeOk: result.ok ? 1 : confirmed ? 0 : null,
    probeMs: result.ok ? result.totalMs : null,       // latency of failed requests is meaningless
    probeTtfbMs: result.ok ? result.ttfbMs : null,
    probeUrl: probe.url,
    probeReason: result.error || result.reason || null,
    probeFailures: failed,
  };
}

function record(probe, result) {
  latest.set(probe.id, result);
  failures.set(probe.id, result.ok ? 0 : (failures.get(probe.id) || 0) + 1);

  const points = history.get(probe.id) || [];
  points.push({ t: Date.parse(result.checkedAt), ok: !!result.ok, totalMs: result.totalMs });
  if (points.length > HISTORY_POINTS) points.shift();
  history.set(probe.id, points);
}

/** Run every probe now. Concurrent callers share the in-flight run. */
function runAll() {
  if (inFlight) return inFlight;
  inFlight = (async () => {
    const started = Date.now();
    await mapLimit(probes, RUN_CONCURRENCY, async (probe) => {
      const result = await execute(probe);
      if (!probes.includes(probe)) return; // edited or removed while running
      record(probe, result);
      if (!result.ok) {
        logger.warn(
          `Probe "${probe.name}" failed (${failures.get(probe.id)}x): ` +
          `${result.error || result.reason} [${probe.url}]`
        );
      }
      alertEngine.evaluate(toSnapshot(probe, result));
    });
    lastRunAt = new Date().toISOString();
    const failing = [...latest.values()].filter((r) => !r.ok).length;
    logger.debug(`Probes: ${probes.length} run in ${Date.now() - started}ms - ${failing} failing`);
  })()
    .catch((err) => logger.error('Probe run failed:', err.stack || err.message))
    .finally(() => { inFlight = null; });
  return inFlight;
}

/** Re-apply the current rules to the cached results (no network calls). */
function reevaluate() {
  for (const probe of probes) {
    const result = latest.get(probe.id);
    if (result) alertEngine.evaluate(toSnapshot(probe, result));
  }
}

function getStatus() {
  const rows = probes.map((probe) => {
    const points = history.get(probe.id) || [];
    const okCount = points.filter((p) => p.ok).length;
    return {
      id: probe.id,
      name: probe.name,
      url: probe.url,
      method: probe.method,
      service: probe.service,
      expectStatus: probe.expectStatus,
      expectBody: probe.expectBody,
      consecutiveFailures: failures.get(probe.id) || 0,
      history: points,
      recentOk: okCount,
      recentTotal: points.length,
      result: latest.get(probe.id) || null,
    };
  });
  // Failing first, then slowest, so the table opens on what needs attention.
  rows.sort((a, b) => {
    const fa = a.result && !a.result.ok ? 0 : 1;
    const fb = b.result && !b.result.ok ? 0 : 1;
    if (fa !== fb) return fa - fb;
    return (b.result ? b.result.totalMs : -1) - (a.result ? a.result.totalMs : -1);
  });
  return {
    lastRunAt,
    running: !!inFlight,
    intervalMs: config.probeIntervalMs,
    failuresToAlert: config.probeFailuresToAlert,
    probes: rows,
  };
}

/** Alert ids used by probe snapshots - kept out of orphan cleanup at boot. */
function targetIds() {
  return probes.map((p) => `probe:${p.id}`);
}

function start() {
  if (!probes.length) {
    logger.info('Endpoint probes: none configured (add them on the Endpoints page)');
    return;
  }
  logger.info(
    `Endpoint probes: ${probes.length} every ${Math.round(config.probeIntervalMs / 1000)}s ` +
    `(alert after ${config.probeFailuresToAlert} consecutive failures)`
  );
  const bootTimer = setTimeout(runAll, BOOT_DELAY_MS);
  if (bootTimer.unref) bootTimer.unref();
  timer = setInterval(runAll, config.probeIntervalMs);
  if (timer.unref) timer.unref();
}

function stop() {
  if (timer) clearInterval(timer);
  timer = null;
}

/** What a probe's results depend on; a change in any of it starts over. */
const fingerprint = (probe) => JSON.stringify({ ...probe, index: 0, name: '' });
let known = new Map(probes.map((p) => [p.id, fingerprint(p)]));

/** Follow a configuration reload. */
function sync() {
  const next = new Map(probes.map((p) => [p.id, fingerprint(p)]));
  for (const [id, before] of known) {
    if (next.get(id) === before) continue;
    for (const map of [latest, history, failures]) map.delete(id);
  }
  const changed = JSON.stringify([...known]) !== JSON.stringify([...next]);
  known = next;
  if (!changed) return;
  stop();
  start();
}

module.exports = { sync, execute, start, stop, runAll, reevaluate, getStatus, targetIds };
