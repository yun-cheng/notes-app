-- Discord-style drop-in voice rooms (no ringing) and participant deafened state.
ALTER TABLE calls ADD COLUMN room_name TEXT;
ALTER TABLE calls ADD COLUMN drop_in INTEGER NOT NULL DEFAULT 0;
ALTER TABLE call_participants ADD COLUMN deafened INTEGER NOT NULL DEFAULT 0;
