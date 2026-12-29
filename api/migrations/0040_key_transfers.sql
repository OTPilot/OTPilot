-- "Set up another computer": the account's vault key wrapped with a key derived
-- from a one-time code (made and shown by the extension, never sent here), for
-- ten minutes. One per account. The server gets no code or key.
CREATE TABLE key_transfers (
    user_id       UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    id            UUID NOT NULL,
    -- NULL once the other computer said it's set up: the row then only says so.
    wrapped       TEXT,
    -- The sign-in that made it: only that one may ask how it's going.
    session_id    TEXT,
    device_name   TEXT NOT NULL,
    expires_at    TIMESTAMPTZ NOT NULL,
    downloaded_at TIMESTAMPTZ,
    done_at       TIMESTAMPTZ,
    -- The browser that downloaded it, as it described itself.
    finished_by   TEXT
);
