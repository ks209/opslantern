'use strict';

/* Dependencies - the components inside each service's /actuator/health (db,
   redis, kafka, mail, diskSpace, custom indicators). The poller records these
   every cycle; alerting is the componentUp rule on the Alerts page.

   The "By Dependency Type" cards answer the question a single service page
   can't: one database died - which services are affected? */

renderShell('/dependencies.html', 'Dependencies');

let lastData = null;

function stateBadge(row) {
  if (row.up === 1) return '<span class="badge badge-up">UP</span>';
  if (row.up === 0) return `<span class="badge badge-down">${escapeHtml(row.status)}</span>`;
  return `<span class="badge badge-unknown">${escapeHtml(row.status || 'UNKNOWN')}</span>`;
}

/** Thin wrapper over the shared tile so this page reads the same as the rest. */
function tile(label, value, bad = false) {
  return statTile({ label, value, tone: bad ? 'critical' : undefined, emphasis: bad ? 'bad' : undefined });
}

function serviceLink(entry) {
  return `<a class="pill" href="/service.html?id=${encodeURIComponent(entry.serviceId)}">${escapeHtml(entry.serviceName)}</a>`;
}

function renderDown(data) {
  const down = data.components.filter((c) => c.up === 0);
  document.getElementById('dep-down-section').hidden = down.length === 0;
  document.getElementById('dep-down-list').innerHTML = down.map((row) => `
    <div class="alert-row serious">
      <div class="alert-body">
        <div class="alert-title">${escapeHtml(row.path)} — ${escapeHtml(row.serviceName)} ${stateBadge(row)}</div>
        <div class="alert-msg">${escapeHtml(row.detail || 'no detail reported')}</div>
      </div>
      <div class="alert-time">since ${Fmt.timeAgo(row.since)}</div>
    </div>`).join('');
}

function renderTypes(data) {
  document.getElementById('dep-types').innerHTML = data.types.map((type) => {
    const total = type.up.length + type.down.length + type.unknown.length;
    return `
      <div class="card">
        <div class="card-head">
          <div class="card-title mono">${escapeHtml(type.type)}</div>
          ${type.down.length
            ? `<span class="badge badge-down">${type.down.length} DOWN</span>`
            : '<span class="badge badge-up">ALL UP</span>'}
        </div>
        <div class="card-sub">${total} service(s) report it${type.unknown.length ? ` · ${type.unknown.length} unknown` : ''}</div>
        ${type.down.length ? `<div style="margin-bottom:8px">${type.down.map(serviceLink).join('')}</div>` : ''}
        ${type.up.length ? `<div class="table-note" style="padding:0">Up: ${type.up.map((e) => escapeHtml(e.serviceName)).join(', ')}</div>` : ''}
      </div>`;
  }).join('') || '<div class="empty">No health components reported yet.</div>';
}

function renderTable(data) {
  const filter = document.getElementById('dep-filter').value.trim().toLowerCase();
  const rows = filter
    ? data.components.filter((c) =>
      c.serviceName.toLowerCase().includes(filter) || c.path.toLowerCase().includes(filter))
    : data.components;

  document.querySelector('#dep-table tbody').innerHTML = rows.map((row) => `
    <tr>
      <td><a href="/service.html?id=${encodeURIComponent(row.serviceId)}">${escapeHtml(row.serviceName)}</a></td>
      <td class="mono">${escapeHtml(row.path)}</td>
      <td>${stateBadge(row)}</td>
      <td style="overflow-wrap:anywhere">${escapeHtml(row.detail || '—')}</td>
      <td data-sort="${row.since || ''}">${Fmt.timeAgo(row.since)}</td>
    </tr>`).join('') || '<tr><td colspan="5" class="table-note">Nothing matches that filter.</td></tr>';

  const notes = [
    `${rows.length} of ${data.components.length} component(s). "Since" is when that component last changed state.`,
    'Components are read from /actuator/health on every poll; services that are DOWN report nothing here.',
  ];
  const noDetails = data.servicesWithoutDetails || [];
  if (noDetails.length) {
    notes.push(
      `${noDetails.length} service(s) expose no component details, so their dependencies cannot be monitored ` +
      `— set management.endpoint.health.show-details=always on: ${noDetails.map((s) => s.serviceName).join(', ')}.`
    );
  }
  document.getElementById('dep-note').textContent = notes.join(' ');
}

function render(data) {
  lastData = data;
  clearContentLoading();
  document.getElementById('dependencies').hidden = false;

  if (!data.components.length) {
    const noDetails = data.servicesWithoutDetails || [];
    document.getElementById('dep-tiles').innerHTML = '';
    document.getElementById('dep-down-section').hidden = true;
    document.getElementById('dep-types').innerHTML =
      `<div class="empty">No health components reported yet — the first poll lands within a minute of a restart.${
        noDetails.length
          ? ` ${noDetails.length} service(s) expose no details at all; set management.endpoint.health.show-details=always on ${
            noDetails.map((s) => escapeHtml(s.serviceName)).join(', ')}.`
          : ''}</div>`;
    renderTable(data);
    return;
  }

  const services = new Set(data.components.map((c) => c.serviceId)).size;
  document.getElementById('dep-meta').textContent =
    `${data.components.length} component(s) across ${services} service(s), from the latest poll of each.`;

  document.getElementById('dep-tiles').innerHTML = [
    tile('Components', data.components.length),
    tile('Down Now', data.downCount, data.downCount > 0),
    tile('Services Affected', data.servicesAffected, data.servicesAffected > 0),
    tile('Dependency Types', data.types.length),
  ].join('');

  setShellStatus({ deps: data.downCount });
  renderDown(data);
  renderTypes(data);
  renderTable(data);
}

document.getElementById('dep-filter').addEventListener('input', () => {
  if (lastData) renderTable(lastData);
});

async function load() {
  let data;
  try {
    data = await api('/api/dependencies');
  } catch (err) {
    // Show the reason on the page, not just a banner - a 404 here usually
    // means the dashboard has not been restarted since this page was added.
    clearContentLoading();
    document.getElementById('dependencies').hidden = false;
    document.getElementById('dep-tiles').innerHTML = '';
    document.getElementById('dep-down-section').hidden = true;
    document.getElementById('dep-types').innerHTML =
      `<div class="empty">Could not load dependencies: ${escapeHtml(err.message)}.
       If /api/dependencies is new, restart the dashboard so it is served.</div>`;
    throw err;
  }
  render(data);
}

makeSortable(document.getElementById('dep-table'));
autoRefresh(load);
