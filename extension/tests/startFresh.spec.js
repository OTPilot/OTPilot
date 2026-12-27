import { test, expect, waitForVault, TEST_PASSWORD, TEST_VAULT_KEY, UNLOCK_MS } from './fixtures.js';
import { session, fakeServer, openPopup, serverItems } from './fakeAccount.js';

// "Start fresh": the server's data (under a lost key) is replaced by this
// vault. Recorded before sync is on and finished by whoever syncs next, the
// popup or the background; no local item is ever lost on the way.

const LOCAL = ['Alpha', 'Beta', 'Delta', 'Gamma'];
const signedIn = () => ({ cloudSession: session(), userPlan: 'personal', recoveryKeyChecked: true });
const local = page => page.evaluate(async () => (await VaultStore.readAll(await VaultKeys.getKey())).items.map(i => i.title).sort());
const stored = (page, key) => page.evaluate(async k => (await chrome.storage.local.get(k))[k], key);
const pending = page => stored(page, 'pendingStartFresh');
const live = server => server.items.filter(i => !i.deleted);
const writes = server => server.calls.filter(c => /^(PUT|POST|DELETE) \/(accounts|vault)/.test(c));
const sleep = ms => new Promise(r => setTimeout(r, ms));

// This browser: Alpha, Beta, Delta, Gamma. The server, all under a lost key: Alpha and
// Beta (same ids) and one item this browser never had.
async function setup(context, extensionId) {
  const server = { blob: null, items: [], calls: [] };
  await fakeServer(context, server);
  const page = await openPopup(context, extensionId, signedIn());
  await waitForVault(page); // the first migration clears the vault before writing it
  server.items = await page.evaluate(async titles => {
    const key = await VaultKeys.getKey();
    const lost = VaultCrypto.b64e(VaultCrypto.generateKey());
    const mine = titles.map(title => ({ ...Vault.newItem('note'), title }));
    mine.sort((a, b) => a.title.localeCompare(b.title));
    await VaultStore.save(mine, key);
    const old = [mine[0], mine[1], { ...Vault.newItem('note'), title: 'Lost' }];
    const out = [];
    for (const [i, item] of old.entries()) out.push({ id: item.id, record: await VaultCrypto.encryptItem(item, lost), revision: i + 1, deleted: false });
    return out;
  }, LOCAL);
  await page.reload();
  await expect(page.locator('#sv-restore')).toBeVisible();
  await page.click('#btn-overwrite-server');
  await expect(page.locator('#sv-newkey')).toBeVisible();
  return { page, server };
}

const confirm = page => page.click('#btn-confirm-newkey');

// From the first request `from` matches, everything on /accounts and /vault fails.
function cut(server, from, status = 500) {
  let down = false;
  server.before = (method, path) => {
    if (!/^\/(accounts|vault)/.test(path)) return;
    down ||= from(method, path);
    return down ? status : undefined;
  };
}

const nth = (n, match) => { let seen = 0; return (m, p) => match(m, p) && ++seen === n; };
const isDelete = m => m === 'DELETE';
const isUpload = (m, p) => (m === 'PUT' && p.startsWith('/vault/')) || p === '/vault/items/batch';

const failed = page => expect(page.locator('#sync-status-text')).toContainText("Start fresh isn't finished", { timeout: 15_000 });

async function background(context) {
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
  return worker.evaluate(() => queueVaultSync());
}

async function expectDone(page, server, titles = LOCAL) {
  await expect.poll(() => pending(page), { timeout: 15_000 }).toBeUndefined();
  expect(await local(page)).toEqual(titles);
  expect((await serverItems(page, { key: TEST_VAULT_KEY, server: { items: server.items } })).map(i => i.title)).toEqual(titles);
  // The blob opens with this vault's key.
  await expect(page.evaluate(k => CloudSync.pull(k).then(b => b.writer), TEST_VAULT_KEY)).resolves.toBe('v2');
}

test('it replaces the server with this vault', async ({ context, extensionId }) => {
  const { page, server } = await setup(context, extensionId);
  await confirm(page);
  await expect(page.locator('#sync-status-text')).toHaveText(/^Synced/);
  await expectDone(page, server);
});

// Each a factory: the counters are per test.
const STAGES = [
  ['turning sync on', () => () => true],
  ['writing the blob', () => (m, p) => p.startsWith('/vault/')],
  ['the first deletion', () => nth(2, isDelete)],
  ['the last deletion', () => isUpload],
  ['the first upload', () => nth(2, isUpload)],
];

for (const [after, from] of STAGES) {
  for (const by of ['popup', 'background']) {
    test(`cut after ${after}, finished from the ${by}`, async ({ context, extensionId }) => {
      const { page, server } = await setup(context, extensionId);
      cut(server, from());
      await confirm(page);
      await failed(page);
      expect(await local(page)).toEqual(LOCAL);
      expect(await pending(page)).toBeTruthy();
      // Trying again while still down loses nothing either.
      await page.click('#btn-sync-now');
      await failed(page);
      expect(await local(page)).toEqual(LOCAL);
      server.before = null;
      if (by === 'popup') {
        await page.click('#btn-sync-now');
        await expect(page.locator('#sync-status-text')).toHaveText(/^Synced/, { timeout: 15_000 });
      } else {
        await page.close();
        await background(context);
      }
      const view = by === 'popup' ? page : await openPopup(context, extensionId);
      await expectDone(view, server);
    });
  }
}

test('Home says it is unfinished, and reopening the popup finishes it', async ({ context, extensionId }) => {
  const { page, server } = await setup(context, extensionId);
  cut(server, nth(2, isDelete));
  await confirm(page);
  await failed(page);
  await page.click('#nav-home');
  await expect(page.locator('#home-banner')).toContainText("Start fresh isn't finished");
  await page.close();
  server.before = null;
  const again = await context.newPage();
  await again.goto(`chrome-extension://${extensionId}/popup.html`);
  await expectDone(again, server);
  await expect(again.locator('#home-banner')).not.toContainText("Start fresh");
});

// The loss this fixes: the background synced between turning sync on and the
// deletions, so its own uploads were deleted and, the popup cut short, the next
// sync took those deletions for another device's.
test('a background sync beside it, then a cut, drops no local item', async ({ context, extensionId }) => {
  const { page, server } = await setup(context, extensionId);
  let parallel = null;
  let deletes = 0;
  server.before = async (method, path) => {
    if (method === 'PUT' && path === '/accounts' && !parallel) {
      parallel = background(context);
      await Promise.race([parallel, sleep(3000)]);
    }
    // What a sync beside it uploaded (Delta, Gamma) is deleted too, one of
    // them before the cut.
    if (method === 'DELETE' && ++deletes > 4) return 500;
  };
  await confirm(page);
  await expect(page.locator('#sync-status-text')).not.toHaveText(/Uploading|Syncing/, { timeout: 15_000 });
  await parallel;
  server.before = null;
  await page.click('#btn-sync-now');
  await expect(page.locator('#sync-status-text')).toHaveText(/^Synced/, { timeout: 15_000 });
  expect(await local(page)).toEqual(LOCAL);
  await expectDone(page, server);
});

test('locking half way stops it; after unlocking it is finished', async ({ context, extensionId }) => {
  const { page, server } = await setup(context, extensionId);
  let locked = false;
  server.before = async method => {
    if (method !== 'DELETE' || locked) return;
    locked = true;
    await page.evaluate(() => VaultLock.lock());
  };
  await confirm(page);
  await expect(page.locator('#lock-login')).toBeVisible();
  await background(context); // locked: waits
  await expect(page.locator('#lock-login')).toBeVisible();
  expect(await pending(page)).toBeTruthy();
  expect(writes(server).filter(c => c.startsWith('DELETE'))).toHaveLength(1);
  server.before = null;
  await page.fill('#lock-password', TEST_PASSWORD);
  await page.click('#lock-login-btn');
  await expect(page.locator('#home-view')).toBeVisible({ timeout: UNLOCK_MS });
  await background(context);
  await expectDone(page, server);
});

test('items edited, added and deleted while it runs are kept', async ({ context, extensionId }) => {
  const { page, server } = await setup(context, extensionId);
  let changed = false;
  server.before = async (method, path) => {
    // With Alpha and Beta already uploaded and the rest going up.
    if (changed || path !== '/vault/items/batch') return;
    changed = true;
    await page.evaluate(async () => {
      const key = await VaultKeys.getKey();
      const byTitle = Object.fromEntries((await VaultStore.readAll(key)).items.map(i => [i.title, i]));
      await VaultStore.save([{ ...byTitle.Alpha, title: 'Alpha 2', updatedAt: new Date().toISOString() }], key);
      await VaultStore.save([{ ...Vault.newItem('note'), title: 'Epsilon' }], key);
      await VaultStore.remove([byTitle.Beta.id]);
    });
  };
  await confirm(page);
  await expect(page.locator('#sync-status-text')).toHaveText(/^Synced/, { timeout: 15_000 });
  expect(changed).toBe(true);
  await page.click('#btn-sync-now');
  await expect(page.locator('#sync-status-text')).toHaveText(/^Synced/);
  await expectDone(page, server, ['Alpha 2', 'Delta', 'Epsilon', 'Gamma']);
});

test('a 409 on a deletion is read again and retried', async ({ context, extensionId }) => {
  const { page, server } = await setup(context, extensionId);
  let conflicted = false;
  server.before = (method, path) => {
    if (method !== 'DELETE' || conflicted) return;
    conflicted = true;
    server.items.find(i => path.endsWith(i.id)).revision = 100; // another device wrote it
    return 409;
  };
  await confirm(page);
  await expect(page.locator('#sync-status-text')).toHaveText(/^Synced/, { timeout: 15_000 });
  await expectDone(page, server);
});

test('a deletion that keeps answering 409 is never taken for done', async ({ context, extensionId }) => {
  const { page, server } = await setup(context, extensionId);
  server.before = method => (method === 'DELETE' ? 409 : undefined);
  await confirm(page);
  await failed(page);
  await expect(page.locator('#sync-status-text')).toContainText('another device keeps writing');
  expect((await pending(page)).stage).toBe('replace');
  expect(writes(server).filter(isAny => isAny.startsWith('DELETE'))).toHaveLength(18); // 3 items × 6 listings
  expect(server.calls.filter(c => c.includes('batch'))).toEqual([]);
  expect(await local(page)).toEqual(LOCAL);
});

test('a plan without sync (403) keeps it pending and says so', async ({ context, extensionId }) => {
  const { page, server } = await setup(context, extensionId);
  cut(server, () => true, 403);
  await confirm(page);
  await failed(page);
  await expect(page.locator('#sync-status-text')).toContainText('403');
  server.plan = 'free';
  await page.click('#nav-home');
  await page.click('#nav-sync');
  await expect(page.locator('#sv-free-startfresh')).toBeVisible();
  expect(await pending(page)).toBeTruthy();
  expect(await local(page)).toEqual(LOCAL);
  // Signing out cancels it.
  server.before = null;
  await page.click('#btn-free-signout');
  await expect(page.locator('#sv-signin')).toBeVisible();
  expect(await pending(page)).toBeUndefined();
  expect(await stored(page, 'syncEnabled')).toBeUndefined();
});

// Half done, cut at the second deletion.
async function halfDone(context, extensionId) {
  const made = await setup(context, extensionId);
  cut(made.server, nth(2, isDelete));
  await confirm(made.page);
  await failed(made.page);
  made.server.before = null;
  made.server.calls = [];
  return made;
}

test('another account signing in cancels it: nothing of it is written there', async ({ context, extensionId }) => {
  const { page, server } = await halfDone(context, extensionId);
  await page.evaluate(s => chrome.storage.local.set({ cloudSession: { ...s, user: { id: 'u2', email: 'bo@acme.io' } } }), session());
  await background(context);
  await page.reload();
  await expect.poll(() => pending(page)).toBeUndefined();
  expect(await stored(page, 'syncEnabled')).toBeUndefined();
  expect(writes(server)).toEqual([]);
  expect(await local(page)).toEqual(LOCAL);
});

test('an expired session keeps it for the same account', async ({ context, extensionId }) => {
  const { page, server } = await halfDone(context, extensionId);
  await page.evaluate(() => chrome.storage.local.remove('cloudSession'));
  await background(context);
  expect(writes(server)).toEqual([]);
  expect(await pending(page)).toBeTruthy();
  await page.evaluate(s => chrome.storage.local.set({ cloudSession: s }), session());
  await background(context);
  await expectDone(page, server);
});

for (const [how, act] of [
  ['turning sync off', page => page.evaluate(() => CloudSync.deleteSyncKey())],
  ['restoring a key', page => page.evaluate(([k, pw]) => CloudSync.saveSyncKey(k, pw), [TEST_VAULT_KEY, TEST_PASSWORD])],
  ['resetting the device', page => page.evaluate(() => VaultLock.resetDevice())],
]) {
  test(`${how} cancels it`, async ({ context, extensionId }) => {
    const { page, server } = await halfDone(context, extensionId);
    await act(page);
    expect(await pending(page)).toBeUndefined();
    expect(writes(server)).toEqual([]);
  });
}

test('another vault key, or a vault it cannot read, deletes nothing', async ({ context, extensionId }) => {
  const { page, server } = await halfDone(context, extensionId);
  // Every record damaged.
  await page.evaluate(async () => {
    const records = await VaultStore.listRecords();
    const other = VaultCrypto.b64e(VaultCrypto.generateKey());
    for (const id of Object.keys(records)) {
      await chrome.storage.local.set({ [`vi:${id}`]: await VaultCrypto.encryptItem({ ...Vault.newItem('note'), id }, other) });
    }
  });
  await background(context);
  expect(writes(server)).toEqual([]);
  expect(await pending(page)).toBeTruthy();
  // The key is not the one it was confirmed with.
  await page.evaluate(async () => {
    const p = (await chrome.storage.local.get('pendingStartFresh')).pendingStartFresh;
    await chrome.storage.local.set({ pendingStartFresh: { ...p, key: 'another' } });
  });
  await background(context);
  expect(writes(server)).toEqual([]);
  expect(await pending(page)).toBeUndefined();
  expect(await stored(page, 'syncEnabled')).toBeUndefined();
});
