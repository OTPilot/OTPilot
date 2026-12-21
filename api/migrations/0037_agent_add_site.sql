-- An agent's sign-in that ended on a site its login doesn't cover, reached
-- by a redirect from one it does (app.slack.com from acme.slack.com): the
-- MCP keeps the session in memory and asks the user to add that site to the
-- login (`tool = 'add_site'`, the site in `query`). The user answers in the
-- extension, which adds the site to the login and rewrites the agent's copy
-- first; allowing names that copy's revision (`site_revision`), the only one
-- the MCP then accepts.
--   site_from: the covered host the redirect came from.
--   site_same: whether the MCP saw both on the same registrable domain (the
--              extension checks it again; never trusted on its own).
--   site_base_revision: the revision of the copy the sign-in opened. The
--              extension rewrites the copy from exactly that one, so the
--              revision it answers with differs only by what it wrote.
ALTER TABLE agent_requests
  ADD COLUMN site_from TEXT,
  ADD COLUMN site_same BOOLEAN,
  ADD COLUMN site_base_revision BIGINT,
  ADD COLUMN site_revision BIGINT,
  ADD COLUMN site_expires_at TIMESTAMPTZ;
