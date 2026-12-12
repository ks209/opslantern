'use strict';

/**
 * Mute scope matching. Pure: the caller passes in the service/probe lookup
 * (a "context") so this module needs no config, no SQLite, and is testable.
 *
 * Grammar:
 *   '*'                every alert
 *   'group:<groupId>'  alerts of every service in that group, their
 *                      dependency alerts ("health:<svc>:<component>") and
 *                      probes linked to those services in probes.json
 *   '<token>'          an alert id equal to the token, or any id with the
 *                      token as one ':'-separated segment, so 'kyc' covers
 *                      'kyc' and 'health:kyc:redis', and 'ssl:api.foo.com'
 *                      covers exactly that certificate
 *
 * The group form is explicit on purpose: a group may share its name with a
 * service (a "fleet" group next to a "fleet" service), and a bare token must
 * keep meaning what it meant before groups existed.
 */

const GROUP_PREFIX = 'group:';

/**
 * Build the lookup a scope needs.
 * @param {Array<{id,name,groupId,group}>} services
 * @param {Array<{id,service}>} probes  probes.json entries (service may be null)
 */
function buildContext(services, probes = []) {
  return {
    services,
    serviceById: new Map(services.map((s) => [s.id, s])),
    groupIds: new Set(services.map((s) => s.groupId)),
    probeService: new Map(probes.filter((p) => p.service).map((p) => [`probe:${p.id}`, p.service])),
  };
}

/** Service ids an alert id belongs to (dependency alerts and linked probes included). */
function serviceIdsOf(alertId, ctx) {
  const id = String(alertId || '');
  const out = new Set();
  if (ctx.serviceById.has(id)) out.add(id);
  for (const segment of id.split(':')) {
    if (ctx.serviceById.has(segment)) out.add(segment);
  }
  const linked = ctx.probeService.get(id);
  if (linked) out.add(linked);
  return [...out];
}

function matches(scope, alertId, ctx) {
  if (scope === '*') return true;
  const id = String(alertId || '');
  if (scope.startsWith(GROUP_PREFIX)) {
    const groupId = scope.slice(GROUP_PREFIX.length);
    if (!ctx) return false;
    return serviceIdsOf(id, ctx).some((sid) => ctx.serviceById.get(sid).groupId === groupId);
  }
  return id === scope || id.split(':').includes(scope);
}

/**
 * Turn what a person typed into a stored scope: trims, accepts a service's
 * display name ("Wallet Service" -> "wallet-service") and a group by name
 * when prefixed ("group:Fleet Ease" -> "group:fleet-ease").
 */
function normalize(raw, ctx, slugify) {
  const text = String(raw || '').trim();
  if (!text || text === '*') return text;
  if (text.toLowerCase().startsWith(GROUP_PREFIX)) {
    return GROUP_PREFIX + slugify(text.slice(GROUP_PREFIX.length));
  }
  const lower = text.toLowerCase();
  const byName = ctx.services.find((s) => s.name.toLowerCase() === lower || s.id === lower);
  return byName ? byName.id : text;
}

/**
 * What a scope covers right now, for the confirmation shown before a mute
 * is created.
 * @returns {{ kind: 'all'|'group'|'service'|'id'|'unknown', label: string,
 *             serviceIds: string[], alerts: object[] }}
 */
function describe(scope, ctx, activeAlerts = []) {
  const alerts = activeAlerts.filter((a) => matches(scope, a.service_id, ctx));
  if (scope === '*') {
    return { kind: 'all', label: 'all services', serviceIds: ctx.services.map((s) => s.id), alerts };
  }
  if (scope.startsWith(GROUP_PREFIX)) {
    const groupId = scope.slice(GROUP_PREFIX.length);
    const members = ctx.services.filter((s) => s.groupId === groupId);
    return members.length
      ? { kind: 'group', label: `group "${members[0].group}"`, serviceIds: members.map((s) => s.id), alerts }
      : { kind: 'unknown', label: `unknown group "${groupId}"`, serviceIds: [], alerts };
  }
  if (ctx.serviceById.has(scope)) {
    return { kind: 'service', label: ctx.serviceById.get(scope).name, serviceIds: [scope], alerts };
  }
  if (scope.includes(':')) {
    return { kind: 'id', label: scope, serviceIds: serviceIdsOf(scope, ctx), alerts };
  }
  return { kind: 'unknown', label: scope, serviceIds: [], alerts };
}

module.exports = { GROUP_PREFIX, buildContext, serviceIdsOf, matches, normalize, describe };
