import { test, expect, readAccounts, TEST_PASSWORD, TEST_SECRET, confirmRecoveryKit, useRecoveryKey } from './fixtures.js';
import { account, session, fakeServer, openPopup, serverItems, failDownload } from './fakeAccount.js';

// Restoring over a v1 blob a 1.x device wrote: the vault downloaded from
// /vault/items is the truth, and the blob only adds the codes it lacks.

const personal = () => ({ cloudSession: session(), userPlan: 'personal' });
const OTHER = 'KRSXG5CTMVRXEZLU';
const THIRD = 'MFRGGZDFMZTWQ2LK';
const [JAN, MAR, MAY] = ['2026-01-01T00:00:00.000Z', '2026-03-01T00:00:00.000Z', '2026-05-01T00:00:00.000Z'];

const GITHUB = { title: 'GitHub', password: 'pw-gh', secret: TEST_SECRET, notes: 'keep me', history: ['pw-old'], updatedAt: MAR };
const ITEMS = [GITHUB, { title: 'Bank', password: 'pw-bank' }, { type: 'note', title: 'Wifi', notes: 'n' }];
const v1 = (extra = {}) => ({ name: 'GitHub', email: '', secret: TEST_SECRET, urls: '', _updatedAt: JAN, ...extra });
const oneX = (accounts, tombstones = {}) => ({ writer: null, accounts, tombstones });

async function restore(page, key) {
  await useRecoveryKey(page);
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

// Every item the server had is as it was, never written or deleted; what's new
// is exactly `added` (title, secret).
async function expectOnlyAdded(page, acct, before, added = []) {
  const ids = new Set(before.map(i => i.id));
  expect(acct.server.calls.filter(c => c.startsWith('DELETE /vault') || (c.startsWith('PUT /vault/items/') && ids.has(c.split('/').pop())))).toEqual([]);
  const after = await serverItems(page, acct);
  expect(after.filter(i => ids.has(i.id))).toEqual(before);
  const order = list => list.map(([t, s]) => `${t} ${s}`).sort();
  expect(order(after.filter(i => !ids.has(i.id)).map(i => [i.title, i.secret]))).toEqual(order(added));
}

async function check(context, extensionId, { items = ITEMS, accounts = [], tombstones = {}, added = [] }) {
  const { acct, page } = await start(context, extensionId, oneX(accounts, tombstones), items);
  const before = await serverItems(page, acct);
  await restore(page, acct.key);
  await restored(page);
  await expectOnlyAdded(page, acct, before, added);
  // The blob left behind is a 2.0 one: the next sync changes nothing.
  await confirmRecoveryKit(page);
  await page.locator('#btn-sync-now').click();
  await restored(page);
  await expectOnlyAdded(page, acct, before, added);
}

// Two logins sharing one 2FA secret.
const TWINS = [
  { title: 'A', username: 'ana', urls: ['a.example'], password: 'pw-a', secret: TEST_SECRET, notes: 'na', updatedAt: JAN },
  { title: 'B', username: 'bo', urls: ['b.example'], password: 'pw-b', secret: TEST_SECRET, notes: 'nb', updatedAt: MAR },
];
const A = v1({ name: 'A', email: 'ana', urls: 'a.example', _updatedAt: JAN });
const B = v1({ name: 'B', email: 'bo', urls: 'b.example', _updatedAt: MAR });

test('two logins sharing a secret stay as they are', async ({ context, extensionId }) => {
  await check(context, extensionId, { items: TWINS, accounts: [A, B] });
});

test('two logins sharing a secret, listed the other way round with one timestamp', async ({ context, extensionId }) => {
  await check(context, extensionId, { items: TWINS, accounts: [{ ...B, _updatedAt: MAY }, { ...A, _updatedAt: MAY }] });
});

test('one of them renamed on the 1.x device, with its tombstone', async ({ context, extensionId }) => {
  await check(context, extensionId, { items: TWINS, accounts: [A, { ...B, name: 'B2', _updatedAt: MAY }], tombstones: { B: MAY } });
});

test('one of them already deleted from the vault does not overwrite the other', async ({ context, extensionId }) => {
  await check(context, extensionId, { items: [TWINS[0]], accounts: [A, B] });
});

test('a tombstone of the blob never deletes an item', async ({ context, extensionId }) => {
  await check(context, extensionId, { tombstones: { GitHub: MAY, Bank: MAY, Wifi: MAY } });
});

test('another secret under the same name and username is added beside it, once', async ({ context, extensionId }) => {
  await check(context, extensionId, { accounts: [v1({ secret: ` ${OTHER.toLowerCase()} ` }), v1()], added: [['GitHub (conflict)', ` ${OTHER.toLowerCase()} `]] });
});

test('a code the vault lacks is added, unless a tombstone says it was deleted', async ({ context, extensionId }) => {
  await check(context, extensionId, {
    accounts: [v1({ name: 'New', secret: OTHER }), v1({ name: 'Gone', secret: THIRD, _updatedAt: JAN })],
    tombstones: { Gone: MAR },
    added: [['New', OTHER]],
  });
});

test('an account only a 1.x device used gets every login of the blob', async ({ context, extensionId }) => {
  const { acct, page } = await start(context, extensionId, oneX([A, B, v1({ name: 'Gone', secret: OTHER })], { Gone: MAY }), []);
  await restore(page, acct.key);
  await restored(page);
  expect((await serverItems(page, acct)).map(i => i.title)).toEqual(['A', 'B']);
});

test('a failed upload of the blob, after merging, is retried without doubles', async ({ context, extensionId }) => {
  const { acct, page } = await start(context, extensionId, oneX([v1({ name: 'New', secret: OTHER })]));
  const before = await serverItems(page, acct);
  acct.server.fail = { 'PUT /accounts': 500 };
  await restore(page, acct.key);
  await expect(page.locator('#btn-restore-key')).toHaveText('Try again');
  expect(await marker(page)).toBeTruthy();
  acct.server.fail = {};
  await page.locator('#btn-restore-key').click();
  await restored(page);
  expect(await marker(page)).toBeUndefined();
  await expectOnlyAdded(page, acct, before, [['New', OTHER]]);
});

test('a failed restore retried from Home merges the same way, without duplicates', async ({ context, extensionId }) => {
  const { acct, page } = await start(context, extensionId, oneX([v1()]));
  const before = await serverItems(page, acct);
  // The items come down; the upload of the blob fails.
  failDownload(acct.server);
  await restore(page, acct.key);
  await expect(page.locator('#btn-restore-key')).toHaveText('Try again');
  expect(await marker(page)).toBeTruthy();
  await page.locator('#nav-home').click();
  await expect(page.locator('#home-wait-retry')).toBeVisible();
  acct.server.before = null;
  await page.locator('#home-wait-retry').click();
  await expect(page.locator('#home-list')).toContainText('Bank');
  await expect.poll(() => marker(page)).toBeUndefined();
  await expectOnlyAdded(page, acct, before);
  expect((await readAccounts(page)).map(a => a.name).sort()).toEqual(['Bank', 'GitHub']);
});

test('a restore cut short by closing the popup finishes the same way on reopening', async ({ context, extensionId }) => {
  const { acct, page } = await start(context, extensionId, oneX([v1()]));
  const before = await serverItems(page, acct);
  failDownload(acct.server);
  await restore(page, acct.key);
  await expect(page.locator('#btn-restore-key')).toHaveText('Try again');
  await page.close();
  acct.server.before = null;
  const again = await context.newPage();
  await again.goto(`chrome-extension://${extensionId}/popup.html`);
  // The restored key is shown first; the sync runs behind it.
  await confirmRecoveryKit(again);
  await expect.poll(() => marker(again), { timeout: 15_000 }).toBeUndefined();
  await expectOnlyAdded(again, acct, before);
});

test('turning sync off or another account drops the unfinished restore', async ({ context, extensionId }) => {
  const page = await openPopup(context, extensionId, { restoreUnfinished: { user: 'u1' } });
  await page.evaluate(() => CloudSync.deleteSyncKey());
  expect(await marker(page)).toBeUndefined();
  await page.evaluate(() => chrome.storage.local.set({ restoreUnfinished: { user: 'someone-else' }, cloudSession: { user: { id: 'u1' } } }));
  expect(await page.evaluate(() => unfinishedRestore())).toBeNull();
  expect(await marker(page)).toBeUndefined();
});

// Invariant, over generated vaults, blobs and tombstones (seeded): after a
// restore every item of the server is as it was, and only the codes the vault
// lacked, not deleted since, are added.
function generate(seed) {
  let state = seed * 2654435761 % 2147483647;
  const random = () => (state = state * 48271 % 2147483647) / 2147483647;
  const pick = list => list[Math.floor(random() * list.length)];
  const some = (max, make) => Array.from({ length: Math.floor(random() * (max + 1)) }, make);
  const name = () => pick(['GitHub', 'Bank', 'Mail']);
  const user = () => pick(['ana', 'bo']);
  const date = () => pick([JAN, MAR, MAY]);
  const items = some(4, (_, i) => ({
    title: name(), username: user(), urls: [pick(['a.example', 'b.example'])], password: `pw${i}-${seed}`,
    secret: pick([TEST_SECRET, OTHER, '']), notes: pick(['', 'n']), history: pick([[], ['old']]), updatedAt: date(),
  }));
  const accounts = some(4, () => v1({ name: name(), email: user(), secret: pick([TEST_SECRET, OTHER, THIRD]), urls: 'x.example', _updatedAt: date() }));
  const tombstones = Object.fromEntries(some(2, () => [name(), date()]));
  const added = accounts
    .filter(a => !items.some(i => i.secret === a.secret) && !(tombstones[a.name] >= a._updatedAt))
    .map(a => [items.some(i => i.title === a.name && i.username === a.email) ? `${a.name} (conflict)` : a.name, a.secret]);
  return { items, accounts, tombstones, added };
}

for (let seed = 1; seed <= 36; seed++) {
  test(`restore invariant, generated case ${seed}`, async ({ context, extensionId }) => {
    await check(context, extensionId, generate(seed));
  });
}

test('without a blob or with a 2.0 one, nothing is added or written', async ({ context, extensionId }) => {
  for (const blob of [false, true]) {
    const { acct, page } = await start(context, extensionId, blob);
    const before = await serverItems(page, acct);
    await restore(page, acct.key);
    await restored(page);
    await expectOnlyAdded(page, acct, before);
    await page.evaluate(() => Promise.all([chrome.storage.local.clear(), chrome.storage.session.clear()]));
    await page.close();
    await context.unrouteAll();
  }
});

test('without a blob, leftovers under an old key do not refuse the right one', async ({ context, extensionId }) => {
  const stale = await account(context, extensionId, [{ title: 'Old', password: 'x' }]);
  const { acct, page } = await start(context, extensionId, false);
  acct.server.items.unshift({ ...stale.server.items[0], revision: 0.5 });
  await restore(page, acct.key);
  await page.getByRole('button', { name: 'Restore what can be read' }).click();
  // Accepted, but not called complete.
  await expect(page.locator('#sync-status-text')).toHaveText('1 item on the server couldn’t be read with this key and wasn’t restored.');
  await expect(page.locator('#sync-unreadable')).toBeVisible();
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
