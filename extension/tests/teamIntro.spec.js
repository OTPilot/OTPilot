import { test, expect, seedUnlocked, waitForVault, writeAccounts, TEST_SECRET } from './fixtures.js';

// The Team tab is always in the rail (docs/sharing/team-upsell-options.html,
// option A): without a team it says what Team does and how much it costs;
// with an invitation, Accept / Decline on top; with a Team plan but no team,
// a name to create it. The editor's Sharing section points to it.

async function popup(context, extensionId, { plan = 'personal', signedIn = true } = {}) {
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/popup.html`);
  await page.evaluate(() => Promise.all([chrome.storage.local.clear(), chrome.storage.session.clear()]));
  await seedUnlocked(page, { accounts: [], userPlan: plan, ...(signedIn ? { cloudSession: { user: { id: 'user-me' }, access_token: 't', expires_at: 4102444800000 } } : {}) });
  await page.reload();
  await waitForVault(page);
  await writeAccounts(page, [{ name: 'GitHub', email: 'me@example.com', secret: TEST_SECRET, urls: 'github.com', password: 'pw' }]);
  await page.evaluate(async signedIn => {
    SupabaseAuth.getSession = async () => (signedIn ? { user: { id: 'user-me' } } : null);
    Sharing.getMyTeam = async () => null;
    window.apiCalls = [];
    CloudSync.api = async (path, opts = {}) => {
      window.apiCalls.push([opts.method || 'GET', path, opts.body ? JSON.parse(opts.body) : null]);
      return { ok: true, status: 200, json: async () => ({ id: 'team-1', name: 'Acme', owner_id: 'user-me' }) };
    };
    await reloadFromVault(await VaultKeys.getKey());
  }, signedIn);
  return page;
}

test('without a team the Team tab is still there, says what Team does and how much, and Start a team goes to Billing', async ({ context, extensionId }) => {
  const page = await popup(context, extensionId);
  await expect(page.locator('#nav-team')).toBeVisible();
  await page.click('#nav-team');
  const detail = page.locator('#team-detail');
  await expect(detail).toContainText('Share passwords and 2FA with your team');
  await expect(detail.locator('.ti-feat b')).toHaveText(['Share logins, notes and keys', 'Live 2FA codes, never the secret', 'Collections', 'Someone leaves? One tap']);
  await expect(detail.locator('.ti-price')).toContainText('$8 / month per team');
  await expect(detail.locator('.ti-price')).toContainText('or $80 / year · 5 people included · +$2 per extra person');
  await expect(page.locator('#team-start')).toHaveAttribute('href', /\/dashboard\/billing$/);
  await expect(page.locator('#team-tabs .ag-tab')).toHaveCount(0);
  await expect(page.locator('#team-menu')).toBeHidden();
});

test('signed out, the Team tab asks to sign in first', async ({ context, extensionId }) => {
  const page = await popup(context, extensionId, { signedIn: false });
  await page.click('#nav-team');
  await page.locator('#team-signin').click();
  await expect(page.locator('#sync-panel')).toBeVisible();
});

test('an invitation waiting shows on top of the Team tab, without the price, and Accept answers it', async ({ context, extensionId }) => {
  const page = await popup(context, extensionId);
  await page.evaluate(() => { _notices.invites = [{ token: 'tok-1', team_name: 'Acme', inviter: 'maria@acme.io', expires_at: new Date(Date.now() + 40 * 3600e3).toISOString() }]; });
  await page.click('#nav-team');
  const inv = page.locator('.ti-invite');
  await expect(inv).toContainText('maria@acme.io invited you to Acme');
  await expect(page.locator('#team-detail')).toContainText('Joining is free for you');
  await expect(page.locator('.ti-price')).toHaveCount(0);
  await inv.locator('[data-act=accept]').click();
  await expect.poll(() => page.evaluate(() => window.apiCalls.map(c => `${c[0]} ${c[1]}`))).toContain('POST /teams/accept/tok-1');
});

test('with a Team plan but no team yet, the tab names and creates it', async ({ context, extensionId }) => {
  const page = await popup(context, extensionId, { plan: 'team_lite' });
  await page.click('#nav-team');
  await expect(page.locator('#team-detail')).toContainText('Your Team plan is ready');
  await page.locator('#team-create').click(); // a name first
  expect(await page.evaluate(() => window.apiCalls.filter(c => c[1] === '/teams').length)).toBe(0);
  await page.fill('#team-create-name', 'Acme');
  await page.locator('#team-create').click();
  await expect.poll(() => page.evaluate(() => window.apiCalls.filter(c => c[1] === '/teams'))).toEqual([['POST', '/teams', { name: 'Acme' }]]);
});

test('without a Team plan, a saved login\'s Sharing section points to the Team tab', async ({ context, extensionId }) => {
  const page = await popup(context, extensionId);
  await page.click('#nav-settings');
  await page.locator('.acc-head', { hasText: 'GitHub' }).click();
  const teaser = page.locator('#acc-detail .sh-teaser');
  await expect(teaser).toContainText('Share GitHub with your team');
  await expect(page.locator('#acc-detail .sh-editor')).toHaveCount(0);
  await teaser.locator('.sh-teaser-row').click();
  await expect(page.locator('#team-panel')).toBeVisible();
});

test('See Team asks before leaving unsaved edits in the editor', async ({ context, extensionId }) => {
  const page = await popup(context, extensionId);
  await page.click('#nav-settings');
  await page.locator('.acc-head', { hasText: 'GitHub' }).click();
  await page.fill('#acc-detail .acc-email', 'changed@example.com');
  await page.locator('#acc-detail .sh-teaser-row').click();
  await expect(page.locator('.ag-confirm')).toContainText('without saving');
  await page.locator('.ag-confirm [data-act=cancel]').click();
  await expect(page.locator('#settings-panel')).toBeVisible();
  await expect(page.locator('#acc-detail .acc-email')).toHaveValue('changed@example.com');
});

test('an invitation that can\'t be answered (offline) says so and can be tried again', async ({ context, extensionId }) => {
  const page = await popup(context, extensionId);
  await page.evaluate(() => {
    _notices.invites = [{ token: 'tok-1', team_name: 'Acme', inviter: 'maria@acme.io' }];
    CloudSync.api = async () => { throw new TypeError('Failed to fetch'); };
  });
  await page.click('#nav-team');
  await page.locator('.ti-invite [data-act=accept]').click();
  await expect(page.locator('#status-msg')).toContainText('Could not reach OTPilot');
  await expect(page.locator('.ti-invite [data-act=accept]')).toBeEnabled();
});

test('an invitation arriving after the Team tab opened shows there', async ({ context, extensionId }) => {
  const page = await popup(context, extensionId);
  await page.click('#nav-team');
  await expect(page.locator('#team-start')).toBeVisible();
  await page.evaluate(() => renderNotices({ invites: [{ token: 'tok-1', team_name: 'Acme', inviter: 'maria@acme.io' }], notices: [] }));
  await expect(page.locator('.ti-invite')).toContainText('invited you to Acme');
});

test('the intro never calls live 2FA codes end-to-end encrypted, and a note\'s teaser offers only what a note can give', async ({ context, extensionId }) => {
  const page = await popup(context, extensionId);
  await page.click('#nav-team');
  await expect(page.locator('#team-detail .ag-safe')).toContainText('live 2FA codes are made by the server');
  await page.evaluate(async () => {
    await VaultStore.save(Vault.newItem('note', { title: 'Runbook', notes: 'x' }), await VaultKeys.getKey());
    await reloadFromVault(await VaultKeys.getKey());
  });
  await page.click('#nav-settings');
  await page.locator('.acc-head', { hasText: 'Runbook' }).click();
  await expect(page.locator('#acc-detail .sh-teaser')).toContainText('Everything or chosen fields · Team plan');
});

test('the team name being typed stays when invitations load or change', async ({ context, extensionId }) => {
  const page = await popup(context, extensionId, { plan: 'team_lite' });
  await page.click('#nav-team');
  await page.fill('#team-create-name', 'Acme');
  await page.evaluate(() => renderNotices({ invites: [], notices: [] }));
  await expect(page.locator('#team-create-name')).toHaveValue('Acme');
  await page.evaluate(() => renderNotices({ invites: [{ token: 'tok-1', team_name: 'Other', inviter: 'x@y.io' }], notices: [] }));
  await expect(page.locator('.ti-invite')).toContainText('invited you to Other');
  await expect(page.locator('#team-create-name')).toHaveValue('Acme');
  // The same invitation, its team renamed meanwhile: shown with the new name.
  await page.evaluate(() => renderNotices({ invites: [{ token: 'tok-1', team_name: 'Other Ops', inviter: 'x@y.io' }], notices: [] }));
  await expect(page.locator('.ti-invite')).toContainText('invited you to Other Ops');
  await expect(page.locator('#team-create-name')).toHaveValue('Acme');
});
