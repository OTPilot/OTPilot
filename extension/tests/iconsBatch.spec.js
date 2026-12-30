import { test, expect, seedUnlocked, waitForVault } from './fixtures.js';

// Icons after many accounts arrive at once (import, restore, first sync): the
// API looks at no more than 50 domains of a request, so the extension asks in
// small batches, stores each as it lands and retries a bounded number of times.

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M8AAAMBAQDJ/pLvAAAAAElFTkSuQmCC', 'base64');
const domain = i => `site${String(i).padStart(3, '0')}.example`;
const DOMAINS = Array.from({ length: 120 }, (_, i) => domain(i));

// The API as it is: only the first 50 domains of a request are answered.
// `pending`: always pending. `down`: 500. `before(batch)`: awaited first.
async function iconServer(context, { pending = new Set(), down = false, before } = {}) {
  const server = { requests: [], down };
  await context.route('**/icons/resolve', async route => {
    const { domains } = route.request().postDataJSON();
    server.requests.push(domains);
    await before?.(domains, server.requests.length);
    if (server.down) return route.fulfill({ status: 500, body: '{}' });
    const out = Object.fromEntries(domains.slice(0, 50).map(d => [d, pending.has(d)
      ? { status: 'pending' } : { status: 'ok', url: `https://icons.example/${d}.png` }]));
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify(out) });
  });
  await context.route('https://icons.example/**', route => route.fulfill({ contentType: 'image/png', body: PNG }));
  server.asked = d => server.requests.filter(r => r.includes(d)).length;
  return server;
}

async function popup(context, extensionId) {
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/popup.html`);
  await page.evaluate(() => Promise.all([chrome.storage.local.clear(), chrome.storage.session.clear()]));
  await seedUnlocked(page, { accounts: [], obfuscated: false });
  await page.reload();
  await waitForVault(page);
  return page;
}

// What a restore or a first sync leaves: items in the vault, then the list read again.
const arrive = (page, domains = DOMAINS) => page.evaluate(async list => {
  const key = await VaultKeys.getKey();
  await VaultStore.save(list.map((d, i) => {
    const item = Vault.newItem('login', { title: `Site ${String(i).padStart(3, '0')}`, urls: [d] });
    Vault.getField(item, 'password').value = 'p';
    return item;
  }), key);
  await reloadFromVault(key);
}, domains);

const remove = (page, host) => page.evaluate(async d => {
  const key = await VaultKeys.getKey();
  await VaultAccounts.removeItem((await VaultStore.readAll(key)).items.find(i => i.urls?.[0] === d).id, key);
}, host);

const cached = page => page.evaluate(async () => Object.entries((await chrome.storage.local.get('iconCache')).iconCache || {})
  .filter(([, e]) => e.dataUrl).map(([d]) => d).sort());
const homeIcons = page => page.locator('#home-list img.acc-av');

test('a CSV import of 120 sites gets every icon without reopening, in small requests', async ({ context, extensionId }) => {
  const server = await iconServer(context);
  const page = await popup(context, extensionId);
  await page.click('#nav-config');
  await page.click('#row-settings-csv-import');
  const csv = `name,url,username,password\n${DOMAINS.map((d, i) => `Site ${i},https://${d},u,p`).join('\n')}\n`;
  await page.setInputFiles('#csv-import-file', { name: 'passwords.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });
  await page.click('#csv-import-confirm');
  await expect.poll(() => cached(page), { timeout: 20_000 }).toEqual(DOMAINS);
  await page.click('#nav-home');
  await expect(homeIcons(page)).toHaveCount(120);
  expect(Math.max(...server.requests.map(r => r.length))).toBeLessThanOrEqual(20);
  // Each asked once, however many times the popup asked for icons.
  expect(server.requests.flat().sort()).toEqual(DOMAINS);
});

test('icons show as each batch lands, on screen first, keeping focus and scroll', async ({ context, extensionId }) => {
  let release;
  const held = new Promise(r => { release = r; });
  // Only the first request is answered until `release`.
  const server = await iconServer(context, { before: (_, n) => (n > 1 ? held : undefined) });
  const page = await popup(context, extensionId);
  await arrive(page);
  await expect.poll(() => homeIcons(page).count()).toBeGreaterThan(0);
  // The rows on screen (the top of the list) were asked first.
  const top = (await page.locator('#home-list .lc-row-name').allTextContents()).slice(0, 3);
  for (const name of top) expect(server.requests[0]).toContain(domain(Number(name.trim().slice(5))));
  expect(await homeIcons(page).count()).toBeLessThan(120);
  const before = await page.evaluate(() => {
    const row = document.querySelectorAll('#home-list .lc-row')[60];
    row.focus();
    window.__row = row;
    const scroller = [...document.querySelectorAll('*')].find(el => el.contains(row) && el.scrollTop > 0);
    window.__scroller = scroller;
    return scroller?.scrollTop;
  });
  expect(before).toBeGreaterThan(0);
  release();
  await expect(homeIcons(page)).toHaveCount(120);
  expect(await page.evaluate(() => [document.activeElement === window.__row, window.__row.isConnected])).toEqual([true, true]);
  expect(await page.evaluate(() => window.__scroller.scrollTop)).toBe(before);
});

test('a site always pending holds nothing back and is asked a few times only', async ({ context, extensionId }) => {
  const stuck = domain(3);
  const server = await iconServer(context, { pending: new Set([stuck]) });
  const page = await popup(context, extensionId);
  await arrive(page);
  await expect.poll(() => cached(page)).toEqual(DOMAINS.filter(d => d !== stuck));
  await expect.poll(() => server.asked(stuck), { timeout: 20_000 }).toBe(3);
  // Asked for again (another reload of the list): given up on for now.
  await page.evaluate(() => requestIcons());
  await page.waitForTimeout(2000);
  expect(server.asked(stuck)).toBe(3);
});

test('with the API down it stops after a few requests', async ({ context, extensionId }) => {
  const server = await iconServer(context, { down: true });
  const page = await popup(context, extensionId);
  await arrive(page);
  await expect.poll(() => server.requests.length).toBeGreaterThan(0);
  await page.waitForTimeout(3000);
  const stopped = server.requests.length;
  expect(stopped).toBeLessThanOrEqual(5);
  await page.evaluate(() => { requestIcons(); requestIcons(); });
  await page.waitForTimeout(3000);
  expect(server.requests.length).toBe(stopped);
});

test('closing the popup half way does not stop it, and reopening asks for nothing again', async ({ context, extensionId }) => {
  let release;
  const held = new Promise(r => { release = r; });
  const server = await iconServer(context, { before: (_, n) => (n > 1 ? held : undefined) });
  const page = await popup(context, extensionId);
  await arrive(page);
  await expect.poll(async () => (await cached(page)).length).toBeGreaterThan(0);
  await page.close();
  release();
  const [worker] = context.serviceWorkers();
  const count = () => worker.evaluate(async () => Object.values((await chrome.storage.local.get('iconCache')).iconCache || {}).filter(e => e.dataUrl).length);
  await expect.poll(count, { timeout: 20_000 }).toBe(120);
  const asked = server.requests.length;
  const again = await context.newPage();
  await again.goto(`chrome-extension://${extensionId}/popup.html`);
  await expect(homeIcons(again)).toHaveCount(120);
  await again.waitForTimeout(1000);
  expect(server.requests.length).toBe(asked);
});

// Its icon lands before the prune has read the vault, or after it's done.
for (const when of ['while the prune reads the vault', 'after the prune']) {
  test(`an account removed while its icon is on the way does not come back in the cache (lands ${when})`, async ({ context, extensionId }) => {
    let release;
    const held = new Promise(r => { release = r; });
    const server = await iconServer(context, { before: () => held });
    const page = await popup(context, extensionId);
    await arrive(page, DOMAINS.slice(0, 2));
    await expect.poll(() => server.requests.length).toBeGreaterThan(0);
    await remove(page, domain(1));
    const [worker] = context.serviceWorkers();
    if (when === 'while the prune reads the vault') {
      await worker.evaluate(() => {
        const real = vaultIconDomains;
        vaultIconDomains = async () => {
          const out = await real();
          globalThis.__read = true;
          await new Promise(r => { globalThis.__go = r; });
          return out;
        };
      });
    }
    const pruned = worker.evaluate(d => handleResolveIcons([d], {}, true), domain(0));
    if (when === 'while the prune reads the vault') {
      await expect.poll(() => worker.evaluate(() => !!globalThis.__read)).toBe(true);
      release();
      await expect.poll(() => cached(page)).toEqual(DOMAINS.slice(0, 2));
      await worker.evaluate(() => globalThis.__go());
    } else {
      await expect.poll(() => worker.evaluate(d => _iconJobs.has(d), domain(1))).toBe(false);
      release();
    }
    await pruned;
    await expect.poll(() => cached(page)).toEqual([domain(0)]);
    await page.waitForTimeout(500);
    expect(await cached(page)).toEqual([domain(0)]);
  });
}

test('the API down and then back: the open popup gets every icon on its own', async ({ context, extensionId }) => {
  const server = await iconServer(context, { down: true });
  const page = await popup(context, extensionId);
  const [worker] = context.serviceWorkers();
  await worker.evaluate(() => Object.assign(ICON_TIMING, { downFor: 1000, retryAfter: [200, 200] }));
  await page.evaluate(() => ICON_RESUME_AFTER.splice(0, ICON_RESUME_AFTER.length, 1500, 1500, 2000, 3000));
  await arrive(page);
  await expect.poll(() => server.requests.length).toBeGreaterThanOrEqual(3);
  server.down = false;
  // Nothing here asks again: only the popup's own resume.
  await expect.poll(async () => (await cached(page)).length, { timeout: 30_000 }).toBe(120);
  await expect(homeIcons(page)).toHaveCount(120);
});

// The server fetches one domain after another and keeps what it got: a request
// that runs out of time finds it done when asked again.
test('a slow server: requests out of time are asked again in halves until every site has its icon', async ({ context, extensionId }) => {
  let chain = Promise.resolve();
  const fetched = new Map();
  const fetchOne = d => {
    if (!fetched.has(d)) fetched.set(d, chain = chain.then(() => new Promise(r => setTimeout(r, 100))));
    return fetched.get(d);
  };
  const server = await iconServer(context, { before: domains => Promise.all(domains.map(fetchOne)) });
  const page = await popup(context, extensionId);
  const [worker] = context.serviceWorkers();
  await worker.evaluate(() => { ICON_TIMING.timeout = 700; });
  await arrive(page);
  await expect.poll(async () => (await cached(page)).length, { timeout: 30_000 }).toBe(120);
  // Some did run out of time, and came back smaller.
  expect(server.requests.some(r => r.length < 10)).toBe(true);
  expect(Math.max(...DOMAINS.map(d => server.asked(d)))).toBeLessThanOrEqual(5);
});

test("a window with an older list does not take away what a newer one asked for", async ({ context, extensionId }) => {
  let release;
  const held = new Promise(r => { release = r; });
  const server = await iconServer(context, { before: () => held });
  const older = await popup(context, extensionId);
  await arrive(older, DOMAINS.slice(0, 2));
  await expect.poll(() => server.requests.length).toBeGreaterThan(0);
  // Another window adds a site and asks; the older one, which never read it,
  // then asks with its two.
  const newer = await context.newPage();
  await newer.goto(`chrome-extension://${extensionId}/popup.html`);
  await arrive(newer, [domain(2)]);
  await expect.poll(() => server.asked(domain(2))).toBe(1);
  expect(await older.evaluate(() => iconDomains().length)).toBe(2);
  const [worker] = context.serviceWorkers();
  const stale = worker.evaluate(list => handleResolveIcons(list, {}, true), DOMAINS.slice(0, 2));
  release();
  await stale;
  await expect.poll(() => cached(newer)).toEqual(DOMAINS.slice(0, 3));
  // Nor once they're cached.
  await worker.evaluate(list => handleResolveIcons(list, {}, true), DOMAINS.slice(0, 2));
  expect(await cached(newer)).toEqual(DOMAINS.slice(0, 3));
});

test('after the worker is stopped, reopening asks only for what is missing', async ({ context, extensionId }) => {
  let hold = true;
  // The first request is answered; the rest never are while the worker lives.
  const server = await iconServer(context, { before: (_, n) => (n > 1 && hold ? new Promise(() => {}) : undefined) });
  const page = await popup(context, extensionId);
  await arrive(page);
  await expect.poll(async () => (await cached(page)).length).toBe(10);
  const done = await cached(page);
  const cdp = await context.newCDPSession(page);
  await cdp.send('ServiceWorker.enable');
  await page.close();
  const stopped = await context.newPage();
  await stopped.goto(`chrome-extension://${extensionId}/test/blank.html`);
  const control = await context.newCDPSession(stopped);
  await control.send('ServiceWorker.enable');
  await control.send('ServiceWorker.stopAllWorkers');
  hold = false;
  server.requests.length = 0;
  const again = await context.newPage();
  await again.goto(`chrome-extension://${extensionId}/popup.html`);
  await expect.poll(async () => (await cached(again)).length, { timeout: 20_000 }).toBe(120);
  expect(server.requests.flat().sort()).toEqual(DOMAINS.filter(d => !done.includes(d)));
});
