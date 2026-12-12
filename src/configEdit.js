'use strict';

/**
 * Validation for services and probes entered in the UI. Pure: takes what was
 * typed plus the existing entries, returns the object to store, or throws a
 * ConfigError whose message is shown to the user as is.
 */

const { slugify } = require('./hostnames');

class ConfigError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

const text = (value, max = 200) => String(value == null ? '' : value).trim().slice(0, max);

function parseHttpUrl(raw) {
  const typed = text(raw, 2000);
  if (!typed) throw new ConfigError('Enter a URL');
  // "localhost:8080" is what people type; new URL() would read it as a scheme.
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(typed) ? typed : `http://${typed}`;
  let url;
  try {
    url = new URL(withScheme);
  } catch {
    throw new ConfigError(`"${typed}" is not a valid URL`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new ConfigError('Only http and https URLs work');
  if (url.username || url.password) throw new ConfigError('Remove the username and password from the URL');
  return url;
}

/** Base URL of a service. Accepts a pasted ".../actuator/health" and trims it. */
function normalizeServiceUrl(raw) {
  const url = parseHttpUrl(raw);
  const path = url.pathname.replace(/\/actuator(\/.*)?$/i, '').replace(/\/+$/, '');
  return `${url.origin}${path}`;
}

/** @param {Array<{id, name}>} others  entries other than the one being edited */
function cleanName(raw, others, what) {
  const name = text(raw, 80);
  const id = slugify(name);
  if (!id) throw new ConfigError(`Enter a name for the ${what}`);
  const clash = others.find((o) => slugify(o.name) === id);
  if (clash) throw new ConfigError(`There is already a ${what} called "${clash.name}"`, 409);
  return name;
}

/** services.json entry from form input. `previous` keeps fields the form does not know. */
function buildService(input, others, previous = {}) {
  const entry = { ...previous, name: cleanName(input.name, others, 'service'), url: normalizeServiceUrl(input.url) };
  const clash = others.find((o) => String(o.url).replace(/\/+$/, '') === entry.url);
  if (clash) throw new ConfigError(`"${clash.name}" already uses that URL`, 409);
  for (const key of ['environment', 'group']) {
    const value = text(input[key], 60);
    if (value) entry[key] = value;
    else delete entry[key]; // empty = fall back to the default
  }
  return entry;
}

/** "200, 401" or [200, 401] -> [200, 401]; empty -> [200]. */
function parseStatuses(raw) {
  const parts = (Array.isArray(raw) ? raw : String(raw == null ? '' : raw).split(/[\s,]+/)).filter((p) => p !== '');
  if (!parts.length) return [200];
  const codes = parts.map(Number);
  if (codes.some((n) => !Number.isInteger(n) || n < 100 || n > 599)) {
    throw new ConfigError('Expected status must be HTTP codes such as 200 or 200, 401');
  }
  return [...new Set(codes)];
}

/** probes.json entry from form input. */
function buildProbe(input, others, serviceIds, previous = {}) {
  const method = text(input.method || 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') throw new ConfigError('A probe may only use GET or HEAD');
  const entry = {
    ...previous,
    name: cleanName(input.name, others, 'probe'),
    url: parseHttpUrl(input.url).href,
    method,
    expectStatus: parseStatuses(input.expectStatus),
  };
  const body = text(input.expectBody, 500);
  if (body && method === 'HEAD') throw new ConfigError('HEAD responses have no body to check. Use GET');
  if (body) entry.expectBody = body;
  else delete entry.expectBody;
  const service = text(input.service);
  if (service && !serviceIds.has(service)) throw new ConfigError(`Unknown service "${service}"`);
  if (service) entry.service = service;
  else delete entry.service;
  return entry;
}

/**
 * Raw probes.json entries with links to a renamed service updated, or null when
 * none pointed at it. Service ids follow the name, so a rename breaks them.
 */
function relinkProbes(entries, oldId, newId) {
  if (!entries.some((entry) => entry && entry.service === oldId)) return null;
  return entries.map((entry) => (entry && entry.service === oldId ? { ...entry, service: newId } : entry));
}

const CONNECTION_ERRORS = {
  ECONNREFUSED: 'nothing is listening on that host and port',
  ENOTFOUND: 'that host name does not resolve from this machine',
  EAI_AGAIN: 'the DNS lookup failed',
  ETIMEDOUT: 'the connection timed out (firewall or VPN?)',
  UND_ERR_CONNECT_TIMEOUT: 'the connection timed out (firewall or VPN?)',
  DEPTH_ZERO_SELF_SIGNED_CERT: 'its TLS certificate is self-signed',
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'its TLS certificate is not trusted',
};

/**
 * Turn raw actuator results into a checklist a person can act on.
 * Each result is { ok: true, value } or { ok: false, status, message }.
 */
function explainCheck({ health, info, metrics, loggers, scheduledtasks }) {
  if (!health.ok) {
    const detail = health.status === 401 || health.status === 403
      ? `It answered HTTP ${health.status}. OpsLantern cannot sign in, so allow /actuator/** from this machine.`
      : health.status === 404
        ? 'Nothing at /actuator/health. Check the context path, and whether Actuator runs on its own port (management.server.port).'
        : /JSON/.test(health.message)
          ? 'It answered, but not with JSON. The URL may lead to a web page or a login screen.'
          : `Could not connect: ${CONNECTION_ERRORS[health.message] || health.message}`;
    return { reachable: false, checks: [{ label: 'Health', state: 'fail', detail }] };
  }

  const missing = (result, name, effect) => ({
    state: 'warn',
    detail: result.status === 404 ? `Not exposed, so ${effect}. Add "${name}" to the exposure list.` : `${result.message}, so ${effect}.`,
  });
  const status = String((health.value && health.value.status) || 'UNKNOWN').toUpperCase();
  const components = health.value && (health.value.components || health.value.details);
  const names = metrics.ok && Array.isArray(metrics.value && metrics.value.names) ? metrics.value.names : [];
  const build = info.ok && info.value && info.value.build;

  const checks = [
    { label: 'Health', state: status === 'UP' ? 'ok' : 'warn', detail: `Answers with status ${status}` },
    components && Object.keys(components).length
      ? { label: 'Dependencies', state: 'ok', detail: Object.keys(components).join(', ') }
      : { label: 'Dependencies', state: 'warn', detail: 'Hidden. Set management.endpoint.health.show-details to always.' },
    metrics.ok
      ? { label: 'Metrics', state: 'ok', detail: `${names.length} metrics` }
      : { label: 'Metrics', ...missing(metrics, 'metrics', 'there will be no charts') },
    build && build.version
      ? { label: 'Version', state: 'ok', detail: `${build.version}` }
      : { label: 'Version', state: 'warn', detail: 'No build info, so deploys look like plain restarts. Add the build-info goal to your build.' },
    loggers.ok
      ? { label: 'Loggers', state: 'ok', detail: 'Levels can be changed' }
      : { label: 'Loggers', ...missing(loggers, 'loggers', 'log levels cannot be changed') },
    scheduledtasks.ok
      ? { label: 'Schedulers', state: 'ok', detail: 'Exposed' }
      : { label: 'Schedulers', ...missing(scheduledtasks, 'scheduledtasks', 'scheduled jobs are not listed') },
  ];
  return { reachable: true, checks };
}

module.exports = { ConfigError, normalizeServiceUrl, buildService, buildProbe, relinkProbes, parseStatuses, explainCheck };
