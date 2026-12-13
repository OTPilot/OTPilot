import { test, expect, seedUnlocked, waitForVault, writeAccounts, TEST_SECRET } from './fixtures.js';

// Name suggestion and editable name input in the save offer (forms.js /
// background.js suggestLoginName / pendingLoginOffer / resolvePendingLogin).

const SITE = 'http://localhost:8765/test';

async function vaultWith(context, extensionId, accounts = []) {
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/popup.html`);
  await page.evaluate(() => Promise.all([chrome.storage.local.clear(), chrome.storage.session.clear()]));
  await seedUnlocked(page, { accounts: [] });
  await page.reload();
  await waitForVault(page);
  if (accounts.length) await writeAccounts(page, accounts);
  return page;
}

const logins = page => page.evaluate(async () =>
  (await VaultStore.readAll(await VaultKeys.getKey())).items
    .filter(i => i.type === 'login')
    .map(i => ({ title: i.title, username: Vault.getValue(i, 'username') })));

async function signIn(site, email, password, page = 'login-nav.html') {
  await site.goto(`${SITE}/${page}`);
  await site.fill('input[name="email"]', email);
  await site.fill('input[name="password"]', password);
  await site.click('button');
}

// ── suggestLoginName unit tests (via full E2E flow) ───────────────────────

test('offer pre-fills name from "Title | Brand" page title', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId);
  const site = await context.newPage();
  await signIn(site, 'a@example.com', 'pass1', 'login-title-brand.html');
  const offer = site.locator('#otpilot-login-save');
  await expect(offer).toBeVisible();
  // The name input should be pre-filled with "Acme Corp" (the brand part).
  const nameInput = offer.locator('.otpilot-save-name');
  await expect(nameInput).toBeVisible();
  await expect(nameInput).toHaveValue('Acme Corp');
});

test('offer falls back to host name when title is purely generic ("Login")', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId);
  const site = await context.newPage();
  await signIn(site, 'a@example.com', 'pass1', 'login-title-generic.html');
  const offer = site.locator('#otpilot-login-save');
  await expect(offer).toBeVisible();
  const nameInput = offer.locator('.otpilot-save-name');
  await expect(nameInput).toBeVisible();
  // "Login" is a generic word → falls back to the capitalized host-derived name.
  await expect(nameInput).toHaveValue('localhost');
});

test('og:site_name takes priority over document.title', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId);
  const site = await context.newPage();
  await signIn(site, 'a@example.com', 'pass1', 'login-title-og.html');
  const offer = site.locator('#otpilot-login-save');
  await expect(offer).toBeVisible();
  const nameInput = offer.locator('.otpilot-save-name');
  await expect(nameInput).toBeVisible();
  // og:site_name "Foo App" wins over title "Login | Foo Service".
  await expect(nameInput).toHaveValue('Foo App');
});

test('title exceeding 40 chars falls back to host-derived name', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId);
  const site = await context.newPage();
  await signIn(site, 'a@example.com', 'pass1', 'login-title-long.html');
  const offer = site.locator('#otpilot-login-save');
  await expect(offer).toBeVisible();
  const nameInput = offer.locator('.otpilot-save-name');
  await expect(nameInput).toBeVisible();
  // The only non-generic part "your account on the greatest platform ever" > 40 chars
  // → fallback to host-derived.
  await expect(nameInput).toHaveValue('localhost');
});

test('user can edit the name before saving; the edited name is saved', async ({ context, extensionId }) => {
  const popup = await vaultWith(context, extensionId);
  const site = await context.newPage();
  await signIn(site, 'a@example.com', 'pass1', 'login-title-brand.html');
  const offer = site.locator('#otpilot-login-save');
  await expect(offer).toBeVisible();
  const nameInput = offer.locator('.otpilot-save-name');
  await expect(nameInput).toBeVisible();
  // Clear and type a custom name.
  await nameInput.clear();
  await nameInput.fill('My Custom Login');
  await offer.locator('.otpilot-save-confirm').click();
  await expect(offer).toHaveCount(0);
  await expect.poll(() => logins(popup)).toContainEqual(
    expect.objectContaining({ title: 'My Custom Login', username: 'a@example.com' })
  );
});

test('pressing Enter in the name field saves the login', async ({ context, extensionId }) => {
  const popup = await vaultWith(context, extensionId);
  const site = await context.newPage();
  await signIn(site, 'b@example.com', 'pass2', 'login-title-brand.html');
  const offer = site.locator('#otpilot-login-save');
  await expect(offer).toBeVisible();
  const nameInput = offer.locator('.otpilot-save-name');
  await nameInput.press('Enter');
  await expect(offer).toHaveCount(0);
  await expect.poll(() => logins(popup)).toContainEqual(
    expect.objectContaining({ title: 'Acme Corp', username: 'b@example.com' })
  );
});

test('suggested name is used when saving with default value', async ({ context, extensionId }) => {
  const popup = await vaultWith(context, extensionId);
  const site = await context.newPage();
  await signIn(site, 'c@example.com', 'pass3', 'login-title-brand.html');
  const offer = site.locator('#otpilot-login-save');
  await expect(offer).toBeVisible();
  await offer.locator('.otpilot-save-confirm').click();
  await expect(offer).toHaveCount(0);
  await expect.poll(() => logins(popup)).toContainEqual(
    expect.objectContaining({ title: 'Acme Corp', username: 'c@example.com' })
  );
});

test('no name input shown for update offers', async ({ context, extensionId }) => {
  const popup = await vaultWith(context, extensionId, [
    { name: 'GitHub', email: 'me@example.com', secret: TEST_SECRET, urls: 'localhost', password: 'old-pass' },
  ]);
  const site = await context.newPage();
  await signIn(site, 'me@example.com', 'brand-new', 'login-title-brand.html');
  const offer = site.locator('#otpilot-login-save');
  await expect(offer).toContainText('Update the password for GitHub?');
  // No name input for a plain update.
  await expect(offer.locator('.otpilot-save-name')).toHaveCount(0);
});

test('"Save as new" reveals a name input pre-filled with the suggested name', async ({ context, extensionId }) => {
  const popup = await vaultWith(context, extensionId, [
    // Same username → kind='update' → "Save as new" button appears.
    { name: 'GitHub', email: 'me@example.com', secret: TEST_SECRET, urls: 'localhost', password: 'old-pass' },
  ]);
  const site = await context.newPage();
  await signIn(site, 'me@example.com', 'brand-new-pass', 'login-title-brand.html');
  const offer = site.locator('#otpilot-login-save');
  await expect(offer).toBeVisible();
  await expect(offer).toContainText('Update the password for GitHub?');
  // No name input before clicking "Save as new".
  await expect(offer.locator('.otpilot-save-name')).toHaveCount(0);
  // Click "Save as new" — first click reveals the name input.
  await offer.locator('.otpilot-save-new').click();
  // Now the name input should appear.
  const nameInput = offer.locator('.otpilot-save-name');
  await expect(nameInput).toBeVisible();
  await expect(nameInput).toHaveValue('Acme Corp');
  // Click the Save button (now primary).
  await offer.locator('.otpilot-save-confirm').click();
  await expect(offer).toHaveCount(0);
  const saved = await logins(popup);
  expect(saved.some(l => l.title === 'Acme Corp' && l.username === 'me@example.com')).toBeTruthy();
});

// ── Regression: synthetic events must not trigger save ────────────────────

test('a synthetic Enter event from the page does not confirm the save', async ({ context, extensionId }) => {
  const popup = await vaultWith(context, extensionId);
  const site = await context.newPage();
  await signIn(site, 'd@example.com', 'pass4', 'login-title-brand.html');
  const offer = site.locator('#otpilot-login-save');
  await expect(offer).toBeVisible();
  const nameInput = offer.locator('.otpilot-save-name');
  await expect(nameInput).toBeVisible();
  // Dispatch a synthetic (untrusted) Enter — the page could do this.
  await site.evaluate(() => {
    const inp = document.querySelector('.otpilot-save-name');
    if (inp) inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
  });
  // The overlay must still be visible — untrusted Enter must not save.
  await site.waitForTimeout(400);
  await expect(offer).toBeVisible();
  await expect.poll(() => logins(popup)).toHaveLength(0);
});

test('a synthetic Escape from the page does not dismiss the save offer', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId);
  const site = await context.newPage();
  await signIn(site, 'e@example.com', 'pass5', 'login-title-brand.html');
  const offer = site.locator('#otpilot-login-save');
  await expect(offer).toBeVisible();
  // Dispatch a synthetic (untrusted) Escape.
  await site.evaluate(() => {
    const inp = document.querySelector('.otpilot-save-name');
    if (inp) inp.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  });
  await site.waitForTimeout(400);
  // The overlay must still be visible — untrusted Escape must not dismiss.
  await expect(offer).toBeVisible();
});

// ── Regression: frame title does not leak to the suggested name ───────────

test('frame title (even a non-generic branded one) is not used as suggested name', async ({ context, extensionId }) => {
  // Frame has og:site_name="Acme Identity Portal" — a distinctive non-generic title.
  // The top page title is "Sign in" (generic) → host fallback.
  // forms.js skips IN_FRAME, so the frame's metadata is never sent.
  const popup = await vaultWith(context, extensionId);
  const site = await context.newPage();
  const frameUrl = `http://localhost:8765/test/login-frame-branded.html`;
  await site.goto(`http://localhost:8765/test/login-title-frame.html?frame=${encodeURIComponent(frameUrl)}`);
  const frame = site.frameLocator('#frm');
  await frame.locator('input[name="email"]').fill('frame@example.com');
  await frame.locator('input[name="password"]').fill('frame-pass');
  await frame.getByRole('button', { name: 'Sign in' }).click();
  const offer = site.locator('#otpilot-login-save');
  await expect(offer).toBeVisible({ timeout: 8000 });
  // This is a kind='new' offer, so the name input is shown.
  const nameInput = offer.locator('.otpilot-save-name');
  await expect(nameInput).toBeVisible();
  const val = await nameInput.inputValue();
  // Must be the host fallback ("localhost"), NOT the frame's brand title.
  expect(val).not.toContain('Acme');
  expect(val).not.toContain('Identity');
  expect(val).not.toContain('Portal');
  // The host fallback for localhost is 'localhost'.
  expect(val).toBe('localhost');
});

// ── Regression: step-1 title only used when URL/username branch accepted it ──

test('two-step sign-in: step-1 brand title is used when usernames match', async ({ context, extensionId }) => {
  // Step 1 page: "Sign in | Acme Corp" → suggests "Acme Corp".
  // Step 2 page: "Sign in — step 2" (generic/step) → would fall back to host.
  // With fix 3, step-1 title wins when the username matches.
  const popup = await vaultWith(context, extensionId);
  const site = await context.newPage();
  await site.goto(`${SITE}/login-step1-title.html`);
  await site.fill('input[name="identifier"]', 'acme@example.com');
  await site.click('button[type="submit"]');
  await expect(site).toHaveURL(/login-step2\.html/);
  await site.fill('input[name="password"]', 'acme-pass');
  await site.getByRole('button', { name: 'Sign in' }).click();
  const offer = site.locator('#otpilot-login-save');
  await expect(offer).toBeVisible();
  const nameInput = offer.locator('.otpilot-save-name');
  await expect(nameInput).toBeVisible();
  // Step-1 title contributed "Acme Corp"
  await expect(nameInput).toHaveValue('Acme Corp');
  await offer.locator('.otpilot-save-confirm').click();
  await expect.poll(() => logins(popup)).toContainEqual(
    expect.objectContaining({ title: 'Acme Corp', username: 'acme@example.com' })
  );
});

test('two-step: step-1 brand title is NOT used when a different username is typed', async ({ context, extensionId }) => {
  // If the user abandons the first step and signs in again with a different
  // account, the step-1 title from the previous flow must not leak.
  const popup = await vaultWith(context, extensionId);
  const site = await context.newPage();
  // Start step 1 with one username (gets the title stored)
  await site.goto(`${SITE}/login-step1-title.html`);
  await site.fill('input[name="identifier"]', 'old@example.com');
  await site.click('button[type="submit"]');
  await expect(site).toHaveURL(/login-step2\.html/);
  // Now go back and start fresh with a different username on login-nav.html
  await site.goto(`${SITE}/login-nav.html`);
  await site.fill('input[name="email"]', 'new@example.com');
  await site.fill('input[name="password"]', 'new-pass');
  await site.click('button');
  await expect(site).toHaveURL(/welcome\.html/);
  const offer = site.locator('#otpilot-login-save');
  await expect(offer).toBeVisible();
  const nameInput = offer.locator('.otpilot-save-name');
  await expect(nameInput).toBeVisible();
  // This is a plain login-nav.html (title: "Sign in") → host fallback, NOT "Acme Corp".
  await expect(nameInput).toHaveValue('localhost');
});
