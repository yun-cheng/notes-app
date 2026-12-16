-- Per-entry reminders (Telegram-style): works on any entry (notes, todos, media, or other members' messages).
-- scope = 'me' reminds only the user who created it; scope = 'everyone' reminds all members of the space.
CREATE TABLE entry_reminders (
  id TEXT PRIMARY KEY,
  card_id TEXT NOT NULL,
  vault_id TEXT NOT NULL REFERENCES vaults(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  scope TEXT NOT NULL DEFAULT 'me' CHECK (scope IN ('me', 'everyone')),
  remind_at INTEGER NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  sent_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX entry_reminders_due ON entry_reminders(remind_at) WHERE sent_at IS NULL;
CREATE INDEX entry_reminders_vault ON entry_reminders(vault_id, remind_at) WHERE sent_at IS NULL;
CREATE INDEX entry_reminders_user ON entry_reminders(user_id, remind_at) WHERE sent_at IS NULL;
CREATE INDEX entry_reminders_card ON entry_reminders(card_id) WHERE sent_at IS NULL;
CREATE UNIQUE INDEX entry_reminders_uniq_me ON entry_reminders(card_id, user_id) WHERE scope = 'me' AND sent_at IS NULL;
CREATE UNIQUE INDEX entry_reminders_uniq_all ON entry_reminders(card_id) WHERE scope = 'everyone' AND sent_at IS NULL;

-- Scheduled messages (Telegram-style "Schedule message"): held until send_at, then published as a real card.
-- When remind = 1, also sends a reminder notification on publish (to sender or everyone in the space).
CREATE TABLE scheduled_cards (
  id TEXT PRIMARY KEY,
  vault_id TEXT NOT NULL REFERENCES vaults(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  send_at INTEGER NOT NULL,
  payload TEXT NOT NULL,
  remind INTEGER NOT NULL DEFAULT 0,
  remind_scope TEXT NOT NULL DEFAULT 'me' CHECK (remind_scope IN ('me', 'everyone')),
  sent_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX scheduled_cards_due ON scheduled_cards(send_at) WHERE sent_at IS NULL;
CREATE INDEX scheduled_cards_user ON scheduled_cards(user_id, send_at) WHERE sent_at IS NULL;
CREATE INDEX scheduled_cards_vault ON scheduled_cards(vault_id, send_at) WHERE sent_at IS NULL;
