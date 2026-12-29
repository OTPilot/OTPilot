import { test as base, chromium, expect as pwExpect } from '@playwright/test';
import path from 'path';
import { fileURLToPath } from 'url';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { execFileSync } from 'child_process';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const extensionPath = path.resolve(__dirname, '..');

export const test = base.extend({
  // Every fresh profile is a new install, which opens welcome.html in a tab of
  // its own (background.js openWelcome): closed before the test starts, so it
  // never takes a test's focus or counts among its pages. `keepWelcome` keeps it.
  keepWelcome: [false, { option: true }],

  context: async ({ keepWelcome }, use, testInfo) => {
    // Fresh isolated profile per test — prevents session-restore from stale tabs
    // and lock conflicts when tests run in parallel.
    const userDataDir = mkdtempSync(path.join(tmpdir(), 'otpilot-test-'));
    // HEADLESS=1: Chrome's new headless mode, which loads extensions — no
    // windows popping up while you work. CI runs headed under xvfb.
    const headless = !!process.env.HEADLESS;
    const launch = () => chromium.launchPersistentContext(userDataDir, {
      headless,
      ...(headless ? { channel: 'chromium' } : {}),
      args: [
        `--disable-extensions-except=${extensionPath}`,
        `--load-extension=${extensionPath}`,
        // BarcodeDetector requires an explicit opt-in on Linux in Playwright's
        // Chromium bundle — without this flag detect() silently returns [].
        '--enable-blink-features=BarcodeDetection',
      ],
    });
    // On CI (xvfb, several workers) Chromium sometimes exits right away with
    // "The platform failed to initialize" — it couldn't reach the virtual
    // display. Only that launch failure is retried, never a test.
    let context;
    for (let attempt = 1; ; attempt++) {
      try { context = await launch(); break; } catch (e) {
        if (attempt >= 3 || !/platform failed to initialize/i.test(String(e?.message))) throw e;
        await new Promise(r => setTimeout(r, 500 * attempt));
      }
    }
    // On failure, keep what each page showed and logged (content scripts
    // log to their page's console) — CI uploads test-results/.
    const logs = [];
    const watch = page => page.on('console', m => logs.push(`[${page.url()}] ${m.type()}: ${m.text()}`));
    context.pages().forEach(watch);
    context.on('page', watch);
    if (!keepWelcome) await closeWelcome(context);
    await use(context);
    if (testInfo.status !== testInfo.expectedStatus) {
      for (const [i, page] of context.pages().entries()) {
        await page.screenshot({ path: testInfo.outputPath(`page-${i}.png`) }).catch(() => {});
      }
      try { writeFileSync(testInfo.outputPath('console.txt'), logs.join('\n') || '(no console output)'); } catch { /* ignore */ }
    }
    // Headless Chrome sometimes never answers the close: don't let that eat
    // the test's time — stop that browser (found by its profile) instead.
    let timer;
    const closed = await Promise.race([
      context.close().then(() => true),
      new Promise(r => { timer = setTimeout(() => r(false), headless ? 2000 : 600000); }),
    ]);
    clearTimeout(timer);
    if (!closed) { try { execFileSync('pkill', ['-f', userDataDir]); } catch { /* already gone */ } }
    try { rmSync(userDataDir, { recursive: true, force: true }); } catch { /* ignore */ }
  },

  extensionId: async ({ context }, use) => {
    // Headless: chrome://extensions may not render; the background worker's
    // URL carries the id.
    if (process.env.HEADLESS) {
      const sw = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
      await use(new URL(sw.url()).host);
      return;
    }
    const page = await context.newPage();
    await page.goto('chrome://extensions/');

    const id = await page.evaluate(() => {
      const manager = document.querySelector('extensions-manager');
      const items = manager?.shadowRoot
        ?.querySelector('extensions-item-list')
        ?.shadowRoot?.querySelectorAll('extensions-item');
      return items?.[0]?.id ?? '';
    });

    await page.close();
    await use(id);
  },
});

export async function closeWelcome(context) {
  for (const end = Date.now() + 15_000; Date.now() < end; await new Promise(r => setTimeout(r, 50))) {
    const page = context.pages().find(p => p.url().endsWith('/welcome.html'));
    if (page) return page.close();
  }
  throw new Error('a new install did not open welcome.html');
}

export { expect } from '@playwright/test';

// An unlock runs PBKDF2 (600k iterations): on a busy CI runner it can take
// well over the default 5 s, so what follows one waits longer.
export const UNLOCK_MS = 20_000;

// 2.0 lock (vaultLock.js): a vault key wrapped with master password "test",
// precomputed so tests don't pay 600k PBKDF2 iterations to seed state.
export const TEST_PASSWORD = 'test';
export const TEST_VAULT_KEY = 'InTvldGAh9nN01G9O515s6SYk2Y2PpsIqcOcerUwniA=';
export const TEST_VAULT_KEY_WRAPPED = {
  v: 1, kdf: 'PBKDF2-SHA256', iterations: 600000,
  salt: 'JoyBwLfbf2jvCvB8DpfgnA==', iv: 'Mkz2NDaKMeHzl4mC',
  ct: 'bWPI8+0v+o+7dOkjYq9bswymxr7+HrO/26b4cKtcQPHgTga1TX19NCJNbyUUUa+H',
};
// A real v1 `auth` sentinel for master password "test" (PBKDF2 200k), for the
// v1 → 2.0 lock migration.
export const LEGACY_AUTH_TEST = {
  salt: 'JA8fy6ewiqPiiX/V27PBag==', iv: 'SAKjjnloyIl4alNE',
  data: 'ZgB6qHt38D93fmJfMdgHjKqWGBeOEP0K8CVyTzrqOw==',
};

// Seeds an unlocked vault plus any extra chrome.storage.local data. Call from
// an extension page (it needs chrome.storage.session). The seeded user has
// already checked their recovery key, so no one-time notice shows.
export function seedUnlocked(page, local = {}) {
  return page.evaluate(([wrapped, vk, extra]) => Promise.all([
    chrome.storage.local.set({ vaultKeyWrapped: wrapped, recoveryKeyAcknowledged: true, recoveryKeyChecked: true, ...extra }),
    chrome.storage.session.set({ vaultKeyUnlocked: vk }),
  ]), [TEST_VAULT_KEY_WRAPPED, TEST_VAULT_KEY, local]);
}

// Same, but locked (master password set, vault key not in the session).
export function seedLocked(page, local = {}) {
  return page.evaluate(([wrapped, extra]) => Promise.all([
    chrome.storage.local.set({ vaultKeyWrapped: wrapped, recoveryKeyAcknowledged: true, recoveryKeyChecked: true, ...extra }),
    chrome.storage.session.clear(),
  ]), [TEST_VAULT_KEY_WRAPPED, local]);
}
export const TEST_SECRET = 'JBSWY3DPEHPK3PXP'; // from test/qr-anchor.html

// 2.0: accounts live encrypted in the vault. Read/replace the v1-shaped list
// through the adapter, from an unlocked extension page (e.g. the popup).
export function readAccounts(page) {
  return page.evaluate(async () => VaultAccounts.load(await VaultKeys.getKey()));
}

export function writeAccounts(page, accounts) {
  return page.evaluate(async accs => {
    const key = await VaultKeys.getKey();
    const known = new Set((await VaultAccounts.load(key)).map(a => a._id));
    await VaultAccounts.save(accs, key, known);
  }, accounts);
}

// The popup hides its lock overlay before its first vault read (which runs the
// v1 migration) has finished: wait for that before asserting on storage.
export async function waitForVault(page) {
  await pwExpect.poll(() => page.evaluate(async () => !!(await chrome.storage.local.get('vaultMeta')).vaultMeta?.migratedAt)).toBe(true);
}

// The recovery-key screen (popup #lock-kit): on to the check, paste the key.
export async function confirmRecoveryKit(page) {
  await pwExpect(page.locator('#lock-kit-key')).not.toBeEmpty();
  const key = await page.locator('#lock-kit-key').textContent();
  await page.locator('#lock-kit-next').click();
  await page.locator('#lock-kit-input').fill(key);
  await page.locator('#lock-kit-done').click();
}

// #sv-restore opens on the one-time code; the recovery key is one link away
// (not when the vault was already switched to it, or there's nothing to pick).
export async function useRecoveryKey(page) {
  await pwExpect(page.locator('#sv-restore')).toBeVisible();
  const link = page.locator('#btn-restore-use-key');
  if (await link.isVisible()) await link.click();
}

// Hovers the account's Home row and clicks its launch button; resolves to the
// tab it opened.
export async function launchFromRow(context, popup, name) {
  const item = popup.locator('#home-list .lc-item', { hasText: name });
  let tabs = 0;
  const count = () => tabs++;
  context.on('page', count);
  const opened = context.waitForEvent('page');
  // Shown on hover or focus: focus is steadier than a hover in CI. Home can
  // draw the row again in between, which drops the focus and hides the button:
  // focused again until one click lands. Never two: it stops once the tab is
  // there or the popup has closed (which it does after launching).
  await pwExpect(async () => {
    if (tabs || popup.isClosed()) return;
    await item.locator('.lc-row').focus();
    await item.locator('.lc-launch').click({ timeout: 1000 })
      .catch(e => { if (!tabs && !popup.isClosed()) throw e; });
  }).toPass({ timeout: 15_000 });
  const site = await opened;
  pwExpect(tabs).toBe(1);
  context.off('page', count);
  return site;
}
