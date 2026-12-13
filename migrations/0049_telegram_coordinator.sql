-- Priority upload lease so desktop/web-desktop handles Telegram media uploads when online,
-- with automatic failover to mobile when no higher-priority device is active.
CREATE TABLE telegram_upload_leases (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL,
  platform TEXT NOT NULL,
  priority INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX telegram_upload_leases_expires ON telegram_upload_leases(expires_at);

-- Synced per-account list of linked Telegram chats so signing into Telegram on another device
-- automatically adopts linked chats and mirrors unlinks across platforms.
CREATE TABLE telegram_synced_links (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  chat_id TEXT NOT NULL,
  peer_id INTEGER NOT NULL,
  vault_id TEXT NOT NULL,
  name TEXT NOT NULL,
  mode TEXT NOT NULL DEFAULT 'all',
  since INTEGER NOT NULL,
  deleted INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, chat_id)
);
