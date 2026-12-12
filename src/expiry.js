'use strict';

/**
 * One list of everything that expires.
 *
 * Certificates and domain registrations are checked by different modules on
 * different schedules, but the operational question is the same: what runs out
 * next, and what breaks when it does? This module normalises both into one
 * urgency-sorted list for /api/expiring, so nothing has to be remembered from
 * two separate tables.
 *
 * Adding a future time-based check (a token, a licence, a paid plan) means
 * adding one collector here; the API and the UI need no changes.
 */

const sslMonitor = require('./sslMonitor');
const domainMonitor = require('./domainMonitor');

/**
 * Days-left thresholds per kind, chosen to match the seeded alert rules:
 * Let's Encrypt renews certs at 30 days left, registrars auto-renew domains
 * around 30 days out, so the two need different scales.
 */
const THRESHOLDS = {
  certificate: { critical: 7, warning: 21 },
  domain: { critical: 30, warning: 60 },
};

function urgencyOf(kind, daysLeft) {
  const limits = THRESHOLDS[kind];
  if (daysLeft == null || !limits) return 'unknown';
  if (daysLeft <= 0) return 'expired';
  if (daysLeft < limits.critical) return 'critical';
  if (daysLeft < limits.warning) return 'warning';
  return 'ok';
}

const RANK = { expired: 0, critical: 1, unknown: 2, warning: 3, ok: 4 };

function certificateItems() {
  return sslMonitor.getStatus().certificates.map((cert) => {
    const unknown = cert.pending || !!cert.error;
    const daysLeft = unknown ? null : cert.daysLeft;
    return {
      kind: 'certificate',
      name: cert.host,
      daysLeft,
      expiresAt: unknown ? null : cert.validTo,
      urgency: unknown ? 'unknown' : urgencyOf('certificate', daysLeft),
      detail: cert.error
        ? cert.error
        : cert.pending
          ? 'not checked yet'
          : [cert.issuer, cert.trusted ? null : `untrusted: ${cert.authError}`].filter(Boolean).join(' · '),
      impact: `${cert.services.length} service(s)`,
      services: cert.services,
      renewal: 'Issued per host - renew with the issuer / certbot',
    };
  });
}

function domainItems() {
  return domainMonitor.getStatus().domains.map((domain) => {
    const unknown = domain.pending || !!domain.error;
    const daysLeft = unknown ? null : domain.daysLeft;
    return {
      kind: 'domain',
      name: domain.name,
      daysLeft,
      expiresAt: unknown ? null : domain.expiresAt,
      urgency: unknown ? 'unknown' : urgencyOf('domain', daysLeft),
      detail: domain.error
        ? domain.error
        : domain.pending
          ? 'not checked yet'
          : [domain.registrar, ...(domain.statuses || [])].filter(Boolean).join(' · '),
      impact: `${domain.hosts.length} host(s) · ${domain.serviceCount} service(s)`,
      services: [],
      renewal: 'Renew with the registrar - every host under the name depends on it',
    };
  });
}

/** Everything time-based, most urgent first. */
function collect() {
  const items = [...certificateItems(), ...domainItems()];
  items.sort((a, b) => {
    const byUrgency = RANK[a.urgency] - RANK[b.urgency];
    if (byUrgency !== 0) return byUrgency;
    if (a.daysLeft == null) return b.daysLeft == null ? a.name.localeCompare(b.name) : 1;
    if (b.daysLeft == null) return -1;
    return a.daysLeft - b.daysLeft || a.name.localeCompare(b.name);
  });

  const counts = { expired: 0, critical: 0, warning: 0, ok: 0, unknown: 0 };
  for (const item of items) counts[item.urgency]++;

  return { generatedAt: new Date().toISOString(), counts, items };
}

module.exports = { collect, THRESHOLDS };
