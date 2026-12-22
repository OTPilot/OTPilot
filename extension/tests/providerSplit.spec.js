import { test, expect, seedUnlocked, waitForVault, writeAccounts } from './fixtures.js';
import { installFakeAgents } from './fakeAgents.js';

// A login mixing a site with a sign-in provider (app.example.com and
// accounts.google.com in one login): the editor says so and offers to
// separate them. Only on confirmation: the provider's credentials go to a
// login of their own (new, or the vault's login for that provider with the
// same username), the site keeps its other websites and links to it, and AI
// agents using the site sign in with the provider. Cancel changes nothing.

const APP_SECRET = 'JBSWY3DPEHPK3PXP';
const MIXED = { name: 'Acme', email: 'me@gmail.com', password: 'google-pass', secret: APP_SECRET, urls: 'app.example.com\naccounts.google.com' };

async function setup(context, extensionId, accounts) {
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/popup.html`);
  await page.evaluate(() => Promise.all([chrome.storage.local.clear(), chrome.storage.session.clear()]));
  await seedUnlocked(page, { accounts: [], userPlan: 'personal', obfuscated: false, cloudSession: { user: { id: 'user-me' }, access_token: 't', expires_at: 4102444800000 } });
  await page.reload();
  await waitForVault(page);
  await writeAccounts(page, accounts);
  await page.evaluate(() => { SupabaseAuth.getSession = async () => ({ user: { id: 'user-me' } }); });
  await installFakeAgents(page);
  await page.evaluate(async () => reloadFromVault(await VaultKeys.getKey()));
  return page;
}

const vaultLogins = page => page.evaluate(async () => (await VaultStore.readAll(await VaultKeys.getKey())).items
  .filter(i => i.type === 'login').map(i => ({ id: i.id, title: i.title, urls: i.urls, username: Vault.getValue(i, 'username'),
    password: Vault.getValue(i, 'password'), secret: i.totp?.secret || '', links: i.links || [], history: (i.passwordHistory || []).map(h => h.value),
    hidden: (i.fields || []).filter(f => f.custom).map(f => f.value) }))
  .sort((a, b) => a.title.localeCompare(b.title)));

const openLogin = async (page, name) => {
  await page.click('#nav-settings');
  await page.locator('#accounts-list .acc-row, #accounts-list .lc-row', { hasText: name }).first().click();
};
const notice = page => page.locator('#acc-detail .ps-notice');
const sheet = page => page.getByRole('dialog', { name: 'Separate Google' });

test('a mixed login: the notice, Cancel changes nothing, Separate creates the Google login and adjusts the app and its agent', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId, [MIXED, { name: 'Bank', email: 'me@bank.io', password: 'b', urls: 'bank.example' }]);
  const agent = await page.evaluate(async () => {
    const a = await fakeAgents.addAgent({ name: 'Claude Code', status: 'active' });
    await Agents.pin(a);
    const item = (await Agents.vaultItems(await VaultKeys.getKey())).find(i => i.title === 'Acme');
    await Agents.grant(a, item, { scope: { kind: 'login' } });
    return a.id;
  });
  // Only a mixed login says so.
  await openLogin(page, 'Bank');
  await expect(notice(page)).toHaveCount(0);
  await page.locator('#accounts-list .acc-row, #accounts-list .lc-row', { hasText: 'Acme' }).first().click();
  await expect(notice(page)).toContainText('This login mixes app.example.com with Google');

  const before = await vaultLogins(page);
  const grantsBefore = await page.evaluate(() => JSON.stringify([...fakeAgents.agents.values()].map(a => [...a.grants.entries()].map(([k, g]) => [k, g.scope]))));
  await notice(page).getByRole('button', { name: 'Separate…' }).click();
  await expect(sheet(page)).toContainText('A new login "Google" for accounts.google.com');
  await expect(sheet(page)).toContainText('Claude Code: sign in with Google');
  await sheet(page).getByRole('button', { name: 'Cancel' }).click();
  await expect(sheet(page)).toHaveCount(0);
  expect(await vaultLogins(page)).toEqual(before);
  expect(await page.evaluate(() => JSON.stringify([...fakeAgents.agents.values()].map(a => [...a.grants.entries()].map(([k, g]) => [k, g.scope]))))).toBe(grantsBefore);

  await notice(page).getByRole('button', { name: 'Separate…' }).click();
  await sheet(page).getByRole('button', { name: 'Separate' }).click();
  await expect(sheet(page)).toHaveCount(0);
  const after = await vaultLogins(page);
  const app = after.find(l => l.title === 'Acme'), google = after.find(l => l.title === 'Google');
  expect(google).toMatchObject({ urls: ['accounts.google.com'], username: 'me@gmail.com', password: 'google-pass', secret: APP_SECRET });
  // The app keeps its own site and username, signs in with Google: no password or 2FA of Google's here.
  expect(app).toMatchObject({ urls: ['app.example.com'], username: 'me@gmail.com', password: '', secret: '', links: [google.id] });
  await expect(notice(page)).toHaveCount(0);
  // The new login goes at the end of the list, like one added in the popup.
  const positions = await page.evaluate(async () => Object.fromEntries((await VaultStore.readAll(await VaultKeys.getKey())).items.map(i => [i.title, i.position])));
  expect(positions.Google).toBe(Math.max(positions.Acme, positions.Bank) + 1);
  // The agent: "Sign in with Google" on the app, and the Google login.
  const grants = await page.evaluate(id => Object.fromEntries([...fakeAgents.agents.get(id).grants.entries()].map(([k, g]) => [k, g.scope])), agent);
  expect(grants).toEqual({ [app.id]: { kind: 'login', sso: ['google'] }, [google.id]: { kind: 'login' } });
  // What the agent opens: the Google copy has the credentials, the app's has neither.
  const copies = await page.evaluate(async ([id, a, g]) => [await fakeAgents.openGrant(id, a), await fakeAgents.openGrant(id, g)], [agent, app.id, google.id]);
  expect(copies[0].urls).toEqual(['app.example.com']);
  expect(copies[0].fields.find(f => f.id === 'password')?.value || '').toBe('');
  expect(copies[1].fields.find(f => f.id === 'password')?.value).toBe('google-pass');
});

test('the boxes keep the password and 2FA code in the app too', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId, [MIXED]);
  await openLogin(page, 'Acme');
  await notice(page).getByRole('button', { name: 'Separate…' }).click();
  await sheet(page).getByLabel('Also keep the password in Acme').check();
  await sheet(page).getByLabel('Also keep the 2FA code in Acme').check();
  await sheet(page).getByRole('button', { name: 'Separate' }).click();
  await expect(sheet(page)).toHaveCount(0);
  const app = (await vaultLogins(page)).find(l => l.title === 'Acme');
  expect(app).toMatchObject({ urls: ['app.example.com'], password: 'google-pass', secret: APP_SECRET });
});

test('an existing Google login with the same username is linked, not duplicated; differences are chosen, nothing lost', async ({ context, extensionId }) => {
  const OTHER = 'GEZDGNBVGY3TQOJQ';
  const page = await setup(context, extensionId, [{ ...MIXED, urls: 'app.example.com\nhttps://accounts.google.com/signin\nmail.google.com' },
    { name: 'Google (personal)', email: 'ME@gmail.com', password: 'older-pass', secret: OTHER, urls: 'accounts.google.com' }]);
  await openLogin(page, 'Acme');
  await notice(page).getByRole('button', { name: 'Separate…' }).click();
  const s = sheet(page);
  await expect(s).toContainText('Your vault already has a Google login with this username');
  await expect(s).not.toContainText('A new login');
  const go = s.getByRole('button', { name: 'Separate' });
  // Both differ: nothing until each is chosen.
  await expect(go).toBeDisabled();
  await s.getByLabel('The one from Acme').first().check(); // password
  await expect(go).toBeDisabled();
  await s.locator('input[data-k=totp][value=provider]').check(); // keeps its own 2FA
  await expect(go).toBeEnabled();
  await go.click();
  await expect(s).toHaveCount(0);
  const logins = await vaultLogins(page);
  expect(logins.map(l => l.title)).toEqual(['Acme', 'Google (personal)']);
  const google = logins[1], app = logins[0];
  // The password from Acme, the older one kept in its history; its own 2FA kept.
  expect(google).toMatchObject({ password: 'google-pass', secret: OTHER, history: ['older-pass'] });
  // Its sites gain what Acme held for Google, without repeating accounts.google.com.
  expect(google.urls).toEqual(['accounts.google.com', 'mail.google.com']);
  // Acme keeps the 2FA code Google's login didn't take (not lost), its password went to Google.
  expect(app).toMatchObject({ urls: ['app.example.com'], password: '', secret: APP_SECRET, links: [google.id] });
});

test('linking keeps the existing login\'s password when chosen, and the app keeps its own', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId, [{ ...MIXED, secret: '' }, { name: 'Google', email: 'me@gmail.com', password: 'older-pass', urls: 'accounts.google.com' }]);
  await openLogin(page, 'Acme');
  await notice(page).getByRole('button', { name: 'Separate…' }).click();
  await sheet(page).locator('input[data-k=password][value=provider]').check();
  await sheet(page).getByRole('button', { name: 'Separate' }).click();
  await expect(sheet(page)).toHaveCount(0);
  const [app, google] = await vaultLogins(page);
  expect(google).toMatchObject({ password: 'older-pass', history: [] });
  expect(app).toMatchObject({ password: 'google-pass', urls: ['app.example.com'] });
});

test("the agent's access sheet says a login mixes the site with Google", async ({ context, extensionId }) => {
  const page = await setup(context, extensionId, [MIXED]);
  const agent = await page.evaluate(async () => {
    const a = await fakeAgents.addAgent({ name: 'Claude Code', status: 'active' });
    await Agents.pin(a);
    const item = (await Agents.vaultItems(await VaultKeys.getKey())).find(i => i.title === 'Acme');
    await Agents.grant(a, item, { scope: { kind: 'login' } });
    return a.id;
  });
  await page.click('#nav-agents');
  await page.click(`#agents-detail .ag-row[data-agent="${agent}"]`);
  await page.locator('#agents-detail').getByText('Acme').first().click();
  await expect(page.locator('#agents-layer .ps-agent-notice')).toContainText('This login mixes app.example.com with Google');
});

const grantPuts = page => page.evaluate(() => fakeAgents.calls.filter(c => c.startsWith('PUT ')));

test('only agents whose sign-in grant was approved on this device with that scope are updated', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId, [MIXED]);
  await page.evaluate(async () => {
    const item = (await Agents.vaultItems(await VaultKeys.getKey())).find(i => i.title === 'Acme');
    // Listed by the server as a sign-in grant, never approved on this device.
    const a = await fakeAgents.addAgent({ name: 'Server only', status: 'active' });
    await Agents.pin(a);
    a.grants.set(item.id, { scope: { kind: 'login' }, record: null, label: null, wrapped_key: 'wk', revision: ++fakeAgents.rev });
    // Approved here for the 2FA code; the server reports a sign-in grant.
    const b = await fakeAgents.addAgent({ name: 'Widened', status: 'active' });
    await Agents.pin(b);
    await Agents.grant(b, item, { scope: { kind: '2fa' } });
    b.grants.get(item.id).scope = { kind: 'login' };
    fakeAgents.calls.length = 0;
  });
  await openLogin(page, 'Acme');
  await notice(page).getByRole('button', { name: 'Separate…' }).click();
  await expect(sheet(page).locator('.ps-elsewhere')).toContainText('Server only, Widened: approved on another device: review it in Agents.');
  await expect(sheet(page).locator('.ps-agent')).toHaveCount(0);
  await sheet(page).getByRole('button', { name: 'Separate' }).click();
  await expect(sheet(page)).toHaveCount(0);
  expect(await grantPuts(page)).toEqual([]);
  // updateAgents refuses them too, whatever the caller passes.
  const failed = await page.evaluate(async () => {
    const items = (await VaultStore.readAll(await VaultKeys.getKey())).items;
    const app = items.find(i => i.title === 'Acme'), google = items.find(i => i.title === 'Google');
    const agents = (await Agents.list()).agents;
    return ProviderSplit.updateAgents(agents, app, google, 'google');
  });
  expect(failed.sort()).toEqual(['Server only', 'Widened']);
  expect(await grantPuts(page)).toEqual([]);
});

test('Separate is off while the login has unsaved changes, and a linked login with unsaved changes can\'t be picked', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId, [MIXED, { name: 'Google', email: 'me@gmail.com', password: 'older-pass', urls: 'accounts.google.com' }]);
  // Unsaved edit to the Google login first.
  await openLogin(page, 'Google');
  await page.locator('#acc-detail .acc-notes').fill('edited, not saved');
  await page.locator('#accounts-list .acc-row, #accounts-list .lc-row', { hasText: 'Acme' }).first().click();
  const button = notice(page).getByRole('button', { name: 'Separate…' });
  await expect(button).toBeEnabled();
  await button.click();
  await expect(sheet(page).locator('input[name=ps-link]')).toBeDisabled();
  await expect(sheet(page)).toContainText('Save or discard your changes first');
  await expect(sheet(page).getByRole('button', { name: 'Separate' })).toBeDisabled();
  await sheet(page).getByRole('button', { name: 'Cancel' }).click();
  // Now an unsaved edit to Acme itself.
  await page.locator('#acc-detail .acc-notes').fill('typed here');
  await expect(button).toBeDisabled();
  await expect(notice(page).locator('.ps-dirty')).toBeVisible();
  await page.locator('#acc-detail .acc-notes').fill('');
  await expect(button).toBeEnabled();
});

test('a login changed while the sheet is open is not separated', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId, [MIXED]);
  await openLogin(page, 'Acme');
  await notice(page).getByRole('button', { name: 'Separate…' }).click();
  const before = await page.evaluate(async () => {
    const key = await VaultKeys.getKey();
    const id = (await VaultStore.readAll(key)).items.find(i => i.title === 'Acme').id;
    await VaultAccounts.changeItem(id, key, item => ({ ...item, urls: [...item.urls, 'other.example'] }));
  }).then(() => vaultLogins(page));
  await sheet(page).getByRole('button', { name: 'Separate' }).click();
  await expect(sheet(page).locator('.ag-err')).toHaveText('This login changed meanwhile. Close and try again.');
  expect(await vaultLogins(page)).toEqual(before);
});

test('the sheet says when agents can\'t be read, who loses the 2FA code, and an agent with another Google login', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId, [MIXED, { name: 'Google work', email: 'work@gmail.com', password: 'w', urls: 'accounts.google.com' }]);
  await page.evaluate(async () => {
    const items = await Agents.vaultItems(await VaultKeys.getKey());
    const acme = items.find(i => i.title === 'Acme'), work = items.find(i => i.title === 'Google work');
    const a = await fakeAgents.addAgent({ name: 'Claude Code', status: 'active' });
    await Agents.pin(a);
    await Agents.grant(a, acme, { scope: { kind: 'login' } });
    await Agents.grant(a, work, { scope: { kind: 'login' } });
    const b = await fakeAgents.addAgent({ name: 'Codex', status: 'active' });
    await Agents.pin(b);
    await Agents.grant(b, acme, { scope: { kind: '2fa' } });
  });
  await openLogin(page, 'Acme');
  await notice(page).getByRole('button', { name: 'Separate…' }).click();
  await expect(sheet(page).locator('.ps-other-provider')).toContainText('Claude Code already has Google work for Google');
  await expect(sheet(page).locator('.ps-totp-only')).toContainText('Codex uses this login\'s 2FA code');
  await sheet(page).getByRole('button', { name: 'Cancel' }).click();
  await page.evaluate(() => { Agents.list = async () => { throw new Error('offline'); }; });
  await notice(page).getByRole('button', { name: 'Separate…' }).click();
  await expect(sheet(page).locator('.ps-agents-failed')).toContainText("Couldn't read your AI agents");
});

test('with two Google logins to link, a choice made for one never counts for the other', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId, [{ ...MIXED, secret: '' },
    { name: 'Google A', email: 'me@gmail.com', password: 'pass-a', urls: 'accounts.google.com' },
    { name: 'Google B', email: 'me@gmail.com', password: 'pass-b', urls: 'accounts.google.com' }]);
  await openLogin(page, 'Acme');
  await notice(page).getByRole('button', { name: 'Separate…' }).click();
  const s = sheet(page), go = s.getByRole('button', { name: 'Separate' });
  await expect(go).toBeDisabled();
  await s.getByLabel('Link to Google A (no new login)').check();
  await s.locator('.ps-conflict:not([hidden]) input[data-k=password][value=site]').check();
  await expect(go).toBeEnabled();
  await s.getByLabel('Link to Google B (no new login)').check();
  await expect(go).toBeDisabled();
  await s.locator('.ps-conflict:not([hidden]) input[data-k=password][value=provider]').check();
  await expect(go).toBeEnabled();
  await go.click();
  await expect(s).toHaveCount(0);
  const logins = await vaultLogins(page);
  expect(logins.find(l => l.title === 'Google B')).toMatchObject({ password: 'pass-b' });
  expect(logins.find(l => l.title === 'Google A')).toMatchObject({ password: 'pass-a', urls: ['accounts.google.com'] });
  expect(logins.find(l => l.title === 'Acme')).toMatchObject({ password: 'google-pass' });
});

test('a new Google login gets Google\'s sign-in host when the login only held another Google site', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId, [{ ...MIXED, urls: 'app.example.com\nmail.google.com' }]);
  await openLogin(page, 'Acme');
  await notice(page).getByRole('button', { name: 'Separate…' }).click();
  await sheet(page).getByRole('button', { name: 'Separate' }).click();
  await expect(sheet(page)).toHaveCount(0);
  const google = (await vaultLogins(page)).find(l => l.title === 'Google');
  expect(google.urls).toEqual(['mail.google.com', 'accounts.google.com']);
});

test('the new scope is built on what this device approved, and a 2FA-only grant on the Google login is called out', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId, [MIXED, { name: 'Google', email: 'me@gmail.com', password: 'google-pass', urls: 'accounts.google.com' }]);
  const agent = await page.evaluate(async () => {
    const items = await Agents.vaultItems(await VaultKeys.getKey());
    const acme = items.find(i => i.title === 'Acme'), google = items.find(i => i.title === 'Google');
    const a = await fakeAgents.addAgent({ name: 'Claude Code', status: 'active' });
    await Agents.pin(a);
    await Agents.grant(a, acme, { scope: { kind: 'login' } });
    await Agents.grant(a, google, { scope: { kind: '2fa' } });
    // The server's copy of the scope carries something this device never approved.
    a.grants.get(acme.id).scope = { kind: 'login', wider: true };
    return a.id;
  });
  await openLogin(page, 'Acme');
  await notice(page).getByRole('button', { name: 'Separate…' }).click();
  await expect(sheet(page).locator('.ps-narrow-provider')).toContainText('Claude Code can use only part of Google (not its sign-in)');
  await sheet(page).getByRole('button', { name: 'Separate' }).click();
  await expect(sheet(page)).toHaveCount(0);
  const acmeId = (await vaultLogins(page)).find(l => l.title === 'Acme').id;
  expect(await page.evaluate(([id, item]) => fakeAgents.agents.get(id).grants.get(item).scope, [agent, acmeId])).toEqual({ kind: 'login', sso: ['google'] });
});

test('an agent whose list holds the login twice is never updated by a separation', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId, [MIXED]);
  const out = await page.evaluate(async () => {
    const key = await VaultKeys.getKey();
    const item = (await Agents.vaultItems(key)).find(i => i.title === 'Acme');
    const a = await fakeAgents.addAgent({ name: 'Twice', status: 'active' });
    await Agents.pin(a);
    const g = await Agents.grant(a, item, { scope: { kind: 'login' } });
    fakeAgents.extraGrants.set(a.id, [{ item_id: item.id, scope: { kind: '2fa' }, expires_at: null, ask_every_time: false, commands: [], revision: g.revision }]);
    fakeAgents.calls.length = 0;
    const using = await ProviderSplit.agentsUsing(item.id, 'google', await Agents.vaultItems(key));
    const failed = await ProviderSplit.updateAgents((await Agents.list()).agents, item, item, 'google');
    return { agents: using.agents.map(x => x.name), elsewhere: using.elsewhere.map(x => x.name), failed };
  });
  expect(out).toEqual({ agents: [], elsewhere: ['Twice'], failed: ['Twice'] });
  expect(await grantPuts(page)).toEqual([]);
});
