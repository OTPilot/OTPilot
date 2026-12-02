import { test, expect, seedUnlocked, waitForVault, writeAccounts, TEST_SECRET } from './fixtures.js';

// Settings → Auto-fill & sign-in: signing in when a sign-in page loads
// (background autoSignIn → forms.js continueLaunch), filling 2FA codes and
// submitting after a fill, each a setting; a login still opts out.

const SITE = 'localhost:8765/test';

async function popupWith(context, extensionId, accounts, prefs = {}) {
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/popup.html`);
  await page.evaluate(() => Promise.all([chrome.storage.local.clear(), chrome.storage.session.clear()]));
  await seedUnlocked(page, { accounts: [] });
  await page.reload();
  await waitForVault(page);
  await writeAccounts(page, accounts);
  if (Object.keys(prefs).length) await page.evaluate(p => chrome.storage.local.set(p), prefs);
  return page;
}

const nav = { name: 'Nav site', email: 'me@example.com', secret: '', urls: `${SITE}/login-nav.html`, password: 'pw-123' };

test('on: a sign-in page with one saved login is filled and signed in on load, once per tab and site', async ({ context, extensionId }) => {
  await popupWith(context, extensionId, [nav], { autoSignInOnLoad: true });
  const site = await context.newPage();
  await site.goto(`http://${SITE}/login-nav.html`);
  await expect(site).toHaveURL(/welcome\.html\?email=me%40example\.com&password=pw-123/);
  // Back on the sign-in page (signed out, or a rejected password): it waits
  // for the user, offering the login instead.
  await site.goto(`http://${SITE}/login-nav.html`);
  await expect(site.locator('#otpilot-login-fill .otpilot-login-choice')).toContainText('Nav site');
  await expect(site.locator('input[name="password"]')).toHaveValue('');
  await expect(site).toHaveURL(/login-nav\.html/);
});

test('on: a two-step sign-in gets both steps', async ({ context, extensionId }) => {
  await popupWith(context, extensionId, [
    { name: 'Two step', email: 'two@example.com', secret: '', urls: `${SITE}/login-step1.html`, password: 'tw0-step' },
  ], { autoSignInOnLoad: true });
  const site = await context.newPage();
  await site.goto(`http://${SITE}/login-step1.html`);
  await expect(site).toHaveURL(/welcome\.html\?password=tw0-step/);
});

test('on: a rejected password is not filled again', async ({ context, extensionId }) => {
  await popupWith(context, extensionId, [
    { name: 'Retry site', email: 'r@example.com', secret: '', urls: `${SITE}/login-step2-retry.html`, password: 'wrong-pass' },
  ], { autoSignInOnLoad: true });
  const site = await context.newPage();
  await site.goto(`http://${SITE}/login-step2-retry.html`);
  await expect(site.locator('#err')).toBeVisible(); // filled once, submitted, rejected
  await site.waitForTimeout(1500);
  await expect(site.locator('input[name="password"]')).toHaveValue('');
});

test('off (the default), or with two logins for the site, nothing is filled without a click', async ({ context, extensionId }) => {
  const popup = await popupWith(context, extensionId, [nav]);
  const site = await context.newPage();
  await site.goto(`http://${SITE}/login-nav.html`);
  await expect(site.locator('#otpilot-login-fill')).toBeVisible();
  await site.waitForTimeout(1000);
  await expect(site.locator('input[name="password"]')).toHaveValue('');

  await writeAccounts(popup, [nav, { ...nav, name: 'Nav site (admin)', email: 'admin@example.com', password: 'pw-admin' }]);
  await popup.evaluate(() => chrome.storage.local.set({ autoSignInOnLoad: true }));
  const two = await context.newPage();
  await two.goto(`http://${SITE}/login-nav.html`);
  await expect(two.locator('#otpilot-login-fill .otpilot-login-choice')).toHaveCount(2);
  await two.waitForTimeout(1000);
  await expect(two.locator('input[name="password"]')).toHaveValue('');
});

test('on: a login with Auto-fill off is never signed in on load; one with "Sign in automatically" off is filled, not submitted', async ({ context, extensionId }) => {
  const popup = await popupWith(context, extensionId, [{ ...nav, autofill: false }], { autoSignInOnLoad: true });
  const site = await context.newPage();
  await site.goto(`http://${SITE}/login-nav.html`);
  await site.waitForTimeout(1500);
  await expect(site.locator('input[name="password"]')).toHaveValue('');

  await writeAccounts(popup, [{ ...nav, autoLogin: false }]);
  const other = await context.newPage();
  await other.goto(`http://${SITE}/login-nav.html`);
  await expect(other.locator('input[name="password"]')).toHaveValue('pw-123');
  await other.waitForTimeout(1500);
  await expect(other).toHaveURL(/login-nav\.html/);
});

test('"Submit after filling" off: a picked login is filled, the user signs in', async ({ context, extensionId }) => {
  await popupWith(context, extensionId, [nav], { autoSubmit: false });
  const site = await context.newPage();
  await site.goto(`http://${SITE}/login-nav.html`);
  await site.locator('#otpilot-login-fill .otpilot-login-choice').click();
  await expect(site.locator('input[name="password"]')).toHaveValue('pw-123');
  await site.waitForTimeout(1500);
  await expect(site).toHaveURL(/login-nav\.html/);
});

test('"Fill 2FA codes" off: a code field is left for the popup; "Submit after filling" off: filled, not submitted', async ({ context, extensionId }) => {
  const popup = await popupWith(context, extensionId, [{ name: 'TestApp', email: 'me@example.com', secret: TEST_SECRET, urls: 'localhost' }], { autoFillCodes: false });
  const page = await context.newPage();
  await page.goto('http://localhost:8765/test/autofill.html');
  await page.waitForTimeout(2000);
  await expect(page.locator('#otp-input')).toHaveValue('');

  await popup.evaluate(() => chrome.storage.local.set({ autoFillCodes: true, autoSubmit: false }));
  const again = await context.newPage();
  await again.goto('http://localhost:8765/test/autofill.html');
  await expect(again.locator('#otp-input')).toHaveValue(/^\d{6}$/, { timeout: 10000 });
  await again.waitForTimeout(1500);
  await expect(again.locator('#result-code')).toHaveText('');
});

test('Settings → Auto-fill & sign-in: four switches, stored, with a summary', async ({ context, extensionId }) => {
  const popup = await popupWith(context, extensionId, [nav]);
  await popup.click('#nav-config');
  await expect(popup.locator('#row-settings-autofill-sub')).toHaveText('2FA codes, email codes, submit');
  await popup.click('#row-settings-autofill');
  await expect(popup.locator('#toggle-auto-signin')).not.toBeChecked();
  await expect(popup.locator('#toggle-code-autofill')).toBeChecked();
  await expect(popup.locator('#toggle-email-autofill')).toBeChecked();
  await expect(popup.locator('#toggle-auto-submit')).toBeChecked();
  await popup.locator('label.toggle', { has: popup.locator('#toggle-auto-signin') }).click();
  await popup.locator('label.toggle', { has: popup.locator('#toggle-auto-submit') }).click();
  await expect(popup.locator('#row-settings-autofill-sub')).toHaveText('Sign-in on load, 2FA codes, email codes');
  expect(await popup.evaluate(() => chrome.storage.local.get(['autoSignInOnLoad', 'autoSubmit']))).toEqual({ autoSignInOnLoad: true, autoSubmit: false });
});
