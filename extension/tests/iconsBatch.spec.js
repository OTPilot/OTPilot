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

test('an account removed while its icon is on the way does not come back in the cache', async ({ context, extensionId }) => {
  let release;
  const held = new Promise(r => { release = r; });
  const server = await iconServer(context, { before: () => held });
  const page = await popup(context, extensionId);
  await arrive(page, DOMAINS.slice(0, 2));
  await expect.poll(() => server.requests.length).toBeGreaterThan(0);
  const [worker] = context.serviceWorkers();
  const pruned = worker.evaluate(d => handleResolveIcons([d], {}, true), domain(0));
  release();
  await pruned;
  await expect.poll(() => cached(page)).toEqual([domain(0)]);
  await page.waitForTimeout(500);
  expect(await cached(page)).toEqual([domain(0)]);
});
