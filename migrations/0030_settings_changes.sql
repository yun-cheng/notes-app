-- What was changed in settings, by whom and through what (2026-12-05): a space's settings for everyone in it, a
-- member's own in a space, and an account's own. Never a PIN or a key: only that one was set or removed.
CREATE TABLE settings_changes (
  id TEXT PRIMARY KEY,
  at INTEGER NOT NULL,
  scope TEXT NOT NULL CHECK (scope IN ('space', 'member', 'account')),
  vault_id TEXT,
  -- Whose setting a member's or account's change is; for a space's, who made it.
  user_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  -- The AI app it was made through, by name; null from the apps themselves.
  via TEXT,
  field TEXT NOT NULL,
  before TEXT,
  after TEXT
);
CREATE INDEX settings_changes_vault ON settings_changes (vault_id, at);
CREATE INDEX settings_changes_user ON settings_changes (user_id, at);
-- Whether AI apps may change this account's settings (the few they're let), off unless turned on.
ALTER TABLE users ADD COLUMN ai_settings INTEGER NOT NULL DEFAULT 0;
