import { test, expect, seedUnlocked, waitForVault, writeAccounts, TEST_SECRET } from './fixtures.js';
import { installFakeShares } from './fakeShares.js';
import { installFakeCollections } from './fakeCollections.js';

// Sharing (docs/sharing.md, vaultShares.js): copies of my items under their
// own share keys, granted to teammates; copies shared with me.

async function setup(context, extensionId, accounts = []) {
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/popup.html`);
  await page.evaluate(() => Promise.all([chrome.storage.local.clear(), chrome.storage.session.clear()]));
  // Signed in as user-me: what's shared belongs to an account.
  await seedUnlocked(page, { accounts: [], userPlan: 'team_lite', cloudSession: { user: { id: 'user-me' }, access_token: 't', expires_at: 4102444800000 } });
  await page.reload();
  await waitForVault(page);
  if (accounts.length) await writeAccounts(page, accounts);
  // The fake token can't be refreshed, so the session would be dropped:
  // the worker (autofill) and the popup see user-me directly.
  const [worker] = context.serviceWorkers();
  await worker.evaluate(() => { SupabaseAuth.getSession = async () => ({ user: { id: 'user-me' } }); });
  await page.evaluate(() => { SupabaseAuth.getSession = async () => ({ user: { id: 'user-me' } }); });
  await installFakeShares(page);
  // The popup's lists follow what was just written (a reload would drop the fake).
  await page.evaluate(async () => reloadFromVault(await VaultKeys.getKey()));
  return page;
}

const site = { name: 'DigitalOcean', email: 'me@example.com', secret: TEST_SECRET, urls: 'localhost', password: 'hunter2', notes: 'billing: ops' };

test('sharing the whole item: Bob opens a copy with everything but my tags and history; the share key stays in my item', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId, [{ ...site, category: 'Infra' }]);
  const r = await page.evaluate(async () => {
    const key = await VaultKeys.getKey();
    const [item] = (await VaultStore.readAll(key)).items;
    const next = await VaultShares.share(item, null, [{ user: fakeShares.bob, role: 'edit' }]);
    await VaultShares.attach(item.id, next.shares, key);
    const stored = (await VaultStore.readAll(key)).items[0];
    const [s] = [...fakeShares.shares.values()];
    const bob = await fakeShares.openAsBob(s.id);
    return {
      stored: stored.shares.map(x => ({ whole: x.whole, hasKey: !!x.sk })),
      server: { whole: s.whole, role: s.grants[0].role, plaintext: JSON.stringify(s).includes('hunter2') },
      copy: { title: bob.item.title, user: Vault.getValue(bob.item, 'username'), pw: Vault.getValue(bob.item, 'password'), totp: !!bob.item.totp, notes: bob.item.notes, tags: bob.item.tags, shares: bob.item.shares },
    };
  });
  expect(r.stored).toEqual([{ whole: true, hasKey: true }]);
  expect(r.server).toEqual({ whole: true, role: 'edit', plaintext: false });
  expect(r.copy).toEqual({ title: 'DigitalOcean', user: 'me@example.com', pw: 'hunter2', totp: true, notes: 'billing: ops', tags: [], shares: undefined });
});

test('sharing chosen parts: the copy carries only those (and the name)', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId, [site]);
  const copy = await page.evaluate(async () => {
    const key = await VaultKeys.getKey();
    const [item] = (await VaultStore.readAll(key)).items;
    await VaultShares.share(item, ['f:username', 'totp'], [{ user: fakeShares.bob, role: 'view' }]);
    const [s] = [...fakeShares.shares.values()];
    const { item: c } = await fakeShares.openAsBob(s.id);
    return { whole: s.whole, title: c.title, user: Vault.getValue(c, 'username'), pw: Vault.getValue(c, 'password'), totp: !!c.totp, notes: c.notes, urls: c.urls };
  });
  expect(copy).toEqual({ whole: false, title: 'DigitalOcean', user: 'me@example.com', pw: '', totp: true, notes: '', urls: [] });
});

test('an edit grant is refused for a partial copy', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId, [site]);
  const r = await page.evaluate(async () => {
    const key = await VaultKeys.getKey();
    const [item] = (await VaultStore.readAll(key)).items;
    try { await VaultShares.share(item, ['f:username'], [{ user: fakeShares.bob, role: 'edit' }]); return 'accepted'; }
    catch (e) { return [e.status, fakeShares.shares.size]; }
  });
  expect(r).toEqual([400, 0]);
});

test('editing my item republishes its copies; an editor\'s newer copy comes back into my item', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId, [site]);
  const r = await page.evaluate(async () => {
    const key = await VaultKeys.getKey();
    let [item] = (await VaultStore.readAll(key)).items;
    const next = await VaultShares.share(item, null, [{ user: fakeShares.bob, role: 'edit' }]);
    item = await VaultShares.attach(item.id, next.shares, key);
    const [s] = [...fakeShares.shares.values()];
    // I change the password: the copy follows.
    Vault.getField(item, 'password').value = 'changed-by-me';
    item.updatedAt = new Date(Date.now() + 1000).toISOString();
    await VaultStore.save(item, key);
    await VaultShares.syncOwner(key);
    const afterMine = Vault.getValue((await fakeShares.openAsBob(s.id)).item, 'password');
    // Bob edits the copy (a newer version).
    const { sk, item: copy } = await fakeShares.openAsBob(s.id);
    Vault.getField(copy, 'password').value = 'changed-by-bob';
    copy.updatedAt = new Date(Date.now() + 5000).toISOString();
    s.record = await VaultCrypto.encryptItem(copy, sk);
    s.revision = ++fakeShares.rev;
    const changed = await VaultShares.syncOwner(key);
    const mine = (await VaultStore.readAll(key)).items[0];
    return { afterMine, changed, pw: Vault.getValue(mine, 'password'), stillShared: mine.shares.length, tags: mine.tags };
  });
  expect(r).toMatchObject({ afterMine: 'changed-by-me', changed: 1, pw: 'changed-by-bob', stillShared: 1 });
});

test('removing the last grant forgets the share in my item', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId, [site]);
  const left = await page.evaluate(async () => {
    const key = await VaultKeys.getKey();
    let [item] = (await VaultStore.readAll(key)).items;
    item = await VaultShares.attach(item.id, (await VaultShares.share(item, null, [{ user: fakeShares.bob, role: 'view' }])).shares, key);
    const [s] = [...fakeShares.shares.values()];
    const next = await VaultShares.unshare(item, s.id, { user_id: fakeShares.bob.user_id });
    await VaultShares.attach(item.id, next.shares, key);
    return { item: (await VaultStore.readAll(key)).items[0].shares, server: fakeShares.shares.size };
  });
  expect(left).toEqual({ item: undefined, server: 0 });
});

test('an item Bob shared with me shows in my vault; with edit I can save it, and it fills on its site', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  await page.evaluate(async () => {
    const item = Vault.newItem('login', { title: 'Team AWS', urls: ['localhost'] });
    Vault.getField(item, 'username').value = 'ops@team.test';
    Vault.getField(item, 'password').value = 'team-pass';
    window.bobShare = await fakeShares.shareFromBob(item, 'edit');
    await refreshSharedItems();
  });
  await page.click('#nav-settings');
  const row = page.locator('.acc-head', { hasText: 'Team AWS' });
  await expect(row).toContainText('Shared · bob@team.test');
  await row.click();
  await page.fill('#acc-detail .item-title', 'Team AWS (prod)');
  await page.click('#btn-save-all');
  await expect(page.locator('#status-msg')).toContainText('Saved');
  const saved = await page.evaluate(async () => {
    const s = fakeShares.shares.get(bobShare.id);
    return (await VaultCrypto.decryptItem(s.record, bobShare.sk)).title;
  });
  expect(saved).toBe('Team AWS (prod)');

  // The background fills it on its site.
  const tab = await context.newPage();
  await tab.goto('http://localhost:8765/test/login.html');
  await expect(tab.locator('#otpilot-login-fill .otpilot-login-choice')).toContainText('Team AWS (prod)');
  await tab.locator('#otpilot-login-fill .otpilot-login-choice').click();
  await expect(tab.locator('input[name="password"]')).toHaveValue('team-pass');
});

// The editor's Sharing section, then the share page (docs/sharing/share-ux-options.html, option A).
async function openEditor(page, name = 'DigitalOcean') {
  await page.click('#nav-settings');
  await page.locator('.acc-head', { hasText: name }).click();
}

test('Sharing in the editor: who, then what they get; Can edit only with everything; a recipient\'s sheet changes access, and Stop sharing asks first', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId, [site]);
  await page.evaluate(async () => {
    await refreshSharedItems();
    // An invitation still waiting: listed, can't be picked yet, says why.
    fakeShares.invites = [{ id: 'inv-1', email: 'lucia@acme.io', created_at: new Date().toISOString(), expires_at: new Date(Date.now() + 864e5).toISOString() }];
  });
  await openEditor(page);
  const section = page.locator('#acc-detail .sh-editor');
  await expect(section).toContainText('Not shared with anyone.');
  // One way to share now: no "Share 2FA code only" button.
  await expect(page.locator('#acc-detail .btn-share-team')).toHaveCount(0);
  await section.locator('.sh-ed-add').click();
  // Its own page: the vault's Save is out of the way while sharing.
  await expect(page.locator('#btn-save-all')).toBeHidden();
  const sheet = page.locator('.sh-newshare');
  await expect(sheet.locator('.sh-steps b')).toHaveText('1 · Who');
  await expect(sheet.locator('.sh-pick-user')).toHaveCount(2); // Bob, and someone not set up (disabled, says why)
  await expect(sheet.locator('.sh-pick-user[value="user-new"]')).toBeDisabled();
  await expect(sheet.locator('.sh-pi', { hasText: 'new@team.test' })).toContainText('Can\'t add yet: hasn\'t signed in to OTPilot 2.0');
  await expect(sheet.locator('.sh-invited')).toContainText('lucia@acme.io');
  await expect(sheet.locator('.sh-invited')).toContainText('Invited · can\'t add until they accept');
  await expect(sheet.locator('.sh-invited input')).toBeDisabled();
  await expect(sheet.locator('.sh-waiting-note')).toContainText('Once they do, add them here');
  await expect(sheet.locator('[data-act=next]')).toBeDisabled();
  await sheet.locator('.sh-pick-user[value="user-bob"]').check();
  await expect(sheet.locator('.sh-sum')).toHaveText('1 selected · bob');
  await sheet.locator('[data-act=next]').click();

  await expect(sheet.locator('.sh-steps b')).toHaveText('2 · What they get');
  await expect(sheet.locator('.sh-what[value=everything]')).toBeChecked();
  await expect(sheet.locator('.ag-opt', { hasText: 'Everything' })).toContainText('Default');
  // Everything includes the 2FA secret: said, with live codes as the way out.
  await expect(sheet.locator('.sh-warnbox')).toBeVisible();
  await expect(sheet.locator('.sh-warnbox')).toContainText('For codes only, pick Live 2FA codes');
  await sheet.locator('.ag-opt', { hasText: 'Choose fields' }).click();
  await expect(sheet.locator('input[name=sh-role][value=edit]')).toBeDisabled();
  await expect(sheet.locator('.sh-o', { hasText: 'Can edit' })).toContainText('Only when you share everything');
  await sheet.locator('.ag-opt', { hasText: 'Everything' }).click();
  await sheet.locator('.sh-o', { hasText: 'Can edit' }).click();
  await expect(sheet.locator('.sh-sum')).toHaveText('Everything → bob · can edit');
  await sheet.locator('[data-act=share]').click();
  await expect(page.locator('#status-msg')).toContainText('Shared');
  const row = page.locator('#share-sheet .share-grant', { hasText: 'bob@team.test' });
  await expect(row).toContainText('Everything · can edit');

  // Bob has it: not offered again (sharing again used to rewrite his grant).
  await page.locator('#share-sheet .sh-add-link').click();
  await expect(sheet.locator('.sh-pick-user[value="user-bob"]')).toHaveCount(0);
  await expect(sheet.locator('.sh-already')).toHaveText('Already have it: bob@team.test');
  await page.keyboard.press('Escape');

  // His access changes in his sheet (the grant's role only).
  await row.click();
  const rs = page.locator('.sh-recipient');
  await expect(rs.locator('input[name=sh-role][value=edit]')).toBeChecked();
  await rs.locator('.sh-o', { hasText: 'Can view' }).click();
  await rs.locator('[data-act=save]').click();
  await expect(page.locator('#status-msg')).toContainText('bob@team.test can view it now');
  expect(await page.evaluate(() => [...fakeShares.shares.values()][0].grants.map(g => g.role))).toEqual(['view']);
  await expect(row).toContainText('Everything · can view');

  // Stop sharing asks first: what he may keep, and to change the password.
  await row.click();
  await rs.locator('[data-act=stop]').click();
  const modal = page.locator('.sh-confirm');
  await expect(modal).toContainText('Stop sharing DigitalOcean with bob@team.test?');
  await expect(modal).toContainText('may still have');
  await expect(modal).toContainText('change the password');
  await modal.locator('[data-act=cancel]').click();
  expect(await page.evaluate(() => fakeShares.shares.size)).toBe(1);
  await row.click();
  await rs.locator('[data-act=stop]').click();
  await modal.locator('[data-act=confirm]').click();
  await expect(page.locator('#share-sheet .share-grant')).toHaveCount(0);
  await expect(page.locator('#share-sheet')).toContainText('Share DigitalOcean with your team');
  expect(await page.evaluate(() => fakeShares.shares.size)).toBe(0);
  // ‹ goes back to the item, with Save again.
  await page.click('#share-sheet .ss-back');
  await expect(page.locator('#share-sheet')).toHaveCount(0);
  await expect(page.locator('#btn-save-all')).toBeVisible();
});

test('the editor\'s Sharing rows: Edit opens that recipient\'s sheet, ✕ asks before stopping', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId, [site]);
  await page.evaluate(async () => {
    const key = await VaultKeys.getKey();
    const id = accounts.find(a => a.name === 'DigitalOcean')._id;
    const next = await VaultShares.share(await VaultStore.get(id, key), null, [{ user: fakeShares.bob, role: 'edit' }]);
    await VaultShares.attach(id, next.shares, key);
    await refreshSharedItems();
  });
  await openEditor(page);
  const r = page.locator('#acc-detail .sh-editor .sh-ed-row', { hasText: 'bob@team.test' });
  await expect(r).toContainText('Everything · can edit');
  await r.locator('[data-act=edit]').click();
  await expect(page.locator('.sh-recipient')).toContainText('bob@team.test');
  await expect(page.locator('#share-sheet')).toBeVisible();
  await page.keyboard.press('Escape');
  await page.click('#share-sheet .ss-back');
  await r.locator('.ag-x').click();
  await expect(page.locator('.sh-confirm')).toContainText('Stop sharing DigitalOcean');
  await page.locator('.sh-confirm [data-act=cancel]').click();
  expect(await page.evaluate(() => fakeShares.shares.size)).toBe(1);
  await r.locator('.ag-x').click();
  await page.locator('.sh-confirm [data-act=confirm]').click();
  await expect(page.locator('#acc-detail .sh-editor')).toContainText('Not shared with anyone.');
  expect(await page.evaluate(() => fakeShares.shares.size)).toBe(0);
});

test('the share sheet says what will be shared, Sign-in picks the sign-in parts and Choose fields the chips (the name always goes)', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId, [site]);
  await openEditor(page);
  await page.locator('#acc-detail .sh-ed-add').click();
  const sheet = page.locator('.sh-newshare');
  await sheet.locator('.sh-pick-user[value="user-bob"]').check();
  await sheet.locator('[data-act=next]').click();
  await expect(sheet.locator('.sh-sum')).toHaveText('Everything → bob · can view');
  await sheet.locator('.ag-opt', { hasText: 'Sign-in' }).click();
  await expect(sheet.locator('.sh-sum')).toHaveText('Sign-in → bob · can view');
  await sheet.locator('.ag-opt', { hasText: 'Choose fields' }).click();
  await expect(sheet.locator('.sh-chip.lock')).toHaveText('Name');
  for (const c of await sheet.locator('.sh-part').all()) await c.uncheck();
  await expect(sheet.locator('.sh-sum')).toHaveText('The name → bob · can view');
  await expect(sheet.locator('.sh-warnbox')).toBeHidden(); // no 2FA secret in it
  await sheet.locator('.sh-part[value="urls"]').check();
  await expect(sheet.locator('.sh-sum')).toHaveText('1 field → bob · can view');
  await sheet.locator('[data-act=share]').click();
  await expect(page.locator('#share-sheet .share-grant', { hasText: 'bob@team.test' })).toContainText('Websites · can view');
  const s = await page.evaluate(() => [...fakeShares.shares.values()][0]);
  expect([s.whole, s.grants[0].role]).toEqual([false, 'view']);
});

test('the share page opens in view from a scrolled editor, which stays still under it; closing a sheet keeps it there, and ‹ goes back to where it was', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId, [site]);
  await page.setViewportSize({ width: 600, height: 580 }); // the popup's size: the editor scrolls
  await openEditor(page);
  const detail = page.locator('#acc-detail');
  const scrollTop = () => detail.evaluate(el => el.scrollTop);
  await page.locator('#acc-detail .sh-ed-add').scrollIntoViewIfNeeded();
  const before = await scrollTop();
  expect(before).toBeGreaterThan(0);
  await page.click('#acc-detail .sh-ed-add');
  await expect(page.locator('.sh-newshare')).toBeVisible();
  expect(await scrollTop()).toBe(0);
  // Closing the sheet leaves the page in view (focus never goes back under it).
  await page.keyboard.press('Escape');
  await expect(page.locator('.sh-newshare')).toHaveCount(0);
  await expect(page.locator('#share-sheet .ss-back')).toBeInViewport();
  await expect(page.locator('#share-sheet .sh-add')).toBeInViewport();
  expect(await scrollTop()).toBe(0);
  // The wheel never scrolls the editor under the page.
  await page.locator('#share-sheet .ss-back').hover();
  await page.mouse.wheel(0, 400);
  await page.waitForTimeout(100);
  expect(await scrollTop()).toBe(0);
  await page.click('#share-sheet .ss-back');
  await expect(page.locator('#share-sheet')).toHaveCount(0);
  expect(await scrollTop()).toBe(before);
});

test('the share page: a collection that has it is listed (not offered), a partial copy can\'t be made editable, a share whose key is elsewhere still changes role, and changing a role never restores a removed grant or share', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId, [site]);
  // Collections first: the shares fake passes everything else on to it.
  await installFakeCollections(page);
  await installFakeShares(page);
  const ids = await page.evaluate(async () => {
    const c = await VaultCollections.create('team-1', 'Infra');
    const key = await VaultKeys.getKey();
    const id = accounts.find(a => a.name === 'DigitalOcean')._id;
    const bob = (await Sharing.getMembers('team-1')).find(m => m.user_id === 'user-bob');
    let stored = await VaultStore.get(id, key);
    stored = await VaultShares.share(stored, null, [{ collection: c, role: 'edit' }]);
    stored = await VaultShares.share(stored, ['urls'], [{ user: bob, role: 'view' }]);
    await VaultShares.attach(id, stored.shares, key);
    // Made on another device: on the server, its key not in the item here.
    await VaultShares.share(stored, ['notes'], [{ user: { ...bob, user_id: 'user-new', public_key: bob.public_key }, role: 'view' }]);
    await refreshSharedItems();
    return { item: id, whole: stored.shares.find(s => s.whole).id, shares: stored.shares.map(s => s.id) };
  });
  await page.evaluate(id => showView('accounts', { openItemId: id, openShare: true }), ids.item);
  const list = page.locator('#share-sheet .share-grant');
  await expect(list).toHaveCount(3);
  // The collection: a square folder avatar, "Collection · N people".
  const infra = list.filter({ hasText: 'Infra' });
  await expect(infra.locator('.sh-cav')).toHaveCount(1);
  await expect(infra).toContainText('Collection · 1 person · Everything · can edit');
  await page.locator('#share-sheet .sh-add-link').click();
  await expect(page.locator('.sh-pick-coll')).toHaveCount(0);
  await expect(page.locator('.sh-already')).toContainText('Infra');
  await page.keyboard.press('Escape');
  // The partial copy: view only, and says why.
  await list.filter({ hasText: 'Websites' }).click();
  await expect(page.locator('.sh-recipient input[name=sh-role][value=edit]')).toBeDisabled();
  await expect(page.locator('.sh-recipient')).toContainText('To give them less, stop sharing and share again with less.');
  await page.keyboard.press('Escape');

  // What the page said (a sync's own status can replace it on screen).
  await page.evaluate(() => { window.__said = []; const show = setStatus; window.setStatus = (...a) => { window.__said.push(a[0]); return show(...a); }; });
  const said = () => page.evaluate(() => window.__said.join(' | '));
  const setRole = async (rowText, role) => {
    await list.filter({ hasText: rowText }).first().click();
    await page.locator(`.sh-recipient .sh-o:has(input[value=${role}])`).click();
    await page.locator('.sh-recipient [data-act=save]').click();
  };
  // The one whose key isn't here: still listed (its parts unknown here), and
  // its role still changes — that needs no key.
  await expect(list.filter({ hasText: 'Some fields' })).toHaveCount(1);
  // A role change touches only that grant: the item's share keys stay.
  await setRole('Infra', 'view');
  await expect.poll(said).toContain('"Infra" can view it now');
  const after = await page.evaluate(async ({ item, whole }) => ({
    keys: ((await VaultStore.get(item, await VaultKeys.getKey())).shares || []).map(s => s.id),
    role: fakeShares.shares.get(whole).grants.find(g => g.collection_id).role,
  }), ids);
  expect(after).toEqual({ keys: ids.shares, role: 'view' });

  // Removed on another device meanwhile — one of two grantees of a share
  // that goes on: changing their role says so and doesn't bring them back.
  await page.evaluate(async ({ whole }) => {
    const bob = (await Sharing.getMembers('team-1')).find(m => m.user_id === 'user-bob');
    const stored = await VaultStore.get(accounts.find(a => a.name === 'DigitalOcean')._id, await VaultKeys.getKey());
    await VaultShares.share(stored, null, [{ user: bob, role: 'view' }]); // Bob joins the whole share
    fakeShares.shares.get(whole).grants = fakeShares.shares.get(whole).grants.filter(g => !g.collection_id); // the collection's grant goes elsewhere
  }, ids);
  await setRole('Infra', 'edit');
  await expect(page.locator('.sh-recipient .ag-err')).toContainText('They were removed from it meanwhile');
  expect(await page.evaluate(id => fakeShares.shares.get(id).grants.map(g => g.user_id || g.collection_id), ids.whole)).toEqual(['user-bob']);
});

test('Live 2FA codes from the same flow: listed per person, shared again with everyone when someone is added, and stopped one person at a time', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId, [site]);
  await installFakeCollections(page);
  await installFakeShares(page);
  await page.evaluate(async () => {
    await VaultCollections.create('team-1', 'Infra');
    // A second teammate who can receive.
    const members = await Sharing.getMembers('team-1');
    const carol = { ...members.find(m => m.user_id === 'user-bob'), user_id: 'user-carol', email: 'carol@team.test' };
    const getMembers = Sharing.getMembers;
    Sharing.getMembers = async id => [...await getMembers(id), carol];
    await refreshSharedItems();
  });
  await openEditor(page);
  await page.locator('#acc-detail .sh-ed-add').click();
  const sheet = page.locator('.sh-newshare');
  await sheet.locator('.sh-pick-user[value="user-bob"]').check();
  await sheet.locator('[data-act=next]').click();
  await sheet.locator('.ag-opt', { hasText: 'Live 2FA codes' }).click();
  await expect(sheet.locator('.sh-can')).toBeHidden();
  await expect(sheet.locator('.sh-warnbox')).toBeHidden();
  await expect(sheet.locator('.sh-sum')).toHaveText('Live 2FA codes → bob');
  await sheet.locator('[data-act=share]').click();
  await expect(page.locator('#share-sheet .share-grant', { hasText: 'bob@team.test' })).toContainText('Live 2FA codes only');
  let codes = await page.evaluate(() => fakeShares.codes);
  expect(codes.map(c => [c.account_name, c.account_email, c.recipient_ids])).toEqual([['DigitalOcean', 'me@example.com', ['user-bob']]]);
  const first = codes[0].id;
  expect(await page.evaluate(() => fakeShares.shares.size)).toBe(0); // the secret itself isn't shared

  // Carol too: the code is shared again with both, the old one revoked.
  await page.locator('#share-sheet .sh-add-link').click();
  await expect(sheet.locator('.sh-pi', { hasText: 'bob@team.test' })).toContainText('has live 2FA codes now');
  await sheet.locator('.sh-pick-user[value="user-carol"]').check();
  await sheet.locator('[data-act=next]').click();
  await sheet.locator('.ag-opt', { hasText: 'Live 2FA codes' }).click();
  await sheet.locator('[data-act=share]').click();
  await expect(page.locator('#share-sheet .share-grant')).toHaveCount(2);
  codes = await page.evaluate(() => fakeShares.codes);
  expect(codes.map(c => c.recipient_ids)).toEqual([['user-bob', 'user-carol']]);
  expect(codes[0].id).not.toBe(first);

  // Stopping one: only their access; the last one: the code.
  await page.locator('#share-sheet .share-grant', { hasText: 'bob@team.test' }).click();
  await expect(page.locator('.sh-recipient')).toContainText('never the secret');
  await page.locator('.sh-recipient [data-act=stop]').click();
  await expect(page.locator('.sh-confirm')).toContainText('won\'t get its 2FA codes anymore');
  await page.locator('.sh-confirm [data-act=confirm]').click();
  await expect(page.locator('#share-sheet .share-grant')).toHaveCount(1);
  expect(await page.evaluate(() => fakeShares.codes.map(c => c.recipient_ids))).toEqual([['user-carol']]);
  await page.locator('#share-sheet .share-grant', { hasText: 'carol@team.test' }).click();
  await page.locator('.sh-recipient [data-act=stop]').click();
  await page.locator('.sh-confirm [data-act=confirm]').click();
  await expect(page.locator('#share-sheet .share-grant')).toHaveCount(0);
  expect(await page.evaluate(() => [fakeShares.codes.length, fakeShares.calls.filter(c => c.includes('code'))])).toEqual([0, ['POST codes', 'POST codes', 'DELETE code', 'DELETE code access', 'DELETE code']]);
});

test('a login\'s Advanced settings sit right after its sign-in fields, and Sharing closes the editor', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId, [site]);
  await page.evaluate(() => refreshSharedItems());
  await openEditor(page);
  const order = () => page.locator('#acc-detail .acc-body > *').evaluateAll(els => els.map(el => {
    const c = el.classList;
    if (c.contains('acc-advanced')) return 'advanced';
    if (c.contains('sh-editor')) return 'sharing';
    if (c.contains('ag-editor')) return 'agents';
    if (el.querySelector('.acc-urls')) return 'urls';
    if (el.querySelector('.acc-secret')) return '2fa';
    if (el.querySelector('.acc-notes')) return 'notes';
    return null;
  }).filter(Boolean));
  await expect.poll(order).toEqual(['2fa', 'urls', 'advanced', 'notes', 'agents', 'sharing']);
});

test('an item shared with one of my collections opens with the collection key; my member role caps the grant', async ({ context, extensionId }) => {
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/popup.html`);
  await page.evaluate(() => Promise.all([chrome.storage.local.clear(), chrome.storage.session.clear()]));
  await seedUnlocked(page, { accounts: [], userPlan: 'team_lite' });
  await page.reload();
  await waitForVault(page);
  await installFakeCollections(page);
  await installFakeShares(page);
  const r = await page.evaluate(async () => {
    const c = await VaultCollections.create('team-1', 'Infra');
    const item = Vault.newItem('login', { title: 'Infra DB', urls: ['db.example'] });
    Vault.getField(item, 'password').value = 'pg';
    await fakeShares.shareFromBob(item, 'edit', c);
    fake.collections.get(c.id).members.get('user-me').role = 'view';
    const asViewer = (await VaultShares.refresh()).map(x => [x.item?.title, x.role]);
    fake.collections.get(c.id).members.get('user-me').role = 'edit';
    const asEditor = (await VaultShares.refresh()).map(x => [x.item?.title, Vault.getValue(x.item, 'password'), x.role]);
    return { asViewer, asEditor };
  });
  expect(r).toEqual({ asViewer: [['Infra DB', 'view']], asEditor: [['Infra DB', 'pg', 'edit']] });
});

test('signing out or locking takes away what was shared with the account', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  const r = await page.evaluate(async () => {
    const item = Vault.newItem('login', { title: 'Team AWS', urls: ['localhost'] });
    await fakeShares.shareFromBob(item, 'view');
    await VaultShares.refresh();
    const before = Object.keys(await chrome.storage.local.get(null)).filter(k => k.startsWith('sr:')).length;
    await VaultLock.lock();
    const keysAfterLock = !!(await chrome.storage.session.get('shareKeys')).shareKeys;
    await SupabaseAuth.signOut();
    const after = Object.keys(await chrome.storage.local.get(null)).filter(k => k.startsWith('sr:') || k === 'sharesWithMe').length;
    return { before, keysAfterLock, after };
  });
  expect(r).toEqual({ before: 1, keysAfterLock: false, after: 0 });
});

test('a direct share can be left from its editor', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  await page.evaluate(async () => {
    await fakeShares.shareFromBob(Vault.newItem('note', { title: 'Runbook', notes: 'x' }), 'view');
    await refreshSharedItems();
  });
  await page.click('#nav-settings');
  await page.locator('.acc-head', { hasText: 'Runbook' }).click();
  await page.click('#acc-detail .btn-leave-share');
  await page.locator('.ag-confirm [data-act=confirm]').click();
  await expect(page.locator('.acc-head', { hasText: 'Runbook' })).toHaveCount(0);
  expect(await page.evaluate(() => [...fakeShares.shares.values()].length)).toBe(0);
});

test('a shared login\'s 2FA code fills on its site', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  await page.evaluate(async secret => {
    const item = Vault.newItem('login', { title: 'Team 2FA', urls: ['localhost'], totp: { secret, digits: 6, period: 30, algorithm: 'SHA1' } });
    await fakeShares.shareFromBob(item, 'view');
    await VaultShares.refresh();
    await chrome.storage.local.set({ cloudSession: { user: { id: 'user-me' }, access_token: 't', expires_at: 4102444800000 } });
  }, TEST_SECRET);
  const tab = await context.newPage();
  await tab.goto('http://localhost:8765/test/autofill.html');
  await expect(tab.locator('input[name="otp_token"]')).toHaveValue(/^\d{6}$/);
});

test('the owner\'s sync never overwrites a save made while it fetched the shares', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId, [site]);
  const r = await page.evaluate(async () => {
    const key = await VaultKeys.getKey();
    let [item] = (await VaultStore.readAll(key)).items;
    item = await VaultShares.attach(item.id, (await VaultShares.share(item, null, [{ user: fakeShares.bob, role: 'edit' }])).shares, key);
    const [s] = [...fakeShares.shares.values()];
    // Bob's newer copy waits on the server…
    const { sk, item: copy } = await fakeShares.openAsBob(s.id);
    Vault.getField(copy, 'password').value = 'by-bob';
    copy.updatedAt = new Date(Date.now() + 5000).toISOString();
    s.record = await VaultCrypto.encryptItem(copy, sk);
    s.revision = ++fakeShares.rev;
    // …and while my sync fetches it, I save the item here.
    const api = CloudSync.api;
    CloudSync.api = async (path, opts) => {
      if (path === '/shares/mine') {
        const mineNow = (await VaultStore.readAll(key)).items[0];
        Vault.getField(mineNow, 'password').value = 'saved-meanwhile';
        mineNow.updatedAt = new Date(Date.now() + 1000).toISOString();
        await VaultStore.save(mineNow, key);
      }
      return api(path, opts);
    };
    await VaultShares.syncOwner(key);
    CloudSync.api = api;
    const first = Vault.getValue((await VaultStore.readAll(key)).items[0], 'password');
    // The next pass applies Bob's (still newer) edit over what's stored now.
    await VaultShares.syncOwner(key);
    return { first, second: Vault.getValue((await VaultStore.readAll(key)).items[0], 'password') };
  });
  expect(r).toEqual({ first: 'saved-meanwhile', second: 'by-bob' });
});

test('leaving a direct share keeps the item when a collection still gives access', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  await installFakeCollections(page);
  await installFakeShares(page); // on top of the collections fake
  await page.evaluate(async () => {
    const c = await VaultCollections.create('team-1', 'Infra');
    const item = Vault.newItem('note', { title: 'Runbook', notes: 'x' });
    const { id, sk } = await fakeShares.shareFromBob(item, 'view');
    // The same share also granted to my collection.
    fakeShares.shares.get(id).grants.push({ collection_id: c.id, role: 'view', wrapped_key: await VaultCrypto.encryptName(sk, c.key, id) });
    await refreshSharedItems();
  });
  await page.click('#nav-settings');
  await page.locator('.acc-head', { hasText: 'Runbook' }).click();
  await page.click('#acc-detail .btn-leave-share');
  await page.locator('.ag-confirm [data-act=confirm]').click();
  await expect(page.locator('#status-msg')).toContainText('still see it through a collection');
  await expect(page.locator('.acc-head', { hasText: 'Runbook' })).toHaveCount(1);
});

// ── Live 2FA codes: replacing a code safely (review) ──
async function liveCodesSetup(context, extensionId) {
  const page = await setup(context, extensionId, [site]);
  await page.evaluate(async () => {
    const members = await Sharing.getMembers('team-1');
    const carol = { ...members.find(m => m.user_id === 'user-bob'), user_id: 'user-carol', email: 'carol@team.test' };
    const getMembers = Sharing.getMembers;
    Sharing.getMembers = async id => [...await getMembers(id), carol];
    await Sharing.shareCode('team-1', 'DigitalOcean', 'me@example.com', 'S', [members.find(m => m.user_id === 'user-bob')]);
    fakeShares.calls.length = 0;
    await refreshSharedItems();
  });
  await openEditor(page);
  await expect(page.locator('#acc-detail .sh-editor .sh-ed-row')).toHaveCount(1);
  return page;
}
async function addCarolCodes(page) {
  await page.locator('#acc-detail .sh-ed-add').click();
  const sheet = page.locator('.sh-newshare');
  await sheet.locator('.sh-pick-user[value="user-carol"]').check();
  await sheet.locator('[data-act=next]').click();
  await sheet.locator('.ag-opt', { hasText: 'Live 2FA codes' }).click();
  await sheet.locator('[data-act=share]').click();
  return sheet;
}

test('adding someone to live codes never gives them back to a person removed meanwhile on another device', async ({ context, extensionId }) => {
  const page = await liveCodesSetup(context, extensionId);
  await page.locator('#acc-detail .sh-ed-add').click();
  const sheet = page.locator('.sh-newshare');
  // Open (loaded) first: a change made before it loads is simply what it reads.
  await expect(sheet.locator('.sh-pick-user[value="user-carol"]')).toBeVisible();
  // Bob is removed elsewhere while this sheet is open.
  await page.evaluate(() => { fakeShares.codes[0].recipient_ids = []; });
  await sheet.locator('.sh-pick-user[value="user-carol"]').check();
  await sheet.locator('[data-act=next]').click();
  await sheet.locator('.ag-opt', { hasText: 'Live 2FA codes' }).click();
  await sheet.locator('[data-act=share]').click();
  await expect(sheet.locator('.ag-err')).toContainText('changed meanwhile');
  expect(await page.evaluate(() => [fakeShares.codes.map(c => c.recipient_ids), fakeShares.calls.filter(c => c.includes('code'))])).toEqual([[[]], []]);
});

test('live codes whose people the server doesn\'t list (an older API) or who can\'t be found are never replaced', async ({ context, extensionId }) => {
  const page = await liveCodesSetup(context, extensionId);
  // Bob's member record can't be loaded now.
  await page.evaluate(() => {
    const getMembers = Sharing.getMembers;
    Sharing.getMembers = async id => (await getMembers(id)).filter(m => m.user_id !== 'user-bob');
  });
  const sheet = await addCarolCodes(page);
  await expect(sheet.locator('.ag-err')).toContainText('couldn\'t be found');
  expect(await page.evaluate(() => [fakeShares.codes.map(c => c.recipient_ids), fakeShares.calls.filter(c => c.includes('code'))])).toEqual([[['user-bob']], []]);
  await page.keyboard.press('Escape');
  await page.click('#share-sheet .ss-back');

  // An older API: who has the code is unknown, so Live 2FA codes isn't offered.
  await page.evaluate(() => {
    const get = Sharing.getMyCodes;
    Sharing.getMyCodes = async () => (await get()).map(({ recipient_ids, ...c }) => c);
  });
  await page.locator('#acc-detail .sh-ed-add').click();
  await sheet.locator('.sh-pick-user[value="user-carol"]').check();
  await sheet.locator('[data-act=next]').click();
  await expect(sheet.locator('.sh-what[value=codes]')).toBeDisabled();
  await expect(sheet.locator('.ag-opt', { hasText: 'Live 2FA codes' })).toContainText('Couldn\'t check who gets its codes now');
});

test('a replaced live code that couldn\'t be removed is said, listed once per person, and Finish removes it', async ({ context, extensionId }) => {
  const page = await liveCodesSetup(context, extensionId);
  await page.evaluate(() => { window._revoke = Sharing.revokeCode; Sharing.revokeCode = async () => false; });
  const sheet = await addCarolCodes(page);
  await expect(sheet.locator('.ag-err')).toContainText('previous code couldn\'t be removed');
  await page.keyboard.press('Escape');
  // Bob once (he's in both codes), and a way to finish.
  await expect(page.locator('#share-sheet .share-grant')).toHaveCount(2);
  await expect(page.locator('#share-sheet .sh-stale-codes')).toBeVisible();
  await page.evaluate(() => { Sharing.revokeCode = window._revoke; });
  await page.locator('#share-sheet .sh-stale-codes [data-act=finish]').click();
  await expect(page.locator('#share-sheet .sh-stale-codes')).toHaveCount(0);
  expect(await page.evaluate(() => fakeShares.codes.map(c => c.recipient_ids))).toEqual([['user-bob', 'user-carol']]);
  // Stopping Bob reaches every code he's in.
  await page.evaluate(() => Sharing.shareCode('team-1', 'DigitalOcean', 'me@example.com', 'S', [{ user_id: 'user-bob', public_key: 'k' }]));
  await page.click('#share-sheet .ss-back');
  await page.locator('#acc-detail .sh-ed-row', { hasText: 'bob@team.test' }).locator('.ag-x').click();
  await page.locator('.sh-confirm [data-act=confirm]').click();
  await expect(page.locator('#acc-detail .sh-ed-row')).toHaveCount(1);
  expect(await page.evaluate(() => fakeShares.codes.map(c => c.recipient_ids))).toEqual([['user-carol']]);
});

test('back from the share page, the editor\'s Sharing card shows what changed there', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId, [site]);
  await openEditor(page);
  await page.locator('#acc-detail .sh-ed-add').click();
  const sheet = page.locator('.sh-newshare');
  await sheet.locator('.sh-pick-user[value="user-bob"]').check();
  await sheet.locator('[data-act=next]').click();
  await sheet.locator('[data-act=share]').click();
  await expect(page.locator('#share-sheet .share-grant')).toHaveCount(1);
  await page.click('#share-sheet .ss-back');
  await expect(page.locator('#acc-detail .sh-editor .sh-ed-row', { hasText: 'bob@team.test' })).toContainText('Everything · can view');
});

test('the encryption note never promises end-to-end encryption for live 2FA codes', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId, [site, { name: 'NoCode', email: 'x', secret: '', urls: 'n.example', password: 'p' }]);
  await openEditor(page);
  const live = /server makes each code/;
  await expect(page.locator('#acc-detail .sh-editor')).toContainText(live);
  await page.locator('#acc-detail .sh-ed-add').click();
  // The add sheet opens once the team is loaded: an Escape before it shows
  // closes nothing, and the sheet then stays over the page (slow CI runners).
  await expect(page.locator('.sh-newshare')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('.sh-newshare')).toHaveCount(0);
  await expect(page.locator('#share-sheet')).toContainText(live);
  await page.click('#share-sheet .ss-back');
  await page.locator('.acc-head', { hasText: 'NoCode' }).click();
  await expect(page.locator('#acc-detail .sh-editor')).toContainText('End-to-end encrypted');
  await expect(page.locator('#acc-detail .sh-editor')).not.toContainText(live);
});

test('Finish never removes the old live code once its replacement is gone', async ({ context, extensionId }) => {
  const page = await liveCodesSetup(context, extensionId);
  await page.evaluate(() => { window._revoke = Sharing.revokeCode; Sharing.revokeCode = async () => false; });
  await addCarolCodes(page);
  await page.keyboard.press('Escape');
  await expect(page.locator('#share-sheet .sh-stale-codes')).toBeVisible();
  // The newer code is revoked elsewhere (the web dashboard) meanwhile.
  await page.evaluate(() => { Sharing.revokeCode = window._revoke; fakeShares.codes.pop(); });
  await page.locator('#share-sheet .sh-stale-codes [data-act=finish]').click();
  await expect(page.locator('#share-sheet .sh-stale-codes .ag-err')).toContainText('changed meanwhile');
  expect(await page.evaluate(() => fakeShares.codes.map(c => c.recipient_ids))).toEqual([['user-bob']]);
});

test('Live 2FA codes for a collection: its members get them (now and later), each K1 under the collection key; it\'s kept when someone is added and stopped on its own', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId, [site]);
  await installFakeCollections(page);
  await installFakeShares(page);
  const cid = await page.evaluate(async () => {
    const c = await VaultCollections.create('team-1', 'Infra');
    await refreshSharedItems();
    return c.id;
  });
  await openEditor(page);
  await page.locator('#acc-detail .sh-ed-add').click();
  const sheet = page.locator('.sh-newshare');
  await sheet.locator('.sh-pick-coll').check();
  await sheet.locator('[data-act=next]').click();
  await expect(sheet.locator('.sh-what[value=codes]')).toBeEnabled();
  await sheet.locator('.ag-opt', { hasText: 'Live 2FA codes' }).click();
  await expect(sheet.locator('.sh-codes-note')).toContainText('whoever joins it later too');
  await expect(sheet.locator('.sh-sum')).toHaveText('Live 2FA codes → Infra');
  await sheet.locator('[data-act=share]').click();
  const infra = page.locator('#share-sheet .share-grant', { hasText: 'Infra' });
  await expect(infra).toContainText('Collection · 1 person · Live 2FA codes only');
  await expect(infra.locator('.sh-cav')).toHaveCount(1);
  // The vault row's badge counts the collection.
  await expect(page.locator('.acc-row', { hasText: 'DigitalOcean' }).locator('.shared-badge')).toHaveText('1');
  await expect(page.locator('.acc-row', { hasText: 'DigitalOcean' }).locator('.shared-badge')).toHaveAttribute('title', 'Shared with 1 collection');
  // K1 is under the collection's key (the fake stored what sharing.js sent it).
  expect(await page.evaluate(async cid => {
    const c = collections.find(x => x.id === cid);
    return VaultCrypto.decryptName(fakeShares.codes[0].collShares[cid], c.key, `code-share:${cid}`);
  }, cid)).toBe('k1');

  // Bob too: the code is shared again with him and the collection.
  await page.locator('#share-sheet .sh-add-link').click();
  await expect(sheet.locator('.sh-pi', { hasText: 'Infra' })).toContainText('has live 2FA codes now');
  await sheet.locator('.sh-pick-user[value="user-bob"]').check();
  await sheet.locator('[data-act=next]').click();
  await sheet.locator('.ag-opt', { hasText: 'Live 2FA codes' }).click();
  await sheet.locator('[data-act=share]').click();
  await expect(page.locator('#share-sheet .share-grant')).toHaveCount(2);
  expect(await page.evaluate(() => fakeShares.codes.map(c => [c.recipient_ids, c.collection_ids]))).toEqual([[['user-bob'], [cid]]]);

  // Stopping the collection: only its grant goes.
  await infra.click();
  await expect(page.locator('.sh-recipient')).toContainText('whoever joins it later gets them too');
  await page.locator('.sh-recipient [data-act=stop]').click();
  await expect(page.locator('.sh-confirm')).toContainText('Its members won\'t get its 2FA codes anymore');
  await page.locator('.sh-confirm [data-act=confirm]').click();
  await expect(page.locator('#share-sheet .share-grant')).toHaveCount(1);
  expect(await page.evaluate(() => fakeShares.codes.map(c => [c.recipient_ids, c.collection_ids]))).toEqual([[['user-bob'], []]]);
});

test('sharing.js: a code shared with a collection opens with its key (K1 xor K2 decrypts the secret), and its codes are asked through that collection', async ({ context, extensionId }) => {
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/popup.html`);
  const r = await page.evaluate(async () => {
    const key = VaultCrypto.generateKey();
    const sent = [];
    SupabaseAuth.getAccessToken = async () => 't';
    let reply = { id: 'code-1' };
    window.fetch = async (url, opts = {}) => {
      sent.push({ url: String(url), method: opts.method || 'GET', body: opts.body ? JSON.parse(opts.body) : null });
      return { ok: true, status: 200, json: async () => reply };
    };
    await Sharing.shareCode('team-1', 'GitHub', 'me@x.io', 'JBSWY3DPEHPK3PXP', [], [{ id: 'coll-1', key }]);
    const post = sent[0].body;
    const [g] = post.collections;
    reply = [
      { id: 'code-1', account_name: 'GitHub', owner_email: 'o@x.io', encrypted_user_share: null, collection_id: 'coll-1', encrypted_collection_share: g.encrypted_collection_share },
      { id: 'code-2', account_name: 'Other', owner_email: 'o@x.io', encrypted_user_share: null, collection_id: 'coll-elsewhere', encrypted_collection_share: 'x' },
    ];
    const codes = await Sharing.getSharedCodes('team-1', id => (id === 'coll-1' ? key : null));
    // K = K1 xor K2 decrypts the secret.
    const k1 = codes[0].k1, k2 = VaultCrypto.b64d(g.server_share);
    const k = k1.map((b, i) => b ^ k2[i]);
    const aes = await crypto.subtle.importKey('raw', k, 'AES-GCM', false, ['decrypt']);
    const secret = new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: VaultCrypto.b64d(post.iv) }, aes, VaultCrypto.b64d(post.encrypted_secret)));
    reply = { code: '123456' };
    await Sharing.requestTotp('team-1', 'code-1', k1, 'copy', 'coll-1');
    return {
      recipients: post.recipients, collection: g.collection_id, k2Len: k2.length,
      listed: codes.map(c => [c.id, c.collection_id]), secret, totp: sent[sent.length - 1].body.collection_id,
    };
  });
  expect(r).toEqual({ recipients: [], collection: 'coll-1', k2Len: 32, listed: [['code-1', 'coll-1']], secret: 'JBSWY3DPEHPK3PXP', totp: 'coll-1' });
});

test('a collection\'s page lists my live 2FA codes shared with it, and removes them from it', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId, [site]);
  await installFakeCollections(page);
  await installFakeShares(page);
  await page.evaluate(async () => {
    const c = await VaultCollections.create('team-1', 'Infra');
    await refreshSharedItems();
    await Sharing.shareCode('team-1', 'DigitalOcean', 'me@example.com', 'S', [fakeShares.bob], [c]);
  });
  await page.evaluate(() => showView('team'));
  await page.locator('.ag-tab[data-tab=collections]').click();
  await page.locator('.coll-row', { hasText: 'Infra' }).click();
  const row = page.locator('.coll-item', { hasText: 'DigitalOcean' });
  await expect(row).toContainText('Yours · live 2FA codes');
  await row.click();
  await expect(page.locator('.ag-sheet')).toContainText('whoever joins Infra later gets them too');
  await page.locator('.ag-sheet [data-act=remove]').click();
  await page.locator('.sh-confirm [data-act=confirm]').click();
  await expect(page.locator('.coll-item', { hasText: 'DigitalOcean' })).toHaveCount(0);
  // Bob still has them: only the collection's grant went.
  expect(await page.evaluate(() => fakeShares.codes.map(c => [c.recipient_ids, c.collection_ids]))).toEqual([[['user-bob'], []]]);
});
