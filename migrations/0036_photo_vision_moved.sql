-- What AI read in a photo stayed with the space its entry was in when the entry moved to another (until 2026-12-08).
-- It goes with the entry now; what was left behind is deleted, to be read again if wanted. An encrypted entry doesn't
-- say which photos it holds, so a space one was moved into encryption from starts over.
DELETE FROM photo_vision WHERE EXISTS (
  SELECT 1 FROM card_moves m JOIN cards c ON c.id = m.card_id
  WHERE m.vault_id = photo_vision.vault_id AND c.vault_id != m.vault_id
    AND (c.payload LIKE 'e1:%' OR instr(c.payload, photo_vision.photo_id) > 0)
);
