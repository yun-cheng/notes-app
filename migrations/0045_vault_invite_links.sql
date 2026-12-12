-- Shareable invite links for joining a shared space with optional expiration and use limit.
CREATE TABLE vault_invite_links (
  token TEXT PRIMARY KEY,
  vault_id TEXT NOT NULL REFERENCES vaults(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('editor', 'viewer')),
  created_by TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER,
  max_uses INTEGER,
  uses INTEGER NOT NULL DEFAULT 0,
  revoked_at INTEGER
);

CREATE INDEX idx_vault_invite_links_vault ON vault_invite_links (vault_id, revoked_at);
