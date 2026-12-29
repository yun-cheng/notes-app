import type { ReminderBrowser } from '../reminders/sealed';
import { deviceName } from '../domain/device';
import type { CalendarEvent } from '../domain/calendarImport';
import type { ChatFolder } from '../domain/chatFolders';
import type { StoredAttachment } from '../domain/attachments';
import type { AiSessionMinutes, TempAiAccess } from '../domain/privacyTiers';
import type { AiAccess, CardRecord, FeedPlatform, JSONNode, Vault } from '../domain/types';
import type { PhotoRecord, PhotoTransport, UploadResult } from '../photos/types';
import type { PlacesApi } from '../photos/places';
import type { VisionAnalyzeResult, VisionApi, VisionRow } from '../photos/vision';
import type { VaultChanges } from '../storage/vaultOps';
import { SyncAuthExpired, SyncHttpError, SyncOffline, type SyncTransport } from './engine';
import type { Account, AccountSummary, AiActivityResponse, AiAppsResponse, ChatPrivacy, ClearSpaceFeedsResponse, ConfigResponse, CreateSpaceFeedResponse, DraftChange, DraftsResponse, EnrichFeedDigestResponse, EntryReminderItem, EntryReminderScope, EntryRemindersResponse, FeedAskResponse, FeedBriefingResponse, FeedBriefingWindow, FeedDigestStateResponse, FeedFeedbackBatchResponse, FeedFeedbackResponse, FeedFeedbackSignal, FeedFetchLogItem, FeedFetchLogKind, FeedReadChange, FeedReadsResponse, FeedTasteProfile, FeedTasteResponse, InviteLinkPreview, JoinInviteResult, LinkPreview, PttCommentsResponse, PttCommentsSummaryResponse, PullResponse, PushResponse, RecentVersionsResponse, RefetchFeedCardResponse, ScheduledCardItem, ServerBatchTranslation, ServerTranscript, ServerTranslation, SessionInfo, SharedResponse, ShortMediaResolveResponse, SignedInAccounts, SpaceFeedItem, SpaceFeedKind, SpaceFeedListResponse, SpaceFeedLogsResponse, SpacePresenceResponse, SyncSpaceFeedResponse, TranslateUsage, TranslationsResponse, VaultInviteLink, VaultPeople, VersionResponse, VersionsResponse } from './protocol';
import type { MemberRole } from '../domain/chatSettings';
import type { NotifyMode } from '../domain/notifications';
import type { SettingsChange } from '../domain/settingsChanges';
import type { SpaceEvent } from '../domain/spaceEvents';
import type { FullReport, NewReport, NewShot, Report, ReportsSummary } from '../domain/reports';
import { APP_HEADER, PAUSED_HEADER, type PausedVersions, type PausePlatform } from '../domain/appVersions';
import { APP_VERSION } from '../domain/appVersion';
import { heardPaused } from '../state/appPaused';
import { note, plainRequest } from '../state/trail';
export type { VaultPeople } from './protocol';

let requestAccount: string | null = null;

/**
 * The account this tab's requests are for. A browser can be signed in to several, and the server answers each
 * request as the one it names, so two tabs on different accounts never mix their notes.
 */
export function setRequestAccount(id: string | null) {
  requestAccount = id;
}

/** The account currently active for API requests in this tab. */
export function getRequestAccount(): string | null {
  return requestAccount;
}

/** Calls the API: `SyncOffline` when the server can't be reached, `SyncAuthExpired` when signed out, else the response. */
async function rawRequest(path: string, init?: RequestInit, boundAccount?: string | null): Promise<Response> {
  const headers = new Headers(init?.headers);
  const acct = boundAccount !== undefined ? boundAccount : requestAccount;
  if (acct) headers.set('X-Account', acct);
  headers.set(APP_HEADER, `web ${APP_VERSION}`);
  try {
    const res = await fetch(`/api${path}`, { credentials: 'same-origin', ...init, headers });
    heardPaused(res.headers.get(PAUSED_HEADER));
    if (!res.ok) note('request', `${init?.method ?? 'GET'} ${plainRequest(path)} answered ${res.status}`);
    if (res.status === 401) throw new SyncAuthExpired('Not signed in');
    return res;
  } catch (err) {
    if (err instanceof SyncAuthExpired) throw err;
    // One given up on (a page left) isn't a failure.
    if (!init?.signal?.aborted) note('request', `${init?.method ?? 'GET'} ${plainRequest(path)} didn’t get through`);
    throw new SyncOffline('The server could not be reached');
  }
}

/** A JSON request to the API. Other failures than `rawRequest`'s throw a `SyncHttpError`. */
async function request<T>(path: string, init?: RequestInit, boundAccount?: string | null): Promise<T> {
  const res = await rawRequest(path, { ...init, headers: { 'content-type': 'application/json', ...init?.headers } }, boundAccount);
  if (!res.ok) throw new SyncHttpError(res.status, `Request to ${path} failed with status ${res.status}`);
  return (await res.json()) as T;
}

/** Says which device a request comes from, so history can tell this device's changes from the others'. */
const deviceHeaders = (deviceId: string) => ({
  'content-type': 'application/json',
  'X-Device-Id': deviceId,
  'X-Device-Name': deviceName(navigator.userAgent, navigator.maxTouchPoints),
});

export const httpTransport = (deviceId: () => Promise<string>, accountId?: string | null): SyncTransport => ({
  push: async (records: CardRecord[]) =>
    (await request<PushResponse>('/sync/push', { method: 'POST', headers: deviceHeaders(await deviceId()), body: JSON.stringify({ records }) }, accountId)).results,
  pull: (since) => request<PullResponse>(`/sync/pull?since=${since}`, undefined, accountId),
  vaults: async () => (await request<SessionInfo>('/me', undefined, accountId)).vaults,
  shared: () => request<SharedResponse>('/shared', undefined, accountId),
  createVault: (input) => request<Vault>('/vaults', { method: 'POST', body: JSON.stringify(input) }, accountId),
  updateVault: (id, changes) => request<Vault>(`/vaults/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(changes) }, accountId),
  updateAiDefaultAccess: (default_access) =>
    request<{ default_access: AiAccess; vaults: Vault[] }>('/ai/settings', { method: 'PATCH', body: JSON.stringify({ default_access }) }, accountId),
  saveChatFolders: (folders) => request<{ folders: ChatFolder[] }>('/chat-folders', { method: 'PUT', body: JSON.stringify({ folders }) }, accountId),
});

export const fetchConfig = () => request<ConfigResponse>('/config');

/** What a web page says about itself, read by the server. The address goes in the body, not the query string. */
export const fetchLinkPreview = (url: string) => request<LinkPreview>('/unfurl', { method: 'POST', body: JSON.stringify({ url }) });

/**
 * A picture on the web, fetched by the server, since most sites don't let a page fetch their pictures. Throws an
 * error that says what went wrong.
 */
export async function fetchWebPicture(url: string): Promise<Blob> {
  const res = await rawRequest('/fetch-image', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ url }) });
  if (res.ok) return res.blob();
  const error = ((await res.json().catch(() => ({}))) as { error?: string }).error;
  throw new Error(error ?? "That picture couldn't be brought in.");
}

async function parseLimitUsage(res: Response): Promise<TranslateUsage | undefined> {
  try {
    const body = (await res.json()) as { usage?: TranslateUsage };
    return body?.usage && typeof body.usage.used === 'number' && typeof body.usage.limit === 'number' ? body.usage : undefined;
  } catch {
    return undefined;
  }
}

/** Fetches the current account's daily server translation usage & limit (`GET /api/translate/usage`). */
export async function fetchTranslateUsage(): Promise<TranslateUsage> {
  const res = await rawRequest('/translate/usage');
  if (!res.ok) throw new Error(`Loading translation usage failed with status ${res.status}`);
  return (await res.json()) as TranslateUsage;
}

/**
 * What an entry's bubble shows, translated by the server into `to`, or into `otherwise` when it's in `to` already.
 * The server turns down an entry in an encrypted vault.
 */
export async function translateOnServer(
  cardId: string,
  pieces: string[],
  to: string,
  otherwise?: string,
  vaultId?: string,
): Promise<ServerTranslation | { kind: 'limit'; usage?: TranslateUsage }> {
  const res = await rawRequest('/translate', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ cardId, pieces, to, otherwise, ...(vaultId ? { vaultId } : {}) }),
  });
  // This account's translations for today are used up.
  if (res.status === 429) return { kind: 'limit', usage: await parseLimitUsage(res) };
  if (!res.ok) throw new Error(`Translating failed with status ${res.status}`);
  return (await res.json()) as ServerTranslation;
}

export async function translateBatchOnServer(
  items: { cardId: string; pieces: string[] }[],
  to: string,
  vaultId?: string,
  skipLangs?: readonly string[],
): Promise<ServerBatchTranslation | { kind: 'limit'; usage?: TranslateUsage }> {
  const res = await rawRequest('/translate/batch', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      to,
      items,
      ...(vaultId ? { vaultId } : {}),
      ...(skipLangs?.length ? { skipLangs } : {}),
    }),
  });
  if (res.status === 429) return { kind: 'limit', usage: await parseLimitUsage(res) };
  if (!res.ok) throw new Error(`Batch translating failed with status ${res.status}`);
  return (await res.json()) as ServerBatchTranslation;
}

/** Translates unsaved composer text ("translate as you send"). Nothing is persisted on the server. */
export async function translateTextOnServer(
  pieces: string[],
  to: string,
): Promise<ServerTranslation | { kind: 'limit'; usage?: TranslateUsage }> {
  const res = await rawRequest('/translate/text', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ pieces, to }) });
  if (res.status === 429) return { kind: 'limit', usage: await parseLimitUsage(res) };
  if (!res.ok) throw new Error(`Translating text failed with status ${res.status}`);
  return (await res.json()) as ServerTranslation;
}

/** Fetches durable saved translations from D1 (for a single space or incrementally across all readable spaces). */
export async function fetchTranslations({
  vaultId,
  to,
  since,
  limit,
}: {
  vaultId?: string;
  to?: string;
  since?: number;
  limit?: number;
} = {}): Promise<TranslationsResponse> {
  const params = new URLSearchParams();
  if (vaultId) params.set('vault', vaultId);
  if (to) params.set('to', to);
  if (since && since > 0) params.set('since', String(since));
  if (limit && limit > 0) params.set('limit', String(limit));
  const qs = params.toString();
  return request<TranslationsResponse>(`/translations${qs ? `?${qs}` : ''}`);
}

export const signInWithGoogle = (credential: string) =>
  request<SessionInfo>('/auth/google', { method: 'POST', body: JSON.stringify({ credential }) });

/** Signs this tab's account out. Returns the accounts still signed in on this browser. */
export const signOutOfServer = async () => (await request<SignedInAccounts>('/auth/logout', { method: 'POST', body: '{}' })).accounts;

/** What deleting this account would take, for the confirmation. */
export const fetchAccountSummary = () => request<AccountSummary>('/account/summary');

/** Deletes this account and everything it owns. Gives the accounts still signed in; throws a sentence saying what went wrong. */
export async function deleteAccountOnServer(email: string): Promise<Account[]> {
  const res = await rawRequest('/account/delete', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email }) });
  if (res.ok) return ((await res.json()) as SignedInAccounts).accounts;
  const error = ((await res.json().catch(() => ({}))) as { error?: string }).error;
  throw new Error(error ?? "The account couldn't be deleted. Try again.");
}

/** The accounts signed in on this browser, newest sign-in first. */
export const fetchSignedInAccounts = async () => (await request<SignedInAccounts>('/auth/accounts')).accounts;

export type { VaultChanges };

export const createVault = (input: VaultChanges) => request<Vault>('/vaults', { method: 'POST', body: JSON.stringify(input) });

export const updateVault = (id: string, changes: VaultChanges) =>
  request<Vault>(`/vaults/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(changes) });

/** Crash-safe E2EE decryption: uploads decrypted card batches while `vaults.encryption` stays intact on the server. */
export const decryptVaultCards = (id: string, records: { id: string; payload: string; updated_at: number; seq?: number }[]) =>
  request<{ ok: boolean; count: number; records?: { id: string; seq: number; updated_at: number }[] }>(
    `/vaults/${encodeURIComponent(id)}/decrypt-cards`,
    { method: 'POST', body: JSON.stringify({ records }) },
  );

export const fetchVersions = async (cardId: string) =>
  (await request<VersionsResponse>(`/cards/${encodeURIComponent(cardId)}/versions`)).versions;

export const fetchVersion = (cardId: string, versionId: number) =>
  request<VersionResponse>(`/cards/${encodeURIComponent(cardId)}/versions/${versionId}`);

/** A page of the newest versions of every card, with what each replaced. `before` is the `next` of the page before. */
export const fetchRecentVersions = (deviceId: string, before?: string | null) =>
  request<RecentVersionsResponse>(`/versions${before ? `?before=${encodeURIComponent(before)}` : ''}`, { headers: deviceHeaders(deviceId) });

/** Closes the card's newest version, so a restore shows up as its own entry. */
export const sealVersions = (cardId: string) => request<unknown>(`/cards/${encodeURIComponent(cardId)}/versions/seal`, { method: 'POST', body: '{}' });

export const fetchOAuthClient = (clientId: string, redirectUri: string) =>
  request<{ name: string; redirect_host: string }>(`/oauth/client?${new URLSearchParams({ client_id: clientId, redirect_uri: redirectUri })}`);

/** Approves or declines an AI app's request. Returns where to send the browser next. */
export const answerOAuth = async (params: Record<string, string>, approve: boolean) =>
  (await request<{ redirect: string }>('/oauth/authorize', { method: 'POST', body: JSON.stringify({ ...params, approve }) })).redirect;

export const fetchAiApps = async (): Promise<{ apps: AiAppsResponse['apps']; default_access: AiAccess; settings: boolean }> => {
  const res = await request<AiAppsResponse>('/ai/apps');
  return { apps: res.apps, default_access: res.default_access ?? 'write', settings: !!res.settings };
};

/** Recent card edits and settings changes made by AI apps on this account's behalf. Pass limit=0 for 7-day counts only. */
export const fetchAiActivity = (appName?: string, limit?: number) => {
  const params = new URLSearchParams();
  if (appName) params.set('app', appName);
  if (limit !== undefined) params.set('limit', String(limit));
  const qs = params.toString();
  return request<AiActivityResponse>(`/ai/activity${qs ? `?${qs}` : ''}`);
};

/** Whether AI apps may change this account's settings. */
export const updateAiSettingsAllowed = (settings: boolean) => request<{ settings: boolean }>('/ai/settings', { method: 'PATCH', body: JSON.stringify({ settings }) });

/** What was changed in settings: a space's with this member's own there, or (no space) all of this account's. */
export const fetchSettingsHistory = (vaultId?: string) =>
  request<{ changes: SettingsChange[] }>(`/settings-history${vaultId ? `?vault=${encodeURIComponent(vaultId)}` : ''}`);

/** The account's default for its shared spaces' notifications. */
export const updateNotifyDefault = (mode: NotifyMode) => request<{ mode: NotifyMode }>('/notify-default', { method: 'PUT', body: JSON.stringify({ mode }) });

export const updateAiDefaultAccess = (default_access: AiAccess) =>
  request<{ default_access: AiAccess; vaults: Vault[] }>('/ai/settings', { method: 'PATCH', body: JSON.stringify({ default_access }) });

export const saveChatFolders = (folders: ChatFolder[]) =>
  request<{ folders: ChatFolder[] }>('/chat-folders', { method: 'PUT', body: JSON.stringify({ folders }) });

export const disconnectAiApp = (id: string) => request<unknown>(`/ai/apps/${encodeURIComponent(id)}`, { method: 'DELETE' });

export interface DriveStatus {
  configured: boolean;
  connected: boolean;
  email: string | null;
}

export interface DriveStorage {
  used: number;
  limit: number | null;
  drive: number | null;
}

export interface DriveStorageStatus extends DriveStatus {
  storage: DriveStorage | null;
  appBytes: number;
  failed?: boolean;
}

export const fetchDriveStorage = () => request<DriveStorageStatus>('/drive/storage');

/** Where to send the browser to approve Drive access at Google. */
export const startDriveConnect = async () => (await request<{ url: string }>('/drive/connect', { method: 'POST', body: '{}' })).url;

export const disconnectDrive = () => request<unknown>('/drive', { method: 'DELETE' });


/** A file bigger than this goes up in pieces, which can pick up where they left off; Drive takes up to 5 MB whole. */
const WHOLE_BYTES = 5 * 1024 * 1024;
/** Each piece: a multiple of 256 KB, as Drive wants, small enough for the server to pass on at once. */
const PIECE_BYTES = 8 * 1024 * 1024;

/** What a refused upload means for the rest: Drive to connect, storage not set up, or this one turned down. */
async function refused(res: Response): Promise<UploadResult> {
  const error = ((await res.clone().json().catch(() => ({}))) as { error?: string }).error;
  if (error === 'drive_not_connected') return 'needs_drive';
  if (error === 'photos_not_configured') return 'not_configured';
  if (res.status >= 500) throw new Error(`Upload failed with ${res.status}`);
  return 'rejected';
}

/**
 * A big file, in pieces: the server says where to start (0, or as far as Drive got before), then takes each piece
 * and says where the next starts, until it has it all. An upload Drive has dropped (a week old) starts again.
 */
async function uploadInPieces(
  photo: PhotoRecord,
  query: URLSearchParams,
  sent?: (done: number) => void,
  accountId?: string | null,
): Promise<UploadResult> {
  const id = encodeURIComponent(photo.id);
  const size = photo.blob.size;
  query.set('size', String(size));
  for (let tries = 0; tries < 2; tries++) {
    let res = await rawRequest(`/attachments/${id}/upload?${query}`, { method: 'POST', headers: { 'content-type': photo.mime } }, accountId);
    if (!res.ok) return refused(res);
    let at = ((await res.json()) as { next?: number; id?: string }).next;
    while (typeof at === 'number') {
      sent?.(at / size);
      const end = Math.min(size, at + PIECE_BYTES);
      res = await rawRequest(
        `/attachments/${id}/upload`,
        { method: 'PUT', body: photo.blob.slice(at, end), headers: { 'content-range': `bytes ${at}-${end - 1}/${size}` } },
        accountId,
      );
      const body = (await res.clone().json().catch(() => ({}))) as { next?: number; id?: string; error?: string };
      if (res.status === 409 && body.error === 'upload_expired') break;
      if (!res.ok) return refused(res);
      if (body.id) return 'ok';
      at = body.next;
    }
    if (at === undefined) return 'ok';
  }
  throw new Error('The upload kept being dropped');
}

export const photoTransportFor = (accountId?: string | null): PhotoTransport => ({
  async upload(photo, sent) {
    const query = new URLSearchParams({ vault: photo.vaultId });
    // A sealed one says nothing of what it is: its name, type and shape are sealed in it.
    if (photo.sealed) query.set('sealed', '1');
    else if (photo.file) {
      query.set('kind', 'file');
      query.set('name', photo.file.name);
    }
    if (!photo.sealed) {
      if (photo.width) query.set('w', String(photo.width));
      if (photo.height) query.set('h', String(photo.height));
      if (photo.duration) query.set('d', String(photo.duration));
    }
    if ((photo.file || photo.sealed) && photo.blob.size > WHOLE_BYTES) return uploadInPieces(photo, query, sent, accountId);
    const res = await rawRequest(`/attachments/${encodeURIComponent(photo.id)}?${query}`, { method: 'PUT', body: photo.blob, headers: { 'content-type': photo.mime } }, accountId);
    return res.ok ? 'ok' : refused(res);
  },
  async download(id) {
    const res = await rawRequest(`/attachments/${encodeURIComponent(id)}`, undefined, accountId);
    if (res.ok) return res.blob();
    if (res.status === 404 || res.status === 409 || res.status === 503) return null;
    throw new Error(`Photo download failed with ${res.status}`);
  },
  async start(id, bytes) {
    const res = await rawRequest(`/attachments/${encodeURIComponent(id)}`, { headers: { range: `bytes=0-${bytes - 1}` } }, accountId);
    if (res.ok) return new Uint8Array(await res.arrayBuffer()).slice(0, bytes);
    if (res.status === 404 || res.status === 409 || res.status === 503) return null;
    throw new Error(`Photo download failed with ${res.status}`);
  },
  address(id) {
    // A player can't send the account's header, so it goes in the address.
    const acct = accountId !== undefined ? accountId : requestAccount;
    return `/api/attachments/${encodeURIComponent(id)}${acct ? `?account=${encodeURIComponent(acct)}` : ''}`;
  },
});

export const photoTransport: PhotoTransport = photoTransportFor();

/** Where photos were taken, kept apart from the entries (`PhotoPlaces`): this account's, and those others share. */
export const placesApiFor = (accountId?: string | null): PlacesApi => ({
  list: (version) => request(`/photo-places${version ? `?version=${version}` : ''}`, undefined, accountId),
  put: async (photoId, vault, data) => {
    const res = await rawRequest(
      `/photo-places/${encodeURIComponent(photoId)}`,
      { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ vault, data }) },
      accountId,
    );
    if (!res.ok) {
      const error = ((await res.json().catch(() => ({}))) as { error?: string }).error;
      throw new SyncHttpError(res.status, error ?? `Request to /photo-places/${photoId} failed with status ${res.status}`);
    }
  },
  remove: async (photoId) => void (await request<unknown>(`/photo-places/${encodeURIComponent(photoId)}`, { method: 'DELETE' }, accountId)),
});

export const placesApi: PlacesApi = placesApiFor();

/** What Workers AI recognized inside non-encrypted photos (`PhotoVisionStore`): descriptions, labels and OCR text. */
export const visionApiFor = (accountId?: string | null): VisionApi => ({
  list: (since = 0, version = '') => request(`/photo-vision?since=${since}${version ? `&version=${version}` : ''}`, undefined, accountId),
  analyze: async (photoId, vaultId, blob, force = false): Promise<VisionAnalyzeResult> => {
    const query = `vault=${encodeURIComponent(vaultId)}${force ? '&force=1' : ''}`;
    const res = await rawRequest(
      `/photo-vision/${encodeURIComponent(photoId)}?${query}`,
      {
        method: 'POST',
        headers: { 'Content-Type': blob.type || 'image/jpeg' },
        body: blob,
      },
      accountId,
    );
    if (res.ok) return { ok: true, row: (await res.json()) as VisionRow };
    const message = ((await res.json().catch(() => ({}))) as { error?: string }).error;
    if (res.status === 429) return { ok: false, reason: 'limited', message };
    if (res.status === 501) return { ok: false, reason: 'unavailable', message };
    if (res.status === 403) return { ok: false, reason: 'encrypted', message };
    return { ok: false, reason: 'error', message };
  },
  embed: async (text) => {
    const res = await rawRequest(
      '/photo-vision/embed',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text }),
      },
      accountId,
    );
    if (!res.ok) return null;
    const data = (await res.json().catch(() => null)) as { embedding?: unknown } | null;
    return typeof data?.embedding === 'string' ? data.embedding : null;
  },
  remove: async (photoId) => void (await request<unknown>(`/photo-vision/${encodeURIComponent(photoId)}`, { method: 'DELETE' }, accountId)),
});

export const visionApi: VisionApi = visionApiFor();

/** Every photo and file in this account's vaults, as the server keeps them, the Trash's too. */
export const listAttachments = async (accountId?: string | null) =>
  (await request<{ attachments: StoredAttachment[] }>('/attachments', undefined, accountId)).attachments;

/** Sends photos and files no entry holds to the Trash, and brings back those held again or put back. */
export const markAttachments = (
  change: { trash: { id: string; from: string | null; name: string | null }[]; keep: string[] },
  accountId?: string | null,
) => request<unknown>('/attachments/state', { method: 'POST', body: JSON.stringify(change) }, accountId);

/** How deleting one for good went: done, gone already, held by an entry again, or Drive not connected. */
export type DeleteResult = 'ok' | 'gone' | 'in_use' | 'needs_drive' | 'error';

/** Deletes a photo or file in the Trash for good; its file goes to Google Drive's own trash. */
export async function deleteAttachment(id: string, accountId?: string | null): Promise<DeleteResult> {
  const res = await rawRequest(`/attachments/${encodeURIComponent(id)}`, { method: 'DELETE' }, accountId);
  if (res.ok) return 'ok';
  if (res.status === 404) return 'gone';
  const error = ((await res.json().catch(() => ({}))) as { error?: string }).error;
  return error === 'in_use' ? 'in_use' : error === 'drive_not_connected' ? 'needs_drive' : 'error';
}

/** Whether a photo, video or file is shared by its Google Drive link, the link if so, and whether this account may share it. */
export interface DriveLink {
  url: string | null;
  can: boolean;
}

export const fetchDriveLink = (id: string) => request<DriveLink>(`/attachments/${encodeURIComponent(id)}/link`);

/**
 * How sharing one by its Drive link went: the link; Drive refused (a Workspace that forbids links for anyone); one
 * not in a Drive (the demo's); one not uploaded yet, as far as the server knows; Drive not connected; or anything else.
 */
export type ShareLinkResult = { url: string } | { error: 'drive_refused' | 'not_in_drive' | 'not_uploaded' | 'needs_drive' | 'failed' };

/** Lets anyone with its Google Drive link open a photo, video or file, and answers with the link. */
export async function shareDriveLink(id: string): Promise<ShareLinkResult> {
  const res = await rawRequest(`/attachments/${encodeURIComponent(id)}/link`, { method: 'POST' }).catch(() => null);
  const body = ((await res?.json().catch(() => ({}))) ?? {}) as { url?: string; error?: string };
  if (res?.ok && body.url) return { url: body.url };
  const error =
    res?.status === 404
      ? 'not_uploaded'
      : body.error === 'drive_not_connected'
        ? 'needs_drive'
        : body.error === 'drive_refused' || body.error === 'not_in_drive'
          ? body.error
          : 'failed';
  return { error };
}

/** Stops anyone opening it by its Drive link. */
export async function stopDriveLink(id: string): Promise<boolean> {
  const res = await rawRequest(`/attachments/${encodeURIComponent(id)}/link`, { method: 'DELETE' }).catch(() => null);
  return !!res?.ok;
}

/**
 * How transcribing one piece of a voice message went: what the server heard; or it's in an encrypted vault, the day's
 * hour is used up, the server can't transcribe, there's no connection, or anything else.
 */
export type TranscribeResult = ServerTranscript | { error: 'encrypted' | 'limit' | 'not_set_up' | 'offline' | 'failed' };

/** Sends one piece of a voice message (a 16 kHz WAV) to be transcribed, for a vault this account can change. */
export async function transcribePiece(vaultId: string, wav: Uint8Array<ArrayBuffer>): Promise<TranscribeResult> {
  let res: Response;
  try {
    res = await rawRequest(`/transcribe?vault=${encodeURIComponent(vaultId)}`, { method: 'POST', headers: { 'content-type': 'audio/wav' }, body: wav });
  } catch (err) {
    if (err instanceof SyncOffline) return { error: 'offline' };
    throw err;
  }
  if (res.ok) return (await res.json()) as ServerTranscript;
  return { error: res.status === 403 ? 'encrypted' : res.status === 429 ? 'limit' : res.status === 501 ? 'not_set_up' : 'failed' };
}


const vaultPath = (id: string) => `/vaults/${encodeURIComponent(id)}`;
/** Deletes a space for everyone in it, by its owner (`deleteVault` on the server), and its photos and files from Drive too if asked. */
export const deleteVault = (id: string, fromDrive = false) =>
  request<{ deleted: true; files: number }>(`${vaultPath(id)}${fromDrive ? '?files=1' : ''}`, { method: 'DELETE' });

/**
 * Opens a timed AI session on an owner's non-encrypted space for 5, 15, or 30 minutes; with `extend`, adds that much to
 * a running one instead (up to an hour from now).
 */
export const startAiSession = (vaultId: string, access: TempAiAccess, minutes: AiSessionMinutes, extend = false) =>
  request<Vault>(`${vaultPath(vaultId)}/ai-session`, { method: 'POST', body: JSON.stringify({ access, minutes, ...(extend ? { extend: true } : {}) }) });

/** Immediately revokes any active timed temporary MCP/AI session on an owner's space. */
export const revokeAiSession = (vaultId: string) =>
  request<Vault>(`${vaultPath(vaultId)}/ai-session`, { method: 'DELETE' });

export const fetchVaultPeople = (vaultId: string) => request<VaultPeople>(`${vaultPath(vaultId)}/members`);
/** What happened in a space, as lines for its chat (`spaceEvents.ts`). */
export const fetchSpaceEvents = (vaultId: string) => request<{ events: SpaceEvent[] }>(`${vaultPath(vaultId)}/events`).then((r) => r.events);
export const addVaultMember = (vaultId: string, email: string, role: MemberRole) =>
  request<VaultPeople>(`${vaultPath(vaultId)}/members`, { method: 'POST', body: JSON.stringify({ email, role }) });
/** Updates an existing member's role by `user_id` or anonymous `alias_id`, so anonymous emails never leave the server. */
export const updateVaultMemberRole = (vaultId: string, memberId: string, role: MemberRole) =>
  request<VaultPeople>(`${vaultPath(vaultId)}/members/${encodeURIComponent(memberId)}`, {
    method: 'PATCH',
    body: JSON.stringify({ role }),
  });
export const removeVaultMember = (vaultId: string, userId: string) =>
  request<VaultPeople | { ok: true }>(`${vaultPath(vaultId)}/members/${encodeURIComponent(userId)}`, { method: 'DELETE' });
/** The owner lets someone into an encrypted vault, with its key sealed to the public key they asked with. */
export const giveVaultKey = (vaultId: string, userId: string, publicKey: string, grant: string) =>
  request<VaultPeople>(`${vaultPath(vaultId)}/members/${encodeURIComponent(userId)}/key`, { method: 'PUT', body: JSON.stringify({ public: publicKey, grant }) });
export const cancelVaultInvite = (vaultId: string, email: string) =>
  request<VaultPeople>(`${vaultPath(vaultId)}/invites/${encodeURIComponent(email)}`, { method: 'DELETE' });

export const fetchVaultInviteLinks = (vaultId: string) =>
  request<{ links: VaultInviteLink[] }>(`${vaultPath(vaultId)}/invite-links`).then((r) => r.links);

export const createVaultInviteLink = (
  vaultId: string,
  opts: { role: 'editor' | 'viewer'; expiresInDays?: number | null; maxUses?: number | null; allowAnonymous?: boolean },
) =>
  request<{ link: VaultInviteLink; links: VaultInviteLink[] }>(`${vaultPath(vaultId)}/invite-links`, {
    method: 'POST',
    body: JSON.stringify(opts),
  });

export const revokeVaultInviteLink = (vaultId: string, token: string) =>
  request<{ links: VaultInviteLink[] }>(`${vaultPath(vaultId)}/invite-links/${encodeURIComponent(token)}`, {
    method: 'DELETE',
  }).then((r) => r.links);

export async function previewInviteLink(token: string): Promise<InviteLinkPreview> {
  const res = await rawRequest(`/join/${encodeURIComponent(token)}`);
  if (res.ok) return (await res.json()) as InviteLinkPreview;
  const body = (await res.json().catch(() => ({}))) as { error?: string };
  throw new Error(body.error ?? 'This invite link could not be opened.');
}

export async function acceptInviteLink(
  token: string,
  opts?: { anonymous?: boolean; alias?: string },
): Promise<JoinInviteResult> {
  const res = await rawRequest(`/join/${encodeURIComponent(token)}`, {
    method: 'POST',
    ...(opts ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(opts) } : {}),
  });
  if (res.ok) return (await res.json()) as JoinInviteResult;
  const body = (await res.json().catch(() => ({}))) as { error?: string };
  throw new Error(body.error ?? 'Could not join this space.');
}

/** Account-level reciprocal chat privacy toggles (online status, read receipts) and custom avatar. */
export const fetchChatPrivacy = () => request<ChatPrivacy>('/account/privacy');

export const updateChatPrivacy = (patch: { shareOnline?: boolean; shareRead?: boolean }) =>
  request<ChatPrivacy>('/account/privacy', { method: 'PUT', body: JSON.stringify(patch) });

export const updateAccountAvatar = (avatar: string | null) =>
  request<ChatPrivacy>('/account/avatar', { method: 'PUT', body: JSON.stringify({ avatar }) });

/** Heartbeat keeping online/last-seen fresh while the app is open and focused. */
export const pingPresence = () => request<{ ok: true }>('/presence/ping', { method: 'POST' });

/** Shared spaces where at least one other member is currently online (for sidebar green dots). */
export const fetchOnlineSpaces = () =>
  request<{ onlineVaultIds: string[]; shareOnline: boolean }>('/presence/online');

/** Live online status, typing indicators, and read receipts for an open shared space. */
export const fetchSpacePresence = (vaultId: string) =>
  request<SpacePresenceResponse>(`${vaultPath(vaultId)}/presence`);

/** Reports the newest entry timestamp this account has read in a shared space. */
export const reportVaultRead = (vaultId: string, at: number) =>
  request<{ ok: true }>(`${vaultPath(vaultId)}/read`, { method: 'POST', body: JSON.stringify({ at }) });

/** Broadcasts or clears an ephemeral typing indicator in a shared space. */
export const sendVaultTyping = (vaultId: string, typing: boolean) =>
  request<{ ok: true }>(`${vaultPath(vaultId)}/typing`, { method: 'POST', body: JSON.stringify({ typing }) });

export type ShareRole = 'view' | 'comment' | 'edit';

export interface CardShares {
  people: { user_id: string; name: string; email: string; role: ShareRole }[];
  invites: { email: string; role: ShareRole }[];
  vaults: { vault_id: string; name: string; role: ShareRole; members: number }[];
  links: { token: string; created_at: number; expires_at: number | null }[];
}

const cardPath = (id: string) => `/cards/${encodeURIComponent(id)}`;

export const fetchCardShares = (cardId: string) => request<CardShares>(`${cardPath(cardId)}/shares`);
export const shareCard = (cardId: string, target: { email: string } | { vault_id: string }, role: ShareRole) =>
  request<CardShares>(`${cardPath(cardId)}/shares`, { method: 'POST', body: JSON.stringify({ ...target, role }) });
export const unshareCard = (cardId: string, type: 'user' | 'vault' | 'invite', target: string) =>
  request<CardShares>(`${cardPath(cardId)}/shares/${type}/${encodeURIComponent(target)}`, { method: 'DELETE' });
export const createPublicLink = (cardId: string, expiresInDays: number | null) =>
  request<CardShares>(`${cardPath(cardId)}/links`, { method: 'POST', body: JSON.stringify({ expires_in_days: expiresInDays }) });
export const deletePublicLink = (cardId: string, token: string) => request<CardShares>(`${cardPath(cardId)}/links/${encodeURIComponent(token)}`, { method: 'DELETE' });

export interface CardComment {
  id: string;
  author_id: string;
  author: string;
  body: string;
  created_at: number;
  resolved_at: number | null;
}

/** The account's drafts changed on the server after `since` (all of them from 0). */
export const fetchDrafts = (since: number, accountId?: string | null) =>
  request<DraftsResponse>(`/drafts?since=${since}`, undefined, accountId);
/** Sends drafts as they're typed, or null for one sent or emptied. */
export const sendDrafts = async (drafts: DraftChange[], accountId?: string | null) =>
  void (await request<unknown>('/drafts', { method: 'PUT', body: JSON.stringify({ drafts }) }, accountId));

/** Feed posts read or marked unread on the account's devices after `since` (all of them from 0). */
export const fetchFeedReads = (since: number, accountId?: string | null) =>
  request<FeedReadsResponse>(`/feeds/reads?since=${since}`, undefined, accountId);
export const sendFeedReads = async (reads: FeedReadChange[], accountId?: string | null) =>
  void (await request<unknown>('/feeds/reads', { method: 'PUT', body: JSON.stringify({ reads, now: Date.now() }) }, accountId));

export const fetchComments = async (cardId: string) => (await request<{ comments: CardComment[] }>(`${cardPath(cardId)}/comments`)).comments;
export const addComment = async (cardId: string, body: string) =>
  (await request<{ comments: CardComment[] }>(`${cardPath(cardId)}/comments`, { method: 'POST', body: JSON.stringify({ body }) })).comments;
/** Every comment in a vault, for its owner to store again sealed or written out as its encryption changes. */
export const fetchVaultComments = async (vaultId: string) =>
  (await request<{ comments: { id: string; card_id: string; body: string }[] }>(`${vaultPath(vaultId)}/comments`)).comments;
export const putVaultComments = (vaultId: string, comments: { id: string; body: string }[]) =>
  request<{ ok: true }>(`${vaultPath(vaultId)}/comments`, { method: 'PUT', body: JSON.stringify({ comments }) });
export const resolveComment = async (cardId: string, id: string, resolved: boolean) =>
  (await request<{ comments: CardComment[] }>(`${cardPath(cardId)}/comments/${id}`, { method: 'PATCH', body: JSON.stringify({ resolved }) })).comments;
export const deleteComment = async (cardId: string, id: string) =>
  (await request<{ comments: CardComment[] }>(`${cardPath(cardId)}/comments/${id}`, { method: 'DELETE' })).comments;

export interface PublicCard {
  type: 'note' | 'todo' | 'tag';
  title: string;
  content: JSONNode;
  /** The pages behind the card's front, in order; missing from a server older than them. */
  pages?: JSONNode[];
  status: string | null;
  due: string | null;
  /** Missing from a server older than due times. */
  due_time?: string | null;
  updated_at: number;
}

/** No session needed: anyone with the link may read it. */
export async function fetchPublicCard(token: string): Promise<PublicCard | null> {
  let res: Response;
  try {
    res = await fetch(`/api/public/${encodeURIComponent(token)}`);
  } catch {
    throw new SyncOffline('The server could not be reached');
  }
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Loading the shared card failed with ${res.status}`);
  return (await res.json()) as PublicCard;
}

/** Removes plaintext versions from an encrypted vault's history on the server. */
export const purgePlaintextHistory = (vaultId: string) => request<unknown>(`/vaults/${encodeURIComponent(vaultId)}/purge-plaintext`, { method: 'POST', body: '{}' });

export const pairingCode = async (pair: string) => (await request<{ code: string }>(`/auth/pair/code?pair=${encodeURIComponent(pair)}`)).code;
export const approvePairing = (pair: string) => request<unknown>('/auth/pair/approve', { method: 'POST', body: JSON.stringify({ pair }) });

/** The server's public key for push, or null when reminders aren't set up there. */
export const pushKey = async () => (await request<{ key: string | null }>('/push/key')).key;

/** What this browser's reminders are: where to push them, and when. */
export interface PushSettings {
  /** Minutes before a todo's due time. */
  lead: number;
  /** When a todo with only a date reminds (HH:MM). */
  remindAt: string;
}

export const savePushSubscription = (subscription: PushSubscriptionJSON, settings: PushSettings, accountId?: string | null) =>
  request<{ ok: true }>(
    '/push/subscription',
    {
      method: 'PUT',
      body: JSON.stringify({ ...subscription, ...settings, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, locale: navigator.language }),
    },
    accountId,
  );

export const removePushSubscription = (endpoint: string, accountId?: string | null) =>
  request<{ ok: true }>('/push/subscription', { method: 'DELETE', body: JSON.stringify({ endpoint }) }, accountId);

/** This account's browsers with reminders on, to seal an encrypted vault's reminders to (src/reminders/sealed.ts). */
export const fetchReminderBrowsers = async (accountId?: string | null) =>
  (await request<{ subscriptions: ReminderBrowser[] }>('/push/subscriptions', undefined, accountId)).subscriptions;

/** Replaces the reminders sealed for an encrypted vault's todos. Gives how many the server kept. */
export const putSealedReminders = (
  vaultId: string,
  reminders: { card_id: string; subscription_id: string; fire_at: number; body: string }[],
  accountId?: string | null,
) =>
  request<{ kept: number }>(
    `/vaults/${encodeURIComponent(vaultId)}/sealed-reminders`,
    { method: 'PUT', body: JSON.stringify({ reminders }) },
    accountId,
  );

export const sendTestPush = () => request<{ sent: number; browsers: number }>('/push/test', { method: 'POST' });

/** Reports' requests: the server's own words when it turns one down. */
async function reportRequest<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
  const res = await rawRequest(`/reports${path}`, { method, headers: { 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  if (res.ok) return (await res.json()) as T;
  const error = ((await res.json().catch(() => ({}))) as { error?: string }).error;
  throw new SyncHttpError(res.status, error ?? "That didn't go through. Try again.");
}

export const sendReport = (report: NewReport) => reportRequest<{ id: number }>('', 'POST', report);
export const fetchReportsSummary = () => reportRequest<ReportsSummary>('/summary');
export const fetchReports = async () => (await reportRequest<{ reports: Report[] }>('')).reports;
export const fetchReport = (id: string) => reportRequest<FullReport>(`/${encodeURIComponent(id)}`);
export const answerReport = (id: number, message: { body: string; shots?: NewShot[] }) => reportRequest<FullReport>(`/${id}/messages`, 'POST', message);
export const deleteReport = (id: number) => reportRequest<unknown>(`/${id}`, 'DELETE');
export const reportShotUrl = (id: string) => `/api/reports/shots/${encodeURIComponent(id)}${requestAccount ? `?account=${encodeURIComponent(requestAccount)}` : ''}`;

// ── External integrations: Notion API sync & Google Photos Picker ──────────

export interface NotionStatus {
  connected: boolean;
  workspaceName: string | null;
  oauthEnabled: boolean;
}
export interface NotionSearchResult {
  id: string;
  type: 'page' | 'database';
  title: string;
  url: string;
  editedAt: number;
  icon?: string | null;
}
export interface PulledNotionResponse {
  pages: {
    id: string;
    title: string;
    url: string;
    createdAt: number;
    editedAt: number;
    tags: string[];
    blocks: import('../domain/notionBlocks').NotionBlock[];
  }[];
  hasMore: boolean;
  nextCursor: string | null;
}

async function integrationRequest<T>(path: string, method = 'GET', body?: unknown, accountId?: string | null): Promise<T> {
  const res = await rawRequest(
    `/integrations${path}`,
    {
      method,
      ...(body === undefined ? {} : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    },
    accountId,
  );
  if (res.ok) return (await res.json()) as T;
  const error = ((await res.json().catch(() => ({}))) as { error?: string }).error;
  throw new SyncHttpError(res.status, error ?? 'That request failed.');
}

export const fetchNotionStatus = (accountId?: string | null) => integrationRequest<NotionStatus>('/notion/status', 'GET', undefined, accountId);
export const connectNotionToken = (token: string, accountId?: string | null) =>
  integrationRequest<{ connected: boolean; workspaceName: string }>('/notion/connect', 'POST', { token }, accountId);
export const startNotionOAuth = (accountId?: string | null) => integrationRequest<{ url: string }>('/notion/oauth/start', 'POST', {}, accountId);
export const disconnectNotion = (accountId?: string | null) => integrationRequest<{ ok: true }>('/notion', 'DELETE', undefined, accountId);
export const searchNotion = async (query = '', accountId?: string | null) =>
  (await integrationRequest<{ items: NotionSearchResult[] }>(`/notion/search${query ? `?q=${encodeURIComponent(query)}` : ''}`, 'GET', undefined, accountId)).items;
export const pullNotionTarget = (
  targetId: string,
  targetType: 'page' | 'database',
  since?: number,
  startCursor?: string,
  accountId?: string | null,
) =>
  integrationRequest<PulledNotionResponse>(
    '/notion/pull',
    'POST',
    {
      targetId,
      targetType,
      ...(since ? { since } : {}),
      ...(startCursor ? { startCursor } : {}),
    },
    accountId,
  );
export async function fetchNotionMedia(
  url: string,
  accountId?: string | null,
): Promise<{ blob: Blob } | { permanent: boolean }> {
  const res = await rawRequest(
    '/integrations/notion/media',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url }),
    },
    accountId,
  ).catch(() => null);
  if (!res) return { permanent: false };
  if (res.ok) return { blob: await res.blob() };
  return { permanent: res.status === 400 || res.status === 403 || res.status === 404 || res.status === 410 };
}
export async function fetchNotionMediaBlob(url: string, accountId?: string | null): Promise<Blob | null> {
  const res = await fetchNotionMedia(url, accountId);
  return 'blob' in res ? res.blob : null;
}

export interface GooglePhotosStatus {
  connected: boolean;
  email: string | null;
  configured: boolean;
}
export interface GooglePhotosSession {
  id: string;
  pickerUri: string;
  pollingIntervalMs: number;
}
export interface GooglePickedMediaItem {
  id: string;
  baseUrl: string;
  mimeType: string;
  filename: string;
  createTime: string | null;
  width: number | null;
  height: number | null;
  type: 'PHOTO' | 'VIDEO';
}

export const fetchGooglePhotosStatus = (accountId?: string | null) =>
  integrationRequest<GooglePhotosStatus>('/google-photos/status', 'GET', undefined, accountId);
export const startGooglePhotosConnect = (accountId?: string | null) =>
  integrationRequest<{ url: string }>('/google-photos/connect', 'POST', {}, accountId);
export const disconnectGooglePhotos = (accountId?: string | null) =>
  integrationRequest<{ ok: true }>('/google-photos', 'DELETE', undefined, accountId);
export const createGooglePhotosSession = (accountId?: string | null) =>
  integrationRequest<GooglePhotosSession>('/google-photos/session', 'POST', {}, accountId);
export const pollGooglePhotosSession = (sessionId: string, pageToken?: string, accountId?: string | null) =>
  integrationRequest<{ ready: boolean; items: GooglePickedMediaItem[]; nextPageToken: string | null }>(
    `/google-photos/session/${encodeURIComponent(sessionId)}${pageToken ? `?pageToken=${encodeURIComponent(pageToken)}` : ''}`,
    'GET',
    undefined,
    accountId,
  );
export const closeGooglePhotosSession = (sessionId: string, accountId?: string | null) =>
  integrationRequest<{ ok: true }>(`/google-photos/session/${encodeURIComponent(sessionId)}`, 'DELETE', undefined, accountId);
export async function downloadGooglePickedBlob(baseUrl: string, type: 'PHOTO' | 'VIDEO', accountId?: string | null): Promise<Blob | null> {
  const res = await rawRequest(
    '/integrations/google-photos/download',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ baseUrl, type }),
    },
    accountId,
  ).catch(() => null);
  return res?.ok ? res.blob() : null;
}

export type TelegramDevicePlatform = 'mac_desktop' | 'web_desktop' | 'mobile_app' | 'web_mobile';

export interface TelegramLeaseStatus {
  isLeader: boolean;
  leaderDeviceId: string;
  leaderPlatform: TelegramDevicePlatform;
  leaderPriority: number;
  expiresAt: number;
  ttlMs: number;
}

export interface SyncedTelegramLink {
  chatId: string;
  peerId: number;
  vaultId: string;
  name: string;
  mode: 'all' | 'scroll';
  since: number;
  deleted: boolean;
  updatedAt: number;
}

export async function claimTelegramUploadLease(
  deviceId: string,
  platform: TelegramDevicePlatform,
  accountId?: string,
): Promise<TelegramLeaseStatus | null> {
  const res = await rawRequest(
    '/telegram/lease',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ deviceId, platform }),
    },
    accountId,
  ).catch(() => null);
  return res?.ok ? ((await res.json()) as TelegramLeaseStatus) : null;
}

export async function releaseTelegramUploadLease(deviceId: string, accountId?: string): Promise<void> {
  await rawRequest(
    `/telegram/lease?deviceId=${encodeURIComponent(deviceId)}`,
    {
      method: 'DELETE',
      keepalive: true,
    },
    accountId,
  ).catch(() => undefined);
}

export async function fetchTelegramSyncedLinks(accountId?: string): Promise<SyncedTelegramLink[] | null> {
  const res = await rawRequest('/telegram/links', undefined, accountId).catch(() => null);
  if (!res?.ok) return null;
  const data = (await res.json().catch(() => null)) as { links?: SyncedTelegramLink[] } | null;
  return Array.isArray(data?.links) ? data.links : null;
}

export async function upsertTelegramSyncedLink(
  chatId: string,
  link: { peerId: number; vaultId: string; name: string; mode: 'all' | 'scroll'; since: number },
  accountId?: string,
): Promise<void> {
  await rawRequest(
    `/telegram/links/${encodeURIComponent(chatId)}`,
    {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(link),
    },
    accountId,
  ).catch(() => undefined);
}

export async function deleteTelegramSyncedLink(chatId: string, accountId?: string): Promise<void> {
  await rawRequest(
    `/telegram/links/${encodeURIComponent(chatId)}`,
    {
      method: 'DELETE',
    },
    accountId,
  ).catch(() => undefined);
}

export interface SyncedIntegrationLink {
  provider: string;
  sourceId: string;
  sourceType: string;
  title: string;
  vaultId: string;
  lastSyncedAt: number;
  meta: Record<string, unknown> | null;
  deleted: boolean;
  updatedAt: number;
}

export async function claimIntegrationSyncLease(
  provider: string,
  deviceId: string,
  platform: TelegramDevicePlatform,
  accountId?: string | null,
): Promise<TelegramLeaseStatus | null> {
  const res = await rawRequest(
    `/integrations/${encodeURIComponent(provider)}/lease`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ deviceId, platform }),
    },
    accountId,
  ).catch(() => null);
  return res?.ok ? ((await res.json()) as TelegramLeaseStatus) : null;
}

export async function releaseIntegrationSyncLease(provider: string, deviceId: string, accountId?: string | null): Promise<void> {
  await rawRequest(
    `/integrations/${encodeURIComponent(provider)}/lease?deviceId=${encodeURIComponent(deviceId)}`,
    {
      method: 'DELETE',
      keepalive: true,
    },
    accountId,
  ).catch(() => undefined);
}

export async function fetchIntegrationSyncedLinks(provider: string, accountId?: string | null): Promise<SyncedIntegrationLink[] | null> {
  const res = await rawRequest(`/integrations/${encodeURIComponent(provider)}/links`, undefined, accountId).catch(() => null);
  if (!res?.ok) return null;
  const data = (await res.json().catch(() => null)) as { links?: SyncedIntegrationLink[] } | null;
  return Array.isArray(data?.links) ? data.links : null;
}

export async function upsertIntegrationSyncedLink(
  provider: string,
  sourceId: string,
  link: { sourceType: string; title: string; vaultId: string; lastSyncedAt: number; meta?: Record<string, unknown> },
  accountId?: string | null,
): Promise<void> {
  await rawRequest(
    `/integrations/${encodeURIComponent(provider)}/links/${encodeURIComponent(sourceId)}`,
    {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(link),
    },
    accountId,
  ).catch(() => undefined);
}

export async function deleteIntegrationSyncedLink(provider: string, sourceId: string, accountId?: string | null): Promise<void> {
  await rawRequest(
    `/integrations/${encodeURIComponent(provider)}/links/${encodeURIComponent(sourceId)}`,
    {
      method: 'DELETE',
    },
    accountId,
  ).catch(() => undefined);
}

// ------------------------------------------------------------------
// Google Calendar & .ics Feed Sync
// ------------------------------------------------------------------

export interface GoogleCalendarStatus {
  connected: boolean;
  email: string | null;
  configured: boolean;
  hasLinks?: boolean;
}

export interface GoogleCalendarInfo {
  id: string;
  summary: string;
  primary: boolean;
  backgroundColor: string | null;
  timeZone: string | null;
  accessRole: string;
}

export async function fetchGoogleCalendarStatus(accountId?: string | null): Promise<GoogleCalendarStatus> {
  const res = await rawRequest('/integrations/google-calendar/status', undefined, accountId);
  if (!res.ok) throw new SyncHttpError(res.status, `HTTP ${res.status}`);
  return (await res.json()) as GoogleCalendarStatus;
}

export async function startGoogleCalendarConnect(accountId?: string | null): Promise<string> {
  const res = await rawRequest('/integrations/google-calendar/connect', { method: 'POST' }, accountId);
  const body = (await res.json().catch(() => ({}))) as { url?: string; error?: string };
  if (!res.ok || !body.url) throw new SyncHttpError(res.status, body.error ?? 'Could not connect Google Calendar.');
  return body.url;
}

export async function disconnectGoogleCalendar(accountId?: string | null): Promise<void> {
  const res = await rawRequest('/integrations/google-calendar', { method: 'DELETE' }, accountId);
  if (!res.ok) throw new SyncHttpError(res.status, `HTTP ${res.status}`);
}

export async function listGoogleCalendars(accountId?: string | null): Promise<GoogleCalendarInfo[]> {
  const res = await rawRequest('/integrations/google-calendar/calendars', undefined, accountId);
  const body = (await res.json().catch(() => ({}))) as { calendars?: GoogleCalendarInfo[]; error?: string };
  if (!res.ok) throw new SyncHttpError(res.status, body.error ?? `HTTP ${res.status}`);
  return body.calendars ?? [];
}

export async function pullGoogleCalendarEvents(
  calendarId: string,
  daysBack = 30,
  daysAhead = 180,
  timeZone?: string,
  accountId?: string | null,
): Promise<CalendarEvent[]> {
  const all: CalendarEvent[] = [];
  let pageToken: string | undefined;
  for (let page = 0; page < 5; page++) {
    const res = await rawRequest(
      '/integrations/google-calendar/pull',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          calendarId,
          daysBack,
          daysAhead,
          ...(timeZone ? { timeZone } : {}),
          ...(pageToken ? { pageToken } : {}),
        }),
      },
      accountId,
    );
    const body = (await res.json().catch(() => ({}))) as {
      events?: CalendarEvent[];
      nextPageToken?: string | null;
      error?: string;
    };
    if (!res.ok) throw new SyncHttpError(res.status, body.error ?? `HTTP ${res.status}`);
    if (body.events?.length) all.push(...body.events);
    if (!body.nextPageToken) break;
    pageToken = body.nextPageToken;
  }
  return all;
}

export async function fetchIcsFeed(url: string, accountId?: string | null): Promise<string> {
  const res = await rawRequest(
    '/integrations/ics/fetch',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url }),
    },
    accountId,
  );
  const body = (await res.json().catch(() => ({}))) as { ics?: string; error?: string };
  if (!res.ok || typeof body.ics !== 'string') throw new SyncHttpError(res.status, body.error ?? `HTTP ${res.status}`);
  return body.ics;
}

// ------------------------------------------------------------------
// Web Clipper, Outgoing Calendar Feed, and Google Drive Auto-Backup
// ------------------------------------------------------------------

export interface ClippedArticleResponse extends LinkPreview {
  markdown: string;
}

export async function clipWebUrl(url: string): Promise<ClippedArticleResponse> {
  const res = await rawRequest('/clip-url', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ url }),
  });
  const body = (await res.json().catch(() => ({}))) as Partial<ClippedArticleResponse> & { error?: string };
  if (!res.ok || typeof body.markdown !== 'string') {
    throw new SyncHttpError(res.status, body.error ?? 'Could not clip that webpage.');
  }
  return body as ClippedArticleResponse;
}

export interface CalendarFeedStatus {
  enabled: boolean;
  url: string | null;
  vaultId: string | null;
}

export async function fetchCalendarFeedStatus(accountId?: string | null): Promise<CalendarFeedStatus> {
  return request<CalendarFeedStatus>('/export/calendar-feed/status', undefined, accountId);
}

export async function enableCalendarFeed(opts?: { vaultId?: string | null; rotate?: boolean }, accountId?: string | null): Promise<CalendarFeedStatus> {
  const res = await rawRequest(
    '/export/calendar-feed/enable',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(opts ?? {}),
    },
    accountId,
  );
  const body = (await res.json().catch(() => ({}))) as Partial<CalendarFeedStatus> & { error?: string };
  if (!res.ok) throw new SyncHttpError(res.status, body.error ?? 'Could not enable calendar feed.');
  return body as CalendarFeedStatus;
}

export async function disableCalendarFeed(accountId?: string | null): Promise<void> {
  const res = await rawRequest('/export/calendar-feed', { method: 'DELETE' }, accountId);
  if (!res.ok) throw new SyncHttpError(res.status, `HTTP ${res.status}`);
}

export interface DriveBackupStatus {
  driveConnected: boolean;
  lastBackupAt: number | null;
  filename: string | null;
  bytes: number | null;
  fileId: string | null;
}

export async function fetchDriveBackupStatus(accountId?: string | null): Promise<DriveBackupStatus> {
  return request<DriveBackupStatus>('/drive/backup/status', undefined, accountId);
}

export async function uploadDriveBackup(
  json: string,
  filename?: string,
  accountId?: string | null,
): Promise<{ ok: true; fileId: string; filename: string; bytes: number; lastBackupAt: number }> {
  const qs = filename ? `?filename=${encodeURIComponent(filename)}` : '';
  const res = await rawRequest(
    `/drive/backup${qs}`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: json,
    },
    accountId,
  );
  const body = (await res.json().catch(() => ({}))) as {
    ok?: true;
    fileId?: string;
    filename?: string;
    bytes?: number;
    lastBackupAt?: number;
    error?: string;
  };
  if (!res.ok || !body.ok) throw new SyncHttpError(res.status, body.error ?? 'Could not upload backup to Google Drive.');
  return body as { ok: true; fileId: string; filename: string; bytes: number; lastBackupAt: number };
}

/** Owner-only aggregate app, server, and MCP health summary (`GET /api/admin/health`). */
export async function fetchAdminHealth(days = 7, platform?: string | null): Promise<import('./protocol').AdminHealthResponse> {
  const qs = new URLSearchParams({ days: String(days) });
  if (platform && platform !== 'all') qs.set('platform', platform);
  const res = await rawRequest(`/admin/health?${qs.toString()}`);
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string } | null;
    throw new SyncHttpError(res.status, body?.error ?? `HTTP ${res.status}`);
  }
  return (await res.json()) as import('./protocol').AdminHealthResponse;
}

/** Sends a metadata-only test alert into the owner's Reports space (`POST /api/admin/alerts/test`). */
export async function sendAdminTestAlert(): Promise<{ ok: true; delivered: boolean }> {
  const res = await rawRequest('/admin/alerts/test', { method: 'POST', body: '{}' });
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string } | null;
    throw new SyncHttpError(res.status, body?.error ?? `HTTP ${res.status}`);
  }
  return (await res.json()) as { ok: true; delivered: boolean };
}

/** Fetches the signed-in user's resolved feature flags and overrides (`GET /api/me/features`). */
export async function fetchUserFeatures(): Promise<import('../domain/features').UserFeaturesState> {
  const res = await rawRequest('/me/features');
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string } | null;
    throw new SyncHttpError(res.status, body?.error ?? `HTTP ${res.status}`);
  }
  return (await res.json()) as import('../domain/features').UserFeaturesState;
}

/** Saves per-user feature overrides and usage goals (`PUT /api/me/features`). */
export async function updateUserFeatures(patch: {
  overrides?: import('../domain/features').UserFeatureOverrides;
  goals?: import('../domain/features').UsageGoalId[];
}): Promise<import('../domain/features').UserFeaturesState> {
  const res = await rawRequest('/me/features', { method: 'PUT', body: JSON.stringify(patch) });
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string } | null;
    throw new SyncHttpError(res.status, body?.error ?? `HTTP ${res.status}`);
  }
  return (await res.json()) as import('../domain/features').UserFeaturesState;
}

/** Owner-only list of developer feature flags (`GET /api/admin/features`). */
export async function fetchAdminFeatures(): Promise<import('./protocol').AdminFeaturesResponse> {
  const res = await rawRequest('/admin/features');
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string } | null;
    throw new SyncHttpError(res.status, body?.error ?? `HTTP ${res.status}`);
  }
  return (await res.json()) as import('./protocol').AdminFeaturesResponse;
}

/** Owner-only update of a developer feature flag mode (`PUT /api/admin/features/:key`). */
export async function updateAdminFeatureFlag(
  key: import('../domain/features').FeatureKey,
  mode: import('../domain/features').DeveloperFlagMode,
): Promise<{ ok: true; flags: import('../domain/features').ServerFeatureFlags }> {
  const res = await rawRequest(`/admin/features/${encodeURIComponent(key)}`, {
    method: 'PUT',
    body: JSON.stringify({ mode }),
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string } | null;
    throw new SyncHttpError(res.status, body?.error ?? `HTTP ${res.status}`);
  }
  return (await res.json()) as { ok: true; flags: import('../domain/features').ServerFeatureFlags };
}

const pausedVersions = (path: string, init?: RequestInit) => ownerRequest<{ paused: PausedVersions[] }>(`/admin/paused-versions${path}`, init);

/** A request only the owner may make, whose refusal says why. */
async function ownerRequest<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await rawRequest(path, init);
  if (res.ok) return (await res.json()) as T;
  const body = (await res.json().catch(() => null)) as { error?: string } | null;
  throw new SyncHttpError(res.status, body?.error ?? `HTTP ${res.status}`);
}

/** The app versions the owner has paused, and pausing and letting go of one platform's (`/api/admin/paused-versions`). */
export const fetchPausedVersions = () => pausedVersions('');
export const pauseVersions = (platform: PausePlatform, range: { from: string; through: string; message: string }) =>
  pausedVersions(`/${platform}`, { method: 'PUT', body: JSON.stringify(range) });
export const unpauseVersions = (platform: PausePlatform) => pausedVersions(`/${platform}`, { method: 'DELETE' });

/** Sends a small batch of allowlisted anonymous product events when signed in (best-effort, never throws). */
export async function sendTelemetryEvents(payload: {
  platform: string;
  events: { event: string; route?: string; count: number }[];
}): Promise<void> {
  if (!requestAccount || !payload.events.length) return;
  const headers: Record<string, string> = { 'content-type': 'application/json', 'X-Account': requestAccount };
  await fetch('/api/telemetry/events', {
    method: 'POST',
    credentials: 'same-origin',
    keepalive: true,
    headers,
    body: JSON.stringify(payload),
  }).catch(() => undefined);
}

/** JSON API request helper that surfaces server `{ error }` copy verbatim. */
async function jsonApiRequest<T>(path: string, init?: RequestInit, boundAccount?: string | null): Promise<T> {
  const res = await rawRequest(
    path,
    {
      ...init,
      headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
    },
    boundAccount,
  );
  if (res.ok) return (await res.json()) as T;
  const error = ((await res.json().catch(() => ({}))) as { error?: string }).error;
  throw new SyncHttpError(res.status, error ?? 'Something went wrong. Try again.');
}

export const fetchEntryReminders = (vaultId?: string) =>
  jsonApiRequest<EntryRemindersResponse>(vaultId ? `/entry-reminders?vaultId=${encodeURIComponent(vaultId)}` : '/entry-reminders');

export const createEntryReminder = (body: {
  cardId: string;
  vaultId: string;
  remindAt: number;
  scope?: EntryReminderScope;
  title?: string;
}) => jsonApiRequest<{ reminder: EntryReminderItem }>('/entry-reminders', { method: 'POST', body: JSON.stringify(body) });

export const updateEntryReminder = (id: string, patch: { remindAt?: number; scope?: EntryReminderScope }) =>
  jsonApiRequest<{ reminder: EntryReminderItem }>(`/entry-reminders/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(patch) });

export const removeEntryReminder = (id: string) =>
  jsonApiRequest<{ ok: true }>(`/entry-reminders/${encodeURIComponent(id)}`, { method: 'DELETE' });

export const scheduleCard = (body: {
  id?: string;
  vaultId: string;
  sendAt: number;
  payload: string;
  remind?: boolean;
  remindScope?: EntryReminderScope;
}) => jsonApiRequest<{ scheduled: ScheduledCardItem }>('/scheduled-cards', { method: 'POST', body: JSON.stringify(body) });

export const updateScheduledCard = (
  id: string,
  patch: { sendAt?: number; payload?: string; remind?: boolean; remindScope?: EntryReminderScope },
) => jsonApiRequest<{ scheduled: ScheduledCardItem }>(`/scheduled-cards/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(patch) });

export const publishScheduledCardNow = (id: string) =>
  jsonApiRequest<{ ok: true; cardId: string }>(`/scheduled-cards/${encodeURIComponent(id)}/send-now`, { method: 'POST' });

export const cancelScheduledCard = (id: string) =>
  jsonApiRequest<{ ok: true }>(`/scheduled-cards/${encodeURIComponent(id)}`, { method: 'DELETE' });

export const deliverDueEntryReminders = () =>
  jsonApiRequest<{ published: number; reminded: number }>('/entry-reminders/deliver-due', { method: 'POST' });

export const fetchTrendingGifs = (pos?: string, limit = 24) => {
  const qs = new URLSearchParams({ limit: String(limit) });
  if (pos) qs.set('pos', pos);
  return jsonApiRequest<import('./protocol').GifSearchResponse>(`/gifs/trending?${qs.toString()}`);
};

export const searchGifs = (q: string, pos?: string, limit = 24) => {
  const qs = new URLSearchParams({ q, limit: String(limit) });
  if (pos) qs.set('pos', pos);
  return jsonApiRequest<import('./protocol').GifSearchResponse>(`/gifs/search?${qs.toString()}`);
};

export async function fetchGifBlob(url: string): Promise<{ blob: Blob; mime: string }> {
  const res = await rawRequest('/gifs/fetch', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ url }),
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    throw new SyncHttpError(res.status, body.error ?? 'Could not download GIF.');
  }
  const mime = res.headers.get('content-type')?.split(';')[0]?.trim() || 'image/gif';
  return { blob: await res.blob(), mime };
}

export const fetchViewOnceState = (accountId?: string | null) =>
  jsonApiRequest<import('./protocol').ViewOnceResponse>('/view-once', undefined, accountId);

export const markCardViewedOnce = (cardId: string, accountId?: string | null) =>
  jsonApiRequest<{ ok: true; viewedAt: number }>(`/cards/${encodeURIComponent(cardId)}/view-once`, { method: 'POST', body: '{}' }, accountId);

export const fetchFolderInviteLinks = () =>
  jsonApiRequest<{ links: import('./protocol').FolderInviteLink[] }>('/folder-invites').then((r) => r.links);

export const createFolderInviteLink = (opts: {
  name: string;
  vaultIds: string[];
  role: 'editor' | 'viewer';
  expiresInDays?: number | null;
  maxUses?: number | null;
}) =>
  jsonApiRequest<{ link: import('./protocol').FolderInviteLink; links: import('./protocol').FolderInviteLink[] }>('/folder-invites', {
    method: 'POST',
    body: JSON.stringify(opts),
  });

export const revokeFolderInviteLink = (token: string) =>
  jsonApiRequest<{ links: import('./protocol').FolderInviteLink[] }>(`/folder-invites/${encodeURIComponent(token)}`, {
    method: 'DELETE',
  }).then((r) => r.links);

export async function previewFolderInviteLink(token: string): Promise<import('./protocol').FolderInvitePreview> {
  const res = await rawRequest(`/join-folder/${encodeURIComponent(token)}`);
  if (res.ok) return (await res.json()) as import('./protocol').FolderInvitePreview;
  const body = (await res.json().catch(() => ({}))) as { error?: string };
  throw new Error(body.error ?? 'This folder link could not be opened.');
}

export async function acceptFolderInviteLink(token: string): Promise<import('./protocol').JoinFolderResult> {
  const res = await rawRequest(`/join-folder/${encodeURIComponent(token)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  if (res.ok) return (await res.json()) as import('./protocol').JoinFolderResult;
  const body = (await res.json().catch(() => ({}))) as { error?: string };
  throw new Error(body.error ?? 'Could not join this folder.');
}

export const listSpaceFeeds = (vaultId: string) =>
  jsonApiRequest<SpaceFeedListResponse>(`/vaults/${encodeURIComponent(vaultId)}/feeds`).then((r) => r.feeds);

export const createSpaceFeed = (
  vaultId: string,
  body: {
    kind: SpaceFeedKind;
    url?: string;
    title?: string;
    platform?: FeedPlatform;
    intervalMinutes?: number;
    syncNow?: boolean;
    pttBoard?: string;
    minPush?: number;
    skipAnnouncements?: boolean;
    titleTags?: string[];
    keywords?: string[];
    authors?: string[];
  },
) =>
  jsonApiRequest<CreateSpaceFeedResponse>(`/vaults/${encodeURIComponent(vaultId)}/feeds`, {
    method: 'POST',
    body: JSON.stringify(body),
  });

export const updateSpaceFeed = (
  vaultId: string,
  feedId: string,
  patch: {
    title?: string;
    platform?: FeedPlatform;
    paused?: boolean;
    intervalMinutes?: number;
    rotateToken?: boolean;
    minPush?: number;
    skipAnnouncements?: boolean;
    titleTags?: string[];
    keywords?: string[];
    authors?: string[];
  },
) =>
  jsonApiRequest<CreateSpaceFeedResponse>(`/vaults/${encodeURIComponent(vaultId)}/feeds/${encodeURIComponent(feedId)}`, {
    method: 'PATCH',
    body: JSON.stringify(patch),
  });

export const deleteSpaceFeed = (vaultId: string, feedId: string) =>
  jsonApiRequest<{ ok: true }>(`/vaults/${encodeURIComponent(vaultId)}/feeds/${encodeURIComponent(feedId)}`, {
    method: 'DELETE',
  });

export const syncSpaceFeedNow = (vaultId: string, feedId: string) =>
  jsonApiRequest<SyncSpaceFeedResponse>(`/vaults/${encodeURIComponent(vaultId)}/feeds/${encodeURIComponent(feedId)}/sync`, {
    method: 'POST',
  });

export const clearSpaceFeeds = (vaultId: string, opts: { keepPinned?: boolean } = {}) =>
  jsonApiRequest<ClearSpaceFeedsResponse>(`/vaults/${encodeURIComponent(vaultId)}/feeds/clear`, {
    method: 'POST',
    body: JSON.stringify({ keepPinned: opts.keepPinned ?? true }),
  });

export const refetchFeedCard = (vaultId: string, cardId: string) =>
  jsonApiRequest<RefetchFeedCardResponse>(`/vaults/${encodeURIComponent(vaultId)}/feeds/refetch-card`, {
    method: 'POST',
    body: JSON.stringify({ cardId }),
  });

export const listSpaceFeedLogs = (vaultId: string, opts: { kind?: FeedFetchLogKind; limit?: number } = {}) => {
  const qs = new URLSearchParams();
  if (opts.kind) qs.set('kind', opts.kind);
  if (opts.limit) qs.set('limit', String(opts.limit));
  const suffix = qs.toString() ? `?${qs}` : '';
  return jsonApiRequest<SpaceFeedLogsResponse>(`/vaults/${encodeURIComponent(vaultId)}/feeds/logs${suffix}`).then(
    (r) => r.logs,
  );
};

export const clearSpaceFeedLogs = (vaultId: string) =>
  jsonApiRequest<{ ok: true }>(`/vaults/${encodeURIComponent(vaultId)}/feeds/logs`, {
    method: 'DELETE',
  });

export const fetchFeedDigestState = (
  opts: { vaultId?: string; limit?: number; lang?: string; profileOnly?: boolean; privateSpaces?: readonly string[] } = {},
  accountId?: string | null,
) => {
  const qs = new URLSearchParams();
  if (opts.vaultId) qs.set('vaultId', opts.vaultId);
  if (opts.limit) qs.set('limit', String(opts.limit));
  if (opts.lang) qs.set('lang', opts.lang);
  if (opts.profileOnly) qs.set('profileOnly', '1');
  // The PIN and hidden spaces unlocked now, whose posts count too when no space is asked for by itself. Whoever sends it shows
  // nothing of a locked one.
  if (opts.privateSpaces) qs.set('private', opts.privateSpaces.slice(0, 50).join(','));
  const suffix = qs.toString() ? `?${qs}` : '';
  return jsonApiRequest<FeedDigestStateResponse>(`/feeds/digest${suffix}`, undefined, accountId);
};

export const enrichFeedDigest = (
  body: { cardIds?: string[]; vaultId?: string; lang?: string; maxItems?: number; force?: boolean } = {},
  accountId?: string | null,
) =>
  jsonApiRequest<EnrichFeedDigestResponse>(
    '/feeds/digest/enrich',
    {
      method: 'POST',
      body: JSON.stringify(body),
    },
    accountId,
  );

export const saveFeedTasteProfile = (
  patch: Partial<
    Pick<
      FeedTasteProfile,
      | 'lang'
      | 'interestPrompt'
      | 'labelWeights'
      | 'authorWeights'
      | 'kindWeights'
      | 'sourceWeights'
      | 'serendipity'
      | 'autoDigest'
      | 'autoDigestSources'
      | 'autoSummarizePosts'
      | 'autoSummarizePostSources'
      | 'autoSummarizeComments'
      | 'autoSummarizeSources'
      | 'morningBriefingHour'
      | 'tzOffsetMinutes'
      | 'timeZone'
      | 'morningBriefingPush'
    >
  > & {
    resetLearned?: boolean;
    dismissCheckIn?: boolean;
  },
  accountId?: string | null,
) =>
  jsonApiRequest<FeedTasteResponse>(
    '/feeds/taste',
    {
      method: 'PUT',
      body: JSON.stringify(patch),
    },
    accountId,
  );

export const sendFeedFeedback = (cardId: string, signal: FeedFeedbackSignal, accountId?: string | null) =>
  jsonApiRequest<FeedFeedbackResponse>(
    '/feeds/feedback',
    {
      method: 'POST',
      body: JSON.stringify({ cardId, signal }),
    },
    accountId,
  );

export const sendFeedFeedbackBatch = (
  events: { cardId: string; signal: FeedFeedbackSignal; passed?: true }[],
  opts: { keepalive?: boolean } = {},
  accountId?: string | null,
) =>
  jsonApiRequest<FeedFeedbackBatchResponse>(
    '/feeds/feedback/batch',
    {
      method: 'POST',
      body: JSON.stringify({ events }),
      ...(opts.keepalive ? { keepalive: true } : {}),
    },
    accountId,
  );

export const fetchFeedBriefing = (body: {
  windowKey?: FeedBriefingWindow;
  label?: string;
  vaultId?: string;
  /** Over all feeds, the PIN and hidden spaces unlocked now, to be included. */
  privateSpaces?: readonly string[];
  lang?: string;
  force?: boolean;
} = {}) =>
  jsonApiRequest<FeedBriefingResponse>('/feeds/briefing', {
    method: 'POST',
    body: JSON.stringify(body),
  });

export const askMyFeed = (body: {
  question: string;
  windowKey?: FeedBriefingWindow;
  label?: string;
  vaultId?: string;
  /** Over all feeds, the PIN and hidden spaces unlocked now, to be included. */
  privateSpaces?: readonly string[];
  lang?: string;
}) =>
  jsonApiRequest<FeedAskResponse>('/feeds/ask', {
    method: 'POST',
    body: JSON.stringify(body),
  });

export const fetchPttComments = (cardId: string, refresh = false) =>
  jsonApiRequest<PttCommentsResponse>(
    `/feeds/ptt/comments?cardId=${encodeURIComponent(cardId)}${refresh ? '&refresh=1' : ''}`,
  );

export const summarizePttComments = (cardId: string, opts: { lang?: string; refresh?: boolean; force?: boolean } = {}) =>
  jsonApiRequest<PttCommentsSummaryResponse>('/feeds/ptt/comments/summarize', {
    method: 'POST',
    body: JSON.stringify({ cardId, ...opts }),
  });

export const summarizeDcardComments = (cardId: string, opts: { lang?: string; force?: boolean } = {}) =>
  jsonApiRequest<PttCommentsSummaryResponse>('/feeds/dcard/comments/summarize', {
    method: 'POST',
    body: JSON.stringify({ cardId, ...opts }),
  });

export const resolveShortMedia = (body: {
  url: string;
  password?: string;
  candidatePasswords?: string[];
}) =>
  jsonApiRequest<ShortMediaResolveResponse>('/feeds/resolve-short-media', {
    method: 'POST',
    body: JSON.stringify(body),
  });

export type { FeedFetchLogItem, FeedFetchLogKind, PttCommentsResponse, PttCommentsSummaryResponse, RefetchFeedCardResponse, ShortMediaResolveResponse, SpaceFeedItem };

/** Sends a scrubbed client crash/error summary when signed in (best-effort, never throws). */
export async function sendTelemetryError(payload: {
  platform: string;
  appVersion?: string;
  route: string;
  errorName: string;
  message: string;
}): Promise<void> {
  if (!requestAccount) return;
  const headers: Record<string, string> = { 'content-type': 'application/json', 'X-Account': requestAccount };
  await fetch('/api/telemetry/errors', {
    method: 'POST',
    credentials: 'same-origin',
    keepalive: true,
    headers,
    body: JSON.stringify(payload),
  }).catch(() => undefined);
}


