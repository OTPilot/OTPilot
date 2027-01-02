import { test, expect, seedUnlocked, waitForVault, writeAccounts } from './fixtures.js';
import { ui, findUi, press } from './pageUi.js';

// The offer to save or update a login is OTPilot's own frame: what the page
// reads of it, what a click needs, and what whether it shows can be used for.
// Made-up sites and accounts.

const SITE = 'https://acme.example';
const PASSWORD = 'saved-pass-1';
const acme = { name: 'Acme', email: 'dana@acme.example', secret: '', urls: 'acme.example', password: PASSWORD };
const FORM = '<form><input name="email" autocomplete="username"><input type="password" name="password" autocomplete="current-password">'
  + '<button>Sign in</button></form><script>document.querySelector("form").onsubmit = e => { e.preventDefault(); e.target.remove(); }</script>';

async function vaultWith(context, extensionId, accounts = [acme]) {
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/popup.html`);
  await page.evaluate(() => Promise.all([chrome.storage.local.clear(), chrome.storage.session.clear()]));
  await seedUnlocked(page, { accounts: [] });
  await page.reload();
  await waitForVault(page);
  if (accounts.length) await writeAccounts(page, accounts);
  await context.route(`${SITE}/**`, r => r.request().url().endsWith('favicon.ico') ? r.fulfill({ status: 404 })
    : r.fulfill({ contentType: 'text/html', body: `<!doctype html><title>Acme</title><body style="min-height:600px">${FORM}` }));
  return page;
}
const saved = page => page.evaluate(async () => (await VaultAccounts.load(await VaultKeys.getKey()))
  .map(a => [a.name, a.email, a.password]));
const host = site => site.locator('#otpilot-login-save');

// A sign-in typed by hand; the form goes away without navigating.
async function signIn(context, username, password, site = null) {
  const page = site || await context.newPage();
  await page.goto(`${SITE}/login`);
  await page.fill('input[name="email"]', username);
  await page.fill('input[name="password"]', password);
  await page.click('button');
  return page;
}
const frameOf = async site => {
  const frame = await ui(site, 'save');
  await expect(frame.locator('.otpilot-save-title')).toBeVisible();
  return frame;
};

test('the page reads nothing of the offer: no names, usernames nor whether anything matches', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId);
  const site = await signIn(context, 'dana@acme.example', 'changed-pass');
  const frame = await frameOf(site);
  await expect(frame.locator('.otpilot-save-title')).toHaveText('Update the password for Acme?');
  const seen = await site.evaluate(() => {
    const el = document.getElementById('otpilot-login-save');
    const found = window.find('Acme?') || window.find('Update the password');
    return { shadow: el.shadowRoot, frames: window.length, found, text: el.innerText, html: document.documentElement.outerHTML };
  });
  expect(seen).toMatchObject({ shadow: null, frames: 0, found: false, text: '' });
  expect(seen.html).not.toMatch(/Acme\?|dana@|changed-pass|saved-pass/);
});

test('the content script is told only that there is an offer', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId);
  const site = await signIn(context, 'dana@acme.example', 'changed-pass');
  await frameOf(site);
  const [worker] = context.serviceWorkers();
  const told = await worker.evaluate(async url => {
    const [tab] = await chrome.tabs.query({ url });
    const [r] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: async () => [await chrome.runtime.sendMessage({ action: 'vaultPendingLogin' }),
        await chrome.runtime.sendMessage({ action: 'vaultResolvePendingLogin', choice: 'save' }) ?? null],
    });
    return r.result;
  }, `${SITE}/*`);
  expect(told).toEqual([{ show: true }, null]);
});

test("a script's click saves nothing; a click under a cover neither", async ({ context, extensionId }) => {
  const popup = await vaultWith(context, extensionId);
  const site = await signIn(context, 'new@acme.example', 'n3w-pass');
  const frame = await frameOf(site);
  const button = frame.locator('.otpilot-save-confirm');
  await expect(button).toHaveAttribute('data-armed', '1');
  await button.hover();
  await site.waitForTimeout(600);
  await button.evaluate(el => el.click());
  const b = await button.boundingBox();
  await site.evaluate(() => {
    const d = document.body.appendChild(document.createElement('div'));
    d.style.cssText = 'position:fixed;inset:0;margin:0;width:100vw;height:100vh;max-width:none;max-height:none;background:#ddd;pointer-events:none';
    d.popover = 'manual';
    d.showPopover();
  });
  await site.waitForTimeout(800);
  await site.mouse.click(b.x + b.width / 2, b.y + b.height / 2);
  await expect(frame.locator('.warn')).toContainText('covers OTPilot');
  expect((await saved(popup)).map(a => a[1])).toEqual(['dana@acme.example']);
});

test('a sign-in no click nor key of the user sent is not captured', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId);
  await context.route(`${SITE}/auto`, r => r.fulfill({
    contentType: 'text/html',
    body: `<!doctype html><body>${FORM}<script>setTimeout(() => {
      const f = document.querySelector('form');
      f.email.value = 'dana@acme.example'; f.password.value = 'guess'; f.requestSubmit();
    }, 1500)</script>`,
  }));
  const site = await context.newPage();
  await site.goto(`${SITE}/auto`);
  await site.waitForTimeout(5000);
  await expect(host(site)).toHaveCount(0);
});

test('offers per site and tab are limited; a saved one gives its place back', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId);
  const site = await context.newPage();
  const shown = async password => {
    await signIn(context, 'dana@acme.example', password, site);
    await site.waitForTimeout(2600);
    const count = await host(site).count();
    if (count) await (await ui(site, 'save')).locator('.otpilot-save-later').click();
    return count;
  };
  expect(await shown(PASSWORD)).toBe(0); // the saved one: nothing to offer
  const wrong = [];
  for (let i = 0; i < 7; i++) wrong.push(await shown(`guess-${i}`));
  expect(wrong).toEqual([1, 1, 1, 1, 1, 0, 0]);
});

test("a save gives its place back, and another site in the tab has its own", async ({ context, extensionId }) => {
  await vaultWith(context, extensionId, []);
  await context.route('https://other.example/**', r => r.fulfill({ contentType: 'text/html', body: `<!doctype html><body>${FORM}` }));
  const site = await context.newPage();
  const shown = async (url, username, choose) => {
    await site.goto(url);
    await site.fill('input[name="email"]', username);
    await site.fill('input[name="password"]', 'a-pass');
    await site.click('button');
    await site.waitForTimeout(2600);
    const count = await host(site).count();
    if (count) {
      const frame = await frameOf(site);
      if (choose === 'save') await press(frame.locator('.otpilot-save-confirm'));
      else await frame.locator('.otpilot-save-later').click();
      await expect(host(site)).toHaveCount(0);
    }
    return count;
  };
  const got = [];
  for (let i = 0; i < 4; i++) got.push(await shown(`${SITE}/login`, `u${i}@acme.example`));
  got.push(await shown(`${SITE}/login`, 'saved@acme.example', 'save'));
  got.push(await shown(`${SITE}/login`, 'u5@acme.example'), await shown(`${SITE}/login`, 'u6@acme.example'));
  got.push(await shown('https://other.example/login', 'u@other.example'));
  expect(got).toEqual([1, 1, 1, 1, 1, 1, 0, 1]);
});

test('the offer has one size, whatever it says', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId);
  const size = async (username, password, title) => {
    const site = await signIn(context, username, password);
    await expect((await frameOf(site)).locator('.otpilot-save-title')).toContainText(title);
    await site.waitForTimeout(500);
    const box = await host(site).boundingBox();
    await site.close();
    return [box.width, box.height];
  };
  const update = await size('dana@acme.example', 'changed', 'Update the password');
  expect(await size('new@acme.example', 'n3w', 'Save this login')).toEqual(update);
});

test('the keyboard stays where the user has it, new login or update alike', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId);
  const focused = async username => {
    const site = await signIn(context, username, 'changed-pass');
    await frameOf(site);
    await site.waitForTimeout(1000);
    const where = await site.evaluate(() => document.activeElement?.id || document.activeElement?.nodeName);
    await site.close();
    return where;
  };
  const update = await focused('dana@acme.example');
  expect(update).not.toBe('otpilot-login-save');
  expect(await focused('new@acme.example')).toBe(update);
});

for (const [how, close] of [['the ✕', async (site, frame) => frame.locator('.otpilot-overlay-close').click()],
  ['Escape', async (site, frame) => { await frame.locator('.otpilot-overlay-close').focus(); await site.keyboard.press('Escape'); }]]) {
  test(`while locked, ${how} drops the offer for good`, async ({ context, extensionId }) => {
    const popup = await vaultWith(context, extensionId, []);
    await popup.evaluate(() => VaultLock.lock());
    const site = await signIn(context, 'new@acme.example', 'n3w-pass');
    const frame = await ui(site, 'save');
    await expect(frame.locator('.otpilot-login-unlock')).toBeVisible();
    await close(site, frame);
    await expect(host(site)).toHaveCount(0);
    // The page keeps changing, and is loaded again: nothing comes back.
    await site.evaluate(() => document.body.append(document.createElement('div')));
    await site.waitForTimeout(1000);
    await expect(host(site)).toHaveCount(0);
    await site.reload();
    await site.waitForTimeout(1000);
    await expect(host(site)).toHaveCount(0);
  });
}

test('a sign-in too old to save says so, not that it is saved', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId, []);
  const site = await signIn(context, 'new@acme.example', 'n3w-pass');
  const frame = await frameOf(site);
  const [worker] = context.serviceWorkers();
  await worker.evaluate(async () => {
    const all = await chrome.storage.session.get(null);
    for (const [key, value] of Object.entries(all)) {
      if (key.startsWith('pendingLogin:')) await chrome.storage.session.set({ [key]: { ...value, at: Date.now() - 4 * 60_000 } });
    }
  });
  await press(frame.locator('.otpilot-save-confirm'));
  await expect(frame.locator('.otpilot-save-title')).toHaveText('Too late to save this sign-in. Sign in again to save it.');
});

test('one click of the user sends one sign-in, however many the page sends', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId);
  const site = await context.newPage();
  await site.goto(`${SITE}/login`);
  await site.evaluate(() => {
    window.sent = [];
    const send = password => {
      const f = document.body.appendChild(document.createElement('form'));
      f.innerHTML = '<input name="email" autocomplete="username"><input type="password" name="password"><button>Sign in</button>';
      f.onsubmit = e => { e.preventDefault(); e.target.remove(); };
      f.email.value = 'dana@acme.example';
      f.password.value = password;
      f.requestSubmit();
    };
    document.body.addEventListener('click', () => { send('first-guess'); send('saved-pass-1'); setTimeout(() => send('third'), 100); });
  });
  await site.mouse.click(100, 300);
  await site.waitForTimeout(2600);
  const [worker] = context.serviceWorkers();
  const kept = await worker.evaluate(async () => Object.entries(await chrome.storage.session.get(null))
    .filter(([k]) => k.startsWith('pendingLogin:')).map(([, v]) => v.password));
  expect(kept).toEqual(['first-guess']);
});

test('a site that sends the sign-in seconds after the click is still captured', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId, []);
  await context.route(`${SITE}/slow`, r => r.fulfill({
    contentType: 'text/html',
    body: `<!doctype html><body><form><input name="email" autocomplete="username"><input type="password" name="password">
      <button type="button">Anmelden</button></form><script>
      const f = document.querySelector('form');
      f.onsubmit = e => { e.preventDefault(); f.remove(); };
      f.querySelector('button').onclick = () => setTimeout(() => f.requestSubmit(), 6500);
      </script>`,
  }));
  const site = await context.newPage();
  await site.goto(`${SITE}/slow`);
  await site.fill('input[name="email"]', 'slow@acme.example');
  await site.fill('input[name="password"]', 'slow-pass');
  await site.click('button');
  await site.waitForTimeout(7000);
  await expect((await frameOf(site)).locator('.otpilot-save-username')).toHaveText('Username: slow@acme.example');
});

test("OTPilot's own username step is remembered for the password typed after it", async ({ context, extensionId }) => {
  const popup = await vaultWith(context, extensionId, [
    { name: 'Home', email: 'home@acme.example', secret: '', urls: 'acme.example', password: 'old-home' },
    { name: 'Work', email: 'work@acme.example', secret: '', urls: 'acme.example', password: 'old-work' },
  ]);
  await context.route(`${SITE}/two`, r => r.fulfill({
    contentType: 'text/html',
    body: `<!doctype html><body><form id="a"><input name="email" autocomplete="username"><button>Sign in</button></form><script>
      document.getElementById('a').onsubmit = e => { e.preventDefault(); e.target.outerHTML =
        '<form id="b"><input type="password" name="password"><button>Sign in</button></form>';
        document.getElementById('b').onsubmit = e => { e.preventDefault(); e.target.remove(); }; };
      </script>`,
  }));
  const site = await context.newPage();
  await site.goto(`${SITE}/two`);
  const id = await popup.evaluate(async () => (await VaultAccounts.load(await VaultKeys.getKey()))[0]._id);
  await popup.evaluate(async id => {
    const [tab] = await chrome.tabs.query({ url: 'https://acme.example/*' });
    await chrome.runtime.sendMessage({ action: 'vaultAllowFill', tabId: tab.id, id });
    await chrome.tabs.sendMessage(tab.id, { action: 'fillSignIn', id }, { frameId: 0 });
  }, id);
  // (Submitted by OTPilot: no click nor key of the user in the page.)
  await site.waitForSelector('input[name="password"]');
  await site.fill('input[name="password"]', 'new-home');
  await site.click('button');
  await expect((await frameOf(site)).locator('.otpilot-save-title')).toHaveText('Update the password for Home?');
});

test('with many remembered fields the buttons stay in view', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId, []);
  const labels = Array.from({ length: 8 }, (_, i) => `A long extra sign-in field label number ${i + 1}`);
  await context.route(`${SITE}/many`, r => r.fulfill({
    contentType: 'text/html',
    body: `<!doctype html><body><form><input name="email" autocomplete="username"><input type="password" name="password">`
      + labels.map((l, i) => `<label>${l}<input name="f${i}"></label>`).join('')
      + `<button>Sign in</button></form><script>document.querySelector('form').onsubmit = e => { e.preventDefault(); e.target.remove(); };</script>`,
  }));
  const site = await context.newPage();
  await site.goto(`${SITE}/many`);
  await site.fill('input[name="email"]', 'new@acme.example');
  await site.fill('input[name="password"]', 'n3w');
  for (let i = 0; i < 8; i++) await site.fill(`input[name="f${i}"]`, `value${i}`);
  await site.click('button');
  const frame = await frameOf(site);
  await expect(frame.locator('.otpilot-save-extras')).toContainText('number 8');
  await expect(frame.locator('.otpilot-save-confirm')).toHaveAttribute('data-armed', '1');
});

test('a name is typed in the offer and saved with Enter', async ({ context, extensionId }) => {
  const popup = await vaultWith(context, extensionId, []);
  const site = await signIn(context, 'new@acme.example', 'n3w-pass');
  const frame = await frameOf(site);
  await expect(frame.locator('.otpilot-save-confirm')).toHaveAttribute('data-armed', '1');
  await frame.locator('.otpilot-save-name').click();
  await frame.locator('.otpilot-save-name').fill('');
  await site.waitForTimeout(600);
  await site.keyboard.type('Work account');
  await site.keyboard.press('Enter');
  await expect(host(site)).toHaveCount(0);
  await expect.poll(() => saved(popup)).toEqual([['Work account', 'new@acme.example', 'n3w-pass']]);
});

test('Escape in the offer drops it', async ({ context, extensionId }) => {
  const popup = await vaultWith(context, extensionId, []);
  const site = await signIn(context, 'new@acme.example', 'n3w-pass');
  await (await frameOf(site)).locator('.otpilot-save-name').press('Escape');
  await expect(host(site)).toHaveCount(0);
  await site.reload();
  await site.waitForTimeout(1000);
  await expect(host(site)).toHaveCount(0);
  expect(await saved(popup)).toEqual([]);
});

test("a page's focus trap doesn't take the keyboard from the name", async ({ context, extensionId }) => {
  await vaultWith(context, extensionId, []);
  const site = await context.newPage();
  await site.goto(`${SITE}/login`);
  await site.evaluate(() => {
    const keep = document.querySelector('input[name="email"]');
    document.addEventListener('focusout', () => setTimeout(() => keep.isConnected || document.body.focus()), true);
    document.addEventListener('focusin', e => { if (e.target.id === 'otpilot-login-save') e.target.blur(); }, true);
  });
  await site.fill('input[name="email"]', 'new@acme.example');
  await site.fill('input[name="password"]', 'n3w-pass');
  await site.click('button');
  const frame = await frameOf(site);
  await frame.locator('.otpilot-save-name').click();
  await site.waitForTimeout(400);
  expect(await frame.evaluate(() => document.activeElement?.className)).toBe('otpilot-save-name');
});

test('a login edited while its update is offered is shown again before anything is written', async ({ context, extensionId }) => {
  const popup = await vaultWith(context, extensionId);
  const site = await signIn(context, 'dana@acme.example', 'changed-pass');
  const frame = await frameOf(site);
  await popup.evaluate(async () => {
    const key = await VaultKeys.getKey();
    const [a] = await VaultAccounts.load(key);
    await VaultAccounts.update(a._id, a, { name: 'Acme admin' }, key);
  });
  await expect(frame.locator('.otpilot-save-title')).toHaveText('Update the password for Acme admin?');
  await press(frame.locator('.otpilot-save-confirm'));
  await expect.poll(() => saved(popup)).toEqual([['Acme admin', 'dana@acme.example', 'changed-pass']]);
  expect(await findUi(site, 'save')).toBeNull();
});
