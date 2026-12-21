-- Query-plan audit indexes (proven by `server/queryPlan.test.ts` via `EXPLAIN QUERY PLAN`):
-- Only indexes that eliminate real full table `SCAN`s on hot or cascading server paths are included
-- (avoiding redundant secondary B-trees or duplicate partial JSON indexes on write-heavy tables).
--
-- 1. `idx_entry_reminders_card_all`: eliminates O(N×M) correlated full `SCAN entry_reminders` in
--    `spaceFeeds.ts` (`pruneExpiredFeedCards` `NOT EXISTS (SELECT 1 FROM entry_reminders WHERE card_id = c.id)`),
--    where the existing partial `entry_reminders_card` (`WHERE sent_at IS NULL`) cannot be used.
-- 2. `idx_entry_reminders_vault_all`: eliminates full `SCAN entry_reminders` in `vaults.ts` when scrubbing
--    titles on vault encryption / plaintext purge (`WHERE vault_id = ? AND title != ''`).
-- 3. `idx_scheduled_cards_vault_all`: eliminates full `SCAN scheduled_cards` in `vaults.ts` when purging
--    plaintext scheduled messages on encryption (`WHERE vault_id = ? AND NOT (payload GLOB 'e1:*')`),
--    where partial `scheduled_cards_vault` (`WHERE sent_at IS NULL`) cannot be used.
-- 4. `idx_sealed_reminders_sub` & `idx_reminders_sent_sub`: eliminate full table `SCAN`s in `reminders.ts`
--    when rotating or replacing a browser push subscription (`WHERE subscription_id = ?`).

CREATE INDEX IF NOT EXISTS idx_entry_reminders_card_all
  ON entry_reminders(card_id);

CREATE INDEX IF NOT EXISTS idx_entry_reminders_vault_all
  ON entry_reminders(vault_id);

CREATE INDEX IF NOT EXISTS idx_scheduled_cards_vault_all
  ON scheduled_cards(vault_id);

CREATE INDEX IF NOT EXISTS idx_sealed_reminders_sub
  ON sealed_reminders(subscription_id);

CREATE INDEX IF NOT EXISTS idx_reminders_sent_sub
  ON reminders_sent(subscription_id);
