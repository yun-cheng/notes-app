-- What an AI app's connection reaches (2026-12-08): the notes open to AI, or only the reports people send.
ALTER TABLE oauth_codes ADD COLUMN scope TEXT NOT NULL DEFAULT 'notes';
ALTER TABLE oauth_grants ADD COLUMN scope TEXT NOT NULL DEFAULT 'notes';
