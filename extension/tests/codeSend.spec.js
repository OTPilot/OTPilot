import { test, expect, seedUnlocked, waitForVault, writeAccounts, TEST_PASSWORD, UNLOCK_MS } from './fixtures.js';
import { press, ui, findUi, unlockFrom } from './pageUi.js';

// One automatic code send per attempt, and split code boxes filled as typed.
// A made-up site on example hosts.

const SITE = 'https://acme.example';
const SECRET = 'JBSWY3DPEHPK3PXP';
const account = { name: 'Acme', email: 'dana@acme.example', secret: SECRET, urls: 'acme.example' };
const head = '<!doctype html><title>Acme</title><body><h1>Two-step verification</h1>';
const FIELD = '<input name=otp autocomplete=one-time-code maxlength=6 inputmode=numeric>';
const FORM = action => `<form method=post action="${action}">${FIELD}<button>Verify</button></form>`;
// Until the send is idle (the code field gone for a while, or 3 minutes).
const idle = popup => expect.poll(async () => Object.values((await sent(popup))[0] || {}).map(s => s.state), { timeout: 15_000 }).toEqual(['idle']);
const ASKED_AGAIN = 'This site is asking for a code again. Fill it from OTPilot, or type it.';

async function vault(context, extensionId, accounts = [account], local = {}) {
  const popup = await context.newPage();
  await popup.goto(`chrome-extension://${extensionId}/popup.html`);
  await popup.evaluate(() => Promise.all([chrome.storage.local.clear(), chrome.storage.session.clear()]));
  await seedUnlocked(popup, { accounts: [], ...local });
  await popup.reload();
  await waitForVault(popup);
  await writeAccounts(popup, accounts);
  return popup;
}
// `pages`: path → html. A POST is recorded and answered by `post(path)`:
// a redirect, or 200.
async function site(context, pages, post = path => ({ redirect: path })) {
  const posts = [];
  await context.route(`${SITE}/**`, async route => {
    const req = route.request(), url = new URL(req.url());
    if (req.method() === 'POST') {
      posts.push([url.pathname, req.postData() || '']);
      const to = post(url.pathname);
      return to?.redirect ? route.fulfill({ status: 303, headers: { location: to.redirect } }) : route.fulfill({ body: '{}' });
    }
    const html = pages[url.pathname];
    return html === undefined ? route.fulfill({ status: 404, body: '' }) : route.fulfill({ contentType: 'text/html', body: head + html });
  });
  return posts;
}
const open = async (context, path) => { const page = await context.newPage(); await page.goto(`${SITE}${path}`); return page; };
const field = page => page.locator('input[name=otp]');
const toastSaying = (page, text) => page.getByText(text, { exact: false });
const learnt = popup => popup.evaluate(async () => {
  const all = await chrome.storage.local.get(null);
  return { strikes: all['noAutoSubmitStrikes:acme.example'] || 0, flagged: !!all['noAutoSubmit:acme.example'] };
});
const sent = popup => popup.evaluate(async () => Object.entries(await chrome.storage.session.get(null)).filter(([k]) => k.startsWith('codeSent:')).map(([, v]) => v));

const REJECTS = { '/2fa': FORM('/2fa') };

test('a code turned down by a reload is sent once: then a notice, and a strike', async ({ context, extensionId }) => {
  const popup = await vault(context, extensionId);
  const posts = await site(context, REJECTS);
  const page = await open(context, '/2fa');
  await expect(toastSaying(page, ASKED_AGAIN)).toBeVisible({ timeout: 10_000 });
  await page.waitForTimeout(6000);
  expect(posts).toHaveLength(1);
  await expect(field(page)).toHaveValue('');
  expect(await learnt(popup)).toEqual({ strikes: 1, flagged: false });
  // The record has no code nor account.
  expect(await sent(popup)).toEqual([{ 'acme.example': expect.objectContaining({ state: 'sent', path: '/2fa', struck: true }) }]);
  expect(JSON.stringify(await sent(popup))).not.toMatch(/JBSW|dana|"\d{6}"/);
});

test('the second send turned down flags the site', async ({ context, extensionId }) => {
  const popup = await vault(context, extensionId);
  const posts = await site(context, REJECTS);
  for (let i = 1; i <= 2; i++) {
    const page = await open(context, '/2fa'); // (another tab: its own attempt)
    await expect(toastSaying(page, ASKED_AGAIN)).toBeVisible({ timeout: 10_000 });
    await page.close();
  }
  expect(posts).toHaveLength(2);
  await expect.poll(() => learnt(popup)).toEqual({ strikes: 1 + 0, flagged: true });
});

for (const [how, post] of [
  ['another path', () => ({ redirect: '/2fa-again' })],
  ['a page in between', path => ({ redirect: path === '/2fa' ? '/wait' : '/2fa-again' })],
]) {
  test(`turned down through ${how}: still sent once`, async ({ context, extensionId }) => {
    await vault(context, extensionId);
    const posts = await site(context, {
      '/2fa': FORM('/2fa'), '/2fa-again': FORM('/2fa'),
      '/wait': '<p>One moment…</p><script>setTimeout(() => location.replace("/2fa-again"), 1200)</script>',
    }, post);
    const page = await open(context, '/2fa');
    await expect(toastSaying(page, ASKED_AGAIN)).toBeVisible({ timeout: 12_000 });
    await page.waitForTimeout(3000);
    expect(posts).toHaveLength(1);
  });
}

test('a code that was taken: the next sign-in is filled after the user does something', async ({ context, extensionId }) => {
  const popup = await vault(context, extensionId);
  const posts = await site(context, { '/2fa': FORM('/2fa'), '/home': '<p>Welcome</p>' }, () => ({ redirect: '/home' }));
  const page = await open(context, '/2fa');
  await expect(page).toHaveURL(`${SITE}/home`, { timeout: 8000 });
  await idle(popup);
  await page.goto(`${SITE}/2fa`);
  await page.waitForTimeout(2000);
  expect(posts).toHaveLength(1); // not on its own
  await field(page).click();
  await expect.poll(() => posts.length, { timeout: 8000 }).toBe(2);
  expect(await learnt(popup)).toEqual({ strikes: 0, flagged: false });
});

test('two tabs of the site each get their own attempt', async ({ context, extensionId }) => {
  await vault(context, extensionId);
  const posts = await site(context, { '/2fa': FORM('/2fa'), '/home': '<p>Welcome</p>' }, () => ({ redirect: '/home' }));
  await open(context, '/2fa');
  await open(context, '/2fa');
  await expect.poll(() => posts.length, { timeout: 10_000 }).toBe(2);
});

test('the record survives the service worker stopping', async ({ context, extensionId }) => {
  await vault(context, extensionId);
  const posts = await site(context, REJECTS);
  const page = await context.newPage();
  await page.goto(`${SITE}/2fa`);
  await expect.poll(() => posts.length, { timeout: 8000 }).toBe(1);
  const cdp = await context.newCDPSession(page);
  await cdp.send('ServiceWorker.enable');
  await cdp.send('ServiceWorker.stopAllWorkers');
  await page.reload();
  await page.waitForTimeout(4000);
  expect(posts).toHaveLength(1);
  await expect(field(page)).toHaveValue('');
});

test('after a code turned down, a pick and Fill Page fill without sending', async ({ context, extensionId }) => {
  const other = { ...account, name: 'Acme work', secret: 'MFRGGZDFMZTWQ2LK' };
  const popup = await vault(context, extensionId, [account, other]);
  const posts = await site(context, REJECTS);
  const page = await open(context, '/2fa');
  await press((await ui(page, 'picker')).locator('.otpilot-fill-btn').first());
  await expect.poll(() => posts.length, { timeout: 8000 }).toBe(1);
  await expect(toastSaying(page, ASKED_AGAIN)).toBeVisible({ timeout: 10_000 });
  await press((await ui(page, 'picker')).locator('.otpilot-fill-btn').first());
  await expect(field(page)).toHaveValue(/^\d{6}$/);
  await expect(toastSaying(page, 'press Enter')).toBeVisible();
  await field(page).fill('');
  const id = await popup.evaluate(async () => (await VaultAccounts.load(await VaultKeys.getKey()))[1]._id);
  await popup.evaluate(async id => {
    const [tab] = await chrome.tabs.query({ url: 'https://acme.example/*' });
    await chrome.runtime.sendMessage({ action: 'vaultAllowCode', tabId: tab.id, id });
    await chrome.tabs.sendMessage(tab.id, { action: 'fill', id });
  }, id);
  await expect(field(page)).toHaveValue(/^\d{6}$/);
  await page.waitForTimeout(2000);
  expect(posts).toHaveLength(1);
});

test('an app that draws its form again is not filled nor sent to again', async ({ context, extensionId }) => {
  await vault(context, extensionId);
  const posts = await site(context, { '/spa': `<div id=app></div><script>
    const app = document.getElementById('app');
    function draw() {
      app.innerHTML = '<form>${FIELD}<button>Verify</button></form>';
      app.querySelector('form').onsubmit = e => { e.preventDefault(); fetch('/check', { method: 'POST', body: 'x' }); app.innerHTML = 'Checking…'; setTimeout(draw, 800); };
    }
    draw();</script>` }, () => null);
  const page = await open(context, '/spa');
  await expect.poll(() => posts.length, { timeout: 8000 }).toBe(1);
  await page.waitForTimeout(3000);
  expect(posts).toHaveLength(1);
  await expect(field(page)).toHaveValue('');
});

for (const [how, handler] of [
  ['a submit', "f.onsubmit = e => { e.preventDefault(); fetch('/api', { method: 'POST', body: 'submit' }); }; i.oninput = () => { if (i.value.length === 6) f.requestSubmit(); };"],
  ['leaving the page', "f.onsubmit = e => { e.preventDefault(); fetch('/api', { method: 'POST', body: 'clicked' }); }; i.oninput = () => { if (i.value.length === 6) { fetch('/api', { method: 'POST', body: 'gone', keepalive: true }); location.href = '/home'; } };"],
  ['a request of its own', "f.onsubmit = e => { e.preventDefault(); fetch('/api', { method: 'POST', body: 'clicked' }); }; i.oninput = () => { if (i.value.length === 6) fetch('/api', { method: 'POST', body: 'last-digit' }); };"],
]) {
  test(`a site that sends on the last digit with ${how} is sent once`, async ({ context, extensionId }) => {
    await vault(context, extensionId);
    const posts = await site(context, {
      '/auto': `<form>${FIELD}<button>Verify</button></form><script>const f = document.querySelector('form'), i = f.querySelector('input'); ${handler}</script>`,
      '/home': '<p>Welcome</p>',
    }, () => null);
    await open(context, '/auto');
    await expect.poll(() => posts.length, { timeout: 8000 }).toBeGreaterThan(0);
    await new Promise(r => setTimeout(r, 2000));
    expect(posts).toHaveLength(1);
    expect(posts[0][1]).not.toBe('clicked');
  });
}

test('a site that sends by itself and answers late: two attempts before OTPilot stops clicking there', async ({ context, extensionId }) => {
  const popup = await vault(context, extensionId);
  const posts = [];
  await context.route(`${SITE}/**`, async route => {
    const req = route.request();
    if (req.method() === 'POST') {
      posts.push(req.postData());
      await new Promise(r => setTimeout(r, 1500));
      return route.fulfill({ body: '{}' });
    }
    return route.fulfill({ contentType: 'text/html', body: `${head}<form>${FIELD}<button>Verify</button></form><script>
      const f = document.querySelector('form'), i = f.querySelector('input');
      const send = how => fetch('/api', { method: 'POST', body: how });
      f.onsubmit = e => { e.preventDefault(); send('clicked'); };
      i.oninput = () => { if (i.value.length === 6) send('last-digit'); };</script>` });
  });
  const first = await open(context, '/auto');
  await expect.poll(() => learnt(popup), { timeout: 12_000 }).toEqual({ strikes: 1, flagged: false });
  expect(posts).toEqual(['last-digit', 'clicked']); // (the late answer: not seen in time)
  await first.close();
  const second = await open(context, '/auto'); // another tab, another attempt
  await expect.poll(() => learnt(popup), { timeout: 12_000 }).toEqual({ strikes: 1, flagged: true });
  await second.close();
  posts.length = 0;
  await open(context, '/auto');
  await new Promise(r => setTimeout(r, 4000));
  expect(posts).toEqual(['last-digit']);
});

test('with sending turned off, the claim is released', async ({ context, extensionId }) => {
  const popup = await vault(context, extensionId, [account], { autoSubmit: false });
  const posts = await site(context, REJECTS);
  const page = await open(context, '/2fa');
  await expect(field(page)).toHaveValue(/^\d{6}$/);
  await expect.poll(() => sent(popup), { timeout: 10_000 }).toEqual([]);
  expect(posts).toEqual([]);
});

// ── Split boxes ──────────────────────────────────────────────────────────

const boxes = (first = 'autocomplete=one-time-code', rest = first) =>
  `<form onsubmit="event.preventDefault()">${[...Array(6)].map((_, i) => `<input class=d ${i ? rest : first} maxlength=1 inputmode=numeric>`).join('')}<button>Verify</button></form>`;
const shown = page => page.locator('.d').evaluateAll(els => els.map(e => e.value).join(''));
const eachOne = page => page.locator('.d').evaluateAll(els => els.map(e => e.value.length));
const CASES = {
  'a state fed by keydown': `const st = []; all.forEach((e, i) => e.addEventListener('keydown', k => { if (/^\\d$/.test(k.key)) st[i] = k.key; })); window.state = () => st.join('');`,
  'a handler that wants a digit keyCode': `const st = []; all.forEach((e, i) => e.addEventListener('keydown', k => { if (k.keyCode >= 48 && k.keyCode <= 57 && k.code === 'Digit' + k.key) st[i] = k.key; else k.preventDefault(); })); window.state = () => st.join('');`,
  'one fed by beforeinput data': `const st = []; all.forEach((e, i) => e.addEventListener('beforeinput', k => { st[i] = k.data; })); window.state = () => st.join('');`,
  'one that moves the focus on': `all.forEach((e, i) => e.addEventListener('input', () => all[i + 1]?.focus())); window.state = () => all.map(e => e.value).join('');`,
  'one that takes the key and writes it itself': `const st = []; all.forEach((e, i) => e.addEventListener('keydown', k => { if (!/^\\d$/.test(k.key)) return; k.preventDefault(); e.value = k.key; st[i] = k.key; all[i + 1]?.focus(); })); window.state = () => st.join('');`,
  'one that takes the key and writes nothing': `all.forEach(e => e.addEventListener('keydown', k => k.preventDefault())); window.state = () => all.map(e => e.value).join('');`,
  'one that spreads what is pasted': `all.forEach((e, i) => e.addEventListener('input', () => { const v = e.value; if (v.length > 1) [...v].forEach((c, j) => { if (all[i + j]) all[i + j].value = c; }); })); window.state = () => all.map(e => e.value).join('');`,
};
for (const [name, script] of Object.entries(CASES)) {
  test(`split boxes, ${name}: all six digits`, async ({ context, extensionId }) => {
    await vault(context, extensionId, [account], { autoSubmit: false });
    await site(context, { '/split': `${boxes()}<script>const all = [...document.querySelectorAll('.d')]; ${script}</script>` });
    const page = await open(context, '/split');
    await expect.poll(() => eachOne(page)).toEqual([1, 1, 1, 1, 1, 1]);
    expect(await page.evaluate(() => window.state())).toBe(await shown(page));
  });
}

test('split boxes where only the first says one-time code are one code', async ({ context, extensionId }) => {
  await vault(context, extensionId, [account], { autoSubmit: false });
  await site(context, { '/split': boxes('autocomplete=one-time-code', 'autocomplete=off') });
  const page = await open(context, '/split');
  await expect.poll(() => eachOne(page)).toEqual([1, 1, 1, 1, 1, 1]);
});

// ── A code by email ──────────────────────────────────────────────────────

test('an email code the site turns down: the next one waits in OTPilot, not written', async ({ context, extensionId }) => {
  const popup = await vault(context, extensionId, [], { emailAutoFill: true });
  const entries = [];
  const mail = (code, minutesAgo, id) => `<entry><title>Your Acme code</title><summary>Your verification code is ${code}.</summary>
    <link rel="alternate" href="https://mail.google.com/mail?message_id=${id}" type="text/html" />
    <issued>${new Date(Date.now() - minutesAgo * 60000).toISOString()}</issued>
    <author><name>Acme</name><email>noreply@acme.example</email></author></entry>`;
  await context.route('https://mail.google.com/**', route => (new URL(route.request().url()).pathname === '/mail/u/0/feed/atom'
    ? route.fulfill({ contentType: 'application/atom+xml', body: `<?xml version="1.0"?><feed xmlns="http://purl.org/atom/ns#">${entries.join('')}</feed>` })
    : route.fulfill({ status: 401, body: '' })));
  entries.push(mail('482913', 2, 'a1'));
  let loads = 0;
  await context.route(`${SITE}/**`, route => {
    loads++;
    route.fulfill({ contentType: 'text/html', body: `${head}${FIELD}<script>const i = document.querySelector('input');
      i.oninput = () => { if (i.value.length === 6) { location.href = '/mail?n=${loads}'; } };</script>` });
  });
  const page = await context.newPage();
  await page.goto(`${SITE}/mail?n=0`);
  await expect.poll(() => loads, { timeout: 10_000 }).toBe(2);
  entries.unshift(mail('730164', 0, 'a2'));
  await expect(toastSaying(page, ASKED_AGAIN)).toBeVisible({ timeout: 10_000 });
  await expect.poll(() => popup.evaluate(async () => Object.values((await chrome.storage.session.get('webmailOffers')).webmailOffers || {}).map(o => o.code)), { timeout: 15_000 }).toContain('730164');
  await expect(field(page)).toHaveValue('');
  expect(loads).toBe(2);
});

// ── Astra's four cases ───────────────────────────────────────────────────

test('boxes that send on the last digit and empty themselves are written once', async ({ context, extensionId }) => {
  await vault(context, extensionId, [account], { autoSubmit: false });
  await site(context, { '/split': `${boxes()}<script>
    const all = [...document.querySelectorAll('.d')], f = document.querySelector('form'); window.sends = [];
    all[5].addEventListener('input', () => { if (all[5].value) f.requestSubmit(); });
    f.addEventListener('submit', e => { e.preventDefault(); sends.push(all.map(b => b.value).join('')); all.forEach(b => b.value = ''); });
  </script>` });
  const page = await open(context, '/split');
  await expect.poll(() => page.evaluate(() => sends.length)).toBeGreaterThan(0);
  await page.waitForTimeout(2000);
  expect(await page.evaluate(() => sends)).toEqual([expect.stringMatching(/^\d{6}$/)]);
  expect(await shown(page)).toBe('');
});

test('without a claim nothing is written on its own, and nothing is sent', async ({ context, extensionId }) => {
  await vault(context, extensionId);
  await context.serviceWorkers()[0].evaluate(() => {
    const real = codeSend;
    codeSend = (sender, msg) => (msg.op === 'claim' ? Promise.resolve({}) : real(sender, msg));
  });
  const posts = await site(context, { '/auto': `<form method=post action=/auto>${FIELD}<button>Verify</button></form>
    <script>const i = document.querySelector('input'); i.oninput = () => { if (i.value.length === 6) i.form.submit(); };</script>` });
  const page = await open(context, '/auto');
  await page.waitForTimeout(3000);
  await expect(field(page)).toHaveValue('');
  expect(posts).toEqual([]);
});

test('a page of another site in between neither reads nor forgets the send', async ({ context, extensionId }) => {
  await vault(context, extensionId);
  await context.route('https://other.example/**', route => route.fulfill({ contentType: 'text/html',
    body: `<!doctype html><title>Wait</title><p>One moment…</p><script>setTimeout(() => location.replace('${SITE}/2fa-again'), 4500)</script>` }));
  const posts = await site(context, { '/2fa': FORM('/2fa'), '/2fa-again': FORM('/2fa') }, () => ({ redirect: 'https://other.example/wait' }));
  const page = await open(context, '/2fa');
  await expect(toastSaying(page, ASKED_AGAIN)).toBeVisible({ timeout: 15_000 });
  await page.waitForTimeout(2000);
  expect(posts).toHaveLength(1);
});

test('signed in within the same page and address: a later sign-in is filled and sent', async ({ context, extensionId }) => {
  const popup = await vault(context, extensionId);
  const posts = await site(context, { '/spa': `<div id=app></div><script>
    const app = document.getElementById('app');
    window.signOut = () => {
      app.innerHTML = '<form>${FIELD}<button>Verify</button></form>';
      app.querySelector('form').onsubmit = e => { e.preventDefault(); fetch('/check', { method: 'POST', body: 'x' }); app.innerHTML = '<button id=out onclick=signOut()>Sign out</button>'; };
    };
    signOut();</script>` }, () => null);
  const page = await open(context, '/spa');
  await expect.poll(() => posts.length, { timeout: 8000 }).toBe(1);
  await idle(popup);
  await page.locator('#out').click(); // a real click, which draws the form again
  await expect.poll(() => posts.length, { timeout: 10_000 }).toBe(2);
});

// ── Only the user's gesture lets another one go ──────────────────────────

const twoStep = { '/2fa': FORM('/2fa'), '/2fa/second': FORM('/2fa/second'), '/home': '<p>Welcome</p>' };

test('two sign-ins with two code steps each: no strike, the site never flagged', async ({ context, extensionId }) => {
  const popup = await vault(context, extensionId);
  const posts = await site(context, twoStep, path => ({ redirect: path === '/2fa' ? '/2fa/second' : '/home' }));
  const page = await context.newPage();
  for (let login = 1; login <= 2; login++) {
    await page.goto(`${SITE}/2fa`);
    if (login > 1) await field(page).click();
    await expect.poll(() => posts.length, { timeout: 8000 }).toBe(2 * login - 1);
    // The second step waits for the user: they fill it from the field.
    await expect(page).toHaveURL(`${SITE}/2fa/second`);
    await expect(toastSaying(page, ASKED_AGAIN)).toBeVisible();
    await field(page).fill('123456');
    await page.getByRole('button', { name: 'Verify' }).click();
    await expect(page).toHaveURL(`${SITE}/home`);
    await idle(popup);
  }
  expect(posts).toHaveLength(4);
  expect(await learnt(popup)).toEqual({ strikes: 0, flagged: false });
});

for (const clickInApp of [true, false]) {
  test(`provider, app, provider ${clickInApp ? 'with' : 'without'} a click in the app`, async ({ context, extensionId }) => {
    const popup = await vault(context, extensionId);
    await context.route('https://app.other.example/**', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>App</title><button>Open report</button>' }));
    const posts = await site(context, { '/2fa': FORM('/2fa') }, () => ({ redirect: 'https://app.other.example/' }));
    const page = await open(context, '/2fa');
    await expect(page).toHaveURL('https://app.other.example/', { timeout: 8000 });
    await idle(popup);
    if (clickInApp) await page.getByRole('button').click();
    await page.waitForTimeout(500);
    await page.goto(`${SITE}/2fa`);
    await page.waitForTimeout(3000);
    expect(posts).toHaveLength(clickInApp ? 2 : 1);
    expect(await learnt(popup)).toEqual({ strikes: 0, flagged: false });
  });
}

test('a rejection with a countdown on screen, past 3 minutes: still one send', async ({ context, extensionId }) => {
  const popup = await vault(context, extensionId);
  const posts = await site(context, { '/2fa': `${FORM('/2fa')}<p id=t>0</p><script>setInterval(() => t.textContent++, 500)</script>` });
  const page = await open(context, '/2fa');
  await expect(toastSaying(page, ASKED_AGAIN)).toBeVisible({ timeout: 10_000 });
  // The 3 minutes go by (in the record, and for the page's clock).
  await popup.evaluate(async () => {
    const [[key, all]] = Object.entries(await chrome.storage.session.get(null)).filter(([k]) => k.startsWith('codeSent:'));
    for (const s of Object.values(all)) s.at -= 181_000;
    await chrome.storage.session.set({ [key]: all });
  });
  await page.clock.install();
  await page.clock.fastForward('04:00');
  await page.waitForTimeout(3000);
  expect(posts).toHaveLength(1);
  expect(await learnt(popup)).toEqual({ strikes: 1, flagged: false });
});

for (const [how, pages] of [
  ['a 4.5 s page in between', { '/wait': '<p>One moment…</p><script>setTimeout(() => location.replace("/2fa-again"), 4500)</script>', '/2fa-again': FORM('/2fa') }],
  ['a form drawn 4 s after loading', { '/wait': `<div id=app></div><script>setTimeout(() => app.innerHTML = '${FORM('/2fa')}', 4000)</script>` }],
]) {
  test(`${how}: still one send`, async ({ context, extensionId }) => {
    const popup = await vault(context, extensionId);
    const posts = await site(context, { '/2fa': FORM('/2fa'), ...pages }, () => ({ redirect: '/wait' }));
    const page = await open(context, '/2fa');
    await page.waitForTimeout(9000);
    expect(posts).toHaveLength(1);
    await expect(field(page)).toHaveValue('');
    expect(await learnt(popup)).toMatchObject({ flagged: false });
  });
}

test('reloaded by the user, a click in the field fills it; typing or a button of the form keeps it for them', async ({ context, extensionId }) => {
  const popup = await vault(context, extensionId);
  const posts = await site(context, REJECTS);
  const page = await open(context, '/2fa');
  await expect(toastSaying(page, ASKED_AGAIN)).toBeVisible({ timeout: 10_000 });
  const expire = () => popup.evaluate(async () => {
    // (The first rejection struck once: cleared, to see each send.)
    await chrome.storage.local.remove(['noAutoSubmit:acme.example', 'noAutoSubmitStrikes:acme.example']);
    const [[key, all]] = Object.entries(await chrome.storage.session.get(null)).filter(([k]) => k.startsWith('codeSent:'));
    for (const s of Object.values(all)) s.at -= 181_000;
    await chrome.storage.session.set({ [key]: all });
  });
  const reloadIdle = async () => { await expire(); await page.reload(); await page.waitForTimeout(1500); };
  // Typing: they're sending. Nothing filled over it, and the next page is held.
  await reloadIdle();
  await field(page).focus();
  await page.keyboard.type('12');
  await page.waitForTimeout(1000);
  await expect(field(page)).toHaveValue('12');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(2500);
  expect(posts.map(p => p[1])).toEqual([expect.stringMatching(/^otp=\d{6}$/), 'otp=12']);
  await expect(field(page)).toHaveValue('');
  // A button of the form: the same.
  await reloadIdle();
  await page.getByRole('button', { name: 'Verify' }).click();
  await page.waitForTimeout(3000);
  expect(posts.map(p => p[1]).slice(2)).toEqual(['otp=']);
  await expect(field(page)).toHaveValue('');
  expect(await learnt(popup)).toEqual({ strikes: 0, flagged: false });
  // Reloaded, and a click in the empty field: filled and sent.
  await reloadIdle();
  await expect(field(page)).toHaveValue('');
  await field(page).click();
  await expect.poll(() => posts.length, { timeout: 8000 }).toBe(4);
  expect(posts[3][1]).toMatch(/^otp=\d{6}$/);
});

test('typing a code by hand with nothing sent before holds nothing', async ({ context, extensionId }) => {
  const popup = await vault(context, extensionId, [account], { autoFillCodes: false });
  await site(context, REJECTS);
  const page = await open(context, '/2fa');
  await field(page).focus();
  await page.keyboard.type('123456');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(2000);
  expect(await sent(popup)).toEqual([]);
});

test('ordinary pages send no message per click', async ({ context, extensionId }) => {
  await vault(context, extensionId);
  const worker = context.serviceWorkers()[0];
  await worker.evaluate(() => {
    globalThis.__codeSends = [];
    const real = codeSend;
    codeSend = (sender, msg) => { __codeSends.push(msg.op); return real(sender, msg); };
  });
  await site(context, { '/plain': '<button>One</button><input name=q>' });
  const page = await open(context, '/plain');
  await page.waitForTimeout(1500);
  for (let i = 0; i < 10; i++) { await page.getByRole('button').click(); await page.locator('input').press('a'); }
  await page.waitForTimeout(500);
  expect(await worker.evaluate(() => __codeSends)).toEqual(['state']); // once, on load
});

test('a click held for the page\'s own requests, with nothing happening, says to press Enter', async ({ context, extensionId }) => {
  await vault(context, extensionId);
  const posts = await site(context, { '/chatty': `<form method=post action=/chatty>${FIELD}<button>Verify</button></form>
    <script>setInterval(() => fetch('/beacon'), 50);</script>`, '/beacon': 'ok' });
  const page = await open(context, '/chatty');
  await expect(field(page)).toHaveValue(/^\d{6}$/);
  await expect(toastSaying(page, 'press Enter')).toBeVisible({ timeout: 10_000 });
  expect(posts).toEqual([]);
});

test('a field that groups its digits a moment later is still sent', async ({ context, extensionId }) => {
  await vault(context, extensionId);
  const posts = await site(context, { '/spaced': `<form method=post action=/spaced><input name=otp autocomplete=one-time-code maxlength=7><button>Verify</button></form>
    <script>const i = document.querySelector('input'); i.addEventListener('input', () => setTimeout(() => { const d = i.value.replace(/\\D/g, ''); if (d.length === 6) i.value = d.slice(0, 3) + ' ' + d.slice(3); }, 100));</script>` }, () => null);
  await open(context, '/spaced');
  await expect.poll(() => posts.length, { timeout: 8000 }).toBe(1);
});

// ── A password asked for in OTPilot starts a new attempt ─────────────────

const withPassword = { ...account, password: 'demo-only-1' };
const LOGIN = '<form method=post action=/login><input name=email autocomplete=username><input name=password type=password><button>Sign in</button></form>';
// The first code is turned down (back to the sign-in); the next is taken.
async function signInSite(context, { beforeBack = async () => {} } = {}) {
  const posts = [];
  await context.route(`${SITE}/**`, async route => {
    const req = route.request(), path = new URL(req.url()).pathname;
    if (req.method() === 'POST') {
      posts.push(path);
      if (path === '/login') return route.fulfill({ status: 303, headers: { location: '/2fa' } });
      const first = posts.filter(p => p === '/2fa').length === 1;
      if (first) await beforeBack();
      return route.fulfill({ status: 303, headers: { location: first ? '/login' : '/home' } });
    }
    const html = { '/login': LOGIN, '/2fa': FORM('/2fa'), '/home': '<p>Welcome</p>' }[path];
    return html === undefined ? route.fulfill({ status: 404, body: '' }) : route.fulfill({ contentType: 'text/html', body: head.replace('Two-step verification', 'Acme') + html });
  });
  return posts;
}
const codes = posts => posts.filter(p => p === '/2fa').length;
const choice = async page => (await ui(page, 'offer')).locator('.otpilot-login-choice');

for (const [when, wait] of [['at once', 0], ['later', 5000]]) {
  test(`turned down and back at the sign-in, picked again ${when}: one more code is sent, and in`, async ({ context, extensionId }) => {
    const popup = await vault(context, extensionId, [withPassword]);
    const posts = await signInSite(context);
    const page = await open(context, '/login');
    await press(await choice(page));
    await expect.poll(() => posts, { timeout: 10_000 }).toEqual(['/login', '/2fa']);
    await expect(page).toHaveURL(`${SITE}/login`);
    await page.waitForTimeout(wait);
    await press(await choice(page));
    await expect(page).toHaveURL(`${SITE}/home`, { timeout: 10_000 });
    expect(posts).toEqual(['/login', '/2fa', '/login', '/2fa']);
    expect(await learnt(popup)).toEqual({ strikes: 0, flagged: false });
  });
}

test('the same, unlocking from the card', async ({ context, extensionId }) => {
  const popup = await vault(context, extensionId, [withPassword]);
  const posts = await signInSite(context, { beforeBack: () => popup.evaluate(() => VaultLock.lock()) });
  const page = await open(context, '/login');
  await press(await choice(page));
  await expect.poll(() => codes(posts), { timeout: 10_000 }).toBe(1);
  await expect(page).toHaveURL(`${SITE}/login`);
  await unlockFrom(context, (await ui(page, 'offer')).locator('.otpilot-login-unlock'), TEST_PASSWORD);
  await expect(page).toHaveURL(`${SITE}/home`, { timeout: UNLOCK_MS });
  expect(codes(posts)).toBe(2);
});

test('a sign-in on load is not the user asking: one code, however it loops', async ({ context, extensionId }) => {
  const popup = await vault(context, extensionId, [withPassword], { autoSignInOnLoad: true });
  const posts = await signInSite(context, {
    // (Its own pause once per site lifted, to loop.)
    beforeBack: () => popup.evaluate(async () => chrome.storage.session.remove(
      Object.keys(await chrome.storage.session.get(null)).filter(k => k.startsWith('autoSignIn:')))),
  });
  const page = await open(context, '/login');
  await expect.poll(() => posts.filter(p => p === '/login').length, { timeout: 10_000 }).toBe(2);
  await page.waitForTimeout(3000);
  expect(codes(posts)).toBe(1);
});

test('the same in an app that stays on its page', async ({ context, extensionId }) => {
  await vault(context, extensionId, [withPassword]);
  const posts = await site(context, { '/spa': `<div id=app></div><script>
    const app = document.getElementById('app');
    const send = (what, then) => e => { e.preventDefault(); fetch('/' + what, { method: 'POST', body: 'x' }).then(then); app.innerHTML = 'Checking…'; };
    let tries = 0;
    function login() {
      app.innerHTML = '<form><input name=email autocomplete=username><input name=password type=password><button>Sign in</button></form>';
      app.querySelector('form').onsubmit = send('login', code);
    }
    function code() {
      app.innerHTML = '<form>${FIELD}<button>Verify</button></form>';
      app.querySelector('form').onsubmit = send('code', () => (++tries === 1 ? login() : app.innerHTML = 'Welcome'));
    }
    login();</script>` }, () => null);
  const page = await open(context, '/spa');
  await press(await choice(page));
  await expect.poll(() => posts.map(p => p[0]), { timeout: 10_000 }).toEqual(['/login', '/code']);
  await press(await choice(page));
  await expect(page.locator('#app')).toHaveText('Welcome', { timeout: 10_000 });
  expect(posts.map(p => p[0])).toEqual(['/login', '/code', '/login', '/code']);
});

// ── Astra over 0445e6d ───────────────────────────────────────────────────

for (const autoSubmit of [true, false]) {
  test(`boxes that send from change, ${autoSubmit ? 'with' : 'without'} auto-submit: one request`, async ({ context, extensionId }) => {
    await vault(context, extensionId, [account], { autoSubmit });
    const posts = await site(context, { '/split': `${boxes().replace('onsubmit="event.preventDefault()"', '')}<script>
      const all = [...document.querySelectorAll('.d')], f = document.querySelector('form');
      all.forEach(b => b.addEventListener('change', () => { if (all.every(x => x.value)) f.requestSubmit(); }));
      f.addEventListener('submit', e => { e.preventDefault(); fetch('/api', { method: 'POST', body: all.map(x => x.value).join('') }); });
    </script>` }, () => null);
    await open(context, '/split');
    await expect.poll(() => posts.length, { timeout: 8000 }).toBeGreaterThan(0);
    await new Promise(r => setTimeout(r, 2000));
    expect(posts.map(p => p[1])).toEqual([expect.stringMatching(/^\d{6}$/)]);
  });
}

// The code takes a while to come.
const slowCode = context => context.serviceWorkers()[0].evaluate(() => {
  const real = codeFor;
  codeFor = async (...args) => { await new Promise(r => setTimeout(r, 1500)); return real(...args); };
});

for (const how of ['on load', 'after a click']) {
  test(`typing while the code is on its way, ${how}: what was typed stays`, async ({ context, extensionId }) => {
    const popup = await vault(context, extensionId);
    const posts = await site(context, REJECTS);
    await slowCode(context);
    const page = await open(context, '/2fa');
    if (how === 'after a click') {
      await expect.poll(() => posts.length, { timeout: 10_000 }).toBe(1);
      await expect(toastSaying(page, ASKED_AGAIN)).toBeVisible({ timeout: 10_000 });
      await popup.evaluate(async () => {
        const [[key, all]] = Object.entries(await chrome.storage.session.get(null)).filter(([k]) => k.startsWith('codeSent:'));
        for (const s of Object.values(all)) s.at -= 181_000;
        await chrome.storage.session.set({ [key]: all });
      });
      await page.reload();
      await page.waitForTimeout(1000);
    } else await page.waitForTimeout(700);
    await field(page).click();
    await page.keyboard.type('98');
    await page.waitForTimeout(3000);
    await expect(field(page)).toHaveValue('98');
    expect(posts).toHaveLength(how === 'after a click' ? 1 : 0);
  });
}

test('telemetry and a slow way in, twice: the site is never flagged', async ({ context, extensionId }) => {
  test.setTimeout(90_000);
  const popup = await vault(context, extensionId);
  await context.route(`${SITE}/**`, route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/beacon') return new Promise(r => setTimeout(r, 1000)).then(() => route.fulfill({ body: 'ok' }));
    return route.fulfill({ contentType: 'text/html', body: `${head}<div id=app><form>${FIELD}<button>Verify</button></form></div><script>
      const i = document.querySelector('input'), f = document.querySelector('form');
      i.addEventListener('input', () => { if (i.value.length === 6) fetch('/beacon'); });
      f.onsubmit = e => { e.preventDefault(); setTimeout(() => app.innerHTML = 'Welcome', 7000); };</script>` });
  });
  for (let login = 1; login <= 2; login++) {
    const page = await context.newPage();
    await page.goto(`${SITE}/slow`);
    await expect(page.locator('#app')).toHaveText('Welcome', { timeout: 15_000 });
    await idle(popup).catch(async () => expect(await sent(popup)).toEqual([]));
    expect(await learnt(popup)).toEqual({ strikes: 0, flagged: false });
    await page.close();
  }
});

test('a code at one site, then at another, then back: one send each, both kept', async ({ context, extensionId }) => {
  const other = { ...account, name: 'Other', urls: 'other.example', secret: 'MFRGGZDFMZTWQ2LK' };
  const popup = await vault(context, extensionId, [account, other]);
  const sends = [];
  await context.route(/https:\/\/(acme|other)\.example\//, route => {
    const req = route.request(), url = new URL(req.url());
    if (req.method() === 'POST') {
      sends.push(url.hostname);
      return route.fulfill({ status: 303, headers: { location: url.hostname === 'acme.example' ? 'https://other.example/2fa' : `${SITE}/2fa` } });
    }
    return route.fulfill({ contentType: 'text/html', body: head + FORM('/2fa') });
  });
  const page = await open(context, '/2fa');
  await expect(toastSaying(page, ASKED_AGAIN)).toBeVisible({ timeout: 15_000 });
  await page.waitForTimeout(2000);
  expect(sends).toEqual(['acme.example', 'other.example']);
  expect(Object.keys((await sent(popup))[0]).sort()).toEqual(['acme.example', 'other.example']);
});

// ── A flag set before stays ──────────────────────────────────────────────

const flagOf = popup => popup.evaluate(async () => !!(await chrome.storage.local.get('noAutoSubmit:acme.example'))['noAutoSubmit:acme.example']);

test('a site flagged before: a send by hand turned down and then the way in leave the flag', async ({ context, extensionId }) => {
  const popup = await vault(context, extensionId);
  // (As a flagged site is: the strike it was flagged with kept.)
  await popup.evaluate(() => chrome.storage.local.set({ 'noAutoSubmit:acme.example': true, 'noAutoSubmitStrikes:acme.example': 1 }));
  let tries = 0;
  const posts = await site(context, { '/2fa': FORM('/2fa'), '/home': '<p>Welcome</p>' }, () => ({ redirect: ++tries === 1 ? '/2fa' : '/home' }));
  const page = await open(context, '/2fa');
  await expect(field(page)).toHaveValue(/^\d{6}$/); // filled, not clicked
  await field(page).press('Enter'); // by hand: turned down
  await expect(toastSaying(page, ASKED_AGAIN)).toBeVisible({ timeout: 10_000 });
  await field(page).fill('123456');
  await field(page).press('Enter'); // in
  await expect(page).toHaveURL(`${SITE}/home`);
  await idle(popup);
  expect(posts).toHaveLength(2);
  expect(await flagOf(popup)).toBe(true);
  await expect(toastSaying(page, "Won't try again")).toHaveCount(0);
});

test('a strike from before: a slow second attempt sets the flag, and its way in takes it back', async ({ context, extensionId }) => {
  const popup = await vault(context, extensionId);
  await popup.evaluate(() => chrome.storage.local.set({ 'noAutoSubmitStrikes:acme.example': 1 }));
  await site(context, { '/slow': `<div id=app><form>${FIELD}<button>Verify</button></form></div><script>
    document.querySelector('form').onsubmit = e => { e.preventDefault(); setTimeout(() => app.innerHTML = 'Welcome', 7500); };</script>` }, () => null);
  const page = await open(context, '/slow');
  await expect.poll(() => flagOf(popup), { timeout: 10_000 }).toBe(true);
  await expect(toastSaying(page, "Won't try again")).toBeVisible();
  await expect(page.locator('#app')).toHaveText('Welcome', { timeout: 10_000 });
  await idle(popup);
  expect(await learnt(popup)).toEqual({ strikes: 0, flagged: false });
});
