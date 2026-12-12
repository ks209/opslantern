'use strict';

/* Endpoint Probes - synthetic checks of real URLs through DNS, the load
   balancer and TLS, with a per-phase timing breakdown. Probes are defined in
   probes.json server-side; alerting uses the probeOk / probeMs / probeTtfbMs
   rules on the Alerts page. */

renderShell('/probes.html', 'Endpoint Probes');

const runBtn = document.getElementById('probe-run-btn');

function probeState(row) {
  if (!row.result) return { label: 'NOT RUN', cls: 'badge-unknown' };
  if (row.result.ok) return { label: 'PASSING', cls: 'badge-up' };
  // A failure below the alert threshold is real but not yet alerting.
  return row.consecutiveFailures > 1
    ? { label: 'FAILING', cls: 'badge-down' }
    : { label: 'FAILED ONCE', cls: 'badge-degraded' };
}

function msCell(value, slowMs = Infinity) {
  if (value == null) return '<td data-sort="">—</td>';
  const cls = value >= slowMs ? 'sev-warning' : '';
  return `<td data-sort="${value}"><span class="num ${cls}">${Fmt.ms(value)}</span></td>`;
}

/** Recent results oldest -> newest, newest on the right. */
function ticks(row) {
  if (!row.history.length) return '<span class="tick-empty">no runs yet</span>';
  const bars = row.history.slice(-30).map((point) => {
    const when = Fmt.clock(point.t);
    const title = point.ok ? `${when}: ok in ${Math.round(point.totalMs)} ms` : `${when}: failed`;
    return `<span class="tick ${point.ok ? '' : 'bad'}" title="${escapeHtml(title)}"></span>`;
  }).join('');
  return `<div class="ticks" title="${row.recentOk}/${row.recentTotal} recent runs passed">${bars}</div>`;
}

/** Thin wrapper over the shared tile so this page reads the same as the rest. */
function tile(label, value, bad = false) {
  return statTile({ label, value, tone: bad ? 'critical' : undefined, emphasis: bad ? 'bad' : undefined });
}

function render(data) {
  clearContentLoading();
  document.getElementById('probes').hidden = false;

  const rows = data.probes;
  const ran = rows.filter((r) => r.result);
  const passing = ran.filter((r) => r.result.ok);
  const failing = ran.filter((r) => !r.result.ok);
  const latencies = passing.map((r) => r.result.totalMs).sort((a, b) => a - b);
  const median = latencies.length ? latencies[Math.floor(latencies.length / 2)] : null;
  const slowest = latencies.length ? latencies[latencies.length - 1] : null;

  setShellStatus({ probes: failing.length });

  document.getElementById('probe-tiles').innerHTML = [
    tile('Probes', rows.length),
    tile('Passing', passing.length),
    tile('Failing', failing.length, failing.length > 0),
    tile('Median Time', median == null ? '—' : Fmt.ms(median)),
    tile('Slowest', slowest == null ? '—' : Fmt.ms(slowest)),
  ].join('');

  const meta = [];
  if (data.running) meta.push('Run in progress…');
  meta.push(data.lastRunAt ? `Last run ${Fmt.timeAgo(data.lastRunAt)}` : 'First run pending');
  meta.push(`every ${Math.round(data.intervalMs / 1000)}s`);
  meta.push(`alerts after ${data.failuresToAlert} consecutive failures`);
  document.getElementById('probe-meta').textContent = meta.join(' · ');

  const empty = document.getElementById('probe-empty');
  empty.hidden = rows.length > 0;
  if (!rows.length) {
    empty.innerHTML = 'No probes yet. <a href="/endpoints.html">Add one on the Endpoints page</a>.';
  }

  const tbody = document.querySelector('#probe-table tbody');
  tbody.innerHTML = rows.map((row) => {
    const state = probeState(row);
    const result = row.result;
    const reason = result ? (result.error || result.reason) : null;
    const name = row.service
      ? `<a href="/service.html?id=${encodeURIComponent(row.service)}">${escapeHtml(row.name)}</a>`
      : escapeHtml(row.name);
    return `
      <tr>
        <td>
          ${name}
          <div class="table-note mono" style="padding:2px 0 0;overflow-wrap:anywhere">${escapeHtml(row.method)} ${escapeHtml(row.url)}</div>
        </td>
        <td>
          <span class="badge ${state.cls}">${state.label}</span>
          ${reason ? `<div class="table-note" style="padding:2px 0 0;overflow-wrap:anywhere">${escapeHtml(reason)}</div>` : ''}
        </td>
        <td data-sort="${result && result.status ? result.status : ''}">${result && result.status ? result.status : '—'}</td>
        ${msCell(result ? result.dnsMs : null)}
        ${msCell(result ? result.tcpMs : null)}
        ${msCell(result ? result.tlsMs : null)}
        ${msCell(result ? result.waitMs : null, 1000)}
        ${msCell(result ? result.totalMs : null, 3000)}
        <td data-sort="${row.recentTotal ? row.recentOk / row.recentTotal : ''}">${ticks(row)}</td>
        <td data-sort="${result ? result.checkedAt : ''}">${result ? Fmt.timeAgo(result.checkedAt) : '—'}</td>
      </tr>`;
  }).join('');

  document.getElementById('probe-note').textContent =
    'Timings: DNS lookup, TCP connect, TLS handshake, then server wait (time to first byte). ' +
    'Total includes the response body. Thresholds are the probe rules on the Alerts page.';
}

async function load() {
  render(await api('/api/probes'));
}

runBtn.addEventListener('click', async () => {
  runBtn.disabled = true;
  runBtn.textContent = 'Running…';
  try {
    render(await api('/api/probes/run', { method: 'POST' }));
    toast('Probes run');
  } catch (err) {
    toast(err.message, true);
  } finally {
    runBtn.disabled = false;
    runBtn.textContent = 'Run now';
  }
});

makeSortable(document.getElementById('probe-table'));
autoRefresh(load);
