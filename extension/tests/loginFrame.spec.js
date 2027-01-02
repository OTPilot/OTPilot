import { test, expect, seedUnlocked, waitForVault, writeAccounts, TEST_PASSWORD, UNLOCK_MS } from './fixtures.js';
import { press, ui, unlockFrom, askWindow, askUnlock, confirmFrom } from './pageUi.js';

// A sign-in form inside a same-site iframe (App Store Connect frames Apple's
// idmsa.apple.com): frameForms.js asks the background, which loads forms.js
// there only when the frame and its page are the same site; a login fills
// there only when it covers both hosts; a sign-in typed there is offered on
// the page. *.localhost resolves to this machine: app.otp.localhost (the
// page) and id.otp.localhost (the frame) are one site (otp.localhost).

const PORT = 8765;
const page = (host, frameHost) =>
  `http://${host}:${PORT}/test/frame-top.html?frame=${encodeURIComponent(`http://${frameHost}:${PORT}/test/frame-login.html`)}`;
const APP = 'app.otp.localhost';
const ID = 'id.otp.localhost';

async function vaultWith(context, extensionId, accounts) {
  const popup = await context.newPage();
  await popup.goto(`chrome-extension://${extensionId}/popup.html`);
  await popup.evaluate(() => Promise.all([chrome.storage.local.clear(), chrome.storage.session.clear()]));
  await seedUnlocked(popup, { accounts: [] });
  await popup.reload();
  await waitForVault(popup);
  if (accounts.length) await writeAccounts(popup, accounts);
  return popup;
}

const logins = popup => popup.evaluate(async () =>
  (await VaultStore.readAll(await VaultKeys.getKey())).items
    .filter(i => i.type === 'login')
    .map(i => ({ title: i.title, urls: i.urls, username: Vault.getValue(i, 'username'), password: Vault.getValue(i, 'password') })));

const apple = { name: 'Apple ID', email: 'me@apple.test', secret: '', password: 'fr4me-pass!' };

test('a login covering the page and its same-site frame is offered and filled inside the frame', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId, [{ ...apple, urls: 'otp.localhost' }]);
  const site = await context.newPage();
  await site.goto(page(APP, ID));
  const frame = site.frameLocator('#signin');
  const overlay = frame.locator('#otpilot-login-fill');
  await expect(overlay).toBeVisible();
  await expect((await ui(site, 'offer')).locator('body')).toContainText('Apple ID');
  await expect(frame.locator('input[name="password"]')).toHaveValue('');
  const win = await askWindow(context, (await ui(site, 'offer')).locator('.otpilot-login-choice'));
  // The window says where, by the browser's hosts, and which login; nothing is filled yet.
  await expect(win.locator('#lock-confirm-title')).toHaveText('Sign in with Apple ID — me@apple.test?');
  await expect(win.locator('#lock-confirm-frame')).toHaveText(`Page: ${APP}\nSign-in frame: ${ID}`);
  await expect(frame.locator('input[name="password"]')).toHaveValue('');
  await win.locator('#lock-confirm-btn').click();
  await expect(frame.locator('input[name="email"]')).toHaveValue('me@apple.test');
  await expect(frame.locator('input[name="password"]')).toHaveValue('fr4me-pass!');
});

test('locked: unlocked in OTPilot\'s window, the login is filled inside the frame', async ({ context, extensionId }) => {
  const popup = await vaultWith(context, extensionId, [{ ...apple, urls: 'otp.localhost', autoLogin: false }]);
  await popup.evaluate(() => VaultLock.lock());
  const site = await context.newPage();
  await site.goto(page(APP, ID));
  await unlockFrom(context, (await ui(site, 'offer')).locator('.otpilot-login-unlock'), TEST_PASSWORD);
  await expect(site.frameLocator('#signin').locator('input[name="password"]')).toHaveValue('fr4me-pass!', { timeout: UNLOCK_MS });
});

test('a login covering only one of the two hosts is not offered in the frame', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId, [{ ...apple, urls: ID }]);
  const site = await context.newPage();
  await site.goto(page(APP, ID));
  const frame = site.frameLocator('#signin');
  // forms.js runs there (its badge shows), but nothing is offered.
  await expect(frame.locator('.otpilot-field-badge').first()).toBeVisible();
  await site.waitForTimeout(800);
  await expect(frame.locator('#otpilot-login-fill')).toHaveCount(0);
});

test("another site's sign-in frame gets nothing", async ({ context, extensionId }) => {
  await vaultWith(context, extensionId, [{ ...apple, urls: 'otp.localhost\nother.localhost' }]);
  const site = await context.newPage();
  await site.goto(page('app.other.localhost', ID));
  const frame = site.frameLocator('#signin');
  await expect(frame.locator('input[name="password"]')).toBeVisible();
  await site.waitForTimeout(1500);
  await expect(frame.locator('.otpilot-field-badge')).toHaveCount(0);
  await expect(frame.locator('#otpilot-login-fill')).toHaveCount(0);
});

test('a sign-in typed in the frame is offered on the page and saved for both hosts', async ({ context, extensionId }) => {
  const popup = await vaultWith(context, extensionId, []);
  const site = await context.newPage();
  await site.goto(page(APP, ID));
  const frame = site.frameLocator('#signin');
  await expect(frame.locator('.otpilot-field-badge').first()).toBeVisible();
  await frame.locator('input[name="email"]').fill('new@apple.test');
  await frame.locator('input[name="password"]').fill('n3w-fr4me!');
  await frame.getByRole('button', { name: 'Sign in' }).click();
  await expect(frame.locator('body')).toContainText('Signed in');

  const offer = site.locator('#otpilot-login-save'); // on the page, not in the frame
  await expect(offer).toBeVisible();
  await expect((await ui(site, 'save')).locator('body')).toContainText(`Save this login for ${APP}?`);
  await expect((await ui(site, 'save')).locator('.otpilot-save-site')).toHaveText(`Also saves it for ${ID}`);
  // The page's DOM gets neither the password nor the username typed in the frame.
  const html = await site.locator('body').innerHTML();
  expect(html).not.toContain('n3w-fr4me!');
  expect(html).not.toContain('new@apple.test');
  await press((await ui(site, 'save')).locator('.otpilot-save-confirm'));
  await expect.poll(() => logins(popup)).toEqual([
    { title: APP, urls: [`${APP}:${PORT}`, ID], username: 'new@apple.test', password: 'n3w-fr4me!' },
  ]);

  // Saved that way, it's offered in the frame next time.
  await site.goto(page(APP, ID));
  await expect((await ui(site, 'offer')).locator('body')).toContainText('new@apple.test');
});

test("signing in through the frame with a login saved for the page adds the frame's host to it", async ({ context, extensionId }) => {
  const popup = await vaultWith(context, extensionId, [{ ...apple, urls: APP }]);
  const site = await context.newPage();
  await site.goto(page(APP, ID));
  const frame = site.frameLocator('#signin');
  await expect(frame.locator('.otpilot-field-badge').first()).toBeVisible();
  await frame.locator('input[name="email"]').fill('me@apple.test');
  await frame.locator('input[name="password"]').fill('fr4me-pass!');
  await frame.getByRole('button', { name: 'Sign in' }).click();

  const offer = site.locator('#otpilot-login-save');
  await expect((await ui(site, 'save')).locator('body')).toContainText('Use Apple ID to sign in here too?');
  await expect((await ui(site, 'save')).locator('.otpilot-save-site')).toHaveText(`Also adds ${ID}`);
  await press((await ui(site, 'save')).locator('.otpilot-save-confirm'));
  await expect.poll(() => logins(popup)).toEqual([
    { title: 'Apple ID', urls: [APP, ID], username: 'me@apple.test', password: 'fr4me-pass!' },
  ]);
});

test("a password update from the frame names the host it adds, for the login and for a new one", async ({ context, extensionId }) => {
  await vaultWith(context, extensionId, [{ ...apple, urls: APP }]);
  const site = await context.newPage();
  await site.goto(page(APP, ID));
  const frame = site.frameLocator('#signin');
  await expect(frame.locator('.otpilot-field-badge').first()).toBeVisible();
  await frame.locator('input[name="email"]').fill('me@apple.test');
  await frame.locator('input[name="password"]').fill('changed-pass!');
  await frame.getByRole('button', { name: 'Sign in' }).click();
  const offer = site.locator('#otpilot-login-save');
  await expect((await ui(site, 'save')).locator('body')).toContainText('Update the password for Apple ID?');
  await expect((await ui(site, 'save')).locator('.otpilot-save-site')).toHaveText(`Also adds ${ID}`);
  await press((await ui(site, 'save')).locator('.otpilot-save-new'));
  await expect((await ui(site, 'save')).locator('.otpilot-save-site')).toHaveText(`Also saves it for ${ID}`);
});

test('the background serves a frame only on the same site as its page, over https (or this machine)', async ({ context }) => {
  let [worker] = context.serviceWorkers();
  if (!worker) worker = await context.waitForEvent('serviceworker');
  const r = await worker.evaluate(() => {
    const s = (url, top, frameId = 3) => formSender({ tab: { id: 1, url: top }, frameId, url, origin: new URL(url).origin });
    return {
      sameSite: s('https://idmsa.apple.com/auth', 'https://appstoreconnect.apple.com/login'),
      otherSite: s('https://idmsa.apple.com/auth', 'https://evil.example/'),
      plainHttp: s('http://idmsa.apple.com/auth', 'https://appstoreconnect.apple.com/'),
      sharedHosting: s('https://a.github.io/', 'https://b.github.io/'),
      top: s('https://appstoreconnect.apple.com/login', 'https://appstoreconnect.apple.com/login', 0),
      covers: coversAll(['appstoreconnect.apple.com', 'idmsa.apple.com'], s('https://idmsa.apple.com/auth', 'https://appstoreconnect.apple.com/login')),
      coversOne: coversAll(['appstoreconnect.apple.com'], s('https://idmsa.apple.com/auth', 'https://appstoreconnect.apple.com/login')),
    };
  });
  expect(r.sameSite).toEqual({ host: 'idmsa.apple.com', top: 'appstoreconnect.apple.com', hosts: ['idmsa.apple.com', 'appstoreconnect.apple.com'], frame: true });
  expect([r.otherSite, r.plainHttp, r.sharedHosting]).toEqual([null, null, null]);
  expect(r.top).toEqual({ host: 'appstoreconnect.apple.com', hosts: ['appstoreconnect.apple.com'] });
  expect([r.covers, r.coversOne]).toEqual([true, false]);
  // An ancestor of another site (a frame of the site inside someone else's frame): nothing is loaded.
  const injected = await worker.evaluate(() => injectFrameForms(
    { tab: { id: 1, url: 'https://appstoreconnect.apple.com/' }, frameId: 3, url: 'https://idmsa.apple.com/auth', origin: 'https://idmsa.apple.com' },
    ['https://evil.example', 'https://appstoreconnect.apple.com']));
  expect(injected).toBe(false);
});

const spaPage = then => `http://${APP}:${PORT}/test/frame-top.html?frame=${encodeURIComponent(`http://${ID}:${PORT}/test/frame-login-spa.html?then=${then}`)}`;

test('an app that removes its sign-in frame once signed in still gets the offer', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId, []);
  const site = await context.newPage();
  await site.goto(spaPage('remove'));
  const frame = site.frameLocator('#signin');
  await expect(frame.locator('.otpilot-field-badge').first()).toBeVisible();
  await frame.locator('input[name="email"]').fill('spa@apple.test');
  await frame.locator('input[name="password"]').fill('spa-fr4me!');
  await frame.getByRole('button', { name: 'Sign in' }).click();
  await expect(site.locator('#signin')).toHaveCount(0);
  await expect((await ui(site, 'save')).locator('body')).toContainText(`Save this login for ${APP}?`);
});

test('a rejected password in the frame is never offered, even when another frame of the site loads', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId, [{ ...apple, urls: 'otp.localhost' }]);
  const site = await context.newPage();
  await site.goto(spaPage('reject'));
  const frame = site.frameLocator('#signin');
  await expect(frame.locator('.otpilot-field-badge').first()).toBeVisible();
  await frame.locator('input[name="email"]').fill('me@apple.test');
  await frame.locator('input[name="password"]').fill('wrong-pass');
  await frame.locator('input[name="password"]').press('Enter'); // the login offer covers the button
  await expect(site.locator('#other')).toHaveCount(1);
  await expect(site.frameLocator('#other').locator('body')).toContainText('Signed in');
  await site.waitForTimeout(3000); // the frame's own 2 s check, and the page's
  await expect(site.locator('#otpilot-login-save')).toHaveCount(0);
});

test("a login saved only for the frame's host never gets the page's host (a page framing another tenant's sign-in)", async ({ context, extensionId }) => {
  const popup = await vaultWith(context, extensionId, [{ ...apple, urls: ID }]);
  const site = await context.newPage();
  await site.goto(page(APP, ID));
  const frame = site.frameLocator('#signin');
  await expect(frame.locator('.otpilot-field-badge').first()).toBeVisible();
  await frame.locator('input[name="email"]').fill('me@apple.test');
  await frame.locator('input[name="password"]').fill('fr4me-pass!');
  await frame.getByRole('button', { name: 'Sign in' }).click();
  const offer = site.locator('#otpilot-login-save');
  // Only a new login of its own, never "use Apple ID here too".
  await expect((await ui(site, 'save')).locator('body')).toContainText(`Save this login for ${APP}?`);
  await expect((await ui(site, 'save')).locator('body')).not.toContainText('here too');
  await press((await ui(site, 'save')).locator('.otpilot-save-later'));
  expect((await logins(popup)).map(l => l.urls)).toEqual([[ID]]);
});

test('a rejected keypad PIN in the frame (read-only, filled after first sight) holds back the offer', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId, [{ name: 'Bank', email: 'me@bank.test', secret: '', password: '1111', urls: 'otp.localhost' }]);
  const site = await context.newPage();
  await site.goto(`http://${APP}:${PORT}/test/frame-top.html?frame=${encodeURIComponent(`http://${ID}:${PORT}/test/frame-pin.html`)}`);
  const frame = site.frameLocator('#signin');
  await expect(frame.locator('.otpilot-field-badge').first()).toBeVisible();
  await site.keyboard.press('Escape');
  await frame.locator('input[name="user"]').fill('me@bank.test');
  await frame.locator('input[name="user"]').press('Escape'); // (the login menu would lie over the keys)
  for (const d of '2468') await frame.locator('.key', { hasText: d }).click();
  await frame.locator('input[name="user"]').press('Enter');
  await expect(site.locator('#other')).toHaveCount(1);
  await site.waitForTimeout(3000);
  await expect(site.locator('#otpilot-login-save')).toHaveCount(0);
});

test('an IP address is its own site, and plain http is trusted only on this machine', async ({ context }) => {
  let [worker] = context.serviceWorkers();
  if (!worker) worker = await context.waitForEvent('serviceworker');
  const r = await worker.evaluate(() => {
    const s = (url, top) => formSender({ tab: { id: 1, url: top }, frameId: 3, url, origin: new URL(url).origin });
    return {
      ipOctets: s('https://192.168.1.5/login', 'https://203.0.1.5/'),
      ipSame: !!s('https://192.168.1.5/login', 'https://192.168.1.5/'),
      lanHttp: s('http://192.168.1.5/login', 'http://192.168.1.5/'),
      loopHttp: !!s('http://id.otp.localhost/login', 'http://app.otp.localhost/'),
      publicIpLocal: isLocalHost('203.0.1.5'),
      lanLocal: isLocalHost('192.168.1.5'),
    };
  });
  expect(r).toEqual({ ipOctets: null, ipSame: true, lanHttp: null, loopHttp: true, publicIpLocal: false, lanLocal: true });
});

test('same site is decided by the Public Suffix List: each tenant of a shared or registry-sold host is its own site', async ({ context }) => {
  let [worker] = context.serviceWorkers();
  if (!worker) worker = await context.waitForEvent('serviceworker');
  const r = await worker.evaluate(() => ({
    apple: sameSite('idmsa.apple.com', 'appstoreconnect.apple.com'),
    ukCom: sameSite('a.uk.com', 'b.uk.com'),
    tunnel: sameSite('a.trycloudflare.com', 'b.trycloudflare.com'),
    pages: sameSite('a.github.io', 'b.github.io'),
    bank: sameSite('online.bbva.com.ar', 'www.bbva.com.ar'),
    coUk: sameSite('www.google.co.uk', 'accounts.google.co.uk'),
    ipOctets: sameSite('192.168.1.5', '203.0.1.5'),
    // Shared hosts the PSL lacks stay split by our own list (a floor on it).
    wordpress: sameSite('evil.wordpress.com', 'login.wordpress.com'),
    squarespace: sameSite('a.squarespace.com', 'b.squarespace.com'),
    wpCode: EmailCodes.fromSite({ authorEmail: 'login@wordpress.com' }, 'evil.wordpress.com'),
    // The Gmail code check (EmailCodes.fromSite) uses the list too, in the background.
    email: EmailCodes.registrableDomain('mail.a.uk.com'),
    updated: /^\d{4}-\d{2}-\d{2}$/.test(PublicSuffix.updated),
  }));
  expect(r).toEqual({ apple: true, ukCom: false, tunnel: false, pages: false, bank: true, coUk: true, ipOctets: false, wordpress: false, squarespace: false, wpCode: false, email: 'a.uk.com', updated: true });
});

test("a sign-in in the frame with a shared login saved for the frame's host gets no personal Save offer", async ({ context, extensionId }) => {
  const popup = await vaultWith(context, extensionId, []);
  await popup.evaluate(async id => {
    const cid = crypto.randomUUID();
    const ck = VaultCrypto.b64e(VaultCrypto.generateKey());
    const item = Vault.newItem('login', { title: 'Team Apple ID', urls: [id] });
    Vault.getField(item, 'username').value = 'team@apple.test';
    Vault.getField(item, 'password').value = 'team-pass';
    await chrome.storage.local.set({ [`cr:${cid}:${item.id}`]: await VaultCrypto.encryptItem(item, ck) });
    await chrome.storage.session.set({ sharedKeysOf: 'user-me', collectionKeys: { [cid]: ck }, sharedKeysReady: 'user-me' });
    await chrome.storage.local.set({ cloudSession: { user: { id: 'user-me' }, access_token: 't', expires_at: 4102444800000 } });
  }, ID);
  const site = await context.newPage();
  await site.goto(page(APP, ID));
  const frame = site.frameLocator('#signin');
  await expect(frame.locator('.otpilot-field-badge').first()).toBeVisible();
  await frame.locator('input[name="email"]').fill('team@apple.test');
  await frame.locator('input[name="password"]').fill('changed-pass');
  await frame.getByRole('button', { name: 'Sign in' }).click();
  await expect(frame.locator('body')).toContainText('Signed in');
  await site.waitForTimeout(2500);
  await expect(site.locator('#otpilot-login-save')).toHaveCount(0);
  expect(await logins(popup)).toEqual([]);
});

test('a username typed in the frame, with the password then typed on the page, is not shown in the offer', async ({ context, extensionId }) => {
  const popup = await vaultWith(context, extensionId, []);
  const site = await context.newPage();
  // The page on the frame's parent host (otp.localhost ⊃ id.otp.localhost): a related host.
  await site.goto(`http://otp.localhost:${PORT}/test/frame-top.html?frame=${encodeURIComponent(`http://${ID}:${PORT}/test/frame-user.html`)}`);
  const frame = site.frameLocator('#signin');
  await expect(frame.locator('.otpilot-field-badge').first()).toBeVisible();
  await frame.locator('input[name="email"]').fill('widget@apple.test');
  await frame.locator('input[name="email"]').press('Enter');
  await site.locator('input[name="password"]').fill('p4ge-pass!');
  await site.getByRole('button', { name: 'Sign in' }).click();
  await expect(site).toHaveURL(/welcome\.html/);
  const offer = site.locator('#otpilot-login-save');
  await expect((await ui(site, 'save')).locator('body')).toContainText('Save this login for otp.localhost?');
  expect(await site.locator('body').innerHTML()).not.toContain('widget@apple.test');
  // Saved, it still gets the username.
  await press((await ui(site, 'save')).locator('.otpilot-save-confirm'));
  await expect.poll(async () => (await logins(popup)).map(l => l.username)).toEqual(['widget@apple.test']);
});

// ── Confirmed in OTPilot's window ────────────────────────────────────────
const held = { ...apple, urls: 'otp.localhost', autoLogin: false };
const second = { ...held, name: 'Apple work', email: 'work@apple.test', password: 'w0rk-pass' };
const framed = site => site.frameLocator('#signin');
const framePassword = site => framed(site).locator('input[name="password"]');
async function asked(context, extensionId, accounts = [held], { locked = false, url = page(APP, ID), which = '.otpilot-login-choice' } = {}) {
  const popup = await vaultWith(context, extensionId, accounts);
  if (locked) await popup.evaluate(() => VaultLock.lock());
  const site = await context.newPage();
  await site.goto(url);
  const button = (await ui(site, 'offer')).locator(locked ? '.otpilot-login-unlock' : which).first();
  const win = await (locked ? askUnlock : askWindow)(context, button);
  if (!locked) await expect(win.locator('#lock-confirm-btn')).toBeVisible();
  return { popup, site, win };
}
const unlockIn = async win => {
  await win.locator('#lock-password').fill(TEST_PASSWORD);
  await win.locator('#lock-login-btn').click();
};
const nothing = async (site, win) => {
  await expect(win.locator('#status-msg')).toContainText(`Nothing was done on ${APP}`, { timeout: UNLOCK_MS });
  await site.waitForTimeout(800);
  await expect(framePassword(site)).toHaveValue('');
};

test('cancelled, nothing is filled', async ({ context, extensionId }) => {
  const { site, win } = await asked(context, extensionId);
  const closed = win.waitForEvent('close');
  await win.locator('#lock-confirm-cancel').click();
  await closed;
  await site.waitForTimeout(800);
  await expect(framePassword(site)).toHaveValue('');
});

test('several logins: the one clicked comes chosen, and another can be picked', async ({ context, extensionId }) => {
  const { site, win } = await asked(context, extensionId, [held, second]);
  await expect(win.locator('#lock-confirm-pick option')).toHaveText(['Apple ID — me@apple.test', 'Apple work — work@apple.test']);
  await expect(win.locator('#lock-confirm-pick option:checked')).toHaveText('Apple ID — me@apple.test');
  await win.locator('#lock-confirm-pick').selectOption({ label: 'Apple work — work@apple.test' });
  await win.locator('#lock-confirm-btn').click();
  await expect(framePassword(site)).toHaveValue('w0rk-pass');
});

test('locked with several logins: picked while unlocking, in one step', async ({ context, extensionId }) => {
  const { site, win } = await asked(context, extensionId, [held, second], { locked: true });
  await expect(win.locator('#lock-frame')).toHaveText(`Page: ${APP}\nSign-in frame: ${ID}`);
  await win.locator('#lock-pick').selectOption({ label: 'Apple work' });
  await unlockIn(win);
  await expect(framePassword(site)).toHaveValue('w0rk-pass', { timeout: UNLOCK_MS });
});

test('locked with two logins of one name: told apart once unlocked, then confirmed', async ({ context, extensionId }) => {
  const { site, win } = await asked(context, extensionId, [held, { ...second, name: 'Apple ID' }], { locked: true });
  await unlockIn(win);
  await expect(win.locator('#lock-confirm-pick option')).toHaveText(['Apple ID — me@apple.test', 'Apple ID — work@apple.test'], { timeout: UNLOCK_MS });
  await expect(framePassword(site)).toHaveValue('');
  await win.locator('#lock-confirm-pick').selectOption({ label: 'Apple ID — work@apple.test' });
  await win.locator('#lock-confirm-btn').click();
  await expect(framePassword(site)).toHaveValue('w0rk-pass');
});

test('unlocked from somewhere else, the window asks to confirm', async ({ context, extensionId }) => {
  const { popup, site, win } = await asked(context, extensionId, [held], { locked: true });
  await popup.evaluate(p => VaultLock.unlock(p), TEST_PASSWORD);
  await expect(win.locator('#lock-confirm-btn')).toBeVisible({ timeout: UNLOCK_MS });
  await site.waitForTimeout(800);
  await expect(framePassword(site)).toHaveValue('');
  await win.locator('#lock-confirm-btn').click();
  await expect(framePassword(site)).toHaveValue('fr4me-pass!');
});

for (const [what, change] of [
  ['the frame went to another page', async ({ site }) => {
    await site.evaluate(() => { const f = document.getElementById('signin'); f.src = f.src + '#x'; f.src = f.src.replace('#x', '?again'); });
    await expect(framePassword(site)).toHaveValue('');
    await site.waitForTimeout(800);
  }],
  ['the frame was replaced', async ({ site }) => {
    await site.evaluate(() => { const f = document.getElementById('signin'); f.replaceWith(f.cloneNode()); });
    await site.waitForTimeout(800);
  }],
  ['the page was loaded again', async ({ site }) => { await site.reload(); await site.waitForTimeout(800); }],
  ['the login was renamed', async ({ popup }) => popup.evaluate(async () => {
    const key = await VaultKeys.getKey();
    const [a] = await VaultAccounts.load(key);
    await VaultAccounts.save([{ ...a, name: 'Other' }], key, [a._id]);
  })],
  ['two minutes went by', async ({ popup }) => popup.evaluate(async () => {
    const { unlockIntent } = await chrome.storage.session.get('unlockIntent');
    await chrome.storage.session.set({ unlockIntent: { ...unlockIntent, at: Date.now() - 121_000 } });
  })],
]) {
  test(`before confirming, ${what}: nothing is filled, and the window says so`, async ({ context, extensionId }) => {
    const all = await asked(context, extensionId);
    await change(all);
    await all.win.locator('#lock-confirm-btn').click();
    await nothing(all.site, all.win);
  });
}

test('a two-step sign-in in a frame: each step is confirmed', async ({ context, extensionId }) => {
  await context.route(`http://${ID}:${PORT}/test/two-*`, route => route.fulfill({ contentType: 'text/html',
    body: route.request().url().includes('two-user')
      ? '<form action="two-pass" method="get"><input type="email" name="email" autocomplete="username"><button>Next</button></form>'
      : '<form onsubmit="return false"><input type="password" name="password" autocomplete="current-password"><button>Sign in</button></form>' }));
  const url = `http://${APP}:${PORT}/test/frame-top.html?frame=${encodeURIComponent(`http://${ID}:${PORT}/test/two-user`)}`;
  const { site } = await asked(context, extensionId, [{ ...held, autoLogin: true }], { url }).then(async all => {
    await all.win.locator('#lock-confirm-btn').click();
    return all;
  });
  // (The username step is sent; the password step asks again.)
  await expect(framePassword(site)).toBeVisible();
  await expect(framePassword(site)).toHaveValue('');
  const win = await askWindow(context, (await ui(site, 'offer')).locator('.otpilot-login-choice'));
  await win.locator('#lock-confirm-btn').click();
  await expect(framePassword(site)).toHaveValue('fr4me-pass!');
});

const widget = (body) => context => context.route(`http://${ID}:${PORT}/test/widget`, route => route.fulfill({ contentType: 'text/html', body }));
const widgetPage = `http://${APP}:${PORT}/test/frame-top.html?frame=${encodeURIComponent(`http://${ID}:${PORT}/test/widget`)}`;

test('a saved answer in a frame is confirmed in OTPilot', async ({ context, extensionId }) => {
  await widget("<input name=email autocomplete=username> <label for=a>What is your mother's maiden name?</label> <input id=a name=answer type=text>")(context);
  await vaultWith(context, extensionId, [{ ...held, customFields: [{ id: 'q1', label: "What is your mother's maiden name?", value: 'Smith', kind: 'hidden', format: 'question', section: 'Security questions', custom: true }] }]);
  const site = await context.newPage();
  await site.goto(widgetPage);
  await framed(site).locator('.otpilot-field-badge[data-kind="answer"]').click();
  const win = await askWindow(context, (await ui(site, 'dropdown')).locator('.otpilot-answer-choice'));
  await expect(win.locator('#lock-confirm-title')).toHaveText('Fill your answer with Apple ID — me@apple.test?');
  await expect(framed(site).locator('#a')).toHaveValue('');
  await win.locator('#lock-confirm-btn').click();
  await expect(framed(site).locator('#a')).toHaveValue('Smith');
});

test('a generated password in a frame is confirmed in OTPilot', async ({ context, extensionId }) => {
  await widget('<form onsubmit="return false"><input type=email name=email><input type=password name=new autocomplete=new-password><button>Sign up</button></form>')(context);
  await vaultWith(context, extensionId, []);
  const site = await context.newPage();
  await site.goto(widgetPage);
  await expect(framed(site).locator('.otpilot-field-badge[data-kind="generate"]')).toHaveCount(1); // (OTPilot is there)
  await framed(site).locator('input[name=new]').focus();
  const frame = await ui(site, 'generate');
  await expect(frame.locator('.otpilot-gen-value')).toHaveText(/.{8,}/);
  const value = await frame.locator('.otpilot-gen-value').textContent();
  const win = await askWindow(context, frame.locator('.otpilot-gen-use'));
  await expect(win.locator('#lock-confirm-title')).toHaveText('Use a new password?');
  await expect(framed(site).locator('input[name=new]')).toHaveValue('');
  await win.locator('#lock-confirm-btn').click();
  await expect(framed(site).locator('input[name=new]')).toHaveValue(value);
});

// ── The window's details ─────────────────────────────────────────────────
const launches = popup => popup.evaluate(async () => Object.keys(await chrome.storage.session.get(null)).filter(k => k.startsWith('launch:')).length);
const intentOf = popup => popup.evaluate(async () => (await chrome.storage.session.get('unlockIntent')).unlockIntent || null);
const choiceFor = async (site, name) => (await ui(site, 'offer')).locator('.otpilot-login-choice', { hasText: name });

test('a second request comes chosen as clicked, whatever was chosen for the first', async ({ context, extensionId }) => {
  const { site, win } = await asked(context, extensionId, [held, second]);
  await expect(win.locator('#lock-confirm-pick option:checked')).toHaveText('Apple ID — me@apple.test');
  await site.bringToFront();
  await press(await choiceFor(site, 'Apple work'));
  await expect(win.locator('#lock-confirm-pick option:checked')).toHaveText('Apple work — work@apple.test');
  await win.locator('#lock-confirm-btn').click();
  await expect(framePassword(site)).toHaveValue('w0rk-pass');
});

test('an unlock typed with nothing waiting confirms nothing later', async ({ context, extensionId }) => {
  const { popup, site, win } = await asked(context, extensionId, [held], { locked: true });
  await popup.evaluate(() => chrome.storage.session.remove('unlockIntent'));
  await win.evaluate(() => showUnlockIntent());
  await unlockIn(win);
  await expect(win.locator('#lock-overlay')).toHaveClass(/hidden/, { timeout: UNLOCK_MS });
  await popup.evaluate(() => VaultLock.lock());
  await expect(win.locator('#lock-login')).toBeVisible();
  await site.bringToFront();
  await press((await ui(site, 'offer')).locator('.otpilot-login-unlock'));
  await expect(win.locator('#lock-frame')).toBeVisible();
  await popup.evaluate(p => VaultLock.unlock(p), TEST_PASSWORD);
  await expect(win.locator('#lock-confirm-btn')).toBeVisible({ timeout: UNLOCK_MS });
  await site.waitForTimeout(800);
  await expect(framePassword(site)).toHaveValue('');
});

for (const [how, act] of [
  ['a double click', async win => win.locator('#lock-confirm-btn').dblclick({ force: true })],
  ['clicks in a row', async win => {
    const b = await win.locator('#lock-confirm-btn').boundingBox();
    for (let i = 0; i < 8; i++) { await win.mouse.click(b.x + b.width / 2, b.y + b.height / 2); await win.waitForTimeout(200); }
  }],
  ['Enter at once', async win => { await win.locator('#lock-confirm-btn').focus(); await win.keyboard.press('Enter'); }],
]) {
  test(`${how} on the confirm button, as it appears, confirms nothing`, async ({ context, extensionId }) => {
    const { site, win } = await asked(context, extensionId);
    // (A new request: the wait starts over.)
    await site.bringToFront();
    await press(await choiceFor(site, 'Apple ID'));
    await win.bringToFront();
    await win.evaluate(() => armConfirm());
    await act(win);
    await site.waitForTimeout(800);
    await expect(framePassword(site)).toHaveValue('');
    expect(await win.evaluate(() => document.getElementById('lock-confirm').style.display)).toBe('');
  });
}

test('after the wait, Enter on the button confirms', async ({ context, extensionId }) => {
  const { site, win } = await asked(context, extensionId);
  await expect(win.locator('#lock-confirm-btn')).toBeEnabled();
  await win.locator('#lock-confirm-btn').focus();
  await win.keyboard.press('Enter');
  await expect(framePassword(site)).toHaveValue('fr4me-pass!');
});

test('a long host is cut from the left, its registrable domain in sight', async ({ context, extensionId }) => {
  const long = `${'a'.repeat(50)}.${'b'.repeat(50)}.otp.localhost`;
  const { win } = await asked(context, extensionId, [held], { url: page(long, ID) });
  const text = await win.locator('#lock-confirm-frame').textContent();
  expect(text.split('\n')[0]).toMatch(/^Page: …b+\.otp\.localhost$/);
});

const answered = { id: 'q1', label: "What is your mother's maiden name?", value: 'Smith', kind: 'hidden', format: 'question', section: 'Security questions', custom: true };

test('locked, a pick without a saved answer gives the ones that have it, with the question', async ({ context, extensionId }) => {
  await widget("<input name=email autocomplete=username> <label for=a>What is your mother's maiden name?</label> <input id=a name=answer type=text>")(context);
  const popup = await vaultWith(context, extensionId, [held, { ...second, customFields: [answered] }]);
  await popup.evaluate(() => VaultLock.lock());
  const site = await context.newPage();
  await site.goto(widgetPage);
  await framed(site).locator('.otpilot-field-badge[data-kind="answer"]').click();
  const win = await askUnlock(context, (await ui(site, 'dropdown')).locator('.otpilot-login-unlock'));
  await win.locator('#lock-pick').selectOption({ label: 'Apple ID' });
  await unlockIn(win);
  await expect(win.locator('#lock-confirm-title')).toHaveText('Fill your answer with Apple work — work@apple.test?', { timeout: UNLOCK_MS });
  await expect(win.locator('#lock-confirm-frame')).toContainText("Question: What is your mother's maiden name?");
  await expect(framed(site).locator('#a')).toHaveValue('');
  await win.locator('#lock-confirm-btn').click();
  await expect(framed(site).locator('#a')).toHaveValue('Smith');
});

test('before OTPilot is set up, a frame offers no password', async ({ context, extensionId }) => {
  await widget('<form><input type=email name=email><input type=password name=new autocomplete=new-password><button>Sign up</button></form>')(context);
  const popup = await context.newPage();
  await popup.goto(`chrome-extension://${extensionId}/popup.html`);
  await popup.evaluate(() => Promise.all([chrome.storage.local.clear(), chrome.storage.session.clear()]));
  const site = await context.newPage();
  await site.goto(widgetPage);
  await framed(site).locator('input[name=new]').focus();
  await site.waitForTimeout(1500);
  await expect(framed(site).locator('#otpilot-password-suggest, .otpilot-field-badge[data-kind="generate"]')).toHaveCount(0);
});

for (const [when, end] of [
  ['its card closes', async ({ site }) => framed(site).locator('body').click({ position: { x: 5, y: 5 } })],
  ['the vault locks', async ({ popup }) => popup.evaluate(() => VaultLock.lock())],
  ['its time is up', async ({ popup }) => popup.evaluate(async () => {
    const { unlockIntent } = await chrome.storage.session.get('unlockIntent');
    await chrome.storage.session.set({ unlockIntent: { ...unlockIntent, at: Date.now() - 121_000 } });
    await chrome.alarms.create('otpilot-unlock-expiry', { when: Date.now() });
  })],
]) {
  test(`what waits is deleted when ${when}`, async ({ context, extensionId }) => {
    await widget('<input name=email autocomplete=username><input type=password name=new autocomplete=new-password>')(context);
    const popup = await vaultWith(context, extensionId, []);
    const site = await context.newPage();
    await site.goto(widgetPage);
    await expect(framed(site).locator('.otpilot-field-badge[data-kind="generate"]')).toHaveCount(1); // (OTPilot is there)
  await framed(site).locator('input[name=new]').focus();
    await askWindow(context, (await ui(site, 'generate')).locator('.otpilot-gen-use'));
    await expect.poll(() => intentOf(popup)).not.toBeNull();
    expect(await popup.evaluate(async () => (await chrome.alarms.get('otpilot-unlock-expiry'))?.scheduledTime - Date.now())).toBeGreaterThan(100_000);
    await site.bringToFront();
    await end({ popup, site });
    await expect.poll(() => intentOf(popup), { timeout: 45_000 }).toBeNull();
  });
}

test('Open & sign in: a sign-in frame shows its offer, and neither fills nor uses the launch up', async ({ context, extensionId }) => {
  const url = page(APP, ID).replace('http://', '');
  const popup = await vaultWith(context, extensionId, [{ ...apple, urls: `${url}\notp.localhost` }]);
  const opened = context.waitForEvent('page');
  const [a] = await popup.evaluate(async () => VaultAccounts.load(await VaultKeys.getKey()));
  expect(await popup.evaluate(id => chrome.runtime.sendMessage({ action: 'vaultLaunch', id }), a._id)).toEqual({ ok: true });
  const site = await opened;
  await expect((await ui(site, 'offer')).locator('.otpilot-login-choice')).toBeVisible();
  await site.waitForTimeout(1500);
  await expect(framePassword(site)).toHaveValue('');
  expect(await popup.evaluate(async () => Object.keys(await chrome.storage.session.get(null)).filter(k => k.startsWith('launch:')).length)).toBe(1);
  await confirmFrom(context, (await ui(site, 'offer')).locator('.otpilot-login-choice'));
  await expect(framePassword(site)).toHaveValue('fr4me-pass!');
  // The password is out: nothing waits, and a form on the page stays empty.
  expect(await launches(popup)).toBe(0);
  await site.evaluate(() => {
    document.body.insertAdjacentHTML('afterbegin', '<form onsubmit="return false"><input name="email" autocomplete="username"><input name="password" type="password"><button>Sign in</button></form>');
  });
  await site.waitForTimeout(1500);
  await expect(site.locator('input[name=password]')).toHaveValue('');
});

test('Open & sign in: a sign-in frame offers a login with Auto-fill off, only while it waits', async ({ context, extensionId }) => {
  const url = page(APP, ID).replace('http://', '');
  const popup = await vaultWith(context, extensionId, [{ ...apple, autofill: false, autoLogin: false, urls: `${url}\notp.localhost` }]);
  const plain = await context.newPage();
  await plain.goto(page(APP, ID));
  await expect(framed(plain).locator('.otpilot-field-badge').first()).toBeVisible();
  await plain.waitForTimeout(800);
  await expect(framed(plain).locator('#otpilot-login-fill')).toHaveCount(0);
  await plain.close();

  const opened = context.waitForEvent('page');
  const [a] = await popup.evaluate(async () => VaultAccounts.load(await VaultKeys.getKey()));
  await popup.evaluate(id => chrome.runtime.sendMessage({ action: 'vaultLaunch', id }), a._id);
  const site = await opened;
  const waiting = () => popup.evaluate(async () => Object.entries(await chrome.storage.session.get(null)).find(([k]) => k.startsWith('launch:'))?.[1]);
  await expect((await ui(site, 'offer')).locator('.otpilot-login-choice')).toBeVisible();
  const before = await waiting();
  await confirmFrom(context, (await ui(site, 'offer')).locator('.otpilot-login-choice'));
  await expect(framePassword(site)).toHaveValue('fr4me-pass!');
  expect(before).toEqual({ id: a._id, at: expect.any(Number) }); // neither used nor extended by the frame
  expect(await launches(popup)).toBe(0);
});

test('with nothing waiting, the popup asks the background nothing about it', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId, [held]);
  const popup = await context.newPage();
  await popup.addInitScript(() => {
    window.sent = [];
    const real = chrome.runtime.sendMessage.bind(chrome.runtime);
    chrome.runtime.sendMessage = (...args) => { window.sent.push(args[0]?.action); return real(...args); };
  });
  await popup.goto(`chrome-extension://${extensionId}/popup.html`);
  await popup.waitForFunction(() => typeof _homeReady !== 'undefined' && !!_homeReady);
  expect(await popup.evaluate(() => window.sent.filter(a => a === 'unlockPending'))).toEqual([]);
});

test('its card closed while the password was typed: the window says nothing was done', async ({ context, extensionId }) => {
  const { popup, site, win } = await asked(context, extensionId, [held], { locked: true });
  // The page takes the card away (not the ✕, which says it's dropped).
  await framed(site).locator('#otpilot-login-fill').evaluate(el => el.remove());
  await expect.poll(() => intentOf(popup)).toBeNull();
  await unlockIn(win);
  await nothing(site, win);
});

test('followed by another window meanwhile: this one just closes', async ({ context, extensionId }) => {
  const { popup, win } = await asked(context, extensionId, [held], { locked: true });
  await popup.evaluate(async () => {
    const { unlockIntent } = await chrome.storage.session.get('unlockIntent');
    await chrome.storage.session.set({ unlockUsed: unlockIntent.id });
    await chrome.storage.session.remove('unlockIntent');
  });
  const closed = win.waitForEvent('close');
  await unlockIn(win);
  await closed;
});

test('a new request, and losing focus, make the confirm button wait again', async ({ context, extensionId }) => {
  const { site, win } = await asked(context, extensionId, [held, second]);
  const button = win.locator('#lock-confirm-btn');
  await expect(button).toBeEnabled();
  await win.evaluate(() => {
    window.waits = 0;
    new MutationObserver(m => { window.waits += m.filter(r => r.target.getAttribute('aria-disabled') === 'true').length; })
      .observe(document.getElementById('lock-confirm-btn'), { attributeFilter: ['aria-disabled'] });
  });
  await site.bringToFront();
  await press(await choiceFor(site, 'Apple work'));
  await expect.poll(() => win.evaluate(() => window.waits)).toBeGreaterThan(0);
  await expect(button).toBeEnabled();
  expect(await win.evaluate(() => { dispatchEvent(new Event('blur')); return document.getElementById('lock-confirm-btn').getAttribute('aria-disabled'); })).toBe('true');
});

test('locked, with no saved answer in any login: the window says so', async ({ context, extensionId }) => {
  await widget("<input name=email autocomplete=username> <label for=a>What is your mother's maiden name?</label> <input id=a name=answer type=text>")(context);
  const popup = await vaultWith(context, extensionId, [held]);
  await popup.evaluate(() => VaultLock.lock());
  const site = await context.newPage();
  await site.goto(widgetPage);
  await framed(site).locator('.otpilot-field-badge[data-kind="answer"]').click();
  const win = await askUnlock(context, (await ui(site, 'dropdown')).locator('.otpilot-login-unlock'));
  await unlockIn(win);
  await expect(win.locator('#status-msg')).toContainText('no saved answer for this question', { timeout: UNLOCK_MS });
  await expect(framed(site).locator('#a')).toHaveValue('');
});

test('a new-password field in a shadow root of a frame keeps its badge', async ({ context, extensionId }) => {
  await widget("<div id=h></div><script>document.getElementById('h').attachShadow({mode:'open'}).innerHTML = '<form><input type=email name=email><input type=password name=new autocomplete=new-password><button>Sign up</button></form>';</script>")(context);
  await vaultWith(context, extensionId, []);
  const site = await context.newPage();
  await site.goto(widgetPage);
  await expect(framed(site).locator('.otpilot-field-badge[data-kind="generate"]')).toHaveCount(1);
});
