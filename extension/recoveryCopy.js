'use strict';

// Opt-in recovery with the master password (needs vaultKeys.js, cloudSync.js,
// vaultSync.js, vaultCrypto.js; passwordStrength.js where a password is typed).
//
// The copy the account keeps is this browser's `vaultKeyWrapped`, byte for
// byte: the vault key under the master password. The server never gets the
// password, the key, or anything derived from them. So a retry needs neither:
// what was approved (password checked for strength) is named by its hash.
//
// Nothing here deletes the copy on its own: only "Turn off" (and its checkbox
// when stopping sync). In doubt it stays, and the user is told.
//
// chrome.storage.local (null = absent):
//   recoveryCopyPending  { opId, op: 'activate' | 'update', user, signInId,
//                          keyHash, blobHash, copyId, baseRevision, sent,
//                          prior: [copyId], why: 'unchecked' | 'inconsistent' }
//                        `user` null: asked before sync was on; it does nothing
//                        until the click that turns sync on binds it.
//   recoveryCopyOff      { [user]: { opId, copyIds } }: turning off, one per
//                        account. Bound to the account and the copies only,
//                        and it wins over the rest.
//   recoveryCopyOwned    { user, copyId, blobHash, keyHash,
//                          check: 'verified' | 'unchecked' | 'inconsistent',
//                          prior: [copyId] }: what this browser saved.
//   recoveryCopySent     { [user]: [copyId] }: sent, then forgotten with their
//                        operation by turning sync off (cloudSync.js). Turn off
//                        deletes them too.
//   recoveryCopyNotice   why something was dropped, until seen.
//   recoveryCopyAttempt  the confirmation still checking its password: Cancel,
//                        Turn off and turning sync off take it away.
// Changes go under the lock every cancellation takes. Web Locks, in order:
// otpilot-server-data → otpilot-vault-sync → otpilot-recovery-copy →
// otpilot-vault → otpilot-start-fresh. Nothing syncs while holding
// otpilot-recovery-copy.
const RecoveryCopy = (() => {
  const PENDING = 'recoveryCopyPending';
  const OFF = 'recoveryCopyOff';
  const OWNED = 'recoveryCopyOwned';
  const NOTICE = 'recoveryCopyNotice';
  const ATTEMPT = 'recoveryCopyAttempt';
  const SENT = 'recoveryCopySent';
  const PLANS = ['personal', 'team_lite', 'team_pro'];

  const local = chrome.storage.local;
  const locked = fn => CloudSync.underCancellationLock(fn);
  const one = fn => navigator.locks.request('otpilot-recovery-copy', fn);
  const read = async key => (await local.get(key))[key] ?? null;

  const sha = async bytes => VaultCrypto.b64e(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
  const hashBlob = w => sha(new TextEncoder().encode(JSON.stringify([w.v, w.kdf, w.iterations, w.salt, w.iv, w.ct])));
  const hashKey = key => sha(VaultCrypto.b64d(key));
  const blobNow = async () => {
    const wrapped = await read('vaultKeyWrapped');
    return wrapped && { wrapped, hash: await hashBlob(wrapped) };
  };

  async function session() {
    const s = await read('cloudSession');
    return s && { user: s.user?.id, email: s.user?.email ?? '', signInId: s.signInId };
  }

  const boundTo = (op, s) => !!s && op.user === s.user && op.signInId === s.signInId;

  async function call(path, opts = {}) {
    const res = await CloudSync.api(path, opts);
    return { status: res.status, body: await res.json().catch(() => null), headers: res.headers };
  }

  // What the server holds, never the copy itself. Null when signed out; throws
  // when it can't be asked.
  async function serverStatus() {
    const s = await session();
    if (!s) return null;
    const { status, body } = await call('/recovery-copy', { asUser: s.user });
    if (status !== 200) throw new Error(`recovery copy ${status}`);
    return body;
  }

  // The master password of this browser, checked, and strong enough to be
  // guessed at offline. { ok } or { ok: false, weak, reason }.
  async function checkPassword(password) {
    const blob = await blobNow();
    if (!blob) return { ok: false, reason: 'Set a master password first.' };
    try { (await VaultCrypto.unwrapVaultKey(blob.wrapped, password)).fill(0); }
    catch { return { ok: false, reason: 'Incorrect master password.' }; }
    const strength = await PasswordStrength.check(password, (await session())?.email);
    return strength.ok ? { ok: true, blobHash: blob.hash } : { ok: false, weak: true, reason: strength.reason };
  }

  const write = values => locked(() => local.set(values));
  const offOf = async user => (await read(OFF))?.[user] ?? null;
  // Sets or removes one account's pending removal. Under the cancellation lock.
  async function setOff(user, op) {
    const all = { ...(await read(OFF)) };
    if (op) all[user] = op; else delete all[user];
    return { [OFF]: Object.keys(all).length ? all : null };
  }

  // Changes the operation `opId`; false when another one took its place.
  const amend = (opId, patch) => locked(async () => {
    const pending = await read(PENDING);
    if (pending?.opId !== opId) return false;
    await local.set({ [PENDING]: { ...pending, ...patch } });
    return true;
  });

  // Ends it, writing `values` with it; false (nothing written) when replaced.
  const finish = (opId, values = {}) => locked(async () => {
    if ((await read(PENDING))?.opId !== opId) return false;
    await local.set({ ...values, [PENDING]: null });
    return true;
  });

  const bound = async (s, key) => ({ user: s.user, signInId: s.signInId, keyHash: await hashKey(key) });

  // Turning it on, confirmed with the master password; returns checkPassword's
  // answer. `shown`: the server status on screen at the confirmation. It names
  // the revision this may publish over, then or ever: without one, only an
  // account that never had a copy.
  async function request(password, shown) {
    // Registered before the slow check, so a Cancel or Turn off during it wins.
    const attempt = crypto.randomUUID();
    const s = await session();
    await write({ [ATTEMPT]: attempt });
    const checked = await checkPassword(password);
    if (!checked.ok) return checked;
    let revision = shown?.revision ?? 0;
    if (s && await offOf(s.user)) {
      // Turning off goes first, and moves the revision on.
      await run().catch(() => {});
      if (await offOf(s.user)) return { ok: false, reason: 'It’s still being turned off. Try again in a moment.' };
      const now = await serverStatus().catch(() => null);
      if (now && !now.exists) revision = now.revision;
    }
    const key = await VaultKeys.getKey();
    const syncing = s && key && (await CloudSync.isSyncEnabled()) && (await CloudSync.settledStanding(key)) === 'mine';
    const binding = syncing ? { ...(await bound(s, key)), baseRevision: revision } : { user: null };
    const stillWanted = await locked(async () => {
      const now = await session();
      if ((await read(ATTEMPT)) !== attempt || now?.user !== s?.user || now?.signInId !== s?.signInId) return false;
      await local.set({
        [PENDING]: { opId: crypto.randomUUID(), op: 'activate', blobHash: checked.blobHash, copyId: crypto.randomUUID(), prior: [], ...binding },
        [NOTICE]: null, [ATTEMPT]: null,
      });
      return true;
    });
    return stillWanted ? checked : { ok: false, reason: 'Cancelled.' };
  }

  // The intent asked for before sync, if the password approved is still this
  // browser's.
  async function intent() {
    const pending = await read(PENDING);
    if (!pending || pending.user) return null;
    return (await blobNow())?.hash === pending.blobHash ? pending : null;
  }

  // The click that turns sync on, naming the account.
  async function bind(approved, shown) {
    const s = await session();
    const key = await VaultKeys.getKey();
    if (!approved || !s || !key || (await blobNow())?.hash !== approved.blobHash) return;
    const next = { ...approved, opId: crypto.randomUUID(), ...(await bound(s, key)), baseRevision: shown?.revision ?? 0 };
    await locked(async () => {
      if ((await read(PENDING))?.opId === approved.opId) await local.set({ [PENDING]: next });
    });
  }

  // A restore brought another key: what was asked for doesn't carry to it.
  async function dropIntent() {
    const pending = await read(PENDING);
    if (pending && !pending.user) await write({ [PENDING]: null, [NOTICE]: 'intent-dropped' });
  }

  // Cancels what's waiting. A publication already sent is retired on the
  // server too, which deletes it if it arrived.
  async function cancel() {
    const s = await session();
    await locked(async () => {
      const pending = await read(PENDING);
      const sent = pending?.sent ? [pending.copyId, ...pending.prior] : [];
      const off = sent.length && s?.user === pending.user ? await offOf(s.user) : null;
      await local.set({
        [PENDING]: null, [NOTICE]: null, [ATTEMPT]: null,
        ...(sent.length && s?.user === pending.user
          ? await setOff(s.user, { opId: crypto.randomUUID(), copyIds: [...new Set([...(off?.copyIds ?? []), ...sent])] }) : {}),
      });
    });
    await run().catch(() => {});
  }

  // ('weak' stays until a strong password, or turning it on, answers it.)
  const seen = () => locked(async () => {
    if ((await read(NOTICE)) !== 'weak') await local.set({ [NOTICE]: null });
  });

  // Turns it off: deletes the copy the user was shown (`copyId`), and whatever
  // this browser has on its way.
  async function turnOff(copyId) {
    const s = await session();
    if (!s) throw new Error('Not signed in');
    await locked(async () => {
      const [pending, owned, off] = [await read(PENDING), await read(OWNED), await offOf(s.user)];
      const ids = [copyId, ...(off?.copyIds ?? []), ...((await read(SENT))?.[s.user] ?? []),
        ...(pending?.sent ? [pending.copyId, ...pending.prior] : []), ...(owned?.user === s.user ? owned.prior : [])];
      await local.set({ ...(await setOff(s.user, { opId: crypto.randomUUID(), copyIds: [...new Set(ids.filter(Boolean))] })), [PENDING]: null, [NOTICE]: null, [ATTEMPT]: null });
    });
    return run();
  }

  // The user chose to keep the copy after all: the removal waiting for `user`
  // (the account named when they were asked, signed in or not by now) is
  // withdrawn, after one being sent. Returns what the server says then, always
  // asked: 'present', 'gone' (a removal had arrived, here or from the
  // background) or 'unknown'.
  async function keep(user) {
    await one(() => locked(async () => {
      if (await offOf(user)) await local.set({ ...(await setOff(user, null)), [NOTICE]: null });
    }));
    const s = await session();
    const status = s?.user === user ? await serverStatus().catch(() => null) : null;
    if (!status) return 'unknown';
    if (status.exists) return 'present';
    await locked(async () => {
      if ((await read(OWNED))?.user === user) await local.set({ [OWNED]: null });
    });
    return 'gone';
  }

  // Writes a new wrapper (master password set or changed) together with what it
  // means for the copy, in one storage write. Called by vaultKeys.js, holding
  // the vault lock.
  function commitWrapper(writes, password, key) {
    const wrapped = writes.vaultKeyWrapped;
    // Checked before the lock (it may load zxcvbn), and only when there is a
    // copy or an intent to decide about.
    const check = async () => (await read(PENDING) || await read(OWNED) || await read(NOTICE) === 'weak') && typeof PasswordStrength !== 'undefined' &&
      (await PasswordStrength.check(password, (await session())?.email)).ok;
    return check().then(strong => locked(async () => {
      const [pending, owned, s] = [await read(PENDING), await read(OWNED), await session()];
      const notice = await read(NOTICE);
      // Refused before for a weak password: it isn't on by itself now.
      if (!pending && !owned) return local.set(strong && notice === 'weak' ? { ...writes, [NOTICE]: 'turn-on-again' } : writes);
      const off = s ? await offOf(s.user) : null;
      // A copy of another key (a restore since) isn't brought up to date.
      const sameKey = !!owned && !!key && await hashKey(key) === owned.keyHash;
      const blobHash = await hashBlob(wrapped);
      const maybe = pending?.sent ? [...pending.prior, pending.copyId] : pending?.prior ?? [];
      // A strong password: what was said about the weak one no longer holds.
      const more = strong && (notice === 'weak' || notice === 'weak-previous') ? { [NOTICE]: null } : {};
      if (!strong) {
        // The copy, if any, keeps the previous password.
        if (pending) more[PENDING] = null;
        if (owned) more[OWNED] = { ...owned, prior: [...new Set([...owned.prior, ...maybe])] };
        more[NOTICE] = owned ? 'weak-previous' : 'weak';
      } else if (pending?.op === 'activate') {
        more[PENDING] = { ...pending, opId: crypto.randomUUID(), blobHash, copyId: crypto.randomUUID(), sent: false, prior: maybe };
      } else if (owned && s?.user === owned.user && !off && !sameKey) {
        more[PENDING] = null;
        more[NOTICE] = 'key-changed';
      } else if (owned && s?.user === owned.user && !off) {
        more[PENDING] = {
          opId: crypto.randomUUID(), op: 'update', user: s.user, signInId: s.signInId, keyHash: owned.keyHash,
          blobHash, copyId: crypto.randomUUID(), sent: false, prior: maybe,
        };
      }
      return local.set({ ...writes, ...more });
    }));
  }

  // Sends the last word on `pending`: still the same one, for the same sign-in,
  // password and (activating) key. Under the cancellation locks: reads only.
  const guardFor = pending => async () => {
    const stop = () => { throw new Error('the recovery copy operation was cancelled'); };
    if ((await read(PENDING))?.opId !== pending.opId || !boundTo(pending, await session()) || await offOf(pending.user)) stop();
    if ((await blobNow())?.hash !== pending.blobHash) stop();
    const key = await VaultKeys.getKey();
    // (An update also goes out locked: the wrapper's hash pins its key.)
    if (pending.op === 'activate' && !key) stop();
    if (key && await hashKey(key) !== pending.keyHash) stop();
  };

  // Turning off first: it needs neither sync nor the key, and any sign-in of
  // the same account finishes it.
  function runOff() {
    return one(async () => {
      const s = await session();
      if (!s) return (await read(OFF)) ? 'waiting' : null;
      const off = await offOf(s.user);
      if (!off) return null;
      let status;
      for (const id of off.copyIds) {
        const res = await call(`/recovery-copy?copy_id=${encodeURIComponent(id)}`, { method: 'DELETE', asUser: s.user });
        if (res.status !== 200) throw new Error(`recovery copy ${res.status}`);
        status = res.body;
      }
      await locked(async () => {
        if ((await offOf(s.user))?.opId !== off.opId) return;
        const owned = await read(OWNED);
        const sent = { ...(await read(SENT)) };
        delete sent[s.user];
        await local.set({
          ...(await setOff(s.user, null)), ...(owned?.user === s.user ? { [OWNED]: null } : {}), [SENT]: sent,
          ...(status?.exists ? { [NOTICE]: 'still-on' } : {}),
        });
      });
      return 'done';
    });
  }

  // Does what's waiting. 'done', 'waiting' (it can't yet) or null (nothing to
  // do); throws when the server can't be asked, keeping it.
  async function run() {
    const off = await runOff();
    if (off === 'waiting') return off;
    const waiting = await read(PENDING);
    if (!waiting) return off;
    if (!waiting.user) return 'waiting';
    if (!PLANS.includes(await read('userPlan')) || !(await CloudSync.isSyncEnabled()) || (await CloudSync.settledStanding()) !== 'mine') return 'waiting';
    if (await CloudSync.startFreshPending()) return 'waiting';
    const update = waiting.op === 'update';
    const result = await VaultSync.normally(() => one(save));
    // A new password's copy is checked like any other, not taken as checked.
    if (update && result === 'done') await verify();
    return result;
  }

  async function save() {
    const pending = await read(PENDING);
    const s = await session();
    if (!pending?.user) return null;
    // Another account, or signed out since.
    if (!boundTo(pending, s)) { await finish(pending.opId); return null; }
    if (await offOf(s.user)) return 'waiting';
    const blob = await blobNow();
    if (blob?.hash !== pending.blobHash) { await finish(pending.opId); return null; }
    const status = await serverStatus();
    const owned = await read(OWNED);
    if (pending.op === 'update') {
      const key = await VaultKeys.getKey();
      if (owned?.keyHash !== pending.keyHash || (key && await hashKey(key) !== owned.keyHash)) {
        await finish(pending.opId, { [NOTICE]: 'key-changed' });
        return null;
      }
    }
    const done = async () => {
      const saved = await finish(pending.opId, {
        [OWNED]: { user: s.user, copyId: pending.copyId, blobHash: pending.blobHash, keyHash: pending.keyHash, prior: [], check: pending.op === 'activate' ? 'verified' : 'unchecked' },
        [NOTICE]: null,
      });
      return saved ? 'done' : null;
    };
    // Saved already, its answer lost.
    if (status.copy_id === pending.copyId) return done();
    const drop = async notice => { await finish(pending.opId, { [NOTICE]: notice }); return null; };

    // A publication of this browser's that did arrive is its own to replace.
    const ours = !!status.copy_id && (pending.prior.includes(status.copy_id) ||
      (owned?.user === s.user && [owned.copyId, ...owned.prior].includes(status.copy_id)));
    let base;
    if (pending.op === 'update') {
      if (!ours) return drop('replaced');
      base = status.revision;
    } else {
      // What the user saw at the confirmation, never a newer revision (except
      // over a publication of ours that did arrive).
      base = ours ? status.revision : pending.baseRevision;
      if (base !== status.revision) return drop('replaced');
      const key = await VaultKeys.getKey();
      if (!key) return 'waiting';
      if (await hashKey(key) !== pending.keyHash) { await finish(pending.opId); return null; }
      const notVerified = async why => { await amend(pending.opId, { why }); return 'waiting'; };
      // The vault has been synced with this key, and the key opens all there is.
      if (!(await read(VaultSync.STATE))?.pulled) return notVerified('unchecked');
      let verdict;
      try { verdict = CloudSync.keyVerdict(await CloudSync.checkKey(key)); }
      catch (e) { await notVerified('unchecked'); throw e; }
      if (verdict !== 'verified') return notVerified(verdict);
    }
    if (!(await amend(pending.opId, { sent: true, why: null }))) return null;
    const res = await call('/recovery-copy', {
      method: 'PUT', asUser: s.user, guard: guardFor(pending),
      body: JSON.stringify({ copy_id: pending.copyId, base_revision: base, wrapped: blob.wrapped, device_name: CloudSync.deviceName() }),
    });
    if (res.status === 409) return drop('replaced');
    if (res.status === 403 || res.status === 429) return 'waiting';
    if (res.status !== 200) throw new Error(`recovery copy ${res.status}`);
    return done();
  }

  // Whether this browser's copy still matches the account's data. Records the
  // answer; never deletes anything.
  function verify() {
    return one(async () => {
      const owned = await read(OWNED);
      const s = await session();
      if (!owned || owned.user !== s?.user) return;
      let check = 'unchecked';
      try {
        const key = await VaultKeys.getKey();
        if (key && (await CloudSync.isSyncEnabled()) && (await CloudSync.settledStanding(key)) === 'mine' && !(await CloudSync.startFreshPending()) && (await read(VaultSync.STATE))?.pulled) {
          check = (await hashKey(key)) === owned.keyHash ? CloudSync.keyVerdict(await CloudSync.checkKey(key)) : 'inconsistent';
        }
      } catch { /* offline, refused or unreadable: not checked */ }
      await locked(async () => {
        const now = await read(OWNED);
        if (now?.copyId === owned.copyId) await local.set({ [OWNED]: { ...now, check } });
      });
    });
  }

  // Whether this browser has anything to do with it: without, nothing asks the
  // server outside the places that offer it.
  const inUse = async () => Object.values(await local.get([PENDING, OFF, OWNED, NOTICE])).some(Boolean);

  // Several parts drawn at once share one question (only while it's in flight).
  let _asking = null;
  const statusForView = () => (_asking ||= serverStatus().finally(() => { _asking = null; }));

  // For the popup: what the server holds (never a remembered answer), what this
  // browser is doing about it, and whether its copy was checked.
  async function view({ recheck = false } = {}) {
    let status = null, remote = 'unknown';
    const s = await session();
    try {
      status = await statusForView();
      if (status) remote = status.exists ? 'present' : 'absent';
    } catch { /* unknown */ }
    let owned = await read(OWNED);
    if (status?.exists && owned && owned.user === s?.user && owned.prior.includes(status.copy_id)) {
      // An earlier publication of ours arrived after all.
      owned = { ...owned, copyId: status.copy_id, blobHash: null, prior: [] };
      await write({ [OWNED]: owned });
    }
    const mine = remote === 'present' && owned?.user === s?.user && owned?.copyId === status.copy_id;
    if (mine && recheck) await verify();
    const [pending, off, notice, blob] = [await read(PENDING), s ? await offOf(s.user) : null, await read(NOTICE), await blobNow()];
    owned = await read(OWNED);
    const current = pending && (!pending.user || boundTo(pending, s)) ? pending : null;
    return {
      remote, status, signedIn: !!s, plan: await read('userPlan'), notice, pending: current,
      op: off ? 'off' : current?.op ?? 'none',
      mine, check: mine ? owned.check : 'unchecked', previous: mine && blob?.hash !== owned.blobHash,
    };
  }

  // The copy, for a restore. Counted and announced by email: only on a click.
  async function download() {
    const s = await session();
    if (!s) throw new Error('Sign in first.');
    const { status, body, headers } = await call('/recovery-copy/download', {
      method: 'POST', asUser: s.user, body: JSON.stringify({ device_name: CloudSync.deviceName() }),
    });
    if (status === 429) {
      const hours = Math.max(1, Math.ceil(Number(headers.get('retry-after') || 3600) / 3600));
      throw new Error(`Too many downloads of this copy. Try again in ${hours} h, or use your recovery key.`);
    }
    if (status === 404) throw new Error('There is no saved copy any more. Use your recovery key.');
    if (status !== 200) throw new Error("Couldn't get the saved copy. Try again.");
    return body;
  }

  return {
    PENDING, OFF, OWNED, NOTICE, inUse, serverStatus, checkPassword, request, intent, bind, dropIntent, cancel, seen,
    turnOff, keep, commitWrapper, run, verify, view, download,
  };
})();
