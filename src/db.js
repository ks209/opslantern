'use strict';

/**
 * SQLite persistence (better-sqlite3, synchronous API).
 *
 * Tables:
 *   - `alerts`       alert history (opened / resolved by the alert engine)
 *   - `alert_rules`  UI-editable alert rules (seeded from alert-rules.json)
 *   - `metrics`      per-poll metric history points (charts survive restarts;
 *                    the fleet-wide aggregate is stored under AGGREGATE_ID)
 *   - `mutes`        notification mute windows (service or '*', with an expiry)
 *   - `audit`        who changed what, from the web UI or Google Chat
 *   - `status_events` one row per service status change (SLO availability)
 *   - `service_events` detected restarts / deploys (chart markers, alert context)
 *
 * The janitor (src/janitor.js) prunes metrics/alerts by age and enforces a
 * total database size cap; incremental auto-vacuum lets deletes actually
 * shrink the file without a blocking full VACUUM.
 */

const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const config = require('./config');
const logger = require('./logger');

/** service_id under which the fleet-wide aggregate history is stored. */
const AGGREGATE_ID = '__fleet__';

fs.mkdirSync(path.dirname(config.dbFile), { recursive: true });

const db = new Database(config.dbFile);
db.pragma('journal_mode = WAL'); // better concurrency for reads while polling writes

// Incremental auto-vacuum so the janitor can return freed pages to the OS
// without a blocking full VACUUM. Changing the mode on an existing database
// only takes effect after one VACUUM, so do that once when needed.
if (db.pragma('auto_vacuum', { simple: true }) !== 2) {
  logger.info('Enabling incremental auto-vacuum on the database (one-time VACUUM)…');
  db.pragma('auto_vacuum = INCREMENTAL');
  db.exec('VACUUM');
}

db.exec(`
  CREATE TABLE IF NOT EXISTS alerts (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    rule_id      TEXT NOT NULL,
    rule_name    TEXT NOT NULL,
    service_id   TEXT NOT NULL,
    service_name TEXT NOT NULL,
    severity     TEXT NOT NULL,
    message      TEXT NOT NULL,
    value        REAL,
    threshold    REAL,
    status       TEXT NOT NULL DEFAULT 'ACTIVE',
    started_at   TEXT NOT NULL,
    resolved_at  TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_alerts_status  ON alerts(status);
  CREATE INDEX IF NOT EXISTS idx_alerts_service ON alerts(service_id, rule_id);

  CREATE TABLE IF NOT EXISTS alert_rules (
    id       TEXT PRIMARY KEY,
    name     TEXT NOT NULL,
    metric   TEXT NOT NULL,
    operator TEXT NOT NULL,
    value    TEXT NOT NULL,
    severity TEXT NOT NULL,
    enabled  INTEGER NOT NULL DEFAULT 1
  );

  CREATE TABLE IF NOT EXISTS status_events (
    service_id TEXT NOT NULL,
    status     TEXT NOT NULL,
    at         INTEGER NOT NULL  -- epoch ms
  );
  CREATE INDEX IF NOT EXISTS idx_status_events_service_at ON status_events(service_id, at);

  CREATE TABLE IF NOT EXISTS metrics (
    service_id     TEXT NOT NULL,
    t              INTEGER NOT NULL,  -- epoch ms
    cpu            REAL,
    sys_cpu        REAL,
    heap_used      REAL,
    heap_max       REAL,
    heap_percent   REAL,
    non_heap_used  REAL,
    threads        REAL,
    rps            REAL,
    error_rate     REAL,
    avg_ms         REAL,
    hikari_active  REAL,
    hikari_idle    REAL,
    hikari_pending REAL,
    disk_percent   REAL
  );
  CREATE INDEX IF NOT EXISTS idx_metrics_service_t ON metrics(service_id, t);
  CREATE INDEX IF NOT EXISTS idx_metrics_t ON metrics(t);

  CREATE TABLE IF NOT EXISTS mutes (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    scope      TEXT NOT NULL,  -- service id, an id segment, group:<id>, or '*' for everything
    until      TEXT NOT NULL,  -- ISO; a mute is over when this passes
    reason     TEXT,
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_mutes_until ON mutes(until);

  CREATE TABLE IF NOT EXISTS audit (
    id     INTEGER PRIMARY KEY AUTOINCREMENT,
    at     TEXT NOT NULL,
    actor  TEXT NOT NULL,
    source TEXT NOT NULL,  -- 'web' | 'chat' | 'system'
    action TEXT NOT NULL,
    target TEXT,
    detail TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_audit_at ON audit(at);

  -- Settings made in the UI. May hold secrets (the Chat webhook): never log values.
  CREATE TABLE IF NOT EXISTS settings (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS service_events (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    service_id   TEXT NOT NULL,
    kind         TEXT NOT NULL,    -- 'deploy' | 'restart'
    at           INTEGER NOT NULL, -- epoch ms the process started
    version      TEXT,
    prev_version TEXT,
    build        TEXT              -- src/deployDetect.js buildFingerprint()
  );
  CREATE INDEX IF NOT EXISTS idx_service_events_at ON service_events(at);
  CREATE INDEX IF NOT EXISTS idx_service_events_service_at ON service_events(service_id, at);
`);

/* Columns added after the first release - existing databases get them here. */
const alertColumns = new Set(db.prepare('PRAGMA table_info(alerts)').all().map((c) => c.name));
if (!alertColumns.has('acked_by')) db.exec('ALTER TABLE alerts ADD COLUMN acked_by TEXT');
if (!alertColumns.has('acked_at')) db.exec('ALTER TABLE alerts ADD COLUMN acked_at TEXT');
// Scheduled (maintenance) mutes: NULL means "starts immediately".
const muteColumns = new Set(db.prepare('PRAGMA table_info(mutes)').all().map((c) => c.name));
if (!muteColumns.has('starts_at')) db.exec('ALTER TABLE mutes ADD COLUMN starts_at TEXT');

const stmts = {
  findActive: db.prepare(
    `SELECT * FROM alerts WHERE status = 'ACTIVE' AND rule_id = ? AND service_id = ? LIMIT 1`
  ),
  insert: db.prepare(
    `INSERT INTO alerts (rule_id, rule_name, service_id, service_name, severity, message, value, threshold, status, started_at)
     VALUES (@ruleId, @ruleName, @serviceId, @serviceName, @severity, @message, @value, @threshold, 'ACTIVE', @startedAt)`
  ),
  resolve: db.prepare(
    `UPDATE alerts SET status = 'RESOLVED', resolved_at = ? WHERE id = ?`
  ),
  listActive: db.prepare(
    `SELECT * FROM alerts WHERE status = 'ACTIVE' ORDER BY started_at DESC`
  ),
  listResolved: db.prepare(
    `SELECT * FROM alerts WHERE status = 'RESOLVED' ORDER BY resolved_at DESC LIMIT ?`
  ),
  listHistory: db.prepare(
    `SELECT * FROM alerts ORDER BY started_at DESC LIMIT ?`
  ),
  resolveOrphans: db.prepare(
    `UPDATE alerts SET status = 'RESOLVED', resolved_at = @at
     WHERE status = 'ACTIVE'
       AND service_id NOT IN (SELECT value FROM json_each(@ids))
       AND NOT EXISTS (
         SELECT 1 FROM json_each(@prefixes) p WHERE service_id LIKE p.value || '%'
       )`
  ),
  resolveByRule: db.prepare(
    `UPDATE alerts SET status = 'RESOLVED', resolved_at = ? WHERE status = 'ACTIVE' AND rule_id = ?`
  ),

  /* alert_rules */
  seedRule: db.prepare(
    `INSERT OR IGNORE INTO alert_rules (id, name, metric, operator, value, severity, enabled)
     VALUES (@id, @name, @metric, @operator, @value, @severity, 1)`
  ),
  listRules: db.prepare(`SELECT * FROM alert_rules ORDER BY name`),
  listEnabledRules: db.prepare(`SELECT * FROM alert_rules WHERE enabled = 1 ORDER BY name`),
  getRule: db.prepare(`SELECT * FROM alert_rules WHERE id = ?`),
  insertRule: db.prepare(
    `INSERT INTO alert_rules (id, name, metric, operator, value, severity, enabled)
     VALUES (@id, @name, @metric, @operator, @value, @severity, @enabled)`
  ),
  updateRule: db.prepare(
    `UPDATE alert_rules SET name = @name, metric = @metric, operator = @operator,
       value = @value, severity = @severity, enabled = @enabled WHERE id = @id`
  ),
  deleteRule: db.prepare(`DELETE FROM alert_rules WHERE id = ?`),

  /* metrics history */
  insertMetric: db.prepare(
    `INSERT INTO metrics (service_id, t, cpu, sys_cpu, heap_used, heap_max, heap_percent,
       non_heap_used, threads, rps, error_rate, avg_ms, hikari_active, hikari_idle,
       hikari_pending, disk_percent)
     VALUES (@serviceId, @t, @cpu, @sysCpu, @heapUsed, @heapMax, @heapPercent,
       @nonHeapUsed, @threads, @rps, @errorRate, @avgMs, @hikariActive, @hikariIdle,
       @hikariPending, @diskPercent)`
  ),
  // Downsampled read: average each metric per time bucket (MAX for capacity/
  // queue fields where a spike inside the bucket is the interesting value).
  selectMetrics: db.prepare(
    `SELECT CAST(t / @bucketMs AS INTEGER) * @bucketMs AS bt,
       AVG(cpu) AS cpu, AVG(sys_cpu) AS sysCpu,
       AVG(heap_used) AS heapUsed, MAX(heap_max) AS heapMax,
       AVG(heap_percent) AS heapPercent, AVG(non_heap_used) AS nonHeapUsed,
       AVG(threads) AS threads, AVG(rps) AS rps, AVG(error_rate) AS errorRate,
       AVG(avg_ms) AS avgMs, AVG(hikari_active) AS hikariActive,
       AVG(hikari_idle) AS hikariIdle, MAX(hikari_pending) AS hikariPending,
       AVG(disk_percent) AS diskPercent
     FROM metrics
     WHERE service_id = @serviceId AND t >= @sinceMs
     GROUP BY bt ORDER BY bt`
  ),
  pruneMetrics: db.prepare(`DELETE FROM metrics WHERE t < ?`),
  deleteOldestMetrics: db.prepare(
    `DELETE FROM metrics WHERE rowid IN (SELECT rowid FROM metrics ORDER BY t LIMIT ?)`
  ),
  countMetrics: db.prepare(`SELECT COUNT(*) AS n FROM metrics`),
  pruneResolvedAlerts: db.prepare(
    `DELETE FROM alerts WHERE status = 'RESOLVED' AND resolved_at < ?`
  ),
  alertsSince: db.prepare(
    `SELECT * FROM alerts WHERE started_at >= ? ORDER BY started_at DESC`
  ),
  getAlert: db.prepare(`SELECT * FROM alerts WHERE id = ?`),
  ackAlert: db.prepare(
    `UPDATE alerts SET acked_by = @by, acked_at = @at WHERE id = @id AND status = 'ACTIVE'`
  ),

  /* mutes */
  insertMute: db.prepare(
    `INSERT INTO mutes (scope, starts_at, until, reason, created_by, created_at)
     VALUES (@scope, @startsAt, @until, @reason, @createdBy, @createdAt)`
  ),
  // Not lapsed yet - includes scheduled windows that have not started.
  listMutes: db.prepare(`SELECT * FROM mutes WHERE until > ? ORDER BY COALESCE(starts_at, created_at), until`),
  deleteMute: db.prepare(`DELETE FROM mutes WHERE id = ?`),
  deleteMutesByScope: db.prepare(`DELETE FROM mutes WHERE scope = ?`),
  pruneMutes: db.prepare(`DELETE FROM mutes WHERE until <= ?`),

  /* settings */
  getSetting: db.prepare(`SELECT value FROM settings WHERE key = ?`),
  setSetting: db.prepare(`INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`),
  deleteSetting: db.prepare(`DELETE FROM settings WHERE key = ?`),

  /* audit */
  insertAudit: db.prepare(
    `INSERT INTO audit (at, actor, source, action, target, detail)
     VALUES (@at, @actor, @source, @action, @target, @detail)`
  ),
  listAudit: db.prepare(`SELECT * FROM audit ORDER BY at DESC LIMIT ?`),
  pruneAudit: db.prepare(`DELETE FROM audit WHERE at < ?`),

  /* status changes (SLO availability) */
  insertStatusEvent: db.prepare(`INSERT INTO status_events (service_id, status, at) VALUES (?, ?, ?)`),
  lastStatusEvents: db.prepare(
    `SELECT service_id, status, MAX(at) AS at FROM status_events GROUP BY service_id`
  ),
  // Events inside the window plus, per service, the last one before it
  // (the state the window starts in). SQLite returns the row holding MAX(at).
  statusEventsWindow: db.prepare(
    `SELECT service_id, status, at FROM status_events WHERE at >= @from
     UNION ALL
     SELECT service_id, status, MAX(at) AS at FROM status_events WHERE at < @from GROUP BY service_id
     ORDER BY service_id, at`
  ),
  pruneStatusEvents: db.prepare(
    `DELETE FROM status_events WHERE at < @cutoff AND rowid NOT IN (
       SELECT keep_id FROM (SELECT rowid AS keep_id, MAX(at) FROM status_events WHERE at < @cutoff GROUP BY service_id))`
  ),
  firstStatusEventAt: db.prepare(`SELECT MIN(at) AS at FROM status_events`),

  /* restarts / deploys */
  insertServiceEvent: db.prepare(
    `INSERT INTO service_events (service_id, kind, at, version, prev_version, build)
     VALUES (@serviceId, @kind, @at, @version, @prevVersion, @build)`
  ),
  lastServiceEvents: db.prepare(
    `SELECT service_id, kind, MAX(at) AS at, version, prev_version, build FROM service_events GROUP BY service_id`
  ),
  serviceEventsSince: db.prepare(`SELECT * FROM service_events WHERE at >= ? ORDER BY at DESC LIMIT ?`),
  serviceEventsFor: db.prepare(
    `SELECT * FROM service_events WHERE service_id = ? AND at >= ? ORDER BY at DESC LIMIT ?`
  ),
  pruneServiceEvents: db.prepare(
    `DELETE FROM service_events WHERE at < @cutoff AND id NOT IN (
       SELECT keep_id FROM (SELECT id AS keep_id, MAX(at) FROM service_events GROUP BY service_id))`
  ),

  /* request-weighted error rate per service (SLO success rate) */
  errorSli: db.prepare(
    `SELECT service_id, SUM(rps) AS weight, SUM(rps * error_rate) AS weighted_err, MIN(t) AS first_t
     FROM metrics WHERE t >= ? AND rps IS NOT NULL AND rps > 0 AND error_rate IS NOT NULL
     GROUP BY service_id`
  ),
};

/* ---------------- alert rules ------------------------------------- */

/** value is stored as TEXT; status rules compare strings, everything else numbers. */
function rowToRule(row) {
  return {
    id: row.id,
    name: row.name,
    metric: row.metric,
    operator: row.operator,
    value: row.metric === 'status' ? row.value : Number(row.value),
    severity: row.severity,
    enabled: !!row.enabled,
  };
}

/** Insert seed rules that don't exist yet (never overwrites UI edits). */
function seedRules(rules) {
  let added = 0;
  for (const rule of rules) {
    const result = stmts.seedRule.run({ ...rule, value: String(rule.value) });
    added += result.changes;
  }
  if (added > 0) logger.info(`Seeded ${added} alert rule(s) from alert-rules.json`);
}

function listRules() {
  return stmts.listRules.all().map(rowToRule);
}

function listEnabledRules() {
  return stmts.listEnabledRules.all().map(rowToRule);
}

function getRule(id) {
  const row = stmts.getRule.get(id);
  return row ? rowToRule(row) : null;
}

function insertRule(rule) {
  stmts.insertRule.run({ ...rule, value: String(rule.value), enabled: rule.enabled ? 1 : 0 });
}

function updateRule(rule) {
  stmts.updateRule.run({ ...rule, value: String(rule.value), enabled: rule.enabled ? 1 : 0 });
}

function deleteRule(id) {
  stmts.deleteRule.run(id);
}

/** Resolve every ACTIVE alert opened by a rule (used when the rule is deleted/disabled). */
function resolveAlertsByRule(ruleId) {
  return stmts.resolveByRule.run(new Date().toISOString(), ruleId).changes;
}

/** Find the currently ACTIVE alert for a (rule, service) pair, if any. */
function findActive(ruleId, serviceId) {
  return stmts.findActive.get(ruleId, serviceId) || null;
}

/** Open a new ACTIVE alert. Returns the inserted row id. */
function openAlert(alert) {
  const result = stmts.insert.run({
    ...alert,
    value: alert.value == null ? null : Number(alert.value),
    threshold: alert.threshold == null ? null : Number(alert.threshold),
    startedAt: new Date().toISOString(),
  });
  return result.lastInsertRowid;
}

/** Mark an alert RESOLVED. */
function resolveAlert(id) {
  stmts.resolve.run(new Date().toISOString(), id);
}

function listActive() {
  return stmts.listActive.all();
}

function getAlert(id) {
  return stmts.getAlert.get(id) || null;
}

/** Acknowledge an ACTIVE alert. Returns true when a row was updated. */
function ackAlert(id, who) {
  return stmts.ackAlert.run({ id, by: who, at: new Date().toISOString() }).changes > 0;
}

/* ---------------- notification mutes -------------------------------- */

/** Open a mute window. `untilIso` is when it lapses. Returns the new row id. */
function insertMute({ scope, startsAtIso, untilIso, reason, createdBy }) {
  const result = stmts.insertMute.run({
    scope,
    startsAt: startsAtIso || null,
    until: untilIso,
    reason: reason || null,
    createdBy,
    createdAt: new Date().toISOString(),
  });
  return result.lastInsertRowid;
}

/** Mute windows that have not lapsed yet (scheduled ones included - check starts_at). */
function listMutes() {
  return stmts.listMutes.all(new Date().toISOString());
}

function deleteMute(id) {
  return stmts.deleteMute.run(id).changes;
}

/** Drop every mute for one scope (an "unmute <service>" from chat or the UI). */
function deleteMutesByScope(scope) {
  return stmts.deleteMutesByScope.run(scope).changes;
}

/** Janitor helper: forget mutes that lapsed. */
function pruneExpiredMutes() {
  return stmts.pruneMutes.run(new Date().toISOString()).changes;
}

/* ---------------- audit trail --------------------------------------- */

/** Record who did what. Never throws - an audit failure must not break a request. */
/** A JSON value saved from the UI, or null. */
function getSetting(key) {
  const row = stmts.getSetting.get(key);
  return row ? JSON.parse(row.value) : null;
}

function setSetting(key, value) {
  stmts.setSetting.run(key, JSON.stringify(value));
}

function deleteSetting(key) {
  stmts.deleteSetting.run(key);
}

function insertAudit({ actor, source, action, target, detail }) {
  try {
    stmts.insertAudit.run({
      at: new Date().toISOString(),
      actor: String(actor || 'unknown'),
      source: String(source || 'system'),
      action: String(action),
      target: target == null ? null : String(target),
      detail: detail == null ? null : String(detail),
    });
  } catch (err) {
    logger.error('Failed to write audit row:', err.message);
  }
}

function listAudit(limit = 100) {
  return stmts.listAudit.all(Math.min(1000, Math.max(1, limit)));
}

function pruneAuditOlderThan(iso) {
  return stmts.pruneAudit.run(iso).changes;
}

/* ---------------- status changes / restarts / deploys -------------- */

function insertStatusEvent(serviceId, status, atMs) {
  try {
    stmts.insertStatusEvent.run(serviceId, status, atMs);
  } catch (err) {
    logger.error('Failed to record status change:', err.message);
  }
}

/** Map serviceId -> last recorded status (so a restart does not log a fake change). */
function lastStatusByService() {
  return new Map(stmts.lastStatusEvents.all().map((r) => [r.service_id, r.status]));
}

/** Map serviceId -> [{status, at}] covering [fromMs, now], incl. the state at fromMs. */
function statusEventsWindow(fromMs) {
  const out = new Map();
  for (const row of stmts.statusEventsWindow.all({ from: fromMs })) {
    if (row.at == null) continue;
    if (!out.has(row.service_id)) out.set(row.service_id, []);
    out.get(row.service_id).push({ status: row.status, at: row.at });
  }
  for (const list of out.values()) list.sort((a, b) => a.at - b.at);
  return out;
}

function firstStatusEventAt() {
  return stmts.firstStatusEventAt.get().at || null;
}

/** Forget old status changes, keeping each service's latest one before the cutoff. */
function pruneStatusEventsOlderThan(cutoffMs) {
  return stmts.pruneStatusEvents.run({ cutoff: cutoffMs }).changes;
}

function insertServiceEvent(event) {
  try {
    stmts.insertServiceEvent.run({
      serviceId: event.serviceId,
      kind: event.kind,
      at: event.at,
      version: event.version || null,
      prevVersion: event.prevVersion || null,
      build: event.build || null,
    });
  } catch (err) {
    logger.error('Failed to record restart/deploy:', err.message);
  }
}

/** Map serviceId -> its latest restart/deploy row (seeds the poller on boot). */
function lastServiceEvents() {
  return new Map(stmts.lastServiceEvents.all().map((r) => [r.service_id, r]));
}

/** Restarts/deploys since sinceMs, newest first; optionally for one service. */
function listServiceEvents(sinceMs, serviceId = null, limit = 500) {
  return serviceId
    ? stmts.serviceEventsFor.all(serviceId, sinceMs, limit)
    : stmts.serviceEventsSince.all(sinceMs, limit);
}

function pruneServiceEventsOlderThan(cutoffMs) {
  return stmts.pruneServiceEvents.run({ cutoff: cutoffMs }).changes;
}

/** Map serviceId -> { weight, weightedErr, firstT } from persisted metric points. */
function errorSliSince(sinceMs) {
  return new Map(stmts.errorSli.all(sinceMs).map((r) => [r.service_id, {
    weight: r.weight, weightedErr: r.weighted_err, firstT: r.first_t,
  }]));
}

function listResolved(limit = 50) {
  return stmts.listResolved.all(limit);
}

function listHistory(limit = 200) {
  return stmts.listHistory.all(limit);
}

/**
 * Housekeeping at boot: resolve ACTIVE alerts belonging to services that no
 * longer exist in services.json, so removed services don't alert forever.
 *
 * Synthetic alerts (certificates, probes, domains, dependencies) use ids the
 * poller only learns at runtime, so `validPrefixes` keeps whole families of
 * them - e.g. "health:wallet-service:" keeps that service's dependency alerts
 * while still clearing those of a service that was removed.
 */
function resolveOrphanedAlerts(validServiceIds, validPrefixes = []) {
  try {
    const changed = stmts.resolveOrphans.run({
      at: new Date().toISOString(),
      ids: JSON.stringify(validServiceIds),
      prefixes: JSON.stringify(validPrefixes),
    }).changes;
    if (changed > 0) logger.info(`Resolved ${changed} orphaned alert(s) for removed services`);
  } catch (err) {
    logger.error('Failed to resolve orphaned alerts:', err.message);
  }
}

/* ---------------- metric history ----------------------------------- */

/** Fields of a poller history point that are persisted per poll. */
const METRIC_POINT_FIELDS = [
  'cpu', 'sysCpu', 'heapUsed', 'heapMax', 'heapPercent', 'nonHeapUsed',
  'threads', 'rps', 'errorRate', 'avgMs',
  'hikariActive', 'hikariIdle', 'hikariPending', 'diskPercent',
];

const insertMetricsTx = db.transaction((rows) => {
  for (const row of rows) stmts.insertMetric.run(row);
});

/**
 * Persist one poll cycle's history points in a single transaction.
 * @param {Array<{serviceId:string, t:number, ...metrics}>} points
 */
function insertMetricPoints(points) {
  if (!points.length) return;
  const rows = points.map((p) => {
    const row = { serviceId: p.serviceId, t: p.t };
    for (const field of METRIC_POINT_FIELDS) {
      row[field] = p[field] != null && Number.isFinite(p[field]) ? p[field] : null;
    }
    return row;
  });
  try {
    insertMetricsTx(rows);
  } catch (err) {
    logger.error('Failed to persist metric points:', err.message);
  }
}

/**
 * Downsampled history for one service (or AGGREGATE_ID for the fleet).
 * Returns chart-shaped points: { t, cpu, sysCpu, ... }.
 */
function getMetricHistory(serviceId, sinceMs, bucketMs) {
  const rows = stmts.selectMetrics.all({
    serviceId,
    sinceMs,
    bucketMs: Math.max(1, Math.round(bucketMs)),
  });
  return rows.map((row) => {
    const point = { t: Math.round(row.bt) };
    for (const field of METRIC_POINT_FIELDS) point[field] = row[field];
    return point;
  });
}

/* ---------------- janitor helpers ----------------------------------- */

/** Delete metric points older than tMs. Returns rows removed. */
function pruneMetricsOlderThan(tMs) {
  return stmts.pruneMetrics.run(tMs).changes;
}

/** Delete the N oldest metric points (size-cap enforcement). */
function deleteOldestMetrics(n) {
  return stmts.deleteOldestMetrics.run(n).changes;
}

function countMetrics() {
  return stmts.countMetrics.get().n;
}

/** Delete RESOLVED alerts older than the given ISO timestamp. */
function pruneResolvedAlertsOlderThan(iso) {
  return stmts.pruneResolvedAlerts.run(iso).changes;
}

/** All alerts (any status) started at or after the given ISO timestamp. */
function listAlertsSince(iso) {
  return stmts.alertsSince.all(iso);
}

/** Move freed pages back to the OS (needs auto_vacuum=INCREMENTAL). */
function incrementalVacuum() {
  try {
    db.pragma('incremental_vacuum');
  } catch (err) {
    logger.error('incremental_vacuum failed:', err.message);
  }
}

/** Fold the WAL back into the main file so file sizes reflect reality. */
function checkpointWal() {
  try {
    db.pragma('wal_checkpoint(TRUNCATE)');
  } catch (err) {
    logger.error('wal_checkpoint failed:', err.message);
  }
}

/** Total on-disk footprint: main db + WAL (bytes). */
function dbSizeBytes() {
  let total = 0;
  for (const file of [config.dbFile, `${config.dbFile}-wal`]) {
    try {
      total += fs.statSync(file).size;
    } catch {
      /* file may not exist */
    }
  }
  return total;
}

/** Close the database (used on graceful shutdown). */
function close() {
  try {
    db.close();
  } catch (err) {
    logger.error('Error closing database:', err.message);
  }
}

module.exports = {
  AGGREGATE_ID,
  insertMetricPoints,
  getMetricHistory,
  pruneMetricsOlderThan,
  deleteOldestMetrics,
  countMetrics,
  pruneResolvedAlertsOlderThan,
  listAlertsSince,
  incrementalVacuum,
  checkpointWal,
  dbSizeBytes,
  findActive,
  openAlert,
  resolveAlert,
  getAlert,
  ackAlert,
  insertMute,
  listMutes,
  deleteMute,
  deleteMutesByScope,
  pruneExpiredMutes,
  getSetting,
  setSetting,
  deleteSetting,
  insertAudit,
  listAudit,
  pruneAuditOlderThan,
  insertStatusEvent,
  lastStatusByService,
  statusEventsWindow,
  firstStatusEventAt,
  pruneStatusEventsOlderThan,
  insertServiceEvent,
  lastServiceEvents,
  listServiceEvents,
  pruneServiceEventsOlderThan,
  errorSliSince,
  listActive,
  listResolved,
  listHistory,
  resolveOrphanedAlerts,
  seedRules,
  listRules,
  listEnabledRules,
  getRule,
  insertRule,
  updateRule,
  deleteRule,
  resolveAlertsByRule,
  close,
};
