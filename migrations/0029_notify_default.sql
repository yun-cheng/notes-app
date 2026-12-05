-- An account's default for being told of what's new in its shared spaces (2026-12-05): each space follows it unless
-- the member set that space's own. Null is every message, as before.
ALTER TABLE users ADD COLUMN notify_default TEXT CHECK (notify_default IN ('all', 'replies', 'off'));
