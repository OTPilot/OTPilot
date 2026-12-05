-- Agent uses per day, kept after agent_uses trims each agent to its last 200
-- (a busy agent reaches that in days): counts only, never a site or command.
-- `reason`: why a sign-in didn't finish (the MCP's fixed sentence), '' otherwise.
CREATE TABLE agent_usage_daily (
  agent_id UUID    NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  day      DATE    NOT NULL,
  action   TEXT    NOT NULL,
  reason   TEXT    NOT NULL DEFAULT '',
  uses     INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (agent_id, day, action, reason)
);

-- What agent_uses still holds.
INSERT INTO agent_usage_daily (agent_id, day, action, reason, uses)
SELECT agent_id, (created_at AT TIME ZONE 'UTC')::date, action,
       CASE WHEN action = 'login_attempt' THEN LEFT(split_part(detail, ' · ', 2), 60) ELSE '' END,
       COUNT(*)
FROM agent_uses
GROUP BY 1, 2, 3, 4;
