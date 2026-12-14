-- Speed up public .ics calendar feed token lookups without full table scans.
CREATE INDEX IF NOT EXISTS user_integrations_provider_token
  ON user_integrations(provider, refresh_token)
  WHERE refresh_token IS NOT NULL;
