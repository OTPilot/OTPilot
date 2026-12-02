-- Live 2FA codes shared with a collection (2-of-2, like share_access): the
-- server keeps K2 = K xor K1; K1 is encrypted under the collection's key
-- (end to end: the server never sees it), so whoever is a member — now or
-- later — can open it. Generating a code checks membership at that moment,
-- so leaving or being removed from the collection ends access.
CREATE TABLE shared_code_collections (
  shared_code_id             UUID        NOT NULL REFERENCES shared_codes(id) ON DELETE CASCADE,
  collection_id              UUID        NOT NULL REFERENCES collections(id) ON DELETE CASCADE,
  server_share               TEXT        NOT NULL,
  encrypted_collection_share TEXT        NOT NULL,
  created_at                 TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (shared_code_id, collection_id)
);
CREATE INDEX shared_code_collections_collection ON shared_code_collections (collection_id);
