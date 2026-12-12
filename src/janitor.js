'use strict';

/**
 * Database janitor: keeps the SQLite file from growing without bound.
 *
 * Runs shortly after boot and then every hour:
 *   1. Age-based retention - metric points older than METRICS_RETENTION_DAYS
 *      and RESOLVED alerts older than ALERT_RETENTION_DAYS are deleted.
 *   2. Size cap - if the on-disk footprint (db + WAL) still exceeds
 *      DB_MAX_SIZE_MB, the oldest metric points are deleted in batches until
 *      the file is back under the cap. Alert rules and ACTIVE alerts are
 *      never touched.
 *
 * Deletes actually shrink the file because the database runs with
 * auto_vacuum=INCREMENTAL (see db.js) and the janitor runs an incremental
 * vacuum + WAL checkpoint after cleaning.
 */

const config = require('./config');
const logger = require('./logger');
const db = require('./db');

const RUN_INTERVAL_MS = 60 * 60 * 1000; // hourly
const MAX_PASSES = 60;                  // hard stop for one janitor run

let timer = null;

function mb(bytes) {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function runOnce() {
  const started = Date.now();
  try {
    /* 1. Age-based retention */
    const metricCutoff = Date.now() - config.metricsRetentionDays * 86400000;
    const prunedMetrics = db.pruneMetricsOlderThan(metricCutoff);

    const alertCutoff = new Date(Date.now() - config.alertRetentionDays * 86400000).toISOString();
    const prunedAlerts = db.pruneResolvedAlertsOlderThan(alertCutoff);

    // Lapsed mute windows and old audit rows (audit follows alert retention).
    db.pruneExpiredMutes();
    db.pruneAuditOlderThan(alertCutoff);

    // Status changes feed the 30-day SLO view, so keep at least 35 days;
    // restart/deploy markers follow alert retention. Both keep each
    // service's latest row so the state at the window start stays known.
    const eventDays = Math.max(35, config.alertRetentionDays);
    db.pruneStatusEventsOlderThan(Date.now() - eventDays * 86400000);
    db.pruneServiceEventsOlderThan(Date.now() - config.alertRetentionDays * 86400000);

    /* 2. Size cap - drop oldest metrics until the file fits */
    const capBytes = config.dbMaxSizeMb * 1024 * 1024;
    let capDeleted = 0;
    let passes = 0;
    if (prunedMetrics > 0 || prunedAlerts > 0) {
      db.incrementalVacuum();
      db.checkpointWal();
    }
    while (db.dbSizeBytes() > capBytes && passes < MAX_PASSES) {
      // Trim the oldest ~10% per pass so we stop close to the cap instead of
      // overshooting and throwing away history we could have kept.
      const batch = Math.max(1000, Math.ceil(db.countMetrics() * 0.1));
      const deleted = db.deleteOldestMetrics(batch);
      if (deleted === 0) break; // nothing left to delete - cap is from alerts/rules
      capDeleted += deleted;
      db.incrementalVacuum();
      db.checkpointWal();
      passes++;
    }

    const size = db.dbSizeBytes();
    if (prunedMetrics || prunedAlerts || capDeleted) {
      logger.info(
        `Janitor: removed ${prunedMetrics} old metric point(s), ${prunedAlerts} old resolved alert(s)` +
        (capDeleted ? `, ${capDeleted} point(s) for the ${config.dbMaxSizeMb} MB size cap` : '') +
        ` - db is now ${mb(size)} (${Date.now() - started}ms)`
      );
    } else {
      logger.debug(`Janitor: nothing to clean - db is ${mb(size)}`);
    }
    if (size > capBytes) {
      logger.warn(
        `Janitor: database is still ${mb(size)} (cap ${config.dbMaxSizeMb} MB) after cleaning - ` +
        `consider raising DB_MAX_SIZE_MB or lowering ALERT_RETENTION_DAYS`
      );
    }
  } catch (err) {
    logger.error('Janitor run failed:', err.message);
  }
}

function start() {
  logger.info(
    `Janitor: keeping ${config.metricsRetentionDays}d of metrics, ` +
    `${config.alertRetentionDays}d of resolved alerts, db capped at ${config.dbMaxSizeMb} MB`
  );
  // First run soon after boot (off the critical startup path), then hourly.
  const bootTimer = setTimeout(runOnce, 15 * 1000);
  if (bootTimer.unref) bootTimer.unref();
  timer = setInterval(runOnce, RUN_INTERVAL_MS);
  if (timer.unref) timer.unref();
}

function stop() {
  if (timer) clearInterval(timer);
  timer = null;
}

module.exports = { start, stop, runOnce };
