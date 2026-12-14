-- Durable, cross-device translations of non-encrypted entries so translations persist permanently across devices
-- and can be reused across members of a shared space without re-running Workers AI.
-- Rows cascade-delete when a card is deleted, and are explicitly deleted if a card moves into an encrypted space
-- or a space turns encryption on.
CREATE TABLE IF NOT EXISTS card_translations (
  card_id TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
  target_lang TEXT NOT NULL,
  source_text TEXT NOT NULL,
  from_lang TEXT NOT NULL,
  pieces TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (card_id, target_lang)
);

CREATE INDEX IF NOT EXISTS card_translations_updated ON card_translations(updated_at);
