'use strict';

/**
 * Daily ops digest -> Google Chat.
 *
 * When DIGEST_TIME (HH:MM, server-local time) and a Google Chat webhook are both
 * set, one summary message is posted per day: fleet status, services that are
 * currently down/degraded, the last 24h of alerts, and the busiest services.
 *
 * The Alerts page also has a "Send digest now" button (POST /api/digest/send)
 * for testing the format without waiting for the schedule.
 */

const config = require('./config');
const logger = require('./logger');
const db = require('./db');
const poller = require('./poller');
const notifier = require('./notifier');
const sslMonitor = require('./sslMonitor');
const probeMonitor = require('./probes');
const domainMonitor = require('./domainMonitor');
const healthComponents = require('./healthComponents');
const slo = require('./slo');

/* Domains expiring within this many days are called out in the digest. */
const DOMAIN_DIGEST_DAYS = 60;

/* Certificates expiring within this many days are listed in the digest
   (Let's Encrypt renews at 30d left, so <21d means renewal is overdue). */
const SSL_DIGEST_DAYS = 21;

let timer = null;

function fmtNum(n, digits = 0) {
  return n == null || !Number.isFinite(n) ? '—' : Number(n).toFixed(digits);
}

/** Compose the digest text (GChat markdown: *bold*, _italic_). */
function buildDigest() {
  const snapshots = poller.getSnapshots();
  const traffic = poller.getTraffic().summary;

  const counts = { UP: 0, DEGRADED: 0, DOWN: 0, UNKNOWN: 0 };
  for (const s of snapshots) counts[s.status] = (counts[s.status] || 0) + 1;

  const lines = [];
  const today = new Date().toLocaleDateString(undefined, {
    weekday: 'short', day: 'numeric', month: 'short', year: 'numeric',
  });
  const allUp = counts.UP === snapshots.length;
  lines.push(`📋 *Daily Ops Digest* — ${today}`);
  lines.push(
    `All services: ${allUp ? '✅' : '⚠️'} ${counts.UP}/${snapshots.length} UP` +
    (counts.DEGRADED ? ` · ${counts.DEGRADED} DEGRADED` : '') +
    (counts.DOWN ? ` · ${counts.DOWN} DOWN` : '') +
    (counts.UNKNOWN ? ` · ${counts.UNKNOWN} UNKNOWN` : '')
  );

  // Problem services first - these are what the reader acts on.
  const problems = snapshots.filter((s) => s.status === 'DOWN' || s.status === 'DEGRADED');
  for (const s of problems.slice(0, 10)) {
    lines.push(`${s.status === 'DOWN' ? '🔴' : '🟠'} ${s.name} is ${s.status}${s.lastError ? ` (${s.lastError})` : ''}`);
  }
  if (problems.length > 10) lines.push(`…and ${problems.length - 10} more`);

  // Availability over the last 24h and restarts/deploys since yesterday.
  try {
    const day = slo.report('24h');
    if (day.overall.availability != null) {
      const below = day.services.filter((s) => s.availability != null && s.availability < day.target);
      lines.push(
        `Availability (24h): ${day.overall.availability.toFixed(3)}% (target ${day.target}%)` +
        (below.length ? ` · below target: ${below.slice(0, 5).map((s) => s.name).join(', ')}${below.length > 5 ? '…' : ''}` : '')
      );
    }
    const events = db.listServiceEvents(Date.now() - 86400000);
    const deploys = events.filter((e) => e.kind === 'deploy').length;
    if (events.length) lines.push(`Deploys (24h): ${deploys} · other restarts: ${events.length - deploys}`);
  } catch (err) {
    logger.debug(`Digest SLO section skipped: ${err.message}`);
  }

  // Alerts opened in the last 24h.
  const since = new Date(Date.now() - 86400000).toISOString();
  const alerts = db.listAlertsSince(since);
  if (alerts.length === 0) {
    lines.push('Alerts (24h): none 🎉');
  } else {
    const bySeverity = {};
    const byService = new Map();
    for (const a of alerts) {
      bySeverity[a.severity] = (bySeverity[a.severity] || 0) + 1;
      byService.set(a.service_name, (byService.get(a.service_name) || 0) + 1);
    }
    const sevText = ['critical', 'serious', 'warning']
      .filter((s) => bySeverity[s])
      .map((s) => `${bySeverity[s]} ${s}`)
      .join(', ');
    const noisiest = [...byService.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3)
      .map(([name, n]) => `${name} (${n})`)
      .join(', ');
    const stillActive = alerts.filter((a) => a.status === 'ACTIVE').length;
    lines.push(
      `Alerts (24h): ${alerts.length} opened (${sevText})` +
      (stillActive ? ` — *${stillActive} still active*` : '')
    );
    lines.push(`Noisiest: ${noisiest}`);
  }

  // Certificates - only once the first check has finished.
  const ssl = sslMonitor.getStatus();
  if (ssl.checkedAt) {
    const checked = ssl.certificates.filter((c) => !c.pending && !c.error);
    const expiring = checked.filter((c) => c.daysLeft < SSL_DIGEST_DAYS).sort((a, b) => a.daysLeft - b.daysLeft);
    const untrusted = checked.filter((c) => !c.trusted && c.daysLeft > 0); // expired ones are listed above
    const unreachable = ssl.certificates.filter((c) => c.error).length;
    if (!expiring.length && !untrusted.length) {
      lines.push(`Certificates: ✅ ${checked.length} host(s), none expiring within ${SSL_DIGEST_DAYS}d` +
        (unreachable ? ` · ${unreachable} unreachable` : ''));
    }
    if (expiring.length) {
      const list = expiring.slice(0, 5)
        .map((c) => `${c.host} (${c.daysLeft <= 0 ? 'EXPIRED' : `${Math.floor(c.daysLeft)}d`})`)
        .join(', ');
      lines.push(`🔒 Certs expiring <${SSL_DIGEST_DAYS}d: ${list}${expiring.length > 5 ? ` …and ${expiring.length - 5} more` : ''}`);
    }
    if (untrusted.length) {
      const list = untrusted.slice(0, 5).map((c) => `${c.host} (${c.authError})`).join(', ');
      lines.push(`🔒 Untrusted certs: ${list}${untrusted.length > 5 ? ` …and ${untrusted.length - 5} more` : ''}`);
    }
  }

  // Dependencies that are DOWN right now (db/redis/kafka/disk/...).
  const deps = healthComponents.getStatus();
  if (deps.downCount) {
    const list = deps.components
      .filter((c) => c.up === 0)
      .slice(0, 6)
      .map((c) => `${c.serviceName}/${c.path}`)
      .join(', ');
    lines.push(
      `🔌 Dependencies DOWN: ${list}` +
      (deps.downCount > 6 ? ` …and ${deps.downCount - 6} more` : '') +
      ` (${deps.servicesAffected} service(s) affected)`
    );
  }

  // Domains - only call them out when something needs doing.
  const domainStatus = domainMonitor.getStatus();
  if (domainStatus.checkedAt) {
    const expiring = domainStatus.domains
      .filter((d) => !d.error && !d.pending && d.daysLeft < DOMAIN_DIGEST_DAYS)
      .sort((a, b) => a.daysLeft - b.daysLeft);
    if (expiring.length) {
      const list = expiring
        .map((d) => `${d.name} (${d.daysLeft <= 0 ? 'EXPIRED' : `${Math.floor(d.daysLeft)}d`})`)
        .join(', ');
      lines.push(`🌍 Domain registration expiring: ${list}`);
    }
  }

  // Endpoint probes - only once the first run has finished.
  const probeStatus = probeMonitor.getStatus();
  if (probeStatus.lastRunAt && probeStatus.probes.length) {
    const rows = probeStatus.probes.filter((p) => p.result);
    const failing = rows.filter((p) => !p.result.ok);
    const slowest = rows.filter((p) => p.result.ok).sort((a, b) => b.result.totalMs - a.result.totalMs)[0];
    if (failing.length) {
      const list = failing.slice(0, 5)
        .map((p) => `${p.name} (${p.result.error || p.result.reason})`)
        .join(', ');
      lines.push(`🌐 Probes failing: ${list}${failing.length > 5 ? ` …and ${failing.length - 5} more` : ''}`);
    } else {
      lines.push(
        `Probes: ✅ ${rows.length}/${rows.length} ok` +
        (slowest ? ` · slowest ${slowest.name} ${fmtNum(slowest.result.totalMs, 0)} ms` : '')
      );
    }
  }

  // Traffic headline + busiest services right now.
  lines.push(
    `Traffic: ${fmtNum(traffic.currentRps, 1)} rps now · peak ${fmtNum(traffic.peakRps, 1)} rps · ` +
    `avg ${fmtNum(traffic.avgMs, 0)} ms · errors ${fmtNum(traffic.errorPercent, 2)}%`
  );
  const topRps = snapshots
    .filter((s) => s.rps != null)
    .sort((a, b) => b.rps - a.rps)
    .slice(0, 3)
    .map((s) => `${s.name} ${fmtNum(s.rps, 1)}/s`)
    .join(', ');
  if (topRps) lines.push(`Busiest: ${topRps}`);

  return lines.join('\n');
}

/** Build and post the digest. Throws when the webhook is missing/unreachable. */
async function sendNow() {
  const text = buildDigest();
  await notifier.send(text);
  logger.info('Daily digest sent to Google Chat');
  return text;
}

/** ms until the next occurrence of HH:MM local time. */
function msUntil(hhmm) {
  const [hh, mm] = hhmm.split(':').map(Number);
  const next = new Date();
  next.setHours(hh, mm, 0, 0);
  if (next.getTime() <= Date.now()) next.setDate(next.getDate() + 1);
  return next.getTime() - Date.now();
}

function scheduleNext() {
  const delay = msUntil(config.digestTime);
  timer = setTimeout(async () => {
    try {
      // Checked here, not at boot: the webhook can be added while running.
      if (notifier.isConfigured()) await sendNow();
      else logger.warn('Daily digest skipped: no Google Chat webhook is configured');
    } catch (err) {
      logger.error('Daily digest failed:', err.message);
    }
    scheduleNext(); // re-compute from the clock each day (handles DST)
  }, delay);
  if (timer.unref) timer.unref();
}

function start() {
  if (!config.digestTime) return;
  logger.info(`Daily digest scheduled for ${config.digestTime} (server time)`);
  scheduleNext();
}

function stop() {
  if (timer) clearTimeout(timer);
  timer = null;
}

module.exports = { start, stop, sendNow, buildDigest };
