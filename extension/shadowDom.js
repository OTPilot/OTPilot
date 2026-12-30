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
  // One drain at a time, waiting turns included: a root found while draining
  // only queues its content, so SLICE is what a turn looks at.
  function drain() {
    let budget = SLICE;
    while (queue.length && budget > 0) {
      const { list, from } = queue.shift();
      let i = from;
      for (; i < list.length && budget > 0; i++) budget = look(list[i], budget);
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
  const scan = node => batch(() => enqueue(node));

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
    for (const r of records) {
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
  // OTPilot's own UI: never a field or a button of the page (it can sit in
  // the page's dialog, inside its form).
  const OURS = '[data-otpilot-ui]';
  const ours = el => !!el.closest(OURS);
  const theirs = el => !ours(el);
  // querySelectorAll through `scope` and the open roots inside it, in order.
  function all(selector, scope = document) {
    start();
    const out = [...scope.querySelectorAll(selector)].filter(theirs);
    if (!roots.size) return out;
    const whole = scope === document;
    let deep = false;
    for (const root of roots) {
      if (root === scope || !(whole ? root.host.isConnected : contains(scope, root.host))) continue;
      const found = [...root.querySelectorAll(selector)].filter(theirs);
      if (found.length) { out.push(...found); deep = true; }
    }
    return deep ? out.sort(compare) : out;
  }
  const one = (selector, scope = document) => {
    start();
    if (roots.size) return all(selector, scope)[0] || null;
    const hit = scope.querySelector(selector);
    return hit && ours(hit) ? all(selector, scope)[0] || null : hit;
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
  // Across components, when in doubt: nothing is filled, captured or sent.
  // Fields and buttons of one tree are related as the browser relates them.
  const FIELDS = 'input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([type="submit"]):not([type="button"]):not([type="reset"]):not([type="image"]), select, textarea';
  const ACTIONS = 'button, input[type="submit"], input[type="button"], input[type="image"], [role="button"], [type="submit"]';
  const PANELS = 'form, section, article, aside, nav, header, footer, dialog, fieldset, [role="region"], [role="dialog"], [role="search"], [role="form"]';
  const shown = el => el.getClientRects().length > 0;
  const rootsAbove = el => {
    const out = [];
    for (let r = el.getRootNode(); isRoot(r); r = r.host.getRootNode()) out.push(r);
    return out;
  };
  // The roots between two nodes: the ones holding one of them alone.
  const between = (a, b) => {
    const x = rootsAbove(a);
    const y = rootsAbove(b);
    return [x.filter(r => !y.includes(r)), y.filter(r => !x.includes(r))];
  };
  // A component that only wraps a field (<x-input>): at most one, and no
  // button, submit or form of its own.
  const fieldComponent = root => all(FIELDS, root.host).filter(shown).length <= 1
    && !one('form', root.host) && !all(ACTIONS, root.host).some(shown);
  const buttonComponent = root => !one(FIELDS, root.host) && !one('form', root.host);

  // The form a field or button belongs to: its own, else — inside a root,
  // where the browser gives it none — the one around its component. Never
  // out of a component that is more than the wrapper of this one control.
  function formOf(el) {
    if (el.form) return el.form;
    if (!('form' in el)) { const f = el.closest('form'); if (f) return f; }
    const wraps = el.matches(FIELDS) ? fieldComponent : buttonComponent;
    for (let r = el.getRootNode(); isRoot(r); r = r.host.getRootNode()) {
      if (!wraps(r)) return null;
      const f = r.host.closest('form');
      if (f) return f;
    }
    return null;
  }

  // A form or panel around one of the two and not the other.
  const separated = (a, b) => [[a, b], [b, a]].some(([from, to]) => {
    for (let n = parent(from); n; n = parent(n)) if (n.matches(PANELS) && !contains(n, to)) return true;
    return false;
  });
  // Every form and panel inside `scope` holds both.
  const onePanel = (scope, a, b) => all(PANELS, scope).every(p => contains(p, a) && contains(p, b));
  const isSearch = el => el.type === 'search' || el.getAttribute('role') === 'searchbox'
    || /^(q|query|s|search)$|search/i.test(`${el.name || ''} ${el.id || ''}`.trim()) || !!closest(el, '[role="search"]');

  const SIGNS_IN = /\b(sign\s*in|log\s*in|login|log\s*on|continue|next|submit|verify|iniciar|ingresar|acceder|entrar|continuar|siguiente|con[eé]ct(?:ate|ar|arse)|identif[ií]ca(?:te|rse)|connexion|se\s+connecter|anmelden|einloggen)\b/i;
  const REGISTERS = /\b(sign\s*up|registr\w*|create\s+(?:an?\s+|your\s+|new\s+)?account|crear\s+cuenta|(?:change|reset|update|set)\s+(?:your\s+)?password|continue|next|submit|continuar|siguiente)\b/i;
  const OTHER_USE = /subscri|suscri|newsletter|search|buscar/i;
  const HARMLESS = /\b(show|hide|reveal|forgot|clear|cancel|back|close|mostrar|ocultar|olvid\w*|cancelar|volver|cerrar)\b/i;
  const labelOf = b => {
    const own = [b.textContent, b.value, b.getAttribute('aria-label')].filter(Boolean).join(' ').trim();
    const root = b.getRootNode();
    // (A button component's text is often slotted in from its host.)
    return own || (isRoot(root) ? root.host.textContent.trim() : '');
  };

  // The buttons of `scope` that do something (not show / forgot / cancel),
  // a button component and the control it draws counted once.
  function actionsIn(scope) {
    const list = all(ACTIONS, scope).filter(el => shown(el) && !HARMLESS.test(labelOf(el)));
    return list.filter(el => !(el.localName.includes('-') && list.filter(other => other !== el && contains(el, other)).length === 1));
  }
  // The child of the first common ancestor of `a` and `b` that holds `el`
  // has a button of its own: that side is a panel, not a field of the other's.
  function actsAlone(el, other) {
    let branch = el;
    while (parent(branch) && !contains(parent(branch), other)) branch = parent(branch);
    return branch !== el && actionsIn(branch).length > 0;
  }

  // May `a` and `b` be fields of one sign-in. In the same tree: yes, as
  // always. Across components only when it can be told: each component
  // between them only wraps its field, neither side has a button of its own,
  // and they share a form, or a close container with one button, the
  // sign-in's (a sign-up's, for new passwords), and no other form or panel.
  function pairable(a, b) {
    if (a.getRootNode() === b.getRootNode()) return true;
    if (isSearch(a) || isSearch(b)) return false;
    const [x, y] = between(a, b);
    if (![...x, ...y].every(fieldComponent)) return false;
    const form = formOf(a);
    if (form || formOf(b)) return form === formOf(b) && onePanel(form, a, b) && !actsAlone(a, b) && !actsAlone(b, a);
    if (separated(a, b)) return false;
    const wanted = [a, b].some(el => /new-password/.test(el.getAttribute('autocomplete') || '')) ? REGISTERS : SIGNS_IN;
    for (const node of above(a, 4)) {
      if (!contains(node, b)) continue;
      const actions = actionsIn(node);
      if (!actions.length) continue;
      return actions.length === 1 && wanted.test(labelOf(actions[0])) && !OTHER_USE.test(labelOf(actions[0]))
        && !actsAlone(a, b) && !actsAlone(b, a) && onePanel(node, a, b) && [...above(b, 4)].includes(node);
    }
    return false;
  }
  // May `button` act on `field`: same tree, or a component that is only a
  // button and a field's wrapper, in the same form and panel, the field's
  // side without a button of its own.
  function related(button, field) {
    if (button.getRootNode() === field.getRootNode()) return true;
    const [x, y] = between(button, field);
    return x.every(buttonComponent) && y.every(fieldComponent) && !separated(button, field) && !actsAlone(field, button);
  }
  // Two boxes of one code.
  function sameGroup(a, b) {
    if (a.getRootNode() === b.getRootNode()) return true;
    const [x, y] = between(a, b);
    return [...x, ...y].every(fieldComponent) && formOf(a) === formOf(b) && !separated(a, b);
  }
  // The ancestors of a field, up to `max` levels: the wrappers inside its own
  // field component don't count.
  function* above(el, max = Infinity) {
    let level = 0;
    for (let node = parent(el); node && level < max; node = parent(node)) {
      yield node;
      const root = node.getRootNode();
      if (!isRoot(root) || !fieldComponent(root)) level++;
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
    start, all, one, ours, text, parent, contains, closest, compare, formOf, pairable, related, sameGroup, fieldComponent, above, observe, listen, target, activeElement, byId,
    deep: () => { start(); return roots.size > 0; },
  };
})();
