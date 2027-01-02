import { test, expect, seedUnlocked, waitForVault, writeAccounts, TEST_SECRET } from './fixtures.js';
import { press, choiceNamed, ui } from './pageUi.js';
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
  await expect(status(popup)).toHaveText(/^Filled username and password on \S+$/);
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
  await expect(status(popup)).toHaveText(/^Filled username and password on \S+$/);

  await site.goto(url('otp-split.html'));
  await fillPage(popup, site);
  await expect(status(popup)).toHaveText(/^Filled: \d{6} on \S+$/);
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
  await expect(status(popup)).toHaveText(/^Filled username on \S+$/);
  await site.goto(url('login-step2.html'));
  await fillPage(popup, site);
  await expect(site.locator('input[name="password"]')).toHaveValue(PASSWORD);
  await expect(status(popup)).toHaveText(/^Filled password on \S+$/);
});

for (const [autoLogin, autoSubmit, submits] of [[true, true, true], [false, true, false], [true, false, false]]) {
  test(`submit after filling: login ${autoLogin}, setting ${autoSubmit} → ${submits}`, async ({ context, extensionId }) => {
    const popup = await popupWith(context, extensionId, [{ ...login, autoLogin }], { autoSubmit });
    const site = await open(context, 'login-step2.html');
    await fillPage(popup, site);
    await expect(status(popup)).toHaveText(/^Filled password on \S+$/);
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
  await expect(status(popup)).toHaveText(/^Filled username and password on \S+$/);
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
    await expect(status(popup)).toHaveText(/^Filled username and password on \S+$/);
  });
}

// ── One submit per fill ───────────────────────────────────────────────────

// Counts what reaches the server, answering slowly: the page stays up.
async function countSends(context) {
  const sent = [];
  await context.route('**/welcome.html*', async route => {
    sent.push(route.request().url());
    await new Promise(r => setTimeout(r, 2500));
    await route.fulfill({ contentType: 'text/html', body: 'ok' }).catch(() => {});
  });
  return sent;
}
// `n` messages at once to the page's content scripts.
const sendAtOnce = (popup, site, message, n = 2) => popup.evaluate(async ({ url, message, n }) => {
  const [tab] = await chrome.tabs.query({ url });
  if (message.action === 'fill' || message.action === 'fillWith') { // as Fill Page does first
    const [a] = await VaultAccounts.load(await VaultKeys.getKey());
    await chrome.runtime.sendMessage({ action: 'vaultAllowCode', tabId: tab.id, id: a._id });
    message = { ...message, id: a._id };
  }
  return Promise.all(Array.from({ length: n }, () => chrome.tabs.sendMessage(tab.id, message, { frameId: 0 })));
}, { url: site.url(), message, n });

test('a double click on Fill Page sends the sign-in once', async ({ context, extensionId }) => {
  const popup = await popupWith(context, extensionId, [login], { autoSubmit: true });
  const sent = await countSends(context);
  const site = await open(context, 'login-step2.html');
  await popup.locator('#home-list .lc-row', { hasText: 'Acme' }).click();
  await expect(popup.locator('#btn-fill')).toBeEnabled();
  await site.bringToFront();
  await popup.evaluate(() => { const b = document.getElementById('btn-fill'); b.click(); b.click(); });
  await site.waitForTimeout(900);
  // Once more while the server hasn't answered yet.
  await popup.evaluate(() => document.getElementById('btn-fill').click());
  await expect(status(popup)).toHaveText('Already signing in on this page');
  await site.waitForTimeout(900);
  expect(sent.length).toBe(1);
});

test('two requests at once send the sign-in once', async ({ context, extensionId }) => {
  const popup = await popupWith(context, extensionId, [login], { autoSubmit: true });
  const sent = await countSends(context);
  const site = await open(context, 'login-step2.html');
  const id = await popup.evaluate(() => accounts[0]._id);
  await popup.evaluate(async ({ url, id }) => { // as Fill Page does first
    const [tab] = await chrome.tabs.query({ url });
    await chrome.runtime.sendMessage({ action: 'vaultAllowFill', tabId: tab.id, id });
  }, { url: site.url(), id });
  const res = await sendAtOnce(popup, site, { action: 'fillSignIn', id });
  expect(res.map(r => r.ok).sort()).toEqual([false, true]);
  await site.waitForTimeout(1200);
  expect(sent.length).toBe(1);
});

test("Fill Page doesn't send again what the page's own offer is sending", async ({ context, extensionId }) => {
  const popup = await popupWith(context, extensionId, [login], { autoSubmit: true });
  const sent = await countSends(context);
  const site = await open(context, 'login-step2.html');
  await press((await ui(site, 'offer')).locator('.otpilot-login-choice'));
  await site.waitForTimeout(900);
  await fillPage(popup, site);
  await expect(status(popup)).toHaveText('Already signing in on this page');
  await site.waitForTimeout(900);
  expect(sent.length).toBe(1);
});

test('after a rejected sign-in, Fill Page works again', async ({ context, extensionId }) => {
  const popup = await popupWith(context, extensionId, [login], { autoSubmit: true });
  const site = await open(context, 'fill-spa.html');
  await fillPage(popup, site);
  await expect.poll(() => site.evaluate(() => window.sent)).toBe(1);
  await password(site).fill(''); // the site clears it: rejected
  await fillPage(popup, site);
  await expect(status(popup)).toHaveText(/^Filled username and password on \S+$/);
  await expect.poll(() => site.evaluate(() => window.sent)).toBe(2);
});

for (const [kind, message] of [
  ['own', () => ({ action: 'fill', accountIndex: 0 })],
  ['shared', () => ({ action: 'fillWith' })],
]) {
  test(`a second code fill while the first is being sent sends nothing (${kind})`, async ({ context, extensionId }) => {
    const popup = await popupWith(context, extensionId, [{ ...login, secret: TEST_SECRET }], { autoSubmit: true });
    const sent = await countSends(context);
    const site = await open(context, 'fill-code.html');
    await sendAtOnce(popup, site, message(), 1);
    await site.waitForTimeout(1200);
    await sendAtOnce(popup, site, message()); // twice more, at once
    await site.waitForTimeout(1500);
    expect(sent.length).toBe(1);
  });
}

// ── Sent only where the form signs in ─────────────────────────────────────

for (const [what, path, field] of [
  ['deleting the account', 'fill-delete-account.html', 'password'],
  ['a re-authentication', 'fill-reauth.html', 'password'],
  ['changing the password', 'fill-change-password.html', 'current'],
  ['a sign-up button', 'fill-signup.html', 'password'],
]) {
  test(`filled but never sent: ${what}`, async ({ context, extensionId }) => {
    const popup = await popupWith(context, extensionId, [login], { autoSubmit: true });
    const sent = await countSends(context);
    const site = await open(context, path);
    await fillPage(popup, site);
    await expect(site.locator(`input[name="${field}"]`)).toHaveValue(PASSWORD);
    await expect(status(popup)).toHaveText(/^Filled .*password on \S+\. Check the page before you submit\.$/);
    await site.waitForTimeout(900);
    expect(sent.length).toBe(0);
  });
}

test('a sign-up page: nothing filled or sent', async ({ context, extensionId }) => {
  const popup = await popupWith(context, extensionId, [login], { autoSubmit: true });
  const site = await open(context, 'signup.html');
  await fillPage(popup, site);
  await expect(status(popup)).toHaveText('No sign-in or code field on this page');
});

// ── What the page asks for ────────────────────────────────────────────────

test('a username taken for a code field only by the page text: the sign-in is filled', async ({ context, extensionId }) => {
  const popup = await popupWith(context, extensionId, [{ ...login, secret: TEST_SECRET }]);
  const site = await open(context, 'fill-code-hint.html');
  await fillPage(popup, site);
  await expect(status(popup)).toHaveText(/^Filled username and password on \S+$/);
  await expect(site.locator('input[name="username"]')).toHaveValue('ana@acme.example');
  await expect(password(site)).toHaveValue(PASSWORD);
});

test('a login with only 2FA on a sign-in page says what is missing', async ({ context, extensionId }) => {
  const popup = await popupWith(context, extensionId, [{ name: 'Acme', email: '', secret: TEST_SECRET, urls: 'localhost' }]);
  const site = await open(context, 'login.html');
  await fillPage(popup, site);
  await expect(status(popup)).toHaveText('This login has no username or password saved');
});

test('a frame the login does not cover does not stop the next one', async ({ context, extensionId }) => {
  const frame = host => encodeURIComponent(`http://${host}.otp.localhost:${PORT}/test/frame-login.html`);
  const popup = await popupWith(context, extensionId, [{ ...login, urls: 'app.otp.localhost\nsso.otp.localhost' }]);
  const site = await open(context, `http://app.otp.localhost:${PORT}/test/frame-two.html?a=${frame('id')}&b=${frame('sso')}`);
  for (const id of ['#a', '#b']) await expect(site.frameLocator(id).locator('.otpilot-field-badge').first()).toBeVisible();
  await fillPage(popup, site);
  await expect(site.frameLocator('#b').locator('input[name="password"]')).toHaveValue(PASSWORD);
  await expect(site.frameLocator('#a').locator('input[name="password"]')).toHaveValue('');
  await expect(status(popup)).toHaveText(/^Filled username and password on \S+$/);
});

// The corner offer, or the field's badge and its dropdown.
const pick = async (site, name) => press(await choiceNamed(site, name));
const reopen = site => site.locator('.otpilot-field-badge').last().click();
const toast = site => site.getByText('Already signing in on this page');

test('after a rejection that keeps the values, another login is filled and sent', async ({ context, extensionId }) => {
  await popupWith(context, extensionId, [login, { ...login, name: 'Other', email: 'bo@acme.example', password: 'other-pass-1' }], { autoSubmit: true });
  const site = await open(context, 'fill-spa.html');
  await pick(site, 'Acme');
  await expect.poll(() => site.evaluate(() => window.sent)).toBe(1);
  // The same login again, at once: refused and said, not sent.
  await reopen(site);
  await pick(site, 'Acme');
  await expect(toast(site)).toBeVisible();
  await site.waitForTimeout(700);
  expect(await site.evaluate(() => window.sent)).toBe(1);
  await reopen(site);
  await pick(site, 'Other');
  await expect(password(site)).toHaveValue('other-pass-1');
  await expect.poll(() => site.evaluate(() => window.sent)).toBe(2);
  await site.waitForTimeout(700);
  expect(await site.evaluate(() => window.sent)).toBe(2);
});

test('a disabled button is not taken as sent', async ({ context, extensionId }) => {
  const popup = await popupWith(context, extensionId, [login], { autoSubmit: true });
  const site = await open(context, 'fill-disabled.html');
  await pick(site, 'Acme');
  await expect(password(site)).toHaveValue(PASSWORD);
  await site.waitForTimeout(700);
  await site.evaluate(() => { document.getElementById('go').disabled = false; });
  await fillPage(popup, site);
  await expect.poll(() => site.evaluate(() => window.sent)).toBe(1);
});

for (const [kind, message] of [
  ['own', () => ({ action: 'fill', accountIndex: 0 })],
  ['shared', () => ({ action: 'fillWith' })],
]) {
  test(`a code filled but not sent again says to press Enter (${kind})`, async ({ context, extensionId }) => {
    const popup = await popupWith(context, extensionId, [{ ...login, secret: TEST_SECRET }], { autoSubmit: true });
    const site = await open(context, 'fill-code.html');
    // The page stays up, as with a slow or rejecting site.
    await site.evaluate(() => document.querySelector('form').addEventListener('submit', e => e.preventDefault()));
    await sendAtOnce(popup, site, message(), 1);
    await site.waitForTimeout(1000);
    await sendAtOnce(popup, site, message(), 1);
    await expect(site.getByText(/OTP filled — press Enter to continue/)).toBeVisible();
  });
}

test('a code field with no telling name before a password still gets the code', async ({ context, extensionId }) => {
  const popup = await popupWith(context, extensionId, [{ ...login, secret: TEST_SECRET }]);
  const site = await open(context, 'fill-code-unnamed.html');
  await fillPage(popup, site);
  await expect(site.locator('input[name="f1"]')).toHaveValue(/^\d{6}$/);
  await expect(site.locator('input[name="password"]')).toHaveValue('');
});

test("a frame still loading doesn't hold up the sign-in frame", async ({ context, extensionId }) => {
  const frame = `http://sso.otp.localhost:${PORT}/test/frame-login.html`;
  const hung = `http://id.otp.localhost:${PORT}/test/hung.html`;
  // Its document is there but never gets past parsing: a script that hangs.
  await context.route(hung, route => route.fulfill({ contentType: 'text/html', body: '<p>Widget</p><script src="hung.js"></script>' }));
  await context.route('**/hung.js', () => {});
  const popup = await popupWith(context, extensionId, [{ ...login, urls: 'otp.localhost' }]);
  const site = await context.newPage();
  await site.goto(`http://app.otp.localhost:${PORT}/test/frame-two.html?a=${encodeURIComponent(hung)}&b=${encodeURIComponent(frame)}`, { waitUntil: 'domcontentloaded' });
  await expect(site.frameLocator('#b').locator('.otpilot-field-badge').first()).toBeVisible();
  // The page never finishes loading: wait for the top frame's own scripts.
  await expect.poll(() => popup.evaluate(async () => {
    const [tab] = await chrome.tabs.query({ url: 'http://app.otp.localhost/*' });
    const [r] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, injectImmediately: true, func: () => typeof findOTPInput === 'function' });
    return r.result;
  })).toBe(true);
  await fillPage(popup, site);
  await expect(site.frameLocator('#b').locator('input[name="password"]')).toHaveValue(PASSWORD);
  await expect(status(popup)).toHaveText(/^Filled username and password on \S+$/);
});
