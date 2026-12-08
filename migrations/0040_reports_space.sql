-- The entry each report and message is in the owner's Reports space (2026-12-08); NULL until it's put there.
ALTER TABLE reports ADD COLUMN card_id TEXT;
ALTER TABLE report_messages ADD COLUMN card_id TEXT;
CREATE UNIQUE INDEX reports_card ON reports (card_id);
CREATE UNIQUE INDEX report_messages_card ON report_messages (card_id);
