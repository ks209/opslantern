'use strict';

/* ==========================================================================
   Shared frontend utilities: app shell, theme, API wrapper, formatters,
   Chart.js theming, sortable tables, auto-refresh, toasts.
   Loaded on every page before the page-specific script.
   ========================================================================== */

/* ---------- Theme ---------------------------------------------------------
   The <head> of each page sets data-theme early (before CSS paints) from
   localStorage / prefers-color-scheme; this module owns toggling it. */

function currentTheme() {
  return document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
}

function setTheme(theme) {
  document.documentElement.dataset.theme = theme;
  try { localStorage.setItem('theme', theme); } catch { /* private mode */ }
  window.dispatchEvent(new CustomEvent('themechange'));
  const btn = document.getElementById('theme-toggle');
  if (btn) {
    btn.innerHTML = theme === 'dark' ? ICONS.sun : ICONS.moon;
    btn.title = theme === 'dark' ? 'Switch to light theme' : 'Switch to dark theme';
    btn.setAttribute('aria-label', btn.title);
  }
}

/* ---------- API wrapper ---------------------------------------------------- */

/**
 * Fetch JSON from the backend. Redirects to the login page on 401 and
 * throws an Error with the server's message on any other failure.
 */
async function api(path, options = {}) {
  let res;
  try {
    res = await fetch(path, {
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      ...options,
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    });
  } catch (err) {
    throw new Error('Dashboard backend is unreachable');
  }
  if (res.status === 401) {
    window.location.href = '/login.html';
    throw new Error('Not authenticated');
  }
  let data = null;
  try { data = await res.json(); } catch { /* empty body */ }
  if (!res.ok) {
    throw new Error((data && data.error) || `Request failed (HTTP ${res.status})`);
  }
  return data;
}

/* ---------- Formatters ------------------------------------------------------ */

const Fmt = {
  /** 12345678 -> "11.8 MB" */
  bytes(n) {
    if (n == null || !isFinite(n)) return '—';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let i = 0;
    let v = Math.abs(n);
    while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
    return `${(n < 0 ? -v : v).toFixed(v >= 100 || i === 0 ? 0 : 1)} ${units[i]}`;
  },
  pct(n, digits = 1) {
    return n == null || !isFinite(n) ? '—' : `${n.toFixed(digits)}%`;
  },
  num(n, digits = 0) {
    if (n == null || !isFinite(n)) return '—';
    return Number(n).toLocaleString(undefined, { maximumFractionDigits: digits });
  },
  ms(n) {
    if (n == null || !isFinite(n)) return '—';
    return n >= 1000 ? `${(n / 1000).toFixed(2)} s` : `${n.toFixed(n < 10 ? 1 : 0)} ms`;
  },
  /** seconds -> "3d 4h 12m" */
  uptime(sec) {
    if (sec == null || !isFinite(sec)) return '—';
    const d = Math.floor(sec / 86400);
    const h = Math.floor((sec % 86400) / 3600);
    const m = Math.floor((sec % 3600) / 60);
    if (d > 0) return `${d}d ${h}h ${m}m`;
    if (h > 0) return `${h}h ${m}m`;
    if (m > 0) return `${m}m ${Math.floor(sec % 60)}s`;
    return `${Math.floor(sec)}s`;
  },
  timeAgo(iso) {
    if (!iso) return '—';
    const diff = (Date.now() - new Date(iso).getTime()) / 1000;
    if (!isFinite(diff)) return '—';
    if (diff < 5) return 'just now';
    if (diff < 60) return `${Math.floor(diff)}s ago`;
    if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
    if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
    return `${Math.floor(diff / 86400)}d ago`;
  },
  dateTime(iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    return isNaN(d) ? String(iso) : d.toLocaleString();
  },
  clock(ts) {
    return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  },
  /** Chart axis label: time-of-day for short spans, day+time once a series spans >1 day. */
  chartLabel(ts, spanMs) {
    const d = new Date(ts);
    if (spanMs > 24 * 3600e3) {
      return d.toLocaleDateString([], { day: 'numeric', month: 'short' }) + ' ' +
        d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    }
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  },
};

function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** Status badge - colored dot + text label (never color alone). */
function statusBadge(status) {
  const s = String(status || 'UNKNOWN').toUpperCase();
  const cls = { UP: 'badge-up', DEGRADED: 'badge-degraded', DOWN: 'badge-down' }[s] || 'badge-unknown';
  return `<span class="badge ${cls}">${escapeHtml(s)}</span>`;
}

/* ---------- Icons ------------------------------------------------------------
   Inline 16px stroke icons (currentColor). Kept here rather than pulling in an
   icon package: a dozen glyphs is not worth a dependency, and inline SVG means
   no extra request and no icon-font flash. */

const svg = (paths) =>
  `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75"
        stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;

const ICONS = {
  grid: svg('<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/>'),
  activity: svg('<path d="M3 12h4l3 8 4-16 3 8h4"/>'),
  list: svg('<path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/>'),
  link: svg('<path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7"/><path d="M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7"/>'),
  lock: svg('<rect x="4" y="10" width="16" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/>'),
  target: svg('<circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="3"/>'),
  bell: svg('<path d="M18 9a6 6 0 1 0-12 0c0 6-2 7-2 7h16s-2-1-2-7"/><path d="M13.7 21a2 2 0 0 1-3.4 0"/>'),
  clock: svg('<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>'),
  sliders: svg('<path d="M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12M20 18h0"/><circle cx="16" cy="6" r="2"/><circle cx="10" cy="12" r="2"/><circle cx="18" cy="18" r="2"/>'),
  upload: svg('<path d="M12 16V4"/><path d="m7 9 5-5 5 5"/><path d="M4 16v3a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3"/>'),
  monitor: svg('<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M9 20h6M12 16v4"/>'),
  refresh: svg('<path d="M21 12a9 9 0 1 1-2.6-6.4"/><path d="M21 3v6h-6"/>'),
  sun: svg('<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>'),
  moon: svg('<path d="M20 14.5A8.5 8.5 0 0 1 9.5 4a8.5 8.5 0 1 0 10.5 10.5Z"/>'),
  search: svg('<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>'),
  logout: svg('<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="m16 17 5-5-5-5"/><path d="M21 12H9"/>'),
  gauge: svg('<path d="M4 18a9 9 0 1 1 16 0"/><path d="m12 14 4-5"/><circle cx="12" cy="14" r="1.5"/>'),
  plug: svg('<path d="M9 3v5M15 3v5"/><path d="M6 8h12v3a6 6 0 0 1-12 0z"/><path d="M12 17v4"/>'),
  panel: svg('<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16"/>'),
};

/* ---------- App shell (sidebar + topbar) ------------------------------------ */

/* Grouped so the rail reads as sections rather than eleven equal items.
   Every entry points at a page that exists and works. */
const NAV_GROUPS = [
  {
    label: 'Monitor',
    items: [
      { href: '/', icon: 'grid', label: 'Overview' },
      { href: '/traffic.html', icon: 'activity', label: 'Live Traffic' },
      { href: '/leaderboard.html', icon: 'list', label: 'API Leaderboard' },
      { href: '/slo.html', icon: 'gauge', label: 'SLOs' },
    ],
  },
  {
    label: 'Infrastructure',
    items: [
      { href: '/dependencies.html', icon: 'link', label: 'Dependencies', badge: 'deps' },
      { href: '/ssl.html', icon: 'lock', label: 'SSL & Domains' },
      { href: '/probes.html', icon: 'target', label: 'Endpoint Probes', badge: 'probes' },
    ],
  },
  {
    label: 'Operate',
    items: [
      { href: '/alerts.html', icon: 'bell', label: 'Alerts', badge: 'alerts' },
      { href: '/schedulers.html', icon: 'clock', label: 'Schedulers' },
      { href: '/loggers.html', icon: 'sliders', label: 'Loggers' },
      { href: '/deployments.html', icon: 'upload', label: 'Deployments' },
      { href: '/tv.html', icon: 'monitor', label: 'TV Mode' },
    ],
  },
  {
    label: 'Configure',
    items: [
      { href: '/endpoints.html', icon: 'plug', label: 'Endpoints' },
    ],
  },
];

const NAV_FLAT = NAV_GROUPS.flatMap((group) => group.items.map((item) => ({ ...item, group: group.label })));

/* Pages reached from a list rather than the rail: they highlight their parent
   and read as "Monitor / Overview / <page title>" in the breadcrumb. */
const DETAIL_PAGES = {
  '/service.html': { parent: '/', label: 'Service detail' },
};

/**
 * Counts shown next to nav entries. Pages that already hold the data call
 * setShellStatus() - the shell never polls on its own, so this adds no
 * requests.
 */
const shellCounts = {};

function setShellStatus(counts) {
  Object.assign(shellCounts, counts);
  for (const [key, value] of Object.entries(shellCounts)) {
    const el = document.querySelector(`.nav-badge[data-badge="${key}"]`);
    if (!el) continue;
    el.textContent = value > 99 ? '99+' : String(value);
    el.hidden = !value;
  }
}

/**
 * Render sidebar + topbar into #sidebar / #topbar and wire the theme toggle,
 * rail collapse, manual refresh, and logout.
 * @param {string} active   pathname of the active nav item ('/' for overview)
 * @param {string} title    page heading shown in the topbar
 */
function renderShell(active, title) {
  const detail = DETAIL_PAGES[active];
  const highlight = detail ? detail.parent : active;
  const current = NAV_FLAT.find((item) => item.href === highlight);

  const sidebar = document.getElementById('sidebar');
  if (sidebar) {
    sidebar.innerHTML = `
      <div class="brand">
        <img class="brand-logo" src="/img/logo-small.svg" alt="">
        <span class="brand-name">OpsLantern</span>
      </div>
      <nav class="nav" aria-label="Main">
        ${NAV_GROUPS.map((group) => `
          <div class="nav-group">
            <div class="nav-group-label">${escapeHtml(group.label)}</div>
            ${group.items.map((item) => `
              <a href="${item.href}" class="${item.href === highlight ? 'active' : ''}"
                 ${item.href === highlight ? 'aria-current="page"' : ''} title="${escapeHtml(item.label)}">
                <span class="nav-icon">${ICONS[item.icon] || ''}</span>
                <span class="nav-label">${escapeHtml(item.label)}</span>
                ${item.badge ? `<span class="nav-badge" data-badge="${item.badge}" hidden></span>` : ''}
              </a>`).join('')}
          </div>`).join('')}
      </nav>
      <div class="sidebar-footer">
        <span class="footer-text">Actuator monitor</span>
        <span class="spacer"></span>
        <button class="btn btn-ghost btn-icon" id="nav-collapse" type="button"
                title="Collapse navigation" aria-label="Collapse navigation">${ICONS.panel}</button>
      </div>`;

    const app = document.querySelector('.app');
    const collapse = document.getElementById('nav-collapse');
    if (app && collapse) {
      let compact = false;
      try { compact = localStorage.getItem('navCompact') === '1'; } catch { /* private mode */ }
      app.classList.toggle('nav-compact', compact);
      collapse.addEventListener('click', () => {
        compact = !app.classList.contains('nav-compact');
        app.classList.toggle('nav-compact', compact);
        try { localStorage.setItem('navCompact', compact ? '1' : '0'); } catch { /* private mode */ }
      });
    }
  }

  const topbar = document.getElementById('topbar');
  if (topbar) {
    topbar.className = 'topbar';
    topbar.innerHTML = `
      <div class="topbar-heading">
        <div class="crumb">
          ${escapeHtml(current ? current.group : 'Dashboard')}
          <span class="crumb-sep">/</span>
          ${current && detail
            ? `<a href="${current.href}">${escapeHtml(current.label)}</a><span class="crumb-sep">/</span><span>${escapeHtml(detail.label)}</span>`
            : `<span>${escapeHtml(current ? current.label : title)}</span>`}
        </div>
        <h1>${escapeHtml(title)}</h1>
      </div>
      <div class="topbar-actions">
        <span class="refresh-status" id="refresh-status" title="Last successful update"></span>
        <button class="btn btn-icon" id="refresh-btn" type="button" title="Refresh now" aria-label="Refresh now">${ICONS.refresh}</button>
        <button class="btn btn-icon" id="theme-toggle" type="button"></button>
        <span class="pill" id="user-pill" hidden></span>
        <button class="btn btn-sm" id="logout-btn" type="button" title="Log out">${ICONS.logout}<span>Log out</span></button>
      </div>`;

    document.getElementById('theme-toggle').addEventListener('click', () => {
      setTheme(currentTheme() === 'dark' ? 'light' : 'dark');
    });
    setTheme(currentTheme()); // paints the toggle icon

    document.getElementById('refresh-btn').addEventListener('click', refreshAll);

    document.getElementById('logout-btn').addEventListener('click', async () => {
      try { await api('/api/logout', { method: 'POST' }); } catch { /* ignore */ }
      window.location.href = '/login.html';
    });

    // Who is signed in. One request per page load, not per refresh.
    api('/api/session')
      .then((session) => {
        const pill = document.getElementById('user-pill');
        const name = session && session.user && session.user.username;
        if (pill && name) {
          pill.textContent = name;
          pill.hidden = false;
        }
      })
      .catch(() => { /* the api() wrapper already redirects on 401 */ });
  }
}

/* ---------- Error banner / toast -------------------------------------------- */

function showBanner(message) {
  const el = document.getElementById('error-banner');
  if (!el) return;
  el.textContent = message;
  el.classList.add('show');
}

function hideBanner() {
  const el = document.getElementById('error-banner');
  if (el) el.classList.remove('show');
}

let toastTimer = null;
function toast(message, isError = false) {
  let el = document.getElementById('toast');
  if (!el) {
    el = document.createElement('div');
    el.id = 'toast';
    document.body.appendChild(el);
  }
  el.textContent = message;
  el.className = isError ? 'toast-error show' : 'show';
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 3200);
}

/* ---------- Auto refresh ------------------------------------------------------
   One registry for every loader on the page, so the topbar Refresh button and
   the visibility handler reuse the same functions instead of each page wiring
   its own. Overlapping ticks are skipped, and the status label distinguishes
   fresh / stale / paused rather than silently showing old numbers. */

const refreshers = [];
let lastSuccessAt = null;
let statusTicker = null;

function paintRefreshStatus() {
  const el = document.getElementById('refresh-status');
  if (!el) return;
  if (!lastSuccessAt) {
    el.textContent = 'Loading…';
    el.className = 'refresh-status paused';
    return;
  }
  const ageMs = Date.now() - lastSuccessAt.getTime();
  const longest = Math.max(...refreshers.map((r) => r.intervalMs), 15000);
  const stale = ageMs > longest * 2.5;
  el.textContent = document.hidden
    ? `Paused · updated ${Fmt.timeAgo(lastSuccessAt.toISOString())}`
    : `Updated ${Fmt.timeAgo(lastSuccessAt.toISOString())}`;
  el.className = `refresh-status${stale ? ' stale' : ''}${document.hidden ? ' paused' : ''}`;
  el.title = `Last successful update ${lastSuccessAt.toLocaleTimeString()}`;
}

/**
 * Run `loadFn` immediately and then every `intervalMs` (default 15s).
 * Refreshes are skipped while the tab is hidden and errors surface in the
 * banner; the data already on screen is left in place and marked stale.
 */
function autoRefresh(loadFn, intervalMs = 15000) {
  const entry = {
    intervalMs,
    running: false,
    tick: async () => {
      if (document.hidden) return;
      if (entry.running) return; // never stack requests on a slow endpoint
      entry.running = true;
      try {
        await loadFn();
        lastSuccessAt = new Date();
        hideBanner();
      } catch (err) {
        console.error(err);
        showBanner(`Failed to refresh: ${err.message}`);
      } finally {
        entry.running = false;
        paintRefreshStatus();
      }
    },
  };
  refreshers.push(entry);

  entry.tick();
  const timer = setInterval(entry.tick, intervalMs);

  if (!statusTicker) {
    statusTicker = setInterval(paintRefreshStatus, 5000);
    document.addEventListener('visibilitychange', () => {
      paintRefreshStatus();
      if (!document.hidden) refreshers.forEach((r) => r.tick());
    });
  }
  return timer;
}

/** Topbar Refresh: re-run every loader registered on this page. */
function refreshAll() {
  const btn = document.getElementById('refresh-btn');
  if (btn) btn.disabled = true;
  Promise.all(refreshers.map((r) => r.tick())).finally(() => {
    if (btn) btn.disabled = false;
  });
}

/* ---------- Keyed rendering ----------------------------------------------------
   Replacing innerHTML on every poll throws away hover, focus and scroll state,
   and rebuilds dozens of nodes that did not change. These helpers reuse the
   nodes whose markup is identical and touch only what actually moved. */

/**
 * @param {Element}  container
 * @param {Array}    items
 * @param {Function} keyOf   item -> stable key
 * @param {Function} htmlOf  item -> outer HTML for one row/card
 */
function keyedRender(container, items, keyOf, htmlOf) {
  if (!container) return;
  const existing = new Map();
  for (const child of [...container.children]) {
    if (child.dataset && child.dataset.key) existing.set(child.dataset.key, child);
  }

  const template = document.createElement('template');
  const next = [];
  for (const item of items) {
    const key = String(keyOf(item));
    const html = htmlOf(item);
    const reused = existing.get(key);
    if (reused && reused.dataset.html === html) {
      existing.delete(key);
      next.push(reused);
      continue;
    }
    template.innerHTML = html.trim();
    const node = template.content.firstElementChild;
    if (!node) continue;
    node.dataset.key = key;
    node.dataset.html = html;
    existing.delete(key);
    next.push(node);
  }
  container.replaceChildren(...next);
}

/* ---------- Dialogs ------------------------------------------------------------ */

/**
 * Styled confirmation for destructive or operationally sensitive actions.
 * Resolves true when confirmed. Esc and the backdrop cancel.
 */
function confirmDialog({ title, body, confirmLabel = 'Confirm', danger = false }) {
  return new Promise((resolve) => {
    const scrim = document.createElement('div');
    scrim.className = 'scrim';
    scrim.innerHTML = `
      <div class="modal" role="dialog" aria-modal="true" aria-label="${escapeHtml(title)}">
        <h3>${escapeHtml(title)}</h3>
        <p>${escapeHtml(body)}</p>
        <div class="modal-actions">
          <button class="btn" data-act="cancel" type="button">Cancel</button>
          <button class="btn ${danger ? 'btn-danger' : 'btn-primary'}" data-act="ok" type="button">${escapeHtml(confirmLabel)}</button>
        </div>
      </div>`;

    const close = (result) => {
      document.removeEventListener('keydown', onKey);
      scrim.remove();
      resolve(result);
    };
    const onKey = (event) => {
      if (event.key === 'Escape') close(false);
      if (event.key === 'Enter') close(true);
    };

    scrim.addEventListener('click', (event) => {
      if (event.target === scrim) close(false);
      const act = event.target.closest('[data-act]');
      if (act) close(act.dataset.act === 'ok');
    });
    document.addEventListener('keydown', onKey);
    document.body.appendChild(scrim);
    scrim.querySelector('[data-act="ok"]').focus();
  });
}

/* ---------- Tabs ---------------------------------------------------------------
   Panels stay in the DOM, so switching is instant and background refreshes
   keep updating hidden panels - no reload when you come back to one. */

/**
 * Wire .tab[data-tab] buttons to .tab-panel[data-panel] sections.
 * @param {string} [storageKey] remember the open tab per page
 */
function initTabs(storageKey) {
  const tabs = [...document.querySelectorAll('.tab[data-tab]')];
  if (!tabs.length) return;

  const show = (name) => {
    tabs.forEach((tab) => {
      const on = tab.dataset.tab === name;
      tab.classList.toggle('active', on);
      tab.setAttribute('aria-selected', String(on));
    });
    document.querySelectorAll('.tab-panel').forEach((panel) => {
      panel.hidden = panel.dataset.panel !== name;
    });
    // Charts in a panel that was hidden come back at zero size otherwise.
    window.dispatchEvent(new Event('resize'));
    if (storageKey) {
      try { localStorage.setItem(storageKey, name); } catch { /* private mode */ }
    }
  };

  tabs.forEach((tab) => tab.addEventListener('click', () => show(tab.dataset.tab)));

  let initial = tabs[0].dataset.tab;
  if (storageKey) {
    try {
      const saved = localStorage.getItem(storageKey);
      if (saved && tabs.some((t) => t.dataset.tab === saved)) initial = saved;
    } catch { /* private mode */ }
  }
  show(initial);
}

/* ---------- Shared presentational helpers -------------------------------------- */

/**
 * One summary tile. `tone` drives the accent rail: good | warning | critical |
 * info, or omitted for a neutral tile. `href` makes it a link.
 */
function statTile({ label, value, unit, sub, tone, href, emphasis }) {
  const classes = ['tile'];
  if (tone) classes.push(`tile-accent-${tone}`);
  if (emphasis) classes.push(`tile-${emphasis}`);
  const inner = `
    <div class="tile-label">${escapeHtml(label)}</div>
    <div class="tile-value">${value}${unit ? `<span class="tile-unit">${escapeHtml(unit)}</span>` : ''}</div>
    ${sub ? `<div class="tile-sub">${sub}</div>` : ''}`;
  return href
    ? `<a class="${classes.join(' ')}" href="${href}">${inner}</a>`
    : `<div class="${classes.join(' ')}">${inner}</div>`;
}

/** Consistent empty state: a headline plus an explanation of what to do. */
function emptyState(headline, detail) {
  return `<div class="empty"><strong>${escapeHtml(headline)}</strong>${detail ? escapeHtml(detail) : ''}</div>`;
}

/** Placeholder rows that hold the table's shape during the first load. */
function skeletonRows(rows, columns) {
  return Array.from({ length: rows }, () =>
    `<tr>${Array.from({ length: columns }, () => '<td><div class="skeleton"></div></td>').join('')}</tr>`
  ).join('');
}

/* ---------- Sortable tables --------------------------------------------------- */

/**
 * Make a table sortable by clicking its headers. Cells can carry a
 * data-sort attribute for numeric/date ordering; text content otherwise.
 */
function makeSortable(table) {
  const headers = table.querySelectorAll('th');
  headers.forEach((th, index) => {
    if (th.dataset.nosort !== undefined) return;
    th.classList.add('sortable');
    const arrow = document.createElement('span');
    arrow.className = 'arrow';
    th.appendChild(arrow);

    th.addEventListener('click', () => {
      const asc = th.dataset.dir !== 'asc';
      headers.forEach((h) => { delete h.dataset.dir; const a = h.querySelector('.arrow'); if (a) a.textContent = ''; });
      th.dataset.dir = asc ? 'asc' : 'desc';
      arrow.textContent = asc ? '▲' : '▼';

      const tbody = table.querySelector('tbody');
      // Group header rows (tr.group-row) stay put; rows sort within their group.
      const segments = [{ head: null, rows: [] }];
      for (const row of tbody.querySelectorAll('tr')) {
        if (row.classList.contains('group-row')) segments.push({ head: row, rows: [] });
        else segments[segments.length - 1].rows.push(row);
      }
      const compare = (a, b) => {
        const cellA = a.children[index];
        const cellB = b.children[index];
        const rawA = cellA ? (cellA.dataset.sort !== undefined ? cellA.dataset.sort : cellA.textContent.trim()) : '';
        const rawB = cellB ? (cellB.dataset.sort !== undefined ? cellB.dataset.sort : cellB.textContent.trim()) : '';
        const numA = parseFloat(rawA);
        const numB = parseFloat(rawB);
        const bothNumeric = rawA !== '' && rawB !== '' && !isNaN(numA) && !isNaN(numB);
        const cmp = bothNumeric ? numA - numB : String(rawA).localeCompare(String(rawB));
        return asc ? cmp : -cmp;
      };
      for (const seg of segments) {
        if (seg.head) tbody.appendChild(seg.head);
        seg.rows.sort(compare).forEach((row) => tbody.appendChild(row));
      }
    });
  });
}

/* ---------- Chart.js theming ---------------------------------------------------
   Colors are read from CSS variables so charts re-skin when the theme flips. */

const chartRegistry = [];

function cssVar(name) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

/** The 8 hand-validated categorical slots, resolved for the current theme. */
function seriesPalette() {
  return [1, 2, 3, 4, 5, 6, 7, 8].map((i) => cssVar(`--series-${i}`));
}

/**
 * Color engine for arbitrarily many series (30+ services).
 *
 * The first 8 slots use the hand-validated palette. Beyond that, colors are
 * generated deterministically with golden-angle hue spacing (~137.5° between
 * consecutive indices, so neighbours never look alike) and alternating
 * lightness/saturation bands tuned per theme. The same index always yields
 * the same color, so a service keeps its color across refreshes and pages.
 */
function seriesColor(index) {
  const palette = seriesPalette();
  if (index < palette.length) return palette[index];

  const i = index - palette.length;
  const hue = (i * 137.508 + 24) % 360;
  const dark = currentTheme() === 'dark';
  // Alternate two lightness bands so consecutive generated colors differ in
  // brightness as well as hue (helps color-vision-deficient readers too).
  const lightness = dark ? (i % 2 ? 66 : 54) : (i % 2 ? 36 : 48);
  const saturation = dark ? 64 : 60;
  return `hsl(${hue.toFixed(1)}, ${saturation}%, ${lightness}%)`;
}

function chartInk() {
  return { ink: cssVar('--text-2'), muted: cssVar('--muted'), grid: cssVar('--grid'), surface: cssVar('--surface') };
}

/** ~20% alpha version of a series color (works for hex and generated hsl()). */
function withAlpha(color) {
  if (color.startsWith('hsl(')) return color.replace('hsl(', 'hsla(').replace(/\)$/, ', 0.2)');
  return color + '33';
}

/**
 * Create a themed multi-series line chart.
 * @param {HTMLCanvasElement} canvas
 * @param {Array<{label:string, slot:number, meta?:any}>} seriesDefs
 *        slot = color index (0-based, stable per entity)
 * @param {object} [opts]  { yFormat, suggestedMax, fill, legend (bool override),
 *                           onSeriesClick(datasetIndex) }
 */
function createLineChart(canvas, seriesDefs, opts = {}) {
  const theme = chartInk();

  // With many series the in-chart legend becomes noise; callers provide a
  // picker/table instead. Explicit opts.legend always wins.
  const showLegend = opts.legend !== undefined
    ? opts.legend
    : seriesDefs.length > 1 && seriesDefs.length <= 10;

  const chart = new Chart(canvas.getContext('2d'), {
    type: 'line',
    data: {
      labels: [],
      datasets: seriesDefs.map((def) => ({
        label: def.label,
        data: [],
        borderColor: seriesColor(def.slot),
        backgroundColor: opts.fill
          ? withAlpha(seriesColor(def.slot)) // ~20% alpha fill for single-series area
          : seriesColor(def.slot),
        borderWidth: 2,
        pointRadius: 0,
        pointHoverRadius: 4,
        tension: 0.25,
        spanGaps: true,
        fill: !!opts.fill,
        _slot: def.slot,
        _meta: def.meta,
      })),
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      animation: false,
      interaction: { mode: 'index', intersect: false }, // crosshair-style hover
      onClick: opts.onSeriesClick
        ? (event, elements, c) => {
            const hits = c.getElementsAtEventForMode(event, 'nearest', { intersect: false }, true);
            if (hits.length) opts.onSeriesClick(hits[0].datasetIndex, c);
          }
        : undefined,
      onHover: opts.onSeriesClick
        ? (event, elements) => { event.native.target.style.cursor = elements.length ? 'pointer' : 'default'; }
        : undefined,
      plugins: {
        legend: {
          display: showLegend,
          labels: { color: theme.ink, boxWidth: 12, boxHeight: 12, usePointStyle: true, pointStyle: 'circle' },
        },
        tooltip: {
          // With many series an index-mode tooltip is a wall of text; show
          // only the hovered series once we're past ten.
          mode: seriesDefs.length > 10 ? 'nearest' : 'index',
          intersect: false,
          callbacks: {
            label: (ctx) => {
              const v = ctx.parsed.y;
              return ` ${ctx.dataset.label}: ${v == null ? '—' : (opts.yFormat || ((x) => Fmt.num(x, 2)))(v)}`;
            },
          },
        },
      },
      scales: {
        x: {
          ticks: { color: theme.muted, maxTicksLimit: 8, maxRotation: 0 },
          grid: { display: false },
          border: { color: theme.grid },
        },
        y: {
          beginAtZero: true,
          suggestedMax: opts.suggestedMax,
          ticks: {
            color: theme.muted,
            maxTicksLimit: 6,
            callback: (value) => (opts.yFormat || ((x) => Fmt.num(x, 1)))(value),
          },
          grid: { color: theme.grid },
          border: { display: false },
        },
      },
    },
  });

  chartRegistry.push(chart);
  return chart;
}

/** Replace a chart's labels + per-dataset data arrays, then repaint. */
function updateChartData(chart, labels, seriesData) {
  chart.data.labels = labels;
  seriesData.forEach((data, i) => {
    if (chart.data.datasets[i]) chart.data.datasets[i].data = data;
  });
  chart.update('none');
}

/* ---------- Restart / deploy markers -----------------------------------------
   The poller records when a service's JVM started (src/deployDetect.js);
   charts draw those as dashed vertical lines with a short text label (never
   colour alone) and list them in the tooltip of the nearest point. */

if (typeof Chart !== 'undefined') {
  Chart.register({
    id: 'eventMarkers',
    afterDatasetsDraw(chart) {
      const markers = chart.$eventMarkers;
      if (!markers || !markers.length) return;
      const { ctx, chartArea, scales } = chart;
      const deployColor = cssVar('--info');
      const restartColor = cssVar('--muted');
      ctx.save();
      ctx.font = '10px system-ui, sans-serif';
      ctx.textBaseline = 'top';
      let lastLabelX = -Infinity;
      for (const m of markers) {
        const x = scales.x.getPixelForValue(m.index);
        if (x < chartArea.left || x > chartArea.right) continue;
        const color = m.kind === 'deploy' ? deployColor : restartColor;
        ctx.strokeStyle = color;
        ctx.setLineDash([4, 3]);
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(x, chartArea.top);
        ctx.lineTo(x, chartArea.bottom);
        ctx.stroke();
        // Skip labels that would overlap the previous one; the tooltip still lists every event.
        if (x - lastLabelX > 48) {
          ctx.fillStyle = color;
          ctx.fillText(m.short, Math.min(x + 3, chartArea.right - 40), chartArea.top + 2);
          lastLabelX = x;
        }
      }
      ctx.restore();
    },
  });
}

/** "deploy kyc v1.4" / "restart kyc" */
function eventText(e, withService = true) {
  const who = withService ? ` ${e.serviceName}` : '';
  return e.kind === 'deploy'
    ? `deploy${who}${e.version ? ` v${e.version}` : ''}`
    : `restart${who}`;
}

/**
 * Attach restart/deploy markers to a chart whose labels came from `history`
 * (points with epoch-ms `t`). Events outside the plotted span are dropped.
 * Call before updateChartData() so the repaint includes them.
 */
function setChartMarkers(chart, history, events, { withService = true } = {}) {
  const markers = [];
  if (history && history.length > 1 && events && events.length) {
    const first = history[0].t;
    const last = history[history.length - 1].t;
    for (const e of events) {
      if (e.at < first || e.at > last) continue;
      // Nearest plotted point (history is ascending by t).
      let lo = 0;
      let hi = history.length - 1;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (history[mid].t < e.at) lo = mid + 1;
        else hi = mid;
      }
      const index = lo > 0 && e.at - history[lo - 1].t < history[lo].t - e.at ? lo - 1 : lo;
      markers.push({ index, kind: e.kind, short: e.kind === 'deploy' ? 'deploy' : 'restart', text: eventText(e, withService) });
    }
    markers.sort((a, b) => a.index - b.index);
  }
  chart.$eventMarkers = markers;
  chart.options.plugins.tooltip.callbacks.footer = (items) => {
    if (!items.length) return '';
    const at = items[0].dataIndex;
    return markers.filter((m) => m.index === at).map((m) => `▲ ${m.text}`).join('\n');
  };
}

/** Destroy a chart and drop it from the theme registry. */
function destroyChart(chart) {
  const index = chartRegistry.indexOf(chart);
  if (index !== -1) chartRegistry.splice(index, 1);
  chart.destroy();
}

/** Re-skin every registered chart after a theme flip. */
window.addEventListener('themechange', () => {
  if (typeof Chart === 'undefined') return;
  const theme = chartInk();
  for (const chart of chartRegistry) {
    for (const ds of chart.data.datasets) {
      const color = seriesColor(ds._slot || 0);
      ds.borderColor = color;
      ds.backgroundColor = ds.fill ? withAlpha(color) : color;
    }
    if (chart.options.plugins.legend.labels) chart.options.plugins.legend.labels.color = theme.ink;
    chart.options.scales.x.ticks.color = theme.muted;
    chart.options.scales.x.border.color = theme.grid;
    chart.options.scales.y.ticks.color = theme.muted;
    chart.options.scales.y.grid.color = theme.grid;
    chart.update('none');
  }
});

/* ---------- History range picker ----------------------------------------------
   "Live" charts come from the poller's in-memory buffers; the other ranges are
   served from the SQLite metric history, which survives dashboard restarts. */

const HISTORY_RANGE_OPTIONS = [
  { value: '', label: 'Live' },
  { value: '1h', label: '1h' },
  { value: '3h', label: '3h' },
  { value: '6h', label: '6h' },
  { value: '12h', label: '12h' },
  { value: '24h', label: '24h' },
  { value: '3d', label: '3d' },
  { value: '7d', label: '7d' },
];

/**
 * Render range chips into `container`, persist the choice under `storageKey`,
 * call `onChange` whenever it changes. Returns () => current range ('' = live).
 */
function renderRangePicker(container, storageKey, onChange) {
  let current = localStorage.getItem(storageKey) || '';
  if (!HISTORY_RANGE_OPTIONS.some((opt) => opt.value === current)) current = '';

  const paint = () => {
    container.innerHTML = HISTORY_RANGE_OPTIONS.map((opt) => `
      <button type="button" class="chip ${opt.value === current ? 'active' : ''}"
              data-range="${opt.value}" title="${opt.value ? `Last ${opt.label} (from history)` : 'Live in-memory data'}">
        ${opt.label}
      </button>`).join('');
    container.querySelectorAll('.chip').forEach((chip) =>
      chip.addEventListener('click', () => {
        current = chip.dataset.range;
        try { localStorage.setItem(storageKey, current); } catch { /* private mode */ }
        paint();
        onChange(current);
      })
    );
  };
  paint();
  return () => current;
}

/** '?range=6h' or '' for the live buffers. */
function rangeQuery(range) {
  return range ? `?range=${encodeURIComponent(range)}` : '';
}

/* ---------- Misc ------------------------------------------------------------- */

function queryParam(name) {
  return new URLSearchParams(window.location.search).get(name);
}

function setContentLoading(html = '<div class="spinner"></div><p class="loading-note">Loading…</p>') {
  const el = document.getElementById('page-loading');
  if (el) el.innerHTML = html;
}

function clearContentLoading() {
  const el = document.getElementById('page-loading');
  if (el) el.innerHTML = '';
}
