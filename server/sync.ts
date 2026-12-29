import { heldBy } from '../src/domain/attachments';
import { effectiveExpiresAt, isVaultAdmin, parseVaultChatSettings, type VaultChatSettings, type VaultRole } from '../src/domain/chatSettings';
import { cardPages, fileAttachments, photoIds } from '../src/domain/content';
import { isConflictCopy } from '../src/domain/conflictCopy';
import { DAY } from '../src/domain/dates';
import { parsePayload } from '../src/domain/payload';
import type { Card, CardRecord } from '../src/domain/types';
import { MAX_PAYLOAD_BYTES, PULL_LIMIT, PUSH_LIMIT, type PullResponse, type PushResult } from '../src/sync/protocol';
import { EDITABLE_SHARE, EDITABLE_VAULTS, ROLE_SQL, SHARED_WITH } from './access';
import type { Hono } from 'hono';
import { jsonColumn, type AppEnv, type Database, type Statement } from './db';
import { PHOTOS_CHANGED } from './photoVersions';
import { unshare } from './shares';
import { deviceOf, recordVersions, type Device, type Written } from './versions';
import { syncReminders } from './reminders';
import { notifyVaultMembers } from './live';
import { notifyNewMessages } from './chatNotify';
import { autoTranslateIncomingCards, translateSigningSecret, type IncomingTranslation } from './translate';
import { fromReportsSpace } from './reportsSpace';
import type { SendPush } from './webpush';

interface CardRow extends Omit<CardRecord, 'deleted' | 'silent'> {
  deleted: number;
  expires_at?: number | null;
}

const toRecord = (row: CardRow): CardRecord => ({
  id: row.id,
  vault_id: row.vault_id,
  updated_at: row.updated_at,
  deleted: !!row.deleted,
  seq: row.seq,
  payload: row.payload,
  ...(row.expires_at != null ? { expires_at: row.expires_at } : {}),
});

/** Cards among `ids` shared with the user for editing. */
async function editableShares(db: Database, userId: string, ids: string[]): Promise<Set<string>> {
  const { results } = await db
    .prepare(`SELECT s.card_id FROM card_shares s WHERE s.card_id IN (${ids.map(() => '?').join(',')}) AND ${EDITABLE_SHARE}`)
    .bind(...ids, userId, userId)
    .all<{ card_id: string }>();
  return new Set(results.map((r) => r.card_id));
}

/**
 * Non-member single-card `edit` collaborators may edit text/checklist content, but must never inject
 * `expiresAt`/`viewOnce`, alter `createdAt` or space-level expiry eligibility (which would wipe `card_versions`
 * or force-expire the owner's card), or introduce new attachment IDs from the home vault that were not already held by the card.
 */
function externalShareEditBlocked(
  record: CardRecord,
  current: CardRecord,
  chat: VaultChatSettings | null | undefined,
): boolean {
  if (record.expires_at != null && record.expires_at !== (current.expires_at ?? null)) return true;
  if (record.payload.startsWith('e1:') || current.payload.startsWith('e1:')) return false;
  try {
    const nextP = parsePayload(record.payload);
    const prevP = parsePayload(current.payload);
    if (nextP.viewOnce && !prevP.viewOnce) return true;
    if (nextP.createdAt !== prevP.createdAt) return true;
    const nextExp = typeof nextP.expiresAt === 'number' && nextP.expiresAt > 0 ? nextP.expiresAt : null;
    const prevExp = typeof prevP.expiresAt === 'number' && prevP.expiresAt > 0 ? prevP.expiresAt : null;
    if (nextExp !== null && nextExp !== prevExp) return true;
    const nextEff = effectiveExpiresAt(nextP, chat);
    const prevEff = effectiveExpiresAt(prevP, chat);
    if (nextEff !== prevEff) return true;
    const prevHeld = new Set(
      heldBy({ ...prevP, id: current.id, vaultId: current.vault_id, updatedAt: current.updated_at, deleted: false, seq: 0 } as Card).map((h) => h.id),
    );
    const nextHeld = heldBy({ ...nextP, id: record.id, vaultId: record.vault_id, updatedAt: record.updated_at, deleted: false, seq: 0 } as Card);
    return nextHeld.some((h) => !prevHeld.has(h.id));
  } catch {
    return true;
  }
}

/**
 * A member who can edit both the old and new vault may write anything. Someone a card was
 * shared with for editing may change its content, but not move it, trash it, or create it.
 */
function mayWrite(
  record: CardRecord,
  current: CardRecord | undefined,
  writable: Set<string>,
  editable: Set<string>,
  chat: VaultChatSettings | null | undefined,
): boolean {
  if (writable.has(record.vault_id) && (!current || writable.has(current.vault_id))) return true;
  if (!current || !editable.has(record.id) || record.vault_id !== current.vault_id || record.deleted !== current.deleted) return false;
  return !externalShareEditBlocked(record, current, chat);
}

async function writableVaults(db: Database, userId: string): Promise<Set<string>> {
  const { results } = await db
    .prepare(EDITABLE_VAULTS)
    .bind(userId)
    .all<{ vault_id: string }>();
  return new Set(results.map((r) => r.vault_id));
}

interface Write {
  record: CardRecord;
  /** The seq this write expects to replace, or null for a new card. */
  expected: number | null;
  /** Server-visible expiry timestamp (epoch ms) for disappearing / auto-delete entries, or null. */
  expiresAt: number | null;
  /** Whether the sender requested "Send without sound". */
  silent: boolean;
  result: (seq: number) => PushResult;
}

/** How far ahead of the server's clock a device's may be: a day covers time zones set wrong and clocks drifting. */
const MAX_CLOCK_AHEAD = DAY;
/** Entries written this close together in one push were saved at once, so slow mode lets them through together. */
const SAME_SAVE_MS = 2_000;

/** The photos and videos a plaintext card holds; none for an encrypted one. */
function mediaIdsIn(payload: string): string[] {
  if (payload.startsWith('e1:')) return [];
  try {
    const p = parsePayload(payload);
    return [...new Set([p.content, ...cardPages(p)].flatMap((doc) => [...photoIds(doc), ...fileAttachments(doc).map((f) => f.id)]))];
  } catch {
    return [];
  }
}

/**
 * The photos and files a card's write means can't be left in Drive's trash once they're deleted: those of a view-once or
 * disappearing entry, and the readable ones of an entry now encrypted, whose sealed copies take their place.
 */
function mustErase(record: CardRecord, expiresAt: number | null, before: string | undefined): string[] {
  const sealed = record.payload.startsWith('e1:');
  const readable = sealed ? before : record.payload;
  if (!readable || readable.startsWith('e1:') || (!sealed && expiresAt === null && !/"(viewOnce|expiresAt)"/.test(readable))) return [];
  try {
    const p = parsePayload(readable);
    if (!sealed && expiresAt === null && !p.viewOnce && !p.expiresAt) return [];
    return heldBy({ ...p, id: record.id, vaultId: record.vault_id, updatedAt: record.updated_at, deleted: record.deleted, seq: 0 } as Card).map((h) => h.id);
  } catch {
    return [];
  }
}

/** Preserves existing ephemeral flags (`expiresAt` and `viewOnce: true`) in plaintext JSON so editors cannot strip or extend them. */
function enforceMonotonicEphemeralFlags(nextPayload: string, prevPayload: string | undefined): string {
  if (!prevPayload || prevPayload.startsWith('e1:') || nextPayload.startsWith('e1:')) return nextPayload;
  try {
    const prev = JSON.parse(prevPayload) as { expiresAt?: unknown; viewOnce?: unknown };
    const prevExp = typeof prev?.expiresAt === 'number' && Number.isFinite(prev.expiresAt) && prev.expiresAt > 0 ? prev.expiresAt : null;
    const prevViewOnce = prev?.viewOnce === true;
    if (prevExp === null && !prevViewOnce) return nextPayload;
    const next = JSON.parse(nextPayload) as Record<string, unknown>;
    if (!next || typeof next !== 'object' || Array.isArray(next)) return nextPayload;
    let changed = false;
    if (prevExp !== null) {
      const nextExp = next.expiresAt;
      if (typeof nextExp !== 'number' || !Number.isFinite(nextExp) || nextExp <= 0 || nextExp > prevExp) {
        next.expiresAt = prevExp;
        changed = true;
      }
    }
    if (prevViewOnce && next.viewOnce !== true) {
      next.viewOnce = true;
      changed = true;
    }
    if (changed) return JSON.stringify(next);
  } catch {
    // Ignore non-JSON payloads.
  }
  return nextPayload;
}

/** A plaintext card's payload with its pin set to `pinnedAt` (taken off for null). */
function withPin(payload: string, pinnedAt: number | null): string {
  try {
    const p = JSON.parse(payload) as Record<string, unknown>;
    if (pinnedAt === null) delete p.pinnedAt;
    else p.pinnedAt = pinnedAt;
    return JSON.stringify(p);
  } catch {
    return payload;
  }
}

/**
 * Applies a batch of records. Decisions are made from a read, and each write only lands
 * if the card hasn't changed since. A write that lost that race comes back as `retry`.
 */
/** For the cards' history, `via` names the AI app making the change (null for the person's own devices) and `device` the device, if it said. */
export async function pushRecords(
  db: Database,
  userId: string,
  records: CardRecord[],
  now: number,
  via: string | null = null,
  device: Device | null = null,
  onWritten?: (written: Written[]) => Promise<void>,
  strictSeq = false,
): Promise<PushResult[]> {
  const writable = await writableVaults(db, userId);
  const editable = await editableShares(db, userId, records.map((r) => r.id));
  const { results: rows } = await db
    .prepare(`SELECT id, vault_id, updated_at, deleted, seq, payload, expires_at FROM cards WHERE id IN (SELECT value FROM json_each(?))`)
    .bind(JSON.stringify(records.map((r) => r.id)))
    .all<CardRow>();
  const existing = new Map(rows.map((r) => [r.id, toRecord(r)]));
  // Load metadata for both target vaults and source vaults (for cross-space moves).
  const involvedVaults = [...new Set([...records.map((r) => r.vault_id), ...rows.map((r) => r.vault_id)])];
  const { results: vaultRows } = await db
    .prepare(
      `SELECT v.id, v.encryption, v.lock, v.cloud_translate, v.photo_ocr, v.chat_settings, ${ROLE_SQL('m')} AS role, m.last_posted_at
       FROM vaults v LEFT JOIN vault_members m ON m.vault_id = v.id AND m.user_id = ?
       WHERE v.id IN (SELECT value FROM json_each(?))`,
    )
    .bind(userId, JSON.stringify(involvedVaults))
    .all<{ id: string; encryption: string | null; lock: string; cloud_translate: number; photo_ocr: number; chat_settings: string | null; role: VaultRole | null; last_posted_at: number | null }>();
  const encrypted = new Set(vaultRows.filter((v) => !!v.encryption).map((v) => v.id));
  const noTranslate = new Set(vaultRows.filter((v) => !!v.encryption || v.cloud_translate === 0).map((v) => v.id));
  const noPhotoOcr = new Set(vaultRows.filter((v) => !!v.encryption || v.photo_ocr === 0).map((v) => v.id));
  const vaultMeta = new Map<string, { isAdmin: boolean; chat: VaultChatSettings | null; lastPostedAt: number | null }>();
  const sharesPlaces = new Set<string>();
  for (const v of vaultRows) {
    // Not a member (a card shared in) is no admin of it.
    const chat = jsonColumn(v.chat_settings, parseVaultChatSettings);
    vaultMeta.set(v.id, { isAdmin: !!v.role && isVaultAdmin(v.role), chat, lastPostedAt: v.last_posted_at });
    if (!v.encryption && chat?.sharePlaces) sharesPlaces.add(v.id);
  }

  const resolveExpiry = (record: CardRecord, chat: VaultChatSettings | null | undefined): number | null => {
    const prevExp = existing.get(record.id)?.expires_at ?? null;
    if (record.deleted) {
      // Preserve existing expiry on soft-delete so trashing a disappearing card never clears its purge timer.
      if (prevExp !== null && prevExp > 0) return prevExp;
      if (!record.payload.startsWith('e1:')) {
        try {
          const exp = effectiveExpiresAt(parsePayload(record.payload), chat);
          if (exp !== null) return Math.floor(exp);
        } catch {
          // Scrubbed '{}' or unparseable payload.
        }
      }
      return null;
    }
    const clientExp =
      typeof record.expires_at === 'number' && Number.isFinite(record.expires_at) && record.expires_at > 0
        ? Math.floor(record.expires_at)
        : null;
    const deadlines: number[] = [];
    if (prevExp !== null && prevExp > 0) deadlines.push(prevExp);
    if (clientExp !== null) deadlines.push(clientExp);
    if (!record.payload.startsWith('e1:')) {
      try {
        const p = parsePayload(record.payload);
        const exp = effectiveExpiresAt(p, chat);
        if (exp !== null) deadlines.push(Math.floor(exp));
      } catch {
        // Ignore unparseable payloads.
      }
    } else if (chat?.autoDeleteSeconds && chat.autoDeleteSeconds > 0) {
      deadlines.push(record.updated_at + chat.autoDeleteSeconds * 1000);
    }
    return deadlines.length ? Math.min(...deadlines) : null;
  };

  const pinnedOf = (payload: string): number | null => {
    if (payload.startsWith('e1:')) return null;
    try {
      const p = JSON.parse(payload) as { pinnedAt?: unknown };
      return typeof p.pinnedAt === 'number' ? p.pinnedAt : null;
    } catch {
      return null;
    }
  };

  const isValidJsonPayload = (payload: string): boolean => {
    try {
      JSON.parse(payload);
      return true;
    } catch {
      return false;
    }
  };

  // A message, as slow mode counts them: an entry or todo, not a tag, a stack, a template or a conflict copy. An
  // encrypted card can't be told apart, so it counts.
  const isPost = (payload: string): boolean => {
    if (payload.startsWith('e1:')) return true;
    try {
      const p = JSON.parse(payload) as { type?: unknown; stack?: unknown; template?: unknown; title?: unknown };
      return (p.type === 'note' || p.type === 'todo') && !Array.isArray(p.stack) && !p.template && !isConflictCopy(p);
    } catch {
      return false;
    }
  };

  const results = new Map<string, PushResult>();
  const writes: Write[] = [];
  // When this push's first message in each slow-mode vault was written: entries saved with it at once (a paste made
  // into several) go too, as one save.
  const slowPosted = new Map<string, number>();
  const posts = new Set<string>();
  for (const raw of records) {
    const { id } = raw;
    const current = existing.get(id);
    const meta = vaultMeta.get(raw.vault_id);
    const slowSec = !meta?.isAdmin ? (meta?.chat?.slowModeSeconds ?? 0) : 0;
    // Moving a card into a slow-mode space or restoring it from Trash counts as a new post too.
    const post = (!current || current.vault_id !== raw.vault_id || current.deleted) && !raw.deleted && isPost(raw.payload);
    const sameSave = slowPosted.has(raw.vault_id) && Math.abs(raw.updated_at - slowPosted.get(raw.vault_id)!) <= SAME_SAVE_MS;
    const slowBlocked =
      post &&
      slowSec > 0 &&
      !sameSave &&
      (slowPosted.has(raw.vault_id) || (meta?.lastPostedAt != null && now - meta.lastPostedAt < slowSec * 1000));
    // Only admins may pin: a member's edit (or move from another space) that pins or unpins is refused. One made from
    // an older copy in the same space may differ only because an admin pinned it meanwhile, so it keeps the server's pin.
    const pinLocked = !meta?.isAdmin && !!meta?.chat?.onlyAdminsPin && !encrypted.has(raw.vault_id);
    const sameVault = !!current && current.vault_id === raw.vault_id;
    const serverPin = sameVault ? pinnedOf(current.payload) : null;
    const pinAdjusted =
      pinLocked && sameVault && current.seq !== raw.seq && pinnedOf(raw.payload) !== serverPin
        ? { ...raw, payload: withPin(raw.payload, serverPin) }
        : raw;
    const record =
      current && pinAdjusted.payload !== '{}'
        ? { ...pinAdjusted, payload: enforceMonotonicEphemeralFlags(pinAdjusted.payload, current.payload) }
        : pinAdjusted;
    const pinBlocked = pinLocked && pinnedOf(record.payload) !== serverPin;

    const notePost = () => {
      if (!post) return;
      posts.add(id);
      if (slowSec > 0 && !slowPosted.has(record.vault_id)) slowPosted.set(record.vault_id, record.updated_at);
    };

    if (new TextEncoder().encode(record.payload).length > MAX_PAYLOAD_BYTES) {
      results.set(id, { id, status: 'too_large' });
    } else if (record.updated_at > now + MAX_CLOCK_AHEAD) {
      // The newer edit wins a conflict, so a device whose clock is far ahead would win every one for years.
      results.set(id, { id, status: 'bad_clock' });
    } else if (encrypted.has(record.vault_id) && !record.payload.startsWith('e1:')) {
      // An encrypted vault only takes ciphertext, so a device that missed the change can't write plaintext into it.
      results.set(id, { id, status: 'forbidden' });
    } else if (!encrypted.has(record.vault_id) && record.payload.startsWith('e1:')) {
      // A non-encrypted vault refuses ciphertext so an offline device can't overwrite decrypted cards with unreadable e1: blobs.
      // Return the server's decrypted copy when readable so a device without the old key converges instead of looping forever.
      results.set(id, { id, status: 'forbidden', ...(current ? { server: current } : {}) });
    } else if (!encrypted.has(record.vault_id) && record.payload.startsWith('{') && !isValidJsonPayload(record.payload)) {
      // Reject malformed JSON object strings on unencrypted vaults so SQL JSON indexes/extracts never see corrupt objects.
      results.set(id, { id, status: 'forbidden', ...(current ? { server: current } : {}) });
    } else if (!mayWrite(record, current, writable, editable, meta?.chat) || slowBlocked || pinBlocked) {
      // Its version goes back with the refusal, when this account can still read it, so the device can take it.
      results.set(id, { id, status: 'forbidden', ...(current ? { server: current } : {}) });
    } else if (!current) {
      notePost();
      writes.push({ record, expected: null, expiresAt: resolveExpiry(record, meta?.chat), silent: !!record.silent, result: (seq) => ({ id, status: 'ok', seq }) });
    } else if (current.seq === record.seq) {
      notePost();
      writes.push({ record, expected: current.seq, expiresAt: resolveExpiry(record, meta?.chat), silent: !!record.silent, result: (seq) => ({ id, status: 'ok', seq }) });
    } else if (!strictSeq && record.updated_at > current.updated_at) {
      notePost();
      writes.push({ record, expected: current.seq, expiresAt: resolveExpiry(record, meta?.chat), silent: !!record.silent, result: (seq) => ({ id, status: 'conflict_client_won', seq, loser: current }) });
    } else {
      results.set(id, { id, status: 'conflict_server_won', server: current });
    }
  }

  // Only what this account can read goes back with a refusal.
  const refusedWith = [...results.values()].filter((r) => r.status === 'forbidden' && r.server);
  if (refusedWith.length) {
    const ids = refusedWith.map((r) => r.id);
    const { results: readable } = await db
      .prepare(
        `SELECT c.id FROM cards c WHERE c.id IN (${ids.map(() => '?').join(',')})
           AND (c.vault_id IN (SELECT vault_id FROM vault_access WHERE user_id = ?) OR c.id IN (SELECT s.card_id FROM card_shares s WHERE ${SHARED_WITH}))`,
      )
      .bind(...ids, userId, userId, userId)
      .all<{ id: string }>();
    const can = new Set(readable.map((r) => r.id));
    for (const r of refusedWith) if (!can.has(r.id)) results.set(r.id, { id: r.id, status: 'forbidden' });
  }

  if (writes.length) {
    const statements: Statement[] = [db.prepare(`UPDATE seq_counter SET value = value + ? WHERE id = 1`).bind(writes.length)];
    writes.forEach(({ record: r, expected, expiresAt }, i) => {
      const offset = writes.length - 1 - i;
      const seq = `(SELECT value FROM seq_counter WHERE id = 1) - ${offset}`;
      statements.push(
        expected === null
          ? db
              .prepare(
                `INSERT INTO cards (id, vault_id, updated_at, deleted, seq, payload, expires_at)
                 SELECT ?, ?, ?, ?, ${seq}, ?, ? WHERE EXISTS (SELECT 1 FROM vaults WHERE id = ?)
                 ON CONFLICT(id) DO NOTHING RETURNING seq`,
              )
              .bind(r.id, r.vault_id, r.updated_at, r.deleted ? 1 : 0, r.payload, expiresAt, r.vault_id)
          : db
              .prepare(
                `UPDATE cards SET vault_id = ?, updated_at = ?, deleted = ?, seq = ${seq}, payload = ?, expires_at = ?
                 WHERE id = ? AND seq = ? AND EXISTS (SELECT 1 FROM vaults WHERE id = ?) RETURNING seq`,
              )
              .bind(r.vault_id, r.updated_at, r.deleted ? 1 : 0, r.payload, expiresAt, r.id, expected, r.vault_id),
      );
    });
    // What's to be erased from Drive when it goes, not kept in Drive's trash (`mustErase`): its entry is gone by then, so
    // it's marked now, or as it's uploaded if that's later (`photos.ts`).
    const erase = [...new Set(writes.flatMap(({ record, expiresAt }) => mustErase(record, expiresAt, existing.get(record.id)?.payload)))];
    if (erase.length) {
      statements.push(
        db.prepare(`UPDATE attachments SET erase = 1 WHERE id IN (SELECT value FROM json_each(?)) AND erase = 0 AND vault_id IN (${EDITABLE_VAULTS})`).bind(JSON.stringify(erase), userId),
      );
    }
    // Scrub any pre-indexed photo_vision rows if a plaintext view-once card is pushed (defense against client upload-before-push race).
    writes.forEach(({ record: r }, i) => {
      if (r.deleted || r.payload.startsWith('e1:')) return;
      let isViewOnce = false;
      try {
        isViewOnce = !!parsePayload(r.payload).viewOnce;
      } catch {
        return;
      }
      if (!isViewOnce) return;
      const attIds = mediaIdsIn(r.payload);
      if (!attIds.length) return;
      const seq = `(SELECT value FROM seq_counter WHERE id = 1) - ${writes.length - 1 - i}`;
      const attJson = JSON.stringify(attIds);
      statements.push(
        db
          .prepare(
            PHOTOS_CHANGED(
              'vision',
              `SELECT vault_id FROM photo_vision WHERE vault_id = ? AND photo_id IN (SELECT value FROM json_each(?)) AND EXISTS (SELECT 1 FROM cards WHERE id = ? AND seq = ${seq})`,
            ),
          )
          .bind(r.vault_id, attJson, r.id),
        db
          .prepare(
            `DELETE FROM photo_vision WHERE vault_id = ? AND photo_id IN (SELECT value FROM json_each(?)) AND EXISTS (SELECT 1 FROM cards WHERE id = ? AND seq = ${seq})`,
          )
          .bind(r.vault_id, attJson, r.id),
        db
          .prepare(
            PHOTOS_CHANGED(
              'places',
              `SELECT vault_id FROM photo_places WHERE vault_id = ? AND EXISTS (SELECT 1 FROM cards WHERE id = ? AND seq = ${seq})`,
            ),
          )
          .bind(r.vault_id, r.id),
      );
    });
    // Soft-deleted cards purge any server-stored AI feed enrichments & view-once/ephemeral state immediately.
    writes.forEach(({ record: r }, i) => {
      if (!r.deleted) return;
      const seq = `(SELECT value FROM seq_counter WHERE id = 1) - ${writes.length - 1 - i}`;
      const wasEphemeral = !!existing.get(r.id)?.expires_at || (!r.payload.startsWith('e1:') && (() => { try { const p = parsePayload(r.payload); return !!(p.viewOnce || p.expiresAt); } catch { return false; } })());
      statements.push(
        db
          .prepare(`DELETE FROM card_view_once WHERE card_id = ? AND EXISTS (SELECT 1 FROM cards WHERE id = ? AND seq = ${seq})`)
          .bind(r.id, r.id),
        ...(wasEphemeral
          ? [
              db.prepare(`DELETE FROM card_versions WHERE card_id = ? AND EXISTS (SELECT 1 FROM cards WHERE id = ? AND seq = ${seq})`).bind(r.id, r.id),
              db.prepare(`DELETE FROM card_translations WHERE card_id = ? AND EXISTS (SELECT 1 FROM cards WHERE id = ? AND seq = ${seq})`).bind(r.id, r.id),
            ]
          : []),
        db
          .prepare(`DELETE FROM feed_card_ai WHERE card_id = ? AND EXISTS (SELECT 1 FROM cards WHERE id = ? AND seq = ${seq})`)
          .bind(r.id, r.id),
        db
          .prepare(
            `DELETE FROM feed_briefings
             WHERE user_id IN (SELECT user_id FROM vault_members WHERE vault_id = ? UNION SELECT owner_id FROM vaults WHERE id = ?)
               AND EXISTS (SELECT 1 FROM cards WHERE id = ? AND seq = ${seq} AND CASE WHEN substr(payload, 1, 1) = '{' AND json_valid(payload) THEN json_type(payload, '$.feed') = 'object' ELSE 0 END)`,
          )
          .bind(r.vault_id, r.vault_id, r.id),
      );
    });
    const photosMoved = new Set<string>();
    // A card that leaves a vault is noted, so the vault's other members hear that it went. Only if its write landed.
    writes.forEach(({ record: r }, i) => {
      const from = existing.get(r.id)?.vault_id;
      if (!from || from === r.vault_id) return;
      const seq = `(SELECT value FROM seq_counter WHERE id = 1) - ${writes.length - 1 - i}`;
      statements.push(
        db.prepare(`INSERT INTO card_moves (card_id, vault_id, seq) SELECT id, ?, seq FROM cards WHERE id = ? AND seq = ${seq}`).bind(from, r.id),
        // Keep `comments.vault_id` synced with the destination vault so `openCommentCounts` stays accurate via `comments_vault_open`.
        db
          .prepare(`UPDATE comments SET vault_id = ? WHERE card_id = ? AND EXISTS (SELECT 1 FROM cards WHERE id = ? AND seq = ${seq})`)
          .bind(r.vault_id, r.id, r.id),
        // Drop pending entry reminders bound to the old space so former members never receive notifications after a card moves.
        db
          .prepare(`DELETE FROM entry_reminders WHERE card_id = ? AND vault_id = ? AND sent_at IS NULL AND EXISTS (SELECT 1 FROM cards WHERE id = ? AND seq = ${seq})`)
          .bind(r.id, from, r.id),
        // Keep `card_view_once.vault_id` synced with the destination vault (or purge when moving into an encrypted vault).
        encrypted.has(r.vault_id)
          ? db.prepare(`DELETE FROM card_view_once WHERE card_id = ? AND EXISTS (SELECT 1 FROM cards WHERE id = ? AND seq = ${seq})`).bind(r.id, r.id)
          : db.prepare(`UPDATE card_view_once SET vault_id = ? WHERE card_id = ? AND EXISTS (SELECT 1 FROM cards WHERE id = ? AND seq = ${seq})`).bind(r.vault_id, r.id, r.id),
      );
      // Moved into an encrypted vault, a card stops being shared, drops server translations, and purges plaintext version history.
      if (encrypted.has(r.vault_id)) {
        statements.push(...unshare(db, `SELECT id FROM cards WHERE id = ? AND seq = ${seq}`, r.id));
        statements.push(
          db
            .prepare(`DELETE FROM card_versions WHERE card_id = ? AND NOT (payload GLOB 'e1:*') AND EXISTS (SELECT 1 FROM cards WHERE id = ? AND seq = ${seq})`)
            .bind(r.id, r.id),
          db
            .prepare(`DELETE FROM feed_feedback WHERE card_id = ? AND EXISTS (SELECT 1 FROM cards WHERE id = ? AND seq = ${seq})`)
            .bind(r.id, r.id),
        );
      } else {
        // Drop orphaned votes/bookmarks belonging to users who cannot access the destination space.
        statements.push(
          db
            .prepare(
              `DELETE FROM feed_feedback
               WHERE card_id = ?
                 AND user_id NOT IN (SELECT user_id FROM vault_access WHERE vault_id = ?)
                 AND EXISTS (SELECT 1 FROM cards WHERE id = ? AND seq = ${seq})`,
            )
            .bind(r.id, r.vault_id, r.id),
        );
      }
      if (noTranslate.has(r.vault_id)) {
        statements.push(
          db.prepare(`DELETE FROM card_translations WHERE card_id = ? AND EXISTS (SELECT 1 FROM cards WHERE id = ? AND seq = ${seq})`).bind(r.id, r.id),
          db.prepare(`DELETE FROM feed_card_ai WHERE card_id = ? AND EXISTS (SELECT 1 FROM cards WHERE id = ? AND seq = ${seq})`).bind(r.id, r.id),
        );
      } else if (!encrypted.has(r.vault_id)) {
        // Keep `feed_card_ai.vault_id` synced with the destination vault so future encryption/deletion cascades accurately.
        statements.push(
          db
            .prepare(`UPDATE feed_card_ai SET vault_id = ? WHERE card_id = ? AND EXISTS (SELECT 1 FROM cards WHERE id = ? AND seq = ${seq})`)
            .bind(r.vault_id, r.id, r.id),
        );
      }
      // Purge briefings for the source space when a feed card moves out (e.g. into a private, hidden, or encrypted space).
      statements.push(
        db
          .prepare(
            `DELETE FROM feed_briefings
             WHERE user_id IN (SELECT user_id FROM vault_members WHERE vault_id = ? UNION SELECT owner_id FROM vaults WHERE id = ?)
               AND EXISTS (SELECT 1 FROM cards WHERE id = ? AND seq = ${seq} AND CASE WHEN substr(payload, 1, 1) = '{' AND json_valid(payload) THEN json_type(payload, '$.feed') = 'object' ELSE 1 END)`,
          )
          .bind(from, from, r.id),
      );
      // What AI read in its photos goes with it, so the vault it left no longer sees it; into one with photo OCR off, it's deleted.
      // Also re-home unshared attachments and photo_places so old members don't retain access or delete moved media.
      const media = mediaIdsIn(existing.get(r.id)!.payload);
      if (!media.length) return;
      photosMoved.add(from).add(r.vault_id);
      const unshared = (col: string) =>
        `NOT EXISTS (SELECT 1 FROM cards c2 WHERE c2.vault_id = ? AND c2.id != ? AND c2.deleted = 0 AND instr(c2.payload, ${col}) > 0)`;
      const these = `photo_id IN (SELECT value FROM json_each(?)) AND vault_id = ? AND ${unshared('photo_id')} AND EXISTS (SELECT 1 FROM cards WHERE id = ? AND seq = ${seq})`;
      // Never carry another user's private photo_places out of a non-sharePlaces space (blocks exfiltration by moving into a sharePlaces space).
      const placeStatements = encrypted.has(r.vault_id)
        ? [db.prepare(`DELETE FROM photo_places WHERE ${these}`).bind(JSON.stringify(media), from, from, r.id, r.id)]
        : sharesPlaces.has(from)
          ? [db.prepare(`UPDATE photo_places SET vault_id = ? WHERE ${these}`).bind(r.vault_id, JSON.stringify(media), from, from, r.id, r.id)]
          : [
              db.prepare(`UPDATE photo_places SET vault_id = ? WHERE ${these} AND user_id = ?`).bind(r.vault_id, JSON.stringify(media), from, from, r.id, r.id, userId),
              db.prepare(`DELETE FROM photo_places WHERE ${these} AND user_id != ?`).bind(JSON.stringify(media), from, from, r.id, r.id, userId),
            ];
      // Never move another user's location-bearing attachments (videos or originals) out of a non-sharePlaces space,
      // which would otherwise bypass GPS stripping when moved into a sharePlaces:true space.
      const attachStmt = sharesPlaces.has(from)
        ? db
            .prepare(
              `UPDATE attachments SET vault_id = ? WHERE id IN (SELECT value FROM json_each(?)) AND vault_id = ? AND ${unshared('attachments.id')} AND EXISTS (SELECT 1 FROM cards WHERE id = ? AND seq = ${seq})`,
            )
            .bind(r.vault_id, JSON.stringify(media), from, from, r.id, r.id)
        : db
            .prepare(
              `UPDATE attachments SET vault_id = ?
               WHERE id IN (SELECT value FROM json_each(?)) AND vault_id = ?
                 AND (added_by IS NULL OR added_by = ? OR (mime NOT LIKE 'video/%' AND id NOT LIKE '%-original'))
                 AND ${unshared('attachments.id')}
                 AND EXISTS (SELECT 1 FROM cards WHERE id = ? AND seq = ${seq})`,
            )
            .bind(r.vault_id, JSON.stringify(media), from, userId, from, r.id, r.id);
      statements.push(
        attachStmt,
        ...placeStatements,
        noPhotoOcr.has(r.vault_id)
          ? db.prepare(`DELETE FROM photo_vision WHERE ${these}`).bind(JSON.stringify(media), from, from, r.id, r.id)
          : db.prepare(`UPDATE photo_vision SET vault_id = ?, updated_at = ? WHERE ${these}`).bind(r.vault_id, now, JSON.stringify(media), from, from, r.id, r.id),
      );
    });
    if (photosMoved.size) {
      const movedJson = JSON.stringify([...photosMoved]);
      const existingVaults = `SELECT v.id AS vault_id FROM json_each(?) j JOIN vaults v ON v.id = j.value`;
      statements.push(
        db.prepare(PHOTOS_CHANGED('places', existingVaults)).bind(movedJson),
        db.prepare(PHOTOS_CHANGED('vision', existingVaults)).bind(movedJson),
      );
    }
    const outcomes = await db.batch<{ seq: number }>(statements);
    const written: Written[] = [];
    writes.forEach((write, i) => {
      const row = outcomes[i + 1].results[0];
      const { id } = write.record;
      const result: PushResult = row ? write.result(row.seq) : { id, status: 'retry' };
      results.set(id, result);
      if (row) written.push({ record: write.record, previous: existing.get(id), conflict: result.status === 'conflict_client_won', silent: write.silent });
    });
    // History is a convenience: a failure here must not fail a push that already landed.
    await recordVersions(db, userId, written, via, device).catch((err) => console.error('Could not record versions', err));
    // So are reminders.
    await syncReminders(db, written.map((w) => w.record)).catch((err) => console.error('Could not note reminders', err));
    // Wake any connected live sync streams for the touched vaults (including the previous vault on moves).
    if (written.length) {
      const createdVaults = [...new Set(written.filter((w) => posts.has(w.record.id)).map((w) => w.record.vault_id))];
      if (createdVaults.length) {
        await db
          .batch(
            createdVaults.map((vid) => db.prepare(`UPDATE vault_members SET last_posted_at = ? WHERE vault_id = ? AND user_id = ?`).bind(now, vid, userId)),
          )
          .catch(() => undefined);
      }
      const vaults = written.flatMap((w) => [w.record.vault_id, ...(w.previous?.vault_id ? [w.previous.vault_id] : [])]);
      const cards = written.map((w) => w.record.id);
      await notifyVaultMembers(db, vaults, cards).catch((err) => console.error('Could not notify live streams', err));
      if (onWritten) await onWritten(written).catch((err) => console.error('Could not send chat notifications', err));
    }
  }
  return records.map((r) => results.get(r.id)!);
}

const MAX_PER_VAULT_PULL_BATCH = 40;

export async function pullRecords(db: Database, userId: string, cursor: number): Promise<PullResponse> {
  // Fetch accessible vaults first so per-vault covering-index scans (`cards_vault_seq`) avoid SQLite's
  // MULTI-INDEX OR + TEMP B-TREE full-vault sort (`O(N^2 / 500)` row reads on full/initial resyncs).
  const { results: vaultRows } = await db
    .prepare(`SELECT vault_id, (SELECT value FROM seq_counter WHERE id = 1) AS latest FROM vault_access WHERE user_id = ?`)
    .bind(userId)
    .all<{ vault_id: string; latest: number }>();
  const vaultIds = vaultRows.map((r) => r.vault_id);
  // A cursor past anything handed out is from before the database was put back to an earlier time. Nothing would come
  // after it until the counter caught up, so what's written meanwhile would never arrive: everything is sent again.
  const since = cursor > (vaultRows[0]?.latest ?? cursor) ? 0 : cursor;

  const movesStmt = db
    .prepare(
      `SELECT m.card_id, MAX(m.seq) AS seq FROM card_moves m JOIN cards c ON c.id = m.card_id
       WHERE m.seq > ?
         AND m.vault_id IN (SELECT vault_id FROM vault_access WHERE user_id = ?)
         AND c.vault_id NOT IN (SELECT vault_id FROM vault_access WHERE user_id = ?)
         AND c.id NOT IN (SELECT s.card_id FROM card_shares s WHERE ${SHARED_WITH})
       GROUP BY m.card_id`,
    )
    .bind(since, userId, userId, userId, userId);

  if (vaultIds.length > MAX_PER_VAULT_PULL_BATCH) {
    // Fallback for extreme multi-vault accounts: keep atomic batch snapshot.
    const [cardsRes, movesRes] = await db.batch<CardRow | { card_id: string; seq: number }>([
      db
        .prepare(
          `SELECT c.id, c.vault_id, c.updated_at, c.deleted, c.seq, c.payload, c.expires_at FROM cards c
           WHERE c.seq > ?
             AND (c.vault_id IN (SELECT vault_id FROM vault_access WHERE user_id = ?)
                  OR c.id IN (SELECT s.card_id FROM card_shares s WHERE ${SHARED_WITH}))
           ORDER BY c.seq LIMIT ?`,
        )
        .bind(since, userId, userId, userId, PULL_LIMIT + 1),
      movesStmt,
    ]);
    const results = cardsRes.results as CardRow[];
    const more = results.length > PULL_LIMIT;
    const page = results.slice(0, PULL_LIMIT).map(toRecord);
    const last = page.length ? page[page.length - 1].seq : since;
    const allMoved = movesRes.results as { card_id: string; seq: number }[];
    const moved = more ? allMoved.filter((m) => m.seq <= last) : allMoved;
    return { records: page, gone: moved.map((m) => m.card_id), next: more ? last : moved.reduce((m, r) => Math.max(m, r.seq), last), more };
  }

  // Run all per-vault covering-index seeks, shared-card seek, and `card_moves` in one atomic batch snapshot.
  const sharedStmt = db
    .prepare(
      `SELECT DISTINCT c.id, c.seq FROM card_shares s JOIN cards c ON c.id = s.card_id
       WHERE ${SHARED_WITH} AND c.seq > ?
       ORDER BY c.seq ASC LIMIT ?`,
    )
    .bind(userId, userId, since, PULL_LIMIT + 1);
  const vaultStmts = vaultIds.map((vid) =>
    db
      .prepare(`SELECT id, seq FROM cards WHERE vault_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?`)
      .bind(vid, since, PULL_LIMIT + 1),
  );
  const batchRes = await db.batch<{ id: string; seq: number } | { card_id: string; seq: number }>([
    movesStmt,
    sharedStmt,
    ...vaultStmts,
  ]);
  const allMoved = batchRes[0].results as { card_id: string; seq: number }[];
  const seqById = new Map<string, number>();
  for (let i = 1; i < batchRes.length; i++) {
    for (const row of batchRes[i].results as { id: string; seq: number }[]) {
      const prev = seqById.get(row.id);
      if (prev === undefined || row.seq > prev) seqById.set(row.id, row.seq);
    }
  }
  const sorted = [...seqById.entries()].sort((a, b) => a[1] - b[1]);
  const more = sorted.length > PULL_LIMIT;
  const pageEntries = sorted.slice(0, PULL_LIMIT);
  const batchLast = pageEntries.length ? pageEntries[pageEntries.length - 1][1] : since;
  const moved = more ? allMoved.filter((m) => m.seq <= batchLast) : allMoved;
  if (!pageEntries.length) {
    return { records: [], gone: moved.map((m) => m.card_id), next: moved.reduce((m, r) => Math.max(m, r.seq), since), more: false };
  }
  // Re-verify `vault_access` / `card_shares` on the <=500 PK-matched rows so a concurrent card move into a private
  // space or member removal between step 1 and step 2 can never leak an unauthorized row.
  const { results: fullRows } = await db
    .prepare(
      `SELECT c.id, c.vault_id, c.updated_at, c.deleted, c.seq, c.payload, c.expires_at
       FROM cards c
       WHERE c.id IN (SELECT value FROM json_each(?))
         AND (c.vault_id IN (SELECT vault_id FROM vault_access WHERE user_id = ?)
              OR EXISTS (SELECT 1 FROM card_shares s WHERE s.card_id = c.id AND ${SHARED_WITH}))
       ORDER BY c.seq ASC`,
    )
    .bind(JSON.stringify(pageEntries.map(([id]) => id)), userId, userId, userId)
    .all<CardRow>();
  const page = fullRows.map(toRecord);
  return {
    records: page,
    gone: moved.map((m) => m.card_id),
    next: more ? batchLast : moved.reduce((m, r) => Math.max(m, r.seq), batchLast),
    more,
  };
}

function isRecord(value: unknown): value is CardRecord {
  const r = value as Partial<CardRecord> | null;
  return (
    !!r &&
    typeof r.id === 'string' &&
    r.id.length > 0 &&
    r.id.length <= 200 &&
    typeof r.vault_id === 'string' &&
    Number.isSafeInteger(r.updated_at) &&
    typeof r.deleted === 'boolean' &&
    Number.isSafeInteger(r.seq) &&
    r.seq! >= 0 &&
    typeof r.payload === 'string' &&
    (r.expires_at === undefined || r.expires_at === null || (typeof r.expires_at === 'number' && Number.isFinite(r.expires_at) && r.expires_at > 0)) &&
    (r.silent === undefined || typeof r.silent === 'boolean')
  );
}

/** Sending a device's changes and taking in everyone else's. */
export function syncRoutes(app: Hono<AppEnv>, now: () => number, sendPush?: SendPush) {
  app.post('/sync/push', async (c) => {
    const body = await c.req.json<{ records?: unknown }>().catch(() => null);
    const records = body?.records;
    if (!Array.isArray(records) || !records.every(isRecord) || records.length === 0 || records.length > PUSH_LIMIT) {
      return c.json({ error: 'Invalid records' }, 400);
    }
    if (new Set(records.map((r) => r.id)).size !== records.length) return c.json({ error: 'Duplicate records' }, 400);
    const user = c.get('user');
    const at = now();
    const results = await pushRecords(c.env.DB, user.id, records, at, null, deviceOf(c), async (written) => {
      const work = (async () => {
        const translations = await autoTranslateIncomingCards(
          c.env.DB,
          c.env.AI,
          user.id,
          written,
          at,
          translateSigningSecret(c.env),
        ).catch((err) => {
          console.error('Auto-translate on arrival failed', err);
          return new Map<string, IncomingTranslation>();
        });
        await Promise.all([
          notifyNewMessages(c.env.DB, c.env, user, written, at, sendPush, translations).catch((err) => console.error('Chat push failed', err)),
          fromReportsSpace(c.env.DB, c.env, user, written, at, sendPush).catch((err) => console.error('Could not pass on what the owner did in the Reports space', err)),
        ]);
      })();
      if (sendPush) {
        await work;
      } else {
        try {
          c.executionCtx.waitUntil(work);
        } catch {
          await work;
        }
      }
    });
    return c.json({ results });
  });

  app.get('/sync/pull', async (c) => {
    const since = Number(c.req.query('since') ?? 0);
    if (!Number.isSafeInteger(since) || since < 0) return c.json({ error: 'Invalid cursor' }, 400);
    return c.json(await pullRecords(c.env.DB, c.get('user').id, since));
  });
}
