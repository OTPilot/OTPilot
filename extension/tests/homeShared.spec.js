import { test, expect, seedUnlocked, waitForVault, writeAccounts, TEST_SECRET } from './fixtures.js';
import { installFakeShares } from './fakeShares.js';
import { installFakeCollections } from './fakeCollections.js';
import { readFileSync } from 'node:fs';

const VERSION = JSON.parse(readFileSync(new URL('../manifest.json', import.meta.url), 'utf8')).version;

// Home with what's shared: logins shared with the user listed after their own
// (code, details, Fill, Open & sign in), who shared it on Home's detail, who
// an own item is shared with; the shared items' site icons. Also: the role of
// an item of mine in a collection, from the Team tab; no "generate" button in
// the editors; the uninstall survey URL.

async function setup(context, extensionId, accounts = []) {
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/popup.html`);
  await page.evaluate(() => Promise.all([chrome.storage.local.clear(), chrome.storage.session.clear()]));
  await seedUnlocked(page, { accounts: [], userPlan: 'team_lite', obfuscated: false, cloudSession: { user: { id: 'user-me' }, access_token: 't', expires_at: 4102444800000 } });
  await page.reload();
  await waitForVault(page);
  if (accounts.length) await writeAccounts(page, accounts);
  await page.evaluate(() => { SupabaseAuth.getSession = async () => ({ user: { id: 'user-me' } }); });
  await installFakeCollections(page);
  await installFakeShares(page);
  await page.evaluate(async () => reloadFromVault(await VaultKeys.getKey()));
  return page;
}

async function bobShares(page, { title = 'Team AWS', secret = '', urls = ['localhost'], role = 'view' } = {}) {
  await page.evaluate(async ({ title, secret, urls, role }) => {
    const item = Vault.newItem('login', { title, urls });
    Vault.getField(item, 'username').value = 'ops@team.test';
    if (secret) item.totp = { secret };
    await fakeShares.shareFromBob(item, role);
    await refreshSharedItems();
  }, { title, secret, urls, role });
}

test('a login shared with me is on Home after my own, with its code and who shared it', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId, [{ name: 'Mine', email: 'me@x.io', secret: TEST_SECRET, urls: 'mine.example' }]);
  await bobShares(page, { secret: TEST_SECRET, role: 'edit' });
  await page.click('#nav-home');
  const list = page.locator('#home-list');
  await expect(list.locator('.lc-section')).toHaveText('Shared with you');
  await expect(page.locator('#home-count')).toHaveText('2 accounts');
  await list.locator('.lc-row-shared', { hasText: 'Team AWS' }).click();
  await expect(page.locator('#account-name')).toContainText('Team AWS');
  await expect(page.locator('#otp-display')).toHaveText(/\d{3} \d{3}/);
  const creds = page.locator('#home-creds');
  await expect(creds).toContainText('ops@team.test');
  // Who shared it (a person: round avatar), through what, and the access.
  const sec = creds.locator('.home-sec', { hasText: 'Shared with you' });
  await expect(sec.locator('.home-sh-row').first()).toContainText('bob@team.test shared it');
  await expect(sec.locator('.home-sh-row').first()).toContainText('through you directly');
  await expect(sec.locator('.sh-pav')).toHaveCount(1);
  await expect(sec.locator('.home-sh-access')).toContainText('Can edit');
  await expect(sec.locator('.home-sh-access')).toContainText('Everything');
  await expect(sec.locator('.home-cred-btn')).toHaveCount(0); // nothing to copy
  await expect(creds.locator('.home-edit-more')).toHaveCount(0); // its fields are the owner's
  // Search finds it; a category filter (my tags) hides it.
  await page.fill('#home-search', 'team');
  await expect(list.locator('.lc-row')).toHaveCount(1);
});

test('Fill on a shared login fills its code in the page', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  await bobShares(page, { secret: TEST_SECRET });
  const site = await context.newPage();
  await site.goto('http://localhost:8765/test/otp-split.html');
  const tabId = await page.evaluate(async () => (await chrome.tabs.query({ url: 'http://localhost:8765/test/otp-split.html' }))[0].id);
  await page.reload(); // the popup's list of what's shared with me
  await expect.poll(() => page.evaluate(() => homeShared().length)).toBeGreaterThan(0);
  const res = await page.evaluate(async tabId => {
    const id = homeShared()[0]._id;
    await chrome.runtime.sendMessage({ action: 'vaultAllowCode', tabId, id });
    return chrome.tabs.sendMessage(tabId, { action: 'fillWith', id });
  }, tabId);
  expect(res.ok).toBe(true);
  expect(res.code).toMatch(/^\d{6}$/);
});

test('my own item on Home lists who it is shared with (people, collections, live codes) without Copy, and Manage opens its share page', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId, [{ name: 'DigitalOcean', email: 'me@example.com', secret: TEST_SECRET, urls: 'localhost', password: 'pw' }]);
  await page.evaluate(async () => {
    const c = await VaultCollections.create('team-1', 'Ops');
    const key = await VaultKeys.getKey();
    const id = accounts.find(a => a.name === 'DigitalOcean')._id;
    const bob = (await Sharing.getMembers('team-1')).find(m => m.user_id === 'user-bob');
    let next = await VaultShares.share(await VaultStore.get(id, key), null, [{ user: bob, role: 'edit' }]);
    next = await VaultShares.share(next, ['f:username', 'f:password', 'totp', 'urls'], [{ collection: c, role: 'view' }]);
    await VaultShares.attach(id, next.shares, key);
    await Sharing.shareCode('team-1', 'DigitalOcean', 'me@example.com', 'S', [{ user_id: 'user-bob', public_key: 'k' }]);
    await refreshSharedItems();
  });
  await page.click('#nav-home');
  await page.locator('#home-list .lc-row', { hasText: 'DigitalOcean' }).click();
  const creds = page.locator('#home-creds');
  await expect(creds).toContainText('Shared with · 3');
  const rows = creds.locator('.home-sh-row');
  await expect(rows).toHaveText([/bob@team\.test\s*Everything · can edit/, /Ops\s*Collection · 1 person · Sign-in · can view/, /bob@team\.test\s*Live 2FA codes only/]);
  await expect(rows.nth(1).locator('.sh-cav')).toHaveCount(1); // a collection: square folder
  await expect(rows.nth(0).locator('.sh-pav')).toHaveCount(1); // a person: round initials
  await expect(creds.locator('.home-sec', { hasText: 'Shared with' }).locator('.home-cred-btn')).toHaveCount(0);
  await creds.getByRole('button', { name: 'Manage…' }).click();
  await expect(page.locator('#share-sheet .share-grant')).toHaveCount(3);
  await expect(page.locator('#share-sheet .share-grant').first()).toContainText('bob@team.test');
});

test('an own item shared with nobody says so on Home, with Share…', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId, [{ name: 'DigitalOcean', email: 'me@example.com', secret: TEST_SECRET, urls: 'localhost', password: 'pw' }]);
  await page.evaluate(() => refreshSharedItems());
  await page.click('#nav-home');
  await page.locator('#home-list .lc-row', { hasText: 'DigitalOcean' }).click();
  const sec = page.locator('#home-creds .home-sec', { hasText: 'Sharing' });
  await expect(sec).toContainText('Not shared with anyone');
  await sec.getByRole('button', { name: 'Share…' }).click();
  await expect(page.locator('#share-sheet')).toContainText('Share DigitalOcean with your team');
});

test('the role of my item in a collection changes from the Team tab (the item\'s sheet)', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId, [{ name: 'DigitalOcean', email: 'me@example.com', secret: TEST_SECRET, urls: 'localhost', password: 'pw' }]);
  const shareId = await page.evaluate(async () => {
    const c = await VaultCollections.create('team-1', 'Infra');
    const key = await VaultKeys.getKey();
    const id = accounts.find(a => a.name === 'DigitalOcean')._id;
    const next = await VaultShares.share(await VaultStore.get(id, key), null, [{ collection: c, role: 'view' }]);
    await VaultShares.attach(id, next.shares, key);
    Sharing.getMyTeam = async () => ({ id: 'team-1', name: 'Acme', owner_id: 'user-me' });
    await refreshSharedItems();
    return next.shares[0].id;
  });
  await page.evaluate(() => showView('team'));
  await page.locator('.ag-tab[data-tab=collections]').click();
  await page.locator('.coll-row', { hasText: 'Infra' }).click();
  const item = page.locator('.coll-item', { hasText: 'DigitalOcean' });
  await expect(item).toContainText('Yours · members can view');
  await item.click();
  await page.locator('.ag-sheet .sh-o', { hasText: 'Can edit' }).click();
  await page.locator('.ag-sheet [data-act=save]').click();
  await expect.poll(() => page.evaluate(id => fakeShares.shares.get(id).grants[0].role, shareId)).toBe('edit');
  await expect(page.locator('.coll-item', { hasText: 'DigitalOcean' })).toContainText('Yours · members can edit');
});

test('the editors have no "generate password" button', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId, [{ name: 'DigitalOcean', email: 'me@example.com', secret: '', urls: 'localhost', password: 'pw' }]);
  await page.click('#nav-settings');
  await page.locator('.acc-head', { hasText: 'DigitalOcean' }).click();
  await expect(page.locator('#acc-detail .acc-password')).toBeVisible();
  await expect(page.locator('#acc-detail .btn-gen-password')).toHaveCount(0);
  // The eye still shows the password.
  await page.locator('#acc-detail .acc-password-field .btn-eye').click();
  await expect(page.locator('#acc-detail .acc-password')).toHaveAttribute('type', 'text');
});

test('a shared item\'s site icon is resolved too', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  await bobShares(page, { urls: ['github.com'] });
  expect(await page.evaluate(() => iconDomains())).toContain('github.com');
  expect(await page.evaluate(() => accountIconDomain(sharedEntryOf(sharedItems[0])))).toBe('github.com');
});

test('the uninstall survey URL carries only the version, plan and install day', async ({ context }) => {
  let [worker] = context.serviceWorkers();
  if (!worker) worker = await context.waitForEvent('serviceworker');
  const url = await worker.evaluate(async () => {
    const set = chrome.runtime.setUninstallURL;
    let got = null;
    chrome.runtime.setUninstallURL = async u => { got = u; };
    await chrome.storage.local.set({ installedAt: Date.now() - 3 * 86400000, userPlan: 'personal' });
    try { await setUninstallSurvey(); } finally { chrome.runtime.setUninstallURL = set; }
    return got;
  });
  const u = new URL(url);
  expect(u.pathname).toBe('/goodbye');
  expect(Object.keys(Object.fromEntries(u.searchParams)).sort()).toEqual(['i', 'p', 'v']);
  expect(u.searchParams.get('v')).toBe(VERSION);
  expect(u.searchParams.get('p')).toBe('personal');
  expect(u.searchParams.get('i')).toMatch(/^\d{4}-\d{2}-\d{2}$/); // the day only
});

test('Home\'s sharing section shows up once the team\'s data arrives, and follows a change', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId, [{ name: 'DigitalOcean', email: 'me@example.com', secret: TEST_SECRET, urls: 'localhost', password: 'pw' }]);
  // Home rendered before anything team-related loaded.
  await page.evaluate(() => { _teamPlan = false; sharingChanged(); });
  await page.click('#nav-home');
  await page.locator('#home-list .lc-row', { hasText: 'DigitalOcean' }).click();
  const creds = page.locator('#home-creds');
  await expect(creds).toContainText('Username');
  await expect(creds).not.toContainText('Sharing');
  await page.evaluate(() => refreshSharedItems());
  await expect(creds).toContainText('Not shared with anyone');
  await page.evaluate(async () => {
    const key = await VaultKeys.getKey();
    const id = accounts.find(a => a.name === 'DigitalOcean')._id;
    const bob = (await Sharing.getMembers('team-1')).find(m => m.user_id === 'user-bob');
    const next = await VaultShares.share(await VaultStore.get(id, key), null, [{ user: bob, role: 'view' }]);
    await VaultShares.attach(id, next.shares, key);
    sharingChanged();
  });
  await expect(creds).toContainText('bob@team.test');
});

test('a shared login matching the tab is picked once, never over the user\'s own choice', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId, [{ name: 'Mine', email: 'me@x.io', secret: TEST_SECRET, urls: 'mine.example' }]);
  await page.evaluate(() => { _tabHost = 'localhost'; tabMatchIndex = -1; activeIndex = -1; });
  await page.click('#nav-home');
  // The user picks their own account before the shared ones load…
  await page.locator('#home-list .lc-row', { hasText: 'Mine' }).click();
  await bobShares(page, { title: 'Team AWS', secret: TEST_SECRET, urls: ['localhost'] });
  await expect(page.locator('#home-list .lc-row-shared', { hasText: 'Team AWS' })).toBeVisible();
  // …and keeps it.
  await expect(page.locator('#account-name')).toContainText('Mine');
  expect(await page.evaluate(() => activeSharedId)).toBe(null);
});

test('with no choice made, the shared login for the tab is selected when it loads', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  await page.evaluate(() => { _tabHost = 'localhost'; tabMatchIndex = -1; activeIndex = -1; _homeChosen = false; _sharedTabTried = false; });
  await bobShares(page, { title: 'Team AWS', secret: TEST_SECRET, urls: ['localhost'] });
  await page.click('#nav-home');
  await expect(page.locator('#account-name')).toContainText('Team AWS');
});

test('a first load that finds nothing doesn\'t use up picking the tab\'s shared login', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  await page.evaluate(async () => {
    _tabHost = 'localhost'; tabMatchIndex = -1; activeIndex = -1; _homeChosen = false; _sharedTabTried = false;
    await refreshSharedItems(); // nothing shared yet (or the request failed)
  });
  await bobShares(page, { title: 'Team AWS', secret: TEST_SECRET, urls: ['localhost'] });
  await page.click('#nav-home');
  await expect(page.locator('#account-name')).toContainText('Team AWS');
});
