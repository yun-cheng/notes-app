-- Feed server hardening & query performance indexes:
-- 1. Recreate `idx_cards_feed_vault_created` with `json_valid(payload)` so malformed JSON starting with '{'
--    cannot raise SQLITE_ERROR on writes or crash feed queries / scheduled crons.
-- 2. Add `idx_space_feed_items_card` to eliminate full table scans on card_id lookups during AI enrichment,
--    embedding verification, and space feed clearing.
-- 3. Add `idx_feed_url_emb_platform_pub` to eliminate temp B-tree sorts on cross-board PTT discovery.

DROP INDEX IF EXISTS idx_cards_feed_vault_created;

CREATE INDEX IF NOT EXISTS idx_cards_feed_vault_created
  ON cards(vault_id, COALESCE(json_extract(payload, '$.createdAt'), updated_at) DESC)
  WHERE deleted = 0
    AND substr(payload, 1, 1) = '{'
    AND json_valid(payload)
    AND json_type(payload, '$.feed') = 'object';

CREATE INDEX IF NOT EXISTS idx_space_feed_items_card
  ON space_feed_items(card_id, vault_id);

CREATE INDEX IF NOT EXISTS idx_feed_url_emb_platform_pub
  ON feed_url_embeddings(platform, published_at DESC);
