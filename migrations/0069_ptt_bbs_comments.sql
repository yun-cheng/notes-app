-- Cached real-time Taiwan PTT 推文 snapshots pushed by a local PyPtt BBS WebSocket bridge
-- (bridges/ptt_bbs_bridge.py) via POST /api/feeds/push. Lets Web/Android/Apple display instant
-- BBS comments even before www.ptt.cc finishes indexing new posts or live [LIVE] pushes.

CREATE TABLE ptt_comments_snapshots (
  vault_id TEXT NOT NULL REFERENCES vaults(id) ON DELETE CASCADE,
  external_id TEXT NOT NULL,
  board TEXT NOT NULL,
  article_id TEXT NOT NULL,
  url TEXT NOT NULL,
  author TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL DEFAULT '',
  published_at INTEGER NOT NULL DEFAULT 0,
  push_count INTEGER NOT NULL DEFAULT 0,
  boo_count INTEGER NOT NULL DEFAULT 0,
  arrow_count INTEGER NOT NULL DEFAULT 0,
  net_score INTEGER NOT NULL DEFAULT 0,
  push_label TEXT NOT NULL DEFAULT '',
  total_count INTEGER NOT NULL DEFAULT 0,
  comments_json TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'bbs',
  fetched_at INTEGER NOT NULL,
  PRIMARY KEY (vault_id, external_id)
);

CREATE INDEX idx_ptt_comments_snapshots_fetched ON ptt_comments_snapshots (fetched_at);
CREATE INDEX idx_ptt_comments_snapshots_vault_url ON ptt_comments_snapshots (vault_id, url);
