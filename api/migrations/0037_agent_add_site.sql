-- An agent's sign-in that ended on a site its login doesn't cover, reached
-- by a redirect from one it does (app.slack.com from acme.slack.com): the
-- MCP keeps the session in memory and asks the user to add that site to the
-- login (`tool = 'add_site'`, the site in `query`). The user answers in the
-- extension, which adds the site to the login and rewrites the agent's copy
-- first; allowing names that copy's revision (`site_revision`), the only one
-- the MCP then accepts.
--   site_from: the covered host the redirect came from.
--   site_same: whether both are on the same registrable domain, computed by
--              the server (Public Suffix List); the extension checks again.
--   site_base_revision: the revision of the copy the sign-in opened. The
--              extension rewrites the copy from exactly that one, so the
--              revision it answers with differs only by what it wrote.
ALTER TABLE agent_requests
  ADD COLUMN site_from TEXT,
  ADD COLUMN site_same BOOLEAN,
  ADD COLUMN site_base_revision BIGINT,
  ADD COLUMN site_revision BIGINT,
  ADD COLUMN site_expires_at TIMESTAMPTZ;

-- An add_site request always says where it came from, the copy it was asked
-- about and when it ends.
ALTER TABLE agent_requests ADD CONSTRAINT agent_requests_add_site_fields
  CHECK (tool <> 'add_site' OR (site_from IS NOT NULL AND site_base_revision IS NOT NULL AND site_expires_at IS NOT NULL));
