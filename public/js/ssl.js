'use strict';

/* SSL & Domains - two expiry clocks that are easy to forget until they stop
   everything:

   Certificates: expiry and trust per unique https host in services.json,
   checked server-side every SSL_CHECK_INTERVAL_HOURS. "Check now" forces a
   fresh handshake. The 7/21 day colouring here is display only (Let's Encrypt
   renews at 30 days left, so under 21 means renewal is overdue); alerting is
   driven by the sslDaysLeft / sslTrusted rules on the Alerts page.

   Domains: registration expiry per registrable domain over RDAP, checked
   every DOMAIN_CHECK_INTERVAL_HOURS, alerting on domainDaysLeft. */

renderShell('/ssl.html', 'SSL & Domains');

const checkBtn = document.getElementById('ssl-check-btn');

function certState(cert) {
  if (cert.pending) return { label: 'NOT CHECKED', cls: 'badge-unknown' };
  if (cert.error) return { label: 'UNREACHABLE', cls: 'badge-unknown' };
  if (cert.daysLeft <= 0) return { label: 'EXPIRED', cls: 'badge-down' };
  if (!cert.trusted) return { label: 'UNTRUSTED', cls: 'badge-down' };
  if (cert.daysLeft < 7) return { label: 'EXPIRES < 7D', cls: 'badge-down' };
  if (cert.daysLeft < 21) return { label: 'EXPIRES < 21D', cls: 'badge-degraded' };
  return { label: 'VALID', cls: 'badge-up' };
}

function daysLeftCell(cert) {
  if (cert.pending || cert.error || cert.daysLeft == null) return '<td data-sort="">—</td>';
  const days = Math.floor(cert.daysLeft);
  const cls = cert.daysLeft < 7 ? 'sev-critical' : cert.daysLeft < 21 ? 'sev-warning' : '';
  return `<td data-sort="${cert.daysLeft}"><span class="num ${cls}">${days <= 0 ? 'expired' : `${days}d`}</span></td>`;
}

function namesCell(cert) {
  const names = cert.altNames || [];
  if (!names.length) return `<td>${escapeHtml(cert.subject || '—')}</td>`;
  const shown = names.slice(0, 2).map((n) => `<span class="mono">${escapeHtml(n)}</span>`).join(', ');
  const more = names.length > 2 ? ` <span style="color:var(--muted)">+${names.length - 2}</span>` : '';
  return `<td title="${escapeHtml(names.join('\n'))}" style="overflow-wrap:anywhere">${shown}${more}</td>`;
}

/** Thin wrapper over the shared tile so this page reads the same as the rest. */
function tile(label, value, bad = false) {
  return statTile({ label, value, tone: bad ? 'critical' : undefined, emphasis: bad ? 'bad' : undefined });
}

function render(data) {
  clearContentLoading();
  document.getElementById('ssl').hidden = false;

  const certs = data.certificates;
  const checked = certs.filter((c) => !c.pending && !c.error);
  const expired = checked.filter((c) => c.daysLeft <= 0).length;
  const soon7 = checked.filter((c) => c.daysLeft > 0 && c.daysLeft < 7).length;
  const soon21 = checked.filter((c) => c.daysLeft >= 7 && c.daysLeft < 21).length;
  const untrusted = checked.filter((c) => !c.trusted && c.daysLeft > 0).length; // expired counted separately
  const unreachable = certs.filter((c) => c.error).length;

  document.getElementById('ssl-tiles').innerHTML = [
    tile('Hosts', certs.length),
    tile('Expired / < 7 days', expired + soon7, expired + soon7 > 0),
    tile('Expires < 21 days', soon21, false),
    tile('Untrusted', untrusted, untrusted > 0),
    tile('Unreachable', unreachable, false),
  ].join('');

  const meta = [];
  if (data.checking) meta.push('Check in progress…');
  meta.push(data.checkedAt ? `Last checked ${Fmt.timeAgo(data.checkedAt)}` : 'First check pending');
  if (data.nextCheckAt) meta.push(`next scheduled ${Fmt.dateTime(data.nextCheckAt)}`);
  meta.push(`every ${data.intervalHours}h`);
  document.getElementById('ssl-meta').textContent = meta.join(' · ');

  const tbody = document.querySelector('#ssl-table tbody');
  tbody.innerHTML = certs.map((cert) => {
    const state = certState(cert);
    const detail = cert.error || cert.authError;
    return `
      <tr>
        <td class="mono">${escapeHtml(cert.host)}</td>
        <td>
          <span class="badge ${state.cls}">${state.label}</span>
          ${detail ? `<div class="table-note" style="padding:2px 0 0;overflow-wrap:anywhere">${escapeHtml(detail)}</div>` : ''}
        </td>
        ${daysLeftCell(cert)}
        <td data-sort="${cert.validTo || ''}">${Fmt.dateTime(cert.validTo)}</td>
        <td>${escapeHtml(cert.issuer || '—')}</td>
        ${namesCell(cert)}
        <td>${cert.services.map((s) =>
          `<a class="pill" href="/service.html?id=${encodeURIComponent(s.id)}">${escapeHtml(s.name)}</a>`).join('')}</td>
        <td>${escapeHtml(cert.protocol || '—')}</td>
        <td data-sort="${cert.checkedAt || ''}">${cert.checkedAt ? Fmt.timeAgo(cert.checkedAt) : '—'}</td>
      </tr>`;
  }).join('');

  const notes = ['One TLS handshake per unique host:port. Alert thresholds are the SSL rules on the Alerts page.'];
  if (data.skipped.length) {
    notes.push(`Not checked (no TLS): ${data.skipped.map((s) => `${s.name} — ${s.reason}`).join(', ')}.`);
  }
  document.getElementById('ssl-note').textContent = notes.join(' ');
}

/* ==========================================================================
   Domain registration (RDAP) - one lapse takes every host with it
   ========================================================================== */

const domainBtn = document.getElementById('domain-check-btn');

function domainState(row) {
  if (row.pending) return { label: 'NOT CHECKED', cls: 'badge-unknown' };
  if (row.error) return { label: 'LOOKUP FAILED', cls: 'badge-unknown' };
  if (row.daysLeft <= 0) return { label: 'EXPIRED', cls: 'badge-down' };
  if (row.daysLeft < 30) return { label: 'EXPIRES < 30D', cls: 'badge-down' };
  if (row.daysLeft < 60) return { label: 'EXPIRES < 60D', cls: 'badge-degraded' };
  return { label: 'REGISTERED', cls: 'badge-up' };
}

function renderDomains(data) {
  const meta = [];
  if (data.checking) meta.push('Lookup in progress…');
  meta.push(data.checkedAt ? `Last checked ${Fmt.timeAgo(data.checkedAt)}` : 'First lookup pending');
  meta.push(`every ${data.intervalHours}h`);
  document.getElementById('domain-meta').textContent = meta.join(' · ');

  const tbody = document.querySelector('#domain-table tbody');
  tbody.innerHTML = data.domains.map((row) => {
    const state = domainState(row);
    const days = row.daysLeft == null ? null : Math.floor(row.daysLeft);
    const daysCls = row.daysLeft != null && row.daysLeft < 60 ? 'sev-warning' : '';
    const ns = (row.nameservers || []).map((n) => n.toLowerCase());
    return `
      <tr>
        <td class="mono">${escapeHtml(row.name)}</td>
        <td>
          <span class="badge ${state.cls}">${state.label}</span>
          ${row.error ? `<div class="table-note" style="padding:2px 0 0;overflow-wrap:anywhere">${escapeHtml(row.error)}</div>` : ''}
        </td>
        <td data-sort="${row.daysLeft == null ? '' : row.daysLeft}">${days == null ? '—' : `<span class="num ${daysCls}">${days <= 0 ? 'expired' : `${days}d`}</span>`}</td>
        <td data-sort="${row.expiresAt || ''}">${Fmt.dateTime(row.expiresAt)}</td>
        <td>${escapeHtml(row.registrar || '—')}</td>
        <td>${(row.statuses || []).map((s) => `<span class="pill">${escapeHtml(s)}</span>`).join('') || '—'}</td>
        <td title="${escapeHtml(ns.join('\n'))}" style="overflow-wrap:anywhere">${ns.length
          ? `<span class="mono">${escapeHtml(ns[0])}</span>${ns.length > 1 ? ` <span style="color:var(--muted)">+${ns.length - 1}</span>` : ''}`
          : '—'}</td>
        <td data-sort="${row.hosts.length}">${row.hosts.length} host(s) · ${row.serviceCount} service(s)</td>
        <td data-sort="${row.checkedAt || ''}">${row.checkedAt ? Fmt.timeAgo(row.checkedAt) : '—'}</td>
      </tr>`;
  }).join('');

  document.getElementById('domain-note').textContent =
    `Registration data from ${data.source} (RDAP). Thresholds are the domain rules on the Alerts page. ` +
    'A lapsed registration takes every host under the name offline, which no certificate check can see.';
}

/* ==========================================================================
   Expiring soonest - certificates and domains in one urgency-sorted list
   ========================================================================== */

const URGENCY = {
  expired: { label: 'EXPIRED', cls: 'badge-down' },
  critical: { label: 'CRITICAL', cls: 'badge-down' },
  warning: { label: 'SOON', cls: 'badge-degraded' },
  ok: { label: 'OK', cls: 'badge-up' },
  unknown: { label: 'UNKNOWN', cls: 'badge-unknown' },
};

function renderExpiring(data) {
  const tbody = document.querySelector('#expiring-table tbody');
  tbody.innerHTML = data.items.map((item) => {
    const urgency = URGENCY[item.urgency] || URGENCY.unknown;
    const days = item.daysLeft == null ? null : Math.floor(item.daysLeft);
    const daysCls = item.urgency === 'critical' || item.urgency === 'expired'
      ? 'sev-critical'
      : item.urgency === 'warning' ? 'sev-warning' : '';
    return `
      <tr>
        <td class="mono">${escapeHtml(item.name)}</td>
        <td>${item.kind === 'domain' ? 'Domain' : 'Certificate'}</td>
        <td><span class="badge ${urgency.cls}">${urgency.label}</span></td>
        <td data-sort="${item.daysLeft == null ? '' : item.daysLeft}">${days == null
          ? '—' : `<span class="num ${daysCls}">${days <= 0 ? 'expired' : `${days}d`}</span>`}</td>
        <td data-sort="${item.expiresAt || ''}">${Fmt.dateTime(item.expiresAt)}</td>
        <td>${escapeHtml(item.impact)}</td>
        <td style="overflow-wrap:anywhere">${escapeHtml(item.detail || '—')}</td>
      </tr>`;
  }).join('');

  const c = data.counts;
  document.getElementById('expiring-note').textContent =
    `${data.items.length} time-based item(s): ${c.expired} expired, ${c.critical} critical, ` +
    `${c.warning} due soon, ${c.ok} fine, ${c.unknown} unknown. ` +
    'Certificates use 7/21-day thresholds and domains 30/60, matching their renewal cycles.';
}

/* ==========================================================================
   Boot
   ========================================================================== */

/**
 * Each section loads independently: one endpoint being unavailable (a route
 * added since the dashboard last restarted, say) must not blank the sections
 * that do work. The failing section says what happened instead.
 */
function sectionError(tbodySelector, noteId, columns, message) {
  const tbody = document.querySelector(tbodySelector);
  if (tbody) tbody.innerHTML = `<tr><td colspan="${columns}" class="table-note">${escapeHtml(message)}</td></tr>`;
  const note = document.getElementById(noteId);
  if (note) note.textContent = message;
}

async function load() {
  clearContentLoading();
  document.getElementById('ssl').hidden = false;

  const [certs, domainData, expiring] = await Promise.allSettled([
    api('/api/ssl'),
    api('/api/domains'),
    api('/api/expiring'),
  ]);

  const failures = [];
  const fail = (result, label) => {
    const message = `Could not load ${label}: ${result.reason && result.reason.message}. ` +
      'If this endpoint is new, the dashboard needs a restart to serve it.';
    failures.push(message);
    return message;
  };

  if (certs.status === 'fulfilled') render(certs.value);
  else sectionError('#ssl-table tbody', 'ssl-note', 9, fail(certs, 'certificates'));

  if (domainData.status === 'fulfilled') renderDomains(domainData.value);
  else sectionError('#domain-table tbody', 'domain-note', 9, fail(domainData, 'domain registration'));

  if (expiring.status === 'fulfilled') renderExpiring(expiring.value);
  else sectionError('#expiring-table tbody', 'expiring-note', 7, fail(expiring, 'the expiry summary'));

  // autoRefresh() clears the banner on success, so raise it ourselves here.
  if (failures.length) showBanner(failures.join(' '));
  else hideBanner();
}

checkBtn.addEventListener('click', async () => {
  checkBtn.disabled = true;
  checkBtn.textContent = 'Checking…';
  try {
    render(await api('/api/ssl/check', { method: 'POST' }));
    toast('Certificates re-checked');
  } catch (err) {
    toast(err.message, true);
  } finally {
    checkBtn.disabled = false;
    checkBtn.textContent = 'Check now';
  }
});

domainBtn.addEventListener('click', async () => {
  domainBtn.disabled = true;
  domainBtn.textContent = 'Checking…';
  try {
    renderDomains(await api('/api/domains/check', { method: 'POST' }));
    toast('Domain registration re-checked');
  } catch (err) {
    toast(err.message, true);
  } finally {
    domainBtn.disabled = false;
    domainBtn.textContent = 'Check now';
  }
});

makeSortable(document.getElementById('ssl-table'));
makeSortable(document.getElementById('domain-table'));
makeSortable(document.getElementById('expiring-table'));
autoRefresh(load);
