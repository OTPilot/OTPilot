// Runs on every page; bails out immediately unless an account URL matches.

// Loaded into a same-site sign-in frame too (frameForms.js → background
// injectFrameForms), only as forms.js's helpers: the 2FA detection, the
// code auto-fill and the popup's messages stay in the top frame.
const OTPILOT_SUBFRAME = window.top !== window;

// The unlocked vault key lives in chrome.storage.session, which content
// scripts can't read, so the background worker answers: 'setup' (no master
// password yet) | 'locked' | 'unlocked'. Anything unexpected reads as locked.
function vaultState() {
  return new Promise(r => {
    try {
      chrome.runtime.sendMessage({ action: 'vaultState' }, res =>
        r(chrome.runtime.lastError ? 'locked' : (res?.state ?? 'locked')));
    } catch { r('locked'); }
  });
}

async function isSessionLocked() {
  return (await vaultState()) === 'locked';
}

// Only accounts that hold a 2FA code can fill one: a password-only login of
// the site is left out. The background's list says which (`hasTotp`).
const hasTotpCode = acc => acc.hasTotp !== false;

// Only real user events act on a card's buttons (as `trusted` in forms.js).
const userOnly = fn => e => { if (e.isTrusted) fn(e); };

// The accounts with a 2FA code for this site, from the background: ids and
// settings, no names nor secrets. A code is asked for one by id.
async function getVaultAccounts() {
  try {
    const res = await chrome.runtime.sendMessage({ action: 'vaultAccounts' });
    if (res) return res;
  } catch { /* extension reloaded or worker unavailable */ }
  return { locked: true, accounts: [] };
}

// `mode` 'auto' (on its own) or 'popup' (Fill Page): background.js codeFor.
async function requestCode(id, mode) {
  try {
    const res = await chrome.runtime.sendMessage({ action: 'vaultCode', id, mode });
    if (res?.ok) return res;
    return { ok: false, msg: res?.insecure ? INSECURE_CODE : res?.msg || 'OTPilot could not fill the code' };
  } catch { return { ok: false, msg: 'OTPilot could not fill the code' }; }
}

const OTP_SELECTORS = [
  'input[name="otp_token"]',
  'input[id="id_otp_token"]',
  'input[autocomplete="one-time-code"]',
  'input[inputmode="numeric"][maxlength="6"]',
  'input[type="text"][maxlength="6"]',
  'input[name*="otp"]',
  'input[id*="otp"]',
  'input[name*="token"]:not([name*="csrf"]):not([name*="reset"]):not([name*="access"]):not([name*="invite"]):not([name*="confirm"]):not([name*="auth"])',
  'input[id*="token"]:not([id*="csrf"]):not([id*="reset"]):not([id*="access"]):not([id*="invite"]):not([id*="confirm"]):not([id*="auth"])',
  'input[name*="code"]:not([name*="postal"]):not([name*="zip"]):not([name*="promo"]):not([name*="coupon"]):not([name*="discount"]):not([name*="referral"]):not([name*="verification"]):not([name*="activation"]):not([name*="invite"]):not([name*="recovery"])',
  'input[id*="code"]:not([id*="postal"]):not([id*="zip"]):not([id*="promo"]):not([id*="coupon"]):not([id*="discount"]):not([id*="referral"]):not([id*="verification"]):not([id*="activation"]):not([id*="invite"]):not([id*="recovery"])',
  'input[data-testid*="otp"]',
  'input[data-testid*="token"]:not([data-testid*="csrf"]):not([data-testid*="reset"]):not([data-testid*="access"]):not([data-testid*="invite"]):not([data-testid*="confirm"]):not([data-testid*="auth"])',
  // Twitter / X 2FA confirmation screen
  'input[data-testid="ocfEnterTextTextInput"]',
  // Instagram's 2FA screen ("Security Code"): the generic selectors are
  // case-sensitive and exclude "verification", so its verificationCode never
  // matched. Exact name only: no other "verification" field is let in.
  'input[name="verificationCode"]',
];

const CODE_PAGE_HINTS = [
  'confirmation code', 'verification code', 'enter the code',
  'enter your code', 'authentication code', 'enter code',
];

// The document's code field, else the one root's that has one (shadowDom.js).
// With several roots showing one, none: independent widgets.
let _severalCodeFields = false;
function findOTPInput() {
  _severalCodeFields = false;
  const own = codeFieldIn(document);
  if (own) return own;
  const found = OtpDom.roots().map(codeFieldIn).filter(Boolean);
  _severalCodeFields = found.length > 1;
  return found.length === 1 ? found[0] : null;
}

// Within one tree.
function codeFieldIn(tree) {
  for (const sel of OTP_SELECTORS) {
    const el = tree.querySelector(sel);
    if (el && el.offsetParent !== null) return el;
  }

  // Context-aware fallback: on a code-entry page, pick the first visible
  // non-readonly text/number/tel input that is within or near the code prompt.
  const pageText = (tree === document ? document.body.innerText || ''
    : [...tree.children].filter(c => c.localName !== 'style').map(c => c.innerText || '').join('\n')).toLowerCase();
  if (CODE_PAGE_HINTS.some(h => pageText.includes(h))) {
    // Mirror the same exclusions used in OTP_SELECTORS so the fallback doesn't
    // pick up inputs that were explicitly excluded from the primary selectors.
    const NON_OTP_FRAGMENTS = [
      'postal', 'zip', 'promo', 'coupon', 'discount', 'referral',
      'verification', 'activation', 'invite', 'recovery',
      'csrf', 'reset', 'access', 'confirm', 'auth',
    ];
    const inputs = [...tree.querySelectorAll(
      'input[type="text"], input[type="number"], input[type="tel"], input:not([type])'
    )].filter(el => {
      if (!el.offsetParent || el.readOnly || el.disabled) return false;
      const haystack = `${el.name || ''} ${el.id || ''} ${el.dataset.testid || ''}`.toLowerCase();
      return !NON_OTP_FRAGMENTS.some(f => haystack.includes(f));
    });

    // Prefer inputs whose surrounding form/dialog contains code-page hints.
    // Intentionally limited to form/dialog — broader ancestors (main, section) span
    // entire pages and cause false positives when page content mentions these phrases.
    for (const inp of inputs) {
      const section = inp.closest('form, [role="dialog"]') || inp.parentElement;
      const sectionText = (section?.innerText || '').toLowerCase();
      if (CODE_PAGE_HINTS.some(h => sectionText.includes(h))) return inp;
    }
  }

  return null;
}

// ── Theme ───────────────────────────────────────────────────────────────────
// In-page UI follows the user's theme (Settings → Appearance). Colors below
// are written as var(--token, <default theme's value>); the active theme's
// tokens (from theme.css, via the background) are set on each OTPilot root
// element, so it renders in the default colors until they arrive.
// The default theme's tokens (theme.css :root — tests/overlayTheme.spec.js
// keeps this copy equal to it). Set on every root right away, so variables
// the host page defines (--surface, --bg…) never show through while the
// chosen theme loads, or if it can't be loaded.
const DEFAULT_THEME_VARS = {
  '--bg': '#faf9f5', '--surface': '#ffffff', '--surface-2': '#eeece3', '--border': '#e3ded1',
  '--ink-0': '#171c17', '--ink-1': '#262b25', '--ink-2': '#454b42',
  '--ink-3': '#6b7268', '--ink-4': '#8b9184', '--ink-5': '#a8ac9e',
  '--accent': '#2f6f4f', '--accent-2': '#3d8a63', '--on-accent': '#ffffff',
  '--danger': '#c94f3f', '--warning': '#b8792c', '--success': '#2f6f4f',
  '--font-ui': "-apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif",
};

let _themeVars = null;
let _themeLoad = null;
let _themeStale = false; // the theme changed and the new one hasn't loaded yet

// A failed request (the service worker still starting, typically) is retried
// a few times; when one succeeds, every open OTPilot element gets the theme.
let _themeRetries = 0;
function retryThemeLoad() {
  if (_themeRetries >= 5) return;
  _themeRetries++;
  setTimeout(() => {
    if (!chrome.runtime?.id || (_themeVars && !_themeStale)) return;
    loadThemeVars().then(vars => { if (vars) document.querySelectorAll('[data-otpilot-ui]').forEach(applyThemeVars); });
  }, 300 * _themeRetries);
}

function loadThemeVars() {
  _themeLoad ??= new Promise(resolve => {
    let settled = false;
    const failed = () => {
      if (settled) return;
      settled = true;
      _themeLoad = null;
      resolve(null);
      retryThemeLoad();
    };
    // A request can get no answer at all (the worker restarting under
    // load); without this the pending promise would hold every later overlay.
    const timer = setTimeout(failed, 2000);
    try {
      chrome.runtime.sendMessage({ action: 'themeVars' }, vars => {
        clearTimeout(timer);
        if (settled) return;
        if (chrome.runtime.lastError || !vars || !Object.keys(vars).length) { failed(); return; }
        settled = true;
        _themeVars = vars;
        _themeStale = false;
        _themeRetries = 0;
        resolve(vars);
      });
    } catch { failed(); }
  });
  return _themeLoad;
}

function applyThemeVars(el) {
  for (const [name, value] of Object.entries({ ...DEFAULT_THEME_VARS, ...(_themeVars || {}) })) el.style.setProperty(name, value, 'important');
}

// Inside OTPilot UI every token is inherited from its root, even where a
// page rule (`* { --surface: … }`) matches the inner elements directly. A
// page could still out-specify this; hosting the UI in a shadow root or an
// extension iframe would close that, as for the outside-click issue below.
function guardThemeTokens() {
  if (document.getElementById('otpilot-theme-guard')) return;
  const style = document.createElement('style');
  style.id = 'otpilot-theme-guard';
  style.textContent = `[data-otpilot-ui] * { ${Object.keys(DEFAULT_THEME_VARS).map(n => `${n}: inherit !important;`).join(' ')} }`;
  (document.head || document.documentElement).appendChild(style);
}

// Marks `el` as an OTPilot root and gives it the theme: the default tokens
// now, the chosen theme's once loaded.
function themeUi(el) {
  guardThemeTokens();
  el.dataset.otpilotUi = '';
  applyThemeVars(el);
  if (!_themeVars || _themeStale) loadThemeVars().then(vars => { if (vars) applyThemeVars(el); });
  return el;
}

try {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes.theme || !chrome.runtime?.id) return;
    _themeLoad = null;
    _themeStale = true; // until it loads, the next overlay retries
    loadThemeVars().then(vars => { if (vars) document.querySelectorAll('[data-otpilot-ui]').forEach(applyThemeVars); });
  });
} catch { /* extension context gone */ }

// An OTPilot element above everything the page shows: a side panel or modal
// drawn in the top layer (Google Cloud's "API key created" panel), or a
// z-index the page also maxes out. A manual popover is in the top layer,
// above what's there already. A modal <dialog> makes everything outside it
// inert (and hidden under its backdrop): the element then goes inside the
// active one (the one holding focus; document order isn't opening order).
// `place` positions it once the popover UA style (inset: 0, margin: auto) is
// reset. Used by the toasts and the API key card (apiKeyOffer.js).
function activeModal() {
  try {
    const modals = OtpDom.trees().flatMap(t => [...t.querySelectorAll('dialog')]).filter(d => d.matches(':modal'));
    // (A root's dialog holds the focus as its own tree sees it.)
    return modals.find(d => d.contains(d.getRootNode().activeElement)) || modals.pop() || null;
  } catch { return null; }
}
function showOnTop(el, place = {}) {
  const modal = activeModal();
  const parent = modal || document.body || document.documentElement;
  if (el.parentElement !== parent) {
    if (el.matches?.(':popover-open')) try { el.hidePopover(); } catch {}
    parent.appendChild(el);
  }
  if (typeof el.showPopover !== 'function') return;
  el.setAttribute('popover', 'manual');
  Object.assign(el.style, { inset: 'auto', margin: '0', ...place });
  try { if (!el.matches(':popover-open')) el.showPopover(); } catch {}
}

function showToast(text, ok = true) {
  const el = document.createElement('div');
  Object.assign(el.style, {
    position: 'fixed', top: '20px', right: '20px', zIndex: '2147483647',
    display: 'flex', alignItems: 'center', gap: '10px',
    padding: '10px 14px',
    background: 'var(--surface, #1e293b)',
    border: '1px solid var(--surface-2, #334155)',
    borderLeft: `3px solid ${ok ? 'var(--success, #22c55e)' : 'var(--danger, #ef4444)'}`,
    borderRadius: '8px',
    boxShadow: '0 4px 20px rgba(0,0,0,.4)',
    fontFamily: 'var(--font-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif)',
    fontSize: '13px', color: 'var(--ink-1, #e2e8f0)',
    pointerEvents: 'none',
    maxWidth: '280px',
    transform: 'translateX(120%)',
    transition: 'transform .25s ease, opacity .3s ease',
  });

  const icon = document.createElement('span');
  icon.textContent = ok ? '✓' : '✕';
  Object.assign(icon.style, {
    color: ok ? 'var(--success, #22c55e)' : 'var(--danger, #ef4444)',
    fontWeight: '700', fontSize: '14px', flexShrink: '0',
  });

  const msg = document.createElement('span');
  msg.textContent = text;

  el.appendChild(icon);
  el.appendChild(msg);
  themeUi(el);
  // Above a modal <dialog> or a top-layer panel too: on Google Cloud's "API
  // key created" panel, "API key saved" was hidden until the panel closed.
  showOnTop(el, { top: '20px', right: '20px', overflow: 'visible' });

  requestAnimationFrame(() => requestAnimationFrame(() => {
    el.style.transform = 'translateX(0)';
  }));

  setTimeout(() => { el.style.opacity = '0'; el.style.transform = 'translateX(120%)'; }, 2500);
  setTimeout(() => el.remove(), 2800);
}

function fillInputValue(input, code) {
  // React (and other framework) inputs ignore direct .value = assignment because the
  // framework tracks the previous value internally. Using the native prototype setter
  // bypasses that check so the synthetic 'input' event is treated as a real user edit.
  const nativeSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  const setRaw = (el, val) => { if (nativeSetter) nativeSetter.call(el, val); else el.value = val; };
  function setVal(el, val) {
    setRaw(el, val);
    el.dispatchEvent(new Event('input',  { bubbles: true, composed: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }

  // Detect split OTP (e.g. Spotify, GitHub): multiple autocomplete="one-time-code"
  // inputs inside the same form/container — each box holds one digit.
  const group = findSplitGroup(input);

  if (group.length > 1) {
    group.forEach((el, i) => { el.focus(); setVal(el, code[i] ?? ''); });
    return;
  }

  // Single field. Some widgets render one <input> behind decorative per-digit
  // boxes (e.g. Disney+) and consume only ONE character from a bulk value
  // assignment. Emulate real typing: set the value cumulatively and fire a
  // per-character InputEvent so both "read target.value" and "read event.data"
  // implementations capture the whole code.
  input.focus();
  setRaw(input, '');
  let acc = '';
  for (const ch of code) {
    acc += ch;
    input.dispatchEvent(new KeyboardEvent('keydown', { key: ch, bubbles: true, composed: true }));
    setRaw(input, acc);
    input.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, data: ch, inputType: 'insertText' }));
    input.dispatchEvent(new KeyboardEvent('keyup', { key: ch, bubbles: true, composed: true }));
  }
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

// Returns the group of single-digit OTP boxes the input belongs to (split OTP
// fields), or [] when it's a normal single field.
// The element that holds a code split in boxes.
const boxContainer = input => input.closest('form, [role="group"], [role="dialog"]')
  ?? input.parentElement?.parentElement?.parentElement
  ?? (input.getRootNode() === document ? null : input.getRootNode());
const usableBox = el => el.offsetParent !== null && !el.disabled && !el.readOnly;
// The boxes of a code typed one digit each: every one marked one-time-code, or
// 4 to 8 one-character inputs in a row of which the first is.
function findSplitGroup(input) {
  const container = boxContainer(input);
  if (!container) return [];
  const marked = [...container.querySelectorAll('input[autocomplete="one-time-code"]')].filter(usableBox);
  if (marked.length > 1 || input.maxLength !== 1) return marked;
  const inputs = [...container.querySelectorAll('input')].filter(el => el.type !== 'hidden' && usableBox(el));
  const at = inputs.indexOf(input);
  if (at === -1) return marked;
  let from = at, to = at;
  while (from > 0 && inputs[from - 1].maxLength === 1) from--;
  while (to + 1 < inputs.length && inputs[to + 1].maxLength === 1) to++;
  const run = inputs.slice(from, to + 1);
  return run.length >= 4 && run.length <= 8 && run[0].autocomplete === 'one-time-code' ? run : marked;
}

// Writes a code as it would be typed (a one-time code only: sign-in fields are
// filled by fillInputValue). Each digit: focus, keydown, keypress, beforeinput,
// the value with its input event, keyup, with a real key's key / code /
// keyCode; change at the end. A site that takes the key itself (an event
// prevented) and puts the digit isn't written over; one that only prevents it
// gets the digit written all the same. If what ends up showing in the boxes
// isn't the code, it's set once more. `onLastDigit`: right before the last.
// `sending`: the page is already sending what's typed (a submit, leaving):
// nothing else is written. Boxes left empty or drawn anew were taken by the
// page: not touched again.
function typeCode(input, code, onLastDigit = () => {}, sending = () => false) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  // Everything done to a field goes through here: once the page is sending,
  // nothing more.
  const emit = act => (sending() ? undefined : act());
  const setRaw = (el, value) => emit(() => { if (setter) setter.call(el, value); else el.value = value; });
  const dispatch = (el, event) => emit(() => el.dispatchEvent(event));
  const focus = el => emit(() => el.focus());
  const typed = (el, data) => dispatch(el, new InputEvent('input', { bubbles: true, composed: true, data, inputType: 'insertText' }));
  const changed = el => dispatch(el, new Event('change', { bubbles: true }));
  const init = { bubbles: true, composed: true, cancelable: true };
  // `boxNow`: the box this digit belongs in, after the events (the site may
  // have moved on or drawn it again). `value`: what it would hold.
  const press = (el, ch, value, boxNow) => {
    const digit = /^\d$/.test(ch);
    const key = (type, keyCode, charCode = 0) => dispatch(el, new KeyboardEvent(type,
      { ...init, key: ch, code: digit ? `Digit${ch}` : '', keyCode, which: keyCode, charCode }));
    const char = ch.charCodeAt(0);
    focus(el);
    const down = key('keydown', digit ? 48 + Number(ch) : char);
    const press_ = key('keypress', char, char);
    const before = dispatch(el, new InputEvent('beforeinput', { ...init, data: ch, inputType: 'insertText' }));
    if (sending()) return;
    const taken = !(down && press_ && before);
    const box = taken ? boxNow() : el;
    const put = taken && (box === el || box) && String(box.value).replace(/\D/g, '') === value.replace(/\D/g, '');
    if (!put && box) { setRaw(box, value); typed(box, ch); }
    key('keyup', digit ? 48 + Number(ch) : char);
  };

  let boxes = findSplitGroup(input);
  if (boxes.length <= 1) {
    focus(input);
    setRaw(input, '');
    let value = '';
    for (let i = 0; i < code.length && !sending(); i++) {
      if (i === code.length - 1) onLastDigit();
      press(input, code[i], value += code[i], () => input);
    }
    changed(input);
    return;
  }
  const first = boxes;
  // By position, and again before each digit: the page may move the focus or
  // draw the boxes anew.
  const now = () => {
    const held = boxes.find(b => b.isConnected) || soleCodeField();
    if (held) { const group = findSplitGroup(held); if (group.length > 1) boxes = group; }
    return boxes;
  };
  for (let i = 0; i < code.length && !sending(); i++) {
    const box = now()[i];
    if (i === code.length - 1) onLastDigit();
    if (!box) continue;
    press(box, code[i], code[i], () => now()[i]);
    // Each box's change as it's written.
    const written = now()[i];
    if (written) changed(written);
  }
  // Only over the same boxes, half written and not sent.
  const same = () => { const group = now(); return group.length === first.length && group.every((b, i) => b === first[i] && b.isConnected); };
  if (sending() || !same()) return;
  const filled = first.filter(b => b.value).length;
  if (filled && filled < first.length) {
    for (let i = 0; i < first.length; i++) { setRaw(first[i], code[i] ?? ''); typed(first[i], code[i] ?? ''); changed(first[i]); }
  }
}

function getExpectedOtpLength(input) {
  // Only return lengths CODE_RE can actually match (4-8); anything else → null
  // (fall back to keyword-only scanning) rather than filtering out every match.
  const inRange = n => (n >= 4 && n <= 8 ? n : null);

  const group = findSplitGroup(input);
  if (group.length > 1) return inRange(group.length);

  const ml = parseInt(input.getAttribute('maxlength'), 10);
  if (ml >= 4 && ml <= 8) return ml;

  // Fixed-length pattern only (e.g. \d{6} or [0-9]{6}); ranges like {4,8} mean a
  // variable length, so we don't pin one.
  const pat = input.getAttribute('pattern') || '';
  const m = pat.match(/(?:\\d|\[0-9\])\{(\d+)\}/);
  if (m) return inRange(parseInt(m[1], 10));

  return null;
}

// With "Fill codes sent by email" off: a banner in OTPilot's frame whose
// Fill writes the code (held here) on the user's click. Half a minute.
let _emailBanner = null;
function showEmailOtpBanner(code, input) {
  _emailBanner?.close(); // a newer code
  const tree = input.getRootNode();
  const length = getExpectedOtpLength(input);
  const handle = OtpFrame.open({
    kind: 'email', id: 'otpilot-email-banner', width: 260,
    onDone: async () => {
      const claim = await claimSend(true); // (the page may send it itself)
      const target = codeTarget(input, tree, length);
      if (!target) { // the banner stays
        unclaim(claim.at);
        showToast(notFilled(), false);
        return;
      }
      const watch = watchSend(tree);
      typeCode(target, code, watch.lastDigit, watch.leaving);
      sendCode({ input: target }, claim, watch, { never: true });
      handle.close();
    },
  });
  handle.place({ top: '20px', left: 'calc(50% - 130px)', right: 'auto', bottom: 'auto' });
  _emailBanner = handle;
  setTimeout(() => handle.close(), 30000);
}

// After an await: is `input` still the field to fill? On a page with shadow
// roots another code field may have shown meanwhile, and then none is.
const stillTheCodeField = input => input.isConnected && (!OtpDom.roots().length || findOTPInput() === input);
const CHOICE_CHANGED = 'More than one code field here: none was filled';
const CODE_FIELD_GONE = 'The code field went away: nothing was filled';
// Why a code wasn't filled into the field it was meant for.
const notFilled = () => (findOTPInput(), _severalCodeFields ? CHOICE_CHANGED : CODE_FIELD_GONE);

// The page's code field, when it's the only one in its tree (split boxes are
// one field); else null.
function soleCodeField() {
  const input = findOTPInput();
  if (!input) return null;
  const group = findSplitGroup(input);
  const another = [...input.getRootNode().querySelectorAll(OTP_SELECTORS.join(','))]
    .some(el => el !== input && el.offsetParent !== null && !group.includes(el));
  return another ? null : input;
}

// Where a code that arrived late for `input` (then in `tree`, asking for
// `length` digits) goes: `input` while it's still the choice; if the page
// replaced it meanwhile, the only code field asking as many digits, in the
// same tree — or in what replaced a component that's gone. Else null.
function codeTarget(input, tree, length) {
  if (stillTheCodeField(input)) return input;
  if (input.isConnected) return null;
  const next = soleCodeField();
  if (!next || getExpectedOtpLength(next) !== length) return null;
  return next.getRootNode() === tree || (tree !== document && !tree.host.isConnected) ? next : null;
}

const INSECURE_CODE = "Not filled: this page doesn't use HTTPS. Copy the code from OTPilot instead.";

function codeFieldNow() {
  const input = findOTPInput();
  return input && { input, tree: input.getRootNode(), length: getExpectedOtpLength(input) };
}
function fillCode(code, acc, field, watch) {
  const input = field && codeTarget(field.input, field.tree, field.length);
  if (!input) return { ok: false, msg: notFilled() };
  typeCode(input, code, watch?.lastDigit, watch?.leaving);
  // The card asking for this code, if still up, has nothing left to ask.
  _codes?.answered?.();
  _codes?.close();
  // Filling a code counts as activity for the vault's inactivity auto-lock.
  try { chrome.runtime.sendMessage({ action: 'vaultTouch' }, () => void chrome.runtime.lastError); } catch {}
  return { ok: true, code, input, acc };
}

// Sites running bot/automation detection (Cloudflare, DataDome, etc.) across
// their auth flow treat a synthetic submitBtn.click() (isTrusted: false) as
// suspicious and silently reject the request — the field shows the right
// code, but the POST fails as if the code were wrong, while the exact same
// value submitted via a real user click/Enter succeeds. There's no way to
// fake a trusted event from a content script, so instead of hardcoding known
// sites we detect the failure at runtime — if the OTP input is still on the
// page and the URL hasn't changed several seconds after we auto-clicked
// submit, the click probably didn't register — and remember the hostname so
// future auto-fills on that site skip the auto-click and leave the final
// submit to the user.
//
// Each host gets its own storage key (rather than one shared
// `{hostname: true}` object) so that two tabs flagging different hosts at
// the same time can't race a read-modify-write and clobber each other. Must
// match the key format background.js writes in recordAutoSubmitFailure
// (counted through codeSend, see Sending a code).
const noAutoSubmitKey = hostname => `noAutoSubmit:${hostname}`;

async function isNoAutoSubmitHost(hostname) {
  const key = noAutoSubmitKey(hostname);
  const d = await new Promise(r => chrome.storage.local.get(key, r));
  return !!d[key];
}

// Settings → Auto-fill & sign-in (popup.js AUTO_PREFS): what OTPilot does
// on its own. `autoFillCodes`: 2FA codes filled when a code field shows
// (default on). `autoSubmit`: the form submitted after a fill — a login, a
// 2FA code (default on). Each login can turn either off for itself
// (`autofill`, `autoLogin`). Logins filled on page load
// (`autoSignInOnLoad`) are decided by the background.
async function autoPrefs() {
  const d = await new Promise(r => chrome.storage.local.get(['autoFillCodes', 'autoSubmit'], r));
  return { codes: d.autoFillCodes !== false, submit: d.autoSubmit !== false };
}

// Whether a fill for `acc` (a login or account, or nothing) on this host is
// submitted for the user: the setting, the login's "Sign in automatically",
// and not a site that rejects the synthetic click.
async function shouldAutoSubmit(hostname, acc) {
  if (acc?.autoLogin === false) return false;
  if (!(await autoPrefs()).submit) return false;
  return !(await isNoAutoSubmitHost(hostname));
}

// ── Sending a code ───────────────────────────────────────────────────────
// One automatic send per attempt, kept in the background (codeSend): a code
// field that shows again after one means the site didn't take it, and nothing
// is filled or sent on its own. A single apparent failure doesn't flag the
// site (a slow success looks the same): two strikes do.
const codeSendMsg = (op, extra = {}) => chrome.runtime.sendMessage({ action: 'codeSend', op, ...extra }).catch(() => null);
const ASKED_AGAIN = 'This site is asking for a code again. Fill it from OTPilot, or type it.';
const NOT_SENT_HERE = "Auto-submit didn't go through here — press Enter to continue. Won't try again on this site.";
let _sentHere = 0; // when this document claimed a send (0: none)
let _saidAsked = false;
// A claim nothing was sent with.
function unclaim(at) {
  if (!at) return null;
  if (_sentHere === at) _sentHere = 0;
  return codeSendMsg('forget', { at });
}

async function countRejection(say) {
  const res = await codeSendMsg('rejected');
  if (res?.created && say) showToast(NOT_SENT_HERE, false);
}
// A code was sent from this tab and the site asks for one: on a new page
// nothing is filled on its own, and it's said once. A strike only for the
// same path it was sent from, with no other site in between (a second step of
// a sign-in isn't that); on the page that sent it, the 5 s check decides.
async function codeStillAsked() {
  const res = await codeSendMsg('state');
  if (res?.idle) armGesture();
  if (!res?.live) return false;
  if (!_sentHere && !_saidAsked) {
    _saidAsked = true;
    if (res.state === 'sent' && !res.away && res.path === location.pathname) await countRejection(false);
    showToast(ASKED_AGAIN, false);
  }
  return true;
}

// Before a code is written: { at } when this send may go, else why it's held
// ('live': one already went; 'silent': no answer).
// `gesture`: asked for in OTPilot, which counts as the user's.
async function claimSend(gesture = false) {
  let res = await codeSendMsg('claim', { gesture });
  // No answer: the worker may be starting. Asked once more.
  if (!res?.ok && !res?.live) {
    await new Promise(r => setTimeout(r, 300));
    res = await codeSendMsg('claim', { gesture });
  }
  if (!res?.ok) return { held: res?.live ? 'live' : 'silent' };
  _sentHere = res.at;
  followSend();
  return { at: res.at };
}

// The page sending what's typed by itself: a submit, leaving, or a request of
// the site's own started since the last digit (seen once it's answered).
function watchSend(tree) {
  let lastDigit = 0, left = false;
  const leaving = () => { left = true; };
  const heard = [[window, 'submit'], [window, 'beforeunload'], [window, 'pagehide'], ...(tree && tree !== document ? [[tree, 'submit']] : [])];
  for (const [on, type] of heard) on.addEventListener(type, leaving, true);
  const requests = [];
  const observer = new PerformanceObserver(list => requests.push(...list.getEntries()));
  observer.observe({ type: 'resource' });
  const own = url => {
    try { return EmailCodes.registrableDomain(new URL(url).hostname) === EmailCodes.registrableDomain(location.hostname); }
    catch { return false; }
  };
  // A request of the site's own started since the last digit.
  const requested = () => {
    requests.push(...observer.takeRecords());
    return !!lastDigit && requests.some(e => (e.initiatorType === 'fetch' || e.initiatorType === 'xmlhttprequest')
      && e.startTime >= lastDigit && own(e.name));
  };
  return {
    lastDigit: () => { lastDigit = performance.now(); },
    leaving: () => left,
    sent: () => requested() || left,
    stop() {
      observer.disconnect();
      for (const [on, type] of heard) on.removeEventListener(type, leaving, true);
    },
  };
}

// What was written and what would send it are as left: else the page is
// doing something with them, and the click is held.
function untouched(input, form) {
  const boxes = findSplitGroup(input);
  const fields = boxes.length > 1 ? boxes : [input];
  const digits = () => fields.map(f => f.value.replace(/\D/g, ''));
  const values = digits();
  const button = form && findSubmitButton(form);
  const wasDisabled = !!button?.disabled;
  const busy = el => el?.getAttribute('aria-busy') === 'true';
  return () => digits().every((v, i) => v === values[i]) && fields.every(f => f.isConnected && !f.disabled)
    && !(button?.disabled && !wasDisabled) && !busy(button) && !busy(form);
}

// Right after a code is written: sent by OTPilot in a moment where it may and
// the site isn't at it already. 5 s later: still on this page with a code
// field is a strike; nothing sent at all releases the claim.
async function sendCode(result, claim, watch, { never = false } = {}) {
  const hostname = location.hostname.toLowerCase();
  const url = location.href;
  const form = result.input.closest('form');
  const asLeft = untouched(result.input, form);
  const submits = !never && !claim.held && await shouldAutoSubmit(hostname, result.acc);
  let clickedAt = 0, held = false;
  const check = () => {
    watch.stop();
    if (!chrome.runtime?.id || location.href !== url) return;
    if (clickedAt) { if (findOTPInput()) countRejection(true); return; }
    // Held because the page seemed to be sending, and the code is still there.
    if (held && submits && result.input.isConnected && asLeft()) showToast(PRESS_ENTER);
    if (!held && !watch.sent()) unclaim(claim.at);
  };
  if (!never) showToast(submits ? 'OTP filled' : PRESS_ENTER);
  if (!submits || !form) { setTimeout(check, 5000); return; }
  setTimeout(() => {
    if (watch.sent()) { held = true; setTimeout(check, 5000); return; }
    if (!asLeft()) { held = true; showToast(PRESS_ENTER); setTimeout(check, 5000); return; }
    const submitBtn = findSubmitButton(form);
    clickedAt = performance.now();
    if (submitBtn) submitBtn.click(); else form.submit();
    setTimeout(check, 5000);
  }, 600);
}

// A code into the page's field and, maybe, sent. `auto`: on its own — nothing
// at all without a claim (one already sent, or no answer); asked by the user
// it's filled and left for them to send.
// When the user last typed in a field (their own events only). A fill on its
// own never goes over it, until a click of theirs asks for one again.
const _userTyped = new WeakMap();
let _askedAt = 0;
if (!OTPILOT_SUBFRAME) {
  for (const type of ['keydown', 'beforeinput', 'paste', 'input']) {
    window.addEventListener(type, e => { if (e.isTrusted) _userTyped.set(e.composedPath()[0], Date.now()); }, true);
  }
}
let _wrote = ''; // the last code OTPilot put in a field
// Right before writing on its own (nothing awaited after): the field is empty
// or holds what OTPilot put, and the user hasn't typed in it. → 'theirs'
// (typed), 'taken' (something else there), or null.
function notOurs(input) {
  const boxes = findSplitGroup(input);
  const fields = boxes.length > 1 ? boxes : [input];
  if (fields.some(f => (_userTyped.get(f) ?? -1) >= _askedAt)) return 'theirs';
  const held = fields.map(f => f.value).join('');
  return held && held !== _wrote ? 'taken' : null;
}
// Typed in while a code was on its way: the send this tab holds is theirs.
function leaveToUser(why, claim) {
  if (why !== 'theirs') return unclaim(claim.at);
  _sentHere = 0;
  return claim.at ? codeSendMsg('theirs') : null;
}

async function putCode(code, acc, field, { auto = false } = {}) {
  const claim = await claimSend(!auto);
  if (auto && claim.held) return { ok: false, held: true };
  const target = auto && field && codeTarget(field.input, field.tree, field.length);
  const why = target ? notOurs(target) : null;
  if (why) { leaveToUser(why, claim); return { ok: false, held: true }; }
  const watch = watchSend(field?.tree);
  const result = fillCode(code, acc, field, watch);
  if (result.ok) _wrote = code;
  if (!result.ok) {
    watch.stop();
    unclaim(claim.at);
    return result;
  }
  await sendCode(result, claim, watch);
  return result;
}

// While a send isn't idle: the code field gone for 3 s in this tab says so
// (hidden or drawn again for less doesn't); after 3 minutes it is anyway.
let _following = null, _followUntil = 0;
function followSend() {
  _followUntil = Date.now() + 3 * 60 * 1000;
  if (_following) return;
  let gone = 0, asking = false;
  const stop = () => { clearInterval(_following); _following = null; };
  _following = setInterval(async () => {
    if (!chrome.runtime?.id) { stop(); return; }
    if (Date.now() > _followUntil) {
      stop();
      if ((await codeSendMsg('state'))?.idle) armGesture();
      return;
    }
    if (findOTPInput()) { gone = 0; return; }
    if (!gone) gone = Date.now();
    if (Date.now() - gone < 3000 || asking) return;
    asking = true;
    const res = await codeSendMsg('absent', { before: gone });
    asking = false;
    if (res?.idle) { _sentHere = 0; stop(); armGesture(); }
  }, 500);
}
// A page that loaded after a send, of that site or not.
async function afterLoad() {
  const res = await codeSendMsg('state');
  if (res?.idle) armGesture();
  if (res?.sent && !_sentHere) followSend();
}

// ── The user's gesture ───────────────────────────────────────────────────
// Listened for only when a send is idle, and told once.
let _armed = false;
let _onGesture = null; // set where codes are filled (startCodeFill)
function armGesture() {
  if (_armed || OTPILOT_SUBFRAME) return;
  _armed = true;
  const heard = async e => {
    if (!e.isTrusted) return;
    for (const type of ['pointerdown', 'keydown']) window.removeEventListener(type, heard, true);
    _armed = false;
    const target = e.composedPath()[0]; // (before any wait)
    await _onGesture?.(e, target);
  };
  for (const type of ['pointerdown', 'keydown']) window.addEventListener(type, heard, true);
}

// A <button> inside a <form> defaults to type="submit" when the attribute is
// omitted — very common in React apps — but the CSS attribute selector
// `[type="submit"]` only matches an explicit attribute, not that implicit
// default. Missing it here means we'd fall back to form.submit(), which
// doesn't dispatch a 'submit' event at all (React's onSubmit never runs) —
// effectively a no-op for any JS-driven form.
function findSubmitButton(form) {
  return form.querySelector('[type="submit"]')
    || form.querySelector('button:not([type="button"]):not([type="reset"])');
}

const PRESS_ENTER = 'OTP filled — press Enter to continue';

// The code of account `id` into the page (`mode`: 'auto' or Fill Page).
async function fillAndSubmit(id, mode) {
  const field = codeFieldNow();
  const res = field ? await requestCode(id, mode) : { ok: false, msg: 'No OTP field found on this page' };
  const result = res.ok ? await putCode(res.code, res, field, { auto: mode === 'auto' }) : res;
  if (!result.ok && mode === 'popup') showToast(result.msg, false);
  return result;
}

// Message from popup "Fill Page" button. Without a code field nothing is
// done here (`noField`): the popup asks forms.js for the sign-in instead.
// So a page with both a code field and a sign-in form gets the code — unless
// that "code field" is only a guess from the page's text and is the username
// of a sign-in form (forms.js): then the sign-in is filled. The page's own
// code auto-fill doesn't use this.
function hasCodeFieldForPopup() {
  const input = findOTPInput();
  if (!input) return false;
  if (OTP_SELECTORS.some(sel => input.matches(sel))) return true;
  return !globalThis.__otpilotIsSignInUsername?.(input);
}
const NO_CODE_FIELD = { ok: false, noField: true, msg: 'No OTP field found on this page' };
// Why the popup's code fill doesn't run, or null. Several code fields is no
// `noField`: the popup mustn't go on to fill a sign-in instead.
const codeFieldRefusal = () => (hasCodeFieldForPopup() ? null
  : _severalCodeFields ? { ok: false, msg: CHOICE_CHANGED } : NO_CODE_FIELD);
chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (OTPILOT_SUBFRAME || (msg.action !== 'fill' && msg.action !== 'fillWith')) return;
  isSessionLocked().then(async locked => {
    if (locked) { reply({ ok: false, msg: 'OTPilot is locked' }); return; }
    const refusal = codeFieldRefusal();
    if (refusal) { reply(refusal); return; }
    // From the popup, a login shared with the user: its code, by id.
    if (msg.action === 'fillWith') {
      const r = await fillAndSubmit(msg.id, 'popup');
      reply({ ok: r.ok, code: r.code, msg: r.msg, host: location.hostname });
      return;
    }
    // `auto`: the popup just opened or unlocked, no click on Fill Page.
    if (msg.auto) { reply(await fillOwnAccount()); return; }
    // `filled`: the account's id, for the popup to offer saving the site.
    const r = await fillAndSubmit(msg.id, 'popup');
    reply({ ok: r.ok, code: r.code, msg: r.msg, filled: r.ok ? r.acc.id : undefined, host: location.hostname });
  });
  return true;
});

// The accounts a code field of this page is for, and the one that may be
// filled without a click: the only one, when the background says so (`auto`:
// loginCoversHost over https, or this machine / network).
// (The background lists only this site's.)
const codeAccounts = accounts => accounts.filter(a => hasTotpCode(a) && a.autofill !== false);
const autoAccount = matching => (matching.length === 1 && matching[0].auto === true ? matching[0] : null);
async function fillOwnAccount() {
  const { accounts = [] } = await getVaultAccounts();
  const acc = (await autoPrefs()).codes ? autoAccount(codeAccounts(accounts)) : null;
  return acc ? { ok: (await fillAndSubmit(acc._id, 'auto')).ok } : { ok: false };
}

// An AI agent waiting for an answer (background.js announceWaitingAgents):
// a card like the unlock one. It names nothing (the page can read it); its
// button, on a real click, opens OTPilot on what waits. Below another
// OTPilot card already in the corner.
chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (msg.action === 'agentsNoticeClear') { document.getElementById('otpilot-agents-notice')?.remove(); return; }
  if (msg.action !== 'agentsNotice' || window.top !== window || !document.body) return;
  showAgentsNotice(String(msg.text || ''), msg.activity === true);
  reply({ ok: true });
});

function showAgentsNotice(text, activity) {
  document.getElementById('otpilot-agents-notice')?.remove();
  const el = makeOverlay('otpilot-agents-notice');
  el.innerHTML = `${OVERLAY_HEADER}
    <div style="padding:12px 14px;">
      <div class="otpilot-agents-text" style="color:var(--ink-2, #cbd5e1);font-size:13px;line-height:1.45;margin-bottom:10px;"></div>
      <button class="otpilot-agents-review" style="width:100%;padding:8px;background:var(--accent, #0ea5e9);border:none;border-radius:6px;color:var(--on-accent, #fff);font-size:13px;font-weight:600;cursor:pointer;">Review in OTPilot</button>
    </div>`;
  el.querySelector('.otpilot-agents-text').textContent = text;
  const others = ['otpilot-lock', 'otpilot-login-fill', 'otpilot-suggestion', 'otpilot-picker', 'otpilot-login-save',
    'otpilot-apikey-save', 'otpilot-email-banner']
    .map(id => document.getElementById(id)).filter(Boolean);
  if (others.length) el.style.top = `${Math.max(...others.map(o => o.getBoundingClientRect().bottom)) + 8}px`;
  document.body.appendChild(el);
  el.querySelector('.otpilot-overlay-close').onclick = userOnly(() => el.remove());
  el.querySelector('.otpilot-agents-review').addEventListener('click', e => {
    if (!e.isTrusted || !chrome.runtime?.id) return;
    chrome.runtime.sendMessage({ action: 'agentsReview', activity }).catch(() => {});
    el.remove();
  });
}

// ── Detect 2FA setup pages ───────────────────────────────────────────────────

const QR_HINTS = ['qr', 'totp', 'otp', 'mfa', '2fa', 'seed', 'authenticator'];

// Tries BarcodeDetector (native, fast) then jsQR (pure-JS fallback for Linux CI
// where Playwright's Chromium may lack a working ZXing backend).
async function scanCanvas(canvas) {
  if ('BarcodeDetector' in window) {
    try {
      const detector = new BarcodeDetector({ formats: ['qr_code'] });
      const barcodes = await detector.detect(canvas);
      const uri = barcodes.map(b => b.rawValue).find(v => v.startsWith('otpauth://'));
      if (uri) return uri;
    } catch {}
  }
  if (typeof jsQR === 'function') {
    try {
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      const { data, width, height } = ctx.getImageData(0, 0, canvas.width, canvas.height);
      const result = jsQR(data, width, height);
      if (result?.data?.startsWith('otpauth://')) return result.data;
    } catch {}
  }
  return null;
}

async function decodeQrFromImg(img) {
  // Draw onto a canvas first so both BarcodeDetector and jsQR can consume it.
  // Canvas fallback: load a fresh copy so we're not racing the original element's
  // render state (e.g. data: URLs in fixed-position modals may have complete=true
  // but naturalWidth=0 until the browser decodes them).
  const drawAndScan = async (src) => {
    const fresh = new Image();
    await new Promise((res, rej) => { fresh.onload = res; fresh.onerror = rej; fresh.src = src; });
    const canvas = document.createElement('canvas');
    canvas.width = fresh.naturalWidth;
    canvas.height = fresh.naturalHeight;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(fresh, 0, 0);
    return scanCanvas(canvas);
  };

  // Direct element detection (BarcodeDetector only — jsQR needs a canvas)
  if ('BarcodeDetector' in window) {
    try {
      const detector = new BarcodeDetector({ formats: ['qr_code'] });
      const barcodes = await detector.detect(img);
      const uri = barcodes.map(b => b.rawValue).find(v => v.startsWith('otpauth://'));
      if (uri) return uri;
    } catch {}
  }

  // Canvas redraw (works for both BarcodeDetector and jsQR)
  try {
    const uri = await drawAndScan(img.src);
    if (uri) return uri;
  } catch {}

  // Same-origin fetch → canvas
  if (!img.src.startsWith('data:')) {
    try {
      const res  = await fetch(img.src);
      const blob = await res.blob();
      const url  = URL.createObjectURL(blob);
      try {
        const uri = await drawAndScan(url);
        if (uri) return uri;
      } finally {
        URL.revokeObjectURL(url);
      }
    } catch {}
  }

  // CORS fallback: route the fetch through the background service worker
  if (img.src.startsWith('http') && chrome.runtime?.id) {
    try {
      const resp = await chrome.runtime.sendMessage({ action: 'fetchImageBuffer', url: img.src });
      if (resp?.ok) {
        const url = URL.createObjectURL(new Blob([new Uint8Array(resp.data)]));
        try {
          const uri = await drawAndScan(url);
          if (uri) return uri;
        } finally {
          URL.revokeObjectURL(url);
        }
      }
    } catch {}
  }

  return null;
}

async function tryDecodeQrImages() {
  const hasDetector = 'BarcodeDetector' in window;
  const hasJsQR = typeof jsQR === 'function';
  if (!hasDetector && !hasJsQR) return null;

  // Pass 1: hint-filtered (fast path — covers images with qr/otp/mfa/etc in alt or src)
  const hintImgs = [...document.querySelectorAll('img')].filter(img => {
    const text = ((img.alt || '') + (img.src || '')).toLowerCase();
    return QR_HINTS.some(h => text.includes(h));
  });
  for (const img of hintImgs) {
    const uri = await decodeQrFromImg(img);
    if (uri) return uri;
  }

  // Pass 2: fallback — any visible, reasonably-sized image not already scanned
  const fallbackImgs = [...document.querySelectorAll('img')].filter(img => {
    if (hintImgs.includes(img)) return false;
    // Allow naturalWidth=0 (not yet decoded) — decodeQrFromImg loads a fresh copy.
    // Only exclude images that are loaded AND genuinely small (decorative).
    if (img.naturalWidth > 0 && (img.naturalWidth < 80 || img.naturalHeight < 80)) return false;
    if (img.offsetParent === null && !img.closest('dialog, [role="dialog"]')) return false;
    return true;
  });
  for (const img of fallbackImgs) {
    const uri = await decodeQrFromImg(img);
    if (uri) return uri;
  }

  // Pass 3: canvas elements (some sites render QR to canvas instead of <img>)
  for (const canvas of document.querySelectorAll('canvas')) {
    if (canvas.width < 80 || canvas.height < 80) continue;
    if (canvas.offsetParent === null && !canvas.closest('dialog, [role="dialog"]')) continue;
    try {
      const uri = await scanCanvas(canvas);
      if (uri) return uri;
    } catch {}
  }

  // Pass 4: inline SVG elements (e.g. Sentry uses qrcode.react which renders SVG directly)
  for (const svg of document.querySelectorAll('svg')) {
    if (svg.offsetParent === null && !svg.closest('dialog, [role="dialog"]')) continue;
    const rect = svg.getBoundingClientRect();
    if (rect.width < 80 || rect.height < 80) continue;
    try {
      const svgData = new XMLSerializer().serializeToString(svg);
      const blob = new Blob([svgData], { type: 'image/svg+xml' });
      const url = URL.createObjectURL(blob);
      const offscreen = new Image();
      try {
        await new Promise((res, rej) => { offscreen.onload = res; offscreen.onerror = rej; offscreen.src = url; });
      } finally {
        URL.revokeObjectURL(url);
      }
      // Render at an integer multiple of the viewBox so modules align exactly
      // to pixel boundaries — anti-aliased edges at fractional scale confuse decoders.
      const vbSize = Math.max(svg.viewBox?.baseVal?.width || 0, svg.viewBox?.baseVal?.height || 0);
      const scale = vbSize > 0 ? Math.max(1, Math.ceil(400 / vbSize)) : 1;
      const canvasSize = vbSize > 0 ? vbSize * scale : Math.max(Math.round(rect.width), 400);
      const canvas = document.createElement('canvas');
      canvas.width = canvasSize;
      canvas.height = canvasSize;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      // White background is required — SVG QR codes have no background rect, so
      // dark modules on a transparent canvas produce an all-dark result.
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, canvasSize, canvasSize);
      ctx.drawImage(offscreen, 0, 0, canvasSize, canvasSize);
      const uri = await scanCanvas(canvas);
      if (uri) return uri;
    } catch {}
  }

  return null;
}

async function findOtpAuthUri() {
  // Read the real attributes, not serialized HTML. Supabase puts the URI
  // in the QR image's alt, with issuer before secret: innerHTML escapes the
  // separator and used to truncate the URI before reaching the secret.
  for (const [selector, attr] of [['a[href^="otpauth://totp/"]', 'href'], ['img[alt^="otpauth://totp/"]', 'alt']]) {
    for (const el of document.querySelectorAll(selector)) {
      const uri = el.getAttribute(attr);
      if (parseOtpAuthUri(uri)) return uri;
    }
  }
  // Legacy markup that embeds the URI elsewhere. Decode HTML separators but
  // leave percent escapes intact; the URL parser decodes each component.
  for (const [match] of document.body.innerHTML.matchAll(/otpauth:\/\/totp\/[^"'\s<>#]+/g)) {
    const uri = match.replace(/&amp;/g, '&');
    if (parseOtpAuthUri(uri)) return uri;
  }
  return tryDecodeQrImages();
}

function guessIssuerFromPage() {
  const ogSite = document.querySelector('meta[property="og:site_name"]')?.content?.trim();
  if (ogSite) return ogSite;
  const appName = document.querySelector('meta[name="application-name"]')?.content?.trim();
  if (appName) return appName;
  const host = location.hostname.replace(/^(www\.|app\.)/, '');
  const name = host.split('.')[0];
  return name.charAt(0).toUpperCase() + name.slice(1);
}

const TWOFACTOR_HINTS = [
  'two-factor', '2fa', 'totp', 'authenticator', 'qr code',
  "can't scan", 'cannot scan', 'secret key', 'verification app',
  'authentication app', 'link the app', 'link your app',
];

function findPlainTextSecret() {
  // Only scan pages whose URL suggests a 2FA/security setup flow.
  // Uses word-boundary matching (URL separators) so that 'otp' in '/otpilot/' does NOT match.
  // Also checks location.hash so hash-router SPAs (#/two-factor/setup) are covered.
  const path = (location.pathname + location.search + location.hash).toLowerCase();
  const PATH_RE = /(?:^|[/\-_.=?&#])(?:2fa|mfa|otp|totp|two[-_](?:factor|step)|multi[-_]?factor|enroll(?:ment)?|authenticat(?:or|ion)|security)(?=[/\-_.=?&#]|$)/;
  if (!PATH_RE.test(path)) return null;

  const bodyText = (document.body.innerText || '').toLowerCase();
  if (!TWOFACTOR_HINTS.some(h => bodyText.includes(h))) return null;

  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  let node;
  while ((node = walker.nextNode())) {
    if (node.parentElement?.closest('code, pre, kbd, script, style')) continue;
    const raw = node.textContent.trim();
    if (!raw) continue;
    const compact = raw.replace(/\s/g, '').toUpperCase();
    if (
      compact.length >= 16 && compact.length <= 64 &&
      /^[A-Z2-7]+$/.test(compact) &&
      /[2-7]/.test(compact)
    ) {
      // Natural-language guard: on a 2FA settings page, prose like "Last used on
      // 22 June" collapses into a valid-looking base32 string. Real secrets are
      // shown contiguous or in uniform groups (e.g. "JBSW Y3DP EHPK"); reject
      // multi-word text whose space-separated chunks aren't all the same length.
      if (/\s/.test(raw)) {
        const parts = raw.split(/\s+/);
        if (!parts.every(p => p.length === parts[0].length)) continue;
      }
      // Reject if the secret is buried inside a larger paragraph — real secret
      // displays are standalone, not embedded in prose.
      const parentText = (node.parentElement?.innerText || '').replace(/\s/g, '');
      if (parentText.length > compact.length * 4) continue;
      return { secret: compact, name: guessIssuerFromPage(), email: '' };
    }
  }

  // Some sites (e.g. Sentry) show the secret inside an <input> value rather than a text node.
  for (const el of document.querySelectorAll('input[type="text"], input[readonly], input:not([type]), textarea')) {
    if (!el.offsetParent || el.disabled) continue;
    const raw = (el.value || '').trim();
    if (!raw) continue;
    const compact = raw.replace(/\s/g, '').toUpperCase();
    if (
      compact.length >= 16 && compact.length <= 64 &&
      /^[A-Z2-7]+$/.test(compact) &&
      /[2-7]/.test(compact)
    ) {
      return { secret: compact, name: guessIssuerFromPage(), email: '' };
    }
  }

  return null;
}

function parseOtpAuthUri(uri) {
  try {
    const url = new URL(uri);
    if (url.protocol !== 'otpauth:' || url.hostname !== 'totp') return null;
    const params = url.searchParams;
    const secret = params.get('secret');
    if (!secret) return null;
    const label = decodeURIComponent(url.pathname.slice(1));
    const colonIdx = label.indexOf(':');
    const issuer = params.get('issuer') || (colonIdx !== -1 ? label.slice(0, colonIdx) : label);
    const email = colonIdx !== -1 ? label.slice(colonIdx + 1) : '';
    return { name: issuer || label, secret, email };
  } catch { return null; }
}

const OVERLAY_HEADER = `
  <div style="display:flex;align-items:center;gap:8px;padding:10px 12px;background:var(--bg, #0f172a);border-bottom:1px solid var(--border, #1e3a5f);">
    <svg width="16" height="16" viewBox="0 0 128 128" xmlns="http://www.w3.org/2000/svg">
      <path d="M64 18 L98 33 V66 Q98 92 64 110 Q30 92 30 66 V33 Z" style="fill:var(--border, #1e3a5f)"/>
      <path d="M64 18 L98 33 V66 Q98 92 64 110 Q30 92 30 66 V33 Z" style="fill:none;stroke:var(--accent-2, #38bdf8)" stroke-width="4.5" stroke-linejoin="round"/>
      <circle cx="64" cy="68" r="20" style="fill:var(--bg, #0f172a);stroke:var(--accent-2, #38bdf8)" stroke-width="4"/>
      <line x1="64" y1="68" x2="57" y2="54" style="stroke:var(--accent-2, #38bdf8)" stroke-width="4" stroke-linecap="round"/>
      <line x1="64" y1="68" x2="78" y2="72" style="stroke:var(--accent-2, #38bdf8)" stroke-width="3" stroke-linecap="round"/>
      <circle cx="64" cy="68" r="3" style="fill:var(--accent-2, #38bdf8)"/>
    </svg>
    <span style="color:var(--ink-0, #f1f5f9);font-size:13px;font-weight:700;flex:1;">OTPilot</span>
    <button type="button" class="otpilot-overlay-close" style="background:none;border:none;color:var(--ink-5, #475569);cursor:pointer;font-size:14px;padding:0;line-height:1;">✕</button>
  </div>`;

function makeOverlay(id) {
  const el = document.createElement('div');
  el.id = id;
  themeUi(el);
  Object.assign(el.style, {
    position: 'fixed', top: '16px', right: '16px', zIndex: '2147483647',
    width: '260px', background: 'var(--surface, #1e293b)', border: '1px solid var(--border, #1e3a5f)',
    borderRadius: '10px', boxShadow: '0 4px 20px rgba(0,0,0,.5)',
    fontFamily: 'var(--font-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif)',
    overflow: 'hidden',
  });
  // Isolate the overlay from the host page's global handlers. Many sites close
  // their own modal on an outside pointerdown/click; without this, clicking an
  // OTPilot button bubbles to document and dismisses the page's 2FA modal — which
  // then rotates the secret (verified on Vercel, whose dismiss is bubble-phase).
  //
  // Limitation: this only stops BUBBLE-phase handlers. Libraries that register
  // their outside-click guard in the CAPTURE phase (e.g. Radix DismissableLayer:
  // document.addEventListener('pointerdown', h, { capture: true })) fire before
  // the event reaches this element, so the modal could still be dismissed there.
  // A capture-phase guard can't help without also swallowing our own buttons'
  // events; the robust fix for those sites would be hosting the overlay in an
  // iframe. Revisit if a Radix-style site is reported.
  for (const ev of ['pointerdown', 'mousedown', 'mouseup', 'click', 'touchstart', 'touchend']) {
    el.addEventListener(ev, e => e.stopPropagation());
  }
  return el;
}

// Ask the background SW to fetch + cache this site's favicon, passing the page's
// declared <link rel="icon"> as a same-domain hint (best-effort).
function requestSiteIcon(hostname) {
  if (!chrome.runtime?.id) return;
  let hint;
  try {
    const link = document.querySelector('link[rel~="icon"], link[rel="apple-touch-icon"], link[rel="shortcut icon"]');
    const href = link?.getAttribute('href');
    if (href) hint = new URL(href, location.href).href;
  } catch { /* ignore */ }
  const hints = hint ? { [hostname]: hint } : {};
  try { chrome.runtime.sendMessage({ action: 'resolveIcons', domains: [hostname], hints }); } catch { /* ignore */ }
}

// Offers to save a 2FA code found on this page, in OTPilot's frame
// (frameViews.js): added to one of the site's logins without a code, or as a
// new account. The logins are named only there.
let _suggest = null;
function showSuggestion(name, secret, email = '') {
  if (_suggest?.open) return;
  const handle = OtpFrame.open({
    // The secret stays here until the user's click asks for it.
    kind: 'suggest', id: 'otpilot-suggestion', width: 260, args: { name, email },
    onClose: dismissed => { if (dismissed) _dismissedSecrets.add(secret); },
    onDone: msg => {
      if (msg.act === 'secret') return { secret };
      if (msg.act !== 'added') return;
      _dismissedSecrets.add(secret);
      // Capture the site's icon now, passing the page's declared favicon as a hint.
      requestSiteIcon(location.hostname);
      showToast('Saved in OTPilot'); // the same whether it was there already
    },
  });
  handle.place({ top: '16px', right: '16px', left: 'auto', bottom: 'auto' });
  _suggest = handle;
}

// The accounts of the page's code field, in OTPilot's frame (frameViews.js):
// which they are stays there. `auto`: the one that may be filled on its own,
// locked for now.
let _codes = null;
// `field`: the code field it's for. `onAnswered`: the user filled from it or
// closed it.
function showCodesFrame({ auto = false, locked = false, field, onAnswered } = {}) {
  if (_codes?.open) return;
  const handle = OtpFrame.open({
    kind: 'codes', id: locked ? 'otpilot-lock' : 'otpilot-picker', width: 260, args: { auto },
    onClose: dismissed => { if (dismissed) onAnswered?.(); },
    onDone: async msg => {
      onAnswered?.();
      handle.close();
      if (!msg.ok) { showToast(msg.msg || 'OTPilot could not fill the code', false); return; }
      const res = await putCode(msg.code, msg, field);
      if (!res.ok) showToast(res.msg, false);
    },
  });
  handle.place({ top: '16px', right: '16px', left: 'auto', bottom: 'auto' });
  handle.answered = onAnswered;
  _codes = handle;
}

const _dismissedSecrets = new Set();

let _detectionInFlight = false;
let _debounceTimer     = null;

async function runDetection() {
  if (_detectionInFlight) return false;
  _detectionInFlight = true;
  try {
    const uri = await findOtpAuthUri();
    const parsed = (uri && parseOtpAuthUri(uri)) || findPlainTextSecret();
    if (!parsed) return false;

    const state = await vaultState();
    if (state === 'setup') return false; // no master password yet: nothing to save into
    if (_dismissedSecrets.has(parsed.secret)) return false;
    // Unlocked: skip a secret already saved for this site. Locked, secrets
    // can't be compared; the background skips a duplicate when it's added.
    const saved = await chrome.runtime.sendMessage({ action: 'vaultHasSecret', secret: parsed.secret }).catch(() => null);
    if (saved?.has) return false;
    showSuggestion(parsed.name, parsed.secret, parsed.email || '');
    return true;
  } finally {
    _detectionInFlight = false;
  }
}

(async function startDetection() {
  if (OTPILOT_SUBFRAME) return;
  let observer;
  let idleTimer;

  // Stop observing after 30s of *inactivity* (not 30s after page load), re-armed
  // on any DOM mutation or user interaction. This keeps detection alive through
  // slow flows — e.g. opening a 2FA modal a minute after landing on a settings
  // page — while still releasing the observer on genuinely idle pages.
  function stop() {
    observer?.disconnect();
    document.removeEventListener('pointerdown', armIdle, true);
    document.removeEventListener('keydown', armIdle, true);
  }
  function armIdle() {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(stop, 30_000);
  }

  function scheduleDetection() {
    clearTimeout(_debounceTimer);
    _debounceTimer = setTimeout(() => {
      if (!chrome.runtime?.id) { stop(); return; }
      runDetection();
    }, 300);
  }

  function onMutation(mutations) {
    armIdle();
    scheduleDetection();
    // If a newly-added img hasn't loaded yet, re-scan once it does
    for (const { addedNodes } of mutations) {
      for (const node of addedNodes) {
        if (node.nodeType !== 1) continue;
        const imgs = node.tagName === 'IMG' ? [node] : [...node.querySelectorAll('img')];
        for (const img of imgs) {
          if (!img.complete || img.naturalWidth === 0) {
            img.addEventListener('load', scheduleDetection, { once: true });
          }
        }
      }
    }
  }

  observer = new MutationObserver(onMutation);
  observer.observe(document.body, { childList: true, subtree: true });
  document.addEventListener('pointerdown', armIdle, true);
  document.addEventListener('keydown', armIdle, true);
  armIdle();

  await runDetection();
})();

// Auto-fill when an OTP input is present (page load or injected into a modal).
// Accounts are read from storage on every check so that accounts added after
// page load (e.g. via the suggestion overlay) are picked up immediately.
(async () => {
  if (OTPILOT_SUBFRAME) return;
  let _fillDebounce        = null;
  let _lastFilledInput     = null;
  const _answeredFields    = new WeakSet();
  let _lastEmailCode       = null; // the last emailed code put in a field
  let _emailSend           = null; // its claim and watch: { at, watch }
  let _emailPollTimer      = null;
  let _emailPollFor        = null;
  const _lastAutoSubmitAt  = {}; // hostname -> ms timestamp, see tryAutoFill

  function isEnrollmentPage() {
    // Suppress auto-fill on 2FA setup/enrollment pages. Requires PATH_RE to match
    // (same guard as findPlainTextSecret) so random pages with off-screen readonly
    // inputs containing base32-looking strings don't silently break auto-fill.
    const path = (location.pathname + location.search + location.hash).toLowerCase();
    const PATH_RE = /(?:^|[/\-_.=?&#])(?:2fa|mfa|otp|totp|two[-_](?:factor|step)|multi[-_]?factor|enroll(?:ment)?|authenticat(?:or|ion)|security)(?=[/\-_.=?&#]|$)/;
    if (!PATH_RE.test(path)) return false;
    return [...document.querySelectorAll(
      'input[type="text"], input[readonly], input:not([type]), textarea'
    )].some(el => {
      if (!el.offsetParent || el.disabled) return false;
      const v = (el.value || '').replace(/\s/g, '').toUpperCase();
      return v.length >= 16 && v.length <= 64 && /^[A-Z2-7]+$/.test(v) && /[2-7]/.test(v);
    });
  }

  // Requests an email OTP for `input` from the background SW and fills it (or
  // shows the banner when auto-fill is off). Returns true when a code was
  // handled (filled, or banner shown/suppressed), false when none was found yet.
  async function attemptEmailOtp(input) {
    if (!chrome.runtime?.id) return false;
    const tree = input.getRootNode(); // (before any wait: the field may go)
    const expectedLength = getExpectedOtpLength(input);
    const resp = await new Promise(r =>
      chrome.runtime.sendMessage({ action: 'getEmailOtp', expectedLength }, r)
    ).catch(() => null);
    const code = resp?.code ?? null;
    if (!code) return false;
    // The setting as it is now: the answer can take a while, and writing the
    // code into the page is up to what the user wants at this moment.
    const stored = await new Promise(r => chrome.storage.local.get('emailAutoFill', r));
    const emailAutoFill = stored.emailAutoFill ?? true;
    // Our own emailed code, written and sent by no one: a newer one is the
    // same attempt.
    if (emailAutoFill && _emailSend && !_emailSend.watch.sent() && codeTarget(input, tree, expectedLength) === _lastFilledInput) {
      _emailSend.watch.stop();
      await unclaim(_emailSend.at);
      _emailSend = null;
    }
    // Without a claim (sent already from this tab, or no answer) a code isn't
    // written on its own (it may send itself): it waits in OTPilot.
    const claim = emailAutoFill ? await claimSend() : {};
    if (claim.held) {
      chrome.runtime.sendMessage({ action: 'keepEmailCode', code }).catch(() => {});
      showToast('📧 Email code: open OTPilot to copy it');
      return true;
    }
    const unused = () => unclaim(claim.at);
    // (Checked right before filling: nothing is awaited from here on.)
    const target = codeTarget(input, tree, expectedLength);
    // Nowhere sure to put it: kept in OTPilot, never lost (a code is given
    // once). With auto-fill off, the banner below waits for a click instead.
    if (!target && emailAutoFill) {
      unused();
      chrome.runtime.sendMessage({ action: 'keepEmailCode', code }).catch(() => {});
      showToast('📧 Email code: open OTPilot to copy it');
      return true;
    }
    if (emailAutoFill) {
      // A newer code for the field already filled (sent again): only over
      // nothing or our own earlier one, else kept in the popup.
      if (target === _lastFilledInput) {
        const boxes = findSplitGroup(target);
        const held = (boxes.length > 1 ? boxes : [target]).map(i => i.value).join('');
        if (held && held !== _lastEmailCode) {
          unused();
          chrome.runtime.sendMessage({ action: 'keepEmailCode', code }).catch(() => {});
          showToast('📧 New email code: open OTPilot to copy it');
          return true;
        }
      }
      const why = notOurs(target);
      if (why) {
        leaveToUser(why, claim);
        chrome.runtime.sendMessage({ action: 'keepEmailCode', code }).catch(() => {});
        showToast('📧 Email code: open OTPilot to copy it');
        return true;
      }
      console.debug('[OTPilot] attemptEmailOtp: filling email OTP', code);
      _wrote = code;
      _lastFilledInput = target;
      _lastEmailCode = code;
      const watch = watchSend(tree);
      _emailSend = { at: claim.at, watch };
      typeCode(target, code, watch.lastDigit, watch.leaving);
      showToast('📧 Email code filled');
      sendCode({ input: target }, claim, watch, { never: true });
    } else {
      console.debug('[OTPilot] attemptEmailOtp: showing email OTP banner (auto-fill disabled)');
      chrome.runtime.sendMessage({ action: 'keepEmailCode', code }).catch(() => {});
      showEmailOtpBanner(code, target ?? input);
    }
    return true;
  }

  // Re-checks for an email OTP every 3s for up to 3 min (emails can take a
  // while; the background reads Gmail at most every 4s for every tab). Started
  // when we're on a passcode page but the code hasn't landed yet; stops on
  // success, when the input goes away unreplaced or there are several, or on
  // timeout (a hidden field only skips a round). Guards against stacking
  // multiple pollers.
  function startEmailOtpPoll(input) {
    if (_emailPollTimer && _emailPollFor === input) return;
    clearInterval(_emailPollTimer);
    _emailPollFor = input;
    const startedAt = Date.now();
    const length = getExpectedOtpLength(input);
    let field = input;
    let tree = field.getRootNode();
    const stop = () => { clearInterval(_emailPollTimer); _emailPollTimer = null; _emailPollFor = null; };
    _emailPollTimer = setInterval(async () => {
      if (!chrome.runtime?.id) { clearInterval(_emailPollTimer); _emailPollTimer = null; return; }
      if (Date.now() - startedAt > 180_000 || field === _lastFilledInput) { stop(); return; }
      if (!field.isConnected) {
        const next = codeTarget(field, tree, length);
        if (!next) { stop(); return; }
        field = _emailPollFor = next;
        tree = field.getRootNode();
      } else if (OtpDom.roots().length && findOTPInput() !== field) {
        if (_severalCodeFields) stop();
        return;
      } else if (field.offsetParent === null) return;
      const polled = field;
      if (await attemptEmailOtp(polled) && _emailPollFor === polled) stop();
    }, 3000);
  }

  async function tryAutoFill() {
    if (isEnrollmentPage()) return;

    const { accounts = [] } = await getVaultAccounts();
    const hostname = location.hostname.toLowerCase();
    const matching = codeAccounts(accounts);

    const input = findOTPInput();
    if (!input) {
      console.debug('[OTPilot] tryAutoFill: no OTP input found on page');
      return;
    }

    // (The field just filled, still on screen, isn't "asking again".)
    const asked = input !== _lastFilledInput && await codeStillAsked();

    // Email OTP fallback: if no TOTP account matches, ask the background for an
    // emailed code (Gmail's feed for this site, or an open webmail tab).
    if (matching.length === 0) {
      console.debug('[OTPilot] tryAutoFill: no matching TOTP account — trying email OTP');
      const handled = await attemptEmailOtp(input);
      if (!handled) {
        // The code often hasn't arrived yet when the passcode page shows up.
        // The page DOM is static, so
        // the MutationObserver won't re-trigger us; poll for the code instead.
        console.debug('[OTPilot] tryAutoFill: email OTP not found yet — polling for the code');
        startEmailOtpPoll(input);
      }
      return;
    }

    // 2FA codes turned off in Settings: filled from the popup only. Over
    // plain http (not this machine) no code is given.
    if (!window.isSecureContext || !(await autoPrefs()).codes) return;

    const auto = autoAccount(matching);
    if (auto) {
      if (asked || input === _lastFilledInput) return;
      // Belt-and-suspenders against a fill/submit loop: some sites re-render
      // the whole form (a fresh DOM node) after a rejected submit, which
      // would otherwise dodge the identity check above and fire again on
      // every mutation. Once we've auto-filled (and possibly auto-submitted)
      // for a host, don't do it again for a minute — the code is already
      // sitting in the field either way, so if it didn't go through on its
      // own the user just clicks/Enters it themselves instead of us retrying
      // in the background.
      const now = Date.now();
      if (now - (_lastAutoSubmitAt[hostname] || 0) < 60_000) return;
      _lastFilledInput = input;
      _lastAutoSubmitAt[hostname] = now;
      if (await isSessionLocked()) { showCodesFrame({ auto: true, locked: true, field: codeFieldNow() }); return; }
      fillAndSubmit(auto._id, 'auto');
    } else {
      // Several accounts, or one only offered here: filled on a click. A field
      // already answered (filled or closed) isn't asked about again; another
      // one (the page's next step) is.
      if (!matching.length || _codes?.open || _answeredFields.has(input)) return;
      const locked = await isSessionLocked();
      showCodesFrame({ locked, field: codeFieldNow(), onAnswered: () => _answeredFields.add(input) });
    }
  }


  function scheduleFill() {
    clearTimeout(_fillDebounce);
    _fillDebounce = setTimeout(() => {
      if (!chrome.runtime?.id) { fillObserver.disconnect(); return; }
      tryAutoFill();
    }, 300);
  }

  // The user did something with a send idle: it's removed, and the page's
  // code field looked at again, filled only if empty. Typing in it, or a
  // button of its form, is them sending: nothing is filled, and what the site
  // asks for next is held like after a send of OTPilot's.
  _onGesture = async (e, target) => {
    const field = findOTPInput();
    const boxes = field ? findSplitGroup(field) : [];
    const fields = boxes.length > 1 ? boxes : field ? [field] : [];
    const typing = e.type === 'keydown' && fields.includes(target);
    const button = target?.closest?.('button, input[type="submit"], input[type="button"], [role="button"]');
    const submitting = !!button && !!field && (field.form ? button.form === field.form || field.form.contains(button)
      : !!boxContainer(field)?.contains(button)) && (e.type === 'pointerdown' || e.key === 'Enter' || e.key === ' ');
    const theirs = typing || submitting;
    await codeSendMsg('gesture', { theirs });
    _sentHere = 0;
    _saidAsked = theirs; // (on their own page there's nothing to say)
    if (theirs) followSend();
    const hostname = location.hostname.toLowerCase();
    if (theirs || fields.some(f => f.value)) {
      _lastFilledInput = field;
      _lastAutoSubmitAt[hostname] = Date.now();
      return;
    }
    _lastFilledInput = null;
    delete _lastAutoSubmitAt[hostname];
    _askedAt = Date.now(); // what they typed before this click is past
    scheduleFill();
  };
  // The user had OTPilot fill a password here (forms.js): a new attempt, so
  // what this page held of an earlier send goes too.
  globalThis.__otpilotNewAttempt = () => {
    _sentHere = 0;
    _saidAsked = false;
    _lastFilledInput = null;
    delete _lastAutoSubmitAt[location.hostname.toLowerCase()];
  };
  if (document.readyState === 'complete') afterLoad();
  else window.addEventListener('load', () => afterLoad(), { once: true });
  await new Promise(r => setTimeout(r, 400));
  await tryAutoFill();

  const fillObserver = OtpDom.observe(scheduleFill, { childList: true, subtree: true }, document.body);
  // Disconnect after 5 minutes to avoid indefinite storage polling on high-churn SPAs.
  setTimeout(() => fillObserver.disconnect(), 300_000);
})();
