import { test, expect, seedUnlocked, waitForVault, writeAccounts, TEST_SECRET } from './fixtures.js';
import { installFakeCollections } from './fakeCollections.js';

// Team collections in the popup: managed from the Team tab, their items in
// the Vault view (saved straight to the collection), moving personal items in.

const TEAM = { id: 'team-1', name: 'Acme', owner_id: 'user-me' };

async function teamPopup(context, extensionId, accounts = []) {
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/popup.html`);
  await page.evaluate(() => Promise.all([chrome.storage.local.clear(), chrome.storage.session.clear()]));
  await seedUnlocked(page, { accounts: [], userPlan: 'team_lite' });
  await page.reload();
  await waitForVault(page);
  if (accounts.length) {
    await writeAccounts(page, accounts);
    await page.evaluate(async () => reloadFromVault(await VaultKeys.getKey()));
  }
  await installFakeCollections(page);
  // A teammate with a keypair of their own; the team API stubbed.
  await page.evaluate(async team => {
    const kp = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveKey']);
    const pub = VaultCrypto.b64e(await crypto.subtle.exportKey('raw', kp.publicKey));
    fake.emails['user-bob'] = 'bob@team.test';
    fake.emails['user-new'] = 'new@team.test';
    Sharing.getMyTeam = async () => team;
    Sharing.getMembers = async () => [
      { user_id: 'user-me', email: 'me@team.test', role: 'owner', public_key: await TeamKeys.getPublicKeyB64() },
      { user_id: 'user-bob', email: 'bob@team.test', role: 'member', public_key: pub },
      { user_id: 'user-new', email: 'new@team.test', role: 'member', public_key: null },
    ];
    SupabaseAuth.getSession = async () => ({ user: { id: 'user-me' } });
    // GET /teams/:id (seats, invitations) and the team calls, recorded.
    window.teamCalls = [];
    window.teamInvites = [{ id: 'inv-1', email: 'lucia@acme.io', created_at: new Date(Date.now() - 2 * 3600e3).toISOString(), expires_at: new Date(Date.now() + 46 * 3600e3).toISOString() }];
    Sharing.getTeam = async () => ({ team: { ...team, seat_limit: 5 }, members: await Sharing.getMembers(), used_seats: 3, invites: team.owner_id === 'user-me' ? window.teamInvites : undefined });
    const call = name => async (...args) => { window.teamCalls.push([name, ...args.slice(1)]); return window.teamReply?.[name] || { ok: true }; };
    for (const n of ['inviteMember', 'cancelInvite', 'resendInvite', 'renameTeam', 'deleteTeam', 'leaveTeam', 'removeMember']) Sharing[n] = call(n);
  }, TEAM);
  return page;
}

async function openTeam(page) {
  await page.evaluate(() => showView('team'));
  await expect(page.locator('#team-tabs .ag-tab')).toHaveCount(2);
  await expect(page.locator('#team-detail .ag-head')).toBeVisible();
}

async function openCollection(page, name) {
  await openTeam(page);
  await page.locator('.ag-tab[data-tab=collections]').click();
  await page.locator('.coll-row', { hasText: name }).click();
  await expect(page.locator('.coll-members')).toBeVisible();
}

test('Team tab: a new collection from its sheet, then a teammate added with a role (View by default); someone not set up can\'t be picked', async ({ context, extensionId }) => {
  const page = await teamPopup(context, extensionId);
  await openTeam(page);
  await page.locator('.ag-tab[data-tab=collections]').click();
  await page.locator('#team-detail [data-act=new]').first().click();
  await page.fill('.team-name-input', 'Infra');
  await page.locator('.ag-sheet [data-act=save]').click();
  // It opens on its page.
  await expect(page.locator('#team-detail .ag-head')).toContainText('Infra');
  await expect(page.locator('.coll-member')).toContainText(['me@team.test (you)']);

  await page.locator('[data-act=add-member]').click();
  const sheet = page.locator('.ag-sheet');
  // Nobody is picked up front, and Add waits for a choice; View is the default.
  await expect(sheet.locator('.coll-add-btn')).toBeDisabled();
  await expect(sheet.locator('input[name=coll-role][value=view]')).toBeChecked();
  await expect(sheet.locator('.sh-o', { hasText: 'View' })).toContainText('Default');
  await expect(sheet.locator('.coll-add-user[value=user-new]')).toBeDisabled();
  await expect(sheet.locator('.sh-pi', { hasText: 'new@team.test' })).toContainText('Can\'t add yet: hasn\'t signed in to OTPilot 2.0');
  // The invitation still waiting is listed too, greyed out, saying why.
  await expect(sheet.locator('.sh-invited')).toContainText('lucia@acme.io');
  await expect(sheet.locator('.sh-invited')).toContainText('can\'t add until they accept');
  await expect(sheet.locator('.sh-waiting-note')).toBeVisible();
  await sheet.locator('.coll-add-user[value=user-bob]').check();
  await expect(sheet.locator('.coll-add-btn')).toHaveText('Add 1 person');
  await sheet.locator('.coll-add-btn').click();
  await expect(page.locator('.coll-member', { hasText: 'bob@team.test' })).toContainText('Can view');
  const role = await page.evaluate(() => [...fake.collections.values()][0].members.get('user-bob').role);
  expect(role).toBe('view');
});

test('removing a teammate from a collection asks first, naming the passwords they could see, then changes their role or removes them', async ({ context, extensionId }) => {
  const page = await teamPopup(context, extensionId);
  await page.evaluate(async () => {
    const c = await VaultCollections.create('team-1', 'Infra');
    const db = Vault.newItem('server', { title: 'Prod DB' });
    Vault.getField(db, 'password').value = 'pw';
    await VaultCollections.save(c, db);
    await VaultCollections.save(c, Vault.newItem('note', { title: 'Just a note' }));
    fake.collections.get(c.id).members.set('user-bob', { role: 'edit', wrapped_key: 'k' });
  });
  await openCollection(page, 'Infra');
  await page.locator('button.coll-member', { hasText: 'bob@team.test' }).click();
  const sheet = page.locator('.ag-sheet');
  await expect(sheet.locator('input[name=coll-role][value=edit]')).toBeChecked();
  await sheet.locator('.sh-o', { hasText: 'Manage' }).click();
  await sheet.locator('[data-act=save]').click();
  await expect.poll(() => page.evaluate(() => [...fake.collections.values()][0].members.get('user-bob').role)).toBe('manage');

  await page.locator('button.coll-member', { hasText: 'bob@team.test' }).click();
  await sheet.locator('[data-act=remove]').click();
  const modal = page.locator('.sh-confirm');
  // Said before removing (it used to come after).
  await expect(modal.locator('.rotate-advice')).toContainText('could see 1 item with passwords or secrets (Prod DB)');
  expect(await page.evaluate(() => [...fake.collections.values()][0].members.has('user-bob'))).toBe(true);
  await modal.locator('[data-act=confirm]').click();
  await expect(page.locator('.coll-member', { hasText: 'bob@team.test' })).toHaveCount(0);
  expect(await page.evaluate(() => [...fake.collections.values()][0].members.has('user-bob'))).toBe(false);
});

test('Team: Members | Collections tabs, the team with its seats on top, each member with their role and collections, and who can\'t receive yet', async ({ context, extensionId }) => {
  const page = await teamPopup(context, extensionId);
  await page.evaluate(async () => {
    const c = await VaultCollections.create('team-1', 'Infra');
    fake.collections.get(c.id).members.set('user-bob', { role: 'edit', wrapped_key: 'k' });
    await chrome.storage.local.set({ userPlan: 'team_lite' });
  });
  await openTeam(page);
  await expect(page.locator('#team-tabs .ag-tab')).toHaveText(['Members3', 'Collections1']);
  await expect(page.locator('#team-tabs .ag-tab[data-tab=members]')).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('#team-detail .ag-head')).toContainText('Acme');
  await expect(page.locator('#team-detail .ag-head')).toContainText('Team Lite · you\'re the owner');
  // Seats: members and invitations waiting.
  await expect(page.locator('.team-seats-chip')).toHaveText('4 of 5 seats');
  await expect(page.locator('.team-members-note')).toHaveCount(0);
  const rows = page.locator('#team-members .team-member');
  await expect(rows.nth(0)).toContainText('me@team.test (you)');
  await expect(rows.nth(0)).toContainText('Owner');
  await expect(rows.filter({ hasText: 'bob@team.test' })).toContainText('In 1 collection');
  await expect(rows.filter({ hasText: 'bob@team.test' })).toContainText('Member');
  await expect(rows.filter({ hasText: 'new@team.test' })).toContainText('Hasn\'t signed in to OTPilot 2.0 yet: nothing can be shared with them until then');
  await expect(rows.nth(0).locator('.sh-pav')).toHaveCount(1);
  // A person's sheet: their collections.
  await rows.filter({ hasText: 'bob@team.test' }).click();
  await expect(page.locator('.ag-sheet')).toContainText('In collections');
  await expect(page.locator('.ag-sheet .ag-card-row', { hasText: 'Infra' })).toContainText('Can edit');
  await page.keyboard.press('Escape');
  await page.locator('.ag-tab[data-tab=collections]').click();
  await expect(page.locator('.coll-row', { hasText: 'Infra' })).toContainText('2 members · 0 items');
  await expect(page.locator('.coll-row', { hasText: 'Infra' })).toContainText('Can manage');
  await expect(page.locator('.coll-row .sh-cav')).toHaveCount(1);
});

test('removing someone from the team asks first: what they lose, that their vault stays theirs, and what they could see', async ({ context, extensionId }) => {
  const page = await teamPopup(context, extensionId);
  await page.evaluate(async () => {
    const c = await VaultCollections.create('team-1', 'Infra');
    const k = Vault.newItem('api', { title: 'Stripe' });
    Vault.getField(k, 'apiKey').value = 'sk_live';
    await VaultCollections.save(c, k);
    fake.collections.get(c.id).members.set('user-bob', { role: 'edit', wrapped_key: 'k' });
  });
  await openTeam(page);
  await page.locator('.team-member', { hasText: 'bob@team.test' }).click();
  await page.locator('.ag-sheet [data-act=remove]').click();
  const modal = page.locator('.sh-confirm');
  await expect(modal).toContainText('Remove bob@team.test from the team?');
  await expect(modal).toContainText('They leave its 1 collection and lose what you shared with them. Their own vault stays theirs.');
  await expect(modal.locator('.rotate-advice')).toContainText('Stripe');
  await modal.locator('[data-act=cancel]').click();
  expect(await page.evaluate(() => window.teamCalls)).toEqual([]);
  await page.locator('.team-member', { hasText: 'bob@team.test' }).click();
  await page.locator('.ag-sheet [data-act=remove]').click();
  await modal.locator('[data-act=confirm]').click();
  await expect(page.locator('#status-msg')).toContainText('bob@team.test is no longer in the team');
  expect(await page.evaluate(() => window.teamCalls)).toEqual([['removeMember', 'user-bob']]);
});

test('invitations: listed with when they expire, Resend and Cancel; + Invite says how many seats it uses and reports errors', async ({ context, extensionId }) => {
  const page = await teamPopup(context, extensionId);
  await openTeam(page);
  const inv = page.locator('.team-invite', { hasText: 'lucia@acme.io' });
  await expect(inv).toContainText('Invited 2 h ago · expires in 46 h');
  await inv.locator('[data-act=resend]').click();
  await expect(page.locator('#status-msg')).toContainText('Invitation sent again');
  await page.evaluate(() => { window.teamInvites = []; });
  await page.locator('.team-invite [data-act=cancel]').click();
  await expect(page.locator('#status-msg')).toContainText('Invitation cancelled');
  await expect(page.locator('.team-invite')).toHaveCount(0);
  expect(await page.evaluate(() => window.teamCalls)).toEqual([['resendInvite', 'inv-1'], ['cancelInvite', 'inv-1']]);

  await page.locator('#team-detail .sh-addrow[data-act=invite]').click();
  const sheet = page.locator('.ag-sheet');
  await expect(sheet).toContainText('Uses 1 of your 5 seats (3 used)');
  await page.evaluate(() => { window.teamReply = { inviteMember: { ok: false, error: 'user_already_in_team' } }; });
  await sheet.locator('#team-invite-email').fill('ana@acme.io');
  await sheet.locator('#team-invite-btn').click();
  await expect(sheet.locator('.ag-err')).toContainText('already belongs to a team');
  await page.evaluate(() => { window.teamReply = {}; });
  await sheet.locator('#team-invite-btn').click();
  await expect(page.locator('#status-msg')).toContainText('Invited ana@acme.io');
  await expect(page.locator('.ag-sheet')).toHaveCount(0);
});

test('the team\'s ⋯: the owner renames it or deletes it (told the subscription isn\'t cancelled); a member leaves it', async ({ context, extensionId }) => {
  const page = await teamPopup(context, extensionId);
  await openTeam(page);
  await page.click('#team-menu');
  await expect(page.locator('.ag-menu button')).toHaveText(['Rename team', 'Manage on the web dashboard ↗', 'Delete team…']);
  await page.locator('.ag-menu [data-act=rename]').click();
  await page.fill('.team-name-input', 'Acme Ops');
  await page.locator('.ag-sheet [data-act=save]').click();
  await expect(page.locator('#status-msg')).toContainText('Team renamed');
  await page.click('#team-menu');
  await page.locator('.ag-menu [data-act=delete]').click();
  const modal = page.locator('.sh-confirm');
  await expect(modal).toContainText('doesn\'t cancel the subscription');
  await expect(modal.locator('a')).toHaveAttribute('href', /\/dashboard\/billing$/);
  await modal.locator('[data-act=cancel]').click();
  expect(await page.evaluate(() => window.teamCalls)).toEqual([['renameTeam', 'Acme Ops']]);

  // A member: Leave team… instead. The server gives a member neither the
  // seats nor the invitations, and only the teammates they share with.
  await page.evaluate(() => {
    const team = { id: 'team-1', name: 'Acme', owner_id: 'user-bob' };
    Sharing.getMyTeam = async () => team;
    const getTeam = Sharing.getTeam;
    Sharing.getTeam = async id => ({ ...await getTeam(id), team, invites: undefined, used_seats: undefined });
  });
  await openTeam(page);
  await expect(page.locator('#team-detail .ag-head')).toContainText('owned by bob@team.test');
  await expect(page.locator('.team-invite')).toHaveCount(0);
  await expect(page.locator('[data-act=invite]')).toHaveCount(0);
  await expect(page.locator('.team-seats-chip')).toHaveCount(0);
  await expect(page.locator('.team-members-note')).toContainText('not the whole team');
  await page.click('#team-menu');
  await expect(page.locator('.ag-menu button')).toHaveText(['Manage on the web dashboard ↗', 'Leave team…']);
  await page.locator('.ag-menu [data-act=leave]').click();
  await expect(modal).toContainText('Your own vault stays yours');
  await modal.locator('[data-act=confirm]').click();
  await expect.poll(() => page.evaluate(() => window.teamCalls.map(c => c[0]))).toEqual(['renameTeam', 'leaveTeam']);
});

test('Vault: shared items are listed with their collection and saved straight to it; viewers only read', async ({ context, extensionId }) => {
  const page = await teamPopup(context, extensionId, [{ name: 'Mine', email: '', secret: TEST_SECRET, urls: '' }]);
  const ids = await page.evaluate(async () => {
    const edit = await VaultCollections.create('team-1', 'Infra');
    const view = await VaultCollections.create('team-1', 'Finance');
    fake.collections.get(view.id).members.get('user-me').role = 'view';
    const a = Vault.newItem('login', { title: 'AWS root', urls: ['aws.amazon.com'] });
    Vault.getField(a, 'password').value = 'old';
    await VaultCollections.save(edit, a);
    await VaultCollections.save(view, Vault.newItem('note', { title: 'Bank PIN' }));
    await refreshSharedItems();
    return { a: a.id, edit: edit.id };
  });
  await page.click('#nav-settings');
  await expect(page.locator('.acc-row')).toHaveCount(3);
  await expect(page.locator('.acc-row', { hasText: 'AWS root' }).locator('.shared-tag')).toHaveText('Shared · Infra');

  await page.locator('.acc-head', { hasText: 'AWS root' }).click();
  await expect(page.locator('#acc-detail .item-urls')).toHaveValue('aws.amazon.com');
  await page.fill('#acc-detail .item-field[data-id="password"]', 'rotated');
  await page.locator('#acc-detail .acc-advanced .toggle', { hasText: 'Sign in automatically' }).click();
  await expect(page.locator('#btn-save-all')).toHaveText('Save to Infra');
  await expect(page.locator('#settings-panel .add-wrap')).toBeHidden();
  await page.click('#btn-save-all');
  await expect(page.locator('#status-msg')).toContainText('Saved to Infra');
  const saved = await page.evaluate(async ({ a, edit }) => {
    const c = (await VaultCollections.list()).find(x => x.id === edit);
    const item = await VaultCrypto.decryptItem(fake.items.get(a).record, c.key);
    return [Vault.getValue(item, 'password'), item.autoLogin];
  }, ids);
  expect(saved).toEqual(['rotated', false]);

  await page.locator('.acc-head', { hasText: 'Bank PIN' }).click();
  await expect(page.locator('#acc-detail .item-title')).toHaveJSProperty('readOnly', true);
  await expect(page.locator('#btn-save-all')).toBeDisabled();
  await expect(page.locator('#btn-save-all')).toHaveText('View only');
  await expect(page.locator('#acc-detail .btn-del')).toHaveCount(0);
  await expect(page.locator('#acc-detail')).toContainText('View only');
});

test('the personal Save never writes shared items into the personal vault', async ({ context, extensionId }) => {
  const page = await teamPopup(context, extensionId, [{ name: 'Mine', email: '', secret: TEST_SECRET, urls: '' }]);
  await page.evaluate(async () => {
    const c = await VaultCollections.create('team-1', 'Infra');
    await VaultCollections.save(c, Vault.newItem('note', { title: 'Shared note' }));
    await refreshSharedItems();
  });
  await page.click('#nav-settings');
  await page.locator('.acc-head', { hasText: 'Mine' }).click();
  await page.fill('#acc-detail .acc-email', 'me@x.com');
  await page.click('#btn-save-all');
  await expect(page.locator('#status-msg')).toContainText('Saved');
  const personal = await page.evaluate(async () => (await VaultStore.readAll(await VaultKeys.getKey())).items.map(i => i.title));
  expect(personal).toEqual(['Mine']);
  expect(await page.evaluate(() => accounts.map(a => a.name))).toEqual(['Mine']);
});

test('offline, shared items still load from the local copy', async ({ context, extensionId }) => {
  const page = await teamPopup(context, extensionId);
  const n = await page.evaluate(async () => {
    const c = await VaultCollections.create('team-1', 'Infra');
    await VaultCollections.save(c, Vault.newItem('note', { title: 'Runbook' }));
    await refreshSharedItems();
    sharedItems = [];
    CloudSync.api = async () => { throw new TypeError('Failed to fetch'); };
    await refreshSharedItems();
    return sharedItems.map(s => s.item.title);
  });
  expect(n).toEqual(['Runbook']);
});

test('saving a shared item keeps unsaved edits to other rows', async ({ context, extensionId }) => {
  const page = await teamPopup(context, extensionId, [{ name: 'Mine', email: '', secret: TEST_SECRET, urls: '' }, { name: 'Other', email: '', secret: TEST_SECRET, urls: '', password: 'pw' }]);
  await page.evaluate(async () => {
    const c = await VaultCollections.create('team-1', 'Infra');
    await VaultCollections.save(c, Vault.newItem('note', { title: 'Shared note' }));
    await refreshSharedItems();
  });
  await page.click('#nav-settings');
  await page.locator('.acc-head', { hasText: 'Mine' }).click();
  await page.fill('#acc-detail .acc-email', 'kept@x.com');
  await page.locator('.acc-head', { hasText: 'Shared note' }).click();
  await page.fill('#acc-detail .item-notes', 'edited');
  await page.click('#btn-save-all');
  await expect(page.locator('#status-msg')).toContainText('Saved to Infra');
  expect(await page.evaluate(() => draft.find(e => e.name === 'Mine').email)).toBe('kept@x.com');
  await page.click('#btn-save-all');
  await expect.poll(async () => (await page.evaluate(async () => (await VaultStore.readAll(await VaultKeys.getKey())).items
    .find(i => i.title === 'Mine'))) && page.evaluate(async () => Vault.getValue((await VaultStore.readAll(await VaultKeys.getKey())).items.find(i => i.title === 'Mine'), 'username'))).toBe('kept@x.com');

});

test('a teammate cannot inject markup through an unknown type with no title', async ({ context, extensionId }) => {
  const page = await teamPopup(context, extensionId);
  await page.evaluate(async () => {
    const c = await VaultCollections.create('team-1', 'Infra');
    const item = { ...Vault.newItem('note'), type: '<img class="pwned" src="x">', title: '' };
    await VaultCollections.save(c, item);
    await refreshSharedItems();
  });
  await page.click('#nav-settings');
  await expect(page.locator('.acc-row')).toHaveCount(1);
  await page.locator('.acc-head').first().click();
  expect(await page.locator('img.pwned').count()).toBe(0);
});

test('removal advice includes secrets added since the popup opened; Create runs once; renames reach the vault', async ({ context, extensionId }) => {
  const page = await teamPopup(context, extensionId);
  await openTeam(page);
  await page.locator('.ag-tab[data-tab=collections]').click();
  await page.locator('#team-detail [data-act=new]').first().click();
  await page.fill('.team-name-input', 'Infra');
  await page.evaluate(() => { const b = document.querySelector('.ag-sheet [data-act=save]'); b.click(); b.click(); });
  await expect(page.locator('#team-detail .ag-head')).toContainText('Infra');
  expect(await page.evaluate(() => fake.collections.size)).toBe(1);

  // A teammate adds a secret the popup hasn't pulled yet; then Bob is removed.
  await page.evaluate(async () => {
    const [c] = await VaultCollections.list();
    const k = Vault.newItem('api', { title: 'Stripe' });
    Vault.getField(k, 'apiKey').value = 'sk_live';
    fake.items.set(k.id, { id: k.id, cid: c.id, record: await VaultCrypto.encryptItem(k, c.key), revision: ++fake.rev });
    fake.collections.get(c.id).members.set('user-bob', { role: 'edit', wrapped_key: 'k' });
  });
  await openTeam(page); // still on the collection's page
  await page.locator('button.coll-member', { hasText: 'bob@team.test' }).click();
  await page.locator('.ag-sheet [data-act=remove]').click();
  await expect(page.locator('.sh-confirm .rotate-advice')).toContainText('Stripe');
  await page.locator('.sh-confirm [data-act=confirm]').click();
  await expect(page.locator('.coll-member', { hasText: 'bob@team.test' })).toHaveCount(0);

  // Rename (its ⋯): the vault's shared tags follow.
  await page.locator('#team-detail [data-act=menu]').click();
  await page.locator('.ag-menu [data-act=rename]').click();
  await page.fill('.team-name-input', 'Platform');
  await page.locator('.ag-sheet [data-act=save]').click();
  await expect(page.locator('#team-detail .ag-head')).toContainText('Platform');
  await page.click('#nav-settings');
  await expect(page.locator('.acc-row', { hasText: 'Stripe' }).locator('.shared-tag')).toHaveText('Shared · Platform');
});

test('a collection\'s ⋯: leaving or deleting it asks first', async ({ context, extensionId }) => {
  const page = await teamPopup(context, extensionId);
  await page.evaluate(async () => {
    await VaultCollections.create('team-1', 'Infra');
    const b = await VaultCollections.create('team-1', 'Finance');
    fake.collections.get(b.id).members.get('user-me').role = 'view';
    fake.collections.get(b.id).members.set('user-bob', { role: 'manage', wrapped_key: 'k' });
  });
  await openCollection(page, 'Finance');
  await page.locator('#team-detail [data-act=menu]').click();
  // Not a manager: only Leave.
  await expect(page.locator('.ag-menu button')).toHaveText(['Leave collection…']);
  await page.locator('.ag-menu [data-act=leave]').click();
  await expect(page.locator('.sh-confirm')).toContainText('Its items disappear from your vault (yours are untouched)');
  await page.locator('.sh-confirm [data-act=confirm]').click();
  await expect(page.locator('.coll-row')).toHaveCount(1);
  await page.locator('.coll-row', { hasText: 'Infra' }).click();
  await page.locator('#team-detail [data-act=menu]').click();
  await page.locator('.ag-menu [data-act=delete]').click();
  await expect(page.locator('.sh-confirm')).toContainText('It goes for everyone');
  await page.locator('.sh-confirm [data-act=cancel]').click();
  expect(await page.evaluate(() => fake.collections.size)).toBe(2);
  await page.locator('#team-detail [data-act=menu]').click();
  await page.locator('.ag-menu [data-act=delete]').click();
  await page.locator('.sh-confirm [data-act=confirm]').click();
  await expect(page.locator('.coll-row')).toHaveCount(0);
  expect(await page.evaluate(() => [...fake.collections.values()].map(c => [...c.members.keys()]))).toEqual([['user-bob']]);
});

test("offline, another user never gets the previous user's shared items", async ({ context, extensionId }) => {
  const page = await teamPopup(context, extensionId);
  const titles = await page.evaluate(async () => {
    const c = await VaultCollections.create('team-1', 'Infra');
    await VaultCollections.save(c, Vault.newItem('note', { title: 'Secret runbook' }));
    await refreshSharedItems(); // caches the list for user-me
    SupabaseAuth.getSession = async () => ({ user: { id: 'user-someone-else' } });
    sharedItems = [];
    CloudSync.api = async () => { throw new TypeError('Failed to fetch'); };
    await refreshSharedItems();
    return sharedItems.map(s => s.item.title);
  });
  expect(titles).toEqual([]);
});

test('the main Save refuses to drop unsaved edits to a shared item', async ({ context, extensionId }) => {
  const page = await teamPopup(context, extensionId, [{ name: 'Mine', email: '', secret: TEST_SECRET, urls: '' }]);
  await page.evaluate(async () => {
    const c = await VaultCollections.create('team-1', 'Infra');
    await VaultCollections.save(c, Vault.newItem('note', { title: 'Shared note', notes: 'v1' }));
    await refreshSharedItems();
  });
  await page.click('#nav-settings');
  await page.locator('.acc-head', { hasText: 'Shared note' }).click();
  await page.fill('#acc-detail .item-notes', 'v2 not saved yet');
  await page.locator('.acc-head', { hasText: 'Mine' }).click();
  await expect(page.locator('#btn-save-all')).toHaveText('Save');
  await page.click('#btn-save-all');
  await expect(page.locator('#status-msg')).toContainText('is shared: open it and Save it first');
  expect(await page.evaluate(() => draft.find(e => e.name === 'Shared note').item.notes)).toBe('v2 not saved yet');
});

test('reading a shared note that starts with a newline is not an edit; viewers never block Save', async ({ context, extensionId }) => {
  const page = await teamPopup(context, extensionId, [{ name: 'Mine', email: '', secret: TEST_SECRET, urls: '' }]);
  await page.evaluate(async () => {
    const c = await VaultCollections.create('team-1', 'Infra');
    await VaultCollections.save(c, Vault.newItem('note', { title: 'Readme', notes: '\nfirst line after a blank one' }));
    fake.collections.get(c.id).members.get('user-me').role = 'view';
    await refreshSharedItems();
  });
  await page.click('#nav-settings');
  await page.locator('.acc-head', { hasText: 'Readme' }).click();
  await expect(page.locator('#acc-detail .item-notes')).toHaveValue('\nfirst line after a blank one');
  await page.locator('.acc-head', { hasText: 'Mine' }).click();
  await page.fill('#acc-detail .acc-email', 'me@x.com');
  await page.click('#btn-save-all');
  await expect(page.locator('#status-msg')).toHaveText('Saved');
});


test("a collection lists what's shared into it: mine (its sheet removes it, asking first), teammates', and its own items; + Add an item shares one of mine", async ({ context, extensionId }) => {
  const { installFakeShares } = await import('./fakeShares.js');
  const page = await teamPopup(context, extensionId, [{ name: 'Mine to share', email: 'me', secret: TEST_SECRET, urls: 'a.example', password: 'pw' }, { name: 'Also mine', email: 'me', secret: '', urls: 'b.example', password: 'pw2' }]);
  await installFakeShares(page); // on top of the collections fake
  await page.evaluate(async team => {
    Sharing.getMyTeam = async () => team; // fakeShares replaced the team lookups
    const c = await VaultCollections.create('team-1', 'Infra');
    await VaultCollections.save(c, Vault.newItem('note', { title: 'Old runbook' })); // stored in the collection
    const key = await VaultKeys.getKey();
    const mine = (await VaultStore.readAll(key)).items.find(i => i.title === 'Mine to share');
    const next = await VaultShares.share(mine, null, [{ collection: c, role: 'view' }]);
    await VaultShares.attach(mine.id, next.shares, key);
    const theirs = Vault.newItem('login', { title: "Bob's DB" });
    await fakeShares.shareFromBob(theirs, 'view', c);
    await refreshSharedItems();
  }, TEAM);
  await openCollection(page, 'Infra');
  const items = page.locator('.coll-items .coll-item');
  await expect(items).toHaveText([/Bob's DB\s*bob's · you can view/, /Mine to share\s*Yours · members can view/, /Old runbook\s*Saved in the collection · you can edit/]);
  await items.filter({ hasText: 'Mine to share' }).click();
  await page.locator('.ag-sheet [data-act=remove]').click();
  await expect(page.locator('.sh-confirm')).toContainText('It stays in your vault');
  await page.locator('.sh-confirm [data-act=confirm]').click();
  await expect(page.locator('#status-msg')).toContainText('no longer shared in "Infra"');
  await expect(items.filter({ hasText: 'Mine to share' })).toHaveCount(0);
  expect(await page.evaluate(() => [...fakeShares.shares.values()].filter(s => s.owner === 'user-me').length)).toBe(0);

  // + Add an item: one of mine, shared whole, view.
  await page.locator('[data-act=add-item]').click();
  await page.fill('.coll-item-search', 'also');
  await page.locator('.ag-sheet .ag-pick button', { hasText: 'Also mine' }).click();
  await page.locator('.ag-sheet [data-act=add]').click();
  // Then what its members get: the share sheet, on its second step.
  const sheet = page.locator('.sh-newshare');
  await expect(sheet.locator('.sh-steps b')).toHaveText('2 · What they get');
  await expect(sheet.locator('.sh-what[value=everything]')).toBeChecked();
  await expect(sheet.locator('.sh-sum')).toHaveText('Everything → Infra · can view');
  await sheet.locator('[data-act=share]').click();
  await expect(page.locator('#status-msg')).toContainText('Shared "Also mine"');
  await expect(items.filter({ hasText: 'Also mine' })).toContainText('Yours · members can view');
  const s = await page.evaluate(() => [...fakeShares.shares.values()].filter(x => x.owner === 'user-me').map(x => [x.whole, x.grants.map(g => g.role)]));
  expect(s).toEqual([[true, ['view']]]);
});

test("a collection opened while shared items still load lists them once they arrive; a failed load says so and retries", async ({ context, extensionId }) => {
  const { installFakeShares } = await import('./fakeShares.js');
  const page = await teamPopup(context, extensionId, [{ name: 'Mine to share', email: 'me', secret: TEST_SECRET, urls: 'a.example', password: 'pw' }]);
  await installFakeShares(page);
  await page.evaluate(async team => {
    Sharing.getMyTeam = async () => team;
    const c = await VaultCollections.create('team-1', 'Infra');
    await fakeShares.shareFromBob(Vault.newItem('login', { title: "Bob's DB" }), 'view', c);
    const key = await VaultKeys.getKey();
    const [mine] = (await VaultStore.readAll(key)).items;
    await VaultShares.attach(mine.id, (await VaultShares.share(mine, null, [{ collection: c, role: 'view' }])).shares, key);
    // A slow refresh in flight when the collection is opened.
    const refresh = VaultShares.refresh;
    VaultShares.refresh = async () => { await new Promise(r => setTimeout(r, 1500)); return refresh(); };
    refreshSharedItems();
  }, TEAM);
  await page.evaluate(() => { _teamSel = { tab: 'collections', coll: [...fake.collections.keys()][0] }; showView('team'); });
  const items = page.locator('.coll-items .coll-item');
  await expect(items).toHaveText([/Bob's DB/, /Mine to share/], { timeout: 8000 });

  // My items can't be loaded: it says so, and Retry works once they can.
  await page.evaluate(() => {
    window._mine = VaultShares.mine;
    VaultShares.mine = async () => { throw new Error('offline'); };
  });
  await page.evaluate(() => renderTeamPanel());
  await expect(page.locator('.coll-items-error')).toContainText('could not be loaded');
  await expect(items).toHaveText([/Bob's DB/]); // mine missing meanwhile
  await page.evaluate(() => { VaultShares.mine = window._mine; });
  await page.locator('.coll-items-retry').click();
  // The retry really loaded them: my row is back, no error.
  await expect(items).toHaveText([/Bob's DB/, /Mine to share/]);
  await expect(page.locator('.coll-items-error')).toHaveCount(0);
});

test("a manager converts the collection's older items: one atomic request each, a teammate's edit meanwhile is kept, one already converted is skipped", async ({ context, extensionId }) => {
  const { installFakeShares } = await import('./fakeShares.js');
  const page = await teamPopup(context, extensionId);
  await installFakeShares(page);
  await page.evaluate(async team => {
    Sharing.getMyTeam = async () => team;
    const c = await VaultCollections.create('team-1', 'Infra');
    window.coll = c;
    const a = Vault.newItem('note', { title: 'Old runbook', notes: 'v1' });
    const b = Vault.newItem('note', { title: 'Old wifi', notes: 'w' });
    await VaultCollections.save(c, a);
    await VaultCollections.save(c, b);
    // While converting: a teammate edits the runbook (first request → 409),
    // and another manager already converted the wifi (→ 404).
    let first = true;
    fake.beforeConvert = async id => {
      if (id === a.id && first) {
        first = false;
        const cur = fake.items.get(id);
        fake.items.set(id, { ...cur, record: await VaultCrypto.encryptItem({ ...a, notes: 'v2 (teammate)' }, c.key), revision: ++fake.rev });
      }
      if (id === b.id) fake.items.set(id, { ...fake.items.get(id), deleted: true, record: null });
    };
    await refreshSharedItems();
  }, TEAM);
  await openCollection(page, 'Infra');
  await page.locator('.coll-convert').click();
  await expect(page.locator('.sh-confirm')).toContainText('Convert 2 items stored in "Infra"?');
  await page.locator('.sh-confirm [data-act=confirm]').click();
  await expect(page.locator('#status-msg')).toContainText('Converted 1 item');
  const r = await page.evaluate(async () => {
    const key = await VaultKeys.getKey();
    const [conv] = fake.converted;
    const mine = await VaultCrypto.decryptItem(conv.item.record, key);
    const share = fakeShares.shares.get(conv.share.id);
    const sk = await VaultCrypto.decryptName(share.grants[0].wrapped_key, coll.key, share.id);
    const copy = await VaultCrypto.decryptItem(share.record, sk);
    return {
      requests: fake.converted.length, mineNotes: mine.notes, keyInItem: mine.shares[0].sk === sk,
      copyNotes: copy.notes, grant: share.grants[0].role, left: [...fake.items.values()].filter(i => !i.deleted).length,
    };
  });
  expect(r).toEqual({ requests: 1, mineNotes: 'v2 (teammate)', keyInItem: true, copyNotes: 'v2 (teammate)', grant: 'edit', left: 0 });
});

test('one older item converts from its sheet; if this device can\'t sync after converting, it says so and offers Sync now', async ({ context, extensionId }) => {
  const { installFakeShares } = await import('./fakeShares.js');
  const page = await teamPopup(context, extensionId);
  await installFakeShares(page);
  await page.evaluate(async team => {
    Sharing.getMyTeam = async () => team;
    const c = await VaultCollections.create('team-1', 'Infra');
    await VaultCollections.save(c, Vault.newItem('note', { title: 'Old runbook' }));
    await VaultCollections.save(c, Vault.newItem('note', { title: 'Old wifi' }));
    window._sync = VaultSync.sync;
    VaultSync.sync = async () => { throw new Error('offline'); };
    await refreshSharedItems();
  }, TEAM);
  await openCollection(page, 'Infra');
  await page.locator('.coll-item', { hasText: 'Old runbook' }).click();
  await expect(page.locator('.ag-sheet')).toContainText('Converting makes it an item of yours');
  await page.locator('.ag-sheet [data-act=convert]').click();
  await page.locator('.sh-confirm [data-act=confirm]').click();
  await expect(page.locator('#status-msg')).toContainText("haven't reached this device yet");
  expect(await page.evaluate(() => fake.converted.length)).toBe(1);
  await expect(page.locator('.coll-convert-sync')).toBeVisible();
  await expect(page.locator('.coll-item', { hasText: 'Old wifi' })).toContainText('Saved in the collection');
  await page.evaluate(() => { VaultSync.sync = window._sync; });
  // Not here yet…
  expect(await page.evaluate(async () => (await VaultStore.readAll(await VaultKeys.getKey())).items.length)).toBe(0);
  await page.locator('.coll-sync-now').click();
  await expect(page.locator('#status-msg')).toContainText('Synced');
  await expect(page.locator('.coll-convert-sync')).toHaveCount(0);
  // …and after Sync now the converted item is in my vault, with its share key.
  const mine = await page.evaluate(async () => (await VaultStore.readAll(await VaultKeys.getKey())).items.map(i => [i.title, (i.shares || []).length, !!i.shares?.[0]?.sk]));
  expect(mine).toEqual([['Old runbook', 1, true]]);
});

test('removing someone can\'t be confirmed before the passwords they could see are known', async ({ context, extensionId }) => {
  const page = await teamPopup(context, extensionId);
  await page.evaluate(async () => {
    const c = await VaultCollections.create('team-1', 'Infra');
    const db = Vault.newItem('server', { title: 'Prod DB' });
    Vault.getField(db, 'password').value = 'pw';
    await VaultCollections.save(c, db);
    fake.collections.get(c.id).members.set('user-bob', { role: 'edit', wrapped_key: 'k' });
  });
  await openCollection(page, 'Infra');
  // A slow check.
  await page.evaluate(() => { const pull = VaultCollections.pull; VaultCollections.pull = async c => { await new Promise(r => setTimeout(r, 1200)); return pull(c); }; });
  for (const open of [
    async () => { await page.locator('button.coll-member', { hasText: 'bob@team.test' }).click(); await page.locator('.ag-sheet [data-act=remove]').click(); },
    async () => { await page.locator('.ag-tab[data-tab=members]').click(); await page.locator('.team-member', { hasText: 'bob@team.test' }).click(); await page.locator('.ag-sheet [data-act=remove]').click(); },
  ]) {
    await open();
    const confirm = page.locator('.sh-confirm [data-act=confirm]');
    await expect(confirm).toBeDisabled();
    await expect(page.locator('.sh-confirm .rotate-advice')).toContainText('Prod DB');
    await expect(confirm).toBeEnabled();
    await page.locator('.sh-confirm [data-act=cancel]').click();
  }
});
