'use strict';

/**
 * /api/notifications - the Google Chat webhook, set from the Alerts page.
 * Mounted behind the session check in routes/api.js. Answers describe the
 * webhook but never contain it.
 */

const express = require('express');
const db = require('../db');
const logger = require('../logger');
const notifier = require('../notifier');
const { ConfigError } = require('../configEdit');
const { SEVERITIES, parseWebhookUrl, parseSeverities } = require('../webhook');

const router = express.Router();

const handle = (fn) => async (req, res, next) => {
  try {
    await fn(req, res);
  } catch (err) {
    if (err instanceof ConfigError) res.status(err.status).json({ error: err.message });
    else next(err);
  }
};

function audit(req, action) {
  const actor = req.session.user.username;
  const { target, severities } = notifier.describe();
  db.insertAudit({
    actor, source: 'web', action: `notifications.${action}`, target: 'google-chat',
    detail: target ? `${target}: ${severities.join(', ')}` : 'off',
  });
  logger.info(`Notification settings: ${action} by ${actor}`);
}

router.get('/', (req, res) => res.json(notifier.describe()));

/** { url?, severities }. No url keeps the current one. */
router.put('/', handle((req, res) => {
  const body = req.body || {};
  const severities = parseSeverities(body.severities);
  if (!severities.length) throw new ConfigError(`Choose at least one severity: ${SEVERITIES.join(', ')}`);
  const url = body.url ? parseWebhookUrl(body.url) : null;
  if (!url && !notifier.isConfigured()) throw new ConfigError('Paste the webhook link first');
  notifier.configure({ url, severities });
  audit(req, 'update');
  res.json(notifier.describe());
}));

/** Post a test message, to { url } before saving it or else to the current webhook. */
router.post('/test', handle(async (req, res) => {
  const url = req.body && req.body.url ? parseWebhookUrl(req.body.url) : null;
  if (!url && !notifier.isConfigured()) throw new ConfigError('Paste the webhook link first');
  try {
    await notifier.send(`✅ OpsLantern is connected. Test sent by ${req.session.user.username}.`, { url, retries: 0 });
  } catch (err) {
    throw new ConfigError(err.message, 502);
  }
  res.json({ ok: true });
}));

/** Forget what was set here; GCHAT_WEBHOOK_URL in .env applies again if there is one. */
router.delete('/', handle((req, res) => {
  notifier.reset();
  audit(req, 'remove');
  res.json(notifier.describe());
}));

module.exports = router;
