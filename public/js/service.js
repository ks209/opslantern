'use strict';

/* Service Detail - health, JVM/GC stats, HTTP metrics, top endpoints, charts. */

renderShell('/', 'Service Detail');

const serviceId = queryParam('id');
if (!serviceId) window.location.href = '/';

let charts = null;

function buildCharts() {
  charts = {
    cpu: createLineChart(document.getElementById('chart-cpu'),
      [{ label: 'Process CPU', slot: 0 }, { label: 'System CPU', slot: 2 }],
      { yFormat: (v) => `${Number(v).toFixed(0)}%`, suggestedMax: 100 }),
    mem: createLineChart(document.getElementById('chart-mem'),
      [{ label: 'Heap used', slot: 0 }, { label: 'Non-heap used', slot: 4 }],
      { yFormat: (v) => Fmt.bytes(v) }),
    heap: createLineChart(document.getElementById('chart-heap'),
      [{ label: 'Heap % of max', slot: 1 }],
      { yFormat: (v) => `${Number(v).toFixed(0)}%`, suggestedMax: 100, fill: true }),
    threads: createLineChart(document.getElementById('chart-threads'),
      [{ label: 'Live threads', slot: 5 }],
      { yFormat: (v) => Fmt.num(v) }),
    pool: createLineChart(document.getElementById('chart-pool'),
      [{ label: 'Active', slot: 0 }, { label: 'Idle', slot: 1 }, { label: 'Pending', slot: 5 }],
      { yFormat: (v) => Fmt.num(v) }),
    rps: createLineChart(document.getElementById('chart-rps'),
      [{ label: 'Requests/s', slot: 2 }],
      { yFormat: (v) => `${Fmt.num(v, 1)}/s`, fill: true }),
  };
}

/** Service detail tiles reuse the shared component (see common.js). */
function tile(label, value, bad = false) {
  return `<div class="tile ${bad ? 'tile-bad' : ''}">
    <div class="tile-label">${label}</div>
    <div class="tile-value num">${value}</div>
  </div>`;
}

function renderTiles(d) {
  document.getElementById('tiles').innerHTML = [
    tile('CPU', Fmt.pct(d.cpuPercent), d.cpuPercent > 80),
    tile('Heap', Fmt.pct(d.heapPercent), d.heapPercent > 90),
    tile('Disk', Fmt.pct(d.diskPercent, 0), d.diskPercent > 80),
    tile('Threads', Fmt.num(d.threadCount), d.threadCount > 500),
    tile('DB pool', d.hikariActive != null
      ? `${Fmt.num(d.hikariActive)}/${d.hikariMax != null ? Fmt.num(d.hikariMax) : '?'}`
      : '—', d.hikariPending > 0),
    tile('Req rate', d.rps != null ? `${Fmt.num(d.rps, 1)}/s` : '—'),
    tile('Error rate', Fmt.pct(d.errorRate), d.errorRate > 5),
    tile('Avg resp', Fmt.ms(d.avgMs)),
  ].join('');
}

function renderHealth(d) {
  const box = document.getElementById('health-box');
  if (!d.health) {
    box.innerHTML = `<p class="table-note">No health data. ${escapeHtml(d.lastError || '')}</p>`;
    return;
  }
  const components = d.health.components || d.health.details || {};
  const rows = Object.entries(components).map(([name, comp]) => `
    <tr>
      <td>${escapeHtml(name)}</td>
      <td>${statusBadge(comp.status)}</td>
      <td class="mono" style="overflow-wrap:anywhere">${escapeHtml(comp.details ? JSON.stringify(comp.details) : '')}</td>
    </tr>`).join('');
  box.innerHTML = `
    <p style="margin-bottom:10px">Overall: ${statusBadge(d.health.status)}</p>
    ${rows ? `<div class="table-scroll"><table class="data">
      <thead><tr><th>Component</th><th>Status</th><th>Details</th></tr></thead>
      <tbody>${rows}</tbody></table></div>`
      : '<p class="table-note">No component details exposed (health.show-details may be off).</p>'}`;
}

function kv(dt, dd) {
  return `<dt>${dt}</dt><dd>${dd}</dd>`;
}

function renderJvm(d) {
  document.getElementById('jvm-box').innerHTML = [
    kv('Heap used', `${Fmt.bytes(d.heapUsed)} / ${Fmt.bytes(d.heapMax)} (${Fmt.pct(d.heapPercent)})`),
    kv('Heap committed', Fmt.bytes(d.heapCommitted)),
    kv('Non-heap used', Fmt.bytes(d.nonHeapUsed)),
    kv('Live threads', Fmt.num(d.threadCount)),
    kv('Daemon threads', Fmt.num(d.threadsDaemon)),
    kv('Peak threads', Fmt.num(d.threadPeak)),
    kv('Classes loaded', Fmt.num(d.classesLoaded)),
    kv('GC pauses', Fmt.num(d.gc && d.gc.pauseCount)),
    kv('GC total pause', d.gc && d.gc.pauseTotalSec != null ? `${d.gc.pauseTotalSec.toFixed(2)} s` : '—'),
    kv('GC max pause', d.gc && d.gc.pauseMaxSec != null ? Fmt.ms(d.gc.pauseMaxSec * 1000) : '—'),
    kv('GC overhead', Fmt.pct(d.gcOverheadPercent, 2)),
    kv('GC live data', `${Fmt.bytes(d.gcLiveDataSize)}${d.gcMaxDataSize ? ` / ${Fmt.bytes(d.gcMaxDataSize)} old gen` : ''}`),
    kv('GC allocated', Fmt.bytes(d.gc && d.gc.allocatedBytes)),
  ].join('');
}

function renderPool(d) {
  const hasPool = d.hikariActive != null || d.hikariMax != null;
  document.getElementById('pool-box').innerHTML = hasPool
    ? [
        kv('Active', Fmt.num(d.hikariActive)),
        kv('Idle', Fmt.num(d.hikariIdle)),
        kv('Pending threads', `${Fmt.num(d.hikariPending)}${d.hikariPending > 0 ? ' ⚠ waiting for a connection' : ''}`),
        kv('Pool size (min–max)', `${Fmt.num(d.hikariMin)} – ${Fmt.num(d.hikariMax)}`),
        kv('Usage', Fmt.pct(d.hikariUsagePercent, 0)),
        kv('Avg acquire time', Fmt.ms(d.hikariAcquireAvgMs)),
        kv('Connection timeouts', Fmt.num(d.hikariTimeouts)),
      ].join('')
    : '<dt>Pool</dt><dd>No HikariCP metrics exposed by this service.</dd>';
}

function renderSystem(d) {
  const disk = d.diskTotal != null
    ? `${Fmt.bytes(d.diskTotal - (d.diskFree || 0))} / ${Fmt.bytes(d.diskTotal)} used (${Fmt.pct(d.diskPercent, 1)})`
    : '—';
  document.getElementById('system-box').innerHTML = [
    kv('Disk', disk),
    kv('Disk free', Fmt.bytes(d.diskFree)),
    kv('Load average (1m)', d.loadAvg1m != null ? d.loadAvg1m.toFixed(2) : '—'),
    kv('CPU cores', Fmt.num(d.cpuCount)),
    kv('System CPU', Fmt.pct(d.systemCpuPercent)),
    kv('Open files', d.filesOpen != null ? `${Fmt.num(d.filesOpen)}${d.filesMax ? ` / ${Fmt.num(d.filesMax)}` : ''}` : '—'),
    kv('Tomcat sessions', Fmt.num(d.tomcatSessions)),
    kv('Log errors', d.logErrorsPerMin != null ? `${Fmt.num(d.logErrorsPerMin, 2)}/min` : '—'),
  ].join('');
}

function renderApp(d) {
  const profiles = (d.activeProfiles || []).map((p) => `<span class="pill">${escapeHtml(p)}</span>`).join('') || '—';
  const build = (d.info && d.info.build) || {};
  const git = (d.info && d.info.git) || {};
  const commit = git.commit ? (typeof git.commit.id === 'string' ? git.commit.id : (git.commit.id && (git.commit.id.abbrev || git.commit.id.full)) || '') : '';
  document.getElementById('app-box').innerHTML = [
    kv('Version', escapeHtml(d.version || build.version || '—')),
    kv('Artifact', escapeHtml(build.artifact || '—')),
    kv('Build time', Fmt.dateTime(build.time)),
    kv('Git branch', escapeHtml(git.branch || '—')),
    kv('Git commit', `<span class="mono">${escapeHtml(commit || '—')}</span>`),
    kv('Active profiles', profiles),
    kv('Total requests', Fmt.num(d.totalRequests)),
    kv('Total errors', Fmt.num(d.totalErrors)),
    kv('Max response', Fmt.ms(d.maxMs)),
    kv('P95 / P99', `${Fmt.ms(d.p95Ms)} / ${Fmt.ms(d.p99Ms)}`),
  ].join('');
}

function renderEndpoints(d) {
  const tbody = document.querySelector('#endpoints-table tbody');
  const rows = d.topEndpoints || [];
  tbody.innerHTML = rows.map((row) => `
    <tr>
      <td class="mono">${escapeHtml(row.uri)}</td>
      <td class="num" data-sort="${row.count || 0}">${Fmt.num(row.count)}</td>
      <td class="num" data-sort="${row.avgMs || 0}">${Fmt.ms(row.avgMs)}</td>
      <td class="num" data-sort="${row.maxMs || 0}">${Fmt.ms(row.maxMs)}</td>
    </tr>`).join('');
  document.getElementById('endpoints-note').textContent = rows.length
    ? `${rows.length} endpoints, sorted by request count.`
    : 'No per-endpoint metrics available.';
}

function renderCharts(d) {
  const history = d.history || [];
  const spanMs = history.length > 1 ? history[history.length - 1].t - history[0].t : 0;
  const labels = history.map((p) => Fmt.chartLabel(p.t, spanMs));
  // Restart/deploy markers on every chart: a heap drop or CPU spike next to
  // a dashed "deploy" line explains itself.
  for (const chart of Object.values(charts)) setChartMarkers(chart, history, d.events || [], { withService: false });
  updateChartData(charts.cpu, labels, [history.map((p) => p.cpu), history.map((p) => p.sysCpu)]);
  updateChartData(charts.mem, labels, [history.map((p) => p.heapUsed), history.map((p) => p.nonHeapUsed)]);
  updateChartData(charts.heap, labels, [history.map((p) => p.heapPercent)]);
  updateChartData(charts.threads, labels, [history.map((p) => p.threads)]);
  updateChartData(charts.pool, labels, [
    history.map((p) => p.hikariActive),
    history.map((p) => p.hikariIdle),
    history.map((p) => p.hikariPending),
  ]);
  updateChartData(charts.rps, labels, [history.map((p) => p.rps)]);
}

/* Chart time range: '' = live in-memory buffers, else persisted history. */
const getRange = renderRangePicker(
  document.getElementById('range-picker'),
  'serviceRange',
  () => load().catch((err) => showBanner(`Failed to load range: ${err.message}`))
);

async function load() {
  const d = await api(`/api/services/${encodeURIComponent(serviceId)}${rangeQuery(getRange())}`);
  clearContentLoading();
  document.getElementById('detail').hidden = false;

  document.title = `${d.name} · OpsLantern`;
  document.getElementById('svc-name').textContent = d.name;
  document.getElementById('svc-badge').innerHTML = statusBadge(d.status);
  // Deep-link straight to this service's loggers rather than the fleet list.
  document.getElementById('svc-loggers-link').href =
    `/loggers.html?service=${encodeURIComponent(d.id)}`;
  document.getElementById('svc-meta').textContent =
    `${d.group ? `group ${d.group} · ` : ''}${d.url} · uptime ${Fmt.uptime(d.uptimeSec)} · polled ${Fmt.timeAgo(d.lastPoll)}`;

  if (!charts) buildCharts();
  renderTiles(d);
  renderCharts(d);
  renderHealth(d);
  renderJvm(d);
  renderPool(d);
  renderSystem(d);
  renderApp(d);
  renderEndpoints(d);
}

/* ==========================================================================
   Thread dump (on demand - never taken automatically)
   ========================================================================== */

const dumpBtn = document.getElementById('dump-btn');
const dumpSearch = document.getElementById('dump-search');
const dumpState = document.getElementById('dump-state');
let dumpThreads = [];

/** Order: problem states first, then the rest alphabetically. */
const STATE_RANK = { BLOCKED: 0, WAITING: 1, TIMED_WAITING: 2, RUNNABLE: 3 };

function stateBadgeClass(state) {
  if (state === 'BLOCKED') return 'badge-down';
  if (state === 'RUNNABLE') return 'badge-up';
  return 'badge-unknown';
}

function threadStack(thread) {
  return (thread.stackTrace || [])
    .map((f) => `${f.className}.${f.methodName}(${f.fileName || ''}${f.lineNumber > 0 ? `:${f.lineNumber}` : ''})`)
    .join('\n');
}

function renderDump() {
  const term = dumpSearch.value.trim().toLowerCase();
  const stateFilter = dumpState.value;

  const visible = dumpThreads.filter((t) => {
    if (stateFilter && t.threadState !== stateFilter) return false;
    if (term && !t.threadName.toLowerCase().includes(term) && !threadStack(t).toLowerCase().includes(term)) return false;
    return true;
  });

  /* Summary: count per state, worst first. */
  const counts = new Map();
  for (const t of dumpThreads) counts.set(t.threadState, (counts.get(t.threadState) || 0) + 1);
  document.getElementById('dump-summary').innerHTML = [...counts.entries()]
    .sort((a, b) => (STATE_RANK[a[0]] ?? 9) - (STATE_RANK[b[0]] ?? 9))
    .map(([state, n]) => `<span class="badge ${stateBadgeClass(state)}" style="margin:0 6px 10px 0">${escapeHtml(state)} · ${n}</span>`)
    .join('');

  document.getElementById('dump-list').innerHTML = visible
    .slice()
    .sort((a, b) =>
      (STATE_RANK[a.threadState] ?? 9) - (STATE_RANK[b.threadState] ?? 9) ||
      a.threadName.localeCompare(b.threadName))
    .map((t) => `
      <details class="dump-thread ${t.threadState === 'BLOCKED' ? 'dump-blocked' : ''}">
        <summary>
          <span class="badge ${stateBadgeClass(t.threadState)}">${escapeHtml(t.threadState || '?')}</span>
          <span class="dump-name mono">${escapeHtml(t.threadName)}</span>
          ${t.daemon ? '<span class="pill">daemon</span>' : ''}
          ${t.lockName ? `<span class="dump-lock mono" title="Waiting on">🔒 ${escapeHtml(t.lockName)}${t.lockOwnerName ? ` held by ${escapeHtml(t.lockOwnerName)}` : ''}</span>` : ''}
        </summary>
        <pre class="dump-stack">${escapeHtml(threadStack(t) || '(no stack trace)')}</pre>
      </details>`)
    .join('');

  document.getElementById('dump-meta').textContent =
    `${visible.length}/${dumpThreads.length} threads`;
}

dumpBtn.addEventListener('click', async () => {
  dumpBtn.disabled = true;
  dumpBtn.textContent = 'Dumping…';
  try {
    const doc = await api(`/api/threaddump/${encodeURIComponent(serviceId)}`);
    dumpThreads = doc.threads || [];

    /* Populate the state filter from what actually came back. */
    const states = [...new Set(dumpThreads.map((t) => t.threadState).filter(Boolean))]
      .sort((a, b) => (STATE_RANK[a] ?? 9) - (STATE_RANK[b] ?? 9));
    dumpState.innerHTML = '<option value="">All states</option>' +
      states.map((s) => `<option value="${escapeHtml(s)}">${escapeHtml(s)}</option>`).join('');

    dumpSearch.style.display = '';
    dumpState.style.display = '';
    renderDump();
    toast(`Thread dump taken: ${dumpThreads.length} threads`);
  } catch (err) {
    toast(err.message, true);
  } finally {
    dumpBtn.disabled = false;
    dumpBtn.textContent = 'Take thread dump';
  }
});

dumpSearch.addEventListener('input', renderDump);
dumpState.addEventListener('change', renderDump);

initTabs('serviceTab');
makeSortable(document.getElementById('endpoints-table'));
autoRefresh(load);
