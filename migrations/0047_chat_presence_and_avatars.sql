-- Online/last-seen presence, reciprocal chat privacy toggles, custom user avatars, read receipts, and ephemeral typing indicators.
ALTER TABLE users ADD COLUMN last_seen_at INTEGER;
ALTER TABLE users ADD COLUMN share_online INTEGER NOT NULL DEFAULT 1;
ALTER TABLE users ADD COLUMN share_read INTEGER NOT NULL DEFAULT 1;
ALTER TABLE users ADD COLUMN avatar TEXT;

ALTER TABLE vault_members ADD COLUMN read_at INTEGER NOT NULL DEFAULT 0;

CREATE TABLE vault_typing (
  vault_id TEXT NOT NULL REFERENCES vaults(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  until_at INTEGER NOT NULL,
  PRIMARY KEY (vault_id, user_id)
);

CREATE INDEX idx_vault_typing_vault ON vault_typing (vault_id, until_at);
