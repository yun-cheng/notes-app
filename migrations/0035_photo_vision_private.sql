-- A space locked by a PIN isn't scanned by AI any more (2026-12-08), nor does what was read from its photos stay.
DELETE FROM photo_vision WHERE vault_id IN (SELECT id FROM vaults WHERE lock = 'pin');
