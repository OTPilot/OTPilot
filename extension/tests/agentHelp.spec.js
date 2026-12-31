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
    const run = async (add, extra = {}, at = now) => {
      uses = [...add, ...uses];
      return (await LoginActivity.sync({ agents: [{ id: 'a1' }], requests: [], activity: uses, ...extra }, 'me', at))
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
  expect(got.resolved).toEqual([]);
  expect(got.stale).toEqual([]);
  expect(got.other).toEqual([id('bot check', 'i3')]);
  expect(got.expired).toEqual([]);
  expect(got.old).toEqual([]);
  expect(got.noItem).toEqual([]);
  expect(got.revoked).toEqual([]);
  expect(got.otherAccount).toBe(0);
});

test('a sign-in that worked and left the latest 50 uses still resolves the case', async ({ context, extensionId }) => {
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/popup.html`);
  const got = await page.evaluate(async () => {
    await chrome.storage.local.remove('agentHelp');
    const now = Date.now(), iso = t => new Date(t).toISOString();
    const stuck = { agent_id: 'a1', item_id: 'i1', action: 'login_attempt', detail: 'x.example · bot check', created_at: iso(now - 60e3) };
    const data = activity => ({ agents: [{ id: 'a1' }], requests: [], activity });
    const before = (await LoginActivity.sync(data([stuck]), 'me')).length;
    const fifty = Array.from({ length: 50 }, () => ({ agent_id: 'a1', item_id: 'i9', action: 'run', detail: 'psql', created_at: iso(now) }));
    Agents.activity = async () => ({ items: [{ id: 2, item_id: 'i1', action: 'browser_login', created_at: iso(now - 30e3) }], more: false });
    return { before, after: (await LoginActivity.sync(data(fifty), 'me')).length };
  });
  expect(got).toEqual({ before: 1, after: 0 });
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
  const { sw, run, badge } = await worker(context, extensionId, { agents: [{ id: 'ag1', name: 'Secret Bot', status: 'active', grants: [] }], requests: [], activity: [use] });
  const site = await context.newPage();
  await site.goto(`${SITE}/blank.html`);
  await site.bringToFront();
  await run();
  await expect(card(site)).toContainText('An AI agent needs your help to sign in.');
  await expect(card(site)).not.toContainText(/Secret Bot|bank|email|SMS/);
  expect(await badge()).toBe('1');
  await card(site).locator('.otpilot-overlay-close').click();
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
        const a = await fakeAgents.addAgent({ name: 'Codex', status: 'active' });
        const item = (await Agents.vaultItems(await VaultKeys.getKey())).find(i => i.title === 'Acme Bank');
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

test('each reason’s buttons lead to what solves it', async ({ context, extensionId }) => {
  const { installFakeAgents } = await import('./fakeAgents.js');
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/popup.html`);
  await page.evaluate(() => Promise.all([chrome.storage.local.clear(), chrome.storage.session.clear()]));
  await seedUnlocked(page, { accounts: [{ name: 'Acme Bank', secret: 'JBSWY3DPEHPK3PXP', urls: 'bank.example' }], userPlan: 'personal', cloudSession: { user: { id: 'user-me' }, access_token: 't', expires_at: 4102444800000 } });
  await page.goto(`chrome-extension://${extensionId}/popup.html`);
  await ready(page);
  await page.evaluate(() => { SupabaseAuth.getSession = async () => ({ user: { id: 'user-me' } }); });
  await installFakeAgents(page);
  const show = () => page.evaluate(async () => { await showView('agents'); _agentsSel = { kind: 'requests' }; await renderAgentsPanel(); });
  await page.evaluate(async () => {
    const a = await fakeAgents.addAgent({ name: 'Codex' });
    const item = (await Agents.vaultItems(await VaultKeys.getKey())).find(i => i.title === 'Acme Bank');
    await Agents.approve((await Agents.list()).agents[0]);
    await Agents.grant((await Agents.list()).agents[0], item, { scope: { kind: '2fa' } });
    fakeAgents.addUse(a.id, { item_id: item.id, action: 'login_attempt', detail: 'bank.example · only the 2FA code allowed' });
  });
  await show();
  const row = page.locator('.ag-help');
  await row.getByRole('button', { name: 'Open access' }).click();
  await expect(page.getByRole('dialog', { name: 'Acme Bank' })).toContainText('What it can use');
  await page.keyboard.press('Escape');
  await show();
  await row.getByRole('button', { name: 'Add account' }).click();
  await expect(page.getByRole('dialog', { name: 'Add accounts' })).toBeVisible();
  await page.keyboard.press('Escape');
  await show();
  await row.getByRole('button', { name: 'Open in Vault' }).click();
  await expect(page.locator('#settings-panel')).toBeVisible();
});
