import { test, expect, seedUnlocked, waitForVault, writeAccounts, TEST_PASSWORD, TEST_SECRET, UNLOCK_MS } from './fixtures.js';
import { press, ui, unlockFrom } from './pageUi.js';

// Saving a submitted sign-in (forms.js capture + background
// vaultCaptureLogin / vaultPendingLogin / vaultResolvePendingLogin).

const SITE = 'http://localhost:8765/test';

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

const logins = page => page.evaluate(async () =>
  (await VaultStore.readAll(await VaultKeys.getKey())).items
    .filter(i => i.type === 'login')
    .map(i => ({
      title: i.title, urls: i.urls,
      username: Vault.getValue(i, 'username'), password: Vault.getValue(i, 'password'),
      history: (i.passwordHistory || []).map(h => h.value),
    })));

async function signIn(site, email, password, page = 'login-nav.html') {
  await site.goto(`${SITE}/${page}`);
  await site.fill('input[name="email"]', email);
  await site.fill('input[name="password"]', password);
  await site.click('button');
}

test('a new sign-in is offered on the next page and saved as a login', async ({ context, extensionId }) => {
  const popup = await vaultWith(context, extensionId, []);
  const site = await context.newPage();
  await signIn(site, 'new@example.com', 'n3w-pass!');
  await expect(site).toHaveURL(/welcome\.html/);

  const offer = site.locator('#otpilot-login-save');
  await expect(offer).toBeVisible();
  await expect((await ui(site, 'save')).locator('body')).toContainText('Save this login for localhost?');
  await expect((await ui(site, 'save')).locator('body')).toContainText('new@example.com');
  // The page's DOM never gets the password.
  expect(await site.locator('body').innerHTML()).not.toContain('n3w-pass!');

  await press((await ui(site, 'save')).locator('.otpilot-save-confirm'));
  await expect(offer).toHaveCount(0);
  await expect.poll(() => logins(popup)).toEqual([
    { title: 'localhost', urls: ['localhost:8765'], username: 'new@example.com', password: 'n3w-pass!', history: [] },
  ]);
  // Next time, the same sign-in is already saved: no offer.
  await signIn(site, 'new@example.com', 'n3w-pass!');
  await expect(site).toHaveURL(/welcome\.html/);
  await site.waitForTimeout(1000);
  await expect(offer).toHaveCount(0);
});

test('a changed password updates the saved login, keeping the old one in its history', async ({ context, extensionId }) => {
  const popup = await vaultWith(context, extensionId, [
    { name: 'GitHub', email: 'me@example.com', secret: TEST_SECRET, urls: 'localhost', password: 'old-pass' },
  ]);
  const site = await context.newPage();
  await signIn(site, 'me@example.com', 'brand-new');
  const offer = site.locator('#otpilot-login-save');
  await expect((await ui(site, 'save')).locator('body')).toContainText('Update the password for GitHub?');
  await expect((await ui(site, 'save')).locator('.otpilot-save-never')).toHaveCount(0);
  await press((await ui(site, 'save')).locator('.otpilot-save-confirm'));

  await expect.poll(async () => (await logins(popup))[0]).toEqual({
    title: 'GitHub', urls: ['localhost'], username: 'me@example.com', password: 'brand-new', history: ['old-pass'],
  });
});

test('a single-page app that signs in without navigating gets the offer once the form is gone', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId, []);
  const site = await context.newPage();
  await site.goto(`${SITE}/login-spa.html`);
  await site.fill('input[name="user"]', 'spa@example.com');
  await site.fill('input[name="pass"]', 'spa-pass');
  await site.click('#go');
  await expect(site.locator('h1')).toHaveText('Dashboard');
  await expect((await ui(site, 'save')).locator('body')).toContainText('spa@example.com');
});

test('a sign-in whose Login is an <input type="button"> (xStation) is captured: the site\'s 2FA-only login gets its password', async ({ context, extensionId }) => {
  const popup = await vaultWith(context, extensionId, [
    { name: 'XTB', email: 'ana@example.com', secret: TEST_SECRET, urls: 'localhost' },
  ]);
  const site = await context.newPage();
  await site.goto(`${SITE}/login-input-button.html`);
  await site.fill('input[name="xslogin"]', 'ana@example.com');
  await site.fill('input[name="xspass"]', 'xtb-pass');
  await site.click('input[type="button"]');
  await expect(site.locator('h1')).toHaveText('Dashboard');
  const offer = site.locator('#otpilot-login-save');
  await expect((await ui(site, 'save')).locator('body')).toContainText('Update the password for XTB?');
  await press((await ui(site, 'save')).getByRole('button', { name: 'Update' }));
  await expect.poll(async () => (await logins(popup)).map(l => [l.title, l.username, l.password])).toEqual([['XTB', 'ana@example.com', 'xtb-pass']]);
});

test('a sign-in whose button reads "Conéctate" (type="button", norauto.es) is captured', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId, []);
  const site = await context.newPage();
  await site.goto(`${SITE}/login-button-conectate.html`);
  await site.fill('input[name="email"]', 'y1234567x');
  await site.fill('input[name="password"]', 'norauto-pass');
  await site.click('#login-submit-button');
  await expect(site.locator('h1')).toHaveText('Mi cuenta');
  await expect((await ui(site, 'save')).locator('body')).toContainText('y1234567x');
});

test('no offer while a sign-in form is still showing (a rejected password)', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId, []);
  const site = await context.newPage();
  await site.goto(`${SITE}/login-nav.html`);
  await site.evaluate(() => { document.querySelector('form').action = 'login-nav.html'; });
  await site.fill('input[name="email"]', 'me@example.com');
  await site.fill('input[name="password"]', 'typo');
  await site.click('button');
  await expect(site).toHaveURL(/login-nav\.html\?/);
  await site.waitForTimeout(2500);
  await expect(site.locator('#otpilot-login-save')).toHaveCount(0);
});

test('"Never" stops the offers for that site; "Not now" just closes this one', async ({ context, extensionId }) => {
  const popup = await vaultWith(context, extensionId, []);
  const site = await context.newPage();
  await signIn(site, 'a@example.com', 'p1');
  const offer = site.locator('#otpilot-login-save');
  await press((await ui(site, 'save')).locator('.otpilot-save-later'));
  await expect(offer).toHaveCount(0);
  await site.reload();
  await site.waitForTimeout(800);
  await expect(offer).toHaveCount(0); // the pending sign-in was dropped

  await signIn(site, 'a@example.com', 'p1');
  await press((await ui(site, 'save')).locator('.otpilot-save-never'));
  await expect.poll(() => popup.evaluate(async () => (await chrome.storage.local.get('loginNeverSave')).loginNeverSave)).toEqual(['localhost']);
  await signIn(site, 'b@example.com', 'p2');
  await expect(site).toHaveURL(/welcome\.html/);
  await site.waitForTimeout(1000);
  await expect(offer).toHaveCount(0);
  expect(await logins(popup)).toEqual([]);
});

test('locked: the offer unlocks in OTPilot\'s window, then saves', async ({ context, extensionId }) => {
  const popup = await vaultWith(context, extensionId, []);
  await popup.evaluate(() => VaultLock.lock());
  const site = await context.newPage();
  await signIn(site, 'late@example.com', 'l4te');
  await unlockFrom(context, (await ui(site, 'save')).locator('.otpilot-login-unlock'), TEST_PASSWORD);
  const offer = site.locator('#otpilot-login-save');
  await expect((await ui(site, 'save')).locator('body')).toContainText('Save this login for localhost?', { timeout: UNLOCK_MS });
  await press((await ui(site, 'save')).locator('.otpilot-save-confirm'));
  await expect.poll(async () => (await logins(popup)).map(l => l.password)).toEqual(['l4te']);
});

test('the offer does not follow the user to another site', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId, []);
  const site = await context.newPage();
  await site.goto(`${SITE}/login-nav.html`);
  await site.evaluate(() => { document.querySelector('form').action = 'http://127.0.0.1:8765/test/welcome.html'; });
  await site.fill('input[name="email"]', 'me@example.com');
  await site.fill('input[name="password"]', 'secret');
  await site.click('button');
  await expect(site).toHaveURL(/127\.0\.0\.1.*welcome\.html/);
  await site.waitForTimeout(1500);
  await expect(site.locator('#otpilot-login-save')).toHaveCount(0);
});

// ── Review hardening ─────────────────────────────────────────────────────────

test('a page script cannot click the overlays to fill or save credentials', async ({ context, extensionId }) => {
  const popup = await vaultWith(context, extensionId, [{ name: 'GitHub', email: 'me@example.com', secret: '', urls: 'localhost', password: 'hunter2!' }]);
  const site = await context.newPage();
  await site.goto(`${SITE}/login.html`);
  await expect((await ui(site, 'offer')).locator('.otpilot-login-choice')).toBeVisible();
  // The offer's buttons aren't in the page's reach; its host is.
  await site.evaluate(() => document.getElementById('otpilot-login-fill').click());
  await site.waitForTimeout(500);
  await expect(site.locator('input[name="password"]')).toHaveValue('');

  await signIn(site, 'new@example.com', 'pw');
  const offer = site.locator('#otpilot-login-save');
  await expect((await ui(site, 'save')).locator('.otpilot-save-confirm')).toBeVisible();
  await site.evaluate(() => document.getElementById('otpilot-login-save').click());
  await site.waitForTimeout(500);
  expect((await logins(popup)).map(l => l.username)).toEqual(['me@example.com']);
});

test('the offer shows on a parent or subdomain of the signed-in host, not on a sibling', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId, []);
  const site = await context.newPage();
  const signInVia = async (from, to) => {
    await site.goto(`http://${from}:8765/test/login-nav.html`);
    await site.evaluate(t => { document.querySelector('form').action = `http://${t}:8765/test/welcome.html`; }, to);
    await site.fill('input[name="email"]', 'me@example.com');
    await site.fill('input[name="password"]', 'pw');
    await site.click('button');
    await expect(site).toHaveURL(new RegExp(`${to}.*welcome`));
  };
  await signInVia('login.localhost', 'app.localhost');
  await site.waitForTimeout(1500);
  await expect(site.locator('#otpilot-login-save')).toHaveCount(0);

  await signInVia('login.localhost', 'localhost');
  await expect((await ui(site, 'save')).locator('body')).toContainText('login.localhost');
});

test('a single-page sign-in slower than the first check still gets the offer', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId, []);
  const site = await context.newPage();
  await site.goto(`${SITE}/login-spa.html?delay=3500`);
  await site.fill('input[name="user"]', 'slow@example.com');
  await site.fill('input[name="pass"]', 'slow');
  await site.click('#go');
  await expect(site.locator('h1')).toHaveText('Dashboard', { timeout: 6000 });
  await expect((await ui(site, 'save')).locator('body')).toContainText('slow@example.com');
});

test('Cancel is not a sign-in: no offer', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId, []);
  const site = await context.newPage();
  await site.goto(`${SITE}/login-spa.html`);
  await site.fill('input[name="user"]', 'me@example.com');
  await site.fill('input[name="pass"]', 'typed');
  await site.click('#cancel');
  await expect(site.locator('h1')).toHaveText('Welcome');
  await site.waitForTimeout(2500);
  await expect(site.locator('#otpilot-login-save')).toHaveCount(0);
});

test('an open offer only ever saves the sign-in it showed', async ({ context, extensionId }) => {
  const popup = await vaultWith(context, extensionId, []);
  const site = await context.newPage();
  await site.goto(`${SITE}/login-spa.html`);
  await site.fill('input[name="user"]', 'first@example.com');
  await site.fill('input[name="pass"]', 'one');
  await site.click('#go');
  const offer = site.locator('#otpilot-login-save');
  await expect((await ui(site, 'save')).locator('body')).toContainText('first@example.com');
  // Another sign-in on the same page replaces the pending capture.
  await site.evaluate(() => showForm());
  await site.fill('input[name="user"]', 'second@example.com');
  await site.fill('input[name="pass"]', 'two');
  await site.click('#go');
  await expect(site.locator('h1')).toHaveText('Dashboard');
  await press((await ui(site, 'save')).locator('.otpilot-save-confirm')); // still the first offer
  await site.waitForTimeout(500);
  expect(await logins(popup)).toEqual([]);
});

test('Update picks the login with the exact username when several differ only by case', async ({ context, extensionId }) => {
  const popup = await vaultWith(context, extensionId, [
    { name: 'Upper', email: 'Alice@x.com', secret: '', urls: 'localhost', password: 'a1' },
    { name: 'Lower', email: 'alice@x.com', secret: '', urls: 'localhost', password: 'a2' },
  ]);
  const site = await context.newPage();
  await signIn(site, 'alice@x.com', 'changed');
  const offer = site.locator('#otpilot-login-save');
  await expect((await ui(site, 'save')).locator('body')).toContainText('Update the password for Lower?');
  await press((await ui(site, 'save')).locator('.otpilot-save-confirm'));
  await expect.poll(async () => (await logins(popup)).map(l => [l.title, l.password]).sort()).toEqual([['Lower', 'changed'], ['Upper', 'a1']]);
});

test('an index from before hasPassword is rebuilt on unlock, so a locked vault offers to fill again', async ({ context, extensionId }) => {
  const popup = await vaultWith(context, extensionId, [{ name: 'GitHub', email: 'me@example.com', secret: '', urls: 'localhost', password: 'hunter2!' }]);
  await popup.evaluate(async () => {
    const index = (await chrome.storage.local.get('vaultIndex')).vaultIndex.map(({ hasPassword, ...e }) => e);
    await chrome.storage.local.set({ vaultIndex: index });
    await VaultLock.lock();
    await VaultLock.unlock('test');
    await VaultLock.lock();
  });
  expect((await popup.evaluate(() => VaultAccounts.readIndex())).map(e => e.hasPassword)).toEqual([true]);
  const site = await context.newPage();
  await site.goto(`${SITE}/login.html`);
  await expect((await ui(site, 'offer')).locator('.otpilot-login-locked')).toContainText('GitHub');
  await expect((await ui(site, 'offer')).locator('.otpilot-login-unlock')).toBeVisible();
});

test('signing in with a login a team collection already has offers no personal copy', async ({ context, extensionId }) => {
  const popup = await vaultWith(context, extensionId, []);
  await popup.evaluate(async () => {
    const cid = crypto.randomUUID();
    const ck = VaultCrypto.b64e(VaultCrypto.generateKey());
    const item = Vault.newItem('login', { title: 'Shared', urls: ['localhost'] });
    Vault.getField(item, 'username').value = 'ops@team.test';
    Vault.getField(item, 'password').value = 'team-pass';
    await chrome.storage.local.set({ [`cr:${cid}:${item.id}`]: await VaultCrypto.encryptItem(item, ck) });
    await chrome.storage.session.set({ sharedKeysOf: 'user-me', collectionKeys: { [cid]: ck } });
    await chrome.storage.local.set({ cloudSession: { user: { id: 'user-me' }, access_token: 't', expires_at: 4102444800000 } }); // shared items are an account's
  });
  const site = await context.newPage();
  await signIn(site, 'ops@team.test', 'team-pass');
  await expect(site).toHaveURL(/welcome\.html/);
  await site.waitForTimeout(1200);
  await expect(site.locator('#otpilot-login-save')).toHaveCount(0);
  expect(await logins(popup)).toEqual([]);
});

test('an ambiguous shared match (two usernames differing only by case) still offers to save', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId, []);
  const popup = context.pages().find(p => p.url().includes('popup.html'));
  await popup.evaluate(async () => {
    const cid = crypto.randomUUID();
    const ck = VaultCrypto.b64e(VaultCrypto.generateKey());
    const sets = {};
    for (const user of ['Alice@x.com', 'ALICE@x.com']) {
      const item = Vault.newItem('login', { title: user, urls: ['localhost'] });
      Vault.getField(item, 'username').value = user;
      Vault.getField(item, 'password').value = 'pw';
      sets[`cr:${cid}:${item.id}`] = await VaultCrypto.encryptItem(item, ck);
    }
    await chrome.storage.local.set(sets);
    await chrome.storage.session.set({ sharedKeysOf: 'user-me', collectionKeys: { [cid]: ck } });
    await chrome.storage.local.set({ cloudSession: { user: { id: 'user-me' }, access_token: 't', expires_at: 4102444800000 } }); // shared items are an account's
  });
  const site = await context.newPage();
  await signIn(site, 'alice@x.com', 'mine');
  await expect((await ui(site, 'save')).locator('body')).toContainText('Save this login for localhost?');
});

test('a login saved from a page is uploaded by the background, with the popup closed', async ({ context, extensionId }) => {
  const popup = await vaultWith(context, extensionId, [], { syncEnabled: true, userPlan: 'personal' });
  await popup.close();
  const [worker] = context.serviceWorkers().length ? context.serviceWorkers() : [await context.waitForEvent('serviceworker')];
  await worker.evaluate(() => {
    globalThis.uploaded = [];
    SupabaseAuth.getSession = async () => ({ user: { id: 'u1' } });
    const reply = (status, body) => new Response(JSON.stringify(body), { status });
    CloudSync.api = async (path, opts = {}) => {
      const method = opts.method || 'GET';
      if (method === 'GET') return reply(200, { items: [], revision: 0, more: false });
      if (method === 'POST' && path === '/vault/items/batch') {
        const { items } = JSON.parse(opts.body);
        items.forEach(i => uploaded.push(i.id));
        return reply(200, { created: items.map((i, n) => ({ id: i.id, revision: n + 1 })), conflicts: [] });
      }
      return reply(400, {});
    };
  });
  const site = await context.newPage();
  await signIn(site, 'new@example.com', 'n3w-pass!');
  await press((await ui(site, 'save')).locator('.otpilot-save-confirm'));
  await expect(site.locator('#otpilot-login-save')).toHaveCount(0);
  await expect.poll(() => worker.evaluate(() => uploaded.length)).toBe(1);
});

test("the background's twin remaps reach an open popup with its sync notice", async ({ context, extensionId }) => {
  const popup = await vaultWith(context, extensionId, []);
  const [worker] = context.serviceWorkers().length ? context.serviceWorkers() : [await context.waitForEvent('serviceworker')];
  await worker.evaluate(() => {
    SupabaseAuth.getSession = async () => null; // the popup's own sync stays out of it
    chrome.runtime.sendMessage({ action: 'serverDataChanged', remapped: { 'old-id': 'server-id' } });
  });
  await expect.poll(() => popup.evaluate(() => _idRemaps['old-id'] ?? null)).toBe('server-id');
});

test('a background sync whose upload fails still updates the locked-vault index with what it pulled', async ({ context, extensionId }) => {
  const popup = await vaultWith(context, extensionId, [{ name: 'Local only', email: '', secret: TEST_SECRET, urls: 'local.example' }], { syncEnabled: true, userPlan: 'personal' });
  await popup.close();
  const [worker] = context.serviceWorkers().length ? context.serviceWorkers() : [await context.waitForEvent('serviceworker')];
  const names = await worker.evaluate(async () => {
    const key = await VaultKeys.getKey();
    const pulled = Vault.newItem('login', { title: 'From another device', urls: ['pulled.example'] });
    const record = await VaultCrypto.encryptItem(pulled, key);
    SupabaseAuth.getSession = async () => ({ user: { id: 'u1' } });
    const reply = (status, body) => new Response(JSON.stringify(body), { status });
    CloudSync.api = async (path, opts = {}) => {
      if ((opts.method || 'GET') === 'GET') return reply(200, { items: [{ id: pulled.id, record, revision: 1, deleted: false }], revision: 1, more: false });
      return reply(500, {}); // the upload of "Local only" fails
    };
    await queueVaultSync();
    return (await VaultAccounts.readIndex()).map(e => e.name).sort();
  });
  expect(names).toEqual(['From another device', 'Local only']);
});

test('a background sync interrupted by a recovery-key change leaves the locked-vault index as it was', async ({ context, extensionId }) => {
  const popup = await vaultWith(context, extensionId, [{ name: 'Local only', email: '', secret: TEST_SECRET, urls: 'local.example' }], { syncEnabled: true, userPlan: 'personal' });
  await popup.close();
  const [worker] = context.serviceWorkers().length ? context.serviceWorkers() : [await context.waitForEvent('serviceworker')];
  const names = await worker.evaluate(async password => {
    SupabaseAuth.getSession = async () => ({ user: { id: 'u1' } });
    // While the pull is pending, another recovery key is restored.
    CloudSync.api = async () => {
      await VaultKeys.adoptKey(VaultCrypto.b64e(VaultCrypto.generateKey()), password);
      return new Response(JSON.stringify({ items: [], revision: 0, more: false }), { status: 200 });
    };
    await queueVaultSync();
    return (await VaultAccounts.readIndex()).map(e => e.name);
  }, TEST_PASSWORD);
  expect(names).toEqual(['Local only']);
});

test('a background sync that pulled, then saw the vault lock before its upload, gets its index rebuilt on unlock', async ({ context, extensionId }) => {
  const popup = await vaultWith(context, extensionId, [{ name: 'Local only', email: '', secret: TEST_SECRET, urls: 'local.example' }], { syncEnabled: true, userPlan: 'personal' });
  await popup.close();
  const [worker] = context.serviceWorkers().length ? context.serviceWorkers() : [await context.waitForEvent('serviceworker')];
  const r = await worker.evaluate(async password => {
    const key = await VaultKeys.getKey();
    const pulled = Vault.newItem('login', { title: 'From another device', urls: ['pulled.example'] });
    const record = await VaultCrypto.encryptItem(pulled, key);
    SupabaseAuth.getSession = async () => ({ user: { id: 'u1' } });
    const reply = (status, body) => new Response(JSON.stringify(body), { status });
    CloudSync.api = async (path, opts = {}) => {
      if ((opts.method || 'GET') === 'GET') return reply(200, { items: [{ id: pulled.id, record, revision: 1, deleted: false }], revision: 1, more: false });
      await VaultLock.lock(); // the vault locks while the upload is pending
      return reply(500, {});
    };
    await queueVaultSync();
    const whileLocked = (await VaultAccounts.readIndex()).map(e => e.name).sort();
    await VaultLock.unlock(password);
    return { whileLocked, afterUnlock: (await VaultAccounts.readIndex()).map(e => e.name).sort() };
  }, TEST_PASSWORD);
  expect(r.whileLocked).toEqual(['Local only']);
  expect(r.afterUnlock).toEqual(['From another device', 'Local only']);
});

// ── Update or save as new ────────────────────────────────────────────────────

test('a login saved without a username (change-password form) is completed by the next sign-in, not duplicated', async ({ context, extensionId }) => {
  const popup = await vaultWith(context, extensionId, []);
  const site = await context.newPage();
  await site.goto(`${SITE}/change-password.html`);
  await site.fill('input[name="current"]', 'old-pass');
  await site.fill('input[name="next"]', 'new-pass');
  await site.click('button');
  const offer = site.locator('#otpilot-login-save');
  await press((await ui(site, 'save')).locator('.otpilot-save-confirm'));
  await expect.poll(() => logins(popup)).toEqual([{ title: 'localhost', urls: ['localhost:8765'], username: '', password: 'new-pass', history: [] }]);

  // Signing in with a username: offered as an update of that login.
  await signIn(site, 'me@example.com', 'new-pass');
  await expect((await ui(site, 'save')).locator('body')).toContainText('Add this username and password to localhost?');
  await expect((await ui(site, 'save')).locator('.otpilot-save-new')).toBeVisible();
  await press((await ui(site, 'save')).locator('.otpilot-save-confirm'));
  await expect.poll(() => logins(popup)).toEqual([{ title: 'localhost', urls: ['localhost:8765'], username: 'me@example.com', password: 'new-pass', history: [] }]);
});

test('an update offer can save a new login instead', async ({ context, extensionId }) => {
  const popup = await vaultWith(context, extensionId, [{ name: 'Work', email: 'me@example.com', secret: '', urls: 'localhost', password: 'old' }]);
  const site = await context.newPage();
  await signIn(site, 'me@example.com', 'other-account-pass');
  const offer = site.locator('#otpilot-login-save');
  await expect((await ui(site, 'save')).locator('body')).toContainText('Update the password for Work?');
  // First click reveals the name input (new behaviour: editable name before saving).
  await press((await ui(site, 'save')).locator('.otpilot-save-new'));
  const nameInput = (await ui(site, 'save')).locator('.otpilot-save-name');
  await expect(nameInput).toBeVisible();
  // Second click (now primary Save button) saves the new login.
  await press((await ui(site, 'save')).locator('.otpilot-save-confirm'));
  await expect.poll(async () => (await logins(popup)).map(l => [l.title, l.username, l.password]).sort())
    .toEqual([['Work', 'me@example.com', 'old'], ['localhost', 'me@example.com', 'other-account-pass']]);
});

test('with no username captured and several logins for the site, the user picks which one to update', async ({ context, extensionId }) => {
  const popup = await vaultWith(context, extensionId, [
    { name: 'Personal', email: 'me@example.com', secret: '', urls: 'localhost', password: 'p1' },
    { name: 'Work', email: 'work@example.com', secret: '', urls: 'localhost', password: 'p2' },
  ]);
  const site = await context.newPage();
  await site.goto(`${SITE}/change-password.html`);
  await site.fill('input[name="current"]', 'p2');
  await site.fill('input[name="next"]', 'p2-new');
  await site.click('button');
  const offer = site.locator('#otpilot-login-save');
  await expect((await ui(site, 'save')).locator('body')).toContainText('Update a login for localhost?');
  await (await ui(site, 'save')).locator('.otpilot-save-target').selectOption({ label: 'Work — work@example.com' });
  await press((await ui(site, 'save')).locator('.otpilot-save-confirm'));
  await expect.poll(async () => (await logins(popup)).map(l => [l.title, l.password]).sort())
    .toEqual([['Personal', 'p1'], ['Work', 'p2-new']]);
});

test('a change-password form (no username) on a site with named and unnamed logins offers all of them', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId, [
    { name: 'Unnamed', email: '', secret: '', urls: 'localhost', password: 'u1' },
    { name: 'Work', email: 'work@example.com', secret: '', urls: 'localhost', password: 'w1' },
  ]);
  const site = await context.newPage();
  await site.goto(`${SITE}/change-password.html`);
  await site.fill('input[name="current"]', 'w1');
  await site.fill('input[name="next"]', 'w2');
  await site.click('button');
  const offer = site.locator('#otpilot-login-save');
  await expect((await ui(site, 'save')).locator('body')).toContainText('Update a login for localhost?');
  await expect((await ui(site, 'save')).locator('.otpilot-save-target')).toBeVisible();
  const options = await (await ui(site, 'save')).locator('.otpilot-save-target option').allTextContents();
  expect(options.map(o => o.split(' ')[0]).sort()).toEqual(['Unnamed', 'Work']);
});

test('a change-password form (no username) still offers the personal login when a team collection has an unnamed one too', async ({ context, extensionId }) => {
  const popup = await vaultWith(context, extensionId, [{ name: 'Mine', email: '', secret: '', urls: 'localhost', password: 'm1' }]);
  await popup.evaluate(async () => {
    const cid = crypto.randomUUID();
    const ck = VaultCrypto.b64e(VaultCrypto.generateKey());
    const item = Vault.newItem('login', { title: 'Shared', urls: ['localhost'] });
    Vault.getField(item, 'password').value = 'team-pass';
    await chrome.storage.local.set({ [`cr:${cid}:${item.id}`]: await VaultCrypto.encryptItem(item, ck) });
    await chrome.storage.session.set({ sharedKeysOf: 'user-me', collectionKeys: { [cid]: ck } });
    await chrome.storage.local.set({ cloudSession: { user: { id: 'user-me' }, access_token: 't', expires_at: 4102444800000 } }); // shared items are an account's
  });
  const site = await context.newPage();
  await site.goto(`${SITE}/change-password.html`);
  await site.fill('input[name="current"]', 'm1');
  await site.fill('input[name="next"]', 'm2');
  await site.click('button');
  const offer = site.locator('#otpilot-login-save');
  await expect((await ui(site, 'save')).locator('body')).toContainText('Update the password for Mine?');
  await press((await ui(site, 'save')).locator('.otpilot-save-confirm'));
  await expect.poll(async () => (await logins(popup)).map(l => l.password)).toEqual(['m2']);
});

// Two-step sign-ins: the username on one page, the password on the next.
async function twoStepSignIn(site, username, password, first = 'login-step1.html', field = 'input[name="identifier"]') {
  await site.goto(`${SITE}/${first}`);
  await site.fill(field, username);
  await site.click('button');
  await expect(site).toHaveURL(/login-step2\.html/);
  await site.fill('input[name="password"]', password);
  await site.click('button');
  await expect(site).toHaveURL(/welcome\.html/);
}

test('a two-step sign-in is saved with the username from the first step', async ({ context, extensionId }) => {
  const popup = await vaultWith(context, extensionId, []);
  const site = await context.newPage();
  await twoStepSignIn(site, 'two@example.com', 'tw0-step!');

  const offer = site.locator('#otpilot-login-save');
  await expect((await ui(site, 'save')).locator('body')).toContainText('Save this login for localhost?');
  await expect((await ui(site, 'save')).locator('body')).toContainText('two@example.com');
  await press((await ui(site, 'save')).locator('.otpilot-save-confirm'));
  await expect.poll(() => logins(popup)).toEqual([
    { title: 'localhost', urls: ['localhost:8765'], username: 'two@example.com', password: 'tw0-step!', history: [] },
  ]);
});

test('a login saved from a two-step sign-in gets the address of its first page, without the query', async ({ context, extensionId }) => {
  const popup = await vaultWith(context, extensionId, []);
  const site = await context.newPage();
  await twoStepSignIn(site, 'two@example.com', 'tw0-step!', 'sign-in/?next=%2Fdashboard%3Ftab%3D1', 'input[name="email"]');
  const offer = site.locator('#otpilot-login-save');
  await expect((await ui(site, 'save')).locator('body')).toContainText('two@example.com');
  await press((await ui(site, 'save')).locator('.otpilot-save-confirm'));
  await expect.poll(async () => (await logins(popup)).map(l => l.urls)).toEqual([['localhost:8765/test/sign-in']]);
});

test('a two-step sign-in updates the login with that username, and offers saving as new', async ({ context, extensionId }) => {
  const popup = await vaultWith(context, extensionId, [
    { name: 'Work', email: 'work@example.com', secret: '', urls: 'localhost', password: 'work-old' },
    { name: 'Home', email: 'home@example.com', secret: '', urls: 'localhost', password: 'home-old' },
  ]);
  const site = await context.newPage();
  await twoStepSignIn(site, 'home@example.com', 'home-new');

  const offer = site.locator('#otpilot-login-save');
  await expect((await ui(site, 'save')).locator('body')).toContainText('Update the password for Home?');
  await expect((await ui(site, 'save')).locator('.otpilot-save-new')).toBeVisible();
  await expect((await ui(site, 'save')).locator('select')).toHaveCount(0); // the username picks the login: no choice to make
  await press((await ui(site, 'save')).locator('.otpilot-save-confirm'));
  await expect.poll(async () => (await logins(popup)).map(l => [l.username, l.password]).sort()).toEqual([
    ['home@example.com', 'home-new'], ['work@example.com', 'work-old'],
  ]);
});

test('a search box is not taken for the username step', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId, [
    { name: 'Work', email: 'work@example.com', secret: '', urls: 'localhost', password: 'work-old' },
  ]);
  const site = await context.newPage();
  await twoStepSignIn(site, 'work@example.com', 'work-new', 'search-then-login.html', 'input[name="q"]');
  const offer = site.locator('#otpilot-login-save');
  // No username captured: the offer names no username (the site's login is a candidate as before).
  await expect((await ui(site, 'save')).locator('body')).toContainText('Update the password for Work?');
  await expect((await ui(site, 'save')).locator('body')).not.toContainText('work@example.com');
});

test('a rejected password retried on the second step keeps the username from the first', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId, [
    { name: 'Work', email: 'work@example.com', secret: '', urls: 'localhost', password: 'old' },
    { name: 'Home', email: 'home@example.com', secret: '', urls: 'localhost', password: 'old' },
  ]);
  const site = await context.newPage();
  await site.goto(`${SITE}/login-step1.html`);
  await site.fill('input[name="identifier"]', 'home@example.com');
  await site.click('button');
  await expect(site).toHaveURL(/login-step2\.html/);
  await site.goto(`${SITE}/login-step2-retry.html`);
  await site.fill('input[name="password"]', 'wrong-pass');
  await site.click('button');
  await expect(site.locator('#err')).toBeVisible();
  await site.waitForTimeout(1600); // past the duplicate-event window: a new attempt
  await site.fill('input[name="password"]', 'right-pass');
  await site.click('button');
  await expect(site).toHaveURL(/welcome\.html/);
  const offer = site.locator('#otpilot-login-save');
  await expect((await ui(site, 'save')).locator('body')).toContainText('Update the password for Home?');
  await expect((await ui(site, 'save')).locator('body')).toContainText('home@example.com');
});

test('a sign-in with its own username drops an earlier username step', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId, [
    { name: 'Alice', email: 'a@example.com', secret: '', urls: 'localhost', password: 'a-old' },
    { name: 'Bob', email: 'b@example.com', secret: '', urls: 'localhost', password: 'b-old' },
  ]);
  const site = await context.newPage();
  // A two-step flow for Alice, abandoned after the first page…
  await site.goto(`${SITE}/login-step1.html`);
  await site.fill('input[name="identifier"]', 'a@example.com');
  await site.click('button');
  await expect(site).toHaveURL(/login-step2\.html/);
  // …then Bob signs in with a full form, and changes his password.
  await signIn(site, 'b@example.com', 'b-old');
  await expect(site).toHaveURL(/welcome\.html/);
  await site.goto(`${SITE}/change-password.html`);
  await site.fill('input[name="current"]', 'b-old');
  await site.fill('input[name="next"]', 'b-new');
  await site.click('button');
  await expect(site).toHaveURL(/welcome\.html/);
  const offer = site.locator('#otpilot-login-save');
  await expect(offer).toBeVisible();
  // No username known: the user picks; Alice's username isn't assumed.
  await expect((await ui(site, 'save')).locator('.otpilot-save-title')).not.toContainText('Alice');
  await expect((await ui(site, 'save')).locator('.otpilot-save-title')).toContainText('Update a login for localhost?');
});

test('one form with a hidden password step keeps the username typed before it', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId, [
    { name: 'Work', email: 'work@example.com', secret: '', urls: 'localhost', password: 'old' },
    { name: 'Home', email: 'home@example.com', secret: '', urls: 'localhost', password: 'old' },
  ]);
  const site = await context.newPage();
  await site.goto(`${SITE}/login-oneform.html`);
  await site.fill('input[name="identifier"]', 'work@example.com');
  await site.click('#next');
  await site.fill('input[name="password"]', 'new-work');
  await site.click('button:has-text("Sign in")');
  await expect(site).toHaveURL(/welcome\.html/);
  const offer = site.locator('#otpilot-login-save');
  await expect((await ui(site, 'save')).locator('body')).toContainText('Update the password for Work?');
});

test('a settled two-step sign-in does not lend its username to a later password-only form', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId, [
    { name: 'Alice', email: 'a@example.com', secret: '', urls: 'localhost', password: 'a-old' },
    { name: 'Bob', email: 'b@example.com', secret: '', urls: 'localhost', password: 'b-old' },
  ]);
  const site = await context.newPage();
  await twoStepSignIn(site, 'a@example.com', 'a-new');
  const offer = site.locator('#otpilot-login-save');
  await expect((await ui(site, 'save')).locator('body')).toContainText('Update the password for Alice?');
  await press((await ui(site, 'save')).locator('.otpilot-save-confirm'));
  await expect(offer).toHaveCount(0);
  // Then a password change for another account, with no username field.
  await site.goto(`${SITE}/change-password.html`);
  await site.fill('input[name="current"]', 'b-old');
  await site.fill('input[name="next"]', 'b-new');
  await site.click('button');
  await expect(site).toHaveURL(/welcome\.html/);
  await expect((await ui(site, 'save')).locator('.otpilot-save-title')).toContainText('Update a login for localhost?');
});

test('settling an older sign-in keeps a newer username step', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId, [
    { name: 'Alice', email: 'a@example.com', secret: '', urls: 'localhost', password: 'a-old' },
    { name: 'Bob', email: 'b@example.com', secret: '', urls: 'localhost', password: 'b-old' },
  ]);
  const site = await context.newPage();
  // Alice's attempt is rejected and abandoned…
  await site.goto(`${SITE}/login-step1.html`);
  await site.fill('input[name="identifier"]', 'a@example.com');
  await site.click('button');
  await expect(site).toHaveURL(/login-step2\.html/);
  await site.goto(`${SITE}/login-step2-retry.html`);
  await site.fill('input[name="password"]', 'wrong-pass');
  await site.click('button');
  await expect(site.locator('#err')).toBeVisible();
  // …then Bob's username step; Alice's old offer shows up and is dismissed.
  await site.goto(`${SITE}/login-step1.html`);
  await site.fill('input[name="identifier"]', 'b@example.com');
  await site.click('button');
  await expect(site).toHaveURL(/login-step2\.html/);
  await site.goto(`${SITE}/welcome.html`);
  const offer = site.locator('#otpilot-login-save');
  await expect((await ui(site, 'save')).locator('body')).toContainText('Alice');
  await press((await ui(site, 'save')).locator('.otpilot-overlay-close'));
  await expect(offer).toHaveCount(0);
  // Bob's password step still knows his username.
  await site.goto(`${SITE}/login-step2.html`);
  await site.fill('input[name="password"]', 'b-new');
  await site.click('button');
  await expect(site).toHaveURL(/welcome\.html/);
  await expect((await ui(site, 'save')).locator('body')).toContainText('Update the password for Bob?');
});

test('a two-step sign-in starting on a subdomain also keeps the password page host; a repeated username keeps the start', async ({ context, extensionId }) => {
  const popup = await vaultWith(context, extensionId, []);
  const [worker] = context.serviceWorkers();
  const urls = await worker.evaluate(async () => {
    const save = async (tabId, passwordUrl, username) => {
      await captureUsername({ tab: { id: tabId }, frameId: 0, url: 'https://login.example.com/sign-in?next=%2Fhome', origin: 'https://login.example.com' }, { username: 'me@example.com' });
      const sender = { tab: { id: tabId }, frameId: 0, origin: new URL(passwordUrl).origin, url: passwordUrl };
      await captureLogin(sender, { username, password: `pw-${tabId}` });
      const offer = await pendingLoginOffer(sender);
      await resolvePendingLogin(sender, offer.id, 'new');
    };
    await save(901, 'https://example.com/password', '');
    await save(902, 'https://login.example.com/challenge/pwd', 'ME@example.com');
    const { items } = await VaultStore.readAll(await VaultKeys.getKey());
    return items.map(i => [Vault.getValue(i, 'password'), i.urls]).sort();
  });
  expect(urls).toEqual([
    ['pw-901', ['login.example.com/sign-in', 'example.com']],
    ['pw-902', ['login.example.com/sign-in']],
  ]);
  void popup;
});

test('signing in with a shared login\'s exact username and password offers no personal copy, even when its copy has no website', async ({ context, extensionId }) => {
  const popup = await vaultWith(context, extensionId, []);
  await popup.evaluate(async () => {
    const sid = crypto.randomUUID();
    const sk = VaultCrypto.b64e(VaultCrypto.generateKey());
    const item = Vault.newItem('login', { title: 'Shared, no site', urls: [] });
    Vault.getField(item, 'username').value = 'ops@team.test';
    Vault.getField(item, 'password').value = 'team-pass';
    await chrome.storage.local.set({ [`sr:${sid}`]: await VaultCrypto.encryptItem(item, sk) });
    await chrome.storage.session.set({ sharedKeysOf: 'user-me', shareKeys: { [sid]: sk } });
    await chrome.storage.local.set({ cloudSession: { user: { id: 'user-me' }, access_token: 't', expires_at: 4102444800000 } });
  });
  const site = await context.newPage();
  await signIn(site, 'ops@team.test', 'team-pass');
  await expect(site).toHaveURL(/welcome\.html/);
  await site.waitForTimeout(1200);
  await expect(site.locator('#otpilot-login-save')).toHaveCount(0);
  // Another password for that username is still offered.
  const other = await context.newPage();
  await signIn(other, 'ops@team.test', 'my-own-pass');
  await expect(other.locator('#otpilot-login-save')).toBeVisible();
});

// ── Autofill by another password manager ─────────────────────────────────────
// When another password manager (or Chrome's built-in) fills the fields by
// directly setting .value without firing input/change events, OTPilot must
// still capture the sign-in and offer to save it.

test('a form filled by another password manager (no input events, nav) is captured and offered', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId, []);
  const site = await context.newPage();
  await site.goto(`${SITE}/login-autofilled.html`);
  // Simulate Chrome autofill / another manager: set .value directly, no events.
  // Use addInitScript-style injection via evaluate with direct DOM property assignment.
  await site.locator('input[name="email"]').evaluate(el => { el.value = 'autofilled@example.com'; });
  await site.locator('input[name="password"]').evaluate(el => { el.value = 'af-pass-1'; });
  // Click the sign-in button (no Playwright fill — fields already have values).
  await site.click('button');
  await expect(site).toHaveURL(/welcome\.html/);
  await expect((await ui(site, 'save')).locator('body')).toContainText('autofilled@example.com');
  await press((await ui(site, 'save')).locator('.otpilot-save-confirm'));
  await expect(site.locator('#otpilot-login-save')).toHaveCount(0);
});

test('a 2FA-only login updated by autofill of another manager (no input events, nav) is offered', async ({ context, extensionId }) => {
  const popup = await vaultWith(context, extensionId, [
    { name: 'Acme', email: 'me@acme.com', secret: TEST_SECRET, urls: 'localhost', password: '' },
  ]);
  const site = await context.newPage();
  await site.goto(`${SITE}/login-autofilled.html`);
  await site.locator('input[name="email"]').evaluate(el => { el.value = 'me@acme.com'; });
  await site.locator('input[name="password"]').evaluate(el => { el.value = 'acme-pass-new'; });
  await site.click('button');
  await expect(site).toHaveURL(/welcome\.html/);
  const offer = site.locator('#otpilot-login-save');
  await expect((await ui(site, 'save')).locator('body')).toContainText('Update the password for Acme?');
  await press((await ui(site, 'save')).locator('.otpilot-save-confirm'));
  await expect.poll(async () => (await logins(popup)).map(l => l.password)).toEqual(['acme-pass-new']);
});

test('a SPA form filled by another manager (no input events, fetch-submit) is captured and offered', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId, []);
  const site = await context.newPage();
  await site.goto(`${SITE}/login-autofilled-spa.html`);
  await site.locator('input[name="email"]').evaluate(el => { el.value = 'spa-af@example.com'; });
  await site.locator('input[name="password"]').evaluate(el => { el.value = 'spa-af-pass'; });
  await site.click('#go');
  await expect(site.locator('h1')).toHaveText('Dashboard');
  await expect((await ui(site, 'save')).locator('body')).toContainText('spa-af@example.com');
});

test('a form pre-filled in HTML before the content script loads is captured on submit', async ({ context, extensionId }) => {
  // Values are set during HTML parsing (inline script), before document_idle.
  // This is the closest simulation of Chrome native autofill at page load.
  await vaultWith(context, extensionId, []);
  const site = await context.newPage();
  await site.goto(`${SITE}/login-autofilled-early.html`);
  // Values already set; just click submit.
  await site.click('button');
  await expect(site).toHaveURL(/welcome\.html/);
  await expect((await ui(site, 'save')).locator('body')).toContainText('early@example.com');
});



// ── Change-password capture with three filled fields ───────────────────────
// findSubmittedFields must call isNewPassword(el) via an arrow function, not
// pass it as a bare reference.  Array.prototype.find passes (el, index) and
// the index leaks into the optional `controls` parameter, corrupting it and
// throwing a TypeError when there are two or more password inputs.
test('click without form captures the new password from a 3-field change-password page', async ({ context, extensionId }) => {
  const popup = await vaultWith(context, extensionId, []);
  const site = await context.newPage();
  await site.goto(`${SITE}/change-password-noform.html`);
  await site.locator('#current').evaluate(el => { el.value = 'old-pass'; });
  await site.locator('#next').evaluate(el => { el.value = 'new-pass'; });
  await site.locator('#confirm').evaluate(el => { el.value = 'new-pass'; });
  await site.click('#go');
  await expect(site.locator('h1')).toHaveText('Password changed');
  await expect.poll(() => pendingCapture(popup, 'pendingLogin')).toMatchObject({ password: 'new-pass' });
});

test('Enter in password field (with form) captures the new password from a 3-field change-password page', async ({ context, extensionId }) => {
  const popup = await vaultWith(context, extensionId, []);
  const site = await context.newPage();
  await site.goto(`${SITE}/change-password-three.html`);
  await site.locator('input[name="current"]').evaluate(el => { el.value = 'old-pass'; });
  await site.locator('input[name="next"]').evaluate(el => { el.value = 'new-pass'; });
  await site.locator('input[name="confirm"]').evaluate(el => { el.value = 'new-pass'; });
  await site.locator('input[name="confirm"]').focus();
  await site.keyboard.press('Enter');
  await expect(site).toHaveURL(/welcome\.html/);
  await expect.poll(() => pendingCapture(popup, 'pendingLogin')).toMatchObject({ password: 'new-pass' });
});

// No autocomplete attributes: isMaskedUsername / isNewPassword fall through to
// the heuristics that read their optional second parameter, which is where a
// bare `filled.find(isNewPassword)` leaked the array index and threw.
test('Enter in password field captures the new password from a 3-field change-password form with bare fields', async ({ context, extensionId }) => {
  const popup = await vaultWith(context, extensionId, []);
  const site = await context.newPage();
  await site.goto(`${SITE}/change-password-three-noac.html`);
  await site.locator('#p1').evaluate(el => { el.value = 'old-pass'; });
  await site.locator('#p2').evaluate(el => { el.value = 'new-pass'; });
  await site.locator('#p3').evaluate(el => { el.value = 'new-pass'; });
  // No submit button: a form with several fields doesn't submit on Enter, but
  // the capture runs on the keydown itself.
  await site.locator('#p3').press('Enter');
  await expect.poll(() => pendingCapture(popup, 'pendingLogin')).toMatchObject({ password: 'new-pass' });
});

test('Enter in password field (no form) captures the new password from a 3-field change-password page', async ({ context, extensionId }) => {
  const popup = await vaultWith(context, extensionId, []);
  const site = await context.newPage();
  await site.goto(`${SITE}/change-password-noform.html`);
  await site.locator('#current').evaluate(el => { el.value = 'old-pass'; });
  await site.locator('#next').evaluate(el => { el.value = 'new-pass'; });
  await site.locator('#confirm').evaluate(el => { el.value = 'new-pass'; });
  await site.locator('#confirm').focus();
  await site.keyboard.press('Enter');
  await expect(site.locator('h1')).toHaveText('Password changed');
  await expect.poll(() => pendingCapture(popup, 'pendingLogin')).toMatchObject({ password: 'new-pass' });
});

// ── Enter from the username field (Chrome autofill) ──────────────────────────
// Chrome fills both fields at page load; the user presses Enter while focus
// is on the username/email field.  That is NOT a username-only step: the
// password field has a value and is visible, so the full credentials must
// be captured and offered, not just the username step.

test('Enter in username field captures full credentials when password is also filled (nav form)', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId, []);
  const site = await context.newPage();
  await site.goto(`${SITE}/login-enter-username.html`);
  // Autofill both fields without input/change events (Chrome native autofill).
  await site.locator('input[name="email"]').evaluate(el => { el.value = 'enter-nav@example.com'; });
  await site.locator('input[name="password"]').evaluate(el => { el.value = 'enter-nav-pass'; });
  // Focus username and press Enter.
  await site.locator('input[name="email"]').focus();
  await site.keyboard.press('Enter');
  await expect(site).toHaveURL(/welcome\.html/);
  await expect((await ui(site, 'save')).locator('body')).toContainText('enter-nav@example.com');
});

test('Enter in username field captures full credentials when password is also filled (SPA form, preventDefault)', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId, []);
  const site = await context.newPage();
  await site.goto(`${SITE}/login-enter-username-spa.html`);
  await site.evaluate(() => { document.title = 'Sign in | Sample Workspace'; });
  await site.locator('input[name="email"]').evaluate(el => { el.value = 'enter-spa@example.com'; });
  await site.locator('input[name="password"]').evaluate(el => { el.value = 'enter-spa-pass'; });
  await site.locator('input[name="email"]').focus();
  await site.keyboard.press('Enter');
  await expect(site.locator('h1')).toHaveText('Dashboard');
  const offer = site.locator('#otpilot-login-save');
  await expect((await ui(site, 'save')).locator('body')).toContainText('enter-spa@example.com');
  await expect((await ui(site, 'save')).locator('.otpilot-save-name')).toHaveValue('Sample Workspace');
});

test('Enter in username field captures full credentials when password is also filled (no form element)', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId, []);
  const site = await context.newPage();
  await site.goto(`${SITE}/login-enter-username-noform.html`);
  await site.locator('#email').evaluate(el => { el.value = 'enter-noform@example.com'; });
  await site.locator('#password').evaluate(el => { el.value = 'enter-noform-pass'; });
  await site.locator('#email').focus();
  await site.keyboard.press('Enter');
  await expect(site.locator('h1')).toHaveText('Dashboard');
  await expect((await ui(site, 'save')).locator('body')).toContainText('enter-noform@example.com');
});

test('Enter in password field captures full credentials (autofilled, SPA)', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId, []);
  const site = await context.newPage();
  await site.goto(`${SITE}/login-enter-username-spa.html`);
  await site.locator('input[name="email"]').evaluate(el => { el.value = 'enter-pw@example.com'; });
  await site.locator('input[name="password"]').evaluate(el => { el.value = 'enter-pw-pass'; });
  await site.locator('input[name="password"]').focus();
  await site.keyboard.press('Enter');
  await expect(site.locator('h1')).toHaveText('Dashboard');
  await expect((await ui(site, 'save')).locator('body')).toContainText('enter-pw@example.com');
});

test('Enter in username field captures full credentials when button type=button (no submit event)', async ({ context, extensionId }) => {
  // <button type="button"> prevents the browser from firing submit on Enter;
  // only the keydown handler runs. Must still capture the full credentials.
  await vaultWith(context, extensionId, []);
  const site = await context.newPage();
  await site.goto(`${SITE}/login-enter-username-btntype.html`);
  await site.locator('input[name="email"]').evaluate(el => { el.value = 'enter-btn@example.com'; });
  await site.locator('input[name="password"]').evaluate(el => { el.value = 'enter-btn-pass'; });
  await site.locator('input[name="email"]').focus();
  await site.keyboard.press('Enter');
  await expect(site.locator('h1')).toHaveText('Dashboard');
  await expect((await ui(site, 'save')).locator('body')).toContainText('enter-btn@example.com');
});

// Wrapped formless fields: captureGroup must walk up past field wrappers.
// These tests fail with bca664b (captureGroup limited to direct siblings)
// and pass after the ancestor-walk fix.
test('click on button in sibling container captures wrapped formless credentials', async ({ context, extensionId }) => {
  // Email and password each in their own div>label wrapper; the Sign in
  // button is in a separate div.actions. No <form>. captureGroup must walk
  // up to the shared ancestor (div#app) to find both fields.
  await vaultWith(context, extensionId, []);
  const site = await context.newPage();
  await site.goto(`${SITE}/login-enter-wrapped-click.html`);
  await site.locator('#user').evaluate(el => { el.value = 'wrap-click@example.com'; });
  await site.locator('#pw').evaluate(el => { el.value = 'wrap-click-pass'; });
  await site.click('#go');
  await expect(site.locator('h1')).toHaveText('Dashboard');
  await expect((await ui(site, 'save')).locator('body')).toContainText('wrap-click@example.com');
});

test('Enter in password with wrapped formless fields captures full credentials', async ({ context, extensionId }) => {
  // Enter from the password field. captureGroup starts at the password's
  // parent (label), finds only itself as the password, then climbs to
  // div#app which also contains the username — and returns both.
  await vaultWith(context, extensionId, []);
  const site = await context.newPage();
  await site.goto(`${SITE}/login-enter-wrapped-pw.html`);
  await site.locator('#user').evaluate(el => { el.value = 'wrap-pw@example.com'; });
  await site.locator('#pw').evaluate(el => { el.value = 'wrap-pw-pass'; });
  await site.locator('#pw').focus();
  await site.keyboard.press('Enter');
  await expect(site.locator('h1')).toHaveText('Dashboard');
  await expect((await ui(site, 'save')).locator('body')).toContainText('wrap-pw@example.com');
});

test('Enter in username with wrapped formless fields captures full credentials', async ({ context, extensionId }) => {
  // Chrome autofills both fields; user is in the username field and presses
  // Enter. captureGroup must walk up from the label containing the username
  // to div#app which also contains the password.
  await vaultWith(context, extensionId, []);
  const site = await context.newPage();
  await site.goto(`${SITE}/login-enter-wrapped-user.html`);
  await site.locator('#user').evaluate(el => { el.value = 'wrap-user@example.com'; });
  await site.locator('#pw').evaluate(el => { el.value = 'wrap-user-pass'; });
  await site.locator('#user').focus();
  await site.keyboard.press('Enter');
  await expect(site.locator('h1')).toHaveText('Dashboard');
  await expect((await ui(site, 'save')).locator('body')).toContainText('wrap-user@example.com');
});

// Cross-form isolation: Enter must not capture a password from a different form.
test('Enter in email with no form, fields direct under body, captures full credentials', async ({ context, extensionId }) => {
  // loginPasswordFor must accept <body> as the unambiguous container for a
  // login whose controls are direct children of <body> (no wrapping div).
  await vaultWith(context, extensionId, []);
  const site = await context.newPage();
  await site.goto(`${SITE}/login-enter-noform-body.html`);
  await site.locator('#email').evaluate(el => { el.value = 'body-direct@example.com'; });
  await site.locator('#password').evaluate(el => { el.value = 'body-direct-pass'; });
  await site.locator('#email').focus();
  await site.keyboard.press('Enter');
  await expect(site.locator('h1')).toHaveText('Dashboard');
  await expect((await ui(site, 'save')).locator('body')).toContainText('body-direct@example.com');
});

test('Enter in email of form-A does not capture password belonging to form-B (separate forms)', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId, []);
  const site = await context.newPage();
  await site.goto(`${SITE}/login-enter-crossform.html`);
  await site.locator('#email-a').evaluate(el => { el.value = 'crossform@example.com'; });
  await site.locator('#pw-b').evaluate(el => { el.value = 'crossform-pass'; });
  await site.locator('#email-a').focus();
  await site.keyboard.press('Enter');
  // form-A navigates to welcome.html (GET submit with only the email field).
  await expect(site).toHaveURL(/welcome\.html/);
  // No save offer: the password belongs to form-B, not form-A.
  await site.waitForTimeout(2000);
  await expect(site.locator('#otpilot-login-save')).toHaveCount(0);
});

test('Enter in email does not capture password with form="other" (attribute cross-ownership)', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId, []);
  const site = await context.newPage();
  await site.goto(`${SITE}/login-enter-crossform2.html`);
  await site.locator('#email-a').evaluate(el => { el.value = 'crossform2@example.com'; });
  await site.locator('input[type="password"]').evaluate(el => { el.value = 'crossform2-pass'; });
  await site.locator('#email-a').focus();
  await site.keyboard.press('Enter');
  await expect(site).toHaveURL(/welcome\.html/);
  // No save offer: the password has form="form-b" so it belongs to form-B.
  await site.waitForTimeout(2000);
  await expect(site.locator('#otpilot-login-save')).toHaveCount(0);
});

// Two-step flows: Enter from the username field must still produce a username step
// when the password is hidden or visible-but-empty.
test('Enter in email with hidden password step stores the username step and joins it on the next page', async ({ context, extensionId }) => {
  // Two-step form: email step navigates to a password-only page.
  // Enter from the email must save the username step so the second page can
  // join it into the final capture.
  await vaultWith(context, extensionId, []);
  const site = await context.newPage();
  await site.goto(`${SITE}/login-enter-username-hidden-pw.html`);
  await site.locator('#email').evaluate(el => { el.value = 'hidden-pw@example.com'; });
  await site.locator('#email').focus();
  await site.keyboard.press('Enter');
  // The form navigates (GET) to welcome.html with only the email (password
  // was hidden, so its empty value is submitted).  No offer here.
  await expect(site).toHaveURL(/welcome\.html/);
  await site.waitForTimeout(1000);
  await expect(site.locator('#otpilot-login-save')).toHaveCount(0);
  // A subsequent password page on the same host completes the two-step flow.
  await site.goto(`${SITE}/login-step2.html`);
  await site.fill('input[type="password"]', 'hidden-step2-pass');
  await site.click('button');
  await expect(site).toHaveURL(/welcome\.html/);
  // The offer must name the email from the first step.
  await expect((await ui(site, 'save')).locator('body')).toContainText('hidden-pw@example.com');
});

test('Enter in email with visible-but-empty password stores the username step and joins it on the next page', async ({ context, extensionId }) => {
  // Two-step form with password visible but empty at step 1.
  // Enter from the email must save the username step (not silently lose it).
  await vaultWith(context, extensionId, []);
  const site = await context.newPage();
  await site.goto(`${SITE}/login-enter-username-empty-pw.html`);
  await site.locator('#email').evaluate(el => { el.value = 'empty-pw@example.com'; });
  // Password left empty — simulates step 1 of a two-step flow.
  await site.locator('#email').focus();
  await site.keyboard.press('Enter');
  await expect(site).toHaveURL(/welcome\.html/);
  await site.waitForTimeout(1000);
  await expect(site.locator('#otpilot-login-save')).toHaveCount(0);
  // Second step: password-only page on the same host.
  await site.goto(`${SITE}/login-step2.html`);
  await site.fill('input[type="password"]', 'empty-step2-pass');
  await site.click('button');
  await expect(site).toHaveURL(/welcome\.html/);
  // The offer must name the email captured during step 1.
  await expect((await ui(site, 'save')).locator('body')).toContainText('empty-pw@example.com');
});

// Read only the synthetic pending values from this test's isolated profile.
async function pendingCapture(popup, kind) {
  return popup.evaluate(async prefix => Object.entries(await chrome.storage.session.get(null))
    .find(([key]) => key.startsWith(`${prefix}:`))?.[1] ?? null, kind);
}

async function enterInSyntheticLogin(site, markup, onEnter, selector = '#user') {
  const url = `${SITE}/synthetic-login.html`;
  await site.route(url, route => route.fulfill({ contentType: 'text/html', body: `<!doctype html><body>${markup}</body>` }));
  await site.goto(url);
  await site.evaluate(() => document.addEventListener('keydown', e => {
    if (e.key === 'Enter') e.preventDefault();
  }));
  if (onEnter) await site.evaluate(onEnter);
  await site.locator(selector).press('Enter');
}

for (const [container, deferred] of [['body', false], ['main', false], ['main', true]]) {
  test(`Enter captures only the local credentials under ${container} (${deferred ? 'deferred' : 'immediate'})`, async ({ context, extensionId }) => {
    const popup = await vaultWith(context, extensionId, []);
    const site = await context.newPage();
    const fields = `<form><input type="email" autocomplete="username" value="foreign@example.com">
      <input type="password" autocomplete="current-password" value="foreign-pass"></form>
      <input id="user" type="email" value="local@example.com">
      <input id="pw" type="password" autocomplete="current-password" value="${deferred ? '' : 'local-pass'}">`;
    await enterInSyntheticLogin(site, container === 'body' ? fields : `<main>${fields}</main>`, deferred ? () => {
      document.addEventListener('keydown', () => queueMicrotask(() => { document.querySelector('#pw').value = 'local-pass'; }));
    } : null);
    await expect.poll(() => pendingCapture(popup, 'pendingLogin')).toMatchObject({
      username: 'local@example.com', password: 'local-pass',
    });
  });
}

test('Enter uses real form ownership even for controls outside the form', async ({ context, extensionId }) => {
  const popup = await vaultWith(context, extensionId, []);
  const site = await context.newPage();
  await enterInSyntheticLogin(site, `<form id="other"></form><form id="login">
    <input form="other" type="email" autocomplete="username" value="foreign@example.com">
    <input form="other" type="password" value="foreign-pass"></form>
    <input form="login" id="user" type="email" value="external@example.com">
    <input form="login" type="password" value="external-pass">`);
  await expect.poll(() => pendingCapture(popup, 'pendingLogin')).toMatchObject({
    username: 'external@example.com', password: 'external-pass',
  });
});

test('deferred Enter keeps the original password when another control appears in the form', async ({ context, extensionId }) => {
  const popup = await vaultWith(context, extensionId, []);
  const site = await context.newPage();
  await enterInSyntheticLogin(site, `<form><input id="user" type="email" value="local@example.com">
    <input id="pw" type="password" autocomplete="current-password"></form>`, () => {
    document.addEventListener('keydown', () => queueMicrotask(() => {
      const password = document.querySelector('#pw');
      password.insertAdjacentHTML('beforebegin', '<input type="password" autocomplete="current-password" value="new-control-pass">');
      password.value = 'local-pass';
    }));
  });
  await expect.poll(() => pendingCapture(popup, 'pendingLogin')).toMatchObject({
    username: 'local@example.com', password: 'local-pass',
  });
});

for (const [label, markup] of [
  ['a separate form', `<form><input type="password" autocomplete="current-password" value="foreign-pass"></form>
    <input id="user" type="email" value="step@example.com">`],
  ['a reassigned descendant', `<form id="other"></form><form id="step">
    <input id="user" type="email" value="step@example.com">
    <input type="password" autocomplete="current-password">
    <input form="other" type="password" autocomplete="current-password" value="foreign-pass"></form>`],
  ['a sibling unlock panel without a form', `<section><input id="user" type="email" value="step@example.com"></section>
    <aside><input type="password" autocomplete="current-password" value="foreign-pass"></aside>`],
]) {
  test(`Enter keeps the username step when the filled password belongs to ${label}`, async ({ context, extensionId }) => {
    const popup = await vaultWith(context, extensionId, []);
    const site = await context.newPage();
    await enterInSyntheticLogin(site, markup);
    await expect.poll(() => pendingCapture(popup, 'pendingUsername')).toMatchObject({ username: 'step@example.com' });
    expect(await pendingCapture(popup, 'pendingLogin')).toBeNull();
    await site.goto(`${SITE}/login-step2.html`);
    await site.fill('input[type="password"]', 'second-step-pass');
    await site.click('button');
    await expect((await ui(site, 'save')).locator('body')).toContainText('step@example.com');
    expect(await pendingCapture(popup, 'pendingLogin')).toMatchObject({
      username: 'step@example.com', password: 'second-step-pass',
    });
  });
}

test('Enter in username with sibling div panels (no shared button) stores only the username step', async ({ context, extensionId }) => {
  // Two <div> panels without a <form> or a common submit button: the email
  // field is in div.step1 and the password in div.step2.  Enter from the
  // email must NOT capture the password from the other panel (no shared
  // button proves they sign in together).  Expects pendingUsername with no
  // pendingLogin.  Fails with the old code that only checked for
  // section/aside tags but not for the absence of a shared button.
  const popup = await vaultWith(context, extensionId, []);
  const site = await context.newPage();
  await site.goto(`${SITE}/login-enter-sibling-divs.html`);
  await site.locator('#user').evaluate(el => { el.value = 'sibdiv@example.com'; });
  await site.locator('#pw').evaluate(el => { el.value = 'sibdiv-pass'; });
  await site.locator('#user').focus();
  await site.keyboard.press('Enter');
  await site.waitForTimeout(800);
  await expect.poll(() => pendingCapture(popup, 'pendingUsername')).toMatchObject({ username: 'sibdiv@example.com' });
  expect(await pendingCapture(popup, 'pendingLogin')).toBeNull();
});

for (const moved of ['pw', 'user']) {
  test(`deferred Enter does not capture when the ${moved} changes form owner`, async ({ context, extensionId }) => {
    const popup = await vaultWith(context, extensionId, []);
    const site = await context.newPage();
    await enterInSyntheticLogin(site, `<form id="other"></form><form id="step">
      <input id="user" type="email" value="step@example.com">
      <input id="pw" type="password" autocomplete="current-password"></form>
      <script>document.addEventListener('keydown', e => {
        if (e.key !== 'Enter') return;
        queueMicrotask(() => {
          document.getElementById('${moved}').setAttribute('form', 'other');
          document.getElementById('pw').value = 'late-pass';
          document.getElementById('step').insertAdjacentHTML('beforeend',
            '<input type="password" autocomplete="current-password" value="replacement-pass">');
        });
      });</script>`);
    await expect.poll(() => pendingCapture(popup, 'pendingUsername')).toMatchObject({ username: 'step@example.com' });
    // Let the deferred capture run before asserting that nothing was stored.
    await site.waitForTimeout(300);
    expect(await pendingCapture(popup, 'pendingLogin')).toBeNull();
  });
}

test('Enter captures a rejected password but never offers it while the form remains below the viewport', async ({ context, extensionId }) => {
  const popup = await vaultWith(context, extensionId, []);
  const site = await context.newPage();
  await enterInSyntheticLogin(site, `<div style="height:200vh"></div><form>
    <input id="user" type="email" value="rejected@example.com">
    <input type="password" autocomplete="current-password" value="rejected-pass"></form>`, () => {
    document.addEventListener('keydown', () => {
      document.querySelector('#user').blur();
      window.scrollTo(0, 0);
    });
  });
  await expect.poll(() => pendingCapture(popup, 'pendingLogin')).toMatchObject({
    username: 'rejected@example.com', password: 'rejected-pass',
  });
  await expect(site.locator('input[type="password"]')).not.toBeInViewport();
  await site.waitForTimeout(2300);
  await expect(site.locator('#otpilot-login-save')).toHaveCount(0);
});

test('Enter in email captures full credentials when password value is deferred (autofill after gesture)', async ({ context, extensionId }) => {
  // Chrome may expose the autofilled password value only after the first user
  // gesture. The deferred capture (setTimeout 0) must pick it up.
  await vaultWith(context, extensionId, []);
  const site = await context.newPage();
  await site.goto(`${SITE}/login-enter-deferred-autofill.html`);
  await site.locator('#email').evaluate(el => { el.value = 'deferred@example.com'; });
  // pw is intentionally NOT filled here; the page script sets it in a
  // microtask on Enter (simulating Chrome deferred autofill commit).
  await site.locator('#email').focus();
  await site.keyboard.press('Enter');
  await expect(site.locator('h1')).toHaveText('Dashboard');
  await expect((await ui(site, 'save')).locator('body')).toContainText('deferred@example.com');
});
