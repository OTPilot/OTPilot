import { test, expect, seedUnlocked, seedLocked, waitForVault, writeAccounts, TEST_SECRET, TEST_PASSWORD } from './fixtures.js';
import { installFakeAgents } from './fakeAgents.js';

// 2.1 AI agents (docs/agents/plan.md): approving an agent after checking its
// code, letting it use accounts (copies encrypted for its key, holding only
// the allowed scope), answering its requests, copies following the vault,
// the editor's section and the notices.

const ACCOUNTS = [
  { name: 'GitHub', email: 'me@gh.io', password: 'gh-pass', secret: TEST_SECRET, urls: 'github.com' },
  { name: 'Bank', email: 'me@bank.io', password: 'bank-pass', urls: 'bank.example' },
];

async function setup(context, extensionId, { free = false } = {}) {
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/popup.html`);
  await page.evaluate(() => Promise.all([chrome.storage.local.clear(), chrome.storage.session.clear()]));
  await seedUnlocked(page, { accounts: [], userPlan: free ? 'free' : 'personal', obfuscated: false, cloudSession: { user: { id: 'user-me' }, access_token: 't', expires_at: 4102444800000 } });
  await page.reload();
  await waitForVault(page);
  await writeAccounts(page, ACCOUNTS);
  await page.evaluate(() => { SupabaseAuth.getSession = async () => ({ user: { id: 'user-me' } }); });
  await installFakeAgents(page, { free });
  await page.evaluate(async () => reloadFromVault(await VaultKeys.getKey()));
  return page;
}

const itemId = (page, title) => page.evaluate(async t => (await Agents.vaultItems(await VaultKeys.getKey())).find(i => i.title === t).id, title);

// The view: tabs (Agents / Requests / Activity), an agent's page, sheets.
const openAgent = async (page, id) => {
  await page.click('#nav-agents');
  await page.click(`#agents-detail .ag-row[data-agent="${id}"]`);
};
const sheetOf = page => page.locator('#agents-layer .ag-sheet');
const waitingCount = page => page.locator('.ag-tab[data-tab=requests] .ag-count');
const openMenuItem = async (page, name) => {
  await page.locator('#agents-detail [data-act=menu]').click();
  await page.getByRole('menuitem', { name }).click();
};

test('the verification code matches the shared test vector', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  const key = 'BAcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc=';
  expect(await page.evaluate(k => Agents.code(k), key)).toBe('5ZOI-GAGN');
});

test('approve a pending agent after its code, then let it use a 2FA code only', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  const agent = await page.evaluate(async () => {
    const a = await fakeAgents.addAgent({ name: 'Codex' });
    return { id: a.id, code: await Agents.code(a.public_key) };
  });
  // Nothing connected yet: the view opens on the agent waiting.
  await page.click('#nav-agents');
  const detail = page.locator('#agents-detail');
  await expect(detail).toContainText('Codex wants to connect');
  await expect(detail.locator('.code')).toHaveText(agent.code);
  await detail.getByRole('button', { name: 'Codes match · Connect' }).click();

  // Connected: its page, with the add-account sheet open. A login defaults
  // to everything it needs to sign in; here, its 2FA code only.
  await expect(detail).toContainText('What it can use');
  const sheet = sheetOf(page);
  await sheet.locator('.ag-pick button', { hasText: 'GitHub' }).click();
  await expect(sheet.locator('input.ag-scope[value=login]')).toBeChecked();
  await expect(sheet.locator('.ag-opt', { hasText: 'Everything to sign in' })).toContainText('Username, password & 2FA');
  await sheet.locator('input.ag-scope[value="2fa"]').check();
  await sheet.getByRole('button', { name: 'Allow GitHub' }).click();
  await expect(sheetOf(page)).toHaveCount(0);
  await expect(detail.locator('.ag-row[data-item]', { hasText: 'GitHub' })).toContainText('2FA code only');

  const copy = await page.evaluate(async ({ id, item }) => fakeAgents.openGrant(id, item), { id: agent.id, item: await itemId(page, 'GitHub') });
  expect(copy.title).toBe('GitHub');
  expect(copy.totp.secret).toBe(TEST_SECRET);
  expect(copy.fields).toEqual([]); // no username, no password
  const label = await page.evaluate(async ({ id, item }) => fakeAgents.openLabel(id, item), { id: agent.id, item: await itemId(page, 'GitHub') });
  expect([label.title, label.urls, label.totp]).toEqual(['GitHub', ['github.com'], null]);
  expect((await page.evaluate(() => chrome.storage.local.get('agentPins'))).agentPins[agent.id].code).toBe(agent.code);
});

test('add site shows the actual domain warning and adds only the approved host to the vault and grant', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  const ids = await page.evaluate(async () => {
    const agent = await fakeAgents.addAgent({ status: 'active' });
    await Agents.pin(agent);
    const item = (await Agents.vaultItems(await VaultKeys.getKey())).find(i => i.title === 'Bank');
    const g = await Agents.grant(agent, item, { scope: { kind: 'login' } });
    const req = fakeAgents.addRequest(agent.id, { item_id: item.id, tool: 'add_site', query: 'workspace.example', reason: 'Read my account statement' });
    Object.assign(req, { site_from: 'bank.example', site_same: true, site_base_revision: g.revision });
    return { agent: agent.id, item: item.id, request: req.id };
  });
  await page.click('#nav-agents'); await page.click('.ag-tab[data-tab=requests]');
  await page.click('#agents-detail .ag-row[data-kind=request]');
  const detail = page.locator('#agents-detail');
  await expect(detail.locator('.ag-site-warn')).toContainText('another service');
  // A registrable domain covers every subdomain: said, as a warning.
  await expect(detail.locator('.ag-warn.ag-site-wide')).toContainText('workspace.example and all of its subdomains');
  await expect(detail).toContainText('Read my account statement');
  await detail.getByRole('button', { name: 'Add site', exact: true }).click();
  await expect.poll(() => page.evaluate(ids => fakeAgents.requests.get(ids.request).status, ids)).toBe('allowed');
  const sites = await page.evaluate(async ids => {
    const item = (await Agents.vaultItems(await VaultKeys.getKey())).find(i => i.id === ids.item);
    return [item.urls, (await fakeAgents.openGrant(ids.agent, ids.item)).urls];
  }, ids);
  expect(sites).toEqual(Array(2).fill(['bank.example', 'workspace.example']));
});

test('add site: only a whole domain gets the subdomains warning; a failure after writing says the site was added', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  const out = await page.evaluate(async () => {
    const key = await VaultKeys.getKey();
    const agent = await fakeAgents.addAgent({ status: 'active' });
    await Agents.pin(agent);
    const item = (await Agents.vaultItems(key)).find(i => i.title === 'Bank');
    const g = await Agents.grant(agent, item, { scope: { kind: 'login' } });
    const ask = query => Object.assign(fakeAgents.addRequest(agent.id, { item_id: item.id, tool: 'add_site', query, reason: 'Statements' }),
      { site_from: 'bank.example', site_base_revision: g.revision });
    const wide = await Promise.all(['www.bank-online.example', 'app.bankmail.example'].map(async q => (await Agents.siteCheck(ask(q), key)).wholeSite));
    const checks = await Promise.all(['mail.google.com', 'www.gmail.com', 'www.google.de', 'app.bankmail.example'].map(async q => Agents.siteCheck(ask(q), key)));
    const mixed = checks.map(c => c.ok);
    const mixedWhy = checks[0].why;
    // The request ends between writing the login and answering it.
    const req = ask('app.bankmail.example');
    const api = CloudSync.api;
    CloudSync.api = async (path, opts) => path === `/agents/requests/${req.id}` ? { status: 400, ok: false, json: async () => ({ error: 'this request has expired' }) } : api(path, opts);
    const err = await Agents.addSite(agent, req).then(() => null, e => e.message);
    const urls = (await Agents.vaultItems(key)).find(i => i.id === item.id).urls;
    return { wide, err, urls, mixed, mixedWhy };
  });
  expect(out.wide).toEqual([true, false]);
  // A host that would make the login a mixed one (its site beside a sign-in provider) is refused.
  expect(out.mixed).toEqual([false, false, false, true]);
  expect(out.mixedWhy).toMatch(/would mix Bank with Google/);
  expect(out.err).toMatch(/^app\.bankmail\.example was added to Bank, but the agent's request ended/);
  expect(out.urls).toEqual(['bank.example', 'app.bankmail.example']);
});

test('add site: a second provider or an already mixed login is refused, each with its own reason', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  const out = await page.evaluate(async () => {
    const key = await VaultKeys.getKey();
    const agent = await fakeAgents.addAgent({ status: 'active' });
    await Agents.pin(agent);
    const items = await Agents.vaultItems(key);
    const ask = (item, from, query) => Object.assign(fakeAgents.addRequest(agent.id, { item_id: item.id, tool: 'add_site', query, reason: 'r' }), { site_from: from, site_base_revision: 1 });
    const github = items.find(i => i.title === 'GitHub'), bank = items.find(i => i.title === 'Bank');
    // GitHub (a provider) plus Google: two providers, no other site.
    const second = await Agents.siteCheck(ask(github, 'github.com', 'accounts.google.com'), key);
    // Bank already lists Google's sign-in beside its site.
    await VaultAccounts.changeItem(bank.id, key, it => ({ ...it, urls: [...it.urls, 'accounts.google.com'] }));
    const already = await Agents.siteCheck(ask(bank, 'bank.example', 'app.bankmail.example'), key);
    return { second: [second.ok, second.why], already: [already.ok, already.why] };
  });
  expect(out.second).toEqual([false, expect.stringMatching(/^Adding accounts\.google\.com would mix GitHub with GitHub and Google/)]);
  expect(out.already).toEqual([false, expect.stringMatching(/^Bank already mixes its sites with Google\. Separate it/)]);
});

test('add site: when answering the agent fails after the login was written, the popup shows and syncs it', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  await page.evaluate(async () => {
    const agent = await fakeAgents.addAgent({ status: 'active' });
    await Agents.pin(agent);
    const item = (await Agents.vaultItems(await VaultKeys.getKey())).find(i => i.title === 'Bank');
    const g = await Agents.grant(agent, item, { scope: { kind: 'login' } });
    const req = Object.assign(fakeAgents.addRequest(agent.id, { item_id: item.id, tool: 'add_site', query: 'app.bankmail.example', reason: 'Statements' }),
      { site_from: 'bank.example', site_base_revision: g.revision });
    const api = CloudSync.api;
    CloudSync.api = async (path, opts) => path === `/agents/requests/${req.id}` && opts?.method === 'POST'
      ? { status: 400, ok: false, json: async () => ({ error: 'this request has expired' }) } : api(path, opts);
    window.__calls = [];
    const stamp = stampLocalChange, sync = silentPullSync;
    window.stampLocalChange = async () => { __calls.push('stamp'); return stamp(); };
    window.silentPullSync = async () => { __calls.push('sync'); return sync(); };
  });
  await page.click('#nav-agents'); await page.click('.ag-tab[data-tab=requests]');
  await page.click('#agents-detail .ag-row[data-kind=request]');
  const detail = page.locator('#agents-detail');
  await detail.getByRole('button', { name: 'Add site', exact: true }).click();
  await expect(detail.locator('.ag-err')).toContainText('app.bankmail.example was added to Bank');
  expect(await page.evaluate(() => __calls)).toEqual(['stamp', 'sync']);
  // The popup's own list was reloaded from the vault: it has the site.
  expect(await page.evaluate(() => accounts.find(a => a.name === 'Bank').urls)).toContain('app.bankmail.example');
});

test('add site writes nothing for a sign-in that already ended', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  const out = await page.evaluate(async () => {
    const agent = await fakeAgents.addAgent({ status: 'active' });
    await Agents.pin(agent);
    const item = (await Agents.vaultItems(await VaultKeys.getKey())).find(i => i.title === 'Bank');
    const g = await Agents.grant(agent, item, { scope: { kind: 'login' } });
    const req = fakeAgents.addRequest(agent.id, { item_id: item.id, tool: 'add_site', query: 'app.bank.example', reason: 'Statements' });
    Object.assign(req, { site_from: 'bank.example', site_base_revision: g.revision, site_expires_at: new Date(Date.now() + 5_000).toISOString() });
    const err = await Agents.addSite(agent, req).then(() => null, e => e.message);
    const now = (await Agents.vaultItems(await VaultKeys.getKey())).find(i => i.id === item.id);
    return { err, urls: now.urls, revision: agent.grants.get(item.id).revision, before: g.revision };
  });
  expect(out.err).toMatch(/has ended/);
  expect(out.urls).toEqual(['bank.example']);
  expect(out.revision).toBe(out.before);
});

test('add site to an editable shared login checks the original grant and shared revision', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  const s = await seedShared(page);
  const out = await page.evaluate(async ({ share }) => {
    const key = await VaultKeys.getKey();
    const item = (await Agents.vaultItems(key)).find(i => i.id === share);
    const a = await fakeAgents.addAgent({ status: 'active' }); await Agents.pin(a);
    const g = await Agents.grant(a, item, { scope: { kind: 'login' } });
    const req = fakeAgents.addRequest(a.id, { item_id: share, tool: 'add_site', query: 'portal.example', reason: 'Review my workspace' });
    Object.assign(req, { site_from: 'acme.io', site_base_revision: g.revision });
    if ((await Agents.siteCheck(req, key)).ok) throw Error('view-only allowed');
    const { sharesWithMe } = await chrome.storage.local.get('sharesWithMe');
    sharesWithMe.shares[0].role = 'edit'; await chrome.storage.local.set({ sharesWithMe });
    const api = CloudSync.api;
    CloudSync.api = async (path, opts) => {
      if (path === `/shares/${share}` && opts?.method === 'PUT' && JSON.parse(opts.body).base_revision === 1)
        return { status: 200, ok: true, json: async () => ({ revision: 2 }) };
      return api(path, opts);
    };
    await Agents.addSite(a, req);
    return [(await Agents.vaultItems(key)).find(i => i.id === share).urls, (await fakeAgents.openGrant(a.id, share)).urls, req.status];
  }, s);
  expect(out).toEqual([['acme.io', 'portal.example'], ['acme.io', 'portal.example'], 'allowed']);
});

test('denying a pending agent removes it', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  await page.evaluate(() => fakeAgents.addAgent({ name: 'Stranger' }));
  await page.click('#nav-agents');
  await page.locator('#agents-detail').getByRole('button', { name: "Codes don't match" }).click();
  await expect(page.locator('#agents-detail')).toContainText('Let your AI agents sign in, safely');
  expect(await page.evaluate(() => fakeAgents.agents.size)).toBe(0);
});

test('an agent asking for an account: the match is offered and allowed with its sign-in', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  const agentId = await page.evaluate(async () => {
    const a = await fakeAgents.addAgent({ name: 'Claude Code', status: 'active' });
    await Agents.pin({ id: a.id, public_key: a.public_key });
    fakeAgents.addRequest(a.id, { query: 'bank', reason: 'check the transfer', tool: 'browser_login' });
    return a.id;
  });
  // An agent connected: the Agents tab says something waits.
  await page.click('#nav-agents');
  const detail = page.locator('#agents-detail');
  await expect(detail.locator('.ag-banner')).toContainText('Something is waiting for you');
  await expect(waitingCount(page)).toHaveText('1');
  await detail.getByRole('button', { name: 'Review' }).click();
  await expect(detail).toContainText('Claude Code asks to use bank');
  await expect(detail).toContainText('Claude Code');
  await expect(detail).toContainText('check the transfer');
  await detail.locator('.ag-pick button', { hasText: 'Bank' }).click();
  await expect(detail.locator('input.ag-scope[value=login]')).toBeChecked();
  await expect(detail.locator('input.ag-scope[value="2fa"]')).toBeDisabled(); // no 2FA on this one
  await expect(detail.locator('.ag-opt', { hasText: 'Everything to sign in' })).toContainText('Username & password');
  await detail.getByRole('button', { name: /Allow Bank for Claude Code/ }).click();
  // Answered: back on the agent's page, with Bank.
  await expect(waitingCount(page)).toHaveCount(0);
  await expect(detail.locator('.ag-row[data-item]', { hasText: 'Bank' })).toBeVisible();

  const bank = await itemId(page, 'Bank');
  const copy = await page.evaluate(({ a, i }) => fakeAgents.openGrant(a, i), { a: agentId, i: bank });
  expect(copy.fields.map(f => [f.id, f.value])).toEqual([['username', 'me@bank.io'], ['password', 'bank-pass']]);
  expect(await page.evaluate(() => [...fakeAgents.requests.values()][0].status)).toBe('allowed');
});

test("an account added from the agent's page answers its open request", async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  const agentId = await page.evaluate(async () => {
    const a = await fakeAgents.addAgent({ name: 'Claude Code', status: 'active' });
    await Agents.pin({ id: a.id, public_key: a.public_key });
    fakeAgents.addRequest(a.id, { query: 'an account to test with' });
    return a.id;
  });
  await openAgent(page, agentId);
  const detail = page.locator('#agents-detail');
  await expect(detail.locator('.ag-banner[data-req]')).toContainText('Asks for an account to test with');
  await detail.getByRole('button', { name: 'Add account' }).click();
  const sheet = sheetOf(page);
  await sheet.locator('.ag-pick button', { hasText: 'Bank' }).click();
  await expect(sheet.locator('.ag-answers')).toBeChecked();
  await sheet.locator('[data-act=allow]').click();
  await expect(waitingCount(page)).toHaveCount(0);
  const req = await page.evaluate(() => [...fakeAgents.requests.values()][0]);
  expect([req.status, req.item_id]).toEqual(['allowed', await itemId(page, 'Bank')]);
});

test('unticking "Answers its request" adds the account and leaves the request waiting', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  const agentId = await page.evaluate(async () => {
    const a = await fakeAgents.addAgent({ name: 'Claude Code', status: 'active' });
    await Agents.pin({ id: a.id, public_key: a.public_key });
    fakeAgents.addRequest(a.id, { query: 'github' });
    return a.id;
  });
  await openAgent(page, agentId);
  const detail = page.locator('#agents-detail');
  await detail.getByRole('button', { name: 'Add account' }).click();
  const sheet = sheetOf(page);
  await sheet.locator('.ag-pick button', { hasText: 'Bank' }).click();
  await sheet.locator('.ag-answers').uncheck();
  await sheet.locator('[data-act=allow]').click();
  await expect(detail.locator('.ag-row[data-item]')).toContainText('Bank');
  expect(await page.evaluate(() => [...fakeAgents.requests.values()][0].status)).toBe('pending');
  await expect(waitingCount(page)).toHaveText('1');
  await expect(detail.locator('.ag-banner[data-req]')).toContainText('Asks for github');
});

test('a request answered elsewhere meanwhile still leaves the account added', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  const agentId = await page.evaluate(async () => {
    const a = await fakeAgents.addAgent({ name: 'Claude Code', status: 'active' });
    await Agents.pin({ id: a.id, public_key: a.public_key });
    fakeAgents.addRequest(a.id, { query: 'bank' });
    return a.id;
  });
  await openAgent(page, agentId);
  const detail = page.locator('#agents-detail');
  await detail.getByRole('button', { name: 'Add account' }).click();
  const sheet = sheetOf(page);
  await sheet.locator('.ag-pick button', { hasText: 'Bank' }).click();
  await page.evaluate(() => { [...fakeAgents.requests.values()][0].status = 'denied'; }); // answered on another device
  await sheet.locator('[data-act=allow]').click();
  await expect(detail.locator('.ag-row[data-item]')).toContainText('Bank');
  await expect(detail.locator('.ag-err')).toHaveCount(0);
});

test('a request that fails to be answered stays pending and the page says so', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  const agentId = await page.evaluate(async () => {
    const a = await fakeAgents.addAgent({ name: 'Claude Code', status: 'active' });
    await Agents.pin({ id: a.id, public_key: a.public_key });
    fakeAgents.addRequest(a.id, { query: 'bank' });
    return a.id;
  });
  await openAgent(page, agentId);
  const detail = page.locator('#agents-detail');
  await detail.getByRole('button', { name: 'Add account' }).click();
  const sheet = sheetOf(page);
  await sheet.locator('.ag-pick button', { hasText: 'Bank' }).click();
  await page.evaluate(() => { const real = Agents.answer; Agents.answer = async () => { Agents.answer = real; throw Object.assign(new Error('agents 503'), { status: 503 }); }; });
  await sheet.locator('[data-act=allow]').click();
  await expect(detail.locator('.ag-row[data-item]')).toContainText('Bank');
  await expect(detail.locator('.ag-err')).toContainText("Bank is added, but its request couldn't be answered");
  await expect(waitingCount(page)).toHaveText('1');
});

test('Review on the agent page opens its request', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  const agentId = await page.evaluate(async () => {
    const a = await fakeAgents.addAgent({ name: 'Claude Code', status: 'active' });
    await Agents.pin({ id: a.id, public_key: a.public_key });
    fakeAgents.addRequest(a.id, { query: 'bank' });
    return a.id;
  });
  await openAgent(page, agentId);
  await page.locator('#agents-detail .ag-banner[data-req]').getByRole('button', { name: 'Review' }).click();
  await expect(page.locator('#agents-detail')).toContainText('Claude Code asks to use bank');
  await expect(page.locator('.ag-tab[data-tab=requests]')).toHaveAttribute('aria-selected', 'true');
});

test('an agent approved on another device has to be checked here before writing copies', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  const agentId = await page.evaluate(async () => (await fakeAgents.addAgent({ name: 'Cursor', status: 'active' })).id);
  await page.click('#nav-agents');
  await expect(page.locator('#agents-detail .ag-row[data-agent]')).toContainText('Check its code');
  await page.click(`#agents-detail .ag-row[data-agent="${agentId}"]`);
  const detail = page.locator('#agents-detail');
  await expect(detail).toContainText('Approved on another device');
  await expect(detail.getByRole('button', { name: 'Add account' })).toBeDisabled();
  const refused = await page.evaluate(async () => {
    const a = [...fakeAgents.agents.values()][0];
    const item = (await Agents.vaultItems(await VaultKeys.getKey()))[0];
    return Agents.grant(a, item, {}).then(() => 'granted', e => e.message);
  });
  expect(refused).toContain('Check this agent');
  await detail.getByRole('button', { name: 'Codes match' }).click();
  await expect(detail.getByRole('button', { name: 'Add account' })).toBeEnabled();
});

test('copies follow the vault: an edited password is re-sent, a deleted item loses its grant', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  const agentId = await page.evaluate(async () => {
    const a = await fakeAgents.addAgent({ status: 'active' });
    await Agents.pin(a);
    const key = await VaultKeys.getKey();
    for (const item of await Agents.vaultItems(key)) await Agents.grant(a, item, { scope: { kind: 'login' } });
    return a.id;
  });
  const [gh, bank] = [await itemId(page, 'GitHub'), await itemId(page, 'Bank')];
  // Nothing changed: nothing re-sent.
  expect(await page.evaluate(async () => Agents.syncCopies(await VaultKeys.getKey()))).toBe(0);
  await page.evaluate(async ({ gh, bank }) => {
    const key = await VaultKeys.getKey();
    const item = (await Agents.vaultItems(key)).find(i => i.id === gh);
    Vault.getField(item, 'password').value = 'new-pass';
    await VaultStore.save([{ ...item, updatedAt: new Date().toISOString() }], key);
    await VaultStore.remove([bank]);
  }, { gh, bank });
  expect(await page.evaluate(async () => Agents.syncCopies(await VaultKeys.getKey()))).toBe(1);
  const copy = await page.evaluate(({ a, i }) => fakeAgents.openGrant(a, i), { a: agentId, i: gh });
  expect(copy.fields.find(f => f.id === 'password').value).toBe('new-pass');
  expect(await page.evaluate(a => [...fakeAgents.agents.get(a).grants.keys()], agentId)).toEqual([gh]);
});

test('a grant follows its item to the new id sync gave it (Free, all slots used)', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId, { free: true });
  const agentId = await page.evaluate(async () => {
    const a = await fakeAgents.addAgent({ status: 'active' });
    await Agents.pin(a);
    const key = await VaultKeys.getKey();
    const item = (await Agents.vaultItems(key)).find(i => i.title === 'GitHub');
    await Agents.grant(a, item, { scope: { kind: 'login' }, commands: ['gh'] });
    for (let i = 0; i < 2; i++) a.grants.set(crypto.randomUUID(), { scope: { kind: '2fa' }, commands: [], revision: 0 });
    // Sync moved it to a new id (its old one was another account's).
    const fresh = crypto.randomUUID();
    await VaultStore.save([{ ...item, id: fresh }], key);
    await (await VaultStore.transaction(tx => tx.drop(item.id)));
    await chrome.storage.local.set({ vaultRemapped: { [item.id]: fresh } });
    return a.id;
  });
  expect(await page.evaluate(async () => Agents.syncCopies(await VaultKeys.getKey()))).toBe(1);
  const grants = await page.evaluate(a => [...fakeAgents.agents.get(a).grants.entries()].map(([id, g]) => [id, g.commands]), agentId);
  expect(grants).toHaveLength(3);
  const gh = grants.find(([, c]) => c[0] === 'gh');
  expect(await page.evaluate(async id => !!(await VaultStore.get(id, await VaultKeys.getKey())), gh[0])).toBe(true);
});

const setUsage = (page, usage) => page.evaluate(u => { fakeAgents.usage = u; }, usage);
const usage = (used, extra = {}) => ({ used, limit: 10, resets_at: '2026-07-01T00:00:00Z', trial_available: false, ...extra });
// The card shows on the Agents tab: give it an agent.
const withAgent = page => page.evaluate(async () => { const a = await fakeAgents.addAgent({ name: 'Claude Code', status: 'active' }); await Agents.pin(a); });
const pill = page => page.locator('#agents-limit .ag-use');
const limitCard = page => page.locator('#agents-detail .ag-limit');

test('free plan: the uses pill shows even at 0 of 10, with no card', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId, { free: true });
  await setUsage(page, usage(0));
  await withAgent(page);
  await page.click('#nav-agents');
  await expect(pill(page)).toHaveText('0/10 uses');
  await expect(pill(page)).toHaveAttribute('role', 'meter');
  await expect(pill(page)).toHaveAttribute('aria-valuenow', '0');
  await expect(pill(page)).toHaveAttribute('aria-valuetext', '0 of 10 uses this month');
  await expect(pill(page)).toHaveAttribute('title', 'Free plan · 0 of 10 uses this month · renews Jul 1');
  await expect(limitCard(page)).toHaveCount(0);
});

test('free plan: 7 of 10 has no warning, 9 of 10 does, and the 10 s refresh redraws it', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId, { free: true });
  await setUsage(page, usage(7));
  await page.click('#nav-agents');
  await expect(pill(page)).toHaveText('7/10 uses');
  await expect(page.locator('#agents-limit .ag-use.warn')).toHaveCount(0);
  await setUsage(page, usage(9));
  await page.evaluate(async () => renderAgentsPanel(await Agents.list()));
  await expect(page.locator('#agents-limit .ag-use.warn')).toHaveCount(1);
  await expect(pill(page)).toHaveText('9/10 uses');
});

test('free plan: agentsShape changes with usage', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId, { free: true });
  const same = await page.evaluate(() => {
    const d = { agents: [], usage: { used: 1, limit: 10, trial_available: false } };
    return agentsShape(d) === agentsShape({ ...d, usage: { ...d.usage, used: 2 } });
  });
  expect(same).toBe(false);
});

test('free plan: a new renewal date alone changes agentsShape and redraws the pill', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId, { free: true });
  await setUsage(page, usage(0));
  await page.click('#nav-agents');
  await expect(pill(page)).toHaveAttribute('title', /renews Jul 1/);
  const same = await page.evaluate(() => {
    const d = { agents: [], usage: { used: 0, limit: 10, trial_available: false, resets_at: '2026-07-01T00:00:00Z' } };
    return agentsShape(d) === agentsShape({ ...d, usage: { ...d.usage, resets_at: '2026-08-01T00:00:00Z' } });
  });
  expect(same).toBe(false);
  await setUsage(page, usage(0, { resets_at: '2026-08-01T00:00:00Z' }));
  await page.evaluate(async () => renderAgentsPanel(await Agents.list()));
  await expect(pill(page)).toHaveAttribute('title', /renews Aug 1/);
});

test('free plan: 10 of 10 offers the trial (never had one), starting it hides the card', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId, { free: true });
  await setUsage(page, usage(10, { trial_available: true }));
  await withAgent(page);
  await page.evaluate(() => {
    window.__trial = 0;
    CloudSync.startTrial = async () => { window.__trial++; fakeAgents.usage = null; };
  });
  await page.click('#nav-agents');
  await expect(page.locator('#agents-limit .ag-use.full')).toHaveAttribute('aria-valuenow', '10');
  const card = limitCard(page);
  await expect(card).toContainText("You've used all 10 agent uses this month");
  await expect(card.locator('[aria-live="polite"]')).toContainText("can't sign in or run commands until Jul 1");
  await card.getByRole('button', { name: 'Start free trial' }).click();
  await expect(limitCard(page)).toHaveCount(0);
  await expect(page.locator('#agents-limit')).toBeEmpty();
  expect(await page.evaluate(() => window.__trial)).toBe(1);
});

test('free plan: a failed trial start says so and offers the upgrade', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId, { free: true });
  await setUsage(page, usage(10, { trial_available: true }));
  await withAgent(page);
  await page.evaluate(() => { CloudSync.startTrial = async () => { throw new Error('nope'); }; });
  await page.click('#nav-agents');
  await page.getByRole('button', { name: 'Start free trial' }).click();
  await expect(limitCard(page)).toContainText('Could not start the trial. Try again, or upgrade to Personal.');
  await expect(page.getByRole('button', { name: 'Start free trial' })).toBeEnabled();
  await expect(limitCard(page).locator('a', { hasText: 'Upgrade to Personal' })).toHaveAttribute('href', /\/dashboard\/billing$/);
});

test('free plan: 10 of 10 after a trial (or without one on offer) links to Personal only', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId, { free: true });
  await setUsage(page, usage(10));
  await withAgent(page);
  await page.click('#nav-agents');
  await expect(limitCard(page).locator('a', { hasText: 'Upgrade to Personal' })).toHaveAttribute('href', /\/dashboard\/billing$/);
  await expect(limitCard(page)).toContainText('until Jul 1');
  await expect(limitCard(page).locator('button')).toHaveCount(0);
});

test('paid plan or no usage: no pill, no card', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  await withAgent(page);
  await page.click('#nav-agents');
  await expect(page.locator('#agents-detail')).toContainText('Your agents');
  await expect(page.locator('#agents-limit')).toBeEmpty();
  await setUsage(page, undefined);
  await page.evaluate(async () => renderAgentsPanel(await Agents.list()));
  await expect(page.locator('#agents-limit')).toBeEmpty();
  await expect(limitCard(page)).toHaveCount(0);
});

test('free plan: a server without usage shows no pill', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId, { free: true });
  await setUsage(page, undefined);
  await page.click('#nav-agents');
  await expect(page.locator('#agents-detail')).toBeVisible();
  await expect(page.locator('#agents-limit')).toBeEmpty();
});

test('free plan: the second-agent error and a fourth grant', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId, { free: true });
  expect(await page.evaluate(() => agentError({ body: { error: 'free plan limit: one agent' } })))
    .toBe('The free plan allows one connected agent. Disconnect it first, or upgrade to Personal.');
  const agentId = await page.evaluate(async () => {
    const a = await fakeAgents.addAgent({ status: 'active' });
    await Agents.pin(a);
    for (let i = 0; i < 3; i++) a.grants.set(crypto.randomUUID(), { scope: { kind: '2fa' }, commands: [] });
    return a.id;
  });
  await openAgent(page, agentId);
  await page.locator('#agents-detail').getByRole('button', { name: 'Add account' }).click();
  const sheet = sheetOf(page);
  await sheet.locator('.ag-pick button', { hasText: 'GitHub' }).click();
  await sheet.getByRole('button', { name: 'Allow GitHub' }).click();
  await expect(page.locator('#agents-detail .ag-err')).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => [...fakeAgents.agents.values()][0].grants.size)).toBe(4);
});

async function openGitHubAgentSection(page) {
  await page.click('#nav-settings');
  await page.locator('#accounts-list .acc-row, #accounts-list .lc-row', { hasText: 'GitHub' }).first().click();
  return page.locator('#acc-detail .ag-editor');
}

const editorGrantWrites = page => page.evaluate(() => fakeAgents.calls.filter(call => call.startsWith('PUT /agents/') && call.includes('/grants/')));

test('the editor only grants after selection and confirmation, and returns to empty after revoking', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  const codex = await page.evaluate(async () => {
    await Agents.pin(await fakeAgents.addAgent({ name: 'Claude Code', status: 'active' }));
    const a = await fakeAgents.addAgent({ name: 'Codex', status: 'active' });
    await Agents.pin(a);
    return a.id;
  });
  const section = await openGitHubAgentSection(page);
  const add = section.getByRole('button', { name: 'Add agent access' });
  const sheet = page.getByRole('dialog', { name: 'Add agent access' });
  const choice = sheet.getByRole('combobox', { name: 'Agent' });
  const allow = sheet.getByRole('button', { name: 'Allow access' });
  await expect(section).toHaveText('AI agents No agents');
  await expect(section.getByRole('button')).toHaveCount(1);
  await expect(section.getByRole('combobox')).toHaveCount(0);
  await add.focus();
  await add.press('Enter');
  await expect(choice).toBeFocused();
  await expect(choice).toHaveValue('');
  await expect(allow).toBeDisabled();
  expect(await editorGrantWrites(page)).toEqual([]);
  await choice.selectOption({ label: 'Codex · mac' });
  await expect(allow).toBeEnabled();
  await sheet.getByRole('radio', { name: /2FA code only/ }).check();
  await sheet.getByRole('button', { name: 'Cancel' }).click();
  await expect(sheet).toHaveCount(0);
  await expect(add).toBeFocused();
  await expect(section).toHaveText('AI agents No agents');
  expect(await editorGrantWrites(page)).toEqual([]);

  await add.click();
  await expect(choice).toHaveValue('');
  await choice.selectOption({ label: 'Codex · mac' });
  await sheet.getByRole('radio', { name: /2FA code only/ }).check();
  await allow.click();
  await expect(sheet).toHaveCount(0);
  await expect(section.locator('.ag-card-row')).toContainText('Codex');
  await expect(section.locator('.ag-card-row')).toContainText('2FA code only');
  await expect(section.getByRole('button', { name: 'Manage in Agents' })).toBeVisible();
  expect(await editorGrantWrites(page)).toEqual([`PUT /agents/${codex}/grants/${await itemId(page, 'GitHub')}`]);
  await section.locator('.ag-x').click();
  await expect(section).toHaveText('AI agents No agents');
  await expect(add).toBeVisible();
  expect(await page.evaluate(() => [...fakeAgents.agents.values()].map(a => a.grants.size))).toEqual([0, 0]);
});

test('the editor distinguishes same-name agents by machine and stable ID when granting and revoking', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  const login = await itemId(page, 'GitHub');
  const { first, second, otherMachine } = await page.evaluate(async () => {
    const add = machine => fakeAgents.addAgent({ name: 'Codex', machine, status: 'active' });
    const a = await add('Mac Studio'), b = await add('Mac Studio'), c = await add('Linux');
    await add('Unverified device');
    for (const agent of [a, b, c]) await Agents.pin(agent);
    return { first: a.id, second: b.id, otherMachine: c.id };
  });
  const firstLabel = `Codex · Mac Studio · ID: ${first}`;
  const secondLabel = `Codex · Mac Studio · ID: ${second}`;
  const section = await openGitHubAgentSection(page);
  const add = section.getByRole('button', { name: 'Add agent access' });
  const sheet = page.getByRole('dialog', { name: 'Add agent access' });
  const choice = sheet.getByRole('combobox', { name: 'Agent' });
  const removeFirst = section.getByRole('button', { name: `Remove access for ${firstLabel}`, exact: true });
  const removeSecond = section.getByRole('button', { name: `Remove access for ${secondLabel}`, exact: true });
  await expect(section).toHaveText('AI agents No agents');
  await add.click();
  await expect(choice.getByRole('option')).toHaveText(['Choose an agent', firstLabel, secondLabel, 'Codex · Linux']);
  await expect(choice.getByRole('option', { name: 'Codex · Linux', exact: true })).toHaveAttribute('value', otherMachine);
  await choice.selectOption({ label: secondLabel });
  await expect(sheet.getByText(`Grant access to ${secondLabel}`, { exact: true })).toBeVisible();
  await sheet.getByRole('button', { name: 'Allow access' }).click();
  await expect(sheet).toHaveCount(0);
  await expect(removeSecond).toBeVisible();
  expect(await editorGrantWrites(page)).toEqual([`PUT /agents/${second}/grants/${login}`]);

  await add.click();
  await expect(choice.getByRole('option')).toHaveText(['Choose an agent', firstLabel, 'Codex · Linux']);
  await choice.selectOption({ label: firstLabel });
  await sheet.getByRole('button', { name: 'Allow access' }).click();
  await expect(sheet).toHaveCount(0);
  const rows = section.locator('.ag-card-row');
  await expect(rows.filter({ hasText: `ID: ${first}` })).toContainText('Mac Studio');
  await expect(rows.filter({ hasText: `ID: ${second}` })).toContainText('Mac Studio');
  await removeFirst.click();
  await expect(removeFirst).toHaveCount(0);
  await expect(removeSecond).toBeVisible();
  expect(await page.evaluate(() => fakeAgents.calls.filter(call => call.startsWith('DELETE /agents/'))))
    .toEqual([`DELETE /agents/${first}/grants/${login}`]);
  expect(await page.evaluate(() => [...fakeAgents.agents.values()].map(a => a.grants.size))).toEqual([0, 1, 0, 0]);
  await add.click();
  await expect(choice.getByRole('option', { name: firstLabel, exact: true })).toHaveAttribute('value', first);
});

test('the editor sends users to verify an active agent without offering it as a grant recipient', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  await page.evaluate(() => fakeAgents.addAgent({ name: 'Codex', status: 'active' }));
  const section = await openGitHubAgentSection(page);
  await expect(section).toHaveText('AI agents No agents');
  await section.getByRole('button', { name: 'Add agent access' }).click();
  const sheet = page.getByRole('dialog', { name: 'Add agent access' });
  await expect(sheet).toContainText('Check an agent’s code on this device');
  await expect(sheet.getByRole('combobox')).toHaveCount(0);
  await expect(sheet.getByRole('button', { name: 'Allow access' })).toHaveCount(0);
  await sheet.getByRole('button', { name: 'Manage in Agents' }).click();
  await expect(page.locator('#agents-detail')).toContainText('Check its code');
  expect(await editorGrantWrites(page)).toEqual([]);
});

test('the editor guides users to connect an agent only after pressing plus', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  const section = await openGitHubAgentSection(page);
  const add = section.getByRole('button', { name: 'Add agent access' });
  const sheet = page.getByRole('dialog', { name: 'Add agent access' });
  await expect(section).toHaveText('AI agents No agents');
  await expect(sheet).toHaveCount(0);
  await add.click();
  await expect(sheet.getByRole('combobox')).toHaveCount(0);
  await sheet.getByRole('button', { name: 'Cancel' }).click();
  await expect(section).toHaveText('AI agents No agents');
  await add.click();
  await sheet.getByRole('button', { name: 'Connect an agent' }).click();
  await expect(page.locator('#agents-detail')).toContainText('Run this in your terminal');
  await expect(sheet).toHaveCount(0);
  expect(await editorGrantWrites(page)).toEqual([]);
});

test("the editor's Edit opens that account's permissions in the Agents view", async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  await page.evaluate(async () => {
    const a = await fakeAgents.addAgent({ name: 'Claude Code', status: 'active' });
    await Agents.pin(a);
    const gh = (await Agents.vaultItems(await VaultKeys.getKey())).find(i => i.title === 'GitHub');
    await Agents.grant(a, gh, { scope: { kind: '2fa' } });
  });
  await page.click('#nav-settings');
  await page.locator('#accounts-list .acc-row, #accounts-list .lc-row', { hasText: 'GitHub' }).first().click();
  const section = page.locator('#acc-detail .ag-editor');
  await expect(section.locator('.ag-card-row')).toContainText('2FA code only');
  await section.getByRole('button', { name: 'Edit' }).click();
  const sheet = sheetOf(page);
  await expect(sheet).toContainText('GitHub');
  await expect(sheet.locator('input.ag-scope[value="2fa"]')).toBeChecked();
  await sheet.locator('input.ag-scope[value=login]').check();
  await sheet.getByRole('button', { name: 'Save' }).click();
  await expect(sheetOf(page)).toHaveCount(0);
  await expect(page.locator('#agents-detail .ag-row[data-item]', { hasText: 'GitHub' })).toContainText('Username, password & 2FA');
});

test('a request for more of an account it has starts from its grant, widened to the sign-in, and updates it', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  const agentId = await page.evaluate(async () => {
    const a = await fakeAgents.addAgent({ name: 'Claude Code', status: 'active' });
    await Agents.pin(a);
    const gh = (await Agents.vaultItems(await VaultKeys.getKey())).find(i => i.title === 'GitHub');
    await Agents.grant(a, gh, { scope: { kind: '2fa' }, commands: ['gh'] });
    fakeAgents.addRequest(a.id, { query: 'GitHub', reason: 'browser_login: needs its sign-in (username and password) of "GitHub"; it may only use its 2FA code now.', tool: 'browser_login' });
    return a.id;
  });
  await page.click('#nav-agents');
  await page.click('.ag-tab[data-tab=requests]');
  await page.click('#agents-detail .ag-row[data-kind=request]');
  const detail = page.locator('#agents-detail');
  await expect(detail).toContainText('it may only use its 2FA code now');
  await detail.locator('.ag-pick button', { hasText: 'GitHub' }).click();
  await expect(detail.locator('input.ag-scope[value=login]')).toBeChecked();
  await expect(detail.locator('.ag-commands')).toHaveValue('gh'); // its other settings kept
  await detail.getByRole('button', { name: /Update GitHub for Claude Code/ }).click();
  await expect(waitingCount(page)).toHaveCount(0);
  const copy = await page.evaluate(async ({ a, t }) => fakeAgents.openGrant(a, (await Agents.vaultItems(await VaultKeys.getKey())).find(i => i.title === t).id), { a: agentId, t: 'GitHub' });
  expect(copy.fields.map(f => f.id)).toEqual(['username', 'password']);
  expect(copy.totp.secret).toBe(TEST_SECRET);
});

test('agents waiting show in the bell and on the rail', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  await page.evaluate(() => renderNotices({ invites: [], notices: [], agents: { pending: 1, requests: 2 } }));
  await expect(page.locator('#nav-agents-dot')).toBeVisible();
  await expect(page.locator('#notices-count')).toHaveText('3');
  await page.click('#btn-notices');
  await expect(page.locator('#notices-menu')).toContainText('An AI agent wants to connect');
  await expect(page.locator('#notices-menu')).toContainText('asking to use 2 accounts');
  await page.locator('#notices-menu .notice-btn', { hasText: 'Review' }).first().click();
  await expect(page.locator('#agents-panel')).toBeVisible();
});

test('a widened or extra grant from the server is never encrypted to the agent', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  const result = await page.evaluate(async () => {
    const a = await fakeAgents.addAgent({ status: 'active' });
    await Agents.pin(a);
    const key = await VaultKeys.getKey();
    const [gh, bank] = await Agents.vaultItems(key).then(items => [items.find(i => i.title === 'GitHub'), items.find(i => i.title === 'Bank')]);
    await Agents.grant(a, gh, { scope: { kind: '2fa' } });
    // The server lies: GitHub widened to its sign-in, Bank added.
    const before = a.grants.get(gh.id).record;
    a.grants.get(gh.id).scope = { kind: 'login' };
    a.grants.set(bank.id, { scope: { kind: 'login' }, commands: [], record: null });
    const written = await Agents.syncCopies(key);
    return { written, same: a.grants.get(gh.id).record === before, bank: a.grants.get(bank.id).record };
  });
  expect(result).toEqual({ written: 0, same: true, bank: null });
});

test('a grant for an item this device never had is left alone', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  const kept = await page.evaluate(async () => {
    const a = await fakeAgents.addAgent({ status: 'active' });
    await Agents.pin(a);
    const other = crypto.randomUUID();
    a.grants.set(other, { scope: { kind: '2fa' }, commands: [] });
    await chrome.storage.local.set({ agentsApproved: { [`${a.id}:${other}`]: { kind: '2fa' } } });
    await Agents.syncCopies(await VaultKeys.getKey());
    return a.grants.has(other);
  });
  expect(kept).toBe(true);
});

test('a server item offered to an agent defaults to its own fields', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  const scope = await page.evaluate(() => {
    const item = Vault.newItem('server', { title: 'Box' });
    item.fields.find(f => f.kind === 'password' || f.id === 'password').value = 'pw';
    return Agents.defaultScope(item);
  });
  expect(scope.kind).toBe('fields');
  expect(scope.parts.length).toBeGreaterThan(0);
});

test('approvals written at the same time are all kept', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  const n = await page.evaluate(async () => {
    const a = await fakeAgents.addAgent({ status: 'active' });
    await Agents.pin(a);
    const items = await Agents.vaultItems(await VaultKeys.getKey());
    await Promise.all(items.map(i => Agents.grant(a, i, { scope: { kind: 'login' } })));
    return Object.keys((await chrome.storage.local.get('agentsApproved')).agentsApproved).length;
  });
  expect(n).toBe(2);
});

test('an expired account is renewed in place, with its settings', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  const agentId = await page.evaluate(async () => {
    const a = await fakeAgents.addAgent({ name: 'Claude Code', status: 'active' });
    await Agents.pin(a);
    const item = (await Agents.vaultItems(await VaultKeys.getKey())).find(i => i.title === 'GitHub');
    await Agents.grant(a, item, { scope: { kind: 'login' }, expiresAt: new Date(Date.now() - 60e3).toISOString(), commands: ['gh'] });
    return a.id;
  });
  await openAgent(page, agentId);
  const detail = page.locator('#agents-detail');
  const row = detail.locator('.ag-row[data-item]', { hasText: 'GitHub' });
  await expect(row.locator('.ag-pill')).toHaveText('Expired');
  await row.click();
  const sheet = sheetOf(page);
  await expect(sheet).toContainText('Expired. Pick how long to renew it for.');
  await expect(sheet.locator('input[name=ag-dur][value="1h"]')).toBeChecked();
  await expect(sheet.locator('.ag-commands')).toHaveValue('gh');
  await sheet.getByRole('button', { name: 'Renew' }).click();
  await expect(row).toContainText('1 h left');
  const g = await page.evaluate(id => [...fakeAgents.agents.get(id).grants.values()][0], agentId);
  expect(g.commands).toEqual(['gh']);
  expect(new Date(g.expires_at).getTime()).toBeGreaterThan(Date.now());
});

test('the Agents view picks up a new request on its own, and never redraws over a form opened mid-refresh', async ({ context, extensionId }) => {
  test.setTimeout(60_000); // waits for the 10 s refresh
  const page = await setup(context, extensionId);
  const agentId = await page.evaluate(async () => {
    const a = await fakeAgents.addAgent({ name: 'Claude Code', status: 'active' });
    await Agents.pin(a);
    // Lets the test hold a redraw halfway (after the list is fetched).
    const orig = Agents.vaultItems;
    Agents.vaultItems = async k => {
      if (window.__hold) { window.__paused = true; await new Promise(r => { window.__release = r; }); }
      return orig(k);
    };
    // Counts redraws in flight, so the hold only catches the timer's.
    window.__renders = 0;
    const render = renderAgentsPanel;
    window.renderAgentsPanel = async (...args) => {
      window.__renders++;
      try { return await render(...args); } finally { window.__renders--; }
    };
    return a.id;
  });
  await openAgent(page, agentId);
  const detail = page.locator('#agents-detail');
  // The click's own redraw finishes first: held, it would look like the
  // timer's, and redraw over the sheet when released (a click's does, on purpose).
  await page.waitForFunction(() => window.__renders === 0);
  await page.evaluate(a => { window.__hold = true; fakeAgents.addRequest(a, { query: 'bank' }); }, agentId);
  // The timer's redraw is now held halfway; the user opens a sheet meanwhile.
  await page.waitForFunction(() => window.__paused, null, { timeout: 15_000 });
  await detail.getByRole('button', { name: 'Add account' }).click();
  await expect(sheetOf(page).locator('.ag-picker')).toBeVisible();
  await page.evaluate(() => { window.__hold = false; window.__release(); });
  await page.waitForTimeout(1000);
  await expect(sheetOf(page).locator('.ag-picker')).toBeVisible(); // the sheet stayed
  await sheetOf(page).getByRole('button', { name: 'Cancel' }).click();
  await expect(detail).toContainText('Asks for bank', { timeout: 15_000 });
});

// Items shared with the user (a teammate's share, a collection's item) can
// be given to an agent too; their copy follows them and goes with access.
async function seedShared(page) {
  return page.evaluate(async () => {
    const share = crypto.randomUUID(), cid = crypto.randomUUID(), colItem = crypto.randomUUID();
    const sk = VaultCrypto.b64e(VaultCrypto.generateKey());
    const ck = VaultCrypto.b64e(VaultCrypto.generateKey());
    const login = (id, title, password, urls) => ({ id, type: 'login', title, urls, tags: [], fields: [{ id: 'username', label: 'Username', kind: 'text', value: 'team@acme.io' }, { id: 'password', label: 'Password', kind: 'password', value: password }], totp: null, notes: '', updatedAt: new Date().toISOString() });
    await chrome.storage.session.set({ sharedKeysOf: 'user-me', shareKeys: { [share]: sk }, collectionKeys: { [cid]: ck } });
    await chrome.storage.local.set({
      [`sr:${share}`]: await VaultCrypto.encryptItem(login(share, 'Acme admin', 'acme-pass', ['acme.io']), sk),
      sharesWithMe: { userId: 'user-me', shares: [{ id: share, owner: { email: 'ana@acme.io' }, role: 'view', whole: true, revision: 1, via: [] }] },
      [`cr:${cid}:${colItem}`]: await VaultCrypto.encryptItem(login(colItem, 'Ops console', 'ops-pass', ['ops.acme.io']), ck),
      collectionsList: { userId: 'user-me', collections: [{ id: cid, encrypted_name: await VaultCrypto.encryptName('Ops', ck, cid), role: 'view' }] },
      [`cs:${cid}`]: { cursor: 5, revs: { [colItem]: 5 } },
    });
    return { share, sk, cid, ck, colItem };
  });
}

test('items shared with me can be given to an agent, and go when my access does', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  const s = await seedShared(page);
  const agentId = await page.evaluate(async () => {
    const a = await fakeAgents.addAgent({ name: 'Claude Code', status: 'active' });
    await Agents.pin({ id: a.id, public_key: a.public_key });
    return a.id;
  });
  await openAgent(page, agentId);
  const detail = page.locator('#agents-detail');
  await detail.getByRole('button', { name: 'Add account' }).click();
  const sheet = sheetOf(page);
  await sheet.locator('.ag-search').fill('acme');
  await expect(sheet.locator('.ag-pick button', { hasText: 'Acme admin' })).toContainText('Shared · ana@acme.io');
  await expect(sheet.locator('.ag-pick button', { hasText: 'Ops console' })).toContainText('Shared · Ops');
  await sheet.locator('.ag-pick button', { hasText: 'Acme admin' }).click();
  await sheet.locator('[data-act=allow]').click();
  await expect(detail.locator('.ag-row[data-item]', { hasText: 'Acme admin' })).toContainText('Shared · ana@acme.io');
  const copy = await page.evaluate(({ a, i }) => fakeAgents.openGrant(a, i), { a: agentId, i: s.share });
  expect(copy.fields.map(f => f.value)).toEqual(['team@acme.io', 'acme-pass']);

  // The collection's item, through the API.
  await page.evaluate(async ({ a, i }) => {
    const agent = (await Agents.list()).agents.find(x => x.id === a);
    const item = (await Agents.vaultItems(await VaultKeys.getKey())).find(x => x.id === i);
    await Agents.grant(agent, item, { scope: { kind: 'login' } });
  }, { a: agentId, i: s.colItem });

  // The owner changes the password: the agent's copy follows.
  await page.evaluate(async ({ share, sk }) => {
    const rec = (await chrome.storage.local.get(`sr:${share}`))[`sr:${share}`];
    const item = await VaultCrypto.decryptItem(rec, sk);
    item.fields[1].value = 'acme-pass-2';
    await chrome.storage.local.set({ [`sr:${share}`]: await VaultCrypto.encryptItem(item, sk) });
  }, s);
  expect(await page.evaluate(async () => Agents.syncCopies(await VaultKeys.getKey()))).toBe(1);
  expect((await page.evaluate(({ a, i }) => fakeAgents.openGrant(a, i), { a: agentId, i: s.share })).fields[1].value).toBe('acme-pass-2');

  // Not knowing isn't losing access: locked keys (session cleared) keep both.
  await page.evaluate(() => chrome.storage.session.remove(['shareKeys', 'collectionKeys']));
  await page.evaluate(async () => Agents.syncCopies(await VaultKeys.getKey()));
  expect(await page.evaluate(a => [...fakeAgents.agents.get(a).grants.keys()].length, agentId)).toBe(2);

  // Unshared, and the item gone from the collection: both copies go.
  await page.evaluate(async ({ share, cid }) => {
    await chrome.storage.local.remove([`sr:${share}`]);
    await chrome.storage.local.set({ sharesWithMe: { userId: 'user-me', shares: [] }, [`cs:${cid}`]: { cursor: 6, revs: {} } });
  }, s);
  await page.evaluate(async () => Agents.syncCopies(await VaultKeys.getKey()));
  expect(await page.evaluate(a => fakeAgents.agents.get(a).grants.size, agentId)).toBe(0);
});

test('a connected agent shows how to add it to Claude Code, Claude Desktop, ChatGPT & Codex, Cursor, Pi and Pi Roam', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  const agentId = await page.evaluate(async () => {
    const a = await fakeAgents.addAgent({ name: 'Claude Code', status: 'active' });
    await Agents.pin({ id: a.id, public_key: a.public_key });
    return a.id;
  });
  await openAgent(page, agentId);
  const detail = page.locator('#agents-detail');
  // Nothing used yet: its page points there.
  await expect(detail.locator('.ag-hint')).toContainText('Not used yet');
  await detail.getByRole('button', { name: 'Show me how' }).click();
  await expect(detail).toContainText('Add it to your agent');
  await expect(detail).toContainText('claude mcp add --scope user otpilot -- npx -y @otpilot/mcp@latest');
  await expect(detail).toContainText('[mcp_servers.otpilot]');
  await expect(detail).toContainText('claude_desktop_config.json');
  await expect(detail).toContainText('ChatGPT & Codex');
  await expect(detail).toContainText('Program on This device');
  await expect(detail).toContainText('Share → Private');
  await expect(detail).toContainText('Admins from above can still get in');
  await expect(detail).toContainText('add only the "otpilot" entry inside it');
  await expect(detail).toContainText('~/.cursor/mcp.json');
  await expect(detail).toContainText('pi mcp add otpilot -- npx -y @otpilot/mcp@latest');
  // Also from its ⋯ menu, once it's been used.
  await detail.locator('.ag-back').click();
  await openMenuItem(page, 'Add it to your agent app…');
  await expect(detail.locator('.ag-setup-row')).toHaveCount(6);
});

test('a request with a long account name fits the popup (no sideways scroll)', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  await page.setViewportSize({ width: 600, height: 560 });
  await page.evaluate(async () => {
    const a = await fakeAgents.addAgent({ name: 'AI agent', status: 'active' });
    fakeAgents.addRequest(a.id, { query: 'feature-deploy-long-branch-name-hardening.test-globex.example', reason: 'Sign in to the Django admin', tool: 'request_access' });
  });
  await page.click('#nav-agents');
  await page.locator('#agents-detail').getByRole('button', { name: 'Review' }).click();
  await expect(page.locator('#agents-detail')).toContainText('test-globex.example');
  expect(await page.evaluate(() => document.body.scrollWidth)).toBeLessThanOrEqual(600);
});

test('a request for a site with no matches still lets the user search and allow another account', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  await writeAccounts(page, [...ACCOUNTS, { name: 'QA globex', email: 'qa@globex.example', password: 'qa-pass', urls: 'qa-globex.test-globex.example' }]);
  await page.evaluate(async () => reloadFromVault(await VaultKeys.getKey()));
  const ranked = await page.evaluate(async () => Agents.candidates('https://feature-x.test-globex.example/admin', await Agents.vaultItems(await VaultKeys.getKey())).map(i => i.title));
  expect(ranked).toEqual(['QA globex']);
  expect(await page.evaluate(async () => Agents.candidates('api.github.com', await Agents.vaultItems(await VaultKeys.getKey())).map(i => i.title))).toEqual(['GitHub']);

  await page.evaluate(async () => {
    const a = await fakeAgents.addAgent({ name: 'AI agent', status: 'active' });
    await Agents.pin({ id: a.id, public_key: a.public_key });
    fakeAgents.addRequest(a.id, { query: 'nothing-like-it.example.org' });
  });
  await page.click('#nav-agents');
  const detail = page.locator('#agents-detail');
  await detail.getByRole('button', { name: 'Review' }).click();
  await expect(detail.locator('.ag-picker')).toContainText('No account in your vault matches nothing-like-it.example.org');
  const pick = detail.locator('.ag-picker');
  const search = pick.getByRole('textbox', { name: 'Search the vault' });
  await expect(search).toBeVisible();
  await expect(pick.locator('button')).toHaveCount(0);
  await expect(detail.getByRole('button', { name: 'Allow', exact: true })).toBeDisabled();
  await search.fill('git');
  await expect(pick.locator('.ag-warn')).toContainText('Saved for github.com, not nothing-like-it.example.org');
  await pick.getByRole('button', { name: /GitHub/ }).click();
  await detail.getByRole('button', { name: 'Allow GitHub for AI agent' }).click();
  await expect(waitingCount(page)).toHaveCount(0);
  expect(await page.evaluate(() => [...fakeAgents.requests.values()][0].status)).toBe('allowed');
});

test('an Apple ID request finds relevant logins and can search outside its suggestions', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  const entries = [
    ['Gridley', 'portal.gridley.example'], ['Midigital', 'my.midigital.example'], ['Umbrella', 'umbrella.example'],
    ['First Bank', 'firstbank.example'], ['Solid Bank', 'solidbank.example'],
    ['Media', 'apple.com'], ['Apple ID', 'idmsa.apple.com'], ['Developer', 'appleid.apple.com'],
    ['App Store Connect', ''],
  ];
  await writeAccounts(page, entries.map(([name, urls]) => ({ name, urls, password: 'test-password' })));
  await page.evaluate(async () => reloadFromVault(await VaultKeys.getKey()));
  const query = 'Apple ID / App Store Connect (appstoreconnect.apple.com)';
  await page.evaluate(async q => {
    const a = await fakeAgents.addAgent({ name: 'AI agent', status: 'active' });
    await Agents.pin(a);
    const apple = (await Agents.vaultItems(await VaultKeys.getKey())).find(i => i.title === 'Apple ID');
    await Agents.grant(a, apple, { scope: { kind: 'login' } });
    fakeAgents.addRequest(a.id, { query: q });
  }, query);
  await page.click('#nav-agents');
  const detail = page.locator('#agents-detail');
  await detail.getByRole('button', { name: 'Review' }).click();
  const pick = detail.locator('.ag-picker');
  const titles = pick.locator('.ag-pick button .ag-t1');
  const suggested = [/^Apple ID$/, /^(Media|Developer)$/, /^(Media|Developer)$/, /^App Store Connect$/];
  await expect(titles).toHaveText(suggested);
  expect(await titles.allTextContents()).toEqual(expect.arrayContaining(['Media', 'Developer']));
  const apple = pick.getByRole('button', { name: /Apple ID/ });
  await expect(apple).toContainText('Already allowed');
  await expect(apple).toContainText('Saved for idmsa.apple.com, not appstoreconnect.apple.com');
  await expect(apple).toHaveAttribute('aria-pressed', 'false');
  await apple.click();
  await expect(apple).toHaveAttribute('aria-pressed', 'true');
  const search = pick.getByPlaceholder('Search the vault…');
  await search.fill('not-in-the-vault');
  await expect(pick).toContainText('No accounts match your search');
  await search.fill('rid');
  await expect(titles).toHaveText(['Gridley']);
  await expect(pick.locator('.ag-warn')).toContainText('Saved for portal.gridley.example, not appstoreconnect.apple.com');
  await search.clear();
  await expect(titles).toHaveText(suggested);
  await expect(apple).toHaveClass('sel');
  await expect(apple).toHaveAttribute('aria-pressed', 'true');
  await expect(pick.getByRole('button', { name: /Media/ })).toHaveAttribute('aria-pressed', 'false');
  await expect(detail.getByRole('button', { name: 'Update Apple ID for AI agent' })).toBeEnabled();
});

for (const picker of ['Add account', 'Requests']) {
  test(`${picker} manual search finds short and domain-shaped names without saved URLs`, async ({ context, extensionId }) => {
    const page = await setup(context, extensionId);
    await writeAccounts(page, [
      { name: 'QA', password: 'test-password' },
      { name: 'Apple ID', password: 'test-password' },
      { name: 'example.org', password: 'test-password' },
      { name: 'Personal', email: 'first.last@example.net', password: 'test-password' },
    ]);
    await page.evaluate(async () => reloadFromVault(await VaultKeys.getKey()));
    const appleQuery = 'Apple ID / App Store Connect (appstoreconnect.apple.com)';
    const id = await page.evaluate(async ({ picker, appleQuery }) => {
      const a = await fakeAgents.addAgent({ name: 'AI agent', status: 'active' });
      await Agents.pin(a);
      if (picker === 'Requests') fakeAgents.addRequest(a.id, { query: appleQuery });
      return a.id;
    }, { picker, appleQuery });
    const detail = page.locator('#agents-detail');
    let container;
    if (picker === 'Requests') {
      await page.click('#nav-agents');
      await detail.getByRole('button', { name: 'Review' }).click();
      container = detail.locator('.ag-picker');
      await expect(container.locator('.ag-pick button .ag-t1')).toHaveText(['Apple ID']);
    } else {
      await openAgent(page, id);
      await detail.getByRole('button', { name: 'Add account' }).click();
      container = sheetOf(page);
    }
    const input = container.getByPlaceholder('Search the vault…');
    const titles = container.locator('.ag-pick button .ag-t1');
    for (const [query, title] of [['QA', 'QA'], ['app', 'Apple ID'], ['example.org', 'example.org'], ['first.last', 'Personal']]) {
      await input.fill(query);
      await expect(titles).toHaveText([title]);
    }
    await input.fill(appleQuery);
    await expect(titles.filter({ hasText: /^Apple ID$/ })).toBeVisible();
  });
}

test('agent request suggestions prefer title words to hosts and usernames, not arbitrary substrings', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  const result = await page.evaluate(() => {
    const items = [
      { title: 'Username', fields: [{ id: 'username', value: 'blue-user@example.org' }] },
      { title: 'Substring', urls: ['notblue.example.org'] },
      { title: 'Host', urls: ['blue-team.example.org'] },
      { title: 'Bluebird' },
    ].map(i => ({ ...i, type: 'login' }));
    return {
      ranked: Agents.candidates('Sign in for the blu app / ID', items).map(i => i.title),
      limited: Agents.candidates('blu', items, 1).map(i => i.title),
      generic: Agents.candidates('app / ID con de login account', items),
      host: Agents.hostOfQuery('Apple ID / apple.com / https://appstoreconnect.apple.com:443/a?next=not.a.site.example.org'),
      email: Agents.hostOfQuery('first.last@example.org'),
    };
  });
  expect(result).toEqual({ ranked: ['Bluebird', 'Host', 'Username'], limited: ['Bluebird'], generic: [], host: 'appstoreconnect.apple.com', email: null });
});

test('a request suggests matches, says which the agent has and which are saved for another host', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  await writeAccounts(page, [...ACCOUNTS, { name: 'QA globex', email: 'qa@globex.example', password: 'qa-pass', urls: 'qa-globex.test-globex.example' }]);
  await page.evaluate(async () => reloadFromVault(await VaultKeys.getKey()));
  await page.evaluate(async () => {
    const a = await fakeAgents.addAgent({ name: 'AI agent', status: 'active' });
    await Agents.pin({ id: a.id, public_key: a.public_key });
    const qa = (await Agents.vaultItems(await VaultKeys.getKey())).find(i => i.title === 'QA globex');
    await Agents.grant(a, qa, { scope: { kind: 'login' } });
    fakeAgents.addRequest(a.id, { query: 'feature-deploy.test-globex.example' });
  });
  await page.click('#nav-agents');
  await page.click('.ag-tab[data-tab=requests]');
  await page.click('#agents-detail .ag-row[data-kind=request]');
  const pick = page.locator('#agents-detail .ag-pick');
  await expect(pick.locator('button')).toHaveCount(1);
  await expect(pick).toContainText('Already allowed');
  await expect(pick).toContainText('Saved for qa-globex.test-globex.example, not feature-deploy.test-globex.example');
});

test('a share revoked while the popup was closed: the next copy sync asks the server and removes the grant', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  const s = await seedShared(page);
  const agentId = await page.evaluate(async ({ share }) => {
    const a = await fakeAgents.addAgent({ name: 'Claude Code', status: 'active' });
    await Agents.pin({ id: a.id, public_key: a.public_key });
    const item = (await Agents.vaultItems(await VaultKeys.getKey())).find(x => x.id === share);
    await Agents.grant(a, item, { scope: { kind: 'login' } });
    return a.id;
  }, s);
  // The server now lists no share (the cached list still has it); a failed
  // collections call changes nothing.
  await page.evaluate(() => {
    const prev = CloudSync.api;
    CloudSync.api = async (path, opts) => {
      if (path.startsWith('/shares/with-me')) return { status: 200, ok: true, json: async () => ({ shares: [] }) };
      if (path.startsWith('/collections')) return { status: 503, ok: false, json: async () => ({}) };
      return prev(path, opts);
    };
  });
  await page.evaluate(async () => Agents.syncCopies(await VaultKeys.getKey()));
  expect(await page.evaluate(a => fakeAgents.agents.get(a).grants.size, agentId)).toBe(0);
  expect(await page.evaluate(sh => chrome.storage.local.get(`sr:${sh}`), s.share)).toEqual({});
});

test("an agent's activity shows ten uses and loads the next ten from the API", async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  const agentId = await page.evaluate(async () => {
    const a = await fakeAgents.addAgent({ name: 'Claude Code', status: 'active' });
    await Agents.pin({ id: a.id, public_key: a.public_key });
    for (let i = 0; i < 23; i++) fakeAgents.addUse(a.id, { detail: `cmd ${i}` });
    return a.id;
  });
  // One agent: the Activity tab is its own list, ten at a time.
  await page.click('#nav-agents');
  await page.click('.ag-tab[data-tab=activity]');
  const box = page.locator(`#agents-detail .ag-activity[data-agent="${agentId}"]`);
  await expect(box.locator('.ag-day').first()).toHaveText('Today');
  await expect(box.locator('.ag-log')).toHaveCount(10);
  await expect(box.locator('.ag-log').first()).toContainText('cmd 22');
  await box.getByRole('button', { name: 'Show more' }).click();
  await expect(box.locator('.ag-log')).toHaveCount(20);
  await box.getByRole('button', { name: 'Show more' }).click();
  await expect(box.locator('.ag-log')).toHaveCount(23);
  await expect(box.locator('.ag-log').last()).toContainText('cmd 0');
  await expect(box.getByRole('button', { name: 'Show more' })).toHaveCount(0);
  expect(await page.evaluate(id => fakeAgents.calls.filter(c => c === `GET /agents/${id}/activity`).length, agentId)).toBeGreaterThanOrEqual(3);
});

test('more new uses than a page between refreshes: the list restarts from the newest, no gap', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  const agentId = await page.evaluate(async () => {
    const a = await fakeAgents.addAgent({ name: 'Claude Code', status: 'active' });
    await Agents.pin({ id: a.id, public_key: a.public_key });
    for (let i = 1; i <= 20; i++) fakeAgents.addUse(a.id, { detail: `cmd ${i}` });
    return a.id;
  });
  await page.click('#nav-agents');
  await page.click('.ag-tab[data-tab=activity]');
  const box = page.locator(`#agents-detail .ag-activity[data-agent="${agentId}"]`);
  await expect(box.locator('.ag-log')).toHaveCount(10);
  await box.getByRole('button', { name: 'Show more' }).click();
  await expect(box.locator('.ag-log')).toHaveCount(20);
  await page.evaluate(id => { for (let i = 21; i <= 35; i++) fakeAgents.addUse(id, { detail: `cmd ${i}` }); }, agentId);
  await page.evaluate(() => renderAgentsPanel());
  await expect(box.locator('.ag-log').first()).toContainText('cmd 35');
  await expect(box.locator('.ag-log')).toHaveCount(10);
  await box.getByRole('button', { name: 'Show more' }).click();
  await expect(box.locator('.ag-log')).toHaveCount(20);
  const details = await box.locator('.ag-log .ag-t2').allTextContents();
  expect(details.map(t => Number(t.match(/cmd (\d+)/)[1]))).toEqual(Array.from({ length: 20 }, (_, i) => 35 - i));
});

test('an agent shows the client it runs in, and can be renamed', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  const agentId = await page.evaluate(async () => {
    const a = await fakeAgents.addAgent({ name: 'AI agent', machine: 'work', status: 'active' });
    a.client = 'claude-code';
    await Agents.pin({ id: a.id, public_key: a.public_key });
    return a.id;
  });
  await page.click('#nav-agents');
  const detail = page.locator('#agents-detail');
  const row = detail.locator(`.ag-row[data-agent="${agentId}"]`);
  await expect(row).toContainText('via Claude Code · work · not used yet');
  await expect(row).toContainText('0 accounts');
  await row.click();
  await expect(detail.locator('.ag-head .ag-t2').first()).toContainText('via Claude Code · work');
  // What its MCP runs on: only once a 0.3.4+ MCP reported it.
  await expect(detail.locator('.ag-head .ag-runtime')).toHaveCount(0);
  await page.evaluate(id => { const a = fakeAgents.agents.get(id); a.mcp_version = '0.3.4'; a.platform = 'win32 x64 · Node 22.12.0'; }, agentId);
  await page.evaluate(() => renderAgentsPanel());
  await expect(detail.locator('.ag-head .ag-runtime')).toHaveText('MCP 0.3.4 · Windows');
  // A newer MCP on npm: restart the app it runs in to load it.
  await page.evaluate(id => { fakeAgents.mcpLatest = '0.3.11'; fakeAgents.agents.get(id).mcp_outdated = true; }, agentId);
  await page.evaluate(() => renderAgentsPanel());
  await expect(detail.locator('.ag-head .ag-runtime')).toHaveText('MCP 0.3.4 · Windows');
  const update = detail.locator('.ag-head .ag-update');
  await expect(update).toHaveText('0.3.11 available: restart Claude Code to load it, or update it if its version is pinned.');
  // Wraps in the popup's width: nothing clipped.
  expect(await update.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await openMenuItem(page, 'Rename');
  await detail.locator('.ag-rename').fill('Claude Code (work)');
  await detail.locator('.ag-rename').press('Enter');
  await expect(detail.locator('.ag-name .ag-t1')).toHaveText('Claude Code (work)');
  await detail.locator('.ag-back').click();
  await expect(detail.locator('.ag-row[data-agent]')).toContainText('Claude Code (work)');
  expect(await page.evaluate(id => fakeAgents.agents.get(id).name, agentId)).toBe('Claude Code (work)');
});

test('an agent unused for a month says so, and offers to revoke it', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  const ids = await page.evaluate(async () => {
    const old = await fakeAgents.addAgent({ name: 'Old pi', status: 'active' });
    const fresh = await fakeAgents.addAgent({ name: 'Claude Code', status: 'active' });
    const day = 86400e3;
    old.created_at = old.approved_at = new Date(Date.now() - 60 * day).toISOString();
    old.last_used_at = new Date(Date.now() - 31 * day).toISOString();
    fresh.last_used_at = new Date(Date.now() - 2 * day).toISOString();
    for (const a of [old, fresh]) await Agents.pin({ id: a.id, public_key: a.public_key });
    return { old: old.id, fresh: fresh.id };
  });
  await page.click('#nav-agents');
  const detail = page.locator('#agents-detail');
  await expect(detail.locator(`.ag-row[data-agent="${ids.old}"] .ag-pill`, { hasText: 'Unused' })).toBeVisible();
  await expect(detail.locator(`.ag-row[data-agent="${ids.fresh}"] .ag-pill`, { hasText: 'Unused' })).toHaveCount(0);
  await detail.locator(`.ag-row[data-agent="${ids.old}"]`).click();
  await expect(detail.locator('.ag-stale')).toContainText('Not used since');
  await detail.locator('[data-act=revoke-stale]').click();
  await page.locator('.ag-modal [data-act=revoke]').click();
  await expect.poll(() => page.evaluate(id => fakeAgents.agents.has(id), ids.old)).toBe(false);
});

test('renaming: Cancel and Escape send nothing, a refresh never redraws over the typed name', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  const agentId = await page.evaluate(async () => {
    const a = await fakeAgents.addAgent({ name: 'AI agent', status: 'active' });
    a.client = 'constructor'; // an odd client name shows as is
    await Agents.pin({ id: a.id, public_key: a.public_key });
    return a.id;
  });
  await openAgent(page, agentId);
  const detail = page.locator('#agents-detail');
  await expect(detail.locator('.ag-head .ag-t2')).toContainText('via constructor');
  const patches = () => page.evaluate(() => fakeAgents.calls.filter(c => c.startsWith('PATCH')).length);

  await openMenuItem(page, 'Rename');
  await detail.locator('.ag-rename').fill('Nope');
  await detail.getByRole('button', { name: 'Cancel' }).click();
  await expect(detail.locator('.ag-name .ag-t1')).toHaveText('AI agent');
  await openMenuItem(page, 'Rename');
  await detail.locator('.ag-rename').fill('Nope either');
  await detail.locator('.ag-rename').press('Escape');
  await expect(detail.locator('.ag-name .ag-t1')).toHaveText('AI agent');
  expect(await patches()).toBe(0);

  // A refresh with news (a new request) while typing: the field stays.
  await openMenuItem(page, 'Rename');
  await detail.locator('.ag-rename').fill('Half typed');
  await page.evaluate(async id => { fakeAgents.addRequest(id, { query: 'github' }); await renderAgentsPanel(await Agents.list()); }, agentId);
  await expect(detail.locator('.ag-rename')).toHaveValue('Half typed');
  expect(await patches()).toBe(0);
});

test("an account's sheet changes what the agent can use, or removes it", async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  const agentId = await page.evaluate(async () => {
    const a = await fakeAgents.addAgent({ name: 'Claude Code', status: 'active' });
    await Agents.pin(a);
    for (const item of await Agents.vaultItems(await VaultKeys.getKey())) await Agents.grant(a, item, { scope: { kind: 'login' } });
    return a.id;
  });
  await openAgent(page, agentId);
  const detail = page.locator('#agents-detail');
  const row = detail.locator('.ag-row[data-item]', { hasText: 'GitHub' });
  await expect(row).toContainText('Username, password & 2FA · until you revoke');
  await row.click();
  const sheet = sheetOf(page);
  await expect(sheet.locator('input.ag-scope[value=login]')).toBeChecked();
  await sheet.locator('input.ag-scope[value="2fa"]').check();
  await sheet.locator('.ag-ask').check();
  await sheet.getByRole('button', { name: 'Save' }).click();
  await expect(row).toContainText('2FA code only');
  await expect(row.locator('.ag-pill')).toHaveText('Asks every time');
  const gh = await itemId(page, 'GitHub');
  expect((await page.evaluate(({ a, i }) => fakeAgents.openGrant(a, i), { a: agentId, i: gh })).fields).toEqual([]);

  // Escape closes the sheet without saving; Remove access takes it away.
  await row.click();
  await page.keyboard.press('Escape');
  await expect(sheetOf(page)).toHaveCount(0);
  await detail.locator('.ag-row[data-item]', { hasText: 'Bank' }).click();
  await sheetOf(page).getByRole('button', { name: 'Remove access' }).click();
  await expect(detail.locator('.ag-row[data-item]', { hasText: 'Bank' })).toHaveCount(0);
  expect(await page.evaluate(a => [...fakeAgents.agents.get(a).grants.keys()], agentId)).toEqual([gh]);
});

test('a login can let the agent use "Sign in with Google"', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  const agentId = await page.evaluate(async () => {
    const a = await fakeAgents.addAgent({ name: 'Claude Code', status: 'active' });
    await Agents.pin(a);
    const gh = (await Agents.vaultItems(await VaultKeys.getKey())).find(i => i.title === 'GitHub');
    await Agents.grant(a, gh, { scope: { kind: 'login' } });
    return a.id;
  });
  await openAgent(page, agentId);
  const detail = page.locator('#agents-detail');
  const row = detail.locator('.ag-row[data-item]', { hasText: 'GitHub' });
  await row.click();
  let sheet = sheetOf(page);
  await expect(sheet.locator('.ag-sso-p[value=google]')).toBeVisible();
  await sheet.locator('.ag-sso-p[value=google]').check();
  await sheet.getByRole('button', { name: 'Save' }).click();
  await expect(row).toContainText('· or with Google');
  const gh = await itemId(page, 'GitHub');
  expect(await page.evaluate(({ a, i }) => fakeAgents.agents.get(a).grants.get(i).scope, { a: agentId, i: gh })).toEqual({ kind: 'login', sso: ['google'] });
  // Only for a whole sign-in: the 2FA code alone drops it.
  await row.click();
  sheet = sheetOf(page);
  await expect(sheet.locator('.ag-sso-p[value=google]')).toBeChecked();
  await sheet.locator('input.ag-scope[value="2fa"]').check();
  await expect(sheet.locator('.ag-sso')).toBeHidden();
  await sheet.getByRole('button', { name: 'Save' }).click();
  await expect(row).toContainText('2FA code only');
  expect(await page.evaluate(({ a, i }) => fakeAgents.agents.get(a).grants.get(i).scope, { a: agentId, i: gh })).toEqual({ kind: '2fa' });
});

test('add multiple accounts after searching, with separate scopes and visible provider controls', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  const agentId = await page.evaluate(async () => {
    const a = await fakeAgents.addAgent({ name: 'Claude Code', status: 'active' });
    await Agents.pin(a);
    return a.id;
  });
  await openAgent(page, agentId);
  await page.locator('#agents-detail').getByRole('button', { name: 'Add account' }).click();
  const sheet = sheetOf(page);
  const find = sheet.getByRole('textbox', { name: 'Search the vault' });
  await find.fill('Bank');
  await sheet.locator('.ag-pick button', { hasText: 'Bank' }).click();
  const google = sheet.locator('.ag-sso-p[value=google]');
  await expect(google).toBeVisible();
  await expect(google).not.toBeChecked();
  await google.check();
  await find.fill('GitHub');
  await sheet.locator('.ag-pick button', { hasText: 'GitHub' }).click();
  await sheet.getByRole('button', { name: 'Review 2 accounts' }).click();
  await expect(sheet.locator('.ag-batch-account summary', { hasText: 'Bank' })).toContainText('or with Google');
  const github = sheet.locator('.ag-batch-account').filter({ has: page.locator('summary > b', { hasText: /^GitHub$/ }) });
  await github.locator(':scope > summary').click();
  await expect(github.locator('.ag-sso-p[value=google]')).not.toBeChecked();
  await github.locator('input.ag-scope[value="2fa"]').check();
  await sheet.getByRole('button', { name: 'Allow 2 accounts' }).click();
  await expect(sheet).toHaveCount(0);
  const bank = await itemId(page, 'Bank'), gh = await itemId(page, 'GitHub');
  expect(await page.evaluate(({ a, bank, gh }) => [fakeAgents.agents.get(a).grants.get(bank).scope, fakeAgents.agents.get(a).grants.get(gh).scope], { a: agentId, bank, gh }))
    .toEqual([{ kind: 'login', sso: ['google'] }, { kind: '2fa' }]);
});

test('a partially failed batch keeps only the accounts left to add', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  const agentId = await page.evaluate(async () => {
    const a = await fakeAgents.addAgent({ name: 'Claude Code', status: 'active' });
    await Agents.pin(a);
    const real = Agents.grant;
    window.grantCalls = [];
    Agents.grant = async (agent, item, opts) => {
      window.grantCalls.push(item.title);
      if (item.title === 'GitHub' && window.grantCalls.length === 2) throw new Error('Try again');
      return real(agent, item, opts);
    };
    return a.id;
  });
  await openAgent(page, agentId);
  await page.locator('#agents-detail').getByRole('button', { name: 'Add account' }).click();
  const sheet = sheetOf(page);
  for (const title of ['Bank', 'GitHub']) await sheet.locator('.ag-pick button', { hasText: title }).click();
  await sheet.getByRole('button', { name: 'Review 2 accounts' }).click();
  await sheet.getByRole('button', { name: 'Allow 2 accounts' }).click();
  await expect(sheet.getByRole('status')).toContainText('1 account added · 1 remaining');
  await expect(sheet.locator('.ag-err')).toContainText('GitHub: Try again');
  await sheet.getByRole('button', { name: 'Allow 1 account' }).click();
  await expect(sheet).toHaveCount(0);
  expect(await page.evaluate(() => window.grantCalls)).toEqual(['Bank', 'GitHub', 'GitHub']);
});

test('revoking an agent asks first: Cancel keeps it, Revoke agent removes it', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  const agentId = await page.evaluate(async () => {
    const a = await fakeAgents.addAgent({ name: 'Claude Code', status: 'active' });
    await Agents.pin(a);
    return a.id;
  });
  await openAgent(page, agentId);
  await openMenuItem(page, 'Revoke agent…');
  const dialog = page.getByRole('alertdialog');
  await expect(dialog).toContainText('Revoke Claude Code?');
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog).toHaveCount(0);
  expect(await page.evaluate(() => fakeAgents.agents.size)).toBe(1);
  await openMenuItem(page, 'Revoke agent…');
  await page.getByRole('alertdialog').getByRole('button', { name: 'Revoke agent' }).click();
  await expect(page.locator('#agents-detail')).toContainText('Let your AI agents sign in, safely');
  expect(await page.evaluate(() => fakeAgents.agents.size)).toBe(0);
});

test('a use of an "ask every time" account is answered in its Requests row', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  await page.evaluate(async () => {
    const a = await fakeAgents.addAgent({ name: 'Claude Code', status: 'active' });
    await Agents.pin(a);
    const item = (await Agents.vaultItems(await VaultKeys.getKey())).find(i => i.title === 'GitHub');
    await Agents.grant(a, item, { scope: { kind: 'login' }, askEveryTime: true });
    fakeAgents.addRequest(a.id, { item_id: item.id, tool: 'run' });
    fakeAgents.addRequest(a.id, { query: 'bank' });
  });
  await page.click('#nav-agents');
  await expect(page.locator('#agents-detail .ag-banner')).toContainText('2 things are waiting for you');
  await expect(page.locator('#agents-detail .ag-banner')).toContainText('1 account request and 1 use to approve');
  await page.locator('#agents-detail .ag-banner').getByRole('button', { name: 'Review' }).click();
  const row = page.locator('#agents-detail .ag-row[data-req]');
  await expect(row).toContainText('Claude Code asks to use GitHub now');
  await row.getByRole('button', { name: 'Allow once' }).click();
  await expect(waitingCount(page)).toHaveText('1');
  const statuses = await page.evaluate(() => [...fakeAgents.requests.values()].map(r => r.status));
  expect(statuses).toEqual(['allowed', 'pending']);
  await expect(page.locator('#agents-detail .ag-row[data-kind=request]')).toContainText('Claude Code asks to use bank');
});

test("the bell's Review opens the only thing waiting", async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  await page.evaluate(async () => {
    const a = await fakeAgents.addAgent({ name: 'Claude Code', status: 'active' });
    await Agents.pin(a);
    fakeAgents.addRequest(a.id, { query: 'bank' });
  });
  await page.evaluate(() => renderNotices({ invites: [], notices: [], agents: { pending: 0, requests: 1 } }));
  await page.click('#btn-notices');
  await page.locator('#notices-menu .notice-btn', { hasText: 'Review' }).click();
  await expect(page.locator('#agents-detail')).toContainText('Claude Code asks to use bank');
});

test('with two agents, Activity shows every use and filters by agent', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  const ids = await page.evaluate(async () => {
    const a = await fakeAgents.addAgent({ name: 'Claude Code', status: 'active' });
    const b = await fakeAgents.addAgent({ name: 'Cursor', status: 'active' });
    for (const x of [a, b]) await Agents.pin(x);
    fakeAgents.addUse(a.id, { detail: 'from claude' });
    fakeAgents.addUse(b.id, { detail: 'from cursor' });
    return { a: a.id, b: b.id };
  });
  await page.click('#nav-agents');
  await page.click('.ag-tab[data-tab=activity]');
  const detail = page.locator('#agents-detail');
  await expect(detail.locator('.ag-log')).toHaveCount(2);
  await expect(detail.locator('.ag-log', { hasText: 'from cursor' })).toContainText('Cursor');
  await detail.locator('.ag-filter', { hasText: 'Claude Code' }).click();
  await expect(detail.locator(`.ag-activity[data-agent="${ids.a}"] .ag-log`)).toHaveCount(1);
  await expect(detail.locator('.ag-log')).toContainText('from claude');
  await expect(detail.locator('.ag-filter[aria-pressed=true]')).toHaveText('Claude Code');
  // How long it's kept on the user's plan (the server says).
  await expect(detail.locator('.ag-retention')).toHaveCount(0);
  await page.evaluate(() => { fakeAgents.activityDays = 7; });
  await page.evaluate(() => renderAgentsPanel());
  await expect(detail.locator('.ag-retention')).toHaveText('Activity is kept 7 days on your plan.');
  // A plan change reaches an idle tab with the next refresh (the server's answer differs).
  await page.evaluate(() => { fakeAgents.activityDays = 90; });
  await expect(detail.locator('.ag-retention')).toHaveText('Activity is kept 90 days on your plan.', { timeout: 20_000 });
});

test('opened from the page card, the popup goes straight to what waits', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  await page.evaluate(() => chrome.storage.session.set({ agentsOpen: Date.now() }));
  await page.reload();
  await expect(page.locator('#agents-panel')).toBeVisible();
  expect(await page.evaluate(async () => (await chrome.storage.session.get('agentsOpen')).agentsOpen)).toBeUndefined();
  await page.evaluate(() => { SupabaseAuth.getSession = async () => ({ user: { id: 'user-me' } }); });
  await installFakeAgents(page);
  await page.evaluate(async () => {
    const a = await fakeAgents.addAgent({ name: 'Claude Code', status: 'active' });
    await Agents.pin(a);
    fakeAgents.addRequest(a.id, { query: 'bank' });
    await renderAgentsPanel();
  });
  await expect(page.locator('#agents-detail')).toContainText('Claude Code asks to use bank');
});

test('opened from the page card on a locked vault: a slow unlock still lands on Agents', async ({ context, extensionId }) => {
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/popup.html`);
  await page.evaluate(() => Promise.all([chrome.storage.local.clear(), chrome.storage.session.clear()]));
  await seedLocked(page, { accounts: [], userPlan: 'personal' });
  await page.evaluate(() => chrome.storage.session.set({ agentsOpen: Date.now() }));
  await page.reload();
  await expect(page.locator('#lock-overlay')).not.toHaveClass(/hidden/);
  // Read (and cleared) while the lock screen waits.
  await expect.poll(() => page.evaluate(async () => (await chrome.storage.session.get('agentsOpen')).agentsOpen ?? null)).toBeNull();
  // Long after the marker's 30 s.
  await page.evaluate(() => { const now = Date.now; Date.now = () => now() + 120_000; });
  await page.fill('#lock-password', TEST_PASSWORD);
  await page.click('#lock-login-btn');
  await expect(page.locator('#agents-panel')).toBeVisible();
});

test('a failed save keeps the scopes the account can\'t have disabled', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  const agentId = await page.evaluate(async () => {
    const a = await fakeAgents.addAgent({ name: 'Claude Code', status: 'active' });
    await Agents.pin(a);
    const bank = (await Agents.vaultItems(await VaultKeys.getKey())).find(i => i.title === 'Bank');
    await Agents.grant(a, bank, { scope: { kind: 'login' } });
    return a.id;
  });
  await openAgent(page, agentId);
  await page.locator('#agents-detail .ag-row[data-item]', { hasText: 'Bank' }).click();
  const sheet = sheetOf(page);
  await expect(sheet.locator('input.ag-scope[value="2fa"]')).toBeDisabled(); // Bank has no 2FA code
  await page.evaluate(() => { Agents.grant = async () => { throw new Error('Network down'); }; });
  await sheet.getByRole('button', { name: 'Save' }).click();
  await expect(sheet.locator('.ag-err')).toContainText('Network down');
  await expect(sheet.locator('input.ag-scope[value="2fa"]')).toBeDisabled();
  await expect(sheet.locator('input.ag-scope[value=login]')).toBeEnabled();
  await expect(sheet.getByRole('button', { name: 'Save' })).toBeEnabled();
});

test('sheets and dialogs take the focus, keep it, and give it back on close', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  const agentId = await page.evaluate(async () => {
    const a = await fakeAgents.addAgent({ name: 'Claude Code', status: 'active' });
    await Agents.pin(a);
    const gh = (await Agents.vaultItems(await VaultKeys.getKey())).find(i => i.title === 'GitHub');
    await Agents.grant(a, gh, { scope: { kind: 'login' } });
    return a.id;
  });
  await openAgent(page, agentId);
  const row = page.locator('#agents-detail .ag-row[data-item]', { hasText: 'GitHub' });
  await row.focus();
  await page.keyboard.press('Enter');
  const sheet = sheetOf(page);
  await expect(sheet.locator('input.ag-scope[value=login]')).toBeFocused();
  const inSheet = () => page.evaluate(() => !!document.activeElement?.closest('#agents-layer .ag-sheet'));
  for (let i = 0; i < 25; i++) {
    await page.keyboard.press(i % 3 ? 'Tab' : 'Shift+Tab');
    expect(await inSheet()).toBe(true);
  }
  await page.keyboard.press('Escape');
  await expect(sheet).toHaveCount(0);
  await expect(row).toBeFocused();

  // The ⋯ menu → the revoke dialog → Cancel: back on the ⋯ button.
  const menu = page.locator('#agents-detail [data-act=menu]');
  await menu.focus();
  await page.keyboard.press('Enter');
  await page.getByRole('menuitem', { name: 'Revoke agent…' }).click();
  const dialog = page.getByRole('alertdialog');
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused();
  for (let i = 0; i < 5; i++) {
    await page.keyboard.press('Tab');
    expect(await page.evaluate(() => !!document.activeElement?.closest('#agents-layer .ag-modal'))).toBe(true);
  }
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(menu).toBeFocused();
});

test('a login with recovery codes: "Everything to sign in" includes them, scopeSummary names them', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  // Add a login with a recovery code custom field.
  const rcAccount = {
    name: 'Acme',
    email: 'me@acme.io',
    password: 'acme-pass',
    secret: TEST_SECRET,
    urls: 'acme.io',
    customFields: [{ id: 'rc-1', label: 'Recovery Code 1', kind: 'hidden', format: 'recovery-code', value: 'ABCD-EFGH' }],
  };
  await writeAccounts(page, [...ACCOUNTS, rcAccount]);
  await page.evaluate(async () => reloadFromVault(await VaultKeys.getKey()));

  // scopeSummary names recovery codes for a login scope.
  const summary = await page.evaluate(async () => {
    const item = (await Agents.vaultItems(await VaultKeys.getKey())).find(i => i.title === 'Acme');
    return Agents.scopeSummary(item, { kind: 'login' });
  });
  expect(summary).toContain('recovery codes');

  // Grant via programmatic API and verify the copy holds the RC.
  const agentId = await page.evaluate(async () => {
    const a = await fakeAgents.addAgent({ name: 'Claude Code', status: 'active' });
    await Agents.pin(a);
    return a.id;
  });
  const copy = await page.evaluate(async ({ a }) => {
    const key = await VaultKeys.getKey();
    const item = (await Agents.vaultItems(key)).find(i => i.title === 'Acme');
    await Agents.grant(fakeAgents.agents.get(a), item, { scope: { kind: 'login' } });
    return fakeAgents.openGrant(a, item.id);
  }, { a: agentId });
  expect(copy.fields.some(f => f.format === 'recovery-code' && f.value === 'ABCD-EFGH')).toBe(true);

  // The agent row shows the scopeSummary text in its subtitle.
  await openAgent(page, agentId);
  const row = page.locator('#agents-detail .ag-row[data-item]', { hasText: 'Acme' });
  await expect(row).toContainText('recovery codes');
});

test('"Choose fields" groups recovery codes as a single checkbox; unchecking excludes them all', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  const rcAccount = {
    name: 'Acme',
    email: 'me@acme.io',
    password: 'acme-pass',
    urls: 'acme.io',
    customFields: [
      { id: 'rc-1', label: 'Code 1', kind: 'hidden', format: 'recovery-code', value: 'code-one' },
      { id: 'rc-2', label: 'Code 2', kind: 'hidden', format: 'recovery-code', value: 'code-two' },
    ],
  };
  await writeAccounts(page, [...ACCOUNTS, rcAccount]);
  await page.evaluate(async () => reloadFromVault(await VaultKeys.getKey()));

  // Grant via programmatic API: scope fields with both rc keys and username.
  const agentId = await page.evaluate(async () => {
    const a = await fakeAgents.addAgent({ name: 'Claude Code', status: 'active' });
    await Agents.pin(a);
    const item = (await Agents.vaultItems(await VaultKeys.getKey())).find(i => i.title === 'Acme');
    await Agents.grant(a, item, { scope: { kind: 'fields', parts: ['f:username', 'f:rc-1', 'f:rc-2'] } });
    return a.id;
  });

  // Verify the copy has both rc values.
  const copy = await page.evaluate(async ({ a }) => {
    const item = (await Agents.vaultItems(await VaultKeys.getKey())).find(i => i.title === 'Acme');
    return fakeAgents.openGrant(a, item.id);
  }, { a: agentId });
  const rcValues = copy.fields.filter(f => f.format === 'recovery-code').map(f => f.value);
  expect(rcValues).toContain('code-one');
  expect(rcValues).toContain('code-two');

  // Force a fresh render so _agentsItems includes the rc fields.
  await page.evaluate(async () => { await renderAgentsPanel(); });
  // The grant sheet shows the "Recovery codes" group checkbox (checked = both approved).
  await openAgent(page, agentId);
  const detail = page.locator('#agents-detail');
  // Click the row to open the sheet, then verify the rc-group checkbox.
  await detail.locator('.ag-row[data-item]', { hasText: 'Acme' }).click();
  const sheet = sheetOf(page);
  await expect(sheet).toBeVisible();
  await expect(sheet.locator('.ag-fields .ag-rc-group')).toHaveCount(1);
  await expect(sheet.locator('.ag-fields label', { hasText: 'Recovery codes' })).toHaveCount(1);
  await expect(sheet.locator('.ag-fields .ag-rc-group')).toBeChecked();

  // Uncheck and save: rc codes are excluded from the copy.
  await sheet.locator('.ag-rc-group').uncheck();
  await sheet.getByRole('button', { name: 'Save' }).click();
  await expect(sheetOf(page)).toHaveCount(0);
  const copy2 = await page.evaluate(async ({ a }) => {
    const item = (await Agents.vaultItems(await VaultKeys.getKey())).find(i => i.title === 'Acme');
    return fakeAgents.openGrant(a, item.id);
  }, { a: agentId });
  expect(copy2.fields.filter(f => f.format === 'recovery-code')).toHaveLength(0);
});

test('wallet secrets and security answers are excluded from agent copies; recovery codes and plain fields are not', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  const result = await page.evaluate(async () => {
    // A login with a security answer, a recovery code, and a plain custom field.
    const login = {
      id: crypto.randomUUID(),
      type: 'login', title: 'Secure Bank', urls: ['bank.io'], tags: [], notes: '',
      updatedAt: new Date().toISOString(), totp: null,
      fields: [
        { id: 'username', label: 'Username', kind: 'text', value: 'me' },
        { id: 'q1', label: 'City of birth', kind: 'hidden', format: 'question', custom: true, value: 'Rosario' },
        { id: 'rc1', label: 'Recovery code', kind: 'hidden', format: 'recovery-code', custom: true, value: 'code-x' },
        { id: 'custno', label: 'Customer no.', kind: 'text', custom: true, value: '77' },
      ],
    };
    // A wallet with a seed phrase (wallet secret) and an address (allowed).
    const walletItem = Vault.newItem('wallet', { title: 'My Wallet' });
    walletItem.id = crypto.randomUUID();
    walletItem.fields.forEach(f => { if (f.format === 'bip39') f.value = 'word '.repeat(12).trim(); });
    // Build field-scope parts for each item that includes every field id.
    const loginAllParts = login.fields.map(f => `f:${f.id}`);
    const walletAllParts = VaultShares.parts(walletItem).map(p => p.key);
    const loginCopy = Agents.copyOf(login, { kind: 'fields', parts: loginAllParts });
    const walletCopy = Agents.copyOf(walletItem, { kind: 'fields', parts: walletAllParts });
    return {
      loginFieldIds: loginCopy.fields.map(f => f.id),
      walletFieldIds: walletCopy.fields.map(f => f.id),
      walletHasSecret: walletAllParts.some(k => {
        const p = VaultShares.parts(walletItem).find(x => x.key === k);
        return p?.walletSecret;
      }),
    };
  });
  // Security answer dropped, recovery code kept, plain field kept.
  expect(result.loginFieldIds).not.toContain('q1');     // security answer excluded
  expect(result.loginFieldIds).toContain('rc1');        // recovery code included
  expect(result.loginFieldIds).toContain('custno');     // plain custom field included
  expect(result.loginFieldIds).toContain('username');   // username included
  // Wallet: wallet secrets dropped by copyOf even when explicitly requested.
  expect(result.walletHasSecret).toBe(true);            // confirms the wallet has secrets
  expect(result.walletFieldIds.every(id => !id.startsWith('seed') && id !== 'passphrase')).toBe(true);
});

test('renewing or saving without touching the rc checkbox does not add a newly added recovery code', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  // Start with one recovery code.
  const rcAccount = {
    name: 'RC Bank',
    email: 'me@rcbank.io',
    password: 'pass',
    urls: 'rcbank.io',
    customFields: [{ id: 'rc-a', label: 'Code A', kind: 'hidden', format: 'recovery-code', value: 'code-aaa' }],
  };
  await writeAccounts(page, [...ACCOUNTS, rcAccount]);
  await page.evaluate(async () => reloadFromVault(await VaultKeys.getKey()));

  const { agentId, rcBankId } = await page.evaluate(async () => {
    const a = await fakeAgents.addAgent({ name: 'Claude Code', status: 'active' });
    await Agents.pin(a);
    const item = (await Agents.vaultItems(await VaultKeys.getKey())).find(i => i.title === 'RC Bank');
    await Agents.grant(a, item, { scope: { kind: 'fields', parts: ['f:username', 'f:rc-a'] } });
    return { agentId: a.id, rcBankId: item.id };
  });

  // Now add a second recovery code to the account (simulates user adding a code later).
  await page.evaluate(async () => {
    const key = await VaultKeys.getKey();
    const accs = await VaultAccounts.load(key);
    const known = new Set(accs.map(a => a._id));
    const updated = accs.map(a => a.name === 'RC Bank'
      ? { ...a, customFields: [...(a.customFields || []), { id: 'rc-b', label: 'Code B', kind: 'hidden', format: 'recovery-code', value: 'code-bbb' }] }
      : a);
    await VaultAccounts.save(updated, key, known);
    await reloadFromVault(key);
  });

  // Open the sheet and save without touching the rc checkbox (just re-save as-is).
  await openAgent(page, agentId);
  const detail = page.locator('#agents-detail');
  await detail.locator('.ag-row[data-item]', { hasText: 'RC Bank' }).click();
  const sheet = sheetOf(page);
  // The rc checkbox should be indeterminate (rc-a approved, rc-b not yet).
  const rcCheckbox = sheet.locator('.ag-rc-group');
  await expect(rcCheckbox).toHaveCount(1);
  const isIndeterminate = await rcCheckbox.evaluate(el => el.indeterminate);
  expect(isIndeterminate).toBe(true);
  // Save without touching it.
  await sheet.getByRole('button', { name: 'Save' }).click();
  await expect(sheetOf(page)).toHaveCount(0);

  // The grant should still only have rc-a, not rc-b.
  const copy = await page.evaluate(({ a, id }) => fakeAgents.openGrant(a, id), { a: agentId, id: rcBankId });
  const rcFieldIds = copy.fields.filter(f => f.format === 'recovery-code').map(f => f.id);
  expect(rcFieldIds).toContain('rc-a');
  expect(rcFieldIds).not.toContain('rc-b');
});

// ── Grants allowed on another device ─────────────────────────────────────
// This device encrypts only to agents whose code was checked here, and only
// what was allowed here. A grant another device allowed is adopted in one
// flow (code, then "Allow here" with its scope), never on its own.

// An active agent with a grant written on "another device": this device has
// no pin, no approval and no receipt for it.
async function fromAnotherDevice(page, { title = 'GitHub', scope = { kind: 'login' }, name = 'Claude Code' } = {}) {
  return page.evaluate(async ({ title, scope, name }) => {
    const a = await fakeAgents.addAgent({ name, status: 'active' });
    await Agents.pin(a);
    const item = (await Agents.vaultItems(await VaultKeys.getKey())).find(i => i.title === title);
    const g = await Agents.grant(a, item, { scope });
    await chrome.storage.local.remove(['agentPins', 'agentsApproved', 'agentsPublished']);
    return { agent: a.id, item: item.id, revision: g.revision, code: await Agents.code(a.public_key) };
  }, { title, scope, name });
}

test('add site on a device that never checked the agent: check its code, allow the login here, then add the site', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  const ids = await fromAnotherDevice(page, { title: 'Bank', scope: { kind: 'login', sso: ['github'] } });
  const req = await page.evaluate(({ agent, item, revision }) => {
    const r = fakeAgents.addRequest(agent, { item_id: item, tool: 'add_site', query: 'app.bankmail.example', reason: 'Statements' });
    Object.assign(r, { site_from: 'bank.example', site_base_revision: revision, site_expires_at: new Date(Date.now() + 8 * 60e3).toISOString() });
    return r.id;
  }, ids);
  await page.click('#nav-agents');
  await page.click('.ag-tab[data-tab=requests]');
  // Listed although the agent isn't checked here, with what it needs first.
  const row = page.locator(`#agents-detail .ag-row[data-id="${req}"]`);
  await expect(row).toContainText('Allow here first');
  await row.click();
  const detail = page.locator('#agents-detail');
  const box = detail.locator('.ag-adopt-site');
  const addSite = detail.getByRole('button', { name: 'Add site', exact: true });
  await expect(box).toContainText(/Answer before it ends: \d min left/);
  await expect(box.locator('.code')).toHaveText(ids.code);
  await expect(box.locator('.ag-adopt-row')).toContainText('Username & password · or with GitHub');
  await expect(box.getByRole('button', { name: 'Allow Bank here' })).toBeDisabled();
  await expect(addSite).toBeDisabled();
  await box.getByRole('button', { name: 'Codes match' }).click();
  await expect(detail.locator('.ag-adopt-site .code')).toHaveCount(0);
  await expect(addSite).toBeDisabled();
  await detail.getByRole('button', { name: 'Allow Bank here' }).click();
  await expect(detail.locator('.ag-adopt-site')).toHaveCount(0);
  // Recorded with the scope the server lists, nothing published yet: the
  // copy stays the one the sign-in opened, even through a copy sync.
  const mid = await page.evaluate(async ({ agent, item }) => {
    const written = await Agents.syncCopies(await VaultKeys.getKey());
    const { agentsApproved } = await chrome.storage.local.get('agentsApproved');
    return { written, approved: agentsApproved[`${agent}:${item}`], revision: fakeAgents.agents.get(agent).grants.get(item).revision };
  }, ids);
  expect(mid).toEqual({ written: 0, approved: { kind: 'login', sso: ['github'] }, revision: ids.revision });
  await expect(addSite).toBeEnabled();
  await addSite.click();
  await expect.poll(() => page.evaluate(r => fakeAgents.requests.get(r).status, req)).toBe('allowed');
  const after = await page.evaluate(async ({ agent, item }) => [
    (await Agents.vaultItems(await VaultKeys.getKey())).find(i => i.id === item).urls, (await fakeAgents.openGrant(agent, item)).urls,
  ], ids);
  expect(after).toEqual(Array(2).fill(['bank.example', 'app.bankmail.example']));
});

test("an agent's page adopts another device's grant with its own scope, only after its code and a click", async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  const ids = await fromAnotherDevice(page, { scope: { kind: '2fa' } });
  // Nothing happens on its own: a copy sync leaves it as the other device wrote it.
  expect(await page.evaluate(async () => Agents.syncCopies(await VaultKeys.getKey()))).toBe(0);
  await openAgent(page, ids.agent);
  const detail = page.locator('#agents-detail');
  const box = detail.locator('.ag-adopt');
  await expect(box).toContainText('Approved on another device');
  await expect(detail.locator('.ag-row[data-item]')).toContainText('Not allowed here');
  const allowHere = box.getByRole('button', { name: 'Allow GitHub here' });
  await expect(box.locator('.ag-adopt-row')).toContainText('2FA code only');
  await expect(allowHere).toBeDisabled();
  await box.getByRole('button', { name: 'Codes match' }).click();
  await expect(detail.getByRole('button', { name: 'Allow GitHub here' })).toBeEnabled();
  expect(await page.evaluate(a => fakeAgents.agents.get(a).grants.size && [...fakeAgents.agents.get(a).grants.values()][0].revision, ids.agent)).toBe(ids.revision);
  await detail.getByRole('button', { name: 'Allow GitHub here' }).click();
  await expect(detail.locator('.ag-adopt')).toHaveCount(0);
  await expect(detail.locator('.ag-row[data-item]')).not.toContainText('Not allowed here');
  const out = await page.evaluate(async ({ agent, item }) => {
    const { agentsApproved } = await chrome.storage.local.get('agentsApproved');
    const g = fakeAgents.agents.get(agent).grants.get(item);
    return { approved: agentsApproved[`${agent}:${item}`], scope: g.scope, revision: g.revision, copy: await fakeAgents.openGrant(agent, item) };
  }, ids);
  // The 2FA code only: never widened to the sign-in.
  expect(out.approved).toEqual({ kind: '2fa' });
  expect(out.scope).toEqual({ kind: '2fa' });
  expect(out.revision).toBeGreaterThan(ids.revision);
  expect(out.copy.fields).toEqual([]);
  expect(out.copy.totp.secret).toBe(TEST_SECRET);
});

test('editing a login another device allowed says the agent has an older copy; allowing it here publishes the new one', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  const ids = await fromAnotherDevice(page);
  await page.click('#nav-settings');
  await page.locator('#accounts-list .acc-row, #accounts-list .lc-row', { hasText: 'GitHub' }).first().click();
  await page.fill('#acc-detail .acc-password', 'edited-on-b');
  await page.click('#btn-save-all');
  const note = page.locator('#acc-detail .ag-outdated-note');
  await expect(note).toContainText('Claude Code uses an older copy of GitHub: allow it on this device to update it.');
  // This device didn't publish it: the agent still has the old password.
  const pw = () => page.evaluate(async ({ agent, item }) => (await fakeAgents.openGrant(agent, item)).fields.find(f => f.id === 'password').value, ids);
  expect(await pw()).toBe('gh-pass');
  // The editor says it too.
  await page.locator('#accounts-list .acc-row, #accounts-list .lc-row', { hasText: 'GitHub' }).first().click();
  await expect(page.locator('#acc-detail .ag-editor .ag-elsewhere')).toContainText('Claude Code uses an older copy of this login');
  await page.click('#nav-settings');
  await expect(note).toHaveCount(0);
  // Back to the notice: a new save shows it again, and leads to the agent.
  await page.locator('#accounts-list .acc-row, #accounts-list .lc-row', { hasText: 'GitHub' }).first().click();
  await page.fill('#acc-detail .acc-password', 'edited-on-b-2');
  await page.click('#btn-save-all');
  await note.getByRole('button', { name: 'Allow here…' }).click();
  const detail = page.locator('#agents-detail');
  await expect(detail.locator('.ag-adopt-row', { hasText: 'GitHub' })).toContainText('Copy out of date');
  await detail.getByRole('button', { name: 'Codes match' }).click();
  await detail.getByRole('button', { name: 'Allow GitHub here' }).click();
  await expect(detail.locator('.ag-adopt')).toHaveCount(0);
  expect(await pw()).toBe('edited-on-b-2');
});

test('a login edited here that only this device allowed is re-sent as before, with no notice', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  const ids = await page.evaluate(async () => {
    const a = await fakeAgents.addAgent({ status: 'active' });
    await Agents.pin(a);
    const item = (await Agents.vaultItems(await VaultKeys.getKey())).find(i => i.title === 'GitHub');
    await Agents.grant(a, item, { scope: { kind: 'login' } });
    return { agent: a.id, item: item.id };
  });
  await page.click('#nav-settings');
  await page.locator('#accounts-list .acc-row, #accounts-list .lc-row', { hasText: 'GitHub' }).first().click();
  await page.fill('#acc-detail .acc-password', 'edited-here');
  await page.click('#btn-save-all');
  await expect.poll(() => page.evaluate(async ({ agent, item }) => (await fakeAgents.openGrant(agent, item)).fields.find(f => f.id === 'password').value, ids)).toBe('edited-here');
  await expect(page.locator('#acc-detail .ag-outdated-note')).toHaveCount(0);
});

test('asking to use an account and asking to add a site to one have their own titles and icons', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  await page.evaluate(async () => {
    const a = await fakeAgents.addAgent({ name: 'Codex', status: 'active' });
    await Agents.pin(a);
    const item = (await Agents.vaultItems(await VaultKeys.getKey())).find(i => i.title === 'Bank');
    const g = await Agents.grant(a, item, { scope: { kind: 'login' } });
    fakeAgents.addRequest(a.id, { query: 'Bank', reason: 'Statements' });
    Object.assign(fakeAgents.addRequest(a.id, { item_id: item.id, tool: 'add_site', query: 'app.bank.example', reason: 'Statements' }),
      { site_from: 'bank.example', site_base_revision: g.revision });
  });
  await page.click('#nav-agents');
  await page.click('.ag-tab[data-tab=requests]');
  const use = page.locator('#agents-detail .ag-row[data-type=use]');
  const site = page.locator('#agents-detail .ag-row[data-type=site]');
  await expect(use.locator('.ag-t1')).toHaveText('Codex asks to use Bank');
  await expect(use.locator('.ag-req-av')).toHaveAttribute('data-ico', 'use');
  await expect(site.locator('.ag-t1')).toHaveText('Codex asks to add app.bank.example to Bank');
  await expect(site.locator('.ag-req-av')).toHaveAttribute('data-ico', 'site');
  await use.click();
  await expect(page.locator('#agents-detail .ag-head .ag-t1')).toHaveText('Codex asks to use Bank');
  await expect(page.locator('#agents-detail .ag-head .ag-req-av')).toHaveAttribute('data-ico', 'use');
  await page.click('.ag-tab[data-tab=requests]');
  await site.click();
  await expect(page.locator('#agents-detail .ag-head .ag-t1')).toHaveText('Codex asks to add app.bank.example to Bank');
  await expect(page.locator('#agents-detail .ag-head .ag-req-av')).toHaveAttribute('data-ico', 'site');
});

test('"Sign in with Google" is never offered on the Google login itself, and one saved there is dropped when published', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  await writeAccounts(page, [...ACCOUNTS, { name: 'Google', email: 'me@gmail.com', password: 'g-pass', urls: 'accounts.google.com' }]);
  const ids = await page.evaluate(async () => {
    await reloadFromVault(await VaultKeys.getKey());
    const a = await fakeAgents.addAgent({ status: 'active' });
    await Agents.pin(a);
    const items = await Agents.vaultItems(await VaultKeys.getKey());
    const google = items.find(i => i.title === 'Google');
    // Saved by an older version.
    await Agents.grant(a, google, { scope: { kind: 'login', sso: ['google', 'github'] }, keepScope: true });
    return { agent: a.id, google: google.id, choices: [Agents.ssoChoices(google), Agents.ssoChoices(items.find(i => i.title === 'Bank'))] };
  });
  expect(ids.choices).toEqual([['github'], ['google', 'github']]);
  // Publishing again drops it (GitHub stays: another provider).
  await page.evaluate(async () => {
    const key = await VaultKeys.getKey();
    const items = await Agents.vaultItems(key);
    const g = items.find(i => i.title === 'Google');
    Vault.getField(g, 'password').value = 'g-pass-2';
    await VaultStore.save([{ ...g, updatedAt: new Date().toISOString() }], key);
    await Agents.syncCopies(key);
  });
  expect(await page.evaluate(({ agent, google }) => fakeAgents.agents.get(agent).grants.get(google).scope, ids)).toEqual({ kind: 'login', sso: ['github'] });
  // The permissions form: GitHub only, on its account sheet and in a request.
  await openAgent(page, ids.agent);
  await page.locator('#agents-detail .ag-row[data-item]', { hasText: 'Google' }).click();
  const providers = sheetOf(page).locator('.ag-sso-p');
  await expect(providers).toHaveCount(1);
  await expect(providers).toHaveValue('github');
  await page.keyboard.press('Escape');
  await page.evaluate(a => fakeAgents.addRequest(a, { query: 'google', reason: 'r' }), ids.agent);
  await page.click('.ag-tab[data-tab=requests]');
  await page.locator('#agents-detail .ag-row[data-kind=request]').click();
  await page.locator('#agents-detail .ag-pick button', { hasText: 'Google' }).click();
  await expect(page.locator('#agents-detail .ag-sso-p')).toHaveCount(1);
  await page.locator('#agents-detail .ag-search').fill('Bank');
  await page.locator('#agents-detail .ag-pick button', { hasText: 'Bank' }).click();
  await expect(page.locator('#agents-detail .ag-sso-p')).toHaveCount(2);
});

test("a grant's label says whether the login has a password, and follows it", async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  const out = await page.evaluate(async () => {
    const key = await VaultKeys.getKey();
    const a = await fakeAgents.addAgent({ status: 'active' });
    await Agents.pin(a);
    const gh = (await Agents.vaultItems(key)).find(i => i.title === 'GitHub');
    // 2FA only: the copy has no password, the label still says one is saved.
    await Agents.grant(a, gh, { scope: { kind: '2fa' } });
    const before = await fakeAgents.openLabel(a.id, gh.id);
    const unchanged = await Agents.syncCopies(key);
    Vault.getField(gh, 'password').value = '';
    await VaultStore.save([{ ...gh, updatedAt: new Date().toISOString() }], key);
    const written = await Agents.syncCopies(key);
    const after = await fakeAgents.openLabel(a.id, gh.id);
    return { before: before.hasPassword, unchanged, written, after: after.hasPassword, copy: (await fakeAgents.openGrant(a.id, gh.id)).fields };
  });
  expect(out).toEqual({ before: true, unchanged: 0, written: 1, after: false, copy: [] });
});

test('a request waiting while a sheet is open is counted at once, and an older list never replaces a newer one', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  const agentId = await page.evaluate(async () => {
    const a = await fakeAgents.addAgent({ status: 'active' });
    await Agents.pin(a);
    return a.id;
  });
  await openAgent(page, agentId);
  await page.locator('#agents-detail').getByRole('button', { name: 'Add account' }).click();
  await expect(sheetOf(page)).toHaveCount(1);
  await page.evaluate(a => fakeAgents.addRequest(a, { query: 'bank', reason: 'r' }), agentId);
  await page.evaluate(() => refreshAgentsView());
  await expect(waitingCount(page)).toHaveText('1');
  await expect(page.locator('#nav-agents-dot')).toBeVisible();
  await expect(sheetOf(page)).toHaveCount(1); // the sheet stays
  await page.keyboard.press('Escape');
  // Two redraws: the first one's list (from before a second request) comes last.
  const shown = await page.evaluate(async a => {
    const list = Agents.list;
    let release, asked;
    const old = await list();
    const called = new Promise(r => { asked = r; });
    Agents.list = () => { Agents.list = list; asked(); return new Promise(r => { release = () => r(old); }); };
    const first = renderAgentsPanel();
    await called;
    fakeAgents.addRequest(a, { query: 'github', reason: 'r' });
    _agentsSel = { kind: 'requests' };
    await renderAgentsPanel();
    release();
    await first;
    return document.querySelectorAll('#agents-detail .ag-row[data-kind=request]').length;
  }, agentId);
  expect(shown).toBe(2);
});

test('an account the server lists twice for one agent is never offered to adopt, and adopting it or adding a site to it is refused', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  const ids = await fromAnotherDevice(page, { title: 'Bank', scope: { kind: 'fields', parts: ['f:username'] } });
  // The same login again, with its whole sign-in.
  await page.evaluate(({ agent, item, revision }) => fakeAgents.extraGrants.set(agent,
    [{ item_id: item, scope: { kind: 'login' }, expires_at: null, ask_every_time: false, commands: [], revision }]), ids);
  await openAgent(page, ids.agent);
  const detail = page.locator('#agents-detail');
  await detail.locator('.ag-adopt').getByRole('button', { name: 'Codes match' }).click();
  const rows = detail.locator('.ag-adopt-row');
  await expect(rows).toHaveCount(2);
  await expect(rows.locator('.ag-dup')).toHaveCount(2);
  await expect(rows.first().locator('.ag-dup')).toContainText('lists Bank twice for Claude Code');
  await expect(detail.locator('.ag-adopt [data-act=adopt]')).toHaveCount(0);
  const out = await page.evaluate(async ({ agent, item, revision }) => {
    const key = await VaultKeys.getKey();
    const a = (await Agents.list()).agents.find(x => x.id === agent);
    const login = (await Agents.vaultItems(key)).find(i => i.id === item);
    const adopted = await Agents.adopt(a, a.grants[0], login, { publish: false }).then(() => null, e => e.message);
    // Approved here anyway (an older version): adding a site still refuses.
    await chrome.storage.local.set({ agentsApproved: { [`${agent}:${item}`]: { kind: 'fields', parts: ['f:username'] } } });
    // Nor does a copy sync write either of them.
    const written = await Agents.syncCopies(key);
    const r = Object.assign(fakeAgents.addRequest(agent, { item_id: item, tool: 'add_site', query: 'app.bankmail.example', reason: 'r' }),
      { site_from: 'bank.example', site_base_revision: revision });
    const added = await Agents.addSite(a, r).then(() => null, e => e.message);
    return { adopted, added, written, urls: (await Agents.vaultItems(key)).find(i => i.id === item).urls, revision: fakeAgents.agents.get(agent).grants.get(item).revision };
  }, ids);
  expect(out.written).toBe(0);
  expect(out.adopted).toMatch(/lists this account twice/);
  expect(out.added).toMatch(/lists this account twice/);
  expect(out.urls).toEqual(['bank.example']);
  expect(out.revision).toBe(ids.revision);
});

test('"Allow here" adopts the grant its row showed, even if the list changes before the click', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  const ids = await fromAnotherDevice(page, { scope: { kind: '2fa' } });
  await openAgent(page, ids.agent);
  const detail = page.locator('#agents-detail');
  await detail.locator('.ag-adopt').getByRole('button', { name: 'Codes match' }).click();
  const allow = detail.getByRole('button', { name: 'Allow GitHub here' });
  await expect(allow).toBeEnabled();
  await expect(detail.locator('.ag-adopt-row')).toContainText('2FA code only');
  await page.waitForTimeout(500); // every redraw done
  // The list the view holds now says something else for that item; then the click.
  await page.evaluate(a => {
    const ag = agentById(a);
    ag.grants[0] = { ...ag.grants[0], scope: { kind: 'login' } };
    document.querySelector('#agents-detail .ag-adopt [data-act=adopt]').click();
  }, ids.agent);
  await expect(detail.locator('.ag-adopt')).toHaveCount(0);
  const out = await page.evaluate(async ({ agent, item }) => ({
    approved: (await chrome.storage.local.get('agentsApproved')).agentsApproved[`${agent}:${item}`],
    scope: fakeAgents.agents.get(agent).grants.get(item).scope,
  }), ids);
  expect(out).toEqual({ approved: { kind: '2fa' }, scope: { kind: '2fa' } });
});

// Shared logins (a collection's item, a teammate's share) saved here, that
// an agent holds through another device's approval.
async function sharedFromAnotherDevice(page) {
  const s = await seedShared(page);
  const ids = await page.evaluate(async s => {
    const { collectionsList, sharesWithMe } = await chrome.storage.local.get(['collectionsList', 'sharesWithMe']);
    collectionsList.collections[0].role = 'edit';
    sharesWithMe.shares[0].role = 'edit';
    await chrome.storage.local.set({ collectionsList, sharesWithMe });
    const a = await fakeAgents.addAgent({ status: 'active' });
    await Agents.pin(a);
    const items = await Agents.vaultItems(await VaultKeys.getKey());
    for (const id of [s.colItem, s.share]) await Agents.grant(a, items.find(i => i.id === id), { scope: { kind: 'login' } });
    await chrome.storage.local.remove(['agentPins', 'agentsApproved', 'agentsPublished']);
    // The server accepts the writes.
    const api = CloudSync.api;
    CloudSync.api = async (path, opts) => (opts?.method === 'PUT' && /^\/(collections|shares)\//.test(path)
      ? { status: 200, ok: true, json: async () => ({ revision: 9 }) } : api(path, opts));
    return { agent: a.id };
  }, s);
  await page.click('#nav-settings');
  return { ...s, ...ids };
}

const sharedPassword = (page, agent, item) => page.evaluate(async ({ agent, item }) =>
  (await fakeAgents.openGrant(agent, item)).fields.find(f => f.id === 'password').value, { agent, item });

for (const kind of ['collection', 'share']) {
  test(`a shared login (${kind}) edited here that another device allowed: the notice, then allowing it publishes the new copy`, async ({ context, extensionId }) => {
    const page = await setup(context, extensionId);
    const s = await sharedFromAnotherDevice(page);
    const [itemId, title] = kind === 'collection' ? [s.colItem, 'Ops console'] : [s.share, 'Acme admin'];
    await page.evaluate(async ({ s, kind, itemId }) => {
      const item = structuredClone((await Agents.vaultItems(await VaultKeys.getKey())).find(i => i.id === itemId));
      delete item._shared; delete item._sharedBy;
      item.fields.find(f => f.id === 'password').value = 'edited-on-b';
      let entry;
      if (kind === 'collection') {
        const c = { id: s.cid, key: s.ck, name: 'Ops', role: 'edit' };
        collections = [c];
        entry = sharedEntryOf({ collection: c, item, revision: 5 });
      } else {
        entry = sharedEntryOf({ share: { id: s.share, revision: 1, role: 'edit', whole: true, owner: { email: 'ana@acme.io' } }, item });
      }
      await saveSharedEntry(entry);
    }, { s, kind, itemId });
    const note = page.locator('#acc-detail .ag-outdated-note');
    await expect(note).toContainText(`Claude Code uses an older copy of ${title}: allow it on this device to update it.`);
    expect(await sharedPassword(page, s.agent, itemId)).not.toBe('edited-on-b');
    await note.getByRole('button', { name: 'Allow here…' }).click();
    const detail = page.locator('#agents-detail');
    await detail.locator('.ag-adopt').getByRole('button', { name: 'Codes match' }).click();
    await detail.getByRole('button', { name: `Allow ${title} here` }).click();
    await expect(detail.locator('.ag-adopt-row', { hasText: title })).toHaveCount(0);
    expect(await sharedPassword(page, s.agent, itemId)).toBe('edited-on-b');
  });
}

test('two refreshes answered in reverse order: the later one asked for stays on screen', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  const agentId = await page.evaluate(async () => {
    const a = await fakeAgents.addAgent({ status: 'active' });
    await Agents.pin(a);
    return a.id;
  });
  await page.click('#nav-agents');
  await page.click('.ag-tab[data-tab=requests]');
  await expect(page.locator('#agents-detail')).toContainText('Nothing is waiting for you');
  const rows = await page.evaluate(async a => {
    const list = Agents.list;
    const old = await list();
    fakeAgents.addRequest(a, { query: 'bank', reason: 'r' });
    const fresh = await list();
    const answers = [];
    Agents.list = () => new Promise(r => answers.push(r));
    const first = refreshAgentsView();
    const second = refreshAgentsView();
    await new Promise(r => setTimeout(r, 0));
    Agents.list = list;
    answers[1](fresh); // the newer list first
    await second;
    answers[0](old);   // then the older one
    await first;
    return document.querySelectorAll('#agents-detail .ag-row[data-kind=request]').length;
  }, agentId);
  expect(rows).toBe(1);
  // Under an open sheet, the count follows the newer list too.
  await page.click('.ag-tab[data-tab=agents]');
  await openAgent(page, agentId);
  await page.locator('#agents-detail').getByRole('button', { name: 'Add account' }).click();
  await expect(sheetOf(page)).toHaveCount(1);
  const count = await page.evaluate(async a => {
    const list = Agents.list;
    // From before any request (not the list on screen, which has one).
    const old = { ...await list(), requests: [] };
    fakeAgents.addRequest(a, { query: 'github', reason: 'r' });
    const fresh = await list();
    const answers = [];
    Agents.list = () => new Promise(r => answers.push(r));
    const first = refreshAgentsView();
    const second = refreshAgentsView();
    await new Promise(r => setTimeout(r, 0));
    Agents.list = list;
    answers[1](fresh);
    await second;
    answers[0](old);
    await first;
    return document.querySelector('.ag-tab[data-tab=requests] .ag-count')?.textContent;
  }, agentId);
  expect(count).toBe('2');
});

test('a login listed twice for one agent: neither row lets anything be published or approved, only removed', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  const ids = await page.evaluate(async () => {
    const a = await fakeAgents.addAgent({ status: 'active' });
    await Agents.pin(a);
    const bank = (await Agents.vaultItems(await VaultKeys.getKey())).find(i => i.title === 'Bank');
    const g = await Agents.grant(a, bank, { scope: { kind: 'fields', parts: ['f:username'] } });
    fakeAgents.extraGrants.set(a.id, [{ item_id: bank.id, scope: { kind: 'login' }, expires_at: null, ask_every_time: false, commands: [], revision: g.revision }]);
    fakeAgents.calls.length = 0;
    return { agent: a.id, item: bank.id, revision: g.revision, approved: (await chrome.storage.local.get('agentsApproved')).agentsApproved };
  });
  await openAgent(page, ids.agent);
  const detail = page.locator('#agents-detail');
  const rows = detail.locator('.ag-row[data-item]');
  await expect(rows).toHaveCount(2);
  for (const i of [0, 1]) {
    await rows.nth(i).click();
    const sheet = sheetOf(page);
    await expect(sheet.locator('.ag-dup')).toContainText('lists Bank twice for Claude Code');
    await expect(sheet.locator('.ag-grant')).toHaveCount(0);
    await expect(sheet.locator('[data-act=save]')).toHaveCount(0);
    await expect(sheet.getByRole('button', { name: 'Remove access' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(sheet).toHaveCount(0);
  }
  // A request for it: nothing to allow either.
  await page.evaluate(a => fakeAgents.addRequest(a, { query: 'bank', reason: 'r' }), ids.agent);
  await page.click('.ag-tab[data-tab=requests]');
  await page.locator('#agents-detail .ag-row[data-kind=request]').click();
  await page.locator('#agents-detail .ag-pick button', { hasText: 'Bank' }).click();
  await expect(detail.locator('.ag-grant .ag-dup')).toContainText('lists Bank twice');
  await expect(detail.locator('[data-act=allow]')).toBeDisabled();
  // Nor through Agents.grant.
  const out = await page.evaluate(async ({ agent, item }) => {
    const a = (await Agents.list()).agents.find(x => x.id === agent);
    const bank = (await Agents.vaultItems(await VaultKeys.getKey())).find(i => i.id === item);
    const err = await Agents.grant(a, bank, { scope: { kind: 'login' } }).then(() => null, e => e.message);
    return {
      err, writes: fakeAgents.calls.filter(c => c.startsWith('PUT ')),
      approved: (await chrome.storage.local.get('agentsApproved')).agentsApproved,
      revision: fakeAgents.agents.get(agent).grants.get(item).revision,
    };
  }, ids);
  expect(out.err).toMatch(/lists this account twice/);
  expect(out.writes).toEqual([]);
  expect(out.approved).toEqual(ids.approved);
  expect(out.revision).toBe(ids.revision);
});

test("each account row opens the grant it shows, even if the list changes before the click", async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  const agentId = await page.evaluate(async () => {
    const a = await fakeAgents.addAgent({ status: 'active' });
    await Agents.pin(a);
    const items = await Agents.vaultItems(await VaultKeys.getKey());
    await Agents.grant(a, items.find(i => i.title === 'GitHub'), { scope: { kind: '2fa' } });
    await Agents.grant(a, items.find(i => i.title === 'Bank'), { scope: { kind: 'login' } });
    return a.id;
  });
  await openAgent(page, agentId);
  await expect(page.locator('#agents-detail .ag-row[data-item]', { hasText: 'GitHub' })).toContainText('2FA code only');
  await page.waitForTimeout(500); // every redraw done
  await page.evaluate(a => {
    const ag = agentById(a);
    const i = ag.grants.findIndex(g => g.scope.kind === '2fa');
    ag.grants[i] = { ...ag.grants[i], scope: { kind: 'login' } };
    [...document.querySelectorAll('#agents-detail .ag-row[data-item]')].find(r => r.textContent.includes('GitHub')).click();
  }, agentId);
  await expect(sheetOf(page).locator('input.ag-scope[value="2fa"]')).toBeChecked();
});

test('a scope this version does not know is never offered, adopted or encrypted to', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  const ids = await fromAnotherDevice(page, { scope: { kind: '2fa' } });
  // The server lists another kind, with the parts it would want.
  const bad = { kind: 'x', parts: ['f:username', 'f:password', 'totp'] };
  await page.evaluate(({ agent, item, bad }) => { fakeAgents.agents.get(agent).grants.get(item).scope = bad; fakeAgents.calls.length = 0; }, { ...ids, bad });
  await openAgent(page, ids.agent);
  const detail = page.locator('#agents-detail');
  await detail.locator('.ag-adopt').getByRole('button', { name: 'Codes match' }).click();
  const row = detail.locator('.ag-adopt-row', { hasText: 'GitHub' });
  await expect(row.locator('.ag-bad-scope')).toContainText("doesn't recognize what this access to GitHub allows");
  await expect(row).toContainText('Unknown permissions');
  await expect(row.locator('[data-act=adopt]')).toHaveCount(0);
  const out = await page.evaluate(async ({ agent, item }) => {
    const key = await VaultKeys.getKey();
    const a = (await Agents.list()).agents.find(x => x.id === agent);
    const gh = (await Agents.vaultItems(key)).find(i => i.id === item);
    const g = a.grants[0];
    const tries = [
      await Agents.adopt(a, g, gh).then(() => null, e => e.message),
      await Agents.adopt(a, g, gh, { publish: false }).then(() => null, e => e.message),
      await Agents.grant(a, gh, { scope: g.scope }).then(() => null, e => e.message),
      // Each rule: parts only with fields, sso only with login and known providers.
      ...await Promise.all([{ kind: 'x' }, { kind: 'login', parts: ['f:password'] }, { kind: '2fa', sso: ['google'] }, { kind: 'login', sso: ['okta'] }, { kind: 'fields', parts: [1] }, { kind: 'fields' }]
        .map(scope => Agents.grant(a, gh, { scope }).then(() => null, e => e.message))),
    ];
    return { tries, parts: Agents.partsOf(g.scope, gh), writes: fakeAgents.calls.filter(c => c.startsWith('PUT ')), approved: (await chrome.storage.local.get('agentsApproved')).agentsApproved };
  }, ids);
  expect(out.tries).toHaveLength(9);
  for (const t of out.tries) expect(t).toMatch(/doesn't recognize what this access allows/);
  expect(out.parts).toEqual([]);
  expect(out.writes).toEqual([]);
  expect(out.approved).toBeUndefined();
});

test('adding a site after allowing an out-of-date copy here says the agent may have to sign in again', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  const ids = await fromAnotherDevice(page, { title: 'Bank' });
  await page.evaluate(async ({ agent, item, revision }) => {
    // Edited after the other device wrote the agent's copy.
    await new Promise(r => setTimeout(r, 20));
    await VaultAccounts.changeItem(item, await VaultKeys.getKey(), it => ({ ...it, title: 'Bank (main)', updatedAt: new Date().toISOString() }));
    Object.assign(fakeAgents.addRequest(agent, { item_id: item, tool: 'add_site', query: 'app.bankmail.example', reason: 'r' }),
      { site_from: 'bank.example', site_base_revision: revision });
    await reloadFromVault(await VaultKeys.getKey());
  }, ids);
  await page.click('#nav-agents');
  await page.click('.ag-tab[data-tab=requests]');
  await page.locator('#agents-detail .ag-row[data-type=site]').click();
  const detail = page.locator('#agents-detail');
  await expect(detail.locator('.ag-adopt-row')).toContainText('Copy out of date');
  await detail.getByRole('button', { name: 'Codes match' }).click();
  await detail.getByRole('button', { name: 'Allow Bank (main) here' }).click();
  await expect(detail.locator('.ag-adopt')).toHaveCount(0);
  await expect(detail.locator('.ag-site-stale')).toContainText('may have to sign in again');
  // The popup closed and opened again between the two steps: still said.
  const state = await page.evaluate(() => fakeAgents.dump());
  await page.close();
  const again = await context.newPage();
  await again.goto(`chrome-extension://${extensionId}/popup.html`);
  await waitForVault(again);
  await again.evaluate(() => { SupabaseAuth.getSession = async () => ({ user: { id: 'user-me' } }); });
  await installFakeAgents(again);
  await again.evaluate(async st => { fakeAgents.load(st); await reloadFromVault(await VaultKeys.getKey()); }, state);
  await again.click('#nav-agents');
  await again.click('.ag-tab[data-tab=requests]');
  await again.locator('#agents-detail .ag-row[data-type=site]').click();
  const shown = again.locator('#agents-detail');
  await expect(shown.locator('.ag-site-stale')).toContainText('may have to sign in again');
  // A note from another revision of the grant isn't this one's.
  const moved = async by => again.evaluate(async by => {
    const { agentsAdoptedStale: all } = await chrome.storage.session.get('agentsAdoptedStale');
    for (const e of Object.values(all)) e.revision += by;
    await chrome.storage.session.set({ agentsAdoptedStale: all });
    await renderAgentsPanel();
  }, by);
  await moved(1);
  await expect(shown.locator('.ag-site-facts .ag-fact').first()).toBeVisible();
  await expect(shown.locator('.ag-site-stale')).toHaveCount(0);
  await moved(-1);
  await expect(shown.locator('.ag-site-stale')).toHaveCount(1);
  await shown.getByRole('button', { name: 'Add site', exact: true }).click();
  await expect.poll(() => again.evaluate(() => [...fakeAgents.requests.values()][0].status)).toBe('allowed');
  // The request is over: its note goes with it.
  await expect.poll(() => again.evaluate(async () => Object.keys((await chrome.storage.session.get('agentsAdoptedStale')).agentsAdoptedStale || {}).length)).toBe(0);
});

test('a save here names the agents holding the login through another device, even when the clocks say otherwise', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  const ids = await fromAnotherDevice(page);
  // The server's clock runs ahead: its grant looks newer than the edit.
  await page.evaluate(({ agent, item }) => { fakeAgents.agents.get(agent).grants.get(item).updated_at = new Date(Date.now() + 3600e3).toISOString(); }, ids);
  await page.click('#nav-settings');
  await page.locator('#accounts-list .acc-row, #accounts-list .lc-row', { hasText: 'GitHub' }).first().click();
  await page.fill('#acc-detail .acc-password', 'edited-on-b');
  await page.click('#btn-save-all');
  await expect(page.locator('#acc-detail .ag-outdated-note')).toContainText('Claude Code uses an older copy of GitHub');
});

test('an agent that only tried says so and links to its Activity, not to how to set it up', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  const id = await page.evaluate(async () => {
    const a = await fakeAgents.addAgent({ name: 'Claude Code', status: 'active' });
    await Agents.pin(a);
    fakeAgents.addUse(a.id, { action: 'login_attempt', detail: 'app.example · the user denied it' });
    return a.id;
  });
  await page.click('#nav-agents');
  await openAgent(page, id);
  const detail = page.locator('#agents-detail');
  await expect(detail.locator('.ag-hint')).toContainText('Not used yet');
  await expect(detail.locator('[data-act=setup]')).toHaveCount(0);
  await detail.locator('[data-act=tried]').click();
  await expect(detail.locator('.ag-log')).toContainText('Didn’t start a sign-in');
});

test('an agent that only tried long ago is still told apart, past the latest 50 of all agents', async ({ context, extensionId }) => {
  const page = await setup(context, extensionId);
  const id = await page.evaluate(async () => {
    const a = await fakeAgents.addAgent({ name: 'Claude Code', status: 'active' });
    const busy = await fakeAgents.addAgent({ name: 'Codex', status: 'active' });
    await Agents.pin(a);
    fakeAgents.addUse(a.id, { action: 'login_attempt', detail: 'app.example · the user denied it' });
    for (let i = 0; i < 50; i++) fakeAgents.addUse(busy.id, { detail: 'psql' });
    return a.id;
  });
  await page.click('#nav-agents');
  await openAgent(page, id);
  const hint = page.locator('#agents-detail .ag-hint');
  await expect(hint).toContainText('It tried');
  await expect(hint.locator('[data-act=tried]')).toBeVisible();
});
