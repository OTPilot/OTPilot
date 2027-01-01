'use strict';

// The popup's Agents view (2.1, docs/agents/plan.md).
// Three tabs:
// - Agents: the connected agents (a notice when something waits) → an agent
//   (what it can use; tapping an account opens its permissions in a sheet,
//   "+ Add account" another sheet) → its ⋯ menu (rename, add it to Claude
//   Code / Codex / Cursor / Pi, its activity, revoke).
// - Requests: "Needs your help" (sign-ins only the user can unblock, with the
//   steps), and what waits for an answer: a new agent (check its code), an
//   account request (which account, then what it can use), a use of an "ask
//   every time" account (answered in its row).
// - Activity: every agent's uses, or one agent's, ten at a time.
// Plus the editor's "AI agents" section. The logic is in agents.js; this
// file only renders. Loaded after popup.js (uses esc, setStatus, showView,
// noticeAgo, renderNotices, avatarHTML, copyText, clipboardWrite).

const AGENT_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="8" width="16" height="12" rx="3"/><path d="M12 8V4"/><circle cx="9" cy="14" r="1.2" fill="currentColor"/><circle cx="15" cy="14" r="1.2" fill="currentColor"/></svg>';
const AGENT_CONNECT_CMD = 'npx -y @otpilot/mcp@latest connect';
// How to add the MCP server to each agent (what `connect` prints, mcp/src/cli.ts).
const AGENT_SETUP = [
  ['Claude Code', 'In a terminal', 'claude mcp add --scope user otpilot -- npx -y @otpilot/mcp@latest'],
  ['Claude Desktop', 'In claude_desktop_config.json (Settings → Developer → Edit Config). If it already has "mcpServers", add only the "otpilot" entry inside it', '{ "mcpServers": { "otpilot": { "command": "npx", "args": ["-y", "@otpilot/mcp@latest"] } } }'],
  ['ChatGPT & Codex', 'In ~/.codex/config.toml, shared with the ChatGPT desktop app', '[mcp_servers.otpilot]\ncommand = "npx"\nargs = ["-y", "@otpilot/mcp@latest"]'],
  ['Cursor', 'In ~/.cursor/mcp.json. If it already has "mcpServers", add only the "otpilot" entry inside it', '{ "mcpServers": { "otpilot": { "command": "npx", "args": ["-y", "@otpilot/mcp@latest"] } } }'],
  ['Pi', 'In a terminal', 'pi mcp add otpilot -- npx -y @otpilot/mcp@latest'],
  ['Pi Roam', 'In a Private session’s Settings: + New → MCP server → Program on This device', 'npx -y @otpilot/mcp@latest',
    'Pi Roam is alpha and can be shared: whoever can message a session’s agents can have them use these accounts. Sessions are shared by default, so a Participant or higher on the project or Pi above can message them. Add the server to one session made Private first (Share → Private), with nobody else added; Admins from above can still get in. Don’t add it in Global, in the Pi’s own ~/.config/pi/server/<name>/mcp.json (Global too), or in ~/.config/pi/mcp.json, which sessions working on that computer read unless it’s switched off.'],
];
const AGENT_DURATIONS = [
  ['', 'Until I revoke'],
  ['1h', '1 hour'],
  ['1d', '1 day'],
  ['7d', '1 week'],
];
const AGENT_ACTIONS = { browser_login: 'Signed in to', login_attempt: 'Tried to sign in to', run: 'Ran a command with', totp: 'Got a 2FA code for' };

const AG_SVG = p => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${p}</svg>`;
const AG_I = {
  chev: AG_SVG('<path d="M9 18l6-6-6-6"/>'),
  back: AG_SVG('<path d="M15 18l-6-6 6-6"/>'),
  dots: AG_SVG('<circle cx="5" cy="12" r="1.3" fill="currentColor"/><circle cx="12" cy="12" r="1.3" fill="currentColor"/><circle cx="19" cy="12" r="1.3" fill="currentColor"/>'),
  plus: AG_SVG('<path d="M12 5v14M5 12h14"/>'),
  x: AG_SVG('<path d="M18 6L6 18M6 6l12 12"/>'),
  check: AG_SVG('<path d="M20 6L9 17l-5-5"/>'),
  copy: AG_SVG('<rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/>'),
  trash: AG_SVG('<path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6"/>'),
  edit: AG_SVG('<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/>'),
  terminal: AG_SVG('<rect x="2" y="4" width="20" height="16" rx="2"/><path d="M6 9l3 3-3 3M12 15h5"/>'),
  pulse: AG_SVG('<path d="M22 12h-4l-3 9L9 3l-3 9H2"/>'),
  shield: AG_SVG('<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>'),
  signin: AG_SVG('<path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4"/><path d="M10 17l5-5-5-5"/><path d="M15 12H3"/>'),
  run: AG_SVG('<path d="M4 17l6-6-6-6"/><path d="M12 19h8"/>'),
  lock: AG_SVG('<rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>'),
  warn: AG_SVG('<path d="M10.3 3.9L1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/><path d="M12 9v4M12 17h.01"/>'),
  globe: AG_SVG('<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/>'),
  key: AG_SVG('<circle cx="8" cy="15" r="4"/><path d="M10.8 12.2L20 3M16 7l3 3"/>'),
};
const ACTION_STYLE = { browser_login: ['in', AG_I.signin], login_attempt: ['bad', AG_I.warn], run: ['run', AG_I.run], totp: ['k2', AG_I.lock] };

let _agentsData = null;     // last Agents.list()
let _agentsItems = [];      // vault items (decrypted) for names and pickers
// The stuck sign-ins of a list (loginActivity.js), kept on it as `help`.
const agentsHelp = () => _agentsData?.help || [];
// Where the view is: { kind: 'agents' | 'agent' | 'setup' | 'requests' |
// 'request' | 'activity' | 'connect' | 'waiting', id?, agent? }. 'waiting'
// (the bell's Review) opens the only thing waiting, else Requests.
let _agentsSel = null;

const agentAv = (pending, lg) => `<span class="ag-av${pending ? ' pending' : ''}${lg ? ' lg' : ''}">${AGENT_ICON}</span>`;
// A request's own icon, so asking for an account and asking to add a site to
// one never look alike: `use` (a key), `site` (a globe).
const requestAv = (kind, lg) => `<span class="ag-av pending ag-req-av${lg ? ' lg' : ''}" data-ico="${kind}">${kind === 'site' ? AG_I.globe : AG_I.key}</span>`;
const agentById = id => _agentsData?.agents.find(a => a.id === id);
// A grant as a row showed it, frozen: what that row's buttons act on (never
// looked up again by item id, where a list could hold another one).
const frozenGrant = g => Object.freeze({ ...structuredClone(g), scope: Object.freeze(structuredClone(g.scope)) });
const itemById = id => _agentsItems.find(i => i.id === id);
const itemTitle = id => itemById(id)?.title || 'An item not on this device';
const itemAvatar = item => avatarHTML({ name: item?.title || '?', urls: (item?.urls || []).join('\n') }, 'ag-fav');
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const joinAnd = parts => parts.length < 2 ? parts.join('') : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;

function agentExpiry(iso) {
  if (!iso) return '';
  const min = Math.round((new Date(iso).getTime() - Date.now()) / 60000);
  if (min <= 0) return 'expired';
  if (min < 60) return `${min} min left`;
  const h = Math.round(min / 60);
  return h < 48 ? `${h} h left` : `${Math.round(h / 24)} days left`;
}

// Time left to answer a request: 10 minutes from when it was asked, or the
// sign-in's own end for adding a site (whichever comes first).
function requestLeft(r) {
  const ends = [Date.parse(r.created_at) + 10 * 60e3, r.site_expires_at ? Date.parse(r.site_expires_at) : NaN].filter(Number.isFinite);
  if (!ends.length) return '';
  const min = Math.floor((Math.min(...ends) - Date.now()) / 60e3);
  return min < 1 ? 'less than a minute left' : `${min} min left`;
}

function durationToIso(v) {
  const ms = { '1h': 3600e3, '1d': 86400e3, '7d': 7 * 86400e3 }[v];
  return ms ? new Date(Date.now() + ms).toISOString() : null;
}

// The agent's error, said plainly (the Free limit, mostly).
function agentError(e) {
  const msg = e?.body?.error || e?.message || '';
  // The site was added before the request failed: that's what the user must read.
  if (e?.siteAdded) return msg;
  if (/free plan limit/.test(msg)) return 'The free plan allows one connected agent. Disconnect it first, or upgrade to Personal.';
  if (e?.status === 404) return 'This is no longer there. It may have expired, or been answered elsewhere.';
  if (/expired/.test(msg)) return 'This request has expired. Ask the agent to try again.';
  return msg || 'Could not reach OTPilot. Try again.';
}

function updateAgentsDot(n) {
  document.getElementById('nav-agents-dot').hidden = !n;
}

// What waits for an answer: new agents first, then requests (oldest first).
function agentsWaiting() {
  const { agents = [], requests = [] } = _agentsData || {};
  return [
    ...agents.filter(a => a.status === 'pending').map(a => ({ kind: 'agent', id: a.id })),
    ...requests.map(r => ({ kind: 'request', id: r.id, agent: r.agent_id })),
  ];
}

const tabOf = s => (['requests', 'request'].includes(s.kind) || (s.kind === 'agent' && agentById(s.id)?.status === 'pending') ? 'requests'
  : s.kind === 'activity' ? 'activity' : 'agents');

// The view to show when the current one is gone (answered, revoked) or
// there's none yet. With nothing connected yet, or in the window opened for
// something waiting, straight to what waits.
function agentsDefaultRoute(prev) {
  const { agents } = _agentsData;
  const waiting = agentsWaiting();
  const active = agents.filter(a => a.status === 'active');
  if (!agents.length) return { kind: 'connect' };
  if (prev?.kind === 'request' || prev?.kind === 'agent') {
    if (waiting.length && (AGENTS_WINDOW || !active.length)) return waiting[0];
    if (waiting.length) return { kind: 'requests' };
    if (prev.agent && agentById(prev.agent)?.status === 'active') return { kind: 'agent', id: prev.agent };
  }
  if (waiting.length && (AGENTS_WINDOW || !active.length)) return waiting[0];
  return { kind: 'agents' };
}

function agentsRouteValid(s) {
  if (!s) return false;
  const a = s.id && agentById(s.id);
  return ({
    // With no agent at all, the Agents tab is how to connect one.
    agents: _agentsData.agents.length > 0, requests: true, connect: true,
    activity: !s.agent || !!agentById(s.agent),
    agent: !!a,
    setup: a?.status === 'active',
    request: (_agentsData.requests || []).some(r => r.id === s.id),
  })[s.kind] || false;
}

// ── overlays: the ⋯ menu, sheets, the revoke dialog ──
// Each view that has them (Agents, the Vault's sharing, Team) holds an
// `.ag-layer`: the one of the view on screen takes them.
const agentsLayer = () => [...document.querySelectorAll('.ag-layer')].find(l => l.parentElement.style.display !== 'none') || null;
// What opened the overlay (a row, the ⋯ button): focus goes back to it on
// close. One overlay replacing another (the menu → the revoke dialog) keeps
// the first opener.
let _agentsOpener = null;
const AG_FOCUSABLE = 'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [href], [tabindex]:not([tabindex="-1"])';
function setAgentsLayer(html) {
  const layer = agentsLayer();
  if (!layer.firstChild) _agentsOpener = document.activeElement instanceof HTMLElement && !layer.contains(document.activeElement) ? document.activeElement : null;
  layer.innerHTML = html;
  return layer;
}
function closeAgentsOverlays() {
  const l = agentsLayer();
  if (!l?.firstChild || l.querySelector('[data-ag-saving]')) return;
  const sheet = l.querySelector('.ag-sheet');
  const back = l.contains(document.activeElement) && _agentsOpener;
  l.innerHTML = '';
  _agentsOpener = null;
  if (back?.isConnected) back.focus({ preventScroll: true });
  sheet?.dispatchEvent(new Event('ag-closed'));
}
// Focus into an overlay: its `first` control, else its first focusable one.
function focusAgentsOverlay(box, first) {
  (first || box.querySelector(AG_FOCUSABLE))?.focus();
}
function openAgentsSheet(label, html) {
  const layer = setAgentsLayer(`<div class="ag-dim"></div><div class="ag-sheet" role="dialog" aria-modal="true" aria-label="${esc(label)}">${html}</div>`);
  layer.querySelector('.ag-dim').addEventListener('click', closeAgentsOverlays);
  return layer.querySelector('.ag-sheet');
}
// A yes / no question in a dialog, on top of whatever is open (a sheet stays
// under it): { title, text, confirm, danger = true } → true when confirmed.
// Escape, Cancel or a click outside answer no.
// `alt`: a second action (resolves 'alt'); the main one then gets the focus.
function askConfirm({ title, text = '', confirm = 'OK', danger = true, alt = '' }) {
  return new Promise(resolve => {
    // The view's layer, else (a view without one) a layer of its own.
    let host = agentsLayer(), own = null;
    if (!host) {
      own = host = document.createElement('div');
      host.className = 'ag-layer ag-layer-own';
      document.body.appendChild(host);
    }
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const wrap = document.createElement('div');
    wrap.className = 'ag-ask';
    wrap.innerHTML = `<div class="ag-dim"></div><div class="ag-modal ag-confirm" role="alertdialog" aria-modal="true">
      <div class="ag-t1 ag-lg ag-wrap"></div>${text ? '<p></p>' : ''}
      <div class="ag-btns"><span class="ag-grow"></span><button type="button" class="ag-btn" data-act="cancel">Cancel</button>${alt ? '<button type="button" class="ag-btn" data-act="alt"></button>' : ''}
        <button type="button" class="ag-btn ${danger ? 'dangerfill' : 'primary'}" data-act="confirm"></button></div></div>`;
    const modal = wrap.querySelector('.ag-modal');
    modal.setAttribute('aria-label', title);
    modal.querySelector('.ag-t1').textContent = title;
    if (text) modal.querySelector('p').textContent = text;
    modal.querySelector('[data-act=confirm]').textContent = confirm;
    if (alt) modal.querySelector('[data-act=alt]').textContent = alt;
    const done = ok => {
      wrap.remove();
      if (own) own.remove();
      if (opener?.isConnected) opener.focus({ preventScroll: true });
      resolve(ok);
    };
    wrap.querySelector('.ag-dim').addEventListener('click', () => done(false));
    modal.querySelector('[data-act=cancel]').addEventListener('click', () => done(false));
    modal.querySelector('[data-act=confirm]').addEventListener('click', () => done(true));
    modal.querySelector('[data-act=alt]')?.addEventListener('click', () => done('alt'));
    // Escape answers this question only (the sheet under it stays); Tab
    // stays in it.
    wrap.addEventListener('keydown', e => {
      if (e.key === 'Escape') { e.stopPropagation(); done(false); return; }
      if (e.key !== 'Tab') return;
      e.stopPropagation();
      const all = [...modal.querySelectorAll(AG_FOCUSABLE)];
      const i = all.indexOf(document.activeElement);
      const next = e.shiftKey ? (i <= 0 ? all.length - 1 : i - 1) : (i === all.length - 1 ? 0 : i + 1);
      e.preventDefault();
      all[next]?.focus();
    });
    host.appendChild(wrap);
    modal.querySelector(`[data-act=${alt ? 'confirm' : 'cancel'}]`).focus();
  });
}

document.addEventListener('keydown', e => {
  const layer = agentsLayer();
  if (!layer?.firstChild) return;
  if (e.key === 'Escape') { closeAgentsOverlays(); return; }
  // Tab stays inside the open sheet / dialog / menu: the controls under it
  // could navigate away and lose what's being chosen.
  if (e.key !== 'Tab') return;
  const box = layer.querySelector('.ag-sheet, .ag-modal, .ag-menu');
  const all = box ? [...box.querySelectorAll(AG_FOCUSABLE)].filter(el => el.offsetParent !== null) : [];
  if (!all.length) { e.preventDefault(); return; }
  const first = all[0], last = all[all.length - 1];
  if (!box.contains(document.activeElement)) { e.preventDefault(); (e.shiftKey ? last : first).focus(); }
  else if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
  else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
});

// `fresh`: the list already fetched (the timer's), so nothing changes between
// its last check and the redraw.
// (`view=agents`: popup.html?window=1 alone is the welcome page's window.)
const AGENTS_WINDOW = ['view=agents', 'window=1'].every(p => location.search.slice(1).split('&').includes(p));

// Renders started one after the other may get their lists in another order:
// only the latest one draws. And every list (a render's, a refresh's, the
// window's agentsShow) is numbered when it's asked for: one asked for before
// the list on screen, or one being drawn, draws nothing and never cancels the
// newer render (a list fetched before a request came in would hide it, and
// an old empty one would close the Agents window).
let _agentsRender = 0;
let _agentsFetch = 0;   // the number given to the latest list asked for
let _agentsShown = 0;   // the number of the list on screen
let _agentsNewest = 0;  // the newest list on screen or being drawn

// `fresh`: { data, seq } a refresh already fetched (a bare list: numbered now).
async function renderAgentsPanel(fresh = null) {
  if (fresh && !('seq' in fresh && 'data' in fresh)) fresh = { data: fresh, seq: ++_agentsFetch };
  // A list asked for before the one on screen: dropped before it takes a
  // render's turn (it would cancel a newer render, or draw an older list).
  if (fresh && fresh.seq < Math.max(_agentsShown, _agentsNewest)) return;
  if (fresh) _agentsNewest = fresh.seq;
  const seq = ++_agentsRender;
  const detail = document.getElementById('agents-detail');
  const bar = document.querySelector('#agents-panel .ag-bar');
  const session = await SupabaseAuth.getSession().catch(() => null);
  if (!session) {
    bar.hidden = true;
    closeAgentsOverlays();
    detail.innerHTML = `<div class="ag-empty">${agentAv(false, true)}
      <div class="ag-empty-t">Let your AI agents sign in, safely</div>
      <p>Claude Code, Claude Desktop, the ChatGPT desktop app, Codex, Cursor, Pi, Pi Roam or any MCP agent can use the accounts you allow, passwords and 2FA codes included, <b>without being given them</b>.</p>
      <p>Sign in to OTPilot to connect one. A free account works.</p>
      <button class="ag-btn primary" id="agents-signin">Sign in</button></div>`;
    detail.querySelector('#agents-signin').addEventListener('click', () => showView('sync'));
    return;
  }
  bar.hidden = false;
  try {
    const key = await VaultKeys.getKey();
    const asked = fresh ? fresh.seq : ++_agentsFetch;
    // Being drawn from now on: an older list arriving meanwhile is dropped
    // (a fresh list was marked when this render started).
    if (!fresh) _agentsNewest = Math.max(_agentsNewest, asked);
    const [data, items] = await Promise.all([fresh ? fresh.data : Agents.list(), key ? Agents.vaultItems(key) : []]);
    await Agents.grantStates(data.agents, items);
    // The list is this account's, or nothing is kept or drawn from it.
    if ((fresh?.user && fresh.user !== session.user.id)
      || (await SupabaseAuth.getSession().catch(() => null))?.user?.id !== session.user.id) return;
    // A refresh already read the uses for this list.
    data.help ||= await LoginActivity.sync(data, session.user.id);
    await markViewOnly(data.help, items);
    if (seq !== _agentsRender) return;
    // A timer redraw: a form opened during those waits stays as it is.
    const panel = document.getElementById('agents-panel');
    if (fresh && panel && agentsBusy(panel)) return;
    // Checked again: a newer list may have been shown meanwhile.
    if (seq !== _agentsRender || asked < _agentsShown) return;
    _agentsShown = asked;
    _agentsNewest = Math.max(_agentsNewest, asked);
    [_agentsData, _agentsItems] = [data, items];
    void pruneAdoptedStale(data.requests || []).catch(() => {});
  } catch (e) {
    if (seq !== _agentsRender) return;
    detail.innerHTML = `<div class="ag-empty"><p>${esc(agentError(e))}</p></div>`;
    return;
  }
  closeAgentsOverlays();
  const { agents, requests } = _agentsData;
  const waiting = agentsWaiting();
  // The window the background opened for an agent waiting closes itself
  // once nothing waits: everything answered, or already nothing on its first
  // list (answered elsewhere, or expired behind the unlock screen). Checked
  // again when the time comes: approving opens the add-account sheet, and a
  // new request may have come in.
  // (window.close() only closes windows a script opened: remove its tab.)
  if (AGENTS_WINDOW && !waiting.length) setTimeout(() => {
    const panel = document.getElementById('agents-panel');
    const d = _agentsData || {};
    const waits = (d.agents || []).some(a => a.status === 'pending') || (d.requests || []).length;
    if (waits || _agentsSel?.adding || (panel && agentsBusy(panel))) return;
    chrome.tabs.getCurrent(t => (t ? chrome.tabs.remove(t.id) : window.close()));
  }, 1200);
  const needing = waiting.length + agentsHelp().length;
  updateAgentsDot(needing);
  tellBell(agentsHelp());

  if (_agentsSel?.kind === 'waiting') _agentsSel = waiting.length === 1 ? waiting[0] : { kind: 'requests' };
  if (!agentsRouteValid(_agentsSel)) _agentsSel = agentsDefaultRoute(_agentsSel);

  const tab = tabOf(_agentsSel);
  const active = agents.filter(a => a.status === 'active');
  const count = (n, warn) => n ? `<span class="ag-count${warn ? ' warn' : ''}">${n}</span>` : '';
  const tabs = document.getElementById('agents-tabs');
  tabs.innerHTML = [['agents', 'Agents', count(active.length)], ['requests', 'Requests', count(needing, true)], ['activity', 'Activity', '']]
    .map(([k, label, c]) => `<button type="button" role="tab" class="ag-tab" data-tab="${k}" aria-selected="${tab === k}">${label}${c}</button>`).join('');
  tabs.querySelectorAll('.ag-tab').forEach(b => b.addEventListener('click', () => {
    _agentsSel = { kind: b.dataset.tab };
    renderAgentsPanel();
  }));
  renderAgentsLimit();

  detail.scrollTop = 0;
  const s = _agentsSel;
  if (s.kind === 'connect') renderAgentConnectHelp(detail);
  else if (s.kind === 'agents') renderAgentsList(detail);
  else if (s.kind === 'requests') renderAgentsRequests(detail);
  else if (s.kind === 'request') renderAgentRequest(detail, requests.find(r => r.id === s.id));
  else if (s.kind === 'activity') renderAgentsActivity(detail);
  else if (s.kind === 'setup') renderAgentSetup(detail, agentById(s.id));
  else {
    const a = agentById(s.id);
    if (a.status === 'pending') renderPendingAgent(detail, a);
    else renderActiveAgent(detail, a);
  }
}

const goAgents = route => { _agentsSel = route; renderAgentsPanel(); };
const backLink = (label, route) => {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'ag-back';
  b.innerHTML = `${AG_I.back}${esc(label)}`;
  b.addEventListener('click', () => goAgents(route));
  return b;
};
const SAFE_NOTE = `<div class="ag-safe">${AG_I.shield}<span>Agents aren’t given these values: OTPilot signs in or runs the command and returns the result.</span></div>`;

// ── Free plan: the monthly agent uses ──
// A pill in the tab bar ("7/10 uses", amber from 8); once they're all used,
// a card too (on Agents and on an agent's page) with the trial, when this
// account never had one, or the upgrade. Usage is null / missing on paid
// plans, the trial and old servers: nothing shows.
function agentsUsage() {
  const u = _agentsData?.usage;
  if (!u || !Number.isFinite(u.limit) || u.limit <= 0) return null;
  const used = Math.max(0, Math.min(Number(u.used) || 0, u.limit));
  const d = new Date(u.resets_at);
  const renews = isNaN(d) ? 'next month' : d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
  return { ...u, used, renews, full: used >= u.limit };
}

function renderAgentsLimit() {
  const el = document.getElementById('agents-limit');
  const u = agentsUsage();
  if (!u) { el.innerHTML = ''; return; }
  const text = `${u.used} of ${u.limit} uses this month`;
  el.innerHTML = `<span class="ag-use${u.full ? ' full' : u.used >= 8 ? ' warn' : ''}" role="meter" aria-label="Agent uses this month"
    aria-valuemin="0" aria-valuemax="${u.limit}" aria-valuenow="${u.used}" aria-valuetext="${esc(text)}"
    title="${esc(`Free plan · ${text} · renews ${u.renews}`)}"><i style="--p:${Math.round((u.used / u.limit) * 100)}%"></i>${u.used}/${u.limit} uses</span>`;
}

function agentsLimitCardHTML() {
  const u = agentsUsage();
  if (!u?.full) return '';
  return `<div class="ag-limit" role="group" aria-label="Agent uses">
    <div class="ag-t1">You've used all ${u.limit} agent uses this month</div>
    <div class="ag-meter"><i></i></div>
    <div class="ag-t2 ag-limit-msg" aria-live="polite">Your agents can still list accounts and ask for access, but can't sign in or run commands until ${esc(u.renews)}.</div>
    <div class="ag-btns">${u.trial_available ? '<button type="button" class="ag-btn primary" id="agents-trial">Start free trial</button>' : agentsUpgradeLink(' primary')}</div>
  </div>`;
}
const agentsUpgradeLink = cls => `<a class="ag-btn${cls}" target="_blank" rel="noopener" href="${esc(`${CONFIG.DASHBOARD_URL}/dashboard/billing`)}">Upgrade to Personal</a>`;

function mountAgentsLimitCard(root) {
  const btn = root.querySelector('#agents-trial');
  if (!btn) return;
  btn.addEventListener('click', async () => {
    btn.disabled = true;
    btn.textContent = 'Starting…';
    try {
      await CloudSync.startTrial();
      renderAgentsPanel();
    } catch {
      btn.disabled = false;
      btn.textContent = 'Start free trial';
      const card = root.querySelector('.ag-limit');
      if (card && !card.querySelector('.ag-trial-err')) {
        card.querySelector('.ag-btns').insertAdjacentHTML('beforebegin', '<div class="ag-err ag-trial-err" role="alert">Could not start the trial. Try again, or upgrade to Personal.</div>');
        card.querySelector('.ag-btns').insertAdjacentHTML('beforeend', agentsUpgradeLink(''));
      }
    }
  });
}

// ── No agents yet ──
function renderAgentConnectHelp(detail) {
  detail.innerHTML = `<div class="ag-empty">${agentAv(false, true)}
    <div class="ag-empty-t">Let your AI agents sign in, safely</div>
    <p>Claude Code, Claude Desktop, the ChatGPT desktop app, Codex, Cursor, Pi, Pi Roam or any MCP agent can use the accounts you allow, passwords and 2FA codes included, <b>without being given them</b>.</p>
    <div class="ag-steps">
      <div class="ag-step"><i>1</i><span>Run this in your terminal:</span></div>
      <div class="ag-cmd"><code>${esc(AGENT_CONNECT_CMD)}</code><button type="button" class="ag-btn sm" id="agents-copy-cmd">${AG_I.copy}Copy</button></div>
      <div class="ag-step"><i>2</i><span>Check the code it shows matches the one here, and connect.</span></div>
      <div class="ag-step"><i>3</i><span>Pick the accounts it can use. Revoke anytime.</span></div>
    </div>
    <div class="ag-works">Works with Claude Code, Claude Desktop, the ChatGPT desktop app, Codex, Cursor, Pi, Pi Roam and any MCP client · <a target="_blank" rel="noopener" href="${esc(CONFIG.DASHBOARD_URL)}/ai-agents">How it works</a></div>
  </div>`;
  detail.querySelector('#agents-copy-cmd').addEventListener('click', async () => {
    await clipboardWrite(AGENT_CONNECT_CMD).catch(() => {});
    setStatus('Command copied');
  });
}

// ── Agents tab ──
// An agent not used in a month (or never, a month after connecting): worth
// revoking if it's forgotten, since it still holds its accounts.
const AGENT_STALE_DAYS = 30;
function agentStale(a) {
  const since = a.last_used_at || a.approved_at || a.created_at;
  return a.status === 'active' && !!since && Date.now() - new Date(since).getTime() > AGENT_STALE_DAYS * 86400e3;
}

function agentSubline(a) {
  return [Agents.clientLabel(a) && `via <b>${esc(Agents.clientLabel(a))}</b>`, esc(a.machine || 'Unknown computer'),
    a.last_used_at ? `used ${esc(noticeAgo(a.last_used_at))}` : 'not used yet'].filter(Boolean).join(' · ');
}

function renderAgentsList(detail) {
  const waiting = agentsWaiting();
  const active = _agentsData.agents.filter(a => a.status === 'active');
  const reqs = _agentsData.requests || [];
  const what = joinAnd([
    waiting.filter(w => w.kind === 'agent').length && plural(waiting.filter(w => w.kind === 'agent').length, 'new agent', 'new agents'),
    reqs.filter(r => !r.item_id).length && plural(reqs.filter(r => !r.item_id).length, 'account request', 'account requests'),
    reqs.filter(r => r.item_id && r.tool !== 'add_site').length && plural(reqs.filter(r => r.item_id && r.tool !== 'add_site').length, 'use to approve', 'uses to approve'),
    reqs.filter(r => r.tool === 'add_site').length && plural(reqs.filter(r => r.tool === 'add_site').length, 'site to add', 'sites to add'),
    agentsHelp().length && plural(agentsHelp().length, 'sign-in that needs your help', 'sign-ins that need your help'),
  ].filter(Boolean));
  const needing = waiting.length + agentsHelp().length;
  detail.innerHTML = `${agentsLimitCardHTML()}
    ${needing ? `<div class="ag-banner"><i class="ag-dot"></i><div class="ag-grow"><div class="ag-t1">${needing === 1 ? 'Something is waiting for you' : `${needing} things are waiting for you`}</div>
      <div class="ag-t2">${esc(what[0].toUpperCase() + what.slice(1))}</div></div><button type="button" class="ag-btn sm primary" data-act="review-waiting">Review</button></div>` : ''}
    <div class="ag-sec">Your agents</div>
    ${active.length ? `<div class="ag-card">${active.map(a => `<button type="button" class="ag-row" data-agent="${esc(a.id)}">${agentAv(false, true)}
      <span class="ag-grow"><span class="ag-t1 ag-lg">${esc(a.name)}</span><span class="ag-t2">${agentSubline(a)}</span></span>
      ${a.keyChanged || !a.pinned ? '<span class="ag-pill warn">Check its code</span>' : ''}
      ${agentStale(a) ? '<span class="ag-pill muted">Unused</span>' : a.mcp_outdated ? '<span class="ag-pill muted">Update</span>' : ''}
      <span class="ag-pill muted">${plural(a.grants.length, 'account', 'accounts')}</span><span class="ag-chev">${AG_I.chev}</span></button>`).join('')}</div>`
      : '<div class="ag-note">No agent connected yet. Waiting ones are in Requests.</div>'}
    ${SAFE_NOTE}`;
  mountAgentsLimitCard(detail);
  detail.querySelector('[data-act=review-waiting]')?.addEventListener('click', () => goAgents({ kind: agentsHelp().length ? 'requests' : 'waiting' }));
  detail.querySelectorAll('.ag-row[data-agent]').forEach(b => b.addEventListener('click', () => goAgents({ kind: 'agent', id: b.dataset.agent })));
}

// Runs `fn` with the buttons of `box` disabled; shows its error in `box`.
// Disables a box's controls while an action runs; the returned function puts
// back only those it disabled (a scope the item can't have stays disabled).
function lockControls(box, selector = 'button, select, input') {
  const was = [...box.querySelectorAll(selector)].filter(b => !b.disabled);
  was.forEach(b => { b.disabled = true; });
  return () => was.forEach(b => { b.disabled = false; });
}

async function agentAct(box, fn) {
  const unlock = lockControls(box);
  box.querySelector('.ag-err')?.remove();
  try {
    await fn();
    await renderAgentsPanel();
    renderNotices();
  } catch (e) {
    unlock();
    (box.querySelector('.ag-foot') || box).insertAdjacentHTML(box.querySelector('.ag-foot') ? 'beforebegin' : 'beforeend', `<div class="ag-err">${esc(agentError(e))}</div>`);
  }
}

// ── Requests tab ──
function renderAgentsRequests(detail) {
  const reqs = _agentsData.requests || [];
  const pending = _agentsData.agents.filter(a => a.status === 'pending');
  const rows = [
    ...pending.map(a => `<button type="button" class="ag-row" data-kind="agent" data-id="${esc(a.id)}">${agentAv(true)}
      <span class="ag-grow"><span class="ag-t1">New agent</span><span class="ag-t2">${esc(a.name)} on ${esc(a.machine || 'an unknown computer')} wants to connect · ${esc(noticeAgo(a.created_at))}</span></span><span class="ag-chev">${AG_I.chev}</span></button>`),
    ...reqs.map(r => {
      const agent = agentById(r.agent_id);
      const who = esc(agent?.name || 'An agent');
      if (r.tool === 'npm_recovery') return `<button type="button" class="ag-row" data-kind="request" data-id="${esc(r.id)}">${agentAv(true)}<span class="ag-grow"><span class="ag-t1">npm recovery code</span><span class="ag-t2">${who} asks to use one code · ${esc(noticeAgo(r.created_at))}</span></span><span class="ag-chev">${AG_I.chev}</span></button>`;
      if (r.tool === 'add_site') {
        // Shown whatever this device knows of the agent: one it hasn't
        // checked here is checked in the request itself.
        const first = siteNeedsHere(agent, r) ? '<span class="ag-pill warn">Allow here first</span>' : '';
        return `<button type="button" class="ag-row" data-kind="request" data-id="${esc(r.id)}" data-type="site">${requestAv('site')}<span class="ag-grow"><span class="ag-t1">${who} asks to add ${esc(r.query)} to ${esc(itemTitle(r.item_id))}</span><span class="ag-t2">Its sign-in ended there · ${esc(requestLeft(r))} · ${esc(noticeAgo(r.created_at))}</span></span>${first}<span class="ag-chev">${AG_I.chev}</span></button>`;
      }
      return r.item_id
        ? `<div class="ag-row" data-req="${esc(r.id)}" data-type="use">${requestAv('use')}<span class="ag-grow"><span class="ag-t1">${who} asks to use ${esc(itemTitle(r.item_id))} now</span>
            <span class="ag-t2">${r.tool ? `For <code>${esc(r.tool)}</code> · ` : ''}${esc(noticeAgo(r.created_at))}</span></span>
            <button type="button" class="ag-btn sm" data-act="deny">Deny</button><button type="button" class="ag-btn sm primary" data-act="allow">Allow once</button></div>`
        : `<button type="button" class="ag-row" data-kind="request" data-id="${esc(r.id)}" data-type="use">${requestAv('use')}<span class="ag-grow"><span class="ag-t1">${who} asks to use ${esc(r.query || 'an account')}</span>
            <span class="ag-t2">Account request · ${esc(noticeAgo(r.created_at))}</span></span><span class="ag-chev">${AG_I.chev}</span></button>`;
    }),
  ];
  const help = agentsHelp();
  const advices = help.map(c => LoginActivity.advise(c, agentById(c.agent_id), _agentsItems));
  detail.innerHTML = `${rows.length || !help.length ? `<div class="ag-sec">Waiting for you</div>
    ${rows.length ? `<div class="ag-card">${rows.join('')}</div>
      <div class="ag-safe">${AG_I.pulse}<span>Unanswered requests expire in 10 minutes (90 seconds for npm recovery).</span></div>`
      : '<div class="ag-note">Nothing is waiting for you.</div>'}` : ''}
    ${help.length ? `<div class="ag-sec">Needs your help <span class="ag-count">${help.length}</span></div>
      <div class="ag-card">${help.map((c, i) => helpRowHTML(c, i, advices[i])).join('')}</div>` : ''}`;
  mountHelpRows(detail, help, advices);
  detail.querySelectorAll('button.ag-row[data-kind]').forEach(b => b.addEventListener('click', () => goAgents({ kind: b.dataset.kind, id: b.dataset.id })));
  detail.querySelectorAll('.ag-row[data-req]').forEach(row => {
    const r = reqs.find(x => x.id === row.dataset.req);
    row.querySelector('[data-act=deny]').addEventListener('click', () => agentAct(row, () => Agents.decide(r, 'deny')));
    row.querySelector('[data-act=allow]').addEventListener('click', () => agentAct(row, () => Agents.decide(r, 'allow')));
  });
}

// The bell and the toolbar badge when this view knows of a sign-in needing help
// (or of one less) first: the background is asked again.
function tellBell(help) {
  if (help.length !== (_notices.agents?.help || 0)) void renderNotices();
}

// Which of the shared logins with a case can't be edited here. The collections
// are asked for once, and not waited for long: 'unknown' then.
const ROLES_WAIT_MS = 3000;
async function markViewOnly(help, items) {
  const shared = items.filter(i => i._shared && help.some(c => c.item_id === i.id));
  if (!shared.length) return;
  let collections;
  const all = Promise.all(shared.map(async item => {
    item._viewOnly = 'unknown';
    try {
      if (item._shared.share) item._viewOnly = !(await Agents.editTarget(item));
      else {
        const c = (await (collections ||= VaultCollections.list())).find(x => x.id === item._shared.collection);
        if (c) item._viewOnly = !['edit', 'manage'].includes(c.role);
      }
    } catch { /* unknown */ }
  }));
  let timer;
  await Promise.race([all, new Promise(done => { timer = setTimeout(done, ROLES_WAIT_MS); })]);
  clearTimeout(timer);
}

// A sign-in only the user can unblock: who, which login, when, and what's
// still missing (LoginActivity.advise), with one button to it.
function helpRowHTML(c, i, advice) {
  const agent = agentById(c.agent_id);
  const { what, steps, button } = advice;
  const icon = { vault: AG_I.key, separate: AG_I.key, add: AG_I.plus, allow: AG_I.shield, adopt: AG_I.check, access: AG_I.shield, review: AG_I.shield }[button?.act];
  return `<div class="ag-help" data-help="${i}">
    <div class="ag-help-h">${agentAv(false)}<span class="ag-grow"><span class="ag-t1 ag-wrap">${esc(agent.name)} couldn’t sign in to <b>${esc(itemTitle(c.item_id))}</b></span>
      <span class="ag-t2">${esc(noticeAgo(c.at))}</span></span>
      <button type="button" class="ag-icbtn plain" data-act="dismiss" aria-label="${esc(`Dismiss: ${agent.name}, ${itemTitle(c.item_id)}`)}" title="Dismiss">${AG_I.x}</button></div>
    <div class="ag-help-what">${esc(what)}</div>
    ${steps.length ? `<ol class="ag-help-steps">${steps.map(s => `<li>${esc(s)}</li>`).join('')}</ol>` : ''}
    ${button ? `<div class="ag-help-btns"><button type="button" class="ag-btn sm primary" data-act="${button.act}">${icon}${esc(button.label)}</button></div>` : ''}
  </div>`;
}

function mountHelpRows(detail, help, advices) {
  detail.querySelectorAll('.ag-help').forEach(row => {
    const i = Number(row.dataset.help);
    const c = help[i];
    const { button, missing } = advices[i];
    const on = (act, fn) => row.querySelector(`[data-act="${act}"]`)?.addEventListener('click', fn);
    // Kept on the case: once sorted out it says to try again.
    if (missing && !c.missing) void SupabaseAuth.getSession().then(s => s && LoginActivity.missing(s.user.id, c.key, c.at)).catch(() => {});
    const agentPage = more => goAgents({ kind: 'agent', id: c.agent_id, ...more });
    if (button) {
      on(button.act, () => {
        if (button.act === 'vault') return showView('accounts', { openItemId: button.itemId || c.item_id });
        if (button.act === 'separate') return openSeparate(c.item_id);
        if (button.act === 'add') return agentPage({ adding: true, search: button.search });
        // Its permissions, with what's missing in sight: nothing is granted
        // until Save.
        if (button.act === 'allow') return agentPage({ editItem: button.itemId, pick: button.pick, parts: button.parts });
        // The agent's page, on that account's "Allow here" (its scope as it is).
        if (button.act === 'adopt') return agentPage({ allowHere: button.itemId });
        if (button.act === 'access') return agentPage({ editItem: c.item_id });
        return agentPage({});
      });
    }
    on('dismiss', async () => {
      const session = await SupabaseAuth.getSession().catch(() => null);
      if (!session) return;
      await LoginActivity.dismiss(session.user.id, c.key, c.at);
      await renderAgentsPanel();
      // The redraw took the button: the next case's, else the tab.
      const rest = [...document.querySelectorAll('#agents-detail .ag-help [data-act="dismiss"]')];
      (rest[Math.min(i, rest.length - 1)] || document.querySelector('#agents-tabs .ag-tab[data-tab=requests]'))?.focus();
      renderNotices();
    });
  });
}

// The login in Vault, with its Separate… open.
async function openSeparate(itemId) {
  await showView('accounts', { openItemId: itemId });
  document.querySelector('#acc-detail [data-act="split-provider"]')?.click();
}

// A new agent: its code, checked against the terminal's.
function renderPendingAgent(detail, a) {
  detail.innerHTML = `<div class="ag-head">${agentAv(true, true)}
      <div class="ag-grow"><div class="ag-t1 ag-lg">${esc(a.name)} wants to connect</div><div class="ag-t2">from <b>${esc(a.machine || 'an unknown computer')}</b> · ${esc(noticeAgo(a.created_at))}</div></div></div>
    <div class="ag-codetile"><span class="code">${esc(a.code)}</span><span class="hint">Your terminal shows a code too</span></div>
    <div class="ag-check">${AG_I.check}<span><b>Same code in your terminal?</b> Connect. If not, deny: someone else is asking.</span></div>
    <div class="ag-check">${AG_I.check}<span>Connecting gives it <b>no accounts</b>. You pick them next, or approve each one when it asks.</span></div>
    <div class="ag-check">${AG_I.check}<span>Revoke it anytime from its ⋯ menu.</span></div>
    <div class="ag-foot"><button type="button" class="ag-btn danger" data-act="deny">Codes don't match</button><span class="ag-grow"></span>
      <button type="button" class="ag-btn primary" data-act="approve">${AG_I.check}Codes match · Connect</button></div>`;
  detail.prepend(backLink('Requests', { kind: 'requests' }));
  detail.querySelector('[data-act=deny]').addEventListener('click', () => agentAct(detail, () => Agents.remove(a.id)));
  detail.querySelector('[data-act=approve]').addEventListener('click', () => agentAct(detail, async () => {
    await Agents.approve(a);
    _agentsSel = { kind: 'agent', id: a.id, adding: true };
  }));
}

// ── Allowing here what another device allowed ──
// This device only encrypts to an agent whose code was checked here, and only
// what was allowed here (agents.js). Grants another device allowed are
// adopted in one flow, never automatically: 1 · check the agent's code (the
// one its terminal shows), 2 · "Allow here" for each account, its scope
// shown: exactly that scope is recorded, and its copy published from this
// device (an add_site request publishes it itself, with the site).
function adoptBoxHTML(a, grants, { site } = {}) {
  if (a.keyChanged) return `<div class="ag-banner bad ag-adopt"><div class="ag-grow ag-t2"><b>This agent's key changed</b> since you approved it on this device. Revoke it and connect it again.</div></div>`;
  const rows = grants.map((g, i) => {
    const item = itemById(g.item_id);
    const exp = agentExpiry(g.expires_at);
    // No summary of what it allows (a scope this version doesn't know): nothing to allow.
    const summary = Agents.validScope(g.scope) ? (item ? Agents.scopeSummary(item, g.scope) : Agents.SCOPE_LABELS[g.scope.kind]) : '';
    const what = [summary || 'Unknown permissions',
      exp, g.ask_every_time && 'asks every time', g.commands?.length && `only ${g.commands.join(', ')}`].filter(Boolean).join(' · ');
    const waits = !site && (_agentsData.requests || []).find(r => r.tool === 'add_site' && r.agent_id === a.id && r.item_id === g.item_id);
    const action = g.duplicate || !summary ? ''
      : waits ? `<button type="button" class="ag-btn sm" data-act="adopt-request" data-req="${esc(waits.id)}">Answer its request</button>`
      : exp === 'expired' ? '<span class="ag-pill bad">Expired</span>'
      : `<button type="button" class="ag-btn sm primary" data-act="adopt"${a.pinned ? '' : ' disabled'} aria-label="${esc(`Allow ${itemTitle(g.item_id)} here`)}">Allow here</button>`;
    return `<div class="ag-adopt-row" data-item="${esc(g.item_id)}" data-idx="${i}">${itemAvatar(item || { title: itemTitle(g.item_id) })}
      <span class="ag-grow"><span class="ag-t1">${esc(itemTitle(g.item_id))}</span><span class="ag-t2">${esc(what)}</span>
        ${g.duplicate ? `<span class="ag-err ag-dup" role="alert">${esc(`OTPilot's server lists ${itemTitle(g.item_id)} twice for ${a.name}, so it can't be allowed here. Remove its access, then add it again.`)}</span>`
          : !summary ? `<span class="ag-err ag-bad-scope" role="alert">${esc(`OTPilot doesn't recognize what this access to ${itemTitle(g.item_id)} allows, so it isn't allowed here. Remove its access, then add it again.`)}</span>` : ''}</span>
      ${g.stale ? '<span class="ag-pill warn">Copy out of date</span>' : ''}${action}</div>`;
  }).join('');
  const intro = site
    ? `<div class="ag-t1">First, allow this login on this device</div>
      <div class="ag-t2">${esc(a.name)} was allowed to use ${esc(itemTitle(grants[0].item_id))} on another device. This device changes what an agent uses only after you check its code here and allow the login. Answer before it ends: <b class="ag-left">${esc(requestLeft(site))}</b>.</div>`
    : `<div class="ag-t1">Approved on another device</div>
      <div class="ag-t2">${grants.length ? `This device keeps ${grants.length === 1 ? 'an account' : 'accounts'} current for ${esc(a.name)} only once you allow ${grants.length === 1 ? 'it' : 'them'} here. Until then, edits made here don't reach it.` : 'Before this device updates what it can use, check its code.'}</div>`;
  return `<div class="ag-adopt${site ? ' ag-adopt-site' : ''}" role="group" aria-label="Allow on this device">${intro}
    ${a.pinned ? '' : `<div class="ag-adopt-step ag-pin"><div class="ag-lbl">1 · Check its code</div>
      <div class="ag-t2">Run <code>npx -y @otpilot/mcp@latest status</code> where it runs.</div>
      <div class="ag-code"><span class="code">${esc(a.code)}</span><span class="ag-t2">Same code in the terminal?</span>
        <span class="ag-grow"></span><button type="button" class="ag-btn sm primary" data-act="pin">Codes match</button></div></div>`}
    ${rows ? `<div class="ag-adopt-step">${a.pinned ? '' : '<div class="ag-lbl">2 · Allow each account here</div>'}<div class="ag-card">${rows}</div></div>` : ''}
  </div>`;
}

// Each "Allow here" is bound to a frozen copy of the grant its row shows,
// taken as it's drawn: never looked up again by item id.
function mountAdoptBox(root, a, grants, { publish = true, request = null } = {}) {
  const box = root.querySelector('.ag-adopt');
  if (!box) return;
  const shown = grants.map(frozenGrant);
  box.querySelector('[data-act=pin]')?.addEventListener('click', () => agentAct(box, () => Agents.pin(a)));
  box.querySelectorAll('[data-act=adopt-request]').forEach(b => b.addEventListener('click', () => goAgents({ kind: 'request', id: b.dataset.req })));
  box.querySelectorAll('.ag-adopt-row [data-act=adopt]').forEach(b => {
    const g = shown[Number(b.closest('[data-idx]').dataset.idx)];
    const item = itemById(g.item_id);
    b.addEventListener('click', () => void agentAct(box, async () => {
      await Agents.adopt(a, g, item, { publish });
      // From an add_site request: a copy that was out of date stays so until
      // the site is added (the agent compares the login it opened).
      if (request && g.stale) await noteAdoptedStale(request, a, g);
      if (publish) dropOutdatedNotes();
    }));
  });
}

// A notice saying a copy is out of date (after a save) no longer applies.
function dropOutdatedNotes() {
  document.querySelectorAll('.ag-outdated-note').forEach(n => n.remove());
}

// ── The permissions form: what it can use, for how long, more options ──
function agentGrantFormHTML(item, current, label = 'What it can use') {
  const scope = current?.scope || Agents.defaultScope(item);
  const isLogin = item.type === 'login';
  // Never "Sign in with Google" on the Google login itself.
  const ssoChoices = Agents.ssoChoices(item);
  const hasTotp = !!item.totp?.secret;
  const parts = Agents.partsFor(item);
  const all = VaultShares.parts(item);
  const wallet = all.some(p => p.walletSecret), questions = all.some(p => p.securityQuestion);
  const withheld = wallet && questions ? 'A wallet\'s recovery phrase and keys and the answers to security questions'
    : wallet ? 'A wallet\'s recovery phrase and keys'
    : questions ? 'Answers to security questions' : '';
  const chosen = new Set(scope.kind === 'fields' ? scope.parts : []);
  // Recovery code fields grouped as a single checkbox in "Choose fields".
  const rcParts = all.filter(p => p.recoveryCode);
  const nonRcParts = parts.filter(p => !p.recoveryCode);
  // Keys already approved (intersection of scope.parts and current rc keys).
  const rcAllKeys = rcParts.map(p => p.key);
  const rcApprovedKeys = rcAllKeys.filter(k => chosen.has(k));
  // checked=all approved, indeterminate=some but not all, unchecked=none.
  const rcAllApproved = rcApprovedKeys.length === rcAllKeys.length && rcAllKeys.length > 0;
  const rcSomeApproved = rcApprovedKeys.length > 0 && rcApprovedKeys.length < rcAllKeys.length;
  // An expired grant being renewed has no time left to keep: an hour by default.
  // The same rule the list shows "expired" by (its last half minute counts).
  const expired = current?.expires_at && agentExpiry(current.expires_at) === 'expired';
  const keep = current?.expires_at && !expired;
  const dur = keep ? 'keep' : expired ? '1h' : '';
  const def = !current && Agents.defaultScope(item).kind;
  const opts = [
    ['login', 'Everything to sign in', isLogin ? Agents.scopeSummary(item, { kind: 'login' }) : 'Only for logins', !isLogin],
    ['2fa', '2FA code only', hasTotp ? 'Just the code, nothing else' : 'No 2FA code saved', !hasTotp],
    ['fields', 'Choose fields', 'Pick exactly what it can use', !parts.length],
  ];
  return `<div class="ag-form">
    ${label ? `<div class="ag-lbl">${label}</div>` : ''}
    <div class="ag-opts" role="radiogroup">${opts.map(([v, b, s, dis]) => `<label class="ag-opt${dis ? ' dis' : ''}">
      <input type="radio" name="ag-scope" class="ag-scope" value="${v}"${scope.kind === v ? ' checked' : ''}${dis ? ' disabled' : ''}>
      <span class="ag-grow"><b>${b}</b><span>${esc(s)}</span></span>${def === v ? '<em class="ag-def">Default</em>' : ''}</label>`).join('')}</div>
    ${ssoChoices.length ? `<div class="ag-sso"${scope.kind === 'login' ? '' : ' hidden'}><div class="ag-lbl">Also allow sign-in with</div>
      <div class="ag-providers">${ssoChoices.map(v => [v, Agents.SSO_LABELS[v]]).map(([v, l]) => `<label class="ag-checkline"><input type="checkbox" class="ag-sso-p" value="${v}"${scope.sso?.includes(v) ? ' checked' : ''}> ${esc(l)}</label>`).join('')}</div>
      <span class="ag-note">Requires a separate login for that provider already allowed to this agent. Does not read email codes.</span></div>` : ''}
    <div class="ag-fields"${scope.kind === 'fields' ? '' : ' hidden'}>
      ${nonRcParts.map(p => `<label><input type="checkbox" value="${esc(p.key)}"${chosen.has(p.key) ? ' checked' : ''}> ${esc(p.label)}</label>`).join('')}
      ${rcParts.length ? `<label><input type="checkbox" class="ag-rc-group" data-rc-keys="${esc(JSON.stringify(rcAllKeys))}" data-rc-approved="${esc(JSON.stringify(rcApprovedKeys))}"${rcAllApproved ? ' checked' : ''}> Recovery codes</label>` : ''}
      ${withheld ? `<span class="ag-note">${withheld} are never given to AI agents.</span>` : ''}
    </div>
    <div class="ag-lbl">For how long</div>
    <div class="ag-durs" role="radiogroup">
      ${keep ? `<label class="ag-dur"><input type="radio" name="ag-dur" value="keep" checked>As now (${esc(agentExpiry(current.expires_at))})</label>` : ''}
      ${AGENT_DURATIONS.map(([v, l]) => `<label class="ag-dur"><input type="radio" name="ag-dur" value="${v}"${dur === v ? ' checked' : ''}>${l}</label>`).join('')}
    </div>
    <label class="ag-checkline"><input type="checkbox" class="ag-ask"${current?.ask_every_time ? ' checked' : ''}> Ask me every time it uses it</label>
    <details class="ag-more"${current?.commands?.length ? ' open' : ''}><summary>Advanced: command restrictions</summary>
      <label class="ag-cmds"><span>Only these commands</span><input type="text" class="ag-commands" placeholder="e.g. psql, curl" value="${esc((current?.commands || []).join(', '))}"></label>
    </details>
  </div>`;
}

function mountGrantForm(box) {
  box.querySelectorAll('input.ag-scope').forEach(r => r.addEventListener('change', () => {
    box.querySelector('.ag-fields').hidden = box.querySelector('input.ag-scope:checked')?.value !== 'fields';
    const sso = box.querySelector('.ag-sso');
    if (sso) sso.hidden = box.querySelector('input.ag-scope:checked')?.value !== 'login';
  }));
  // Set indeterminate on the rc-group checkbox when only some codes were approved.
  const rcGroup = box.querySelector('.ag-rc-group');
  if (rcGroup) {
    const approved = JSON.parse(rcGroup.dataset.rcApproved || '[]');
    const all = JSON.parse(rcGroup.dataset.rcKeys || '[]');
    if (approved.length > 0 && approved.length < all.length) {
      rcGroup.indeterminate = true;
      rcGroup.checked = false;
    }
    // A click on indeterminate → checked (all); checked → unchecked (none).
    // The browser clears indeterminate on any change, so we just need to
    // ensure a click on indeterminate goes to checked, not unchecked.
    rcGroup.addEventListener('click', () => {
      // indeterminate is already false here (browser cleared it).
      // If the previous state was indeterminate the browser sets checked=false;
      // we want checked=true (select all) in that case.
      if (!rcGroup._wasIndeterminate) return;
      rcGroup._wasIndeterminate = false;
      rcGroup.checked = true;
    });
    rcGroup.addEventListener('mousedown', () => {
      rcGroup._wasIndeterminate = rcGroup.indeterminate;
    });
  }
}

function readGrantForm(box, current) {
  const kind = box.querySelector('input.ag-scope:checked')?.value;
  if (!kind) throw new Error('Pick what it can use');
  const scope = kind === 'fields'
    ? { kind, parts: [...box.querySelectorAll('.ag-fields input')].flatMap(i => {
        if (i.classList.contains('ag-rc-group')) {
          if (i.indeterminate) return JSON.parse(i.dataset.rcApproved || '[]');
          if (i.checked) return JSON.parse(i.dataset.rcKeys || '[]');
          return [];
        }
        return i.checked ? [i.value] : [];
      }) }
    : { kind };
  if (kind === 'fields' && !scope.parts.length) throw new Error('Pick at least one field');
  const sso = kind === 'login' ? [...box.querySelectorAll('.ag-sso-p:checked')].map(i => i.value) : [];
  if (sso.length) scope.sso = sso;
  const dur = box.querySelector('.ag-dur input:checked')?.value ?? '';
  return {
    scope,
    expiresAt: dur === 'keep' ? current?.expires_at ?? null : durationToIso(dur),
    askEveryTime: box.querySelector('.ag-ask').checked,
    commands: box.querySelector('.ag-commands').value.split(',').map(s => s.trim()).filter(Boolean),
  };
}

const pickRowHTML = (i, extra = '') => `<button type="button" data-id="${esc(i.id)}"><span class="ag-radio"></span>${itemAvatar(i)}
  <span class="ag-grow"><span class="ag-t1">${esc(i.title || 'Untitled')}</span>${extra}
  <span class="ag-t2">${i._shared ? `Shared · ${esc(i._sharedBy)}${(i.urls || [])[0] ? ' · ' : ''}` : ''}${esc((i.urls || [])[0] || (i._shared ? '' : Vault.TYPES[i.type]?.label || ''))}</span></span></button>`;

function mountPick(pick, selectedId, onPick) {
  const buttons = pick.querySelectorAll('button');
  const mark = (button, selected) => {
    button.classList.toggle('sel', selected);
    button.setAttribute('aria-pressed', String(selected));
  };
  buttons.forEach(b => {
    mark(b, b.dataset.id === selectedId);
    b.addEventListener('click', () => {
      buttons.forEach(x => mark(x, x === b));
      onPick(itemById(b.dataset.id));
    });
  });
}

// A searchable list of vault items (and items shared with the user); `onPick(item)`.
function mountAddPicker(container, have, selected, toggle) {
  container.innerHTML = `<input type="text" class="ag-search" placeholder="Search the vault…" aria-label="Search the vault"><div class="ag-pick ag-multi"></div>`;
  const input = container.querySelector('.ag-search');
  const pick = container.querySelector('.ag-pick');
  const mark = b => b.setAttribute('aria-pressed', String(selected.has(b.dataset.id)));
  const show = () => {
    const items = _agentsItems.filter(i => !have.has(i.id));
    const found = input.value.trim() ? Agents.searchCandidates(input.value, items) : items;
    pick.innerHTML = found.map(i => pickRowHTML(i)).join('') || '<div class="ag-note">No accounts available to add.</div>';
    pick.querySelectorAll('button').forEach(b => {
      mark(b);
      b.addEventListener('click', () => { toggle(itemById(b.dataset.id)); mark(b); });
    });
  };
  input.addEventListener('input', show);
  show();
  return show;
}

// Suggest matches to the request first. The user can search the whole vault
// and explicitly pick another account. Warnings always refer to the request's
// host, not the user's search (the login still has to cover the sign-in site).
function mountRequestPicker(container, r, agent, onPick) {
  const suggested = Agents.candidates(r.query, _agentsItems, Infinity);
  const host = Agents.hostOfQuery(r.query);
  const has = new Set((agent?.grants || []).map(g => g.item_id));
  container.innerHTML = `<input type="text" class="ag-search" placeholder="Search the vault…" aria-label="Search the vault"><div class="ag-pick"></div>`;
  const input = container.querySelector('.ag-search');
  const pick = container.querySelector('.ag-pick');
  let selectedId;
  const show = () => {
    const query = input.value.trim();
    const found = query ? Agents.searchCandidates(query, _agentsItems, Infinity) : suggested;
    pick.innerHTML = found.map(i => {
      const elsewhere = host && i.type === 'login' && !Vault.loginCoversHost(i.urls || [], host);
      return pickRowHTML(i, `${has.has(i.id) ? '<span class="ag-pill muted">Already allowed</span>' : ''}
        ${elsewhere ? `<span class="ag-t2 ag-warn">Saved for ${esc(Agents.hostOfQuery((i.urls || [])[0]) || 'another site')}, not ${esc(host)}: add the site to it to sign in there</span>` : ''}`);
    }).join('') || (query ? '<div class="ag-note">No accounts match your search.</div>'
      : `<div class="ag-note">No account in your vault matches <b>${esc(r.query || 'this')}</b>. Search for another account, deny the request, or save the login${host ? ` for ${esc(host)}` : ''} first.</div>`);
    mountPick(pick, selectedId, item => { selectedId = item.id; onPick(item); });
  };
  input.addEventListener('input', show);
  show();
}

async function renderRecoveryRequest(detail, r, agent) {
  detail.innerHTML = `<div class="ag-t1 ag-lg">Allow one npm recovery code?</div>
    <div class="ag-note"><b>${esc(agent?.name || 'An agent')}</b> is asking to use a code from <b>${esc(itemTitle(r.item_id))}</b> on <b>www.npmjs.com</b>. Only approve if you expect this sign-in.</div>
    <div class="ag-note">Approval reserves that code immediately. OTPilot won't send it again for this login, even if npm doesn't confirm the sign-in. Don't delete your original until you've checked the result.</div>
    <div data-recovery-choice></div><div class="ag-foot"><button type="button" class="ag-btn danger" data-act="deny">Deny</button><span class="ag-grow"></span><button type="button" class="ag-btn primary" data-act="allow" disabled>Allow once</button></div>`;
  detail.prepend(backLink('Requests', { kind: 'requests' }));
  const allow = detail.querySelector('[data-act=allow]');
  const choice = detail.querySelector('[data-recovery-choice]');
  detail.querySelector('[data-act=deny]').addEventListener('click', () => agentAct(detail, () => Agents.decide(r, 'deny')));
  try {
    const fields = await Agents.recoveryChoices(r);
    if (!fields.length) { choice.textContent = 'Save a recovery code in the login first.'; return; }
    choice.innerHTML = `<label>Recovery code <select><option value="">Choose a code</option>${fields.map((f, i) => `<option value="${esc(f.id)}"${f.reserved ? ' disabled' : ''}>Code ${i + 1}${f.reserved ? ' (reserved)' : ''}</option>`).join('')}</select></label>`;
    const select = choice.querySelector('select');
    select.addEventListener('change', () => { allow.disabled = !select.value; });
    allow.addEventListener('click', () => {
      if (select.value) void agentAct(detail, () => Agents.approveRecovery(agent, r, select.value));
    });
  } catch (e) { choice.textContent = agentError(e); }
}

// An agent's sign-in ended on a site the login doesn't cover, reached by a
// redirect from one it does: the two hosts as the agent's OTPilot reported
// them (their relation and the login checked here), its reason, and Deny /
// Add site.
// On a device where the agent's code wasn't checked, or the login wasn't
// allowed for it, the request itself takes the user through both (the grant
// as the server lists it, its scope shown) before Add site.
async function renderSiteRequest(detail, r, agent) {
  const who = esc(agent?.name || 'An agent');
  const g = agent?.grants.find(x => x.item_id === r.item_id);
  const here = !siteNeedsHere(agent, r);
  const wasStale = here && g && await adoptedStale(r, agent, g);
  if (!detail.isConnected) return;
  detail.innerHTML = `<div class="ag-head">${requestAv('site', true)}
    <div class="ag-grow"><div class="ag-t2">${who} · ${esc(noticeAgo(r.created_at))} · <span class="ag-left">${esc(requestLeft(r))}</span></div>
    <div class="ag-t1 ag-lg ag-wrap">${who} asks to add <b>${esc(r.query)}</b> to <b>${esc(itemTitle(r.item_id))}</b></div></div></div>
    <div class="ag-site-facts"><div class="ag-note">Checking…</div></div>
    ${here ? '' : adoptBoxHTML(agent, [g], { site: r })}
    ${wasStale ? `<div class="ag-warn ag-site-stale" role="note">${esc(`${agent.name}'s copy of ${itemTitle(g.item_id)} was older than the login, which changed since. After you add the site, ${agent.name} may have to sign in again.`)}</div>` : ''}
    ${r.reason ? `<div class="ag-quote">“${esc(r.reason)}”<span>Why the agent needs it</span></div>` : ''}
    <div class="ag-note">Adding it lets OTPilot fill this login on ${esc(r.query)} and its subdomains too, for you and for the agents you allow. The agent then gets the session it signed in to.</div>
    <div class="ag-foot"><button type="button" class="ag-btn danger" data-act="deny">Deny</button><span class="ag-grow"></span>
      <button type="button" class="ag-btn primary" data-act="allow" disabled>Add site</button></div>`;
  detail.prepend(backLink('Requests', { kind: 'requests' }));
  const allow = detail.querySelector('[data-act=allow]');
  if (!here) mountAdoptBox(detail, agent, [g], { publish: false, request: r });
  // The time left, kept current while the request is on screen.
  const left = detail.querySelector('.ag-left');
  const tick = setInterval(() => {
    if (!left.isConnected) clearInterval(tick);
    else detail.querySelectorAll('.ag-left').forEach(el => { el.textContent = requestLeft(r); });
  }, 15_000);
  detail.querySelector('[data-act=deny]').addEventListener('click', () => agentAct(detail, async () => {
    await Agents.decide(r, 'deny');
    // The sign-in then ends on that host: no "Needs your help" for it.
    const session = await SupabaseAuth.getSession().catch(() => null);
    if (session) await LoginActivity.siteDenied(session.user.id, r);
  }));
  // An own login written: stamped, shown and synced, also when answering the agent failed afterwards.
  const written = async () => { await stampLocalChange(); await reloadFromVault(await VaultKeys.getKey()); void silentPullSync(); };
  allow.addEventListener('click', () => agentAct(detail, async () => {
    let item;
    try { item = await Agents.addSite(agent, r); } catch (e) {
      if (e.siteAdded && !e.shared) await written().catch(() => {});
      throw e;
    }
    if (!item._shared) await written();
  }));
  const facts = detail.querySelector('.ag-site-facts');
  let check;
  try { check = await Agents.siteCheck(r, await VaultKeys.getKey()); } catch (e) { facts.innerHTML = `<div class="ag-err">${esc(agentError(e))}</div>`; return; }
  if (!facts.isConnected) return;
  facts.innerHTML = `<div class="ag-card ag-facts">
      <div class="ag-note">As reported by the agent's OTPilot</div>
      <div class="ag-fact"><span>Started on</span><b>${esc(check.from)}</b></div>
      <div class="ag-fact"><span>Ended on</span><b>${esc(check.host)}</b></div>
      <div class="ag-fact"><span>Same service</span><b>${check.relation === 'same' ? `Yes · ${esc(check.site)}` : 'No'}</b></div></div>
    ${check.wholeSite ? `<div class="ag-warn ag-site-wide">This adds ${esc(check.host)} and all of its subdomains (any site ending in .${esc(check.domain)}): OTPilot will fill this login on every one of them.</div>` : ''}
    ${check.relation === 'other' ? `<div class="ag-warn ag-site-warn">${esc(check.host)} belongs to another service than ${esc(check.from)}. Add it only if you know it's part of the same app.</div>` : ''}
    ${check.ok ? '' : `<div class="ag-err">${esc(check.why)}</div>`}`;
  allow.disabled = !check.ok || !here;
}

// Logins allowed here from an add_site request while the agent's copy was
// out of date: the request says so before Add site, also after the popup was
// closed and opened again. Kept in chrome.storage.session per request, with
// the agent, the item and the grant's revision then; gone with the request.
const ADOPTED_STALE = 'agentsAdoptedStale';
async function noteAdoptedStale(r, a, g) {
  const { [ADOPTED_STALE]: all = {} } = await chrome.storage.session.get(ADOPTED_STALE);
  all[r.id] = { agent: a.id, item: g.item_id, revision: g.revision };
  await chrome.storage.session.set({ [ADOPTED_STALE]: all });
}
async function adoptedStale(r, a, g) {
  const e = (await chrome.storage.session.get(ADOPTED_STALE))[ADOPTED_STALE]?.[r.id];
  return !!e && e.agent === a.id && e.item === g.item_id && e.revision === g.revision;
}
// The requests no longer waiting take their note with them.
async function pruneAdoptedStale(requests) {
  const { [ADOPTED_STALE]: all } = await chrome.storage.session.get(ADOPTED_STALE);
  if (!all) return;
  const waiting = new Set(requests.map(r => r.id));
  const kept = Object.fromEntries(Object.entries(all).filter(([id]) => waiting.has(id)));
  if (Object.keys(kept).length !== Object.keys(all).length) await chrome.storage.session.set({ [ADOPTED_STALE]: kept });
}

// Whether answering an add_site request needs this device first: the
// agent's code checked here, and its grant of the login allowed here with
// the scope the server lists.
function siteNeedsHere(agent, r) {
  const g = agent?.grants.find(x => x.item_id === r.item_id);
  return !!agent && !!g && (!agent.pinned || !g.here);
}

function renderAgentRequest(detail, r) {
  const a = agentById(r.agent_id);
  if (r.tool === 'npm_recovery') { void renderRecoveryRequest(detail, r, a); return; }
  if (r.tool === 'add_site') { void renderSiteRequest(detail, r, a); return; }
  const who = esc(a?.name || 'An agent');
  const head = `<div class="ag-head">${requestAv('use', true)}
    <div class="ag-grow"><div class="ag-t2">${r.item_id ? '' : 'Account request · '}${esc(noticeAgo(r.created_at))}</div>
    <div class="ag-t1 ag-lg ag-wrap">${who} asks to use <b>${esc(r.item_id ? itemTitle(r.item_id) : r.query || 'an account')}</b>${r.item_id ? ' now' : ''}</div></div></div>
    ${r.reason ? `<div class="ag-quote">“${esc(r.reason)}”<span>Reason the agent gave${r.tool ? ` · for <code>${esc(r.tool)}</code>` : ''}</span></div>` : ''}`;
  if (r.item_id) {
    // One use of an "ask every time" grant.
    detail.innerHTML = `${head}<div class="ag-note">You asked to approve every use of this account.</div>
      <div class="ag-foot"><button type="button" class="ag-btn danger" data-act="deny">Deny</button><span class="ag-grow"></span>
        <button type="button" class="ag-btn primary" data-act="allow">Allow this time</button></div>`;
    detail.prepend(backLink('Requests', { kind: 'requests' }));
    detail.querySelector('[data-act=deny]').addEventListener('click', () => agentAct(detail, () => Agents.decide(r, 'deny')));
    detail.querySelector('[data-act=allow]').addEventListener('click', () => agentAct(detail, () => Agents.decide(r, 'allow')));
    return;
  }
  detail.innerHTML = `${head}
    <div class="ag-lbl">1 · Which account</div><div class="ag-picker"></div>
    <div class="ag-grant"></div>
    ${SAFE_NOTE}
    <div class="ag-foot"><button type="button" class="ag-btn danger" data-act="deny">Deny</button><span class="ag-grow"></span>
      <button type="button" class="ag-btn primary" data-act="allow" disabled>Allow</button></div>`;
  detail.prepend(backLink('Requests', { kind: 'requests' }));
  let chosen = null;
  const allow = detail.querySelector('[data-act=allow]');
  let current = null;
  mountRequestPicker(detail.querySelector('.ag-picker'), r, a, item => {
    chosen = item;
    // An account the agent already has (it asked for more of it: its sign-in,
    // its 2FA code, a field; the reason says which): its permissions as they
    // are — a login's 2FA code only widened to the whole sign-in —, and
    // allowing changes that grant.
    const has = (a?.grants || []).filter(g => g.item_id === item.id);
    if (has.length > 1) {
      // Listed twice: nothing to start from, nothing written.
      current = null;
      detail.querySelector('.ag-grant').innerHTML = `<div class="ag-err ag-dup" role="alert">${esc(`OTPilot's server lists ${item.title || 'this account'} twice for ${a.name}, so it can't be changed here. Remove its access from the agent's page, then add it again.`)}</div>`;
      allow.disabled = true;
      allow.textContent = 'Allow';
      return;
    }
    current = has[0] ? frozenGrant(has[0]) : null;
    const start = current && { ...current, scope: item.type === 'login' && current.scope.kind === '2fa' ? { kind: 'login' } : current.scope };
    detail.querySelector('.ag-grant').innerHTML = agentGrantFormHTML(item, start, '2 · What it can use');
    mountGrantForm(detail);
    allow.disabled = false;
    allow.textContent = current ? `Update ${item.title || 'it'} for ${a?.name || 'the agent'}` : `Allow ${item.title || 'it'} for ${a?.name || 'the agent'}`;
  });
  detail.querySelector('[data-act=deny]').addEventListener('click', () => agentAct(detail, () => Agents.decide(r, 'deny')));
  allow.addEventListener('click', () => agentAct(detail, () => Agents.decide(r, 'allow', { agent: a, item: chosen, opts: readGrantForm(detail, current) })));
}

// ── Activity: grouped by day; one agent's ten at a time ──
// Kept per agent while the popup is open, so a redraw (every 10 s) shows what
// was loaded and only refreshes the newest page.
const _agentActivity = new Map(); // agentId → { items, more }

function activityDay(d) {
  if (d.toDateString() === new Date().toDateString()) return 'Today';
  if (d.toDateString() === new Date(Date.now() - 864e5).toDateString()) return 'Yesterday';
  return d.toLocaleDateString([], { day: 'numeric', month: 'short' });
}

const activityVerb = u => LoginActivity.title(u) || AGENT_ACTIONS[u.action] || u.action;

function activityRowsHTML(items, withAgent) {
  let day = '';
  return items.map(u => {
    const d = new Date(u.created_at);
    const label = activityDay(d);
    const head = label !== day ? `<div class="ag-day">${esc(label)}</div>` : '';
    day = label;
    const [cls, icon] = ACTION_STYLE[u.action] || ['', AG_I.pulse];
    const sub = [withAgent && (agentById(u.agent_id)?.name || 'An agent'), u.detail].filter(Boolean);
    const help = LoginActivity.help(u);
    return `${head}<div class="ag-log"><span class="ag-ai ${cls}">${icon}</span>
      <span class="ag-grow"><span class="ag-t1">${esc(activityVerb(u))}${u.item_id ? ` <b>${esc(itemTitle(u.item_id))}</b>` : ''}</span>
      ${sub.length ? `<span class="ag-t2">${sub.map(esc).join(' · ')}</span>` : ''}${help ? `<span class="ag-t2 ag-login-help">${esc(help)}</span>` : ''}</span>
      <time>${esc(d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }))}</time></div>`;
  }).join('');
}

function drawAgentActivity(box, agentId) {
  const st = _agentActivity.get(agentId);
  if (!box?.isConnected) return;
  if (!st) { box.innerHTML = '<div class="ag-note">Loading…</div>'; return; }
  if (st.error && !st.items.length) { box.innerHTML = `<div class="ag-note">${esc(st.error)}</div>`; return; }
  box.innerHTML = st.items.length
    ? `<div class="ag-card">${activityRowsHTML(st.items, false)}
      ${st.more ? `<button type="button" class="ag-more-row" data-act="more-activity"${st.loading ? ' disabled' : ''}>${st.loading ? 'Loading…' : 'Show more'}</button>` : ''}</div>
      ${st.error ? `<div class="ag-err">${esc(st.error)}</div>` : ''}`
    : '<div class="ag-note">Nothing yet.</div>';
  box.querySelector('[data-act=more-activity]')?.addEventListener('click', async () => {
    // The pending state lives in the cache, so a redraw meanwhile keeps the
    // button disabled; the answer is applied to whatever the cache holds then.
    const from = st.items[st.items.length - 1].id;
    _agentActivity.set(agentId, { ...st, loading: true, error: null });
    drawAgentActivity(box, agentId);
    let page = null, error = null;
    try { page = await Agents.activity(agentId, from); } catch (err) { error = agentError(err); }
    const cur = _agentActivity.get(agentId);
    if (page && cur.items[cur.items.length - 1]?.id === from) {
      const seen = new Set(cur.items.map(u => u.id));
      _agentActivity.set(agentId, { items: [...cur.items, ...page.items.filter(u => !seen.has(u.id))], more: page.more });
    } else {
      _agentActivity.set(agentId, { ...cur, loading: false, error }); // the list changed meanwhile: just stop
    }
    drawAgentActivity(document.querySelector(`.ag-activity[data-agent="${CSS.escape(agentId)}"]`), agentId);
  });
}

// The newest page, then what was loaded beyond it — only when the two
// overlap (or meet): with more new uses than a page in between, older pages
// are dropped and "Show more" goes on from the new page, no gap.
async function loadAgentActivity(agentId) {
  try {
    const page = await Agents.activity(agentId);
    const cur = _agentActivity.get(agentId);
    const oldest = page.items.length ? page.items[page.items.length - 1].id : Infinity;
    const older = (cur?.items || []).filter(u => u.id < oldest);
    const joins = !page.more || (cur?.items || []).some(u => u.id >= oldest);
    _agentActivity.set(agentId, joins && older.length
      ? { items: [...page.items, ...older], more: cur.more, loading: cur.loading }
      : { items: page.items, more: page.more });
  } catch (e) {
    if (!_agentActivity.has(agentId)) _agentActivity.set(agentId, { items: [], more: false, error: agentError(e) });
  }
}

async function mountAgentActivity(box, agentId) {
  drawAgentActivity(box, agentId);
  await loadAgentActivity(agentId);
  drawAgentActivity(document.querySelector(`.ag-activity[data-agent="${CSS.escape(agentId)}"]`), agentId);
}

// Every agent's latest uses (the 50 GET /agents returns), or one agent's,
// paged. With a single agent, its own list is the whole activity.
function renderAgentsActivity(detail) {
  const agents = _agentsData.agents.filter(a => a.status === 'active');
  const only = _agentsSel.agent || (agents.length === 1 ? agents[0].id : null);
  const all = _agentsData.activity || [];
  detail.innerHTML = `${agents.length > 1 ? `<div class="ag-filters" role="group" aria-label="Show the activity of">
      <button type="button" class="ag-filter"${only ? '' : ' aria-pressed="true"'} data-agent="">All agents</button>
      ${agents.map(a => `<button type="button" class="ag-filter" data-agent="${esc(a.id)}"${only === a.id ? ' aria-pressed="true"' : ''}>${esc(a.name)}</button>`).join('')}</div>` : ''}
    ${only ? `<div class="ag-activity" data-agent="${esc(only)}"></div>`
      : all.length ? `<div class="ag-card">${activityRowsHTML(all, true)}</div>${all.length >= 50 ? '<div class="ag-note">The latest 50. Pick an agent to see all of its activity.</div>' : ''}`
        : '<div class="ag-note">No agent has used an account yet.</div>'}
    ${_agentsData.activity_days ? `<div class="ag-note ag-retention">Activity is kept ${_agentsData.activity_days} days on your plan.</div>` : ''}`;
  detail.querySelectorAll('.ag-filter').forEach(b => b.addEventListener('click', () => goAgents({ kind: 'activity', ...(b.dataset.agent ? { agent: b.dataset.agent } : {}) })));
  if (only) mountAgentActivity(detail.querySelector('.ag-activity'), only);
}

// ── An agent ──
// A message for an agent's page, shown once after it re-renders.
let _agentsNote = null;

function renderActiveAgent(detail, a) {
  // Shown on its own agent's page only (another agent may be open meanwhile).
  const note = _agentsNote?.agentId === a.id ? _agentsNote.text : null;
  if (note) _agentsNote = null;
  // Its requests for an account still waiting: an account added here can answer one.
  const asks = (_agentsData.requests || []).filter(r => r.agent_id === a.id && !r.item_id);
  // Accounts another device allowed (on this device, with their item).
  const elsewhere = a.grants.filter(g => !g.here && itemById(g.item_id));
  // Each row opens the grant it shows.
  const shownGrants = a.grants.map(frozenGrant);
  const grantRow = (g, i) => {
    const item = itemById(g.item_id);
    const exp = agentExpiry(g.expires_at);
    const what = [!Agents.validScope(g.scope) ? 'Unknown permissions' : item ? Agents.scopeSummary(item, g.scope) : Agents.SCOPE_LABELS[g.scope.kind],
      exp === 'expired' ? '' : exp || 'until you revoke', g.commands.length && `only ${g.commands.join(', ')}`].filter(Boolean).join(' · ');
    return `<button type="button" class="ag-row" data-item="${esc(g.item_id)}" data-idx="${i}">${itemAvatar(item || { title: itemTitle(g.item_id) })}
      <span class="ag-grow"><span class="ag-t1">${esc(itemTitle(g.item_id))}</span><span class="ag-t2">${esc(what)}</span></span>
      ${g.duplicate ? '<span class="ag-pill bad">Listed twice</span>' : ''}
      ${exp === 'expired' ? '<span class="ag-pill bad">Expired</span>' : ''}
      ${g.stale ? '<span class="ag-pill warn">Copy out of date</span>' : item && !g.here ? '<span class="ag-pill muted">Not allowed here</span>' : ''}
      ${g.ask_every_time ? '<span class="ag-pill warn">Asks every time</span>' : ''}
      ${item?._shared ? `<span class="ag-pill muted">Shared · ${esc(item._sharedBy)}</span>` : ''}
      <span class="ag-chev">${AG_I.chev}</span></button>`;
  };
  detail.innerHTML = `
    <div class="ag-head">${agentAv(false, true)}
      <div class="ag-grow"><div class="ag-name"><span class="ag-t1 ag-lg">${esc(a.name)}</span></div>
        <div class="ag-t2">${Agents.clientLabel(a) ? `via <b>${esc(Agents.clientLabel(a))}</b> · ` : ''}${esc(a.machine || 'Unknown computer')} · connected ${esc(new Date(a.approved_at || a.created_at).toLocaleDateString([], { day: 'numeric', month: 'short' }))}${a.last_used_at ? ` · last used ${esc(noticeAgo(a.last_used_at))}` : ''}</div>${Agents.runtimeLabel(a) ? `<div class="ag-t2 ag-runtime">${esc(Agents.runtimeLabel(a))}</div>` : ''}${a.mcp_outdated && _agentsData.mcp_latest ? `<div class="ag-update">${esc(_agentsData.mcp_latest)} available: restart ${esc(Agents.clientLabel(a) || 'its app')} to load it, or update it if its version is pinned.</div>` : ''}</div>
      <button type="button" class="ag-icbtn" data-act="menu" aria-label="Agent options" aria-haspopup="menu">${AG_I.dots}</button>
    </div>
    ${a.keyChanged || !a.pinned || elsewhere.length ? adoptBoxHTML(a, elsewhere) : ''}
    ${note ? `<div class="ag-err">${esc(note)}</div>` : ''}
    ${agentStale(a) ? `<div class="ag-banner ag-stale"><div class="ag-grow"><div class="ag-t1">${a.last_used_at ? `Not used since ${esc(new Date(a.last_used_at).toLocaleDateString([], { day: 'numeric', month: 'short' }))}` : 'Never used'}</div>
      <div class="ag-t2">It still holds ${a.grants.length ? plural(a.grants.length, 'account', 'accounts') : 'its connection'}. Revoke it if you don't use it anymore.</div></div>
      <button type="button" class="ag-btn sm" data-act="revoke-stale">Revoke…</button></div>` : ''}
    ${agentsLimitCardHTML()}
    ${asks.map(r => `<div class="ag-banner" data-req="${esc(r.id)}"><i class="ag-dot"></i><div class="ag-grow"><div class="ag-t1">Asks for <b>${esc(r.query || 'an account')}</b></div>
      <div class="ag-t2">${r.reason ? `“${esc(r.reason)}” · ` : ''}${esc(noticeAgo(r.created_at))}</div></div>
      <button type="button" class="ag-btn sm primary" data-act="review">Review</button></div>`).join('')}
    <div class="ag-sec">What it can use${a.grants.length ? ` <span class="ag-count">${a.grants.length}</span>` : ''}
      <button type="button" class="ag-btn link sm" data-act="add"${a.pinned ? '' : ' disabled'}>${AG_I.plus}Add account</button></div>
    ${a.grants.length ? `<div class="ag-card">${shownGrants.map(grantRow).join('')}</div>` : '<div class="ag-note">Nothing yet. Add an account, or approve one when the agent asks.</div>'}
    ${a.last_used_at ? `<div class="ag-card ag-lastuse" data-agent="${esc(a.id)}"></div>`
      : `<div class="ag-card ag-hint" data-agent="${esc(a.id)}">${unusedHintHTML(agentTried(a.id))}</div>`}
    ${SAFE_NOTE}`;
  detail.prepend(backLink('Agents', { kind: 'agents' }));
  mountAgentsLimitCard(detail);
  if (a.last_used_at) mountLastUse(detail.querySelector('.ag-lastuse'), a);
  else mountUnusedHint(detail.querySelector('.ag-hint'), a);
  detail.querySelector('[data-act=menu]').addEventListener('click', e => openAgentMenu(e.currentTarget, a));
  detail.querySelector('[data-act=revoke-stale]')?.addEventListener('click', () => openRevokeDialog(a));
  mountAdoptBox(detail, a, elsewhere);
  detail.querySelectorAll('.ag-banner[data-req] [data-act=review]').forEach(b => b.addEventListener('click', () => {
    goAgents({ kind: 'request', id: b.closest('[data-req]').dataset.req, agent: a.id });
  }));
  detail.querySelectorAll('.ag-row[data-idx]').forEach(row => {
    const g = shownGrants[Number(row.dataset.idx)];
    row.addEventListener('click', () => openGrantSheet(a, g));
  });
  detail.querySelector('[data-act=add]').addEventListener('click', () => openAddSheet(a, asks));
  if (_agentsSel.adding && a.pinned) { _agentsSel.adding = false; openAddSheet(a, asks, _agentsSel.search); }
  // Opened from an item editor's "Edit": that account's permissions.
  const editing = _agentsSel.editItem && shownGrants.find(g => g.item_id === _agentsSel.editItem);
  _agentsSel.editItem = null;
  if (editing) openGrantSheet(a, editing, { pick: _agentsSel.pick, parts: _agentsSel.parts });
  if (_agentsSel.allowHere) {
    const row = detail.querySelector(`.ag-adopt-row[data-item="${CSS.escape(_agentsSel.allowHere)}"]`);
    _agentsSel.allowHere = null;
    row?.scrollIntoView({ block: 'center' });
    (row?.querySelector('[data-act=adopt]:not(:disabled)') || detail.querySelector('.ag-adopt [data-act=pin]'))?.focus();
  }
}

// An agent that never used anything: one that tried points to why in Activity,
// any other to how to add it. Activity is only kept for the plan's days, so
// the second can't say it never tried.
function agentTried(agentId) {
  return (_agentsData.activity || []).some(u => u.agent_id === agentId)
    || !!_agentActivity.get(agentId)?.items?.length;
}

function unusedHintHTML(tried) {
  return tried
    ? `<span class="ag-ai bad">${AG_I.warn}</span><span class="ag-grow"><span class="ag-t1">Not used yet</span>
      <span class="ag-t2">It tried: Activity says what stopped it.</span></span><button type="button" class="ag-btn sm" data-act="tried">See activity</button>`
    : `<span class="ag-ai run">${AG_I.terminal}</span><span class="ag-grow"><span class="ag-t1">Not used yet</span>
      <span class="ag-t2">No activity to show. If it isn't in your agent app yet, add it to start.</span></span><button type="button" class="ag-btn sm" data-act="setup">Show me how</button>`;
}

// The list only holds the latest 50 uses of all agents: when it's full, this
// agent's own activity is asked for, after the page is drawn.
async function mountUnusedHint(box, a) {
  const wire = b => {
    b.querySelector('[data-act=setup]')?.addEventListener('click', () => goAgents({ kind: 'setup', id: a.id }));
    b.querySelector('[data-act=tried]')?.addEventListener('click', () => goAgents({ kind: 'activity', agent: a.id }));
  };
  wire(box);
  if (agentTried(a.id) || (_agentsData.activity || []).length < 50) return;
  await loadAgentActivity(a.id);
  const shown = document.querySelector(`.ag-hint[data-agent="${CSS.escape(a.id)}"]`);
  if (!shown || !agentTried(a.id)) return;
  shown.innerHTML = unusedHintHTML(true);
  wire(shown);
}

// Its newest use, with a way to the rest.
async function mountLastUse(box, a) {
  const draw = () => {
    const box2 = document.querySelector(`.ag-lastuse[data-agent="${CSS.escape(a.id)}"]`);
    if (!box2) return;
    // A sign-in that never used the account isn't what "last used" refers to.
    const u = _agentActivity.get(a.id)?.items?.find(x => LoginActivity.counts(x));
    const [cls, icon] = (u && ACTION_STYLE[u.action]) || ['', AG_I.pulse];
    box2.innerHTML = `<span class="ag-ai ${cls}">${icon}</span><span class="ag-grow"><span class="ag-t2">Last used ${esc(noticeAgo(a.last_used_at))}</span>
      ${u ? `<span class="ag-t1">${esc(activityVerb(u))}${u.item_id ? ` <b>${esc(itemTitle(u.item_id))}</b>` : ''}${u.detail ? ` · ${esc(u.detail)}` : ''}</span>` : ''}</span>
      <button type="button" class="ag-btn link sm" data-act="activity">All activity ›</button>`;
    box2.querySelector('[data-act=activity]').addEventListener('click', () => goAgents({ kind: 'activity', agent: a.id }));
  };
  draw();
  await loadAgentActivity(a.id);
  draw();
}

// A ⋯ menu under `btn` (its items' HTML), in the view's layer.
function openAgentsMenu(btn, items) {
  const panel = agentsLayer().parentElement.getBoundingClientRect();
  const r = btn.getBoundingClientRect();
  setAgentsLayer(`<div class="ag-catch"></div><div class="ag-menu" role="menu" style="top:${Math.round(r.bottom - panel.top + 6)}px;right:${Math.round(panel.right - r.right)}px">${items}</div>`);
  const layer = agentsLayer();
  layer.querySelector('.ag-catch').addEventListener('click', closeAgentsOverlays);
  return layer.querySelector('.ag-menu');
}

function openAgentMenu(btn, a) {
  openAgentsMenu(btn, `
    <button type="button" role="menuitem" data-act="rename">${AG_I.edit}Rename</button>
    <button type="button" role="menuitem" data-act="setup">${AG_I.terminal}Add it to your agent app…</button>
    <button type="button" role="menuitem" data-act="activity">${AG_I.pulse}See its activity</button>
    <hr>
    <button type="button" role="menuitem" class="red" data-act="revoke">${AG_I.trash}Revoke agent…</button>`);
  const layer = agentsLayer();
  layer.querySelector('[data-act=rename]').addEventListener('click', () => { closeAgentsOverlays(); startRename(a); });
  layer.querySelector('[data-act=setup]').addEventListener('click', () => goAgents({ kind: 'setup', id: a.id }));
  layer.querySelector('[data-act=activity]').addEventListener('click', () => goAgents({ kind: 'activity', agent: a.id }));
  layer.querySelector('[data-act=revoke]').addEventListener('click', () => openRevokeDialog(a));
  layer.querySelector('[data-act=rename]').focus();
}

function startRename(a) {
  const wrap = document.querySelector('#agents-detail .ag-name');
  wrap.innerHTML = `<input type="text" class="ag-search ag-rename" maxlength="60" value="${esc(a.name)}" aria-label="Agent name">
    <button type="button" class="ag-btn primary sm" data-act="save-name">Save</button>
    <button type="button" class="ag-btn link sm" data-act="cancel-name">Cancel</button>`;
  const input = wrap.querySelector('input');
  input.focus();
  input.select();
  const save = () => {
    const name = input.value.trim();
    if (!name || name === a.name) { renderAgentsPanel(); return; }
    agentAct(wrap, () => Agents.rename(a.id, name));
  };
  wrap.querySelector('[data-act=save-name]').addEventListener('click', save);
  wrap.querySelector('[data-act=cancel-name]').addEventListener('click', () => renderAgentsPanel());
  input.addEventListener('keydown', e => {
    if (e.key === 'Enter') save();
    if (e.key === 'Escape') { e.stopPropagation(); renderAgentsPanel(); }
  });
}

function openRevokeDialog(a) {
  setAgentsLayer(`<div class="ag-dim"></div><div class="ag-modal" role="alertdialog" aria-modal="true" aria-label="Revoke ${esc(a.name)}">
    <span class="ag-av lg bad">${AG_I.trash}</span>
    <div class="ag-t1 ag-lg">Revoke ${esc(a.name)}?</div>
    <p>It loses ${a.grants.length ? `its ${plural(a.grants.length, 'account', 'accounts')}` : 'its access'} right away. What it already used can't be taken back: change those passwords if you no longer trust it.</p>
    <div class="ag-btns"><span class="ag-grow"></span><button type="button" class="ag-btn" data-act="cancel">Cancel</button>
      <button type="button" class="ag-btn dangerfill" data-act="revoke">Revoke agent</button></div></div>`);
  const modal = agentsLayer().querySelector('.ag-modal');
  agentsLayer().querySelector('.ag-dim').addEventListener('click', closeAgentsOverlays);
  modal.querySelector('[data-act=cancel]').addEventListener('click', closeAgentsOverlays);
  modal.querySelector('[data-act=revoke]').addEventListener('click', () => agentAct(modal, async () => {
    await Agents.remove(a.id);
    _agentsSel = { kind: 'agents' };
  }));
  modal.querySelector('[data-act=cancel]').focus();
}

// Single-account adds stay one step. A batch previews a separate scope for
// each item and never implicitly chooses an answer to a waiting request.
function openAddSheet(a, asks = [], search = '') {
  const have = new Set(a.grants.map(g => g.item_id));
  const ask = asks[asks.length - 1];
  const sheet = openAgentsSheet('Add accounts', `
    <div class="ag-sheet-h"><div class="ag-grow"><div class="ag-t1 ag-lg">Add accounts</div><div class="ag-t2">Choose what ${esc(a.name)} may use.</div></div>
      <button type="button" class="ag-icbtn plain" data-act="close" aria-label="Close">${AG_I.x}</button></div>
    <div class="ag-sheet-b"><div class="ag-picker"></div><div class="ag-grant"></div>
      <div class="ag-note ag-selection" role="status"></div>
      ${ask ? `<label class="ag-checkline ag-answer-row" hidden><input type="checkbox" class="ag-answers" checked> Answers its request for <b>${esc(ask.query || 'an account')}</b></label>` : ''}</div>
    <div class="ag-foot"><button type="button" class="ag-btn" data-act="cancel">Cancel</button><span class="ag-grow"></span>
      <button type="button" class="ag-btn primary" data-act="allow" disabled>Allow</button></div>`);
  const picker = sheet.querySelector('.ag-picker');
  const grant = sheet.querySelector('.ag-grant');
  const answerRow = sheet.querySelector('.ag-answer-row');
  const status = sheet.querySelector('.ag-selection');
  const allow = sheet.querySelector('[data-act=allow]');
  const cancel = sheet.querySelector('[data-act=cancel]');
  const picked = new Map();
  let review = false, batch = false, finished = false, added = 0;
  const summary = ({ item, form }) => {
    try {
      const opts = readGrantForm(form, null);
      const duration = form.querySelector('.ag-dur input:checked')?.parentElement.textContent.trim();
      return [Agents.scopeSummary(item, opts.scope), duration, opts.askEveryTime && 'Ask every time', opts.commands.length && 'Commands restricted'].filter(Boolean).join(' · ');
    } catch { return 'Choose permissions'; }
  };
  const render = () => {
    picker.hidden = review;
    grant.replaceChildren();
    const n = picked.size;
    if (!review && n === 1) grant.append(picked.values().next().value.form);
    if (review) for (const entry of picked.values()) {
      const row = document.createElement('details');
      row.className = 'ag-batch-account';
      row.innerHTML = `<summary><b>${esc(entry.item.title || 'Untitled')}</b><span></span></summary>`;
      const caption = row.querySelector('span');
      const update = () => { caption.textContent = summary(entry); };
      row.append(entry.form);
      row.addEventListener('input', update);
      update();
      grant.append(row);
    }
    status.textContent = added ? `${plural(added, 'account', 'accounts')} added · ${n} remaining` : n > 1 ? `${n} selected${ask ? ' · Answer its request separately from Requests.' : ''}` : '';
    if (answerRow) answerRow.hidden = batch || review || added > 0 || n !== 1;
    allow.disabled = !n;
    allow.textContent = review ? `Allow ${plural(n, 'account', 'accounts')}` : n > 1 ? `Review ${n} accounts` : n === 1 ? `Allow ${picked.values().next().value.item.title || 'it'}` : 'Allow';
    cancel.textContent = review ? 'Back' : 'Cancel';
  };
  const refreshPicker = mountAddPicker(picker, have, picked, item => {
    if (picked.has(item.id)) picked.delete(item.id);
    else {
      const form = document.createElement('div');
      form.innerHTML = agentGrantFormHTML(item, null);
      form.querySelectorAll('input[type=radio]').forEach(r => { r.name += `-${item.id}`; });
      mountGrantForm(form);
      picked.set(item.id, { item, form });
    }
    render();
  });
  sheet.addEventListener('ag-closed', () => { if (added && !finished) void renderAgentsPanel(); });
  sheet.querySelector('[data-act=close]').addEventListener('click', closeAgentsOverlays);
  cancel.addEventListener('click', () => {
    if (review) { review = batch = false; render(); picker.querySelector('input').focus(); }
    else closeAgentsOverlays();
  });
  allow.addEventListener('click', () => {
    if (!review && picked.size > 1) {
      review = batch = true;
      render();
      grant.querySelector('summary')?.focus();
      return;
    }
    void agentAct(sheet, async () => {
      const entries = [...picked.values()];
      const prepared = entries.map(({ item, form }) => {
        try { return { item, opts: { ...readGrantForm(form, null), createOnly: true } }; }
        catch (e) { form.closest('details')?.setAttribute('open', ''); throw new Error(`${item.title || 'Account'}: ${e.message}`); }
      });
      const answers = !batch && !added && ask && sheet.querySelector('.ag-answers')?.checked;
      const failures = [];
      sheet.dataset.agSaving = '';
      try {
        for (const { item, opts } of prepared) {
          try { await Agents.grant(a, item, opts); }
          catch (e) { failures.push(`${item.title || 'Account'}: ${agentError(e)}`); continue; }
          have.add(item.id);
          picked.delete(item.id);
          added++;
          if (answers) await Agents.answer(ask, 'allow', item.id).catch(e => {
            const gone = e.status === 404 || (e.status === 400 && /already answered|expired/.test(e.message));
            if (!gone) _agentsNote = { agentId: a.id, text: `${item.title || 'The account'} is added, but its request couldn't be answered (${agentError(e)}). Answer it from Requests.` };
          });
        }
      } finally { delete sheet.dataset.agSaving; }
      if (failures.length) {
        refreshPicker();
        render();
        throw new Error(failures.join(' · '));
      }
      finished = true;
    });
  });
  const input = picker.querySelector('input');
  if (search) { input.value = search; refreshPicker(); }
  input.focus();
}

// An account the agent can use: its permissions, changed or removed here.
// One that's expired opens to be renewed (an hour by default).
// `pick` (not saved until Save): 'login' picks "Everything to sign in", with
// the providers in sight. `parts`: chosen fields still missing, pointed at and
// left unticked.
function openGrantSheet(a, g, { pick, parts = [] } = {}) {
  const item = itemById(g.item_id);
  const expired = agentExpiry(g.expires_at) === 'expired';
  // Listed twice for this agent: only removing it is offered.
  const twice = g.duplicate || Agents.listedTwice(a).has(g.item_id);
  const editable = item && a.pinned && !twice;
  const sheet = openAgentsSheet(itemTitle(g.item_id), `
    <div class="ag-sheet-h">${itemAvatar(item || { title: itemTitle(g.item_id) })}<div class="ag-grow"><div class="ag-t1 ag-lg">${esc(itemTitle(g.item_id))}</div>
      <div class="ag-t2">${esc(a.name)} can use it${g.updated_at ? ` since ${esc(new Date(g.updated_at).toLocaleDateString())}` : ''}</div></div>
      <button type="button" class="ag-icbtn plain" data-act="close" aria-label="Close">${AG_I.x}</button></div>
    <div class="ag-sheet-b">
      ${expired ? '<div class="ag-banner"><i class="ag-dot"></i><div class="ag-grow ag-t2">Expired. Pick how long to renew it for.</div></div>' : ''}
      ${item?.type === 'login' && !item._shared ? Vault.mixedProviders(item.urls || []).map(m => `<div class="ag-banner ps-agent-notice"><i class="ag-dot"></i><div class="ag-grow ag-t2">This login mixes ${esc(m.otherUrls.join(', '))} with ${esc(m.name)}. To let ${esc(a.name)} sign in with ${esc(m.name)}, open it in Vault and choose Separate…</div></div>`).join('') : ''}
      ${editable && !g.here ? `<div class="ag-note ag-elsewhere">Allowed on another device. Saving here also lets this device keep ${esc(a.name)}'s copy current.</div>` : ''}
      ${twice ? `<div class="ag-err ag-dup" role="alert">${esc(`OTPilot's server lists ${itemTitle(g.item_id)} twice for ${a.name}, so it can't be changed here. Remove its access, then add it again.`)}</div>`
        : editable ? `<div class="ag-grant">${agentGrantFormHTML(item, g)}</div>`
        : `<div class="ag-note">${item ? 'Check this agent\'s code on this device to change what it can use.' : 'This account isn\'t on this device: you can only remove it here.'}</div>`}
    </div>
    <div class="ag-foot"><button type="button" class="ag-btn danger" data-act="remove">${AG_I.trash}Remove access</button><span class="ag-grow"></span>
      <button type="button" class="ag-btn" data-act="cancel">Cancel</button>
      ${editable ? `<button type="button" class="ag-btn primary" data-act="save">${expired ? 'Renew' : 'Save'}</button>` : ''}</div>`);
  if (editable) mountGrantForm(sheet);
  sheet.querySelector('[data-act=close]').addEventListener('click', closeAgentsOverlays);
  sheet.querySelector('[data-act=cancel]').addEventListener('click', closeAgentsOverlays);
  sheet.querySelector('[data-act=remove]').addEventListener('click', () => agentAct(sheet, () => Agents.ungrant(a.id, g.item_id)));
  sheet.querySelector('[data-act=save]')?.addEventListener('click', () => agentAct(sheet, () => Agents.grant(a, item, readGrantForm(sheet, g))));
  const login = pick === 'login' && sheet.querySelector('input.ag-scope[value="login"]:not(:disabled)');
  if (login && !login.checked) { login.checked = true; login.dispatchEvent(new Event('change')); }
  const boxes = parts.map(k => sheet.querySelector(`.ag-fields input[value="${CSS.escape(k)}"]`)).filter(Boolean);
  boxes.forEach(b => b.closest('label').classList.add('ag-missing'));
  const box = boxes[0];
  focusAgentsOverlay(sheet, box || sheet.querySelector('input.ag-scope:checked'));
  (box || (pick === 'login' && sheet.querySelector('.ag-sso:not([hidden])')))?.scrollIntoView?.({ block: 'center' });
}

// ── Adding it to the agent app ──
function renderAgentSetup(detail, a) {
  detail.innerHTML = `<div><div class="ag-t1 ag-lg">Add it to your agent</div>
      <div class="ag-t2 ag-wrap">${esc(a.name)} is connected on <b>${esc(a.machine || 'its computer')}</b>. Add OTPilot to the app you use there:</div></div>
    <div class="ag-card">${AGENT_SETUP.map(([name, where, cmd, note], i) => `<div class="ag-setup-row">
      <div class="ag-grow"><div class="ag-t1 ag-wrap">${esc(name)} <span class="ag-t2 ag-inline ag-wrap">${esc(where)}</span></div><pre class="ag-mono">${esc(cmd)}</pre>${note ? `<div class="ag-t2 ag-wrap">${esc(note)}</div>` : ''}</div>
      <button type="button" class="ag-btn sm" data-copy="${i}">${AG_I.copy}Copy</button></div>`).join('')}</div>
    <div class="ag-safe">${AG_I.terminal}<span>A second agent on that computer, or connected with <code>--profile</code>? Add <code>--profile &lt;name&gt;</code> after <code>@otpilot/mcp@latest</code>, as <code>connect</code> printed.</span></div>`;
  detail.prepend(backLink(a.name, { kind: 'agent', id: a.id }));
  detail.querySelectorAll('[data-copy]').forEach(b => b.addEventListener('click', async () => {
    if (await copyText(AGENT_SETUP[b.dataset.copy][2])) setStatus('Copied');
  }));
}

document.getElementById('nav-agents').addEventListener('click', () => showView('agents'));
document.getElementById('agents-connect').addEventListener('click', () => goAgents({ kind: 'connect' }));

// The window opened for agents waiting, asked to show a new one (the
// background focused it): back to the Agents view only from Home or Generate
// (the vault editor, Settings, Sync or Team may hold unsaved input — the dot
// on Agents says it then), or its list redrawn like the timer's: checked
// again after the request, so a form opened meanwhile stays.
if (AGENTS_WINDOW) chrome.runtime.onMessage.addListener(msg => {
  if (msg?.action !== 'agentsShow') return;
  const panel = document.getElementById('agents-panel');
  if (panel.style.display === 'none') {
    const shown = id => document.getElementById(id)?.style.display !== 'none';
    if (shown('home-view') || shown('generate-panel')) showView('agents');
    return;
  }
  if (agentsBusy(panel)) return;
  void showAgentsAgain();
});
// The list asked for again (numbered first, like a refresh's).
function showAgentsAgain() {
  const seq = ++_agentsFetch;
  // The account asked about first; the list at once, so the order holds.
  return Promise.all([SupabaseAuth.getSession(), Agents.list()])
    .then(([session, data]) => renderAgentsPanel({ data, seq, user: session?.user?.id }), () => {});
}

// While the Agents view is open, new requests and agents waiting show up on
// their own (every 10 s): redrawn only when that changed, and never under a
// form, sheet, menu or dialog the user has open.
const agentsShape = d => JSON.stringify([
  (d?.agents || []).map(a => [a.id, a.status, a.name, a.client, a.mcp_version, a.mcp_outdated, a.grants.map(g => [g.item_id, g.revision, g.expires_at, g.ask_every_time, g.here, g.stale])]),
  (d?.requests || []).map(r => r.id),
  (d?.help || []).map(c => [c.key, c.at, c.why]),
  d?.usage ? [d.usage.used, d.usage.limit, d.usage.trial_available, d.usage.resets_at] : null,
  d?.limits ? [d.limits.agents, d.limits.uses] : null,
  (d?.activity || []).slice(0, 8).map(u => u.id ?? u.created_at),
  // What the page says from the plan and npm (a plan change, a new MCP).
  d?.activity_days ?? null, d?.mcp_latest ?? null,
]);
const agentsBusy = panel => panel.querySelector('#agents-layer > *, .ag-grant:not(:empty), .ag-rename')
  || (panel.contains(document.activeElement) && /INPUT|SELECT|TEXTAREA/.test(document.activeElement.tagName));
// Under an open form, what waits is still counted: the Requests tab and the
// rail's dot show a new request, which the next redraw lists.
function countAgentsWaiting(d) {
  const n = (d.agents || []).filter(a => a.status === 'pending').length + (d.requests || []).length + (d.help || []).length;
  updateAgentsDot(n);
  const tab = document.querySelector('#agents-tabs .ag-tab[data-tab=requests]');
  if (!tab) return;
  tab.querySelector('.ag-count')?.remove();
  if (n) tab.insertAdjacentHTML('beforeend', `<span class="ag-count warn">${n}</span>`);
}

async function refreshAgentsView() {
  const panel = document.getElementById('agents-panel');
  if (!panel || panel.style.display === 'none' || document.visibilityState !== 'visible' || !_agentsData) return;
  // Numbered before it's asked for: a refresh answered after a newer list
  // (another refresh's, or a render's) was asked for draws nothing.
  const seq = ++_agentsFetch;
  let fresh, user;
  try {
    user = (await SupabaseAuth.getSession())?.user.id;
    fresh = await Agents.list();
    if (seq !== _agentsFetch || seq < _agentsShown) return;
    await Agents.grantStates(fresh.agents, _agentsItems);
    if ((await SupabaseAuth.getSession())?.user.id !== user) return;
    fresh.help = await LoginActivity.sync(fresh, user);
  } catch { return; }
  // Checked again: a newer list, or a form, may have come meanwhile.
  if (seq !== _agentsFetch || seq < _agentsShown) return;
  if (panel.style.display === 'none') return;
  // The same as on screen: that list is now this one (an older one asked for
  // before it is dropped too).
  if (agentsShape(fresh) === agentsShape(_agentsData)) { _agentsShown = _agentsNewest = Math.max(_agentsNewest, seq); return; }
  if (agentsBusy(panel)) { countAgentsWaiting(fresh); tellBell(fresh.help); return; }
  return renderAgentsPanel({ data: fresh, seq, user });
}
setInterval(refreshAgentsView, 10_000);
// Back to the popup (a window that lost the focus): at once.
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') void refreshAgentsView(); });

// ── The editor's "AI agents" section (saved logins) ─────────────────────────
// Which agents can use this item. Adding one opens a permissions sheet;
// confirming there applies at once, not on the editor's Save.

function agentsSectionHTML(acc) {
  return acc?._id ? `<div class="acc-field ag-editor" data-id="${esc(acc._id)}" hidden></div>` : '';
}

function editorAgentIdentity(agent, active) {
  const machineOf = a => a.machine?.trim() || 'Unknown computer';
  const machine = machineOf(agent);
  const comparable = s => s.replace(/\s+/g, ' ').trim().toLowerCase();
  // Use the entire ID, not a row number or a possibly colliding prefix.
  // Compare across the active roster so the label survives granting/revoking.
  const duplicate = active.some(a => a.id !== agent.id && comparable(a.name) === comparable(agent.name)
    && comparable(machineOf(a)) === comparable(machine));
  const id = duplicate ? `ID: ${agent.id}` : '';
  return { machine, id, label: [agent.name, machine, id].filter(Boolean).join(' · ') };
}

function openEditorAgentSheet(item, active, available, onGrant) {
  const sheet = openAgentsSheet('Add agent access', `
    <div class="ag-sheet-h"><div class="ag-grow"><div class="ag-t1 ag-lg">Add agent access</div>
      <div class="ag-t2">${esc(item.title)}</div></div></div>
    <div class="ag-sheet-b">
      ${available.length ? `<label class="ag-lbl" for="editor-agent-choice">Agent</label>
        <select id="editor-agent-choice" class="ag-search"><option value="">Choose an agent</option>
          ${available.map(a => `<option value="${esc(a.id)}">${esc(editorAgentIdentity(a, active).label)}</option>`).join('')}</select>
        <div class="ag-grant" hidden><p class="ag-note ag-wrap" data-agent-recipient></p>${agentGrantFormHTML(item, null)}</div>`
        : `<div class="ag-note">${active.length ? 'Check an agent’s code on this device in Agents before giving it access.' : 'Connect an agent before giving it access to this login.'}</div>`}
    </div>
    <div class="ag-foot"><span class="ag-grow"></span><button type="button" class="ag-btn" data-act="cancel">Cancel</button>
      ${available.length ? '<button type="button" class="ag-btn primary" data-act="allow" disabled>Allow access</button>'
        : `<button type="button" class="ag-btn primary" data-act="setup">${active.length ? 'Manage in Agents' : 'Connect an agent'}</button>`}</div>`);
  sheet.querySelector('[data-act=cancel]').addEventListener('click', closeAgentsOverlays);
  const choice = sheet.querySelector('select');
  if (!choice) {
    sheet.querySelector('[data-act=setup]').addEventListener('click', () => {
      _agentsSel = active.length ? { kind: 'agents' } : { kind: 'connect' };
      showView('agents');
    });
    focusAgentsOverlay(sheet);
    return;
  }
  const allow = sheet.querySelector('[data-act=allow]');
  const form = sheet.querySelector('.ag-grant');
  mountGrantForm(form);
  const recipient = form.querySelector('[data-agent-recipient]');
  choice.addEventListener('change', () => {
    form.hidden = allow.disabled = !choice.value;
    recipient.textContent = choice.value ? `Grant access to ${choice.selectedOptions[0].textContent}` : '';
  });
  allow.addEventListener('click', async () => {
    const agent = available.find(a => a.id === choice.value);
    if (!agent) return;
    const unlock = lockControls(sheet);
    sheet.querySelector('.ag-err')?.remove();
    sheet.dataset.agSaving = '';
    try {
      const opts = readGrantForm(form, null);
      await Agents.grant(agent, item, { ...opts, createOnly: true });
      delete sheet.dataset.agSaving;
      closeAgentsOverlays();
      onGrant(agent, opts);
    } catch (e) {
      delete sheet.dataset.agSaving;
      unlock();
      sheet.querySelector('.ag-sheet-b').insertAdjacentHTML('beforeend', `<div class="ag-err" role="alert">${esc(agentError(e))}</div>`);
    }
  });
  focusAgentsOverlay(sheet, choice);
}

async function mountAgentsSection(body) {
  const box = body.querySelector('.ag-editor');
  if (!box) return;
  const itemId = box.dataset.id;
  if (!(await SupabaseAuth.getSession().catch(() => null))) return;
  let active;
  try { active = (await Agents.list()).agents.filter(a => a.status === 'active'); } catch { return; }
  const key = await VaultKeys.getKey();
  const item = key ? (await Agents.vaultItems(key)).find(i => i.id === itemId) : null;
  if (!item || !box.isConnected) return; // not saved yet, or editor closed
  const states = list => Agents.grantStates(list, [item]).then(() => list);
  await states(active);
  const draw = () => {
    const withIt = active.filter(a => a.grants.some(g => g.item_id === itemId));
    const without = active.filter(a => a.pinned && !withIt.includes(a));
    box.innerHTML = `<label>AI agents</label>
      ${withIt.length ? `<div class="ag-card">${withIt.map(a => {
        const g = a.grants.find(x => x.item_id === itemId);
        const identity = editorAgentIdentity(a, active);
        const edit = esc(`Edit access for ${identity.label}`), remove = esc(`Remove access for ${identity.label}`);
        return `<div class="ag-card-row" data-agent="${esc(a.id)}">${agentAv(false)}<div class="ag-grow"><div class="ag-t1 ag-wrap">${esc(a.name)}</div>
          <div class="ag-t2 ag-wrap">${esc(identity.machine)}</div>${identity.id ? `<div class="ag-t2 ag-wrap">${esc(identity.id)}</div>` : ''}
          <div class="ag-t2">${esc((Agents.validScope(g.scope) && Agents.scopeSummary(item, g.scope)) || 'Unknown permissions')}${g.ask_every_time ? ' · asks every time' : ''}</div>
          ${g.here ? '' : `<div class="ag-t2 ag-warn ag-elsewhere">${esc(elsewhereText(a, item, g))}</div>
            <button type="button" class="ag-btn link sm" data-act="allow-here">Allow on this device…</button>`}</div>
          <button type="button" class="ag-btn link sm" data-act="edit" aria-label="${edit}" title="${edit}">Edit</button>
          <button type="button" class="ag-x" aria-label="${remove}" title="${remove}">✕</button></div>`;
      }).join('')}</div>` : ''}
      <div class="ag-btns">
        ${withIt.length ? '<button type="button" class="ag-btn link sm" data-act="manage">Manage in Agents</button>' : '<span class="ag-note">No agents</span>'}
        ${!withIt.length || without.length ? `<button type="button" class="ag-icbtn" data-act="add" aria-label="Add agent access" aria-haspopup="dialog">${AG_I.plus}</button>` : ''}
      </div>
      ${withIt.length ? '<div class="ag-note">Agents aren’t given these values. Changes here apply now.</div>' : ''}`;
    box.hidden = false;
    const act = async fn => {
      const unlock = lockControls(box, 'button, select');
      box.querySelector('.ag-err')?.remove();
      try { await fn(); active = await states((await Agents.list()).agents.filter(a => a.status === 'active')); draw(); } catch (e) {
        unlock();
        box.insertAdjacentHTML('beforeend', `<div class="ag-err">${esc(agentError(e))}</div>`);
      }
    };
    box.querySelectorAll('.ag-card-row[data-agent]').forEach(row => {
      row.querySelector('.ag-x').addEventListener('click', () => act(() => Agents.ungrant(row.dataset.agent, itemId)));
      // Its permissions (scope, duration, ask every time, commands) are
      // changed in the Agents view's sheet.
      row.querySelector('[data-act=edit]').addEventListener('click', () => {
        _agentsSel = { kind: 'agent', id: row.dataset.agent, editItem: itemId };
        showView('agents');
      });
      // Allowed on another device: adopted on the agent's page (its code first).
      row.querySelector('[data-act=allow-here]')?.addEventListener('click', () => {
        _agentsSel = { kind: 'agent', id: row.dataset.agent };
        showView('agents');
      });
    });
    box.querySelector('[data-act=add]')?.addEventListener('click', () => {
      openEditorAgentSheet(item, active, without, (agent, opts) => {
        agent.grants.push({ item_id: itemId, scope: opts.scope, ask_every_time: opts.askEveryTime });
        if (!box.isConnected) return;
        draw();
        [...box.querySelectorAll('.ag-card-row')].find(row => row.dataset.agent === agent.id)?.querySelector('[data-act=edit]').focus();
      });
    });
    box.querySelector('[data-act=manage]')?.addEventListener('click', () => {
      _agentsSel = { kind: 'agent', id: withIt[0].id };
      showView('agents');
    });
  };
  draw();
}

// What a grant allowed on another device means for this login here.
function elsewhereText(a, item, g) {
  return g.stale
    ? `${a.name} uses an older copy of this login: allow it on this device to update it.`
    : `Allowed on another device: edits made here won't reach ${a.name} until you allow it here.`;
}

// After a save: the logins just changed that agents hold through a grant
// another device allowed (their copies weren't updated) are named in the
// vault, with the way to allow them here. Grants allowed here were updated
// as usual (Agents.syncCopies).
async function noteOutdatedAgentCopies(itemIds) {
  if (!itemIds.length || !(await SupabaseAuth.getSession().catch(() => null))) return;
  let agents, byId;
  try {
    const key = await VaultKeys.getKey();
    if (!key) return;
    const items = (await Agents.vaultItems(key)).filter(i => itemIds.includes(i.id));
    byId = new Map(items.map(i => [i.id, i]));
    agents = (await Agents.list()).agents.filter(a => a.status === 'active');
    await Agents.grantStates(agents, items);
  } catch { return; }
  // Just saved here and not allowed here: the agent's copy is older, whatever
  // the clocks say (no `stale` needed).
  const found = agents.flatMap(a => a.grants.filter(g => byId.has(g.item_id) && !g.here && !g.duplicate).map(g => ({ a, item: byId.get(g.item_id) })));
  const host = document.getElementById('acc-detail');
  if (!found.length || !host) return;
  host.querySelector('.ag-outdated-note')?.remove();
  const note = document.createElement('div');
  note.className = 'ag-banner ag-outdated-note';
  note.setAttribute('role', 'status');
  note.innerHTML = `<div class="ag-grow">${found.map(({ a, item }) => `<div class="ag-t2">${esc(`${a.name} uses an older copy of ${item.title || 'this login'}: allow it on this device to update it.`)}</div>`).join('')}</div>
    <button type="button" class="ag-btn sm primary" data-act="allow-here">Allow here…</button>
    <button type="button" class="ag-icbtn plain" data-act="dismiss" aria-label="Dismiss">${AG_I.x}</button>`;
  note.querySelector('[data-act=dismiss]').addEventListener('click', () => note.remove());
  note.querySelector('[data-act=allow-here]').addEventListener('click', () => {
    _agentsSel = { kind: 'agent', id: found[0].a.id };
    showView('agents');
  });
  host.prepend(note);
}
