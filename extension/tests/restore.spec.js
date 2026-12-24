import { test, expect, readAccounts, waitForVault, TEST_PASSWORD } from './fixtures.js';
import { account, session, fakeServer, openPopup, watchEmptyHome, emptyHomeSeen } from './fakeAccount.js';

// A signed-in account with saved data, on a browser without its recovery key.

const personal = { cloudSession: session(), userPlan: 'personal' };

async function restore(page, key) {
  await page.locator('#sync-restore-input').fill(key);
  await page.locator('#sync-restore-password').fill(TEST_PASSWORD);
  await page.locator('#btn-restore-key').click();
}

for (const blob of [true, false]) {
  test(`restoring a password-only account ${blob ? 'with' : 'without'} a v1 blob brings every login before saying so`, async ({ context, extensionId }) => {
    const acct = await account(context, extensionId, [{ title: 'Bank', password: 'pw-bank' }], { blob });
    await fakeServer(context, acct.server);
    const page = await openPopup(context, extensionId, personal);
    // The account has data: asked for the recovery key, never a new one.
    await expect(page.locator('#sv-restore')).toBeVisible();
    await watchEmptyHome(page);
    await restore(page, acct.key);
    await expect(page.locator('#sync-status-text')).toHaveText('Restored');
    await page.locator('#lock-kit-saved').check();
    await page.locator('#lock-kit-done').click();
    await page.locator('#nav-home').click();
    await expect(page.locator('#home-list')).toContainText('Bank');
    expect(await emptyHomeSeen(page)).toBe(false);
    expect((await readAccounts(page)).map(a => [a.name, a.password])).toEqual([['Bank', 'pw-bank']]);
  });
}

test('without a blob, a wrong recovery key is refused', async ({ context, extensionId }) => {
  const acct = await account(context, extensionId, [{ title: 'Bank', password: 'pw-bank' }], { blob: false });
  await fakeServer(context, acct.server);
  const page = await openPopup(context, extensionId, personal);
  await restore(page, await page.evaluate(() => VaultCrypto.b64e(VaultCrypto.generateKey())));
  await expect(page.locator('#sync-restore-err')).toHaveText('Invalid key or decryption failed.');
  expect(await page.evaluate(() => chrome.storage.local.get('syncEnabled'))).toEqual({});
});

test('only deleted items and no blob is no saved data', async ({ context, extensionId }) => {
  await fakeServer(context, { blob: null, items: [{ id: 'x', record: null, revision: 1, deleted: true }] });
  const page = await openPopup(context, extensionId, personal);
  await expect(page.locator('#sv-newkey')).toBeVisible();
});

for (const fail of ['/accounts', '/vault/items']) {
  test(`a 500 from ${fail} is unknown, never "no data": no new key is made`, async ({ context, extensionId }) => {
    await fakeServer(context, { blob: null, items: [], fail: { [fail]: 500 } });
    const page = await openPopup(context, extensionId, personal);
    await expect(page.locator('#sv-restore')).toBeVisible();
    await expect(page.locator('#sv-newkey')).toBeHidden();
    await page.locator('#nav-home').click();
    await expect(page.locator('#he-restore')).toBeVisible();
    expect(await page.evaluate(() => chrome.storage.local.get('syncEnabled'))).toEqual({});
  });
}

test('a restore whose download fails keeps the key and offers Try again', async ({ context, extensionId }) => {
  const acct = await account(context, extensionId, [{ title: 'Bank', password: 'pw-bank' }]);
  const server = acct.server;
  await fakeServer(context, server);
  const page = await openPopup(context, extensionId, personal);
  await expect(page.locator('#sv-restore')).toBeVisible();
  server.fail = { '/vault/items': 500 };
  await watchEmptyHome(page);
  await restore(page, acct.key);
  await expect(page.locator('#sync-restore-err')).toContainText('Could not finish syncing');
  await expect(page.locator('#btn-restore-key')).toHaveText('Try again');
  await expect(page.locator('#sync-status-text')).not.toHaveText('Restored');
  expect(await page.evaluate(() => chrome.storage.local.get('syncEnabled'))).toEqual({ syncEnabled: true });

  // Home meanwhile: not the empty vault.
  await page.locator('#nav-home').click();
  await expect(page.locator('#home-wait-text')).toHaveText("Couldn't get your saved logins yet.");
  await expect(page.locator('#home-wait-retry')).toBeVisible();

  server.fail = {};
  await page.locator('#home-wait-retry').click();
  await expect(page.locator('#home-list')).toContainText('Bank');
  expect(await emptyHomeSeen(page)).toBe(false);
});

test('Try again in the restore view finishes the restore', async ({ context, extensionId }) => {
  const acct = await account(context, extensionId, [{ title: 'Bank', password: 'pw-bank' }]);
  await fakeServer(context, acct.server);
  const page = await openPopup(context, extensionId, personal);
  await expect(page.locator('#sv-restore')).toBeVisible();
  acct.server.fail = { '/vault/items': 500 };
  await restore(page, acct.key);
  await expect(page.locator('#btn-restore-key')).toHaveText('Try again');
  acct.server.fail = {};
  await page.locator('#btn-restore-key').click();
  await expect(page.locator('#sync-status-text')).toHaveText('Restored');
  expect((await readAccounts(page)).map(a => a.name)).toEqual(['Bank']);
});

test('a slow first sync says it is getting the logins, never that the vault is empty', async ({ context, extensionId }) => {
  const acct = await account(context, extensionId, [{ title: 'Bank', password: 'pw-bank' }]);
  let release;
  acct.server.hold = new Promise(r => { release = r; });
  await fakeServer(context, acct.server);
  const page = await openPopup(context, extensionId);
  await page.evaluate(([k, local]) => chrome.storage.local.set(local)
    .then(() => VaultKeys.adoptKey(k, 'test'))
    .then(() => chrome.storage.local.set({ syncEnabled: true })), [acct.key, personal]);
  await page.reload();
  await watchEmptyHome(page);
  await expect(page.locator('#home-wait-text')).toHaveText('Getting your saved logins…', { timeout: 15_000 });
  await expect(page.locator('#home-wait')).toHaveAttribute('aria-busy', 'true');
  await expect(page.locator('#home-wait-retry')).toBeVisible({ timeout: 15_000 });
  await expect(page.locator('#home-empty')).toBeHidden();
  release();
  await expect(page.locator('#home-list')).toContainText('Bank', { timeout: 15_000 });
  await expect(page.locator('#home-wait')).toBeHidden();
  expect(await emptyHomeSeen(page)).toBe(false);
});

test('a first sync that brings nothing ends in the empty vault', async ({ context, extensionId }) => {
  await fakeServer(context, { blob: null, items: [] });
  const page = await openPopup(context, extensionId, { ...personal, syncEnabled: true });
  await expect(page.locator('#home-empty')).toBeVisible();
});

test('importing while a restore is pending asks first, with Restore as the main action', async ({ context, extensionId }) => {
  const acct = await account(context, extensionId, [{ title: 'Bank', password: 'pw-bank' }]);
  await fakeServer(context, acct.server);
  const page = await openPopup(context, extensionId, personal);
  await expect(page.locator('#sv-restore')).toBeVisible();
  await page.locator('#nav-home').click();
  await page.locator('#he-import').click();
  const choose = () => page.locator('#csv-import-file').setInputFiles({
    name: 'logins.csv', mimeType: 'text/csv',
    buffer: Buffer.from('name,url,username,password\nAcme,https://acme.example,ana@acme.io,pw-1\n'),
  });
  const dialog = page.getByRole('alertdialog');
  await choose();
  await page.locator('#csv-import-confirm').click();
  await expect(dialog).toContainText('Your account already has saved logins. Restore them first');
  await expect(dialog.getByRole('button', { name: 'Restore', exact: true })).toBeFocused();
  await page.keyboard.press('Escape'); // cancel: nothing imported
  await expect(dialog).toHaveCount(0);
  expect(await readAccounts(page)).toEqual([]);
  await page.locator('#csv-import-confirm').click();
  await dialog.getByRole('button', { name: 'Restore', exact: true }).click();
  await expect(page.locator('#sv-restore')).toBeVisible();
  expect(await readAccounts(page)).toEqual([]);

  // "Import anyway" goes on.
  await page.locator('#nav-home').click();
  await page.locator('#he-import').click();
  await choose();
  await page.locator('#csv-import-confirm').click();
  await dialog.getByRole('button', { name: 'Import anyway' }).click();
  await expect.poll(async () => (await readAccounts(page)).map(a => a.name)).toEqual(['Acme']);
});

test('the empty vault is back as it was after locking and unlocking', async ({ context, extensionId }) => {
  const page = await openPopup(context, extensionId);
  await expect(page.locator('#home-empty')).toBeVisible();
  await page.locator('#btn-logout').click();
  await page.locator('#lock-password').fill(TEST_PASSWORD);
  await page.locator('#lock-login-btn').click();
  await expect(page.locator('#home-empty')).toBeVisible({ timeout: 20_000 });
});

test('a vault with only notes is not an empty vault', async ({ context, extensionId }) => {
  const page = await openPopup(context, extensionId);
  await waitForVault(page);
  await expect(page.locator('#home-empty')).toBeVisible();
  await page.evaluate(async () => {
    await VaultStore.save([{ ...Vault.newItem('note'), title: 'Wifi' }], await VaultKeys.getKey());
  });
  await watchEmptyHome(page);
  await page.reload();
  await expect(page.locator('#home-list .lc-empty')).toHaveText('No logins yet — add one with the + button');
  await expect(page.locator('#home-empty')).toBeHidden();
});
