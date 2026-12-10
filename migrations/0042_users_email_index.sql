-- Speed up case-insensitive email lookups when adding members, sharing cards, or resolving space events.
CREATE INDEX IF NOT EXISTS users_email_lower ON users (lower(email));
