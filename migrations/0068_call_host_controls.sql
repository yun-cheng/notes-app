-- Host moderation controls (room lock, guest waiting room, co-hosts) and 'control' signaling channel.
ALTER TABLE calls ADD COLUMN locked INTEGER NOT NULL DEFAULT 0;
ALTER TABLE calls ADD COLUMN waiting_room INTEGER NOT NULL DEFAULT 0;
ALTER TABLE calls ADD COLUMN co_hosts TEXT NOT NULL DEFAULT '[]';

-- Expand call_participants.state to include 'waiting' for guest waiting room knock-to-join approval.
CREATE TABLE call_participants_v3 (
  call_id TEXT NOT NULL REFERENCES calls(id) ON DELETE CASCADE,
  user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
  peer_id TEXT NOT NULL,
  user_name TEXT NOT NULL,
  user_picture TEXT,
  is_guest INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL CHECK (state IN ('waiting', 'joined', 'declined', 'left')),
  muted INTEGER NOT NULL DEFAULT 0,
  deafened INTEGER NOT NULL DEFAULT 0,
  video INTEGER NOT NULL DEFAULT 0,
  screen INTEGER NOT NULL DEFAULT 0,
  joined_at INTEGER NOT NULL,
  last_seen INTEGER NOT NULL,
  PRIMARY KEY (call_id, peer_id)
);

INSERT INTO call_participants_v3 (call_id, user_id, peer_id, user_name, user_picture, is_guest, state, muted, deafened, video, screen, joined_at, last_seen)
SELECT call_id, user_id, peer_id, user_name, user_picture, is_guest, state, muted, deafened, video, screen, joined_at, last_seen
FROM call_participants;

DROP TABLE call_participants;
ALTER TABLE call_participants_v3 RENAME TO call_participants;
CREATE INDEX call_participants_call ON call_participants(call_id, state);

-- Expand call_signals.kind to include 'control' for host moderation commands (remote mute, waiting-room denial).
CREATE TABLE call_signals_v3 (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  call_id TEXT NOT NULL REFERENCES calls(id) ON DELETE CASCADE,
  from_peer TEXT NOT NULL,
  from_user TEXT NOT NULL,
  to_peer TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('offer', 'answer', 'ice', 'bye', 'caption', 'control')),
  payload TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

INSERT INTO call_signals_v3 (id, call_id, from_peer, from_user, to_peer, kind, payload, created_at)
SELECT id, call_id, from_peer, from_user, to_peer, kind, payload, created_at FROM call_signals;

DROP TABLE call_signals;
ALTER TABLE call_signals_v3 RENAME TO call_signals;
CREATE INDEX call_signals_call ON call_signals(call_id, id);
