'use strict';

/* API Leaderboard - busiest HTTP endpoints across the whole fleet, ranked by
   total request count. Data is aggregated server-side from every service's
   http.server.requests uri tags and cached for 60s, so this page refreshes
   on that cadence. Req/min is the rate between the last two scans. */

renderShell('/leaderboard.html', 'API Leaderboard');

let rows = [];
let searchTerm = '';

document.getElementById('search').addEventListener('input', (event) => {
  searchTerm = event.target.value.trim().toLowerCase();
  render();
});

function render() {
  const visible = rows.filter((row) =>
    !searchTerm ||
    row.uri.toLowerCase().includes(searchTerm) ||
    row.serviceName.toLowerCase().includes(searchTerm)
  );

  const tbody = document.querySelector('#leaderboard-table tbody');
  tbody.innerHTML = visible.map((row, index) => `
    <tr>
      <td class="num" data-sort="${index + 1}">${index + 1}</td>
      <td class="mono" style="overflow-wrap:anywhere">${escapeHtml(row.uri)}</td>
      <td><a href="/service.html?id=${encodeURIComponent(row.serviceId)}">${escapeHtml(row.serviceName)}</a></td>
      <td class="num" data-sort="${row.count || 0}">${Fmt.num(row.count)}</td>
      <td class="num" data-sort="${row.reqPerMin || 0}">${row.reqPerMin != null ? Fmt.num(row.reqPerMin, 1) : '—'}</td>
      <td class="num" data-sort="${row.avgMs || 0}">${Fmt.ms(row.avgMs)}</td>
      <td class="num" data-sort="${row.maxMs || 0}">${Fmt.ms(row.maxMs)}</td>
    </tr>`).join('');

  document.getElementById('leaderboard-note').textContent =
    `${visible.length} of ${rows.length} endpoints · counts are since each service last restarted · ` +
    `req/min appears after two scans (~1 min).`;
}

async function load() {
  const data = await api('/api/leaderboard');
  clearContentLoading();
  document.getElementById('leaderboard-card').hidden = false;
  rows = data.rows || [];
  document.getElementById('generated-at').textContent =
    data.generatedAt ? `Scanned ${Fmt.timeAgo(data.generatedAt)}` : '';
  render();
}

makeSortable(document.getElementById('leaderboard-table'));
autoRefresh(load, 60000); // backend cache is 60s - refresh on the same cadence
