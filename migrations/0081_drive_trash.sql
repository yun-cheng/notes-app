-- What's deleted from Google Drive goes to Drive's own trash, which keeps it 30 days more. `erase` marks what must go at
-- once instead: what was ever in a view-once or disappearing entry, and readable copies in a space since encrypted. Its
-- entry is long gone when it's deleted, so it's marked before.
ALTER TABLE attachments ADD COLUMN erase INTEGER NOT NULL DEFAULT 0;
ALTER TABLE drive_deletions ADD COLUMN erase INTEGER NOT NULL DEFAULT 0;
-- Shared by its Drive link, which still opens a file in Drive's trash: closed first.
ALTER TABLE drive_deletions ADD COLUMN linked INTEGER NOT NULL DEFAULT 0;

-- Those already in one.
UPDATE attachments SET erase = 1 WHERE sealed = 0 AND (
  EXISTS (SELECT 1 FROM vaults v WHERE v.id = attachments.vault_id AND v.encryption IS NOT NULL)
  OR EXISTS (SELECT 1 FROM cards c WHERE c.vault_id = attachments.vault_id AND c.expires_at IS NOT NULL AND instr(c.payload, attachments.id) > 0)
  OR EXISTS (
    SELECT 1 FROM cards c WHERE c.vault_id = attachments.vault_id
      AND substr(c.payload, 1, 1) = '{' AND json_valid(c.payload) AND COALESCE(json_extract(c.payload, '$.viewOnce'), 0) != 0
      AND instr(c.payload, attachments.id) > 0
  )
);
