import { test, expect, seedUnlocked, waitForVault, writeAccounts, TEST_PASSWORD, TEST_SECRET, UNLOCK_MS } from './fixtures.js';
import { expect as pwExpect } from '@playwright/test';

// Unlocks in the in-page frame, then waits for `done`. On a busy CI runner a
// click sometimes never reaches the frame's handler (the button stays as it
// was: no "Verifying…", no error): only then are the password and click
// tried again. Once a click started the unlock (the button disabled, or the
// frame already gone), it's waited for, up to UNLOCK_MS.
async function unlockThen(frame, done) {
  for (let i = 0; i < 3; i++) {
    await pwExpect(frame.locator('body')).toHaveAttribute('data-ready', '1');
    await frame.locator('#pw').fill(TEST_PASSWORD);
    await frame.locator('#unlock').click();
    const started = await frame.locator('#unlock').evaluate(b => b.disabled, null, { timeout: 1000 }).catch(() => true);
    if (started) break;
  }
  await pwExpect(done).toPass({ timeout: UNLOCK_MS });
}

// In-page sign-in form fill (forms.js + background vaultLoginsForPage /
// vaultFillLogin).

const SITE = 'http://localhost:8765/test';

async function vaultWith(context, extensionId, accounts) {
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/popup.html`);
  await page.evaluate(() => Promise.all([chrome.storage.local.clear(), chrome.storage.session.clear()]));
  await seedUnlocked(page, { accounts: [] });
  await page.reload();
  await waitForVault(page);
  await writeAccounts(page, accounts);
  return page;
}

const github = { name: 'GitHub', email: 'me@example.com', secret: '', urls: 'localhost', password: 'hunter2!' };

test('a matching login is offered and filled only on click', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId, [github]);
  const site = await context.newPage();
  await site.goto(`${SITE}/login.html`);

  const overlay = site.locator('#otpilot-login-fill');
  await expect(overlay).toBeVisible();
  await expect(overlay.locator('.otpilot-login-choice')).toHaveCount(1);
  await expect(overlay).toContainText('GitHub');
  await expect(overlay).toContainText('me@example.com');
  // Nothing is filled until the user picks the login, and the page's DOM
  // holds no password before that.
  await expect(site.locator('input[name="password"]')).toHaveValue('');
  expect(await site.content()).not.toContain('hunter2!');

  await overlay.locator('.otpilot-login-choice').click();
  await expect(site.locator('input[name="email"]')).toHaveValue('me@example.com');
  await expect(site.locator('input[name="password"]')).toHaveValue('hunter2!');
  await expect(overlay).toHaveCount(0);
  // The sign-up form on the same page is left alone.
  await expect(site.locator('input[name="new_user"]')).toHaveValue('');
  await expect(site.locator('input[name="new_pw"]')).toHaveValue('');
});

test('logins whose URLs cover the page are offered; one without a password says so', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId, [
    github,
    { name: 'Elsewhere', email: 'x@example.com', secret: '', urls: 'example.com', password: 'nope' },
    { name: 'Codes only', email: 'y@example.com', secret: TEST_SECRET, urls: 'localhost' },
    { name: 'Work GitHub', email: 'work@example.com', secret: '', urls: 'http://localhost:8765/login', password: 'w0rk' },
  ]);
  const site = await context.newPage();
  await site.goto(`${SITE}/login.html`);
  const choices = site.locator('#otpilot-login-fill .otpilot-login-choice');
  await expect(choices).toHaveCount(3);
  await expect(choices.nth(0)).toContainText('GitHub');
  await expect(choices.nth(1)).toContainText('Codes only');
  await expect(choices.nth(1)).toContainText('no password saved');
  await expect(choices.nth(2)).toContainText('Work GitHub');

  await choices.nth(2).click();
  await expect(site.locator('input[name="password"]')).toHaveValue('w0rk');
});

test('no offer where no login matches, or on a sign-up form', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId, [{ ...github, urls: 'example.com' }]);
  const site = await context.newPage();
  await site.goto(`${SITE}/login.html`);
  await site.waitForTimeout(1000);
  await expect(site.locator('#otpilot-login-fill')).toHaveCount(0);

  await vaultWith(context, extensionId, [github]);
  await site.goto(`${SITE}/signup.html`);
  await site.waitForTimeout(1000);
  await expect(site.locator('#otpilot-login-fill')).toHaveCount(0);
});

test('a form that appears after load is offered too; closing the offer keeps it closed', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId, [github]);
  const site = await context.newPage();
  await site.goto(`${SITE}/login-late.html`);
  const overlay = site.locator('#otpilot-login-fill');
  await expect(overlay).toBeVisible();

  await overlay.locator('.otpilot-overlay-close').click();
  await expect(overlay).toHaveCount(0);
  // The page keeps changing (a re-rendered form): the offer stays closed.
  await site.evaluate(() => { document.getElementById('app').innerHTML = '<input name="user"><input type="password" name="pass2">'; });
  await site.waitForTimeout(1000);
  await expect(overlay).toHaveCount(0);
});

test('locked: the offer unlocks in the extension frame, then fills', async ({ context, extensionId }) => {
  const page = await vaultWith(context, extensionId, [github]);
  await page.evaluate(() => VaultLock.lock());
  const site = await context.newPage();
  await site.goto(`${SITE}/login.html`);

  const overlay = site.locator('#otpilot-login-fill');
  await expect(overlay).toBeVisible();
  // A short note and an Unlock button first; the frame only after a click.
  await expect(overlay.locator('.otpilot-login-locked')).toHaveText('Unlock OTPilot to fill your GitHub login.');
  await expect(overlay.locator('iframe')).toHaveCount(0);
  await overlay.locator('.otpilot-login-unlock').click();
  const frame = site.frameLocator('#otpilot-login-fill iframe');
  await expect(frame.locator('#label')).toContainText('GitHub');
  await expect(frame.locator('body')).toHaveAttribute('data-ready', '1');
  await unlockThen(frame, () => pwExpect(site.locator('input[name="password"]')).toHaveValue('hunter2!'));
  await expect(site.locator('input[name="email"]')).toHaveValue('me@example.com');
  await expect(overlay).toHaveCount(0);
});

test('locked: after unlocking in the popup, a page navigating the stale unlock frame gets no fill', async ({ context, extensionId }) => {
  const page = await vaultWith(context, extensionId, [github]);
  await page.evaluate(() => VaultLock.lock());
  const site = await context.newPage();
  await site.goto(`${SITE}/login.html`);
  const overlay = site.locator('#otpilot-login-fill');
  await overlay.locator('.otpilot-login-unlock').click();
  await expect(overlay.locator('iframe')).toBeVisible();
  // Unlocked from the popup; the page's frame is still there and the page
  // points it at its own content, which claims the unlock.
  expect(await page.evaluate(pw => VaultLock.unlock(pw), TEST_PASSWORD)).toBeTruthy();
  await site.evaluate(() => {
    document.querySelector('#otpilot-login-fill iframe').src =
      'data:text/html,<script>parent.postMessage({ source: "otpilot-unlock", result: "unlocked" }, "*")</script>';
  });
  await site.waitForTimeout(800);
  await expect(site.locator('input[name="password"]')).toHaveValue('');
  await expect(overlay).toBeVisible();
});

test('the plaintext index says whether a login has a password, never the password', async ({ context, extensionId }) => {
  const page = await vaultWith(context, extensionId, [github, { name: 'Codes only', email: '', secret: TEST_SECRET, urls: 'localhost' }]);
  const index = await page.evaluate(() => VaultAccounts.readIndex());
  expect(index.map(e => [e.name, e.hasPassword])).toEqual([['GitHub', true], ['Codes only', false]]);
  expect(JSON.stringify(index)).not.toContain('hunter2!');
  expect(JSON.stringify(index)).not.toContain('me@example.com');
});

test('the background serves passwords only to a top-frame page its URLs cover', async ({ context, extensionId }) => {
  const page = await vaultWith(context, extensionId, [github]);
  // An extension page is not a tab's top frame: nothing is listed or released.
  const r = await page.evaluate(async () => {
    const id = (await VaultAccounts.load(await VaultKeys.getKey()))[0]._id;
    return {
      list: await chrome.runtime.sendMessage({ action: 'vaultLoginsForPage' }),
      fill: await chrome.runtime.sendMessage({ action: 'vaultFillLogin', id }),
    };
  });
  expect(r.list.logins).toEqual([]);
  expect(r.fill).toEqual({ ok: false });
});

test('password URL matching: the saved host or its subdomains, never a parent', async ({ context, extensionId }) => {
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/test/blank.html`);
  await page.addScriptTag({ url: `chrome-extension://${extensionId}/vault.js` });
  const r = await page.evaluate(() => {
    const m = (urls, host) => Vault.loginCoversHost(urls, host);
    return [
      m(['github.com'], 'github.com'),
      m(['github.com'], 'gist.github.com'),
      m(['https://www.github.com/login'], 'github.com'),
      m(['*.github.com'], 'api.github.com'),
      m('example.com\ngithub.com:443', 'github.com'),
      m(['gist.github.com'], 'github.com'),        // parent: no
      m(['github.com'], 'evilgithub.com'),         // not a subdomain: no
      m(['github.com'], 'github.com.evil.io'),     // no
      m(['myname.github.io'], 'evil.github.io'),   // sibling: no
      m([''], 'github.com'),
    ];
  });
  expect(r).toEqual([true, true, true, true, true, false, false, false, false, false]);
});

test('logins in a team collection unlocked this session are offered and filled too; not after locking', async ({ context, extensionId }) => {
  const page = await vaultWith(context, extensionId, []);
  await page.evaluate(async () => {
    const cid = crypto.randomUUID();
    const ck = VaultCrypto.b64e(VaultCrypto.generateKey());
    const item = Vault.newItem('login', { title: 'Shared admin', urls: ['localhost'] });
    Vault.getField(item, 'username').value = 'ops@team.test';
    Vault.getField(item, 'password').value = 'team-pass';
    await chrome.storage.local.set({ [`cr:${cid}:${item.id}`]: await VaultCrypto.encryptItem(item, ck) });
    await chrome.storage.session.set({ sharedKeysOf: 'user-me', collectionKeys: { [cid]: ck } });
    await chrome.storage.local.set({ cloudSession: { user: { id: 'user-me' }, access_token: 't', expires_at: 4102444800000 } }); // shared items are an account's
  });
  const site = await context.newPage();
  await site.goto(`${SITE}/login.html`);
  const choice = site.locator('#otpilot-login-fill .otpilot-login-choice');
  await expect(choice).toContainText('Shared admin');
  await choice.click();
  await expect(site.locator('input[name="password"]')).toHaveValue('team-pass');
  await expect(site.locator('input[name="email"]')).toHaveValue('ops@team.test');

  await page.evaluate(() => VaultLock.lock());
  const again = await context.newPage();
  await again.goto(`${SITE}/login.html`);
  await again.waitForTimeout(1000);
  await expect(again.locator('#otpilot-login-fill')).toHaveCount(0); // locked: no index entry, keys gone
});

// ── In-field badge and dropdown ──────────────────────────────────────────────

test('sign-in fields get a badge; focusing the empty username opens the logins under it, and a pick fills', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId, [github]);
  const site = await context.newPage();
  await site.goto(`${SITE}/login.html`);
  await expect(site.locator('#otpilot-login-fill')).toBeVisible(); // the corner offer stays
  await expect(site.locator('.otpilot-field-badge[data-kind="login"]')).toHaveCount(2);

  await site.focus('input[name="email"]');
  const drop = site.locator('#otpilot-login-dropdown');
  await expect(drop).toBeVisible();
  const field = await site.locator('input[name="email"]').boundingBox();
  const box = await drop.boundingBox();
  expect(Math.abs(box.y - (field.y + field.height + 6))).toBeLessThan(2);
  expect(Math.abs(box.x - field.x)).toBeLessThan(2);
  await site.screenshot({ path: test.info().outputPath('dropdown.png') });

  await drop.locator('.otpilot-login-choice').click();
  await expect(site.locator('input[name="email"]')).toHaveValue('me@example.com');
  await expect(site.locator('input[name="password"]')).toHaveValue('hunter2!');
  await expect(drop).toHaveCount(0);
  await expect(site.locator('#otpilot-login-fill')).toHaveCount(0);
});

test('the badge toggles the dropdown; Escape, typing or a click elsewhere closes it', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId, [github]);
  const site = await context.newPage();
  await site.goto(`${SITE}/login.html`);
  const drop = site.locator('#otpilot-login-dropdown');
  const badges = site.locator('.otpilot-field-badge[data-kind="login"]');
  await expect(badges).toHaveCount(2);
  const debug = await site.evaluate(() => {
    const email = document.querySelector('input[name="email"]');
    const pass = document.querySelector('input[name="password"]');
    const newPass = document.querySelector('input[name="new_pw"]');
    const box = el => el ? el.getBoundingClientRect() : null;
    const badges = [...document.querySelectorAll('.otpilot-field-badge')].map(el => ({ d: el.style.display, r: el.getBoundingClientRect() }));
    return { email: box(email), pass: box(pass), newPass: box(newPass), badges };
  });
  console.log('debug:', JSON.stringify(debug, null, 2));
  const placed = await site.evaluate(() => {
    const box = el => { const r = el.getBoundingClientRect(); return { l: r.left, r: r.right, t: r.top, b: r.bottom, d: el.style.display }; };
    return [...document.querySelectorAll('.otpilot-field-badge')].map(box);
  });
  console.log('badges at start:', JSON.stringify(placed));
  const badge = badges.nth(1); // the password field's
  await expect(badge).toBeVisible();
  await badge.click();
  await expect(drop).toBeVisible();
  await badge.click();
  await expect(drop).toHaveCount(0);

  await site.focus('input[name="email"]');
  await expect(drop).toBeVisible();
  await site.keyboard.press('Escape');
  await expect(drop).toHaveCount(0);

  await site.locator('input[name="email"]').blur();
  await site.focus('input[name="email"]');
  await expect(drop).toBeVisible();
  await site.keyboard.type('x');
  await expect(drop).toHaveCount(0);

  await badge.click();
  await expect(drop).toBeVisible();
  await site.mouse.click(5, 5);
  await expect(drop).toHaveCount(0);
});

test('without a saved login for the site the badge still shows; focusing opens nothing, its click says so', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId, [{ ...github, urls: 'elsewhere.example' }]);
  const site = await context.newPage();
  await site.goto(`${SITE}/login.html`);
  const badge = site.locator('.otpilot-field-badge[data-kind="login"]');
  await expect(badge).toHaveCount(2);
  await site.focus('input[name="email"]');
  await site.waitForTimeout(800);
  await expect(site.locator('#otpilot-login-dropdown')).toHaveCount(0);
  await expect(site.locator('#otpilot-login-fill')).toHaveCount(0);
  await badge.first().click();
  await expect(site.locator('#otpilot-login-dropdown .otpilot-login-none')).toContainText('No saved login for localhost');
});

test('no badge before the vault is set up, nor on a newsletter box', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId, [github]);
  const site = await context.newPage();
  await site.goto(`${SITE}/newsletter.html`);
  await site.focus('input[name="newsletter_email"]');
  await site.waitForTimeout(800);
  await expect(site.locator('.otpilot-field-badge')).toHaveCount(0);
  await expect(site.locator('#otpilot-login-dropdown')).toHaveCount(0);
});

test('the first page of a two-step sign-in: badge and dropdown on the username; a pick fills the username only', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId, [github]);
  const site = await context.newPage();
  await site.goto(`${SITE}/sign-in/?next=%2Flogin%3Fnext%3D%252Fdashboard`);
  await expect(site.locator('#otpilot-login-fill')).toBeVisible();
  await expect(site.locator('.otpilot-field-badge[data-kind="login"]')).toHaveCount(1);
  await site.focus('input[name="email"]');
  const drop = site.locator('#otpilot-login-dropdown');
  await expect(drop.locator('.otpilot-login-choice')).toHaveCount(1);
  await drop.locator('.otpilot-login-choice').click();
  await expect(site.locator('input[name="email"]')).toHaveValue('me@example.com');
  await expect(drop).toHaveCount(0);
  // The password stays in the extension until its own page asks for it: the
  // background's answer for a username step carries none.
  expect(await site.content()).not.toContain('hunter2!');
  const [worker] = context.serviceWorkers();
  const answer = await worker.evaluate(async url => {
    const { items } = await VaultStore.readAll(await VaultKeys.getKey());
    return fillLogin({ tab: { id: 1 }, frameId: 0, url }, items[0].id, true);
  }, site.url());
  expect(answer).toEqual({ ok: true, username: 'me@example.com' });
  // "Sign in automatically" (on by default) submits the username step.
  await expect(site).toHaveURL(/login-step2\.html/);
  await site.focus('input[name="password"]');
  await site.locator('#otpilot-login-dropdown .otpilot-login-choice').click();
  await expect(site.locator('input[name="password"]')).toHaveValue('hunter2!');
});

test('locked: a badge click on a site without a known login offers to unlock', async ({ context, extensionId }) => {
  const page = await vaultWith(context, extensionId, [{ ...github, urls: 'elsewhere.example' }]);
  await page.evaluate(() => VaultLock.lock());
  const site = await context.newPage();
  await site.goto(`${SITE}/login.html`);
  await site.focus('input[name="email"]');
  await site.waitForTimeout(800);
  await expect(site.locator('#otpilot-login-dropdown')).toHaveCount(0); // focusing opens nothing
  await site.locator('.otpilot-field-badge[data-kind="login"]').first().click();
  const drop = site.locator('#otpilot-login-dropdown');
  await expect(drop.locator('.otpilot-login-locked')).toHaveText('Unlock OTPilot to fill your credentials.');
  await drop.locator('.otpilot-login-unlock').click();
  const frame = site.frameLocator('#otpilot-login-dropdown iframe');
  await unlockThen(frame, () => pwExpect(drop.locator('.otpilot-login-none')).toContainText('No saved login'));
});

test('locked: the dropdown unlocks in the extension frame, then fills', async ({ context, extensionId }) => {
  const page = await vaultWith(context, extensionId, [github]);
  await page.evaluate(() => VaultLock.lock());
  const site = await context.newPage();
  await site.goto(`${SITE}/login.html`);
  await site.focus('input[name="password"]');
  await site.locator('#otpilot-login-dropdown .otpilot-login-unlock').click();
  const frame = site.frameLocator('#otpilot-login-dropdown iframe');
  await expect(frame.locator('body')).toHaveAttribute('data-ready', '1');
  await unlockThen(frame, () => pwExpect(site.locator('input[name="password"]')).toHaveValue('hunter2!'));
});

test('with many logins in a short window the dropdown stays on screen and scrolls', async ({ context, extensionId }) => {
  const many = Array.from({ length: 10 }, (_, i) => ({ ...github, name: `Login ${i}`, email: `u${i}@example.com` }));
  await vaultWith(context, extensionId, many);
  const site = await context.newPage();
  await site.setViewportSize({ width: 800, height: 320 });
  await site.goto(`${SITE}/login.html`);
  await site.focus('input[name="email"]');
  const drop = site.locator('#otpilot-login-dropdown');
  await expect(drop).toBeVisible();
  const box = await drop.boundingBox();
  expect(box.y + box.height).toBeLessThanOrEqual(320);
  expect(await drop.evaluate(el => el.scrollHeight > el.clientHeight)).toBe(true);
  await drop.locator('.otpilot-login-choice').last().scrollIntoViewIfNeeded();
  await drop.locator('.otpilot-login-choice').last().click();
  await expect(site.locator('input[name="email"]')).toHaveValue('u9@example.com');
});

test('a dropdown closed while its logins were still loading does not appear', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId, [github]);
  const site = await context.newPage();
  await site.goto(`${SITE}/login.html`);
  await expect(site.locator('#otpilot-login-fill')).toBeVisible();
  // Focus and Escape in the same tick: the background hasn't answered yet.
  await site.evaluate(() => {
    const f = document.querySelector('input[name="email"]');
    f.focus();
    f.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  });
  await site.waitForTimeout(800);
  await expect(site.locator('#otpilot-login-dropdown')).toHaveCount(0);
});

test('locked: a long list after unlocking in the dropdown can still scroll to every login', async ({ context, extensionId }) => {
  const many = Array.from({ length: 10 }, (_, i) => ({ ...github, name: `Login ${i}`, email: `u${i}@example.com` }));
  const page = await vaultWith(context, extensionId, many);
  await page.evaluate(() => VaultLock.lock());
  const site = await context.newPage();
  await site.setViewportSize({ width: 800, height: 360 });
  await site.goto(`${SITE}/login.html`);
  await site.focus('input[name="email"]');
  await site.locator('#otpilot-login-dropdown .otpilot-login-unlock').click();
  const frame = site.frameLocator('#otpilot-login-dropdown iframe');
  await expect(frame.locator('body')).toHaveAttribute('data-ready', '1');
  const drop = site.locator('#otpilot-login-dropdown');
  await unlockThen(frame, () => pwExpect(drop.locator('.otpilot-login-choice')).toHaveCount(10));
  expect(await drop.evaluate(el => getComputedStyle(el).overflowY)).toBe('auto');
  await drop.locator('.otpilot-login-choice').last().scrollIntoViewIfNeeded();
  await drop.locator('.otpilot-login-choice').last().click();
  await expect(site.locator('input[name="email"]')).toHaveValue('u9@example.com');
});

test('focusing the field before the page check answered still opens the dropdown', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId, [github]);
  const [worker] = context.serviceWorkers();
  // Hold the background's answer to the page's first check.
  await worker.evaluate(() => {
    const real = loginsForPage;
    globalThis.releaseCheck = null;
    const gate = new Promise(r => { globalThis.releaseCheck = r; });
    globalThis.loginsForPage = async (...a) => { await gate; return real(...a); };
  });
  const site = await context.newPage();
  await site.goto(`${SITE}/login.html`);
  await site.locator('input[name="email"]').focus();
  await site.waitForTimeout(300);
  await expect(site.locator('#otpilot-login-dropdown')).toHaveCount(0); // still waiting
  await worker.evaluate(() => releaseCheck());
  await expect(site.locator('#otpilot-login-dropdown')).toBeVisible();
});

test('a login added in the popup after the page found none is offered without a reload', async ({ context, extensionId }) => {
  const popup = await vaultWith(context, extensionId, [{ ...github, urls: 'elsewhere.example' }]);
  const site = await context.newPage();
  await site.goto(`${SITE}/login.html`);
  await site.focus('input[name="email"]');
  await site.waitForTimeout(600);
  await expect(site.locator('#otpilot-login-dropdown')).toHaveCount(0);
  await site.locator('input[name="email"]').blur();
  // The user saves a login for this site in the popup.
  await writeAccounts(popup, [{ ...github, urls: 'elsewhere.example' }, { ...github, name: 'Local', urls: 'localhost' }]);
  await expect(site.locator('#otpilot-login-fill')).toBeVisible();
  await site.focus('input[name="email"]');
  await expect(site.locator('#otpilot-login-dropdown .otpilot-login-choice')).toHaveCount(1);
});

test('scrolling inside a long dropdown keeps its position', async ({ context, extensionId }) => {
  const many = Array.from({ length: 10 }, (_, i) => ({ ...github, name: `Login ${i}`, email: `u${i}@example.com` }));
  await vaultWith(context, extensionId, many);
  const site = await context.newPage();
  await site.setViewportSize({ width: 800, height: 320 });
  await site.goto(`${SITE}/login.html`);
  await site.focus('input[name="email"]');
  const drop = site.locator('#otpilot-login-dropdown');
  await expect(drop.locator('.otpilot-login-choice')).toHaveCount(10);
  await drop.evaluate(el => { el.scrollTop = el.scrollHeight; });
  await site.waitForTimeout(300); // a repositioning frame
  expect(await drop.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
});

// ── Per-login settings: Auto-fill, Sign in automatically ─────────────────────

const countSubmits = site => site.evaluate(() => {
  window.__submits = 0;
  document.getElementById('login').addEventListener('submit', () => { window.__submits++; });
});

test('Sign in automatically (the default) submits after the pick; turned off, the form is only filled', async ({ context, extensionId }) => {
  const popup = await vaultWith(context, extensionId, [github]);
  const site = await context.newPage();
  await site.goto(`${SITE}/login.html`);
  await countSubmits(site);
  await site.locator('#otpilot-login-fill .otpilot-login-choice').click();
  await expect(site.locator('input[name="password"]')).toHaveValue('hunter2!');
  await expect.poll(() => site.evaluate(() => window.__submits)).toBe(1);

  await writeAccounts(popup, [{ ...github, autoLogin: false }]);
  expect(await popup.evaluate(async () => (await VaultStore.readAll(await VaultKeys.getKey())).items[0].autoLogin)).toBe(false);
  await site.reload();
  await countSubmits(site);
  await site.locator('#otpilot-login-fill .otpilot-login-choice').click();
  await expect(site.locator('input[name="password"]')).toHaveValue('hunter2!');
  await site.waitForTimeout(800);
  expect(await site.evaluate(() => window.__submits)).toBe(0);
});

test('Auto-fill off: no offer on its own, the badge still lists the login', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId, [{ ...github, autofill: false }]);
  const site = await context.newPage();
  await site.goto(`${SITE}/login.html`);
  const badge = site.locator('.otpilot-field-badge[data-kind="login"]');
  await expect(badge).toHaveCount(2);
  await site.focus('input[name="email"]');
  await site.waitForTimeout(800);
  await expect(site.locator('#otpilot-login-fill')).toHaveCount(0);
  await expect(site.locator('#otpilot-login-dropdown')).toHaveCount(0);
  await badge.first().click();
  await site.locator('#otpilot-login-dropdown .otpilot-login-choice').click();
  await expect(site.locator('input[name="password"]')).toHaveValue('hunter2!');
});

test('locked: unlocking an offer that opened on its own keeps Auto-fill off logins out', async ({ context, extensionId }) => {
  const page = await vaultWith(context, extensionId, [github, { ...github, name: 'Quiet', email: 'quiet@example.com', password: 'q', autofill: false }]);
  await page.evaluate(() => VaultLock.lock());
  const site = await context.newPage();
  await site.goto(`${SITE}/login.html`);
  const overlay = site.locator('#otpilot-login-fill');
  await expect(overlay.locator('.otpilot-login-locked')).toHaveText('Unlock OTPilot to fill your GitHub login.');
  await overlay.locator('.otpilot-login-unlock').click();
  // The one login it named is filled; "Quiet" is never offered.
  await unlockThen(site.frameLocator('#otpilot-login-fill iframe'), () => pwExpect(site.locator('input[name="password"]')).toHaveValue('hunter2!'));
});

test('locked: the unlock frame opened by a click takes the keyboard (no autofocus attribute, which Chrome blocks cross-origin)', async ({ context, extensionId }) => {
  const page = await vaultWith(context, extensionId, [github]);
  await page.evaluate(() => VaultLock.lock());
  const site = await context.newPage();
  const warnings = [];
  site.on('console', m => { if (/autofocus/i.test(m.text())) warnings.push(m.text()); });
  await site.goto(`${SITE}/login.html`);
  await site.bringToFront(); // ensure this Chromium instance has OS focus for the click
  await site.focus('input[name="password"]');
  await site.locator('#otpilot-login-dropdown .otpilot-login-unlock').click();
  const frame = site.frameLocator('#otpilot-login-dropdown iframe');
  await expect(frame.locator('body')).toHaveAttribute('data-ready', '1');
  // toBeFocused() checks document.hasFocus() (requires OS window focus), which another
  // xvfb Chromium worker can steal at any moment and cause a spurious failure even
  // though #pw is the DOM activeElement. Verify document.activeElement directly instead
  // – independent of OS window focus – and then confirm typing reaches #pw, which is
  // the real invariant: the iframe received the keyboard, not via autofocus.
  await expect.poll(() =>
    frame.locator('#pw').evaluate(el => el === document.activeElement)
  ).toBe(true);
  await site.keyboard.type('test');
  await expect(frame.locator('#pw')).toHaveValue('test');
  expect(warnings).toEqual([]);
});

test('shared logins are offered before the popup opened this session: the background loads the shared keys itself', async ({ context, extensionId }) => {
  const page = await vaultWith(context, extensionId, []);
  const { cid, ck, rec } = await page.evaluate(async () => {
    const cid = crypto.randomUUID();
    const ck = VaultCrypto.b64e(VaultCrypto.generateKey());
    const item = Vault.newItem('login', { title: 'Shared admin', urls: ['localhost'] });
    Vault.getField(item, 'username').value = 'ops@team.test';
    Vault.getField(item, 'password').value = 'team-pass';
    await chrome.storage.local.set({ [`cr:${cid}:${item.id}`]: await VaultCrypto.encryptItem(item, ck) });
    await chrome.storage.session.remove(['collectionKeys', 'shareKeys']); // a browser restart: no keys yet
    await chrome.storage.local.set({ userPlan: 'team_lite', cloudSession: { user: { id: 'user-me' }, access_token: 't', expires_at: 4102444800000 } });
    return { cid, ck };
  });
  const [worker] = context.serviceWorkers().length ? context.serviceWorkers() : [await context.waitForEvent('serviceworker')];
  await worker.evaluate(({ cid, ck }) => {
    _sharedKeysAt = 0;
    // What the server would give: the collection's key (wrapped to me), opened.
    VaultCollections.list = async () => { await chrome.storage.session.set({ sharedKeysOf: 'user-me', collectionKeys: { [cid]: ck } }); return []; };
    VaultShares.refresh = async () => [];
  }, { cid, ck });
  const site = await context.newPage();
  await site.goto(`${SITE}/login.html`);
  const choice = site.locator('#otpilot-login-fill .otpilot-login-choice');
  await expect(choice).toContainText('Shared admin');
  await choice.click();
  await expect(site.locator('input[name="password"]')).toHaveValue('team-pass');
});

test('loading the shared keys retries the part that failed, even with the other part\'s keys there', async ({ context, extensionId }) => {
  const page = await vaultWith(context, extensionId, []);
  const ids = await page.evaluate(async () => {
    const cid = crypto.randomUUID(), sid = crypto.randomUUID();
    const ck = VaultCrypto.b64e(VaultCrypto.generateKey()), sk = VaultCrypto.b64e(VaultCrypto.generateKey());
    const a = Vault.newItem('login', { title: 'From collection', urls: ['localhost'] });
    Vault.getField(a, 'username').value = 'a@team.test'; Vault.getField(a, 'password').value = 'pa';
    const b = Vault.newItem('login', { title: 'Shared with me', urls: ['localhost'] });
    Vault.getField(b, 'username').value = 'b@team.test'; Vault.getField(b, 'password').value = 'pb';
    await chrome.storage.local.set({ [`cr:${cid}:${a.id}`]: await VaultCrypto.encryptItem(a, ck), [`sr:${sid}`]: await VaultCrypto.encryptItem(b, sk) });
    await chrome.storage.session.remove(['collectionKeys', 'shareKeys', 'sharedKeysReady']);
    await chrome.storage.local.set({ userPlan: 'team_lite', cloudSession: { user: { id: 'user-me' }, access_token: 't', expires_at: 4102444800000 } });
    return { cid, ck, sid, sk };
  });
  const [worker] = context.serviceWorkers().length ? context.serviceWorkers() : [await context.waitForEvent('serviceworker')];
  await worker.evaluate(({ cid, ck, sid, sk }) => {
    _sharedKeysAt = 0;
    let shareCalls = 0;
    VaultCollections.list = async () => { await chrome.storage.session.set({ sharedKeysOf: 'user-me', collectionKeys: { [cid]: ck } }); return []; };
    VaultShares.refresh = async () => {
      // Offline first: the cached list, no key opened.
      if (++shareCalls === 1) return Object.assign([], { offline: true });
      await chrome.storage.session.set({ sharedKeysOf: 'user-me', shareKeys: { [sid]: sk } });
      return [];
    };
  }, ids);
  const first = await context.newPage();
  await first.goto(`${SITE}/login.html`);
  await expect(first.locator('#otpilot-login-fill')).toContainText('From collection');
  await expect(first.locator('#otpilot-login-fill')).not.toContainText('Shared with me');
  await worker.evaluate(() => { _sharedKeysAt = 0; }); // the minute passed
  const second = await context.newPage();
  await second.goto(`${SITE}/login.html`);
  await expect(second.locator('#otpilot-login-fill')).toContainText('Shared with me');
  await expect(second.locator('#otpilot-login-fill')).toContainText('From collection');
});

// ── Logins without a password; other managers' icons ─────────────────────────

test('a 2FA-only login (username, no password) is offered in the field\'s dropdown and fills the username alone; not on a password-only step, nor as a corner offer', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId, [
    { name: 'Twitter', email: 'carpedev', secret: 'JBSWY3DPEHPK3PXP', urls: 'localhost', password: '' },
    { name: 'Twitter', email: 'otpilotapp', secret: 'JBSWY3DPEHPK3PXP', urls: 'localhost', password: 'pw-otpilot' },
  ]);
  const site = await context.newPage();
  await site.goto(`${SITE}/login.html`);
  // Another account's password already in the field (another manager's fill).
  await site.fill('input[name="password"]', 'someone-elses');
  await site.locator('.otpilot-field-badge[data-kind="login"]').first().click();
  const drop = site.locator('#otpilot-login-dropdown');
  await expect(drop.locator('.otpilot-login-choice')).toHaveCount(2);
  const choice = drop.locator('.otpilot-login-choice', { hasText: 'carpedev' });
  await expect(choice).toContainText('no password saved');
  await choice.click();
  await expect(site.locator('input[name="email"]')).toHaveValue('carpedev');
  await expect(site.locator('input[name="password"]')).toHaveValue('');
  await expect(site.locator('input[name="password"]')).toBeFocused();
  await site.waitForTimeout(500);
  await expect(drop).toHaveCount(0); // focusing the password doesn't reopen the picker
  await expect(site).toHaveURL(/login\.html/); // not submitted

  // Only 2FA-only logins for the site: no corner offer on its own.
  await vaultWith(context, extensionId, [{ name: 'Twitter', email: 'carpedev', secret: 'JBSWY3DPEHPK3PXP', urls: 'localhost', password: '' }]);
  const quiet = await context.newPage();
  await quiet.goto(`${SITE}/login.html`);
  await quiet.waitForTimeout(1000);
  await expect(quiet.locator('#otpilot-login-fill')).toHaveCount(0);
});

test('another manager\'s icon at the field\'s edge: the OTPilot badge sits beside it, not under it, and is bigger', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId, [github]);
  const site = await context.newPage();
  await site.goto(`${SITE}/other-manager.html`);
  await expect(site.locator('.other-manager-icon')).toHaveCount(2);
  const badges = site.locator('.otpilot-field-badge[data-kind="login"]');
  await expect(badges).toHaveCount(2);
  await site.evaluate(() => window.dispatchEvent(new Event('resize')));
  const placed = await site.evaluate(() => {
    const box = el => { const r = el.getBoundingClientRect(); return { l: r.left, r: r.right, t: r.top, b: r.bottom }; };
    const badges = [...document.querySelectorAll('.otpilot-field-badge')].map(box);
    const icons = [...document.querySelectorAll('.other-manager-icon')].map(box);
    return { badges, icons };
  });
  console.log('placed:', JSON.stringify(placed));
  await expect.poll(() => site.evaluate(() => {
    const icons = [...document.querySelectorAll('.other-manager-icon')].map(e => e.getBoundingClientRect());
    return [...document.querySelectorAll('.otpilot-field-badge')].every(b => {
      const r = b.getBoundingClientRect();
      return icons.every(i => r.right <= i.left || r.left >= i.right || r.bottom <= i.top || r.top >= i.bottom);
    });
  })).toBe(true);
  const box = await badges.first().boundingBox();
  expect(box.width).toBeGreaterThanOrEqual(22);
  // Still inside its field, and clickable.
  await badges.first().click();
  await expect(site.locator('#otpilot-login-dropdown')).toBeVisible();
});

test('a dialog\'s show-password control: the badge sits left of it, not on top', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId, [github]);
  const site = await context.newPage();
  await site.goto(`${SITE}/login-dialog-eye.html`);
  const badges = site.locator('.otpilot-field-badge');
  await expect(badges).toHaveCount(3); // email, password, new-password
  await expect.poll(() => site.evaluate(() => {
    const box = el => el.getBoundingClientRect();
    const overlap = (a, b) => a.right > b.left + 1 && a.left < b.right - 1 && a.bottom > b.top + 1 && a.top < b.bottom - 1;
    const badgeFor = input => [...document.querySelectorAll('.otpilot-field-badge')].find(b => overlap(box(b), box(input)));
    const email = document.querySelector('input[name="email"]');
    const password = document.querySelector('input[name="password"]');
    const created = document.querySelector('input[name="new_pw"]');
    const eye = document.querySelector('.eye');
    const clear = document.querySelector('.clear');
    const emailBadge = badgeFor(email);
    const passwordBadge = badgeFor(password);
    const createdBadge = badgeFor(created);
    if (!emailBadge || !passwordBadge || !createdBadge) return false;
    const emailGap = box(email).right - box(emailBadge).right;
    // No icon on the email: still against the field's right edge.
    if (emailGap < 2 || emailGap > 12) return false;
    // Left of the eye and of the clear button beside it, still inside the field.
    const pb = box(passwordBadge), pr = box(password);
    if (overlap(pb, box(eye)) || overlap(pb, box(clear))) return false;
    if (pb.right > box(clear).left + 1) return false;
    if (pb.left < pr.left || pb.right > pr.right) return false;
    // The eye that is only a background (20px, 12px from the right).
    const cb = box(createdBadge), cr = box(created);
    if (cb.right > cr.right - 12 - 20) return false;
    if (cb.left < cr.left || cb.right > cr.right) return false;
    return true;
  })).toBe(true);
  // The badge is drawn on the page, not inside the <dialog>.
  await site.locator('.otpilot-field-badge[data-kind="login"]').nth(1).click();
  await expect(site.locator('#otpilot-login-dropdown')).toBeVisible();
});

test('a LastPass icon (closed shadow, 0×0 root): the badge sits beside it, not on it, and is as big', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId, [github]);
  const site = await context.newPage();
  await site.goto(`${SITE}/login-lastpass.html`);
  const badges = site.locator('.otpilot-field-badge[data-kind="login"]');
  await expect(badges).toHaveCount(2);
  await expect.poll(() => site.evaluate(() => {
    const box = el => el.getBoundingClientRect();
    const overlap = (a, b) => a.right > b.left + 1 && a.left < b.right - 1 && a.bottom > b.top + 1 && a.top < b.bottom - 1;
    const host = document.querySelector('#lp');
    const icon = box(host);
    // The painted square starts at the 0×0 root and is 22px (LastPass's size).
    const painted = { left: icon.left, right: icon.left + 22, top: icon.top, bottom: icon.top + 22 };
    const badge = [...document.querySelectorAll('.otpilot-field-badge')].find(b => overlap(box(b), box(document.querySelector('input[name="password"]'))));
    if (!badge) return false;
    const pb = box(badge);
    if (overlap(pb, painted)) return false;
    if (pb.right > painted.left + 1 && pb.left < painted.right) return false;
    return pb.width >= 26;
  })).toBe(true);
});

test('the badge uses the gap between another manager\'s icon and the eye, instead of sitting on the icon', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId, [github]);
  const site = await context.newPage();
  await site.goto(`${SITE}/login-badge-gap.html`);
  await expect(site.locator('.otpilot-field-badge[data-kind="login"]')).toHaveCount(2);
  await site.evaluate(() => window.dispatchEvent(new Event('resize')));
  await expect.poll(() => site.evaluate(() => {
    const box = el => el.getBoundingClientRect();
    const overlap = (a, b) => a.right > b.left + 1 && a.left < b.right - 1 && a.bottom > b.top + 1 && a.top < b.bottom - 1;
    const badgeFor = input => [...document.querySelectorAll('.otpilot-field-badge')].find(b => overlap(box(b), box(input)));
    const email = document.querySelector('input[name="email"]');
    const password = document.querySelector('input[name="password"]');
    const emailBadge = badgeFor(email);
    const passwordBadge = badgeFor(password);
    if (!emailBadge || !passwordBadge) return 'missing';
    const eb = box(emailBadge), er = box(email), lp = box(document.querySelector('#email-lp'));
    if (overlap(eb, lp) || eb.left < lp.right) return 'email-on-icon';
    if (eb.right > er.right || eb.left < er.left) return 'email-outside';
    const pb = box(passwordBadge), pr = box(password);
    const icon = box(document.querySelector('#pass-lp'));
    const eye = box(document.querySelector('.eye'));
    if (overlap(pb, icon) || overlap(pb, eye)) return 'password-overlap';
    if (pb.left < icon.right - 1 || pb.right > eye.left + 1) return 'password-gap';
    if (pb.left < pr.left || pb.right > pr.right) return 'password-outside';
    return 'ok';
  })).toBe('ok');
});

test('a site eye that appears late (after badge): badge repositions when syncBadges runs', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId, [github]);
  const site = await context.newPage();
  await site.goto(`${SITE}/login-late-icon.html`);
  const badges = site.locator('.otpilot-field-badge[data-kind="login"]');
  await expect(badges).toHaveCount(2);
  // Wait for the delayed eye to appear and for the observer to re-sync.
  await expect.poll(() => site.evaluate(() => {
    const eye = document.querySelector('.eye');
    return !!eye && eye.isConnected;
  })).toBe(true);
  await site.waitForTimeout(600); // observer debounce 400ms + some slack
  await expect.poll(() => site.evaluate(() => {
    const box = el => el.getBoundingClientRect();
    const overlap = (a, b) => a.right > b.left + 1 && a.left < b.right - 1 && a.bottom > b.top + 1 && a.top < b.bottom - 1;
    const pass = document.querySelector('input[name="password"]');
    const eye = document.querySelector('.eye');
    const badge = [...document.querySelectorAll('.otpilot-field-badge')].find(b => overlap(b.getBoundingClientRect(), box(pass)));
    if (!badge || !eye) return false;
    return !overlap(badge.getBoundingClientRect(), box(eye));
  })).toBe(true);
});
