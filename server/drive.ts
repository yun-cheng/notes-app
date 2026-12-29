import { hashToken, randomToken } from './auth';
import type { Database } from './db';
import { boundStateHash, fetchWithTimeout } from './integrationUtils';

const DRIVE_API_TIMEOUT_MS = 15_000;
const DRIVE_TRANSFER_TIMEOUT_MS = 30_000;
const DRIVE_REVOKE_TIMEOUT_MS = 5_000;

async function driveFetch(
  config: DriveConfig,
  url: string,
  init: RequestInit = {},
  timeoutMs = DRIVE_API_TIMEOUT_MS,
): Promise<Response> {
  try {
    return await fetchWithTimeout(config.fetch, url, init, timeoutMs);
  } catch (err) {
    if (
      err instanceof DriveFailed ||
      err instanceof DriveNotConnected ||
      err instanceof DriveRefused ||
      err instanceof UploadExpired
    ) {
      throw err;
    }
    throw new DriveFailed(`Google Drive request failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Photos are stored in the vault owner's Google Drive, under the drive.file scope, so the app can
 * only see files it created. The server holds the refresh token and does every Drive call, so
 * devices never handle Google tokens and members of a shared vault can see the owner's photos.
 */

export const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const FOLDER_NAME = 'Notes app photos';
const STATE_TTL = 15 * 60_000;
/** Refresh an access token this long before Google says it expires. */
const EARLY = 60_000;

export type GoogleFetch = (input: string, init?: RequestInit) => Promise<Response>;

export interface DriveConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  fetch: GoogleFetch;
}

export class DriveNotConnected extends Error {}
export class DriveFailed extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}
/** Drive won't let the file be shared by link: the account's Google Workspace forbids it, most likely. */
export class DriveRefused extends Error {}
/** Drive no longer has a resumable upload's session (a week old, or lost): it starts again from the first byte. */
export class UploadExpired extends Error {}

class DriveAuthRetry extends Error {}

async function discardBody(res: Response | null | undefined): Promise<void> {
  await res?.body?.cancel().catch(() => undefined);
}

/**
 * A state ending in one of these came from a native app, so Google's answer goes back to that app's own URL scheme
 * rather than to the web app: the released apps' `notesapp`, or the dev builds' `notesapp-dev`, installed beside them.
 */
export const APP_RETURNS = { '.app': 'notesapp', '.app-dev': 'notesapp-dev' } as const;
export type AppReturn = keyof typeof APP_RETURNS;

/** The app scheme a state asks to go back to, or null for the web app. */
export function appScheme(state: string | undefined): string | null {
  const end = state?.slice(state.lastIndexOf('.')) as AppReturn | undefined;
  return end && end in APP_RETURNS ? APP_RETURNS[end] : null;
}

export async function startConnect(
  db: Database,
  config: DriveConfig,
  userId: string,
  now: number,
  toApp: AppReturn | null = null,
  bindingNonce: string | null = null,
): Promise<string> {
  const state = randomToken() + (toApp ?? '');
  const stateHash = bindingNonce ? await boundStateHash(state, bindingNonce) : await hashToken(state);
  await db.prepare(`INSERT INTO drive_states (state_hash, user_id, expires_at) VALUES (?, ?, ?)`).bind(stateHash, userId, now + STATE_TTL).run();
  const params = new URLSearchParams({
    client_id: config.clientId,
    redirect_uri: config.redirectUri,
    response_type: 'code',
    scope: `openid email ${DRIVE_SCOPE}`,
    access_type: 'offline',
    // Google only returns a refresh token on consent, so ask every time someone connects.
    prompt: 'consent',
    include_granted_scopes: 'true',
    state,
  });
  return `https://accounts.google.com/o/oauth2/v2/auth?${params}`;
}

function emailFromIdToken(idToken: unknown): string | null {
  if (typeof idToken !== 'string') return null;
  try {
    const part = idToken.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    const claims = JSON.parse(atob(part)) as { email?: unknown };
    return typeof claims.email === 'string' ? claims.email : null;
  } catch {
    return null;
  }
}

/** Finishes connecting after Google's redirect. Returns the user it was for, or null if the state is unknown. */
export async function finishConnect(
  db: Database,
  config: DriveConfig,
  state: string,
  code: string,
  now: number,
  opts: { cookieNonce?: string | null; browserSessionUserIds?: string[] } = {},
): Promise<string | null> {
  let row: { user_id: string; expires_at: number } | null = null;
  if (opts.cookieNonce) {
    // Browser OAuth: strict CSRF cookie-bound state verification.
    row = await db
      .prepare(`DELETE FROM drive_states WHERE state_hash = ? RETURNING user_id, expires_at`)
      .bind(await boundStateHash(state, opts.cookieNonce))
      .first<{ user_id: string; expires_at: number }>();
  }
  if (!row && appScheme(state)) {
    // Native app OAuth (ASWebAuthenticationSession / Custom Tabs) cannot share an HttpOnly web binding cookie,
    // and a stale web binding cookie in Chrome Custom Tabs must not block a valid native callback.
    // Still reject cross-account phishing when the callback browser is signed into a different Notes account.
    const stateHash = await hashToken(state);
    const candidate = await db
      .prepare(`SELECT user_id, expires_at FROM drive_states WHERE state_hash = ?`)
      .bind(stateHash)
      .first<{ user_id: string; expires_at: number }>();
    if (candidate && (!opts.browserSessionUserIds?.length || opts.browserSessionUserIds.includes(candidate.user_id))) {
      row = await db
        .prepare(`DELETE FROM drive_states WHERE state_hash = ? RETURNING user_id, expires_at`)
        .bind(stateHash)
        .first<{ user_id: string; expires_at: number }>();
    }
  }
  if (!row || row.expires_at < now) return null;

  const res = await driveFetch(
    config,
    TOKEN_URL,
    {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ code, client_id: config.clientId, client_secret: config.clientSecret, redirect_uri: config.redirectUri, grant_type: 'authorization_code' }),
    },
    DRIVE_API_TIMEOUT_MS,
  );
  const tokens = (await res.json().catch(() => ({}))) as { refresh_token?: string; access_token?: string; expires_in?: number; scope?: string; id_token?: string };
  if (!res.ok || !tokens.refresh_token || !tokens.access_token) throw new DriveFailed('Google did not return tokens');
  if (!tokens.scope?.split(' ').includes(DRIVE_SCOPE)) throw new DriveFailed('Drive access was not granted');

  await db
    .prepare(
      `INSERT INTO drive_accounts (user_id, email, refresh_token, access_token, access_expires_at, folder_id, connected_at) VALUES (?, ?, ?, ?, ?, NULL, ?)
       ON CONFLICT(user_id) DO UPDATE SET email = excluded.email, refresh_token = excluded.refresh_token, access_token = excluded.access_token,
         access_expires_at = excluded.access_expires_at, connected_at = excluded.connected_at,
         -- Another Google account can't see the old account's folder: it gets its own.
         folder_id = CASE WHEN drive_accounts.email = excluded.email THEN drive_accounts.folder_id ELSE NULL END`,
    )
    .bind(row.user_id, emailFromIdToken(tokens.id_token), tokens.refresh_token, tokens.access_token, now + (tokens.expires_in ?? 3600) * 1000, now)
    .run();
  return row.user_id;
}

export async function driveStatus(db: Database, userId: string): Promise<{ connected: boolean; email: string | null }> {
  const row = await db.prepare(`SELECT email FROM drive_accounts WHERE user_id = ?`).bind(userId).first<{ email: string | null }>();
  return { connected: !!row, email: row?.email ?? null };
}

/** How much of the user's Google Drive quota is used (`about.get`, storageQuota). */
export interface DriveStorage {
  /** Bytes used across the Google account (Drive, Gmail, Google Photos), counting toward `limit`. */
  used: number;
  /** Total storage quota in bytes, or null for an unlimited Workspace account. */
  limit: number | null;
  /** Bytes used in Google Drive itself (including Drive's trash), when reported. */
  drive: number | null;
}

const quotaBytes = (v: unknown): number | null => {
  const n = typeof v === 'string' && v.trim() ? Number(v) : typeof v === 'number' ? v : NaN;
  return Number.isFinite(n) && n >= 0 ? n : null;
};

/** Reads the user's Google Drive storage quota (`about.get`). Works under `drive.file`. */
export async function driveStorage(db: Database, config: DriveConfig, userId: string, now: number): Promise<DriveStorage> {
  return withDriveAuth(db, config, userId, now, async (token) => {
    const res = await driveFetch(
      config,
      'https://www.googleapis.com/drive/v3/about?fields=storageQuota',
      { headers: { authorization: `Bearer ${token}` } },
      DRIVE_API_TIMEOUT_MS,
    );
    if (res.status === 401) {
      await discardBody(res);
      throw new DriveAuthRetry();
    }
    const body = (await res.json().catch(() => ({}))) as {
      storageQuota?: { usage?: string; limit?: string; usageInDrive?: string; usageInDriveTrash?: string };
    };
    if (!res.ok || !body.storageQuota) throw new DriveFailed(`Reading Drive storage failed with ${res.status}`, res.status);
    const used = quotaBytes(body.storageQuota.usage);
    if (used === null) throw new DriveFailed('Drive returned no storage usage');
    const limit = quotaBytes(body.storageQuota.limit);
    const inDrive = quotaBytes(body.storageQuota.usageInDrive);
    const inTrash = quotaBytes(body.storageQuota.usageInDriveTrash);
    return { used, limit: limit && limit > 0 ? limit : null, drive: inDrive !== null ? inDrive + (inTrash ?? 0) : null };
  });
}

export async function disconnect(db: Database, config: DriveConfig | null, userId: string): Promise<void> {
  const row = await db.prepare(`DELETE FROM drive_accounts WHERE user_id = ? RETURNING refresh_token`).bind(userId).first<{ refresh_token: string }>();
  if (row && config) {
    // Best effort: the connection is gone from this app either way.
    const res = await driveFetch(
      config,
      `https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(row.refresh_token)}`,
      { method: 'POST' },
      DRIVE_REVOKE_TIMEOUT_MS,
    ).catch(() => null);
    await discardBody(res);
  }
}

interface Account {
  refresh_token: string;
  access_token: string | null;
  access_expires_at: number | null;
  folder_id: string | null;
}

/** A current access token for this user's Drive, refreshing it when needed (or after an upstream 401). */
async function accessToken(
  db: Database,
  config: DriveConfig,
  userId: string,
  now: number,
  failedToken?: string,
): Promise<{ token: string; account: Account }> {
  const account = await db
    .prepare(`SELECT refresh_token, access_token, access_expires_at, folder_id FROM drive_accounts WHERE user_id = ?`)
    .bind(userId)
    .first<Account>();
  if (!account) throw new DriveNotConnected('Google Drive is not connected');
  if (account.access_token && account.access_token !== failedToken && (account.access_expires_at ?? 0) - EARLY > now) {
    return { token: account.access_token, account };
  }

  const res = await driveFetch(
    config,
    TOKEN_URL,
    {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ refresh_token: account.refresh_token, client_id: config.clientId, client_secret: config.clientSecret, grant_type: 'refresh_token' }),
    },
    DRIVE_API_TIMEOUT_MS,
  );
  const body = (await res.json().catch(() => ({}))) as { access_token?: string; expires_in?: number; error?: string };
  if (body.error === 'invalid_grant') {
    // The user revoked access in their Google account.
    await db.prepare(`DELETE FROM drive_accounts WHERE user_id = ? AND refresh_token = ?`).bind(userId, account.refresh_token).run();
    throw new DriveNotConnected('Google Drive access was revoked');
  }
  if (!res.ok || !body.access_token) throw new DriveFailed('Refreshing the Drive token failed', res.status);
  await db
    .prepare(`UPDATE drive_accounts SET access_token = ?, access_expires_at = ? WHERE user_id = ? AND refresh_token = ?`)
    .bind(body.access_token, now + (body.expires_in ?? 3600) * 1000, userId, account.refresh_token)
    .run();
  return { token: body.access_token, account };
}

/** Runs a Drive operation with automatic single-retry forced refresh on upstream HTTP 401. */
async function withDriveAuth<T>(
  db: Database,
  config: DriveConfig,
  userId: string,
  now: number,
  op: (token: string, account: Account) => Promise<T>,
): Promise<T> {
  const first = await accessToken(db, config, userId, now);
  try {
    return await op(first.token, first.account);
  } catch (err) {
    if (!(err instanceof DriveAuthRetry)) throw err;
    const second = await accessToken(db, config, userId, now, first.token);
    try {
      return await op(second.token, second.account);
    } catch (retryErr) {
      if (retryErr instanceof DriveAuthRetry) throw new DriveFailed('Google Drive rejected authorization (401)', 401);
      throw retryErr;
    }
  }
}

async function folder(db: Database, config: DriveConfig, userId: string, token: string, account: Account): Promise<string> {
  if (account.folder_id) return account.folder_id;
  const res = await driveFetch(
    config,
    'https://www.googleapis.com/drive/v3/files?fields=id',
    {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ name: FOLDER_NAME, mimeType: 'application/vnd.google-apps.folder' }),
    },
    DRIVE_API_TIMEOUT_MS,
  );
  if (res.status === 401) {
    await discardBody(res);
    throw new DriveAuthRetry();
  }
  const body = (await res.json().catch(() => ({}))) as { id?: string };
  if (!res.ok || !body.id) throw new DriveFailed('Creating the photos folder failed', res.status);
  // Two first uploads at once both make a folder. The first one saved is kept, and the other removed.
  const kept = await db
    .prepare(`UPDATE drive_accounts SET folder_id = coalesce(folder_id, ?) WHERE user_id = ? AND refresh_token = ? RETURNING folder_id`)
    .bind(body.id, userId, account.refresh_token)
    .first<{ folder_id: string }>();
  if (!kept) throw new DriveNotConnected('Drive was disconnected');
  if (kept.folder_id !== body.id) {
    const del = await driveFetch(
      config,
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(body.id)}`,
      { method: 'DELETE', headers: { authorization: `Bearer ${token}` } },
      DRIVE_API_TIMEOUT_MS,
    ).catch(() => null);
    await discardBody(del);
  }
  return kept.folder_id;
}

/** Clears a stale cached folder ID (e.g. if the user deleted "Notes app photos" in Drive) and recreates it. */
async function resetDeletedFolder(
  db: Database,
  config: DriveConfig,
  userId: string,
  token: string,
  account: Account,
  staleFolderId: string,
): Promise<string> {
  await db
    .prepare(`UPDATE drive_accounts SET folder_id = NULL WHERE user_id = ? AND folder_id = ?`)
    .bind(userId, staleFolderId)
    .run();
  return folder(db, config, userId, token, { ...account, folder_id: null });
}

/** Uploads a file to the user's photos folder and returns its Drive ID. */
export async function uploadFile(db: Database, config: DriveConfig, userId: string, file: { name: string; mime: string; bytes: ArrayBuffer }, now: number): Promise<string> {
  return withDriveAuth(db, config, userId, now, async (token, account) => {
    const attempt = async (parent: string) => {
      const boundary = `notes-${randomToken()}`;
      const metadata = JSON.stringify({ name: file.name, parents: [parent] });
      const body = new Blob([
        `--${boundary}\r\ncontent-type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n--${boundary}\r\ncontent-type: ${file.mime}\r\n\r\n`,
        file.bytes,
        `\r\n--${boundary}--`,
      ]);
      return driveFetch(
        config,
        'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id',
        {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': `multipart/related; boundary=${boundary}` },
          body: await body.arrayBuffer(),
        },
        DRIVE_TRANSFER_TIMEOUT_MS,
      );
    };
    const hadCachedFolder = !!account.folder_id;
    let parent = await folder(db, config, userId, token, account);
    let res = await attempt(parent);
    if (res.status === 404 && hadCachedFolder) {
      await discardBody(res);
      parent = await resetDeletedFolder(db, config, userId, token, account, parent);
      res = await attempt(parent);
    }
    if (res.status === 401) {
      await discardBody(res);
      throw new DriveAuthRetry();
    }
    const result = (await res.json().catch(() => ({}))) as { id?: string };
    if (!res.ok || !result.id) throw new DriveFailed(`Drive upload failed with ${res.status}`, res.status);
    return result.id;
  });
}

/** Where a resumable upload is: how many bytes Drive has, or, once it has them all, the file's Drive ID. */
export type UploadProgress = { next: number } | { fileId: string };

/**
 * Starts a resumable upload of a file `size` bytes long into the user's photos folder, for a big one (a video) sent
 * in pieces, and returns the session's address to send them to. Only the server keeps it: it's all a piece needs.
 */
export async function startUpload(db: Database, config: DriveConfig, userId: string, file: { name: string; mime: string; size: number }, now: number): Promise<string> {
  return withDriveAuth(db, config, userId, now, async (token, account) => {
    const attempt = (parent: string) =>
      driveFetch(
        config,
        'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id',
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${token}`,
            'content-type': 'application/json; charset=UTF-8',
            'x-upload-content-type': file.mime,
            'x-upload-content-length': String(file.size),
          },
          body: JSON.stringify({ name: file.name, parents: [parent] }),
        },
        DRIVE_API_TIMEOUT_MS,
      );
    const hadCachedFolder = !!account.folder_id;
    let parent = await folder(db, config, userId, token, account);
    let res = await attempt(parent);
    if (res.status === 404 && hadCachedFolder) {
      await discardBody(res);
      parent = await resetDeletedFolder(db, config, userId, token, account, parent);
      res = await attempt(parent);
    }
    const session = res.headers.get('location');
    const status = res.status;
    const ok = res.ok;
    await discardBody(res);
    if (status === 401) throw new DriveAuthRetry();
    if (!ok || !session?.startsWith('https://www.googleapis.com/')) throw new DriveFailed(`Starting a Drive upload failed with ${status}`, status);
    return session;
  });
}

/**
 * Sends the piece of a resumable upload from byte `start` on, or with no bytes asks Drive how far it got. Throws
 * `UploadExpired` once Drive has dropped the session.
 */
export async function sendPiece(
  db: Database,
  config: DriveConfig,
  userId: string,
  now: number,
  session: string,
  total: number,
  piece: { start: number; bytes: ArrayBuffer } | null,
): Promise<UploadProgress> {
  return withDriveAuth(db, config, userId, now, async (token) => {
    const range = piece && piece.bytes.byteLength ? `bytes ${piece.start}-${piece.start + piece.bytes.byteLength - 1}/${total}` : `bytes */${total}`;
    const res = await driveFetch(
      config,
      session,
      { method: 'PUT', headers: { authorization: `Bearer ${token}`, 'content-range': range }, body: piece?.bytes.byteLength ? piece.bytes : null },
      DRIVE_TRANSFER_TIMEOUT_MS,
    );
    if (res.status === 401) {
      await discardBody(res);
      throw new DriveAuthRetry();
    }
    if (res.status === 308) {
      // "bytes=0-1048575": what it has so far, if anything.
      const have = /bytes=0-(\d+)/.exec(res.headers.get('range') ?? '');
      await discardBody(res);
      return { next: have ? Number(have[1]) + 1 : 0 };
    }
    if (res.status === 404 || res.status === 410) {
      await discardBody(res);
      throw new UploadExpired('Drive dropped the upload');
    }
    const body = (await res.json().catch(() => ({}))) as { id?: string };
    if (!res.ok || !body.id) throw new DriveFailed(`Drive upload failed with ${res.status}`, res.status);
    return { fileId: body.id };
  });
}

const DRIVE_FILE_ID_RE = /^[\w-]+$/;

function assertDriveFileId(fileId: string): void {
  if (!fileId || !DRIVE_FILE_ID_RE.test(fileId)) {
    throw new DriveFailed('Invalid Drive file ID');
  }
}

/** The file's bytes, or with `range` (a request's Range header) just those, as Drive sends them (206). */
export async function downloadFile(db: Database, config: DriveConfig, userId: string, fileId: string, now: number, range?: string | null): Promise<Response> {
  assertDriveFileId(fileId);
  return withDriveAuth(db, config, userId, now, async (token) => {
    const headers: Record<string, string> = { authorization: `Bearer ${token}` };
    if (range && /^bytes=\d*-\d*$/.test(range)) headers.range = range;
    const res = await driveFetch(
      config,
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`,
      { headers },
      DRIVE_TRANSFER_TIMEOUT_MS,
    );
    if (res.status === 401) {
      await discardBody(res);
      throw new DriveAuthRetry();
    }
    if (!res.ok) {
      await discardBody(res);
      throw new DriveFailed(`Drive download failed with ${res.status}`, res.status);
    }
    return res;
  });
}

/**
 * Takes a file out of the owner's Drive: to Drive's own trash, where a mistake can still be undone for 30 days, or with
 * `erase` for good, for what was only ever to be seen once or for a while. One already gone is fine. Drive's trash still
 * opens a file by its link, so one `linked` stops being shared first.
 */
export async function deleteFile(db: Database, config: DriveConfig, userId: string, fileId: string, now: number, { erase, linked }: { erase: boolean; linked: boolean }): Promise<void> {
  if (linked && !erase) await unshareFile(db, config, userId, fileId, now);
  assertDriveFileId(fileId);
  await withDriveAuth(db, config, userId, now, async (token) => {
    const res = await driveFetch(
      config,
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}${erase ? '' : '?fields=id'}`,
      erase
        ? { method: 'DELETE', headers: { authorization: `Bearer ${token}` } }
        : { method: 'PATCH', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: '{"trashed":true}' },
      DRIVE_API_TIMEOUT_MS,
    );
    const status = res.status;
    const ok = res.ok;
    await discardBody(res);
    if (status === 401) throw new DriveAuthRetry();
    if (!ok && status !== 404 && status !== 410) throw new DriveFailed(`Drive delete failed with ${status}`, status);
  });
}

/**
 * Lets anyone with the file's Drive link open it, and returns the link. Under drive.file the app may share only the
 * files it made, which is every one here. Doing it again is fine: Drive keeps one such permission.
 */
export async function shareFile(db: Database, config: DriveConfig, userId: string, fileId: string, now: number): Promise<string> {
  assertDriveFileId(fileId);
  return withDriveAuth(db, config, userId, now, async (token) => {
    const file = `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}`;
    const res = await driveFetch(
      config,
      `${file}/permissions?fields=id`,
      {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ role: 'reader', type: 'anyone' }),
      },
      DRIVE_API_TIMEOUT_MS,
    );
    const status = res.status;
    const ok = res.ok;
    await discardBody(res);
    if (status === 401) throw new DriveAuthRetry();
    if (status === 403) throw new DriveRefused('Drive would not share the file by link');
    if (!ok) throw new DriveFailed(`Sharing on Drive failed with ${status}`, status);
    const got = await driveFetch(config, `${file}?fields=webViewLink`, { headers: { authorization: `Bearer ${token}` } }, DRIVE_API_TIMEOUT_MS);
    if (got.status === 401) {
      await discardBody(got);
      throw new DriveAuthRetry();
    }
    const body = (await got.json().catch(() => ({}))) as { webViewLink?: string };
    if (!got.ok || !body.webViewLink?.startsWith('https://')) throw new DriveFailed('Drive gave no link', got.status);
    return body.webViewLink;
  });
}

/** Stops anyone opening the file by its Drive link. One not shared, or gone, is fine. */
export async function unshareFile(db: Database, config: DriveConfig, userId: string, fileId: string, now: number): Promise<void> {
  assertDriveFileId(fileId);
  await withDriveAuth(db, config, userId, now, async (token) => {
    const res = await driveFetch(
      config,
      `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}/permissions/anyoneWithLink`,
      {
        method: 'DELETE',
        headers: { authorization: `Bearer ${token}` },
      },
      DRIVE_API_TIMEOUT_MS,
    );
    const status = res.status;
    const ok = res.ok;
    await discardBody(res);
    if (status === 401) throw new DriveAuthRetry();
    if (!ok && status !== 404 && status !== 410) throw new DriveFailed(`Stopping the Drive link failed with ${status}`, status);
  });
}
