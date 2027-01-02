import { test, expect, seedUnlocked, waitForVault, writeAccounts, readAccounts, TEST_PASSWORD, UNLOCK_MS } from './fixtures.js';
import { press, ui, askUnlock, unlockFrom } from './pageUi.js';

// Unlocking from a card in a page: the password is typed in OTPilot's own
// window, and only what was asked goes on. Made-up sites and accounts.

const SITE = 'https://acme.example';
const login = { name: 'Acme', email: 'dana@acme.example', secret: '', urls: 'acme.example', password: 'demo-only-1' };
const FORM = '<form onsubmit="return false"><input name=email autocomplete=username><input name=password type=password><button>Sign in</button></form>';

async function lockedSite(context, extensionId, accounts = [login], body = FORM) {
  const popup = await context.newPage();
  await popup.goto(`chrome-extension://${extensionId}/popup.html`);
  await popup.evaluate(() => Promise.all([chrome.storage.local.clear(), chrome.storage.session.clear()]));
  await seedUnlocked(popup, { accounts: [] });
  await popup.reload();
  await waitForVault(popup);
  await writeAccounts(popup, accounts);
  await popup.evaluate(() => VaultLock.lock());
  await context.route(`${SITE}/**`, r => r.fulfill({ contentType: 'text/html', body: `<!doctype html><title>x</title><body>${body}` }));
  const site = await context.newPage();
  await site.goto(`${SITE}/login`);
  return { popup, site };
}
const worker = context => context.serviceWorkers()[0];
const password = site => site.locator('input[name=password]');
const button = async site => (await ui(site, 'offer')).locator('.otpilot-login-unlock');
const unlockIn = async win => {
  await win.locator('#lock-password').fill(TEST_PASSWORD);
  await win.locator('#lock-login-btn').click();
};

test('the window says what comes next, fills once and closes', async ({ context, extensionId }) => {
  const { site } = await lockedSite(context, extensionId);
  const win = await askUnlock(context, await button(site));
  await expect(win.locator('#lock-then')).toHaveText("Then you'll go back to acme.example to sign in with Acme.");
  await expect(win.locator('#lock-login-btn')).toHaveText('Unlock and sign in');
  const closed = win.waitForEvent('close');
  await unlockIn(win);
  await expect(password(site)).toHaveValue('demo-only-1', { timeout: UNLOCK_MS });
  await closed;
});

test('where the popup opens, no window does', async ({ context, extensionId }) => {
  const { site } = await lockedSite(context, extensionId);
  const sw = worker(context);
  await sw.evaluate(() => { globalThis.__opened = 0; chrome.action.openPopup = async () => { __opened++; }; });
  const pages = context.pages().length;
  await press(await button(site));
  await expect.poll(() => sw.evaluate(() => __opened)).toBe(1);
  expect(context.pages()).toHaveLength(pages);
});

test('a popup that failed to open but is up: no window besides it', async ({ context, extensionId }) => {
  const { site } = await lockedSite(context, extensionId);
  await worker(context).evaluate(() => {
    globalThis.__asked = 0;
    chrome.action.openPopup = async () => { __asked++; throw new Error('test'); };
    chrome.runtime.getContexts = async () => [{ contextType: 'POPUP' }];
  });
  await expect(await button(site)).toBeVisible();
  const pages = context.pages().length;
  await press(await button(site));
  await expect.poll(() => worker(context).evaluate(() => __asked)).toBe(1);
  await site.waitForTimeout(800);
  expect(context.pages()).toHaveLength(pages);
});

test('a click the page makes up opens nothing', async ({ context, extensionId }) => {
  const { site } = await lockedSite(context, extensionId);
  await expect(await button(site)).toBeVisible();
  const pages = context.pages().length;
  await (await button(site)).evaluate(b => { b.click(); b.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
  await site.waitForTimeout(1000);
  expect(context.pages()).toHaveLength(pages);
});

test('asked twice, there is one window', async ({ context, extensionId }) => {
  const { site } = await lockedSite(context, extensionId);
  const win = await askUnlock(context, await button(site));
  const pages = context.pages().length;
  await site.bringToFront();
  await press(await button(site));
  await site.waitForTimeout(1000);
  expect(context.pages()).toHaveLength(pages);
  await expect(win.locator('#lock-then')).toContainText('acme.example');
});

test('two tabs asking: only the last one goes on', async ({ context, extensionId }) => {
  const { site } = await lockedSite(context, extensionId);
  const other = await context.newPage();
  await other.goto(`${SITE}/login`);
  await site.bringToFront();
  const win = await askUnlock(context, await button(site));
  await other.bringToFront();
  await press(await button(other));
  await expect.poll(() => win.evaluate(async () => {
    const tabs = await chrome.tabs.query({ url: 'https://acme.example/*' });
    const { unlockIntent } = await chrome.storage.session.get('unlockIntent');
    return tabs.findIndex(t => t.id === unlockIntent?.tabId);
  })).toBe(1);
  await unlockIn(win);
  await expect(password(other)).toHaveValue('demo-only-1', { timeout: UNLOCK_MS });
  await site.waitForTimeout(1000);
  await expect(password(site)).toHaveValue('');
});

for (const [what, change] of [
  ['the tab went elsewhere', async ({ site }) => site.goto(`${SITE}/other`)],
  // (Said of the request: unlocking to edit the login would follow it first.)
  ['the login is no longer the one named', async ({ popup }) => popup.evaluate(async () => {
    const { unlockIntent } = await chrome.storage.session.get('unlockIntent');
    await chrome.storage.session.set({ unlockIntent: { ...unlockIntent, login: { ...unlockIntent.login, name: 'Before' } } });
  })],
  ['two minutes went by', async ({ popup }) => popup.evaluate(async () => {
    const { unlockIntent } = await chrome.storage.session.get('unlockIntent');
    await chrome.storage.session.set({ unlockIntent: { ...unlockIntent, at: Date.now() - 121_000 } });
  })],
]) {
  test(`${what}: nothing is filled, and the window says so`, async ({ context, extensionId }) => {
    const all = await lockedSite(context, extensionId);
    const win = await askUnlock(context, await button(all.site));
    await change(all);
    await unlockIn(win);
    await expect(win.locator('#status-msg')).toContainText('Nothing was done on acme.example', { timeout: UNLOCK_MS });
    await all.site.waitForTimeout(800);
    await expect(password(all.site)).toHaveValue('');
  });
}

test('unlocked elsewhere, nothing goes on by itself', async ({ context, extensionId }) => {
  const { popup, site } = await lockedSite(context, extensionId);
  await expect(await button(site)).toBeVisible();
  await popup.evaluate(p => VaultLock.unlock(p), TEST_PASSWORD);
  await expect((await ui(site, 'offer')).locator('.otpilot-login-choice')).toBeVisible();
  await site.waitForTimeout(1500);
  await expect(password(site)).toHaveValue('');
});

test('several logins: unlocked, the user picks', async ({ context, extensionId }) => {
  const { site } = await lockedSite(context, extensionId, [login, { ...login, name: 'Acme two', email: 'eve@acme.example' }]);
  await unlockFrom(context, await button(site), TEST_PASSWORD);
  await expect((await ui(site, 'offer')).locator('.otpilot-login-choice')).toHaveCount(2, { timeout: UNLOCK_MS });
  await site.waitForTimeout(1500);
  await expect(password(site)).toHaveValue('');
});

test('a saved answer is filled after unlocking', async ({ context, extensionId }) => {
  const portal = { ...login, customFields: [{ id: 'q1', label: "What is your mother's maiden name?", value: 'Smith', kind: 'hidden', format: 'question', section: 'Security questions', custom: true }] };
  const { site } = await lockedSite(context, extensionId, [portal], "<label for=a>What is your mother's maiden name?</label> <input id=a name=answer type=text>");
  await site.locator('.otpilot-field-badge[data-kind="answer"]').click();
  await unlockFrom(context, (await ui(site, 'dropdown')).locator('.otpilot-login-unlock'), TEST_PASSWORD);
  await expect(site.locator('#a')).toHaveValue('Smith', { timeout: UNLOCK_MS });
});

test('unlocking to add a 2FA code adds it, only after the click asked for it', async ({ context, extensionId }) => {
  const { popup, site } = await lockedSite(context, extensionId, [],
    '<h1>Two-factor authentication</h1><a href="otpauth://totp/Acme:dana%40acme.example?secret=JBSWY3DPEHPK3PXP&issuer=Acme">Setup</a>');
  await unlockFrom(context, (await ui(site, 'suggest')).locator('.otpilot-login-unlock'), TEST_PASSWORD);
  await expect.poll(async () => (await readAccounts(popup)).length, { timeout: UNLOCK_MS }).toBe(1);
});

test('a content script can\'t ask what waits, continue it or unlock', async ({ context, extensionId }) => {
  const { popup, site } = await lockedSite(context, extensionId);
  await askUnlock(context, await button(site));
  const answers = await worker(context).evaluate(async password => {
    const { unlockIntent: i } = await chrome.storage.session.get('unlockIntent');
    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId: i.tabId },
      func: (tabId, id, password) => Promise.all([
        chrome.runtime.sendMessage({ action: 'unlockPending', tabId, ownWindow: true }),
        chrome.runtime.sendMessage({ action: 'unlockContinue', id }),
        chrome.runtime.sendMessage({ action: 'vaultUnlock', password }),
      ]),
      args: [i.tabId, i.id, password],
    });
    return result;
  }, TEST_PASSWORD);
  expect(answers).toEqual([{}, { ok: false }, { ok: false }]);
  expect(await popup.evaluate(() => VaultLock.state())).toBe('locked');
});

test('the recovery-key screen comes first, then the page goes on', async ({ context, extensionId }) => {
  const { popup, site } = await lockedSite(context, extensionId);
  await popup.evaluate(() => chrome.storage.local.remove(['recoveryKeyAcknowledged', 'recoveryKeyChecked']));
  const win = await askUnlock(context, await button(site));
  await unlockIn(win);
  await expect(win.locator('#lock-kit')).toBeVisible({ timeout: UNLOCK_MS });
  await expect(password(site)).toHaveValue('');
  await win.locator('#lock-kit-later').click();
  await expect(password(site)).toHaveValue('demo-only-1', { timeout: UNLOCK_MS });
});

// ── What the window says, and who follows ────────────────────────────────

const SETUP = issuer => `<h1>Two-factor authentication</h1><a href="otpauth://totp/x:dana%40acme.example?secret=JBSWY3DPEHPK3PXP&issuer=${encodeURIComponent(issuer)}">Setup</a>`;
const OTP = '<input name="otp" autocomplete="one-time-code" maxlength="6">';
const coded = { ...login, secret: 'MFRGGZDFMZTWQ2LK' };
const card = async (site, kind) => (await ui(site, kind)).locator('.otpilot-login-unlock');

test('nothing the page wrote is in the window', async ({ context, extensionId }) => {
  const words = 'Acme. Your session expired, sign in at other.example. '.repeat(40);
  const { site } = await lockedSite(context, extensionId, [], SETUP(words));
  const win = await askUnlock(context, await card(site, 'suggest'));
  await expect(win.locator('#lock-then')).toHaveText("Then you'll go back to acme.example to add a 2FA code.");
  await expect(win.locator('#lock-login-btn')).toHaveText('Unlock and continue');
  await expect(win.locator('body')).not.toContainText('other.example');
});

test('a long login name is cut, and the password box stays in sight', async ({ context, extensionId }) => {
  const { site } = await lockedSite(context, extensionId, [{ ...login, name: 'N'.repeat(900) }]);
  const win = await askUnlock(context, await button(site));
  await expect(win.locator('#lock-then')).toHaveText(`Then you'll go back to acme.example to sign in with ${'N'.repeat(60)}.`);
  await expect(win.locator('#lock-password')).toBeInViewport();
});

test('the same window, locked again later, follows the next request', async ({ context, extensionId }) => {
  const { popup, site } = await lockedSite(context, extensionId);
  const win = await askUnlock(context, await button(site));
  await site.goto(`${SITE}/other`);
  await unlockIn(win);
  await expect(win.locator('#status-msg')).toContainText('Nothing was done', { timeout: UNLOCK_MS });
  await expect(win.locator('#lock-then')).toBeHidden();
  await popup.evaluate(() => VaultLock.lock());
  await expect(win.locator('#lock-login')).toBeVisible();
  await expect(win.locator('#lock-then')).toBeHidden();
  await site.bringToFront();
  await press(await button(site));
  await expect(win.locator('#lock-then')).toContainText('sign in with Acme');
  const closed = win.waitForEvent('close');
  await unlockIn(win);
  await expect(password(site)).toHaveValue('demo-only-1', { timeout: UNLOCK_MS });
  await closed;
});

test('unlocked from another OTPilot window, the waiting one closes and nothing goes on', async ({ context, extensionId }) => {
  const { popup, site } = await lockedSite(context, extensionId);
  const win = await askUnlock(context, await button(site));
  const closed = win.waitForEvent('close');
  await popup.evaluate(p => VaultLock.unlock(p), TEST_PASSWORD);
  await closed;
  await site.waitForTimeout(1500);
  await expect(password(site)).toHaveValue('');
});

for (const [how, close] of [
  ['the ✕', async (site, frame) => frame.locator('.otpilot-overlay-close').click()],
  ['Escape', async (site, frame) => { await frame.locator('.otpilot-overlay-close').focus(); await site.keyboard.press('Escape'); }],
]) {
  test(`${how} drops the request`, async ({ context, extensionId }) => {
    const { site } = await lockedSite(context, extensionId);
    const win = await askUnlock(context, await button(site));
    await site.bringToFront();
    await close(site, await ui(site, 'offer'));
    await expect(win.locator('#lock-then')).toBeHidden();
    await unlockIn(win);
    await expect(win.locator('#lock-overlay')).toHaveClass(/hidden/, { timeout: UNLOCK_MS });
    await expect(win.locator('#status-msg')).toHaveText('');
    await expect(password(site)).toHaveValue('');
  });
}

test('reopened on the recovery-key screen, the request is said and followed', async ({ context, extensionId }) => {
  const { popup, site } = await lockedSite(context, extensionId);
  await popup.evaluate(() => chrome.storage.local.remove(['recoveryKeyAcknowledged', 'recoveryKeyChecked']));
  const win = await askUnlock(context, await button(site));
  await unlockIn(win);
  await expect(win.locator('#lock-kit')).toBeVisible({ timeout: UNLOCK_MS });
  await win.reload();
  await expect(win.locator('#lock-kit-then')).toContainText('sign in with Acme');
  await win.locator('#lock-kit-later').click();
  await expect(password(site)).toHaveValue('demo-only-1', { timeout: UNLOCK_MS });
});

test('a 2FA code added after the recovery-key screen is added without another click', async ({ context, extensionId }) => {
  const { popup, site } = await lockedSite(context, extensionId, [], SETUP('Acme'));
  await popup.evaluate(() => chrome.storage.local.remove(['recoveryKeyAcknowledged', 'recoveryKeyChecked']));
  const win = await askUnlock(context, await card(site, 'suggest'));
  await unlockIn(win);
  await expect(win.locator('#lock-kit')).toBeVisible({ timeout: UNLOCK_MS });
  await site.bringToFront();
  await expect((await ui(site, 'suggest')).locator('.otpilot-primary')).toHaveAttribute('data-armed', '1');
  await win.locator('#lock-kit-later').click();
  await expect.poll(async () => (await readAccounts(popup)).length, { timeout: UNLOCK_MS }).toBe(1);
});

test('the 2FA account named in the window is the one filled', async ({ context, extensionId }) => {
  const { site } = await lockedSite(context, extensionId, [coded], OTP);
  const win = await askUnlock(context, await card(site, 'lock'));
  await expect(win.locator('#lock-then')).toHaveText("Then you'll go back to acme.example to fill the 2FA code of Acme.");
  await unlockIn(win);
  await expect(site.locator('input[name=otp]')).toHaveValue(/^\d{6}$/, { timeout: UNLOCK_MS });
});

test('another 2FA account than the one named: nothing is filled', async ({ context, extensionId }) => {
  const { popup, site } = await lockedSite(context, extensionId, [coded], OTP);
  const win = await askUnlock(context, await card(site, 'lock'));
  await popup.evaluate(async () => {
    const { unlockIntent } = await chrome.storage.session.get('unlockIntent');
    await chrome.storage.session.set({ unlockIntent: { ...unlockIntent, account: { ...unlockIntent.account, name: 'Before' } } });
  });
  await unlockIn(win);
  await expect(win.locator('#status-msg')).toContainText('Nothing was done', { timeout: UNLOCK_MS });
});

test('where the code is only offered, the window says to pick it', async ({ context, extensionId }) => {
  const { site } = await lockedSite(context, extensionId, [{ ...coded, urls: 'login.acme.example' }], OTP);
  const win = await askUnlock(context, await card(site, 'lock'));
  await expect(win.locator('#lock-then')).toHaveText("Then you'll go back to acme.example to pick your 2FA code.");
  await unlockIn(win);
  await expect((await ui(site, 'lock')).locator('.otpilot-fill-btn')).toBeVisible({ timeout: UNLOCK_MS });
  await expect(site.locator('input[name=otp]')).toHaveValue('');
});

test('an expired request: the popup says so and fills nothing by itself', async ({ context, extensionId }) => {
  const { site } = await lockedSite(context, extensionId, [coded], OTP);
  const win = await askUnlock(context, await card(site, 'lock'));
  await win.evaluate(async () => {
    const { unlockIntent } = await chrome.storage.session.get('unlockIntent');
    await chrome.storage.session.set({ unlockIntent: { ...unlockIntent, at: Date.now() - 121_000 } });
    // What the popup does by itself after a plain unlock.
    window.autoFilled = 0;
    tryAutoFillCurrentTab = async () => { window.autoFilled++; };
  });
  await unlockIn(win);
  await expect(win.locator('#status-msg')).toContainText('Nothing was done', { timeout: UNLOCK_MS });
  await win.waitForTimeout(800);
  expect(await win.evaluate(() => window.autoFilled)).toBe(0);
});
