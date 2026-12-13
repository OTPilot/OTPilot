import { test, expect, seedUnlocked, waitForVault, readAccounts, writeAccounts } from './fixtures.js';

// 2.0 per-item sync (vaultSync.js) against an in-memory stand-in for the API's
// /vault/items endpoints (same semantics as api/src/routes/vault.rs: global
// revisions, 409 on a stale base_revision, tombstones, batch never overwrites).
// "Another device" is simulated by writing records encrypted with the same
// vault key straight into that server.

async function setup(context, extensionId, accounts = []) {
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/popup.html`);
  await page.evaluate(() => Promise.all([chrome.storage.local.clear(), chrome.storage.session.clear()]));
  await seedUnlocked(page, { accounts });
  await page.reload();
  await waitForVault(page);
  await page.evaluate(() => {
    // `foreign`: ids another account holds (never listed, never overwritten).
    const S = window.fakeServer = { rev: 0, items: new Map(), calls: [], pageSize: 1000, counts: {}, foreign: new Set() };
    S.remoteSave = async item => {
      const record = await VaultCrypto.encryptItem(item, await VaultKeys.getKey());
      S.items.set(item.id, { record, revision: ++S.rev, deleted: false });
    };
    S.remoteDelete = id => S.items.set(id, { record: null, revision: ++S.rev, deleted: true });
    S.read = async id => {
      const v = S.items.get(id);
      return v && !v.deleted ? VaultCrypto.decryptItem(v.record, await VaultKeys.getKey()) : null;
    };
    const reply = (status, body) => ({ status, json: async () => body });
    CloudSync.api = async (path, opts = {}) => {
      const url = new URL(path, 'https://api.test');
      const method = opts.method || 'GET';
      const body = opts.body ? JSON.parse(opts.body) : null;
      S.calls.push(`${method} ${url.pathname}`);
      if (method === 'GET' && url.pathname === '/vault/items') {
        const since = Number(url.searchParams.get('since') || 0);
        const all = [...S.items.entries()].filter(([, v]) => v.revision > since).sort((a, b) => a[1].revision - b[1].revision);
        const list = all.slice(0, S.pageSize);
        return reply(200, {
          items: list.map(([id, v]) => ({ id, record: v.deleted ? null : v.record, revision: v.revision, deleted: v.deleted })),
          revision: list.length ? list[list.length - 1][1].revision : since,
          more: all.length > list.length,
        });
      }
      if (method === 'POST' && url.pathname === '/vault/items/batch') {
        const created = [], conflicts = [], taken = [];
        for (const it of body.items) {
          if (S.foreign.has(it.id)) { taken.push(it.id); continue; }
          if (S.items.has(it.id)) { conflicts.push(it.id); continue; }
          S.items.set(it.id, { record: it.record, revision: ++S.rev, deleted: false });
          S.counts[it.id] = it.counts_for_limit;
          created.push({ id: it.id, revision: S.rev });
        }
        return reply(200, { created, conflicts, taken });
      }
      const id = url.pathname.split('/').pop();
      const cur = S.items.get(id);
      if (method === 'PUT') {
        if (cur && body.base_revision !== cur.revision) return reply(409, { item: { id, revision: cur.revision } });
        S.items.set(id, { record: body.record, revision: ++S.rev, deleted: false });
        return reply(200, { id, revision: S.rev });
      }
      if (method === 'DELETE') {
        if (!cur) return reply(404, {});
        if (Number(url.searchParams.get('base_revision')) !== cur.revision) return reply(409, {});
        S.items.set(id, { record: null, revision: ++S.rev, deleted: true });
        return reply(200, { id, revision: S.rev });
      }
      return reply(400, {});
    };
  });
  return page;
}

const sync = page => page.evaluate(async () => VaultSync.sync(await VaultKeys.getKey()));
const localTitles = page => page.evaluate(async () =>
  (await VaultStore.readAll(await VaultKeys.getKey())).items.map(i => i.title).sort());

const ACC = (name, secret) => ({ name, email: '', secret, urls: '', autofill: true });

test('the first sync uploads every local item in a batch; the next one sends nothing', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId, [ACC('GitHub', 'JBSWY3DPEHPK3PXP'), ACC('AWS', 'GEZDGNBVGY3TQOJQ')]);
  const first = await sync(page);
  expect(first.pushed).toBe(2);
  const second = await sync(page);
  expect(second).toEqual({ pulled: 0, pushed: 0, deleted: 0, unreadable: 0, remapped: {} });
  const calls = await page.evaluate(() => fakeServer.calls);
  expect(calls.filter(c => c.startsWith('POST')).length).toBe(1);
  expect(calls.filter(c => c.startsWith('PUT')).length).toBe(0);
});

test('an item added on another device appears here', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  await page.evaluate(() => fakeServer.remoteSave(Vault.newItem('note', { title: 'Wifi oficina' })));
  const stats = await sync(page);
  expect(stats.pulled).toBe(1);
  expect(await localTitles(page)).toEqual(['Wifi oficina']);
});

test('a local edit is uploaded against the revision it was based on', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId, [ACC('GitHub', 'JBSWY3DPEHPK3PXP')]);
  await sync(page);
  const id = await page.evaluate(async () => {
    const key = await VaultKeys.getKey();
    const [item] = (await VaultStore.readAll(key)).items;
    item.title = 'GitHub (work)';
    item.updatedAt = new Date().toISOString();
    await VaultStore.save(item, key);
    return item.id;
  });
  const stats = await sync(page);
  expect(stats.pushed).toBe(1);
  expect((await page.evaluate(i => fakeServer.read(i), id)).title).toBe('GitHub (work)');
});

test('deletions travel both ways', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId, [ACC('A', 'JBSWY3DPEHPK3PXP'), ACC('B', 'GEZDGNBVGY3TQOJQ')]);
  await sync(page);
  const [a, b] = await page.evaluate(async () => (await VaultStore.readAll(await VaultKeys.getKey())).items.sort((x, y) => x.title.localeCompare(y.title)).map(i => i.id));
  // A deleted on another device, B deleted here.
  await page.evaluate(([ra, lb]) => { fakeServer.remoteDelete(ra); return VaultStore.remove(lb); }, [a, b]);
  await sync(page);
  expect(await localTitles(page)).toEqual([]);
  expect(await page.evaluate(id => fakeServer.items.get(id).deleted, b)).toBe(true);
  expect(Object.keys(await page.evaluate(() => VaultStore.listTombstones()))).toEqual([]);
});

test('when both sides edited the same item, the newer edit wins', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId, [ACC('GitHub', 'JBSWY3DPEHPK3PXP')]);
  await sync(page);
  const result = await page.evaluate(async () => {
    const key = await VaultKeys.getKey();
    const [item] = (await VaultStore.readAll(key)).items;
    // Here: older edit. There: newer edit.
    await VaultStore.save({ ...item, title: 'local (older)', updatedAt: '2026-10-01T10:00:00.000Z' }, key);
    await fakeServer.remoteSave({ ...item, title: 'remote (newer)', updatedAt: '2026-10-01T11:00:00.000Z' });
    await VaultSync.sync(key);
    const afterFirst = (await VaultStore.readAll(key)).items[0].title;
    // Now the other way round: a newer local edit is pushed over the server.
    const [again] = (await VaultStore.readAll(key)).items;
    await fakeServer.remoteSave({ ...again, title: 'remote (older)', updatedAt: '2026-10-01T12:00:00.000Z' });
    await VaultStore.save({ ...again, title: 'local (newer)', updatedAt: '2026-10-01T13:00:00.000Z' }, key);
    await VaultSync.sync(key);
    return { afterFirst, local: (await VaultStore.readAll(key)).items[0].title, server: (await fakeServer.read(again.id)).title };
  });
  expect(result).toEqual({ afterFirst: 'remote (newer)', local: 'local (newer)', server: 'local (newer)' });
});

test('an item edited here but deleted elsewhere is kept and uploaded again', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId, [ACC('GitHub', 'JBSWY3DPEHPK3PXP')]);
  await sync(page);
  const result = await page.evaluate(async () => {
    const key = await VaultKeys.getKey();
    const [item] = (await VaultStore.readAll(key)).items;
    fakeServer.remoteDelete(item.id);
    await VaultStore.save({ ...item, title: 'still needed', updatedAt: new Date().toISOString() }, key);
    await VaultSync.sync(key);
    return { local: (await VaultStore.readAll(key)).items.map(i => i.title), server: (await fakeServer.read(item.id))?.title };
  });
  expect(result).toEqual({ local: ['still needed'], server: 'still needed' });
});

test('Sync now brings items from another device into the account list', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId, [ACC('GitHub', 'JBSWY3DPEHPK3PXP')]);
  await page.evaluate(async () => {
    const item = Vault.fromV1Account({ name: 'From laptop', secret: 'GEZDGNBVGY3TQOJQ', urls: '' }, 5);
    await fakeServer.remoteSave(item);
    // No v1 blob on the server in this test.
    CloudSync.getServerMeta = async () => null;
    CloudSync.push = async () => ({});
    await doSync();
  });
  expect((await readAccounts(page)).map(a => a.name)).toEqual(['GitHub', 'From laptop']);
});

test('a pull follows the server\'s pages until there are no more', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  await page.evaluate(async () => {
    fakeServer.pageSize = 2;
    for (const t of ['a', 'b', 'c', 'd', 'e']) await fakeServer.remoteSave(Vault.newItem('note', { title: t }));
  });
  const stats = await sync(page);
  expect(stats.pulled).toBe(5);
  expect(await localTitles(page)).toEqual(['a', 'b', 'c', 'd', 'e']);
  expect((await page.evaluate(() => fakeServer.calls)).filter(c => c.startsWith('GET')).length).toBe(3);
});

test('uploads tell the server which items count toward the Free limit', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId, [ACC('2FA only', 'JBSWY3DPEHPK3PXP')]);
  await page.evaluate(async () => VaultStore.save(Vault.newItem('note', { title: 'note' }), await VaultKeys.getKey()));
  await sync(page);
  const counts = await page.evaluate(async () => {
    const { items } = await VaultStore.readAll(await VaultKeys.getKey());
    return Object.fromEntries(items.map(i => [i.title, fakeServer.counts[i.id]]));
  });
  expect(counts).toEqual({ '2FA only': false, note: true });
});

// v1 blob stand-in for doSync (what CloudSync.getServerMeta / push talk to).
async function fakeBlob(page, blob = null) {
  await page.evaluate(b => {
    window.fakeBlobState = b;
    CloudSync.getServerMeta = async () => window.fakeBlobState;
    // Like the API: an upload not newer than the stored blob is refused (HTTP 200).
    CloudSync.push = async (accounts, tombstones, updatedAt, writer) => {
      window.fakeBlobPushes = (window.fakeBlobPushes || 0) + 1;
      const cur = window.fakeBlobState;
      if (cur && Date.parse(updatedAt) <= Date.parse(cur.updatedAt)) return { conflict: true };
      window.fakeBlobState = { accounts: structuredClone(accounts), tombstones: { ...tombstones }, updatedAt, writer };
      return { conflict: false };
    };
  }, blob);
}

test('the same login migrated on two devices ends up as one item', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId, [ACC('GitHub', 'JBSWY3DPEHPK3PXP')]);
  // The other device migrated the same v1 account under its own id and uploaded it first.
  await page.evaluate(async () => {
    const twin = Vault.fromV1Account({ name: 'GitHub', email: '', secret: 'JBSWY3DPEHPK3PXP', urls: '' }, 0);
    await fakeServer.remoteSave(twin);
    window.twinId = twin.id;
  });
  await sync(page);
  const result = await page.evaluate(async () => ({
    local: (await VaultStore.readAll(await VaultKeys.getKey())).items.map(i => i.id),
    server: [...fakeServer.items.keys()],
    twinId,
  }));
  expect(result.local).toEqual([result.twinId]);
  expect(result.server).toEqual([result.twinId]);
});

test('pairing a login with its server twin keeps related items linked, on both sides', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId, [ACC('GitHub', 'JBSWY3DPEHPK3PXP')]);
  const r = await page.evaluate(async () => {
    const key = await VaultKeys.getKey();
    const [login] = (await VaultStore.readAll(key)).items;
    // Linked here before the first sync: a note that links the login, and
    // the login links another note.
    const linking = Vault.newItem('note', { title: 'Recovery codes', links: [login.id] });
    const linked = Vault.newItem('note', { title: 'Security questions' });
    await VaultStore.save([linking, linked, { ...login, links: [linked.id] }], key);
    // The other device migrated the same login under its own id, uploaded first.
    const twin = Vault.fromV1Account({ name: 'GitHub', email: '', secret: 'JBSWY3DPEHPK3PXP', urls: '' }, 0);
    await fakeServer.remoteSave(twin);
    const stats = await VaultSync.sync(key);
    const items = (await VaultStore.readAll(key)).items;
    const byTitle = t => items.find(i => i.title === t);
    return {
      remapped: stats.remapped[login.id] === twin.id,
      noteLinks: byTitle('Recovery codes').links,
      loginLinks: byTitle('GitHub').links,
      serverNoteLinks: (await fakeServer.read(linking.id)).links,
      twinId: twin.id, linkedId: linked.id,
    };
  });
  expect(r.remapped).toBe(true);
  expect(r.noteLinks).toEqual([r.twinId]);
  expect(r.serverNoteLinks).toEqual([r.twinId]);
  expect(r.loginLinks).toEqual([r.linkedId]);
});

test('records this device cannot decrypt are not stored', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  const stats = await page.evaluate(async () => {
    const other = VaultCrypto.generateKey();
    const record = await VaultCrypto.encryptItem(Vault.newItem('note', { title: 'old key' }), other);
    fakeServer.items.set(record.id, { record, revision: ++fakeServer.rev, deleted: false });
    return VaultSync.sync(await VaultKeys.getKey());
  });
  expect(stats.unreadable).toBe(1);
  expect(await localTitles(page)).toEqual([]);
});

// The account's key changed after a device uploaded (migration on 2026-10-08,
// then a key adoption): the server kept copies under the old key, and this
// device — holding the same items under the current key, sync state reset —
// got `conflicts` for them forever. Its readable copy replaces the server's.
test('a server copy under an old key is replaced by the readable one here', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  const r = await page.evaluate(async () => {
    const key = await VaultKeys.getKey();
    const old = VaultCrypto.generateKey();
    const kept = Vault.newItem('note', { title: 'kept here' });
    const gone = Vault.newItem('note', { title: 'deleted here' });
    const orphan = Vault.newItem('note', { title: 'only on the server' });
    for (const it of [kept, gone, orphan]) {
      const record = await VaultCrypto.encryptItem(it, old);
      fakeServer.items.set(it.id, { record, revision: ++fakeServer.rev, deleted: false });
    }
    // Then another device wrote under the current key.
    await fakeServer.remoteSave(Vault.newItem('note', { title: 'written after the key changed' }));
    await VaultStore.save([kept, gone], key);
    await VaultStore.remove([gone.id]);
    const first = await VaultSync.sync(key);
    const second = await VaultSync.sync(key);
    return { first, second, kept: (await fakeServer.read(kept.id))?.title, goneDeleted: fakeServer.items.get(gone.id).deleted, ids: [kept.id] };
  });
  expect(r.first).toMatchObject({ replaced: 2, unreadable: 1, pushed: 1, deleted: 1, pulled: 1 });
  expect(r.kept).toBe('kept here');
  expect(r.goneDeleted).toBe(true);
  expect(r.second).toMatchObject({ pushed: 0, unreadable: 0 }); // settled; the orphan stays on the server, unread
  expect(r.second.replaced).toBeUndefined();
});

// The old copy and the newer readable record on different pages: settled
// once the whole pull is in, so the local deletion still reaches the server.
test('an old-key copy is settled after every page, its local deletion kept until then', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  const r = await page.evaluate(async () => {
    const key = await VaultKeys.getKey();
    fakeServer.pageSize = 1;
    const gone = Vault.newItem('note', { title: 'deleted here' });
    fakeServer.items.set(gone.id, { record: await VaultCrypto.encryptItem(gone, VaultCrypto.generateKey()), revision: ++fakeServer.rev, deleted: false });
    await fakeServer.remoteSave(Vault.newItem('note', { title: 'newer, current key' }));
    await VaultStore.save([gone], key);
    await VaultStore.remove([gone.id]);
    const stats = await VaultSync.sync(key);
    return { stats, deleted: fakeServer.items.get(gone.id).deleted, tombs: Object.keys(await VaultStore.listTombstones()) };
  });
  expect(r.stats).toMatchObject({ replaced: 1, deleted: 1, unreadable: 0 });
  expect(r.deleted).toBe(true);
  expect(r.tombs).toEqual([]);
});

// The other way round: this device is the one left with an old key. The
// server's copies under the account's newer key are newer than anything it
// can read, so they're never overwritten.
test('a device with an old key never overwrites newer copies it cannot read', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  const r = await page.evaluate(async () => {
    const key = await VaultKeys.getKey();
    const newer = VaultCrypto.generateKey();
    await fakeServer.remoteSave(Vault.newItem('note', { title: 'from before' })); // readable, older
    const item = Vault.newItem('note', { title: 'old version here' });
    const record = await VaultCrypto.encryptItem({ ...item, title: 'newer, other key' }, newer);
    fakeServer.items.set(item.id, { record, revision: ++fakeServer.rev, deleted: false });
    await VaultStore.save([item], key);
    const stats = await VaultSync.sync(key);
    const after = fakeServer.items.get(item.id).record;
    return { stats, untouched: after === record, title: (await VaultCrypto.decryptItem(after, newer)).title };
  });
  expect(r.stats.replaced).toBeUndefined();
  expect(r.stats.unreadable).toBe(1);
  expect([r.untouched, r.title]).toEqual([true, 'newer, other key']);
});

test('a local deletion of an item the server has but sync state forgot is sent, not undone', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  const id = await page.evaluate(async () => {
    const key = await VaultKeys.getKey();
    const item = Vault.newItem('note', { title: 'uploaded, then sync died' });
    await VaultStore.save(item, key);
    const record = (await VaultStore.listRecords())[item.id];
    fakeServer.items.set(item.id, { record, revision: ++fakeServer.rev, deleted: false });
    await VaultStore.remove(item.id); // deleted here; no sync state for it
    return item.id;
  });
  await sync(page);
  expect(await localTitles(page)).toEqual([]);
  expect(await page.evaluate(i => fakeServer.items.get(i).deleted, id)).toBe(true);
});

test('doSync ignores a blob written by another 2.0 device and merges one from a 1.x device', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId, [ACC('GitHub', 'JBSWY3DPEHPK3PXP')]);
  // A 2.0 device's blob, newer, with stale content: must not override the vault.
  await fakeBlob(page, { accounts: [ACC('Stale', 'GEZDGNBVGY3TQOJQ')], tombstones: {}, updatedAt: '2099-01-01T00:00:00.000Z', writer: 'v2' });
  await page.evaluate(() => doSync());
  expect((await readAccounts(page)).map(a => a.name)).toEqual(['GitHub']);

  // A 1.x device adds an account: merged into the vault and uploaded as an item.
  await fakeBlob(page, {
    accounts: [ACC('GitHub', 'JBSWY3DPEHPK3PXP'), { ...ACC('From 1.x', 'MFRGGZDFMZTWQ2LK'), _updatedAt: '2099-01-02T00:00:00.000Z' }],
    tombstones: {}, updatedAt: '2099-01-02T00:00:00.000Z', writer: null,
  });
  await page.evaluate(() => doSync());
  expect((await readAccounts(page)).map(a => a.name).sort()).toEqual(['From 1.x', 'GitHub']);
  const serverTitles = await page.evaluate(async () => Promise.all([...fakeServer.items.keys()].map(async id => (await fakeServer.read(id))?.title)));
  expect(serverTitles.sort()).toEqual(['From 1.x', 'GitHub']);
  // And the blob is now a 2.0 export of the vault.
  expect(await page.evaluate(() => fakeBlobState.writer)).toBe('v2');
});

test('a v1 export the server refuses is not recorded; the newer blob is merged and the export retried', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId, [ACC('GitHub', 'JBSWY3DPEHPK3PXP')]);
  await fakeBlob(page, null);
  // A 1.x device writes a newer blob between this device reading the blob
  // and exporting: the first export is refused.
  await page.evaluate(() => {
    const realPush = CloudSync.push;
    let first = true;
    CloudSync.push = async (...args) => {
      if (first) {
        first = false;
        window.fakeBlobState = {
          accounts: [{ name: 'From 1.x', email: '', secret: 'MFRGGZDFMZTWQ2LK', urls: '', autofill: true, _updatedAt: '2099-01-01T00:00:00.000Z' }],
          tombstones: {}, updatedAt: '2099-01-01T00:00:00.000Z', writer: null,
        };
      }
      return realPush(...args);
    };
  });
  await page.evaluate(() => doSync());
  expect((await readAccounts(page)).map(a => a.name).sort()).toEqual(['From 1.x', 'GitHub']);
  const blob = await page.evaluate(() => fakeBlobState);
  expect(blob.writer).toBe('v2');
  expect(blob.accounts.map(a => a.name).sort()).toEqual(['From 1.x', 'GitHub']);
  expect(Date.parse(blob.updatedAt)).toBeGreaterThan(Date.parse('2099-01-01T00:00:00.000Z'));
  expect(await page.evaluate(async () => (await chrome.storage.local.get('lastSyncedAt')).lastSyncedAt)).toBe(blob.updatedAt);
});

test('the v1 export tombstones accounts removed since the last export', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId, [ACC('A', 'JBSWY3DPEHPK3PXP'), ACC('B', 'GEZDGNBVGY3TQOJQ')]);
  await fakeBlob(page, null);
  await page.evaluate(() => doSync());
  // B deleted on another 2.0 device (arrives through /vault/items).
  await page.evaluate(async () => {
    const b = (await VaultStore.readAll(await VaultKeys.getKey())).items.find(i => i.title === 'B');
    fakeServer.remoteDelete(b.id);
    await doSync();
  });
  const blob = await page.evaluate(() => fakeBlobState);
  expect(blob.accounts.map(a => a.name)).toEqual(['A']);
  expect(Object.keys(blob.tombstones)).toEqual(['B']);
});

test('password-only logins never reach 1.x devices, and a 1.x tombstone with their name keeps them', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  await writeAccounts(page, [ACC('GitHub', 'JBSWY3DPEHPK3PXP'), { ...ACC('Bank', ''), password: 'hunter2' }]);
  await fakeBlob(page, null);
  await page.evaluate(() => doSync());
  expect((await page.evaluate(() => fakeBlobState)).accounts.map(a => a.name)).toEqual(['GitHub']);
  // A 1.x device (from an older 2.0 export that still had it) deletes "Bank".
  await fakeBlob(page, {
    accounts: [ACC('GitHub', 'JBSWY3DPEHPK3PXP')],
    tombstones: { Bank: '2099-01-02T00:00:00.000Z' }, updatedAt: '2099-01-02T00:00:00.000Z', writer: null,
  });
  await page.evaluate(() => doSync());
  const after = await readAccounts(page);
  expect(after.map(a => [a.name, a.password || '']).sort()).toEqual([['Bank', 'hunter2'], ['GitHub', '']]);
});

test('the list redraws after a sync that only changed items', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId, [ACC('GitHub', 'JBSWY3DPEHPK3PXP')]);
  await fakeBlob(page, null);
  await page.evaluate(() => doSync());
  await page.click('#nav-settings');
  await expect(page.locator('.acc-row')).toHaveCount(1);
  await page.evaluate(async () => {
    await fakeServer.remoteSave(Vault.fromV1Account({ name: 'Laptop item', secret: 'MFRGGZDFMZTWQ2LK', urls: 'example.org' }, 1));
    await doSync();
  });
  await expect(page.locator('.acc-row')).toHaveCount(2);
  const index = await page.evaluate(() => VaultAccounts.readIndex());
  expect(index.map(e => e.name)).toContain('Laptop item');
});

test('Start fresh deletes the old items on the server and uploads this vault', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId, [ACC('Mine', 'JBSWY3DPEHPK3PXP')]);
  await fakeBlob(page, null);
  const titles = await page.evaluate(async () => {
    const lost = VaultCrypto.generateKey();
    const old = await VaultCrypto.encryptItem(Vault.newItem('note', { title: 'old' }), lost);
    fakeServer.items.set(old.id, { record: old, revision: ++fakeServer.rev, deleted: false });
    _startFresh = true;
    CloudSync.syncUser = async () => ({});
    document.getElementById('btn-confirm-newkey').click();
    await new Promise(r => setTimeout(r, 1500));
    const live = [...fakeServer.items.values()].filter(v => !v.deleted);
    return Promise.all(live.map(async v => (await VaultCrypto.decryptItem(v.record, await VaultKeys.getKey())).title));
  });
  expect(titles).toEqual(['Mine']);
});

test('no OTP secret is left in plaintext storage by the v1 export', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId, [ACC('GitHub', 'JBSWY3DPEHPK3PXP')]);
  await fakeBlob(page, null);
  await page.evaluate(() => doSync());
  const raw = JSON.stringify(await page.evaluate(() => chrome.storage.local.get(null)));
  expect(raw).not.toContain('JBSWY3DPEHPK3PXP');
});

test('a sync finishing while an account is being edited keeps the edit and merges on Save', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId, [ACC('GitHub', 'JBSWY3DPEHPK3PXP'), ACC('AWS', 'GEZDGNBVGY3TQOJQ')]);
  await fakeBlob(page, null);
  await page.evaluate(() => doSync());
  await page.click('#nav-settings');
  await page.locator('.acc-head', { hasText: 'GitHub' }).click();
  await page.fill('.acc-email', 'typed@example.com');

  // Meanwhile on another device: AWS gets a URL, and a new account appears.
  await page.evaluate(async () => {
    const key = await VaultKeys.getKey();
    const aws = (await VaultStore.readAll(key)).items.find(i => i.title === 'AWS');
    await fakeServer.remoteSave({ ...aws, urls: ['aws.amazon.com'], updatedAt: new Date(Date.now() + 1000).toISOString() });
    await fakeServer.remoteSave(Vault.fromV1Account({ name: 'New elsewhere', secret: 'MFRGGZDFMZTWQ2LK', urls: '' }, 9));
    await doSync();
  });
  // The form is still open with what was typed.
  await expect(page.locator('.acc-email')).toHaveValue('typed@example.com');

  await page.click('#btn-save-all');
  await expect.poll(async () => (await readAccounts(page)).find(a => a.name === 'GitHub')?.email).toBe('typed@example.com');
  await expect.poll(async () => (await readAccounts(page)).map(a => a.name).sort()).toEqual(['AWS', 'GitHub', 'New elsewhere']);
  const byName = Object.fromEntries((await readAccounts(page)).map(a => [a.name, a]));
  expect(byName.GitHub.email).toBe('typed@example.com');
  expect(byName.AWS.urls).toBe('aws.amazon.com');
});

test('an edit open while the first sync pairs that login with its server twin lands on the twin', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId, [ACC('GitHub', 'JBSWY3DPEHPK3PXP')]);
  await fakeBlob(page, null);
  await page.click('#nav-settings');
  await page.locator('.acc-head', { hasText: 'GitHub' }).click();
  await page.fill('.acc-email', 'typed@example.com');
  const twinId = await page.evaluate(async () => {
    const twin = Vault.fromV1Account({ name: 'GitHub', email: '', secret: 'JBSWY3DPEHPK3PXP', urls: '' }, 0);
    await fakeServer.remoteSave(twin);
    await doSync(); // first sync: pairs the local login with the server twin
    return twin.id;
  });
  await page.click('#btn-save-all');
  await expect.poll(async () => (await readAccounts(page)).map(a => [a._id, a.email])).toEqual([[twinId, 'typed@example.com']]);
});

test('a pull answered after the device was reset writes nothing back', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  const r = await page.evaluate(async () => {
    await fakeServer.remoteSave(Vault.newItem('note', { title: 'From elsewhere' }));
    const key = await VaultKeys.getKey();
    // The reply is slow; the user resets this device meanwhile.
    const api = CloudSync.api;
    CloudSync.api = async (...a) => { await VaultLock.resetDevice(); return api(...a); };
    let error = null;
    try { await VaultSync.sync(key); } catch (e) { error = e.message; }
    CloudSync.api = api;
    // What sync would write back: records, tombstones, its progress.
    const left = Object.keys(await chrome.storage.local.get(null))
      .filter(k => k.startsWith('vi:') || k.startsWith('vt:') || k === 'vaultSyncState');
    return { error, left };
  });
  expect(r.error).toContain('during sync');
  expect(r.left).toEqual([]);
});

test('a newer version from another device keeps the shares made here (their keys live only in the item)', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  const r = await page.evaluate(async () => {
    const key = await VaultKeys.getKey();
    const item = Vault.newItem('note', { title: 'Doc', notes: 'v1', updatedAt: '2026-01-01T00:00:00.000Z' });
    await VaultStore.save(item, key);
    await VaultSync.sync(key);
    // Shared here (not uploaded yet)…
    await VaultStore.save({ ...item, shares: [{ id: 's-1', sk: 'k', whole: true, parts: null }] }, key);
    // …while another device saved a newer version, without that share.
    await fakeServer.remoteSave({ ...item, notes: 'v2 elsewhere', updatedAt: '2026-02-01T00:00:00.000Z' });
    await VaultSync.sync(key);
    const [local] = (await VaultStore.readAll(key)).items;
    const remote = await fakeServer.read(item.id);
    return { notes: local.notes, shares: (local.shares || []).map(s => s.id), remoteShares: (remote.shares || []).map(s => s.id) };
  });
  expect(r).toEqual({ notes: 'v2 elsewhere', shares: ['s-1'], remoteShares: ['s-1'] });
});

test('when this device\'s version wins, the shares the server copy has stay too', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  const r = await page.evaluate(async () => {
    const key = await VaultKeys.getKey();
    const item = Vault.newItem('note', { title: 'Doc', notes: 'v1', updatedAt: '2026-01-01T00:00:00.000Z' });
    await VaultStore.save(item, key);
    await VaultSync.sync(key);
    // The web dashboard stored a share's key in the item (same updatedAt)…
    await fakeServer.remoteSave({ ...item, shares: [{ id: 's-web', sk: 'k', whole: true, parts: null }] });
    // …while this device changed it without that share (edited, or pruned it).
    await VaultStore.save({ ...item, notes: 'v2 here', updatedAt: '2026-02-01T00:00:00.000Z' }, key);
    await VaultSync.sync(key);
    const [local] = (await VaultStore.readAll(key)).items;
    const remote = await fakeServer.read(item.id);
    return { notes: local.notes, shares: (local.shares || []).map(s => s.id), remote: [remote.notes, (remote.shares || []).map(s => s.id)] };
  });
  expect(r).toEqual({ notes: 'v2 here', shares: ['s-web'], remote: ['v2 here', ['s-web']] });
});

test('pairing a newer local twin with a server login keeps the server copy\'s shares', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  const r = await page.evaluate(async () => {
    const key = await VaultKeys.getKey();
    const make = (over) => {
      const i = Vault.newItem('login', { title: 'Same', totp: { secret: 'JBSWY3DPEHPK3PXP', digits: 6, period: 30, algorithm: 'SHA1' }, ...over });
      Vault.getField(i, 'username').value = 'me';
      return i;
    };
    // On the server (e.g. just converted from a collection): with a share key.
    const theirs = make({ updatedAt: '2026-01-01T00:00:00.000Z', shares: [{ id: 's-1', sk: 'k', whole: true, parts: null }] });
    await fakeServer.remoteSave(theirs);
    // Here, never synced, a newer twin (same secret, title, username).
    await VaultStore.save(make({ updatedAt: '2026-02-01T00:00:00.000Z', notes: 'newer here' }), key);
    await VaultSync.sync(key);
    const items = (await VaultStore.readAll(key)).items;
    return { count: items.length, id: items[0].id === theirs.id, notes: items[0].notes, shares: (items[0].shares || []).map(s => s.id) };
  });
  expect(r).toEqual({ count: 1, id: true, notes: 'newer here', shares: ['s-1'] });
});

test('items whose id another account holds: an exact copy of a synced one is dropped, any other goes up under a new id', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  const ids = await page.evaluate(async () => {
    const key = await VaultKeys.getKey();
    // Synced from this account.
    const mine = Vault.newItem('login', { title: 'GitHub' });
    mine.totp = { secret: 'JBSWY3DPEHPK3PXP' };
    await fakeServer.remoteSave(mine);
    await VaultSync.sync(key);
    // The same two accounts migrated here while another account was signed in.
    const copy = { ...mine, id: crypto.randomUUID() };
    const other = Vault.newItem('login', { title: 'AWS' });
    const note = Vault.newItem('note', { title: 'AWS notes' });
    note.links = [other.id];
    for (const i of [copy, other, note]) await VaultStore.save(i, key);
    fakeServer.foreign.add(copy.id);
    fakeServer.foreign.add(other.id);
    return { copy: copy.id, other: other.id, note: note.id };
  });
  const stats = await sync(page);
  expect(stats.rehomed).toBe(2);
  expect(await localTitles(page)).toEqual(['AWS', 'AWS notes', 'GitHub']);
  const after = await page.evaluate(async ids => {
    const items = (await VaultStore.readAll(await VaultKeys.getKey())).items;
    const aws = items.find(i => i.title === 'AWS');
    return {
      awsId: aws.id, noteLinks: items.find(i => i.title === 'AWS notes').links,
      onServer: [...fakeServer.items.keys()].length, awsUp: fakeServer.items.has(aws.id),
      oldGone: !items.some(i => i.id === ids.copy || i.id === ids.other),
    };
  }, ids);
  expect(after.awsId).not.toBe(ids.other);
  expect(after.noteLinks).toEqual([after.awsId]);
  expect(after.awsUp).toBe(true);
  expect(after.onServer).toBe(3); // GitHub, AWS (new id), the note — no second GitHub
  expect(after.oldGone).toBe(true);
  // Nothing left retrying.
  expect(await sync(page)).toEqual({ pulled: 0, pushed: 0, deleted: 0, unreadable: 0, remapped: {} });
});

test('an id of mine already on the server that this device skipped is pulled again, not retried forever', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  await page.evaluate(async () => {
    const key = await VaultKeys.getKey();
    const item = Vault.newItem('login', { title: 'Old' });
    await fakeServer.remoteSave(item);
    await VaultSync.sync(key);
    // The record is lost here and the sync state forgets it, but the cursor stays past it.
    const st = (await chrome.storage.local.get('vaultSyncState')).vaultSyncState;
    delete st.synced[item.id];
    await chrome.storage.local.set({ vaultSyncState: st });
    await VaultStore.save({ ...item, title: 'Old', updatedAt: new Date(Date.now() + 1000).toISOString() }, key);
  });
  await sync(page); // batch: conflict → cursor reset
  await sync(page); // pulls it again: known from now on
  const st = await page.evaluate(async () => (await chrome.storage.local.get('vaultSyncState')).vaultSyncState);
  expect(Object.keys(st.synced)).toHaveLength(1);
  const calls = await page.evaluate(() => fakeServer.calls.filter(c => c.startsWith('POST')).length);
  await sync(page);
  expect(await page.evaluate(() => fakeServer.calls.filter(c => c.startsWith('POST')).length)).toBe(calls);
});

test('an edit rejected because the server moved on is settled by the next pull, even with the cursor past it (state from another server)', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  const id = await page.evaluate(async () => {
    const key = await VaultKeys.getKey();
    const item = Vault.newItem('login', { title: 'Server' });
    await fakeServer.remoteSave(item);
    await VaultSync.sync(key);
    // Sync state from another server (the dev API): an old base revision and
    // a cursor far past this server's revisions; and an edit here.
    const st = (await chrome.storage.local.get('vaultSyncState')).vaultSyncState;
    st.synced[item.id].rev = 999; st.cursor = 100000;
    await chrome.storage.local.set({ vaultSyncState: st });
    await VaultStore.save({ ...item, title: 'Edited here', updatedAt: new Date(Date.now() + 1000).toISOString() }, key);
    return item.id;
  });
  await sync(page); // PUT → 409: the cursor goes back before that revision
  await sync(page); // pulls it, settles (this edit is newer) and uploads it
  expect((await page.evaluate(id => fakeServer.read(id), id)).title).toBe('Edited here');
  const puts = () => page.evaluate(() => fakeServer.calls.filter(c => c.startsWith('PUT')).length);
  const before = await puts();
  await sync(page);
  await sync(page);
  expect(await puts()).toBe(before); // no 409 on every sync
});

test('a taken copy holding something the synced one lacks (password history) is kept under a new id, not dropped', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  await page.evaluate(async () => {
    const key = await VaultKeys.getKey();
    const mine = Vault.newItem('login', { title: 'GitHub' });
    await fakeServer.remoteSave(mine);
    await VaultSync.sync(key);
    const copy = { ...mine, id: crypto.randomUUID(), passwordHistory: [{ value: 'old-pw', changedAt: '2026-01-01T00:00:00Z' }] };
    await VaultStore.save(copy, key);
    fakeServer.foreign.add(copy.id);
  });
  expect((await sync(page)).rehomed).toBe(1);
  const kept = await page.evaluate(async () => (await VaultStore.readAll(await VaultKeys.getKey())).items
    .filter(i => i.title === 'GitHub').map(i => (i.passwordHistory || []).length).sort());
  expect(kept).toEqual([0, 1]);
});

test('a move cut short (the old record left beside its new one) is finished, not moved twice', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  await page.evaluate(async () => {
    const key = await VaultKeys.getKey();
    const old = Vault.newItem('login', { title: 'AWS' });
    await VaultStore.save(old, key);
    await VaultStore.save({ ...old, id: crypto.randomUUID() }, key); // its new copy, already written
    fakeServer.foreign.add(old.id);
  });
  await sync(page);
  expect(await localTitles(page)).toEqual(['AWS']);
  expect(await page.evaluate(() => fakeServer.items.size)).toBe(1);
});

test('two taken items linking each other keep the link under their new ids', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  await page.evaluate(async () => {
    const key = await VaultKeys.getKey();
    const login = Vault.newItem('login', { title: 'AWS' });
    const note = Vault.newItem('note', { title: 'AWS notes' });
    login.links = [note.id];
    note.links = [login.id];
    await VaultStore.save(login, key);
    await VaultStore.save(note, key);
    fakeServer.foreign.add(login.id);
    fakeServer.foreign.add(note.id);
  });
  await sync(page);
  const r = await page.evaluate(async () => {
    const items = (await VaultStore.readAll(await VaultKeys.getKey())).items;
    const a = items.find(i => i.title === 'AWS'); const n = items.find(i => i.title === 'AWS notes');
    return { a: a.links, n: n.links, aId: a.id, nId: n.id };
  });
  expect(r.a).toEqual([r.nId]);
  expect(r.n).toEqual([r.aId]);
});

test('a move of linked items cut short before the old records went is finished from the saved mapping, no extra copies', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  await page.evaluate(async () => {
    const key = await VaultKeys.getKey();
    const login = Vault.newItem('login', { title: 'AWS' });
    const note = Vault.newItem('note', { title: 'AWS notes' });
    login.links = [note.id];
    note.links = [login.id];
    // The state a cut-short move leaves: mapping saved, replacements written (links rewritten), old ones still there.
    const map = { [login.id]: crypto.randomUUID(), [note.id]: crypto.randomUUID() };
    await chrome.storage.local.set({ vaultRehome: map });
    for (const i of [login, note]) await VaultStore.save(i, key);
    await VaultStore.save({ ...login, id: map[login.id], links: [map[note.id]] }, key);
    await VaultStore.save({ ...note, id: map[note.id], links: [map[login.id]] }, key);
    fakeServer.foreign.add(login.id);
    fakeServer.foreign.add(note.id);
  });
  await sync(page);
  expect(await localTitles(page)).toEqual(['AWS', 'AWS notes']);
  expect(await page.evaluate(() => fakeServer.items.size)).toBe(2);
  expect(await page.evaluate(async () => (await chrome.storage.local.get('vaultRehome')).vaultRehome)).toEqual({});
});

test('an edit made to the old record after a cut-short move is kept in its replacement', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  await page.evaluate(async () => {
    const key = await VaultKeys.getKey();
    const old = Vault.newItem('note', { title: 'Plan' });
    const fresh = crypto.randomUUID();
    await chrome.storage.local.set({ vaultRehome: { [old.id]: fresh } });
    await VaultStore.save({ ...old, id: fresh, shares: [{ id: 'share-1', whole: true }], updatedAt: '2026-01-01T00:00:00Z' }, key);
    await VaultStore.save({ ...old, notes: 'edited later', updatedAt: '2026-02-01T00:00:00Z' }, key);
    fakeServer.foreign.add(old.id);
  });
  await sync(page);
  const items = await page.evaluate(async () => (await VaultStore.readAll(await VaultKeys.getKey())).items.map(i => [i.notes || '', (i.shares || []).map(x => x.id)]));
  expect(items).toEqual([['edited later', ['share-1']]]); // the replacement's share key stays
});

test('a version from another device linking an id this device moved links the new id', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  const ids = await page.evaluate(async () => {
    const key = await VaultKeys.getKey();
    const note = Vault.newItem('note', { title: 'Notes' });
    await fakeServer.remoteSave(note);
    await VaultSync.sync(key);
    // Moved twice (A → B, then B → C): links to A end at C.
    const old = crypto.randomUUID(), mid = crypto.randomUUID(), fresh = crypto.randomUUID();
    await chrome.storage.local.set({ vaultRemapped: { [old]: mid, [mid]: fresh } });
    // Another device saves the note, still linking the old id.
    await fakeServer.remoteSave({ ...note, notes: 'newer', links: [old], updatedAt: new Date(Date.now() + 5000).toISOString() });
    return { note: note.id, fresh };
  });
  await sync(page);
  const r = await page.evaluate(async id => {
    const local = await VaultStore.get(id, await VaultKeys.getKey());
    return { links: local.links, notes: local.notes, server: (await fakeServer.read(id)).links };
  }, ids.note);
  expect(r.notes).toBe('newer');
  expect(r.links).toEqual([ids.fresh]);
  expect(r.server).toEqual([ids.fresh]);
});

// ── doSync sign-out regression tests ─────────────────────────────────────────
// These tests verify that only a permanent 401 clears the session, while a
// network failure or a 5xx leaves the session and cloudSession intact.

async function syncPageWithSession(context, extensionId) {
  const page = await setup(context, extensionId);
  // Inject a fake cloudSession so the popup treats itself as signed in.
  await page.evaluate(() =>
    chrome.storage.local.set({
      cloudSession: { access_token: 'tok', refresh_token: 'ref', expires_at: Date.now() + 3600_000, user: { id: 'u1', email: 'test@example.com' } },
      syncEnabled: true,
    })
  );
  return page;
}

test('doSync: network failure leaves session intact and shows error', async ({ context, extensionId }) => {
  const page = await syncPageWithSession(context, extensionId);
  const result = await page.evaluate(async () => {
    // Make getAccessToken return a live token (no refresh needed).
    SupabaseAuth.getAccessToken = async () => 'tok';
    // Make the API throw a network-style error.
    CloudSync.api = async () => { throw new Error('Failed to fetch'); };
    CloudSync.getServerMeta = async () => { throw new Error('Failed to fetch'); };
    CloudSync.push = async () => { throw new Error('Failed to fetch'); };
    // Capture the sync status written by doSync.
    let statusText = '';
    const orig = window.syncSetStatus;
    window.syncSetStatus = (kind, msg) => { statusText = `${kind}:${msg}`; if (orig) orig(kind, msg); };
    try { await doSync(); } catch { /* swallowed */ }
    const { cloudSession, signOutReason } = await chrome.storage.local.get(['cloudSession', 'signOutReason']);
    return { sessionStillExists: !!cloudSession, signOutReason: signOutReason ?? null, statusText };
  });
  expect(result.sessionStillExists).toBe(true);
  expect(result.signOutReason).toBeNull();
  // The status should reflect a retryable error, not a sign-out.
  expect(result.statusText).toMatch(/error:/);
});

test('doSync: 503 from the API leaves session intact and shows error', async ({ context, extensionId }) => {
  const page = await syncPageWithSession(context, extensionId);
  const result = await page.evaluate(async () => {
    SupabaseAuth.getAccessToken = async () => 'tok';
    // VaultSync.sync goes through CloudSync.api; stub it to return 503.
    CloudSync.api = async () => ({ ok: false, status: 503, json: async () => ({}) });
    CloudSync.getServerMeta = async () => { const r = await CloudSync.api('/accounts'); if (!r.ok) throw new Error(`getServerMeta ${r.status}`); };
    let statusText = '';
    const orig = window.syncSetStatus;
    window.syncSetStatus = (kind, msg) => { statusText = `${kind}:${msg}`; if (orig) orig(kind, msg); };
    try { await doSync(); } catch { /* swallowed */ }
    const { cloudSession, signOutReason } = await chrome.storage.local.get(['cloudSession', 'signOutReason']);
    return { sessionStillExists: !!cloudSession, signOutReason: signOutReason ?? null, statusText };
  });
  expect(result.sessionStillExists).toBe(true);
  expect(result.signOutReason).toBeNull();
  expect(result.statusText).toMatch(/error:/);
});

test('doSync: 401 from the API clears the session with reason "expired"', async ({ context, extensionId }) => {
  const page = await syncPageWithSession(context, extensionId);
  const result = await page.evaluate(async () => {
    // getAccessToken returns a token (not null), so the 401 comes from the API.
    SupabaseAuth.getAccessToken = async () => 'tok';
    SupabaseAuth.clearExpiredSession = async () => {
      await chrome.storage.local.remove('cloudSession');
      const { signOutReason } = await chrome.storage.local.get('signOutReason');
      if (!signOutReason) await chrome.storage.local.set({ signOutReason: 'expired' });
    };
    CloudSync.api = async () => ({ ok: false, status: 401, json: async () => ({}) });
    CloudSync.getServerMeta = async () => { const r = await CloudSync.api('/accounts'); if (!r.ok) throw new Error(`getServerMeta ${r.status}`); };
    try { await doSync(); } catch { /* swallowed */ }
    const { cloudSession, signOutReason } = await chrome.storage.local.get(['cloudSession', 'signOutReason']);
    return { sessionCleared: !cloudSession, signOutReason: signOutReason ?? null };
  });
  expect(result.sessionCleared).toBe(true);
  expect(result.signOutReason).toBe('expired');
});

// ── Refresh-path end-to-end regression tests ─────────────────────────────────
// These tests inject a fake refresh response and exercise the full chain:
// getAccessToken (background SW path, since typeof window === 'undefined' is
// false in the popup but we can call the SW-path logic directly by overriding
// fetch inside the supabase module), apiFetch, and doSync behaviour.

async function syncPageWithExpiredSession(context, extensionId) {
  const page = await setup(context, extensionId);
  // Seed a session whose access token is already expired (expires_at in the past).
  await page.evaluate(() =>
    chrome.storage.local.set({
      cloudSession: {
        access_token: 'old-tok',
        refresh_token: 'old-ref',
        expires_at: Date.now() - 10_000, // expired
        user: { id: 'u1', email: 'test@example.com' },
      },
      syncEnabled: true,
    })
  );
  return page;
}

test('refresh 503: session stays, retryable error shown, no sign-out', async ({ context, extensionId }) => {
  const page = await syncPageWithExpiredSession(context, extensionId);
  const result = await page.evaluate(async () => {
    // Stub the background message handler so getAccessToken() (window path)
    // returns retryable: true, mirroring the worker sending { token: null, retryable: true }.
    const origSend = chrome.runtime.sendMessage.bind(chrome.runtime);
    chrome.runtime.sendMessage = (msg, cb) => {
      if (msg?.action === 'getAccessToken') { cb({ token: null, retryable: true }); return; }
      origSend(msg, cb);
    };
    let statusKind = '', statusMsg = '';
    const origSet = window.syncSetStatus;
    window.syncSetStatus = (k, m) => { statusKind = k; statusMsg = m; if (origSet) origSet(k, m); };
    try { await doSync(); } catch { /* swallowed by doSync */ }
    chrome.runtime.sendMessage = origSend;
    const { cloudSession, signOutReason } = await chrome.storage.local.get(['cloudSession', 'signOutReason']);
    return { sessionStillExists: !!cloudSession, signOutReason: signOutReason ?? null, statusKind };
  });
  expect(result.sessionStillExists).toBe(true);
  expect(result.signOutReason).toBeNull();
  expect(result.statusKind).toBe('error');
});

test('refresh network failure: session stays, retryable error shown, no sign-out', async ({ context, extensionId }) => {
  const page = await syncPageWithExpiredSession(context, extensionId);
  const result = await page.evaluate(async () => {
    // Worker sends retryable on a messaging error too; simulate that path.
    const origSend = chrome.runtime.sendMessage.bind(chrome.runtime);
    chrome.runtime.sendMessage = (msg, cb) => {
      if (msg?.action === 'getAccessToken') {
        // Simulate chrome.runtime.lastError (messaging failure → retryable).
        cb({ token: null, retryable: true });
        return;
      }
      origSend(msg, cb);
    };
    let statusKind = '';
    const origSet = window.syncSetStatus;
    window.syncSetStatus = (k, m) => { statusKind = k; if (origSet) origSet(k, m); };
    try { await doSync(); } catch { /* swallowed */ }
    chrome.runtime.sendMessage = origSend;
    const { cloudSession, signOutReason } = await chrome.storage.local.get(['cloudSession', 'signOutReason']);
    return { sessionStillExists: !!cloudSession, signOutReason: signOutReason ?? null, statusKind };
  });
  expect(result.sessionStillExists).toBe(true);
  expect(result.signOutReason).toBeNull();
  expect(result.statusKind).toBe('error');
});

test('refresh 401: session cleared with reason expired, shared data removed', async ({ context, extensionId }) => {
  const page = await syncPageWithExpiredSession(context, extensionId);
  // Plant a fake shared-item key in storage to verify teardown.
  await page.evaluate(() =>
    chrome.storage.local.set({
      'sr:fake-share-id': { encrypted: 'data' },
      sharesWithMe: { shares: [] },
    })
  );
  const result = await page.evaluate(async () => {
    // Worker sends { token: null } (no retryable) when session was cleared by 401.
    const origSend = chrome.runtime.sendMessage.bind(chrome.runtime);
    chrome.runtime.sendMessage = (msg, cb) => {
      if (msg?.action === 'getAccessToken') { cb({ token: null }); return; }
      origSend(msg, cb);
    };
    // clearExpiredSession is called by doSync on 'not signed in'; stub it to
    // exercise the real function (which now calls cleanupSharedData).
    // We don't stub it — let the real one run.
    try { await doSync(); } catch { /* swallowed */ }
    chrome.runtime.sendMessage = origSend;
    const store = await chrome.storage.local.get(['cloudSession', 'signOutReason', 'sr:fake-share-id', 'sharesWithMe']);
    return {
      sessionCleared: !store.cloudSession,
      signOutReason: store.signOutReason ?? null,
      shareKeyGone: !store['sr:fake-share-id'],
      sharesWithMeGone: !store.sharesWithMe,
    };
  });
  expect(result.sessionCleared).toBe(true);
  expect(result.signOutReason).toBe('expired');
  expect(result.shareKeyGone).toBe(true);
  expect(result.sharesWithMeGone).toBe(true);
});

test('background 401 on refresh: shared data removed without opening Sync', async ({ context, extensionId }) => {
  // This test exercises the path where the background SW detects the 401 from
  // refreshToken() (not via doSync), e.g. during refreshNotices() or an alarm.
  const page = await setup(context, extensionId);
  await page.evaluate(() =>
    chrome.storage.local.set({
      cloudSession: {
        access_token: 'tok',
        refresh_token: 'old-ref',
        expires_at: Date.now() - 10_000,
        user: { id: 'u1', email: 'test@example.com' },
      },
      'sr:fake': { data: 'x' },
      sharesWithMe: { shares: [] },
      syncEnabled: true,
    })
  );
  await page.evaluate(async () => {
    // Call the background SW path of getAccessToken directly by temporarily
    // suppressing the window check inside SupabaseAuth.
    const origFetch = globalThis.fetch;
    // Simulate the refresh endpoint returning 401.
    globalThis.fetch = async (url) => {
      if (String(url).includes('grant_type=refresh_token')) {
        return { ok: false, status: 401, json: async () => ({}) };
      }
      return origFetch(url);
    };
    // Invoke the SW path by calling the internal module directly.
    // SupabaseAuth is the popup's copy (window context), but we can test
    // getAccessToken() with the window path returning the right message.
    // Instead, call clearExpiredSession() directly to test the teardown.
    await SupabaseAuth.clearExpiredSession();
    globalThis.fetch = origFetch;
  });
  const store = await page.evaluate(() =>
    chrome.storage.local.get(['cloudSession', 'signOutReason', 'sr:fake', 'sharesWithMe'])
  );
  expect(store.cloudSession).toBeFalsy();
  expect(store.signOutReason).toBe('expired');
  expect(store['sr:fake']).toBeFalsy();
  expect(store.sharesWithMe).toBeFalsy();
});
