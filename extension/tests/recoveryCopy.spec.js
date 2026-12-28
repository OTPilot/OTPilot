import { chromium } from '@playwright/test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { test, expect, waitForVault, closeWelcome, TEST_PASSWORD, TEST_VAULT_KEY, UNLOCK_MS } from './fixtures.js';
import { account, session, fakeServer, openPopup } from './fakeAccount.js';

// Recovery with the master password: an opt-in copy of the vault key, wrapped
// with it, kept by the account.

const STRONG = 'plum-orbit-cactus-violin';
const STRONGER = 'harbor-quilt-meteor-lantern';
const signedIn = () => ({ cloudSession: session(), userPlan: 'personal' });
const newServer = () => ({ blob: null, items: [], calls: [] });
const stored = (page, key) => page.evaluate(async k => (await chrome.storage.local.get(k))[k] ?? null, key);
const sent = (server, start) => server.calls.filter(c => c.startsWith(start));
const run = page => page.evaluate(() => RecoveryCopy.run().catch(e => e.message));
const idle = page => expect.poll(() => page.evaluate(() => _syncInProgress), { timeout: 15_000 }).toBe(false);

// Makes `password` this browser's master password.
const usePassword = (page, password) => page.evaluate(async ([k, p]) => {
  await chrome.storage.local.set({ vaultKeyWrapped: await VaultCrypto.wrapVaultKey(k, p) });
}, [TEST_VAULT_KEY, password]);

// The key a saved copy gives with `password`, or null.
const opens = (page, server, password) => page.evaluate(async ([w, p]) => {
  try { return VaultCrypto.b64e(await VaultCrypto.unwrapVaultKey(w, p)); } catch { return null; }
}, [server.recovery.copy.wrapped, password]);

// Signed in, syncing one note, its data on the server, STRONG its password.
async function syncing(context, extensionId, server = newServer(), password = STRONG) {
  await fakeServer(context, server);
  const page = await openPopup(context, extensionId, { ...signedIn(), syncEnabled: true });
  await waitForVault(page);
  await usePassword(page, password);
  await page.evaluate(async () => {
    const key = await VaultKeys.getKey();
    await VaultStore.save([{ ...Vault.newItem('note'), title: 'Alpha' }], key);
  });
  await page.evaluate(() => doSync());
  await idle(page);
  expect(server.blob).toBeTruthy();
  return { page, server };
}

async function settings(page) {
  await page.locator('#nav-config').click();
  await page.locator('#row-settings-password').click();
  await expect(page.locator('#rc-state')).not.toHaveText('Checking…', { timeout: 15_000 });
}

async function turnOn(page, password = STRONG) {
  await page.locator('#rc-on').click();
  await page.locator('#rc-password').fill(password);
  await page.locator('#rc-confirm').click();
}

const ON = /^On\. It uses this browser’s master password/;
async function activated(context, extensionId, server) {
  const made = await syncing(context, extensionId, server);
  await settings(made.page);
  await turnOn(made.page);
  await expect(made.page.locator('#rc-state')).toHaveText(ON, { timeout: UNLOCK_MS });
  return made;
}

async function changePassword(page, current, next) {
  await page.locator('#change-pw-current').fill(current);
  await page.locator('#change-pw-new').fill(next);
  await page.locator('#change-pw-confirm').fill(next);
  await page.locator('#change-pw-submit').click();
}

test('the strength check', async ({ context, extensionId }) => {
  const page = await openPopup(context, extensionId);
  const ok = (password, email) => page.evaluate(([p, e]) => PasswordStrength.check(p, e).ok, [password, email ?? '']);
  for (const weak of ['short-1A!', 'Password1234567!', 'qwertyuiopasdf', 'aaaaaaaaaaaaaaaa', 'Summer2024Summer2024', 'otpilot-otpilot']) {
    expect(await ok(weak), weak).toBe(false);
  }
  expect(await ok('ana@acme.io!', 'ana@acme.io')).toBe(false);
  expect(await ok(STRONG, 'ana@acme.io')).toBe(true);
});

test('turned on and off from Settings; a weak password sends nothing', async ({ context, extensionId }) => {
  const server = newServer();
  const { page } = await syncing(context, extensionId, server, TEST_PASSWORD);
  await settings(page);
  await expect(page.locator('#rc-state')).toHaveText('Off.');
  await turnOn(page, TEST_PASSWORD);
  await expect(page.locator('#rc-err')).toContainText('at least 12 characters', { timeout: UNLOCK_MS });
  expect(sent(server, 'PUT /recovery-copy')).toEqual([]);
  await usePassword(page, STRONG);
  await page.locator('#rc-password').fill('not it');
  await page.locator('#rc-confirm').click();
  await expect(page.locator('#rc-err')).toHaveText('Incorrect master password.', { timeout: UNLOCK_MS });
  await page.locator('#rc-password').fill(STRONG);
  await page.locator('#rc-confirm').click();
  await expect(page.locator('#rc-state')).toHaveText(ON, { timeout: UNLOCK_MS });
  expect(await opens(page, server, STRONG)).toBe(TEST_VAULT_KEY);
  await page.locator('#rc-off').click();
  await expect(page.locator('#rc-state')).toHaveText('Off.');
  expect(server.recovery.copy).toBeNull();
});

test('asked at install, it waits for the click that turns sync on', async ({ context, extensionId }) => {
  const server = newServer();
  await fakeServer(context, server);
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/popup.html`);
  await page.locator('#lock-new-password').fill(STRONG);
  await page.locator('#lock-confirm-password').fill(STRONG);
  await page.locator('#lock-setup-btn').click();
  await expect(page.locator('#kit-recovery')).toBeVisible({ timeout: UNLOCK_MS });
  await expect(page.locator('#kit-recovery-check')).not.toBeChecked();
  await page.locator('#kit-recovery-check').check();
  await page.locator('#kit-recovery-password').fill(STRONG);
  await page.locator('#kit-recovery-confirm').click();
  await expect(page.locator('#kit-recovery-msg')).toHaveText('Not on yet: it turns on when you enable sync.', { timeout: UNLOCK_MS });
  await page.locator('#lock-kit-later').click();
  expect(sent(server, 'PUT /recovery-copy')).toEqual([]);

  await page.evaluate(local => chrome.storage.local.set(local), signedIn());
  await page.reload();
  await page.locator('#nav-sync').click();
  await expect(page.locator('#newkey-recovery-text')).toHaveText('Turn on master password recovery for ana@acme.io');
  await expect(page.locator('#newkey-recovery-check')).toBeChecked();
  await page.locator('#btn-confirm-newkey').click();
  await page.locator('#lock-kit-later').click();
  await expect.poll(() => server.recovery?.copy, { timeout: UNLOCK_MS }).toBeTruthy();
  const key = await page.evaluate(() => VaultKeys.getKey());
  expect(await opens(page, server, STRONG)).toBe(key);
});

test('saved from the recovery-key screen with sync on: the box can no longer be unticked', async ({ context, extensionId }) => {
  const server = newServer();
  const { page } = await syncing(context, extensionId, server);
  await page.evaluate(() => chrome.storage.local.remove(['recoveryKeyAcknowledged', 'recoveryKeyChecked']));
  await page.reload();
  await page.locator('#kit-recovery-check').check();
  await page.locator('#kit-recovery-password').fill(STRONG);
  await page.locator('#kit-recovery-confirm').click();
  await expect(page.locator('#kit-recovery-msg')).toHaveText('Recovery copy saved.', { timeout: UNLOCK_MS });
  await expect(page.locator('#kit-recovery-check')).toBeDisabled();
  expect(server.recovery.copy).toBeTruthy();
});

test('a redraw of the Sync view keeps what is being typed to restore', async ({ context, extensionId }) => {
  const server = newServer();
  await activated(context, extensionId, server);
  const browser = await otherBrowser(server);
  try {
    const page = await fresh(browser, STRONG);
    await page.locator('#restore-copy-password').fill('half typed');
    // The server is slow to answer while it redraws.
    let release;
    server.before = (m, p) => (p === '/recovery-copy' ? new Promise(r => { release = r; }) : undefined);
    await page.evaluate(() => { renderSyncPanel(); });
    await expect.poll(() => !!release).toBe(true);
    await expect(page.locator('#restore-copy-password')).toBeVisible();
    await expect(page.locator('#restore-copy-password')).toHaveValue('half typed');
    server.before = null;
    release();
  } finally { await browser.close(); }
});

test('a new password follows; offline the previous one stays until it can be sent, popup closed', async ({ context, extensionId }) => {
  const server = newServer();
  const { page } = await activated(context, extensionId, server);
  await changePassword(page, STRONG, STRONGER);
  await expect.poll(() => opens(page, server, STRONGER), { timeout: UNLOCK_MS }).toBe(TEST_VAULT_KEY);

  await settings(page);
  server.fail = { 'PUT /recovery-copy': 500 };
  await changePassword(page, STRONGER, STRONG);
  await expect(page.locator('#rc-state')).toHaveText('The saved copy still uses your previous master password.', { timeout: UNLOCK_MS });
  expect(await opens(page, server, STRONGER)).toBe(TEST_VAULT_KEY);
  server.fail = {};
  // Locked, popup closed: it's ciphertext, the background sends it.
  await page.evaluate(() => VaultLock.lock());
  const worker = context.serviceWorkers()[0];
  await page.close();
  await worker.evaluate(() => RecoveryCopy.run());
  const again = await context.newPage();
  await again.goto(`chrome-extension://${extensionId}/popup.html`);
  expect(await opens(again, server, STRONG)).toBe(TEST_VAULT_KEY);
});

test('a weak new password is never sent: the previous one still stands', async ({ context, extensionId }) => {
  const server = newServer();
  const { page } = await activated(context, extensionId, server);
  const before = server.recovery.copy.copy_id;
  await changePassword(page, STRONG, TEST_PASSWORD);
  await expect(page.locator('#rc-notice')).toContainText('still uses the previous one', { timeout: UNLOCK_MS });
  await run(page);
  expect(server.recovery.copy.copy_id).toBe(before);
  expect(await opens(page, server, STRONG)).toBe(TEST_VAULT_KEY);
});

for (const how of ['applied, its answer lost', 'never arrived']) {
  test(`cancelling a publication that ${how} leaves no copy, then or later`, async ({ context, extensionId }) => {
    const server = newServer();
    const { page } = await syncing(context, extensionId, server);
    let body;
    if (how === 'never arrived') server.before = (m, p) => (m === 'PUT' && p === '/recovery-copy' ? 500 : undefined);
    else server.lose = (m, p) => m === 'PUT' && p === '/recovery-copy';
    page.on('request', r => { if (r.method() === 'PUT' && r.url().endsWith('/recovery-copy')) body = r.postDataJSON(); });
    await settings(page);
    await turnOn(page);
    await expect(page.locator('#rc-cancel')).toBeVisible({ timeout: UNLOCK_MS });
    server.before = null;
    server.lose = null;
    await page.locator('#rc-cancel').click();
    await expect.poll(() => server.recovery.ids.includes(body.copy_id) && !server.recovery.copy).toBe(true);
    // The delayed request arriving now is refused.
    const late = await page.evaluate(async b => (await CloudSync.api('/recovery-copy', { method: 'PUT', body: JSON.stringify(b) })).status, body);
    expect(late).toBe(409);
  });
}

test('turned off with the answer lost, then on again: the old removal leaves the new copy', async ({ context, extensionId }) => {
  const server = newServer();
  const { page } = await activated(context, extensionId, server);
  const first = server.recovery.copy.copy_id;
  server.lose = m => m === 'DELETE';
  await page.locator('#rc-off').click();
  await expect(page.locator('#rc-state')).toHaveText('Still on: it couldn’t be turned off yet.');
  expect(server.recovery.copy).toBeNull();
  server.lose = null;
  const answer = await page.evaluate(async p => RecoveryCopy.request(p, await RecoveryCopy.serverStatus()), STRONG);
  expect(answer.ok).toBe(true);
  await run(page);
  expect(server.recovery.copy.copy_id).not.toBe(first);
  await run(page);
  expect(server.recovery.copy).toBeTruthy();
});

test('damaged or mismatched data is never "verified", and nothing is deleted', async ({ context, extensionId }) => {
  const server = newServer();
  const { page } = await activated(context, extensionId, server);
  const other = await account(context, extensionId, [{ title: 'Elsewhere', password: 'x' }]);
  server.items.push({ ...other.server.items[0], revision: 99 });
  await settings(page);
  await expect(page.locator('#rc-state')).toContainText('it may not work', { timeout: 15_000 });
  expect(server.recovery.copy).toBeTruthy();
  expect(sent(server, 'DELETE /recovery-copy')).toEqual([]);

  // Not turned on over it either.
  await page.locator('#rc-off').click();
  await expect(page.locator('#rc-state')).toHaveText('Off.');
  const puts = sent(server, 'PUT /recovery-copy').length;
  await turnOn(page);
  await expect(page.locator('#rc-state')).toHaveText('Not saved: some of your synced data can’t be read with this browser’s key.', { timeout: UNLOCK_MS });
  expect(sent(server, 'PUT /recovery-copy')).toHaveLength(puts);

  // Items fine, the blob under another key.
  server.items.pop();
  server.blob = other.server.blob;
  await page.locator('#rc-retry').click();
  await expect(page.locator('#rc-state')).toContainText('can’t be read');
  expect(sent(server, 'PUT /recovery-copy')).toHaveLength(puts);
});

test('an unreachable server is "not checked"', async ({ context, extensionId }) => {
  const server = newServer();
  const { page } = await activated(context, extensionId, server);
  server.fail = { 'GET /vault/items': 403 };
  await settings(page);
  await expect(page.locator('#rc-state')).toContainText('hasn’t been checked', { timeout: 15_000 });
  server.fail = { 'GET /recovery-copy': 500 };
  await settings(page);
  await expect(page.locator('#rc-state')).toHaveText('Couldn’t check your account.');
  expect(server.recovery.copy).toBeTruthy();
});

// Another computer: its own profile.
async function otherBrowser(server) {
  const dir = mkdtempSync(path.join(tmpdir(), 'otpilot-other-'));
  const extension = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const headless = !!process.env.HEADLESS;
  const context = await chromium.launchPersistentContext(dir, {
    headless, ...(headless ? { channel: 'chromium' } : {}),
    args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
  });
  await closeWelcome(context);
  await fakeServer(context, server);
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
  const id = new URL(worker.url()).host;
  return { context, id, close: async () => { await context.close(); rmSync(dir, { recursive: true, force: true }); } };
}

// A signed-in browser that has none of the account's data yet, on Sync.
async function fresh(browser, password) {
  const page = await openPopup(browser.context, browser.id, signedIn());
  await waitForVault(page);
  await usePassword(page, password);
  await page.locator('#nav-sync').click();
  await expect(page.locator('#sv-restore')).toBeVisible();
  // Its own key, not the account's.
  await page.evaluate(async () => {
    const mine = VaultCrypto.b64e(VaultCrypto.generateKey());
    await chrome.storage.session.set({ vaultKeyUnlocked: mine });
  });
  return page;
}

test('another computer restores with the saved copy; the key never reaches the page', async ({ context, extensionId }) => {
  const server = newServer();
  await activated(context, extensionId, server);
  const browser = await otherBrowser(server);
  try {
    const page = await openPopup(browser.context, browser.id, signedIn());
    await waitForVault(page);
    // Its own new vault and password.
    await page.evaluate(async p => {
      await chrome.storage.local.remove(['vaultKeyWrapped', 'vaultKeyCheck']);
      await chrome.storage.session.clear();
      await VaultLock.setup(p);
    }, STRONGER);
    await page.reload();
    await page.locator('#nav-sync').click();
    await expect(page.locator('#restore-copy-text')).toContainText('Use the master password you had on');
    await page.locator('#restore-copy-password').fill('wrong one entirely');
    await page.locator('#btn-restore-copy').click();
    await expect(page.locator('#restore-copy-err')).toHaveText('Wrong master password for this copy.', { timeout: UNLOCK_MS });
    await page.locator('#restore-copy-password').fill(STRONG);
    await page.locator('#btn-restore-copy').click();
    // This browser's password differs: asked for it, without downloading again.
    await expect(page.locator('#restore-copy-local')).toBeVisible({ timeout: UNLOCK_MS });
    await page.locator('#restore-copy-local').fill(STRONGER);
    await page.locator('#btn-restore-copy').click();
    await expect(page.locator('#sync-status-text')).toHaveText('Restored', { timeout: UNLOCK_MS });
    expect(server.recovery.downloads).toBe(1);
    expect(await page.evaluate(k => VaultKeys.getKey().then(v => v === k), TEST_VAULT_KEY)).toBe(true);
    await expect(page.locator('#lock-kit')).toBeHidden();
    expect(await page.evaluate(k => document.documentElement.innerHTML.includes(k) ||
      [...document.querySelectorAll('input')].some(i => i.value.includes(k)), TEST_VAULT_KEY)).toBe(false);
    expect(await stored(page, 'recoveryKeyChecked')).toBeNull();
    expect(await stored(page, 'recoveryKeyRemindAt')).toBeGreaterThan(Date.now() + 2 * 864e5);
    // Offered now, over the new wrapper; the lost computer's copy is kept.
    await expect(page.locator('#sync-recovery')).toBeVisible();
    expect(server.recovery.copy).toBeTruthy();
  } finally { await browser.close(); }
});

test('a copy of another key is refused and kept', async ({ context, extensionId }) => {
  const server = newServer();
  const { page: first } = await activated(context, extensionId, server);
  // The account's data moved to another key since.
  const other = await account(first.context(), extensionId, [{ title: 'New', password: 'x' }]);
  Object.assign(server, { blob: other.server.blob, items: other.server.items });
  const browser = await otherBrowser(server);
  try {
    const page = await fresh(browser, STRONG);
    await page.evaluate(k => chrome.storage.session.set({ vaultKeyUnlocked: k }), TEST_VAULT_KEY);
    await page.locator('#restore-copy-password').fill(STRONG);
    await page.locator('#btn-restore-copy').click();
    await expect(page.locator('#restore-copy-err')).toContainText("doesn't open your synced data", { timeout: UNLOCK_MS });
    expect(await stored(page, 'syncEnabled')).toBeNull();
    expect(server.recovery.copy).toBeTruthy();
  } finally { await browser.close(); }
});

test('another computer never replaces the copy without being told to', async ({ context, extensionId }) => {
  const server = newServer();
  const { page: first } = await activated(context, extensionId, server);
  const mine = server.recovery.copy.copy_id;
  const browser = await otherBrowser(server);
  try {
    const { page } = await syncing(browser.context, browser.id, server, STRONGER);
    // Confirmed without having seen the account's copy.
    await page.evaluate(p => RecoveryCopy.request(p), STRONGER);
    await run(page);
    expect(server.recovery.copy.copy_id).toBe(mine);
    await settings(page);
    await expect(page.locator('#rc-state')).toContainText('this browser can’t check it');
    await turnOn(page, STRONGER);
    await expect(page.locator('#rc-state')).toHaveText(ON, { timeout: UNLOCK_MS });
    const theirs = server.recovery.copy.copy_id;
    expect(theirs).not.toBe(mine);
    // A password change on the first one doesn't take it back.
    await first.bringToFront();
    await changePassword(first, STRONG, STRONGER);
    await expect.poll(() => first.evaluate(() => chrome.storage.local.get('recoveryCopyNotice')), { timeout: UNLOCK_MS }).toEqual({ recoveryCopyNotice: 'replaced' });
    expect(server.recovery.copy.copy_id).toBe(theirs);
  } finally { await browser.close(); }
});

test('Free: the copy is shown and can be turned off', async ({ context, extensionId }) => {
  const server = newServer();
  const { page } = await activated(context, extensionId, server);
  server.plan = 'free';
  await page.locator('#nav-sync').click();
  await expect(page.locator('#free-recovery-text')).toContainText('Get a plan with sync to use it again.');
  await page.locator('#btn-free-recovery-off').click();
  await expect(page.locator('#free-recovery')).toBeHidden();
  expect(server.recovery.copy).toBeNull();
});

for (const box of ['unchecked', 'checked']) {
  test(`stop syncing with the box ${box}`, async ({ context, extensionId }) => {
    const server = newServer();
    const { page } = await activated(context, extensionId, server);
    await page.locator('#nav-sync').click();
    await page.locator('#btn-cloud-signout').click();
    await expect(page.locator('#stop-recovery-check')).not.toBeChecked();
    if (box === 'checked') {
      await page.locator('#stop-recovery-check').check();
      // It can't be deleted: nothing claims it was.
      server.fail = { 'DELETE /recovery-copy': 500 };
      await page.locator('#btn-confirm-stop-sync').click();
      await expect(page.locator('#stop-recovery-err')).toContainText('still on your account');
      expect(server.recovery.copy).toBeTruthy();
      server.fail = {};
    }
    await page.locator('#btn-confirm-stop-sync').click();
    await expect(page.locator('#sv-signin')).toBeVisible();
    expect(!!server.recovery.copy).toBe(box === 'unchecked');
  });
}

test('a waiting publication is for the account and sign-in that asked', async ({ context, extensionId }) => {
  const server = newServer();
  const { page } = await syncing(context, extensionId, server);
  server.before = (m, p) => (m === 'PUT' && p === '/recovery-copy' ? 500 : undefined);
  await page.evaluate(async p => RecoveryCopy.request(p, await RecoveryCopy.serverStatus()), STRONG);
  await run(page);
  server.before = null;
  server.calls = [];
  await page.evaluate(s => chrome.storage.local.set({ cloudSession: { ...s, signInId: 'again' } }), session());
  await run(page);
  expect(sent(server, 'PUT /recovery-copy')).toEqual([]);
  expect(await stored(page, 'recoveryCopyPending')).toBeNull();
});

test('after Start fresh the copy is kept and a new one offered', async ({ context, extensionId }) => {
  const server = newServer();
  const { page } = await activated(context, extensionId, server);
  const kept = server.recovery.copy.copy_id;
  // Stops syncing, keeping the copy, and comes back with "Start fresh".
  await page.evaluate(() => CloudSync.deleteSyncKey());
  await page.locator('#nav-sync').click();
  await expect(page.locator('#sv-restore')).toBeVisible();
  await page.locator('#btn-overwrite-server').click();
  await expect(page.locator('#newkey-startfresh')).toContainText('may no longer work');
  server.calls = [];
  await page.locator('#btn-confirm-newkey').click();
  await expect(page.locator('#sync-status-text')).toHaveText(/^Synced/, { timeout: 15_000 });
  expect(server.recovery.copy.copy_id).toBe(kept);
  expect(sent(server, 'DELETE /recovery-copy')).toEqual([]);
});

test('sync, password changes, turning off and stopping at once never deadlock', async ({ context, extensionId }) => {
  const server = newServer();
  const { page } = await activated(context, extensionId, server);
  const done = await page.evaluate(async ([a, b]) => {
    const copy = (await RecoveryCopy.serverStatus()).copy_id;
    const all = Promise.allSettled([
      doSync(), RecoveryCopy.run(), RecoveryCopy.verify(), VaultLock.changePassword(a, b),
      RecoveryCopy.run(), RecoveryCopy.turnOff(copy), RecoveryCopy.view({ recheck: true }), CloudSync.deleteSyncKey(),
    ]);
    return Promise.race([all.then(() => true), new Promise(r => setTimeout(() => r(false), 15_000))]);
  }, [STRONG, STRONGER]);
  expect(done).toBe(true);
});
