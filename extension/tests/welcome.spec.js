import { test, expect } from './fixtures.js';

// The page a new install opens (welcome.html, background.js openWelcome).

test.use({ keepWelcome: true });

const welcomes = context => context.pages().filter(p => p.url().endsWith('/welcome.html'));
const worker = async context => context.serviceWorkers()[0] ?? context.waitForEvent('serviceworker');

async function welcomePage(context) {
  await expect.poll(() => welcomes(context).length, { timeout: 15_000 }).toBe(1);
  return welcomes(context)[0];
}

test('a new install opens the welcome page, once', async ({ context }) => {
  const page = await welcomePage(context);
  await expect(page.locator('h1')).toHaveText("OTPilot is installed. Pin it so it's always at hand");
  const sw = await worker(context);
  expect(await sw.evaluate(async () => (await chrome.storage.local.get('welcomeShown')).welcomeShown)).toBe(true);
  // Asked again (the flag is there): nothing opens.
  await sw.evaluate(() => openWelcome('install'));
  expect(welcomes(context)).toHaveLength(1);
});

test('never on an update or a browser update, nor when there is data', async ({ context }) => {
  await (await welcomePage(context)).close();
  const sw = await worker(context);
  await sw.evaluate(async () => {
    await chrome.storage.local.remove('welcomeShown');
    await openWelcome('update');
    await openWelcome('chrome_update');
  });
  for (const data of [{ vaultKeyWrapped: {} }, { accounts: [] }, { cloudSession: {} }, { 'vi:1': {} }]) {
    await sw.evaluate(async d => {
      await chrome.storage.local.set(d);
      await openWelcome('install');
      await chrome.storage.local.remove(Object.keys(d));
    }, data);
  }
  expect(welcomes(context)).toHaveLength(0);
  expect(await sw.evaluate(async () => (await chrome.storage.local.get('welcomeShown')).welcomeShown)).toBeUndefined();
});

test('marks the pin step only when Chrome says it is pinned', async ({ context }) => {
  const page = await welcomePage(context);
  const pin = page.locator('#step-pin');
  await page.evaluate(() => { chrome.action.getUserSettings = async () => ({ isOnToolbar: false }); });
  await page.waitForTimeout(1200);
  await expect(pin).not.toHaveClass(/done/);
  await page.evaluate(() => { chrome.action.getUserSettings = async () => ({ isOnToolbar: true }); });
  await expect(pin).toHaveClass(/done/);
  await expect(page.locator('#pinned')).toContainText('pinned');
  await page.screenshot({ path: '/tmp/alta/ext-welcome-pinned.png' });
  // No such API: no mark.
  await page.evaluate(() => { chrome.action.getUserSettings = undefined; });
  await expect(pin).not.toHaveClass(/done/);
  await expect(page.locator('#pinned')).toBeEmpty();
  await page.screenshot({ path: '/tmp/alta/ext-welcome.png' });
});

test('Open OTPilot opens the popup, or a window when that fails', async ({ context }) => {
  const page = await welcomePage(context);
  await page.evaluate(() => {
    window.__opened = 0;
    chrome.action.openPopup = async () => { window.__opened++; };
  });
  await page.getByRole('button', { name: 'Open OTPilot' }).click();
  await expect.poll(() => page.evaluate(() => window.__opened)).toBe(1);
  expect(context.pages().some(p => p.url().includes('popup.html'))).toBe(false);

  await page.evaluate(() => { chrome.action.openPopup = async () => { throw new Error('no'); }; });
  const opened = context.waitForEvent('page');
  await page.getByRole('button', { name: 'Open OTPilot' }).focus();
  await page.keyboard.press('Enter');
  const popup = await opened;
  await expect(popup).toHaveURL(/popup\.html\?window=1$/);
  await expect(popup.locator('#lock-setup')).toBeVisible();
});
