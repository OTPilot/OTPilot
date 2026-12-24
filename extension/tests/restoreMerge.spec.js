import { test, expect, readAccounts, TEST_PASSWORD, TEST_SECRET } from './fixtures.js';
import { account, session, fakeServer, openPopup, serverItems } from './fakeAccount.js';

// Restoring over a v1 blob a 1.x device wrote, with the account's items in the
// per-item vault: nothing of the vault is deleted, replaced or duplicated.

const personal = () => ({ cloudSession: session(), userPlan: 'personal' });
const OTHER = 'KRSXG5CTMVRXEZLU';
const [JAN, MAR, MAY] = ['2026-01-01T00:00:00.000Z', '2026-03-01T00:00:00.000Z', '2026-05-01T00:00:00.000Z'];

const GITHUB = { title: 'GitHub', password: 'pw-gh', secret: TEST_SECRET, notes: 'keep me', history: ['pw-old'], updatedAt: MAR };
const ITEMS = [GITHUB, { title: 'Bank', password: 'pw-bank' }, { type: 'note', title: 'Wifi', notes: 'n' }];
const v1 = (extra = {}) => ({ name: 'GitHub', email: '', secret: TEST_SECRET, urls: '', _updatedAt: JAN, ...extra });
const oneX = (accounts, tombstones = {}) => ({ writer: null, accounts, tombstones });

async function restore(page, key) {
  await page.locator('#sync-restore-input').fill(key);
  await page.locator('#sync-restore-password').fill(TEST_PASSWORD);
  await page.locator('#btn-restore-key').click();
}

async function start(context, extensionId, blob, items = ITEMS) {
  const acct = await account(context, extensionId, items, { blob });
  await fakeServer(context, acct.server);
  const page = await openPopup(context, extensionId, personal());
  await expect(page.locator('#sv-restore')).toBeVisible();
  return { acct, page };
}

const restored = page => expect(page.locator('#sync-status-text')).toHaveText(/^(Restored|Synced)/, { timeout: 15_000 });
const marker = page => page.evaluate(async () => (await chrome.storage.local.get('restoreUnfinished')).restoreUnfinished);

async function expectUntouched(page, acct, before) {
  expect(acct.server.calls.filter(c => c.startsWith('DELETE /vault'))).toEqual([]);
  expect(await serverItems(page, acct)).toEqual(before);
}

test('an old tombstone never deletes a newer item', async ({ context, extensionId }) => {
  const { acct, page } = await start(context, extensionId, oneX([], { GitHub: JAN }));
  const before = await serverItems(page, acct);
  await restore(page, acct.key);
  await restored(page);
  await expectUntouched(page, acct, before);
  expect((await readAccounts(page)).map(a => a.name).sort()).toEqual(['Bank', 'GitHub']);
});

test('an older secret under the same name never replaces the item', async ({ context, extensionId }) => {
  const { acct, page } = await start(context, extensionId, oneX([v1({ secret: OTHER })]));
  const before = await serverItems(page, acct);
  await restore(page, acct.key);
  await restored(page);
  await expectUntouched(page, acct, before);
});

test('a tombstone newer than the item still deletes it', async ({ context, extensionId }) => {
  const { acct, page } = await start(context, extensionId, oneX([], { GitHub: MAY }));
  await restore(page, acct.key);
  await restored(page);
  expect((await serverItems(page, acct)).map(i => i.title)).toEqual(['Bank', 'Wifi']);
});

test('a newer secret from a 1.x device is kept beside the item, once', async ({ context, extensionId }) => {
  const { acct, page } = await start(context, extensionId, oneX([v1({ secret: OTHER, _updatedAt: MAY })]));
  await restore(page, acct.key);
  await restored(page);
  const items = await serverItems(page, acct);
  expect(items.map(i => [i.title, i.secret])).toEqual([['Bank', ''], ['GitHub', TEST_SECRET], ['GitHub (conflict)', OTHER], ['Wifi', '']]);
});

test('a failed restore retried from Home merges the same way, without duplicates', async ({ context, extensionId }) => {
  const { acct, page } = await start(context, extensionId, oneX([v1()]));
  const before = await serverItems(page, acct);
  // The items come down; the upload of the blob fails.
  acct.server.fail = { '/vault/items': 500 };
  await restore(page, acct.key);
  await expect(page.locator('#btn-restore-key')).toHaveText('Try again');
  expect(await marker(page)).toBeTruthy();
  await page.locator('#nav-home').click();
  await expect(page.locator('#home-wait-retry')).toBeVisible();
  acct.server.fail = {};
  await page.locator('#home-wait-retry').click();
  await expect(page.locator('#home-list')).toContainText('Bank');
  await expect.poll(() => marker(page)).toBeUndefined();
  await expectUntouched(page, acct, before);
  expect((await readAccounts(page)).map(a => a.name).sort()).toEqual(['Bank', 'GitHub']);
});

test('a restore cut short by closing the popup finishes the same way on reopening', async ({ context, extensionId }) => {
  const { acct, page } = await start(context, extensionId, oneX([v1()]));
  const before = await serverItems(page, acct);
  acct.server.fail = { '/vault/items': 500 };
  await restore(page, acct.key);
  await expect(page.locator('#btn-restore-key')).toHaveText('Try again');
  await page.close();
  acct.server.fail = {};
  const again = await context.newPage();
  await again.goto(`chrome-extension://${extensionId}/popup.html`);
  // The restored key is shown first; the sync runs behind it.
  await again.locator('#lock-kit-saved').check();
  await again.locator('#lock-kit-done').click();
  await expect.poll(() => marker(again), { timeout: 15_000 }).toBeUndefined();
  await expectUntouched(again, acct, before);
});

test('turning sync off or another account drops the unfinished restore', async ({ context, extensionId }) => {
  const page = await openPopup(context, extensionId, { restoreUnfinished: { user: 'u1' } });
  await page.evaluate(() => CloudSync.deleteSyncKey());
  expect(await marker(page)).toBeUndefined();
  await page.evaluate(() => chrome.storage.local.set({ restoreUnfinished: { user: 'someone-else' }, cloudSession: { user: { id: 'u1' } } }));
  expect(await page.evaluate(() => unfinishedRestore())).toBe(false);
  expect(await marker(page)).toBeUndefined();
});

// Invariant: after any restore, every live item of the server is still live,
// unchanged, and none is duplicated.
const BLOBS = {
  'no blob': () => false,
  '2.0 blob': () => true,
  '1.x blob': () => oneX([v1()]),
  '1.x blob with old tombstones': () => oneX([], { GitHub: JAN, Bank: JAN, Wifi: JAN }),
  '1.x blob with a stale account and tombstones': () => oneX([v1({ secret: OTHER })], { Bank: MAY }),
};
for (const [name, blob] of Object.entries(BLOBS)) {
  for (const fails of [false, true]) {
    test(`restore invariant: ${name}${fails ? ', failed and retried' : ''}`, async ({ context, extensionId }) => {
      const { acct, page } = await start(context, extensionId, blob());
      const before = await serverItems(page, acct);
      if (fails) {
        acct.server.fail = { '/vault/items': 500 };
        await restore(page, acct.key);
        // Without a blob the key can't even be checked while the vault is down.
        await expect(page.locator('#sync-restore-err')).not.toHaveText('');
        acct.server.fail = {};
      }
      if (name === 'no blob' || !fails) await restore(page, acct.key);
      else await page.locator('#btn-restore-key').click();
      await restored(page);
      await expectUntouched(page, acct, before);
    });
  }
}

test('without a blob, leftovers under an old key do not refuse the right one', async ({ context, extensionId }) => {
  const stale = await account(context, extensionId, [{ title: 'Old', password: 'x' }]);
  const { acct, page } = await start(context, extensionId, false);
  acct.server.items.unshift({ ...stale.server.items[0], revision: 0.5 });
  await restore(page, acct.key);
  await restored(page);
});

test('a server error is not an invalid key', async ({ context, extensionId }) => {
  const { acct, page } = await start(context, extensionId, true);
  acct.server.fail = { '/accounts': 500 };
  await restore(page, acct.key);
  await expect(page.locator('#sync-restore-err')).toHaveText("Couldn't check your key. Check your connection and try again.");
});

test('sync on, plan unknown and no network: never the empty vault', async ({ context, extensionId }) => {
  await fakeServer(context, { fail: { '/auth/sync-user': 500, '/vault/items': 500, '/accounts': 500 } });
  const page = await openPopup(context, extensionId, { cloudSession: session(), syncEnabled: true });
  await page.locator('#nav-home').click();
  await expect(page.locator('#home-wait-retry')).toBeVisible({ timeout: 15_000 });
  await expect(page.locator('#home-empty')).toBeHidden();
});
