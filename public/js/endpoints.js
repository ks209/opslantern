'use strict';

/* Endpoints - add, edit, test and remove monitored services and probes.
   Writes services.json / probes.json server-side; changes apply immediately. */

renderShell('/endpoints.html', 'Endpoints');

let data = { services: [], probes: [], writable: {} };
let statusById = new Map();

const unique = (values) => [...new Set(values.filter(Boolean))].sort();

/* ---------- What differs between the two kinds ------------------------------- */

const KINDS = {
  services: {
    label: 'service',
    file: 'services.json',
    empty: ['No services yet', 'Add the base URL of a Spring Boot service that exposes Actuator.'],
    note: 'Changes apply right away. Removing a service resolves its active alerts and keeps its history.',
    row: (s) => `
      <td><a href="/service.html?id=${encodeURIComponent(s.id)}">${escapeHtml(s.name)}</a></td>
      <td>${statusBadge(statusById.get(s.id))}</td>
      <td class="mono" style="overflow-wrap:anywhere">${escapeHtml(s.url)}</td>
      <td>${escapeHtml(s.group)}${s.groupIsSet ? '' : ' <span style="color:var(--muted)">(from URL)</span>'}</td>
      <td>${escapeHtml(s.environment || '—')}</td>`,
    fields: (s) => `
      ${field('Base URL', `<input class="input mono" name="url" required autocomplete="off" spellcheck="false"
          placeholder="https://orders.internal:8080" value="${escapeHtml(s.url || '')}">`,
        'Everything before /actuator. You can paste a full health URL too.')}
      ${field('Name', `<input class="input" name="name" required maxlength="80" autocomplete="off"
          placeholder="Order Service" value="${escapeHtml(s.name || '')}">`,
        s.id ? 'A new name starts a new history. Linked probes follow along.' : '')}
      <div class="form-row">
        ${field('Group', `<input class="input" name="group" maxlength="60" autocomplete="off" list="group-options"
            placeholder="from the URL" value="${escapeHtml(s.groupIsSet ? s.group : '')}">`)}
        ${field('Environment', `<input class="input" name="environment" maxlength="60" autocomplete="off" list="environment-options"
            placeholder="production" value="${escapeHtml(s.environment || '')}">`)}
      </div>
      ${datalist('group-options', unique(data.services.map((x) => x.group)))}
      ${datalist('environment-options', unique(data.services.map((x) => x.environment)))}`,
  },
  probes: {
    label: 'probe',
    file: 'probes.json',
    empty: ['No probes yet', 'A probe calls a real URL the way a client would and times every step.'],
    note: 'Probes only ever send GET or HEAD. Results are on the Endpoint Probes page.',
    row: (p) => `
      <td>${escapeHtml(p.name)}</td>
      <td class="mono" style="overflow-wrap:anywhere">${escapeHtml(p.method)} ${escapeHtml(p.url)}</td>
      <td>${escapeHtml(p.expectStatus.join(', '))}${p.expectBody ? ` containing <span class="mono">${escapeHtml(p.expectBody)}</span>` : ''}</td>
      <td>${escapeHtml(p.service || '—')}</td>`,
    fields: (p) => `
      ${field('URL', `<input class="input mono" name="url" required autocomplete="off" spellcheck="false"
          placeholder="https://shop.example.com/" value="${escapeHtml(p.url || '')}">`)}
      ${field('Name', `<input class="input" name="name" required maxlength="80" autocomplete="off"
          placeholder="Shop home page" value="${escapeHtml(p.name || '')}">`)}
      <div class="form-row">
        ${field('Method', select('method', [['GET', 'GET'], ['HEAD', 'HEAD']], p.method || 'GET'))}
        ${field('Expected status', `<input class="input" name="expectStatus" autocomplete="off"
            placeholder="200" value="${escapeHtml((p.expectStatus || []).join(', '))}">`)}
      </div>
      ${field('Response must contain', `<input class="input mono" name="expectBody" autocomplete="off"
          placeholder="optional" value="${escapeHtml(p.expectBody || '')}">`)}
      ${field('Belongs to service', select('service', [['', 'None'], ...data.services.map((s) => [s.id, s.name])], p.service || ''))}
      ${p.hasHeaders ? '<div class="table-note" style="border:0;padding:var(--sp-3) 0 0">This probe sends custom headers set in probes.json. They are kept, but Test does not send them.</div>' : ''}`,
  },
};

function field(label, control, hint) {
  return `<label class="form-field"><span>${escapeHtml(label)}</span>${control}${hint ? `<small>${escapeHtml(hint)}</small>` : ''}</label>`;
}

function select(name, options, current) {
  return `<select class="select" name="${name}">${options.map(([value, label]) =>
    `<option value="${escapeHtml(value)}" ${value === current ? 'selected' : ''}>${escapeHtml(label)}</option>`).join('')}</select>`;
}

function datalist(id, values) {
  return `<datalist id="${id}">${values.map((v) => `<option value="${escapeHtml(v)}"></option>`).join('')}</datalist>`;
}

/* ---------- Form ----------------------------------------------------------------- */

const CHECK_WORDS = { ok: 'OK', warn: 'Missing', fail: 'Failed' };

function openForm(kindName, item) {
  const kind = KINDS[kindName];
  const opener = document.activeElement;
  const scrim = document.createElement('div');
  scrim.className = 'scrim';
  scrim.innerHTML = `
    <form class="modal modal-form" role="dialog" aria-modal="true" aria-label="${item ? 'Edit' : 'Add'} ${kind.label}" novalidate>
      <h3>${item ? `Edit ${escapeHtml(item.name)}` : `Add a ${kind.label}`}</h3>
      ${kind.fields(item || {})}
      <div data-result aria-live="polite"></div>
      <div class="modal-actions">
        <button class="btn" data-act="test" type="button">Test</button>
        <span style="flex:1"></span>
        <button class="btn" data-act="cancel" type="button">Cancel</button>
        <button class="btn btn-primary" type="submit">${item ? 'Save' : `Add ${kind.label}`}</button>
      </div>
    </form>`;
  const form = scrim.querySelector('form');
  const result = form.querySelector('[data-result]');
  const testBtn = form.querySelector('[data-act="test"]');
  const saveBtn = form.querySelector('[type="submit"]');

  const close = () => {
    document.removeEventListener('keydown', onKey);
    scrim.remove();
    if (opener && opener.isConnected) opener.focus();
  };
  const onKey = (event) => { if (event.key === 'Escape') close(); };
  const values = () => Object.fromEntries(new FormData(form));
  const showError = (err) => { result.innerHTML = `<div class="form-error" role="alert">${escapeHtml(err.message)}</div>`; };

  testBtn.addEventListener('click', async () => {
    testBtn.disabled = true;
    testBtn.textContent = 'Testing…';
    try {
      const answer = await api(`/api/config/${kindName}/test`, { method: 'POST', body: values() });
      if (answer.url) form.elements.url.value = answer.url; // show what was really tried
      result.innerHTML = `<div class="check-list">${answer.checks.map((c) => `
        <div><span class="check-${c.state}">${CHECK_WORDS[c.state]}</span><span>${escapeHtml(c.label)}</span><span>${escapeHtml(c.detail)}</span></div>`).join('')}</div>
        ${answer.reachable ? `<div class="table-note" style="border:0;padding:var(--sp-2) 0 0">Answered in ${Fmt.ms(answer.ms)}</div>` : ''}`;
    } catch (err) {
      showError(err);
    } finally {
      testBtn.disabled = false;
      testBtn.textContent = 'Test';
    }
  });

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    saveBtn.disabled = true;
    try {
      const path = `/api/config/${kindName}${item ? `/${encodeURIComponent(item.id)}` : ''}`;
      await api(path, { method: item ? 'PUT' : 'POST', body: values() });
      close();
      toast(`${form.elements.name.value.trim()} ${item ? 'saved' : 'added'}`);
      await load();
    } catch (err) {
      showError(err);
      saveBtn.disabled = false;
    }
  });

  form.querySelector('[data-act="cancel"]').addEventListener('click', close);
  // No close on backdrop click: a slip would throw away what was typed.
  document.addEventListener('keydown', onKey);
  document.body.appendChild(scrim);
  form.elements.url.focus();
}

async function removeItem(kindName, item) {
  const kind = KINDS[kindName];
  const ok = await confirmDialog({
    title: `Remove ${item.name}?`,
    body: `OpsLantern stops checking ${item.url}. The ${kind.label} itself is not touched.`,
    confirmLabel: 'Remove',
    danger: true,
  });
  if (!ok) return;
  try {
    await api(`/api/config/${kindName}/${encodeURIComponent(item.id)}`, { method: 'DELETE' });
    toast(`${item.name} removed`);
    await load();
  } catch (err) {
    toast(err.message, true);
  }
}

/* ---------- Lists ------------------------------------------------------------------ */

function renderKind(kindName) {
  const kind = KINDS[kindName];
  const items = data[kindName];
  const writable = data.writable[kindName];
  document.getElementById(`${kindName}-count`).textContent = items.length;
  document.getElementById(`${kindName}-add`).disabled = !writable;
  document.getElementById(`${kindName}-table`).hidden = !items.length;
  const empty = document.getElementById(`${kindName}-empty`);
  empty.hidden = items.length > 0;
  empty.innerHTML = emptyState(...kind.empty);
  document.getElementById(`${kindName}-note`).textContent = writable
    ? kind.note
    : `${kind.file} is read-only here (the default with Docker). Edit it on the server and restart, or mount it writable.`;
  keyedRender(document.querySelector(`#${kindName}-table tbody`), items, (item) => item.id, (item) => `
    <tr data-key="${escapeHtml(item.id)}">
      ${kind.row(item)}
      <td style="white-space:nowrap;text-align:right">
        <button class="btn btn-sm" data-act="edit" type="button" ${writable ? '' : 'disabled'} aria-label="Edit ${escapeHtml(item.name)}">Edit</button>
        <button class="btn btn-sm" data-act="remove" type="button" ${writable ? '' : 'disabled'} aria-label="Remove ${escapeHtml(item.name)}">Remove</button>
      </td>
    </tr>`);
}

async function load() {
  const [next, snapshots] = await Promise.all([api('/api/config'), api('/api/services')]);
  data = next;
  statusById = new Map(snapshots.map((s) => [s.id, s.status]));
  clearContentLoading();
  document.getElementById('endpoints').hidden = false;
  renderKind('services');
  renderKind('probes');
}

for (const kindName of Object.keys(KINDS)) {
  document.getElementById(`${kindName}-add`).addEventListener('click', () => openForm(kindName, null));
  document.querySelector(`#${kindName}-table tbody`).addEventListener('click', (event) => {
    const button = event.target.closest('[data-act]');
    if (!button) return;
    const item = data[kindName].find((x) => x.id === button.closest('tr').dataset.key);
    if (!item) return;
    if (button.dataset.act === 'edit') openForm(kindName, item);
    else removeItem(kindName, item);
  });
  makeSortable(document.getElementById(`${kindName}-table`));
}

initTabs('endpointsTab');
autoRefresh(load, 10000);
