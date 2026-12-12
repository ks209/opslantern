'use strict';

/**
 * TLS certificate monitor.
 *
 * Every SSL_CHECK_INTERVAL_HOURS (default 6) a TLS handshake is made to each
 * unique https host:port in services.json - many services share a host, so
 * one check covers all of them - and the leaf certificate's expiry, issuer,
 * names and trust status are cached in memory.
 *
 * Results feed the normal alert engine as per-host pseudo-snapshots with id
 * "ssl:<host>" that carry only sslDaysLeft / sslTrusted. Certificate alerts
 * are therefore ordinary UI-editable rules: service rules see null on these
 * snapshots (and skip them), SSL rules see null on service snapshots.
 *
 * A handshake that fails outright (timeout, refused, DNS) leaves both metrics
 * null = "unknown", which never opens or resolves an alert - reachability is
 * the Service DOWN rule's job. "Trusted" means Node's bundled CA store accepts
 * the chain AND the certificate covers the hostname.
 */

const tls = require('tls');
const net = require('net');
const config = require('./config');
const logger = require('./logger');
const alertEngine = require('./alertEngine');
const { mapLimit } = require('./util');

const CHECK_CONCURRENCY = 6;
const DAY_MS = 86400000;
const BOOT_DELAY_MS = 5000;

/** Group services by https host:port. Non-https services can't be checked. */
function buildTargets(services) {
  const byKey = new Map();
  const skipped = [];
  for (const svc of services) {
    let url;
    try {
      url = new URL(svc.url);
    } catch {
      skipped.push({ id: svc.id, name: svc.name, reason: 'invalid URL' });
      continue;
    }
    if (url.protocol !== 'https:') {
      skipped.push({ id: svc.id, name: svc.name, reason: `${url.protocol.replace(':', '')} (no TLS)` });
      continue;
    }
    const host = url.hostname.replace(/^\[|\]$/g, ''); // IPv6 literals come bracketed
    const port = url.port ? Number(url.port) : 443;
    const key = port === 443 ? host : `${host}:${port}`;
    if (!byKey.has(key)) byKey.set(key, { id: `ssl:${key}`, name: key, host, port, services: [] });
    byKey.get(key).services.push({ id: svc.id, name: svc.name });
  }
  return { targets: [...byKey.values()], skipped };
}

let { targets, skipped } = buildTargets(config.services);

/* Latest check result per target id. */
const results = new Map();
let lastRunAt = null;
let nextRunAt = null;
let inFlight = null;
let timer = null;

function firstValue(v) {
  return Array.isArray(v) ? v[0] : v;
}

/** "DNS:a.com, DNS:*.b.com, IP Address:1.2.3.4" -> ['a.com', '*.b.com', '1.2.3.4'] */
function parseAltNames(san) {
  if (!san) return [];
  return String(san)
    .split(/,\s*/)
    .map((entry) => entry.replace(/^(DNS|IP Address):/, '').trim())
    .filter(Boolean);
}

/** One TLS handshake -> certificate facts, or { error } when no handshake happened. */
function inspect(target) {
  return new Promise((resolve) => {
    const started = Date.now();
    let socket = null;
    let done = false;
    let deadline = null;

    const finish = (fields) => {
      if (done) return;
      done = true;
      clearTimeout(deadline);
      if (socket) socket.destroy();
      resolve({ checkedAt: new Date().toISOString(), durationMs: Date.now() - started, ...fields });
    };

    // One hard deadline covers DNS + connect + handshake.
    deadline = setTimeout(
      () => finish({ error: `Timeout after ${config.sslCheckTimeoutMs}ms` }),
      config.sslCheckTimeoutMs
    );

    try {
      socket = tls.connect({
        host: target.host,
        port: target.port,
        servername: net.isIP(target.host) ? undefined : target.host, // SNI is not allowed for IPs
        rejectUnauthorized: false, // we want the cert even when it's bad - trust is reported, not enforced
      });
    } catch (err) {
      finish({ error: err.message });
      return;
    }

    socket.once('secureConnect', () => {
      const cert = socket.getPeerCertificate();
      if (!cert || !cert.valid_to) {
        finish({ error: 'Server presented no certificate' });
        return;
      }
      const validTo = new Date(cert.valid_to);
      finish({
        error: null,
        // authorized covers both chain verification and the hostname check.
        trusted: socket.authorized,
        authError: socket.authorized ? null : String(socket.authorizationError || 'verification failed'),
        daysLeft: Math.round(((validTo.getTime() - Date.now()) / DAY_MS) * 10) / 10,
        validFrom: new Date(cert.valid_from).toISOString(),
        validTo: validTo.toISOString(),
        subject: firstValue(cert.subject && cert.subject.CN) || null,
        issuer: firstValue(cert.issuer && (cert.issuer.O || cert.issuer.CN)) || null,
        altNames: parseAltNames(cert.subjectaltname),
        serialNumber: cert.serialNumber || null,
        fingerprint256: cert.fingerprint256 || null,
        protocol: socket.getProtocol(),
      });
    });

    socket.once('error', (err) => finish({ error: err.message }));
  });
}

/** Alert-engine view of one target: only the ssl* metrics, null when unknown. */
function toSnapshot(target, result) {
  const ok = result && !result.error;
  // An expired leaf is already covered by the sslDaysLeft rules - don't also
  // raise "not trusted" for it. (An expired intermediate still counts here.)
  const leafExpiredOnly = ok && result.authError === 'CERT_HAS_EXPIRED' && result.daysLeft <= 0;
  return {
    id: target.id,
    name: target.name,
    serviceNames: target.services.map((s) => s.name),
    sslDaysLeft: ok ? result.daysLeft : null,
    sslTrusted: ok ? (result.trusted || leafExpiredOnly ? 1 : 0) : null,
    sslValidTo: ok ? result.validTo : null,
    sslAuthError: ok ? result.authError : null,
  };
}

/** Check every host now. Concurrent callers share the in-flight run. */
function checkAll() {
  if (inFlight) return inFlight;
  inFlight = (async () => {
    const started = Date.now();
    await mapLimit(targets, CHECK_CONCURRENCY, async (target) => {
      const result = await inspect(target);
      if (!targets.some((t) => t.id === target.id)) return; // removed meanwhile
      results.set(target.id, result);
      if (result.error) logger.warn(`SSL check failed for ${target.name}: ${result.error}`);
      alertEngine.evaluate(toSnapshot(target, result));
    });
    lastRunAt = new Date().toISOString();

    const all = [...results.values()];
    const expiring = all.filter((r) => !r.error && r.daysLeft < 21).length;
    const untrusted = all.filter((r) => !r.error && !r.trusted).length;
    const failed = all.filter((r) => r.error).length;
    logger.info(
      `SSL check: ${targets.length} host(s) in ${Date.now() - started}ms - ` +
      `${expiring} expiring <21d, ${untrusted} untrusted, ${failed} unreachable`
    );
  })()
    .catch((err) => logger.error('SSL check run failed:', err.stack || err.message))
    .finally(() => { inFlight = null; });
  return inFlight;
}

/**
 * Re-run alert rules against the cached results without any network calls.
 * The rules API calls this after an ssl* rule changes so a new threshold
 * applies immediately instead of at the next scheduled check.
 */
function reevaluate() {
  for (const target of targets) {
    const result = results.get(target.id);
    if (result) alertEngine.evaluate(toSnapshot(target, result));
  }
}

/** Worst first: unreachable, untrusted, then soonest expiry; unchecked last. */
function sortRank(row) {
  if (row.pending) return [3, 0];
  if (row.error) return [0, 0];
  if (!row.trusted) return [1, row.daysLeft];
  return [2, row.daysLeft];
}

function getStatus() {
  const certificates = targets.map((target) => ({
    id: target.id,
    host: target.name,
    services: target.services,
    ...(results.get(target.id) || { pending: true }),
  }));
  certificates.sort((a, b) => {
    const [ra, da] = sortRank(a);
    const [rb, dbb] = sortRank(b);
    return ra - rb || da - dbb || a.host.localeCompare(b.host);
  });
  return {
    checkedAt: lastRunAt,
    nextCheckAt: nextRunAt,
    checking: !!inFlight,
    intervalHours: config.sslCheckIntervalHours,
    certificates,
    skipped,
  };
}

/** Alert ids used by SSL snapshots - kept out of orphan cleanup at boot. */
function targetIds() {
  return targets.map((t) => t.id);
}

function scheduleNext(delayMs) {
  nextRunAt = new Date(Date.now() + delayMs).toISOString();
  timer = setTimeout(async () => {
    const mine = timer;
    await checkAll();
    if (timer !== mine) return; // stopped or restarted meanwhile
    scheduleNext(config.sslCheckIntervalHours * 3600e3);
  }, delayMs);
  if (timer.unref) timer.unref();
}

function start() {
  if (!targets.length) {
    logger.info('SSL monitor: no https services configured - nothing to check');
    return;
  }
  logger.info(
    `SSL monitor: ${targets.length} host(s) every ${config.sslCheckIntervalHours}h` +
    (skipped.length ? ` (${skipped.length} non-https service(s) skipped)` : '')
  );
  scheduleNext(BOOT_DELAY_MS);
}

function stop() {
  if (timer) clearTimeout(timer);
  timer = null;
  nextRunAt = null;
}

/** Follow a configuration reload; re-checks only when the set of hosts changed. */
function sync() {
  const before = targetIds().sort().join();
  ({ targets, skipped } = buildTargets(config.services));
  const ids = new Set(targetIds());
  for (const id of results.keys()) if (!ids.has(id)) results.delete(id);
  if ([...ids].sort().join() === before) return;
  stop();
  start();
}

module.exports = { sync, start, stop, checkAll, reevaluate, getStatus, targetIds };
