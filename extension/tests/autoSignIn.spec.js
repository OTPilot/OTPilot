import { test, expect, seedUnlocked, waitForVault, writeAccounts, TEST_SECRET } from './fixtures.js';
import { ui, press } from './pageUi.js';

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
  await popupWith(context, extensionId, [{ ...nav, autofill: true, autoLogin: true }], { autoSignInOnLoad: true, autoSubmit: true });
  const site = await context.newPage();
  await site.goto(`http://${SITE}/login-nav.html`);
  await expect(site).toHaveURL(/welcome\.html\?email=me%40example\.com&password=pw-123/);
  // Back on the sign-in page (signed out, or a rejected password): it waits
  // for the user, offering the login instead.
  await site.goto(`http://${SITE}/login-nav.html`);
  await expect((await ui(site, 'offer')).locator('.otpilot-login-choice')).toContainText('Nav site');
  await expect(site.locator('input[name="password"]')).toHaveValue('');
  await expect(site).toHaveURL(/login-nav\.html/);
});

test('on: a sign-in button that appears after the fields still triggers one fill and submit', async ({ context, extensionId }) => {
  const html = `<!doctype html><body>
    <form><input type="email" name="email" autocomplete="username">
    <input type="password" name="password" autocomplete="current-password"></form>
    <output id="result"></output><script>
    const form = document.querySelector('form');
    let submits = 0;
    form.addEventListener('submit', event => {
      event.preventDefault();
      const data = new FormData(form);
      document.querySelector('#result').textContent = [++submits, data.get('email'), data.get('password')].join(':');
      form.reset();
    });
    </script>`;
  await context.route('https://late.example/**', route => route.fulfill({ contentType: 'text/html', body: html }));
  await popupWith(context, extensionId, [{ ...nav, urls: 'late.example', autofill: true, autoLogin: true }],
    { autoSignInOnLoad: true, autoSubmit: true });
  const site = await context.newPage();
  await site.goto('https://late.example/login');
  await expect(site.locator('#otpilot-login-fill')).toBeVisible();
  await expect(site.locator('input[name="password"]')).toHaveValue('');
  // The page finishes loading its sign-in UI without replacing the input nodes.
  await site.locator('form').evaluate(form => form.insertAdjacentHTML('beforeend', '<button type="submit" hidden disabled>Sign in</button>'));
  const submit = site.locator('form button');
  await submit.evaluate(button => { button.hidden = false; });
  await site.waitForTimeout(600);
  await expect(site.locator('input[name="password"]')).toHaveValue('');
  await submit.evaluate(button => { button.disabled = false; });
  await expect(site.locator('#result')).toHaveText('1:me@example.com:pw-123');
  await expect(site.locator('#otpilot-login-fill')).toBeHidden();
  await site.waitForTimeout(800);
  await expect(site.locator('input[name="password"]')).toHaveValue('');
  await expect(site.locator('#result')).toHaveText('1:me@example.com:pw-123');
});

const hydrationForm = body => `<!doctype html><body>
  <form><input type="email" name="email" autocomplete="username">
  <input type="password" name="password" autocomplete="current-password">${body}</form>
  <output id="count">0</output><script>
  const form = document.querySelector('form');
  form.addEventListener('submit', event => {
    event.preventDefault();
    const count = document.querySelector('#count');
    count.dataset.password = new FormData(form).get('password');
    count.textContent = Number(count.textContent) + 1;
    form.reset();
  });
  </script>`;
async function hydrationPage(context, extensionId, html) {
  await context.route('https://hydrate.example/**', route => route.fulfill({ contentType: 'text/html', body: html }));
  await popupWith(context, extensionId, [{ ...nav, urls: 'hydrate.example' }], { autoSignInOnLoad: true, autoSubmit: true });
  return context.newPage();
}

for (const attribute of ['class', 'style']) {
  test(`on: a ${attribute}-only reveal of the existing submit button fills and submits once`, async ({ context, extensionId }) => {
    const hidden = attribute === 'class' ? 'class="loading"' : 'style="display:none"';
    const site = await hydrationPage(context, extensionId,
      hydrationForm(`<style>.loading { display: none; }</style><div ${hidden}><button>Sign in</button></div>`));
    await site.goto('https://hydrate.example/login');
    await expect(site.locator('#otpilot-login-fill')).toBeVisible();
    await site.locator('form div').evaluate((el, attr) => el.removeAttribute(attr), attribute);
    await expect(site.locator('#count')).toHaveText('1');
    // Subsequent style churn or the form returning to its initial state
    // must not cause another attempt.
    await site.locator('form div').evaluate(el => { el.style.opacity = '0.95'; });
    await site.waitForTimeout(800);
    await expect(site.locator('#count')).toHaveText('1');
    await expect(site.locator('input[name="password"]')).toHaveValue('');
  });
}

test('on: typing another account that enables the button wins over delayed auto sign-in', async ({ context, extensionId }) => {
  const site = await hydrationPage(context, extensionId, hydrationForm('<button disabled>Sign in</button>') + `<script>
    form.email.addEventListener('input', () => { form.querySelector('button').disabled = !form.email.value; });
  </script>`);
  await site.goto('https://hydrate.example/login');
  await expect(site.locator('#otpilot-login-fill')).toBeVisible();
  const username = site.locator('input[name="email"]');
  await username.fill('other@example.com');
  await expect(site.locator('form button')).toBeEnabled();
  await site.waitForTimeout(850);
  await expect(username).toHaveValue('other@example.com');
  await expect(site.locator('input[name="password"]')).toHaveValue('');
  await expect(site.locator('#count')).toHaveText('0');
});

for (const edit of ['the user edits', 'the page replaces']) {
  test(`on: ${edit} the username while the password reply is pending`, async ({ context, extensionId }) => {
    const site = await hydrationPage(context, extensionId, hydrationForm('<button>Sign in</button>'));
    const [worker] = context.serviceWorkers();
    // Hold the worker just before replying to the password step.
    await worker.evaluate(() => {
      const touch = VaultLock.touch;
      VaultLock.touch = async () => {
        await new Promise(resolve => { globalThis.releaseLaunchReply = resolve; });
        await touch();
      };
    });
    await site.goto('https://hydrate.example/login');
    await expect.poll(() => worker.evaluate(() => typeof globalThis.releaseLaunchReply)).toBe('function');
    const username = site.locator('input[name="email"]');
    if (edit === 'the user edits') await username.fill('other@example.com');
    else await username.evaluate(el => { el.value = 'other@example.com'; });
    await worker.evaluate(() => globalThis.releaseLaunchReply());
    await site.waitForTimeout(850);
    await expect(username).toHaveValue('other@example.com');
    await expect(site.locator('input[name="password"]')).toHaveValue('');
    await expect(site.locator('#count')).toHaveText('0');
  });
}

test('on: an action that stops reading as sign-in during the fill is not clicked', async ({ context, extensionId }) => {
  const site = await hydrationPage(context, extensionId, hydrationForm('<button>Sign in</button>') + `<script>
    form.password.addEventListener('input', () => { form.querySelector('button').textContent = 'Delete account'; });
  </script>`);
  await site.goto('https://hydrate.example/login');
  await expect(site.locator('input[name="password"]')).toHaveValue(nav.password);
  await expect(site.locator('form button')).toHaveText('Delete account');
  await site.waitForTimeout(850);
  await expect(site.locator('#count')).toHaveText('0');
});

test('on: a two-step sign-in gets both steps', async ({ context, extensionId }) => {
  await popupWith(context, extensionId, [
    { name: 'Two step', email: 'two@example.com', secret: '', urls: `${SITE}/login-step1.html`, password: 'tw0-step' },
  ], { autoSignInOnLoad: true });
  const site = await context.newPage();
  await site.goto(`http://${SITE}/login-step1.html`);
  await expect(site).toHaveURL(/welcome\.html\?password=tw0-step/);
});

const twoStepOrigin = 'https://two-step.example';
const usernamePage = action => `<!doctype html><body><form action="${action}">
  <input type="email" autocomplete="username" name="identifier"><button>Next</button>
  </form><a href="/password">Use password</a></body>`;

for (const order of ['probe first', 'offer first']) {
  test(`on: two-step password button revealed by CSS submits once (${order})`, async ({ context, extensionId }) => {
    await context.route(`${twoStepOrigin}/**`, route => route.fulfill({ contentType: 'text/html', body:
      new URL(route.request().url()).pathname === '/password'
        ? hydrationForm('<style>.waiting { display: none; }</style><div class="waiting"><button>Sign in</button></div>')
        : usernamePage('/password'),
    }));
    await popupWith(context, extensionId, [{ ...nav, urls: 'two-step.example' }], { autoSignInOnLoad: true, autoSubmit: true });
    const [worker] = context.serviceWorkers();
    await worker.evaluate(which => {
      const gate = new Promise(resolve => { globalThis.releasePasswordPage = resolve; });
      const fill = launchFill;
      launchFill = async (sender, step, fields) => {
        const passwordProbe = step === 'probe' && new URL(sender.url).pathname === '/password';
        if (passwordProbe && which === 'offer first') await gate;
        const result = await fill(sender, step, fields);
        if (passwordProbe) globalThis.passwordProbeReady = result.ok && result.auto;
        return result;
      };
      const offer = loginsForPage;
      loginsForPage = async sender => {
        if (which === 'probe first' && new URL(sender.url).pathname === '/password') await gate;
        return offer(sender);
      };
    }, order);
    const site = await context.newPage();
    await site.goto(`${twoStepOrigin}/username`);
    await expect(site).toHaveURL(/\/password\?identifier=me%40example\.com/);
    const offered = site.locator('#otpilot-login-fill');
    const probeReady = () => expect.poll(() => worker.evaluate(() => globalThis.passwordProbeReady)).toBe(true);
    if (order === 'probe first') await probeReady();
    else await expect(offered).toBeVisible();
    await worker.evaluate(() => globalThis.releasePasswordPage());
    await probeReady();
    await expect(offered).toBeVisible();
    // The password form is already here, with normal DOM checks settled.
    const button = site.locator('form button');
    await button.evaluate(el => el.setAttribute('aria-label', 'Sign in'));
    await site.waitForTimeout(650);
    await expect(site.locator('input[name="password"]')).toHaveValue('');
    await site.locator('form div').evaluate(el => el.classList.remove('waiting'));
    const count = site.locator('#count');
    await expect(count).toHaveText('1');
    await expect(count).toHaveAttribute('data-password', nav.password);
    await site.waitForTimeout(800);
    await expect(count).toHaveText('1');
  });
}

test('on: a rejected username is not resubmitted after navigation; the password step can still fill', async ({ context, extensionId }) => {
  let attempts = 0;
  await context.route(`${twoStepOrigin}/**`, route => {
    const url = new URL(route.request().url());
    if (url.pathname === '/username' && url.searchParams.has('identifier')) attempts++;
    return route.fulfill({ contentType: 'text/html', body: url.pathname === '/password'
      ? hydrationForm('<button>Sign in</button>') : usernamePage('/username') });
  });
  await popupWith(context, extensionId, [{ ...nav, urls: 'two-step.example' }], { autoSignInOnLoad: true, autoSubmit: true });
  const site = await context.newPage();
  await site.goto(`${twoStepOrigin}/username`);
  await expect(site).toHaveURL(/\/username\?identifier=me%40example\.com/);
  await expect(site.locator('#otpilot-login-fill')).toBeVisible();
  await site.waitForTimeout(850);
  expect(attempts).toBe(1);
  await expect(site.locator('input[name="identifier"]')).toHaveValue('');
  await site.getByRole('link', { name: 'Use password' }).click();
  const count = site.locator('#count');
  await expect(count).toHaveText('1');
  await expect(count).toHaveAttribute('data-password', nav.password);
  expect(attempts).toBe(1);
});

test('on: editing the filled username step also cancels the launch on the next page', async ({ context, extensionId }) => {
  await popupWith(context, extensionId, [{ ...nav, urls: `${SITE}/login-step1.html` }],
    { autoSignInOnLoad: true, autoSubmit: false });
  const site = await context.newPage();
  await site.goto(`http://${SITE}/login-step1.html`);
  const username = site.locator('input[name="identifier"]');
  await expect(username).toHaveValue(nav.email);
  await username.fill('other@example.com');
  await site.locator('form button').click();
  await expect(site).toHaveURL(/login-step2\.html\?identifier=other%40example\.com/);
  await expect(site.locator('#otpilot-login-fill')).toBeVisible();
  await site.waitForTimeout(850);
  await expect(site.locator('input[name="password"]')).toHaveValue('');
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

test('on: the pause is per site — signing in elsewhere in the tab doesn\'t lift it', async ({ context, extensionId }) => {
  await popupWith(context, extensionId, [nav, { ...nav, name: 'Other site', urls: '127.0.0.1:8765/test/login-nav.html', password: 'pw-127' }], { autoSignInOnLoad: true });
  const site = await context.newPage();
  await site.goto(`http://${SITE}/login-nav.html`);
  await expect(site).toHaveURL(/welcome\.html\?email=me%40example\.com&password=pw-123/);
  await site.goto('http://127.0.0.1:8765/test/login-nav.html');
  await expect(site).toHaveURL(/127\.0\.0\.1.*welcome\.html\?email=me%40example\.com&password=pw-127/);
  await site.goto(`http://${SITE}/login-nav.html`);
  await expect((await ui(site, 'offer')).locator('.otpilot-login-choice')).toContainText('Nav site');
  await site.waitForTimeout(1000);
  await expect(site.locator('input[name="password"]')).toHaveValue('');
});

test('on: never over plain http on a public site, never in a frame, never while locked — https is signed in', async ({ context, extensionId }) => {
  const html = (await import('node:fs')).readFileSync(new URL('../test/login-nav.html', import.meta.url), 'utf8');
  for (const origin of ['http://signin.example', 'https://signin.example']) {
    await context.route(`${origin}/**`, route => route.fulfill({ contentType: 'text/html', body: route.request().url().includes('welcome') ? '<p id="done">Signed in</p>' : html }));
  }
  const popup = await popupWith(context, extensionId, [{ ...nav, urls: 'signin.example' }], { autoSignInOnLoad: true });
  const plain = await context.newPage();
  await plain.goto('http://signin.example/login.html');
  await expect(plain.locator('#otpilot-login-fill')).toBeVisible();
  await plain.waitForTimeout(1000);
  await expect(plain.locator('input[name="password"]')).toHaveValue('');

  const secure = await context.newPage();
  await secure.goto('https://signin.example/login.html');
  await expect(secure).toHaveURL(/^https:\/\/signin\.example\/welcome\.html\?email=me%40example\.com&password=pw-123/);

  // A same-site frame: offered there, never filled on its own.
  await writeAccounts(popup, [{ name: 'Apple ID', email: 'me@apple.test', secret: '', password: 'fr4me-pass!', urls: 'otp.localhost' }]);
  const framed = await context.newPage();
  await framed.goto(`http://app.otp.localhost:8765/test/frame-top.html?frame=${encodeURIComponent('http://id.otp.localhost:8765/test/frame-login.html')}`);
  const frame = framed.frameLocator('#signin');
  await expect(frame.locator('#otpilot-login-fill')).toBeVisible();
  await framed.waitForTimeout(1000);
  await expect(frame.locator('input[name="password"]')).toHaveValue('');

  // Locked: the offer asks to unlock, nothing is filled.
  await writeAccounts(popup, [nav]);
  await popup.evaluate(() => VaultLock.lock());
  const locked = await context.newPage();
  await locked.goto(`http://${SITE}/login-nav.html`);
  await expect((await ui(locked, 'offer')).locator('.otpilot-login-unlock')).toBeVisible();
  await expect(locked.locator('input[name="password"]')).toHaveValue('');
});

test('on: a single-page app showing its sign-in again (after the pause) is signed in again', async ({ context, extensionId }) => {
  // Signing in replaces the form with "Signed in as …"; Sign out brings a new form back.
  const spa = `<!doctype html><body><div id="app"></div><script>
    const app = document.getElementById('app');
    const form = () => { app.innerHTML = '<form id="f"><input type="email" name="email" autocomplete="username"><input type="password" name="password" autocomplete="current-password"><button>Sign in</button></form>';
      document.getElementById('f').addEventListener('submit', e => { e.preventDefault(); const d = new FormData(e.target);
        app.innerHTML = '<p id="who">' + d.get('email') + ':' + d.get('password') + '</p><button id="out">Sign out</button>';
        document.getElementById('out').onclick = form; }); };
    form();
  </script></body>`;
  await context.route('https://spa.example/**', route => route.fulfill({ contentType: 'text/html', body: spa }));
  const popup = await popupWith(context, extensionId, [{ ...nav, urls: 'spa.example' }], { autoSignInOnLoad: true });
  const site = await context.newPage();
  await site.goto('https://spa.example/');
  await expect(site.locator('#who')).toHaveText('me@example.com:pw-123');
  // Ten minutes later (the pause lifted), signed out: the new form is signed in again.
  await popup.evaluate(async () => {
    const keys = Object.keys(await chrome.storage.session.get(null)).filter(k => k.startsWith('autoSignIn:'));
    await chrome.storage.session.remove(keys);
  });
  await site.click('#out');
  await expect(site.locator('#who')).toHaveText('me@example.com:pw-123');
});

test('on: a password confirmation (re-authentication, delete account) is never filled or submitted on its own', async ({ context, extensionId }) => {
  const page = button => `<!doctype html><body><h1>Delete your account</h1><form action="deleted.html" method="get">
    ${button.includes('email') ? '<input type="email" name="email" autocomplete="username">' : ''}
    <input type="password" name="password" autocomplete="current-password"><button>${button.replace('email ', '')}</button></form></body>`;
  await context.route('https://acct.example/**', route => {
    const url = route.request().url();
    const body = url.includes('deleted') ? '<p>Deleted</p>' : page(decodeURIComponent(new URL(url).searchParams.get('b') || 'Confirm'));
    return route.fulfill({ contentType: 'text/html', body });
  });
  await popupWith(context, extensionId, [{ ...nav, urls: 'acct.example' }], { autoSignInOnLoad: true });
  for (const b of ['Confirm', 'Continue', 'Delete account', 'email Delete account']) {
    const site = await context.newPage();
    await site.goto(`https://acct.example/confirm?b=${encodeURIComponent(b)}`);
    await expect(site.locator('#otpilot-login-fill')).toBeVisible();
    await site.waitForTimeout(800);
    await expect(site.locator('input[name="password"]')).toHaveValue('');
    await expect(site).not.toHaveURL(/deleted/);
    await site.close();
  }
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
  await expect((await ui(two, 'offer')).locator('.otpilot-login-choice')).toHaveCount(2);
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

test('global settings distinguish offer only, fill on load, and submit', async ({ context, extensionId }) => {
  const popup = await popupWith(context, extensionId, [{ ...nav, autofill: true, autoLogin: true }]);
  for (const [autoSignInOnLoad, autoSubmit] of [[false, true], [false, false], [true, false]]) {
    await popup.evaluate(prefs => chrome.storage.local.set(prefs), { autoSignInOnLoad, autoSubmit });
    const site = await context.newPage();
    await site.goto(`http://${SITE}/login-nav.html`);
    if (!autoSignInOnLoad) await expect((await ui(site, 'offer')).locator('.otpilot-login-choice')).toContainText(nav.name);
    else await expect(site.locator('input[name="password"]')).toHaveValue(nav.password);
    await site.waitForTimeout(800);
    await expect(site.locator('input[name="email"]')).toHaveValue(autoSignInOnLoad ? nav.email : '');
    await expect(site.locator('input[name="password"]')).toHaveValue(autoSignInOnLoad ? nav.password : '');
    await expect(site).toHaveURL(/login-nav\.html$/);
    await site.close();
  }
});

test('login editor points to the disabled global switches without opting in or losing edits', async ({ context, extensionId }) => {
  const popup = await popupWith(context, extensionId, [nav], { autoSubmit: false });
  await popup.reload(); // load the login written directly into the fixture's vault
  await waitForVault(popup);
  await popup.click('#nav-settings');
  await popup.locator('.acc-head', { hasText: nav.name }).click();
  const status = popup.locator('#acc-detail .acc-auto-status');
  await expect(status).toContainText('“Sign in when a sign-in page loads”');
  await expect(status).toContainText('“Submit after filling”');
  await popup.locator('#acc-detail .acc-name').fill('Edited login');
  await popup.getByRole('button', { name: 'Auto-fill & sign-in settings' }).click();
  await expect(popup.locator('#settings-autofill-view')).toBeVisible();
  await expect(popup.locator('#toggle-auto-signin')).not.toBeChecked();
  await expect(popup.locator('#toggle-auto-submit')).not.toBeChecked();
  await popup.locator('label.toggle', { has: popup.locator('#toggle-auto-signin') }).click();
  await popup.getByRole('button', { name: 'Back to login' }).click();
  await expect(popup.locator('#acc-detail .acc-name')).toHaveValue('Edited login');
  await expect(status).toContainText('“Submit after filling”');
  await expect(status).not.toContainText('“Sign in when a sign-in page loads”');
  await popup.getByRole('button', { name: 'Auto-fill & sign-in settings' }).click();
  await popup.locator('label.toggle', { has: popup.locator('#toggle-auto-submit') }).click();
  await popup.getByRole('button', { name: 'Back to login' }).click();
  await expect(status).toBeHidden();
  for (const selector of ['#back-settings-autofill', '#nav-settings']) {
    const title = popup.locator('#acc-detail .acc-name');
    await title.fill(`Draft via ${selector}`);
    const toggle = popup.locator('#acc-detail .acc-advanced label.toggle', { hasText: 'Submit after filling' });
    await toggle.click();
    const checked = await popup.locator('#acc-detail .acc-autologin').isChecked();
    await popup.getByRole('button', { name: 'Auto-fill & sign-in settings' }).click();
    await popup.locator(selector).click();
    await expect(title).toHaveValue(`Draft via ${selector}`);
    expect(await popup.locator('#acc-detail .acc-autologin').isChecked()).toBe(checked);
  }
});

test('"Submit after filling" off: a picked login is filled, the user signs in', async ({ context, extensionId }) => {
  await popupWith(context, extensionId, [nav], { autoSubmit: false });
  const site = await context.newPage();
  await site.goto(`http://${SITE}/login-nav.html`);
  await press((await ui(site, 'offer')).locator('.otpilot-login-choice'));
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
