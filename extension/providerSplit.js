'use strict';

// A login that mixes a site with a sign-in provider ("app.example.com" and
// "accounts.google.com" in one login) is split, only when the user confirms:
// the provider's credentials go to a login of their own (a new one, or the
// one the vault already has for that provider with the same username), and
// the site keeps its other websites and signs in with the provider. AI
// agents that use the site's login (verified on this device) get "Sign in
// with <provider>" in their access and the provider's login (only those whose
// key was checked and whose sign-in grant was approved on this device). Nothing changes
// before the user confirms. Until it's split, the MCP doesn't fill such a
// login on the provider (it answers that the user should Separate…). Agents
// are updated only when their sign-in grant was approved on this device.
//
// Needs vault.js, vaultAccounts.js, vaultKeys.js, agents.js, agentsView.js
// (sheets) and popup.js (esc, setStatus, reloadFromVault…).
const ProviderSplit = (() => {
  const norm = s => String(s || '').trim().toLowerCase();
  const providerHosts = provider => Vault.SIGN_IN_PROVIDERS[provider].hosts;
  const isOwnLogin = i => i.type === 'login' && !i.deleted;

  // What a split of `item` for `provider` would do. `items`: the vault's own
  // decrypted items. → { provider, name, providerUrls, otherUrls, matches }
  // (`matches`: the vault's logins for that provider with the same username,
  // each with what differs), or null when the login doesn't mix them.
  function plan(item, provider, items) {
    const mixed = Vault.mixedProviders(item.urls || []).find(m => m.provider === provider);
    if (!mixed) return null;
    const username = norm(Vault.getValue(item, 'username'));
    const password = Vault.getValue(item, 'password');
    const secret = item.totp?.secret || '';
    const matches = !username ? [] : items.filter(i => i.id !== item.id && isOwnLogin(i)
      && providerHosts(provider).some(h => Vault.loginCoversHost(i.urls || [], h))
      && !Vault.mixedProviders(i.urls || []).length
      && norm(Vault.getValue(i, 'username')) === username)
      .map(i => ({
        id: i.id, title: i.title || Vault.SIGN_IN_PROVIDERS[provider].name,
        passwordDiffers: !!password && !!Vault.getValue(i, 'password') && Vault.getValue(i, 'password') !== password,
        totpDiffers: !!secret && !!i.totp?.secret && i.totp.secret.replace(/\s/g, '').toUpperCase() !== secret.replace(/\s/g, '').toUpperCase(),
      }));
    return { ...mixed, matches, hasPassword: !!password, hasTotp: !!secret };
  }

  // The items to write. `choices`: { linkTo (a match id, required when there
  // are matches), keepPassword, keepTotp (also keep them in the site's login),
  // password / totp: 'provider' | 'site' (which one the provider's login keeps
  // when they differ) }. Nothing is dropped: a password the provider's login
  // no longer uses goes to its password history, a replaced 2FA secret to a
  // hidden field of it, and the site's own value stays in the site's login
  // when the provider's login keeps its own.
  // → { app, provider, created } | a string (why not)
  function build(item, p, choices, items) {
    const now = new Date().toISOString();
    const app = structuredClone(item);
    const password = Vault.getValue(item, 'password');
    const totp = item.totp?.secret ? structuredClone(item.totp) : null;
    let provider, created = false;
    const match = p.matches.length ? p.matches.find(m => m.id === choices.linkTo) : null;
    if (p.matches.length && !match) return 'pick the login to link';
    let keepPassword = !!choices.keepPassword, keepTotp = !!choices.keepTotp;
    if (match) {
      const stored = items.find(i => i.id === match.id);
      if (!stored) return 'gone';
      provider = structuredClone(stored);
      if (match.passwordDiffers && !['provider', 'site'].includes(choices.password)) return 'choose a password';
      if (match.totpDiffers && !['provider', 'site'].includes(choices.totp)) return 'choose a 2FA code';
      // The provider's sites this login held, without repeating a host it already has.
      const hosts = new Set((provider.urls || []).map(hostOf));
      for (const u of p.providerUrls) if (!hosts.has(hostOf(u))) { provider.urls = [...(provider.urls || []), u]; hosts.add(hostOf(u)); }
      const pw = Vault.getField(provider, 'password');
      if (password && pw) {
        if (!pw.value) pw.value = password;
        else if (match.passwordDiffers && choices.password === 'site') {
          provider.passwordHistory = [{ value: pw.value, changedAt: now }, ...(provider.passwordHistory || [])].slice(0, 5);
          pw.value = password;
        } else if (match.passwordDiffers) keepPassword = true; // the site's own stays with it
      }
      if (totp) {
        if (!provider.totp?.secret) provider.totp = totp;
        else if (match.totpDiffers && choices.totp === 'site') {
          provider.fields = [...(provider.fields || []), { id: crypto.randomUUID(), label: 'Previous 2FA secret', value: provider.totp.secret, kind: 'hidden', custom: true }];
          provider.totp = totp;
        } else if (match.totpDiffers) keepTotp = true;
      }
    } else {
      created = true;
      // At the end of the list, as a login added in the popup (VaultAccounts.add).
      const logins = items.filter(i => i.type === 'login');
      const position = logins.length ? Math.max(...logins.map((l, i) => l.position ?? i)) + 1 : 0;
      // Its sign-in host too, when the sites it gets don't cover it (mail.google.com alone).
      const urls = [...p.providerUrls];
      if (!providerHosts(p.provider).some(h => Vault.loginCoversHost(urls, h))) urls.push(providerHosts(p.provider)[0]);
      provider = Vault.newItem('login', { title: Vault.SIGN_IN_PROVIDERS[p.provider].name, urls, totp, position });
      Vault.getField(provider, 'username').value = Vault.getValue(item, 'username');
      Vault.getField(provider, 'password').value = password;
    }
    // The site's login: its other websites, the provider's login linked.
    app.urls = [...p.otherUrls];
    if (!keepPassword) {
      const pw = Vault.getField(app, 'password');
      if (pw) pw.value = '';
    }
    if (!keepTotp) app.totp = null;
    app.links = [...new Set([...(app.links || []), provider.id])];
    return { app, provider, created };
  }

  const hostOf = pattern => String(pattern).trim().replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').split(/[/?#]/)[0]
    .replace(/:\d+$/, '').toLowerCase().replace(/^\*\./, '').replace(/^www\./, '');
  const usesTotp = scope => scope?.kind === '2fa' || scope?.kind === 'login' || (scope?.kind === 'fields' && (scope.parts || []).includes('totp'));

  // The agents that use `itemId` (the site's login), for the sheet:
  // `agents` — may be updated here: their key checked on this device AND their
  // sign-in grant approved on this device with that same scope (the server's
  // list is never permission to encrypt more); `elsewhere` — a sign-in grant
  // this device didn't approve as listed; `unverified` — key not checked here;
  // `totpOnly` — grants that give only the 2FA code (they lose it if it moves);
  // `otherProvider` — agent id → its other logins for the provider (an agent
  // signs in with a provider only with exactly one); `failed` — the list
  // couldn't be read.
  async function agentsUsing(itemId, provider, items) {
    let data;
    try { data = await Agents.list(); } catch { return { failed: true, agents: [], elsewhere: [], unverified: [], totpOnly: [], otherProvider: {}, narrowProvider: {} }; }
    const active = (data.agents || []).filter(a => a.status === 'active');
    const signIn = active.filter(a => a.grants.some(g => g.item_id === itemId && g.scope?.kind === 'login'));
    const agents = [], elsewhere = [];
    for (const a of signIn.filter(x => x.pinned)) {
      // Listed twice: neither grant is one to build on (Agents.grant refuses it).
      if (Agents.listedTwice(a).has(itemId)) { elsewhere.push(a); continue; }
      const g = a.grants.find(x => x.item_id === itemId);
      const mine = await Agents.approvedScope(a.id, itemId);
      (mine?.kind === 'login' && Agents.sameScope(mine, g.scope) ? agents : elsewhere).push(a);
    }
    const byId = new Map(items.map(i => [i.id, i]));
    // A grant on a provider login that isn't its sign-in (only its 2FA code,
    // chosen fields): it doesn't let the agent "Sign in with" the provider.
    const narrowProvider = {};
    for (const a of agents) {
      const titles = a.grants.filter(g => g.item_id !== itemId && g.scope?.kind !== 'login').map(g => byId.get(g.item_id))
        .filter(i => i && providerHosts(provider).some(h => Vault.loginCoversHost(i.urls || [], h))).map(i => i.title || 'a login');
      if (titles.length) narrowProvider[a.id] = titles;
    }
    const otherProvider = {};
    for (const a of agents) {
      const titles = a.grants.filter(g => g.item_id !== itemId && g.scope?.kind === 'login').map(g => byId.get(g.item_id))
        .filter(i => i && providerHosts(provider).some(h => Vault.loginCoversHost(i.urls || [], h))).map(i => i.title || 'a login');
      if (titles.length) otherProvider[a.id] = titles;
    }
    return {
      failed: false, agents, elsewhere, unverified: signIn.filter(a => !a.pinned),
      totpOnly: active.filter(a => a.grants.some(g => g.item_id === itemId && g.scope?.kind !== 'login' && usesTotp(g.scope))),
      otherProvider, narrowProvider,
    };
  }

  // After the vault was written: each agent signs the site in with the
  // provider, and gets the provider's login (unless it already has it).
  // Checked again first: still approved on this device with the same scope.
  // → the names of the agents that couldn't be updated.
  async function updateAgents(agents, appItem, providerItem, provider) {
    const failed = [];
    for (const a of agents) {
      try {
        const g = a.grants.find(x => x.item_id === appItem.id);
        const mine = g && await Agents.approvedScope(a.id, appItem.id);
        if (!a.pinned || !g || g.scope?.kind !== 'login' || mine?.kind !== 'login' || !Agents.sameScope(mine, g.scope)) { failed.push(a.name); continue; }
        // Built on what this device approved (never on the server's word).
        const { from: _from, ...approvedHere } = mine;
        const sso = [...new Set([...(approvedHere.sso || []), provider])];
        await Agents.grant(a, appItem, { scope: { ...approvedHere, sso }, expiresAt: g.expires_at, askEveryTime: g.ask_every_time, commands: g.commands, baseRevision: g.revision });
        if (!a.grants.some(x => x.item_id === providerItem.id)) {
          await Agents.grant(a, providerItem, { scope: { kind: 'login' }, expiresAt: g.expires_at, askEveryTime: g.ask_every_time, createOnly: true });
        }
      } catch { failed.push(a.name); }
    }
    return failed;
  }

  const q = s => esc(String(s ?? ''));
  const names = list => q(list.map(a => a.name).join(', '));

  // The sheet: what changes, the choices, Cancel / Separate. `itemId`: the
  // site's saved login; `provider`: which provider to split out; `isDirty(id)`:
  // whether the editor holds unsaved changes to that login (the site's, or the
  // one to link): then it can't be used, so nothing typed there is lost.
  async function open(itemId, provider, { onDone, isDirty = () => false } = {}) {
    const key = await VaultKeys.getKey();
    if (!key) { setStatus('Unlock OTPilot first', false); return; }
    if (isDirty(itemId)) { setStatus('Save or discard your changes first', false); return; }
    const items = (await VaultStore.readAll(key)).items.filter(i => !i.deleted);
    const item = items.find(i => i.id === itemId);
    const p = item && plan(item, provider, items);
    if (!p) { setStatus('This login no longer mixes them', false); return; }
    const ag = await agentsUsing(itemId, provider, items);
    const name = p.name, title = item.title || 'this login';
    const linkable = p.matches.filter(m => !isDirty(m.id));
    const match1 = linkable.length === 1 && p.matches.length === 1 ? linkable[0] : null;
    // One set of radio names per login that can be linked: a choice made for
    // one never counts for another.
    const conflictHTML = (m, i) => `<div class="ps-conflict" data-for="${q(m.id)}">
      ${m.passwordDiffers ? `<div class="ag-lbl">The passwords differ. Which one does ${q(m.title)} keep?</div>
        <label class="ag-checkline"><input type="radio" name="ps-password-${i}" data-k="password" value="provider"> The one saved in ${q(m.title)}</label>
        <label class="ag-checkline"><input type="radio" name="ps-password-${i}" data-k="password" value="site"> The one from ${q(title)}</label>
        <div class="ag-note">The other one isn't lost: ${q(title)} keeps its own, or ${q(m.title)} keeps it in its password history.</div>` : ''}
      ${m.totpDiffers ? `<div class="ag-lbl">The 2FA codes differ. Which one does ${q(m.title)} keep?</div>
        <label class="ag-checkline"><input type="radio" name="ps-totp-${i}" data-k="totp" value="provider"> The one saved in ${q(m.title)}</label>
        <label class="ag-checkline"><input type="radio" name="ps-totp-${i}" data-k="totp" value="site"> The one from ${q(title)}</label>
        <div class="ag-note">The other one isn't lost: ${q(title)} keeps its own, or ${q(m.title)} keeps it in a hidden field.</div>` : ''}
    </div>`;
    const sheet = openAgentsSheet(`Separate ${name}`, `
      <div class="ag-sheet-h"><div class="ag-grow"><div class="ag-t1 ag-lg">Separate ${q(name)} from ${q(title)}</div>
        <div class="ag-t2 ag-wrap">${q(p.otherUrls.join(', '))} signs in with ${q(name)}</div></div></div>
      <div class="ag-sheet-b">
        <p class="ag-note ag-wrap">This login holds your ${q(name)} sign-in (${q(p.providerUrls.join(', '))}) and another site. Separated, the ${q(name)} credentials live in a ${q(name)} login, and ${q(title)} signs in with ${q(name)}. Nothing changes until you confirm.</p>
        ${p.matches.length ? `<div class="ag-lbl">Your vault already has a ${q(name)} login with this username</div>
          ${p.matches.map(m => `<label class="ag-checkline"><input type="radio" name="ps-link" value="${q(m.id)}"${match1 ? ' checked' : ''}${isDirty(m.id) ? ' disabled' : ''}> Link to ${q(m.title)} (no new login)${isDirty(m.id) ? ' <span class="ag-t2 ps-dirty">Save or discard your changes first</span>' : ''}</label>`).join('')}
          ${p.matches.map(conflictHTML).join('')}`
          : `<div class="ag-lbl">A new login "${q(name)}" for ${q(p.providerUrls.join(', '))}</div><div class="ag-note">With this login's username${p.hasPassword ? ', password' : ''}${p.hasTotp ? ' and 2FA code' : ''}.</div>`}
        ${p.hasPassword ? `<label class="ag-checkline ps-keep-pw"><input type="checkbox" class="ps-keep-password"> Also keep the password in ${q(title)}</label>` : ''}
        ${p.hasTotp ? `<label class="ag-checkline ps-keep-2fa"><input type="checkbox" class="ps-keep-totp"> Also keep the 2FA code in ${q(title)}</label>` : ''}
        <div class="ag-note">${q(title)} keeps ${q(p.otherUrls.join(', '))} and links to the ${q(name)} login.</div>
        ${ag.failed ? `<div class="ag-note ps-agents-failed">Couldn't read your AI agents: their access won't change here. After separating, review it in Agents.</div>` : ''}
        ${ag.agents.length ? `<div class="ag-lbl">AI agents using ${q(title)}</div>
          ${ag.agents.map(a => `<label class="ag-checkline"><input type="checkbox" class="ps-agent" value="${q(a.id)}" checked> ${q(a.name)}: sign in with ${q(name)} (gets the ${q(name)} login)</label>
            ${ag.narrowProvider[a.id] ? `<div class="ag-note ps-narrow-provider">${q(a.name)} can use only part of ${q(ag.narrowProvider[a.id].join(', '))} (not its sign-in): that isn't enough to sign in with ${q(name)}. Give it the sign-in in Agents.</div>` : ''}
            ${ag.otherProvider[a.id] ? `<div class="ag-note ps-other-provider">${q(a.name)} already has ${q(ag.otherProvider[a.id].join(', '))} for ${q(name)}: an agent signs in with ${q(name)} only with exactly one ${q(name)} login. Review it in Agents.</div>` : ''}`).join('')}` : ''}
        ${ag.elsewhere.length ? `<div class="ag-note ps-elsewhere">${names(ag.elsewhere)}: approved on another device: review it in Agents.</div>` : ''}
        ${ag.unverified.length ? `<div class="ag-note">${names(ag.unverified)}: check ${ag.unverified.length === 1 ? 'its' : 'their'} code in Agents on this device to let ${ag.unverified.length === 1 ? 'it' : 'them'} sign in with ${q(name)}.</div>` : ''}
        ${ag.totpOnly.length && p.hasTotp ? `<div class="ag-note ps-totp-only">${names(ag.totpOnly)} ${ag.totpOnly.length === 1 ? 'uses' : 'use'} this login's 2FA code: unless you keep it in ${q(title)}, ${ag.totpOnly.length === 1 ? 'it loses' : 'they lose'} it (it moves to the ${q(name)} login).</div>` : ''}
      </div>
      <div class="ag-foot"><span class="ag-grow"></span><button type="button" class="ag-btn" data-act="cancel">Cancel</button>
        <button type="button" class="ag-btn primary" data-act="split">Separate</button></div>`);
    const go = sheet.querySelector('[data-act=split]');
    const choices = () => {
      const linkTo = sheet.querySelector('input[name=ps-link]:checked')?.value;
      const box = [...sheet.querySelectorAll('.ps-conflict')].find(el => el.dataset.for === linkTo);
      return {
        linkTo,
        password: box?.querySelector('input[data-k=password]:checked')?.value,
        totp: box?.querySelector('input[data-k=totp]:checked')?.value,
        keepPassword: !!sheet.querySelector('.ps-keep-password')?.checked,
        keepTotp: !!sheet.querySelector('.ps-keep-totp')?.checked,
      };
    };
    // Only the chosen login's differences are asked, and all of them first.
    const refresh = () => {
      const c = choices();
      sheet.querySelectorAll('.ps-conflict').forEach(el => { el.hidden = el.dataset.for !== c.linkTo; });
      const m = p.matches.find(x => x.id === c.linkTo);
      go.disabled = (p.matches.length && !m) || (m?.passwordDiffers && !c.password) || (m?.totpDiffers && !c.totp);
    };
    sheet.addEventListener('change', refresh);
    refresh();
    sheet.querySelector('[data-act=cancel]').addEventListener('click', closeAgentsOverlays);
    go.addEventListener('click', async () => {
      const unlock = lockControls(sheet);
      sheet.querySelector('.ag-err')?.remove();
      const c = choices();
      const err = text => { unlock(); refresh(); sheet.querySelector('.ag-sheet-b').insertAdjacentHTML('beforeend', `<div class="ag-err">${q(text)}</div>`); };
      // Edits made in the editor meanwhile would be overwritten: never.
      if (isDirty(itemId) || (c.linkTo && isDirty(c.linkTo))) { err('Save or discard your changes first'); return; }
      const chosen = [...sheet.querySelectorAll('.ps-agent:checked')].map(i => i.value);
      let res, built;
      try {
        // Under the item lock, like every add from the popup.
        res = await navigator.locks.request('otpilot-item-limit', () => VaultAccounts.changeItems(key, all => {
          const now = all.find(i => i.id === itemId);
          // Planned again under the lock: what the user saw must still hold.
          const again = now && plan(now, provider, all.filter(i => !i.deleted));
          if (!again || JSON.stringify(again) !== JSON.stringify(p)) return 'changed';
          built = build(now, again, c, all);
          return typeof built === 'string' ? built : [built.app, built.provider];
        }));
      } catch { res = { ok: false, reason: 'error' }; }
      if (!res.ok) { err(res.reason === 'changed' ? 'This login changed meanwhile. Close and try again.' : 'Could not separate them. Nothing was changed.'); return; }
      const failed = await updateAgents(ag.agents.filter(a => chosen.includes(a.id)), built.app, built.provider, provider);
      closeAgentsOverlays();
      setStatus(failed.length ? `Separated. Couldn't update ${failed.join(', ')}: check ${failed.length === 1 ? 'its' : 'their'} access in Agents` : `Separated: ${title} signs in with ${name}`, !failed.length);
      onDone?.(built);
    });
    focusAgentsOverlay(sheet, sheet.querySelector('input:not([disabled])'));
  }

  // The editor's notice for a saved login mixing a site with a provider.
  // Separate… is off while the editor holds unsaved changes to it.
  function noticeHTML(urls) {
    return Vault.mixedProviders(urls).map(m => `<div class="ag-banner ps-notice" data-provider="${q(m.provider)}"><i class="ag-dot"></i>
      <div class="ag-grow ag-t2">This login mixes ${q(m.otherUrls.join(', '))} with ${q(m.name)}. AI agents sign in more reliably with a separate ${q(m.name)} login and "Sign in with ${q(m.name)}" here.
        <div class="ps-dirty" hidden>Save or discard your changes first</div></div>
      <button type="button" class="ag-btn sm" data-act="split-provider">Separate…</button></div>`).join('');
  }

  return { plan, build, open, noticeHTML, agentsUsing, updateAgents };
})();
