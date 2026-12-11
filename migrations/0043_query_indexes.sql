-- Indexes eliminating full table scans found by EXPLAIN QUERY PLAN on hot endpoints and daily cleanup.
CREATE INDEX IF NOT EXISTS attachments_owner ON attachments(owner_id);
CREATE INDEX IF NOT EXISTS comments_open ON comments(card_id) WHERE resolved_at IS NULL;
CREATE INDEX IF NOT EXISTS reports_user_updated ON reports(user_id, updated_at, id);
CREATE INDEX IF NOT EXISTS reports_owner_unread ON reports(owner_unread) WHERE owner_unread = 1;
CREATE INDEX IF NOT EXISTS sessions_expires ON sessions(expires_at);
CREATE INDEX IF NOT EXISTS drafts_updated ON drafts(updated_at);
CREATE INDEX IF NOT EXISTS reminders_sent_at ON reminders_sent(sent_at);
