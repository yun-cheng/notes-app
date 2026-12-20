/**
 * Typed window.postMessage client for talking to the installed Notes Social Feed Bridge
 * Chrome extension (`extension/notes-bridge.js`) from the Notes web app.
 *
 * All Dcard configuration (boards, posts/board, auto-sync schedule, vault binding) lives in the Notes app
 * and is pushed down to the extension automatically — no manual copy-paste or board typing in the extension.
 */

import { useSyncExternalStore } from 'react';
import { parseDcardPostUrl } from '../domain/dcardParser';

const CHANNEL = 'notes-feed-bridge';
const AUTO_SYNC_COOLDOWN_MS = 5 * 60_000;
const MAX_COOLDOWN_ENTRIES = 200;
export const DCARD_PARSER_VERSION = 5;

export interface DcardExtensionStatus {
  installed: true;
  version: string;
  hasDcardToken: boolean;
  /** Non-secret vault ID bound via 1-click/auto pairing (null when token was pasted manually in popup). */
  dcardVaultId: string | null;
  dcardSpaceName: string | null;
  dcardBoards: string[];
  postsPerBoard: number;
  autoSyncMinutes: number;
  lastSyncedAt: number | null;
  /** True when the extension last hit a Cloudflare browser-verification interstitial on Dcard. */
  needsVerification?: boolean;
  needsVerificationAt?: number | null;
}

export interface DcardVerificationAlert {
  vaultId: string;
  message: string;
  url: string;
  since: number;
  dismissed: boolean;
}

export interface DcardBoardSyncResult {
  ok: boolean;
  boardsSynced?: number;
  totalFound?: number;
  imported?: number;
  updated?: number;
  skipped?: number;
  rejected?: number;
  missingToken?: boolean;
  needsVerification?: boolean;
  error?: string;
}

export interface DcardPostSyncResult {
  ok: boolean;
  source?: string;
  imported?: number;
  updated?: number;
  skipped?: number;
  author?: string;
  commentCount?: number;
  likeCount?: number;
  collectionCount?: number;
  missingToken?: boolean;
  needsVerification?: boolean;
  error?: string;
}

export interface DcardPostsBatchSyncResult {
  ok: boolean;
  refreshed?: number;
  imported?: number;
  updated?: number;
  skipped?: number;
  missingToken?: boolean;
  needsVerification?: boolean;
  error?: string;
}

export interface DcardTopicPostPreview {
  externalId: string;
  postId: string;
  title: string;
  text?: string;
  url: string;
  author?: string;
  publishedAt?: number;
  images?: string[];
  dcardForum?: string;
  dcardForumName?: string;
  dcardLikeCount?: number;
  dcardCommentCount?: number;
  dcardCollectionCount?: number;
  dcardImpressions?: number;
  dcardImpressionLabel?: string;
  dcardAuthorGender?: 'M' | 'F' | 'D';
  dcardAuthorAvatar?: string;
  dcardTopics?: string[];
}

export interface DcardTopicFetchResult {
  ok: boolean;
  topic?: string;
  source?: string;
  items?: DcardTopicPostPreview[];
  needsVerification?: boolean;
  error?: string;
}

export interface DcardConfigureResult {
  ok: boolean;
  configured?: boolean;
  dcardVaultId?: string | null;
  dcardSpaceName?: string | null;
  dcardBoards?: string[];
  postsPerBoard?: number;
  autoSyncMinutes?: number;
  error?: string;
}

/** True when the installed extension has a Dcard token bound to `vaultId` (or manually pasted without a vault lock). */
export function isDcardExtensionLinkedToVault(
  status: DcardExtensionStatus | null,
  vaultId: string | undefined,
): boolean {
  if (!status?.installed || !status.hasDcardToken || !vaultId) return false;
  return !status.dcardVaultId || status.dcardVaultId === vaultId;
}

let reqSeq = 0;
const postAutoSyncTimestamps = new Map<string, number>();

function nextRequestId(): string {
  reqSeq = (reqSeq + 1) % 1_000_000;
  return `nfb-${Date.now().toString(36)}-${reqSeq}`;
}

function sendBridgeRequest<T>(action: string, payload: Record<string, unknown>, timeoutMs: number): Promise<T | null> {
  if (typeof window === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    const requestId = nextRequestId();
    let settled = false;
    const finish = (value: T | null) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      window.removeEventListener('message', onMessage);
      resolve(value);
    };
    const onMessage = (event: MessageEvent) => {
      if (event.source !== window) return;
      const data = event.data as Record<string, unknown> | null;
      if (!data || typeof data !== 'object') return;
      if (data.channel !== CHANNEL || data.direction !== 'ext-to-web' || data.requestId !== requestId) return;
      finish(data as unknown as T);
    };
    const timer = window.setTimeout(() => finish(null), timeoutMs);
    window.addEventListener('message', onMessage);
    window.postMessage(
      {
        channel: CHANNEL,
        direction: 'web-to-ext',
        requestId,
        action,
        payload,
      },
      window.location.origin,
    );
  });
}

const DEFAULT_DCARD_VERIFY_URL = 'https://www.dcard.tw/f';
const DEFAULT_DCARD_VERIFY_MSG = 'Dcard needs browser verification to fetch posts and comments in this Space.';

function sanitizeDcardVerifyUrl(raw?: string): string {
  if (!raw) return DEFAULT_DCARD_VERIFY_URL;
  const parsedPost = parseDcardPostUrl(raw);
  if (parsedPost) return parsedPost.canonicalUrl;
  try {
    const u = new URL(raw);
    if (u.protocol === 'https:' && (u.hostname === 'www.dcard.tw' || u.hostname === 'dcard.tw')) {
      return u.href;
    }
  } catch {
    // fallback below
  }
  return DEFAULT_DCARD_VERIFY_URL;
}

// Reactive per-vault Dcard verification store shared across Space banner, Post reader, Topic feed, and Settings.
let verificationAlerts = new Map<string, DcardVerificationAlert>();
const verificationListeners = new Set<() => void>();

function emitVerificationChange() {
  verificationAlerts = new Map(verificationAlerts);
  for (const fn of verificationListeners) fn();
}

function subscribeVerification(fn: () => void): () => void {
  verificationListeners.add(fn);
  return () => verificationListeners.delete(fn);
}

export function reportDcardVerificationNeeded(
  vaultId: string | undefined,
  opts?: { message?: string; url?: string; since?: number; keepDismissed?: boolean },
): void {
  const key = vaultId?.trim() || '*';
  const prev = verificationAlerts.get(key);
  const nextUrl = opts?.url ? sanitizeDcardVerifyUrl(opts.url) : prev?.url ?? DEFAULT_DCARD_VERIFY_URL;
  const nextMessage = opts?.message?.trim() || prev?.message || DEFAULT_DCARD_VERIFY_MSG;
  const nextSince = typeof opts?.since === 'number' && opts.since > 0 ? opts.since : Date.now();
  const nextDismissed = opts?.keepDismissed ? (prev?.dismissed ?? false) : false;
  if (
    prev &&
    prev.message === nextMessage &&
    prev.url === nextUrl &&
    prev.dismissed === nextDismissed &&
    Math.abs(prev.since - nextSince) < 1000
  ) {
    return;
  }
  verificationAlerts.set(key, {
    vaultId: key,
    message: nextMessage,
    url: nextUrl,
    since: nextSince,
    dismissed: nextDismissed,
  });
  emitVerificationChange();
}

export function clearDcardVerificationNeeded(vaultId?: string): void {
  if (verificationAlerts.size === 0) return;
  const key = vaultId?.trim() || '';
  if (!key) {
    verificationAlerts.clear();
    emitVerificationChange();
    return;
  }
  const removedScoped = verificationAlerts.delete(key);
  const removedWildcard = verificationAlerts.delete('*');
  if (removedScoped || removedWildcard) emitVerificationChange();
}

export function dismissDcardVerificationAlert(vaultId: string | undefined): void {
  const key = vaultId?.trim() || '*';
  const cur = verificationAlerts.get(key) ?? verificationAlerts.get('*');
  if (!cur || cur.dismissed) return;
  verificationAlerts.set(cur.vaultId, { ...cur, dismissed: true });
  emitVerificationChange();
}

export function getDcardVerificationAlert(vaultId: string | undefined): DcardVerificationAlert | null {
  if (!vaultId) return verificationAlerts.get('*') ?? null;
  return verificationAlerts.get(vaultId) ?? verificationAlerts.get('*') ?? null;
}

/** Reactive verification alert for a Dcard Space (returns null when verified or cleared). */
export function useDcardVerification(vaultId: string | undefined): DcardVerificationAlert | null {
  const map = useSyncExternalStore(
    subscribeVerification,
    () => verificationAlerts,
    () => verificationAlerts,
  );
  if (!vaultId) return map.get('*') ?? null;
  return map.get(vaultId) ?? map.get('*') ?? null;
}

let inFlightFocusRecheck: Promise<DcardExtensionStatus | null> | null = null;
let lastFocusRecheckAt = 0;

/**
 * Coalesced extension ping used by focus/visibilitychange listeners so multiple mounted components
 * (Space banner, Post reader, Topic feed) share a single ping on tab return instead of spamming 3–4 pings.
 */
export function recheckDcardVerificationOnFocus(minGapMs = 1500): Promise<DcardExtensionStatus | null> {
  const now = Date.now();
  if (inFlightFocusRecheck) return inFlightFocusRecheck;
  if (now - lastFocusRecheckAt < minGapMs) return Promise.resolve(null);
  lastFocusRecheckAt = now;
  inFlightFocusRecheck = pingDcardExtension().finally(() => {
    inFlightFocusRecheck = null;
  });
  return inFlightFocusRecheck;
}

/** Fast check for whether the Notes Social Feed Bridge extension is installed and configured for Dcard. */
export async function pingDcardExtension(timeoutMs = 1200): Promise<DcardExtensionStatus | null> {
  const res = await sendBridgeRequest<Record<string, unknown>>('PING', {}, timeoutMs);
  if (!res || res.ok !== true || res.installed !== true) return null;
  const dcardVaultId =
    typeof res.dcardVaultId === 'string' && res.dcardVaultId.trim() ? res.dcardVaultId.trim() : null;
  const needsVerification = typeof res.needsVerification === 'boolean' ? res.needsVerification : undefined;
  const needsVerificationAt = typeof res.needsVerificationAt === 'number' ? res.needsVerificationAt : null;
  if (needsVerification === true) {
    reportDcardVerificationNeeded(dcardVaultId ?? undefined, {
      since: needsVerificationAt ?? undefined,
      keepDismissed: true,
    });
  } else if (needsVerification === false) {
    clearDcardVerificationNeeded(dcardVaultId ?? undefined);
  }
  return {
    installed: true,
    version: typeof res.version === 'string' ? res.version : '0.3.0',
    hasDcardToken: res.hasDcardToken === true,
    dcardVaultId,
    dcardSpaceName: typeof res.dcardSpaceName === 'string' && res.dcardSpaceName.trim() ? res.dcardSpaceName.trim() : null,
    dcardBoards: Array.isArray(res.dcardBoards) ? res.dcardBoards.filter((b): b is string => typeof b === 'string') : [],
    postsPerBoard: typeof res.postsPerBoard === 'number' ? res.postsPerBoard : 20,
    autoSyncMinutes: typeof res.autoSyncMinutes === 'number' ? res.autoSyncMinutes : 0,
    lastSyncedAt: typeof res.lastSyncedAt === 'number' ? res.lastSyncedAt : null,
    needsVerification,
    needsVerificationAt,
  };
}

/** Auto/1-click pairing: sends the Dcard bridge token, Push URL, space metadata, and sync settings straight to the extension. */
export async function configureDcardExtension(opts: {
  pushUrl: string;
  token: string;
  vaultId?: string;
  spaceName?: string;
  boards?: readonly string[];
  postsPerBoard?: number;
  autoSyncMinutes?: number;
}): Promise<DcardConfigureResult> {
  const res = await sendBridgeRequest<DcardConfigureResult>(
    'CONFIGURE_DCARD',
    {
      pushUrl: opts.pushUrl,
      token: opts.token,
      ...(opts.vaultId ? { vaultId: opts.vaultId } : {}),
      ...(opts.spaceName ? { spaceName: opts.spaceName } : {}),
      ...(opts.boards?.length ? { boards: [...opts.boards] } : {}),
      ...(typeof opts.postsPerBoard === 'number' ? { postsPerBoard: opts.postsPerBoard } : {}),
      ...(typeof opts.autoSyncMinutes === 'number' ? { autoSyncMinutes: opts.autoSyncMinutes } : {}),
    },
    3_000,
  );
  if (!res) return { ok: false, error: 'Chrome extension did not respond.' };
  return res;
}

/** Pushes app-managed Dcard board/schedule settings to an already-paired extension without rotating the token. */
export async function syncDcardConfigToExtension(opts: {
  vaultId: string;
  spaceName?: string;
  boards?: readonly string[];
  postsPerBoard?: number;
  autoSyncMinutes?: number;
}): Promise<DcardConfigureResult> {
  const res = await sendBridgeRequest<DcardConfigureResult>(
    'SYNC_DCARD_CONFIG',
    {
      vaultId: opts.vaultId,
      ...(opts.spaceName ? { spaceName: opts.spaceName } : {}),
      ...(opts.boards?.length ? { boards: [...opts.boards] } : {}),
      ...(typeof opts.postsPerBoard === 'number' ? { postsPerBoard: opts.postsPerBoard } : {}),
      ...(typeof opts.autoSyncMinutes === 'number' ? { autoSyncMinutes: opts.autoSyncMinutes } : {}),
    },
    3_000,
  );
  if (!res) return { ok: false, error: 'Chrome extension did not respond.' };
  return res;
}

/** Triggers background syncing of configured Dcard boards via the Chrome extension. */
export async function syncDcardBoardsViaExtension(opts?: {
  vaultId?: string;
  boards?: readonly string[];
  postsPerBoard?: number;
  sort?: 'popular' | 'latest';
}): Promise<DcardBoardSyncResult> {
  const res = await sendBridgeRequest<DcardBoardSyncResult>(
    'SYNC_DCARD_BOARDS',
    {
      ...(opts?.vaultId ? { vaultId: opts.vaultId } : {}),
      ...(opts?.boards?.length ? { boards: [...opts.boards] } : {}),
      ...(typeof opts?.postsPerBoard === 'number' ? { postsPerBoard: opts.postsPerBoard } : {}),
      ...(opts?.sort ? { sort: opts.sort } : {}),
    },
    75_000,
  );
  if (!res) return { ok: false, error: 'Chrome extension timed out while syncing Dcard boards.' };
  if (res.ok) clearDcardVerificationNeeded(opts?.vaultId);
  else if (res.needsVerification) {
    reportDcardVerificationNeeded(opts?.vaultId, {
      message: 'Dcard needs browser verification to fetch posts and comments in this Space.',
    });
  }
  return res;
}

/** Fetches a single clicked Dcard post (full article, real author, likes/comments/saved, B1/B2 replies) in the background. */
export async function syncDcardPostViaExtension(opts: {
  vaultId?: string;
  url?: string;
  postId?: string;
  forum?: string;
}): Promise<DcardPostSyncResult> {
  const res = await sendBridgeRequest<DcardPostSyncResult>(
    'SYNC_DCARD_POST',
    {
      ...(opts.vaultId ? { vaultId: opts.vaultId } : {}),
      ...(opts.url ? { url: opts.url } : {}),
      ...(opts.postId ? { postId: opts.postId } : {}),
      ...(opts.forum ? { forum: opts.forum } : {}),
    },
    35_000,
  );
  if (!res) return { ok: false, error: 'Chrome extension timed out while syncing this Dcard post.' };
  if (res.ok) clearDcardVerificationNeeded(opts.vaultId);
  else if (res.needsVerification) {
    reportDcardVerificationNeeded(opts.vaultId, {
      message: 'Dcard needs browser verification before syncing posts and comments.',
      url: opts.url,
    });
  }
  return res;
}

/** Fetches Dcard posts tagged with `#topic` via the Chrome extension for in-app topic browsing (without auto-importing). */
export async function fetchDcardTopicViaExtension(opts: {
  topic: string;
  limit?: number;
  vaultId?: string;
}): Promise<DcardTopicFetchResult> {
  const cleanTopic = opts.topic.replace(/^[#＃]+/, '').trim().slice(0, 40);
  if (!cleanTopic) return { ok: false, error: 'Missing topic name.' };
  const res = await sendBridgeRequest<DcardTopicFetchResult>(
    'FETCH_DCARD_TOPIC',
    {
      topic: cleanTopic,
      limit: Math.max(5, Math.min(30, opts.limit ?? 20)),
    },
    35_000,
  );
  if (!res) return { ok: false, error: 'Chrome extension timed out while loading Dcard topic posts.' };
  if (res.ok) clearDcardVerificationNeeded(opts.vaultId);
  else if (res.needsVerification) {
    reportDcardVerificationNeeded(opts.vaultId, {
      message: `Dcard needs browser verification before loading #${cleanTopic} posts.`,
      url: `https://www.dcard.tw/topics/${encodeURIComponent(cleanTopic)}`,
    });
  }
  return res;
}

/** Batch-refreshes up to 15 existing Dcard posts (e.g. upgrading older `匿名` cards or missing saved counts). */
export async function syncDcardPostsBatchViaExtension(
  posts: readonly { url?: string; postId?: string; forum?: string }[],
  opts?: { vaultId?: string },
): Promise<DcardPostsBatchSyncResult> {
  const res = await sendBridgeRequest<DcardPostsBatchSyncResult>(
    'SYNC_DCARD_POSTS_BATCH',
    {
      posts: posts.slice(0, 15),
      ...(opts?.vaultId ? { vaultId: opts.vaultId } : {}),
    },
    90_000,
  );
  if (!res) return { ok: false, error: 'Chrome extension timed out while refreshing existing Dcard posts.' };
  if (res.ok) clearDcardVerificationNeeded(opts?.vaultId);
  else if (res.needsVerification) {
    reportDcardVerificationNeeded(opts?.vaultId, {
      message: 'Dcard needs browser verification to refresh posts in this Space.',
    });
  }
  return res;
}

/** True when a card hasn't been auto-synced in the last 5 minutes (prevents redundant fetches on rapid re-opens). */
export function shouldAutoSyncDcardPost(key: string, now = Date.now()): boolean {
  const last = postAutoSyncTimestamps.get(key);
  return last === undefined || now - last >= AUTO_SYNC_COOLDOWN_MS;
}

export function markDcardPostAutoSynced(key: string, now = Date.now()): void {
  if (postAutoSyncTimestamps.size >= MAX_COOLDOWN_ENTRIES && !postAutoSyncTimestamps.has(key)) {
    const oldest = postAutoSyncTimestamps.keys().next().value;
    if (oldest !== undefined) postAutoSyncTimestamps.delete(oldest);
  }
  postAutoSyncTimestamps.set(key, now);
}

export function clearDcardPostAutoSynced(key: string): void {
  postAutoSyncTimestamps.delete(key);
}

const upgradeKey = (vaultId: string) => `notes:dcard-parser-v${DCARD_PARSER_VERSION}:${vaultId}`;

/** True when this vault has not yet run an automatic background upgrade pass for `DCARD_PARSER_VERSION`. */
export function needsDcardParserAutoUpgrade(vaultId: string): boolean {
  if (typeof localStorage === 'undefined' || !vaultId) return false;
  try {
    return localStorage.getItem(upgradeKey(vaultId)) !== '1';
  } catch {
    return false;
  }
}

export function markDcardParserAutoUpgraded(vaultId: string): void {
  if (typeof localStorage === 'undefined' || !vaultId) return;
  try {
    localStorage.setItem(upgradeKey(vaultId), '1');
  } catch {
    // Ignore storage quota / private mode failures.
  }
}
