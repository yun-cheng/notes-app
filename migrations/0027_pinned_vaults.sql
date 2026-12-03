-- Per-member pinned vaults in the chat-style vault list (additive, zero-downtime).
ALTER TABLE vault_members ADD COLUMN pinned_at INTEGER;
