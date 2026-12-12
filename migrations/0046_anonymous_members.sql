-- Opt-in anonymous joining per invite link and space-scoped pseudonymous aliases on vault_members.
ALTER TABLE vault_invite_links ADD COLUMN allow_anonymous INTEGER NOT NULL DEFAULT 0;
ALTER TABLE vault_members ADD COLUMN alias TEXT;
ALTER TABLE vault_members ADD COLUMN alias_id TEXT;

CREATE UNIQUE INDEX idx_vault_members_alias_id
  ON vault_members (vault_id, alias_id)
  WHERE alias_id IS NOT NULL;
