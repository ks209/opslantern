'use strict';

/* Logger Management - view/search loggers and change levels at runtime
   via POST /actuator/loggers/{name} (proxied through the backend). */

renderShell('/loggers.html', 'Logger Management');

const LEVELS = ['OFF', 'ERROR', 'WARN', 'INFO', 'DEBUG', 'TRACE'];
const MAX_ROWS = 300; // don't render thousands of rows; search narrows it down

const selectEl = document.getElementById('service-select');
const searchEl = document.getElementById('logger-search');
const configuredOnlyEl = document.getElementById('configured-only');
const tableCard = document.getElementById('loggers-card');
const tbody = document.querySelector('#loggers-table tbody');
const noteEl = document.getElementById('loggers-note');

let currentService = null;
let loggersDoc = null; // { levels, loggers: { name: { configuredLevel, effectiveLevel } } }

searchEl.addEventListener('input', renderTable);
configuredOnlyEl.addEventListener('change', renderTable);
document.getElementById('reload-btn').addEventListener('click', () => loadLoggers(true));
selectEl.addEventListener('change', () => {
  currentService = selectEl.value;
  loadLoggers(true);
});

function levelButtons(name, entry) {
  const active = entry.configuredLevel || null;
  const buttons = LEVELS.map((level) => `
    <button type="button" class="btn btn-sm level-btn ${active === level ? 'btn-primary' : ''}"
            data-logger="${escapeHtml(name)}" data-level="${level}">${level}</button>`).join('');
  const clear = active
    ? `<button type="button" class="btn btn-sm level-btn" title="Clear configured level"
               data-logger="${escapeHtml(name)}" data-level="">✕</button>`
    : '';
  return `<div style="display:flex;gap:4px;flex-wrap:wrap">${buttons}${clear}</div>`;
}

function renderTable() {
  if (!loggersDoc) return;
  const term = searchEl.value.trim().toLowerCase();
  const configuredOnly = configuredOnlyEl.checked;

  const entries = Object.entries(loggersDoc.loggers || {}).filter(([name, entry]) => {
    if (configuredOnly && !entry.configuredLevel) return false;
    if (term && !name.toLowerCase().includes(term)) return false;
    return true;
  });

  const visible = entries.slice(0, MAX_ROWS);
  tbody.innerHTML = visible.map(([name, entry]) => `
    <tr>
      <td class="mono" style="overflow-wrap:anywhere">${escapeHtml(name)}</td>
      <td><span class="pill">${escapeHtml(entry.effectiveLevel || '—')}</span>${entry.configuredLevel ? '' : ' <span style="color:var(--muted);font-size:11px">inherited</span>'}</td>
      <td>${levelButtons(name, entry)}</td>
    </tr>`).join('');

  noteEl.textContent = entries.length > MAX_ROWS
    ? `Showing ${MAX_ROWS} of ${entries.length} loggers - refine your search.`
    : `${entries.length} logger(s).`;

  tbody.querySelectorAll('.level-btn').forEach((btn) =>
    btn.addEventListener('click', () => changeLevel(btn.dataset.logger, btn.dataset.level || null, btn))
  );
}

async function changeLevel(loggerName, level, btn) {
  btn.disabled = true;
  try {
    await api(`/api/loggers/${encodeURIComponent(currentService)}`, {
      method: 'POST',
      body: { logger: loggerName, level },
    });
    toast(level ? `${loggerName} → ${level}` : `${loggerName} reset to inherited`);
    // Optimistic local update, then re-render.
    const entry = loggersDoc.loggers[loggerName];
    if (entry) {
      entry.configuredLevel = level;
      if (level) entry.effectiveLevel = level;
    }
    renderTable();
  } catch (err) {
    toast(err.message, true);
    btn.disabled = false;
  }
}

async function loadLoggers(showSpinner) {
  if (!currentService) return;
  if (showSpinner) {
    tableCard.hidden = true;
    setContentLoading();
  }
  try {
    loggersDoc = await api(`/api/loggers/${encodeURIComponent(currentService)}`);
    hideBanner();
    clearContentLoading();
    tableCard.hidden = false;
    renderTable();
  } catch (err) {
    clearContentLoading();
    tableCard.hidden = true;
    showBanner(`Could not load loggers: ${err.message}`);
  }
}

(async function init() {
  setContentLoading();
  try {
    const services = await api('/api/services');
    selectEl.innerHTML = services
      .map((svc) => `<option value="${escapeHtml(svc.id)}">${escapeHtml(svc.name)}</option>`)
      .join('');
    // ?service=<id> lets the service detail page deep-link straight here.
    const requested = queryParam('service');
    const preselected = requested && services.some((svc) => svc.id === requested) ? requested : null;
    currentService = preselected || (services.length ? services[0].id : null);
    if (currentService) selectEl.value = currentService;
    await loadLoggers(true);
  } catch (err) {
    clearContentLoading();
    showBanner(err.message);
  }
})();
