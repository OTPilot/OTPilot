// Existing MCP activity sentences, not new telemetry. Unknown/old detail is
// still displayed as text but never drives an intervention card.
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
  const actionable = new Set([
    'bot check', '2FA step it can\'t fill', 'no 2FA code allowed', 'stopped at the sign-in provider',
    'the site sent a code by email or SMS', 'the site asks for a recovery code',
  ]);
  function reason(use) {
    if (use.action !== 'login_attempt' || typeof use.detail !== 'string') return '';
    const index = use.detail.indexOf(' · ');
    const key = index < 0 ? '' : use.detail.slice(index + 3);
    return Object.hasOwn(help, key) ? key : '';
  }
  function recentKeys(uses, now = Date.now()) {
    // Coalesce identical intervention notices for the same login and agent
    // within the recent activity window, including repeated tool calls.
    const seen = new Set(), keys = new Set();
    for (const use of uses) { // GET /agents is newest first
      const age = now - Date.parse(use.created_at);
      if (!(age >= -30_000 && age < 180_000)) continue;
      const pair = JSON.stringify([use.agent_id, use.item_id]);
      if (seen.has(pair)) continue;
      if (use.action === 'browser_login') { seen.add(pair); continue; }
      const why = reason(use);
      if (actionable.has(why)) keys.add(`login:${pair}:${why}`);
    }
    return [...keys];
  }
  // What the entry says instead of "Tried to sign in to", or ''.
  const title = use => unused[reason(use)]?.[use.item_id ? 0 : 1] || '';
  return { help: use => help[reason(use)] || '', title, counts: use => !notAUse.has(reason(use)), recentKeys };
})();
