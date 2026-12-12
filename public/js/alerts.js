'use strict';

/* Alerts - active alerts, recently resolved, history (SQLite-backed), and an
   inline editor for alert rules. The alert lists auto-refresh every 15s; the
   rules editor is only re-rendered after explicit user actions so in-progress
   edits are never clobbered by a refresh. */

renderShell('/alerts.html', 'Alerts');

/* ==========================================================================
   Alert lists (auto-refreshing)

   Rows are rendered with keyedRender(), so the 15s refresh only replaces
   alerts whose content changed - acknowledging one no longer rebuilds the
   whole list under the pointer.
   ========================================================================== */

let lastData = null;
let severityFilter = 'all';

const SEVERITIES_ORDER = ['critical', 'serious', 'warning'];

function severityLabel(severity) {
  const cls = { critical: 'sev-critical', serious: 'sev-serious', warning: 'sev-warning' }[severity] || '';
  return `<span class="${cls}">${escapeHtml(String(severity || '').toUpperCase())}</span>`;
}

function duration(startIso, endIso) {
  if (!startIso) return '—';
  const end = endIso ? new Date(endIso).getTime() : Date.now();
  const sec = (end - new Date(startIso).getTime()) / 1000;
  return sec >= 0 ? Fmt.uptime(sec) : '—';
}

/**
 * Where to send someone who clicks the target of an alert.
 * Service alerts carry a plain service id; the synthetic ones are prefixed
 * ("ssl:host", "probe:slug", "domain:name", "health:service:component"), so
 * they point at the page that owns them instead of a service that may not
 * exist.
 */
function targetLink(alert) {
  const id = String(alert.service_id || '');
  const name = escapeHtml(alert.service_name || id);
  if (id.startsWith('health:')) {
    const serviceId = id.split(':')[1];
    return `<a href="/service.html?id=${encodeURIComponent(serviceId)}">${name}</a>`;
  }
  if (id.startsWith('ssl:') || id.startsWith('domain:')) return `<a href="/ssl.html">${name}</a>`;
  if (id.startsWith('probe:')) return `<a href="/probes.html">${name}</a>`;
  if (id.includes(':')) return name;
  return `<a href="/service.html?id=${encodeURIComponent(id)}">${name}</a>`;
}

/** "93.2 / threshold 90" when the rule carried numbers. */
function thresholdText(alert) {
  if (alert.value == null && alert.threshold == null) return '';
  const value = alert.value != null ? Fmt.num(alert.value, 2) : '—';
  const threshold = alert.threshold != null ? Fmt.num(alert.threshold, 2) : '—';
  return `value ${value} · threshold ${threshold}`;
}

function alertRow(alert, resolved) {
  const flags = [
    alert.muted ? '<span class="pill" title="Chat notifications are muted for this alert">muted</span>' : '',
    alert.acked_by
      ? `<span class="pill" title="Acknowledged ${escapeHtml(Fmt.dateTime(alert.acked_at))}">acked · ${escapeHtml(alert.acked_by)}</span>`
      : '',
  ].join('');
  const meta = [
    thresholdText(alert),
    `rule ${escapeHtml(alert.rule_id)}`,
    `started ${escapeHtml(Fmt.dateTime(alert.started_at))}`,
  ].filter(Boolean);

  return `
    <div class="alert-row ${escapeHtml(alert.severity)}${alert.acked_by ? ' acked' : ''}">
      <div class="alert-body">
        <div class="alert-title">
          ${severityLabel(alert.severity)}
          <span>${escapeHtml(alert.rule_name)}</span>
          <span class="text-muted">·</span>
          ${targetLink(alert)}
          ${flags}
        </div>
        <div class="alert-msg">${escapeHtml(alert.message)}</div>
        <div class="alert-meta">${meta.map((m) => `<span>${m}</span>`).join('')}</div>
      </div>
      <div class="alert-time">
        <span title="${escapeHtml(Fmt.dateTime(resolved ? alert.resolved_at : alert.started_at))}">
          ${resolved
            ? `resolved ${Fmt.timeAgo(alert.resolved_at)} · lasted ${duration(alert.started_at, alert.resolved_at)}`
            : `firing for ${duration(alert.started_at, null)}`}
        </span>
        ${!resolved && !alert.acked_by
          ? `<button class="btn btn-sm ack-btn" type="button" data-id="${alert.id}">Acknowledge</button>`
          : ''}
      </div>
    </div>`;
}

function renderTiles(data) {
  const bySeverity = data.active.reduce((acc, a) => {
    acc[a.severity] = (acc[a.severity] || 0) + 1;
    return acc;
  }, {});
  const acked = data.active.filter((a) => a.acked_by).length;
  const muted = data.active.filter((a) => a.muted).length;
  const dayAgo = Date.now() - 86400000;
  const resolvedToday = data.history.filter(
    (a) => a.status === 'RESOLVED' && a.resolved_at && new Date(a.resolved_at).getTime() >= dayAgo
  ).length;

  document.getElementById('alert-tiles').innerHTML = [
    statTile({
      label: 'Active',
      value: data.active.length,
      tone: data.active.length ? 'critical' : 'good',
      emphasis: data.active.length ? 'bad' : 'good',
      sub: data.active.length ? `${acked} acknowledged` : 'all clear',
    }),
    statTile({ label: 'Critical', value: bySeverity.critical || 0, tone: bySeverity.critical ? 'critical' : undefined, sub: 'needs attention now' }),
    statTile({ label: 'Serious', value: bySeverity.serious || 0, tone: bySeverity.serious ? 'warning' : undefined, sub: 'degraded behaviour' }),
    statTile({ label: 'Warning', value: bySeverity.warning || 0, tone: bySeverity.warning ? 'warning' : undefined, sub: 'worth watching' }),
    statTile({ label: 'Muted', value: muted, sub: muted ? 'not reaching Chat' : 'all notifying' }),
    statTile({ label: 'Resolved 24h', value: resolvedToday, tone: 'info', sub: 'closed automatically' }),
  ].join('');

  setShellStatus({ alerts: data.active.length });
}

function renderSeverityChips(data) {
  const counts = data.active.reduce((acc, a) => {
    acc[a.severity] = (acc[a.severity] || 0) + 1;
    return acc;
  }, {});
  const options = [['all', 'All', data.active.length], ...SEVERITIES_ORDER.map((s) => [s, s[0].toUpperCase() + s.slice(1), counts[s] || 0])];
  const el = document.getElementById('severity-chips');
  el.innerHTML = options.map(([value, label, count]) => `
    <button type="button" class="chip ${severityFilter === value ? 'active' : ''}" data-severity="${value}"
            aria-pressed="${severityFilter === value}">${label} <span class="chip-count">${count}</span></button>`).join(' ');
  el.querySelectorAll('.chip').forEach((chip) =>
    chip.addEventListener('click', () => {
      severityFilter = chip.dataset.severity;
      renderLists(lastData);
    })
  );
}

function renderLists(data) {
  if (!data) return;
  const active = severityFilter === 'all'
    ? data.active
    : data.active.filter((a) => a.severity === severityFilter);

  document.getElementById('active-count').textContent = String(data.active.length);
  renderSeverityChips(data);

  const activeEl = document.getElementById('active-list');
  if (!active.length) {
    activeEl.innerHTML = data.active.length
      ? emptyState('Nothing at this severity', 'Other severities still have active alerts.')
      : emptyState('No active alerts', 'Every rule is currently within its threshold.');
  } else {
    keyedRender(activeEl, active, (a) => a.id, (a) => alertRow(a, false));
  }

  const resolvedEl = document.getElementById('resolved-list');
  const resolved = data.resolved.slice(0, 10);
  if (!resolved.length) resolvedEl.innerHTML = emptyState('Nothing resolved recently', '');
  else keyedRender(resolvedEl, resolved, (a) => a.id, (a) => alertRow(a, true));

  const tbody = document.querySelector('#history-table tbody');
  keyedRender(tbody, data.history, (a) => a.id, (alert) => `
    <tr>
      <td>${severityLabel(alert.severity)}</td>
      <td>${escapeHtml(alert.rule_name)}</td>
      <td>${targetLink(alert)}</td>
      <td class="wrap-any">${escapeHtml(alert.message)}</td>
      <td data-sort="${alert.started_at || ''}">${Fmt.dateTime(alert.started_at)}</td>
      <td data-sort="${alert.resolved_at || ''}">${alert.status === 'ACTIVE'
        ? '<span class="badge badge-down">ACTIVE</span>' : Fmt.dateTime(alert.resolved_at)}</td>
      <td>${duration(alert.started_at, alert.resolved_at)}</td>
    </tr>`);
  document.getElementById('history-note').textContent =
    `${data.history.length} alert(s) in history, newest first (stored in SQLite).`;
}

/* One delegated handler: rows are re-rendered, listeners are not re-bound. */
document.getElementById('active-list').addEventListener('click', async (event) => {
  const btn = event.target.closest('.ack-btn');
  if (!btn) return;
  btn.disabled = true;
  try {
    await api(`/api/alerts/${encodeURIComponent(btn.dataset.id)}/ack`, { method: 'POST' });
    toast(`Alert #${btn.dataset.id} acknowledged`);
    await Promise.all([load(), loadActivity()]);
  } catch (err) {
    toast(err.message, true);
    btn.disabled = false;
  }
});

async function load() {
  const data = await api('/api/alerts');
  lastData = data;
  clearContentLoading();
  document.getElementById('alerts').hidden = false;
  renderTiles(data);
  renderLists(data);
}

/* ==========================================================================
   Mute windows, pending logger reverts and the audit trail

   A mute stops Chat notifications only - alerts still open, resolve and show
   here, so the history stays honest. Mutes and logger changes can also come
   from Google Chat, which is why both are listed with who did it.
   ========================================================================== */

async function loadMutes() {
  const data = await api('/api/mutes');

  document.getElementById('mute-count').textContent = String(data.mutes.filter((m) => m.started).length);
  document.getElementById('mute-list').innerHTML = data.mutes.length
    ? data.mutes.map((m) => `
      <div class="alert-row ${m.started ? 'warning' : 'info'}">
        <div class="alert-body">
          <div class="alert-title">${m.started ? '🔇' : '🗓'} ${escapeHtml(m.scope === '*' ? 'All services' : m.scope)}
            ${m.started ? '' : '<span class="pill">scheduled</span>'}</div>
          <div class="alert-msg">${escapeHtml(m.covers || '')} · by ${escapeHtml(m.created_by)}${m.reason ? ` — ${escapeHtml(m.reason)}` : ''}</div>
        </div>
        <div class="alert-time">
          ${m.started ? `until ${Fmt.dateTime(m.until)}` : `${Fmt.dateTime(m.starts_at)} → ${Fmt.dateTime(m.until)}`}
          <div><button class="btn btn-sm unmute-btn" type="button" data-id="${m.id}">${m.started ? 'Unmute' : 'Cancel'}</button></div>
        </div>
      </div>`).join('')
    : '<div class="empty">No mute windows. Every alert reaches Google Chat.</div>';

  document.getElementById('revert-list').innerHTML = data.pendingLoggerReverts.length
    ? `<div class="table-card" style="margin-top:12px"><div class="table-note">
        ${data.pendingLoggerReverts.map((p) => `
          <div>⚠️ <span class="mono">${escapeHtml(p.serviceId)}/${escapeHtml(p.loggerName)}</span>
          is ${escapeHtml(p.level)} (set by ${escapeHtml(p.actor)} via ${escapeHtml(p.source)}) —
          reverts to ${escapeHtml(p.revertTo || 'inherited')} at ${Fmt.dateTime(p.revertAt)}</div>`).join('')}
       </div></div>`
    : '';

  document.querySelectorAll('.unmute-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      try {
        await api(`/api/mutes/${encodeURIComponent(btn.dataset.id)}`, { method: 'DELETE' });
        toast('Unmuted');
        await Promise.all([loadMutes(), load(), loadActivity()]);
      } catch (err) {
        toast(err.message, true);
        btn.disabled = false;
      }
    });
  });
}

async function loadActivity() {
  const rows = await api('/api/audit?limit=50');
  document.querySelector('#audit-table tbody').innerHTML = rows.length
    ? rows.map((row) => `
      <tr>
        <td data-sort="${row.at}">${Fmt.dateTime(row.at)}</td>
        <td>${escapeHtml(row.actor)}</td>
        <td><span class="pill">${escapeHtml(row.source)}</span></td>
        <td class="mono">${escapeHtml(row.action)}</td>
        <td class="mono">${escapeHtml(row.target || '—')}</td>
        <td style="overflow-wrap:anywhere">${escapeHtml(row.detail || '—')}</td>
      </tr>`).join('')
    : '<tr><td colspan="6" class="table-note">Nothing recorded yet.</td></tr>';
}

/* ---------- New mute: coverage preview, optional schedule ------------------- */

const muteScopeEl = document.getElementById('mute-scope');
const mutePreviewEl = document.getElementById('mute-preview');
const muteStartEl = document.getElementById('mute-start');
const muteStartAtEl = document.getElementById('mute-start-at');
let previewTimer = null;
let previewSeq = 0;

function describeCoverage(p) {
  if (p.kind === 'unknown') return `"${p.scope}" matches no service or group right now.`;
  const who = p.kind === 'all'
    ? `every service (${p.services.length})`
    : p.services.length
      ? p.services.slice(0, 6).map((s) => s.name).join(', ') + (p.services.length > 6 ? ` +${p.services.length - 6} more` : '')
      : p.label;
  return `Covers ${who} · ${p.alerts.length} alert(s) active now`;
}

async function fetchPreview(scope) {
  return api(`/api/mutes/preview?scope=${encodeURIComponent(scope)}`);
}

muteScopeEl.addEventListener('input', () => {
  clearTimeout(previewTimer);
  const scope = muteScopeEl.value.trim();
  if (!scope) {
    mutePreviewEl.textContent = '';
    return;
  }
  previewTimer = setTimeout(async () => {
    const seq = ++previewSeq;
    try {
      const p = await fetchPreview(scope);
      if (seq !== previewSeq) return; // a newer keystroke won
      mutePreviewEl.textContent = describeCoverage(p);
      mutePreviewEl.classList.toggle('warn', p.kind === 'unknown');
    } catch {
      /* preview is advisory only */
    }
  }, 250);
});

muteStartEl.addEventListener('change', () => {
  const later = muteStartEl.value === 'later';
  muteStartAtEl.hidden = !later;
  if (later && !muteStartAtEl.value) {
    // Default to the next whole hour, in the browser's local time.
    const d = new Date(Date.now() + 3600e3);
    d.setMinutes(0, 0, 0);
    const pad = (n) => String(n).padStart(2, '0');
    muteStartAtEl.value = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:00`;
  }
});

/** Autocomplete: groups first (they are the new thing), then services. */
async function loadScopeOptions() {
  try {
    const groups = await api('/api/groups');
    const options = ['*', ...groups.map((g) => `group:${g.id}`), ...groups.flatMap((g) => g.serviceIds)];
    document.getElementById('mute-scope-options').innerHTML =
      options.map((o) => `<option value="${escapeHtml(o)}"></option>`).join('');
  } catch {
    /* autocomplete is optional */
  }
}

document.getElementById('mute-add-btn').addEventListener('click', async () => {
  const btn = document.getElementById('mute-add-btn');
  const scope = muteScopeEl.value.trim();
  if (!scope) return toast('Enter a service, group:name, an alert id, or * for all services', true);
  const minutes = Number(document.getElementById('mute-duration').value);
  let startsAt;
  if (muteStartEl.value === 'later') {
    const start = new Date(muteStartAtEl.value);
    if (!muteStartAtEl.value || Number.isNaN(start.getTime())) return toast('Pick when the maintenance window starts', true);
    startsAt = start.toISOString();
  }

  btn.disabled = true;
  try {
    const preview = await fetchPreview(scope);
    const when = startsAt
      ? `from ${Fmt.dateTime(startsAt)} for ${minutes} minutes`
      : `for ${minutes} minutes, starting now`;
    const ok = await confirmDialog({
      title: startsAt ? 'Schedule maintenance window?' : 'Mute notifications?',
      body: `${describeCoverage(preview)}. Chat notifications for these stop ${when}; alerts still open and show here.`,
      confirmLabel: startsAt ? 'Schedule' : 'Mute',
      danger: preview.kind === 'all',
    });
    if (!ok) return;
    await api('/api/mutes', {
      method: 'POST',
      body: {
        scope,
        minutes,
        startsAt,
        reason: document.getElementById('mute-reason').value.trim() || undefined,
      },
    });
    muteScopeEl.value = '';
    mutePreviewEl.textContent = '';
    document.getElementById('mute-reason').value = '';
    toast(startsAt ? `Scheduled mute of ${preview.scope}` : `Muted ${preview.scope}`);
    await Promise.all([loadMutes(), load(), loadActivity()]);
  } catch (err) {
    toast(err.message, true);
  } finally {
    btn.disabled = false;
  }
});

loadScopeOptions();

/* ==========================================================================
   Rule editor (renders only on demand, never on the refresh timer)
   ========================================================================== */

const METRIC_OPTIONS = [
  { value: 'status', label: 'Status (UP/DOWN)' },
  { value: 'cpuPercent', label: 'CPU %' },
  { value: 'systemCpuPercent', label: 'System CPU %' },
  { value: 'heapPercent', label: 'Heap %' },
  { value: 'diskPercent', label: 'Disk %' },
  { value: 'errorRate', label: 'Error rate %' },
  { value: 'rps', label: 'Requests/sec' },
  { value: 'avgMs', label: 'Avg response (ms)' },
  { value: 'threadCount', label: 'Thread count' },
  { value: 'hikariActive', label: 'DB pool active' },
  { value: 'hikariPending', label: 'DB pool pending' },
  { value: 'hikariUsagePercent', label: 'DB pool usage %' },
  { value: 'gcOverheadPercent', label: 'GC overhead %' },
  { value: 'loadAvg1m', label: 'Load average (1m)' },
  { value: 'logErrorsPerMin', label: 'Log errors/min' },
  { value: 'tomcatSessions', label: 'Tomcat sessions' },
  { value: 'nonHeapUsed', label: 'Non-heap bytes' },
  { value: 'uptimeSec', label: 'Uptime (sec)' },
  { value: 'sslDaysLeft', label: 'SSL cert days left (per host)' },
  { value: 'sslTrusted', label: 'SSL cert trusted (1 yes / 0 no, per host)' },
  { value: 'probeOk', label: 'Probe passing (1 yes / 0 no, per probe)' },
  { value: 'probeMs', label: 'Probe total time (ms, per probe)' },
  { value: 'probeTtfbMs', label: 'Probe time to first byte (ms, per probe)' },
  { value: 'domainDaysLeft', label: 'Domain registration days left (per domain)' },
  { value: 'componentUp', label: 'Dependency up (1 yes / 0 no, per health component)' },
];
const OPERATORS = ['>', '>=', '<', '<=', '==', '!='];
const SEVERITIES = ['critical', 'serious', 'warning'];
const STATUS_VALUES = ['DOWN', 'DEGRADED', 'UP', 'UNKNOWN'];

const rulesBody = document.querySelector('#rules-table tbody');

function selectHtml(cls, options, selected) {
  return `<select class="select ${cls}">
    ${options.map((opt) => {
      const value = opt.value !== undefined ? opt.value : opt;
      const label = opt.label !== undefined ? opt.label : opt;
      return `<option value="${escapeHtml(value)}" ${String(value) === String(selected) ? 'selected' : ''}>${escapeHtml(label)}</option>`;
    }).join('')}
  </select>`;
}

/** Value cell: free number input, or a status dropdown for the status metric. */
function valueCellHtml(metric, value) {
  if (metric === 'status') return selectHtml('rule-value', STATUS_VALUES, value || 'DOWN');
  return `<input class="input rule-value" type="number" step="any" value="${value != null ? escapeHtml(String(value)) : ''}">`;
}

function ruleRowHtml(rule, isNew) {
  return `
    <tr data-id="${escapeHtml(rule.id || '')}" class="${isNew ? 'rule-new' : ''}">
      <td><input type="checkbox" class="rule-enabled" ${rule.enabled !== false ? 'checked' : ''} title="Enabled"></td>
      <td><input class="input rule-name" type="text" value="${escapeHtml(rule.name || '')}" placeholder="Rule name"></td>
      <td>${selectHtml('rule-metric', METRIC_OPTIONS, rule.metric || 'cpuPercent')}</td>
      <td>${selectHtml('rule-operator', OPERATORS, rule.operator || '>')}</td>
      <td class="rule-value-cell">${valueCellHtml(rule.metric, rule.value)}</td>
      <td>${selectHtml('rule-severity', SEVERITIES, rule.severity || 'warning')}</td>
      <td class="rule-actions">
        <button class="btn btn-sm btn-primary rule-save" type="button">${isNew ? 'Add' : 'Save'}</button>
        ${isNew
          ? '<button class="btn btn-sm rule-cancel" type="button">✕</button>'
          : '<button class="btn btn-sm rule-delete" type="button" title="Delete rule">Delete</button>'}
      </td>
    </tr>`;
}

function readRow(tr) {
  return {
    enabled: tr.querySelector('.rule-enabled').checked,
    name: tr.querySelector('.rule-name').value,
    metric: tr.querySelector('.rule-metric').value,
    operator: tr.querySelector('.rule-operator').value,
    value: tr.querySelector('.rule-value').value,
    severity: tr.querySelector('.rule-severity').value,
  };
}

function wireRow(tr, isNew) {
  // Swap the value editor when the metric flips to/from "status".
  tr.querySelector('.rule-metric').addEventListener('change', () => {
    const metric = tr.querySelector('.rule-metric').value;
    tr.querySelector('.rule-value-cell').innerHTML =
      valueCellHtml(metric, metric === 'status' ? 'DOWN' : '');
  });

  tr.querySelector('.rule-save').addEventListener('click', async () => {
    const btn = tr.querySelector('.rule-save');
    btn.disabled = true;
    try {
      const payload = readRow(tr);
      if (isNew) {
        await api('/api/alert-rules', { method: 'POST', body: payload });
        toast(`Rule "${payload.name}" added`);
      } else {
        await api(`/api/alert-rules/${encodeURIComponent(tr.dataset.id)}`, { method: 'PUT', body: payload });
        toast(`Rule "${payload.name}" saved`);
      }
      await loadRules();
      await load(); // active alerts may have been resolved by a disable
    } catch (err) {
      toast(err.message, true);
      btn.disabled = false;
    }
  });

  if (isNew) {
    tr.querySelector('.rule-cancel').addEventListener('click', () => tr.remove());
  } else {
    tr.querySelector('.rule-delete').addEventListener('click', async () => {
      const name = tr.querySelector('.rule-name').value;
      const ok = await confirmDialog({
        title: 'Delete alert rule',
        body: `"${name}" will stop evaluating and its active alerts will be resolved. This cannot be undone.`,
        confirmLabel: 'Delete rule',
        danger: true,
      });
      if (!ok) return;
      try {
        await api(`/api/alert-rules/${encodeURIComponent(tr.dataset.id)}`, { method: 'DELETE' });
        toast(`Rule "${name}" deleted`);
        await loadRules();
        await load();
      } catch (err) {
        toast(err.message, true);
      }
    });
  }
}

async function loadRules() {
  const rules = await api('/api/alert-rules');
  document.getElementById('rule-count').textContent =
    `${rules.filter((r) => r.enabled).length}/${rules.length}`;
  rulesBody.innerHTML = rules.map((rule) => ruleRowHtml(rule, false)).join('');
  rulesBody.querySelectorAll('tr').forEach((tr) => wireRow(tr, false));
}

document.getElementById('add-rule-btn').addEventListener('click', () => {
  if (rulesBody.querySelector('.rule-new')) return; // one draft at a time
  rulesBody.insertAdjacentHTML('beforeend',
    ruleRowHtml({ metric: 'cpuPercent', operator: '>', severity: 'warning', enabled: true }, true));
  const tr = rulesBody.querySelector('.rule-new');
  wireRow(tr, true);
  tr.querySelector('.rule-name').focus();
});

/* ==========================================================================
   Daily digest - post the summary to Google Chat on demand
   ========================================================================== */

const digestBtn = document.getElementById('digest-btn');
digestBtn.addEventListener('click', async () => {
  digestBtn.disabled = true;
  try {
    await api('/api/digest/send', { method: 'POST' });
    toast('Digest sent to Google Chat');
  } catch (err) {
    toast(err.message, true);
  } finally {
    digestBtn.disabled = false;
  }
});

/* ==========================================================================
   Boot
   ========================================================================== */

/* ----------------------------------------------------------------------------
   Notifications - the Google Chat webhook. The server never sends the link
   back, so the field is always empty and "empty" means "keep the current one".
   Loaded once, not on a timer, so a refresh cannot wipe what is being typed.
   ------------------------------------------------------------------------- */

const notifyForm = document.getElementById('notify-form');
const notifyResult = document.getElementById('notify-result');
const notifyUrl = () => notifyForm.elements.url.value.trim();

function renderNotifications(state) {
  const digest = state.digestTime ? ` The daily digest goes there at ${state.digestTime}.` : '';
  document.getElementById('notify-status').textContent = state.configured
    ? `On. Alerts go to ${state.target}${state.source === 'env' ? ', set in .env' : ''}.${digest}`
    : 'Off. Alerts are only shown here until you add a webhook.';
  notifyForm.elements.url.value = '';
  notifyForm.elements.url.placeholder = state.configured ? 'saved, paste a new link to replace it' : 'https://chat.googleapis.com/v1/spaces/…';
  for (const box of notifyForm.querySelectorAll('[name="severities"]')) box.checked = state.severities.includes(box.value);
  const remove = document.getElementById('notify-remove');
  remove.hidden = !state.saved;
  remove.dataset.fallback = state.envConfigured ? '1' : '';
}

/** Run one request with the buttons disabled; show its error inside the form. */
async function notifyAction(run) {
  const buttons = notifyForm.querySelectorAll('button');
  buttons.forEach((b) => { b.disabled = true; });
  notifyResult.innerHTML = '';
  try {
    await run();
  } catch (err) {
    notifyResult.innerHTML = `<div class="form-error" role="alert">${escapeHtml(err.message)}</div>`;
  } finally {
    buttons.forEach((b) => { b.disabled = false; });
  }
}

notifyForm.addEventListener('submit', (event) => {
  event.preventDefault();
  notifyAction(async () => {
    const severities = [...notifyForm.querySelectorAll('[name="severities"]:checked')].map((box) => box.value);
    renderNotifications(await api('/api/notifications', { method: 'PUT', body: { url: notifyUrl(), severities } }));
    toast('Notification settings saved');
    loadActivity().catch(() => {});
  });
});

document.getElementById('notify-test').addEventListener('click', () => notifyAction(async () => {
  await api('/api/notifications/test', { method: 'POST', body: { url: notifyUrl() } });
  toast(notifyUrl() ? 'Test message sent. Save to start using this webhook' : 'Test message sent');
}));

document.getElementById('notify-remove').addEventListener('click', async (event) => {
  const ok = await confirmDialog({
    title: 'Remove these settings?',
    body: event.target.dataset.fallback
      ? 'The webhook and severities from .env will be used again.'
      : 'Alerts will no longer be sent to Google Chat.',
    confirmLabel: 'Remove',
    danger: true,
  });
  if (!ok) return;
  notifyAction(async () => {
    renderNotifications(await api('/api/notifications', { method: 'DELETE' }));
    toast('Notification settings removed');
    loadActivity().catch(() => {});
  });
});

notifyAction(async () => renderNotifications(await api('/api/notifications')));

initTabs('alertsTab');

makeSortable(document.getElementById('history-table'));
makeSortable(document.getElementById('audit-table'));
autoRefresh(load);          // alert lists refresh every 15s
autoRefresh(loadMutes, 30000);
autoRefresh(loadActivity, 30000);
loadRules().catch((err) => showBanner(`Could not load rules: ${err.message}`));
