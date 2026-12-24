-- Per-user in-app saved/bookmarked feed posts (distinct from space-wide Pin and Save to Space).
-- Stored alongside per-user vote/signals on `feed_feedback` so digest hydration requires no extra join
-- and card deletion/prune cascades automatically.

ALTER TABLE feed_feedback ADD COLUMN saved INTEGER NOT NULL DEFAULT 0 CHECK (saved IN (0, 1));
ALTER TABLE feed_feedback ADD COLUMN saved_at INTEGER NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_feed_feedback_user_saved
  ON feed_feedback(user_id, saved, saved_at DESC)
  WHERE saved = 1;
