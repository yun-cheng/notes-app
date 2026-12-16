-- Feed-linked Spaces: subscribe any non-encrypted Space to RSS / Atom / JSON Feeds
-- (including self-hosted RSSHub / RSS-Bridge) or receive posts via a scoped push bridge
-- (e.g. instagrapi for Instagram home feed, twikit for X timeline, or a browser extension).

CREATE TABLE space_feeds (
  id TEXT PRIMARY KEY,
  vault_id TEXT NOT NULL REFERENCES vaults(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('rss', 'push')),
  platform TEXT NOT NULL DEFAULT 'web',
  url TEXT,
  title TEXT NOT NULL,
  token_hash TEXT UNIQUE,
  etag TEXT,
  last_modified TEXT,
  interval_minutes INTEGER NOT NULL DEFAULT 30,
  next_poll_at INTEGER NOT NULL DEFAULT 0,
  last_polled_at INTEGER,
  last_error TEXT,
  last_item_count INTEGER NOT NULL DEFAULT 0,
  error_streak INTEGER NOT NULL DEFAULT 0,
  paused INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX idx_space_feeds_vault ON space_feeds (vault_id, created_at);
CREATE INDEX idx_space_feeds_due ON space_feeds (next_poll_at) WHERE paused = 0 AND kind = 'rss';
CREATE UNIQUE INDEX idx_space_feeds_vault_url ON space_feeds (vault_id, url) WHERE kind = 'rss' AND url IS NOT NULL;

CREATE TABLE space_feed_items (
  vault_id TEXT NOT NULL REFERENCES vaults(id) ON DELETE CASCADE,
  feed_id TEXT REFERENCES space_feeds(id) ON DELETE SET NULL,
  external_id TEXT NOT NULL,
  card_id TEXT NOT NULL,
  published_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (vault_id, external_id)
);

CREATE INDEX idx_space_feed_items_seen ON space_feed_items (last_seen_at);
