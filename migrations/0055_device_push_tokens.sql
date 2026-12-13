-- Native mobile push tokens (iOS PushKit VoIP & Android FCM) for ringing calls when the app is closed.
CREATE TABLE device_push_tokens (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  platform TEXT NOT NULL CHECK (platform IN ('ios_voip', 'android_fcm')),
  token TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (platform, token)
);

CREATE INDEX device_push_tokens_user ON device_push_tokens(user_id, platform);
