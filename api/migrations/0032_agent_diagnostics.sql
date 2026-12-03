-- What the MCP server runs on, for support and debugging (never a value):
-- its version (the x-otpilot-mcp header), the platform it reported, and when
-- its last session started. agent_events keeps each session and each error a
-- tool hit unexpectedly (a browser that wouldn't launch…), last 100 per agent.
ALTER TABLE agents
  ADD COLUMN mcp_version TEXT,
  ADD COLUMN platform TEXT,
  ADD COLUMN session_at TIMESTAMPTZ;

CREATE TABLE agent_events (
  id         BIGSERIAL   PRIMARY KEY,
  agent_id   UUID        NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  kind       TEXT        NOT NULL CHECK (kind IN ('session', 'error')),
  tool       TEXT,
  detail     TEXT        NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX agent_events_agent ON agent_events (agent_id, id DESC);
