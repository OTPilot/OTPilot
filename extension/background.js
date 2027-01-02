'use strict';

importScripts(
  // publicSuffix*.js before emailCodes.js: its registrableDomain uses the list.
  'config.js', 'supabase.js', 'publicSuffixList.js', 'publicSuffix.js', 'emailCodes.js', 'siteRelation.js',
  // 2.0 vault lock: the unlocked vault key lives in chrome.storage.session,
  // which content scripts can't read, so they ask this worker (vaultState /
  // vaultTouch messages).
  'vaultCrypto.js', 'vaultKeys.js', 'vaultStore.js', 'vault.js', 'vaultMigration.js',
  'vaultAccounts.js', 'cloudSync.js', 'vaultLock.js', 'vaultSync.js', 'vaultShares.js', 'keyTransfer.js',
  // 2.1 AI agents: their copies follow what pages save (keys.js wraps them),
  // shared items too (vaultCollections.js re-reads a collection's).
  'keys.js', 'vaultCollections.js', 'agents.js', 'loginActivity.js',
  // The master password recovery copy: saved or deleted later, popup closed.
  'recoveryCopy.js',
  // OTPilot's frames in pages (forms.js's offer and dropdown).
  'totp.js', 'siteMatch.js', 'uiBroker.js',
);

// A code to set up another computer, removed (locked, cancelled, signed out…):
// its upload is deleted too.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'session' && changes[KeyTransfer.STATE]) KeyTransfer.removed(changes[KeyTransfer.STATE]);
});

// Per-item sync (/vault/items) from the worker: after a page saved or changed
// an item, and on the poll alarm — so those changes reach the server (and
// other devices' changes arrive) with the popup closed. Needs a session, sync
// turned on, a plan that syncs and an unlocked vault; otherwise it waits for
// the popup. One run at a time; a request during a run runs it once more.
let _vaultSyncRun = null, _vaultSyncAgain = false;
async function vaultSyncReady() {
  if (!(await SupabaseAuth.getSession())) return false;
  const { userPlan } = await chrome.storage.local.get('userPlan');
  // (Off for another account's vault; an unverified one is checked by the sync.)
  if (!(await CloudSync.isSyncEnabled()) || !['personal', 'team_lite', 'team_pro'].includes(userPlan)) return false;
  return (await VaultLock.state()) === 'unlocked';
}
function queueVaultSync() {
  if (_vaultSyncRun) { _vaultSyncAgain = true; return _vaultSyncRun; }
  _vaultSyncRun = (async () => {
    do {
      _vaultSyncAgain = false;
      try {
        if (!(await vaultSyncReady())) return;
        const key = await VaultKeys.getKey();
        if (!key) return;
        let stats;
        try {
          stats = await VaultSync.sync(key, { onlyIfOn: true });
          // My shared items' copies follow what a page just saved.
          await VaultShares.syncOwner(key).catch(() => {});
          await Agents.syncCopies(key).catch(() => {});
        } finally {
          // The locked-vault index follows what the pull stored, even when
          // the upload after it failed (the pull's progress is saved, so a
          // retry wouldn't report those changes again).
          // (Not after a remote erase: nothing to write back.)
          if ((await VaultLock.state()) !== 'setup') await VaultAccounts.rebuildIndex(key).catch(() => {});
        }
        // Something came in: an open popup redraws (its sync reloads the list).
        if (stats.pulled || stats.deleted || Object.keys(stats.remapped).length) {
          chrome.runtime.sendMessage({ action: 'serverDataChanged', remapped: stats.remapped }).catch(() => {});
        }
      } catch (e) {
        // Offline or signed out: the next save, alarm or popup retries. Ids
        // moved before it failed still reach an open editor.
        if (e?.remapped && Object.keys(e.remapped).length) {
          chrome.runtime.sendMessage({ action: 'serverDataChanged', remapped: e.remapped }).catch(() => {});
        }
      }
    } while (_vaultSyncAgain);
  })().finally(() => { _vaultSyncRun = null; });
  return _vaultSyncRun;
}

// A page changed the vault: upload it, and let an open popup redraw. Agents'
// copies follow the change right away even without vault sync (Free, or
// sync off): they're written straight from the local vault.
function vaultChangedByPage() {
  chrome.runtime.sendMessage({ action: 'serverDataChanged' }).catch(() => {});
  queueVaultSync().then(async () => {
    if (await vaultSyncReady().catch(() => false)) return; // the sync just did it
    if ((await VaultLock.state()) !== 'unlocked') return;
    const key = await VaultKeys.getKey();
    if (key) await Agents.syncCopies(key).catch(() => {});
  }).catch(() => {});
}

// A page whose sign-in data may travel: https, or this machine / network.
const securePage = sender => {
  try {
    const u = new URL(sender.url);
    return u.protocol === 'https:' || (u.protocol === 'http:' && isLocalHost(u.hostname));
  } catch { return false; }
};

// For the page's code auto-fill: the accounts with a 2FA code whose websites
// match the page — ids and settings only, no names nor secrets (the code is
// asked by id, uiBroker.js) — and `auto` on those it may fill without a
// click: the page is covered like for a password (loginCoversHost, stricter
// than matchesPattern) and secure. From the sender only.
async function accountsForPage(sender) {
  const none = { locked: true, accounts: [] };
  if (!ownOrigin(sender)) return none;
  const page = formSender(sender)?.host;
  if (!page) return none;
  const res = await accountsForContent();
  const host = securePage(sender) ? senderHost(sender) : null;
  return {
    locked: res.locked,
    accounts: res.accounts.filter(a => hasCode(a) && accountMatchesHostname(a, page)).map(a => ({
      _id: a._id ?? a.id, autofill: a.autofill !== false, autoLogin: a.autoLogin !== false,
      ...(a.secret === undefined && a.hasTotp === undefined ? {} : { hasTotp: true }),
      auto: !!host && Vault.loginCoversHost(a.urls, host),
    })),
  };
}
// Unlocked accounts carry `secret`; the locked index `hasTotp` (an index from
// before that flag counts as having one).
const hasCode = a => (a.secret !== undefined ? !!a.secret : a.hasTotp !== false);

// Accounts for content scripts. Unlocked: the decrypted list. Locked: only the
// plaintext index (name, URL patterns, autofill — no secrets), or, for a v1
// user not migrated yet, the same fields from the old plaintext list.
async function accountsForContent() {
  const { activeIndex = 0 } = await chrome.storage.local.get('activeIndex');
  if ((await VaultLock.state()) === 'unlocked') {
    // No passwords, notes or custom fields: content scripts only fill 2FA
    // codes from this list, so they don't get them.
    const accounts = (await VaultAccounts.load(await VaultKeys.getKey())).map(({ password, notes, customFields, links, _history, ...acc }) => acc);
    // Logins shared with me (collections, shares) that carry a 2FA code fill
    // it too — after mine, so activeIndex still points at my own list.
    for (const item of await sharedLogins()) {
      if (!item.totp?.secret) continue;
      accounts.push({
        _id: item.id, name: item.title || '', email: Vault.getValue(item, 'username'), secret: item.totp.secret,
        urls: (item.urls || []).join('\n'), autofill: item.autofill !== false, autoLogin: item.autoLogin !== false, shared: true,
      });
    }
    return { locked: false, activeIndex, accounts };
  }
  let index = await VaultAccounts.readIndex();
  if (!(await VaultMigration.isMigrated())) {
    const { accounts = [] } = await chrome.storage.local.get('accounts');
    index = accounts.map(a => ({ name: a.name, urls: a.urls, autofill: a.autofill !== false }));
  }
  return { locked: true, activeIndex, accounts: index };
}

// Sign-in forms inside a same-site iframe (frameForms.js): App Store
// Connect's Apple ID widget is idmsa.apple.com in appstoreconnect.apple.com.
// Such a frame gets forms.js (and its helpers) only after the checks below;
// what it fills is then covered by both rules: the login must cover the
// frame's host *and* its page's (a sign-in form framed by another site is
// never served).
// By the Public Suffix List (publicSuffix.js) with EmailCodes' shared hosts
// as a floor: an IP address is its own site, and so is each tenant of a
// shared host (x.github.io, a.uk.com, x.wordpress.com).
const sameSite = (a, b) => !!a && !!b && EmailCodes.registrableDomain(a) === EmailCodes.registrableDomain(b);
// This machine only: plain http is never trusted for a frame elsewhere
// (isLocalHost also lets a LAN address open over http, for launches).
const isLoopback = h => h === 'localhost' || h.endsWith('.localhost') || /^127(\.\d{1,3}){3}$/.test(h) || h === '[::1]';
// An https address (plain http on this machine), or null.
function webUrl(raw) {
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' || (u.protocol === 'http:' && isLoopback(u.hostname)) ? u : null;
  } catch { return null; }
}

// The document has its address's origin. A sandboxed one (CSP `sandbox`, a
// sandboxed iframe: user-uploaded HTML served from the site's host) doesn't,
// and isn't the site: nothing is listed, filled or saved for it.
function ownOrigin(sender) {
  try { return sender.origin === new URL(sender.url).origin; } catch { return false; }
}

// Where a sign-in form's content script runs, from the browser's sender:
// the top frame → { host, hosts: [host] }; a sub-frame of the same site as
// its tab's page (both https) → { host: the frame's, top: the page's, hosts:
// both, frame: true }. Null otherwise. A login is offered, filled or
// launched there only when it covers every host in `hosts` (coversAll).
function formSender(sender) {
  if (!sender?.tab || sender.frameId == null || !sender.url || !ownOrigin(sender)) return null;
  if (sender.frameId === 0) {
    const host = senderHost(sender);
    return host ? { host, hosts: [host] } : null;
  }
  const frame = webUrl(sender.url);
  const top = webUrl(sender.tab.url);
  if (!frame || !top || !sameSite(frame.hostname, top.hostname)) return null;
  return { host: frame.hostname, top: top.hostname, hosts: [frame.hostname, top.hostname], frame: true };
}
const coversAll = (urls, ctx) => ctx.hosts.every(h => Vault.loginCoversHost(urls, h));

// A sub-frame asking for forms.js (frameForms.js): only a same-site frame of
// a same-site page — every ancestor too (`ancestors`, location.ancestorOrigins
// read in the extension's isolated world) — and once per document.
const FRAME_FORMS_FILES = ['totp.js', 'emailCodes.js', 'shadowDom.js', 'siteMatch.js', 'content.js', 'pageFrame.js', 'generator.js', 'forms.js'];
async function injectFrameForms(sender, ancestors) {
  const ctx = formSender(sender);
  if (!ctx?.frame || !Array.isArray(ancestors) || !ancestors.length || ancestors.length > 8) return false;
  if (!ancestors.every(o => { const u = webUrl(o); return u && sameSite(u.hostname, ctx.host); })) return false;
  const target = { tabId: sender.tab.id, frameIds: [sender.frameId] };
  await chrome.scripting.executeScript({ target, func: () => { globalThis.__otpilotFrameForms = true; } });
  await chrome.scripting.executeScript({ target, files: FRAME_FORMS_FILES });
  return true;
}

// A same-site frame's sign-in is over: the page (top frame) shows its save
// offer, only when one from a frame of this page is pending.
async function offerInTop(sender) {
  const ctx = formSender(sender);
  if (!ctx?.frame) return;
  await _capturesInFlight.get(sender.tab.id); // the capture may still be on its way
  const key = pendingLoginKey(sender.tab.id);
  const pending = (await chrome.storage.session.get(key))[key];
  // Only from the frame the sign-in was typed in (another frame of the site
  // loading says nothing about it).
  if (!pending?.top || pending.frameId !== sender.frameId || !relatedHost(pending.top, ctx.top)) return;
  await chrome.tabs.sendMessage(sender.tab.id, { action: 'otpilotOfferSave' }, { frameId: 0 }).catch(() => {});
}

// Whether the frame a sign-in was typed in still shows a password field (a
// rejected password): no offer then. A frame that's gone isn't asking.
async function frameStillAsking(tabId, frameId) {
  try {
    const [r] = await chrome.scripting.executeScript({
      target: { tabId, frameIds: [frameId] },
      // forms.js's own rule there (a read-only "••••" display isn't asking, a
      // filled keypad PIN is); without forms.js, any password on screen.
      func: () => (typeof globalThis.__otpilotPasswordAsking === 'function'
        ? globalThis.__otpilotPasswordAsking()
        : [...document.querySelectorAll('input[type="password"]')].some(el => {
          const box = el.getBoundingClientRect();
          const st = getComputedStyle(el);
          return !el.disabled && box.width > 1 && box.height > 1 && st.visibility !== 'hidden' && st.display !== 'none';
        })),
    });
    return r?.result === true;
  } catch { return false; }
}

// The host of the page a top-frame content script runs on, or null.
function senderHost(sender) {
  if (!sender?.tab || sender.frameId !== 0 || !sender.url || !ownOrigin(sender)) return null;
  try {
    const url = new URL(sender.url);
    return /^https?:$/.test(url.protocol) ? url.hostname : null;
  } catch { return null; }
}

// Saved logins without a 2FA code for the sender page's site — a URL of
// theirs on this host, a parent or a subdomain (digitalocean.com ⇄
// cloud.digitalocean.com) — that a 2FA code set up on this page can be added
// to instead of a new account. The one whose username is the code's label
// first. Unlocked only; [{ id, name, username }] (nothing secret).
async function attachCandidates(sender, email = '') {
  const host = senderHost(sender);
  if (!host || (await VaultLock.state()) !== 'unlocked') return [];
  const page = host.replace(/^www\./, '');
  const hostOf = u => String(u).trim().toLowerCase()
    .replace(/^[a-z]+:\/\//, '').replace(/^\*\./, '').replace(/^www\./, '').split(/[/:?#]/)[0];
  const { items } = await VaultStore.readAll(await VaultKeys.getKey());
  const label = String(email || '').trim().toLowerCase();
  return items
    .filter(i => i.type === 'login' && !i.totp?.secret
      && (i.urls || []).some(u => { const h = hostOf(u); return h && relatedHost(h, page); }))
    .map(i => ({ id: i.id, name: i.title || '', username: Vault.getValue(i, 'username') }))
    .sort((a, b) => (b.username.toLowerCase() === label) - (a.username.toLowerCase() === label));
}

// "Add to OTPilot" from a 2FA setup page (OTPilot's frame, uiBroker.js):
// `sender` is the page's; `msg` { account: { name, secret, email }, attachTo? }.
async function addPageAccount(sender, msg) {
  if ((await VaultLock.state()) !== 'unlocked') return { ok: false };
  const vk = await VaultKeys.getKey();
  // The code goes to an existing login of this site: only one of the
  // candidates for this sender, re-checked now (still without a code).
  if (typeof msg.attachTo === 'string') {
    if (!(await attachCandidates(sender)).some(c => c.id === msg.attachTo)) return { ok: false };
    const accounts = await VaultAccounts.load(vk);
    const index = accounts.findIndex(a => a._id === msg.attachTo);
    const current = accounts[index];
    const secret = String(msg.account?.secret || '');
    // Another tab may have added a code meanwhile: never replace one (the
    // write itself also re-checks the login is still as loaded).
    if (!current || !secret || current.secret) return { ok: false };
    // The page's host joins the URLs only when the login covers it
    // already (the OTP matcher doesn't treat a saved www. host as its
    // subdomains'). Another host is added from the popup (Fill Page asks).
    const host = senderHost(sender);
    const urls = String(current.urls || '').split('\n').map(u => u.trim()).filter(Boolean);
    const covered = !!host && Vault.loginCoversHost(urls, host);
    const patch = {
      secret,
      ...(!current.email && msg.account.email ? { email: String(msg.account.email) } : {}),
      ...(covered && !urls.some(u => u.toLowerCase() === host) ? { urls: [...urls, host].join('\n') } : {}),
    };
    if (!(await VaultAccounts.update(current._id, current, patch, vk))) return { ok: false };
    await chrome.storage.local.set({ activeIndex: index });
    vaultChangedByPage();
    return { ok: true, index, attached: true, name: current.name, ...(covered ? {} : { siteNotSaved: true }) };
  }
  // A new login: its website is the sender's, whatever the message says.
  if (!ownOrigin(sender)) return { ok: false };
  const host = senderHost(sender) || '';
  const { name, email, secret } = msg.account || {};
  const info = {};
  const index = await VaultAccounts.add({
    name: String(name || ''), email: String(email || ''), secret: String(secret || ''),
    urls: host, domain: host, autofill: true,
  }, vk, info);
  await chrome.storage.local.set({ activeIndex: index });
  if (info.duplicate) return { ok: true, index, duplicate: true };
  vaultChangedByPage();
  return { ok: true, index };
}

// Logins that can fill the sender page's sign-in form: unlocked, those with a
// password whose URLs cover the host ({ id, name, username }); locked, the
// same from the plaintext index ({ id, name }), to offer an unlock.
// Logins of the team collections unlocked this session (vaultCollections.js:
// keys in chrome.storage.session `collectionKeys`, cleared on lock; records
// under cr:<cid>:<id>). Only read here, for filling.
// Shared logins open with this session's keys (collectionKeys / shareKeys),
// which the popup loads when it opens. A page can ask before it has (after a
// browser restart, an unlock from the page): the background then loads them
// itself — team plans, vault unlocked, at most once a minute — and pulls
// the collections' and shares' records with them.
let _sharedKeysLoad = null, _sharedKeysAt = 0;
const SHARED_KEYS_READY = 'sharedKeysReady'; // session: both loaded this session
// The keys going away (the vault locked, sign-out): loaded again next time.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'session') return;
  const gone = k => changes[k] && changes[k].newValue === undefined;
  if (gone('collectionKeys') || gone('shareKeys')) chrome.storage.session.remove(SHARED_KEYS_READY);
});
function loadSharedKeys() {
  if (_sharedKeysLoad) return _sharedKeysLoad;
  if (Date.now() - _sharedKeysAt < 60_000) return Promise.resolve();
  _sharedKeysAt = Date.now();
  _sharedKeysLoad = (async () => {
    const { userPlan } = await chrome.storage.local.get('userPlan');
    if (!['team_lite', 'team_pro'].includes(userPlan) || (await VaultLock.state()) !== 'unlocked') return;
    const account = await CloudSync.currentAccount();
    let ok = true;
    try {
      const list = await VaultCollections.list();
      if (list.offline) ok = false;
      for (const c of list) if (c.key) await VaultCollections.pull(c).catch(() => {});
    } catch { ok = false; /* offline: what's stored */ }
    const shares = await VaultShares.refresh().catch(() => null);
    if (!shares || shares.offline) ok = false;
    // Both loaded from the server, for this unlocked session: not again until
    // the keys go (or another account signs in). A part that failed — or only
    // came from the offline cache, which opens no key — is retried after the
    // minute.
    if (ok && account && (await VaultLock.state()) === 'unlocked') {
      await navigator.locks.request('otpilot-vault', async () => {
        await CloudSync.assertAccount(account);
        await chrome.storage.session.set({ [SHARED_KEYS_READY]: account.user });
      });
    }
  })().catch(() => {}).finally(() => { _sharedKeysLoad = null; });
  return _sharedKeysLoad;
}
// The signed-in account's keys of this session, loaded first unless they were
// (≤ 5 s).
async function sharedKeys() {
  const { [SHARED_KEYS_READY]: ready } = await chrome.storage.session.get(SHARED_KEYS_READY);
  if (ready !== (await CloudSync.currentAccount())?.user) {
    await Promise.race([loadSharedKeys(), new Promise(res => setTimeout(res, 5000))]);
  }
  const { collectionKeys, shareKeys } = await CloudSync.sharedKeyMaps();
  return { keys: collectionKeys, shareKeys };
}

async function sharedLogins() {
  // Only for a signed-in account (what's shared is the account's, not the device's).
  if (!(await SupabaseAuth.getSession().catch(() => null))) return [];
  const { keys, shareKeys } = await sharedKeys();
  if (!Object.keys(keys).length && !Object.keys(shareKeys).length) return [];
  const out = [];
  for (const [k, rec] of Object.entries(await chrome.storage.local.get(null))) {
    // A collection's item (cr:<cid>:<id>) or a copy shared with me (sr:<id>).
    const m = /^cr:([0-9a-f-]{36}):/.exec(k);
    const key = m ? keys[m[1]] : (k.startsWith('sr:') ? shareKeys[k.slice(3)] : null);
    if (!key) continue;
    try {
      const item = await VaultCrypto.decryptItem(rec, key);
      if (item.type === 'login') out.push(item);
    } catch { /* unreadable: skipped */ }
  }
  return out;
}

// One shared login by id: only that record is decrypted (a direct lookup in
// each unlocked collection), not every record.
async function sharedLogin(id) {
  if (!(await SupabaseAuth.getSession().catch(() => null))) return null;
  const { keys, shareKeys } = await sharedKeys();
  // A copy shared with me: its record is stored under the share's id.
  if (shareKeys[id]) {
    const rec = (await chrome.storage.local.get(`sr:${id}`))[`sr:${id}`];
    if (rec) {
      try {
        const item = await VaultCrypto.decryptItem(rec, shareKeys[id]);
        return item.type === 'login' ? item : null;
      } catch { return null; }
    }
  }
  for (const [cid, key] of Object.entries(keys)) {
    const k = `cr:${cid}:${id}`;
    const rec = (await chrome.storage.local.get(k))[k];
    if (!rec) continue;
    try {
      const item = await VaultCrypto.decryptItem(rec, key);
      return item.type === 'login' ? item : null;
    } catch { return null; }
  }
  return null;
}

// The logins an unlocked vault offers this page: with a password, or a
// username alone (a 2FA-only login: its username is filled, the code then by
// the OTP auto-fill).
async function coveringLogins(ctx) {
  const { items } = await VaultStore.readAll(await VaultKeys.getKey());
  return [...items, ...(await sharedLogins())]
    .filter(i => i.type === 'login' && (Vault.getValue(i, 'password') || Vault.getValue(i, 'username').trim())
      && coversAll(i.urls, ctx));
}

// Which of the page's empty extra controls (`fields`, descriptors) a login
// of the site fills, for their badge: positions only, never a value, and
// nothing while locked.
async function extraControls(sender, fields) {
  const ctx = formSender(sender);
  if (!ctx || (await VaultLock.state()) !== 'unlocked') return { indices: [] };
  const logins = await coveringLogins(ctx);
  return { indices: [...new Set(logins.flatMap(i => matchExtras(i, fields).map(x => x.index)))] };
}

async function loginsForPage(sender) {
  const ctx = formSender(sender);
  const host = ctx?.host;
  const state = await VaultLock.state();
  // (No host: not a page OTPilot serves — a sandboxed document: nothing is
  // offered there, not even the field badges.)
  if (!host || state === 'setup') return { state: ctx || sender.url?.startsWith('chrome-extension:') ? state : 'setup', logins: [] };
  if (state === 'unlocked') {
    const logins = (await coveringLogins(ctx))
      .sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
      .map(i => ({
        id: i.id, name: i.title || host, username: Vault.getValue(i, 'username'),
        hasPassword: !!Vault.getValue(i, 'password'),
        autofill: i.autofill !== false, autoLogin: i.autoLogin !== false,
      }));
    return { state, logins };
  }
  const logins = (await VaultAccounts.readIndex())
    .filter(e => e.hasPassword && coversAll(e.urls, ctx))
    .map(e => ({ id: e.id, name: e.name || host, autofill: e.autofill !== false, autoLogin: e.autoLogin !== false }));
  return { state, logins };
}

// `usernameOnly`: the first page of a two-step sign-in, which asks for the
// username alone — the password stays here until its own page asks.
// `fields`: the page's empty extra controls (see matchExtras); the reply's
// `extras` are the values of the login's extra fields that match them.
// `expected`: the username the user picked it by (OTPilot's frame).
async function fillLogin(sender, id, usernameOnly = false, fields = undefined, expected = undefined) {
  const ctx = formSender(sender);
  if (!ctx || typeof id !== 'string' || (await VaultLock.state()) !== 'unlocked') return { ok: false };
  const item = (await VaultStore.get(id, await VaultKeys.getKey()).catch(() => null))
    || (await sharedLogin(id));
  const password = item && Vault.getValue(item, 'password');
  const username = item && Vault.getValue(item, 'username');
  // A login without a password fills its username alone.
  if (!item || item.type !== 'login' || !(password || username.trim()) || !coversAll(item.urls, ctx)) return { ok: false };
  if (expected !== undefined && username !== expected) return { ok: false };
  // Over plain http (a public site) only a username goes: never a password
  // or an extra field.
  const secure = securePage(sender);
  if (!secure && password && !usernameOnly) return { ok: false, insecure: true };
  await VaultLock.touch();
  const extras = secure ? matchExtras(item, fields) : [];
  const withExtras = extras.length ? { extras } : {};
  if (usernameOnly || !password) return { ok: true, username, ...(password ? {} : { noPassword: true }), ...withExtras };
  return { ok: true, username, password, ...withExtras };
}

// ── Extra sign-in fields ──────────────────────────────────────────────────────────
// Some sign-ins ask for more than a username and a password: a document
// type, a customer number. A sign-in capture carries them (forms.js:
// `extras`, { label, value, kind, fill } — `fill` the control, see
// VaultAccounts.fillDesc) and they're saved as the login's custom fields,
// with their `fill`. Filling, the page describes its empty controls
// (`fields`, descriptors only) and gets the values of the login's fields
// that match one, by index — the matching stays here.
const EXTRAS_MAX = 8;
const FILL_FIELDS_MAX = 20;
const EXTRA_VALUE_MAX = 256;
// Custom field kinds a page control can take (never a file, a note, a date).
const EXTRA_FILL_KINDS = ['text', 'hidden', 'password', 'email', 'phone'];
const normLabel = s => String(s || '').trim().replace(/\s+/g, ' ').replace(/[\s:*]+$/, '').toLowerCase();

// An id a framework made up, new on every load (kept equal to forms.js
// generatedId): it never identifies a control. A login saved before forms.js
// knew one (BBVA's "_iimft4p9kg") still carries it: matched by its label.
// "_" + a digit followed by a letter: _username1 / _password2 stay ids.
const generatedId = id => /^:|:$|^(mui|react|radix|headlessui|ember|input|field|id)[-_:]?\d+$|[0-9a-f]{8,}|\d{4,}/i.test(id)
  || (/^[a-z0-9]{8,}$/i.test(id) && /\d.*\d/.test(id) && /[a-z]/i.test(id))
  || (/^_[a-z0-9]{8,}$/i.test(id) && /\d[a-z]/i.test(id));
// What identifies a descriptor's control: name, else a stable id, else
// autocomplete (undefined: none of them, the label decides).
const controlKeyOf = d => ['name', 'id', 'ac'].find(k => d[k] && !(k === 'id' && generatedId(d.id)));
// A slotted control no longer sends the id its component made up. A field
// saved under that id (stable-looking or not) is the same control when the
// labels match and neither side has a name.
const idOnlyByLabel = (a, b) => !a.name && !b.name && !!normLabel(a.label) && normLabel(a.label) === normLabel(b.label)
  && ((controlKeyOf(a) === 'id' && !b.id) || (controlKeyOf(b) === 'id' && !a.id));

// The same page control: by name, else id, else autocomplete, else (a
// descriptor with none of them, or an id the page no longer sends) label.
function sameControl(a, b) {
  if (a.tag !== b.tag) return false;
  if (idOnlyByLabel(a, b)) return true;
  const ka = controlKeyOf(a), kb = controlKeyOf(b);
  if (ka || kb) return ka === kb && a[ka] === b[kb];
  return !!normLabel(a.label) && normLabel(a.label) === normLabel(b.label);
}
// Payment data is never an extra sign-in field (a login form inside a
// checkout): forms.js skips it, and so does this, whatever a page sends.
const PAYMENT_WORD = /card|cvv|cvc|csc|iban|expir/i;
const isPaymentExtra = (label, fill) => /(^|\s)cc-/.test(fill.ac || '')
  || PAYMENT_WORD.test(`${fill.name || ''} ${fill.id || ''} ${fill.label || ''} ${label}`);
const controlKey = d => {
  const k = controlKeyOf(d);
  return `${d.tag}\u0000${k ? `${k}:${d[k]}` : `l:${normLabel(d.label)}`}`;
};

// A page's extras, checked: an invalid list (not a list, more than 20, or
// more than 8 the user changed) is none; an invalid entry is dropped; one
// per control. The kind follows the control: a typed value is hidden, a
// picked option (its text) is text. `atDefault`: a select left on its
// default option — on its own never a new field, only a saved one's value
// (it goes back to the default, applyExtras).
const changedExtras = list => list.filter(e => !e?.atDefault);
// A list's choice that says how the page is shown, not who signs in: a
// language / locale, a country (a document's is the sign-in's). Left on its
// default it's never saved as a new field.
const LANGUAGE_CHOICE = /language|idioma|lingua|locale|sprache|langue|(?:^|[^a-z])lang(?:[^a-z]|$)/i;
const LANGUAGE_CAMEL = /[a-z]Lang(?![a-z])/;
const COUNTRY_CHOICE = /country|(?:^|[^a-z])(?:pa[ií]s|pays)(?:[^a-z]|$)|[a-z]Pais(?![a-z])/i;
const DOCUMENT_WORD = /doc|passport|pasaporte|dni|issu|emisor|emisi|expedi/i;
function isPageChoice({ label, fill }) {
  const hints = `${label} ${fill.name || ''} ${fill.id || ''} ${fill.label || ''} ${fill.ac || ''}`;
  return LANGUAGE_CHOICE.test(hints) || LANGUAGE_CAMEL.test(hints)
    || (COUNTRY_CHOICE.test(hints) && !DOCUMENT_WORD.test(hints));
}
// What a new login keeps: the defaults too, along with a field the user
// changed; defaults alone are nothing.
const newLoginExtras = list => (changedExtras(list).length ? list.filter(e => !e.atDefault || !isPageChoice(e)) : []);
function cleanExtras(list, ...exclude) {
  if (!Array.isArray(list) || list.length > FILL_FIELDS_MAX || changedExtras(list).length > EXTRAS_MAX) return [];
  const out = [], seen = new Set();
  for (const e of list) {
    if (!e || typeof e !== 'object') continue;
    const fill = VaultAccounts.fillDesc(e.fill);
    const label = typeof e.label === 'string' ? e.label.trim() : '';
    const value = typeof e.value === 'string' ? e.value.trim() : '';
    if (!fill || !label || label.length > 60 || !value || value.length > EXTRA_VALUE_MAX || /[\r\n]/.test(value)) continue;
    if (exclude.includes(value) || isPaymentExtra(label, fill)) continue;
    const key = controlKey(fill);
    if (seen.has(key)) continue;
    seen.add(key);
    const atDefault = e.atDefault === true && fill.tag === 'select';
    out.push({ label, value, kind: fill.tag === 'select' ? 'text' : 'hidden', fill, ...(atDefault ? { atDefault } : {}) });
  }
  return out;
}

// `older` (a username step's) with `newer` (the password page's) over it,
// field by field. At most 8 changed ones (and 20 in all) are kept.
function mergeExtras(older = [], newer = []) {
  const byKey = new Map(older.map(e => [controlKey(e.fill), e]));
  for (const e of newer) byKey.set(controlKey(e.fill), e);
  const keys = [...new Set([...newer.map(e => controlKey(e.fill)), ...older.map(e => controlKey(e.fill))])];
  let changed = 0;
  return keys.map(k => byKey.get(k))
    .filter(e => e.atDefault || ++changed <= EXTRAS_MAX)
    .slice(0, FILL_FIELDS_MAX);
}

// What saving `extras` onto a login does: its custom fields after (for
// VaultAccounts' customFields) and the labels changed.
// - a field saved from that control (its `fill`, sameControl) keeps its id
//   and kind and takes the new value;
// - a field without `fill` (added by hand, or saved by a version that
//   dropped it) is never overwritten: one with the same label and the same
//   value gets the `fill` (it fills from then on — a change, so the offer
//   asks); otherwise the extra is a new field beside it;
// - the ones the page didn't send stay;
// - a select on its default option (`atDefault`) updates the field saved
//   from that control (the user switched back to the default). Without one
//   it's treated like any extra only when this capture also adds a field or
//   gives one its `fill` (BBVA's "DNI" along with the number); on its own it
//   never adds or touches anything.
// `changed` holds the page's own labels, in every case: the offer (page DOM)
// must read the same whether a value the page sent equals a hand-added
// field's or not, so a page can't guess a stored value from it.
function applyExtras(item, extras = []) {
  const stored = (item.fields || []).filter(f => f.custom);
  const fields = VaultAccounts.customFieldsOf(item);
  const used = new Set(), changed = [];
  const adds = extras.some(e => !e.atDefault && !stored.some(f => {
    const d = VaultAccounts.fillDesc(f.fill);
    return d && sameControl(d, e.fill);
  }));
  for (const e of extras) {
    const free = stored.filter(f => !used.has(f.id));
    const saved = free.find(f => { const d = VaultAccounts.fillDesc(f.fill); return d && sameControl(d, e.fill); });
    if (e.atDefault && !saved && (!adds || isPageChoice(e))) continue;
    const same = !saved && free.find(f => !VaultAccounts.fillDesc(f.fill) && EXTRA_FILL_KINDS.includes(f.kind || 'text')
      && normLabel(f.label) && normLabel(f.label) === normLabel(e.label) && f.value === e.value);
    if (saved) {
      used.add(saved.id);
      const f = fields.find(x => x.id === saved.id);
      if (f.value !== e.value) { f.value = e.value; changed.push(e.label); }
      f.fill = e.fill;
    } else if (same) {
      used.add(same.id);
      fields.find(x => x.id === same.id).fill = e.fill;
      changed.push(e.label);
    } else {
      fields.push({ label: e.label, value: e.value, kind: e.kind, fill: e.fill });
      changed.push(e.label);
    }
  }
  return { customFields: fields, changed };
}

// ── Security questions ──────────────────────────────────────────────────────────────────────
// A form that sets a password may set security questions too (forms.js
// `questions`: [{ question, answer }]). They're saved with the login as
// custom fields with `format: 'question'` (Vault.isSecurityQuestion): the
// question as the label, the answer hidden, in their own section. Never
// released to a page from here.
const QUESTIONS_MAX = 5;
const QUESTION_SECTION = 'Security questions';
// The same question however it's written: case, spacing, punctuation.
const normQuestion = s => String(s || '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

// A page's questions, checked: not a list or more than 5 is none; an entry
// without a question or an answer, too long, multi-line, or answering with
// the password or the username, is dropped; one per question.
function cleanQuestions(list, ...exclude) {
  if (!Array.isArray(list) || list.length > QUESTIONS_MAX) return [];
  const out = [], seen = new Set();
  for (const q of list) {
    if (!q || typeof q !== 'object') continue;
    const question = typeof q.question === 'string' ? q.question.replace(/\s+/g, ' ').trim() : '';
    const answer = typeof q.answer === 'string' ? q.answer.trim() : '';
    if (!question || question.length > 200 || !normQuestion(question)) continue;
    if (!answer || answer.length > EXTRA_VALUE_MAX || /[\r\n]/.test(answer) || exclude.includes(answer)) continue;
    const key = normQuestion(question);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ question, answer });
  }
  return out;
}

// Saving `questions` onto custom fields `fields` (VaultAccounts' list, as
// applyExtras returns it): the saved question (same question, see
// normQuestion) takes the new answer, a new one is added in the security
// questions section; the others stay. → { customFields, changed (the
// questions whose answer is new or changed) }.
function applyQuestions(fields, questions = []) {
  const out = fields.map(f => ({ ...f }));
  const changed = [], updated = []; // updated: those of `changed` that replace an answer
  for (const { question, answer } of questions) {
    const saved = out.find(f => f.format === 'question' && normQuestion(f.label) === normQuestion(question));
    if (saved) {
      if (saved.value !== answer) { saved.value = answer; changed.push(question); updated.push(question); }
      continue;
    }
    out.push({ label: question, value: answer, kind: 'hidden', format: 'question', section: QUESTION_SECTION });
    changed.push(question);
  }
  return { customFields: out, changed, updated };
}

// ── Answering a saved question on a page ──
// The page sends what it says the question is (forms.js challengeTexts,
// closest first) — never asks for a question by name. A saved question
// matches a text when they read the same (normQuestion), or one holds the
// other word for word with at least 3 words ("Mother's maiden name" in
// "What is your mother's maiden name?"); the longest wins. The first text
// that matches decides; two saved questions matching it as well with
// different answers is no match (never a guess: a wrong answer can lock the
// account).
const QUESTION_TEXTS_MAX = 6;
const qWords = s => normQuestion(s).split(' ').filter(Boolean);
function questionScore(saved, text) {
  const a = qWords(saved), b = qWords(text);
  if (!a.length || !b.length) return 0;
  if (a.join(' ') === b.join(' ')) return 1000;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  if (short.length < 3) return 0;
  for (let i = 0; i + short.length <= long.length; i++) {
    if (short.every((w, j) => long[i + j] === w)) return short.length;
  }
  return 0;
}
const cleanTexts = list => (Array.isArray(list) ? list : []).slice(0, QUESTION_TEXTS_MAX)
  .filter(t => typeof t === 'string' && t.trim() && t.length <= 200);
function answerFor(item, texts) {
  const saved = (item.fields || []).filter(f => Vault.isSecurityQuestion(f) && String(f.value ?? '') !== '');
  for (const text of texts) {
    let best = null, score = 0, tie = false;
    for (const f of saved) {
      const s = questionScore(f.label, text);
      if (s > score) { best = f; score = s; tie = false; } else if (s && s === score && best.value !== f.value) tie = true;
    }
    if (score) return tie ? null : best;
  }
  return null;
}

// Which saved question an answer is: its field and what it asked then (edited
// since, it's another one).
const answerKey = f => JSON.stringify([f.id || '', normQuestion(f.label)]);

// The logins of the page's site holding an answer to its question (names
// and usernames only); locked: the site's logins from the index (it can't
// tell which hold one).
async function questionLogins(sender, rawTexts) {
  const ctx = formSender(sender);
  const state = await VaultLock.state();
  if (!ctx || state === 'setup') return { state, logins: [] };
  const texts = cleanTexts(rawTexts);
  if (state === 'unlocked') {
    const { items } = await VaultStore.readAll(await VaultKeys.getKey());
    const logins = [...items, ...(await sharedLogins())]
      .filter(i => i.type === 'login' && coversAll(i.urls, ctx) && answerFor(i, texts))
      .sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
      .map(i => ({ id: i.id, name: i.title || ctx.host, username: Vault.getValue(i, 'username'), question: answerFor(i, texts).label, field: answerKey(answerFor(i, texts)) }));
    return { state, logins };
  }
  const logins = (await VaultAccounts.readIndex()).filter(e => coversAll(e.urls, ctx))
    .map(e => ({ id: e.id, name: e.name || ctx.host }));
  return { state, logins };
}

// One answer, for the login the user clicked: re-checked here (unlocked,
// the login covers the page as for its password, its question matches).
// `field`: the saved question the click was about (answerKey): the one the
// page asks now must be that one, or nothing is released (`changed`).
async function fillAnswer(sender, id, rawTexts, authorized) {
  const ctx = formSender(sender);
  if (!ctx || typeof id !== 'string' || (await VaultLock.state()) !== 'unlocked') return { ok: false };
  const item = (await VaultStore.get(id, await VaultKeys.getKey()).catch(() => null)) || (await sharedLogin(id));
  if (!item || item.type !== 'login' || !coversAll(item.urls, ctx)) return { ok: false };
  const field = answerFor(item, cleanTexts(rawTexts));
  if (!field || answerKey(field) !== authorized) return { ok: false, changed: true };
  if (!securePage(sender)) return { ok: false, insecure: true };
  await VaultLock.touch();
  return { ok: true, value: String(field.value) };
}

// A pending sign-in's extras and questions over `item`'s custom fields.
function applyCaptured(item, { extras = [], questions = [] } = {}) {
  const x = applyExtras(item, extras);
  const q = applyQuestions(x.customFields, questions);
  return { customFields: q.customFields, extras: x.changed, questions: q.changed };
}

// The login's extra fields that fill the page's controls `rawFields` (its
// descriptors, by index; invalid ones never match). Only a field saved from
// a sign-in's control (a valid `fill`) is ever released: one without (added
// by hand: a PIN, a recovery code) never goes to a page, whatever its label.
// Matched by the saved control's name, else id, else autocomplete — the
// first of them it has decides —, and by its saved label only when it has
// none of them. Same tag; one field per control; an ambiguous match is
// skipped. A saved control with none of them and no label (only a made-up
// id) identifies nothing: it never matches. → [{ index, value }]
function matchExtras(item, rawFields) {
  if (!Array.isArray(rawFields) || !rawFields.length || rawFields.length > FILL_FIELDS_MAX) return [];
  const descs = rawFields.map(d => VaultAccounts.fillDesc(d));
  const claims = new Map(); // index -> fields claiming it
  for (const f of item.fields || []) {
    if (!f.custom || !EXTRA_FILL_KINDS.includes(f.kind || 'text')) continue;
    const fill = VaultAccounts.fillDesc(f.fill);
    if (!fill) continue;
    const value = typeof f.value === 'string' ? f.value : '';
    if (!value || value.length > EXTRA_VALUE_MAX || /[\r\n]/.test(value)) continue;
    const open = descs.map((d, i) => (d && d.tag === fill.tag ? i : -1)).filter(i => i >= 0);
    const key = controlKeyOf(fill);
    if (!key && !normLabel(fill.label)) continue;
    const m = key
      ? open.filter(i => descs[i][key] === fill[key] || (key === 'id' && idOnlyByLabel(fill, descs[i])))
      : open.filter(i => normLabel(descs[i].label) === normLabel(fill.label));
    if (m.length === 1) claims.set(m[0], [...(claims.get(m[0]) || []), value]);
  }
  return [...claims].filter(([, values]) => values.length === 1).map(([index, [value]]) => ({ index, value }));
}

// ── Launch: open a login's site and sign in ─────────────────────────────────
// The popup's "Open & sign in" opens the login's first website in a new tab
// and leaves a launch for that tab (session storage: never a page's to set).
// Pages in that tab ask for it (vaultLaunchFill): on a host the login covers
// (loginCoversHost, as for every fill) they get the username, then the
// password once — a launch is gone as soon as the password is released, so a
// rejected password never loops. The 2FA code is filled by the usual OTP
// auto-fill. The user's click in the popup is what starts it.
const LAUNCH_TTL = 2 * 60 * 1000;
const launchKey = tabId => `launch:${tabId}`;

// Plain http is only for the user's own machine / network.
// This machine (*.localhost too) or a private network address (a router,
// a NAS): never a public IP.
const isLocalHost = host => isLoopback(host)
  || /^10(\.\d{1,3}){3}$|^192\.168(\.\d{1,3}){2}$|^172\.(1[6-9]|2\d|3[01])(\.\d{1,3}){2}$|^169\.254(\.\d{1,3}){2}$/.test(host);

// The URL to open for a saved website pattern ("site.com/login",
// "*.site.com", "https://…"), or null. A public site is always opened over
// https (a saved http:// address too), so a launch never sends a password
// over plain http; a local host keeps a saved https:// and defaults to http.
function launchUrlOf(urls) {
  for (const raw of urls || []) {
    const saved = String(raw || '').trim();
    const scheme = /^(https?):\/\//i.exec(saved)?.[1]?.toLowerCase();
    const u = saved.replace(/^https?:\/\//i, '').replace(/^\*\./, '');
    if (!u || /^[a-z][a-z0-9+.-]*:/i.test(u.split(/[/?#]/)[0].replace(/:\d+$/, ''))) continue;
    const host = u.split(/[/?#]/)[0].replace(/:\d+$/, '').toLowerCase();
    const proto = !isLocalHost(host) ? 'https' : (scheme || 'http');
    try {
      const url = new URL(`${proto}://${u}`);
      if (url.hostname && !url.hostname.includes('*')) return url.href;
    } catch { /* not a URL: try the next one */ }
  }
  return null;
}

// Only the extension's own pages (the popup) start a launch: a content
// script's sender URL is the web page's.
const fromExtensionPage = sender => sender?.id === chrome.runtime.id
  && String(sender.url || '').startsWith(chrome.runtime.getURL(''));

async function launchLogin(sender, id) {
  if (!fromExtensionPage(sender) || typeof id !== 'string') return { ok: false };
  if ((await VaultLock.state()) !== 'unlocked') return { ok: false, error: 'locked' };
  const item = (await VaultStore.get(id, await VaultKeys.getKey()).catch(() => null)) || (await sharedLogin(id));
  if (!item || item.type !== 'login') return { ok: false };
  const url = launchUrlOf(item.urls);
  if (!url) return { ok: false, error: 'no-url' };
  // The launch is stored before the site starts loading (a blank tab
  // first), so the site's first page always finds it.
  const tab = await chrome.tabs.create({ url: 'about:blank', active: true });
  // Only to sign in when there's something to sign in with.
  if (Vault.getValue(item, 'username') || Vault.getValue(item, 'password')) {
    await chrome.storage.session.set({ [launchKey(tab.id)]: { id, at: Date.now() } });
  }
  await chrome.tabs.update(tab.id, { url });
  await VaultLock.touch();
  return { ok: true };
}

// What a page in a launched tab may fill: `step` 'username' (a page asking
// only for the username) or 'password' (the sign-in form: username +
// password, which ends the launch). `probe` just says whether one is on.
async function launchFill(sender, step, fields = undefined) {
  const ctx = formSender(sender);
  const host = ctx?.host;
  if (!host) return { ok: false };
  if (ctx.frame) return step === 'probe' ? frameLaunch(sender) : { ok: false };
  const key = launchKey(sender.tab.id);
  const launch = (await chrome.storage.session.get(key))[key];
  if (!launch) return { ok: false };
  if (Date.now() - launch.at > LAUNCH_TTL) { await chrome.storage.session.remove(key); return { ok: false }; }
  // Never into a plain-http page of a public site (a redirect can land there).
  if (!securePage(sender)) return { ok: false, insecure: true };
  const auto = launch.auto === true;
  if (auto && (await chrome.storage.local.get('autoSignInOnLoad')).autoSignInOnLoad !== true) return { ok: false };
  if (auto && !autoSecure(sender)) return { ok: false };
  if (step === 'probe') return { ok: true, auto };
  if (auto && step === 'username' && launch.usernameDelivered) return { ok: false };
  if ((await VaultLock.state()) !== 'unlocked') return { ok: false };
  const item = (await VaultStore.get(launch.id, await VaultKeys.getKey()).catch(() => null)) || (await sharedLogin(launch.id));
  if (!item || item.type !== 'login' || !coversAll(item.urls, ctx) || (auto && item.autofill === false)) return { ok: false };
  const username = Vault.getValue(item, 'username');
  const extras = matchExtras(item, fields);
  const withExtras = extras.length ? { extras } : {};
  // A sign-in started on page load (autoSignIn) is submitted only with the
  // login's "Sign in automatically" on; "Open & sign in" is the user asking.
  const submit = auto ? { submit: item.autoLogin !== false } : {};
  if (step === 'username') {
    if (!username) return { ok: false };
    // Rejecting a username can reload the same step. Remember delivery
    // across navigation without consuming the launch needed for the password.
    if (auto) await chrome.storage.session.set({ [key]: { ...launch, usernameDelivered: true } });
    return { ok: true, id: launch.id, auto, username, ...withExtras, ...submit };
  }
  const password = Vault.getValue(item, 'password');
  if (step !== 'password' || !password) return { ok: false };
  await chrome.storage.session.remove(key);
  if (!auto) await newCodeAttempt(sender); // "Open & sign in"
  await VaultLock.touch();
  return { ok: true, id: launch.id, auto, username, password, ...withExtras, ...submit };
}

// A sign-in frame doesn't continue a launch (nor use it up, nor extend it): it
// shows its offer, confirmed in OTPilot like any choice there — with
// `offer`, while "Open & sign in" waits for a login that covers it, also one
// with Auto-fill off.
async function frameLaunch(sender) {
  const launch = (await chrome.storage.session.get(launchKey(sender.tab.id)))[launchKey(sender.tab.id)];
  if (!launch || launch.auto === true || Date.now() - launch.at > LAUNCH_TTL || !securePage(sender)) return { ok: false };
  const { logins } = await loginsForPage(sender);
  return { ok: false, offer: logins.some(l => l.id === launch.id) };
}

// ── Sign in when a sign-in page loads (Settings → Auto-fill & sign-in) ──────
// Off by default: with it on, a page showing a sign-in form gets a launch
// for its tab (the same as "Open & sign in": username step, then the
// password released once and submitted) without a click — only when:
//   - it's the tab's top frame, over https (plain http on this machine
//     only, isLoopback), the vault unlocked;
//   - exactly one login with a password and Auto-fill on covers the page
//     (loginCoversHost, as for every fill) — several = the user picks;
//   - it hasn't been tried in this tab for this site in the last
//     AUTO_SIGN_IN_PAUSE: a rejected password, or the sign-in form shown
//     again after signing out, waits for the user's click instead of looping.
const AUTO_SIGN_IN_PAUSE = 10 * 60 * 1000;
// Without a click, plain http only on this machine (not the local network).
const autoSecure = sender => {
  const u = new URL(sender.url);
  return u.protocol === 'https:' || isLoopback(u.hostname);
};
const autoSignInKey = tabId => `autoSignIn:${tabId}`;
// A cancellation sent during an automatic request runs after that request,
// before a later step can claim it. It never removes an explicit launch.
const withTabLaunch = (sender, fn) => Number.isInteger(sender.tab?.id)
  ? navigator.locks.request(launchKey(sender.tab.id), fn) : Promise.resolve({ ok: false });
async function cancelAutoSignIn(sender) {
  const ctx = formSender(sender);
  if (!ctx || ctx.frame || sender.frameId !== 0) return { ok: false };
  const key = launchKey(sender.tab.id);
  const launch = (await chrome.storage.session.get(key))[key];
  if (launch?.auto) await chrome.storage.session.remove(key);
  return { ok: true };
}
async function autoSignIn(sender) {
  const ctx = formSender(sender);
  if (!ctx || ctx.frame || sender.frameId !== 0) return { ok: false };
  if ((await chrome.storage.local.get('autoSignInOnLoad')).autoSignInOnLoad !== true) return { ok: false };
  if (!autoSecure(sender)) return { ok: false };
  const tabId = sender.tab.id;
  // A launch already on for this tab (the popup's "Open & sign in"): the page continues it.
  const lk = launchKey(tabId);
  const launch = (await chrome.storage.session.get(lk))[lk];
  if (launch && Date.now() - launch.at <= LAUNCH_TTL) return { ok: true, auto: launch.auto === true };
  if ((await VaultLock.state()) !== 'unlocked') return { ok: false };
  // One pause per site in the tab ({ host: at }): signing in to another
  // site meanwhile doesn't lift this one's.
  const key = autoSignInKey(tabId);
  const now = Date.now();
  const tried = Object.fromEntries(Object.entries((await chrome.storage.session.get(key))[key] || {})
    .filter(([, at]) => typeof at === 'number' && now - at < AUTO_SIGN_IN_PAUSE));
  if (Object.keys(tried).some(h => relatedHost(h, ctx.host))) return { ok: false };
  const { logins } = await loginsForPage(sender);
  const usable = logins.filter(l => l.autofill !== false && l.hasPassword !== false);
  if (usable.length !== 1) return { ok: false };
  await chrome.storage.session.set({
    [key]: { ...tried, [ctx.host]: now },
    [lk]: { id: usable[0].id, at: now, auto: true },
  });
  return { ok: true, auto: true };
}

// ── Saving sign-ins ──────────────────────────────────────────────────────────
// A submitted sign-in form's credentials wait in chrome.storage.session
// (memory-only, unreadable by content scripts) for the next page in the same
// tab to offer saving them. The password never goes back to a page: the
// offer only names the host, the username and the login it would update.
const PENDING_LOGIN_TTL = 3 * 60 * 1000;
// Derive a human-friendly login name from the page's title or og:site_name.
// Pure function; no DOM or Chrome APIs.
//
// Priority: og:site_name > application-name > cleaned document.title > host.
// Cleaning removes generic sign-in phrases and separators, keeping the best
// non-generic part that names the site/brand.
// Falls back to the host-derived name when nothing useful remains or the
// cleaned result exceeds 40 characters.
//
// sanitizeTitle: strip C0/C1 control chars and problematic bidi marks from
// any user-visible string before storing or displaying it.
// U+200C (ZWNJ) and U+200D (ZWJ) are intentionally kept — they are used in
// Persian names and emoji ZWJ sequences. All other bidi direction marks are removed.
const CTRL_BIDI_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u200b\u200e\u200f\u061c\u202a-\u202e\u2066-\u2069\ufeff]/g;
function sanitizeTitle(s) {
  if (typeof s !== 'string') return '';
  // Replace whitespace controls (tab, CR, LF) with a space first so adjacent
  // words stay separated rather than being joined.
  return s.replace(/[\t\r\n]/g, ' ').replace(CTRL_BIDI_RE, '').replace(/\s+/g, ' ').trim();
}

const GENERIC_TITLE_RE = /\b(sign[\s\-]?in|log[\s\-]?in|login|log[\s\-]?out|logout|sign[\s\-]?up|register|create\s+account|activate?\s+account|activate?|forgot\s+password|reset\s+password|change\s+password|set\s+password|update\s+password|recover\s+password|password[\s\-]?reset|iniciar\s+sesi[oó]n|connexion|se\s+connecter|welcome|inicio\s+de\s+sesi[oó]n|acceso|acceder|ingresar|entrar|identif[ií]cate|identificaci[oó]n|acc[eè]s\b|connexion)\b/i;
// Parts that look like navigation / workflow steps rather than a brand name.
const STEP_PART_RE = /^(step\s*\d+|part\s*\d+|page\s*\d+|\d+\s*of\s*\d+|\d+)$/i;
// Separators with or without spaces — covers "Sign in | Acme", "Sign In|Acme",
// "Acceso: BBVA", "Accès à mes comptes | BNP Paribas", "Sign in - Google".
const TITLE_SEPARATORS = /\s*[|\u2013\u2014\u00b7:]\s*|\s+-\s+/;
// Extract a brand name from one title string; returns null when nothing good.
function _extractFromTitle(raw, host) {
  if (!raw || typeof raw !== 'string') return null;
  const title = sanitizeTitle(raw);
  if (!title) return null;
  const parts = title.split(TITLE_SEPARATORS).map(p => p.trim()).filter(Boolean);
  const candidates = parts.filter(p => !GENERIC_TITLE_RE.test(p) && !STEP_PART_RE.test(p) && p.length <= 40);
  if (!candidates.length) return null;
  // Compare only with the registrable label (acme in login.acme.co.uk),
  // not a subdomain or suffix. Prefer an exact match to a longer brand name.
  const brandKey = s => s.normalize('NFKD').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
  const brand = brandKey(PublicSuffix.registrableLabel(host));
  if (brand) {
    const match = candidates.find(p => brandKey(p) === brand)
      || (brand.length >= 3 && candidates.find(p => brandKey(p).includes(brand)));
    if (match) return match;
  }
  // Otherwise prefer the last candidate (brands tend to come last:
  // "Sign in | Acme" → "Acme"; "Sign In|Acme" → "Acme").
  return candidates[candidates.length - 1];
}

// suggestLoginName: try og:site_name, then application-name, then document.title
// in order, returning the first non-null extraction; fall back to host.
// pageTitle may be: a plain string (legacy) or the structured object
// { ogSite, appName, pageTitle } sent by the updated content script.
function suggestLoginName(pageTitle, host) {
  const fromHost = () => (host || '').replace(/^www\./, '') || '';
  if (!pageTitle) return fromHost();
  // Legacy path: a plain string (older capture or iframe-inherited value).
  if (typeof pageTitle === 'string') {
    return _extractFromTitle(pageTitle, host) || fromHost();
  }
  // Structured path: try each source in priority order.
  for (const src of [pageTitle.ogSite, pageTitle.appName, pageTitle.pageTitle]) {
    const r = _extractFromTitle(src, host);
    if (r) return r;
  }
  return fromHost();
}

// A related host can receive a save offer, but not another origin's title.
// Derive the exact origin (including scheme and port) from Chrome's sender.
function loginTitleOrigin(sender) {
  if (sender.frameId !== 0) return '';
  try {
    const url = new URL(sender.url);
    return /^https?:$/.test(url.protocol) ? url.origin : '';
  } catch { return ''; }
}

function captureLoginTitle(msg, titleOrigin) {
  if (!titleOrigin) return {};
  const clean = s => sanitizeTitle(typeof s === 'string' ? s.slice(0, 200) : '');
  const pageTitle = { ogSite: clean(msg.ogSite), appName: clean(msg.appName), pageTitle: clean(msg.pageTitle) };
  return Object.values(pageTitle).some(Boolean) ? { pageTitle, titleOrigin } : {};
}

function pendingLoginName(pending, sender) {
  const title = pending.frameId == null && pending.titleOrigin && pending.titleOrigin === loginTitleOrigin(sender)
    ? pending.pageTitle : undefined;
  return suggestLoginName(title, pending.top || pending.host);
}

const NEVER_SAVE = 'loginNeverSave';
const pendingLoginKey = tabId => `pendingLogin:${tabId}`;

// The offer shows on the signed-in host, or a parent or subdomain of it
// (login.site.com → site.com). Not on a sibling host: without the Public
// Suffix List, "same site" can't be told apart from two unrelated sites under
// one public suffix (a.co.uk / b.co.uk, x.github.io / y.github.io).
const relatedHost = (a, b) => a === b || a.endsWith(`.${b}`) || b.endsWith(`.${a}`);

// The website a login saved from a page gets: the page its sign-in was
// typed on (the username step's, in a two-step sign-in), so "Open & sign in"
// goes straight there — host + path, e.g. "app.site.com/sign-in/id". The
// path is kept only when it reads like a sign-in page (not a change-password
// or sign-up one) and holds plain words: no query or fragment (redirect
// targets, tokens), nothing that looks like an id. Else the host alone.
const SIGN_IN_SEGMENT = /^(sign[-_]?in|log[-_]?in|logon|sign[-_]?on|sso|auth|authenticate|session|identifier)(\.[a-z]+)?$/i;
function signInUrlOf(url) {
  try {
    const u = new URL(url);
    if (!/^https?:$/.test(u.protocol) || !u.hostname) return null;
    const segments = u.pathname.split('/').filter(Boolean);
    const plain = segments.length <= 4 && segments.some(x => SIGN_IN_SEGMENT.test(x))
      && segments.every(x => /^[a-z][a-z0-9._~-]{0,31}$/i.test(x) && !/\d{4,}|[0-9a-f]{12,}/i.test(x));
    return `${u.host.toLowerCase()}${plain ? `/${segments.join('/')}` : ''}`;
  } catch { return null; }
}

// A capture still being stored, per tab: the next page's offer request can
// arrive while it is (the sign-in navigated right away), and waits for it.
const _capturesInFlight = new Map();

function captureLogin(sender, msg) {
  const tabId = sender?.tab?.id;
  const run = storeCapture(sender, msg);
  if (tabId === undefined) return run;
  const tracked = run.catch(() => {}).finally(() => {
    if (_capturesInFlight.get(tabId) === tracked) _capturesInFlight.delete(tabId);
  });
  _capturesInFlight.set(tabId, tracked);
  return run;
}

async function storeCapture(sender, msg) {
  const ctx = formSender(sender);
  const host = ctx?.host;
  const password = typeof msg.password === 'string' ? msg.password : '';
  if (!host || !password || password.length > 1024) return;
  const never = (await chrome.storage.local.get(NEVER_SAVE))[NEVER_SAVE] || [];
  if (ctx.hosts.some(h => never.includes(h))) return;
  let username = typeof msg.username === 'string' ? msg.username.trim().slice(0, 512) : '';
  // A form with its own username ends any two-step flow in this tab; one
  // without takes the username step's (kept for a retried password).
  // `step`: the username step this capture took its username from, the only
  // one settling it may end.
  // `url`: where the sign-in started (the username step's page, if any).
  // A password page that repeats the username step's username (a read-only
  // or hidden copy of it) is still that sign-in: it keeps its start.
  let step = null;
  let usedUsernameStep = false;
  let hideUsername = false;
  // In a frame, the page the user is on (where "Open & sign in" goes).
  let url = signInUrlOf(ctx.frame ? sender.tab.url : sender.url);
  // Extra fields (forms.js `extras`): the username step's too, for the same
  // sign-in, the password page's winning field by field.
  let extras = cleanExtras(msg.extras, password);
  let pending = await pendingUsernameFor(sender.tab.id, host);
  if (pending && typedApart(pending, sender, msg)) pending = null;
  if (username) {
    if (pending && pending.username.toLowerCase() === username.toLowerCase()) {
      if (pending.url) { url = pending.url; usedUsernameStep = true; }
      extras = mergeExtras(cleanExtras(pending.extras, password), extras);
    }
    await chrome.storage.session.remove(pendingUsernameKey(sender.tab.id));
  } else if (pending) {
    ({ username, id: step } = pending);
    usedUsernameStep = true;
    // Typed in a frame, offered here: the offer must not show it (the page
    // can read its own DOM, not what was typed in the frame).
    if (pending.frameId != null && pending.frameId !== sender.frameId) hideUsername = true;
    if (pending.url) url = pending.url;
    extras = mergeExtras(cleanExtras(pending.extras, password), extras);
  }
  // Security questions (a form that sets the password): never the password
  // or the username as an answer.
  const questions = cleanQuestions(msg.questions, password, ...(username ? [username] : []));
  // Prefer the accepted username step's title only within its exact origin.
  // A password captured in a frame never gets a title, including from step 1.
  const titleOrigin = loginTitleOrigin(sender);
  const title = titleOrigin && usedUsernameStep && pending.titleOrigin === titleOrigin && pending.pageTitle
    ? { pageTitle: pending.pageTitle, titleOrigin }
    : captureLoginTitle(msg, titleOrigin);
  const id = crypto.randomUUID(); // offers and choices name the capture they're about
  await chrome.storage.session.remove(savedKey(sender.tab.id));
  await chrome.storage.session.set({ [pendingLoginKey(sender.tab.id)]: {
    id, host, username, password, at: Date.now(), ...(ctx.frame ? { top: ctx.top, frameId: sender.frameId } : {}),
    ...(url ? { url } : {}), ...(step ? { step } : {}), ...(extras.length ? { extras } : {}),
    ...(questions.length ? { questions } : {}), ...(hideUsername ? { hideUsername } : {}),
    ...title,
  } });
  // The page watches for the frame going away (an app that removes it once
  // signed in): its next DOM change asks for the offer.
  if (ctx.frame) chrome.tabs.sendMessage(sender.tab.id, { action: 'otpilotFrameCapture' }, { frameId: 0 }).catch(() => {});
}

// Two-step sign-ins (username page, then password page): the username step's
// value waits here for the password step in the same tab, on a related host.
const PENDING_USERNAME_TTL = 5 * 60 * 1000;
const pendingUsernameKey = tabId => `pendingUsername:${tabId}`;

async function captureUsername(sender, msg) {
  const ctx = formSender(sender);
  const host = ctx?.host;
  const username = typeof msg.username === 'string' ? msg.username.trim().slice(0, 512) : '';
  if (!host || !username || sender.tab?.id === undefined) return;
  const url = signInUrlOf(ctx.frame ? sender.tab.url : sender.url);
  const extras = cleanExtras(msg.extras, username);
  await chrome.storage.session.set({ [pendingUsernameKey(sender.tab.id)]: {
    id: crypto.randomUUID(), host, username, at: Date.now(), ...(url ? { url } : {}), ...(extras.length ? { extras } : {}),
    ...(ctx.frame ? { frameId: sender.frameId } : {}),
    ...(typeof msg.scope === 'string' ? { scope: msg.scope.slice(0, 64), from: sender.frameId } : {}),
    ...captureLoginTitle(msg, loginTitleOrigin(sender)),
  } });
}

// A username typed in one tree of a page (the document, a shadow root) is not
// a password's typed in another while both are there: two components' own
// fields. Once the username's tree is gone, or the page changed (new ids), it
// is a two-step sign-in. (`live`: the trees still there, in that frame.)
const typedApart = (pending, sender, msg) => !!pending.scope && pending.from === sender.frameId
  && pending.scope !== msg.scope && Array.isArray(msg.live) && msg.live.includes(pending.scope);

// Kept until it expires, a new username step or a form with its own username
// replaces it, or the sign-in's save offer is settled: a rejected password
// retried on the same page needs it again.
async function pendingUsernameFor(tabId, host) {
  const key = pendingUsernameKey(tabId);
  const pending = (await chrome.storage.session.get(key))[key];
  if (!pending) return null;
  if (Date.now() - pending.at > PENDING_USERNAME_TTL) { await chrome.storage.session.remove(key); return null; }
  return relatedHost(pending.host, host) ? pending : null;
}

// Ends the username step a settled capture used — not a newer one the user
// started since (back on the username page, another account).
async function endUsernameStep(tabId, pending) {
  if (!pending.step) return;
  const key = pendingUsernameKey(tabId);
  if ((await chrome.storage.session.get(key))[key]?.id === pending.step) await chrome.storage.session.remove(key);
}

// Removes the tab's capture only if it is still `id` (a newer sign-in may
// have replaced it meanwhile).
async function dropPendingLogin(key, id) {
  const current = (await chrome.storage.session.get(key))[key];
  if (current?.id === id) await chrome.storage.session.remove(key);
}

async function readPendingLogin(sender) {
  const host = formSender(sender)?.host;
  if (!host) return null;
  await _capturesInFlight.get(sender.tab.id);
  const key = pendingLoginKey(sender.tab.id);
  const pending = (await chrome.storage.session.get(key))[key];
  if (!pending) return null;
  if (Date.now() - pending.at > PENDING_LOGIN_TTL) { await dropPendingLogin(key, pending.id); return null; }
  // A sign-in typed in a same-site frame is offered on its page too.
  return relatedHost(pending.host, host) || (pending.top && relatedHost(pending.top, host)) ? { key, pending } : null;
}

// What saving the pending sign-in would do:
// - `update` a saved login of this site: the one with that username; or,
//   signing in with a username, one saved without a username (e.g. from a
//   change-password form that had no username field) — it gets the username
//   too; or, with no username captured and no saved login holding this
//   password, one of the site's logins (the user picks among `candidates`,
//   the most recently changed first);
// - a `new` login otherwise;
// - nothing when it's already saved as is.
// `extras` (extra fields captured) and `questions` (security questions): a
// saved login with the same password whose fields differ is an update too,
// `extrasOnly` (without a username, only the logins holding that password
// are its candidates).
// A sign-in typed in a same-site frame (`top`: its page's host) plans over
// the logins of its page only, and an update adds the frame's host to the
// one it picks (`addsSite` when that's all it changes): the page the user is
// on is the login's site, the frame its sign-in. Never the other way round:
// a login that covers only the frame never gets the page's host (a page on
// a multi-tenant host the site check can't tell apart, framing another
// tenant's sign-in, would get that tenant's login).
async function planPendingLogin({ host, top, username, password, extras = [], questions = [] }) {
  const key = await VaultKeys.getKey();
  const { items } = await VaultStore.readAll(key);
  const hosts = top ? [host, top] : [host];
  const covering = items.filter(i => i.type === 'login' && Vault.loginCoversHost(i.urls, top || host));
  const missing = i => hosts.filter(h => !Vault.loginCoversHost(i.urls, h));
  const addsSite = list => ({ kind: 'update', addsSite: true, item: list[0], candidates: list.map(item => ({ item })) });
  const userOf = i => Vault.getValue(i, 'username').trim();
  const newest = (x, y) => (y.updatedAt || '').localeCompare(x.updatedAt || '');

  // The exact username first. Usernames can be case-sensitive: a match
  // ignoring case is used only when it is the only one.
  // With no username captured, nothing is matched by it: the site's logins
  // are all candidates (below).
  const loose = username ? covering.filter(i => userOf(i).toLowerCase() === username.toLowerCase()) : [];
  const match = username ? (covering.find(i => userOf(i) === username) || (loose.length === 1 ? loose[0] : null)) : null;
  const extrasChanged = item => { const r = applyCaptured(item, { extras, questions }); return r.extras.length + r.questions.length > 0; };
  const extrasOnly = list => ({ kind: 'update', extrasOnly: true, item: list[0], candidates: list.map(item => ({ item })) });
  if (match && Vault.getValue(match, 'password') === password) {
    if (extrasChanged(match)) return extrasOnly([match]);
    return missing(match).length ? addsSite([match]) : { kind: 'none' };
  }
  // No username captured: a saved login holding this password is the one
  // signed in with. Only it (or they) may get an extras-only update; never
  // offer to change another login's password to it.
  if (!username) {
    const same = covering.filter(i => Vault.getValue(i, 'password') === password);
    if (same.length) {
      const changed = same.filter(extrasChanged).sort(newest);
      if (changed.length) return extrasOnly(changed);
      const elsewhere = same.filter(i => missing(i).length).sort(newest);
      return elsewhere.length ? addsSite(elsewhere) : { kind: 'none' };
    }
  }

  // A team collection already has this login: never offer a personal copy.
  // (A changed password there is updated from the popup, which writes to the
  // collection; the background doesn't.)
  // Compared by username only when one was captured: without one, the
  // personal logins below are still offered.
  const sharedAll = match ? [] : await sharedLogins();
  // Either host here (only to hold back a personal copy, so the broad side):
  // a shared login saved for the frame's host is the one signed in with too.
  const shared = sharedAll.filter(i => hosts.some(h => Vault.loginCoversHost(i.urls, h)));
  // Signing in with a shared login's exact username and password: it's that
  // login, even when its copy has no website for this page.
  // (A username is needed: a password alone may be a personal login's new one.)
  if (!match && username && sharedAll.some(i => Vault.getValue(i, 'password') === password && userOf(i) === username)) return { kind: 'none' };
  if (!match && username) {
    const sharedLoose = shared.filter(i => userOf(i).toLowerCase() === username.toLowerCase());
    if (shared.some(i => userOf(i) === username) || sharedLoose.length === 1) return { kind: 'none' };
  }

  let candidates;
  if (match) candidates = [match];
  else if (username) candidates = covering.filter(i => !userOf(i)).sort(newest);
  else candidates = covering.filter(i => Vault.getValue(i, 'password') !== password).sort(newest);
  if (!candidates.length) {
    // No username and no personal login for the site: the site's login may
    // be a shared one.
    if (!username && (covering.length || shared.length)) return { kind: 'none' };
    return { kind: 'new' };
  }
  return { kind: 'update', item: candidates[0], candidates: candidates.map(item => ({ item })) };
}

// A new login's websites: the sign-in's start, plus the password page's host
// when the start doesn't cover it (login.site.com, then site.com): the login
// must still be offered where its password is typed. In a same-site frame:
// the page's, and the frame's host where the password went (both must be
// covered to fill there).
function newLoginUrls(pending) {
  const urls = [pending.url || pending.host];
  for (const h of [pending.top, pending.host]) if (h && !Vault.loginCoversHost(urls, h)) urls.push(h);
  return urls;
}
// Signed in through a same-site frame of a page this login covers: the
// frame's host is added (never the page's: see planPendingLogin).
const addedHosts = (pending, item) => (pending.top && Vault.loginCoversHost(item.urls, pending.top)
  ? [pending.host].filter(h => !Vault.loginCoversHost(item.urls, h)) : []);

// ── What a save writes besides the password ──────────────────────────────
// Into `item`, or as a new login (none): worked out by the same code that
// writes it, for the offer to say and for the save to check. Labels, marks of
// the questions (never their text or an answer), the website added, whether
// the username is filled in.
const mark = s => { let h = 2166136261; for (const c of s) h = Math.imul(h ^ c.codePointAt(0), 16777619); return (h >>> 0).toString(36); };
function saveEffects(pending, item) {
  const x = item ? applyExtras(item, pending.extras || []) : null;
  const q = applyQuestions(x ? x.customFields : [], pending.questions || []);
  const marks = list => list.map(t => mark(normQuestion(t)));
  return {
    extras: x ? x.changed : newLoginExtras(pending.extras || []).map(e => e.label),
    add: marks(q.changed.filter(t => !q.updated.includes(t))), upd: marks(q.updated),
    // (Every website written besides the one the title names.)
    sites: item ? addedHosts(pending, item)
      : [...new Set(newLoginUrls(pending).map(savedHostOf))].filter(h => h !== savedHostOf(pending.top || pending.host)),
    username: !!item && !Vault.getValue(item, 'username').trim() && !!pending.username,
    password: !item || Vault.getValue(item, 'password') !== pending.password,
  };
}
// What the offer draws, and the key it sends back with the choice.
const drawnEffects = e => ({ extras: e.extras, added: e.add.length, updated: e.upd.length, sites: e.sites, username: e.username, password: e.password, key: JSON.stringify(e) });
// Whether `now` writes something the offer drawn with `key` didn't say. (What
// it said and isn't needed any more is no change.)
function unsaid(now, key) {
  let said;
  try { said = JSON.parse(key); } catch { return true; }
  const missing = (list, told) => { const left = [...(told || [])]; return list.some(v => { const i = left.indexOf(v); if (i < 0) return true; left.splice(i, 1); return false; }); };
  return missing(now.extras, said.extras) || missing(now.add, said.add) || missing(now.upd, said.upd)
    || missing(now.sites, said.sites) || (now.username && !said.username) || (now.password && !said.password);
}

async function pendingLoginOffer(sender) {
  const found = await readPendingLogin(sender);
  if (!found) return null;
  const { key, pending } = found;
  // Typed in a frame: offered once that frame no longer asks for a password
  // (signed in, moved on, or removed); until then the page keeps waiting.
  if (pending.frameId != null && sender.frameId !== pending.frameId && await frameStillAsking(sender.tab.id, pending.frameId)) return { waiting: true };
  // A frame's sign-in is named by its page (App Store Connect, not Apple's
  // widget), without its username: the offer is in the page's DOM, and the
  // page can't read what was typed in the frame.
  const offer = { id: pending.id, host: pending.top || pending.host, username: pending.frameId != null || pending.hideUsername ? '' : pending.username };
  const state = await VaultLock.state();
  if (state === 'setup') { await dropPendingLogin(key, pending.id); return null; }
  if (state === 'locked') return { ...offer, kind: 'locked' };
  const plan = await planPendingLogin(pending);
  if (plan.kind === 'none') {
    // Already saved as is: the sign-in went through, its flow is over.
    await dropPendingLogin(key, pending.id);
    await chrome.storage.session.set({ [savedKey(sender.tab.id)]: true });
    await endUsernameStep(sender.tab.id, pending);
    return null;
  }
  // Suggest a name from the page title: used for new logins (kind='new') and
  // for 'Save as new' from an update offer.
  const suggestedName = pendingLoginName(pending, sender);
  return {
    ...offer, kind: plan.kind, name: plan.item?.title || '',
    suggestedName,
    // What saving it as a new login would write, and into each candidate.
    created: drawnEffects(saveEffects(pending, null)),
    ...(plan.extrasOnly ? { extrasOnly: true } : {}),
    // Only adds the page's site to the login (a same-site frame's sign-in).
    ...(plan.addsSite ? { addsSite: true } : {}),
    // What an update could apply to (names and usernames only), so the page
    // can let the user pick, or save a new login instead.
    candidates: (plan.candidates || []).map(c => ({
      id: c.item.id, name: c.item.title || '', username: Vault.getValue(c.item, 'username'),
      effects: drawnEffects(saveEffects(pending, c.item)),
    })),
  };
}

// `id` is the capture the offer showed: a choice never applies to another.
// `choice`: 'save' (what the offer proposed: the update of `target`, one of
// its candidates, or a new login), 'new' (a new login even where an update
// was offered), 'never', or anything else to dismiss.
// `shown`: what the offer drew ({ kind, name, username, effects }): for 'save',
// the same kind of save into a login of that name and username; in any case no
// effect it didn't say.
// The re-plan and the write happen under the lock that serializes
// user-initiated adds, so two tabs saving at once can't both write the same
// login or overwrite each other's password.
async function resolvePendingLogin(sender, id, choice, target, loginName, shown) {
  const found = await readPendingLogin(sender);
  // (Gone or replaced under an offer drawn: it's drawn again, saying so.)
  if (!found || typeof id !== 'string' || found.pending.id !== id) return shown ? { ok: false, changed: true } : { ok: false };
  const { key, pending } = found;
  // The sign-in is settled (saved, dismissed or never): its username step
  // ends with it, so a later password-only form doesn't inherit it.
  await endUsernameStep(sender.tab.id, pending);
  if (choice === 'never') {
    const never = (await chrome.storage.local.get(NEVER_SAVE))[NEVER_SAVE] || [];
    await chrome.storage.local.set({ [NEVER_SAVE]: [...new Set([...never, pending.top || pending.host])] });
  }
  if (choice !== 'save' && choice !== 'new') { await dropPendingLogin(key, id); return { ok: true }; }

  if ((await VaultLock.state()) !== 'unlocked') return { ok: false };
  return navigator.locks.request('otpilot-item-limit', async () => {
    const plan = await planPendingLogin(pending);
    if (plan.kind === 'none') { await dropPendingLogin(key, id); return { ok: true, kind: 'none' }; }
    const vk = await VaultKeys.getKey();
    let kind;
    const said = shown?.effects ?? '';
    const named = item => item.title === shown.name && Vault.getValue(item, 'username') === shown.username;
    if (shown && choice === 'save' && plan.kind !== shown.kind) return { ok: false, changed: true };
    if (choice === 'new' || plan.kind === 'new') {
      const urls = newLoginUrls(pending);
      if (shown && unsaid(saveEffects(pending, null), said)) return { ok: false, changed: true };
      const customFields = [
        ...newLoginExtras(pending.extras || []).map(({ label, value, kind, fill }) => ({ label, value, kind, fill })),
        ...applyQuestions([], pending.questions || []).customFields,
      ];
      // The name typed in the offer (loginName), or the suggested name, or host-derived.
      const newName = loginName || pendingLoginName(pending, sender);
      await VaultAccounts.add({
        name: newName, email: pending.username, secret: '',
        urls: urls.join('\n'), password: pending.password,
        ...(customFields.length ? { customFields } : {}),
      }, vk);
      kind = 'new';
    } else {
      // Only one of the offer's candidates, re-checked now.
      const chosen = plan.candidates.find(c => c.item.id === (target ?? plan.item.id));
      if (!chosen) return shown ? { ok: false, changed: true } : { ok: false };
      const current = VaultAccounts.toAccount(chosen.item);
      // A login saved without a username gets the one signed in with.
      const patch = !current.email && pending.username ? { email: pending.username } : {};
      // Its extra fields and security questions: matching ones take the new
      // value, new ones are added, the others stay. (No history for them.)
      // Worked out over the item as stored when it's written, under the vault
      // lock: what a sync changed meanwhile counts, and nothing is written
      // that the offer didn't say.
      let changed = false;
      const write = item => {
        if (shown && (!named(item) || unsaid(saveEffects(pending, item), said))) { changed = true; return null; }
        const addHosts = addedHosts(pending, item);
        const captured = (pending.extras || []).length || (pending.questions || []).length;
        return {
          ...patch,
          // (Adding a website or fields doesn't write the password.)
          ...(Vault.getValue(item, 'password') !== pending.password ? { password: pending.password } : {}),
          ...(addHosts.length ? { urls: [...(item.urls || []), ...addHosts].join('\n') } : {}),
          ...(captured ? { customFields: applyCaptured(item, pending).customFields } : {}),
        };
      };
      if (!(await VaultAccounts.update(chosen.item.id, current, write, vk))) return changed ? { ok: false, changed: true } : { ok: false };
      kind = 'update';
    }
    await dropPendingLogin(key, id);
    vaultChangedByPage();
    return { ok: true, kind };
  });
}

chrome.tabs.onRemoved.addListener(tabId => { chrome.storage.session.remove([pendingLoginKey(tabId), pendingUsernameKey(tabId), savedKey(tabId), launchKey(tabId), autoSignInKey(tabId), codeSentKey(tabId)]); });

// ── One automatic code send per attempt ──────────────────────────────────
// After a code was sent from a tab, OTPilot doesn't fill another of that
// site there on its own until the user does something: never just because
// time went by. Kept outside the page, by tab and site
// (`codeSent:<tabId>` → { <site>: { state, at, host, path, struck, away } },
// no code, no account):
//   sent  from the claim until the code field has been gone for 3 s in the
//         tab (on any site), or 3 minutes;
//   idle  still held; the user's first gesture in the tab after that (or a
//         request made in OTPilot) removes it. A gesture that sends by hand
//         (typing the code, a button of its form) makes it `sent` again
//         instead: what comes next is held, without a strike.
const CODE_SENT_TTL = 3 * 60 * 1000;
const codeSentKey = tabId => `codeSent:${tabId}`;
// A password handed out because the user asked in OTPilot (a card, a menu, its
// window, Fill Page, Open & sign in — not a sign-in on load) starts a new
// attempt: the site's record in that tab goes, in any state, its strikes as
// they are.
async function newCodeAttempt(sender) {
  const url = sender.tab ? webUrl(sender.tab.url) : null;
  if (!url) return;
  const key = codeSentKey(sender.tab.id);
  await navigator.locks.request(key, async () => {
    const all = (await chrome.storage.session.get(key))[key];
    const site = EmailCodes.registrableDomain(url.hostname);
    if (!all?.[site]) return;
    delete all[site];
    await (Object.keys(all).length ? chrome.storage.session.set({ [key]: all }) : chrome.storage.session.remove(key));
  });
}
async function codeSend(sender, { op, at, before, gesture, theirs }) {
  const url = sender.tab && sender.frameId === 0 ? webUrl(sender.tab.url) : null;
  if (!url) return {};
  const host = url.hostname;
  const site = EmailCodes.registrableDomain(host);
  const key = codeSentKey(sender.tab.id);
  return navigator.locks.request(key, async () => {
    const all = (await chrome.storage.session.get(key))[key] || {};
    const before_ = JSON.stringify(all);
    for (const sent of Object.values(all)) if (sent.state === 'sent' && Date.now() - sent.at >= CODE_SENT_TTL) sent.state = 'idle';
    const keep = async () => {
      if (JSON.stringify(all) === before_) return;
      await (Object.keys(all).length ? chrome.storage.session.set({ [key]: all }) : chrome.storage.session.remove(key));
    };
    const done = async res => { await keep(); return res; };
    const any = state => Object.values(all).some(s => s.state === state);
    if (op === 'state') {
      // (A page of another site in between: noted for those it isn't of.)
      for (const [other, sent] of Object.entries(all)) if (other !== site) sent.away = true;
      const own = all[site];
      return done({
        live: !!own, ...(own ? { state: own.state, at: own.at, path: own.path, away: own.away } : {}),
        idle: any('idle'), sent: any('sent'),
      });
    }
    if (op === 'claim') {
      if (all[site] && !(gesture === true && all[site].state === 'idle')) return done({ ok: false, live: true });
      all[site] = { state: 'sent', at: Date.now(), host: host.toLowerCase(), path: url.pathname, struck: false, away: false };
      return done({ ok: true, at: all[site].at });
    }
    // Typed by the user while a code was on its way: the send held is theirs.
    if (op === 'theirs' && all[site]) all[site] = { ...all[site], state: 'sent', struck: true };
    // Nothing was sent after all.
    if (op === 'forget' && all[site]?.at === at) delete all[site];
    // No code field in the tab for 3 s, since `before`: the site let the user
    // in (its strikes go back to none); still held until a gesture.
    if (op === 'absent') {
      for (const sent of Object.values(all)) {
        if (sent.state !== 'sent' || !(sent.at < before)) continue;
        sent.state = 'idle';
        // (A slow way in: what its send counted is undone, the flag too if
        // it set it.)
        await withHostnameLock(sent.host, () => chrome.storage.local.remove(
          [`noAutoSubmitStrikes:${sent.host}`, ...(sent.flagged ? [`noAutoSubmit:${sent.host}`] : [])]));
      }
      return done({ idle: any('idle') });
    }
    if (op === 'gesture') {
      for (const [other, sent] of Object.entries(all)) {
        if (sent.state !== 'idle') continue;
        // The user is sending this site's code: held again, never a strike.
        if (theirs === true && other === site) all[other] = { ...sent, state: 'sent', at: Date.now(), path: url.pathname, struck: true, away: false };
        else delete all[other];
      }
    }
    if (op === 'rejected' && all[site]?.state === 'sent' && !all[site].struck) {
      all[site].struck = true;
      const res = await recordAutoSubmitFailure(host.toLowerCase());
      if (res.created) all[site].flagged = true; // (a flag from before stays)
      await keep();
      return res;
    }
    return done({});
  });
}

// ── Saving an API key a page shows (apiKeyOffer.js) ───────────────────────────
// The key comes from an untrusted page, once, on the user's click. The host
// is the sender's (top frame), never the message's; the lock, duplicates and
// the login to link are re-checked under the lock that serializes
// user-initiated adds. The key is never sent back.
// "Never" is its own per-host list: refusing keys never silences login offers.
const API_KEY_NEVER = 'apiKeyNeverSave';

const savedHostOf = u => String(u).trim().toLowerCase()
  .replace(/^[a-z]+:\/\//, '').replace(/^\*\./, '').replace(/^www\./, '').split(/[/:?#]/)[0];

// The user's own logins for the page's site (this host, a parent or a
// subdomain, as attachCandidates): names and usernames only. Shared logins
// aren't offered: links are ids in the user's own vault.
function apiKeyLinkCandidates(items, host) {
  const page = host.replace(/^www\./, '');
  return items
    .filter(i => i.type === 'login' && (i.urls || []).some(u => { const h = savedHostOf(u); return h && relatedHost(h, page); }))
    .sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
    .map(i => ({ id: i.id, name: i.title || '', username: Vault.getValue(i, 'username') }));
}

// The user's API credentials for the page's site (same rule as the logins
// to link): titles only.
function apiKeyReplaceCandidates(items, host) {
  const page = host.replace(/^www\./, '');
  return items
    .filter(i => i.type === 'api' && (i.urls || []).some(u => { const h = savedHostOf(u); return h && relatedHost(h, page); }))
    .sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
    .map(i => ({ id: i.id, name: i.title || '' }));
}

async function apiKeyContext(sender, hash) {
  const host = senderHost(sender);
  if (!host) return { state: 'setup', never: true, logins: [] };
  const never = ((await chrome.storage.local.get(API_KEY_NEVER))[API_KEY_NEVER] || []).includes(host);
  const state = await VaultLock.state();
  if (never || state !== 'unlocked') return { state, never, logins: [] };
  const { items } = await VaultStore.readAll(await VaultKeys.getKey());
  if (await apiKeySavedFor(items, host, hash)) return { state, never, exists: true, logins: [] };
  return {
    state, never, logins: apiKeyLinkCandidates(items, host),
    // This site's API credentials: the new key can replace one's (a rotated key).
    apiItems: apiKeyReplaceCandidates(items, host),
  };
}

const sha256 = async v => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(v)))]
  .map(b => b.toString(16).padStart(2, '0')).join('');

// What a credential to replace was like when the card was drawn (its title and
// what it holds, hashed), and the logins it offered to link: kept with the
// card's record, never told to the page.
const apiKeySnapshot = item => sha256(JSON.stringify([item.title || '', ...['apiKey', 'clientSecret', 'clientId'].map(id => Vault.getValue(item, id))]));
async function apiKeyDrawn(sender) {
  const host = senderHost(sender);
  if (!host || (await VaultLock.state()) !== 'unlocked') return { replace: {}, link: {} };
  const { items } = await VaultStore.readAll(await VaultKeys.getKey());
  const replace = {};
  for (const { id, name } of apiKeyReplaceCandidates(items, host)) replace[id] = { title: name, state: await apiKeySnapshot(items.find(i => i.id === id)) };
  return { replace, link: Object.fromEntries(apiKeyLinkCandidates(items, host).map(l => [l.id, { name: l.name, username: l.username }])) };
}
// One Save click's: which credential to replace or login to link, as drawn.
const apiKeyAllowedKey = tabId => `apiKeyAllowed:${tabId}`;
async function takeApiKeyAllowed(sender) {
  const key = apiKeyAllowedKey(sender.tab.id);
  return navigator.locks.request(key, async () => {
    const allowed = (await chrome.storage.session.get(key))[key];
    await chrome.storage.session.remove(key);
    return allowed && allowed.documentId === sender.documentId && Date.now() - allowed.at < FILL_GRANT_TTL ? allowed : {};
  });
}

// Is the key shown (its SHA-256, hex) already in one of this site's API
// credentials? The page's own key, for its own site only: a credentials
// list shows it on every visit, and the offer isn't made again.
async function apiKeySavedFor(items, host, hash) {
  if (typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash)) return false;
  const page = host.replace(/^www\./, '');
  for (const i of items) {
    if (i.type !== 'api' || !(i.urls || []).some(u => { const h = savedHostOf(u); return h && relatedHost(h, page); })) continue;
    for (const id of ['apiKey', 'clientSecret']) {
      const v = Vault.getValue(i, id);
      if (v && (await sha256(v)) === hash) return true;
    }
  }
  return false;
}

const NO_SPACE_OR_CONTROL = /^[^\s\u0000-\u001f\u007f]+$/;

// The message's fields, checked, or null.
function apiKeyRequest(msg) {
  const key = msg?.key;
  if (typeof key !== 'string' || key.length < 16 || key.length > 1024 || !NO_SPACE_OR_CONTROL.test(key)) return null;
  const keyId = msg.keyId ?? '';
  if (typeof keyId !== 'string' || keyId.length > 128 || (keyId && !NO_SPACE_OR_CONTROL.test(keyId))) return null;
  const name = msg.name ?? '';
  if (typeof name !== 'string' || name.length > 120) return null;
  const environment = msg.environment ?? '';
  if (!['', 'live', 'test'].includes(environment)) return null;
  const linkTo = msg.linkTo ?? null;
  if (linkTo !== null && (typeof linkTo !== 'string' || !linkTo || linkTo.length > 64)) return null;
  const replace = msg.replace ?? null;
  if (replace !== null && (typeof replace !== 'string' || !replace || replace.length > 64)) return null;
  return { key, keyId, name: name.replace(/[\u0000-\u001f\u007f]/g, ' ').trim(), environment, linkTo, replace };
}

// → { ok: true, id, linked } | { ok: false, exists: true }
//   | { ok: false, link: true } (the login to link is gone or no longer covers
//   the site: the card asks for the logins again) | { ok: false }
async function addApiKey(sender, msg) {
  const host = senderHost(sender);
  const req = apiKeyRequest(msg);
  if (!host || !req || (await VaultLock.state()) !== 'unlocked') return { ok: false };
  // Only as the card was drawn when Save was clicked (read now, however long
  // the lock takes).
  const allowed = req.replace || req.linkTo ? await takeApiKeyAllowed(sender) : {};
  return navigator.locks.request('otpilot-item-limit', async () => {
    const vk = await VaultKeys.getKey();
    if (!vk) return { ok: false };
    if (req.replace) return allowed.replace?.id === req.replace ? replaceApiKey(req, host, vk, allowed.replace) : { ok: false, replace: true };
    const item = Vault.newItem('api', { title: req.name || host.replace(/^www\./, ''), urls: [host] });
    const put = (id, value) => { const f = Vault.getField(item, id); if (f) f.value = value; };
    // AWS: the access key ID and its secret; anything else is one API key.
    if (req.keyId) { put('clientId', req.keyId); put('clientSecret', req.key); } else put('apiKey', req.key);
    put('environment', req.environment);
    // The login's Related list shows it as a backlink.
    if (req.linkTo) item.links = [req.linkTo];
    const res = await VaultAccounts.addItem(item, vk, items => {
      const same = i => i.type === 'api' && (Vault.getValue(i, 'apiKey') === req.key || Vault.getValue(i, 'clientSecret') === req.key);
      if (items.some(same)) return 'exists';
      if (req.linkTo && !apiKeyLinkCandidates(items, host).some(l => l.id === req.linkTo
        && allowed.link?.id === l.id && allowed.link.name === l.name && allowed.link.username === l.username)) return 'link';
      return null;
    });
    if (!res.ok) return ['exists', 'link'].includes(res.reason) ? { ok: false, [res.reason]: true } : { ok: false };
    await VaultLock.touch().catch(() => {});
    vaultChangedByPage();
    return { ok: true, id: res.id, linked: !!req.linkTo };
  });
}

// A rotated key: it replaces the key of one of this site's API credentials
// (re-checked here: an api item for a related host). The old value goes to
// the item's history; the name and links stay.
// → { ok: true, id, replaced: true } | { ok: false, exists: true }
//   | { ok: false, replace: true } (gone or no longer this site's) | { ok: false }
async function replaceApiKey(req, host, vk, drawn) {
  const res = await VaultAccounts.changeItem(req.replace, vk, async (item, items) => {
    if (items.some(i => i.type === 'api' && (Vault.getValue(i, 'apiKey') === req.key || Vault.getValue(i, 'clientSecret') === req.key))) return 'exists';
    // Renamed, rotated or gone from the site since it was shown: not written.
    if (!apiKeyReplaceCandidates([item], host).length || (await apiKeySnapshot(item)) !== drawn.state) return 'replace';
    // The field the item already keeps its key in (whatever the page shows
    // beside it); an empty one: a client secret when there's an id, else the API key.
    const field = Vault.getValue(item, 'apiKey') ? 'apiKey'
      : Vault.getValue(item, 'clientSecret') ? 'clientSecret'
      : req.keyId ? 'clientSecret' : 'apiKey';
    const set = (id, value) => { const f = Vault.getField(item, id); if (f) f.value = value; };
    const old = Vault.getValue(item, field);
    if (old) item.passwordHistory = [{ value: old, changedAt: new Date().toISOString() }, ...(item.passwordHistory || [])].slice(0, 5);
    set(field, req.key);
    if (req.keyId) set('clientId', req.keyId);
    if (req.environment) set('environment', req.environment);
    return item;
  });
  if (!res.ok) return res.reason === 'exists' ? { ok: false, exists: true } : ['gone', 'replace'].includes(res.reason) ? { ok: false, replace: true } : { ok: false };
  await VaultLock.touch().catch(() => {});
  vaultChangedByPage();
  return { ok: true, id: res.id, replaced: true };
}

async function apiKeyNeverSave(sender) {
  const host = senderHost(sender);
  if (!host) return { ok: false };
  // One read-modify-write at a time (two tabs answering together).
  await navigator.locks.request('otpilot-apikey-never', async () => {
    const never = (await chrome.storage.local.get(API_KEY_NEVER))[API_KEY_NEVER] || [];
    if (!never.includes(host)) await chrome.storage.local.set({ [API_KEY_NEVER]: [...never, host] });
  });
  return { ok: true };
}

// The custom properties of the active theme, from theme.css (the single
// definition of every theme): ":root" is the default, the rest are
// body[data-theme="x"] blocks that override it.
let _themeCss = null;
async function themeVars() {
  _themeCss ??= await (await fetch(chrome.runtime.getURL('theme.css'))).text();
  const { theme } = await chrome.storage.local.get('theme');
  const block = selector => {
    const at = _themeCss.indexOf(`${selector} {`);
    if (at === -1) return {};
    const body = _themeCss.slice(_themeCss.indexOf('{', at) + 1, _themeCss.indexOf('}', at));
    return Object.fromEntries([...body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)].map(m => [m[1], m[2].trim()]));
  };
  return { ...block(':root'), ...(theme ? block(`body[data-theme="${theme}"]`) : {}) };
}

// Codes read from webmail tabs by email-reader.js, each with the sender the
// webmail states for it (kept 10 min): { code, from, where, expiresAt }.
let _webmailCodes = [];

// ── Email codes from Gmail, without opening it ──
// Gmail's Atom feed (/mail/u/N/feed/atom) lists the inbox's unread messages
// with their subject, a snippet and the sender, read with the browser's Gmail
// session (the extension's host permission sends its cookies): no OAuth scope,
// no Gmail tab. Only recent emails from the site asking (EmailCodes.fromSite)
// count; when the snippet doesn't hold the code, the message's print view is
// read (best effort). Nothing is stored: feed answers live 4 s in memory, and
// emails whose code was handed out are remembered (not reused) for 15 min in
// session storage.
const GMAIL_MAX_ACCOUNTS = 4;          // /u/0 … /u/3, the browser's signed-in Gmail accounts
const EMAIL_CODE_MAX_AGE_MS = 10 * 60 * 1000;
const GMAIL_FEED_TTL_MS = 4000;        // pages poll every few seconds: one read for all of them
const GMAIL_TIMEOUT_MS = 3000;         // per request, body included: a slow Gmail never holds up the other sources
let _gmailFeed = null;                 // { at, entries: [{ …entry, u }] }
let _gmailFeedLoading = null;
const _gmailBodies = new Map();        // `${u}:${messageId}` → { text, at } (print view; a failed read is retried after 20 s)
const USED_EMAIL_MS = 15 * 60 * 1000;
let _emailCodeQueue = Promise.resolve(); // one gmailFeedCode at a time: picking + recording an email is one step

const gmailFetchOptions = () => ({ credentials: 'include', cache: 'no-store', signal: AbortSignal.timeout(GMAIL_TIMEOUT_MS) });

// Emails whose code was handed out, { "<account>|<message id>": at } in
// chrome.storage.session (the worker can be stopped between two sign-ins, and
// the old email is still unread). By email, not by digits: another email with
// the same digits is a new code.
async function usedEmails() {
  const { usedEmails = {} } = await chrome.storage.session.get('usedEmails');
  const now = Date.now();
  return Object.fromEntries(Object.entries(usedEmails).filter(([, at]) => now - at <= USED_EMAIL_MS));
}
const emailKey = e => `${e.account}|${e.messageId || `${e.issued}:${e.title}`}`;

async function gmailFeedEntries() {
  if (_gmailFeed && Date.now() - _gmailFeed.at < GMAIL_FEED_TTL_MS) return _gmailFeed.entries;
  _gmailFeedLoading ??= (async () => {
    const entries = [];
    const accounts = new Set();
    for (let u = 0; u < GMAIL_MAX_ACCOUNTS; u++) {
      let xml;
      try {
        const res = await fetch(`https://mail.google.com/mail/u/${u}/feed/atom`, gmailFetchOptions());
        if (!res.ok || !/xml/i.test(res.headers.get('content-type') || '')) break; // signed out / no such account
        xml = await res.text();
      } catch { break; }
      const feed = EmailCodes.parseFeed(xml);
      // An index past the last account answers as /u/0: stop at a repeat.
      if (accounts.has(feed.account)) break;
      accounts.add(feed.account);
      for (const e of feed.entries) entries.push({ ...e, u, account: feed.account });
    }
    _gmailFeed = { at: Date.now(), entries };
    return entries;
  })().finally(() => { _gmailFeedLoading = null; });
  return _gmailFeedLoading;
}

// A message's text from Gmail's print view; null when Gmail doesn't serve it
// (it sends a sign-in page or the inbox instead).
async function gmailMessageText(u, messageId) {
  const key = `${u}:${messageId}`;
  const cached = _gmailBodies.get(key);
  if (cached && (cached.text !== null || Date.now() - cached.at < 20_000)) return cached.text;
  let text = null;
  try {
    const res = await fetch(`https://mail.google.com/mail/u/${u}/?view=pt&search=all&th=${encodeURIComponent(messageId)}`,
      gmailFetchOptions());
    if (res.ok && new URL(res.url).hostname === 'mail.google.com') text = EmailCodes.htmlText(await res.text());
  } catch { /* best effort */ }
  if (_gmailBodies.size > 50) _gmailBodies.clear();
  _gmailBodies.set(key, { text, at: Date.now() });
  return text;
}

// One step at a time: picking a code, recording it and the popup's pending
// ones are each a read and a write.
function queuedCode(step) {
  const run = _emailCodeQueue.then(step);
  _emailCodeQueue = run.catch(() => {});
  return run;
}

function gmailFeedCode(pageHost, expectedLength) {
  return queuedCode(() => pickGmailCode(pageHost, expectedLength));
}

// Sites the feed gave a code to, { site: at }.
async function feedDelivered() {
  const { feedDelivered: all = {} } = await chrome.storage.session.get('feedDelivered');
  return Object.fromEntries(Object.entries(all).filter(([, at]) => Date.now() - at < WEBMAIL_CODE_MS));
}

async function pickGmailCode(pageHost, expectedLength) {
  const now = Date.now();
  const used = await usedEmails();
  const recent = (await gmailFeedEntries())
    .filter(e => now - e.issued <= EMAIL_CODE_MAX_AGE_MS && EmailCodes.fromSite(e, pageHost))
    .sort((a, b) => b.issued - a.issued);
  // Newest email first, its snippet then (for the newest 3) the whole message:
  // the snippet is the email's first ~100 characters. An older email's code
  // never wins over a newer one that holds its code further down.
  for (const [i, e] of recent.entries()) {
    if (emailKey(e) in used) return null; // nor behind one already handed out
    let code = EmailCodes.pickBestCode(`${e.title}\n${e.summary}`, expectedLength);
    if (!code && i < 3 && e.messageId) code = EmailCodes.pickBestCode(await gmailMessageText(e.u, e.messageId), expectedLength);
    if (code) {
      // Handed out from a webmail tab, and this email is no newer: the same one.
      const fromTab = (await usedTabCodes())[usedCodeKey(pageHost, code)];
      if (fromTab && e.issued <= fromTab.at) return null;
      await chrome.storage.session.set({ usedEmails: { ...used, [emailKey(e)]: now } });
      await markCodeUsed(pageHost, code);
      await chrome.storage.session.set({ feedDelivered: { ...await feedDelivered(), [EmailCodes.registrableDomain(pageHost)]: now } });
      return code;
    }
  }
  return null;
}

// ── Codes from webmail tabs ──
// Such a code is a page's only when the webmail states its sender and that
// address is on the page's site (EmailCodes.fromSite), and only once. Any
// other one is offered in the popup (chrome.storage.session.webmailOffers),
// which pages can't read; the page asking is told nothing. A webmail doesn't
// say when a code arrived, so a site the feed just gave one to gets no other
// from a tab: it's offered in the popup too.
const USED_TAB_CODES_MAX = 500;
const WEBMAIL_CODE_MS = 10 * 60 * 1000;
const OFFERS_MAX = 10;

function rememberWebmailCodes(list) {
  const now = Date.now();
  const id = c => `${c.from}|${c.code}`;
  const known = new Map(_webmailCodes.filter(c => c.expiresAt > now).map(c => [id(c), c]));
  const fresh = (Array.isArray(list) ? list : []).slice(0, 10)
    .filter(c => /^\d{4,8}$/.test(c?.code ?? ''))
    .map(c => {
      const entry = { code: String(c.code), from: EmailCodes.address(c.from), where: c.where === 'body' ? 'body' : 'row' };
      return { ...entry, expiresAt: known.get(id(entry))?.expiresAt ?? now + WEBMAIL_CODE_MS };
    });
  const seen = new Set(fresh.map(id));
  _webmailCodes = [...fresh, ...[...known.values()].filter(c => !seen.has(id(c)))].slice(0, 30);
}

// Codes handed to a page, { "<site>|<code>": { at, seen } }, kept for the
// browser session: an open message can stay on screen all day. Past the cap the
// one seen longest ago goes, so one still on screen stays.
const usedCodeKey = (pageHost, code) => `${EmailCodes.registrableDomain(pageHost)}|${code}`;

async function usedTabCodes() {
  return (await chrome.storage.session.get('usedTabCodes')).usedTabCodes ?? {};
}

const saveUsedTabCodes = used => chrome.storage.session.set({
  usedTabCodes: Object.fromEntries(Object.entries(used).sort((a, b) => b[1].seen - a[1].seen).slice(0, USED_TAB_CODES_MAX)),
});

// Only from a step of _emailCodeQueue: two writes at once would lose one.
async function markCodeUsed(pageHost, code) {
  const now = Date.now();
  await saveUsedTabCodes({ ...await usedTabCodes(), [usedCodeKey(pageHost, code)]: { at: now, seen: now } });
  const site = EmailCodes.registrableDomain(pageHost);
  const all = await pendingOffers();
  // (Its own, its sender's, or an unknown sender's with those digits.)
  for (const [key, o] of Object.entries(all)) if (o.code === code && (o.site === site || (!o.own && !o.site))) delete all[key];
  await saveOffers(all);
}

// The popup's pending codes, one per site and kind (`own|site`: a code that
// was that page's; `from|site`: another sender's): none replaces another.
async function pendingOffers() {
  const { webmailOffers = {} } = await chrome.storage.session.get('webmailOffers');
  return Object.fromEntries(Object.entries(webmailOffers).filter(([, o]) => o.expiresAt > Date.now()));
}
const saveOffers = all => chrome.storage.session.set({
  webmailOffers: Object.fromEntries(Object.entries(all).sort((a, b) => b[1].expiresAt - a[1].expiresAt).slice(0, OFFERS_MAX)),
});

const liveWebmailCodes = expectedLength => _webmailCodes
  .filter(c => c.expiresAt > Date.now() && (!expectedLength || c.code.length === expectedLength));

// Picking and recording are one step (the feed's queue). An open email's code
// first; else the newest row of this site's, never an older one behind it.
function takeWebmailCode(pageHost, expectedLength) {
  return queuedCode(async () => {
    if (!pageHost) return null;
    const used = await usedTabCodes();
    const unused = c => !(usedCodeKey(pageHost, c.code) in used);
    const own = liveWebmailCodes(expectedLength).filter(c => EmailCodes.fromSite({ authorEmail: c.from }, pageHost));
    const seen = own.filter(c => !unused(c));
    for (const c of seen) used[usedCodeKey(pageHost, c.code)].seen = Date.now();
    if (seen.length) await saveUsedTabCodes(used);
    if (EmailCodes.registrableDomain(pageHost) in await feedDelivered()) return null; // its age can't be told
    const newestRow = own.find(c => c.where === 'row');
    const pick = own.find(c => c.where === 'body' && unused(c)) ?? (newestRow && unused(newestRow) ? newestRow : null);
    if (pick) await markCodeUsed(pageHost, pick.code);
    return pick?.code ?? null;
  });
}

// A code that was a page's and wasn't filled on its own.
const offerOwnCode = (code, pageHost) => queuedCode(async () => {
  const site = EmailCodes.registrableDomain(pageHost);
  await saveOffers({
    ...await pendingOffers(),
    [`own|${site}`]: { code, from: null, own: true, site, expiresAt: Date.now() + WEBMAIL_CODE_MS },
  });
});

// What a code is: its digits and the site it's of (none: an unknown sender's).
const codeId = (site, code) => `${site ?? '?'}|${code}`;
const senderSite = from => (from ? EmailCodes.registrableDomain(from.split('@').pop()) : null);

// A code no page was given: the asking site's first. One waiting stays until
// it's copied or runs out: a webmail doesn't say which of two is newer.
const offerWebmailCode = (expectedLength, pageHost) => queuedCode(async () => {
  const { copiedCodes = [] } = await chrome.storage.session.get('copiedCodes');
  const used = Object.keys(await usedTabCodes());
  const all = await pendingOffers();
  const offered = new Set(Object.values(all).map(o => codeId(o.site, o.code)));
  const keyOf = c => `from|${senderSite(c.from) ?? c.code}`;
  const free = liveWebmailCodes(expectedLength).filter(c => {
    const site = senderSite(c.from);
    const id = codeId(site, c.code);
    return !all[keyOf(c)] && !offered.has(id) && !copiedCodes.includes(id)
      // (Handed to a page: by site; with no sender to tell, by its digits.)
      && !(site ? used.includes(id) : used.some(k => k.endsWith(`|${c.code}`)));
  });
  const c = (pageHost && free.find(x => EmailCodes.fromSite({ authorEmail: x.from }, pageHost))) || free[0];
  if (!c) return;
  await saveOffers({ ...all, [keyOf(c)]: { code: c.code, from: c.from, site: senderSite(c.from), expiresAt: c.expiresAt } });
});

// Copied in the popup: that one is gone, and not offered again. Named by its
// key and delivery: a late removal never takes a newer one, nor another
// site's with the same digits.
const dropOffer = ({ key, code, expiresAt }) => queuedCode(async () => {
  const all = await pendingOffers();
  const o = all[key];
  if (!o || o.code !== code || o.expiresAt !== expiresAt) return;
  delete all[key];
  await saveOffers(all);
  const { copiedCodes = [] } = await chrome.storage.session.get('copiedCodes');
  await chrome.storage.session.set({ copiedCodes: [codeId(o.site, code), ...copiedCodes].slice(0, 100) });
});

// Asks an open webmail tab's email-reader.js to scan what it shows; a tab
// opened before the extension loaded (MV3 doesn't inject into existing tabs)
// gets the reader injected first.
async function scanWebmailTab(expectedLength) {
  const tabs = await chrome.tabs.query({});
  const emailTab = tabs.find(t => EmailCodes.isWebmailUrl(t.url ?? '', CONFIG));
  if (!emailTab) return [];
  const ask = () => chrome.tabs.sendMessage(emailTab.id, { action: 'scanEmailOtp', expectedLength });
  try {
    return (await ask())?.codes ?? [];
  } catch { /* no reader in the tab */ }
  try {
    await chrome.scripting.executeScript({ target: { tabId: emailTab.id }, files: ['emailCodes.js', 'email-reader.js'] });
    return (await ask())?.codes ?? [];
  } catch {
    return [];
  }
}

// Handles OAuth from the background so the popup closing doesn't kill the flow.
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg.action === 'signInWithGoogle') {
    SupabaseAuth.signInWithGoogle()
      .then(session => sendResponse({ ok: true, session }))
      .catch(err => sendResponse({ ok: false, error: err.message }));
    return true;
  }
  // Email sign-in (a code from the email), from the popup only: the session
  // is written here, like Google's, so only this worker ever refreshes it.
  if (msg.action === 'sendEmailCode' || msg.action === 'verifyEmailCode') {
    if (!fromExtensionPage(_sender)) { sendResponse({ ok: false, error: 'Not allowed' }); return true; }
    const email = String(msg.email || '').trim();
    // The address waiting for its code is stored here, not by the popup: the
    // popup may close before this answer reaches it.
    const run = msg.action === 'sendEmailCode'
      ? SupabaseAuth.sendEmailCode(email)
          .then(() => chrome.storage.session.set({ emailSignIn: { email, at: Date.now() } }))
          .then(() => ({ ok: true }))
      : SupabaseAuth.verifyEmailCode(email, String(msg.code || '').replace(/\D/g, ''))
          .then(session => ({ ok: true, session }));
    run.then(sendResponse).catch(err => sendResponse({ ok: false, error: err.message }));
    return true;
  }
  // email-reader.js on a local server: a stand-in webmail for development only.
  if (msg.action === 'testWebmail') {
    let host = '';
    try { host = new URL(_sender.url).hostname; } catch { /* no sender URL */ }
    sendResponse({ ok: EmailCodes.isTestHost(host, CONFIG) });
    return true;
  }
  // A code content.js got but didn't put in the page's field.
  if (msg.action === 'keepEmailCode') {
    if (_sender?.tab && /^\d{4,8}$/.test(msg.code ?? '')) {
      let host = '';
      try { host = new URL(_sender.url).hostname; } catch { /* no sender URL */ }
      if (host) offerOwnCode(msg.code, host);
    }
    sendResponse({ ok: true });
    return true;
  }

  // The popup copied a pending code.
  if (msg.action === 'dropEmailCode') {
    if (!fromExtensionPage(_sender)) { sendResponse({ ok: false }); return true; }
    dropOffer(msg).then(() => sendResponse({ ok: true }), () => sendResponse({ ok: false }));
    return true;
  }
  // Passive push from email-reader.js when a new OTP email arrives.
  if (msg.action === 'emailOtpDetected') {
    // Defense-in-depth: only accept pushes from a real webmail tab, so a
    // page can't give codes of its own.
    if (!EmailCodes.isWebmailUrl(_sender?.tab?.url ?? '', CONFIG)) {
      console.debug('[OTPilot] emailOtpDetected: rejecting push from non-webmail sender', _sender?.tab?.url);
      sendResponse({ ok: false });
      return true;
    }
    rememberWebmailCodes(msg.codes);
    sendResponse({ ok: true });
    return true;
  }

  // Active request from content.js when an OTP field needs a code: Gmail's
  // feed first (no Gmail tab needed), then a code an open webmail tab pushed,
  // then a scan of that tab.
  if (msg.action === 'getEmailOtp') {
    // expectedLength = number of digits the login page asks for (or undefined).
    const expectedLength = msg.expectedLength;
    // The page asking, from the sender (never from the message): a code is
    // only given to the site that sent the email, in a top frame over https
    // (this machine aside) whose origin is its address's (not sandboxed).
    let secureHost = null;
    try {
      const url = new URL(_sender.url);
      if (_sender.frameId === 0 && _sender.origin === url.origin &&
          (url.protocol === 'https:' || (url.protocol === 'http:' && isLoopback(url.hostname)))) secureHost = url.hostname;
    } catch { /* no sender URL */ }
    (async () => {
      let code = secureHost ? await gmailFeedCode(secureHost, expectedLength).catch(() => null) : null;
      code ??= await takeWebmailCode(secureHost, expectedLength);
      if (!code) {
        rememberWebmailCodes(await scanWebmailTab(expectedLength));
        code = await takeWebmailCode(secureHost, expectedLength);
      }
      const { emailAutoFill = true } = await chrome.storage.local.get('emailAutoFill');
      if (!code) await offerWebmailCode(expectedLength, secureHost);
      // Not filled on its own: also there to copy once the banner is gone.
      else if (!emailAutoFill) await offerOwnCode(code, secureHost);
      return code;
    })().then(code => sendResponse({ code: code ?? null }), () => sendResponse({ code: null }));
    return true;
  }

  // Single point for token refresh — prevents popup + background from refreshing
  // concurrently and triggering Supabase's refresh-token-reuse revocation.
  // Sends { token } on success/permanent-failure and { token: null, retryable: true }
  // when the refresh failed transiently (5xx / network) so the popup can show a
  // retryable error without clearing the session.
  if (msg.action === 'getAccessToken') {
    SupabaseAuth.getAccessToken()
      .then(token => sendResponse({ token }))
      .catch(() => sendResponse({ token: null, retryable: true }));
    return true;
  }
  if (msg.action === 'fetchImageBuffer') {
    let parsed;
    try { parsed = new URL(msg.url); } catch { sendResponse({ ok: false, error: 'Invalid URL' }); return true; }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      sendResponse({ ok: false, error: 'Invalid URL scheme' });
      return true;
    }
    fetch(msg.url)
      .then(r => r.arrayBuffer())
      .then(buf => sendResponse({ ok: true, data: Array.from(new Uint8Array(buf)) }))
      .catch(err => sendResponse({ ok: false, error: err.message }));
    return true;
  }

  // Resolve domain favicons: ask the backend (when signed in) or the public CDN
  // for each domain, download the PNG once, and cache it locally as a data URL.
  if (msg.action === 'resolveIcons') {
    // Answered at once: a long run mustn't hang on the message (Chrome stops
    // a worker over one that takes 5 minutes). The popup follows iconCache.
    handleResolveIcons(msg.domains || [], msg.hints || {}, msg.prune === true).catch(() => {});
    sendResponse({ ok: true });
    return false;
  }

  // A content script (on some tab) thinks its auto-submitted OTP form didn't
  // go through — see content.js's Sending a code.
  if (msg.action === 'codeSend') {
    codeSend(_sender, msg).then(sendResponse).catch(() => sendResponse({}));
    return true;
  }

  // Vault lock for content scripts: 'setup' | 'locked' | 'unlocked'.
  if (msg.action === 'vaultState') {
    VaultLock.state()
      .then(state => sendResponse({ state }))
      .catch(() => sendResponse({ state: 'locked' }));
    return true;
  }

  // (OTPilot's own pages only: no page has a password box.)
  if (msg.action === 'vaultUnlock') {
    if (!fromExtensionPage(_sender)) { sendResponse({ ok: false }); return true; }
    VaultLock.unlock(String(msg.password ?? ''))
      .then(ok => sendResponse({ ok }))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }

  if (msg.action === 'vaultAccounts') {
    accountsForPage(_sender)
      .then(sendResponse)
      .catch(() => sendResponse({ locked: true, activeIndex: 0, accounts: [] }));
    return true;
  }

  // Sign-in forms (forms.js). The page's host comes from the sender (the
  // browser), never from the message: the top frame, or a same-site frame
  // of it (formSender), never another site's frame. The
  // list carries no passwords; one is released only for a login the user
  // picked whose saved URLs cover that host.
  // A same-site sub-frame showing a sign-in form (frameForms.js) gets forms.js.
  if (msg.action === 'vaultFrameForms') {
    injectFrameForms(_sender, msg.ancestors).then(ok => sendResponse({ ok }), () => sendResponse({ ok: false }));
    return true;
  }

  // A sign-in typed in a same-site frame is over (its form gone): the offer
  // to save it shows on its page, the top frame.
  if (msg.action === 'vaultOfferInTop') {
    offerInTop(_sender).finally(() => sendResponse({}));
    return true;
  }

  if (msg.action === 'vaultLoginsForPage') {
    // To a content script: which logins there are, never their names or
    // usernames (OTPilot's frame asks for those itself, uiBroker.js).
    loginsForPage(_sender).then(({ state, logins }) => sendResponse({
      state, logins: logins.map(({ name, username, ...l }) => l),
    })).catch(() => sendResponse({ state: 'locked', logins: [] }));
    return true;
  }

  if (msg.action === 'vaultExtraControls') {
    extraControls(_sender, msg.fields).then(sendResponse).catch(() => sendResponse({ indices: [] }));
    return true;
  }

  // A security question's answer (forms.js): host from the sender only.
  if (msg.action === 'vaultQuestionLogins') {
    // To a content script: how many match, never which (OTPilot's frame asks).
    questionLogins(_sender, msg.texts).then(({ state, logins }) => sendResponse({ state, count: logins.length }))
      .catch(() => sendResponse({ state: 'locked', count: 0 }));
    return true;
  }

  if (msg.action === 'vaultLaunch') {
    launchLogin(_sender, msg.id).then(sendResponse).catch(() => sendResponse({ ok: false }));
    return true;
  }

  if (msg.action === 'vaultAutoSignIn') {
    withTabLaunch(_sender, () => autoSignIn(_sender)).then(sendResponse).catch(() => sendResponse({ ok: false }));
    return true;
  }

  if (msg.action === 'vaultCancelAutoSignIn') {
    withTabLaunch(_sender, () => cancelAutoSignIn(_sender)).then(sendResponse).catch(() => sendResponse({ ok: false }));
    return true;
  }

  if (msg.action === 'vaultLaunchFill') {
    withTabLaunch(_sender, () => launchFill(_sender, msg.step, msg.fields)).then(sendResponse).catch(() => sendResponse({ ok: false }));
    return true;
  }

  if (msg.action === 'vaultFillLogin') {
    // Only after a click in OTPilot's frame, or the popup's Fill Page.
    takeFillGrant(_sender, msg.id)
      .then(grant => (grant ? fillLogin(_sender, msg.id, msg.usernameOnly === true, msg.fields, grant.username) : { ok: false }))
      .then(async res => {
        // The password is out: a launch still waiting in this tab is over.
        // (Every such release follows a click: see takeFillGrant.)
        if (res?.password) {
          await withTabLaunch(_sender, () => chrome.storage.session.remove(launchKey(_sender.tab.id)));
          await newCodeAttempt(_sender);
        }
        sendResponse(res);
      }).catch(() => sendResponse({ ok: false }));
    return true;
  }

  // Saving a submitted sign-in (forms.js): capture, then ask on the next page.
  if (msg.action === 'vaultCaptureLogin') {
    captureLogin(_sender, msg).finally(() => sendResponse({}));
    return true;
  }

  if (msg.action === 'vaultCaptureUsername') {
    captureUsername(_sender, msg).finally(() => sendResponse({}));
    return true;
  }

  // Whether there's an offer to show; what it says, and the choice, are
  // OTPilot's frame's (uiBroker.js).
  if (msg.action === 'vaultPendingLogin') {
    pendingLoginNotice(_sender).then(sendResponse).catch(() => sendResponse(null));
    return true;
  }

  // API keys shown by a page (apiKeyOffer.js): host from the sender only.
  if (msg.action === 'vaultApiKeyContext') {
    // To a content script: whether to offer, never which logins or keys there
    // are (OTPilot's frame asks, uiBroker.js).
    apiKeyContext(_sender, msg.hash).then(({ logins, apiItems, ...ctx }) => sendResponse(ctx)).catch(() => sendResponse(null));
    return true;
  }

  if (msg.action === 'vaultAddApiKey') {
    addApiKey(_sender, msg).then(sendResponse).catch(() => sendResponse({ ok: false }));
    return true;
  }

  // The user's theme for in-page UI (content scripts can't load theme.css).
  if (msg.action === 'themeVars') {
    themeVars().then(sendResponse).catch(() => sendResponse({}));
    return true;
  }

  // A content script filled a code: counts as activity for the auto-lock.
  if (msg.action === 'vaultTouch') {
    VaultLock.touch().finally(() => sendResponse({}));
    return true;
  }
});

// ── OTP auto-submit failure tracking ────────────────────────────────────────

// Per-hostname promise chain so that two tabs reporting a failure on the same
// host around the same time serialize through this one JS context instead of
// each doing an independent chrome.storage read-modify-write and racing.
const _autoSubmitFailureLocks = new Map();

function withHostnameLock(hostname, fn) {
  const prev = _autoSubmitFailureLocks.get(hostname) || Promise.resolve();
  const next = prev.then(fn, fn);
  _autoSubmitFailureLocks.set(hostname, next.catch(() => {}));
  return next;
}

// Two separate strikes (two sends that didn't go through: codeSend counts one
// per send) before the host gets flagged — a slow success looks like a failure
// once. → { flagged, created }: `created` only when this call set the flag.
async function recordAutoSubmitFailure(hostname) {
  return withHostnameLock(hostname, async () => {
    const strikesKey = `noAutoSubmitStrikes:${hostname}`;
    const flagKey = `noAutoSubmit:${hostname}`; // noAutoSubmitKey() in content.js
    const d = await new Promise(r => chrome.storage.local.get([strikesKey, flagKey], r));
    if (d[flagKey]) return { flagged: true, created: false };
    const strikes = (d[strikesKey] || 0) + 1;
    if (strikes < 2) {
      await new Promise(r => chrome.storage.local.set({ [strikesKey]: strikes }, r));
      return { flagged: false, created: false };
    }
    await new Promise(r => chrome.storage.local.set({ [flagKey]: true }, r));
    return { flagged: true, created: true };
  });
}

// ── Background sync polling ───────────────────────────────────────────────────

const API_URL            = CONFIG.API_URL;
const S3_PUBLIC_BASE_URL = (CONFIG.S3_PUBLIC_BASE_URL || '').replace(/\/+$/, '');
const ALARM_NAME         = 'otpilot-sync-poll';
const POLL_MINUTES       = 5;

// ── Domain favicon resolution + local cache ───────────────────────────────────

const ICON_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const ICON_NONE_TTL_MS = 24 * 60 * 60 * 1000;

// Mirror of the backend's domain normalization (api/src/routes/icons.rs).
function normalizeIconDomain(input) {
  if (!input) return null;
  let d = String(input).trim().toLowerCase()
    .replace(/^\*\./, '').replace(/^https?:\/\//, '').replace(/^www\./, '');
  d = d.split('/')[0].split(':')[0].replace(/\.+$/, '');
  if (!d || d.length > 253 || !d.includes('.')) return null;
  if (!/^[a-z0-9.-]+$/.test(d)) return null;
  return d;
}

// ArrayBuffer → data URL, without FileReader (unavailable in service workers).
function bytesToDataUrl(buf, contentType) {
  const bytes = new Uint8Array(buf);
  let bin = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return `data:${contentType || 'image/png'};base64,${btoa(bin)}`;
}

// Icons are asked in small batches, a few at a time, each stored as it lands:
// the API only looks at the first 50 domains of a request and fetches them one
// by one, and an import or a restore brings hundreds. One queue for every
// caller, here in the worker, so it goes on with the popup closed; what a
// stopped worker didn't get to isn't cached, so the next popup asks for it.
const ICON_BATCH = 10;
const ICON_PARALLEL = 3;
const ICON_API_FAILURES = 3; // errors in a row: the API is down, left alone a while
// Slow isn't down: a request out of time is asked again in halves, ahead of
// the rest, up to ICON_SLOW_TRIES per domain. This many in a row, with no
// answer between them, is down too.
const ICON_SLOW_TRIES = 5;
const ICON_SLOW_IN_A_ROW = 12;
// (An object so tests can shorten them.)
const ICON_TIMING = {
  // A worker is stopped when an answer takes 30 s: given up on before that.
  // The server goes on fetching, so the retry finds what it got.
  timeout: 25_000,
  retryAfter: [2000, 8000],   // pending or failed: then given up on…
  giveUpFor: 5 * 60_000,      // …for this long
  downFor: 60_000,            // the API, after it looked down
};

// Per domain returns one of:
//   { url }     → download these bytes
//   { none:true}→ authoritative "no icon" (safe to negative-cache)
//   {}          → unknown/pending → retry (do NOT negative-cache)
// /icons/resolve is public, so we always call it (icons work for free /
// not-signed-in users too); the Bearer token is attached only when present.
// Null when the API didn't answer, 'slow' when not in time.
async function askIconApi(domains, hints) {
  let token = null;
  try { token = await SupabaseAuth.getAccessToken(); } catch { /* not signed in */ }
  try {
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetch(`${API_URL}/icons/resolve`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ domains, hints }),
      signal: AbortSignal.timeout(ICON_TIMING.timeout),
    });
    if (!res.ok) return null;
    const data = await res.json();
    const out = {};
    for (const d of domains) {
      const r = data[d];
      if (r && r.status === 'ok' && r.url) out[d] = { url: r.url };
      else if (r && r.status === 'none') out[d] = { none: true };
      else out[d] = {}; // pending / missing → retry later
    }
    return out;
  } catch (e) { return e?.name === 'TimeoutError' ? 'slow' : null; }
}

// Without the API: a deterministic CDN guess (a 404 there is only "unknown", so
// it must not be cached as authoritative "none").
const guessIconUrls = domains => Object.fromEntries(domains.map(d =>
  [d, S3_PUBLIC_BASE_URL ? { url: `${S3_PUBLIC_BASE_URL}/icons/${d}.png` } : {}]));

// Every change to `iconCache` is a read-modify-write of the whole object, run
// one at a time here (`fn(cache)` edits it, returns true to save), so one
// writer never puts back entries another just removed.
let _iconCacheQueue = Promise.resolve();
function updateIconCache(fn) {
  const run = _iconCacheQueue.then(async () => {
    const { iconCache = {} } = await chrome.storage.local.get('iconCache');
    if (fn(iconCache)) await chrome.storage.local.set({ iconCache });
  });
  _iconCacheQueue = run.catch(() => {});
  return run;
}

const _iconJobs = new Map();   // domain → { hint, tries, notBefore, done, resolve }
let _iconQueue = [];           // domains waiting, in the order they're asked
const _iconGivenUp = new Map(); // domain → until when
let _iconRun = null, _iconWake = () => {};
let _iconFailures = 0, _iconSlowInRow = 0, _iconSize = ICON_BATCH, _iconDownUntil = 0;

function queueIcon(domain, hint) {
  let job = _iconJobs.get(domain);
  if (!job) {
    job = { hint: null, tries: 0, slow: 0, size: ICON_BATCH, notBefore: 0 };
    job.done = new Promise(resolve => { job.resolve = resolve; });
    _iconJobs.set(domain, job);
    _iconQueue.push(domain);
  }
  if (hint && hint !== job.hint) Object.assign(job, { hint, notBefore: 0 });
  return job;
}

function endIconJob(domain, job, entry) {
  if (_iconJobs.get(domain) === job) _iconJobs.delete(domain);
  job.resolve(entry);
}

function runIconQueue() {
  _iconWake();
  _iconRun ??= (async () => {
    // Nothing else may be keeping the worker up (the popup closed).
    const alive = setInterval(() => chrome.runtime.getPlatformInfo(), 20_000);
    const running = new Set();
    _iconFailures = 0;
    _iconSlowInRow = 0;
    _iconSize = ICON_BATCH;
    while (_iconQueue.length || running.size) {
      while (running.size < ICON_PARALLEL) {
        const now = Date.now();
        const ready = _iconQueue.filter(d => _iconJobs.get(d).notBefore <= now);
        // What was slow stays in smaller requests; so does the run meanwhile.
        const batch = ready.slice(0, Math.min(_iconSize, _iconJobs.get(ready[0])?.size ?? ICON_BATCH));
        if (!batch.length) break;
        const taken = new Set(batch);
        _iconQueue = _iconQueue.filter(d => !taken.has(d));
        const run = runIconBatch(batch).catch(() => batch.forEach(d => _iconJobs.has(d) && endIconJob(d, _iconJobs.get(d))))
          .finally(() => running.delete(run));
        running.add(run);
      }
      // Until a batch ends, a retry is due or more is asked for.
      const waits = [...running, new Promise(resolve => { _iconWake = resolve; })];
      let timer;
      if (_iconQueue.length && running.size < ICON_PARALLEL) {
        const next = Math.min(..._iconQueue.map(d => _iconJobs.get(d).notBefore));
        waits.push(new Promise(resolve => { timer = setTimeout(resolve, Math.max(0, next - Date.now())); }));
      }
      if (_iconQueue.length || running.size) await Promise.race(waits);
      clearTimeout(timer);
    }
    clearInterval(alive);
  })().finally(() => {
    _iconRun = null;
    // Asked between the last look at the queue and here.
    if (_iconQueue.length) runIconQueue();
  });
}

async function runIconBatch(batch) {
  const jobs = batch.map(d => [d, _iconJobs.get(d)]);
  const sent = new Map(jobs.map(([d, job]) => [d, job.hint]));
  const hints = Object.fromEntries(jobs.filter(([, job]) => job.hint).map(([d, job]) => [d, job.hint]));
  const down = () => Date.now() < _iconDownUntil;
  let resolved = down() ? guessIconUrls(batch) : await askIconApi(batch, hints);
  let slow = false;
  if (resolved === 'slow') {
    slow = true;
    resolved = {};
    _iconSize = Math.max(1, Math.floor(batch.length / 2));
    if (++_iconSlowInRow >= ICON_SLOW_IN_A_ROW) _iconDownUntil = Date.now() + ICON_TIMING.downFor;
  } else if (resolved === null) {
    if (++_iconFailures >= ICON_API_FAILURES) _iconDownUntil = Date.now() + ICON_TIMING.downFor;
    resolved = guessIconUrls(batch);
  } else if (!down()) {
    _iconFailures = 0;
    _iconSlowInRow = 0;
    _iconSize = Math.min(ICON_BATCH, _iconSize * 2);
  }

  const now = Date.now();
  const entries = new Map();
  await Promise.all(jobs.map(async ([d]) => {
    const info = resolved[d] || {};
    if (info.none) { entries.set(d, { dataUrl: null, fetchedAt: now }); return; }
    if (!info.url) return;
    try {
      const r = await fetch(info.url, { signal: AbortSignal.timeout(ICON_TIMING.timeout) });
      // non-ok (e.g. 404 on a CDN guess) → leave uncached so it retries later
      if (r.ok) entries.set(d, { dataUrl: bytesToDataUrl(await r.arrayBuffer(), r.headers.get('content-type') || 'image/png'), fetchedAt: now });
    } catch { /* transient — leave uncached to retry */ }
  }));

  // One write per batch, against the cache as it is now. A job pruned
  // meanwhile (its account is gone) writes nothing.
  await updateIconCache(cache => {
    let changed = false;
    for (const [d, job] of jobs) {
      if (_iconJobs.get(d) !== job || !entries.has(d)) continue;
      cache[d] = entries.get(d);
      changed = true;
    }
    return changed;
  });

  const again = [];
  for (const [d, job] of jobs) {
    if (_iconJobs.get(d) !== job) continue;
    const entry = entries.get(d);
    // The page said where its icon is while the server was looking without it.
    if (job.hint !== sent.get(d) && !entry?.dataUrl) { _iconQueue.push(d); continue; }
    if (entry) { _iconGivenUp.delete(d); endIconJob(d, job, entry); continue; }
    // Down: not given up on, asked by a later request once it's back.
    if (down()) { endIconJob(d, job); continue; }
    if (slow && ++job.slow < ICON_SLOW_TRIES) {
      job.size = _iconSize;
      again.push(d);
    } else if (!slow && job.tries < ICON_TIMING.retryAfter.length) {
      job.notBefore = Date.now() + ICON_TIMING.retryAfter[job.tries++];
      _iconQueue.push(d);
    } else {
      _iconGivenUp.set(d, Date.now() + ICON_TIMING.giveUpFor);
      endIconJob(d, job);
    }
  }
  // Ahead of those not asked yet.
  _iconQueue.unshift(...again);
}

// The icon domains of the vault as it is now, shared items included; null when
// it can't be read.
async function vaultIconDomains() {
  try {
    const key = await VaultKeys.getKey();
    if (!key) return null;
    return (await Agents.vaultItems(key))
      .flatMap(item => [normalizeIconDomain(item.iconDomain), normalizeIconDomain(item.urls?.[0])])
      .filter(Boolean);
  } catch { return null; }
}

// Evicts what's no longer in the account set. The caller's list may be older
// than the vault (another window added accounts since it was read): the vault
// as it is now has the last word, and only what existed before it was read can
// go — never what a newer request queued meanwhile. What was on its way then
// may land while it's read: evicted as well.
async function pruneIcons(domains) {
  const listed = new Set(domains);
  const { iconCache = {} } = await chrome.storage.local.get('iconCache');
  const cached = Object.keys(iconCache).filter(d => !listed.has(d));
  const jobs = [..._iconJobs].filter(([d]) => !listed.has(d));
  if (!cached.length && !jobs.length) return;
  const current = await vaultIconDomains();
  if (!current) return;
  const keep = new Set(current);
  // Asked before the next line cancels them, and still those jobs (not newer).
  const wasOnItsWay = jobs.filter(([d, job]) => !keep.has(d) && (!_iconJobs.has(d) || _iconJobs.get(d) === job)).map(([d]) => d);
  const gone = new Set(jobs.filter(([d, job]) => !keep.has(d) && _iconJobs.get(d) === job).map(([d, job]) => {
    endIconJob(d, job);
    return d;
  }));
  _iconQueue = _iconQueue.filter(d => !gone.has(d));
  await updateIconCache(cache => {
    const old = [...cached.filter(d => !keep.has(d)), ...wasOnItsWay].filter(d => d in cache);
    for (const d of old) delete cache[d];
    return old.length > 0;
  });
}

// Resolves and caches the icons of `rawDomains` (in that order: what's on
// screen first). `prune` is set when they are the full current account set
// (popup), so stale iconCache entries for deleted accounts can be evicted. It
// must NOT be set for single-domain calls (e.g. enrollment) or they'd wipe the
// rest of the cache. Returns { domain: entry } of what this call waited for.
async function handleResolveIcons(rawDomains, hints, prune) {
  const domains = [...new Set(rawDomains.map(normalizeIconDomain).filter(Boolean))];
  if (!domains.length) return {};

  if (prune) await pruneIcons(domains);

  const { iconCache = {} } = await chrome.storage.local.get('iconCache');

  // Remap hints onto normalized domains.
  const normHints = {};
  for (const [k, v] of Object.entries(hints || {})) {
    const nd = normalizeIconDomain(k);
    if (nd && v) normHints[nd] = v;
  }

  // A "no icon" answer is kept for less time than an icon, and asked again
  // right away when the page itself says where its icon is (a hint): the
  // server's blind fetch may have been blocked where the page's link works.
  const now = Date.now();
  const need = domains.filter(d => {
    if (!normHints[d] && _iconGivenUp.get(d) > now) return false;
    const e = iconCache[d];
    if (!e) return true;
    if (!e.dataUrl) return !!normHints[d] || (now - e.fetchedAt) > ICON_NONE_TTL_MS;
    return (now - e.fetchedAt) > ICON_TTL_MS;
  });
  if (!need.length) return {};

  const jobs = need.map(d => [d, queueIcon(d, normHints[d])]);
  // The latest request's order goes first (what it has on screen).
  const asked = new Set(need);
  // (What was out of time stays ahead of it.)
  const late = _iconQueue.filter(d => _iconJobs.get(d).slow);
  _iconQueue = [...late, ...need.filter(d => _iconQueue.includes(d) && !late.includes(d)), ..._iconQueue.filter(d => !asked.has(d) && !late.includes(d))];
  runIconQueue();

  const updated = {};
  for (const [d, job] of jobs) {
    const entry = await job.done;
    if (entry) updated[d] = entry;
  }
  return updated;
}


// ── Notices: team invitations, "added to a collection", "shared with you" ──
// Counted on the toolbar badge (no system notifications); the popup lists
// them under the header's bell. Refreshed on the poll alarm, at startup, on
// sign-in and whenever the popup asks (it opens, or acted on one).
// The signed-in account (read from storage, so it's current whatever order
// the storage events arrive in): an answer for an account that's no longer
// signed in is dropped instead of showing its count.
const noticesAccount = async () => (await SupabaseAuth.getSession().catch(() => null))?.user?.id ?? null;

// Refreshes are numbered: one overtaken by a newer one sets no badge.
let noticesSeq = 0;
let popupUnanswered = false; // an overtaken refresh had nothing to give the popup
// `early`: given the invitations and notices with the last count of sign-ins
// needing help (null: keep what's shown), without waiting for the agents' list;
// what it says is then sent to the popup (`noticesChanged`).
async function refreshNotices(checkActivity = false, early = null) {
  const turn = ++noticesSeq;
  const latest = () => turn === noticesSeq;
  const account = await noticesAccount();
  let data = { invites: [], notices: [] };
  try {
    const token = await SupabaseAuth.getAccessToken();
    if (token) {
      const res = await fetch(`${API_URL}/notifications`, { headers: { Authorization: `Bearer ${token}` } });
      if (!res.ok) return null; // keep the badge as it was
      data = await res.json();
    }
  } catch { return null; } // offline
  if ((await noticesAccount()) !== account) return null;
  const agentsWaiting = (data.agents?.pending || 0) + (data.agents?.requests || 0);
  const notices = (data.invites?.length || 0) + (data.notices?.length || 0) + agentsWaiting;
  const withHelp = help => (help ? { ...data, agents: { pending: 0, requests: 0, ...data.agents, help } } : data);
  const badge = async help => {
    if (!latest()) return;
    const n = notices + help;
    await chrome.action.setBadgeText({ text: n ? String(Math.min(n, 99)) : '' });
    if (n) await chrome.action.setBadgeBackgroundColor({ color: '#0284c7' });
  };
  let { agentsKnown } = await chrome.storage.local.get('agentsKnown');
  const hasAgents = !!account && (agentsWaiting > 0 || agentsKnown !== false);
  // Sign-ins that need the user (loginActivity.js) are counted too. The badge
  // and the popup first, with the last count of those: invitations don't wait
  // for the agents' list. If that list fails, the last count stays.
  let help = hasAgents ? await LoginActivity.count(account) : 0;
  await badge(help);
  const before = help;
  if (early) {
    if (!latest()) popupUnanswered = true;
    early(latest() ? withHelp(help) : null);
  }
  // Not known yet (an update, a new sign-in): asked once, so an account with
  // agents gets the faster check without opening the Agents view first.
  // One GET /agents and one reading of its uses per refresh, for all that follows.
  let listed = null;
  if (hasAgents) {
    const seq = ++agentsSeq;
    const list = await Agents.list({ signal: AbortSignal.timeout(10_000) }).catch(() => null);
    if ((await noticesAccount()) !== account) return null;
    if (list) {
      if (agentsKnown === undefined) agentsKnown = (list.agents || []).length > 0;
      const cases = await LoginActivity.sync(list, account);
      listed = { account, seq, data: list, help: cases };
      help = cases.length;
    }
  }
  if ((await noticesAccount()) !== account) return null;
  await badge(help);
  // To an open popup, only what its own answer didn't say.
  if (latest() && account && (popupUnanswered || help !== before)) {
    popupUnanswered = false;
    chrome.runtime.sendMessage({ action: 'noticesChanged', data: withHelp(help) }).catch(() => {});
  }
  // An AI agent is waiting for an answer: check every 30 s (the shortest
  // alarm) instead of every poll, until nothing waits. With agents connected,
  // every minute (a request then shows its card soon, not at the next
  // 5-minute poll). (Signed out: neither — the next sign-in refreshes.)
  if (account && (agentsWaiting || agentsKnown)) chrome.alarms.create(AGENTS_ALARM, { periodInMinutes: agentsWaiting ? 0.5 : 1 });
  else chrome.alarms.clear(AGENTS_ALARM);
  // A list that failed announces nothing (and takes no card away).
  if (listed && (agentsWaiting || (checkActivity && agentsKnown))) announceWaitingAgents(listed);
  else if (!account || !agentsKnown) dropAgentsCard();
  return withHelp(help);
}

// An agent waiting for the user (one to approve, or a request): a card on
// the page in front of them (content.js showAgentsNotice), like "Unlock
// OTPilot", once per agent / request. Its button opens the popup on what
// waits; no window opens on its own. When the active tab can't show it (a
// chrome:// page, the store, a PDF), the next page they switch to does.
// The card names nothing (the page can read it). Closed, or once nothing
// waits, only the toolbar badge stays.
const AGENTS_CARD = 'agentsCard'; // session: { ids: [announced], tabId, pending }
// Each list asked for is numbered: one asked for before the last one
// announced from is dropped (it could forget a request already announced).
// `listed`: { account, seq, data, help } a refresh already has.
let agentsSeq = 0, announcedSeq = 0;
function announceWaitingAgents(listed) {
  return navigator.locks.request('otpilot-agents-announce', async () => {
    const account = await noticesAccount();
    if (!account) return;
    if (listed && listed.account !== account) return;
    const seq = listed ? listed.seq : ++agentsSeq;
    let data = listed?.data;
    try { data ||= await Agents.list({ signal: AbortSignal.timeout(10_000) }); } catch { return; }
    if (seq < announcedSeq) return;
    announcedSeq = seq;
    if (await noticesAccount() !== account) return;
    const pending = (data.agents || []).filter(a => a.status === 'pending');
    const requests = data.requests || [];
    const approvals = [...pending.map(a => `a:${a.id}`), ...requests.map(r => `r:${r.id}`)];
    const help = listed ? listed.help : await LoginActivity.sync(data, account);
    const ids = [...approvals, ...help.map(c => c.id)];
    const { [AGENTS_CARD]: st = {} } = await chrome.storage.session.get(AGENTS_CARD);
    const known = st.account === account ? (st.ids || []).filter(id => ids.includes(id)) : [];
    if (!ids.length) { await dropAgentsCard(st); return; }
    // Keep approval priority on every poll until all approvals are resolved.
    // (`activity`, content.js's name for it: the card about sign-ins.)
    // A sign-in that needs help gets one card (`carded`, kept with the case),
    // marked only once it actually reached a tab.
    const activity = approvals.length === 0;
    const eligible = activity ? help.map(c => c.id) : approvals;
    const carded = new Set(help.filter(c => c.carded).map(c => c.id));
    const fresh = eligible.filter(id => !known.includes(id) && !carded.has(id));
    const previousTab = st.account === account && st.visible?.some(id => eligible.includes(id)) ? st.tabId : null;
    if (!fresh.length) {
      const tabId = previousTab;
      if (tabId == null && st.tabId != null) chrome.tabs.sendMessage(st.tabId, { action: 'agentsNoticeClear' }, { frameId: 0 }).catch(() => {});
      await chrome.storage.session.set({ [AGENTS_CARD]: { ...st, account, tabId, ids: known, pending: false } });
      return;
    }
    // An open Agents approval window shows the new request.
    if (!activity) chrome.runtime.sendMessage({ action: 'agentsShow' }).catch(() => {});
    // Fixed texts, whatever waits: the card is in the page.
    const text = activity ? 'An AI agent needs your help to sign in. See how in OTPilot.' : 'Something from your AI agents is waiting for you.';
    const tabId = await showAgentsCard(text, activity);
    if (activity && tabId != null) await LoginActivity.carded(account, help.filter(c => fresh.includes(c.id)).map(c => c.key));
    // One card at a time: the one on an earlier tab goes, so none is left
    // behind saying something waits once it's answered.
    if (st.tabId != null && (tabId == null ? previousTab == null : st.tabId !== tabId)) {
      chrome.tabs.sendMessage(st.tabId, { action: 'agentsNoticeClear' }, { frameId: 0 }).catch(() => {});
    }
    await chrome.storage.session.set({ [AGENTS_CARD]: tabId == null
      ? { account, ids: known, visible: previousTab == null ? [] : st.visible || [], tabId: previousTab ?? null, pending: true }
      : { account, ids: [...known, ...fresh], visible: fresh, tabId, pending: false } });
  });
}

// The card on the active tab's page: its id, or null when that page can't
// show it.
async function showAgentsCard(text, activity) {
  let tab;
  try { [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true }); } catch { return null; }
  if (!tab?.id || !/^https?:/.test(tab.url || '')) return null;
  const res = await chrome.tabs.sendMessage(tab.id, { action: 'agentsNotice', text, activity }, { frameId: 0 }).catch(() => null);
  return res?.ok ? tab.id : null;
}

// Nothing waits any more: the card goes from the page that shows it.
async function dropAgentsCard(st) {
  if (!st) ({ [AGENTS_CARD]: st } = await chrome.storage.session.get(AGENTS_CARD));
  if (!st || (!st.ids?.length && st.tabId == null && !st.pending)) return;
  if (st.tabId != null) chrome.tabs.sendMessage(st.tabId, { action: 'agentsNoticeClear' }, { frameId: 0 }).catch(() => {});
  await chrome.storage.session.set({ [AGENTS_CARD]: { ids: [] } });
}

// A card that found no page to show on: tried again on the next one.
async function retryAgentsCard() {
  const { [AGENTS_CARD]: st } = await chrome.storage.session.get(AGENTS_CARD);
  if (st?.pending) announceWaitingAgents();
}
chrome.tabs.onActivated.addListener(() => { retryAgentsCard(); });
chrome.tabs.onUpdated.addListener((_id, info, tab) => { if (info.status === 'complete' && tab.active) retryAgentsCard(); });

// The card's button (a real click, checked in content.js): the popup opens
// on what waits (popup.js reads `agentsOpen`). Where the popup can't be
// opened from here (older Chrome, no focused window), the Agents view in a
// window instead.
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.action !== 'agentsReview') return;
  if (!sender.tab || sender.frameId !== 0) { sendResponse(null); return; }
  openAgentsPopup(sender.tab.windowId, msg.activity === true).then(() => sendResponse({ ok: true }), () => sendResponse({ ok: false }));
  return true;
});

async function openAgentsPopup(windowId, activity = false) {
  await chrome.storage.session.set({ agentsOpen: Date.now(), agentsOpenHelp: activity });
  try {
    await chrome.action.openPopup(windowId != null ? { windowId } : undefined);
    return;
  } catch { /* fall back to a window */ }
  await chrome.windows.create({ url: chrome.runtime.getURL(`popup.html?view=agents&${activity ? 'help=1' : 'window=1'}`), type: 'popup', width: 620, height: 640, focused: true });
}

const AGENTS_ALARM = 'otpilot-agents-waiting';
chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name === AGENTS_ALARM) refreshNotices(true);
});

// AI agents' copies follow the vault on the poll alarm too — also for Free
// vaults, which don't sync (needs a session and an unlocked vault).
async function refreshAgentCopies() {
  try {
    if (!(await SupabaseAuth.getSession())) return;
    if ((await VaultLock.state()) !== 'unlocked') return;
    const key = await VaultKeys.getKey();
    if (key) await Agents.syncCopies(key);
  } catch { /* offline */ }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.action !== 'refreshNotices') return;
  if (!fromExtensionPage(sender)) { sendResponse(null); return; }
  let answered = false;
  const answer = data => { if (!answered) { answered = true; sendResponse(data); } };
  refreshNotices(false, answer).then(() => answer(null), () => answer(null));
  return true;
});

// Signing in shows the count; signing out clears it. A token refresh also
// rewrites the session, so only its appearing or going away counts.
chrome.storage.onChanged.addListener((changes, area) => {
  const c = changes.cloudSession;
  if (area !== 'local' || !c || !!c.oldValue === !!c.newValue) return;
  // Whether the account has agents is learnt again for the next one.
  chrome.storage.local.remove('agentsKnown');
  if (c.newValue) refreshNotices();
  else { chrome.action.setBadgeText({ text: '' }); chrome.alarms.clear(AGENTS_ALARM); dropAgentsCard(); }
});

// ── Unlocking the web dashboard ──────────────────────────────────────────────
// The dashboard (CONFIG.DASHBOARD_URL, and only it: manifest
// externally_connectable plus the origin check below) can ask for the vault
// key and the team private key, so the user doesn't paste their recovery key
// there. Nothing is handed over without a click in an extension window that
// names the account (dashboardUnlock.html, which can unlock the vault too),
// only to a dashboard showing the account this extension is signed in to, and
// only with sync on (the dashboard reads the synced vault). One request at a
// time; a new one replaces it.
const DASHBOARD_ORIGIN = (() => { try { return new URL(CONFIG.DASHBOARD_URL).origin; } catch { return null; } })();
const DASHBOARD_UNLOCK_TTL = 2 * 60 * 1000;
let _dashboardUnlock = null; // { id, userId, signInId, email, windowId, resolve, timer }

// Ends `req` with `answer` — only while it's still the open request, so an
// answer can never reach a request that replaced it.
function endDashboardUnlock(req, answer) {
  if (!req || _dashboardUnlock !== req) return false;
  _dashboardUnlock = null;
  clearTimeout(req.timer);
  req.resolve(answer);
  if (req.windowId != null) chrome.windows.remove(req.windowId).catch(() => {});
  return true;
}

// Sync on, for the vault's owner: the only one handed its keys. `verified`
// false lets one not checked yet through to the window, where it can unlock.
async function syncOn(verified = true) {
  const standing = await CloudSync.settledStanding();
  return standing === 'mine' || (!verified && standing === 'unverified');
}

// 'same' | 'other' | 'signed-out': the account the dashboard shows vs this one's.
// Read from storage, not SupabaseAuth's cache: this worker's copy outlives a
// sign-out done in the popup.
async function dashboardAccount(userId) {
  const { cloudSession: session } = await chrome.storage.local.get('cloudSession');
  if (!session?.user?.id) return { account: 'signed-out' };
  return { account: typeof userId === 'string' && session.user.id === userId ? 'same' : 'other', session };
}

async function requestDashboardUnlock(userId) {
  const { account, session } = await dashboardAccount(userId);
  if (account !== 'same') return { ok: false, error: account };
  if (!(await syncOn(false))) return { ok: false, error: 'no-sync' };
  endDashboardUnlock(_dashboardUnlock, { ok: false, error: 'superseded' });
  const req = { id: crypto.randomUUID(), userId, signInId: session.signInId, email: session.user.email || '', windowId: null };
  const answer = new Promise(resolve => { req.resolve = resolve; });
  req.timer = setTimeout(() => endDashboardUnlock(req, { ok: false, error: 'expired' }), DASHBOARD_UNLOCK_TTL);
  _dashboardUnlock = req;
  const { id } = req;
  try {
    const win = await chrome.windows.create({
      url: chrome.runtime.getURL(`dashboardUnlock.html?id=${id}`), type: 'popup', width: 400, height: 360, focused: true,
    });
    // Answered or replaced while the window was opening: it has nothing to ask.
    if (_dashboardUnlock === req) req.windowId = win.id;
    else chrome.windows.remove(win.id).catch(() => {});
  } catch {
    endDashboardUnlock(req, { ok: false, error: 'failed' });
  }
  return answer;
}

// The approval window: what to show (null once the request is gone). Also its
// keepalive: it asks every 20 s, so the worker isn't stopped while it waits.
async function dashboardUnlockInfo(id) {
  const req = _dashboardUnlock;
  if (!req || req.id !== id) return null;
  return { email: req.email, site: new URL(DASHBOARD_ORIGIN).host, state: await VaultLock.state() };
}

async function answerDashboardUnlock(id, allow) {
  const req = _dashboardUnlock;
  if (!req || req.id !== id) return { ok: false, error: 'gone' };
  if (!allow) { endDashboardUnlock(req, { ok: false, error: 'denied' }); return { ok: true }; }
  if ((await VaultLock.state()) !== 'unlocked') return { ok: false, error: 'locked' };
  // Signed out, switched account or sync turned off (a remote disconnect)
  // while the window was open.
  const account = (await dashboardAccount(req.userId)).account;
  if (account !== 'same') return endDashboardUnlock(req, { ok: false, error: account }) ? { ok: true } : { ok: false, error: 'gone' };
  if (!(await syncOn())) return endDashboardUnlock(req, { ok: false, error: 'no-sync' }) ? { ok: true } : { ok: false, error: 'gone' };
  const vaultKey = await VaultKeys.getKey();
  if (!vaultKey) return { ok: false, error: 'locked' };
  const teamKey = await TeamKeys.exportPrivJwk().catch(() => null);
  const answer = teamKey ? { ok: true, vaultKey, teamKey } : { ok: false, error: 'no-team-key' };
  // Getting the keys took a while: the last word, on the sign-in that asked,
  // the vault's owner and the key itself, under the lock that changes them (not
  // held above: exportPrivJwk takes it).
  const ended = await navigator.locks.request('otpilot-vault', async () => {
    const d = await chrome.storage.local.get(['cloudSession', 'vaultOwner', 'syncEnabled', 'syncKey']);
    const current = await VaultKeys.getKey();
    const user = d.cloudSession?.user?.id;
    const refused = !user ? 'signed-out'
      : user !== req.userId ? 'other'
      : d.cloudSession.signInId !== req.signInId ? 'denied'
      : d.vaultOwner?.user !== req.userId || !(d.syncEnabled || d.syncKey) ? 'no-sync'
      : current !== vaultKey ? 'locked' : null;
    // The keys go to this request only; one that replaced it meanwhile gets nothing.
    return endDashboardUnlock(req, refused ? { ok: false, error: refused } : answer) && { keys: !refused && !!teamKey };
  });
  if (!ended) return { ok: false, error: 'gone' };
  if (ended.keys) await VaultLock.touch();
  return { ok: true };
}

chrome.runtime.onMessageExternal.addListener((msg, sender, sendResponse) => {
  // The dashboard's own top-level page only.
  if (!DASHBOARD_ORIGIN || sender.origin !== DASHBOARD_ORIGIN || !sender.tab || sender.frameId !== 0) return;
  if (msg?.action === 'hello') {
    dashboardAccount(msg.userId).then(({ account }) => sendResponse({ ok: true, account }));
    return true;
  }
  if (msg?.action === 'unlockVault') {
    requestDashboardUnlock(msg.userId).then(sendResponse, () => sendResponse({ ok: false, error: 'failed' }));
    return true;
  }
  // The connect page claimed an agent's pairing: it waits for approval now,
  // so the card shows at once instead of at the next check.
  if (msg?.action === 'agentsCheck') {
    refreshNotices().then(() => sendResponse({ ok: true }), () => sendResponse({ ok: false }));
    return true;
  }
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.action !== 'dashboardUnlockInfo' && msg.action !== 'dashboardUnlockAnswer') return;
  if (!fromExtensionPage(sender)) { sendResponse(null); return; }
  const run = msg.action === 'dashboardUnlockInfo'
    ? dashboardUnlockInfo(msg.id)
    : answerDashboardUnlock(msg.id, msg.allow === true);
  run.then(sendResponse, () => sendResponse(null));
  return true;
});

// Closing the window says no.
chrome.windows.onRemoved.addListener(windowId => {
  if (_dashboardUnlock?.windowId === windowId) endDashboardUnlock(_dashboardUnlock, { ok: false, error: 'denied' });
});

// Inactivity auto-lock: VaultLock.state() locks the vault once its deadline
// passes. It also runs on every read of the state, so this alarm only covers
// the case where nothing asks for a while.
const AUTOLOCK_ALARM = 'otpilot-autolock';

// ── Uninstall survey ──────────────────────────────────────────────────────────
// Chrome opens this page right after the extension is removed (nothing of the
// extension runs then): the web's short, anonymous "why did you leave?" form.
// Only the version, the plan and when it was installed go along — nothing
// that identifies the user: the install date (the day only — the page turns
// it into days installed, so it's right whenever the removal happens). Kept
// current at install, startup and plan changes.
async function setUninstallSurvey() {
  try {
    const { installedAt, userPlan = 'free' } = await chrome.storage.local.get(['installedAt', 'userPlan']);
    const q = new URLSearchParams({ v: chrome.runtime.getManifest().version, p: userPlan });
    // Unknown for installs from before this was recorded.
    if (installedAt) q.set('i', new Date(installedAt).toISOString().slice(0, 10));
    await chrome.runtime.setUninstallURL(`${CONFIG.DASHBOARD_URL}/goodbye?${q}`);
  } catch { /* best effort */ }
}

// A new install opens the welcome page (where OTPilot is, how to pin it) once:
// never on an update or a browser update, nor when something is already saved.
const HAS_DATA_KEYS = ['vaultKey', 'vaultKeyWrapped', 'vaultMeta', 'accounts', 'auth', 'syncKey', 'cloudSession'];

async function openWelcome(reason) {
  if (reason !== 'install') return;
  const stored = await chrome.storage.local.get(null);
  if (stored.welcomeShown || Object.keys(stored).some(k => HAS_DATA_KEYS.includes(k) || k.startsWith('vi:'))) return;
  await chrome.storage.local.set({ welcomeShown: true });
  await chrome.tabs.create({ url: chrome.runtime.getURL(`welcome.html`) });
}

chrome.runtime.onInstalled.addListener(async ({ reason }) => {
  if (reason === 'install') await chrome.storage.local.set({ installedAt: Date.now() });
  await openWelcome(reason).catch(() => {});
  if (reason === 'update') await forgetMissingIcons();
  setUninstallSurvey();
});

// A new version may come with a server that finds more icons: drop the cached
// "no icon" answers so they're asked again now, not after ICON_NONE_TTL_MS.
function forgetMissingIcons() {
  return updateIconCache(cache => {
    let changed = false;
    for (const [d, e] of Object.entries(cache)) {
      if (!e || !e.dataUrl) { delete cache[d]; changed = true; }
    }
    return changed;
  });
}
chrome.runtime.onStartup.addListener(setUninstallSurvey);
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.userPlan) setUninstallSurvey();
});

chrome.runtime.onInstalled.addListener(() => {
  chrome.alarms.create(ALARM_NAME, { periodInMinutes: POLL_MINUTES });
  chrome.alarms.create(AUTOLOCK_ALARM, { periodInMinutes: 1 });
});

chrome.runtime.onStartup.addListener(() => {
  refreshNotices();
  chrome.alarms.get(ALARM_NAME, alarm => {
    if (!alarm) chrome.alarms.create(ALARM_NAME, { periodInMinutes: POLL_MINUTES });
  });
  chrome.alarms.get(AUTOLOCK_ALARM, alarm => {
    if (!alarm) chrome.alarms.create(AUTOLOCK_ALARM, { periodInMinutes: 1 });
  });
});

chrome.alarms.onAlarm.addListener(alarm => {
  if (alarm.name !== AUTOLOCK_ALARM) return;
  VaultLock.state().catch(() => {});
  KeyTransfer.expire().catch(() => {}); // a code left behind by a closed popup
});

chrome.alarms.onAlarm.addListener(async alarm => {
  if (alarm.name !== ALARM_NAME) return;

  const session = await SupabaseAuth.getSession();
  if (!session) return;
  refreshNotices(); // every signed-in user, sync or not (invitees are often on Free)
  refreshAgentCopies();
  RecoveryCopy.run().catch(() => {}); // a copy to save or delete, popup closed

  // syncEnabled is the 2.0 flag; a v1 plaintext syncKey means the same until
  // CloudSync converts it into the vault key on the next popup open.
  const stored = await new Promise(r =>
    chrome.storage.local.get(['syncEnabled', 'syncKey', 'lastSyncedAt'], r)
  );
  if (!stored.syncEnabled && !stored.syncKey) return;
  if ((await CloudSync.standing()) === 'other') return;
  queueVaultSync(); // items: pushed and pulled here (unlocked vault only)

  try {
    const token = await SupabaseAuth.getAccessToken();
    if (!token) return;

    const res = await fetch(`${API_URL}/accounts`, {
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
    });
    if (!res.ok) return;
    const body = await res.json();
    if (!body) return;

    const serverUpdatedAt = body.updated_at;
    const lastSyncedAt    = stored.lastSyncedAt ?? null;
    if (lastSyncedAt !== null && serverUpdatedAt <= lastSyncedAt) return;

    chrome.runtime.sendMessage({ action: 'serverDataChanged' }).catch(() => {
      chrome.storage.local.set({ pendingServerSync: true });
    });
  } catch { /* offline */ }
});
