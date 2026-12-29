import { chromium } from '@playwright/test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { test, expect, readAccounts, waitForVault, closeWelcome, TEST_PASSWORD, TEST_VAULT_KEY, UNLOCK_MS, useRecoveryKey } from './fixtures.js';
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
  const ok = (password, email) => page.evaluate(async ([p, e]) => (await PasswordStrength.check(p, e)).ok, [password, email ?? '']);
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
    await useCopy(page);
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
  // Closed between two writes would lose the update: there is only one.
  await page.evaluate(() => {
    window.__writes = [];
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === 'local' && changes.vaultKeyWrapped) window.__writes.push(Object.keys(changes));
    });
  });
  await changePassword(page, STRONGER, STRONG);
  await expect(page.locator('#rc-state')).toHaveText('The saved copy still uses your previous master password.', { timeout: UNLOCK_MS });
  expect(await opens(page, server, STRONGER)).toBe(TEST_VAULT_KEY);
  const writes = await page.evaluate(() => window.__writes);
  expect(writes).toHaveLength(1);
  expect(writes[0]).toEqual(expect.arrayContaining(['vaultKeyWrapped', 'recoveryCopyPending']));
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
    await expect.poll(() => server.recovery.revision > body.base_revision && !server.recovery.copy).toBe(true);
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

// #sv-restore opens on the one-time code: the saved copy is one link away.
const useCopy = page => page.locator('#btn-restore-use-copy').click();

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
    await useCopy(page);
    await expect(page.locator('#restore-copy-text')).toContainText('Use the master password you had on');
    // From here to the end: the key on the page or in a field, even for a moment.
    await page.evaluate(key => {
      const look = () => {
        if (document.documentElement.innerHTML.includes(key) ||
            [...document.querySelectorAll('input, textarea')].some(i => i.value.includes(key))) window.__keySeen = true;
      };
      new MutationObserver(look).observe(document, { subtree: true, childList: true, characterData: true, attributes: true });
      const value = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
      Object.defineProperty(HTMLInputElement.prototype, 'value', {
        ...value, set(v) { if (String(v).includes(key)) window.__keySeen = true; value.set.call(this, v); },
      });
    }, TEST_VAULT_KEY);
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
    expect(await page.evaluate(() => !!window.__keySeen)).toBe(false);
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
    await useCopy(page);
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

for (const whose of ['another browser’s', 'this browser’s, still verified']) {
test(`after Start fresh the copy (${whose}) is kept, and a new one offered only if unverified`, async ({ context, extensionId }) => {
  const server = newServer();
  const { page } = await activated(context, extensionId, server);
  const kept = server.recovery.copy.copy_id;
  if (whose === 'another browser’s') await page.evaluate(() => chrome.storage.local.remove('recoveryCopyOwned'));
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
  if (whose === 'another browser’s') {
    await expect(page.locator('#sync-recovery-text')).toHaveText('Start fresh finished. The saved recovery copy may no longer work: save a new one.');
    await page.locator('#btn-sync-recovery').click();
    await turnOn(page);
    await expect(page.locator('#rc-state')).toHaveText(ON, { timeout: UNLOCK_MS });
    expect(server.recovery.copy.copy_id).not.toBe(kept);
  } else {
    // The card has asked the server and drawn (or not) by then.
    await page.evaluate(() => renderSyncRecovery());
    await expect(page.locator('#sync-recovery')).toBeHidden();
  }
});
}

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
  // And it ended where the user asked: off, sync off, the new password.
  await run(page);
  expect(server.recovery.copy).toBeNull();
  expect(await stored(page, 'recoveryCopyPending')).toBeNull();
  expect(await stored(page, 'recoveryCopyOff')).toBeNull();
  expect(await stored(page, 'syncEnabled')).toBeNull();
  expect(await page.evaluate(([a, b]) => Promise.all([VaultKeys.verifyPassword(a), VaultKeys.verifyPassword(b)]), [STRONG, STRONGER])).toEqual([false, true]);
});

// ── Review of the first version ──────────────────────────────────────────────

// Holds the next call of `object.method` on the page until `window.__release()`.
const hold = (page, object, method) => page.evaluate(([o, m]) => {
  const target = { VaultCrypto, CloudSync }[o];
  const real = target[m];
  target[m] = async (...args) => {
    target[m] = real;
    window.__waiting = true;
    await new Promise(r => { window.__release = r; });
    return real(...args);
  };
}, [object, method]);
const waiting = page => expect.poll(() => page.evaluate(() => !!window.__waiting)).toBe(true);

for (const by of ['Turn off', 'Cancel']) {
  test(`${by} in another window beats a confirmation still checking the password`, async ({ context, extensionId }) => {
    const server = newServer();
    const { page } = by === 'Turn off' ? await activated(context, extensionId, server) : await syncing(context, extensionId, server);
    const puts = sent(server, 'PUT /recovery-copy').length;
    await hold(page, 'VaultCrypto', 'unwrapVaultKey');
    await page.evaluate(async p => {
      window.__answer = RecoveryCopy.request(p, await RecoveryCopy.serverStatus());
    }, STRONG);
    await waiting(page);
    const other = await openPopup(context, extensionId);
    await other.evaluate(async off => {
      if (off) await RecoveryCopy.turnOff((await RecoveryCopy.serverStatus()).copy_id);
      else await RecoveryCopy.cancel();
    }, by === 'Turn off');
    const answer = await page.evaluate(() => { window.__release(); return window.__answer; });
    expect(answer).toEqual({ ok: false, reason: 'Cancelled.' });
    await run(page);
    expect(sent(server, 'PUT /recovery-copy')).toHaveLength(puts);
    expect(server.recovery?.copy ?? null).toBeNull();
  });
}

test('a confirmation never takes a revision newer than the one it saw', async ({ context, extensionId }) => {
  const server = newServer();
  const { page } = await syncing(context, extensionId, server);
  // Confirmed with nothing sent; meanwhile another device turned one on and off.
  server.before = (m, p) => (m === 'PUT' && p === '/recovery-copy' ? 403 : undefined);
  await page.evaluate(async p => RecoveryCopy.request(p, await RecoveryCopy.serverStatus()), STRONG);
  await run(page);
  server.recovery.revision += 2;
  server.before = null;
  server.calls = [];
  await run(page);
  expect(sent(server, 'PUT /recovery-copy')).toEqual([]);
  expect(await stored(page, 'recoveryCopyNotice')).toBe('replaced');
});

// A new computer with its own password, on Sync, the saved copy offered.
async function newComputer(server, password = STRONG) {
  const browser = await otherBrowser(server);
  const page = await openPopup(browser.context, browser.id, signedIn());
  await waitForVault(page);
  await page.evaluate(async p => {
    await chrome.storage.local.remove(['vaultKeyWrapped', 'vaultKeyCheck']);
    await chrome.storage.session.clear();
    await VaultLock.setup(p);
  }, password);
  await page.reload();
  await page.locator('#nav-sync').click();
  await useCopy(page);
  await expect(page.locator('#restore-copy')).toBeVisible();
  return { browser, page };
}
const vaultOf = page => page.evaluate(async () => ({
  locked: (await VaultLock.state()) !== 'unlocked',
  wrapped: (await chrome.storage.local.get('vaultKeyWrapped')).vaultKeyWrapped,
  sync: (await chrome.storage.local.get('syncEnabled')).syncEnabled ?? null,
}));

for (const [what, abandon] of [
  ['the vault locks', page => page.evaluate(() => VaultLock.lock())],
  ['the view is left', page => page.locator('#nav-home').click()],
  ['another sign-in starts', page => page.evaluate(s => chrome.storage.local.set({ cloudSession: { ...s, signInId: 'other' } }), session())],
]) {
  test(`a download answering after ${what} changes nothing`, async ({ context, extensionId }) => {
    const server = newServer();
    await activated(context, extensionId, server);
    const { browser, page } = await newComputer(server);
    try {
      let release;
      server.before = (m, p) => (p === '/recovery-copy/download' ? new Promise(r => { release = r; }) : undefined);
      await page.locator('#restore-copy-password').fill(STRONG);
      await page.locator('#btn-restore-copy').click();
      await expect.poll(() => !!release).toBe(true);
      const before = await vaultOf(page);
      await abandon(page);
      const locked = what === 'the vault locks';
      release();
      // The handler is over once its button is back.
      await expect.poll(() => page.evaluate(() => document.getElementById('btn-restore-copy').disabled)).toBe(false);
      expect(await vaultOf(page)).toEqual({ ...before, locked });
    } finally { await browser.close(); }
  });
}

test('an account that changes while the key waits for the lock is never adopted', async ({ context, extensionId }) => {
  const server = newServer();
  await activated(context, extensionId, server);
  const { browser, page } = await newComputer(server);
  try {
    const before = await vaultOf(page);
    // Held from the moment the adoption starts re-wrapping.
    await page.evaluate(() => {
      const real = VaultKeys.adoptKey;
      const save = CloudSync.saveSyncKey;
      CloudSync.saveSyncKey = async (...args) => {
        let held;
        const taken = new Promise(r => { held = r; });
        navigator.locks.request('otpilot-vault', () => new Promise(r => { window.__release = r; held(); }));
        await taken;
        window.__waiting = true;
        return save(...args);
      };
    });
    await page.locator('#restore-copy-password').fill(STRONG);
    await page.locator('#btn-restore-copy').click();
    await waiting(page);
    await page.evaluate(s => chrome.storage.local.set({ cloudSession: { ...s, user: { id: 'u2', email: 'bo@acme.io' } } }), session());
    await page.evaluate(() => window.__release());
    await expect.poll(() => page.evaluate(() => document.getElementById('btn-restore-copy').disabled)).toBe(false);
    expect(await vaultOf(page)).toEqual(before);
    expect(await stored(page, 'restoreUnfinished')).toBeNull();
  } finally { await browser.close(); }
});

test('an account that changes during the download gets nothing of it', async ({ context, extensionId }) => {
  const server = newServer();
  await activated(context, extensionId, server);
  const { browser, page } = await newComputer(server);
  try {
    // An item of its own, which the restore would upload.
    await page.evaluate(async () => VaultStore.save([{ ...Vault.newItem('note'), title: 'Mine' }], await VaultKeys.getKey()));
    let listings = 0, release;
    server.before = (m, p) => (p === '/vault/items' && ++listings === 2 ? new Promise(r => { release = r; }) : undefined);
    await page.locator('#restore-copy-password').fill(STRONG);
    await page.locator('#btn-restore-copy').click();
    await expect.poll(() => !!release, { timeout: UNLOCK_MS }).toBe(true);
    server.calls = [];
    await page.evaluate(s => chrome.storage.local.set({ cloudSession: { ...s, user: { id: 'u2', email: 'bo@acme.io' } } }), session());
    release();
    await expect.poll(() => page.evaluate(() => _syncInProgress), { timeout: 15_000 }).toBe(false);
    expect(server.calls.filter(c => /^(PUT|POST|DELETE) \/(accounts|vault)/.test(c))).toEqual([]);
  } finally { await browser.close(); }
});

// An account with two notes, the second the latest; then `damage`.
async function damaged(context, extensionId, damage) {
  const acct = await account(context, extensionId, [{ type: 'note', title: 'Old' }, { type: 'note', title: 'Latest' }]);
  const wrong = await account(context, extensionId, [{ type: 'note', title: 'Other key' }]);
  damage(acct.server, wrong.server);
  await fakeServer(context, acct.server);
  const page = await openPopup(context, extensionId, signedIn());
  await waitForVault(page);
  await expect.poll(() => page.evaluate(() => _syncInProgress)).toBe(false);
  await page.locator('#nav-sync').click();
  await useRecoveryKey(page);
  await page.locator('#sync-restore-input').fill(acct.key);
  await page.locator('#sync-restore-password').fill(TEST_PASSWORD);
  await page.locator('#btn-restore-key').click();
  return { acct, page };
}
const titles = page => page.evaluate(async () => (await VaultStore.readAll(await VaultKeys.getKey())).items.map(i => i.title).sort());

const broken = record => ({ ...record, data: { ...record.data, ct: record.data.ct.slice(4) } });
for (const [what, damage, left, said] of [
  ['the latest item damaged', s => { s.items[1].record = broken(s.items[1].record); }, ['Old'],
    ['1 item can be read with this key and 1 can’t.', '1 item on the server couldn’t be read']],
  ['the latest item under another key', (s, o) => { s.items[1] = { ...o.items[0], revision: 2 }; }, ['Old'],
    ['1 item can be read with this key and 1 can’t.', '1 item on the server couldn’t be read']],
  ['a damaged blob and good items', s => { s.blob = { ...s.blob, encrypted_blob: '{"v":1,"iv":"AAAAAAAAAAAAAAAA","data":"AAAA"}' }; }, ['Latest', 'Old'],
    ['2 items can be read with this key and 0 can’t.', 'The backup kept for OTPilot 1.x devices couldn’t be read']],
]) {
  test(`restore with ${what}: asked first, and what can't be read is left as it was`, async ({ context, extensionId }) => {
    const { acct, page } = await damaged(context, extensionId, damage);
    const before = JSON.stringify([acct.server.blob, acct.server.items]);
    const ask = page.locator('.ag-confirm');
    await expect(ask).toContainText(said[0]);
    // Cancel: nothing changes.
    await ask.getByRole('button', { name: 'Cancel' }).click();
    expect(await stored(page, 'syncEnabled')).toBeNull();
    await page.locator('#btn-restore-key').click();
    await page.getByRole('button', { name: 'Restore what can be read' }).click();
    await expect(page.locator('#sync-status-text')).toContainText(said[1], { timeout: UNLOCK_MS });
    await page.locator('#lock-kit-later').click();
    expect(await titles(page)).toEqual(left);
    // Later syncs, with changes of this device's, leave them alone too.
    await page.evaluate(async () => VaultStore.save([{ ...Vault.newItem('note'), title: 'After' }], await VaultKeys.getKey()));
    for (let i = 0; i < 2; i++) {
      await expect.poll(() => page.evaluate(() => _syncInProgress)).toBe(false);
      await page.evaluate(() => doSync());
    }
    await expect.poll(() => page.evaluate(() => _syncInProgress)).toBe(false);
    await expect(page.locator('#sync-status-text')).toHaveText(/^Synced/);
    const [blob, items] = JSON.parse(before);
    expect(acct.server.items.filter(i => items.some(o => o.id === i.id))).toEqual(items);
    if (what === 'a damaged blob and good items') expect(acct.server.blob).toEqual(blob);
  });
}

test('a key that opens nothing is refused outright', async ({ context, extensionId }) => {
  const { page } = await damaged(context, extensionId, (s, o) => { s.items = o.items; s.blob = o.blob; });
  await expect(page.locator('#sync-restore-err')).toHaveText('Invalid key or decryption failed.');
  await expect(page.locator('.ag-confirm')).toHaveCount(0);
  expect(await stored(page, 'syncEnabled')).toBeNull();
});

test('an unreadable write between the check and the download is said', async ({ context, extensionId }) => {
  const acct = await account(context, extensionId, [{ type: 'note', title: 'Old' }]);
  const wrong = await account(context, extensionId, [{ type: 'note', title: 'Other key' }]);
  await fakeServer(context, acct.server);
  let listings = 0;
  acct.server.before = (m, p) => {
    if (p === '/vault/items' && ++listings === 2) acct.server.items.push({ ...wrong.server.items[0], revision: 9 });
  };
  const page = await openPopup(context, extensionId, signedIn());
  await waitForVault(page);
  await page.locator('#nav-sync').click();
  await useRecoveryKey(page);
  await page.locator('#sync-restore-input').fill(acct.key);
  await page.locator('#sync-restore-password').fill(TEST_PASSWORD);
  await page.locator('#btn-restore-key').click();
  await expect(page.locator('#sync-status-text')).toContainText('1 item on the server couldn’t be read', { timeout: UNLOCK_MS });
});

test('who doesn’t use it loads no zxcvbn and asks the server nothing', async ({ context, extensionId }) => {
  const server = newServer();
  const { page } = await syncing(context, extensionId, server);
  server.calls = [];
  await page.reload();
  await page.locator('#nav-sync').click();
  await expect(page.locator('#sv-active')).toBeVisible();
  await page.locator('#btn-cloud-signout').click();
  await page.locator('#btn-cancel-stop-sync').click();
  await page.locator('#nav-config').click();
  expect(server.calls.filter(c => c.includes('/recovery-copy'))).toEqual([]);
  expect(await page.evaluate(() => typeof zxcvbn)).toBe('undefined');
  // And sees nothing of it: hidden really is off the screen.
  await page.locator('#nav-sync').click();
  await page.locator('#btn-cloud-signout').click();
  await expect(page.locator('#btn-confirm-stop-sync')).toBeVisible();
  await expect(page.locator('#stop-recovery')).toBeHidden();
  await page.locator('#btn-cancel-stop-sync').click();
  // Opening its section asks once.
  await settings(page);
  expect(sent(server, 'GET /recovery-copy')).toHaveLength(1);
  expect(await page.evaluate(() => typeof zxcvbn)).toBe('undefined');
});

// ── Review of the second version ─────────────────────────────────────────────

const stopSync = async page => {
  await page.locator('#nav-sync').click();
  await page.locator('#btn-cloud-signout').click();
  await expect(page.locator('#stop-recovery')).toBeVisible();
};
// Signs in again and runs whatever was left waiting.
async function backAgain(page) {
  await expect(page.locator('#sv-signin')).toBeVisible();
  await page.evaluate(local => chrome.storage.local.set(local), signedIn());
  await run(page);
}

for (const how of ['refused', 'applied, its answer lost', 'applied, and nothing could be asked']) {
  test(`stop syncing with a deletion ${how}: it says what is true and nothing deletes later`, async ({ context, extensionId }) => {
    const server = newServer();
    const { page } = await activated(context, extensionId, server);
    await stopSync(page);
    await page.locator('#stop-recovery-check').check();
    if (how === 'refused') server.fail = { 'DELETE /recovery-copy': 500 };
    else server.lose = m => m === 'DELETE';
    if (how === 'applied, and nothing could be asked') server.lose = (m, p) => m === 'DELETE' || (m === 'GET' && p === '/recovery-copy');
    await page.locator('#btn-confirm-stop-sync').click();
    if (how === 'applied, its answer lost') {
      // Asked, and it's gone: done.
      await backAgain(page);
      expect(server.recovery.copy).toBeNull();
      expect(await stored(page, 'recoveryCopyOff')).toBeNull();
      return;
    }
    await expect(page.locator('#stop-recovery-err')).toContainText(how === 'refused' ? 'still on your account' : 'couldn’t confirm');
    server.fail = {};
    server.lose = null;
    await page.locator('#stop-recovery-check').uncheck();
    await page.locator('#btn-confirm-stop-sync').click();
    if (how !== 'refused') {
      await expect(page.locator('#stop-recovery-err')).toContainText('had already been deleted');
      await page.locator('#btn-confirm-stop-sync').click();
    }
    const deletes = sent(server, 'DELETE /recovery-copy').length;
    await backAgain(page);
    expect(await stored(page, 'recoveryCopyOff')).toBeNull();
    expect(sent(server, 'DELETE /recovery-copy')).toHaveLength(deletes);
    expect(!!server.recovery.copy).toBe(how === 'refused');
  });
}

test('each account has its own pending removal', async ({ context, extensionId }) => {
  const server = newServer();
  const { page } = await activated(context, extensionId, server);
  const first = server.recovery.copy.copy_id;
  server.fail = { 'DELETE /recovery-copy': 500 };
  await page.evaluate(id => RecoveryCopy.turnOff(id).catch(() => {}), first);
  const bo = { ...session(), user: { id: 'u2', email: 'bo@acme.io' }, signInId: 's2' };
  server.tokens = { at: 'u2' };
  await page.evaluate(s => chrome.storage.local.set({ cloudSession: s }), bo);
  await page.evaluate(() => RecoveryCopy.turnOff('2b6b0c3e-0000-4000-8000-000000000002').catch(() => {}));
  expect(Object.keys(await stored(page, 'recoveryCopyOff')).sort()).toEqual(['u1', 'u2']);
  // Ana is back: hers is still there to finish.
  server.fail = {};
  server.tokens = { at: 'u1' };
  await page.evaluate(s => chrome.storage.local.set({ cloudSession: s }), session());
  await run(page);
  expect(server.recovery.copy).toBeNull();
  expect(Object.keys(await stored(page, 'recoveryCopyOff'))).toEqual(['u2']);
});

test('after a restore of another key, a new password publishes nothing until it is turned on again', async ({ context, extensionId }) => {
  const server = newServer();
  const { page } = await activated(context, extensionId, server);
  const puts = sent(server, 'PUT /recovery-copy').length;
  await page.evaluate(async p => CloudSync.saveSyncKey(VaultCrypto.b64e(VaultCrypto.generateKey()), p), STRONG);
  await settings(page);
  await changePassword(page, STRONG, STRONGER);
  await expect(page.locator('#status-msg')).toHaveText('Master password updated. The recovery copy is of your previous key: see below.', { timeout: UNLOCK_MS });
  await run(page);
  expect(sent(server, 'PUT /recovery-copy')).toHaveLength(puts);
  await expect(page.locator('#rc-notice')).toContainText('previous recovery key');
  expect(await opens(page, server, STRONG)).toBe(TEST_VAULT_KEY);
});

test('a copy sent after a password change is checked again, not taken as checked', async ({ context, extensionId }) => {
  const server = newServer();
  const { page } = await activated(context, extensionId, server);
  server.fail = { 'GET /vault/items': 500 };
  await changePassword(page, STRONG, STRONGER);
  await expect.poll(() => opens(page, server, STRONGER), { timeout: UNLOCK_MS }).toBe(TEST_VAULT_KEY);
  await expect.poll(async () => (await stored(page, 'recoveryCopyOwned')).check).toBe('unchecked');
});

for (const answers of ['late', 'never']) {
  test(`Enable sync clicked while the server answers ${answers}: what was asked at install isn't lost`, async ({ context, extensionId }) => {
    const server = newServer();
    await fakeServer(context, server);
    const page = await openPopup(context, extensionId, { recoveryKeyChecked: true });
    await waitForVault(page);
    await usePassword(page, STRONG);
    await page.evaluate(p => RecoveryCopy.request(p), STRONG);
    // Every question the view asks is held.
    const held = [];
    let open = false;
    server.before = (m, p) => (!open && m === 'GET' && p === '/recovery-copy' ? new Promise(r => { held.push(r); }) : undefined);
    const release = () => { open = true; held.splice(0).forEach(r => r()); };
    await page.evaluate(local => chrome.storage.local.set(local), signedIn());
    await page.locator('#nav-sync').click();
    await expect(page.locator('#sv-newkey')).toBeVisible();
    await expect.poll(() => held.length).toBeGreaterThan(0);
    await expect(page.locator('#newkey-recovery')).toBeHidden();
    await page.locator('#btn-confirm-newkey').click();
    if (answers === 'late') release();
    // Bound to the account either way; published once the server answers.
    await expect.poll(async () => (await stored(page, 'recoveryCopyPending'))?.user ?? server.recovery?.copy?.copy_id, { timeout: UNLOCK_MS }).toBeTruthy();
    if (answers === 'never') release();
    await expect.poll(async () => { await run(page); return !!server.recovery?.copy; }, { timeout: UNLOCK_MS }).toBe(true);
  });
}

// A restore over a browser that holds `local` of the account's items.
async function partial(context, extensionId, { items, damage, local = [], deleted = [], blob = true }) {
  const acct = await account(context, extensionId, items, { blob });
  const server = acct.server;
  const good = structuredClone(server.items);
  await damage(server.items);
  await fakeServer(context, server);
  const page = await openPopup(context, extensionId, signedIn());
  await waitForVault(page);
  await expect.poll(() => page.evaluate(() => _syncInProgress)).toBe(false);
  // Held here already, under this browser's own key.
  await page.evaluate(async ([k, records]) => {
    const mine = await VaultKeys.getKey();
    for (const r of records) await VaultStore.save([await VaultCrypto.decryptItem(r, k)], mine);
  }, [acct.key, local.map(i => good[i].record)]);
  // Held once and deleted here.
  await page.evaluate(async ([k, records]) => {
    const mine = await VaultKeys.getKey();
    for (const r of records) {
      const item = await VaultCrypto.decryptItem(r, k);
      await VaultStore.save([item], mine);
      await VaultStore.remove([item.id]);
    }
  }, [acct.key, deleted.map(i => good[i].record)]);
  await page.locator('#nav-sync').click();
  await useRecoveryKey(page);
  await page.locator('#sync-restore-input').fill(acct.key);
  await page.locator('#sync-restore-password').fill(TEST_PASSWORD);
  await page.locator('#btn-restore-key').click();
  return { acct, page };
}
const synced = async page => {
  for (let i = 0; i < 2; i++) {
    await expect.poll(() => page.evaluate(() => _syncInProgress)).toBe(false);
    await page.evaluate(() => doSync());
  }
  await expect.poll(() => page.evaluate(() => _syncInProgress)).toBe(false);
};

test('a record confirmed as unreadable is left alone even when this browser holds that item', async ({ context, extensionId }) => {
  const { acct, page } = await partial(context, extensionId, {
    items: [{ type: 'note', title: 'Held' }, { type: 'note', title: 'Latest' }],
    damage: items => { items[0].record = broken(items[0].record); },
    local: [0],
  });
  const damaged = structuredClone(acct.server.items[0]);
  await expect(page.locator('.ag-confirm')).toContainText('1 of them is also on this browser: what’s here won’t be uploaded over it.');
  await page.getByRole('button', { name: 'Restore what can be read' }).click();
  await expect(page.locator('#sync-status-text')).toContainText('1 item on the server couldn’t be read', { timeout: UNLOCK_MS });
  await page.locator('#lock-kit-later').click();
  await synced(page);
  expect(acct.server.items[0]).toEqual(damaged);
  expect(await titles(page)).toEqual(['Held', 'Latest']);
});

test('a damaged 2FA login keeps its code: recovered from the blob before it is written again', async ({ context, extensionId }) => {
  const SECRET = 'JBSWY3DPEHPK3PXP';
  const { acct, page } = await partial(context, extensionId, {
    items: [{ title: 'GitHub', username: 'ana', secret: SECRET }, { type: 'note', title: 'Latest' }],
    damage: items => { items[0].record = broken(items[0].record); },
    blob: { writer: 'v2', accounts: [{ name: 'GitHub', email: 'ana', secret: SECRET, urls: '' }] },
  });
  const damaged = structuredClone(acct.server.items[0]);
  await page.getByRole('button', { name: 'Restore what can be read' }).click();
  await expect(page.locator('#sync-status-text')).toContainText('1 item on the server couldn’t be read', { timeout: UNLOCK_MS });
  await page.locator('#lock-kit-later').click();
  await synced(page);
  expect((await readAccounts(page)).map(a => [a.name, a.secret])).toEqual([['GitHub', SECRET]]);
  const inBlob = await page.evaluate(k => CloudSync.pull(k).then(x => x.accounts.map(a => a.secret)), acct.key);
  expect(inBlob).toEqual([SECRET]);
  expect(acct.server.items[0]).toEqual(damaged);
});

// ── Review of the third version ──────────────────────────────────────────────

// The box was ticked, the deletion failed: it waits.
async function deletionWaiting(context, extensionId) {
  const server = newServer();
  const { page } = await activated(context, extensionId, server);
  await stopSync(page);
  await page.locator('#stop-recovery-check').check();
  server.fail = { 'DELETE /recovery-copy': 500 };
  await page.locator('#btn-confirm-stop-sync').click();
  await expect(page.locator('#stop-recovery-err')).toContainText('still on your account');
  server.fail = {};
  await page.locator('#stop-recovery-check').uncheck();
  return { server, page };
}

test('a deletion the background finished before the confirmation is never called kept', async ({ context, extensionId }) => {
  const { server, page } = await deletionWaiting(context, extensionId);
  await context.serviceWorkers()[0].evaluate(() => RecoveryCopy.run());
  expect(server.recovery.copy).toBeNull();
  await page.locator('#btn-confirm-stop-sync').click();
  await expect(page.locator('#stop-recovery-err')).toContainText('had already been deleted');
  expect(await stored(page, 'recoveryCopyOwned')).toBeNull();
});

test('a session expiring before the confirmation still withdraws the deletion', async ({ context, extensionId }) => {
  const { server, page } = await deletionWaiting(context, extensionId);
  await page.evaluate(() => chrome.storage.local.remove('cloudSession'));
  await page.locator('#btn-confirm-stop-sync').click();
  await expect(page.locator('#stop-recovery-err')).toContainText('Couldn’t check');
  expect(await stored(page, 'recoveryCopyOff')).toBeNull();
  await page.locator('#btn-confirm-stop-sync').click();
  await backAgain(page);
  expect(server.recovery.copy).toBeTruthy();
});

test('Cancel says a deletion is still pending', async ({ context, extensionId }) => {
  const { page } = await deletionWaiting(context, extensionId);
  await page.locator('#btn-cancel-stop-sync').click();
  await expect(page.locator('#status-msg')).toContainText('still pending');
  // Sync is off by now: the view says so.
  await expect(page.locator('#sv-restore')).toBeVisible();
});

test('held items are counted on Sync, never a bare "Synced", until uploaded on request', async ({ context, extensionId }) => {
  const { acct, page } = await partial(context, extensionId, {
    items: [{ type: 'note', title: 'Held' }, { type: 'note', title: 'Latest' }],
    damage: items => { items[0].record = broken(items[0].record); },
    local: [0],
  });
  const damaged = structuredClone(acct.server.items[0]);
  await page.getByRole('button', { name: 'Restore what can be read' }).click();
  await expect(page.locator('#sync-status-text')).toContainText('couldn’t be read', { timeout: UNLOCK_MS });
  await page.locator('#lock-kit-later').click();
  await synced(page);
  await expect(page.locator('#sync-held-text')).toContainText('1 item on this browser isn’t uploaded');
  await expect(page.locator('#sync-status-text')).toHaveText(/^Synced · .* · 1 item from this browser not uploaded$/);
  // Still said after reopening.
  await page.reload();
  await page.locator('#nav-sync').click();
  await expect(page.locator('#sync-held')).toBeVisible();
  await expect(page.locator('#sync-status-text')).toContainText('not uploaded');
  expect(acct.server.items[0]).toEqual(damaged);
  await expect.poll(() => page.evaluate(() => _syncInProgress)).toBe(false);
  await page.locator('#btn-sync-held').click();
  await page.getByRole('button', { name: 'Replace it' }).click();
  await expect(page.locator('#sync-held')).toBeHidden({ timeout: 15_000 });
  await expect(page.locator('#sync-status-text')).toHaveText(/^Synced · [^·]*$/);
  expect(acct.server.items[0].revision).toBeGreaterThan(damaged.revision);
  const title = await page.evaluate(async ([r, k]) => (await VaultCrypto.decryptItem(r, k)).title, [acct.server.items[0].record, acct.key]);
  expect(title).toBe('Held');
});

test('from a 2.0 blob only what could not be read comes back', async ({ context, extensionId }) => {
  const [LOST, GONE, OLD, NEW] = ['JBSWY3DPEHPK3PXP', 'KRSXG5CTMVRXEZLU', 'MFRGGZDFMZTWQ2LK', 'NBSWY3DPO5XXE3DE'];
  const acct = await account(context, extensionId, [
    { title: 'Damaged', secret: LOST }, { title: 'Rotated', secret: NEW },
  ], { blob: true });
  const [damagedId, rotatedId] = acct.server.items.map(i => i.id);
  // The blob as a 2.0 device left it, before a code was deleted and another rotated.
  const made = await account(context, extensionId, [{ title: 'x' }], { blob: true });
  const seal = await context.newPage();
  await seal.goto(`chrome-extension://${extensionId}/popup.html`);
  const entry = (_id, name, secret) => ({ _id, name, email: '', secret, urls: '' });
  acct.server.blob.encrypted_blob = await seal.evaluate(async ([k, accounts]) => {
    const raw = await crypto.subtle.importKey('raw', VaultCrypto.b64d(k), 'AES-GCM', false, ['encrypt']);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, raw, new TextEncoder().encode(JSON.stringify({ accounts, tombstones: {}, writer: 'v2' })));
    return JSON.stringify({ v: 1, iv: VaultCrypto.b64e(iv), data: VaultCrypto.b64e(new Uint8Array(data)) });
  }, [acct.key, [entry(damagedId, 'Damaged', LOST), entry(made.server.items[0].id, 'Deleted', GONE), entry(rotatedId, 'Rotated', OLD)]]);
  await seal.close();
  acct.server.items[0].record = broken(acct.server.items[0].record);
  await fakeServer(context, acct.server);
  const page = await openPopup(context, extensionId, signedIn());
  await waitForVault(page);
  await expect.poll(() => page.evaluate(() => _syncInProgress)).toBe(false);
  await page.locator('#nav-sync').click();
  await useRecoveryKey(page);
  await page.locator('#sync-restore-input').fill(acct.key);
  await page.locator('#sync-restore-password').fill(TEST_PASSWORD);
  await page.locator('#btn-restore-key').click();
  await page.getByRole('button', { name: 'Restore what can be read' }).click();
  await expect(page.locator('#sync-status-text')).toContainText('couldn’t be read', { timeout: UNLOCK_MS });
  expect((await readAccounts(page)).map(a => [a.name, a.secret]).sort()).toEqual([['Damaged', LOST], ['Rotated', NEW]]);
});

for (const answer of ['Cancel', 'Replace it']) {
  test(`Enable sync clicked before the line said it replaces a copy: asked, then ${answer}`, async ({ context, extensionId }) => {
    const server = newServer();
    server.recovery = { revision: 3, copy: { copy_id: 'b7a1f0c2-0000-4000-8000-000000000001', wrapped: {}, device_name: 'Chrome · Linux' }, downloads: 0 };
    await fakeServer(context, server);
    const page = await openPopup(context, extensionId, { recoveryKeyChecked: true });
    await waitForVault(page);
    await usePassword(page, STRONG);
    await page.evaluate(p => RecoveryCopy.request(p), STRONG);
    const held = [];
    let open = false;
    server.before = (m, p) => (!open && m === 'GET' && p === '/recovery-copy' ? new Promise(r => { held.push(r); }) : undefined);
    await page.evaluate(local => chrome.storage.local.set(local), signedIn());
    await page.locator('#nav-sync').click();
    await expect.poll(() => held.length).toBeGreaterThan(0);
    await page.locator('#btn-confirm-newkey').click();
    open = true;
    held.splice(0).forEach(r => r());
    await expect(page.locator('.ag-confirm')).toContainText('the copy saved from Chrome · Linux');
    expect(server.recovery.copy.copy_id).toContain('b7a1f0c2');
    await page.getByRole('button', { name: answer }).click();
    await expect(page.locator('#sync-status-text')).toHaveText(/^Synced/, { timeout: 15_000 });
    await run(page);
    expect(server.recovery.copy.copy_id.startsWith('b7a1f0c2')).toBe(answer === 'Cancel');
    expect(await stored(page, 'recoveryCopyPending')).toBeNull();
  });
}

test('a weak password refusal is cleared by a strong one, which says to turn it on again', async ({ context, extensionId }) => {
  const server = newServer();
  const { page } = await syncing(context, extensionId, server);
  server.before = (m, p) => (m === 'PUT' && p === '/recovery-copy' ? 403 : undefined);
  await page.evaluate(async p => RecoveryCopy.request(p, await RecoveryCopy.serverStatus()), STRONG);
  await settings(page);
  await changePassword(page, STRONG, TEST_PASSWORD);
  await expect(page.locator('#rc-notice')).toContainText('isn’t strong enough', { timeout: UNLOCK_MS });
  server.before = null;
  // Opening Settings again doesn't take it for answered.
  await settings(page);
  await changePassword(page, TEST_PASSWORD, STRONGER);
  await expect(page.locator('#status-msg')).toHaveText('Master password updated. Turn recovery on again to use it.', { timeout: UNLOCK_MS });
  await expect(page.locator('#rc-notice')).toContainText('turn it on again');
  expect(server.recovery?.copy ?? null).toBeNull();
});

for (const from of ['the typed key', 'the saved copy']) {
  test(`Start fresh clicked while ${from} is still on its way: the late answer adopts nothing`, async ({ context, extensionId }) => {
    const server = newServer();
    await activated(context, extensionId, server);
    const { browser, page } = await newComputer(server);
    try {
      let release;
      if (from === 'the saved copy') {
        server.before = (m, p) => (p === '/recovery-copy/download' ? new Promise(r => { release = r; }) : undefined);
        await page.locator('#restore-copy-password').fill(STRONG);
        await page.locator('#btn-restore-copy').click();
        await expect.poll(() => !!release).toBe(true);
      } else {
        await hold(page, 'CloudSync', 'checkKey');
        await useRecoveryKey(page);
        await page.locator('#sync-restore-input').fill(TEST_VAULT_KEY);
        await page.locator('#sync-restore-password').fill(STRONG);
        await page.locator('#btn-restore-key').click();
        await waiting(page);
        release = () => page.evaluate(() => window.__release());
      }
      const state = () => page.evaluate(async () => ({ ...(await chrome.storage.local.get(['vaultKeyWrapped', 'syncEnabled'])), key: await VaultKeys.getKey() }));
      const before = await state();
      server.calls = [];
      await page.locator('#btn-overwrite-server').click();
      await expect(page.locator('#sv-newkey')).toBeVisible();
      await release();
      // The typed path shows nothing when dropped: wait for the check itself.
      if (from === 'the saved copy') await expect.poll(() => page.evaluate(() => document.getElementById('btn-restore-copy').disabled)).toBe(false);
      else await expect.poll(() => server.calls.filter(c => c === 'GET /vault/items').length).toBeGreaterThan(0);
      await page.waitForTimeout(1000);
      expect(await state()).toEqual(before);
      expect(server.calls.filter(c => /^(PUT|POST|DELETE) \/(accounts|vault)/.test(c))).toEqual([]);
      await expect(page.locator('#sv-newkey')).toBeVisible();
    } finally { await browser.close(); }
  });
}

test('stop syncing with the box checked while another window is sending a new copy: none is left', async ({ context, extensionId }) => {
    const server = newServer();
    const { page } = await activated(context, extensionId, server);
    // A second window over the same profile, as it is.
    const other = await context.newPage();
    await other.goto(`chrome-extension://${extensionId}/popup.html`);
    let release;
    server.before = (m, p) => (m === 'PUT' && p === '/recovery-copy' && !release ? new Promise(r => { release = r; }) : undefined);
    await other.evaluate(([a, b]) => {
      VaultLock.changePassword(a, b).then(() => RecoveryCopy.run()).catch(() => {});
    }, [STRONG, STRONGER]);
    await expect.poll(() => !!release, { timeout: UNLOCK_MS }).toBe(true);
    await page.bringToFront();
    await stopSync(page);
    await page.locator('#stop-recovery-check').check();
    await page.locator('#btn-confirm-stop-sync').click();
    await expect.poll(async () => await stored(page, 'syncEnabled')).toBeNull();
    release();
    await expect(page.locator('#sv-signin')).toBeVisible({ timeout: 15_000 });
    await expect.poll(() => server.recovery.copy).toBeNull();
    expect(await stored(page, 'recoveryCopyOff')).toBeNull();
});

// ── Review of the last version ───────────────────────────────────────────────

test('uploading the held items never deletes: a held deletion stays held', async ({ context, extensionId }) => {
  const other = await context.newPage();
  await other.goto(`chrome-extension://${extensionId}/popup.html`);
  const { acct, page } = await partial(context, extensionId, {
    items: [{ type: 'note', title: 'Held' }, { type: 'note', title: 'Gone' }, { type: 'note', title: 'Latest' }],
    // Valid copies, under a key another device may still hold.
    damage: async items => {
      for (const i of [0, 1]) {
        items[i].record = await other.evaluate(async id => VaultCrypto.encryptItem({ ...Vault.newItem('note'), id, title: 'theirs' }, VaultCrypto.b64e(VaultCrypto.generateKey())), items[i].id);
      }
      await other.close();
    },
    local: [0],
    deleted: [1],
  });
  const theirs = structuredClone(acct.server.items.slice(0, 2));
  await page.getByRole('button', { name: 'Restore what can be read' }).click();
  await expect(page.locator('#sync-status-text')).toContainText('couldn’t be read', { timeout: UNLOCK_MS });
  await page.locator('#lock-kit-later').click();
  await synced(page);
  await expect(page.locator('#sync-held-text')).toContainText('1 item on this browser isn’t uploaded');
  await expect(page.locator('#sync-held-text')).toContainText('another device may still be able to read');
  await expect(page.locator('#sync-held-text')).toContainText('1 deletion made here isn’t applied');
  await expect(page.locator('#sync-status-text')).toContainText('1 item from this browser not uploaded · 1 deletion not applied');
  // Asked, and cancelled: nothing moves.
  await page.locator('#btn-sync-held').click();
  await expect(page.locator('.ag-confirm')).toContainText('the server’s copy of 1 item');
  await page.locator('.ag-confirm').getByRole('button', { name: 'Cancel' }).click();
  await synced(page);
  expect(acct.server.items.slice(0, 2)).toEqual(theirs);
  await page.locator('#btn-sync-held').click();
  await page.getByRole('button', { name: 'Replace it' }).click();
  await expect(page.locator('#btn-sync-held')).toBeHidden({ timeout: 15_000 });
  await synced(page);
  expect(acct.server.items[0].revision).toBeGreaterThan(theirs[0].revision);
  expect(acct.server.items[1]).toEqual(theirs[1]);
  await expect(page.locator('#sync-held-text')).toContainText('1 deletion made here');
  await expect(page.locator('#sync-status-text')).toContainText('1 deletion not applied');
});

test('leaving the view during the download that follows the adoption lets the restore finish', async ({ context, extensionId }) => {
  const server = newServer();
  await activated(context, extensionId, server);
  const { browser, page } = await newComputer(server);
  try {
    let listings = 0, release;
    server.before = (m, p) => (p === '/vault/items' && ++listings === 2 ? new Promise(r => { release = r; }) : undefined);
    await page.locator('#restore-copy-password').fill(STRONG);
    await page.locator('#btn-restore-copy').click();
    await expect.poll(() => !!release, { timeout: UNLOCK_MS }).toBe(true);
    // The key is adopted by now.
    expect(await stored(page, 'restoreUnfinished')).toBeTruthy();
    await page.locator('#nav-home').click();
    release();
    await expect.poll(() => stored(page, 'restoreUnfinished'), { timeout: 15_000 }).toBeNull();
    expect(await titles(page)).toEqual(['Alpha']);
    expect(await stored(page, 'syncEnabled')).toBe(true);
  } finally { await browser.close(); }
});

test('stop syncing with the box unchecked while another window is sending a new copy: it stays', async ({ context, extensionId }) => {
  const server = newServer();
  const { page } = await activated(context, extensionId, server);
  const first = server.recovery.copy.copy_id;
  const other = await context.newPage();
  await other.goto(`chrome-extension://${extensionId}/popup.html`);
  let release;
  server.before = (m, p) => (m === 'PUT' && p === '/recovery-copy' && !release ? new Promise(r => { release = r; }) : undefined);
  await other.evaluate(([a, b]) => {
    VaultLock.changePassword(a, b).then(() => RecoveryCopy.run()).catch(() => {});
  }, [STRONG, STRONGER]);
  await expect.poll(() => !!release, { timeout: UNLOCK_MS }).toBe(true);
  await page.bringToFront();
  await stopSync(page);
  await page.locator('#btn-confirm-stop-sync').click();
  await expect.poll(() => stored(page, 'syncEnabled')).toBeNull();
  release();
  await backAgain(page);
  await other.close();
  await context.serviceWorkers()[0].evaluate(() => RecoveryCopy.run());
  expect(server.recovery.copy?.copy_id).toBeTruthy();
  expect(server.recovery.copy.copy_id).not.toBe(first);
  expect(sent(server, 'DELETE /recovery-copy')).toEqual([]);
  expect(await opens(page, server, STRONGER)).toBe(TEST_VAULT_KEY);
});

test('a refresh rejected before the confirmation withdraws only this account’s removal', async ({ context, extensionId }) => {
  const { server, page } = await deletionWaiting(context, extensionId);
  const theirs = { opId: 'theirs', copyIds: ['c0c0c0c0-0000-4000-8000-000000000002'] };
  await page.evaluate(async op => {
    const { recoveryCopyOff } = await chrome.storage.local.get('recoveryCopyOff');
    await chrome.storage.local.set({ recoveryCopyOff: { ...recoveryCopyOff, u2: op } });
  }, theirs);
  // The real refresh in the worker, its request rejected.
  await context.serviceWorkers()[0].evaluate(async () => {
    const real = globalThis.fetch;
    globalThis.fetch = async (url, opts) => (String(url).includes('/auth/v1/token') ? new Response(null, { status: 400 }) : real(url, opts));
    const { cloudSession } = await chrome.storage.local.get('cloudSession');
    const expired = { ...cloudSession, expires_at: Date.now() - 10_000 };
    SupabaseAuth.cacheSession(expired);
    await chrome.storage.local.set({ cloudSession: expired });
  });
  expect(await page.evaluate(() => SupabaseAuth.getAccessToken())).toBeNull();
  expect(await stored(page, 'cloudSession')).toBeNull();
  await page.locator('#btn-confirm-stop-sync').click();
  await expect(page.locator('#stop-recovery-err')).toContainText('Couldn’t check');
  expect(await stored(page, 'recoveryCopyOff')).toEqual({ u2: theirs });
  await page.locator('#btn-confirm-stop-sync').click();
  await backAgain(page);
  expect(server.recovery.copy).toBeTruthy();
  expect(await stored(page, 'recoveryCopyOff')).toEqual({ u2: theirs });
});
