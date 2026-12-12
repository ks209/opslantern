'use strict';

/**
 * Temporary logger level changes, with an automatic revert.
 *
 * Changing a level on a live production service is the one genuinely
 * destructive thing this dashboard can do: a forgotten DEBUG on a busy
 * service fills disks and floods log pipelines. Every change made through
 * this module records the level the logger had before, applies the new one,
 * and schedules a revert.
 *
 * The timers are in memory, so a dashboard restart drops pending reverts -
 * that is logged loudly when the change is made, and the pending list is
 * exposed so the UI can show what is still due to revert.
 */

const actuator = require('./actuator');
const db = require('./db');
const logger = require('./logger');

/* key -> { serviceId, serviceName, loggerName, level, revertTo, revertAt, actor, source, timer } */
const pending = new Map();

const LIVE_OPTS = { retries: 0 };

function keyOf(serviceId, loggerName) {
  return `${serviceId}|${loggerName}`;
}

/** The level currently configured for one logger (null = inherited). */
async function configuredLevel(service, loggerName) {
  try {
    const doc = await actuator.getLoggers(service.url, LIVE_OPTS);
    const entry = doc && doc.loggers && doc.loggers[loggerName];
    return (entry && entry.configuredLevel) || null;
  } catch (err) {
    logger.debug(`Could not read current level of ${loggerName} on ${service.id}: ${err.message}`);
    return null;
  }
}

async function applyRevert(entry) {
  pending.delete(keyOf(entry.serviceId, entry.loggerName));
  try {
    await actuator.setLoggerLevel(entry.service.url, entry.loggerName, entry.revertTo);
    logger.info(
      `Logger "${entry.loggerName}" on ${entry.serviceId} reverted to ` +
      `${entry.revertTo || 'inherited'} (set by ${entry.actor})`
    );
    db.insertAudit({
      actor: 'system',
      source: 'system',
      action: 'logger.revert',
      target: `${entry.serviceId}/${entry.loggerName}`,
      detail: `${entry.level} -> ${entry.revertTo || 'inherited'} (auto-revert of ${entry.actor}'s change)`,
    });
  } catch (err) {
    logger.error(`Auto-revert failed for ${entry.loggerName} on ${entry.serviceId}: ${err.message}`);
    db.insertAudit({
      actor: 'system',
      source: 'system',
      action: 'logger.revert-failed',
      target: `${entry.serviceId}/${entry.loggerName}`,
      detail: err.message,
    });
  }
}

/**
 * Set a logger level and schedule the revert.
 *
 * @param {object}  opts.service      service from config (id, name, url)
 * @param {string}  opts.loggerName
 * @param {string}  opts.level        new level (already validated/uppercased)
 * @param {string}  opts.actor        who asked (email / username)
 * @param {string}  opts.source       'chat' | 'web'
 * @param {number}  opts.minutes      revert after this many minutes
 * @returns {Promise<{revertTo: string|null, revertAt: string}>}
 */
async function setTemporary({ service, loggerName, level, actor, source, minutes }) {
  const previous = await configuredLevel(service, loggerName);

  await actuator.setLoggerLevel(service.url, loggerName, level);

  const key = keyOf(service.id, loggerName);
  const existing = pending.get(key);
  // Re-setting the same logger keeps the ORIGINAL level to go back to, so
  // repeated changes can't make the revert target drift to DEBUG.
  const revertTo = existing ? existing.revertTo : previous;
  if (existing) clearTimeout(existing.timer);

  const delayMs = Math.max(1, minutes) * 60000;
  const entry = {
    service,
    serviceId: service.id,
    serviceName: service.name,
    loggerName,
    level,
    revertTo,
    revertAt: new Date(Date.now() + delayMs).toISOString(),
    actor,
    source,
  };
  entry.timer = setTimeout(() => { applyRevert(entry); }, delayMs);
  if (entry.timer.unref) entry.timer.unref();
  pending.set(key, entry);

  db.insertAudit({
    actor,
    source,
    action: 'logger.set',
    target: `${service.id}/${loggerName}`,
    detail: `${revertTo || 'inherited'} -> ${level}, auto-revert at ${entry.revertAt}`,
  });
  logger.warn(
    `Logger "${loggerName}" on ${service.id} set to ${level} by ${actor} (${source}); ` +
    `auto-revert in ${minutes}m - a dashboard restart before then cancels the revert`
  );

  return { revertTo, revertAt: entry.revertAt };
}

/** Pending reverts, for the UI / chat. */
function listPending() {
  return [...pending.values()].map((e) => ({
    serviceId: e.serviceId,
    serviceName: e.serviceName,
    loggerName: e.loggerName,
    level: e.level,
    revertTo: e.revertTo,
    revertAt: e.revertAt,
    actor: e.actor,
    source: e.source,
  }));
}

/** Revert one pending change immediately. */
async function revertNow(serviceId, loggerName) {
  const entry = pending.get(keyOf(serviceId, loggerName));
  if (!entry) return false;
  clearTimeout(entry.timer);
  await applyRevert(entry);
  return true;
}

function stop() {
  for (const entry of pending.values()) clearTimeout(entry.timer);
  pending.clear();
}

module.exports = { setTemporary, listPending, revertNow, stop };
