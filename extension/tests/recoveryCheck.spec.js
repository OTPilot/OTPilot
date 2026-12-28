import { test, expect, seedUnlocked, confirmRecoveryKit, waitForVault, writeAccounts, TEST_PASSWORD, TEST_SECRET, TEST_VAULT_KEY, UNLOCK_MS } from './fixtures.js';
import { account, fakeServer, openPopup, serverItems, session } from './fakeAccount.js';

// Checking the saved copy of the recovery key (#lock-kit), "Remind me later"
// and Home's reminder.

const DAY = 864e5;
const LAST6 = TEST_VAULT_KEY.replace(/=+$/, '').slice(-6);
// A user of the earlier "I saved it" checkbox: nothing says it was checked.
const unchecked = { recoveryKeyChecked: false };

const keyState = page => page.evaluate(() =>
  chrome.storage.local.get(['recoveryKeyAcknowledged', 'recoveryKeyChecked', 'recoveryKeyRemindAt']));

async function popup(context, extensionId, local = unchecked) {
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/popup.html`);
  await page.evaluate(() => Promise.all([chrome.storage.local.clear(), chrome.storage.session.clear()]));
  await seedUnlocked(page, local);
  await page.reload();
  return page;
}

// The screen as after first setup: not confirmed, not put off.
async function firstRun(context, extensionId) {
  const page = await popup(context, extensionId, { ...unchecked, recoveryKeyAcknowledged: false });
  await expect(page.locator('#lock-kit-key')).toHaveText(TEST_VAULT_KEY);
  return page;
}

// The banner starts hidden: ask what it would show before looking at it.
async function expectNoBanner(page) {
  await expect.poll(() => page.evaluate(() => _vaultLoaded)).toBe(true);
  expect(await page.evaluate(() => homeBanner())).toBeNull();
  await expect(page.locator('#home-banner')).toBeHidden();
}

async function typeCopy(page, value) {
  await page.locator('#lock-kit-input').fill(value);
  await page.locator('#lock-kit-done').click();
}

for (const [what, value] of [
  ['the whole key', TEST_VAULT_KEY],
  ['the key without padding, with spaces around', `  ${TEST_VAULT_KEY.slice(0, -1)} `],
  ['its last 6 characters', LAST6],
]) {
  test(`${what} checks the saved copy`, async ({ context, extensionId }) => {
    const page = await firstRun(context, extensionId);
    await page.locator('#lock-kit-next').click();
    // The key is off the page while checking.
    await expect(page.locator('#lock-kit-key')).toBeEmpty();
    await expect(page.locator('#lock-kit')).not.toContainText(TEST_VAULT_KEY);
    await typeCopy(page, value);
    await expect(page.locator('#lock-overlay')).toHaveClass(/hidden/);
    expect(await keyState(page)).toEqual({ recoveryKeyAcknowledged: true, recoveryKeyChecked: true });
    await expectNoBanner(page);
  });
}

test('a wrong copy is refused, and Back shows the key again', async ({ context, extensionId }) => {
  const page = await firstRun(context, extensionId);
  await page.locator('#lock-kit-next').click();
  const otherCase = LAST6.toLowerCase() === LAST6 ? LAST6.toUpperCase() : LAST6.toLowerCase();
  for (const wrong of ['', 'nope', otherCase, LAST6.slice(1), TEST_VAULT_KEY.slice(-6)]) {
    await typeCopy(page, wrong);
    await expect(page.locator('#lock-kit-err')).toContainText("doesn't match");
  }
  expect((await keyState(page)).recoveryKeyChecked).toBe(false);
  await page.locator('#lock-kit-back').click();
  await expect(page.locator('#lock-kit-key')).toHaveText(TEST_VAULT_KEY);
});

test('"Remind me later" lets the user on, and Home asks again after 3 days', async ({ context, extensionId }) => {
  const page = await firstRun(context, extensionId);
  await page.locator('#lock-kit-later').click();
  await expect(page.locator('#lock-overlay')).toHaveClass(/hidden/);
  const state = await keyState(page);
  expect(state.recoveryKeyChecked).toBe(false);
  expect(state.recoveryKeyRemindAt).toBeGreaterThan(Date.now() + 2.9 * DAY);
  expect(state.recoveryKeyRemindAt).toBeLessThan(Date.now() + 3.1 * DAY);
  await page.reload();
  await expect(page.locator('#lock-overlay')).toHaveClass(/hidden/);
  await expectNoBanner(page);

  await page.evaluate(() => chrome.storage.local.set({ recoveryKeyRemindAt: Date.now() - 1 }));
  await expect(page.locator('#home-banner')).toContainText('Check your recovery key');
});

test('a user of the old checkbox is reminded once without being blocked; "Not now" waits 14 days', async ({ context, extensionId }) => {
  const page = await popup(context, extensionId);
  await expect(page.locator('#lock-overlay')).toHaveClass(/hidden/);
  const banner = page.locator('#home-banner');
  await expect(banner).toContainText('Check your recovery key');
  await banner.getByRole('button', { name: 'Not now' }).click();
  await expect(banner).toBeHidden();
  expect((await keyState(page)).recoveryKeyRemindAt).toBeGreaterThan(Date.now() + 13.9 * DAY);
});

test("Home's reminder asks for the master password, then opens the screen", async ({ context, extensionId }) => {
  const page = await popup(context, extensionId);
  await page.locator('#home-banner .hb-go').click();
  await expect(page.locator('#mp-prompt .mp-password')).toBeVisible();
  await expect(page.locator('#lock-kit')).toBeHidden();
  await page.locator('#mp-prompt .mp-password').fill(TEST_PASSWORD);
  await page.locator('#mp-prompt .mp-ok').click();
  await confirmRecoveryKit(page);
  await expect(page.locator('#lock-overlay')).toHaveClass(/hidden/);
  await expectNoBanner(page);
});

test('an ending trial comes before the reminder', async ({ context, extensionId }) => {
  const page = await popup(context, extensionId, {
    ...unchecked, cloudSession: session(), userPlan: 'personal', syncEnabled: true,
    userTrial: { active: true, endsAt: new Date(Date.now() + 2 * DAY).toISOString(), available: false },
  });
  await page.locator('#nav-home').click();
  expect(await page.evaluate(async () => (await homeBanner()).kind)).toBe('ending');
  await page.evaluate(() => chrome.storage.local.set({ trialBanner: { endingUntil: Date.now() + 864e5 } }));
  expect(await page.evaluate(async () => (await homeBanner()).kind)).toBe('key');
});

test('Settings runs the same check', async ({ context, extensionId }) => {
  const page = await popup(context, extensionId);
  await page.click('#nav-config');
  await page.click('#row-settings-password');
  await page.fill('#reveal-key-password', TEST_PASSWORD);
  await page.click('#reveal-key-btn');
  await page.click('#reveal-key-check');
  await confirmRecoveryKit(page);
  await expect(page.locator('#lock-overlay')).toHaveClass(/hidden/);
  expect((await keyState(page)).recoveryKeyChecked).toBe(true);
});

test('a lock in the middle of the check clears it, and the screen comes back', async ({ context, extensionId }) => {
  const page = await firstRun(context, extensionId);
  await page.locator('#lock-kit-next').click();
  await page.locator('#lock-kit-input').fill(LAST6);
  await page.evaluate(() => VaultLock.lock());
  await expect(page.locator('#lock-login')).toBeVisible();
  await expect(page.locator('#lock-kit-input')).toHaveValue('');
  await expect(page.locator('#lock-kit-key')).toBeEmpty();
  expect((await keyState(page)).recoveryKeyChecked).toBe(false);
  await page.fill('#lock-password', TEST_PASSWORD);
  await page.click('#lock-login-btn');
  await expect(page.locator('#lock-kit-key')).toHaveText(TEST_VAULT_KEY);
});

test('another key is unchecked, even before anything records the change', async ({ context, extensionId }) => {
  const page = await popup(context, extensionId, {});
  await page.evaluate(async pw => VaultKeys.adoptKey(VaultCrypto.b64e(VaultCrypto.generateKey()), pw), TEST_PASSWORD);
  expect((await keyState(page)).recoveryKeyChecked).toBeUndefined();

  await page.evaluate(async () => {
    await VaultLock.markRecoveryKeyChecked(await VaultKeys.getKey());
    await VaultLock.recoveryKeyReplaced();
  });
  expect(await keyState(page)).toEqual({});
});

const signedIn = { ...unchecked, cloudSession: session(), userPlan: 'personal' };
const syncEnabled = page => page.evaluate(async () => (await chrome.storage.local.get('syncEnabled')).syncEnabled);

async function newKeyView(context, extensionId) {
  await fakeServer(context, { blob: null, items: [] });
  const page = await openPopup(context, extensionId, signedIn);
  await expect(page.locator('#sv-newkey')).toBeVisible();
  expect(await syncEnabled(page)).toBeUndefined();
  return page;
}

test('enabling sync asks to check the key first', async ({ context, extensionId }) => {
  const page = await newKeyView(context, extensionId);
  await page.click('#btn-confirm-newkey');
  await expect(page.locator('#lock-kit-input')).toBeVisible();
  expect(await syncEnabled(page)).toBeUndefined();
  await typeCopy(page, LAST6);
  await expect(page.locator('#sv-active')).toBeVisible();
  await expect.poll(() => syncEnabled(page)).toBe(true);
});

test('enabling sync can put the check off; "Show recovery key" still works', async ({ context, extensionId }) => {
  const page = await newKeyView(context, extensionId);
  await page.click('#btn-confirm-newkey');
  await page.click('#lock-kit-later');
  await expect(page.locator('#sv-active')).toBeVisible();
  await expect.poll(() => syncEnabled(page)).toBe(true);
  expect((await keyState(page)).recoveryKeyChecked).toBe(false);

  await page.click('#btn-show-recovery');
  await expect(page.locator('#btn-confirm-newkey')).toHaveText('Back to sync');
  await page.click('#btn-check-synckey');
  await confirmRecoveryKit(page);
  await expect(page.locator('#sv-newkey')).toBeVisible();
  await page.click('#btn-confirm-newkey');
  await expect(page.locator('#sv-active')).toBeVisible();
  await expect(page.locator('#lock-overlay')).toHaveClass(/hidden/);
});

// An account whose data is under a lost key, and a vault with one login here.
async function startFresh(context, extensionId) {
  const acct = await account(context, extensionId, [{ title: 'Old', password: 'pw-old' }]);
  await fakeServer(context, acct.server);
  const page = await openPopup(context, extensionId, signedIn);
  await waitForVault(page);
  await writeAccounts(page, [{ name: 'Mine', email: '', secret: TEST_SECRET, urls: '' }]);
  await page.reload();
  await waitForVault(page);
  await expect(page.locator('#sv-restore')).toBeVisible();
  await page.click('#btn-overwrite-server');
  return { page, server: acct.server };
}

async function expectReplaced(page, server) {
  await expect.poll(async () => (await serverItems(page, { key: TEST_VAULT_KEY, server: { items: server.items.filter(i => i.revision > 1 && !i.deleted) } })).map(i => i.title)).toEqual(['Mine']);
  expect(server.items.filter(i => !i.deleted)).toHaveLength(1);
  expect(server.items.filter(i => i.deleted)).toHaveLength(1);
  // The new blob opens with this vault's key and holds this vault only.
  expect(await page.evaluate(async k => (await CloudSync.pull(k)).accounts.map(a => a.name), TEST_VAULT_KEY)).toEqual(['Mine']);
  await expect(page.locator('#sync-status-text')).toHaveText('Synced');
}

test('"Start fresh" goes through the check, then replaces what the server has', async ({ context, extensionId }) => {
  const { page, server } = await startFresh(context, extensionId);
  await page.click('#btn-confirm-newkey');
  await expect(page.locator('#lock-kit-input')).toBeVisible();
  expect(await syncEnabled(page)).toBeUndefined();
  expect(server.items.filter(i => !i.deleted)).toHaveLength(1);
  await page.click('#lock-kit-later');
  await expectReplaced(page, server);
});

test('navigating while "Start fresh" is under way does not turn it into a merge', async ({ context, extensionId }) => {
  const { page, server } = await startFresh(context, extensionId);
  await page.evaluate(() => {
    const real = CloudSync.syncUser;
    window.__held = [];
    CloudSync.syncUser = async () => { await new Promise(r => window.__held.push(r)); return real(); };
  });
  await page.click('#btn-confirm-newkey');
  await page.click('#lock-kit-later');
  await expect.poll(() => page.evaluate(() => window.__held.length)).toBe(1);
  await page.click('#nav-home');
  await page.click('#nav-sync');
  await expect.poll(() => page.evaluate(() => window.__held.length)).toBe(2);
  await page.evaluate(() => window.__held.forEach(release => release()));
  await expectReplaced(page, server);
});

test('a restore that ends while another screen waits for the unlock releases it', async ({ context, extensionId }) => {
  const page = await popup(context, extensionId, {});
  const recovery = await page.evaluate(() => VaultCrypto.b64e(VaultCrypto.generateKey()));
  await page.evaluate(([k, pw]) => {
    CloudSync.checkKey = async () => ({ blob: true, items: 0, unreadable: 0, newest: null });
    CloudSync.pull = async () => ({ accounts: [], tombstones: {} });
    CloudSync.push = () => new Promise(r => { window.__release = () => r({}); });
    CloudSync.getServerMeta = async () => null;
    VaultSync.sync = async () => ({ remapped: {} });
    document.getElementById('sync-restore-input').value = k;
    document.getElementById('sync-restore-password').value = pw;
    document.getElementById('btn-restore-key').click();
  }, [recovery, TEST_PASSWORD]);
  await expect.poll(() => page.evaluate(() => typeof window.__release)).toBe('function');
  await page.evaluate(() => VaultLock.lock());
  await expect(page.locator('#lock-login')).toBeVisible();
  await page.fill('#lock-password', TEST_PASSWORD);
  await page.click('#lock-login-btn');
  await expect(page.locator('#lock-kit-key')).toHaveText(recovery);
  const first = await page.evaluate(() => _kitToken);
  await page.evaluate(() => window.__release());
  await expect.poll(() => page.evaluate(() => _kitToken)).toBeGreaterThan(first);
  await confirmRecoveryKit(page);
  await expect(page.locator('#lock-overlay')).toHaveClass(/hidden/);
  await page.evaluate(() => VaultLock.lock());
  await expect(page.locator('#lock-login')).toBeVisible();
});

for (const what of ['a re-key', 'a wipe']) {
  test(`${what} ahead of the check in the lock queue leaves nothing checked`, async ({ context, extensionId }) => {
    const page = await popup(context, extensionId);
    const marked = await page.evaluate(async ([wipe, pw]) => {
      const key = await VaultKeys.getKey();
      const changing = wipe ? VaultKeys.wipe() : VaultKeys.adoptKey(VaultCrypto.b64e(VaultCrypto.generateKey()), pw);
      const marking = VaultLock.markRecoveryKeyChecked(key); // queued behind it
      await changing;
      return marking;
    }, [what === 'a wipe', TEST_PASSWORD]);
    expect(marked).toBe(false);
    expect((await keyState(page)).recoveryKeyChecked).toBeFalsy();
  });
}

// The key anywhere in the document: markup, text or a field's value.
const keyOnPage = page => page.evaluate(key => document.documentElement.outerHTML.includes(key)
  || [...document.querySelectorAll('input, textarea, select')].some(el => el.value.includes(key)), TEST_VAULT_KEY);

const leaveKeyEverywhere = page => page.evaluate(key => {
  setSyncKeyDisplay(key);
  document.getElementById('btn-reveal-synckey').click();
  document.getElementById('reveal-key-value').textContent = key;
  document.getElementById('sync-restore-input').value = key;
  document.getElementById('lock-recover-key').value = key;
}, TEST_VAULT_KEY);

test('the check step takes the key off the whole page; Back, Show and Copy still work', async ({ context, extensionId }) => {
  const page = await popup(context, extensionId);
  await leaveKeyEverywhere(page);
  await page.evaluate(() => { openRecoveryKit({ step: 'check' }); });
  await expect(page.locator('#lock-kit-input')).toBeVisible();
  expect(await keyOnPage(page)).toBe(false);
  await page.click('#lock-kit-back');
  await expect(page.locator('#lock-kit-key')).toHaveText(TEST_VAULT_KEY);
  await page.click('#lock-kit-later');
  expect(await page.evaluate(() => _currentSyncKey)).toBe(TEST_VAULT_KEY);
  await page.evaluate(() => document.getElementById('btn-reveal-synckey').click());
  await expect(page.locator('#sync-key-display')).toHaveText(TEST_VAULT_KEY);
});

test('a lock takes the key off the whole page', async ({ context, extensionId }) => {
  const page = await popup(context, extensionId);
  await leaveKeyEverywhere(page);
  await page.evaluate(() => VaultLock.lock());
  await expect(page.locator('#lock-login')).toBeVisible();
  expect(await keyOnPage(page)).toBe(false);
});

test('a reveal still pending when the check starts writes nothing', async ({ context, extensionId }) => {
  const page = await popup(context, extensionId);
  await page.click('#nav-config');
  await page.click('#row-settings-password');
  await page.evaluate(() => {
    const real = VaultLock.revealRecoveryKey;
    VaultLock.revealRecoveryKey = async pw => { await new Promise(r => { window.__release = r; }); return real(pw); };
  });
  await page.fill('#reveal-key-password', TEST_PASSWORD);
  await page.click('#reveal-key-btn');
  await page.evaluate(() => { openRecoveryKit({ step: 'check' }); });
  await expect(page.locator('#lock-kit-input')).toBeVisible();
  await page.evaluate(() => window.__release());
  await expect(page.locator('#reveal-key-password')).toHaveValue('');
  expect(await keyOnPage(page)).toBe(false);
});

test('a restore and "Forgot your master password?" leave no key behind in their fields', async ({ context, extensionId }) => {
  const page = await popup(context, extensionId, {});
  // Something on the device to check the pasted key against, once the first
  // migration is done (it clears the vault before writing it).
  await waitForVault(page);
  await page.evaluate(k => VaultStore.save([{ id: 'a', type: 'note', title: 'A', fields: [] }], k), TEST_VAULT_KEY);
  await page.evaluate(() => VaultLock.lock());
  await page.click('#lock-forgot');
  await page.fill('#lock-recover-key', TEST_VAULT_KEY);
  await page.fill('#lock-recover-new', TEST_PASSWORD);
  await page.fill('#lock-recover-confirm', TEST_PASSWORD);
  await page.click('#lock-recover-btn');
  await expect(page.locator('#lock-overlay')).toHaveClass(/hidden/, { timeout: UNLOCK_MS });
  expect(await keyOnPage(page)).toBe(false);

  await page.evaluate(([k, pw]) => {
    CloudSync.checkKey = async () => ({ blob: true, items: 0, unreadable: 0, newest: null });
    CloudSync.pull = async () => ({ accounts: [], tombstones: {} });
    CloudSync.push = async () => ({});
    CloudSync.getServerMeta = async () => null;
    VaultSync.sync = async () => ({ remapped: {} });
    document.getElementById('sync-restore-input').value = k;
    document.getElementById('sync-restore-password').value = pw;
    document.getElementById('btn-restore-key').click();
  }, [TEST_VAULT_KEY, TEST_PASSWORD]);
  await expect(page.locator('#sync-status-text')).toHaveText('Restored');
  expect(await keyOnPage(page)).toBe(false);
});

for (const step of ['save', 'check']) {
  test(`a second lock before the screen is finished (${step} step) clears it again`, async ({ context, extensionId }) => {
    const page = await popup(context, extensionId, { ...unchecked, recoveryKeyAcknowledged: false });
    const unlock = async () => {
      await page.fill('#lock-password', TEST_PASSWORD);
      await page.click('#lock-login-btn');
      await expect(page.locator('#lock-kit-key')).toHaveText(TEST_VAULT_KEY, { timeout: UNLOCK_MS });
    };
    await expect(page.locator('#lock-kit-key')).toHaveText(TEST_VAULT_KEY);
    await page.evaluate(() => VaultLock.lock());
    await expect(page.locator('#lock-login')).toBeVisible();
    await unlock();
    if (step === 'check') {
      await page.click('#lock-kit-next');
      await page.fill('#lock-kit-input', TEST_VAULT_KEY);
    }
    // Another window, or inactivity.
    await page.evaluate(() => VaultLock.lock());
    await expect(page.locator('#lock-login')).toBeVisible();
    await expect(page.locator('#lock-kit')).toBeHidden();
    await expect(page.locator('#lock-kit-key')).toBeEmpty();
    await expect(page.locator('#lock-kit-input')).toHaveValue('');
    expect(await page.evaluate(() => _kitKey)).toBe('');
    expect(await keyOnPage(page)).toBe(false);

    // Back to the screen, once: finishing it ends at Home.
    await page.evaluate(() => {
      window.__shown = 0;
      const real = showLockOverlay;
      showLockOverlay = mode => { if (mode === 'kit') window.__shown++; real(mode); };
    });
    await unlock();
    await confirmRecoveryKit(page);
    await expect(page.locator('#lock-overlay')).toHaveClass(/hidden/);
    await expect(page.locator('#home-view')).toBeVisible();
    expect(await page.evaluate(() => window.__shown)).toBe(1);
    await page.evaluate(() => VaultLock.lock());
    await expect(page.locator('#lock-login')).toBeVisible();
  });
}

// "Start fresh" left before (or while) confirming it touches nothing.
const serverWrites = server => (server.calls || []).filter(c => !c.startsWith('GET ') && !c.endsWith(' /auth/sync-user') && /\/(accounts|vault)/.test(c));

async function expectUntouched(page, server, before) {
  await expect(page.locator('#sv-restore')).toBeVisible();
  expect(await syncEnabled(page)).toBeUndefined();
  expect(serverWrites(server)).toEqual([]);
  expect(JSON.stringify([server.blob, server.items])).toBe(before);
}

for (const [how, abandon] of [
  ['navigating away', async page => {
    await page.click('#nav-home');
    await page.click('#nav-sync');
    return page;
  }],
  ['closing and reopening the popup', async (page, context) => {
    const url = page.url();
    await page.close();
    const again = await context.newPage();
    await again.goto(url);
    return again;
  }],
  ['locking during the check', async page => {
    await page.click('#btn-confirm-newkey');
    await expect(page.locator('#lock-kit-input')).toBeVisible();
    await page.evaluate(() => VaultLock.lock());
    await expect(page.locator('#lock-login')).toBeVisible();
    await page.fill('#lock-password', TEST_PASSWORD);
    await page.click('#lock-login-btn');
    await expect(page.locator('#lock-overlay')).toHaveClass(/hidden/, { timeout: UNLOCK_MS });
    // The unlock goes on to Home: wait for it, or it lands on top of Sync.
    await expect(page.locator('#home-view')).toBeVisible();
    await page.click('#nav-sync');
    return page;
  }],
]) {
  test(`"Start fresh" abandoned by ${how} leaves sync off and the server as it was`, async ({ context, extensionId }) => {
    const { page, server } = await startFresh(context, extensionId);
    await expect(page.locator('#sv-newkey')).toBeVisible();
    const before = JSON.stringify([server.blob, server.items]);
    const after = await abandon(page, context);
    await expectUntouched(after, server, before);
    // Nothing recorded to be resumed later, nor kept in memory.
    expect(await after.evaluate(async () => (await chrome.storage.local.get('pendingStartFresh')).pendingStartFresh)).toBeUndefined();
    expect(await after.evaluate(() => _startFresh)).toBe(false);
  });
}

test('one lock is handled once, and a second one while waiting adds no second reload', async ({ context, extensionId }) => {
  const page = await popup(context, extensionId, {});
  await expect(page.locator('#home-view')).toBeVisible();
  // The popup's own first load is done: it isn't counted below.
  await expect.poll(() => page.evaluate(() => _vaultLoaded)).toBe(true);
  await page.evaluate(() => {
    window.__logins = 0;
    window.__loads = 0;
    const overlay = showLockOverlay;
    showLockOverlay = mode => { if (mode === 'login') window.__logins++; overlay(mode); };
    const load = loadState;
    loadState = () => { window.__loads++; return load(); };
  });
  // The button and the storage event it causes.
  await page.click('#btn-logout');
  await expect(page.locator('#lock-login')).toBeVisible();
  await page.fill('#lock-password', 'typed');
  await page.waitForTimeout(300);
  expect(await page.evaluate(() => window.__logins)).toBe(1);
  await expect(page.locator('#lock-password')).toHaveValue('typed');
  // Unlocked elsewhere without releasing this popup, then locked again.
  await page.evaluate(k => chrome.storage.session.set({ vaultKeyUnlocked: k }), TEST_VAULT_KEY);
  await page.evaluate(() => VaultLock.lock());
  await expect.poll(() => page.evaluate(() => window.__logins)).toBe(2);
  expect(await page.evaluate(() => _unlockWaiters.length)).toBe(1);
  await page.fill('#lock-password', TEST_PASSWORD);
  await page.click('#lock-login-btn');
  // (#home-view is "visible" under the lock screen too: wait for the reload.)
  await expect.poll(() => page.evaluate(() => window.__loads), { timeout: UNLOCK_MS }).toBe(1);
  await page.waitForTimeout(300);
  expect(await page.evaluate(() => window.__loads)).toBe(1);
});

test('the lock button locks even if the storage event never arrives', async ({ context, extensionId }) => {
  const page = await popup(context, extensionId, {});
  await expect(page.locator('#home-view')).toBeVisible();
  // As if unheard: the vault isn't really locked, so no event is sent.
  await page.evaluate(() => { VaultLock.lock = async () => {}; });
  await page.click('#btn-logout');
  await expect(page.locator('#lock-login')).toBeVisible();
});
