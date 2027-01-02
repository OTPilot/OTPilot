// Storage schema: { accounts: [{name, secret, urls}], activeIndex: 0 }
// The master-password lock lives in vaultLock.js (vault key wrapped at rest,
// unlocked only in chrome.storage.session).

let accounts = [];
let activeIndex = 0;
let currentCode = '';
let timerInterval = null;
let obfuscated = true;
let localChangedAt = null;  // ISO string: last time accounts were modified locally
let lastSyncedAt   = null;  // ISO string: last completed bidirectional sync
let tombstones     = {};    // { [accountName]: ISO } — deleted accounts
let iconCache      = {};    // { [domain]: { dataUrl: string|null, fetchedAt: number } }

// ── Team sharing (owner side) ────────────────────────────────────────────────
// Codes *I'm* sharing with the team, refreshed at popup open and after any
// share/revoke — drives the "shared" badge on Home/Accounts and the share
// picker's "already shared" state. Empty for free/non-team accounts.
let myTeamId      = null;
let mySharedCodes = [];

async function loadMySharedCodes() {
  try {
    const team = await Sharing.getMyTeam();
    if (!team?.id) { myTeamId = null; mySharedCodes = []; return; }
    myTeamId = team.id;
    mySharedCodes = await Sharing.getMyCodes(team.id);
  } catch {
    myTeamId = null; mySharedCodes = [];
  }
}

// Two accounts can share a name (e.g. two "PayPal" entries for different
// emails), so match on both — account_email is '' server-side when the
// account has none, matching how shareCode() sends it.
//
// Known limitation: shared_codes has no stable account identifier (accounts
// aren't individual server-side rows at all — the vault is one opaque
// encrypted blob per user, see AGENTS.md's data model), so this is a
// best-effort match on the name/email *snapshotted at share time*. Renaming
// an account after sharing it will orphan this lookup (badge/Revoke
// disappear, re-opening the picker offers to create a new share instead of
// managing the old one) — the exact same limitation the web dashboard's
// "Codes I'm sharing" list already has, not something introduced here. A
// real fix needs a stable account id threaded through share/list/revoke,
// which is a schema change spanning the API and web dashboard too.
function findSharedCode(acc) {
  return mySharedCodes.find(c =>
    c.account_name === (acc.name || '') && (c.account_email || '') === (acc.email || ''));
}

// ── Appearance (themes) ──────────────────────────────────────────────────────
// Single source of truth for the theme picker in Settings → Appearance. Adding
// a theme is two steps: 1) a body[data-theme="id"] token block in theme.css
// (same custom-property names as the others), 2) one entry here.
const THEMES = [
  { id: 'daylight', name: 'Daylight', desc: 'Calm paper-white, forest-green accent.',   swatch: ['#faf9f5', '#2f6f4f'] },
  { id: 'original', name: 'Original', desc: 'The classic slate & sky-blue look.',       swatch: ['#0f172a', '#38bdf8'] },
  { id: 'vault',    name: 'Vault',    desc: 'Graphite & brass — precise and premium.', swatch: ['#1c1a17', '#c9a15a'] },
  { id: 'terminal', name: 'Terminal', desc: 'Monospace control panel, cyan accent.',    swatch: ['#0a0e14', '#33c2cf'] },
  { id: 'signal',   name: 'Signal',   desc: 'Bold navy, coral accent, rounded.',        swatch: ['#101b2d', '#ff6a55'] },
];
const DEFAULT_THEME = 'daylight';

// `persist`: only when the user picks a theme. Applying the stored one at
// startup must not write it back — a theme changed meanwhile (another popup,
// Settings elsewhere) would be overwritten by the value read earlier.
function applyTheme(id, { persist = false } = {}) {
  document.body.dataset.theme = id;
  try { localStorage.setItem('otpilotTheme', id); } catch { /* private mode etc. */ }
  if (persist) chrome.storage.local.set({ theme: id });
  const sub = document.getElementById('row-settings-theme-sub');
  if (sub) sub.textContent = THEMES.find(t => t.id === id)?.name ?? id;
}

function renderThemePicker(current) {
  const list = document.getElementById('theme-list');
  if (!list) return;
  list.innerHTML = '';
  THEMES.forEach(t => {
    const row = document.createElement('button');
    row.className = 'theme-row' + (t.id === current ? ' active' : '');
    row.innerHTML = `
      <span class="theme-swatch" style="background:${t.swatch[0]}"><span style="background:${t.swatch[1]}"></span></span>
      <span class="theme-text">
        <span class="theme-name">${t.name}</span>
        <span class="theme-desc">${t.desc}</span>
      </span>
      <span class="theme-check">${t.id === current
        ? '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>'
        : ''}</span>`;
    row.addEventListener('click', () => {
      if (t.id === current) return;
      applyTheme(t.id, { persist: true });
      current = t.id;
      renderThemePicker(current);
    });
    list.appendChild(row);
  });
}

document.getElementById('row-settings-theme').addEventListener('click', () => showSettingsSubview('settings-theme-view'));
document.getElementById('back-settings-theme').addEventListener('click', () => showSettingsSubview('settings-list'));

// ── Plan helpers ─────────────────────────────────────────────────────────────

function canSync(plan) {
  return plan === 'personal' || plan === 'team_lite' || plan === 'team_pro';
}

// ── URL matching ─────────────────────────────────────────────────────────────

function findAccountIndexByHostname(hostname) {
  for (let i = 0; i < accounts.length; i++) {
    const patterns = (accounts[i].urls || '').split('\n').map(s => s.trim()).filter(Boolean);
    if (patterns.some(p => matchesPattern(p, hostname))) return i;
  }
  return -1;
}

async function syncActiveIndexToUrl() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab?.url?.startsWith('http')) {
      const hostname = new URL(tab.url).hostname.toLowerCase();
      _tabHost = hostname;
      activeIndex = findAccountIndexByHostname(hostname);
    } else {
      activeIndex = -1;
    }
  } catch {
    activeIndex = -1;
  }
  tabMatchIndex = activeIndex;
}

// ── Storage ──────────────────────────────────────────────────────────────────

// Ids of the vault items this popup loaded: saveState only deletes those (an
// account added meanwhile from a page isn't in `accounts` and must survive).
let _loadedIds = new Set();

// Vault items that aren't logins (secure notes, servers, API credentials):
// listed and edited in the Vault view next to the logins in `accounts`.
let otherItems = [];

async function loadState() {
  // Accounts live encrypted in the vault (only read once unlocked).
  const key = await VaultKeys.getKey();
  const vaultAccounts = key ? await VaultAccounts.load(key) : [];
  _loadedIds = new Set(vaultAccounts.map(a => a._id));
  otherItems = key ? await VaultAccounts.loadOthers(key) : [];
  return new Promise(r =>
    chrome.storage.local.get(['activeIndex', 'obfuscated', 'userPlan', 'localChangedAt', 'lastSyncedAt', 'tombstones', 'categoryFilter', 'listFilters', 'iconCache'], d => {
      accounts       = vaultAccounts;
      activeIndex    = Math.min(d.activeIndex ?? 0, Math.max(accounts.length - 1, 0));
      obfuscated     = d.obfuscated ?? true;
      filters = loadFilters(d.listFilters, d.categoryFilter);
      iconCache      = d.iconCache ?? {};
      _vaultLoaded   = !!key;
      localChangedAt = d.localChangedAt ?? null;
      lastSyncedAt   = d.lastSyncedAt   ?? null;
      tombstones     = d.tombstones     ?? {};
      applyObfuscateBtn();
      if (d.userPlan && canSync(d.userPlan)) {
        document.querySelector('.kofi-footer').style.display = 'none';
      }
      r();
    })
  );
}

// After "Reset OTPilot on this device" storage is empty and the vault is back
// at first run. A write still in flight from before (a sync finishing its
// request, another open page) must not put data back, so every account/sync
// write goes through this check.
async function deviceWasReset() {
  return (await VaultLock.state()) === 'setup';
}

async function saveState() {
  // Locked (or reset) means no vault key: nothing can be written, and a stale
  // in-memory list mustn't be. Throw, so a sync stops before it records
  // success (lastSyncedAt) for data that was never saved.
  if ((await VaultLock.state()) !== 'unlocked') throw new Error('vault is locked');
  const key = await VaultKeys.getKey();
  await VaultAccounts.save(accounts, key, _loadedIds);
  // Re-read what was stored: entries that came without a password (a 1.x
  // device's blob) keep the vault's, and the list must show it again.
  accounts = await VaultAccounts.load(key);
  _loadedIds = new Set(accounts.map(a => a._id));
  await chrome.storage.local.set({ activeIndex });
}

async function saveTombstones() {
  if (await deviceWasReset()) return;
  await chrome.storage.local.set({ tombstones });
}

async function stampLocalChange() {
  localChangedAt = new Date().toISOString();
  if (await deviceWasReset()) return;
  await chrome.storage.local.set({ localChangedAt });
}

async function writeLastSyncedAt(ts) {
  lastSyncedAt = ts;
  if (await deviceWasReset()) return;
  await chrome.storage.local.set({ lastSyncedAt: ts });
}

function formatRelativeTime(isoStr) {
  const diff = Date.now() - new Date(isoStr).getTime();
  const min  = Math.floor(diff / 60000);
  const hr   = Math.floor(min / 60);
  if (min <  1)  return 'just now';
  if (min < 60)  return `${min}m ago`;
  if (hr  < 24)  return `${hr}h ago`;
  return new Date(isoStr).toLocaleDateString();
}


// ── Status banner ─────────────────────────────────────────────────────────────

let statusTimer = null;
function setStatus(msg, ok = true) {
  const el = document.getElementById('status-msg');
  el.textContent = msg;
  el.className = ok ? 'ok' : 'err';
  clearTimeout(statusTimer);
  statusTimer = setTimeout(() => { el.textContent = ''; el.className = ''; }, 2500);
}

// ── Account bar ──────────────────────────────────────────────────────────────

const AVATAR_COLORS = [
  '#6366f1','#8b5cf6','#ec4899','#f59e0b',
  '#10b981','#3b82f6','#ef4444','#14b8a6',
  '#f97316','#84cc16','#06b6d4','#a78bfa',
];

function accentColor(str) {
  let h = 0;
  for (let i = 0; i < str.length; i++) h = str.charCodeAt(i) + ((h << 5) - h);
  return AVATAR_COLORS[Math.abs(h) % AVATAR_COLORS.length];
}

function nameInitials(name) {
  return (name || '').split(/\s+/).map(w => w[0]).join('').toUpperCase().slice(0, 2) || '?';
}

// ── Categories ────────────────────────────────────────────────────────────────
// A category is just a free-text label stored on each account (acc.category).
// It travels inside the encrypted sync blob automatically. Colors are derived
// deterministically from the label, so the same category looks identical on
// every device without needing to sync a separate registry.

const CATEGORY_COLORS = [
  '#38bdf8','#4ade80','#fbbf24','#a78bfa',
  '#fb7185','#34d399','#f97316','#22d3ee',
];

function categoryColor(name) {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = name.charCodeAt(i) + ((h << 5) - h);
  return CATEGORY_COLORS[Math.abs(h) % CATEGORY_COLORS.length];
}

// Filters, shared by Home and the Vault (saved as `listFilters`): any of
// the picked tags, any of the picked types (Vault only), and "has a 2FA code".
let filters = { tags: [], types: [], twofa: false };


// Unique, sorted category labels present in a list of accounts (defaults to the
// saved set; the vault passes its in-progress `draft` so counts match the rows).
// Every tag of an account or vault entry: the category (first tag) plus the
// rest ("More tags").
function tagsOf(a) {
  return [(a.category || '').trim(), ...(a.moreTags || []).map(t => String(t).trim())].filter(Boolean);
}

// What a search matches for a login (v1 account) or an item entry: title,
// summary, tags, URLs and the values of non-secret fields. Never passwords,
// hidden fields, wallet secrets, file contents or notes.
const SEARCHABLE_KINDS = ['text', 'email', 'url', 'phone', 'date'];
function searchText(entry) {
  const parts = [entry.name, entry.email, ...tagsOf(entry)];
  const fieldValues = (fields, item) => (fields || []).forEach(f => {
    if (!SEARCHABLE_KINDS.includes(f.kind || 'text')) return;
    if (item && Vault.isWalletSecret(item, f)) return;
    if (f.value != null && f.value !== '') parts.push(String(f.value));
  });
  if (entry._kind) {
    const item = entry.item || {};
    parts.push(...(item.urls || []));
    fieldValues(item.fields, item);
  } else {
    parts.push(...String(entry.urls || '').split('\n'));
    fieldValues(entry.customFields);
  }
  return parts.filter(Boolean).join('\n').toLowerCase();
}

function getCategories(list = accounts) {
  return [...new Set(list.flatMap(tagsOf))].sort((a, b) => a.localeCompare(b));
}

function categoryCount(name, list = accounts) {
  return list.filter(a => tagsOf(a).includes(name)).length;
}

// Categories present in the in-progress vault draft (so a label created on one
// account is immediately offered on the others).
function draftCategories() {
  return getCategories(draft);
}

function catDot(name) {
  return `<span class="cat-dot" style="background:${categoryColor(name)}"></span>`;
}

function loadFilters(saved, legacyCategory) {
  const f = { tags: [], types: [], twofa: false };
  if (saved && typeof saved === 'object') {
    f.tags = Array.isArray(saved.tags) ? saved.tags.map(String) : [];
    f.types = Array.isArray(saved.types) ? saved.types.map(String) : [];
    f.twofa = !!saved.twofa;
  } else if (legacyCategory) f.tags = [String(legacyCategory)]; // 2.0's single category
  return f;
}

function saveFilters() {
  chrome.storage.local.set({ listFilters: filters });
}

// Types only count where they apply (the Vault); Home keeps them for it.
const filterCount = ({ types = true } = {}) => filters.tags.length + (types ? filters.types.length : 0) + (filters.twofa ? 1 : 0);
const hasTwofa = e => !!(e?.secret || e?.item?.totp?.secret);

function matchesFilters(e, { types = true } = {}) {
  if (filters.twofa && !hasTwofa(e)) return false;
  if (filters.tags.length && !tagsOf(e).some(t => filters.tags.includes(t))) return false;
  if (types && filters.types.length && !filters.types.includes(entryType(e))) return false;
  return true;
}

function clearFilters() {
  filters = { tags: [], types: [], twofa: false };
  saveFilters();
}

// The tag a new item gets so it stays visible under the filters (one tag picked).
const filterTag = () => (filters.tags.length === 1 ? filters.tags[0] : '');

// Drops filters on tags / types the list no longer has, so a stale one can't
// hide everything.
function pruneFilters(list, { types = true } = {}) {
  const tags = new Set(getCategories(list));
  const kinds = new Set(list.map(entryType));
  const before = filterCount({ types });
  filters.tags = filters.tags.filter(t => tags.has(t));
  if (types) filters.types = filters.types.filter(t => kinds.has(t));
  if (filterCount({ types }) !== before) saveFilters();
}

// The Filter button beside a search box, the active filters as chips under
// it (each with ✕), and the panel the button opens: 2FA, types (Vault, when
// there's more than one), tags — with counts. Changes apply at once.
function renderFilters({ button, chips, list, types = false, onChange }) {
  if (!button || !chips) return;
  // Only the Vault sees every item: Home (logins) never drops a filter on a
  // tag only notes or other items carry.
  if (types) pruneFilters(list, { types });
  const kinds = types ? [...new Set(list.map(entryType))] : [];
  const tags = getCategories(list);
  const n = filterCount({ types });
  button.classList.toggle('on', n > 0);
  button.querySelector('.flt-n').textContent = n || '';
  button.hidden = !tags.length && kinds.length < 2 && !list.some(hasTwofa) && !n;
  button.onclick = () => toggleFilterPanel(button, { list, types, kinds, tags, onChange });

  const chip = (label, dot, remove) => {
    const el = document.createElement('span');
    el.className = 'flt-chip';
    el.innerHTML = `${dot}${esc(label)}<button type="button" aria-label="Remove ${esc(label)} filter">✕</button>`;
    el.querySelector('button').addEventListener('click', () => { remove(); saveFilters(); onChange(); });
    return el;
  };
  chips.innerHTML = '';
  if (filters.twofa) chips.appendChild(chip('2FA code', '', () => { filters.twofa = false; }));
  if (types) for (const t of filters.types) chips.appendChild(chip(`${typeLabel(t)}s`, '', () => { filters.types = filters.types.filter(x => x !== t); }));
  for (const t of filters.tags) chips.appendChild(chip(t, catDot(t), () => { filters.tags = filters.tags.filter(x => x !== t); }));
  chips.style.display = n ? '' : 'none';
}

function toggleFilterPanel(button, opts) {
  const open = document.getElementById('flt-panel');
  if (open) { open.remove(); if (open.dataset.for === button.id) return; }
  const { list, types, kinds, onChange } = opts;
  const panel = document.createElement('div');
  panel.id = 'flt-panel';
  panel.dataset.for = button.id;
  const order = Object.keys(Vault.TYPES);
  const row = (cls, value, label, count, on, dot = '') => `<label class="flt-row${on ? ' on' : ''}"><input type="checkbox" class="${cls}" value="${esc(value)}"${on ? ' checked' : ''}>${dot}<span class="flt-label">${esc(label)}</span><span class="flt-count">${count}</span></label>`;
  const render = () => {
    const shown = list.filter(e => matchesFilters(e, { types })).length;
    panel.innerHTML = `
      <div class="flt-sec">Show only</div>
      ${row('flt-2fa', '1', 'With a 2FA code', list.filter(hasTwofa).length, filters.twofa)}
      ${kinds.length > 1 ? `<div class="flt-sec">Type</div><div class="flt-grid">${kinds.sort((a, b) => order.indexOf(a) - order.indexOf(b))
        .map(t => row('flt-type', t, `${typeLabel(t)}s`, list.filter(e => entryType(e) === t).length, filters.types.includes(t))).join('')}</div>` : ''}
      ${opts.tags.length ? `<div class="flt-sec">Tags</div><div class="flt-tags">${opts.tags
        .map(t => row('flt-tag', t, t, categoryCount(t, list), filters.tags.includes(t), catDot(t))).join('')}</div>` : ''}
      <div class="flt-foot"><button type="button" class="flt-clear">Clear all</button><button type="button" class="flt-done">Show ${shown} item${shown === 1 ? '' : 's'}</button></div>`;
    panel.querySelectorAll('input').forEach(i => i.addEventListener('change', () => {
      const pick = (arr, v) => (i.checked ? [...new Set([...arr, v])] : arr.filter(x => x !== v));
      if (i.classList.contains('flt-2fa')) filters.twofa = i.checked;
      if (i.classList.contains('flt-type')) filters.types = pick(filters.types, i.value);
      if (i.classList.contains('flt-tag')) filters.tags = pick(filters.tags, i.value);
      saveFilters();
      onChange();
      render();
    }));
    panel.querySelector('.flt-clear').addEventListener('click', () => { clearFilters(); onChange(); render(); });
    panel.querySelector('.flt-done').addEventListener('click', () => panel.remove());
  };
  render();
  button.closest('.lc-col, .acc-col, .acc-list-col, #accounts-view, #home-view').appendChild(panel);
  const r = button.getBoundingClientRect();
  const host = panel.offsetParent?.getBoundingClientRect() || { top: 0, left: 0 };
  panel.style.top = `${r.bottom - host.top + 6}px`;
  const close = ev => {
    if (!document.body.contains(panel)) return document.removeEventListener('mousedown', close, true);
    if (!panel.contains(ev.target) && !button.contains(ev.target)) { panel.remove(); document.removeEventListener('mousedown', close, true); }
  };
  document.addEventListener('mousedown', close, true);
}

// ── Site icons ────────────────────────────────────────────────────────────────
// The avatar shows the site's favicon when one is cached locally (resolved by the
// background SW from the backend), falling back to the letter avatar.

// Mirror of normalizeIconDomain in background.js / api/src/routes/icons.rs.
function normalizeIconDomain(input) {
  if (!input) return null;
  let d = String(input).trim().toLowerCase()
    .replace(/^\*\./, '').replace(/^https?:\/\//, '').replace(/^www\./, '');
  d = d.split('/')[0].split(':')[0].replace(/\.+$/, '');
  if (!d || d.length > 253 || !d.includes('.')) return null;
  if (!/^[a-z0-9.-]+$/.test(d)) return null;
  return d;
}

// A login (v1 account, `urls` one per line) or a vault entry wrapping an
// item (shared ones too: `item.urls`).
function accountIconDomain(acc) {
  const urls = acc.urls ?? (acc.item?.urls || []).join('\n');
  return normalizeIconDomain(acc.domain || acc.item?.iconDomain) || normalizeIconDomain((urls || '').split('\n')[0]);
}

function accountIconDataUrl(acc) {
  const d = accountIconDomain(acc);
  const e = d && iconCache[d];
  if (e && e.dataUrl) return e.dataUrl;
  return d ? null : relatedIconDataUrl(acc);
}

// An item with no website of its own (a note, a key…) shows the icon of a
// related login: the first one it links that has an icon, else the first
// that links it. While the vault is open its draft is the list (unsaved links
// and deletions count), elsewhere the saved logins.
function relatedIconDataUrl(acc) {
  if (acc._kind !== 'item' || !acc._id) return null;
  const vaultOpen = document.getElementById('settings-panel')?.style.display !== 'none';
  const list = vaultOpen ? draft.filter(d => !d._kind) : accounts;
  const logins = new Map(list.filter(a => a._id).map(a => [a._id, a]));
  const own = (acc.item?.links || []).map(id => logins.get(id)).filter(Boolean);
  const back = [...logins.values()].filter(a => (a.links || []).includes(acc._id));
  for (const login of [...own, ...back]) {
    const e = iconCache[accountIconDomain(login)];
    if (e && e.dataUrl) return e.dataUrl;
  }
  return null;
}

function avatarHTML(acc, extraClass = '') {
  const cls = ('acc-av ' + extraClass).trim();
  const url = accountIconDataUrl(acc);
  if (url) return `<img class="${cls}" src="${url}" alt="">`;
  return `<span class="${cls}" style="background:${accentColor(acc.name || '')}">${esc(nameInitials(acc.name))}</span>`;
}

function avatarNode(acc, extraClass = '') {
  const tmp = document.createElement('template');
  tmp.innerHTML = avatarHTML(acc, extraClass);
  return tmp.content.firstChild;
}

// All distinct icon domains across saved accounts and the items shared with
// this user (the full set: the background prunes icons of any other domain).
function iconDomains() {
  const shared = sharedItems.map(s => accountIconDomain({ item: s.item }));
  const others = otherItems.map(item => accountIconDomain({ item }));
  return [...new Set([...accounts.map(accountIconDomain), ...shared, ...others].filter(Boolean))];
}

// Best-effort: if the popup's active tab happens to be the site an account was
// just saved for (the common case — filling in the account while sitting on its
// 2FA page), grab its declared favicon so the backend doesn't have to blind-fetch
// the homepage. Some sites (e.g. Binance) return an anti-bot challenge page to a
// server-side fetch but obviously already rendered fine in the user's own tab.
async function activeTabIconHint() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id || !tab.url?.startsWith('http')) return {};
    const hostname = new URL(tab.url).hostname.toLowerCase();
    const [{ result } = {}] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => {
        const link = document.querySelector('link[rel~="icon"], link[rel="apple-touch-icon"], link[rel="shortcut icon"]');
        const href = link?.getAttribute('href');
        return href ? new URL(href, location.href).href : null;
      },
    });
    return result ? { [hostname]: result } : {};
  } catch {
    return {}; // no scripting access on this tab (chrome://, web store, etc.) — fine, best-effort
  }
}

// The domains whose icons are on screen in Home: asked for first.
function visibleIconDomains() {
  const out = [homeAccount(), ...[...document.querySelectorAll('#home-list .lc-row')]
    .filter(row => {
      const r = row.getBoundingClientRect();
      return r.height > 0 && r.bottom > 0 && r.top < window.innerHeight;
    })
    .map(row => row.iconOf)];
  return out.map(acc => acc && accountIconDomain(acc)).filter(Boolean);
}

// Ask the background SW to resolve+cache any missing icons. It stores them as
// they arrive; the listener below shows them.
function requestIcons(hints = {}) {
  if (!chrome.runtime?.id) return;
  const all = iconDomains();
  if (!all.length) return;
  const domains = [...new Set([...visibleIconDomains().filter(d => all.includes(d)), ...all])];
  // prune: once this is the full set (shared items loaded), so the SW can
  // evict icons of deleted accounts.
  chrome.runtime.sendMessage({ action: 'resolveIcons', domains, hints, prune: _sharedKnown }, () => chrome.runtime.lastError);
  resumeIconsLater();
}

// While this popup stays open, what's still missing is asked for again (a slow
// or briefly unreachable server): a few times, further apart, starting over
// only when icons have come since. The background decides what to ask.
const ICON_RESUME_AFTER = [20_000, 60_000, 150_000, 360_000];
let _iconResume = null, _iconResumes = 0;
function resumeIconsLater() {
  clearTimeout(_iconResume);
  if (_iconResumes >= ICON_RESUME_AFTER.length || iconDomains().every(d => iconCache[d])) return;
  _iconResume = setTimeout(() => { _iconResumes++; requestIcons(); }, ICON_RESUME_AFTER[_iconResumes]);
}

// Puts `acc`'s icon in `av`'s place when it changed. Only the avatar: the row,
// its focus and the list's scroll stay.
function swapAvatar(av, acc, cls) {
  if (!av || !acc) return;
  const url = accountIconDataUrl(acc);
  if (url ? av.getAttribute('src') === url : !av.hasAttribute('src')) return;
  av.replaceWith(avatarNode(acc, cls));
}

function refreshIcons() {
  for (const row of document.querySelectorAll('#home-list .lc-row')) swapAvatar(row.querySelector('.acc-av'), row.iconOf);
  // The big icon above the code only shows a real favicon.
  const acc = homeAccount();
  const url = acc && accountIconDataUrl(acc);
  const big = document.getElementById('account-big-icon');
  if (url && big.querySelector('img')?.getAttribute('src') !== url) big.innerHTML = `<img src="${url}" alt="">`;
  refreshHomeRelatedAvatars();
  if (document.getElementById('settings-panel')?.style.display !== 'none') refreshVaultAvatars();
}

// Batches land close together: drawn once.
let _iconsDue = null;
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes.iconCache) return;
  const next = changes.iconCache.newValue ?? {};
  if (Object.keys(next).some(d => !iconCache[d])) _iconResumes = 0;
  iconCache = next;
  _iconsDue ??= setTimeout(() => { _iconsDue = null; refreshIcons(); }, 100);
});

// The account matching the active tab's URL, set once by syncActiveIndexToUrl()
// at popup open. Kept separate from activeIndex (which changes freely as the
// user browses the list) purely to keep showing the "this tab" dot/badge on
// the right row even after they've clicked over to look at something else.
let tabMatchIndex = -1;

// Logins shared with this user (a teammate's share, or an item of one of
// their collections) show on Home after their own, with the code, sign-in
// details, Fill and Open & sign in. One of them is selected by item id
// (activeSharedId); activeIndex keeps pointing at an own account.
let activeSharedId = null;
let _tabHost = null; // the active tab's host (a shared login can match it once loaded)
// A shared login is picked for the tab at most once (the first load that
// finds one), and never after the user picked an account themselves.
let _homeChosen = false;
let _sharedTabTried = false;

function homeShared() {
  return sharedItems.filter(s => s.item?.type === 'login')
    .map(s => ({ ...VaultAccounts.toAccount(s.item), _shared: sharedEntryOf(s) }))
    .sort((a, b) => (a.name || '').localeCompare(b.name || ''));
}

// The account Home shows: the selected shared login, or the own one.
function homeAccount() {
  if (activeSharedId) return homeShared().find(a => a._id === activeSharedId) || null;
  return accounts[activeIndex] || null;
}

function selectOwn(i) {
  _homeChosen = true;
  activeIndex = i;
  activeSharedId = null;
  chrome.storage.local.set({ activeIndex }); // only the selection changed
  renderAccountBar();
  startTimer();
}

function selectShared(id) {
  _homeChosen = true;
  activeSharedId = id;
  renderAccountBar();
  startTimer();
}

// Once shared items load: with no own account for the active tab, a shared
// login that matches it is selected (like an own one at popup open).
function selectSharedForTab() {
  if (_sharedTabTried || _homeChosen || !_tabHost || activeSharedId || tabMatchIndex >= 0) return;
  const hit = homeShared().find(a => String(a.urls || '').split('\n').map(u => u.trim()).filter(Boolean).some(p => matchesPattern(p, _tabHost)));
  if (!hit) return; // a later load (e.g. after a failed one) may still find it
  _sharedTabTried = true;
  activeSharedId = hit._id;
  _sharedTabMatch = hit._id;
  renderAccountBar();
  startTimer();
}
let _sharedTabMatch = null;

// ── Empty vault: "Add your first login" ──────────────────────────────────────
// Home with nothing of the user's own and nothing shared with them shows the
// ways to add a first login instead of an empty list. Until that's known
// (vault read, shared items, the first sync, whether the account has data to
// restore) the columns stay blank, so it never flashes.
let _vaultLoaded = false;
let _liveCodes = 0;        // live 2FA codes shared with me (#shared-section)
// Once decided: { signedIn, restore, getting }. `getting`: sync is on and this
// browser never got a whole copy — 'loading', 'failed' or 'signin'.
let _emptyState = null;
let _emptySeq = 0;
// The save or import under way started from an empty vault: back to Home after.
let _firstLoginFlow = false;
// The longest Home waits, all steps together, before it says what it knows.
const EMPTY_WAIT_MS = 6000;
// What still loads at popup open and could put something on Home.
let _homeReady = Promise.resolve();
// A sync that may bring the first copy of the vault is running.
let _firstPulling = false;
let _autoPulled = false;

const ownEmpty = () => !accounts.length && !otherItems.length;
// Every item pulled at least once, and no restore left half done.
// (An unfinished "Start fresh": this vault is the copy the account gets.)
const wholeCopy = async () => !!(await CloudSync.startFreshPending()) ||
  (!!(await chrome.storage.local.get(VaultSync.STATE))[VaultSync.STATE]?.pulled && !(await unfinishedRestore()));

// A restore whose key is saved and whose blob isn't merged yet, on disk: every
// sync until it is merges the blob as a restore (syncV1Blob), however it was
// started. Another account signing in drops it; so do turning sync off
// (CloudSync.deleteSyncKey) and signing out.
const RESTORE_UNFINISHED = 'restoreUnfinished';
async function unfinishedRestore() {
  const { [RESTORE_UNFINISHED]: restore, cloudSession } = await chrome.storage.local.get([RESTORE_UNFINISHED, 'cloudSession']);
  if (!restore) return null;
  if (!cloudSession || cloudSession.user?.id === restore.user) return restore;
  // Another account: it never gets the vault being restored (the marker goes too).
  await CloudSync.deleteSyncKey();
  return null;
}
const WAIT_TEXT = {
  loading: 'Getting your saved logins…',
  failed: "Couldn't get your saved logins yet.",
  signin: 'Sign in to get your saved logins.',
};

function renderHomeEmpty(query) {
  const view = document.getElementById('home-view');
  const empty = _vaultLoaded && !query && ownEmpty() && !sharedItems.length && !_liveCodes;
  const show = empty && !!_emptyState && !_emptyState.getting;
  const waiting = empty && !show;
  view.classList.toggle('home-pending', !_vaultLoaded);
  view.classList.toggle('home-empty-on', show || waiting);
  document.getElementById('home-empty').hidden = !show;
  const wait = document.getElementById('home-wait');
  wait.hidden = !waiting;
  if (waiting) {
    const getting = _emptyState?.getting;
    const text = getting ? WAIT_TEXT[getting] : 'Loading…';
    const label = document.getElementById('home-wait-text');
    if (label.textContent !== text) label.textContent = text; // announced once
    wait.setAttribute('aria-busy', String(!getting || getting === 'loading'));
    const retry = document.getElementById('home-wait-retry');
    retry.hidden = !getting;
    retry.textContent = getting === 'signin' ? 'Sign in' : 'Try again';
  }
  if (!show) return;
  const { signedIn, restore } = _emptyState;
  document.getElementById('he-restore').hidden = !restore;
  document.getElementById('he-import').classList.toggle('primary', !restore);
  document.getElementById('he-signin').hidden = signedIn;
}

async function decideHomeEmpty() {
  const seq = ++_emptySeq;
  const late = new Promise(r => setTimeout(r, EMPTY_WAIT_MS));
  const within = (promise, fallback) => Promise.race([promise, late.then(() => fallback)]);
  const settled = await within(_homeReady.then(() => true), false);
  let signedIn = false, restore = false, getting = null;
  try {
    signedIn = !!(await chrome.storage.local.get('cloudSession')).cloudSession;
    if (ownEmpty()) {
      let { userPlan } = await chrome.storage.local.get('userPlan');
      // Unknown (offline) stays unknown: it must not look like a plan without sync.
      if (signedIn && !userPlan) userPlan = (await within(CloudSync.syncUser().catch(() => null)))?.plan;
      if (await CloudSync.isSyncEnabled()) {
        if (!userPlan || canSync(userPlan)) {
          // Not asked from another view: a new key being set up syncs there.
          if (signedIn && !_autoPulled && !_syncInProgress && !(await wholeCopy()) &&
              document.getElementById('home-view').style.display !== 'none') {
            _autoPulled = true;
            await within(silentPullSync());
          }
          if (_firstPulling || !(await wholeCopy())) {
            getting = !signedIn ? 'signin' : (_syncInProgress || !settled) ? 'loading' : 'failed';
          }
        }
      } else if (signedIn && canSync(userPlan)) {
        // Sync was never set up here: the account's saved data comes first, or
        // an import would make a second copy of it. Unknown (offline, a server
        // error) counts as data, as in the Sync view.
        restore = await within(CloudSync.serverHasData().catch(() => true), true);
      }
      if (['team_lite', 'team_pro'].includes(userPlan) && !_teamPlan) await within(refreshSharedItems());
    }
  } catch { /* offline: offer what works without the account */ }
  if (seq !== _emptySeq) return;
  _emptyState = { signedIn, restore, getting };
  renderAccountBar();
}

document.getElementById('home-wait-retry').addEventListener('click', async () => {
  if (_emptyState?.getting === 'signin') { showView('sync'); return; }
  _emptyState = { ..._emptyState, getting: 'loading' };
  renderAccountBar();
  await CloudSync.syncUser().catch(() => {});
  await silentPullSync();
  await decideHomeEmpty();
});

// Whether importing now could end up beside (or over) what the account holds
// and this browser hasn't got yet.
async function restorePending() {
  const { cloudSession, userPlan } = await chrome.storage.local.get(['cloudSession', 'userPlan']);
  if (!cloudSession || (userPlan && !canSync(userPlan))) return false;
  if ((await CloudSync.isSyncEnabled()) && (await wholeCopy())) return false;
  return CloudSync.serverHasData().catch(() => true);
}

// Asked before any import; false when it shouldn't go on.
async function importAllowed() {
  if (!(await restorePending())) return true;
  const answer = await askConfirm({
    title: 'Restore your saved logins first?',
    text: 'Your account already has saved logins. Restore them first, or importing may leave duplicates or older passwords.',
    confirm: 'Restore', alt: 'Import anyway', danger: false,
  });
  if (answer === true) showView((await CloudSync.isSyncEnabled()) ? 'home' : 'sync');
  return answer === 'alt';
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  const session = changes.cloudSession;
  if ((session && !!session.oldValue !== !!session.newValue) || changes.syncEnabled) {
    _emptyState = null;
    if (_vaultLoaded) decideHomeEmpty();
  }
});

document.getElementById('he-restore').addEventListener('click', () => showView('sync'));
document.getElementById('he-signin-link').addEventListener('click', () => showView('sync'));
document.getElementById('he-import').addEventListener('click', () => {
  _firstLoginFlow = true;
  showView('settings');
  document.getElementById('row-settings-csv-import').click();
  document.getElementById('csv-import-pick').focus();
});
document.getElementById('he-add').addEventListener('click', e => {
  e.stopPropagation(); // the document click closes add menus
  _firstLoginFlow = true;
  showView('accounts');
  toggleAddMenu('add-type-menu', addToDraft);
  document.querySelector('#add-type-menu .add-type')?.focus();
});

// Back to Home on the first login, with it selected.
function showFirstLogin(id, message) {
  _firstLoginFlow = false;
  const index = accounts.findIndex(a => a._id === id);
  if (index >= 0) selectOwn(index);
  showView('home');
  setStatus(message);
}

function renderAccountBar() {
  // Home lists shared logins too: they count for the 2FA filter.
  renderFilters({ button: document.getElementById('home-filter'), chips: document.getElementById('home-cat-bar'), list: [...accounts, ...homeShared()], onChange: renderAccountBar });

  const list = document.getElementById('home-list');
  const countEl = document.getElementById('home-count');
  const q = (document.getElementById('home-search')?.value || '').trim().toLowerCase();

  const matchesQuery = acc => !q || searchText(acc).includes(q);
  const entries = accounts
    .map((acc, i) => ({ acc, i }))
    .filter(e => matchesFilters(e.acc, { types: false }))
    .filter(e => matchesQuery(e.acc));
  const allShared = homeShared();
  // Shared logins carry no tags of this user's: hidden while a tag is picked.
  const shared = allShared.filter(a => !filters.tags.length && matchesFilters(a, { types: false })).filter(matchesQuery);
  const total = accounts.length + allShared.length;
  renderHomeEmpty(q);

  // While searching, non-login items (own + shared) match too.
  const vaultItems = !q ? [] : [
    ...otherItems.map(entryOf),
    ...sharedItems.filter(s => s.item?.type !== 'login').map(sharedEntryOf),
  ].filter(e => matchesFilters(e, { types: false }) && searchText(e).includes(q))
    .sort((a, b) => (a.name || '').localeCompare(b.name || ''));

  countEl.textContent = q
    ? `${entries.length + shared.length + vaultItems.length} result${entries.length + shared.length + vaultItems.length === 1 ? '' : 's'}`
    : filterCount({ types: false }) ? `${entries.length + shared.length} of ${total} accounts`
      : `${total} account${total === 1 ? '' : 's'}`;

  list.innerHTML = '';
  if (!entries.length && !shared.length && !vaultItems.length) {
    const empty = document.createElement('div');
    empty.className = 'lc-empty';
    empty.textContent = q ? `Nothing matches "${q}"` : !total ? 'No logins yet — add one with the + button' : 'No account matches the filters';
    list.appendChild(empty);
    return;
  }

  entries.forEach(({ acc, i }) => {
    const row = document.createElement('button');
    row.className = 'lc-row' + (i === activeIndex && !activeSharedId ? ' sel' : '');

    const av = avatarNode(acc);
    row.iconOf = acc;

    const cat = (acc.category || '').trim();
    const text = document.createElement('span');
    text.className = 'lc-row-text';
    text.innerHTML = `<span class="lc-row-name">${cat ? catDot(cat) : ''}${esc(acc.name || 'Unnamed')}${sharedBadgeHTML(findSharedCode(acc))}</span>` +
      (acc.email ? `<span class="lc-row-sub">${esc(acc.email)}</span>` : '');

    row.append(av, text);

    if (i === tabMatchIndex) {
      const dot = document.createElement('span');
      dot.className = 'lc-row-tab-dot';
      dot.title = 'Matches this tab';
      row.appendChild(dot);
    }

    row.addEventListener('click', () => selectOwn(i));
    // "Open & sign in", shown on the row being hovered or focused (beside
    // the row's button: a button can't hold another).
    const item = document.createElement('div');
    item.className = 'lc-item';
    item.appendChild(row);
    if (canLaunch(acc)) {
      const launch = document.createElement('button');
      launch.className = 'lc-launch';
      launch.title = 'Open and sign in';
      launch.setAttribute('aria-label', `Open ${acc.name || 'this site'} and sign in`);
      launch.innerHTML = SVG_SIGN_IN;
      launch.addEventListener('click', () => launchAccount(acc));
      item.appendChild(launch);
    }
    list.appendChild(item);
  });

  if (shared.length) {
    const head = document.createElement('div');
    head.className = 'lc-section';
    head.textContent = 'Shared with you';
    list.appendChild(head);
  }
  shared.forEach(acc => {
    const row = document.createElement('button');
    row.className = 'lc-row lc-row-shared' + (acc._id === activeSharedId ? ' sel' : '');
    const text = document.createElement('span');
    text.className = 'lc-row-text';
    text.innerHTML = '<span class="lc-row-name"></span><span class="lc-row-sub"></span>';
    text.querySelector('.lc-row-name').textContent = acc.name || 'Unnamed';
    text.querySelector('.lc-row-sub').textContent = acc.email || `Shared · ${acc._shared.collectionName}`;
    row.title = `Shared · ${acc._shared.collectionName}`;
    row.append(avatarNode(acc), text);
    row.iconOf = acc;
    if (acc._id === _sharedTabMatch) {
      const dot = document.createElement('span');
      dot.className = 'lc-row-tab-dot';
      dot.title = 'Matches this tab';
      row.appendChild(dot);
    }
    row.addEventListener('click', () => selectShared(acc._id));
    const item = document.createElement('div');
    item.className = 'lc-item';
    item.appendChild(row);
    if (canLaunch(acc)) {
      const launch = document.createElement('button');
      launch.className = 'lc-launch';
      launch.title = 'Open and sign in';
      launch.setAttribute('aria-label', `Open ${acc.name || 'this site'} and sign in`);
      launch.innerHTML = SVG_SIGN_IN;
      launch.addEventListener('click', () => launchAccount(acc));
      item.appendChild(launch);
    }
    list.appendChild(item);
  });

  if (vaultItems.length) {
    const head = document.createElement('div');
    head.className = 'lc-section';
    head.textContent = 'Vault items';
    list.appendChild(head);
  }
  vaultItems.forEach(e => {
    const row = document.createElement('button');
    row.className = 'lc-row lc-row-item';
    const text = document.createElement('span');
    text.className = 'lc-row-text';
    text.innerHTML = '<span class="lc-row-name"></span><span class="lc-row-sub"></span>';
    text.querySelector('.lc-row-name').textContent = e.name || `Untitled ${typeLabel(e.type).toLowerCase()}`;
    text.querySelector('.lc-row-sub').textContent = [typeLabel(e.type), e.email].filter(Boolean).join(' · ');
    row.append(avatarNode(e), text);
    row.iconOf = e;
    row.addEventListener('click', () => showView('accounts', { openItemId: e._id }));
    const item = document.createElement('div');
    item.className = 'lc-item';
    item.appendChild(row);
    list.appendChild(item);
  });
}

// ── Open & sign in ────────────────────────────────────────────────────────────
// Opens the login's first website in a new tab; the background then fills
// the sign-in there (forms.js continueLaunch) and the usual auto-fill the 2FA
// code. Only for logins with a website.
const SVG_SIGN_IN = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
  <path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4"/><polyline points="10 17 15 12 10 7"/><line x1="15" y1="12" x2="3" y2="12"/>
</svg>`;

const canLaunch = acc => !!acc?._id && String(acc.urls || '').split('\n').some(u => u.trim());

async function launchAccount(acc) {
  let res;
  try { res = await chrome.runtime.sendMessage({ action: 'vaultLaunch', id: acc._id }); } catch { res = null; }
  if (res?.ok) { window.close(); return; }
  setStatus(res?.error === 'no-url' ? 'This account has no website to open' : 'Could not open the site', false);
}

document.getElementById('home-search').addEventListener('input', renderAccountBar);

// ── OTP display loop ──────────────────────────────────────────────────────────

// refreshDisplay() is called from several places that can overlap (the 1s
// timer tick, an account switch, icon resolution landing) — it awaits Web
// Crypto, so an older call can still be in flight when a newer one starts.
// Bumped at the top of each call; a call whose generation no longer matches
// by the time its await resolves belongs to a stale account/moment and must
// not overwrite the display or currentCode with outdated results.
let _displayGen = 0;

// Fill Page stays disabled while a request of it is under way, whatever the
// every-second redraw says.
let _fillingPage = false;
const setFillEnabled = enabled => { document.getElementById('btn-fill').disabled = _fillingPage || !enabled; };

async function refreshDisplay() {
  const gen = ++_displayGen;
  const display   = document.getElementById('otp-display');
  const nameLabel = document.getElementById('account-name');
  const countdown = document.getElementById('countdown');
  const bar       = document.getElementById('progress-bar');
  const btnCopy   = document.getElementById('btn-copy');
  const btnEdit   = document.getElementById('btn-edit-account');
  const bigIcon   = document.getElementById('account-big-icon');

  const acc = homeAccount();
  btnEdit.disabled = !acc;
  // Fill Page needs only a sign-in or a code to fill with: without a 2FA
  // code it stays on screen alone (.can-fill).
  document.getElementById('home-detail').classList.toggle('can-fill', canFillSignIn(acc));

  // Drop the previous account's code and disable Copy/Fill immediately,
  // before any await below — otherwise a click during the brief window while
  // this generation's generateTOTP() is still pending would act on the
  // previous account's still-enabled button and still-cached currentCode.
  // Re-enabled further down only once (and if) this generation wins.
  btnCopy.disabled = true;
  setFillEnabled(canFillSignIn(acc));
  currentCode = '';

  if (!acc) {
    document.getElementById('btn-launch').hidden = true;
    renderHomeCreds(null);
    document.getElementById('home-detail').classList.remove('no-code');
    bigIcon.innerHTML = '';
    nameLabel.textContent = '';
    display.textContent = '••• •••';
    display.className = 'dim';
    countdown.textContent = accounts.length > 0 || homeShared().length
      ? 'No account for this page'
      : 'Add a login with the + button';
    bar.style.width = '0%';
    btnCopy.disabled = true;
    setFillEnabled(false);
    currentCode = '';
    return;
  }

  nameLabel.innerHTML = esc(acc.name || '') + sharedBadgeHTML(findSharedCode(acc));
  document.getElementById('btn-launch').hidden = !canLaunch(acc);
  renderHomeCreds(acc);
  // Without a 2FA code the code block and Copy / Fill step aside: the
  // account's details are what there is to show.
  document.getElementById('home-detail').classList.toggle('no-code', !acc.secret);

  // Only the real site favicon, never the letter-avatar fallback — this is
  // decorative extra space, not a place to render initials twice.
  const bigIconUrl = accountIconDataUrl(acc);
  bigIcon.innerHTML = bigIconUrl ? `<img src="${bigIconUrl}" alt="">` : '';

  if (!acc.secret) {
    display.textContent = 'No 2FA code';
    display.className = 'dim';
    countdown.textContent = acc.password ? '' : 'Add a password or 2FA secret in Accounts';
    bar.style.width = '0%';
    btnCopy.disabled = true;
    currentCode = '';
    return;
  }

  try {
    const code = await generateTOTP(acc.secret);
    if (gen !== _displayGen) return; // a newer refresh has since started — don't stomp its result
    currentCode = code;
    display.textContent = obfuscated ? '••• •••' : code.slice(0, 3) + ' ' + code.slice(3);
    display.className = obfuscated ? 'dim' : '';

    const rem = totpRemaining();
    countdown.textContent = 'Refreshes in ' + rem + 's';
    bar.style.width = (rem / 30 * 100) + '%';
    bar.style.background = rem <= 5 ? 'var(--warning)' : 'var(--accent-2)';

    btnCopy.disabled = false;
    setFillEnabled(true);
  } catch {
    if (gen !== _displayGen) return;
    display.textContent = 'Invalid secret';
    display.className = 'error';
    countdown.textContent = '';
    bar.style.width = '0%';
    btnCopy.disabled = true;
    setFillEnabled(canFillSignIn(acc));
    currentCode = '';
  }
}

// The account's details under the code on Home, grouped like the editor:
// Sign-in (username, password, website), each custom-field section, notes,
// and related items — a related note / card / server opens in place with its
// fields, a related login is selected. Re-rendered only when the account or
// what it shows changes, not on every timer tick (that would reset Show and
// eat clicks).
let _homeCredsKey = null;
let _homeOpenRelated = new Set(); // related items expanded on Home

// Every personal item as { id, kind, name, sub, links, acc | item }.
function homeVaultEntries() {
  return [
    ...accounts.map(a => ({ id: a._id, kind: 'login', name: a.name || 'Unnamed', sub: a.email || '', links: a.links || [], acc: a })),
    ...otherItems.map(item => ({ id: item.id, kind: item.type, name: item.title || `Untitled ${typeLabel(item.type).toLowerCase()}`, sub: typeLabel(item.type), links: item.links || [], item })),
  ];
}

function homeRelated(acc) {
  if (!acc?._id) return [];
  const all = homeVaultEntries();
  const out = new Map();
  for (const id of acc.links || []) {
    const e = all.find(x => x.id === id);
    if (e && e.id !== acc._id) out.set(id, e);
  }
  for (const e of all) if (e.id !== acc._id && e.links.includes(acc._id)) out.set(e.id, e);
  return [...out.values()].sort((a, b) => a.name.localeCompare(b.name));
}

// A saved website pattern as a URL to open (plain http only for local hosts),
// or null — the same rule as the background's launchUrlOf.
function siteUrl(pattern) {
  let u = String(pattern || '').trim();
  if (!u) return null;
  if (!/^https?:\/\//i.test(u)) {
    u = u.replace(/^\*\./, '');
    const host = u.split(/[/?#]/)[0].replace(/:\d+$/, '').toLowerCase();
    const local = host === 'localhost' || /^\d{1,3}(\.\d{1,3}){3}$/.test(host);
    u = `${local ? 'http' : 'https'}://${u}`;
  }
  try { const url = new URL(u); return /^https?:$/.test(url.protocol) && !url.hostname.includes('*') ? url.href : null; } catch { return null; }
}

async function homeCopy(value, label) {
  try { await clipboardWrite(value); setStatus(`${label} copied`); }
  catch { setStatus('Could not copy — the browser blocked the clipboard', false); }
}

// One label | value row; secret values masked with Show.
// No label: the value takes the row (a section's only text, like notes).
// `guard`: a wallet secret, shown / copied only after the master password.
// `question`: a security question — its label (the question) on a line of
// its own, whole, the answer under it.
function homeRow({ label, value, secret = false, multiline = false, open = null, file = false, guard = false, question = false }) {
  const el = document.createElement('div');
  el.className = 'home-cred' + (multiline ? ' multiline' : '') + (label ? '' : ' full') + (question ? ' question' : '');
  el.innerHTML = `<span class="home-cred-label"></span><span class="home-cred-value"></span><span class="home-cred-actions"></span>`;
  if (label) el.querySelector('.home-cred-label').textContent = label;
  else el.querySelector('.home-cred-label').remove();
  const valueEl = el.querySelector('.home-cred-value');
  // A file: its name and size, Copy (text files) and Download.
  if (file) {
    const f = Vault.fileOf(value);
    valueEl.textContent = f ? `${f.name} · ${formatBytes(f.size)}` : '';
    const btn = (text, fn) => {
      const b = document.createElement('button');
      b.className = 'home-cred-btn';
      b.textContent = text;
      b.addEventListener('click', fn);
      el.querySelector('.home-cred-actions').appendChild(b);
    };
    if (f && Vault.fileText(f) !== null) btn('Copy', () => homeCopy(Vault.fileText(f), f.name));
    if (f) btn('Download', () => downloadFile(f));
    return el;
  }
  const show = shown => { valueEl.textContent = secret && !shown ? '•'.repeat(Math.min(String(value).length, 14)) : value; };
  show(false);
  const actions = el.querySelector('.home-cred-actions');
  if (secret) {
    const eye = document.createElement('button');
    eye.className = 'home-cred-btn';
    eye.textContent = 'Show';
    let shown = false;
    eye.addEventListener('click', async () => {
      if (!shown && guard && !(await confirmWalletSecrets())) return;
      shown = !shown; show(shown); eye.textContent = shown ? 'Hide' : 'Show';
    });
    actions.appendChild(eye);
  }
  if (open) {
    const btn = document.createElement('button');
    btn.className = 'home-cred-btn';
    btn.textContent = 'Open';
    btn.title = 'Open the site (without signing in)';
    btn.addEventListener('click', () => { chrome.tabs.create({ url: open }); window.close(); });
    actions.appendChild(btn);
  }
  const copy = document.createElement('button');
  copy.className = 'home-cred-btn';
  copy.textContent = 'Copy';
  copy.addEventListener('click', async () => {
    if (!guard) { homeCopy(value, label || 'Text'); return; }
    if (await confirmWalletSecrets()) copySecret(value, label || 'Secret');
  });
  actions.appendChild(copy);
  return el;
}

function homeSection(title, children, action) {
  const sec = document.createElement('section');
  sec.className = 'home-sec';
  const head = document.createElement('div');
  head.className = 'home-sec-head';
  const t = document.createElement('span');
  t.textContent = title;
  head.appendChild(t);
  if (action) head.appendChild(action);
  const card = document.createElement('div');
  card.className = 'home-card';
  children.forEach(c => card.appendChild(c));
  sec.append(head, card);
  return sec;
}

// What a related non-login item shows when opened on Home: its filled fields
// (the type's and custom ones) and its notes.
function homeItemRows(item) {
  const rows = (item.fields || []).filter(f => String(f.value ?? '') !== '').map(f => homeRow({
    label: f.label || f.id, value: f.value, secret: Vault.SECRET_KINDS.includes(f.kind), multiline: f.kind === 'multiline', file: f.kind === 'file',
    guard: Vault.isWalletSecret(item, f), question: Vault.isSecurityQuestion(f),
  }));
  if (String(item.notes || '').trim()) rows.push(homeRow({ label: item.type === 'note' ? '' : 'Notes', value: item.notes, multiline: true }));
  return rows;
}

const homeRelatedAvatar = r => r.acc || { _kind: 'item', _id: r.id, name: r.name, item: r.item };

// An icon downloaded after Home rendered: swap the related rows' avatars in
// place (a rebuild would hide a secret the user revealed).
function refreshHomeRelatedAvatars() {
  const entries = new Map(homeVaultEntries().map(e => [e.id, e]));
  for (const btn of document.querySelectorAll('#home-creds .home-rel-head[data-rel-id]')) {
    const r = entries.get(btn.dataset.relId);
    if (r) swapAvatar(btn.querySelector('.acc-av'), homeRelatedAvatar(r), 'acc-av-sm');
  }
}

function renderHomeCreds(acc) {
  const related = homeRelated(acc);
  const key = acc ? JSON.stringify([_teamPlan, _sharingRev, acc._id, acc.email || '', acc.password || '', acc.urls || '', acc.notes || '', acc.customFields || [],
    related.map(r => [r.id, r.name, r.item?.updatedAt || r.acc?._updatedAt || '']), [..._homeOpenRelated]]) : '';
  if (key === _homeCredsKey) return;
  _homeCredsKey = key;
  const box = document.getElementById('home-creds');
  box.innerHTML = '';
  if (!acc) return;

  const signIn = [];
  if (acc.email) signIn.push(homeRow({ label: 'Username', value: acc.email }));
  if (acc.password) signIn.push(homeRow({ label: 'Password', value: acc.password, secret: true }));
  const site = String(acc.urls || '').split('\n').map(u => u.trim()).find(Boolean);
  if (site) signIn.push(homeRow({ label: 'Website', value: site, open: siteUrl(site) }));
  if (signIn.length) box.appendChild(homeSection('Sign-in', signIn));

  // Custom fields, by section (the default one first), like the editor.
  const groups = new Map();
  for (const f of acc.customFields || []) {
    if (!f.label && !String(f.value ?? '')) continue;
    const name = (f.section || '').trim();
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name).push(f);
  }
  for (const name of [...groups.keys()].sort((a, b) => (a !== '') - (b !== ''))) { // the default section first
    box.appendChild(homeSection(name || 'More fields', groups.get(name).map(f => homeRow({
      label: f.label || 'Field', value: f.value ?? '', secret: Vault.SECRET_KINDS.includes(f.kind), multiline: f.kind === 'multiline', file: f.kind === 'file',
      question: Vault.isSecurityQuestion(f),
    }))));
  }

  if (String(acc.notes || '').trim()) box.appendChild(homeSection('Notes', [homeRow({ label: '', value: acc.notes, multiline: true })]));

  if (related.length) {
    const rows = related.map(r => {
      const wrap = document.createElement('div');
      wrap.className = 'home-rel';
      const open = r.kind !== 'login' && _homeOpenRelated.has(r.id);
      const btn = document.createElement('button');
      btn.className = 'home-rel-head';
      btn.dataset.relId = r.id;
      btn.setAttribute('aria-expanded', String(open));
      btn.innerHTML = `${avatarHTML(homeRelatedAvatar(r), 'acc-av-sm')}<span class="home-rel-text"><span class="home-rel-name"></span><span class="home-rel-sub"></span></span><span class="home-rel-chev">${r.kind === 'login' ? '›' : open ? '▾' : '▸'}</span>`;
      btn.querySelector('.home-rel-name').textContent = r.name;
      btn.querySelector('.home-rel-sub').textContent = r.kind === 'login' ? ['Login', r.sub].filter(Boolean).join(' · ') : r.sub;
      btn.addEventListener('click', () => {
        if (r.kind === 'login') {
          // By id now: `accounts` may have been re-sorted since this rendered.
          const i = accounts.findIndex(a => a._id === r.id);
          if (i < 0) return;
          selectOwn(i);
          return;
        }
        if (open) _homeOpenRelated.delete(r.id); else _homeOpenRelated.add(r.id);
        _homeCredsKey = null;
        renderHomeCreds(acc);
      });
      wrap.appendChild(btn);
      if (open) {
        const body = document.createElement('div');
        body.className = 'home-rel-body';
        const rows = homeItemRows(r.item);
        if (rows.length) rows.forEach(x => body.appendChild(x));
        else body.innerHTML = '<div class="home-rel-empty">Nothing in it yet</div>';
        const edit = document.createElement('button');
        edit.className = 'home-rel-edit';
        edit.textContent = 'Open in vault';
        edit.addEventListener('click', () => showView('accounts', { openItemId: r.id }));
        body.appendChild(edit);
        wrap.appendChild(body);
      }
      return wrap;
    });
    box.appendChild(homeSection(`Related · ${related.length}`, rows));
  }

  box.appendChild(homeSharingSection(acc));

  // Adding fields, notes or links happens in the editor (own items only).
  if (acc._shared) return;
  const more = document.createElement('button');
  more.className = 'home-edit-more';
  more.textContent = '+ Add fields, notes or related items';
  more.addEventListener('click', () => editAccount(activeIndex));
  box.appendChild(more);
}

// ── Sharing, on Home ──────────────────────────────────────────────────────────
// Under the account: who shared it with this user (and how), or — an own
// item — who it's shared with, and a way to the Share panel. Team plans only.
// The own shares come from the server, cached for a short while.
let _mySharesCache = { at: 0, list: null, members: null };
// Bumped whenever what Home's sharing section shows may have changed (shared
// items loaded, a share or role changed): part of Home's render key.
let _sharingRev = 0;
function sharingChanged() {
  _mySharesCache.at = 0;
  _sharingRev++;
}

async function mySharesCached() {
  if (Date.now() - _mySharesCache.at < 30000 && _mySharesCache.list) return _mySharesCache;
  const list = await VaultShares.mine();
  let members = [], codes = [];
  try {
    const team = await Sharing.getMyTeam();
    members = team ? await Sharing.getMembers(team.id) : [];
    if (team) codes = await Sharing.getMyCodes(team.id).catch(() => []);
  } catch { /* names fall back */ }
  _mySharesCache = { at: Date.now(), list, members, codes };
  return _mySharesCache;
}

// A card under the account: who shared it with this user (through what, and
// their access), or — an own item — who it's shared with (each person or
// collection, and what they have; its live 2FA codes too), and a way to the
// share page. Team plans only.
function homeSharingSection(acc) {
  const holder = document.createElement('div');
  if (!_teamPlan) return holder;
  const card = html => {
    const el = document.createElement('div');
    el.innerHTML = html;
    return el.firstElementChild;
  };
  if (acc._shared) {
    const e = acc._shared;
    const access = e.role === 'edit' || e.role === 'manage' ? 'Can edit' : 'Can view';
    let row;
    if (e.share) {
      const owner = e.share.owner?.email || 'A teammate';
      const via = (e.share.via || []).filter(v => v.collection_id).map(v => collections.find(c => c.id === v.collection_id)?.name).filter(Boolean);
      const direct = (e.share.via || []).some(v => v.user_id);
      const through = [direct ? 'you directly' : '', ...via.map(n => `<b>${esc(n)}</b>`)].filter(Boolean).join(', ') || 'a collection';
      row = homeShareRowHTML(personAv(owner), `${owner} shared it`, `through ${through}`);
    } else {
      const c = collections.find(x => x.id === e.cid);
      row = homeShareRowHTML(collAv(), e.collectionName || 'Collection', `In this collection${c ? ` · ${esc(peopleCount(c.members))}` : ''}`);
    }
    const what = e.share ? (e.share.whole ? 'Everything' : 'Some fields') : 'Everything';
    holder.appendChild(homeSection('Shared with you', [card(`<div class="home-sh">${row}
      <div class="home-sh-row home-sh-access"><span class="home-cred-label">Access</span><span class="ag-grow ag-t1">${access}</span><span class="ag-pill">${what}</span></div></div>`)]));
    return holder;
  }
  const id = acc._id;
  (async () => {
    let cache;
    try { cache = await mySharesCached(); } catch { return; }
    const key = await VaultKeys.getKey().catch(() => null);
    const stored = key && await VaultStore.get(id, key).catch(() => null);
    if (!holder.isConnected || homeAccount()?._id !== id) return;
    const email = uid => cache.members.find(m => m.user_id === uid)?.email || 'A teammate';
    const rows = [];
    for (const s of cache.list.filter(x => x.item_id === id)) {
      for (const g of s.grants) {
        const what = `${stored ? shareWhat(stored, s).label : s.whole ? 'Everything' : 'Some fields'} · can ${g.role === 'edit' ? 'edit' : 'view'}`;
        if (g.user_id) rows.push(homeShareRowHTML(personAv(email(g.user_id)), email(g.user_id), esc(what)));
        else {
          const c = collections.find(x => x.id === g.collection_id);
          rows.push(homeShareRowHTML(collAv(), collName(c), esc(`${collSub(c)} · ${what}`)));
        }
      }
    }
    // Its live 2FA codes (matched by name + username, like the badges).
    const codes = stored ? codesOfItem(cache.codes, stored) : (cache.codes || []).filter(x => x.account_name === (acc.name || '') && (x.account_email || '') === (acc.email || ''));
    for (const c of codes) {
      for (const uid of c.recipient_ids || []) rows.push(homeShareRowHTML(personAv(email(uid)), email(uid), 'Live 2FA codes only'));
      for (const cid of c.collection_ids || []) {
        const coll = collections.find(x => x.id === cid);
        rows.push(homeShareRowHTML(collAv(), collName(coll), esc(`${collSub(coll)} · Live 2FA codes only`)));
      }
    }
    const manage = document.createElement('button');
    manage.className = 'home-sec-link';
    manage.textContent = rows.length ? 'Manage…' : 'Share…';
    manage.addEventListener('click', () => showView('accounts', { openItemId: id, openShare: true }));
    const body = rows.length ? card(`<div class="home-sh">${rows.join('')}</div>`)
      : card('<div class="home-rel-empty">Not shared with anyone</div>');
    holder.appendChild(homeSection(rows.length ? `Shared with · ${rows.length}` : 'Sharing', [body], manage));
  })();
  return holder;
}

function startTimer() {
  clearInterval(timerInterval);
  refreshDisplay();
  timerInterval = setInterval(refreshDisplay, 1000);
}

// ── Obfuscate toggle ─────────────────────────────────────────────────────────

const SVG_EYE = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
  <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/>
</svg>`;

const SVG_EYE_OFF = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
  <path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"/>
  <line x1="1" y1="1" x2="23" y2="23"/>
</svg>`;

const SVG_EDIT = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
  <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/>
  <path d="M18.5 2.5a2.12 2.12 0 0 1 3 3L12 15l-4 1 1-4Z"/>
</svg>`;
document.getElementById('btn-edit-account').innerHTML = `${SVG_EDIT}<span>Edit</span>`;

function applyObfuscateBtn() {
  const btn = document.getElementById('btn-obfuscate');
  btn.innerHTML = obfuscated ? SVG_EYE : SVG_EYE_OFF;
  btn.classList.toggle('revealed', !obfuscated);
  btn.title = obfuscated ? 'Show code' : 'Hide code';
}

document.getElementById('btn-obfuscate').addEventListener('click', () => {
  obfuscated = !obfuscated;
  chrome.storage.local.set({ obfuscated });
  applyObfuscateBtn();
  refreshDisplay();
  _repaintSharedCodes?.(); // shared codes respect the same hide/show setting
});

// ── Copy / Fill ───────────────────────────────────────────────────────────────

document.getElementById('btn-copy').addEventListener('click', async () => {
  if (!currentCode) return;
  try {
    await clipboardWrite(currentCode);
    setStatus('Copied!');
  } catch {
    setStatus('Clipboard unavailable', false);
  }
});

// The code on a code field (the login's 2FA), else the page's sign-in form
// (forms.js, by the login's id alone: no password leaves this page).
document.getElementById('btn-fill').addEventListener('click', async () => {
  if (_fillingPage) return;
  _fillingPage = true;
  setFillEnabled(false);
  try {
    await fillPage();
  } finally {
    _fillingPage = false;
    refreshDisplay();
  }
});

async function fillPage() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true }).catch(() => []);
  if (!tab?.id) return;
  const acc = homeAccount();
  if (!acc) return;
  try {
    if (acc.secret) {
      // The page is told which account; the background computes its code and
      // gives it for this one only with this permission.
      await chrome.runtime.sendMessage({ action: 'vaultAllowCode', tabId: tab.id, id: acc._id });
      const result = await chrome.tabs.sendMessage(tab.id, { action: acc._shared ? 'fillWith' : 'fill', id: acc._id }, { frameId: 0 });
      if (result?.ok) {
        setStatus(`Filled: ${result.code}${result.host ? ` on ${result.host}` : ''}`);
        offerSite(acc, tab, result); // not awaited: the question waits
        return;
      }
      if (!result?.noField) { setStatus(result?.msg || 'Fill failed', false); return; }
    }
    const result = await fillSignIn(tab, acc);
    if (result?.ok) setStatus(result.msg);
    else if (result?.notCovered) setStatus(`This login isn't saved for ${uncoveredHost(tab, acc, result.host)}`, false);
    else setStatus((!result?.noField && result?.msg) || 'No sign-in or code field on this page', false);
  } catch {
    setStatus("OTPilot can't fill this page. Reload it and try again.", false);
  }
}

// After a code filled by hand for a login that doesn't auto-fill on the
// tab's site (an import without websites, a parent domain): offer to add it.
// It auto-fills where a saved address matches (matchesPattern) and one covers
// the page (loginCoversHost).
const _declinedSites = new Set(); // login id + host, while the popup is open
// `result`: the page's reply — the login it filled and its own host.
async function offerSite(acc, tab, result) {
  let url;
  try { url = new URL(tab.url); } catch { return; }
  // Shared logins aren't saved from here, nor when another one filled, nor
  // when the tab went elsewhere meanwhile.
  if (acc._shared || result.filled !== acc._id || result.host !== url.hostname || !/^https?:$/.test(url.protocol)) return;
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  const patterns = String(acc.urls || '').split('\n').map(u => u.trim()).filter(Boolean);
  if ((patterns.some(p => matchesPattern(p, host)) && Vault.loginCoversHost(patterns, host))
      || _declinedSites.has(`${acc._id} ${host}`)) return;
  const ok = await askConfirm({
    title: `Save ${host} to ${acc.name}?`,
    text: "It'll auto-fill here next time. Only save a site you know.",
    confirm: 'Save site', danger: false,
  });
  if (!ok) { _declinedSites.add(`${acc._id} ${host}`); return; }
  try {
    const key = await VaultKeys.getKey();
    if ((await VaultLock.state()) !== 'unlocked' || !key) throw new Error('locked');
    const urls = String(acc.urls || '').trim();
    // Only if the login is still what was asked about.
    const saved = await VaultAccounts.update(acc._id,
      { name: acc.name, secret: acc.secret, urls: acc.urls, email: acc.email },
      { urls: urls ? `${urls}\n${host}` : host, domain: host }, key);
    if (!saved) throw new Error('changed');
    await reloadFromVault(key);
    await stampLocalChange();
    silentPullSync();
    refreshAgentCopies();
    requestIcons();
    setStatus(`Saved. ${acc.name} will auto-fill on ${host}`);
  } catch {
    setStatus('Could not save the site. The login changed or OTPilot is locked.', false);
  }
}

const canFillSignIn = acc => !!(acc?._id && (acc.email || acc.password));

// The top page's sign-in, else one in a same-site frame of it (those that got
// forms.js: see frameForms.js). A frame the login doesn't cover is passed
// over: said only when no other one takes it.
async function fillSignIn(tab, acc) {
  const message = { action: 'fillSignIn', id: acc._id, ...(canFillSignIn(acc) ? {} : { empty: true }) };
  // The background releases the password only with this.
  await chrome.runtime.sendMessage({ action: 'vaultAllowFill', tabId: tab.id, id: acc._id });
  const ask = frameId => chrome.tabs.sendMessage(tab.id, message, { frameId });
  const top = await ask(0);
  if (!top?.noField) return top;
  const frames = await chrome.scripting.executeScript({
    target: { tabId: tab.id, allFrames: true }, func: () => globalThis.__otpilotFrameForms === true,
    injectImmediately: true, // a frame still loading doesn't hold up the rest
  }).catch(() => []);
  let uncovered = null;
  for (const { frameId, result } of frames) {
    if (!result) continue;
    const res = await ask(frameId).catch(() => null);
    if (!res || res.noField) continue;
    if (!res.notCovered) return res;
    uncovered ||= res;
  }
  return uncovered || top;
}

// A sign-in frame must be covered along with its page: name the one that isn't.
function uncoveredHost(tab, acc, host) {
  let page = '';
  try { page = new URL(tab.url).hostname; } catch { /* no address */ }
  const urls = String(acc.urls || '').split('\n').filter(Boolean);
  return page && !Vault.loginCoversHost(urls, page) ? page : host;
}

document.getElementById('btn-launch').innerHTML = `${SVG_SIGN_IN}<span>Open &amp; sign in</span>`;
document.getElementById('btn-launch').addEventListener('click', () => {
  const acc = homeAccount();
  if (acc) launchAccount(acc);
});

document.getElementById('btn-edit-account').addEventListener('click', () => {
  const acc = homeAccount();
  if (!acc) return;
  if (acc._shared) showView('accounts', { openItemId: acc._id }); // read-only unless they can edit
  else editAccount(activeIndex);
});

// ── Settings – account list ───────────────────────────────────────────────────

// draft holds unsaved edits while settings panel is open
let draft = [];
let openAccIdx = -1;
// One-shot flag: the next empty-detail render (no account selected) should
// say "Saved" instead of the generic prompt. Consumed and cleared the first
// time renderAccDetail() reads it, so it never lingers past that one render.
let _justSavedMessage = false;

// `openTargetIdx`, when given, is an index into `accounts` (not the
// alphabetically-sorted `draft`) to open in the detail panel right away —
// used by the "edit this account" shortcut on the Home view. draft entries
// are clones, so the origin index has to be tracked through the sort to
// translate it into draft's index space.
// Bumped each time the editor starts over from the saved list (a new draft).
let _editSession = 0;

// ── Vault entries ──
// The editor's draft holds logins as v1 accounts (see VaultAccounts) and every
// other item as an entry wrapping it: { _kind: 'item', _id, type, name,
// category, moreTags, email (the row's summary line), item }. Save splits them.
const isItemEntry = e => e?._kind === 'item';
// Items of a team collection: { _kind: 'shared', cid, collection, …entry }.
// Listed with the rest but saved straight to their collection, never by Save.
const isSharedEntry = e => e?._kind === 'shared';
const isLoginEntry = e => !e?._kind; // a personal login (v1 account)
const entryType = e => (e?._kind ? e.type : 'login');
const typeLabel = type => Vault.TYPES[type]?.label || type;
// The fields that summarize an item on its row.
const ITEM_SUMMARY = { server: ['host', 'username'], api: ['environment', 'clientId'] };

function itemSummary(item) {
  if (item.type === 'ssh') {
    const key = SshKeys.describe(Vault.getValue(item, 'publicKey'));
    const fp = Vault.getValue(item, 'fingerprint');
    return [key?.label, fp && `${fp.slice(0, 15)}…`].filter(Boolean).join(' · ');
  }
  if (item.type === 'file') {
    const f = Vault.fileOf(Vault.getValue(item, 'file'));
    return f ? `${f.name} · ${formatBytes(f.size)}` : '';
  }
  if (item.type === 'wallet') {
    const addrs = Vault.addressesOf(item);
    const first = addrs[0] ? `${addrs[0].network} ${CryptoAddresses.short(addrs[0].address)}`.trim() : '';
    return [Vault.getValue(item, 'wallet'), first, addrs.length > 1 && `+${addrs.length - 1}`].filter(Boolean).join(' · ');
  }
  return (ITEM_SUMMARY[item.type] || []).map(id => Vault.getValue(item, id)).filter(Boolean).join(' · ');
}

function entryOf(item) {
  const tags = item.tags || [];
  return {
    _kind: 'item', _id: item.id, type: item.type, name: item.title || '',
    category: tags[0] || '', moreTags: tags.slice(1), email: itemSummary(item), item: structuredClone(item),
  };
}

function itemOfEntry(entry) {
  const item = structuredClone(entry.item);
  item.title = entry.name;
  item.tags = VaultAccounts.normalizeTags([entry.category, ...(entry.moreTags || [])]);
  return item;
}

const parseTags = text => VaultAccounts.normalizeTags(String(text || '').split(','));

// ── Team collections in the vault ──
let collections = [];  // VaultCollections.list()
let sharedItems = [];  // [{ collection, item, revision }]

// `_baseRev`: the revision this entry shows, which its save is based on.
// A collection's item ({ collection, item, revision }) or an item shared
// with me ({ share, item }: VaultShares, docs/sharing.md).
function sharedEntryOf({ collection, share, item, revision }) {
  if (share) {
    return { ...entryOf(item), _kind: 'shared', share, cid: null, collectionName: share.owner?.email || 'a teammate', role: share.role === 'edit' ? 'edit' : 'view', _baseRev: share.revision };
  }
  return { ...entryOf(item), _kind: 'shared', cid: collection.id, collectionName: collection.name || 'Shared', role: collection.role, _baseRev: revision };
}

// Items shared with me, as sharedItems rows (only those this device can open).
async function sharedWithMe(fresh) {
  if (!_teamPlan) return [];
  // Never serve shared items without a live session: the keys that decrypt them
  // are tied to the account that received them.
  const session = await SupabaseAuth.getSession();
  if (!session) return [];
  let rows = [];
  try {
    rows = fresh ? await VaultShares.refresh()
      : await VaultShares.readable(((await chrome.storage.local.get('sharesWithMe')).sharesWithMe?.shares) || []);
  } catch { return []; }
  return rows.filter(r => r.item).map(r => ({ share: r, item: r.item }));
}

// Pulls every collection this user is in and redraws (team plans only; a
// failure, e.g. offline, keeps what was shown).
let _teamPlan = false;
// Whether sharedItems is known yet (loaded, or none for this plan): until
// then requestIcons() doesn't prune, or it would evict the shared items' icons.
let _sharedKnown = false;
// The refresh in flight (what the Team tab's collection lists wait for).
let _sharedItemsLoad = null;
function refreshSharedItems() {
  _sharedItemsLoad = refreshSharedItemsNow();
  return _sharedItemsLoad;
}

async function refreshSharedItemsNow() {
  const { userPlan } = await chrome.storage.local.get('userPlan');
  _teamPlan = ['team_lite', 'team_pro'].includes(userPlan);
  if (!_teamPlan) { collections = []; sharedItems = []; _sharedKnown = true; return; }
  const account = await CloudSync.currentAccount();
  // Collections failing to load (offline, API down) keep the ones shown;
  // items shared with me are refreshed either way.
  let list = null;
  try { list = await VaultCollections.list(); } catch { /* keep what was shown */ }
  const out = [];
  if (list) {
    for (const c of list) {
      if (!c.key) continue;
      try { await VaultCollections.pull(c); } catch { /* offline: local copy */ }
      for (const { item, revision } of await VaultCollections.snapshot(c)) out.push({ collection: c, item, revision });
    }
    collections = list;
  } else {
    out.push(...sharedItems.filter(s => s.collection));
  }
  const loaded = [...out, ...await sharedWithMe(true)];
  // Signed out or in to another account meanwhile: none of it is shown.
  const now = await CloudSync.currentAccount();
  if (now?.user !== account?.user || now?.signInId !== account?.signInId) { collections = []; sharedItems = []; return; }
  sharedItems = loaded;
  _sharedKnown = true;
  sharingChanged();
  if (activeSharedId && !homeShared().some(a => a._id === activeSharedId)) activeSharedId = null; // no longer shared
  refreshAccountsUI();
  selectSharedForTab();
  requestIcons(); // the shared items' sites too
  renderSharedCodes(); // codes shared through a collection need its key
}

function renderAccountsList(openTargetIdx = -1, { preserveSearch = false, openItemId = null } = {}) {
  _editSession++;
  const withOrigin = [
    ...accounts.map((a, i) => ({ acc: { ...a }, origIdx: i })),
    ...otherItems.map(item => ({ acc: entryOf(item), origIdx: -1 })),
    ...sharedItems.map(s => ({ acc: sharedEntryOf(s), origIdx: -1 })),
  ];
  withOrigin.sort((x, y) => (x.acc.name || '').localeCompare(y.acc.name || ''));
  draft = withOrigin.map(w => w.acc);
  _draftBase = structuredClone(draft);
  openAccIdx = openItemId ? draft.findIndex(d => d._id === openItemId)
    : openTargetIdx >= 0 ? withOrigin.findIndex(w => w.origIdx === openTargetIdx) : -1;
  if (!preserveSearch) document.getElementById('acc-search').value = '';
  // A leftover category filter from a previous Accounts-view visit could hide
  // the very row we're jumping to — clear it so the shortcut always lands
  // somewhere visible.
  if (openAccIdx >= 0 && !matchesFilters(draft[openAccIdx])) clearFilters();
  renderVaultFilters();
  rebuildAccountsDOM();
  applyVaultSearch();
  renderAccDetail();
  if (openAccIdx >= 0) {
    document.querySelector(`.acc-row[data-i="${openAccIdx}"]`)?.scrollIntoView({ block: 'nearest' });
  }
}

// Jumps to the Accounts view with `accIdx` (an index into `accounts`) already
// open in the detail panel — the "edit" shortcut from the Home view.
function editAccount(accIdx) {
  showView('accounts', { openAccountIdx: accIdx });
}

// Flush the currently open detail form's inputs into draft before any re-render.
function syncOpenAccToDraft() {
  if (openAccIdx < 0) return;
  const body = document.querySelector('#acc-detail .acc-body');
  if (!body) return;
  const entry = draft[openAccIdx];
  if (isSharedEntry(entry) && entry.role === 'view') return; // read-only: nothing to read back
  entry.category = (body.querySelector('.cat-choose')?.dataset.value || '').trim();
  entry.moreTags = parseTags(body.querySelector('.acc-more-tags')?.value).filter(t => t !== entry.category);
  if (entry._kind) {
    entry.name = body.querySelector('.item-title').value.trim();
    const urls = body.querySelector('.item-urls');
    if (urls) entry.item.urls = urls.value.split('\n').map(u => u.trim()).filter(Boolean);
    const autofill = body.querySelector('.acc-autofill');
    if (autofill) {
      entry.item.autofill = autofill.checked;
      if (body.querySelector('.acc-autologin').checked) delete entry.item.autoLogin; else entry.item.autoLogin = false;
    }
    const secret = body.querySelector('.item-totp');
    if (secret?.dataset.dirty) entry.item.totp = secret.value.trim() ? { ...(entry.item.totp || { digits: 6, period: 30, algorithm: 'SHA1' }), secret: secret.value.trim() } : null;
    // Only fields the user changed: an input can't always hold a stored
    // value exactly (a date in another format, a newer version's kind).
    body.querySelectorAll('.item-field[data-dirty]').forEach(inp => {
      const field = Vault.getField(entry.item, inp.dataset.id);
      if (field) field.value = field.format === 'bip39' ? Bip39.normalize(inp.value) : inp.value;
    });
    if (body.querySelector('.wallet-addrs')) entry.item = Vault.withAddresses(entry.item, readWalletAddresses(body));
    entry.item.notes = body.querySelector('.item-notes').value;
    entry.item = VaultAccounts.withCustomFields(entry.item, readCustomFields(body));
    entry.email = itemSummary(entry.item);
    return;
  }
  draft[openAccIdx].name     = body.querySelector('.acc-name').value.trim();
  draft[openAccIdx].email    = body.querySelector('.acc-email').value.trim();
  draft[openAccIdx].password = body.querySelector('.acc-password').value;
  draft[openAccIdx].secret   = body.querySelector('.acc-secret').value.trim();
  draft[openAccIdx].urls     = body.querySelector('.acc-urls').value.trim();
  draft[openAccIdx].autofill = body.querySelector('.acc-autofill').checked;
  draft[openAccIdx].autoLogin = body.querySelector('.acc-autologin').checked;
  draft[openAccIdx].notes    = body.querySelector('.acc-notes').value;
  draft[openAccIdx].customFields = readCustomFields(body);
}

function updateVaultCount() {
  const rows = document.querySelectorAll('.acc-row');
  const visible = [...rows].filter(r => r.style.display !== 'none').length;
  const total = draft.length;
  const noun = draft.some(e => e._kind) ? 'item' : 'account';
  const el = document.getElementById('acc-count');
  if (el) el.textContent = visible === total
    ? `${total} ${noun}${total !== 1 ? 's' : ''}`
    : `${visible} of ${total}`;
}

function applyVaultSearch() {
  const q = (document.getElementById('acc-search')?.value || '').trim().toLowerCase();
  document.querySelectorAll('.acc-row').forEach(row => {
    const i = parseInt(row.dataset.i, 10);
    const acc = draft[i];
    const textMatch = !q || searchText(acc).includes(q);
    row.style.display = (textMatch && matchesFilters(acc)) ? '' : 'none';
  });
  updateVaultCount();
}

function renderVaultFilters() {
  // `draft`, so the counts match the rows the vault shows.
  renderFilters({
    button: document.getElementById('vault-filter'), chips: document.getElementById('vault-cat-bar'), list: draft, types: true,
    onChange: () => { renderVaultFilters(); applyVaultSearch(); },
  });
}

// Renders the left-column list of rows only. The selected row's edit form
// lives in the separate #acc-detail panel (see renderAccDetail) instead of
// expanding inline, since the vault is now a persistent list+detail split
// rather than an accordion.
// Links changed in the editor: the list's avatars follow (an item without a
// website shows a related login's icon), without rebuilding the rows.
function refreshVaultAvatars() {
  for (const row of document.querySelectorAll('#accounts-list .acc-row')) {
    swapAvatar(row.querySelector('.acc-head .acc-av'), draft[row.dataset.i], 'acc-av-md');
  }
}

function rebuildAccountsDOM() {
  const container = document.getElementById('accounts-list');
  container.innerHTML = '';

  draft.forEach((acc, i) => {
    const row = document.createElement('div');
    row.className = 'acc-row';
    row.dataset.i = i;

    const head = document.createElement('button');
    head.className = 'acc-head' + (i === openAccIdx ? ' open' : '');
    const cat = (acc.category || '').trim();
    const item = !!acc._kind;
    head.innerHTML = `
      ${avatarHTML(acc, 'acc-av-md')}
      <span class="acc-head-text">
        <span class="acc-head-name">${esc(acc.name) || (item ? esc(`Untitled ${typeLabel(acc.type).toLowerCase()}`) : `Account ${i + 1}`)}${item ? '' : sharedBadgeHTML(findSharedCode(acc))}</span>
        ${cat || acc.email || item ? `<span class="acc-head-sub">
          ${item ? `<span class="type-tag">${esc(typeLabel(acc.type))}</span>` : ''}
          ${isSharedEntry(acc) ? `<span class="type-tag shared-tag">Shared · ${esc(acc.collectionName)}</span>` : ''}
          ${cat ? `<span class="cat-tag">${catDot(cat)}${esc(cat)}</span>` : ''}
          ${acc.email ? `<span class="acc-head-email">${esc(acc.email)}</span>` : ''}
        </span>` : ''}
      </span>`;

    // Clicking the open item again closes its editor (its edits stay in
    // the draft until Save or Cancel).
    head.addEventListener('click', () => {
      syncOpenAccToDraft();
      openAccIdx = openAccIdx === i ? -1 : i;
      rebuildAccountsDOM();
      renderVaultFilters();
      applyVaultSearch();
      renderAccDetail();
    });

    row.appendChild(head);
    container.appendChild(row);
  });

  updateVaultCount();
}

// A login's Advanced settings (its own editor, and a shared login's).
function advancedSettingsHTML(autofill, autoLogin, readOnly = false) {
  const off = readOnly ? ' disabled' : '';
  return `<div class="acc-field acc-advanced">
      <label>Advanced settings</label>
      <label class="toggle" title="Offers this login and allows automatic filling on eligible sites. Off: choose it from the field icon or popup.">
        <input type="checkbox" class="acc-autofill" ${autofill !== false ? 'checked' : ''}${off}>
        <span class="toggle-track"></span>
        <span class="toggle-label">Auto-fill</span>
      </label>
      <label class="toggle" title="Off: the login and its 2FA code are filled, and you press Sign in yourself">
        <input type="checkbox" class="acc-autologin" ${autoLogin !== false ? 'checked' : ''}${off}>
        <span class="toggle-track"></span>
        <span class="toggle-label">Submit after filling</span>
      </label>
      <p class="auto-pref-note acc-auto-status" hidden></p>
      <button type="button" class="acc-auto-link">Auto-fill &amp; sign-in settings</button>
    </div>`;
}

// Renders the edit form for draft[openAccIdx] into the right-column detail
// panel. Same fields/behavior as the old inline accordion body, just mounted
// in one shared container instead of nested under each row.
function renderAccDetail() {
  renderAccDetailBody();
  mountLoginAutoSettings();
  syncVaultFooter();
}

async function updateLoginAutoStatus(advanced) {
  const prefs = await chrome.storage.local.get(['autoSignInOnLoad', 'autoSubmit']);
  const status = advanced.querySelector('.acc-auto-status');
  const needed = [];
  if (advanced.querySelector('.acc-autofill').checked && prefs.autoSignInOnLoad !== true) {
    needed.push('To fill when the page loads, turn on “Sign in when a sign-in page loads” in Settings.');
  }
  if (advanced.querySelector('.acc-autologin').checked && prefs.autoSubmit === false) {
    needed.push('To submit automatically, turn on “Submit after filling” in Settings.');
  }
  status.textContent = needed.join(' ');
  status.hidden = !needed.length;
}

function mountLoginAutoSettings() {
  const advanced = document.querySelector('#acc-detail .acc-advanced');
  if (!advanced) return;
  updateLoginAutoStatus(advanced);
  advanced.addEventListener('change', () => updateLoginAutoStatus(advanced));
  advanced.querySelector('.acc-auto-link').addEventListener('click', () => {
    syncOpenAccToDraft();
    showView('settings', { fromLogin: true });
  });
}

// The footer follows the open item: no "+ Add" while one is being edited,
// and Save writes an item shared with the user where it lives — the share
// or the collection (the personal Save never touches it) —, disabled for a
// view-only one.
function syncVaultFooter() {
  const entry = draft[openAccIdx];
  document.querySelector('#settings-panel .add-wrap').style.display = entry ? 'none' : '';
  if (entry) closeAddMenu();
  const save = document.getElementById('btn-save-all');
  const shared = !!entry && isSharedEntry(entry);
  save.disabled = shared && entry.role === 'view';
  save.textContent = !shared ? 'Save'
    : entry.role === 'view' ? 'View only'
      : entry.share ? 'Save shared item' : `Save to ${entry.collectionName}`;
  save.title = !shared ? ''
    : entry.role === 'view' ? `Shared with you by ${entry.collectionName} — view only`
      : entry.share ? `Saves it for everyone it's shared with (shared by ${entry.collectionName})`
        : `Saves it to the collection "${entry.collectionName}"`;
}

function renderAccDetailBody() {
  const container = document.getElementById('acc-detail');
  const acc = draft[openAccIdx];

  if (!acc) {
    const justSaved = _justSavedMessage;
    _justSavedMessage = false;
    container.innerHTML = `<div class="dc-empty">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="4" y="4" width="16" height="16" rx="2"/><path d="M4 10h16"/></svg>
      ${justSaved ? '✓ Saved — select an account to edit, or add a new one' : 'Select an account to edit, or add a new one'}
    </div>`;
    return;
  }

  if (acc._kind) { renderItemDetail(container, acc); return; }

  // "2FA code" (from + Add) opens the same login editor in a compact form:
  // the 2FA secret first, the password behind "+ Add password". Saved, it's
  // a regular login (and, with only a 2FA code, doesn't count toward Free).
  const compact = !!acc._compact;
  // Shown once it has a password or the user asked for it (kept while editing).
  const hidePassword = compact && !acc.password && !acc._showPassword;
  const nameField = `
    <div class="acc-field">
      <label>Name</label>
      <input class="acc-name" type="text" placeholder="${compact ? 'e.g. GitHub' : 'e.g. My Project QA'}" value="${esc(acc.name)}">
    </div>`;
  const userField = `
    <div class="acc-field">
      <label>Username or email (optional)</label>
      <input class="acc-email" type="text" placeholder="e.g. user@example.com" value="${esc(acc.email || '')}">
    </div>`;
  const passwordField = `
    <div class="acc-field acc-password-field"${hidePassword ? ' style="display:none"' : ''}>
      <label>Password (optional)</label>
      <div class="field-row">
        <input class="acc-password" type="password" placeholder="Password" value="${esc(acc.password || '')}" autocomplete="new-password">
        <button class="btn-eye" title="Show/hide">${SVG_EYE}</button>
      </div>
    </div>
    ${hidePassword ? '<button type="button" class="coll-link btn-add-password">+ Add password</button>' : ''}`;
  const secretField = `
    <div class="acc-field">
      <label>${compact ? '2FA secret or otpauth:// link' : '2FA secret (optional, base32 or hex)'}</label>
      <div class="field-row">
        <input class="acc-secret" type="password" placeholder="${compact ? 'Paste the setup key or otpauth:// link' : 'Secret'}" value="${esc(acc.secret)}" autocomplete="off">
        <button class="btn-eye" title="Show/hide">${SVG_EYE}</button>
      </div>
    </div>`;
  const urlsField = `
    <div class="acc-field">
      <label>${compact ? 'Site (optional, for auto-fill)' : 'URLs (one per line, * wildcard ok)'}</label>
      <textarea class="acc-urls" placeholder="*.example.com&#10;staging.myapp.io">
${esc(acc.urls || '')}</textarea>
    </div>`;
  // A saved login mixing a site with a sign-in provider (accounts.google.com
  // beside app.example.com): offered to separate, only from what's saved.
  const savedAcc = acc._id ? accounts.find(a => a._id === acc._id) : null;
  const providerNotice = savedAcc ? ProviderSplit.noticeHTML(savedAcc.urls) : '';
  const notesField = `
    <div class="acc-field">
      <label>Notes</label>
      <textarea class="acc-notes" placeholder="Anything else worth keeping: recovery codes, security answers…">
${esc(acc.notes || '')}</textarea>
    </div>`;
  // Name · Username · Password · 2FA · Websites → Advanced settings (what
  // they control) → Tags · Notes · Custom fields · Related → AI agents → Sharing.
  const extras = notesField + customFieldsHTML(acc.customFields, false, true) + relatedHTML(acc)
    + (_draftBase.some(b => b._id === acc._id) ? agentsSectionHTML(acc) : '')
    + sharingSectionHTML(acc);
  const advanced = advancedSettingsHTML(acc.autofill, acc.autoLogin);
  const body = document.createElement('div');
  body.className = 'acc-body open';
  body.innerHTML = `
    <div class="acc-body-head">
      <span class="acc-body-title">${esc(acc.name) || (compact ? 'New 2FA code' : `Account ${openAccIdx + 1}`)}${sharedBadgeHTML(findSharedCode(acc))}</span>
      <span class="acc-head-actions">
        ${acc._id && _draftBase.some(b => b._id === acc._id) ? '<button class="btn-del btn-merge" title="Merge another login into this one">⇄ Merge</button>' : ''}
        <button class="btn-del" title="Delete account">✕ Delete</button>
      </span>
    </div>
    ${compact
      ? nameField + secretField + userField + urlsField + providerNotice + passwordField + advanced + tagFieldsHTML(acc) + extras
      : nameField + userField + passwordField + secretField + urlsField + providerNotice + advanced + tagFieldsHTML(acc) + extras}`;

  body.querySelector('.btn-add-password')?.addEventListener('click', e => {
    acc._showPassword = true;
    body.querySelector('.acc-password-field').style.display = '';
    e.currentTarget.remove();
    body.querySelector('.acc-password').focus();
  });
  // A pasted otpauth:// link fills in the secret, and the name and username
  // when they're still empty.
  body.querySelector('.acc-secret').addEventListener('input', e => {
    const parsed = parseOtpauth(e.target.value);
    if (!parsed) return;
    if (parsed.unsupported || parsed.invalid) {
      e.target.value = '';
      setStatus(parsed.invalid ? 'That otpauth:// link is malformed' : 'That code uses settings OTPilot can\'t generate (only 6-digit, 30-second codes)', false);
      return;
    }
    e.target.value = parsed.secret;
    const name = body.querySelector('.acc-name');
    const user = body.querySelector('.acc-email');
    if (!name.value.trim() && parsed.issuer) { name.value = parsed.issuer; name.dispatchEvent(new Event('input')); }
    if (!user.value.trim() && parsed.account) user.value = parsed.account;
  });

  body.querySelector('.btn-merge')?.addEventListener('click', () => openMergePanel(body, openAccIdx));
  // Separate… works on what's saved: off while this login has unsaved changes
  // (they'd be lost), on again once they're saved or undone.
  if (body.querySelector('.ps-notice')) {
    const splitState = () => {
      syncOpenAccToDraft();
      const dirty = entryDirty(acc._id);
      body.querySelectorAll('.ps-notice').forEach(n => {
        n.querySelector('[data-act=split-provider]').disabled = dirty;
        n.querySelector('.ps-dirty').hidden = !dirty;
      });
    };
    body.addEventListener('input', splitState);
    body.addEventListener('change', splitState);
    queueMicrotask(splitState);
  }
  body.querySelectorAll('.ps-notice [data-act=split-provider]').forEach(b => b.addEventListener('click', () => {
    syncOpenAccToDraft();
    const id = acc._id;
    if (entryDirty(id)) { setStatus('Save or discard your changes first', false); return; }
    ProviderSplit.open(id, b.closest('.ps-notice').dataset.provider, { isDirty: entryDirty, onDone: built => providerSplitDone(id, built) });
  }));

  body.querySelector('.btn-del:not(.btn-merge)').addEventListener('click', () => {
    syncOpenAccToDraft(); // pick up an in-progress name edit before naming it in the prompt
    deleteEntryNow(draft[openAccIdx], draft[openAccIdx].name || `Account ${openAccIdx + 1}`);
  });

  // Custom-field rows wire their own buttons (mountCustomFields).
  body.querySelectorAll('.btn-eye').forEach(b => !b.closest('.cf-row') && b.addEventListener('click', e => {
    const btn = e.currentTarget;
    const inp = btn.parentElement.querySelector('input');
    const reveal = inp.type === 'password';
    inp.type = reveal ? 'text' : 'password';
    btn.innerHTML = reveal ? SVG_EYE_OFF : SVG_EYE;
  }));


  // Live-update the list row's name/email as you type, without a full
  // syncOpenAccToDraft()+rebuild — that would steal focus from the input.
  const idx = openAccIdx;
  body.querySelector('.acc-name').addEventListener('input', e => {
    const head = document.querySelector(`.acc-row[data-i="${idx}"] .acc-head-name`);
    if (head) head.innerHTML = esc(e.target.value.trim() || `Account ${idx + 1}`) + sharedBadgeHTML(findSharedCode(draft[idx]));
  });

  mountCategoryChooser(body);
  mountCustomFields(body);
  mountRelated(body, acc);
  mountAgentsSection(body);
  mountSharingSection(body, acc);

  container.innerHTML = '';
  container.appendChild(body);
}

// Whether the editor holds unsaved changes to the item `id` (its row differs
// from what the editor started from).
function entryDirty(id) {
  const d = draft.find(e => e._id === id), b = _draftBase.find(e => e._id === id);
  return !!d && !!b && JSON.stringify(remapId(d)) !== JSON.stringify(remapId(b));
}

// After a login was separated from its sign-in provider (providerSplit.js):
// the two items it wrote are read again and replace their rows, every other
// unsaved edit in the editor kept; the site's login stays open.
async function providerSplitDone(appId, built) {
  const key = await VaultKeys.getKey();
  if (!key) return;
  accounts = await VaultAccounts.load(key);
  _loadedIds = new Set(accounts.map(a => a._id));
  otherItems = await VaultAccounts.loadOthers(key);
  const fresh = accounts.filter(a => a._id === built.app.id || a._id === built.provider.id).map(a => ({ ...a }));
  patchEntries([built.app.id, built.provider.id], fresh);
  openAccIdx = draft.findIndex(d => d._id === appId);
  rebuildAccountsDOM();
  renderAccDetail();
  renderAccountBar();
  await stampLocalChange();
  silentPullSync();
  refreshAgentCopies();
}

// ── Merging two logins ──
// The fields where two logins disagree (both set, different); an empty side
// just takes the other's value. `secret` ones are shown masked.
const MERGE_FIELDS = [
  { key: 'name', label: 'Name' },
  { key: 'email', label: 'Username' },
  { key: 'password', label: 'Password', secret: true },
  { key: 'secret', label: '2FA secret', secret: true },
  { key: 'notes', label: 'Notes', both: true },
  { key: 'autofill', label: 'Auto-fill' },
];

// Empty: nothing at all for a password (spaces can be part of one), blank
// for the rest.
const mergeEmpty = (key, v) => (key === 'password' ? (v ?? '') === '' : String(v ?? '').trim() === '');

function mergeConflicts(a, b) {
  return MERGE_FIELDS.filter(f => {
    const x = a[f.key], y = b[f.key];
    if (f.key === 'autofill') return (x !== false) !== (y !== false);
    return !mergeEmpty(f.key, x) && !mergeEmpty(f.key, y) && String(x) !== String(y);
  });
}

// `b` merged into `a` (which keeps its id): `choice[key]` is 'a', 'b' or —
// for notes — 'both' where they disagree. URLs, tags and custom fields are
// joined. Every password left behind — either login's current one, ones a
// previous merge already set aside, the other login's history — goes to
// this one's history, except `stored` (`a`'s saved password, which Save
// moves to the history itself when it changes).
function mergeLogins(a, b, choice = {}, { stored } = {}) {
  const pick = key => {
    const x = a[key], y = b[key];
    if (key === 'autofill') return (choice[key] === 'b' ? y : x) !== false;
    if (mergeEmpty(key, x)) return y ?? '';
    if (mergeEmpty(key, y)) return x;
    if (String(x) === String(y)) return x;
    if (key === 'notes' && (choice.notes ?? 'both') === 'both') return `${x}\n\n${y}`;
    return choice[key] === 'b' ? y : x;
  };
  const lines = s => String(s || '').split('\n').map(u => u.trim()).filter(Boolean);
  const urls = [];
  for (const u of [...lines(a.urls), ...lines(b.urls)]) if (!urls.some(v => v.toLowerCase() === u.toLowerCase())) urls.push(u);
  const category = a.category || b.category || '';
  const tags = [...new Set([a.category, ...(a.moreTags || []), b.category, ...(b.moreTags || [])].map(t => String(t || '').trim()).filter(Boolean))];
  const custom = [...(a.customFields || [])];
  for (const f of b.customFields || []) {
    // The same field (in the same section) on both: one copy, hidden if
    // either side hid it.
    const same = custom.find(c => c.label === f.label && c.value === f.value && (c.section || '') === (f.section || ''));
    if (!same) custom.push({ ...f, id: undefined });
    else if (Vault.SECRET_KINDS.includes(f.kind) && !Vault.SECRET_KINDS.includes(same.kind)) custom[custom.indexOf(same)] = { ...same, kind: f.kind };
  }
  const password = pick('password');
  const left = [...new Set([a.password, b.password, ...(a.extraPasswordHistory || []), ...(b.extraPasswordHistory || []), ...(b._history || [])])]
    .filter(p => p && p !== password && p !== stored && !(a._history || []).includes(p));
  return {
    ...a,
    name: pick('name'), email: pick('email'), password, secret: pick('secret'), notes: pick('notes'),
    autofill: pick('autofill'), autoLogin: a.autoLogin !== false && b.autoLogin !== false, urls: urls.join('\n'), category, moreTags: tags.filter(t => t !== category),
    customFields: custom, domain: a.domain || b.domain,
    links: [...new Set([...(a.links || []), ...(b.links || [])])].filter(id => id !== a._id && id !== b._id),
    extraPasswordHistory: left,
  };
}

// The merge panel inside a login's editor: pick the other login, settle the
// fields that disagree, then Merge (the other login leaves the list; nothing
// is written until Save, like every other edit).
function openMergePanel(body, idx) {
  const a = draft[idx];
  const others = draft.filter((e, i) => i !== idx && isLoginEntry(e) && e._id && _draftBase.some(b => b._id === e._id));
  if (!others.length) { setStatus('There is no other login to merge with', false); return; }
  const dom = accountIconDomain(a);
  // Same site: the same host, or one a subdomain of the other
  // (cloud.digitalocean.com and digitalocean.com).
  const sameSite = o => {
    const d = accountIconDomain(o);
    return !!d && !!dom && (d === dom || d.endsWith(`.${dom}`) || dom.endsWith(`.${d}`));
  };
  others.sort((x, y) => sameSite(y) - sameSite(x) || (x.name || '').localeCompare(y.name || ''));
  body.querySelector('.merge-panel')?.remove();
  const panel = document.createElement('div');
  panel.className = 'merge-panel';
  panel.innerHTML = `
    <div class="merge-title">Merge another login into this one</div>
    <div class="merge-pick">
      <input class="merge-search" type="text" placeholder="Search a login by name, username or site" autocomplete="off"
        role="combobox" aria-expanded="true" aria-controls="merge-results" aria-autocomplete="list" aria-label="Login to merge into this one">
      <div class="merge-results" id="merge-results" role="listbox"></div>
    </div>
    <div class="merge-picked" style="display:none"></div>
    <div class="merge-conflicts"></div>
    <div class="merge-actions">
      <button type="button" class="btn-crypto-ok merge-apply" disabled>Merge</button>
      <button type="button" class="btn-del merge-cancel">Cancel</button>
    </div>`;
  body.querySelector('.acc-body-head').after(panel);
  // Nothing is chosen until the user picks a login from the search.
  let picked = null;
  const target = () => picked;
  const siteOf = o => accountIconDomain(o) || '';
  const search = panel.querySelector('.merge-search');
  const results = panel.querySelector('.merge-results');
  let active = 0;
  const matches = () => {
    const q = search.value.trim().toLowerCase();
    return others.filter(o => !q || [o.name, o.email, o.urls].some(v => String(v || '').toLowerCase().includes(q)));
  };
  const renderResults = () => {
    const list = matches();
    active = Math.min(active, Math.max(list.length - 1, 0));
    results.innerHTML = list.length ? list.map((o, i) => `
      <button type="button" class="merge-option${i === active ? ' active' : ''}" data-id="${esc(o._id)}" role="option"
        id="merge-opt-${i}" aria-selected="${i === active}" tabindex="-1">
        ${avatarHTML(o, 'acc-av-sm')}
        <span class="merge-option-text">
          <span class="merge-option-name">${esc(o.name || 'Untitled')}${sameSite(o) ? ' <span class="merge-same">Same site</span>' : ''}</span>
          <span class="merge-option-sub">${esc([o.email, siteOf(o)].filter(Boolean).join(' · '))}</span>
        </span>
      </button>`).join('') : '<div class="merge-hint">No login matches.</div>';
    results.querySelectorAll('.merge-option').forEach(btn => btn.addEventListener('click', () => pick(btn.dataset.id)));
    // The highlighted login stays visible and is the one announced.
    const current = results.querySelector('.merge-option.active');
    if (current) {
      search.setAttribute('aria-activedescendant', current.id);
      current.scrollIntoView({ block: 'nearest' });
    } else search.removeAttribute('aria-activedescendant');
  };
  const pick = id => {
    picked = others.find(o => o._id === id) || null;
    if (!picked) return;
    panel.querySelector('.merge-pick').style.display = 'none';
    const box = panel.querySelector('.merge-picked');
    box.style.display = '';
    box.innerHTML = `${avatarHTML(picked, 'acc-av-sm')}
      <span class="merge-option-text"><span class="merge-option-name">${esc(picked.name || 'Untitled')}</span>
      <span class="merge-option-sub">${esc([picked.email, siteOf(picked)].filter(Boolean).join(' · '))}</span></span>
      <button type="button" class="coll-link merge-change">Change</button>`;
    box.querySelector('.merge-change').addEventListener('click', () => {
      picked = null;
      box.style.display = 'none';
      panel.querySelector('.merge-pick').style.display = '';
      panel.querySelector('.merge-conflicts').innerHTML = '';
      panel.querySelector('.merge-apply').disabled = true;
      search.focus();
    });
    panel.querySelector('.merge-apply').disabled = false;
    renderConflicts();
  };
  search.addEventListener('input', () => { active = 0; renderResults(); });
  search.addEventListener('keydown', e => {
    const list = matches();
    if (e.key === 'ArrowDown') { active = Math.min(active + 1, list.length - 1); renderResults(); e.preventDefault(); }
    else if (e.key === 'ArrowUp') { active = Math.max(active - 1, 0); renderResults(); e.preventDefault(); }
    else if (e.key === 'Enter' && list[active]) { pick(list[active]._id); e.preventDefault(); }
  });
  const show = (f, v) => (f.key === 'autofill' ? (v !== false ? 'On' : 'Off') : String(v ?? ''));
  const cell = (f, v) => (f.secret
    ? `<span class="merge-secret" data-value="${esc(show(f, v))}">${'•'.repeat(10)}</span>`
    : `<span>${esc(show(f, v))}</span>`);
  // What the choices on screen were made for: Merge re-checks it, since the
  // editor can change while the panel is open.
  let shownFor = '';
  const conflictKey = list => JSON.stringify(list.map(f => [f.key, String(draft[idx][f.key] ?? ''), String(target()[f.key] ?? '')]));
  const renderConflicts = () => {
    syncOpenAccToDraft();
    const b = target();
    const list = mergeConflicts(draft[idx], b);
    shownFor = conflictKey(list);
    const box = panel.querySelector('.merge-conflicts');
    box.innerHTML = list.length
      ? '<div class="merge-hint">These differ — choose what stays. Everything else (URLs, tags, custom fields, empty fields) is combined.</div>' + list.map(f => `
        <div class="merge-row" data-key="${f.key}">
          <div class="merge-label">${esc(f.label)}${f.secret ? ` <button type="button" class="coll-link merge-reveal">Show</button>` : ''}</div>
          <label><input type="radio" name="m-${f.key}" value="a" ${f.both ? '' : 'checked'}> ${cell(f, draft[idx][f.key])} <em>this one</em></label>
          <label><input type="radio" name="m-${f.key}" value="b"> ${cell(f, b[f.key])} <em>${esc(b.name || 'other')}</em></label>
          ${f.both ? '<label><input type="radio" name="m-' + f.key + '" value="both" checked> <span>Keep both</span></label>' : ''}
        </div>`).join('')
      : '<div class="merge-hint">Nothing conflicts: the other login\'s details are added to this one.</div>';
    // Show / hide both values of a password or 2FA row, to tell them apart.
    box.querySelectorAll('.merge-reveal').forEach(btn => btn.addEventListener('click', () => {
      const shown = btn.textContent === 'Hide';
      btn.textContent = shown ? 'Show' : 'Hide';
      btn.closest('.merge-row').querySelectorAll('.merge-secret').forEach(s => { s.textContent = shown ? '•'.repeat(10) : s.dataset.value; });
    }));
  };
  panel.querySelector('.merge-cancel').addEventListener('click', () => panel.remove());
  panel.querySelector('.merge-apply').addEventListener('click', () => {
    syncOpenAccToDraft();
    const b = target();
    if (!b) return;
    if (conflictKey(mergeConflicts(draft[idx], b)) !== shownFor) {
      // Something changed in the editor since the choices were shown.
      renderConflicts();
      setStatus('The login changed — review the choices, then Merge', false);
      return;
    }
    const choice = Object.fromEntries([...panel.querySelectorAll('.merge-row')].map(r => [r.dataset.key, r.querySelector('input:checked')?.value || 'a']));
    const merged = mergeLogins(draft[idx], b, choice, { stored: _draftBase.find(x => x._id === draft[idx]._id)?.password });
    const bIdx = draft.indexOf(b);
    draft[idx] = merged;
    draft.splice(bIdx, 1);
    // Items that linked the other login link this one now.
    if (b._id) for (const d of draft) if (d !== merged && linksOf(d).includes(b._id)) setLinks(d, linksOf(d).map(id => (id === b._id ? merged._id : id)));
    openAccIdx = draft.indexOf(merged);
    rebuildAccountsDOM();
    renderVaultFilters();
    applyVaultSearch();
    renderAccDetail();
    setStatus(`Merged "${b.name || 'login'}" into "${merged.name || 'login'}" — Save to keep it`);
  });
  renderResults();
  search.focus();
}

// ── Custom fields (every editor) ──
// ── Files (a `file` field: the type's, or a custom one) ──
// A chip with the file's name and size: Show / Copy for a text file,
// Download, Replace, Remove. The value (a data: URL, Vault.fileValue) lives in
// a hidden input — `.item-field` or `.cf-value` — so editors read it back like
// any field. All of an item's files together stay under Vault.FILE_BYTES_LIMIT.
const formatBytes = n => (n < 1024 ? `${n} B` : `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`);
const fileBadge = name => (/\.([A-Za-z0-9]{1,4})$/.exec(name)?.[1] || 'file').toLowerCase();
const fileTooLarge = (name, size) =>
  `${name} is ${formatBytes(size)}: an item holds up to ${Vault.FILE_BYTES_LIMIT / 1024} KB of files (keys, certificates, config files)`;
const hasFiles = e => [...(e.dataTransfer?.types || [])].includes('Files');

function downloadFile(file) {
  const a = document.createElement('a');
  a.download = file.name;
  a.href = URL.createObjectURL(new Blob([file.bytes], { type: file.mime }));
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  setStatus(`${file.name} saved to Downloads — that copy isn't protected, delete it when you're done`);
}

// Opens the file chooser (call it within a click) and passes the chosen file on.
function chooseFile(onFile, { multiple = false } = {}) {
  const input = document.createElement('input');
  input.type = 'file';
  input.multiple = multiple;
  input.addEventListener('change', () => { for (const f of input.files) onFile(f); });
  input.click();
}

function fileFieldHTML(inputHTML) {
  return `<div class="file-field">${inputHTML}<div class="file-view"></div></div>`;
}

function fileViewHTML(value, readOnly) {
  const f = Vault.fileOf(value);
  if (!f) {
    return readOnly ? '<div class="file-empty">No file</div>'
      : `<div class="file-empty"><button type="button" class="file-btn file-choose">Choose file…</button><span>or drop it here</span></div>`;
  }
  const text = Vault.fileText(f) !== null;
  const badge = /\.[A-Za-z0-9]{1,4}$/.test(f.name) ? fileBadge(f.name)
    : /-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(Vault.fileText(f) || '') ? 'key' : 'file';
  return `<div class="file-chip">
      <span class="file-badge">${esc(badge)}</span>
      <span class="file-meta"><span class="file-name">${esc(f.name)}</span><span class="file-size">${formatBytes(f.size)} · ${text ? 'text' : 'binary'}</span></span>
      <span class="file-actions">
        ${text ? '<button type="button" class="file-btn file-show">Show</button><button type="button" class="file-btn file-copy">Copy</button>' : ''}
        <button type="button" class="file-btn file-download">Download</button>
        ${readOnly ? '' : '<button type="button" class="file-btn file-replace">Replace</button><button type="button" class="file-btn file-remove" title="Remove the file">✕</button>'}
      </span>
    </div>
    <pre class="file-preview" hidden></pre>`;
}

// Wires a .file-field; `onChange(value)` after the user picks, drops or
// removes a file.
function mountFileField(wrap, { readOnly = false, onChange = null } = {}) {
  const input = wrap.querySelector('input[type="hidden"]');
  const view = wrap.querySelector('.file-view');
  const set = value => {
    input.value = value;
    input.dataset.dirty = '1';
    render();
    onChange?.(value);
  };
  const take = async file => {
    const others = [...(wrap.closest('.acc-body') || wrap).querySelectorAll('.file-field input[type="hidden"]')]
      .filter(i => i !== input).reduce((n, i) => n + (Vault.fileOf(i.value)?.size || 0), 0);
    if (!file.size) { setStatus(`${file.name} is empty`, false); return; }
    if (file.size + others > Vault.FILE_BYTES_LIMIT) { setStatus(fileTooLarge(file.name, file.size), false); return; }
    set(Vault.fileValue(file.name, file.type, new Uint8Array(await file.arrayBuffer())));
  };
  const render = () => {
    view.innerHTML = fileViewHTML(input.value, readOnly);
    const f = Vault.fileOf(input.value);
    const on = (cls, fn) => view.querySelector(cls)?.addEventListener('click', fn);
    on('.file-choose', () => chooseFile(take));
    on('.file-replace', () => chooseFile(take));
    on('.file-remove', async () => {
      if (!(await askConfirm({ title: `Remove ${f.name}?`, text: 'It leaves this item when you save.', confirm: 'Remove' }))) return;
      set('');
    });
    on('.file-download', () => downloadFile(f));
    on('.file-copy', async () => { if (await copyText(Vault.fileText(f))) setStatus(`${f.name} copied`); });
    on('.file-show', e => {
      const pre = view.querySelector('.file-preview');
      pre.hidden = !pre.hidden;
      pre.textContent = pre.hidden ? '' : Vault.fileText(f);
      e.currentTarget.textContent = pre.hidden ? 'Show' : 'Hide';
    });
  };
  if (!readOnly) {
    // Dropped here: this field's file (the vault's own drop adds a new item).
    wrap.addEventListener('dragover', e => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      e.stopPropagation();
      wrap.classList.add('drop-hot');
    });
    wrap.addEventListener('dragleave', () => wrap.classList.remove('drop-hot'));
    wrap.addEventListener('drop', e => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      e.stopPropagation();
      wrap.classList.remove('drop-hot');
      if (e.dataTransfer.files[0]) take(e.dataTransfer.files[0]);
    });
  }
  render();
}

// The user's own label + value rows on an item, one compact row each, grouped
// in sections: the default "Custom fields" one, plus named ones ("Bank
// details") — a field's `section`. "Hidden" ones are masked with show/copy.
// Read back with readCustomFields().
// The field's kind is kept as it is (hidden, multiline, a newer version's…)
// unless the user switches it with the 🔒 button (then text ⇄ password).
const CF_ADD_KINDS = [
  { kind: 'text', label: 'Text' },
  { kind: 'password', label: 'Hidden' },
  { kind: 'email', label: 'Email' },
  { kind: 'date', label: 'Date' },
  { kind: 'multiline', label: 'Multi-line' },
  { kind: 'file', label: 'File' },
];
const CF_PLACEHOLDER = { email: 'name@example.com', date: 'YYYY-MM-DD', url: 'https://…', phone: '+1 555 0100' };

// Security questions (Vault.isSecurityQuestion): the question is the row's
// label, the answer its always-hidden value. Added from the default
// section's bar into their own "Security questions" section.
const SQ_SECTION = 'Security questions';
const SQ_SUGGESTIONS = [
  "Mother's maiden name", 'City of birth', "Name of your first pet", 'Name of your first school',
  'Your first car', 'Street you grew up on', "Your father's middle name", 'Your favorite teacher',
  'City where your parents met', 'Your childhood nickname',
];
const sqDatalistHTML = () => `<datalist id="cf-sq-list">${SQ_SUGGESTIONS.map(q => `<option value="${esc(q)}">`).join('')}</datalist>`;

function customFieldRowHTML(f = {}) {
  const kind = f.kind || 'text';
  const hidden = Vault.SECRET_KINDS.includes(kind);
  const value = esc(f.value ?? '');
  const placeholder = CF_PLACEHOLDER[kind] || 'Value';
  const id = esc(f.id || `c-${crypto.randomUUID()}`);
  if (Vault.isSecurityQuestion(f)) {
    return `<div class="cf-row cf-question" data-id="${id}" data-kind="hidden" data-format="question">
    <input class="cf-label" type="text" placeholder="Question" value="${esc(f.label || '')}" maxlength="200" list="cf-sq-list" aria-label="Security question">
    <input class="cf-value" type="password" placeholder="Answer" value="${value}" autocomplete="off" aria-label="Answer">
    <span class="cf-actions">
      <button type="button" class="btn-eye cf-eye" title="Show/hide">${SVG_EYE}</button>
      <button type="button" class="btn-eye cf-copy" title="Copy">⧉</button>
      <button type="button" class="btn-eye cf-del" title="Remove">✕</button>
    </span>
  </div>`;
  }
  // A new row gets its id now: reading the form twice (Save re-reads it)
  // must give the same fields.
  if (kind === 'file') {
    return `<div class="cf-row cf-file" data-id="${id}" data-kind="file">
    <input class="cf-label" type="text" placeholder="Label" value="${esc(f.label || '')}" maxlength="60" aria-label="Field label">
    ${fileFieldHTML(`<input type="hidden" class="cf-value" value="${value}">`)}
    <span class="cf-actions"><button type="button" class="btn-eye cf-del" title="Remove">✕</button></span>
  </div>`;
  }
  const recovery = Vault.isRecoveryCode(f);
  return `<div class="cf-row" data-id="${id}" data-kind="${esc(recovery ? 'hidden' : kind)}"${recovery ? ' data-format="recovery-code"' : ''}>
    <input class="cf-label" type="text" placeholder="Label" value="${esc(f.label || (recovery ? 'Recovery code' : ''))}" maxlength="60" aria-label="Field label">
    ${kind === 'multiline'
      ? `<textarea class="cf-value" placeholder="Value" aria-label="Field value">
${value}</textarea>`
      : `<input class="cf-value" type="${hidden || recovery ? 'password' : 'text'}" placeholder="${recovery ? 'One recovery code' : placeholder}" value="${value}" autocomplete="off" aria-label="Field value">`}
    <span class="cf-actions">
      ${hidden || recovery ? `<button type="button" class="btn-eye cf-eye" title="Show/hide">${SVG_EYE}</button>` : ''}
      <button type="button" class="btn-eye cf-copy" title="Copy">⧉</button>
      ${recovery ? '' : `<button type="button" class="btn-eye cf-hide${hidden ? ' on' : ''}" title="${hidden ? 'Hidden — click to show it as plain text' : 'Plain text — click to hide it'}">${hidden ? '🔒' : '🔓'}</button>`}
      <button type="button" class="btn-eye cf-del" title="Remove">✕</button>
    </span>
  </div>`;
}

function customSectionHTML(name, fields, readOnly, recovery = false) {
  const named = name !== '';
  return `<div class="cf-section${named ? ' cf-named' : ''}">
    <div class="cf-head">
      ${named
        ? `<input class="cf-section-name" type="text" value="${esc(name)}" placeholder="Section name" maxlength="60" aria-label="Section name">
           ${readOnly ? '' : '<button type="button" class="cf-section-del" title="Remove this section and its fields">✕</button>'}`
        : '<label>Custom fields</label>'}
    </div>
    <div class="cf-list">${fields.map(customFieldRowHTML).join('')}</div>
    ${readOnly ? '' : `<div class="cf-add-bar">${CF_ADD_KINDS.map(k =>
      `<button type="button" class="cf-add-kind${k.kind === 'text' ? ' cf-add' : ''}" data-kind="${k.kind}">+ ${k.label}</button>`).join('')}${named
      ? '' : `<button type="button" class="cf-add-question">+ Security question</button>${recovery ? '<button type="button" class="cf-add-recovery">+ Recovery code</button>' : ''}`}</div>`}
  </div>`;
}

// The default section first, then named ones in the order their first field
// comes.
function customFieldsHTML(fields, readOnly = false, recovery = false) {
  const groups = new Map([['', []]]);
  for (const f of fields || []) {
    const name = (f.section || '').trim();
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name).push(f);
  }
  return `<div class="acc-field cf-fields"${readOnly ? ' data-readonly="1"' : ''}>
    ${readOnly ? '' : sqDatalistHTML()}
    ${[...groups].map(([name, list]) => customSectionHTML(name, list, readOnly, recovery)).join('')}
    ${readOnly ? '' : '<button type="button" class="coll-link cf-new-section">+ New section</button>'}
  </div>`;
}

function readCustomFields(body) {
  return [...body.querySelectorAll('.cf-row')].map(row => {
    const section = row.closest('.cf-section')?.querySelector('.cf-section-name')?.value.trim() || '';
    return {
      id: row.dataset.id,
      label: row.querySelector('.cf-label').value.trim(),
      value: row.querySelector('.cf-value').value,
      kind: row.dataset.kind || 'text',
      ...(section ? { section } : {}),
      ...(['question', 'recovery-code'].includes(row.dataset.format) ? { format: row.dataset.format } : {}),
    };
  }).filter(f => Vault.isRecoveryCode(f) ? f.value.trim() : f.label || f.value);
}

function mountCustomFields(body) {
  const root = body.querySelector('.cf-fields');
  if (!root) return;
  const wire = row => {
    const file = row.querySelector('.file-field');
    if (file) mountFileField(file, { readOnly: !!root.dataset.readonly });
    row.querySelector('.cf-eye')?.addEventListener('click', e => {
      const inp = row.querySelector('.cf-value');
      const reveal = inp.type === 'password';
      inp.type = reveal ? 'text' : 'password';
      e.currentTarget.innerHTML = reveal ? SVG_EYE_OFF : SVG_EYE;
    });
    row.querySelector('.cf-copy')?.addEventListener('click', async () => {
      if (await copyText(row.querySelector('.cf-value').value)) setStatus('Copied');
    });
    row.querySelector('.cf-hide')?.addEventListener('click', () => {
      const f = { id: row.dataset.id, label: row.querySelector('.cf-label').value, value: row.querySelector('.cf-value').value };
      f.kind = Vault.SECRET_KINDS.includes(row.dataset.kind) ? 'text' : 'password';
      const tmp = document.createElement('template');
      tmp.innerHTML = customFieldRowHTML(f);
      const next = tmp.content.firstElementChild;
      row.replaceWith(next);
      wire(next);
    });
    row.querySelector('.cf-del')?.addEventListener('click', () => row.remove());
  };
  const addRow = (section, kind, extra = {}) => {
    const tmp = document.createElement('template');
    tmp.innerHTML = customFieldRowHTML({ kind, ...extra });
    const row = tmp.content.firstElementChild;
    section.querySelector('.cf-list').appendChild(row);
    wire(row);
    row.querySelector('.cf-label').focus();
    // A file row starts by picking the file (still within the click).
    if (kind === 'file') row.querySelector('.file-choose')?.click();
  };
  const wireSection = section => {
    section.querySelectorAll('.cf-row').forEach(wire);
    section.querySelectorAll('.cf-add-kind').forEach(btn => btn.addEventListener('click', () => addRow(section, btn.dataset.kind)));
    section.querySelector('.cf-add-question')?.addEventListener('click', () => addQuestion());
    section.querySelector('.cf-add-recovery')?.addEventListener('click', () => addRow(section, 'hidden', { format: 'recovery-code' }));
    section.querySelector('.cf-section-del')?.addEventListener('click', async () => {
      const name = section.querySelector('.cf-section-name').value.trim() || 'this section';
      const filled = [...section.querySelectorAll('.cf-row')].some(r => r.querySelector('.cf-label').value.trim() || r.querySelector('.cf-value').value);
      if (filled && !(await askConfirm({ title: `Remove "${name}" and its fields?`, text: 'They leave this item when you save.', confirm: 'Remove' }))) return;
      section.remove();
    });
  };
  const newSection = name => {
    const tmp = document.createElement('template');
    tmp.innerHTML = customSectionHTML(name, [], false);
    const section = tmp.content.firstElementChild;
    root.querySelector('.cf-new-section').before(section);
    wireSection(section);
    return section;
  };
  // A security question goes to the "Security questions" section (made when
  // there's none yet), wherever it's added from.
  const addQuestion = () => {
    const section = [...root.querySelectorAll('.cf-section')]
      .find(s => s.querySelector('.cf-section-name')?.value.trim().toLowerCase() === SQ_SECTION.toLowerCase())
      || newSection(SQ_SECTION);
    addRow(section, 'hidden', { format: 'question' });
  };
  root.querySelectorAll('.cf-section').forEach(wireSection);
  // A new section starts with one empty row; one left with no filled field
  // isn't saved (its name lives on its fields).
  root.querySelector('.cf-new-section')?.addEventListener('click', () => {
    const section = newSection('New section');
    addRow(section, 'text');
    const name = section.querySelector('.cf-section-name');
    name.focus();
    name.select();
  });
}

// ── Related items (every personal editor) ──
// An item links others by id (`links`: a login's v1 account carries them,
// other items keep them on `entry.item`). A link shows on both sides: an
// item's related list is what it links plus what links it. Only personal,
// saved items take part (a new login has no id until it's saved).
const linksOf = e => (e._kind ? e.item?.links : e.links) || [];

function setLinks(e, list) {
  const links = [...new Set(list)].filter(id => id && id !== e._id);
  if (!e._kind) { e.links = links; return; }
  if (links.length) e.item.links = links; else delete e.item.links;
}

const linkable = e => !!e && !isSharedEntry(e) && !!e._id;

function relatedEntries(entry) {
  if (!linkable(entry)) return [];
  const out = new Map();
  for (const id of linksOf(entry)) {
    const e = draft.find(d => d._id === id);
    if (linkable(e) && e !== entry) out.set(id, e);
  }
  for (const d of draft) if (d !== entry && linkable(d) && linksOf(d).includes(entry._id)) out.set(d._id, d);
  return [...out.values()];
}

function unlinkEntries(a, b) {
  setLinks(a, linksOf(a).filter(id => id !== b._id));
  setLinks(b, linksOf(b).filter(id => id !== a._id));
}

const relatedLabel = e => e.name || (e._kind ? `Untitled ${typeLabel(e.type).toLowerCase()}` : 'Untitled login');
const relatedSub = e => [e._kind ? typeLabel(e.type) : 'Login', e.email].filter(Boolean).join(' · ');

function relatedHTML(entry) {
  if (isSharedEntry(entry)) return '';
  if (!entry._id) {
    return `<div class="acc-field rel-section"><label>Related</label>
      <div class="rel-hint">Save this login first, then link notes and other items to it.</div></div>`;
  }
  const list = relatedEntries(entry);
  return `<div class="acc-field rel-section">
    <div class="rel-head">
      <label>Related${list.length ? ` · ${list.length}` : ''}</label>
      <button type="button" class="coll-link rel-link" aria-expanded="false">+ Link item</button>
    </div>
    <div class="rel-picker" hidden>
      <input class="rel-search" type="text" placeholder="Search your vault…" aria-label="Search items to link" autocomplete="off">
      <div class="rel-results"></div>
    </div>
    <div class="rel-list">${list.map(e => `
      <div class="rel-row" data-id="${esc(e._id)}">
        <button type="button" class="rel-open" title="Open">
          ${avatarHTML(e, 'acc-av-sm')}
          <span class="rel-text"><span class="rel-name">${esc(relatedLabel(e))}</span><span class="rel-sub">${esc(relatedSub(e))}</span></span>
        </button>
        <button type="button" class="rel-unlink" title="Unlink (keeps both items)" aria-label="Unlink ${esc(relatedLabel(e))}">✕</button>
      </div>`).join('')}</div>
    <button type="button" class="coll-link rel-new-note">+ New note linked here</button>
  </div>`;
}

// Opens another draft entry in the editor (what a click on its list row does).
function openDraftEntry(target) {
  const i = draft.indexOf(target);
  if (i < 0) return;
  openAccIdx = i;
  rebuildAccountsDOM();
  renderVaultFilters();
  applyVaultSearch();
  renderAccDetail();
}

function mountRelated(body, entry) {
  const section = body.querySelector('.rel-section');
  if (!section || !entry._id) return;
  const byId = id => draft.find(d => d._id === id);
  section.querySelectorAll('.rel-row').forEach(row => {
    const target = byId(row.dataset.id);
    row.querySelector('.rel-open').addEventListener('click', () => {
      syncOpenAccToDraft();
      openDraftEntry(target);
    });
    row.querySelector('.rel-unlink').addEventListener('click', () => {
      syncOpenAccToDraft();
      unlinkEntries(entry, target);
      renderAccDetail();
      refreshVaultAvatars();
    });
  });

  const picker = section.querySelector('.rel-picker');
  const search = section.querySelector('.rel-search');
  const results = section.querySelector('.rel-results');
  const showResults = () => {
    const q = search.value.trim().toLowerCase();
    const related = new Set(relatedEntries(entry));
    const matches = draft
      .filter(d => d !== entry && linkable(d) && !related.has(d))
      .filter(d => !q || `${d.name || ''} ${d.email || ''}`.toLowerCase().includes(q))
      .sort((a, b) => relatedLabel(a).localeCompare(relatedLabel(b)))
      .slice(0, 8);
    results.innerHTML = matches.length
      ? matches.map(d => `<button type="button" class="rel-option" data-id="${esc(d._id)}">
          ${avatarHTML(d, 'acc-av-sm')}
          <span class="rel-text"><span class="rel-name">${esc(relatedLabel(d))}</span><span class="rel-sub">${esc(relatedSub(d))}</span></span>
        </button>`).join('')
      : `<div class="rel-hint">${q ? 'Nothing matches' : 'Nothing else to link yet'}</div>`;
    results.querySelectorAll('.rel-option').forEach(btn => btn.addEventListener('click', () => {
      syncOpenAccToDraft();
      setLinks(entry, [...linksOf(entry), btn.dataset.id]);
      renderAccDetail();
      refreshVaultAvatars();
    }));
  };
  section.querySelector('.rel-link').addEventListener('click', e => {
    const open = picker.hidden;
    picker.hidden = !open;
    e.currentTarget.setAttribute('aria-expanded', String(open));
    if (open) { showResults(); search.focus(); }
  });
  search.addEventListener('input', showResults);
  search.addEventListener('keydown', e => {
    if (e.key === 'Escape') { picker.hidden = true; section.querySelector('.rel-link').setAttribute('aria-expanded', 'false'); }
    if (e.key === 'Enter') { e.preventDefault(); results.querySelector('.rel-option')?.click(); }
  });

  // A new note that links back here, opened to be written.
  section.querySelector('.rel-new-note').addEventListener('click', () => {
    syncOpenAccToDraft();
    // The login's tags, so the note shows under the same category filters.
    const note = entryOf(Vault.newItem('note', {
      title: entry.name ? `${entry.name} notes` : '',
      tags: VaultAccounts.normalizeTags([entry.category, ...(entry.moreTags || [])]),
    }));
    setLinks(note, [entry._id]);
    draft.push(note);
    if (!matchesFilters(note)) clearFilters();
    openDraftEntry(note);
    document.querySelector('#acc-detail .item-notes')?.focus();
  });
}

// The category (first tag) chooser plus "More tags", shared by every editor.
function tagFieldsHTML(entry) {
  const cat = (entry.category || '').trim();
  return `
    <div class="acc-field">
      <label>Category</label>
      <div class="cat-choose" data-value="${esc(cat)}">
        <button type="button" class="cat-choice${cat ? '' : ' sel'}" data-cat=""><span class="cat-dot" style="background:var(--ink-4)"></span>None</button>
        ${draftCategories().map(c => `<button type="button" class="cat-choice${cat === c ? ' sel' : ''}" data-cat="${esc(c)}">${catDot(c)}${esc(c)}</button>`).join('')}
        <button type="button" class="cat-choice new">+ New</button>
      </div>
    </div>
    <div class="acc-field">
      <label>More tags (comma separated)</label>
      <input class="acc-more-tags" type="text" placeholder="e.g. client-x, infra" value="${esc((entry.moreTags || []).join(', '))}">
    </div>`;
}

function mountCategoryChooser(body) {
  const choose = body.querySelector('.cat-choose');
  choose.querySelectorAll('.cat-choice:not(.new)').forEach(btn => {
    btn.addEventListener('click', () => {
      choose.dataset.value = btn.dataset.cat;
      choose.querySelectorAll('.cat-choice').forEach(b => b.classList.remove('sel'));
      btn.classList.add('sel');
      choose.parentElement.querySelector('.cat-new-input')?.remove();
    });
  });
  choose.querySelector('.cat-choice.new').addEventListener('click', () => {
    const field = choose.parentElement;
    let inp = field.querySelector('.cat-new-input');
    if (inp) { inp.focus(); return; }
    inp = document.createElement('input');
    inp.className = 'cat-new-input';
    inp.placeholder = 'New category name';
    inp.maxLength = 24;
    inp.value = '';
    inp.addEventListener('input', () => {
      const v = inp.value.trim();
      choose.dataset.value = v;
      // A typed value supersedes any selected pill.
      choose.querySelectorAll('.cat-choice').forEach(b => b.classList.remove('sel'));
    });
    inp.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); inp.blur(); } });
    field.appendChild(inp);
    inp.focus();
  });
}

// Editor for a non-login item, built from its fields (the type's template,
// plus any field it carries that this version doesn't know — kept as text).
// Secret kinds are masked with show/copy; password kinds can be generated.
function renderItemDetail(container, entry) {
  const idx = openAccIdx;
  const item = entry.item;
  const fieldHTML = f => {
    const id = esc(f.id);
    const val = esc(String(f.value ?? ''));
    const secret = Vault.SECRET_KINDS.includes(f.kind);
    let input;
    const known = Vault.FIELD_KINDS.includes(f.kind);
    if (f.format === 'address') return ''; // in the Addresses list (walletAddressesHTML)
    if (f.format === 'bip39') return seedFieldHTML(f, readOnly);
    // A wallet secret already saved shows / copies only after the master password.
    const guard = Vault.isWalletSecret(item, f) && String(f.value ?? '') !== '' ? ' data-guard="1"' : '';
    if (f.kind === 'file') {
      return `<div class="acc-field" data-field="${id}">
      <label>${esc(f.label || f.id)}</label>
      ${fileFieldHTML(`<input type="hidden" class="item-field" data-id="${id}" value="${val}">`)}
    </div>${entry.type === 'ssh' && f.id === 'privateKey' && !f.value && !readOnly ? sshGenerateHTML() : ''}`;
    }
    const fixed = entry.type === 'ssh' && f.id === 'fingerprint'; // computed from the key
    if (f.kind === 'multiline' || !known) input = `<textarea class="item-field" data-id="${id}">
${val}</textarea>`;
    else if (f.kind === 'date') input = `<input class="item-field" data-id="${id}" type="date" value="${val}">`;
    else input = `<input class="item-field" data-id="${id}" type="${secret ? 'password' : 'text'}" value="${val}" autocomplete="off"${fixed ? ' readonly' : ''}${guard}>`;
    return `<div class="acc-field" data-field="${id}">
      <label>${esc(f.label || f.id)}</label>
      <div class="field-row">
        ${input}
        ${secret ? `<button class="btn-eye" title="Show/hide">${SVG_EYE}</button>` : ''}
        ${f.kind === 'multiline' ? '' : '<button class="btn-eye btn-copy-field" title="Copy">⧉</button>'}
      </div>
      ${entry.type === 'ssh' && f.id === 'publicKey' && f.value ? sshAddKeyLinksHTML() : ''}
    </div>`;
  };
  const readOnly = isSharedEntry(entry) && entry.role === 'view';
  const body = document.createElement('div');
  body.className = 'acc-body open item-body';
  body.dataset.type = entry.type;
  body.innerHTML = `
    <div class="acc-body-head">
      <span class="acc-body-title">${esc(entry.name) || esc(`Untitled ${typeLabel(entry.type).toLowerCase()}`)}</span>
      <span class="type-tag">${esc(typeLabel(entry.type))}</span>
      <button class="btn-del" title="Delete">✕ Delete</button>
    </div>
    ${detectedHTML(entry)}
    <div class="acc-field">
      <label>Name</label>
      <input class="item-title" type="text" placeholder="${esc(typeLabel(entry.type))} name" value="${esc(entry.name)}">
    </div>
    ${(item.fields || []).filter(f => !f.custom).map(fieldHTML).join('')}
    ${Vault.TYPES[entry.type]?.addresses ? walletAddressesHTML(item, readOnly) : ''}
    ${Vault.TYPES[entry.type]?.totp ? `
    <div class="acc-field">
      <label>2FA secret (optional, base32 or hex)</label>
      <div class="field-row">
        <input class="item-totp" type="password" value="${esc(item.totp?.secret || '')}" autocomplete="off">
        <button class="btn-eye btn-eye-totp" title="Show/hide">${SVG_EYE}</button>
      </div>
    </div>` : ''}
    ${Vault.TYPES[entry.type]?.urls ? `
    <div class="acc-field">
      <label>URLs (one per line, * wildcard ok)</label>
      <textarea class="item-urls">
${esc((item.urls || []).join('\n'))}</textarea>
    </div>` : ''}
    ${entry.type === 'login' ? advancedSettingsHTML(item.autofill, item.autoLogin, isSharedEntry(entry) && entry.role === 'view') : ''}
    <div class="acc-field">
      <label>Notes</label>
      <textarea class="item-notes" placeholder="${entry.type === 'note' ? 'Write your note' : 'Anything else worth keeping'}">
${esc(item.notes || '')}</textarea>
    </div>
    ${customFieldsHTML(VaultAccounts.customFieldsOf(item), isSharedEntry(entry) && entry.role === 'view')}
    ${relatedHTML(entry)}
    ${tagFieldsHTML(entry)}
    ${collectionControlsHTML(entry)}
    ${sharingSectionHTML(entry)}`;

  body.querySelectorAll('.item-field').forEach(inp => inp.addEventListener('input', () => { inp.dataset.dirty = '1'; }));
  const shared = isSharedEntry(entry);
  if (shared) {
    body.querySelector('.acc-body-head .type-tag').textContent = `Shared · ${entry.collectionName}`;
    if (entry.role === 'view') {
      body.querySelectorAll('input, textarea').forEach(el => { el.readOnly = true; });
      body.querySelectorAll('.cat-choice').forEach(el => { el.disabled = true; });
      body.querySelectorAll(`.cf-del, .cf-hide, .cf-add-kind, .cf-add-question, .cf-add-recovery, .cf-new-section, .cf-section-del${entry.share ? '' : ', .btn-del'}`).forEach(el => el.remove());
    }
  }
  body.querySelector('.item-totp')?.addEventListener('input', e => { e.target.dataset.dirty = '1'; });
  body.querySelector('.btn-eye-totp')?.addEventListener('click', e => {
    const inp = body.querySelector('.item-totp');
    const reveal = inp.type === 'password';
    inp.type = reveal ? 'text' : 'password';
    e.currentTarget.innerHTML = reveal ? SVG_EYE_OFF : SVG_EYE;
  });
  mountSharingSection(body, entry);

  // An item shared with me: its owner deletes it. Given to me directly, I
  // can leave it; through a collection, the collection's managers decide.
  if (entry.share) {
    const del = body.querySelector('.btn-del');
    if (del && (entry.share.via || []).some(v => v.user_id)) {
      del.textContent = 'Leave';
      del.title = 'Stop seeing this shared item';
      del.classList.add('btn-leave-share');
    } else del?.remove();
  }
  body.querySelector('.btn-del')?.addEventListener('click', async () => {
    syncOpenAccToDraft();
    if (entry.share) {
      if (!(await askConfirm({ title: `Stop seeing "${draft[idx].name}"?`, text: `${entry.collectionName} can share it with you again.`, confirm: 'Leave' }))) return;
      try { await VaultShares.leave(entry.share); } catch { setStatus('Could not leave — check your connection', false); return; }
      sharedItems = [...sharedItems.filter(s => !s.share), ...await sharedWithMe(true)];
      // Still reachable through a collection: it stays, and says so.
      const still = sharedItems.filter(s => s.item.id === entry._id).map(sharedEntryOf);
      patchEntries([entry._id], still);
      setStatus(still.length ? `Your direct access to "${entry.name}" is removed — you still see it through a collection` : `You no longer see "${entry.name}"`);
      return;
    }
    if (shared) {
      if (!(await askConfirm({ title: `Delete "${draft[idx].name}"?`, text: `It's deleted from "${entry.collectionName}" for everyone in it.`, confirm: 'Delete' }))) return;
      await deleteSharedEntry(entry);
      return;
    }
    deleteEntryNow(draft[idx], draft[idx].name || `this ${typeLabel(entry.type).toLowerCase()}`);
  });
  body.querySelectorAll('.btn-eye:not(.btn-copy-field):not(.btn-eye-totp)').forEach(b => !b.closest('.cf-row, .addr-row') && b.addEventListener('click', async e => {
    const btn = e.currentTarget;
    const inp = btn.parentElement.querySelector('.item-field');
    const reveal = inp.type === 'password';
    if (reveal && inp.dataset.guard && !(await confirmWalletSecrets())) return;
    inp.type = reveal ? 'text' : 'password';
    btn.innerHTML = reveal ? SVG_EYE_OFF : SVG_EYE;
  }));
  body.querySelectorAll('.btn-copy-field').forEach(b => !b.closest('.addr-row') && b.addEventListener('click', async () => {
    const inp = b.parentElement.querySelector('.item-field');
    if (!inp.value) return;
    if (inp.dataset.guard) {
      if (await confirmWalletSecrets()) copySecret(inp.value, inp.closest('.acc-field')?.querySelector('label')?.textContent || 'Secret');
      return;
    }
    if (await copyText(inp.value)) setStatus('Copied');
  }));
  body.querySelector('.item-title').addEventListener('input', e => {
    const head = document.querySelector(`.acc-row[data-i="${idx}"] .acc-head-name`);
    if (head) head.textContent = e.target.value.trim() || `Untitled ${typeLabel(entry.type).toLowerCase()}`;
  });
  body.querySelectorAll('.acc-field[data-field] > .file-field').forEach(wrap => mountFileField(wrap, {
    readOnly,
    onChange: entry.type === 'ssh' && wrap.parentElement.dataset.field === 'privateKey' ? value => sshKeyChanged(idx, value) : null,
  }));
  if (entry.type === 'ssh') mountSsh(body, idx);
  mountSeedFields(body, readOnly);
  mountWalletAddresses(body, readOnly);
  mountDetected(body, idx);
  mountCategoryChooser(body);
  mountCustomFields(body);
  mountRelated(body, entry);
  container.innerHTML = '';
  container.appendChild(body);
}

// ── Crypto wallets ──
// The recovery phrase shows as numbered words, checked against the BIP39 list
// as it's typed (bip39.js); a saved one, like the wallet's other secrets
// (Vault.isWalletSecret), shows or copies only after the master password.
// Addresses are a list of network + address, each with its QR code.

function seedFieldHTML(f, readOnly) {
  const id = esc(f.id);
  const has = String(f.value ?? '').trim() !== '';
  return `<div class="acc-field seed-field" data-field="${id}">
      <label>${esc(f.label || f.id)}</label>
      <div class="seed-masked"${has ? '' : ' hidden'}>${'•'.repeat(12)} <span>hidden</span></div>
      <ol class="seed-grid" hidden></ol>
      <textarea class="item-field seed-input" data-id="${id}" spellcheck="false" autocomplete="off" autocapitalize="off"${has ? ' hidden data-guard="1"' : ''} placeholder="Paste or type the 12 to 24 words">
${esc(String(f.value ?? ''))}</textarea>
      ${has ? `<div class="seed-actions">
        <button type="button" class="home-cred-btn seed-show">Show</button>
        ${readOnly ? '' : '<button type="button" class="home-cred-btn seed-edit">Edit</button>'}
        <button type="button" class="home-cred-btn seed-copy">Copy</button>
      </div>` : ''}
      <div class="seed-check" aria-live="polite"></div>
      <div class="share-hint">Anyone with these words owns the wallet. Never type them into a website; OTPilot never gives them to AI agents.</div>
    </div>`;
}

// What the editor says about the phrase typed so far.
// `masked`: the phrase is hidden, so the message names no word.
async function seedCheckText(text, masked) {
  const c = await Bip39.check(text);
  if (!c.count) return { text: '', ok: null };
  if (c.unknown.length) {
    const u = c.unknown[0];
    const more = c.unknown.length > 1 ? ` (and ${c.unknown.length - 1} more)` : '';
    const word = masked ? `Word ${u.index + 1}` : `Word ${u.index + 1}, “${u.word}”,`;
    return { text: `${word} isn't in the BIP39 list${more}. Fine if your wallet uses another list.`, ok: false };
  }
  if (!c.countOk) return { text: `${c.count} word${c.count === 1 ? '' : 's'}: recovery phrases have 12, 15, 18, 21 or 24.`, ok: false };
  if (c.checksum === false) return { text: `${c.count} words, but the checksum doesn't match. Check for a typo or two swapped words.`, ok: false };
  return { text: `✓ Valid ${c.count}-word recovery phrase`, ok: true };
}

function mountSeedFields(body, readOnly) {
  body.querySelectorAll('.seed-field').forEach(box => {
    const input = box.querySelector('.seed-input');
    const grid = box.querySelector('.seed-grid');
    const masked = box.querySelector('.seed-masked');
    const check = box.querySelector('.seed-check');
    const showBtn = box.querySelector('.seed-show');
    let seq = 0;
    const recheck = async () => {
      const mine = ++seq;
      const r = await seedCheckText(input.value, input.hidden);
      if (mine !== seq) return;
      check.textContent = r.text;
      check.dataset.ok = r.ok === null ? '' : String(r.ok);
    };
    const hideGrid = () => {
      grid.hidden = true;
      grid.innerHTML = '';
      if (showBtn) showBtn.textContent = 'Show';
      if (input.hidden) masked.hidden = false;
    };
    input.addEventListener('input', recheck);
    recheck();
    showBtn?.addEventListener('click', async () => {
      if (!grid.hidden) { hideGrid(); return; }
      if (!(await confirmWalletSecrets())) return;
      grid.innerHTML = '';
      for (const w of input.value.trim().split(/\s+/).filter(Boolean)) {
        const li = document.createElement('li');
        li.textContent = w;
        grid.appendChild(li);
      }
      grid.hidden = false;
      masked.hidden = true;
      showBtn.textContent = 'Hide';
    });
    box.querySelector('.seed-edit')?.addEventListener('click', async () => {
      if (!(await confirmWalletSecrets())) return;
      hideGrid();
      masked.hidden = true;
      input.hidden = false;
      box.querySelector('.seed-edit').remove();
      recheck();
      if (!readOnly) input.focus();
    });
    box.querySelector('.seed-copy')?.addEventListener('click', async () => {
      if (await confirmWalletSecrets()) copySecret(Bip39.normalize(input.value), 'Recovery phrase');
    });
  });
}

function walletAddressesHTML(item, readOnly) {
  return `<div class="acc-field wallet-addrs">
      <label>Addresses</label>
      <div class="addr-list">${Vault.addressesOf(item).map(a => addrRowHTML(a, readOnly)).join('')}</div>
      ${readOnly ? '' : '<button type="button" class="cf-add-kind addr-add">+ Add address</button>'}
      <div class="share-hint">Public: share them to receive funds.</div>
    </div>`;
}

function addrRowHTML(a, readOnly) {
  const nets = [...CryptoAddresses.NETWORKS];
  if (a.network && !nets.includes(a.network)) nets.unshift(a.network);
  return `<div class="addr-row" data-id="${esc(a.id || `addr-${crypto.randomUUID()}`)}"${a.network ? ' data-picked="1"' : ''}>
      <div class="field-row">
        <select class="addr-net" aria-label="Network"${readOnly ? ' disabled' : ''}>
          <option value=""${a.network ? '' : ' selected'}>Network</option>
          ${nets.map(n => `<option value="${esc(n)}"${n === a.network ? ' selected' : ''}>${esc(n)}</option>`).join('')}
        </select>
        <input class="addr-value" type="text" value="${esc(a.address || '')}" placeholder="Address" spellcheck="false" autocomplete="off">
        <button type="button" class="btn-eye addr-copy" title="Copy">⧉</button>
        <button type="button" class="btn-eye addr-qr-btn" title="QR code">QR</button>
        ${readOnly ? '' : '<button type="button" class="btn-eye addr-del" title="Remove">✕</button>'}
      </div>
      <div class="addr-qr" hidden></div>
    </div>`;
}

function readWalletAddresses(body) {
  return [...body.querySelectorAll('.wallet-addrs .addr-row')].map(row => {
    const address = row.querySelector('.addr-value').value.trim();
    return { id: row.dataset.id, network: row.querySelector('.addr-net').value || CryptoAddresses.detect(address), address };
  });
}

function mountAddrRow(row) {
  const input = row.querySelector('.addr-value');
  const net = row.querySelector('.addr-net');
  const qr = row.querySelector('.addr-qr');
  // The network follows the address until the user picks one.
  input.addEventListener('input', () => {
    if (!row.dataset.picked) net.value = CryptoAddresses.detect(input.value);
    if (!qr.hidden) qr.innerHTML = CryptoAddresses.qrSvg(input.value);
  });
  net.addEventListener('change', () => { row.dataset.picked = '1'; });
  row.querySelector('.addr-copy').addEventListener('click', async () => {
    if (input.value.trim() && await copyText(input.value.trim())) setStatus('Address copied');
  });
  row.querySelector('.addr-qr-btn').addEventListener('click', () => {
    const svg = qr.hidden ? CryptoAddresses.qrSvg(input.value) : '';
    if (qr.hidden && !svg) { setStatus('Enter the address first', false); return; }
    qr.innerHTML = svg;
    qr.hidden = !svg;
  });
  row.querySelector('.addr-del')?.addEventListener('click', () => row.remove());
}

function mountWalletAddresses(body, readOnly) {
  const box = body.querySelector('.wallet-addrs');
  if (!box) return;
  box.querySelectorAll('.addr-row').forEach(mountAddrRow);
  box.querySelector('.addr-add')?.addEventListener('click', () => {
    const tpl = document.createElement('div');
    tpl.innerHTML = addrRowHTML({}, readOnly);
    const row = tpl.firstElementChild;
    box.querySelector('.addr-list').appendChild(row);
    mountAddrRow(row);
    row.querySelector('.addr-value').focus();
  });
}

// Wallet secrets ask for the master password again; once given, for two
// minutes (this popup only: it closes, they ask again).
let _walletSecretsUntil = 0;
async function confirmWalletSecrets() {
  if (Date.now() < _walletSecretsUntil && (await VaultLock.state()) === 'unlocked') return true;
  const ok = await askMasterPassword('Wallet secrets move funds. Enter your master password to see or copy them.');
  if (ok) _walletSecretsUntil = Date.now() + 2 * 60 * 1000;
  return ok;
}

// A modal master-password check: resolves true once the password is right,
// false when cancelled.
function askMasterPassword(text) {
  document.getElementById('mp-prompt')?.querySelector('.mp-cancel')?.click();
  return new Promise(resolve => {
    const wrap = document.createElement('div');
    wrap.id = 'mp-prompt';
    wrap.setAttribute('role', 'dialog');
    wrap.setAttribute('aria-modal', 'true');
    wrap.innerHTML = `<form class="mp-card">
        <div class="mp-title">Confirm it's you</div>
        <div class="mp-text"></div>
        <input type="password" class="mp-password" placeholder="Master password" autocomplete="current-password">
        <div class="mp-err" aria-live="polite"></div>
        <div class="mp-actions">
          <button type="button" class="btn-crypto-cancel mp-cancel">Cancel</button>
          <button type="submit" class="btn-crypto-ok mp-ok">Continue</button>
        </div>
      </form>`;
    wrap.querySelector('.mp-text').textContent = text;
    const pw = wrap.querySelector('.mp-password');
    const done = ok => { wrap.remove(); resolve(ok); };
    wrap.querySelector('.mp-cancel').addEventListener('click', () => done(false));
    wrap.addEventListener('keydown', e => { if (e.key === 'Escape') { e.stopPropagation(); done(false); } });
    wrap.querySelector('form').addEventListener('submit', async e => {
      e.preventDefault();
      if (!pw.value) return;
      const btn = wrap.querySelector('.mp-ok');
      btn.disabled = true;
      const key = await VaultLock.revealRecoveryKey(pw.value).catch(() => null);
      pw.value = '';
      btn.disabled = false;
      if (key) { done(true); return; }
      wrap.querySelector('.mp-err').textContent = 'Incorrect password.';
      pw.focus();
    });
    document.body.appendChild(wrap);
    pw.focus();
  });
}

// Copies a secret and clears the clipboard 30 s later while this popup is
// still open (it closes when focus leaves it, so nothing was copied from
// another app meanwhile; once it's closed the browser gives no way to clear).
// Every copy made here goes through clipboardWrite, so a later one (an
// address, a code) cancels the pending clear instead of being wiped.
let _clipSeq = 0;
// Counts only a copy that happened: a failed one leaves the secret there,
// so its clear must still run.
async function clipboardWrite(text) {
  await navigator.clipboard.writeText(text);
  _clipSeq++;
}

async function copySecret(value, label) {
  if (!(await copyText(value))) return;
  const mine = _clipSeq;
  setStatus(`${label} copied — cleared in 30 s`);
  setTimeout(() => {
    if (mine !== _clipSeq) return;
    navigator.clipboard.writeText('').catch(() => {}); // straight: not a copy of ours
  }, 30000);
}

// ── Adding a file to the vault ──
// A file picked from "+ Add → From a file…" or dropped on the vault becomes
// the item FileKinds recognizes (SSH key, Apple .p8, …), opened unsaved with
// a note saying what it was taken for and its alternatives ("Save as a plain
// file", "Split into fields"). `_detected` is a draft-only flag.
async function addFromFile(file) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const found = await FileKinds.fromFile(file.name, file.type, bytes);
  if (found.error) {
    setStatus(found.error === 'too-large' ? fileTooLarge(file.name, file.size) : `${file.name} is empty`, false);
    return;
  }
  const e = entryOf(found.item);
  e._detected = { label: found.label, note: found.note || '', alternatives: found.alternatives, source: Vault.fileValue(file.name, file.type, bytes) };
  openNewEntry(e);
}

function detectedHTML(entry) {
  const d = entry._detected;
  if (!d) return '';
  return `<div class="file-detected">
    <span class="file-detected-text">${d.label === 'File' ? 'Added as a secure file.' : `Recognized: <b>${esc(d.label)}</b>.`}${d.note ? ` ${esc(d.note)}` : ''}</span>
    ${d.alternatives.map(a => `<button type="button" class="coll-link file-alt" data-alt="${esc(a.id)}">${esc(a.label)}</button>`).join('')}
  </div>`;
}

function mountDetected(body, idx) {
  body.querySelectorAll('.file-alt').forEach(btn => btn.addEventListener('click', () => {
    const d = draft[idx]._detected;
    const f = Vault.fileOf(d.source);
    const next = entryOf(FileKinds.alternative(btn.dataset.alt, f.name, f.mime, f.bytes));
    next.category = draft[idx].category;
    next.moreTags = draft[idx].moreTags;
    next._detected = { label: btn.dataset.alt === 'env-fields' ? 'Variables as fields' : 'File', note: '', alternatives: [], source: d.source };
    draft[idx] = next;
    rebuildAccountsDOM();
    renderVaultFilters();
    applyVaultSearch();
    renderAccDetail();
  }));
}

// ── SSH keys in the editor ──
// The private key is a file; its public key and fingerprint are read from it
// (SshKeys.parse) when it's added, or come with a key generated here.
const SSH_ADD_KEY_PAGES = [
  ['GitHub', 'https://github.com/settings/ssh/new'],
  ['GitLab', 'https://gitlab.com/-/user_settings/ssh_keys'],
  ['Bitbucket', 'https://bitbucket.org/account/settings/ssh-keys/'],
];

function sshAddKeyLinksHTML() {
  return `<div class="ssh-add-links">Add the public key to ${SSH_ADD_KEY_PAGES.map(([name, url]) =>
    `<a href="${esc(url)}" class="ssh-add-link" target="_blank" rel="noopener">${name} ↗</a>`).join(' · ')}</div>`;
}

function sshGenerateHTML() {
  return `<div class="acc-field ssh-gen">
    <label>Or generate a new key</label>
    <div class="field-row">
      <select class="ssh-gen-type" aria-label="Key type"><option value="ed25519">Ed25519</option><option value="rsa">RSA 4096</option></select>
      <input class="ssh-gen-comment" type="text" placeholder="Comment, e.g. you@laptop" autocomplete="off" aria-label="Key comment">
      <button type="button" class="file-btn ssh-gen-go">Generate</button>
    </div>
    <div class="ssh-gen-hint">Made here and saved encrypted in your vault (no passphrase: add one later with <code>ssh-keygen -p</code> if you need it).</div>
  </div>`;
}

function mountSsh(body, idx) {
  body.querySelectorAll('.ssh-add-link').forEach(a => a.addEventListener('click', e => {
    e.preventDefault();
    chrome.tabs.create({ url: a.href });
  }));
  body.querySelector('.ssh-gen-go')?.addEventListener('click', async e => {
    const btn = e.currentTarget;
    const kind = body.querySelector('.ssh-gen-type').value;
    const comment = body.querySelector('.ssh-gen-comment').value.trim();
    btn.disabled = true;
    btn.textContent = 'Generating…';
    let key;
    try { key = await SshKeys.generate(kind, comment); } catch {
      btn.disabled = false;
      btn.textContent = 'Generate';
      setStatus('This browser can\'t generate that kind of key — try RSA 4096', false);
      return;
    }
    if (openAccIdx !== idx) return; // the user moved on meanwhile
    // The item's other files and the new key stay under the files limit too.
    const keyBytes = new TextEncoder().encode(key.privateKey);
    const others = [...body.querySelectorAll('.file-field input[type="hidden"]')]
      .reduce((n, i) => n + (Vault.fileOf(i.value)?.size || 0), 0);
    if (others + keyBytes.length > Vault.FILE_BYTES_LIMIT) {
      btn.disabled = false;
      btn.textContent = 'Generate';
      setStatus(fileTooLarge(key.fileName, keyBytes.length), false);
      return;
    }
    syncOpenAccToDraft();
    const item = draft[idx].item;
    Vault.getField(item, 'privateKey').value = Vault.fileValue(key.fileName, 'text/plain', keyBytes);
    Vault.getField(item, 'publicKey').value = key.publicKey;
    Vault.getField(item, 'fingerprint').value = key.fingerprint;
    if (!draft[idx].name) draft[idx].name = comment || `${key.label} key`;
    rebuildAccountsDOM();
    renderVaultFilters();
    applyVaultSearch();
    renderAccDetail();
    setStatus(`${key.label} key generated — copy its public key, then Save`);
  });
}

// A private key picked or dropped: its public key and fingerprint follow it.
async function sshKeyChanged(idx, value) {
  const f = Vault.fileOf(value);
  const parsed = f ? await SshKeys.parse(Vault.fileText(f) || '') : null;
  if (openAccIdx !== idx) return;
  syncOpenAccToDraft();
  const e = draft[idx];
  Vault.getField(e.item, 'publicKey').value = parsed?.publicKey || '';
  Vault.getField(e.item, 'fingerprint').value = parsed?.fingerprint || '';
  if (!e.name && parsed?.comment) e.name = parsed.comment;
  rebuildAccountsDOM();
  renderVaultFilters();
  applyVaultSearch();
  renderAccDetail();
  if (f && !parsed) setStatus(`${f.name} doesn't look like an SSH private key — kept as a file`, false);
  else if (parsed?.encrypted && !parsed.publicKey) setStatus('That key is protected by a passphrase in a format OTPilot can\'t read: paste its public key', false);
}

// ── Deleting an item ──
// Asks, then deletes `entry` (a personal login or item) right away: no Save
// needed. Other unsaved edits in the editor stay as they are (still unsaved).
// A new item never saved just leaves the editor.
async function deleteEntryNow(entry, name) {
  const saved = !!entry._id && _draftBase.some(b => b._id === entry._id);
  const ok = await askConfirm({
    title: `Delete "${name}"?`,
    text: saved ? 'It\'s deleted from your vault now, on every device it syncs to. This can\'t be undone.' : 'It was never saved: it just goes away.',
    confirm: 'Delete',
  });
  if (!ok) return;
  // A sync may have moved the login to another id meanwhile (_idRemaps).
  const id = saved ? remapId(entry)._id : null;
  if (saved) {
    try {
      await navigator.locks.request('otpilot-item-limit', () => removeSavedEntry(entry, id));
    } catch {
      setStatus(`Could not delete "${name}" — try again`, false);
      return;
    }
  }
  // The draft and its base lose it (so it isn't "edited" or brought back by
  // the merge); everything else in the editor is kept — including what was
  // typed into another item while the deletion ran, which stays open.
  syncOpenAccToDraft();
  const open = draft[openAccIdx];
  const gone = e => e === entry || (saved && (e._id === entry._id || remapId(e)._id === id));
  draft = draft.filter(e => !gone(e));
  if (saved) _draftBase = _draftBase.filter(b => !gone(b));
  openAccIdx = open && !gone(open) ? draft.indexOf(open) : -1;
  rebuildAccountsDOM();
  renderVaultFilters();
  applyVaultSearch();
  renderAccDetail();
  if (saved) {
    renderAccountBar();
    setStatus(`Deleted "${name}"`);
  }
}

// Deletes one saved personal item from the vault by id (under the item lock,
// like Save): only that record — nothing else is rewritten from this
// popup's copy, which a page or a sync may have left behind. Then the lists
// are read again, a login gets its v1 tombstone, and sync + AI agents'
// copies follow. Already gone (deleted elsewhere) counts as deleted.
async function removeSavedEntry(entry, id) {
  if ((await VaultLock.state()) !== 'unlocked') throw new Error('locked');
  const key = await VaultKeys.getKey();
  if (!key) throw new Error('locked');
  const removed = await VaultAccounts.removeItem(id, key);
  accounts = await VaultAccounts.load(key);
  _loadedIds = new Set(accounts.map(a => a._id));
  otherItems = await VaultAccounts.loadOthers(key);
  const title = removed?.title ?? entry.name;
  if (isLoginEntry(entry) && title && !accounts.some(a => a.name === title)) {
    tombstones = { ...tombstones, [title]: new Date().toISOString() };
    await saveTombstones();
  }
  activeIndex = Math.min(activeIndex, Math.max(accounts.length - 1, 0));
  await chrome.storage.local.set({ activeIndex });
  await stampLocalChange();
  silentPullSync();
  refreshAgentCopies();
}

// ── Collections in the editor ──
// A shared item: where Save writes it ("Save to <collection>", edit/manage).
// An own item's sharing is its "Sharing" section (shareView.js).
function collectionControlsHTML(entry) {
  if (!isSharedEntry(entry)) return '';
  // Saved with the footer's Save (syncVaultFooter): just say where.
  if (entry.share) {
    return entry.role === 'view'
      ? `<div class="coll-meta">Shared with you by ${esc(entry.collectionName)} — view only.</div>`
      : `<div class="coll-meta">Shared with you by ${esc(entry.collectionName)} — Save updates it for everyone it's shared with.</div>`;
  }
  return entry.role === 'view'
    ? `<div class="coll-meta">View only — ask a manager of "${esc(entry.collectionName)}" for edit access.</div>`
    : `<div class="coll-meta">In the collection "${esc(entry.collectionName)}" — Save updates it there.</div>`;
}

// Replaces the rows of the given ids (in the draft and its base) with fresh
// entries, keeping every other unsaved edit in the editor.
function patchEntries(ids, fresh) {
  const drop = new Set(ids);
  const keep = list => list.filter(e => !drop.has(e._id));
  draft = [...keep(draft), ...fresh];
  _draftBase = [...keep(_draftBase), ...fresh.map(e => structuredClone(e))];
  openAccIdx = -1;
  rebuildAccountsDOM();
  renderVaultFilters();
  applyVaultSearch();
  renderAccDetail();
}

async function saveSharedEntry(entry) {
  syncOpenAccToDraft();
  if (entry.share) { await saveShareCopy(entry); return; }
  const c = collections.find(x => x.id === entry.cid);
  if (!c?.key) { setStatus('This collection is not available on this device', false); return; }
  if (!entry.name) { setStatus('It needs a name', false); return; }
  let res;
  try { res = await VaultCollections.save(c, itemOfEntry(entry), entry._baseRev); } catch { setStatus('Could not save — check your connection', false); return; }
  if (res.conflict) setStatus('Someone changed this meanwhile — showing their version', false);
  else setStatus(`Saved to ${c.name}`);
  sharedItems = await sharedItemsFromLocal();
  const fresh = sharedItems.filter(s => s.item.id === entry._id).map(sharedEntryOf);
  patchEntries([entry._id], fresh);
  if (!res.conflict) sharedEntrySaved(entry._id);
}

// A shared login written: AI agents' copies follow it, and the agents
// holding it through another device's approval are named, as for a personal save.
function sharedEntrySaved(id) {
  refreshAgentCopies();
  void noteOutdatedAgentCopies([id]);
}

// An editor's save of an item shared with them: written to the share, which
// its owner's extension brings back into their item.
async function saveShareCopy(entry) {
  if (!entry.name) { setStatus('It needs a name', false); return; }
  let res;
  try { res = await VaultShares.saveCopy({ ...entry.share, revision: entry._baseRev }, itemOfEntry(entry)); }
  catch { setStatus('Could not save — check your connection', false); return; }
  if (res.conflict) setStatus('Someone changed this meanwhile — showing their version', false);
  else setStatus(`Saved — ${entry.collectionName} sees it too`);
  sharedItems = [...sharedItems.filter(s => !s.share), ...await sharedWithMe(true)];
  patchEntries([entry._id], sharedItems.filter(s => s.item.id === entry._id).map(sharedEntryOf));
  if (!res.conflict) sharedEntrySaved(entry._id);
}

async function deleteSharedEntry(entry) {
  if (entry.share) return; // an item shared with me: its owner removes it
  const c = collections.find(x => x.id === entry.cid);
  if (!c?.key) return;
  let res;
  try { res = await VaultCollections.deleteItem(c, entry._id, entry._baseRev); } catch { setStatus('Could not delete — check your connection', false); return; }
  if (res.conflict) setStatus('Someone changed this meanwhile — not deleted', false);
  sharedItems = await sharedItemsFromLocal();
  patchEntries([entry._id], sharedItems.filter(s => s.item.id === entry._id).map(sharedEntryOf));
}

async function sharedItemsFromLocal() {
  const out = [];
  for (const c of collections) {
    if (!c.key) continue;
    for (const { item, revision } of await VaultCollections.snapshot(c)) out.push({ collection: c, item, revision });
  }
  return [...out, ...await sharedWithMe(false)];
}



// An otpauth://totp/ link (what a 2FA QR code holds): { secret, issuer,
// account }, { unsupported: true } for settings OTPilot can't generate,
// { invalid: true } for a malformed one, or null when it isn't one.
function parseOtpauth(text) {
  const v = String(text || '').trim();
  if (!/^otpauth:\/\//i.test(v)) return null;
  let url;
  try { url = new URL(v); } catch { return null; }
  const p = url.searchParams;
  const secret = (p.get('secret') || '').replace(/\s/g, '').toUpperCase();
  if (!secret) return null;
  if (url.host.toLowerCase() !== 'totp' || (p.get('digits') ?? '6') !== '6' || (p.get('period') ?? '30') !== '30'
    || (p.get('algorithm') ?? 'SHA1').toUpperCase() !== 'SHA1') return { unsupported: true };
  let label;
  try { label = decodeURIComponent(url.pathname.replace(/^\/+/, '')); } catch { return { invalid: true }; }
  const [labelIssuer, account] = label.includes(':') ? label.split(/:(.*)/s) : ['', label];
  // Links carry base32; one that also looks like hex would be read as hex
  // (totp.js decodeSecret), so it's stored as the hex of its bytes.
  return { secret: Importers.storableSecret(secret.replace(/=+$/, '')), issuer: (p.get('issuer') || labelIssuer || '').trim(), account: (account || '').trim() };
}

function esc(s = '') {
  return s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
}

// Small "shared with team" indicator — used on list rows and both detail
// headers. `code` is a getMyCodes() row (has a live recipient count) or null.
function sharedBadgeHTML(code) {
  if (!code) return '';
  const people = code.recipients ?? 0, colls = (code.collection_ids || []).length;
  const n = people + colls;
  const title = [people && `${people} teammate${people === 1 ? '' : 's'}`, colls && `${colls} collection${colls === 1 ? '' : 's'}`].filter(Boolean).join(' and ') || 'nobody';
  return `<span class="shared-badge" title="Shared with ${title}">
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>${n}
  </span>`;
}

// "+ Add" opens the type picker: the item types, and the planned ones as
// "Soon". A Login starts the login editor; the others an item editor.
function addToDraft(type) {
  // The file chooser opens now, within the click that picked it.
  if (type === 'from-file') { chooseFile(addFromFile, { multiple: true }); return; }
  syncOpenAccToDraft();
  // Adding while a category filter is active pre-assigns that category, so the
  // new row matches the active filter and stays visible (instead of being
  // hidden by applyVaultSearch the moment it's created). Same for the type.
  if (type === 'login' || type === '2fa') {
    draft.push({
      name: '', email: '', secret: '', urls: '', autofill: true, category: filterTag(), moreTags: [],
      ...(type === '2fa' ? { _compact: true } : {}),
    });
  } else {
    draft.push(entryOf(Vault.newItem(type, { tags: filterTag() ? [filterTag()] : [] })));
  }
  showNewEntry();
  document.querySelector(type === '2fa' ? '#acc-detail .acc-secret' : '#acc-detail .acc-name, #acc-detail .item-title')?.focus();
}

// Adds an item entry made elsewhere (from a file) and opens it, unsaved.
function openNewEntry(entry) {
  syncOpenAccToDraft();
  if (filterTag()) entry.category = filterTag();
  draft.push(entry);
  showNewEntry();
}

function showNewEntry() {
  // A new item has no 2FA code yet, and may be of a type the filters hide.
  if (filters.twofa || filters.types.length || filters.tags.length > 1) clearFilters();
  openAccIdx = draft.length - 1;
  rebuildAccountsDOM();
  renderVaultFilters();
  applyVaultSearch();
  renderAccDetail();
  document.getElementById('accounts-list').lastElementChild?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

function closeAddMenu() {
  document.getElementById('add-type-menu').style.display = 'none';
  document.getElementById('quick-add-menu').style.display = 'none';
}

// The type picker: "2FA code" first (a login opened in its compact,
// 2FA-first form), then every item type, then the upcoming ones. `pick`
// receives the chosen type.
function fillAddMenu(menu, pick) {
  menu.innerHTML = '';
  const add = (type, label) => {
    const b = document.createElement('button');
    b.className = 'add-type';
    b.dataset.addType = type;
    b.textContent = label;
    b.addEventListener('click', () => { closeAddMenu(); pick(type); });
    menu.appendChild(b);
  };
  add('2fa', '2FA code');
  for (const [type, t] of Object.entries(Vault.TYPES)) add(type, t.label);
  add('from-file', 'From a file…');
  menu.lastElementChild.classList.add('add-from-file');
  // The planned types, as small chips under "Soon" (the menu has to fit the popup).
  const soon = document.createElement('div');
  soon.className = 'add-soon';
  soon.innerHTML = '<span class="add-soon-label">Soon</span>';
  for (const t of Vault.UPCOMING_TYPES) {
    const b = document.createElement('button');
    b.className = 'add-type soon';
    b.disabled = true;
    b.textContent = t.label;
    soon.appendChild(b);
  }
  menu.appendChild(soon);
}

function toggleAddMenu(id, pick) {
  const menu = document.getElementById(id);
  const open = menu.style.display !== 'none';
  closeAddMenu();
  if (open) return;
  fillAddMenu(menu, pick);
  menu.style.display = '';
}

document.getElementById('btn-add').addEventListener('click', e => {
  e.stopPropagation();
  toggleAddMenu('add-type-menu', addToDraft);
});
document.addEventListener('click', e => {
  if (!e.target.closest?.('#add-type-menu, #quick-add-menu')) closeAddMenu();
});

document.getElementById('acc-search').addEventListener('input', () => {
  syncOpenAccToDraft(); // a new row's title isn't in the draft until read back
  applyVaultSearch();
});

// Files dropped on the vault become new items (a file field takes a file
// dropped on it itself). Anywhere else, dropping does nothing — never
// navigates the popup to the file.
{
  const panel = document.getElementById('settings-panel');
  panel.addEventListener('dragover', e => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    panel.classList.add('drop-hot');
  });
  panel.addEventListener('dragleave', e => { if (!panel.contains(e.relatedTarget)) panel.classList.remove('drop-hot'); });
  panel.addEventListener('drop', e => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    panel.classList.remove('drop-hot');
    for (const f of e.dataTransfer.files) addFromFile(f);
  });
  window.addEventListener('dragover', e => { if (hasFiles(e)) e.preventDefault(); });
  window.addEventListener('drop', e => { if (hasFiles(e)) e.preventDefault(); });
}

document.getElementById('btn-cancel').addEventListener('click', () => {
  openAccIdx = -1;
  showView('home');
});

// One save at a time: a second click while one is in flight would read the
// open form into a draft the first save already merged and re-sorted.
let _savingAccounts = false;
document.getElementById('btn-save-all').addEventListener('click', async () => {
  if (_savingAccounts) return;
  const open = draft[openAccIdx];
  if (open && isSharedEntry(open)) {
    if (open.role === 'view') return;
    _savingAccounts = true;
    try { await saveSharedEntry(open); } finally { _savingAccounts = false; }
    return;
  }
  _savingAccounts = true;
  // What this click saves is captured now, before waiting for the lock: if
  // the user leaves the editor or starts over meanwhile, the queued save
  // stops instead of saving a later editing session nobody clicked Save on.
  syncOpenAccToDraft();
  const intended = { session: _editSession, draft: JSON.stringify(draft) };
  // One lock serializes user-initiated adds (this Save, the page's Save
  // login, the API key offer, imports), so each reads what the others wrote.
  try { await navigator.locks.request('otpilot-item-limit', () => saveAccounts(intended)); } finally { _savingAccounts = false; }
});

async function saveAccounts(intended) {
  if (_editSession !== intended.session || JSON.stringify(draft) !== intended.draft) {
    setStatus('The list changed while saving — save again', false);
    return;
  }

  if (draft.some(a => !a.name)) { setStatus('Every account needs a name', false); return; }
  // Shared items are saved to their collection, not by this button: never
  // drop their edits silently.
  const baseById = new Map(_draftBase.map(e => [e._id, JSON.stringify(e)]));
  const sharedDirty = draft.find(e => isSharedEntry(e) && baseById.get(e._id) !== JSON.stringify(e));
  if (sharedDirty) {
    setStatus(`"${sharedDirty.name}" is shared: open it and Save it first, or Cancel`, false);
    return;
  }

  // The open form is read again: typing in it while this save waited for the
  // lock stops the save instead of being dropped. The draft is merged only
  // after that, so the open row's index still matches it when the form is read.
  const edited = JSON.stringify(draft);
  syncOpenAccToDraft();
  if (JSON.stringify(draft) !== edited) {
    setStatus('The list changed while saving — save again', false);
    return;
  }
  // Back to Home only for what really is the first login.
  if (!ownEmpty() || sharedItems.length) _firstLoginFlow = false;
  draft = mergeDraftWithCurrent();

  // Non-login items are written as items; the rest of this works on logins.
  const others = planOtherItems(draft);
  // What this save changed: AI agents holding one through another device
  // are told about below (noteOutdatedAgentCopies).
  const savedIds = others.put.map(i => i.id);
  if (others.put.length || others.remove.length) {
    const key = await VaultKeys.getKey();
    if (!key) { setStatus('OTPilot is locked', false); return; }
    if (others.put.length) await VaultStore.save(others.put, key);
    if (others.remove.length) await VaultStore.remove(others.remove);
    otherItems = await VaultAccounts.loadOthers(key);
  }
  draft = draft.filter(isLoginEntry);

  // Diff old accounts vs draft: stamp _updatedAt on new/changed, tombstone deleted
  const now      = new Date().toISOString();
  const oldMap   = new Map(accounts.map(a => [a.name, a]));
  const draftSet = new Set(draft.map(a => a.name));

  for (const acc of draft) {
    const old = oldMap.get(acc.name);
    const changed = !old ||
      old.secret !== acc.secret || old.urls !== acc.urls ||
      old.email !== acc.email || old.autofill !== acc.autofill || (old.autoLogin !== false) !== (acc.autoLogin !== false) ||
      (old.password || '') !== (acc.password || '') ||
      (old.category || '') !== (acc.category || '') ||
      JSON.stringify(old.moreTags || []) !== JSON.stringify(acc.moreTags || []) ||
      (old.notes || '') !== (acc.notes || '') ||
      JSON.stringify(old.customFields || []) !== JSON.stringify(acc.customFields || []) ||
      JSON.stringify(old.links || []) !== JSON.stringify(acc.links || []) ||
      (acc.extraPasswordHistory || []).length > 0; // a merge set passwords aside
    acc._updatedAt = changed ? now : (old._updatedAt ?? now);
    if (changed && acc._id) savedIds.push(acc._id);
  }

  const newTombs = { ...tombstones };
  for (const acc of accounts) {
    if (!draftSet.has(acc.name)) newTombs[acc.name] = now;
  }
  tombstones = newTombs;
  await saveTombstones();

  draft.sort((a, b) => (a.name || '').localeCompare(b.name || ''));
  accounts = draft;
  const saved = draft;
  activeIndex = Math.min(activeIndex, Math.max(accounts.length - 1, 0));
  await saveState();
  await stampLocalChange();
  silentPullSync(); // start push before navigating so fetch is in-flight while popup is open
  refreshAgentCopies(); // AI agents' copies of what changed (agents.js)

  renderAccountBar();
  activeTabIconHint().then(requestIcons); // pick up icons for any newly-added domains
  startTimer();
  if (_firstLoginFlow && saved.length) {
    showFirstLogin(saved[0]._id, 'Saved. Your first login is ready.');
    void noteOutdatedAgentCopies(savedIds);
    return;
  }
  // Land on Accounts with nothing selected — reopening the just-saved
  // account read as "did this even do anything?" (same form, same fields).
  // The empty-state message confirms the save instead. Search stays as the
  // user left it rather than resetting, so saving mid-search doesn't lose it.
  _justSavedMessage = true;
  showView('accounts', { openAccountIdx: -1, preserveSearch: true });
  setStatus('Saved');
  void noteOutdatedAgentCopies(savedIds);
}

// ── View switching ────────────────────────────────────────────────────────────

// Redraws whatever shows the account list: Home always, and the Accounts view
// if it's open (keeping its search). Used after the list changes underneath
// the UI (first load, a sync).
// Never rebuilds an editor with unsaved changes or an open form: a sync
// finishing mid-edit would otherwise discard what the user typed. Saving
// merges the edits with whatever changed meanwhile (mergeDraftWithCurrent).
let _draftBase = [];
function accountsEditorBusy() {
  if (document.getElementById('settings-panel').style.display === 'none') return false;
  syncOpenAccToDraft();
  return openAccIdx >= 0 || JSON.stringify(draft) !== JSON.stringify(_draftBase);
}

function refreshAccountsUI() {
  renderAccountBar();
  renderHomeBanner();
  if (document.getElementById('settings-panel').style.display === 'none') return;
  if (accountsEditorBusy()) {
    setStatus('Synced — other changes appear after you save or cancel');
    return;
  }
  renderAccountsList(-1, { preserveSearch: true });
}

// Three-way merge for Save, against the list the editor started from
// (_draftBase): accounts the user didn't touch take their current version
// (a sync may have changed or deleted them), edited and new ones are the
// user's, and accounts that arrived meanwhile are kept.
// Item ids a sync replaced while the popup was open (a login migrated on two
// devices kept under the server's id): the editor's copies follow them.
const _idRemaps = {};
// Links to them (related items) follow too.
function remapId(a) {
  let out = a._id && _idRemaps[a._id] ? { ...a, _id: _idRemaps[a._id] } : a;
  const links = linksOf(out);
  if (links.some(id => _idRemaps[id])) {
    const next = [...new Set(links.map(id => _idRemaps[id] || id))];
    out = out._kind ? { ...out, item: { ...out.item, links: next } } : { ...out, links: next };
  }
  return out;
}

function mergeDraftWithCurrent() {
  const base = new Map(_draftBase.filter(a => a._id).map(remapId).map(a => [a._id, JSON.stringify(a)]));
  const currentList = [...accounts, ...otherItems.map(entryOf), ...sharedItems.map(sharedEntryOf)];
  const current = new Map(currentList.filter(a => a._id).map(a => [a._id, a]));
  const merged = [];
  for (const d0 of draft) {
    const d = remapId(d0);
    const untouched = d._id && base.get(d._id) === JSON.stringify(d);
    if (!untouched) merged.push(d);
    else if (current.has(d._id)) merged.push({ ...current.get(d._id) });
    // untouched here and gone from the vault: deleted elsewhere, stays deleted
  }
  for (const a of currentList) {
    if (a._id && !base.has(a._id)) merged.push({ ...a }); // arrived while editing
  }
  return merged;
}

// The non-login item writes for a merged draft: changed or new items (`put`)
// and the ids the user deleted (`remove`: in the vault, gone from the draft).
function planOtherItems(merged) {
  const current = new Map(otherItems.map(i => [i.id, i]));
  const same = (a, b) => JSON.stringify({ ...a, updatedAt: null }) === JSON.stringify({ ...b, updatedAt: null });
  const now = new Date().toISOString();
  const put = [];
  const kept = new Set();
  for (const entry of merged.filter(isItemEntry)) {
    kept.add(entry._id);
    const item = itemOfEntry(entry);
    const cur = current.get(entry._id);
    // Shares are managed by VaultShares on the stored item, never by the
    // editor (whose copy may predate a share made meanwhile).
    if (cur?.shares) item.shares = cur.shares; else delete item.shares;
    if (!cur || !same(item, cur)) put.push({ ...item, updatedAt: now });
  }
  return { put, remove: [...current.keys()].filter(id => !kept.has(id)) };
}

let _loginSettingsReturn = false;
const returnFromLoginSettings = () => showView('accounts', { resumeLogin: _loginSettingsReturn });

// A view switch that hid the focused control moves the focus into the new view.
function keepFocus(view, had) {
  if (!had || had === document.body || had.checkVisibility({ visibilityProperty: true })) return;
  const now = document.activeElement; // the caller may have moved it itself
  if (now && now !== had && now !== document.body && now.checkVisibility({ visibilityProperty: true })) return;
  const ids = view === 'home' ? ['he-title', 'home-search', 'home-view']
    : [{ accounts: 'settings-panel', settings: 'config-panel' }[view] || `${view}-panel`];
  for (const id of ids) {
    const el = document.getElementById(id);
    if (!el || !el.checkVisibility({ visibilityProperty: true })) continue;
    if (!el.matches('input, button')) el.tabIndex = -1;
    el.focus({ preventScroll: true });
    return;
  }
}

function showView(view, opts = {}) {
  if (view !== 'sync') { forgetRecoveryCopy(); forgetTransferView(); }
  const had = document.activeElement;
  queueMicrotask(() => keepFocus(view, had));
  _loginSettingsReturn = view === 'settings' && (opts.fromLogin === true || _loginSettingsReturn);
  if (typeof closeAgentsOverlays === 'function') closeAgentsOverlays(); // a sheet of the view being left
  if (view !== 'settings') { clearRevealedKey(); hideCsvExport(); }
  if (view !== 'settings' && view !== 'accounts') _firstLoginFlow = false;
  if (view === 'home' && _vaultLoaded && ownEmpty()) decideHomeEmpty();
  document.getElementById('home-view').style.display      = view === 'home'     ? '' : 'none';
  document.getElementById('settings-panel').style.display = view === 'accounts' ? '' : 'none';
  document.getElementById('config-panel').style.display   = view === 'settings' ? '' : 'none';
  document.getElementById('sync-panel').style.display     = view === 'sync'     ? '' : 'none';
  document.getElementById('team-panel').style.display     = view === 'team'     ? '' : 'none';
  document.getElementById('generate-panel').style.display = view === 'generate' ? '' : 'none';
  document.getElementById('agents-panel').style.display   = view === 'agents'   ? '' : 'none';
  document.getElementById('nav-agents').classList.toggle('active',   view === 'agents');
  document.getElementById('nav-generate').classList.toggle('active', view === 'generate');
  document.getElementById('nav-home').classList.toggle('active',     view === 'home');
  document.getElementById('nav-settings').classList.toggle('active', view === 'accounts');
  document.getElementById('nav-config').classList.toggle('active',   view === 'settings');
  document.getElementById('nav-sync').classList.toggle('active',     view === 'sync');
  document.getElementById('nav-team').classList.toggle('active',     view === 'team');
  if (view === 'accounts') {
    if (opts.resumeLogin) {
      const advanced = document.querySelector('#acc-detail .acc-advanced');
      if (advanced) {
        updateLoginAutoStatus(advanced);
        advanced.querySelector('.acc-auto-link').focus();
      }
    } else {
      renderAccountsList(opts.openAccountIdx ?? -1, { preserveSearch: opts.preserveSearch, openItemId: opts.openItemId });
      // From Home's Sharing section: straight to the item's Share panel.
      if (opts.openShare && draft[openAccIdx]?._id === opts.openItemId) openShareSheet(draft[openAccIdx]);
    }
  }
  if (view === 'sync') renderSyncPanel();
  if (view === 'team') renderTeamPanel();
  if (view === 'agents') renderAgentsPanel();
  if (view === 'generate') renderGenerator();
  if (view === 'settings') {
    renderAutoPrefs();
    document.getElementById('back-to-login').hidden = !_loginSettingsReturn;
    document.getElementById('back-settings-autofill').hidden = !_loginSettingsReturn;
    showSettingsSubview(opts.fromLogin ? 'settings-autofill-view' : 'settings-list');
  }
}

// Settings → Auto-fill & sign-in: what OTPilot does on its own, in one place
// (content.js autoPrefs, background.js autoSignIn). Each login can still
// opt out (Advanced settings: Auto-fill, Submit after filling).
const AUTO_PREFS = [
  // [toggle id, storage key, default, summary word]
  ['toggle-auto-signin', 'autoSignInOnLoad', false, 'sign-in on load'],
  ['toggle-code-autofill', 'autoFillCodes', true, '2FA codes'],
  ['toggle-email-autofill', 'emailAutoFill', true, 'email codes'],
  ['toggle-auto-submit', 'autoSubmit', true, 'submit'],
];
async function renderAutoPrefs() {
  const d = await chrome.storage.local.get(AUTO_PREFS.map(p => p[1]));
  const on = AUTO_PREFS.filter(([id, key, def]) => {
    const value = d[key] ?? def;
    document.getElementById(id).checked = value;
    return value;
  }).map(p => p[3]);
  const sub = on.join(', ');
  document.getElementById('row-settings-autofill-sub').textContent = sub ? sub[0].toUpperCase() + sub.slice(1) : 'Off';
}
for (const [id, key] of AUTO_PREFS) {
  document.getElementById(id).addEventListener('change', async e => {
    await chrome.storage.local.set({ [key]: e.target.checked });
    renderAutoPrefs();
  });
}

// ── Settings drill-down navigation ──────────────────────────────────────────

function showSettingsSubview(id) {
  // The menu (#settings-list) stays visible alongside the content now — there's
  // no more "back". 'settings-list' as an id just means "no specific item was
  // requested", so it falls back to the first one instead of showing nothing.
  if (id === 'settings-list') id = 'settings-theme-view';
  if (id !== 'settings-password-view') clearRevealedKey();
  if (id !== 'settings-backup-view') hideCsvExport();
  const views = ['settings-theme-view', 'settings-backup-view', 'settings-google-import-view', 'settings-csv-import-view', 'settings-autofill-view', 'settings-password-view'];
  views.forEach(v => { document.getElementById(v).style.display = v === id ? '' : 'none'; });
  document.querySelectorAll('#settings-list .settings-row').forEach(row => {
    row.classList.toggle('sel', row.dataset.view === id);
  });
  // Each menu item is a static subview except Appearance, whose theme list is
  // populated on demand (from storage) whenever it becomes the visible one —
  // needed both on an explicit click and when Settings opens straight onto it.
  if (id === 'settings-theme-view') {
    chrome.storage.local.get('theme', d => renderThemePicker(d.theme || DEFAULT_THEME));
  }
  // import-picker lives outside the subviews above (shared by Backup and Google
  // Auth import) — close it on any navigation so a pending review can't linger
  // and later be confirmed from an unrelated settings screen.
  hideImportPicker();
}

document.getElementById('row-settings-backup').addEventListener('click', () => showSettingsSubview('settings-backup-view'));
document.getElementById('back-settings-backup').addEventListener('click', () => showSettingsSubview('settings-list'));
document.getElementById('back-settings-google-import').addEventListener('click', () => showSettingsSubview('settings-list'));
document.getElementById('row-settings-autofill').addEventListener('click', () => showSettingsSubview('settings-autofill-view'));
document.getElementById('back-settings-autofill').addEventListener('click', () => {
  if (_loginSettingsReturn) returnFromLoginSettings();
  else showSettingsSubview('settings-list');
});
document.getElementById('back-to-login').addEventListener('click', returnFromLoginSettings);

document.getElementById('row-settings-password').addEventListener('click', async () => {
  ['change-pw-current', 'change-pw-new', 'change-pw-confirm', 'reveal-key-password'].forEach(id => document.getElementById(id).value = '');
  clearRevealedKey();
  document.getElementById('reveal-key-err').textContent = '';
  document.getElementById('change-pw-err').textContent = '';
  document.getElementById('autolock-select').value = String(await VaultLock.getAutoLock());
  showSettingsSubview('settings-password-view');
});
// The revealed recovery key is dropped from the page as soon as it's no
// longer on screen (leaving the view, locking); a reveal still pending then
// is ignored (the token no longer matches).
let _revealToken = 0;
function clearRevealedKey() {
  _revealToken++;
  const out = document.getElementById('reveal-key-value');
  out.textContent = '';
  out.style.display = 'none';
  document.getElementById('reveal-key-check').style.display = 'none';
}

document.getElementById('reveal-key-btn').addEventListener('click', async () => {
  const pwEl = document.getElementById('reveal-key-password');
  const out = document.getElementById('reveal-key-value');
  const err = document.getElementById('reveal-key-err');
  err.textContent = '';
  clearRevealedKey();
  const token = _revealToken;
  const key = pwEl.value ? await VaultLock.revealRecoveryKey(pwEl.value) : null;
  pwEl.value = '';
  if (token !== _revealToken) return;
  if (!key) { err.textContent = 'Incorrect password.'; return; }
  out.textContent = key;
  out.style.display = '';
  document.getElementById('reveal-key-check').style.display = '';
});
document.getElementById('reveal-key-check').addEventListener('click', () => {
  clearRevealedKey();
  openRecoveryKit();
});
document.getElementById('autolock-select').addEventListener('change', async e => {
  await VaultLock.setAutoLock(Number(e.target.value));
  setStatus('Auto-lock updated');
});
document.getElementById('back-settings-password').addEventListener('click', () => {
  clearRevealedKey();
  showSettingsSubview('settings-list');
});

document.getElementById('change-pw-submit').addEventListener('click', async () => {
  const current = document.getElementById('change-pw-current').value;
  const next    = document.getElementById('change-pw-new').value;
  const confirm = document.getElementById('change-pw-confirm').value;
  const err     = document.getElementById('change-pw-err');
  const btn     = document.getElementById('change-pw-submit');

  err.textContent = '';
  if (!current || !next) { err.textContent = 'Fill in both password fields.'; return; }
  if (next !== confirm)  { err.textContent = 'New passwords do not match.'; return; }

  setLockButtonState(btn, true);
  try {
    const ok = await VaultLock.changePassword(current, next);
    if (!ok) {
      err.textContent = 'Current password is incorrect.';
      setLockButtonState(btn, false);
      return;
    }
    ['change-pw-current', 'change-pw-new', 'change-pw-confirm'].forEach(id => document.getElementById(id).value = '');
    setLockButtonState(btn, false);
    await runRecovery();
    const recovery = (await RecoveryCopy.inUse()) ? await RecoveryCopy.view() : null;
    // A recovery copy that didn't follow: stay, the section below says it.
    const behind = recovery && recoveryAfterPasswordChange(recovery);
    if (behind) {
      await renderRecoverySection();
      setStatus(`Master password updated. ${behind}`, false);
      return;
    }
    showSettingsSubview('settings-list');
    setStatus('Master password updated');
  } catch {
    err.textContent = 'Failed to update password. Try again.';
  } finally {
    setLockButtonState(btn, false);
  }
});

['change-pw-current', 'change-pw-new', 'change-pw-confirm'].forEach(id => {
  document.getElementById(id).addEventListener('keydown', e => {
    if (e.key === 'Enter') document.getElementById('change-pw-submit').click();
  });
});

document.getElementById('nav-home').addEventListener('click',    () => showView('home'));
document.getElementById('nav-settings').addEventListener('click', returnFromLoginSettings);
document.getElementById('nav-config').addEventListener('click',   () => showView('settings'));
document.getElementById('nav-sync').addEventListener('click',     () => showView('sync'));
document.getElementById('nav-generate').addEventListener('click', () => showView('generate'));

// ── Generate ─────────────────────────────────────────────────────────────────
// Options persist (chrome.storage.local, not secret). Copied passwords are kept
// for this browser session only (chrome.storage.session, memory-only), so one
// generated for a signup form that got closed can still be recovered.
let _genOptions = { ...Generator.DEFAULTS };
let _genValue = '';
const GEN_HISTORY_MAX = 10;

async function renderGenerator() {
  const { generatorOptions } = await chrome.storage.local.get('generatorOptions');
  _genOptions = Generator.normalize(generatorOptions);
  regenerate();
  renderGenHistory();
}

function syncGenControls() {
  document.querySelectorAll('[data-gen-mode]').forEach(b => b.classList.toggle('active', b.dataset.genMode === _genOptions.mode));
  document.getElementById('gen-length').textContent = _genOptions.length;
  document.querySelectorAll('[data-gen-opt]').forEach(i => { i.checked = !!_genOptions[i.dataset.genOpt]; });
  document.getElementById('gen-opts').style.display = _genOptions.mode === 'pin' ? 'none' : '';
  const { bits, label } = Generator.strength(_genOptions);
  document.getElementById('gen-strength').textContent = `${label} · ${_genOptions.length} characters · ~${bits} bits`;
  document.getElementById('gen-bar').style.width = `${Math.min(100, bits)}%`;
}

function regenerate() {
  _genValue = Generator.generate(_genOptions);
  document.getElementById('gen-output').textContent = _genValue;
  syncGenControls();
}

function setGenOptions(patch) {
  _genOptions = Generator.normalize({ ..._genOptions, ...patch });
  chrome.storage.local.set({ generatorOptions: _genOptions });
  regenerate();
}

async function renderGenHistory() {
  const { generatorHistory = [] } = await chrome.storage.session.get('generatorHistory');
  const list = document.getElementById('gen-history');
  list.innerHTML = '';
  document.getElementById('gen-history-title').style.display = generatorHistory.length ? '' : 'none';
  for (const value of generatorHistory) {
    const row = document.createElement('div');
    row.className = 'gen-history-row';
    const text = document.createElement('span');
    text.textContent = value;
    const copy = document.createElement('button');
    copy.className = 'gen-step';
    copy.title = 'Copy';
    copy.textContent = '⧉';
    copy.addEventListener('click', async () => {
      if (await copyText(value)) setStatus('Copied');
    });
    row.append(text, copy);
    list.appendChild(row);
  }
}

document.querySelectorAll('[data-gen-mode]').forEach(b =>
  b.addEventListener('click', () => setGenOptions({ mode: b.dataset.genMode, length: b.dataset.genMode === 'pin' ? 6 : 16 })));
document.querySelectorAll('[data-gen-opt]').forEach(i =>
  i.addEventListener('change', () => setGenOptions({ [i.dataset.genOpt]: i.checked })));
document.getElementById('gen-minus').addEventListener('click', () => setGenOptions({ length: _genOptions.length - 1 }));
document.getElementById('gen-plus').addEventListener('click', () => setGenOptions({ length: _genOptions.length + 1 }));
document.getElementById('gen-regenerate').addEventListener('click', regenerate);
// Copies or reports why it couldn't; returns whether the clipboard got it.
async function copyText(text) {
  try {
    await clipboardWrite(text);
    return true;
  } catch {
    setStatus('Could not copy — the browser blocked the clipboard', false);
    return false;
  }
}

document.getElementById('gen-copy').addEventListener('click', async () => {
  // Capture now: Regenerate or an option change while this runs replaces _genValue.
  const value = _genValue;
  if (!(await copyText(value))) return;
  const { generatorHistory = [] } = await chrome.storage.session.get('generatorHistory');
  const next = [value, ...generatorHistory.filter(v => v !== value)].slice(0, GEN_HISTORY_MAX);
  await chrome.storage.session.set({ generatorHistory: next });
  setStatus('Password copied');
  renderGenHistory();
});
document.getElementById('nav-team').addEventListener('click',     () => showView('team'));

// The header's "+": the same type picker, from any view; the chosen type
// opens its editor in the vault.
document.getElementById('btn-quick-add').addEventListener('click', e => {
  e.stopPropagation();
  toggleAddMenu('quick-add-menu', type => {
    if (document.getElementById('home-view').style.display !== 'none' && !document.getElementById('home-empty').hidden) _firstLoginFlow = true;
    // Already in the vault: keep its unsaved edits (showView rebuilds the list).
    if (document.getElementById('settings-panel').style.display === 'none') showView('accounts');
    addToDraft(type);
  });
});

// ── Notices (header bell) ─────────────────────────────────────────────────────
// Team invitations to accept or decline, and "a teammate added you to a
// collection / shared an item with you". The background fetches them and
// keeps the toolbar badge's count; acting on one here refreshes both.

let _notices = { invites: [], notices: [] };
// Bumped on sign-in / sign-out, so an answer for the previous account is dropped.
let _noticesSession = 0;

const NOTICE_ROLES = { manage: 'Can manage', edit: 'Can edit', view: 'View only' };

function noticeAgo(iso) {
  const min = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60000));
  if (min < 1) return 'just now';
  if (min < 60) return `${min} min ago`;
  const h = Math.round(min / 60);
  return h < 24 ? `${h} h ago` : `${Math.round(h / 24)} d ago`;
}

function closeNotices() {
  document.getElementById('notices-menu').style.display = 'none';
}

// `data` from the background; asked for when not given. null (offline, API
// down) keeps what's shown.
async function renderNotices(data) {
  const session = _noticesSession;
  if (data === undefined) data = await chrome.runtime.sendMessage({ action: 'refreshNotices' }).catch(() => null);
  if (session !== _noticesSession) return;
  const invitesBefore = JSON.stringify(_notices.invites.map(i => [i.token, i.team_name, i.inviter]));
  if (data) _notices = { invites: data.invites || [], notices: data.notices || [], agents: data.agents || { pending: 0, requests: 0 } };
  const agentsWaiting = (_notices.agents?.pending || 0) + (_notices.agents?.requests || 0);
  const help = _notices.agents?.help || 0;
  updateAgentsDot(agentsWaiting + help);
  const n = _notices.invites.length + _notices.notices.length + agentsWaiting + help;
  document.getElementById('notices-wrap').hidden = !n;
  document.getElementById('notices-count').textContent = n > 99 ? '99+' : String(n);
  if (!n) closeNotices();
  else if (document.getElementById('notices-menu').style.display !== 'none') fillNotices();
  // The Team tab's intro (no team yet) shows invitations waiting on top.
  // Only when they changed (a name being typed there stays).
  if (data && JSON.stringify(_notices.invites.map(i => [i.token, i.team_name, i.inviter])) !== invitesBefore
    && document.getElementById('team-panel').style.display !== 'none' && document.querySelector('#team-detail .ti-hero')) renderTeamPanel();
}

const INVITE_ERRORS = {
  already_in_team: 'You already belong to a team. Leave it first to join this one.',
  seat_limit_reached: 'This team has no free seats. Ask its owner to add one.',
};

function fillNotices() {
  const menu = document.getElementById('notices-menu');
  menu.innerHTML = '';
  const row = (html, meta, actions) => {
    const el = document.createElement('div');
    el.className = 'notice';
    el.innerHTML = `<div><div class="notice-text">${html}</div><div class="notice-meta">${esc(meta)}</div></div><div class="notice-actions"></div>`;
    const bar = el.querySelector('.notice-actions');
    for (const [label, cls, run] of actions) {
      const b = document.createElement('button');
      b.className = `notice-btn ${cls}`;
      b.textContent = label;
      b.addEventListener('click', async e => {
        e.stopPropagation();
        el.querySelectorAll('button').forEach(x => { x.disabled = true; });
        el.querySelector('.notice-err')?.remove();
        const err = await run().catch(() => 'Could not reach OTPilot. Try again.');
        if (err) {
          el.querySelectorAll('button').forEach(x => { x.disabled = false; });
          el.insertAdjacentHTML('beforeend', `<div class="notice-err">${esc(err)}</div>`);
        }
      });
      bar.appendChild(b);
    }
    menu.appendChild(el);
  };
  const who = s => `<b>${esc(s || 'A teammate')}</b>`;

  const ag = _notices.agents || {};
  if (ag.pending) {
    row(ag.pending === 1 ? '<b>An AI agent</b> wants to connect' : `<b>${ag.pending} AI agents</b> want to connect`,
      'Check its code before approving', [['Review', 'primary', async () => { closeNotices(); _agentsSel = { kind: 'waiting' }; showView('agents'); }]]);
  }
  if (ag.requests) {
    row(ag.requests === 1 ? '<b>An AI agent</b> is asking to use an account' : `<b>AI agents</b> are asking to use ${ag.requests} accounts`,
      'Waiting for your answer', [['Review', 'primary', async () => { closeNotices(); _agentsSel = { kind: 'waiting' }; showView('agents'); }]]);
  }
  if (ag.help) {
    row(ag.help === 1 ? '<b>An AI agent</b> needs your help to sign in' : `<b>AI agents</b> need your help with ${ag.help} sign-ins`,
      'See what to do', [['Review', 'primary', async () => { closeNotices(); _agentsSel = { kind: 'requests' }; showView('agents'); }]]);
  }
  for (const inv of _notices.invites) {
    const hours = Math.max(1, Math.round((new Date(inv.expires_at).getTime() - Date.now()) / 3600000));
    row(`${who(inv.inviter)} invited you to join the team <b>${esc(inv.team_name)}</b>`,
      `Team invitation · expires in ${hours} h`, [
        ['Accept', 'primary', () => answerInvite(inv, 'accept')],
        ['Decline', '', () => answerInvite(inv, 'decline')],
      ]);
  }
  for (const n of _notices.notices) {
    const role = NOTICE_ROLES[n.role] || n.role;
    if (n.kind === 'collection_added') {
      row(`${who(n.actor)} added you to a shared collection in <b>${esc(n.team_name)}</b>`,
        `${role} · ${noticeAgo(n.created_at)}`, [
          ['Open', 'primary', () => openNotice(n, 'team')],
          ['Dismiss', 'link', () => openNotice(n, null)],
        ]);
    } else if (n.kind === 'item_shared') {
      row(`${who(n.actor)} shared an item with you`,
        `${n.team_name} · ${role} · ${noticeAgo(n.created_at)}`, [
          ['Open', 'primary', () => openNotice(n, 'accounts')],
          ['Dismiss', 'link', () => openNotice(n, null)],
        ]);
    }
  }
}

// Returns an error message, or nothing when it worked.
async function answerInvite(inv, answer) {
  const res = await CloudSync.api(`/teams/${answer}/${encodeURIComponent(inv.token)}`, { method: 'POST' });
  if (!res.ok && res.status !== 404) {
    const { error } = await res.json().catch(() => ({}));
    return INVITE_ERRORS[error] || 'Could not answer the invitation. Try again.';
  }
  closeNotices();
  await renderNotices();
  if (answer === 'accept' && res.ok) {
    // The plan is now the team's; the Team tab shows once the team loads.
    try { await CloudSync.syncUser(); } catch { /* the next open retries */ }
    await renderSharedCodes();
    refreshSharedItems();
    showView('team');
  }
}

async function openNotice(n, view) {
  const res = await CloudSync.api(`/notifications/${encodeURIComponent(n.id)}/read`, { method: 'POST' });
  if (!res.ok && res.status !== 404) return 'Could not reach OTPilot. Try again.';
  closeNotices();
  await renderNotices();
  if (view) {
    refreshSharedItems(); // the new collection or item, before it's looked for
    showView(view);
  }
}

document.getElementById('btn-notices').addEventListener('click', e => {
  e.stopPropagation();
  const menu = document.getElementById('notices-menu');
  const open = menu.style.display !== 'none';
  closeAddMenu();
  if (open) { closeNotices(); return; }
  fillNotices();
  menu.style.display = '';
});
document.addEventListener('click', e => {
  if (!e.target.closest?.('#notices-menu')) closeNotices();
});
document.addEventListener('keydown', e => {
  if (e.key === 'Escape') closeNotices();
});
// The count of sign-ins needing help arrives after the rest (background.js).
chrome.runtime.onMessage.addListener((msg, sender) => {
  if (msg?.action === 'noticesChanged' && sender.id === chrome.runtime.id && !sender.tab) void renderNotices(msg.data);
});
// Signing in shows that account's notices; signing out drops them at once.
// A token refresh rewrites the session too: only its appearing or going counts.
chrome.storage.onChanged.addListener((changes, area) => {
  const c = changes.cloudSession;
  if (area !== 'local' || !c || !!c.oldValue === !!c.newValue) return;
  _noticesSession++;
  if (c.newValue) {
    renderNotices();
  } else {
    // Session gone (sign-out or expiry): discard shared items in memory so the
    // popup can't display team items for a session that no longer exists.
    sharedItems = [];
    collections = [];
    _sharedKnown = false;
    renderNotices({ invites: [], notices: [] });
  }
});

// ── Crypto: Export / Import ───────────────────────────────────────────────────

function b64enc(buf) {
  let s = '';
  const bytes = new Uint8Array(buf);
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s);
}
function b64dec(str) {
  return Uint8Array.from(atob(str), c => c.charCodeAt(0)).buffer;
}

async function deriveKey(password, salt) {
  const raw = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveKey']
  );
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, hash: 'SHA-256', iterations: 200000 },
    raw,
    { name: 'AES-GCM', length: 256 },
    false, ['encrypt', 'decrypt']
  );
}

async function encryptData(key, plaintext) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv }, key, new TextEncoder().encode(plaintext)
  );
  return { iv: b64enc(iv), data: b64enc(data) };
}

async function decryptData(key, ivB64, dataB64) {
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: b64dec(ivB64) }, key, b64dec(dataB64)
  );
  return new TextDecoder().decode(plain);
}

// Encrypted backup, v2: the vault's items exactly as stored decrypted —
// every type, every field (passwords and their history, notes, custom
// fields, tags, URLs, 2FA), so importing it on another browser restores
// everything. v1 files (the 1.x account list) can still be imported.
async function runExport(password, exportItems) {
  if (!exportItems.length) throw new Error('Nothing to export');
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key  = await deriveKey(password, salt);
  const { iv, data } = await encryptData(key, JSON.stringify({ items: exportItems }));
  const blob = new Blob(
    [JSON.stringify({ v: 2, salt: b64enc(salt), iv, data })],
    { type: 'application/json' }
  );
  const a = document.createElement('a');
  a.download = 'otpilot-backup.json';
  a.href = URL.createObjectURL(blob);
  a.click();
  URL.revokeObjectURL(a.href);
}

// → { items } for a v2 backup, { accounts } for a v1 one (1.x).
async function decryptBackup(file, password) {
  const { v, salt, iv, data } = JSON.parse(await file.text());
  if (v !== 1 && v !== 2) throw new Error('Unknown backup format');
  const key   = await deriveKey(password, b64dec(salt));
  const plain = JSON.parse(await decryptData(key, iv, data));
  if (v === 1) {
    if (!Array.isArray(plain)) throw new Error('Invalid backup data');
    return { accounts: plain };
  }
  const items = (plain?.items || []).filter(i => i && typeof i.id === 'string' && Vault.TYPES[i.type]);
  if (!Array.isArray(plain?.items)) throw new Error('Invalid backup data');
  return { items, unknown: plain.items.length - items.length };
}

// What importing each backup item does here: `new` (no item with its id),
// `update` (that item exists, the backup's copy differs and is newer), or
// `exists` (the same, or this vault's copy is newer).
function planBackupItems(items, current) {
  const byId = new Map(current.map(i => [i.id, i]));
  const same = (a, b) => JSON.stringify({ ...a, updatedAt: null, position: null }) === JSON.stringify({ ...b, updatedAt: null, position: null });
  return items.map(item => {
    const cur = byId.get(item.id);
    if (!cur) return 'new';
    if (same(item, cur) || (cur.updatedAt || '') >= (item.updatedAt || '')) return 'exists';
    return 'update';
  });
}

// Writes the chosen backup items (new and updated) under the lock that
// serializes user-initiated adds, with the read, the plan and the write in
// one vault transaction: a sync can't save a newer copy in between and be
// overwritten.
async function applyBackupItems(chosen) {
  return navigator.locks.request('otpilot-item-limit', async () => {
    const key = await VaultKeys.getKey();
    if (!key) throw new Error('vault is locked');
    const res = await VaultStore.transaction(async tx => {
      if ((await VaultKeys.getKey()) !== key) throw new Error('the vault key changed');
      const current = [];
      for (const rec of Object.values(await tx.listRecords())) {
        try { current.push(await VaultCrypto.decryptItem(rec, key)); } catch { /* unreadable: left alone */ }
      }
      const plans = planBackupItems(chosen, current);
      const writes = chosen.filter((_, i) => plans[i] !== 'exists');
      const records = [];
      for (const item of writes) records.push([item.id, await VaultCrypto.encryptItem(item, key)]);
      if (records.length) await tx.putMany(records); // one write: all or nothing
      return { added: plans.filter(p => p === 'new').length, updated: plans.filter(p => p === 'update').length, skipped: plans.filter(p => p === 'exists').length };
    });
    await VaultAccounts.rebuildIndex(key);
    return { ...res, key };
  });
}

const normSecret = s => (s || '').replace(/\s+/g, '').toUpperCase();

async function applyImport(selectedAccounts) {
  const existingSecrets = new Set(accounts.map(a => normSecret(a.secret)));
  const now   = new Date().toISOString();
  const toAdd = selectedAccounts
    .filter(a => !existingSecrets.has(normSecret(a.secret)))
    .map(a => ({ ...a, _updatedAt: now }));
  accounts = [...accounts, ...toAdd];
  await saveState();
  if (toAdd.length > 0) {
    await stampLocalChange();
    silentPullSync();
  }
  renderAccountBar();
  renderAccountsList();
  requestIcons(); // pick up icons for any newly-imported domains
  startTimer();
  return { added: toAdd.length, skipped: selectedAccounts.length - toAdd.length };
}

// ── Export picker ─────────────────────────────────────────────────────────────

// A row of a backup picker: name, type, and the login's username / item summary.
function backupRowHTML(item, idx, { disabled = false, note = '' } = {}) {
  const sub = item.type === 'login' ? Vault.getValue(item, 'username') : itemSummary(item);
  return `<input type="checkbox" ${disabled ? 'disabled' : 'checked'} data-idx="${idx}">
      <span class="export-acc-name">${esc(item.title || 'Untitled')}</span>
      ${item.type !== 'login' ? `<span class="type-tag">${esc(typeLabel(item.type))}</span>` : ''}
      ${sub ? `<span class="export-acc-email">${esc(sub)}</span>` : ''}
      ${note ? `<span class="export-acc-exists">${esc(note)}</span>` : ''}`;
}

let _exportItems = [];
async function showExportPicker() {
  const key = await VaultKeys.getKey();
  _exportItems = key ? (await VaultStore.readAll(key)).items.sort((a, b) => (a.title || '').localeCompare(b.title || '')) : [];
  const list = document.getElementById('export-picker-list');
  list.innerHTML = '';
  _exportItems.forEach((item, i) => {
    const label = document.createElement('label');
    label.className = 'export-acc-row';
    label.innerHTML = backupRowHTML(item, i);
    list.appendChild(label);
  });
  document.getElementById('export-select-all').checked = true;
  document.getElementById('export-picker').style.display = '';
}

function hideExportPicker() {
  document.getElementById('export-picker').style.display = 'none';
}

document.getElementById('export-select-all').addEventListener('change', e => {
  document.querySelectorAll('#export-picker-list input[type=checkbox]')
    .forEach(cb => { cb.checked = e.target.checked; });
});

document.getElementById('export-picker-confirm').addEventListener('click', () => {
  const selected = [...document.querySelectorAll('#export-picker-list input:checked')]
    .map(cb => _exportItems[+cb.dataset.idx]);
  if (selected.length === 0) { setStatus('Select at least one item', false); return; }
  hideExportPicker();
  showCryptoForm('export', selected);
});

document.getElementById('export-picker-cancel').addEventListener('click', hideExportPicker);

// ── Import picker ─────────────────────────────────────────────────────────────

let pendingImportAccounts = null;
let pendingImportItems = null; // a v2 backup's items (pendingImportAccounts stays null)

async function showItemImportPicker(items, notes = []) {
  const key = await VaultKeys.getKey();
  const current = key ? (await VaultStore.readAll(key)).items : [];
  const plans = planBackupItems(items, current);
  pendingImportAccounts = null;
  pendingImportItems = items;
  const notesEl = document.getElementById('import-picker-notes');
  notesEl.textContent = notes.join(' · ');
  notesEl.style.display = notes.length ? '' : 'none';
  const list = document.getElementById('import-picker-list');
  list.innerHTML = '';
  items.forEach((item, i) => {
    const label = document.createElement('label');
    const exists = plans[i] === 'exists';
    label.className = 'export-acc-row' + (exists ? ' disabled' : '');
    label.innerHTML = backupRowHTML(item, i, { disabled: exists, note: exists ? 'already in vault' : plans[i] === 'update' ? 'newer — will update' : '' });
    list.appendChild(label);
  });
  document.getElementById('import-select-all').checked = plans.some(p => p !== 'exists');
  document.getElementById('import-picker').style.display = '';
}

function showImportPicker(importedAccounts, notes = []) {
  pendingImportAccounts = importedAccounts;
  pendingImportItems = null;
  const notesEl = document.getElementById('import-picker-notes');
  notesEl.textContent = notes.join(' · ');
  notesEl.style.display = notes.length ? '' : 'none';
  const existingSecrets = new Set(accounts.map(a => normSecret(a.secret)));
  const list = document.getElementById('import-picker-list');
  list.innerHTML = '';
  importedAccounts.forEach((acc, i) => {
    const exists = existingSecrets.has(normSecret(acc.secret));
    const label = document.createElement('label');
    label.className = 'export-acc-row' + (exists ? ' disabled' : '');
    label.innerHTML = `<input type="checkbox" ${exists ? 'disabled' : 'checked'} data-idx="${i}">
      <span class="export-acc-name">${acc.name}</span>
      ${acc.email ? `<span class="export-acc-email">${acc.email}</span>` : ''}
      ${exists ? '<span class="export-acc-exists">already in vault</span>' : ''}`;
    list.appendChild(label);
  });
  const hasNew = importedAccounts.some(a => !existingSecrets.has(normSecret(a.secret)));
  document.getElementById('import-select-all').checked = hasNew;
  document.getElementById('import-picker').style.display = '';
}

function hideImportPicker() {
  document.getElementById('import-picker').style.display = 'none';
  document.getElementById('import-picker-notes').style.display = 'none';
  pendingImportAccounts = null;
  pendingImportItems = null;
}

document.getElementById('import-select-all').addEventListener('change', e => {
  document.querySelectorAll('#import-picker-list input[type=checkbox]:not(:disabled)')
    .forEach(cb => { cb.checked = e.target.checked; });
});

let _askingImport = false;
document.getElementById('import-picker-confirm').addEventListener('click', async () => {
  if (_askingImport) return;
  _askingImport = true;
  try {
    if (!(await importAllowed())) return;
  } finally {
    _askingImport = false;
  }
  if (pendingImportItems) {
    const chosen = [...document.querySelectorAll('#import-picker-list input:checked:not(:disabled)')]
      .map(cb => pendingImportItems[+cb.dataset.idx]);
    if (!chosen.length) { setStatus('Select at least one item', false); return; }
    let res;
    try { res = await applyBackupItems(chosen); } catch { setStatus('Import failed', false); return; }
    hideImportPicker();
    await reloadFromVault(res.key);
    if (res.added || res.updated) { await stampLocalChange(); silentPullSync(); }
    const parts = [res.added && `${res.added} added`, res.updated && `${res.updated} updated`, res.skipped && `${res.skipped} already present`].filter(Boolean);
    setStatus(parts.length ? `Imported: ${parts.join(', ')}` : 'Nothing to import');
    return;
  }
  const selected = [...document.querySelectorAll('#import-picker-list input:checked')]
    .map(cb => pendingImportAccounts[+cb.dataset.idx]);
  if (selected.length === 0) { setStatus('Select at least one account', false); return; }
  const { added, skipped } = await applyImport(selected);
  hideImportPicker();
  setStatus(added === 0
    ? `No new accounts (${skipped} already present)`
    : skipped > 0
      ? `Imported ${added} new account(s), ${skipped} already present`
      : `Imported ${added} account(s)`);
});

document.getElementById('import-picker-cancel').addEventListener('click', hideImportPicker);

// ── Import from another password manager (CSV) ──────────────────────────────
// Importers parses the file and plans each entry against the vault (new
// login / password added to an existing one / already there); the items are
// written straight to the vault, so notes and folders survive.

let _csvImport = null; // { entries, plans }

function csvImportStatus(text, ok = true) {
  const el = document.getElementById('csv-import-status');
  el.textContent = text;
  el.style.color = ok ? 'var(--ink-4)' : 'var(--danger)';
}

function hideCsvReview() {
  _csvImport = null;
  document.getElementById('csv-import-review').style.display = 'none';
  document.getElementById('csv-import-list').innerHTML = '';
}

let _csvReviewSeq = 0; // a newer file picked meanwhile makes an older review stale
async function showCsvReview(file) {
  const seq = ++_csvReviewSeq;
  hideCsvReview();
  let parsed;
  try { parsed = Importers.parse(await file.text()); } catch (e) {
    if (seq !== _csvReviewSeq) return;
    csvImportStatus(e.message === 'No password column found' ? 'This CSV has no password column.' : 'Could not read this file.', false);
    return;
  }
  const key = await VaultKeys.getKey();
  if (!key) { csvImportStatus('Unlock OTPilot first.', false); return; }
  const { items } = await VaultStore.readAll(key);
  if (seq !== _csvReviewSeq) return;
  hideCsvReview();
  const plans = Importers.plan(parsed.entries, items);
  const names = new Map(items.map(i => [i.id, i.title]));
  _csvImport = { entries: parsed.entries, plans };

  const skipped = [
    parsed.invalid ? `${parsed.invalid} row${parsed.invalid === 1 ? '' : 's'} without a password skipped` : '',
    parsed.otherTypes ? `${parsed.otherTypes} item${parsed.otherTypes === 1 ? '' : 's'} of a type this version doesn't know not imported` : '',
    parsed.unsupportedTotp ? `${parsed.unsupportedTotp} 2FA code${parsed.unsupportedTotp === 1 ? '' : 's'} with unsupported settings (HOTP, 8 digits, SHA256…) not imported` : '',
  ].filter(Boolean);
  const nLogins = parsed.entries.filter(e => e.type === 'login').length;
  const nNotes = parsed.entries.filter(e => e.type === 'note').length;
  const nOthers = parsed.entries.length - nLogins - nNotes;
  const found = [`${nLogins} login${nLogins === 1 ? '' : 's'}`, nNotes && `${nNotes} secure note${nNotes === 1 ? '' : 's'}`, nOthers && `${nOthers} other item${nOthers === 1 ? '' : 's'}`]
    .filter(Boolean).join(' and ');
  csvImportStatus([`${parsed.source}: ${found} found`, ...skipped].join(' · '));
  if (!parsed.entries.length) return;

  const list = document.getElementById('csv-import-list');
  parsed.entries.forEach((entry, i) => {
    const p = plans[i];
    const exists = p.action === 'exists';
    const label = document.createElement('label');
    label.className = 'export-acc-row' + (exists ? ' disabled' : '');
    label.innerHTML = `<input type="checkbox" ${exists ? 'disabled' : 'checked'} data-idx="${i}">
      <span class="export-acc-name">${esc(entry.title)}</span>
      ${entry.type !== 'login' ? `<span class="type-tag">${esc(typeLabel(entry.type))}</span>` : ''}
      ${entry.username ? `<span class="export-acc-email">${esc(entry.username)}</span>` : ''}
      ${exists ? '<span class="export-acc-exists">already in vault</span>' : ''}
      ${p.action === 'merge' ? `<span class="export-acc-exists">adds password to ${esc(names.get(p.target) || 'login')}</span>` : ''}`;
    list.appendChild(label);
  });
  document.getElementById('csv-import-all').checked = plans.some(p => p.action !== 'exists');
  document.getElementById('csv-import-review').style.display = '';
}

document.getElementById('row-settings-csv-import').addEventListener('click', () => {
  hideCsvReview();
  csvImportStatus('');
  showSettingsSubview('settings-csv-import-view');
});
document.getElementById('csv-import-pick').addEventListener('click', () => document.getElementById('csv-import-file').click());
document.getElementById('csv-import-file').addEventListener('change', e => {
  const file = e.target.files[0];
  e.target.value = '';
  if (file) showCsvReview(file);
});
document.getElementById('csv-import-all').addEventListener('change', e => {
  document.querySelectorAll('#csv-import-list input:not(:disabled)').forEach(cb => { cb.checked = e.target.checked; });
});
document.getElementById('csv-import-cancel').addEventListener('click', () => { hideCsvReview(); csvImportStatus(''); });

let _csvImporting = false;
document.getElementById('csv-import-confirm').addEventListener('click', async () => {
  if (!_csvImport || _csvImporting) return;
  const chosen = [...document.querySelectorAll('#csv-import-list input:checked')].map(cb => _csvImport.entries[+cb.dataset.idx]);
  if (!chosen.length) { setStatus('Select at least one login', false); return; }
  // One import at a time: a second click would read the same vault and add
  // the same rows again under new ids.
  _csvImporting = true;
  const btn = document.getElementById('csv-import-confirm');
  btn.disabled = true;
  try {
    if (!(await importAllowed())) return;
    // The lock that serializes user-initiated adds (editor Save, the page's
    // Save login), then the vault lock inside: same order everywhere.
    await navigator.locks.request('otpilot-item-limit', () => importCsvEntries(chosen));
  } catch (e) {
    csvImportStatus(`Import failed — nothing was changed${e?.message ? ` (${e.message})` : ''}.`, false);
  } finally {
    _csvImporting = false;
    btn.disabled = false;
  }
});

async function importCsvEntries(chosen) {
  const key = await VaultKeys.getKey();
  if (!key) { csvImportStatus('Unlock OTPilot first.', false); return; }
  // Read, plan and write as one step under the vault
  // lock: a sync or another writer can't change a merge target (or delete
  // it) in between. Planned with only the chosen rows (an unchecked row
  // must not take a merge target).
  const result = await VaultStore.transaction(async tx => {
    const items = [];
    for (const rec of Object.values(await tx.listRecords())) {
      try { items.push(await VaultCrypto.decryptItem(rec, key)); } catch { /* unreadable: never a merge target */ }
    }
    const toSave = Importers.toItems(chosen, Importers.plan(chosen, items), items);
    const records = [];
    for (const item of toSave) records.push([item.id, await VaultCrypto.encryptItem(item, key)]);
    if (records.length) await tx.putMany(records); // one write: all or nothing
    return { items, toSave };
  });
  const { items, toSave } = result;
  if (toSave.length) {
    await reloadFromVault(key);
    await stampLocalChange();
    silentPullSync();
  }
  const created = toSave.filter(i => !items.some(x => x.id === i.id));
  const added = created.filter(i => i.type === 'login').length;
  const notes = created.length - added;
  const merged = toSave.length - created.length;
  hideCsvReview();
  csvImportStatus(`Imported ${added} login${added === 1 ? '' : 's'}${notes ? ` and ${notes} secure note${notes === 1 ? '' : 's'}` : ''}${merged ? `, added ${merged} to existing logins` : ''}.`);
  if (items.length) _firstLoginFlow = false;
  if (_firstLoginFlow && added) {
    showFirstLogin(created.find(i => i.type === 'login').id, `Imported ${added} login${added === 1 ? '' : 's'}`);
  }
}

// ── Export everything as CSV (not encrypted) ───────────────────────────────
// Asks for the master password again: the file holds every secret in plain
// text. Columns are the ones the CSV import reads (Importers.toCsv).

// Bumped whenever the form closes (Cancel, Escape, toggling it, leaving the
// view, locking): an export still checking the password or reading the
// vault then writes nothing.
let _csvExportSeq = 0;
let _csvExporting = false;

function hideCsvExport() {
  _csvExportSeq++;
  document.getElementById('csv-export-form').style.display = 'none';
  document.getElementById('csv-export-password').value = '';
}

document.getElementById('btn-export-csv').addEventListener('click', () => {
  const form = document.getElementById('csv-export-form');
  if (form.style.display !== 'none') { hideCsvExport(); return; }
  form.style.display = '';
  document.getElementById('csv-export-wallets').style.display = otherItems.some(Vault.hasWalletSecret) ? '' : 'none';
  document.getElementById('csv-export-password').focus();
});
document.getElementById('csv-export-cancel').addEventListener('click', hideCsvExport);
document.getElementById('csv-export-password').addEventListener('keydown', e => {
  if (e.key === 'Enter') document.getElementById('csv-export-confirm').click();
  if (e.key === 'Escape') hideCsvExport();
});

document.getElementById('csv-export-confirm').addEventListener('click', async () => {
  if (_csvExporting) return; // one export at a time: never two plaintext copies
  const password = document.getElementById('csv-export-password').value;
  if (!password) { setStatus('Enter your master password', false); return; }
  const seq = _csvExportSeq;
  const btn = document.getElementById('csv-export-confirm');
  _csvExporting = true;
  btn.disabled = true;
  try { await exportCsv(password, seq); } finally { _csvExporting = false; btn.disabled = false; }
});

async function exportCsv(password, seq) {
  const key = await VaultLock.revealRecoveryKey(password).catch(() => null);
  if (seq !== _csvExportSeq) return; // closed meanwhile
  if (!key) { setStatus('Incorrect password', false); return; }
  const { items, failed } = await VaultStore.readAll(key);
  if (seq !== _csvExportSeq || (await VaultLock.state()) !== 'unlocked') return;
  if (!items.length) {
    setStatus(failed.length ? `Could not export: ${failed.length} unreadable item${failed.length === 1 ? '' : 's'}` : 'The vault is empty', false);
    return;
  }
  const a = document.createElement('a');
  a.download = `otpilot-export-${new Date().toISOString().slice(0, 10)}.csv`;
  a.href = URL.createObjectURL(new Blob([Importers.toCsv(items)], { type: 'text/csv' }));
  a.click();
  URL.revokeObjectURL(a.href);
  hideCsvExport();
  setStatus(`Exported ${items.length} item${items.length === 1 ? '' : 's'}${failed.length ? ` (${failed.length} unreadable left out)` : ''} — delete the file after use`);
}

// ── Google Authenticator import ─────────────────────────────────────────────

async function decodeQrFromImageFile(file) {
  const bitmap = await createImageBitmap(file);
  if ('BarcodeDetector' in window) {
    try {
      const detector = new BarcodeDetector({ formats: ['qr_code'] });
      const codes = await detector.detect(bitmap);
      if (codes.length > 0) return codes[0].rawValue;
    } catch { /* fall through to jsQR */ }
  }
  const canvas = document.createElement('canvas');
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(bitmap, 0, 0);
  const { data, width, height } = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const result = jsQR(data, width, height);
  return result ? result.data : null;
}

async function handleGoogleAuthFiles(fileList) {
  const statusEl = document.getElementById('google-import-status');
  statusEl.textContent = 'Decoding…';

  const payloads = [];
  const seenParts = new Set();
  let unrecognized = 0;

  for (const file of fileList) {
    let text = null;
    try { text = await decodeQrFromImageFile(file); } catch { /* unreadable image */ }
    const payload = text && text.startsWith('otpauth-migration://') ? parseMigrationUri(text) : null;
    if (!payload) { unrecognized++; continue; }
    const key = `${payload.batchId}:${payload.batchIndex}`;
    if (seenParts.has(key)) continue;
    seenParts.add(key);
    payloads.push(payload);
  }

  if (payloads.length === 0) {
    statusEl.textContent = 'No Google Authenticator QR code found in the selected image(s).';
    return;
  }

  const allOtp = payloads.flatMap(p => p.otpParameters);
  const totpOnly = allOtp.filter(o => o.type !== 1); // 1 = HOTP, not supported here
  const hotpSkipped = allOtp.length - totpOnly.length;

  // totp.js only ever generates SHA-1, 6-digit codes (like every other import
  // path in this app — see content.js's parseOtpAuthUri). Algorithm 0/1 =
  // UNSPECIFIED/SHA1, digits 0/1 = UNSPECIFIED/SIX; anything else (SHA256/
  // SHA512/MD5, or 8-digit) would silently produce codes the site rejects,
  // so skip those instead of importing a broken account.
  const supported = totpOnly.filter(o => (o.algorithm === 0 || o.algorithm === 1) && (o.digits === 0 || o.digits === 1));
  const unsupportedSkipped = totpOnly.length - supported.length;

  const mapped = supported.map(o => ({
    name: o.issuer || o.name,
    email: o.name,
    secret: base32Encode(o.secret),
    urls: '',
    autofill: true,
  }));

  const batchGroups = new Map(); // batchId -> { batchSize, indices: Set<batchIndex> }
  for (const p of payloads) {
    if (!batchGroups.has(p.batchId)) batchGroups.set(p.batchId, { batchSize: p.batchSize, indices: new Set() });
    batchGroups.get(p.batchId).indices.add(p.batchIndex);
  }

  const notes = [];
  if (unrecognized > 0) notes.push(`${unrecognized} image(s) not recognized`);
  if (hotpSkipped > 0) notes.push(`${hotpSkipped} HOTP account(s) skipped (not supported)`);
  if (unsupportedSkipped > 0) notes.push(`${unsupportedSkipped} account(s) skipped (unsupported algorithm or digit count)`);
  for (const { batchSize, indices } of batchGroups.values()) {
    if (batchSize > 1 && indices.size < batchSize) {
      notes.push(`You selected ${indices.size} of ${batchSize} QR codes from this export — add the rest to get all your accounts`);
    }
  }

  if (mapped.length === 0) {
    statusEl.textContent = notes.concat('No importable accounts found.').join(' · ');
    return;
  }

  showSettingsSubview('settings-list');
  showImportPicker(mapped, notes);
}

document.getElementById('row-settings-google-import').addEventListener('click', () => {
  document.getElementById('google-import-status').textContent = '';
  showSettingsSubview('settings-google-import-view');
});

document.getElementById('google-import-pick').addEventListener('click', () => {
  document.getElementById('google-import-file').click();
});

document.getElementById('google-import-file').addEventListener('change', e => {
  if (!e.target.files.length) return;
  const files = [...e.target.files]; // snapshot — e.target.files is live and would empty on the reset below
  e.target.value = '';
  handleGoogleAuthFiles(files);
});

// ── Crypto form (shared for export & import) ──────────────────────────────────

let cryptoMode          = null; // 'export' | 'import'
let pendingFile         = null;
let pendingExportAccounts = null; // the items chosen for export

function showCryptoForm(mode, selectedAccounts = null) {
  cryptoMode            = mode;
  pendingExportAccounts = selectedAccounts;
  const form  = document.getElementById('crypto-form');
  const label = document.getElementById('crypto-label');
  const input = document.getElementById('crypto-password');
  label.textContent = mode === 'export'
    ? 'Password to protect the backup'
    : 'Password used when exporting';
  input.value = '';
  form.style.display = '';
  input.focus();
}

function hideCryptoForm() {
  document.getElementById('crypto-form').style.display = 'none';
  document.getElementById('crypto-password').value = '';
  cryptoMode            = null;
  pendingFile           = null;
  pendingExportAccounts = null;
}

document.getElementById('btn-export').addEventListener('click', () => {
  showExportPicker();
});

document.getElementById('btn-import').addEventListener('click', () => {
  document.getElementById('import-file').click();
});

document.getElementById('import-file').addEventListener('change', e => {
  const file = e.target.files[0];
  if (!file) return;
  pendingFile = file;
  e.target.value = ''; // reset so same file can be re-selected
  showCryptoForm('import');
});

document.getElementById('crypto-confirm').addEventListener('click', async () => {
  const password = document.getElementById('crypto-password').value;
  if (!password) { setStatus('Enter a password', false); return; }

  try {
    if (cryptoMode === 'export') {
      const exportCount = pendingExportAccounts?.length ?? 0;
      await runExport(password, pendingExportAccounts || []);
      hideCryptoForm();
      setStatus(`Exported ${exportCount} item(s)`);
    } else {
      const imported = await decryptBackup(pendingFile, password);
      hideCryptoForm();
      if (imported.items) {
        await showItemImportPicker(imported.items, imported.unknown ? [`${imported.unknown} item(s) of a type this version doesn't know were skipped`] : []);
      } else {
        showImportPicker(imported.accounts);
      }
    }
  } catch {
    setStatus(cryptoMode === 'import' ? 'Wrong password or invalid file' : 'Export failed', false);
  }
});

document.getElementById('crypto-cancel').addEventListener('click', hideCryptoForm);

document.getElementById('crypto-password').addEventListener('keydown', e => {
  if (e.key === 'Enter') document.getElementById('crypto-confirm').click();
  if (e.key === 'Escape') hideCryptoForm();
});

// ── Lock / Session ────────────────────────────────────────────────────────────

// Everyone waiting for the vault to be unlocked: popup startup (initLock) and
// a re-lock while the popup is open (lockPopup). All are released together
// once an unlock fully completes (including the recovery-key screen).
const _unlockWaiters = [];
const waitForUnlock = () => new Promise(resolve => _unlockWaiters.push(resolve));

function setLockButtonState(btn, busy) {
  btn.disabled = busy;
  if (busy) {
    btn.dataset.origText = btn.textContent;
    btn.innerHTML = '<span class="spinner"></span> Verifying…';
  } else {
    btn.textContent = btn.dataset.origText || btn.textContent;
  }
}

const LOCK_SCREENS = ['setup', 'login', 'confirm', 'kit', 'recover', 'reset'];

function showLockOverlay(mode) {
  document.getElementById('lock-overlay').classList.remove('hidden');
  for (const m of LOCK_SCREENS) document.getElementById(`lock-${m}`).style.display = m === mode ? '' : 'none';
  // A screen can be shown again later in the same popup (it re-locks while
  // open), so reset its fields and any button left in the "Verifying…" state.
  document.querySelectorAll(`#lock-${mode} .lock-btn`).forEach(b => {
    if (b.dataset.origText) setLockButtonState(b, false);
  });
  document.querySelectorAll(`#lock-${mode} .lock-err`).forEach(e => { e.textContent = ''; });
  document.querySelectorAll(`#lock-${mode} input.lock-input`).forEach(i => { i.value = ''; i.classList.remove('err'); });
  document.querySelector(`#lock-${mode} input.lock-input`)?.focus();
}

function hideLockOverlay() {
  document.getElementById('lock-overlay').classList.add('hidden');
}

// A locked card on a page opened this popup or window (uiBroker.js): it says
// what comes after the password, and once typed here the page goes on.
const UNLOCK_WINDOW = ['view=unlock', 'window=1'].every(p => location.search.slice(1).split('&').includes(p));
let _unlockIntent = null;
let _unlockFailed = false; // what a page asked wasn't done
async function showUnlockIntent() {
  // The background (which may have to start) is asked only when something waits.
  const { unlockIntent } = await chrome.storage.session.get('unlockIntent');
  let res = null;
  if (unlockIntent) {
    const tabs = UNLOCK_WINDOW ? [] : await chrome.tabs.query({ active: true, currentWindow: true }).catch(() => []);
    res = await chrome.runtime.sendMessage({ action: 'unlockPending', tabId: tabs[0]?.id, ownWindow: UNLOCK_WINDOW }).catch(() => null);
  }
  drawUnlockIntent(res?.id ? res : null);
}
// A request from a sign-in frame: where, and which login.
const FRAME_ASKS = { login: ['Sign in', 'sign in'], answer: ['Fill your answer', 'fill your answer'], generate: ['Use a new password', 'use a new password'] };
// The login picked in the window belongs to the request it was picked for.
let _picked = { id: null, value: '' };
for (const id of ['lock-pick', 'lock-confirm-pick']) {
  document.getElementById(id).addEventListener('change', e => {
    if (!_unlockIntent?.frame) return;
    _picked = { id: _unlockIntent.id, value: e.target.value };
    drawFrameIntent(_unlockIntent);
  });
}
const pickOf = frame => (_picked.id === frame.id && frame.choices.some(c => c.id === _picked.value) ? _picked.value
  : frame.choices.some(c => c.id === frame.pick) ? frame.pick : frame.choices[0]?.id || '');
// A long host is cut from the left: the registrable domain always shows.
function shortHost(host) {
  if (host.length <= 40) return host;
  const site = PublicSuffix.registrableDomain(host) || '';
  return `…${host.slice(-Math.max(40, site.length + 6))}`;
}
function drawFrameIntent(intent) {
  const frame = intent?.frame ? intent : null;
  const chosen = frame ? pickOf(frame) : '';
  const where = frame ? `Page: ${shortHost(frame.host)}\nSign-in frame: ${shortHost(frame.frameHost)}` : '';
  const question = frame?.choices.find(c => c.id === chosen)?.question;
  const label = c => (c.username ? `${c.name} — ${c.username}` : c.name);
  for (const id of ['lock-frame', 'lock-confirm-frame']) {
    const note = document.getElementById(id);
    note.hidden = !frame;
    // (The saved question: only where no password is typed.)
    note.textContent = question && id === 'lock-confirm-frame' ? `${where}\nQuestion: ${question}` : where;
  }
  for (const id of ['lock-pick', 'lock-confirm-pick']) {
    const select = document.getElementById(id);
    select.textContent = '';
    for (const c of frame?.choices || []) {
      const option = document.createElement('option');
      option.value = c.id;
      option.textContent = label(c);
      select.append(option);
    }
    select.value = chosen;
    select.hidden = !(frame?.choices.length > 1);
  }
  if (!frame) return;
  const one = frame.choices.length === 1 ? ` with ${label(frame.choices[0])}` : '';
  document.getElementById('lock-confirm-title').textContent = `${FRAME_ASKS[frame.action][0]}${one}?`;
  document.getElementById('lock-confirm-btn').textContent = FRAME_ASKS[frame.action][0];
}
// 3: the confirm button takes a click only after it has been in view, in a
// focused window, for a moment; a click or Enter before that starts the wait
// over (clicks in a row never land).
const CONFIRM_WAIT = 500;
let _confirmTimer = null;
let _confirmReady = false;
let _confirmFor = null;
const confirmShown = () => !document.getElementById('lock-overlay').classList.contains('hidden')
  && document.getElementById('lock-confirm').style.display !== 'none';
function armConfirm() {
  const btn = document.getElementById('lock-confirm-btn');
  clearTimeout(_confirmTimer);
  _confirmReady = false;
  btn.setAttribute('aria-disabled', 'true');
  if (document.visibilityState !== 'visible' || !document.hasFocus()) return; // armed on focus
  _confirmTimer = setTimeout(() => { _confirmReady = true; btn.removeAttribute('aria-disabled'); }, CONFIRM_WAIT);
}
const rearm = () => { if (confirmShown()) armConfirm(); };
window.addEventListener('focus', rearm);
window.addEventListener('blur', rearm);
document.addEventListener('visibilitychange', rearm);
document.addEventListener('pointerdown', () => { if (!_confirmReady) rearm(); }, true);
document.addEventListener('keydown', e => { if (!_confirmReady && (e.key === 'Enter' || e.key === ' ')) rearm(); }, true);
function showConfirm() {
  const again = confirmShown() && _confirmFor === _unlockIntent?.id;
  showLockOverlay('confirm');
  drawFrameIntent(_unlockIntent);
  if (!again) armConfirm(); // a new request waits anew
  _confirmFor = _unlockIntent?.id;
}
// The request that was on screen when the user pressed the button that
// unlocks (or finishes the recovery-key screen) here: only that one goes on by
// that unlock. A sign-in frame's with two logins of one name is still asked.
let _allowed = null;
const allowShown = () => _unlockIntent?.id ?? null;
function drawUnlockIntent(intent) {
  _unlockIntent = intent;
  drawFrameIntent(intent);
  for (const id of ['lock-then', 'lock-kit-then', 'lock-setup-then', 'lock-recover-then']) {
    const note = document.getElementById(id);
    note.hidden = !intent;
    const then = intent?.frame ? FRAME_ASKS[intent.action][1] : intent?.then;
    note.textContent = intent ? `Then you'll go back to ${shortHost(intent.host)} to ${then}.` : '';
  }
  const btn = document.getElementById('lock-login-btn');
  if (btn.disabled) return; // verifying
  btn.textContent = !intent ? 'Unlock' : intent.signIn ? 'Unlock and sign in' : 'Unlock and continue';
  btn.dataset.origText = btn.textContent;
}
// The one way a request is followed, once unlocked with it on screen: true
// when the page has taken over (this popup or window closes).
async function followUnlock() {
  const allowed = _allowed; // (read once: it's about this unlock only)
  _allowed = null;
  if (!_unlockIntent) return false;
  if (!_unlockIntent.frame) {
    if (allowed === _unlockIntent.id) return continueIntent();
    // Unlocked without a word about this one (another window, opened already
    // unlocked): it goes, and its card is drawn unlocked. Not a failure.
    await chrome.runtime.sendMessage({ action: 'unlockCancel', id: _unlockIntent.id }).catch(() => {});
    drawUnlockIntent(null);
    if (UNLOCK_WINDOW) { window.close(); return true; }
    return false;
  }
  const { action, choices, host, id } = _unlockIntent;
  const names = choices.map(c => c.name);
  const pick = pickOf(_unlockIntent);
  await showUnlockIntent(); // unlocked: usernames now, and only what can be filled
  if (!_unlockIntent) {
    // Gone meanwhile: followed by another of OTPilot's windows, or its card
    // closed or its time ran out.
    const { unlockUsed } = await chrome.storage.session.get('unlockUsed');
    if (unlockUsed !== id) sayNothingDone(host, 'the card there closed, or it took too long. Try again there');
    else if (UNLOCK_WINDOW) { window.close(); return true; }
    return false;
  }
  const now = _unlockIntent.choices;
  if (action !== 'generate' && !now.length) {
    await chrome.runtime.sendMessage({ action: 'unlockCancel', id }).catch(() => {});
    drawUnlockIntent(null);
    sayNothingDone(host, action === 'answer' ? 'no saved answer for this question' : 'that login isn\'t saved for it any more');
    return false;
  }
  const chosenGone = action !== 'generate' && !now.some(c => c.id === pick);
  if (allowed !== id || _unlockIntent.id !== id || new Set(names).size !== names.length || chosenGone) { showConfirm(); return true; }
  return continueIntent(pick);
}
function sayNothingDone(host, why) {
  _unlockFailed = true;
  setStatus(`Nothing was done on ${shortHost(host)}: ${why}.`, false);
  clearTimeout(statusTimer); // stays
}
async function continueIntent(pick) {
  const { id, host } = _unlockIntent;
  drawUnlockIntent(null);
  const res = await chrome.runtime.sendMessage({ action: 'unlockContinue', id, pick }).catch(() => null);
  // (`used`: another of OTPilot's windows followed it.)
  if (res?.ok || (res?.used && UNLOCK_WINDOW)) { window.close(); return true; }
  if (res?.used) return false;
  sayNothingDone(host, res?.why === 'question' ? 'the question changed. Try again there'
    : 'the page or the login changed, or it took too long. Try again there');
  return false;
}
chrome.runtime.onMessage.addListener(msg => {
  if (msg?.action !== 'unlockAsked' || !UNLOCK_WINDOW) return;
  showUnlockIntent().then(async () => {
    const shown = !document.getElementById('lock-overlay').classList.contains('hidden')
      && document.getElementById('lock-confirm').style.display !== 'none';
    if (_unlockIntent?.frame && (shown || (await VaultLock.state()) === 'unlocked')) showConfirm();
    else if (shown) leaveConfirm();
  });
});
// Confirmed or cancelled on the screen for a sign-in frame.
async function leaveConfirm() {
  drawUnlockIntent(null);
  if (UNLOCK_WINDOW) { window.close(); return; }
  await releaseUnlocked();
}
document.getElementById('lock-confirm-btn').addEventListener('click', async e => {
  if (!e.isTrusted || !_unlockIntent || !_confirmReady) return;
  if (!(await continueIntent(document.getElementById('lock-confirm-pick').value))) await releaseUnlocked();
});
document.getElementById('lock-confirm-cancel').addEventListener('click', async () => {
  if (_unlockIntent) await chrome.runtime.sendMessage({ action: 'unlockCancel', id: _unlockIntent.id }).catch(() => {});
  await leaveConfirm();
});
// Unlocked from another of OTPilot's windows while this one shows a request.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'session' || !changes.vaultKeyUnlocked?.newValue || !_unlockIntent) return;
  if (document.getElementById('lock-overlay').classList.contains('hidden') || document.getElementById('lock-login').style.display === 'none'
      || document.getElementById('lock-login-btn').disabled) return; // typed here
  completeUnlock();
});

async function initLock() {
  const state = await VaultLock.state();
  if (state === 'setup') {
    showLockOverlay('setup');
    const ready = waitForUnlock();
    await showUnlockIntent();
    return ready.then(() => true);
  }
  if (state === 'unlocked') {
    await VaultLock.touch(); // opening the popup counts as activity
    // The recovery-key screen was closed without confirming (popup closed, or
    // the vault was unlocked from a page): show it before anything else.
    if (await VaultLock.needsRecoveryKeyNotice()) {
      // (A request still waiting is said there, and followed after it.)
      await showUnlockIntent();
      const unlocked = waitForUnlock();
      completeUnlock();
      return unlocked.then(() => true);
    }
    await showUnlockIntent();
    if (_unlockIntent) {
      const confirmed = waitForUnlock();
      releaseUnlocked();
      return confirmed.then(() => false);
    }
    return false;
  }
  showLockOverlay('login');
  const unlocked = waitForUnlock();
  await showUnlockIntent();
  return unlocked.then(() => true);
}

async function tryAutoFillCurrentTab() {
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id) return;
    await chrome.tabs.sendMessage(tab.id, { action: 'fill', auto: true });
  } catch { /* not on an OTP page, ignore */ }
}

// Setup screen
document.getElementById('lock-setup-btn').addEventListener('click', async () => {
  const pw1 = document.getElementById('lock-new-password').value;
  const pw2 = document.getElementById('lock-confirm-password').value;
  const err = document.getElementById('lock-setup-err');
  const btn = document.getElementById('lock-setup-btn');
  const autoLock = Number(document.getElementById('lock-setup-autolock').value);

  err.textContent = '';
  document.getElementById('lock-new-password').classList.remove('err');
  document.getElementById('lock-confirm-password').classList.remove('err');

  if (!pw1) {
    err.textContent = 'Enter a password.';
    document.getElementById('lock-new-password').classList.add('err');
    return;
  }
  if (pw1 !== pw2) {
    err.textContent = 'Passwords do not match.';
    document.getElementById('lock-confirm-password').classList.add('err');
    return;
  }

  const shown = allowShown(); // what was said when pressed
  setLockButtonState(btn, true);
  try {
    await VaultLock.setup(pw1);
    await VaultLock.setAutoLock(autoLock);
    _allowed = shown;
    await completeUnlock();
  } catch {
    err.textContent = 'Failed to set password. Try again.';
    setLockButtonState(btn, false);
  }
});

['lock-new-password', 'lock-confirm-password'].forEach(id => {
  document.getElementById(id).addEventListener('keydown', e => {
    if (e.key === 'Enter') document.getElementById('lock-setup-btn').click();
  });
});

// Login screen
document.getElementById('lock-login-btn').addEventListener('click', async () => {
  const pw  = document.getElementById('lock-password').value;
  const err = document.getElementById('lock-login-err');
  const btn = document.getElementById('lock-login-btn');
  const inp = document.getElementById('lock-password');

  err.textContent = '';
  inp.classList.remove('err');

  if (!pw) {
    err.textContent = 'Enter your password.';
    inp.classList.add('err');
    return;
  }

  const shown = allowShown(); // what was said when pressed
  setLockButtonState(btn, true);
  try {
    const ok = await VaultLock.unlock(pw);
    if (ok) {
      _allowed = shown;
      await completeUnlock();
    } else {
      err.textContent = 'Incorrect password.';
      inp.classList.add('err');
      inp.select();
      setLockButtonState(btn, false);
    }
  } catch {
    err.textContent = 'An error occurred. Try again.';
    setLockButtonState(btn, false);
  }
});

document.getElementById('lock-password').addEventListener('keydown', e => {
  if (e.key === 'Enter') document.getElementById('lock-login-btn').click();
});

// After any successful setup/unlock/recovery: show the recovery key once if the
// user hasn't confirmed saving it (first setup, or upgraded from v1), then hand
// back to whoever was waiting on the lock screen.
const KEY_REMIND_DAYS = 3;    // after "Remind me later"
const KEY_SNOOZE_DAYS = 14;   // after "Not now" on Home's reminder
const KEY_REPLACED_NOTE = 'Your recovery key is now the one you restored. Any Emergency Kit you saved before no longer works.';

async function completeUnlock() {
  if (await VaultLock.needsRecoveryKeyNotice()) {
    const note = (await VaultLock.wasRecoveryKeyReplaced()) ? KEY_REPLACED_NOTE : '';
    // Cancelled when the vault locks while the screen is up: the waiters stay
    // queued for the next unlock.
    if (!(await showRecoveryKit(note, { offer: true }))) return;
  }
  // Never drop the lock screen unless the vault really is unlocked.
  if ((await VaultLock.state()) !== 'unlocked') { showLockOverlay('login'); return; }
  releaseUnlocked();
}

// Drops the lock screen and releases whoever waits for it. Every finished
// recovery-key screen ends here, whoever asked for it: a newer request cancels
// an older one, which may be the unlock's own.
async function releaseUnlocked() {
  // A newer screen is up: it gets here when it's done.
  if ((await VaultLock.state()) !== 'unlocked' || _kitSettle) return;
  if (await followUnlock()) return;
  hideLockOverlay();
  for (const release of _unlockWaiters.splice(0)) release();
}

// Two steps: save the key, then prove there's a copy (the key off screen).
// Resolves true once that's done or put off, false if cancelled or
// if the vault isn't unlocked (there is no key to show, and this screen must
// never stand in for the lock screen).
// Each request takes a token; a lock (cancelRecoveryKit) or a newer request
// bumps it, and every await is followed by a token check, so a stale request
// can't show the screen over the login or fill in a key after cancellation.
let _kitSettle = null;
let _kitToken = 0;
let _kitKey = '';
async function showRecoveryKit(note = '', { step = 'save', offer = false } = {}) {
  _kitSettle?.(false);
  _kitSettle = null;
  const token = ++_kitToken;
  if ((await VaultLock.state()) !== 'unlocked' || token !== _kitToken) return false;
  const key = await VaultKeys.getKey();
  if (!key || token !== _kitToken) return false;
  const checked = await VaultLock.isRecoveryKeyChecked();
  if (token !== _kitToken) return false;
  // No await from here until _kitSettle is set: nothing can cancel in between.
  showLockOverlay('kit');
  document.getElementById('lock-kit-note').textContent = note;
  document.getElementById('lock-kit-note').style.display = note ? '' : 'none';
  _kitKey = key;
  // Already checked (opened from Settings or Sync): nothing to put off.
  document.getElementById('lock-kit-later').textContent = checked ? 'Close' : 'Remind me later';
  document.getElementById('lock-kit-later').dataset.checked = checked ? '1' : '';
  showKitStep(step);
  renderKitOffer(offer);
  return new Promise(resolve => { _kitSettle = resolve; });
}

function showKitStep(step) {
  const checking = step === 'check';
  const input = document.getElementById('lock-kit-input');
  document.getElementById('lock-kit-title').textContent = checking ? 'Check your saved copy' : 'Save your recovery key';
  document.getElementById('lock-kit-sub').textContent = checking
    ? 'Paste the key from where you saved it, or type its last 6 characters (leave out the final =). Upper and lower case matter. Checked on this device only.'
    : "It's the only way back in if you forget your master password, and it sets up OTPilot on another device. We can't recover it for you.";
  // Off the page while checking, not just hidden.
  if (checking) scrubRecoveryKey();
  document.getElementById('lock-kit-key').textContent = checking ? '' : _kitKey;
  document.getElementById('lock-kit-save').style.display = checking ? 'none' : '';
  document.getElementById('lock-kit-check').style.display = checking ? '' : 'none';
  document.getElementById('lock-kit-err').textContent = '';
  input.value = '';
  input.classList.remove('err');
  if (checking) input.focus();
}

// The whole key, or its last 6 characters before the = padding.
function matchesRecoveryKey(typed, key) {
  const bare = key.replace(/=+$/, ''), value = typed.trim();
  return value === key || value === bare || value === bare.slice(-6);
}

// Takes the key off every other place that holds it. Show / Copy still work.
function scrubRecoveryKey() {
  clearRevealedKey(); // and a reveal still pending
  maskSyncKey();
  for (const id of ['sync-restore-input', 'lock-recover-key']) document.getElementById(id).value = '';
}

function clearRecoveryKit() {
  _kitKey = '';
  document.getElementById('lock-kit-key').textContent = '';
  document.getElementById('lock-kit-input').value = '';
  const settle = _kitSettle;
  _kitSettle = null;
  return settle;
}

function cancelRecoveryKit() {
  _kitToken++;
  clearRecoveryKit()?.(false);
}

// The same screen over an open popup (Home's reminder, Settings, Sync). True
// once checked or put off; false when cancelled, e.g. by a lock.
async function openRecoveryKit(opts) {
  const note = (await VaultLock.wasRecoveryKeyReplaced()) ? KEY_REPLACED_NOTE : '';
  if (!(await showRecoveryKit(note, opts)) || (await VaultLock.state()) !== 'unlocked') return false;
  await releaseUnlocked();
  renderHomeBanner();
  return true;
}

function downloadEmergencyKit(key) {
  const text = [
    'OTPilot Emergency Kit',
    `Created: ${new Date().toISOString().slice(0, 10)}`,
    '',
    `Recovery key: ${key}`,
    '',
    'This key decrypts everything you keep in OTPilot.',
    '- Forgot your master password? Choose "Forgot your master password?" on the lock screen and paste this key.',
    '- New device? Sign in, open Sync and paste this key.',
    'Keep it offline and private. Anyone with it (and your account) can read your vault.',
    '',
  ].join('\n');
  const a = document.createElement('a');
  a.download = 'OTPilot-Emergency-Kit.txt';
  a.href = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
  a.click();
  URL.revokeObjectURL(a.href);
}

document.getElementById('lock-kit-copy').addEventListener('click', async () => {
  await clipboardWrite(_kitKey).catch(() => {});
  setStatus('Recovery key copied');
});
document.getElementById('lock-kit-download').addEventListener('click', () => downloadEmergencyKit(_kitKey));
document.getElementById('lock-kit-next').addEventListener('click', () => showKitStep('check'));
document.getElementById('lock-kit-back').addEventListener('click', () => showKitStep('save'));
document.getElementById('lock-kit-input').addEventListener('keydown', e => {
  if (e.key === 'Enter') document.getElementById('lock-kit-done').click();
});
document.getElementById('lock-kit-done').addEventListener('click', async () => {
  const token = _kitToken, key = _kitKey;
  const input = document.getElementById('lock-kit-input');
  if (!key) return;
  if (!matchesRecoveryKey(input.value, key)) {
    document.getElementById('lock-kit-err').textContent = "That doesn't match. Check your saved copy, or go Back to save the key again.";
    input.classList.add('err');
    input.select();
    return;
  }
  _allowed = allowShown(); // finishing this screen, with what it says
  if (await VaultLock.markRecoveryKeyChecked(key)) {
    if (token === _kitToken) clearRecoveryKit()?.(true);
    return;
  }
  const current = await VaultKeys.getKey();
  if (token !== _kitToken || !current) return;
  _kitKey = current; // replaced in another window meanwhile
  showKitStep('save');
});
document.getElementById('lock-kit-later').addEventListener('click', async e => {
  const token = _kitToken;
  _allowed = allowShown();
  if (!e.currentTarget.dataset.checked) await VaultLock.postponeRecoveryKeyCheck(KEY_REMIND_DAYS);
  if (token === _kitToken) clearRecoveryKit()?.(true);
});

// Forgot master password → recovery key
document.getElementById('lock-forgot').addEventListener('click', () => showLockOverlay('recover'));
document.getElementById('lock-recover-back').addEventListener('click', () => showLockOverlay('login'));
document.getElementById('lock-recover-nokey').addEventListener('click', () => showLockOverlay('reset'));
document.getElementById('lock-reset-back').addEventListener('click', () => showLockOverlay('recover'));

document.getElementById('lock-recover-btn').addEventListener('click', async () => {
  const key = document.getElementById('lock-recover-key').value.trim();
  const pw1 = document.getElementById('lock-recover-new').value;
  const pw2 = document.getElementById('lock-recover-confirm').value;
  const err = document.getElementById('lock-recover-err');
  const btn = document.getElementById('lock-recover-btn');
  err.textContent = '';
  if (!key) { err.textContent = 'Paste your recovery key.'; return; }
  if (!pw1) { err.textContent = 'Choose a new master password.'; return; }
  if (pw1 !== pw2) { err.textContent = 'Passwords do not match.'; return; }

  const shown = allowShown(); // what was said when pressed
  setLockButtonState(btn, true);
  try {
    const recovered = await VaultLock.recover(key, pw1);
    document.getElementById('lock-recover-key').value = '';
    await VaultLock.markRecoveryKeyChecked(recovered); // they just pasted it
    runRecovery(); // the copy follows the new password
    _allowed = shown;
    await completeUnlock();
  } catch (e) {
    err.textContent = e.message === 'wrong recovery key'
      ? "That recovery key doesn't match this device."
      : e.message === "recovery key can't be checked"
        ? "There's nothing on this device to check the key against. Reset this device, then restore from Sync."
        : 'Something went wrong. Try again.';
    setLockButtonState(btn, false);
  }
});

document.getElementById('lock-reset-btn').addEventListener('click', async () => {
  if (document.getElementById('lock-reset-confirm').value.trim() !== 'RESET') {
    document.getElementById('lock-reset-err').textContent = 'Type RESET to confirm.';
    return;
  }
  await VaultLock.resetDevice();
  location.reload();
});

// Shows the lock screen over an open popup, stopping the code timer until the
// master password is entered again. Used by the lock button and whenever the
// vault locks elsewhere (auto-lock alarm, another popup) while this one is open.
let _popupLocked = false;
// One lock is handled once: the lock button calls this and so does the storage
// event it causes. An unlock (or the button, before locking) starts over.
let _lockHandled = false;
async function lockPopup() {
  if (_lockHandled) return;
  _lockHandled = true;
  // Every lock cleans up and shows the login, also one that lands while an
  // earlier lock still waits (unlocked again, on the recovery-key screen).
  clearInterval(timerInterval);
  clearInterval(_sharedRefreshTimer);
  cancelRecoveryKit();
  forgetRecoveryCopy();
  forgetTransferView();
  document.getElementById('rc-password').value = '';
  document.getElementById('kit-recovery-password').value = '';
  document.querySelector('#mp-prompt .mp-cancel')?.click();
  // Passwords start masked again after unlocking.
  document.getElementById('home-creds').innerHTML = '';
  _homeCredsKey = null;
  scrubRecoveryKey();
  _currentSyncKey = '';
  maskSyncKey();
  hideCsvExport();
  // userPlan stays: locking isn't signing out.
  _unlockFailed = false;
  _allowed = null;
  showLockOverlay('login');
  showUnlockIntent(); // what a page is waiting for, if anything
  if (_popupLocked) return; // that earlier call reloads the popup
  _popupLocked = true;
  await waitForUnlock();
  // Unlocked: a new lock from here on must be handled again, even while the
  // view below is still reloading (reading the vault takes a moment).
  _popupLocked = false;
  await loadState();
  if (_popupLocked) return;
  await syncActiveIndexToUrl();
  if (_popupLocked) return;
  renderAccountBar();
  renderHomeBanner();
  startTimer();
  renderSharedCodes();
  showView('home');
  if (!_unlockFailed) tryAutoFillCurrentTab();
}

document.getElementById('btn-logout').addEventListener('click', async () => {
  _lockHandled = false;
  await VaultLock.lock(); // storage.session change below shows the lock screen
  await lockPopup();
});

// The vault key leaving chrome.storage.session means the vault locked —
// from the auto-lock alarm, or another popup/window.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'session' || !changes.vaultKeyUnlocked) return;
  if (changes.vaultKeyUnlocked.newValue) _lockHandled = false;
  else lockPopup();
});

// The alarm runs once a minute; while the popup is open, check the deadline
// more often so it never shows codes past it.
setInterval(() => { if (!_popupLocked) VaultLock.state().catch(() => {}); }, 15000);

// Using the popup counts as activity for the auto-lock (throttled).
let _lastTouch = 0;
['click', 'keydown'].forEach(type => document.addEventListener(type, () => {
  if (_popupLocked || Date.now() - _lastTouch < 30000) return;
  _lastTouch = Date.now();
  VaultLock.touch().catch(() => {});
}, true));

// ── Cloud Sync UI ─────────────────────────────────────────────────────────────

let _currentSyncKey = '';
let _syncKeyRevealed = false;

function setSyncKeyDisplay(key) {
  _currentSyncKey = key;
  maskSyncKey();
}

function maskSyncKey() {
  _syncKeyRevealed = false;
  document.getElementById('sync-key-display').textContent = '•'.repeat(_currentSyncKey.length);
  const revBtn = document.getElementById('btn-reveal-synckey');
  if (revBtn) revBtn.textContent = 'Show key';
}

function syncShowView(id) {
  // Leaving the restore view abandons a restore still on its way (the finished
  // one moves on to sv-active after it has committed).
  if (id !== 'sv-restore') { forgetRecoveryCopy(); _restoreMode = 'code'; }
  if (id !== 'sv-transfer') forgetTransferView();
  ['sv-signin', 'sv-newkey', 'sv-restore', 'sv-other', 'sv-active', 'sv-free', 'sv-stop-confirm', 'sv-transfer'].forEach(v => {
    const el = document.getElementById(v);
    if (el) el.classList.toggle('hidden', v !== id);
  });
}

function syncSetStatus(state, text) {
  const dot  = document.getElementById('sync-dot');
  const span = document.getElementById('sync-status-text');
  if (!dot || !span) return;
  dot.className = `sync-dot ${state}`;
  span.textContent = text;
}

// `stay`: on the active view, even with a code waiting.
async function renderSyncPanel({ stay = false } = {}) {
  // Leaving sv-newkey abandons "Start fresh" and "Show recovery key".
  _startFresh = false;
  document.getElementById('newkey-startfresh').hidden = true;
  setNewKeyMode(false);
  const session = await SupabaseAuth.getSession();
  if (!session) {
    syncShowView('sv-signin');
    await showEmailSignInStep();
    await renderSignedOutContext();
    return;
  }

  let plan;
  try {
    const data = await CloudSync.syncUser();
    plan = data.plan;
    await new Promise(r => chrome.storage.local.set({ userPlan: plan }, r));
  } catch {
    const stored = await new Promise(r => chrome.storage.local.get('userPlan', r));
    plan = stored.userPlan;
  }
  if (plan && canSync(plan)) document.querySelector('.kofi-footer').style.display = 'none';

  const email = session.user.email ?? '';
  const labels = { free: 'Free', personal: 'Personal', team_lite: 'Team', team_pro: 'Team Pro' };

  const { userTrial: trial } = await chrome.storage.local.get('userTrial');

  if (!plan || !canSync(plan)) {
    document.getElementById('sync-avatar-free').textContent = (email[0] ?? '?').toUpperCase();
    document.getElementById('sync-email-free').textContent = email;
    document.getElementById('sync-plan-badge-free').textContent = labels[plan] ?? 'Free';
    renderFreeTrial(trial);
    document.getElementById('sv-free-startfresh').hidden = !(await CloudSync.startFreshPending());
    await renderFreeOther();
    syncShowView('sv-free');
    renderFreeRecovery();
    return;
  }

  const badgeEl = document.getElementById('sync-plan-badge');
  if (badgeEl) badgeEl.textContent = trial?.active ? 'Personal · Trial' : (labels[plan] ?? plan ?? '');
  renderTrialCard(trial);

  const avatar = document.getElementById('sync-avatar');
  if (avatar) avatar.textContent = (email[0] ?? '?').toUpperCase();
  const emailEl = document.getElementById('sync-email');
  if (emailEl) emailEl.textContent = email;

  // Another account's vault (or one nobody has shown is this account's): ask,
  // unless the user just confirmed taking it over.
  await CloudSync.settledStanding();
  const takingOver = await takeOverFor();
  const question = takingOver ? null : await CloudSync.ownerQuestion();
  if (question) { await renderOtherAccount(question); return; }

  const syncKey = takingOver ? null : await CloudSync.getSyncKey();
  document.getElementById('btn-restore-cancel').hidden = !takingOver;

  if (!syncKey) {
    _pendingRestore = null;
    restoreButton('Restore accounts');
    const { syncDisconnectedRemotely } = await chrome.storage.local.get('syncDisconnectedRemotely');
    let targetView = 'sv-restore';
    try {
      const hasData = await CloudSync.serverHasData();
      if (hasData) {
        targetView = 'sv-restore';
      } else {
        // Shown only: sync turns on when the button is clicked.
        const newKey = await VaultKeys.init();
        if (!newKey) throw new Error('vault is locked');
        setSyncKeyDisplay(newKey);
        targetView = 'sv-newkey';
      }
    } catch {
      // Couldn't determine whether the server has data (offline/transient). Don't
      // silently mint a new key (that risks overwriting). Show restore — the user
      // can paste their key or explicitly "Start fresh".
      targetView = 'sv-restore';
    }
    // Show the disconnect hint in whichever view we're about to open, then
    // consume the flag so it doesn't reappear on the next popup open.
    document.getElementById('restore-disconnected-hint').hidden = !(syncDisconnectedRemotely && targetView === 'sv-restore');
    document.getElementById('newkey-disconnected-hint').hidden = !(syncDisconnectedRemotely && targetView === 'sv-newkey');
    if (syncDisconnectedRemotely) chrome.storage.local.remove('syncDisconnectedRemotely').catch(() => {});
    syncShowView(targetView);
    if (targetView === 'sv-restore') { showRestoreMode(); renderRestoreCopy(); }
    else renderNewKeyRecovery();
    return;
  }

  syncShowView('sv-active');
  renderSyncRecovery();
  const readyText = lastSyncedAt
    ? `Last synced ${formatRelativeTime(lastSyncedAt)}`
    : 'Ready';
  if (await renderStartFreshConfirm()) {
    syncSetStatus('error', "Start fresh isn't finished. Confirm it below or cancel it.");
  } else if (await CloudSync.startFreshPending()) {
    syncSetStatus('error', "Start fresh isn't finished. Press Sync now to try again.");
  } else {
    await syncSetDone('idle', readyText);
  }
  // A code still waiting: the popup closed since, and it's asked for again.
  if (!stay && (await KeyTransfer.current())) await showTransfer();
}

// ── Another account's vault ──
// The account the user confirmed uploading this vault to: { user, signInId }.
// Only here, until the write that turns sync on for it (cloudSync.js): closing
// the popup first leaves the vault where it was.
let _takeOver = null;
async function takeOverFor() {
  const now = await CloudSync.currentAccount();
  return _takeOver && now?.user === _takeOver.user && now.signInId === _takeOver.signInId ? _takeOver : null;
}

// Another account's vault seen from a plan without sync: whose it is, and the
// way back to it.
async function renderFreeOther() {
  const q = await CloudSync.ownerQuestion();
  const box = document.getElementById('free-other');
  box.hidden = !q;
  if (box.hidden) return;
  if (q.variant !== 'other') {
    document.getElementById('free-other-text').textContent = q.variant === 'doubt'
      ? `OTPilot isn't sure this browser's vault is ${q.email}'s. You can settle it once your plan includes sync again.`
      : `OTPilot couldn't check that this browser's vault is ${q.email}'s. It's checked again once your plan includes sync.`;
    document.getElementById('btn-free-other-owner').hidden = true;
    return;
  }
  const recreated = !!q.owner?.email && q.owner.email === q.email;
  const theirs = recreated ? `an earlier account of ${q.email}` : q.owner?.email || 'another account';
  document.getElementById('free-other-text').textContent = `The items saved on this browser were last synced with ${theirs}.`;
  const back = document.getElementById('btn-free-other-owner');
  back.hidden = !q.owner?.email || recreated;
  back.textContent = `Sign out and use ${q.owner?.email}`;
}

let _question = null;
async function renderOtherAccount(question) {
  _question = question;
  const { variant, email, owner } = question;
  const count = Object.keys(await chrome.storage.local.get(null)).filter(k => k.startsWith('vi:')).length;
  const items = `The ${count} item${count === 1 ? '' : 's'} saved on this browser`;
  // The same address under another id: the account was deleted and made again.
  const recreated = !!owner?.email && owner.email === email;
  const theirs = recreated ? `an earlier account of ${email}` : owner?.email || 'another account';
  const [heading, desc] = variant === 'doubt' ? [
    'Is this your vault?',
    `Only part of what this browser synced before is in ${email}. Your vault isn't uploaded to ${email} until you say it's yours.`,
  ] : variant === 'unreadable' ? [
    "OTPilot couldn't check this account",
    `This browser's key doesn't open what's saved in ${email}. Your vault isn't uploaded to ${email}, and nothing was deleted.`,
  ] : [
    "This browser's vault belongs to another account",
    `${items} were last synced with ${theirs}. Your vault isn't uploaded to ${email}, and nothing was deleted.`,
  ];
  document.getElementById('other-heading').textContent = heading;
  document.getElementById('other-desc').textContent = desc;
  const meanwhile = document.getElementById('other-meanwhile');
  meanwhile.hidden = variant !== 'other' || recreated;
  meanwhile.textContent = `What you save or delete here meanwhile will also be uploaded to ${owner?.email ? `${owner.email}'s account` : 'that account'} when you sign back in with it.`;
  const back = document.getElementById('btn-other-owner');
  back.hidden = !owner?.email || recreated;
  back.textContent = `Sign out and use ${owner?.email}`;
  document.getElementById('btn-other-signout').hidden = !back.hidden;
  document.getElementById('btn-other-take').textContent = `Use this vault with ${email}…`;
  document.getElementById('other-confirm').hidden = true;
  document.getElementById('other-choices').hidden = false;
  document.getElementById('other-err').textContent = '';
  const claim = document.getElementById('btn-other-claim');
  claim.hidden = true;
  document.getElementById('btn-other-retry').hidden = variant !== 'unreadable';
  syncShowView('sv-other');
  // Only in doubt: an 'unreadable' one was just found opening nothing, and a
  // redraw mustn't list the whole account again ("Check again" does).
  if (variant !== 'doubt') return;
  // "Keep syncing" only where this vault's key opens something of the account.
  try {
    const found = await CloudSync.checkKey(await VaultKeys.getKey());
    if (_question === question) claim.hidden = !(found.blob === true || found.items > found.unreadable);
  } catch { /* offline: the other ways out stay */ }
}

document.getElementById('btn-other-retry').addEventListener('click', async () => {
  try {
    await CloudSync.verifyOwner(await VaultKeys.getKey(), await CloudSync.currentAccount(), { force: true });
  } catch {
    document.getElementById('other-err').textContent = "Couldn't check this account. Check your connection and try again.";
    return;
  }
  await renderSyncPanel();
});

document.getElementById('btn-other-claim').addEventListener('click', async () => {
  try {
    const account = await CloudSync.currentAccount();
    if (account?.user !== _question.user) return await renderSyncPanel();
    await CloudSync.claimVault(await VaultKeys.getKey(), account);
  } catch {
    document.getElementById('other-err').textContent = "Couldn't check this account. Check your connection and try again.";
    return;
  }
  await renderSyncPanel();
  await doSync();
});

document.getElementById('btn-other-take').addEventListener('click', async () => {
  const question = _question;
  // A copy of this key first: restoring another one replaces it here.
  if (!(await VaultLock.isRecoveryKeyChecked()) && !(await openRecoveryKit({ step: 'check' }))) return;
  document.getElementById('other-confirm-text').textContent =
    `The items saved on this browser will be uploaded to ${question.email}. Their shares don't carry over. ` +
    'Both accounts may end up with the same recovery key, and restoring a different one replaces the key on this browser.';
  document.getElementById('other-password').value = '';
  document.getElementById('other-err').textContent = '';
  document.getElementById('other-choices').hidden = true;
  document.getElementById('other-confirm').hidden = false;
  syncShowView('sv-other');
});

let _confirmation = 0; // Cancel (or a newer Continue) drops the one checking the password
document.getElementById('btn-other-cancel').addEventListener('click', () => {
  _confirmation++;
  document.getElementById('other-password').value = '';
  document.getElementById('other-confirm').hidden = true;
  document.getElementById('other-choices').hidden = false;
});

document.getElementById('btn-other-confirm').addEventListener('click', async () => {
  const field = document.getElementById('other-password');
  const confirmation = ++_confirmation;
  const question = _question;
  const account = await CloudSync.currentAccount();
  const right = await VaultKeys.verifyPassword(field.value);
  // Cancelled, or the view asks something else now.
  if (confirmation !== _confirmation || question !== _question) return;
  if (!right) {
    document.getElementById('other-err').textContent = 'Incorrect master password.';
    return;
  }
  field.value = '';
  // Confirmed for the account shown, not one signed in since.
  const now = await CloudSync.currentAccount();
  if (confirmation !== _confirmation) return;
  if (account?.user === question.user && now?.signInId === account.signInId && now?.user === account.user) _takeOver = account;
  await renderSyncPanel();
});

// Leaving this account: what the vault's owner synced stays for when it's back.
async function signOutOfOtherAccount() {
  _stoppingSync = true;
  try {
    _takeOver = null;
    await CloudSync.dropStartFreshIntent();
    const dropUpload = await KeyTransfer.take();
    await dropUpload();
    try { await CloudSync.leaveDevice(); } catch (e) { console.error('leaveDevice:', e); }
    await SupabaseAuth.signOut();
    await chrome.storage.local.remove(['userPlan', 'userTrial']);
    await renderSyncPanel();
  } finally {
    _stoppingSync = false;
  }
}
document.getElementById('btn-other-owner').addEventListener('click', signOutOfOtherAccount);
document.getElementById('btn-other-signout').addEventListener('click', signOutOfOtherAccount);
document.getElementById('btn-free-other-owner').addEventListener('click', signOutOfOtherAccount);
// Out of a takeover not finished: nothing was written.
document.getElementById('btn-restore-cancel').addEventListener('click', async () => {
  // First: a restore already saving the key stops at its commit (restoreAlive).
  forgetRecoveryCopy();
  _takeOver = null;
  document.getElementById('sync-restore-input').value = '';
  document.getElementById('sync-restore-password').value = '';
  await renderSyncPanel();
});

// Signing out as the vault's owner also clears what its sync left in this
// popup; as anyone else, that stays.
async function ownsSync() {
  // With the session gone there's no telling whose it was: kept.
  if (!(await CloudSync.currentAccount())) return false;
  return ['mine', 'off'].includes(await CloudSync.standing()) || !!(await CloudSync.startFreshPending());
}
const SIGNED_OUT_KEYS = ['userPlan', 'userTrial'];
const OWN_SIGNED_OUT_KEYS = ['localChangedAt', 'lastSyncedAt', 'tombstones', 'v1Export'];

// Another popup (or this one) forgot what another account's sync had left.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (changes.tombstones && !changes.tombstones.newValue) tombstones = {};
  if (changes.lastSyncedAt && !changes.lastSyncedAt.newValue) lastSyncedAt = null;
  if (changes.localChangedAt && !changes.localChangedAt.newValue) localChangedAt = null;
});

// Deleting an item on the server takes its shares and agent grants with it.
const START_FRESH_LOSES = 'Vault items you shared stop being shared, and AI agents lose access to your vault items.';
// The recovery copy stays on the account: Start fresh can't tell whether it
// still opens what will be there.
const startFreshLoses = async () => START_FRESH_LOSES + ((await RecoveryCopy.serverStatus().catch(() => null))?.exists
  ? ' Your master password recovery copy is kept, but it may no longer work: save a new one when this finishes.' : '');

// A "Start fresh" confirmed over a day ago asks again; true while it does.
async function renderStartFreshConfirm() {
  const el = document.getElementById('startfresh-confirm');
  const pending = await CloudSync.startFreshPending();
  el.hidden = !VaultSync.needsConfirmation(pending);
  if (el.hidden) return false;
  const session = await SupabaseAuth.getSession();
  el.dataset.user = pending.user;
  document.getElementById('startfresh-confirm-text').textContent =
    `Start fresh stopped a while ago. Finishing it replaces the server data of ${session?.user?.email ?? 'this account'}, including anything your other devices saved since then. ${await startFreshLoses()}`;
  return true;
}

document.getElementById('btn-startfresh-confirm').addEventListener('click', async () => {
  const { user } = document.getElementById('startfresh-confirm').dataset;
  try {
    await VaultSync.confirmStartFresh(await VaultKeys.getKey(), user);
  } catch (e) {
    await renderSyncPanel();
    setStatus(e.message, false);
    return;
  }
  document.getElementById('startfresh-confirm').hidden = true;
  await doSync();
});

document.getElementById('btn-startfresh-cancel').addEventListener('click', async () => {
  await CloudSync.deleteSyncKey();
  document.getElementById('startfresh-confirm').hidden = true;
  await renderSyncPanel();
});

// A "Start fresh" finished (here or by the background): show what it left.
async function afterStartFresh() {
  const syncEnabled = await CloudSync.isSyncEnabled();
  const { lastSyncedAt: at } = await chrome.storage.local.get('lastSyncedAt');
  const key = await VaultKeys.getKey();
  if (!syncEnabled || !key || _popupLocked) return; // cancelled, or locked
  if (at) lastSyncedAt = at;
  await reloadFromVault(key);
  document.getElementById('startfresh-confirm').hidden = true;
  await syncSetDone('ok', 'Synced');
  refreshAgentCopies();
}
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.startFreshDone?.newValue) afterStartFresh().catch(() => {});
  // Sync turned on or off elsewhere: the open Sync view follows. (This popup's
  // own flows draw it themselves.)
  if (area === 'local' && changes.syncEnabled && !_popupLocked && !_enablingSync && !_stoppingSync &&
      !_syncInProgress && !_firstPulling && document.getElementById('sync-panel').style.display !== 'none') {
    renderSyncPanel();
  }
});

// ── Personal trial ────────────────────────────────────────────────────────────
// 30 days of Personal, no card (api/src/trial.rs). sync-user reports it
// (`userTrial`: endsAt / active / available, CloudSync.syncUser); Home shows
// at most one banner about it and the Sync view the days left.

const TRIAL_DAYS = 30;
const TRIAL_ENDING_DAYS = 3;        // the "ends in N days" banner, as the email
const TRIAL_NUDGE_MIN_CODES = 3;    // 2FA codes saved before the sync nudge shows
const TRIAL_NUDGE_SNOOZE_DAYS = 14;
const TRIAL_NUDGE_MAX = 3;          // "Not now" this many times and it's gone
const TRIAL_ENDED_BANNER_DAYS = 30;
const DAY_MS = 864e5;

// At most the trial's length: a clock a little behind the server's would
// otherwise read "31 of 30 days left" on the first day.
const trialDaysLeft = endsAt => Math.min(TRIAL_DAYS, Math.max(0, Math.ceil((Date.parse(endsAt) - Date.now()) / DAY_MS)));
const trialDate = endsAt => new Date(endsAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
const billingUrl = () => CONFIG.DASHBOARD_URL + '/dashboard/billing';

// Which banner Home shows, if any: reconnect (returning signed-out user),
// the trial ending, the trial over, or (never had one) the nudge to try sync.
// Home shows one banner. A trial about to end comes first (it has a date);
// then an unchecked recovery key (losing it loses the vault), ahead of the
// ended-trial notice and the nudges, which can wait.
async function homeBanner() {
  const trial = await trialHomeBanner();
  if (trial?.kind !== 'ending' && await VaultLock.recoveryKeyReminderDue()) return { kind: 'key' };
  return trial;
}

async function trialHomeBanner() {
  const d = await chrome.storage.local.get(['cloudSession', 'userPlan', 'userTrial', 'trialBanner', 'trialUsedHere']);
  const seen = d.trialBanner ?? {}, trial = d.userTrial, now = Date.now();

  // ── Signed-out state: decide first, before any trial logic ────────────────
  if (!d.cloudSession) {
    const stored = await chrome.storage.local.get(['vaultOwner', 'lastSignedInEmail']);
    const lastSignedInEmail = stored.vaultOwner?.email || stored.lastSignedInEmail;
    if (lastSignedInEmail) {
      // Honour explicit dismissals so we don't re-pester.
      if ((seen.nudgeDismissals ?? 0) >= TRIAL_NUDGE_MAX || seen.nudgeUntil > now) return null;
      const codes = accounts.filter(a => a.secret).length;
      // Use a count-agnostic subtitle when there are no codes (notes-only vault).
      return { kind: 'nudge', codes, signedIn: false, returning: true, email: lastSignedInEmail };
    }
    // Older installs can have trial history without a remembered email.
    if (trial?.endsAt) return null;
  }

  // ── Trial banners: only shown while signed in ─────────────────────────────
  if (d.cloudSession) {
    if (trial?.active && trial.endsAt) {
      const left = trialDaysLeft(trial.endsAt);
      if (left > TRIAL_ENDING_DAYS) return null;
      // Hideable for a day, except on the last one.
      if (left > 1 && seen.endingUntil > now) return null;
      return { kind: 'ending', left, endsAt: trial.endsAt };
    }
    if (trial?.endsAt && (d.userPlan ?? 'free') === 'free') {
      const ended = Date.parse(trial.endsAt);
      if (ended > now || seen.endedDismissed || now - ended > TRIAL_ENDED_BANNER_DAYS * DAY_MS) return null;
      return { kind: 'ended' };
    }
  }

  if (d.trialUsedHere || (seen.nudgeDismissals ?? 0) >= TRIAL_NUDGE_MAX || seen.nudgeUntil > now) return null;
  const codes = accounts.filter(a => a.secret).length;
  if (codes < TRIAL_NUDGE_MIN_CODES) return null;
  if (d.cloudSession) {
    if ((d.userPlan ?? 'free') !== 'free' || !trial?.available) return null;
  } else if (!(await CloudSync.trialOffered())) return null;
  return { kind: 'nudge', codes, signedIn: !!d.cloudSession, returning: false };
}

async function setTrialBanner(patch) {
  const { trialBanner = {} } = await chrome.storage.local.get('trialBanner');
  await chrome.storage.local.set({ trialBanner: { ...trialBanner, ...patch } });
}

const HB_ICONS = {
  fresh:  '<path d="M12 9v4M12 17h.01M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/>',
  key:    '<circle cx="7.5" cy="15.5" r="4.5"/><path d="M10.7 12.3 20 3M16 7l3 3"/>',
  nudge:  '<path d="M17.5 19a4.5 4.5 0 1 0-1.4-8.8A6 6 0 0 0 4.5 12 3.5 3.5 0 0 0 6 19z"/>',
  ending: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  ended:  '<rect x="6" y="5" width="4" height="14" rx="1"/><rect x="14" y="5" width="4" height="14" rx="1"/>',
};

let _bannerRender = 0;
// Emailed codes waiting here (background.js): read from a webmail tab and
// given to no page, or a page's that wasn't filled. Pages can't read them.
async function renderMailCode() {
  const el = document.getElementById('home-mail-code');
  const { webmailOffers = {} } = await chrome.storage.session.get('webmailOffers');
  const live = Object.entries(webmailOffers).filter(([, o]) => o.expiresAt > Date.now()).sort((a, b) => b[1].expiresAt - a[1].expiresAt);
  el.hidden = !live.length;
  el.replaceChildren(...live.map(([key, o]) => mailCodeRow(key, o)));
}
function mailCodeRow(key, offer) {
  const row = document.createElement('div');
  row.className = 'home-banner calm';
  const text = document.createElement('span');
  text.className = 'hb-text';
  const code = document.createElement('b');
  code.textContent = `Email code: ${offer.code}`;
  const from = document.createElement('span');
  from.style.overflowWrap = 'anywhere';
  from.textContent = offer.from ? `Sent by ${offer.from}. Use it only to sign in there.`
    : offer.site ? `For ${offer.site}. Use it only where you asked for it.` : 'Use it only where you asked for it.';
  text.append(code, from);
  const copy = document.createElement('button');
  copy.type = 'button';
  copy.className = 'hb-go';
  copy.textContent = 'Copy';
  copy.addEventListener('click', async () => {
    await navigator.clipboard.writeText(offer.code);
    copy.textContent = 'Copied';
    setTimeout(() => chrome.runtime.sendMessage({ action: 'dropEmailCode', key, code: offer.code, expiresAt: offer.expiresAt }), 1000);
  });
  row.append(text, copy);
  return row;
}
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'session' && changes.webmailOffers) renderMailCode();
});
renderMailCode();

async function renderHomeBanner() {
  const el = document.getElementById('home-banner');
  if (!el) return;
  const run = ++_bannerRender;
  let b = null;
  try {
    b = (await CloudSync.startFreshPending()) ? { kind: 'fresh' } : await homeBanner();
  } catch { /* storage / network: no banner */ }
  if (run !== _bannerRender) return; // a newer render started meanwhile
  if (!b) { el.hidden = true; el.replaceChildren(); return; }

  const items = accounts.length + otherItems.length;
  const copy = {
    fresh: {
      tone: 'warn', title: "Start fresh isn't finished",
      sub: 'The data on the server is only partly replaced. Your items here are safe.',
      go: 'Open Sync', x: null,
    },
    key: {
      tone: 'warn', title: 'Check your recovery key',
      sub: 'Without a copy, a lost browser or password can mean a lost vault.',
      go: 'Check now', x: 'Not now',
    },
    nudge: b.returning
      ? {
          tone: '', title: 'Sign back in to sync',
          sub: b.codes > 0
            ? `Your ${b.codes} code${b.codes !== 1 ? 's are' : ' is'} saved here. Sign in as ${b.email} to sync again.`
            : `Your items are saved here. Sign in as ${b.email} to sync again.`,
          go: 'Sign in', x: 'Not now',
        }
      : {
          tone: '', title: `Your ${b.codes} codes live only in this browser`,
          sub: 'Lose it and you lose them. Sync free for 30 days, no card.',
          go: 'Try sync free', x: 'Not now',
        },
    ending: {
      tone: 'warn',
      title: b.left <= 1 ? 'Your trial ends within a day' : `Your trial ends in ${b.left} days`,
      sub: b.endsAt ? `On ${trialDate(b.endsAt)} sync pauses and AI agents get 10 uses a month. Your items stay on this device.` : '',
      go: 'Keep Personal', x: b.left > 1 ? 'Later' : null,
    },
    ended: {
      tone: 'calm', title: 'Your trial ended. Sync is paused.',
      sub: `Your ${items} ${items === 1 ? 'item is' : 'items are'} safe on this device. Subscribe to sync again.`,
      go: 'Subscribe', x: 'Dismiss',
    },
  }[b.kind];

  el.className = `home-banner ${copy.tone}`.trim();
  el.innerHTML = `
    <span class="hb-ic"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${HB_ICONS[b.kind]}</svg></span>
    <span class="hb-text"><b></b><span></span></span>
    <button type="button" class="hb-go"></button>
    ${copy.x ? '<button type="button" class="hb-x"></button>' : ''}`;
  el.querySelector('.hb-text b').textContent = copy.title;
  el.querySelector('.hb-text span').textContent = copy.sub;
  const go = el.querySelector('.hb-go');
  go.textContent = copy.go;
  if (copy.x) el.querySelector('.hb-x').textContent = copy.x;
  el.hidden = false;

  go.onclick = async () => {
    if (b.kind === 'fresh') { showView('sync'); return; }
    if (b.kind === 'key') {
      // The screen shows the key: the password first, as in Settings.
      if (await askMasterPassword('Enter your master password to see your recovery key.') && !_popupLocked) await openRecoveryKit();
      return;
    }
    if (b.kind !== 'nudge') { chrome.tabs.create({ url: billingUrl() }); return; }
    await setTrialBanner({ nudgeUntil: Date.now() + DAY_MS });
    if (b.returning) {
      // Reconnect: just go to the Sync tab, don't offer the trial pitch.
      showView('sync');
      return;
    }
    // Signed in: start trial here. Otherwise the Sign in view.
    if (b.signedIn) {
      go.disabled = true;
      try { await CloudSync.startTrial(); } catch (e) { setStatus(e.message, false); }
    }
    showView('sync');
  };
  el.querySelector('.hb-x')?.addEventListener('click', async () => {
    if (b.kind === 'key') {
      await VaultLock.postponeRecoveryKeyCheck(KEY_SNOOZE_DAYS);
    } else if (b.kind === 'nudge') {
      const { trialBanner = {} } = await chrome.storage.local.get('trialBanner');
      await setTrialBanner({
        nudgeDismissals: (trialBanner.nudgeDismissals ?? 0) + 1,
        nudgeUntil: Date.now() + TRIAL_NUDGE_SNOOZE_DAYS * DAY_MS,
      });
    } else if (b.kind === 'ending') {
      await setTrialBanner({ endingUntil: Date.now() + DAY_MS });
    } else {
      await setTrialBanner({ endedDismissed: true });
    }
    renderHomeBanner();
  });
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && ['pendingStartFresh', 'userTrial', 'userPlan', 'cloudSession', 'recoveryKeyAcknowledged', 'recoveryKeyChecked', 'recoveryKeyRemindAt'].some(k => k in changes)) renderHomeBanner();
});

// Sync view, Free plan: start the trial, or say it ended.
function renderFreeTrial(trial) {
  const offer = document.getElementById('sv-free-trial');
  const ended = document.getElementById('sv-free-trial-ended');
  const upgrade = document.getElementById('link-upgrade');
  offer.hidden = !trial?.available;
  document.getElementById('trial-err').textContent = '';
  const over = trial?.endsAt && !trial.active && Date.parse(trial.endsAt) <= Date.now();
  ended.hidden = !over;
  if (over) ended.textContent = `Your Personal trial ended on ${trialDate(trial.endsAt)}. Everything you saved is still on this device; subscribe to sync it again.`;
  // With the trial on offer, subscribing right away is the second choice.
  upgrade.textContent = trial?.available ? 'Or subscribe to Personal' : 'Upgrade to Personal';
  upgrade.className = trial?.available ? 'btn-sync-ghost' : 'btn-sync-primary';
}

// Sync view, during the trial: days left.
function renderTrialCard(trial) {
  const card = document.getElementById('sync-trial');
  card.hidden = !(trial?.active && trial.endsAt);
  if (card.hidden) return;
  const left = trialDaysLeft(trial.endsAt);
  document.getElementById('sync-trial-left').textContent = `${left} of ${TRIAL_DAYS} days left`;
  document.getElementById('sync-trial-bar').style.width = `${Math.min(100, Math.round(left / TRIAL_DAYS * 100))}%`;
  document.getElementById('sync-trial-note').textContent =
    `Ends ${trialDate(trial.endsAt)}. No card on file, so nothing is charged. After that you go back to Free and everything stays on your devices.`;
}

document.getElementById('btn-start-trial').addEventListener('click', async e => {
  const btn = e.currentTarget;
  btn.disabled = true;
  btn.textContent = 'Starting…';
  try {
    await CloudSync.startTrial();
    await renderSyncPanel(); // Personal now: on to the recovery key / sync
  } catch (err) {
    document.getElementById('trial-err').textContent = err.message;
  } finally {
    btn.disabled = false;
    btn.textContent = 'Start free trial';
  }
});

// ── Sign in with a code by email ──────────────────────────────────────────────
// The popup closes while the user reads the email, so the address waiting for
// its code is kept in session storage (10 min) and the code step comes back.

const EMAIL_SIGNIN_MS = 10 * 60e3;

const bgAsk = msg => new Promise((resolve, reject) => {
  chrome.runtime.sendMessage(msg, res => {
    if (chrome.runtime.lastError) { reject(new Error(chrome.runtime.lastError.message)); return; }
    if (res?.ok) resolve(res);
    else reject(new Error(res?.error ?? 'Something went wrong. Try again.'));
  });
});

// Personalises the signed-out view when we recognise a returning user:
// we know their email from the last session and/or they already have items.
async function renderSignedOutContext() {
  const stored = await chrome.storage.local.get(['vaultOwner', 'lastSignedInEmail', 'trialUsedHere', 'signOutReason']);
  // The vault's account, not just the last one that signed in here.
  const email = stored.vaultOwner?.email || stored.lastSignedInEmail || null;

  // Count personal vault items without decrypting: every `vi:` key in
  // chrome.storage.local is an encrypted record (tombstones are `vt:`).
  // This counts all item types, not just logins, and requires no vault key.
  let itemCount = 0;
  try {
    const all = await chrome.storage.local.get(null);
    itemCount = Object.keys(all).filter(k => k.startsWith('vi:')).length;
  } catch { /* storage unavailable: leave at 0 */ }

  const returning = email || itemCount > 0;
  document.getElementById('signin-returning').hidden = !returning;
  document.getElementById('signin-new').hidden = returning;

  if (returning) {
    // Reason-aware heading
    const reason = stored.signOutReason;
    const heading = reason === 'expired'
      ? 'Your session expired'
      : reason === 'signed-out'
        ? 'You signed out'
        : 'You\'re signed out';
    document.getElementById('signin-returning-heading').textContent = heading;

    // Build a contextual description
    let desc = '';
    if (itemCount > 0 && email) {
      desc = `Your ${itemCount} item${itemCount !== 1 ? 's' : ''} are still on this browser. Sign in as ${email} to sync again.`;
    } else if (itemCount > 0) {
      desc = `Your ${itemCount} item${itemCount !== 1 ? 's' : ''} are still on this browser. Sign in to sync again.`;
    } else if (email) {
      desc = `Sign in as ${email} to sync your accounts.`;
    }
    document.getElementById('signin-returning-desc').textContent = desc;

    // Pre-fill the email field if no code is pending (don’t overwrite a typed address)
    const emailInput = document.getElementById('signin-email');
    if (email && (!emailInput.value || emailInput.value === stored.lastSignedInEmail)) emailInput.value = email;
  }

  // Show the trial hint only to new users (no previous session, no trial used)
  // and only when the server is running a trial offer.
  const trialUsed = !!stored.trialUsedHere;
  if (!trialUsed && !email) {
    CloudSync.trialOffered().then(on => { document.getElementById('signin-trial-hint').hidden = !on; });
  } else {
    document.getElementById('signin-trial-hint').hidden = true;
  }
}

async function pendingEmailSignIn() {
  const { emailSignIn } = await chrome.storage.session.get('emailSignIn');
  return emailSignIn && Date.now() - emailSignIn.at < EMAIL_SIGNIN_MS ? emailSignIn : null;
}

async function showEmailSignInStep() {
  const pending = await pendingEmailSignIn();
  document.getElementById('email-signin-form').hidden = !!pending;
  document.getElementById('email-code-form').hidden = !pending;
  document.getElementById('signin-err').textContent = '';
  if (pending) {
    document.getElementById('signin-code-email').textContent = pending.email;
    document.getElementById('signin-code').focus();
  }
}

async function sendEmailCode(email, btn) {
  const err = document.getElementById('signin-err');
  err.textContent = '';
  btn.disabled = true;
  try {
    await bgAsk({ action: 'sendEmailCode', email }); // stores `emailSignIn`
    document.getElementById('signin-code').value = '';
    await showEmailSignInStep();
  } catch (e) {
    err.textContent = e.message;
  } finally {
    btn.disabled = false;
  }
}

document.getElementById('email-signin-form').addEventListener('submit', e => {
  e.preventDefault();
  const email = document.getElementById('signin-email').value.trim();
  if (email) sendEmailCode(email, document.getElementById('btn-email-code'));
});

document.getElementById('email-code-form').addEventListener('submit', async e => {
  e.preventDefault();
  const pending = await pendingEmailSignIn();
  if (!pending) { await showEmailSignInStep(); return; }
  const btn = document.getElementById('btn-verify-code');
  const err = document.getElementById('signin-err');
  err.textContent = '';
  btn.disabled = true;
  btn.textContent = 'Signing in…';
  try {
    const { session } = await bgAsk({ action: 'verifyEmailCode', email: pending.email, code: document.getElementById('signin-code').value });
    await chrome.storage.session.remove('emailSignIn');
    SupabaseAuth.cacheSession(session); // avoid storage propagation race before syncUser
    // Signed in from here on: a failed account refresh is retried by the
    // Sync view (it calls sync-user again), never by asking for a new code.
    try { await CloudSync.syncUser(); } catch (e) { console.error('syncUser:', e); }
    await renderSyncPanel();
  } catch (ex) {
    err.textContent = ex.message;
  } finally {
    btn.disabled = false;
    btn.textContent = 'Sign in';
  }
});

document.getElementById('btn-code-resend').addEventListener('click', async e => {
  const pending = await pendingEmailSignIn();
  if (pending) sendEmailCode(pending.email, e.currentTarget);
  else showEmailSignInStep();
});

document.getElementById('btn-code-other').addEventListener('click', async () => {
  await chrome.storage.session.remove('emailSignIn');
  await showEmailSignInStep();
  document.getElementById('signin-email').focus();
});

let _syncInProgress = false;
// After a sync changed the vault: reload the list, rebuild the locked-vault
// index (pulled URLs/names/deletions), and redraw.
async function reloadFromVault(key) {
  accounts = await VaultAccounts.load(key);
  _loadedIds = new Set(accounts.map(a => a._id));
  otherItems = await VaultAccounts.loadOthers(key);
  activeIndex = Math.min(activeIndex, Math.max(accounts.length - 1, 0));
  await VaultAccounts.writeIndex((await VaultStore.readAll(key)).items);
  refreshAccountsUI();
  requestIcons();
  startTimer();
}

// The v1 view of the vault for 1.x devices: written when it no longer matches
// what this device last exported (or a 1.x device just changed it). Accounts
// that left the vault since the last export get v1 tombstones (keyed by name),
// or a 1.x device would push them back.
const { v1Exportable, v1Snapshot } = VaultSync;
// Returns false when the server kept a newer blob instead (written meanwhile
// by another device): nothing is recorded, so the caller merges it and retries.
async function exportV1Blob(serverMeta, fromV1Device, account) {
  const { v1Export } = await chrome.storage.local.get('v1Export');
  const exported = v1Exportable(accounts);
  const snapshot = await v1Snapshot(exported);
  // The server keeps the blob with the newest timestamp: stamp the export
  // after the one it holds, so a clock behind another device's still wins.
  const serverMs = serverMeta?.updatedAt ? Date.parse(serverMeta.updatedAt) : NaN;
  const now = new Date(Math.max(Date.now(), Number.isNaN(serverMs) ? 0 : serverMs + 1)).toISOString();
  await CloudSync.assertAccount(account);
  if (!fromV1Device && serverMeta && v1Export?.snapshot === snapshot) {
    // Up to date (possibly written by another 2.0 device): nothing to upload.
    if (lastSyncedAt === null || serverMeta.updatedAt > lastSyncedAt) await writeLastSyncedAt(serverMeta.updatedAt);
    return true;
  }
  const current = new Set(exported.map(a => a.name));
  for (const name of v1Export?.names || []) {
    if (!current.has(name)) tombstones[name] = now;
  }
  for (const name of current) delete tombstones[name];
  await saveTombstones();
  const res = await CloudSync.push(exported, tombstones, now, 'v2', account);
  if (res?.conflict) return false;
  await CloudSync.assertAccount(account);
  await chrome.storage.local.set({ v1Export: { snapshot, names: [...current] } });
  await writeLastSyncedAt(now);
  return true;
}

// One pass of the v1 transition: merge a blob from a 1.x device, then export.
// `account`: whose blob it is; nothing is written once another one is signed in.
const syncV1Blob = (key, account) => VaultSync.normally(async () => syncV1BlobNow(key, account ?? await CloudSync.currentAccount()));
async function syncV1BlobNow(key, account) {
  const serverMeta = await CloudSync.getServerMeta(account);
  const restoring = await unfinishedRestore();
  await CloudSync.assertAccount(account);
  if (serverMeta?.unreadable) {
    if (restoring) await chrome.storage.local.remove(RESTORE_UNFINISHED);
    return { serverMeta, exported: true };
  }
  const fromV1Device = !!serverMeta && serverMeta.writer !== 'v2' &&
    (restoring || lastSyncedAt === null || serverMeta.updatedAt > lastSyncedAt);
  // A restore keeps the blob's name tombstones, not this browser's v1 ones.
  // (Items deleted here while signed out keep their `vt:` tombstone, which
  // VaultSync uploads: the user deleted those.)
  if (restoring) {
    tombstones = { ...(serverMeta?.tombstones || {}) };
    await saveTombstones();
  }
  // A restore that left items unread: the blob may hold the last readable copy
  // of their codes, and the export below would write it away. Recovered first,
  // whoever wrote it.
  const unread = restoring && !!serverMeta &&
    Object.keys((await chrome.storage.local.get(VaultSync.STATE))[VaultSync.STATE]?.unread ?? {}).length > 0;
  if (restoring && (fromV1Device || unread)) {
    // From a 2.0 device's blob only what couldn't be read: anything else it
    // lacks here was deleted or changed since it was written.
    const missing = (await chrome.storage.local.get(VaultSync.STATE))[VaultSync.STATE]?.unread ?? {};
    const lost = fromV1Device ? serverMeta.accounts : serverMeta.accounts.filter(a => !a._id || missing[a._id] !== undefined);
    await CloudSync.assertAccount(account);
    await VaultAccounts.addMissing(v1Exportable(lost), key, { tombstones, deletedIds: restoring.deleted });
    Object.assign(_idRemaps, (await VaultSync.sync(key, { onlyIfOn: true, account })).remapped);
    await reloadFromVault(key);
  } else if (fromV1Device) {
    // Entries without a secret in the blob are password-only logins an
    // earlier 2.0 export sent; they're not 1.x accounts.
    const passwordOnly = accounts.filter(a => !a.secret);
    const { accounts: merged, tombstones: mergedTombs } = CloudSync.mergeWithTombstones(
      v1Exportable(accounts), tombstones, v1Exportable(serverMeta.accounts), serverMeta.tombstones, lastSyncedAt
    );
    await CloudSync.assertAccount(account);
    accounts   = [...merged, ...passwordOnly];
    tombstones = mergedTombs;
    await saveState();
    await saveTombstones();
    Object.assign(_idRemaps, (await VaultSync.sync(key, { onlyIfOn: true, account })).remapped); // so the 1.x edits reach other 2.0 devices too
    await reloadFromVault(key);
  }
  const exported = await exportV1Blob(serverMeta, fromV1Device, account);
  if (restoring && exported) await chrome.storage.local.remove(RESTORE_UNFINISHED);
  return { serverMeta, exported };
}

// AI agents' copies follow the vault (agents.js): after a save, a sync, and
// when the popup opens unlocked. Best effort: the next pass retries.
async function refreshAgentCopies() {
  try {
    const key = await VaultKeys.getKey();
    if (key) await Agents.syncCopies(key);
  } catch { /* offline, signed out */ }
}

async function doSync() {
  if (_syncInProgress) return;
  _syncInProgress = true;
  syncSetStatus('syncing', 'Syncing…');
  let account = null; // the whole pass is this sign-in's
  try {
    account = await CloudSync.currentAccount();
    if (!(await wholeCopy())) _firstPulling = true;
    // 2.0: the vault syncs item by item (/vault/items); the v1 blob only keeps
    // 1.x devices in step during the transition. Blobs written by 2.0 devices
    // carry writer 'v2' and are ignored here (their items already arrived);
    // only a blob from a 1.x device is merged in.
    // Sync may have been turned off since this view was drawn.
    if (!(await CloudSync.isSyncEnabled())) { await renderSyncPanel(); return; }
    const key = await VaultKeys.getKey();
    if (!key) throw new Error('vault is locked');
    Object.assign(_idRemaps, (await VaultSync.sync(key, { onlyIfOn: true, account })).remapped);
    await reloadFromVault(key);
    // My shared items: editors' changes in, fresh copies out.
    if (_teamPlan && await VaultShares.syncOwner(key, account).catch(() => 0)) await reloadFromVault(key);
    refreshAgentCopies();

    let { serverMeta, exported } = await syncV1Blob(key, account);
    // Refused: a blob written meanwhile by another device. Merge it and export
    // again, once; past that the next sync picks it up.
    if (!exported) ({ serverMeta } = await syncV1Blob(key, account));

    if (serverMeta?.command) {
      await CloudSync.executeCommand(serverMeta.command);
      await renderSyncPanel();
      return;
    }

    await syncSetDone('ok', `Synced · ${new Date().toLocaleTimeString()}`);
    runRecovery();
  } catch (e) {
    const msg = e.message ?? 'Sync failed';
    // 'Not signed in': getAccessToken returned null (session already gone).
    // A 401 from the API: the server rejected our token (revoked/expired).
    // Both are permanent — clear the dead session and go back to sign-in.
    // Transient failures (network, 5xx) throw 'Could not reach the auth server'
    // and must NOT clear the session; show the error so the user can retry.
    if (/not signed in/i.test(msg)) {
      _syncInProgress = false;
      await SupabaseAuth.clearExpiredSession(account);
      await renderSyncPanel();
      return;
    }
    if (/\b401\b/.test(msg)) {
      _syncInProgress = false;
      await SupabaseAuth.clearExpiredSession(account);
      await renderSyncPanel();
      return;
    }
    // Not this account's vault: the view asks.
    if (e.ownership) { await renderSyncPanel(); return; }
    await showSyncError(e);
  } finally {
    syncDone();
  }
}

// Home may be waiting for the first copy of the vault.
function syncDone() {
  _syncInProgress = false;
  _firstPulling = false;
  if (_emptyState?.getting && ownEmpty()) decideHomeEmpty();
}

// Sign-in button
document.getElementById('btn-google-signin').addEventListener('click', async e => {
  const btn = e.currentTarget;
  btn.disabled = true;
  btn.textContent = 'Signing in…';
  try {
    const session = await new Promise((resolve, reject) => {
      chrome.runtime.sendMessage({ action: 'signInWithGoogle' }, response => {
        if (chrome.runtime.lastError) { reject(new Error(chrome.runtime.lastError.message)); return; }
        if (response?.ok) resolve(response.session);
        else reject(new Error(response?.error ?? 'Sign in failed'));
      });
    });
    SupabaseAuth.cacheSession(session); // avoid storage propagation race before syncUser
    await CloudSync.syncUser();
    await renderSyncPanel();
  } catch (err) {
    btn.disabled = false;
    btn.innerHTML = '<svg width="16" height="16" viewBox="0 0 48 48"><path fill="#EA4335" d="M24 9.5c3.5 0 6.6 1.2 9 3.2l6.7-6.7C35.7 2.5 30.2 0 24 0 14.6 0 6.6 5.4 2.6 13.3l7.8 6C12.4 13.1 17.8 9.5 24 9.5z"/><path fill="#4285F4" d="M46.6 24.5c0-1.6-.1-3.1-.4-4.5H24v8.5h12.7c-.5 2.8-2.1 5.2-4.5 6.8l7 5.4c4.1-3.8 6.4-9.4 6.4-16.2z"/><path fill="#FBBC05" d="M10.4 28.7A14.5 14.5 0 0 1 9.5 24c0-1.6.3-3.2.8-4.7l-7.8-6A23.9 23.9 0 0 0 0 24c0 3.9.9 7.5 2.6 10.7l7.8-6z"/><path fill="#34A853" d="M24 48c6.2 0 11.4-2 15.2-5.5l-7-5.4c-2 1.4-4.6 2.2-8.2 2.2-6.2 0-11.5-3.7-13.5-9.1l-7.8 6C6.6 42.6 14.6 48 24 48z"/></svg> Continue with Google';
    console.error('Sign in error:', err);
  }
});

// Recovery key: reveal/hide toggle
document.getElementById('btn-reveal-synckey').addEventListener('click', () => {
  _syncKeyRevealed = !_syncKeyRevealed;
  document.getElementById('sync-key-display').textContent = _syncKeyRevealed
    ? _currentSyncKey
    : '•'.repeat(_currentSyncKey.length);
  document.getElementById('btn-reveal-synckey').textContent = _syncKeyRevealed ? 'Hide key' : 'Show key';
});

// New key: copy
document.getElementById('btn-copy-synckey').addEventListener('click', async () => {
  await clipboardWrite(_currentSyncKey).catch(() => {});
  document.getElementById('btn-copy-synckey').textContent = 'Copied!';
  setTimeout(() => {
    document.getElementById('btn-copy-synckey').textContent = 'Copy key';
  }, 1500);
});

// New key: confirm saved
let _startFresh = false;
// sv-newkey shows a key either to enable sync or just to see it ("Show
// recovery key"), where the button goes back.
let _showingKey = false;
function setNewKeyMode(showing) {
  _showingKey = showing;
  document.getElementById('btn-confirm-newkey').textContent = showing ? 'Back to sync' : "I've saved it — Enable sync";
  document.getElementById('btn-check-synckey').hidden = !showing;
}
let _enablingSync = false;
document.getElementById('btn-confirm-newkey').addEventListener('click', async () => {
  const enabling = !_showingKey;
  // What was asked for, as of the click: navigating meanwhile resets _startFresh.
  const startFresh = (enabling && _startFresh) || null;
  if (enabling) {
    if (_enablingSync) return;
    _enablingSync = true;
  }
  try { await confirmNewKey(enabling, startFresh); }
  finally { if (enabling) _enablingSync = false; }
});

async function confirmNewKey(enabling, startFresh) {
  const choosing = enabling ? newKeyRecoveryChoice() : null;
  const takeOver = _takeOver;
  // The key "Start fresh" was confirmed with: another one by the end of the
  // check cancels it.
  // First: from here on (and since it was chosen) turning sync off anywhere
  // cancels it.
  const intent = startFresh ? await CloudSync.newStartFreshIntent(startFresh) : null;
  const confirmedKey = startFresh ? await VaultKeys.getKey() : null;
  // A copy nobody checked: check it (or put it off) before sync turns on.
  if (enabling && !(await VaultLock.isRecoveryKeyChecked()) && !(await openRecoveryKit({ step: 'check' }))) return;
  const recovery = await choosing;
  setNewKeyMode(false);
  syncShowView('sv-active');
  syncSetStatus('syncing', 'Uploading…');
  // Until the server's data is replaced, no other sync of this popup reads it.
  if (startFresh) _syncInProgress = true;
  try {
    if (startFresh) {
      // Replace the server's data (maybe under a lost key: never read or
      // merged) with this vault. Recorded first, so it's finished later if
      // this popup doesn't get there (vaultSync.js).
      try {
        await VaultSync.beginStartFresh(confirmedKey, startFresh.user, intent, takeOver);
      } catch (e) {
        // Nothing recorded: back to choosing, saying why (unless signing out,
        // which draws its own view).
        if (_stoppingSync) return;
        await renderSyncPanel();
        document.getElementById('sync-restore-err').textContent = e.message;
        setStatus(e.message, false);
        return;
      }
      _startFresh = false;
      _takeOver = null;
      await chrome.storage.local.set({ [RECOVERY_OFFER]: 'startfresh' });
      await applyRecoveryChoice(recovery);
      await CloudSync.syncUser();
      const done = await VaultSync.finishStartFresh(confirmedKey);
      Object.assign(_idRemaps, done?.remapped);
      // Gone without having finished: cancelled meanwhile.
      if (await CloudSync.isSyncEnabled()) {
        await syncSetDone('ok', 'Synced');
        await runRecovery();
        renderSyncRecovery();
      } else if (!_stoppingSync) await renderSyncPanel();
    } else {
      if (enabling) {
        await CloudSync.generateSyncKey({ takeOver });
        _takeOver = null;
        await applyRecoveryChoice(recovery);
      }
      await CloudSync.syncUser();
      await stampLocalChange(); // force initial push so other devices can detect existing sync
      await doSync();
    }
  } catch (e) {
    await showSyncError(e);
  } finally {
    if (startFresh) syncDone();
  }
}

async function showSyncError(e) {
  Object.assign(_idRemaps, e.remapped); // moved before it failed
  // A remote disconnect / erase ran: the view it leaves says so.
  if (e.remoteCommand) return renderSyncPanel();
  await renderStartFreshConfirm();
  syncSetStatus('error', await syncError(e.message ?? 'Sync failed'));
}

// A sync's error as the Sync view shows it.
async function syncError(message) {
  return (await CloudSync.startFreshPending())
    ? `Start fresh isn't finished (${message}). Press Sync now to try again.`
    : message;
}

// Restore: submit key
document.getElementById('btn-restore-key').addEventListener('click', async () => {
  const input = document.getElementById('sync-restore-input');
  const errEl = document.getElementById('sync-restore-err');
  const keyB64 = input.value.trim();
  const password = document.getElementById('sync-restore-password').value;
  errEl.textContent = '';
  if (_pendingRestore) { await finishRestore(); return; } // Try again: the key is in
  if (!keyB64) { errEl.textContent = 'Paste your recovery key.'; return; }
  if (!password) { errEl.textContent = 'Enter your master password.'; return; }
  await adoptRestoredKey(keyB64, password, { errEl });
});

// Makes a recovery key from this account this browser's, and brings its data
// down. `fromCopy`: it came out of the recovery copy, so it never reaches the
// page: no field holds it and no screen shows it. `op`: the restore under way
// (newRestoreOp): a lock, leaving the view or another sign-in abandons it.
// `transfer`: the key came with a one-time code (transferView.js), from that
// transfer; the server is told once everything is here.
async function adoptRestoredKey(keyB64, password, { errEl, fromCopy = false, op, transfer }) {
  op ??= await newRestoreOp();
  // Validate the key against the server's data before adopting it: adopting
  // re-wraps the local vault to this key, so a typo must never get that far.
  let found;
  try {
    found = await CloudSync.checkKey(keyB64);
  } catch {
    if (await restoreAlive(op)) errEl.textContent = "Couldn't check your key. Check your connection and try again.";
    return;
  }
  if (!(await restoreAlive(op))) return;
  if (found.blob === null && !found.items) {
    // Nothing on the server to decrypt, so the key can't be checked.
    errEl.textContent = 'There is no synced data to check this key against. Use "Start fresh" instead.';
    return;
  }
  // The key has to open something of the account's.
  if (found.blob !== true && found.items === found.unreadable) {
    errEl.textContent = transfer ? "That computer's key doesn't open your synced data. Use your recovery key."
      : fromCopy ? "This saved copy doesn't open your synced data. Use your recovery key."
        : 'Invalid key or decryption failed.';
    return;
  }
  // Only part of it: said before anything changes.
  if (found.blob === false || found.unreadable) {
    if (!(await confirmPartialRestore(found)) || !(await restoreAlive(op))) return;
  }
  // The vault may have locked (lock button, auto-lock) while the server
  // request was pending: then stop here instead of adopting the key.
  if ((await VaultLock.state()) !== 'unlocked') {
    document.getElementById('sync-restore-password').value = '';
    return;
  }
  const previousKey = await VaultKeys.getKey();
  if (!previousKey) return; // locked meanwhile: the lock screen is up
  // Taking the vault over with another key loses this one here, and the other
  // account may need it: only with a copy shown to be saved.
  if (_takeOver && keyB64 !== previousKey && !(await VaultLock.isRecoveryKeyChecked())) {
    await openRecoveryKit({ step: 'check' });
    if (!(await VaultLock.isRecoveryKeyChecked())) {
      errEl.textContent = "Restoring this key replaces the one on this browser, which the other account's data needs. Check your saved copy of it first, or press Cancel.";
      return;
    }
    if (!(await restoreAlive(op))) return;
  }
  _firstPulling = true; // before Home hears that sync is on
  _startFresh = false;
  const intent = await RecoveryCopy.intent();
  try {
    // `deleted`: items deleted here, whose tombstones the first sync drops.
    const deleted = Object.keys(await VaultStore.listTombstones());
    // One write: the key, sync on, and the mark that makes every sync merge as
    // a restore until it's done (closed at any point from here).
    await CloudSync.saveSyncKey(keyB64, password, {
      takeOver: _takeOver,
      guard: async () => { if (!(await restoreAlive(op))) throw new Error('restore abandoned'); },
      also: {
        v1Export: null, // an earlier account's export says nothing here
        [RESTORE_UNFINISHED]: { user: op.account?.user ?? null, deleted },
        // What the user was told stays as it is on the server (vaultSync.js).
        restoreUnreadable: { ids: found.unreadableIds ?? [], ...(found.blob === false ? { keepBlob: found.blobAt } : {}) },
      },
    });
  } catch (e) {
    _firstPulling = false;
    if (e.message !== 'restore abandoned') {
      errEl.textContent = e.message === 'wrong password' ? 'Incorrect master password.' : 'Could not save the key. Try again.';
    }
    return;
  }
  _takeOver = null;
  // Written: there's nothing left to cancel.
  document.getElementById('btn-restore-cancel').hidden = true;
  document.getElementById('sync-restore-password').value = '';
  document.getElementById('sync-restore-input').value = '';
  forgetRecoveryCopy();
  await chrome.storage.local.set({ [RECOVERY_OFFER]: 'restore' });
  // What was asked for before belongs to the key it was asked with.
  if (keyB64 === previousKey) await RecoveryCopy.bind(intent);
  else await RecoveryCopy.dropIntent();
  // The device key is now the restored one: record it right away, before any
  // network work that could fail, so the stale-Emergency-Kit warning can't be lost.
  const keyReplaced = keyB64 !== previousKey;
  if (keyReplaced) {
    await VaultLock.recoveryKeyReplaced();
    // Without the key on screen; Home asks in a few days.
    if (fromCopy) await VaultLock.postponeRecoveryKeyCheck(KEY_REMIND_DAYS);
  }
  _pendingRestore = { keyReplaced, fromCopy, account: op.account, transfer };
  await finishRestore();
}

// This popup's restore still to finish (the Try again button).
let _pendingRestore = null;

function restoreButton(label, disabled = false) {
  const btn = document.getElementById('btn-restore-key');
  btn.textContent = label;
  btn.disabled = disabled;
}

async function finishRestore() {
  const { keyReplaced, fromCopy, account, transfer } = _pendingRestore;
  const errEl = document.getElementById('sync-restore-err');
  errEl.textContent = '';
  restoreButton('Restoring…', true);
  _syncInProgress = true; // no other sync meanwhile
  _firstPulling = true;
  try {
    await CloudSync.onlyFor(account, downloadRestored);
  } catch {
    errEl.textContent = transfer ? 'The code worked. Check your connection and try again.'
      : 'Could not finish syncing. Your recovery key was accepted: check your connection and try again.';
    restoreButton('Try again');
    showRestoreMode();
    syncDone();
    return;
  }
  syncDone();
  _pendingRestore = null;
  if (transfer) KeyTransfer.done(transfer, account);
  restoreButton('Restore accounts');
  syncShowView('sv-active');
  // What the download itself left out, not what the check saw.
  const omitted = await restoreOmissions();
  if (omitted) syncSetStatus('error', omitted);
  else await syncSetDone('ok', 'Restored');
  await renderHeld();
  runRecovery();
  renderSyncRecovery();
  // Show the new key now if the vault is still unlocked; otherwise the
  // recorded change shows it after the next unlock.
  if (keyReplaced && !fromCopy && await showRecoveryKit(KEY_REPLACED_NOTE)) await releaseUnlocked();
}

// Every item of the account first (/vault/items), then the blob (syncV1Blob,
// as a restore): merged into an empty vault first, a 1.x blob's logins would be
// newer copies of the real items, without their passwords.
async function downloadRestored() {
  const key = await VaultKeys.getKey();
  if (!key) throw new Error('vault is locked');
  Object.assign(_idRemaps, (await VaultSync.sync(key, { onlyIfOn: true })).remapped);
  await reloadFromVault(key);
  let { exported } = await syncV1Blob(key);
  if (!exported) ({ exported } = await syncV1Blob(key)); // written meanwhile elsewhere
  if (!exported) throw new Error('the blob changed during the restore');
}

// Restore: start fresh (replaces server data, encrypted with this device's vault key)
document.getElementById('btn-overwrite-server').addEventListener('click', async () => {
  forgetRecoveryCopy(); // at the click: what follows asks the server first
  const newKey = await VaultKeys.init();
  if (!newKey) return; // locked meanwhile
  // The account it's chosen for: confirming it in another one, or after a
  // cancellation, does nothing.
  _startFresh = await CloudSync.chooseStartFresh();
  if (!_startFresh) { _startFresh = false; await renderSyncPanel(); return; }
  const account = document.getElementById('newkey-startfresh');
  account.textContent = `Start fresh replaces the server data of ${_startFresh.email || 'this account'}. ${await startFreshLoses()}`;
  account.hidden = false;
  setSyncKeyDisplay(newKey);
  syncShowView('sv-newkey');
  renderNewKeyRecovery();
});

// Sync now
document.getElementById('btn-sync-now').addEventListener('click', async () => {
  // The user asked: an unchecked vault is looked at again.
  if ((await CloudSync.standing()) === 'unverified') {
    await CloudSync.verifyOwner(await VaultKeys.getKey(), await CloudSync.currentAccount(), { force: true }).catch(() => {});
  }
  await doSync();
});

// Show recovery key
document.getElementById('btn-show-recovery').addEventListener('click', async () => {
  const key = await CloudSync.getSyncKey();
  if (!key) return;
  setSyncKeyDisplay(key);
  setNewKeyMode(true);
  syncShowView('sv-newkey');
});
document.getElementById('btn-check-synckey').addEventListener('click', () => openRecoveryKit());

// Sign out — free plan view (no sync key, no confirmation needed)
let _stopSyncMode = 'free';
let _stoppingSync = false; // the handlers below draw the view themselves
document.getElementById('btn-free-signout').addEventListener('click', async () => {
  _stoppingSync = true;
  try {
    await CloudSync.dropStartFreshIntent(); // one still waiting to start
    // Cancelled before any network: closing the popup meanwhile can't leave it on.
    if (await CloudSync.startFreshPending()) await CloudSync.deleteSyncKey();
    const owns = await ownsSync();
    const dropUpload = await KeyTransfer.take();
    await dropUpload();
    try { await CloudSync.leaveDevice() } catch (e) { console.error('leaveDevice:', e) }
    await SupabaseAuth.signOut();
    await chrome.storage.local.remove([...SIGNED_OUT_KEYS, ...(owns ? [...OWN_SIGNED_OUT_KEYS, RESTORE_UNFINISHED] : [])]);
    localChangedAt = null;
    lastSyncedAt   = null;
    tombstones     = {};
    await renderSyncPanel();
  } finally {
    _stoppingSync = false;
  }
});

// Stop syncing — active view (show confirmation)
document.getElementById('btn-cloud-signout').addEventListener('click', () => {
  _stopSyncMode = 'active';
  renderStopRecovery();
  syncShowView('sv-stop-confirm');
});

// Stop sync: cancel
document.getElementById('btn-cancel-stop-sync').addEventListener('click', async () => {
  // A failed "delete the copy" already turned sync off: show what is.
  if (_stopSyncMode === 'active' && !(await CloudSync.isSyncEnabled())) await renderSyncPanel();
  else syncShowView(_stopSyncMode === 'free' ? 'sv-free' : 'sv-active');
  await warnPendingRemoval();
});

// Stop sync: confirm
document.getElementById('btn-confirm-stop-sync').addEventListener('click', async () => {
  _stoppingSync = true;
  try {
    await CloudSync.dropStartFreshIntent(); // one still waiting to start
    // Off (and any "Start fresh" cancelled) before any network. Not for a
    // vault nobody has shown is this account's: what says whose it is stays.
    const owns = await ownsSync();
    const dropUpload = await KeyTransfer.take();
    if (_stopSyncMode === 'active') await CloudSync.deleteSyncKey({ keepTrace: !owns });
    await dropUpload(); // only now: the network never holds up turning sync off
    if (!(await settleCopyOnStop())) return;
    try { await CloudSync.leaveDevice() } catch (e) { console.error('leaveDevice:', e) }
    await SupabaseAuth.signOut();
    await chrome.storage.local.remove([...SIGNED_OUT_KEYS, ...(owns ? [...OWN_SIGNED_OUT_KEYS, RESTORE_UNFINISHED] : [])]);
    localChangedAt = null;
    lastSyncedAt   = null;
    tombstones     = {};
    document.querySelector('.kofi-footer').style.display = '';
    syncShowView('sv-signin');
    const btn = document.getElementById('btn-google-signin');
    btn.disabled = false;
    btn.innerHTML = '<svg width="16" height="16" viewBox="0 0 48 48"><path fill="#EA4335" d="M24 9.5c3.5 0 6.6 1.2 9 3.2l6.7-6.7C35.7 2.5 30.2 0 24 0 14.6 0 6.6 5.4 2.6 13.3l7.8 6C12.4 13.1 17.8 9.5 24 9.5z"/><path fill="#4285F4" d="M46.6 24.5c0-1.6-.1-3.1-.4-4.5H24v8.5h12.7c-.5 2.8-2.1 5.2-4.5 6.8l7 5.4c4.1-3.8 6.4-9.4 6.4-16.2z"/><path fill="#FBBC05" d="M10.4 28.7A14.5 14.5 0 0 1 9.5 24c0-1.6.3-3.2.8-4.7l-7.8-6A23.9 23.9 0 0 0 0 24c0 3.9.9 7.5 2.6 10.7l7.8-6z"/><path fill="#34A853" d="M24 48c6.2 0 11.4-2 15.2-5.5l-7-5.4c-2 1.4-4.6 2.2-8.2 2.2-6.2 0-11.5-3.7-13.5-9.1l-7.8 6C6.6 42.6 14.6 48 24 48z"/></svg> Continue with Google';
  } finally {
    _stoppingSync = false;
  }
});

// ── Ko-fi link ────────────────────────────────────────────────────────────────

document.getElementById('kofi-link').addEventListener('click', e => {
  e.preventDefault();
  setStatus('Thanks for the support! ☕');
  chrome.tabs.create({ url: 'https://ko-fi.com/carpedev' });
});

// ── Init ──────────────────────────────────────────────────────────────────────

// Full sync on popup open and on server-change notifications.
// Guards session + key so doSync is never called without credentials.
async function silentPullSync() {
  if (_syncInProgress) return;
  const account = await CloudSync.currentAccount();
  try {
    const session = await SupabaseAuth.getSession();
    if (!session) return;
    const syncKey = await CloudSync.getSyncKey();
    if (!syncKey) return;
    const { userPlan: plan } = await new Promise(r => chrome.storage.local.get('userPlan', r));
    if (!canSync(plan)) return;
    await doSync();
  } catch (e) {
    const msg = e?.message ?? '';
    if (/not signed in/i.test(msg) || /\b401\b/.test(msg)) {
      await SupabaseAuth.clearExpiredSession(account);
      await renderSyncPanel();
    }
    // transient errors (offline, 5xx) — ignore silently, session stays intact
  }
}

(async () => {
  // chrome.storage.local is the source of truth for the theme; the inline
  // <script> right after <body> already applied a localStorage-cached guess
  // so there's no flash — this just confirms it and keeps the cache in sync.
  chrome.storage.local.get('theme', d => applyTheme(d.theme || DEFAULT_THEME));

  // Opened for an AI agent waiting: by the card on a page (`agentsOpen`, set
  // by the background a moment ago) or in its own window (?view=agents).
  // Read before the unlock, which can take its time.
  const { agentsOpen, agentsOpenHelp } = await chrome.storage.session.get(['agentsOpen', 'agentsOpenHelp']);
  if (agentsOpen) chrome.storage.session.remove(['agentsOpen', 'agentsOpenHelp']);
  const fromAgentsCard = Date.now() - (agentsOpen || 0) < 30_000;
  const params = new URLSearchParams(location.search);
  const forAgents = params.get('view') === 'agents' || fromAgentsCard;
  const justAuthenticated = await initLock();
  // Unlocked elsewhere meanwhile: this window has nothing left to do.
  if (!justAuthenticated && UNLOCK_WINDOW && !_unlockFailed) { window.close(); return; }
  await loadState();
  if (forAgents) {
    // "Needs your help" is in Requests.
    if (params.get('help') === '1' || (fromAgentsCard && agentsOpenHelp)) _agentsSel = { kind: 'requests' };
    else if (fromAgentsCard) _agentsSel = { kind: 'waiting' };
    showView('agents');
  }
  await syncActiveIndexToUrl();
  // The user may have opened Accounts while the vault was still loading.
  refreshAccountsUI();
  const sharedLoad = refreshSharedItems(); // team collections: pulled in the background, list redrawn when they land
  requestIcons(); // resolve+cache site favicons, then re-render when ready
  startTimer();
  if (justAuthenticated && !_unlockFailed) tryAutoFillCurrentTab();
  chrome.storage.local.remove('pendingServerSync');
  // Keep the user row current (plan + team public key) on every open, so a
  // logged-in member can receive shares even before setting up personal sync.
  const userSync = (async () => {
    try { if (await SupabaseAuth.getSession()) await CloudSync.syncUser(); } catch { /* ignore */ }
    renderNotices(); // after sync-user, which may have joined a team
    refreshAgentCopies();
  })();
  const firstSync = silentPullSync(); // runs in the background
  const liveCodes = renderSharedCodes(); // team "Shared with you" section (no-op if not in a team)
  _homeReady = Promise.allSettled([sharedLoad, userSync, firstSync, liveCodes]);
  decideHomeEmpty();
  loadMySharedCodes().then(refreshSharedBadges); // "shared with team" badges (owner side)

  // If the user is logged in but has no local sync key, go to Sync automatically.
  // renderSyncPanel() will show the correct view (sv-restore, sv-newkey, or sv-free).
  (async () => {
    try {
      const session = await SupabaseAuth.getSession();
      if (!session) return;
      const syncKey = await CloudSync.getSyncKey();
      // Opened for an agent waiting: it stays on the Agents view.
      await CloudSync.settledStanding();
      if ((!syncKey || await CloudSync.ownerQuestion()) && !forAgents) showView('sync');
    } catch {}
  })();

  chrome.runtime.onMessage.addListener(msg => {
    if (msg.action === 'serverDataChanged') {
      // Logins the background's sync paired with their server twins: an open
      // editor's draft follows them (the old ids are already gone).
      if (msg.remapped) Object.assign(_idRemaps, msg.remapped);
      silentPullSync();
    }
  });
})();

// ── Share an account with the team (from the vault) ─────────────────────────────

// Re-renders the list rows (Home + Accounts) so a share/revoke's effect on the
// "shared" badge shows up immediately. Deliberately does NOT touch #acc-detail:
// renderAccDetail() would tear down and rebuild it under the share page or
// sheet a share/revoke handler may still be writing into mid-flow. The detail
// header's own badge catches up next time the row is (re)selected —
// renderAccDetail() always runs then anyway.
function refreshSharedBadges() {
  renderAccountBar();
  if (document.getElementById('settings-panel')?.style.display !== 'none') {
    rebuildAccountsDOM();
    applyVaultSearch(); // fresh rows start visible: re-apply the search/category filter
  }
}

// The Team view is teamView.js.

// ── Team shared codes ("Shared with you") ──────────────────────────────────────

const SVG_REFRESH = `<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><polyline points="21 3 21 9 15 9"/></svg>`;

let _sharedRefreshTimer = null;

// Startup, the 30s auto-refresh and any later call can overlap. Only the
// newest call may touch the DOM, so a slower stale one can't hide or
// overwrite the section after a newer one already rendered it.
let _sharedRenderSeq = 0;

async function renderSharedCodes() {
  if (typeof Sharing === 'undefined') return;
  const section = document.getElementById('shared-section');
  const list = document.getElementById('shared-list');
  if (!section || !list) return;
  const seq = ++_sharedRenderSeq;
  const stale = () => seq !== _sharedRenderSeq;

  let team, codes;
  const setLiveCodes = n => {
    if (_liveCodes === n) return;
    _liveCodes = n;
    renderAccountBar();
  };
  try {
    team = await Sharing.getMyTeam();
    if (stale()) return;
    // The Team tab is always there: without a team it says what Team does.
    if (!team || !team.id) { section.style.display = 'none'; setLiveCodes(0); return; }
    // Team name in the sync panel.
    const nameEl = document.getElementById('sync-team-name');
    if (nameEl && team.name) {
      nameEl.innerHTML = `👥 ${esc(team.name)} · <a href="${CONFIG.DASHBOARD_URL}/dashboard/team" target="_blank" style="color:var(--accent-2);text-decoration:none">Manage ↗</a>`;
      nameEl.style.display = '';
    }
    // Codes shared through a collection open with its key (loaded by refreshSharedItems).
    codes = await Sharing.getSharedCodes(team.id, cid => collections.find(c => c.id === cid)?.key || null);
  } catch { if (!stale()) { section.style.display = 'none'; setLiveCodes(0); } return; }
  if (stale()) return;

  setLiveCodes(codes.length);
  if (!codes.length) { section.style.display = 'none'; return; }

  // Notify on newly-shared codes (diff against the last known id set).
  try {
    const ids = codes.map(c => c.id).sort();
    const { knownSharedIds = [] } = await new Promise(r => chrome.storage.local.get('knownSharedIds', r));
    const fresh = ids.filter(id => !knownSharedIds.includes(id));
    if (fresh.length && knownSharedIds.length) {
      const c = codes.find(x => x.id === fresh[0]);
      setStatus(`📥 New shared code: ${c?.account_name ?? 'code'}`);
    }
    await new Promise(r => chrome.storage.local.set({ knownSharedIds: ids }, r));
  } catch { /* ignore */ }
  if (stale()) return;

  section.style.display = '';
  list.innerHTML = '';

  // Paints a row's code respecting the global obfuscate setting (data-code holds
  // the real value once fetched; Copy still works while hidden).
  const paint = (row) => {
    const code = row.dataset.code || '';
    const el = row.querySelector('.shared-code');
    el.textContent = !code ? '•••••' : (obfuscated ? '••• •••' : code.slice(0, 3) + ' ' + code.slice(3));
  };

  for (const c of codes) {
    const row = document.createElement('div');
    row.className = 'shared-row';
    const via = c.collection_id && collections.find(x => x.id === c.collection_id)?.name;
    const sub = [c.account_email, c.owner_email && '↗ ' + c.owner_email, via && `in ${via}`].filter(Boolean).join(' · ');
    row.innerHTML = `
      <span class="acc-av" style="background:${accentColor(c.account_name || '')}">${esc(nameInitials(c.account_name))}</span>
      <span class="shared-info">
        <span class="shared-name">${esc(c.account_name)}</span>
        <span class="shared-owner">${esc(sub || 'shared')}</span>
      </span>
      <span class="shared-code">•••••</span>
      <button class="shared-copy" title="Copy">Copy</button>
      <button class="shared-refresh" title="Refresh">${SVG_REFRESH}</button>`;

    // Passive display fetch — no reason → not audited.
    const fetchCode = async (reason) => {
      try {
        const code = await Sharing.requestTotp(team.id, c.id, c.k1, reason, c.collection_id, c.account);
        row.dataset.code = code || '';
        paint(row);
        return code;
      } catch { return null; }
    };
    row.querySelector('.shared-refresh').addEventListener('click', () => fetchCode('refresh'));
    row.querySelector('.shared-copy').addEventListener('click', async () => {
      const code = await fetchCode('copy'); // audited
      if (!code) { setStatus('Could not fetch code', false); return; }
      try { await clipboardWrite(code); setStatus('Copied!'); }
      catch { setStatus('Clipboard unavailable', false); }
    });
    list.appendChild(row);
    fetchCode(); // initial display, no audit
  }

  // Re-paint (not re-fetch) when the obfuscate toggle flips.
  _repaintSharedCodes = () => list.querySelectorAll('.shared-row').forEach(paint);

  // Auto-refresh every 30s on the TOTP boundary while the popup is open (no audit).
  clearInterval(_sharedRefreshTimer);
  _sharedRefreshTimer = setInterval(() => {
    if (Math.floor(Date.now() / 1000) % 30 === 0) renderSharedCodes();
  }, 1000);
}

let _repaintSharedCodes = null;
