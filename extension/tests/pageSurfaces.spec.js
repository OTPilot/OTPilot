import { test, expect, seedUnlocked, waitForVault, writeAccounts } from './fixtures.js';
import { ui, press } from './pageUi.js';

// Every place OTPilot shows something in a page: what's in the vault (names,
// usernames, passwords, codes, answers) is drawn in its frames only. The page
// is read after each one. Made-up sites and accounts.

const SITE = 'https://acme.example';
const SECRET = 'JBSWY3DPEHPK3PXP';
const OTHER_SECRET = 'MFRGGZDFMZTWQ2LK';
const ANSWER = 'Wallaby';
const WORDS = ['Zebrafinch', 'Numbat', 'Pangolin', 'quokka@acme.example', 'numbat@acme.example', 'tapir@acme.example',
  'pw-marmoset', ANSWER, SECRET, OTHER_SECRET];
const ACCOUNTS = [
  { name: 'Zebrafinch', email: 'quokka@acme.example', secret: SECRET, urls: 'acme.example', password: 'pw-marmoset',
    customFields: [{ id: 'q1', label: "What is your mother's maiden name?", value: ANSWER, kind: 'hidden', format: 'question', section: 'Security questions', custom: true }] },
  { name: 'Numbat', email: 'numbat@acme.example', secret: OTHER_SECRET, urls: 'acme.example', password: 'pw-marmoset' },
  { name: 'Pangolin', email: 'tapir@acme.example', secret: '', urls: 'acme.example', password: 'pw-marmoset' },
];
const LOGIN = '<form onsubmit="event.preventDefault(); this.remove()"><input name="email" autocomplete="username">'
  + '<input type="password" name="password" autocomplete="current-password"><button>Sign in</button></form>';
const KEY = 'sk-proj-Ab3dEf9hIjK1mNoPq7sTuVwXyZ0aB2cD4eF6gH8iJ0kL2mN4oP6qR8sT0uV2wX4y';
const PAGES = {
  login: LOGIN,
  code: '<label>Verification code<input name="otp" autocomplete="one-time-code" maxlength="6"></label>',
  setup: `<h1>Two-factor authentication</h1><a href="otpauth://totp/New:me%40acme.example?secret=GEZDGNBVGY3TQOJQ&issuer=New">Setup</a>`,
  question: "<label for=a>What is your mother's maiden name?</label> <input id=a name=answer type=text>",
  signup: '<form><input name="email" autocomplete="username"><input type="password" name="pw" autocomplete="new-password"><button>Create account</button></form>',
  key: `<div role="dialog"><h2>Save your key</h2><p>Copy it now: you won't be able to view it again.</p><input readonly value="${KEY}"><button>Copy</button></div>`,
};

// The page's markup, text and find-in-page.
async function read(site, words) {
  return site.evaluate(words => {
    const dump = [document.documentElement.outerHTML, document.body.innerText].join('\n');
    return words.filter(w => dump.includes(w) || window.find(w, true, false, true));
  }, words);
}

test('no surface puts vault data in the page', async ({ context, extensionId }) => {
  const popup = await context.newPage();
  await popup.goto(`chrome-extension://${extensionId}/popup.html`);
  await seedUnlocked(popup, { accounts: [] });
  await popup.reload();
  await waitForVault(popup);
  await writeAccounts(popup, ACCOUNTS);
  const codes = await popup.evaluate(async secrets => {
    const out = [];
    for (const s of secrets) {
      const code = await generateTOTP(s);
      out.push(code, `${code.slice(0, 3)} ${code.slice(3)}`);
    }
    return out;
  }, [SECRET, OTHER_SECRET, 'GEZDGNBVGY3TQOJQ']);
  await context.route(`${SITE}/**`, r => {
    const name = new URL(r.request().url()).pathname.slice(1);
    r.fulfill({ status: PAGES[name] ? 200 : 404, contentType: 'text/html', body: `<!doctype html><title>Acme</title><body style="min-height:600px">${PAGES[name] ?? ''}` });
  });

  const seen = [];
  // Opens `page`, waits for OTPilot's frame of `kind` to show `text`, reads.
  const surface = async (page, kind, text, before) => {
    const site = await context.newPage();
    await site.goto(`${SITE}/${page}`);
    await before?.(site);
    const frame = await ui(site, kind);
    await expect(frame.locator('body')).toContainText(text);
    await site.waitForTimeout(300);
    seen.push([kind, await read(site, [...WORDS, ...codes])]);
    return { site, frame };
  };

  const { site: signIn } = await surface('login', 'offer', 'quokka@acme.example');
  await signIn.locator('input[name="password"]').focus();
  await expect((await ui(signIn, 'dropdown')).locator('body')).toContainText('Numbat');
  seen.push(['dropdown', await read(signIn, [...WORDS, ...codes])]);
  await signIn.fill('input[name="email"]', 'someone@acme.example');
  await signIn.fill('input[name="password"]', 'a-new-pass');
  await signIn.click('button');
  const save = (await ui(signIn, 'save'));
  await expect(save.locator('body')).toContainText('Save this login');
  seen.push(['save', await read(signIn, [...WORDS, ...codes])]);
  // The notice after saving.
  await press(save.locator('.otpilot-save-confirm'));
  await expect(signIn.getByText('Saved to OTPilot')).toBeVisible();
  seen.push(['saved notice', await read(signIn, [...WORDS, ...codes])]);
  // The agents card.
  const [worker] = context.serviceWorkers();
  await signIn.bringToFront();
  await worker.evaluate(() => showAgentsCard('Something from your AI agents is waiting for you.', false));
  await expect(signIn.locator('#otpilot-agents-notice')).toBeVisible();
  seen.push(['agents card', await read(signIn, [...WORDS, ...codes])]);
  await signIn.close();

  const { site: codePage, frame: picker } = await surface('code', 'picker', 'Numbat');
  await press(picker.locator('.otpilot-fill-btn').first());
  await expect(codePage.getByText(/OTP filled/)).toBeVisible();
  // (The code is in the field it was put in: the rest of the page is read.)
  await codePage.evaluate(() => { document.querySelector('input').value = ''; });
  seen.push(['filled notice', await read(codePage, [...WORDS, ...codes])]);
  await codePage.close();
  // The setup offer, then the code it shows once the account is added.
  const { site: setup, frame: suggest } = await surface('setup', 'suggest', 'Pangolin');
  await press(suggest.locator('.otpilot-save-new'));
  await expect(suggest.locator('.otpilot-reveal-code')).toBeVisible();
  seen.push(['reveal', await read(setup, [...WORDS, ...codes])]);
  await setup.close();
  await (await surface('question', 'dropdown', 'Zebrafinch', site => site.locator('#a').focus())).site.close();
  // The suggested password is only in the frame until it's used.
  const { site: signup, frame: suggestion } = await surface('signup', 'generate', 'Use a strong password?', site => site.locator('input[name="pw"]').focus());
  await expect(suggestion.locator('.otpilot-gen-value')).toHaveText(/.{8,}/);
  seen.push(['generated', await read(signup, [await suggestion.locator('.otpilot-gen-value').textContent()])]);
  await signup.close();
  await (await surface('key', 'apikey', 'Save this API key')).site.close();

  // Locked, with one account: its name is in the frame only.
  await writeAccounts(popup, [ACCOUNTS[0]]);
  await popup.evaluate(() => VaultLock.lock());
  const { site: lockedPage, frame: lock } = await surface('code', 'lock', 'OTPilot');
  await expect(lock.locator('.otpilot-login-locked')).toContainText('Zebrafinch');
  seen.push(['locked name', await read(lockedPage, [...WORDS, ...codes])]);
  await lockedPage.close();

  expect(seen).toEqual(['offer', 'dropdown', 'save', 'saved notice', 'agents card', 'picker', 'filled notice', 'suggest', 'reveal', 'dropdown',
    'generate', 'generated', 'apikey', 'lock', 'locked name'].map(k => [k, []]));
});

test('an emailed code waiting to be filled is not in the page', async ({ context, extensionId }) => {
  const popup = await context.newPage();
  await popup.goto(`chrome-extension://${extensionId}/popup.html`);
  await seedUnlocked(popup, { accounts: [], emailAutoFill: false });
  const worker = context.serviceWorkers()[0] ?? await context.waitForEvent('serviceworker');
  await worker.evaluate(() => { gmailFeedCode = async () => '338226'; });
  await context.route(`${SITE}/**`, r => r.fulfill({ contentType: 'text/html', body: `<!doctype html><title>x</title><body>${PAGES.code}` }));
  const site = await context.newPage();
  await site.goto(`${SITE}/code`);
  await expect((await ui(site, 'email')).locator('body')).toContainText('Email code ready');
  await site.waitForTimeout(500);
  expect(await read(site, ['338226'])).toEqual([]);
});
