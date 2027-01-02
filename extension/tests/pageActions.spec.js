import { test, expect, seedUnlocked, waitForVault, writeAccounts, readAccounts, TEST_SECRET, TEST_PASSWORD } from './fixtures.js';
import { press, ui, unlockFrom } from './pageUi.js';

// OTPilot's cards, saving a login's website, filling over HTTPS, and where
// a code fills on its own.

const PASSWORD = 'demo-only-1';
const login = { name: 'Acme', email: 'dana@acme.example', secret: '', password: PASSWORD, urls: 'acme.example' };
const code = { name: 'Acme', email: 'dana@acme.example', secret: TEST_SECRET, urls: 'acme.example' };

const OTP = '<form onsubmit="event.preventDefault()"><input name="otp" autocomplete="one-time-code" maxlength="6"><button>Verify</button></form>';
const SIGN_IN = '<form onsubmit="event.preventDefault()"><input name="email" autocomplete="username"><input name="doc"><input type="password" name="password" autocomplete="current-password"><button>Sign in</button></form>';
const SETUP = '<h1>Two-factor authentication</h1><a href="otpauth://totp/Acme:dana%40acme.example?secret=GEZDGNBVGY3TQOJQ&issuer=Acme">Setup</a>';

async function popupWith(context, extensionId, accounts, local = {}) {
  const popup = await context.newPage();
  await popup.goto(`chrome-extension://${extensionId}/popup.html`);
  await popup.evaluate(() => Promise.all([chrome.storage.local.clear(), chrome.storage.session.clear()]));
  await seedUnlocked(popup, { accounts: [], obfuscated: false, ...local });
  await popup.reload();
  await waitForVault(popup);
  if (accounts.length) await writeAccounts(popup, accounts);
  await popup.reload();
  await waitForVault(popup);
  return popup;
}

async function open(context, url, body) {
  await context.route(url.replace(/(\/\/[^/]+).*/, '$1') + '/**', r => r.request().url().endsWith('favicon.ico')
    ? r.fulfill({ status: 404 }) : r.fulfill({ contentType: 'text/html', body: '<!doctype html><title>x</title><body>' + body }));
  const page = await context.newPage();
  await page.goto(url);
  return page;
}

// A click made by script.
const scriptClick = async (page, kind) => (await ui(page, kind)).locator('button').evaluateAll(buttons => buttons.forEach(b => b.click()));
const otp = page => page.locator('input[name="otp"]');
const stored = async popup => (await readAccounts(popup)).map(a => ({ name: a.name, urls: a.urls, secret: !!a.secret }));

test('the card to save a 2FA code saves on a click', async ({ context, extensionId }) => {
  const popup = await popupWith(context, extensionId, [login]);
  const page = await open(context, 'https://acme.example/settings/2fa', SETUP);
  const attach = (await ui(page, 'suggest')).locator('.otpilot-attach');
  await expect(attach).toBeVisible();
  await scriptClick(page, 'suggest');
  await page.waitForTimeout(500);
  await expect(attach).toBeVisible();
  expect(await stored(popup)).toEqual([{ name: 'Acme', urls: 'acme.example', secret: false }]);
  await press(attach);
  await expect.poll(() => stored(popup)).toEqual([{ name: 'Acme', urls: 'acme.example', secret: true }]);
});

test("adding a code from another host doesn't add that host to the login", async ({ context, extensionId }) => {
  const popup = await popupWith(context, extensionId, [{ ...login, urls: 'accounts.acme.example' }]);
  const page = await open(context, 'https://www.acme.example/settings/2fa', SETUP);
  await press((await ui(page, 'suggest')).locator('.otpilot-attach'));
  await expect((await ui(page, 'suggest')).locator('body')).toContainText("www.acme.example isn't saved for Acme");
  expect(await stored(popup)).toEqual([{ name: 'Acme', urls: 'accounts.acme.example', secret: true }]);
});

test('a host the login already covers still joins it', async ({ context, extensionId }) => {
  const popup = await popupWith(context, extensionId, [{ ...login, urls: 'www.acme.example' }]);
  const page = await open(context, 'https://app.acme.example/settings/2fa', SETUP);
  await press((await ui(page, 'suggest')).locator('.otpilot-attach'));
  await expect.poll(() => stored(popup)).toEqual([{ name: 'Acme', urls: 'www.acme.example\napp.acme.example', secret: true }]);
});

test('the account picker fills on a click', async ({ context, extensionId }) => {
  await popupWith(context, extensionId, [code, { ...code, name: 'Acme admin' }]);
  const page = await open(context, 'https://acme.example/login', OTP);
  const frame = await ui(page, 'picker');
  const fill = frame.locator('.otpilot-fill-btn').first();
  await expect(fill).toHaveAttribute('data-armed', '1');
  await fill.hover();
  await page.waitForTimeout(600);
  await frame.locator('button').evaluateAll(buttons => buttons.forEach(b => b.click())); // not the user's
  await page.waitForTimeout(500);
  await expect(page.locator('#otpilot-picker')).toBeVisible();
  await expect(otp(page)).toHaveValue('');
  await press(fill);
  await expect(otp(page)).toHaveValue(/^\d{6}$/);
  await page.waitForTimeout(1200);
  await expect(page.locator('#otpilot-picker')).toHaveCount(0);
});

test('a code fills on its own where the login covers the page', async ({ context, extensionId }) => {
  await popupWith(context, extensionId, [code]);
  const page = await open(context, 'https://id.acme.example/login', OTP);
  await expect(otp(page)).toHaveValue(/^\d{6}$/);
});

test('on a parent domain the code is offered and fills on a click', async ({ context, extensionId }) => {
  await popupWith(context, extensionId, [{ ...code, urls: 'accounts.acme.example' }]);
  const page = await open(context, 'https://acme.example/login', OTP);
  await expect((await ui(page, 'picker')).locator('.otpilot-fill-btn')).toBeVisible();
  await expect(otp(page)).toHaveValue('');
  await press((await ui(page, 'picker')).locator('.otpilot-fill-btn'));
  await expect(otp(page)).toHaveValue(/^\d{6}$/);
  await page.waitForTimeout(1200);
  await expect(page.locator('#otpilot-picker')).toHaveCount(0);
});

test('no code over plain http', async ({ context, extensionId }) => {
  await popupWith(context, extensionId, [code]);
  const page = await open(context, 'http://acme.example/login', OTP);
  await page.waitForTimeout(1500);
  await expect(otp(page)).toHaveValue('');
  await expect(page.locator('#otpilot-picker')).toHaveCount(0);
});

test('the account left out for Auto-fill off is never the one filled', async ({ context, extensionId }) => {
  const other = { ...code, name: 'Acme manual', secret: 'MFRGGZDFMZTWQ2LK', autofill: false };
  const popup = await popupWith(context, extensionId, [other, code], { autoSubmit: false });
  const page = await open(context, 'https://acme.example/login', OTP);
  await expect(otp(page)).toHaveValue(/^\d{6}$/);
  const value = await otp(page).inputValue();
  expect(value).not.toBe(await popup.evaluate(s => generateTOTP(s), other.secret));
});

test('opening the popup never fills the code of an account of another site', async ({ context, extensionId }) => {
  const popup = await popupWith(context, extensionId, [{ ...code, urls: 'other.example' }]);
  const page = await open(context, 'https://acme.example/login', OTP);
  await page.waitForTimeout(1200);
  const res = await popup.evaluate(async () => {
    const [tab] = await chrome.tabs.query({ url: 'https://acme.example/login' });
    return chrome.tabs.sendMessage(tab.id, { action: 'fill', auto: true });
  });
  expect(res.ok).toBe(false);
  await expect(otp(page)).toHaveValue('');
});

// ── HTTPS for passwords and extra fields ──

const extra = { id: 'f1', label: 'Document', value: '30111222', kind: 'text', custom: true, fill: { tag: 'input', type: 'text', name: 'doc' } };
for (const [scheme, filled] of [['https', true], ['http', false]]) {
  test(`a password and extra fields over ${scheme}: ${filled ? 'filled' : 'not filled, and it says so'}`, async ({ context, extensionId }) => {
    await popupWith(context, extensionId, [{ ...login, customFields: [extra] }]);
    const page = await open(context, `${scheme}://acme.example/login`, SIGN_IN);
    await press((await ui(page, 'offer')).locator('.otpilot-login-choice'));
    if (!filled) await expect(page.getByText("Not filled: this page doesn't use HTTPS. Copy it from OTPilot instead.")).toBeVisible();
    await expect(page.locator('[name="password"]')).toHaveValue(filled ? PASSWORD : '');
    await expect(page.locator('[name="doc"]')).toHaveValue(filled ? '30111222' : '');
  });
}

test("Fill Page from the popup doesn't fill a password over http", async ({ context, extensionId }) => {
  const popup = await popupWith(context, extensionId, [login]);
  const page = await open(context, 'http://acme.example/login', SIGN_IN);
  await popup.locator('#home-list .lc-row').first().click();
  await page.bringToFront();
  await popup.evaluate(() => document.getElementById('btn-fill').click());
  await expect(popup.locator('#status-msg')).toHaveText("Not filled: this page doesn't use HTTPS. Copy it from OTPilot instead.");
  await expect(page.locator('[name="password"]')).toHaveValue('');
});

// ── Saving a site, asked in the popup ──

async function fillCode(popup, page) {
  await popup.locator('#home-list .lc-row').first().click();
  await page.bringToFront();
  await popup.evaluate(() => document.getElementById('btn-fill').click());
  await expect(otp(page)).toHaveValue(/^\d{6}$/);
}
const ask = popup => popup.getByRole('alertdialog', { name: 'Save acme.example to Acme?' });

test('Fill Page on an account without that site asks in the popup and saves it', async ({ context, extensionId }) => {
  const popup = await popupWith(context, extensionId, [{ ...code, urls: '' }]);
  const page = await open(context, 'https://acme.example/login', OTP);
  await fillCode(popup, page);
  await expect(ask(popup)).toBeVisible();
  await expect(page.locator('[id^="otpilot-save"]')).toHaveCount(0);
  await ask(popup).getByRole('button', { name: 'Save site' }).click();
  await expect.poll(async () => (await readAccounts(popup))[0].urls).toBe('acme.example');
  expect((await readAccounts(popup))[0].domain).toBe('acme.example');
});

test('declining the question saves nothing and is not asked again', async ({ context, extensionId }) => {
  const popup = await popupWith(context, extensionId, [{ ...code, urls: '' }]);
  const page = await open(context, 'https://acme.example/login', OTP);
  await fillCode(popup, page);
  await ask(popup).getByRole('button', { name: 'Cancel' }).click();
  await otp(page).fill('');
  await fillCode(popup, page);
  await popup.waitForTimeout(300);
  await expect(ask(popup)).toHaveCount(0);
  expect((await readAccounts(popup))[0].urls).toBe('');
});

test('an account gone by the time of the answer is reported', async ({ context, extensionId }) => {
  const popup = await popupWith(context, extensionId, [{ ...code, urls: '' }]);
  const page = await open(context, 'https://acme.example/login', OTP);
  await fillCode(popup, page);
  await expect(ask(popup)).toBeVisible();
  await writeAccounts(popup, []);
  await ask(popup).getByRole('button', { name: 'Save site' }).click();
  await expect(popup.locator('#status-msg')).toContainText('Could not save the site');
  expect(await readAccounts(popup)).toEqual([]);
});

for (const [title, account, url] of [
  ['one that matches and covers it', { ...code, urls: 'acme.example' }, 'https://id.acme.example/login'],
  ['one saved with a port', { ...code, urls: 'acme.example:8443' }, 'https://acme.example/login'],
]) {
  test(`no question for ${title}`, async ({ context, extensionId }) => {
    const popup = await popupWith(context, extensionId, [account], { autoFillCodes: false });
    const page = await open(context, url, OTP);
    await fillCode(popup, page);
    await popup.waitForTimeout(500);
    await expect(popup.getByRole('alertdialog')).toHaveCount(0);
  });
}

test('on a parent domain Fill Page offers to save the site, and then it fills on its own', async ({ context, extensionId }) => {
  const popup = await popupWith(context, extensionId, [{ ...code, urls: 'accounts.acme.example' }], { autoFillCodes: false });
  const page = await open(context, 'https://acme.example/login', OTP);
  await fillCode(popup, page);
  await ask(popup).getByRole('button', { name: 'Save site' }).click();
  await expect.poll(async () => (await readAccounts(popup))[0].urls).toBe('accounts.acme.example\nacme.example');
});

test('the saved host has no trailing dot', async ({ context, extensionId }) => {
  const popup = await popupWith(context, extensionId, [{ ...code, urls: '' }]);
  const page = await open(context, 'https://acme.example./login', OTP);
  await fillCode(popup, page);
  await ask(popup).getByRole('button', { name: 'Save site' }).click();
  await expect.poll(async () => (await readAccounts(popup))[0].urls).toBe('acme.example');
});

test('no question when the tab is elsewhere than the page that filled', async ({ context, extensionId }) => {
  const popup = await popupWith(context, extensionId, [{ ...code, urls: '' }]);
  await expect(popup.locator('#home-list .lc-row')).toHaveCount(1); // loaded
  const ask1 = host => popup.evaluate(h => {
    const [acc] = accounts;
    offerSite(acc, { url: 'https://other.example/' }, { filled: acc._id, host: h });
  }, host);
  await ask1('acme.example');
  await popup.waitForTimeout(300);
  await expect(popup.getByRole('alertdialog')).toHaveCount(0);
  await ask1('other.example'); // the same page: asked
  await expect(popup.getByRole('alertdialog')).toBeVisible();
});

test('of two accounts with the same code, the one asked about is saved, even reordered meanwhile', async ({ context, extensionId }) => {
  const popup = await popupWith(context, extensionId, [{ ...code, name: 'Other', urls: '' }, { ...code, urls: '' }]);
  const page = await open(context, 'https://acme.example/login', OTP);
  await popup.locator('#home-list .lc-row', { has: popup.locator('.lc-row-name', { hasText: /^Acme$/ }) }).click();
  await page.bringToFront();
  await popup.evaluate(() => document.getElementById('btn-fill').click());
  await expect(ask(popup)).toBeVisible();
  const [first, second] = await readAccounts(popup);
  await writeAccounts(popup, [second, first]);
  await ask(popup).getByRole('button', { name: 'Save site' }).click();
  await expect.poll(async () => Object.fromEntries((await readAccounts(popup)).map(a => [a.name, a.urls])))
    .toEqual({ Acme: 'acme.example', Other: '' });
});

test('Fill Page over http says where to copy the code from', async ({ context, extensionId }) => {
  const popup = await popupWith(context, extensionId, [code]);
  const page = await open(context, 'http://acme.example/login', OTP);
  await popup.locator('#home-list .lc-row').first().click();
  await page.bringToFront();
  await popup.evaluate(() => document.getElementById('btn-fill').click());
  await expect(popup.locator('#status-msg')).toHaveText("Not filled: this page doesn't use HTTPS. Copy the code from OTPilot instead.");
});

test('a saved answer is not filled over http', async ({ context, extensionId }) => {
  const question = { label: 'City of birth', value: 'Rosario', kind: 'hidden', custom: true, format: 'question', section: 'Security questions' };
  await popupWith(context, extensionId, [{ ...login, customFields: [question] }]);
  const page = await open(context, 'http://acme.example/login', '<form><label for="a">City of birth</label><input id="a" name="securityAnswer"><button>Continue</button></form>');
  await page.locator('input[name="securityAnswer"]').focus();
  await press((await ui(page, 'dropdown')).locator('.otpilot-answer-choice'));
  await expect(page.getByText('Copy it from OTPilot instead', { exact: false })).toBeVisible();
  await expect(page.locator('input[name="securityAnswer"]')).toHaveValue('');
});

const worker = async context => context.serviceWorkers()[0] ?? context.waitForEvent('serviceworker');

test('plain http: a launch with a click reaches the local network, one without only this machine', async ({ context, extensionId }) => {
  await popupWith(context, extensionId, [{ ...login, urls: 'acme.example\n192.168.1.1\n[::1]\nlocalhost' }], { autoSignInOnLoad: true });
  const res = await (await worker(context)).evaluate(async () => {
    const id = (await VaultStore.readAll(await VaultKeys.getKey())).items[0].id;
    let tab = 9000;
    const fill = async (url, auto) => {
      const sender = { tab: { id: ++tab, url }, frameId: 0, url, origin: new URL(url).origin };
      await chrome.storage.session.set({ [`launch:${tab}`]: { id, at: Date.now(), ...(auto ? { auto } : {}) } });
      return !!(await launchFill(sender, 'password')).password;
    };
    return {
      publicHttp: await fill('http://acme.example/', false),
      lanClick: await fill('http://192.168.1.1/', false),
      lanAuto: await fill('http://192.168.1.1/', true),
      loopAuto: await fill('http://localhost/', true),
      v6: await fill('http://[::1]:3000/', false),
      autoOnLan: (await autoSignIn({ tab: { id: 99, url: 'http://192.168.1.1/' }, frameId: 0, url: 'http://192.168.1.1/', origin: 'http://192.168.1.1' })).ok,
      autoOnLocal: (await autoSignIn({ tab: { id: 98, url: 'http://localhost/' }, frameId: 0, url: 'http://localhost/', origin: 'http://localhost' })).ok,
    };
  });
  expect(res).toEqual({ publicHttp: false, lanClick: true, lanAuto: false, loopAuto: true, v6: true, autoOnLan: false, autoOnLocal: true });
});

test("a new account from a page gets the sender's website and only its name, username and code", async ({ context, extensionId }) => {
  const popup = await popupWith(context, extensionId, []);
  await (await worker(context)).evaluate(() => new Promise(resolve => {
    const sender = { id: chrome.runtime.id, tab: { id: 1, url: 'https://acme.example/' }, frameId: 0, url: 'https://acme.example/2fa', origin: 'https://acme.example' };
    addPageAccount(sender, { account: { name: 'Acme', secret: 'GEZDGNBVGY3TQOJQ', urls: 'other.example', domain: 'other.example', password: 'x', autofill: false } }).then(resolve);
  }));
  const [a] = await readAccounts(popup);
  expect([a.urls, a.domain, a.password || '', a.autofill !== false]).toEqual(['acme.example', 'acme.example', '', true]);
});

test('unlocking on a parent domain offers the code, without filling it', async ({ context, extensionId }) => {
  const popup = await popupWith(context, extensionId, [{ ...code, urls: 'accounts.acme.example' }]);
  await popup.evaluate(() => VaultLock.lock());
  const page = await open(context, 'https://acme.example/login', OTP);
  await unlockFrom(context, (await ui(page, 'lock')).locator('.otpilot-login-unlock'), TEST_PASSWORD);
  await expect((await ui(page, 'lock')).locator('.otpilot-fill-btn')).toBeVisible({ timeout: 20000 });
  await expect(otp(page)).toHaveValue('');
});
