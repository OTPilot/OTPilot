import { test as base, chromium, expect } from '@playwright/test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { seedUnlocked, waitForVault, writeAccounts, closeWelcome } from './fixtures.js';
import { ui } from './pageUi.js';

// Back to a page kept in the back/forward cache (which Playwright's own launch
// turns off): its offer is drawn again and fills. Made-up site and account.

const extension = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const test = base.extend({
  context: async ({}, use) => {
    const dir = mkdtempSync(path.join(tmpdir(), 'otpilot-test-'));
    const context = await chromium.launchPersistentContext(dir, {
      headless: !!process.env.HEADLESS,
      ...(process.env.HEADLESS ? { channel: 'chromium' } : {}),
      ignoreDefaultArgs: ['--disable-back-forward-cache'],
      args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
    });
    await closeWelcome(context);
    await use(context);
    await context.close();
    rmSync(dir, { recursive: true, force: true });
  },
});

async function signInPage(context) {
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
  const popup = await context.newPage();
  await popup.goto(`chrome-extension://${new URL(worker.url()).host}/popup.html`);
  await seedUnlocked(popup, { accounts: [] });
  await popup.reload();
  await waitForVault(popup);
  await writeAccounts(popup, [{ name: 'Acme', email: 'dana@acme.example', secret: '', urls: 'acme.example', password: 'demo-only-1' }]);
  await context.route('https://acme.example/**', r => r.fulfill({
    contentType: 'text/html',
    body: '<!doctype html><title>x</title><body><form onsubmit="return false"><input name="email" autocomplete="username">'
      + '<input type="password" name="password" autocomplete="current-password"><button>Sign in</button></form>',
  }));
  const site = await context.newPage();
  await site.goto('https://acme.example/login');
  const choice = (await ui(site, 'offer')).locator('.otpilot-login-choice');
  await expect(choice).toHaveAttribute('data-armed', '1');
  return { site, choice };
}

test('back to a page from the back/forward cache, its offer fills', async ({ context }) => {
  const { site, choice } = await signInPage(context);
  const at = await choice.boundingBox();
  await site.evaluate(() => addEventListener('pageshow', e => { window.persisted = e.persisted; }));
  await site.goto('https://acme.example/login?second');
  await ui(site, 'offer');
  await site.evaluate(() => history.back());
  await expect.poll(() => site.evaluate(() => window.persisted).catch(() => null)).toBe(true);
  await site.waitForTimeout(1500);
  // (Playwright doesn't see the frames of a restored page: clicked where it is.)
  await site.mouse.move(at.x + 20, at.y + 10);
  await site.waitForTimeout(650);
  await site.mouse.click(at.x + 20, at.y + 10);
  await expect(site.locator('input[name="password"]')).toHaveValue('demo-only-1');
});
