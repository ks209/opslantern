'use strict';

/**
 * Alert notifications -> Google Chat incoming webhook.
 *
 * Configure GCHAT_WEBHOOK_URL in .env (Space -> Apps & integrations ->
 * Webhooks). NOTIFY_SEVERITIES filters which severities are pushed
 * (default: all of critical,serious,warning).
 *
 * Sending is fire-and-forget: a webhook outage must never break the poll
 * loop, so every failure is logged and swallowed.
 */

const actuator = require('./actuator');
const logger = require('./logger');

const webhookUrl = process.env.GCHAT_WEBHOOK_URL || '';

const notifySeverities = new Set(
  String(process.env.NOTIFY_SEVERITIES || 'critical,serious,warning')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)
);

if (webhookUrl) {
  logger.info(`Alert notifications enabled -> Google Chat (severities: ${[...notifySeverities].join(', ')})`);
}

const SEVERITY_ICON = { critical: '🔴', serious: '🟠', warning: '🟡' };

function shouldNotify(severity) {
  return !!webhookUrl && notifySeverities.has(String(severity).toLowerCase());
}

/** True when a Google Chat webhook is configured. */
function isConfigured() {
  return !!webhookUrl;
}

async function send(text) {
  if (!webhookUrl) throw new Error('GCHAT_WEBHOOK_URL is not configured');
  await actuator.fetchJson(webhookUrl, {
    method: 'POST',
    body: { text },
    timeoutMs: 5000,
    retries: 1,
  });
}

/** Fire-and-forget wrapper: alert notifications must never break polling. */
function sendSafe(text) {
  send(text).catch((err) => logger.error('Google Chat notification failed:', err.message));
}

function formatDuration(startedIso) {
  const sec = Math.max(0, (Date.now() - new Date(startedIso).getTime()) / 1000);
  if (sec < 90) return `${Math.round(sec)}s`;
  if (sec < 5400) return `${Math.round(sec / 60)}m`;
  if (sec < 129600) return `${(sec / 3600).toFixed(1)}h`;
  return `${(sec / 86400).toFixed(1)}d`;
}

/** Called when a new alert opens. `alert` matches the db.openAlert payload. */
function notifyOpened(alert) {
  if (!shouldNotify(alert.severity)) return;
  const icon = SEVERITY_ICON[alert.severity] || '⚠️';
  sendSafe(`${icon} *[${String(alert.severity).toUpperCase()}]* ${alert.message}`);
}

/** Called when an alert resolves. `alertRow` is the SQLite row that was active. */
function notifyResolved(alertRow) {
  if (!shouldNotify(alertRow.severity)) return;
  sendSafe(
    `✅ *RESOLVED* ${alertRow.service_name}: ${alertRow.rule_name}` +
    ` (lasted ${formatDuration(alertRow.started_at)})`
  );
}

module.exports = { notifyOpened, notifyResolved, send, isConfigured };
