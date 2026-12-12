'use strict';

/**
 * Google Chat command engine.
 *
 * Deliberately transport-free: `run()` takes already-authenticated text plus
 * who sent it and returns the reply string, so it can be tested without
 * Google in the loop.
 *
 * Read commands work for anyone in an allowed space. Write commands
 * (/ack, /mute, /unmute, /log, /digest) additionally require the sender's
 * email to be in CHAT_ADMIN_EMAILS, and every one of them writes an audit row.
 * /log changes a live production service, so it is always temporary - see
 * src/loggerGuard.js.
 */

const config = require('../config');
const logger = require('../logger');
const db = require('../db');
const poller = require('../poller');
const probes = require('../probes');
const healthComponents = require('../healthComponents');
const expiry = require('../expiry');
const digest = require('../digest');
const mutes = require('../mutes');
const loggerGuard = require('../loggerGuard');
const slo = require('../slo');
const { parse, parseDuration, parseMuteArgs } = require('./parse');

const VALID_LEVELS = new Set(['TRACE', 'DEBUG', 'INFO', 'WARN', 'ERROR', 'FATAL', 'OFF']);
const MAX_REPLY = 3800; // Chat truncates long messages; stay inside it

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

function fmt(n, digits = 0) {
  return n == null || !Number.isFinite(n) ? '—' : Number(n).toFixed(digits);
}

function ago(iso) {
  if (!iso) return '—';
  const sec = (Date.now() - new Date(iso).getTime()) / 1000;
  if (sec < 60) return `${Math.round(sec)}s`;
  if (sec < 3600) return `${Math.round(sec / 60)}m`;
  if (sec < 86400) return `${Math.round(sec / 3600)}h`;
  return `${Math.round(sec / 86400)}d`;
}

/** Resolve a service by id or display name (case-insensitive). */
function findService(token) {
  const needle = String(token || '').trim().toLowerCase();
  if (!needle) return null;
  return (
    config.services.find((s) => s.id.toLowerCase() === needle) ||
    config.services.find((s) => s.name.toLowerCase() === needle) ||
    null
  );
}

/** Resolve a group by id or name (case-insensitive). */
function findGroup(token) {
  const needle = String(token || '').trim().toLowerCase().replace(/^group:/, '');
  if (!needle) return null;
  return config.groups.find((g) => g.id === needle || g.name.toLowerCase() === needle) || null;
}

function pct(n, digits = 2) {
  return n == null || !Number.isFinite(n) ? '—' : `${n.toFixed(digits)}%`;
}

function isAdmin(actor) {
  const email = String(actor.email || '').toLowerCase();
  return !!email && config.chatAdminEmails.has(email);
}

function clamp(text) {
  return text.length <= MAX_REPLY ? text : `${text.slice(0, MAX_REPLY - 20)}\n…(truncated)`;
}

const SEVERITY_ICON = { critical: '🔴', serious: '🟠', warning: '🟡' };

/* ------------------------------------------------------------------ */
/* Read commands                                                       */
/* ------------------------------------------------------------------ */

function cmdStatus(args) {
  const snapshots = poller.getSnapshots();
  if (!snapshots.length) return 'No poll data yet - the dashboard just started.';

  if (args.length) {
    // A service wins over a group of the same name; "group:x" forces the group.
    const service = args[0].toLowerCase().startsWith('group:') ? null : findService(args[0]);
    const group = service ? null : findGroup(args[0]);
    if (group) return groupStatus(group, snapshots);
    if (!service) return `Unknown service or group "${args[0]}". Try \`/status\` for all services, or check the name on the dashboard.`;
    const snap = snapshots.find((s) => s.id === service.id);
    if (!snap) return `No data for ${service.name} yet.`;
    const deps = healthComponents.getStatus().components.filter((c) => c.serviceId === service.id);
    const depsDown = deps.filter((c) => c.up === 0);
    return clamp(
      `*${snap.name}* — ${snap.status}${snap.lastError ? ` (${snap.lastError})` : ''}\n` +
      `CPU ${fmt(snap.cpuPercent, 1)}% · heap ${fmt(snap.heapPercent, 1)}% · threads ${fmt(snap.threadCount)}\n` +
      `${fmt(snap.rps, 1)} rps · errors ${fmt(snap.errorRate, 2)}% · avg ${fmt(snap.avgMs, 0)} ms · p99 ${fmt(snap.p99Ms, 0)} ms\n` +
      `uptime ${snap.uptimeSec ? `${(snap.uptimeSec / 3600).toFixed(1)}h` : '—'}` +
      `${snap.version ? ` · v${snap.version}` : ''}\n` +
      `dependencies: ${deps.length ? (depsDown.length ? `*${depsDown.map((d) => d.path).join(', ')} DOWN*` : 'all up') : 'none reported'}`
    );
  }

  const counts = { UP: 0, DEGRADED: 0, DOWN: 0, UNKNOWN: 0 };
  for (const s of snapshots) counts[s.status] = (counts[s.status] || 0) + 1;
  const traffic = poller.getTraffic().summary;
  const problems = snapshots.filter((s) => s.status !== 'UP');
  const active = db.listActive();

  const lines = [
    `*All services:* ${counts.UP}/${snapshots.length} UP` +
    (counts.DEGRADED ? ` · ${counts.DEGRADED} DEGRADED` : '') +
    (counts.DOWN ? ` · ${counts.DOWN} DOWN` : '') +
    (counts.UNKNOWN ? ` · ${counts.UNKNOWN} UNKNOWN` : ''),
    `${fmt(traffic.currentRps, 1)} rps · avg ${fmt(traffic.avgMs, 0)} ms · errors ${fmt(traffic.errorPercent, 2)}%`,
    `${active.length} active alert(s)`,
  ];
  for (const s of problems.slice(0, 8)) {
    lines.push(`${s.status === 'DOWN' ? '🔴' : '🟠'} ${s.name}: ${s.status}${s.lastError ? ` (${s.lastError})` : ''}`);
  }
  if (problems.length > 8) lines.push(`…and ${problems.length - 8} more not UP`);
  return clamp(lines.join('\n'));
}

function groupStatus(group, snapshots) {
  const members = snapshots.filter((s) => s.groupId === group.id);
  const up = members.filter((s) => s.status === 'UP').length;
  const rps = members.reduce((sum, s) => sum + (s.rps || 0), 0);
  const lines = [`*Group ${group.name}:* ${up}/${members.length} UP · ${fmt(rps, 1)} rps`];
  for (const s of members) {
    const icon = s.status === 'UP' ? '🟢' : s.status === 'DOWN' ? '🔴' : '🟠';
    lines.push(`${icon} ${s.name} — ${s.status} · ${fmt(s.rps, 1)} rps · errors ${fmt(s.errorRate, 2)}%`);
  }
  lines.push(`_Mute the whole group with_ \`/mute group:${group.id} 1h\``);
  return clamp(lines.join('\n'));
}

function cmdSlo(args) {
  const windowKey = slo.WINDOWS[args[0]] ? args[0] : '30d';
  const r = slo.report(windowKey);
  if (!r.overall.coveredMs) return 'No availability data yet - it builds up from status changes recorded since this version started.';
  const lines = [
    `*SLO ${windowKey}* (target ${r.target}%): overall ${pct(r.overall.availability, 3)}` +
    ` · budget left ${pct(r.overall.budget.remainingPercent, 0)}`,
  ];
  const burning = r.services
    .filter((s) => s.availability != null && s.availability < r.target)
    .sort((a, b) => a.availability - b.availability);
  for (const s of burning.slice(0, 8)) {
    lines.push(`🔥 ${s.name}: ${pct(s.availability, 3)} (${Math.round(s.downMs / 60000)}m down, ${s.downtimes} outage(s))`);
  }
  if (!burning.length) lines.push(`✅ every service is within ${r.target}%`);
  if (r.measuredSince && r.measuredSince > r.from) {
    lines.push(`_Measured since ${new Date(r.measuredSince).toLocaleDateString()} - the window is not full yet._`);
  }
  return clamp(lines.join('\n'));
}

function cmdAlerts() {
  const active = db.listActive();
  if (!active.length) return 'No active alerts. All clear ✅';
  const lines = [`*${active.length} active alert(s)*`];
  for (const a of active.slice(0, 12)) {
    const icon = SEVERITY_ICON[a.severity] || '⚠️';
    const muted = mutes.isMuted(a.service_id) ? ' 🔇' : '';
    const acked = a.acked_by ? ` ✔ acked by ${a.acked_by}` : '';
    lines.push(`${icon} \`#${a.id}\` ${a.message} _(${ago(a.started_at)})_${muted}${acked}`);
  }
  if (active.length > 12) lines.push(`…and ${active.length - 12} more`);
  lines.push('_Acknowledge with_ `/ack <id>`');
  return clamp(lines.join('\n'));
}

function cmdExpiring() {
  const { items, counts } = expiry.collect();
  const soon = items.filter((i) => i.urgency !== 'ok');
  const shown = (soon.length ? soon : items).slice(0, 8);
  const lines = [
    `*Expiring:* ${counts.expired} expired · ${counts.critical} critical · ${counts.warning} due soon · ${counts.ok} fine` +
    (counts.unknown ? ` · ${counts.unknown} unknown` : ''),
  ];
  for (const item of shown) {
    const days = item.daysLeft == null ? 'unknown' : item.daysLeft <= 0 ? 'EXPIRED' : `${Math.floor(item.daysLeft)}d`;
    lines.push(`• ${item.kind === 'domain' ? '🌍' : '🔒'} ${item.name} — ${days} (${item.impact})`);
  }
  return clamp(lines.join('\n'));
}

function cmdProbes() {
  const status = probes.getStatus();
  if (!status.probes.length) return 'No endpoint probes configured (probes.json).';
  const ran = status.probes.filter((p) => p.result);
  const failing = ran.filter((p) => !p.result.ok);
  const lines = [`*Probes:* ${ran.length - failing.length}/${ran.length} passing · last run ${ago(status.lastRunAt)} ago`];
  for (const p of failing.slice(0, 8)) {
    lines.push(`🔴 ${p.name}: ${p.result.error || p.result.reason} (${p.consecutiveFailures}x)`);
  }
  if (!failing.length) {
    const slowest = ran.sort((a, b) => b.result.totalMs - a.result.totalMs)[0];
    if (slowest) lines.push(`slowest: ${slowest.name} ${fmt(slowest.result.totalMs)} ms`);
  }
  return clamp(lines.join('\n'));
}

function cmdDeps() {
  const status = healthComponents.getStatus();
  if (!status.components.length) return 'No health components recorded yet.';
  if (!status.downCount) {
    return `*Dependencies:* all ${status.components.length} component(s) up across ${status.types.length} type(s) ✅`;
  }
  const lines = [`*Dependencies:* ${status.downCount} down · ${status.servicesAffected} service(s) affected`];
  for (const type of status.types.filter((t) => t.down.length)) {
    lines.push(`🔌 *${type.type}* down for: ${type.down.map((d) => d.serviceName).join(', ')}`);
    const detail = type.down.find((d) => d.detail);
    if (detail) lines.push(`   _${detail.detail}_`);
  }
  return clamp(lines.join('\n'));
}

function cmdMutes() {
  const active = db.listMutes();
  const pendingReverts = loggerGuard.listPending();
  const lines = [];
  if (!active.length) {
    lines.push('No mute windows are open.');
  } else {
    lines.push(`*${active.length} mute window(s)*`);
    for (const m of active) {
      const when = mutes.hasStarted(m)
        ? `until ${new Date(m.until).toLocaleString()}`
        : `🗓 scheduled ${new Date(m.starts_at).toLocaleString()} → ${new Date(m.until).toLocaleString()}`;
      lines.push(`🔇 \`${m.scope}\` ${when} (by ${m.created_by}${m.reason ? `, ${m.reason}` : ''})`);
    }
  }
  if (pendingReverts.length) {
    lines.push('', `*${pendingReverts.length} logger change(s) awaiting revert*`);
    for (const p of pendingReverts) {
      lines.push(`• ${p.serviceId}/${p.loggerName} = ${p.level} → ${p.revertTo || 'inherited'} at ${new Date(p.revertAt).toLocaleTimeString()}`);
    }
  }
  return clamp(lines.join('\n'));
}

function cmdHelp(actor) {
  const admin = isAdmin(actor);
  const lines = [
    '*OpsLantern commands*',
    '`/status [service|group]` — summary of all services, one group, or one service in detail',
    '`/slo [24h|7d|30d]` — availability and error budget, worst services first',
    '`/alerts` — active alerts with their ids',
    '`/deps` — dependencies (db, redis, kafka…) that are down',
    '`/probes` — synthetic endpoint probe results',
    '`/expiring` — certificates and domains by urgency',
    '`/mutes` — open mute windows and pending logger reverts',
    '',
    admin ? '*Write commands (you are an admin)*' : '*Write commands (admins only — you are not on the list)*',
    '`/ack <id> [note]` — acknowledge an alert',
    '`/mute <service|group:name|*> <30m|2h|1d> [at HH:MM] [reason]` — pause Chat notifications, now or as a scheduled maintenance window',
    '`/unmute <service|group:name|*>` — end the mute',
    `\`/log <service> <logger> <LEVEL>\` — set a level on a live service, reverted automatically after ${config.chatLogRevertMinutes}m`,
    '`/digest` — post the daily digest now',
  ];
  return clamp(lines.join('\n'));
}

/* ------------------------------------------------------------------ */
/* Write commands                                                      */
/* ------------------------------------------------------------------ */

function cmdAck(args, actor) {
  const id = parseInt(args[0], 10);
  if (!Number.isInteger(id)) return 'Usage: `/ack <alert id>` — see ids in `/alerts`.';
  const alert = db.getAlert(id);
  if (!alert) return `No alert \`#${id}\`.`;
  if (alert.status !== 'ACTIVE') return `Alert \`#${id}\` is already resolved.`;
  if (alert.acked_by) return `Alert \`#${id}\` was already acknowledged by ${alert.acked_by}.`;

  db.ackAlert(id, actor.email || actor.displayName || 'chat user');
  const note = args.slice(1).join(' ').trim();
  db.insertAudit({
    actor: actor.email || actor.displayName,
    source: 'chat',
    action: 'alert.ack',
    target: `#${id}`,
    detail: note || alert.message,
  });
  return `✔ Acknowledged \`#${id}\` — ${alert.rule_name} on ${alert.service_name}${note ? `\n_${note}_` : ''}`;
}

function cmdMute(args, actor) {
  const usage = 'Usage: `/mute <service|group:name|*> <30m|2h|1d> [at HH:MM] [reason]` — e.g. `/mute kyc 1h deploying` or `/mute group:partners 2h at 23:00 db upgrade`.';
  if (!args[0]) return usage;
  const scope = mutes.normalize(args[0]);
  const { minutes, startsAt, reason, error } = parseMuteArgs(args.slice(1));
  if (error) return `${error}. ${usage}`;
  if (!minutes) return usage;
  const maxMinutes = config.chatMaxMuteHours * 60;
  if (minutes > maxMinutes) return `Mutes are capped at ${config.chatMaxMuteHours}h.`;

  const coverage = mutes.preview(scope);
  if (coverage.kind === 'unknown') {
    return `Unknown service or group "${args[0]}". Use a service name, \`group:<name>\`, an alert id prefix like \`ssl:api.example.com\`, or \`*\` for all services.`;
  }

  const startMs = startsAt ? startsAt.getTime() : Date.now();
  const startsAtIso = startsAt ? startsAt.toISOString() : null;
  const untilIso = new Date(startMs + minutes * 60000).toISOString();
  const actorName = actor.email || actor.displayName || 'chat user';
  db.insertMute({ scope, startsAtIso, untilIso, reason, createdBy: actorName });
  mutes.invalidate();
  db.insertAudit({
    actor: actorName,
    source: 'chat',
    action: startsAtIso ? 'mute.schedule' : 'mute.create',
    target: scope,
    detail: `${minutes}m${startsAtIso ? ` from ${startsAtIso}` : ''}${reason ? ` — ${reason}` : ''} - ${mutes.summarize(coverage)}`,
  });
  logger.warn(`Notifications muted for "${scope}" ${startsAtIso ? `from ${startsAtIso} ` : ''}until ${untilIso} by ${actorName} (chat)`);
  const when = startsAt
    ? `from ${startsAt.toLocaleString()} to ${new Date(untilIso).toLocaleTimeString()}`
    : `for ${args[1]} (until ${new Date(untilIso).toLocaleTimeString()})`;
  return (
    `🔇 ${startsAt ? 'Scheduled mute of' : 'Muted'} \`${scope}\` ${when}.\n` +
    `Covers ${coverage.kind === 'all' ? 'every service' : coverage.services.map((x) => x.name).join(', ') || coverage.label}` +
    ` · ${coverage.alerts.length} alert(s) active now.\n` +
    '_Alerts still open and resolve on the dashboard - only Chat messages stop._'
  );
}

function cmdUnmute(args, actor) {
  if (!args[0]) return 'Usage: `/unmute <service|group:name|*>`';
  const scope = mutes.normalize(args[0]);
  const removed = db.deleteMutesByScope(scope);
  mutes.invalidate();
  if (!removed) return `No mute window for \`${scope}\`. See \`/mutes\`.`;
  const actorName = actor.email || actor.displayName || 'chat user';
  db.insertAudit({ actor: actorName, source: 'chat', action: 'mute.remove', target: scope, detail: `${removed} window(s)` });
  return `🔔 Unmuted \`${scope}\`.`;
}

async function cmdLog(args, actor) {
  const [serviceToken, loggerName, levelToken] = args;
  if (!serviceToken || !loggerName || !levelToken) {
    return 'Usage: `/log <service> <logger> <LEVEL>` — e.g. `/log kyc com.example.kyc DEBUG`.';
  }
  const service = findService(serviceToken);
  if (!service) return `Unknown service "${serviceToken}".`;
  const level = String(levelToken).toUpperCase();
  if (!VALID_LEVELS.has(level)) {
    return `Invalid level "${levelToken}". Use one of ${[...VALID_LEVELS].join(', ')}.`;
  }
  const state = poller.getState(service.id);
  if (state && state.status === 'DOWN') return `${service.name} is DOWN - cannot change its loggers.`;

  const actorName = actor.email || actor.displayName || 'chat user';
  try {
    const { revertTo, revertAt } = await loggerGuard.setTemporary({
      service,
      loggerName,
      level,
      actor: actorName,
      source: 'chat',
      minutes: config.chatLogRevertMinutes,
    });
    return (
      `⚠️ \`${loggerName}\` on *${service.name}* set to *${level}* (was ${revertTo || 'inherited'}).\n` +
      `Reverts automatically at ${new Date(revertAt).toLocaleTimeString()} ` +
      `(${config.chatLogRevertMinutes}m). A dashboard restart before then cancels the revert.`
    );
  } catch (err) {
    return `Could not change the level: ${err.message}`;
  }
}

async function cmdDigest(actor) {
  try {
    await digest.sendNow();
    db.insertAudit({
      actor: actor.email || actor.displayName,
      source: 'chat',
      action: 'digest.send',
      target: null,
      detail: null,
    });
    return 'Digest posted.';
  } catch (err) {
    return `Could not send the digest: ${err.message}`;
  }
}

/* ------------------------------------------------------------------ */
/* Dispatch                                                            */
/* ------------------------------------------------------------------ */

const READ_COMMANDS = {
  help: (args, actor) => cmdHelp(actor),
  status: cmdStatus,
  alerts: cmdAlerts,
  expiring: cmdExpiring,
  certs: cmdExpiring,
  probes: cmdProbes,
  deps: cmdDeps,
  dependencies: cmdDeps,
  mutes: cmdMutes,
  slo: cmdSlo,
};

const WRITE_COMMANDS = {
  ack: cmdAck,
  mute: cmdMute,
  unmute: cmdUnmute,
  log: cmdLog,
  digest: (args, actor) => cmdDigest(actor),
};

/**
 * Execute one command.
 * @param {string} text   the message text as typed
 * @param {object} actor  { email, displayName }
 * @returns {Promise<string>} reply text
 */
async function run(text, actor) {
  const { name, args } = parse(text);

  if (READ_COMMANDS[name]) return READ_COMMANDS[name](args, actor);

  if (WRITE_COMMANDS[name]) {
    if (!isAdmin(actor)) {
      logger.warn(`Chat command "${name}" refused for ${actor.email || actor.displayName || 'unknown user'} (not an admin)`);
      return config.chatAdminEmails.size
        ? `\`/${name}\` changes things, so it is limited to admins. Ask someone on CHAT_ADMIN_EMAILS.`
        : 'No admins are configured, so write commands are disabled. Set CHAT_ADMIN_EMAILS in .env.';
    }
    return WRITE_COMMANDS[name](args, actor);
  }

  return `Unknown command \`/${name}\`. Try \`/help\`.`;
}

module.exports = { run, parse, parseDuration, findService, findGroup };
