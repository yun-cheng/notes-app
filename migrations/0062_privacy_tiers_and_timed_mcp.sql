-- Per-space cloud feature toggles (cloud translation & photo OCR) and timed temporary MCP/AI access grants.
-- End-to-end encrypted vaults always keep cloud features and AI access off regardless of these columns.
-- Existing Screen-Locked (PIN) spaces keep both features on; encrypted ones store them off, so turning encryption off
-- later keeps them off until the owner turns them on.
ALTER TABLE vaults ADD COLUMN cloud_translate INTEGER NOT NULL DEFAULT 1;
ALTER TABLE vaults ADD COLUMN photo_ocr INTEGER NOT NULL DEFAULT 1;
ALTER TABLE vaults ADD COLUMN ai_temp_access TEXT;
ALTER TABLE vaults ADD COLUMN ai_access_until INTEGER;
UPDATE vaults SET cloud_translate = 0, photo_ocr = 0 WHERE encryption IS NOT NULL;
