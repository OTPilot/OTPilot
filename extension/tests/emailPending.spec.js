import { test, expect, seedUnlocked } from './fixtures.js';
import { ui } from './pageUi.js';

// Emailed codes: the auto-fill setting as it is when the code arrives, a
// delivered code kept, and each site's pending one. Made-up sites.

const MAIL = 'http://localhost:8765/test/blank.html?otpilot_test_provider=gmail';
const row = (code, from) => `<tr jsmodel="r"><td><span email="${from}">Acme</span></td><td>Your verification code: ${code}</td></tr>`;

async function setup(context, extensionId, local = {}) {
  await context.route('https://mail.google.com/**', r => r.fulfill({ status: 401, body: '' }));
  const popup = await context.newPage();
  await popup.goto(`chrome-extension://${extensionId}/popup.html`);
  await seedUnlocked(popup, { accounts: [], ...local });
  return popup;
}
const worker = async context => context.serviceWorkers()[0] ?? context.waitForEvent('serviceworker');
const offers = popup => popup.evaluate(async () =>
  Object.values((await chrome.storage.session.get('webmailOffers')).webmailOffers ?? {}).map(o => o.code).sort());

async function openSite(context, host) {
  await context.route(`https://${host}/**`, r => r.fulfill({
    contentType: 'text/html', body: '<!doctype html><title>x</title><body><input name="otp" autocomplete="one-time-code" maxlength="6">',
  }));
  const site = await context.newPage();
  await site.goto(`https://${host}/`);
  return site;
}

test('turned off while the code was on its way: a button, nothing written', async ({ context, extensionId }) => {
  const popup = await setup(context, extensionId);
  // The background answers late, and read the setting while it was still on.
  const sw = await worker(context);
  await sw.evaluate(() => {
    takeWebmailCode = () => new Promise(r => { globalThis.answer = () => r('338226'); });
    gmailFeedCode = async () => null;
  });
  const site = await openSite(context, 'acme.example');
  await expect.poll(() => sw.evaluate(() => !!globalThis.answer), { timeout: 10_000 }).toBe(true);
  await sw.evaluate(async () => {
    const get = chrome.storage.local.get.bind(chrome.storage.local);
    chrome.storage.local.get = async key => (key === 'emailAutoFill' ? {} : get(key)); // as read before the change
    await chrome.storage.local.set({ emailAutoFill: false });
    globalThis.answer();
  });
  await expect((await ui(site, 'email')).locator('body')).toContainText('Email code ready');
  await expect(site.locator('input[name="otp"]')).toHaveValue('');
  expect(await site.content()).not.toContain('338226');
  await expect.poll(() => offers(popup)).toEqual(['338226']);
});

test("a code the feed delivered isn't replaced by a webmail tab's, which is offered in OTPilot", async ({ context, extensionId }) => {
  const popup = await setup(context, extensionId);
  const sw = await worker(context);
  const r = await sw.evaluate(async () => {
    gmailFeedEntries = async () => [{ issued: Date.now() - 1000, title: 'Your verification code: 222222', summary: '', authorEmail: 'no-reply@acme.example', account: 'a', id: 'b', u: 0 }];
    const first = await gmailFeedCode('acme.example', 6);
    rememberWebmailCodes([{ code: '111111', from: 'no-reply@acme.example', where: 'body' }]);
    const then = [await gmailFeedCode('acme.example', 6), await takeWebmailCode('acme.example', 6)];
    await offerWebmailCode(6, 'acme.example');
    return [first, ...then];
  });
  expect(r).toEqual(['222222', null, null]);
  expect(await offers(popup)).toEqual(['111111']);
});

test("each site's pending code stays; the popup shows them all", async ({ context, extensionId }) => {
  const popup = await setup(context, extensionId);
  const sw = await worker(context);
  await sw.evaluate(async () => {
    await Promise.all([offerOwnCode('111111', 'acme.example'), offerOwnCode('222222', 'other.example')]);
    rememberWebmailCodes([{ code: '333333', from: 'no-reply@third.example', where: 'body' }]);
    await Promise.all([offerWebmailCode(6, 'acme.example'), offerOwnCode('444444', 'fourth.example')]);
  });
  expect(await offers(popup)).toEqual(['111111', '222222', '333333', '444444']);
  await popup.reload();
  const card = popup.locator('#home-mail-code');
  for (const code of ['111111', '222222', '333333', '444444']) await expect(card).toContainText(code);
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await card.locator('.home-banner', { hasText: '222222' }).getByRole('button', { name: 'Copy' }).click();
  await expect(card).not.toContainText('222222');
  expect(await offers(popup)).toEqual(['111111', '333333', '444444']);
});

test("a waiting code isn't replaced by another of the same sender", async ({ context, extensionId }) => {
  const popup = await setup(context, extensionId);
  const sw = await worker(context);
  await sw.evaluate(async () => {
    rememberWebmailCodes([{ code: '111111', from: 'no-reply@acme.example', where: 'body' }, { code: '222222', from: 'no-reply@acme.example', where: 'row' }]);
    await offerWebmailCode(6, null);
    await offerWebmailCode(6, null);
    await offerWebmailCode(6, null);
  });
  expect(await offers(popup)).toEqual(['111111']);
});

test('copying a code takes that one, not another site\'s with the same digits', async ({ context, extensionId }) => {
  const popup = await setup(context, extensionId);
  const sw = await worker(context);
  await sw.evaluate(async () => {
    await offerOwnCode('123456', 'acme.example');
    await offerOwnCode('123456', 'other.example');
  });
  await popup.reload();
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const card = popup.locator('#home-mail-code');
  await card.locator('.home-banner', { hasText: 'For acme.example' }).getByRole('button', { name: 'Copy' }).click();
  await expect(card).not.toContainText('For acme.example');
  await expect(card).toContainText('For other.example');
  // A removal that arrives late doesn't take a newer delivery.
  const left = await sw.evaluate(async () => {
    const [[key, o]] = Object.entries((await chrome.storage.session.get('webmailOffers')).webmailOffers);
    await new Promise(r => setTimeout(r, 5));
    await offerOwnCode('123456', 'other.example');
    await dropOffer({ key, code: o.code, expiresAt: o.expiresAt });
    return Object.keys((await chrome.storage.session.get('webmailOffers')).webmailOffers);
  });
  expect(left).toEqual(['own|other.example']);
});
