-- Opt-in recovery with the master password: a copy of the account's vault key
-- wrapped with it (PBKDF2-SHA256 + AES-GCM, made by the extension). The server
-- gets no password, key, hash or verifier of either.
-- The row outlives the copy: `revision` goes up with every publication and
-- every removal request, and an upload has to name the current one. So an
-- upload prepared before (a retry, a delayed or cancelled request) is refused,
-- with no list of past ids to keep.
CREATE TABLE key_recovery (
    user_id     UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    revision    BIGINT NOT NULL DEFAULT 0,
    copy_id     UUID,
    wrapped     TEXT,
    device_name TEXT,
    set_at      TIMESTAMPTZ
);

-- Downloads of the copy, for the per-sign-in and per-account limits; rows past
-- the window are deleted on the next download.
CREATE TABLE key_recovery_downloads (
    user_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    session_id TEXT,
    at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX key_recovery_downloads_user ON key_recovery_downloads (user_id, at);
