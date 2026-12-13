-- Daily anonymous product feature & page-view counts (zero user IDs, zero content, zero PII).
CREATE TABLE product_events_daily (
  day TEXT NOT NULL,
  event TEXT NOT NULL,
  route TEXT NOT NULL DEFAULT '',
  platform TEXT NOT NULL DEFAULT 'web',
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, event, route, platform)
);

CREATE INDEX product_events_daily_day ON product_events_daily(day);

-- Daily scrubbed frontend crash & uncaught error rollups (zero user IDs, zero content, zero PII).
CREATE TABLE client_errors_daily (
  day TEXT NOT NULL,
  platform TEXT NOT NULL DEFAULT 'web',
  route TEXT NOT NULL,
  error_name TEXT NOT NULL,
  message_key TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  last_at INTEGER NOT NULL,
  PRIMARY KEY (day, platform, route, error_name, message_key)
);

CREATE INDEX client_errors_daily_day ON client_errors_daily(day);
