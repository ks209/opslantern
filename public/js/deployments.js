'use strict';

/* Deployments - version / git / build info per service from /actuator/info,
   plus the restarts and deploys the poller detected (src/deployDetect.js). */

renderShell('/deployments.html', 'Deployments');

const eventsRangeEl = document.getElementById('events-range');

function kindBadge(kind) {
  return kind === 'deploy'
    ? '<span class="badge badge-info">deploy</span>'
    : '<span class="pill">restart</span>';
}

async function loadEvents() {
  const events = await api(`/api/events?range=${encodeURIComponent(eventsRangeEl.value)}`);
  document.getElementById('events-section').hidden = false;
  document.querySelector('#events-table tbody').innerHTML = events.length
    ? events.map((e) => `
      <tr>
        <td data-sort="${e.at}">${Fmt.dateTime(e.at)} <span class="table-note" style="padding:0;border:none;display:inline">(${Fmt.timeAgo(e.at)})</span></td>
        <td><a href="/service.html?id=${encodeURIComponent(e.serviceId)}">${escapeHtml(e.serviceName)}</a></td>
        <td>${escapeHtml(e.group || '—')}</td>
        <td>${kindBadge(e.kind)}</td>
        <td>${e.kind === 'deploy'
          ? `${e.prevVersion ? `v${escapeHtml(e.prevVersion)} → ` : ''}${e.version ? `v${escapeHtml(e.version)}` : 'new build'}`
          : (e.version ? `v${escapeHtml(e.version)}` : '—')}</td>
      </tr>`).join('')
    : '<tr><td colspan="5" class="table-note">No restarts or deploys detected in this range.</td></tr>';
}

async function load() {
  const [rows, services] = await Promise.all([api('/api/deployments'), api('/api/services')]);
  const byId = new Map(services.map((s) => [s.id, s]));
  clearContentLoading();
  document.getElementById('deployments-card').hidden = false;

  const tbody = document.querySelector('#deployments-table tbody');
  tbody.innerHTML = rows.map((row) => {
    const snap = byId.get(row.id) || {};
    return `
    <tr>
      <td><a href="/service.html?id=${encodeURIComponent(row.id)}">${escapeHtml(row.name)}</a></td>
      <td>${escapeHtml(snap.group || '—')}</td>
      <td>${statusBadge(row.status)}</td>
      <td>${row.version ? `v${escapeHtml(row.version)}` : '—'}</td>
      <td class="mono">${escapeHtml(row.gitCommit || '—')}${row.gitBranch ? ` <span style="color:var(--muted)">(${escapeHtml(row.gitBranch)})</span>` : ''}</td>
      <td data-sort="${row.buildTime || ''}">${Fmt.dateTime(row.buildTime)}</td>
      <td data-sort="${snap.lastStartAt || ''}">${snap.lastStartAt ? Fmt.timeAgo(snap.lastStartAt) : '—'}</td>
      <td>${escapeHtml(row.environment || '—')}</td>
      <td>${(row.activeProfiles || []).map((p) => `<span class="pill">${escapeHtml(p)}</span>`).join('') || '—'}</td>
    </tr>`;
  }).join('');
  await loadEvents();
}

eventsRangeEl.addEventListener('change', () => loadEvents().catch((err) => toast(err.message, true)));

makeSortable(document.getElementById('deployments-table'));
makeSortable(document.getElementById('events-table'));
autoRefresh(load);
