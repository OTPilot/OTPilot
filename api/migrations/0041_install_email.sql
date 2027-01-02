-- Install email, sent once a day after signing up to an account that never
-- connected the extension (trial.rs). Claimed and released like the others.
ALTER TABLE users ADD COLUMN install_sent_at TIMESTAMPTZ;
