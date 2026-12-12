'use strict';

/**
 * Alert notifications -> Google Chat incoming webhook.
 *
 * Set on the Alerts page (stored in SQLite) or with GCHAT_WEBHOOK_URL and
 * NOTIFY_SEVERITIES in .env. The page wins; removing it there falls back to
 * .env. Read on every send, so changes apply without a restart.
 *
 * Sending is fire-and-forget: a webhook outage must never break the poll
 * loop, so every failure is logged and swallowed.
 */

const actuator = require('./actuator');
const config = require('./config');
const db = require('./db');
const logger = require('./logger');
const { SEVERITIES, maskWebhook, parseSeverities, explainSendError } = require('./webhook');

const SETTING = 'notifications';
const envUrl = process.env.GCHAT_WEBHOOK_URL || '';
const envSeverities = parseSeverities(process.env.NOTIFY_SEVERITIES || SEVERITIES);

let saved = db.getSetting(SETTING) || {}; // { url?, severities? } from the Alerts page

const webhookUrl = () => saved.url || envUrl;
const severities = () => saved.severities || envSeverities;

if (webhookUrl()) {
  logger.info(`Alert notifications enabled -> ${maskWebhook(webhookUrl())} (severities: ${severities().join(', ')})`);
}

/** Save from the Alerts page. No url keeps the one in use, wherever it came from. */
function configure({ url, severities: chosen }) {
  const next = { ...saved, severities: chosen };
  if (url) next.url = url;
  db.setSetting(SETTING, next);
  saved = next;
}

/** Forget what the Alerts page saved. */
function reset() {
  db.deleteSetting(SETTING);
  saved = {};
}

/** Current state for the UI. Never includes the URL itself. */
function describe() {
  return {
    configured: isConfigured(),
    source: saved.url ? 'ui' : envUrl ? 'env' : null,
    target: maskWebhook(webhookUrl()),
    severities: severities(),
    saved: !!(saved.url || saved.severities),
    envConfigured: !!envUrl,
    digestTime: config.digestTime,
  };
}

const SEVERITY_ICON = { critical: '🔴', serious: '🟠', warning: '🟡' };

function shouldNotify(severity) {
  return isConfigured() && severities().includes(String(severity).toLowerCase());
}

/** True when a Google Chat webhook is configured. */
function isConfigured() {
  return !!webhookUrl();
}

/** Post to the current webhook, or to `url` when testing one before saving it. */
async function send(text, { url, retries = 1 } = {}) {
  const target = url || webhookUrl();
  if (!target) throw new Error('No Google Chat webhook yet. Add one on the Alerts page, under Notifications');
  try {
    await actuator.fetchJson(target, { method: 'POST', body: { text }, timeoutMs: 5000, retries });
  } catch (err) {
    throw new Error(explainSendError(err)); // the original message quotes the URL and its token
  }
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

module.exports = { notifyOpened, notifyResolved, send, isConfigured, configure, reset, describe };
