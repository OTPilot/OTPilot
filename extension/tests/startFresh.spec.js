import { test, expect, waitForVault, TEST_PASSWORD, TEST_VAULT_KEY, UNLOCK_MS } from './fixtures.js';
import { session, fakeServer, openPopup } from './fakeAccount.js';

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
    const mine = titles.map(title => ({ ...Vault.newItem('note'), title, notes: `notes of ${title}` }));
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

// An assertion that something is absent, or a status that was already there,
// holds before the action starts: wait for the action itself first.
// The popup's sync (or Start fresh) has ended.
const idle = page => expect.poll(() => page.evaluate(() => _syncInProgress), { timeout: 15_000 }).toBe(false);
// "Sync now", back once it's over.
const syncNow = async page => { await idle(page); await page.evaluate(() => doSync()); };

async function background(context) {
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
  return worker.evaluate(() => queueVaultSync());
}

async function expectDone(page, server, titles = LOCAL) {
  await expect.poll(() => pending(page), { timeout: 15_000 }).toBeUndefined();
  expect(await local(page)).toEqual(titles);
  // Not only the same titles: every item, whole.
  const both = await page.evaluate(async items => {
    const key = await VaultKeys.getKey();
    const byId = list => list.sort((a, b) => a.id.localeCompare(b.id));
    const theirs = [];
    for (const i of items.filter(x => !x.deleted)) theirs.push(await VaultCrypto.decryptItem(i.record, key));
    return [byId((await VaultStore.readAll(key)).items), byId(theirs)];
  }, server.items);
  expect(both[1]).toEqual(both[0]);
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
      server.calls = [];
      await syncNow(page);
      expect(server.calls.length).toBeGreaterThan(0); // it did try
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
  let release;
  const held = new Promise(r => { release = r; });
  server.before = async (method, path) => { if (path === '/accounts') await held; };
  const again = await context.newPage();
  await again.goto(`chrome-extension://${extensionId}/popup.html`);
  await expect(again.locator('#home-banner')).toContainText("Start fresh");
  release();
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
  await expect(page.locator('#sync-status-text')).toHaveText(/^Synced|isn't finished/, { timeout: 15_000 });
  expect(parallel).toBeTruthy(); // it did run beside it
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
  await idle(page); // the popup's attempt has stopped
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

// ── Review of the first version ──────────────────────────────────────────────

const signIn = (page, patch) => page.evaluate(([s, p]) => chrome.storage.local.set({ cloudSession: { ...s, ...p } }), [session(), patch]);
const other = { user: { id: 'u2', email: 'bo@acme.io' } };
const synced = page => expect(page.locator('#sync-status-text')).toHaveText(/^Synced/, { timeout: 15_000 });

test('it is for the account it was chosen in, not the one signed in at the confirmation', async ({ context, extensionId }) => {
  const { page, server } = await setup(context, extensionId);
  await expect(page.locator('#newkey-startfresh')).toContainText('ana@acme.io');
  await signIn(page, other); // another window
  server.calls = [];
  await confirm(page);
  await expect(page.locator('#sync-restore-err')).toContainText('account changed');
  expect(writes(server)).toEqual([]);
  expect(await pending(page)).toBeUndefined();
  expect(await stored(page, 'syncEnabled')).toBeUndefined();
});

test('it never starts without a key', async ({ context, extensionId }) => {
  const { page } = await setup(context, extensionId);
  // Locked, the current key is null too: only the guard stops it.
  await page.evaluate(() => VaultKeys.lock());
  await expect(page.evaluate(() => VaultSync.beginStartFresh(null, 'u1'))).rejects.toThrow('locked');
  expect(await pending(page)).toBeUndefined();
});

for (const action of ['disconnect', 'erase']) {
  for (const by of ['popup', 'background']) {
    for (const stage of ['replace', 'upload']) {
      test(`a ${action} waiting when the ${stage} stage resumes from the ${by} is obeyed first`, async ({ context, extensionId }) => {
        const { page, server } = await setup(context, extensionId);
        cut(server, stage === 'replace' ? nth(2, isDelete) : isUpload);
        await confirm(page);
        await failed(page);
        expect((await pending(page)).stage).toBe(stage);
        server.before = null;
        server.command = { action, nonce: 'n1' };
        server.calls = [];
        if (by === 'popup') await page.click('#btn-sync-now');
        else await background(context);
        await expect.poll(() => server.command).toBeNull(); // acknowledged
        await expect.poll(() => pending(page)).toBeUndefined();
        expect(await stored(page, 'syncEnabled')).toBeUndefined();
        expect(writes(server)).toEqual([]);
        if (action === 'disconnect') expect(await local(page)).toEqual(LOCAL);
        else expect(await page.evaluate(async () => Object.keys(await VaultStore.listRecords()))).toEqual([]);
      });
    }
  }
}

test('when the command cannot be asked for, nothing is written', async ({ context, extensionId }) => {
  const { page, server } = await halfDone(context, extensionId);
  server.fail = { 'GET /accounts': 500 };
  await syncNow(page);
  expect(server.calls).toContain('GET /accounts');
  await failed(page);
  expect(writes(server)).toEqual([]);
});

for (const [button, plan] of [['stop syncing', 'personal'], ['sign out', 'free']]) {
  test(`${button} during the deletions cancels before any network, also with the popup closed at once`, async ({ context, extensionId }) => {
    const { page, server } = await setup(context, extensionId);
    let release;
    const held = new Promise(r => { release = r; });
    server.before = async method => { if (method === 'DELETE') await held; };
    await confirm(page);
    await expect.poll(() => writes(server).some(c => c.startsWith('DELETE'))).toBe(true);
    // The server never answers about the device: the popup is closed meanwhile.
    await page.evaluate(() => { CloudSync.leaveDevice = () => new Promise(() => {}); });
    if (plan === 'free') {
      await page.evaluate(() => document.getElementById('btn-free-signout').click());
    } else {
      await page.evaluate(() => document.getElementById('btn-cloud-signout').click());
      await page.evaluate(() => document.getElementById('btn-confirm-stop-sync').click());
    }
    await expect.poll(() => pending(page)).toBeUndefined();
    expect(await stored(page, 'syncEnabled')).toBeUndefined();
    await page.close();
    server.before = null;
    release();
    const again = await openPopup(context, extensionId);
    await background(context);
    expect(await local(again)).toEqual(LOCAL);
    expect(await stored(again, 'syncEnabled')).toBeUndefined();
    expect(writes(server).filter(c => c.startsWith('DELETE')).length).toBeLessThanOrEqual(1);
  });
}

const age = (page, ms) => page.evaluate(async d => {
  const p = (await chrome.storage.local.get('pendingStartFresh')).pendingStartFresh;
  await chrome.storage.local.set({ pendingStartFresh: { ...p, confirmedAt: d === null ? 'yesterday' : Date.now() - d } });
}, ms);

for (const [what, ms] of [['over a day old', 25 * 3600e3], ['in the future (clock set back)', -3600e3], ['unreadable', null]]) {
  test(`a confirmation ${what} waits to be confirmed again`, async ({ context, extensionId }) => {
    const { page, server } = await halfDone(context, extensionId);
    await age(page, ms);
    await background(context);
    expect(writes(server)).toEqual([]);
    await page.click('#btn-sync-now');
    await expect(page.locator('#startfresh-confirm')).toContainText('other devices');
    await expect(page.locator('#startfresh-confirm')).toContainText('ana@acme.io');
    expect(writes(server)).toEqual([]);
    await page.click('#btn-startfresh-confirm');
    await synced(page);
    await expectDone(page, server);
  });
}

test('cancelling at that confirmation turns sync off', async ({ context, extensionId }) => {
  const { page, server } = await halfDone(context, extensionId);
  await age(page, 25 * 3600e3);
  await page.click('#btn-sync-now');
  await page.click('#btn-startfresh-cancel');
  await expect.poll(() => pending(page)).toBeUndefined();
  expect(await stored(page, 'syncEnabled')).toBeUndefined();
  expect(writes(server)).toEqual([]);
  expect(await local(page)).toEqual(LOCAL);
});

test('the upload stage goes on by itself, however old', async ({ context, extensionId }) => {
  const { page, server } = await setup(context, extensionId);
  cut(server, isUpload);
  await confirm(page);
  await failed(page);
  await age(page, 100 * 3600e3);
  server.before = null;
  await background(context);
  await expectDone(page, server);
});

// Another device keeps putting `Alpha` back under the lost key, `times` times.
async function oldKeyDevice(page, server, times) {
  const id = server.items[0].id;
  const record = structuredClone(server.items[0].record);
  let left = times;
  let deleted = false;
  server.before = (method, path) => {
    deleted ||= method === 'DELETE';
    // Between the two stages: after the deletions, before the upload's pull.
    if (!deleted || method !== 'GET' || path !== '/accounts' || left <= 0) return;
    deleted = false;
    left--;
    const revision = Math.max(...server.items.map(i => i.revision)) + 1;
    const row = server.items.find(i => i.id === id);
    Object.assign(row, { record, deleted: false, revision });
  };
}

test('an item put back under the old key is replaced again, without a loop', async ({ context, extensionId }) => {
  const { page, server } = await setup(context, extensionId);
  await oldKeyDevice(page, server, 1);
  await confirm(page);
  await failed(page);
  await expect(page.locator('#sync-status-text')).toContainText('old key');
  expect((await pending(page)).stage).toBe('replace');
  expect(await local(page)).toEqual(LOCAL);
  await page.click('#btn-sync-now');
  await synced(page);
  await expectDone(page, server);
});

test('put back a second time, it asks before deleting again', async ({ context, extensionId }) => {
  const { page, server } = await setup(context, extensionId);
  await oldKeyDevice(page, server, 100);
  await confirm(page);
  await failed(page);
  await page.click('#btn-sync-now');
  await expect(page.locator('#startfresh-confirm')).toBeVisible({ timeout: 15_000 });
  server.calls = [];
  await background(context);
  expect(writes(server)).toEqual([]);
  expect(await local(page)).toEqual(LOCAL);
});

test('a reply arriving after it was cancelled leaves no sync progress behind', async ({ context, extensionId }) => {
  const { page, server } = await setup(context, extensionId);
  let cancelled = false;
  server.before = async (method, path) => {
    if (path !== '/vault/items/batch') return;
    await page.evaluate(() => CloudSync.deleteSyncKey());
    cancelled = true;
  };
  await confirm(page);
  await expect.poll(() => cancelled).toBe(true);
  await idle(page); // the reply is in and dealt with
  expect(await stored(page, 'vaultSyncState')).toBeUndefined();
  expect(await pending(page)).toBeUndefined();
  // And what's left from before is dropped when sync is turned on.
  await page.evaluate(() => chrome.storage.local.set({ vaultSyncState: { cursor: 99 } }));
  await page.evaluate(() => CloudSync.generateSyncKey());
  expect(await stored(page, 'vaultSyncState')).toBeUndefined();
});

test('a stage change never brings a cancelled one back', async ({ context, extensionId }) => {
  const { page } = await halfDone(context, extensionId);
  const results = await page.evaluate(async () => {
    const out = [];
    for (const cancelFirst of [true, false]) {
      await chrome.storage.local.set({ pendingStartFresh: { id: 'x', user: 'u1', stage: 'replace' } });
      const steps = [() => CloudSync.deleteSyncKey(), () => CloudSync.updateStartFresh('x', { stage: 'upload' })];
      await Promise.all((cancelFirst ? steps : steps.reverse()).map(f => f()));
      out.push((await chrome.storage.local.get('pendingStartFresh')).pendingStartFresh ?? null);
    }
    return out;
  });
  expect(results).toEqual([null, null]);
});

test('finished by the background, an open popup shows it', async ({ context, extensionId }) => {
  const { page, server } = await halfDone(context, extensionId);
  await background(context);
  await synced(page);
  expect(await page.evaluate(() => lastSyncedAt)).toBe(await stored(page, 'lastSyncedAt'));
  await expectDone(page, server);
});

test('a token refreshed half way is not read as another account', async ({ context, extensionId }) => {
  const { page, server } = await setup(context, extensionId);
  let refreshed = false;
  server.before = async method => {
    if (method !== 'DELETE' || refreshed) return;
    refreshed = true;
    server.tokens = { newer: 'u1' }; // the old token is refused from now on
    await signIn(page, { access_token: 'newer' });
  };
  await confirm(page);
  await synced(page);
  server.tokens = undefined; // the check below reads with this window's cached token
  await expectDone(page, server);
});

for (const [what, lost] of [
  ['the blob', (m, p) => m === 'PUT' && p === '/accounts'],
  ['a deletion', isDelete],
  ['the upload', (m, p) => p === '/vault/items/batch'],
]) {
  test(`the answer to ${what} is lost: retried to the same end`, async ({ context, extensionId }) => {
    const { page, server } = await setup(context, extensionId);
    let done = false;
    server.lose = (method, path) => !done && lost(method, path) && (done = true);
    await confirm(page);
    await failed(page);
    expect(await local(page)).toEqual(LOCAL);
    await page.click('#btn-sync-now');
    await synced(page);
    await expectDone(page, server);
  });
}

test('the popup closed with a request in flight: the background finishes it', async ({ context, extensionId }) => {
  const { page, server } = await setup(context, extensionId);
  let release;
  const held = new Promise(r => { release = r; });
  let first = true;
  server.before = async method => { if (method === 'DELETE' && first) { first = false; await held; } };
  await confirm(page);
  await expect.poll(() => writes(server).some(c => c.startsWith('DELETE'))).toBe(true);
  await page.close();
  release();
  await background(context);
  await expectDone(await openPopup(context, extensionId), server);
});

test('more than one page on the server', async ({ context, extensionId }) => {
  const { page, server } = await setup(context, extensionId);
  server.pageSize = 2;
  await confirm(page);
  await synced(page);
  expect(server.calls.filter(c => c === 'GET /vault/items').length).toBeGreaterThan(3);
  await expectDone(page, server);
});

test('an id another account holds gets a new one', async ({ context, extensionId }) => {
  const { page, server } = await setup(context, extensionId);
  const id = await page.evaluate(async () => (await VaultStore.readAll(await VaultKeys.getKey())).items.find(i => i.title === 'Gamma').id);
  server.taken = new Set([id]);
  await confirm(page);
  await synced(page);
  expect(server.items.some(i => i.id === id)).toBe(false);
  await expectDone(page, server);
});

// ── Second review ────────────────────────────────────────────────────────────

for (const action of ['disconnect', 'erase']) {
  test(`the answer to a ${action}'s ack is lost: Start fresh is cancelled, nothing erased or deleted`, async ({ context, extensionId }) => {
    const { page, server } = await halfDone(context, extensionId);
    server.command = { action, nonce: 'n1' };
    server.lose = (method, path) => path.endsWith('/ack');
    server.calls = [];
    await page.click('#btn-sync-now');
    await expect.poll(() => stored(page, 'syncEnabled')).toBeUndefined();
    expect(server.command).toBeNull(); // the server took it
    server.lose = null;
    await background(context);
    expect(await pending(page)).toBeUndefined();
    expect(writes(server)).toEqual([]);
    expect(await local(page)).toEqual(LOCAL);
  });
}

test('a rejected ack erases nothing, also after stopping and connecting again', async ({ context, extensionId }) => {
  const { page, server } = await halfDone(context, extensionId);
  server.command = { action: 'erase', nonce: 'n1' };
  // Withdrawn between being listed and acknowledged.
  server.before = (method, path) => { if (path.endsWith('/ack')) server.command = null; };
  await syncNow(page);
  expect(server.calls.some(c => c.endsWith('/ack'))).toBe(true);
  await failed(page);
  expect(await local(page)).toEqual(LOCAL);
  server.before = null;
  await page.evaluate(() => CloudSync.deleteSyncKey());
  await page.evaluate(() => CloudSync.generateSyncKey());
  await page.evaluate(() => doSync());
  expect(await local(page)).toEqual(LOCAL);
  expect(await page.evaluate(() => chrome.storage.local.get(['remoteCommand']))).toEqual({});
});

for (const [when, matches] of [['the command', (m, p) => m === 'GET' && p === '/accounts'], ['the ack', (m, p) => p.endsWith('/ack')]]) {
  for (const path of ['Start fresh', 'a plain sync']) {
    test(`${path}: ${when} of account A answered when B is signed in erases nothing`, async ({ context, extensionId }) => {
      const { page, server } = await setup(context, extensionId);
      if (path === 'Start fresh') {
        cut(server, nth(2, isDelete));
        await confirm(page);
        await failed(page);
      } else {
        await confirm(page);
        await synced(page);
      }
      server.command = { action: 'erase', nonce: 'n1' };
      let switched = false;
      server.before = async (m, p) => {
        if (switched || !server.command || !matches(m, p)) return;
        switched = true;
        await signIn(page, other);
      };
      await page.click('#btn-sync-now');
      await expect.poll(() => switched).toBe(true);
      await idle(page);
      expect(await local(page)).toEqual(LOCAL);
    });
  }
}

for (const action of ['disconnect', 'erase']) {
  test(`an accepted ack carries out the ${action} on a plain sync`, async ({ context, extensionId }) => {
    const { page, server } = await setup(context, extensionId);
    await confirm(page);
    await synced(page);
    server.command = { action, nonce: 'n1' };
    await page.click('#btn-sync-now');
    await expect.poll(() => stored(page, 'syncEnabled')).toBeUndefined();
    expect(server.command).toBeNull();
    await expect.poll(() => page.evaluate(async () => Object.keys(await VaultStore.listRecords()).length)).toBe(action === 'erase' ? 0 : LOCAL.length);
  });
}

test('an erase waits for the vault lock', async ({ context, extensionId }) => {
  const { page, server } = await setup(context, extensionId);
  const deviceId = await page.evaluate(async () => (await chrome.storage.local.get('deviceId')).deviceId ?? 'd1');
  await page.evaluate(id => chrome.storage.local.set({ deviceId: id }), deviceId);
  server.command = { action: 'erase', nonce: 'n', device: deviceId };
  await page.evaluate(id => {
    let release;
    const held = navigator.locks.request('otpilot-vault', () => new Promise(r => { release = r; }));
    window.__erase = CloudSync.executeCommand({ action: 'erase', nonce: 'n', user: 'u1', deviceId: id });
    window.__release = () => { release(); return Promise.all([held, window.__erase]); };
  }, deviceId);
  await expect.poll(() => server.command).toBeNull(); // acknowledged
  await sleep(300);
  expect(await local(page)).toEqual(LOCAL);
  await page.evaluate(() => window.__release());
  expect(await page.evaluate(async () => Object.keys(await VaultStore.listRecords()).length)).toBe(0);
});

test('sync turned off elsewhere redraws the view, and a stale Sync now sends nothing', async ({ context, extensionId }) => {
  const { page, server } = await setup(context, extensionId);
  await confirm(page);
  await synced(page);
  const elsewhere = await openPopup(context, extensionId);
  await elsewhere.evaluate(() => CloudSync.deleteSyncKey());
  await expect(page.locator('#sv-active')).toBeHidden();
  server.calls = [];
  await page.evaluate(() => doSync()); // what the old button would have run
  expect(writes(server)).toEqual([]);
});

// A 1.x device's blob with one code, under this vault's key.
const oneXBlob = page => page.evaluate(async ([k, secret]) => {
  const raw = await crypto.subtle.importKey('raw', VaultCrypto.b64d(k), 'AES-GCM', false, ['encrypt']);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const at = new Date().toISOString();
  const accounts = [{ name: 'From 1.x', email: '', secret, urls: '', _updatedAt: at }];
  const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, raw, new TextEncoder().encode(JSON.stringify({ accounts, tombstones: {} })));
  return { encrypted_blob: JSON.stringify({ v: 1, iv: VaultCrypto.b64e(iv), data: VaultCrypto.b64e(new Uint8Array(data)) }), updated_at: at };
}, [TEST_VAULT_KEY, 'JBSWY3DPEHPK3PXP']);

test("a 1.x write made while it uploads is still merged afterwards", async ({ context, extensionId }) => {
  const { page, server } = await setup(context, extensionId);
  let written = null;
  server.before = async (method, path) => {
    if (path !== '/vault/items/batch' || written) return;
    written = server.blob.updated_at;
    await sleep(20);
    server.blob = await oneXBlob(page);
  };
  await confirm(page);
  await synced(page);
  await expect.poll(() => stored(page, 'lastSyncedAt')).toBe(written);
  await page.click('#btn-sync-now');
  await expect.poll(() => local(page)).toContain('From 1.x');
});

test('cancelled while the blob is being written, no export record is left', async ({ context, extensionId }) => {
  const { page, server } = await setup(context, extensionId);
  let cancelled = false;
  server.before = async (method, path) => {
    if (method !== 'PUT' || path !== '/accounts') return;
    await page.evaluate(() => CloudSync.deleteSyncKey());
    server.calls = []; // from here on
    cancelled = true;
  };
  await confirm(page);
  await expect.poll(() => cancelled).toBe(true);
  await idle(page);
  expect(await stored(page, 'v1Export')).toBeUndefined();
  expect(await pending(page)).toBeUndefined();
  expect(await stored(page, 'syncEnabled')).toBeUndefined();
  expect(writes(server)).toEqual([]);
});

test('ids moved before an upload fails are not lost', async ({ context, extensionId }) => {
  const { page, server } = await setup(context, extensionId);
  const id = await page.evaluate(async () => (await VaultStore.readAll(await VaultKeys.getKey())).items.find(i => i.title === 'Gamma').id);
  server.taken = new Set([id]);
  await oldKeyDevice(page, server, 100);
  await confirm(page);
  await failed(page);
  await expect(page.locator('#sync-status-text')).toContainText('old key');
  expect(await page.evaluate(old => _idRemaps[old], id)).toBeTruthy();
});

test('a confirmation that runs out during the deletions stops them', async ({ context, extensionId }) => {
  const { page, server } = await setup(context, extensionId);
  let aged = false;
  server.before = async method => {
    if (method !== 'DELETE' || aged) return;
    aged = true;
    await age(page, 25 * 3600e3); // asleep for a day
  };
  await confirm(page);
  await failed(page);
  await expect(page.locator('#startfresh-confirm')).toBeVisible();
  expect(writes(server).filter(c => c.startsWith('DELETE'))).toHaveLength(1);
  expect(await local(page)).toEqual(LOCAL);
});

// ── Third review ─────────────────────────────────────────────────────────────

for (const where of ['this window', 'another window']) {
  test(`cancelled from ${where} while it waits for the lock: sync stays off, nothing written`, async ({ context, extensionId }) => {
    const { page, server } = await setup(context, extensionId);
    await page.evaluate(() => {
      navigator.locks.request('otpilot-server-data', () => new Promise(r => { window.__release = r; }));
      CloudSync.leaveDevice = () => new Promise(() => {});
    });
    server.calls = [];
    await confirm(page);
    await expect.poll(() => stored(page, 'startFreshIntent')).toBeTruthy();
    await expect(page.locator('#sv-active')).toBeVisible();
    if (where === 'this window') {
      await page.click('#btn-cloud-signout');
      await page.click('#btn-confirm-stop-sync');
    } else {
      const elsewhere = await openPopup(context, extensionId);
      await elsewhere.evaluate(() => CloudSync.deleteSyncKey());
    }
    await expect.poll(() => stored(page, 'startFreshIntent')).toBeUndefined();
    await page.evaluate(() => window.__release());
    await idle(page); // the attempt got its lock and gave up
    expect(await stored(page, 'syncEnabled')).toBeUndefined();
    expect(await pending(page)).toBeUndefined();
    expect(writes(server)).toEqual([]);
  });
}

test('one edit of an item already uploaded goes up before it counts as finished', async ({ context, extensionId }) => {
  const { page, server } = await setup(context, extensionId);
  let changed = false;
  server.before = async (method, path) => {
    // Alpha and Beta went up as updates; the rest is going up now.
    if (changed || path !== '/vault/items/batch') return;
    changed = true;
    await page.evaluate(async () => {
      const key = await VaultKeys.getKey();
      const alpha = (await VaultStore.readAll(key)).items.find(i => i.title === 'Alpha');
      await VaultStore.save([{ ...alpha, notes: 'edited', updatedAt: new Date().toISOString() }], key);
    });
  };
  await confirm(page);
  await synced(page);
  await expectDone(page, server);
});

// The push lists the local deletions before sending them: one made while an
// earlier one is in flight is only seen by the final check.
test('a deletion made while another is being sent goes up before it counts as finished', async ({ context, extensionId }) => {
  const { page, server } = await setup(context, extensionId);
  const remove = title => page.evaluate(async t => {
    const item = (await VaultStore.readAll(await VaultKeys.getKey())).items.find(i => i.title === t);
    await VaultStore.remove([item.id]);
  }, title);
  let uploading = false, again = false;
  server.before = async (method, path) => {
    if (path === '/vault/items/batch' && !uploading) { uploading = true; await remove('Beta'); }
    else if (method === 'DELETE' && uploading && !again) { again = true; await remove('Alpha'); }
  };
  await confirm(page);
  await synced(page);
  expect(again).toBe(true);
  await expectDone(page, server, ['Delta', 'Gamma']);
});

test('a refresh that answers after an account change sends nothing as the new one', async ({ context, extensionId }) => {
  const { page, server } = await setup(context, extensionId);
  server.tokens = { at: 'u1', bo: 'u2' };
  let held = false;
  server.before = async method => {
    if (method !== 'DELETE' || held) return;
    held = true;
    // The next token takes a while, and another account signs in meanwhile.
    await page.evaluate(([s, patch]) => {
      const real = SupabaseAuth.getAccessToken;
      SupabaseAuth.getAccessToken = async () => {
        SupabaseAuth.getAccessToken = real;
        await chrome.storage.local.set({ cloudSession: { ...s, ...patch } });
        await new Promise(r => setTimeout(r, 300));
        return 'at';
      };
    }, [session(), { ...other, access_token: 'bo' }]);
    server.calls = [];
  };
  await confirm(page);
  await expect.poll(() => held).toBe(true);
  await idle(page);
  await expect.poll(() => stored(page, 'syncEnabled')).toBeUndefined();
  expect(writes(server)).toEqual([]); // only the deletion already in flight, sent before
  expect(await local(page)).toEqual(LOCAL);
});

test('the confirmation says shares and agent access go', async ({ context, extensionId }) => {
  const { page } = await setup(context, extensionId);
  await expect(page.locator('#newkey-startfresh')).toContainText('stop being shared');
  await expect(page.locator('#newkey-startfresh')).toContainText('AI agents lose access');
});

// ── Fourth review ────────────────────────────────────────────────────────────

const stopSyncingElsewhere = async (context, extensionId) => {
  const elsewhere = await openPopup(context, extensionId);
  await elsewhere.evaluate(() => {
    CloudSync.leaveDevice = () => new Promise(() => {});
    document.getElementById('btn-cloud-signout').click();
    document.getElementById('btn-confirm-stop-sync').click();
  });
};

async function expectNeverStarted(page, server) {
  await expect(page.locator('#sv-restore')).toBeVisible();
  expect(await stored(page, 'syncEnabled')).toBeUndefined();
  expect(await pending(page)).toBeUndefined();
  expect(writes(server)).toEqual([]);
}

test('cancelled from another window while the click still reads the key', async ({ context, extensionId }) => {
  const { page, server } = await setup(context, extensionId);
  await page.evaluate(() => {
    const real = VaultKeys.getKey;
    const held = new Promise(r => { window.__release = r; });
    VaultKeys.getKey = async () => { window.__waiting = true; await held; return real(); };
  });
  server.calls = [];
  await confirm(page);
  await expect.poll(() => page.evaluate(() => window.__waiting)).toBe(true);
  const before = await stored(page, 'startFreshGeneration');
  await stopSyncingElsewhere(context, extensionId);
  await expect.poll(() => stored(page, 'startFreshGeneration')).not.toBe(before);
  await page.evaluate(() => window.__release());
  await expectNeverStarted(page, server);
});

test('cancelled between choosing and confirming: nothing is registered afterwards', async ({ context, extensionId }) => {
  const { page, server } = await setup(context, extensionId);
  const before = await stored(page, 'startFreshGeneration');
  await stopSyncingElsewhere(context, extensionId);
  await expect.poll(() => stored(page, 'startFreshGeneration')).not.toBe(before);
  server.calls = [];
  await confirm(page);
  await expectNeverStarted(page, server);
});

test('a late account-change event drops another account\'s attempt only', async ({ context, extensionId }) => {
  const { page } = await setup(context, extensionId);
  const intents = await page.evaluate(async () => {
    const late = { oldValue: { user: { id: 'u1' } }, newValue: { user: { id: 'u2' } } };
    const read = async () => (await chrome.storage.local.get('startFreshIntent')).startFreshIntent?.user ?? null;
    await CloudSync.newStartFreshIntent(await CloudSync.chooseStartFresh());
    await CloudSync.sessionChanged(late); // A is signed in: its new attempt stays
    const mine = await read();
    await chrome.storage.local.set({ startFreshIntent: { id: 'x', user: 'u2' } });
    await CloudSync.sessionChanged(late);
    return [mine, await read()];
  });
  expect(intents).toEqual(['u1', null]);
});

test('leaving the account and coming back drops the attempt made before', async ({ context, extensionId }) => {
  const { page, server } = await setup(context, extensionId);
  await context.route('**/auth/v1/verify', route => {
    const { email } = route.request().postDataJSON();
    const id = email.startsWith('ana') ? 'u1' : 'u2';
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ access_token: 'at', refresh_token: 'rt', expires_in: 3600, user: { id, email } }) });
  });
  server.calls = [];
  await page.evaluate(async () => {
    await SupabaseAuth.verifyEmailCode('bo@acme.io', '1');
    await SupabaseAuth.verifyEmailCode('ana@acme.io', '1');
  });
  await confirm(page);
  await expectNeverStarted(page, server);
});

test('an old-key copy of an item deleted here is replaced before it counts as finished', async ({ context, extensionId }) => {
  const { page, server } = await setup(context, extensionId);
  const id = server.items[0].id;
  const record = structuredClone(server.items[0].record);
  let put = false, deleted = false;
  server.before = async (method, path) => {
    deleted ||= method === 'DELETE';
    // Between the stages: another device puts Alpha back, and it's deleted here.
    if (put || !deleted || method !== 'GET' || path !== '/accounts') return;
    put = true;
    Object.assign(server.items.find(i => i.id === id), { record, deleted: false, revision: Math.max(...server.items.map(i => i.revision)) + 1 });
    await page.evaluate(i => VaultStore.remove([i]), id);
  };
  await confirm(page);
  await failed(page);
  await expect(page.locator('#sync-status-text')).toContainText('old key');
  await page.click('#btn-sync-now');
  await synced(page);
  expect(server.items.find(i => i.id === id).deleted).toBe(true);
  await expectDone(page, server, LOCAL.slice(1));
});

// ── Fifth review ─────────────────────────────────────────────────────────────

// The next request's token takes until `window.__release()`.
const holdToken = page => page.evaluate(() => {
  const real = SupabaseAuth.getAccessToken;
  SupabaseAuth.getAccessToken = async () => {
    SupabaseAuth.getAccessToken = real;
    window.__waiting = true;
    await new Promise(r => { window.__release = r; });
    return real();
  };
});

const CANCELLED = 'cancelled in another window';
const RAN_OUT = 'its confirmation ran out';
const get = path => (m, p) => m === 'GET' && p === path;

for (const [what, before, method, whys] of [
  ['a deletion', () => nth(1, get('/vault/items')), 'DELETE', [CANCELLED, RAN_OUT]],
  // The second GET /accounts of the attempt is the blob's (the first asks for commands).
  ['the blob', () => nth(2, get('/accounts')), 'PUT', [CANCELLED, RAN_OUT]],
  // After Alpha and Beta, updates. (An upload goes on however old: no expiry.)
  ['the batch upload', () => nth(2, (m, p) => m === 'PUT' && p.startsWith('/vault/')), 'POST', [CANCELLED]],
  // The third listing is the upload's pull: the first update comes next.
  ['an update', () => nth(3, get('/vault/items')), 'PUT', [CANCELLED]],
]) {
  for (const why of whys) {
    test(`${what} waiting for its token when ${why} is never sent`, async ({ context, extensionId }) => {
      const { page, server } = await setup(context, extensionId);
      const match = before();
      server.before = async (m, p) => { if (match(m, p)) await holdToken(page); };
      await confirm(page);
      await expect.poll(() => page.evaluate(() => !!window.__waiting)).toBe(true);
      // (The blob was written before an update's turn.)
      expect(server.calls.filter(c => c.startsWith(`${method} /vault`) || (what !== 'an update' && c === `${method} /accounts`))).toEqual([]);
      server.calls = [];
      if (why === RAN_OUT) await age(page, 25 * 3600e3);
      else {
        const elsewhere = await openPopup(context, extensionId);
        await elsewhere.evaluate(() => CloudSync.deleteSyncKey());
      }
      await page.evaluate(() => window.__release());
      await idle(page);
      if (why === RAN_OUT) await expect(page.locator('#startfresh-confirm')).toBeVisible();
      else expect(await pending(page)).toBeUndefined();
      expect(writes(server)).toEqual([]);
      expect(await local(page)).toEqual(LOCAL);
    });
  }
}

test('a token renewed while a request waits for the lock is the one sent', async ({ context, extensionId }) => {
  const sent = [];
  const server = { blob: null, items: [], calls: [], tokens: { at: 'u1', at2: 'u1' } };
  await fakeServer(context, server);
  await context.route('http://localhost:9999/devices', route => {
    sent.push(route.request().headers().authorization);
    return route.fulfill({ contentType: 'application/json', body: '[]' });
  });
  const page = await openPopup(context, extensionId, signedIn());
  await page.evaluate(async () => {
    let held;
    const taken = new Promise(r => { held = r; });
    navigator.locks.request('otpilot-vault', () => new Promise(r => { window.__release = r; held(); }));
    await taken;
    window.__request = CloudSync.api('/devices', { asUser: 'u1', guard: async () => {} });
  });
  await expect.poll(() => page.evaluate(async () => (await navigator.locks.query()).pending.some(l => l.name === 'otpilot-vault'))).toBe(true);
  await signIn(page, { access_token: 'at2' });
  await page.evaluate(async () => { window.__release(); await window.__request; });
  expect(sent).toEqual(['Bearer at2']);
});

test('a guarded request that fails on the network rejects, and nothing is left unhandled', async ({ context, extensionId }) => {
  await fakeServer(context, { blob: null, items: [], calls: [] });
  await context.route('http://localhost:9999/devices', route => route.abort());
  const page = await openPopup(context, extensionId, signedIn());
  const result = await page.evaluate(async () => {
    let unhandled = 0;
    addEventListener('unhandledrejection', () => unhandled++);
    // Letting go of the locks takes longer than the failure.
    const request = navigator.locks.request.bind(navigator.locks);
    navigator.locks.request = async (...args) => {
      const out = await request(...args);
      if (args[0] === 'otpilot-vault') await new Promise(r => setTimeout(r, 300));
      return out;
    };
    const error = await CloudSync.api('/devices', { asUser: 'u1', guard: async () => {} }).then(() => null, e => e.name);
    await new Promise(r => setTimeout(r, 100));
    return { error, unhandled };
  });
  expect(result).toEqual({ error: 'TypeError', unhandled: 0 });
});
