-- Developer feature flags (owner-controlled kill switches / rollouts) and per-user feature toggles.

CREATE TABLE IF NOT EXISTS feature_flags (
  key TEXT PRIMARY KEY,
  mode TEXT NOT NULL DEFAULT 'on',
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS user_feature_prefs (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  overrides TEXT NOT NULL DEFAULT '{}',
  goals TEXT NOT NULL DEFAULT '[]',
  updated_at INTEGER NOT NULL
);
