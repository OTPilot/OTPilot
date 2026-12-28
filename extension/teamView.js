'use strict';

// The popup's Team view (docs/sharing.md), in
// the style of the Agents view. Two tabs:
// - Members: the team (plan, seats, its ⋯ menu), each person (→ a sheet with
//   their collections and what I share with them directly; the owner removes
//   them there), the invitations still waiting (Resend / Cancel), + Invite.
// - Collections: each collection (→ its page: members and items, each in a
//   sheet), + New collection.
// Anything taken away asks first. Loaded after shareView.js (uses its
// avatars, confirmations and helpers) and agentsView.js (overlays, AG_I).

const ROLE_LABELS = { manage: 'Can manage', edit: 'Can edit', view: 'Can view' };
const PLAN_NAMES = { team_lite: 'Team Lite', team_pro: 'Team Pro' };

// Where the view is: { tab: 'members' | 'collections', coll?: id }.
let _teamSel = { tab: 'members' };
// What the view shows (see loadTeam), and the latest redraw asked for.
let _teamData = null;
let _teamSeq = 0;

const plural2 = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const goTeam = sel => { _teamSel = sel; renderTeamPanel(); };
const teamEmail = uid => _teamData?.members.find(m => m.user_id === uid)?.email || 'A teammate';

function teamAgo(iso) {
  const min = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
  if (!Number.isFinite(min)) return '';
  if (min < 1) return 'just now';
  if (min < 60) return `${min} min ago`;
  const h = Math.round(min / 60);
  return h < 48 ? `${h} h ago` : `${Math.round(h / 24)} days ago`;
}
function teamLeft(iso) {
  const min = Math.round((new Date(iso).getTime() - Date.now()) / 60000);
  if (!Number.isFinite(min) || min <= 0) return 'expired';
  return min < 60 ? `expires in ${min} min` : `expires in ${Math.round(min / 60)} h`;
}

// Everything the view shows, loaded at once: the team and its members (with
// seats and, for the owner, its invitations), my collections in it (their
// members), my shares, my live-code shares, and the items of each collection.
async function loadTeam() {
  // Signed out: no team to look up (the intro shows).
  if (!(await SupabaseAuth.getSession().catch(() => null))) return { team: null };
  const team = await Sharing.getMyTeam();
  if (!team?.id) return { team: null };
  let myId = null;
  try { myId = (await SupabaseAuth.getSession())?.user?.id ?? null; } catch { /* ignore */ }
  let detail = null;
  try { detail = await Sharing.getTeam(team.id); } catch { /* an older test double, or offline: members below */ }
  const members = detail?.members || await Sharing.getMembers(team.id).catch(() => []);
  const { userPlan } = await chrome.storage.local.get('userPlan');
  let list = null;
  try { list = await VaultCollections.list(); } catch { /* shown as not loaded */ }
  if (list) collections = list;
  const colls = (list || []).filter(c => c.teamId === team.id);
  // Who's in each (the Members tab counts them; a collection's page lists them).
  const memberLists = await Promise.all(colls.map(c => VaultCollections.members(c).catch(() => null)));
  colls.forEach((c, i) => { c.memberList = memberLists[i]; });
  let mine = null, codes = [];
  try { mine = await VaultShares.mine(); } catch { /* items of mine in collections: shown as not loaded */ }
  try { codes = await Sharing.getMyCodes(team.id); } catch { /* none shown */ }
  // Teammates' items come from the shared items being loaded: wait for them.
  await _sharedItemsLoad?.catch(() => {});
  return {
    team: { ...team, ...(detail?.team || {}) },
    members,
    seatLimit: detail?.team?.seat_limit ?? team.seat_limit ?? null,
    usedSeats: (detail?.used_seats ?? members.length) + (detail?.invites?.length || 0),
    invites: detail?.invites || null,
    isOwner: team.owner_id === myId,
    myId,
    plan: PLAN_NAMES[userPlan] || 'Team',
    colls,
    collsFailed: !list,
    mine,
    codes,
  };
}

// The items in collection `c`: mine shared into it, teammates' shared into
// it, and items stored in it (the older model). { id, title, kind: 'mine' |
// 'theirs' | 'stored', share?, item?, owner?, role? }.
function collectionItems(c) {
  const out = [];
  // Mine as the vault shows them (a login, or an item's entry: their avatars).
  const titles = new Map([...accounts.map(a => [a._id, a]), ...otherItems.map(i => [i.id, entryOf(i)])]);
  for (const s of (_teamData?.mine || []).filter(x => x.grants.some(g => g.collection_id === c.id))) {
    const own = titles.get(s.item_id);
    out.push({ id: s.item_id, kind: 'mine', share: s, title: own?.name || 'An item of yours', own,
      role: s.grants.find(g => g.collection_id === c.id)?.role || 'view' });
  }
  for (const x of sharedItems) {
    if (x.share && (x.share.via || []).some(v => v.collection_id === c.id)) {
      out.push({ id: x.item.id, kind: 'theirs', item: x.item, share: x.share, title: x.item.title, owner: x.share.owner?.email || 'A teammate', role: x.share.role === 'edit' ? 'edit' : 'view' });
    }
    if (x.collection?.id === c.id) out.push({ id: x.item.id, kind: 'stored', item: x.item, revision: x.revision, title: x.item.title, role: c.role === 'view' ? 'view' : 'edit' });
  }
  // My live 2FA codes shared with it (matched to my login by name + username).
  for (const code of (_teamData?.codes || []).filter(x => (x.collection_ids || []).includes(c.id))) {
    const own = accounts.find(a => a.name === code.account_name && (a.email || '') === (code.account_email || ''));
    out.push({ id: own?._id || null, kind: 'codes', code, title: code.account_name, own });
  }
  return out.sort((a, b) => (a.title || '').localeCompare(b.title || ''));
}

const ownerFirst = (a, b) => (b.role === 'owner') - (a.role === 'owner');

// What I share with a teammate directly: item shares granted to them, and
// live codes. [{ title, sub, avatar }].
function directSharesWith(uid) {
  const out = [];
  const byId = new Map([...accounts.map(a => [a._id, a]), ...otherItems.map(i => [i.id, entryOf(i)])]);
  for (const s of _teamData?.mine || []) {
    const g = s.grants.find(x => x.user_id === uid);
    if (!g) continue;
    const e = byId.get(s.item_id);
    out.push({ title: e?.name || 'An item of yours', sub: `${s.whole ? 'Everything' : 'Some fields'} · can ${g.role === 'edit' ? 'edit' : 'view'}`, entry: e || { name: '?' } });
  }
  for (const c of _teamData?.codes || []) {
    if ((c.recipient_ids || []).includes(uid)) out.push({ title: c.account_name || 'A 2FA code', sub: 'Live 2FA codes only', entry: { name: c.account_name || '?' } });
  }
  return out;
}

// ── The view ──
async function renderTeamPanel() {
  const detail = document.getElementById('team-detail');
  const tabs = document.getElementById('team-tabs');
  const menuBtn = document.getElementById('team-menu');
  closeAgentsOverlays();
  if (!_teamData) detail.innerHTML = '<div class="ag-note">Loading…</div>';
  const seq = ++_teamSeq;
  let data;
  try { data = await loadTeam(); } catch {
    if (seq === _teamSeq) detail.innerHTML = '<div class="ag-empty"><p>Could not load your team — check your connection.</p></div>';
    return;
  }
  // A redraw that started before another finished: only the newest draws.
  if (seq !== _teamSeq) return;
  _teamData = data;
  if (!data.team) {
    tabs.innerHTML = '';
    menuBtn.hidden = true;
    document.getElementById('team-seats').innerHTML = '';
    await renderTeamIntro(detail);
    return;
  }
  if (_teamSel.coll && !data.colls.some(c => c.id === _teamSel.coll)) _teamSel = { tab: 'collections' };
  const count = n => `<span class="ag-count">${n}</span>`;
  tabs.innerHTML = [['members', 'Members', count(data.members.length)], ['collections', 'Collections', count(data.colls.length)]]
    .map(([k, label, c]) => `<button type="button" role="tab" class="ag-tab" data-tab="${k}" aria-selected="${_teamSel.tab === k}">${label}${c}</button>`).join('');
  tabs.querySelectorAll('.ag-tab').forEach(b => b.addEventListener('click', () => goTeam({ tab: b.dataset.tab })));
  document.getElementById('team-seats').innerHTML = data.seatLimit
    ? `<span class="ag-pill muted team-seats-chip" title="Members and invitations waiting">${data.usedSeats} of ${data.seatLimit} seats</span>` : '';
  menuBtn.hidden = false;
  menuBtn.innerHTML = SH_I.dots;
  menuBtn.onclick = () => openTeamMenu(menuBtn);
  detail.scrollTop = 0;
  try {
    if (_teamSel.tab === 'collections' && _teamSel.coll) renderCollectionPage(detail, data.colls.find(c => c.id === _teamSel.coll));
    else if (_teamSel.tab === 'collections') renderCollectionsTab(detail);
    else renderMembersTab(detail);
  } catch (e) {
    console.error('Team view', e);
    detail.innerHTML = '<div class="ag-empty"><p>Something went wrong showing your team. Close and open the popup again.</p></div>';
  }
}

const teamHeadHTML = d => `<div class="ag-head team-head"><span class="ag-av lg">${SH_I.team}</span><div class="ag-grow">
  <div class="ag-t1 ag-lg" id="team-panel-name">${esc(d.team.name || 'Team')}</div>
  <div class="ag-t2">${esc(d.plan)} · ${d.isOwner ? 'you\'re the owner' : `owned by ${esc(teamEmail(d.team.owner_id))}`}</div></div></div>`;

// ── The team's ⋯ menu ──
function openTeamMenu(btn) {
  const d = _teamData;
  const web = `${CONFIG.DASHBOARD_URL}/dashboard/team`;
  const menu = openAgentsMenu(btn, d.isOwner
    ? `<button type="button" role="menuitem" data-act="rename">${SH_I.edit}Rename team</button>
      <button type="button" role="menuitem" data-act="web">${SH_I.share}Manage on the web dashboard ↗</button>
      <hr><button type="button" role="menuitem" class="red" data-act="delete">${SH_I.trash}Delete team…</button>`
    : `<button type="button" role="menuitem" data-act="web">${SH_I.share}Manage on the web dashboard ↗</button>
      <hr><button type="button" role="menuitem" class="red" data-act="leave">${SH_I.trash}Leave team…</button>`);
  menu.querySelector('[data-act=web]').addEventListener('click', () => { closeAgentsOverlays(); chrome.tabs.create({ url: web }); });
  menu.querySelector('[data-act=rename]')?.addEventListener('click', () => openNameSheet({
    title: 'Rename team', value: d.team.name, button: 'Save',
    save: async name => {
      const r = await Sharing.renameTeam(d.team.id, name);
      if (!r.ok) throw new Error('Could not rename it. Check your connection.');
      setStatus('Team renamed');
    },
  }));
  menu.querySelector('[data-act=delete]')?.addEventListener('click', () => openConfirm({
    title: `Delete ${d.team.name || 'the team'}?`,
    body: `<p>Everyone leaves it, with its collections, and nothing is shared through it anymore. Each person keeps their own vault.</p>
      <p><b class="sh-strong">This doesn't cancel the subscription:</b> cancel it in <a target="_blank" rel="noopener" href="${esc(`${CONFIG.DASHBOARD_URL}/dashboard/billing`)}">Billing ↗</a>.</p>`,
    confirm: 'Delete team',
    onConfirm: async () => {
      const r = await Sharing.deleteTeam(d.team.id);
      if (!r.ok) throw new Error('Could not delete it. Check your connection.');
      setStatus('Team deleted');
    },
    after: afterTeamLeft,
  }));
  menu.querySelector('[data-act=leave]')?.addEventListener('click', () => openConfirm({
    title: `Leave ${d.team.name || 'the team'}?`,
    body: '<p>You leave its collections and lose what teammates shared with you. Your own vault stays yours.</p>',
    confirm: 'Leave team',
    onConfirm: async () => {
      const r = await Sharing.leaveTeam(d.team.id);
      if (!r.ok) throw new Error('Could not leave it. Check your connection.');
      setStatus('You left the team');
    },
    after: afterTeamLeft,
  }));
  menu.querySelector('button').focus();
}

async function afterTeamLeft() {
  try { await CloudSync.syncUser(); } catch { /* the plan follows on the next open */ }
  await refreshSharedItems().catch(() => {});
  renderSharedCodes();
  goTeam({ tab: 'members' });
}

// A sheet with one name field: { title, sub?, value, button, save(name) }.
function openNameSheet({ title, sub = '', value = '', button, placeholder = '', save, after = renderTeamPanel }) {
  const sheet = openAgentsSheet(title, `
    <div class="ag-sheet-h"><div class="ag-grow"><div class="ag-t1 ag-lg">${esc(title)}</div>${sub ? `<div class="ag-t2 ag-wrap">${esc(sub)}</div>` : ''}</div>
      <button type="button" class="ag-icbtn plain" data-act="close" aria-label="Close">${SH_I.x}</button></div>
    <div class="ag-sheet-b"><input type="text" class="ag-search team-name-input" maxlength="60" value="${esc(value || '')}" placeholder="${esc(placeholder)}" aria-label="${esc(title)}"></div>
    <div class="ag-foot"><button type="button" class="ag-btn" data-act="cancel">Cancel</button><span class="ag-grow"></span>
      <button type="button" class="ag-btn primary" data-act="save">${esc(button)}</button></div>`);
  const input = sheet.querySelector('input');
  const go = () => {
    const name = input.value.trim();
    if (!name) { input.focus(); return; }
    if (sheet.querySelector('[data-act=save]').disabled) return; // one at a time: a double click would run twice
    shAct(sheet, () => save(name), after);
  };
  sheet.querySelector('[data-act=close]').addEventListener('click', closeAgentsOverlays);
  sheet.querySelector('[data-act=cancel]').addEventListener('click', closeAgentsOverlays);
  sheet.querySelector('[data-act=save]').addEventListener('click', go);
  input.addEventListener('keydown', e => { if (e.key === 'Enter') go(); });
  input.focus();
  input.select();
  return sheet;
}

// ── Members ──
function renderMembersTab(detail) {
  const d = _teamData;
  const inColls = uid => d.colls.filter(c => (c.memberList || []).some(m => m.user_id === uid)).length;
  const row = m => {
    const you = m.user_id === d.myId;
    const direct = you ? 0 : directSharesWith(m.user_id).length;
    const n = inColls(m.user_id);
    const sub = !m.public_key && !you ? 'Hasn\'t signed in to OTPilot 2.0 yet: nothing can be shared with them until then'
      : [n ? `In ${plural2(n, 'collection', 'collections')}` : 'In no collection yet', direct ? `${plural2(direct, 'item', 'items')} shared with them` : ''].filter(Boolean).join(' · ');
    const chip = `<span class="ag-pill${m.role === 'owner' ? '' : ' muted'}">${m.role === 'owner' ? 'Owner' : 'Member'}</span>`;
    const inner = `${personAv(m.email)}<span class="ag-grow"><span class="ag-t1">${esc(m.email || 'A teammate')}${you ? ' <span class="ag-t2 ag-inline">(you)</span>' : ''}</span><span class="ag-t2">${sub}</span></span>${chip}`;
    return you ? `<div class="ag-row team-member" data-uid="${esc(m.user_id)}">${inner}</div>`
      : `<button type="button" class="ag-row team-member" data-uid="${esc(m.user_id)}">${inner}<span class="ag-chev">${SH_I.chev}</span></button>`;
  };
  const left = d.seatLimit ? Math.max(0, d.seatLimit - d.usedSeats) : null;
  detail.innerHTML = `${teamHeadHTML(d)}
    <div class="ag-sec">Members ${`<span class="ag-count">${d.members.length}</span>`}${d.isOwner ? `<button type="button" class="ag-btn link sm" data-act="invite">${SH_I.plus}Invite</button>` : ''}</div>
    <div class="ag-card" id="team-members">${[...d.members].sort(ownerFirst).map(row).join('')}</div>
    ${d.isOwner ? '' : '<div class="ag-note team-members-note">You see the owner and the teammates you share something with (a collection, an item or a live 2FA code), not the whole team.</div>'}
    ${d.isOwner && d.invites?.length ? `<div class="ag-sec">Invited <span class="ag-count">${d.invites.length}</span></div>
      <div class="ag-card team-invites">${d.invites.map(i => `<div class="ag-row team-invite" data-id="${esc(i.id)}"><span class="sh-pav" style="background:var(--surface-2, #eee);color:var(--ink-3, #666)">${SH_I.user}</span>
        <span class="ag-grow"><span class="ag-t1">${esc(i.email)}</span><span class="ag-t2">Invited ${esc(teamAgo(i.created_at))} · ${esc(teamLeft(i.expires_at))}</span></span>
        <button type="button" class="ag-btn sm" data-act="resend">Resend</button><button type="button" class="ag-btn sm link team-cancel-invite" data-act="cancel">Cancel</button></div>`).join('')}</div>` : ''}
    ${d.isOwner ? `<div class="ag-card"><button type="button" class="ag-row sh-addrow" data-act="invite"><span class="sh-plus">${SH_I.plus}</span>
      <span class="ag-grow"><span>Invite a teammate</span>${left !== null ? `<span class="ag-t2">${left ? plural2(left, 'seat left', 'seats left') : 'No seat left: add one on the web dashboard'}</span>` : ''}</span></button></div>` : ''}`;
  detail.querySelectorAll('button.team-member').forEach(b => b.addEventListener('click', () => openMemberSheet(d.members.find(m => m.user_id === b.dataset.uid))));
  detail.querySelectorAll('[data-act=invite]').forEach(b => b.addEventListener('click', openInviteSheet));
  detail.querySelectorAll('.team-invite').forEach(row => {
    const id = row.dataset.id;
    row.querySelector('[data-act=resend]').addEventListener('click', async e => {
      e.currentTarget.disabled = true;
      const r = await Sharing.resendInvite(d.team.id, id);
      setStatus(r.ok ? 'Invitation sent again' : r.error === 'seat_limit_reached' ? 'No seat left for it' : 'Could not send it — check your connection', r.ok);
      renderTeamPanel();
    });
    row.querySelector('[data-act=cancel]').addEventListener('click', async e => {
      e.currentTarget.disabled = true;
      const r = await Sharing.cancelInvite(d.team.id, id);
      setStatus(r.ok ? 'Invitation cancelled' : 'Could not cancel it — check your connection', r.ok);
      renderTeamPanel();
    });
  });
}

function openInviteSheet() {
  const d = _teamData;
  const left = d.seatLimit ? d.seatLimit - d.usedSeats : null;
  const sheet = openAgentsSheet('Invite a teammate', `
    <div class="ag-sheet-h"><div class="ag-grow"><div class="ag-t1 ag-lg">Invite a teammate</div><div class="ag-t2 ag-wrap">They get an email with a link; it expires in 48 hours.</div></div>
      <button type="button" class="ag-icbtn plain" data-act="close" aria-label="Close">${SH_I.x}</button></div>
    <div class="ag-sheet-b"><input type="email" class="ag-search" id="team-invite-email" placeholder="teammate@email.com" autocomplete="off" aria-label="Their email">
      <div class="ag-note">${left === null ? '' : left > 0 ? `Uses 1 of your ${d.seatLimit} seats (${d.usedSeats} used). ` : 'No seat left: add one on the web dashboard first. '}Nothing is shared with them until you share it. You can add them to collections and share with them once they accept and sign in to OTPilot 2.0: until then they're listed, greyed out.</div></div>
    <div class="ag-foot"><button type="button" class="ag-btn" data-act="cancel">Cancel</button><span class="ag-grow"></span>
      <button type="button" class="ag-btn primary" id="team-invite-btn" data-act="send">Send invite</button></div>`);
  const input = sheet.querySelector('input');
  const send = () => {
    const email = input.value.trim();
    if (!email) { input.focus(); return; }
    shAct(sheet, async () => {
      const r = await Sharing.inviteMember(d.team.id, email);
      if (!r.ok) {
        throw new Error(r.error === 'seat_limit_reached' ? 'No seat left: add one on the web dashboard.'
          : r.error === 'user_already_in_team' ? 'That person already belongs to a team.'
            : r.error === 'invalid_email' ? 'That doesn\'t look like an email address.'
              : 'Could not send it. Check your connection.');
      }
      setStatus(`Invited ${email}`);
    }, renderTeamPanel);
  };
  sheet.querySelector('[data-act=close]').addEventListener('click', closeAgentsOverlays);
  sheet.querySelector('[data-act=cancel]').addEventListener('click', closeAgentsOverlays);
  sheet.querySelector('[data-act=send]').addEventListener('click', send);
  input.addEventListener('keydown', e => { if (e.key === 'Enter') send(); });
  input.focus();
}

// A person: their collections (those I'm in too) and what I share with them
// directly. The owner removes them from the team here.
function openMemberSheet(m) {
  const d = _teamData;
  const theirColls = d.colls.map(c => ({ c, role: (c.memberList || []).find(x => x.user_id === m.user_id)?.role })).filter(x => x.role);
  const direct = directSharesWith(m.user_id);
  const removable = d.isOwner && m.user_id !== d.myId && m.role !== 'owner';
  const joined = m.joined_at ? ` · member since ${new Date(m.joined_at).toLocaleDateString([], { day: 'numeric', month: 'short' })}` : '';
  const sheet = openAgentsSheet(m.email || 'Teammate', `
    <div class="ag-sheet-h">${personAv(m.email, 'lg')}<div class="ag-grow"><div class="ag-t1 ag-lg">${esc(m.email || 'A teammate')}</div>
      <div class="ag-t2">${m.role === 'owner' ? 'Owner' : 'Member'}${esc(joined)}${m.public_key ? '' : ' · hasn\'t set up OTPilot 2.0 yet'}</div></div>
      <button type="button" class="ag-icbtn plain" data-act="close" aria-label="Close">${SH_I.x}</button></div>
    <div class="ag-sheet-b">
      <div class="ag-lbl">In collections</div>
      ${theirColls.length ? `<div class="ag-card">${theirColls.map(({ c, role }) => `<div class="ag-card-row">${collAv()}<div class="ag-grow"><div class="ag-t1">${esc(collName(c))}</div><div class="ag-t2">${esc(ROLE_LABELS[role] || role)}</div></div></div>`).join('')}</div>`
        : '<div class="ag-note">None of the collections you\'re in.</div>'}
      <div class="ag-lbl">You share with them directly</div>
      ${direct.length ? `<div class="ag-card">${direct.map(x => `<div class="ag-card-row">${avatarHTML(x.entry, 'ag-fav')}<div class="ag-grow"><div class="ag-t1">${esc(x.title)}</div><div class="ag-t2">${esc(x.sub)}</div></div></div>`).join('')}</div>`
        : '<div class="ag-note">Nothing.</div>'}
    </div>
    <div class="ag-foot">${removable ? `<button type="button" class="ag-btn danger" data-act="remove">${SH_I.trash}Remove from team</button>` : ''}<span class="ag-grow"></span>
      <button type="button" class="ag-btn" data-act="cancel">Close</button></div>`);
  sheet.querySelector('[data-act=close]').addEventListener('click', closeAgentsOverlays);
  sheet.querySelector('[data-act=cancel]').addEventListener('click', closeAgentsOverlays);
  sheet.querySelector('[data-act=remove]')?.addEventListener('click', () => confirmRemoveFromTeam(m, theirColls.map(x => x.c)));
  focusAgentsOverlay(sheet, sheet.querySelector('[data-act=cancel]'));
}

// The secrets of item `item` (or of the parts `keys` of it): any filled
// secret field, and the 2FA secret.
function hasSecret(item, keys = null) {
  if (!item) return false;
  const on = k => !keys || keys.includes(k);
  return (item.fields || []).some(f => Vault.SECRET_KINDS.includes(f.kind) && String(f.value ?? '') !== '' && on(`f:${f.id}`))
    || (!!item.totp?.secret && on('totp'));
}

// The titles of the items with secrets someone could see in collection `c`
// (pulled again: what's in it now, not what this popup saw).
async function collectionSecrets(c) {
  try { await VaultCollections.pull(c); } catch { /* the local copy */ }
  const key = await VaultKeys.getKey();
  const titles = [];
  if (c.key) for (const i of await VaultCollections.items(c).catch(() => [])) if (hasSecret(i)) titles.push(i.title || 'Untitled');
  for (const r of collectionItems(c).filter(x => x.kind !== 'stored')) {
    const item = r.kind === 'mine' ? await VaultStore.get(r.id, key).catch(() => null) : r.item;
    const local = r.kind === 'mine' ? (item?.shares || []).find(s => s.id === r.share.id) : null;
    if (hasSecret(item, r.share?.whole || !local ? null : local.parts || [])) titles.push(r.title || 'Untitled');
  }
  return titles;
}

// What a teammate could see: their collections' secrets and what I share
// with them directly (live codes never reveal the secret).
async function secretsSeenBy(uid, colls) {
  const key = await VaultKeys.getKey();
  const titles = new Set();
  for (const c of colls) for (const t of await collectionSecrets(c)) titles.add(t);
  for (const s of (_teamData.mine || []).filter(x => x.grants.some(g => g.user_id === uid))) {
    const item = await VaultStore.get(s.item_id, key).catch(() => null);
    const local = (item?.shares || []).find(x => x.id === s.id);
    if (hasSecret(item, s.whole || !local ? null : local.parts || [])) titles.add(item.title || 'Untitled');
  }
  return [...titles];
}

const secretsSentence = (who, titles, after) => (titles.length
  ? `<p class="rotate-advice"><b class="sh-strong">${esc(who)} could see ${plural2(titles.length, 'item', 'items')} with passwords or secrets</b> (${esc(titles.slice(0, 3).join(', '))}${titles.length > 3 ? '…' : ''}). ${after}</p>`
  : '');

async function confirmRemoveFromTeam(m, theirColls) {
  const who = m.email || 'They';
  const modal = openConfirm({
    title: `Remove ${m.email || 'them'} from the team?`,
    body: `<p>They leave ${theirColls.length ? `its ${plural2(theirColls.length, 'collection', 'collections')}` : 'its collections'} and lose what you shared with them. Their own vault stays theirs.</p><p class="ag-note team-seen">Checking what they could see…</p>`,
    confirm: `Remove ${(m.email || 'them').split('@')[0]}`,
    onConfirm: async () => {
      const r = await Sharing.removeMember(_teamData.team.id, m.user_id);
      if (!r.ok) throw new Error('Could not remove them. Check your connection.');
      setStatus(`${who} is no longer in the team`);
    },
    after: async () => { await refreshSharedItems().catch(() => {}); renderTeamPanel(); },
    pending: true, // what they could see is said before removing them
  });
  const titles = await secretsSeenBy(m.user_id, theirColls).catch(() => null);
  const note = modal.querySelector('.team-seen');
  if (!note?.isConnected) return;
  note.outerHTML = titles === null ? `<p class="rotate-advice">${esc(who)} could see what's in their collections and what you shared. Consider changing those passwords.</p>`
    : secretsSentence(who, titles, 'Change the ones that matter.');
  modal.querySelector('[data-act=confirm]').disabled = false;
}

// ── Collections ──
function collRowSub(c) {
  const items = c.key ? collectionItems(c).length : null;
  return [plural2(c.members, 'member', 'members'), items === null ? 'key not on this device' : plural2(items, 'item', 'items')].join(' · ');
}

function renderCollectionsTab(detail) {
  const d = _teamData;
  detail.innerHTML = `${teamHeadHTML(d)}
    <div class="ag-sec">Collections <span class="ag-count">${d.colls.length}</span><button type="button" class="ag-btn link sm" data-act="new">${SH_I.plus}New collection</button></div>
    ${d.collsFailed ? '<div class="ag-note">Could not load collections.</div>' : ''}
    <div class="ag-card" id="team-collections">${d.colls.map(c => `<button type="button" class="ag-row coll-row" data-cid="${esc(c.id)}">${collAv()}
      <span class="ag-grow"><span class="ag-t1 coll-name">${esc(c.name ?? 'Collection (key not on this device)')}</span><span class="ag-t2">${esc(collRowSub(c))}</span></span>
      <span class="ag-pill${c.role === 'manage' ? '' : ' muted'}">${esc(ROLE_LABELS[c.role] || c.role)}</span><span class="ag-chev">${SH_I.chev}</span></button>`).join('')}
      <button type="button" class="ag-row sh-addrow" data-act="new"><span class="sh-plus">${SH_I.plus}</span><span class="ag-grow">New collection</span></button></div>
    <div class="ag-safe">${SH_I.shield}<span>Everything in a collection is shared end-to-end with its members. Removing someone takes away the collection only, never their own vault.</span></div>`;
  detail.querySelectorAll('.coll-row').forEach(b => b.addEventListener('click', () => goTeam({ tab: 'collections', coll: b.dataset.cid })));
  detail.querySelectorAll('[data-act=new]').forEach(b => b.addEventListener('click', () => openNameSheet({
    title: 'New collection', sub: 'You\'ll manage it. Add teammates and items next.', button: 'Create', placeholder: 'e.g. Infra',
    save: async name => {
      let c;
      try { c = await VaultCollections.create(d.team.id, name); } catch { throw new Error('Could not create the collection'); }
      _teamSel = { tab: 'collections', coll: c.id };
      setStatus(`Created "${name}"`);
    },
  })));
}

function renderCollectionPage(detail, c) {
  const d = _teamData;
  const manage = c.role === 'manage';
  const items = c.key ? collectionItems(c) : [];
  const members = [...(c.memberList || [])].sort((a, b) => (b.user_id === d.myId) - (a.user_id === d.myId));
  const candidates = d.members.filter(t => !members.some(m => m.user_id === t.user_id));
  const itemSub = r => (r.kind === 'codes' ? 'Yours · live 2FA codes' : r.kind === 'mine' ? `Yours · members can ${r.role}`
    : r.kind === 'theirs' ? `${r.owner.split('@')[0]}'s · you can ${r.role}`
      : `Saved in the collection · you can ${r.role}`);
  const avatarOf = r => avatarHTML(r.own || { name: r.title || '?', urls: (r.item?.urls || []).join('\n') }, 'ag-fav');
  detail.innerHTML = `
    <div class="ag-head">${collAv('lg')}<div class="ag-grow"><div class="ag-t1 ag-lg">${esc(c.name ?? 'Collection (key not on this device)')}</div>
      <div class="ag-t2">${esc(plural2(c.members, 'member', 'members'))}${c.key ? ` · ${plural2(items.length, 'item', 'items')}` : ''} · you ${esc((ROLE_LABELS[c.role] || c.role).toLowerCase())}</div></div>
      <button type="button" class="ag-icbtn" data-act="menu" aria-label="Collection options" aria-haspopup="menu">${SH_I.dots}</button></div>
    ${_convertNotSynced ? '<div class="ag-banner coll-convert-sync"><div class="ag-grow ag-t2">Converted items haven\'t reached this device yet.</div><button type="button" class="ag-btn sm coll-sync-now">Sync now</button></div>' : ''}
    <div class="ag-sec">Members <span class="ag-count">${members.length}</span>${manage && c.key && (candidates.length || d.invites?.length) ? `<button type="button" class="ag-btn link sm" data-act="add-member">${SH_I.plus}Add</button>` : ''}</div>
    <div class="ag-card coll-members">${members.length ? members.map(m => {
      const you = m.user_id === d.myId;
      const inner = `${personAv(m.email)}<span class="ag-grow"><span class="ag-t1">${esc(m.email || m.user_id)}${you ? ' <span class="ag-t2 ag-inline">(you)</span>' : ''}</span></span>
        <span class="ag-pill${m.role === 'manage' ? '' : ' muted'}">${esc(ROLE_LABELS[m.role] || m.role)}</span>`;
      return manage && !you ? `<button type="button" class="ag-row coll-member" data-uid="${esc(m.user_id)}">${inner}<span class="ag-chev">${SH_I.chev}</span></button>`
        : `<div class="ag-row coll-member" data-uid="${esc(m.user_id)}">${inner}</div>`;
    }).join('') : '<div class="ag-note" style="padding:8px 12px">Could not load its members.</div>'}</div>
    ${c.key ? `<div class="ag-sec">Items <span class="ag-count">${items.length}</span>${c.role !== 'view' ? `<button type="button" class="ag-btn link sm" data-act="add-item">${SH_I.plus}Add an item</button>` : ''}</div>
    ${d.mine === null ? '<div class="ag-note coll-items-error">Your items in it could not be loaded. <button type="button" class="ag-btn link sm coll-items-retry">Retry</button></div>' : ''}
    ${items.length ? `<div class="ag-card coll-items">${items.map((r, i) => `<button type="button" class="ag-row coll-item" data-i="${i}">${avatarOf(r)}
      <span class="ag-grow"><span class="ag-t1">${esc(r.title || 'Untitled')}</span><span class="ag-t2">${esc(itemSub(r))}</span></span>
      ${r.kind === 'stored' && manage ? '<span class="ag-pill warn">Convert</span>' : ''}<span class="ag-chev">${SH_I.chev}</span></button>`).join('')}</div>`
      : '<div class="ag-note">Nothing here yet. Add an item, or share one into it from its editor in the Vault.</div>'}
    ${manage && items.some(r => r.kind === 'stored') ? `<button type="button" class="ag-btn link sm coll-convert" title="They become items of yours, shared back to this collection (teammates keep seeing and editing them)">Convert ${plural2(items.filter(r => r.kind === 'stored').length, 'older item', 'older items')}</button>` : ''}`
    : '<div class="ag-note">This collection\'s key isn\'t on this device yet.</div>'}`;
  detail.prepend(teamBack());
  detail.querySelector('[data-act=menu]').addEventListener('click', e => openCollectionMenu(e.currentTarget, c));
  detail.querySelectorAll('button.coll-member').forEach(b => b.addEventListener('click', () => openCollMemberSheet(c, members.find(m => m.user_id === b.dataset.uid))));
  detail.querySelector('[data-act=add-member]')?.addEventListener('click', () => openAddMemberSheet(c, candidates));
  detail.querySelector('[data-act=add-item]')?.addEventListener('click', () => openAddItemSheet(c, items));
  detail.querySelectorAll('.coll-item').forEach(b => b.addEventListener('click', () => openCollItemSheet(c, items[+b.dataset.i])));
  detail.querySelector('.coll-items-retry')?.addEventListener('click', renderTeamPanel);
  detail.querySelector('.coll-sync-now')?.addEventListener('click', async () => {
    try {
      const key = await VaultKeys.getKey();
      await VaultSync.sync(key);
      await reloadFromVault(key);
      _convertNotSynced = false;
      const { records, deletions } = await VaultSync.held();
      const held = records.length + deletions.length;
      setStatus(held ? 'Synced, but some of this browser’s changes are held back: see Sync' : 'Synced', !held);
    } catch { setStatus('Sync failed — check your connection', false); }
    renderTeamPanel();
  });
  detail.querySelector('.coll-convert')?.addEventListener('click', () => {
    const n = items.filter(r => r.kind === 'stored').length;
    openConfirmPlain({
      title: `Convert ${plural2(n, 'item', 'items')} stored in "${c.name}"?`,
      body: `<p>They move into your vault and are shared back to "${esc(c.name)}" — teammates keep seeing and editing them. If you leave the team, they leave the collection with you.</p>`,
      confirm: 'Convert',
      onConfirm: () => runConvert(c),
    });
  });
}

const teamBack = () => {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'ag-back';
  b.innerHTML = `${SH_I.back}Collections`;
  b.addEventListener('click', () => goTeam({ tab: 'collections' }));
  return b;
};

// A confirmation whose button isn't a danger (Convert).
function openConfirmPlain(opts) {
  const modal = openConfirm(opts);
  const b = modal.querySelector('[data-act=confirm]');
  b.classList.remove('dangerfill');
  b.classList.add('primary');
  return modal;
}

async function runConvert(c, onlyId = null) {
  let res;
  try { res = await convertCollectionItems(c, onlyId); } catch (e) {
    Object.assign(_idRemaps, e.remapped);
    closeAgentsOverlays();
    setStatus(await syncError(e.message), false);
    return;
  }
  setStatus(res.failed ? `Converted ${res.done}; ${res.failed} could not be — check your connection and try again`
    : !res.refreshed ? `Converted ${res.done}, but they haven't reached this device yet — use Sync now`
      : `Converted ${res.done} item${res.done === 1 ? '' : 's'}`, !res.failed && res.refreshed);
  await refreshSharedItems();
  closeAgentsOverlays();
  renderTeamPanel();
}

function openCollectionMenu(btn, c) {
  const d = _teamData;
  const manage = c.role === 'manage';
  const menu = openAgentsMenu(btn, `${manage && c.key ? `<button type="button" role="menuitem" data-act="rename">${SH_I.edit}Rename</button>` : ''}
    <button type="button" role="menuitem" data-act="leave">${SH_I.signin}Leave collection…</button>
    ${manage ? `<hr><button type="button" role="menuitem" class="red" data-act="delete">${SH_I.trash}Delete collection…</button>` : ''}`);
  menu.querySelector('[data-act=rename]')?.addEventListener('click', () => openNameSheet({
    title: 'Rename collection', value: c.name, button: 'Save',
    save: async name => {
      try { await VaultCollections.rename(c, name); } catch { throw new Error('Could not rename it'); }
      await refreshSharedItems();
      setStatus('Collection renamed');
    },
  }));
  menu.querySelector('[data-act=leave]').addEventListener('click', () => openConfirm({
    title: `Leave "${c.name}"?`,
    body: '<p>Its items disappear from your vault (yours are untouched). A manager can add you again.</p>',
    confirm: 'Leave collection',
    onConfirm: async () => {
      try { await VaultCollections.removeMember(c, d.myId); await VaultCollections.forget(c.id); } catch { throw new Error('Could not leave it'); }
      setStatus(`You left "${c.name}"`);
    },
    after: async () => { await refreshSharedItems(); goTeam({ tab: 'collections' }); },
  }));
  menu.querySelector('[data-act=delete]')?.addEventListener('click', () => openConfirm({
    title: `Delete "${c.name}"?`,
    body: `<p>It goes for everyone, with ${c.key ? plural2(collectionItems(c).length, 'item', 'items') : 'its items'}: items stored in it are deleted, and items shared into it stop being shared there (they stay in their owners' vaults).</p>`,
    confirm: 'Delete collection',
    onConfirm: async () => {
      try { await VaultCollections.remove(c); } catch { throw new Error('Could not delete it'); }
      setStatus(`Deleted "${c.name}"`);
    },
    after: async () => { await refreshSharedItems(); goTeam({ tab: 'collections' }); },
  }));
  menu.querySelector('button').focus();
}

// View / Edit / Manage, as three cards.
function collRoleCards(role, def = false) {
  return `<div class="sh-seg three" role="radiogroup">${[['view', 'View', 'Use and copy items'], ['edit', 'Edit', 'Also change items'], ['manage', 'Manage', 'Also members and the collection']]
    .map(([v, b, s]) => `<label class="sh-o"><input type="radio" name="coll-role" value="${v}"${role === v ? ' checked' : ''}>${def && v === 'view' ? '<em class="ag-def">Default</em>' : ''}<b>${b}</b><span>${s}</span></label>`).join('')}</div>`;
}

function openCollMemberSheet(c, m) {
  const sheet = openAgentsSheet(m.email || 'Member', `
    <div class="ag-sheet-h">${personAv(m.email, 'lg')}<div class="ag-grow"><div class="ag-t1 ag-lg">${esc(m.email || m.user_id)}</div><div class="ag-t2">in ${esc(c.name)}</div></div>
      <button type="button" class="ag-icbtn plain" data-act="close" aria-label="Close">${SH_I.x}</button></div>
    <div class="ag-sheet-b"><div class="ag-lbl">Can</div>${collRoleCards(m.role)}</div>
    <div class="ag-foot"><button type="button" class="ag-btn danger" data-act="remove">${SH_I.trash}Remove from collection</button><span class="ag-grow"></span>
      <button type="button" class="ag-btn" data-act="cancel">Cancel</button><button type="button" class="ag-btn primary" data-act="save">Save</button></div>`);
  sheet.querySelector('[data-act=close]').addEventListener('click', closeAgentsOverlays);
  sheet.querySelector('[data-act=cancel]').addEventListener('click', closeAgentsOverlays);
  sheet.querySelector('[data-act=save]').addEventListener('click', () => {
    const role = sheet.querySelector('input[name=coll-role]:checked')?.value;
    if (!role || role === m.role) { closeAgentsOverlays(); return; }
    shAct(sheet, async () => {
      try { await VaultCollections.setRole(c, m.user_id, role); } catch { throw new Error('Could not change the role'); }
      setStatus('Role updated');
    }, renderTeamPanel);
  });
  sheet.querySelector('[data-act=remove]').addEventListener('click', async () => {
    const who = m.email || 'They';
    const modal = openConfirm({
      title: `Remove ${m.email || 'them'} from "${c.name}"?`,
      body: `<p>They lose everything in it, and what's added later. Their own vault stays theirs.</p><p class="ag-note team-seen">Checking what they could see…</p>`,
      confirm: 'Remove',
      onConfirm: async () => {
        try { await VaultCollections.removeMember(c, m.user_id); } catch { throw new Error('Could not remove them'); }
        setStatus(`${who} is no longer in "${c.name}"`);
      },
      after: renderTeamPanel,
      pending: true, // what they could see is said before removing them
    });
    const titles = await collectionSecrets(c).catch(() => null);
    const note = modal.querySelector('.team-seen');
    if (!note?.isConnected) return;
    note.outerHTML = titles === null ? `<p class="rotate-advice">${esc(who)} could see everything in "${esc(c.name)}". Consider changing the passwords and keys kept there.</p>`
      : secretsSentence(who, titles, `Consider changing ${titles.length === 1 ? 'it' : 'them'}.`);
    modal.querySelector('[data-act=confirm]').disabled = false;
  });
  focusAgentsOverlay(sheet, sheet.querySelector('input[name=coll-role]:checked'));
}

function openAddMemberSheet(c, candidates) {
  const sheet = openAgentsSheet(`Add to ${c.name}`, `
    <div class="ag-sheet-h"><div class="ag-grow"><div class="ag-t1 ag-lg">Add to ${esc(c.name)}</div><div class="ag-t2">They get every item in it, end-to-end encrypted.</div></div>
      <button type="button" class="ag-icbtn plain" data-act="close" aria-label="Close">${SH_I.x}</button></div>
    <div class="ag-sheet-b">
      <div class="ag-lbl">People</div>
      <div class="sh-pick">${candidates.map(t => `<label class="sh-pi${t.public_key ? '' : ' off'}"><input type="checkbox" class="coll-add-user" value="${esc(t.user_id)}"${t.public_key ? '' : ' disabled'}>
        ${personAv(t.email)}<span class="ag-grow"><span class="ag-t1">${esc(t.email || t.user_id)}</span><span class="ag-t2">${t.public_key ? (t.role === 'owner' ? 'Owner' : 'Member') : esc(NOT_SET_UP)}</span></span></label>`).join('')}${(_teamData.invites || []).map(invitedRowHTML).join('')}</div>
      ${waitingNoteHTML(candidates, _teamData.invites)}
      <div class="ag-lbl">They can</div>${collRoleCards('view', true)}
      <div class="ag-note coll-add-note">Nothing is picked yet. They'll see everything in "${esc(c.name)}", and what's added to it later.</div>
    </div>
    <div class="ag-foot"><button type="button" class="ag-btn" data-act="cancel">Cancel</button><span class="ag-grow"></span>
      <button type="button" class="ag-btn primary coll-add-btn" data-act="add" disabled>Add</button></div>`);
  const btn = sheet.querySelector('[data-act=add]');
  const picked = () => [...sheet.querySelectorAll('.coll-add-user:checked')].map(i => candidates.find(t => t.user_id === i.value));
  const say = () => {
    const n = picked().length;
    btn.disabled = !n;
    btn.textContent = n ? `Add ${plural2(n, 'person', 'people')}` : 'Add';
  };
  sheet.querySelectorAll('.coll-add-user').forEach(i => i.addEventListener('change', say));
  sheet.querySelector('[data-act=close]').addEventListener('click', closeAgentsOverlays);
  sheet.querySelector('[data-act=cancel]').addEventListener('click', closeAgentsOverlays);
  btn.addEventListener('click', () => {
    const role = sheet.querySelector('input[name=coll-role]:checked')?.value || 'view';
    const users = picked();
    shAct(sheet, async () => {
      for (const u of users) await VaultCollections.addMember(c, u, role);
      setStatus(`Added ${users.map(u => u.email || 'a teammate').join(', ')}`);
    }, renderTeamPanel);
  });
  focusAgentsOverlay(sheet);
}

// An item in a collection: what its members can do (mine), whose it is
// (a teammate's), or converting it (stored in the collection).
function openCollItemSheet(c, r) {
  if (r.kind === 'codes') { openCollCodesSheet(c, r); return; }
  const manage = c.role === 'manage';
  const avatar = avatarHTML(r.own || { name: r.title || '?', urls: (r.item?.urls || []).join('\n') }, 'sh-item-av');
  const sub = r.kind === 'mine' ? `Yours, shared with ${c.name} · ${r.share.whole ? 'everything' : 'some fields'}`
    : r.kind === 'theirs' ? `${r.owner}'s, shared with ${c.name} · you can ${r.role}`
      : `Saved in ${c.name} · you can ${r.role}`;
  const others = (c.memberList || []).filter(m => m.user_id !== _teamData.myId).map(m => m.email || 'a teammate');
  const sheet = openAgentsSheet(r.title || 'Item', `
    <div class="ag-sheet-h">${avatar}<div class="ag-grow"><div class="ag-t1 ag-lg">${esc(r.title || 'Untitled')}</div><div class="ag-t2 ag-wrap">${esc(sub)}</div></div>
      <button type="button" class="ag-icbtn plain" data-act="close" aria-label="Close">${SH_I.x}</button></div>
    <div class="ag-sheet-b">
      ${r.kind === 'mine' ? `<div class="ag-lbl">Members can</div>${roleCardsHTML(r.role, r.share.whole)}` : ''}
      ${r.kind === 'stored' ? `<div class="ag-note">Stored in the collection itself (shared the older way).${manage ? ' Converting makes it an item of yours, shared back to this collection: teammates keep seeing and editing it.' : ''}</div>` : ''}
      <div class="ag-note">${esc(c.name)} has ${plural2(c.members, 'member', 'members')}: you${others.length ? ` and ${esc(joinAnd(others))}` : ''}.</div>
    </div>
    <div class="ag-foot">${r.kind === 'mine' ? `<button type="button" class="ag-btn danger coll-unshare" data-act="remove">${SH_I.trash}Remove from collection</button>` : ''}
      ${r.kind === 'stored' && manage ? '<button type="button" class="ag-btn coll-convert-one" data-act="convert">Convert</button>' : ''}<span class="ag-grow"></span>
      <button type="button" class="ag-btn" data-act="open">Open in vault</button>
      ${r.kind === 'mine' ? '<button type="button" class="ag-btn primary" data-act="save">Save</button>' : '<button type="button" class="ag-btn" data-act="cancel">Close</button>'}</div>`);
  sheet.querySelector('[data-act=close]').addEventListener('click', closeAgentsOverlays);
  sheet.querySelector('[data-act=cancel]')?.addEventListener('click', closeAgentsOverlays);
  sheet.querySelector('[data-act=open]').addEventListener('click', () => showView('accounts', { openItemId: r.id }));
  sheet.querySelector('[data-act=save]')?.addEventListener('click', () => {
    const role = sheet.querySelector('input[name=sh-role]:checked')?.value || r.role;
    if (role === r.role) { closeAgentsOverlays(); return; }
    shAct(sheet, async () => {
      try { await VaultShares.setRole(r.share.id, { collection_id: c.id }, role); } catch (e) {
        throw new Error(e?.status === 404 ? 'It was removed from the collection meanwhile' : 'Could not change it — check your connection');
      }
      sharingChanged();
      setStatus(`"${c.name}" ${role === 'edit' ? 'can edit' : 'can view'} it now`);
    }, renderTeamPanel);
  });
  sheet.querySelector('[data-act=remove]')?.addEventListener('click', () => openConfirm({
    title: `Remove ${r.title || 'it'} from "${c.name}"?`,
    body: `<p>Its members won't see it anymore, or get its changes. It stays in your vault.</p>
      <p>What they've already seen they may still have: <b class="sh-strong">change its password</b> if that matters.</p>`,
    confirm: 'Remove from collection',
    onConfirm: async () => {
      try {
        const key = await VaultKeys.getKey();
        const item = await VaultStore.get(r.id, key);
        const next = await VaultShares.unshare(item, r.share.id, { collection_id: c.id });
        if (next !== item) await VaultShares.attach(item.id, next.shares, key);
      } catch { throw new Error('Could not remove it — check your connection'); }
      sharingChanged();
      setStatus(`"${r.title}" is no longer shared in "${c.name}"`);
    },
    after: renderTeamPanel,
  }));
  sheet.querySelector('[data-act=convert]')?.addEventListener('click', () => openConfirmPlain({
    title: `Convert ${r.title || 'it'}?`,
    body: `<p>It moves into your vault and is shared back to "${esc(c.name)}" — teammates keep seeing and editing it. If you leave the team, it leaves the collection with you.</p>`,
    confirm: 'Convert',
    onConfirm: () => runConvert(c, r.id),
  }));
  focusAgentsOverlay(sheet, sheet.querySelector('input[name=sh-role]:checked') || sheet.querySelector('[data-act=open]'));
}

// My live 2FA codes shared with collection `c`: what its members get, and
// stopping it (the code itself goes when the collection was its last
// recipient).
function openCollCodesSheet(c, r) {
  const sheet = openAgentsSheet(r.title || 'Live 2FA codes', `
    <div class="ag-sheet-h">${avatarHTML(r.own || { name: r.title || '?' }, 'sh-item-av')}<div class="ag-grow"><div class="ag-t1 ag-lg">${esc(r.title || 'Untitled')}</div>
      <div class="ag-t2 ag-wrap">${esc(`Yours, shared with ${c.name} · live 2FA codes`)}</div></div>
      <button type="button" class="ag-icbtn plain" data-act="close" aria-label="Close">${SH_I.x}</button></div>
    <div class="ag-sheet-b"><div class="ag-note">Its members get each code when they need it, never the secret; whoever joins ${esc(c.name)} later gets them too.</div></div>
    <div class="ag-foot"><button type="button" class="ag-btn danger" data-act="remove">${SH_I.trash}Remove from collection</button><span class="ag-grow"></span>
      ${r.id ? '<button type="button" class="ag-btn" data-act="open">Open in vault</button>' : ''}<button type="button" class="ag-btn" data-act="cancel">Close</button></div>`);
  sheet.querySelector('[data-act=close]').addEventListener('click', closeAgentsOverlays);
  sheet.querySelector('[data-act=cancel]').addEventListener('click', closeAgentsOverlays);
  sheet.querySelector('[data-act=open]')?.addEventListener('click', () => showView('accounts', { openItemId: r.id }));
  sheet.querySelector('[data-act=remove]').addEventListener('click', () => openConfirm({
    title: `Stop sharing ${r.title || 'its'} codes with "${c.name}"?`,
    body: '<p>Its members won\'t get its 2FA codes anymore. They never had the secret, so there\'s nothing to reset.</p>',
    confirm: 'Remove from collection',
    onConfirm: async () => {
      const last = !r.code.recipient_ids.length && (r.code.collection_ids || []).every(x => x === c.id);
      const account = await CloudSync.currentAccount();
      const ok = await (last ? Sharing.revokeCode(_teamData.team.id, r.code.id, account) : Sharing.revokeCollection(_teamData.team.id, r.code.id, c.id, account)).catch(() => false);
      if (!ok) throw new Error('Could not remove it — check your connection');
      mySharedCodes = await Sharing.getMyCodes(_teamData.team.id).catch(() => mySharedCodes);
      refreshSharedBadges();
      sharingChanged();
      setStatus(`"${c.name}" no longer gets the codes of "${r.title}"`);
    },
    after: renderTeamPanel,
  }));
  focusAgentsOverlay(sheet, sheet.querySelector('[data-act=cancel]'));
}

// Adding one of my items: search the vault, then what its members get (the
// share sheet's second step, the collection already picked).
function openAddItemSheet(c, inIt) {
  const have = new Set(inIt.filter(r => r.kind === 'mine').map(r => r.id));
  const own = [...accounts.map(a => ({ id: a._id, title: a.name, entry: a, type: 'login', sub: a.email || '' })),
    ...otherItems.map(i => ({ id: i.id, title: i.title, entry: entryOf(i), type: i.type, sub: Vault.TYPES[i.type]?.label || '' }))]
    .filter(x => x.id && !have.has(x.id)).sort((a, b) => (a.title || '').localeCompare(b.title || ''));
  const sheet = openAgentsSheet(`Add an item to ${c.name}`, `
    <div class="ag-sheet-h"><div class="ag-grow"><div class="ag-t1 ag-lg">Add an item to ${esc(c.name)}</div><div class="ag-t2">Next, what its members get. It stays in your vault.</div></div>
      <button type="button" class="ag-icbtn plain" data-act="close" aria-label="Close">${SH_I.x}</button></div>
    <div class="ag-sheet-b"><input type="text" class="ag-search coll-item-search" placeholder="Search the vault…" aria-label="Search the vault"><div class="ag-pick"></div></div>
    <div class="ag-foot"><button type="button" class="ag-btn" data-act="cancel">Cancel</button><span class="ag-grow"></span>
      <button type="button" class="ag-btn primary" data-act="add" disabled>Next</button></div>`);
  const input = sheet.querySelector('input');
  const pick = sheet.querySelector('.ag-pick');
  const btn = sheet.querySelector('[data-act=add]');
  let chosen = null;
  const show = () => {
    const q = input.value.trim().toLowerCase();
    const found = own.filter(x => !q || `${x.title} ${x.sub}`.toLowerCase().includes(q)).slice(0, 30);
    pick.innerHTML = found.map(x => `<button type="button" data-id="${esc(x.id)}" class="${chosen?.id === x.id ? 'sel' : ''}"><span class="ag-radio"></span>${avatarHTML(x.entry, 'ag-fav')}
      <span class="ag-grow"><span class="ag-t1">${esc(x.title || 'Untitled')}</span><span class="ag-t2">${esc(x.sub)}</span></span></button>`).join('') || '<div class="ag-note">Nothing matches.</div>';
    pick.querySelectorAll('button').forEach(b => b.addEventListener('click', () => {
      chosen = own.find(x => x.id === b.dataset.id);
      pick.querySelectorAll('button').forEach(x => x.classList.toggle('sel', x === b));
      btn.disabled = false;
      btn.textContent = 'Next';
    }));
  };
  input.addEventListener('input', show);
  show();
  sheet.querySelector('[data-act=close]').addEventListener('click', closeAgentsOverlays);
  sheet.querySelector('[data-act=cancel]').addEventListener('click', closeAgentsOverlays);
  // Then what its members get (everything by default, view), like any share.
  btn.addEventListener('click', async () => {
    if (!chosen) return;
    btn.disabled = true;
    let ctx = null;
    try { ctx = await loadItemSharing(chosen.id); } catch { /* below */ }
    if (!ctx?.item || !ctx.team) { btn.disabled = false; setStatus(ctx && !ctx.item ? 'Save it first' : 'Could not load your team — check your connection', false); return; }
    openNewShareSheet(ctx, renderTeamPanel, { colls: [c.id] });
  });
  input.focus();
}

// ── Converting a collection's older items (docs/sharing.md) ──
// Each conversion is one server transaction (POST …/items/:id/convert): my
// new personal item — carrying its share key — its whole copy and the
// collection's edit grant are created and the source deleted together, only
// if the source is still the revision read here. A 409 (a teammate changed
// it) is retried once with their version; a 404 means it's already
// converted (an answer lost, or another manager) and counts as done.
// `onlyId`: just that item. Returns { done, failed, refreshed }.
// Never beside an unfinished "Start fresh": it would delete the new items on
// the server before they got here.
async function convertCollectionItems(c, onlyId = null) {
  const key = await VaultKeys.getKey();
  const account = await CloudSync.currentAccount();
  Object.assign(_idRemaps, (await VaultSync.finishStartFresh(key))?.remapped);
  return VaultSync.normally(() => convertItemsNow(c, onlyId, key, account));
}

async function convertItemsNow(c, onlyId, key, account) {
  let done = 0, failed = 0;
  for (const { item, revision } of (await VaultCollections.snapshot(c)).filter(x => !onlyId || x.item.id === onlyId)) {
    let res = await convertOne(c, item, revision, key, account);
    if (res === 'conflict') {
      await VaultCollections.pull(c).catch(() => {});
      const fresh = (await VaultCollections.snapshot(c)).find(x => x.item.id === item.id);
      res = fresh ? await convertOne(c, fresh.item, fresh.revision, key, account) : 'gone';
    }
    if (res === 'ok') done++;
    else if (res !== 'gone') failed++;
  }
  // My new items (with their share keys) come in through sync; the sources
  // leave the collection's local copy. Reloaded whatever happened; a failed
  // sync is reported (the items are on the server, not here yet).
  let refreshed = true;
  try { Object.assign(_idRemaps, (await VaultSync.sync(key, { account })).remapped); } catch { refreshed = false; }
  await VaultCollections.pull(c).catch(() => {});
  await reloadFromVault(key);
  _convertNotSynced = !refreshed && done > 0;
  return { done, failed, refreshed };
}

// Converted items that haven't reached this device (its sync failed after
// the conversion): the collection's page offers to sync again.
let _convertNotSynced = false;

async function convertOne(c, source, revision, key, account) {
  // The new item is encrypted with this vault's key: only for its owner.
  if (!(await CloudSync.mayAct(key))) return 'error';
  const s = { id: crypto.randomUUID(), sk: VaultCrypto.b64e(VaultCrypto.generateKey()), whole: true, parts: null };
  const mine = { ...source, id: crypto.randomUUID(), tags: source.tags || [], shares: [s], updatedAt: source.updatedAt || new Date().toISOString() };
  let status;
  try {
    ({ status } = await CloudSync.api(`/collections/${c.id}/items/${source.id}/convert`, {
      method: 'POST',
      asUser: account ?? undefined,
      body: JSON.stringify({
        base_revision: revision,
        item: { id: mine.id, record: await VaultCrypto.encryptItem(mine, key), counts_for_limit: Vault.countsForLimit(mine) },
        share: {
          id: s.id,
          record: await VaultCrypto.encryptItem(VaultShares.project(mine, s), s.sk),
          wrapped_key: await VaultCrypto.encryptName(s.sk, c.key, s.id),
        },
      }),
    }));
  } catch { return 'error'; }
  return status === 200 ? 'ok' : status === 409 ? 'conflict' : status === 404 ? 'gone' : 'error';
}

// ── Before there's a team ──
// The tab is always in the rail. Without a team it says what Team does and
// how much it costs, with Start a team (the web's checkout); with a Team plan
// but no team yet, a name to create it; an invitation waiting goes on top.
const TEAM_FEATURES = [
  ['share', 'Share logins, notes and keys', 'The whole item, only its sign-in, or chosen fields. They can view, or edit with you.'],
  ['lock', 'Live 2FA codes, never the secret', 'Teammates get each code when they need it. Stop, and they can\'t get more.'],
  ['folder', 'Collections', 'Ops, Billing, Clients: a folder the right people share, kept up to date for everyone.'],
  ['door', 'Someone leaves? One tap', 'Remove them and OTPilot lists the passwords they saw, so you change what matters.'],
];
SH_I.door = AG_SVG('<path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4"/><path d="M10 17l5-5-5-5"/><path d="M15 12H3"/>');

const teamFeaturesHTML = (n = 4) => `<div class="ag-card">${TEAM_FEATURES.slice(0, n).map(([i, b, t]) => `<div class="ti-feat"><span class="ag-ai in">${SH_I[i]}</span>
  <div class="ag-grow"><b>${b}</b><span>${t}</span></div></div>`).join('')}</div>`;

async function renderTeamIntro(detail) {
  const { userPlan } = await chrome.storage.local.get('userPlan');
  const signedIn = !!(await SupabaseAuth.getSession().catch(() => null));
  const invites = (typeof _notices !== 'undefined' && _notices.invites) || [];
  const teamPlan = ['team_lite', 'team_pro'].includes(userPlan);
  const safe = `<div class="ag-safe">${SH_I.shield}<span>Your vault stays yours: the team sees only what you share. Shared items are end-to-end encrypted; live 2FA codes are made by the server, which sees the secret while it does.</span></div>`;
  const hero = sub => `<div class="ti-hero"><span class="ag-av lg" style="width:54px;height:54px;border-radius:15px">${SH_I.team}</span>
    <div class="ag-empty-t">Share passwords and 2FA with your team</div><p>${sub}</p></div>`;
  const inviteRows = invites.map((inv, i) => `<div class="ti-invite" data-i="${i}">${personAv(inv.inviter || inv.team_name)}
    <div class="ag-grow"><div class="ag-t1">${esc(inv.inviter || 'A teammate')} invited you to <b>${esc(inv.team_name || 'a team')}</b></div>
    <div class="ag-t2">Join to see what they share with you</div></div>
    <button type="button" class="ag-btn sm" data-act="decline">Decline</button><button type="button" class="ag-btn sm primary" data-act="accept">Accept</button></div>`).join('');

  if (teamPlan) {
    // Paid for on the web, never named. A name being typed survives a redraw.
    const typed = detail.querySelector('#team-create-name')?.value || '';
    detail.innerHTML = `${inviteRows}${hero('Your Team plan is ready. Name your team, then invite people.')}
      <div class="ag-card" style="padding:12px;display:flex;flex-direction:column;gap:8px"><div class="ag-lbl" style="margin:0">Team name</div>
        <input type="text" class="ag-search" id="team-create-name" maxlength="60" placeholder="e.g. Acme" value="${esc(typed)}">
        <button type="button" class="ag-btn primary" id="team-create" style="justify-content:center">Create team</button></div>${safe}`;
    const btn = detail.querySelector('#team-create');
    btn.addEventListener('click', async () => {
      const name = detail.querySelector('#team-create-name').value.trim();
      if (!name) { detail.querySelector('#team-create-name').focus(); return; }
      btn.disabled = true;
      const res = await CloudSync.api('/teams', { method: 'POST', body: JSON.stringify({ name }) }).catch(() => null);
      if (!res?.ok) { btn.disabled = false; setStatus('Could not create the team — check your connection', false); return; }
      await renderSharedCodes();
      renderTeamPanel();
    });
  } else {
    detail.innerHTML = invites.length
      ? `${inviteRows}${hero('Joining is free for you: the team\'s plan covers it. Your vault stays yours.')}${teamFeaturesHTML(3)}`
      : `${hero('Give teammates what they need, take it back when they leave. Nobody sends passwords over chat again.')}
        ${teamFeaturesHTML()}
        <div class="ag-card"><div class="ti-price"><div class="ti-amt">$8 <small>/ month per team</small></div>
          <div class="ag-t2">or $80 / year · 5 people included · +$2 per extra person</div></div>
          <div class="ti-cta">${signedIn
            ? `<a class="ag-btn primary" id="team-start" target="_blank" rel="noopener" href="${esc(`${CONFIG.DASHBOARD_URL}/dashboard/billing`)}">${SH_I.team}Start a team</a>`
            : `<button type="button" class="ag-btn primary" id="team-signin">${SH_I.team}Sign in to start a team</button>`}
            <div class="ti-fine">Includes everything in Personal. Already in a team? Ask its owner to invite you.</div></div></div>
        ${safe}`;
  }
  detail.querySelector('#team-signin')?.addEventListener('click', () => showView('sync'));
  detail.querySelectorAll('.ti-invite').forEach(row => {
    const inv = invites[+row.dataset.i];
    row.querySelectorAll('[data-act]').forEach(b => b.addEventListener('click', async () => {
      row.querySelectorAll('button').forEach(x => { x.disabled = true; });
      const err = await answerInvite(inv, b.dataset.act).catch(() => 'Could not reach OTPilot. Try again.');
      if (err) { setStatus(err, false); row.querySelectorAll('button').forEach(x => { x.disabled = false; }); return; }
      renderTeamPanel();
    }));
  });
}
