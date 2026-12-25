-- D1 row-read exhaustion hardening:
-- Eliminates multi-million daily D1 row reads caused by quadratic O(P*C) photo ephemeral scans,
-- full-table `calls`/`call_signals` scans on 15s `/calls/active` polling, cross-tenant `comments_open`
-- scans on `/shared`, full-table `cards` scans on trashed disappearing cleanup, `drive_deletions`
-- queue scans, unfiltered `feed_feedback` vote scans, and unwatermarked `runScheduledFeedAi` sweeps.

-- 1. Denormalize `vault_id` on `comments` so `openCommentCounts` reads only the viewer's own vaults
--    (via `comments_vault_open`) instead of scanning every open comment across all tenants.
ALTER TABLE comments ADD COLUMN vault_id TEXT;
UPDATE comments SET vault_id = (SELECT vault_id FROM cards WHERE cards.id = comments.card_id) WHERE vault_id IS NULL;
CREATE INDEX IF NOT EXISTS comments_vault_open ON comments(vault_id, card_id) WHERE resolved_at IS NULL;

-- 2. Watermark `feed_taste_profiles.last_auto_digest_seq` (highest card seq across open vaults) so
--    the scheduled feed AI cron skips scanning recent feed cards when no cards have changed.
ALTER TABLE feed_taste_profiles ADD COLUMN last_auto_digest_seq INTEGER NOT NULL DEFAULT 0;

-- 3. Widen `idx_cards_expires_at` to cover both `deleted = 0` and `deleted = 1` so hourly trashed
--    expiring-card sweeps never full-scan `cards`.
DROP INDEX IF EXISTS idx_cards_expires_at;
CREATE INDEX IF NOT EXISTS idx_cards_expires_at ON cards(deleted, expires_at) WHERE expires_at IS NOT NULL;

-- 4. Targeted partial indexes for ephemeral (expiring / view-once) cards — empty for normal notes
--    and feed items, turning O(P*C) vault-wide `instr(payload)` scans into 0-row lookups on normal spaces.
CREATE INDEX IF NOT EXISTS idx_cards_vault_expires ON cards(vault_id, expires_at) WHERE expires_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_cards_vault_view_once
  ON cards(vault_id, id)
  WHERE substr(payload, 1, 1) = '{' AND json_valid(payload) AND COALESCE(json_extract(payload, '$.viewOnce'), 0) != 0;
CREATE INDEX IF NOT EXISTS idx_cards_vault_json_expires
  ON cards(vault_id, id)
  WHERE substr(payload, 1, 1) = '{' AND json_valid(payload) AND json_extract(payload, '$.expiresAt') IS NOT NULL;

-- 5. Active/ringing call & signal pruning indexes so `GET /calls/active` and `pruneStaleCalls`
--    never full-scan historical ended `calls` or `call_signals`.
CREATE INDEX IF NOT EXISTS idx_calls_active_state ON calls(state, created_at) WHERE state IN ('ringing', 'active');
CREATE INDEX IF NOT EXISTS idx_call_signals_created ON call_signals(created_at);
CREATE INDEX IF NOT EXISTS idx_call_participants_active ON call_participants(state, last_seen) WHERE state IN ('joined', 'waiting');

-- 6. Partial index for explicit user feed votes (`vote != 0`) so implicit `vote = 0` signals never
--    bloat `loadRecentFeedVotes`.
CREATE INDEX IF NOT EXISTS idx_feed_feedback_user_voted ON feed_feedback(user_id, updated_at DESC) WHERE vote != 0;

-- 7. Cron & daily cleanup indexes eliminating full-table scans on `drive_deletions`, `reminders`,
--    deleted `cards`, `vaults` (`autoDeleteSeconds`), orphaned `space_feed_items`, sent reminders/scheduled
--    cards, `photo_places`, `photo_vision`, pending `report_messages`, and daily quota counters.
CREATE INDEX IF NOT EXISTS idx_drive_deletions_ready ON drive_deletions(queued_at, tries);
CREATE INDEX IF NOT EXISTS idx_reminders_due_card ON reminders(due, card_id);
CREATE INDEX IF NOT EXISTS idx_cards_deleted_updated ON cards(updated_at) WHERE deleted = 1;
CREATE INDEX IF NOT EXISTS idx_vaults_auto_delete ON vaults(id) WHERE encryption IS NULL AND chat_settings LIKE '%autoDeleteSeconds%';
CREATE INDEX IF NOT EXISTS idx_space_feed_items_orphan ON space_feed_items(created_at) WHERE feed_id IS NULL;
CREATE INDEX IF NOT EXISTS idx_entry_reminders_sent ON entry_reminders(sent_at) WHERE sent_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_scheduled_cards_sent ON scheduled_cards(sent_at) WHERE sent_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_photo_places_updated ON photo_places(updated_at);
CREATE INDEX IF NOT EXISTS idx_photo_vision_updated ON photo_vision(updated_at);
CREATE INDEX IF NOT EXISTS idx_report_messages_pending ON report_messages(id) WHERE card_id IS NULL AND author != 'note';
CREATE INDEX IF NOT EXISTS idx_feed_ai_counts_day ON feed_ai_counts(day);
CREATE INDEX IF NOT EXISTS idx_translation_counts_day ON translation_counts(day);
