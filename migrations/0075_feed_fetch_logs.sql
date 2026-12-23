-- Per-space feed fetch log for boards, posts, and comments (bounded to latest 100 rows per space).
CREATE TABLE IF NOT EXISTS feed_fetch_logs (
  id TEXT PRIMARY KEY,
  vault_id TEXT NOT NULL REFERENCES vaults(id) ON DELETE CASCADE,
  feed_id TEXT,
  kind TEXT NOT NULL,
  platform TEXT NOT NULL,
  target TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'server',
  status TEXT NOT NULL DEFAULT 'ok',
  imported INTEGER NOT NULL DEFAULT 0,
  updated INTEGER NOT NULL DEFAULT 0,
  item_count INTEGER NOT NULL DEFAULT 0,
  message TEXT,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_feed_fetch_logs_vault_time
  ON feed_fetch_logs(vault_id, created_at DESC);
