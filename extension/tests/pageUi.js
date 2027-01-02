// OTPilot's frames in a page (pageFrame.js): their shadow root is closed, so
// locators can't reach them from the page. Playwright still sees the frames:
// `ui(page, 'offer' | 'dropdown')` is the one inside that host element.
import { expect } from '@playwright/test';

const HOSTS = { offer: 'otpilot-login-fill', dropdown: 'otpilot-login-dropdown', save: 'otpilot-login-save', lock: 'otpilot-lock', picker: 'otpilot-picker',
  suggest: 'otpilot-suggestion', email: 'otpilot-email-banner', generate: 'otpilot-password-suggest', apikey: 'otpilot-apikey-save' };

// The frame inside the host `id`, in `page` or in one of its frames, or null.
export async function findUi(page, kind, within = null) {
  for (const frame of (page.page?.() ?? page).frames()) {
    if (!/\/frame\.html$/.test(frame.url())) continue;
    try {
      const el = await frame.frameElement();
      if (await el.evaluate((e, id) => e.getRootNode().host?.id === id, HOSTS[kind])
          && (!within || frame.parentFrame() === within)) return frame;
    } catch { /* detached meanwhile */ }
  }
  return null;
}

export async function ui(page, kind, within = null) {
  let frame = null;
  await expect.poll(async () => !!(frame = await findUi(page, kind, within)), { message: `OTPilot's ${kind} frame` }).toBe(true);
  return frame;
}

// A click the frame accepts: once its button has been visible long enough.
export async function press(locator) {
  // (In a list that scrolls, the frame may take its final height after the
  // first scroll: scrolled again until the button is in full view.)
  await expect(async () => {
    await locator.scrollIntoViewIfNeeded();
    await expect(locator).toHaveAttribute('data-armed', '1', { timeout: 1500 });
  }).toPass({ timeout: 10_000 });
  // As a person does: the pointer gets there, rests, clicks.
  await locator.hover();
  await locator.page().waitForTimeout(550);
  // On a busy machine Chrome now and then routes a click made just after a
  // frame appeared to the page instead: nothing reaches the frame. Only then
  // (the button never got it) is it clicked again, a moment later.
  for (let i = 0; i < 3; i++) {
    const watched = await locator.evaluate(el => {
      el.otpClicked = false;
      el.addEventListener('pointerdown', () => { el.otpClicked = true; }, { once: true });
      return true;
    }).catch(() => false);
    // (Headless Chrome may keep routing by a picture older than the frame
    // until it draws again: a screenshot makes it draw.)
    if (i) {
      await locator.page().screenshot();
      await locator.hover();
      await locator.page().waitForTimeout(550);
    }
    const saidBefore = await refused(locator, 0);
    await locator.click();
    if (watched && await locator.evaluate(el => el.otpClicked === false, null, { timeout: 1000 }).catch(() => false)) {
      await locator.page().waitForTimeout(500);
      continue;
    }
    // On a loaded CI machine the card now and then reads the pointer as just
    // arrived and answers "Click again.": clicked once more, as a person would
    // (and said in the log).
    if (!saidBefore && await refused(locator, 300)) {
      console.log('[click-again] clicked once more');
      await locator.hover();
      await locator.page().waitForTimeout(550);
      await locator.click();
    }
    return;
  }
}

// Whether the card holding `locator` says "Click again." (false once it's gone).
function refused(locator, wait) {
  return locator.evaluate((el, ms) => new Promise(done => setTimeout(() =>
    done([...document.querySelectorAll('.warn')].some(w => w.textContent === 'Click again.')), ms)), wait, { timeout: 1500 })
    .catch(() => false);
}

// The login choice named `name`, in whichever of the two is open (the offer
// or a field's dropdown).
export async function choiceNamed(page, name) {
  let found = null;
  await expect.poll(async () => {
    for (const kind of ['dropdown', 'offer']) {
      const frame = await findUi(page, kind);
      const choice = frame?.locator('.otpilot-login-choice', { has: frame.getByText(name, { exact: true }) });
      if (choice && await choice.count().catch(() => 0)) return !!(found = choice);
    }
    return false;
  }, { message: `OTPilot's choice ${name}` }).toBe(true);
  return found;
}

// "Unlock OTPilot" in a locked card (`button`), and the password typed in the
// window it opens (as where Chrome can't open the popup). → that window.
export async function unlockFrom(context, button, password) {
  const win = await askUnlock(context, button);
  await win.locator('#lock-password').fill(password);
  await win.locator('#lock-login-btn').click();
  return win;
}

// The same, up to the window showing what comes next.
export async function askUnlock(context, button) {
  const win = await askWindow(context, button);
  await win.locator('#lock-then').waitFor();
  return win;
}

// The window a click in a card opens.
export async function askWindow(context, button) {
  const worker = context.serviceWorkers()[0];
  await worker.evaluate(() => { chrome.action.openPopup = async () => { throw new Error('test'); }; });
  const opened = context.waitForEvent('page');
  await press(button);
  return opened;
}

// In a sign-in frame: `choice` clicked, and confirmed in OTPilot's window.
export async function confirmFrom(context, choice) {
  const win = await askWindow(context, choice);
  await win.locator('#lock-confirm-btn').click();
  return win;
}

// Enter, as a person presses it in a card. A frame focused from a script gets
// its focus only with the key itself, which then reads as just arrived: if the
// card answers "Click again.", pressed once more (and said in the log).
export async function pressEnter(frame, locator) {
  await locator.press('Enter');
  const again = frame.locator('.warn', { hasText: 'Click again.' });
  if (!(await again.waitFor({ timeout: 1000 }).then(() => true, () => false))) return;
  console.log('[click-again] Enter pressed once more');
  await locator.page().waitForTimeout(600);
  await locator.press('Enter');
}
