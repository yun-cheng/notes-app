/**
 * Typed window.postMessage client for talking to the installed Notes Social Feed Bridge
 * Chrome extension (`extension/notes-bridge.js`) from the Notes web app.
 *
 * Gracefully degrades to `null` / `{ ok: false }` when the extension is not installed
 * (e.g. mobile browsers or users who haven't loaded the extension).
 */

const CHANNEL = 'notes-feed-bridge';
const AUTO_SYNC_COOLDOWN_MS = 5 * 60_000;
const MAX_COOLDOWN_ENTRIES = 200;

export interface DcardExtensionStatus {
  installed: true;
  version: string;
  hasDcardToken: boolean;
  /** Non-secret vault ID bound via 1-click pairing (null when token was pasted manually in popup). */
  dcardVaultId: string | null;
  dcardBoards: string[];
  postsPerBoard: number;
  autoSyncMinutes: number;
  lastSyncedAt: number | null;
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

export interface DcardConfigureResult {
  ok: boolean;
  configured?: boolean;
  dcardVaultId?: string | null;
  dcardBoards?: string[];
  error?: string;
}

/** True when the installed extension has a Dcard token bound to `vaultId` (or manually pasted without a vault lock). */
export function isDcardExtensionLinkedToVault(
  status: DcardExtensionStatus | null,
  vaultId: string | undefined,
): status is DcardExtensionStatus {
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

/** Fast check for whether the Notes Social Feed Bridge extension is installed and configured for Dcard. */
export async function pingDcardExtension(timeoutMs = 350): Promise<DcardExtensionStatus | null> {
  const res = await sendBridgeRequest<Record<string, unknown>>('PING', {}, timeoutMs);
  if (!res || res.ok !== true || res.installed !== true) return null;
  return {
    installed: true,
    version: typeof res.version === 'string' ? res.version : '0.2.0',
    hasDcardToken: res.hasDcardToken === true,
    dcardVaultId: typeof res.dcardVaultId === 'string' && res.dcardVaultId.trim() ? res.dcardVaultId.trim() : null,
    dcardBoards: Array.isArray(res.dcardBoards) ? res.dcardBoards.filter((b): b is string => typeof b === 'string') : [],
    postsPerBoard: typeof res.postsPerBoard === 'number' ? res.postsPerBoard : 20,
    autoSyncMinutes: typeof res.autoSyncMinutes === 'number' ? res.autoSyncMinutes : 0,
    lastSyncedAt: typeof res.lastSyncedAt === 'number' ? res.lastSyncedAt : null,
  };
}

/** One-click pairing: sends the newly created Dcard bridge token, Push URL, vault ID, and board list to the extension. */
export async function configureDcardExtension(opts: {
  pushUrl: string;
  token: string;
  vaultId?: string;
  boards?: readonly string[];
}): Promise<DcardConfigureResult> {
  const res = await sendBridgeRequest<DcardConfigureResult>(
    'CONFIGURE_DCARD',
    {
      pushUrl: opts.pushUrl,
      token: opts.token,
      ...(opts.vaultId ? { vaultId: opts.vaultId } : {}),
      ...(opts.boards?.length ? { boards: [...opts.boards] } : {}),
    },
    3_000,
  );
  if (!res) return { ok: false, error: 'Chrome extension did not respond.' };
  return res;
}

/** Triggers background syncing of configured Dcard boards via the Chrome extension. */
export async function syncDcardBoardsViaExtension(opts?: {
  boards?: readonly string[];
  postsPerBoard?: number;
  sort?: 'popular' | 'latest';
}): Promise<DcardBoardSyncResult> {
  const res = await sendBridgeRequest<DcardBoardSyncResult>(
    'SYNC_DCARD_BOARDS',
    {
      ...(opts?.boards?.length ? { boards: [...opts.boards] } : {}),
      ...(typeof opts?.postsPerBoard === 'number' ? { postsPerBoard: opts.postsPerBoard } : {}),
      ...(opts?.sort ? { sort: opts.sort } : {}),
    },
    75_000,
  );
  if (!res) return { ok: false, error: 'Chrome extension timed out while syncing Dcard boards.' };
  return res;
}

/** Fetches a single clicked Dcard post (full article, real author, likes/comments/saved, B1/B2 replies) in the background. */
export async function syncDcardPostViaExtension(opts: {
  url?: string;
  postId?: string;
  forum?: string;
}): Promise<DcardPostSyncResult> {
  const res = await sendBridgeRequest<DcardPostSyncResult>(
    'SYNC_DCARD_POST',
    {
      ...(opts.url ? { url: opts.url } : {}),
      ...(opts.postId ? { postId: opts.postId } : {}),
      ...(opts.forum ? { forum: opts.forum } : {}),
    },
    35_000,
  );
  if (!res) return { ok: false, error: 'Chrome extension timed out while syncing this Dcard post.' };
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
