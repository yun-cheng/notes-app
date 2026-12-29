import { heldBy } from '../src/domain/attachments';
import { effectiveExpiresAt, parseVaultChatSettings } from '../src/domain/chatSettings';
import { parsePayload } from '../src/domain/payload';
import type { Card } from '../src/domain/types';
import { jsonColumn, type Database, type Statement } from './db';
import { notifyVaultMembers, wakeUsers } from './live';
import { PHOTOS_CHANGED } from './photoVersions';
import { unshare } from './shares';

const PRUNE_BATCH = 200;
const MAX_BATCHES_PER_RUN = 5;

function isExemptFromSpaceAutoDelete(parsed: ReturnType<typeof parsePayload>): boolean {
  return parsed.type === 'tag' || !!parsed.pinnedAt || !!parsed.archived || !!parsed.template || !!parsed.service;
}

async function pruneOneBatch(
  db: Database,
  now: number,
  includeTrashed: boolean,
  includeLegacyAutoDelete: boolean,
): Promise<{ deleted: number; more: boolean }> {
  // 1. Fast indexed lookup for live cards with explicit `expires_at <= now` (uses partial index `idx_cards_expires_at`),
  // plus an optional bounded fallback sweep for trashed cards carrying explicit `expires_at <= now`.
  const { results: directLive } = await db
    .prepare(
      `SELECT c.id, c.vault_id, c.deleted, c.payload, c.expires_at, v.chat_settings
       FROM cards c
       JOIN vaults v ON v.id = c.vault_id
       WHERE c.deleted = 0 AND c.expires_at IS NOT NULL AND c.expires_at <= ?
       ORDER BY c.expires_at ASC LIMIT ?`,
    )
    .bind(now, PRUNE_BATCH)
    .all<{ id: string; vault_id: string; deleted: number; payload: string; expires_at: number; chat_settings: string | null }>();
  const direct = [...directLive];
  if (includeTrashed && direct.length < PRUNE_BATCH) {
    const { results: directTrashed } = await db
      .prepare(
        `SELECT c.id, c.vault_id, c.deleted, c.payload, c.expires_at, v.chat_settings
         FROM cards c
         JOIN vaults v ON v.id = c.vault_id
         WHERE c.deleted = 1 AND c.expires_at IS NOT NULL AND c.expires_at <= ?
         ORDER BY c.expires_at ASC LIMIT ?`,
      )
      .bind(now, PRUNE_BATCH - direct.length)
      .all<{ id: string; vault_id: string; deleted: number; payload: string; expires_at: number; chat_settings: string | null }>();
    direct.push(...directTrashed);
  }

  const toDelete = new Map<string, { vaultId: string; payload: string }>();
  const clearStaleExpiry: string[] = [];

  for (const r of direct) {
    if (r.deleted === 1 && r.payload === '{}') {
      clearStaleExpiry.push(r.id);
      continue;
    }
    if (r.deleted === 0 && !r.payload.startsWith('e1:')) {
      try {
        const parsed = parsePayload(r.payload);
        // Protect exempt plaintext cards (tags, pinned, archived, templates, service cards) that carry a stale space-derived expires_at without an explicit per-card expiry.
        const hasExplicitExpired = typeof parsed.expiresAt === 'number' && parsed.expiresAt > 0 && parsed.expiresAt <= now;
        if (!hasExplicitExpired && isExemptFromSpaceAutoDelete(parsed)) {
          clearStaleExpiry.push(r.id);
          continue;
        }
      } catch {
        // Malformed payload with explicit expires_at <= now is still pruned.
      }
    }
    toDelete.set(r.id, { vaultId: r.vault_id, payload: r.payload });
  }

  if (clearStaleExpiry.length) {
    await db
      .prepare(`UPDATE cards SET expires_at = NULL WHERE id IN (SELECT value FROM json_each(?))`)
      .bind(JSON.stringify(clearStaleExpiry))
      .run();
  }

  // 2. Also sweep plaintext vaults with `chat.autoDeleteSeconds` for older cards written before `expires_at` was set.
  // Skipped on the 5-minute cron (all newly written cards already populate `cards.expires_at`); runs daily in `cleanup.ts`.
  if (includeLegacyAutoDelete && toDelete.size < PRUNE_BATCH) {
    const { results: autoVaults } = await db
      .prepare(`SELECT id, chat_settings FROM vaults WHERE encryption IS NULL AND chat_settings LIKE '%autoDeleteSeconds%'`)
      .all<{ id: string; chat_settings: string | null }>();
    for (const v of autoVaults) {
      if (toDelete.size >= PRUNE_BATCH) break;
      const chat = jsonColumn(v.chat_settings, parseVaultChatSettings);
      if (!chat?.autoDeleteSeconds) continue;
      const autoCutoff = now - chat.autoDeleteSeconds * 1000;
      const { results: candidates } = await db
        .prepare(
          `SELECT id, payload FROM cards
           WHERE vault_id = ? AND deleted = 0 AND expires_at IS NULL AND NOT (payload GLOB 'e1:*')
             AND json_valid(payload)
             AND (
               (json_extract(payload, '$.expiresAt') IS NOT NULL AND json_extract(payload, '$.expiresAt') <= ?)
               OR (
                 COALESCE(json_extract(payload, '$.type'), '') != 'tag'
                 AND COALESCE(json_extract(payload, '$.pinnedAt'), 0) = 0
                 AND COALESCE(json_extract(payload, '$.archived'), 0) = 0
                 AND COALESCE(json_extract(payload, '$.template'), 0) = 0
                 AND json_extract(payload, '$.service') IS NULL
                 AND json_extract(payload, '$.createdAt') <= ?
               )
             )
           ORDER BY updated_at ASC LIMIT ?`,
        )
        .bind(v.id, now, autoCutoff, PRUNE_BATCH - toDelete.size)
        .all<{ id: string; payload: string }>();
      for (const c of candidates) {
        try {
          const parsed = parsePayload(c.payload);
          const exp = effectiveExpiresAt(parsed, chat);
          if (exp !== null && exp <= now) {
            toDelete.set(c.id, { vaultId: v.id, payload: c.payload });
            if (toDelete.size >= PRUNE_BATCH) break;
          }
        } catch {
          // Ignore malformed payloads.
        }
      }
    }
  }

  if (!toDelete.size) {
    return { deleted: 0, more: direct.length === PRUNE_BATCH && clearStaleExpiry.length > 0 };
  }

  const entries = [...toDelete.entries()];
  const cardIds = entries.map(([id]) => id);
  const idsJson = JSON.stringify(cardIds);
  const inIds = `SELECT value FROM json_each(?)`;

  // Collect single-card share recipients BEFORE `unshare` deletes `card_shares`, so SSE wakes them too.
  const [directShareUsers, vaultShareUsers] = await Promise.all([
    db
      .prepare(`SELECT DISTINCT target_id AS user_id FROM card_shares WHERE card_id IN (${inIds}) AND target_type = 'user'`)
      .bind(idsJson)
      .all<{ user_id: string }>(),
    db
      .prepare(
        `SELECT DISTINCT m.user_id FROM card_shares s
         JOIN vault_access m ON m.vault_id = s.target_id
         WHERE s.card_id IN (${inIds}) AND s.target_type = 'vault'`,
      )
      .bind(idsJson)
      .all<{ user_id: string }>(),
  ]);
  const shareRecipients = new Set<string>();
  for (const r of directShareUsers.results) shareRecipients.add(r.user_id);
  for (const r of vaultShareUsers.results) shareRecipients.add(r.user_id);

  // Extract attachment IDs referenced by plaintext expiring cards, scoped strictly to each expiring card's own vault.
  const candidatesByVault = new Map<string, Set<string>>();
  for (const [cardId, { vaultId, payload }] of entries) {
    if (payload.startsWith('e1:')) continue;
    try {
      const parsed = parsePayload(payload);
      const pseudoCard = { ...parsed, id: cardId, vaultId, updatedAt: now, deleted: false, seq: 0 } as Card;
      for (const h of heldBy(pseudoCard)) {
        let set = candidatesByVault.get(vaultId);
        if (!set) {
          set = new Set<string>();
          candidatesByVault.set(vaultId, set);
        }
        set.add(h.id);
      }
    } catch {
      // Ignore malformed payloads.
    }
  }

  const stmts: Statement[] = [db.prepare(`UPDATE seq_counter SET value = value + ? WHERE id = 1`).bind(entries.length)];
  entries.forEach(([cardId], i) => {
    const offset = entries.length - 1 - i;
    const seq = `(SELECT value FROM seq_counter WHERE id = 1) - ${offset}`;
    stmts.push(
      db
        .prepare(`UPDATE cards SET deleted = 1, updated_at = MAX(updated_at + 1, ?), seq = ${seq}, payload = '{}', expires_at = NULL WHERE id = ? AND (deleted = 0 OR payload != '{}' OR expires_at IS NOT NULL)`)
        .bind(now, cardId),
    );
  });
  stmts.push(
    db.prepare(`DELETE FROM card_versions WHERE card_id IN (${inIds})`).bind(idsJson),
    db.prepare(`DELETE FROM card_view_once WHERE card_id IN (${inIds})`).bind(idsJson),
    db.prepare(`DELETE FROM card_translations WHERE card_id IN (${inIds})`).bind(idsJson),
    db.prepare(`DELETE FROM entry_reminders WHERE card_id IN (${inIds})`).bind(idsJson),
    db.prepare(`DELETE FROM reminders WHERE card_id IN (${inIds})`).bind(idsJson),
    db.prepare(`DELETE FROM sealed_reminders WHERE card_id IN (${inIds})`).bind(idsJson),
    db.prepare(`DELETE FROM feed_card_ai WHERE card_id IN (${inIds})`).bind(idsJson),
    db.prepare(`DELETE FROM feed_feedback WHERE card_id IN (${inIds})`).bind(idsJson),
    db.prepare(`DELETE FROM comments WHERE card_id IN (${inIds})`).bind(idsJson),
    // Tombstone synced comment drafts targeting expired cards so drafts don't linger for 30 days.
    db.prepare(`UPDATE drafts SET body = NULL, updated_at = ? WHERE kind = 'comment' AND body IS NOT NULL AND key IN (${inIds})`).bind(now, idsJson),
    ...unshare(db, inIds, idsJson),
  );

  // Immediately purge unreferenced plaintext attachments, Drive files, OCR vision rows, and GPS places for expiring cards.
  // Scoped strictly to each expiring card's unencrypted vault (a.vault_id = ?, a.sealed = 0, v.encryption IS NULL),
  // enforces indexed, member-scoped unreferenced checks atomically inside `db.batch` (preserving cards, scheduled cards,
  // and sticker drafts), and only queues Drive deletions for the space owner's own Drive files.
  if (candidatesByVault.size > 0) {
    const unreferencedAttachSql = `NOT EXISTS (
        SELECT 1 FROM cards c
        WHERE c.vault_id IN (
          SELECT theirs.vault_id FROM vault_members ours
          JOIN vault_members theirs ON theirs.user_id = ours.user_id
          WHERE ours.vault_id = attachments.vault_id
        )
        AND c.payload != '{}' AND instr(c.payload, attachments.id) > 0
      )
      AND NOT EXISTS (
        SELECT 1 FROM scheduled_cards sc
        WHERE sc.sent_at IS NULL AND sc.vault_id = attachments.vault_id
          AND instr(sc.payload, attachments.id) > 0
      )
      AND NOT EXISTS (
        SELECT 1 FROM drafts d
        WHERE d.kind = 'stickers' AND d.body IS NOT NULL
          AND d.user_id IN (SELECT user_id FROM vault_members WHERE vault_id = attachments.vault_id)
          AND instr(d.body, attachments.id) > 0
      )`;
    for (const [vaultId, attSet] of candidatesByVault) {
      const attJson = JSON.stringify([...attSet]);
      const eligibleCond = `attachments.vault_id = ?1
        AND attachments.sealed = 0
        AND EXISTS (SELECT 1 FROM vaults v WHERE v.id = attachments.vault_id AND v.encryption IS NULL)
        AND attachments.id IN (SELECT value FROM json_each(?2))
        AND ${unreferencedAttachSql}`;
      stmts.push(
        db
          .prepare(
            `INSERT OR IGNORE INTO drive_deletions (owner_id, drive_file_id, queued_at, erase)
             SELECT attachments.owner_id, attachments.drive_file_id, ?3, 1
             FROM attachments
             JOIN vaults v ON v.id = attachments.vault_id
             WHERE attachments.drive_file_id != ''
               AND attachments.owner_id = v.owner_id
               AND ${eligibleCond}`,
          )
          .bind(vaultId, attJson, now),
        db.prepare(`DELETE FROM attachments WHERE ${eligibleCond}`).bind(vaultId, attJson),
        db
          .prepare(
            PHOTOS_CHANGED(
              'vision',
              `SELECT pv.vault_id FROM photo_vision pv
               WHERE pv.vault_id = ?1
                 AND pv.photo_id IN (SELECT value FROM json_each(?2))
                 AND NOT EXISTS (SELECT 1 FROM attachments a WHERE a.id = pv.photo_id)`,
            ),
          )
          .bind(vaultId, attJson),
        db
          .prepare(
            `DELETE FROM photo_vision
             WHERE vault_id = ?1
               AND photo_id IN (SELECT value FROM json_each(?2))
               AND NOT EXISTS (SELECT 1 FROM attachments a WHERE a.id = photo_vision.photo_id)`,
          )
          .bind(vaultId, attJson),
        db
          .prepare(
            PHOTOS_CHANGED(
              'places',
              `SELECT pp.vault_id FROM photo_places pp
               WHERE pp.vault_id = ?1
                 AND pp.photo_id IN (SELECT value FROM json_each(?2))
                 AND NOT EXISTS (SELECT 1 FROM attachments a WHERE a.id = pp.photo_id)`,
            ),
          )
          .bind(vaultId, attJson),
        db
          .prepare(
            `DELETE FROM photo_places
             WHERE vault_id = ?1
               AND photo_id IN (SELECT value FROM json_each(?2))
               AND NOT EXISTS (SELECT 1 FROM attachments a WHERE a.id = photo_places.photo_id)`,
          )
          .bind(vaultId, attJson),
      );
    }
  }

  await db.batch(stmts);
  const vaults = [...new Set(entries.map(([, v]) => v.vaultId))];
  await notifyVaultMembers(db, vaults).catch(() => undefined);
  if (shareRecipients.size > 0) await wakeUsers(db, shareRecipients).catch(() => undefined);
  return { deleted: entries.length, more: direct.length === PRUNE_BATCH || entries.length >= PRUNE_BATCH };
}

/**
 * Soft-deletes disappearing entries (and space auto-delete entries) whose `expires_at <= now`, scrubbing their
 * stored payloads (`'{}'`), advancing `seq` so every connected device drops them on next sync, and cleaning up
 * related metadata (`card_view_once`, `card_translations`, `entry_reminders`, `feed_card_ai`, unshared attachments,
 * `photo_vision`, `photo_places`, comment drafts, comments, and shares).
 */
export async function pruneExpiredDisappearingCards(
  db: Database,
  now: number,
  opts: { includeTrashed?: boolean; includeLegacyAutoDelete?: boolean } = {},
): Promise<number> {
  const includeTrashed = opts.includeTrashed ?? true;
  const includeLegacyAutoDelete = opts.includeLegacyAutoDelete ?? true;
  let total = 0;
  for (let i = 0; i < MAX_BATCHES_PER_RUN; i++) {
    const { deleted, more } = await pruneOneBatch(db, now, includeTrashed, includeLegacyAutoDelete);
    total += deleted;
    if (!more) break;
  }
  return total;
}
