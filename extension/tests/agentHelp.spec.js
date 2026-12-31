import { test, expect, seedUnlocked } from './fixtures.js';

// Sign-ins only the user can unblock: Agents → Requests → "Needs your help"
// (loginActivity.js), counted on the bell and the toolbar badge.

const SITE = 'http://localhost:8765/test';
const card = page => page.locator('#otpilot-agents-notice');
const ago = ms => new Date(Date.now() - ms).toISOString();
const HOUR = 3600e3;

// The rules, on the stored cases.
test('a case appears, is updated, not duplicated, resolved, dismissed and expires after 24 h', async ({ context, extensionId }) => {
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/popup.html`);
  const got = await page.evaluate(async () => {
    await chrome.storage.local.remove('agentHelp');
    const now = Date.now(), HOUR = 3600e3;
    const iso = t => new Date(t).toISOString();
    const fail = (t, why, item = 'i1') => ({ agent_id: 'a1', item_id: item, action: 'login_attempt', detail: `x.example · ${why}`, created_at: iso(t) });
    const ok = (t, item = 'i1') => ({ agent_id: 'a1', item_id: item, action: 'browser_login', detail: 'x.example', created_at: iso(t) });
    let uses = [];
    const grants = ['i1', 'i2', 'i3', 'i4', 'i5', 'i6'].map(item_id => ({ item_id }));
    const run = async (add, extra = {}, at = now) => {
      uses = [...add, ...uses];
      return (await LoginActivity.sync({ agents: [{ id: 'a1', grants }], requests: [], activity: uses, ...extra }, 'me', at))
        .map(c => [c.item_id, c.why, c.id]);
    };
    const out = {};
    out.appears = await run([fail(now - 3 * HOUR, 'bot check')]);
    // A newer attempt updates it; one that passes on its own leaves it.
    out.updated = await run([fail(now - 2 * HOUR, 'the site said the password is wrong')]);
    out.transient = await run([fail(now - HOUR, 'the site didn\'t answer in time'), fail(now - HOUR, 'cancelled before it finished')]);
    // It stays once the latest uses no longer list it.
    uses = [];
    out.kept = await run([]);
    out.pending = await run([], { requests: [{ agent_id: 'a1', item_id: 'i1' }] });
    out.otherPending = await run([], { requests: [{ agent_id: 'a1', item_id: 'i2' }] });
    await LoginActivity.dismiss('me', JSON.stringify(['a1', 'i1']));
    out.dismissed = await run([]);
    out.again = await run([fail(now - 1000, 'bot check')]);
    // Dismissing what was seen leaves an attempt made since.
    await LoginActivity.dismiss('me', JSON.stringify(['a1', 'i1']), now - 5000);
    out.unseen = await run([]);
    // Access removed (or the login deleted): gone, also once it's back.
    out.removed = await run([], { agents: [{ id: 'a1', grants: [] }] });
    out.back = await run([]);
    await LoginActivity.sync({ agents: [], requests: [], activity: [] }, 'me');
    uses = [];
    out.again2 = await run([fail(now - 900, 'bot check')]);
    out.resolved = await run([ok(now)]);
    // An older list can't bring a resolved case back.
    uses = [];
    out.stale = await run([fail(now - 1000, 'bot check')]);
    uses = [];
    out.other = await run([fail(now - 23 * HOUR, 'bot check', 'i3'), ok(now - 23.5 * HOUR, 'i3')]);
    out.expired = await run([], {}, now + 2 * HOUR);
    uses = [];
    out.old = await run([fail(now - 25 * HOUR, 'bot check', 'i4')]);
    out.noItem = await run([fail(now, 'bot check', null)]);
    uses = [];
    await run([fail(now, 'bot check', 'i5')]);
    out.revoked = await run([], { agents: [] });
    await run([fail(now + 1000, 'bot check', 'i6')]);
    out.otherAccount = (await LoginActivity.sync(null, 'someone-else')).length;
    return out;
  });
  const id = (why, item = 'i1') => [item, why, expect.any(String)];
  expect(got.appears).toEqual([id('bot check')]);
  expect(got.updated).toEqual([['i1', 'the site said the password is wrong', got.appears[0][2]]]);
  expect(got.transient).toEqual(got.updated);
  expect(got.kept).toEqual(got.updated);
  expect(got.pending).toEqual([]);
  expect(got.otherPending).toEqual(got.updated);
  expect(got.dismissed).toEqual([]);
  expect(got.again).toEqual([id('bot check')]);
  expect(got.again[0][2]).not.toBe(got.appears[0][2]);
  expect(got.unseen).toEqual(got.again);
  expect(got.removed).toEqual([]);
  expect(got.back).toEqual([]);
  expect(got.again2).toEqual([id('bot check')]);
  expect(got.resolved).toEqual([]);
  expect(got.stale).toEqual([]);
  expect(got.other).toEqual([id('bot check', 'i3')]);
  expect(got.expired).toEqual([]);
  expect(got.old).toEqual([]);
  expect(got.noItem).toEqual([]);
  expect(got.revoked).toEqual([]);
  expect(got.otherAccount).toBe(0);
});

test('uses that left the latest 50 are read from each agent, in a bounded number of requests', async ({ context, extensionId }) => {
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/popup.html`);
  const got = await page.evaluate(async () => {
    await chrome.storage.local.remove('agentHelp');
    const now = Date.now(), iso = t => new Date(t).toISOString();
    const stuck = (t, item = 'i1') => ({ item_id: item, action: 'login_attempt', detail: 'x.example · bot check', created_at: iso(t) });
    const agent = id => ({ id, grants: [{ item_id: 'i1' }, { item_id: 'i2' }] });
    const fifty = (t = now) => Array.from({ length: 50 }, () => ({ agent_id: 'a1', item_id: 'i9', action: 'run', detail: 'psql', created_at: iso(t) }));
    let calls = 0, items = [];
    Agents.activity = async () => { calls++; return { items, more: false }; };
    const run = async (agents, activity) => { calls = 0; return { n: (await LoginActivity.sync({ agents, requests: [], activity }, 'me')).length, calls }; };
    const out = {};
    // Never seen: a failure already pushed out (Chrome was closed).
    items = [{ id: 1, ...stuck(now - 60e3) }];
    out.found = await run([agent('a1')], fifty());
    out.read = await run([agent('a1')], fifty());
    // A sign-in that worked, pushed out too.
    items = [{ id: 2, item_id: 'i1', action: 'browser_login', created_at: iso(now + 1000) }];
    out.resolved = await run([agent('a1')], fifty(now + 2000));
    // Endless activity: ten requests at most.
    await chrome.storage.local.remove('agentHelp');
    Agents.activity = async () => { calls++; return { items: [{ id: calls, ...stuck(now - 1000, 'i2') }], more: true }; };
    out.capped = await run(Array.from({ length: 15 }, (_, i) => agent(`a${i}`)), fifty());
    return out;
  });
  expect(got.found).toEqual({ n: 1, calls: 1 });
  expect(got.read).toEqual({ n: 1, calls: 0 });
  expect(got.resolved).toEqual({ n: 0, calls: 1 });
  expect(got.capped.calls).toBe(10);
});

test('two agents on one login, a denied site, another account and sign-out', async ({ context, extensionId }) => {
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/popup.html`);
  const got = await page.evaluate(async () => {
    await chrome.storage.local.remove('agentHelp');
    const now = Date.now(), iso = t => new Date(t).toISOString();
    const fail = (agent_id, t, why) => ({ agent_id, item_id: 'i1', action: 'login_attempt', detail: `x.example · ${why}`, created_at: iso(t) });
    const agents = ['a1', 'a2'].map(id => ({ id, grants: [{ item_id: 'i1' }] }));
    const run = async (user, activity) => (await LoginActivity.sync({ agents, requests: [], activity }, user)).map(c => c.agent_id);
    const out = {};
    const two = [fail('a1', now - 2000, 'bot check'), fail('a2', now - 3000, 'bot check')];
    out.two = await run('me', two);
    await LoginActivity.dismiss('me', JSON.stringify(['a1', 'i1']), now - 2000);
    out.other = await run('you', [fail('a1', now - 1000, 'bot check')]);
    // Back: what was dismissed stays dismissed.
    out.back = await run('me', two);
    await LoginActivity.siteDenied('me', { agent_id: 'a2', item_id: 'i1', created_at: iso(now - 1000) });
    out.denied = await run('me', [fail('a2', now - 500, 'sign-in ended on an uncovered host'), ...two]);
    out.later = await run('me', [fail('a2', now, 'sign-in ended on an uncovered host'), ...two]);
    out.signedOut = await run(null, two);
    return out;
  });
  expect(got).toEqual({ two: ['a1', 'a2'], other: ['a1'], back: ['a2'], denied: [], later: ['a2'], signedOut: [] });
});

// The popup's own startup is over: it chooses the view, and the seeded
// account is in the vault.
async function ready(page) {
  await expect(page.locator('#lock-overlay')).toBeHidden();
  await expect.poll(() => page.evaluate(async () => (await Agents.vaultItems(await VaultKeys.getKey())).map(i => i.title))).toContain('Acme Bank');
  await page.waitForTimeout(800);
}

async function worker(context, extensionId, agents) {
  const setup = await context.newPage();
  await setup.goto(`chrome-extension://${extensionId}/popup.html`);
  await setup.evaluate(() => Promise.all([chrome.storage.local.clear(), chrome.storage.session.clear()]));
  await seedUnlocked(setup, { accounts: [] });
  await setup.close();
  let [sw] = context.serviceWorkers();
  if (!sw) sw = await context.waitForEvent('serviceworker');
  await sw.evaluate(a => {
    globalThis.__agents = a;
    const realFetch = globalThis.__realFetch || (globalThis.__realFetch = globalThis.fetch);
    globalThis.fetch = async url => String(url).endsWith('/notifications')
      ? new Response(JSON.stringify({ invites: [], notices: [], agents: { pending: 0, requests: __agents.requests.length } }))
      : realFetch(url);
    SupabaseAuth.getAccessToken = async () => 'token';
    SupabaseAuth.getSession = async () => ({ user: { id: 'fixture-user' } });
    Agents.list = async () => structuredClone(__agents);
    return chrome.storage.session.remove(['agentsCard', 'agentsOpen']);
  }, agents);
  const run = () => sw.evaluate(async () => { await refreshNotices(true); await navigator.locks.request('otpilot-agents-announce', () => {}); });
  const badge = () => sw.evaluate(() => chrome.action.getBadgeText({}));
  return { sw, run, badge };
}

test('the badge counts it without counting a pending request twice; the card names nothing and comes once per case, also late', async ({ context, extensionId }) => {
  // Ten minutes old: the user had no Chrome in front when it happened.
  const use = { agent_id: 'ag1', item_id: 'bank-item', action: 'login_attempt', detail: 'bank.example · the site sent a code by email or SMS', created_at: ago(600e3) };
  const { sw, run, badge } = await worker(context, extensionId, { agents: [{ id: 'ag1', name: 'Secret Bot', status: 'active', grants: [{ item_id: 'bank-item' }] }], requests: [], activity: [use] });
  const site = await context.newPage();
  await site.goto(`${SITE}/blank.html`);
  await site.bringToFront();
  await run();
  await expect(card(site)).toContainText('An AI agent needs your help to sign in.');
  await expect(card(site)).not.toContainText(/Secret Bot|bank|email|SMS/);
  expect(await badge()).toBe('1');
  expect(await sw.evaluate(async () => (await refreshNotices()).agents.help)).toBe(1);
  await card(site).locator('.otpilot-overlay-close').click();
  // The list fails: the last count stays, not one more beside the request.
  await sw.evaluate(() => { globalThis.__list = Agents.list; Agents.list = async () => { throw new Error('offline'); }; });
  await run();
  expect(await badge()).toBe('1');
  await sw.evaluate(() => { Agents.list = __list; });
  // A new attempt, and a browser restart (session storage gone): the same case, no new card.
  await sw.evaluate(() => { __agents.activity.unshift({ ...__agents.activity[0], created_at: new Date().toISOString() }); return chrome.storage.session.clear(); });
  await run();
  await site.waitForTimeout(300);
  await expect(card(site)).toHaveCount(0);
  expect(await badge()).toBe('1');
  // A request already waiting for that login is the one thing counted.
  await sw.evaluate(() => { __agents.requests = [{ id: 'rq1', agent_id: 'ag1', item_id: 'bank-item' }]; });
  await run();
  expect(await badge()).toBe('1');
  await sw.evaluate(() => { __agents.requests = []; __agents.activity.unshift({ ...__agents.activity[0], action: 'browser_login', detail: 'bank.example', created_at: new Date(Date.now() + 1000).toISOString() }); });
  await run();
  expect(await badge()).toBe('');
});

test('Requests lists what needs the user, with the steps and buttons; it stays across popups until dismissed', async ({ context, extensionId }) => {
  const { installFakeAgents } = await import('./fakeAgents.js');
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/popup.html`);
  await page.evaluate(() => Promise.all([chrome.storage.local.clear(), chrome.storage.session.clear()]));
  await seedUnlocked(page, { accounts: [{ name: 'Acme Bank', secret: 'JBSWY3DPEHPK3PXP', urls: 'bank.example' }], userPlan: 'personal', cloudSession: { user: { id: 'user-me' }, access_token: 't', expires_at: 4102444800000 } });
  await page.goto(`chrome-extension://${extensionId}/popup.html`);
  const open = async state => {
    await ready(page);
    await page.evaluate(() => { SupabaseAuth.getSession = async () => ({ user: { id: 'user-me' } }); });
    await installFakeAgents(page);
    const saved = await page.evaluate(async state => {
      if (state) fakeAgents.load(state);
      else {
        const a = await fakeAgents.addAgent({ name: 'Codex' });
        const item = (await Agents.vaultItems(await VaultKeys.getKey())).find(i => i.title === 'Acme Bank');
        await Agents.approve((await Agents.list()).agents[0]);
        await Agents.grant((await Agents.list()).agents[0], item, { scope: { kind: 'login' } });
        fakeAgents.addUse(a.id, { item_id: item.id, action: 'login_attempt', detail: 'bank.example · the site sent a code by email or SMS' });
      }
      await showView('agents');
      _agentsSel = { kind: 'requests' };
      await renderAgentsPanel();
      return fakeAgents.dump();
    }, state);
    return saved;
  };
  const state = await open(null);
  const row = page.locator('.ag-help');
  await expect(row).toHaveCount(1);
  await expect(row).toContainText('Codex couldn’t sign in to Acme Bank');
  await expect(row).toContainText('just now');
  await expect(row).toContainText('open a visible window, I’ll type the code');
  await expect(row).toContainText('Never paste it in the chat');
  await expect(page.locator('.ag-tab[data-tab=requests] .ag-count')).toHaveText('1');
  // And on the bell, with what the background counts.
  await page.evaluate(() => renderNotices({ agents: { pending: 0, requests: 0, help: 1 } }));
  await expect(page.locator('#notices-count')).toHaveText('1');
  await page.locator('#btn-notices').click();
  await expect(page.locator('#notices-menu')).toContainText('An AI agent needs your help to sign in');
  await page.keyboard.press('Escape');

  // Closed and opened again, and with the use gone from the list: still there.
  await page.reload();
  const empty = JSON.stringify({ ...JSON.parse(state), uses: [] });
  await open(empty);
  await expect(row).toHaveCount(1);

  await row.getByRole('button', { name: 'Dismiss' }).click();
  await expect(row).toHaveCount(0);
  await expect(page.locator('#agents-detail')).toContainText('Nothing is waiting for you.');
  await expect(page.locator('.ag-tab[data-tab=requests] .ag-count')).toHaveCount(0);
  await page.reload();
  await open(state);
  await expect(row).toHaveCount(0);
});

test('each case says only what is still missing, with one button', async ({ context, extensionId }) => {
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/popup.html`);
  const got = await page.evaluate(() => {
    const at = Date.now() - 60e3;
    const login = (id, urls, { password = 'p', totp = false, ...more } = {}) => ({
      id, type: 'login', title: id, urls, updatedAt: '2020-01-01T00:00:00Z',
      fields: [{ id: 'username', value: 'ana' }, ...(password ? [{ id: 'password', value: password }] : [])],
      ...(totp ? { totp: { secret: 'JBSWY3DPEHPK3PXP' } } : {}), ...more });
    const app = login('app', ['app.example']);
    const google = login('g', ['accounts.google.com']);
    const google2 = login('g2', ['accounts.google.com']);
    const github = login('gh', ['github.com']);
    const sign = sso => ({ kind: 'login', ...(sso ? { sso } : {}) });
    const g = (item_id, scope = sign(), more = {}) => ({ item_id, scope, here: true, ...more });
    const say = (why, grants, items, { item = 'app', agent = {}, ...c } = {}) => {
      const r = LoginActivity.advise({ why, item_id: item, at, ...c }, { grants, mcp_version: '0.3.24', ...agent }, items);
      return [r.what, r.button?.label || '', r.button?.search || r.button?.itemId || '', r.steps.join(' ')];
    };
    const p = 'stopped at the sign-in provider';
    return {
      mixed: say(p, [g('app')], [login('app', ['app.example', 'accounts.google.com'])]),
      notAllowed: say(p, [g('app')], [app, google]),
      noAccount: say(p, [g('app', sign(['google']))], [app, google]),
      noneSaved: say(p, [g('app', sign(['google']))], [app]),
      blocked: say(p, [g('app', sign(['google'])), g('g', { kind: '2fa' })], [app, google]),
      several: say(p, [g('app', sign(['google'])), g('g'), g('g2')], [app, google, google2]),
      oneOfTwo: say(p, [g('app', sign(['google', 'github'])), g('g')], [app, google, github]),
      asked: say(p, [g('app', sign(['google'])), g('g')], [app, google]),
      fixed: say(p, [g('app', sign(['google'])), g('g')], [app, google], { missing: true }),
      added: say(p, [g('app', sign(['google'])), g('g', sign(), { updated_at: new Date().toISOString() })], [app, google]),
      own: say(p, [g('g')], [google], { item: 'g' }),
      unrelated: say(p, [g('app', sign(['google'])), g('g'), g('x', sign(), { updated_at: new Date().toISOString() })], [app, google]),
      noPassword: say('only the 2FA code allowed', [g('app', { kind: '2fa' })], [login('app', ['app.example'], { password: '' })]),
      notGiven: say('only the 2FA code allowed', [g('app', { kind: '2fa' })], [app]),
      ready: say('only the 2FA code allowed', [g('app')], [app]),
      oldCopy: say('only the 2FA code allowed', [g('app', sign(), { here: false, stale: true })], [app]),
      noTotp: say('no 2FA code allowed', [g('app')], [app]),
      totpNotGiven: say('no 2FA code allowed', [g('app', { kind: 'fields', parts: ['urls', 'f:password'] })], [login('app', ['app.example'], { totp: true })]),
      nothing: say('nothing to sign in with', [g('app')], [login('app', ['app.example'], { password: '' })]),
      locked: say('only the 2FA code allowed', [g('app')], []),
      viewOnly: say('only the 2FA code allowed', [g('app')], [login('app', ['app.example'], { password: '', _shared: { share: 's' }, _viewOnly: true })]),
      viewOnlyUncovered: say('sign-in ended on an uncovered host', [g('app')], [{ ...app, _viewOnly: true }]),
      uncovered: say('sign-in ended on an uncovered host', [g('app')], [app]),
      newWait: say('the site sent a code by email or SMS', [g('app')], [app]),
      oldWait: say('the site sent a code by email or SMS', [g('app')], [app], { agent: { mcp_version: '0.3.19' } }),
    };
  });
  const is = (key, what, button = '', arg = '') => expect(got[key].slice(0, 3)).toEqual([what, button, arg]);
  is('mixed', 'This login mixes the site with Google.', 'Separate…');
  is('notAllowed', 'This login doesn’t allow “Sign in with Google or GitHub” yet.', 'Allow it', 'app');
  is('noAccount', 'This agent doesn’t have your Google account.', 'Give it Google', 'google');
  expect(got.noneSaved[3]).toMatch(/Save your Google login in Vault first/);
  is('blocked', 'This agent may not sign in with your Google account yet.', 'Allow it', 'g');
  is('several', 'This agent has more than one Google account, so OTPilot can’t tell which to use.', 'Review its accounts');
  is('oneOfTwo', 'This agent doesn’t have your GitHub account.', 'Give it GitHub', 'github');
  expect(got.oneOfTwo[3]).toMatch(/signs in with Google instead.*visible window/);
  is('asked', 'Google asked for something only you can do.');
  expect(got.asked[3]).toMatch(/visible window.*up to 3 minutes/);
  is('fixed', 'Ready: ask the agent to try again.');
  is('added', 'Ready: ask the agent to try again.');
  is('own', 'Google asked for something only you can do.');
  is('unrelated', 'Google asked for something only you can do.');
  is('noPassword', 'This login has no password saved.', 'Open in Vault');
  is('notGiven', 'This agent isn’t allowed to use the password.', 'Allow it', 'app');
  is('ready', 'Ready: ask the agent to try again.');
  is('oldCopy', 'This agent still has an older copy of this login.', 'Allow it', 'app');
  is('noTotp', 'This login has no authenticator code saved.', 'Open in Vault');
  is('totpNotGiven', 'This agent isn’t allowed to use the 2FA code.', 'Allow it', 'app');
  is('nothing', 'This login has no password or 2FA code saved.', 'Open in Vault');
  is('locked', 'OTPilot couldn’t finish this sign-in.', 'Open access');
  is('viewOnly', 'This login has no password saved.', 'Open in Vault');
  expect(got.viewOnly[3]).toMatch(/^Ask its owner to save the password/);
  expect(got.viewOnlyUncovered[3]).toMatch(/^Ask its owner to add/);
  expect(got.uncovered[3]).toMatch(/Ask the agent which address it ended on/);
  expect(got.newWait[3]).toMatch(/up to 3 minutes/);
  expect(got.oldWait[3]).not.toMatch(/3 minutes/);
});

// The popup with an agent allowed `scope` on a login, stuck there with `why`.
async function stuckPopup(context, extensionId, { account = {}, why, scope = { kind: 'login' }, name = 'Codex' }) {
  const { installFakeAgents } = await import('./fakeAgents.js');
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/popup.html`);
  await page.evaluate(() => Promise.all([chrome.storage.local.clear(), chrome.storage.session.clear()]));
  await seedUnlocked(page, { accounts: [{ name: 'Acme Bank', secret: 'JBSWY3DPEHPK3PXP', urls: 'bank.example', ...account }], userPlan: 'personal', cloudSession: { user: { id: 'user-me' }, access_token: 't', expires_at: 4102444800000 } });
  await page.goto(`chrome-extension://${extensionId}/popup.html`);
  await ready(page);
  await page.evaluate(() => { SupabaseAuth.getSession = async () => ({ user: { id: 'user-me' } }); });
  await installFakeAgents(page);
  await page.evaluate(async ({ why, scope, name, password }) => {
    // A 1.x account holds no password: set on the item.
    if (password) {
      const key = await VaultKeys.getKey();
      const id = (await Agents.vaultItems(key)).find(i => i.title === 'Acme Bank').id;
      await VaultAccounts.changeItem(id, key, item => { Vault.getField(item, 'password').value = password; return item; });
    }
    const a = await fakeAgents.addAgent({ name });
    const item = (await Agents.vaultItems(await VaultKeys.getKey())).find(i => i.title === 'Acme Bank');
    await Agents.approve((await Agents.list()).agents[0]);
    await Agents.grant((await Agents.list()).agents[0], item, { scope });
    fakeAgents.addUse(a.id, { item_id: item.id, action: 'login_attempt', detail: `bank.example · ${why}` });
  }, { why, scope, name, password: account.password });
  const show = () => page.evaluate(async () => { await showView('agents'); _agentsSel = { kind: 'requests' }; await renderAgentsPanel(); });
  await show();
  return { page, show, row: page.locator('.ag-help') };
}

test('Allow it opens the access with the sign-in picked, and grants nothing until saved', async ({ context, extensionId }) => {
  const { page, show, row } = await stuckPopup(context, extensionId, { account: { password: 'hunter2' }, why: 'only the 2FA code allowed', scope: { kind: '2fa' } });
  await expect(row.locator('.ag-btn')).toHaveCount(1);
  await row.getByRole('button', { name: 'Allow it' }).click();
  const sheet = page.getByRole('dialog', { name: 'Acme Bank' });
  await expect(sheet.locator('input.ag-scope[value=login]')).toBeChecked();
  await expect(sheet.locator('.ag-sso')).toBeVisible();
  for (const box of await sheet.locator('.ag-sso-p').all()) await expect(box).not.toBeChecked();
  await page.keyboard.press('Escape');
  await show();
  await expect(row).toContainText('This agent isn’t allowed to use the password.');
  await row.getByRole('button', { name: 'Allow it' }).click();
  await sheet.getByRole('button', { name: 'Save' }).click();
  await show();
  // The same attempt, sorted out.
  await expect(row).toContainText('Ready: ask the agent to try again.');
  await expect(row.locator('.ag-btn')).toHaveCount(0);
});

test('Give it Google opens Add account searching for it; Separate… and Open in Vault open theirs', async ({ context, extensionId }) => {
  const first = await stuckPopup(context, extensionId, { account: { password: 'x' }, why: 'stopped at the sign-in provider', scope: { kind: 'login', sso: ['google'] } });
  await first.row.getByRole('button', { name: 'Give it Google' }).click();
  await expect(first.page.getByRole('dialog', { name: 'Add accounts' }).locator('.ag-search')).toHaveValue('google');
  await first.page.close();

  const mixed = await stuckPopup(context, extensionId, { account: { password: 'x', urls: 'bank.example\naccounts.google.com' }, why: 'stopped at the sign-in provider' });
  await mixed.row.getByRole('button', { name: 'Separate…' }).click();
  await expect(mixed.page.getByRole('dialog', { name: /separate/i })).toBeVisible();
  await mixed.page.close();

  const vault = await stuckPopup(context, extensionId, { why: 'only the 2FA code allowed' });
  await vault.row.getByRole('button', { name: 'Open in Vault' }).click();
  await expect(vault.page.locator('#settings-panel')).toBeVisible();
  await expect(vault.page.locator('#acc-detail')).toBeVisible();
});

test('two cases: named Dismiss buttons, focus moves on, names are text; a removed access takes its case', async ({ context, extensionId }) => {
  const { page, show, row } = await stuckPopup(context, extensionId, { why: 'bot check', name: '<img src=x onerror=alert(1)>' });
  await page.evaluate(async () => {
    const a = await fakeAgents.addAgent({ name: 'Cursor' });
    const item = (await Agents.vaultItems(await VaultKeys.getKey())).find(i => i.title === 'Acme Bank');
    const listed = () => Agents.list().then(d => d.agents.find(x => x.id === a.id));
    await Agents.approve(await listed());
    await Agents.grant(await listed(), item, { scope: { kind: 'login' } });
    fakeAgents.addUse(a.id, { item_id: item.id, action: 'login_attempt', detail: 'bank.example · bot check' });
  });
  await show();
  await expect(row).toHaveCount(2);
  await expect(row.locator('img')).toHaveCount(0);
  await page.getByRole('button', { name: 'Dismiss: Cursor, Acme Bank' }).click();
  await expect(row).toHaveCount(1);
  await expect(row.locator('[data-act=dismiss]')).toBeFocused();
  await page.evaluate(async () => {
    const d = await Agents.list();
    const a = d.agents.find(x => x.name.startsWith('<img'));
    await Agents.ungrant(a.id, a.grants[0].item_id);
  });
  await show();
  await expect(row).toHaveCount(0);
});
