import { test, expect, seedUnlocked, seedLocked, waitForVault, writeAccounts, readAccounts, TEST_PASSWORD, UNLOCK_MS } from './fixtures.js';
import { ui, findUi, press, unlockFrom } from './pageUi.js';

// The 2FA, setup, API key and security question cards in OTPilot's frame.
// Made-up sites and accounts.

const SITE = 'https://acme.example';
const SECRET = 'JBSWY3DPEHPK3PXP';
const first = { name: 'First', email: 'one@acme.example', secret: SECRET, urls: 'acme.example' };
const second = { name: 'Second', email: 'two@acme.example', secret: 'MFRGGZDFMZTWQ2LK', urls: 'acme.example' };
const OTP = '<div id="app"><label>Verification code<input name="otp" autocomplete="one-time-code" maxlength="6"></label></div>';
const KEY = 'sk-proj-Ab3dEf9hIjK1mNoPq7sTuVwXyZ0aB2cD4eF6gH8iJ0kL2mN4oP6qR8sT0uV2wX4y';
const KEY_PAGE = `<div role="dialog"><h2>Save your key</h2><p>Copy it now: you won't be able to view it again.</p><input readonly value="${KEY}"><button>Copy</button></div>`;

async function vaultWith(context, extensionId, accounts, local = {}) {
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/popup.html`);
  await page.evaluate(() => Promise.all([chrome.storage.local.clear(), chrome.storage.session.clear()]));
  await seedUnlocked(page, { accounts: [], ...local });
  await page.reload();
  await waitForVault(page);
  if (accounts.length) await writeAccounts(page, accounts);
  return page;
}
async function open(context, body, path = '/x') {
  await context.route(`${SITE}/**`, r => r.fulfill({ contentType: 'text/html', body: `<!doctype html><title>Acme</title><body>${body}` }));
  const site = await context.newPage();
  await site.goto(`${SITE}${path}`);
  return site;
}
const otp = site => site.locator('input[name="otp"]');
const codeOf = (page, secret) => page.evaluate(s => generateTOTP(s), secret);
const worker = context => context.serviceWorkers()[0];
// The page draws something again, as a single-page app does.
const redraw = site => site.evaluate(() => document.body.append(document.createElement('div')));
const stays = async (site, id) => {
  await redraw(site);
  await site.waitForTimeout(1200);
  await expect(site.locator(id)).toHaveCount(0);
};

test('after Fill the picker stays closed', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId, [first, second], { autoSubmit: false });
  const site = await open(context, OTP);
  await press((await ui(site, 'picker')).locator('.otpilot-fill-btn').first());
  await expect(otp(site)).toHaveValue(/^\d{6}$/);
  await stays(site, '#otpilot-picker, #otpilot-lock');
});

test('closed, the picker stays closed', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId, [first, second]);
  const site = await open(context, OTP);
  await (await ui(site, 'picker')).locator('.otpilot-overlay-close').click();
  await stays(site, '#otpilot-picker, #otpilot-lock');
  // Another code field (the next step) is asked about.
  await site.evaluate(() => { document.getElementById('app').innerHTML = '<input name="otp" autocomplete="one-time-code" maxlength="6">'; });
  await expect(site.locator('#otpilot-picker')).toHaveCount(1);
});

for (const how of ['filled', 'closed']) {
  test(`unlocked in the card and then ${how}, it stays closed`, async ({ context, extensionId }) => {
    const popup = await vaultWith(context, extensionId, [first, second], { autoSubmit: false });
    await popup.evaluate(() => VaultLock.lock());
    const site = await open(context, OTP);
    const frame = await ui(site, 'lock');
    await unlockFrom(context, frame.locator('.otpilot-login-unlock'), TEST_PASSWORD);
    await expect(frame.locator('.otpilot-fill-btn').first()).toBeVisible({ timeout: UNLOCK_MS });
    if (how === 'filled') await press(frame.locator('.otpilot-fill-btn').first());
    else await frame.locator('.otpilot-overlay-close').click();
    await stays(site, '#otpilot-picker, #otpilot-lock');
  });
}

test('Fill Page fills the account chosen in the popup, with a permission for one code', async ({ context, extensionId }) => {
  const popup = await vaultWith(context, extensionId, [first, second], { autoSubmit: false });
  const site = await open(context, OTP);
  await expect(site.locator('#otpilot-picker')).toHaveCount(1);
  await popup.reload();
  await popup.locator('#home-list .lc-row', { hasText: 'Second' }).click();
  await site.bringToFront();
  await popup.evaluate(() => document.getElementById('btn-fill').click());
  await expect(otp(site)).toHaveValue(/^\d{6}$/);
  expect(await otp(site).inputValue()).toBe(await codeOf(popup, second.secret));
  // Without the popup's permission, nothing; with it, once.
  const got = await popup.evaluate(async url => {
    const [tab] = await chrome.tabs.query({ url });
    const id = (await VaultAccounts.load(await VaultKeys.getKey()))[0]._id;
    const send = () => chrome.tabs.sendMessage(tab.id, { action: 'fill', id }, { frameId: 0 });
    const bare = (await send()).ok;
    await chrome.runtime.sendMessage({ action: 'vaultAllowCode', tabId: tab.id, id });
    return [bare, (await send()).ok, (await send()).ok];
  }, `${SITE}/*`);
  expect(got).toEqual([false, true, false]);
});

test('a code goes into the field it was asked for, not one that shows meanwhile', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId, [first, second], { autoSubmit: false });
  const site = await open(context, OTP);
  const frame = await ui(site, 'picker');
  await site.evaluate(() => document.body.insertAdjacentHTML('afterbegin', '<input name="otp_token" maxlength="6">'));
  await press(frame.locator('.otpilot-fill-btn').first());
  await expect(site.locator('input[name="otp"]')).toHaveValue(/^\d{6}$/);
  await expect(site.locator('input[name="otp_token"]')).toHaveValue('');
});

test("the page's content script is told no websites of the accounts", async ({ context, extensionId }) => {
  await vaultWith(context, extensionId, [{ ...first, urls: 'acme.example\nother.example' }]);
  const site = await open(context, '<p>x</p>');
  const res = await worker(context).evaluate(async url => {
    const [tab] = await chrome.tabs.query({ url });
    const [r] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: () => chrome.runtime.sendMessage({ action: 'vaultAccounts' }) });
    return r.result;
  }, `${SITE}/*`);
  expect(res.accounts).toHaveLength(1);
  expect(JSON.stringify(res)).not.toContain('example');
  await site.close();
});

// ── Adding a 2FA code ────────────────────────────────────────────────────

const SETUP = `<h1>Two-factor authentication</h1><a href="otpauth://totp/Acme:dana%40acme.example?secret=${SECRET}&issuer=Acme">Setup</a>`;

test("a secret saved elsewhere isn't added twice, and says so in the frame only", async ({ context, extensionId }) => {
  const popup = await vaultWith(context, extensionId, [{ ...first, urls: 'other.example' }]);
  const site = await open(context, SETUP, '/settings/2fa');
  const frame = await ui(site, 'suggest');
  // The page's secret isn't kept by the background while the offer waits.
  const kept = await worker(context).evaluate(async () => JSON.stringify(await chrome.storage.session.get(null)));
  expect(kept).not.toContain(SECRET);
  await press(frame.locator('.otpilot-primary'));
  await expect(frame.locator('body')).toContainText('Already in OTPilot');
  await expect(site.getByText('Saved in OTPilot')).toBeVisible();
  expect(await site.content()).not.toContain('Already in OTPilot');
  expect(await readAccounts(popup)).toHaveLength(1);
});

// ── API keys: what saving answers reaches the frame ──────────────────────

test('a key saved already under another site says so on Save', async ({ context, extensionId }) => {
  const popup = await vaultWith(context, extensionId, []);
  await popup.evaluate(async key => {
    const item = Vault.newItem('api', { title: 'Elsewhere', urls: ['other.example'] });
    Vault.getField(item, 'apiKey').value = key;
    await VaultAccounts.addItem(item, await VaultKeys.getKey());
  }, KEY);
  const site = await open(context, KEY_PAGE, '/keys');
  const frame = await ui(site, 'apikey');
  await press(frame.locator('.otpilot-apikey-save'));
  await expect(frame.locator('.otpilot-apikey-exists')).toHaveText('Already saved in OTPilot');
});

for (const [answer, note] of [['link', 'That login changed. Pick again.'], ['replace', 'That API key changed. Pick again.']]) {
  test(`a save refused for its ${answer} says so and draws the card again`, async ({ context, extensionId }) => {
    await vaultWith(context, extensionId, []);
    await worker(context).evaluate(answer => { addApiKey = async () => ({ ok: false, [answer]: true }); }, answer);
    const site = await open(context, KEY_PAGE, '/keys');
    const frame = await ui(site, 'apikey');
    await press(frame.locator('.otpilot-apikey-save'));
    await expect(frame.locator('.otpilot-apikey-note')).toHaveText(note);
  });
}

// ── Security questions ───────────────────────────────────────────────────

test('the answer filled is for the question asked at the click', async ({ context, extensionId }) => {
  const q = (id, label, value) => ({ id, label, value, kind: 'hidden', format: 'question', section: 'Security questions', custom: true });
  await vaultWith(context, extensionId, [{ name: 'Portal', email: 'dana@acme.example', secret: '', urls: 'acme.example', password: 'x',
    customFields: [q('q1', 'What is your favorite color?', 'blue'), q('q2', 'What is your favorite animal?', 'otter')] }]);
  const site = await open(context, '<label for=a>What is your favorite color?</label> <input id=a name=answer type=text>', '/q');
  await site.focus('#a');
  const frame = await ui(site, 'dropdown');
  await expect(frame.locator('.otpilot-answer-choice')).toBeVisible();
  await site.evaluate(() => { document.querySelector('label').textContent = 'What is your favorite animal?'; });
  await press(frame.locator('.otpilot-answer-choice'));
  // Never the old answer; the new one waits for another click.
  await expect(frame.locator('.warn')).toHaveText('This changed. Pick again.');
  await expect(site.locator('#a')).toHaveValue('');
  await press(frame.locator('.otpilot-answer-choice'));
  await expect(site.locator('#a')).toHaveValue('otter');
});

test('filled from the popup, the card asking for the code closes', async ({ context, extensionId }) => {
  const popup = await vaultWith(context, extensionId, [first], { autoSubmit: false });
  await popup.evaluate(() => VaultLock.lock());
  const site = await open(context, OTP);
  await expect(site.locator('#otpilot-lock')).toHaveCount(1);
  await popup.evaluate(p => VaultLock.unlock(p), TEST_PASSWORD);
  await popup.evaluate(async () => {
    const [tab] = await chrome.tabs.query({ url: 'https://acme.example/*' });
    await chrome.tabs.sendMessage(tab.id, { action: 'fill', auto: true });
  });
  await expect(otp(site)).toHaveValue(/^\d{6}$/);
  await stays(site, '#otpilot-picker, #otpilot-lock');
});

test('the longest generated password leaves Use in sight', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId, [], { generatorOptions: { length: 64 } });
  const site = await open(context, '<form><input name=email><input name=pw type=password autocomplete=new-password><button>Sign up</button></form>', '/signup');
  await site.locator('input[name=pw]').focus();
  const frame = await ui(site, 'generate');
  await expect(frame.locator('.otpilot-gen-value')).toHaveText(/^.{64}$/);
  await expect(frame.locator('.otpilot-gen-use')).toHaveAttribute('data-armed', '1');
});
