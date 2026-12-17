-- AI Personal Newsroom for Feed-Linked Spaces:
-- 1. `feed_card_ai`: batched Gemma 4 enrichment per (card_id, lang) (labels, 1-line TL;DR, story cluster key, content kind, quality score, entities).
--    Strictly restricted to non-encrypted Spaces with cloud AI enabled; purged on deletion, encryption, cloud AI opt-out, or move into a protected space.
-- 2. `feed_taste_profiles`: per-user steerable ranking algorithm (explicit interest prompt + label/author/kind overrides + implicit learned weights + serendipity).
-- 3. `feed_feedback`: per-user 👍/👎 votes and idempotent implicit engagement signals per feed card.
-- 4. `feed_briefings`: cached AI trend summaries across Overall (30d), Recent (24h / 7d), and Per-Label lenses with content fingerprinting.
-- 5. `feed_ai_counts`: per-user daily Workers AI quota metering for feed enrichment, briefings, and Ask My Feed.

CREATE TABLE IF NOT EXISTS feed_card_ai (
  card_id TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
  lang TEXT NOT NULL DEFAULT 'en',
  vault_id TEXT NOT NULL REFERENCES vaults(id) ON DELETE CASCADE,
  source_hash TEXT NOT NULL DEFAULT '',
  labels TEXT NOT NULL DEFAULT '[]',
  summary TEXT NOT NULL DEFAULT '',
  cluster_key TEXT NOT NULL DEFAULT '',
  cluster_title TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT 'news',
  quality INTEGER NOT NULL DEFAULT 3,
  entities TEXT NOT NULL DEFAULT '[]',
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (card_id, lang)
);

CREATE INDEX IF NOT EXISTS idx_feed_card_ai_vault_updated ON feed_card_ai(vault_id, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_cards_feed_vault_created
  ON cards(vault_id, coalesce(json_extract(payload, '$.createdAt'), updated_at) DESC)
  WHERE deleted = 0 AND substr(payload, 1, 1) = '{' AND json_type(payload, '$.feed') = 'object';

CREATE TABLE IF NOT EXISTS feed_taste_profiles (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  lang TEXT NOT NULL DEFAULT '',
  interest_prompt TEXT NOT NULL DEFAULT '',
  label_weights TEXT NOT NULL DEFAULT '{}',
  author_weights TEXT NOT NULL DEFAULT '{}',
  kind_weights TEXT NOT NULL DEFAULT '{}',
  learned_labels TEXT NOT NULL DEFAULT '{}',
  learned_authors TEXT NOT NULL DEFAULT '{}',
  learned_kinds TEXT NOT NULL DEFAULT '{}',
  serendipity REAL NOT NULL DEFAULT 0.15,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS feed_feedback (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  card_id TEXT NOT NULL REFERENCES cards(id) ON DELETE CASCADE,
  vote INTEGER NOT NULL DEFAULT 0 CHECK (vote IN (-1, 0, 1)),
  signals TEXT NOT NULL DEFAULT '[]',
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, card_id)
);

CREATE INDEX IF NOT EXISTS idx_feed_feedback_user_updated ON feed_feedback(user_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_feed_feedback_card ON feed_feedback(card_id);

CREATE TABLE IF NOT EXISTS feed_briefings (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  scope_key TEXT NOT NULL,
  window_key TEXT NOT NULL,
  label TEXT NOT NULL DEFAULT '',
  lang TEXT NOT NULL DEFAULT 'en',
  fingerprint TEXT NOT NULL DEFAULT '',
  headline TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  highlights TEXT NOT NULL DEFAULT '[]',
  contrarian TEXT NOT NULL DEFAULT '',
  card_count INTEGER NOT NULL DEFAULT 0,
  generated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, scope_key)
);

CREATE INDEX IF NOT EXISTS idx_feed_briefings_generated ON feed_briefings(generated_at);

CREATE TABLE IF NOT EXISTS feed_ai_counts (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  used INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, day)
);
