import { test, expect, writeAccounts, readAccounts, seedUnlocked, TEST_SECRET } from './fixtures.js';

// As the popup's Fill Page does: the permission for one code, then the page.
const fillPageCode = (popup, tabId) => popup.evaluate(async tabId => {
  const [a] = await VaultAccounts.load(await VaultKeys.getKey());
  await chrome.runtime.sendMessage({ action: 'vaultAllowCode', tabId, id: a._id });
  return chrome.tabs.sendMessage(tabId, { action: 'fill', id: a._id });
}, tabId);

test('autofill test page has OTP input field', async ({ context }) => {
  const page = await context.newPage();
  await page.goto('http://localhost:8765/test/autofill.html');

  const input = page.locator('input[name="otp_token"]');
  await expect(input).toBeVisible();
  await expect(input).toHaveAttribute('autocomplete', 'one-time-code');
  await expect(input).toHaveAttribute('maxlength', '6');
});

test('content script fills OTP field when triggered via extension message', async ({ context, extensionId }) => {
  // Use the popup page as the extension context for sending messages
  const popupPage = await context.newPage();
  await popupPage.goto(`chrome-extension://${extensionId}/popup.html`);

  // Pre-seed: session unlocked + account matching localhost
  await seedUnlocked(popupPage);
  await popupPage.evaluate(([secret]) => {
    return new Promise(r => chrome.storage.local.set({
      accounts: [{ name: 'TestApp', secret, urls: 'localhost', email: '' }],
      activeIndex: 0,
    }, r));
  }, [TEST_SECRET]);

  // Navigate to the autofill page and wait for content script to run
  const autofillPage = await context.newPage();
  await autofillPage.goto('http://localhost:8765/test/autofill.html');
  await autofillPage.waitForLoadState('networkidle');

  // Send the fill message from the extension (popup) context
  const tabId = await popupPage.evaluate(async () => {
    const tabs = await chrome.tabs.query({ url: 'http://localhost:8765/test/autofill.html' });
    return tabs[0]?.id ?? null;
  });

  expect(tabId).not.toBeNull();

  await fillPageCode(popupPage, tabId);

  // OTP field should now contain a 6-digit code
  const input = autofillPage.locator('input[name="otp_token"]');
  await expect(input).toHaveValue(/^\d{6}$/, { timeout: 5000 });
});

test("Instagram's 2FA field (verificationCode) is filled", async ({ context, extensionId }) => {
  const popupPage = await context.newPage();
  await popupPage.goto(`chrome-extension://${extensionId}/popup.html`);
  await seedUnlocked(popupPage);
  await popupPage.evaluate(([secret]) => new Promise(r => chrome.storage.local.set({
    accounts: [{ name: 'Instagram', secret, urls: 'localhost', email: '' }],
    activeIndex: 0,
  }, r)), [TEST_SECRET]);
  const page = await context.newPage();
  await page.goto('http://localhost:8765/test/2fa-instagram.html');
  await page.waitForLoadState('networkidle');
  const tabId = await popupPage.evaluate(async () => (await chrome.tabs.query({ url: 'http://localhost:8765/test/2fa-instagram.html' }))[0]?.id ?? null);
  await fillPageCode(popupPage, tabId);
  await expect(page.locator('input[name="verificationCode"]')).toHaveValue(/^\d{6}$/, { timeout: 5000 });
});

test('filled code is highlighted (filled class added)', async ({ context, extensionId }) => {
  const popupPage = await context.newPage();
  await popupPage.goto(`chrome-extension://${extensionId}/popup.html`);

  await seedUnlocked(popupPage);
  await popupPage.evaluate(([secret]) => {
    return new Promise(r => chrome.storage.local.set({
      accounts: [{ name: 'TestApp', secret, urls: 'localhost', email: '' }],
      activeIndex: 0,
    }, r));
  }, [TEST_SECRET]);

  const autofillPage = await context.newPage();
  await autofillPage.goto('http://localhost:8765/test/autofill.html');
  await autofillPage.waitForLoadState('networkidle');

  const tabId = await popupPage.evaluate(async () => {
    const tabs = await chrome.tabs.query({ url: 'http://localhost:8765/test/autofill.html' });
    return tabs[0]?.id ?? null;
  });

  await fillPageCode(popupPage, tabId);

  // autofill.html adds a .filled class when input has 6 chars
  const input = autofillPage.locator('input[name="otp_token"]');
  await expect(input).toHaveClass(/filled/, { timeout: 5000 });
});

