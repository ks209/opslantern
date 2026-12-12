'use strict';

/* Live Traffic - fleet-wide RPS / latency / error summary with trend charts.
   Built for large fleets (30+ services): charts default to the top 10 services
   by current RPS, with a searchable picker to choose exactly which services to
   plot. Each service keeps a stable, distinct color (see seriesColor), and
   clicking a chart line opens that service's detail page. */

renderShell('/traffic.html', 'Live Traffic');

/* --- selection state (persisted) ----------------------------------------- */

const TOP_N = 10;
let mode = localStorage.getItem('trafficMode') || 'top10'; // 'top10' | 'all' | 'custom'
let customIds = [];
try { customIds = JSON.parse(localStorage.getItem('trafficCustom') || '[]'); } catch { /* ignore */ }

function saveSelection() {
  localStorage.setItem('trafficMode', mode);
  localStorage.setItem('trafficCustom', JSON.stringify(customIds));
}

/* --- data caches from the last refresh ----------------------------------- */

let allServices = [];   // [{id, name, status, history}] - index = stable color slot
let lastAggregate = []; // fleet-wide history (live buffer or SQLite range)
let lastEvents = [];    // restarts/deploys inside the charted range
let charts = null;
let chartsKey = '';     // which service ids the charts were built for

/* Chart time range: '' = live in-memory buffers, else persisted history. */
const getRange = renderRangePicker(
  document.getElementById('range-picker'),
  'trafficRange',
  () => load().catch((err) => showBanner(`Failed to load range: ${err.message}`))
);

function selectedIds() {
  if (mode === 'all') return allServices.map((svc) => svc.id);
  if (mode === 'custom') {
    const valid = new Set(allServices.map((svc) => svc.id));
    return customIds.filter((id) => valid.has(id));
  }
  // top10: rank by current RPS (latest history point), fall back to name order
  const byRps = allServices
    .map((svc) => {
      const last = svc.history[svc.history.length - 1];
      return { id: svc.id, rps: last && last.rps != null ? last.rps : -1 };
    })
    .sort((a, b) => b.rps - a.rps)
    .slice(0, TOP_N)
    .map((entry) => entry.id);
  return byRps;
}

/* --- service picker -------------------------------------------------------- */

const pickerBtn = document.getElementById('picker-btn');
const pickerPanel = document.getElementById('picker-panel');
const pickerList = document.getElementById('picker-list');
const pickerSearch = document.getElementById('picker-search');

pickerBtn.addEventListener('click', () => {
  pickerPanel.hidden = !pickerPanel.hidden;
  if (!pickerPanel.hidden) { renderPicker(); pickerSearch.focus(); }
});
document.addEventListener('click', (event) => {
  if (!document.getElementById('picker').contains(event.target)) pickerPanel.hidden = true;
});
pickerSearch.addEventListener('input', renderPicker);
pickerPanel.querySelectorAll('[data-preset]').forEach((btn) =>
  btn.addEventListener('click', () => {
    const preset = btn.dataset.preset;
    if (preset === 'top10') mode = 'top10';
    else if (preset === 'all') mode = 'all';
    else { mode = 'custom'; customIds = []; }
    saveSelection();
    renderPicker();
    applySelection();
  })
);

function pickerLabel() {
  const count = selectedIds().length;
  if (mode === 'top10') return `Services: Top ${TOP_N} by RPS ▾`;
  if (mode === 'all') return `Services: All (${count}) ▾`;
  return `Services: Custom (${count}) ▾`;
}

function renderPicker() {
  const term = pickerSearch.value.trim().toLowerCase();
  const selected = new Set(selectedIds());

  pickerList.innerHTML = allServices
    .map((svc, index) => ({ svc, index }))
    .filter(({ svc }) => !term || svc.name.toLowerCase().includes(term))
    .map(({ svc, index }) => `
      <label class="picker-item">
        <input type="checkbox" data-id="${escapeHtml(svc.id)}" ${selected.has(svc.id) ? 'checked' : ''}>
        <span class="color-dot" style="background:${seriesColor(index)}"></span>
        <span class="picker-name">${escapeHtml(svc.name)}</span>
        <a class="picker-open" href="/service.html?id=${encodeURIComponent(svc.id)}"
           title="Open ${escapeHtml(svc.name)}" onclick="event.stopPropagation()">↗</a>
      </label>`)
    .join('');

  pickerList.querySelectorAll('input[type="checkbox"]').forEach((box) =>
    box.addEventListener('change', () => {
      // Any manual change switches to custom mode, seeded from what's visible now.
      const current = new Set(selectedIds());
      if (box.checked) current.add(box.dataset.id); else current.delete(box.dataset.id);
      mode = 'custom';
      customIds = [...current];
      saveSelection();
      applySelection();
    })
  );

  pickerBtn.textContent = pickerLabel();
}

/* --- charts ------------------------------------------------------------------ */

function openService(datasetIndex, chart) {
  const meta = chart.data.datasets[datasetIndex] && chart.data.datasets[datasetIndex]._meta;
  if (meta) window.location.href = `/service.html?id=${encodeURIComponent(meta)}`;
}

function buildCharts(ids) {
  if (charts) {
    destroyChart(charts.rps);
    destroyChart(charts.errors);
    destroyChart(charts.latency);
  }
  const indexById = new Map(allServices.map((svc, index) => [svc.id, index]));
  const defs = ids.map((id) => {
    const index = indexById.get(id);
    return { label: allServices[index].name, slot: index, meta: id };
  });

  charts = {
    rps: createLineChart(document.getElementById('chart-rps'), defs,
      { yFormat: (v) => `${Fmt.num(v, 1)}/s`, legend: defs.length <= 10, onSeriesClick: openService }),
    errors: createLineChart(document.getElementById('chart-errors'), defs,
      { yFormat: (v) => `${Number(v).toFixed(1)}%`, legend: defs.length <= 10, onSeriesClick: openService }),
    latency: createLineChart(document.getElementById('chart-latency'),
      [{ label: 'Overall average', slot: 0 }],
      { yFormat: (v) => Fmt.ms(v), fill: true }),
  };
  chartsKey = ids.join(',');
}

/**
 * Histories are per-cycle ring buffers of equal cadence; align their tails
 * against the longest one so every series ends at "now".
 */
function alignedSeries(histories, pick, maxLen) {
  return histories.map((history) => {
    const data = history.map(pick);
    return new Array(Math.max(0, maxLen - data.length)).fill(null).concat(data);
  });
}

function paintCharts() {
  const ids = selectedIds();
  if (ids.join(',') !== chartsKey || !charts) buildCharts(ids);

  const byId = new Map(allServices.map((svc) => [svc.id, svc]));
  const histories = ids.map((id) => (byId.get(id) ? byId.get(id).history : []));
  const maxLen = Math.max(0, ...histories.map((h) => h.length));
  const longest = histories.find((h) => h.length === maxLen) || [];
  const spanMs = longest.length > 1 ? longest[longest.length - 1].t - longest[0].t : 0;
  const labels = longest.map((p) => Fmt.chartLabel(p.t, spanMs));

  // Per-service charts mark only the plotted services; latency marks all.
  const shownEvents = lastEvents.filter((e) => ids.includes(e.serviceId));
  setChartMarkers(charts.rps, longest, shownEvents);
  setChartMarkers(charts.errors, longest, shownEvents);
  setChartMarkers(charts.latency, lastAggregate, lastEvents);
  updateChartData(charts.rps, labels, alignedSeries(histories, (p) => p.rps, maxLen));
  updateChartData(charts.errors, labels, alignedSeries(histories, (p) => p.errorRate, maxLen));

  const aggSpanMs = lastAggregate.length > 1
    ? lastAggregate[lastAggregate.length - 1].t - lastAggregate[0].t : 0;
  const aggLabels = lastAggregate.map((p) => Fmt.chartLabel(p.t, aggSpanMs));
  updateChartData(charts.latency, aggLabels, [lastAggregate.map((p) => p.avgMs)]);
}

function applySelection() {
  pickerBtn.textContent = pickerLabel();
  paintCharts();
}

/* --- tiles + table ------------------------------------------------------------ */

function tile(label, value, unit = '', bad = false) {
  return `<div class="tile ${bad ? 'tile-bad' : ''}">
    <div class="tile-label">${label}</div>
    <div class="tile-value num">${value}<span class="tile-unit">${unit}</span></div>
  </div>`;
}

function renderTiles(summary) {
  document.getElementById('tiles').innerHTML = [
    tile('Current RPS', Fmt.num(summary.currentRps, 1)),
    tile('Peak RPS', Fmt.num(summary.peakRps, 1)),
    tile('Avg Response', Fmt.ms(summary.avgMs)),
    tile('P95 Response', Fmt.ms(summary.p95Ms)),
    tile('P99 Response', Fmt.ms(summary.p99Ms)),
    tile('Total Requests', Fmt.num(summary.totalRequests)),
    tile('Total Errors', Fmt.num(summary.totalErrors), '', summary.totalErrors > 0),
    tile('Error %', Fmt.pct(summary.errorPercent, 2), '', summary.errorPercent > 5),
  ].join('');
}

function renderTable(services) {
  const indexById = new Map(allServices.map((svc, index) => [svc.id, index]));
  const tbody = document.querySelector('#traffic-table tbody');
  tbody.innerHTML = services.map((svc) => `
    <tr>
      <td>
        <span class="color-dot" style="background:${seriesColor(indexById.get(svc.id) || 0)};display:inline-block;margin-right:7px"></span>
        <a href="/service.html?id=${encodeURIComponent(svc.id)}">${escapeHtml(svc.name)}</a>
      </td>
      <td>${statusBadge(svc.status)}</td>
      <td class="num" data-sort="${svc.rps || 0}">${svc.rps != null ? Fmt.num(svc.rps, 1) : '—'}</td>
      <td class="num" data-sort="${svc.errorRate || 0}">${Fmt.pct(svc.errorRate)}</td>
      <td class="num" data-sort="${svc.avgMs || 0}">${Fmt.ms(svc.avgMs)}</td>
      <td class="num" data-sort="${svc.p95Ms || 0}">${Fmt.ms(svc.p95Ms)}</td>
      <td class="num" data-sort="${svc.p99Ms || 0}">${Fmt.ms(svc.p99Ms)}</td>
      <td class="num" data-sort="${svc.totalRequests || 0}">${Fmt.num(svc.totalRequests)}</td>
      <td class="num" data-sort="${svc.totalErrors || 0}">${Fmt.num(svc.totalErrors)}</td>
    </tr>`).join('');
}

/* --- load loop ------------------------------------------------------------------ */

async function load() {
  // Tiles + table always show the live now; charts follow the range picker.
  const [traffic, metrics] = await Promise.all([
    api('/api/traffic'),
    api(`/api/metrics${rangeQuery(getRange())}`),
  ]);
  clearContentLoading();
  document.getElementById('traffic').hidden = false;

  allServices = metrics.services;
  lastAggregate = metrics.aggregate || [];
  lastEvents = metrics.events || [];

  renderTiles(traffic.summary);
  renderTable(traffic.services);
  pickerBtn.textContent = pickerLabel();
  paintCharts();
}

makeSortable(document.getElementById('traffic-table'));
autoRefresh(load);
