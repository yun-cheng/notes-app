-- Problems and suggestions people send from inside the app (2026-12-08), for whoever runs it (OWNER_EMAILS). The number
-- is what people call it by, so it's never used twice.
CREATE TABLE reports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  -- Made on the device, so one sent again after a lost answer isn't kept twice.
  client_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  body TEXT NOT NULL,
  -- About the app and device, as JSON; NULL when the person left it out.
  details TEXT,
  platform TEXT NOT NULL,
  version TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  resolved_at INTEGER,
  -- Something new for the person who sent it, and for the owner.
  reporter_unread INTEGER NOT NULL DEFAULT 0,
  owner_unread INTEGER NOT NULL DEFAULT 1,
  UNIQUE (user_id, client_id)
);
CREATE INDEX reports_status ON reports (status, updated_at);

-- What's said under a report: by the person ('reporter'), the owner ('owner'), or kept for the owner alone ('note').
CREATE TABLE report_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  report_id INTEGER NOT NULL REFERENCES reports(id) ON DELETE CASCADE,
  author TEXT NOT NULL,
  -- The AI app that wrote it, if one did.
  app TEXT,
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX report_messages_report ON report_messages (report_id);

-- Screenshots, shrunk on the device and kept here as base64: a person may have no Drive connected, and it's the owner's to read.
CREATE TABLE report_shots (
  id TEXT PRIMARY KEY,
  report_id INTEGER NOT NULL REFERENCES reports(id) ON DELETE CASCADE,
  -- The message it came with; NULL for the report itself.
  message_id INTEGER REFERENCES report_messages(id) ON DELETE CASCADE,
  position INTEGER NOT NULL,
  mime TEXT NOT NULL,
  width INTEGER NOT NULL,
  height INTEGER NOT NULL,
  data TEXT NOT NULL
);
CREATE INDEX report_shots_report ON report_shots (report_id);
CREATE INDEX report_shots_message ON report_shots (message_id);
