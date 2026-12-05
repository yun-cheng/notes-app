-- Where photos were taken, kept for whoever added each (2026-12-05), apart from the entries everyone in a space reads:
-- readable, or sealed with the space's key in an encrypted space. Sent to everyone in the space only when it shares
-- photo locations (its chat settings' sharePlaces), else to whoever added it alone. With it, what was taken out of the
-- photo's files before they left the device, to put back for them.
CREATE TABLE photo_places (
  photo_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  vault_id TEXT NOT NULL REFERENCES vaults(id) ON DELETE CASCADE,
  data TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX photo_places_vault ON photo_places (vault_id);
CREATE INDEX photo_places_user ON photo_places (user_id);
-- Who added each photo or file, so the server sends its original as it is to them, and without where it was taken to
-- the others in a space that doesn't share that. Null for one added before.
ALTER TABLE attachments ADD COLUMN added_by TEXT;
