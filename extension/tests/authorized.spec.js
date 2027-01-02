import { test, expect, seedUnlocked, waitForVault, writeAccounts, readAccounts, TEST_PASSWORD, UNLOCK_MS } from './fixtures.js';
import { press, ui, askUnlock, askWindow } from './pageUi.js';

// What is done is what was allowed: a request is tied to what was shown for it
// (a saved question, an added website) and to the unlock that had it on
// screen. Made-up sites and accounts.

const SITE = 'https://acme.example';
const PORT = 8765;
const APP = 'app.otp.localhost';
const ID = 'id.otp.localhost';
const MOTHER = "What is your mother's maiden name?";
const PET = 'What was the name of your first pet?';
const question = (id, label, value) => ({ id, label, value, kind: 'hidden', format: 'question', section: 'Security questions', custom: true });
const login = {
  name: 'Acme', email: 'dana@acme.example', secret: '', urls: 'acme.example\notp.localhost', password: 'demo-only-1',
  customFields: [question('q1', MOTHER, 'Smith'), question('q2', PET, 'Rex')],
};
const ASK = `<input name=email autocomplete=username> <label for=a>${MOTHER}</label> <input id=a name=answer type=text>`;
const FORM = '<form onsubmit="return false"><input name=email autocomplete=username><input name=password type=password><button>Sign in</button></form>';

async function vaultWith(context, extensionId, accounts = [login]) {
  const popup = await context.newPage();
  await popup.goto(`chrome-extension://${extensionId}/popup.html`);
  await popup.evaluate(() => Promise.all([chrome.storage.local.clear(), chrome.storage.session.clear()]));
  await seedUnlocked(popup, { accounts: [] });
  await popup.reload();
  await waitForVault(popup);
  if (accounts.length) await writeAccounts(popup, accounts);
  return popup;
}
const lock = popup => popup.evaluate(() => VaultLock.lock());
const unlockElsewhere = popup => popup.evaluate(p => VaultLock.unlock(p), TEST_PASSWORD);
const unlockIn = async win => {
  await win.locator('#lock-password').fill(TEST_PASSWORD);
  await win.locator('#lock-login-btn').click();
};
async function plainPage(context, body) {
  await context.route(`${SITE}/**`, r => r.fulfill({ contentType: 'text/html', body: `<!doctype html><title>Acme</title><body>${body}` }));
  const site = await context.newPage();
  await site.goto(`${SITE}/login`);
  return site;
}
const framedUrl = `http://${APP}:${PORT}/test/frame-top.html?frame=${encodeURIComponent(`http://${ID}:${PORT}/test/widget`)}`;
async function framePage(context, body) {
  await context.route(`http://${ID}:${PORT}/test/widget`, r => r.fulfill({ contentType: 'text/html', body }));
  const site = await context.newPage();
  await site.goto(framedUrl);
  return site;
}
const framed = site => site.frameLocator('#signin');
const relabel = where => where.locator('label[for=a]').evaluate((el, text) => { el.textContent = text; }, PET);

// ── An answer goes only to the question it was asked for ─────────────────

test('in a sign-in frame, the question changes with the window open: nothing is filled', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId);
  const site = await framePage(context, ASK);
  await framed(site).locator('.otpilot-field-badge[data-kind="answer"]').click();
  const win = await askWindow(context, (await ui(site, 'dropdown')).locator('.otpilot-answer-choice'));
  await expect(win.locator('#lock-confirm-frame')).toContainText(`Question: ${MOTHER}`);
  await relabel(framed(site));
  await win.locator('#lock-confirm-btn').click();
  await expect(win.locator('#status-msg')).toContainText('the question changed');
  await expect(framed(site).locator('#a')).toHaveValue('');
});

test('on a page, the question changes under the card: nothing is filled, and the next click is for the new one', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId);
  const site = await plainPage(context, ASK);
  await site.locator('.otpilot-field-badge[data-kind="answer"]').click();
  const frame = await ui(site, 'dropdown');
  await expect(frame.locator('.otpilot-answer-choice')).toBeVisible();
  await relabel(site);
  await press(frame.locator('.otpilot-answer-choice'));
  await expect(frame.locator('.warn')).toHaveText('This changed. Pick again.');
  await expect(site.locator('#a')).toHaveValue('');
  await press(frame.locator('.otpilot-answer-choice'));
  await expect(site.locator('#a')).toHaveValue('Rex');
});

for (const framedSite of [false, true]) {
  test(`locked ${framedSite ? 'in a sign-in frame' : 'on a page'}, the question changes before unlocking: nothing is filled`, async ({ context, extensionId }) => {
    const popup = await vaultWith(context, extensionId);
    await lock(popup);
    const site = await (framedSite ? framePage : plainPage)(context, ASK);
    const where = framedSite ? framed(site) : site;
    await where.locator('.otpilot-field-badge[data-kind="answer"]').click();
    const win = await askUnlock(context, (await ui(site, 'dropdown')).locator('.otpilot-login-unlock'));
    await relabel(where);
    await unlockIn(win);
    if (framedSite) await expect(win.locator('#status-msg')).toContainText('the question changed', { timeout: UNLOCK_MS });
    else await expect((await ui(site, 'dropdown')).locator('.warn')).toHaveText('This changed. Pick again.', { timeout: UNLOCK_MS });
    await site.waitForTimeout(500);
    await expect(where.locator('#a')).toHaveValue('');
  });
}

test('the saved question edited with the window open: nothing is filled', async ({ context, extensionId }) => {
  const popup = await vaultWith(context, extensionId);
  const site = await framePage(context, ASK);
  await framed(site).locator('.otpilot-field-badge[data-kind="answer"]').click();
  const win = await askWindow(context, (await ui(site, 'dropdown')).locator('.otpilot-answer-choice'));
  await expect(win.locator('#lock-confirm-btn')).toBeVisible();
  await popup.evaluate(async () => {
    const key = await VaultKeys.getKey();
    const [a] = await VaultAccounts.load(key);
    const customFields = a.customFields.map(f => (f.id === 'q1' ? { ...f, label: "What is your mother's maiden name? (2)" } : f));
    await VaultAccounts.save([{ ...a, customFields }], key, [a._id]);
  });
  await win.locator('#lock-confirm-btn').click();
  await expect(win.locator('#status-msg')).toContainText('the question changed');
  await expect(framed(site).locator('#a')).toHaveValue('');
});

// ── An unlock goes on only with the request it had on screen ─────────────

const SETUP_2FA = '<h1>Two-factor authentication</h1><a href="otpauth://totp/Acme:dana%40acme.example?secret=JBSWY3DPEHPK3PXP&issuer=Acme">Setup</a>';
for (const [what, body, accounts, kind, start, check] of [
  ['a login', FORM, [login], 'offer', null,
    async ({ site }) => expect(site.locator('input[name=password]')).toHaveValue('')],
  ['an answer', ASK, [login], 'dropdown', site => site.locator('.otpilot-field-badge[data-kind="answer"]').click(),
    async ({ site }) => expect(site.locator('#a')).toHaveValue('')],
  ['a new 2FA code', SETUP_2FA, [], 'suggest', null,
    async ({ popup }) => expect(await readAccounts(popup)).toEqual([])],
]) {
  test(`unlocked from another window with ${what} waiting: nothing is done, and the card shows unlocked`, async ({ context, extensionId }) => {
    const popup = await vaultWith(context, extensionId, accounts);
    await lock(popup);
    const site = await plainPage(context, body);
    await start?.(site);
    const win = await askUnlock(context, (await ui(site, kind)).locator('.otpilot-login-unlock'));
    const closed = win.waitForEvent('close');
    await unlockElsewhere(popup);
    await closed;
    await expect((await ui(site, kind)).locator('.otpilot-login-unlock')).toHaveCount(0);
    await site.waitForTimeout(1500);
    await check({ popup, site });
    expect(await popup.evaluate(async () => (await chrome.storage.session.get('unlockIntent')).unlockIntent)).toBeUndefined();
  });
}

test('the popup opened already unlocked with a request waiting does nothing for it', async ({ context, extensionId }) => {
  const popup = await vaultWith(context, extensionId);
  await lock(popup);
  const site = await plainPage(context, FORM);
  await context.serviceWorkers()[0].evaluate(() => { chrome.action.openPopup = async () => {}; });
  await press((await ui(site, 'offer')).locator('.otpilot-login-unlock'));
  await unlockElsewhere(popup);
  const opened = await context.newPage();
  await opened.goto(`chrome-extension://${extensionId}/popup.html?view=unlock&window=1`).catch(() => {});
  await site.waitForTimeout(1500);
  await expect(site.locator('input[name=password]')).toHaveValue('');
});

test('a request that arrives while the password is being checked is not covered by it', async ({ context, extensionId }) => {
  const popup = await vaultWith(context, extensionId);
  await lock(popup);
  const site = await plainPage(context, FORM);
  const other = await context.newPage();
  await other.goto(`${SITE}/login`);
  await site.bringToFront();
  const win = await askUnlock(context, (await ui(site, 'offer')).locator('.otpilot-login-unlock'));
  await win.evaluate(() => {
    const real = VaultLock.unlock;
    const gate = new Promise(go => { window.release = go; });
    VaultLock.unlock = async p => { await gate; return real(p); };
  });
  await unlockIn(win);
  await other.bringToFront();
  const first = await popup.evaluate(async () => (await chrome.storage.session.get('unlockIntent')).unlockIntent.id);
  await press((await ui(other, 'offer')).locator('.otpilot-login-unlock'));
  await expect.poll(() => popup.evaluate(async () => (await chrome.storage.session.get('unlockIntent')).unlockIntent?.id)).not.toBe(first);
  await win.waitForTimeout(500);
  const closed = win.waitForEvent('close');
  await win.evaluate(() => window.release());
  await closed;
  await other.waitForTimeout(1500);
  await expect(site.locator('input[name=password]')).toHaveValue('');
  await expect(other.locator('input[name=password]')).toHaveValue('');
});

test('the master password recovered in the window with the request: it goes on', async ({ context, extensionId }) => {
  const popup = await vaultWith(context, extensionId);
  const key = await popup.evaluate(() => VaultKeys.getKey());
  await lock(popup);
  const site = await plainPage(context, FORM);
  const win = await askUnlock(context, (await ui(site, 'offer')).locator('.otpilot-login-unlock'));
  await win.locator('#lock-forgot').click();
  await expect(win.locator('#lock-recover-then')).toContainText('sign in with Acme');
  await win.locator('#lock-recover-key').fill(key);
  await win.locator('#lock-recover-new').fill('another-horse-2');
  await win.locator('#lock-recover-confirm').fill('another-horse-2');
  await win.locator('#lock-recover-btn').click();
  await expect(site.locator('input[name=password]')).toHaveValue('demo-only-1', { timeout: UNLOCK_MS });
});

// ── Saving adds only the website the offer named ─────────────────────────

for (const [how, urls, said, want] of [
  ['one it did not name', APP, '', { ok: false, urls: [APP], password: 'old-pass' }],
  ['none any more (covered already)', `${APP}\n${ID}`, ID, { ok: true, urls: [APP, ID], password: 'new-pass!' }],
]) {
  test(`a save that would add ${how}`, async ({ context, extensionId }) => {
    const saved = { ...login, customFields: [], urls, password: 'old-pass' };
    const popup = await vaultWith(context, extensionId, [saved]);
    const site = await context.newPage();
    await site.goto(`http://${APP}:${PORT}/test/frame-top.html?frame=${encodeURIComponent(`http://${ID}:${PORT}/test/frame-login.html`)}`);
    await expect(framed(site).locator('.otpilot-field-badge').first()).toBeVisible();
    await framed(site).locator('input[name="email"]').fill('dana@acme.example');
    await framed(site).locator('input[name="password"]').fill('new-pass!');
    await framed(site).locator('input[name="password"]').press('Enter');
    const frame = await ui(site, 'save');
    await expect(frame.locator('body')).toContainText('Update the password for Acme?');
    await expect(frame.locator('.otpilot-save-confirm')).toHaveAttribute('data-armed', '1');
    // The choice is sent as a drawing that said `said` would send it: the
    // website it named, or none.
    const res = await frame.evaluate(async said => {
      const all = await chrome.storage.session.get(null);
      const token = Object.keys(all).find(k => k.startsWith('ui:') && all[k].kind === 'save').slice(3);
      const capture = Object.entries(all).find(([k]) => k.startsWith('pendingLogin:'))[1].id;
      return chrome.runtime.sendMessage({
        action: 'uiSave', token, capture, choice: 'save', at: Date.now(), draw: all[`ui:${token}`].draw,
        shown: { kind: 'update', name: 'Acme', username: 'dana@acme.example', effects: JSON.stringify({ extras: [], add: [], upd: [], sites: said ? [said] : [], username: false, password: true }) },
      });
    // (Saved, the card closes at once: its answer may never come back.)
    }, said).catch(() => ({ ok: true }));
    expect(!!res.ok).toBe(want.ok);
    if (!want.ok) expect(res.changed).toBe(true);
    await expect.poll(() => popup.evaluate(async () => (await VaultStore.readAll(await VaultKeys.getKey())).items
      .map(i => ({ urls: i.urls, password: Vault.getValue(i, 'password') })))).toEqual([{ urls: want.urls, password: want.password }]);
  });
}

// ── Each destination says its own effects ────────────────────────────────

const SIGNUP = `<form action="${SITE}/done" method="get"><select name="securityQuestion1"><option value="1" selected>City of birth</option></select>
  <input name="securityAnswer1"><input name="password" type="password"><button>Sign in</button></form>`;
const city = value => ({ id: `q${value}`, label: 'City of birth', value, kind: 'hidden', format: 'question', section: 'Security questions', custom: true });
const same = { name: 'Same answer', email: 'a@acme.example', secret: '', urls: 'acme.example', password: 'old-a', customFields: [city('Rosario')] };
const other = { name: 'Other answer', email: 'b@acme.example', secret: '', urls: 'acme.example', password: 'old-b', customFields: [city('Lima')] };

async function offerFromSignup(context, extensionId) {
  const popup = await vaultWith(context, extensionId, [same, other]);
  await context.route(`${SITE}/**`, r => r.fulfill({ contentType: 'text/html',
    body: `<!doctype html><title>Acme</title><body>${r.request().url().includes('/done') ? 'Welcome' : SIGNUP}` }));
  const site = await context.newPage();
  await site.goto(`${SITE}/login`);
  await site.locator('[name=securityAnswer1]').fill('Rosario');
  await site.locator('[name=password]').fill('n3w-pass!');
  await site.getByRole('button', { name: 'Sign in' }).click();
  const frame = await ui(site, 'save');
  await expect(frame.locator('.otpilot-save-target')).toBeVisible();
  return { popup, site, frame };
}
const answers = popup => popup.evaluate(async () => Object.fromEntries((await VaultStore.readAll(await VaultKeys.getKey())).items
  .map(i => [i.title, [(i.fields || []).find(f => f.custom)?.value, Vault.getValue(i, 'password')]])));
const pickTarget = async (frame, name) => {
  const value = await frame.locator('.otpilot-save-target option', { hasText: name }).getAttribute('value');
  await frame.locator('.otpilot-save-target').selectOption(value);
};

test('two candidates: each says what saving into it changes', async ({ context, extensionId }) => {
  const { popup, site, frame } = await offerFromSignup(context, extensionId);
  await pickTarget(frame, 'Same answer');
  await expect(frame.locator('.otpilot-save-replaces')).toBeHidden();
  await expect(frame.locator('.otpilot-save-extras')).toBeHidden();
  await pickTarget(frame, 'Other answer');
  await expect(frame.locator('.otpilot-save-replaces')).toHaveText('Updates 1 security question');
  // "Save as new" says the new login's.
  await press(frame.locator('.otpilot-save-new'));
  await expect(frame.locator('.otpilot-save-extras')).toHaveText('Also remembers for next time: 1 security question');
  await expect(frame.locator('.otpilot-save-replaces')).toBeHidden();
});

test('two candidates: the second one picked is written as it said', async ({ context, extensionId }) => {
  const { popup, frame } = await offerFromSignup(context, extensionId);
  await pickTarget(frame, 'Other answer');
  await expect(frame.locator('.otpilot-save-replaces')).toHaveText('Updates 1 security question');
  await press(frame.locator('.otpilot-save-confirm'));
  await expect.poll(() => answers(popup)).toEqual({ 'Same answer': ['Rosario', 'old-a'], 'Other answer': ['Rosario', 'n3w-pass!'] });
});

// A choice sent as a drawing that said nothing would send it.
const sendSaid = (frame, msg) => frame.evaluate(async msg => {
  const all = await chrome.storage.session.get(null);
  const token = Object.keys(all).find(k => k.startsWith('ui:') && all[k].kind === 'save').slice(3);
  const capture = Object.entries(all).find(([k]) => k.startsWith('pendingLogin:'))[1].id;
  return chrome.runtime.sendMessage({ action: 'uiSave', token, capture, at: Date.now(), draw: all[`ui:${token}`].draw, ...msg });
}, msg).catch(() => ({ ok: true }));
const nothingSaid = JSON.stringify({ extras: [], add: [], upd: [], sites: [], username: false, password: true });

test('an effect the offer did not say is not written', async ({ context, extensionId }) => {
  const { popup, frame } = await offerFromSignup(context, extensionId);
  await expect(frame.locator('.otpilot-save-confirm')).toHaveAttribute('data-armed', '1');
  const id = await popup.evaluate(async () => (await VaultAccounts.load(await VaultKeys.getKey())).find(a => a.name === 'Other answer')._id);
  const res = await sendSaid(frame, { choice: 'save', target: id,
    shown: { kind: 'update', name: 'Other answer', username: 'b@acme.example', effects: nothingSaid } });
  expect(res).toMatchObject({ changed: true });
  expect(await answers(popup)).toEqual({ 'Same answer': ['Rosario', 'old-a'], 'Other answer': ['Lima', 'old-b'] });
});

for (const [how, accounts, choice, kind] of [
  ['creating', [], 'save', 'new'],
  ['with "Save as new"', [{ ...login, customFields: [], urls: APP, password: 'old-pass' }], 'new', 'update'],
]) {
  test(`a website the offer did not name is not added when ${how}`, async ({ context, extensionId }) => {
    const popup = await vaultWith(context, extensionId, accounts);
    const site = await context.newPage();
    await site.goto(`http://${APP}:${PORT}/test/frame-top.html?frame=${encodeURIComponent(`http://${ID}:${PORT}/test/frame-login.html`)}`);
    await expect(framed(site).locator('.otpilot-field-badge').first()).toBeVisible();
    await framed(site).locator('input[name="email"]').fill('dana@acme.example');
    await framed(site).locator('input[name="password"]').fill('new-pass!');
    await framed(site).locator('input[name="password"]').press('Enter');
    const frame = await ui(site, 'save');
    await expect(frame.locator('.otpilot-save-confirm')).toHaveAttribute('data-armed', '1');
    const res = await sendSaid(frame, { choice, shown: { kind, name: 'Acme', username: 'dana@acme.example', effects: nothingSaid } });
    expect(res).toMatchObject({ changed: true });
    expect((await popup.evaluate(async () => (await VaultStore.readAll(await VaultKeys.getKey())).items)).length).toBe(accounts.length);
  });
}

// ── A request that arrives while a screen is being finished ──────────────

// Another request takes the place of the one on screen.
const replaceRequest = (popup, win) => popup.evaluate(async () => {
  const { unlockIntent } = await chrome.storage.session.get('unlockIntent');
  await chrome.storage.session.set({ unlockIntent: { ...unlockIntent, id: 'arrived-later', at: Date.now() } });
}).then(() => win.evaluate(() => showUnlockIntent()));
const gate = (win, name) => win.evaluate(name => {
  const real = VaultLock[name];
  const open = new Promise(go => { window.release = go; });
  VaultLock[name] = async (...args) => { await open; return real(...args); };
}, name);
const waiting = popup => popup.evaluate(async () => (await chrome.storage.session.get('unlockIntent')).unlockIntent?.id);

for (const [screen, method, prepare, press_] of [
  ['recovering', 'recover', async (win, popup, key) => {
    await win.locator('#lock-forgot').click();
    await win.locator('#lock-recover-key').fill(key);
    await win.locator('#lock-recover-new').fill('another-horse-2');
    await win.locator('#lock-recover-confirm').fill('another-horse-2');
  }, win => win.locator('#lock-recover-btn').click()],
  ['finishing the recovery-key screen', 'postponeRecoveryKeyCheck', async win => {
    await unlockIn(win);
    await expect(win.locator('#lock-kit')).toBeVisible({ timeout: UNLOCK_MS });
  }, win => win.locator('#lock-kit-later').click()],
]) {
  test(`a request arriving while ${screen} is not covered by it`, async ({ context, extensionId }) => {
    const popup = await vaultWith(context, extensionId);
    const key = await popup.evaluate(() => VaultKeys.getKey());
    if (method !== 'recover') await popup.evaluate(() => chrome.storage.local.remove(['recoveryKeyAcknowledged', 'recoveryKeyChecked']));
    await lock(popup);
    const site = await plainPage(context, FORM);
    const win = await askUnlock(context, (await ui(site, 'offer')).locator('.otpilot-login-unlock'));
    await prepare(win, popup, key);
    await gate(win, method);
    await press_(win);
    await replaceRequest(popup, win);
    const closed = win.waitForEvent('close');
    await win.evaluate(() => window.release());
    await closed;
    await site.waitForTimeout(1500);
    await expect(site.locator('input[name=password]')).toHaveValue('');
    expect(await waiting(popup)).toBeUndefined();
  });
}

test('a request arriving while the password is created is not covered by it', async ({ context, extensionId }) => {
  const popup = await context.newPage();
  await popup.goto(`chrome-extension://${extensionId}/popup.html`);
  await popup.evaluate(() => Promise.all([chrome.storage.local.clear(), chrome.storage.session.clear()]));
  // (No recovery-key screen after it: what goes on would go on at once.)
  await popup.evaluate(() => chrome.storage.local.set({ recoveryKeyAcknowledged: true, recoveryKeyChecked: true }));
  // (No card asks to unlock before there's a password: the request is written.)
  await popup.evaluate(() => chrome.storage.session.set({ unlockIntent: {
    id: 'first', token: '0'.repeat(32), tabId: 1, origin: 'https://acme.example', host: 'acme.example', then: 'save your login', at: Date.now(),
  } }));
  const win = await context.newPage();
  await win.goto(`chrome-extension://${extensionId}/popup.html?view=unlock&window=1`);
  await expect(win.locator('#lock-setup-then')).toContainText('save your login');
  await gate(win, 'setup');
  await win.locator('#lock-new-password').fill(TEST_PASSWORD);
  await win.locator('#lock-confirm-password').fill(TEST_PASSWORD);
  await win.locator('#lock-setup-btn').click();
  await replaceRequest(popup, win);
  const closed = win.waitForEvent('close');
  await win.evaluate(() => window.release());
  // The new request isn't followed by that press: it's dropped, and the window
  // closes without a word (followed, it would stay saying nothing was done).
  await closed;
  expect(await waiting(popup)).toBeUndefined();
});

// ── The service worker stopping in between ───────────────────────────────

async function stopWorker(context, page) {
  const cdp = await context.newCDPSession(page);
  await cdp.send('ServiceWorker.enable');
  await cdp.send('ServiceWorker.stopAllWorkers');
  await cdp.detach();
}

test('stopped with a request waiting: unlocked, it goes on, once', async ({ context, extensionId }) => {
  const popup = await vaultWith(context, extensionId);
  await lock(popup);
  const site = await plainPage(context, FORM);
  const win = await askUnlock(context, (await ui(site, 'offer')).locator('.otpilot-login-unlock'));
  const id = await waiting(popup);
  await stopWorker(context, popup);
  await unlockIn(win);
  await expect(site.locator('input[name=password]')).toHaveValue('demo-only-1', { timeout: UNLOCK_MS });
  expect(await popup.evaluate(id => chrome.runtime.sendMessage({ action: 'unlockContinue', id }), id)).toMatchObject({ ok: false, used: true });
});

test('stopped after a fill was allowed: that login, that once', async ({ context, extensionId }) => {
  const popup = await vaultWith(context, extensionId);
  const site = await plainPage(context, FORM);
  await expect((await ui(site, 'offer')).locator('.otpilot-login-choice')).toBeVisible();
  const fill = () => popup.evaluate(async () => {
    const [a] = await VaultAccounts.load(await VaultKeys.getKey());
    const [tab] = await chrome.tabs.query({ url: 'https://acme.example/*' });
    return chrome.tabs.sendMessage(tab.id, { action: 'fillSignIn', id: a._id });
  });
  await popup.evaluate(async () => {
    const [a] = await VaultAccounts.load(await VaultKeys.getKey());
    const [tab] = await chrome.tabs.query({ url: 'https://acme.example/*' });
    await chrome.runtime.sendMessage({ action: 'vaultAllowFill', tabId: tab.id, id: a._id });
  });
  await stopWorker(context, popup);
  await fill();
  await expect(site.locator('input[name=password]')).toHaveValue('demo-only-1');
  await site.locator('input[name=password]').fill('');
  await site.waitForTimeout(11_000); // (past "already signing in")
  await fill();
  await site.waitForTimeout(1000);
  await expect(site.locator('input[name=password]')).toHaveValue('');
});

// ── Checked where it's written ───────────────────────────────────────────

test('a login that gets the typed username while Save waits is not written over', async ({ context, extensionId }) => {
  const popup = await vaultWith(context, extensionId, [{ ...login, customFields: [], email: 'b@acme.example', password: 'kept-pass' }]);
  await context.route(`${SITE}/**`, r => r.fulfill({ contentType: 'text/html', body: `<!doctype html><title>Acme</title><body>${r.request().url().includes('/done') ? 'Welcome'
    : `<form action="${SITE}/done"><input name=email autocomplete=username><input name=password type=password><button>Sign in</button></form>`}` }));
  const site = await context.newPage();
  await site.goto(`${SITE}/login`);
  await site.locator('[name=email]').fill('dana@acme.example');
  await site.locator('[name=password]').fill('n3w-pass!');
  await site.getByRole('button', { name: 'Sign in' }).click();
  const frame = await ui(site, 'save');
  await expect(frame.locator('body')).toContainText('Save this login for acme.example?');
  await popup.evaluate(() => new Promise(held => navigator.locks.request('otpilot-item-limit', () => new Promise(release => { window.release = release; held(); }))));
  await press(frame.locator('.otpilot-save-confirm'));
  await site.waitForTimeout(800);
  await popup.evaluate(async () => {
    const key = await VaultKeys.getKey();
    const [a] = await VaultAccounts.load(key);
    await VaultAccounts.save([{ ...a, email: 'dana@acme.example' }], key, [a._id]);
    window.release();
  });
  await site.waitForTimeout(2000);
  expect((await popup.evaluate(async () => (await VaultStore.readAll(await VaultKeys.getKey())).items
    .map(i => [Vault.getValue(i, 'username'), Vault.getValue(i, 'password')])))).toEqual([['dana@acme.example', 'kept-pass']]);
});

test('a two-step sign-in across hosts names every website it saves', async ({ context, extensionId }) => {
  await vaultWith(context, extensionId, []);
  const page = body => ({ contentType: 'text/html', body: `<!doctype html><title>Acme</title><body>${body}` });
  await context.route('https://acme.example/**', r => r.fulfill(page(`<form action="https://login.acme.example/password"><input name=email type=email autocomplete=username><button>Next</button></form>`)));
  await context.route('https://login.acme.example/**', r => r.fulfill(page(r.request().url().includes('/done') ? 'Welcome'
    : `<form action="https://login.acme.example/done"><input name=password type=password autocomplete=current-password><button>Sign in</button></form>`)));
  const site = await context.newPage();
  await site.goto('https://acme.example/login');
  await site.locator('[name=email]').fill('dana@acme.example');
  await site.getByRole('button', { name: 'Next' }).click();
  await site.locator('[name=password]').fill('n3w-pass!');
  await site.getByRole('button', { name: 'Sign in' }).click();
  const frame = await ui(site, 'save');
  await expect(frame.locator('.otpilot-save-title')).toContainText('Save this login for login.acme.example?');
  await expect(frame.locator('.otpilot-save-site')).toHaveText('Also saves it for acme.example');
});

test('with many remembered fields, what widens the login stays in view', async ({ context, extensionId }) => {
  const popup = await vaultWith(context, extensionId, [{ ...login, customFields: [], urls: APP, password: 'old-pass' }]);
  const fields = [...Array(8)].map((_, i) => `<label>A rather long name of field number ${i} <input name=f${i}></label>`).join('');
  await context.route(`http://${ID}:${PORT}/test/many`, r => r.fulfill({ contentType: 'text/html',
    body: `<form action="frame-done.html"><input name=email autocomplete=username>${fields}<input name=password type=password><button>Sign in</button></form>` }));
  const site = await context.newPage();
  await site.goto(`http://${APP}:${PORT}/test/frame-top.html?frame=${encodeURIComponent(`http://${ID}:${PORT}/test/many`)}`);
  await expect(framed(site).locator('.otpilot-field-badge').first()).toBeVisible();
  await framed(site).locator('[name=email]').fill('dana@acme.example');
  for (let i = 0; i < 8; i++) await framed(site).locator(`[name=f${i}]`).fill(`value ${i}`);
  await framed(site).locator('[name=password]').fill('new-pass!');
  await framed(site).locator('[name=password]').press('Enter');
  const frame = await ui(site, 'save');
  await expect(frame.locator('.otpilot-save-extras')).toBeVisible();
  await expect(frame.locator('.otpilot-save-site')).toBeInViewport({ ratio: 1 });
  const covered = await frame.evaluate(() => document.querySelector('.otpilot-save-site').getBoundingClientRect().bottom
    > document.querySelector('.row').getBoundingClientRect().top);
  expect(covered).toBe(false);
});

test('an offer that only adds a website never writes a password changed meanwhile', async ({ context, extensionId }) => {
  const popup = await vaultWith(context, extensionId, [{ ...login, customFields: [], urls: APP, password: 'same-pass' }]);
  const site = await context.newPage();
  await site.goto(`http://${APP}:${PORT}/test/frame-top.html?frame=${encodeURIComponent(`http://${ID}:${PORT}/test/frame-login.html`)}`);
  await expect(framed(site).locator('.otpilot-field-badge').first()).toBeVisible();
  await framed(site).locator('input[name="email"]').fill('dana@acme.example');
  await framed(site).locator('input[name="password"]').fill('same-pass');
  await framed(site).locator('input[name="password"]').press('Enter');
  const frame = await ui(site, 'save');
  await expect(frame.locator('.otpilot-save-title')).toContainText('to sign in here too?');
  await popup.evaluate(() => new Promise(held => navigator.locks.request('otpilot-item-limit', () => new Promise(release => { window.release = release; held(); }))));
  await press(frame.locator('.otpilot-save-confirm'));
  await site.waitForTimeout(800);
  await popup.evaluate(async () => {
    const key = await VaultKeys.getKey();
    const [a] = await VaultAccounts.load(key);
    await VaultAccounts.save([{ ...a, password: 'synced-pass' }], key, [a._id]);
    window.release();
  });
  await site.waitForTimeout(2000);
  expect(await popup.evaluate(async () => (await VaultStore.readAll(await VaultKeys.getKey())).items
    .map(i => [i.urls, Vault.getValue(i, 'password')]))).toEqual([[[APP], 'synced-pass']]);
});

test('a card\'s record keeps no names, and on lock nothing of what it drew', async ({ context, extensionId }) => {
  const popup = await vaultWith(context, extensionId);
  const site = await plainPage(context, ASK);
  await site.locator('.otpilot-field-badge[data-kind="answer"]').click();
  await expect((await ui(site, 'dropdown')).locator('.otpilot-answer-choice')).toBeVisible();
  const records = () => popup.evaluate(async () => Object.entries(await chrome.storage.session.get(null))
    .filter(([k]) => k.startsWith('ui:')).map(([, v]) => v));
  const drawn = await records();
  expect(drawn.find(r => r.kind === 'answer')).toMatchObject({ sig: expect.stringMatching(/^[0-9a-f]{64}$/), shown: expect.anything() });
  expect(JSON.stringify(drawn)).not.toMatch(/dana@|Smith|Rex|"name":"Acme"/);
  // A record whose card isn't drawn again (its page is busy elsewhere).
  await popup.evaluate(() => chrome.storage.session.set({ ['ui:' + 'f'.repeat(32)]: {
    kind: 'answer', draw: 3, sig: 'a'.repeat(64), shown: { x: 'what is your pet' }, sender: { tab: { id: 999999 } },
  } }));
  await lock(popup);
  await expect.poll(async () => (await records()).filter(r => r.shown && Object.keys(r.shown).length).length).toBe(0);
  await expect.poll(async () => (await records()).find(r => r.draw === 3 && r.sender.tab.id === 999999)).toEqual({
    kind: 'answer', draw: 3, sender: { tab: { id: 999999 } },
  });
  // (The page's own question text is in `args`; nothing from the vault is.)
  expect(JSON.stringify(await records())).not.toMatch(/dana@|Smith|Rex|"name":"Acme"|what is your pet/);
});
