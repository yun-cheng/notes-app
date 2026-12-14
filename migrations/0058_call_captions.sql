-- Allow 'caption' live-subtitle broadcasts alongside WebRTC signaling rows in call_signals.
CREATE TABLE call_signals_next (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  call_id TEXT NOT NULL REFERENCES calls(id) ON DELETE CASCADE,
  from_peer TEXT NOT NULL,
  from_user TEXT NOT NULL,
  to_peer TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('offer', 'answer', 'ice', 'bye', 'caption')),
  payload TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

INSERT INTO call_signals_next (id, call_id, from_peer, from_user, to_peer, kind, payload, created_at)
SELECT id, call_id, from_peer, from_user, to_peer, kind, payload, created_at FROM call_signals;

DROP TABLE call_signals;
ALTER TABLE call_signals_next RENAME TO call_signals;
CREATE INDEX call_signals_call ON call_signals(call_id, id);
