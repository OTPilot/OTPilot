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

function matchesPattern(pattern, hostname) {
  // Strip protocol and path, just match hostname portion
  const host = pattern.trim().replace(/^https?:\/\//, '').split('/')[0].replace(/:\d+$/, '').toLowerCase();
  if (!host) return false;
  if (host.startsWith('*.')) {
    const base = host.slice(2);
    return hostname === base || hostname.endsWith('.' + base);
  }
  // A bare domain also matches its subdomains — and vice-versa. 2FA/login pages
  // frequently live on a deeper host than where the account was saved (e.g. the
  // account is saved as namecheap.com or www.namecheap.com but the OTP page is
  // ap.www.namecheap.com). Both directions of the subdomain relation match. This
  // is safe because auto-fill still requires an actual OTP input on the page.
  return hostname === host
    || hostname.endsWith('.' + host)
    || host.endsWith('.' + hostname);
}

function accountMatchesHostname(acc, hostname) {
  const patterns = (acc.urls || '').split('\n').map(s => s.trim()).filter(Boolean);
  return patterns.some(p => matchesPattern(p, hostname));
}

function findAccount(accounts, hostname) {
  return accounts.find(acc => accountMatchesHostname(acc, hostname)) || null;
}

// Only accounts that hold a 2FA code can fill one: a password-only login of
// the site is left out. Unlocked accounts carry `secret`; the locked index
// says `hasTotp` (an index from before it did counts as yes).
const hasTotpCode = acc => (acc.secret !== undefined ? !!acc.secret : acc.hasTotp !== false);

function findAllMatchingAccounts(accounts, hostname) {
  return accounts.filter(acc => hasTotpCode(acc) && accountMatchesHostname(acc, hostname));
}

// Accounts come from the background worker, which holds the vault key.
// Unlocked: the decrypted list. Locked: only { name, urls, autofill } per
// account (the plaintext index), enough to say "Unlock to auto-fill <name>".
async function getVaultAccounts() {
  try {
    const res = await chrome.runtime.sendMessage({ action: 'vaultAccounts' });
    if (res) return res;
  } catch { /* extension reloaded or worker unavailable */ }
  return { locked: true, activeIndex: 0, accounts: [] };
}

async function getActiveAccount(overrideIndex) {
  const { accounts: accs, activeIndex } = await getVaultAccounts();
  // 1. Try URL-based match first
  const byUrlIdx = accs.findIndex(acc => hasTotpCode(acc) && accountMatchesHostname(acc, location.hostname.toLowerCase()));
  if (byUrlIdx !== -1) return { acc: accs[byUrlIdx], idx: byUrlIdx };
  // 2. Fall back to the account selected in the popup (or override from message)
  const idx = overrideIndex ?? activeIndex ?? 0;
  return { acc: accs[idx] || null, idx };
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
function findSplitGroup(input) {
  const container = input.closest('form, [role="group"], [role="dialog"]')
    ?? input.parentElement?.parentElement?.parentElement
    ?? (input.getRootNode() === document ? null : input.getRootNode());
  return container
    ? [...container.querySelectorAll('input[autocomplete="one-time-code"]')]
        .filter(el => el.offsetParent !== null && !el.disabled && !el.readOnly)
    : [];
}

// How many digits the page's OTP field expects, or null if it doesn't say.
// Used to look for a code of exactly that length in the email (4→4, 6→6, 8→8).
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

function showEmailOtpBanner(code, input, onClose) {
  if (document.getElementById('otpilot-email-banner')) return;
  const tree = input.getRootNode();
  const length = getExpectedOtpLength(input);

  // Run onClose at most once, however the banner is dismissed (Fill / ✕ / timeout),
  // so the caller can avoid re-showing it for the same input.
  let _closed = false;
  const dismiss = () => { if (!_closed) { _closed = true; onClose?.(); } };

  const banner = document.createElement('div');
  banner.id = 'otpilot-email-banner';
  themeUi(banner);
  Object.assign(banner.style, {
    position: 'fixed', top: '20px', left: '50%', transform: 'translateX(-50%)',
    zIndex: '2147483647', display: 'flex', alignItems: 'center', gap: '10px',
    padding: '10px 14px',
    background: 'var(--surface, #1e293b)',
    border: '1px solid var(--surface-2, #334155)',
    borderLeft: '3px solid var(--accent-2, #38bdf8)',
    borderRadius: '8px',
    boxShadow: '0 4px 20px rgba(0,0,0,.4)',
    fontFamily: 'var(--font-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif)',
    fontSize: '13px', color: 'var(--ink-1, #e2e8f0)',
    maxWidth: '320px',
  });

  const label = document.createElement('span');
  label.textContent = `📧 Email code: ${code}`;

  const btn = document.createElement('button');
  btn.textContent = 'Fill';
  Object.assign(btn.style, {
    padding: '4px 10px', background: 'var(--accent-2, #38bdf8)', color: 'var(--bg, #0f172a)',
    border: 'none', borderRadius: '5px', fontSize: '12px',
    fontWeight: '700', cursor: 'pointer', flexShrink: '0',
  });
  btn.addEventListener('click', () => {
    const target = codeTarget(input, tree, length);
    if (!target) { showToast(notFilled(), false); return; } // the code stays on screen
    fillInputValue(target, code);
    dismiss();
    banner.remove();
  });

  const close = document.createElement('button');
  close.textContent = '✕';
  Object.assign(close.style, {
    background: 'none', border: 'none', color: 'var(--ink-4, #64748b)',
    fontSize: '13px', cursor: 'pointer', padding: '0 2px', flexShrink: '0',
  });
  close.addEventListener('click', () => { dismiss(); banner.remove(); });

  banner.append(label, btn, close);
  document.body.appendChild(banner);
  setTimeout(() => { dismiss(); banner.remove(); }, 30000);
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

async function fillOTP(accountIndexHint) {
  const { acc, idx } = await getActiveAccount(accountIndexHint);
  if (!acc)         return { ok: false, msg: 'No account configured for this URL' };
  if (!acc.secret)  return { ok: false, msg: `No secret set for "${acc.name}"` };

  const input = findOTPInput();
  if (!input) return { ok: false, msg: 'No OTP field found on this page' };

  let code;
  try { code = await generateTOTP(acc.secret); }
  catch (e) { return { ok: false, msg: 'Invalid secret: ' + e.message }; }
  if (!stillTheCodeField(input)) return { ok: false, msg: notFilled() };

  fillInputValue(input, code);

  return { ok: true, code, input, acc, idx };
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
// match the key format background.js writes in recordAutoSubmitFailure.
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

// A single apparent failure isn't enough to permanently disable auto-submit
// — a slow-but-successful flow (async validation, delayed redirect) can
// look identical to a rejected click for one check, so this needs two
// separate strikes before flagging the host. The increment-and-maybe-flag
// itself has to be a single atomic step, though — two tabs on the same
// hostname could otherwise both read the same strike count and race the
// write, losing one observed failure — so it's delegated to the background
// service worker (one shared JS context for every tab) instead of touching
// chrome.storage directly here.
async function recordAutoSubmitFailure(hostname) {
  const resp = await new Promise(r =>
    chrome.runtime.sendMessage({ action: 'recordAutoSubmitFailure', hostname }, r)
  ).catch(() => null);
  if (resp?.flagged) {
    showToast("Auto-submit didn't go through here — press Enter to continue. Won't try again on this site.", false);
  }
}

// Give the auto-click a few seconds to take effect, then check whether it
// actually looks like it worked. Re-scans for an OTP-looking field from
// scratch (findOTPInput()) rather than checking the original element's
// identity — a rejected submit often makes the site re-render the whole form
// (a new DOM node with the same "enter your code" field), which would
// otherwise look identical to the field having been successfully dismissed.
function watchAutoSubmit(hostname) {
  const startUrl = location.href;
  setTimeout(() => {
    if (!chrome.runtime?.id) return;
    if (location.href !== startUrl) return; // navigated — looks like it worked
    if (!findOTPInput()) return;            // no OTP field left on the page — looks like it worked
    recordAutoSubmitFailure(hostname);
  }, 5000);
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

// Guards against submitting the same form twice — several queued save-URL
// prompts on one page can all end up deferring a submit of the same form,
// and their onResolve callbacks now fire together once the whole chain
// settles (see showSaveUrlOverlay).
const _autoSubmittedForms = new WeakSet();

const pressEnterToast = code => `OTP filled: ${code} — press Enter to continue`;

// A code form sent a moment ago and still on screen (a slow server) isn't
// sent again by another fill (a second Fill Page, a second click in the
// picker). Later it is, so a rejected code can be tried again.
const CODE_SEND_PENDING_MS = 10_000;
const _codeSentAt = new WeakMap(); // form → when
const claimCodeSend = form => {
  if (Date.now() - (_codeSentAt.get(form) ?? -Infinity) < CODE_SEND_PENDING_MS) return false;
  _codeSentAt.set(form, Date.now());
  return true;
};

async function fillAndSubmit(accountIndexHint, fromPopup = false) {
  const result = await fillOTP(accountIndexHint);
  if (result.ok) {
    const hostname = location.hostname.toLowerCase();
    // The login's "Sign in automatically" turned off, or the site rejects
    // the synthetic click (isNoAutoSubmitHost): the user submits.
    const noAutoSubmit = !(await shouldAutoSubmit(hostname, result.acc));
    showToast(noAutoSubmit ? pressEnterToast(result.code) : 'OTP filled: ' + result.code);

    // This account only filled via the popup's manual selection (not a URL
    // match, otherwise fillOTP would never have needed the index hint) — offer
    // to remember the site so it auto-fills here next time.
    const offerSaveUrl = fromPopup && !accountMatchesHostname(result.acc, hostname);

    const form = result.input.closest('form');
    const submit = () => {
      if (!form) return;
      // Already sent: the user presses Enter if it has to go again.
      if (_autoSubmittedForms.has(form) || !claimCodeSend(form)) {
        showToast(pressEnterToast(result.code));
        return;
      }
      _autoSubmittedForms.add(form);
      const submitBtn = findSubmitButton(form);
      if (submitBtn) submitBtn.click();
      else form.submit();
      watchAutoSubmit(hostname);
    };

    if (noAutoSubmit) {
      // Leave the final submit to the user's real click/Enter — see isNoAutoSubmitHost.
    } else if (offerSaveUrl) {
      // A plain auto-submit fires in 600ms — a login page that navigates on
      // submit would take the save-URL prompt with it before a person could
      // read or act on it. Hold the submit until the prompt actually
      // resolves (Save, Not now, or its own timeout) instead of guessing at
      // a fixed delay that may still be too short for a slower reader.
      showSaveUrlOverlay(result.acc, result.idx, hostname, () => setTimeout(submit, 600));
    } else if (form) {
      setTimeout(submit, 600);
    }
  } else if (fromPopup) {
    showToast(result.msg, false);
  }
  return result;
}

async function fillOTPWithAccount(acc) {
  if (!acc.secret) return { ok: false, msg: `No secret set for "${acc.name}"` };
  const input = findOTPInput();
  if (!input) return { ok: false, msg: 'No OTP field found on this page' };
  let code;
  try { code = await generateTOTP(acc.secret); }
  catch (e) { return { ok: false, msg: 'Invalid secret: ' + e.message }; }
  if (!stillTheCodeField(input)) return { ok: false, msg: notFilled() };
  fillInputValue(input, code);
  // Filling a code counts as activity for the vault's inactivity auto-lock.
  try { chrome.runtime.sendMessage({ action: 'vaultTouch' }, () => void chrome.runtime.lastError); } catch {}
  return { ok: true, code, input };
}

async function fillAndSubmitWithAccount(acc) {
  const result = await fillOTPWithAccount(acc);
  if (result.ok) {
    const hostname = location.hostname.toLowerCase();
    const noAutoSubmit = !(await shouldAutoSubmit(hostname, acc));
    const form = result.input.closest('form');
    const submits = !!form && !noAutoSubmit && claimCodeSend(form);
    showToast(noAutoSubmit || (form && !submits) ? pressEnterToast(result.code) : 'OTP filled: ' + result.code);
    if (submits) {
      setTimeout(() => {
        const submitBtn = findSubmitButton(form);
        if (submitBtn) submitBtn.click(); else form.submit();
        watchAutoSubmit(hostname);
      }, 600);
    }
  }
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
  if (OTPILOT_SUBFRAME) return;
  // From the popup, a login shared with the user (not in the page's own
  // account list): its code, filled like an own account's.
  if (msg.action === 'fillWith') {
    isSessionLocked().then(locked => {
      if (locked) { reply({ ok: false, msg: 'OTPilot is locked' }); return; }
      if (!msg.account?.secret) { reply({ ok: false, msg: 'No 2FA code saved for this account' }); return; }
      const refusal = codeFieldRefusal();
      if (refusal) { reply(refusal); return; }
      fillAndSubmitWithAccount({ name: String(msg.account.name || ''), secret: String(msg.account.secret), autoLogin: msg.account.autoLogin !== false })
        .then(r => reply({ ok: r.ok, code: r.code, msg: r.msg }));
    });
    return true;
  }
  if (msg.action === 'fill') {
    isSessionLocked().then(locked => {
      if (locked) { reply({ ok: false, msg: 'OTPilot is locked' }); return; }
      const refusal = codeFieldRefusal();
      if (refusal) { reply(refusal); return; }
      fillAndSubmit(msg.accountIndex, true).then(r => reply(r));
    });
    return true;
  }
});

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
  const others = ['otpilot-lock', 'otpilot-login-fill', 'otpilot-suggestion', 'otpilot-save-url', 'otpilot-code-reveal']
    .map(id => document.getElementById(id)).filter(Boolean);
  if (others.length) el.style.top = `${Math.max(...others.map(o => o.getBoundingClientRect().bottom)) + 8}px`;
  document.body.appendChild(el);
  el.querySelector('.otpilot-overlay-close').onclick = () => el.remove();
  el.querySelector('.otpilot-agents-review').addEventListener('click', e => {
    if (!e.isTrusted || !chrome.runtime?.id) return;
    chrome.runtime.sendMessage({ action: 'agentsReview', activity }).catch(() => {});
    el.remove();
  });
}

function showLockOverlay(accountName, onUnlock, onDismiss) {
  if (document.getElementById('otpilot-lock')) return;

  const el = document.createElement('div');
  el.id = 'otpilot-lock';
  themeUi(el);
  Object.assign(el.style, {
    position: 'fixed', top: '16px', right: '16px', zIndex: '2147483647',
    width: '260px', background: 'var(--surface, #1e293b)', border: '1px solid var(--border, #1e3a5f)',
    borderRadius: '10px', boxShadow: '0 4px 20px rgba(0,0,0,.5)',
    fontFamily: 'var(--font-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif)',
    overflow: 'hidden',
  });

  el.innerHTML = OVERLAY_HEADER;
  document.body.appendChild(el);

  let stopListening = () => {};
  const close = () => { stopListening(); el.remove(); onDismiss?.(); };
  el.querySelector('.otpilot-overlay-close').onclick = close;

  const defaultOnUnlock = () => { el.remove(); fillAndSubmit(undefined, false); };
  stopListening = mountUnlockFrame(el, { name: accountName, action: 'Unlock' }, onUnlock || defaultOnUnlock, close);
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

// The master password is typed into an extension-origin iframe (unlock.html),
// never into the host page's DOM, where the page's own scripts could read it.
// The frame's "unlocked" message is only a hint: the page can post the same
// message, so the real lock state is re-checked with the background first.
// Returns a function that stops listening.
function mountUnlockFrame(container, { name, intro, action }, onUnlocked, onDismiss) {
  const frame = document.createElement('iframe');
  const query = new URLSearchParams({ name, action, ...(intro ? { intro } : {}) });
  frame.src = `${chrome.runtime.getURL('unlock.html')}?${query}`;
  frame.title = 'Unlock OTPilot';
  Object.assign(frame.style, { display: 'block', width: '100%', height: '148px', border: '0' });
  container.appendChild(frame);

  // Only the extension's own unlock page counts: the page owns the <iframe>
  // and can navigate it to its own content (which then is the frame's
  // contentWindow too), e.g. once the vault was unlocked elsewhere. unlock.js
  // only says "unlocked" after the user unlocked in it.
  // (With use_dynamic_url the frame's URL carries a per-session id; its
  // document's origin is the extension's.)
  const origins = new Set([new URL(frame.src).origin, `chrome-extension://${chrome.runtime.id}`]);
  const onMessage = async e => {
    if (e.source !== frame.contentWindow || !origins.has(e.origin) || e.data?.source !== 'otpilot-unlock') return;
    if (e.data.result === 'dismissed') { stop(); onDismiss(); return; }
    if (e.data.result === 'unlocked' && !(await isSessionLocked())) { stop(); onUnlocked(); }
  };
  const stop = () => window.removeEventListener('message', onMessage);
  window.addEventListener('message', onMessage);
  return stop;
}

function showCodeRevealOverlay(name, code) {
  if (document.getElementById('otpilot-code-reveal')) return;
  const el = makeOverlay('otpilot-code-reveal');
  const safeName = name.replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const formatted = code.slice(0, 3) + ' ' + code.slice(3);
  el.innerHTML = `${OVERLAY_HEADER}
    <div style="padding:12px 14px;">
      <div style="color:var(--ink-3, #94a3b8);font-size:11px;margin-bottom:6px;">${safeName} added — copy your code:</div>
      <div style="display:flex;align-items:center;gap:8px;">
        <span class="otpilot-reveal-code" style="flex:1;font-size:22px;font-weight:700;letter-spacing:3px;color:var(--ink-0, #f1f5f9);font-family:monospace;">${formatted}</span>
        <button class="otpilot-copy-code" style="padding:6px 12px;background:var(--accent, #0ea5e9);border:none;border-radius:6px;color:var(--on-accent, #fff);font-size:12px;font-weight:600;cursor:pointer;">Copy</button>
      </div>
    </div>`;
  document.body.appendChild(el);
  const close = () => el.remove();
  el.querySelector('.otpilot-overlay-close').onclick = close;
  el.querySelector('.otpilot-copy-code').onclick = async () => {
    try {
      await navigator.clipboard.writeText(code);
      const btn = el.querySelector('.otpilot-copy-code');
      btn.textContent = 'Copied!';
      setTimeout(close, 1200);
    } catch { close(); }
  };
  setTimeout(close, 15_000);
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

// Offers to save a 2FA code found on this page. When the site already has
// logins without a code (saved for this host, a parent or a subdomain), the
// code is offered to one of them first ("Add to <login>"), with "Save as new"
// as the alternative — instead of always creating a second account.
function showSuggestionOverlay(name, secret, email = '', locked = false) {
  if (document.getElementById('otpilot-suggestion')) return;

  const el = makeOverlay('otpilot-suggestion');
  const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const btn = (cls, label, primary) => `<button class="${cls}" style="${primary ? 'flex:1;' : ''}padding:7px 10px;${primary
    ? 'background:var(--accent, #0ea5e9);border:none;color:var(--on-accent, #fff);font-weight:600;'
    : 'background:transparent;border:1px solid var(--surface-2, #334155);color:var(--ink-4, #64748b);'}border-radius:6px;font-size:12px;cursor:pointer;">${label}</button>`;

  el.innerHTML = `${OVERLAY_HEADER}<div class="otpilot-suggest-body" style="padding:12px 14px;"></div>`;
  const body = el.querySelector('.otpilot-suggest-body');
  document.body.appendChild(el);

  let stopListening = () => {};
  const close = () => { stopListening(); _dismissedSecrets.add(secret); el.remove(); };
  el.querySelector('.otpilot-overlay-close').onclick = close;

  async function candidates() {
    try { return (await chrome.runtime.sendMessage({ action: 'vaultAttachCandidates', email }))?.logins || []; } catch { return []; }
  }

  async function addAccount(attachTo) {
    const res = await chrome.runtime.sendMessage({
      action: 'vaultAddAccount',
      account: { name, secret, urls: location.hostname, autofill: true, email, domain: location.hostname },
      ...(attachTo ? { attachTo } : {}),
    }).catch(() => null);
    if (!res?.ok) { showToast('Could not save — unlock OTPilot and try again', false); return; }
    _dismissedSecrets.add(secret);
    // Capture the site's icon now, passing the page's declared favicon as a hint.
    requestSiteIcon(location.hostname);
    el.remove();
    const shown = res.attached ? (res.name || name) : name;
    let code = '';
    try { code = await generateTOTP(secret); } catch {}
    if (code) {
      showCodeRevealOverlay(shown, code);
    } else {
      showToast(res.attached ? `2FA code added to ${shown}` : `${shown} added to OTPilot`);
    }
  }

  function showNew() {
    body.innerHTML = `<div style="color:var(--ink-2, #cbd5e1);font-size:12px;margin-bottom:10px;">
        Save <strong style="color:var(--ink-0, #f1f5f9);">${esc(name)}</strong> to OTPilot?</div>
      <div style="display:flex;gap:8px;">${btn('otpilot-primary', 'Add account', true)}${btn('otpilot-secondary', 'Not now')}</div>`;
    body.querySelector('.otpilot-primary').onclick = () => addAccount();
    body.querySelector('.otpilot-secondary').onclick = close;
  }

  function showAttach(list) {
    const one = list.length === 1 ? list[0] : null;
    const label = c => (c.username ? `${c.name || location.hostname} — ${c.username}` : (c.name || location.hostname));
    body.innerHTML = `<div style="color:var(--ink-2, #cbd5e1);font-size:12px;margin-bottom:8px;">
        Add this 2FA code to ${one ? `<strong style="color:var(--ink-0, #f1f5f9);">${esc(label(one))}</strong>` : 'one of your logins for this site'}?</div>
      ${one ? '' : `<select class="otpilot-attach-target" style="width:100%;margin:0 0 10px;padding:6px 8px;border-radius:7px;font:inherit;font-size:12px;background:var(--bg, #0f172a);color:var(--ink-0, #f1f5f9);border:1px solid var(--border, #1e3a5f);">
        ${list.map(c => `<option value="${esc(c.id)}">${esc(label(c))}</option>`).join('')}</select>`}
      <div style="display:flex;gap:6px;flex-wrap:wrap;">${btn('otpilot-primary otpilot-attach', 'Add to login', true)}${btn('otpilot-save-new', 'Save as new')}${btn('otpilot-secondary', 'Not now')}</div>`;
    const target = () => one?.id || body.querySelector('.otpilot-attach-target').value;
    body.querySelector('.otpilot-attach').onclick = () => addAccount(target());
    body.querySelector('.otpilot-save-new').onclick = () => addAccount();
    body.querySelector('.otpilot-secondary').onclick = close;
  }

  if (locked) {
    // After unlocking: a login to add the code to is offered first; with
    // none, the code is saved as a new account right away (as before).
    stopListening = mountUnlockFrame(body, { name, intro: 'Unlock to save ', action: 'Unlock & Add' }, async () => {
      const list = await candidates();
      if (list.length) showAttach(list); else addAccount();
    }, close);
  } else {
    // Which question to ask is known before any button shows.
    candidates().then(list => { if (el.isConnected) { if (list.length) showAttach(list); else showNew(); } });
  }
}

const _dismissedUrlPrompts = new Set();

// Shown after a manual "Fill Page" that only worked because the user picked
// the account by hand (no URL on the account matched this site) — imported
// accounts (e.g. from Google Authenticator) start out this way since the
// source never provides a site URL. Offer to save it so auto-fill picks the
// right account here on its own next time.
// `onResolve` fires once the whole save-URL flow for this page is done —
// not just this one prompt — so callers can safely do something the prompt
// shouldn't be raced off the page by, like an auto-submit that would
// navigate away. Only one prompt is shown at a time; a second manual fill
// (a different account) while one is already up queues rather than being
// treated as resolved, and *its* resolution is what actually matters: an
// earlier fill's onResolve firing the moment its own prompt closes would let
// its deferred submit navigate away while a later queued prompt is still
// up. So every onResolve in the chain fires together, only once nothing is
// showing or queued anymore.
let _saveUrlShowing = false;
const _saveUrlQueue = [];
let _saveUrlChainResolvers = [];

function saveUrlChainSettle() {
  if (_saveUrlShowing || _saveUrlQueue.length > 0) return;
  const resolvers = _saveUrlChainResolvers;
  _saveUrlChainResolvers = [];
  resolvers.forEach(fn => fn?.());
}

function showSaveUrlOverlay(acc, idx, hostname, onResolve) {
  if (onResolve) _saveUrlChainResolvers.push(onResolve);

  // Keyed by the account's content, not its array index — an index-based key
  // would let a reordered-in account inherit a dismissal that was never
  // actually shown for it (see matchesFully below for the same reasoning).
  const dismissKey = [acc.secret, acc.name, acc.urls, acc.email, hostname].join('|');
  if (_dismissedUrlPrompts.has(dismissKey)) { saveUrlChainSettle(); return; }

  if (_saveUrlShowing) {
    _saveUrlQueue.push({ acc, idx, hostname });
    return;
  }
  _saveUrlShowing = true;

  const el = makeOverlay('otpilot-save-url');
  const safeName = acc.name.replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const safeHost = hostname.replace(/</g, '&lt;').replace(/>/g, '&gt;');

  el.innerHTML = `${OVERLAY_HEADER}
    <div style="padding:12px 14px;">
      <div style="color:var(--ink-2, #cbd5e1);font-size:12px;margin-bottom:10px;">
        Save <strong style="color:var(--ink-0, #f1f5f9);">${safeHost}</strong> to <strong style="color:var(--ink-0, #f1f5f9);">${safeName}</strong>? It'll auto-fill here next time.
      </div>
      <div style="display:flex;gap:8px;">
        <button class="otpilot-primary" style="flex:1;padding:7px;background:var(--accent, #0ea5e9);border:none;border-radius:6px;color:var(--on-accent, #fff);font-size:12px;font-weight:600;cursor:pointer;">Save</button>
        <button class="otpilot-secondary" style="padding:7px 10px;background:transparent;border:1px solid var(--surface-2, #334155);border-radius:6px;color:var(--ink-4, #64748b);font-size:12px;cursor:pointer;">Not now</button>
      </div>
    </div>`;

  document.body.appendChild(el);
  let resolved = false;
  const close = () => {
    el.remove();
    if (resolved) return;
    resolved = true;
    _saveUrlShowing = false;
    const next = _saveUrlQueue.shift();
    // Advancing to the next queued prompt (if any) re-enters this function
    // without a new onResolve — it was already collected into the chain
    // above. Only once nothing is showing or queued does the chain settle.
    if (next) showSaveUrlOverlay(next.acc, next.idx, next.hostname);
    else saveUrlChainSettle();
  };

  el.querySelector('.otpilot-overlay-close').onclick = close;
  el.querySelector('.otpilot-secondary').onclick = () => { _dismissedUrlPrompts.add(dismissKey); close(); };
  el.querySelector('.otpilot-primary').onclick = async () => {
    // The background updates the account only if it still matches what this
    // prompt was showing; if it changed or disappeared meanwhile, nothing is
    // written rather than guessing (two accounts can share a secret).
    const existing = (acc.urls || '').trim();
    const res = await chrome.runtime.sendMessage({
      action: 'vaultUpdateAccount',
      id: acc._id,
      expected: { name: acc.name, secret: acc.secret, urls: acc.urls, email: acc.email },
      patch: { urls: existing ? existing + '\n' + hostname : hostname, domain: hostname },
    }).catch(() => null);
    const saved = !!res?.ok;
    if (saved) {
      requestSiteIcon(hostname);
      showToast(`Saved — ${acc.name} will auto-fill here next time`);
    } else {
      showToast('Could not save site — account changed', false);
    }
    _dismissedUrlPrompts.add(dismissKey);
    close();
  };

  setTimeout(close, 20_000);
}

function showAccountPickerOverlay(matchingAccounts, onClose) {
  if (document.getElementById('otpilot-picker')) return;

  const el = makeOverlay('otpilot-picker');
  const close = () => { el.remove(); onClose?.(); };

  const rows = matchingAccounts.map(acc => {
    const safeName  = acc.name.replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const safeEmail = (acc.email || '').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const emailHtml = safeEmail
      ? `<span style="display:block;color:var(--ink-4, #64748b);font-size:10px;margin-top:1px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${safeEmail}</span>`
      : '';
    return `
      <div class="otpilot-picker-row" style="display:flex;align-items:center;gap:8px;
           padding:8px 14px;border-bottom:1px solid var(--border, #1e3a5f);">
        <div style="flex:1;min-width:0;">
          <span style="display:block;color:var(--ink-1, #e2e8f0);font-size:12px;font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${safeName}</span>
          ${emailHtml}
        </div>
        <button class="otpilot-fill-btn" style="padding:5px 10px;background:var(--accent, #0ea5e9);border:none;
                border-radius:5px;color:var(--on-accent, #fff);font-size:11px;font-weight:600;cursor:pointer;">Fill</button>
        <button class="otpilot-copy-btn" style="padding:5px 10px;background:transparent;border:1px solid var(--surface-2, #334155);
                border-radius:5px;color:var(--ink-3, #94a3b8);font-size:11px;cursor:pointer;">Copy</button>
      </div>`;
  }).join('');

  el.innerHTML = `${OVERLAY_HEADER}
    <div style="padding:8px 14px 4px;color:var(--ink-3, #94a3b8);font-size:11px;">Multiple accounts for this site</div>
    ${rows}`;

  document.body.appendChild(el);
  el.querySelector('.otpilot-overlay-close').onclick = close;

  el.querySelectorAll('.otpilot-picker-row').forEach((row, i) => {
    const acc = matchingAccounts[i];
    row.querySelector('.otpilot-fill-btn').onclick = async () => {
      close();
      const result = await fillAndSubmitWithAccount(acc);
      if (!result.ok) showToast(result.msg, false);
    };
    row.querySelector('.otpilot-copy-btn').onclick = async () => {
      try {
        const code = await generateTOTP(acc.secret);
        await navigator.clipboard.writeText(code);
        showToast(`Copied: ${code}`);
      } catch { showToast('Clipboard unavailable', false); }
    };
  });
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
    // Unlocked: skip a secret that's already saved. Locked, secrets can't be
    // compared; the background skips a duplicate when it's added after unlock.
    const { accounts = [] } = await getVaultAccounts();
    if (accounts.some(a => a.secret && a.secret === parsed.secret)) return false;
    showSuggestionOverlay(parsed.name, parsed.secret, parsed.email || '', state === 'locked');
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
  let _pickerDismissed     = false;
  let _pickerDismissedFor  = null;
  let _emailBannerDismissed    = false;
  let _emailBannerDismissedFor = null;
  let _lockDismissed       = false;
  let _lockDismissedFor    = null;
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
    const stored = await new Promise(r => chrome.storage.local.get('emailAutoFill', r));
    const emailAutoFill = stored.emailAutoFill ?? true;
    const expectedLength = getExpectedOtpLength(input);
    const resp = await new Promise(r =>
      chrome.runtime.sendMessage({ action: 'getEmailOtp', expectedLength }, r)
    ).catch(() => null);
    const code = resp?.code ?? null;
    if (!code) return false;
    // (Checked right before filling: nothing is awaited from here on.)
    const target = codeTarget(input, tree, expectedLength);
    // Nowhere sure to put it: shown, never lost (the feed gives it once).
    if (!target) { showToast('📧 Email code: ' + code); return true; }
    if (target === _lastFilledInput) return true;
    if (emailAutoFill) {
      console.debug('[OTPilot] attemptEmailOtp: filling email OTP', code);
      _lastFilledInput = target;
      fillInputValue(target, code);
      showToast('📧 Email code filled: ' + code);
    } else {
      // Same input the user already dismissed the banner for → don't re-show.
      // Different input (SPA navigated to a new step) → reset and re-show.
      if (_emailBannerDismissed && target === _emailBannerDismissedFor) return true;
      _emailBannerDismissed = false;
      console.debug('[OTPilot] attemptEmailOtp: showing email OTP banner (auto-fill disabled)', code);
      showEmailOtpBanner(code, target, () => {
        _emailBannerDismissed = true;
        _emailBannerDismissedFor = target;
      });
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
    const matching = findAllMatchingAccounts(accounts, hostname).filter(a => a.autofill !== false);

    const input = findOTPInput();
    if (!input) {
      console.debug('[OTPilot] tryAutoFill: no OTP input found on page');
      return;
    }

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

    // 2FA codes turned off in Settings: filled from the popup only.
    if (!(await autoPrefs()).codes) return;

    if (matching.length === 1) {
      if (input === _lastFilledInput) return;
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
      const acc = matching[0];
      if (await isSessionLocked()) { showLockOverlay(acc.name); return; }
      fillAndSubmit(undefined, false);
    } else {
      if (document.getElementById('otpilot-picker')) return;
      // Same input the user already closed the picker for → don't re-open.
      // Different input (SPA navigated to new step) → reset and re-open.
      if (_pickerDismissed && input === _pickerDismissedFor) return;
      _pickerDismissed = false;

      const onClose = () => { _pickerDismissed = true; _pickerDismissedFor = input; };

      if (await isSessionLocked()) {
        if (_lockDismissed && input === _lockDismissedFor) return;
        const onLockDismiss = () => { _lockDismissed = true; _lockDismissedFor = input; };
        showLockOverlay('OTPilot', async () => {
          document.getElementById('otpilot-lock')?.remove();
          _lockDismissed = false;
          // `matching` came from the locked index (no secrets): fetch the
          // decrypted accounts now that the vault is open.
          const { accounts: unlocked = [] } = await getVaultAccounts();
          showAccountPickerOverlay(findAllMatchingAccounts(unlocked, hostname).filter(a => a.autofill !== false), onClose);
        }, onLockDismiss);
        return;
      }
      showAccountPickerOverlay(matching, onClose);
    }
  }

  function scheduleFill() {
    clearTimeout(_fillDebounce);
    _fillDebounce = setTimeout(() => {
      if (!chrome.runtime?.id) { fillObserver.disconnect(); return; }
      tryAutoFill();
    }, 300);
  }

  await new Promise(r => setTimeout(r, 400));
  await tryAutoFill();

  const fillObserver = OtpDom.observe(scheduleFill, { childList: true, subtree: true }, document.body);
  // Disconnect after 5 minutes to avoid indefinite storage polling on high-churn SPAs.
  setTimeout(() => fillObserver.disconnect(), 300_000);
})();
