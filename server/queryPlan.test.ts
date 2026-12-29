import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { READABLE_FEED_CARDS_BY_ID } from './feedDigest';
import { FEED_READS_SINCE, KEEP_FEED_READS, REMOVE_OLD_FEED_READS } from './feedReads';
import { createTestDb } from './testDb';
import { MARK_IF_EPHEMERAL } from './photos';

/**
 * Large tables where an accidental full `SCAN` in a hot query causes D1 CPU/row-read blowups.
 */
const LARGE_TABLES = new Set([
  'cards',
  'space_feed_items',
  'feed_card_ai',
  'feed_url_embeddings',
  'feed_url_ai',
  'feed_comment_summaries',
  'card_versions',
  'entry_reminders',
  'photo_vision',
  'attachments',
  'sealed_reminders',
  'reminders_sent',
  'scheduled_cards',
  'comments',
  'card_shares',
  'card_moves',
  'feed_feedback',
  'feed_reads',
  'reminders',
  'drafts',
  'ptt_comments_snapshots',
  'calls',
  'call_signals',
  'call_participants',
  'card_view_once',
  'drive_deletions',
  'photo_places',
]);

/** Realistic multi-tenant `sqlite_stat1` cardinalities so SQLite plans for production D1 scale (~500+ vaults). */
const LARGE_TABLE_STATS: readonly [string, string, string][] = [
  ['vaults', 'sqlite_autoindex_vaults_1', '5000 1'],
  ['vault_members', 'sqlite_autoindex_vault_members_1', '6000 2 1'],
  ['vault_members', 'vault_members_user', '6000 5'],
  ['cards', 'cards_seq', '100000 1'],
  ['cards', 'cards_vault_seq', '100000 200 1'],
  ['cards', 'idx_cards_feed_vault_created', '80000 200 1'],
  ['cards', 'idx_cards_expires_at', '500 250 1'],
  ['cards', 'idx_cards_vault_expires', '500 5 1'],
  ['cards', 'idx_cards_vault_view_once', '200 2 1'],
  ['cards', 'idx_cards_vault_json_expires', '200 2 1'],
  ['cards', 'idx_cards_deleted_updated', '5000 1'],
  ['space_feed_items', 'sqlite_autoindex_space_feed_items_1', '80000 200 1'],
  ['space_feed_items', 'idx_space_feed_items_card', '80000 1 1'],
  ['space_feed_items', 'idx_space_feed_items_seen', '80000 1'],
  ['space_feed_items', 'idx_space_feed_items_orphan', '1000 1'],
  ['feed_card_ai', 'sqlite_autoindex_feed_card_ai_1', '80000 2 1'],
  ['feed_card_ai', 'idx_feed_card_ai_vault_updated', '80000 200 1'],
  ['feed_url_embeddings', 'sqlite_autoindex_feed_url_embeddings_1', '50000 1'],
  ['feed_url_embeddings', 'idx_feed_url_emb_platform_pub', '50000 25000 1'],
  ['feed_url_embeddings', 'idx_feed_url_emb_updated', '50000 1'],
  ['feed_url_ai', 'sqlite_autoindex_feed_url_ai_1', '50000 2 1'],
  ['feed_url_ai', 'idx_feed_url_ai_updated', '50000 1'],
  ['feed_comment_summaries', 'sqlite_autoindex_feed_comment_summaries_1', '30000 2 1'],
  ['feed_comment_summaries', 'idx_feed_comment_summaries_gen', '30000 1'],
  ['card_versions', 'card_versions_card', '200000 10 1'],
  ['card_versions', 'card_versions_saved', '200000 1 1'],
  ['entry_reminders', 'entry_reminders_due', '20000 1'],
  ['entry_reminders', 'entry_reminders_card', '20000 2'],
  ['entry_reminders', 'entry_reminders_vault', '20000 40 1'],
  ['entry_reminders', 'entry_reminders_user', '20000 20 1'],
  ['entry_reminders', 'idx_entry_reminders_card_all', '20000 2'],
  ['entry_reminders', 'idx_entry_reminders_vault_all', '20000 40'],
  ['entry_reminders', 'idx_entry_reminders_sent', '15000 1'],
  ['photo_vision', 'photo_vision_changed', '40000 80 1'],
  ['photo_vision', 'idx_photo_vision_updated', '40000 1'],
  ['photo_places', 'idx_photo_places_updated', '40000 1'],
  ['attachments', 'attachments_vault', '40000 80'],
  ['attachments', 'attachments_owner', '40000 100'],
  ['sealed_reminders', 'sealed_reminders_fire', '10000 1'],
  ['sealed_reminders', 'sealed_reminders_vault', '10000 20'],
  ['sealed_reminders', 'idx_sealed_reminders_sub', '10000 50'],
  ['reminders_sent', 'reminders_sent_at', '50000 1'],
  ['reminders_sent', 'idx_reminders_sent_sub', '50000 250'],
  ['scheduled_cards', 'scheduled_cards_due', '5000 1'],
  ['scheduled_cards', 'scheduled_cards_vault', '5000 10 1'],
  ['scheduled_cards', 'scheduled_cards_user', '5000 10 1'],
  ['scheduled_cards', 'idx_scheduled_cards_vault_all', '5000 10'],
  ['scheduled_cards', 'idx_scheduled_cards_sent', '4000 1'],
  ['comments', 'comments_card', '60000 3'],
  ['comments', 'comments_open', '10000 2'],
  ['comments', 'comments_vault_open', '10000 20 2'],
  ['card_shares', 'sqlite_autoindex_card_shares_1', '15000 2 1 1'],
  ['card_shares', 'card_shares_target', '15000 15 3'],
  ['card_moves', 'card_moves_vault_seq', '10000 20 1'],
  ['feed_feedback', 'sqlite_autoindex_feed_feedback_1', '40000 40 1'],
  ['feed_feedback', 'idx_feed_feedback_card', '40000 2'],
  ['feed_feedback', 'idx_feed_feedback_user_updated', '40000 400 1'],
  ['feed_feedback', 'idx_feed_feedback_user_saved', '2000 20 20 1'],
  ['feed_feedback', 'idx_feed_feedback_user_voted', '4000 40 1'],
  ['feed_reads', 'sqlite_autoindex_feed_reads_1', '200000 2 1'],
  ['feed_reads', 'idx_feed_reads_user_updated', '200000 1000 1'],
  ['reminders', 'reminders_due', '15000 25'],
  ['reminders', 'idx_reminders_due_card', '15000 25 1'],
  ['calls', 'calls_vault_state', '10000 20 10'],
  ['calls', 'idx_calls_active_state', '5 3 1'],
  ['call_signals', 'idx_call_signals_created', '20000 1'],
  ['call_participants', 'idx_call_participants_active', '10 5 1'],
  ['card_view_once', 'sqlite_autoindex_card_view_once_1', '15000 2 1'],
  ['card_view_once', 'idx_card_view_once_vault', '15000 30'],
  ['drive_deletions', 'idx_drive_deletions_ready', '5000 1 1'],
];

function applyStats(raw: DatabaseSync) {
  raw.exec('ANALYZE;');
  const existing = new Set(
    (raw.prepare(`SELECT name FROM sqlite_master WHERE type = 'index'`).all() as { name: string }[]).map((r) => r.name),
  );
  const ins = raw.prepare(`INSERT OR REPLACE INTO sqlite_stat1(tbl, idx, stat) VALUES (?, ?, ?)`);
  for (const [tbl, idx, stat] of LARGE_TABLE_STATS) {
    if (existing.has(idx)) ins.run(tbl, idx, stat);
  }
  raw.exec('ANALYZE sqlite_master;');
}

function createDbUpTo(maxMigration: string): DatabaseSync {
  const raw = new DatabaseSync(':memory:');
  raw.exec('PRAGMA foreign_keys = ON');
  const dir = new URL('../migrations/', import.meta.url);
  for (const file of readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort()) {
    if (file > maxMigration) break;
    raw.exec(readFileSync(new URL(file, dir), 'utf8'));
  }
  applyStats(raw);
  return raw;
}

function explain(raw: DatabaseSync, sql: string): string[] {
  const rows = raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[];
  return rows.map((r) => r.detail);
}

/**
 * Maps every table name and alias referenced in `FROM/JOIN/UPDATE` to the set of underlying tables.
 * Using `Set<string>` prevents a reused alias in a subquery from masking a `SCAN` on a large outer table.
 */
function extractTableAliases(sql: string): Map<string, Set<string>> {
  const map = new Map<string, Set<string>>();
  const add = (key: string, table: string) => {
    let set = map.get(key);
    if (!set) {
      set = new Set();
      map.set(key, set);
    }
    set.add(table);
  };
  const re = /\b(?:FROM|JOIN|UPDATE)\s+([a-zA-Z_][a-zA-Z0-9_]*)(?:\s+(?:AS\s+)?([a-zA-Z_][a-zA-Z0-9_]*))?/gi;
  const keywords = new Set([
    'WHERE', 'SET', 'ON', 'INNER', 'LEFT', 'RIGHT', 'CROSS', 'JOIN', 'ORDER', 'GROUP', 'LIMIT', 'UNION', 'VALUES',
  ]);
  let m: RegExpExecArray | null;
  while ((m = re.exec(sql)) !== null) {
    const tbl = m[1].toLowerCase();
    add(tbl, tbl);
    const maybeAlias = m[2];
    if (maybeAlias && !keywords.has(maybeAlias.toUpperCase())) {
      add(maybeAlias.toLowerCase(), tbl);
    }
  }
  return map;
}

/** Finds any full table or full index `SCAN` on one of our `LARGE_TABLES` (excluding `json_each` virtual table scans). */
function findLargeTableScans(sql: string, planLines: readonly string[]): string[] {
  const aliases = extractTableAliases(sql);
  const violations: string[] = [];
  for (const line of planLines) {
    const m = line.match(/\bSCAN\s+([a-zA-Z_][a-zA-Z0-9_]*)(?:\s+AS\s+([a-zA-Z_][a-zA-Z0-9_]*))?/i);
    if (!m) continue;
    const rawTarget = m[1].toLowerCase();
    if (rawTarget === 'json_each' || rawTarget === 'sqlite_master') continue;
    const candidates = aliases.get(rawTarget) ?? new Set([rawTarget]);
    for (const tbl of candidates) {
      if (LARGE_TABLES.has(tbl)) {
        violations.push(`${line} (table: ${tbl})`);
      }
    }
  }
  return violations;
}

interface AuditedQuery {
  source: string;
  name: string;
  sql: string;
  /** When true, also assert no `USE TEMP B-TREE FOR ORDER BY` appears in the plan. */
  forbidTempSort?: boolean;
  /** Index name substring or pattern required when realistic `sqlite_stat1` stats are present. */
  expectIndex?: string | RegExp;
  /**
   * With no `sqlite_stat1` at all, which is how production D1 plans (it never runs `ANALYZE`): the plan's first step
   * and an index it must use. Catches plans that avoid a `SCAN` yet start from a person's spaces and walk every row
   * in them through a primary-key prefix. `node:sqlite` stands in for D1's SQLite, so measure on D1 too.
   */
  expectWithoutStats?: { firstStep: RegExp; index: string };
}

const HOT_QUERIES: readonly AuditedQuery[] = [
  // ── server/sync.ts ──────────────────────────────────────────────────────────
  {
    source: 'server/sync.ts:117',
    name: 'pushRecords load existing cards by id batch',
    sql: `SELECT id, vault_id, updated_at, deleted, seq, payload, expires_at FROM cards WHERE id IN (SELECT value FROM json_each(?))`,
    expectIndex: 'sqlite_autoindex_cards_1',
  },
  {
    source: 'server/sync.ts:314',
    name: 'pushRecords delete card_versions on ephemeral soft-delete',
    sql: `DELETE FROM card_versions WHERE card_id = ? AND EXISTS (SELECT 1 FROM cards WHERE id = ? AND seq = (SELECT value FROM seq_counter WHERE id = 1) - 0)`,
    expectIndex: 'card_versions_card',
  },
  {
    source: 'server/sync.ts:319',
    name: 'pushRecords delete feed_card_ai on card delete',
    sql: `DELETE FROM feed_card_ai WHERE card_id = ? AND EXISTS (SELECT 1 FROM cards WHERE id = ? AND seq = (SELECT value FROM seq_counter WHERE id = 1) - 0)`,
    expectIndex: 'sqlite_autoindex_feed_card_ai_1',
  },
  {
    source: 'server/sync.ts:340',
    name: 'pushRecords delete pending entry_reminders on move',
    sql: `DELETE FROM entry_reminders WHERE card_id = ? AND vault_id = ? AND sent_at IS NULL AND EXISTS (SELECT 1 FROM cards WHERE id = ? AND seq = (SELECT value FROM seq_counter WHERE id = 1) - 0)`,
    expectIndex: 'entry_reminders_card',
  },
  {
    source: 'server/sync.ts:465',
    name: 'pullRecords incremental card sync across vaults and shares',
    sql: `SELECT c.id, c.vault_id, c.updated_at, c.deleted, c.seq, c.payload, c.expires_at
          FROM cards c
          WHERE c.seq > ?
            AND (c.vault_id IN (SELECT vault_id FROM vault_access WHERE user_id = ?)
              OR c.id IN (SELECT s.card_id FROM card_shares s WHERE ((s.target_type = 'user' AND s.target_id = ?) OR (s.target_type = 'vault' AND s.target_id IN (SELECT vault_id FROM vault_access WHERE user_id = ?)))))
          ORDER BY c.seq LIMIT ?`,
    expectIndex: 'cards_vault_seq',
  },
  {
    source: 'server/sync.ts:475',
    name: 'pullRecords card_moves departed cards check',
    sql: `SELECT m.card_id, MAX(m.seq) AS seq
          FROM card_moves m JOIN cards c ON c.id = m.card_id
          WHERE m.seq > ?
            AND m.vault_id IN (SELECT vault_id FROM vault_access WHERE user_id = ?)
            AND c.vault_id NOT IN (SELECT vault_id FROM vault_access WHERE user_id = ?)
            AND c.id NOT IN (SELECT s.card_id FROM card_shares s WHERE ((s.target_type = 'user' AND s.target_id = ?) OR (s.target_type = 'vault' AND s.target_id IN (SELECT vault_id FROM vault_access WHERE user_id = ?))))
          GROUP BY m.card_id`,
    expectIndex: 'card_moves_vault_seq',
  },

  // ── server/spaceFeeds.ts ────────────────────────────────────────────────────
  {
    source: 'server/spaceFeeds.ts:124',
    name: 'touchSeenFeedItems on every feed poll',
    sql: `UPDATE space_feed_items SET last_seen_at = ?
          WHERE vault_id = ? AND external_id IN (SELECT value FROM json_each(?)) AND last_seen_at < ?`,
    expectIndex: 'sqlite_autoindex_space_feed_items_1',
  },
  {
    source: 'server/spaceFeeds.ts:1504',
    name: 'syncPttBoardFeed dedup check against space_feed_items',
    sql: `SELECT external_id FROM space_feed_items WHERE vault_id = ? AND external_id IN (SELECT value FROM json_each(?))`,
    expectIndex: 'sqlite_autoindex_space_feed_items_1',
  },
  {
    source: 'server/spaceFeeds.ts:1872',
    name: 'pollDueSpaceFeeds 5-min cron due feeds',
    sql: `SELECT * FROM space_feeds WHERE kind = 'rss' AND paused = 0 AND next_poll_at <= ? ORDER BY next_poll_at ASC LIMIT ?`,
    forbidTempSort: true,
    expectIndex: 'idx_space_feeds_due',
  },
  {
    source: 'server/spaceFeeds.ts:2047',
    name: 'pruneExpiredFeedCards select expired candidates without reminders/comments/shares',
    sql: `SELECT c.id, c.seq, c.payload, c.updated_at
          FROM cards c
          WHERE c.vault_id = ? AND c.deleted = 0
            AND substr(c.payload, 1, 1) = '{' AND json_valid(c.payload) AND json_type(c.payload, '$.feed') = 'object'
            AND json_extract(c.payload, '$.type') = 'note'
            AND coalesce(json_extract(c.payload, '$.pinnedAt'), 0) <= 0
            AND coalesce(json_extract(c.payload, '$.archived'), 0) = 0
            AND coalesce(json_extract(c.payload, '$.viewOnly'), 0) = 0
            AND coalesce(json_array_length(c.payload, '$.tags'), 0) = 0
            AND (json_type(c.payload, '$.reactions') IS NULL OR NOT EXISTS (SELECT 1 FROM json_each(c.payload, '$.reactions')))
            AND c.payload NOT LIKE '%"type":"photo"%'
            AND c.payload NOT LIKE '%"type":"file"%'
            AND c.updated_at < ?
            AND coalesce(json_extract(c.payload, '$.createdAt'), 0) < ?
            AND NOT EXISTS (SELECT 1 FROM comments cm WHERE cm.card_id = c.id)
            AND NOT EXISTS (SELECT 1 FROM entry_reminders er WHERE er.card_id = c.id)
            AND NOT EXISTS (SELECT 1 FROM card_shares cs WHERE cs.card_id = c.id)
            AND NOT EXISTS (SELECT 1 FROM feed_feedback ff WHERE ff.card_id = c.id AND ff.saved = 1)
          ORDER BY c.updated_at ASC LIMIT ?`,
    expectIndex: 'idx_entry_reminders_card_all',
  },
  {
    source: 'server/feedDigest.ts:loadSavedFeedBookmarks',
    name: 'GET /api/feeds/digest load user saved bookmarks',
    sql: `SELECT ff.card_id, ff.saved_at
          FROM feed_feedback ff
          JOIN cards c ON c.id = ff.card_id
          JOIN vault_access va ON va.vault_id = c.vault_id AND va.user_id = ?
          JOIN vaults v ON v.id = c.vault_id
          LEFT JOIN vault_members vm ON vm.vault_id = c.vault_id AND vm.user_id = ?
          WHERE ff.user_id = ? AND ff.saved = 1
            AND c.deleted = 0
            AND (c.expires_at IS NULL OR c.expires_at > ?)
            AND v.encryption IS NULL AND v.cloud_translate = 1
            AND v.lock = 'none' AND v.hidden = 0 AND vm.pin_hash IS NULL AND coalesce(vm.hidden, 0) = 0
          ORDER BY ff.saved_at DESC
          LIMIT ?`,
    expectIndex: 'idx_feed_feedback_user_saved',
  },
  {
    source: 'server/spaceFeeds.ts:2142',
    name: 'pruneExpiredFeedCards cleanup feed_card_ai',
    sql: `DELETE FROM feed_card_ai WHERE card_id IN (SELECT value FROM json_each(?))`,
    expectIndex: 'sqlite_autoindex_feed_card_ai_1',
  },
  {
    source: 'server/spaceFeeds.ts:3476',
    name: 'clearFeeds delete space_feed_items by card batch',
    sql: `DELETE FROM space_feed_items WHERE vault_id = ? AND card_id IN (SELECT value FROM json_each(?))`,
    expectIndex: 'idx_space_feed_items_card',
  },

  // ── server/feedDigest.ts ────────────────────────────────────────────────────
  {
    source: 'server/feedDigest.ts:715 (single-vault)',
    name: 'loadUserFeedCards single-vault feed stream',
    sql: `SELECT c.id, c.vault_id, c.payload, c.updated_at, c.seq
          FROM cards c
          JOIN vault_access va ON va.vault_id = c.vault_id AND va.user_id = ?
          JOIN vaults v ON v.id = c.vault_id
          WHERE c.deleted = 0 AND v.encryption IS NULL AND v.cloud_translate = 1
            AND substr(c.payload, 1, 1) = '{' AND json_valid(c.payload) AND json_type(c.payload, '$.feed') = 'object'
            AND coalesce(json_extract(c.payload, '$.archived'), 0) = 0
            AND coalesce(json_extract(c.payload, '$.template'), 0) = 0
            AND c.vault_id = ?
            AND coalesce(json_extract(c.payload, '$.createdAt'), c.updated_at) >= ?
          ORDER BY coalesce(json_extract(c.payload, '$.createdAt'), c.updated_at) DESC
          LIMIT ?`,
    forbidTempSort: true,
    expectIndex: 'idx_cards_feed_vault_created',
  },
  {
    source: 'server/feedDigest.ts:715 (global + onlyUnenrichedForLang)',
    name: 'loadUserFeedCards cross-space unenriched feed stream',
    sql: `SELECT c.id, c.vault_id, c.payload, c.updated_at, c.seq
          FROM cards c
          JOIN vault_access va ON va.vault_id = c.vault_id AND va.user_id = ?
          JOIN vaults v ON v.id = c.vault_id
          LEFT JOIN vault_members vm ON vm.vault_id = v.id AND vm.user_id = ?
          LEFT JOIN feed_card_ai fa ON fa.card_id = c.id AND fa.lang = ?
          WHERE c.deleted = 0 AND v.encryption IS NULL AND v.cloud_translate = 1
            AND substr(c.payload, 1, 1) = '{' AND json_valid(c.payload) AND json_type(c.payload, '$.feed') = 'object'
            AND coalesce(json_extract(c.payload, '$.archived'), 0) = 0
            AND coalesce(json_extract(c.payload, '$.template'), 0) = 0
            AND v.lock = 'none' AND v.hidden = 0 AND vm.pin_hash IS NULL AND coalesce(vm.hidden, 0) = 0
            AND fa.card_id IS NULL
            AND coalesce(json_extract(c.payload, '$.createdAt'), c.updated_at) >= ?
          ORDER BY coalesce(json_extract(c.payload, '$.createdAt'), c.updated_at) DESC
          LIMIT ?`,
    expectIndex: 'idx_cards_feed_vault_created',
  },
  {
    source: 'server/feedDigest.ts:743',
    name: 'loadEnrichmentsForCards batch lookup',
    sql: `SELECT * FROM feed_card_ai WHERE card_id IN (SELECT value FROM json_each(?))`,
    expectIndex: 'sqlite_autoindex_feed_card_ai_1',
  },
  {
    source: 'server/feedDigest.ts:1238',
    name: 'pruneStaleSharedFeedAiCaches prune feed_url_ai',
    sql: `DELETE FROM feed_url_ai WHERE updated_at < ?`,
    expectIndex: 'idx_feed_url_ai_updated',
  },
  {
    source: 'server/feedDigest.ts:1239',
    name: 'pruneStaleSharedFeedAiCaches prune feed_comment_summaries',
    sql: `DELETE FROM feed_comment_summaries WHERE generated_at < ?`,
    expectIndex: 'idx_feed_comment_summaries_gen',
  },
  {
    source: 'server/feedDigest.ts:1480',
    name: 'lookupSharedUrlAi by lang and url_hash batch',
    sql: `SELECT * FROM feed_url_ai WHERE lang = ? AND url_hash IN (SELECT value FROM json_each(?))`,
    expectIndex: 'sqlite_autoindex_feed_url_ai_1',
  },
  {
    source: 'server/feedDigest.ts:1627',
    name: 'enrichFeedCardsForUser load recent vault label taxonomy',
    sql: `SELECT fa.labels
          FROM feed_card_ai fa
          JOIN vault_access va ON va.vault_id = fa.vault_id AND va.user_id = ?
          JOIN vaults v ON v.id = fa.vault_id
          WHERE fa.vault_id = ? AND fa.lang = ? AND v.encryption IS NULL AND v.cloud_translate = 1
          ORDER BY fa.updated_at DESC LIMIT 80`,
    forbidTempSort: true,
    expectIndex: 'idx_feed_card_ai_vault_updated',
  },
  {
    source: 'server/feedDigest.ts:3270',
    name: 'summarizePttComments shared cache lookup',
    sql: `SELECT * FROM feed_comment_summaries WHERE url_hash = ? AND lang = ? AND platform = 'ptt'`,
    expectIndex: 'sqlite_autoindex_feed_comment_summaries_1',
  },

  // ── server/feedEmbeddings.ts ────────────────────────────────────────────────
  {
    source: 'server/feedEmbeddings.ts:277',
    name: 'loadEmbeddingsForCards by url_hash batch',
    sql: `SELECT url_hash, embedding FROM feed_url_embeddings WHERE url_hash IN (?, ?) AND length(embedding) > 0`,
    expectIndex: 'sqlite_autoindex_feed_url_embeddings_1',
  },
  {
    source: 'server/feedEmbeddings.ts:300',
    name: 'filterEligiblePublicRssCardOrigins join space_feed_items',
    sql: `SELECT DISTINCT sfi.card_id, sf.url AS feed_url
          FROM space_feed_items sfi
          JOIN space_feeds sf ON sf.id = sfi.feed_id
          JOIN cards c ON c.id = sfi.card_id AND c.vault_id = sfi.vault_id
          JOIN vaults v ON v.id = c.vault_id
          WHERE sfi.card_id IN (SELECT value FROM json_each(?))
            AND sf.kind = 'rss' AND sf.url IS NOT NULL AND c.deleted = 0
            AND v.encryption IS NULL AND v.cloud_translate = 1 AND v.lock = 'none' AND v.hidden = 0`,
    expectIndex: 'idx_space_feed_items_card',
  },
  {
    source: 'server/feedDigest.ts:1748',
    name: 'loadTrustedSharedAiCardOrigins on every feed page with AI summaries',
    sql: `SELECT DISTINCT sfi.card_id, sf.url AS feed_url
          FROM json_each(?) ids
          CROSS JOIN space_feed_items sfi ON sfi.card_id = ids.value
          JOIN space_feeds sf ON sf.id = sfi.feed_id
          JOIN cards c ON c.id = sfi.card_id AND c.vault_id = sfi.vault_id
          JOIN vaults v ON v.id = c.vault_id
          JOIN vault_access va ON va.vault_id = v.id AND va.user_id = ?
          LEFT JOIN vault_members vm ON vm.vault_id = v.id AND vm.user_id = ?
          WHERE sf.kind = 'rss' AND sf.url IS NOT NULL AND c.deleted = 0
            AND v.encryption IS NULL AND v.cloud_translate = 1 AND v.lock = 'none' AND v.hidden = 0
            AND vm.pin_hash IS NULL AND coalesce(vm.hidden, 0) = 0`,
    expectIndex: 'idx_space_feed_items_card',
    expectWithoutStats: { firstStep: /^SCAN ids\b/, index: 'idx_space_feed_items_card' },
  },
  {
    source: 'server/feedDigest.ts:READABLE_FEED_CARDS_BY_ID',
    name: 'posts reported while scrolling, or cited in a briefing, that are still readable',
    sql: READABLE_FEED_CARDS_BY_ID,
    expectIndex: 'sqlite_autoindex_cards_1',
    expectWithoutStats: { firstStep: /^SCAN ids\b/, index: 'sqlite_autoindex_cards_1' },
  },
  {
    source: 'server/feedEmbeddings.ts:499',
    name: 'loadRecentPublicPttItems cross-board discovery',
    sql: `SELECT url_hash, platform, source_key, title, url, author, push_label, push_score, comment_count, published_at, embedding
          FROM feed_url_embeddings
          WHERE platform = 'ptt' AND published_at >= ? AND length(title) > 0 AND url LIKE 'https://www.ptt.cc/bbs/%'
          ORDER BY published_at DESC LIMIT ?`,
    forbidTempSort: true,
    expectIndex: 'idx_feed_url_emb_platform_pub',
  },
  {
    source: 'server/feedEmbeddings.ts:544',
    name: 'pruneStaleFeedUrlEmbeddings hourly cron',
    sql: `DELETE FROM feed_url_embeddings WHERE updated_at < ?`,
    expectIndex: 'idx_feed_url_emb_updated',
  },

  // ── server/vaults.ts ────────────────────────────────────────────────────────
  {
    source: 'server/vaults.ts:517',
    name: 'changeVault scrub entry_reminders titles on encrypt',
    sql: `UPDATE entry_reminders SET title = '' WHERE vault_id = ? AND title != ''`,
    expectIndex: 'idx_entry_reminders_vault_all',
  },
  {
    source: 'server/vaults.ts:519',
    name: 'changeVault delete plaintext scheduled_cards on encrypt',
    sql: `DELETE FROM scheduled_cards WHERE vault_id = ? AND NOT (payload GLOB 'e1:*')`,
    expectIndex: 'idx_scheduled_cards_vault_all',
  },
  {
    source: 'server/vaults.ts:528',
    name: 'changeVault delete photo_vision on encrypt or OCR off',
    sql: `DELETE FROM photo_vision WHERE vault_id = ?`,
    expectIndex: 'photo_vision_changed',
  },

  // ── server/reminders.ts & server/entryReminders.ts ──────────────────────────
  {
    source: 'server/reminders.ts:101',
    name: 'sendReminders due plaintext todos (with reminders_sent NOT EXISTS & keyset cursor)',
    sql: `SELECT r.card_id, r.title, r.due, r.due_time, s.id, s.user_id
          FROM reminders r
          JOIN cards c ON c.id = r.card_id AND c.vault_id = r.vault_id AND c.deleted = 0
          JOIN vaults v ON v.id = r.vault_id AND v.encryption IS NULL
          JOIN vault_access m ON m.vault_id = r.vault_id AND (m.role IN ('owner', 'admin') OR (m.role = 'editor' AND m.only_admins_post = 0))
          JOIN vault_members vm ON vm.vault_id = r.vault_id AND vm.user_id = m.user_id
          JOIN push_subscriptions s ON s.user_id = m.user_id
          WHERE r.due BETWEEN ? AND ?
            AND (r.due > ? OR (r.due = ? AND (r.card_id > ? OR (r.card_id = ? AND s.id > ?))))
            AND NOT EXISTS (SELECT 1 FROM reminders_sent x WHERE x.card_id = r.card_id AND x.subscription_id = s.id AND x.due_key = r.due || ' ' || COALESCE(r.due_time, ''))
          ORDER BY r.due ASC, r.card_id ASC, s.id ASC LIMIT ?`,
    expectIndex: 'reminders_due',
  },
  {
    source: 'server/reminders.ts:171',
    name: 'sendReminders due sealed reminders (with reminders_sent NOT EXISTS)',
    sql: `SELECT r.card_id, r.fire_at, r.body, s.id
          FROM sealed_reminders r
          JOIN push_subscriptions s ON s.id = r.subscription_id
          JOIN vaults v ON v.id = r.vault_id AND v.encryption IS NOT NULL
          JOIN vault_access m ON m.vault_id = r.vault_id AND m.user_id = s.user_id AND (m.role IN ('owner', 'admin') OR (m.role = 'editor' AND m.only_admins_post = 0))
          JOIN cards c ON c.id = r.card_id AND c.vault_id = r.vault_id AND c.deleted = 0
          WHERE r.fire_at <= ? AND r.fire_at >= ?
            AND NOT EXISTS (SELECT 1 FROM reminders_sent x WHERE x.card_id = r.card_id AND x.subscription_id = s.id AND x.due_key = 'sealed ' || r.fire_at)
          ORDER BY r.fire_at ASC LIMIT ?`,
    forbidTempSort: true,
    expectIndex: 'sealed_reminders_fire',
  },
  {
    source: 'server/reminders.ts:378',
    name: 'putSubscription purge stale sealed_reminders for rotated subscription',
    sql: `DELETE FROM sealed_reminders WHERE subscription_id = ?`,
    expectIndex: 'idx_sealed_reminders_sub',
  },
  {
    source: 'server/reminders.ts:379',
    name: 'putSubscription purge stale reminders_sent for rotated subscription',
    sql: `DELETE FROM reminders_sent WHERE subscription_id = ?`,
    expectIndex: 'idx_reminders_sent_sub',
  },
  {
    source: 'server/entryReminders.ts:462',
    name: 'sendEntryReminders expire stale pending reminders',
    sql: `UPDATE entry_reminders SET sent_at = ?, updated_at = ? WHERE sent_at IS NULL AND remind_at < ?`,
    expectIndex: 'entry_reminders_due',
  },
  {
    source: 'server/entryReminders.ts:588',
    name: 'listEntryReminders scoped to vault (with member alias & card_shares check)',
    sql: `SELECT r.id, r.card_id, r.vault_id,
                 CASE WHEN r.user_id = ? THEN r.user_id ELSE COALESCE(m.alias_id, r.user_id) END AS user_id,
                 r.scope, r.remind_at, r.title
          FROM entry_reminders r
          LEFT JOIN vault_members m ON m.vault_id = r.vault_id AND m.user_id = r.user_id
          WHERE r.sent_at IS NULL AND r.vault_id = ?
            AND (
              (r.user_id = ? AND (r.vault_id IN (SELECT vault_id FROM vault_access WHERE user_id = ?) OR EXISTS (SELECT 1 FROM card_shares s WHERE s.card_id = r.card_id AND ((s.target_type = 'user' AND s.target_id = ?) OR (s.target_type = 'vault' AND s.target_id IN (SELECT vault_id FROM vault_access WHERE user_id = ?))))))
              OR (r.scope = 'everyone' AND r.vault_id IN (SELECT vault_id FROM vault_access WHERE user_id = ?))
            )
            AND NOT EXISTS (SELECT 1 FROM cards c WHERE c.id = r.card_id AND (c.deleted = 1 OR c.vault_id != r.vault_id))
          ORDER BY r.remind_at`,
    forbidTempSort: true,
    expectIndex: 'entry_reminders_vault',
  },

  // ── server/mcpReadTools.ts & server/mcpFeedTools.ts ─────────────────────────
  {
    source: 'server/mcpReadTools.ts:376',
    name: 'get_card_history list card_versions newest first (with author joins)',
    sql: `SELECT v.id, v.started_at, v.saved_at, u.name, m.alias, v.via, v.deleted
          FROM card_versions v
          LEFT JOIN users u ON u.id = v.author_id
          LEFT JOIN vault_members m ON m.vault_id = ? AND m.user_id = v.author_id
          WHERE v.card_id = ? AND v.payload NOT LIKE 'e1:%'
          ORDER BY v.id DESC LIMIT ?`,
    forbidTempSort: true,
    expectIndex: 'card_versions_card',
  },
  {
    source: 'server/mcpReadTools.ts:534',
    name: 'search_photos_vision list OCR rows across open vaults',
    sql: `SELECT pv.photo_id, pv.vault_id, pv.summary, pv.labels, pv.ocr, pv.embedding, pv.updated_at
          FROM photo_vision pv
          JOIN vaults v ON v.id = pv.vault_id
          WHERE pv.vault_id IN (SELECT value FROM json_each(?))
            AND v.encryption IS NULL AND v.lock = 'none' AND v.photo_ocr = 1
          ORDER BY pv.updated_at DESC LIMIT 500`,
    expectIndex: 'photo_vision_changed',
  },
  {
    source: 'server/mcpFeedTools.ts:440',
    name: 'get_feed_digest_cards MCP feed stream',
    sql: `SELECT id, vault_id, updated_at, deleted, seq, payload
          FROM cards
          WHERE deleted = 0 AND (expires_at IS NULL OR expires_at > ?)
            AND vault_id IN (SELECT value FROM json_each(?))
            AND substr(payload, 1, 1) = '{' AND json_valid(payload) AND json_type(payload, '$.feed') = 'object'
            AND COALESCE(json_extract(payload, '$.createdAt'), updated_at) >= ?
          ORDER BY COALESCE(json_extract(payload, '$.createdAt'), updated_at) DESC LIMIT ?`,
    expectIndex: 'idx_cards_feed_vault_created',
  },
  {
    source: 'server/mcpFeedTools.ts:619',
    name: 'rate_feed_item load latest feed_card_ai for card (1-2 language rows via PK)',
    sql: `SELECT labels, kind FROM feed_card_ai WHERE card_id = ? ORDER BY updated_at DESC LIMIT 1`,
    expectIndex: 'sqlite_autoindex_feed_card_ai_1',
  },

  // ── server/photos.ts, server/photoVision.ts & server/versions.ts ────────────
  {
    source: 'server/photos.ts:202',
    name: 'driveStorage sum attachment bytes per owner',
    sql: `SELECT coalesce(sum(size), 0) AS bytes FROM attachments WHERE owner_id = ? AND drive_file_id != ''`,
    expectIndex: 'attachments_owner',
  },
  {
    source: 'server/photos.ts:435',
    name: 'listAttachments across accessible vaults',
    sql: `SELECT id, vault_id, mime, size, name, created_at FROM attachments WHERE vault_id IN (SELECT vault_id FROM vault_access WHERE user_id = ?) ORDER BY created_at`,
    expectIndex: 'attachments_vault',
  },
  {
    source: 'server/photoVision.ts:131',
    name: 'visibleVision incremental sync per user',
    sql: `SELECT pv.photo_id, pv.vault_id, pv.summary, pv.labels, pv.ocr, pv.embedding, pv.updated_at
          FROM photo_vision pv
          JOIN vault_access a ON a.vault_id = pv.vault_id AND a.user_id = ?1
          JOIN vaults v ON v.id = pv.vault_id
          WHERE v.encryption IS NULL AND v.photo_ocr = 1 AND pv.updated_at >= ?2`,
    expectIndex: 'photo_vision_changed',
  },
  {
    source: 'server/versions.ts:74',
    name: 'recordVersions load latest version per pushed card batch',
    sql: `SELECT v.id, v.card_id, v.author_id, v.started_at, v.saved_at, v.payload, v.sealed
          FROM card_versions v
          WHERE v.card_id IN (SELECT value FROM json_each(?))
            AND v.id = (SELECT MAX(id) FROM card_versions WHERE card_id = v.card_id)`,
    expectIndex: 'card_versions_card',
  },
  {
    source: 'server/versions.ts:143',
    name: 'recordVersions trim oldest versions past retention cap',
    sql: `DELETE FROM card_versions WHERE card_id = ? AND id <= (SELECT id FROM card_versions WHERE card_id = ? ORDER BY id DESC LIMIT 1 OFFSET ?)`,
    forbidTempSort: true,
    expectIndex: 'card_versions_card',
  },
  // ── read status across devices (0079_feed_read_sync) ───────────────────────
  {
    source: 'server/feedReads.ts:GET /feeds/reads',
    name: 'posts read since a device last asked',
    sql: FEED_READS_SINCE,
    forbidTempSort: true,
    expectIndex: 'idx_feed_reads_user_updated',
    expectWithoutStats: { firstStep: /SEARCH feed_reads/, index: 'idx_feed_reads_user_updated' },
  },
  {
    source: 'server/feedReads.ts:PUT /feeds/reads',
    name: 'find the cards of the posts a device read',
    sql: KEEP_FEED_READS,
    expectIndex: 'sqlite_autoindex_cards_1',
    expectWithoutStats: { firstStep: /SCAN j\b/, index: 'sqlite_autoindex_cards_1' },
  },
  {
    source: 'server/feedReads.ts:REMOVE_OLD_FEED_READS',
    name: 'daily cleanup of old read marks, user by user',
    sql: REMOVE_OLD_FEED_READS,
    expectIndex: 'idx_feed_reads_user_updated',
  },
  // ── feed_feedback bookmarks & lifecycle cleanup (0076_feed_bookmarks) ──────
  {
    source: 'server/feedDigest.ts:loadSavedFeedBookmarks',
    name: 'loadSavedFeedBookmarks ordered by saved_at via partial index',
    sql: `SELECT ff.card_id, ff.saved_at, c.id, c.vault_id, c.payload, c.updated_at, c.seq, c.expires_at, v.chat_settings
          FROM feed_feedback ff
          JOIN cards c ON c.id = ff.card_id
          JOIN vault_access va ON va.vault_id = c.vault_id AND va.user_id = ?
          JOIN vaults v ON v.id = c.vault_id
          LEFT JOIN vault_members vm ON vm.vault_id = c.vault_id AND vm.user_id = ?
          WHERE ff.user_id = ? AND ff.saved = 1
            AND c.deleted = 0
            AND (c.expires_at IS NULL OR c.expires_at > ?)
            AND substr(c.payload, 1, 1) = '{'
            AND json_valid(c.payload)
            AND json_type(c.payload, '$.feed') = 'object'
            AND coalesce(json_extract(c.payload, '$.archived'), 0) = 0
            AND coalesce(json_extract(c.payload, '$.template'), 0) = 0
            AND v.encryption IS NULL AND v.cloud_translate = 1
            AND v.lock = 'none' AND v.hidden = 0 AND vm.pin_hash IS NULL AND coalesce(vm.hidden, 0) = 0
          ORDER BY ff.saved_at DESC
          LIMIT ?`,
    forbidTempSort: true,
    expectIndex: 'idx_feed_feedback_user_saved',
  },
  {
    source: 'server/spaceFeeds.ts:pruneExpiredFeedCards',
    name: 'pruneExpiredFeedCards active-member bookmark guard',
    sql: `SELECT c.id, c.seq, c.payload, c.updated_at
          FROM cards c
          WHERE c.vault_id = ? AND c.deleted = 0
            AND substr(c.payload, 1, 1) = '{' AND json_valid(c.payload) AND json_type(c.payload, '$.feed') = 'object'
            AND c.updated_at < ?
            AND NOT EXISTS (
              SELECT 1 FROM feed_feedback ff
              JOIN vault_access va ON va.vault_id = c.vault_id AND va.user_id = ff.user_id
              WHERE ff.card_id = c.id AND ff.saved = 1
            )
          ORDER BY c.updated_at ASC
          LIMIT ?`,
    expectIndex: 'idx_feed_feedback_card',
  },
  {
    source: 'server/members.ts:deleteMember',
    name: 'delete departed member feed_feedback rows for vault',
    sql: `DELETE FROM feed_feedback WHERE user_id = ? AND card_id IN (SELECT id FROM cards WHERE vault_id = ?)`,
    expectIndex: 'sqlite_autoindex_feed_feedback_1',
  },
  {
    source: 'server/sync.ts:cardMove',
    name: 'delete unauthorized feed_feedback rows on cross-vault card move',
    sql: `DELETE FROM feed_feedback
          WHERE card_id = ?
            AND user_id NOT IN (SELECT user_id FROM vault_access WHERE vault_id = ?)
            AND EXISTS (SELECT 1 FROM cards WHERE id = ? AND seq = (SELECT value FROM seq_counter WHERE id = 1) - 0)`,
    expectIndex: 'idx_feed_feedback_card',
  },
  // ── 0078 D1 row-read hardening queries ─────────────────────────────────────
  {
    source: 'server/sync.ts:pullRecords (per-vault covering)',
    name: 'pullRecords per-vault covering index seek without temp sort',
    sql: `SELECT id, seq FROM cards WHERE vault_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?`,
    forbidTempSort: true,
    expectIndex: 'cards_vault_seq',
  },
  {
    source: 'server/calls.ts:pruneStaleCalls (idle probe)',
    name: 'GET /calls/active idle short-circuit probe',
    sql: `SELECT 1 AS yes FROM calls WHERE state IN ('ringing', 'active') LIMIT 1`,
    expectIndex: 'idx_calls_active_state',
  },
  {
    source: 'server/calls.ts:pruneStaleCalls (ringing timeout update)',
    name: 'pruneStaleCalls expire ringing calls via idx_calls_active_state',
    sql: `UPDATE calls SET state = 'ended', ended_at = ?, end_reason = 'missed'
          WHERE state IN ('ringing', 'active') AND state = 'ringing' AND created_at < ?`,
    expectIndex: 'idx_calls_active_state',
  },
  {
    source: 'server/calls.ts:pruneStaleCalls (active orphan update)',
    name: 'pruneStaleCalls end orphaned active calls via idx_calls_active_state',
    sql: `UPDATE calls SET state = 'ended', ended_at = ?, end_reason = 'ended'
          WHERE state IN ('ringing', 'active') AND state = 'active'
            AND NOT EXISTS (SELECT 1 FROM call_participants p WHERE p.call_id = calls.id AND p.is_guest = 0 AND p.state = 'joined')`,
    expectIndex: 'idx_calls_active_state',
  },
  {
    source: 'server/calls.ts:pruneStaleCalls (stale signals)',
    name: 'pruneStaleCalls delete old call_signals via created_at index',
    sql: `DELETE FROM call_signals WHERE created_at < ?`,
    expectIndex: 'idx_call_signals_created',
  },
  {
    source: 'server/calls.ts:pruneStaleCalls (ended call participants)',
    name: 'pruneStaleCalls clear participants on ended calls via active index',
    sql: `UPDATE call_participants SET state = 'left'
          WHERE state IN ('joined', 'waiting')
            AND EXISTS (SELECT 1 FROM calls WHERE id = call_participants.call_id AND state = 'ended')`,
    expectIndex: 'idx_call_participants_active',
  },
  {
    source: 'server/comments.ts:openCommentCounts',
    name: 'openCommentCounts UNION via comments_vault_open and card_shares_target',
    sql: `SELECT oc.card_id, COUNT(*) AS open, c.payload, c.expires_at, v.chat_settings
          FROM (
            SELECT id, card_id FROM comments
            WHERE resolved_at IS NULL AND vault_id IN (SELECT vault_id FROM vault_access WHERE user_id = ?)
            UNION
            SELECT k.id, k.card_id FROM card_shares s
            JOIN comments k ON k.card_id = s.card_id
            WHERE k.resolved_at IS NULL
              AND ((s.target_type = 'user' AND s.target_id = ?) OR (s.target_type = 'vault' AND s.target_id IN (SELECT vault_id FROM vault_access WHERE user_id = ?)))
          ) oc
          JOIN cards c ON c.id = oc.card_id
          JOIN vaults v ON v.id = c.vault_id
          WHERE c.deleted = 0 AND (c.expires_at IS NULL OR c.expires_at > ?)
          GROUP BY oc.card_id ORDER BY oc.card_id`,
    expectIndex: 'comments_vault_open',
  },
  {
    source: 'server/access.ts:sharedWith',
    name: 'sharedWith correlated NOT EXISTS via cards PK',
    sql: `SELECT s.card_id, s.role, u.name AS shared_by FROM card_shares s JOIN users u ON u.id = s.shared_by
          WHERE ((s.target_type = 'user' AND s.target_id = ?) OR (s.target_type = 'vault' AND s.target_id IN (SELECT vault_id FROM vault_access WHERE user_id = ?)))
            AND NOT EXISTS (SELECT 1 FROM cards c JOIN vault_access m ON m.vault_id = c.vault_id WHERE c.id = s.card_id AND m.user_id = ?)`,
    expectIndex: 'card_shares_target',
  },
  {
    source: 'server/viewOnce.ts:GET /view-once',
    name: 'GET /view-once UNION via idx_card_view_once_vault and card_shares_target',
    sql: `SELECT u.card_id, MAX(u.viewed_at) AS my_viewed_at
          FROM (
            SELECT v.card_id, v.user_id, v.viewed_at FROM card_view_once v
            WHERE v.vault_id IN (SELECT vault_id FROM vault_access WHERE user_id = ?)
            UNION
            SELECT v.card_id, v.user_id, v.viewed_at FROM card_shares s
            JOIN card_view_once v ON v.card_id = s.card_id
            WHERE ((s.target_type = 'user' AND s.target_id = ?) OR (s.target_type = 'vault' AND s.target_id IN (SELECT vault_id FROM vault_access WHERE user_id = ?)))
          ) u
          JOIN cards c ON c.id = u.card_id
          WHERE c.deleted = 0 AND (c.expires_at IS NULL OR c.expires_at > ?)
          GROUP BY u.card_id`,
    expectIndex: 'idx_card_view_once_vault',
  },
  {
    source: 'server/entryReminders.ts:GET /entry-reminders (unscoped)',
    name: 'unscoped GET /entry-reminders UNION via entry_reminders_user and entry_reminders_vault',
    sql: `SELECT r.id, r.card_id, r.vault_id, r.remind_at
          FROM (
            SELECT id, card_id, vault_id, user_id, scope, remind_at, title, created_at, updated_at
            FROM entry_reminders
            WHERE sent_at IS NULL AND user_id = ?
            UNION
            SELECT id, card_id, vault_id, user_id, scope, remind_at, title, created_at, updated_at
            FROM entry_reminders
            WHERE sent_at IS NULL AND scope = 'everyone'
              AND vault_id IN (SELECT vault_id FROM vault_access WHERE user_id = ?)
          ) r
          ORDER BY r.remind_at`,
    expectIndex: 'entry_reminders_user',
  },
  {
    source: 'server/disappearing.ts:directTrashed',
    name: 'pruneExpiredDisappearingCards trashed sweep via widened idx_cards_expires_at',
    sql: `SELECT c.id, c.vault_id, c.deleted, c.payload, c.expires_at, v.chat_settings
          FROM cards c JOIN vaults v ON v.id = c.vault_id
          WHERE c.deleted = 1 AND c.expires_at IS NOT NULL AND c.expires_at <= ?
          ORDER BY c.expires_at ASC LIMIT ?`,
    forbidTempSort: true,
    expectIndex: 'idx_cards_expires_at',
  },
  {
    source: 'server/photos.ts:MARK_IF_EPHEMERAL',
    name: 'an upload looks only at view-once and disappearing entries, by their partial indexes',
    sql: MARK_IF_EPHEMERAL,
    expectIndex: 'idx_cards_vault_view_once',
  },
  {
    source: 'server/driveDeletions.ts:runDriveDeletions',
    name: 'runDriveDeletions ready queue via idx_drive_deletions_ready',
    sql: `SELECT owner_id, drive_file_id, tries, erase, linked FROM drive_deletions WHERE queued_at <= ? ORDER BY queued_at, tries LIMIT ?`,
    forbidTempSort: true,
    expectIndex: 'idx_drive_deletions_ready',
  },
  {
    source: 'server/feedDigest.ts:loadRecentFeedVotes',
    name: 'loadRecentFeedVotes via idx_feed_feedback_user_voted without temp sort',
    sql: `SELECT ff.card_id, ff.vote FROM feed_feedback ff
          JOIN cards c ON c.id = ff.card_id
          WHERE ff.user_id = ? AND ff.vote != 0 AND c.deleted = 0
          ORDER BY ff.updated_at DESC LIMIT ?`,
    forbidTempSort: true,
    expectIndex: 'idx_feed_feedback_user_voted',
  },
  {
    source: 'server/photos.ts:attachmentEphemeralPolicy',
    name: 'attachmentEphemeralPolicy 3-branch partial-index UNION for normal spaces',
    sql: `SELECT c.id FROM cards c WHERE c.vault_id = ?1 AND c.expires_at IS NOT NULL AND instr(c.payload, ?2) > 0
          UNION
          SELECT c.id FROM cards c WHERE c.vault_id = ?1 AND substr(c.payload, 1, 1) = '{' AND json_valid(c.payload) AND COALESCE(json_extract(c.payload, '$.viewOnce'), 0) != 0 AND instr(c.payload, ?2) > 0
          UNION
          SELECT c.id FROM cards c WHERE c.vault_id = ?1 AND substr(c.payload, 1, 1) = '{' AND json_valid(c.payload) AND json_extract(c.payload, '$.expiresAt') IS NOT NULL AND instr(c.payload, ?2) > 0`,
    expectIndex: 'idx_cards_vault_view_once',
  },
  {
    source: 'server/reportsSpace.ts:removeOldShots',
    name: 'removeOldShots orphaned attachments via GLOB reports-* using attachments_vault',
    sql: `DELETE FROM attachments WHERE drive_file_id = '' AND vault_id GLOB 'reports-*' AND NOT EXISTS (SELECT 1 FROM report_shots s WHERE s.id = attachments.id)`,
    expectIndex: 'attachments_vault',
  },
  {
    source: 'server/cleanup.ts:space_feed_items orphan',
    name: 'cleanup orphaned space_feed_items via idx_space_feed_items_orphan',
    sql: `DELETE FROM space_feed_items WHERE feed_id IS NULL AND created_at < ?`,
    expectIndex: 'idx_space_feed_items_orphan',
  },
];

describe('D1 EXPLAIN QUERY PLAN guardrails', () => {
  it('avoids full table SCAN on all large tables across all hot server queries (both with realistic stats and empty-stat D1)', () => {
    const { raw: emptyStatsDb } = createTestDb();
    const { raw: prodStatsDb } = createTestDb();
    applyStats(prodStatsDb);

    for (const q of HOT_QUERIES) {
      // 1. Fresh D1 before ANALYZE (no sqlite_stat1): must still avoid full table SCAN on large tables.
      const emptyPlan = explain(emptyStatsDb, q.sql);
      expect(
        findLargeTableScans(q.sql, emptyPlan),
        `${q.source} (${q.name}) [no stats] triggered large-table SCAN:\n  ${emptyPlan.join(' | ')}`,
      ).toEqual([]);
      if (q.expectWithoutStats) {
        const why = `${q.source} (${q.name}) [no stats]:\n  ${emptyPlan.join(' | ')}`;
        expect(emptyPlan[0], why).toMatch(q.expectWithoutStats.firstStep);
        expect(emptyPlan.join(' | '), why).toContain(q.expectWithoutStats.index);
      }

      // 2. Production-scale multi-tenant sqlite_stat1: zero large-table SCAN + expected index & sort invariants.
      const plan = explain(prodStatsDb, q.sql);
      const joined = plan.join(' | ');
      const scans = findLargeTableScans(q.sql, plan);
      expect(scans, `${q.source} (${q.name}) triggered large-table SCAN:\n  ${joined}`).toEqual([]);
      if (q.forbidTempSort) {
        expect(
          joined.includes('USE TEMP B-TREE FOR ORDER BY'),
          `${q.source} (${q.name}) triggered USE TEMP B-TREE FOR ORDER BY:\n  ${joined}`,
        ).toBe(false);
      }
      if (q.expectIndex) {
        if (q.expectIndex instanceof RegExp) {
          expect(joined, `${q.source} (${q.name}) expected index matching ${q.expectIndex}`).toMatch(q.expectIndex);
        } else {
          expect(joined, `${q.source} (${q.name}) expected index ${q.expectIndex}`).toContain(q.expectIndex);
        }
      }
    }
  });

  it('proves every index in migrations/0073_query_plan_indexes.sql eliminates a real full table SCAN vs 0072', () => {
    const db0072 = createDbUpTo('0072_feed_hardening_indexes.sql');
    const { raw: db0073 } = createTestDb();
    applyStats(db0073);

    const improvedCases: {
      name: string;
      sql: string;
      expectBefore: string;
      expectAfterIndex: string;
    }[] = [
      {
        name: 'spaceFeeds.ts:2047 pruneExpiredFeedCards correlated entry_reminders lookup',
        sql: `SELECT c.id FROM cards c
              WHERE c.vault_id = ? AND c.deleted = 0
                AND substr(c.payload, 1, 1) = '{' AND json_valid(c.payload) AND json_type(c.payload, '$.feed') = 'object'
                AND c.updated_at < ?
                AND NOT EXISTS (SELECT 1 FROM entry_reminders er WHERE er.card_id = c.id)
              ORDER BY c.updated_at ASC LIMIT ?`,
        expectBefore: 'SCAN er',
        expectAfterIndex: 'idx_entry_reminders_card_all',
      },
      {
        name: 'vaults.ts:517 scrub entry_reminders titles on vault encrypt',
        sql: `UPDATE entry_reminders SET title = '' WHERE vault_id = ? AND title != ''`,
        expectBefore: 'SCAN entry_reminders',
        expectAfterIndex: 'idx_entry_reminders_vault_all',
      },
      {
        name: 'vaults.ts:519 delete plaintext scheduled_cards on vault encrypt',
        sql: `DELETE FROM scheduled_cards WHERE vault_id = ? AND NOT (payload GLOB 'e1:*')`,
        expectBefore: 'SCAN scheduled_cards',
        expectAfterIndex: 'idx_scheduled_cards_vault_all',
      },
      {
        name: 'reminders.ts:378 purge sealed_reminders by subscription_id',
        sql: `DELETE FROM sealed_reminders WHERE subscription_id = ?`,
        expectBefore: 'SCAN sealed_reminders',
        expectAfterIndex: 'idx_sealed_reminders_sub',
      },
      {
        name: 'reminders.ts:379 purge reminders_sent by subscription_id',
        sql: `DELETE FROM reminders_sent WHERE subscription_id = ?`,
        expectBefore: 'SCAN reminders_sent',
        expectAfterIndex: 'idx_reminders_sent_sub',
      },
    ];

    for (const c of improvedCases) {
      const before = explain(db0072, c.sql).join(' | ');
      const after = explain(db0073, c.sql).join(' | ');
      expect(before, `${c.name} should exhibit SCAN on 0072`).toContain(c.expectBefore);
      expect(after, `${c.name} should use ${c.expectAfterIndex} on 0073`).toContain(c.expectAfterIndex);
      expect(after, `${c.name} should eliminate ${c.expectBefore} on 0073`).not.toContain(c.expectBefore);
    }
  });

  it('proves migrations/0078_d1_row_read_hardening.sql eliminates real full table SCANs vs 0077', () => {
    const db0077 = createDbUpTo('0077_feed_ai_summary_details.sql');
    const { raw: db0078 } = createTestDb();
    applyStats(db0078);

    const improvedCases: {
      name: string;
      sql: string;
      expectBefore: string;
      expectAfterIndex: string;
    }[] = [
      {
        name: 'disappearing.ts directTrashed sweep (deleted = 1 AND expires_at <= ?)',
        sql: `SELECT c.id FROM cards c WHERE c.deleted = 1 AND c.expires_at IS NOT NULL AND c.expires_at <= ? ORDER BY c.expires_at ASC LIMIT ?`,
        expectBefore: 'SCAN c',
        expectAfterIndex: 'idx_cards_expires_at',
      },
      {
        name: 'calls.ts idle probe (state IN ringing/active)',
        sql: `SELECT 1 AS yes FROM calls WHERE state IN ('ringing', 'active') LIMIT 1`,
        expectBefore: 'SCAN calls',
        expectAfterIndex: 'idx_calls_active_state',
      },
      {
        name: 'calls.ts pruneStaleCalls delete old call_signals',
        sql: `DELETE FROM call_signals WHERE created_at < ?`,
        expectBefore: 'SCAN call_signals',
        expectAfterIndex: 'idx_call_signals_created',
      },
      {
        name: 'driveDeletions.ts ready queue fetch',
        sql: `SELECT owner_id, drive_file_id, tries FROM drive_deletions WHERE queued_at <= ? ORDER BY queued_at, tries LIMIT ?`,
        expectBefore: 'SCAN drive_deletions',
        expectAfterIndex: 'idx_drive_deletions_ready',
      },
      {
        name: 'cleanup.ts orphaned space_feed_items prune',
        sql: `DELETE FROM space_feed_items WHERE feed_id IS NULL AND created_at < ?`,
        expectBefore: 'SCAN space_feed_items',
        expectAfterIndex: 'idx_space_feed_items_orphan',
      },
    ];

    for (const c of improvedCases) {
      const before = explain(db0077, c.sql).join(' | ');
      const after = explain(db0078, c.sql).join(' | ');
      expect(before, `${c.name} should exhibit ${c.expectBefore} on 0077`).toContain(c.expectBefore);
      expect(after, `${c.name} should use ${c.expectAfterIndex} on 0078`).toContain(c.expectAfterIndex);
      expect(after, `${c.name} should eliminate ${c.expectBefore} on 0078`).not.toContain(c.expectBefore);
    }
  });
});
