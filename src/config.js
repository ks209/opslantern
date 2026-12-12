'use strict';

/**
 * Central configuration loader.
 *
 * - Environment variables come from the process environment / .env (loaded in server.js).
 * - The list of monitored services comes from services.json in the project root.
 * - Alert rules come from alert-rules.json (optional; built-in defaults otherwise).
 *
 * Everything is validated up front so a misconfigured deployment fails fast
 * with a clear message instead of misbehaving at runtime.
 */

const fs = require('fs');
const path = require('path');
const logger = require('./logger');
const { slugify, registrableDomain, groupFromUrl } = require('./hostnames');

const ROOT = path.join(__dirname, '..');

function readJsonFile(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    if (fallback !== undefined) {
      logger.warn(`Could not read ${path.basename(file)} (${err.message}) - using built-in defaults`);
      return fallback;
    }
    throw new Error(`Failed to read required config file ${file}: ${err.message}`);
  }
}

// SERVICES_FILE / PROBES_FILE let staging/test deployments point at other lists.
const servicesFile = process.env.SERVICES_FILE
  ? path.resolve(ROOT, process.env.SERVICES_FILE)
  : path.join(ROOT, 'services.json');
const probesFile = process.env.PROBES_FILE
  ? path.resolve(ROOT, process.env.PROBES_FILE)
  : path.join(ROOT, 'probes.json');

/**
 * No file yet is a fresh install: start empty, services are added from the
 * Endpoints page. A file that exists but is broken still fails fast.
 */
function loadServices() {
  if (!fs.existsSync(servicesFile)) {
    logger.warn(`${servicesFile} not found - starting with no services. Add them on the Endpoints page.`);
    return [];
  }
  return parseServices(readJsonFile(servicesFile));
}

function parseServices(raw) {
  if (!Array.isArray(raw)) {
    throw new Error('services.json must be a JSON array of { "name", "url" } objects');
  }
  const seen = new Set();
  const services = raw.map((svc, i) => {
    if (!svc || typeof svc.name !== 'string' || typeof svc.url !== 'string') {
      throw new Error(`services.json entry #${i + 1} must have string "name" and "url" fields`);
    }
    // Ensure IDs stay unique even if two services share a display name.
    const base = slugify(svc.name) || `service-${i + 1}`;
    let id = base;
    let n = 2;
    while (seen.has(id)) id = `${base}-${n++}`;
    seen.add(id);
    return {
      id,
      name: svc.name,
      url: svc.url.replace(/\/+$/, ''), // strip trailing slashes
      environment: typeof svc.environment === 'string' ? svc.environment : 'default',
      // Optional "group" in services.json; otherwise derived from the host
      // (src/hostnames.js groupFromUrl) so grouping works with no config edit.
      group: typeof svc.group === 'string' && svc.group.trim() ? svc.group.trim() : groupFromUrl(svc.url),
      groupIsSet: typeof svc.group === 'string' && !!svc.group.trim(),
    };
  });
  for (const svc of services) svc.groupId = slugify(svc.group) || 'other';
  return services;
}

/** Group list in services.json order: { id, name, serviceIds }. */
function buildGroups(services) {
  const byId = new Map();
  for (const svc of services) {
    if (!byId.has(svc.groupId)) byId.set(svc.groupId, { id: svc.groupId, name: svc.group, serviceIds: [] });
    byId.get(svc.groupId).serviceIds.push(svc.id);
  }
  return [...byId.values()];
}

/**
 * Registrable domains behind the monitored services, for the RDAP expiry
 * checks in src/domainMonitor.js. DOMAINS (comma-separated) replaces the
 * derived list when set - useful to add a domain that has no service yet.
 */
function loadDomains(services) {
  const byName = new Map();
  const add = (name, host, serviceId) => {
    if (!byName.has(name)) byName.set(name, { name, hosts: new Set(), services: new Set() });
    const entry = byName.get(name);
    if (host) entry.hosts.add(host);
    if (serviceId) entry.services.add(serviceId);
  };

  for (const svc of services) {
    let host;
    try {
      host = new URL(svc.url).hostname;
    } catch {
      continue;
    }
    const domain = registrableDomain(host);
    if (domain) add(domain, host.toLowerCase(), svc.id);
  }

  const override = String(process.env.DOMAINS || '')
    .split(',')
    .map((d) => d.trim().toLowerCase())
    .filter(Boolean);
  if (override.length) {
    byName.clear();
    for (const name of override) add(name, null, null);
  }

  return [...byName.values()].map((entry) => ({
    name: entry.name,
    hosts: [...entry.hosts].sort(),
    serviceCount: entry.services.size,
  }));
}

const PROBE_METHODS = new Set(['GET', 'HEAD']);

/**
 * probes.json (optional): synthetic endpoint checks run through DNS/LB/TLS by
 * src/probes.js. Only GET/HEAD are accepted - a monitor must never POST to
 * production. An invalid entry is skipped with a warning rather than failing
 * boot, so one bad probe can't take the dashboard down.
 */
function loadProbes(services) {
  if (!fs.existsSync(probesFile)) return [];
  return parseProbes(readJsonFile(probesFile, []), services);
}

function parseProbes(raw, services) {
  if (!Array.isArray(raw)) {
    logger.warn('probes.json is not an array - no endpoint probes loaded');
    return [];
  }
  const serviceIds = new Set(services.map((s) => s.id));
  const seen = new Set();
  const probes = [];
  for (const [i, entry] of raw.entries()) {
    const label = entry && entry.name ? `"${entry.name}"` : `#${i + 1}`;
    if (!entry || typeof entry.name !== 'string' || typeof entry.url !== 'string') {
      logger.warn(`Skipping probe ${label}: "name" and "url" are required`);
      continue;
    }
    let url;
    try {
      url = new URL(entry.url);
    } catch {
      logger.warn(`Skipping probe ${label}: "${entry.url}" is not a valid URL`);
      continue;
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      logger.warn(`Skipping probe ${label}: only http/https URLs can be probed`);
      continue;
    }
    const method = String(entry.method || 'GET').toUpperCase();
    if (!PROBE_METHODS.has(method)) {
      logger.warn(`Skipping probe ${label}: method ${method} is not allowed (GET/HEAD only)`);
      continue;
    }
    const expectStatus = Array.isArray(entry.expectStatus) && entry.expectStatus.length
      ? entry.expectStatus.map(Number).filter((n) => Number.isInteger(n) && n >= 100 && n <= 599)
      : [200];
    if (!expectStatus.length) {
      logger.warn(`Skipping probe ${label}: "expectStatus" has no valid HTTP status codes`);
      continue;
    }
    if (entry.service && !serviceIds.has(entry.service)) {
      logger.warn(`Probe ${label} references unknown service "${entry.service}" - link ignored`);
    }
    const base = slugify(entry.name) || `probe-${i + 1}`;
    let id = base;
    let n = 2;
    while (seen.has(id)) id = `${base}-${n++}`;
    seen.add(id);
    probes.push({
      id,
      index: i, // position in probes.json (skipped entries leave gaps)
      name: entry.name,
      url: entry.url,
      method,
      expectStatus,
      expectBody: typeof entry.expectBody === 'string' && entry.expectBody ? entry.expectBody : null,
      headers: entry.headers && typeof entry.headers === 'object' ? entry.headers : null,
      service: entry.service && serviceIds.has(entry.service) ? entry.service : null,
      timeoutMs: Number.isFinite(entry.timeoutMs) && entry.timeoutMs > 0 ? entry.timeoutMs : null,
    });
  }
  return probes;
}

const DEFAULT_ALERT_RULES = [
  { id: 'service-down', name: 'Service DOWN', metric: 'status', operator: '==', value: 'DOWN', severity: 'critical' },
  { id: 'heap-above-90', name: 'Heap > 90%', metric: 'heapPercent', operator: '>', value: 90, severity: 'serious' },
  { id: 'cpu-above-80', name: 'CPU > 80%', metric: 'cpuPercent', operator: '>', value: 80, severity: 'serious' },
  { id: 'disk-above-80', name: 'Disk > 80%', metric: 'diskPercent', operator: '>', value: 80, severity: 'serious' },
  { id: 'error-rate-above-5', name: 'Error Rate > 5%', metric: 'errorRate', operator: '>', value: 5, severity: 'warning' },
  { id: 'threads-above-500', name: 'Thread Count > 500', metric: 'threadCount', operator: '>', value: 500, severity: 'warning' },
  { id: 'ssl-expiry-21d', name: 'SSL Cert Expires < 21d', metric: 'sslDaysLeft', operator: '<', value: 21, severity: 'warning' },
  { id: 'ssl-expiry-14d', name: 'SSL Cert Expires < 14d', metric: 'sslDaysLeft', operator: '<', value: 14, severity: 'serious' },
  { id: 'ssl-expiry-7d', name: 'SSL Cert Expires < 7d', metric: 'sslDaysLeft', operator: '<', value: 7, severity: 'critical' },
  { id: 'ssl-untrusted', name: 'SSL Cert Not Trusted', metric: 'sslTrusted', operator: '==', value: 0, severity: 'critical' },
  { id: 'probe-failed', name: 'Endpoint Probe Failing', metric: 'probeOk', operator: '==', value: 0, severity: 'critical' },
  { id: 'probe-slow-3s', name: 'Endpoint Probe > 3s', metric: 'probeMs', operator: '>', value: 3000, severity: 'warning' },
  { id: 'domain-expiry-60d', name: 'Domain Expires < 60d', metric: 'domainDaysLeft', operator: '<', value: 60, severity: 'warning' },
  { id: 'domain-expiry-30d', name: 'Domain Expires < 30d', metric: 'domainDaysLeft', operator: '<', value: 30, severity: 'serious' },
  { id: 'domain-expiry-14d', name: 'Domain Expires < 14d', metric: 'domainDaysLeft', operator: '<', value: 14, severity: 'critical' },
  { id: 'dependency-down', name: 'Dependency DOWN', metric: 'componentUp', operator: '==', value: 0, severity: 'serious' },
];

const VALID_OPERATORS = new Set(['>', '>=', '<', '<=', '==', '!=']);
const VALID_METRICS = new Set([
  'status', 'heapPercent', 'cpuPercent', 'systemCpuPercent', 'errorRate',
  'threadCount', 'rps', 'avgMs', 'nonHeapUsed', 'uptimeSec',
  'diskPercent', 'hikariActive', 'hikariPending', 'hikariUsagePercent',
  'gcOverheadPercent', 'loadAvg1m', 'logErrorsPerMin', 'tomcatSessions',
  // Per-host certificate metrics (src/sslMonitor.js), not per-service.
  'sslDaysLeft', 'sslTrusted',
  // Per-probe endpoint metrics (src/probes.js), not per-service.
  'probeOk', 'probeMs', 'probeTtfbMs',
  // Per-domain registration metric (src/domainMonitor.js), not per-service.
  'domainDaysLeft',
  // Per-dependency metric (src/healthComponents.js): one /actuator/health component.
  'componentUp',
]);
const VALID_SEVERITIES = new Set(['critical', 'serious', 'warning']);

/**
 * alert-rules.json is the SEED list: on boot the rules are inserted into
 * SQLite if (and only if) a rule with the same id doesn't already exist.
 * After that, the database is the source of truth and rules are edited
 * from the Alerts page UI.
 */
function loadAlertRules() {
  const raw = readJsonFile(path.join(ROOT, 'alert-rules.json'), DEFAULT_ALERT_RULES);
  if (!Array.isArray(raw)) {
    logger.warn('alert-rules.json is not an array - using built-in default rules');
    return DEFAULT_ALERT_RULES;
  }
  const rules = [];
  for (const rule of raw) {
    if (!rule || !rule.id || !rule.name || !VALID_METRICS.has(rule.metric) ||
        !VALID_OPERATORS.has(rule.operator) || rule.value === undefined) {
      logger.warn(`Skipping invalid alert rule: ${JSON.stringify(rule)}`);
      continue;
    }
    rules.push({
      id: String(rule.id),
      name: String(rule.name),
      metric: rule.metric,
      operator: rule.operator,
      value: rule.value,
      severity: VALID_SEVERITIES.has(rule.severity) ? rule.severity : 'warning',
    });
  }
  return rules;
}

/** Comma-separated env var -> lowercased Set. */
function setEnv(name) {
  return new Set(
    String(process.env[name] || '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
  );
}

function intEnv(name, fallback) {
  const parsed = parseInt(process.env[name], 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

/** "HH:MM" (24h) or '' when unset/invalid - '' disables the daily digest. */
function digestTimeEnv() {
  const raw = String(process.env.DIGEST_TIME || '').trim();
  if (!raw) return '';
  if (!/^([01]?\d|2[0-3]):[0-5]\d$/.test(raw)) {
    logger.warn(`DIGEST_TIME "${raw}" is not a valid HH:MM time - daily digest disabled`);
    return '';
  }
  return raw;
}

const config = {
  port: intEnv('PORT', 3000),
  pollIntervalMs: intEnv('POLL_INTERVAL_MS', 30000),
  actuatorTimeoutMs: intEnv('ACTUATOR_TIMEOUT_MS', 5000),
  actuatorRetries: intEnv('ACTUATOR_RETRIES', 2),
  historyPoints: intEnv('HISTORY_POINTS', 240),
  sessionSecret: process.env.SESSION_SECRET || '',
  adminUser: process.env.ADMIN_USER || 'admin',
  adminPasswordHash: process.env.ADMIN_PASSWORD_HASH || '',
  cookieSecure: process.env.COOKIE_SECURE === '1',
  trustProxy: process.env.TRUST_PROXY === '1',
  dbFile: process.env.DB_FILE
    ? path.resolve(ROOT, process.env.DB_FILE)
    : path.join(ROOT, 'data', 'dashboard.db'),
  // Persistent metric history retention (janitor prunes on boot + hourly).
  metricsRetentionDays: intEnv('METRICS_RETENTION_DAYS', 7),
  alertRetentionDays: intEnv('ALERT_RETENTION_DAYS', 90),
  dbMaxSizeMb: intEnv('DB_MAX_SIZE_MB', 500),
  // Daily digest to Google Chat ("HH:MM" server-local time; empty = off).
  digestTime: digestTimeEnv(),
  // TLS certificate checks per unique https host (src/sslMonitor.js).
  sslCheckIntervalHours: intEnv('SSL_CHECK_INTERVAL_HOURS', 6),
  sslCheckTimeoutMs: intEnv('SSL_CHECK_TIMEOUT_MS', 10000),
  // Synthetic endpoint probes (src/probes.js); probes.json is optional.
  probeIntervalMs: intEnv('PROBE_INTERVAL_MS', 60000),
  probeTimeoutMs: intEnv('PROBE_TIMEOUT_MS', 10000),
  probeFailuresToAlert: intEnv('PROBE_FAILURES_TO_ALERT', 2),
  // Domain registration expiry over RDAP (src/domainMonitor.js).
  domainCheckIntervalHours: intEnv('DOMAIN_CHECK_INTERVAL_HOURS', 24),
  domainCheckTimeoutMs: intEnv('DOMAIN_CHECK_TIMEOUT_MS', 10000),
  rdapBaseUrl: process.env.RDAP_BASE_URL || 'https://rdap.org/domain',
  // /actuator/health components to ignore (src/healthComponents.js); "ping"
  // is always UP and says nothing.
  /**
   * Google Chat app (src/chat/*): inbound slash commands. Disabled unless
   * CHAT_PROJECT_NUMBER is set - that is the audience every Chat-signed JWT
   * must carry, so without it nothing can be verified and nothing is served.
   * Write commands additionally require the sender on CHAT_ADMIN_EMAILS.
   */
  chatAudience: String(process.env.CHAT_PROJECT_NUMBER || '').trim(),
  chatEnabled: !!String(process.env.CHAT_PROJECT_NUMBER || '').trim(),
  chatAllowedSpaces: new Set(
    String(process.env.CHAT_ALLOWED_SPACES || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
  ),
  chatAdminEmails: setEnv('CHAT_ADMIN_EMAILS'),
  chatLogRevertMinutes: intEnv('CHAT_LOG_REVERT_MINUTES', 15),
  chatMaxMuteHours: intEnv('CHAT_MAX_MUTE_HOURS', 24),
  healthIgnoreComponents: new Set(
    String(process.env.HEALTH_IGNORE_COMPONENTS === undefined ? 'ping' : process.env.HEALTH_IGNORE_COMPONENTS)
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
  ),
  // Availability objective for the SLO page, in percent (99.9 = "three nines").
  sloTarget: (() => {
    const v = parseFloat(process.env.SLO_TARGET);
    return Number.isFinite(v) && v > 0 && v < 100 ? v : 99.9;
  })(),
  // How long a deploy/restart stays "recent" enough to be named in an alert.
  deployCorrelationMinutes: intEnv('DEPLOY_CORRELATION_MINUTES', 30),
  servicesFile,
  probesFile,
  servicesFileMissing: false, // set by reload()
  services: [],
  groups: [],
  alertRules: loadAlertRules(), // seed list - SQLite owns rules after first boot
  probes: [],
  domains: [],
  // Exposed for API-side validation of user-edited rules.
  validMetrics: VALID_METRICS,
  validOperators: VALID_OPERATORS,
  validSeverities: VALID_SEVERITIES,
};

/**
 * (Re)read services.json and probes.json. Everything is loaded before anything
 * is replaced, and the arrays are changed in place because other modules hold
 * references to them. Callers other than boot go through src/reload.js.
 */
function reload() {
  const services = loadServices();
  const next = {
    services,
    groups: buildGroups(services),
    probes: loadProbes(services),
    domains: loadDomains(services),
  };
  for (const [key, list] of Object.entries(next)) config[key].splice(0, config[key].length, ...list);
  config.servicesFileMissing = !fs.existsSync(servicesFile);
}

config.reload = reload;
config.parseServices = parseServices;
config.parseProbes = parseProbes;
reload();

module.exports = config;
