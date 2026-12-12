-- Invite-to-call (guest call links): allows unauthenticated guests to join a specific call via an unguessable token.
ALTER TABLE calls ADD COLUMN invite_token TEXT;
CREATE UNIQUE INDEX calls_invite_token ON calls(invite_token) WHERE invite_token IS NOT NULL;

-- Recreate call_participants so guest peers can join without a row in users (user_id nullable, is_guest flag).
CREATE TABLE call_participants_new (
  call_id TEXT NOT NULL REFERENCES calls(id) ON DELETE CASCADE,
  user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
  peer_id TEXT NOT NULL,
  user_name TEXT NOT NULL,
  user_picture TEXT,
  is_guest INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL CHECK (state IN ('joined', 'declined', 'left')),
  muted INTEGER NOT NULL DEFAULT 0,
  video INTEGER NOT NULL DEFAULT 0,
  screen INTEGER NOT NULL DEFAULT 0,
  joined_at INTEGER NOT NULL,
  last_seen INTEGER NOT NULL,
  PRIMARY KEY (call_id, peer_id)
);

INSERT INTO call_participants_new (call_id, user_id, peer_id, user_name, user_picture, is_guest, state, muted, video, screen, joined_at, last_seen)
SELECT call_id, user_id, peer_id, user_name, user_picture, 0, state, muted, video, screen, joined_at, last_seen
FROM call_participants;

DROP TABLE call_participants;
ALTER TABLE call_participants_new RENAME TO call_participants;
CREATE INDEX call_participants_call ON call_participants(call_id, state);
