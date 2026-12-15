-- Per-user locked appearance / disguise settings for private spaces (owner on vaults, members on vault_members).
ALTER TABLE vaults ADD COLUMN locked_display TEXT;
ALTER TABLE vault_members ADD COLUMN locked_display TEXT;
