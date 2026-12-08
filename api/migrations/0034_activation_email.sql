-- Getting-started email, sent once 3 days after signing up (trial.rs).
-- Claimed in the same UPDATE that picks the users, so two API instances
-- never send it twice; released when the email queue drops it.
ALTER TABLE users ADD COLUMN activation_sent_at TIMESTAMPTZ;
