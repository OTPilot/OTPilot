-- Recovery approvals never release the ordinary grant. The ciphertext can
-- be collected once; the reservation survives expiry and agent removal.
ALTER TABLE agent_requests ADD COLUMN recovery_payload JSONB, ADD COLUMN recovery_use_id UUID;
CREATE UNIQUE INDEX agent_request_recovery_use ON agent_requests (agent_id, recovery_use_id)
    WHERE recovery_use_id IS NOT NULL;

CREATE TABLE agent_recovery_reservations (
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    item_id UUID NOT NULL,
    code_tag TEXT NOT NULL,
    PRIMARY KEY (user_id, item_id, code_tag)
);
