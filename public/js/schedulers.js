'use strict';

/* Scheduler Monitoring - Spring @Scheduled tasks per service, from
   /actuator/scheduledtasks. Last/next execution fields require
   Spring Boot 3.3+; older services show a dash. */

renderShell('/schedulers.html', 'Scheduler Monitoring');

const container = document.getElementById('schedulers');

function taskStatusBadge(task) {
  if (!task.lastStatus) return '<span class="badge badge-unknown">NO RUNS</span>';
  return task.lastStatus === 'SUCCESS'
    ? '<span class="badge badge-success">SUCCESS</span>'
    : '<span class="badge badge-error">ERROR</span>';
}

function renderService(svc) {
  const head = `
    <div class="detail-header" style="margin-bottom:10px">
      <h2 style="font-size:15px">${escapeHtml(svc.name)}</h2>
      ${statusBadge(svc.status)}
    </div>`;

  if (svc.error) {
    return `<section class="section">${head}
      <div class="empty">${escapeHtml(svc.error)}</div></section>`;
  }
  if (!svc.tasks.length) {
    return `<section class="section">${head}
      <div class="empty">No scheduled tasks registered.</div></section>`;
  }

  const rows = svc.tasks.map((task) => `
    <tr>
      <td class="mono" style="overflow-wrap:anywhere">${escapeHtml(task.name)}</td>
      <td>${escapeHtml(task.type)}</td>
      <td class="mono">${escapeHtml(task.schedule)}</td>
      <td data-sort="${task.lastRun || ''}">${Fmt.dateTime(task.lastRun)}</td>
      <td data-sort="${task.nextRun || ''}">${Fmt.dateTime(task.nextRun)}</td>
      <td>${taskStatusBadge(task)}${task.lastException
        ? `<div class="table-note" style="padding:2px 0 0">${escapeHtml(task.lastException)}</div>` : ''}</td>
    </tr>`).join('');

  return `<section class="section">${head}
    <div class="table-card">
      <div class="table-scroll">
        <table class="data schedulers-table">
          <thead>
            <tr><th>Scheduler</th><th>Type</th><th>Schedule</th><th>Last Run</th><th>Next Run</th><th>Status</th></tr>
          </thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
    </div>
  </section>`;
}

async function load() {
  const services = await api('/api/schedulers');
  clearContentLoading();
  container.innerHTML = services.map(renderService).join('');
  container.querySelectorAll('table.schedulers-table').forEach(makeSortable);
}

autoRefresh(load);
