-- Read status that follows an account between its devices.
--
-- 1. `feed_reads`: which feed posts the account has read (or marked unread again), and when. `at` is when it happened
--    on the device, so the latest action wins whichever device reports last; `updated_at` is when it reached the
--    server, for a device to ask only for what changed since it last asked. Keyed by card first, so deleting a card
--    finds its rows without an index of their own: every post read is then two row writes, not four.
-- 2. `users.read_mark`: bumped as read status changes. An open live stream already reads this row every few seconds
--    for `live_mark`, so telling the other devices costs no extra reads, and no full sync.

CREATE TABLE feed_reads (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  card_id TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
  at INTEGER NOT NULL,
  read INTEGER NOT NULL CHECK (read IN (0, 1)),
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (card_id, user_id)
) WITHOUT ROWID;

CREATE INDEX idx_feed_reads_user_updated ON feed_reads(user_id, updated_at);

ALTER TABLE users ADD COLUMN read_mark INTEGER NOT NULL DEFAULT 0;
