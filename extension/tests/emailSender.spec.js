import { test, expect, seedUnlocked, seedLocked } from './fixtures.js';
import { press, ui } from './pageUi.js';

// Codes read from a webmail tab: who gets them. The webmail is a local mock
// (unpacked builds only); the sites asking are routed https hosts.

const MAIL = 'http://localhost:8765/test/blank.html?otpilot_test_provider=';

const gmailRow = (code, from, name = 'Acme') => `<tr jsmodel="r"><td>${from ? `<span email="${from}">${name}</span>` : `<span>${name}</span>`}</td>
  <td>Your verification code: ${code}</td></tr>`;
const gmail = (...rows) => `<div role="main"><table><tbody>${rows.join('')}</tbody></table></div>`;

async function setup(context, extensionId, local = {}) {
  await context.route('https://mail.google.com/**', r => r.fulfill({ status: 401, body: '' }));
  const popup = await context.newPage();
  await popup.goto(`chrome-extension://${extensionId}/popup.html`);
  await seedUnlocked(popup, { accounts: [], ...local });
  return popup;
}

async function openMail(context, html, provider = 'gmail') {
  const mail = await context.newPage();
  await mail.goto(MAIL + provider);
  await mail.waitForTimeout(500);
  await mail.evaluate(h => { (document.querySelector('[role="main"]') || document.body).innerHTML = h; }, html);
  await mail.waitForTimeout(500);
  return mail;
}

async function openSite(context, host, scheme = 'https') {
  await context.route(`${scheme}://${host}/**`, r => r.fulfill({
    contentType: 'text/html',
    body: '<!doctype html><title>x</title><body><input name="otp" autocomplete="one-time-code" maxlength="6">',
  }));
  const site = await context.newPage();
  await site.goto(`${scheme}://${host}/`);
  return site;
}

const code = site => site.locator('input[name="otp"]');
// The pending code in the popup: the page's own when there's one.
const offer = popup => popup.evaluate(async () => {
  const all = Object.values((await chrome.storage.session.get('webmailOffers')).webmailOffers ?? {});
  return all.find(o => o.own) ?? all[0] ?? null;
});
const nothingFor = async site => {
  await site.waitForTimeout(4500);
  await expect(code(site)).toHaveValue('');
  expect(await site.content()).not.toMatch(/\d{6}/);
};

test("a webmail tab's code goes to its sender's site, once", async ({ context, extensionId }) => {
  const popup = await setup(context, extensionId);
  await openMail(context, gmail(gmailRow('111222', 'no-reply@other.example'), gmailRow('338226', 'no-reply@mail.acme.example')));
  const site = await openSite(context, 'login.acme.example');
  await expect(code(site)).toHaveValue('338226', { timeout: 8000 });
  const toast = site.getByText('Email code filled');
  await expect(toast).toBeVisible();
  expect(await toast.textContent()).not.toContain('338226'); // read at once: the toast goes away
  await nothingFor(await openSite(context, 'www.acme.example'));
  expect(await offer(popup)).toMatchObject({ code: '111222', from: 'no-reply@other.example' });
});

test('another site gets nothing; the popup offers it, to copy', async ({ context, extensionId }) => {
  const popup = await setup(context, extensionId);
  await openMail(context, gmail(gmailRow('338226', 'no-reply@acme.example')));
  await nothingFor(await openSite(context, 'other.example'));
  await popup.reload();
  const card = popup.locator('#home-mail-code');
  await expect(card).toContainText('Email code: 338226');
  await expect(card).toContainText('Sent by no-reply@acme.example');
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await card.getByRole('button', { name: 'Copy' }).click();
  await expect(card).toBeHidden();
});

test('http gets nothing, even on the site itself', async ({ context, extensionId }) => {
  await setup(context, extensionId);
  await openMail(context, gmail(gmailRow('338226', 'no-reply@acme.example')));
  await nothingFor(await openSite(context, 'acme.example', 'http'));
});

test('no sender the webmail states: not from the body nor a display name', async ({ context, extensionId }) => {
  const popup = await setup(context, extensionId);
  await openMail(context, `<div class="adn"><span class="gD">no-reply@acme.example</span>
      <div class="a3s"><span class="gD" email="no-reply@acme.example">Acme</span>
        <table><tbody><tr jsmodel="x"><td><span email="no-reply@acme.example">Acme</span></td><td>Your code is 999000</td></tr></tbody></table>
        Your code is 444555 from no-reply@acme.example</div></div>`
    + gmail(gmailRow('338226', null, 'no-reply@acme.example'),
      `<tr jsmodel="t"><td><span email="no-reply@acme.example">Acme</span>, <span email="x@other.example">X</span></td><td>Your code: 777888</td></tr>`));
  await nothingFor(await openSite(context, 'acme.example'));
  expect(await offer(popup)).toMatchObject({ from: null });
});

test("an opened message's own sender counts", async ({ context, extensionId }) => {
  await setup(context, extensionId);
  await openMail(context, `<div role="main"><div class="adn"><span class="gD" email="no-reply@acme.example">Acme</span>
    <div class="a3s">Your code is 604281</div></div></div>`);
  await expect(code(await openSite(context, 'acme.example'))).toHaveValue('604281', { timeout: 8000 });
});

test("Proton: the sender cell's address, not the name shown", async ({ context, extensionId }) => {
  await setup(context, extensionId);
  await openMail(context, `<div data-element-id="a"><span data-testid="message-column:sender-address">
    <span title="no-reply@acme.example" data-testid="message-column:sender-address">no-reply@other.example</span></span>
    <span>Your verification code: 193847</span></div>`, 'proton');
  await nothingFor(await openSite(context, 'other.example'));
  await expect(code(await openSite(context, 'acme.example'))).toHaveValue('193847', { timeout: 8000 });
});

test('auto-fill off: nothing is written before a real click', async ({ context, extensionId }) => {
  const popup = await setup(context, extensionId, { emailAutoFill: false });
  await openMail(context, gmail(gmailRow('338226', 'no-reply@acme.example')));
  const site = await openSite(context, 'acme.example');
  const banner = site.locator('#otpilot-email-banner');
  await expect((await ui(site, 'email')).locator('body')).toContainText('Email code ready', { timeout: 8000 });
  await (await ui(site, 'email')).locator('.otpilot-fill-btn').evaluate(b => b.click()); // not the user's
  await site.waitForTimeout(500);
  await expect(code(site)).toHaveValue('');
  expect(await site.content()).not.toContain('338226');
  expect(await offer(popup)).toMatchObject({ code: '338226' });
  await press((await ui(site, 'email')).locator('.otpilot-fill-btn'));
  await expect(code(site)).toHaveValue('338226');
});

// The local stand-in for a webmail needs the development flag.
test('without the development flag no local webmail is read', async ({ context, extensionId }) => {
  const popup = await context.newPage();
  await popup.goto(`chrome-extension://${extensionId}/popup.html`);
  await seedLocked(popup);
  const urls = await popup.evaluate(async () => {
    await new Promise((r, j) => { const s = document.createElement('script'); s.src = 'emailCodes.js'; s.onload = r; s.onerror = j; document.head.appendChild(s); });
    const check = c => ['http://localhost:8765/', 'http://127.0.0.1/', 'https://mail.google.com/mail/', 'http://mail.google.com/']
      .map(u => EmailCodes.isWebmailUrl(u, c));
    return { flag: check({ DEV_LOCAL_WEBMAIL: true }), without: check({}) };
  });
  expect(urls).toEqual({ flag: [true, true, true, false], without: [false, false, true, false] });

  const [worker] = context.serviceWorkers();
  await worker.evaluate(() => { delete CONFIG.DEV_LOCAL_WEBMAIL; });
  await openMail(context, gmail(gmailRow('338226', 'no-reply@acme.example')));
  await nothingFor(await openSite(context, 'acme.example'));
  expect(await worker.evaluate(() => _webmailCodes)).toEqual([]);
});

// ── Gmail's feed ──

const feed = (...entries) => `<?xml version="1.0" encoding="UTF-8"?><feed version="0.3" xmlns="http://purl.org/atom/ns#">
  <title>Gmail - Inbox for me@gmail.com</title>${entries.join('')}</feed>`;
const entry = (code, id, at = Date.now()) => `<entry><title>Your code</title><summary>Your verification code is ${code}</summary>
  <link rel="alternate" href="https://mail.google.com/mail?message_id=${id}&amp;view=conv" type="text/html" />
  <issued>${new Date(at).toISOString()}</issued><author><name>Acme</name><email>no-reply@acme.example</email></author></entry>`;

// The feed answers what `entries` holds at the time.
async function routeFeed(context, entries) {
  await context.route('https://mail.google.com/**', r => new URL(r.request().url()).pathname === '/mail/u/0/feed/atom'
    ? r.fulfill({ contentType: 'application/atom+xml; charset=UTF-8', body: feed(...entries) })
    : r.fulfill({ status: 401, body: '' }));
}

// A change in the page, so the code field is looked at again.
const touch = site => site.evaluate(() => document.body.appendChild(document.createElement('p')));

test('the feed: http and sandboxed documents get nothing', async ({ context, extensionId }) => {
  await setup(context, extensionId);
  await routeFeed(context, [entry('482913', 'a1')]);
  await nothingFor(await openSite(context, 'acme.example', 'http'));
  await context.route('https://files.acme.example/**', r => r.fulfill({
    contentType: 'text/html', headers: { 'Content-Security-Policy': 'sandbox allow-scripts' },
    body: '<!doctype html><title>x</title><body><input name="otp" autocomplete="one-time-code" maxlength="6">',
  }));
  const boxed = await context.newPage();
  await boxed.goto('https://files.acme.example/');
  await nothingFor(boxed);
  await expect(code(await openSite(context, 'acme.example'))).toHaveValue('482913', { timeout: 8000 });
});

test('an email handed out from a tab is not handed out again by the feed; a later one is', async ({ context, extensionId }) => {
  await setup(context, extensionId);
  const entries = [];
  await routeFeed(context, entries);
  const sentAt = Date.now() - 5000;
  await openMail(context, gmail(gmailRow('338226', 'no-reply@acme.example')));
  await expect(code(await openSite(context, 'acme.example'))).toHaveValue('338226', { timeout: 8000 });
  entries.push(entry('338226', 'a1', sentAt)); // the feed catches up with it
  await new Promise(r => setTimeout(r, 4500)); // past the feed's cache
  await nothingFor(await openSite(context, 'www.acme.example'));
  entries.push(entry('338226', 'a2'));
  await expect(code(await openSite(context, 'login.acme.example'))).toHaveValue('338226', { timeout: 10000 });
});

test('an older email is never handed out after a newer one', async ({ context, extensionId }) => {
  await setup(context, extensionId);
  await routeFeed(context, [entry('111111', 'a1', Date.now() - 60_000), entry('222222', 'a2')]);
  await expect(code(await openSite(context, 'acme.example'))).toHaveValue('222222', { timeout: 8000 });
  await nothingFor(await openSite(context, 'www.acme.example'));
});

test('a code sent again: filled over our own, kept in the popup over anything else', async ({ context, extensionId }) => {
  const popup = await setup(context, extensionId);
  const entries = [entry('111111', 'a1')];
  await routeFeed(context, entries);
  const site = await openSite(context, 'acme.example');
  await expect(code(site)).toHaveValue('111111', { timeout: 8000 });
  entries.push(entry('222222', 'a2'));
  await site.waitForTimeout(4500); // past the feed's cache
  await touch(site);
  await expect(code(site)).toHaveValue('222222', { timeout: 8000 });
  await code(site).fill('999');
  entries.push(entry('333333', 'a3'));
  await site.waitForTimeout(4500);
  await touch(site);
  await expect.poll(() => offer(popup), { timeout: 8000 }).toMatchObject({ code: '333333', own: true });
  await expect(code(site)).toHaveValue('999');
});

test('auto-fill off: a newer code replaces the banner, and another sender never takes its place', async ({ context, extensionId }) => {
  const popup = await setup(context, extensionId, { emailAutoFill: false });
  const entries = [entry('111111', 'a1')];
  await routeFeed(context, entries);
  await openMail(context, gmail(gmailRow('555555', 'no-reply@other.example')));
  const site = await openSite(context, 'acme.example');
  const banner = site.locator('#otpilot-email-banner');
  await expect(banner).toBeVisible({ timeout: 8000 });
  await site.waitForTimeout(4500);
  await touch(site);
  await site.waitForTimeout(1000);
  expect(await offer(popup)).toMatchObject({ code: '111111', own: true });
  entries.push(entry('222222', 'a2'));
  await site.waitForTimeout(4000);
  await touch(site);
  await expect.poll(() => offer(popup), { timeout: 8000 }).toMatchObject({ code: '222222' });
  await press((await ui(site, 'email')).locator('.otpilot-fill-btn'));
  await expect(code(site)).toHaveValue('222222');
});

test('a copied code is not offered again', async ({ context, extensionId }) => {
  const popup = await setup(context, extensionId);
  await openMail(context, gmail(gmailRow('338226', 'no-reply@other.example')));
  const site = await openSite(context, 'acme.example'); // polls every 3 s
  await expect.poll(() => offer(popup), { timeout: 8000 }).toMatchObject({ code: '338226' });
  await popup.reload();
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await popup.locator('#home-mail-code').getByRole('button', { name: 'Copy' }).click();
  await expect(popup.locator('#home-mail-code')).toBeHidden();
  await site.waitForTimeout(7000);
  expect(await offer(popup)).toBeNull();
});

test('a delivery stays recorded for the session, the least recently seen dropped first', async ({ context, extensionId }) => {
  await setup(context, extensionId);
  const [worker] = context.serviceWorkers();
  const kept = await worker.evaluate(async () => {
    const day = 86_400_000;
    const old = Object.fromEntries(Array.from({ length: 500 }, (_, i) => [`x.example|${1000 + i}`, { at: 1, seen: Date.now() - day + i }]));
    old['acme.example|338226'] = { at: 1, seen: 1 }; // the oldest, still on screen
    await chrome.storage.session.set({ usedTabCodes: old });
    rememberWebmailCodes([{ code: '338226', from: 'no-reply@acme.example', where: 'body' }]);
    const again = await takeWebmailCode('acme.example', 6);
    await markCodeUsed('other.example', '424242');
    const used = await usedTabCodes();
    return { again, size: Object.keys(used).length, seen: 'acme.example|338226' in used, dropped: !('x.example|1000' in used) };
  });
  expect(kept).toEqual({ again: null, size: 500, seen: true, dropped: true });
});

test("the webmail's notice: once per code, and it says when to open OTPilot", async ({ context, extensionId }) => {
  await setup(context, extensionId);
  const mail = await openMail(context, gmail(gmailRow('338226', 'no-reply@acme.example')));
  const notice = mail.locator('#otpilot-email-detected');
  await expect(notice).toContainText('detected code 338226');
  await expect(notice).toHaveCount(0, { timeout: 8000 });
  await nothingFor(await openSite(context, 'other.example')); // scans the tab every 3 s
  await expect(notice).toHaveCount(0);
  await mail.evaluate(h => { document.body.innerHTML = h; }, gmail(gmailRow('777000', null)));
  await expect(notice).toContainText('open OTPilot');
  await expect(notice).not.toContainText('detected');
});
