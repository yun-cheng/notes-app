-- Voice, video, and group call sessions plus ephemeral WebRTC signaling (pruned daily after ending).
CREATE TABLE calls (
  id TEXT PRIMARY KEY,
  vault_id TEXT NOT NULL REFERENCES vaults(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('voice', 'video')),
  mode TEXT NOT NULL CHECK (mode IN ('direct', 'group')),
  created_by TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('ringing', 'active', 'ended')),
  created_at INTEGER NOT NULL,
  answered_at INTEGER,
  ended_at INTEGER,
  end_reason TEXT
);

CREATE TABLE call_participants (
  call_id TEXT NOT NULL REFERENCES calls(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  peer_id TEXT NOT NULL,
  user_name TEXT NOT NULL,
  user_picture TEXT,
  state TEXT NOT NULL CHECK (state IN ('joined', 'declined', 'left')),
  muted INTEGER NOT NULL DEFAULT 0,
  video INTEGER NOT NULL DEFAULT 0,
  screen INTEGER NOT NULL DEFAULT 0,
  joined_at INTEGER NOT NULL,
  last_seen INTEGER NOT NULL,
  PRIMARY KEY (call_id, peer_id)
);

CREATE TABLE call_signals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  call_id TEXT NOT NULL REFERENCES calls(id) ON DELETE CASCADE,
  from_peer TEXT NOT NULL,
  from_user TEXT NOT NULL,
  to_peer TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('offer', 'answer', 'ice', 'bye')),
  payload TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX calls_vault_state ON calls(vault_id, state);
CREATE INDEX calls_ended_at ON calls(ended_at) WHERE state = 'ended';
CREATE INDEX call_participants_call ON call_participants(call_id, state);
CREATE INDEX call_signals_call ON call_signals(call_id, id);
