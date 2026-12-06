-- Search inside photos (2026-12-07): scene summary, keywords/objects, and OCR text extracted by Workers AI for
-- photos in non-encrypted spaces so search finds them offline on every device. Never populated for encrypted spaces,
-- and purged if a space is later encrypted.
CREATE TABLE photo_vision (
  photo_id TEXT PRIMARY KEY,
  vault_id TEXT NOT NULL REFERENCES vaults(id) ON DELETE CASCADE,
  summary TEXT NOT NULL,
  labels TEXT NOT NULL,
  ocr TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX photo_vision_vault ON photo_vision (vault_id);

-- Daily per-account photo vision indexing count (UTC day), capping Workers AI cost.
CREATE TABLE vision_counts (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  count INTEGER NOT NULL,
  PRIMARY KEY (user_id, day)
);
