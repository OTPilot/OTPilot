'use strict';

// What OTPilot shows inside a page (frame.html): the logins to sign in with.
// Names and usernames are asked of the background here; the page and its
// content script never get them.
//
// A click counts when it's the user's own on an offer in full view: a button
// visible for half a second (IntersectionObserver v2), with the pointer or
// focus having been here, still visible a moment after the click. Where the
// browser can't tell, nothing is filled from the page.
(() => {
  const VISIBLE_MS = 500;
  const HERE_MS = 500;    // pointer resting here, or keyboard focus
  const MOVING_MS = 100;  // or a pointer seen moving here this long
  const AFTER_MS = 150;   // waited after the click, to hear of a cover
  const MIN_WIDTH = 220;
  const card = document.getElementById('card');
  const body = card.querySelector('.otpilot-login-body');
  const supported = 'IntersectionObserverEntry' in window && 'isVisible' in IntersectionObserverEntry.prototype;
  const COVERED = 'Something on this page covers OTPilot. Use the toolbar icon.';
  // (The popup keeps no sign-in waiting to be saved.)
  const COVERED_SAVE = "Something on this page covers OTPilot. Add this login from OTPilot's popup.";
  const UNSUPPORTED = "This browser can't check that OTPilot is visible. Use the toolbar icon.";
  const AGAIN = 'Click again.';
  const CHANGED = 'This login changed. Pick again.';
  const CHANGED_OFFER = 'What would be saved changed. Check it again.';
  let token = null;
  let data = null;
  let kind = null; // what this frame is for, kept while `data` is dropped

  const since = new WeakMap(); // button → visible since
  const armed = button => supported && since.has(button) && performance.now() - since.get(button) >= VISIBLE_MS;
  const observer = supported && new IntersectionObserver(entries => {
    for (const e of entries) {
      const button = e.target;
      if (e.isVisible && e.intersectionRatio >= 0.99) {
        if (!since.has(button)) since.set(button, performance.now());
        // (What tests wait for before clicking.)
        setTimeout(() => { if (armed(button)) button.dataset.armed = '1'; }, VISIBLE_MS + 20);
      } else {
        since.delete(button);
        delete button.dataset.armed;
      }
    }
  }, { trackVisibility: true, delay: 100, threshold: [0, 0.5, 0.99, 1] });

  // The mouse in this frame since `at`, moving from `from` to `to`; focus
  // here since `focused`.
  let pointer = null;
  let focused = null;
  const seen = e => {
    if (!e.isTrusted || e.pointerType !== 'mouse') return;
    const now = performance.now();
    if (!pointer) pointer = { at: now, x: e.screenX, y: e.screenY, from: null, to: null };
    else if (e.type === 'pointermove' && (e.screenX !== pointer.x || e.screenY !== pointer.y)) {
      pointer.from ??= now;
      Object.assign(pointer, { to: now, x: e.screenX, y: e.screenY });
    }
  };
  document.addEventListener('pointerover', seen, true);
  document.addEventListener('pointermove', seen, true);
  document.addEventListener('pointerout', e => { if (e.isTrusted && !e.relatedTarget) pointer = null; }, true);
  document.addEventListener('focusin', () => { focused ??= performance.now(); });
  document.addEventListener('focusout', e => { if (!e.relatedTarget) focused = null; });
  // (A touch or a pen has no pointer to rest before it taps.)
  const settledHere = e => {
    const now = performance.now();
    if (e.detail === 0) return focused !== null && now - focused >= HERE_MS;
    if (e.pointerType && e.pointerType !== 'mouse') return true;
    return !!pointer && (now - pointer.at >= HERE_MS || pointer.to - pointer.from >= MOVING_MS);
  };

  const ask = msg => chrome.runtime.sendMessage({ ...msg, token }).catch(() => null);
  const close = dismissed => ask({ action: 'uiClose', dismissed });
  card.querySelector('.otpilot-overlay-close').addEventListener('click', e => {
    if (!e.isTrusted) return;
    ask({ action: 'uiRetire' });
    if (kind === 'save') dismiss(); else close(true);
  });
  observer?.observe(card.querySelector('.otpilot-overlay-close'));
  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape' || !e.isTrusted || e.isComposing) return;
    ask({ action: 'uiRetire' });
    if (['dropdown', 'answer', 'generate'].includes(data?.kind)) close(data.kind === 'generate');
    else if (kind === 'save') dismiss();
  });
  new ResizeObserver(() => { if (token && !card.hidden) ask({ action: 'uiSize', height: card.offsetHeight }); }).observe(card);

  const covered = () => (kind === 'save' ? COVERED_SAVE : COVERED);

  // A button any trusted click works (closing, putting off): seen like the
  // others, only not required to be.
  function plain(className, text, act) {
    const el = make('button', className, text);
    el.type = 'button';
    el.addEventListener('click', e => { if (e.isTrusted) act(); });
    observer?.observe(el);
    return el;
  }

  const make = (tag, className, text) => {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (text !== undefined) el.textContent = text;
    return el;
  };
  // Over the header: the rows never move under the pointer.
  function warn(text) {
    const header = card.querySelector('header');
    let el = header.querySelector('.warn');
    if (!el) { el = make('div', 'warn'); el.setAttribute('role', 'alert'); header.append(el); }
    el.textContent = text;
  }
  // Still in view after the click, long enough to have heard otherwise.
  async function stillSeen(el) {
    const from = since.get(el);
    await ask({ action: 'uiSettle' });
    await new Promise(r => setTimeout(r, AFTER_MS));
    return from !== undefined && since.get(el) === from && el.isConnected;
  }
  // A button that acts only on a click the user can see he's making.
  let busy = false;
  function button(className, act) {
    const el = make('button', className);
    el.type = 'button';
    const attempt = async e => {
      if (!e.isTrusted || busy) return;
      // When the user clicked, not when it's handled.
      const at = Date.now() - (performance.now() - e.timeStamp);
      card.querySelector('.warn')?.remove();
      if (!supported) warn(UNSUPPORTED);
      else if (!since.has(el) || window.innerWidth < MIN_WIDTH) warn(covered());
      else if (!armed(el) || !settledHere(e)) warn(AGAIN);
      else {
        busy = true;
        try {
          if (await stillSeen(el)) await act(el, at);
          else warn(covered());
        } finally { busy = false; }
      }
    };
    el.addEventListener('click', attempt);
    // (A key on another field of the card that presses this button.)
    el.dispatchKey = e => attempt({ isTrusted: e.isTrusted, detail: 0, timeStamp: e.timeStamp });
    observer?.observe(el);
    return el;
  }

  // `shown`: the row that was clicked. It fills what it says, or nothing: the
  // background refuses when the login is no longer like that.
  async function pick(shown, at) {
    const res = await ask({ action: 'uiPick', at, draw: data?.draw, id: shown.id, name: shown.name, username: shown.username });
    if (res?.changed) { await hello(); warn(CHANGED); }
    else if (res?.late) warn(AGAIN);
    else if (res?.covered) warn(COVERED);
    else if (!res?.ok) warn('OTPilot could not fill this login');
    return res;
  }

  // ── Saving a sign-in ──────────────────────────────────────────────────
  // Everything about it is drawn here. The card has one height whatever it
  // says (the page sees the frame's size).
  let capture = null;  // the sign-in on offer
  let typed = null;    // the name typed, kept if drawn again
  let asNew = false;   // "Save as new" opened the name
  const dismiss = () => ask({ action: 'uiSave', capture: capture ?? '', choice: 'dismiss' }).then(() => close(true));

  function renderSave() {
    const { offer, state, gone } = data;
    card.classList.add('save');
    if (!offer) {
      // Saved already, or too late to save: said here (the page can't read
      // it), not closed.
      if (!capture) { close(false); return; }
      const done = plain('otpilot-save-later quiet', 'Close', () => close(true));
      body.append(make('div', 'otpilot-save-title', gone === 'saved' ? 'There is nothing new to save.'
        : 'Too late to save this sign-in. Sign in again to save it.'), done);
      return;
    }
    if (capture !== offer.id) { typed = null; asNew = false; }
    capture = offer.id;
    // Nothing is saved by unlocking: the offer is drawn again.
    if (state === 'locked') {
      lockView(['Unlock OTPilot to save your ', `${offer.host} login.`]);
      return;
    }
    const candidates = offer.kind === 'update' ? offer.candidates || [] : [];
    const first = candidates[0];
    const title = make('div', 'otpilot-save-title');
    const says = (before, strong) => title.replaceChildren(before, make('b', '', strong), '?');
    if (offer.kind !== 'update') says('Save this login for ', offer.host);
    else if (offer.addsSite) { says('Use ', offer.name || offer.host); title.lastChild.textContent = ' to sign in here too?'; }
    else if (offer.extrasOnly) says('Update ', offer.name || offer.host);
    else if (candidates.length > 1) says('Update a login for ', offer.host);
    else if (first && !first.username && offer.username) says('Add this username and password to ', offer.name || offer.host);
    else says('Update the password for ', offer.name || offer.host);
    body.append(title);
    if (offer.username) body.append(make('div', 'note otpilot-save-username', `Username: ${offer.username}`));
    // The name of a new login (asked only for one).
    const naming = make('div', 'otpilot-save-naming');
    let name = null;
    const addName = () => {
      name = make('input', 'otpilot-save-name');
      name.type = 'text';
      name.id = 'otpilot-save-name';
      name.maxLength = 60;
      name.placeholder = 'Login name';
      name.autocomplete = 'off';
      name.value = typed ?? (offer.suggestedName || offer.host || '');
      name.addEventListener('input', () => { typed = name.value; });
      // Enter in the name: the same rules as a click on Save.
      name.addEventListener('keydown', e => {
        if (!e.isTrusted || e.key !== 'Enter' || e.isComposing) return;
        e.preventDefault();
        save.dispatchKey(e);
      });
      const label = make('label', 'note', 'Login name:');
      label.htmlFor = name.id;
      naming.append(label, name);
    };
    body.append(naming);

    let picker = null;
    if (candidates.length > 1) {
      picker = make('select', 'otpilot-save-target');
      for (const c of candidates) {
        const option = make('option', '', c.username ? `${c.name || offer.host} — ${c.username}` : (c.name || offer.host));
        option.value = c.id;
        picker.append(option);
      }
      body.append(picker);
    }
    const chosen = () => candidates.find(c => c.id === picker?.value) || first;
    // What saving into the chosen login (or a new one) writes besides the
    // password: drawn for that one, and again when it changes.
    const effects = () => (offer.kind === 'new' || asNew ? offer.created : chosen()?.effects) || {};
    const extras = make('div', 'note otpilot-save-extras');
    const replaces = make('div', 'note otpilot-save-replaces');
    const username = make('div', 'note otpilot-save-adds-user', 'Adds the username');
    const site = make('div', 'note otpilot-save-site');
    const questions = n => (n === 1 ? '1 security question' : `${n} security questions`);
    const showEffects = () => {
      const e = effects();
      const also = [...(e.extras || []), ...(e.added ? [questions(e.added)] : [])];
      extras.textContent = also.length ? `Also remembers for next time: ${also.join(', ')}` : '';
      extras.hidden = !also.length;
      replaces.textContent = e.updated ? `Updates ${questions(e.updated)}` : '';
      replaces.hidden = !e.updated;
      username.hidden = !e.username;
      // A website besides the one the title names is always said.
      const sites = (e.sites || []).join(', ');
      site.textContent = sites ? `${offer.kind === 'new' || asNew ? 'Also saves it for' : 'Also adds'} ${sites}` : '';
      site.hidden = !sites;
    };
    picker?.addEventListener('change', showEffects);
    body.append(replaces, site, username, extras);

    const send = (choice, at) => {
      const isNew = choice === 'new' || offer.kind === 'new';
      const c = chosen();
      return saveChoice({
        choice, at, capture: offer.id,
        ...(choice === 'save' && offer.kind === 'update' ? { target: c?.id } : {}),
        ...(isNew ? { name: name.value.trim() } : {}),
        shown: { kind: offer.kind, name: c?.name, username: c?.username, effects: effects().key },
      });
    };
    const row = make('div', 'row');
    const save = button('otpilot-save-confirm', (el, at) => send(asNew ? 'new' : 'save', at));
    save.textContent = offer.kind === 'update' ? 'Update' : 'Save';
    row.append(save);
    const openName = () => {
      asNew = true;
      addName();
      if (picker) picker.hidden = true;
      title.replaceChildren('Save a new login for ', make('b', '', offer.host), '?');
      save.textContent = 'Save';
      other.hidden = true;
      showEffects();
      name.focus();
      name.select();
    };
    let other = null;
    if (offer.kind === 'update') {
      other = plain('otpilot-save-new quiet', 'Save as new', openName);
      row.append(other);
    }
    row.append(plain('otpilot-save-later quiet', 'Not now', dismiss));
    if (offer.kind === 'new') {
      const never = button('otpilot-save-never quiet', (el, at) => saveChoice({ choice: 'never', at, capture: offer.id }));
      never.textContent = 'Never';
      never.title = `Never offer to save logins on ${offer.host}`;
      row.append(never);
    }
    body.append(row);
    if (offer.kind === 'new') addName();
    else if (asNew) openName();
    showEffects();
  }
  async function saveChoice(msg) {
    const res = await ask({ action: 'uiSave', ...msg, draw: data?.draw });
    if (res?.changed) { await hello(); warn(CHANGED_OFFER); }
    else if (res?.late) warn(AGAIN);
    else if (res?.covered) warn(COVERED_SAVE);
  }

  function render() {
    body.textContent = '';
    if (data.kind === 'save') {
      renderSave();
      card.hidden = false;
      ask({ action: 'uiSize', height: card.offsetHeight });
      return;
    }
    if (FrameViews[data.kind]) {
      FrameViews[data.kind](data, view);
      card.hidden = false;
      ask({ action: 'uiSize', height: card.offsetHeight });
      return;
    }
    const { state, logins, host } = data;
    if (state === 'locked') {
      const name = logins.length === 1 ? logins[0].name : logins.length ? `${logins.length} logins` : '';
      lockView(name ? ['Unlock OTPilot to fill your ', `${name} login.`] : ['Unlock OTPilot to fill ', 'your credentials.'],
        // The one login there was, and still the only one: filled.
        (next, id) => {
          const login = next.logins.find(l => l.id === id);
          if (login && next.logins.length === 1) takeWhenSeen('.otpilot-login-choice', at => pick(login, at));
        });
    } else if (!logins.length) {
      // An offer that opened on its own has nothing left to offer.
      if (data.kind === 'offer') { close(false); return; }
      body.append(make('div', 'otpilot-login-none note', `No saved login for ${host}. OTPilot offers to save it after you sign in.`));
    } else {
      body.append(make('div', 'note', 'Sign in with'));
      for (const login of logins) {
        const choice = button('otpilot-login-choice', (el, at) => pick(login, at));
        const sub = [login.username, login.hasPassword === false ? 'no password saved' : ''].filter(Boolean).join(' · ');
        // Always two lines: every row is as tall as the others.
        choice.append(make('div', 'name', login.name), make('div', 'sub', sub || '\u00a0'));
        body.append(choice);
      }
    }
    card.hidden = false;
    ask({ action: 'uiSize', height: card.offsetHeight });
  }

  // Only the answer to the latest question is drawn: one asked before a lock
  // or an edit may arrive after the one asked after it. Drawn again only when
  // something shown differs (new buttons must be seen again before a click).
  let asked = 0;
  async function hello() {
    const mine = ++asked;
    const res = await ask({ action: 'uiHello' });
    if (mine !== asked) return true; // a newer question draws
    if (!res?.kind || res.state === 'setup') return false;
    const same = data && JSON.stringify(res) === JSON.stringify(data);
    data = res;
    kind = res.kind;
    if (!same) render();
    return true;
  }

  // What the views (frameViews.js) draw with.
  const view = {
    body, card, ask, make, button, plain, warn, lockView, takeWhenSeen,
    AGAIN, covered: () => covered(),
    // A view's button: the click rules, then the background.
    async act(act, at, args = {}) {
      const res = await ask({ action: 'uiAct', act, at, draw: data?.draw, ...args });
      if (res?.late) warn(AGAIN);
      else if (res?.covered) warn(covered());
      else if (res?.changed) { data = null; await hello(); warn('This changed. Pick again.'); }
      return res;
    },
    close: () => close(true),
    // Asked again, and drawn again whatever it answers.
    redraw() { data = null; hello(); },
  };

  // Locked: what will happen and a button that opens OTPilot's popup, where
  // the password is typed. `then(data, id)`: what goes on once unlocked there.
  let waiting = null;
  function lockView(intro, then) {
    const note = make('div', 'otpilot-login-locked');
    // One line each: the height never depends on a name.
    for (const line of intro) note.append(make('span', 'line', line));
    const unlock = button('otpilot-login-unlock', async (el, at) => {
      const res = await view.act('unlock', at);
      if (res?.ok) waiting = then || (() => {});
    });
    unlock.textContent = 'Unlock OTPilot';
    body.append(note, unlock);
  }
  // The one choice there is, taken once it can be seen (after the unlock).
  // Too soon for the page (`late`): seen and taken once more.
  async function takeWhenSeen(selector, act) {
    for (let i = 0; i < 2; i++) {
      const el = body.querySelector(selector);
      if (!el || !(await whenArmed(el))) return;
      const at = Date.now();
      if (!(await stillSeen(el)) || !(await act(at))?.late) return;
      await new Promise(r => setTimeout(r, 600));
      card.querySelector('.warn')?.remove();
    }
  }
  async function goOn() {
    const res = await ask({ action: 'uiContinue' });
    const then = waiting;
    if (!res?.ok || !then) return;
    waiting = null;
    // (An answer still on its way may be the locked one.)
    for (let i = 0; i < 20 && (await hello()); i++) {
      if (data?.state !== 'locked') { then(data, res.id); return; }
      await new Promise(r => setTimeout(r, 100));
    }
  }
  const whenArmed = async el => {
    for (let i = 0; i < 30 && el.isConnected; i++) {
      if (armed(el)) return true;
      await new Promise(r => setTimeout(r, 100));
    }
    if (el.isConnected) warn(supported ? COVERED : UNSUPPORTED);
    return false;
  };

  // Only the page that framed us can post here; only the content script knows
  // a token the background knows.
  window.addEventListener('message', async e => {
    if (!e.isTrusted || token || e.source !== window.parent || typeof e.data?.otpilotUi !== 'string') return;
    token = e.data.otpilotUi;
    if (!(await hello())) token = null;
  });
  // Locked, unlocked or edited meanwhile (another tab, the popup, auto-lock,
  // a sync): asked again.
  let again = 0;
  chrome.storage.onChanged.addListener((changes, area) => {
    if (!token) return;
    // Unlocked in OTPilot's popup for what was asked here.
    if (area === 'session' && changes[`unlockGo:${token}`]?.newValue) goOn();
    const keys = Object.keys(changes);
    if (area === 'session' && changes.vaultKeyUnlocked && changes.vaultKeyUnlocked.newValue === undefined) {
      // Locked: the names go at once.
      // (A save offer's typed name stays.)
      data = null;
      body.textContent = '';
      hello();
    } else if (area === 'session' ? keys.some(k => ['vaultKeyUnlocked', 'collectionKeys', 'shareKeys'].includes(k))
      : keys.some(k => k === 'vaultIndex' || /^(vi|vt|cr|sr):/.test(k))) {
      clearTimeout(again);
      again = setTimeout(hello, 100);
    }
  });
  chrome.storage.local.get('theme', d => { if (d.theme) document.body.dataset.theme = d.theme; });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.theme) document.body.dataset.theme = changes.theme.newValue || '';
  });
})();
