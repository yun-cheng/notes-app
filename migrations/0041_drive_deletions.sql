-- Photos and files to delete from their owner's Google Drive, once the space they were in is deleted with them:
-- worked through a batch at a time, after the delete and every five minutes, as a space can hold thousands.
CREATE TABLE drive_deletions (
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  drive_file_id TEXT NOT NULL,
  queued_at INTEGER NOT NULL,
  tries INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (owner_id, drive_file_id)
);
