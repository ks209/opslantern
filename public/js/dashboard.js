'use strict';

/* Overview - fleet health at a glance, then every service as a dense table or
   as cards.

   Three endpoints per refresh, all of which the backend serves from memory
   except the alert counts (local SQLite): /api/services for the fleet,
   /api/traffic for the throughput headline and sparklines, and /api/alerts for
   the active count. Rows are rendered with keyedRender(), so a refresh only
   touches services whose numbers actually changed. */

renderShell('/', 'Overview');

let services = [];
let traffic = null;
let activeAlerts = [];
let searchTerm = '';
let statusFilter = 'ALL';
let sortBy = localStorage.getItem('overviewSort') || 'status';
let view = localStorage.getItem('overviewView') || 'table';
let grouping = localStorage.getItem('overviewGrouping') || 'group';
const collapsedGroups = new Set(JSON.parse(localStorage.getItem('overviewCollapsed') || '[]'));

const cardsEl = document.getElementById('cards');
const tableEl = document.getElementById('table-view');
const tbodyEl = document.querySelector('#services-table tbody');
const emptyEl = document.getElementById('empty');
const chipsEl = document.getElementById('status-chips');
const sortEl = document.getElementById('sort');

let rpsChart = null;
let errChart = null;

/* ---------- Filtering, sorting --------------------------------------------- */

/* Problems first: DOWN, then DEGRADED/UNKNOWN, then UP; ties by name. */
const STATUS_RANK = { DOWN: 0, DEGRADED: 1, UNKNOWN: 2, UP: 3 };

function sortServices(list) {
  const numDesc = (key) => (a, b) => (b[key] || 0) - (a[key] || 0) || a.name.localeCompare(b.name);
  const sorters = {
    status: (a, b) =>
      (STATUS_RANK[a.status] ?? 2) - (STATUS_RANK[b.status] ?? 2) || a.name.localeCompare(b.name),
    name: (a, b) => a.name.localeCompare(b.name),
    rps: numDesc('rps'),
    cpu: numDesc('cpuPercent'),
    heap: numDesc('heapPercent'),
    errorRate: numDesc('errorRate'),
  };
  return [...list].sort(sorters[sortBy] || sorters.status);
}

function visibleServices() {
  return sortServices(services.filter((svc) => {
    if (statusFilter !== 'ALL' && svc.status !== statusFilter) return false;
    if (searchTerm && !`${svc.name} ${svc.environment || ''} ${svc.group || ''}`.toLowerCase().includes(searchTerm)) return false;
    return true;
  }));
}

/* ---------- Groups ------------------------------------------------------------
   services.json "group", or derived from each service's host. With grouping
   on, the visible services are bucketed (in services.json order of first
   appearance) and each bucket gets a header row with its own health and
   traffic, so one bad gateway family stands out at a glance. */

function groupSummary(members) {
  const c = { UP: 0, DEGRADED: 0, DOWN: 0, UNKNOWN: 0 };
  let rps = 0;
  let errWeighted = 0;
  for (const svc of members) {
    c[svc.status] = (c[svc.status] || 0) + 1;
    if (svc.rps != null) {
      rps += svc.rps;
      if (svc.errorRate != null) errWeighted += svc.errorRate * svc.rps;
    }
  }
  return { c, rps, errorRate: rps > 0 ? errWeighted / rps : null };
}

/** Visible services, interleaved with { type: 'group' } headers when grouping is on. */
function displayItems(visible) {
  const groups = new Set(services.map((s) => s.groupId));
  if (grouping !== 'group' || groups.size < 2) return visible;
  const order = [...new Set(services.map((s) => s.groupId))];
  const items = [];
  for (const groupId of order) {
    const members = visible.filter((s) => s.groupId === groupId);
    if (!members.length) continue;
    const all = services.filter((s) => s.groupId === groupId);
    items.push({ type: 'group', id: groupId, name: members[0].group, members: all, visibleCount: members.length });
    if (!collapsedGroups.has(groupId)) items.push(...members);
  }
  return items;
}

function groupBadges(c) {
  return ['DOWN', 'DEGRADED', 'UNKNOWN']
    .filter((st) => c[st])
    .map((st) => `<span class="group-stat"><span class="status-dot ${st.toLowerCase()}"></span>${c[st]} ${st.toLowerCase()}</span>`)
    .join('');
}

function groupHeaderInner(g) {
  const { c, rps, errorRate } = groupSummary(g.members);
  const collapsed = collapsedGroups.has(g.id);
  const shown = g.visibleCount !== g.members.length ? ` · ${g.visibleCount} shown` : '';
  return `
    <span class="group-caret" aria-hidden="true">${collapsed ? '▸' : '▾'}</span>
    <span class="group-name">${escapeHtml(g.name)}</span>
    <span class="group-stat">${c.UP}/${g.members.length} healthy${shown}</span>
    ${groupBadges(c)}
    <span class="spacer"></span>
    <span class="group-stat">${Fmt.num(rps, 1)} req/s</span>
    <span class="group-stat">${errorRate != null ? `${Fmt.pct(errorRate, 2)} errors` : ''}</span>`;
}

function groupRowHtml(g) {
  const worst = g.members.some((s) => s.status === 'DOWN') ? ' row-critical'
    : g.members.some((s) => s.status !== 'UP') ? ' row-warning' : '';
  return `
    <tr class="group-row${worst}" data-group="${escapeHtml(g.id)}" tabindex="0"
        aria-expanded="${!collapsedGroups.has(g.id)}" aria-label="Group ${escapeHtml(g.name)}, toggle">
      <td colspan="11"><div class="group-head">${groupHeaderInner(g)}</div></td>
    </tr>`;
}

function groupCardHtml(g) {
  return `
    <div class="group-heading" data-group="${escapeHtml(g.id)}" tabindex="0" role="button"
         aria-expanded="${!collapsedGroups.has(g.id)}">
      <div class="group-head">${groupHeaderInner(g)}</div>
    </div>`;
}

function toggleGroup(groupId) {
  if (collapsedGroups.has(groupId)) collapsedGroups.delete(groupId);
  else collapsedGroups.add(groupId);
  try { localStorage.setItem('overviewCollapsed', JSON.stringify([...collapsedGroups])); } catch { /* private mode */ }
  render();
}

/* ---------- Fleet summary --------------------------------------------------- */

function counts() {
  const result = { ALL: services.length, UP: 0, DEGRADED: 0, DOWN: 0, UNKNOWN: 0 };
  for (const svc of services) {
    if (result[svc.status] !== undefined) result[svc.status]++;
  }
  return result;
}

function renderTiles() {
  const c = counts();
  const summary = (traffic && traffic.summary) || {};
  const bySeverity = activeAlerts.reduce((acc, a) => {
    acc[a.severity] = (acc[a.severity] || 0) + 1;
    return acc;
  }, {});
  const unhealthy = c.DOWN + c.DEGRADED + c.UNKNOWN;
  const errorPct = summary.errorPercent;

  document.getElementById('fleet-tiles').innerHTML = [
    statTile({
      label: 'Services',
      value: c.ALL,
      sub: unhealthy ? `${unhealthy} need attention` : 'all reporting healthy',
      tone: unhealthy ? 'warning' : 'good',
    }),
    statTile({ label: 'Healthy', value: c.UP, tone: 'good', sub: `${c.ALL ? Math.round((c.UP / c.ALL) * 100) : 0}% of services` }),
    statTile({
      label: 'Degraded',
      value: c.DEGRADED + c.UNKNOWN,
      tone: c.DEGRADED + c.UNKNOWN ? 'warning' : undefined,
      emphasis: c.DEGRADED + c.UNKNOWN ? 'warn' : undefined,
      sub: c.UNKNOWN ? `${c.UNKNOWN} not yet polled` : 'health check degraded',
    }),
    statTile({
      label: 'Down',
      value: c.DOWN,
      tone: c.DOWN ? 'critical' : undefined,
      emphasis: c.DOWN ? 'bad' : undefined,
      sub: c.DOWN ? 'unreachable or DOWN' : 'none unreachable',
    }),
    statTile({
      label: 'Active alerts',
      value: activeAlerts.length,
      href: '/alerts.html',
      tone: bySeverity.critical ? 'critical' : activeAlerts.length ? 'warning' : undefined,
      emphasis: bySeverity.critical ? 'bad' : undefined,
      sub: activeAlerts.length
        ? ['critical', 'serious', 'warning'].filter((s) => bySeverity[s]).map((s) => `${bySeverity[s]} ${s}`).join(' · ')
        : 'nothing firing',
    }),
    statTile({
      label: 'Throughput',
      value: summary.currentRps != null ? Fmt.num(summary.currentRps, 1) : '—',
      unit: summary.currentRps != null ? 'req/s' : '',
      sub: summary.peakRps != null ? `peak ${Fmt.num(summary.peakRps, 1)}/s` : 'no request metrics',
      tone: 'info',
    }),
    statTile({
      label: 'Error rate',
      value: errorPct != null ? Fmt.pct(errorPct, 2) : '—',
      tone: errorPct > 5 ? 'critical' : errorPct > 1 ? 'warning' : undefined,
      emphasis: errorPct > 5 ? 'bad' : errorPct > 1 ? 'warn' : undefined,
      sub: 'share of all requests',
    }),
    statTile({
      label: 'Avg response',
      value: summary.avgMs != null ? Fmt.num(summary.avgMs, 0) : '—',
      unit: summary.avgMs != null ? 'ms' : '',
      sub: summary.p99Ms != null ? `worst p99 ${Fmt.ms(summary.p99Ms)}` : 'across all services',
    }),
  ].join('');

  // Nav badge: the shell never polls, so pages hand it what they already have.
  setShellStatus({ alerts: activeAlerts.length });
}

function renderChips() {
  const c = counts();
  const labels = { ALL: 'All', UP: 'Healthy', DEGRADED: 'Degraded', DOWN: 'Down' };
  chipsEl.innerHTML = ['ALL', 'UP', 'DEGRADED', 'DOWN']
    .map((status) => `
      <button type="button" class="chip ${statusFilter === status ? 'active' : ''}" data-status="${status}"
              aria-pressed="${statusFilter === status}">
        ${status !== 'ALL' ? `<span class="status-dot ${status.toLowerCase()}"></span>` : ''}
        ${labels[status]} <span class="chip-count">${c[status] || 0}</span>
      </button>`)
    .join(' ');
  chipsEl.querySelectorAll('.chip').forEach((chip) =>
    chip.addEventListener('click', () => {
      statusFilter = chip.dataset.status;
      render();
    })
  );
}

/* ---------- Fleet charts ---------------------------------------------------- */

function renderCharts() {
  const history = (traffic && traffic.history) || [];
  const container = document.getElementById('fleet-charts');
  // Nothing to plot until the poller has at least two points.
  container.hidden = history.length < 2;
  if (container.hidden) return;

  const spanMs = history.length ? history[history.length - 1].t - history[0].t : 0;
  const labels = history.map((point) => Fmt.chartLabel(point.t, spanMs));

  if (!rpsChart) {
    rpsChart = createLineChart(document.getElementById('chart-fleet-rps'),
      [{ label: 'Requests/sec', slot: 0 }], { legend: false, fill: true });
  }
  if (!errChart) {
    errChart = createLineChart(document.getElementById('chart-fleet-err'),
      [{ label: 'Error rate %', slot: 5 }], { legend: false, fill: true });
  }
  const events = (traffic && traffic.events) || [];
  setChartMarkers(rpsChart, history, events);
  setChartMarkers(errChart, history, events);
  updateChartData(rpsChart, labels, [history.map((p) => p.rps)]);
  updateChartData(errChart, labels, [history.map((p) => p.errorRate)]);
}

/* ---------- Service rows / cards -------------------------------------------- */

function poolText(svc) {
  if (svc.hikariActive == null) return '—';
  const max = svc.hikariMax != null ? Fmt.num(svc.hikariMax) : '?';
  const waiting = svc.hikariPending > 0 ? ` +${Fmt.num(svc.hikariPending)} waiting` : '';
  return `${Fmt.num(svc.hikariActive)}/${max}${waiting}`;
}

/**
 * Threshold colouring, so scanning a column finds the problems.
 * Returns '' | ' warn' | ' bad' (leading space: used as a class suffix).
 */
function level(value, warn, bad) {
  if (value == null) return '';
  if (value >= bad) return ' bad';
  if (value >= warn) return ' warn';
  return '';
}

/** A right-aligned numeric cell, coloured by the same thresholds. */
function numCell(value, text, warn, bad) {
  const tone = level(value, warn, bad).trim();
  const cls = tone === 'bad' ? 'sev-critical' : tone === 'warn' ? 'sev-warning' : '';
  return `<td class="num" data-sort="${value == null ? '' : value}">${cls ? `<span class="${cls}">${text}</span>` : text}</td>`;
}

function rowHtml(svc) {
  const rowClass = svc.status === 'DOWN' ? 'row-critical' : svc.status === 'UP' ? '' : 'row-warning';
  return `
    <tr class="row-link ${rowClass}" data-id="${escapeHtml(svc.id)}" tabindex="0"
        aria-label="Open ${escapeHtml(svc.name)}">
      <td>
        <div style="font-weight:600">${escapeHtml(svc.name)}</div>
        <div class="table-note" style="padding:0;border:none">
          ${escapeHtml(svc.environment || 'default')}${svc.version ? ` · v${escapeHtml(svc.version)}` : ''}
        </div>
      </td>
      <td>${statusBadge(svc.status)}</td>
      ${numCell(svc.cpuPercent, Fmt.pct(svc.cpuPercent, 0), 70, 90)}
      ${numCell(svc.heapPercent, Fmt.pct(svc.heapPercent, 0), 75, 90)}
      <td class="num" data-sort="${svc.threadCount ?? ''}">${Fmt.num(svc.threadCount)}</td>
      <td class="num" data-sort="${svc.rps ?? ''}">${svc.rps != null ? Fmt.num(svc.rps, 1) : '—'}</td>
      ${numCell(svc.errorRate, Fmt.pct(svc.errorRate, 2), 1, 5)}
      <td class="num" data-sort="${svc.avgMs ?? ''}">${Fmt.ms(svc.avgMs)}</td>
      <td class="num" data-sort="${svc.p99Ms ?? ''}">${Fmt.ms(svc.p99Ms)}</td>
      <td class="num" data-sort="${svc.hikariActive ?? ''}">${poolText(svc)}</td>
      <td data-sort="${svc.lastPoll || ''}">${Fmt.timeAgo(svc.lastPoll)}</td>
    </tr>`;
}

function metricRow(key, value, cls = '') {
  return `<div class="metric"><span class="k">${key}</span><span class="v${cls}">${value}</span></div>`;
}

function cardHtml(svc) {
  const memory = svc.heapUsed != null
    ? `${Fmt.bytes(svc.heapUsed)}${svc.heapPercent != null ? ` (${Fmt.pct(svc.heapPercent, 0)})` : ''}`
    : '—';
  return `
    <article class="card service-card status-${String(svc.status).toLowerCase()}"
             data-id="${escapeHtml(svc.id)}" role="link" tabindex="0"
             aria-label="Open ${escapeHtml(svc.name)} details">
      <div class="card-head">
        <div class="card-title">${escapeHtml(svc.name)}</div>
        ${statusBadge(svc.status)}
      </div>
      <div class="card-sub">
        ${svc.version ? `v${escapeHtml(svc.version)} · ` : ''}${escapeHtml(svc.environment || 'default')}
      </div>
      <div class="metric-grid">
        ${metricRow('CPU', Fmt.pct(svc.cpuPercent), level(svc.cpuPercent, 70, 90))}
        ${metricRow('Memory', memory, level(svc.heapPercent, 75, 90))}
        ${metricRow('Threads', Fmt.num(svc.threadCount))}
        ${metricRow('Disk', Fmt.pct(svc.diskPercent, 0), level(svc.diskPercent, 80, 90))}
        ${metricRow('DB pool', poolText(svc))}
        ${metricRow('Req rate', svc.rps != null ? `${Fmt.num(svc.rps, 1)}/s` : '—')}
        ${metricRow('Errors', Fmt.pct(svc.errorRate), level(svc.errorRate, 1, 5))}
        ${metricRow('Avg resp', Fmt.ms(svc.avgMs))}
        ${metricRow('Uptime', Fmt.uptime(svc.uptimeSec))}
        ${metricRow('Last poll', Fmt.timeAgo(svc.lastPoll))}
      </div>
      ${svc.status !== 'UP' && svc.lastError
        ? `<div class="card-error">${escapeHtml(svc.lastError)}</div>` : ''}
    </article>`;
}

function openService(id) {
  window.location.href = `/service.html?id=${encodeURIComponent(id)}`;
}

/** One delegated handler per container, so rerenders never re-bind listeners. */
function wireNavigation(container) {
  container.addEventListener('click', (event) => {
    const group = event.target.closest('[data-group]');
    if (group) return toggleGroup(group.dataset.group);
    const target = event.target.closest('[data-id]');
    if (target && !event.target.closest('a')) openService(target.dataset.id);
  });
  container.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    const group = event.target.closest('[data-group]');
    if (group) {
      event.preventDefault();
      return toggleGroup(group.dataset.group);
    }
    if (event.key !== 'Enter') return;
    const target = event.target.closest('[data-id]');
    if (target) openService(target.dataset.id);
  });
}
wireNavigation(cardsEl);
wireNavigation(tbodyEl);

/* ---------- Render ----------------------------------------------------------- */

function render() {
  renderTiles();
  renderChips();
  renderCharts();

  const visible = visibleServices();
  const isTable = view === 'table';
  tableEl.hidden = !isTable || visible.length === 0;
  cardsEl.hidden = isTable || visible.length === 0;

  document.getElementById('view-table').classList.toggle('active', isTable);
  document.getElementById('view-cards').classList.toggle('active', !isTable);

  const items = displayItems(visible);
  const keyOf = (item) => (item.type === 'group' ? `group:${item.id}` : item.id);
  if (isTable) keyedRender(tbodyEl, items, keyOf, (item) => (item.type === 'group' ? groupRowHtml(item) : rowHtml(item)));
  else keyedRender(cardsEl, items, keyOf, (item) => (item.type === 'group' ? groupCardHtml(item) : cardHtml(item)));
  document.getElementById('grouping').value = grouping;

  document.getElementById('result-count').textContent =
    visible.length === services.length
      ? `${services.length} monitored`
      : `${visible.length} of ${services.length}`;

  document.getElementById('table-note').textContent =
    'Click a row to open the service. Values come from each service\'s last successful poll.';

  emptyEl.hidden = visible.length > 0;
  if (!visible.length) {
    emptyEl.innerHTML = services.length
      ? emptyState('No services match', 'Clear the filter or pick a different status.')
      : `<div class="empty"><strong>No services yet</strong>Add your first one and it shows up here within seconds.
          <div style="margin-top:var(--sp-4)"><a class="btn btn-primary" href="/endpoints.html">Add a service</a></div></div>`;
  }
}

/* ---------- Controls --------------------------------------------------------- */

sortEl.value = sortBy;
sortEl.addEventListener('change', () => {
  sortBy = sortEl.value;
  try { localStorage.setItem('overviewSort', sortBy); } catch { /* private mode */ }
  render();
});

document.getElementById('grouping').addEventListener('change', (event) => {
  grouping = event.target.value;
  try { localStorage.setItem('overviewGrouping', grouping); } catch { /* private mode */ }
  render();
});

document.getElementById('search').addEventListener('input', (event) => {
  searchTerm = event.target.value.trim().toLowerCase();
  render();
});

document.querySelectorAll('.segmented [data-view]').forEach((btn) => {
  btn.addEventListener('click', () => {
    view = btn.dataset.view;
    try { localStorage.setItem('overviewView', view); } catch { /* private mode */ }
    render();
  });
});

document.querySelector('.search-field').insertAdjacentHTML('afterbegin', ICONS.search);

makeSortable(document.getElementById('services-table'));

/* ---------- Load ------------------------------------------------------------- */

tbodyEl.innerHTML = skeletonRows(6, 11);

async function load() {
  // The alert list is only used for the headline count, so ask for the
  // smallest history the endpoint will return.
  const [serviceData, trafficData, alertData] = await Promise.all([
    api('/api/services'),
    api('/api/traffic').catch(() => null),
    api('/api/alerts?limit=1').catch(() => null),
  ]);
  services = serviceData;
  if (trafficData) traffic = trafficData;
  if (alertData) activeAlerts = alertData.active || [];
  clearContentLoading();
  render();
}

autoRefresh(load);
