'use strict';

// The page's OPEN shadow roots, nested ones too (xStation's whole sign-in
// form lives in one). Each tree — the document, each root — is a scope of its
// own: forms.js and content.js run the same logic in the one that matters,
// and nothing is searched or paired across trees. So this only finds the
// roots, watches them and listens in them. Closed roots are out of reach.
//
// Roots are found incrementally (added subtrees only), and — since
// attachShadow() mutates nothing — by looking again a few bounded times after
// load and after DOM changes, and along the path of the user's own events.
// Nothing is injected into the page's world.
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

  const roots = new Map();          // root → its listeners [type, fn, options]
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
  function look(el) {
    if (el.shadowRoot) { addRoot(el.shadowRoot); candidates.delete(el); }
    else if (el.localName.includes('-') && candidates.size < MAX_CANDIDATES) candidates.add(el);
  }
  // One drain at a time, waiting turns included: a root found while draining
  // only queues its content, so SLICE is what a turn looks at.
  function drain() {
    let budget = SLICE;
    while (queue.length && budget > 0) {
      const { list, from } = queue.shift();
      let i = from;
      for (; i < list.length && budget > 0; i++, budget--) look(list[i]);
      if (i < list.length) queue.unshift({ list, from: i });
    }
    if (queue.length) setTimeout(drain, 0);
    else draining = false;
  }
  function enqueue(node) {
    if (node.nodeType === Node.ELEMENT_NODE) queue.push({ list: [node], from: 0 });
    const list = node.querySelectorAll?.('*');
    if (list?.length) queue.push({ list, from: 0 });
  }
  // Everything `find` queues — all of a delivery of mutations, all of a
  // recheck — is looked at under one SLICE, not one each.
  function batch(find) {
    if (draining) { find(); return; }
    draining = true;
    find();
    drain();
  }

  // A root's listeners hear only its own nodes: `e.target` there is the
  // node retargeted to that tree (a slotted page node passing through is
  // the document's business).
  function attach(root, type, fn, options) {
    const own = e => { if (e.target.getRootNode?.() === root) fn(e); };
    root.addEventListener(type, own, options);
    roots.get(root).push([type, own, options]);
  }

  function addRoot(root) {
    if (roots.has(root) || roots.size >= MAX_ROOTS || !root.host.isConnected) return;
    roots.set(root, []);
    finder.observe(root, { childList: true, subtree: true });
    for (const [type, fn, options] of listeners) attach(root, type, fn, options);
    // Told to each observer as if the root's content had just been added.
    for (const o of observers) {
      o.native.observe(root, o.options);
      queueMicrotask(() => {
        if (!observers.has(o) || !alive()) return;
        o.callback([{ type: 'childList', target: root.host, shadowRoot: root, addedNodes: [...root.children], removedNodes: [], attributeName: null }]);
      });
    }
    batch(() => enqueue(root));
  }

  // Roots whose host left the page are dropped, and the observers attached
  // again to the ones that stay (a MutationObserver can't drop one target).
  let pruneTimer = null;
  function prune() {
    pruneTimer = null;
    let gone = false;
    for (const [root, own] of roots) {
      if (root.host.isConnected) continue;
      gone = true;
      roots.delete(root);
      for (const [type, fn, options] of own) root.removeEventListener(type, fn, options);
    }
    for (const el of candidates) if (!el.isConnected) candidates.delete(el);
    if (!gone) return;
    onFound(finder.takeRecords());
    finder.disconnect();
    finder.observe(document.documentElement, { childList: true, subtree: true });
    for (const root of roots.keys()) finder.observe(root, { childList: true, subtree: true });
    for (const o of observers) {
      const pending = o.native.takeRecords();
      o.native.disconnect();
      o.native.observe(o.target, o.options);
      for (const root of roots.keys()) o.native.observe(root, o.options);
      if (pending.length) o.callback(wrap(pending));
    }
  }

  // Looks again at the custom elements still without a root: one upgraded
  // or rendered later attaches it without any mutation.
  let rechecking = false;
  function recheck() {
    batch(() => {
      for (const el of candidates) {
        if (!el.isConnected) candidates.delete(el);
        else if (el.shadowRoot) { candidates.delete(el); addRoot(el.shadowRoot); }
      }
    });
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
    batch(() => {
      for (const r of records) for (const n of r.addedNodes) if (n.nodeType === Node.ELEMENT_NODE) enqueue(n);
    });
    if (roots.size && !pruneTimer && records.some(r => r.removedNodes.length)) pruneTimer = setTimeout(prune, 1000);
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
    batch(() => enqueue(document.documentElement));
    scheduleRecheck();
    for (const ms of RESCAN_MS) setTimeout(() => { if (alive()) batch(() => enqueue(document.documentElement)); }, ms);
  }

  // Records of a root's own children come with `target` = its host.
  const wrap = records => records.map(r => (isRoot(r.target)
    ? { type: r.type, target: r.target.host, shadowRoot: r.target, addedNodes: r.addedNodes, removedNodes: r.removedNodes, attributeName: r.attributeName }
    : r));

  globalThis.OtpDom = {
    start,
    roots: () => { start(); return [...roots.keys()].filter(r => r.host.isConnected); },
    trees: () => [document, ...globalThis.OtpDom.roots()],
    // A MutationObserver over the document (or `target`) and every root.
    observe(callback, options, target = document.documentElement) {
      start();
      const entry = { target, options, callback };
      entry.native = new MutationObserver(records => callback(wrap(records)));
      entry.native.observe(target, options);
      for (const root of roots.keys()) entry.native.observe(root, options);
      observers.add(entry);
      return {
        takeRecords: () => wrap(entry.native.takeRecords()),
        disconnect: () => { observers.delete(entry); entry.native.disconnect(); },
      };
    },
    // A capture listener on the document and on every root (the events that
    // don't leave a root too: submit, change, scroll, focus within it).
    listen(type, fn, options = true) {
      start();
      listeners.push([type, fn, options]);
      document.addEventListener(type, fn, options);
      for (const root of roots.keys()) attach(root, type, fn, options);
    },
  };
})();
