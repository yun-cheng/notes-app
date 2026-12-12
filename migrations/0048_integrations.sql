-- Connected external sync providers per account (e.g. Notion API, Google Photos Picker).
CREATE TABLE user_integrations (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  access_token TEXT NOT NULL,
  refresh_token TEXT,
  access_expires_at INTEGER,
  account_label TEXT,
  meta TEXT,
  connected_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, provider)
);

-- Short-lived OAuth state tokens for external provider connections.
CREATE TABLE integration_states (
  state_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE INDEX integration_states_expires ON integration_states(expires_at);
CREATE INDEX integration_states_user ON integration_states(user_id);

