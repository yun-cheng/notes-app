-- Per-vault admin/chat moderation settings, admin flag on memberships and invites,
-- slow-mode post timestamp, and synced custom chat folders per user.
ALTER TABLE vaults ADD COLUMN chat_settings TEXT;
ALTER TABLE vaults ADD COLUMN only_admins_post INTEGER NOT NULL DEFAULT 0;
ALTER TABLE vault_members ADD COLUMN is_admin INTEGER NOT NULL DEFAULT 0;
ALTER TABLE vault_members ADD COLUMN last_posted_at INTEGER;
ALTER TABLE vault_invites ADD COLUMN is_admin INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN chat_folders TEXT;

DROP VIEW vault_access;
CREATE VIEW vault_access AS
  SELECT m.vault_id, m.user_id,
    CASE WHEN m.role = 'editor' AND m.is_admin = 1 THEN 'admin' ELSE m.role END AS role,
    v.only_admins_post
  FROM vault_members m JOIN vaults v ON v.id = m.vault_id
  WHERE m.role = 'owner' OR NOT ((v.members_need_pin = 1 AND m.pin_hash IS NULL) OR (v.encryption IS NOT NULL AND m.key_grant IS NULL));
