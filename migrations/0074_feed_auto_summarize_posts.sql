-- Per-board opt-in to automatically summarize a feed post when opening it (reusing shared `feed_url_ai` cache at 0 quota).
-- - `auto_summarize_posts`: 0/1 opt-in to auto-summarize feed posts when clicking into them.
-- - `auto_summarize_post_sources`: JSON array of normalized source/board keys (e.g. `["ptt:stock","dcard:tech_job"]`), `[]` = all boards.

ALTER TABLE feed_taste_profiles ADD COLUMN auto_summarize_posts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE feed_taste_profiles ADD COLUMN auto_summarize_post_sources TEXT NOT NULL DEFAULT '[]';
