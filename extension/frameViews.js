'use strict';

// The views of OTPilot's frame (frame.js) besides signing in and saving:
// each draws what the background answered (uiBroker.js UI_KINDS); its buttons
// go back to it through `view.act`, by the frame's click rules.
// The code just added, to type into the site: copied here, never in the page.
function added({ shown, code, duplicate, siteNotSaved }, view) {
  const { body, make, button } = view;
  const said = duplicate ? 'Already in OTPilot' : `${shown} added`;
  body.append(make('div', 'note otpilot-save-title', code ? `${said} — copy your code:` : duplicate ? said : `${said} to OTPilot`));
  if (code) {
    const row = make('div', 'row');
    const copy = button('otpilot-copy-code', async el => {
      try { await navigator.clipboard.writeText(code); el.textContent = 'Copied!'; setTimeout(view.close, 1200); }
      catch { view.warn('Clipboard unavailable'); }
    });
    copy.textContent = 'Copy';
    row.append(make('span', 'otpilot-reveal-code', `${code.slice(0, 3)} ${code.slice(3)}`), copy);
    body.append(row);
    setTimeout(view.close, 15_000);
  }
  // The login doesn't cover this site, and a page can't widen it.
  if (siteNotSaved) body.append(make('div', 'note', `${siteNotSaved} isn't saved for ${shown}. To add it, use Fill Page in OTPilot.`));
}

const FrameViews = {
  // An API key the page shows: saved as a new credential, or over one.
  apikey(data, view) {
    const { body, make, button, plain, card } = view;
    card.classList.add('fixed', 'tall');
    const { host, state, never, exists, mask } = data;
    const root = make('div', 'otpilot-apikey-root');
    body.append(root);
    const done = () => {
      root.textContent = '';
      root.append(make('div', 'otpilot-apikey-exists otpilot-suggest-title', 'Already saved in OTPilot'),
        plain('otpilot-apikey-close quiet', 'Close', () => view.close()));
    };
    if (never || (state !== 'locked' && state !== 'unlocked')) { view.close(); return; }
    if (state === 'locked') {
      view.lockView(['Unlock OTPilot to save your ', `${host} API key.`]);
      return;
    }
    if (exists) { done(); return; }
    const title = make('div', 'otpilot-apikey-title otpilot-suggest-title');
    title.append('Save this API key from ', make('b', '', host), '?');
    root.append(title);
    if (view.note) { root.append(make('div', 'otpilot-apikey-note note', view.note)); view.note = ''; }

    // This site's API credentials: save as new (the default) or replace one's key.
    const select = (className, first, options) => {
      const el = make('select', className);
      for (const [value, text] of [['', first], ...options]) {
        const o = make('option', '', text);
        o.value = value;
        el.append(o);
      }
      return el;
    };
    const apiItems = data.apiItems || [];
    const target = apiItems.length ? select('otpilot-apikey-target otpilot-save-target', 'Save as a new API key',
      apiItems.map(i => [i.id, `Replace the key in: ${i.name || host}`])) : null;
    if (target) root.append(target);

    const name = make('input', 'otpilot-apikey-name otpilot-save-name');
    name.type = 'text';
    name.maxLength = 120;
    name.placeholder = 'Name';
    name.setAttribute('aria-label', 'Name');
    name.autocomplete = 'off';
    name.value = view.typed ?? data.name;
    name.addEventListener('input', () => { view.typed = name.value; });
    root.append(name, make('div', 'otpilot-apikey-masked note', mask));

    // Linking to the site's login: one → ticked; several → "Don't link".
    const logins = data.logins || [];
    let linkTo = () => '';
    let link = null;
    if (logins.length === 1) {
      link = make('label', 'otpilot-apikey-link');
      const box = make('input');
      box.type = 'checkbox';
      box.checked = true;
      link.append(box, make('span', 'otpilot-apikey-link-text', `Link to your saved ${host} login`));
      root.append(link);
      linkTo = () => (box.checked ? logins[0].id : '');
    } else if (logins.length > 1) {
      link = select('otpilot-apikey-link otpilot-save-target', "Don't link",
        logins.map(l => [l.id, l.username ? `Link to: ${l.name || host} — ${l.username}` : `Link to: ${l.name || host}`]));
      root.append(link);
      linkTo = () => link.value;
    }

    const row = make('div', 'row');
    const save = button('otpilot-apikey-save otpilot-primary', async (el, at) => {
      const replace = target?.value || '';
      const res = await view.act('save', at, { name: name.value.trim(), linkTo: replace ? '' : linkTo(), replace });
      if (res?.exists) done();
      else if (res?.link || res?.replace) {
        view.note = res.link ? 'That login changed. Pick again.' : 'That API key changed. Pick again.';
        view.redraw();
      }
    });
    save.textContent = 'Save';
    const never_ = button('otpilot-apikey-never quiet', (el, at) => view.act('never', at));
    never_.textContent = 'Never';
    never_.title = `Never offer to save API keys on ${host}`;
    row.append(save, plain('otpilot-apikey-later quiet', 'Not now', () => view.close()), never_);
    root.append(row);

    // Replacing a key: no new item (no name, no link).
    target?.addEventListener('change', e => {
      if (!e.isTrusted) return;
      const replacing = !!target.value;
      name.hidden = replacing;
      if (link) link.hidden = replacing;
      save.textContent = replacing ? 'Update' : 'Save';
    });
  },

  // A security question the page asks: fill the answer saved in a login.
  answer(data, view) {
    const { body, make, button, card } = view;
    card.classList.add('fixed');
    const { state, logins } = data;
    const pick = (at, id) => view.act('answer', at, { id });
    if (state === 'locked') {
      view.lockView(['Unlock OTPilot to ', 'fill your answer.'], next => {
        if (next.logins.length === 1) view.takeWhenSeen('.otpilot-answer-choice', at => pick(at, next.logins[0].id));
      });
      return;
    }
    if (!logins.length) {
      body.append(make('div', 'otpilot-answer-none note', 'No saved answer for this question. Add it to the login in OTPilot (Security questions).'));
      return;
    }
    body.append(make('div', 'note', 'Fill the answer saved in'));
    for (const login of logins) {
      const choice = button('otpilot-answer-choice otpilot-login-choice', (el, at) => pick(at, login.id));
      choice.append(make('div', 'name', login.name), make('div', 'sub', login.username || '\u00a0'));
      body.append(choice);
    }
  },
  // A strong password for a new-password field, made here.
  generate(data, view) {
    const { body, make, button, plain, card } = view;
    card.classList.add('fixed', 'short');
    const shown = make('div', 'otpilot-gen-value');
    let options = {};
    const renew = () => { shown.textContent = Generator.generate({ ...options, mode: 'password' }); };
    chrome.storage.local.get('generatorOptions', d => { options = d.generatorOptions || {}; renew(); });
    const use = button('otpilot-gen-use otpilot-primary', (el, at) => view.act('use', at, { value: shown.textContent }));
    use.textContent = 'Use';
    const again = plain('otpilot-gen-again quiet', 'New', renew);
    const row = make('div', 'row');
    row.append(use, again);
    body.append(make('div', 'otpilot-suggest-title', 'Use a strong password?'), shown, row);
  },

  // An emailed code waiting to be filled (never shown).
  email(data, view) {
    const { body, make, button } = view;
    const row = make('div', 'row');
    const fill = button('otpilot-fill-btn', (el, at) => view.act('fill', at));
    fill.textContent = 'Fill';
    row.append(make('span', 'who', '📧 Email code ready'), fill);
    body.append(row);
  },

  // A 2FA code the page shows: add it to a login, or as a new account.
  suggest(data, view) {
    const { body, make, button, plain, card } = view;
    card.classList.add('fixed');
    const { state, name, candidates } = data;
    if (view.added) { added(view.added, view); return; }
    const add = async (at, attachTo) => {
      const res = await view.act('add', at, attachTo ? { attachTo } : {});
      if (res?.ok) { view.added = res; body.textContent = ''; added(res, view); }
      else if (res && !res.late && !res.covered) view.warn('Could not save. Try again.');
      return res;
    };
    if (state === 'locked') {
      view.lockView(['Unlock OTPilot to add the ', `2FA code for ${name}.`], next => {
        // Nothing to pick: added right away.
        if (!next.candidates.length) view.takeWhenSeen('.otpilot-primary', at => add(at));
      });
      return;
    }
    const label = c => (c.username ? `${c.name || data.host} — ${c.username}` : (c.name || data.host));
    const title = make('div', 'otpilot-suggest-title');
    const row = make('div', 'row');
    const later = plain('otpilot-secondary quiet', 'Not now', () => view.close());
    if (!candidates.length) {
      title.append('Save ', make('b', '', name), ' to OTPilot?');
      const primary = button('otpilot-primary', (el, at) => add(at));
      primary.textContent = 'Add account';
      row.append(primary, later);
      body.append(title, row);
      return;
    }
    const one = candidates.length === 1 ? candidates[0] : null;
    title.append('Add this 2FA code to ', one ? make('b', '', label(one)) : 'one of your logins for this site', '?');
    body.append(title);
    let picker = null;
    if (!one) {
      picker = make('select', 'otpilot-attach-target otpilot-save-target');
      for (const c of candidates) {
        const option = make('option', '', label(c));
        option.value = c.id;
        picker.append(option);
      }
      body.append(picker);
    }
    const attach = button('otpilot-primary otpilot-attach', (el, at) => add(at, one?.id || picker.value));
    attach.textContent = 'Add to login';
    const asNew = button('otpilot-save-new quiet', (el, at) => add(at));
    asNew.textContent = 'Save as new';
    row.append(attach, asNew, later);
    body.append(row);
  },

  // 2FA codes of the page's accounts: fill or copy one.
  codes(data, view) {
    const { body, make, button, card } = view;
    const { state, accounts } = data;
    card.classList.add('codes');
    if (state === 'locked') {
      const name = accounts.length === 1 ? accounts[0].name : '';
      view.lockView(['Unlock OTPilot to fill your ', name ? `${name} 2FA code.` : '2FA code.'], (next, id) => {
        // The one account the window named, and still the only one: filled.
        if (id && next.accounts.length === 1 && next.accounts[0].id === id) {
          view.takeWhenSeen('.otpilot-fill-btn', at => view.act('fill', at, { id }));
        }
      });
      return;
    }
    if (!accounts.length) { view.close(); return; }
    body.append(make('div', 'note', accounts.length > 1 ? 'Multiple accounts for this site' : 'Fill your 2FA code?'));
    for (const account of accounts) {
      const row = make('div', 'otpilot-picker-row');
      const who = make('div', 'who');
      who.append(make('div', 'name', account.name), make('div', 'sub', account.email || '\u00a0'));
      const fill = button('otpilot-fill-btn', (el, at) => view.act('fill', at, { id: account.id }));
      fill.textContent = 'Fill';
      const copy = button('otpilot-copy-btn quiet', async (el, at) => {
        const res = await view.act('copy', at, { id: account.id });
        if (!res?.code) return;
        try { await navigator.clipboard.writeText(res.code); el.textContent = 'Copied'; }
        catch { view.warn('Clipboard unavailable'); }
      });
      copy.textContent = 'Copy';
      row.append(who, fill, copy);
      body.append(row);
    }
  },
};
