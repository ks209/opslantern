'use strict';

/* SLOs - availability and error budget per group and per service.

   Availability is time-based: the poller writes a row every time a service
   changes status, and the server clips those intervals to the window
   (src/sloMath.js). DOWN is unavailable; DEGRADED still counts as up. Request
   success is the request-weighted share of non-5xx responses from the
   persisted metric points, which only reach back METRICS_RETENTION_DAYS. */

renderShell('/slo.html', 'SLOs');

let windowKey = localStorage.getItem('sloWindow') || '30d';

/** "2h 14m" / "38m" / "45s" */
function duration(ms) {
  if (ms == null || !isFinite(ms)) return '—';
  const sec = Math.round(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h ${m % 60}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

function availabilityText(value) {
  if (value == null) return '—';
  return value >= 99.995 ? '100%' : `${value.toFixed(value >= 99 ? 3 : 2)}%`;
}

/** Availability cell, toned against the target (colour always paired with the number). */
function availabilityCell(value, target) {
  const cls = value == null ? '' : value < target - (100 - target) * 4 ? 'sev-critical' : value < target ? 'sev-warning' : '';
  return `<td class="num" data-sort="${value ?? ''}">${cls ? `<span class="${cls}">${availabilityText(value)}</span>` : availabilityText(value)}</td>`;
}

function budgetCell(budget) {
  const pct = budget ? budget.remainingPercent : null;
  if (pct == null) return '<td data-sort="">—</td>';
  const width = Math.max(0, Math.min(100, pct));
  const tone = pct <= 0 ? 'bad' : pct < 25 ? 'warn' : '';
  const label = pct <= 0 ? `overspent by ${duration(-budget.remainingMs)}` : `${Math.round(pct)}% · ${duration(budget.remainingMs)}`;
  return `
    <td data-sort="${pct}">
      <div style="display:flex;align-items:center;gap:var(--sp-2)">
        <div class="budget-bar ${tone}" style="flex:1" role="img" aria-label="${escapeHtml(label)}"><span style="width:${width}%"></span></div>
        <span style="white-space:nowrap;font-size:var(--fs-sm)">${escapeHtml(label)}</span>
      </div>
    </td>`;
}

function renderTiles(r) {
  const below = r.services.filter((s) => s.availability != null && s.availability < r.target);
  const o = r.overall;
  const budgetPct = o.budget.remainingPercent;
  document.getElementById('slo-tiles').innerHTML = [
    statTile({
      label: 'Availability',
      value: availabilityText(o.availability),
      sub: `all services, target ${r.target}%`,
      tone: o.availability == null ? undefined : o.availability >= r.target ? 'good' : 'critical',
      emphasis: o.availability != null && o.availability < r.target ? 'bad' : undefined,
    }),
    statTile({
      label: 'Error budget left',
      value: budgetPct == null ? '—' : `${Math.round(budgetPct)}%`,
      sub: budgetPct == null ? 'no data yet' : `${duration(o.budget.remainingMs)} of ${duration(o.budget.allowedMs)}`,
      tone: budgetPct == null ? undefined : budgetPct <= 0 ? 'critical' : budgetPct < 25 ? 'warning' : 'good',
      emphasis: budgetPct != null && budgetPct <= 0 ? 'bad' : undefined,
    }),
    statTile({
      label: 'Downtime',
      value: duration(o.downMs),
      sub: 'summed across services',
      tone: o.downMs ? 'warning' : undefined,
    }),
    statTile({
      label: 'Below target',
      value: below.length,
      sub: below.length ? below.slice(0, 3).map((s) => escapeHtml(s.name)).join(', ') + (below.length > 3 ? '…' : '') : 'every service on target',
      tone: below.length ? 'critical' : 'good',
      emphasis: below.length ? 'bad' : undefined,
    }),
  ].join('');
}

function renderGroups(r) {
  document.querySelector('#groups-table tbody').innerHTML = r.groups.map((g) => `
    <tr>
      <td style="font-weight:600">${escapeHtml(g.name)}</td>
      <td class="num">${g.serviceCount}</td>
      ${availabilityCell(g.availability, r.target)}
      ${budgetCell(g.availability == null ? null : g.budget)}
      <td class="num" data-sort="${g.downMs}">${g.downMs ? duration(g.downMs) : '—'}</td>
      <td class="num">${g.downtimes || '—'}</td>
      <td>${g.worst && g.worst.availability < 100
        ? `<a href="/service.html?id=${encodeURIComponent(g.worst.id)}">${escapeHtml(g.worst.name)}</a> · ${availabilityText(g.worst.availability)}`
        : '—'}</td>
    </tr>`).join('');
}

function renderServices(r) {
  const rows = [...r.services].sort((a, b) =>
    (a.availability ?? 101) - (b.availability ?? 101) || b.downMs - a.downMs || a.name.localeCompare(b.name));
  document.querySelector('#services-table tbody').innerHTML = rows.map((s) => `
    <tr>
      <td><a href="/service.html?id=${encodeURIComponent(s.id)}">${escapeHtml(s.name)}</a></td>
      <td>${escapeHtml(s.group)}</td>
      ${availabilityCell(s.availability, r.target)}
      ${budgetCell(s.availability == null ? null : s.budget)}
      <td class="num" data-sort="${s.downMs}">${s.downMs ? duration(s.downMs) : '—'}</td>
      <td class="num">${s.downtimes || '—'}</td>
      <td class="num" data-sort="${s.successRate ?? ''}">${s.successRate == null ? '—' : `${s.successRate.toFixed(s.successRate >= 99 ? 3 : 2)}%`}</td>
    </tr>`).join('');
}

function renderMeta(r) {
  const notes = [];
  if (!r.measuredSince) {
    notes.push('No status changes recorded yet - availability builds up from now on.');
  } else if (r.measuredSince > r.from) {
    notes.push(`Measured since ${Fmt.dateTime(r.measuredSince)}, so this window is not full yet; time before that is left out, not assumed up.`);
  }
  if (r.successRateWindowLimited) {
    notes.push(`Request success only covers the last ${r.metricsRetentionDays} day(s) (METRICS_RETENTION_DAYS).`);
  }
  notes.push('DOWN counts against availability; DEGRADED does not. Periods when the dashboard itself was stopped count as the last known status.');
  document.getElementById('slo-note').textContent = notes.join(' ');
  document.getElementById('slo-meta').textContent = `Target ${r.target}% (SLO_TARGET) · computed ${Fmt.timeAgo(r.generatedAt)}`;
}

function paintPicker() {
  document.querySelectorAll('#window-picker [data-window]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.window === windowKey);
    btn.setAttribute('aria-pressed', String(btn.dataset.window === windowKey));
  });
}

document.querySelectorAll('#window-picker [data-window]').forEach((btn) => {
  btn.addEventListener('click', () => {
    windowKey = btn.dataset.window;
    try { localStorage.setItem('sloWindow', windowKey); } catch { /* private mode */ }
    paintPicker();
    load().catch((err) => showBanner(`Failed to load SLOs: ${err.message}`));
  });
});

async function load() {
  const r = await api(`/api/slo?window=${encodeURIComponent(windowKey)}`);
  clearContentLoading();
  document.getElementById('slo').hidden = false;
  renderTiles(r);
  renderGroups(r);
  renderServices(r);
  renderMeta(r);
}

paintPicker();
makeSortable(document.getElementById('groups-table'));
makeSortable(document.getElementById('services-table'));
autoRefresh(load, 60000);
