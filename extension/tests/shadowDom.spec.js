import { fileURLToPath } from 'url';
import { press, ui, confirmFrom } from './pageUi.js';
import { test, expect, seedUnlocked, seedLocked, waitForVault, writeAccounts, TEST_SECRET } from './fixtures.js';

// Sign-ins inside open shadow roots (xStation's <xs6-login>): everything a
// plain form gets. Playwright's selectors reach open roots too.

const SITE = 'http://localhost:8765/test/shadow.html';
const at = v => `${SITE}?v=${v}`;
const login = { name: 'Broker', email: 'ana@acme.io', secret: '', urls: 'localhost', password: 's3cret-pass!' };

async function vaultWith(context, extensionId, accounts, prefs = {}) {
  const popup = await context.newPage();
  await popup.goto(`chrome-extension://${extensionId}/popup.html`);
  await popup.evaluate(() => Promise.all([chrome.storage.local.clear(), chrome.storage.session.clear()]));
  await seedUnlocked(popup, { accounts: [], ...prefs });
  await popup.reload();
  await waitForVault(popup);
  if (accounts.length) await writeAccounts(popup, accounts);
  return popup;
}
const saved = popup => popup.evaluate(async () =>
  (await VaultStore.readAll(await VaultKeys.getKey())).items
    .filter(i => i.type === 'login')
    .map(i => ({ username: Vault.getValue(i, 'username'), password: Vault.getValue(i, 'password') })));

const open = async (context, v) => {
  const site = await context.newPage();
  await site.goto(at(v));
  return site;
};
const user = site => site.locator('input[autocomplete="username"]');
const pass = site => site.locator('input[type="password"]');
const sent = site => site.evaluate(() => window.__sent);
const badge = site => site.locator('.otpilot-field-badge[data-kind="login"]');
const offer = async site => (await ui(site, 'offer')).locator('.otpilot-login-choice');

for (const [v, what] of [['xtb', 'the whole form in one root'], ['nested', 'roots inside roots'],
  ['late', 'a component that appears after load'], ['attach', 'a shadow root attached later, with no DOM change']]) {
  test(`${what}: badges, the offer, and the pick fills and submits`, async ({ context, extensionId }) => {
    await vaultWith(context, extensionId, [login]);
    const site = await open(context, v);
    await expect(badge(site)).toHaveCount(2, { timeout: 15_000 });
    await expect(await offer(site)).toContainText('Broker');
    await expect(pass(site)).toHaveValue('');
    await press(await offer(site));
    await expect.poll(() => sent(site)).toEqual([['ana@acme.io', 's3cret-pass!']]);
  });
}

test('the badge sits inside its field, and its dropdown opens moving between two fields of one root', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId, [{ ...login, autoLogin: false }]);
  const site = await open(context, 'xtb');
  await expect(badge(site)).toHaveCount(2);
  const field = await pass(site).boundingBox();
  await expect(async () => {
    const b = await badge(site).nth(1).boundingBox();
    expect(b.x).toBeGreaterThan(field.x);
    expect(b.x + b.width).toBeLessThanOrEqual(field.x + field.width);
    expect(b.y).toBeGreaterThanOrEqual(field.y);
  }).toPass();
  const drop = site.locator('#otpilot-login-dropdown');
  await user(site).click();
  await expect(drop).toBeVisible();
  await site.keyboard.press('Escape');
  await expect(drop).toHaveCount(0);
  // Focus from one field of the root to the other: document listeners don't
  // hear that focusin.
  await pass(site).focus();
  await expect(drop).toBeVisible();
  // A click elsewhere closes it.
  await site.locator('h1').click();
  await expect(drop).toHaveCount(0);
});

test('a shadow root attached to a plain element long after load is found when the user gets to it', async ({ context, extensionId }) => {
  test.slow();
  await vaultWith(context, extensionId, [{ ...login, autoLogin: false }]);
  const site = await open(context, 'attach-div');
  await site.waitForFunction(() => window.__attached, null, { timeout: 20_000 });
  await user(site).click();
  await expect((await ui(site, 'dropdown')).locator('body')).toContainText('Broker');
});

test('a locked vault offers to unlock and fill', async ({ context, extensionId }) => {
  const popup = await vaultWith(context, extensionId, [login]);
  await seedLocked(popup);
  const site = await open(context, 'xtb');
  await expect((await ui(site, 'offer')).locator('.otpilot-login-unlock')).toBeVisible();
});

test('fields the framework replaces get their badges and fill again', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId, [{ ...login, autoLogin: false }]);
  const site = await open(context, 'replaced');
  await expect(site.locator('input[data-replaced]')).toBeVisible();
  await expect(badge(site)).toHaveCount(2);
  await expect(async () => { // the old fields' badges go after a debounce
    await badge(site).first().click();
    await press((await ui(site, 'dropdown')).locator('.otpilot-login-choice'));
  }).toPass();
  await expect(user(site)).toHaveValue('ana@acme.io');
  await expect(pass(site)).toHaveValue('s3cret-pass!');
});

test('a modal <dialog> inside a root: the badge and dropdown work above it', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId, [{ ...login, autoLogin: false }]);
  const site = await open(context, 'modal');
  await expect(badge(site)).toHaveCount(2);
  await badge(site).first().click();
  await press((await ui(site, 'dropdown')).locator('.otpilot-login-choice'));
  await expect(pass(site)).toHaveValue('s3cret-pass!');
});

for (const [v, how] of [['xtb', 'click'], ['xtb', 'Enter'], ['nested', 'click']]) {
  test(`a sign-in typed in the ${v} form and sent with ${how} is offered and saved`, async ({ context, extensionId }) => {
    const popup = await vaultWith(context, extensionId, []);
    const site = await open(context, v);
    await user(site).fill('new@acme.io');
    await pass(site).fill('typed-pass-1');
    // No implicit submission inside a component: the page's own.
    if (how === 'click') await site.getByRole('button', { name: /^(Login|Sign in)$/ }).click();
    else {
      await pass(site).press('Enter');
      await site.evaluate(() => document.getElementById('host').replaceChildren());
    }
    await press((await ui(site, 'save')).locator('.otpilot-save-confirm'));
    await expect.poll(() => saved(popup)).toEqual([{ username: 'new@acme.io', password: 'typed-pass-1' }]);
  });
}

test('a changed password is offered as an update', async ({ context, extensionId }) => {
  const popup = await vaultWith(context, extensionId, [{ ...login, autofill: false }]);
  const site = await open(context, 'xtb');
  await user(site).fill('ana@acme.io');
  await pass(site).fill('rotated-pass-2');
  await site.locator('button[type="submit"]').click();
  await expect((await ui(site, 'save')).locator('body')).toContainText('Update');
  await press((await ui(site, 'save')).locator('.otpilot-save-confirm'));
  await expect.poll(() => saved(popup)).toEqual([{ username: 'ana@acme.io', password: 'rotated-pass-2' }]);
});

test('two steps: the username, then the password on the component that replaces it', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId, [login]);
  const site = await open(context, 'twostep');
  await press(await offer(site));
  await expect.poll(() => sent(site)).toEqual([['ana@acme.io']]);
  await expect(pass(site)).toBeVisible();
  // The password step's own offer.
  await press((await offer(site)).first());
  await expect.poll(() => sent(site)).toEqual([['ana@acme.io'], ['s3cret-pass!']]);
});

test('two steps typed by hand are saved with the username', async ({ context, extensionId }) => {
  const popup = await vaultWith(context, extensionId, []);
  const site = await open(context, 'twostep');
  await user(site).fill('new@acme.io');
  await site.locator('button', { hasText: 'Next' }).click();
  await pass(site).fill('typed-pass-1');
  await site.locator('button', { hasText: 'Sign in' }).click();
  await press((await ui(site, 'save')).locator('.otpilot-save-confirm'));
  await expect.poll(() => saved(popup)).toEqual([{ username: 'new@acme.io', password: 'typed-pass-1' }]);
});

test('a 2FA code field in a root is filled and submitted', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId, [{ name: 'Code', email: '', secret: TEST_SECRET, urls: 'localhost' }]);
  const site = await open(context, '2fa');
  await expect.poll(async () => (await sent(site))[0]?.[0] || '', { timeout: 10_000 }).toMatch(/^\d{6}$/);
});

test('sign-up in a root: a generated password for both fields, then the save offer', async ({ context, extensionId }) => {
  const popup = await vaultWith(context, extensionId, []);
  const site = await open(context, 'signup');
  await expect(site.locator('.otpilot-field-badge[data-kind="generate"]')).toHaveCount(2);
  await user(site).fill('new@acme.io');
  await pass(site).first().click();
  await press((await ui(site, 'generate')).locator('.otpilot-gen-use'));
  await expect(pass(site).first()).toHaveValue(/.{8,}/);
  const value = await pass(site).first().inputValue();
  await expect(pass(site).nth(1)).toHaveValue(value);
  await site.locator('button', { hasText: 'Create account' }).click();
  await press((await ui(site, 'save')).locator('.otpilot-save-confirm'));
  await expect.poll(() => saved(popup)).toEqual([{ username: 'new@acme.io', password: value }]);
});

test("the popup's Fill Page fills a form in a root", async ({ context, extensionId }) => {
  const popup = await vaultWith(context, extensionId, [{ ...login, autofill: false, autoLogin: false }]);
  const site = await open(context, 'xtb');
  await expect(badge(site)).toHaveCount(2);
  const res = await popup.evaluate(async url => {
    const [a] = await VaultAccounts.load(await VaultKeys.getKey());
    const tab = (await chrome.tabs.query({})).find(t => t.url === url);
    await chrome.runtime.sendMessage({ action: 'vaultAllowFill', tabId: tab.id, id: a._id });
    return chrome.tabs.sendMessage(tab.id, { action: 'fillSignIn', id: a._id }, { frameId: 0 });
  }, at('xtb'));
  expect(res).toEqual({ ok: true, msg: expect.stringMatching(/^Filled username and password on \S+$/) });
  await expect(pass(site)).toHaveValue('s3cret-pass!');
});

test('"Open & sign in" and "Sign in when a sign-in page loads" sign in through a root', async ({ context, extensionId }) => {
  const popup = await vaultWith(context, extensionId, [{ ...login, urls: 'localhost:8765/test/shadow.html' }]);
  const opened = context.waitForEvent('page');
  await popup.evaluate(async () => {
    const [a] = await VaultAccounts.load(await VaultKeys.getKey());
    chrome.runtime.sendMessage({ action: 'vaultLaunch', id: a._id });
  });
  const launched = await opened;
  await launched.waitForURL(/shadow\.html/);
  await launched.waitForLoadState();
  await expect.poll(() => launched.evaluate(() => window.__sent)).toEqual([['ana@acme.io', 's3cret-pass!']]);

  await popup.evaluate(() => chrome.storage.local.set({ autoSignInOnLoad: true }));
  const site = await open(context, 'xtb');
  await expect.poll(() => sent(site)).toEqual([['ana@acme.io', 's3cret-pass!']]);
});

test('inside a same-site frame too', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId, [{ ...login, urls: 'otp.localhost', autoLogin: false }]);
  const site = await context.newPage();
  const frameUrl = 'http://id.otp.localhost:8765/test/shadow.html?v=xtb';
  await site.goto(`http://app.otp.localhost:8765/test/frame-top.html?frame=${encodeURIComponent(frameUrl)}`);
  const frame = site.frameLocator('#signin');
  await confirmFrom(context, (await ui(site, 'offer')).locator('.otpilot-login-choice'));
  await expect(frame.locator('input[type="password"]')).toHaveValue('s3cret-pass!');
});

test('a search box and a newsletter in a root get nothing', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId, [login]);
  const site = await open(context, 'neg-search');
  await site.locator('input[type="email"]').click();
  await site.waitForTimeout(1500);
  await expect(site.locator('.otpilot-field-badge, #otpilot-login-fill, #otpilot-login-dropdown')).toHaveCount(0);
});

test("another component's fields are never this sign-in's username", async ({ context, extensionId }) => {
  await vaultWith(context, extensionId, [{ ...login, autoLogin: false }]);
  const site = await open(context, 'neg-two');
  await press(await offer(site));
  await expect(pass(site)).toHaveValue('s3cret-pass!');
  await expect(badge(site)).toHaveCount(1);
  await expect(site.locator('input[name="contact_email"]')).toHaveValue('');
});

test('hidden fields in a root are never offered or filled', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId, [login]);
  const site = await open(context, 'neg-hidden');
  await site.waitForTimeout(1500);
  await expect(site.locator('.otpilot-field-badge, #otpilot-login-fill')).toHaveCount(0);
});

test("XTB's hidden help-widget email is left alone", async ({ context, extensionId }) => {
  await vaultWith(context, extensionId, [{ ...login, autoLogin: false }]);
  const site = await open(context, 'xtb');
  await press(await offer(site));
  await expect(pass(site)).toHaveValue('s3cret-pass!');
  await expect(site.locator('input[type="email"]')).toHaveValue('');
});

test('a host no login covers gets no offer in a root', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId, [{ ...login, urls: 'example.com' }]);
  const site = await open(context, 'xtb');
  await site.waitForTimeout(1500);
  await expect(site.locator('#otpilot-login-fill')).toHaveCount(0);
  await user(site).click();
  await site.waitForTimeout(500);
  await expect(site.locator('#otpilot-login-dropdown')).toHaveCount(0);
});

for (const [at_, order] of [[0, 'the first'], [1, 'the second']]) {
  for (const how of ['click', 'Enter']) {
    test(`two sign-ins without forms: ${how} on ${order} captures its values only`, async ({ context, extensionId }) => {
      const popup = await vaultWith(context, extensionId, []);
      const site = await open(context, 'two-halves');
      for (const i of [0, 1]) {
        await user(site).nth(i).fill(`user${i}@acme.io`);
        await pass(site).nth(i).fill(`typed-pass-${i}`);
      }
      if (how === 'click') await site.getByRole('button', { name: 'Sign in' }).nth(at_).click();
      else await pass(site).nth(at_).press('Enter');
      await site.evaluate(() => document.getElementById('host').replaceChildren());
      await press((await ui(site, 'save')).locator('.otpilot-save-confirm'));
      await expect.poll(() => saved(popup)).toEqual([{ username: `user${at_}@acme.io`, password: `typed-pass-${at_}` }]);
    });
  }
}

// OTPilot's UI inside a page's <form><dialog>: it never sends the form.
const ourButtons = site => site.locator('[data-otpilot-ui] button, button[data-otpilot-ui]')
  .evaluateAll(els => els.filter(b => b.type !== 'button').map(b => b.outerHTML.slice(0, 80)));
for (const autoLogin of [false, true]) {
  test(`a form around a modal dialog: a pick sends it ${autoLogin ? 'exactly once' : 'not at all'}`, async ({ context, extensionId }) => {
    await vaultWith(context, extensionId, [{ ...login, autoLogin }]);
    const site = await open(context, 'form-dialog');
    await expect(badge(site)).toHaveCount(2);
    await badge(site).first().click();
    const drop = site.locator('#otpilot-login-dropdown');
    expect(await drop.evaluate(el => !!el.closest('dialog') && !!el.closest('form'))).toBe(true);
    expect(await ourButtons(site)).toEqual([]);
    // Closing it is no submit either.
    await (await ui(site, 'dropdown')).locator('.otpilot-overlay-close').click();
    expect(await sent(site)).toEqual([]);
    await badge(site).first().click();
    await press((await ui(site, 'dropdown')).locator('.otpilot-login-choice'));
    await expect(pass(site)).toHaveValue('s3cret-pass!');
    await site.waitForTimeout(1500);
    expect(await sent(site)).toEqual(autoLogin ? [['ana@acme.io', 's3cret-pass!']] : []);
  });
}

test('picking a security answer in a dialog never sends its form', async ({ context, extensionId }) => {
  const question = "What was your first pet's name?";
  await vaultWith(context, extensionId, [{ ...login,
    customFields: [{ id: 'q1', label: question, value: 'Rex', kind: 'hidden', format: 'question', custom: true }] }]);
  const site = await open(context, 'question-dialog');
  await site.locator('.otpilot-field-badge[data-kind="answer"]').click();
  await press((await ui(site, 'dropdown')).locator('.otpilot-answer-choice'));
  await expect(site.locator('input[name="answer"]')).toHaveValue('Rex');
  await site.waitForTimeout(1000);
  expect(await sent(site)).toEqual([]);
});

test("a light-DOM form around a modal dialog: OTPilot's buttons never send it", async ({ context, extensionId }) => {
  const popup = await vaultWith(context, extensionId, [{ ...login, autoLogin: false }]);
  const site = await open(context, 'light-dialog');
  await expect(badge(site)).toHaveCount(2);
  expect(await ourButtons(site)).toEqual([]);
  await popup.evaluate(async url => {
    const [a] = await VaultAccounts.load(await VaultKeys.getKey());
    const tab = (await chrome.tabs.query({})).find(t => t.url === url);
    await chrome.runtime.sendMessage({ action: 'vaultAllowFill', tabId: tab.id, id: a._id });
    await chrome.tabs.sendMessage(tab.id, { action: 'fillSignIn', id: a._id }, { frameId: 0 });
  }, at('light-dialog'));
  await expect(pass(site)).toHaveValue('s3cret-pass!');
  await site.waitForTimeout(1000);
  expect(await sent(site)).toEqual([]);
});

// The discovery's work per turn is one budget however many roots it is in.
test('discovery takes its turns across many roots', async ({ context }) => {
  const page = await context.newPage();
  await page.goto('http://localhost:8765/test/blank.html');
  await page.evaluate(() => {
    for (let i = 0; i < 100; i++) {
      const host = document.body.appendChild(document.createElement('div'));
      const root = host.attachShadow({ mode: 'open' });
      root.innerHTML = '<i></i>'.repeat(600);
      // Only found by looking at this root's content.
      root.appendChild(document.createElement('div')).attachShadow({ mode: 'open' }).innerHTML = '<b></b>';
    }
  });
  await page.addScriptTag({ path: fileURLToPath(new URL('../shadowDom.js', import.meta.url)) });
  const now = await page.evaluate(() => OtpDom.trees().flatMap(t => [...t.querySelectorAll('b')]).length);
  expect(now).toBeLessThan(40); // 20,000 elements: some 33 roots of 601
  await expect.poll(() => page.evaluate(() => OtpDom.trees().flatMap(t => [...t.querySelectorAll('b')]).length)).toBe(100);
});

test("a component's inner form button is never the outer form's", async ({ context, extensionId }) => {
  await vaultWith(context, extensionId, [login]);
  const site = await open(context, 'inner-form');
  await press(await offer(site));
  await expect.poll(() => sent(site)).toEqual(['outer']);
  await site.waitForTimeout(800);
  expect(await sent(site)).toEqual(['outer']);
});

test("a submit event on something that is no form is still captured", async ({ context, extensionId }) => {
  const popup = await vaultWith(context, extensionId, []);
  const site = await open(context, 'custom-submit');
  await user(site).fill('new@acme.io');
  await pass(site).fill('typed-pass-1');
  await site.locator('a', { hasText: 'Go' }).click();
  await press((await ui(site, 'save')).locator('.otpilot-save-confirm'));
  await expect.poll(() => saved(popup)).toEqual([{ username: 'new@acme.io', password: 'typed-pass-1' }]);
});

test('one delivery of many subtrees takes one turn of work, not one each', async ({ context }) => {
  const page = await context.newPage();
  await page.goto('http://localhost:8765/test/blank.html');
  await page.addScriptTag({ path: fileURLToPath(new URL('../shadowDom.js', import.meta.url)) });
  const now = await page.evaluate(async () => {
    globalThis.chrome = { runtime: { id: 'test' } };
    OtpDom.start();
    for (let i = 0; i < 100; i++) {
      const host = document.createElement('div');
      const root = host.attachShadow({ mode: 'open' });
      root.innerHTML = '<i></i>'.repeat(600);
      root.appendChild(document.createElement('div')).attachShadow({ mode: 'open' }).innerHTML = '<b></b>';
      document.body.appendChild(host);
    }
    await Promise.resolve(); // the observer's delivery, before any timer
    return OtpDom.trees().flatMap(t => [...t.querySelectorAll('b')]).length;
  });
  expect(now).toBeLessThan(40);
  await expect.poll(() => page.evaluate(() => OtpDom.trees().flatMap(t => [...t.querySelectorAll('b')]).length)).toBe(100);
});

// ── Each tree is its own: nothing is paired or searched across them ─────────

const pending = popup => popup.evaluate(async () => Object.entries(await chrome.storage.session.get(null))
  .filter(([k]) => k.startsWith('pendingLogin:') || k.startsWith('pendingUsername:')).map(([, v]) => v));

// Username and password each in its own component: not supported. Each field
// fills alone from its badge, and nothing typed is put together.
for (const v of ['split', 'split-noform', 'two-panels']) {
  test(`${v}: fields in separate components are never filled or captured together`, async ({ context, extensionId }) => {
    const popup = await vaultWith(context, extensionId, [login]);
    const site = await open(context, v);
    await expect(badge(site)).toHaveCount(2);
    await expect(site.locator('#otpilot-login-fill')).toHaveCount(0);
    await badge(site).nth(1).click();
    await press((await ui(site, 'dropdown')).locator('.otpilot-login-choice'));
    await expect(pass(site)).toHaveValue('s3cret-pass!');
    await expect(user(site)).toHaveValue('');
    await site.waitForTimeout(800);
    expect(await sent(site)).toEqual([]);
    await user(site).fill('someone@else.example');
    await pass(site).fill('typed-pass-1');
    await site.getByRole('button', { name: 'Sign in', exact: true }).click();
    await site.waitForTimeout(800);
    expect(await pending(popup)).toEqual([]);
  });
}

test('two sign-ins in two roots: no offer on its own, each badge fills its own', async ({ context, extensionId }) => {
  const popup = await vaultWith(context, extensionId, [{ ...login, autoLogin: false }]);
  const site = await open(context, 'two-halves');
  await expect(badge(site)).toHaveCount(4);
  await expect(site.locator('#otpilot-login-fill')).toHaveCount(0);
  // Fill Page can't tell which: it says so and fills neither.
  const res = await popup.evaluate(async url => {
    const [a] = await VaultAccounts.load(await VaultKeys.getKey());
    const tab = (await chrome.tabs.query({})).find(t => t.url === url);
    await chrome.runtime.sendMessage({ action: 'vaultAllowFill', tabId: tab.id, id: a._id });
    return chrome.tabs.sendMessage(tab.id, { action: 'fillSignIn', id: a._id }, { frameId: 0 });
  }, at('two-halves'));
  expect(res.ok).toBe(false);
  expect(res.msg).toContain('More than one sign-in form');
  await expect(pass(site).nth(0)).toHaveValue('');
  await expect(pass(site).nth(1)).toHaveValue('');
  await badge(site).nth(3).click();
  await press((await ui(site, 'dropdown')).locator('.otpilot-login-choice'));
  await expect(pass(site).nth(1)).toHaveValue('s3cret-pass!');
  await expect(user(site).nth(1)).toHaveValue('ana@acme.io');
  await expect(pass(site).nth(0)).toHaveValue('');
  await expect(user(site).nth(0)).toHaveValue('');
});

test('two sign-ins in two roots: "Sign in when a page loads" does nothing and says so', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId, [login], { autoSignInOnLoad: true });
  const site = await open(context, 'two-halves');
  await expect(site.getByText('More than one sign-in form here')).toBeVisible();
  await site.waitForTimeout(800);
  expect(await sent(site)).toEqual([]);
  await expect(pass(site).nth(0)).toHaveValue('');
});

test("the document's own sign-in comes first", async ({ context, extensionId }) => {
  await vaultWith(context, extensionId, [login]);
  const site = await open(context, 'page-and-root');
  // Each tree has its badges; the page's offer is the document's.
  await expect(badge(site)).toHaveCount(4);
  await press(await offer(site));
  await expect.poll(() => sent(site)).toEqual([['ana@acme.io', 's3cret-pass!']]);
  await expect(pass(site).nth(1)).toHaveValue('');
  await badge(site).nth(3).click();
  await press((await ui(site, 'dropdown')).locator('.otpilot-login-choice'));
  await expect(pass(site).nth(1)).toHaveValue('s3cret-pass!');
});

test("a component's own sign-in form does not turn a registration into a sign-in", async ({ context, extensionId }) => {
  await vaultWith(context, extensionId, [login]);
  const site = await open(context, 'signup-help');
  await expect(site.locator('.otpilot-field-badge[data-kind="generate"]')).toHaveCount(1);
  await expect(site.locator('#otpilot-login-fill')).toHaveCount(0);
});

test("a registration with another form's component inside: nothing of it is filled or captured", async ({ context, extensionId }) => {
  const popup = await vaultWith(context, extensionId, []);
  const site = await open(context, 'signup-foreign');
  const own = site.locator('input[name="pw"]');
  await site.locator('input[name="email"]').fill('new@acme.io');
  await own.click();
  await press((await ui(site, 'generate')).locator('.otpilot-gen-use'));
  await expect(own).toHaveValue(/.{8,}/);
  const value = await own.inputValue();
  await expect(site.locator('input[name="pw2"]')).toHaveValue(value);
  await expect(site.locator('input[name="other_pw"]')).toHaveValue('foreign-pass');
  await site.getByRole('button', { name: 'Create account' }).click();
  await press((await ui(site, 'save')).locator('.otpilot-save-confirm'));
  await expect.poll(() => saved(popup)).toEqual([{ username: 'new@acme.io', password: value }]);
});

test('two independent code widgets: neither is filled', async ({ context, extensionId }) => {
  const popup = await vaultWith(context, extensionId, [{ name: 'Code', email: '', secret: TEST_SECRET, urls: 'localhost' }]);
  const site = await open(context, 'two-codes');
  await site.waitForTimeout(2000);
  expect(await sent(site)).toEqual([]);
  for (const i of [0, 1]) await expect(site.locator('input[name="otp"]').nth(i)).toHaveValue('');
  const res = await popup.evaluate(async url => {
    const tab = (await chrome.tabs.query({})).find(t => t.url === url);
    return chrome.tabs.sendMessage(tab.id, { action: 'fill', accountIndex: 0 }, { frameId: 0 });
  }, at('two-codes'));
  expect(res).toEqual({ ok: false, msg: 'More than one code field here: none was filled' });
});

// A username typed in one component is not the password's typed in another.
test('Enter in two components never saves one with the other', async ({ context, extensionId }) => {
  const popup = await vaultWith(context, extensionId, []);
  const site = await open(context, 'split-noform');
  await user(site).fill('someone@else.example');
  await user(site).press('Enter');
  await expect.poll(async () => JSON.stringify(await pending(popup))).toContain('someone@else.example');
  await pass(site).fill('typed-pass-1');
  await pass(site).press('Enter');
  await expect.poll(async () => (await pending(popup)).some(p => p.password === 'typed-pass-1')).toBe(true);
  expect((await pending(popup)).find(p => p.password === 'typed-pass-1').username).toBe('');
});

test('two steps with Enter, the username component replaced by the password one: saved together', async ({ context, extensionId }) => {
  const popup = await vaultWith(context, extensionId, []);
  const site = await open(context, 'twostep');
  await user(site).fill('new@acme.io');
  await user(site).press('Enter');
  await pass(site).fill('typed-pass-1');
  await pass(site).press('Enter');
  await press((await ui(site, 'save')).locator('.otpilot-save-confirm'));
  await expect.poll(() => saved(popup)).toEqual([{ username: 'new@acme.io', password: 'typed-pass-1' }]);
});

// An emailed code arrives later: it goes in only while one field is the choice.
async function emailedCode(context) {
  const [worker] = context.serviceWorkers();
  await worker.evaluate(() => {
    gmailFeedCode = async () => null;
    globalThis.__asked = 0;
    scanWebmailTab = () => new Promise(res => { globalThis.__asked++; globalThis.__give = res; });
  });
  return {
    asked: () => worker.evaluate(() => globalThis.__asked),
    give: (code = '482913') => worker.evaluate(c => globalThis.__give([{ code: c, from: 'no-reply@localhost', where: 'row' }]), code),
  };
}
for (const second of [false, true]) {
  test(`an emailed code arriving late is ${second ? 'dropped once a second code field shows' : 'filled into the one field'}`, async ({ context, extensionId }) => {
    await vaultWith(context, extensionId, []);
    const mail = await emailedCode(context);
    const site = await open(context, '2fa');
    await expect.poll(mail.asked).toBeGreaterThan(0);
    if (second) await site.evaluate(() => document.getElementById('host').appendChild(document.createElement('x-code')));
    await site.waitForTimeout(500);
    await mail.give();
    const fields = site.locator('input[name="otp"]');
    if (!second) { await expect(fields).toHaveValue('482913'); return; }
    // Not lost: shown to the user.
    await expect(site.getByText('Email code: open OTPilot to copy it')).toBeVisible();
    await expect.poll(() => kept(context)).toEqual(['482913']);
    await site.waitForTimeout(4500); // and no later round fills it either
    for (const i of [0, 1]) await expect(fields.nth(i)).toHaveValue('');
  });
}

test("two code fields and a sign-in: the popup's Fill Page fills neither, for an own or a shared code", async ({ context, extensionId }) => {
  const popup = await vaultWith(context, extensionId, [{ ...login, secret: TEST_SECRET, autofill: false }]);
  const site = await open(context, 'two-codes-login');
  await expect(badge(site)).toHaveCount(2);
  for (const message of [{ action: 'fill', accountIndex: 0 }, { action: 'fillWith', id: 'shared-login' }]) {
    const res = await popup.evaluate(async ([url, msg]) => {
      const tab = (await chrome.tabs.query({})).find(t => t.url === url);
      return chrome.tabs.sendMessage(tab.id, msg, { frameId: 0 });
    }, [at('two-codes-login'), message]);
    // No `noField`: the popup stops here instead of filling the sign-in.
    expect(res).toEqual({ ok: false, msg: 'More than one code field here: none was filled' });
  }
  await site.waitForTimeout(800);
  for (const i of [0, 1]) await expect(site.locator('input[name="otp"]').nth(i)).toHaveValue('');
  await expect(pass(site)).toHaveValue('');
  expect(await sent(site)).toEqual([]);
});

// The codes waiting in OTPilot's popup.
const kept = context => context.serviceWorkers()[0].evaluate(async () =>
  Object.values((await chrome.storage.session.get('webmailOffers')).webmailOffers ?? {}).map(o => o.code));

// The page redraws its code field while the email is on its way.
const redraw = (site, whole) => site.evaluate(whole => {
  const host = document.getElementById('host');
  const own = host.querySelector('input[name="otp"]');
  if (own) { own.replaceWith(own.cloneNode()); return; }
  if (whole) { host.firstElementChild.replaceWith(document.createElement('x-code')); return; }
  const input = host.firstElementChild.shadowRoot.querySelector('input');
  input.replaceWith(input.cloneNode());
}, whole);
for (const [v, whole, what] of [['light-code', false, 'a field of the page, no roots'], ['2fa', false, 'a field replaced inside its root'],
  ['2fa', true, 'a component replaced by another']]) {
  test(`an emailed code follows ${what}`, async ({ context, extensionId }) => {
    await vaultWith(context, extensionId, []);
    const mail = await emailedCode(context);
    const site = await open(context, v);
    await expect.poll(mail.asked).toBeGreaterThan(0);
    await redraw(site, whole);
    await site.waitForTimeout(500);
    await mail.give();
    await expect(site.locator('input[name="otp"]')).toHaveValue('482913');
  });
}

test('an emailed code whose field went away is shown, not lost', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId, []);
  const mail = await emailedCode(context);
  const site = await open(context, '2fa');
  await expect.poll(mail.asked).toBeGreaterThan(0);
  await site.evaluate(() => document.getElementById('host').replaceChildren());
  await mail.give();
  await expect(site.getByText('Email code: open OTPilot to copy it')).toBeVisible();
  await expect.poll(() => kept(context)).toEqual(['482913']);
});

test('the banner says the field went away, and keeps the code', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId, [], { emailAutoFill: false });
  const mail = await emailedCode(context);
  const site = await open(context, '2fa');
  await expect.poll(mail.asked).toBeGreaterThan(0);
  await mail.give();
  const banner = (await ui(site, 'email')).locator('body');
  await expect(banner).toContainText('Email code ready');
  await site.evaluate(() => document.getElementById('host').replaceChildren());
  await press((await ui(site, 'email')).locator('.otpilot-fill-btn'));
  await expect(site.getByText('The code field went away')).toBeVisible();
  await expect(banner).toContainText('Email code ready');
});

test('a hidden code field only skips rounds: the code still arrives', async ({ context, extensionId }) => {
  test.slow();
  await vaultWith(context, extensionId, []);
  const mail = await emailedCode(context);
  const site = await open(context, '2fa');
  await expect.poll(mail.asked).toBe(1);
  await mail.give(null);
  const hide = hidden => site.evaluate(h => { document.getElementById('host').style.display = h ? 'none' : ''; }, hidden);
  await hide(true);
  await site.waitForTimeout(7000);
  const asked = await mail.asked();
  await hide(false);
  await expect.poll(mail.asked, { timeout: 10_000 }).toBeGreaterThan(asked);
  await mail.give();
  await expect(site.locator('input[name="otp"]')).toHaveValue('482913');
});

test('a text node that changes and leaves at once breaks nothing', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId, [login]);
  const site = await context.newPage();
  const errors = [];
  const cdp = await context.newCDPSession(site);
  cdp.on('Runtime.exceptionThrown', e => errors.push(e.exceptionDetails.exception?.description));
  await cdp.send('Runtime.enable');
  await site.goto(at('xtb'));
  await expect(badge(site)).toHaveCount(2);
  await site.evaluate(() => {
    const text = document.body.appendChild(document.createTextNode('a'));
    text.data = 'b';
    text.remove();
  });
  await site.waitForTimeout(800);
  expect(errors).toEqual([]);
});
