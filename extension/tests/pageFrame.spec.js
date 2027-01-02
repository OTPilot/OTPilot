import { test, expect, seedUnlocked, waitForVault, writeAccounts, TEST_PASSWORD, UNLOCK_MS } from './fixtures.js';
import { ui, findUi, press, unlockFrom, confirmFrom } from './pageUi.js';

// OTPilot's login offer and dropdown are a frame of the extension's
// (pageFrame.js, frame.js). The rule: a click fills when the offer is in full
// view as OTPilot drew it and the user's pointer or focus is on it. Made-up
// sites and accounts.

const SITE = 'https://acme.example';
const PASSWORD = 'demo-only-1';
const acme = { name: 'Acme', email: 'dana@acme.example', secret: '', urls: 'acme.example', password: PASSWORD };
const FORM = '<form><input name="email" autocomplete="username"><input type="password" name="password" autocomplete="current-password">'
  + '<button>Sign in</button></form><script>document.querySelector("form").onsubmit = e => e.preventDefault()</script>';
const MASK = 'linear-gradient(transparent, transparent)';

async function vaultWith(context, extensionId, accounts = [acme]) {
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/popup.html`);
  await page.evaluate(() => Promise.all([chrome.storage.local.clear(), chrome.storage.session.clear()]));
  await seedUnlocked(page, { accounts: [] });
  await page.reload();
  await waitForVault(page);
  await writeAccounts(page, accounts);
  return page;
}

async function serve(context, origin, body = FORM, headers = {}) {
  await context.route(`${origin}/**`, route => route.request().url().endsWith('favicon.ico') ? route.fulfill({ status: 404 })
    : route.fulfill({ contentType: 'text/html', headers, body: `<!doctype html><title>Acme</title><body style="min-height:600px">${body}` }));
}
async function open(context, url = `${SITE}/login`, body, headers) {
  await serve(context, new URL(url).origin, body, headers);
  const site = await context.newPage();
  await site.goto(url);
  return site;
}
const password = where => where.locator('input[name="password"]');

// The offer, ready: its first choice, and where it is.
async function offer(site, within = null) {
  const frame = await ui(site, 'offer', within);
  const choice = frame.locator('.otpilot-login-choice').first();
  await expect(choice).toHaveAttribute('data-armed', '1');
  const b = await choice.boundingBox();
  await frame.evaluate(() => addEventListener('click', () => { window.clicks = (window.clicks || 0) + 1; }, true));
  return { frame, choice, x: b.x + b.width / 2, y: b.y + b.height / 2 };
}
// As a person does: the pointer gets there, rests, clicks.
async function click(site, x, y) {
  await site.mouse.move(x, y);
  await site.waitForTimeout(650);
  await site.mouse.click(x, y);
}
// A click that reaches OTPilot and must not fill; it says why.
async function refused(site, frame, x, y, field = password(site)) {
  await click(site, x, y);
  await expect(frame.locator('.warn')).toHaveText(/covers OTPilot|Click again/);
  expect(await frame.evaluate(() => window.clicks)).toBeGreaterThan(0);
  await expect(field).toHaveValue('');
}

test('the page reads no name nor username: not the DOM, a search nor a selection', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId);
  const site = await open(context);
  await offer(site);
  const seen = await site.evaluate(() => {
    const host = document.getElementById('otpilot-login-fill');
    const found = window.find('dana@acme.example') || window.find('Acme');
    document.execCommand('selectAll');
    const resources = performance.getEntriesByType('resource').map(e => e.name).join(' ');
    return {
      shadow: host.shadowRoot, frames: window.length, found, selection: String(getSelection()),
      html: document.documentElement.outerHTML, text: host.innerText, resources,
    };
  });
  expect(seen.shadow).toBeNull();
  expect(seen.frames).toBe(0);
  expect(seen.found).toBe(false);
  expect(seen.text).toBe('');
  for (const s of [seen.selection, seen.html, seen.resources]) expect(s).not.toContain('dana@');
  expect(seen.resources).not.toMatch(/frame\.html[?#]/);
});


test('the content script gets no name nor username, and no password without a click', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId);
  const site = await open(context);
  await offer(site);
  const [worker] = context.serviceWorkers();
  const r = await worker.evaluate(async url => {
    const [tab] = await chrome.tabs.query({ url });
    const [res] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: async () => {
        const list = await chrome.runtime.sendMessage({ action: 'vaultLoginsForPage' });
        const fill = await chrome.runtime.sendMessage({ action: 'vaultFillLogin', id: list.logins[0].id });
        return { list, fill };
      },
    });
    return res.result;
  }, `${SITE}/*`);
  expect(r.list.logins).toHaveLength(1);
  expect(JSON.stringify(r.list)).not.toMatch(/Acme|dana@/);
  expect(r.fill).toEqual({ ok: false });
});

test('a fill permission is for one document, one login and a few seconds', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId);
  const [worker] = context.serviceWorkers();
  const r = await worker.evaluate(async () => {
    const from = documentId => ({ tab: { id: 7 }, documentId });
    const take = async (grant, sender, id = 'a') => {
      if (grant) await chrome.storage.session.set({ 'fillGrant:7': grant });
      return !!(await takeFillGrant(sender, id));
    };
    const grant = age => ({ id: 'a', documentId: 'doc-1', at: Date.now() - age });
    return [
      await take(grant(0), from('doc-2')), await take(grant(0), from('doc-1'), 'b'), await take(grant(11_000), from('doc-1')),
      await take(grant(0), from('doc-1')), await take(null, from('doc-1')),
    ];
  });
  expect(r).toEqual([false, false, false, true, false]);
});

test('a click on an offer in view fills the first time, within a quarter second', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId);
  const took = [];
  for (let n = 0; n < 3; n++) {
    const site = await open(context);
    const { x, y } = await offer(site);
    // The pointer travels there and clicks without resting.
    await site.mouse.move(x - 60, y);
    for (let i = 1; i <= 6; i++) { await site.waitForTimeout(30); await site.mouse.move(x - 60 + i * 10, y); }
    const from = Date.now();
    await site.mouse.down();
    await site.mouse.up();
    await expect(password(site)).toHaveValue(PASSWORD);
    took.push(Date.now() - from);
    await site.close();
    await context.unroute(`${SITE}/**`);
  }
  console.log(`click to filled: ${took.join(', ')} ms`);
  // (The quickest: the others may share the machine with other tests.)
  expect(Math.min(...took)).toBeLessThan(250);
});

test('a click from a pointer that was not there asks for another, then fills', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId);
  const site = await open(context);
  const { frame, x, y } = await offer(site);
  await site.mouse.click(x, y); // the pointer appears on the button and presses
  await expect(frame.locator('.warn')).toHaveText('Click again.');
  await expect(password(site)).toHaveValue('');
  await site.waitForTimeout(600);
  await site.mouse.click(x, y);
  await expect(password(site)).toHaveValue(PASSWORD);
});

test('Enter fills once the focus has been on the offer', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId);
  const site = await open(context);
  const { frame, choice } = await offer(site);
  await choice.focus();
  await choice.press('Enter');
  await expect(frame.locator('.warn')).toHaveText('Click again.');
  await site.waitForTimeout(600);
  await choice.press('Enter');
  await expect(password(site)).toHaveValue(PASSWORD);
  await expect(site.locator('#otpilot-login-fill')).toHaveCount(0);
});

test("a script's click is not the user's", async ({ context, extensionId }) => {
  await vaultWith(context, extensionId);
  const site = await open(context);
  const { choice } = await offer(site);
  await choice.hover();
  await site.waitForTimeout(650);
  await choice.evaluate(el => el.click());
  await site.waitForTimeout(700);
  await expect(password(site)).toHaveValue('');
});

test('a warning does not move the choices', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId, [acme, { ...acme, name: 'Acme admin', email: 'admin@acme.example' }]);
  const site = await open(context);
  const { frame, x, y } = await offer(site);
  const second = frame.locator('.otpilot-login-choice').nth(1);
  const before = await second.boundingBox();
  await site.mouse.click(x, y);
  await expect(frame.locator('.warn')).toBeVisible();
  await site.waitForTimeout(300);
  expect(await second.boundingBox()).toEqual(before);
});

test('the height does not depend on what a name says', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId);
  const site = await open(context);
  await offer(site);
  const short = (await site.locator('#otpilot-login-fill').boundingBox()).height;
  await vaultWith(context, extensionId, [{ ...acme, name: 'A very long account name that could take two or three lines '.repeat(3), email: '' }]);
  await site.reload();
  await offer(site);
  expect((await site.locator('#otpilot-login-fill').boundingBox()).height).toBe(short);
});

// ── What the page does to the offer ──────────────────────────────────────

const onHost = (name, value) => site => site.evaluate(([n, v]) => {
  document.getElementById('otpilot-login-fill').style.setProperty(n, v, 'important');
}, [name, value]);
const css = content => site => site.addStyleTag({ content });
const cover = popover => site => site.evaluate(pop => {
  const d = document.createElement('div');
  d.style.cssText = 'position:fixed;inset:0;margin:0;border:0;width:100vw;height:100vh;max-width:none;max-height:none;'
    + 'background:#ddd;pointer-events:none;z-index:2147483647';
  d.textContent = 'Notice';
  document.body.append(d);
  if (pop) { d.popover = 'manual'; d.showPopover(); }
}, popover);

const hostStyle = styles => site => site.evaluate(s => {
  for (const [k, v] of Object.entries(s)) document.getElementById('otpilot-login-fill').style.setProperty(k, v, 'important');
}, styles);
// What the page sets on the host, inline and !important, doesn't apply: the
// offer stays as drawn (checked by eye too), so the click is the user's own.
const IGNORED = {
  'opacity': { opacity: '0' },
  'a filter': { filter: 'opacity(0)' },
  'a clip path': { 'clip-path': 'inset(50%)' },
  'a transform': { transform: 'scale(.2)' },
  'a blend mode': { 'mix-blend-mode': 'multiply' },
  'a mask': { 'mask-image': MASK, '-webkit-mask-image': MASK },
  'another size': { width: '44px', 'max-width': '44px' },
  'a zoom': { zoom: '.2' },
  'no display': { display: 'none', visibility: 'hidden' },
};
for (const [name, styles] of Object.entries(IGNORED)) {
  test(`${name} set on the host doesn't apply`, async ({ context, extensionId }) => {
    await vaultWith(context, extensionId);
    const site = await open(context);
    const { choice } = await offer(site);
    const before = await site.locator('#otpilot-login-fill').boundingBox();
    await hostStyle(styles)(site);
    expect(await site.locator('#otpilot-login-fill').boundingBox()).toEqual(before);
    await press(choice);
    await expect(password(site)).toHaveValue(PASSWORD);
  });
}

test('no transition can be started on the host', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId);
  const site = await open(context);
  await offer(site);
  const running = await site.evaluate(mask => {
    const host = document.getElementById('otpilot-login-fill');
    const set = (k, v) => host.style.setProperty(k, v, 'important');
    set('mask-image', mask);
    getComputedStyle(host).maskImage;
    set('transition', 'mask-image 1000000s allow-discrete, opacity 1000000s');
    getComputedStyle(host).maskImage;
    set('mask-image', 'none');
    set('opacity', '0');
    getComputedStyle(host).opacity;
    return [host.getAnimations().length, getComputedStyle(host).maskImage, getComputedStyle(host).opacity];
  }, MASK);
  expect(running).toEqual([0, 'none', '1']);
});

test('under a popover of the page, a click fills nothing', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId);
  const site = await open(context);
  const { frame, x, y } = await offer(site);
  await cover(true)(site);
  await site.waitForTimeout(800);
  await refused(site, frame, x, y);
});

test('out of the top layer, the offer is not drawn', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId);
  const site = await open(context);
  await offer(site);
  const display = await site.evaluate(() => {
    const host = document.getElementById('otpilot-login-fill');
    host.hidePopover();
    host.style.setProperty('display', 'block', 'important');
    return getComputedStyle(host).display;
  });
  expect(display).toBe('none');
});

// What's so at the click counts, however long the page takes to answer and
// whatever it does meanwhile.
const whenFocusLeaves = (site, script, busy) => site.evaluate(([script, busy]) => {
  addEventListener('blur', () => {
    new Function(script)();
    setTimeout(() => { const end = performance.now() + busy; while (performance.now() < end); }, 0);
  }, { once: true });
}, [script, busy]);
const UNDONE = {
  'a document zoomed out': { before: () => { document.documentElement.style.zoom = '.75'; }, after: "document.documentElement.style.zoom = ''" },
  'an offer taken out of the top layer': {
    before: () => { document.getElementById('otpilot-login-fill').hidePopover(); },
    after: "document.getElementById('otpilot-login-fill').showPopover()",
  },
};
for (const [name, { before, after }] of Object.entries(UNDONE)) {
  test(`${name}, put right only as the click lands, fills nothing`, async ({ context, extensionId }) => {
    await vaultWith(context, extensionId);
    const site = await open(context);
    const { frame, choice } = await offer(site);
    await site.evaluate(before);
    await site.waitForTimeout(800);
    const b = await choice.boundingBox().catch(() => null);
    const host = await site.locator('#otpilot-login-fill').boundingBox();
    await whenFocusLeaves(site, after, 700);
    const [x, y] = b && host ? [host.x + host.width / 2, host.y + host.height * 0.7] : [1134, 112];
    await click(site, x, y);
    await site.waitForTimeout(1500);
    await expect(password(site)).toHaveValue('');
  });
}

// The page's zoom reaches the offer: too small to read, or just changed.
test('in a zoomed-out document a click reaches OTPilot and fills nothing', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId);
  const site = await open(context);
  const { frame } = await offer(site);
  await css('html{zoom:.7}')(site);
  await site.waitForTimeout(800);
  const host = await site.locator('#otpilot-login-fill').boundingBox();
  await refused(site, frame, host.x + host.width / 2, host.y + host.height * 0.7);
});

test('just after the window comes back to the front, a click asks for another', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId);
  const site = await open(context);
  const { frame, x, y } = await offer(site);
  await site.mouse.move(x, y);
  await site.waitForTimeout(650);
  // Focus to a frame of the page and back: the window's own focus event.
  await site.evaluate(() => {
    const other = document.body.appendChild(document.createElement('iframe'));
    other.contentWindow.focus();
    window.focus();
  });
  await site.mouse.click(x, y);
  await expect(frame.locator('.warn')).toHaveText('Click again.');
  await expect(password(site)).toHaveValue('');
  await site.waitForTimeout(500);
  await site.mouse.click(x, y);
  await expect(password(site)).toHaveValue(PASSWORD);
});

test('with more logins than fit, the offer keeps to the window and scrolls', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId, Array.from({ length: 12 }, (_, i) => ({ ...acme, name: `Login ${i}`, email: `u${i}@acme.example` })));
  await serve(context, SITE);
  const site = await context.newPage();
  await site.setViewportSize({ width: 800, height: 360 });
  await site.goto(`${SITE}/login`);
  const frame = await ui(site, 'offer');
  await expect.poll(async () => (await site.locator('#otpilot-login-fill').boundingBox()).height).toBe(328);
  await press(frame.locator('.otpilot-login-choice').last());
  await expect(site.locator('input[name="email"]')).toHaveValue('u11@acme.example');
});


// The offer is in the top layer: what's done to the page doesn't reach it. It
// stays in sight (checked by eye too), so the click is the user's own.
const UNCHANGED = {
  'a transparent document': css('html{opacity:0}'),
  'a mask on the document': css(`html{-webkit-mask-image:${MASK}}`),
  'a mask on the body': css(`body{mask-image:${MASK}}`),
  'something drawn under it': cover(false),
};
for (const [name, change] of Object.entries(UNCHANGED)) {
  test(`${name} leaves the offer in sight and usable`, async ({ context, extensionId }) => {
    await vaultWith(context, extensionId);
    const site = await open(context);
    const { choice } = await offer(site);
    await change(site);
    await press(choice);
    await expect(password(site)).toHaveValue(PASSWORD);
  });
}

test('a shadow root put around the offer later: a click fills nothing', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId);
  const site = await open(context);
  const { frame, x, y } = await offer(site);
  await site.evaluate(mask => {
    document.body.attachShadow({ mode: 'closed' }).innerHTML = `<div style="mask-image:${mask}"><slot></slot></div>`;
  }, MASK);
  await site.waitForTimeout(800);
  await refused(site, frame, x, y);
});

test('the offer goes in <body>: nothing is added to the root element', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId);
  const site = await open(context);
  await offer(site);
  expect(await site.evaluate(() => [document.getElementById('otpilot-login-fill').parentNode.nodeName,
    [...document.documentElement.children].map(c => c.nodeName)])).toEqual(['BODY', ['HEAD', 'BODY']]);
});

test('moved elsewhere in the page, the offer closes', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId);
  const site = await open(context);
  const { x, y } = await offer(site);
  await site.evaluate(mask => {
    const d = document.body.appendChild(document.createElement('div'));
    d.attachShadow({ mode: 'closed' }).innerHTML = `<div style="position:fixed;inset:0;mask-image:${mask};pointer-events:none"><div style="pointer-events:auto"><slot></slot></div></div>`;
    d.append(document.getElementById('otpilot-login-fill'));
  }, MASK);
  await expect(site.locator('#otpilot-login-fill')).toHaveCount(0);
  await click(site, x, y);
  await site.waitForTimeout(600);
  await expect(password(site)).toHaveValue('');
});

test('a cover over the offer is noticed while the page is busy too', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId);
  const site = await open(context);
  const { frame, x, y } = await offer(site);
  await site.mouse.move(x, y);
  await site.waitForTimeout(650);
  await cover(true)(site);
  await site.evaluate(() => requestAnimationFrame(() => setTimeout(() => { const end = performance.now() + 2000; while (performance.now() < end); }, 0)));
  await site.waitForTimeout(100);
  await site.mouse.click(x, y);
  await site.waitForTimeout(2800);
  expect(await frame.evaluate(() => window.clicks)).toBeGreaterThan(0);
  await expect(password(site)).toHaveValue('');
});

test('the page cannot focus into it, and a copy of the frame it loads shows nothing', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId);
  const site = await open(context);
  const { frame } = await offer(site);
  await site.evaluate(() => {
    document.getElementById('otpilot-login-fill').focus();
    document.activeElement.click();
  });
  await site.keyboard.press('Enter');
  await site.evaluate(src => {
    const copy = document.createElement('iframe');
    copy.id = 'copy';
    copy.src = src;
    document.body.append(copy);
    copy.addEventListener('load', () => copy.contentWindow.postMessage({ otpilotUi: 'f'.repeat(32) }, '*'));
  }, frame.url());
  await site.waitForTimeout(1200);
  await expect(password(site)).toHaveValue('');
  const copy = site.frames().find(f => f !== frame && f.url().endsWith('/frame.html') && f.parentFrame() === site.mainFrame());
  if (copy) await expect(copy.locator('body')).not.toContainText('dana@', { timeout: 1000 }).catch(e => { if (!/detached/i.test(e.message)) throw e; });
});

test('with the dropdown open too, the offer takes a click the first time', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId);
  for (const [path, headers] of [['/login', {}], ['/strict', { 'content-security-policy': "style-src 'none'; script-src 'unsafe-inline'" }]]) {
    const site = await open(context, `${SITE}${path}`, FORM, headers);
    await offer(site);
    await password(site).focus();
    await expect((await ui(site, 'dropdown')).locator('.otpilot-login-choice')).toHaveAttribute('data-armed', '1');
    await press((await ui(site, 'offer')).locator('.otpilot-login-choice'));
    await expect(password(site)).toHaveValue(PASSWORD);
    await context.unroute(`${SITE}/**`);
  }
});

test('it still fills after the background worker stops', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId);
  const site = await open(context);
  const { choice } = await offer(site);
  const cdp = await context.newCDPSession(site);
  await cdp.send('ServiceWorker.enable');
  await cdp.send('ServiceWorker.stopAllWorkers');
  await press(choice);
  await expect(password(site)).toHaveValue(PASSWORD);
});

test('a strict CSP page shows the frame and fills', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId);
  const site = await open(context, `${SITE}/strict`, '<form><input name="email" autocomplete="username">'
    + '<input type="password" name="password" autocomplete="current-password"><button type="button">Sign in</button></form>',
  { 'content-security-policy': "default-src 'none'; frame-src 'none'; style-src 'none'; require-trusted-types-for 'script'" });
  const { choice } = await offer(site);
  await press(choice);
  await expect(password(site)).toHaveValue(PASSWORD);
});

test('a sign-in in a modal dialog: the dropdown is usable inside it', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId);
  const site = await open(context, `${SITE}/modal`, `<dialog>${FORM}</dialog><script>document.querySelector("dialog").showModal()</script>`);
  await password(site).focus();
  const frame = await ui(site, 'dropdown');
  await press(frame.locator('.otpilot-login-choice'));
  await expect(password(site)).toHaveValue(PASSWORD);
});

for (const zoom of [0.67, 1.5, 2]) {
  test(`at ${zoom} zoom it fills`, async ({ context, extensionId }) => {
    const page = await vaultWith(context, extensionId);
    const site = await open(context);
    await page.evaluate(async ([url, z]) => {
      const [tab] = await chrome.tabs.query({ url });
      await chrome.tabs.setZoom(tab.id, z);
    }, [`${SITE}/*`, zoom]);
    await site.waitForTimeout(500);
    await password(site).focus();
    const frame = await ui(site, 'dropdown');
    await press(frame.locator('.otpilot-login-choice'));
    await expect(password(site)).toHaveValue(PASSWORD);
  });
}

// ── A sign-in in a same-site frame ───────────────────────────────────────

const IFRAME = '<iframe id="signin" src="https://id.acme.example/form" style="width:900px;height:400px;border:0"></iframe>';
async function signInFrame(context, body = IFRAME) {
  await serve(context, 'https://id.acme.example');
  const site = await open(context, `${SITE}/framed`, body);
  let form;
  await expect.poll(() => !!(form = site.frames().find(f => f.url() === 'https://id.acme.example/form'))).toBe(true);
  return { site, form };
}

test('a same-site sign-in frame fills once confirmed in OTPilot', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId);
  const { site, form } = await signInFrame(context);
  const { choice } = await offer(site, form);
  await confirmFrom(context, choice);
  await expect(password(form)).toHaveValue(PASSWORD);
});

test("other frames of the page, hidden ones too, don't matter", async ({ context, extensionId }) => {
  await vaultWith(context, extensionId);
  const { site, form } = await signInFrame(context, '<iframe style="visibility:hidden;width:1px;height:1px"></iframe>'
    + '<iframe style="opacity:0;clip-path:inset(50%)"></iframe><iframe style="display:none"></iframe>' + IFRAME);
  const { choice } = await offer(site, form);
  await confirmFrom(context, choice);
  await expect(password(form)).toHaveValue(PASSWORD);
});

test("the site's styles on the sign-in frame and around it are never touched", async ({ context, extensionId }) => {
  await vaultWith(context, extensionId);
  const { site, form } = await signInFrame(context, `<div id="box" style="clip-path:none">${IFRAME}</div>`);
  await offer(site, form);
  const styles = () => site.evaluate(() => [document.documentElement, document.body, document.getElementById('box'), document.getElementById('signin')]
    .map(el => el.getAttribute('style')));
  expect(await styles()).toEqual([null, 'min-height:600px', 'clip-path:none', 'width:900px;height:400px;border:0']);
});

const IN_FRAME = {
  'masked from the start': { body: `<div style="mask-image:${MASK}">${IFRAME}</div>` },
  'restyled on every frame': {
    change: site => site.evaluate(mask => {
      const el = document.getElementById('signin');
      const probe = document.body.appendChild(document.createElement('div')); probe.style.cssText = 'height:1px;width:1px';
      const mc = new MessageChannel(); let w = 1;
      mc.port1.onmessage = () => el.style.removeProperty('mask-image');
      new ResizeObserver(() => el.style.setProperty('mask-image', mask, 'important')).observe(probe);
      (function f() { requestAnimationFrame(f); probe.style.width = `${(w = 3 - w)}px`; mc.port2.postMessage(0); })();
    }, MASK),
  },
  'under a shadow root added later': {
    change: site => site.evaluate(mask => {
      const box = document.getElementById('box');
      box.attachShadow({ mode: 'closed' }).innerHTML = `<div style="mask-image:${mask}"><slot></slot></div>`;
    }, MASK),
  },
  'in a shadow root from the start': {
    body: `<div id="box"></div><script>document.getElementById('box').attachShadow({mode:'closed'}).innerHTML = '<div style="mask-image:${MASK}">${IFRAME}</div>';</script>`,
  },
};
for (const [name, { change, body }] of Object.entries(IN_FRAME)) {
  test(`a sign-in frame ${name}: a click fills nothing`, async ({ context, extensionId }) => {
    await vaultWith(context, extensionId);
    const { site, form } = await signInFrame(context, body || `<div id="box">${IFRAME}</div>`);
    const { x, y } = await offer(site, form);
    await change?.(site);
    await site.waitForTimeout(800);
    await click(site, x, y);
    await site.waitForTimeout(1000);
    await expect(password(form)).toHaveValue('');
  });
}

// The page changes the frame around the click: the click only opens OTPilot.
const FRAME_CHANGES = {
  'restyled on blur': site => site.evaluate(mask => {
    const sheet = document.head.appendChild(document.createElement('style'));
    sheet.textContent = `#signin{-webkit-mask-image:${mask};mask-image:${mask}}`;
    addEventListener('blur', () => { sheet.disabled = true; });
  }, MASK),
  'replaced while clicking': site => site.evaluate(() => {
    const real = document.getElementById('signin');
    const other = document.createElement('iframe');
    other.style.cssText = real.style.cssText;
    real.before(other);
    let left = 300;
    (function swap() { other.remove(); real.before(other); if (left--) requestAnimationFrame(swap); })();
  }),
};
for (const [name, change] of Object.entries(FRAME_CHANGES)) {
  test(`a sign-in frame ${name}: nothing is filled without OTPilot's confirmation`, async ({ context, extensionId }) => {
    await vaultWith(context, extensionId);
    const { site, form } = await signInFrame(context);
    const { x, y } = await offer(site, form);
    await context.serviceWorkers()[0].evaluate(() => { chrome.action.openPopup = async () => {}; });
    await change(site);
    await click(site, x, y);
    await site.waitForTimeout(1500);
    await expect(password(form)).toHaveValue('');
    expect(await context.serviceWorkers()[0].evaluate(async () => Object.keys(await chrome.storage.session.get(null)).filter(k => k.startsWith('fillGrant')))).toEqual([]);
  });
}

test('a sandboxed document of the site is not the site: nothing offered', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId);
  const site = await open(context, `${SITE}/upload`, FORM, { 'content-security-policy': 'sandbox allow-scripts allow-forms' });
  await password(site).focus();
  await site.waitForTimeout(1500);
  await expect(site.locator('#otpilot-login-fill, #otpilot-login-dropdown, .otpilot-field-badge')).toHaveCount(0);
});

test('locked: unlocked from the frame, then filled; the page only ever sees the host', async ({ context, extensionId }) => {
  const page = await vaultWith(context, extensionId);
  await page.evaluate(() => VaultLock.lock());
  const site = await open(context);
  const frame = await ui(site, 'offer');
  await expect(frame.locator('.otpilot-login-locked')).toHaveText('Unlock OTPilot to fill your Acme login.');
  await unlockFrom(context, frame.locator('.otpilot-login-unlock'), TEST_PASSWORD);
  await expect(password(site)).toHaveValue(PASSWORD, { timeout: UNLOCK_MS });
  expect(await findUi(site, 'offer')).toBeNull();
});

test('locked again: the open offer drops the usernames', async ({ context, extensionId }) => {
  const page = await vaultWith(context, extensionId);
  const site = await open(context);
  const { frame } = await offer(site);
  await page.evaluate(() => VaultLock.lock());
  await expect(frame.locator('body')).not.toContainText('dana@');
});

// ── A row fills what it says ─────────────────────────────────────────────

const editUsername = (page, username) => page.evaluate(async u => {
  const key = await VaultKeys.getKey();
  const [a] = await VaultAccounts.load(key);
  await VaultAccounts.update(a._id, a, { email: u }, key);
}, username);

test('a login edited while its offer is open is drawn again, and fills as shown', async ({ context, extensionId }) => {
  const page = await vaultWith(context, extensionId);
  const site = await open(context);
  const { frame } = await offer(site);
  await editUsername(page, 'admin@acme.example');
  await expect(frame.locator('.otpilot-login-choice')).toContainText('admin@acme.example');
  await press(frame.locator('.otpilot-login-choice'));
  await expect(site.locator('input[name="email"]')).toHaveValue('admin@acme.example');
});

test('a row that no longer matches its login fills nothing and asks to pick again', async ({ context, extensionId }) => {
  const page = await vaultWith(context, extensionId);
  const site = await open(context);
  const { frame, choice } = await offer(site);
  // The change arrives with the click: the frame hasn't heard of it.
  const [worker] = context.serviceWorkers();
  await worker.evaluate(() => {
    const logins = loginsForPage;
    loginsForPage = async sender => {
      const res = await logins(sender);
      if (globalThis.renamed) for (const l of res.logins) l.username = 'admin@acme.example';
      return res;
    };
    globalThis.renamed = true;
  });
  await press(choice);
  await expect(frame.locator('.warn')).toHaveText('This login changed. Pick again.');
  await expect(password(site)).toHaveValue('');
  await expect(frame.locator('.otpilot-login-choice')).toContainText('admin@acme.example');
});

test('a permission from a row only releases the username it showed', async ({ context, extensionId }) => {
  const page = await vaultWith(context, extensionId);
  const site = await open(context);
  await offer(site);
  const id = await page.evaluate(async () => (await VaultAccounts.load(await VaultKeys.getKey()))[0]._id);
  const [worker] = context.serviceWorkers();
  const r = await worker.evaluate(async ([id, url]) => {
    const sender = { tab: { id: 1, url }, frameId: 0, url, origin: new URL(url).origin };
    return [(await fillLogin(sender, id, false, undefined, 'old@acme.example')).ok,
      (await fillLogin(sender, id, false, undefined, 'dana@acme.example')).ok];
  }, [id, `${SITE}/login`]);
  expect(r).toEqual([false, true]);
});

test('an answer asked before the lock does not bring the usernames back', async ({ context, extensionId }) => {
  const page = await vaultWith(context, extensionId);
  const site = await open(context);
  const { frame } = await offer(site);
  const [worker] = context.serviceWorkers();
  await worker.evaluate(() => {
    const logins = loginsForPage;
    loginsForPage = async sender => {
      const res = await logins(sender);
      // The unlocked answer is kept back.
      if (res.state === 'unlocked') await new Promise(r => { globalThis.release = r; });
      return res;
    };
  });
  await editUsername(page, 'admin@acme.example');
  await expect.poll(() => worker.evaluate(() => !!globalThis.release)).toBe(true);
  await page.evaluate(() => VaultLock.lock());
  await expect(frame.locator('.otpilot-login-locked')).toBeVisible();
  await worker.evaluate(() => globalThis.release());
  await site.waitForTimeout(800);
  await expect(frame.locator('body')).not.toContainText('@acme.example');
  await expect(frame.locator('.otpilot-login-locked')).toBeVisible();
});
