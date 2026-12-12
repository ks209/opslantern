'use strict';

/**
 * All /api/* routes.
 *
 * Everything below the auth middleware requires a logged-in session.
 * Most GET endpoints read from the poller's in-memory state (fast, no
 * fan-out); the detail/loggers/schedulers endpoints make live actuator
 * calls with short timeouts and no retries so the UI stays responsive.
 */

const express = require('express');
const config = require('../config');
const logger = require('../logger');
const poller = require('../poller');
const actuator = require('../actuator');
const db = require('../db');
const auth = require('../auth');
const alertEngine = require('../alertEngine');
const digest = require('../digest');
const sslMonitor = require('../sslMonitor');
const probes = require('../probes');
const domainMonitor = require('../domainMonitor');
const healthComponents = require('../healthComponents');
const expiry = require('../expiry');
const mutes = require('../mutes');
const loggerGuard = require('../loggerGuard');
const slo = require('../slo');
const { mapLimit } = require('../util');

const router = express.Router();

/** Wrap an async handler so rejections reach the Express error handler. */
const asyncHandler = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

/** Options for on-demand actuator calls made while a user waits. */
const LIVE_OPTS = { retries: 0 };

/* ------------------------------------------------------------------ */
/* Time ranges for persisted metric history                            */
/* ------------------------------------------------------------------ */

/** ?range= values -> milliseconds. Anything else means "live" (in-memory). */
const HISTORY_RANGES = {
  '1h': 3600e3, '3h': 3 * 3600e3, '6h': 6 * 3600e3, '12h': 12 * 3600e3,
  '24h': 24 * 3600e3, '3d': 72 * 3600e3, '7d': 168 * 3600e3,
};

/** Parse ?range=; returns { sinceMs, bucketMs } or null for live mode. */
function parseRange(query) {
  const rangeMs = HISTORY_RANGES[String(query.range || '').toLowerCase()];
  if (!rangeMs) return null;
  // Downsample so a chart never gets more than ~400 points; buckets are
  // whole multiples of the poll interval so short ranges stay untouched.
  const TARGET_POINTS = 400;
  const poll = config.pollIntervalMs;
  const bucketMs = Math.max(poll, Math.ceil(rangeMs / TARGET_POINTS / poll) * poll);
  return { sinceMs: Date.now() - rangeMs, bucketMs };
}

/** Restart/deploy markers for a chart that starts at the first history point. */
function eventsForHistory(history, serviceId = null) {
  const first = history && history.length ? history[0].t : Date.now() - 2 * 3600e3;
  return db.listServiceEvents(first, serviceId, 200).map(eventRow);
}

function eventRow(e) {
  const svc = config.services.find((s) => s.id === e.service_id);
  return {
    id: e.id,
    serviceId: e.service_id,
    serviceName: svc ? svc.name : e.service_id,
    group: svc ? svc.group : null,
    kind: e.kind,
    at: e.at,
    version: e.version,
    prevVersion: e.prev_version,
  };
}

/* ------------------------------------------------------------------ */
/* Auth (public)                                                       */
/* ------------------------------------------------------------------ */

router.post('/login', asyncHandler(auth.login));
router.post('/logout', auth.logout);
router.get('/session', (req, res) => {
  res.json({
    authenticated: !!(req.session && req.session.user),
    user: (req.session && req.session.user) || null,
  });
});

/* Everything below this line requires authentication. */
router.use(auth.requireAuth);

/* Services and probes as configuration (the Endpoints page). */
router.use('/config', require('./config'));

/* The Google Chat webhook (Alerts page, Notifications tab). */
router.use('/notifications', require('./notifications'));

/* ------------------------------------------------------------------ */
/* Services                                                            */
/* ------------------------------------------------------------------ */

/** GET /api/services - latest snapshot for every service (overview cards). */
router.get('/services', (req, res) => {
  res.json(poller.getSnapshots());
});

/** GET /api/services/:id - deep detail for one service. */
router.get('/services/:id', asyncHandler(async (req, res) => {
  const st = poller.getState(req.params.id);
  if (!st) return res.status(404).json({ error: `Unknown service "${req.params.id}"` });

  const base = st.service.url;
  const isDown = st.status === 'DOWN';

  // Live extras are skipped for DOWN services (they would just time out).
  const [gcPause, gcAlloc, heapCommitted, topEndpoints, activeProfiles] = isDown
    ? [null, null, null, [], []]
    : await Promise.all([
        actuator.getMetric(base, 'jvm.gc.pause', null, LIVE_OPTS).catch(() => null),
        actuator.getMetric(base, 'jvm.gc.memory.allocated', null, LIVE_OPTS).catch(() => null),
        actuator.getMetric(base, 'jvm.memory.committed', { area: 'heap' }, LIVE_OPTS).catch(() => null),
        fetchTopEndpoints(base).catch((err) => {
          logger.debug(`Top endpoints failed for ${st.service.id}: ${err.message}`);
          return [];
        }),
        fetchActiveProfiles(base, st.info),
      ]);

  res.json({
    ...(st.snapshot || {}),
    health: st.health,
    info: st.info,
    activeProfiles,
    heapCommitted: actuator.measurement(heapCommitted, 'VALUE'),
    gc: {
      pauseCount: actuator.measurement(gcPause, 'COUNT'),
      pauseTotalSec: actuator.measurement(gcPause, 'TOTAL_TIME'),
      pauseMaxSec: actuator.measurement(gcPause, 'MAX'),
      allocatedBytes: actuator.measurement(gcAlloc, 'COUNT'),
    },
    topEndpoints,
    ...(() => {
      const range = parseRange(req.query);
      const history = range ? db.getMetricHistory(st.service.id, range.sinceMs, range.bucketMs) : st.history;
      return { history, events: eventsForHistory(history, st.service.id) };
    })(),
  });
}));

/**
 * Discover the busiest endpoints: read the `uri` tag values from
 * http.server.requests, then fetch per-URI counts (bounded fan-out).
 */
async function fetchTopEndpoints(base) {
  const doc = await actuator.getMetric(base, 'http.server.requests', null, LIVE_OPTS);
  if (!doc || !Array.isArray(doc.availableTags)) return [];
  const uriTag = doc.availableTags.find((t) => t.tag === 'uri');
  if (!uriTag || !Array.isArray(uriTag.values)) return [];

  const uris = uriTag.values.slice(0, 15); // bound the fan-out
  const rows = await Promise.all(
    uris.map(async (uri) => {
      try {
        const m = await actuator.getMetric(base, 'http.server.requests', { uri }, LIVE_OPTS);
        const count = actuator.measurement(m, 'COUNT');
        const totalTime = actuator.measurement(m, 'TOTAL_TIME');
        const max = actuator.measurement(m, 'MAX');
        return {
          uri,
          count,
          avgMs: count > 0 && totalTime != null ? (totalTime / count) * 1000 : null,
          maxMs: max != null ? max * 1000 : null,
        };
      } catch {
        return null;
      }
    })
  );
  return rows
    .filter((r) => r && r.count != null)
    .sort((a, b) => b.count - a.count);
}

/** Active profiles come from /actuator/env when available, else /actuator/info. */
async function fetchActiveProfiles(base, cachedInfo) {
  try {
    const env = await actuator.getEnv(base, LIVE_OPTS);
    if (env && Array.isArray(env.activeProfiles)) return env.activeProfiles;
  } catch {
    /* env endpoint often disabled - fall through */
  }
  if (cachedInfo && Array.isArray(cachedInfo.activeProfiles)) return cachedInfo.activeProfiles;
  return [];
}

/* ------------------------------------------------------------------ */
/* Metrics / traffic                                                   */
/* ------------------------------------------------------------------ */

/**
 * GET /api/metrics - per-service history for charts.
 * Without ?range=: the live in-memory buffers (last HISTORY_POINTS polls).
 * With ?range=1h|3h|6h|12h|24h|3d|7d: downsampled history from SQLite,
 * which survives dashboard restarts.
 */
router.get('/metrics', (req, res) => {
  const range = parseRange(req.query);
  if (!range) {
    const live = poller.getMetricsHistory();
    return res.json({ ...live, events: eventsForHistory(live.aggregate) });
  }

  const live = new Map(poller.getSnapshots().map((s) => [s.id, s.status]));
  res.json({
    range: String(req.query.range).toLowerCase(),
    services: config.services.map((svc) => ({
      id: svc.id,
      name: svc.name,
      status: live.get(svc.id) || 'UNKNOWN',
      history: db.getMetricHistory(svc.id, range.sinceMs, range.bucketMs),
    })),
    aggregate: db.getMetricHistory(db.AGGREGATE_ID, range.sinceMs, range.bucketMs),
    events: db.listServiceEvents(range.sinceMs, null, 500).map(eventRow),
  });
});

/** GET /api/traffic - live traffic summary + aggregate history. */
router.get('/traffic', (req, res) => {
  const traffic = poller.getTraffic();
  res.json({ ...traffic, events: eventsForHistory(traffic.history) });
});

/** GET /api/events?range=7d[&service=id] - detected restarts and deploys, newest first. */
router.get('/events', (req, res) => {
  const days = { '24h': 1, '3d': 3, '7d': 7, '30d': 30, '90d': 90 }[String(req.query.range || '7d')] || 7;
  const serviceId = req.query.service ? String(req.query.service) : null;
  res.json(db.listServiceEvents(Date.now() - days * 86400e3, serviceId, 1000).map(eventRow));
});

/** GET /api/groups - service groups (services.json "group", or derived from the host). */
router.get('/groups', (req, res) => {
  res.json(config.groups);
});

/** GET /api/slo?window=24h|7d|30d - availability and error budget per service and group. */
router.get('/slo', (req, res) => {
  res.json(slo.report(String(req.query.window || '30d')));
});

/* ------------------------------------------------------------------ */
/* Alerts                                                              */
/* ------------------------------------------------------------------ */

/** GET /api/alerts - active, recently resolved, and full history. */
router.get('/alerts', (req, res) => {
  const limit = Math.min(1000, Math.max(1, parseInt(req.query.limit, 10) || 200));
  res.json({
    // The muted flag lets the UI show which alerts are not reaching Chat.
    active: db.listActive().map((a) => ({ ...a, muted: mutes.isMuted(a.service_id) })),
    resolved: db.listResolved(50),
    history: db.listHistory(limit),
    rules: db.listRules(),
  });
});

/** POST /api/alerts/:id/ack - acknowledge an active alert. */
router.post('/alerts/:id/ack', (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid alert id' });
  const alert = db.getAlert(id);
  if (!alert) return res.status(404).json({ error: `Unknown alert #${id}` });
  if (alert.status !== 'ACTIVE') return res.status(409).json({ error: 'Alert is already resolved' });

  const who = req.session.user.username;
  db.ackAlert(id, who);
  db.insertAudit({ actor: who, source: 'web', action: 'alert.ack', target: `#${id}`, detail: alert.message });
  logger.info(`Alert #${id} acknowledged by ${who}`);
  res.json(db.getAlert(id));
});

/* ------------------------------------------------------------------ */
/* Notification mutes                                                  */
/* ------------------------------------------------------------------ */

/** GET /api/mutes - open (and scheduled) mute windows + logger changes awaiting revert. */
router.get('/mutes', (req, res) => {
  const now = Date.now();
  res.json({
    mutes: db.listMutes().map((m) => ({
      ...m,
      started: mutes.hasStarted(m, now),
      covers: mutes.summarize(mutes.preview(m.scope)),
    })),
    pendingLoggerReverts: loggerGuard.listPending(),
  });
});

/** GET /api/mutes/preview?scope= - what a mute would cover, shown before it is created. */
router.get('/mutes/preview', (req, res) => {
  const text = String(req.query.scope || '').trim();
  if (!text) return res.status(400).json({ error: 'Query "scope" is required' });
  res.json(mutes.preview(text));
});

/** Longest a maintenance window may be scheduled ahead. */
const MAX_SCHEDULE_AHEAD_MS = 14 * 86400e3;

/** POST /api/mutes { scope, minutes, reason } - open a mute window. */
router.post('/mutes', (req, res) => {
  const { scope, minutes, reason, startsAt } = req.body || {};
  const scopeText = mutes.normalize(scope);
  const mins = Number(minutes);
  if (!scopeText) return res.status(400).json({ error: 'Field "scope" is required ("*" for all services)' });
  if (!Number.isFinite(mins) || mins <= 0) return res.status(400).json({ error: 'Field "minutes" must be a positive number' });
  if (mins > config.chatMaxMuteHours * 60) {
    return res.status(400).json({ error: `Mutes are capped at ${config.chatMaxMuteHours}h` });
  }

  const coverage = mutes.preview(scopeText);
  if (coverage.kind === 'unknown' && scopeText.startsWith('group:')) {
    return res.status(400).json({ error: `No group "${scopeText.slice(6)}"` });
  }

  // Optional start time turns the mute into a scheduled maintenance window.
  let startMs = Date.now();
  let startsAtIso = null;
  if (startsAt) {
    startMs = new Date(startsAt).getTime();
    if (!Number.isFinite(startMs)) return res.status(400).json({ error: 'Field "startsAt" is not a valid date' });
    if (startMs < Date.now() - 60000) return res.status(400).json({ error: '"startsAt" is in the past' });
    if (startMs > Date.now() + MAX_SCHEDULE_AHEAD_MS) {
      return res.status(400).json({ error: 'Maintenance windows can be scheduled at most 14 days ahead' });
    }
    if (startMs > Date.now() + 60000) startsAtIso = new Date(startMs).toISOString();
  }

  const who = req.session.user.username;
  const untilIso = new Date(startMs + mins * 60000).toISOString();
  const id = db.insertMute({
    scope: scopeText, startsAtIso, untilIso, reason: reason ? String(reason).slice(0, 200) : null, createdBy: who,
  });
  mutes.invalidate();
  db.insertAudit({
    actor: who, source: 'web', action: startsAtIso ? 'mute.schedule' : 'mute.create', target: scopeText,
    detail: `${mins}m${startsAtIso ? ` from ${startsAtIso}` : ''} - ${mutes.summarize(coverage)}`,
  });
  logger.warn(`Notifications muted for "${scopeText}" ${startsAtIso ? `from ${startsAtIso} ` : ''}until ${untilIso} by ${who}`);
  res.status(201).json({ id, scope: scopeText, startsAt: startsAtIso, until: untilIso, coverage });
});

/** DELETE /api/mutes/:id - end a mute window early. */
router.delete('/mutes/:id', (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid mute id' });
  const removed = db.deleteMute(id);
  if (!removed) return res.status(404).json({ error: `Unknown mute #${id}` });
  mutes.invalidate();
  const who = req.session.user.username;
  db.insertAudit({ actor: who, source: 'web', action: 'mute.remove', target: `#${id}`, detail: null });
  res.json({ ok: true });
});

/* ------------------------------------------------------------------ */
/* Audit trail                                                         */
/* ------------------------------------------------------------------ */

/** GET /api/audit - who changed what, from the web UI or Google Chat. */
router.get('/audit', (req, res) => {
  const limit = Math.min(500, Math.max(1, parseInt(req.query.limit, 10) || 100));
  res.json(db.listAudit(limit));
});

/* ------------------------------------------------------------------ */
/* Alert rules (UI-editable, stored in SQLite)                         */
/* ------------------------------------------------------------------ */

const STATUS_VALUES = new Set(['UP', 'DOWN', 'DEGRADED', 'UNKNOWN']);

/**
 * Validate a rule payload. Returns { rule } on success or { error } on
 * failure. `value` is normalized (uppercased status / numeric otherwise).
 */
function validateRulePayload(body) {
  const { name, metric, operator, severity } = body || {};
  if (typeof name !== 'string' || !name.trim() || name.trim().length > 80) {
    return { error: 'Rule "name" is required (max 80 chars)' };
  }
  if (!config.validMetrics.has(metric)) {
    return { error: `Invalid metric "${metric}". Valid: ${[...config.validMetrics].join(', ')}` };
  }
  if (!config.validOperators.has(operator)) {
    return { error: `Invalid operator "${operator}". Valid: ${[...config.validOperators].join(' ')}` };
  }
  if (!config.validSeverities.has(severity)) {
    return { error: `Invalid severity "${severity}". Valid: ${[...config.validSeverities].join(', ')}` };
  }

  let value;
  if (metric === 'status') {
    value = String(body.value || '').toUpperCase();
    if (!STATUS_VALUES.has(value)) {
      return { error: `Status rules need a value of ${[...STATUS_VALUES].join(', ')}` };
    }
    if (operator !== '==' && operator !== '!=') {
      return { error: 'Status rules only support the == and != operators' };
    }
  } else {
    value = Number(body.value);
    if (!Number.isFinite(value)) {
      return { error: 'Rule "value" must be a number' };
    }
  }

  return {
    rule: {
      name: name.trim(),
      metric,
      operator,
      value,
      severity,
      enabled: body.enabled === undefined ? true : !!body.enabled,
    },
  };
}

function isSslMetric(metric) {
  return metric === 'sslDaysLeft' || metric === 'sslTrusted';
}

function isProbeMetric(metric) {
  return metric === 'probeOk' || metric === 'probeMs' || metric === 'probeTtfbMs';
}

function isDomainMetric(metric) {
  return metric === 'domainDaysLeft';
}

function ruleSlug(name) {
  return name.toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'rule';
}

/** GET /api/alert-rules - every rule, including disabled ones. */
router.get('/alert-rules', (req, res) => {
  res.json(db.listRules());
});

/** POST /api/alert-rules - create a rule. */
router.post('/alert-rules', (req, res) => {
  const { rule, error } = validateRulePayload(req.body);
  if (error) return res.status(400).json({ error });

  // Derive a unique id from the name.
  const base = ruleSlug(rule.name);
  let id = base;
  let n = 2;
  while (db.getRule(id)) id = `${base}-${n++}`;

  db.insertRule({ ...rule, id });
  alertEngine.invalidateRules();
  if (isSslMetric(rule.metric)) sslMonitor.reevaluate();
  if (isProbeMetric(rule.metric)) probes.reevaluate();
  if (isDomainMetric(rule.metric)) domainMonitor.reevaluate();
  logger.info(`Alert rule created: ${id} by ${req.session.user.username}`);
  res.status(201).json(db.getRule(id));
});

/** PUT /api/alert-rules/:id - update a rule (fields + enabled flag). */
router.put('/alert-rules/:id', (req, res) => {
  const existing = db.getRule(req.params.id);
  if (!existing) return res.status(404).json({ error: `Unknown rule "${req.params.id}"` });

  const { rule, error } = validateRulePayload({ ...existing, ...req.body });
  if (error) return res.status(400).json({ error });

  db.updateRule({ ...rule, id: existing.id });
  // A disabled rule must not keep alerts pinned open forever.
  if (existing.enabled && !rule.enabled) db.resolveAlertsByRule(existing.id);
  alertEngine.invalidateRules();
  // SSL hosts are only checked every few hours - apply the new threshold to cached results now.
  if (isSslMetric(rule.metric) || isSslMetric(existing.metric)) sslMonitor.reevaluate();
  if (isProbeMetric(rule.metric) || isProbeMetric(existing.metric)) probes.reevaluate();
  if (isDomainMetric(rule.metric) || isDomainMetric(existing.metric)) domainMonitor.reevaluate();
  logger.info(`Alert rule updated: ${existing.id} by ${req.session.user.username}`);
  res.json(db.getRule(existing.id));
});

/** DELETE /api/alert-rules/:id - delete a rule and resolve its active alerts. */
router.delete('/alert-rules/:id', (req, res) => {
  const existing = db.getRule(req.params.id);
  if (!existing) return res.status(404).json({ error: `Unknown rule "${req.params.id}"` });

  const resolved = db.resolveAlertsByRule(existing.id);
  db.deleteRule(existing.id);
  alertEngine.invalidateRules();
  logger.info(`Alert rule deleted: ${existing.id} (${resolved} active alert(s) resolved) by ${req.session.user.username}`);
  res.json({ ok: true, resolvedAlerts: resolved });
});

/* ------------------------------------------------------------------ */
/* Loggers                                                             */
/* ------------------------------------------------------------------ */

/** GET /api/loggers/:service - all loggers with configured/effective levels. */
router.get('/loggers/:service', asyncHandler(async (req, res) => {
  const st = poller.getState(req.params.service);
  if (!st) return res.status(404).json({ error: `Unknown service "${req.params.service}"` });
  try {
    const doc = await actuator.getLoggers(st.service.url, LIVE_OPTS);
    res.json(doc);
  } catch (err) {
    logger.error(`Loggers fetch failed for ${st.service.id}:`, err.message);
    res.status(502).json({ error: `Could not reach ${st.service.name}: ${err.message}` });
  }
}));

const VALID_LEVELS = new Set(['OFF', 'ERROR', 'WARN', 'INFO', 'DEBUG', 'TRACE']);

/** POST /api/loggers/:service  { logger, level }  (level null/"" clears it) */
router.post('/loggers/:service', asyncHandler(async (req, res) => {
  const st = poller.getState(req.params.service);
  if (!st) return res.status(404).json({ error: `Unknown service "${req.params.service}"` });

  const { logger: loggerName, level } = req.body || {};
  if (typeof loggerName !== 'string' || !loggerName.trim()) {
    return res.status(400).json({ error: 'Field "logger" is required' });
  }
  const normalized = level == null || level === '' ? null : String(level).toUpperCase();
  if (normalized !== null && !VALID_LEVELS.has(normalized)) {
    return res.status(400).json({ error: `Invalid level "${level}". Valid: ${[...VALID_LEVELS].join(', ')}, or null to clear.` });
  }

  try {
    await actuator.setLoggerLevel(st.service.url, loggerName.trim(), normalized);
    logger.info(`Logger "${loggerName}" on ${st.service.id} set to ${normalized || 'inherited'} by ${req.session.user.username}`);
    db.insertAudit({
      actor: req.session.user.username,
      source: 'web',
      action: 'logger.set',
      target: `${st.service.id}/${loggerName.trim()}`,
      detail: `-> ${normalized || 'inherited'}`,
    });
    res.json({ ok: true, logger: loggerName, level: normalized });
  } catch (err) {
    logger.error(`Logger change failed for ${st.service.id}:`, err.message);
    res.status(502).json({ error: `Could not change level: ${err.message}` });
  }
}));

/* ------------------------------------------------------------------ */
/* Thread dump                                                         */
/* ------------------------------------------------------------------ */

/** GET /api/threaddump/:service - live JVM thread dump (on demand only). */
router.get('/threaddump/:service', asyncHandler(async (req, res) => {
  const st = poller.getState(req.params.service);
  if (!st) return res.status(404).json({ error: `Unknown service "${req.params.service}"` });
  if (st.status === 'DOWN') {
    return res.status(502).json({ error: `${st.service.name} is DOWN` });
  }
  try {
    // A dump of many threads can be slow to serialize - allow extra time.
    const doc = await actuator.getThreadDump(st.service.url, { retries: 0, timeoutMs: 15000 });
    const threads = (doc && doc.threads) || [];
    logger.info(`Thread dump taken for ${st.service.id} (${threads.length} threads) by ${req.session.user.username}`);
    res.json({ takenAt: new Date().toISOString(), threads });
  } catch (err) {
    const msg = err.status === 404 ? 'threaddump endpoint not exposed by this service' : err.message;
    logger.error(`Thread dump failed for ${st.service.id}:`, err.message);
    res.status(502).json({ error: msg });
  }
}));

/* ------------------------------------------------------------------ */
/* Daily digest                                                        */
/* ------------------------------------------------------------------ */

/** POST /api/digest/send - build the daily digest and push it to GChat now. */
router.post('/digest/send', asyncHandler(async (req, res) => {
  try {
    const text = await digest.sendNow();
    logger.info(`Digest sent manually by ${req.session.user.username}`);
    res.json({ ok: true, text });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
}));

/* ------------------------------------------------------------------ */
/* SSL certificates                                                    */
/* ------------------------------------------------------------------ */

/** GET /api/ssl - cached certificate check per unique https host. */
router.get('/ssl', (req, res) => {
  res.json(sslMonitor.getStatus());
});

/** GET /api/expiring - certificates + domains in one urgency-sorted list. */
router.get('/expiring', (req, res) => {
  res.json(expiry.collect());
});

/** GET /api/dependencies - /actuator/health components per service, grouped by type. */
router.get('/dependencies', (req, res) => {
  res.json(healthComponents.getStatus());
});

/** GET /api/domains - cached RDAP registration expiry per registrable domain. */
router.get('/domains', (req, res) => {
  res.json(domainMonitor.getStatus());
});

/** POST /api/domains/check - re-run the RDAP lookups now. */
router.post('/domains/check', asyncHandler(async (req, res) => {
  logger.info(`Domain check triggered manually by ${req.session.user.username}`);
  await domainMonitor.checkAll();
  res.json(domainMonitor.getStatus());
}));

/** POST /api/ssl/check - re-check every host now (joins a run already in progress). */
router.post('/ssl/check', asyncHandler(async (req, res) => {
  logger.info(`SSL check triggered manually by ${req.session.user.username}`);
  await sslMonitor.checkAll();
  res.json(sslMonitor.getStatus());
}));

/* ------------------------------------------------------------------ */
/* Endpoint probes                                                     */
/* ------------------------------------------------------------------ */

/** GET /api/probes - latest synthetic probe results + recent history. */
router.get('/probes', (req, res) => {
  res.json(probes.getStatus());
});

/** POST /api/probes/run - run every probe now (joins a run already in progress). */
router.post('/probes/run', asyncHandler(async (req, res) => {
  logger.info(`Endpoint probes run manually by ${req.session.user.username}`);
  await probes.runAll();
  res.json(probes.getStatus());
}));

/* ------------------------------------------------------------------ */
/* Deployments                                                         */
/* ------------------------------------------------------------------ */

/** Extract a readable commit id from the many shapes /actuator/info can emit. */
function extractGitCommit(info) {
  const commit = info && info.git && info.git.commit;
  if (!commit) return null;
  if (typeof commit.id === 'string') return commit.id.substring(0, 12);
  if (commit.id && typeof commit.id === 'object') {
    return commit.id.abbrev || (typeof commit.id.full === 'string' ? commit.id.full.substring(0, 12) : null);
  }
  return null;
}

/** GET /api/deployments - build/version/git info per service. */
router.get('/deployments', asyncHandler(async (req, res) => {
  const snapshots = poller.getSnapshots();
  const rows = await Promise.all(
    snapshots.map(async (snap) => {
      const st = poller.getState(snap.id);
      const info = st ? st.info : null;
      const profiles = snap.status === 'DOWN' ? [] : await fetchActiveProfiles(snap.url, info);
      return {
        id: snap.id,
        name: snap.name,
        status: snap.status,
        environment: snap.environment,
        version: (info && info.build && info.build.version) || (info && info.app && info.app.version) || null,
        artifact: (info && info.build && info.build.artifact) || null,
        gitBranch: (info && info.git && info.git.branch) || null,
        gitCommit: extractGitCommit(info),
        buildTime: (info && info.build && info.build.time) || null,
        activeProfiles: profiles,
      };
    })
  );
  res.json(rows);
}));

/* ------------------------------------------------------------------ */
/* Schedulers                                                          */
/* ------------------------------------------------------------------ */

/** Flatten Spring's /actuator/scheduledtasks document into uniform rows. */
function normalizeScheduledTasks(doc) {
  if (!doc) return [];
  const rows = [];
  const push = (task, type, schedule) => {
    const last = task.lastExecution || null;
    const next = task.nextExecution || null;
    rows.push({
      name: (task.runnable && task.runnable.target) || 'unknown',
      type,
      schedule,
      lastRun: last && last.time ? last.time : null,
      lastStatus: last && last.status ? last.status : null,
      lastException: last && last.exception ? (last.exception.message || last.exception.type || 'error') : null,
      nextRun: next && next.time ? next.time : null,
    });
  };
  for (const t of doc.cron || []) push(t, 'cron', t.expression || '');
  for (const t of doc.fixedRate || []) push(t, 'fixedRate', `every ${t.interval}ms`);
  for (const t of doc.fixedDelay || []) push(t, 'fixedDelay', `delay ${t.interval}ms`);
  for (const t of doc.custom || []) push(t, 'custom', t.trigger || '');
  return rows;
}

/* ------------------------------------------------------------------ */
/* API Leaderboard                                                     */
/* ------------------------------------------------------------------ */

/**
 * Building the leaderboard fans out to every UP service (uri tag discovery +
 * per-uri counters), so results are cached for 60s and rebuilt at most once
 * at a time. Request rates come from count deltas between two builds.
 */
const LEADERBOARD_TTL_MS = 60 * 1000;
const LEADERBOARD_URIS_PER_SERVICE = 20;
let leaderboardCache = { at: 0, generatedAt: null, rows: [] };
let leaderboardBuild = null;
const prevEndpointCounts = new Map(); // "serviceId|uri" -> { count, at }

async function buildLeaderboard() {
  const snapshots = poller.getSnapshots().filter((s) => s.status !== 'DOWN');
  const now = Date.now();

  const perService = await mapLimit(snapshots, 6, async (snap) => {
    try {
      const doc = await actuator.getMetric(snap.url, 'http.server.requests', null, LIVE_OPTS);
      const uriTag = doc && Array.isArray(doc.availableTags)
        ? doc.availableTags.find((t) => t.tag === 'uri')
        : null;
      if (!uriTag || !Array.isArray(uriTag.values)) return [];
      const uris = uriTag.values
        .filter((uri) => uri !== 'UNKNOWN' && !uri.startsWith('/actuator'))
        .slice(0, LEADERBOARD_URIS_PER_SERVICE);

      const rows = await mapLimit(uris, 5, async (uri) => {
        try {
          const m = await actuator.getMetric(snap.url, 'http.server.requests', { uri }, LIVE_OPTS);
          const count = actuator.measurement(m, 'COUNT');
          if (count == null) return null;
          const totalTime = actuator.measurement(m, 'TOTAL_TIME');
          const max = actuator.measurement(m, 'MAX');

          // req/min from the delta since the previous leaderboard build
          const key = `${snap.id}|${uri}`;
          const prev = prevEndpointCounts.get(key);
          let reqPerMin = null;
          if (prev && count >= prev.count && now > prev.at) {
            reqPerMin = (count - prev.count) / ((now - prev.at) / 60000);
          }
          prevEndpointCounts.set(key, { count, at: now });

          return {
            serviceId: snap.id,
            serviceName: snap.name,
            uri,
            count,
            reqPerMin,
            avgMs: count > 0 && totalTime != null ? (totalTime / count) * 1000 : null,
            maxMs: max != null ? max * 1000 : null,
          };
        } catch {
          return null;
        }
      });
      return rows.filter(Boolean);
    } catch (err) {
      logger.debug(`Leaderboard skipped ${snap.id}: ${err.message}`);
      return [];
    }
  });

  return perService
    .flat()
    .sort((a, b) => b.count - a.count)
    .slice(0, 300);
}

/** GET /api/leaderboard - busiest endpoints across the whole fleet (cached 60s). */
router.get('/leaderboard', asyncHandler(async (req, res) => {
  if (Date.now() - leaderboardCache.at > LEADERBOARD_TTL_MS) {
    if (!leaderboardBuild) {
      leaderboardBuild = buildLeaderboard()
        .then((rows) => {
          leaderboardCache = { at: Date.now(), generatedAt: new Date().toISOString(), rows };
        })
        .finally(() => { leaderboardBuild = null; });
    }
    await leaderboardBuild;
  }
  res.json({ generatedAt: leaderboardCache.generatedAt, rows: leaderboardCache.rows });
}));

/** GET /api/schedulers - scheduled tasks for every service. */
router.get('/schedulers', asyncHandler(async (req, res) => {
  const results = await Promise.all(
    config.services.map(async (svc) => {
      const st = poller.getState(svc.id);
      if (st && st.status === 'DOWN') {
        return { id: svc.id, name: svc.name, status: st.status, error: 'Service is DOWN', tasks: [] };
      }
      try {
        const doc = await actuator.getScheduledTasks(svc.url, LIVE_OPTS);
        return { id: svc.id, name: svc.name, status: st ? st.status : 'UNKNOWN', error: null, tasks: normalizeScheduledTasks(doc) };
      } catch (err) {
        const msg = err.status === 404 ? 'scheduledtasks endpoint not exposed' : err.message;
        return { id: svc.id, name: svc.name, status: st ? st.status : 'UNKNOWN', error: msg, tasks: [] };
      }
    })
  );
  res.json(results);
}));

module.exports = router;
