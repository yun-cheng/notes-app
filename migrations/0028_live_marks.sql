-- Live updates: a counter per account, bumped whenever something it can see changes, so an open live stream checks
-- one row a second instead of every card the account reaches (additive, zero-downtime).
ALTER TABLE users ADD COLUMN live_mark INTEGER NOT NULL DEFAULT 0;
-- Comments newer than a stream's last, and moves out of a vault, found by index rather than by every card.
CREATE INDEX comments_created ON comments(created_at);
CREATE INDEX card_moves_vault_seq ON card_moves(vault_id, seq);
