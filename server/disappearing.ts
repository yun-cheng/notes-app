import { effectiveExpiresAt, parseVaultChatSettings } from '../src/domain/chatSettings';
import { parsePayload } from '../src/domain/payload';
import { jsonColumn, type Database, type Statement } from './db';
import { notifyVaultMembers } from './live';
import { unshare } from './shares';

const PRUNE_BATCH = 200;

/**
 * Soft-deletes disappearing entries (and space auto-delete entries) whose `expires_at <= now`, scrubbing their
 * stored payloads (`'{}'`), advancing `seq` so every connected device drops them on next sync, and cleaning up
 * related metadata (`card_view_once`, `card_translations`, `entry_reminders`, `feed_card_ai`).
 */
export async function pruneExpiredDisappearingCards(db: Database, now: number): Promise<number> {
  // 1. Fast indexed lookup for cards with explicit `expires_at <= now` (covers both plaintext & E2EE).
  const { results: direct } = await db
    .prepare(
      `SELECT id, vault_id FROM cards
       WHERE deleted = 0 AND expires_at IS NOT NULL AND expires_at <= ?
       ORDER BY expires_at ASC LIMIT ?`,
    )
    .bind(now, PRUNE_BATCH)
    .all<{ id: string; vault_id: string }>();

  const toDelete = new Map<string, string>();
  for (const r of direct) toDelete.set(r.id, r.vault_id);

  // 2. Also sweep plaintext vaults with `chat.autoDeleteSeconds` for older cards written before `expires_at` was set.
  if (toDelete.size < PRUNE_BATCH) {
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
            toDelete.set(c.id, v.id);
            if (toDelete.size >= PRUNE_BATCH) break;
          }
        } catch {
          // Ignore malformed payloads.
        }
      }
    }
  }

  if (!toDelete.size) return 0;

  const entries = [...toDelete.entries()];
  const cardIds = entries.map(([id]) => id);
  const idsJson = JSON.stringify(cardIds);
  const inIds = `SELECT value FROM json_each(?)`;
  const stmts: Statement[] = [db.prepare(`UPDATE seq_counter SET value = value + ? WHERE id = 1`).bind(entries.length)];
  entries.forEach(([cardId], i) => {
    const offset = entries.length - 1 - i;
    const seq = `(SELECT value FROM seq_counter WHERE id = 1) - ${offset}`;
    stmts.push(
      db
        .prepare(`UPDATE cards SET deleted = 1, updated_at = MAX(updated_at + 1, ?), seq = ${seq}, payload = '{}', expires_at = NULL WHERE id = ? AND deleted = 0`)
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
    db.prepare(`DELETE FROM comments WHERE card_id IN (${inIds})`).bind(idsJson),
    ...unshare(db, inIds, idsJson),
  );

  await db.batch(stmts);
  const vaults = [...new Set(entries.map(([, vid]) => vid))];
  await notifyVaultMembers(db, vaults, cardIds).catch(() => undefined);
  return entries.length;
}
