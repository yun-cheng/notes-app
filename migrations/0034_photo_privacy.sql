-- Where in a video's file the bytes saying where it was shot are (2026-12-08), found by the server itself in the file's
-- own header the first time it's sent to someone who isn't to see them, so a clip of a Live Photo, a video from any
-- app, and one added before are all covered: JSON, [[offset, length]...], empty for none; null until looked for.
ALTER TABLE attachments ADD COLUMN place_bytes TEXT;
