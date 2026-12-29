'use strict';

// The page's DOM including its OPEN shadow roots, nested ones too (xStation's
// whole sign-in form lives in one). Shared by forms.js, content.js and
// frameForms.js: anything that looks for, or relates, the page's fields goes
// through here. Closed roots are out of reach and behave as before.
//
// Roots are found incrementally (added subtrees only), and — since
// attachShadow() mutates nothing — by looking again a few bounded times after
// load and after DOM changes, and along the path of the user's own events.
// Nothing is injected into the page's world. On a page without shadow roots
// every query is the native one.
//
// Loaded in every frame it may be needed in, more than once: the first load
// wins. Nothing runs until something asks (start).
(() => {
  if (globalThis.OtpDom) return;

  const MAX_ROOTS = 2000;
  const MAX_CANDIDATES = 3000;
  const SLICE = 20000;              // elements looked at per turn
  const RESCAN_MS = [1000, 3000, 8000];
  const RECHECK_MS = [500, 1500, 3000];
  // The events listened to in each root too: the ones that don't leave it
  // (submit, change, scroll — and focusin between two of its fields).
  const roots = new Set();
  const observers = new Set();      // { native, target, options, callback }
  const listeners = [];             // [type, fn, options]
  const candidates = new Set();     // custom elements without a root (yet)
  let finder = null;
  let started = false;

  const isRoot = n => n instanceof ShadowRoot;
  const alive = () => !!globalThis.chrome?.runtime?.id;

  // ── Finding roots ──────────────────────────────────────────────────────
  let queue = [];
  let draining = false;
  function look(el, budget) {
    if (el.shadowRoot) { addRoot(el.shadowRoot); candidates.delete(el); }
    else if (el.localName.includes('-') && candidates.size < MAX_CANDIDATES) candidates.add(el);
    return budget - 1;
  }
  function drain() {
    draining = false;
    let budget = SLICE;
    while (queue.length && budget > 0) {
      const { list, from } = queue.shift();
      let i = from;
      for (; i < list.length && budget > 0; i++) budget = look(list[i], budget);
      if (i < list.length) queue.unshift({ list, from: i });
    }
    if (queue.length) { draining = true; setTimeout(drain, 0); }
  }
  function scan(node) {
    if (node.nodeType === Node.ELEMENT_NODE) look(node, 1);
    const list = node.querySelectorAll?.('*');
    if (!list?.length) return;
    queue.push({ list, from: 0 });
    if (!draining) drain();
  }

  function addRoot(root) {
    if (roots.has(root) || roots.size >= MAX_ROOTS || !root.host.isConnected) return;
    roots.add(root);
    finder.observe(root, { childList: true, subtree: true });
    for (const [type, fn, options] of listeners) root.addEventListener(type, fn, options);
    // Told to each observer as if the root's content had just been added.
    for (const o of observers) {
      o.native.observe(root, o.options);
      queueMicrotask(() => {
        if (!observers.has(o) || !alive()) return;
        o.callback([{ type: 'childList', target: root.host, shadowRoot: root, addedNodes: [...root.children], removedNodes: [], attributeName: null }]);
      });
    }
    scan(root);
  }

  // Roots whose host left the page are dropped, and the observers attached
  // again to the ones that stay (a MutationObserver can't drop one target).
  let pruneTimer = null;
  function prune() {
    pruneTimer = null;
    let gone = false;
    for (const root of roots) {
      if (root.host.isConnected) continue;
      gone = true;
      roots.delete(root);
      for (const [type, fn, options] of listeners) root.removeEventListener(type, fn, options);
    }
    for (const el of candidates) if (!el.isConnected) candidates.delete(el);
    if (!gone) return;
    onFound(finder.takeRecords());
    finder.disconnect();
    finder.observe(document.documentElement, { childList: true, subtree: true });
    for (const root of roots) finder.observe(root, { childList: true, subtree: true });
    for (const o of observers) {
      const pending = o.native.takeRecords();
      o.native.disconnect();
      o.native.observe(o.target, o.options);
      for (const root of roots) o.native.observe(root, o.options);
      if (pending.length) o.callback(wrap(pending));
    }
  }

  // Looks again at the custom elements still without a root: one upgraded
  // or rendered later attaches it without any mutation.
  let rechecking = false;
  function recheck() {
    for (const el of candidates) {
      if (!el.isConnected) candidates.delete(el);
      else if (el.shadowRoot) { candidates.delete(el); addRoot(el.shadowRoot); }
    }
  }
  function scheduleRecheck() {
    if (rechecking || !candidates.size) return;
    rechecking = true;
    let at = 0;
    for (const ms of RECHECK_MS) {
      at += ms;
      setTimeout(() => {
        if (alive()) recheck();
        if (ms === RECHECK_MS[RECHECK_MS.length - 1]) rechecking = false;
      }, at);
    }
  }

  function onFound(records) {
    for (const r of records) {
      for (const n of r.addedNodes) if (n.nodeType === Node.ELEMENT_NODE) scan(n);
      if (r.removedNodes.length && roots.size && !pruneTimer) pruneTimer = setTimeout(prune, 1000);
    }
    scheduleRecheck();
  }

  // The user reaching into a root nobody has seen yet.
  function alongPath(e) {
    for (const n of e.composedPath()) if (isRoot(n) && !roots.has(n)) addRoot(n);
  }

  function start() {
    if (started) return;
    started = true;
    finder = new MutationObserver(records => {
      if (!alive()) { finder.disconnect(); return; }
      onFound(records);
    });
    finder.observe(document.documentElement, { childList: true, subtree: true });
    for (const type of ['pointerdown', 'focusin', 'keydown']) document.addEventListener(type, alongPath, true);
    scan(document.documentElement);
    scheduleRecheck();
    for (const ms of RESCAN_MS) setTimeout(() => { if (alive()) scan(document.documentElement); }, ms);
  }

  // ── Relating nodes across roots ────────────────────────────────────────
  // The parent element, or the host of the root `el` is at the top of.
  const parent = el => el.parentElement || (isRoot(el.parentNode) ? el.parentNode.host : null);
  const contains = (a, b) => {
    for (let n = b; n; n = n.parentNode || (isRoot(n) ? n.host : null)) if (n === a) return true;
    return false;
  };
  const closest = (el, selector) => {
    for (let n = el; n;) {
      const hit = n.closest?.(selector);
      if (hit) return hit;
      const root = n.getRootNode();
      n = isRoot(root) ? root.host : null;
    }
    return null;
  };
  // [outermost host, …, el]: one node per tree.
  const chain = el => {
    const out = [el];
    for (let r = el.getRootNode(); isRoot(r); r = r.host.getRootNode()) out.unshift(r.host);
    return out;
  };
  // Document order, a root's content right after its host.
  function compare(a, b) {
    if (a === b) return 0;
    if (a.getRootNode() === b.getRootNode()) return a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1;
    const x = chain(a);
    const y = chain(b);
    let i = 0;
    while (x[i] && x[i] === y[i]) i++;
    if (!x[i]) return -1;
    if (!y[i]) return 1;
    // Siblings trees of one host (its root and its light DOM): the root first.
    if (x[i].getRootNode() !== y[i].getRootNode()) return isRoot(x[i].getRootNode()) ? -1 : 1;
    return x[i].compareDocumentPosition(y[i]) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1;
  }

  // ── Querying ───────────────────────────────────────────────────────────
  // querySelectorAll through `scope` and the open roots inside it, in order.
  function all(selector, scope = document) {
    start();
    const out = [...scope.querySelectorAll(selector)];
    if (!roots.size) return out;
    const whole = scope === document;
    let deep = false;
    for (const root of roots) {
      if (root === scope || !(whole ? root.host.isConnected : contains(scope, root.host))) continue;
      const found = root.querySelectorAll(selector);
      if (found.length) { out.push(...found); deep = true; }
    }
    return deep ? out.sort(compare) : out;
  }
  const one = (selector, scope = document) => {
    start();
    return roots.size ? all(selector, scope)[0] || null : scope.querySelector(selector);
  };
  // What a user reads in `scope`, its roots' too (only the roots that hold a
  // field: the rest of a component page is never asked for).
  function text(scope) {
    let out = scope.innerText || '';
    for (const root of roots) {
      if (!root.querySelector('input') || !contains(scope, root.host)) continue;
      for (const c of root.children) if (c.localName !== 'style') out += `\n${c.innerText || ''}`;
    }
    return out;
  }

  // ── Forms and fields ───────────────────────────────────────────────────
  // The form a field or button belongs to: its own, else — inside a root,
  // where the browser gives it none — the nearest one around its component.
  function formOf(el) {
    if (el.form) return el.form;
    if (!('form' in el)) { const f = el.closest('form'); if (f) return f; }
    for (let r = el.getRootNode(); isRoot(r); r = r.host.getRootNode()) {
      const f = r.host.closest('form');
      if (f) return f;
    }
    return null;
  }
  const FIELDS = 'input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([type="submit"]):not([type="button"]), select, textarea';
  // A component wrapping at most one field (<x-input>).
  const ownComponent = root => all(FIELDS, root.host).filter(f => f.getClientRects().length).length <= 1;
  const rootsAbove = el => {
    const out = [];
    for (let r = el.getRootNode(); isRoot(r); r = r.host.getRootNode()) out.push(r);
    return out;
  };
  // May `a` and `b` be fields of one sign-in: in the same tree, in the same
  // form, or — neither in a form — with every component between them holding
  // its one field. Two components with their own forms or panels are never
  // mixed.
  function pairable(a, b) {
    if (a.getRootNode() === b.getRootNode()) return true;
    const form = formOf(a);
    if (form || formOf(b)) return form === formOf(b);
    const x = rootsAbove(a);
    const y = rootsAbove(b);
    return [...x.filter(r => !y.includes(r)), ...y.filter(r => !x.includes(r))].every(ownComponent);
  }
  // The ancestors of a field, up to `max` levels: the wrappers inside its own
  // one-field component don't count.
  function* above(el, max = Infinity) {
    let level = 0;
    for (let node = parent(el); node && level < max; node = parent(node)) {
      yield node;
      const root = node.getRootNode();
      if (!isRoot(root) || !ownComponent(root)) level++;
    }
  }

  // ── Observing and listening ────────────────────────────────────────────
  // Records of a root's own children come with `target` = its host.
  const wrap = records => records.map(r => (isRoot(r.target)
    ? { type: r.type, target: r.target.host, shadowRoot: r.target, addedNodes: r.addedNodes, removedNodes: r.removedNodes, attributeName: r.attributeName }
    : r));
  // A MutationObserver over the document and every root.
  function observe(callback, options, target = document.documentElement) {
    start();
    const entry = { target, options, callback };
    entry.native = new MutationObserver(records => callback(wrap(records)));
    entry.native.observe(target, options);
    for (const root of roots) entry.native.observe(root, options);
    observers.add(entry);
    return {
      takeRecords: () => wrap(entry.native.takeRecords()),
      disconnect: () => { observers.delete(entry); entry.native.disconnect(); },
    };
  }
  // A capture listener on the document and every root, once per event.
  function listen(type, fn, options = true) {
    start();
    const seen = new WeakSet();
    const once = e => { if (!seen.has(e)) { seen.add(e); fn(e); } };
    listeners.push([type, once, options]);
    document.addEventListener(type, once, options);
    for (const root of roots) root.addEventListener(type, once, options);
  }

  const target = e => e.composedPath()[0] || e.target;
  const activeElement = () => {
    let el = document.activeElement;
    while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
    return el;
  };
  // getElementById in the field's own tree (label for, aria-labelledby).
  const byId = (el, id) => {
    const root = el.getRootNode();
    return (root.getElementById ? root : document).getElementById(id);
  };

  globalThis.OtpDom = {
    start, all, one, text, parent, contains, closest, compare, formOf, pairable, above, observe, listen, target, activeElement, byId,
    deep: () => { start(); return roots.size > 0; },
  };
})();
