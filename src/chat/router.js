'use strict';

/**
 * POST /chat - the Google Chat app endpoint.
 *
 * This is the only route that has to be reachable from outside the VPN, so it
 * is deliberately paranoid, in this order:
 *
 *   1. the feature must be switched on (CHAT_PROJECT_NUMBER set)
 *   2. the request must carry a valid Google-signed JWT for this app
 *      (src/chat/verify.js)
 *   3. the space must be on CHAT_ALLOWED_SPACES, when that is set
 *   4. the sender must be a human, not another app
 *   5. a per-space rate limit stops loops and floods
 *   6. only then does the text reach the command engine, where write
 *      commands additionally require an admin email
 *
 * Chat expects a JSON reply ({ text }) which it posts back into the space, so
 * failures are reported to the user there rather than as HTTP errors.
 */

const express = require('express');
const config = require('../config');
const logger = require('../logger');
const commands = require('./commands');
const { verifyRequest } = require('./verify');

const router = express.Router();

/* Per-space rate limit. */
const WINDOW_MS = 60000;
const MAX_PER_WINDOW = 20;
const buckets = new Map(); // space -> { count, windowStart }

function rateLimited(space) {
  const now = Date.now();
  const bucket = buckets.get(space);
  if (!bucket || now - bucket.windowStart > WINDOW_MS) {
    buckets.set(space, { count: 1, windowStart: now });
    return false;
  }
  bucket.count++;
  return bucket.count > MAX_PER_WINDOW;
}

const WELCOME =
  'OpsLantern connected. Try `/status`, `/alerts`, `/deps`, `/probes`, `/expiring` ' +
  'or `/help` for the full list.';

router.post('/', async (req, res) => {
  if (!config.chatEnabled) return res.status(404).json({ error: 'Not found' });

  const check = await verifyRequest(req.get('authorization'), config.chatAudience);
  if (!check.ok) {
    logger.warn(`Rejected /chat request from ${req.ip}: ${check.error}`);
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const event = req.body || {};
  const space = (event.space && event.space.name) || '';
  const user = event.user || (event.message && event.message.sender) || {};

  if (config.chatAllowedSpaces.size && !config.chatAllowedSpaces.has(space)) {
    logger.warn(`Chat request from space "${space}" which is not on CHAT_ALLOWED_SPACES`);
    return res.json({ text: 'This dashboard is not configured to answer in this space.' });
  }

  if (event.type === 'ADDED_TO_SPACE') return res.json({ text: WELCOME });
  if (event.type === 'REMOVED_FROM_SPACE') return res.status(200).end();
  if (event.type && event.type !== 'MESSAGE') return res.json({ text: WELCOME });

  if (user.type === 'BOT') return res.status(200).end(); // never answer another app

  if (rateLimited(space)) {
    logger.warn(`Chat rate limit hit for space ${space}`);
    return res.json({ text: 'Too many commands in the last minute - try again shortly.' });
  }

  const message = event.message || {};
  // argumentText is the text minus the slash command / mention, when present.
  const text = message.argumentText || message.text || '';
  const actor = { email: user.email || '', displayName: user.displayName || '' };

  try {
    const reply = await commands.run(text, actor);
    logger.info(`Chat command from ${actor.email || actor.displayName || 'unknown'} in ${space}: ${String(text).trim().slice(0, 120)}`);
    return res.json({ text: reply });
  } catch (err) {
    logger.error('Chat command failed:', err.stack || err.message);
    return res.json({ text: 'That command failed - check the dashboard logs.' });
  }
});

module.exports = router;
