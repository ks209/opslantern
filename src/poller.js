'use strict';

/**
 * Background poller.
 *
 * Every POLL_INTERVAL_MS (default 30s) the poller hits each service's actuator
 * endpoints, builds a "snapshot" of its current state, appends a point to that
 * service's in-memory history ring buffer (used by the charts), and hands the
 * snapshot to the alert engine.
 *
 * Services are polled with bounded concurrency (POLL_CONCURRENCY at a time)
 * so a fleet of 30+ services doesn't produce hundreds of simultaneous sockets.
 *
 * Rates (request rate, error rate, log-error rate) are derived from deltas of
 * monotonically increasing counters between two polls.
 */

const config = require('./config');
const logger = require('./logger');
const actuator = require('./actuator');
const alertEngine = require('./alertEngine');
const healthComponents = require('./healthComponents');
const db = require('./db');
const { mapLimit } = require('./util');
const deployDetect = require('./deployDetect');

const POLL_CONCURRENCY = 6; // services polled at once (each service fans out internally)

/** Per-service runtime state, keyed by service id. */
const state = new Map();

/** Aggregate (all services combined) history for the Live Traffic page. */
const aggregateHistory = [];
let peakRps = 0;

let pollTimer = null;
let pollInFlight = false;

let pollAgain = false; // a service was added while a cycle was running

/** Fresh runtime state for services that have none yet. */
function addStates(services) {
  if (!services.length) return;
  // Seed from SQLite so a dashboard restart neither logs a fake status change
  // nor re-records every service's start as a new restart.
  const lastStatus = db.lastStatusByService();
  const lastStart = db.lastServiceEvents();
  for (const service of services) state.set(service.id, newState(service, lastStatus, lastStart));
}

function newState(service, lastStatus, lastStart) {
  const prevStart = lastStart.get(service.id);
  return {
    recordedStatus: lastStatus.get(service.id) || null, // last status written to status_events
    lastStart: prevStart ? { at: prevStart.at, build: prevStart.build, version: prevStart.version } : null,
    service,
    status: 'UNKNOWN',
    lastPoll: null,
    lastError: null,
    health: null,
    info: null,
    snapshot: null,
    history: [],
    prevTotals: null, // previous counter values, for rate calculation
  };
}

addStates(config.services);

/** True once a service was removed or re-pointed while it was being polled. */
const isStale = (st) => state.get(st.service.id) !== st;

/**
 * Match the state map to config.services after a reload. Unchanged services
 * keep their history and counters; a new URL starts over.
 */
function sync() {
  const wanted = new Map(config.services.map((s) => [s.id, s]));
  for (const [id, st] of state) {
    const service = wanted.get(id);
    if (!service || service.url !== st.service.url) state.delete(id);
    else st.service = service; // name, group or environment may have changed
  }
  const added = config.services.filter((s) => !state.has(s.id));
  addStates(added);
  // Map order is display order, so follow the file.
  const ordered = config.services.map((s) => [s.id, state.get(s.id)]);
  state.clear();
  for (const [id, st] of ordered) state.set(id, st);

  for (const st of state.values()) if (st.snapshot) st.snapshot = { ...st.snapshot, ...identity(st.service) };
  if (added.length && pollTimer) {
    if (pollInFlight) pollAgain = true;
    else pollAll().catch((err) => logger.error('Poll cycle failed:', err.message));
  }
}

/** The fields of a snapshot that come from configuration. */
const identity = (service) => ({
  id: service.id,
  name: service.name,
  url: service.url,
  environment: service.environment,
  group: service.group,
  groupId: service.groupId,
});

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

/**
 * Fetch a single metric statistic. Returns null when the metric simply is not
 * published (404 / missing statistic); rethrows real failures so the caller
 * can count them (used to detect a DEGRADED metrics endpoint).
 */
async function metricValue(baseUrl, name, statistic, tags) {
  try {
    const doc = await actuator.getMetric(baseUrl, name, tags);
    return actuator.measurement(doc, statistic);
  } catch (err) {
    if (err.status === 404) return null; // metric not exposed - fine
    throw err;
  }
}

function extractVersion(info) {
  if (!info) return null;
  return (info.build && info.build.version) || (info.app && info.app.version) || null;
}

/** Every numeric field a snapshot carries; unknown values default to null. */
const SNAPSHOT_FIELDS = [
  'version', 'uptimeSec', 'cpuPercent', 'systemCpuPercent',
  'heapUsed', 'heapMax', 'heapPercent', 'nonHeapUsed',
  'threadCount', 'threadPeak', 'threadsDaemon',
  'threadsRunnable', 'threadsBlocked', 'threadsWaiting', 'threadsTimedWaiting',
  'totalRequests', 'totalErrors', 'rps', 'errorRate',
  'avgMs', 'lifetimeAvgMs', 'maxMs', 'p95Ms', 'p99Ms',
  'diskFree', 'diskTotal', 'diskPercent',
  'hikariActive', 'hikariIdle', 'hikariMax', 'hikariMin', 'hikariPending',
  'hikariTimeouts', 'hikariAcquireAvgMs', 'hikariUsagePercent', 'hikariCreationAvgMs',
  'jdbcActive', 'jdbcMax', 'jdbcUsagePercent',
  'gcOverheadPercent', 'loadAvg1m', 'cpuCount', 'classesLoaded', 'classesUnloaded',
  'tomcatSessions', 'tomcatSessionsCreated', 'filesOpen', 'filesMax',
  'logErrorsPerMin', 'logWarnsPerMin', 'httpActive',
  'executorActive', 'executorQueued', 'executorCompleted',
  'bufferMemoryUsed', 'bufferCount', 'bufferCapacity',
  'gcLiveDataSize', 'gcMaxDataSize',
];

/** Merge per-poll metric values with the stable service identity fields. */
function buildSnapshot(st, metrics) {
  const snap = {
    ...identity(st.service),
    lastStartAt: st.lastStart ? st.lastStart.at : null,
    status: st.status,
    lastPoll: st.lastPoll,
    lastError: st.lastError,
  };
  for (const field of SNAPSHOT_FIELDS) {
    snap[field] = metrics[field] != null ? metrics[field] : null;
  }
  if (snap.version == null) snap.version = extractVersion(st.info);
  return snap;
}

/** Chart history point fields (subset of the snapshot, kept small). */
const HISTORY_FIELDS = [
  'cpu', 'sysCpu', 'heapUsed', 'heapMax', 'heapPercent', 'nonHeapUsed',
  'threads', 'rps', 'errorRate', 'avgMs',
  'hikariActive', 'hikariIdle', 'hikariPending', 'diskPercent',
];

function nullHistoryPoint(t) {
  const point = { t };
  for (const field of HISTORY_FIELDS) point[field] = null;
  return point;
}

/** Points queued for SQLite, flushed once per poll cycle (one transaction). */
let dbQueue = [];

function pushHistory(st, point) {
  st.history.push(point);
  if (st.history.length > config.historyPoints) {
    st.history.splice(0, st.history.length - config.historyPoints);
  }
  dbQueue.push({ serviceId: st.service.id, ...point });
}

/** Write a status_events row when the status changed (feeds the SLO page). */
function recordStatus(st, atMs) {
  if (st.status === 'UNKNOWN' || st.status === st.recordedStatus) return;
  db.insertStatusEvent(st.service.id, st.status, atMs);
  st.recordedStatus = st.status;
}

/** Record a restart/deploy when the JVM start time moved (src/deployDetect.js). */
function recordStart(st, uptimeSec, info, now) {
  const build = deployDetect.buildFingerprint(info);
  const event = deployDetect.detectStart({
    uptimeSec, now, build, version: extractVersion(info), last: st.lastStart, prevUptimeSec: st.prevUptimeSec,
  });
  if (uptimeSec != null) st.prevUptimeSec = uptimeSec;
  if (!event) return;
  db.insertServiceEvent({ serviceId: st.service.id, ...event });
  st.lastStart = { at: event.at, build: event.build, version: event.version };
  if (event.prevVersion != null || event.kind === 'deploy') {
    logger.info(`Poll ${st.service.id}: ${event.kind} detected (${event.prevVersion || '?'} -> ${event.version || '?'})`);
  } else {
    logger.info(`Poll ${st.service.id}: process start recorded at ${new Date(event.at).toISOString()}`);
  }
}

/* ------------------------------------------------------------------ */
/* Polling                                                             */
/* ------------------------------------------------------------------ */

async function pollService(st) {
  const base = st.service.url;
  const now = Date.now();
  const nowIso = new Date(now).toISOString();

  /* --- 1. Health: decides UP / DOWN --------------------------------- */
  let health = null;
  try {
    health = await actuator.getHealth(base);
  } catch (err) {
    if (isStale(st)) return;
    st.status = 'DOWN';
    st.lastError = err.message;
    st.lastPoll = nowIso;
    st.health = null;
    st.prevTotals = null; // counters are meaningless across an outage
    st.snapshot = buildSnapshot(st, {});
    pushHistory(st, nullHistoryPoint(now));
    logger.warn(`Poll ${st.service.id}: DOWN (${err.message})`);
    recordStatus(st, now);
    alertEngine.evaluate(st.snapshot);
    return;
  }

  /* --- 2. Info + metrics in parallel -------------------------------- */
  let metricFailures = 0;
  const grab = (name, statistic, tags) =>
    metricValue(base, name, statistic, tags).catch((err) => {
      metricFailures++;
      logger.debug(`Poll ${st.service.id}: metric ${name} failed: ${err.message}`);
      return null;
    });
  const grabDoc = (name, tags) =>
    actuator.getMetric(base, name, tags).catch((err) => {
      if (err.status !== 404) metricFailures++;
      return null;
    });

  const [
    info, uptime, processCpu, systemCpu,
    heapUsed, heapMax, nonHeapUsed,
    threadsLive, threadsPeak, threadsDaemon,
    requestsDoc, errorCount, p95, p99,
    diskFree, diskTotal,
    hikariActive, hikariIdle, hikariMax, hikariMin, hikariPending,
    hikariTimeouts, hikariAcquireDoc,
    gcOverhead, loadAvg1m, cpuCount, classesLoaded, tomcatSessions,
    filesOpen, filesMax, logErrorsTotal, gcLiveData, gcMaxData,
  ] = await Promise.all([
    actuator.getInfo(base).catch(() => st.info), // keep last known info on failure
    grab('process.uptime', 'VALUE'),
    grab('process.cpu.usage', 'VALUE'),
    grab('system.cpu.usage', 'VALUE'),
    grab('jvm.memory.used', 'VALUE', { area: 'heap' }),
    grab('jvm.memory.max', 'VALUE', { area: 'heap' }),
    grab('jvm.memory.used', 'VALUE', { area: 'nonheap' }),
    grab('jvm.threads.live', 'VALUE'),
    grab('jvm.threads.peak', 'VALUE'),
    grab('jvm.threads.daemon', 'VALUE'),
    grabDoc('http.server.requests'),
    grab('http.server.requests', 'COUNT', { outcome: 'SERVER_ERROR' }),
    // Percentile gauges only exist when the service publishes them
    // (management.metrics.distribution.percentiles.http.server.requests=0.95,0.99)
    metricValue(base, 'http.server.requests.percentile', 'VALUE', { phi: '0.95' }).catch(() => null),
    metricValue(base, 'http.server.requests.percentile', 'VALUE', { phi: '0.99' }).catch(() => null),
    grab('disk.free', 'VALUE'),
    grab('disk.total', 'VALUE'),
    grab('hikaricp.connections.active', 'VALUE'),
    grab('hikaricp.connections.idle', 'VALUE'),
    grab('hikaricp.connections.max', 'VALUE'),
    grab('hikaricp.connections.min', 'VALUE'),
    grab('hikaricp.connections.pending', 'VALUE'),
    grab('hikaricp.connections.timeout', 'COUNT'),
    grabDoc('hikaricp.connections.acquire'),
    grab('jvm.gc.overhead', 'VALUE'),
    grab('system.load.average.1m', 'VALUE'),
    grab('system.cpu.count', 'VALUE'),
    grab('jvm.classes.loaded', 'VALUE'),
    grab('tomcat.sessions.active.current', 'VALUE'),
    grab('process.files.open', 'VALUE'),
    grab('process.files.max', 'VALUE'),
    grab('logback.events', 'COUNT', { level: 'error' }),
    grab('jvm.gc.live.data.size', 'VALUE'),
    grab('jvm.gc.max.data.size', 'VALUE'),
  ]);

  if (isStale(st)) return;

  const totalRequests = actuator.measurement(requestsDoc, 'COUNT');
  const totalTimeSec = actuator.measurement(requestsDoc, 'TOTAL_TIME');
  const maxTimeSec = actuator.measurement(requestsDoc, 'MAX');
  const totalErrors = errorCount != null ? errorCount : (totalRequests != null ? 0 : null);
  const acquireCount = actuator.measurement(hikariAcquireDoc, 'COUNT');
  const acquireTotal = actuator.measurement(hikariAcquireDoc, 'TOTAL_TIME');

  /* --- 3. Rates from counter deltas ---------------------------------- */
  let rps = null;
  let errorRate = null;
  let avgMs = null;
  let logErrorsPerMin = null;
  const prev = st.prevTotals;
  if (prev && now > prev.at) {
    const dtSec = (now - prev.at) / 1000;
    if (totalRequests != null && prev.totalRequests != null) {
      const dCount = totalRequests - prev.totalRequests;
      if (dCount >= 0) {
        // negative delta means the service restarted - skip one cycle
        const dErrors = Math.max(0, (totalErrors || 0) - (prev.totalErrors || 0));
        const dTime = Math.max(0, (totalTimeSec || 0) - (prev.totalTimeSec || 0));
        rps = dCount / dtSec;
        errorRate = dCount > 0 ? Math.min(100, (dErrors / dCount) * 100) : 0;
        avgMs = dCount > 0 ? (dTime / dCount) * 1000 : null;
      }
    }
    if (logErrorsTotal != null && prev.logErrors != null) {
      const dLogErrors = logErrorsTotal - prev.logErrors;
      if (dLogErrors >= 0) logErrorsPerMin = dLogErrors / (dtSec / 60);
    }
  }
  st.prevTotals = {
    at: now,
    totalRequests,
    totalErrors: totalErrors || 0,
    totalTimeSec: totalTimeSec || 0,
    logErrors: logErrorsTotal,
  };

  /* --- 4. Status ------------------------------------------------------ */
  const healthStatus = String((health && health.status) || 'UNKNOWN').toUpperCase();
  if (healthStatus === 'DOWN') {
    st.status = 'DOWN';
    st.lastError = 'Health endpoint reports DOWN';
  } else if (healthStatus !== 'UP') {
    st.status = 'DEGRADED'; // OUT_OF_SERVICE, UNKNOWN, custom statuses
    st.lastError = `Health status is ${healthStatus}`;
  } else if (metricFailures >= 3) {
    st.status = 'DEGRADED'; // healthy but its metrics endpoint is failing
    st.lastError = `${metricFailures} metric calls failed`;
  } else {
    st.status = 'UP';
    st.lastError = null;
  }

  st.lastPoll = nowIso;
  st.health = health;
  st.info = info;
  recordStatus(st, now);
  // Before the snapshot, so lastStartAt (and alert text) already reflect it.
  recordStart(st, uptime, info, now);

  /* --- 5. Snapshot + history + alerts --------------------------------- */
  st.snapshot = buildSnapshot(st, {
    version: extractVersion(info),
    uptimeSec: uptime,
    cpuPercent: processCpu != null ? processCpu * 100 : null,
    systemCpuPercent: systemCpu != null ? systemCpu * 100 : null,
    heapUsed,
    heapMax,
    heapPercent: heapUsed != null && heapMax > 0 ? (heapUsed / heapMax) * 100 : null,
    nonHeapUsed,
    threadCount: threadsLive,
    threadPeak: threadsPeak,
    threadsDaemon,
    totalRequests,
    totalErrors,
    rps,
    errorRate,
    avgMs,
    lifetimeAvgMs:
      totalRequests > 0 && totalTimeSec != null ? (totalTimeSec / totalRequests) * 1000 : null,
    maxMs: maxTimeSec != null ? maxTimeSec * 1000 : null,
    p95Ms: p95 != null ? p95 * 1000 : null,
    p99Ms: p99 != null ? p99 * 1000 : null,
    diskFree,
    diskTotal,
    diskPercent: diskFree != null && diskTotal > 0 ? ((diskTotal - diskFree) / diskTotal) * 100 : null,
    hikariActive,
    hikariIdle,
    hikariMax,
    hikariMin,
    hikariPending,
    hikariTimeouts,
    hikariAcquireAvgMs:
      acquireCount > 0 && acquireTotal != null ? (acquireTotal / acquireCount) * 1000 : null,
    hikariUsagePercent:
      hikariActive != null && hikariMax > 0 ? (hikariActive / hikariMax) * 100 : null,
    gcOverheadPercent: gcOverhead != null ? gcOverhead * 100 : null,
    loadAvg1m,
    cpuCount,
    classesLoaded,
    tomcatSessions,
    filesOpen,
    filesMax,
    logErrorsPerMin,
    gcLiveDataSize: gcLiveData,
    gcMaxDataSize: gcMaxData,
  });

  pushHistory(st, {
    t: now,
    cpu: st.snapshot.cpuPercent,
    sysCpu: st.snapshot.systemCpuPercent,
    heapUsed,
    heapMax,
    heapPercent: st.snapshot.heapPercent,
    nonHeapUsed,
    threads: threadsLive,
    rps,
    errorRate,
    avgMs,
    hikariActive,
    hikariIdle,
    hikariPending,
    diskPercent: st.snapshot.diskPercent,
  });

  alertEngine.evaluate(st.snapshot);
  // The health document is already in hand - alert on the dependencies in it
  // (db/redis/kafka/...), not just the overall status.
  healthComponents.record(st.service, health);
}

/** After each full cycle, record one aggregate history point for Live Traffic. */
function recordAggregatePoint() {
  const now = Date.now();
  let rpsSum = 0;
  let hasRps = false;
  let errWeighted = 0;
  let avgWeighted = 0;
  let rateWeight = 0;

  for (const st of state.values()) {
    const s = st.snapshot;
    if (!s) continue;
    if (s.rps != null) {
      rpsSum += s.rps;
      hasRps = true;
      if (s.errorRate != null) errWeighted += s.errorRate * s.rps;
      if (s.avgMs != null) avgWeighted += s.avgMs * s.rps;
      rateWeight += s.rps;
    }
  }

  const point = {
    t: now,
    rps: hasRps ? rpsSum : null,
    errorRate: rateWeight > 0 ? errWeighted / rateWeight : hasRps ? 0 : null,
    avgMs: rateWeight > 0 ? avgWeighted / rateWeight : null,
  };
  if (point.rps != null && point.rps > peakRps) peakRps = point.rps;

  aggregateHistory.push(point);
  if (aggregateHistory.length > config.historyPoints) {
    aggregateHistory.splice(0, aggregateHistory.length - config.historyPoints);
  }
  dbQueue.push({ serviceId: db.AGGREGATE_ID, ...point });
}

async function pollAll() {
  if (pollInFlight) {
    logger.warn('Previous poll cycle still running - skipping this cycle');
    return;
  }
  pollInFlight = true;
  const started = Date.now();
  try {
    await mapLimit([...state.values()], POLL_CONCURRENCY, (st) =>
      pollService(st).catch((err) =>
        logger.error(`Poll ${st.service.id} crashed:`, err.message)
      )
    );
    recordAggregatePoint();
    const points = dbQueue;
    dbQueue = [];
    db.insertMetricPoints(points);
    logger.info(`Poll cycle finished in ${Date.now() - started}ms (${state.size} services)`);
  } finally {
    pollInFlight = false;
  }
  if (pollAgain) {
    pollAgain = false;
    await pollAll();
  }
}

/* ------------------------------------------------------------------ */
/* Public API (consumed by the Express routes)                         */
/* ------------------------------------------------------------------ */

function start() {
  logger.info(`Starting poller: ${config.services.length} service(s), every ${config.pollIntervalMs}ms`);
  pollAll().catch((err) => logger.error('Initial poll failed:', err.message));
  pollTimer = setInterval(
    () => pollAll().catch((err) => logger.error('Poll cycle failed:', err.message)),
    config.pollIntervalMs
  );
  if (pollTimer.unref) pollTimer.unref();
}

function stop() {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = null;
}

/** Latest snapshot for every service (Dashboard Overview cards). */
function getSnapshots() {
  return [...state.values()].map((st) => st.snapshot || buildSnapshot(st, {}));
}

/** Full runtime state for one service. */
function getState(id) {
  return state.get(id) || null;
}

/** Per-service metric history, for charts. */
function getMetricsHistory() {
  return {
    services: [...state.values()].map((st) => ({
      id: st.service.id,
      name: st.service.name,
      status: st.status,
      history: st.history,
    })),
    aggregate: aggregateHistory,
  };
}

/** Live Traffic summary + per-service breakdown. */
function getTraffic() {
  const services = [];
  let currentRps = 0;
  let totalRequests = 0;
  let totalErrors = 0;
  let avgWeighted = 0;
  let rateWeight = 0;
  let p95 = null;
  let p99 = null;
  let hasAny = false;

  for (const st of state.values()) {
    const s = st.snapshot;
    if (!s) continue;
    services.push({
      id: s.id,
      name: s.name,
      status: s.status,
      rps: s.rps,
      errorRate: s.errorRate,
      avgMs: s.avgMs,
      p95Ms: s.p95Ms,
      p99Ms: s.p99Ms,
      totalRequests: s.totalRequests,
      totalErrors: s.totalErrors,
    });
    if (s.rps != null) {
      hasAny = true;
      currentRps += s.rps;
      if (s.avgMs != null) {
        avgWeighted += s.avgMs * s.rps;
        rateWeight += s.rps;
      }
    }
    if (s.totalRequests != null) totalRequests += s.totalRequests;
    if (s.totalErrors != null) totalErrors += s.totalErrors;
    // Worst-case percentiles across the fleet are the honest headline number.
    if (s.p95Ms != null) p95 = Math.max(p95 == null ? 0 : p95, s.p95Ms);
    if (s.p99Ms != null) p99 = Math.max(p99 == null ? 0 : p99, s.p99Ms);
  }

  return {
    summary: {
      currentRps: hasAny ? currentRps : null,
      peakRps: peakRps || null,
      avgMs: rateWeight > 0 ? avgWeighted / rateWeight : null,
      p95Ms: p95,
      p99Ms: p99,
      totalRequests,
      totalErrors,
      errorPercent: totalRequests > 0 ? (totalErrors / totalRequests) * 100 : 0,
    },
    services,
    history: aggregateHistory,
  };
}

module.exports = {
  start,
  stop,
  sync,
  getSnapshots,
  getState,
  getMetricsHistory,
  getTraffic,
};
