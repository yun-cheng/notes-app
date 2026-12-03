-- Per-member chat notification settings for each vault (mode, throttle, temporary mute, scheduled quiet hours)
-- and the timestamp of the last chat push notification sent to that member for throttling.
ALTER TABLE vault_members ADD COLUMN notify TEXT;
ALTER TABLE vault_members ADD COLUMN last_notified_at INTEGER;
