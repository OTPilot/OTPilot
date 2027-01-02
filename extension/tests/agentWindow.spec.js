import { test, expect, seedUnlocked } from './fixtures.js';

// An AI agent waiting for the user shows a card on the page in front of them,
// once per agent / request (background.js announceWaitingAgents); its button
// opens the popup on what waits, or the Agents view in a window where the
// popup can't be opened. No window opens on its own.

const SITE = 'http://localhost:8765/test';
const popups = context => context.pages().filter(p => p.url().includes('popup.html?view=agents&window=1'));
const card = page => page.locator('#otpilot-agents-notice');

// The worker answers from `__agents` (pending agents, requests).
async function fakeWaiting(context, extensionId, agents) {
  const setup = await context.newPage();
  await setup.goto(`chrome-extension://${extensionId}/popup.html`);
  await setup.evaluate(() => Promise.all([chrome.storage.local.clear(), chrome.storage.session.clear()]));
  await seedUnlocked(setup, { accounts: [] });
  await setup.close();
  let [worker] = context.serviceWorkers();
  if (!worker) worker = await context.waitForEvent('serviceworker');
  await worker.evaluate(a => {
    globalThis.__agents = a;
    const realFetch = globalThis.__realFetch || (globalThis.__realFetch = globalThis.fetch);
    globalThis.fetch = async url => String(url).endsWith('/notifications')
      ? new Response(JSON.stringify({ invites: [], notices: [], agents: { pending: __agents.agents.filter(x => x.status === 'pending').length, requests: __agents.requests.length } }))
      : realFetch(url);
    SupabaseAuth.getAccessToken = async () => 'token';
    SupabaseAuth.getSession = async () => ({ user: { id: 'fixture-user' } });
    Agents.list = async () => structuredClone(__agents);
    return chrome.storage.session.remove(['agentsCard', 'agentsOpen']);
  }, agents);
  const run = () => worker.evaluate(async () => { await refreshNotices(true); await navigator.locks.request('otpilot-agents-announce', () => {}); });
  return { worker, run };
}

test('a waiting agent shows a card on the page once; closed, it stays closed; a new request shows it again; no window opens', async ({ context, extensionId }) => {
  const { worker, run } = await fakeWaiting(context, extensionId, { agents: [{ id: 'ag1', status: 'pending', public_key: '', grants: [] }], requests: [] });
  const site = await context.newPage();
  await site.goto(`${SITE}/blank.html`);
  await site.bringToFront();
  await run();
  await expect(card(site)).toContainText('Something from your AI agents is waiting for you.');
  expect(await worker.evaluate(() => chrome.action.getBadgeText({}))).toBe('1');
  expect(popups(context)).toHaveLength(0);

  // Same agent still waiting: the same card, no second one.
  await run();
  await expect(card(site)).toHaveCount(1);

  // Closed without an answer: only the badge.
  await card(site).locator('.otpilot-overlay-close').click();
  await run();
  await site.waitForTimeout(300);
  await expect(card(site)).toHaveCount(0);
  expect(await worker.evaluate(() => chrome.action.getBadgeText({}))).toBe('1');

  // A new request: the card again.
  await worker.evaluate(() => { __agents.requests.push({ id: 'rq1', agent_id: 'ag1', query: 'github', item_id: null }); });
  await run();
  await expect(card(site)).toContainText('Something from your AI agents is waiting for you.');

  // Answered elsewhere: nothing waits, the card goes.
  await worker.evaluate(() => { __agents.agents = []; __agents.requests = []; });
  await run();
  await expect(card(site)).toHaveCount(0);
  expect(popups(context)).toHaveLength(0);
});

test("the card names nothing, and its Review opens OTPilot on what waits (a window where the popup can't open)", async ({ context, extensionId }) => {
  const { worker, run } = await fakeWaiting(context, extensionId, {
    agents: [{ id: 'ag1', status: 'active', name: 'Secret Bot', public_key: '', grants: [] }],
    requests: [{ id: 'rq1', agent_id: 'ag1', query: 'bank.example', item_id: null }],
  });
  const site = await context.newPage();
  await site.goto(`${SITE}/blank.html`);
  await site.bringToFront();
  await run();
  await expect(card(site)).toContainText('Something from your AI agents is waiting for you.');
  await expect(card(site)).not.toContainText('Secret Bot');
  await expect(card(site)).not.toContainText('bank.example');

  // A page script's click does nothing.
  await site.evaluate(() => document.querySelector('#otpilot-agents-notice .otpilot-agents-review').click());
  await expect(card(site)).toHaveCount(1);

  // The popup opens where it can.
  await worker.evaluate(() => { globalThis.__opened = []; chrome.action.openPopup = async o => { __opened.push(o); }; });
  await card(site).getByRole('button', { name: 'Review in OTPilot' }).click();
  await expect(card(site)).toHaveCount(0);
  await expect.poll(() => worker.evaluate(() => __opened.length)).toBe(1);
  expect(await worker.evaluate(async () => !!(await chrome.storage.session.get('agentsOpen')).agentsOpen)).toBe(true);

  // Where it can't, the Agents view in a window.
  await worker.evaluate(async () => {
    chrome.action.openPopup = async () => { throw new Error('no'); };
    await chrome.storage.session.remove('agentsCard');
  });
  await run();
  await card(site).getByRole('button', { name: 'Review in OTPilot' }).click();
  await expect.poll(() => popups(context).length).toBe(1);
  await worker.evaluate(() => chrome.action.setBadgeText({ text: '' }));
});

test('a stuck sign-in gives a generic card once per case, counted, not an approval', async ({ context, extensionId }) => {
  const use = { id: 'login-1', agent_id: 'ag1', item_id: 'private-item', action: 'login_attempt',
    detail: 'private.example · the site sent a code by email or SMS', created_at: new Date().toISOString() };
  const { worker, run } = await fakeWaiting(context, extensionId, {
    agents: [{ id: 'ag1', status: 'active', name: 'Secret Bot', grants: [{ item_id: 'private-item' }, { item_id: 'other' }] }], requests: [], activity: [use],
  });
  const site = await context.newPage();
  await site.goto(`${SITE}/blank.html`);
  await site.bringToFront();
  await run();
  await expect(card(site)).toContainText('An AI agent needs your help to sign in. See how in OTPilot.');
  await expect(card(site)).not.toContainText(/private|Secret Bot|email or SMS/);
  expect(await worker.evaluate(() => chrome.action.getBadgeText({}))).toBe('1');
  await card(site).locator('.otpilot-overlay-close').click();
  await worker.evaluate(() => { __agents.activity.unshift({ ...__agents.activity[0], id: 'login-2' }); });
  await run();
  await expect(card(site)).toHaveCount(0);
  // Another login needs help: Review goes to Requests.
  await worker.evaluate(() => {
    chrome.action.openPopup = async () => { throw new Error('test popup fallback'); };
    __agents.activity.unshift({ ...__agents.activity[0], id: 'login-3', item_id: 'other' });
  });
  await run();
  const opened = context.waitForEvent('page');
  await card(site).getByRole('button', { name: 'Review in OTPilot' }).click();
  const page = await opened;
  // The target URL is visible before Chrome finishes running the popup's
  // classic scripts. Evaluate in the Activity document once those ran.
  await page.waitForURL(`chrome-extension://${extensionId}/popup.html?view=agents&help=1`, { waitUntil: 'domcontentloaded' });
  // Signed out here, so no tabs are drawn: the view it chose.
  await expect.poll(() => page.evaluate(() => _agentsSel?.kind)).toBe('requests');
});

test('approval keeps priority over a stuck sign-in across polls; resolving it shows the help card once', async ({ context, extensionId }) => {
  const { worker, run } = await fakeWaiting(context, extensionId, {
    agents: [{ id: 'ag1', status: 'active', grants: [{ item_id: 'item' }] }],
    requests: [{ id: 'rq1', agent_id: 'ag1', item_id: null }],
    activity: [{ id: 'use1', agent_id: 'ag1', item_id: 'item', action: 'login_attempt',
      detail: 'example.test · bot check', created_at: new Date().toISOString() }],
  });
  const site = await context.newPage();
  await site.goto(`${SITE}/blank.html`);
  await site.bringToFront();
  await run();
  await expect(card(site)).toContainText('Something from your AI agents is waiting for you.');
  await card(site).locator('.otpilot-overlay-close').click();
  await run();
  await expect(card(site)).toHaveCount(0);
  await worker.evaluate(() => { __agents.requests = []; });
  await run();
  await expect(card(site)).toContainText('needs your help to sign in');
  await card(site).locator('.otpilot-overlay-close').click();
  await run();
  await expect(card(site)).toHaveCount(0);
});

test("a page that can't show the card: the next one the user switches to does", async ({ context, extensionId }) => {
  const { run } = await fakeWaiting(context, extensionId, { agents: [{ id: 'ag1', status: 'pending', public_key: '', grants: [] }], requests: [] });
  const site = await context.newPage();
  await site.goto(`${SITE}/blank.html`);
  const ext = await context.newPage();
  await ext.goto(`chrome-extension://${extensionId}/welcome.html`);
  await ext.bringToFront();
  await run();
  await site.waitForTimeout(300);
  await expect(card(site)).toHaveCount(0);
  await site.bringToFront();
  await expect(card(site)).toContainText('Something from your AI agents is waiting for you.');
});

test('a new card on another tab removes the one on the earlier tab', async ({ context, extensionId }) => {
  const { worker, run } = await fakeWaiting(context, extensionId, { agents: [{ id: 'ag1', status: 'pending', public_key: '', grants: [] }], requests: [] });
  const first = await context.newPage();
  await first.goto(`${SITE}/blank.html`);
  await first.bringToFront();
  await run();
  await expect(card(first)).toHaveCount(1);
  const second = await context.newPage();
  await second.goto(`${SITE}/blank.html?2`);
  await second.bringToFront();
  await worker.evaluate(() => { __agents.requests.push({ id: 'rq1', agent_id: 'ag1', query: 'github', item_id: null }); });
  await run();
  await expect(card(second)).toHaveCount(1);
  await expect(card(first)).toHaveCount(0);
  // All answered: the remaining card goes too.
  await worker.evaluate(() => { __agents.agents = []; __agents.requests = []; });
  await run();
  await expect(card(second)).toHaveCount(0);
  await worker.evaluate(() => chrome.action.setBadgeText({ text: '' }));
});

test('the Agents window closes itself once nothing waits any more', async ({ context, extensionId }) => {
  const { installFakeAgents } = await import('./fakeAgents.js');
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/popup.html`);
  await page.evaluate(() => Promise.all([chrome.storage.local.clear(), chrome.storage.session.clear()]));
  await seedUnlocked(page, { accounts: [], userPlan: 'personal', cloudSession: { user: { id: 'user-me' }, access_token: 't', expires_at: 4102444800000 } });
  await page.goto(`chrome-extension://${extensionId}/popup.html?view=agents&window=1`);
  // Its own first list (the real API, failing here) is drawn before the fake takes over.
  await expect(page.locator('#agents-detail')).not.toBeEmpty();
  await page.evaluate(() => { SupabaseAuth.getSession = async () => ({ user: { id: 'user-me' } }); });
  await installFakeAgents(page);
  await page.evaluate(() => fakeAgents.addAgent({ name: 'Codex' }));
  await page.evaluate(() => renderAgentsPanel());
  await expect(page.locator('#agents-detail')).toContainText('Codex wants to connect');
  // Denying the only agent: nothing waits, the window closes on its own.
  page.evaluate(() => [...document.querySelectorAll('#agents-detail button')].find(b => b.textContent.trim() === "Codes don't match").click()).catch(() => {});
  await expect.poll(() => page.isClosed(), { timeout: 5000 }).toBe(true);
});

test('approving the only agent in the window keeps it open for the add-account form; signed in without sync it stays on Agents', async ({ context, extensionId }) => {
  const { installFakeAgents } = await import('./fakeAgents.js');
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/popup.html`);
  await page.evaluate(() => Promise.all([chrome.storage.local.clear(), chrome.storage.session.clear()]));
  // Signed in, no sync set up: the popup would normally jump to Sync.
  await seedUnlocked(page, { accounts: [], userPlan: 'free', cloudSession: { user: { id: 'user-me' }, access_token: 't', expires_at: 4102444800000 } });
  await page.goto(`chrome-extension://${extensionId}/popup.html?view=agents&window=1`);
  await expect(page.locator('#agents-panel')).toBeVisible();
  await expect(page.locator('#agents-detail')).not.toBeEmpty();
  await page.evaluate(() => { SupabaseAuth.getSession = async () => ({ user: { id: 'user-me' } }); });
  await installFakeAgents(page);
  await page.evaluate(() => fakeAgents.addAgent({ name: 'Codex' }));
  await page.evaluate(() => renderAgentsPanel());
  await page.locator('#agents-detail').getByRole('button', { name: 'Codes match · Connect' }).click();
  await expect(page.locator('#agents-layer .ag-sheet .ag-pick')).toBeVisible();
  await page.waitForTimeout(2000);
  expect(page.isClosed()).toBe(false);
  await expect(page.locator('#agents-panel')).toBeVisible();
});

test('signed out, a known agent does not keep the one-minute check alive', async ({ context }) => {
  let [worker] = context.serviceWorkers();
  if (!worker) worker = await context.waitForEvent('serviceworker');
  const alarm = await worker.evaluate(async () => {
    await chrome.storage.local.set({ agentsKnown: true });
    await chrome.storage.local.remove('cloudSession');
    const realFetch = globalThis.fetch;
    globalThis.fetch = async url => String(url).endsWith('/notifications') ? new Response('{}') : realFetch(url);
    try {
      await chrome.alarms.clear('otpilot-agents-waiting');
      await refreshNotices();
      return await chrome.alarms.get('otpilot-agents-waiting');
    } finally { globalThis.fetch = realFetch; await chrome.storage.local.remove('agentsKnown'); }
  });
  expect(alarm ?? null).toBeNull();
});

test('a window whose first list is already empty (answered elsewhere) closes itself', async ({ context, extensionId }) => {
  const { installFakeAgents } = await import('./fakeAgents.js');
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/popup.html`);
  await page.evaluate(() => Promise.all([chrome.storage.local.clear(), chrome.storage.session.clear()]));
  await seedUnlocked(page, { accounts: [], userPlan: 'personal', cloudSession: { user: { id: 'user-me' }, access_token: 't', expires_at: 4102444800000 } });
  await page.goto(`chrome-extension://${extensionId}/popup.html?view=agents&window=1`);
  // Its own first list (the real API, failing here) is drawn before the fake takes over.
  await expect(page.locator('#agents-detail')).not.toBeEmpty();
  await page.evaluate(() => { SupabaseAuth.getSession = async () => ({ user: { id: 'user-me' } }); });
  await installFakeAgents(page);
  page.evaluate(() => renderAgentsPanel()).catch(() => {});
  await expect.poll(() => page.isClosed(), { timeout: 5000 }).toBe(true);
});

test('an account whose agents are not known yet is asked once, then checked every minute', async ({ context }) => {
  let [worker] = context.serviceWorkers();
  if (!worker) worker = await context.waitForEvent('serviceworker');
  const r = await worker.evaluate(async () => {
    await chrome.storage.local.set({ cloudSession: { user: { id: 'user-me' }, access_token: 't', expires_at: 4102444800000 } });
    await new Promise(res => setTimeout(res, 100));
    await chrome.storage.local.remove('agentsKnown');
    const realFetch = globalThis.fetch, list = Agents.list, token = SupabaseAuth.getAccessToken, sess = SupabaseAuth.getSession;
    let calls = 0;
    globalThis.fetch = async url => String(url).endsWith('/notifications') ? new Response('{"invites":[],"notices":[],"agents":{"pending":0,"requests":0}}') : realFetch(url);
    SupabaseAuth.getAccessToken = async () => 'token';
    SupabaseAuth.getSession = async () => ({ user: { id: 'user-me' } });
    Agents.list = async () => { calls++; await chrome.storage.local.set({ agentsKnown: true }); return { agents: [{ id: 'a', status: 'active' }], requests: [] }; };
    try {
      await chrome.alarms.clear('otpilot-agents-waiting');
      await refreshNotices();
      await refreshNotices();
      return { calls, alarm: (await chrome.alarms.get('otpilot-agents-waiting'))?.periodInMinutes ?? null };
    } finally {
      Object.assign(globalThis, { fetch: realFetch }); Agents.list = list; SupabaseAuth.getAccessToken = token; SupabaseAuth.getSession = sess;
      await chrome.alarms.clear('otpilot-agents-waiting');
      await chrome.storage.local.remove(['agentsKnown', 'cloudSession']);
    }
  });
  // Once per refresh: the list also says which sign-ins need the user.
  expect(r).toEqual({ calls: 2, alarm: 1 });
});

test('a new request while the Agents window shows another view brings it back to Agents', async ({ context, extensionId }) => {
  const { worker, run } = await fakeWaiting(context, extensionId, { agents: [{ id: 'ag1', status: 'pending', public_key: '', grants: [] }], requests: [] });
  const win = await context.newPage();
  await win.goto(`chrome-extension://${extensionId}/popup.html?view=agents&window=1`);
  await expect(win.locator('#agents-panel')).toBeVisible();
  await run();
  await win.click('#nav-home');
  await expect(win.locator('#agents-panel')).toBeHidden();
  await worker.evaluate(() => { __agents.requests.push({ id: 'rq2', agent_id: 'ag1', query: 'aws', item_id: null }); });
  await run();
  await expect(win.locator('#agents-panel')).toBeVisible();
  await worker.evaluate(() => chrome.action.setBadgeText({ text: '' }));
});

test('a new request never takes the Agents window away from the vault editor', async ({ context, extensionId }) => {
  const { worker, run } = await fakeWaiting(context, extensionId, { agents: [{ id: 'ag1', status: 'pending', public_key: '', grants: [] }], requests: [] });
  const win = await context.newPage();
  await win.goto(`chrome-extension://${extensionId}/popup.html?view=agents&window=1`);
  await expect(win.locator('#agents-panel')).toBeVisible();
  await run();
  await win.click('#nav-settings');
  await win.click('#btn-add');
  await win.locator('#add-type-menu [data-add-type="note"]').click();
  await win.fill('#acc-detail .item-title', 'Unsaved note');
  await win.click('#acc-detail .acc-body-head'); // focus off the field
  await worker.evaluate(() => { __agents.requests.push({ id: 'rq3', agent_id: 'ag1', query: 'aws', item_id: null }); });
  await run();
  await win.waitForTimeout(500);
  await expect(win.locator('#settings-panel')).toBeVisible();
  await expect(win.locator('#acc-detail .item-title')).toHaveValue('Unsaved note');
  await worker.evaluate(() => chrome.action.setBadgeText({ text: '' }));
});

test('each newer sign-in reason has Activity help; only a step the person can take asks for help', async ({ context, extensionId }) => {
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/popup.html`);
  const got = await page.evaluate(() => {
    const now = new Date().toISOString();
    const use = (why, i) => ({ id: `u${i}`, agent_id: 'ag1', item_id: `item${i}`, action: 'login_attempt', detail: `private.example · ${why}`, created_at: now });
    const reasons = ['the site asks for a recovery code', 'sign-in ended on an uncovered host', 'cancelled before it finished',
      'the agent didn\'t check back in time', 'the access changed during sign-in'];
    const uses = reasons.map(use);
    return {
      help: uses.map(u => LoginActivity.help(u)),
      helped: reasons.filter(why => LoginActivity.stuck(why)),
      unknown: LoginActivity.help(use('cancelled', 9)),
    };
  });
  expect(got.help[0]).toMatch(/\+ Recovery code/);
  expect(got.help[1]).toMatch(/doesn’t cover.*add it to the login’s websites/);
  expect(got.help[2]).toMatch(/cancelled.*try again/);
  expect(got.help[3]).toMatch(/stopped waiting.*try again/);
  expect(got.help[4]).toMatch(/access to the login changed.*try again/);
  // Never names the site, the agent or the account.
  for (const h of got.help) expect(h).not.toMatch(/private\.example|ag1|item/);
  // The agent stopping or its access changing needs nothing on the site: no card.
  expect(got.helped).toEqual(['the site asks for a recovery code', 'sign-in ended on an uncovered host']);
  expect(got.unknown).toBe('');
});

// The window's agentsShow and the 10-second refresh: lists drawn in the
// order they were asked for, whatever order they arrive in.
for (const later of ['the same list', 'a new agent']) {
  test(`in the Agents window, an older empty list from agentsShow answered after a later refresh (${later}) is dropped and doesn't close it`, async ({ context, extensionId }) => {
    const { installFakeAgents } = await import('./fakeAgents.js');
    const page = await context.newPage();
    await page.goto(`chrome-extension://${extensionId}/popup.html`);
    await page.evaluate(() => Promise.all([chrome.storage.local.clear(), chrome.storage.session.clear()]));
    await seedUnlocked(page, { accounts: [], userPlan: 'personal', cloudSession: { user: { id: 'user-me' }, access_token: 't', expires_at: 4102444800000 } });
    await page.goto(`chrome-extension://${extensionId}/popup.html?view=agents&window=1`);
    await expect(page.locator('#agents-detail')).not.toBeEmpty();
    await page.evaluate(() => { SupabaseAuth.getSession = async () => ({ user: { id: 'user-me' } }); });
    await installFakeAgents(page);
    await page.evaluate(() => fakeAgents.addAgent({ name: 'Codex' }));
    await page.evaluate(() => renderAgentsPanel());
    await expect(page.locator('#agents-detail')).toContainText('Codex wants to connect');
    await page.evaluate(async newAgent => {
      const list = Agents.list, items = Agents.vaultItems;
      let answerOld;
      // agentsShow asks first; its (old, empty) list comes last.
      Agents.list = () => { Agents.list = list; return new Promise(r => { answerOld = r; }); };
      const shown = showAgentsAgain();
      if (newAgent) await fakeAgents.addAgent({ name: 'Cursor' });
      // The refresh's redraw is still loading when the old list arrives.
      let release, loading;
      const reached = new Promise(r => { loading = r; });
      Agents.vaultItems = (...args) => { Agents.vaultItems = items; loading(); return new Promise(r => { release = () => r(items(...args)); }); };
      const refreshed = refreshAgentsView();
      if (newAgent) await reached; else Agents.vaultItems = items;
      answerOld({ agents: [], requests: [], activity: [], limits: {} });
      await shown;
      release?.();
      await refreshed;
    }, later === 'a new agent');
    await page.waitForTimeout(2000);
    expect(page.isClosed()).toBe(false);
    await expect(page.locator('#agents-detail')).toContainText('Codex wants to connect');
    // The newer list is the one shown.
    await expect(page.locator('.ag-tab[data-tab=requests] .ag-count')).toHaveText(later === 'a new agent' ? '2' : '1');
  });
}

test("in the Agents window, an older empty list from agentsShow can't cancel a newer render the user started", async ({ context, extensionId }) => {
  const { installFakeAgents } = await import('./fakeAgents.js');
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/popup.html`);
  await page.evaluate(() => Promise.all([chrome.storage.local.clear(), chrome.storage.session.clear()]));
  await seedUnlocked(page, { accounts: [], userPlan: 'personal', cloudSession: { user: { id: 'user-me' }, access_token: 't', expires_at: 4102444800000 } });
  await page.goto(`chrome-extension://${extensionId}/popup.html?view=agents&window=1`);
  await expect(page.locator('#agents-detail')).not.toBeEmpty();
  await page.evaluate(() => { SupabaseAuth.getSession = async () => ({ user: { id: 'user-me' } }); });
  await installFakeAgents(page);
  await page.evaluate(() => fakeAgents.addAgent({ name: 'Codex' }));
  await page.evaluate(() => renderAgentsPanel());
  await expect(page.locator('#agents-detail')).toContainText('Codex wants to connect');
  await page.evaluate(async () => {
    const list = Agents.list;
    let answerOld, answerNew, asked;
    const renderAsked = new Promise(r => { asked = r; });
    // agentsShow asks first; then a render of the user's (a tab, a button)
    // asks for its own, which is still loading when the old one arrives.
    Agents.list = () => {
      Agents.list = () => { Agents.list = list; asked(); return new Promise(r => { answerNew = r; }); };
      return new Promise(r => { answerOld = r; });
    };
    const shown = showAgentsAgain();
    await fakeAgents.addAgent({ name: 'Cursor' });
    const drawn = renderAgentsPanel();
    await renderAsked;
    answerOld({ agents: [], requests: [], activity: [], limits: {} });
    await shown;
    answerNew(await list());
    await drawn;
  });
  await page.waitForTimeout(2000);
  expect(page.isClosed()).toBe(false);
  await expect(page.locator('.ag-tab[data-tab=requests] .ag-count')).toHaveText('2');
});

test('a session folder or save failure has help that fits any cause', async ({ context, extensionId }) => {
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/popup.html`);
  const help = await page.evaluate(() => ['no private folder for the session', 'the session couldn\'t be saved']
    .map(why => LoginActivity.help({ action: 'login_attempt', detail: `private.example · ${why}` })));
  for (const text of help) {
    expect(text).toMatch(/Ask the agent why\..*free disk space.*antivirus or other program.*only then.*permissions.*try again/);
    expect(text).not.toMatch(/owns/);
  }
  expect(help[0]).toMatch(/didn’t start signing in/);
  expect(help[1]).toMatch(/signed in, but/);
});

test('a sign-in that never started reads as not started, has help and asks for no help', async ({ context, extensionId }) => {
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/popup.html`);
  const got = await page.evaluate(() => {
    const now = new Date().toISOString();
    const reasons = ['no private folder for the session', 'no browser to sign in with', 'the browser failed',
      'the user hasn\'t approved it yet', 'the user denied it', 'OTPilot couldn\'t be reached', 'ended before it started'];
    const uses = reasons.map((why, i) => ({ id: `u${i}`, agent_id: 'ag1', item_id: `item${i}`, action: 'login_attempt', detail: `private.example · ${why}`, created_at: now }));
    return {
      help: uses.map(u => LoginActivity.help(u)),
      verbs: uses.map(u => activityVerb(u)),
      counts: uses.map(u => LoginActivity.counts(u)),
      noItem: activityVerb({ ...uses[3], item_id: null }),
      helped: reasons.filter(why => LoginActivity.stuck(why)),
      rows: activityRowsHTML([uses[3]], false),
    };
  });
  for (const help of got.help) expect(help).toMatch(/\w/);
  const notStarted = 'Didn’t start signing in to';
  expect(got.verbs).toEqual(['No session saved for', notStarted, 'Tried to sign in to', notStarted, notStarted, notStarted, notStarted]);
  expect(got.counts).toEqual([false, true, true, false, false, false, false]);
  expect(got.noItem).toBe('Didn’t start a sign-in');
  expect(got.rows).toContain(notStarted);
  expect(got.rows).not.toContain('Tried to sign in');
  expect(got.helped).toEqual([]);
});

test('the card goes below whatever OTPilot card holds the corner', async ({ context, extensionId }) => {
  const { run } = await fakeWaiting(context, extensionId, { agents: [{ id: 'ag1', status: 'pending', public_key: '', grants: [] }], requests: [] });
  const site = await context.newPage();
  await site.goto(`${SITE}/blank.html`);
  await site.evaluate(() => {
    for (const [i, id] of ['otpilot-picker', 'otpilot-login-save', 'otpilot-apikey-save'].entries()) {
      const el = document.body.appendChild(document.createElement('div'));
      el.id = id;
      el.style.cssText = `position:fixed;top:${16 + i * 100}px;right:16px;width:200px;height:90px`;
    }
  });
  await site.bringToFront();
  await run();
  await expect(card(site)).toBeVisible();
  expect((await card(site).boundingBox()).y).toBeGreaterThanOrEqual(306);
});
