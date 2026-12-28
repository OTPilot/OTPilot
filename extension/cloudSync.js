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
  function commitStartFresh(intentId, mark) {
    return navigator.locks.request('otpilot-vault', () => markLock(async () => {
      const { [INTENT]: intent } = await chrome.storage.local.get(INTENT);
      if (!intentId || intent?.id !== intentId || intent.user !== mark.user || !(await stillChosen(intent))) return false;
      await chrome.storage.local.set({ [ENABLED]: true, [START_FRESH]: mark });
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

  async function isSyncEnabled() {
    await convertLegacyKey();
    await startFreshPending(); // may turn sync off
    return !!(await chrome.storage.local.get(ENABLED))[ENABLED];
  }

  // The recovery key (= the vault key) when sync is set up and the vault is
  // available; null otherwise.
  async function getSyncKey() {
    if (!(await isSyncEnabled())) return null;
    return VaultKeys.getKey();
  }

  // Turns sync on with this device's vault key (creating it if needed) — the
  // local vault is already encrypted with it, so it becomes the recovery key.
  async function generateSyncKey() {
    await convertLegacyKey();
    const key = await VaultKeys.init();
    if (!key) throw new Error('vault is locked');
    // Turning it on: progress a request still in flight left behind is stale.
    if (!(await chrome.storage.local.get(ENABLED))[ENABLED]) await chrome.storage.local.remove(SYNC_STATE);
    await chrome.storage.local.set({ [ENABLED]: true });
    return key;
  }

  // Turns sync on with a recovery key from another device. Callers validate it
  // first (pull(keyB64) decrypts the server's data with it); local vault items
  // are re-wrapped to it.
  // `guard`, `also`: see VaultKeys.adoptKey — sync goes on, items are
  // re-paired from scratch and `also` is written together with the key.
  async function saveSyncKey(keyB64, password, { guard, also = {} } = {}) {
    await convertLegacyKey();
    await dropStartFreshIntent();
    await VaultKeys.adoptKey(keyB64, password, { guard, also: { [ENABLED]: true, [SYNC_STATE]: null, ...also } });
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
  async function deleteSyncKey() {
    // Also forget per-item sync progress, here rather than via VaultSync so it
    // happens in every context (the background worker runs remote
    // 'disconnect' commands and doesn't load vaultSync.js).
    // (an unfinished restore goes with it: popup.js; so does an unfinished
    // "Start fresh", whose server data stays as far as it got).
    // So does a recovery copy waiting to be saved (recoveryCopy.js); turning
    // it off (`recoveryCopyOff`) stays.
    await markLock(() => noteSentCopies().then(() => cancelIntent([ENABLED, LEGACY_KEY, SYNC_STATE, START_FRESH, 'restoreUnfinished', 'restoreUnreadable', 'recoveryCopyPending', 'recoveryCopyAttempt'])));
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
  async function adoptTeamKey(teamKey) {
    if (teamKey && typeof TeamKeys !== 'undefined') {
      try {
        const changed = await TeamKeys.adoptPrivJwk(teamKey);
        if (changed) await syncUser();
      } catch { /* ignore */ }
    }
  }

  // ── API helpers ────────────────────────────────────────────────────────────

  // `asUser`: send only if the token is that account's (another window may have
  // switched accounts since the operation started).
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
      if (cloudSession?.user?.id !== asUser || (only && cloudSession.signInId !== only.signInId)) {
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
    // Upload the team public key so other members can wrap shared-code keys to it.
    if (typeof TeamKeys !== 'undefined') {
      try { devicePayload.public_key = await TeamKeys.getPublicKeyB64(); } catch { /* ignore */ }
    }
    const res = await apiFetch('/auth/sync-user', {
      method: 'POST',
      body: JSON.stringify(devicePayload),
    });
    if (!res.ok) throw new Error(`sync-user ${res.status}`);
    const data = await res.json();
    const trial = trialOf(data);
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
    const res = await apiFetch('/billing/trial', { method: 'POST' });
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
  async function newestServerItem() {
    let newest = null;
    for (let since = 0;;) {
      const res = await apiFetch(`/vault/items?since=${since}`);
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
    const res = await apiFetch('/accounts');
    if (!res.ok) throw new Error(`accounts ${res.status}`);
    if ((await res.json()) !== null) return true;
    return !!(await newestServerItem());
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
      if (!res.ok) throw new Error(`${path.split('?')[0]} ${res.status}`);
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
    const res  = await apiFetch('/accounts');
    if (!res.ok) throw new Error(`pull ${res.status}`);
    const body = await res.json();
    if (!body) return null;
    const out = await decrypt(body.encrypted_blob, keyB64);
    await adoptTeamKey(out.teamKey);
    return out;
  }

  // Fetch server state. Returns { accounts, tombstones, updatedAt, command } or null.
  async function getServerMeta() {
    const keyB64   = await getSyncKey();
    if (!keyB64) throw new Error('No sync key');
    const device_id = await getDeviceId();
    const user = (await chrome.storage.local.get('cloudSession')).cloudSession?.user?.id;
    const res = await apiFetch(`/accounts?device_id=${encodeURIComponent(device_id)}`, { asUser: user });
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
    await adoptTeamKey(teamKey);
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
    const res = await apiFetch(`/devices/${encodeURIComponent(device_id)}/leave`, { method: 'POST' });
    if (!res.ok) throw new Error(`leaveDevice ${res.status}`);
  }

  return {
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
