import { test, expect, seedUnlocked, confirmRecoveryKit, TEST_PASSWORD, TEST_VAULT_KEY } from './fixtures.js';
import { fakeServer, openPopup, session } from './fakeAccount.js';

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
    await expect(page.locator('#home-banner')).toBeHidden();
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
  await expect(page.locator('#home-banner')).toBeHidden();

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
  await expect(page.locator('#lock-kit')).toBeHidden();
  await page.locator('#mp-prompt .mp-password').fill(TEST_PASSWORD);
  await page.locator('#mp-prompt .mp-ok').click();
  await confirmRecoveryKit(page);
  await expect(page.locator('#lock-overlay')).toHaveClass(/hidden/);
  await expect(page.locator('#home-banner')).toBeHidden();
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
    await VaultLock.markRecoveryKeyChecked();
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

test('"Start fresh" goes through the check too', async ({ context, extensionId }) => {
  await fakeServer(context, { blob: null, items: [], fail: { '/accounts': 500 } });
  const page = await openPopup(context, extensionId, signedIn);
  await expect(page.locator('#sv-restore')).toBeVisible();
  await page.click('#btn-overwrite-server');
  await page.click('#btn-confirm-newkey');
  await expect(page.locator('#lock-kit-input')).toBeVisible();
  expect(await syncEnabled(page)).toBeUndefined();
  await page.click('#lock-kit-later');
  await expect(page.locator('#sv-active')).toBeVisible();
  await expect.poll(() => syncEnabled(page)).toBe(true);
});
