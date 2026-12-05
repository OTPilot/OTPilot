-- Agent uses per day, kept after agent_uses trims each agent to its last 200
-- (a busy agent reaches that in days): counts only. `reason` is a fixed code
-- for why a sign-in didn't finish, mapped from the MCP's fixed sentences
-- (anything else is 'other'); never a site, command or other text.

-- Locked first, in the order a live /agent/uses writes (agent_uses, then
-- agents' last_used_at): the backfill and the trigger see the same rows,
-- and a writer mid-way finishes instead of deadlocking with this migration.
-- A revoke (DELETE agents, cascading into agent_uses) takes them the other
-- way round: rather than wait on it, give up after a few seconds; the
-- migration fails, the instance restarts and runs it again.
SET LOCAL lock_timeout = '5s';
LOCK TABLE agent_uses, agents IN SHARE ROW EXCLUSIVE MODE;

CREATE TABLE agent_usage_daily (
  agent_id UUID    NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  day      DATE    NOT NULL,
  action   TEXT    NOT NULL CHECK (action IN ('browser_login', 'login_attempt', 'run', 'totp')),
  reason   TEXT    NOT NULL DEFAULT '',
  uses     INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (agent_id, day, action, reason),
  -- A fixed code for an unfinished sign-in, nothing for anything else.
  CHECK ((action = 'login_attempt' AND reason IN ('unknown', 'other', 'no_answer', 'no_form', 'bot_check',
           '2fa_step', 'no_2fa_code', 'password_not_allowed', 'still_asking', 'window_closed', 'sso_step',
           'code_sent', 'limited', 'wrong_password', 'site_error'))
         OR (action <> 'login_attempt' AND reason = ''))
);

CREATE FUNCTION agent_use_reason(action TEXT, detail TEXT) RETURNS TEXT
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
      ELSE 'other'
    END
  END
$$;

-- Every use is counted once, by whichever API instance wrote it (a rolling
-- deploy's old instance too).
CREATE FUNCTION agent_use_count() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO agent_usage_daily (agent_id, day, action, reason, uses)
  VALUES (NEW.agent_id, (NEW.created_at AT TIME ZONE 'UTC')::date, NEW.action, agent_use_reason(NEW.action, NEW.detail), 1)
  ON CONFLICT (agent_id, day, action, reason) DO UPDATE SET uses = agent_usage_daily.uses + 1;
  RETURN NEW;
END $$;

INSERT INTO agent_usage_daily (agent_id, day, action, reason, uses)
SELECT agent_id, (created_at AT TIME ZONE 'UTC')::date, action, agent_use_reason(action, detail), COUNT(*)
FROM agent_uses
WHERE action IN ('browser_login', 'login_attempt', 'run', 'totp')
GROUP BY 1, 2, 3, 4;

CREATE TRIGGER agent_uses_count AFTER INSERT ON agent_uses
FOR EACH ROW EXECUTE FUNCTION agent_use_count();
