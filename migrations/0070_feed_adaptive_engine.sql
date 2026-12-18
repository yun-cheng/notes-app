-- Adaptive Personal Feed Engine (PR 2):
-- 1. Extend `feed_taste_profiles` with per-source/board explicit weights & Beta-Bernoulli bandit stats,
--    learned bilingual keywords, L2-normalized Int8 BGE-M3 positive/negative taste centroids, and daily reading budget.
-- 2. Add `feed_url_embeddings`: shared cache of compact Int8 BGE-M3 embeddings & strictly public feed URL metadata
--    (no user_id, vault_id, or private card data) so friends reading overlapping public boards share 0-cost embeddings
--    and power cross-board discovery.

ALTER TABLE feed_taste_profiles ADD COLUMN source_weights TEXT NOT NULL DEFAULT '{}';
ALTER TABLE feed_taste_profiles ADD COLUMN source_stats TEXT NOT NULL DEFAULT '{}';
ALTER TABLE feed_taste_profiles ADD COLUMN learned_keywords TEXT NOT NULL DEFAULT '{}';
ALTER TABLE feed_taste_profiles ADD COLUMN pos_vec TEXT NOT NULL DEFAULT '';
ALTER TABLE feed_taste_profiles ADD COLUMN neg_vec TEXT NOT NULL DEFAULT '';
ALTER TABLE feed_taste_profiles ADD COLUMN reading_budget TEXT NOT NULL DEFAULT '{}';

CREATE TABLE IF NOT EXISTS feed_url_embeddings (
  url_hash TEXT PRIMARY KEY,
  platform TEXT NOT NULL DEFAULT 'web',
  source_key TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL DEFAULT '',
  url TEXT NOT NULL DEFAULT '',
  author TEXT NOT NULL DEFAULT '',
  push_label TEXT NOT NULL DEFAULT '',
  push_score INTEGER,
  comment_count INTEGER,
  published_at INTEGER NOT NULL DEFAULT 0,
  source_hash TEXT NOT NULL DEFAULT '',
  embedding TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_feed_url_emb_source_pub
  ON feed_url_embeddings(platform, source_key, published_at DESC);

CREATE INDEX IF NOT EXISTS idx_feed_url_emb_updated
  ON feed_url_embeddings(updated_at DESC);
