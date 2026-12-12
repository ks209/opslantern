'use strict';

/**
 * Restart / deploy detection from the numbers the poller already reads.
 * Pure - the poller keeps the last event per service and persists results.
 *
 * A JVM's start time is (now - process.uptime). The process restarted when
 * its uptime went backwards since the previous poll (catches crash loops
 * seconds apart), or when the start time moved forward by more than the
 * tolerance (catches restarts while the dashboard was down); when the build fingerprint
 * (version, git commit, build time from /actuator/info) changed too, it was
 * a deploy rather than a plain restart.
 */

/** Poll latency (timeouts x retries) jitters the computed start time by seconds. */
const RESTART_TOLERANCE_MS = 30 * 1000;

/** Stable identity of a build from /actuator/info; '' when nothing is published. */
function buildFingerprint(info) {
  if (!info) return '';
  const build = info.build || {};
  const app = info.app || {};
  const commit = info.git && info.git.commit;
  let commitId = '';
  if (commit) {
    if (typeof commit.id === 'string') commitId = commit.id;
    else if (commit.id && typeof commit.id === 'object') commitId = commit.id.full || commit.id.abbrev || '';
  }
  const parts = [build.version || app.version || '', commitId, build.time || ''];
  return parts.some(Boolean) ? parts.join('|') : '';
}

/**
 * @param {object} p
 * @param {number|null} p.uptimeSec   process.uptime from the service
 * @param {number}      p.now         epoch ms of the poll
 * @param {string}      p.build       buildFingerprint() of the current info
 * @param {string|null} p.version     display version
 * @param {number|null} [p.prevUptimeSec]  uptime at the previous poll (in memory)
 * @param {{at:number, build:string|null, version:string|null}|null} p.last
 *        the previous start event for this service (from SQLite on boot)
 * @returns {{kind:'deploy'|'restart', at:number, version, prevVersion}|null}
 */
function detectStart({ uptimeSec, now, build, version, last, prevUptimeSec = null }) {
  if (uptimeSec == null || !Number.isFinite(uptimeSec) || uptimeSec < 0) return null;
  const startedAt = Math.round(now - uptimeSec * 1000);

  if (!last) {
    // First time this service is seen: record when it started, but we can't
    // know whether that start was a deploy.
    return { kind: 'restart', at: startedAt, version: version || null, prevVersion: null, build: build || null };
  }
  const uptimeWentBack = prevUptimeSec != null && uptimeSec + 1 < prevUptimeSec;
  if (!uptimeWentBack && startedAt - last.at <= RESTART_TOLERANCE_MS) return null;

  const deployed = !!(build && last.build && build !== last.build);
  return {
    kind: deployed ? 'deploy' : 'restart',
    at: startedAt,
    version: version || null,
    prevVersion: last.version || null,
    build: build || null,
  };
}

/** "deployed v1.4.2 6m before" / "restarted 2m before" - for alert text. */
function describeRecent(event, alertAtMs) {
  if (!event) return '';
  const minutes = Math.max(0, Math.round((alertAtMs - event.at) / 60000));
  const what = event.kind === 'deploy'
    ? `deployed${event.version ? ` v${event.version}` : ''}`
    : 'restarted';
  return `${what} ${minutes}m before`;
}

module.exports = { RESTART_TOLERANCE_MS, buildFingerprint, detectStart, describeRecent };
