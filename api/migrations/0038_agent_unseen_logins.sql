-- Codes (agent_usage_daily.reason) for sign-ins that ended without an answer
-- from the site, so far not logged at all: session_error, browser_missing,
-- browser_error, approval_pending, approval_denied, api_error, not_started,
-- session_save_error, no_website, no_credentials.
-- Nothing to recount: no MCP sent these sentences before.

-- Same order as 0033 (the order a live /agent/uses writes): writers wait
-- for this migration instead of counting with the old function meanwhile.
-- Give up after a few seconds rather than queue behind a revoke; the
-- instance restarts and runs it again.
SET LOCAL lock_timeout = '5s';
LOCK TABLE agent_uses, agents IN SHARE ROW EXCLUSIVE MODE;
LOCK TABLE agent_usage_daily IN SHARE ROW EXCLUSIVE MODE;

ALTER TABLE agent_usage_daily DROP CONSTRAINT agent_usage_daily_check;
ALTER TABLE agent_usage_daily ADD CONSTRAINT agent_usage_daily_check
  CHECK ((action = 'login_attempt' AND reason IN ('unknown', 'other', 'no_answer', 'no_form', 'bot_check',
           '2fa_step', 'no_2fa_code', 'password_not_allowed', 'still_asking', 'window_closed', 'sso_step',
           'code_sent', 'limited', 'wrong_password', 'site_error',
           'recovery_code_required', 'export_refused', 'cancelled', 'expired', 'grant_changed',
           'session_error', 'browser_missing', 'browser_error', 'approval_pending', 'approval_denied',
           'api_error', 'not_started', 'session_save_error', 'no_website', 'no_credentials'))
         OR (action <> 'login_attempt' AND reason = ''));

-- Keep in sync with LOGIN_WHY in mcp/src/server.ts (mcp/test/loginWhy.test.ts
-- reads this file and fails when a sentence has no code here).
CREATE OR REPLACE FUNCTION agent_use_reason(action TEXT, detail TEXT) RETURNS TEXT
LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE
    WHEN action <> 'login_attempt' THEN ''
    ELSE CASE split_part(detail, ' · ', 2)
      WHEN '' THEN 'unknown'
      WHEN 'the site didn''t answer in time' THEN 'no_answer'
      WHEN 'no sign-in form' THEN 'no_form'
      WHEN 'bot check' THEN 'bot_check'
      WHEN '2FA step it can''t fill' THEN '2fa_step'
      WHEN 'no 2FA code allowed' THEN 'no_2fa_code'
      WHEN 'only the 2FA code allowed' THEN 'password_not_allowed'
      WHEN 'still asking (wrong password?)' THEN 'still_asking'
      WHEN 'window closed' THEN 'window_closed'
      WHEN 'stopped at the sign-in provider' THEN 'sso_step'
      WHEN 'the site sent a code by email or SMS' THEN 'code_sent'
      WHEN 'the site limited sign-ins for now' THEN 'limited'
      WHEN 'the site said the password is wrong' THEN 'wrong_password'
      WHEN 'the site answered with an error' THEN 'site_error'
      WHEN 'the site asks for a recovery code' THEN 'recovery_code_required'
      WHEN 'sign-in ended on an uncovered host' THEN 'export_refused'
      WHEN 'cancelled before it finished' THEN 'cancelled'
      WHEN 'the agent didn''t check back in time' THEN 'expired'
      WHEN 'the access changed during sign-in' THEN 'grant_changed'
      WHEN 'no private folder for the session' THEN 'session_error'
      WHEN 'no browser to sign in with' THEN 'browser_missing'
      WHEN 'the browser failed' THEN 'browser_error'
      WHEN 'the user hasn''t approved it yet' THEN 'approval_pending'
      WHEN 'the user denied it' THEN 'approval_denied'
      WHEN 'OTPilot couldn''t be reached' THEN 'api_error'
      WHEN 'ended before it started' THEN 'not_started'
      WHEN 'the session couldn''t be saved' THEN 'session_save_error'
      WHEN 'no website it can sign in at' THEN 'no_website'
      WHEN 'nothing to sign in with' THEN 'no_credentials'
      ELSE 'other'
    END
  END
$$;
