'use strict';

/**
 * SLO report: availability and error budget per service and per group over
 * 24h / 7d / 30d, plus a request-weighted success rate.
 *
 * Availability comes from status_events (one row per status change, written
 * by the poller), so it reaches back as far as those rows are kept - see the
 * janitor (STATUS_EVENT_RETENTION_DAYS). The success rate comes from the
 * persisted metric points, which only reach back METRICS_RETENTION_DAYS; the
 * report says so when a window is longer than that.
 *
 * Results are cached for a minute: the page refreshes every 15s and the
 * success-rate query scans every metric point in the window.
 */

const config = require('./config');
const db = require('./db');
const { availability, errorBudget } = require('./sloMath');

const WINDOWS = { '24h': 86400e3, '7d': 7 * 86400e3, '30d': 30 * 86400e3 };
const CACHE_TTL_MS = 60 * 1000;
const cache = new Map(); // window -> { at, report }

function pooled(rows) {
  const coveredMs = rows.reduce((sum, r) => sum + r.coveredMs, 0);
  const downMs = rows.reduce((sum, r) => sum + r.downMs, 0);
  return {
    coveredMs,
    downMs,
    availability: coveredMs > 0 ? ((coveredMs - downMs) / coveredMs) * 100 : null,
    budget: errorBudget(config.sloTarget, coveredMs, downMs),
  };
}

function build(windowKey) {
  const windowMs = WINDOWS[windowKey];
  const now = Date.now();
  const from = now - windowMs;
  const events = db.statusEventsWindow(from);
  const errors = db.errorSliSince(from);

  const services = config.services.map((svc) => {
    const a = availability(events.get(svc.id) || [], from, now);
    const e = errors.get(svc.id);
    return {
      id: svc.id,
      name: svc.name,
      group: svc.group,
      groupId: svc.groupId,
      ...a,
      budget: errorBudget(config.sloTarget, a.coveredMs, a.downMs),
      successRate: e && e.weight > 0 ? Math.max(0, 100 - e.weightedErr / e.weight) : null,
    };
  });

  const groups = config.groups.map((g) => {
    const members = services.filter((s) => s.groupId === g.id);
    const measured = members.filter((s) => s.availability != null);
    const worst = measured.reduce((w, s) => (!w || s.availability < w.availability ? s : w), null);
    return {
      id: g.id,
      name: g.name,
      serviceCount: members.length,
      ...pooled(members),
      worst: worst ? { id: worst.id, name: worst.name, availability: worst.availability } : null,
      downtimes: members.reduce((sum, s) => sum + s.downtimes, 0),
    };
  });

  return {
    window: windowKey,
    windowMs,
    from,
    generatedAt: new Date(now).toISOString(),
    target: config.sloTarget,
    measuredSince: db.firstStatusEventAt(),
    metricsRetentionDays: config.metricsRetentionDays,
    successRateWindowLimited: windowMs > config.metricsRetentionDays * 86400e3,
    overall: { ...pooled(services), serviceCount: services.length },
    groups,
    services,
  };
}

function report(windowKey = '30d') {
  const key = WINDOWS[windowKey] ? windowKey : '30d';
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.report;
  const result = build(key);
  cache.set(key, { at: Date.now(), report: result });
  return result;
}

function clearCache() {
  cache.clear();
}

module.exports = { report, clearCache, WINDOWS };
