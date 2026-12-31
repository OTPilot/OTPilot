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
  // help" says what happened and the steps. Every step must exist in this
  // extension and in the agent's OTPilot (mcp/), older ones included.
  // Actions: 'access' (the agent's permissions for this login), 'add' (give it
  // another account), 'vault' (open the login).
  const visibleWindow = task => `Tell the agent: “open a visible window, I’ll ${task}”.`;
  const inWindow = what => `${what} in the window that opens on the agent’s computer (it waits up to 3 minutes). Never paste it in the chat.`;
  const tryAgain = 'Then ask the agent to try again.';
  const stuck = Object.freeze({
    'the site sent a code by email or SMS': { what: 'The site sent a code by email or SMS.',
      steps: [visibleWindow('type the code'), inWindow('Type the code')], actions: [] },
    'the site asks for a recovery code': { what: 'The site asks for a recovery code.',
      steps: [visibleWindow('type the recovery code'), inWindow('Type one of your recovery codes')], actions: ['vault'] },
    'bot check': { what: 'The site showed a human check (captcha).',
      steps: [visibleWindow('solve the check'), 'Solve it in the window that opens on the agent’s computer (it waits up to 3 minutes).'], actions: [] },
    '2FA step it can\'t fill': { what: 'The site asks for a verification step OTPilot can’t fill.',
      steps: [visibleWindow('finish the verification'), 'Finish it in the window that opens on the agent’s computer (it waits up to 3 minutes). Never paste a code in the chat.'], actions: [] },
    'stopped at the sign-in provider': { what: 'It stopped at the sign-in provider (Google or GitHub).',
      steps: ['Give the agent your Google or GitHub account with + Add account.',
        'In this login’s access, tick Google or GitHub under “Also allow sign-in with”.',
        'If Vault says this login mixes the site with Google or GitHub, choose Separate… there.',
        'If the provider is asking for a permission or a check, ask the agent to open a visible window and finish it yourself.', tryAgain],
      actions: ['add', 'access', 'vault'] },
    'no 2FA code allowed': { what: 'The site asks for a 2FA code this agent doesn’t have.',
      steps: ['Check the login has its authenticator secret saved in Vault.', 'In this login’s access, choose “Everything to sign in”.', tryAgain],
      actions: ['access', 'vault'] },
    'only the 2FA code allowed': { what: 'The site asks for a password this agent doesn’t have.',
      steps: ['Check the login has its password saved in Vault.', 'In this login’s access, choose “Everything to sign in”.',
        'If you sign in there with Google or GitHub, tick it under “Also allow sign-in with” and give the agent that account.', tryAgain],
      actions: ['access', 'vault', 'add'] },
    'nothing to sign in with': { what: 'This agent got no password, 2FA code or sign-in provider for the login.',
      steps: ['Check what the login holds in Vault.', 'In this login’s access, choose “Everything to sign in”, or tick Google or GitHub under “Also allow sign-in with” and give the agent that account.', tryAgain],
      actions: ['access', 'vault', 'add'] },
    'no website it can sign in at': { what: 'The login has no website OTPilot can sign in at.',
      steps: ['Add the sign-in page’s https address to the login’s websites in Vault (http only for the agent’s own computer).', tryAgain], actions: ['vault'] },
    'still asking (wrong password?)': { what: 'The site kept showing its sign-in form.',
      steps: ['Check the username and password saved in Vault.', 'If they’re right, ask the agent to open a visible window and check what the site says.', tryAgain], actions: ['vault'] },
    'the site said the password is wrong': { what: 'The site said the password is wrong.',
      steps: ['Sign in yourself to check the password, and save the right one in Vault.', tryAgain], actions: ['vault'] },
    'sign-in ended on an uncovered host': { what: 'The sign-in ended on a site this login doesn’t cover.',
      steps: ['If it’s part of the same app, add that address to the login’s websites in Vault.', tryAgain], actions: ['vault'] },
  });
  function reason(use) {
    if (use.action !== 'login_attempt' || typeof use.detail !== 'string') return '';
    const index = use.detail.indexOf(' · ');
    const key = index < 0 ? '' : use.detail.slice(index + 3);
    return Object.hasOwn(help, key) ? key : '';
  }
  // One case per agent + login: its last stuck sign-in, kept on this device
  // until that agent gets into that login, the user dismisses it or a day goes
  // by. GET /agents only lists the latest uses of all agents, so the cases are
  // stored as they're seen. An entry with no `why` (it got in) or `dismissed`
  // stays for that day too, so an older list can't bring the case back.
  const KEY = 'agentHelp'; // local: { user, cases: { key: case } }
  const DAY = 24 * 3600e3;
  const locked = fn => navigator.locks.request('otpilot-agent-help', fn);
  const load = async user => {
    const saved = (await chrome.storage.local.get(KEY))[KEY];
    return saved?.user === user ? saved.cases : {};
  };

  function note(cases, use, why) {
    const key = JSON.stringify([use.agent_id, use.item_id]);
    const old = cases[key], at = Date.parse(use.created_at);
    if (old && !(at > old.at)) return;
    const open = !!why && !!old?.why && !old.dismissed && at - old.at < DAY;
    cases[key] = { agent_id: use.agent_id, item_id: use.item_id, at, why,
      since: open ? old.since : at, ...(open && old.carded ? { carded: true } : {}) };
  }

  // A sign-in that worked may have left the latest uses before this device saw
  // it: that agent's own activity is read back to what was last checked.
  async function checkOlder(cases, listed) {
    const oldest = Math.min(...listed.map(u => Date.parse(u.created_at)));
    for (const c of Object.values(cases)) {
      const from = Math.max(c.at, c.checked || 0);
      if (!c.why || c.dismissed || from >= oldest) continue;
      let before = null, page;
      try {
        do {
          page = await Agents.activity(c.agent_id, before);
          const ok = page.items.find(u => u.action === 'browser_login' && u.item_id === c.item_id && Date.parse(u.created_at) > c.at);
          if (ok) { Object.assign(c, { why: '', at: Date.parse(ok.created_at) }); break; }
          before = page.items.at(-1)?.id;
        } while (page.more && before != null && Date.parse(page.items.at(-1).created_at) > from);
        c.checked = oldest;
      } catch { /* asked again next time */ }
    }
  }

  // A request of that agent already waiting for that login is what the user
  // answers: the case isn't shown or counted beside it. A missing 2FA code is
  // also asked for as an account request (no item yet).
  const asked = (c, requests) => requests.some(r => r.agent_id === c.agent_id && (r.item_id === c.item_id
    || (!r.item_id && c.why === 'no 2FA code allowed' && r.tool === 'browser_login' && Date.parse(r.created_at) > c.since - 60e3)));

  // Takes in a GET /agents answer (null: what's stored) and returns the cases
  // waiting for the user, newest first.
  function sync(data, user, now = Date.now()) {
    if (!user) return Promise.resolve([]);
    return locked(async () => {
      const cases = await load(user);
      const seen = new Set();
      for (const use of data?.activity || []) { // newest first
        const why = use.action === 'browser_login' ? '' : reason(use);
        if (!use.item_id || (use.action !== 'browser_login' && !stuck[why])) continue;
        const pair = JSON.stringify([use.agent_id, use.item_id]);
        if (!seen.has(pair)) note(cases, use, why);
        seen.add(pair);
      }
      if (data?.activity?.length >= 50) await checkOlder(cases, data.activity);
      const agents = data && new Set((data.agents || []).map(a => a.id));
      for (const [key, c] of Object.entries(cases)) {
        if (now - c.at >= DAY || (agents && !agents.has(c.agent_id))) delete cases[key];
      }
      await chrome.storage.local.set({ [KEY]: { user, cases } });
      return Object.entries(cases)
        .filter(([, c]) => c.why && !c.dismissed && !asked(c, data?.requests || []))
        .map(([key, c]) => ({ ...c, key, id: `login:${key}:${c.since}` }))
        .sort((a, b) => b.at - a.at);
    });
  }

  // `keys` of the cases: a flag set on the stored ones (dismissed, carded).
  const mark = (user, keys, flag) => locked(async () => {
    const cases = await load(user);
    for (const key of keys) if (cases[key]) cases[key][flag] = true;
    await chrome.storage.local.set({ [KEY]: { user, cases } });
  });
  // What the entry says instead of "Tried to sign in to", or ''.
  const title = use => unused[reason(use)]?.[use.item_id ? 0 : 1] || '';
  return { help: use => help[reason(use)] || '', title, counts: use => !notAUse.has(reason(use)),
    stuck: why => stuck[why], sync, dismiss: (user, key) => mark(user, [key], 'dismissed'), carded: (user, keys) => mark(user, keys, 'carded') };
})();
