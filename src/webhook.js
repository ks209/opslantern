'use strict';

/**
 * Google Chat incoming webhooks: validation, masking and error texts. Pure.
 *
 * The URL is a credential - whoever has it can post to the space - so nothing
 * returned from here for display or logging may contain its key or token.
 */

const { ConfigError } = require('./configEdit');

const SEVERITIES = ['critical', 'serious', 'warning'];

/**
 * Only Google Chat's own host is accepted: the server POSTs to this address, so
 * an open field would let anyone signed in send requests into the network.
 */
function parseWebhookUrl(raw) {
  let url;
  try {
    url = new URL(String(raw || '').trim());
  } catch {
    throw new ConfigError('That is not a URL. Copy the whole webhook link from Google Chat');
  }
  if (url.protocol !== 'https:' || url.host !== 'chat.googleapis.com' || url.username || url.password) {
    throw new ConfigError('A Google Chat webhook starts with https://chat.googleapis.com/');
  }
  if (!/^\/v1\/spaces\/[\w-]+\/messages$/.test(url.pathname) || !url.searchParams.get('key') || !url.searchParams.get('token')) {
    throw new ConfigError('The webhook link is incomplete. It should contain /messages?key=...&token=...');
  }
  return url.href;
}

/** "Google Chat space AAQA…", enough to tell two spaces apart. '' when there is no URL. */
function maskWebhook(url) {
  if (!url) return '';
  const [, space] = String(url).match(/^https:\/\/chat\.googleapis\.com\/v1\/spaces\/([\w-]+)\/messages/) || [];
  return space ? `Google Chat space ${space.slice(0, 4)}…` : 'a custom webhook';
}

/** List or comma-separated string -> known severities, most severe first. */
function parseSeverities(raw) {
  const wanted = new Set((Array.isArray(raw) ? raw : String(raw || '').split(',')).map((s) => String(s).trim().toLowerCase()));
  return SEVERITIES.filter((s) => wanted.has(s));
}

/** What went wrong with a send. The raw error quotes the URL, so it is never passed on. */
function explainSendError(err) {
  if (err.status === 400) return 'Google Chat rejected the message (HTTP 400). The webhook link may be incomplete';
  if (err.status === 401 || err.status === 403 || err.status === 404) {
    return `Google Chat does not accept this webhook (HTTP ${err.status}). It may have been deleted or replaced`;
  }
  if (err.status === 429) return 'Google Chat is rate limiting this space (HTTP 429)';
  if (err.status) return `Google Chat answered HTTP ${err.status}`;
  const code = err.cause && err.cause.code;
  if (code) return `Could not reach Google Chat (${code})`;
  return /^Timeout/.test(err.message) ? 'Google Chat did not answer in time' : 'Could not reach Google Chat';
}

module.exports = { SEVERITIES, parseWebhookUrl, maskWebhook, parseSeverities, explainSendError };
