'use strict';

/**
 * /api/config/* - the Endpoints page. Mounted behind the session check in
 * routes/api.js. Test calls return a checklist, never the raw response.
 */

const express = require('express');
const actuator = require('../actuator');
const configStore = require('../configStore');
const db = require('../db');
const logger = require('../logger');
const probes = require('../probes');
const { ConfigError, normalizeServiceUrl, buildProbe, explainCheck } = require('../configEdit');

const router = express.Router();

const handle = (fn) => async (req, res, next) => {
  try {
    await fn(req, res);
  } catch (err) {
    if (err instanceof ConfigError) res.status(err.status).json({ error: err.message });
    else next(err);
  }
};

router.get('/', (req, res) => res.json(configStore.describe()));

/** Try a service URL before saving it. */
router.post('/services/test', handle(async (req, res) => {
  const url = normalizeServiceUrl(req.body && req.body.url);
  const attempt = (path, opts) =>
    actuator.fetchJson(`${url}/actuator/${path}`, { retries: 0, ...opts })
      .then((value) => ({ ok: true, value }))
      .catch((err) => ({ ok: false, status: err.status, message: (err.cause && err.cause.code) || err.message }));

  const started = Date.now();
  const health = await attempt('health', { allowErrorBody: true });
  // An error page in JSON form is not a health document.
  if (health.ok && !(health.value && typeof health.value.status === 'string')) {
    Object.assign(health, { ok: false, status: health.value && health.value.status, message: 'Unexpected JSON' });
  }
  const ms = Date.now() - started;
  const skipped = { ok: false };
  const [info, metrics, loggers, scheduledtasks] = health.ok
    ? await Promise.all(['info', 'metrics', 'loggers', 'scheduledtasks'].map((path) => attempt(path)))
    : [skipped, skipped, skipped, skipped];
  res.json({ url, ms, ...explainCheck({ health, info, metrics, loggers, scheduledtasks }) });
}));

/** Run a probe once before saving it. */
router.post('/probes/test', handle(async (req, res) => {
  const { service, name, ...rest } = req.body || {}; // neither matters for one request
  const probe = buildProbe({ ...rest, name: 'test' }, [], new Set());
  const result = await probes.execute({ id: 'test', headers: null, timeoutMs: null, expectBody: null, ...probe });
  res.json({
    reachable: result.ok,
    ms: Math.round(result.totalMs || 0),
    checks: [{
      label: result.ok ? 'Passes' : 'Fails',
      state: result.ok ? 'ok' : 'fail',
      detail: result.ok ? `HTTP ${result.status}` : result.error || result.reason,
    }],
  });
}));

for (const kind of ['services', 'probes']) {
  const audit = (req, action, target) => {
    const actor = req.session.user.username;
    db.insertAudit({ actor, source: 'web', action: `${kind.slice(0, -1)}.${action}`, target, detail: req.body && req.body.url });
    logger.info(`${kind.slice(0, -1)} "${target}" ${action} by ${actor}`);
  };

  router.post(`/${kind}`, handle((req, res) => {
    const id = configStore.save(kind, null, req.body);
    audit(req, 'add', id);
    res.status(201).json({ id });
  }));
  router.put(`/${kind}/:id`, handle((req, res) => {
    const id = configStore.save(kind, req.params.id, req.body);
    audit(req, 'update', id);
    res.json({ id });
  }));
  router.delete(`/${kind}/:id`, handle((req, res) => {
    configStore.remove(kind, req.params.id);
    audit(req, 'remove', req.params.id);
    res.json({ ok: true });
  }));
}

module.exports = router;
