'use strict';

// Bridge between the v1 account list the current UI works with and 2.0 vault
// items, until the item-native UI replaces it (needs vault.js, vaultCrypto.js,
// vaultKeys.js, vaultStore.js, vaultMigration.js).
//
// An "account" is the v1 shape { name, email, secret, urls, autofill, category,
// domain, _updatedAt } plus `_id` (the vault item id). Saving one only touches
// the fields the v1 UI knows: anything else on the item (a password, notes,
// extra fields, other tags) is kept.
//
// The locked-vault index (`vaultIndex`, plaintext in chrome.storage.local):
// name, URL patterns, the autofill flag and whether it has a password, for
// every login, so a page can show "Unlock to auto-fill <name>" only where the
// user has an account while the vault is locked. Secrets, passwords and
// usernames are never in it. Product decision: it
// reveals which sites the user has accounts on to anyone who can read the
// browser profile, in exchange for not prompting on every OTP page.
const VaultAccounts = (() => {
  const INDEX = 'vaultIndex';
  const STALE = 'vaultIndexStale'; // a rebuild was skipped (see rebuildIndex)
  const local = chrome.storage.local;

  function toAccount(item) {
    const acc = {
      _id: item.id,
      name: item.title || '',
      email: Vault.getValue(item, 'username'),
      secret: item.totp?.secret || '',
      urls: (item.urls || []).join('\n'),
      autofill: item.autofill !== false,
      // Submit the sign-in after filling it (the login, or its 2FA code).
      autoLogin: item.autoLogin !== false,
      category: item.tags?.[0] || '',
      moreTags: (item.tags || []).slice(1),
      password: Vault.getValue(item, 'password'),
      notes: item.notes || '',
      customFields: customFieldsOf(item),
      // Ids of related items (notes, cards…) linked from this one.
      links: [...(item.links || [])],
      // Earlier passwords (newest first), read-only here: a merge keeps the
      // other login's in this one's history.
      _history: (item.passwordHistory || []).map(h => h.value).filter(Boolean),
      _updatedAt: item.updatedAt,
    };
    if (item.iconDomain) acc.domain = item.iconDomain;
    return acc;
  }

  // The user's own fields on an item (label + value; `kind` 'password' when
  // hidden), after the type's template fields. `format: 'question'`: a
  // security question (Vault.isSecurityQuestion).
  function customFieldsOf(item) {
    return (item.fields || []).filter(f => f.custom).map(f => ({
      id: f.id, label: f.label || '', value: f.value ?? '', kind: f.kind || 'text', ...(f.section ? { section: f.section } : {}),
      ...(Vault.isSecurityQuestion(f) || Vault.isRecoveryCode(f) ? { format: f.format } : {}),
    }));
  }

  // Replaces an item's custom fields (template fields untouched). Empty rows
  // (no label and no value) are dropped. `section` groups fields under a
  // heading in the editor (none = the default "Custom fields" group).
  // A field keeps what the caller doesn't know about it (the editor sends
  // id, label, value, kind, section): the stored field with the same id
  // gives its other properties — e.g. `fill`, the page control a sign-in's
  // extra field was saved from. A caller may set `fill` (checked, fillDesc),
  // and `format: 'question'` (a security question: always hidden, no fill).
  function withCustomFields(item, list) {
    const stored = new Map((item.fields || []).filter(f => f.custom && f.id).map(f => [f.id, f]));
    const custom = (list || [])
      .map(f => {
        const section = String(f.section || '').trim().slice(0, 60);
        const kept = { ...((f.id && stored.get(f.id)) || {}) };
        for (const k of ['id', 'label', 'value', 'kind', 'custom', 'section']) delete kept[k];
        const fill = f.fill !== undefined ? fillDesc(f.fill) : null;
        if (fill) kept.fill = fill;
        else if (kept.fill !== undefined && !fillDesc(kept.fill)) delete kept.fill;
        const recovery = Vault.isRecoveryCode(f) || Vault.isRecoveryCode(kept);
        const question = Vault.isSecurityQuestion(f) || Vault.isSecurityQuestion(kept);
        if (recovery || question) { kept.format = recovery ? 'recovery-code' : 'question'; delete kept.fill; }
        const kind = recovery || question ? 'hidden' : f.kind || 'text';
        return { ...kept, id: f.id || `c-${crypto.randomUUID()}`, label: String(f.label || '').trim(), value: String(f.value ?? ''), kind, custom: true, ...(section ? { section } : {}) };
      })
      .filter(f => f.label || f.value);
    return { ...item, fields: [...(item.fields || []).filter(f => !f.custom), ...custom] };
  }

  // The page control a sign-in's extra field fills (a document type, a
  // customer number…), as forms.js describes it: { tag, type, name?, id?,
  // ac?, label? }. Only that shape, within its limits — anything else
  // (a page's or another version's data) is null. Never a password field.
  // `id` only for a control without a name.
  const FILL_TYPES = { input: ['text', 'email', 'tel', 'number'], select: ['select-one'] };
  function fillDesc(d) {
    if (!d || typeof d !== 'object' || Array.isArray(d)) return null;
    if (!Object.prototype.hasOwnProperty.call(FILL_TYPES, d.tag)) return null;
    if (typeof d.type !== 'string' || !FILL_TYPES[d.tag].includes(d.type)) return null;
    const out = { tag: d.tag, type: d.type };
    for (const [k, max] of [['name', 100], ['id', 100], ['ac', 60], ['label', 60]]) {
      if (d[k] === undefined || d[k] === '') continue;
      if (typeof d[k] !== 'string' || d[k].length > max) return null;
      out[k] = d[k];
    }
    if (out.name) delete out.id;
    if (out.ac !== undefined) {
      out.ac = out.ac.trim().toLowerCase();
      if (!out.ac || out.ac === 'on' || out.ac === 'off' || /password/.test(out.ac)) delete out.ac;
    }
    if (out.label !== undefined) {
      out.label = out.label.trim();
      if (!out.label) delete out.label;
    }
    return out.name || out.id || out.ac || out.label ? out : null;
  }

  // Applies the v1 fields of `acc` onto `item` (a copy), keeping the rest.
  // `notes` / `customFields` only when the caller has them (the popup's
  // editor): a page or a 1.x device's account leaves them as they are.
  function applyAccount(item, acc, position) {
    const next = structuredClone(item);
    next.title = acc.name || '';
    const user = Vault.getField(next, 'username');
    if (user) user.value = acc.email || '';
    // Only when the caller knows about passwords: an account from the v1 blob
    // (a 1.x device) has no `password` and must not erase the stored one.
    const pw = Vault.getField(next, 'password');
    if (pw && acc.password !== undefined && acc.password !== pw.value) {
      if (pw.value) {
        next.passwordHistory = [{ value: pw.value, changedAt: new Date().toISOString() }, ...(item.passwordHistory || [])].slice(0, 5);
      }
      pw.value = acc.password;
    }
    next.totp = acc.secret
      ? { ...(item.totp || { digits: 6, period: 30, algorithm: 'SHA1' }), secret: acc.secret }
      : null;
    next.urls = String(acc.urls || '').split('\n').map(s => s.trim()).filter(Boolean);
    next.autofill = acc.autofill !== false;
    // Only when the caller knows it (a 1.x device's account doesn't): stored
    // only when off, so items that never had it keep signing in.
    if (acc.autoLogin === false) next.autoLogin = false;
    else if (acc.autoLogin === true) delete next.autoLogin;
    const category = String(acc.category || '').trim();
    // Tags after the first: the editor's "More tags", or kept as they were
    // for callers that don't know them (a 1.x device's account).
    const others = Array.isArray(acc.moreTags) ? acc.moreTags : (item.tags || []).slice(1);
    next.tags = normalizeTags([category, ...others]);
    if (acc.domain) next.iconDomain = acc.domain; else delete next.iconDomain;
    if (typeof acc.notes === 'string') next.notes = acc.notes;
    // Passwords a merge discarded (another login's), kept in the history.
    if (Array.isArray(acc.extraPasswordHistory) && acc.extraPasswordHistory.length) {
      const now = new Date().toISOString();
      next.passwordHistory = [...acc.extraPasswordHistory.filter(Boolean).map(value => ({ value, changedAt: now })), ...(next.passwordHistory || [])].slice(0, 5);
    }
    // Related items: only when the caller has them (a page or a 1.x device
    // leaves them as they are).
    if (Array.isArray(acc.links)) {
      const links = [...new Set(acc.links.filter(id => typeof id === 'string' && id && id !== next.id))];
      if (links.length) next.links = links; else delete next.links;
    }
    const out = Array.isArray(acc.customFields) ? withCustomFields(next, acc.customFields) : next;
    out.position = position;
    return out;
  }

  // Trimmed, non-empty, no duplicates; order kept (the first is the category).
  function normalizeTags(tags) {
    return [...new Set(tags.map(t => String(t || '').trim()).filter(Boolean))];
  }

  const comparable = item => JSON.stringify({ ...item, updatedAt: null });

  function indexEntry(item) {
    return {
      id: item.id, name: item.title || '', urls: (item.urls || []).join('\n'), autofill: item.autofill !== false,
      autoLogin: item.autoLogin !== false,
      // Whether it can fill a sign-in form / a 2FA code (never the password
      // or the secret itself).
      hasPassword: !!Vault.getValue(item, 'password'),
      hasTotp: !!item.totp?.secret,
    };
  }

  async function writeIndex(items) {
    const logins = items.filter(i => i.type === 'login').sort(byPosition);
    await local.set({ [INDEX]: logins.map(indexEntry) });
  }

  // Rebuilds the index from what's stored now, under the vault lock, so two
  // writers that each saved an item can't overwrite each other's entry with
  // the list they read before saving.
  // Only with the current vault key: with a replaced one (a recovery key
  // restored while a caller was busy) every record would fail to decrypt and
  // the index would come out empty. Skipped then, and while locked — but
  // marked stale (`vaultIndexStale`), so the next unlock rebuilds it
  // (VaultLock.migrateVault).
  function rebuildIndex(key) {
    return navigator.locks.request('otpilot-vault', async () => {
      if ((await VaultKeys.getKey()) !== key) { await local.set({ [STALE]: true }); return; }
      await writeIndex((await VaultStore.readAll(key)).items);
      await local.remove(STALE);
    });
  }

  async function indexIsStale() {
    return !!(await local.get(STALE))[STALE];
  }

  async function readIndex() {
    return (await local.get(INDEX))[INDEX] || [];
  }

  const byPosition = (a, b) => (a.position ?? 0) - (b.position ?? 0);

  // Logins in order, plus the ids of records that failed to decrypt — those
  // must never be overwritten as if they were missing.
  async function readLogins(key) {
    await VaultMigration.migrate();
    const { items, failed } = await VaultStore.readAll(key);
    return { items: items.filter(i => i.type === 'login').sort(byPosition), failed: new Set(failed) };
  }

  async function loginItems(key) {
    return (await readLogins(key)).items;
  }

  // Runs `fn(tx, logins)` with the read, the checks and the writes under one
  // vault lock, so a sync, another writer or a vault key change can't land in
  // between (a write with a replaced key would leave an unreadable record).
  // `key` must still be the vault key once the lock is held — otherwise
  // (re-keyed, or locked) nothing is written and this throws.
  async function locked(key, fn) {
    await VaultMigration.migrate();
    return VaultStore.transaction(async tx => {
      if ((await VaultKeys.getKey()) !== key) throw new Error('the vault key changed');
      const items = [], failed = new Set();
      for (const [id, rec] of Object.entries(await tx.listRecords())) {
        try { items.push(await VaultCrypto.decryptItem(rec, key)); } catch { failed.add(id); }
      }
      return fn(tx, { items: items.filter(i => i.type === 'login').sort(byPosition), failed });
    });
  }

  async function putItems(tx, items, key) {
    const entries = [];
    for (const item of items) entries.push([item.id, await VaultCrypto.encryptItem(item, key)]);
    if (entries.length) await tx.putMany(entries);
  }

  // The account list, in the user's order.
  async function load(key) {
    return (await loginItems(key)).map(toAccount);
  }

  // Every item that isn't a login (notes, servers, API credentials, and types
  // a newer version added), by title. Unreadable records are left out.
  async function loadOthers(key) {
    await VaultMigration.migrate();
    const { items } = await VaultStore.readAll(key);
    return items.filter(i => i.type !== 'login')
      .sort((a, b) => (a.title || '').localeCompare(b.title || ''));
  }

  const identity = a => `${a.secret || ''}\u0000${a.name || ''}\u0000${a.email || ''}`;

  // Saves the whole v1 list. Only items that changed are re-encrypted, and only
  // ids in `knownIds` (what this caller loaded) are deleted when missing, so an
  // account added meanwhile elsewhere (a page's "Add to OTPilot") is kept.
  // Assigns `_id` to new accounts in place.
  async function save(accounts, key, knownIds = new Set()) {
    await locked(key, async (tx, logins) => {
      const { changed, removed, ids } = planFrom(accounts, logins, knownIds);
      await putItems(tx, changed, key);
      const deletedAt = new Date().toISOString();
      for (const id of removed) await tx.remove(id, deletedAt);
      ids.forEach((id, i) => { if (id) accounts[i]._id = id; });
    });
    await rebuildIndex(key);
    return accounts;
  }

  // What save() would write: the items to store, the ids to delete, and the
  // item id of each account (null for an unreadable one, left alone).
  function planFrom(accounts, { items, failed }, knownIds) {
    const existing = new Map(items.map(i => [i.id, i]));
    // Accounts from the v1 sync blob carry no _id, or another device's: pair
    // them with the local item they correspond to instead of replacing it
    // (and losing its password, notes, other fields). Two passes, so a loose
    // match can never take an item that another incoming account matches
    // exactly: first secret + name + email, then — for what's left — the
    // secret alone, only when exactly one local item and one incoming account
    // share it.
    const pairs = new Map(); // account index -> local item
    const free = new Map(items.map(i => [i.id, i]));
    accounts.forEach((acc, idx) => {
      if (acc._id && existing.has(acc._id)) { pairs.set(idx, existing.get(acc._id)); free.delete(acc._id); }
    });
    accounts.forEach((acc, idx) => {
      if (pairs.has(idx) || (acc._id && failed.has(acc._id))) return;
      const match = [...free.values()].find(i => identity(toAccount(i)) === identity(acc));
      if (match) { pairs.set(idx, match); free.delete(match.id); }
    });
    const bySecret = (list, secretOf) => list.reduce((m, x) => {
      const sec = secretOf(x);
      if (sec) m.set(sec, [...(m.get(sec) || []), x]);
      return m;
    }, new Map());
    const freeBySecret = bySecret([...free.values()], i => i.totp?.secret);
    const unpaired = accounts.map((acc, idx) => idx).filter(idx => !pairs.has(idx) && !(accounts[idx]._id && failed.has(accounts[idx]._id)));
    const unpairedBySecret = bySecret(unpaired, idx => accounts[idx].secret);
    for (const [sec, idxs] of unpairedBySecret) {
      const candidates = freeBySecret.get(sec) || [];
      if (idxs.length === 1 && candidates.length === 1) { pairs.set(idxs[0], candidates[0]); free.delete(candidates[0].id); }
    }

    const changed = [];
    const ids = accounts.map((acc, position) => {
      if (acc._id && failed.has(acc._id)) return null; // unreadable record: leave it alone
      const base = pairs.get(position) || Vault.newItem('login', acc._id ? { id: acc._id } : {});
      const next = applyAccount(base, acc, position);
      if (!existing.has(base.id) || comparable(next) !== comparable(existing.get(base.id))) {
        next.updatedAt = acc._updatedAt || new Date().toISOString();
        changed.push(next);
      }
      return base.id;
    });
    const kept = new Set(accounts.map((a, i) => ids[i] ?? a._id));
    const removed = [...knownIds].filter(id => existing.has(id) && !kept.has(id));
    return { changed, removed, ids };
  }

  // One account from a page ("Add to OTPilot"). Skips a secret already saved.
  // Returns the account's position in the list (`info.duplicate`: it was there
  // already, nothing written).
  async function add(acc, key, info = {}) {
    const index = await locked(key, async (tx, { items }) => {
      const dup = items.findIndex(i => i.totp?.secret && i.totp.secret === acc.secret);
      if (dup !== -1) { info.duplicate = true; return dup; }
      const position = items.length ? (items[items.length - 1].position ?? items.length - 1) + 1 : 0;
      const item = applyAccount(Vault.newItem('login'), acc, position);
      item.updatedAt = new Date().toISOString();
      await putItems(tx, [item], key);
      return items.length;
    });
    await rebuildIndex(key);
    return index;
  }

  // A restore over a 1.x device's blob: the vault just downloaded is the
  // truth, and the blob only adds the 2FA codes it lacks. No stored item is
  // ever changed or deleted, so nothing can be lost; what a 1.x device edited
  // (a name, the websites) on a code the vault has is not brought over.
  // Skipped: a secret some item holds, and a login a tombstone says was
  // deleted (the blob's, by name, or this browser's `deletedIds`). One with
  // the name and username of a login is added as "<name> (conflict)". Retried,
  // the secrets are there, so nothing is added twice.
  async function addMissing(accounts, key, { tombstones = {}, deletedIds = [] } = {}) {
    const secretOf = s => String(s || '').replace(/\s+/g, '').toUpperCase();
    await VaultMigration.migrate();
    await VaultStore.transaction(async tx => {
      if ((await VaultKeys.getKey()) !== key) throw new Error('the vault key changed');
      const items = [];
      for (const rec of Object.values(await tx.listRecords())) {
        try { items.push(await VaultCrypto.decryptItem(rec, key)); } catch { /* unreadable */ }
      }
      const secrets = new Set(items.map(i => secretOf(i.totp?.secret)));
      const logins = items.filter(i => i.type === 'login').map(toAccount);
      let position = Math.max(-1, ...items.map(i => i.position ?? 0));
      const added = [];
      for (const { _id, links, ...acc } of accounts) {
        const secret = secretOf(acc.secret);
        if (!secret || secrets.has(secret) || deletedIds.includes(_id)) continue;
        if (tombstones[acc.name] && tombstones[acc.name] >= (acc._updatedAt || '')) continue;
        const taken = logins.some(l => l.name === acc.name && l.email === (acc.email || ''));
        const item = applyAccount(Vault.newItem('login'), taken ? { ...acc, name: `${acc.name} (conflict)` } : acc, ++position);
        item.updatedAt = acc._updatedAt || new Date().toISOString();
        added.push(item);
      }
      await putItems(tx, added, key);
    });
    await rebuildIndex(key);
  }

  // One new item of any type from a page (an API key). The read, the checks
  // and the write run under one vault lock, with `key` still the vault key
  // (else nothing is written and this throws). `check(items)` gets every
  // decrypted item — logins and others, for duplicates and the login to link —
  // and returns null to write `item`, or a reason not to.
  // → { ok: true, id } | { ok: false, reason }
  async function addItem(item, key, check = () => null) {
    await VaultMigration.migrate();
    return VaultStore.transaction(async tx => {
      if ((await VaultKeys.getKey()) !== key) throw new Error('the vault key changed');
      const records = await tx.listRecords();
      if (Object.prototype.hasOwnProperty.call(records, item.id)) return { ok: false, reason: 'id' };
      const items = [];
      for (const rec of Object.values(records)) {
        try { items.push(await VaultCrypto.decryptItem(rec, key)); } catch { /* unreadable: not counted */ }
      }
      const reason = await check(items);
      if (reason) return { ok: false, reason };
      const next = { ...structuredClone(item), updatedAt: new Date().toISOString() };
      await putItems(tx, [next], key);
      return { ok: true, id: next.id };
    });
  }

  // Changes one stored item under the vault lock: `change(item, items)`
  // returns the next item, or a string (the reason nothing is written).
  // → { ok: true, id } | { ok: false, reason } ('gone' when it doesn't exist).
  async function changeItem(id, key, change) {
    await VaultMigration.migrate();
    return VaultStore.transaction(async tx => {
      if ((await VaultKeys.getKey()) !== key) throw new Error('the vault key changed');
      const items = [];
      for (const rec of Object.values(await tx.listRecords())) {
        try { items.push(await VaultCrypto.decryptItem(rec, key)); } catch { /* unreadable */ }
      }
      const item = items.find(i => i.id === id);
      if (!item) return { ok: false, reason: 'gone' };
      const next = await change(structuredClone(item), items);
      if (typeof next === 'string') return { ok: false, reason: next };
      next.updatedAt = new Date().toISOString();
      await putItems(tx, [next], key);
      return { ok: true, id };
    });
  }

  // Several items written together, under one vault lock with `key` still the
  // vault key: `change(items)` gets every decrypted item and returns the items
  // to write (new or changed), or a string (the reason nothing is written).
  // → { ok: true, ids } | { ok: false, reason }
  async function changeItems(key, change) {
    await VaultMigration.migrate();
    const res = await VaultStore.transaction(async tx => {
      if ((await VaultKeys.getKey()) !== key) throw new Error('the vault key changed');
      const items = [];
      for (const rec of Object.values(await tx.listRecords())) {
        try { items.push(await VaultCrypto.decryptItem(rec, key)); } catch { /* unreadable */ }
      }
      const next = await change(structuredClone(items));
      if (typeof next === 'string') return { ok: false, reason: next };
      const now = new Date().toISOString();
      for (const n of next) n.updatedAt = now;
      await putItems(tx, next, key);
      return { ok: true, ids: next.map(n => n.id) };
    });
    if (res.ok) await rebuildIndex(key);
    return res;
  }

  // Deletes one stored item (any type) by id, under the vault lock with `key`
  // still the vault key: its record goes and a tombstone takes its place
  // (sync deletes it everywhere). Nothing else is rewritten. → the deleted
  // item (`{}` when it couldn't be decrypted), or null when it was gone.
  async function removeItem(id, key) {
    await VaultMigration.migrate();
    const removed = await VaultStore.transaction(async tx => {
      if ((await VaultKeys.getKey()) !== key) throw new Error('the vault key changed');
      const rec = (await tx.listRecords())[id];
      if (!rec) return null;
      let item = {};
      try { item = await VaultCrypto.decryptItem(rec, key); } catch { /* unreadable: deleted all the same */ }
      await tx.remove(id);
      return item;
    });
    if (removed) await rebuildIndex(key);
    return removed;
  }

  // Updates one account if it still matches `expected` (the v1 fields the
  // caller saw). Returns false if it changed or disappeared meanwhile.
  // `patch` may be a function of the stored item, called under the lock: a
  // patch built from the item as it is now (a sync may have changed it since
  // the caller read it).
  async function update(id, expected, patch, key) {
    const ok = await locked(key, async (tx, { items }) => {
      const item = items.find(i => i.id === id);
      if (!item) return false;
      const current = toAccount(item);
      const same = ['name', 'secret', 'urls', 'email'].every(k => (current[k] ?? '') === (expected[k] ?? ''));
      if (!same) return false;
      const changes = typeof patch === 'function' ? patch(item) : patch;
      if (!changes) return false; // refused by the caller
      const next = applyAccount(item, { ...current, ...changes }, item.position ?? 0);
      next.updatedAt = new Date().toISOString();
      await putItems(tx, [next], key);
      return true;
    });
    if (ok) await rebuildIndex(key);
    return ok;
  }

  return { customFieldsOf, withCustomFields, fillDesc, load, loadOthers, save, add, addItem, addMissing, changeItem, changeItems, removeItem, update, writeIndex, rebuildIndex, indexIsStale, readIndex, toAccount, normalizeTags };
})();
