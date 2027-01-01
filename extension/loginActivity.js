// Existing MCP activity sentences, not new telemetry. Unknown/old detail is
// still displayed as text but never asks the user for help.
const LoginActivity = (() => {
  const help = Object.freeze({
    'the site didn\'t answer in time': 'Check whether the site answered before trying again.',
    'no sign-in form': 'Open the site and check where its sign-in form starts.',
    'bot check': 'Complete the human check yourself in your browser.',
    '2FA step it can\'t fill': 'Check the verification step on the site. If it offers an authenticator app, you can choose it yourself.',
    'no 2FA code allowed': 'Check the login’s authenticator setup and this agent’s permission for this login only.',
    'only the 2FA code allowed': 'Sign in yourself or review the agent’s permission for this login in OTPilot.',
    'still asking (wrong password?)': 'Check the sign-in form and saved login before trying again.',
    'window closed': 'Open the site yourself if you still need to sign in.',
    'stopped at the sign-in provider': 'Check the provider’s page. Review any permissions yourself before consenting. If the login holds the provider (Google, GitHub) beside the site, open it in Vault and choose Separate…, then let the agent sign in with that provider.',
    'the site sent a code by email or SMS': 'Check the destination shown by the site and complete the email or SMS step yourself. Never share the code or link in chat.',
    'the site asks for a recovery code': 'Complete recovery yourself. To keep the site’s recovery codes, save them in this login (Edit, then + Recovery code). Never share a recovery code in chat.',
    'the site limited sign-ins for now': 'Wait until the site lifts the sign-in limit. Do not retry automatically.',
    'the site said the password is wrong': 'Check the saved login in Vault before trying again.',
    'the site answered with an error': 'Check the site in your own browser.',
    'sign-in ended on an uncovered host': 'The sign-in ended on a site this login doesn’t cover. If it belongs to the same app, add it to the login’s websites, then try again.',
    'cancelled before it finished': 'The sign-in was cancelled before it finished. Ask the agent to try again if you still need it.',
    'the agent didn\'t check back in time': 'The agent stopped waiting for the sign-in. Ask it to try again if you still need it.',
    'the access changed during sign-in': 'This agent’s access to the login changed while it was signing in. Check what it can use, then ask it to try again.',
    'no private folder for the session': 'OTPilot couldn’t get a private folder ready for the session on the agent’s computer, so it didn’t start signing in. Ask the agent why. Check there’s free disk space and that no antivirus or other program is using the .otpilot folder in its home folder, and only then that folder’s permissions. Then ask it to try again.',
    'no browser to sign in with': 'Install Google Chrome on the agent’s computer, then ask it to try again.',
    'the browser failed': 'The browser on the agent’s computer failed. Open Chrome there once to check it works, then ask it to try again.',
    'the user hasn\'t approved it yet': 'The agent’s request wasn’t answered yet. Check Requests, or ask the agent to try again.',
    'the user denied it': 'The request was denied or ran out unanswered. If you want it to sign in, ask it to try again and allow it.',
    'OTPilot couldn\'t be reached': 'Check the connection on the agent’s computer, then ask it to try again.',
    'ended before it started': 'The sign-in was cancelled, or its app closed or stopped waiting, before OTPilot could go on with it. Ask the agent to try again if you still need it. On the Free plan, one stopped at the last moment may already have counted as a use.',
    'the session couldn\'t be saved': 'The agent signed in, but its session couldn’t be saved on its computer, so it didn’t get it. Ask the agent why. Check there’s free disk space and that no antivirus or other program is using the .otpilot folder in its home folder, and only then that folder’s permissions. Then ask it to try again.',
    'no website it can sign in at': 'Check the login’s websites in Vault: it needs an https address (http only on the agent’s own computer).',
    'nothing to sign in with': 'The login gives this agent no password, 2FA code or sign-in provider. Check what it holds and what the agent may use.',
  });
  // What an entry says instead of "Tried to sign in to": not started where the
  // password never went in, not saved where the session was lost.
  const unused = Object.freeze({
    'no private folder for the session': ['No session saved for', 'No session saved'],
    'the session couldn\'t be saved': ['Couldn’t save the session for', 'Couldn’t save a session'],
    ...Object.fromEntries(['no browser to sign in with', 'the user hasn\'t approved it yet', 'the user denied it',
      'OTPilot couldn\'t be reached', 'ended before it started',
      'no website it can sign in at', 'nothing to sign in with'].map(why => [why, ['Didn’t start signing in to', 'Didn’t start a sign-in']])),
  });
  // Of those, the ones that leave the agent's "last used" as it was (the API's NOT_A_USE).
  const notAUse = new Set(['no private folder for the session', 'the user hasn\'t approved it yet', 'the user denied it',
    'OTPilot couldn\'t be reached', 'ended before it started']);
  // What the user can do something about: Agents → Requests → "Needs your
  // help" says what happened and only what's still missing, with one button.
  // Every step must exist in this extension and in the agent's OTPilot (mcp/),
  // older ones included.
  const visibleWindow = task => [`Tell the agent: “open a visible window, I’ll ${task}”.`];
  // `wait`: how long the window waits, said only of an OTPilot that does (waits()).
  const inWindow = (what, wait) => `${what} in the window that opens on the agent’s computer${wait}. Never paste it in the chat.`;
  // The visible window waits 3 minutes since MCP 0.3.20 (35 s before).
  const waits = agent => {
    const [major, minor, patch] = String(agent.mcp_version || '').split('.').map(Number);
    return major > 0 || minor > 3 || (minor === 3 && patch >= 20) ? ' (it waits up to 3 minutes)' : '';
  };
  const tryAgain = 'Then ask the agent to try again.';
  const inVault = { act: 'vault', label: 'Open in Vault' };
  // `steps` and `button` as they are; `check` reasons are worked out from what
  // the agent may use and what the login holds (advise). `owner`: what to ask
  // of the owner of a login shared to view only.
  const stuck = Object.freeze({
    'the site sent a code by email or SMS': { what: 'The site sent a code by email or SMS.',
      steps: wait => [...visibleWindow('type the code'), inWindow('Type the code', wait)] },
    'the site asks for a recovery code': { what: 'The site asks for a recovery code.',
      steps: wait => [...visibleWindow('type the recovery code'), inWindow('Type one of your recovery codes', wait)], button: inVault },
    'bot check': { what: 'The site showed a human check (captcha).',
      steps: wait => [...visibleWindow('solve the check'), `Solve it in the window that opens on the agent’s computer${wait}.`] },
    '2FA step it can\'t fill': { what: 'The site asks for a verification step OTPilot can’t fill.',
      steps: wait => [...visibleWindow('finish the verification'), `Finish it in the window that opens on the agent’s computer${wait}. Never paste a code in the chat.`] },
    'stopped at the sign-in provider': { what: 'It stopped at the sign-in provider (Google or GitHub).', check: 'provider' },
    'no 2FA code allowed': { what: 'The site asks for a 2FA code this agent doesn’t have.', check: 'totp' },
    'only the 2FA code allowed': { what: 'The site asks for a password this agent doesn’t have.', check: 'password' },
    'nothing to sign in with': { what: 'This agent got no password, 2FA code or sign-in provider for the login.', check: 'any' },
    'no website it can sign in at': { what: 'The login has no website OTPilot can sign in at.',
      steps: ['Add the sign-in page’s https address to the login’s websites in Vault (http only for the agent’s own computer).', tryAgain], button: inVault,
      owner: 'add the sign-in page’s address to the login’s websites' },
    'still asking (wrong password?)': { what: 'The site kept showing its sign-in form.',
      steps: ['Check the username and password saved in Vault.', 'If they’re right, ask the agent to open a visible window and check what the site says.', tryAgain], button: inVault,
      owner: 'check the username and password saved in this login' },
    'the site said the password is wrong': { what: 'The site said the password is wrong.',
      steps: ['Sign in yourself to check the password, and save the right one in Vault.', tryAgain], button: inVault,
      owner: 'check the password and save the right one' },
    'sign-in ended on an uncovered host': { what: 'The sign-in ended on a site this login doesn’t cover.',
      steps: ['Ask the agent which address it ended on.', 'If it’s part of the same app, add that address to the login’s websites in Vault.', tryAgain], button: inVault,
      owner: 'add the address the agent ended on (ask the agent which) to the login’s websites, if it’s part of the same app' },
  });

  const READY = { what: 'Ready: ask the agent to try again.', steps: [] };
  const expired = g => !!g.expires_at && Date.parse(g.expires_at) - Date.now() < 30_000;
  const partsIn = scope => (Agents.validScope(scope) ? Agents.partsOf(scope) : []);
  // What the agent's OTPilot takes as a sign-in (allows() in mcp/src/grants.ts).
  const signsIn = scope => scope.kind === 'login'
    || (scope.kind === 'fields' && partsIn(scope).includes('urls') && partsIn(scope).includes('f:password'));
  const orList = names => names.join(' or ');

  // The one thing still missing for case `c` (`agent` as GET /agents lists it,
  // its grants with `here` / `stale`; `items`: what this device can open).
  // → { what, steps, button?, missing? }. `missing` is kept on the case, so
  // that once it's sorted out the card says to try again.
  function advise(c, agent, items) {
    const { what, steps, button, check, owner } = stuck[c.why];
    const item = items.find(i => i.id === c.item_id);
    // `_viewOnly`: true, or 'unknown' when the role couldn't be asked.
    const askOwner = task => [`${item._viewOnly === 'unknown' ? 'If you can’t edit it, ask' : 'Ask'} its owner to ${task}.`, tryAgain];
    const wait = waits(agent);
    if (!check) {
      return { what, steps: item?._viewOnly && owner ? askOwner(owner) : typeof steps === 'function' ? steps(wait) : steps,
        button: button && item ? button : undefined };
    }
    // Without its grant the case is gone (sync).
    const grant = agent.grants.find(g => g.item_id === c.item_id);
    // A locked vault, or a shared login not opened here: nothing is claimed.
    if (!item) {
      return { what: 'OTPilot couldn’t finish this sign-in.', steps: ['Check this login and what the agent may use.', tryAgain],
        button: { act: 'access', label: 'Open access' } };
    }
    // No "try again" here: once sorted out the card says it.
    const lacks = (text, b, steps = []) => ({ what: text, steps, button: b, missing: true });
    // → lacks() for an access to change. Never more than is missing is put in
    // front: an expired or outdated access is only renewed as it is; chosen
    // fields stay chosen fields, the missing ones pointed at (`parts`);
    // "Everything to sign in" is picked (`pick`) only when it adds no more than
    // the way in (no recovery codes).
    const allow = (text, g = grant, { totp = false, steps = [] } = {}) => {
      const button = { act: 'allow', label: 'Allow it', itemId: g.item_id };
      const of = items.find(i => i.id === g.item_id);
      if (expired(g) || g.stale || !of) return lacks(text, button, steps);
      const everything = 'only “Everything to sign in”, which also gives its 2FA code and recovery codes';
      const recovery = (of.fields || []).some(f => Vault.isRecoveryCode(f) && String(f.value ?? ''));
      if (g.scope.kind === 'fields') {
        const offered = new Map(Agents.partsFor(of).map(p => [p.key, p.label]));
        const missing = ['urls', 'f:password', ...(totp ? ['totp'] : [])].filter(k => !partsIn(g.scope).includes(k));
        const parts = missing.filter(k => offered.has(k));
        return lacks(text, { ...button, parts }, [...steps, ...(parts.length === missing.length && parts.length
          ? [`In its access, tick ${parts.map(k => offered.get(k)).join(' and ')}.`] : [`In its access, choose what it needs.`])]);
      }
      if (g.scope.kind === '2fa' && recovery) return lacks(text, button, [...steps, `In its access, choose what it needs (${everything}).`]);
      return lacks(text, { ...button, pick: 'login' }, steps);
    };
    // A copy this device can't keep current (allowed elsewhere, changed since).
    const outdated = (g, what) => lacks(`This agent still has an older copy of ${what}.`, { act: 'adopt', label: 'Allow here', itemId: g.item_id });
    // Something the login itself lacks: saved by you, or by its owner.
    const missingInLogin = (text, task) => (item._viewOnly
      ? { what: text, steps: askOwner(task), button: inVault, missing: true } : lacks(text, inVault));
    // Sorted out since the attempt: this login, or the access to it or to the
    // accounts it signs in with (`ids`), changed; or it was seen missing.
    const changed = (ids = []) => c.missing || [item.updatedAt,
      ...agent.grants.filter(g => g.item_id === c.item_id || ids.includes(g.item_id)).map(g => g.updated_at)]
      .some(t => Date.parse(t) > c.at);

    const names = ids => ids.map(p => Agents.SSO_LABELS[p]);
    const urls = item.urls || [];
    const allowed = grant.scope.kind === 'login' ? Agents.ssoChoices(item).filter(p => grant.scope.sso?.includes(p)) : [];
    const has = id => !!String(Vault.getField(item, id)?.value ?? '');
    const gives = key => partsIn(grant.scope).includes(key);

    if (check !== 'provider') {
      const password = has('password'), totp = !!item.totp?.secret;
      // Without a password of its own, a login that may use a provider signs
      // in there: the provider's rules apply.
      if (!(check !== 'totp' && !password && allowed.length)) {
        if (check === 'password' && !password) return missingInLogin('This login has no password saved.', 'save the password in this login');
        if (check === 'totp' && !totp) return missingInLogin('This login has no authenticator code saved.', 'save the authenticator code in this login');
        if (check === 'any' && !password && !totp) return missingInLogin('This login has no password or 2FA code saved.', 'save the password or 2FA code in this login');
        const given = check === 'password' ? gives('f:password') : check === 'totp' ? gives('totp')
          : (password && gives('f:password')) || (totp && gives('totp'));
        const wants = { totp: check === 'totp' || (check === 'any' && !password) };
        if (expired(grant)) return allow('This agent’s access to this login expired.');
        if (!given) return allow(`This agent isn’t allowed to use ${check === 'password' ? 'the password' : check === 'totp' ? 'the 2FA code' : 'what this login holds'}.`, grant, wants);
        // Having the part isn't enough: the agent's OTPilot asks again for a
        // login its scope doesn't sign in with.
        if (!signsIn(grant.scope)) return allow('This agent isn’t allowed to sign in with this login.', grant, wants);
        if (grant.stale) return outdated(grant, 'this login');
        return READY;
      }
    }

    const mixed = Vault.mixedProviders(urls);
    if (mixed.length) {
      const text = `This login mixes the site with ${mixed.map(m => m.name).join(' and ')}.`;
      return item._shared ? missingInLogin(text, 'move the sign-in provider into its own login') : lacks(text, { act: 'separate', label: 'Separate…' });
    }
    // The provider's own login: nothing to set up, the provider asked.
    const own = urls.map(u => Vault.providerOfPattern(u)).filter(Boolean);
    const asked = (provider, ids) => (changed(ids) ? READY : { what: `${provider} asked for something only you can do.`,
      steps: [...visibleWindow('finish it'), `Finish it in the window that opens on the agent’s computer${wait}. Never paste a code in the chat.`] });
    const coversProvider = (login, p) => Vault.SIGN_IN_PROVIDERS[p].hosts.some(h => Vault.loginCoversHost(login.urls || [], h));
    if (own.length && own.length === urls.length) {
      const ids = [...new Set(own)];
      // The agent's OTPilot fills the provider's sign-in page only for a login
      // that covers it (ownProviderOf): Gmail or YouTube alone don't.
      if (ids.length === 1 && !coversProvider(item, ids[0])) {
        const text = `This login doesn’t cover ${Agents.SSO_LABELS[ids[0]]}’s sign-in page.`;
        const host = Vault.SIGN_IN_PROVIDERS[ids[0]].hosts[0];
        return item._viewOnly ? missingInLogin(text, `add ${host} to this login’s websites`)
          : lacks(text, inVault, [`Add ${host} to its websites.`]);
      }
      if (expired(grant)) return allow('This agent’s access to this login expired.');
      if (!signsIn(grant.scope)) return allow('This agent isn’t allowed to sign in with this login.');
      if (grant.stale) return outdated(grant, 'this login');
      return asked(orList(names(ids)));
    }
    if (expired(grant)) return allow('This agent’s access to this login expired.');
    if (!allowed.length) {
      const text = `This login doesn’t allow “Sign in with ${orList(names(Agents.ssoChoices(item)))}” yet.`;
      // Only "Everything to sign in" can allow a provider.
      return grant.scope.kind === 'fields'
        ? lacks(text, { act: 'allow', label: 'Allow it', itemId: c.item_id },
          ['Only “Everything to sign in” can allow it, which also gives its 2FA code and recovery codes.'])
        : allow(text);
    }
    if (grant.stale) return outdated(grant, 'this login');
    // A login it holds that this device can't open may be one of those accounts:
    // nothing is said about which there are.
    if (agent.grants.some(g => g.item_id !== c.item_id && !expired(g) && signsIn(g.scope) && !items.some(i => i.id === g.item_id))) {
      return { what, steps: [`Check that the agent has exactly one ${orList(names(allowed))} account.`, tryAgain],
        button: { act: 'review', label: 'Review its accounts' } };
    }

    // Which of the allowed providers the site uses isn't known: each needs
    // exactly one account the agent can sign in with (ssoGrants in mcp/).
    const covers = (id, p) => {
      const other = items.find(i => i.id === id);
      return !!other && other.id !== item.id && coversProvider(other, p);
    };
    const accounts = allowed.map(p => {
      const held = agent.grants.filter(g => covers(g.item_id, p));
      const usable = held.filter(g => !expired(g) && signsIn(g.scope));
      const one = usable.length === 1 ? items.find(i => i.id === usable[0].item_id) : null;
      return { p, held, usable, one, password: !!one && !!String(Vault.getField(one, 'password')?.value ?? '') };
    });
    const elsewhere = (p, todo) => `If the site signs in with ${Agents.SSO_LABELS[p]} instead, ${todo}.`;
    const toFix = a => (!a.usable.length ? `give this agent your ${Agents.SSO_LABELS[a.p]} account`
      : a.usable.length > 1 ? `leave it only one ${Agents.SSO_LABELS[a.p]} account` : `save your ${Agents.SSO_LABELS[a.p]} account’s password in Vault`);
    // With an account ready, the agent's OTPilot signs in with that provider:
    // it is the one that may have asked. The others stay an alternative.
    const ready = accounts.filter(a => a.password);
    const old = ready.find(a => a.usable[0].stale);
    if (old) return outdated(old.usable[0], `your ${Agents.SSO_LABELS[old.p]} account`);
    if (ready.length) {
      const r = asked(orList(names(ready.map(a => a.p))), ready.map(a => a.one.id));
      return r === READY ? r : { ...r, steps: [...r.steps, ...accounts.filter(a => !a.password).map(a => elsewhere(a.p, toFix(a)))] };
    }
    const others = p => accounts.filter(a => a.p !== p).map(a => elsewhere(a.p, toFix(a)));
    const bare = accounts.find(a => a.one);
    if (bare) {
      return lacks(`Your ${Agents.SSO_LABELS[bare.p]} account has no password saved.`, { ...inVault, itemId: bare.one.id }, others(bare.p));
    }
    const none = accounts.find(a => !a.usable.length);
    if (none) {
      const name = Agents.SSO_LABELS[none.p];
      if (none.held.length) return allow(`This agent may not sign in with your ${name} account yet.`, none.held[0], { steps: others(none.p) });
      const saved = items.some(i => covers(i.id, none.p));
      return lacks(`This agent doesn’t have your ${name} account.`, { act: 'add', label: `Give it ${name}`, search: none.p },
        [...(saved ? [] : [`Save your ${name} login in Vault first.`]), ...others(none.p)]);
    }
    const many = accounts.find(a => a.usable.length > 1);
    return lacks(`This agent has more than one ${Agents.SSO_LABELS[many.p]} account, so OTPilot can’t tell which to use.`,
      { act: 'review', label: 'Review its accounts' }, others(many.p));
  }
  function reason(use) {
    if (use.action !== 'login_attempt' || typeof use.detail !== 'string') return '';
    const index = use.detail.indexOf(' · ');
    const key = index < 0 ? '' : use.detail.slice(index + 3);
    return Object.hasOwn(help, key) ? key : '';
  }
  // One case per agent + login: its last stuck sign-in, kept on this device
  // until that agent gets into that login, its access to it goes, the user
  // dismisses it or a day goes by. GET /agents only lists the latest 50 uses of
  // all agents, so cases are stored as they're seen, and what didn't fit is
  // read from each agent's own activity. An entry with no `why` (it got in) or
  // `dismissed` stays for that day too, so an older list can't bring the case
  // back. A case's age compares the server's time with this computer's: a
  // clock far off shows cases for longer or not at all (accepted).
  const KEY = 'agentHelp'; // local: { users: { id: { cases: { key: case }, read: { agent: time }, wait, count } } }
  const DAY = 24 * 3600e3;
  const PAGES = 10; // activity requests in one sync, at most (100 uses each)
  const TIMEOUT = 10_000;
  const UNCOVERED = 'sign-in ended on an uncovered host';
  const locked = fn => navigator.locks.request('otpilot-agent-help', fn);
  const readAll = async () => (await chrome.storage.local.get(KEY))[KEY]?.users || {};
  const load = async user => ({ cases: {}, read: {}, count: 0, ...(await readAll())[user] });
  // Under the lock: `user`'s entry changed by `fn`; everyone's old cases go.
  const update = (user, fn, now = Date.now()) => locked(async () => {
    const users = await readAll();
    const mine = users[user] = { cases: {}, read: {}, count: 0, ...users[user] };
    const result = await fn(mine);
    for (const [id, u] of Object.entries(users)) {
      for (const [key, c] of Object.entries(u.cases)) if (now - c.at >= DAY) delete u.cases[key];
      if (id !== user && !Object.keys(u.cases).length) delete users[id];
    }
    await chrome.storage.local.set({ [KEY]: { users } });
    return result;
  });
  const keyOf = (agent, item) => JSON.stringify([agent, item]);

  function note(cases, use, why) {
    const key = keyOf(use.agent_id, use.item_id);
    const old = cases[key], at = Date.parse(use.created_at);
    if (old && !(at > old.at)) return;
    const open = !!why && !!old?.why && !old.dismissed && at - old.at < DAY;
    // The sign-in that ended because the user just denied adding its site.
    const denied = why === UNCOVERED && !!old?.deniedSite && at >= old.deniedSite && at - old.deniedSite < 15 * 60e3;
    // (`missing`, set by the popup, is the attempt's: a new one starts over.)
    cases[key] = { agent_id: use.agent_id, item_id: use.item_id, at, why,
      since: open ? old.since : at, ...(open && old.carded ? { carded: true } : {}),
      ...(denied ? { dismissed: true } : old?.deniedSite ? { deniedSite: old.deniedSite } : {}) };
  }

  // The uses the latest 50 no longer hold, from each agent's own activity back
  // to what was last read (a day at most). Asked without the lock; an agent not
  // read whole (an error, out of requests) is asked again next time.
  // After an error it waits longer each time (`wait`: { n, until }).
  async function older(data, read, now, wait) {
    const listed = data.activity || [];
    const times = listed.map(u => Date.parse(u.created_at));
    const oldest = listed.length >= 50 ? Math.min(...times) : -Infinity;
    const newest = times.length ? Math.max(...times) : 0;
    const uses = [], done = {};
    const signal = AbortSignal.timeout(TIMEOUT);
    let left = PAGES, failed = false, asked = false;
    const agents = (data.agents || []).filter(a => a.status !== 'pending')
      .sort((a, b) => (read[a.id] || 0) - (read[b.id] || 0));
    for (const { id } of agents) {
      const floor = Math.max(read[id] || 0, now - DAY);
      if (floor >= oldest || oldest === -Infinity) { done[id] = newest; continue; }
      if (wait?.until > now) continue;
      let before = null, page = { more: true };
      try {
        while (left && page.more) {
          left--;
          asked = true;
          page = await Agents.activity(id, before, { limit: 100, signal });
          uses.push(...page.items.map(u => ({ ...u, agent_id: id })));
          const last = page.items.at(-1);
          if (!last || Date.parse(last.created_at) <= floor) page.more = false;
          before = last?.id;
        }
        if (!page.more) done[id] = newest;
      } catch { failed = true; break; }
    }
    const n = (wait?.n || 0) + 1;
    return { uses, done, wait: failed ? { n, until: now + Math.min(2 ** n, 30) * 60e3 } : asked ? null : wait };
  }

  // A request of that agent already waiting for that login is what the user
  // answers: the case isn't shown or counted beside it. A missing 2FA code is
  // also asked for as an account request (no item yet).
  const asked = (c, requests) => requests.some(r => r.agent_id === c.agent_id && (r.item_id === c.item_id
    || (!r.item_id && c.why === 'no 2FA code allowed' && r.tool === 'browser_login' && Date.parse(r.created_at) > c.since - 60e3)));

  // Takes in a GET /agents answer and returns the cases waiting for the user,
  // newest first.
  async function sync(data, user, now = Date.now()) {
    if (!user) return [];
    const before = data && await load(user);
    const more = data ? await older(data, before.read, now, before.wait) : { uses: [], done: {} };
    return update(user, mine => {
      const { cases } = mine;
      const overtaken = data?.askedAt < mine.applied;
      if (data?.askedAt && !overtaken) mine.applied = data.askedAt;
      Object.assign(mine.read, more.done);
      if (data) mine.wait = more.wait;
      const seen = new Set();
      const uses = [...(data?.activity || []), ...more.uses]
        .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at)); // newest first
      for (const use of uses) {
        const why = use.action === 'browser_login' ? '' : reason(use);
        if (!use.item_id || (use.action !== 'browser_login' && !stuck[why])) continue;
        const pair = keyOf(use.agent_id, use.item_id);
        if (!seen.has(pair)) note(cases, use, why);
        seen.add(pair);
      }
      for (const [key, c] of Object.entries(data && !overtaken ? cases : {})) {
        const agent = (data.agents || []).find(a => a.id === c.agent_id);
        if (!agent) delete cases[key];
        // Its access to the login removed (or the login deleted): dealt with.
        // Kept, or the same old attempt would open it again with the access back.
        else if (!(agent.grants || []).some(g => g.item_id === c.item_id)) c.dismissed = true;
      }
      // A case an older list kept (it removes nothing) isn't given for it: the
      // view has no agent or access to draw it with.
      const listed = c => !data || (data.agents || []).some(a => a.id === c.agent_id && (a.grants || []).some(g => g.item_id === c.item_id));
      const open = Object.entries(cases)
        .filter(([, c]) => c.why && !c.dismissed && now - c.at < DAY && listed(c) && !asked(c, data?.requests || []))
        .map(([key, c]) => ({ ...c, key, id: `login:${key}:${c.since}` }))
        .sort((a, b) => b.at - a.at);
      if (data && !overtaken) mine.count = open.length;
      return open;
    }, now);
  }

  // How many cases the last list left waiting (while the next one isn't in).
  const count = async user => (user ? (await load(user)).count : 0);

  // A flag on the stored cases; with `at`, only on the attempt the user saw.
  const mark = (user, keys, flag, at) => update(user, ({ cases }) => {
    for (const key of keys) if (cases[key] && (at === undefined || cases[key].at === at)) cases[key][flag] = true;
  });

  // The user denied an add_site request `r`: the sign-in that now ends on that
  // uncovered host asks for no help.
  const siteDenied = (user, r) => update(user, ({ cases }) => {
    const key = keyOf(r.agent_id, r.item_id), old = cases[key], at = Date.parse(r.created_at);
    cases[key] = { ...(old || { agent_id: r.agent_id, item_id: r.item_id, why: '', since: at }),
      at: Math.max(old?.at || 0, at), deniedSite: at };
  });

  // What the entry says instead of "Tried to sign in to", or ''.
  const title = use => unused[reason(use)]?.[use.item_id ? 0 : 1] || '';
  return { help: use => help[reason(use)] || '', title, counts: use => !notAUse.has(reason(use)),
    stuck: why => stuck[why], advise, sync, count, siteDenied, dismiss: (user, key, at) => mark(user, [key], 'dismissed', at), carded: (user, keys) => mark(user, keys, 'carded'), missing: (user, key, at) => mark(user, [key], 'missing', at) };
})();
