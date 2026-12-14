import { test, expect, seedUnlocked, waitForVault, writeAccounts, readAccounts, TEST_SECRET } from './fixtures.js';

// Stub only the transport in the real MV3 service worker. Keep the token
// refresh, Chrome message handler, CloudSync and popup click handlers intact.
async function authFixture(context, extensionId, { failure, plan = 'personal', syncEnabled = true, signedIn = true }) {
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
  await worker.evaluate(failure => {
    globalThis.refreshRequests = 0;
    globalThis.fetch = async url => {
      if (String(url).includes('/auth/v1/token?grant_type=refresh_token')) {
        globalThis.refreshRequests++;
        if (typeof failure === 'number') return new Response(null, { status: failure });
      }
      throw new TypeError('Failed to fetch');
    };
  }, failure);
  await context.route(/^https?:\/\//, route => route.abort('internetdisconnected'));
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/popup.html`);
  const cloudSession = {
    access_token: 'old-token', refresh_token: 'old-refresh', expires_at: Date.now() - 10_000,
    user: { id: '00000000-0000-0000-0000-000000000001', email: 'previous@example.test' },
  };
  await seedUnlocked(page, {
    userPlan: plan, syncEnabled,
    trialOffer: { enabled: false, at: Date.now() },
    ...(signedIn ? { cloudSession } : {}),
    'sr:fake-share': { encrypted: 'fixture' }, sharesWithMe: { shares: [] }, sharesPublished: {},
  });
  await page.evaluate(() => chrome.storage.session.set({ shareKeys: {}, collectionKeys: {} }));
  await writeAccounts(page, [{ name: 'Local code', secret: TEST_SECRET, urls: '' }]);
  await page.reload();
  await waitForVault(page);
  return { page, worker, cloudSession };
}

const readAuth = page => page.evaluate(() => chrome.storage.local.get(['cloudSession', 'signOutReason']));

async function expectSignedOut(page, reason) {
  expect(await readAuth(page)).toEqual({ signOutReason: reason });
  expect(await page.evaluate(() => chrome.storage.local.get(['sr:fake-share', 'sharesWithMe', 'sharesPublished']))).toEqual({});
  expect(await page.evaluate(() => chrome.storage.session.get(['shareKeys', 'collectionKeys']))).toEqual({});
  expect(await readAccounts(page)).toEqual([expect.objectContaining({ name: 'Local code' })]);
}

for (const failure of ['network failure', 503]) {
  test(`refresh ${failure}: Sync shows a retryable error and preserves the session`, async ({ context, extensionId }) => {
    const { page, worker, cloudSession } = await authFixture(context, extensionId, { failure });
    await page.locator('#nav-sync').click();
    await expect(page.locator('#sv-active')).toBeVisible();
    const before = await worker.evaluate(() => globalThis.refreshRequests);
    await page.locator('#btn-sync-now').click();
    await expect(page.locator('#sync-status-text')).toHaveText('Could not reach the auth server. Try again.');
    expect(await worker.evaluate(() => globalThis.refreshRequests)).toBeGreaterThan(before);
    expect(await readAuth(page)).toEqual({ cloudSession });
    await expect(page.locator('#sv-active')).toBeVisible();
  });
}

for (const syncEnabled of [false, true]) {
  test(`${syncEnabled ? 'Stop sync' : 'Free sign out'} still tears down local access offline`, async ({ context, extensionId }) => {
    const { page, worker } = await authFixture(context, extensionId, {
      failure: 'network failure', plan: syncEnabled ? 'personal' : 'free', syncEnabled,
    });
    await page.locator('#nav-sync').click();
    await expect(page.locator(syncEnabled ? '#sv-active' : '#sv-free')).toBeVisible();
    const before = await worker.evaluate(() => globalThis.refreshRequests);
    if (syncEnabled) {
      await page.locator('#btn-cloud-signout').click();
      await page.locator('#btn-confirm-stop-sync').click();
    } else {
      await page.locator('#btn-free-signout').click();
    }
    await expect(page.locator('#sv-signin')).toBeVisible();
    expect(await worker.evaluate(() => globalThis.refreshRequests)).toBeGreaterThan(before);
    await expectSignedOut(page, 'signed-out');
    const stored = await page.evaluate(() => chrome.storage.local.get('syncEnabled'));
    expect(stored.syncEnabled).not.toBe(true);
  });
}

test('background 401 on refresh clears shared access without opening Sync', async ({ context, extensionId }) => {
  const { page, worker, cloudSession } = await authFixture(context, extensionId, { failure: 401, signedIn: false });
  const token = await worker.evaluate(async cloudSession => {
    await chrome.storage.local.set({ cloudSession });
    return SupabaseAuth.getAccessToken();
  }, cloudSession);
  expect(token).toBeNull();
  expect(await worker.evaluate(() => globalThis.refreshRequests)).toBeGreaterThan(0);
  await expectSignedOut(page, 'expired');
});
