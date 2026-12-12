'use strict';

/**
 * Availability / error-budget arithmetic. Pure - src/slo.js feeds it rows
 * from SQLite.
 *
 * Availability is time-based: the poller records a status_events row every
 * time a service changes status, so the time spent DOWN inside a window is
 * the sum of the DOWN intervals clipped to it. DEGRADED counts as available
 * (the service still answers). Time before the first recorded event is not
 * "covered" and is left out rather than assumed UP.
 */

/**
 * @param {Array<{status:string, at:number}>} events  ascending by `at`; may
 *        start with the last event before `fromMs` (the state at window start)
 * @returns {{ coveredMs, downMs, degradedMs, availability: number|null, downtimes: number }}
 */
function availability(events, fromMs, toMs) {
  let coveredMs = 0;
  let downMs = 0;
  let degradedMs = 0;
  let downtimes = 0;

  for (let i = 0; i < events.length; i++) {
    const ev = events[i];
    const next = events[i + 1];
    const start = Math.max(ev.at, fromMs);
    const end = Math.min(next ? next.at : toMs, toMs);
    if (end <= start) continue;
    const span = end - start;
    coveredMs += span;
    if (ev.status === 'DOWN') {
      downMs += span;
      if (ev.at >= fromMs) downtimes++;
    } else if (ev.status === 'DEGRADED') {
      degradedMs += span;
    }
  }
  // A DOWN state carried into the window counts as one downtime too.
  if (events.length && events[0].at < fromMs && events[0].status === 'DOWN' && downMs > 0) downtimes++;

  return {
    coveredMs,
    downMs,
    degradedMs,
    downtimes,
    availability: coveredMs > 0 ? ((coveredMs - downMs) / coveredMs) * 100 : null,
  };
}

/**
 * Error budget for an availability target over the covered time.
 * @returns {{ allowedMs, usedMs, remainingMs, remainingPercent: number|null }}
 */
function errorBudget(targetPercent, coveredMs, downMs) {
  const allowedMs = ((100 - targetPercent) / 100) * coveredMs;
  return {
    allowedMs,
    usedMs: downMs,
    remainingMs: allowedMs - downMs,
    remainingPercent: allowedMs > 0 ? ((allowedMs - downMs) / allowedMs) * 100 : null,
  };
}

module.exports = { availability, errorBudget };
