'use strict';

/**
 * Pure parsing helpers for chat commands (no config, no SQLite) so they can
 * be unit-tested.
 */

/** "30m" / "2h" / "1d" -> minutes; null when unparseable. */
function parseDuration(text) {
  const m = /^(\d+)\s*(m|min|mins|h|hr|hrs|d)$/i.exec(String(text || '').trim());
  if (!m) return null;
  const value = parseInt(m[1], 10);
  const unit = m[2].toLowerCase();
  if (!value) return null;
  if (unit === 'd') return value * 1440;
  if (unit.startsWith('h')) return value * 60;
  return value;
}

/**
 * "22:30" -> the next time the server clock reads 22:30 (today, or tomorrow
 * if that has passed). Server-local, like DIGEST_TIME. null when invalid.
 */
function parseClock(text, now = new Date()) {
  const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(String(text || '').trim());
  if (!m) return null;
  const at = new Date(now);
  at.setHours(parseInt(m[1], 10), parseInt(m[2], 10), 0, 0);
  if (at.getTime() <= now.getTime()) at.setDate(at.getDate() + 1);
  return at;
}

/**
 * Strip a leading @mention of the app, then split "/cmd arg arg".
 * Both "/status kyc" and "status kyc" work (a DM needs no slash).
 */
function parse(text) {
  const cleaned = String(text || '')
    .replace(/^\s*@[^\s]+\s*/, '')
    .trim();
  if (!cleaned) return { name: 'help', args: [] };
  const tokens = cleaned.split(/\s+/);
  const name = tokens[0].replace(/^\//, '').toLowerCase();
  return { name, args: tokens.slice(1) };
}

/**
 * Arguments of /mute after the scope: "<duration> [at HH:MM] [reason…]".
 * @returns {{ minutes:number|null, startsAt:Date|null, reason:string, error?:string }}
 */
function parseMuteArgs(args, now = new Date()) {
  const minutes = parseDuration(args[0]);
  let rest = args.slice(1);
  let startsAt = null;
  if (rest[0] && rest[0].toLowerCase() === 'at') {
    startsAt = parseClock(rest[1], now);
    if (!startsAt) return { minutes, startsAt: null, reason: '', error: `"${rest[1] || ''}" is not a HH:MM time` };
    rest = rest.slice(2);
  }
  return { minutes, startsAt, reason: rest.join(' ').trim() };
}

module.exports = { parse, parseDuration, parseClock, parseMuteArgs };
