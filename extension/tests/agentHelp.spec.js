import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { test, expect, seedUnlocked } from './fixtures.js';

// The scopes the MCP's allows() takes as a sign-in (mcp/test/signinScopes.test.ts).
const SCOPES = JSON.parse(fs.readFileSync(fileURLToPath(new URL('../../mcp/test/signinScopes.json', import.meta.url)), 'utf8'));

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
  // A request waiting for that login is the one thing counted, also when the
  // next list fails: the last count of sign-ins stays.
  await sw.evaluate(() => { __agents.requests = [{ id: 'rq0', agent_id: 'ag1', item_id: 'bank-item' }]; });
  await run();
  expect(await badge()).toBe('1');
  await sw.evaluate(() => { globalThis.__list = Agents.list; Agents.list = async () => { throw new Error('offline'); }; });
  await run();
  expect(await badge()).toBe('1');
  await sw.evaluate(() => { __agents.requests = []; });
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
    const login = (id, urls, { password = 'p', totp = false, recovery = false, ...more } = {}) => ({
      id, type: 'login', title: id, urls, updatedAt: '2020-01-01T00:00:00Z',
      fields: [{ id: 'username', value: 'ana', label: 'Username' }, ...(password ? [{ id: 'password', value: password, label: 'Password' }] : []),
        ...(recovery ? [{ id: 'rc', label: 'Recovery code', value: 'aaaa-bbbb', kind: 'hidden', format: 'recovery-code', custom: true }] : [])],
      ...(totp ? { totp: { secret: 'JBSWY3DPEHPK3PXP' } } : {}), ...more });
    const app = login('app', ['app.example']);
    const google = login('g', ['accounts.google.com']);
    const google2 = login('g2', ['accounts.google.com']);
    const github = login('gh', ['github.com']);
    const sign = sso => ({ kind: 'login', ...(sso ? { sso } : {}) });
    const g = (item_id, scope = sign(), more = {}) => ({ item_id, scope, here: true, ...more });
    const say = (why, grants, items, { item = 'app', agent = {}, ...c } = {}) => {
      const r = LoginActivity.advise({ why, item_id: item, at, ...c }, { grants, mcp_version: '0.3.24', ...agent }, items);
      return [r.what, r.button?.label || '', r.button?.search || r.button?.itemId || '', r.steps.join(' '), r.button?.pick || r.button?.parts?.join() || ''];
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
      bare: say(p, [g('app', sign(['google'])), g('g')], [app, login('g', ['accounts.google.com'], { password: '' })]),
      gmail: say(p, [g('m')], [login('m', ['mail.google.com'])], { item: 'm' }),
      twoFaOnly: say('no 2FA code allowed', [g('app', { kind: '2fa' })], [login('app', ['app.example'], { totp: true })]),
      noSites: say('only the 2FA code allowed', [g('app', { kind: 'fields', parts: ['f:password'] })], [app]),
      onlyTotp: say('no 2FA code allowed', [g('app', { kind: 'fields', parts: ['urls', 'f:password'] })], [login('app', ['app.example'], { totp: true })]),
      expiredFields: say('only the 2FA code allowed', [g('app', { kind: 'fields', parts: ['urls'] }, { expires_at: '2020-01-01T00:00:00Z' })], [app]),
      staleFields: say('only the 2FA code allowed', [g('app', { kind: '2fa' }, { here: false, stale: true })], [app]),
      asked: say(p, [g('app', sign(['google'])), g('g')], [app, google]),
      fixed: say(p, [g('app', sign(['google'])), g('g')], [app, google], { missing: true }),
      added: say(p, [g('app', sign(['google'])), g('g', sign(), { updated_at: new Date().toISOString() })], [app, google]),
      own: say(p, [g('g')], [google], { item: 'g' }),
      unrelated: say(p, [g('app', sign(['google'])), g('g'), g('x', sign(), { updated_at: new Date().toISOString() })], [app, google, login('x', ['other.example'])]),
      // Another account this device can't open: nothing about which there are.
      unseen: say(p, [g('app', sign(['google'])), g('g'), g('elsewhere')], [app, google], { missing: true }),
      staleMain: say(p, [g('app', sign(['google']), { here: false, stale: true }), g('g')], [app, google], { missing: true }),
      staleAccount: say(p, [g('app', sign(['google'])), g('g', sign(), { here: false, stale: true })], [app, google], { missing: true }),
      staleOwn: say(p, [g('g', sign(), { here: false, stale: true })], [google], { item: 'g', missing: true }),
      // Recovery codes it wasn't given: "Everything to sign in" isn't picked for it.
      twoFaRecovery: say('only the 2FA code allowed', [g('app', { kind: '2fa' })], [login('app', ['app.example'], { totp: true, recovery: true })]),
      fieldsNoSites: say('only the 2FA code allowed', [g('app', { kind: 'fields', parts: ['f:username', 'f:password'] })], [login('app', ['app.example'], { totp: true, recovery: true })]),
      fieldsProvider: say(p, [g('app', { kind: 'fields', parts: ['urls', 'f:password'] })], [app, google]),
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
  is('oneOfTwo', 'Google asked for something only you can do.');
  expect(got.oneOfTwo[3]).toMatch(/visible window.*signs in with GitHub instead, give this agent your GitHub account/);
  is('bare', 'Your Google account has no password saved.', 'Open in Vault', 'g');
  is('gmail', 'This login doesn’t cover Google’s sign-in page.', 'Open in Vault');
  expect(got.gmail[3]).toMatch(/Add accounts\.google\.com/);
  is('twoFaOnly', 'This agent isn’t allowed to sign in with this login.', 'Allow it', 'app');
  is('noSites', 'This agent isn’t allowed to sign in with this login.', 'Allow it', 'app');
  // What "Allow it" puts in front: never more than what's missing.
  expect([got.notAllowed[4], got.twoFaOnly[4], got.onlyTotp[4], got.expiredFields[4], got.staleFields[4]])
    .toEqual(['login', 'login', 'totp', '', '']);
  expect(got.noSites[4]).toBe('urls');
  is('asked', 'Google asked for something only you can do.');
  expect(got.asked[3]).toMatch(/visible window.*up to 3 minutes/);
  is('fixed', 'Ready: ask the agent to try again.');
  is('added', 'Ready: ask the agent to try again.');
  is('own', 'Google asked for something only you can do.');
  is('unrelated', 'Google asked for something only you can do.');
  is('noPassword', 'This login has no password saved.', 'Open in Vault');
  is('notGiven', 'This agent isn’t allowed to use the password.', 'Allow it', 'app');
  is('ready', 'Ready: ask the agent to try again.');
  is('oldCopy', 'This agent still has an older copy of this login.', 'Allow here', 'app');
  is('unseen', 'It stopped at the sign-in provider (Google or GitHub).', 'Review its accounts');
  is('staleMain', 'This agent still has an older copy of this login.', 'Allow here', 'app');
  is('staleAccount', 'This agent still has an older copy of your Google account.', 'Allow here', 'g');
  is('staleOwn', 'This agent still has an older copy of this login.', 'Allow here', 'g');
  expect([got.twoFaRecovery[4], got.fieldsNoSites[4], got.fieldsProvider[4]]).toEqual(['', 'urls', '']);
  expect(got.fieldsNoSites[3]).toMatch(/tick Websites\b/i);
  expect(got.fieldsProvider[3]).toMatch(/also gives its 2FA code and recovery codes/);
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

test('“Ready” only for an access the agent’s OTPilot signs in with', async ({ context, extensionId }) => {
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/popup.html`);
  const got = await page.evaluate(scopes => {
    const item = { id: 'app', type: 'login', title: 'app', urls: ['app.example'], updatedAt: '2020-01-01T00:00:00Z',
      fields: [{ id: 'username', value: 'ana' }, { id: 'password', value: 'p' }], totp: { secret: 'JBSWY3DPEHPK3PXP' } };
    return scopes.map(({ scope }) => ['only the 2FA code allowed', 'no 2FA code allowed', 'nothing to sign in with'].map(why =>
      LoginActivity.advise({ why, item_id: 'app', at: Date.now() }, { grants: [{ item_id: 'app', scope, here: true }] }, [item]).what.startsWith('Ready')));
  }, SCOPES);
  SCOPES.forEach(({ scope, signsIn }, i) => {
    const has = part => scope.kind === 'login' || !!scope.parts?.includes(part);
    expect([scope, got[i]]).toEqual([scope, [signsIn && has('f:password'), signsIn && has('totp'), signsIn && (has('f:password') || has('totp'))]]);
  });
});

test('after the cap the next refresh goes on; an error or a timeout waits longer each time', async ({ context, extensionId }) => {
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/popup.html`);
  const got = await page.evaluate(async () => {
    await chrome.storage.local.remove('agentHelp');
    const now = Date.now(), iso = t => new Date(t).toISOString();
    const agents = Array.from({ length: 15 }, (_, i) => ({ id: `a${i}`, grants: [] }));
    const data = { agents, requests: [], activity: Array.from({ length: 50 }, () => ({ agent_id: 'a0', item_id: 'i9', action: 'run', detail: 'x', created_at: iso(now) })) };
    let calls = 0;
    const run = async (at = now) => { calls = 0; await LoginActivity.sync(data, 'me', at); return calls; };
    Agents.activity = async () => { calls++; return { items: [], more: false }; };
    const out = { capped: [await run(), await run(), await run()] };
    await chrome.storage.local.remove('agentHelp');
    const real = AbortSignal.timeout;
    AbortSignal.timeout = ms => { out.ms = ms; const c = new AbortController(); setTimeout(() => c.abort(new Error('timeout')), 50); return c.signal; };
    Agents.activity = (id, before, { signal }) => { calls++; return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason))); };
    const min = 60e3;
    out.errors = [await run(), await run(now + min), await run(now + 3 * min), await run(now + 6 * min), await run(now + 8 * min)];
    AbortSignal.timeout = real;
    return out;
  });
  expect(got.capped).toEqual([10, 5, 0]);
  expect(got.ms).toBe(10_000);
  // Failed at 0: 2 min; failed at 3: 4 min more.
  expect(got.errors).toEqual([1, 0, 1, 0, 1]);
});

test('a refresh: the popup is answered before the agents’ list, one reading per refresh, and none of another account', async ({ context, extensionId }) => {
  const use = { agent_id: 'ag1', item_id: 'bank-item', action: 'login_attempt', detail: 'bank.example · bot check', created_at: ago(60e3) };
  const { sw, badge } = await worker(context, extensionId, { agents: [{ id: 'ag1', status: 'active', grants: [{ item_id: 'bank-item' }] }], requests: [], activity: [use] });
  // An open popup gets the count that arrives after its answer.
  const popup = await context.newPage();
  await popup.goto(`chrome-extension://${extensionId}/popup.html`);
  await popup.evaluate(() => {
    window.__pushed = [];
    chrome.runtime.onMessage.addListener(m => { if (m.action === 'noticesChanged') __pushed.push(m.data.agents?.help); });
  });
  const got = await sw.evaluate(async () => {
    await chrome.storage.local.set({ agentsKnown: true });
    const list = Agents.list, sync = LoginActivity.sync;
    const out = {};
    let release, syncs = 0;
    const count = LoginActivity.sync;
    LoginActivity.sync = (...args) => { syncs++; return count(...args); };
    Agents.list = () => new Promise(r => { release = () => r(list()); });
    let early;
    const asked = new Promise(r => { early = r; });
    const slow = refreshNotices(true, early);
    out.early = (await asked).invites;
    release();
    out.final = (await slow).agents.help;
    await navigator.locks.request('otpilot-agents-announce', () => {});
    out.syncs = syncs;
    // A failed list: nothing read, nothing announced.
    let announced = 0;
    const announce = announceWaitingAgents;
    globalThis.announceWaitingAgents = (...args) => { announced++; return announce(...args); };
    Agents.list = async () => { throw new Error('offline'); };
    syncs = 0;
    await refreshNotices(true);
    out.failed = [syncs, announced];
    // The account changes while the list is on its way.
    Agents.list = async () => { SupabaseAuth.getSession = async () => ({ user: { id: 'someone-else' } }); return list(); };
    out.changed = await refreshNotices(true);
    out.stored = Object.keys((await chrome.storage.local.get('agentHelp')).agentHelp.users);
    globalThis.announceWaitingAgents = announce;
    Agents.list = list;
    LoginActivity.sync = sync;
    return out;
  });
  expect(got).toEqual({ early: [], final: 1, syncs: 1, failed: [0, 0], changed: null, stored: ['fixture-user'] });
  expect(await badge()).toBe('1');
  await expect.poll(() => popup.evaluate(() => __pushed)).toContain(1);
});

test('an overtaken refresh sets no badge', async ({ context, extensionId }) => {
  const { sw, badge } = await worker(context, extensionId, { agents: [], requests: [] });
  await sw.evaluate(async () => {
    await chrome.storage.local.set({ agentsKnown: false });
    const real = globalThis.fetch;
    let release, calls = 0;
    const answer = n => new Response(JSON.stringify({ invites: Array(n).fill({}), notices: [] }));
    globalThis.fetch = async url => {
      if (!String(url).endsWith('/notifications')) return real(url);
      if (++calls > 1) return answer(1);
      return new Promise(r => { release = () => r(answer(5)); });
    };
    const old = refreshNotices();
    while (!release) await new Promise(r => setTimeout(r, 10));
    await refreshNotices();
    release();
    await old;
    globalThis.fetch = real;
  });
  expect(await badge()).toBe('1');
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

test('the popup keeps nothing of a list whose account changed, and Deny on “add site” asks for no help', async ({ context, extensionId }) => {
  const { page, show, row } = await stuckPopup(context, extensionId, { why: 'bot check' });
  const got = await page.evaluate(async () => {
    const list = Agents.list, before = JSON.stringify((await chrome.storage.local.get('agentHelp')).agentHelp.users);
    Agents.list = async () => { SupabaseAuth.getSession = async () => ({ user: { id: 'someone-else' } }); return list(); };
    await refreshAgentsView();
    Agents.list = list;
    SupabaseAuth.getSession = async () => ({ user: { id: 'user-me' } });
    return [before, JSON.stringify((await chrome.storage.local.get('agentHelp')).agentHelp.users)];
  });
  expect(got[1]).toBe(got[0]);
  await row.getByRole('button', { name: /^Dismiss/ }).click();
  await page.evaluate(async () => {
    const [a] = (await Agents.list()).agents;
    const r = fakeAgents.addRequest(a.id, { tool: 'add_site', query: 'login.bank.example', item_id: a.grants[0].item_id });
    fakeAgents.requests.get(r.id).site_from = 'bank.example';
    await renderAgentsPanel();
    _agentsSel = { kind: 'request', id: r.id };
    await renderAgentsPanel();
  });
  await page.locator('#agents-detail [data-act=deny]').click();
  await expect.poll(() => page.evaluate(() => [...fakeAgents.requests.values()][0].status)).toBe('denied');
  await page.evaluate(() => {
    const [r] = [...fakeAgents.requests.values()];
    fakeAgents.addUse(r.agent_id, { item_id: r.item_id, action: 'login_attempt', detail: 'bank.example · sign-in ended on an uncovered host' })
      .created_at = new Date(Date.now() + 1000).toISOString();
  });
  await show();
  await expect(row).toHaveCount(0);
});

test('a login shared to view only asks its owner', async ({ context, extensionId }) => {
  const { page, show, row } = await stuckPopup(context, extensionId, { why: 'the site said the password is wrong' });
  await page.evaluate(async () => {
    const sid = crypto.randomUUID(), shareKey = VaultCrypto.generateKey();
    const item = Vault.newItem('login', { title: 'Team Portal', urls: ['portal.example'] });
    Vault.getField(item, 'password').value = 'p';
    await chrome.storage.local.set({
      sharesWithMe: { userId: 'user-me', shares: [{ id: sid, whole: true, role: 'view', owner: { email: 'bea@acme.io' } }] },
      [`sr:${sid}`]: await VaultCrypto.encryptItem(item, shareKey),
    });
    CloudSync.sharedKeyMaps = async () => ({ collectionKeys: {}, shareKeys: { [sid]: shareKey } });
    const [a] = (await Agents.list()).agents;
    a.pinned = true;
    fakeAgents.agents.get(a.id).grants.set(item.id, { ...[...fakeAgents.agents.get(a.id).grants.values()][0] });
    fakeAgents.addUse(a.id, { item_id: item.id, action: 'login_attempt', detail: 'portal.example · the site said the password is wrong' });
  });
  await show();
  await expect(row.filter({ hasText: 'Team Portal' })).toContainText('Ask its owner to check the password and save the right one.');
});

test('chosen fields stay chosen fields: the missing one is pointed at, and what’s saved is only that', async ({ context, extensionId }) => {
  const { page, row } = await stuckPopup(context, extensionId, { account: { password: 'hunter2', email: 'ana@acme.io' }, why: 'only the 2FA code allowed',
    scope: { kind: 'fields', parts: ['f:username', 'f:password'] } });
  await page.evaluate(async () => {
    const key = await VaultKeys.getKey();
    const id = (await Agents.vaultItems(key)).find(i => i.title === 'Acme Bank').id;
    await VaultAccounts.changeItem(id, key, item => { item.fields.push({ id: 'rc1', label: 'Recovery code', value: 'aaaa-bbbb', kind: 'hidden', format: 'recovery-code', custom: true }); return item; });
    await renderAgentsPanel();
  });
  await row.getByRole('button', { name: 'Allow it' }).click();
  const sheet = page.getByRole('dialog', { name: 'Acme Bank' });
  await expect(sheet.locator('input.ag-scope[value=fields]')).toBeChecked();
  const sites = sheet.locator('.ag-fields input[value=urls]');
  await expect(sheet.locator('.ag-fields label.ag-missing')).toHaveCount(1);
  await expect(sites).not.toBeChecked();
  await sites.check();
  await sheet.getByRole('button', { name: 'Save' }).click();
  await expect(sheet).toHaveCount(0);
  const scope = await page.evaluate(() => [...[...fakeAgents.agents.values()][0].grants.values()][0].scope);
  expect({ ...scope, parts: [...scope.parts].sort() }).toEqual({ kind: 'fields', parts: ['f:password', 'f:username', 'urls'] });
});

test('two devices: a copy allowed elsewhere and then out of date is allowed here before anything says “Ready”', async ({ context, extensionId }) => {
  const { page, show, row } = await stuckPopup(context, extensionId, { account: { password: 'x', urls: 'mail.google.com' }, why: 'stopped at the sign-in provider' });
  await expect(row).toContainText('doesn’t cover Google’s sign-in page');
  // Allowed on another device: none of it is recorded here. Then the site is added here.
  await page.evaluate(async () => {
    await chrome.storage.local.remove(['agentsApproved', 'agentsPublished']);
    for (const g of [...fakeAgents.agents.values()][0].grants.values()) g.updated_at = new Date(Date.now() - 3600e3).toISOString();
    const key = await VaultKeys.getKey();
    const id = (await Agents.vaultItems(key)).find(i => i.title === 'Acme Bank').id;
    await VaultAccounts.changeItem(id, key, item => { item.urls = [...item.urls, 'accounts.google.com']; return item; });
  });
  await show();
  await expect(row).toContainText('This agent still has an older copy of this login.');
  await row.getByRole('button', { name: 'Allow here' }).click();
  const allow = page.locator('.ag-adopt [data-act=adopt]');
  await expect(allow).toBeFocused();
  await allow.click();
  await expect(page.locator('.ag-adopt')).toHaveCount(0);
  await show();
  await expect(row).toContainText('Ready: ask the agent to try again.');
});

test('a list asked for before the last one applied removes nothing, also when it lands after', async ({ context, extensionId }) => {
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/popup.html`);
  const got = await page.evaluate(async () => {
    await chrome.storage.local.remove('agentHelp');
    const now = Date.now(), iso = t => new Date(t).toISOString();
    const use = { agent_id: 'a1', item_id: 'i1', action: 'login_attempt', detail: 'x.example · bot check', created_at: iso(now - 1000) };
    const others = Array.from({ length: 50 }, () => ({ agent_id: 'a1', item_id: 'i9', action: 'run', detail: 'x', created_at: iso(now - 5000) }));
    // The older list (before the access was there) waits on an agent's activity.
    let release, reached;
    const waiting = new Promise(r => { reached = r; });
    Agents.activity = () => { reached(); return new Promise(r => { release = () => r({ items: [], more: false }); }); };
    const older = LoginActivity.sync({ askedAt: 1, agents: [{ id: 'a1', grants: [] }], requests: [], activity: others }, 'me');
    await waiting;
    await LoginActivity.sync({ askedAt: 2, agents: [{ id: 'a1', grants: [{ item_id: 'i1' }] }], requests: [], activity: [use] }, 'me');
    release();
    await older;
    const newer = { askedAt: 3, agents: [{ id: 'a1', grants: [{ item_id: 'i1' }] }], requests: [], activity: [use] };
    const kept = (await LoginActivity.sync(newer, 'me')).length;
    await LoginActivity.sync({ askedAt: 2.5, agents: [], requests: [], activity: [] }, 'me');
    const count = await LoginActivity.count('me');
    // Agents.list stamps when it asked.
    CloudSync.api = async () => new Response(JSON.stringify({ agents: [], requests: [] }));
    const a = (await Agents.list()).askedAt, b = (await Agents.list()).askedAt;
    return { kept, count, stamped: b > a && a > 1e12 };
  });
  expect(got).toEqual({ kept: 1, count: 1, stamped: true });
});

test('a case the popup finds first reaches the bell', async ({ context, extensionId }) => {
  const use = { agent_id: 'ag1', item_id: 'bank-item', action: 'login_attempt', detail: 'bank.example · bot check', created_at: ago(60e3) };
  const data = { agents: [{ id: 'ag1', name: 'Codex', status: 'active', public_key: '', grants: [{ item_id: 'bank-item', scope: { kind: 'login' }, commands: [] }] }], requests: [], activity: [use] };
  const { sw, badge } = await worker(context, extensionId, data);
  // Not known to have agents yet: the popup's own start counts nothing.
  await sw.evaluate(() => chrome.storage.local.set({ agentsKnown: false }));
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/popup.html`);
  await expect(page.locator('#lock-overlay')).toBeHidden();
  await page.waitForTimeout(800);
  await expect(page.locator('#notices-wrap')).toBeHidden();
  await page.evaluate(async data => {
    SupabaseAuth.getSession = async () => ({ user: { id: 'fixture-user' } });
    Agents.list = async () => structuredClone(data);
    await chrome.storage.local.set({ agentsKnown: true });
    await showView('agents');
    await renderAgentsPanel();
  }, data);
  await expect(page.locator('#notices-count')).toHaveText('1');
  await expect.poll(badge).toBe('1');
});

test('several cases in one collection ask for the collections once, and don’t wait long for them', async ({ context, extensionId }) => {
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/popup.html`);
  const got = await page.evaluate(async () => {
    const item = id => ({ id, type: 'login', title: id, urls: ['x.example'], fields: [], _shared: { collection: 'c1' } });
    const items = [item('i1'), item('i2')];
    const help = ['a1', 'a2', 'a3', 'a4'].map((a, n) => ({ agent_id: a, item_id: n % 2 ? 'i2' : 'i1' }));
    let calls = 0;
    VaultCollections.list = async () => { calls++; return [{ id: 'c1', role: 'view' }]; };
    await markViewOnly(help, items);
    const out = { calls, view: items.map(i => i._viewOnly) };
    VaultCollections.list = () => new Promise(() => {});
    const started = Date.now();
    await markViewOnly(help, items);
    out.waited = Date.now() - started < 5000;
    out.unknown = items.map(i => i._viewOnly);
    out.text = LoginActivity.advise({ why: 'the site said the password is wrong', item_id: 'i1' }, { grants: [] }, items).steps[0];
    return out;
  });
  expect(got).toEqual({ calls: 1, view: [true, true], waited: true, unknown: ['unknown', 'unknown'],
    text: 'If you can’t edit it, ask its owner to check the password and save the right one.' });
});

test('an older list without the access or the agent of a kept case still draws Requests', async ({ context, extensionId }) => {
  const { page, show, row } = await stuckPopup(context, extensionId, { why: 'only the 2FA code allowed' });
  await expect(row).toHaveCount(1);
  for (const without of ['grant', 'agent']) {
    await page.evaluate(async without => {
      const data = await Agents.list();
      data.askedAt = 1;
      data.activity = [];
      if (without === 'grant') data.agents[0].grants = [];
      else data.agents = [{ ...data.agents[0], id: 'another', grants: [] }];
      _agentsSel = { kind: 'requests' };
      await renderAgentsPanel({ data, seq: ++_agentsFetch });
    }, without);
    await expect(page.locator('#agents-detail')).toContainText('Nothing is waiting for you.');
    await expect(row).toHaveCount(0);
  }
  // The case was kept.
  await show();
  await expect(row).toHaveCount(1);
});

test('Requests with several collection cases asks for the collections once, and is drawn when they don’t answer', async ({ context, extensionId }) => {
  const { page, row } = await stuckPopup(context, extensionId, { why: 'the site said the password is wrong' });
  const calls = await page.evaluate(async () => {
    const cid = crypto.randomUUID(), collectionKey = VaultCrypto.generateKey();
    const [a] = (await Agents.list()).agents;
    const grants = fakeAgents.agents.get(a.id).grants;
    const [grant] = grants.values();
    for (const title of ['Team Portal', 'Team Wiki']) {
      const item = Vault.newItem('login', { title, urls: ['portal.example'] });
      await chrome.storage.local.set({ [`cr:${cid}:${item.id}`]: await VaultCrypto.encryptItem(item, collectionKey) });
      grants.set(item.id, { ...grant });
      fakeAgents.addUse(a.id, { item_id: item.id, action: 'login_attempt', detail: 'portal.example · the site said the password is wrong' });
    }
    CloudSync.sharedKeyMaps = async () => ({ collectionKeys: { [cid]: collectionKey }, shareKeys: {} });
    window.__collections = { calls: 0, answer: true };
    const api = CloudSync.api;
    CloudSync.api = async (path, opts) => {
      if (path !== '/collections') return api(path, opts);
      __collections.calls++;
      if (!__collections.answer) return new Promise(() => {});
      return new Response(JSON.stringify({ collections: [{ id: cid, role: 'view', encrypted_name: '', members: 2 }] }));
    };
    _agentsSel = { kind: 'requests' };
    await renderAgentsPanel();
    return __collections.calls;
  });
  expect(calls).toBe(1);
  const shared = row.filter({ hasText: /Team (Portal|Wiki)/ });
  await expect(shared).toHaveCount(2);
  for (const card of await shared.all()) await expect(card).toContainText('Ask its owner to check the password');
  await page.evaluate(async () => {
    __collections.answer = false;
    await renderAgentsPanel();
  });
  await expect(shared).toHaveCount(2);
  await expect(shared.first()).toContainText('If you can’t edit it, ask its owner to check the password');
});
