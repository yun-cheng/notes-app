-- Monitoring v2: add app_version to client_errors_daily, daily active user trend (salted daily hash, zero raw user IDs),
-- slow API route rollups (>= 1s), and background cron job health status.

CREATE TABLE client_errors_daily_v2 (
  day TEXT NOT NULL,
  platform TEXT NOT NULL DEFAULT 'web',
  app_version TEXT NOT NULL DEFAULT '',
  route TEXT NOT NULL,
  error_name TEXT NOT NULL,
  message_key TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  last_at INTEGER NOT NULL,
  PRIMARY KEY (day, platform, app_version, route, error_name, message_key)
);

INSERT INTO client_errors_daily_v2 (day, platform, app_version, route, error_name, message_key, count, last_at)
SELECT day, platform, '', route, error_name, message_key, count, last_at FROM client_errors_daily;

DROP TABLE client_errors_daily;
ALTER TABLE client_errors_daily_v2 RENAME TO client_errors_daily;
CREATE INDEX client_errors_daily_day ON client_errors_daily(day);

-- Per-day unlinkable active-user hashes (`sha256(day || ':' || user_id)` truncated): powers DAU trends with zero PII.
CREATE TABLE active_users_daily (
  day TEXT NOT NULL,
  user_hash TEXT NOT NULL,
  PRIMARY KEY (day, user_hash)
);

CREATE INDEX active_users_daily_day ON active_users_daily(day);

-- Daily non-SSE slow request rollups (>= 1s) by parameterized route pattern.
CREATE TABLE slow_requests_daily (
  day TEXT NOT NULL,
  method TEXT NOT NULL,
  route TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  total_ms INTEGER NOT NULL DEFAULT 0,
  max_ms INTEGER NOT NULL DEFAULT 0,
  last_at INTEGER NOT NULL,
  PRIMARY KEY (day, method, route)
);

CREATE INDEX slow_requests_daily_day ON slow_requests_daily(day);

-- Latest health snapshot of each Cloudflare Workers scheduled cron task.
CREATE TABLE cron_runs (
  job TEXT PRIMARY KEY,
  last_run_at INTEGER NOT NULL,
  last_ok_at INTEGER,
  last_status TEXT NOT NULL,
  last_ms INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  run_count INTEGER NOT NULL DEFAULT 0,
  fail_count INTEGER NOT NULL DEFAULT 0
);
