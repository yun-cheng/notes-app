-- AI Personal Newsroom Phase 3:
-- Hands-free background auto-digest, scheduled Morning Briefing (+ optional Web Push with DST-safe IANA time zone),
-- and cross-device Taste Check-In cooldown tracking on `feed_taste_profiles`.

ALTER TABLE feed_taste_profiles ADD COLUMN auto_digest INTEGER NOT NULL DEFAULT 0;
ALTER TABLE feed_taste_profiles ADD COLUMN morning_briefing_hour INTEGER;
ALTER TABLE feed_taste_profiles ADD COLUMN tz_offset_minutes INTEGER NOT NULL DEFAULT 0;
ALTER TABLE feed_taste_profiles ADD COLUMN time_zone TEXT NOT NULL DEFAULT '';
ALTER TABLE feed_taste_profiles ADD COLUMN morning_briefing_push INTEGER NOT NULL DEFAULT 0;
ALTER TABLE feed_taste_profiles ADD COLUMN last_morning_briefing_day TEXT NOT NULL DEFAULT '';
ALTER TABLE feed_taste_profiles ADD COLUMN checkin_dismissed_at INTEGER NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_feed_taste_auto_digest
  ON feed_taste_profiles(updated_at DESC)
  WHERE auto_digest = 1;

CREATE INDEX IF NOT EXISTS idx_feed_taste_morning
  ON feed_taste_profiles(last_morning_briefing_day, morning_briefing_hour, tz_offset_minutes)
  WHERE morning_briefing_hour IS NOT NULL;
