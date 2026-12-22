import type { Hono } from 'hono';
import { BACKUP_FORMAT } from '../src/domain/backupFormat';
import { todosToIcs } from '../src/domain/calendarExport';
import { effectiveExpiresAt, parseVaultChatSettings, type VaultChatSettings } from '../src/domain/chatSettings';
import { displayTitle, linkedCardIds } from '../src/domain/content';
import { parsePayload } from '../src/domain/payload';
import type { Card } from '../src/domain/types';
import { hashToken, randomToken } from './auth';
import { jsonColumn, type AppEnv, type Database } from './db';
import { DriveFailed, DriveNotConnected, driveStatus, sendPiece, startUpload, UploadExpired, uploadFile, type GoogleFetch } from './drive';
import { driveConfig, readBoundedBody } from './photos';
import { getVault } from './vaults';

/**
 * Outgoing `.ics` calendar subscription feed (read-only token URL for Apple Calendar / Google Calendar) and
 * automatic Google Drive JSON backup snapshots.
 *
 * Reuses `user_integrations` (`PRIMARY KEY (user_id, provider)`):
 * - `ics_export`: `access_token` = raw bearer token, `refresh_token` = SHA-256 token hash (indexed for public lookup),
 *   `account_label` = optional scoped `vaultId`.
 * - `drive_backup`: `access_token` = Google Drive `fileId`, `account_label` = JSON `{ filename, bytes }`.
 */

const ICS_EXPORT_PROVIDER = 'ics_export';
const DRIVE_BACKUP_PROVIDER = 'drive_backup';
const MAX_DRIVE_BACKUP_BYTES = 20 * 1024 * 1024;
/** Headroom for legacy `{ json, filename }` wrapper overhead when validating Content-Length upfront. */
const LEGACY_ENVELOPE_HEADROOM = 4096;
/** Google Drive caps `uploadType=multipart` at 5 MB; switch to resumable chunks above 4 MiB. */
const DRIVE_MULTIPART_LIMIT = 4 * 1024 * 1024;
const ICS_FEED_CARD_LIMIT = 1500;

function hasBackupHeader(bytes: Uint8Array): boolean {
  const decoder = new TextDecoder();
  const sampleSize = 64 * 1024;
  const head = decoder.decode(bytes.subarray(0, Math.min(bytes.byteLength, sampleSize))).trimStart();
  const tail = decoder.decode(bytes.subarray(Math.max(0, bytes.byteLength - sampleSize))).trimEnd();
  if (!head.startsWith('{') || !tail.endsWith('}')) return false;
  if (head.includes(`"${BACKUP_FORMAT}"`) || tail.includes(`"${BACKUP_FORMAT}"`)) return true;
  // Scan in 1 MiB slices so large backups never inflate Worker heap.
  const sliceSize = 1024 * 1024;
  for (let i = 0; i < bytes.byteLength; i += sliceSize) {
    const chunk = decoder.decode(bytes.subarray(i, Math.min(bytes.byteLength, i + sliceSize + 64)));
    if (chunk.includes(`"${BACKUP_FORMAT}"`)) return true;
  }
  return false;
}

type ParsedBackupPayload =
  | { ok: true; bytes: ArrayBuffer; filename: string }
  | { ok: false; status: 400 | 413; error: string };

function parseDriveBackupPayload(raw: ArrayBuffer, queryFilename: string, nowMs: number): ParsedBackupPayload {
  let ab = raw;
  let requestedFilename = queryFilename;

  if (ab.byteLength <= DRIVE_MULTIPART_LIMIT) {
    const text = new TextDecoder().decode(ab);
    let parsed: { format?: unknown; version?: unknown; json?: unknown; filename?: unknown };
    try {
      parsed = JSON.parse(text) as { format?: unknown; version?: unknown; json?: unknown; filename?: unknown };
    } catch {
      return { ok: false, status: 400, error: 'Backup is not valid JSON.' };
    }
    // Support both direct backup JSON body (preferred) and legacy `{ json, filename }` envelope.
    if (typeof parsed?.json === 'string') {
      if (!parsed.json) return { ok: false, status: 400, error: 'Missing backup data.' };
      if (!requestedFilename && typeof parsed.filename === 'string') requestedFilename = parsed.filename;
      let inner: { format?: unknown; version?: unknown };
      try {
        inner = JSON.parse(parsed.json) as { format?: unknown; version?: unknown };
      } catch {
        return { ok: false, status: 400, error: 'Backup is not valid JSON.' };
      }
      if (inner?.format !== BACKUP_FORMAT || inner?.version !== 1) {
        return { ok: false, status: 400, error: 'Unrecognized backup format.' };
      }
      const encoded = new TextEncoder().encode(parsed.json);
      ab = encoded.buffer.slice(encoded.byteOffset, encoded.byteOffset + encoded.byteLength);
    } else if (parsed?.format !== BACKUP_FORMAT || parsed?.version !== 1) {
      return { ok: false, status: 400, error: 'Unrecognized backup format.' };
    }
  } else {
    // Skip full JSON.parse above 4 MiB to stay well within Cloudflare Workers' 128 MB isolate memory limit.
    if (ab.byteLength > MAX_DRIVE_BACKUP_BYTES) {
      return { ok: false, status: 413, error: 'Backup is larger than 20 MB.' };
    }
    const head = new TextDecoder().decode(new Uint8Array(ab).subarray(0, Math.min(ab.byteLength, 4096))).trimStart();
    if (/^\{\s*"(?:json|filename)"\s*:/.test(head) && !head.includes(`"${BACKUP_FORMAT}"`)) {
      return { ok: false, status: 400, error: 'Large backups must be sent as raw backup JSON.' };
    }
    if (!hasBackupHeader(new Uint8Array(ab))) {
      return { ok: false, status: 400, error: 'Unrecognized backup format.' };
    }
  }

  if (ab.byteLength > MAX_DRIVE_BACKUP_BYTES) {
    return { ok: false, status: 413, error: 'Backup is larger than 20 MB.' };
  }

  const fallbackName = `notes-backup-${new Date(nowMs).toISOString().slice(0, 10)}.json`;
  const rawName = requestedFilename ? requestedFilename.replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 80) : '';
  const stem = rawName.replace(/\.json$/i, '').replace(/^\.+/, '');
  const filename = rawName && rawName.endsWith('.json') && stem.length > 0 ? rawName : fallbackName;
  return { ok: true, bytes: ab, filename };
}

async function uploadBackupToDrive(
  db: AppEnv['Bindings']['DB'],
  cfg: NonNullable<ReturnType<typeof driveConfig>>,
  userId: string,
  filename: string,
  bytes: ArrayBuffer,
  at: number,
): Promise<string> {
  if (bytes.byteLength <= DRIVE_MULTIPART_LIMIT) {
    return uploadFile(db, cfg, userId, { name: filename, mime: 'application/json', bytes }, at);
  }
  const session = await startUpload(db, cfg, userId, { name: filename, mime: 'application/json', size: bytes.byteLength }, at);
  let offset = 0;
  while (offset < bytes.byteLength) {
    const end = Math.min(bytes.byteLength, offset + DRIVE_MULTIPART_LIMIT);
    const progress = await sendPiece(db, cfg, userId, at, session, bytes.byteLength, {
      start: offset,
      bytes: bytes.slice(offset, end),
    });
    if ('fileId' in progress) return progress.fileId;
    if (progress.next <= offset) throw new DriveFailed('Drive resumable upload stalled');
    offset = progress.next;
  }
  throw new DriveFailed('Drive resumable upload finished without file ID');
}

function feedUrl(reqUrl: string, token: string): string {
  return `${new URL(reqUrl).origin}/api/public/calendar/${encodeURIComponent(token)}.ics`;
}

interface ExportableVault {
  id: string;
  name: string;
  chat: VaultChatSettings | null;
}

/**
 * Lists spaces safe to expose via a public `.ics` feed: checks raw owner lock/hidden/encryption flags AND
 * per-member PIN/hidden/withheld flags so non-owners can never export an owner's PIN-locked or hidden space.
 */
async function listExportableVaults(db: Database, userId: string): Promise<ExportableVault[]> {
  const { results } = await db
    .prepare(
      `SELECT v.id, v.name, v.chat_settings
       FROM vaults v
       JOIN vault_members m ON m.vault_id = v.id
       WHERE m.user_id = ?
         AND v.lock = 'none'
         AND v.hidden = 0
         AND v.encryption IS NULL
         AND m.pin_hash IS NULL
         AND m.encryption IS NULL
         AND COALESCE(m.hidden, 0) = 0
         AND NOT (m.role != 'owner' AND v.members_need_pin = 1 AND m.pin_hash IS NULL)
       ORDER BY v.created_at, v.id`,
    )
    .bind(userId)
    .all<{ id: string; name: string; chat_settings: string | null }>();
  return results.map((r) => ({ id: r.id, name: r.name, chat: jsonColumn(r.chat_settings, parseVaultChatSettings) }));
}

/** Public token-authenticated outgoing `.ics` calendar feed (mounted before session auth). */
export function captureExportPublicRoutes(app: Hono<AppEnv>, now: () => number) {
  app.get('/public/calendar/:token', async (c) => {
    const raw = (c.req.param('token') ?? '').replace(/\.ics$/i, '').trim();
    if (!raw || raw.length < 16 || raw.length > 128) return c.text('Not found', 404);

    const tokenHash = await hashToken(raw);
    const sub = await c.env.DB.prepare(
      `SELECT user_id, account_label FROM user_integrations WHERE provider = ? AND refresh_token = ?`,
    )
      .bind(ICS_EXPORT_PROVIDER, tokenHash)
      .first<{ user_id: string; account_label: string | null }>();
    if (!sub) return c.text('Not found', 404);

    const at = now();
    const openVaults = await listExportableVaults(c.env.DB, sub.user_id);
    const eligible = sub.account_label ? openVaults.filter((v) => v.id === sub.account_label) : openVaults;
    if (!eligible.length) {
      const empty = todosToIcs([], { calendarName: 'Notes Todos', now: at });
      return new Response(empty, {
        status: 200,
        headers: { 'content-type': 'text/calendar; charset=utf-8', 'cache-control': 'private, max-age=300' },
      });
    }

    const eligibleById = new Map(eligible.map((v) => [v.id, v]));
    const eligibleIdsJson = JSON.stringify(eligible.map((v) => v.id));
    // Filter open dated todos directly in SQL so large note/photo libraries never crowd out upcoming todos.
    // Exclude view-once and expired disappearing cards, and use json_each(?) to stay under D1's 100-param limit.
    const rows = await c.env.DB.prepare(
      `SELECT id, vault_id, updated_at, deleted, seq, payload, expires_at
       FROM cards
       WHERE vault_id IN (SELECT value FROM json_each(?))
         AND deleted = 0
         AND (expires_at IS NULL OR expires_at > ?)
         AND substr(payload, 1, 1) = '{'
         AND json_valid(payload)
         AND COALESCE(json_extract(payload, '$.viewOnce'), 0) = 0
         AND json_extract(payload, '$.type') = 'todo'
         AND json_extract(payload, '$.due') IS NOT NULL
         AND COALESCE(json_extract(payload, '$.status'), 'open') != 'done'
         AND COALESCE(json_extract(payload, '$.archived'), 0) = 0
         AND COALESCE(json_extract(payload, '$.template'), 0) = 0
       ORDER BY json_extract(payload, '$.due') ASC
       LIMIT ?`,
    )
      .bind(eligibleIdsJson, at, ICS_FEED_CARD_LIMIT)
      .all<{ id: string; vault_id: string; updated_at: number; deleted: number; seq: number; payload: string; expires_at: number | null }>();

    const cards: Card[] = [];
    let hasExpiring = eligible.some((v) => !!v.chat?.autoDeleteSeconds);
    for (const r of rows.results) {
      if (!r.payload || r.payload.startsWith('e1:')) continue;
      try {
        const parsed = parsePayload(r.payload);
        if (parsed.type !== 'todo' || parsed.viewOnce) continue;
        const exp = effectiveExpiresAt(parsed, eligibleById.get(r.vault_id)?.chat);
        if (exp !== null && exp <= at) continue;
        if (exp !== null || r.expires_at !== null) hasExpiring = true;
        cards.push({
          ...parsed,
          id: r.id,
          vaultId: r.vault_id,
          updatedAt: r.updated_at,
          deleted: false,
          seq: r.seq,
        } as Card);
      } catch {
        // Ignore unparseable or sealed rows.
      }
    }

    // Resolve cardLink targets strictly within the feed's eligible open spaces (never locked, out-of-scope, view-once, or expired cards).
    const referencedIds = [...new Set(cards.flatMap((card) => linkedCardIds(card.content)))];
    const allowedTitles = new Map<string, string>();
    if (referencedIds.length > 0) {
      const linkedRows = await c.env.DB.prepare(
        `SELECT id, vault_id, payload, expires_at FROM cards
         WHERE id IN (SELECT value FROM json_each(?))
           AND vault_id IN (SELECT value FROM json_each(?))
           AND deleted = 0
           AND (expires_at IS NULL OR expires_at > ?)
           AND substr(payload, 1, 1) = '{'
           AND json_valid(payload)
           AND COALESCE(json_extract(payload, '$.viewOnce'), 0) = 0`,
      )
        .bind(JSON.stringify(referencedIds), eligibleIdsJson, at)
        .all<{ id: string; vault_id: string; payload: string; expires_at: number | null }>();
      for (const lr of linkedRows.results) {
        if (!lr.payload || lr.payload.startsWith('e1:')) continue;
        try {
          const parsed = parsePayload(lr.payload);
          if (parsed.viewOnce) continue;
          const exp = effectiveExpiresAt(parsed, eligibleById.get(lr.vault_id)?.chat);
          if (exp !== null && exp <= at) continue;
          if (exp !== null || lr.expires_at !== null) hasExpiring = true;
          allowedTitles.set(lr.id, displayTitle(parsed as Card));
        } catch {
          // ignore
        }
      }
    }

    const calName = sub.account_label ? `Notes · ${eligible[0]?.name ?? 'Todos'}` : 'Notes Todos';
    const ics = todosToIcs(cards, {
      calendarName: calName,
      includeDone: false,
      now: at,
      titleOf: (id) => allowedTitles.get(id) ?? 'Locked',
    });
    return new Response(ics, {
      status: 200,
      headers: {
        'content-type': 'text/calendar; charset=utf-8',
        'content-disposition': 'inline; filename="notes-todos.ics"',
        'cache-control': hasExpiring ? 'private, no-store' : 'private, max-age=300',
        'x-content-type-options': 'nosniff',
      },
    });
  });
}

/** Authenticated calendar feed management & Google Drive automatic backup snapshot routes. */
export function captureExportSessionRoutes(app: Hono<AppEnv>, googleFetch: GoogleFetch, now: () => number) {
  app.get('/export/calendar-feed/status', async (c) => {
    const userId = c.get('user').id;
    const row = await c.env.DB.prepare(
      `SELECT access_token, account_label FROM user_integrations WHERE user_id = ? AND provider = ?`,
    )
      .bind(userId, ICS_EXPORT_PROVIDER)
      .first<{ access_token: string; account_label: string | null }>();
    if (!row) return c.json({ enabled: false, url: null, vaultId: null });
    return c.json({
      enabled: true,
      url: feedUrl(c.req.url, row.access_token),
      vaultId: row.account_label ?? null,
    });
  });

  app.post('/export/calendar-feed/enable', async (c) => {
    const userId = c.get('user').id;
    const body = await c.req.json<{ vaultId?: unknown; rotate?: unknown }>().catch(() => ({} as { vaultId?: unknown; rotate?: unknown }));
    const vaultId = typeof body?.vaultId === 'string' && body.vaultId.trim() ? body.vaultId.trim() : null;
    if (vaultId) {
      const vault = await getVault(c.env.DB, userId, vaultId);
      if (!vault) return c.json({ error: 'Space not found' }, 404);
      const exportable = await listExportableVaults(c.env.DB, userId);
      if (!exportable.some((v) => v.id === vaultId)) {
        return c.json({ error: 'Private or encrypted spaces can’t be published to a live calendar URL. Use a manual .ics export instead.' }, 400);
      }
    }

    const existing = await c.env.DB.prepare(
      `SELECT access_token, refresh_token FROM user_integrations WHERE user_id = ? AND provider = ?`,
    )
      .bind(userId, ICS_EXPORT_PROVIDER)
      .first<{ access_token: string; refresh_token: string | null }>();

    const shouldRotate = body?.rotate === true || !existing;
    const token = shouldRotate ? randomToken() : existing.access_token;
    const tokenHash = shouldRotate ? await hashToken(token) : (existing.refresh_token ?? (await hashToken(token)));
    const at = now();

    await c.env.DB.prepare(
      `INSERT INTO user_integrations (user_id, provider, access_token, refresh_token, access_expires_at, account_label, connected_at)
       VALUES (?, ?, ?, ?, NULL, ?, ?)
       ON CONFLICT(user_id, provider) DO UPDATE SET
         access_token = excluded.access_token,
         refresh_token = excluded.refresh_token,
         account_label = excluded.account_label,
         connected_at = excluded.connected_at`,
    )
      .bind(userId, ICS_EXPORT_PROVIDER, token, tokenHash, vaultId, at)
      .run();

    return c.json({ enabled: true, url: feedUrl(c.req.url, token), vaultId });
  });

  app.delete('/export/calendar-feed', async (c) => {
    await c.env.DB.prepare(`DELETE FROM user_integrations WHERE user_id = ? AND provider = ?`)
      .bind(c.get('user').id, ICS_EXPORT_PROVIDER)
      .run();
    return c.json({ ok: true });
  });

  // ── Google Drive backup snapshot ───────────────────────────────────────

  app.get('/drive/backup/status', async (c) => {
    const userId = c.get('user').id;
    const [drive, row] = await Promise.all([
      driveStatus(c.env.DB, userId),
      c.env.DB.prepare(`SELECT access_token, account_label, connected_at FROM user_integrations WHERE user_id = ? AND provider = ?`)
        .bind(userId, DRIVE_BACKUP_PROVIDER)
        .first<{ access_token: string; account_label: string | null; connected_at: number }>(),
    ]);
    let meta: { filename?: string; bytes?: number } = {};
    if (row?.account_label) {
      try {
        meta = JSON.parse(row.account_label) as { filename?: string; bytes?: number };
      } catch {
        // ignore malformed metadata
      }
    }
    return c.json({
      driveConnected: drive.connected,
      lastBackupAt: row?.connected_at ?? null,
      filename: typeof meta.filename === 'string' ? meta.filename : null,
      bytes: typeof meta.bytes === 'number' ? meta.bytes : null,
      fileId: row?.access_token ?? null,
    });
  });

  app.post('/drive/backup', async (c) => {
    const userId = c.get('user').id;
    const cfg = driveConfig(c, googleFetch);
    if (!cfg) return c.json({ error: 'Google Drive is not configured on this server.' }, 501);

    const raw = await readBoundedBody(c.req.raw, MAX_DRIVE_BACKUP_BYTES + LEGACY_ENVELOPE_HEADROOM).catch(() => undefined);
    if (raw === null) return c.json({ error: 'Backup is larger than 20 MB.' }, 413);
    if (!raw || !raw.byteLength) return c.json({ error: 'Missing backup data.' }, 400);

    const at = now();
    const parsed = parseDriveBackupPayload(raw, c.req.query('filename') ?? '', at);
    if (!parsed.ok) return c.json({ error: parsed.error }, parsed.status);

    try {
      const fileId = await uploadBackupToDrive(c.env.DB, cfg, userId, parsed.filename, parsed.bytes, at);
      const metaJson = JSON.stringify({ filename: parsed.filename, bytes: parsed.bytes.byteLength });
      await c.env.DB.prepare(
        `INSERT INTO user_integrations (user_id, provider, access_token, refresh_token, access_expires_at, account_label, connected_at)
         VALUES (?, ?, ?, NULL, NULL, ?, ?)
         ON CONFLICT(user_id, provider) DO UPDATE SET
           access_token = excluded.access_token,
           account_label = excluded.account_label,
           connected_at = excluded.connected_at`,
      )
        .bind(userId, DRIVE_BACKUP_PROVIDER, fileId, metaJson, at)
        .run();

      return c.json({ ok: true, fileId, filename: parsed.filename, bytes: parsed.bytes.byteLength, lastBackupAt: at });
    } catch (err) {
      if (err instanceof DriveNotConnected) {
        return c.json({ error: 'Connect Google Drive first in Settings → Your data.' }, 409);
      }
      if (err instanceof DriveFailed || err instanceof UploadExpired) {
        return c.json({ error: 'Could not upload the backup to Google Drive.' }, 502);
      }
      throw err;
    }
  });
}
