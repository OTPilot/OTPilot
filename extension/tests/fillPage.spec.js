import { test, expect, seedUnlocked, waitForVault, writeAccounts, TEST_SECRET } from './fixtures.js';
import { installFakeShares } from './fakeShares.js';
import { installFakeCollections } from './fakeCollections.js';

// Home's "Fill Page": the 2FA code on a code field, else the sign-in form
// (username + password, or the username step), through the page's own
// vaultFillLogin. The popup only ever sends the login's id.

const PORT = 8765;
const url = path => `http://localhost:${PORT}/test/${path}`;
const PASSWORD = 'f1ll-page-pass!';
const login = { name: 'Acme', email: 'ana@acme.example', secret: '', password: PASSWORD, urls: 'localhost' };

async function popupWith(context, extensionId, accounts, local = {}) {
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/popup.html`);
  await page.evaluate(() => Promise.all([chrome.storage.local.clear(), chrome.storage.session.clear()]));
  // No corner offers or code auto-fill: only Fill Page writes to the page.
  await seedUnlocked(page, { accounts: [], obfuscated: false, autoFillCodes: false, autoSubmit: false, ...local });
  await page.reload();
  await waitForVault(page);
  if (accounts.length) await writeAccounts(page, accounts);
  await page.reload();
  await waitForVault(page);
  return page;
}

async function open(context, path) {
  const site = await context.newPage();
  await site.goto(path.includes('://') ? path : url(path));
  return site;
}

// Selects the account on Home and clicks Fill Page with `site` as the active
// tab (the popup here is a tab itself, so it's clicked from behind).
async function fillPage(popup, site, name = 'Acme') {
  await popup.locator('#home-list .lc-row', { has: popup.locator('.lc-row-name', { hasText: new RegExp(`^${name}$`) }) }).click();
  await expect.poll(() => popup.evaluate(() => {
    const b = document.getElementById('btn-fill');
    return !b.disabled && b.getClientRects().length > 0;
  })).toBe(true);
  await site.bringToFront();
  await popup.evaluate(() => {
    document.getElementById('status-msg').textContent = '';
    document.getElementById('btn-fill').click();
  });
}
const status = popup => popup.locator('#status-msg');
const email = site => site.locator('#login input[name="email"]');
const password = site => site.locator('#login input[name="password"]');

test('a login with a password and no 2FA shows Fill Page and fills the sign-in', async ({ context, extensionId }) => {
  const popup = await popupWith(context, extensionId, [login]);
  const site = await open(context, 'login.html');
  await fillPage(popup, site);
  await expect(email(site)).toHaveValue('ana@acme.example');
  await expect(password(site)).toHaveValue(PASSWORD);
  await expect(status(popup)).toHaveText('Filled username and password');
  // The code block and Copy stay hidden; the popup never shows the password.
  await expect(popup.locator('#otp-display')).toBeHidden();
  await expect(popup.locator('#btn-copy')).toBeHidden();
  expect(await popup.locator('body').innerHTML()).not.toContain(PASSWORD);
});

test('with 2FA too: the sign-in page gets the username and password, the code page the code', async ({ context, extensionId }) => {
  const popup = await popupWith(context, extensionId, [{ ...login, secret: TEST_SECRET }]);
  const site = await open(context, 'login.html');
  await fillPage(popup, site);
  await expect(password(site)).toHaveValue(PASSWORD);
  await expect(status(popup)).toHaveText('Filled username and password');

  await site.goto(url('otp-split.html'));
  await fillPage(popup, site);
  await expect(status(popup)).toHaveText(/^Filled: \d{6}$/);
});

test('a page with both a sign-in and a code field gets the code only', async ({ context, extensionId }) => {
  const popup = await popupWith(context, extensionId, [{ ...login, secret: TEST_SECRET }]);
  const site = await open(context, 'login-with-code.html');
  await fillPage(popup, site);
  await expect(site.locator('input[name="otp"]')).toHaveValue(/^\d{6}$/);
  await expect(site.locator('input[name="password"]')).toHaveValue('');
});

test('a two-step sign-in: the username first, then the password', async ({ context, extensionId }) => {
  const popup = await popupWith(context, extensionId, [login]);
  const site = await open(context, 'login-step1.html');
  await fillPage(popup, site);
  await expect(site.locator('input[name="identifier"]')).toHaveValue('ana@acme.example');
  await expect(status(popup)).toHaveText('Filled username');
  await site.goto(url('login-step2.html'));
  await fillPage(popup, site);
  await expect(site.locator('input[name="password"]')).toHaveValue(PASSWORD);
  await expect(status(popup)).toHaveText('Filled password');
});

for (const [autoLogin, autoSubmit, submits] of [[true, true, true], [false, true, false], [true, false, false]]) {
  test(`submit after filling: login ${autoLogin}, setting ${autoSubmit} → ${submits}`, async ({ context, extensionId }) => {
    const popup = await popupWith(context, extensionId, [{ ...login, autoLogin }], { autoSubmit });
    const site = await open(context, 'login-step2.html');
    await fillPage(popup, site);
    await expect(status(popup)).toHaveText('Filled password');
    if (submits) await expect(site).toHaveURL(/welcome\.html/);
    else {
      await site.waitForTimeout(900);
      expect(site.url()).toContain('login-step2.html');
    }
  });
}

test("a login that doesn't cover the tab's site fills nothing and says so", async ({ context, extensionId }) => {
  const popup = await popupWith(context, extensionId, [{ ...login, urls: 'acme.example' }]);
  const site = await open(context, 'login.html');
  await fillPage(popup, site);
  await expect(status(popup)).toHaveText("This login isn't saved for localhost");
  await expect(email(site)).toHaveValue('');
  await expect(password(site)).toHaveValue('');
});

test('no sign-in or code field: a clear message', async ({ context, extensionId }) => {
  const popup = await popupWith(context, extensionId, [{ ...login, secret: TEST_SECRET }]);
  const site = await open(context, 'blank.html');
  await fillPage(popup, site);
  await expect(status(popup)).toHaveText('No sign-in or code field on this page');
});

test('a tab without the content script: a clear message', async ({ context, extensionId }) => {
  const popup = await popupWith(context, extensionId, [login]);
  const site = await open(context, 'chrome://version');
  await fillPage(popup, site);
  await expect(status(popup)).toHaveText("OTPilot can't fill this page. Reload it and try again.");
});

test('a locked vault fills nothing: the popup locks, and a late request is refused', async ({ context, extensionId }) => {
  const popup = await popupWith(context, extensionId, [login]);
  const site = await open(context, 'login.html');
  const id = await popup.evaluate(() => accounts[0]._id);
  await popup.evaluate(() => chrome.storage.session.remove('vaultKeyUnlocked'));
  await expect(popup.locator('#lock-overlay')).toBeVisible();
  const res = await popup.evaluate(async ({ id, url }) => {
    const [tab] = await chrome.tabs.query({ url });
    return chrome.tabs.sendMessage(tab.id, { action: 'fillSignIn', id }, { frameId: 0 });
  }, { id, url: url('login.html') });
  expect(res).toEqual({ ok: false, msg: 'OTPilot is locked' });
  await expect(email(site)).toHaveValue('');
  await expect(password(site)).toHaveValue('');
});

test('a sign-in in a same-site frame is filled; one covering only the page is not', async ({ context, extensionId }) => {
  const frameUrl = `http://id.otp.localhost:${PORT}/test/frame-login.html`;
  const top = `http://app.otp.localhost:${PORT}/test/frame-top.html?frame=${encodeURIComponent(frameUrl)}`;
  const popup = await popupWith(context, extensionId, [
    { ...login, urls: 'otp.localhost' }, { ...login, name: 'Narrow', urls: 'app.otp.localhost' },
  ]);
  const site = await open(context, top);
  const frame = site.frameLocator('#signin');
  await expect(frame.locator('.otpilot-field-badge').first()).toBeVisible();

  await fillPage(popup, site, 'Narrow');
  await expect(status(popup)).toHaveText("This login isn't saved for id.otp.localhost");
  await expect(frame.locator('input[name="password"]')).toHaveValue('');

  await fillPage(popup, site);
  await expect(frame.locator('input[name="password"]')).toHaveValue(PASSWORD);
  await expect(status(popup)).toHaveText('Filled username and password');
});

for (const kind of ['share', 'collection']) {
  test(`a login shared through a ${kind} fills the sign-in`, async ({ context, extensionId }) => {
    const popup = await popupWith(context, extensionId, [], {
      userPlan: 'team_lite', cloudSession: { user: { id: 'user-me' }, access_token: 't', expires_at: 4102444800000 },
    });
    await popup.evaluate(() => { SupabaseAuth.getSession = async () => ({ user: { id: 'user-me' } }); });
    await installFakeCollections(popup);
    await installFakeShares(popup);
    await popup.evaluate(async ({ kind, password }) => {
      const item = Vault.newItem('login', { title: 'Team Acme', urls: ['localhost'] });
      Vault.getField(item, 'username').value = 'ops@acme.example';
      Vault.getField(item, 'password').value = password;
      if (kind === 'share') await fakeShares.shareFromBob(item, 'view');
      else await VaultCollections.save(await VaultCollections.create('team-1', 'Ops'), item);
      await refreshSharedItems();
    }, { kind, password: PASSWORD });
    await popup.click('#nav-home');
    const site = await open(context, 'login.html');
    await fillPage(popup, site, 'Team Acme');
    await expect(email(site)).toHaveValue('ops@acme.example');
    await expect(password(site)).toHaveValue(PASSWORD);
    await expect(status(popup)).toHaveText('Filled username and password');
  });
}
