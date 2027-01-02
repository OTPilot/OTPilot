'use strict';

// Offers to save an API key a page shows once (a "copy your key now" dialog)
// or lists in a credentials table, as an API credential item. Detection rules: apiKeys.js. Loaded after
// content.js (same isolated world): uses showToast, requestSiteIcon,
// guessIssuerFromPage and pageFrame.js. Top frame only: a key in
// a cross-origin iframe isn't seen (accepted).
//
// The key stays in this script's memory. It's sent to the background once,
// on a real click on Save (vaultAddApiKey), and never stored (not even in
// session storage), copied, or written into the card: the card shows it
// masked. The background takes the host from the sender, re-checks the lock,
// duplicates and the login to link, and never sends the key
// back. Dismissals are remembered for the page by a fingerprint of the value.
// Before a click only the key's SHA-256 goes to the background, which answers
// whether this site's API credentials already hold it (then no card).
//
// The card is OTPilot's frame (pageFrame.js, frameViews.js): the logins and
// API credentials it offers are named only there. This script gives it the
// site, a name and the masked key, and saves what is chosen in it.
(() => {
  if (window.top !== window || typeof ApiKeys === 'undefined' || typeof OtpFrame === 'undefined') return;

  const CARD_ID = 'otpilot-apikey-save';
  const OWN_UI = '[data-otpilot-ui]';
  const host = location.hostname;
  const dismissed = new Set(); // fingerprints of values already offered / dismissed
  let stopped = false;          // "Never" here, or no vault: nothing more on this page
  let busy = false;             // an offer is being prepared or shown
  let cardHost = null;          // the card's host element while one is up

  // ── Reading the page ────────────────────────────────────────────────────
  const TOKEN = /^[A-Za-z0-9_\-.+/=]{16,1024}$/;
  const MAX_NODES = 5000; // text nodes looked at per scan (all roots together)

  const visible = el => !!el && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden';
  const ours = el => !!el?.closest?.(OWN_UI);
  const textOf = el => (el.innerText ?? el.textContent ?? '');

  // The dialog the key is in, or the nearest ancestor with little text.
  function containerOf(el) {
    const dialog = el.closest('[role="dialog"], [role="alertdialog"], [aria-modal="true"], dialog');
    if (dialog) return dialog;
    let c = el;
    while (c.parentElement && c.parentElement !== document.documentElement && textOf(c.parentElement).length <= 2000) c = c.parentElement;
    return c;
  }

  const COPY_HOOKS = 'clipboard-copy, [data-clipboard-text], [data-clipboard-target]';
  const BUTTONS = 'button, [role="button"], a, input[type="button"]';
  function hasCopyControl(container) {
    for (const el of container.querySelectorAll(`${BUTTONS}, ${COPY_HOOKS}, [aria-label], [title]`)) {
      if (ours(el)) continue;
      if (el.matches(COPY_HOOKS)) return true;
      const label = [el.getAttribute('aria-label'), el.getAttribute('title'),
        el.matches(BUTTONS) ? (el.value || el.textContent) : ''].filter(Boolean).join(' ').trim();
      if (label && label.length <= 80 && ApiKeys.COPY_CONTROL.test(label)) return true;
    }
    return false;
  }

  function contextOf(container, cache) {
    if (cache.has(container)) return cache.get(container);
    const labels = [...container.querySelectorAll('[aria-label], [placeholder]')]
      .map(el => `${el.getAttribute('aria-label') || ''} ${el.getAttribute('placeholder') || ''}`).join(' ');
    const text = `${textOf(container)} ${labels}`;
    const ctx = {
      keyWord: ApiKeys.KEY_WORDS.test(text),
      copyOnce: ApiKeys.COPY_ONCE.test(text),
      copyControl: hasCopyControl(container),
      path: location.pathname + location.search + location.hash,
    };
    cache.set(container, ctx);
    return ctx;
  }

  // Read-only fields, code / pre / kbd and short text standing alone: the
  // value and the element showing it. Nothing the user can edit.
  // `budget.left`: text nodes the scan may still look at.
  function* shownValues(root, budget) {
    const el = root.nodeType === 1 ? root : root.parentElement;
    if (!el || ours(el)) return;
    const fields = [...(el.matches('input, textarea') ? [el] : []), ...el.querySelectorAll('input, textarea')];
    for (const f of fields) {
      if (!(f.readOnly || f.disabled) || ours(f) || !visible(f)) continue;
      if (f instanceof HTMLInputElement && !['text', 'password', 'search', 'url', ''].includes(f.type)) continue;
      yield { value: f.value.trim(), el: f };
    }
    const blocks = [...(el.matches('code, pre, kbd') ? [el] : []), ...el.querySelectorAll('code, pre, kbd')];
    for (const b of blocks) {
      if (b.isContentEditable || ours(b) || !visible(b)) continue;
      yield { value: b.textContent.trim(), el: b };
    }
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let node;
    while (budget.left > 0 && (node = walker.nextNode())) {
      budget.left--;
      const value = node.textContent.trim();
      if (value.length < 16 || value.length > 1024) continue;
      const parent = node.parentElement;
      if (!parent || parent.closest('script, style, noscript, textarea, code, pre, kbd') || parent.isContentEditable) continue;
      // Standing alone: the whole text of its element, not a word in prose.
      if (parent.textContent.trim() !== value || ours(parent) || !visible(parent)) continue;
      yield { value, el: parent };
    }
  }

  // A table cell's column header and its row's cells by header (a list of
  // credentials: Name | Client id | Client secret/Api key), or null.
  const cellText = c => (c?.textContent || '').trim().replace(/\s+/g, ' ');
  // A row cell's value: a field's (a read-only input showing the id), else its text.
  const cellValue = c => { const f = c?.querySelector('input, textarea'); return f ? f.value.trim() : cellText(c); };
  function columnOf(el) {
    const cell = el.closest('td, th, [role="cell"], [role="gridcell"]');
    if (!cell || ours(cell)) return null;
    let cells, headers;
    if (cell.tagName === 'TD' || cell.tagName === 'TH') {
      const table = cell.closest('table');
      const row = cell.parentElement;
      if (!table || !row) return null;
      const headRow = table.tHead?.rows[0] || [...table.rows].find(r => r !== row && r.querySelector('th'));
      if (!headRow) return null;
      cells = [...row.cells];
      headers = [...headRow.cells].map(cellText);
    } else {
      const row = cell.closest('[role="row"]');
      const grid = cell.closest('[role="table"], [role="grid"]');
      const headRow = grid && [...grid.querySelectorAll('[role="row"]')].find(r => r.querySelector('[role="columnheader"]'));
      if (!row || !headRow) return null;
      cells = [...row.querySelectorAll('[role="cell"], [role="gridcell"], [role="rowheader"]')];
      headers = [...headRow.querySelectorAll('[role="columnheader"]')].map(cellText);
    }
    const index = cells.indexOf(cell);
    if (index < 0 || headers.length !== cells.length) return null;
    const by = re => { const i = headers.findIndex(h => re.test(h)); return i >= 0 && i !== index ? cellValue(cells[i]) : ''; };
    const id = by(ApiKeys.ID_COLUMN);
    return {
      header: headers[index],
      keyId: /^[^\s]{6,128}$/.test(id) && !ApiKeys.isMasked(id) ? id : '',
      name: (n => n.length <= 60 ? n : '')(by(ApiKeys.NAME_COLUMN)),
    };
  }

  // A value labelled as the id that goes with the key ("Client ID", "App
  // ID", "Key ID"…) in the same container, or ''.
  const ID_LABEL = /\b(?:client|app(?:lication)?|consumer|access[\s_-]?key|key)[\s_-]?id\b|\bconsumer[\s_-]?key\b/i;
  function labelOf(el) {
    const own = [el.labels?.[0]?.textContent, el.getAttribute?.('aria-label'),
      ...(el.getAttribute?.('aria-labelledby') || '').split(/\s+/).filter(Boolean).map(id => document.getElementById(id)?.textContent)]
      .filter(Boolean).join(' ').trim();
    if (own) return own;
    // The nearest text before it: a sibling, or its parents' (≤ 3 levels).
    for (let c = el, depth = 0; c && depth < 4; c = c.parentElement, depth++) {
      for (let p = c.previousElementSibling; p; p = p.previousElementSibling) {
        const t = (p.textContent || '').trim();
        if (t) return t.length <= 80 ? t : '';
      }
    }
    return '';
  }
  // The id that goes with the key at `el`: the nearest labelled one. Scopes
  // widen from the key's parent up to `container`; the first scope holding
  // one id wins, and a scope holding two different ones (two clients side
  // by side) gives none, so a secret is never paired with another client's
  // id. Ids are 6-128 characters (the background's limit).
  function labelledId(el, container, key) {
    const idsIn = scope => {
      const ids = new Set();
      let n = 0;
      for (const e of scope.querySelectorAll('*')) { // fields and any element holding text alone (span, pre, td…)
        if (++n > 2000) break;
        if (ours(e)) continue;
        let value;
        if (e.matches('input, textarea')) { if (!(e.readOnly || e.disabled)) continue; value = e.value.trim(); }
        // Never a control (a "Copy client ID" button's icon text).
        else { if (e.children.length || e.matches('script, style, noscript, template, option, button, a, select, label, [role="button"], [role="link"]') || e.closest('button, a, [role="button"], [role="link"]')) continue; value = (e.textContent || '').trim(); }
        if (!value || value === key || !/^[^\s]{6,128}$/.test(value) || ApiKeys.isMasked(value) || !visible(e)) continue;
        const label = labelOf(e);
        if (ID_LABEL.test(label) && !ApiKeys.KEY_WORDS.test(label.replace(ID_LABEL, ''))) ids.add(value);
      }
      return ids;
    };
    for (let scope = el.parentElement; scope; scope = scope.parentElement) {
      const ids = idsIn(scope);
      if (ids.size === 1) return [...ids][0];
      if (ids.size > 1 || scope === container || scope === document.body) return '';
    }
    return '';
  }

  // An AWS access key ID's secret (or the reverse) in the same container.
  function awsPartner(container, wanted, budget) {
    for (const { value } of shownValues(container, budget)) if (wanted(value)) return value;
    return null;
  }

  // The first key on offer under `roots`, or null.
  // `requireCopyOnce`: the scan at load (a page that redirected to show the
  // key) — only with the copy-once wording.
  function findKey(roots, requireCopyOnce) {
    const cache = new Map();
    const budget = { left: MAX_NODES };
    for (const root of roots) {
      for (const { value, el } of shownValues(root, budget)) {
        if (!TOKEN.test(value) || dismissed.has(ApiKeys.fingerprint(value))) continue;
        // Cheap checks on the value before reading its surroundings.
        if (!ApiKeys.known(value) && !ApiKeys.generic(value) && !ApiKeys.isAwsKeyId(value) && !ApiKeys.isAwsSecret(value)) continue;
        const container = containerOf(el);
        const ctx = contextOf(container, cache);
        const column = columnOf(el);
        // In a credentials table under a key column, or labelled as one
        // ("Client secret", "API key"): a page that keeps showing the key
        // (or reveals it on "Show"), without copy-once wording.
        const tableKey = !!column && ApiKeys.isKeyColumn(column.header);
        const keyColumn = tableKey || ApiKeys.isKeyColumn(labelOf(el));
        // A credentials table shows the key on every visit: no copy-once
        // wording there, even at load.
        if (requireCopyOnce && !ctx.copyOnce && !keyColumn) continue;
        let found = null;
        const awsId = ApiKeys.isAwsSecret(value) ? awsPartner(container, ApiKeys.isAwsKeyId, budget) : null;
        if (ApiKeys.isAwsKeyId(value)) {
          const secret = awsPartner(container, ApiKeys.isAwsSecret, budget);
          if (secret) found = { value: secret, keyId: value, environment: '' };
        } else if (awsId) {
          // An AWS secret only beside its access key ID; otherwise a 40-char
          // token is judged like any other key below.
          found = { value, keyId: awsId, environment: '' };
        } else {
          const d = ApiKeys.decide(value, { ...ctx, keyColumn });
          if (d?.tier === 3 && tableKey) found = { value, keyId: column.keyId, keyName: column.name, environment: d.environment, table: true };
          else if (d?.tier === 3) found = { value, keyId: labelledId(el, container, value), environment: d.environment, table: true };
          else if (d) {
            // A client secret beside its client ID (an OAuth app's dialog).
            const keyId = labelledId(el, container, value);
            found = { value, environment: d.environment, ...(keyId ? { keyId, labelled: true } : {}) };
          }
        }
        if (!found) continue;
        if (found.keyId && !found.table && !found.labelled && !ctx.copyOnce && !ctx.copyControl) continue;
        if (dismissed.has(ApiKeys.fingerprint(found.value))) continue;
        return { ...found, el, container };
      }
    }
    return null;
  }

  // A name the user gave the key, from the dialog: a Name / Key name field,
  // or a heading that isn't just "Save your key".
  function keyNameIn(container, key) {
    for (const inp of container.querySelectorAll('input:not([type]), input[type="text"]')) {
      if (ours(inp)) continue;
      const v = inp.value.trim();
      if (!v || v.length > 60 || v === key || ApiKeys.known(v) || ApiKeys.generic(v)) continue;
      const label = [inp.name, inp.id, inp.placeholder, inp.getAttribute('aria-label'), inp.labels?.[0]?.textContent].filter(Boolean).join(' ');
      if (/\b(name|label|note|description)\b|key[\s_-]?name/i.test(label)) return v;
    }
    for (const h of container.querySelectorAll('h1, h2, h3, h4, [role="heading"]')) {
      if (ours(h)) continue;
      const t = h.textContent.trim().replace(/\s+/g, ' ');
      if (t && t.length <= 60 && !/key|token|secret|save|copy|creat|new|generat|success|done|api|credential|access|warning|important/i.test(t)) return t;
    }
    return '';
  }

  // SHA-256 of the key (hex), so the background can tell it's already saved
  // without the key leaving this script before a click; null without Web
  // Crypto (a plain-http page).
  async function keyHash(value) {
    try {
      const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
      return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join('');
    } catch { return null; }
  }

  let askHash = null; // the hash of the key on offer
  async function askContext() {
    try { return await chrome.runtime.sendMessage({ action: 'vaultApiKeyContext', hash: askHash }); } catch { return null; }
  }

  // `roots`: what the scan that found the key looked at, scanned again once
  // the card is gone (a second key shown meanwhile).
  // `atLoad`: found by the scan at load; once this offer is over that scan
  // runs again (same strict rules), so a table's next unsaved key comes up.
  async function offer(found, roots, atLoad = false) {
    if (busy || stopped || !chrome.runtime?.id) return;
    busy = true;
    askHash = await keyHash(found.value);
    const ctx = await askContext();
    // Saved already (a credentials page shows it on every visit): no card.
    if (ctx?.exists) { dismissed.add(ApiKeys.fingerprint(found.value)); idle(roots, atLoad); return; }
    if (!ctx || ctx.never || (ctx.state !== 'locked' && ctx.state !== 'unlocked')) {
      // "Never" for this site, or no vault set up: nothing on this page.
      // No answer: this key isn't asked about again on every change.
      if (ctx) stopped = true; else dismissed.add(ApiKeys.fingerprint(found.value));
      idle(roots, atLoad);
      return;
    }
    if (!found.el.isConnected || cardHost) { idle(); return; }

    const site = guessIssuerFromPage();
    const keyName = found.keyName || keyNameIn(found.container, found.value);
    let cand = { ...found, name: keyName ? `${site} – ${keyName}` : site };
    delete cand.el; delete cand.container;
    const fp = ApiKeys.fingerprint(cand.value);

    let handle = null;
    let watchdog = null;
    // The key leaves this script's memory with the card.
    const close = () => {
      clearInterval(watchdog);
      cand = null;
      const open = handle;
      handle = null;
      open?.close();
      cardHost = null;
      idle(roots, atLoad);
    };
    const dismiss = () => { dismissed.add(fp); close(); };

    // The choice made in the frame; its answer goes back to it.
    async function save({ name, linkTo, replace }) {
      if (!cand) return { ok: false };
      let res;
      try {
        res = await chrome.runtime.sendMessage({
          action: 'vaultAddApiKey', key: cand.value, name: String(name || '').trim().slice(0, 120), environment: cand.environment || '',
          ...(cand.keyId ? { keyId: cand.keyId } : {}), ...(linkTo ? { linkTo } : {}), ...(replace ? { replace } : {}),
        });
      } catch { res = null; }
      if (!cand) return { ok: false };
      if (res?.ok) {
        // The toast is in the page's DOM: it never names the login.
        showToast(res.replaced ? 'API key updated in OTPilot'
          : res.linked ? 'API key saved to OTPilot, linked to your login' : 'API key saved to OTPilot');
        requestSiteIcon(host); // the saved item's site (its URL)
        setTimeout(dismiss, 0); // after the frame has its answer
      } else if (res?.exists) dismissed.add(fp);
      else if (!res?.link && !res?.replace) {
        showToast('OTPilot could not save this API key', false);
        setTimeout(dismiss, 0);
      }
      return res || { ok: false };
    }

    function show() {
      handle = OtpFrame.open({
        kind: 'apikey', id: CARD_ID, width: 260,
        args: { hash: askHash, name: cand.name, mask: ApiKeys.mask(cand.value) },
        onDone: msg => {
          if (msg.act === 'apiSave') return save(msg);
          if (msg.act === 'apiNever') { stopped = true; observer.disconnect(); setTimeout(dismiss, 0); }
          return {};
        },
        onClose: dismissed => { if (dismissed) dismiss(); },
      });
      handle.place({ top: '16px', right: '16px', left: 'auto', bottom: 'auto' });
      cardHost = handle.host;
    }
    show();
    // The page may open, close or remove the modal the card is in: drawn
    // again where it can be used; removed with the page's content, the offer
    // ends, so later keys still get one.
    watchdog = setInterval(() => {
      if (!handle) return;
      if (!handle.open) { close(); return; }
      if (handle.parent !== OtpFrame.home()) { const old = handle; handle = null; old.close(); show(); }
    }, 500);
  }

  // ── Watching the page ───────────────────────────────────────────────────
  // While a card is up (or being prepared), changed roots wait here and are
  // scanned once it's gone. Past PENDING_MAX the whole body is (MAX_NODES
  // still bounds the scan).
  const PENDING_MAX = 1000;
  let pending = new Set();
  let timer = null;

  const schedule = () => { clearTimeout(timer); timer = setTimeout(flush, 300); };

  // The offer is over. `rescan`: the roots it came from (its card closed —
  // its key is dismissed by then, so only another key can come up).
  function idle(rescan, atLoad) {
    busy = false;
    if (stopped) { pending.clear(); return; }
    for (const r of rescan || []) pending.add(r);
    // Each key offered at load is dismissed (or saved) by now, so this ends.
    if (atLoad) {
      const next = findKey([document.body], true);
      if (next) { offer(next, [], true); return; }
    }
    if (pending.size) schedule();
  }

  function flush() {
    timer = null;
    // Extension reloaded: this script is orphaned.
    if (!chrome.runtime?.id) { observer.disconnect(); pending.clear(); return; }
    if (stopped) { pending.clear(); return; }
    if (busy) return; // kept: idle() schedules the scan
    const roots = [...pending].filter(n => n.isConnected && !ours(n));
    pending = new Set();
    if (!roots.length) return;
    // Nested roots are scanned once, through their outermost one.
    const outer = roots.filter(r => !roots.some(o => o !== r && o.contains(r)));
    const found = findKey(outer, false);
    if (found) offer(found, outer);
  }

  // A read-only field whose value a script sets later (`input.value = key`)
  // changes no attribute and fires no event, so the observer can't see it.
  // Fields added (or present at load) are polled for a while: every
  // FIELD_POLL_MS, for FIELD_WATCH_MS, at most FIELD_MAX fields.
  const FIELD_POLL_MS = 500, FIELD_WATCH_MS = 15000, FIELD_MAX = 50;
  const watched = new Map(); // field -> { value, until }
  let fieldTimer = null;
  function watchFields(root) {
    if (stopped || root.nodeType !== 1 || ours(root)) return;
    const fields = [...(root.matches('input, textarea') ? [root] : []), ...root.querySelectorAll('input, textarea')];
    const until = Date.now() + FIELD_WATCH_MS;
    for (const f of fields) {
      if (!(f.readOnly || f.disabled) || ours(f)) continue;
      const w = watched.get(f);
      if (w) { w.until = until; continue; } // keeps the value it had: a change is still seen
      if (watched.size >= FIELD_MAX) break;
      watched.set(f, { value: f.value, until });
    }
    if (watched.size && !fieldTimer) fieldTimer = setInterval(pollFields, FIELD_POLL_MS);
  }
  function pollFields() {
    if (!chrome.runtime?.id || stopped) { watched.clear(); }
    const now = Date.now();
    for (const [f, w] of watched) {
      if (!f.isConnected || now > w.until) { watched.delete(f); continue; }
      if (f.value !== w.value) {
        w.value = f.value;
        pending.add(f);
        if (!busy) schedule();
      }
    }
    if (!watched.size) { clearInterval(fieldTimer); fieldTimer = null; }
  }

  const observer = new MutationObserver(records => {
    if (!chrome.runtime?.id) { observer.disconnect(); clearTimeout(timer); pending.clear(); watched.clear(); return; }
    if (stopped) { observer.disconnect(); return; }
    for (const r of records) {
      if (r.type === 'childList') {
        for (const n of r.addedNodes) {
          const e = n.nodeType === 1 ? n : n.parentElement;
          if (e && !ours(e)) { pending.add(e); if (n.nodeType === 1) watchFields(n); }
        }
      } else {
        const e = r.target.nodeType === 1 ? r.target : r.target.parentElement;
        if (e && !ours(e)) pending.add(e);
      }
    }
    if (pending.size > PENDING_MAX) pending = new Set([document.body]);
    if (pending.size && !busy) schedule();
  });

  if (!document.body) return;
  observer.observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ['value', 'open', 'hidden', 'aria-hidden'] });

  // A page that shows the key right away (GitHub after creating a token):
  // only with the copy-once wording (so the page isn't scanned again without
  // it once that card closes: only what changed meanwhile is).
  watchFields(document.body);
  // A "Show" / "Reveal" click often sets a field's value by script: watch
  // the fields again for a while after each real click or key press.
  let clickScan = null;
  for (const type of ['click', 'keyup']) {
    document.addEventListener(type, e => {
      if (!e.isTrusted || stopped || busy || !chrome.runtime?.id || ours(e.target)) return;
      // Keys: only those that press a button (not typing in a field).
      if (type === 'keyup' && e.key !== 'Enter' && e.key !== ' ') return;
      // Now, in the capture phase: before the page's own handler sets it.
      watchFields(document.body);
      // A modal or panel shown by a class / style change (no node added):
      // the page is scanned once shortly after the click.
      clearTimeout(clickScan);
      clickScan = setTimeout(() => { if (!stopped) { pending.add(document.body); if (!busy) schedule(); } }, 400);
    }, true);
  }
  const atLoad = findKey([document.body], true);
  if (atLoad) offer(atLoad, [], true);
})();
