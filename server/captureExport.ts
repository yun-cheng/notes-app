import type { Hono } from 'hono';
import { BACKUP_FORMAT } from '../src/domain/backup';
import { todosToIcs } from '../src/domain/calendarExport';
import { parsePayload } from '../src/domain/payload';
import type { Card } from '../src/domain/types';
import { hashToken, randomToken } from './auth';
import type { AppEnv } from './db';
import { DriveFailed, DriveNotConnected, driveStatus, uploadFile, type GoogleFetch } from './drive';
import { driveConfig } from './photos';
import { getVault, listVaults } from './vaults';

/**
 * Outgoing `.ics` calendar subscription feed (read-only token URL for Apple Calendar / Google Calendar) and
 * automatic Google Drive JSON backup snapshots. Reuses `user_integrations` (`ics_export`, `drive_backup`) and
 * `drive_accounts` (`drive.file` scope) with zero schema migrations.
 */

const ICS_EXPORT_PROVIDER = 'ics_export';
const DRIVE_BACKUP_PROVIDER = 'drive_backup';
const MAX_DRIVE_BACKUP_BYTES = 20 * 1024 * 1024;
const ICS_FEED_CARD_LIMIT = 1500;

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
    const eligible = vaults.filter(
      (v) => v.lock === 'none' && !v.withheld && !v.encryption && (!sub.account_label || v.id === sub.account_label),
    );
    if (!eligible.length) {
      const empty = todosToIcs([], { calendarName: 'Notes Todos', now: now() });
      return new Response(empty, {
        status: 200,
        headers: { 'content-type': 'text/calendar; charset=utf-8', 'cache-control': 'private, max-age=300' },
      });
    }

    const placeholders = eligible.map(() => '?').join(',');
    // Filter open dated todos directly in SQL so large note/photo libraries never crowd out upcoming todos.
    const rows = await c.env.DB.prepare(
      `SELECT id, vault_id, updated_at, deleted, seq, payload
       FROM cards
       WHERE vault_id IN (${placeholders})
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
      .bind(...eligible.map((v) => v.id), ICS_FEED_CARD_LIMIT)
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

    const calName = sub.account_label ? `Notes · ${eligible[0]?.name ?? 'Todos'}` : 'Notes Todos';
    const ics = todosToIcs(cards, { calendarName: calName, includeDone: false, now: now() });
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
    if (Number.isFinite(contentLength) && contentLength > MAX_DRIVE_BACKUP_BYTES + 4096) {
      return c.json({ error: 'Backup is larger than 20 MB.' }, 413);
    }

    const body = await c.req.json<{ filename?: unknown; json?: unknown }>().catch(() => null);
    const rawJson = typeof body?.json === 'string' ? body.json : '';
    if (!rawJson) return c.json({ error: 'Missing backup data.' }, 400);

    const bytes = new TextEncoder().encode(rawJson);
    if (bytes.byteLength > MAX_DRIVE_BACKUP_BYTES) {
      return c.json({ error: 'Backup is larger than 20 MB.' }, 413);
    }

    let validFormat = false;
    try {
      const parsed = JSON.parse(rawJson) as { format?: unknown; version?: unknown };
      validFormat = parsed?.format === BACKUP_FORMAT && parsed?.version === 1;
    } catch {
      return c.json({ error: 'Backup is not valid JSON.' }, 400);
    }
    if (!validFormat) {
      return c.json({ error: 'Unrecognized backup format.' }, 400);
    }

    const at = now();
    const fallbackName = `notes-backup-${new Date(at).toISOString().slice(0, 10)}.json`;
    const rawName = typeof body?.filename === 'string' ? body.filename.replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 80) : '';
    const stem = rawName.replace(/\.json$/i, '').replace(/^\.+/, '');
    const filename = rawName && rawName.endsWith('.json') && stem.length > 0 ? rawName : fallbackName;

    try {
      const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      const fileId = await uploadFile(c.env.DB, cfg, userId, { name: filename, mime: 'application/json', bytes: ab }, at);
      const metaJson = JSON.stringify({ filename, bytes: bytes.byteLength });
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

      return c.json({ ok: true, fileId, filename, bytes: bytes.byteLength, lastBackupAt: at });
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
