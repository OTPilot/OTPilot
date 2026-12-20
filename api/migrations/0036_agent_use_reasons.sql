-- More fixed codes for why a sign-in didn't finish (agent_usage_daily.reason),
-- mapped from the MCP's fixed LOGIN_WHY sentences like the ones in 0033:
-- recovery_code_required, export_refused, cancelled, expired, grant_changed.
-- Anything else is still 'other'; never a site, command or other text.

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
           'recovery_code_required', 'export_refused', 'cancelled', 'expired', 'grant_changed'))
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
      ELSE 'other'
    END
  END
$$;

-- Days already counted as 'other' for a sentence that now has a code: move
-- the uses still in agent_uses (its last 200 per agent) to their code. Each
-- of them was counted once under 'other' (0033's backfill or the trigger);
-- older ones stay there. Never moves more than 'other' holds.
CREATE TEMP TABLE agent_use_recount ON COMMIT DROP AS
SELECT agent_id, (created_at AT TIME ZONE 'UTC')::date AS day,
       agent_use_reason(action, detail) AS reason, COUNT(*)::int AS uses
FROM agent_uses
WHERE action = 'login_attempt'
  AND agent_use_reason(action, detail) IN ('recovery_code_required', 'export_refused', 'cancelled', 'expired', 'grant_changed')
GROUP BY 1, 2, 3;

-- Capped per day by what 'other' holds, in a fixed order of codes.
CREATE TEMP TABLE agent_use_moved ON COMMIT DROP AS
SELECT r.agent_id, r.day, r.reason,
       GREATEST(0, LEAST(r.uses, d.uses - COALESCE(SUM(r.uses) OVER (
         PARTITION BY r.agent_id, r.day ORDER BY r.reason
         ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0)))::int AS uses
FROM agent_use_recount r
JOIN agent_usage_daily d
  ON d.agent_id = r.agent_id AND d.day = r.day AND d.action = 'login_attempt' AND d.reason = 'other';

INSERT INTO agent_usage_daily (agent_id, day, action, reason, uses)
SELECT agent_id, day, 'login_attempt', reason, uses FROM agent_use_moved WHERE uses > 0
ON CONFLICT (agent_id, day, action, reason) DO UPDATE SET uses = agent_usage_daily.uses + EXCLUDED.uses;

UPDATE agent_usage_daily d SET uses = d.uses - m.moved
FROM (SELECT agent_id, day, SUM(uses)::int AS moved FROM agent_use_moved GROUP BY 1, 2) m
WHERE d.agent_id = m.agent_id AND d.day = m.day AND d.action = 'login_attempt' AND d.reason = 'other';

DELETE FROM agent_usage_daily WHERE action = 'login_attempt' AND reason = 'other' AND uses <= 0;
