'use strict';

// OTPilot's UI in a page: an extension-origin frame (frame.html) inside a
// host element with a closed shadow root, so names and usernames stay out of
// the page. This script only places the frame and vouches for how the page
// shows it; what's in it, the frame asks the background for itself. Loaded
// after content.js (same isolated world): uses activeModal.
//
// The frame is told apart by a token from the background, posted to it and to
// nothing else: another copy of frame.html has none and shows nothing.
//
// The rule, together with the frame's own (frame.js): a click counts when the
// offer is in full view as OTPilot drew it. Here that means: where it was put
// (<body> or a modal <dialog>), in the top layer (nothing above it there
// draws it), at a readable zoom, and unchanged since CLEAN_MS before the click
// itself. The host's styles live in its own shadow root, where the page's
// can't reach. Anything else: the toolbar. A sign-in frame's card delivers
// nothing: what's picked there is confirmed in OTPilot's window (uiBroker.js
// askFrame), which also picks with `confirmed`.
(() => {
  if (globalThis.OtpFrame) return;
  const CLEAN_MS = 400;
  const ORIGIN = `chrome-extension://${chrome.runtime.id}`;

  const readable = el => { const z = el.currentCSSZoom ?? 1; return z >= 0.8 && z <= 3; };

  // Times are Date.now(): a click's is compared with what happened here, in
  // another process. The window came back to the front (another one was over
  // it) at `focusedAt`.
  let focusedAt = 0;
  window.addEventListener('focus', e => { if (e.isTrusted && e.target === window) focusedAt = Date.now(); }, true);
  // Whether nothing changed since CLEAN_MS before the click at `at`.
  const settled = (since, at) => Math.max(since, focusedAt) <= at - CLEAN_MS;

  // Calls `changed` when the element's size on the screen does (a zoom), not
  // for the size it has when first seen.
  function watchSize(el, changed) {
    let size = null;
    const observer = new ResizeObserver(([entry]) => {
      const b = entry.devicePixelContentBoxSize?.[0] || entry.contentBoxSize[0];
      const now = `${b.inlineSize}x${b.blockSize}`;
      if (size !== null && now !== size) changed();
      size = now;
    });
    try { observer.observe(el, { box: 'device-pixel-content-box' }); } catch { observer.observe(el); }
    return observer;
  }

  const set = (el, styles) => {
    for (const [name, value] of Object.entries(styles)) el.style.setProperty(name, value, 'important');
  };

  const open_ = new Map(); // token → handle

  // Where a host goes unless a dialog takes it. Not the root element: a page
  // that renders the whole document (React) breaks on an extra child there.
  const home = () => activeModal() || document.body || document.documentElement;

  // `kind`: what the frame shows ('offer' | 'dropdown' | 'save'). `parent`: a modal
  // <dialog> of the field's, else the active one, else <body>.
  // `onPick(msg)`: a click in the frame chose a login. `onDone(msg)`: the
  // background did what a click asked. `onResize()`: its content has another
  // height. `onClose(dismissed)`.
  // → { host, height, open, parent, place(styles), close() }
  function open({ kind, id, explicit = false, username = true, args, width, parent = null, onPick, onDone, onResize, onClose }) {
    const host = document.createElement('div');
    host.id = id;
    host.dataset.otpilotUi = '';
    const into = parent || home();
    const frame = document.createElement('iframe');
    frame.title = 'OTPilot';
    frame.setAttribute('allowtransparency', 'true');
    frame.allow = 'clipboard-write'; // "Copy" in the frame
    set(frame, { display: 'block', width: '100%', height: '100%', border: '0', 'border-radius': '10px', 'color-scheme': 'normal' });
    // All of the host's styles, !important in its own shadow root: there they
    // win over the page's, inline ones included, and no transition or
    // animation can be started on it.
    const styles = {
      all: 'initial', display: 'block', position: 'fixed', 'z-index': '2147483647', width: `${width}px`, height: '44px',
      margin: '0', padding: '0', border: '0', background: 'transparent', overflow: 'visible', 'box-sizing': 'border-box',
      'box-shadow': '0 6px 24px rgba(0,0,0,.45)', 'border-radius': '10px', visibility: 'visible', direction: 'ltr',
      zoom: '1', transition: 'none', animation: 'none', top: '0', left: '0', right: 'auto', bottom: 'auto',
    };
    const sheet = document.createElement('style');
    const draw = () => {
      sheet.textContent = `:host { ${Object.entries(styles).map(([k, v]) => `${k}: ${v} !important`).join('; ')} }`
        // Out of the top layer it isn't drawn at all.
        + ':host(:not(:popover-open)) { display: none !important; }'
        + ':host::before, :host::after { content: none !important; }'
        // A popover's backdrop lies over the popovers opened before it (the
        // other OTPilot one among them), which then count as covered.
        + ':host::backdrop { display: none !important; }';
    };
    draw();
    host.attachShadow({ mode: 'closed' }).append(sheet, frame);
    // Clicks on the host must not reach the page's outside-click handlers.
    for (const ev of ['pointerdown', 'mousedown', 'mouseup', 'click', 'touchstart', 'touchend']) {
      host.addEventListener(ev, e => e.stopPropagation());
    }

    let token = null, closed = false;
    let since = Date.now();
    const restyle = changes => {
      if (Object.entries(changes).every(([k, v]) => styles[k] === v)) return;
      Object.assign(styles, changes);
      since = Date.now();
      draw();
    };
    const inPlace = () => host.isConnected && host.parentNode === into && host.matches(':popover-open');
    // Why a click at `at` doesn't count, or null.
    const refusal = at => {
      if (!inPlace() || !readable(host)) return { covered: true };
      return settled(since, at) ? null : { late: true };
    };
    const watcher = new MutationObserver(() => {
      if (!inPlace()) handle.close();
    });
    // Removed or moved by the page: closed.
    const gone = new MutationObserver(() => { if (host.parentNode !== into) handle.close(); });
    // As tall as its content, within the window.
    const fit = () => Math.min(handle.height, Math.max(80, window.innerHeight - 32));
    const onWindow = () => handle.place({ height: `${fit()}px` });
    // The user's focus moving into or out of the frame is hidden from the page's
    // focus traps (they would pull it back before a name could be typed).
    const guardFocus = e => {
      const out = e.type === 'focusout' || e.type === 'blur';
      if (e.target === host || (out && e.relatedTarget === host)) e.stopImmediatePropagation();
    };
    const FOCUS = ['focusin', 'focusout', 'focus', 'blur'];
    let sizes = null;
    const handle = {
      host,
      parent: into,
      height: 44,
      get open() { return !closed && host.isConnected && host.parentNode === into; },
      place(changes) { if (!closed) restyle(changes); },
      close(dismissed = false) {
        if (closed) return;
        closed = true;
        watcher.disconnect();
        gone.disconnect();
        sizes?.disconnect();
        window.removeEventListener('resize', onWindow);
        for (const type of FOCUS) window.removeEventListener(type, guardFocus, true);
        open_.delete(token);
        host.remove();
        if (token) chrome.runtime.sendMessage({ action: 'uiClose', token }).catch(() => {});
        onClose?.(dismissed);
      },
      // Why a click at `at` doesn't count, or { ok: true }.
      check: at => (closed ? { covered: true } : refusal(at) || { ok: true }),
      pick(msg) {
        // (`confirmed`: chosen in OTPilot's window, for a sign-in frame.)
        const res = msg.confirmed ? (closed ? { ok: false } : { ok: true }) : handle.check(msg.at);
        if (res.ok) onPick(msg);
        return res;
      },
      // What the page answers goes back to the frame.
      done: msg => onDone?.(msg),
      resize(height) {
        handle.height = height;
        onWindow();
        onResize?.();
      },
    };
    window.addEventListener('resize', onWindow);
    if (['save', 'suggest', 'apikey'].includes(kind)) for (const type of FOCUS) window.addEventListener(type, guardFocus, true);

    frame.addEventListener('load', () => {
      if (token && !closed) frame.contentWindow.postMessage({ otpilotUi: token }, ORIGIN);
    });
    into.appendChild(host);
    host.setAttribute('popover', 'manual');
    try { host.showPopover(); } catch {}
    watcher.observe(host, { attributes: true });
    gone.observe(into, { childList: true });
    sizes = watchSize(host, () => { since = Date.now(); });

    chrome.runtime.sendMessage({ action: 'uiOpen', kind, explicit, username, args })
      .then(res => {
        if (!res?.token) { handle.close(); return; }
        if (closed) { chrome.runtime.sendMessage({ action: 'uiClose', token: res.token }).catch(() => {}); return; }
        token = res.token;
        open_.set(token, handle);
        frame.src = chrome.runtime.getURL('frame.html');
      })
      .catch(() => handle.close());
    return handle;
  }

  // A page restored from the back/forward cache: its frames start over.
  window.addEventListener('pageshow', e => { if (e.isTrusted && e.persisted) for (const handle of [...open_.values()]) handle.close(); });

  // Only the background's own messages (another extension page has a URL).
  chrome.runtime.onMessage.addListener((msg, sender, reply) => {
    if (sender.id !== chrome.runtime.id || sender.tab || !String(msg?.action).startsWith('otpilotUi')) return;
    const handle = open_.get(msg.token);
    if (msg.action === 'otpilotUiPick') reply(handle ? handle.pick(msg) : { ok: false });
    // The frame is still here, where it was put.
    else if (msg.action === 'otpilotUiThere') reply({ there: !!handle?.open });
    else if (msg.action === 'otpilotUiCheck') reply(handle ? handle.check(msg.at) : { covered: true });
    else if (msg.action === 'otpilotUiDone') {
      Promise.resolve(handle?.done(msg)).then(res => reply(res ?? {}), () => reply({}));
      return true;
    }
    else if (msg.action === 'otpilotUiSize') handle?.resize(msg.height);
    else if (msg.action === 'otpilotUiClosed') handle?.close(msg.dismissed === true);
    // Two frames drawn after the click: what covers the offer is known to it.
    else if (msg.action === 'otpilotUiSettle') {
      requestAnimationFrame(() => requestAnimationFrame(() => reply({})));
      return true;
    }
  });

  globalThis.OtpFrame = { open, home };
})();
