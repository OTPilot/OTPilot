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
    'stopped at the sign-in provider': 'Check the provider’s page. Review any permissions yourself before consenting.',
    'the site sent a code by email or SMS': 'Check the destination shown by the site and complete the email or SMS step yourself. Never share the code or link in chat.',
    'the site asks for a recovery code': 'Complete recovery yourself. Never share a recovery code in chat.',
    'the site limited sign-ins for now': 'Wait until the site lifts the sign-in limit. Do not retry automatically.',
    'the site said the password is wrong': 'Check the saved login in Vault before trying again.',
    'the site answered with an error': 'Check the site in your own browser.',
  });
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
  return { help: use => help[reason(use)] || '', recentKeys };
})();
