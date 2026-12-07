-- A number per space, up with each change to where its photos were taken ('places') or what AI read in them ('vision')
-- (2026-12-08), so a device that asks each minute hears "nothing new" from a few rows, not from all of them.
CREATE TABLE photo_versions (
  vault_id TEXT NOT NULL REFERENCES vaults(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  version INTEGER NOT NULL,
  PRIMARY KEY (vault_id, kind)
);
-- What changed since a device last asked, without reading the rest.
CREATE INDEX photo_vision_changed ON photo_vision (vault_id, updated_at);
DROP INDEX photo_vision_vault;
