-- Cooldown state for proactive monitoring alerts posted into the owner's Reports space.
-- Metadata-only: tracks alert key, last sent timestamp, and last alerted count.

CREATE TABLE IF NOT EXISTS monitoring_alerts_sent (
  alert_key TEXT PRIMARY KEY,
  last_sent_at INTEGER NOT NULL,
  last_count INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_monitoring_alerts_sent_at ON monitoring_alerts_sent(last_sent_at);
