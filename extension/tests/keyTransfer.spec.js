import { chromium } from '@playwright/test';
import { createHmac } from 'crypto';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { test, expect, waitForVault, closeWelcome, TEST_PASSWORD, TEST_VAULT_KEY, UNLOCK_MS } from './fixtures.js';
import { account, session, fakeServer, openPopup } from './fakeAccount.js';

// "Set up another computer": the computer that works shows a one-time code
// (keyTransfer.js, transferView.js), another profile types it.

const signedIn = () => ({ cloudSession: { ...session(), signInId: 'first' }, userPlan: 'personal' });
// `at2`: the same account after signing out and in again.
const newServer = () => ({ blob: null, items: [], calls: [], tokens: { at: 'u1', at2: 'u1', bt: 'u2' } });
const signInAgain = page => page.evaluate(s => chrome.storage.local.set({ cloudSession: s }),
  { ...session(), access_token: 'at2', refresh_token: 'rt2', signInId: 'second' });
const other = () => ({ access_token: 'bt', refresh_token: 'rt2', expires_at: Date.now() + 3600e3, user: { id: 'u2', email: 'bo@acme.io' } });
const sent = (server, start) => server.calls.filter(c => c.startsWith(start));
const transferState = page => page.evaluate(async () => (await chrome.storage.session.get('keyTransfer')).keyTransfer ?? null);
const idle = page => expect.poll(() => page.evaluate(() => _syncInProgress), { timeout: 15_000 }).toBe(false);
const WRONG = "That code didn't work. Check it, or make a new one on the other computer.";

// Everything a browser sends, to look for what never may be in it.
function watchRequests(context, seen) {
  context.on('request', r => { if (r.url().startsWith('http://localhost:9999')) seen.push(`${r.url()} ${r.postData() ?? ''}`); });
}

// The computer that works: signed in, syncing one note.
async function working(context, extensionId, server = newServer()) {
  await fakeServer(context, server);
  const page = await openPopup(context, extensionId, { ...signedIn(), syncEnabled: true });
  await waitForVault(page);
  await page.evaluate(async () => {
    await VaultStore.save([{ ...Vault.newItem('note'), title: 'Alpha' }], await VaultKeys.getKey());
  });
  // Asked until the note is up: a doSync while the popup's own is running does
  // nothing, and that one may be past the upload of items already.
  await expect.poll(async () => {
    await page.evaluate(() => doSync());
    await idle(page);
    return server.items.length;
  }).toBeGreaterThan(0);
  expect(server.blob).toBeTruthy();
  await page.locator('#nav-sync').click();
  await expect(page.locator('#sv-active')).toBeVisible();
  return { page, server };
}

async function ask(page, password = TEST_PASSWORD) {
  await page.locator('#btn-setup-other').click();
  await page.locator('#transfer-password').fill(password);
  await page.locator('#btn-transfer-create').click();
}

async function makeCode(page) {
  await expect(page.locator('#transfer-password')).toBeVisible();
  await page.locator('#transfer-password').fill(TEST_PASSWORD);
  await page.locator('#btn-transfer-create').click();
  await expect(page.locator('#transfer-code-value')).toHaveText(/^\w{4}(-\w{4}){3}$/, { timeout: UNLOCK_MS });
  return page.locator('#transfer-code-value').textContent();
}

const showCode = async page => { await page.locator('#btn-setup-other').click(); return makeCode(page); };

async function otherBrowser(server, seen) {
  const dir = mkdtempSync(path.join(tmpdir(), 'otpilot-other-'));
  const extension = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const headless = !!process.env.HEADLESS;
  const context = await chromium.launchPersistentContext(dir, {
    headless, ...(headless ? { channel: 'chromium' } : {}),
    args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
  });
  await closeWelcome(context);
  await fakeServer(context, server);
  if (seen) watchRequests(context, seen);
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
  const id = new URL(worker.url()).host;
  return { context, id, close: async () => { await context.close(); rmSync(dir, { recursive: true, force: true }); } };
}

// The new computer: signed in, its own vault key, on Sync.
async function fresh(browser) {
  const page = await openPopup(browser.context, browser.id, signedIn());
  await waitForVault(page);
  // Its own new vault and recovery key, as after installing.
  await page.evaluate(async password => {
    await chrome.storage.local.remove(['vaultKeyWrapped', 'vaultKeyCheck']);
    await chrome.storage.session.clear();
    await VaultLock.setup(password);
  }, TEST_PASSWORD);
  await page.reload();
  await waitForVault(page);
  await page.locator('#nav-sync').click();
  await expect(page.locator('#restore-code')).toBeVisible();
  return page;
}

async function type(page, code, password = TEST_PASSWORD) {
  await page.locator('#restore-code-input').fill(code);
  await page.locator('#restore-code-password').fill(password);
  await page.locator('#btn-restore-code').click();
}

const titles = page => page.evaluate(async () => (await VaultStore.readAll(await VaultKeys.getKey())).items.map(i => i.title));
// Nothing of the account's was taken.
const untouched = async page => {
  expect(await page.evaluate(() => VaultKeys.getKey())).not.toBe(TEST_VAULT_KEY);
  expect(await page.evaluate(async () => !!(await chrome.storage.local.get('syncEnabled')).syncEnabled)).toBe(false);
};

// Runs `body` with a working computer showing a code, and a new one.
async function pair(context, extensionId, body, { server = newServer(), seen } = {}) {
  if (seen) watchRequests(context, seen);
  const a = await working(context, extensionId, server);
  const code = await showCode(a.page);
  const browser = await otherBrowser(server, seen);
  try { await body({ a: a.page, b: await fresh(browser), code, server, browser }); }
  finally { await browser.close(); }
}

test('a new computer is set up with the code; the code and the key go nowhere', async ({ context, extensionId }) => {
  const seen = [];
  await pair(context, extensionId, async ({ a, b, code, server }) => {
    const bare = code.replaceAll('-', '');
    await type(b, ` ${code.toLowerCase().replaceAll('-', ' ')} `);
    await expect(b.locator('#sv-active')).toBeVisible({ timeout: UNLOCK_MS });
    await expect(b.locator('#sync-status-text')).toContainText('Restored');
    expect(await titles(b)).toContain('Alpha');
    expect(await b.evaluate(() => VaultKeys.getKey())).toBe(TEST_VAULT_KEY);
    await expect.poll(() => server.transfer.state).toBe('done');
    await expect(a.locator('#transfer-ended')).toHaveText('Your other computer is set up.', { timeout: 15_000 });
    expect(await transferState(a)).toBeNull();
    // Its mark stays on the server: seeing it deletes nothing.
    await a.waitForTimeout(500);
    expect(server.transfer?.state).toBe('done');
    expect(server.transferCalls.filter(c => c.startsWith('DELETE'))).toHaveLength(1); // the new computer's

    for (const secret of [bare, code, bare.toLowerCase(), TEST_VAULT_KEY]) {
      expect(seen.filter(r => r.includes(secret))).toEqual([]);
      for (const page of [a, b]) {
        expect(await page.evaluate(async () => JSON.stringify(await chrome.storage.local.get(null)))).not.toContain(secret);
      }
      // (The new computer's own vault holds the key from here on, out of the page.)
      expect(await b.evaluate(s => [document.documentElement.innerHTML, ...[...document.querySelectorAll('input')].map(i => i.value)].some(t => t.includes(s)), secret)).toBe(false);
    }
  }, { seen });
});

test('the secret is bound to the code, the account and the transfer; typed codes are normalized', async ({ context, extensionId }) => {
  const page = await openPopup(context, extensionId);
  const code = '0123456789ABCDEF';
  const field = s => Buffer.concat([Buffer.from([0, 0, 0, s.length]), Buffer.from(s)]);
  const expected = createHmac('sha256', code).update(Buffer.concat(['otpilot:key-transfer:v1', 'u1', 'id-1'].map(field))).digest('base64');
  const secret = (c, u, id) => page.evaluate(([x, y, z]) => KeyTransfer.secretFor(x, y, z), [c, u, id]);
  expect(await secret(code, 'u1', 'id-1')).toBe(expected);
  expect(expected).toBe('lusDQQG5Z+nyW4PBOMwyrXG6uxPri8l6WujEQhtg+A0=');
  for (const [c, u, id] of [['0123456789ABCDEG', 'u1', 'id-1'], [code, 'u2', 'id-1'], [code, 'u1', 'id-2'], [code, 'u1i', 'd-1']]) {
    expect(await secret(c, u, id)).not.toBe(expected);
  }
  const normalize = t => page.evaluate(x => KeyTransfer.normalize(x), t);
  expect(await normalize(' o123-4567 89ab–cdef ')).toBe(code);
  expect(await normalize('OIL0-0000-0000-0000')).toBe('0110000000000000');
  for (const bad of ['', '0123456789ABCDE', '0123456789ABCDEFF', 'U123456789ABCDEF', '0123456789ABCDE!']) {
    expect(await normalize(bad), bad).toBeNull();
  }
});

test('a wrong code downloads once; a new one is fetched with a click', async ({ context, extensionId }) => {
  await pair(context, extensionId, async ({ a, b, code, server }) => {
    const wrong = code.replace(/^./, c => (c === '7' ? '8' : '7'));
    await type(b, 'nope');
    await expect(b.locator('#restore-code-err')).toHaveText(WRONG);
    expect(server.downloads).toBeUndefined();
    await type(b, wrong);
    await expect(b.locator('#restore-code-err')).toHaveText(WRONG, { timeout: UNLOCK_MS });
    await type(b, wrong);
    await expect(b.locator('#restore-code-err')).toHaveText(WRONG, { timeout: UNLOCK_MS });
    expect(server.downloads).toBe(1);
    await untouched(b);
    await expect(a.locator('#transfer-state')).toContainText('A computer is using it: ', { timeout: 15_000 });
    await expect(a.locator('#transfer-state')).toContainText("If this isn't you, it can open your vault");
    await expect(a.locator('#transfer-state')).toContainText('change your important passwords now');

    await a.locator('#btn-transfer-new').click();
    const next = await makeCode(a);
    expect(next).not.toBe(code);
    await type(b, next);
    await expect(b.locator('#restore-code-err')).toHaveText(WRONG, { timeout: UNLOCK_MS });
    await b.locator('#btn-restore-code-again').click();
    await expect(b.locator('#sv-active')).toBeVisible({ timeout: UNLOCK_MS });
    expect(server.downloads).toBe(2);
  });
});

test("this browser's password is checked, and a wrong one takes nothing", async ({ context, extensionId }) => {
  await pair(context, extensionId, async ({ b, code }) => {
    await type(b, code, 'not it');
    await expect(b.locator('#restore-code-err')).toHaveText('Incorrect master password for this browser.', { timeout: UNLOCK_MS });
    await untouched(b);
  });
});

test('a key put in its place on the server never opens', async ({ context, extensionId }) => {
  await pair(context, extensionId, async ({ b, code, server }) => {
    server.transfer.wrapped = await b.evaluate(() => VaultCrypto.wrapVaultKey(VaultCrypto.b64e(VaultCrypto.generateKey()), 'guess'));
    await type(b, code);
    await expect(b.locator('#restore-code-err')).toHaveText(WRONG, { timeout: UNLOCK_MS });
    await untouched(b);
  });
});

test('an expired code no longer works, on either computer', async ({ context, extensionId }) => {
  await pair(context, extensionId, async ({ a, b, code, server }) => {
    server.transfer.expiresAt = Date.now() - 1;
    await type(b, code);
    await expect(b.locator('#restore-code-err')).toContainText("There's no code waiting.");
    await expect(a.locator('#transfer-ended')).toHaveText('That code no longer works.', { timeout: 15_000 });
    expect(await transferState(a)).toBeNull();
    await expect(a.locator('#transfer-code-value')).toHaveText('');
    await untouched(b);
  });
});

test('its own clock ends it too, and another sign-in putting one in its place never reads as done', async ({ context, extensionId }) => {
  const { page, server } = await working(context, extensionId);
  await showCode(page);
  await page.evaluate(async () => {
    const { keyTransfer } = await chrome.storage.session.get('keyTransfer');
    await chrome.storage.session.set({ keyTransfer: { ...keyTransfer, expiresAt: Date.now() - 1 } });
  });
  await expect(page.locator('#transfer-ended')).toHaveText('That code no longer works.');
  await page.locator('#btn-transfer-new').click();
  await makeCode(page);
  Object.assign(server.transfer, { by: 'someone else', state: 'done' });
  await expect(page.locator('#transfer-ended')).toHaveText('That code no longer works.', { timeout: 15_000 });
});

test('the code comes back with the popup, is not asked about elsewhere, and Cancel deletes it', async ({ context, extensionId }) => {
  const { page, server } = await working(context, extensionId);
  const code = await showCode(page);
  await expect(page.locator('#transfer-state')).toBeHidden();
  // Another view: nothing is asked.
  await page.locator('#nav-config').click();
  const asked = sent(server, 'GET /key-transfers').length;
  await page.waitForTimeout(4000);
  expect(sent(server, 'GET /key-transfers')).toHaveLength(asked);
  await page.reload();
  await waitForVault(page);
  await page.locator('#nav-sync').click();
  await expect(page.locator('#transfer-code-value')).toHaveText(code);
  await expect.poll(() => sent(server, 'GET /key-transfers').length, { timeout: 15_000 }).toBeGreaterThan(asked);
  await page.locator('#btn-transfer-back').click();
  await expect(page.locator('#sv-active')).toBeVisible();
  await expect(page.locator('#transfer-code-value')).toHaveText('');
  await page.locator('#btn-setup-other').click();
  await page.locator('#btn-transfer-cancel').click();
  await expect.poll(() => server.transfer).toBeNull();
  expect(await transferState(page)).toBeNull();
  await expect(page.locator('#transfer-password')).toBeVisible();
});

const ENDS = {
  lock: page => page.locator('#btn-logout').click(),
  'an automatic lock': page => page.context().serviceWorkers()[0].evaluate(() => VaultLock.lock()),
  'turning sync off': page => page.evaluate(() => CloudSync.deleteSyncKey()),
  'signing out': async page => {
    await page.locator('#btn-transfer-back').click();
    await page.locator('#btn-cloud-signout').click();
    await page.locator('#btn-confirm-stop-sync').click();
  },
};
for (const [how, end] of Object.entries(ENDS)) {
  test(`${how} takes the code and its upload`, async ({ context, extensionId }) => {
    const { page, server } = await working(context, extensionId);
    await showCode(page);
    await end(page);
    await expect.poll(() => transferState(page)).toBeNull();
    await expect.poll(() => server.transfer).toBeNull();
    await expect(page.locator('#transfer-code-value')).toHaveText('');
  });
}

test('another account signing in takes the code', async ({ context, extensionId }) => {
  const { page } = await working(context, extensionId);
  await showCode(page);
  await page.evaluate(s => chrome.storage.local.set({ cloudSession: s }), other());
  await expect.poll(() => transferState(page)).toBeNull();
});

// Ended while the upload is on its way: deleted again once it has arrived.
for (const [how, end] of Object.entries({
  cancelled: page => page.locator('#btn-transfer-cancel').click(),
  locked: page => page.locator('#btn-logout').click(),
  'sync turned off': page => page.evaluate(() => CloudSync.deleteSyncKey()),
})) {
  test(`${how} with the upload in flight, it is deleted when the answer comes`, async ({ context, extensionId }) => {
    const { page, server } = await working(context, extensionId);
    let release, held = false;
    server.holdTransfer = method => (method === 'PUT' ? new Promise(r => { held = true; release = r; }) : undefined);
    await ask(page);
    await expect.poll(() => held, { timeout: UNLOCK_MS }).toBe(true);
    await end(page);
    // The DELETE that ended it got there first, and found nothing.
    await expect.poll(() => sent(server, 'DELETE /key-transfers').length).toBe(1);
    release();
    await expect.poll(() => sent(server, 'DELETE /key-transfers').length).toBeGreaterThan(1);
    await expect.poll(() => server.transfer).toBeNull();
    expect(await transferState(page)).toBeNull();
    await expect(page.locator('#transfer-code-value')).toHaveText('');
  });
}

test('another account signing in with the upload in flight: no code is shown', async ({ context, extensionId }) => {
  const { page, server } = await working(context, extensionId);
  let release, held = false;
  server.holdTransfer = method => (method === 'PUT' ? new Promise(r => { held = true; release = r; }) : undefined);
  await ask(page);
  await expect.poll(() => held, { timeout: UNLOCK_MS }).toBe(true);
  await page.evaluate(s => chrome.storage.local.set({ cloudSession: s }), other());
  release();
  await expect.poll(() => page.evaluate(() => _transferMaking)).toBe(false);
  expect(await transferState(page)).toBeNull();
  await expect(page.locator('#transfer-code-value')).toHaveText('');
});

for (const [how, end] of Object.entries({
  'locking': page => page.evaluate(() => VaultLock.lock()),
  'leaving the view': page => page.locator('#nav-config').click(),
  'trying another way': page => page.locator('#btn-restore-use-key').click(),
  'another account signing in': page => page.evaluate(s => chrome.storage.local.set({ cloudSession: s }), other()),
})) {
  test(`${how} with the download in flight abandons it`, async ({ context, extensionId }) => {
    await pair(context, extensionId, async ({ b, code, server }) => {
      let release, held = false;
      server.holdTransfer = (method, at) => (at.endsWith('/download') ? new Promise(r => { held = true; release = r; }) : undefined);
      await type(b, code);
      await expect.poll(() => held).toBe(true);
      await end(b);
      release();
      await expect.poll(() => b.evaluate(() => document.getElementById('btn-restore-code').disabled)).toBe(false);
      expect(await b.evaluate(async () => !!(await chrome.storage.local.get('syncEnabled')).syncEnabled)).toBe(false);
      expect(await b.evaluate(() => VaultKeys.getKey())).not.toBe(TEST_VAULT_KEY);
      expect(sent(server, 'DELETE /key-transfers')).toEqual([]);
    });
  });
}

test('a download that fails after the key is in is finished with Try again, then reported', async ({ context, extensionId }) => {
  await pair(context, extensionId, async ({ b, code, server }) => {
    let listings = 0;
    server.before = (method, at) => (at === '/vault/items' && ++listings > 1 ? 500 : undefined);
    await type(b, code);
    await expect(b.locator('#btn-restore-key')).toHaveText('Try again', { timeout: UNLOCK_MS });
    await expect(b.locator('#sync-restore-err')).toHaveText('The code worked. Check your connection and try again.');
    await expect(b.locator('#restore-code')).toBeHidden();
    expect(server.transfer.state).toBe('downloaded');
    server.before = null;
    await b.locator('#btn-restore-key').click();
    await expect(b.locator('#sv-active')).toBeVisible({ timeout: UNLOCK_MS });
    await expect.poll(() => server.transfer.state).toBe('done');
  });
});

test('no code for a wrong password, data its key cannot open, or an unfinished Start fresh', async ({ context, extensionId }) => {
  const { page, server } = await working(context, extensionId);
  await ask(page, 'not it');
  await expect(page.locator('#transfer-err')).toHaveText('Incorrect master password.', { timeout: UNLOCK_MS });
  const stranger = await account(context, extensionId, [{ title: 'Elsewhere', password: 'x' }]);
  const { blob, items } = server;
  const create = async () => {
    await page.locator('#transfer-password').fill(TEST_PASSWORD);
    await page.locator('#btn-transfer-create').click();
  };

  server.blob = stranger.server.blob;
  server.items = stranger.server.items;
  await create();
  await expect(page.locator('#transfer-err')).toContainText("doesn't open your synced data", { timeout: UNLOCK_MS });

  server.blob = null;
  server.items = [];
  await create();
  await expect(page.locator('#transfer-err')).toContainText('Nothing is synced yet', { timeout: UNLOCK_MS });

  server.blob = blob;
  server.items = items;
  await page.evaluate(() => chrome.storage.local.set({ restoreUnfinished: { user: 'u1' } }));
  await create();
  await expect(page.locator('#transfer-err')).toContainText("hasn't finished restoring", { timeout: UNLOCK_MS });
  await page.evaluate(() => chrome.storage.local.set({ restoreUnfinished: null, pendingStartFresh: { id: 'f', user: 'u1' } }));
  await create();
  await expect(page.locator('#transfer-err')).toContainText("Start fresh isn't finished", { timeout: UNLOCK_MS });
  expect(sent(server, 'PUT /key-transfers')).toEqual([]);
  expect(await transferState(page)).toBeNull();

  // Only part of it unreadable: made, and said.
  await page.evaluate(() => chrome.storage.local.remove(['restoreUnfinished', 'pendingStartFresh']));
  server.items = [...items, { ...stranger.server.items[0], revision: 99 }];
  await makeCode(page);
  await expect(page.locator('#transfer-unread')).toBeVisible();
});

test('offline or with an older API no code is shown; on Free there is no button', async ({ context, extensionId }) => {
  const { page, server } = await working(context, extensionId);
  server.noTransfers = true;
  await ask(page);
  await expect(page.locator('#transfer-err')).toHaveText('Not available yet. Use your recovery key.', { timeout: UNLOCK_MS });
  server.noTransfers = false;
  server.lose = (method, at) => method === 'PUT' && at.startsWith('/key-transfers');
  await page.locator('#transfer-password').fill(TEST_PASSWORD);
  await page.locator('#btn-transfer-create').click();
  await expect(page.locator('#transfer-err')).toHaveText('Connect to the internet and try again.', { timeout: UNLOCK_MS });
  // It arrived: the answer didn't, so it's taken back.
  await expect.poll(() => server.transfer).toBeNull();
  await expect(page.locator('#transfer-code')).toBeHidden();

  server.lose = null;
  server.plan = 'free';
  await page.reload();
  await waitForVault(page);
  await page.locator('#nav-sync').click();
  await expect(page.locator('#sv-free')).toBeVisible();
  await expect(page.locator('#btn-setup-other')).toBeHidden();
});

test("the new computer says when the server doesn't have this yet", async ({ context, extensionId }) => {
  await pair(context, extensionId, async ({ b, code, server }) => {
    server.noTransfers = true;
    await type(b, code);
    await expect(b.locator('#restore-code-err')).toHaveText('Not available yet. Use your recovery key.');
    server.noTransfers = false;
    server.lose = (method, at) => at.endsWith('/download');
    await type(b, code);
    await expect(b.locator('#restore-code-err')).toHaveText('Connect to the internet and try again.');
    await untouched(b);
  });
});

// Signing out never waits for the network to take the code away.
for (const [how, mode] of [
  ['Stop syncing', 'active'],
  ['signing out on Free', 'free'],
  ['signing out on Free with a Start fresh pending', 'free-pending'],
]) {
  test(`${how} with the DELETE stuck: the code is gone and sync off before it answers, popup closed or not`, async ({ context, extensionId }) => {
    const { page, server } = await working(context, extensionId);
    await showCode(page);
    await page.locator('#btn-transfer-back').click();
    server.holdTransfer = method => (method === 'DELETE' ? new Promise(() => {}) : undefined);
    if (mode !== 'active') {
      server.plan = 'free';
      await page.reload();
      await waitForVault(page);
      await page.locator('#nav-sync').click();
      await expect(page.locator('#sv-free')).toBeVisible();
      if (mode === 'free-pending') {
        await page.evaluate(() => chrome.storage.local.set({ pendingStartFresh: { id: 'sf', user: 'u1', stage: 'replace', confirmedAt: Date.now() } }));
      }
      await page.locator('#btn-free-signout').click();
    } else {
      await page.locator('#btn-cloud-signout').click();
      await page.locator('#btn-confirm-stop-sync').click();
    }
    await expect.poll(() => sent(server, 'DELETE /key-transfers').length).toBeGreaterThan(0);
    // The DELETE still has no answer: the popup is closed.
    const other = await context.newPage();
    await other.goto(`chrome-extension://${extensionId}/popup.html`);
    await page.close();
    expect(await transferState(other)).toBeNull();
    // On Free with nothing pending, sync goes off only with its account back.
    if (mode !== 'free') {
      expect(await other.evaluate(() => chrome.storage.local.get(['syncEnabled', 'pendingStartFresh']))).toEqual({});
    }
  });
}

test('a stuck DELETE holds the sign out only briefly', async ({ context, extensionId }) => {
  const { page, server } = await working(context, extensionId);
  await showCode(page);
  await page.locator('#btn-transfer-back').click();
  server.holdTransfer = method => (method === 'DELETE' ? new Promise(() => {}) : undefined);
  await page.locator('#btn-cloud-signout').click();
  await page.locator('#btn-confirm-stop-sync').click();
  await expect(page.locator('#sv-signin')).toBeVisible({ timeout: 10_000 });
  expect(server.transferCalls.filter(c => c.startsWith('DELETE'))).not.toContain('DELETE at2');
});

// The background's alarm, fired now.
const ring = worker => worker.evaluate(() => chrome.alarms.create(AUTOLOCK_ALARM, { when: Date.now() }));
const workerState = worker => worker.evaluate(async () => (await chrome.storage.session.get('keyTransfer')).keyTransfer ?? null);

test('with the popup closed, the alarm drops a code past its time and leaves a newer one', async ({ context, extensionId }) => {
  const { page, server } = await working(context, extensionId);
  await showCode(page);
  const worker = context.serviceWorkers()[0];
  // Closed first: nothing but the alarm can see it end.
  await page.close();
  const expire = () => worker.evaluate(async () => {
    const { keyTransfer } = await chrome.storage.session.get('keyTransfer');
    await chrome.storage.session.set({ keyTransfer: { ...keyTransfer, expiresAt: Date.now() - 1 } });
  });
  await expire();
  await ring(worker);
  await expect.poll(() => workerState(worker), { timeout: 15_000 }).toBeNull();
  await expect.poll(() => server.transfer).toBeNull();

  // Again, but a new code takes its place before the alarm rings.
  const again = await context.newPage();
  await again.goto(`chrome-extension://${extensionId}/popup.html`);
  await waitForVault(again);
  await again.locator('#nav-sync').click();
  await showCode(again);
  await again.close();
  await expire();
  const next = await context.newPage();
  await next.goto(`chrome-extension://${extensionId}/popup.html`);
  await waitForVault(next);
  await next.locator('#nav-sync').click();
  await next.locator('#btn-setup-other').click();
  await makeCode(next);
  const newer = await workerState(worker);
  const uploaded = server.transfer.id;
  expect(uploaded).toBe(newer.id);
  await next.close();
  await ring(worker);
  // The alarm has run: its handler is done once the lock it takes is free again.
  await expect.poll(() => worker.evaluate(async () => !(await chrome.alarms.get(AUTOLOCK_ALARM)))).toBe(true);
  await worker.evaluate(() => KeyTransfer.expire());
  expect(await workerState(worker)).toEqual(newer);
  expect(server.transfer?.id).toBe(uploaded);
});

test('what was half typed leaves the page with the view and with the sign-in', async ({ context, extensionId }) => {
  await pair(context, extensionId, async ({ a, b }) => {
    const values = (page, ids) => page.evaluate(list => list.map(id => document.getElementById(id).value), ids);
    const restore = ['restore-code-input', 'restore-code-password'];
    const fill = async () => {
      await b.locator('#restore-code-input').fill('ABCD-12');
      await b.locator('#restore-code-password').fill('half');
      await a.locator('#btn-transfer-new').click();
      await a.locator('#transfer-password').fill('half');
    };
    await fill();
    await a.locator('#nav-config').click();
    await b.locator('#nav-config').click();
    expect(await values(b, restore)).toEqual(['', '']);
    expect(await values(a, ['transfer-password'])).toEqual(['']);

    for (const page of [a, b]) await page.locator('#nav-sync').click();
    await expect(b.locator('#restore-code')).toBeVisible();
    await a.locator('#btn-setup-other').click();
    await b.locator('#restore-code-input').fill('ABCD-12');
    await b.locator('#restore-code-password').fill('half');
    await a.locator('#transfer-password').fill('half');
    for (const page of [a, b]) await signInAgain(page);
    await expect.poll(() => values(b, restore)).toEqual(['', '']);
    await expect.poll(() => values(a, ['transfer-password'])).toEqual(['']);
  });
});

test('a code is never written into a view that is not on screen', async ({ context, extensionId }) => {
  const { page } = await working(context, extensionId);
  const code = await showCode(page);
  await page.locator('#nav-config').click();
  await expect(page.locator('#transfer-code-value')).toHaveText('');
  // A redraw still on its way (the Sync view asked for before leaving).
  await page.evaluate(async () => { await showTransfer(); await renderTransfer(); });
  await expect(page.locator('#transfer-code-value')).toHaveText('');
  expect(await page.content()).not.toContain(code);
});

test('signed out and in again, same account, with the upload in flight: nothing is shown or asked as the new sign-in', async ({ context, extensionId }) => {
  const { page, server } = await working(context, extensionId);
  let release, held = false;
  server.holdTransfer = method => (method === 'PUT' ? new Promise(r => { held = true; release = r; }) : undefined);
  await ask(page);
  await expect.poll(() => held, { timeout: UNLOCK_MS }).toBe(true);
  await signInAgain(page);
  await expect.poll(() => transferState(page)).toBeNull();
  release();
  await expect.poll(() => page.evaluate(() => _transferMaking)).toBe(false);
  expect(await transferState(page)).toBeNull();
  await expect(page.locator('#transfer-code-value')).toHaveText('');
  // Its sign-in is over: left to expire, never touched with the new one's token.
  expect(server.transferCalls.filter(c => c.endsWith(' at2'))).toEqual([]);
});

test('signed out and in again, same account, with the download in flight: nothing is adopted', async ({ context, extensionId }) => {
  await pair(context, extensionId, async ({ b, code, server }) => {
    let release, held = false;
    server.holdTransfer = (method, at) => (at.endsWith('/download') ? new Promise(r => { held = true; release = r; }) : undefined);
    await type(b, code);
    await expect.poll(() => held).toBe(true);
    await signInAgain(b);
    release();
    await expect.poll(() => b.evaluate(() => document.getElementById('btn-restore-code').disabled)).toBe(false);
    await untouched(b);
    expect(server.transferCalls.filter(c => c.endsWith(' at2'))).toEqual([]);
  });
});

// The guard holds the vault lock: asking settledStanding there (it takes it to
// record an owner) would never come back.
test('ownership lost while the code is being made: refused, not stuck', async ({ context, extensionId }) => {
  const { page, server } = await working(context, extensionId);
  server.before = async (method, at) => {
    if (at !== '/vault/items') return undefined;
    server.before = null;
    await page.evaluate(() => chrome.storage.local.remove('vaultOwner'));
  };
  await ask(page);
  await expect.poll(() => page.evaluate(() => _transferMaking), { timeout: UNLOCK_MS }).toBe(false);
  expect(sent(server, 'PUT /key-transfers')).toEqual([]);
  expect(await transferState(page)).toBeNull();
});

// ── The code field ──

const codeField = async (context, extensionId) => {
  await fakeServer(context, (await account(context, extensionId, [{ type: 'note', title: 'Alpha' }])).server);
  const page = await openPopup(context, extensionId, signedIn());
  await waitForVault(page);
  await page.locator('#nav-sync').click();
  const field = page.locator('#restore-code-input');
  await expect(field).toBeVisible();
  return { page, field };
};
const caret = field => field.evaluate(el => el.selectionStart);
const at = (field, position) => field.evaluate((el, n) => el.setSelectionRange(n, n), position);
const focused = page => page.evaluate(() => document.activeElement?.id);

test('the code field formats what is typed, and moves to the password once complete', async ({ context, extensionId }) => {
  const { page, field } = await codeField(context, extensionId);
  await expect(field).toHaveAttribute('placeholder', 'XXXX-XXXX-XXXX-XXXX');
  await expect(field).toHaveAttribute('aria-label', 'One-time code');
  await expect(field).toHaveAttribute('spellcheck', 'false');
  await field.click();
  await page.keyboard.type('oil4');
  await expect(field).toHaveValue('0114');
  await page.keyboard.type('5 -!u67');
  await expect(field).toHaveValue('0114-567');
  await page.keyboard.type('89abcdef');
  await expect(field).toHaveValue('0114-5678-9ABC-DEF');
  expect(await focused(page)).toBe('restore-code-input');
  await page.keyboard.type('g');
  await expect(field).toHaveValue('0114-5678-9ABC-DEFG');
  await expect.poll(() => focused(page)).toBe('restore-code-password');
  // No 17th.
  await field.click();
  await page.keyboard.press('End');
  await page.keyboard.type('H');
  await expect(field).toHaveValue('0114-5678-9ABC-DEFG');
  expect(await focused(page)).toBe('restore-code-input');
  // Enter still submits.
  await page.keyboard.press('Enter');
  await expect(page.locator('#restore-code-err')).toHaveText('Enter this browser’s master password.');
});

test('editing in the middle keeps the caret, and deleting never stops at a hyphen', async ({ context, extensionId }) => {
  const { page, field } = await codeField(context, extensionId);
  await field.click();
  await page.keyboard.type('ABCDEFGH');
  await at(field, 2);
  await page.keyboard.type('z');
  await expect(field).toHaveValue('ABZC-DEFG-H');
  expect(await caret(field)).toBe(3);
  await page.keyboard.press('Backspace');
  await expect(field).toHaveValue('ABCD-EFGH');
  expect(await caret(field)).toBe(2);
  // Right after the hyphen: the character before it goes.
  await at(field, 5);
  await page.keyboard.press('Backspace');
  await expect(field).toHaveValue('ABCE-FGH');
  expect(await caret(field)).toBe(3);
  // Delete before a hyphen takes the character after it.
  await at(field, 4);
  await page.keyboard.press('Delete');
  await expect(field).toHaveValue('ABCE-GH');
  expect(await caret(field)).toBe(4);
  // A full code finished in the middle doesn't move the focus.
  await field.fill('0123-4567-89AB-CDE');
  await at(field, 3);
  await page.keyboard.type('F');
  await expect(field).toHaveValue('012F-3456-789A-BCDE');
  expect(await focused(page)).toBe('restore-code-input');
});

test('undo brings back what was there, and a composition is formatted when it ends', async ({ context, extensionId }) => {
  const { page, field } = await codeField(context, extensionId);
  await field.click();
  await page.keyboard.type('ABCD');
  await field.evaluate(el => el.blur());
  await field.click();
  await page.keyboard.press('End');
  await page.keyboard.type('e');
  await expect(field).toHaveValue('ABCD-E');
  await field.evaluate(() => document.execCommand('undo'));
  await expect(field).not.toHaveValue('ABCD-E');
  expect((await field.inputValue()).length).toBeLessThan(6);
  await field.evaluate(() => document.execCommand('redo'));
  await expect(field).toHaveValue('ABCD-E');

  await field.fill('');
  const cdp = await context.newCDPSession(page);
  await field.focus();
  await cdp.send('Input.imeSetComposition', { text: 'abcde', selectionStart: 5, selectionEnd: 5 });
  await expect(field).toHaveValue('abcde'); // untouched while composing
  await cdp.send('Input.insertText', { text: 'abcde' });
  await expect(field).toHaveValue('ABCD-E');
});

test('pasting takes a code however it comes', async ({ context, extensionId }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const { page, field } = await codeField(context, extensionId);
  const paste = async text => {
    await field.fill('');
    await page.evaluate(t => navigator.clipboard.writeText(t), text);
    await field.click();
    await page.keyboard.press('ControlOrMeta+V');
  };
  const code = '7K3M-9QWD-2FXT-R8NC';
  for (const text of [
    code, code.toLowerCase(), '7K3M9QWD2FXTR8NC', ' 7k3m 9qwd 2fxt r8nc ', '7K3M\n9QWD\n2FXT\nR8NC\n', '7K3M – 9QWD – 2FXT – R8NC',
    `Your code is ${code}, it expires soon.`, `code:\n  ${code}\n\nsent from my phone`, 'Here: 7K3M9QWD2FXTR8NC.', 'My code: 7k3m 9qwd 2fxt r8nc (today)',
  ]) {
    await paste(text);
    await expect(field, JSON.stringify(text)).toHaveValue(code);
    await expect.poll(() => focused(page)).toBe('restore-code-password');
  }
  // Two codes, however each is written: neither is picked.
  for (const other of ['0000-1111-2222-3333', '0000111122223333', '0000 1111 2222 3333']) {
    for (const mine of [code, '7K3M9QWD2FXTR8NC', '7K3M 9QWD 2FXT R8NC']) {
      await paste(`${mine}, or: ${other}`);
      await expect(field, `${mine} / ${other}`).toHaveValue('');
    }
  }
  // A code with no digit counts too: found in a message, and a second one.
  const letters = 'ABCD EFGH JKMN PQRS';
  await paste(`My code: ${letters.toLowerCase()} (today)`);
  await expect(field).toHaveValue('ABCD-EFGH-JKMN-PQRS');
  for (const text of [`${letters}, or: ${code}`, `${code}, or: ${letters}`, `${letters} or 0000 1111 2222 3333`]) {
    await paste(text);
    await expect(field, text).toHaveValue('');
  }
  // So four short words read as a second code: nothing is guessed.
  await paste(`Then type this code: ${code}`);
  await expect(field).toHaveValue('');
  // Part of one: inserted where the caret is.
  await paste('7k3m-9q');
  await expect(field).toHaveValue('7K3M-9Q');
  expect(await focused(page)).toBe('restore-code-input');
  await page.evaluate(() => navigator.clipboard.writeText('zz'));
  await at(field, 4);
  await page.keyboard.press('ControlOrMeta+V');
  await expect(field).toHaveValue('7K3M-ZZ9Q');
  expect(await caret(field)).toBe(7);
  // A whole one over a partial one replaces it.
  await page.evaluate(t => navigator.clipboard.writeText(t), code);
  await page.keyboard.press('ControlOrMeta+V');
  await expect(field).toHaveValue(code);
});

test('Copy puts the code, hyphens and all, on the clipboard and nowhere else', async ({ context, extensionId }) => {
  const seen = [];
  watchRequests(context, seen);
  const { page } = await working(context, extensionId);
  const code = await showCode(page);
  await page.evaluate(() => {
    window.__copied = [];
    navigator.clipboard.writeText = async text => { window.__copied.push(text); };
  });
  await expect(page.locator('#transfer-code')).toContainText('Type or paste this code on your other computer');
  await expect(page.locator('#transfer-code')).toContainText('is trying to steal your vault');
  expect(await page.locator('#transfer-code-value').evaluate(el => getComputedStyle(el).userSelect)).not.toBe('none');
  await page.locator('#btn-transfer-copy').click();
  await expect(page.locator('#btn-transfer-copy')).toHaveText('Copied');
  expect(await page.evaluate(() => window.__copied)).toEqual([code]);
  await expect(page.locator('#btn-transfer-copy')).toHaveText('Copy');
  const stored = await page.evaluate(async () => JSON.stringify([await chrome.storage.local.get(null), localStorage]));
  for (const secret of [code, code.replaceAll('-', '')]) {
    expect(stored).not.toContain(secret);
    expect(seen.filter(r => r.includes(secret))).toEqual([]);
  }
  await page.evaluate(() => { navigator.clipboard.writeText = () => Promise.reject(new Error('denied')); });
  await page.locator('#btn-transfer-copy').click();
  await expect(page.locator('#transfer-err')).toHaveText("Couldn't copy. Select the code and copy it.");
});

// A composition ends when the focus leaves the field.
async function composing(context, page, field) {
  const cdp = await context.newCDPSession(page);
  await field.focus();
  await cdp.send('Input.imeSetComposition', { text: 'abcde', selectionStart: 5, selectionEnd: 5 });
  await expect(field).toHaveValue('abcde');
}

test('a composition ended by moving to the password writes and focuses nothing else', async ({ context, extensionId }) => {
  const { page, field } = await codeField(context, extensionId);
  await composing(context, page, field);
  await page.locator('#restore-code-password').click();
  await expect(field).toHaveValue('ABCD-E');
  await expect(page.locator('#restore-code-password')).toHaveValue('');
  expect(await focused(page)).toBe('restore-code-password');
});

test('a composition ended by locking leaves nothing behind', async ({ context, extensionId }) => {
  const { page, field } = await codeField(context, extensionId);
  await composing(context, page, field);
  await page.locator('#btn-logout').click();
  await expect(page.locator('#lock-password')).toBeVisible();
  await expect(field).toHaveValue('');
  await page.waitForTimeout(300);
  await expect(field).toHaveValue('');
  await expect(page.locator('#lock-password')).toHaveValue('');
});

test('a view cleared as the composition ends is not filled again', async ({ context, extensionId }) => {
  const { page, field } = await codeField(context, extensionId);
  await composing(context, page, field);
  // In one turn: the composition ends (its formatting still to run) and the
  // view is cleared, as a lock does.
  await page.evaluate(() => {
    document.getElementById('restore-code-password').focus();
    forgetRecoveryCopy();
  });
  await page.waitForTimeout(300);
  await expect(field).toHaveValue('');
});
