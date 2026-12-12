'use strict';

/**
 * Domain registration expiry monitor.
 *
 * A certificate check can't see this: if the domain registration lapses, every
 * host under it stops resolving at once, and a whole fleet often sits under
 * one name. Registrars email the account owner, which is exactly the
 * mailbox nobody reads, so we check it ourselves.
 *
 * The registrable domain of every monitored service is derived from
 * services.json ("pay.example.com" -> "example.com"); DOMAINS can add or
 * replace that list. Each domain is looked up once a day over RDAP (the JSON
 * successor to WHOIS) via RDAP_BASE_URL, which defaults to rdap.org - a
 * redirector to whichever registry is authoritative for the TLD.
 *
 * Results feed the alert engine as pseudo-snapshots with id "domain:<name>"
 * carrying only domainDaysLeft, the same arrangement as src/sslMonitor.js and
 * src/probes.js. A failed lookup leaves the metric null ("unknown"), which
 * never opens or resolves an alert.
 */

const config = require('./config');
const logger = require('./logger');
const actuator = require('./actuator');
const alertEngine = require('./alertEngine');
const { mapLimit } = require('./util');

const CHECK_CONCURRENCY = 2;   // registry RDAP endpoints are rate limited
const BOOT_DELAY_MS = 20000;   // let polling and cert checks settle first
const DAY_MS = 86400000;

const domains = config.domains; // changed in place by config.reload()

/* Latest lookup per domain name. */
const results = new Map();
let lastRunAt = null;
let nextRunAt = null;
let inFlight = null;
let timer = null;

/** Pull the registrar's display name out of the RDAP entity vCard. */
function registrarName(doc) {
  const entities = Array.isArray(doc.entities) ? doc.entities : [];
  const registrar = entities.find((e) => Array.isArray(e.roles) && e.roles.includes('registrar'));
  if (!registrar) return null;
  const vcard = Array.isArray(registrar.vcardArray) ? registrar.vcardArray[1] : null;
  const fn = Array.isArray(vcard) ? vcard.find((field) => field[0] === 'fn') : null;
  return (fn && fn[3]) || null;
}

function eventDate(doc, action) {
  const events = Array.isArray(doc.events) ? doc.events : [];
  const event = events.find((e) => String(e.eventAction || '').toLowerCase() === action);
  return event && event.eventDate ? event.eventDate : null;
}

/** One RDAP lookup. Never rejects; failures come back as { error }. */
async function lookup(domain) {
  const url = `${config.rdapBaseUrl.replace(/\/+$/, '')}/${encodeURIComponent(domain.name)}`;
  try {
    const doc = await actuator.fetchJson(url, {
      // rdap.org sits behind a CDN that 403s requests with no User-Agent.
      headers: { Accept: 'application/rdap+json', 'User-Agent': 'ops-dashboard-domain-monitor' },
      timeoutMs: config.domainCheckTimeoutMs,
      retries: 1,
    });
    const expiration = eventDate(doc, 'expiration');
    if (!expiration) {
      return { checkedAt: new Date().toISOString(), error: 'RDAP response has no expiration date' };
    }
    const expiresAt = new Date(expiration);
    if (Number.isNaN(expiresAt.getTime())) {
      return { checkedAt: new Date().toISOString(), error: `Unparseable expiration date "${expiration}"` };
    }
    return {
      checkedAt: new Date().toISOString(),
      error: null,
      daysLeft: Math.round(((expiresAt.getTime() - Date.now()) / DAY_MS) * 10) / 10,
      expiresAt: expiresAt.toISOString(),
      registeredAt: eventDate(doc, 'registration'),
      lastChangedAt: eventDate(doc, 'last changed'),
      registrar: registrarName(doc),
      statuses: Array.isArray(doc.status) ? doc.status : [],
      nameservers: Array.isArray(doc.nameservers)
        ? doc.nameservers.map((ns) => ns.ldhName).filter(Boolean)
        : [],
    };
  } catch (err) {
    const reason = err.status === 404
      ? `RDAP has no record for ${domain.name}`
      : err.status === 429
        ? 'RDAP rate limit (429) - will retry on the next run'
        : err.message;
    return { checkedAt: new Date().toISOString(), error: reason };
  }
}

/** Alert-engine view: only domainDaysLeft, null when the lookup failed. */
function toSnapshot(domain, result) {
  const ok = result && !result.error;
  return {
    id: `domain:${domain.name}`,
    name: domain.name,
    domainDaysLeft: ok ? result.daysLeft : null,
    domainExpiresAt: ok ? result.expiresAt : null,
    domainHostCount: domain.hosts.length,
    domainServiceCount: domain.serviceCount,
  };
}

/** Look up every domain now. Concurrent callers share the in-flight run. */
function checkAll() {
  if (inFlight) return inFlight;
  inFlight = (async () => {
    await mapLimit(domains, CHECK_CONCURRENCY, async (domain) => {
      const result = await lookup(domain);
      if (!domains.some((d) => d.name === domain.name)) return; // removed meanwhile
      results.set(domain.name, result);
      if (result.error) logger.warn(`Domain lookup failed for ${domain.name}: ${result.error}`);
      alertEngine.evaluate(toSnapshot(domain, result));
    });
    lastRunAt = new Date().toISOString();
    const summary = domains
      .map((d) => {
        const r = results.get(d.name);
        return `${d.name}: ${r && !r.error ? `${Math.floor(r.daysLeft)}d` : 'unknown'}`;
      })
      .join(', ');
    logger.info(`Domain check: ${summary}`);
  })()
    .catch((err) => logger.error('Domain check run failed:', err.stack || err.message))
    .finally(() => { inFlight = null; });
  return inFlight;
}

/** Re-apply the current rules to the cached results (no network calls). */
function reevaluate() {
  for (const domain of domains) {
    const result = results.get(domain.name);
    if (result) alertEngine.evaluate(toSnapshot(domain, result));
  }
}

function getStatus() {
  const rows = domains.map((domain) => ({
    name: domain.name,
    hosts: domain.hosts,
    serviceCount: domain.serviceCount,
    ...(results.get(domain.name) || { pending: true }),
  }));
  // Soonest expiry first; failed lookups above everything.
  rows.sort((a, b) => {
    const rank = (row) => (row.pending ? 2 : row.error ? 0 : 1);
    return rank(a) - rank(b) || (a.daysLeft || 0) - (b.daysLeft || 0) || a.name.localeCompare(b.name);
  });
  return {
    checkedAt: lastRunAt,
    nextCheckAt: nextRunAt,
    checking: !!inFlight,
    intervalHours: config.domainCheckIntervalHours,
    source: config.rdapBaseUrl,
    domains: rows,
  };
}

/** Alert ids used by domain snapshots - kept out of orphan cleanup at boot. */
function targetIds() {
  return domains.map((d) => `domain:${d.name}`);
}

function scheduleNext(delayMs) {
  nextRunAt = new Date(Date.now() + delayMs).toISOString();
  timer = setTimeout(async () => {
    const mine = timer;
    await checkAll();
    if (timer !== mine) return; // stopped or restarted meanwhile
    scheduleNext(config.domainCheckIntervalHours * 3600e3);
  }, delayMs);
  if (timer.unref) timer.unref();
}

function start() {
  if (!domains.length) {
    logger.info('Domain monitor: no registrable domains found - nothing to check');
    return;
  }
  logger.info(
    `Domain monitor: ${domains.map((d) => d.name).join(', ')} ` +
    `every ${config.domainCheckIntervalHours}h via ${config.rdapBaseUrl}`
  );
  scheduleNext(BOOT_DELAY_MS);
}

function stop() {
  if (timer) clearTimeout(timer);
  timer = null;
  nextRunAt = null;
}

let checkedNames = domains.map((d) => d.name).join();

/** Follow a configuration reload; registries are rate limited, so only look up on a real change. */
function sync() {
  const names = domains.map((d) => d.name).join();
  for (const name of results.keys()) if (!domains.some((d) => d.name === name)) results.delete(name);
  if (names === checkedNames) return;
  checkedNames = names;
  stop();
  start();
}

module.exports = { sync, start, stop, checkAll, reevaluate, getStatus, targetIds };
