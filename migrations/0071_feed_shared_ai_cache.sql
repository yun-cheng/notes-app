-- Shared public-URL AI caches (zero duplicate LLM cost across users reading overlapping public boards)
-- and per-board / per-source automation controls for Auto-Digest & Auto-Summarize Comments:
-- 1. `feed_url_ai`: shared objective AI Digest cache keyed by (url_hash, lang) with source_hash anti-poisoning check.
--    Strictly restricted to public open Spaces (no user_id, vault_id, or private interest prompts).
-- 2. `feed_comment_summaries`: shared PTT & Dcard comment summary cache keyed by (url_hash, lang) with content_hash
--    verification and TTL / comment-growth invalidation.
-- 3. `feed_taste_profiles` columns:
--    - `auto_digest_sources`: JSON array of normalized source keys (e.g. `["ptt:stock","ptt:soft_job"]`), `[]` = all boards.
--    - `auto_summarize_comments`: 0/1 opt-in to auto-summarize comments when opening a post (5+ comments).
--    - `auto_summarize_sources`: JSON array of normalized source keys for auto-summarizing comments, `[]` = all boards.

CREATE TABLE IF NOT EXISTS feed_url_ai (
  url_hash TEXT NOT NULL,
  lang TEXT NOT NULL DEFAULT 'en',
  source_hash TEXT NOT NULL DEFAULT '',
  labels TEXT NOT NULL DEFAULT '[]',
  summary TEXT NOT NULL DEFAULT '',
  cluster_key TEXT NOT NULL DEFAULT '',
  cluster_title TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT 'news',
  quality INTEGER NOT NULL DEFAULT 3,
  entities TEXT NOT NULL DEFAULT '[]',
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (url_hash, lang)
);

CREATE INDEX IF NOT EXISTS idx_feed_url_ai_updated
  ON feed_url_ai(updated_at DESC);

CREATE TABLE IF NOT EXISTS feed_comment_summaries (
  url_hash TEXT NOT NULL,
  lang TEXT NOT NULL DEFAULT 'zh-Hant',
  platform TEXT NOT NULL DEFAULT '',
  trusted INTEGER NOT NULL DEFAULT 0,
  content_hash TEXT NOT NULL DEFAULT '',
  comment_count INTEGER NOT NULL DEFAULT 0,
  summary TEXT NOT NULL DEFAULT '',
  highlights TEXT NOT NULL DEFAULT '[]',
  contrarian TEXT NOT NULL DEFAULT '',
  generated_at INTEGER NOT NULL,
  PRIMARY KEY (url_hash, lang)
);

CREATE INDEX IF NOT EXISTS idx_feed_comment_summaries_gen
  ON feed_comment_summaries(generated_at DESC);

ALTER TABLE feed_taste_profiles ADD COLUMN auto_digest_sources TEXT NOT NULL DEFAULT '[]';
ALTER TABLE feed_taste_profiles ADD COLUMN auto_summarize_comments INTEGER NOT NULL DEFAULT 0;
ALTER TABLE feed_taste_profiles ADD COLUMN auto_summarize_sources TEXT NOT NULL DEFAULT '[]';
