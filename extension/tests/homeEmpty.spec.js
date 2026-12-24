import { test, expect, seedUnlocked, TEST_SECRET, UNLOCK_MS } from './fixtures.js';

// Home with nothing saved: "Add your first login".

const API = 'http://localhost:9999';
const session = { access_token: 'x', refresh_token: 'y', expires_at: Date.now() + 3600e3, user: { id: 'u1', email: 'ana@acme.io' } };

async function open(context, extensionId, seed = {}) {
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/popup.html`);
  await seedUnlocked(page, seed);
  await page.reload();
  return page;
}

// The API as a signed-in Personal account sees it.
async function fakeApi(context, { blob = null } = {}) {
  await context.route(`${API}/**`, route => {
    const path = new URL(route.request().url()).pathname;
    const json = body => route.fulfill({ contentType: 'application/json', body: JSON.stringify(body) });
    if (path === '/auth/sync-user') return json({ plan: 'personal' });
    if (path === '/accounts') return json(blob);
    return route.fulfill({ status: 404, body: '' });
  });
}

const empty = page => page.locator('#home-empty');

test('an empty vault offers three ways to add a login, and sign in', async ({ context, extensionId }) => {
  const page = await open(context, extensionId);
  await expect(empty(page)).toBeVisible();
  await expect(empty(page).getByRole('heading', { name: 'Add your first login' })).toBeVisible();
  await expect(empty(page).locator('.he-opt:visible b')).toHaveText(['Import from another manager', 'Sign in to a site as usual', 'Add one by hand']);
  await expect(page.locator('#he-import')).toHaveClass(/primary/);
  await expect(page.locator('#home-list')).toBeHidden();
  await expect(page.locator('#otp-display')).toBeHidden();
  await page.locator('#he-signin-link').click();
  await expect(page.locator('#sv-signin')).toBeVisible();
});

test('items, a search, or anything shared keep the usual Home', async ({ context, extensionId }) => {
  const page = await open(context, extensionId, { accounts: [{ name: 'Acme', secret: TEST_SECRET, urls: '', email: 'ana@acme.io' }] });
  await expect(page.locator('.lc-row')).toHaveCount(1);
  await expect(empty(page)).toBeHidden();
  // Only shared items (as loaded for a team member).
  await page.evaluate(async () => {
    const key = await VaultKeys.getKey();
    await VaultAccounts.save([], key, new Set((await VaultAccounts.load(key)).map(a => a._id)));
    await loadState();
    sharedItems = [{ collection: { id: 'c1', name: 'Ops', role: 'view' }, item: { ...Vault.newItem('login'), title: 'Shared one' }, revision: 1 }];
    renderAccountBar();
  });
  await expect(page.locator('#home-list')).toContainText('Shared one');
  await expect(empty(page)).toBeHidden();
  // Only live 2FA codes shared with me.
  await page.evaluate(() => { sharedItems = []; _liveCodes = 1; renderAccountBar(); });
  await expect(empty(page)).toBeHidden();
  await page.evaluate(() => { _liveCodes = 0; renderAccountBar(); });
  await expect(empty(page)).toBeVisible();
  // A search in progress: the list's own "nothing matches".
  await page.evaluate(() => { document.getElementById('home-search').value = 'zz'; renderAccountBar(); });
  await expect(empty(page)).toBeHidden();
  await expect(page.locator('#home-list .lc-empty')).toHaveText('Nothing matches "zz"');
});

test('Import opens the CSV import, and lands on Home with the logins', async ({ context, extensionId }) => {
  const page = await open(context, extensionId);
  await expect(empty(page)).toBeVisible();
  await page.locator('#he-import').focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('#settings-csv-import-view')).toBeVisible();
  await expect(page.locator('#csv-import-pick')).toBeFocused();
  await page.locator('#csv-import-file').setInputFiles({
    name: 'logins.csv', mimeType: 'text/csv',
    buffer: Buffer.from('name,url,username,password\nAcme,https://acme.example,ana@acme.io,pw-1\n'),
  });
  await page.locator('#csv-import-confirm').click();
  await expect(page.locator('#home-view')).toBeVisible();
  await expect(page.locator('#status-msg')).toHaveText('Imported 1 login');
  await expect(page.locator('#account-name')).toHaveText('Acme');
  await expect(empty(page)).toBeHidden();
});

test('Add one by hand opens the type picker; the first save lands on Home', async ({ context, extensionId }) => {
  const page = await open(context, extensionId);
  await page.locator('#he-add').click();
  await expect(page.locator('#add-type-menu')).toBeVisible();
  await page.locator('#add-type-menu [data-add-type="login"]').click();
  await page.locator('#acc-detail .acc-name').fill('Acme');
  await page.locator('#btn-save-all').click();
  await expect(page.locator('#status-msg')).toHaveText('Saved. Your first login is ready.', { timeout: UNLOCK_MS });
  await expect(page.locator('#home-view')).toBeVisible();
  await expect(page.locator('#account-name')).toHaveText('Acme');
});

test('cancelling from an empty vault comes back to the same choices', async ({ context, extensionId }) => {
  const page = await open(context, extensionId);
  await page.locator('#he-add').click();
  await page.locator('#add-type-menu [data-add-type="login"]').click();
  await page.locator('#btn-cancel').click();
  await expect(empty(page)).toBeVisible();
});

test('signed in with saved data and no recovery key: restore comes first', async ({ context, extensionId }) => {
  await fakeApi(context, { blob: { encrypted_blob: 'x', updated_at: new Date().toISOString() } });
  const page = await open(context, extensionId, { cloudSession: session, userPlan: 'personal' });
  // The popup goes to Sync on its own here; Home is one click away.
  await expect(page.locator('#sv-restore')).toBeVisible();
  await page.locator('#nav-home').click();
  await expect(empty(page).locator('.he-opt:visible b').first()).toHaveText('Restore your saved logins');
  await expect(page.locator('#he-import')).not.toHaveClass(/primary/);
  await expect(page.locator('#he-signin')).toBeHidden();
  await page.screenshot({ path: '/tmp/alta/ext-home-empty-restore.png' });
  await page.locator('#he-restore').click();
  await expect(page.locator('#sv-restore')).toBeVisible();
});

test('signed in with nothing saved: no restore, no sign-in line', async ({ context, extensionId }) => {
  await fakeApi(context);
  const page = await open(context, extensionId, { cloudSession: session, userPlan: 'personal' });
  await expect(page.locator('#sv-newkey')).toBeVisible();
  await page.locator('#nav-home').click();
  await expect(empty(page)).toBeVisible();
  await expect(page.locator('#he-restore')).toBeHidden();
  await expect(page.locator('#he-signin')).toBeHidden();
});

test('fits the popup in every theme', async ({ context, extensionId }) => {
  for (const theme of ['daylight', 'original', 'vault', 'terminal', 'signal']) {
    const page = await open(context, extensionId, { theme });
    await page.setViewportSize({ width: 600, height: 580 });
    await expect(empty(page)).toBeVisible();
    await expect(page.locator('body')).toHaveAttribute('data-theme', theme);
    expect(await empty(page).evaluate(el => [el.scrollWidth <= el.clientWidth, el.scrollHeight <= el.clientHeight])).toEqual([true, true]);
    await page.screenshot({ path: `/tmp/alta/ext-home-empty-${theme}.png` });
    await page.close();
  }
});
