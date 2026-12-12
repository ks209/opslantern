'use strict';

/* TV / wall mode - full-screen fleet overview for an ops monitor.
   Big status tiles (problems first), a fleet summary header, and an active
   alert ticker. No sidebar, forced dark theme, auto-refreshes every 15s. */

const STATUS_RANK = { DOWN: 0, DEGRADED: 1, UNKNOWN: 2, UP: 3 };

/* --- clock ----------------------------------------------------------------- */

function tickClock() {
  document.getElementById('tv-clock').textContent =
    new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}
setInterval(tickClock, 1000);
tickClock();

/* --- fullscreen ------------------------------------------------------------ */

document.getElementById('tv-fullscreen').addEventListener('click', () => {
  if (document.fullscreenElement) document.exitFullscreen();
  else document.documentElement.requestFullscreen().catch(() => { /* denied */ });
});

/* --- render ------------------------------------------------------------------ */

function renderSummary(services, traffic) {
  const counts = { UP: 0, DEGRADED: 0, DOWN: 0, UNKNOWN: 0 };
  for (const svc of services) counts[svc.status] = (counts[svc.status] || 0) + 1;

  const chip = (label, n, cls) =>
    n > 0 || label === 'UP'
      ? `<span class="tv-chip ${cls}">${n} ${label}</span>`
      : '';

  document.getElementById('tv-summary').innerHTML = [
    chip('UP', counts.UP, 'tv-chip-up'),
    chip('DEGRADED', counts.DEGRADED, 'tv-chip-degraded'),
    chip('DOWN', counts.DOWN, 'tv-chip-down'),
    chip('UNKNOWN', counts.UNKNOWN, ''),
    `<span class="tv-chip">${Fmt.num(traffic.summary.currentRps, 0)} rps</span>`,
    `<span class="tv-chip ${traffic.summary.errorPercent > 5 ? 'tv-chip-down' : ''}">${Fmt.pct(traffic.summary.errorPercent, 2)} err</span>`,
  ].join('');
}

function stat(label, value, bad) {
  return `<div class="tv-stat ${bad ? 'tv-stat-bad' : ''}">
    <span class="tv-stat-v num">${value}</span><span class="tv-stat-k">${label}</span>
  </div>`;
}

function renderGrid(services) {
  const sorted = [...services].sort((a, b) =>
    (STATUS_RANK[a.status] ?? 2) - (STATUS_RANK[b.status] ?? 2) || a.name.localeCompare(b.name));

  document.getElementById('tv-grid').innerHTML = sorted.map((svc) => `
    <a class="tv-tile tv-${String(svc.status).toLowerCase()}"
       href="/service.html?id=${encodeURIComponent(svc.id)}">
      <div class="tv-tile-head">
        <span class="tv-tile-name">${escapeHtml(svc.name)}</span>
        ${statusBadge(svc.status)}
      </div>
      <div class="tv-stats">
        ${stat('CPU', Fmt.pct(svc.cpuPercent, 0), svc.cpuPercent > 80)}
        ${stat('Heap', Fmt.pct(svc.heapPercent, 0), svc.heapPercent > 90)}
        ${stat('RPS', svc.rps != null ? Fmt.num(svc.rps, 1) : '—')}
        ${stat('Err', Fmt.pct(svc.errorRate, 1), svc.errorRate > 5)}
      </div>
      ${svc.status !== 'UP' && svc.lastError
        ? `<div class="tv-tile-error">${escapeHtml(svc.lastError)}</div>` : ''}
    </a>`).join('');
}

function renderTicker(active) {
  const el = document.getElementById('tv-ticker');
  if (!active.length) {
    el.className = 'tv-ticker tv-ticker-ok';
    el.innerHTML = '<span>✓ All clear — no active alerts</span>';
    return;
  }
  const items = active.map((a) =>
    `<span class="tv-ticker-item sev-${escapeHtml(a.severity)}">` +
    `${a.severity === 'critical' ? '🔴' : a.severity === 'serious' ? '🟠' : '🟡'} ` +
    `${escapeHtml(a.message)} · ${Fmt.timeAgo(a.started_at)}</span>`
  ).join('<span class="tv-ticker-sep">•</span>');

  el.className = 'tv-ticker tv-ticker-alerting';
  // Duplicate the content so the marquee loops without a visible gap.
  el.innerHTML = `<div class="tv-ticker-track"><div>${items}</div><div aria-hidden="true">${items}</div></div>`;
}

/* --- load loop ----------------------------------------------------------------- */

async function load() {
  const [services, traffic, alerts] = await Promise.all([
    api('/api/services'),
    api('/api/traffic'),
    api('/api/alerts?limit=1'),
  ]);
  renderSummary(services, traffic);
  renderGrid(services);
  renderTicker(alerts.active);
}

autoRefresh(load);
