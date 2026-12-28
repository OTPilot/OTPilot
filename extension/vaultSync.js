'use strict';

// 2.0 per-item sync with the API's /vault/items (needs vault.js, vaultCrypto.js,
// vaultKeys.js, vaultStore.js, vaultAccounts.js, cloudSync.js).
//
// The server stores each item's encrypted record as-is. Every device of the
// user shares the vault key, so a pulled record is written locally unchanged
// and a local record is uploaded unchanged; records are only decrypted to
// check they're readable, settle a conflict, pair twins, or compute
// counts_for_limit.
//
// State (chrome.storage.local `vaultSyncState`, saved after every successful
// server write so an interrupted sync never forgets what reached the server):
//   cursor  — highest server revision pulled
//   synced  — { [id]: { rev, fp } }: the server revision each item was last
//             synced at, and the fingerprint of the local record then.
//   pulled  — a pull reached the server's last page at least once
//   unread  — { [id]: revision }: server records the key can't open, kept
//             until one is read, deleted or replaced (the restore says them)
// A record whose fingerprint differs from `synced[id].fp` changed locally.
// The fingerprint is the pair of IVs, fresh on every encryption.
//
// "Start fresh" (replace what the server has with this vault) is persisted as
// `pendingStartFresh` = { id, user, key: hash, stage, confirmedAt, redone } before sync is on, and
// every sync() finishes it before doing anything else, so a closed popup, a
// lock, an error or a stopped service worker only delays it:
//   'replace' — forget the sync state (so none of the deletions below can ever
//               be taken for another device's and drop a local item), write the
//               v1 blob, delete every server item until a listing has none.
//   'upload'  — a normal pull + push until every local item is on the server.
// Each attempt first obeys a remote disconnect / erase waiting for this device.
// 'replace' more than a day after it was confirmed waits to be confirmed again.
// Web Locks: `otpilot-server-data` (exclusive for the replacement, shared for
// other server writes: normally()) is taken before `otpilot-vault-sync`.
const VaultSync = (() => {
  const STATE = 'vaultSyncState';
  const REHOME = 'vaultRehome'; // old id → new id of a move to a new id under way
  const REMAPPED = 'vaultRemapped'; // every finished move, old id → new id: links coming from elsewhere follow
  const BATCH_MAX = 500;
  const BATCH_BYTES = 6 * 1024 * 1024; // under the API's 8 MiB body cap
  const START_FRESH = 'pendingStartFresh'; // also read by cloudSync.js
  const DATA_LOCK = 'otpilot-server-data';
  const SYNC_LOCK = 'otpilot-vault-sync';
  const ROUNDS = 5; // before giving up (until the next retry) on a server others keep writing
  const CONFIRMED_FOR = 24 * 3600e3;
  // Set while a "Start fresh" runs (under SYNC_LOCK): checked before every
  // request, which also only goes out as that account.
  let replacing = null;

  const fp = rec => (rec ? `${rec.data?.iv}.${rec.key?.iv}` : null);

  async function loadState() {
    const s = (await chrome.storage.local.get(STATE))[STATE];
    return { cursor: s?.cursor ?? 0, synced: s?.synced ?? {}, readRev: s?.readRev ?? 0, stale: s?.stale ?? {}, pulled: !!s?.pulled, unread: s?.unread ?? {} };
  }

  function saveState(state) {
    return chrome.storage.local.set({ [STATE]: state });
  }

  // A sync runs with the key it started with. Every write it makes checks,
  // under the vault lock (which a device reset, a lock and a key change also
  // take), that this is still the vault key: a reply arriving after the
  // device was wiped or re-keyed must not write records or progress back.
  async function checkKey(key) {
    if ((await VaultKeys.getKey()) !== key) throw new Error('the vault was locked, reset or re-keyed during sync');
  }

  // A run also belongs to the account it started for (`account`, absent inside
  // a "Start fresh", which has its own checks): read again, under the vault
  // lock, before anything it brought or did is written.
  async function checkRun(key, account) {
    await checkKey(key);
    if (account !== undefined) await CloudSync.assertAccount(account);
  }

  function saveStateFor(state, key, account) {
    return navigator.locks.request('otpilot-vault', async () => {
      await checkRun(key, account);
      await saveState(state);
    });
  }

  async function api(path, opts, account) {
    if (replacing) {
      await replacing.check();
      opts = { ...opts, asUser: replacing.account, guard: replacing.guard };
    } else if (account) {
      opts = { ...opts, asUser: account };
    } else if (account === null) {
      await CloudSync.assertAccount(null);
    }
    const res = await CloudSync.api(path, opts);
    const body = await res.json().catch(() => null);
    return { status: res.status, body };
  }

  async function decryptOrNull(rec, key) {
    try { return await VaultCrypto.decryptItem(rec, key); } catch { return null; }
  }

  // Logins migrated independently on two devices get different ids: pair
  // them by what the user sees as "the same account".
  const twinKey = item => (item?.type === 'login'
    ? `${item.totp?.secret || ''}\u0000${item.title || ''}\u0000${Vault.getValue(item, 'username')}`
    : null);

  // `winner`'s password history with `loser`'s password added, or null when
  // there's nothing to keep.
  function keptPassword(winner, loser) {
    const password = Vault.getValue(loser, 'password');
    const history = winner.passwordHistory || [];
    if (!password || password === Vault.getValue(winner, 'password') || history.some(h => h.value === password)) return null;
    return [{ value: password, changedAt: loser.updatedAt || new Date().toISOString() }, ...history].slice(0, 5);
  }

  // ── Pull ────────────────────────────────────────────────────────────────

  async function pull(state, key, stats, account) {
    for (let more = true; more;) {
      const { status, body } = await api(`/vault/items?since=${state.cursor}`, undefined, account);
      if (status !== 200) throw new Error(`vault pull ${status}`);
      await VaultStore.transaction(async tx => {
        await checkRun(key, account);
        await applyPulled(tx, body.items || [], state, key, stats);
        state.cursor = body.revision ?? state.cursor;
        await saveState(state); // a later failure doesn't re-pull this page
      });
      more = !!body.more;
    }
    // Once every page is in (`readRev` final), the copies this key couldn't open.
    if (Object.keys(state.stale).length) {
      await VaultStore.transaction(async tx => {
        await checkRun(key, account);
        await settleStale(tx, state, key, stats);
        await saveState(state);
      });
    }
  }

  // A record this key can't open (`state.stale`: id → revision), written
  // before another device wrote one it can (`readRev`): left under a key the
  // account no longer uses (e.g. the 2.0 migration's, before a key change).
  // When this device holds that item readable — or deleted it —, ours
  // replaces it (a PUT / DELETE from that revision): left alone it could
  // never go up again, its id is taken. One newer than anything readable may
  // be another device's under a newer key (this one would be the stale one):
  // it stays pending, and so does a local deletion of it, until `readRev`
  // passes it. One this device doesn't hold is forgotten (unreadable here).
  // The unreadable ids this sync counted (not part of the returned stats).
  const unread = new WeakMap();
  const unreadIn = stats => { if (!unread.has(stats)) unread.set(stats, new Set()); return unread.get(stats); };

  // Records a restore found unreadable and the user was told would stay as
  // they are (`restoreUnreadable.ids`): never replaced or deleted from here,
  // for as long as they can't be read.
  async function promised(state) {
    const { restoreUnreadable } = await chrome.storage.local.get('restoreUnreadable');
    return new Set((restoreUnreadable?.ids ?? []).filter(id => state.unread[id] !== undefined));
  }

  // Those this device has something of: the items it isn't uploading
  // (`records`) and the deletions made here it isn't applying (`deletions`).
  async function held() {
    const kept = [...await promised(await loadState())];
    if (!kept.length) return { records: [], deletions: [] };
    const records = await VaultStore.listRecords();
    const tombs = await VaultStore.listTombstones();
    return { records: kept.filter(id => id in records), deletions: kept.filter(id => !(id in records) && id in tombs) };
  }

  // The user's confirmed choice to upload this device's version of the held
  // items: each goes up over the revision found unreadable. Items only — a
  // held deletion stays held, so this never deletes anything on the server.
  function release(key) {
    if (!key) throw new Error('vault is locked');
    return navigator.locks.request(SYNC_LOCK, () => navigator.locks.request('otpilot-vault', async () => {
      await checkKey(key);
      const ids = (await held()).records;
      const state = await loadState();
      for (const id of ids) {
        state.synced[id] = { rev: state.unread[id], fp: null };
        delete state.unread[id];
        delete state.stale[id];
      }
      const { restoreUnreadable } = await chrome.storage.local.get('restoreUnreadable');
      await chrome.storage.local.set({
        [STATE]: state,
        restoreUnreadable: { ...restoreUnreadable, ids: (restoreUnreadable?.ids ?? []).filter(id => !ids.includes(id)) },
      });
    }));
  }

  async function settleStale(tx, state, key, stats) {
    const local = await tx.listRecords();
    const tombs = await tx.listTombstones();
    const kept = await promised(state);
    for (const [id, rev] of Object.entries(state.stale || {})) {
      if (kept.has(id)) { delete state.stale[id]; continue; }
      const mine = local[id];
      const ours = (mine && await decryptOrNull(mine, key)) || (!mine && tombs[id]);
      if (!ours) { delete state.stale[id]; continue; }
      if (rev < (state.readRev || 0)) {
        state.synced[id] = { rev, fp: null };
        delete state.stale[id];
        delete state.unread[id];
        stats.replaced = (stats.replaced || 0) + 1;
        if (unreadIn(stats).delete(id)) stats.unreadable--; // counted when pulled in this sync
      }
    }
  }

  // Runs under the vault lock: nothing else writes records between the reads
  // and the writes below.
  async function applyPulled(tx, remote, state, key, stats) {
    const local = await tx.listRecords();
    const tombs = await tx.listTombstones();

    // Local items that never reached the server, indexed by twin key (lazily).
    let twins = null;
    const localTwins = async () => {
      if (twins) return twins;
      twins = new Map();
      for (const [id, rec] of Object.entries(local)) {
        if (state.synced[id]) continue;
        const k = twinKey(await decryptOrNull(rec, key));
        if (k && !twins.has(k)) twins.set(k, id);
      }
      return twins;
    };

    const touched = new Set(); // ids this pull wrote
    for (const r of remote) {
      touched.add(r.id);
      const known = state.synced[r.id];
      const mine = local[r.id];

      if (r.deleted) {
        delete state.stale[r.id];
        delete state.unread[r.id];
        const changedHere = !!mine && (!known || fp(mine) !== known.fp);
        if (changedHere) {
          // Edited here, deleted there: keep the edit and upload it again.
          state.synced[r.id] = { rev: r.revision, fp: null };
        } else {
          if (mine) await tx.drop(r.id);
          else if (tombs[r.id]) await tx.dropTombstone(r.id);
          delete state.synced[r.id];
          stats.deleted++;
        }
        continue;
      }

      // Never store what this device can't read (e.g. left over from a
      // previous key): it would only show up as a failed record.
      const theirs = await decryptOrNull(r.record, key);
      if (!theirs) { state.stale[r.id] = state.unread[r.id] = r.revision; stats.unreadable++; unreadIn(stats).add(r.id); continue; } // settled after the pull
      delete state.stale[r.id];
      delete state.unread[r.id];

      // Another device's record this key opens: the account used this key
      // at least up to that revision.
      if (!(mine && fp(mine) === fp(r.record))) state.readRev = Math.max(state.readRev || 0, r.revision);

      if (mine && fp(mine) === fp(r.record)) {
        // Our own upload coming back: just note its revision.
        state.synced[r.id] = { rev: r.revision, fp: fp(mine) };
        continue;
      }

      if (!mine && tombs[r.id]) {
        // Deleted here. Keep the deletion unless the server's copy changed
        // after the version we deleted (then the newer data wins).
        if (!known || r.revision <= known.rev) {
          state.synced[r.id] = { rev: r.revision, fp: null };
          continue;
        }
      }

      const changedHere = !!mine && (!known || fp(mine) !== known.fp);
      if (changedHere) {
        // Both sides changed: the newer edit wins — but shares made here
        // (their keys live only in the item, docs/sharing.md) are kept even
        // when the other side's version wins, or this device's copies of
        // the item could no longer be updated.
        const ours = await decryptOrNull(mine, key);
        if (!ours || (theirs.updatedAt || '') > (ours.updatedAt || '')) {
          const extra = (ours?.shares || []).filter(s => !(theirs.shares || []).some(t => t.id === s.id));
          if (extra.length) {
            await tx.put(r.id, await VaultCrypto.encryptItem({ ...theirs, shares: [...(theirs.shares || []), ...extra] }, key));
            state.synced[r.id] = { rev: r.revision, fp: null }; // pushes the merged item
          } else {
            await tx.put(r.id, r.record);
            state.synced[r.id] = { rev: r.revision, fp: fp(r.record) };
          }
          stats.pulled++;
        } else {
          // Ours wins — and keeps the shares the other side has that ours
          // doesn't (e.g. one the web dashboard stored while this device
          // pruned it as not created yet). One the server really dropped is
          // pruned again by VaultShares.syncOwner.
          const extra = (theirs.shares || []).filter(t => !(ours.shares || []).some(s => s.id === t.id));
          if (extra.length) await tx.put(r.id, await VaultCrypto.encryptItem({ ...ours, shares: [...(ours.shares || []), ...extra] }, key));
          state.synced[r.id] = { rev: r.revision, fp: known?.fp ?? null }; // still pushes
        }
        continue;
      }

      if (!mine) {
        // A twin migrated here under another id: keep one item, under the
        // server's id, with the newer content.
        const k = twinKey(theirs);
        const twinId = k && (await localTwins()).get(k);
        if (twinId) {
          twins.delete(k);
          stats.remapped[twinId] = r.id; // so open editors can follow the item
          const ours = await decryptOrNull(local[twinId], key);
          await tx.drop(twinId);
          // Both sides' shares stay (their keys live only in the item —
          // docs/sharing.md), whichever version's content wins.
          const shares = [...(theirs.shares || []), ...(ours?.shares || []).filter(s => !(theirs.shares || []).some(t => t.id === s.id))];
          // Related items linked on either side stay linked too.
          const links = [...new Set([...(theirs.links || []), ...(ours?.links || [])])].filter(id => id !== r.id && id !== twinId);
          // Nor is the password of the side that loses dropped: it goes to
          // the history of the one that stays.
          const oursWins = !!ours && (ours.updatedAt || '') > (theirs.updatedAt || '');
          const history = ours && keptPassword(oursWins ? ours : theirs, oursWins ? theirs : ours);
          const extra = { ...(shares.length ? { shares } : {}), ...(links.length ? { links } : {}), ...(history ? { passwordHistory: history } : {}) };
          touched.add(r.id);
          if (oursWins) {
            const rec = await VaultCrypto.encryptItem({ ...ours, id: r.id, ...extra }, key);
            await tx.put(r.id, rec);
            state.synced[r.id] = { rev: r.revision, fp: null }; // pushes ours
          } else if (history || shares.length > (theirs.shares || []).length || links.length > (theirs.links || []).length) {
            await tx.put(r.id, await VaultCrypto.encryptItem({ ...theirs, ...extra }, key));
            state.synced[r.id] = { rev: r.revision, fp: null }; // pushes what was merged in
          } else {
            await tx.put(r.id, r.record);
            state.synced[r.id] = { rev: r.revision, fp: fp(r.record) };
          }
          stats.pulled++;
          continue;
        }
      }

      await tx.put(r.id, r.record);
      state.synced[r.id] = { rev: r.revision, fp: fp(r.record) };
      stats.pulled++;
    }

    // What came in linking an id this device moved to a new one (another
    // device's older version) links the new id — pushed like any edit.
    const remapped = (await chrome.storage.local.get(REMAPPED))[REMAPPED] || {};
    if (Object.keys(remapped).length) {
      const now = await tx.listRecords();
      for (const id of touched) {
        const item = now[id] && await decryptOrNull(now[id], key);
        if (!item?.links?.some(l => remapped[l])) continue;
        const last = l => { const seen = new Set(); while (remapped[l] && !seen.has(l)) { seen.add(l); l = remapped[l]; } return l; };
        const links = [...new Set(item.links.map(last))].filter(l => l !== id);
        await tx.put(id, await VaultCrypto.encryptItem({ ...item, links }, key));
        if (state.synced[id]) state.synced[id] = { ...state.synced[id], fp: null };
      }
    }

    // Items here that link a login this pull moved to the server's id link
    // the new id (re-encrypted: the change is pushed like any edit).
    const moved = stats.remapped;
    if (Object.keys(moved).length) {
      for (const [id, rec] of Object.entries(local)) {
        if (touched.has(id) || moved[id]) continue;
        const item = await decryptOrNull(rec, key);
        if (!item?.links?.some(l => moved[l])) continue;
        const links = [...new Set(item.links.map(l => moved[l] || l))].filter(l => l !== id);
        await tx.put(id, await VaultCrypto.encryptItem({ ...item, links }, key));
      }
    }
  }

  // ── Push ────────────────────────────────────────────────────────────────

  async function countsForLimit(rec, key) {
    const item = await decryptOrNull(rec, key);
    return item ? Vault.countsForLimit(item) : true;
  }

  // A conflict the next pull can't settle because the cursor is past the
  // server's revision: move the cursor back so the item comes again. Without
  // the revision (an older server), from the start. Otherwise the same 409
  // repeats on every sync.
  async function pullFromBefore(state, key, revision, account) {
    const to = Number.isFinite(revision) ? Math.max(0, revision - 1) : 0;
    if (state.cursor <= to) return;
    state.cursor = to;
    await saveStateFor(state, key, account);
  }

  async function push(state, key, stats, account) {
    const taken = [];
    const conflicted = [];
    const local = await VaultStore.listRecords();
    const creates = [];
    const kept = await promised(state);
    for (const [id, rec] of Object.entries(local)) {
      if (kept.has(id)) continue;
      const known = state.synced[id];
      if (!known) { creates.push([id, rec]); continue; }
      if (known.fp === fp(rec)) continue;
      const { status, body } = await api(`/vault/items/${id}`, {
        method: 'PUT',
        body: JSON.stringify({ record: rec, base_revision: known.rev, counts_for_limit: await countsForLimit(rec, key) }),
      }, account);
      if (status === 200) {
        state.synced[id] = { rev: body.revision, fp: fp(rec) };
        stats.pushed++;
        await saveStateFor(state, key, account);
      } else if (status !== 409) {
        throw new Error(`vault push ${status}`);
      } else {
        // 409: the server moved on; the next pull brings it in and settles it —
        // only if the cursor isn't already past that revision (sync state
        // from another server, a lost pull): then pull from before it.
        await pullFromBefore(state, key, body?.item?.revision, account);
      }
    }

    // New items in batches, bounded by count and size.
    let batch = [];
    let bytes = 0;
    const flush = async () => {
      if (!batch.length) return;
      const items = [];
      for (const [id, rec] of batch) items.push({ id, record: rec, counts_for_limit: await countsForLimit(rec, key) });
      const { status, body } = await api('/vault/items/batch', { method: 'POST', body: JSON.stringify({ items }) }, account);
      if (status !== 200) throw new Error(`vault batch ${status}`);
      const byId = Object.fromEntries(batch);
      for (const c of body.created || []) {
        state.synced[c.id] = { rev: c.revision, fp: fp(byId[c.id]) };
        stats.pushed++;
      }
      taken.push(...(body.taken || []));
      conflicted.push(...(body.conflicts || []));
      await saveStateFor(state, key, account);
      batch = [];
      bytes = 0;
    };
    for (const entry of creates) {
      const size = JSON.stringify(entry[1]).length;
      if (batch.length >= BATCH_MAX || (batch.length && bytes + size > BATCH_BYTES)) await flush();
      batch.push(entry);
      bytes += size;
    }
    await flush();
    // `conflicts`: ids of mine already on the server that this device never
    // pulled (its cursor moved past them): pull everything again next time,
    // where the newer edit wins. Left alone they'd retry here forever.
    if (conflicted.length) { state.cursor = 0; await saveStateFor(state, key, account); }
    // `taken`: ids another account (or a collection) holds — e.g. this
    // browser was signed in to another OTPilot account with the same vault.
    // They can never go up under those ids.
    if (taken.length) stats.rehomed = await rehome(taken, conflicted, key, stats, account);

    // Local deletions.
    const tombs = await VaultStore.listTombstones();
    const done = [];
    for (const id of Object.keys(tombs)) {
      if (kept.has(id)) continue;
      const known = state.synced[id];
      if (!known) {
        // Never reached the server — unless its copy there is one this key
        // can't open, still pending (settleStale): kept until settled.
        if (!state.stale[id]) done.push(id);
        continue;
      }
      const { status } = await api(`/vault/items/${id}?base_revision=${known.rev}`, { method: 'DELETE' }, account);
      if (status === 200 || status === 404) {
        delete state.synced[id];
        done.push(id);
        stats.deleted++;
        await saveStateFor(state, key, account);
      } else if (status !== 409) {
        throw new Error(`vault delete ${status}`);
      } else {
        await pullFromBefore(state, key, null, account);
      }
    }
    if (done.length) {
      if (account !== undefined) await CloudSync.assertAccount(account);
      await VaultStore.dropTombstones(done);
    }
  }

  // What an item holds, to tell an exact copy: everything but its id and
  // dates — password history, links and shares included, so dropping a copy
  // never loses anything only it had.
  const content = item => {
    const { id, createdAt, updatedAt, ...rest } = item;
    return JSON.stringify(rest);
  };

  // Items whose id is taken on the server: one that's exactly an item already
  // synced here (the same account, migrated twice) is dropped — that one
  // stays; any other gets a new id (re-encrypted: the id is bound into the
  // record) and goes up on the next push. Items linking a moved one follow.
  async function rehome(ids, unsettled, key, stats, account) {
    let moved = 0;
    await VaultStore.transaction(async tx => {
      await checkRun(key, account);
      const recs = await tx.listRecords();
      const taken = new Set(ids);
      const items = {};
      for (const [id, rec] of Object.entries(recs)) items[id] = await decryptOrNull(rec, key);
      // Exact copies are looked for among every other item here (synced or
      // not): a move cut short last time left the old record beside its new
      // one, and that old record is dropped now instead of moved twice. Not
      // among items still in conflict with the server: the pull may yet
      // replace them.
      const skip = new Set(unsettled);
      const others = new Map();
      for (const [id, item] of Object.entries(items)) if (item && !taken.has(id) && !skip.has(id)) others.set(content(item), id);
      // Where each one goes first, so moved items linking each other follow
      // too. A move cut short last time already wrote its replacement (with
      // its links rewritten, so it no longer matches as a copy): the saved
      // mapping sends the old record there.
      const pending = (await chrome.storage.local.get(REHOME))[REHOME] || {};
      const to = {};
      const fresh = [];
      const late = [];
      for (const id of ids) {
        const item = items[id];
        if (!item) continue;
        if (pending[id] && items[pending[id]]) {
          to[id] = pending[id];
          // Edited here since its replacement was written: the edit goes on
          // in the replacement (links through the mapping) before it's dropped.
          if ((item.updatedAt || '') > (items[pending[id]].updatedAt || '')) late.push(id);
          continue;
        }
        const twin = others.get(content(item));
        if (twin) { to[id] = twin; continue; }
        to[id] = crypto.randomUUID();
        fresh.push(id);
      }
      moved = Object.keys(to).length;
      if (!moved) return;
      const relink = item => [...new Set((item.links || []).map(l => to[l] || l))];
      const puts = [];
      for (const id of [...fresh, ...late]) {
        const item = items[id];
        const links = relink(item).filter(l => l !== to[id]);
        // Shares the replacement got meanwhile (another device) stay: their keys live only in the item.
        const theirs = items[to[id]]?.shares || [];
        const shares = [...(item.shares || []), ...theirs.filter(t => !(item.shares || []).some(x => x.id === t.id))];
        puts.push([to[id], await VaultCrypto.encryptItem({ ...item, id: to[id], ...(item.links ? { links } : {}), ...(shares.length ? { shares } : {}) }, key)]);
      }
      const written = new Set(puts.map(([id]) => id));
      for (const [id, item] of Object.entries(items)) {
        if (taken.has(id) || written.has(id) || !item?.links?.some(l => to[l])) continue;
        const links = relink(item).filter(l => l !== id);
        // Not dated as an edit (a newer edit elsewhere must still win): a pulled
        // version linking the old id is translated on the way in instead.
        puts.push([id, await VaultCrypto.encryptItem({ ...item, links }, key)]);
      }
      // The mapping first (a retry finds the replacements by it), then the new
      // records and every link to them in one write, then the old records:
      // nothing ever links an id that's gone, and nothing is moved twice.
      await chrome.storage.local.set({ [REHOME]: { ...pending, ...to } });
      if (puts.length) await tx.putMany(puts);
      // Kept flat: an earlier move to an id moved now points at the newest.
      const done = (await chrome.storage.local.get(REMAPPED))[REMAPPED] || {};
      for (const [from, dest] of Object.entries(done)) if (to[dest]) done[from] = to[dest];
      await chrome.storage.local.set({ [REMAPPED]: { ...done, ...to } });
      await tx.dropMany(Object.keys(to));
      const left = { ...pending, ...to };
      for (const id of Object.keys(to)) delete left[id];
      await chrome.storage.local.set({ [REHOME]: left });
      Object.assign(stats.remapped, to);
    });
    return moved;
  }

  // Pull, then push.
  async function run(key, account) {
    const stats = { pulled: 0, pushed: 0, deleted: 0, unreadable: 0, remapped: {} };
    const state = await loadState();
    await pull(state, key, stats, account);
    if (!state.pulled) { state.pulled = true; await saveStateFor(state, key, account); }
    await push(state, key, stats, account);
    // Items that got a new id go up now, not on the next sync.
    if (stats.rehomed) await push(state, key, stats, account);
    await saveStateFor(state, key, account);
    return stats;
  }

  // A restore under way belongs to the account it started in: another one
  // signed in turns sync off (that account never gets this vault), and a sync
  // asked for while it was on doesn't run once it's off.
  async function stillOn() {
    const d = await chrome.storage.local.get(['syncEnabled', 'restoreUnfinished', 'cloudSession']);
    const other = d.restoreUnfinished?.user && d.cloudSession && d.cloudSession.user?.id !== d.restoreUnfinished.user;
    if (other) await CloudSync.deleteSyncKey();
    if (other || !d.syncEnabled) throw new Error('sync is off');
  }

  // One sync at a time per browser (Web Lock). An unfinished "Start fresh" is
  // finished first: a normal sync never runs beside it.
  // `onlyIfOn`: the automatic sync, which only runs while sync is on — checked
  // under the lock, since a cancellation (another account) may have turned it
  // off after the caller looked. (Sharing syncs on request, sync on or not.)
  // `account`: who it syncs as (captured by a caller that goes on with more
  // writes); only the vault's owner does (cloudSync.js).
  async function sync(key, { onlyIfOn = false, account } = {}) {
    account ??= await CloudSync.currentAccount();
    // Before anything is written, a "Start fresh" included.
    if ((await chrome.storage.local.get('syncEnabled')).syncEnabled && (await CloudSync.standing()) === 'unverified') {
      await CloudSync.verifyOwner(key, account);
    }
    const moved = {};
    for (;;) {
      Object.assign(moved, (await finishStartFresh(key))?.remapped);
      const stats = await navigator.locks.request(SYNC_LOCK, async () => {
        // (Asking may itself cancel it, and turn sync off.)
        if (await CloudSync.startFreshPending()) return null;
        if (onlyIfOn) await stillOn();
        await CloudSync.claimForWrite(key, account);
        return run(key, account);
      });
      if (stats) return { ...stats, remapped: { ...moved, ...stats.remapped } };
    }
  }

  // For other writes of the account's data (the v1 blob, converting collection
  // items): never while a "Start fresh" is unfinished.
  function normally(fn) {
    return navigator.locks.request(DATA_LOCK, { mode: 'shared' }, async () => {
      if (await CloudSync.startFreshPending()) throw new Error("Start fresh isn't finished");
      return fn();
    });
  }

  const exclusively = fn => navigator.locks.request(DATA_LOCK, () => navigator.locks.request(SYNC_LOCK, fn));

  const keyHash = async key => VaultCrypto.b64e(new Uint8Array(await crypto.subtle.digest('SHA-256', VaultCrypto.b64d(key))));

  // The user confirmed "Start fresh" with `key` showing: turns sync on and
  // records the operation in one write, once no sync is under way.
  // `user`: the account it was chosen for. `intent`: from
  // CloudSync.newStartFreshIntent, taken when it was confirmed.
  // `takeOver`: the account another one's vault was confirmed for.
  async function beginStartFresh(key, user, intent, takeOver) {
    if (!key) throw new Error('vault is locked');
    await CloudSync.convertLegacyKey();
    await exclusively(async () => {
      await checkKey(key);
      await checkUser(user);
      // Sync was off: progress left by a request in flight back then is stale.
      if (!(await chrome.storage.local.get('syncEnabled')).syncEnabled) await reset();
      const mark = { id: crypto.randomUUID(), user, key: await keyHash(key), stage: 'replace', confirmedAt: Date.now() };
      if (!(await CloudSync.commitStartFresh(intent, mark, takeOver))) throw new Error('Start fresh was cancelled');
    });
  }

  async function checkUser(user) {
    const signedIn = (await chrome.storage.local.get('cloudSession')).cloudSession?.user?.id;
    if (!signedIn) throw new Error('Not signed in');
    if (signedIn !== user) throw new Error('the signed-in account changed. Choose Start fresh again');
  }

  // Whether it waits for the user: still deleting, and confirmed over a day ago
  // (or at a date that can't be trusted).
  function needsConfirmation(pending) {
    const age = Date.now() - pending?.confirmedAt;
    return pending?.stage === 'replace' && !(age >= 0 && age <= CONFIRMED_FOR);
  }

  // Confirmed again, for the account shown.
  async function confirmStartFresh(key, user) {
    if (!key) throw new Error('vault is locked');
    await exclusively(async () => {
      const pending = await CloudSync.startFreshPending();
      if (!pending) throw new Error('Start fresh was cancelled');
      await checkKey(key);
      await checkUser(user);
      if (pending.user !== user || !(await CloudSync.updateStartFresh(pending.id, { confirmedAt: Date.now(), redone: false }))) {
        throw new Error('Start fresh was cancelled');
      }
    });
  }

  // A remote disconnect / erase comes first: obeyed, and the operation stops.
  async function obeyRemoteCommand() {
    await replacing.alive(); // obeyed however old the confirmation is
    const command = await CloudSync.pendingCommand(replacing.user);
    if (!command) return;
    if (!(await CloudSync.executeCommand(command))) throw new Error("a command from the dashboard couldn't be confirmed");
    throw Object.assign(new Error('a command from the dashboard stopped it'), { remoteCommand: true });
  }

  // Finishes an unfinished "Start fresh"; null when there is none. Throws, and
  // leaves it to be retried, when it can't be finished now.
  async function finishStartFresh(key) {
    const { [START_FRESH]: any } = await chrome.storage.local.get(START_FRESH);
    if (!any) return null;
    return exclusively(async () => {
      const pending = await CloudSync.startFreshPending();
      if (!pending) {
        // Finished by someone else meanwhile, or cancelled (sync is off then).
        if (!(await chrome.storage.local.get('syncEnabled')).syncEnabled) throw new Error('Start fresh was cancelled');
        return null;
      }
      await checkKey(key);
      if (pending.key !== await keyHash(key)) {
        await CloudSync.deleteSyncKey();
        throw new Error('Start fresh was cancelled: the vault key changed');
      }
      // Cancelled, signed out, locked or re-keyed meanwhile: stop.
      const alive = async () => {
        const now = await CloudSync.startFreshPending();
        if (now?.id !== pending.id) throw new Error('Start fresh was cancelled');
        await checkKey(key);
        return now;
      };
      // This attempt's sign-in: a new one ends it (the next sync goes on).
      const signedIn = await CloudSync.currentAccount();
      replacing = {
        user: pending.user,
        account: signedIn?.user === pending.user ? signedIn : pending.user,
        alive,
        // The last word before a request goes out (apiFetch asks it under the
        // cancellation locks: read only, startFreshPending would take them).
        guard: async () => {
          const now = (await chrome.storage.local.get(START_FRESH))[START_FRESH];
          if (now?.id !== pending.id) throw new Error('Start fresh was cancelled');
          await checkKey(key);
          if (needsConfirmation(now)) throw Object.assign(new Error('it needs your confirmation again'), { needsConfirmation: true });
        },
        // Nor does it go on deleting once the confirmation runs out (a
        // computer asleep half way).
        check: async () => {
          if (needsConfirmation(await alive())) throw Object.assign(new Error('it needs your confirmation again'), { needsConfirmation: true });
        },
      };
      let blobAt = pending.blobAt;
      try {
        await obeyRemoteCommand();
        await VaultAccounts.load(key); // a 1.x list not migrated yet is moved in first
        const { items, failed } = await VaultStore.readAll(key);
        // Nothing is deleted for a vault this key can't read; a damaged item's
        // server copy is kept.
        if (failed.length && !items.length) throw new Error("the items on this device can't be read");
        const unreadable = new Set(failed);
        if (pending.stage === 'replace') {
          await replacing.check();
          await chrome.storage.local.remove([STATE, 'v1Export']);
          blobAt = await replaceBlob(key);
          await deleteServerItems(unreadable);
          await replacing.check();
          if (!(await CloudSync.updateStartFresh(pending.id, { stage: 'upload', blobAt }))) throw new Error('Start fresh was cancelled');
          await obeyRemoteCommand();
        }
        const { stats, oldKey, remapped } = await upload(key, unreadable);
        await replacing.check();
        if (oldKey) {
          // Another device put items back under a key this vault can't read:
          // replace again (never twice without asking).
          await CloudSync.updateStartFresh(pending.id, { stage: 'replace', redone: true, ...(pending.redone ? { confirmedAt: 0 } : {}) });
          throw Object.assign(new Error('another device uploaded items with an old key'), { remapped });
        }
        await chrome.storage.local.remove(START_FRESH);
        // An open popup shows it, whoever finished it (popup.js).
        // The blob's own time: what a 1.x device writes after it is still news.
        await chrome.storage.local.set({ lastSyncedAt: blobAt ?? new Date(0).toISOString(), startFreshDone: pending.id });
        return stats;
      } finally {
        replacing = null;
        // Cancelled mid-request: the reply's progress was saved after sync went off.
        if (!(await chrome.storage.local.get('syncEnabled')).syncEnabled) await chrome.storage.local.remove([STATE, 'v1Export']);
      }
    });
  }

  async function replaceBlob(key) {
    const { status, body } = await api('/accounts');
    if (status !== 200) throw new Error(`accounts ${status}`);
    // The server keeps the newest timestamp: stamp after the one it holds.
    const held = Date.parse(body?.updated_at) || 0;
    const now = new Date(Math.max(Date.now(), held + 1)).toISOString();
    const exported = v1Exportable(await VaultAccounts.load(key));
    const tombstones = (await chrome.storage.local.get('tombstones')).tombstones ?? {};
    await replacing.check();
    const res = await CloudSync.push(exported, tombstones, now, 'v2', replacing.account, replacing.guard);
    if (res?.conflict) throw new Error('the server data changed meanwhile');
    await chrome.storage.local.set({ v1Export: { snapshot: await v1Snapshot(exported), names: exported.map(a => a.name) } });
    return now;
  }

  // Deletes until a whole listing has nothing live: a 409 (another device wrote
  // the item) is read again and retried.
  async function deleteServerItems(keep) {
    for (let round = 0; ; round++) {
      let live = 0;
      for (let since = 0, more = true; more;) {
        const { status, body } = await api(`/vault/items?since=${since}`);
        if (status !== 200) throw new Error(`vault list ${status}`);
        for (const r of body.items || []) {
          if (r.deleted || keep.has(r.id)) continue;
          live++;
          const del = await api(`/vault/items/${r.id}?base_revision=${r.revision}`, { method: 'DELETE' });
          if (del.status !== 200 && del.status !== 404 && del.status !== 409) throw new Error(`vault delete ${del.status}`);
        }
        since = body.revision ?? since;
        more = !!body.more;
      }
      if (!live) return;
      if (round >= ROUNDS) throw new Error('another device keeps writing');
    }
  }

  // Until every local item (edits and additions made meanwhile too) is up and
  // readable there. `oldKey`: one stays under a key this vault can't open.
  async function upload(key, unreadable) {
    const moved = {}; // kept on a failure too: open editors follow the new ids
    let oldKey = false;
    try {
      for (let round = 0; round < ROUNDS; round++) {
        const stats = await run(key);
        Object.assign(moved, stats.remapped);
        const { synced, stale } = await loadState();
        // Edited or deleted since it went up counts too.
        const left = Object.entries(await VaultStore.listRecords())
          .filter(([id, rec]) => !unreadable.has(id) && (synced[id]?.fp !== fp(rec) || stale[id]))
          .map(([id]) => id);
        // (`stale`: deleted here, but its copy there can't be opened.)
        const deletions = Object.keys(await VaultStore.listTombstones()).filter(id => synced[id] || stale[id]);
        if (!left.length && !deletions.length) return { stats: { ...stats, remapped: moved } };
        oldKey = [...left, ...deletions].some(id => stale[id]);
      }
      if (oldKey) return { oldKey, remapped: moved };
      throw new Error("some items haven't uploaded yet");
    } catch (e) {
      throw Object.assign(e, { remapped: moved });
    }
  }

  // ── The v1 view (1.x devices) ───────────────────────────────────────────

  // Only logins with a 2FA secret exist for 1.x devices: a password-only login
  // would show there as an empty 2FA entry, and deleting that entry would
  // tombstone the real login by name. They're left out of the export and of
  // the merge with a 1.x blob.
  const v1Exportable = list => list.filter(a => a.secret);
  const v1Fields = a => ({ name: a.name, email: a.email || '', secret: a.secret, urls: a.urls || '', autofill: a.autofill !== false, category: a.category || '', domain: a.domain || '' });
  // SHA-256 of the v1 view: what's compared with the last export. Only the hash
  // is stored (the view contains secrets); names are kept for the tombstones
  // and are already in the plaintext vaultIndex.
  async function v1Snapshot(list) {
    const bytes = new TextEncoder().encode(JSON.stringify(list.map(v1Fields)));
    return VaultCrypto.b64e(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
  }

  // Forget sync progress (sync turned off, a different key adopted): the next
  // sync starts over and re-pairs items by id. CloudSync clears the same key
  // directly in contexts that don't load this file (the background worker).
  function reset() {
    return chrome.storage.local.remove(STATE);
  }

  return { STATE, held, release, sync, normally, beginStartFresh, finishStartFresh, confirmStartFresh, needsConfirmation, v1Exportable, v1Snapshot, reset };
})();
