'use strict';

// Cloud sync for OTPilot.
// Accounts are AES-GCM encrypted client-side before upload.
// The server only ever sees ciphertext — the sync key never leaves this device
// unless the user explicitly copies it to set up a new device.

const CloudSync = (() => {
  const API_URL  = CONFIG.API_URL;
  // v1 stored the key in plaintext under `syncKey`, and its mere presence
  // meant "sync is set up". In 2.0 the key is the vault key (VaultKeys, which
  // can be wrapped by the master password) and `syncEnabled` is the flag.
  const LEGACY_KEY     = 'syncKey';
  const ENABLED        = 'syncEnabled';
  const SYNC_STATE     = 'vaultSyncState'; // VaultSync's progress (see vaultSync.js)
  const DEVICE_ID_KEY  = 'deviceId';
  // A "Start fresh" not finished yet (vaultSync.js): { id, user, key, stage }.
  const START_FRESH    = 'pendingStartFresh';
  // A "Start fresh" confirmed and not recorded yet: { id, user, generation,
  // signInId }. Every cancellation drops it and changes the generation, so one
  // chosen before the cancellation can't be registered after it either.
  const INTENT         = 'startFreshIntent';
  const GENERATION     = 'startFreshGeneration';
  // Whose vault this is: { user, email }, the account it syncs or last synced
  // with. Written in the same write that turns sync on; it outlives signing out
  // and turning sync off (only a device reset removes it).
  const OWNER          = 'vaultOwner';
  // What the check of a browser without an owner found, by user:
  // 'other' | 'doubt' | 'unreadable' (see verifyOwner).
  const CHECKED        = 'ownerCheck';
  const CHECKED_AT     = 'ownerCheckAt'; // { [user]: when it was last found 'unreadable' }
  // An 'unreadable' one isn't final: asked again after this, or on a click.
  const RECHECK_AFTER  = 10 * 60_000;
  // What one account's sync left here, forgotten when another account takes
  // the vault over (never `vaultRehome`, a move of local ids under way).
  const OWNERS_STATE = [SYNC_STATE, 'v1Export', 'lastSyncedAt', 'tombstones', 'localChangedAt',
    'restoreUnfinished', 'restoreUnreadable', 'sharesPublished', 'sharesWithMe', 'collectionsList',
    'teamPrivWrapped', 'teamPubB64', 'teamPrivJwk',
    // So nothing deleted while the vault was another's is taken from their agents.
    'agentsApproved', 'agentsPublished'];
  // Every change to it and its removal, so a cancellation is never undone.
  const markLock = fn => navigator.locks.request('otpilot-start-fresh', fn);

  // ── Device identity ────────────────────────────────────────────────────────

  async function getDeviceId() {
    return new Promise(r => chrome.storage.local.get(DEVICE_ID_KEY, d => {
      if (d[DEVICE_ID_KEY]) { r(d[DEVICE_ID_KEY]); return; }
      const id = crypto.randomUUID();
      chrome.storage.local.set({ [DEVICE_ID_KEY]: id }, () => r(id));
    }));
  }

  function parseDeviceInfo() {
    const ua = navigator.userAgent;
    let os = 'Unknown';
    if (/Windows/.test(ua))          os = 'Windows';
    else if (/Macintosh/.test(ua))   os = 'macOS';
    else if (/Linux/.test(ua))       os = 'Linux';
    else if (/Android/.test(ua))     os = 'Android';
    else if (/iPhone|iPad/.test(ua)) os = 'iOS';
    const edgeM   = ua.match(/Edg\/(\d+)/);
    const chromeM = ua.match(/Chrome\/(\d+)/);
    const browser = edgeM   ? `Edge ${edgeM[1]}`
                  : chromeM ? `Chrome ${chromeM[1]}`
                  : 'Unknown';
    return { name: `${browser} · ${os}`, os, browser };
  }

  async function getDevicePayload() {
    const device_id = await getDeviceId();
    const { name, os, browser } = parseDeviceInfo();
    return { device_id, name, os, browser };
  }

  // ── Whose vault ────────────────────────────────────────────────────────────

  // The signed-in account and sign-in, which an operation captures when it
  // starts and every one of its requests and writes is held to. Null signed out.
  async function currentAccount() {
    const { cloudSession } = await chrome.storage.local.get('cloudSession');
    const user = cloudSession?.user?.id;
    return user ? { user, signInId: cloudSession.signInId } : null;
  }

  const isAccount = (session, account) => !!account && session?.user?.id === account.user &&
    session.signInId === account.signInId;

  // `account` null: captured signed out, and it must still be.
  async function assertAccount(account) {
    const { cloudSession } = await chrome.storage.local.get('cloudSession');
    if (account ? !isAccount(cloudSession, account) : !!cloudSession) throw new Error('the account changed during sync');
  }

  const ownership = message => Object.assign(new Error(message), { ownership: true });
  const NOT_YOURS = "this browser's vault was last synced with another account";
  const WHY_NOT = {
    doubt: "OTPilot isn't sure this browser's vault is this account's. See Sync.",
    unreadable: "OTPilot couldn't check that this browser's vault is this account's. See Sync.",
  };
  // The refusal as this account would have it explained. Not checked at all
  // (no connection, a server error) says nothing about whose the vault is, and
  // isn't the Sync view's to ask about.
  async function notYours() {
    const { [CHECKED]: checked, cloudSession } = await chrome.storage.local.get([CHECKED, 'cloudSession']);
    const found = WHY_NOT[checked?.[cloudSession?.user?.id]];
    if (found) return ownership(found);
    return (await standing()) === 'other' ? ownership(NOT_YOURS)
      : new Error("OTPilot couldn't check whose this browser's vault is. Check your connection and try again.");
  }

  // What the signed-in account is to this browser's vault:
  //   'mine'       — sync is on and it's the vault's owner
  //   'other'      — the vault belongs to another account
  //   'unverified' — sync is on and nobody has shown it's theirs yet
  //   'off'        — sync isn't on (the owner, or a vault without one)
  // Only 'mine' syncs. What acts with sync off (Free: agents, team key) acts
  // on 'mine' and 'off'.
  async function standing() {
    const d = await chrome.storage.local.get([OWNER, CHECKED, ENABLED, LEGACY_KEY, 'cloudSession', ...TRACES]);
    const user = d.cloudSession?.user?.id;
    const enabled = !!(d[ENABLED] || d[LEGACY_KEY]);
    if (!user) return 'off';
    if (d[OWNER]) return d[OWNER].user !== user ? 'other' : enabled ? 'mine' : 'off';
    if (d[CHECKED]?.[user] === 'other') return 'other';
    // Off without an owner but with a sync's traces (turned off before anyone
    // was shown to own it): still nobody's to use.
    return enabled || traced(d) ? 'unverified' : 'off';
  }

  // What an earlier sync leaves behind.
  const TRACES = [SYNC_STATE, 'lastSyncedAt', 'v1Export'];
  const traced = d => TRACES.some(k => !!d[k]);

  // `standing`, after checking an unverified one. Offline or locked it stays so.
  async function settledStanding(key) {
    const now = await standing();
    if (now !== 'unverified') return now;
    try { await verifyOwner(key ?? await VaultKeys.getKey(), await currentAccount()); }
    catch { return now; }
    return standing();
  }

  // Whether this account may write to the server or be handed keys for this
  // vault, sync on or off.
  const mayAct = async key => ['mine', 'off'].includes(await settledStanding(key));

  // The same for AI agents' copies, which also work on a plan without sync:
  // there the server refuses (403) the listing that would settle whose an
  // unchecked vault is, so agents go on as before. Only that refusal: not a
  // saved plan, a server error or no connection, nor once a check found
  // something. It records nothing and allows nothing else.
  async function agentsMayAct(key) {
    const now = await standing();
    if (now !== 'unverified') return ['mine', 'off'].includes(now);
    const account = await currentAccount();
    const { [OWNER]: owner, [CHECKED]: checked } = await chrome.storage.local.get([OWNER, CHECKED]);
    try {
      return (await verifyOwner(key ?? await VaultKeys.getKey(), account)) === 'mine';
    } catch (e) {
      if (e.status !== 403 || owner || checked?.[account.user]) return false;
      try { await assertAccount(account); } catch { return false; }
      return true;
    }
  }

  const ownerOf = session => ({ user: session.user.id, email: session.user.email ?? '' });

  // Under 'otpilot-vault': writes `patch` only while `account` is signed in.
  function writeAs(account, patch) {
    return navigator.locks.request('otpilot-vault', async () => {
      await assertAccount(account);
      await chrome.storage.local.set(await patch());
    });
  }

  // Who a vault without a recorded owner (set up by an earlier version) belongs
  // to, asked before anything is written. Records the owner when `account` is
  // shown to be it ('mine'), else what was found. Throws when the server can't
  // be asked: nothing is adopted or turned off.
  // Callers at the same time share one check. `force`: the user asked, so an
  // 'unreadable' answer just given is asked again (and never shares a check
  // that may answer from what was found before).
  const _checking = new Map();
  function verifyOwner(key, account, { force = false } = {}) {
    if (!account) return Promise.reject(new Error('Not signed in'));
    const id = `${account.user} ${account.signInId} ${!!key} ${force}`;
    let run = _checking.get(id);
    if (!run) {
      run = checkOwner(key, account, force).finally(() => _checking.delete(id));
      _checking.set(id, run);
    }
    return run;
  }

  async function checkOwner(key, account, force) {
    const d = await chrome.storage.local.get([OWNER, CHECKED, CHECKED_AT, START_FRESH, 'restoreUnfinished',
      SYNC_STATE, 'lastSyncedAt', 'v1Export', 'cloudSession']);
    if (d[OWNER]) return d[OWNER].user === account.user ? 'mine' : 'other';
    // An unfinished "Start fresh" or restore says whose it was.
    const begun = d[START_FRESH]?.user ?? d.restoreUnfinished?.user;
    if (begun) {
      const email = d.cloudSession?.user?.id === begun ? d.cloudSession.user.email ?? '' : '';
      await navigator.locks.request('otpilot-vault', () => chrome.storage.local.set({ [OWNER]: { user: begun, email } }));
      return begun === account.user ? 'mine' : 'other';
    }
    const known = d[CHECKED]?.[account.user];
    if (known === 'other' || known === 'doubt') return known;
    const age = Date.now() - d[CHECKED_AT]?.[account.user];
    if (known === 'unreadable' && !force && age >= 0 && age < RECHECK_AFTER) return known;
    const state = d[SYNC_STATE];
    const synced = Object.entries(state?.synced ?? {});
    let verdict;
    if (synced.length) {
      // Ids are one account's only, and a deleted item keeps its own.
      const found = await serverIds(account, Math.max(0, Math.min(...synced.map(([, s]) => s.rev || 0)) - 1));
      const here = synced.filter(([id]) => found.has(id)).length;
      verdict = here === synced.length ? 'mine' : here ? 'doubt' : 'other';
    } else {
      if (!key) return 'unverified';
      const found = await checkKey(key);
      if (found.blob === true || found.items > found.unreadable) verdict = 'mine';
      else if (found.blob !== null || found.items) verdict = 'unreadable';
      else verdict = d.lastSyncedAt || d.v1Export || state?.pulled || state?.cursor > 0 ? 'doubt' : 'mine';
    }
    await writeAs(account, async () => {
      const { cloudSession, [CHECKED]: checked } = await chrome.storage.local.get(['cloudSession', CHECKED]);
      return verdict === 'mine'
        ? { [OWNER]: ownerOf(cloudSession), [CHECKED]: null }
        : {
          [CHECKED]: { ...checked, [account.user]: verdict },
          [CHECKED_AT]: { ...(await chrome.storage.local.get(CHECKED_AT))[CHECKED_AT], [account.user]: Date.now() },
        };
    });
    return verdict;
  }

  // The ids (deleted ones too) the account holds after revision `since`.
  async function serverIds(account, since) {
    const ids = new Set();
    for (let more = true; more;) {
      const res = await apiFetch(`/vault/items?since=${since}`, { asUser: account });
      if (!res.ok) throw Object.assign(new Error(`vault list ${res.status}`), { status: res.status });
      const body = await res.json();
      for (const item of body.items || []) ids.add(item.id);
      since = body.revision ?? since;
      more = !!body.more;
    }
    return ids;
  }

  // Before this vault is uploaded as `account` (a sync, the v1 blob): it must
  // be its owner. With sync off (sharing), a vault without one becomes its.
  async function claimForWrite(key, account) {
    await assertAccount(account);
    // Signed out: no request can go out anyway.
    if (!account) return;
    if ((await standing()) === 'other') throw await notYours();
    const d = await chrome.storage.local.get([OWNER, ENABLED, ...TRACES]);
    if (d[OWNER]) return;
    if (d[ENABLED] || traced(d)) {
      if ((await verifyOwner(key, account)) !== 'mine') throw await notYours();
      return;
    }
    await writeAs(account, async () => ({ [OWNER]: ownerOf((await chrome.storage.local.get('cloudSession')).cloudSession) }));
  }

  // "This is my account, keep syncing": only when this vault's key opens
  // something of it. The progress kept is that of the items it holds; the rest
  // go up as new.
  async function claimVault(key, account) {
    const found = await checkKey(key);
    if (!(found.blob === true || found.items > found.unreadable)) throw new Error("this vault's key opens nothing in this account");
    const ids = await serverIds(account, 0);
    await writeAs(account, async () => {
      const { cloudSession, [SYNC_STATE]: state } = await chrome.storage.local.get(['cloudSession', SYNC_STATE]);
      const synced = Object.fromEntries(Object.entries(state?.synced ?? {}).filter(([id]) => ids.has(id)));
      return {
        [OWNER]: ownerOf(cloudSession), [CHECKED]: null,
        ...(state ? { [SYNC_STATE]: { ...state, synced, cursor: 0 } } : {}),
      };
    });
  }

  // What the Sync view has to ask about, or null: { variant: 'other' | 'doubt'
  // | 'unreadable', user, email, owner: { user, email } | null }.
  async function ownerQuestion() {
    const d = await chrome.storage.local.get([OWNER, CHECKED, ENABLED, 'cloudSession']);
    const user = d.cloudSession?.user?.id;
    if (!user) return null;
    const now = await standing();
    const variant = now === 'other' ? 'other' : now === 'unverified' ? d[CHECKED]?.[user] : null;
    return variant ? { variant, user, email: d.cloudSession.user.email ?? '', owner: d[OWNER] ?? null } : null;
  }

  // Under 'otpilot-vault', as sync is turned on: what the write must carry.
  // Another account's vault is only turned on with `takeOver` (the account
  // the user confirmed it for), which also forgets what was the other's.
  async function turningOn(takeOver) {
    const d = await chrome.storage.local.get([OWNER, CHECKED, ENABLED, 'cloudSession', ...TRACES]);
    const { [OWNER]: owner, [CHECKED]: checked, [ENABLED]: enabled, cloudSession } = d;
    const user = cloudSession?.user?.id;
    if (!user) return {};
    const foreign = owner ? owner.user !== user : !!checked?.[user];
    if (foreign) {
      if (!isAccount(cloudSession, takeOver)) throw await notYours();
      const all = await chrome.storage.local.get(null);
      await chrome.storage.local.remove(Object.keys(all).filter(k => /^(sr|cr|cs):/.test(k)));
      await chrome.storage.session.remove(['shareKeys', 'collectionKeys', 'sharedKeysReady']);
      return { ...Object.fromEntries(OWNERS_STATE.map(k => [k, null])), [OWNER]: ownerOf(cloudSession), [CHECKED]: null };
    }
    // Without an owner, on or once on: that's verifyOwner's to settle.
    if (!owner && (enabled || traced(d))) {
      if (!enabled) throw ownership("couldn't check whose this browser's vault is. Check your connection and try again");
      return {};
    }
    return { [OWNER]: ownerOf(cloudSession), [CHECKED]: null };
  }

  // ── Shared keys (collections, shares) ─────────────────────────────────────
  // What's shared belongs to an account, not to the device: the session's keys
  // say whose they are, are written only while that account is signed in (under
  // the vault lock, which signing out's cleanup takes too: supabase.js), and
  // are read only by it.
  const KEYS_OF = 'sharedKeysOf';
  const KEY_MAPS = ['collectionKeys', 'shareKeys'];

  function cacheSharedKeys(account, name, add) {
    return navigator.locks.request('otpilot-vault', async () => {
      if (!(await VaultKeys.getKey())) throw new Error('vault is locked');
      await assertAccount(account);
      const user = account?.user ?? null;
      const d = await chrome.storage.session.get([name, KEYS_OF]);
      const theirs = (d[KEYS_OF] ?? null) !== user;
      if (theirs) await chrome.storage.session.remove([...KEY_MAPS, 'sharedKeysReady']);
      await chrome.storage.session.set({ [name]: { ...(theirs ? {} : d[name]), ...add }, [KEYS_OF]: user });
    });
  }

  async function sharedKeyMaps() {
    const d = await chrome.storage.session.get([...KEY_MAPS, KEYS_OF]);
    const { cloudSession } = await chrome.storage.local.get('cloudSession');
    const mine = (d[KEYS_OF] ?? null) === (cloudSession?.user?.id ?? null);
    return { collectionKeys: (mine && d.collectionKeys) || {}, shareKeys: (mine && d.shareKeys) || {} };
  }

  // ── Encoding helpers ───────────────────────────────────────────────────────

  const enc = buf => btoa(String.fromCharCode(...new Uint8Array(buf instanceof ArrayBuffer ? buf : buf.buffer)));
  const dec = str => Uint8Array.from(atob(str), c => c.charCodeAt(0)).buffer;

  // ── Sync key ───────────────────────────────────────────────────────────────

  // One-time move of a v1 plaintext syncKey into the vault key. Idempotent and
  // safe to race: adoptKey serializes on VaultKeys' lock, and every context
  // adopts the same key before the legacy copy is removed.
  async function convertLegacyKey() {
    const { [LEGACY_KEY]: legacy } = await chrome.storage.local.get(LEGACY_KEY);
    if (!legacy) return;
    await VaultKeys.adoptKey(legacy);
    await chrome.storage.local.set({ [ENABLED]: true });
    await chrome.storage.local.remove(LEGACY_KEY);
  }

  // The unfinished "Start fresh", or null. It belongs to the account that
  // confirmed it: another one signing in cancels it and turns sync back off,
  // so it's never applied there (a signed-out session keeps it: it resumes
  // when that account is back).
  async function startFreshPending() {
    const { [START_FRESH]: pending, cloudSession } = await chrome.storage.local.get([START_FRESH, 'cloudSession']);
    if (!pending) return null;
    if (!cloudSession || cloudSession.user?.id === pending.user) return pending;
    await deleteSyncKey();
    return null;
  }

  // Changes the unfinished "Start fresh" `id`; false (nothing written) when it
  // was cancelled. 'otpilot-vault' too: a device reset holds it.
  function updateStartFresh(id, patch) {
    return navigator.locks.request('otpilot-vault', () => markLock(async () => {
      const { [START_FRESH]: pending } = await chrome.storage.local.get(START_FRESH);
      if (pending?.id !== id) return false;
      await chrome.storage.local.set({ [START_FRESH]: { ...pending, ...patch } });
      return true;
    }));
  }

  // What "Start fresh" was chosen with: the account, its sign-in and the
  // cancellation generation. Null when signed out.
  function chooseStartFresh() {
    return markLock(async () => {
      let { [GENERATION]: generation, cloudSession } = await chrome.storage.local.get([GENERATION, 'cloudSession']);
      if (!cloudSession) return null;
      if (!generation) await chrome.storage.local.set({ [GENERATION]: (generation = crypto.randomUUID()) });
      const { id: user, email } = cloudSession.user ?? {};
      return { user, email: email ?? '', signInId: cloudSession.signInId, generation };
    });
  }

  // Whether nothing cancelled or signed out since `chosen`. Under markLock.
  async function stillChosen(chosen) {
    const { [GENERATION]: generation, cloudSession } = await chrome.storage.local.get([GENERATION, 'cloudSession']);
    return !!generation && generation === chosen.generation &&
      cloudSession?.user?.id === chosen.user && cloudSession.signInId === chosen.signInId;
  }

  // Registered at the confirmation, before waiting for anything. Null when
  // cancelled since it was chosen.
  function newStartFreshIntent(chosen) {
    return markLock(async () => {
      if (!(await stillChosen(chosen))) return null;
      const id = crypto.randomUUID();
      await chrome.storage.local.set({ [INTENT]: { ...chosen, id } });
      return id;
    });
  }

  // Under markLock.
  async function cancelIntent(alsoRemove = []) {
    await chrome.storage.local.set({ [GENERATION]: crypto.randomUUID() });
    await chrome.storage.local.remove([INTENT, ...alsoRemove]);
  }

  const dropStartFreshIntent = () => markLock(() => cancelIntent());

  // Turns sync on and records the operation, unless the attempt was cancelled:
  // checked and written under the lock every cancellation takes.
  function commitStartFresh(intentId, mark, takeOver) {
    return navigator.locks.request('otpilot-vault', () => markLock(async () => {
      const { [INTENT]: intent } = await chrome.storage.local.get(INTENT);
      if (!intentId || intent?.id !== intentId || intent.user !== mark.user || !(await stillChosen(intent))) return false;
      await chrome.storage.local.set({ ...(await turningOn(takeOver)), [ENABLED]: true, [START_FRESH]: mark });
      await chrome.storage.local.remove(INTENT);
      return true;
    }));
  }

  // Another account (or none) drops a pending attempt that isn't its own. Read
  // under the lock: an event arriving late never drops a newer one. (Leaving
  // and coming back is caught by `signInId`.)
  function sessionChanged(change) {
    if (change.oldValue?.user?.id === change.newValue?.user?.id) return Promise.resolve();
    return markLock(async () => {
      const { [INTENT]: intent, cloudSession } = await chrome.storage.local.get([INTENT, 'cloudSession']);
      if (intent && intent.user !== cloudSession?.user?.id) await chrome.storage.local.remove(INTENT);
    });
  }
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.cloudSession) sessionChanged(changes.cloudSession).catch(() => {});
  });

  // Sync is set up for the account looking (not another account's vault).
  async function isSyncEnabled() {
    await convertLegacyKey();
    await startFreshPending(); // may turn sync off
    return !!(await chrome.storage.local.get(ENABLED))[ENABLED] && (await standing()) !== 'other';
  }

  // The recovery key (= the vault key) when sync is set up and the vault is
  // available; null otherwise.
  async function getSyncKey() {
    if (!(await isSyncEnabled())) return null;
    return VaultKeys.getKey();
  }

  // Turns sync on with this device's vault key (creating it if needed) — the
  // local vault is already encrypted with it, so it becomes the recovery key.
  async function generateSyncKey({ takeOver } = {}) {
    await convertLegacyKey();
    const key = await VaultKeys.init();
    if (!key) throw new Error('vault is locked');
    await navigator.locks.request('otpilot-vault', async () => {
      const off = !(await chrome.storage.local.get(ENABLED))[ENABLED];
      const owned = await turningOn(takeOver);
      // Turning it on: progress a request still in flight left behind is stale.
      if (off) await chrome.storage.local.remove(SYNC_STATE);
      await chrome.storage.local.set({ ...owned, [ENABLED]: true });
    });
    return key;
  }

  // Turns sync on with a recovery key from another device. Callers validate it
  // first (pull(keyB64) decrypts the server's data with it); local vault items
  // are re-wrapped to it.
  // `guard`, `also`: see VaultKeys.adoptKey — sync goes on, items are
  // re-paired from scratch and `also` is written together with the key.
  async function saveSyncKey(keyB64, password, { guard, also = {}, takeOver } = {}) {
    await convertLegacyKey();
    await dropStartFreshIntent();
    // Filled under the vault lock, before adoptKey writes it.
    const write = {};
    await VaultKeys.adoptKey(keyB64, password, {
      guard: async () => {
        await guard?.();
        Object.assign(write, await turningOn(takeOver), { [ENABLED]: true, [SYNC_STATE]: null }, also);
        // Again, as late as it can be: cancelled while that was read.
        await guard?.();
      },
      also: write,
    });
    // Restoring a key replaces the choice to start fresh.
    await markLock(() => chrome.storage.local.remove(START_FRESH));
  }

  // A recovery copy's publication already sent is about to be forgotten with
  // its operation (recoveryCopy.js): its ids are kept for the account first, so
  // turning recovery off still reaches it. Under markLock.
  async function noteSentCopies() {
    const d = await chrome.storage.local.get(['recoveryCopyPending', 'recoveryCopySent', 'recoveryCopyOwned']);
    const { recoveryCopyPending: pending, recoveryCopyOwned: owned } = d;
    if (!pending?.sent || !pending.user) return;
    const ids = [pending.copyId, ...(pending.prior ?? [])];
    const merged = list => [...new Set([...(list ?? []), ...ids])];
    await chrome.storage.local.set({
      recoveryCopySent: { ...d.recoveryCopySent, [pending.user]: merged(d.recoveryCopySent?.[pending.user]) },
      ...(owned?.user === pending.user ? { recoveryCopyOwned: { ...owned, prior: merged(owned.prior) } } : {}),
    });
  }

  // Turns sync off. The key stays: it also encrypts the local vault.
  // `keepTrace`: a vault nobody has shown is this account's keeps what says
  // whose it may be.
  async function deleteSyncKey({ keepTrace = false } = {}) {
    // A code to set up another computer (keyTransfer.js) goes too.
    await chrome.storage.session.remove('keyTransfer');
    // Also forget per-item sync progress, here rather than via VaultSync so it
    // happens in every context (the background worker runs remote
    // 'disconnect' commands and doesn't load vaultSync.js).
    // (an unfinished restore goes with it: popup.js; so does an unfinished
    // "Start fresh", whose server data stays as far as it got).
    // So does a recovery copy waiting to be saved (recoveryCopy.js); turning
    // it off (`recoveryCopyOff`) stays.
    // A "Start fresh" or restore dropped here still says whose vault this is.
    // ('otpilot-vault' before the cancellation lock, as everywhere.)
    const unowned = d => (d[OWNER] ? null : d[START_FRESH]?.user ?? d.restoreUnfinished?.user);
    const read = () => chrome.storage.local.get([OWNER, START_FRESH, 'restoreUnfinished', 'cloudSession']);
    if (unowned(await read())) {
      await navigator.locks.request('otpilot-vault', async () => {
        const d = await read();
        const begun = unowned(d);
        if (!begun) return;
        const email = d.cloudSession?.user?.id === begun ? d.cloudSession.user.email ?? '' : '';
        await chrome.storage.local.set({ [OWNER]: { user: begun, email } });
      });
    }
    await markLock(() => noteSentCopies().then(() => cancelIntent([ENABLED, LEGACY_KEY, ...(keepTrace ? [] : [SYNC_STATE]), START_FRESH, 'restoreUnfinished', 'restoreUnreadable', 'recoveryCopyPending', 'recoveryCopyAttempt'])));
  }

  // ── Encrypt / decrypt ──────────────────────────────────────────────────────

  // data: { accounts, tombstones }
  async function encrypt(data, keyB64) {
    const raw = await crypto.subtle.importKey('raw', dec(keyB64), 'AES-GCM', false, ['encrypt']);
    const iv  = crypto.getRandomValues(new Uint8Array(12));
    const ct  = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv }, raw,
      new TextEncoder().encode(JSON.stringify(data))
    );
    return JSON.stringify({ v: 1, iv: enc(iv), data: enc(ct) });
  }

  // Returns { accounts, tombstones, teamKey }. Handles old blobs (array or no teamKey).
  async function decrypt(blob, keyB64) {
    const { v, iv, data } = JSON.parse(blob);
    if (v !== 1) throw new Error('Unknown sync format version');
    const raw   = await crypto.subtle.importKey('raw', dec(keyB64), 'AES-GCM', false, ['decrypt']);
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: dec(iv) }, raw, dec(data)
    );
    const parsed = JSON.parse(new TextDecoder().decode(plain));
    if (Array.isArray(parsed)) return { accounts: parsed, tombstones: {}, teamKey: null };
    // `writer: 'v2'` marks a blob written by a 2.0 device (inside the
    // ciphertext, so the server can't change it); 1.x devices don't set it.
    return { accounts: parsed.accounts ?? [], tombstones: parsed.tombstones ?? {}, teamKey: parsed.teamKey ?? null, writer: parsed.writer ?? null };
  }

  // Adopt the team keypair carried in a decrypted vault, so every device of this
  // user shares one keypair (and can unwrap shares wrapped to its public key).
  // If the key changed, re-upload the matching public key so the server's record
  // matches what this device can actually unwrap.
  async function adoptTeamKey(teamKey, account) {
    if (account && !isAccount((await chrome.storage.local.get('cloudSession')).cloudSession, account)) return;
    if (teamKey && typeof TeamKeys !== 'undefined') {
      try {
        // Asked again under the lock it's written with.
        const changed = await TeamKeys.adoptPrivJwk(teamKey, account && (() => assertAccount(account)));
        if (changed) await syncUser();
      } catch { /* ignore */ }
    }
  }

  // ── API helpers ────────────────────────────────────────────────────────────

  // `asUser`: send only if the token is that account's (another window may have
  // switched accounts since the operation started): a user id, or the account
  // { user, signInId }, which a new sign-in ends too.
  // `guard`: throws when the request mustn't go out any more. Asked at the last
  // point before fetch — getting the token can take long — under the locks every
  // cancellation takes, which are let go once it's sent (not held for the
  // answer). It must not take either.
  // While set (a restore's download), every request of this page is for that
  // sign-in only: one sent after the account changed throws instead.
  let _only = null;
  async function onlyFor(account, fn) {
    _only = account ?? null;
    try { return await fn(); } finally { _only = null; }
  }

  async function apiFetch(path, { asUser, guard, ...opts } = {}) {
    const only = _only;
    if (only) asUser = only.user;
    let token = await SupabaseAuth.getAccessToken();
    if (!token) throw new Error('Not signed in');
    // The stored session's own token: this context's cached one may predate a
    // refresh (same account) or an account switch.
    const storedToken = async () => {
      const { cloudSession } = await chrome.storage.local.get('cloudSession');
      const want = typeof asUser === 'string' ? { user: asUser } : asUser;
      if (cloudSession?.user?.id !== want.user || ('signInId' in want && cloudSession.signInId !== want.signInId) ||
          (only && cloudSession.signInId !== only.signInId)) {
        throw new Error('the account changed during sync');
      }
      return cloudSession.access_token;
    };
    if (asUser) token = await storedToken();
    const send = () => fetch(`${API_URL}${path}`, {
      ...opts,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        ...(opts.headers ?? {}),
      },
    });
    if (!guard) return send();
    // Wrapped, so leaving the locks doesn't wait for the answer.
    const sent = await navigator.locks.request('otpilot-vault', () => markLock(async () => {
      await guard();
      // Again: it may have been renewed while waiting for the locks.
      if (asUser) token = await storedToken();
      const response = send();
      // It can fail before the caller has it (the locks are let go first).
      response.catch(() => {});
      return { response };
    }));
    return sent.response;
  }

  // ── Sync operations ────────────────────────────────────────────────────────

  // Creates the users row in the API DB on first sign-in.
  async function syncUser() {
    const devicePayload = await getDevicePayload();
    const account = await currentAccount();
    // Upload the team public key so other members can wrap shared-code keys to
    // it — never one of another account's vault.
    if (typeof TeamKeys !== 'undefined' && ['mine', 'off'].includes(await standing())) {
      try { devicePayload.public_key = await TeamKeys.getPublicKeyB64(); } catch { /* ignore */ }
    }
    const res = await apiFetch('/auth/sync-user', {
      asUser: account ?? undefined,
      method: 'POST',
      body: JSON.stringify(devicePayload),
    });
    if (!res.ok) throw new Error(`sync-user ${res.status}`);
    const data = await res.json();
    const trial = trialOf(data);
    // Another account signed in meanwhile: its plan isn't this answer's.
    if (account) await assertAccount(account);
    await new Promise(r => chrome.storage.local.set({
      userPlan: data.plan ?? 'free', userTrial: trial,
      // Kept after sign-out: this browser's accounts already had a trial, so
      // Home doesn't promise one to whoever signs in next.
      ...(trial.endsAt ? { trialUsedHere: true } : {}),
    }, r));
    return data;
  }

  // The Personal trial as sync-user reports it (an older API: none).
  function trialOf(data) {
    return {
      endsAt: data.trial_ends_at ?? null,
      active: !!data.trial_active,
      available: !!data.trial_available,
    };
  }

  // Starts the 30-day Personal trial, then refreshes plan + trial.
  async function startTrial() {
    const res = await apiFetch('/billing/trial', { method: 'POST', asUser: (await currentAccount()) ?? undefined });
    if (!res.ok) throw new Error(res.status === 400 ? 'This account already had its trial' : `trial ${res.status}`);
    return syncUser();
  }

  // Whether the server offers the trial (public, so it can be promised
  // before sign-in), cached 12 h. False when unknown.
  async function trialOffered() {
    const { trialOffer } = await chrome.storage.local.get('trialOffer');
    if (trialOffer && Date.now() - trialOffer.at < 12 * 3600e3) return trialOffer.enabled;
    try {
      const res = await fetch(`${API_URL}/billing/trial`);
      const enabled = res.ok && !!(await res.json()).enabled;
      await chrome.storage.local.set({ trialOffer: { enabled, at: Date.now() } });
      return enabled;
    } catch { return !!trialOffer?.enabled; }
  }

  // The item of the per-item vault with the highest revision (deletions don't
  // count), or null.
  async function newestServerItem(account) {
    account ??= (await currentAccount()) ?? undefined;
    let newest = null;
    for (let since = 0;;) {
      const res = await apiFetch(`/vault/items?since=${since}`, { asUser: account });
      if (!res.ok) throw new Error(`vault list ${res.status}`);
      const body = await res.json();
      for (const item of body.items || []) {
        if (!item.deleted && !(newest?.revision > item.revision)) newest = item;
      }
      if (!body.more) return newest;
      since = body.revision;
    }
  }

  // Whether the account has anything saved: the v1 blob or, since a device may
  // never have written one, an item of the per-item vault. Throws when the
  // server doesn't say (500, 429…): that is never "no data".
  async function serverHasData() {
    const account = (await currentAccount()) ?? undefined;
    const res = await apiFetch('/accounts', { asUser: account });
    if (!res.ok) throw new Error(`accounts ${res.status}`);
    if ((await res.json()) !== null) return true;
    return !!(await newestServerItem(account));
  }

  // What `keyB64` opens of everything the account holds: the v1 blob and every
  // item. Reads only (nothing adopted or written), for one sign-in from start to
  // end. Throws when the server can't be asked or the account changed.
  // { blob: true | false | null (none), blobAt, items, unreadable, unreadableIds }.
  async function checkKey(keyB64) {
    const who = async () => {
      const { cloudSession } = await chrome.storage.local.get('cloudSession');
      return { user: cloudSession?.user?.id, signInId: cloudSession?.signInId };
    };
    const { user, signInId } = await who();
    if (!user) throw new Error('Not signed in');
    const get = async path => {
      const res = await apiFetch(path, { asUser: user });
      if (!res.ok) throw Object.assign(new Error(`${path.split('?')[0]} ${res.status}`), { status: res.status });
      return res.json();
    };
    const opens = fn => fn().then(() => true, () => false);
    const account = await get('/accounts');
    const out = { blob: null, blobAt: account?.updated_at ?? null, items: 0, unreadable: 0, unreadableIds: [] };
    if (account?.encrypted_blob) out.blob = await opens(() => decrypt(account.encrypted_blob, keyB64));
    for (let since = 0, more = true; more;) {
      const body = await get(`/vault/items?since=${since}`);
      for (const item of body.items || []) {
        if (item.deleted) continue;
        const readable = await opens(() => VaultCrypto.decryptItem(item.record, keyB64));
        out.items++;
        if (!readable) { out.unreadable++; out.unreadableIds.push(item.id); }
      }
      more = !!body.more;
      since = body.revision;
    }
    const now = await who();
    if (now.user !== user || now.signInId !== signInId) throw new Error('the account changed during the check');
    return out;
  }

  // 'verified' only when there is something to check and all of it opens.
  const keyVerdict = ({ blob, items, unreadable }) => (blob === false || unreadable ? 'inconsistent'
    : blob === null && !items ? 'unchecked' : 'verified');

  // Pull + decrypt. Returns { accounts, tombstones } or null if server has no data.
  // `keyB64` overrides the stored key, to validate a recovery key before
  // adopting it.
  async function pull(keyB64 = null) {
    keyB64 = keyB64 || await getSyncKey();
    if (!keyB64) throw new Error('No sync key');
    const account = (await currentAccount()) ?? undefined;
    const res  = await apiFetch('/accounts');
    if (!res.ok) throw new Error(`pull ${res.status}`);
    const body = await res.json();
    if (!body) return null;
    const out = await decrypt(body.encrypted_blob, keyB64);
    await adoptTeamKey(out.teamKey, account);
    return out;
  }

  // Fetch server state. Returns { accounts, tombstones, updatedAt, command } or null.
  async function getServerMeta(account) {
    const keyB64   = await getSyncKey();
    if (!keyB64) throw new Error('No sync key');
    const device_id = await getDeviceId();
    account ??= await currentAccount();
    const user = account?.user;
    const res = await apiFetch(`/accounts?device_id=${encodeURIComponent(device_id)}`, { asUser: account ?? undefined });
    if (!res.ok) throw new Error(`getServerMeta ${res.status}`);
    const body = await res.json();

    const command = body?.command ? { ...body.command, user, deviceId: device_id } : null;

    if (!body || !body.encrypted_blob) {
      return command ? { accounts: [], tombstones: {}, updatedAt: null, command } : null;
    }

    let opened;
    try { opened = await decrypt(body.encrypted_blob, keyB64); }
    catch (e) {
      // The very blob a restore found it couldn't read, and the user chose to
      // go on without: left as it is, neither merged nor written over.
      const { restoreUnreadable } = await chrome.storage.local.get('restoreUnreadable');
      if (restoreUnreadable?.keepBlob !== body.updated_at) throw e;
      return { accounts: [], tombstones: {}, updatedAt: body.updated_at, command, unreadable: true };
    }
    const { accounts, tombstones, teamKey, writer } = opened;
    await adoptTeamKey(teamKey, account);
    return { accounts, tombstones, writer, updatedAt: body.updated_at, command };
  }

  // The command waiting for this device or null, with the account and device
  // it was asked for: { action, nonce, user, deviceId }. Throws when the server
  // can't be asked.
  async function pendingCommand(user) {
    const deviceId = await getDeviceId();
    const res = await apiFetch(`/accounts?device_id=${encodeURIComponent(deviceId)}`, { asUser: user });
    if (!res.ok) throw new Error(`accounts ${res.status}`);
    const command = (await res.json())?.command;
    return command ? { ...command, user, deviceId } : null;
  }

  // Execute a command. Only an ack accepted now, for the account and device it
  // was listed for, ever erases or disconnects; true when it did.
  async function executeCommand({ action, nonce, user, deviceId }) {
    const same = async () => {
      const { cloudSession, deviceId: id } = await chrome.storage.local.get(['cloudSession', DEVICE_ID_KEY]);
      return !!user && cloudSession?.user?.id === user && id === deviceId;
    };
    if (!(await same())) return false;
    let ackRes, error;
    try {
      ackRes = await apiFetch(`/devices/${deviceId}/ack`, { method: 'POST', body: JSON.stringify({ nonce }), asUser: user });
    } catch (e) { error = e; }
    // No answer (or a server error): it may have been taken. Nothing local is
    // deleted, but a "Start fresh" mustn't go on deleting on a device told to
    // stop.
    if ((error || ackRes.status >= 500) && (await startFreshPending())) {
      await turnedOffRemotely();
      return true;
    }
    if (error) throw error;
    if (!ackRes.ok) return false; // rejected: nonce mismatch or already acked
    if (action === 'erase') {
      // Under the vault lock: no write lands after it.
      return VaultKeys.wipe(same);
    }
    if (action !== 'disconnect' || !(await same())) return false;
    await turnedOffRemotely();
    return true;
  }

  async function turnedOffRemotely() {
    await deleteSyncKey();
    // Record a non-identifying reason so the UI can explain what happened.
    await chrome.storage.local.set({ syncDisconnectedRemotely: true }).catch(() => {});
  }

  // Encrypt + push { accounts, tombstones, teamKey } to server. The team private
  // key rides inside the E2E blob so it's portable across the user's devices.
  // `writer` = 'v2' from 2.0 devices (see decrypt).
  async function push(accounts, tombstones, updatedAt, writer = null, asUser, guard) {
    const keyB64        = await getSyncKey();
    if (!keyB64) throw new Error('No sync key');
    const account = typeof asUser === 'object' && asUser ? asUser : await currentAccount();
    if (account && typeof asUser === 'string' && account.user !== asUser) throw new Error('the account changed during sync');
    await claimForWrite(keyB64, account);
    asUser = account ?? asUser;
    let teamKey = null;
    if (typeof TeamKeys !== 'undefined') {
      try { teamKey = await TeamKeys.exportPrivJwk(); } catch { /* ignore */ }
    }
    // Passwords never go into the v1 blob (1.x devices don't know them, and
    // the per-item vault sync carries them); only the v1 fields do. Logins
    // without a 2FA secret don't go at all: on 1.x they'd be empty 2FA
    // entries, and deleting one there would tombstone the login by name.
    const v1Accounts = accounts.filter(a => a.secret).map(({ password, ...rest }) => rest);
    const encrypted_blob = await encrypt({ accounts: v1Accounts, tombstones, teamKey, ...(writer ? { writer } : {}) }, keyB64);
    const devicePayload  = await getDevicePayload();
    const res = await apiFetch('/accounts', {
      method: 'PUT',
      asUser,
      guard,
      body: JSON.stringify({
        encrypted_blob,
        updated_at: updatedAt,
        accounts_count: v1Accounts.length,
        ...devicePayload,
      }),
    });
    if (!res.ok) throw new Error(`push ${res.status}`);
    return res.json();
  }

  // ── Merge ──────────────────────────────────────────────────────────────────

  // Merge two account sets with tombstone-aware deletion tracking and conflict detection.
  //
  // Conflict rule: if both sides modified the same account after lastSyncedAt,
  // the remote version is kept as "{name} (conflict)" tagged with _conflictOf/_conflictTs
  // so the next sync on the other device can detect it was already resolved.
  //
  // Returns { accounts, tombstones }.
  function mergeWithTombstones(local, localTombs, remote, remoteTombs, lastSyncedAt) {
    const result    = [];
    const localMap  = new Map(local.map(a => [a.name, a]));
    const remoteMap = new Map(remote.map(a => [a.name, a]));
    const allNames  = new Set([...localMap.keys(), ...remoteMap.keys()]);
    const mergeTs   = new Date().toISOString();

    for (const name of allNames) {
      const loc  = localMap.get(name);
      const rem  = remoteMap.get(name);
      const locTs  = loc?._updatedAt ?? '0';
      const remTs  = rem?._updatedAt ?? '0';
      const locDel = localTombs[name];
      const remDel = remoteTombs[name];

      if (loc && rem) {
        if (locTs === remTs) {
          result.push({ ...loc, _updatedAt: mergeTs });
        } else {
          const locNew = lastSyncedAt === null || locTs > lastSyncedAt;
          const remNew = lastSyncedAt === null || remTs > lastSyncedAt;
          // Check if remote already resolved our version into a (conflict) entry
          const alreadyResolved = [...remoteMap.values()].some(
            r => r._conflictOf === name && r._conflictTs === locTs
          );
          if (alreadyResolved) {
            // Server already merged our copy — accept server state, skip re-conflict
            result.push({ ...rem, _updatedAt: mergeTs });
          } else if (locNew && remNew) {
            // True concurrent conflict — keep both versions
            result.push({ ...loc, _updatedAt: mergeTs });
            result.push({ ...rem, name: `${name} (conflict)`, _updatedAt: mergeTs,
                          _conflictOf: name, _conflictTs: remTs });
          } else {
            // One side is newer — last write wins
            result.push(locTs > remTs
              ? { ...loc, _updatedAt: mergeTs }
              : { ...rem, _updatedAt: mergeTs });
          }
        }
      } else if (loc) {
        // Only local — skip if remote deleted AFTER local's last change
        if (!(remDel && remDel >= locTs)) result.push({ ...loc, _updatedAt: mergeTs });
      } else {
        // Only remote — skip if local deleted AFTER remote's last change
        if (!(locDel && locDel >= remTs)) result.push({ ...rem, _updatedAt: mergeTs });
      }
    }

    // Merge tombstones: keep newest deletion per name
    const mergedTombs = { ...localTombs };
    for (const [n, ts] of Object.entries(remoteTombs)) {
      if (!mergedTombs[n] || ts > mergedTombs[n]) mergedTombs[n] = ts;
    }
    // Remove tombstones for accounts that survived the merge
    const surviving = new Set(result.map(a => a.name));
    for (const n of Object.keys(mergedTombs)) {
      if (surviving.has(n)) delete mergedTombs[n];
    }

    result.sort((a, b) => (a.name || '').localeCompare(b.name || ''));
    return { accounts: result, tombstones: mergedTombs };
  }

  async function leaveDevice() {
    const device_id = await getDeviceId();
    const res = await apiFetch(`/devices/${encodeURIComponent(device_id)}/leave`, { method: 'POST', asUser: (await currentAccount()) ?? undefined });
    if (!res.ok) throw new Error(`leaveDevice ${res.status}`);
  }

  return {
    cacheSharedKeys, sharedKeyMaps, currentAccount, assertAccount, standing, settledStanding, mayAct, agentsMayAct, notYours, verifyOwner, claimForWrite, claimVault, ownerQuestion,
    getSyncKey, generateSyncKey, saveSyncKey, deleteSyncKey, isSyncEnabled, startFreshPending, updateStartFresh, chooseStartFresh, newStartFreshIntent, dropStartFreshIntent, commitStartFresh, sessionChanged, pendingCommand, convertLegacyKey,
    serverHasData, newestServerItem, syncUser, startTrial, trialOffered, pull, push, mergeWithTombstones,
    getServerMeta, executeCommand, leaveDevice,
    api: apiFetch, // authenticated API call, for vaultSync.js and recoveryCopy.js
    onlyFor,
    checkKey, keyVerdict,
    deviceName: () => parseDeviceInfo().name,
    underCancellationLock: markLock, // the lock every cancellation takes
  };
})();
