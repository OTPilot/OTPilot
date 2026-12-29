'use strict';

// Sharing in the popup (docs/sharing.md), in the
// style of the Agents view: who has an item (a list, each row opening its
// sheet), sharing with someone new (a sheet in two steps: who, then what
// they get), and a confirmation before anything is taken away. Used by the
// item editor ("Sharing", like "AI agents"), Home ("Shared with") and the
// Vault's share page. The logic is in vaultShares.js (item copies, E2E) and
// sharing.js (live 2FA codes, 2-of-2); this file only renders. Loaded after
// agentsView.js (uses its overlays and AG_I).

const SH_I = {
  ...AG_I,
  folder: AG_SVG('<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>'),
  share: AG_SVG('<circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><path d="M8.6 13.5l6.8 4M15.4 6.5l-6.8 4"/>'),
  team: AG_SVG('<path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75"/>'),
  user: AG_SVG('<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>'),
};

// ── People and collections, always told apart ──
// A person: a round avatar with initials (their email below). A collection:
// a square one with a folder ("Collection · N people" below).
function emailInitials(email) {
  const local = String(email || '?').split('@')[0];
  const words = local.split(/[._\-+\s]+/).filter(Boolean);
  return (words.length > 1 ? words[0][0] + words[1][0] : local.slice(0, 1)).toUpperCase() || '?';
}
const personAv = (email, size = '') => `<span class="sh-pav${size ? ` ${size}` : ''}" style="background:${accentColor(String(email || ''))}" aria-hidden="true">${esc(emailInitials(email))}</span>`;
const collAv = (size = '') => `<span class="sh-cav${size ? ` ${size}` : ''}" aria-hidden="true">${SH_I.folder}</span>`;
const peopleCount = n => `${n} ${n === 1 ? 'person' : 'people'}`;
const collName = c => c?.name || 'Collection';
const collSub = c => `Collection · ${peopleCount(c?.members || 0)}`;

// ── What a share gives ──
const SIGNIN_KEYS = ['f:username', 'f:password', 'totp', 'urls'];
function signinPartsOf(item, parts = VaultShares.parts(item)) {
  return item.type === 'login' ? parts.filter(p => SIGNIN_KEYS.includes(p.key)).map(p => p.key) : [];
}

// { label, detail } for share `s` (as the server lists it) of `item`: its
// parts are known from the share key stored in the item (one made on
// another device that hasn't synced has no parts here: "Some fields").
function shareWhat(item, s) {
  const parts = VaultShares.parts(item);
  if (s.whole) return { label: 'Everything', detail: parts.length ? `Name, ${parts.map(p => p.label).join(', ')}` : 'Everything in it' };
  const local = (item.shares || []).find(x => x.id === s.id);
  if (!local) return { label: 'Some fields', detail: 'Chosen fields' };
  const keys = local.parts || [];
  const signin = signinPartsOf(item, parts);
  if (signin.length && keys.length === signin.length && signin.every(k => keys.includes(k))) {
    return { label: 'Sign-in', detail: parts.filter(p => keys.includes(p.key)).map(p => p.label).join(', ') };
  }
  const labels = parts.filter(p => keys.includes(p.key)).map(p => p.label);
  return { label: labels.length ? labels.join(', ') : 'The name only', detail: labels.length ? `Name, ${labels.join(', ')}` : 'Only its name' };
}

// The shared codes (2-of-2) of an item: matched by the name and username
// they were shared with (see findSharedCode).
function codesOfItem(codes, item) {
  const user = Vault.getValue(item, 'username') || '';
  return (codes || []).filter(c => c.account_name === (item.title || '') && (c.account_email || '') === user);
}

// Everything about who has item `itemId`: { item, team, members (not me),
// myId, rows, codes, codesFailed }. `rows`: one per grant ({ kind: 'user' |
// 'collection', share, grant }) and one per person or collection getting its
// live codes ({ kind: 'code', codes, userId | collectionId }). { team: null }
// without a team.
async function loadItemSharing(itemId) {
  const key = await VaultKeys.getKey();
  const item = key && await VaultStore.get(itemId, key).catch(() => null);
  if (!item) return { item: null };
  // What the page shows, and what's done from it, is this sign-in's.
  const account = (await CloudSync.currentAccount()) ?? undefined;
  let myId = null;
  try { myId = (await SupabaseAuth.getSession())?.user?.id ?? null; } catch { /* ignore */ }
  const team = await Sharing.getMyTeam(account);
  if (!team?.id) return { item, team: null };
  // Not me (by id, or by my public key when the session isn't loaded yet).
  const myKey = await TeamKeys.getPublicKeyB64().catch(() => null);
  const all = await Sharing.getMembers(team.id, account);
  const members = all.filter(m => m.user_id !== myId && !(myKey && m.public_key === myKey));
  // The owner's invitations still waiting: shown (greyed out) with why they
  // can't be picked yet.
  const invites = team.owner_id === myId ? await pendingInvites(team.id) : [];
  const mine = (await VaultShares.mine()).filter(s => s.item_id === itemId);
  let codes = [], codesFailed = false;
  if (item.totp?.secret) {
    try { codes = codesOfItem(await Sharing.getMyCodes(team.id, account), item); } catch { codesFailed = true; }
    // An older API says how many have a code, not who: nothing can be
    // replaced safely then (it would drop them).
    if (codes.some(c => !Array.isArray(c.recipient_ids))) codesFailed = true;
  }
  // One row per person or collection getting its codes, whatever code
  // they're in: a replacement whose old code couldn't be removed leaves them
  // in two. (An API from before collections sends no collection_ids.)
  const byUser = new Map(), byColl = new Map();
  for (const c of codes) {
    for (const uid of c.recipient_ids || []) byUser.set(uid, [...(byUser.get(uid) || []), c]);
    for (const cid of c.collection_ids || []) byColl.set(cid, [...(byColl.get(cid) || []), c]);
  }
  const rows = [
    ...mine.flatMap(s => s.grants.map(g => ({ kind: g.user_id ? 'user' : 'collection', share: s, grant: g }))),
    ...[...byUser].map(([uid, cs]) => ({ kind: 'code', codes: cs, userId: uid })),
    ...[...byColl].map(([cid, cs]) => ({ kind: 'code', codes: cs, collectionId: cid })),
  ];
  // The newest code first (the server's order): older ones whose people and
  // collections all have the newest are a replacement left unfinished.
  const [newest, ...older] = codes;
  const within = (c, n) => c.recipient_ids.every(u => n.recipient_ids.includes(u)) && (c.collection_ids || []).every(x => (n.collection_ids || []).includes(x));
  const staleCodes = codesFailed || !newest ? [] : older.filter(c => within(c, newest));
  return { item, team, account, members, invites, allMembers: all, myId, rows, codes, codesFailed, staleCodes };
}

// How a row reads: { av, title, sub, what } (sub: what they have, and their access).
function sharingRowView(ctx, r, { lg = false } = {}) {
  const email = uid => ctx.allMembers?.find(m => m.user_id === uid)?.email || ctx.members?.find(m => m.user_id === uid)?.email || 'A teammate';
  if (r.kind === 'code' && r.collectionId) {
    const c = collections.find(x => x.id === r.collectionId);
    return { av: collAv(lg ? 'lg' : ''), title: collName(c), sub: `${collSub(c)} · Live 2FA codes only`, collection: c,
      what: { label: 'Live 2FA codes', detail: 'Codes as its members need them, never the secret; whoever joins it later gets them too' } };
  }
  if (r.kind === 'code') {
    return { av: personAv(email(r.userId), lg ? 'lg' : ''), title: email(r.userId), sub: 'Live 2FA codes only', what: { label: 'Live 2FA codes', detail: 'Codes as they need them, never the secret' }, email: email(r.userId) };
  }
  const what = shareWhat(ctx.item, r.share);
  const access = `${what.label} · can ${r.grant.role === 'edit' ? 'edit' : 'view'}`;
  if (r.kind === 'user') return { av: personAv(email(r.grant.user_id), lg ? 'lg' : ''), title: email(r.grant.user_id), sub: access, what, email: email(r.grant.user_id) };
  const c = collections.find(x => x.id === r.grant.collection_id);
  return { av: collAv(lg ? 'lg' : ''), title: collName(c), sub: `${collSub(c)} · ${access}`, what, collection: c };
}

const rowKey = r => (r.kind === 'code' ? (r.collectionId ? `code-coll:${r.collectionId}` : `code:${r.userId}`) : `${r.share.id}:${r.grant.user_id || r.grant.collection_id}`);
// A live-code row is a collection's or a person's.
const isCollRow = r => r.kind === 'collection' || (r.kind === 'code' && !!r.collectionId);

// What the share page and the editor say about encryption: item shares are
// end-to-end encrypted; live 2FA codes aren't (the server makes each one).
function sharingSafeText(item) {
  return `End-to-end encrypted: OTPilot's servers never see the items and fields you share.${item?.totp?.secret ? ' Live 2FA codes are different: the server makes each code, and sees the secret while it does.' : ''} What someone has seen they can keep after you stop sharing.`;
}

// What someone loses access to, said in the confirmation: the secrets in
// what they had (a copy of the whole item, or the parts shared).
function secretsSeen(item, r) {
  if (r.kind === 'code') return [];
  const parts = VaultShares.parts(item);
  const local = (item.shares || []).find(x => x.id === r.share.id);
  const has = p => r.share.whole || (local ? (local.parts || []).includes(p.key) : true);
  return parts.filter(p => p.secret && has(p)).map(p => (p.key === 'totp' ? 'the 2FA secret' : `the ${p.label.toLowerCase()}`));
}

// Runs `fn` with `box`'s controls disabled; on success closes the overlays
// and runs `after`; an error shows in `box`.
async function shAct(box, fn, after) {
  const unlock = lockControls(box);
  box.querySelector('.ag-err')?.remove();
  try {
    await fn();
    closeAgentsOverlays();
    await after?.();
  } catch (e) {
    unlock();
    const msg = e?.status === 404 ? 'That changed meanwhile (removed elsewhere?). Close and try again.' : e?.message || 'Could not reach OTPilot. Try again.';
    const foot = box.querySelector('.ag-foot, .ag-btns');
    (foot || box).insertAdjacentHTML(foot ? 'beforebegin' : 'beforeend', `<div class="ag-err" role="alert">${esc(msg)}</div>`);
    // Done in part (a shared code whose old copy stayed): what's under the
    // sheet shows it.
    if (e?.partial) await after?.();
  }
}

// A confirmation dialog: { title, body (HTML), confirm, onConfirm, after }.
// `pending`: its button stays disabled until the caller enables it (what it
// says is still being checked).
function openConfirm({ label, title, body, confirm, onConfirm, after, pending = false }) {
  setAgentsLayer(`<div class="ag-dim"></div><div class="ag-modal sh-confirm" role="alertdialog" aria-modal="true" aria-label="${esc(label || title)}">
    <div class="ag-t1 ag-lg ag-wrap">${esc(title)}</div>${body}
    <div class="ag-btns"><span class="ag-grow"></span><button type="button" class="ag-btn" data-act="cancel">Cancel</button>
      <button type="button" class="ag-btn dangerfill" data-act="confirm"${pending ? ' disabled' : ''}>${esc(confirm)}</button></div></div>`);
  const modal = agentsLayer().querySelector('.ag-modal');
  agentsLayer().querySelector('.ag-dim').addEventListener('click', closeAgentsOverlays);
  modal.querySelector('[data-act=cancel]').addEventListener('click', closeAgentsOverlays);
  modal.querySelector('[data-act=confirm]').addEventListener('click', () => shAct(modal, onConfirm, after));
  modal.querySelector('[data-act=cancel]').focus();
  return modal;
}

// ── Stopping a share ──
// One grant (a person or a collection), or one person's live codes.
async function stopSharing(ctx, r) {
  if (r.kind === 'code') {
    // Every code they're in; a code they're the last one of goes altogether.
    let failed = 0;
    const account = ctx.account ?? await CloudSync.currentAccount();
    for (const c of r.codes) {
      const others = c.recipient_ids.filter(u => u !== r.userId).length + (c.collection_ids || []).filter(x => x !== r.collectionId).length;
      const ok = await (!others ? Sharing.revokeCode(ctx.team.id, c.id, account)
        : r.collectionId ? Sharing.revokeCollection(ctx.team.id, c.id, r.collectionId, account)
          : Sharing.revokeAccess(ctx.team.id, c.id, r.userId, account)).catch(() => false);
      if (!ok) failed++;
    }
    mySharedCodes = await Sharing.getMyCodes(ctx.team.id, account).catch(() => mySharedCodes);
    refreshSharedBadges();
    sharingChanged();
    if (failed) throw new Error('Could not stop sharing. Check your connection.');
  } else {
    const k = await VaultKeys.getKey();
    const stored = await VaultStore.get(ctx.item.id, k);
    const next = await VaultShares.unshare(stored, r.share.id, r.grant.user_id ? { user_id: r.grant.user_id } : { collection_id: r.grant.collection_id });
    if (next !== stored) await VaultShares.attach(ctx.item.id, next.shares, k);
  }
  sharingChanged();
}

function confirmStopSharing(ctx, r, after) {
  const v = sharingRowView(ctx, r);
  const name = ctx.item.title || 'this item';
  const who = isCollRow(r) ? `"${v.title}"` : v.email;
  const seen = secretsSeen(ctx.item, r);
  const site = (ctx.item.urls || [])[0];
  const body = r.kind === 'code'
    ? `<p>${r.collectionId ? `Its members won't get its 2FA codes anymore (through ${esc(who)}).` : `${esc(who)} won't get its 2FA codes anymore.`} They never had the secret, so there's nothing to reset.</p>`
    : `<p>${r.kind === 'collection' ? 'Its members' : 'They'} won't see it anymore, or get its changes.${seen.length ? ` What ${r.kind === 'collection' ? 'they' : 'they'} have already seen (${esc(joinAnd(seen))}) ${r.kind === 'collection' ? 'they' : 'they'} may still have.` : ''}</p>
      ${seen.length ? `<p><b class="sh-strong">To be safe, change ${seen.some(s => /password/.test(s)) ? 'the password' : 'those secrets'}</b>${seen.includes('the 2FA secret') ? ' and reset the 2FA' : ''}${site ? ` on ${esc(site)}` : ''} afterwards.</p>` : ''}`;
  openConfirm({
    title: `Stop sharing ${name} with ${isCollRow(r) ? v.title : v.email}?`,
    body,
    confirm: 'Stop sharing',
    onConfirm: async () => {
      await stopSharing(ctx, r);
      setStatus(`Stopped sharing with ${who}`);
    },
    after,
  });
}

// ── One recipient's sheet: what they have, view / edit, stop sharing ──
function openRecipientSheet(ctx, r, after) {
  const v = sharingRowView(ctx, r, { lg: true });
  const code = r.kind === 'code';
  const editable = !code && r.share.whole;
  const role = code ? null : r.grant.role === 'edit' ? 'edit' : 'view';
  const sub = isCollRow(r) ? esc(collSub(v.collection)) : 'Teammate';
  const sheet = openAgentsSheet(v.title, `
    <div class="ag-sheet-h">${v.av}<div class="ag-grow"><div class="ag-t1 ag-lg">${esc(v.title)}</div><div class="ag-t2">${sub}</div></div>
      <button type="button" class="ag-icbtn plain" data-act="close" aria-label="Close">${SH_I.x}</button></div>
    <div class="ag-sheet-b">
      <div class="ag-lbl">What ${isCollRow(r) ? 'its members have' : 'they have'}</div>
      <div class="ag-card"><div class="ag-card-row"><span class="ag-ai in">${SH_I.check}</span><div class="ag-grow"><div class="ag-t1">${esc(v.what.label)}</div><div class="ag-t2 ag-wrap">${esc(v.what.detail)}</div></div></div></div>
      <div class="ag-note">${code ? `${r.collectionId ? 'Its members get' : 'They get'} each code when they need it, never the secret. Copies and fills are logged.` : 'To give them less, stop sharing and share again with less.'}</div>
      ${code ? '' : `<div class="ag-lbl">${r.kind === 'collection' ? 'Its members can' : 'They can'}</div>${roleCardsHTML(role, editable)}`}
    </div>
    <div class="ag-foot"><button type="button" class="ag-btn danger" data-act="stop">${SH_I.trash}Stop sharing</button><span class="ag-grow"></span>
      <button type="button" class="ag-btn" data-act="cancel">Cancel</button>
      ${code ? '' : '<button type="button" class="ag-btn primary" data-act="save">Save</button>'}</div>`);
  sheet.classList.add('sh-recipient');
  sheet.querySelector('[data-act=close]').addEventListener('click', closeAgentsOverlays);
  sheet.querySelector('[data-act=cancel]').addEventListener('click', closeAgentsOverlays);
  sheet.querySelector('[data-act=stop]').addEventListener('click', () => confirmStopSharing(ctx, r, after));
  sheet.querySelector('[data-act=save]')?.addEventListener('click', () => {
    const next = sheet.querySelector('input[name=sh-role]:checked')?.value || role;
    if (next === role) { closeAgentsOverlays(); return; }
    shAct(sheet, async () => {
      try {
        // Just this grant's role (no key involved): the item isn't
        // rewritten, and a grant removed meanwhile isn't brought back.
        await VaultShares.setRole(r.share.id, r.grant.user_id ? { user_id: r.grant.user_id } : { collection_id: r.grant.collection_id }, next);
      } catch (e) {
        if (e?.status === 404) throw new Error('They were removed from it meanwhile');
        throw e;
      }
      sharingChanged();
      setStatus(`${r.kind === 'collection' ? `"${v.title}"` : v.title} ${next === 'edit' ? 'can edit' : 'can view'} it now`);
    }, after);
  });
  focusAgentsOverlay(sheet, sheet.querySelector('input[name=sh-role]:checked') || sheet.querySelector('[data-act=cancel]'));
}

// Can view / Can edit as two cards; edit only for a copy of everything.
function roleCardsHTML(role, editable) {
  return `<div class="sh-seg" role="radiogroup">
    <label class="sh-o"><input type="radio" name="sh-role" value="view"${role !== 'edit' ? ' checked' : ''}><b>Can view</b><span>Use and copy it</span></label>
    <label class="sh-o${editable ? '' : ' dis'}"><input type="radio" name="sh-role" value="edit"${role === 'edit' ? ' checked' : ''}${editable ? '' : ' disabled'}><b>Can edit</b><span>${editable ? 'Changes reach you and everyone' : 'Only when you share everything'}</span></label>
  </div>`;
}

// ── Sharing with someone new: who, then what they get ──
// `preset.colls`: collection ids already picked (a collection's + Add an
// item): the sheet opens on what they get.
function openNewShareSheet(ctx, after, preset = {}) {
  const item = ctx.item;
  const parts = VaultShares.parts(item);
  const signin = signinPartsOf(item, parts);
  const hasCodes = !!item.totp?.secret;
  // Who already has it: listed under "Shared with" (where their access is
  // changed), not offered again — sharing again would rewrite their grant.
  const itemRows = ctx.rows.filter(r => r.kind !== 'code');
  const hasUser = new Set(itemRows.filter(r => r.kind === 'user').map(r => r.grant.user_id));
  const hasColl = new Set(itemRows.filter(r => r.kind === 'collection').map(r => r.grant.collection_id));
  const codeUsers = new Set(ctx.rows.filter(r => r.kind === 'code' && r.userId).map(r => r.userId));
  const codeColls = new Set(ctx.rows.filter(r => r.kind === 'code' && r.collectionId).map(r => r.collectionId));
  const people = ctx.members.filter(m => !hasUser.has(m.user_id));
  const writable = collections.filter(c => c.key && c.role !== 'view' && c.teamId === ctx.team.id);
  const colls = writable.filter(c => !hasColl.has(c.id));
  const already = [
    ...ctx.members.filter(m => hasUser.has(m.user_id)).map(m => m.email || 'A teammate'),
    ...collections.filter(c => hasColl.has(c.id)).map(collName),
  ];
  const st = { step: 1, users: new Set(), colls: new Set((preset.colls || []).filter(id => colls.some(c => c.id === id))), what: 'everything', parts: new Set(parts.map(p => p.key)), role: 'view' };
  const name = item.title || 'this item';
  const sheet = openAgentsSheet(`Share ${name}`, ''); // drawn by step below
  sheet.classList.add('sh-newshare');
  const pickedNames = () => [
    ...people.filter(m => st.users.has(m.user_id)).map(m => (m.email || 'A teammate').split('@')[0]),
    ...colls.filter(c => st.colls.has(c.id)).map(collName),
  ];
  const steps = n => `<div class="sh-steps">${n === 1 ? '<b>1 · Who</b>' : '<span>1 · Who</span>'}<i></i>${n === 2 ? '<b>2 · What they get</b>' : '<span>2 · What they get</span>'}</div>`;
  const head = n => `<div class="ag-sheet-h"><div class="ag-grow"><div class="ag-t1 ag-lg">Share ${esc(name)}</div>${steps(n)}</div>
    <button type="button" class="ag-icbtn plain" data-act="close" aria-label="Close">${SH_I.x}</button></div>`;

  const drawWho = () => {
    const personRow = m => {
      const off = !m.public_key;
      const sub = off ? esc(NOT_SET_UP) : `${esc(m.email || '')}${codeUsers.has(m.user_id) ? ' · has live 2FA codes now' : ''}`;
      return `<label class="sh-pi${off ? ' off' : ''}" data-search="${esc((m.email || '').toLowerCase())}"><input type="checkbox" class="sh-pick-user" value="${esc(m.user_id)}"${st.users.has(m.user_id) ? ' checked' : ''}${off ? ' disabled' : ''}>
        ${personAv(m.email)}<span class="ag-grow"><span class="ag-t1">${esc(m.email || 'A teammate')}</span><span class="ag-t2">${sub}</span></span></label>`;
    };
    const collRow = c => `<label class="sh-pi" data-search="${esc(collName(c).toLowerCase())}"><input type="checkbox" class="sh-pick-coll" value="${esc(c.id)}"${st.colls.has(c.id) ? ' checked' : ''}>
      ${collAv()}<span class="ag-grow"><span class="ag-t1">${esc(collName(c))}</span><span class="ag-t2">${esc(collSub(c))}${codeColls.has(c.id) ? ' · has live 2FA codes now' : ''}</span></span></label>`;
    sheet.innerHTML = `${head(1)}
      <div class="ag-sheet-b">
        <input type="text" class="ag-search sh-search" placeholder="Search teammates and collections" aria-label="Search teammates and collections">
        <div class="ag-lbl">People</div>
        ${people.length || ctx.invites?.length ? `<div class="sh-pick">${people.map(personRow).join('')}${(ctx.invites || []).map(invitedRowHTML).join('')}</div>`
          : `<div class="ag-note">${ctx.members.length ? 'Every teammate has it already.' : ctx.team.owner_id === ctx.myId ? 'No teammates yet. Invite them from the Team tab.' : 'No teammates to pick yet: you can share with the teammates you already share something with, or with a collection.'}</div>`}
        ${waitingNoteHTML(people, ctx.invites)}
        ${colls.length || writable.length ? `<div class="ag-lbl">Collections</div>
          ${colls.length ? `<div class="sh-pick">${colls.map(collRow).join('')}</div>` : '<div class="ag-note">Every collection you can add to has it already.</div>'}` : ''}
        <div class="ag-note sh-nomatch" hidden>Nothing matches.</div>
        ${already.length ? `<div class="ag-note sh-already">Already have it: ${esc(already.join(', '))}</div>` : ''}
      </div>
      <div class="ag-foot"><span class="sh-sum ag-grow"></span><button type="button" class="ag-btn" data-act="cancel">Cancel</button>
        <button type="button" class="ag-btn primary" data-act="next">Next</button></div>`;
    const sum = () => {
      const n = st.users.size + st.colls.size;
      sheet.querySelector('.sh-sum').innerHTML = n ? `<b>${n} selected</b> · ${esc(pickedNames().join(', '))}` : 'Pick who gets it';
      sheet.querySelector('[data-act=next]').disabled = !n;
    };
    sheet.querySelectorAll('.sh-pick-user').forEach(c => c.addEventListener('change', () => { if (c.checked) st.users.add(c.value); else st.users.delete(c.value); sum(); }));
    sheet.querySelectorAll('.sh-pick-coll').forEach(c => c.addEventListener('change', () => { if (c.checked) st.colls.add(c.value); else st.colls.delete(c.value); sum(); }));
    const search = sheet.querySelector('.sh-search');
    search.addEventListener('input', () => {
      const q = search.value.trim().toLowerCase();
      let shown = 0;
      sheet.querySelectorAll('.sh-pi').forEach(l => { const on = !q || l.dataset.search.includes(q); l.hidden = !on; shown += on; });
      sheet.querySelector('.sh-nomatch').hidden = !q || shown > 0;
    });
    wire();
    sheet.querySelector('[data-act=next]').addEventListener('click', () => {
      st.step = 2; drawWhat();
    });
    sum();
    search.focus();
  };

  const drawWhat = () => {
    const opts = [
      ['everything', 'Everything', 'All fields, notes and websites · they can be allowed to edit', ''],
      ...(signin.length && signin.length < parts.length ? [['signin', 'Sign-in', 'Username, password, 2FA and websites', '']] : []),
      ...(hasCodes ? [['codes', 'Live 2FA codes', 'Codes as they need them: they never get the secret',
        ctx.codesFailed ? 'Couldn\'t check who gets its codes now. Try again later.' : '']] : []),
      ...(parts.length ? [['fields', 'Choose fields', 'Pick exactly what', '']] : []),
    ];
    sheet.innerHTML = `${head(2)}
      <div class="ag-sheet-b">
        <div class="ag-lbl">What they get</div>
        <div class="ag-opts" role="radiogroup">${opts.map(([v, b, s, off]) => `<label class="ag-opt${off ? ' dis' : ''}">
          <input type="radio" name="sh-what" class="sh-what" value="${v}"${st.what === v ? ' checked' : ''}${off ? ' disabled' : ''}>
          <span class="ag-grow"><b>${b}</b><span>${esc(off || s)}</span></span>${v === 'everything' ? '<em class="ag-def">Default</em>' : ''}</label>`).join('')}</div>
        <div class="sh-parts"${st.what === 'fields' ? '' : ' hidden'}><span class="sh-chip lock">${SH_I.lock}Name</span>
          ${parts.map(p => `<label class="sh-chip"><input type="checkbox" class="sh-part" value="${esc(p.key)}"${st.parts.has(p.key) ? ' checked' : ''}>${esc(p.label)}</label>`).join('')}</div>
        <div class="sh-warnbox" hidden>${SH_I.warn}<span>Includes the <b>2FA secret</b>: they can keep making codes, even after you stop sharing.${hasCodes ? ' For codes only, pick <b>Live 2FA codes</b>.' : ''}</span></div>
        <div class="sh-can">
          <div class="ag-lbl">They can</div>
          ${roleCardsHTML(st.role, st.what === 'everything')}
        </div>
        <div class="ag-note sh-codes-note" hidden>They get each code when they need it, never the secret${st.colls.size ? ' (through a collection, whoever joins it later too)' : ''}. Copies and fills are logged, and when you stop sharing they can't get codes anymore. Not end-to-end encrypted: OTPilot's server makes each code, and sees the secret while it does.</div>
      </div>
      <div class="ag-foot"><button type="button" class="ag-btn" data-act="back">${SH_I.back}Back</button><span class="sh-sum ag-grow"></span>
        <button type="button" class="ag-btn primary" data-act="share">Share</button></div>`;
    const chosen = () => (st.what === 'everything' ? parts.map(p => p.key) : st.what === 'signin' ? signin : st.what === 'codes' ? [] : [...st.parts]);
    const sync = () => {
      st.what = sheet.querySelector('.sh-what:checked')?.value || 'everything';
      st.parts = new Set([...sheet.querySelectorAll('.sh-part:checked')].map(c => c.value));
      sheet.querySelector('.sh-parts').hidden = st.what !== 'fields';
      // Editing is for a copy of the whole item.
      const edit = sheet.querySelector('input[name=sh-role][value=edit]');
      edit.disabled = st.what !== 'everything';
      edit.closest('.sh-o').classList.toggle('dis', edit.disabled);
      edit.closest('.sh-o').querySelector('span').textContent = edit.disabled ? 'Only when you share everything' : 'Changes reach you and everyone';
      if (edit.disabled && edit.checked) sheet.querySelector('input[name=sh-role][value=view]').checked = true;
      st.role = sheet.querySelector('input[name=sh-role]:checked')?.value || 'view';
      sheet.querySelector('.sh-can').hidden = st.what === 'codes';
      sheet.querySelector('.sh-codes-note').hidden = st.what !== 'codes';
      sheet.querySelector('.sh-warnbox').hidden = st.what === 'codes' || !chosen().includes('totp');
      const n = chosen().length;
      const what = st.what === 'everything' ? 'Everything' : st.what === 'signin' ? 'Sign-in' : st.what === 'codes' ? 'Live 2FA codes'
        : n ? `${n} field${n === 1 ? '' : 's'}` : 'The name';
      sheet.querySelector('.sh-sum').innerHTML = `${esc(what)} → <b>${esc(pickedNames().join(', '))}</b>${st.what === 'codes' ? '' : ` · can ${st.role}`}`;
    };
    sheet.querySelectorAll('input').forEach(i => i.addEventListener('change', sync));
    wire();
    sheet.querySelector('[data-act=back]').addEventListener('click', () => { st.step = 1; drawWho(); });
    sheet.querySelector('[data-act=share]').addEventListener('click', () => doShare(chosen()));
    sync();
    focusAgentsOverlay(sheet, sheet.querySelector('.sh-what:checked'));
  };

  const doShare = async chosenKeys => {
    const users = people.filter(m => st.users.has(m.user_id));
    const cs = colls.filter(c => st.colls.has(c.id));
    if (st.what === 'codes') {
      await shAct(sheet, async () => {
        await shareLiveCodes(ctx, users, cs);
        setStatus(`Sharing live 2FA codes of "${name}" ✓`);
      }, after);
      return;
    }
    const whole = st.what === 'everything';
    if (!(await riskyShareOk(item, chosenKeys))) return;
    const grants = [...users.map(u => ({ user: u, role: st.role })), ...cs.map(c => ({ collection: c, role: st.role }))];
    await shAct(sheet, async () => {
      const k = await VaultKeys.getKey();
      await VaultSync.sync(k); // the item has to be on the server to be shared
      const stored = await VaultStore.get(item.id, k);
      const next = await VaultShares.share(stored, whole ? null : chosenKeys, grants);
      if (next !== stored) {
        await VaultShares.attach(item.id, next.shares, k);
        // Upload the item with its new share key right away, so another of
        // my devices gets it before it can save a version without it.
        await VaultSync.sync(k).catch(() => {});
      }
      sharingChanged();
      setStatus(`Shared "${stored.title || 'item'}" ✓`);
    }, after);
  };

  const wire = () => {
    sheet.querySelector('[data-act=close]').addEventListener('click', closeAgentsOverlays);
    sheet.querySelector('[data-act=cancel]')?.addEventListener('click', closeAgentsOverlays);
  };
  if (st.colls.size) drawWhat(); else drawWho();
}

// Someone who can't get anything yet: what's shared (an item, a live code's
// share) is encrypted to their key, which exists once they sign in to OTPilot 2.0 — and an invited
// person has none until they accept. They're listed, greyed out, saying so.
const NOT_SET_UP = 'Can\'t add yet: hasn\'t signed in to OTPilot 2.0';
const INVITED = 'Invited · can\'t add until they accept and sign in to OTPilot 2.0';
async function pendingInvites(teamId) {
  try { return (await Sharing.getTeam(teamId))?.invites || []; } catch { return []; }
}
const invitedRowHTML = i => `<div class="sh-pi off sh-invited" data-search="${esc((i.email || '').toLowerCase())}"><input type="checkbox" disabled aria-label="${esc(i.email)}: ${esc(INVITED)}">
  ${personAv(i.email)}<span class="ag-grow"><span class="ag-t1">${esc(i.email)}</span><span class="ag-t2">${esc(INVITED)}</span></span></div>`;
// Why some people are greyed out, once, under the list.
function waitingNoteHTML(people, invites = []) {
  if (!people.some(m => !m.public_key) && !invites?.length) return '';
  return '<div class="ag-note sh-waiting-note">Greyed out: they can\'t be added yet. What you share with someone is encrypted to a key they get when they sign in to OTPilot 2.0 (after accepting the invitation). Once they do, add them here.</div>';
}

// Asks before sharing the parts `keys` of `item` when they hold a wallet's
// recovery phrase or keys (whoever gets them controls its funds) or answers
// to security questions (they reset the account).
async function riskyShareOk(item, keys) {
  const risky = VaultShares.parts(item).filter(p => (p.walletSecret || p.securityQuestion) && keys.includes(p.key));
  const wallet = risky.filter(p => p.walletSecret);
  if (wallet.length && !(await askConfirm({ title: 'Share the wallet\'s secrets?', text: `You're sharing this wallet's ${wallet.map(p => p.label.toLowerCase()).join(', ')}. Whoever gets it controls the wallet's funds, and can keep a copy even after you stop sharing.`, confirm: 'Share anyway' }))) return false;
  if (risky.some(p => p.securityQuestion) && !(await askConfirm({ title: 'Share security answers?', text: 'With them someone can reset the account, and they can keep them even after you stop sharing.', confirm: 'Share anyway' }))) return false;
  return true;
}

// Live 2FA codes (2-of-2) for `users` and collections `colls` (their
// members, now and later): a shared code can't take new recipients (its key
// isn't kept), so the item's codes are shared again — with whoever had them
// plus the new ones — and only then the old ones revoked (a failure leaves
// the old ones as they were).
async function shareLiveCodes(ctx, users, colls = []) {
  const item = ctx.item;
  const account = ctx.account ?? await CloudSync.currentAccount();
  await CloudSync.claimForWrite(await VaultKeys.getKey(), account);
  if (!item.totp?.secret) throw new Error('This item has no 2FA secret to share');
  if (ctx.codesFailed) throw new Error('Couldn\'t check who gets its codes now. Try again.');
  // Who gets them must still be who this page showed: one removed on
  // another device meanwhile would get them back.
  const sig = cs => JSON.stringify(cs.map(c => [c.id, Array.isArray(c.recipient_ids) ? [...c.recipient_ids].sort() : null, [...(c.collection_ids || [])].sort()]).sort());
  const now = codesOfItem(await Sharing.getMyCodes(ctx.team.id, account), item);
  if (sig(now) !== sig(ctx.codes)) throw new Error('Who gets its live codes changed meanwhile. Close this and try again.');
  const had = new Set(ctx.codes.flatMap(c => c.recipient_ids));
  // Never drop someone silently: everyone who has them must be shareable again.
  const keep = ctx.members.filter(m => had.has(m.user_id) && m.public_key);
  if (keep.length < had.size) throw new Error('Someone who gets its codes now couldn\'t be found in your team. Stop sharing with them first, or try again.');
  const recipients = [...keep, ...users.filter(u => !had.has(u.user_id))];
  // The collections that have them too, with their keys (needed to share again).
  const hadColls = new Set(ctx.codes.flatMap(c => c.collection_ids || []));
  const keepColls = collections.filter(c => hadColls.has(c.id) && c.key);
  if (keepColls.length < hadColls.size) throw new Error('A collection that gets its codes now isn\'t open on this device. Stop sharing with it first, or try again.');
  const collRecipients = [...keepColls, ...colls.filter(c => !hadColls.has(c.id))].map(c => ({ id: c.id, key: c.key }));
  const ok = await Sharing.shareCode(ctx.team.id, item.title || '', Vault.getValue(item, 'username') || '', item.totp.secret, recipients, collRecipients, account);
  if (!ok) throw new Error('Share failed. Check your connection.');
  let failed = 0;
  for (const c of ctx.codes) if (!(await Sharing.revokeCode(ctx.team.id, c.id, account).catch(() => false))) failed++;
  mySharedCodes = await Sharing.getMyCodes(ctx.team.id, account).catch(() => mySharedCodes);
  refreshSharedBadges();
  sharingChanged();
  if (failed) {
    const e = new Error('Shared, but its previous code couldn\'t be removed (the same people have it twice). Use Finish on the share page.');
    e.partial = true;
    throw e;
  }
}

// Removes the older codes of an unfinished replacement (their people all
// have the newest).
async function finishCodeReplacement(ctx) {
  // As the server has them now: the replacement must still be there, still
  // with everyone the old copies have (revoked elsewhere meanwhile, the old
  // copy is the only one left and stays).
  const account = ctx.account ?? await CloudSync.currentAccount();
  const now = codesOfItem(await Sharing.getMyCodes(ctx.team.id, account), ctx.item);
  const [newest] = now;
  const stale = ctx.staleCodes.map(c => now.find(x => x.id === c.id)).filter(Boolean);
  if (!newest || !Array.isArray(newest.recipient_ids) || stale.some(c => c === newest || !Array.isArray(c.recipient_ids) || !c.recipient_ids.every(u => newest.recipient_ids.includes(u))
    || !(c.collection_ids || []).every(x => (newest.collection_ids || []).includes(x)))) {
    throw new Error('Its live codes changed meanwhile. Close this page and open it again.');
  }
  let failed = 0;
  for (const c of stale) if (!(await Sharing.revokeCode(ctx.team.id, c.id, account).catch(() => false))) failed++;
  mySharedCodes = await Sharing.getMyCodes(ctx.team.id, account).catch(() => mySharedCodes);
  refreshSharedBadges();
  sharingChanged();
  if (failed) throw new Error('Could not remove it. Check your connection.');
}

// ── The share page (over the item editor) ──
// Its own page, with the vault's Cancel / Save hidden meanwhile (they'd save
// the item, not the share); ‹ goes back to the item as it was. `open`: what
// to open on it once loaded ({ recipient: rowKey } or { add: true }).
function openShareSheet(entry, open = {}) {
  closeShareSheet();
  const sheet = document.createElement('div');
  sheet.id = 'share-sheet';
  sheet.innerHTML = `<div class="sh-page"></div>`;
  // #acc-detail is the scroll container: the sheet covers its top, so bring
  // that into view (and back to where the user was on close).
  const detail = document.getElementById('acc-detail');
  sheet.dataset.scrollTop = detail.scrollTop;
  detail.scrollTop = 0;
  detail.appendChild(sheet);
  // Focus moves onto the page (never left on the editor under it).
  if (detail.contains(document.activeElement)) document.activeElement.blur();
  renderSharePanel(sheet.querySelector('.sh-page'), entry, open);
}

function closeShareSheet() {
  const sheet = document.getElementById('share-sheet');
  if (!sheet) return;
  closeAgentsOverlays();
  const detail = sheet.parentElement;
  sheet.remove();
  if (detail) detail.scrollTop = Number(sheet.dataset.scrollTop) || 0;
  // The editor's Sharing card shows what changed on the page (only that
  // card: the editor may hold unsaved edits).
  document.querySelector('#acc-detail .sh-editor')?._redraw?.();
}

async function renderSharePanel(page, entry, open = {}) {
  sharingChanged(); // Home's Sharing section reads the shares again
  const itemId = entry._id;
  const back = `<button type="button" class="ag-back ss-back">${SH_I.back}${esc(entry.name || 'Back')}</button>`;
  const wireBack = () => page.querySelector('.ss-back').addEventListener('click', closeShareSheet);
  page.innerHTML = `${back}<div class="ag-note">Loading…</div>`;
  wireBack();
  let ctx;
  try { ctx = await loadItemSharing(itemId); } catch {
    if (!page.isConnected) return;
    page.innerHTML = `${back}<div class="ag-note share-msg">Could not load your team — check your connection.</div>`;
    wireBack();
    return;
  }
  if (!page.isConnected) return;
  if (!ctx.item) { page.innerHTML = `${back}<div class="ag-note share-msg">Save this item first.</div>`; wireBack(); return; }
  if (!ctx.team) {
    page.innerHTML = `${back}<div class="ag-empty sh-empty"><span class="ag-av lg">${SH_I.team}</span>
      <div class="ag-empty-t">Sharing needs a team</div>
      <p>Create a team to share logins, notes and 2FA codes with the people you work with, end-to-end encrypted.</p>
      <a class="ag-btn primary" target="_blank" rel="noopener" href="${esc(`${CONFIG.DASHBOARD_URL}/dashboard/billing`)}">See Team plans</a></div>`;
    wireBack();
    return;
  }
  const again = () => (page.isConnected ? renderSharePanel(page, entry) : null);
  const title = ctx.item.title || entry.name || 'this item';
  const n = ctx.rows.length;
  const head = `<div class="ag-head">${avatarHTML(entry, 'sh-item-av')}<div class="ag-grow"><div class="ag-t1 ag-lg">${esc(title)}</div>
    <div class="ag-t2">${esc(typeLabel(ctx.item.type))}${n ? ` · shared with ${n}` : ''}</div></div></div>`;
  const SAFE = `<div class="ag-safe sh-safe">${SH_I.shield}<span>${esc(sharingSafeText(ctx.item))}</span></div>`;
  if (!n) {
    page.innerHTML = `${back}<div class="ag-empty sh-empty"><span class="ag-av lg">${SH_I.share}</span>
      <div class="ag-empty-t">Share ${esc(title)} with your team</div>
      <p>Give a teammate or a collection the whole ${esc(typeLabel(ctx.item.type).toLowerCase())}${ctx.item.type === 'login' ? ', only its sign-in' : ''}${ctx.item.totp?.secret ? ', or just live 2FA codes' : ''}. You can change it or stop any time.</p>
      <button type="button" class="ag-btn primary sh-add">${SH_I.plus}Share with a teammate or collection</button>${SAFE}</div>`;
  } else {
    page.innerHTML = `${back}${head}
      <div class="ag-sec">Shared with <span class="ag-count">${n}</span><button type="button" class="ag-btn link sm sh-add-link">${SH_I.plus}Share with…</button></div>
      <div class="ag-card sh-list">${ctx.rows.map(r => {
        const v = sharingRowView(ctx, r);
        return `<button type="button" class="ag-row share-grant" data-key="${esc(rowKey(r))}">${v.av}<span class="ag-grow"><span class="ag-t1">${esc(v.title)}</span><span class="ag-t2">${esc(v.sub)}</span></span><span class="ag-chev">${SH_I.chev}</span></button>`;
      }).join('')}
        <button type="button" class="ag-row sh-addrow sh-add"><span class="sh-plus">${SH_I.plus}</span><span class="ag-grow">Share with a teammate or collection</span></button></div>
      ${ctx.codesFailed ? '<div class="ag-note">Who gets its live 2FA codes couldn\'t be loaded.</div>' : ''}
      ${SAFE}`;
  }
  if (ctx.staleCodes.length) {
    page.querySelector('.ag-head, .ag-empty')?.insertAdjacentHTML('afterend', `<div class="ag-banner sh-stale-codes"><i class="ag-dot"></i><div class="ag-grow ag-t2">A previous copy of its live 2FA codes is still shared with the same people.</div>
      <button type="button" class="ag-btn sm primary" data-act="finish">Finish</button></div>`);
    const banner = page.querySelector('.sh-stale-codes');
    banner.querySelector('[data-act=finish]').addEventListener('click', () => shAct(banner, async () => {
      await finishCodeReplacement(ctx);
      setStatus('Done: one copy of its live codes');
    }, again));
  }
  wireBack();
  page.querySelectorAll('.sh-add, .sh-add-link').forEach(b => b.addEventListener('click', () => openNewShareSheet(ctx, again)));
  page.querySelectorAll('.share-grant[data-key]').forEach(b => b.addEventListener('click', () => {
    openRecipientSheet(ctx, ctx.rows.find(r => rowKey(r) === b.dataset.key), again);
  }));
  if (open.add) openNewShareSheet(ctx, again);
  else if (open.recipient) {
    const r = ctx.rows.find(x => rowKey(x) === open.recipient);
    if (r) openRecipientSheet(ctx, r, again);
  }
}

// ── The editor's "Sharing" section (own saved items, team plans) ──
// The same card as "AI agents": a row per recipient (Edit opens their
// sheet, ✕ asks first), and one button to share.
function sharingSectionHTML(entry) {
  if (isSharedEntry(entry) || !entry._id || !_draftBase.some(b => b._id === entry._id)) return '';
  // Without a Team plan: one line about it, and the Team tab.
  if (!_teamPlan) {
    // What this item could give (as the share sheet would offer it).
    const login = !entry._kind;
    const what = login ? (entry.secret ? 'Everything, the sign-in or live 2FA codes' : 'Everything or the sign-in')
      : entry.item?.totp?.secret ? 'Everything, chosen fields or live 2FA codes' : 'Everything or chosen fields';
    return `<div class="acc-field sh-teaser"><label>Sharing</label><button type="button" class="ag-card ag-row sh-teaser-row">
      <span class="ag-av">${SH_I.team}</span><span class="ag-grow"><span class="ag-t1 ag-wrap">Share ${esc(entry.name || 'it')} with your team</span>
      <span class="ag-t2 ag-wrap">${what} · Team plan</span></span><span class="ag-btn link sm">See Team ›</span></button></div>`;
  }
  return `<div class="acc-field sh-editor" data-id="${esc(entry._id)}"><label>Sharing</label><div class="ag-note">Loading…</div></div>`;
}

async function mountSharingSection(body, entry) {
  // Leaving the vault drops its draft: unsaved edits are asked about first.
  body.querySelector('.sh-teaser-row')?.addEventListener('click', async () => {
    syncOpenAccToDraft();
    if (JSON.stringify(draft) !== JSON.stringify(_draftBase) && !(await askConfirm({ title: 'Leave without saving your changes?', text: 'What you changed here is lost.', confirm: 'Leave' }))) return;
    showView('team');
  });
  const box = body.querySelector('.sh-editor');
  if (!box) return;
  const draw = async () => {
    let ctx;
    try { ctx = await loadItemSharing(entry._id); } catch {
      if (box.isConnected) box.innerHTML = '<label>Sharing</label><div class="ag-note">Could not load your team — check your connection.</div>';
      return;
    }
    if (!box.isConnected) return;
    const rows = ctx.team ? ctx.rows : [];
    box.innerHTML = `<label>Sharing</label>
      ${rows.length ? `<div class="ag-card">${rows.map(r => {
        const v = sharingRowView(ctx, r);
        return `<div class="ag-card-row sh-ed-row" data-key="${esc(rowKey(r))}">${v.av}<div class="ag-grow"><div class="ag-t1">${esc(v.title)}</div><div class="ag-t2">${esc(v.sub)}</div></div>
          <button type="button" class="ag-btn link sm" data-act="edit" title="Change what they have">Edit</button>
          <button type="button" class="ag-x" title="Stop sharing with ${esc(v.title)}" aria-label="Stop sharing with ${esc(v.title)}">✕</button></div>`;
      }).join('')}</div>` : '<div class="ag-note">Not shared with anyone.</div>'}
      <div class="ag-btns" style="margin-top:6px"><button type="button" class="ag-btn sm sh-ed-add">${SH_I.plus}Share with a teammate or collection</button></div>
      <div class="ag-note">${esc(sharingSafeText(ctx.item))}</div>`;
    box.querySelector('.sh-ed-add').addEventListener('click', () => { syncOpenAccToDraft(); openShareSheet(entry, ctx.team && ctx.item ? { add: true } : {}); });
    box.querySelectorAll('.sh-ed-row').forEach(row => {
      const r = rows.find(x => rowKey(x) === row.dataset.key);
      row.querySelector('[data-act=edit]').addEventListener('click', () => { syncOpenAccToDraft(); openShareSheet(entry, { recipient: row.dataset.key }); });
      row.querySelector('.ag-x').addEventListener('click', () => confirmStopSharing(ctx, r, draw));
    });
  };
  box._redraw = draw;
  draw();
}

// ── Home: who it's shared with / who shared it ──
// Rows for Home's card (no Copy: there's nothing to copy).
function homeShareRowHTML(av, title, sub, extra = '') {
  return `<div class="home-sh-row">${av}<span class="ag-grow"><span class="ag-t1">${esc(title)}</span>${sub ? `<span class="ag-t2">${sub}</span>` : ''}</span>${extra}</div>`;
}
