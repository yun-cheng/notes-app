/**
 * Typed window.postMessage client for talking to the installed Notes Social Feed Bridge
 * Chrome extension (`extension/notes-bridge.js`) from the Notes web app.
 *
 * All Dcard configuration (boards, posts/board, auto-sync schedule, vault binding) lives in the Notes app
 * and is pushed down to the extension automatically — no manual copy-paste or board typing in the extension.
 */

import { useSyncExternalStore } from 'react';
import { parseDcardPostUrl, sanitizeDcardSubComments } from '../domain/dcardParser';
import type { DcardSubComment } from '../domain/types';

const CHANNEL = 'notes-feed-bridge';
const AUTO_SYNC_COOLDOWN_MS = 30 * 60_000;
const MAX_COOLDOWN_ENTRIES = 200;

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
  hotPrefetchLimit?: number;
  lastSyncedAt: number | null;
  cooldownUntil?: number | null;
  /** Epoch ms until automatic Dcard syncing is paused due to HTTP 429 rate limiting. */
  rateLimitedUntil?: number | null;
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
  kind?: 'verify' | 'rate_limit';
  until?: number;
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
  /** Dcard refused some or all of it: nothing the person can do but try later. */
  blocked?: boolean;
  inCooldown?: boolean;
  rateLimited?: boolean;
  rateLimitedUntil?: number;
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
  commentsIncluded?: boolean;
  expectedComments?: number | null;
  likeCount?: number;
  collectionCount?: number;
  missingToken?: boolean;
  needsVerification?: boolean;
  inCooldown?: boolean;
  rateLimited?: boolean;
  rateLimitedUntil?: number;
  error?: string;
}

export interface DcardPostCommentsSyncResult {
  ok: boolean;
  source?: string;
  updated?: number;
  commentCount?: number;
  deferredDirectApi?: boolean;
  missingToken?: boolean;
  needsVerification?: boolean;
  inCooldown?: boolean;
  rateLimited?: boolean;
  rateLimitedUntil?: number;
  notFound?: boolean;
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
  blocked?: boolean;
  inCooldown?: boolean;
  rateLimited?: boolean;
  rateLimitedUntil?: number;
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
  rateLimited?: boolean;
  rateLimitedUntil?: number;
  inCooldown?: boolean;
  error?: string;
}

export interface DcardSubcommentsFetchResult {
  ok: boolean;
  floor?: number;
  commentId?: string;
  subComments?: DcardSubComment[];
  needsVerification?: boolean;
  rateLimited?: boolean;
  rateLimitedUntil?: number;
  inCooldown?: boolean;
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
  hotPrefetchLimit?: number;
  error?: string;
}

export interface DcardFetchLogItem {
  id: string;
  at: number;
  vaultId?: string | null;
  kind: 'board' | 'post' | 'comments' | 'topic';
  target: string;
  source: string;
  status: 'ok' | 'rate_limited' | 'verify' | 'error' | 'skipped';
  count?: number;
  imported?: number;
  updated?: number;
  message?: string;
}

export interface DcardFetchLogResult {
  ok: boolean;
  logs?: DcardFetchLogItem[];
  error?: string;
}

export interface ShortMediaNewTabUnlockResult {
  ok: boolean;
  opened?: boolean;
  autoFilled?: boolean;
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
let cachedExtensionId: string | null = null;
let cachedSupportsPairingPort = false;
let cachedExtensionDetected: boolean | null = null;
const postAutoSyncTimestamps = new Map<string, number>();

/** Synchronous hint of whether the Notes Chrome extension has been detected on this page (`false` lets click handlers call `window.open` synchronously without hitting popup blockers). */
export function isNotesExtensionKnownInstalled(): boolean | null {
  return cachedExtensionDetected;
}

function nextRequestId(): string {
  reqSeq = (reqSeq + 1) % 1_000_000;
  return `nfb-${Date.now().toString(36)}-${reqSeq}`;
}

function getTrustedTopWindowOrigin(): string | null {
  if (typeof window === 'undefined') return null;
  if (window.top !== window) return null;
  const origin = typeof window.location?.origin === 'string' ? window.location.origin : '';
  if (!origin || origin === 'null') return null;
  return origin;
}

type ChromeRuntimeLike = {
  sendMessage?: (
    extensionId: string,
    message: Record<string, unknown>,
    callback: (response: unknown) => void,
  ) => void;
  lastError?: { message?: string };
};

function getExternallyConnectableRuntime(): ChromeRuntimeLike | null {
  const g = globalThis as unknown as { chrome?: { runtime?: ChromeRuntimeLike } };
  const rt = g.chrome?.runtime;
  return rt && typeof rt.sendMessage === 'function' ? rt : null;
}

function sendViaExternallyConnectable<T>(
  extensionId: string,
  action: string,
  payload: Record<string, unknown>,
  timeoutMs: number,
): Promise<T | null> {
  const runtime = getExternallyConnectableRuntime();
  const sendMessage = runtime?.sendMessage;
  if (!runtime || !sendMessage || !extensionId) return Promise.resolve(null);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: T | null) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      resolve(value);
    };
    const timer = window.setTimeout(() => finish(null), timeoutMs);
    try {
      sendMessage.call(
        runtime,
        extensionId,
        { type: 'NOTES_WEB_BRIDGE', action, payload },
        (res) => {
          if (runtime.lastError || !res || typeof res !== 'object') {
            finish(null);
            return;
          }
          finish(res as T);
        },
      );
    } catch {
      finish(null);
    }
  });
}

function sendPairingViaMessageChannel<T>(
  payload: Record<string, unknown>,
  timeoutMs: number,
): Promise<T | null> {
  const origin = getTrustedTopWindowOrigin();
  if (!origin || typeof MessageChannel !== 'function') return Promise.resolve(null);
  return new Promise((resolve) => {
    const requestId = nextRequestId();
    const mc = new MessageChannel();
    let settled = false;
    let sentPayload = false;
    const finish = (value: T | null) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      try {
        mc.port1.onmessage = null;
        mc.port1.close();
      } catch {
        // ignore
      }
      resolve(value);
    };
    const timer = window.setTimeout(() => finish(null), timeoutMs);
    mc.port1.onmessage = (event: MessageEvent) => {
      const data = event.data as Record<string, unknown> | null;
      if (!data || typeof data !== 'object' || data.requestId !== requestId) return;
      if (data.ready === true && !sentPayload) {
        sentPayload = true;
        try {
          mc.port1.postMessage({ action: 'CONFIGURE_DCARD', requestId, payload });
        } catch {
          finish(null);
        }
        return;
      }
      finish(data as unknown as T);
    };
    try {
      mc.port1.start?.();
      window.postMessage(
        {
          channel: CHANNEL,
          direction: 'web-to-ext',
          requestId,
          action: 'PAIR_PORT',
        },
        origin,
        [mc.port2],
      );
    } catch {
      finish(null);
    }
  });
}

function sendBridgeRequest<T>(action: string, payload: Record<string, unknown>, timeoutMs: number): Promise<T | null> {
  const origin = getTrustedTopWindowOrigin();
  if (!origin) return Promise.resolve(null);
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
      if (window.top !== window) return;
      if (event.source !== window || event.origin !== origin) return;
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
      origin,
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

function formatRateLimitMessage(until?: number): string {
  if (typeof until === 'number' && until > Date.now()) {
    const mins = Math.max(1, Math.ceil((until - Date.now()) / 60_000));
    return `Dcard rate-limited requests (429) — automatic sync paused for ~${mins} min. Browsing Dcard normally still passively captures posts.`;
  }
  return 'Dcard rate-limited requests (429) — automatic sync paused temporarily. Browsing Dcard normally still passively captures posts.';
}

function isActiveRateLimit(alert: DcardVerificationAlert | undefined, now = Date.now()): boolean {
  return alert?.kind === 'rate_limit' && typeof alert.until === 'number' && alert.until > now;
}

export function reportDcardVerificationNeeded(
  vaultId: string | undefined,
  opts?: { message?: string; url?: string; since?: number; keepDismissed?: boolean; kind?: 'verify' | 'rate_limit'; until?: number },
): void {
  const key = vaultId?.trim() || '*';
  const prev = verificationAlerts.get(key);
  const nextKind = opts?.kind ?? 'verify';
  const globalAlert = key !== '*' ? verificationAlerts.get('*') : undefined;
  // Never downgrade or shadow an active unexpired 429 rate_limit banner (vault-scoped OR wildcard `*`) with a verify alert.
  if (nextKind === 'verify' && (isActiveRateLimit(prev) || isActiveRateLimit(globalAlert))) {
    return;
  }
  const nextUntil =
    nextKind === 'rate_limit'
      ? typeof opts?.until === 'number'
        ? opts.until
        : prev?.kind === 'rate_limit'
          ? prev.until
          : undefined
      : undefined;
  const nextUrl = opts?.url ? sanitizeDcardVerifyUrl(opts.url) : prev?.url ?? DEFAULT_DCARD_VERIFY_URL;
  const nextMessage =
    opts?.message?.trim() ||
    (nextKind === 'rate_limit'
      ? formatRateLimitMessage(nextUntil)
      : prev?.kind === nextKind && prev?.message
        ? prev.message
        : DEFAULT_DCARD_VERIFY_MSG);
  const nextSince = typeof opts?.since === 'number' && opts.since > 0 ? opts.since : Date.now();
  // Only preserve a dismissed state when updating the same alert kind (never suppress a new rate_limit after a dismissed verify).
  const nextDismissed = opts?.keepDismissed && prev?.kind === nextKind ? (prev?.dismissed ?? false) : false;
  if (
    prev &&
    prev.message === nextMessage &&
    prev.url === nextUrl &&
    prev.kind === nextKind &&
    prev.until === nextUntil &&
    prev.dismissed === nextDismissed &&
    Math.abs(prev.since - nextSince) < 1000
  ) {
    return;
  }
  if (key === '*' && nextKind === 'rate_limit') {
    // Clear non-rate_limit vault alerts so an active global 429 banner is never shadowed by a stale per-vault verify alert.
    for (const [k, v] of verificationAlerts.entries()) {
      if (k !== '*' && !isActiveRateLimit(v)) verificationAlerts.delete(k);
    }
  }
  verificationAlerts.set(key, {
    vaultId: key,
    message: nextMessage,
    url: nextUrl,
    since: nextSince,
    dismissed: nextDismissed,
    kind: nextKind,
    ...(typeof nextUntil === 'number' ? { until: nextUntil } : {}),
  });
  emitVerificationChange();
}

export function clearDcardVerificationNeeded(vaultId?: string, opts?: { clearRateLimit?: boolean }): void {
  if (verificationAlerts.size === 0) return;
  const clearRl = opts?.clearRateLimit === true;
  const shouldKeep = (alert: DcardVerificationAlert | undefined) =>
    !clearRl && alert?.kind === 'rate_limit' && typeof alert.until === 'number' && alert.until > Date.now();
  const key = vaultId?.trim() || '';
  if (!key) {
    if (clearRl) {
      verificationAlerts.clear();
      emitVerificationChange();
      return;
    }
    let changed = false;
    for (const [k, v] of verificationAlerts.entries()) {
      if (!shouldKeep(v)) {
        verificationAlerts.delete(k);
        changed = true;
      }
    }
    if (changed) emitVerificationChange();
    return;
  }
  let changed = false;
  if (verificationAlerts.has(key) && !shouldKeep(verificationAlerts.get(key))) {
    verificationAlerts.delete(key);
    changed = true;
  }
  if (verificationAlerts.has('*') && !shouldKeep(verificationAlerts.get('*'))) {
    verificationAlerts.delete('*');
    changed = true;
  }
  if (changed) emitVerificationChange();
}

export function dismissDcardVerificationAlert(vaultId: string | undefined): void {
  const cur = resolveVerificationAlert(verificationAlerts, vaultId);
  if (!cur || cur.dismissed) return;
  verificationAlerts.set(cur.vaultId, { ...cur, dismissed: true });
  emitVerificationChange();
}

function resolveVerificationAlert(
  map: ReadonlyMap<string, DcardVerificationAlert>,
  vaultId: string | undefined,
): DcardVerificationAlert | null {
  const globalAlert = map.get('*') ?? null;
  const key = vaultId?.trim() || '';
  if (!key) return globalAlert;
  const vaultAlert = map.get(key) ?? null;
  // Prefer an active global 429 rate-limit banner over a vault-scoped verify or expired alert so retries stay paused during cooldown.
  if (globalAlert && isActiveRateLimit(globalAlert) && (!vaultAlert || !isActiveRateLimit(vaultAlert))) {
    return globalAlert;
  }
  return vaultAlert ?? globalAlert;
}

export function getDcardVerificationAlert(vaultId: string | undefined): DcardVerificationAlert | null {
  return resolveVerificationAlert(verificationAlerts, vaultId);
}

/** Reactive verification alert for a Dcard Space (returns null when verified or cleared). */
export function useDcardVerification(vaultId: string | undefined): DcardVerificationAlert | null {
  const map = useSyncExternalStore(
    subscribeVerification,
    () => verificationAlerts,
    () => verificationAlerts,
  );
  return resolveVerificationAlert(map, vaultId);
}

let inFlightFocusRecheck: Promise<DcardExtensionStatus | null> | null = null;
let lastFocusRecheckAt = 0;
let bridgeEpoch = 0;

/**
 * Coalesced extension ping used by focus/visibilitychange listeners so multiple mounted components
 * (Space banner, Post reader, Topic feed) share a single ping on tab return instead of spamming 3–4 pings.
 */
export function recheckDcardVerificationOnFocus(minGapMs = 1500): Promise<DcardExtensionStatus | null> {
  const now = Date.now();
  if (inFlightFocusRecheck) return inFlightFocusRecheck;
  if (now - lastFocusRecheckAt < minGapMs) return Promise.resolve(null);
  lastFocusRecheckAt = now;
  const epoch = bridgeEpoch;
  const p = pingDcardExtension().finally(() => {
    if (epoch === bridgeEpoch && inFlightFocusRecheck === p) inFlightFocusRecheck = null;
  });
  inFlightFocusRecheck = p;
  return p;
}

/** Clears all in-memory extension bridge state (verification alerts, post sync cooldowns, cached extension ID) on sign-out/switch. */
export function resetDcardExtensionBridgeState(): void {
  bridgeEpoch++;
  clearDcardVerificationNeeded(undefined, { clearRateLimit: true });
  postAutoSyncTimestamps.clear();
  cachedExtensionId = null;
  cachedSupportsPairingPort = false;
  cachedExtensionDetected = null;
  inFlightFocusRecheck = null;
  lastFocusRecheckAt = 0;
}

/** Fast check for whether the Notes Social Feed Bridge extension is installed and configured for Dcard. */
export async function pingDcardExtension(timeoutMs = 1200): Promise<DcardExtensionStatus | null> {
  const epoch = bridgeEpoch;
  const res = await sendBridgeRequest<Record<string, unknown>>('PING', {}, timeoutMs);
  if (epoch !== bridgeEpoch) return null;
  if (!res || res.ok !== true || res.installed !== true) {
    if (cachedExtensionDetected === null) cachedExtensionDetected = false;
    return null;
  }
  cachedExtensionDetected = true;
  if (typeof res.extensionId === 'string' && /^[a-p]{32}$/.test(res.extensionId)) {
    cachedExtensionId = res.extensionId;
  }
  if (res.supportsPairingPort === true) {
    cachedSupportsPairingPort = true;
  }
  const dcardVaultId =
    typeof res.dcardVaultId === 'string' && res.dcardVaultId.trim() ? res.dcardVaultId.trim() : null;
  const needsVerification = typeof res.needsVerification === 'boolean' ? res.needsVerification : undefined;
  const needsVerificationAt = typeof res.needsVerificationAt === 'number' ? res.needsVerificationAt : null;
  const rateLimitedUntil =
    typeof res.rateLimitedUntil === 'number' && res.rateLimitedUntil > Date.now() ? res.rateLimitedUntil : null;
  if (rateLimitedUntil) {
    reportDcardVerificationNeeded(dcardVaultId ?? undefined, {
      kind: 'rate_limit',
      until: rateLimitedUntil,
      message: formatRateLimitMessage(rateLimitedUntil),
      keepDismissed: true,
    });
  } else if (needsVerification === true) {
    reportDcardVerificationNeeded(dcardVaultId ?? undefined, {
      kind: 'verify',
      since: needsVerificationAt ?? undefined,
      keepDismissed: true,
    });
  } else if (needsVerification === false) {
    clearDcardVerificationNeeded(dcardVaultId ?? undefined, { clearRateLimit: true });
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
    hotPrefetchLimit: typeof res.hotPrefetchLimit === 'number' ? res.hotPrefetchLimit : 0,
    lastSyncedAt: typeof res.lastSyncedAt === 'number' ? res.lastSyncedAt : null,
    cooldownUntil: typeof res.cooldownUntil === 'number' ? res.cooldownUntil : null,
    rateLimitedUntil,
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
  hotPrefetchLimit?: number;
}): Promise<DcardConfigureResult> {
  const origin = getTrustedTopWindowOrigin();
  if (!origin) return { ok: false, error: 'Extension pairing is only available in a top-level Notes window.' };
  const payload: Record<string, unknown> = {
    pushUrl: opts.pushUrl,
    token: opts.token,
    ...(opts.vaultId ? { vaultId: opts.vaultId } : {}),
    ...(opts.spaceName ? { spaceName: opts.spaceName } : {}),
    ...(opts.boards?.length ? { boards: [...opts.boards] } : {}),
    ...(typeof opts.postsPerBoard === 'number' ? { postsPerBoard: opts.postsPerBoard } : {}),
    ...(typeof opts.autoSyncMinutes === 'number' ? { autoSyncMinutes: opts.autoSyncMinutes } : {}),
    ...(typeof opts.hotPrefetchLimit === 'number' ? { hotPrefetchLimit: opts.hotPrefetchLimit } : {}),
  };

  // Discover extension pairing capabilities (externally_connectable / MessageChannel) if not yet cached.
  if (!cachedExtensionId && !cachedSupportsPairingPort) {
    await pingDcardExtension(600);
  }

  // 1. Prefer Chrome externally_connectable so bearer tokens bypass window.postMessage completely.
  if (getExternallyConnectableRuntime() && cachedExtensionId) {
    const direct = await sendViaExternallyConnectable<DcardConfigureResult>(
      cachedExtensionId,
      'CONFIGURE_DCARD',
      payload,
      3_000,
    );
    if (direct) return direct;
  }

  // 2. Scoped one-time MessageChannel handshake when supported by notes-bridge.js: keeps the bearer token off the page window message bus.
  if (cachedSupportsPairingPort && typeof MessageChannel === 'function') {
    const viaPort = await sendPairingViaMessageChannel<DcardConfigureResult>(payload, 3_000);
    if (viaPort) return viaPort;
    return { ok: false, error: 'Chrome extension did not respond.' };
  }

  // 3. Backwards-compatible fallback only when paired with a legacy extension version or test mock without PAIR_PORT / externally_connectable.
  const res = await sendBridgeRequest<DcardConfigureResult>('CONFIGURE_DCARD', payload, 3_000);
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
  hotPrefetchLimit?: number;
}): Promise<DcardConfigureResult> {
  const res = await sendBridgeRequest<DcardConfigureResult>(
    'SYNC_DCARD_CONFIG',
    {
      vaultId: opts.vaultId,
      ...(opts.spaceName ? { spaceName: opts.spaceName } : {}),
      ...(opts.boards?.length ? { boards: [...opts.boards] } : {}),
      ...(typeof opts.postsPerBoard === 'number' ? { postsPerBoard: opts.postsPerBoard } : {}),
      ...(typeof opts.autoSyncMinutes === 'number' ? { autoSyncMinutes: opts.autoSyncMinutes } : {}),
      ...(typeof opts.hotPrefetchLimit === 'number' ? { hotPrefetchLimit: opts.hotPrefetchLimit } : {}),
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
  const epoch = bridgeEpoch;
  const res = await sendBridgeRequest<DcardBoardSyncResult>(
    'SYNC_DCARD_BOARDS',
    {
      ...(opts?.vaultId ? { vaultId: opts.vaultId } : {}),
      ...(opts?.boards?.length ? { boards: [...opts.boards] } : {}),
      ...(typeof opts?.postsPerBoard === 'number' ? { postsPerBoard: opts.postsPerBoard } : {}),
      ...(opts?.sort ? { sort: opts.sort } : {}),
    },
    105_000,
  );
  if (!res) return { ok: false, error: 'Chrome extension timed out while syncing Dcard boards.' };
  if (epoch !== bridgeEpoch) return res;
  // Check `needsVerification` BEFORE `ok` so partial success (board synced, hot-post prefetch asked to verify) preserves the verification banner.
  if (res.rateLimited) {
    reportDcardVerificationNeeded(opts?.vaultId, {
      kind: 'rate_limit',
      until: res.rateLimitedUntil,
      message: formatRateLimitMessage(res.rateLimitedUntil),
    });
  } else if (res.needsVerification) {
    reportDcardVerificationNeeded(opts?.vaultId, {
      kind: 'verify',
      message: 'Dcard needs browser verification to fetch posts and comments in this Space.',
    });
  } else if (res.ok) {
    clearDcardVerificationNeeded(opts?.vaultId);
  }
  return res;
}

/** Fetches a single clicked Dcard post in the background (pass `includeComments: false` for fast post-first loading). */
export async function syncDcardPostViaExtension(opts: {
  vaultId?: string;
  url?: string;
  postId?: string;
  forum?: string;
  manual?: boolean;
  includeComments?: boolean;
}): Promise<DcardPostSyncResult> {
  const epoch = bridgeEpoch;
  const res = await sendBridgeRequest<DcardPostSyncResult>(
    'SYNC_DCARD_POST',
    {
      ...(opts.vaultId ? { vaultId: opts.vaultId } : {}),
      ...(opts.url ? { url: opts.url } : {}),
      ...(opts.postId ? { postId: opts.postId } : {}),
      ...(opts.forum ? { forum: opts.forum } : {}),
      ...(opts.manual ? { manual: true } : {}),
      ...(opts.includeComments === false ? { includeComments: false } : {}),
    },
    35_000,
  );
  if (!res) return { ok: false, error: 'Chrome extension timed out while syncing this Dcard post.' };
  if (epoch !== bridgeEpoch) return res;
  if (res.rateLimited) {
    reportDcardVerificationNeeded(opts.vaultId, {
      kind: 'rate_limit',
      until: res.rateLimitedUntil,
      message: formatRateLimitMessage(res.rateLimitedUntil),
      url: opts.url,
    });
  } else if (res.needsVerification) {
    reportDcardVerificationNeeded(opts.vaultId, {
      kind: 'verify',
      message: 'Dcard needs browser verification before syncing posts and comments.',
      url: opts.url,
    });
  } else if (res.ok) {
    clearDcardVerificationNeeded(opts.vaultId);
  }
  return res;
}

/** Phase 2 of post-first loading: fetches ONLY comments for a Dcard post after the main post has already loaded. */
export async function syncDcardPostCommentsViaExtension(opts: {
  vaultId?: string;
  url?: string;
  postId?: string;
  forum?: string;
  title?: string;
  manual?: boolean;
}): Promise<DcardPostCommentsSyncResult> {
  const epoch = bridgeEpoch;
  const res = await sendBridgeRequest<DcardPostCommentsSyncResult>(
    'SYNC_DCARD_POST_COMMENTS',
    {
      ...(opts.vaultId ? { vaultId: opts.vaultId } : {}),
      ...(opts.url ? { url: opts.url } : {}),
      ...(opts.postId ? { postId: opts.postId } : {}),
      ...(opts.forum ? { forum: opts.forum } : {}),
      ...(opts.title ? { title: opts.title } : {}),
      ...(opts.manual ? { manual: true } : {}),
    },
    35_000,
  );
  if (!res) return { ok: false, error: 'Chrome extension timed out while syncing Dcard comments.' };
  if (epoch !== bridgeEpoch) return res;
  if (res.rateLimited) {
    reportDcardVerificationNeeded(opts.vaultId, {
      kind: 'rate_limit',
      until: res.rateLimitedUntil,
      message: formatRateLimitMessage(res.rateLimitedUntil),
      url: opts.url,
    });
  } else if (res.needsVerification) {
    reportDcardVerificationNeeded(opts.vaultId, {
      kind: 'verify',
      message: 'Dcard needs browser verification before syncing comments.',
      url: opts.url,
    });
  } else if (res.ok) {
    clearDcardVerificationNeeded(opts.vaultId);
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
  const epoch = bridgeEpoch;
  const res = await sendBridgeRequest<DcardTopicFetchResult>(
    'FETCH_DCARD_TOPIC',
    {
      topic: cleanTopic,
      limit: Math.max(5, Math.min(30, opts.limit ?? 20)),
      ...(opts.vaultId ? { vaultId: opts.vaultId } : {}),
    },
    35_000,
  );
  if (!res) return { ok: false, error: 'Chrome extension timed out while loading Dcard topic posts.' };
  if (epoch !== bridgeEpoch) return res;
  if (res.rateLimited) {
    reportDcardVerificationNeeded(opts.vaultId, {
      kind: 'rate_limit',
      until: res.rateLimitedUntil,
      message: formatRateLimitMessage(res.rateLimitedUntil),
      url: `https://www.dcard.tw/topics/${encodeURIComponent(cleanTopic)}`,
    });
  } else if (res.needsVerification) {
    reportDcardVerificationNeeded(opts.vaultId, {
      kind: 'verify',
      message: `Dcard needs browser verification before loading #${cleanTopic} posts.`,
      url: `https://www.dcard.tw/topics/${encodeURIComponent(cleanTopic)}`,
    });
  } else if (res.ok) {
    clearDcardVerificationNeeded(opts.vaultId);
  }
  return res;
}

/** Fetches nested replies (B{floor}-1, B{floor}-2…) for a single Dcard comment on demand via the Chrome extension. */
export async function fetchDcardSubcommentsViaExtension(opts: {
  vaultId?: string;
  url?: string;
  postId?: string;
  forum?: string;
  floor: number;
  commentId?: string;
  limit?: number;
}): Promise<DcardSubcommentsFetchResult> {
  const floor = Math.floor(Number(opts.floor) || 0);
  if (floor < 1) return { ok: false, error: 'Invalid comment floor.' };
  const epoch = bridgeEpoch;
  const res = await sendBridgeRequest<DcardSubcommentsFetchResult>(
    'FETCH_DCARD_SUBCOMMENTS',
    {
      ...(opts.vaultId ? { vaultId: opts.vaultId } : {}),
      ...(opts.url ? { url: opts.url } : {}),
      ...(opts.postId ? { postId: opts.postId } : {}),
      ...(opts.forum ? { forum: opts.forum } : {}),
      floor,
      ...(opts.commentId ? { commentId: opts.commentId } : {}),
      limit: Math.max(5, Math.min(30, opts.limit ?? 30)),
    },
    35_000,
  );
  if (!res) return { ok: false, error: 'Chrome extension timed out while loading replies from Dcard.' };
  if (epoch === bridgeEpoch) {
    if (res.rateLimited) {
      reportDcardVerificationNeeded(opts.vaultId, {
        kind: 'rate_limit',
        until: res.rateLimitedUntil,
        message: formatRateLimitMessage(res.rateLimitedUntil),
        url: opts.url,
      });
    } else if (res.needsVerification) {
      reportDcardVerificationNeeded(opts.vaultId, {
        kind: 'verify',
        message: 'Dcard needs browser verification before loading replies.',
        url: opts.url,
      });
    } else if (res.ok) {
      clearDcardVerificationNeeded(opts.vaultId);
    }
  }
  if (res.ok) {
    const sanitized = sanitizeDcardSubComments(res.subComments, { remaining: 30 }, 30);
    return {
      ok: true,
      floor: typeof res.floor === 'number' ? res.floor : floor,
      ...(typeof res.commentId === 'string' && res.commentId ? { commentId: res.commentId } : {}),
      ...(res.rateLimited ? { rateLimited: true, ...(res.rateLimitedUntil ? { rateLimitedUntil: res.rateLimitedUntil } : {}) } : {}),
      ...(res.needsVerification ? { needsVerification: true } : {}),
      subComments: sanitized,
    };
  }
  return res;
}

/** Batch-refreshes up to 15 existing Dcard posts (e.g. upgrading older `匿名` cards or missing saved counts). */
export async function syncDcardPostsBatchViaExtension(
  posts: readonly { url?: string; postId?: string; forum?: string }[],
  opts?: { vaultId?: string },
): Promise<DcardPostsBatchSyncResult> {
  const epoch = bridgeEpoch;
  const res = await sendBridgeRequest<DcardPostsBatchSyncResult>(
    'SYNC_DCARD_POSTS_BATCH',
    {
      posts: posts.slice(0, 15),
      ...(opts?.vaultId ? { vaultId: opts.vaultId } : {}),
    },
    150_000,
  );
  if (!res) return { ok: false, error: 'Chrome extension timed out while refreshing existing Dcard posts.' };
  if (epoch !== bridgeEpoch) return res;
  if (res.rateLimited) {
    reportDcardVerificationNeeded(opts?.vaultId, {
      kind: 'rate_limit',
      until: res.rateLimitedUntil,
      message: formatRateLimitMessage(res.rateLimitedUntil),
    });
  } else if (res.needsVerification) {
    reportDcardVerificationNeeded(opts?.vaultId, {
      kind: 'verify',
      message: 'Dcard needs browser verification to refresh posts in this Space.',
    });
  } else if (res.ok) {
    clearDcardVerificationNeeded(opts?.vaultId);
  }
  return res;
}

/** True when a card hasn't been auto-synced in the last 30 minutes (prevents redundant fetches on rapid re-opens). */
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

/** Reads the extension's bounded Dcard fetch log (boards, posts, comments, passive captures) for a paired Space. */
export async function getDcardFetchLogViaExtension(opts: {
  vaultId: string;
  limit?: number;
}): Promise<DcardFetchLogItem[]> {
  if (!opts.vaultId) return [];
  const res = await sendBridgeRequest<DcardFetchLogResult>(
    'GET_DCARD_FETCH_LOG',
    { vaultId: opts.vaultId, limit: Math.max(1, Math.min(100, opts.limit ?? 80)) },
    4_000,
  );
  if (!res?.ok || !Array.isArray(res.logs)) return [];
  return res.logs;
}

/** Clears the extension's Dcard fetch log entries for a paired Space. */
export async function clearDcardFetchLogViaExtension(vaultId: string): Promise<boolean> {
  if (!vaultId) return false;
  const res = await sendBridgeRequest<{ ok?: boolean }>('CLEAR_DCARD_FETCH_LOG', { vaultId }, 4_000);
  return Boolean(res?.ok);
}

/** Opens an allowlisted `myppt.cc` or `lurl.cc` share page in a new tab via the Chrome extension and tries date passwords. */
export async function openShortMediaWithDateViaExtension(opts: {
  url: string;
  passwords?: readonly string[];
}): Promise<ShortMediaNewTabUnlockResult | null> {
  const epoch = bridgeEpoch;
  const res = await sendBridgeRequest<ShortMediaNewTabUnlockResult>(
    'OPEN_SHORT_MEDIA_WITH_DATE',
    {
      url: opts.url,
      passwords: Array.isArray(opts.passwords) ? opts.passwords.slice(0, 4) : [],
    },
    cachedExtensionDetected ? 3_000 : 350,
  );
  if (epoch === bridgeEpoch) {
    if (res) cachedExtensionDetected = true;
    else if (cachedExtensionDetected === null) cachedExtensionDetected = false;
  }
  return res;
}
