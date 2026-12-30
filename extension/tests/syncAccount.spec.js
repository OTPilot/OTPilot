import { test, expect, seedUnlocked, waitForVault, TEST_VAULT_KEY, TEST_PASSWORD, TEST_SECRET, useRecoveryKey } from './fixtures.js';
import { fakeServer } from './fakeAccount.js';

// Sync belongs to one account from start to end: another one signed in (in this
// window or another) never receives this vault on its own, and nothing of the
// first account's sync is reused or lost.

const ANA = { id: 'u1', email: 'ana@acme.io' };
const BRUNO = { id: 'u2', email: 'bruno@acme.io' };
const sessionOf = (user, token, signInId) => ({ access_token: token, refresh_token: `r-${token}`, expires_at: Date.now() + 3600e3, user, signInId });
const sA = () => sessionOf(ANA, 'atA', 'in-a');
const sB = () => sessionOf(BRUNO, 'atB', 'in-b');
const owner = user => ({ user: user.id, email: user.email });

// Two accounts on one API, each answering only its own tokens.
async function servers(context) {
  const A = { only: ['atA', 'atA2'], tokens: { atA: 'u1', atA2: 'u1' }, blob: null, items: [], calls: [] };
  const B = { only: ['atB'], tokens: { atB: 'u2' }, account: 'u2', blob: null, items: [], calls: [] };
  await fakeServer(context, A);
  await fakeServer(context, B);
  return { A, B };
}

const writes = server => server.calls.filter(c => /^(PUT|POST|DELETE|PATCH) \/(accounts|vault|shares|collections|teams|recovery-copy)/.test(c));
const get = (page, key) => page.evaluate(async k => (await chrome.storage.local.get(k))[k], key);
const signIn = (page, session) => page.evaluate(s => (s ? chrome.storage.local.set({ cloudSession: s }) : chrome.storage.local.remove('cloudSession')), session);
const add = (page, ...titles) => page.evaluate(async list => {
  const key = await VaultKeys.getKey();
  for (const title of list) await VaultAccounts.addItem({ ...Vault.newItem('note'), title, notes: `notes of ${title}` }, key);
}, titles);
const localTitles = page => page.evaluate(async () => (await VaultStore.readAll(await VaultKeys.getKey())).items.map(i => i.title).sort());
// What a server holds, decrypted.
const titles = (page, server) => page.evaluate(async items => {
  const key = await VaultKeys.getKey();
  const out = [];
  for (const i of items.filter(x => !x.deleted)) out.push((await VaultCrypto.decryptItem(i.record, key)).title);
  return out.sort();
}, server.items);
// A sync as the popup's or the background's, its outcome as a string.
const sync = page => page.evaluate(async () => {
  try { await VaultSync.sync(await VaultKeys.getKey(), { onlyIfOn: true }); return 'ok'; } catch (e) { return e.message; }
});
const worker = async context => context.serviceWorkers()[0] ?? context.waitForEvent('serviceworker');
const backgroundSync = async context => (await worker(context)).evaluate(() => queueVaultSync());
const idle = page => expect.poll(() => page.evaluate(() => _syncInProgress), { timeout: 15_000 }).toBe(false);
const popupSync = async page => { await idle(page); await page.evaluate(() => doSync()); };

// The account's shares: none. `during`: run before the first answer.
async function emptyShares(context, during) {
  const asked = [];
  await context.route('http://localhost:9999/shares/mine', async route => {
    asked.push(route.request().headers().authorization);
    if (asked.length === 1) await during?.();
    return route.fulfill({ contentType: 'application/json', body: '{"shares":[]}' });
  });
  return asked;
}

const edit = (page, title, notes) => page.evaluate(async ([t, n]) => {
  const key = await VaultKeys.getKey();
  const item = (await VaultStore.readAll(key)).items.find(i => i.title === t);
  await VaultStore.save([{ ...item, notes: n, updatedAt: new Date().toISOString() }], key);
}, [title, notes]);
const remove = (page, title) => page.evaluate(async t => {
  const key = await VaultKeys.getKey();
  await VaultAccounts.removeItem((await VaultStore.readAll(key)).items.find(i => i.title === t).id, key);
}, title);

// An agent of the account's, checked on this device and allowed the notes of
// `title` here. `writes`: what reached its grants.
async function agentWith(context, page, title) {
  const made = await page.evaluate(async t => {
    const key = await TeamKeys.getPublicKeyB64();
    const item = (await VaultStore.readAll(await VaultKeys.getKey())).items.find(i => i.title === t);
    const scope = { kind: 'fields', parts: ['notes'] };
    await chrome.storage.local.set({
      agentPins: { ag1: { key, code: 'AAAA-BBBB' } }, agentsApproved: { [`ag1:${item.id}`]: scope },
    });
    return { agent: { id: 'ag1', status: 'active', public_key: key, grants: [{ item_id: item.id, scope, revision: 1 }] }, item: item.id };
  }, title);
  const agents = { ...made, writes: [], tokens: [] };
  await context.route('http://localhost:9999/agents**', route => {
    const request = route.request();
    const method = request.method();
    if (method !== 'GET') {
      agents.writes.push(method);
      agents.tokens.push(request.headers().authorization);
    }
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify(method === 'GET' ? { agents: [agents.agent], requests: [] } : { revision: 2 }) });
  });
  return agents;
}

async function open(context, extensionId, local) {
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/popup.html`);
  await seedUnlocked(page, { userPlan: 'personal', ...local });
  await page.reload();
  await waitForVault(page);
  return page;
}

// Ana signed in with these items here, sync turned on after the popup opened
// (so nothing has synced yet).
async function ana(context, extensionId, names = ['Alpha', 'Beta']) {
  const { A, B } = await servers(context);
  const page = await open(context, extensionId, { cloudSession: sA() });
  // Past the view it opens on (which asks the server) and on one that redraws
  // nothing when sync goes on: no request of its own is left to set off a
  // test's hooks.
  await expect(page.locator('#sv-newkey')).toBeVisible();
  await page.click('#nav-config');
  await add(page, ...names);
  await page.evaluate(o => chrome.storage.local.set({ syncEnabled: true, vaultOwner: o }), owner(ANA));
  return { page, A, B };
}

// Bruno signs in the moment a request matching `at` reaches Ana's server, which
// still answers it. `state`: the sync state at that moment.
function switchAt(page, A, at, session = sB()) {
  const seen = { done: false, state: undefined };
  A.before = async (method, path) => {
    if (seen.done || !at(method, path)) return;
    seen.done = true;
    seen.state = await get(page, 'vaultSyncState');
    await signIn(page, session);
  };
  return seen;
}

const POINTS = [
  ['during the pull', (m, p) => m === 'GET' && p === '/vault/items'],
  ['with the batch in flight', (m, p) => p === '/vault/items/batch'],
];

for (const [when, at] of POINTS) {
  for (const by of ['popup', 'background']) {
    test(`another account signs in ${when} (${by}): the run stops, nothing reaches it`, async ({ context, extensionId }) => {
      const { page, A, B } = await ana(context, extensionId);
      const seen = switchAt(page, A, at);
      if (by === 'popup') await popupSync(page); else await backgroundSync(context);
      await expect.poll(() => seen.done).toBe(true);
      await idle(page);
      expect(writes(B)).toEqual([]);
      expect(B.items).toEqual([]);
      expect(B.blob).toBeNull();
      expect(await get(page, 'vaultSyncState')).toEqual(seen.state);
      if (at('GET', '/vault/items')) expect(A.items).toEqual([]);
      expect(await localTitles(page)).toEqual(['Alpha', 'Beta']);
      // Ana back: it resumes, with nothing twice.
      A.before = null;
      await signIn(page, sA());
      expect(await sync(page)).toBe('ok');
      expect(await titles(page, A)).toEqual(['Alpha', 'Beta']);
      expect(B.items).toEqual([]);
    });
  }
}

test('another account signs in between pages: the next page is not applied', async ({ context, extensionId }) => {
  const { page, A, B } = await ana(context, extensionId);
  expect(await sync(page)).toBe('ok');
  await add(page, 'Gamma');
  A.pageSize = 1;
  await page.evaluate(() => chrome.storage.local.remove('vaultSyncState'));
  let pages = 0;
  const seen = switchAt(page, A, (m, p) => m === 'GET' && p === '/vault/items' && ++pages === 2);
  expect(await sync(page)).toMatch(/account changed/);
  expect(seen.done).toBe(true);
  // The first page stayed; the second wasn't applied.
  expect(seen.state.cursor).toBeGreaterThan(0);
  expect(await get(page, 'vaultSyncState')).toEqual(seen.state);
  expect(writes(B)).toEqual([]);
});

test('another account signs in before the v1 blob is written: neither blob is', async ({ context, extensionId }) => {
  const { page, A, B } = await ana(context, extensionId);
  await page.evaluate(() => chrome.storage.local.remove('v1Export'));
  const seen = switchAt(page, A, (m, p) => m === 'GET' && p === '/accounts');
  await popupSync(page);
  await expect.poll(() => seen.done).toBe(true);
  await idle(page);
  expect(A.blob).toBeNull();
  expect(B.blob).toBeNull();
  expect(writes(B)).toEqual([]);
});

test('the same account signing in again stops the old run; the next one goes on', async ({ context, extensionId }) => {
  const { page, A } = await ana(context, extensionId);
  switchAt(page, A, (m, p) => m === 'GET' && p === '/vault/items', sessionOf(ANA, 'atA2', 'in-a2'));
  expect(await sync(page)).toMatch(/account changed/);
  expect(A.items).toEqual([]);
  expect(await sync(page)).toBe('ok');
  expect(await titles(page, A)).toEqual(['Alpha', 'Beta']);
});

test('a token refresh half way does not stop it', async ({ context, extensionId }) => {
  const { page, A } = await ana(context, extensionId);
  const seen = switchAt(page, A, (m, p) => m === 'GET' && p === '/vault/items', sessionOf(ANA, 'atA2', 'in-a'));
  expect(await sync(page)).toBe('ok');
  expect(seen.done).toBe(true);
  expect(await titles(page, A)).toEqual(['Alpha', 'Beta']);
});

test('expired, another account signs in, the first returns with edits made meanwhile', async ({ context, extensionId }) => {
  const { page, A, B } = await ana(context, extensionId);
  await popupSync(page);
  expect(await titles(page, A)).toEqual(['Alpha', 'Beta']);
  const state = await get(page, 'vaultSyncState');
  await signIn(page, null);
  await add(page, 'Signed out edit');
  await signIn(page, sB());
  await page.reload();
  await expect(page.locator('#sv-other')).toBeVisible();
  await expect(page.locator('#other-desc')).toContainText('last synced with ana@acme.io');
  await expect(page.locator('#other-desc')).toContainText("isn't uploaded to bruno@acme.io");
  await add(page, 'While Bruno was in');
  expect(await sync(page)).toMatch(/another account/);
  await backgroundSync(context);
  await page.evaluate(async () => { try { await VaultSync.sync(await VaultKeys.getKey()); } catch { /* sharing's sync */ } });
  expect(writes(B)).toEqual([]);
  expect(await get(page, 'vaultSyncState')).toEqual(state);
  // Bruno leaving takes nothing of Ana's with him.
  await page.click('#btn-other-owner');
  await expect(page.locator('#sv-signin')).toBeVisible();
  expect(await get(page, 'vaultSyncState')).toEqual(state);
  expect(await get(page, 'lastSyncedAt')).toBeTruthy();
  await signIn(page, sessionOf(ANA, 'atA', 'in-a3'));
  await page.reload();
  await expect(page.locator('#sv-other')).toBeHidden();
  await popupSync(page);
  await expect.poll(() => titles(page, A)).toEqual(['Alpha', 'Beta', 'Signed out edit', 'While Bruno was in']);
  expect(await localTitles(page)).toEqual(['Alpha', 'Beta', 'Signed out edit', 'While Bruno was in']);
  expect(B.items).toEqual([]);
});

test('taking the vault over needs a confirmation and the master password; closing half way changes nothing', async ({ context, extensionId }) => {
  const { page, A, B } = await ana(context, extensionId);
  await popupSync(page);
  await page.evaluate(() => chrome.storage.local.set({
    vaultRehome: { old: 'new' }, sharesWithMe: { userId: 'u1', shares: [] }, tombstones: { Gone: '2026-01-01T00:00:00.000Z' },
    'sr:s1': {}, 'cr:c1:i1': {}, 'cs:c1': {}, agentsApproved: { 'a1:i1': { kind: '2fa' } },
  }));
  const second = await context.newPage();
  await second.goto(`chrome-extension://${extensionId}/popup.html`);
  await expect.poll(() => second.evaluate(() => Object.keys(tombstones))).toEqual(['Gone']);
  await signIn(page, sB());
  await page.reload();
  await page.click('#btn-other-take');
  await expect(page.locator('#other-confirm-text')).toContainText('same recovery key');
  await page.fill('#other-password', 'not it');
  await page.click('#btn-other-confirm');
  await expect(page.locator('#other-err')).toHaveText('Incorrect master password.');
  await page.fill('#other-password', TEST_PASSWORD);
  await page.click('#btn-other-confirm');
  await expect(page.locator('#sv-newkey')).toBeVisible();
  // Closed before sync was turned on: still Ana's.
  await page.reload();
  await expect(page.locator('#sv-other')).toBeVisible();
  expect((await get(page, 'vaultOwner')).user).toBe('u1');
  expect(writes(B)).toEqual([]);

  const before = structuredClone(A.items);
  await page.click('#btn-other-take');
  await page.fill('#other-password', TEST_PASSWORD);
  await page.click('#btn-other-confirm');
  await page.click('#btn-confirm-newkey');
  await expect.poll(() => titles(page, B)).toEqual(['Alpha', 'Beta']);
  await idle(page);
  expect((await get(page, 'vaultOwner')).user).toBe('u2');
  expect(await get(page, 'sharesWithMe')).toBeFalsy();
  expect(await get(page, 'vaultRehome')).toEqual({ old: 'new' });
  for (const key of ['sr:s1', 'cr:c1:i1', 'cs:c1']) expect(await get(page, key)).toBeUndefined();
  expect(await get(page, 'agentsApproved')).toBeFalsy();
  await expect.poll(() => second.evaluate(() => Object.keys(tombstones))).toEqual([]);
  await second.close();
  expect(A.items).toEqual(before);

  // Ana back: it's another account's now.
  await signIn(page, sA());
  await page.reload();
  await expect(page.locator('#sv-other')).toBeVisible();
  await expect(page.locator('#other-desc')).toContainText('last synced with bruno@acme.io');
  expect(A.items).toEqual(before);
});

// Bruno's account already holds an item under his own recovery key.
async function brunosData(page, B) {
  const made = await page.evaluate(async () => {
    const key = VaultCrypto.b64e(VaultCrypto.generateKey());
    const item = { ...Vault.newItem('note'), title: 'Bruno note' };
    return { key, row: { id: item.id, record: await VaultCrypto.encryptItem(item, key), revision: 1, deleted: false } };
  });
  B.items.push(made.row);
  return made.key;
}

// The popup's own start redraws this view (its first sync finds the vault isn't
// this account's), which closes the confirmation: let it finish first.
async function ownStartDone(page) {
  // Until the popup assigns it, _homeReady resolves to nothing.
  await page.waitForFunction(() => _homeReady.then(Array.isArray));
  await expect(page.locator('#sv-other')).toBeVisible();
  await page.evaluate(() => renderSyncPanel()); // and the jump to Sync behind it
}

async function confirmTakeOver(page) {
  await ownStartDone(page);
  await page.click('#btn-other-take');
  await page.fill('#other-password', TEST_PASSWORD);
  await page.click('#btn-other-confirm');
  await expect(page.locator('#sv-restore')).toBeVisible();
}

test('taking the vault over by restoring the other account: both vaults end up there, the first untouched', async ({ context, extensionId }) => {
  const { page, A, B } = await ana(context, extensionId);
  await popupSync(page);
  const before = structuredClone(A.items);
  const key = await brunosData(page, B);
  await signIn(page, sB());
  await page.reload();
  await confirmTakeOver(page);
  await useRecoveryKey(page);
  await page.fill('#sync-restore-input', key);
  await page.fill('#sync-restore-password', TEST_PASSWORD);
  await page.click('#btn-restore-key');
  await expect.poll(() => B.items.filter(i => !i.deleted).length, { timeout: 15_000 }).toBe(3);
  expect(await titles(page, B)).toEqual(['Alpha', 'Beta', 'Bruno note']);
  expect((await get(page, 'vaultOwner')).user).toBe('u2');
  expect(A.items).toEqual(before);
});

test('taking the vault over with Start fresh replaces only the other account', async ({ context, extensionId }) => {
  const { page, A, B } = await ana(context, extensionId);
  await popupSync(page);
  const before = structuredClone(A.items);
  await brunosData(page, B);
  await signIn(page, sB());
  await page.reload();
  await confirmTakeOver(page);
  await page.click('#btn-overwrite-server');
  await page.click('#btn-confirm-newkey');
  await expect.poll(() => B.items.filter(i => !i.deleted).length, { timeout: 15_000 }).toBe(2);
  await expect.poll(() => get(page, 'pendingStartFresh')).toBeUndefined();
  expect(await titles(page, B)).toEqual(['Alpha', 'Beta']);
  expect((await get(page, 'vaultOwner')).user).toBe('u2');
  expect(A.items).toEqual(before);
});

test('the same address under a new account id gets its own text and a way out', async ({ context, extensionId }) => {
  const { page, B } = await ana(context, extensionId);
  await signIn(page, sessionOf({ id: 'u2', email: ANA.email }, 'atB', 'in-b'));
  await page.reload();
  await expect(page.locator('#other-desc')).toContainText('an earlier account of ana@acme.io');
  await expect(page.locator('#btn-other-owner')).toBeHidden();
  await expect(page.locator('#btn-other-take')).toBeVisible();
  await expect(page.locator('#btn-other-signout')).toBeVisible();
  expect(writes(B)).toEqual([]);
});

// ── Updating from a version that recorded no owner ──

// Ana's browser after syncing, as the previous version left it.
async function upgraded(context, extensionId, session = sA()) {
  const got = await ana(context, extensionId);
  await popupSync(got.page);
  await idle(got.page);
  await signIn(got.page, null);
  await got.page.evaluate(() => chrome.storage.local.remove('vaultOwner'));
  await signIn(got.page, session);
  got.A.calls.length = 0;
  got.B.calls.length = 0;
  return got;
}

test('an update adopts the account that holds what was synced', async ({ context, extensionId }) => {
  const { page, A } = await upgraded(context, extensionId);
  await add(page, 'Gamma');
  expect(await sync(page)).toBe('ok');
  expect(await get(page, 'vaultOwner')).toEqual(owner(ANA));
  expect(await titles(page, A)).toEqual(['Alpha', 'Beta', 'Gamma']);
});

test('an update with everything deleted on the server still adopts it', async ({ context, extensionId }) => {
  const { page, A } = await upgraded(context, extensionId);
  let revision = 10;
  for (const item of A.items) Object.assign(item, { deleted: true, record: null, revision: revision++ });
  expect(await sync(page)).toBe('ok');
  expect(await get(page, 'vaultOwner')).toEqual(owner(ANA));
  expect(await localTitles(page)).toEqual([]);
});

test('an update while another account is signed in writes nothing there; the owner is adopted on return', async ({ context, extensionId }) => {
  const { page, A, B } = await upgraded(context, extensionId, sB());
  expect(await sync(page)).toMatch(/another account/);
  expect(B.calls.length).toBeGreaterThan(0); // it did ask
  expect(writes(B)).toEqual([]);
  expect(await get(page, 'vaultOwner')).toBeUndefined();
  await page.reload();
  await expect(page.locator('#sv-other')).toBeVisible();
  await expect(page.locator('#other-desc')).toContainText('synced with another account');
  // Signing out keeps what says whose it was.
  await page.click('#btn-other-signout');
  await expect(page.locator('#sv-signin')).toBeVisible();
  expect((await get(page, 'vaultSyncState')).synced).toBeTruthy();
  await signIn(page, sA());
  expect(await sync(page)).toBe('ok');
  expect(await get(page, 'vaultOwner')).toEqual(owner(ANA));
  expect(await titles(page, A)).toEqual(['Alpha', 'Beta']);
  expect(B.items).toEqual([]);
});

test('only part of what was synced is there: it asks, and keeps syncing when told so', async ({ context, extensionId }) => {
  const { page, A } = await upgraded(context, extensionId);
  A.items.pop();
  A.calls.length = 0;
  expect(await sync(page)).toMatch(/isn't sure/);
  expect(writes(A)).toEqual([]);
  await page.reload();
  await expect(page.locator('#sv-other')).toBeVisible();
  await expect(page.locator('#other-heading')).toHaveText('Is this your vault?');
  expect(writes(A)).toEqual([]);
  await page.click('#btn-other-claim');
  await expect.poll(() => titles(page, A)).toEqual(['Alpha', 'Beta']);
  expect(await get(page, 'vaultOwner')).toEqual(owner(ANA));
});

for (const [name, seed, verdict] of [
  ['an empty account with traces of an earlier sync asks', { lastSyncedAt: '2026-01-01T00:00:00.000Z' }, 'doubt'],
  ["data this key can't open is not checked, not another's", {}, 'unreadable'],
]) {
  test(name, async ({ context, extensionId }) => {
    const { page, B } = await ana(context, extensionId);
    if (verdict === 'unreadable') {
      const record = await page.evaluate(async () => {
        const item = { ...Vault.newItem('note'), title: 'Theirs' };
        return { id: item.id, record: await VaultCrypto.encryptItem(item, VaultCrypto.b64e(VaultCrypto.generateKey())) };
      });
      B.items.push({ ...record, revision: 1, deleted: false });
    }
    await page.evaluate(s => chrome.storage.local.set(s), seed);
    await signIn(page, null);
    await page.evaluate(() => chrome.storage.local.remove('vaultOwner'));
    await signIn(page, sB());
    expect(await sync(page)).toMatch(verdict === 'doubt' ? /isn't sure/ : /couldn't check/);
    expect((await get(page, 'ownerCheck')).u2).toBe(verdict);
    expect(await get(page, 'syncEnabled')).toBe(true);
    expect(writes(B)).toEqual([]);
  });
}

test('an empty account with no trace of a sync is adopted', async ({ context, extensionId }) => {
  const { page, B } = await ana(context, extensionId);
  await signIn(page, null);
  await page.evaluate(() => chrome.storage.local.remove('vaultOwner'));
  await signIn(page, sB());
  expect(await sync(page)).toBe('ok');
  expect(await titles(page, B)).toEqual(['Alpha', 'Beta']);
});

test('a server that cannot be asked adopts nothing and turns nothing off', async ({ context, extensionId }) => {
  const { page, A } = await upgraded(context, extensionId);
  A.fail = { '/vault/items': 500 };
  expect(await sync(page)).toMatch(/500/);
  expect(await get(page, 'vaultOwner')).toBeUndefined();
  expect(await get(page, 'ownerCheck')).toBeFalsy();
  expect(await get(page, 'syncEnabled')).toBe(true);
  expect(writes(A)).toEqual([]);
  A.fail = null;
  expect(await sync(page)).toBe('ok');
});

test('an unfinished "Start fresh" says whose vault it is', async ({ context, extensionId }) => {
  const { page, A, B } = await upgraded(context, extensionId, sB());
  await page.evaluate(async () => {
    const key = await VaultKeys.getKey();
    const hash = VaultCrypto.b64e(new Uint8Array(await crypto.subtle.digest('SHA-256', VaultCrypto.b64d(key))));
    await chrome.storage.local.set({ pendingStartFresh: { id: 'sf', user: 'u1', key: hash, stage: 'replace', confirmedAt: Date.now() } });
  });
  await sync(page);
  expect(await get(page, 'vaultOwner')).toEqual({ user: 'u1', email: '' });
  expect(await get(page, 'pendingStartFresh')).toBeUndefined(); // cancelled, as before
  expect(writes(B)).toEqual([]);
  expect(writes(A)).toEqual([]);
});

// ── What else writes to the server or hands out keys ──

for (const state of ['other', 'unverified']) {
  test(`${state}: no agent copies, no dashboard keys, no public key`, async ({ context, extensionId }) => {
    const { page, B } = await ana(context, extensionId);
    await page.evaluate(() => TeamKeys.getPrivateKey());
    const agents = await agentWith(context, page, 'Alpha');
    await edit(page, 'Alpha', 'changed');
    await signIn(page, null);
    if (state === 'unverified') await page.evaluate(() => chrome.storage.local.remove('vaultOwner'));
    await signIn(page, sB());
    if (state === 'unverified') B.fail = { '/vault/items': 500, '/accounts': 500 };
    let body = null;
    await context.route('http://localhost:9999/auth/sync-user', route => {
      body = route.request().postDataJSON();
      return route.fulfill({ contentType: 'application/json', body: '{"plan":"personal"}' });
    });
    expect(await page.evaluate(() => CloudSync.standing())).toBe(state);
    expect(await page.evaluate(async () => Agents.syncCopies(await VaultKeys.getKey()))).toBe(0);
    expect(agents.writes).toEqual([]);
    await page.evaluate(() => CloudSync.syncUser());
    expect(body.device_id).toBeTruthy();
    expect(body.public_key).toBeUndefined();
    const sw = await worker(context);
    expect(await sw.evaluate(() => syncOn())).toBe(false);
    expect(writes(B).filter(c => !c.includes('/auth'))).toEqual([]);
  });
}

test('shares are kept when another account is signed in', async ({ context, extensionId }) => {
  const { page, B } = await ana(context, extensionId);
  await emptyShares(context);
  await page.evaluate(async () => {
    const key = await VaultKeys.getKey();
    await VaultAccounts.addItem({ ...Vault.newItem('note'), title: 'Shared', shares: [{ id: 's1', sk: VaultCrypto.b64e(VaultCrypto.generateKey()), whole: true, parts: null }] }, key);
  });
  await signIn(page, sB());
  expect(await page.evaluate(async () => VaultShares.syncOwner(await VaultKeys.getKey()))).toBe(0);
  expect(await page.evaluate(async () => (await VaultStore.readAll(await VaultKeys.getKey())).items.find(i => i.title === 'Shared').shares.length)).toBe(1);
  expect(B.calls.filter(c => c.includes('/shares'))).toEqual([]);
  expect(writes(B)).toEqual([]);
});

const shareCount = page => page.evaluate(async () => (await VaultStore.readAll(await VaultKeys.getKey())).items.find(i => i.title === 'Shared').shares?.length ?? 0);

test('another account signing in while the list of shares is on its way keeps them', async ({ context, extensionId }) => {
  const { page } = await ana(context, extensionId);
  await page.evaluate(async () => {
    const key = await VaultKeys.getKey();
    await VaultAccounts.addItem({ ...Vault.newItem('note'), title: 'Shared', shares: [{ id: 's1', sk: VaultCrypto.b64e(VaultCrypto.generateKey()), whole: true, parts: null }] }, key);
  });
  const asked = await emptyShares(context, () => signIn(page, sB()));
  const result = await page.evaluate(async () => VaultShares.syncOwner(await VaultKeys.getKey()).catch(e => e.message));
  expect(asked.length).toBeGreaterThan(0);
  expect(result).toMatch(/account changed/);
  expect(await shareCount(page)).toBe(1);
});

test('a conversion is refused before anything is sent for another account', async ({ context, extensionId }) => {
  const { page, B } = await ana(context, extensionId);
  await signIn(page, sB());
  const result = await page.evaluate(async () => {
    const c = { id: 'c1', key: VaultCrypto.b64e(VaultCrypto.generateKey()) };
    return convertOne(c, { ...Vault.newItem('note'), title: 'Old' }, 1, await VaultKeys.getKey(), await CloudSync.currentAccount());
  });
  expect(result).toBe('error');
  expect(B.calls.filter(c => c.includes('/collections'))).toEqual([]);
  expect(writes(B)).toEqual([]);
});

test('another account signing in while a conversion is in flight gets none of the next ones', async ({ context, extensionId }) => {
  const { page, B } = await ana(context, extensionId);
  const posts = [];
  await context.route('http://localhost:9999/collections/**', async route => {
    const request = route.request();
    const token = request.headers().authorization.slice(7);
    if (request.method() !== 'POST') return route.fulfill({ contentType: 'application/json', body: '{"items":[],"revision":0,"more":false}' });
    posts.push(token);
    if (posts.length === 1) await signIn(page, sB());
    return route.fulfill({ contentType: 'application/json', body: '{}' });
  });
  const result = await page.evaluate(async () => {
    const c = { id: crypto.randomUUID(), key: VaultCrypto.b64e(VaultCrypto.generateKey()) };
    const records = {}, revs = {};
    for (const title of ['Old 1', 'Old 2']) {
      const item = { ...Vault.newItem('note'), title };
      records[`cr:${c.id}:${item.id}`] = await VaultCrypto.encryptItem(item, c.key);
      revs[item.id] = 1;
    }
    await chrome.storage.local.set({ ...records, [`cs:${c.id}`]: { cursor: 1, revs } });
    return convertCollectionItems(c);
  });
  expect(posts).toEqual(['atA']);
  expect(result).toMatchObject({ done: 1, failed: 1 });
  expect(writes(B)).toEqual([]);
});

test('a late 401 for one account does not sign the next one out', async ({ context, extensionId }) => {
  const { page, A } = await ana(context, extensionId);
  await idle(page);
  A.before = async (method, path) => {
    if (path !== '/vault/items') return;
    await signIn(page, sB());
    return 401;
  };
  await popupSync(page);
  await idle(page);
  expect((await get(page, 'cloudSession'))?.user.id).toBe('u2');
});

test('turning sync on for a new browser records its owner', async ({ context, extensionId }) => {
  await servers(context);
  const page = await open(context, extensionId, { cloudSession: sA() });
  await page.evaluate(() => CloudSync.generateSyncKey());
  expect(await get(page, 'vaultOwner')).toEqual(owner(ANA));
  await page.evaluate(() => CloudSync.deleteSyncKey());
  await signIn(page, sB());
  await expect(page.evaluate(() => CloudSync.generateSyncKey())).rejects.toThrow('another account');
  expect((await get(page, 'vaultOwner')).user).toBe('u1');
});

// ── Free: an unchecked vault on a plan the server lists nothing for ──

const copies = page => page.evaluate(async () => Agents.syncCopies(await VaultKeys.getKey()));
const REFUSED = { '/vault/items': 403, '/accounts': 403 };

async function freeUnchecked(context, extensionId) {
  const got = await ana(context, extensionId);
  await got.page.evaluate(() => chrome.storage.local.remove('vaultOwner'));
  await got.page.evaluate(() => chrome.storage.local.set({ userPlan: 'free' }));
  got.A.plan = 'free';
  got.A.fail = { ...REFUSED };
  // The popup asks on its own too: let it finish (opened again) before the
  // agent exists, so only the test's calls reach the server and the agent.
  await got.page.reload();
  await got.page.click('#nav-sync');
  await expect(got.page.locator('#sv-free')).toBeVisible();
  await got.page.waitForLoadState('networkidle');
  const agents = await agentWith(context, got.page, 'Alpha');
  return { ...got, agents };
}

test('on a refused listing agents go on as before: edits and deletions reach them, nothing else opens', async ({ context, extensionId }) => {
  const { page, agents } = await freeUnchecked(context, extensionId);
  await edit(page, 'Alpha', 'changed');
  expect(await copies(page)).toBe(1);
  expect(agents.writes).toEqual(['PUT']);
  await page.evaluate(async ([a, id]) => {
    const item = (await VaultStore.readAll(await VaultKeys.getKey())).items.find(i => i.id === id);
    await Agents.grant(a, item, { scope: { kind: 'fields', parts: ['notes'] } });
  }, [agents.agent, agents.item]);
  expect(agents.writes).toEqual(['PUT', 'PUT']);
  await remove(page, 'Alpha');
  await copies(page);
  expect(agents.writes).toEqual(['PUT', 'PUT', 'DELETE']);
  expect(await get(page, 'vaultOwner')).toBeUndefined();
  expect(await page.evaluate(() => CloudSync.standing())).toBe('unverified');
  expect(await page.evaluate(() => CloudSync.mayAct())).toBe(false);
  const sw = await worker(context);
  expect(await sw.evaluate(() => syncOn())).toBe(false);
});

for (const [name, break_] of [
  ['a server error', A => { A.fail = { '/vault/items': 500, '/accounts': 500 }; }],
  ['no connection', A => { A.lose = (m, p) => p === '/accounts' || p === '/vault/items'; }],
]) {
  test(`${name} opens nothing for agents, and removals still reach them`, async ({ context, extensionId }) => {
    const { page, A, agents } = await freeUnchecked(context, extensionId);
    break_(A);
    await edit(page, 'Alpha', 'changed');
    expect(await copies(page)).toBe(0);
    expect(A.calls.filter(c => c === 'GET /accounts').length).toBeGreaterThan(0); // it did ask
    expect(agents.writes).toEqual([]);
    await remove(page, 'Alpha');
    await copies(page);
    expect(agents.writes).toEqual(['DELETE']);
  });
}

test('a vault found doubtful stays closed to agents on a refused listing', async ({ context, extensionId }) => {
  const { page, agents } = await freeUnchecked(context, extensionId);
  await page.evaluate(() => chrome.storage.local.set({ ownerCheck: { u1: 'doubt' } }));
  await edit(page, 'Alpha', 'changed');
  expect(await copies(page)).toBe(0);
  expect(agents.writes).toEqual([]);
});

test('once the plan syncs again, the vault is checked', async ({ context, extensionId }) => {
  const { page, A } = await freeUnchecked(context, extensionId);
  await copies(page);
  expect(await get(page, 'vaultOwner')).toBeUndefined();
  A.fail = null;
  expect(await sync(page)).toBe('ok');
  expect(await get(page, 'vaultOwner')).toEqual(owner(ANA));
});

test("Free, another account's vault: the Sync view says whose and offers the way back", async ({ context, extensionId }) => {
  const { page, B } = await ana(context, extensionId);
  await context.route('http://localhost:9999/auth/sync-user', route => route.fulfill({ contentType: 'application/json', body: '{"plan":"free"}' }));
  await signIn(page, sB());
  await page.reload();
  await page.click('#nav-sync');
  await expect(page.locator('#free-other-text')).toContainText('last synced with ana@acme.io');
  await page.click('#btn-free-other-owner');
  await expect(page.locator('#sv-signin')).toBeVisible();
  await expect(page.locator('#signin-email')).toHaveValue('ana@acme.io');
  expect(writes(B)).toEqual([]);
});

test("another account's vault: no live codes, no recovery code, no site added", async ({ context, extensionId }) => {
  const { page, B } = await ana(context, extensionId);
  const agents = await agentWith(context, page, 'Alpha');
  await signIn(page, sB());
  B.calls.length = 0;
  const errors = await page.evaluate(async agent => {
    const why = p => p.then(() => 'ok', e => e.message);
    return [
      await why(Sharing.shareCode('t1', 'Alpha', '', 'JBSWY3DPEHPK3PXP', [])),
      await why(shareLiveCodes({ item: { totp: { secret: 'JBSWY3DPEHPK3PXP' } }, team: { id: 't1' }, codes: [], members: [] }, [])),
      await why(Agents.addSite(agent, { tool: 'add_site', agent_id: 'ag1', item_id: 'x', query: 'app.acme.io' })),
    ];
  }, agents.agent);
  for (const e of errors) expect(e).toMatch(/another account/);
  expect(B.calls.filter(c => c.includes('/teams'))).toEqual([]);
  expect(agents.writes).toEqual([]);
});

test('an unreadable account is checked once for many callers, again after a while or on a click', async ({ context, extensionId }) => {
  const { page, B } = await ana(context, extensionId);
  const record = await page.evaluate(async () => VaultCrypto.encryptItem(Vault.newItem('note'), VaultCrypto.b64e(VaultCrypto.generateKey())));
  B.items.push({ id: 'theirs', record, revision: 1, deleted: false });
  await signIn(page, null);
  await page.evaluate(() => chrome.storage.local.remove('vaultOwner'));
  await signIn(page, sB());
  // The popup's own views ask too (and check the account): counted from a
  // popup that has settled, so only the calls below add to it.
  await page.reload();
  await expect(page.locator('#sv-other')).toBeVisible();
  await expect(page.locator('#btn-other-retry')).toBeVisible();
  const asked = () => B.calls.filter(c => c === 'GET /accounts').length;
  const check = force => page.evaluate(async f => {
    const key = await VaultKeys.getKey(), account = await CloudSync.currentAccount();
    return Promise.all([1, 2, 3].map(() => CloudSync.verifyOwner(key, account, { force: f })));
  }, force);
  expect(await check(false)).toEqual(['unreadable', 'unreadable', 'unreadable']);
  const first = asked();
  expect(first).toBeGreaterThan(0);
  await check(false);
  // Nor does drawing the view again.
  await page.evaluate(() => renderSyncPanel());
  expect(asked()).toBe(first);
  await check(true);
  expect(asked()).toBe(first + 1);
  await page.evaluate(() => chrome.storage.local.set({ ownerCheckAt: { u2: Date.now() - 3600e3 } }));
  await check(false);
  expect(asked()).toBe(first + 2);
  // A click made while an unforced check is under way still asks.
  await page.evaluate(async () => {
    const key = await VaultKeys.getKey(), account = await CloudSync.currentAccount();
    await Promise.all([CloudSync.verifyOwner(key, account), CloudSync.verifyOwner(key, account, { force: true })]);
  });
  expect(asked()).toBe(first + 3);
});

test('an update with your own "Start fresh" still deleting finishes it', async ({ context, extensionId }) => {
  const { page, A } = await upgraded(context, extensionId);
  await add(page, 'Gamma');
  await page.evaluate(async () => {
    const key = await VaultKeys.getKey();
    const hash = VaultCrypto.b64e(new Uint8Array(await crypto.subtle.digest('SHA-256', VaultCrypto.b64d(key))));
    await chrome.storage.local.set({ pendingStartFresh: { id: 'sf', user: 'u1', key: hash, stage: 'replace', confirmedAt: Date.now() } });
  });
  expect(await sync(page)).toBe('ok');
  expect(await get(page, 'pendingStartFresh')).toBeUndefined();
  expect(await get(page, 'vaultOwner')).toEqual(owner(ANA));
  expect(await titles(page, A)).toEqual(['Alpha', 'Beta', 'Gamma']);
});

test('restoring another key while taking over needs a saved copy of this one', async ({ context, extensionId }) => {
  const { page, B } = await ana(context, extensionId);
  await popupSync(page);
  const key = await brunosData(page, B);
  await signIn(page, sB());
  await page.reload();
  await confirmTakeOver(page);
  // "Remind me later" isn't a saved copy.
  await page.evaluate(() => chrome.storage.local.remove('recoveryKeyChecked'));
  await useRecoveryKey(page);
  await page.fill('#sync-restore-input', key);
  await page.fill('#sync-restore-password', TEST_PASSWORD);
  await page.click('#btn-restore-key');
  await page.click('#lock-kit-later');
  await expect(page.locator('#sync-restore-err')).toContainText('Check your saved copy');
  expect((await get(page, 'vaultOwner')).user).toBe('u1');
  expect(await page.evaluate(() => VaultKeys.getKey())).toBe(TEST_VAULT_KEY);
  await page.click('#btn-restore-cancel');
  await expect(page.locator('#sv-other')).toBeVisible();
  expect(writes(B)).toEqual([]);
});

for (const verdict of ['doubt', 'unreadable']) {
  test(`from ${verdict}, the vault can be taken over`, async ({ context, extensionId }) => {
    const { page, B } = await ana(context, extensionId);
    await signIn(page, null);
    await page.evaluate(() => chrome.storage.local.remove('vaultOwner'));
    await page.evaluate(v => chrome.storage.local.set({ ownerCheck: { u2: v }, ownerCheckAt: { u2: Date.now() } }), verdict);
    await signIn(page, sB());
    await page.reload();
    await ownStartDone(page);
    await page.click('#btn-other-take');
    await page.fill('#other-password', TEST_PASSWORD);
    await page.click('#btn-other-confirm');
    await page.click('#btn-confirm-newkey');
    await expect.poll(() => titles(page, B)).toEqual(['Alpha', 'Beta']);
    expect((await get(page, 'vaultOwner')).user).toBe('u2');
  });
}

test('Cancel while a takeover is being saved stops it', async ({ context, extensionId }) => {
  const { page, B } = await ana(context, extensionId);
  await popupSync(page);
  const key = await brunosData(page, B);
  await signIn(page, sB());
  await page.reload();
  await confirmTakeOver(page);
  // The write waits for the vault lock: held until Cancel has been clicked.
  await page.evaluate(() => new Promise(held => {
    navigator.locks.request('otpilot-vault', () => new Promise(release => { window.__release = release; held(); }));
  }));
  await useRecoveryKey(page);
  await page.fill('#sync-restore-input', key);
  await page.fill('#sync-restore-password', TEST_PASSWORD);
  await page.click('#btn-restore-key');
  await expect.poll(() => page.evaluate(async () => (await navigator.locks.query()).pending.filter(l => l.name === 'otpilot-vault').length)).toBeGreaterThan(0);
  // The view Cancel goes back to asks the server first: no answer until the
  // save has had its turn, so only Cancel itself can have stopped it.
  let answer;
  const answered = new Promise(r => { answer = r; });
  await context.route('http://localhost:9999/auth/sync-user', async route => {
    await answered;
    return route.fulfill({ contentType: 'application/json', body: '{"plan":"personal"}' });
  });
  await page.click('#btn-restore-cancel');
  await page.evaluate(() => window.__release());
  await expect.poll(() => page.evaluate(async () => (await navigator.locks.query()).held.filter(l => l.name === 'otpilot-vault').length)).toBe(0);
  answer();
  await expect(page.locator('#sv-other')).toBeVisible();
  await expect.poll(() => page.evaluate(async () => (await navigator.locks.query()).held.filter(l => l.name === 'otpilot-vault').length)).toBe(0);
  expect((await get(page, 'vaultOwner')).user).toBe('u1');
  expect(await page.evaluate(() => VaultKeys.getKey())).toBe(TEST_VAULT_KEY);
  expect(await page.evaluate(() => CloudSync.isSyncEnabled())).toBe(false);
  expect(writes(B)).toEqual([]);
});

for (const [verdict, text] of [['doubt', /isn't sure/], ['unreadable', /couldn't check/]]) {
  test(`Free, ${verdict}: the Sync view explains it and when it's settled`, async ({ context, extensionId }) => {
    const { page } = await freeUnchecked(context, extensionId);
    await context.route('http://localhost:9999/auth/sync-user', route => route.fulfill({ contentType: 'application/json', body: '{"plan":"free"}' }));
    await page.evaluate(v => chrome.storage.local.set({ ownerCheck: { u1: v }, ownerCheckAt: { u1: Date.now() } }), verdict);
    await page.reload();
    await page.click('#nav-sync');
    await expect(page.locator('#free-other-text')).toContainText(text);
    await expect(page.locator('#free-other-text')).toContainText('once your plan includes sync');
    await expect(page.locator('#btn-free-other-owner')).toBeHidden();
  });
}

test('a vault that could not be checked is not said to be another account\'s', async ({ context, extensionId }) => {
  const { page, A } = await upgraded(context, extensionId);
  A.fail = { '/vault/items': 500 };
  const said = await page.evaluate(async () => {
    const e = await CloudSync.notYours();
    return { message: e.message, ownership: !!e.ownership };
  });
  expect(said.message).toContain("couldn't check whose");
  expect(said.message).not.toContain('another account');
  expect(said.ownership).toBe(false);
});

test('another account signing in while the agents list is on its way keeps the approval', async ({ context, extensionId }) => {
  const { page } = await ana(context, extensionId);
  const agents = await agentWith(context, page, 'Alpha');
  await remove(page, 'Alpha');
  // Registered last, so it answers first: the list, then Bruno is in, and his
  // account has no such grant.
  const deletes = [];
  await context.route('http://localhost:9999/agents**', async route => {
    const request = route.request();
    if (request.method() === 'GET') {
      await signIn(page, sB());
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ agents: [agents.agent], requests: [] }) });
    }
    deletes.push(request.headers().authorization);
    return route.fulfill({ status: 404, contentType: 'application/json', body: '{}' });
  });
  await copies(page).catch(() => {});
  expect((await get(page, 'cloudSession')).user.id).toBe('u2');
  expect(deletes).toEqual([]);
  expect(Object.keys(await get(page, 'agentsApproved'))).toEqual([`ag1:${agents.item}`]);
});

test("another account's vault: a recovery code is not approved", async ({ context, extensionId }) => {
  const { page } = await ana(context, extensionId);
  const agents = await agentWith(context, page, 'Alpha');
  const ids = await page.evaluate(async () => {
    const item = { ...Vault.newItem('login'), title: 'npm', urls: ['www.npmjs.com'] };
    item.fields.push({ id: 'rc1', label: 'Recovery code', value: 'abc123def456', kind: 'hidden', format: 'recovery-code', custom: true });
    await VaultAccounts.addItem(item, await VaultKeys.getKey());
    return item.id;
  });
  await signIn(page, sB());
  const error = await page.evaluate(async ([agent, id]) => Agents.approveRecovery(agent, { id: 'r1', tool: 'npm_recovery', agent_id: 'ag1', item_id: id }, 'rc1').then(() => 'ok', e => e.message), [agents.agent, ids]);
  expect(error).toMatch(/another account/);
  expect(agents.writes).toEqual([]);
});

test('another account signing in while the listing is being refused opens nothing', async ({ context, extensionId }) => {
  const { page, A, agents } = await freeUnchecked(context, extensionId);
  let asked = false;
  A.fail = null;
  A.before = async (method, path) => {
    if (path !== '/accounts') return;
    asked = true;
    await signIn(page, sB());
    return 403;
  };
  expect(await page.evaluate(() => CloudSync.agentsMayAct())).toBe(false);
  expect(asked).toBe(true);
  expect(agents.writes).toEqual([]);
});

test("what another account deleted meanwhile is removed from the owner's server and agents when they return", async ({ context, extensionId }) => {
  const { page, A } = await ana(context, extensionId);
  await popupSync(page);
  const agents = await agentWith(context, page, 'Alpha');
  await signIn(page, sB());
  await remove(page, 'Alpha');
  await copies(page);
  expect(agents.writes).toEqual([]);
  await signIn(page, sA());
  await copies(page);
  expect(agents.writes).toEqual(['DELETE']);
  expect(agents.tokens).toEqual(['Bearer atA']);
  expect(await sync(page)).toBe('ok');
  expect(await titles(page, A)).toEqual(['Beta']);
});

test('signing out with the session already gone keeps what the sync left', async ({ context, extensionId }) => {
  const { page } = await ana(context, extensionId);
  await popupSync(page);
  await idle(page);
  await page.evaluate(() => chrome.storage.local.set({ userPlan: 'free', tombstones: { Gone: '2026-01-01T00:00:00.000Z' } }));
  await signIn(page, null);
  await page.evaluate(() => document.getElementById('btn-free-signout').click());
  await expect.poll(() => get(page, 'userPlan')).toBeUndefined();
  expect(await get(page, 'tombstones')).toBeTruthy();
  expect(await get(page, 'lastSyncedAt')).toBeTruthy();
});

test("signed out, the address offered is the vault's, not the last one that signed in", async ({ context, extensionId }) => {
  const { page } = await ana(context, extensionId);
  await signIn(page, null);
  await page.evaluate(e => chrome.storage.local.set({ lastSignedInEmail: e }), BRUNO.email);
  await page.reload();
  await page.click('#nav-sync');
  await expect(page.locator('#signin-email')).toHaveValue('ana@acme.io');
});

// ── Live codes ──

// Every write to the team's live codes, with the token it was sent with.
async function teamCodes(context) {
  const writes = [];
  await context.route('http://localhost:9999/teams/**', route => {
    const request = route.request();
    if (request.method() !== 'GET') writes.push(`${request.method()} ${request.headers().authorization?.slice(7)}`);
    return route.fulfill({ contentType: 'application/json', body: request.method() === 'GET' ? '[]' : '{}' });
  });
  return writes;
}

const shareCode = page => page.evaluate(async () => {
  const me = { user_id: 'u9', public_key: await TeamKeys.getPublicKeyB64() };
  return Sharing.shareCode('t1', 'Alpha', '', 'JBSWY3DPEHPK3PXP', [me]).then(() => 'sent', e => e.message);
});

for (const [name, arrange, said] of [
  ['unreadable', page => page.evaluate(() => chrome.storage.local.set({ ownerCheck: { u2: 'unreadable' }, ownerCheckAt: { u2: Date.now() } })), /couldn't check/],
  ['not checked for a server error', (page, B) => { B.fail = { '/vault/items': 500, '/accounts': 500 }; }, /500|couldn't check/],
]) {
  test(`live codes of a vault ${name} are not sent`, async ({ context, extensionId }) => {
    const { page, B } = await ana(context, extensionId);
    const writes_ = await teamCodes(context);
    await page.evaluate(() => TeamKeys.getPrivateKey());
    await signIn(page, null);
    await page.evaluate(() => chrome.storage.local.remove('vaultOwner'));
    await arrange(page, B);
    await signIn(page, sB());
    expect(await shareCode(page)).toMatch(said);
    const again = await page.evaluate(() => shareLiveCodes({ item: { totp: { secret: 'JBSWY3DPEHPK3PXP' } }, team: { id: 't1' }, codes: [], members: [] }, []).then(() => 'sent', e => e.message));
    expect(again).toMatch(said);
    expect(writes_).toEqual([]);
  });
}

test("live codes with sync off record the vault's owner first", async ({ context, extensionId }) => {
  const { page } = await ana(context, extensionId);
  const writes_ = await teamCodes(context);
  await page.evaluate(() => chrome.storage.local.remove(['vaultOwner', 'syncEnabled']));
  expect(await shareCode(page)).toBe('sent');
  expect(await get(page, 'vaultOwner')).toEqual(owner(ANA));
  expect(writes_).toEqual(['POST atA']);
});

// Holds `TeamKeys[name]` (the slow part of a preparation) until released.
const holdKeys = (page, name) => page.evaluate(n => {
  const real = TeamKeys[n];
  window.__asked = false;
  const released = new Promise(r => { window.__release = r; });
  TeamKeys[n] = async (...args) => { window.__asked = true; await released; return real(...args); };
}, name);
const asked_ = page => expect.poll(() => page.evaluate(() => window.__asked)).toBe(true);

test('another account signing in while live codes are being prepared gets nothing', async ({ context, extensionId }) => {
  const { page } = await ana(context, extensionId);
  const writes_ = await teamCodes(context);
  await page.evaluate(() => TeamKeys.getPrivateKey());
  await holdKeys(page, 'wrapUserShare');
  const sent = shareCode(page);
  await asked_(page);
  await signIn(page, sB());
  await page.evaluate(() => window.__release());
  expect(await sent).toMatch(/account changed/);
  expect(writes_).toEqual([]);
});

// ── Shared keys ──

const sessionKeys = page => page.evaluate(() => chrome.storage.session.get(['collectionKeys', 'shareKeys']));
// Signed out (as an expired session is: cleanup included), then Bruno in.
const leaveAndEnter = async page => {
  await page.evaluate(() => SupabaseAuth.clearExpiredSession());
  await signIn(page, sB());
};

// A collection of Ana's with one login in it, its key wrapped to this
// browser's team key: the listing, and what's cached of it.
async function collection(context, page) {
  const made = await page.evaluate(async () => {
    const id = crypto.randomUUID(), raw = VaultCrypto.generateKey(), key = VaultCrypto.b64e(raw);
    const item = { ...Vault.newItem('login'), title: 'Team login', urls: ['acme.io'] };
    Vault.getField(item, 'password').value = 'hunter2';
    return {
      id, key, item: item.id, record: await VaultCrypto.encryptItem(item, key),
      row: { id, team_id: 't1', role: 'manage', members: 1, encrypted_name: await VaultCrypto.encryptName('Infra', key, id), wrapped_key: await TeamKeys.wrapUserShare(raw, await TeamKeys.getPublicKeyB64()) },
    };
  });
  await context.route('http://localhost:9999/collections', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ collections: [made.row] }) }));
  return made;
}

test('a collection key still being opened when the account changes is not kept', async ({ context, extensionId }) => {
  const { page } = await ana(context, extensionId);
  await collection(context, page);
  await holdKeys(page, 'unwrapUserShare');
  const listed = page.evaluate(() => VaultCollections.list().then(l => l.map(c => c.key), e => e.message));
  await asked_(page);
  await leaveAndEnter(page);
  await page.evaluate(() => window.__release());
  expect(await listed).toMatch(/account changed/);
  expect((await sessionKeys(page)).collectionKeys).toBeUndefined();
});

test("a collection's create answered after the account changed leaves no key", async ({ context, extensionId }) => {
  const { page } = await ana(context, extensionId);
  let posted = false;
  await context.route('http://localhost:9999/teams/t1/collections', async route => {
    posted = true;
    await leaveAndEnter(page);
    return route.fulfill({ contentType: 'application/json', body: '{}' });
  });
  const result = await page.evaluate(() => VaultCollections.create('t1', 'Infra').then(() => 'created', e => e.message));
  expect(posted).toBe(true);
  expect(result).toMatch(/account changed/);
  expect((await sessionKeys(page)).collectionKeys).toBeUndefined();
});

test('a share key still being opened when the account changes is not kept', async ({ context, extensionId }) => {
  const { page } = await ana(context, extensionId);
  const row = await page.evaluate(async () => {
    const id = crypto.randomUUID(), raw = VaultCrypto.generateKey();
    const record = await VaultCrypto.encryptItem({ ...Vault.newItem('login'), id, title: 'Shared with Ana' }, VaultCrypto.b64e(raw));
    return { id, record, role: 'view', whole: true, revision: 1, owner: { email: 'owner@acme.io' }, via: [{ user_id: 'u1', wrapped_key: await TeamKeys.wrapUserShare(raw, await TeamKeys.getPublicKeyB64()) }] };
  });
  await context.route('http://localhost:9999/shares/with-me', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ shares: [row] }) }));
  await holdKeys(page, 'unwrapUserShare');
  const refreshed = page.evaluate(() => VaultShares.refresh().then(() => 'ok', e => e.message));
  await asked_(page);
  await leaveAndEnter(page);
  await page.evaluate(() => window.__release());
  expect(await refreshed).toMatch(/account changed/);
  expect((await sessionKeys(page)).shareKeys).toBeUndefined();
  expect(await get(page, `sr:${row.id}`)).toBeUndefined();
});

test("keys left by another account open nothing: not for autofill, not for agents", async ({ context, extensionId }) => {
  const { page } = await ana(context, extensionId);
  const made = await collection(context, page);
  await context.route('http://localhost:9999/collections/**', route => route.fulfill({ contentType: 'application/json', body: '{"items":[],"revision":0,"more":false}' }));
  await page.evaluate(async c => {
    await chrome.storage.local.set({ [`cr:${c.id}:${c.item}`]: c.record, userPlan: 'team_lite' });
    await VaultCollections.list();
  }, made);
  const sw = await worker(context);
  const logins = () => sw.evaluate(async () => (await sharedLogins()).map(i => i.title));
  const forAgents = () => page.evaluate(async () => (await Agents.vaultItems(await VaultKeys.getKey())).map(i => i.title));
  expect(await logins()).toEqual(['Team login']);
  expect(await forAgents()).toContain('Team login');
  // Straight from one account to the other: no sign-out, so nothing cleaned up.
  await context.route('http://localhost:9999/collections', route => route.fulfill({ status: 500, body: '{}' }));
  await signIn(page, sB());
  expect((await sessionKeys(page)).collectionKeys).toBeTruthy();
  expect(await logins()).toEqual([]);
  expect(await forAgents()).not.toContain('Team login');
});

test('Cancel while the takeover password is being checked takes nothing over', async ({ context, extensionId }) => {
  const { page } = await ana(context, extensionId);
  await signIn(page, sB());
  await page.reload();
  await page.click('#btn-other-take');
  await page.evaluate(() => {
    const real = VaultKeys.verifyPassword;
    const released = new Promise(r => { window.__release = r; });
    VaultKeys.verifyPassword = async p => { window.__asked = true; await released; const ok = await real(p); window.__checked = true; return ok; };
  });
  await page.fill('#other-password', TEST_PASSWORD);
  await page.click('#btn-other-confirm');
  await asked_(page);
  await page.click('#btn-other-cancel');
  await page.evaluate(() => window.__release());
  await expect.poll(() => page.evaluate(() => window.__checked)).toBe(true);
  expect(await page.evaluate(() => takeOverFor())).toBeNull();
  await expect(page.locator('#btn-other-take')).toBeVisible();
  await expect(page.locator('#sv-newkey')).toBeHidden();
});

test("a collection key left by another account opens no share of theirs through it", async ({ context, extensionId }) => {
  const { page } = await ana(context, extensionId);
  const made = await page.evaluate(async () => {
    const cid = crypto.randomUUID(), id = crypto.randomUUID();
    const ck = VaultCrypto.b64e(VaultCrypto.generateKey()), sk = VaultCrypto.b64e(VaultCrypto.generateKey());
    const record = await VaultCrypto.encryptItem({ ...Vault.newItem('login'), id, title: 'Through a collection' }, sk);
    await chrome.storage.session.set({ collectionKeys: { [cid]: ck }, sharedKeysOf: 'u1' });
    return { id, record, role: 'view', whole: true, revision: 1, owner: { email: 'owner@acme.io' }, via: [{ collection_id: cid, wrapped_key: await VaultCrypto.encryptName(sk, ck, id) }] };
  });
  await context.route('http://localhost:9999/shares/with-me', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ shares: [made] }) }));
  await signIn(page, sB());
  expect(await page.evaluate(async () => (await VaultShares.refresh()).map(s => s.item))).toEqual([null]);
  expect((await sessionKeys(page)).shareKeys).toBeUndefined();
  expect(await get(page, `sr:${made.id}`)).toBeUndefined();
});

// ── Session keys from before they said whose they are ──

// A collection with a login, a login shared with Ana directly and one through
// the collection, and the session as the previous version left it (no
// `sharedKeysOf`). `down`: the API answers 500 while true.
async function beforeTags(context, page) {
  const api = { down: false };
  const made = await page.evaluate(async () => {
    const login = (title, id) => {
      const item = { ...Vault.newItem('login'), title, urls: ['acme.io'], ...(id ? { id } : {}) };
      Vault.getField(item, 'password').value = 'hunter2';
      return item;
    };
    const raw = () => VaultCrypto.generateKey(), b64 = VaultCrypto.b64e;
    const pub = await TeamKeys.getPublicKeyB64();
    const cid = crypto.randomUUID(), ckRaw = raw(), ck = b64(ckRaw);
    const inside = login('In a collection');
    const share = async (title, via) => {
      const id = crypto.randomUUID(), skRaw = raw(), sk = b64(skRaw);
      return { id, record: await VaultCrypto.encryptItem(login(title, id), sk), role: 'view', whole: true, revision: 1, owner: { email: 'owner@acme.io' }, via: [await via(id, skRaw, sk)] };
    };
    const shares = [
      await share('Shared directly', async (id, skRaw) => ({ user_id: 'u1', wrapped_key: await TeamKeys.wrapUserShare(skRaw, pub) })),
      await share('Shared through it', async (id, skRaw, sk) => ({ collection_id: cid, wrapped_key: await VaultCrypto.encryptName(sk, ck, id) })),
    ];
    await chrome.storage.session.set({ collectionKeys: { [cid]: ck }, shareKeys: { [shares[0].id]: 'old' }, sharedKeysReady: true });
    await chrome.storage.local.set({ userPlan: 'team_lite' });
    return {
      cid, shares, item: { id: inside.id, record: await VaultCrypto.encryptItem(inside, ck), revision: 1, deleted: false },
      row: { id: cid, team_id: 't1', role: 'view', members: 2, encrypted_name: await VaultCrypto.encryptName('Infra', ck, cid), wrapped_key: await TeamKeys.wrapUserShare(ckRaw, pub) },
    };
  });
  const serve = body => route => route.fulfill(api.down ? { status: 500, body: '{}' } : { contentType: 'application/json', body: JSON.stringify(body) });
  await context.route('http://localhost:9999/collections', serve({ collections: [made.row] }));
  await context.route('http://localhost:9999/collections/**', serve({ items: [made.item], revision: 1, more: false }));
  await context.route('http://localhost:9999/shares/with-me', serve({ shares: made.shares }));
  return api;
}
const EVERY_SHARED = ['In a collection', 'Shared directly', 'Shared through it'];

for (const failing of [false, true]) {
  test(`session keys from before the update open again${failing ? ' after a passing failure' : ''}`, async ({ context, extensionId }) => {
    const { page } = await ana(context, extensionId);
    const api = await beforeTags(context, page);
    const sw = await worker(context);
    const logins = () => sw.evaluate(async () => (await sharedLogins()).map(i => i.title).sort());
    if (failing) {
      api.down = true;
      expect(await logins()).toEqual([]);
      api.down = false;
      await sw.evaluate(() => { _sharedKeysAt = 0; }); // the minute between tries
    }
    expect(await logins()).toEqual(EVERY_SHARED);
    expect((await page.evaluate(() => chrome.storage.session.get('sharedKeysOf'))).sharedKeysOf).toBe('u1');
  });
}

test('live codes are listed and asked for with sync off', async ({ context, extensionId }) => {
  const { page } = await ana(context, extensionId);
  await page.evaluate(() => chrome.storage.local.remove('syncEnabled'));
  const cid = crypto.randomUUID();
  const made = await page.evaluate(async id => {
    const key = VaultCrypto.b64e(VaultCrypto.generateKey());
    return { key, share: await VaultCrypto.encryptName(VaultCrypto.b64e(VaultCrypto.generateKey()), key, `code-share:${id}`) };
  }, cid);
  const asked = [];
  await context.route('http://localhost:9999/teams/**', route => {
    const request = route.request();
    asked.push(`${request.method()} ${request.headers().authorization?.slice(7)}`);
    return route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify(request.method() === 'GET'
        ? [{ id: 'code-1', account_name: 'GitHub', owner_email: 'owner@acme.io', collection_id: cid, encrypted_collection_share: made.share }]
        : { code: '123456' }),
    });
  });
  const code = await page.evaluate(async key => {
    const [c] = await Sharing.getSharedCodes('t1', () => key);
    return Sharing.requestTotp('t1', c.id, c.k1, 'copy', c.collection_id, c.account);
  }, made.key);
  expect(code).toBe('123456');
  expect(asked).toEqual(['GET atA', 'POST atA']);
});
