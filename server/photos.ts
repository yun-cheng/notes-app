import type { Context, Hono } from 'hono';
import { getCookie } from 'hono/cookie';
import { effectiveExpiresAt, parseVaultChatSettings } from '../src/domain/chatSettings';
import { heldBy } from '../src/domain/attachments';
import { parsePayload } from '../src/domain/payload';
import type { Card } from '../src/domain/types';
import { CAN_WRITE_ACCESS, EDITABLE_VAULTS, SHARED_WITH } from './access';
import { randomToken, resolveSessions } from './auth';
import type { StoredAttachment } from '../src/domain/attachments';
import { jsonColumn, type AppEnv, type Database } from './db';
import { setOAuthBindingCookie, takeOAuthBindingCookie } from './integrationUtils';
import { blanked, SHARES_PLACES, videoPlaceBytes, withoutPlaceFor } from './photoPlaces';
import { PHOTOS_CHANGED } from './photoVersions';
import { isOriginal } from '../src/domain/content';
import {
  deleteFile,
  disconnect,
  downloadFile,
  DriveFailed,
  appScheme,
  DriveNotConnected,
  DriveRefused,
  driveStatus,
  driveStorage,
  finishConnect,
  sendPiece,
  shareFile,
  startConnect,
  startUpload,
  unshareFile,
  UploadExpired,
  uploadFile,
  type UploadProgress,
  type DriveConfig,
  type GoogleFetch,
} from './drive';

export const MAX_PHOTO_BYTES = 10 * 1024 * 1024;
/** A file of any other kind, attached to an entry as it is. */
export const MAX_FILE_BYTES = 25 * 1024 * 1024;
/** A video, sent in pieces (`/attachments/:id/upload`). */
export const MAX_VIDEO_BYTES = 1024 * 1024 * 1024;
/** The most one piece of an upload carries. Drive takes each but the last in multiples of 256 KB. */
export const MAX_PIECE_BYTES = 16 * 1024 * 1024;
/** A photo's original, kept as it came beside the copy shown (since 2026-12-05): a camera's RAW fits. */
export const MAX_ORIGINAL_BYTES = 200 * 1024 * 1024;
const largest = (mime: string) => (mime.startsWith('video/') ? MAX_VIDEO_BYTES : mime.startsWith('image/') ? MAX_ORIGINAL_BYTES : MAX_FILE_BYTES);
/**
 * What sealing adds to a photo or file in an encrypted vault (`src/crypto/attachmentSeal.ts`): its header, and 16
 * bytes a MiB. The server can't tell a sealed video from a sealed file, so either may be as big as a video.
 */
export const SEALED_SLACK = 64 * 1024;
const SEALED = 'application/octet-stream';
const IMAGE_TYPES: Record<string, string> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif', 'image/heic': 'heic', 'image/heif': 'heif', 'image/avif': 'avif' };
const MIME = /^[a-z0-9][\w.+-]*\/[\w.+-]+$/;

/**
 * Headers for sending an attachment back. A photo shows as itself; any other file only downloads, as plain bytes the
 * browser won't guess at or run, so a web page someone attached can't act as this site.
 */
export function attachmentHeaders(mime: string, cache: string): Record<string, string> {
  const base = { 'cache-control': cache, 'x-content-type-options': 'nosniff' };
  if (IMAGE_TYPES[mime]) return { ...base, 'content-type': mime };
  return { ...base, 'content-type': MIME.test(mime) ? mime : 'application/octet-stream', 'content-disposition': 'attachment', 'content-security-policy': 'sandbox' };
}

/**
 * Sends a photo or file from Drive on: all of it, or the bytes a Range header asked for (206), as a video player asks
 * for them to start at once and to skip ahead.
 */
export function sendAttachment(file: Response, mime: string, cache: string, body: ReadableStream<Uint8Array> | null = file.body): Response {
  const headers = new Headers(attachmentHeaders(mime, cache));
  headers.set('accept-ranges', 'bytes');
  for (const name of ['content-length', 'content-range']) {
    const value = file.headers.get(name);
    if (value) headers.set(name, value);
  }
  return new Response(body, { status: file.status === 206 ? 206 : 200, headers });
}

/** A file's name as Drive keeps it: after its ID, so each is its own, with nothing in it Drive would trip on. */
const driveName = (id: string, name: string | undefined) => {
  const safe = (name ?? '').replace(/[\u0000-\u001f]/g, '').replace(/[/\\]+/g, ' ').trim().slice(0, 120);
  return safe ? `${id} ${safe}` : id;
};

export function driveConfig(c: Context<AppEnv>, fetcher: GoogleFetch): DriveConfig | null {
  const { GOOGLE_CLIENT_ID: clientId, GOOGLE_CLIENT_SECRET: clientSecret } = c.env;
  if (!clientId || !clientSecret) return null;
  return { clientId, clientSecret, redirectUri: `${new URL(c.req.url).origin}/api/drive/callback`, fetch: fetcher };
}

function driveError(c: Context<AppEnv>, err: unknown) {
  if (err instanceof DriveNotConnected) return c.json({ error: 'drive_not_connected' }, 409);
  if (err instanceof DriveFailed) {
    console.error(err);
    return c.json({ error: 'drive_failed' }, 502);
  }
  throw err;
}

/** Google redirects here after the user approves Drive access. Web flows verify the SameSite=Lax binding cookie. */
export function drivePublicRoutes(app: Hono<AppEnv>, fetcher: GoogleFetch, now: () => number) {
  app.get('/drive/callback', async (c) => {
    const { code, state, error } = c.req.query();
    // A native app opened this in its sign-in sheet or the browser, and is waiting at notesapp://drive (notesapp-dev:// for a dev build).
    const scheme = appScheme(state);
    const back = (result: string) => c.redirect(scheme ? `${scheme}://drive?result=${result}` : `/settings?drive=${result}`, 302);
    const cookieNonce = takeOAuthBindingCookie(c, 'drive', '/api/drive');
    const config = driveConfig(c, fetcher);
    if (!config || error || !code || !state) return back(error === 'access_denied' ? 'denied' : 'failed');
    let browserSessionUserIds: string[] = [];
    if (scheme) {
      const rawTokens = [...new Set((getCookie(c, 'session') ?? '').split('.').filter(Boolean))].slice(0, 5);
      if (rawTokens.length) {
        const sessions = await resolveSessions(c.env.DB, rawTokens, now());
        browserSessionUserIds = sessions.map((s) => s.user.id);
      }
    }
    try {
      return back((await finishConnect(c.env.DB, config, state, code, now(), { cookieNonce, browserSessionUserIds })) ? 'connected' : 'expired');
    } catch (err) {
      if (!(err instanceof DriveFailed)) throw err;
      console.error(err);
      return back('failed');
    }
  });
}

/** Reads up to `maxBytes` from a request or response body without buffering oversized payloads into Worker RAM. Returns null if exceeded. */
export async function readBoundedBody(req: Request | Response, maxBytes: number): Promise<ArrayBuffer | null> {
  const lenHeader = req.headers.get('content-length');
  if (lenHeader !== null) {
    const declared = Number(lenHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await req.body?.cancel().catch(() => undefined);
      return null;
    }
  }
  if (!req.body) {
    const buf = await req.arrayBuffer();
    return buf.byteLength > maxBytes ? null : buf;
  }
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out.buffer;
}

/** At most this many photos and files trashed or kept in one request. */
const MAX_STATE_CHANGES = 500;
/** The vaults the user (the next binding) can change. */
/**
 * Whether a card, pending scheduled card (including ciphertext in encrypted vaults), or synced sticker draft
 * holds the attachment. One in an encrypted vault can't be read here, so devices decide for cards; pending
 * encrypted scheduled cards protect their vault's attachments until delivered.
 */
const IN_A_CARD = `(EXISTS (SELECT 1 FROM cards c WHERE c.vault_id IN (
  SELECT theirs.vault_id FROM vault_members ours JOIN vault_members theirs ON theirs.user_id = ours.user_id WHERE ours.vault_id = attachments.vault_id
) AND instr(c.payload, attachments.id) > 0) OR EXISTS (
  SELECT 1 FROM scheduled_cards sc WHERE sc.sent_at IS NULL AND sc.vault_id = attachments.vault_id
    AND (instr(sc.payload, attachments.id) > 0 OR sc.payload GLOB 'e1:*')
) OR EXISTS (
  SELECT 1 FROM drafts d WHERE d.kind = 'stickers' AND d.body IS NOT NULL
    AND d.user_id IN (SELECT user_id FROM vault_members WHERE vault_id = attachments.vault_id)
    AND instr(d.body, attachments.id) > 0
))`;

interface AttachmentRow {
  id: string;
  owner_id: string;
  vault_id: string;
  drive_file_id: string;
  mime: string;
}

/**
 * Marks a photo or file (?1) in a vault (?2) to be erased from Drive when it goes, if entries there disappear or a view-once
 * or disappearing one holds it. Written so the partial indexes on such entries answer it, not a look through the vault's.
 */
export const MARK_IF_EPHEMERAL = `UPDATE attachments SET erase = 1 WHERE id = ?1 AND (
  EXISTS (SELECT 1 FROM vaults WHERE id = ?2 AND COALESCE(json_extract(chat_settings, '$.autoDeleteSeconds'), 0) > 0)
  OR EXISTS (SELECT 1 FROM cards WHERE vault_id = ?2 AND expires_at IS NOT NULL AND instr(payload, ?1) > 0)
  OR EXISTS (
    SELECT 1 FROM cards WHERE vault_id = ?2
      AND substr(payload, 1, 1) = '{' AND json_valid(payload) AND COALESCE(json_extract(payload, '$.viewOnce'), 0) != 0
      AND instr(payload, ?1) > 0
  )
)`;

export function photoRoutes(app: Hono<AppEnv>, fetcher: GoogleFetch, now: () => number) {
  app.get('/drive', async (c) => c.json({ configured: !!driveConfig(c, fetcher), ...(await driveStatus(c.env.DB, c.get('user').id)) }));

  /** How much of the user's Google Drive storage is used (`about.get`, storageQuota), plus what this app holds there. */
  app.get('/drive/storage', async (c) => {
    const userId = c.get('user').id;
    const config = driveConfig(c, fetcher);
    const status = await driveStatus(c.env.DB, userId);
    const held = await c.env.DB.prepare(`SELECT coalesce(sum(size), 0) AS bytes FROM attachments WHERE owner_id = ? AND drive_file_id != ''`)
      .bind(userId)
      .first<{ bytes: number }>();
    const appBytes = Number(held?.bytes ?? 0);
    if (!config) return c.json({ configured: false, connected: false, email: null, storage: null, appBytes });
    if (!status.connected) return c.json({ configured: true, connected: false, email: null, storage: null, appBytes });
    try {
      const storage = await driveStorage(c.env.DB, config, userId, now());
      return c.json({ configured: true, connected: true, email: status.email, storage, appBytes });
    } catch (err) {
      if (err instanceof DriveNotConnected) return c.json({ configured: true, connected: false, email: null, storage: null, appBytes });
      if (err instanceof DriveFailed) {
        console.error(err);
        return c.json({ configured: true, connected: true, email: status.email, storage: null, appBytes, failed: true });
      }
      throw err;
    }
  });

  app.post('/drive/connect', async (c) => {
    const config = driveConfig(c, fetcher);
    if (!config) return c.json({ error: 'photos_not_configured' }, 503);
    const body = await c.req.json<{ app?: unknown }>().catch(() => null);
    // `app: true` from a released app, `app: "dev"` from a dev build.
    const toApp = body?.app === true ? '.app' : body?.app === 'dev' ? '.app-dev' : null;
    const isNativeApp = /^Bearer\s+/i.test(c.req.header('Authorization') ?? '') && toApp !== null;
    const bindingNonce = isNativeApp ? null : randomToken();
    if (bindingNonce) setOAuthBindingCookie(c, 'drive', bindingNonce, 15 * 60, '/api/drive');
    return c.json({ url: await startConnect(c.env.DB, config, c.get('user').id, now(), toApp, bindingNonce) });
  });

  app.delete('/drive', async (c) => {
    await disconnect(c.env.DB, driveConfig(c, fetcher), c.get('user').id);
    return c.json({ ok: true });
  });

  /** Where an upload goes: a vault the user can change, and what it says it is. Else the answer to send. */
  const uploadTarget = async (c: Context<AppEnv>) => {
    const id = c.req.param('id') ?? '';
    const vaultId = c.req.query('vault') ?? '';
    // Sealed on the device, for an encrypted vault: bytes to keep as they are, which say nothing of what they are.
    const sealed = c.req.query('sealed') === '1';
    const file = sealed || c.req.query('kind') === 'file';
    const mime = sealed ? SEALED : (c.req.header('content-type') ?? '').split(';')[0].trim().toLowerCase() || (file ? SEALED : '');
    if (!/^[\w-]{8,64}$/.test(id) || !(file ? MIME.test(mime) : IMAGE_TYPES[mime])) return c.json({ error: file ? 'Invalid file' : 'Invalid photo' }, 400);
    const vault = await c.env.DB.prepare(
      `SELECT v.owner_id, v.encryption FROM vaults v JOIN vault_access m ON m.vault_id = v.id WHERE v.id = ? AND m.user_id = ? AND ${CAN_WRITE_ACCESS('m')}`,
    )
      .bind(vaultId, c.get('user').id)
      .first<{ owner_id: string; encryption: string | null }>();
    if (!vault) return c.json({ error: 'Space not found' }, 404);
    if (vault.encryption && !sealed) return c.json({ error: 'Encrypted spaces only accept sealed attachments' }, 403);
    const existing = await c.env.DB.prepare(`SELECT vault_id FROM attachments WHERE id = ?`).bind(id).first<{ vault_id: string }>();
    if (existing) return existing.vault_id === vaultId ? c.json({ id }) : c.json({ error: 'Photo exists in another space' }, 409);
    const config = driveConfig(c, fetcher);
    if (!config) return c.json({ error: 'photos_not_configured' }, 503);
    const pixels = (key: string) => {
      const n = Number(c.req.query(key));
      return Number.isInteger(n) && n > 0 && n < 100_000 ? n : null;
    };
    if (sealed) return { id, vaultId, ownerId: vault.owner_id, file, sealed, mime, name: null, width: null, height: null, duration: null, config };
    const name = file ? (c.req.query('name') ?? '').replace(/[\u0000-\u001f]/g, '').trim().slice(0, 200) || null : null;
    // A video's length in seconds, as the device read it.
    const seconds = Number(c.req.query('d'));
    const duration = file && /^(video|audio)\//.test(mime) && Number.isFinite(seconds) && seconds > 0 && seconds < 1_000_000 ? Math.round(seconds * 1000) / 1000 : null;
    return { id, vaultId, ownerId: vault.owner_id, file, sealed, mime, name, width: pixels('w'), height: pixels('h'), duration, config };
  };

  /**
   * Notes an uploaded photo or file, now in Drive. Enforces vault encryption state atomically at insert time and
   * returns whether this upload won the row; if a race lost or the vault turned encrypted mid-upload, the orphaned
   * Drive file is queued for deletion so it never leaks.
   */
  const record = async (
    c: Context<AppEnv>,
    a: { id: string; ownerId: string; vaultId: string; fileId: string; mime: string; size: number; width: number | null; height: number | null; duration: number | null; name: string | null; sealed: boolean },
    at: number,
  ): Promise<'recorded' | 'exists_same' | 'exists_other' | 'encrypted_rejected'> => {
    // Who added it, so its original goes to them as it is (`withoutPlaceFor`).
    const inserted = await c.env.DB.prepare(
      `INSERT INTO attachments (id, owner_id, vault_id, drive_file_id, mime, size, width, height, duration, created_at, name, sealed, added_by)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13
       WHERE EXISTS (SELECT 1 FROM vaults v WHERE v.id = ?3 AND (?12 = 1 OR v.encryption IS NULL))
       ON CONFLICT(id) DO NOTHING
       RETURNING id`,
    )
      .bind(a.id, a.ownerId, a.vaultId, a.fileId, a.mime, a.size, a.width, a.height, a.duration, at, a.name, a.sealed ? 1 : 0, c.get('user').id)
      .first<{ id: string }>();
    if (inserted) {
      // Its entry may have come first, so the push couldn't mark it (`sync.ts`).
      await c.env.DB.prepare(MARK_IF_EPHEMERAL).bind(a.id, a.vaultId).run();
      return 'recorded';
    }
    if (a.fileId) {
      // Never delete a Drive file that is already referenced by a live attachment row (e.g. concurrent resumable upload retry returning the same fileId).
      await c.env.DB.prepare(
        `INSERT OR IGNORE INTO drive_deletions (owner_id, drive_file_id, queued_at, erase)
         SELECT ?1, ?2, ?3, COALESCE((SELECT erase FROM attachments WHERE id = ?4), 0)
         WHERE NOT EXISTS (SELECT 1 FROM attachments WHERE owner_id = ?1 AND drive_file_id = ?2)`,
      )
        .bind(a.ownerId, a.fileId, at, a.id)
        .run();
    }
    const existing = await c.env.DB.prepare(`SELECT vault_id FROM attachments WHERE id = ?`).bind(a.id).first<{ vault_id: string }>();
    if (existing) return existing.vault_id === a.vaultId ? 'exists_same' : 'exists_other';
    return 'encrypted_rejected';
  };

  /**
   * Uploads a photo, or with `kind=file` a file of any kind, into the vault owner's Drive. Repeating an upload that
   * already landed is fine.
   */
  app.put('/attachments/:id', async (c) => {
    const target = await uploadTarget(c);
    if (target instanceof Response) return target;
    const { id, file, sealed, mime, config } = target;
    const maxBytes = sealed ? MAX_FILE_BYTES + SEALED_SLACK : file ? MAX_FILE_BYTES : MAX_PHOTO_BYTES;
    const bytes = await readBoundedBody(c.req.raw, maxBytes);
    if (!bytes || !bytes.byteLength) return c.json({ error: file ? 'File too large' : 'Photo too large' }, 413);
    try {
      const at = now();
      // A sealed one's Drive name is its ID alone: its own name is sealed in it.
      const name = sealed ? id : file ? driveName(id, c.req.query('name')) : `${id}.${IMAGE_TYPES[mime]}`;
      const fileId = await uploadFile(c.env.DB, config, target.ownerId, { name, mime, bytes }, at);
      const outcome = await record(c, { ...target, fileId, size: bytes.byteLength }, at);
      if (outcome === 'encrypted_rejected') return c.json({ error: 'Encrypted spaces only accept sealed attachments' }, 403);
      if (outcome === 'exists_other') return c.json({ error: 'Photo exists in another space' }, 409);
      return c.json({ id }, outcome === 'recorded' ? 201 : 200);
    } catch (err) {
      return driveError(c, err);
    }
  });

  /** An upload under way, its vault one the user can change. */
  const uploadRow = (c: Context<AppEnv>, id: string) =>
    c.env.DB.prepare(
      `SELECT u.*, v.encryption AS vault_encryption FROM attachment_uploads u JOIN vaults v ON v.id = u.vault_id WHERE u.id = ? AND u.vault_id IN (${EDITABLE_VAULTS})`,
    )
      .bind(id, c.get('user').id)
      .first<{
        id: string;
        owner_id: string;
        vault_id: string;
        session_url: string;
        mime: string;
        size: number;
        name: string | null;
        width: number | null;
        height: number | null;
        duration: number | null;
        sealed: number;
        vault_encryption: string | null;
      }>();

  /** Where an upload stands, from Drive's answer: the next byte to send, or done (the file noted, the session dropped). */
  const progress = async (c: Context<AppEnv>, row: NonNullable<Awaited<ReturnType<typeof uploadRow>>>, got: UploadProgress) => {
    if ('next' in got) return c.json({ next: got.next });
    const at = now();
    const outcome = await record(c, { id: row.id, ownerId: row.owner_id, vaultId: row.vault_id, fileId: got.fileId, mime: row.mime, size: row.size, width: row.width, height: row.height, duration: row.duration, name: row.name, sealed: !!row.sealed }, at);
    await c.env.DB.prepare(`DELETE FROM attachment_uploads WHERE id = ?`).bind(row.id).run();
    if (outcome === 'encrypted_rejected') return c.json({ error: 'Encrypted spaces only accept sealed attachments' }, 403);
    if (outcome === 'exists_other') return c.json({ error: 'Photo exists in another space' }, 409);
    return c.json({ id: row.id }, outcome === 'recorded' ? 201 : 200);
  };

  /**
   * Starts, or picks up, an upload of a big file (a video, up to 1 GB, or any file over a few megabytes) sent in
   * pieces, `kind=file` with its `size` and name as for one sent whole. Answers with the byte to send from: 0, or as
   * far as Drive got before; or with the ID once it has it all.
   */
  app.post('/attachments/:id/upload', async (c) => {
    if (c.req.query('kind') !== 'file' && c.req.query('sealed') !== '1') return c.json({ error: 'Invalid file' }, 400);
    const target = await uploadTarget(c);
    if (target instanceof Response) return target;
    const { id, vaultId, ownerId, mime, sealed, config } = target;
    const size = Number(c.req.query('size'));
    if (!Number.isSafeInteger(size) || size <= 0) return c.json({ error: 'Invalid file' }, 400);
    if (size > (sealed ? MAX_VIDEO_BYTES + SEALED_SLACK : largest(mime))) return c.json({ error: 'File too large' }, 413);
    try {
      const at = now();
      let row = await uploadRow(c, id);
      if (row) {
        if (row.vault_id !== vaultId) return c.json({ error: 'Upload exists for another file' }, 409);
        if (row.vault_encryption && !row.sealed) {
          await c.env.DB.prepare(`DELETE FROM attachment_uploads WHERE id = ?`).bind(row.id).run();
          if (!sealed) return c.json({ error: 'Encrypted spaces only accept sealed attachments' }, 403);
          row = null;
        } else if (row.size !== size || row.mime !== mime || Boolean(row.sealed) !== sealed) {
          return c.json({ error: 'Upload exists for another file' }, 409);
        }
      }
      // One under way in a vault this account can't change is someone else's: never pointed at a new session.
      if (!row && (await c.env.DB.prepare(`SELECT 1 AS yes FROM attachment_uploads WHERE id = ?`).bind(id).first()))
        return c.json({ error: 'Upload exists for another file' }, 409);
      if (row) {
        try {
          return await progress(c, row, await sendPiece(c.env.DB, config, row.owner_id, at, row.session_url, row.size, null));
        } catch (err) {
          if (!(err instanceof UploadExpired)) throw err;
          await c.env.DB.prepare(`DELETE FROM attachment_uploads WHERE id = ?`).bind(id).run();
        }
      }
      const session = await startUpload(c.env.DB, config, ownerId, { name: sealed ? id : driveName(id, c.req.query('name')), mime, size }, at);
      const saved = await c.env.DB.prepare(
        `INSERT INTO attachment_uploads (id, owner_id, vault_id, session_url, mime, size, name, width, height, duration, created_at, sealed) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET session_url = excluded.session_url, created_at = excluded.created_at
         WHERE attachment_uploads.vault_id = excluded.vault_id
           AND attachment_uploads.owner_id = excluded.owner_id
           AND attachment_uploads.size = excluded.size
           AND attachment_uploads.mime = excluded.mime
           AND attachment_uploads.sealed = excluded.sealed
         RETURNING id`,
      )
        .bind(id, ownerId, vaultId, session, mime, size, target.name, target.width, target.height, target.duration, at, sealed ? 1 : 0)
        .first<{ id: string }>();
      if (!saved) return c.json({ error: 'Upload exists for another file' }, 409);
      return c.json({ next: 0 });
    } catch (err) {
      return driveError(c, err);
    }
  });

  /**
   * One piece of an upload started above, its place in `content-range` ("bytes 0-8388607/52428800"), sent on to Drive.
   * Answers with the next byte to send, the ID once Drive has it all, or `upload_expired` to start again.
   */
  app.put('/attachments/:id/upload', async (c) => {
    const row = await uploadRow(c, c.req.param('id'));
    if (!row) return c.json({ error: 'upload_expired' }, 409);
    if (row.vault_encryption && !row.sealed) {
      await c.env.DB.prepare(`DELETE FROM attachment_uploads WHERE id = ?`).bind(row.id).run();
      return c.json({ error: 'Attachments in encrypted spaces must be sealed' }, 403);
    }
    const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(c.req.header('content-range') ?? '');
    const start = Number(range?.[1]);
    const end = Number(range?.[2]);
    const total = Number(range?.[3]);
    const expectedLen = end - start + 1;
    if (!range || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || total !== row.size || end < start || end >= row.size || expectedLen <= 0) {
      return c.json({ error: 'Invalid piece' }, 400);
    }
    if (expectedLen > MAX_PIECE_BYTES) return c.json({ error: 'Piece too large' }, 413);
    const bytes = await readBoundedBody(c.req.raw, MAX_PIECE_BYTES);
    if (!bytes) return c.json({ error: 'Piece too large' }, 413);
    if (bytes.byteLength !== expectedLen) return c.json({ error: 'Invalid piece' }, 400);
    const config = driveConfig(c, fetcher);
    if (!config) return c.json({ error: 'photos_not_configured' }, 503);
    try {
      return await progress(c, row, await sendPiece(c.env.DB, config, row.owner_id, now(), row.session_url, row.size, { start, bytes }));
    } catch (err) {
      if (err instanceof UploadExpired) {
        await c.env.DB.prepare(`DELETE FROM attachment_uploads WHERE id = ?`).bind(row.id).run();
        return c.json({ error: 'upload_expired' }, 409);
      }
      return driveError(c, err);
    }
  });

  /**
   * Every photo and file in this account's vaults: what it is, when it came, and whether it waits in the Trash, since
   * when and from which entry. Devices compare it with what their entries hold (src/photos/keeper.ts).
   */
  app.get('/attachments', async (c) => {
    const { results } = await c.env.DB.prepare(
      `SELECT id, vault_id, mime, size, name, width, height, duration, created_at, trashed_at, trashed_from, sealed FROM attachments
       WHERE vault_id IN (SELECT vault_id FROM vault_access WHERE user_id = ?) ORDER BY created_at`,
    )
      .bind(c.get('user').id)
      .all<StoredAttachment>();
    return c.json({ attachments: results });
  });

  /**
   * What a device found: `trash`, photos and files no entry holds any more, each with the entry it was last in and a
   * file's name, if known; `keep`, ones in the Trash that an entry holds again, or put back. Only in vaults this
   * account can change. One an entry the server can read still holds isn't trashed: a device that hasn't seen the
   * latest can't send it there.
   */
  app.post('/attachments/state', async (c) => {
    const raw = await c.req.json<unknown>().catch(() => null);
    const body = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as { trash?: unknown; keep?: unknown }) : {};
    const trash = (Array.isArray(body.trash) ? body.trash : []).filter((t): t is { id: string; from?: unknown; name?: unknown } => typeof t?.id === 'string');
    const keep = (Array.isArray(body.keep) ? body.keep : []).filter((id): id is string => typeof id === 'string');
    if (trash.length + keep.length > MAX_STATE_CHANGES) return c.json({ error: 'Too many at once' }, 400);
    const userId = c.get('user').id;
    const at = now();
    const text = (v: unknown, max: number) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);
    const statements = [
      ...trash.map((t) =>
        c.env.DB.prepare(
          `UPDATE attachments SET trashed_at = ?, trashed_from = ?, name = CASE WHEN sealed = 1 THEN NULL ELSE coalesce(name, ?) END
           WHERE id = ? AND trashed_at IS NULL AND vault_id IN (${EDITABLE_VAULTS}) AND NOT ${IN_A_CARD}`,
        ).bind(at, text(t.from, 64), text(t.name, 200), t.id, userId),
      ),
      ...keep.map((id) =>
        c.env.DB.prepare(`UPDATE attachments SET trashed_at = NULL, trashed_from = NULL WHERE id = ? AND trashed_at IS NOT NULL AND vault_id IN (${EDITABLE_VAULTS})`).bind(id, userId),
      ),
    ];
    if (statements.length) await c.env.DB.batch(statements);
    return c.json({ ok: true });
  });

  /**
   * Evaluates view-once / disappearing status for a plaintext attachment by inspecting all referencing cards in its vault.
   * Fails closed whenever any referencing card is view-once or expired so pushing another note containing the ID
   * cannot unlock consumed view-once media, expired disappearing media, or public Drive link sharing.
   */
  const attachmentEphemeralPolicy = async (
    db: Database,
    vaultId: string,
    attachmentId: string,
    userId: string,
    at: number,
    sealed: number,
  ): Promise<{ downloadBlocked: boolean; shareBlocked: boolean; ephemeral: boolean }> => {
    const vRow = await db
      .prepare(`SELECT chat_settings FROM vaults WHERE id = ?`)
      .bind(vaultId)
      .first<{ chat_settings: string | null }>();
    const chat = jsonColumn(vRow?.chat_settings ?? null, parseVaultChatSettings);
    if (sealed) {
      return { downloadBlocked: false, shareBlocked: false, ephemeral: !!chat?.autoDeleteSeconds };
    }
    const baseId = attachmentId.replace(/-(?:original|motion|poster)$/, '');
    type EphemeralCardRow = {
      id: string;
      deleted: number;
      expires_at: number | null;
      payload: string;
      viewed_by_me: number;
    };
    // In normal spaces (`!chat?.autoDeleteSeconds`), probe only the 3 partial ephemeral indexes (`idx_cards_vault_expires`,
    // `idx_cards_vault_view_once`, `idx_cards_vault_json_expires`) so photos/videos in non-ephemeral spaces read 0 card rows.
    const { results } = chat?.autoDeleteSeconds
      ? await db
          .prepare(
            `SELECT c.id, c.deleted, c.expires_at, c.payload,
                    EXISTS (SELECT 1 FROM card_view_once vo WHERE vo.card_id = c.id AND vo.user_id = ?1) AS viewed_by_me
             FROM cards c
             WHERE c.vault_id = ?2
               AND (instr(c.payload, ?3) > 0 OR (?4 != ?3 AND instr(c.payload, ?4) > 0))`,
          )
          .bind(userId, vaultId, attachmentId, baseId)
          .all<EphemeralCardRow>()
      : await db
          .prepare(
            `SELECT c.id, c.deleted, c.expires_at, c.payload,
                    EXISTS (SELECT 1 FROM card_view_once vo WHERE vo.card_id = c.id AND vo.user_id = ?1) AS viewed_by_me
             FROM cards c
             WHERE c.vault_id = ?2 AND c.expires_at IS NOT NULL
               AND (instr(c.payload, ?3) > 0 OR (?4 != ?3 AND instr(c.payload, ?4) > 0))
             UNION
             SELECT c.id, c.deleted, c.expires_at, c.payload,
                    EXISTS (SELECT 1 FROM card_view_once vo WHERE vo.card_id = c.id AND vo.user_id = ?1) AS viewed_by_me
             FROM cards c
             WHERE c.vault_id = ?2 AND substr(c.payload, 1, 1) = '{' AND json_valid(c.payload)
               AND COALESCE(json_extract(c.payload, '$.viewOnce'), 0) != 0
               AND (instr(c.payload, ?3) > 0 OR (?4 != ?3 AND instr(c.payload, ?4) > 0))
             UNION
             SELECT c.id, c.deleted, c.expires_at, c.payload,
                    EXISTS (SELECT 1 FROM card_view_once vo WHERE vo.card_id = c.id AND vo.user_id = ?1) AS viewed_by_me
             FROM cards c
             WHERE c.vault_id = ?2 AND substr(c.payload, 1, 1) = '{' AND json_valid(c.payload)
               AND json_extract(c.payload, '$.expiresAt') IS NOT NULL
               AND (instr(c.payload, ?3) > 0 OR (?4 != ?3 AND instr(c.payload, ?4) > 0))`,
          )
          .bind(userId, vaultId, attachmentId, baseId)
          .all<EphemeralCardRow>();

    if (!results.length) {
      return { downloadBlocked: false, shareBlocked: false, ephemeral: !!chat?.autoDeleteSeconds };
    }

    let downloadBlocked = false;
    let shareBlocked = false;
    let ephemeral = !!chat?.autoDeleteSeconds;

    for (const r of results) {
      let isViewOnce = false;
      let effExp: number | null = r.expires_at;
      if (!r.payload.startsWith('e1:')) {
        try {
          const parsed = parsePayload(r.payload);
          isViewOnce = !!parsed.viewOnce;
          const computed = effectiveExpiresAt(parsed, chat);
          if (computed !== null) effExp = effExp !== null ? Math.min(effExp, computed) : computed;
        } catch {
          // Ignore malformed payloads.
        }
      }
      if (isViewOnce || effExp !== null) ephemeral = true;
      const expired = effExp !== null && effExp <= at;
      if (expired) {
        downloadBlocked = true;
        shareBlocked = true;
      }
      if (isViewOnce) {
        shareBlocked = true;
        if (r.deleted === 1 || r.viewed_by_me) downloadBlocked = true;
      }
    }

    return { downloadBlocked, shareBlocked, ephemeral };
  };

  /**
   * Whether a photo, video or file is shared by its Google Drive link, and the link if so, for anyone in its vault;
   * and whether this account may share it: one who can change the vault, unless the vault is private (encrypted),
   * the attachment is trashed, belongs to a view-once/expired entry, or would bypass GPS stripping for another member's
   * original photo/video in a non-location-sharing space.
   */
  app.get('/attachments/:id/link', async (c) => {
    const userId = c.get('user').id;
    const row = await c.env.DB.prepare(
      `SELECT a.id, a.vault_id, a.mime, a.sealed, a.added_by, a.trashed_at, a.drive_link,
              (a.vault_id IN (${EDITABLE_VAULTS}) AND v.encryption IS NULL AND a.sealed = 0 AND a.trashed_at IS NULL AND (a.owner_id = v.owner_id OR a.owner_id = ?)) AS can,
              ${SHARES_PLACES('v')} AS shares_places
       FROM attachments a JOIN vaults v ON v.id = a.vault_id
       WHERE a.id = ? AND a.vault_id IN (SELECT vault_id FROM vault_access WHERE user_id = ?)`,
    )
      .bind(userId, userId, c.req.param('id'), userId)
      .first<{
        id: string;
        vault_id: string;
        mime: string;
        sealed: number;
        added_by: string | null;
        trashed_at: number | null;
        drive_link: string | null;
        can: number;
        shares_places: number;
      }>();
    if (!row) return c.json({ error: 'Not found' }, 404);
    const hidesPlace =
      !row.sealed &&
      !!row.added_by &&
      row.added_by !== userId &&
      !row.shares_places &&
      (isOriginal(row.id) || row.mime.startsWith('video/'));
    const policy = await attachmentEphemeralPolicy(c.env.DB, row.vault_id, row.id, userId, now(), row.sealed);
    if (policy.downloadBlocked) return c.json({ error: 'Not found' }, 404);
    const hideLink = hidesPlace || policy.shareBlocked || row.trashed_at !== null;
    return c.json({ url: hideLink ? null : row.drive_link, can: !!row.can && !hideLink });
  });

  /** One this account may share by link (`GET /attachments/:id/link`), with its Drive file. */
  const linkable = async (c: Context<AppEnv>) => {
    const userId = c.get('user').id;
    const row = await c.env.DB.prepare(
      `SELECT a.id, a.owner_id, a.vault_id, a.drive_file_id, a.mime, a.sealed, a.added_by,
              ${SHARES_PLACES('v')} AS shares_places
       FROM attachments a JOIN vaults v ON v.id = a.vault_id
       WHERE a.id = ? AND a.vault_id IN (${EDITABLE_VAULTS}) AND v.encryption IS NULL AND a.sealed = 0 AND a.trashed_at IS NULL
         AND (a.owner_id = v.owner_id OR a.owner_id = ?)`,
    )
      .bind(c.req.param('id'), userId, userId)
      .first<{
        id: string;
        owner_id: string;
        vault_id: string;
        drive_file_id: string;
        mime: string;
        sealed: number;
        added_by: string | null;
        shares_places: number;
      }>();
    if (!row) return null;
    if (row.added_by && row.added_by !== userId && !row.shares_places && (isOriginal(row.id) || row.mime.startsWith('video/'))) {
      return null;
    }
    const policy = await attachmentEphemeralPolicy(c.env.DB, row.vault_id, row.id, userId, now(), row.sealed);
    if (policy.shareBlocked) return null;
    return row;
  };

  /**
   * Shares a photo, video or file by its Google Drive link, which anyone with it can open, and answers with the link.
   * The demo's, which aren't in a Drive, have none.
   */
  app.post('/attachments/:id/link', async (c) => {
    const row = await linkable(c);
    if (!row) return c.json({ error: 'Not found' }, 404);
    if (!row.drive_file_id) return c.json({ error: 'not_in_drive' }, 409);
    const config = driveConfig(c, fetcher);
    if (!config) return c.json({ error: 'photos_not_configured' }, 503);
    try {
      const url = await shareFile(c.env.DB, config, row.owner_id, row.drive_file_id, now());
      await c.env.DB.prepare(`UPDATE attachments SET drive_link = ? WHERE id = ?`).bind(url, row.id).run();
      return c.json({ url });
    } catch (err) {
      if (err instanceof DriveRefused) return c.json({ error: 'drive_refused' }, 403);
      return driveError(c, err);
    }
  });

  /** Stops sharing it: its Drive link opens it for no one but those its Drive lets in. Allowed even after a space turns encrypted. */
  app.delete('/attachments/:id/link', async (c) => {
    const userId = c.get('user').id;
    const row = await c.env.DB.prepare(
      `SELECT a.id, a.owner_id, a.drive_file_id FROM attachments a JOIN vaults v ON v.id = a.vault_id
       WHERE a.id = ? AND a.vault_id IN (${EDITABLE_VAULTS}) AND (a.owner_id = v.owner_id OR a.owner_id = ?)`,
    )
      .bind(c.req.param('id'), userId, userId)
      .first<{ id: string; owner_id: string; drive_file_id: string }>();
    if (!row) return c.json({ error: 'Not found' }, 404);
    if (row.drive_file_id) {
      const config = driveConfig(c, fetcher);
      if (!config) return c.json({ error: 'photos_not_configured' }, 503);
      try {
        await unshareFile(c.env.DB, config, row.owner_id, row.drive_file_id, now());
      } catch (err) {
        return driveError(c, err);
      }
    }
    await c.env.DB.prepare(`UPDATE attachments SET drive_link = NULL WHERE id = ?`).bind(row.id).run();
    return c.json({ ok: true });
  });

  /**
   * Deletes a photo or file in the Trash for good: claims and removes the DB row atomically (refusing if another
   * device restored or re-referenced it), then deletes from Drive only when the file belongs to this space's owner
   * or the caller (never deleting another owner's Drive file for an attachment moved out of their space).
   */
  app.delete('/attachments/:id', async (c) => {
    const id = c.req.param('id');
    const userId = c.get('user').id;
    const row = await c.env.DB.prepare(
      `SELECT attachments.owner_id, v.owner_id AS vault_owner_id, attachments.drive_file_id, attachments.trashed_at, ${IN_A_CARD} AS held
       FROM attachments JOIN vaults v ON v.id = attachments.vault_id
       WHERE attachments.id = ? AND attachments.vault_id IN (${EDITABLE_VAULTS})`,
    )
      .bind(id, userId)
      .first<{ owner_id: string; vault_owner_id: string; drive_file_id: string; trashed_at: number | null; held: number }>();
    if (!row) return c.json({ error: 'Not found' }, 404);
    // Put back on another device a moment ago, or held by an entry again.
    if (row.trashed_at === null || row.held) return c.json({ error: 'in_use' }, 409);
    const shouldDeleteDrive = !!row.drive_file_id && (row.owner_id === row.vault_owner_id || row.owner_id === userId);
    const config = shouldDeleteDrive ? driveConfig(c, fetcher) : null;
    if (shouldDeleteDrive && !config) return c.json({ error: 'photos_not_configured' }, 503);
    if (shouldDeleteDrive) {
      // Verify the Drive account is connected BEFORE deleting the DB row so disconnected users keep the item in Trash until they reconnect.
      const hasDrive = await c.env.DB.prepare(`SELECT 1 FROM drive_accounts WHERE user_id = ?`).bind(row.owner_id).first();
      if (!hasDrive) return c.json({ error: 'drive_not_connected' }, 409);
    }
    // Atomically claim the trashed, unreferenced attachment before deleting from Drive so a concurrent restore/push can't lose Drive data.
    const claimed = await c.env.DB.prepare(
      `DELETE FROM attachments
       WHERE id = ? AND trashed_at IS NOT NULL AND vault_id IN (${EDITABLE_VAULTS}) AND NOT (${IN_A_CARD})
       RETURNING owner_id, drive_file_id, erase, drive_link IS NOT NULL AS linked`,
    )
      .bind(id, userId)
      .first<{ owner_id: string; drive_file_id: string; erase: number; linked: number }>();
    if (!claimed) return c.json({ error: 'in_use' }, 409);
    await c.env.DB.batch(
      [
        PHOTOS_CHANGED('places', `SELECT vault_id FROM photo_places WHERE photo_id = ?`),
        `DELETE FROM photo_places WHERE photo_id = ?`,
        PHOTOS_CHANGED('vision', `SELECT vault_id FROM photo_vision WHERE photo_id = ?`),
        `DELETE FROM photo_vision WHERE photo_id = ?`,
      ].map((sql) => c.env.DB.prepare(sql).bind(id)),
    );
    if (shouldDeleteDrive && config) {
      const at = now();
      try {
        await deleteFile(c.env.DB, config, claimed.owner_id, claimed.drive_file_id, at, { erase: !!claimed.erase, linked: !!claimed.linked });
      } catch (err) {
        if (err instanceof DriveFailed) {
          await c.env.DB.prepare(`INSERT OR IGNORE INTO drive_deletions (owner_id, drive_file_id, queued_at, erase, linked) VALUES (?, ?, ?, ?, ?)`)
            .bind(claimed.owner_id, claimed.drive_file_id, at, claimed.erase, claimed.linked)
            .run();
          // DB deletion is already committed and Drive deletion is durably queued for background retry.
          return c.json({ ok: true });
        }
        return driveError(c, err);
      }
    }
    return c.json({ ok: true });
  });

  /** Streams a photo or file from the owner's Drive to any member of its vault, in part when a player asks for a range. */
  app.get('/attachments/:id', async (c) => {
    const userId = c.get('user').id;
    const at = now();
    // Members of its vault see a photo, and so do people a live, non-expired, non-view-once card holding it was shared with.
    const row = await c.env.DB.prepare(
      `SELECT a.id, a.owner_id, a.vault_id, a.drive_file_id, a.mime, a.size, a.sealed, a.added_by, a.place_bytes,
         (a.vault_id IN (SELECT vault_id FROM vault_access WHERE user_id = ?)) AS is_member,
         (SELECT ${SHARES_PLACES('v')} FROM vaults v WHERE v.id = a.vault_id)
           AND a.vault_id IN (SELECT vault_id FROM vault_access WHERE user_id = ?) AS shares_places FROM attachments a
       WHERE a.id = ?
         AND (a.vault_id IN (SELECT vault_id FROM vault_access WHERE user_id = ?)
              OR (a.trashed_at IS NULL
                  AND EXISTS (SELECT 1 FROM cards c JOIN card_shares s ON s.card_id = c.id
                              WHERE c.vault_id = a.vault_id
                                AND c.deleted = 0
                                AND (c.expires_at IS NULL OR c.expires_at > ?)
                                AND (CASE WHEN substr(c.payload, 1, 1) = '{' AND json_valid(c.payload) THEN COALESCE(json_extract(c.payload, '$.viewOnce'), 0) = 0 ELSE 1 END)
                                AND instr(c.payload, a.id) > 0
                                AND ${SHARED_WITH})))`,
    )
      .bind(userId, userId, c.req.param('id'), userId, at, userId, userId)
      .first<AttachmentRow & { size: number; sealed: number; added_by: string | null; place_bytes: string | null; is_member: number; shares_places: number | null }>();
    if (!row) return c.json({ error: 'Photo not found' }, 404);
    if (!row.is_member) {
      // Non-member accessing via card_shares: verify a live, non-viewOnce, non-expired shared card actually holds the
      // attachment in its media nodes AND (when version history exists) was introduced by a member of the card's vault.
      const { results: sharedCards } = await c.env.DB.prepare(
        `SELECT c.id AS card_id, c.expires_at, c.payload, v.chat_settings,
                (SELECT COUNT(*) FROM card_versions cv WHERE cv.card_id = c.id) AS version_count,
                EXISTS (SELECT 1 FROM card_shares cs2 WHERE cs2.card_id = c.id AND cs2.role = 'edit') AS has_edit_share,
                EXISTS (
                  SELECT 1 FROM card_versions cv
                  WHERE cv.card_id = c.id AND instr(cv.payload, ?) > 0
                    AND (
                      cv.author_id IS NULL
                      OR (? IS NOT NULL AND cv.author_id = ?)
                      OR EXISTS (SELECT 1 FROM vault_access m WHERE m.vault_id = c.vault_id AND m.user_id = cv.author_id)
                    )
                ) AS member_introduced
         FROM cards c
         JOIN card_shares s ON s.card_id = c.id
         JOIN vaults v ON v.id = c.vault_id
         WHERE c.vault_id = ? AND c.deleted = 0 AND instr(c.payload, ?) > 0 AND ${SHARED_WITH}`,
      )
        .bind(row.id, row.added_by, row.added_by, row.vault_id, row.id, userId, userId)
        .all<{
          card_id: string;
          expires_at: number | null;
          payload: string;
          chat_settings: string | null;
          version_count: number;
          has_edit_share: number;
          member_introduced: number;
        }>();
      const validShare = sharedCards.some((sc) => {
        if (sc.expires_at !== null && sc.expires_at <= at) return false;
        if (sc.has_edit_share && sc.version_count > 0 && !sc.member_introduced) return false;
        if (sc.payload.startsWith('e1:')) return true;
        try {
          const parsed = parsePayload(sc.payload);
          if (parsed.viewOnce) return false;
          const exp = effectiveExpiresAt(parsed, jsonColumn(sc.chat_settings, parseVaultChatSettings));
          if (exp !== null && exp <= at) return false;
          const pseudo = { ...parsed, id: sc.card_id, vaultId: row.vault_id, updatedAt: at, deleted: false, seq: 0 } as Card;
          return heldBy(pseudo).some((h) => h.id === row.id);
        } catch {
          return false;
        }
      });
      if (!validShare) return c.json({ error: 'Photo not found' }, 404);
    }
    const policy = await attachmentEphemeralPolicy(c.env.DB, row.vault_id, row.id, userId, at, row.sealed);
    if (policy.downloadBlocked) return c.json({ error: 'Photo not found' }, 404);
    const immutableCache = policy.ephemeral ? 'private, no-store' : 'private, max-age=31536000, immutable';
    const shortCache = policy.ephemeral ? 'private, no-store' : 'private, max-age=3600';
    // A report's screenshot, in the owner's Reports space, is kept with the report.
    if (!row.drive_file_id) {
      const shot = await c.env.DB.prepare(`SELECT mime, data FROM report_shots WHERE id = ?`).bind(row.id).first<{ mime: string; data: string }>();
      if (shot) {
        try {
          const bytes = Uint8Array.from(atob(shot.data), (ch) => ch.charCodeAt(0));
          return new Response(bytes as BodyInit, { headers: attachmentHeaders(shot.mime, immutableCache) });
        } catch {
          return c.json({ error: 'Photo not found' }, 404);
        }
      }
      return c.json({ error: 'Photo not found' }, 404);
    }
    const config = driveConfig(c, fetcher);
    if (!config) return c.json({ error: 'photos_not_configured' }, 503);
    // Someone else's photo (including camera RAW originals uploaded as application/octet-stream), in a space that
    // doesn't share where photos were taken, or to someone not in it: sent whole, with EXIF/XMP/RAW GPS stripped.
    const hidePlace = isOriginal(row.id) && !row.sealed && !!row.added_by && row.added_by !== userId && !row.shares_places;
    try {
      if (hidePlace) {
        const file = await downloadFile(c.env.DB, config, row.owner_id, row.drive_file_id, at);
        const bytes = await withoutPlaceFor(file).catch(() => null);
        if (!bytes) return c.json({ error: 'place_kept' }, 409);
        return new Response(bytes as BodyInit, { headers: { ...attachmentHeaders(row.mime, shortCache), 'content-length': String(bytes.length) } });
      }
      const piece = (range?: string) => downloadFile(c.env.DB, config, row.owner_id, row.drive_file_id, at, range);
      // Someone else's video, in a space that doesn't share where it was shot, or to someone not in it: the few bytes
      // that say where blanked in each piece as it goes by (since 2026-12-06).
      const hiddenTo = row.mime.startsWith('video/') && !row.sealed && !!row.added_by && row.added_by !== userId && !row.shares_places;
      const ranges = hiddenTo
        ? await videoPlaceBytes(c.env.DB, row, piece).catch((err) => {
            if (err instanceof DriveFailed || err instanceof DriveNotConnected) throw err;
            return null;
          })
        : [];
      if (!ranges) return c.json({ error: 'place_kept' }, 409);
      const file = await piece(c.req.header('range'));
      if (ranges.length) return sendAttachment(file, row.mime, shortCache, blanked(file, ranges));
      // A photo never changes under its ID, so devices may keep it unless it is view-once or disappearing.
      return sendAttachment(file, row.mime, immutableCache);
    } catch (err) {
      return driveError(c, err);
    }
  });
}
