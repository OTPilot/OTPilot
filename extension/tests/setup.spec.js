import { test, expect, seedUnlocked, readAccounts, writeAccounts, waitForVault, TEST_SECRET, TEST_PASSWORD } from './fixtures.js';
import { press, ui, unlockFrom } from './pageUi.js';

async function seedStorage(popupPage, overrides = {}) {
  await seedUnlocked(popupPage);
  await popupPage.evaluate(([extra]) => {
    return new Promise(r => chrome.storage.local.set({
      accounts: [],
      ...extra,
    }, r));
  }, [overrides]);
}

// ── qr-anchor.html: otpauth:// in <a> tag (fastest detection path) ────────────

test('detects otpauth anchor and shows suggestion overlay', async ({ context, extensionId }) => {
  const popupPage = await context.newPage();
  await popupPage.goto(`chrome-extension://${extensionId}/popup.html`);
  await seedStorage(popupPage);
  await popupPage.close();

  const page = await context.newPage();
  await page.goto('http://localhost:8765/test/qr-anchor.html');

  const overlay = page.locator('#otpilot-suggestion');
  await expect(overlay).toBeVisible({ timeout: 5000 });
  await expect((await ui(page, 'suggest')).locator('body')).toContainText('TestApp');
  await expect((await ui(page, 'suggest')).locator('.otpilot-primary')).toContainText('Add account');
  await expect((await ui(page, 'suggest')).locator('.otpilot-secondary')).toContainText('Not now');
});

test('no overlay when the account is already saved', async ({ context, extensionId }) => {
  const popupPage = await context.newPage();
  await popupPage.goto(`chrome-extension://${extensionId}/popup.html`);
  await seedStorage(popupPage, {
    accounts: [{ name: 'TestApp', secret: TEST_SECRET, urls: 'localhost', email: '' }],
  });
  await popupPage.close();

  const page = await context.newPage();
  await page.goto('http://localhost:8765/test/qr-anchor.html');

  await page.waitForTimeout(2000);
  await expect(page.locator('#otpilot-suggestion')).not.toBeVisible();
});

test("a secret saved for another site doesn't stop the offer", async ({ context, extensionId }) => {
  const popupPage = await context.newPage();
  await popupPage.goto(`chrome-extension://${extensionId}/popup.html`);
  await seedStorage(popupPage, { accounts: [{ name: 'Other', secret: TEST_SECRET, urls: 'other.example', email: '' }] });
  await popupPage.close();

  const page = await context.newPage();
  await page.goto('http://localhost:8765/test/qr-anchor.html');
  await expect(page.locator('#otpilot-suggestion')).toBeVisible();
});

test('no overlay when no master password is set up', async ({ context, extensionId }) => {
  const popupPage = await context.newPage();
  await popupPage.goto(`chrome-extension://${extensionId}/popup.html`);
  await popupPage.evaluate(() => new Promise(r => chrome.storage.local.clear(r)));
  await popupPage.close();

  const page = await context.newPage();
  await page.goto('http://localhost:8765/test/qr-anchor.html');

  await page.waitForTimeout(2000);
  await expect(page.locator('#otpilot-suggestion')).not.toBeVisible();
});

test('dismiss overlay via Not now button', async ({ context, extensionId }) => {
  const popupPage = await context.newPage();
  await popupPage.goto(`chrome-extension://${extensionId}/popup.html`);
  await seedStorage(popupPage);
  await popupPage.close();

  const page = await context.newPage();
  await page.goto('http://localhost:8765/test/qr-anchor.html');

  const overlay = page.locator('#otpilot-suggestion');
  await expect(overlay).toBeVisible({ timeout: 5000 });
  await press((await ui(page, 'suggest')).locator('.otpilot-secondary'));
  await expect(overlay).not.toBeVisible();
});

// ── qr-img-modal.html: <img> QR injected into modal via MutationObserver ─────

test('detects QR image inside dynamically injected modal', async ({ context, extensionId }) => {
  const popupPage = await context.newPage();
  await popupPage.goto(`chrome-extension://${extensionId}/popup.html`);
  await seedStorage(popupPage);
  await popupPage.close();

  const page = await context.newPage();
  await page.goto('http://localhost:8765/test/qr-img-modal.html');

  // Modal is not in the DOM at load time — click to inject it
  await page.getByRole('button', { name: 'Open 2FA setup' }).click();

  // MutationObserver triggers detection after modal is injected and image loads
  const overlay = page.locator('#otpilot-suggestion');
  await expect(overlay).toBeVisible({ timeout: 15000 });
  await expect((await ui(page, 'suggest')).locator('.otpilot-primary')).toContainText('Add account');
});

test('detects the Supabase QR when issuer comes before secret in the image alt', async ({ context, extensionId }) => {
  const popup = await context.newPage();
  await popup.goto(`chrome-extension://${extensionId}/popup.html`);
  await seedStorage(popup);
  const page = await context.newPage();
  await page.route('**/account/security', route => route.fulfill({ contentType: 'text/html', body: `<!doctype html>
    <script src="/qrcode.js"></script>
    <button>Generate QR code</button>
    <script>
      document.querySelector('button').onclick = () => {
        const uri = 'otpauth://totp/Supabase:qa%2Btest%40example.com?issuer=Supabase&secret=${TEST_SECRET}';
        const qr = qrcode(0, 'H'); qr.addData(uri); qr.make();
        const img = new Image(190, 190);
        img.alt = uri;
        img.src = 'data:image/svg+xml;utf8,' + encodeURIComponent(qr.createSvgTag(4, 16));
        const dialog = document.createElement('div'); dialog.setAttribute('role', 'dialog');
        dialog.append(img); document.body.append(dialog);
      };
    </script>` }));
  await page.goto('http://localhost:8765/account/security');
  await page.getByRole('button', { name: 'Generate QR code' }).click();
  const offer = page.locator('#otpilot-suggestion');
  await expect((await ui(page, 'suggest')).locator('body')).toContainText('Supabase', { timeout: 5000 });
  await press((await ui(page, 'suggest')).locator('.otpilot-primary'));
  await expect.poll(() => readAccounts(popup)).toEqual([expect.objectContaining({ name: 'Supabase', email: 'qa+test@example.com', secret: TEST_SECRET })]);
});

// ── qr-svg.html: inline <svg> QR (Sentry / qrcode.react pattern) ─────────────

test('detects inline SVG QR code', async ({ context, extensionId }) => {
  const popupPage = await context.newPage();
  await popupPage.goto(`chrome-extension://${extensionId}/popup.html`);
  await seedStorage(popupPage);
  await popupPage.close();

  const page = await context.newPage();
  await page.goto('http://localhost:8765/test/qr-svg.html');

  // SVG is static in the HTML — waitForSelector resolves immediately
  await page.waitForSelector('#qr-wrap svg', { timeout: 5000 });

  // Detection runs after SVG is in the DOM (MutationObserver fires)
  const overlay = page.locator('#otpilot-suggestion');
  await expect(overlay).toBeVisible({ timeout: 15000 });
  await expect((await ui(page, 'suggest')).locator('.otpilot-primary')).toContainText('Add account');
});

// ── 2fa-plaintext.html: base32 secret as a text node (Twitter "Can't scan") ──

test('detects base32 secret in a text node', async ({ context, extensionId }) => {
  const popupPage = await context.newPage();
  await popupPage.goto(`chrome-extension://${extensionId}/popup.html`);
  await seedStorage(popupPage);
  await popupPage.close();

  const page = await context.newPage();
  await page.goto('http://localhost:8765/test/2fa-plaintext.html');

  const overlay = page.locator('#otpilot-suggestion');
  await expect(overlay).toBeVisible({ timeout: 5000 });
  await expect((await ui(page, 'suggest')).locator('.otpilot-primary')).toContainText('Add account');
});

// ── settings-authentication.html: Vercel-style /authentication path ──────────
// The URL path contains "authentication" (not "authenticator"), so detection
// only fires because PATH_RE matches the "authenticat(?:or|ion)" alternation.

test('detects secret on an /authentication path (Vercel-style)', async ({ context, extensionId }) => {
  const popupPage = await context.newPage();
  await popupPage.goto(`chrome-extension://${extensionId}/popup.html`);
  await seedStorage(popupPage);
  await popupPage.close();

  const page = await context.newPage();
  await page.goto('http://localhost:8765/test/settings-authentication.html');

  const overlay = page.locator('#otpilot-suggestion');
  await expect(overlay).toBeVisible({ timeout: 5000 });
  await expect((await ui(page, 'suggest')).locator('body')).toContainText('Vercel');
  await expect((await ui(page, 'suggest')).locator('.otpilot-primary')).toContainText('Add account');
});

// ── 2fa-host-modal.html: overlay must not dismiss the host page's modal ───────
// Sites like Vercel close their 2FA modal on an outside pointerdown (which then
// rotates the secret). Clicking an OTPilot overlay button must not trigger that.

test('OTPilot overlay does not dismiss the host page modal', async ({ context, extensionId }) => {
  const popupPage = await context.newPage();
  await popupPage.goto(`chrome-extension://${extensionId}/popup.html`);
  await seedStorage(popupPage);
  await popupPage.close();

  const page = await context.newPage();
  await page.goto('http://localhost:8765/test/2fa-host-modal.html');

  const overlay = page.locator('#otpilot-suggestion');
  await expect(overlay).toBeVisible({ timeout: 5000 });
  await expect(page.locator('#host-modal')).toBeVisible();

  // Clicking OTPilot's "Add account" must not bubble out and close the host modal.
  await press((await ui(page, 'suggest')).locator('.otpilot-primary'));
  await expect(page.locator('#host-modal')).toBeVisible();
});

// ── 2fa-input-secret.html: base32 in <input> value (Sentry secret field) ─────

test('detects base32 secret inside an input value', async ({ context, extensionId }) => {
  const popupPage = await context.newPage();
  await popupPage.goto(`chrome-extension://${extensionId}/popup.html`);
  await seedStorage(popupPage);
  await popupPage.close();

  const page = await context.newPage();
  await page.goto('http://localhost:8765/test/2fa-input-secret.html');

  const overlay = page.locator('#otpilot-suggestion');
  await expect(overlay).toBeVisible({ timeout: 5000 });
  await expect((await ui(page, 'suggest')).locator('.otpilot-primary')).toContainText('Add account');
});

// ── enrollment.html: Sentry full flow — input secret + token confirmation ─────

test('shows code-reveal overlay after adding on enrollment page', async ({ context, extensionId }) => {
  const popupPage = await context.newPage();
  await popupPage.goto(`chrome-extension://${extensionId}/popup.html`);
  await seedStorage(popupPage);
  await popupPage.close();

  const page = await context.newPage();
  await page.goto('http://localhost:8765/test/enrollment.html');

  // Suggestion overlay appears from the readonly secret input
  const suggestion = page.locator('#otpilot-suggestion');
  await expect(suggestion).toBeVisible({ timeout: 5000 });

  // Click "Add account"
  await press((await ui(page, 'suggest')).locator('.otpilot-primary'));

  // Code-reveal overlay should appear with a 6-digit code
  const reveal = (await ui(page, 'suggest')).locator('.otpilot-reveal-code');
  await expect(reveal).toBeVisible({ timeout: 3000 });
  const codeText = await reveal.innerText();
  await expect(codeText.replace(/\s/g, '')).toMatch(/^\d{6}$/);
});

test('does not auto-fill the token field on enrollment page', async ({ context, extensionId }) => {
  const popupPage = await context.newPage();
  await popupPage.goto(`chrome-extension://${extensionId}/popup.html`);
  await seedStorage(popupPage);
  await popupPage.close();

  const page = await context.newPage();
  await page.goto('http://localhost:8765/test/enrollment.html');

  const suggestion = page.locator('#otpilot-suggestion');
  await expect(suggestion).toBeVisible({ timeout: 5000 });
  await press((await ui(page, 'suggest')).locator('.otpilot-primary'));

  // Wait enough time for auto-fill to have fired if it were going to
  await page.waitForTimeout(1500);

  // Token confirmation field must remain empty — enrollment guard blocked auto-fill
  const tokenInput = page.locator('input[name="authenticator_token"]');
  await expect(tokenInput).toHaveValue('');
});

// ── A 2FA code for a site that already has a login ───────────────────────────


async function withLogins(context, extensionId, logins) {
  const popup = await context.newPage();
  await popup.goto(`chrome-extension://${extensionId}/popup.html`);
  await seedStorage(popup);
  await popup.reload();
  await waitForVault(popup);
  await writeAccounts(popup, logins);
  return popup;
}

test('a code set up on a subdomain is offered to the login saved for the parent domain, not a second account', async ({ context, extensionId }) => {
  const popup = await withLogins(context, extensionId, [{ name: 'DigitalOcean', email: 'me@example.com', secret: '', urls: 'localhost', password: 'pw' }]);
  const page = await context.newPage();
  await page.goto('http://cloud.localhost:8765/test/qr-anchor.html');
  const overlay = page.locator('#otpilot-suggestion');
  await expect((await ui(page, 'suggest')).locator('body')).toContainText('Add this 2FA code to DigitalOcean — me@example.com?');
  await press((await ui(page, 'suggest')).locator('.otpilot-attach'));
  await expect.poll(async () => (await readAccounts(popup)).map(a => [a.name, a.email, a.password, a.secret]))
    .toEqual([['DigitalOcean', 'me@example.com', 'pw', TEST_SECRET]]);
});

test('"Save as new" still creates a separate account', async ({ context, extensionId }) => {
  const popup = await withLogins(context, extensionId, [{ name: 'DigitalOcean', email: 'me@example.com', secret: '', urls: 'localhost', password: 'pw' }]);
  const page = await context.newPage();
  await page.goto('http://localhost:8765/test/qr-anchor.html');
  const overlay = page.locator('#otpilot-suggestion');
  await press((await ui(page, 'suggest')).locator('.otpilot-save-new'));
  await expect.poll(async () => (await readAccounts(popup)).map(a => [a.name, a.secret]).sort())
    .toEqual([['DigitalOcean', ''], ['TestApp', TEST_SECRET]]);
});

test('locked: after unlocking, the code is offered to the existing login', async ({ context, extensionId }) => {
  const popup = await withLogins(context, extensionId, [{ name: 'DigitalOcean', email: '', secret: '', urls: 'localhost', password: 'pw' }]);
  await popup.evaluate(() => VaultLock.lock());
  const page = await context.newPage();
  await page.goto('http://localhost:8765/test/qr-anchor.html');
  await unlockFrom(context, (await ui(page, 'suggest')).locator('.otpilot-login-unlock'), TEST_PASSWORD);
  const overlay = page.locator('#otpilot-suggestion');
  // The unlock (PBKDF2) can take a while on a loaded machine.
  await expect((await ui(page, 'suggest')).locator('body')).toContainText('Add this 2FA code to DigitalOcean?', { timeout: 15000 });
  await press((await ui(page, 'suggest')).locator('.otpilot-attach'));
  await expect.poll(async () => (await readAccounts(popup)).map(a => [a.name, a.email, a.secret]))
    .toEqual([['DigitalOcean', 'demo@example.com', TEST_SECRET]]);
});

test("attaching adds the setup page's host to the login's URLs, so the code fills there", async ({ context, extensionId }) => {
  const popup = await withLogins(context, extensionId, [{ name: 'DigitalOcean', email: 'me@example.com', secret: '', urls: 'www.localhost', password: 'pw' }]);
  const page = await context.newPage();
  await page.goto('http://cloud.localhost:8765/test/qr-anchor.html');
  await press((await ui(page, 'suggest')).locator('.otpilot-attach'));
  await expect.poll(async () => (await readAccounts(popup)).map(a => [a.urls, a.secret]))
    .toEqual([['www.localhost\ncloud.localhost', TEST_SECRET]]);
});
