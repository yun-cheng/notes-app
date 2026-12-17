-- Chat wave: archive whole spaces, disappearing entries, view-once tracking, and shareable Space folders.

ALTER TABLE vault_members ADD COLUMN archived_at INTEGER;

ALTER TABLE cards ADD COLUMN expires_at INTEGER;
CREATE INDEX IF NOT EXISTS idx_cards_expires_at ON cards(expires_at) WHERE deleted = 0 AND expires_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS card_view_once (
  card_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  vault_id TEXT NOT NULL REFERENCES vaults(id) ON DELETE CASCADE,
  viewed_at INTEGER NOT NULL,
  PRIMARY KEY (card_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_card_view_once_vault ON card_view_once(vault_id);

CREATE TABLE IF NOT EXISTS folder_invite_links (
  token TEXT PRIMARY KEY,
  creator_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  vault_ids TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'editor',
  created_at INTEGER NOT NULL,
  expires_at INTEGER,
  max_uses INTEGER,
  uses INTEGER NOT NULL DEFAULT 0,
  revoked_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_folder_invite_links_creator ON folder_invite_links(creator_id, created_at);
