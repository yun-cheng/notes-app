-- Generalized priority sync leases across all live connected providers (Notion, future Slack/Linear/etc.).
-- Ensures desktop / web-desktop handles background syncing and media uploads while online,
-- with automatic failover to mobile when higher-priority devices go offline.
CREATE TABLE integration_sync_leases (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  device_id TEXT NOT NULL,
  platform TEXT NOT NULL,
  priority INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, provider)
);

CREATE INDEX integration_sync_leases_expires ON integration_sync_leases(expires_at);

-- Generalized synced source links per account & provider (e.g. Notion pages/databases linked to spaces),
-- with tombstones (`deleted = 1`) so links, sync watermarks, and unlinks stay in sync across devices.
CREATE TABLE integration_synced_links (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  source_id TEXT NOT NULL,
  source_type TEXT NOT NULL,
  title TEXT NOT NULL,
  vault_id TEXT NOT NULL,
  last_synced_at INTEGER NOT NULL DEFAULT 0,
  meta TEXT,
  deleted INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, provider, source_id)
);
