-- App versions the owner has paused in /admin: one range a platform. No `from`: every version up to `through`. No
-- `through`: every version.
CREATE TABLE IF NOT EXISTS paused_versions (
  platform TEXT PRIMARY KEY,
  from_version TEXT,
  through_version TEXT,
  message TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL
);
