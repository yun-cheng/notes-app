import type { Hono } from 'hono';
import { BACKUP_FORMAT } from '../src/domain/backupFormat';
import { todosToIcs } from '../src/domain/calendarExport';
import { displayTitle, linkedCardIds } from '../src/domain/content';
import { parsePayload } from '../src/domain/payload';
import type { Card } from '../src/domain/types';
import { hashToken, randomToken } from './auth';
import type { AppEnv } from './db';
import { DriveFailed, DriveNotConnected, driveStatus, sendPiece, startUpload, uploadFile, type GoogleFetch } from './drive';
import { driveConfig } from './photos';
import { getVault, listVaults } from './vaults';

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

    const vaults = await listVaults(c.env.DB, sub.user_id);
    // Exclude PIN-locked, E2E-encrypted, and withheld vaults (members who haven't set a required PIN).
    const openVaults = vaults.filter((v) => v.lock === 'none' && !v.withheld && !v.encryption);
    const eligible = sub.account_label ? openVaults.filter((v) => v.id === sub.account_label) : openVaults;
    if (!eligible.length) {
      const empty = todosToIcs([], { calendarName: 'Notes Todos', now: now() });
      return new Response(empty, {
        status: 200,
        headers: { 'content-type': 'text/calendar; charset=utf-8', 'cache-control': 'private, max-age=300' },
      });
    }

    const eligibleIdsJson = JSON.stringify(eligible.map((v) => v.id));
    // Filter open dated todos directly in SQL so large note/photo libraries never crowd out upcoming todos.
    // Use json_each(?) instead of dynamic IN (?, ?, ...) so accounts with >=100 spaces stay under D1's 100-param limit.
    const rows = await c.env.DB.prepare(
      `SELECT id, vault_id, updated_at, deleted, seq, payload
       FROM cards
       WHERE vault_id IN (SELECT value FROM json_each(?))
         AND deleted = 0
         AND substr(payload, 1, 1) = '{'
         AND json_extract(payload, '$.type') = 'todo'
         AND json_extract(payload, '$.due') IS NOT NULL
         AND COALESCE(json_extract(payload, '$.status'), 'open') != 'done'
         AND COALESCE(json_extract(payload, '$.archived'), 0) = 0
         AND COALESCE(json_extract(payload, '$.template'), 0) = 0
       ORDER BY json_extract(payload, '$.due') ASC
       LIMIT ?`,
    )
      .bind(eligibleIdsJson, ICS_FEED_CARD_LIMIT)
      .all<{ id: string; vault_id: string; updated_at: number; deleted: number; seq: number; payload: string }>();

    const cards: Card[] = [];
    for (const r of rows.results) {
      if (!r.payload || r.payload.startsWith('e1:')) continue;
      try {
        const parsed = parsePayload(r.payload);
        if (parsed.type !== 'todo') continue;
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

    // Resolve cardLink targets only against open (non-private, non-encrypted) spaces so locked titles never leak.
    const referencedIds = [...new Set(cards.flatMap((card) => linkedCardIds(card.content)))];
    const allowedTitles = new Map<string, string>();
    if (referencedIds.length > 0) {
      const openVaultIdsJson = JSON.stringify(openVaults.map((v) => v.id));
      const linkedRows = await c.env.DB.prepare(
        `SELECT id, payload FROM cards
         WHERE id IN (SELECT value FROM json_each(?))
           AND vault_id IN (SELECT value FROM json_each(?))
           AND deleted = 0
           AND substr(payload, 1, 1) = '{'`,
      )
        .bind(JSON.stringify(referencedIds), openVaultIdsJson)
        .all<{ id: string; payload: string }>();
      for (const lr of linkedRows.results) {
        if (!lr.payload || lr.payload.startsWith('e1:')) continue;
        try {
          const parsed = parsePayload(lr.payload);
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
      now: now(),
      titleOf: (id) => allowedTitles.get(id) ?? 'Locked',
    });
    return new Response(ics, {
      status: 200,
      headers: {
        'content-type': 'text/calendar; charset=utf-8',
        'content-disposition': 'inline; filename="notes-todos.ics"',
        'cache-control': 'private, max-age=300',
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
      if (vault.lock === 'pin' || vault.withheld || vault.encryption) {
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

    const contentLength = Number(c.req.header('content-length') ?? '');
    if (Number.isFinite(contentLength) && contentLength > MAX_DRIVE_BACKUP_BYTES + LEGACY_ENVELOPE_HEADROOM) {
      return c.json({ error: 'Backup is larger than 20 MB.' }, 413);
    }

    const raw = await c.req.arrayBuffer().catch(() => null);
    if (!raw || !raw.byteLength) return c.json({ error: 'Missing backup data.' }, 400);
    if (raw.byteLength > MAX_DRIVE_BACKUP_BYTES + LEGACY_ENVELOPE_HEADROOM) {
      return c.json({ error: 'Backup is larger than 20 MB.' }, 413);
    }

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
      if (err instanceof DriveFailed) {
        return c.json({ error: 'Could not upload the backup to Google Drive.' }, 502);
      }
      throw err;
    }
  });
}
