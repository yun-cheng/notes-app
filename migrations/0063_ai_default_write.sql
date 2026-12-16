-- Default AI access for open (Standard) spaces is Read and write ('write') so linking MCP works out of the box.
-- Screen-Locked (PIN) and End-to-End Encrypted spaces continue to default to 'off'.
UPDATE users SET ai_default_access = 'write' WHERE ai_default_access = 'off';
UPDATE vaults
  SET ai_access = 'write'
  WHERE lock = 'none'
    AND encryption IS NULL
    AND ai_access_override IS NULL
    AND owner_id IN (SELECT id FROM users WHERE ai_default_access = 'write');
