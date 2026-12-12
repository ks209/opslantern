'use strict';

/**
 * HTTP client for Spring Boot Actuator endpoints.
 *
 * Every call gets:
 *   - a hard timeout (AbortController), so a hung service can't stall the poller
 *   - configurable retries with exponential backoff for transient failures
 *   - JSON parsing with sane error messages
 *
 * 404s are never retried: they mean "this metric/endpoint isn't exposed",
 * which is a stable condition, not a transient failure.
 */

const config = require('./config');
const logger = require('./logger');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Fetch a URL and parse the JSON body.
 *
 * @param {string} url
 * @param {object} [opts]
 * @param {number}  [opts.timeoutMs]      per-attempt timeout
 * @param {number}  [opts.retries]        number of retries after the first attempt
 * @param {string}  [opts.method]         HTTP method
 * @param {object}  [opts.body]           JSON body for POST requests
 * @param {object}  [opts.headers]        extra request headers
 * @param {boolean} [opts.allowErrorBody] parse and return the body even on non-2xx
 *                                        (actuator /health returns 503 + JSON when DOWN)
 */
async function fetchJson(url, opts = {}) {
  const {
    timeoutMs = config.actuatorTimeoutMs,
    retries = config.actuatorRetries,
    method = 'GET',
    body,
    headers,
    allowErrorBody = false,
  } = opts;

  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        method,
        signal: controller.signal,
        headers: {
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          ...(headers || {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });

      const text = await res.text();
      const parse = () => (text ? JSON.parse(text) : null);

      if (res.ok) return parse();

      if (allowErrorBody && text) {
        // e.g. /actuator/health responds 503 with {"status":"DOWN", ...}
        try {
          return parse();
        } catch {
          /* fall through to the error path below */
        }
      }

      const err = new Error(`HTTP ${res.status} from ${url}`);
      err.status = res.status;
      if (res.status === 404) throw err; // permanent - do not retry
      lastErr = err;
    } catch (err) {
      if (err.status === 404) throw err;
      if (err.name === 'AbortError') {
        lastErr = new Error(`Timeout after ${timeoutMs}ms calling ${url}`);
      } else if (err instanceof SyntaxError) {
        lastErr = new Error(`Invalid JSON from ${url}: ${err.message}`);
      } else {
        lastErr = err;
      }
    } finally {
      clearTimeout(timer);
    }

    if (attempt < retries) {
      const backoff = 300 * Math.pow(3, attempt); // 300ms, 900ms, 2700ms, ...
      // No query string, here or via the message: a webhook's holds its token.
      logger.debug(`Retry ${attempt + 1}/${retries} for ${url.split('?')[0]} in ${backoff}ms (${lastErr.status ? `HTTP ${lastErr.status}` : lastErr.name})`);
      await sleep(backoff);
    }
  }
  throw lastErr;
}

/** Build /actuator/metrics/<name>?tag=k:v&tag=... URL. */
function metricUrl(baseUrl, name, tags) {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(tags || {})) {
    params.append('tag', `${key}:${value}`);
  }
  const qs = params.toString();
  return `${baseUrl}/actuator/metrics/${encodeURIComponent(name)}${qs ? `?${qs}` : ''}`;
}

/** GET /actuator/health - returns the JSON body even on 503 (status DOWN). */
function getHealth(baseUrl, opts) {
  return fetchJson(`${baseUrl}/actuator/health`, { allowErrorBody: true, ...opts });
}

/** GET /actuator/info */
function getInfo(baseUrl, opts) {
  return fetchJson(`${baseUrl}/actuator/info`, opts);
}

/** GET /actuator/env (used for active profiles; may be disabled on some services). */
function getEnv(baseUrl, opts) {
  return fetchJson(`${baseUrl}/actuator/env`, opts);
}

/** GET /actuator/metrics/<name> with optional tag filters. Returns the raw metric document. */
function getMetric(baseUrl, name, tags, opts) {
  return fetchJson(metricUrl(baseUrl, name, tags), opts);
}

/** Extract one statistic value ("VALUE", "COUNT", "TOTAL_TIME", "MAX") from a metric document. */
function measurement(metricDoc, statistic) {
  if (!metricDoc || !Array.isArray(metricDoc.measurements)) return null;
  const entry = metricDoc.measurements.find((m) => m.statistic === statistic);
  return entry && Number.isFinite(entry.value) ? entry.value : null;
}

/** GET /actuator/loggers */
function getLoggers(baseUrl, opts) {
  return fetchJson(`${baseUrl}/actuator/loggers`, opts);
}

/**
 * POST /actuator/loggers/<logger> to change its level.
 * Pass level = null to clear the configured level (revert to inherited).
 */
function setLoggerLevel(baseUrl, loggerName, level, opts) {
  return fetchJson(`${baseUrl}/actuator/loggers/${encodeURIComponent(loggerName)}`, {
    method: 'POST',
    body: { configuredLevel: level },
    retries: 0, // never retry a state-changing call
    ...opts,
  });
}

/** GET /actuator/scheduledtasks */
function getScheduledTasks(baseUrl, opts) {
  return fetchJson(`${baseUrl}/actuator/scheduledtasks`, opts);
}

/**
 * GET /actuator/threaddump. The Accept header matters: without it Spring may
 * answer with a plain-text dump instead of JSON.
 */
function getThreadDump(baseUrl, opts) {
  return fetchJson(`${baseUrl}/actuator/threaddump`, {
    headers: { Accept: 'application/json' },
    ...opts,
  });
}

module.exports = {
  fetchJson,
  getHealth,
  getInfo,
  getEnv,
  getMetric,
  measurement,
  getLoggers,
  setLoggerLevel,
  getScheduledTasks,
  getThreadDump,
};
