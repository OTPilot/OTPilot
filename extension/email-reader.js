'use strict';

// Email OTP reader — runs on webmail providers only.
// Scans the opened email body and inbox subject lines/snippets for one-time
// codes and reports them to the background SW.
// Nothing is stored beyond a 10-minute in-memory window in the background SW.

(async function () {

const HOST = location.hostname;

const REAL_PROVIDER =
  HOST === 'mail.google.com'                                     ? 'gmail'    :
  HOST === 'outlook.live.com' || HOST === 'outlook.office.com'  ? 'outlook'  :
  HOST === 'mail.yahoo.com'                                      ? 'yahoo'    :
  HOST === 'mail.proton.me'                                      ? 'proton'   :
  HOST === 'app.fastmail.com'                                    ? 'fastmail' :
  HOST === 'mail.zoho.com'                                       ? 'zoho'     : null;

// Test-only override: ?otpilot_test_provider=gmail on this machine, and only
// where the configuration allows it (the background answers; no config here).
const TEST_PROVIDER = HOST === 'localhost' || HOST === '127.0.0.1'
  ? new URLSearchParams(location.search).get('otpilot_test_provider') : null;
const PROVIDER = REAL_PROVIDER ??
  (TEST_PROVIDER && (await chrome.runtime.sendMessage({ action: 'testWebmail' }))?.ok ? TEST_PROVIDER : null);

if (!PROVIDER) return; // no-op on every other page
// The background injects this file into a webmail tab opened before the
// extension loaded; never run twice in one tab.
if (globalThis.__otpilotEmailReader) return;
globalThis.__otpilotEmailReader = true;

// No language-specific subject filter — OTP emails arrive in any language.
// We rely on the 4-8 digit code pattern and the context (content.js only
// requests a code when an OTP input is present on the active page).
// The code is picked by EmailCodes.pickBestCode (emailCodes.js, shared with
// the background, which also reads Gmail's feed without a Gmail tab).
const pickBestCode = EmailCodes.pickBestCode;

// Best-effort recency check for an inbox row: only reject when a machine-readable
// timestamp confidently parses to more than ~30 min ago. Anything unparseable is
// treated as recent (don't over-reject and miss a real code).
const MAX_AGE_MS = 30 * 60 * 1000;
function rowIsRecent(row) {
  const candidates = [];
  for (const t of row.querySelectorAll('time[datetime]')) candidates.push(t.getAttribute('datetime'));
  for (const el of row.querySelectorAll('[title], [aria-label]')) {
    candidates.push(el.getAttribute('title'), el.getAttribute('aria-label'));
  }
  let sawValidDate = false;
  for (const c of candidates) {
    if (!c) continue;
    const ms = Date.parse(c);
    if (Number.isNaN(ms)) continue;
    sawValidDate = true;
    if (Date.now() - ms <= MAX_AGE_MS) return true; // a recent timestamp wins
  }
  // If we only ever saw old valid dates, it's stale; otherwise assume recent.
  return !sawValidDate;
}

function getRows() {
  switch (PROVIDER) {
    case 'gmail':
      return Array.from(document.querySelectorAll('tr.zA, tr[jsmodel]'))
        .filter(row => !row.closest('.a3s')).slice(0, 5);
    case 'outlook':
      return Array.from(document.querySelectorAll('[role="option"][data-convid]')).slice(0, 5);
    case 'yahoo':
      return Array.from(document.querySelectorAll('[data-item-id]')).slice(0, 5);
    case 'proton':
      return Array.from(document.querySelectorAll('[data-element-id]')).slice(0, 5);
    case 'fastmail':
      return Array.from(document.querySelectorAll('[data-msg-id]')).slice(0, 5);
    case 'zoho':
      return Array.from(document.querySelectorAll('.maillist-item[data-id]')).slice(0, 5);
    default:
      return [];
  }
}

// Containers for the body of an *opened* email (reading pane). The OTP often
// lives in the body and is truncated from the inbox-row snippet, so we scan
// these with higher priority than the inbox rows.
// NOTE: real webmail DOMs change often; these selectors are best-effort and
// fall back gracefully (an empty list just means we scan inbox rows instead).
function getOpenEmailBodies() {
  let sel;
  switch (PROVIDER) {
    case 'gmail':    sel = '.a3s'; break;
    case 'outlook':  sel = '[role="document"], div[aria-label*="essage body"]'; break;
    case 'yahoo':    sel = '[data-test-id="message-view-body"], .msg-body'; break;
    // Proton renders the body inside a sandboxed iframe the content script can't
    // read (manifest has no all_frames); this only matches non-iframe markup.
    case 'proton':   sel = '.message-content'; break;
    case 'fastmail': sel = '.v-Message-body, [class*="MessageView"]'; break;
    case 'zoho':     sel = '.zmail-msg-content, .msgBodyDiv'; break;
    default:         return [];
  }
  return Array.from(document.querySelectorAll(sel)).slice(0, 5);
}

// ── Who sent it ──
// The address of the message a code came from, only from data the webmail sets
// itself — never the email's body nor a display name. Gmail: the `email`
// attribute of its sender elements. Proton: the sender cell's title (its
// ItemSenders component). The others state no address we can rely on: null.
// Several different senders (a thread) is null too.
function onlyAddress(values) {
  const all = new Set(values.map(v => EmailCodes.address(v)));
  return all.size === 1 ? [...all][0] : null;
}

function rowSender(row) {
  const read = (sel, attr) => onlyAddress([...row.querySelectorAll(sel)].map(el => el.getAttribute(attr)));
  if (PROVIDER === 'gmail') return read('span[email]', 'email');
  if (PROVIDER === 'proton') return read('[data-testid="message-column:sender-address"][title]', 'title');
  return null;
}

function bodySender(body) {
  const message = PROVIDER === 'gmail' && body.closest('.adn');
  if (!message) return null;
  return onlyAddress([...message.querySelectorAll('.gD[email]')]
    .filter(el => !el.closest('.a3s')).map(el => el.getAttribute('email')));
}

function getInboxRoot() {
  switch (PROVIDER) {
    case 'gmail':    return document.querySelector('[role="main"]');
    case 'outlook':  return document.querySelector('[role="list"]');
    case 'yahoo':    return document.querySelector('[data-test-id="virtual-list"]') ||
                            document.querySelector('[role="list"]');
    case 'proton':   return document.querySelector('[data-testid="message-list"]') ||
                            document.querySelector('[role="list"]');
    case 'fastmail': return document.querySelector('.u-scrollToAnchor') ||
                            document.querySelector('[role="list"]');
    case 'zoho':     return document.querySelector('#maillist') ||
                            document.querySelector('[role="list"]');
    default:         return document.body;
  }
}

// Every code on screen with its sender: the background picks the one for the
// site asking.
function scanForOtp(expectedLength) {
  const found = [];
  const add = (el, from, where) => {
    const code = pickBestCode(el.innerText || '', expectedLength);
    if (code) found.push({ code, from, where });
  };
  // Opened email body first — the strongest signal and where codes most often
  // sit (and get truncated out of inbox snippets). The open body is the email
  // the user is looking at, so no recency check here.
  for (const body of getOpenEmailBodies()) add(body, bodySender(body), 'body');
  // Then inbox-row subjects/snippets — skip clearly-old rows.
  for (const row of getRows()) if (rowIsRecent(row)) add(row, rowSender(row), 'row');
  return found;
}

// Once per code. It says "detected" only when it can be filled on its own (the
// sender is known and filling is on); else it points to OTPilot.
const _shown = new Set();
async function showDetectedToast({ code, from }) {
  if (_shown.has(code)) return;
  _shown.add(code);
  const { emailAutoFill = true } = await chrome.storage.local.get('emailAutoFill');
  const existing = document.getElementById('otpilot-email-detected');
  if (existing) existing.remove();

  const el = document.createElement('div');
  el.id = 'otpilot-email-detected';
  Object.assign(el.style, {
    position: 'fixed', bottom: '24px', right: '24px', zIndex: '2147483647',
    display: 'flex', alignItems: 'center', gap: '8px',
    padding: '10px 14px',
    background: '#1e293b',
    border: '1px solid #334155',
    borderLeft: '3px solid #38bdf8',
    borderRadius: '8px',
    boxShadow: '0 4px 20px rgba(0,0,0,.4)',
    fontFamily: '-apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
    fontSize: '13px', color: '#e2e8f0',
    transition: 'opacity .3s ease',
  });
  el.innerHTML = `<span style="color:#38bdf8;font-weight:700">OTPilot</span> ` + (from && emailAutoFill
    ? `detected code <strong>${code}</strong>`
    : `· code <strong>${code}</strong>: if a page asks for it, open OTPilot`);
  document.body.appendChild(el);
  setTimeout(() => { el.style.opacity = '0'; }, 4000);
  setTimeout(() => el.remove(), 4300);
}

// ── On-demand scan (requested by background when content.js needs a code) ──

chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (!chrome.runtime?.id) return;
  if (msg.action === 'scanEmailOtp') {
    const bodies = getOpenEmailBodies(), rows = getRows();
    console.debug(`[OTPilot] email-reader (${PROVIDER}): scanning ${bodies.length} open bodies + ${rows.length} inbox rows (expectedLength=${msg.expectedLength ?? 'any'})`);
    const codes = scanForOtp(msg.expectedLength);
    if (codes.length) showDetectedToast(codes[0]);
    else console.debug(`[OTPilot] email-reader (${PROVIDER}): no code found`);
    reply({ codes });
    return true;
  }
});

// ── Passive watcher: push new codes to background as they arrive ──

let _lastSent = '[]';

function maybeSendCode() {
  if (!chrome.runtime?.id) { observer.disconnect(); return; }
  const codes = scanForOtp();
  const sent = JSON.stringify(codes);
  if (!codes.length || sent === _lastSent) return;
  _lastSent = sent;
  showDetectedToast(codes[0]);
  chrome.runtime.sendMessage({ action: 'emailOtpDetected', codes }).catch(() => {});
}

const inboxRoot = getInboxRoot() ?? document.body;

const observer = new MutationObserver(() => {
  if (!chrome.runtime?.id) { observer.disconnect(); return; }
  maybeSendCode();
});

observer.observe(inboxRoot, { childList: true, subtree: true });

maybeSendCode();

})();
