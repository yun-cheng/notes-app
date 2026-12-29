// Manifest V3 service worker for Notes Social Feed Bridge.
// Handles authenticated batch pushes to POST /api/feeds/push, right-click "Save to Notes",
// background Dcard board syncing (same-origin API or inactive background tab scroll),
// and on-demand single-post syncing triggered from the Notes web app.

const DEFAULT_PUSH_URL = 'https://notes-app.yuncheng-dev.workers.dev/api/feeds/push';
const ALLOWED_PLATFORMS = new Set(['instagram', 'threads', 'x', 'facebook', 'dcard']);
const DEFAULT_DCARD_BOARDS = ['trending', 'tech_job', 'stock'];
const DCARD_ALARM_NAME = 'notes-dcard-auto-sync';
const DCARD_PREFETCH_ALARM_NAME = 'notes-dcard-prefetch-continue';
const DCARD_PHASE2_CLEANUP_ALARM_NAME = 'notes-dcard-phase2-tab-cleanup';
const CUSTOM_BRIDGE_SCRIPT_ID = 'notes-custom-bridge';
const SESSION_TEMP_TABS_KEY = 'managedTempTabIds';
const SESSION_PREFETCH_QUEUE_KEY = 'dcardPrefetchQueue';
const FETCH_LOG_STORAGE_KEY = 'dcardFetchLog';
const MAX_FETCH_LOG_ENTRIES = 100;
const MAX_BATCH = 40;
const MAX_PUSH_BYTES = 440 * 1024;
const MAX_BOARDS_PER_SYNC = 8;
const FETCH_TIMEOUT_MS = 15_000;
const TAB_LOAD_TIMEOUT_MS = 18_000;
const MAX_SELECTION_CHARS = 2000;
const CONTEXT_MENU_ID = 'notes-save-to-capture';
// Production trusted web origins ONLY — localhost/127.0.0.1 require explicit opt-in via Manual setup.
export const TRUSTED_WEB_ORIGINS = new Set(['https://notes-app.yuncheng-dev.workers.dev']);

const utf8Encoder = new TextEncoder();

let statsQueue = Promise.resolve();
let fetchLogQueue = Promise.resolve();
let dcardTaskQueue = Promise.resolve();
let tempTabStoreQueue = Promise.resolve();
let startupSweepPromise = null;
let interactiveTaskEpoch = 0;
const inFlightBoardSyncs = new Map();
const inFlightBatchSyncs = new Map();
const inFlightPostSyncs = new Map();
const inFlightCommentSyncs = new Map();
const inFlightTopicFetches = new Map();
// Short-lived (15s) warm temp tab handoff from Phase 1 (post) -> Phase 2 (comments) so Phase 2 reuses the same tab
// and preserves passivePosts (`pinnedCommentId`) + `pendingSpaModal` without opening a second cold Dcard tab.
let pendingPhase2TempTab = null; // { tabId, postId, timer }

function armPendingPhase2TempTab(tabId, postId) {
  if (typeof tabId !== 'number') return;
  const state = {
    tabId,
    postId,
    timer: setTimeout(() => {
      if (pendingPhase2TempTab === state) {
        pendingPhase2TempTab = null;
        try {
          void chrome.alarms?.clear(DCARD_PHASE2_CLEANUP_ALARM_NAME);
        } catch {
          // ignore
        }
        void closeWarmDcardTab(tabId);
      }
    }, 15_000),
  };
  pendingPhase2TempTab = state;
  try {
    void chrome.alarms?.create(DCARD_PHASE2_CLEANUP_ALARM_NAME, { delayInMinutes: 1 });
  } catch {
    // ignore
  }
}

async function discardPendingPhase2TempTab(exceptPostId = null) {
  if (!pendingPhase2TempTab) return;
  if (exceptPostId && pendingPhase2TempTab.postId === exceptPostId) return;
  const prev = pendingPhase2TempTab;
  pendingPhase2TempTab = null;
  if (prev.timer) clearTimeout(prev.timer);
  try {
    await chrome.alarms?.clear(DCARD_PHASE2_CLEANUP_ALARM_NAME);
  } catch {
    // ignore
  }
  await closeWarmDcardTab(prev.tabId);
}

function claimPendingPhase2TempTab(postId) {
  if (!pendingPhase2TempTab || pendingPhase2TempTab.postId !== postId) return null;
  const prev = pendingPhase2TempTab;
  pendingPhase2TempTab = null;
  if (prev.timer) clearTimeout(prev.timer);
  try {
    void chrome.alarms?.clear(DCARD_PHASE2_CLEANUP_ALARM_NAME);
  } catch {
    // ignore
  }
  return prev.tabId;
}
const inFlightSubcommentFetches = new Map();

export function isLocalhostHostname(hostname) {
  const h = String(hostname || '').toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h === '::1';
}

export function parseAllowedPushUrl(raw) {
  if (!raw || typeof raw !== 'string') return null;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.username || parsed.password) return null;
    if (parsed.protocol === 'https:') return parsed;
    if (parsed.protocol === 'http:' && isLocalhostHostname(parsed.hostname)) return parsed;
    return null;
  } catch {
    return null;
  }
}

function utf8ByteLength(str) {
  return utf8Encoder.encode(str).length;
}

function trimOversizedPushItem(item, maxItemBytes) {
  const fits = (candidate) => utf8ByteLength(JSON.stringify(candidate)) <= maxItemBytes;
  if (fits(item)) return item;
  let working = { ...item };

  // 1. Trim nested subComments first, then progressively reduce dcardComments count.
  if (Array.isArray(working.dcardComments) && working.dcardComments.length > 0) {
    const withoutSubs = working.dcardComments.map((c) => {
      if (!c || typeof c !== 'object' || !('subComments' in c)) return c;
      const copy = { ...c };
      delete copy.subComments;
      return copy;
    });
    working = { ...working, dcardComments: withoutSubs };
    if (fits(working)) return working;

    let keep = withoutSubs.length;
    while (keep > 0) {
      keep = keep <= 4 ? keep - 1 : Math.floor(keep / 2);
      working = keep > 0 ? { ...working, dcardComments: withoutSubs.slice(0, keep) } : { ...working, dcardComments: undefined };
      if (!working.dcardComments) delete working.dcardComments;
      if (fits(working)) return working;
    }
  }

  // 2. Drop quoted post previews if still oversized.
  if (working.dcardQuotedPosts) {
    working = { ...working };
    delete working.dcardQuotedPosts;
    if (fits(working)) return working;
  }

  // 3. Last resort: truncate text/markdown proportionally so the request never exceeds the server's 512 KB cap.
  for (const field of ['text', 'markdown']) {
    if (typeof working[field] === 'string' && working[field].length > 200) {
      let len = working[field].length;
      while (len > 200 && !fits(working)) {
        len = Math.max(200, Math.floor(len / 2));
        working = { ...working, [field]: working[field].slice(0, len) };
      }
    }
  }
  return working;
}

/**
 * Splits push items into chunks satisfying BOTH `maxItems` (40) and exact UTF-8 payload byte budget `maxBytes`
 * (440 KB, safely below the server's 512 KB HTTP 413 cap). Gracefully trims oversized single items.
 */
export function chunkFeedPushItems(items, { maxItems = MAX_BATCH, maxBytes = MAX_PUSH_BYTES } = {}) {
  const WRAPPER_BYTES = utf8ByteLength('{"items":[]}');
  const maxSingleItemBytes = Math.max(1024, maxBytes - WRAPPER_BYTES);
  const batches = [];
  let cur = [];
  let curBytes = WRAPPER_BYTES;

  for (const rawItem of items || []) {
    if (!rawItem || typeof rawItem !== 'object') continue;
    const item = trimOversizedPushItem(rawItem, maxSingleItemBytes);
    const itemBytes = utf8ByteLength(JSON.stringify(item));
    const sepBytes = cur.length > 0 ? 1 : 0;
    if (cur.length > 0 && (cur.length >= maxItems || curBytes + sepBytes + itemBytes > maxBytes)) {
      batches.push(cur);
      cur = [];
      curBytes = WRAPPER_BYTES;
    }
    cur.push(item);
    curBytes += (cur.length > 1 ? 1 : 0) + itemBytes;
  }
  if (cur.length > 0) batches.push(cur);
  return batches;
}

/** How long a page gets to pass Cloudflare's check. */
const DCARD_CHECK_WAIT_MS = 12_000;
/** How long the running task may still wait for checks in all: the app gives a post 35 seconds, but boards and batches more. */
const DCARD_LONG_TASK_CHECK_WAIT_MS = 36_000;
let dcardCheckWaitLeftMs = DCARD_CHECK_WAIT_MS;

function enqueueDcardTask(fn) {
  const start = async () => {
    await ensureStartupSweep();
    dcardCheckWaitLeftMs = DCARD_CHECK_WAIT_MS;
    return fn();
  };
  const run = dcardTaskQueue.then(start, start);
  dcardTaskQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

function normalizeBoardList(raw) {
  const arr = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(/[,，\s]+/)
      : [];
  const out = [];
  const seen = new Set();
  for (const item of arr) {
    const clean = String(item || '').trim().replace(/^\/?f\//i, '').replace(/\/+$/, '').toLowerCase();
    if (!/^[a-z0-9_]{1,40}$/.test(clean) || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= MAX_BOARDS_PER_SYNC) break;
  }
  return out;
}

async function getConfig() {
  const data = await chrome.storage.local.get(['pushUrl', 'tokens', 'dcardConfig', 'stats']);
  const dc = data.dcardConfig && typeof data.dcardConfig === 'object' ? data.dcardConfig : {};
  const boards = normalizeBoardList(dc.boards);
  const postsPerBoard = Math.max(5, Math.min(40, Number(dc.postsPerBoard) || 20));
  const autoSyncMinutes = [0, 30, 60, 180].includes(Number(dc.autoSyncMinutes)) ? Number(dc.autoSyncMinutes) : 0;
  const hotPrefetchLimit = [0, 10, 30].includes(Number(dc.hotPrefetchLimit))
    ? Number(dc.hotPrefetchLimit)
    : DCARD_HOT_PREFETCH_DEFAULT;
  return {
    pushUrl: (data.pushUrl || DEFAULT_PUSH_URL).trim(),
    tokens: data.tokens || {},
    stats: data.stats || {},
    dcardConfig: {
      boards: boards.length ? boards : DEFAULT_DCARD_BOARDS,
      postsPerBoard,
      sort: dc.sort === 'latest' ? 'latest' : 'popular',
      autoSyncMinutes,
      hotPrefetchLimit,
      vaultId: typeof dc.vaultId === 'string' && dc.vaultId.trim() ? dc.vaultId.trim().slice(0, 64) : null,
      spaceName: typeof dc.spaceName === 'string' && dc.spaceName.trim() ? dc.spaceName.trim().slice(0, 80) : null,
      pushUrl: typeof dc.pushUrl === 'string' && dc.pushUrl.trim() ? dc.pushUrl.trim() : null,
    },
  };
}

/** Serialized read-modify-write for per-platform stats so concurrent tabs never clobber each other. */
function updatePlatformStats(platform, updater) {
  statsQueue = statsQueue
    .then(async () => {
      const data = await chrome.storage.local.get(['stats']);
      const stats = data.stats || {};
      stats[platform] = updater(stats[platform] || {});
      await chrome.storage.local.set({ stats });
    })
    .catch(() => undefined);
  return statsQueue;
}

const ALLOWED_FETCH_LOG_KINDS = new Set(['board', 'post', 'comments', 'topic']);
const ALLOWED_FETCH_LOG_STATUSES = new Set(['ok', 'rate_limited', 'verify', 'error', 'skipped']);

function sanitizeFetchLogEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const kind = ALLOWED_FETCH_LOG_KINDS.has(raw.kind) ? raw.kind : 'post';
  const status = ALLOWED_FETCH_LOG_STATUSES.has(raw.status) ? raw.status : 'ok';
  const target = String(raw.target || '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 120);
  if (!target) return null;
  const source = String(raw.source || 'extension').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 32) || 'extension';
  const at = typeof raw.at === 'number' && Number.isFinite(raw.at) ? Math.round(raw.at) : Date.now();
  const id =
    typeof raw.id === 'string' && raw.id.trim()
      ? raw.id.trim().slice(0, 48)
      : `ext-${at.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const vaultId = typeof raw.vaultId === 'string' && raw.vaultId.trim() ? raw.vaultId.trim().slice(0, 64) : null;
  const message =
    typeof raw.message === 'string' && raw.message.trim()
      ? raw.message.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 200)
      : undefined;
  const count = typeof raw.count === 'number' && Number.isFinite(raw.count) && raw.count >= 0 ? Math.round(raw.count) : undefined;
  const imported =
    typeof raw.imported === 'number' && Number.isFinite(raw.imported) && raw.imported >= 0 ? Math.round(raw.imported) : undefined;
  const updated =
    typeof raw.updated === 'number' && Number.isFinite(raw.updated) && raw.updated >= 0 ? Math.round(raw.updated) : undefined;
  return {
    id,
    at,
    vaultId,
    kind,
    target,
    source,
    status,
    ...(count !== undefined ? { count } : {}),
    ...(imported !== undefined ? { imported } : {}),
    ...(updated !== undefined ? { updated } : {}),
    ...(message ? { message } : {}),
  };
}

/** Appends a bounded fetch-log entry (newest first, capped at 100 entries) to chrome.storage.local. */
function appendDcardFetchLog(rawEntry) {
  const entry = sanitizeFetchLogEntry(rawEntry);
  if (!entry) return Promise.resolve();
  fetchLogQueue = fetchLogQueue
    .then(async () => {
      const data = await chrome.storage.local.get([FETCH_LOG_STORAGE_KEY, 'dcardConfig']);
      const cur = Array.isArray(data[FETCH_LOG_STORAGE_KEY]) ? data[FETCH_LOG_STORAGE_KEY] : [];
      const resolvedVaultId = entry.vaultId || data?.dcardConfig?.vaultId || null;
      const nextEntry = { ...entry, vaultId: resolvedVaultId };
      const next = [nextEntry, ...cur].slice(0, MAX_FETCH_LOG_ENTRIES);
      await chrome.storage.local.set({ [FETCH_LOG_STORAGE_KEY]: next });
    })
    .catch(() => undefined);
  return fetchLogQueue;
}

async function getDcardFetchLog(vaultId, limit = 80) {
  try {
    await fetchLogQueue;
    const data = await chrome.storage.local.get([FETCH_LOG_STORAGE_KEY]);
    const list = Array.isArray(data[FETCH_LOG_STORAGE_KEY]) ? data[FETCH_LOG_STORAGE_KEY] : [];
    const maxItems = Math.max(1, Math.min(MAX_FETCH_LOG_ENTRIES, Number(limit) || 80));
    const filtered = list
      .map(sanitizeFetchLogEntry)
      .filter((e) => e && (vaultId ? e.vaultId === vaultId : !e.vaultId))
      .slice(0, maxItems);
    return filtered;
  } catch {
    return [];
  }
}

function clearDcardFetchLog(vaultId) {
  fetchLogQueue = fetchLogQueue
    .then(async () => {
      const data = await chrome.storage.local.get([FETCH_LOG_STORAGE_KEY]);
      const list = Array.isArray(data[FETCH_LOG_STORAGE_KEY]) ? data[FETCH_LOG_STORAGE_KEY] : [];
      const kept = list.filter((e) => e && (vaultId ? e.vaultId !== vaultId : Boolean(e.vaultId)));
      await chrome.storage.local.set({ [FETCH_LOG_STORAGE_KEY]: kept });
    })
    .catch(() => undefined);
  return fetchLogQueue;
}

const DEV_LINK_HOSTS_STORAGE_KEY = 'devDcardLinkHosts';
const MAX_DEV_LINK_HOSTS = 100;
const DEV_LINK_HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
let devLinkQueue = Promise.resolve();

function normalizeDevLinkHost(rawHost, senderHostname = '') {
  if (typeof rawHost !== 'string') return null;
  let h = rawHost.trim().toLowerCase().replace(/\.+$/, '');
  if (h.startsWith('www.')) h = h.slice(4);
  if (!h || h.length > 253) return null;
  if (!DEV_LINK_HOST_RE.test(h)) return null;
  if (/^[\d.]+$/.test(h)) return null;
  if (h === 'localhost' || h.endsWith('.localhost')) return null;
  if (h === 'dcard.tw' || h.endsWith('.dcard.tw')) return null;
  const normSender = String(senderHostname || '').trim().toLowerCase().replace(/^www\./, '').replace(/\.+$/, '');
  if (normSender && h === normSender) return null;
  return h;
}

function sanitizeDevLinkHostEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const host = normalizeDevLinkHost(raw.host);
  if (!host) return null;
  const count = typeof raw.count === 'number' && Number.isFinite(raw.count) && raw.count >= 1 ? Math.round(raw.count) : 1;
  const lastAt = typeof raw.lastAt === 'number' && Number.isFinite(raw.lastAt) && raw.lastAt > 0 ? Math.round(raw.lastAt) : Date.now();
  return { host, count, lastAt };
}

function recordDevDcardLinkHost(rawHost, senderHostname = '') {
  const host = normalizeDevLinkHost(rawHost, senderHostname);
  if (!host) return Promise.resolve({ recorded: false });
  let outcome = { recorded: false };
  devLinkQueue = devLinkQueue
    .then(async () => {
      const data = await chrome.storage.local.get(['devTrackDcardLinks', DEV_LINK_HOSTS_STORAGE_KEY]);
      if (data.devTrackDcardLinks !== true) {
        outcome = { recorded: false };
        return;
      }
      const list = Array.isArray(data[DEV_LINK_HOSTS_STORAGE_KEY])
        ? data[DEV_LINK_HOSTS_STORAGE_KEY].map(sanitizeDevLinkHostEntry).filter(Boolean)
        : [];
      const now = Date.now();
      const idx = list.findIndex((item) => item.host === host);
      if (idx >= 0) {
        list[idx] = { host, count: list[idx].count + 1, lastAt: now };
      } else {
        list.unshift({ host, count: 1, lastAt: now });
      }
      list.sort((a, b) => b.lastAt - a.lastAt);
      await chrome.storage.local.set({ [DEV_LINK_HOSTS_STORAGE_KEY]: list.slice(0, MAX_DEV_LINK_HOSTS) });
      outcome = { recorded: true, host };
    })
    .catch(() => {
      outcome = { recorded: false };
    });
  return devLinkQueue.then(() => outcome);
}

async function getDevDcardLinkHosts() {
  try {
    await devLinkQueue;
    const data = await chrome.storage.local.get(['devTrackDcardLinks', DEV_LINK_HOSTS_STORAGE_KEY]);
    const list = Array.isArray(data[DEV_LINK_HOSTS_STORAGE_KEY])
      ? data[DEV_LINK_HOSTS_STORAGE_KEY].map(sanitizeDevLinkHostEntry).filter(Boolean)
      : [];
    return { enabled: data.devTrackDcardLinks === true, hosts: list };
  } catch {
    return { enabled: false, hosts: [] };
  }
}

function clearDevDcardLinkHosts() {
  devLinkQueue = devLinkQueue
    .then(async () => {
      await chrome.storage.local.set({ [DEV_LINK_HOSTS_STORAGE_KEY]: [] });
    })
    .catch(() => undefined);
  return devLinkQueue;
}

function originOf(url) {
  const parsed = parseAllowedPushUrl(url);
  return parsed ? parsed.origin : new URL(DEFAULT_PUSH_URL).origin;
}

function safeWebUrl(raw) {
  if (!raw || typeof raw !== 'string') return '';
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return '';
    return u.href;
  } catch {
    return '';
  }
}

function dcardBoardUrl(alias) {
  const norm = String(alias || '').trim().toLowerCase();
  if (!norm || norm === 'trending') return 'https://www.dcard.tw/f';
  return `https://www.dcard.tw/f/${encodeURIComponent(norm)}`;
}

function parseDcardPostTarget(payload) {
  let postId = typeof payload?.postId === 'string' ? payload.postId.trim() : '';
  let forum = typeof payload?.forum === 'string' ? payload.forum.trim().toLowerCase() : '';
  if (typeof payload?.url === 'string' && payload.url.trim()) {
    try {
      const u = new URL(payload.url.trim());
      const host = u.hostname.toLowerCase();
      if (host === 'dcard.tw' || host === 'www.dcard.tw' || host === 'm.dcard.tw') {
        const withForum = u.pathname.match(/^\/f\/([a-z0-9_]{1,40})\/p\/(\d{6,15})(?:\/|$)/i);
        const bare = u.pathname.match(/^\/p\/(\d{6,15})(?:\/|$)/i);
        if (withForum) {
          forum = forum || withForum[1].toLowerCase();
          postId = postId || withForum[2];
        } else if (bare) {
          postId = postId || bare[1];
        }
      }
    } catch {
      // Ignore malformed URL.
    }
  }
  if (!/^\d{6,15}$/.test(postId)) return null;
  if (forum && !/^[a-z0-9_]{1,40}$/.test(forum)) forum = '';
  const canonicalUrl = forum
    ? `https://www.dcard.tw/f/${encodeURIComponent(forum)}/p/${postId}`
    : `https://www.dcard.tw/p/${postId}`;
  return { postId, forum, canonicalUrl };
}

async function pushPlatformItems(platform, items, opts = {}) {
  if (!ALLOWED_PLATFORMS.has(platform)) {
    return { error: 'Unsupported platform.', fatal: true };
  }
  const { pushUrl, tokens, dcardConfig } = await getConfig();
  const effectivePushUrl = platform === 'dcard' && dcardConfig.pushUrl ? dcardConfig.pushUrl : pushUrl;
  const token = (tokens[platform] || '').trim();
  if (!token) {
    return {
      error: `No Push Bridge token configured for ${platform}. Open extension settings to paste one.`,
      fatal: true,
      missingToken: true,
    };
  }
  const parsedUrl = parseAllowedPushUrl(effectivePushUrl);
  if (!parsedUrl) {
    return {
      error: 'Push URL must use HTTPS (HTTP is only allowed for localhost / 127.0.0.1 / ::1).',
      fatal: true,
    };
  }

  let totalImported = 0;
  let totalUpdated = 0;
  let totalSkipped = 0;
  let totalRejected = 0;
  const rejectedExternalIds = [];

  const chunks = chunkFeedPushItems(items, { maxItems: MAX_BATCH, maxBytes: MAX_PUSH_BYTES });
  for (const chunk of chunks) {
    let res;
    try {
      res = await fetch(parsedUrl.href, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ items: chunk }),
        signal:
          typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
            ? AbortSignal.timeout(FETCH_TIMEOUT_MS)
            : undefined,
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Network error';
      await updatePlatformStats(platform, (prev) => ({ ...prev, lastError: message, lastSyncedAt: Date.now() }));
      return { error: `Could not reach Notes server: ${message}` };
    }

    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      const message = body?.error || `HTTP ${res.status}`;
      const fatal = res.status === 401 || res.status === 403 || res.status === 409;
      const rateLimited = res.status === 429 || res.status === 503;
      const retryAfterSec = Number(res.headers.get('retry-after') || 0);
      const retryAfterMs =
        rateLimited
          ? Math.max(60_000, Number.isFinite(retryAfterSec) && retryAfterSec > 0 ? retryAfterSec * 1000 : 120_000)
          : 0;
      await updatePlatformStats(platform, (prev) => ({ ...prev, lastError: message, lastSyncedAt: Date.now() }));
      return { error: message, fatal, ...(rateLimited ? { rateLimited: true, retryAfterMs } : {}) };
    }
    totalImported += Number(body.imported || 0);
    totalUpdated += Number(body.updated || 0);
    totalSkipped += Number(body.skipped || 0);
    totalRejected += Number(body.rejected || 0);
    if (Array.isArray(body.rejectedExternalIds)) {
      for (const id of body.rejectedExternalIds) {
        if (typeof id === 'string') rejectedExternalIds.push(id);
      }
    }
  }

  await updatePlatformStats(platform, (prev) => {
    const nowMs = Date.now();
    const activeRateLimit =
      platform === 'dcard' && typeof prev.rateLimitedUntil === 'number' && prev.rateLimitedUntil > nowMs
        ? prev.rateLimitedUntil
        : null;
    return {
      ...prev,
      lastSyncedAt: nowMs,
      lastImported: totalImported,
      lastUpdated: totalUpdated,
      totalImported: Number(prev.totalImported || 0) + totalImported,
      lastError:
        opts.preserveVerification || activeRateLimit
          ? prev.lastError
          : totalRejected > 0
            ? `${totalRejected} item(s) could not be saved`
            : null,
      ...(platform === 'dcard' && !opts.preserveVerification
        ? {
            needsVerification: false,
            needsVerificationAt: null,
            cooldownUntil: activeRateLimit,
            rateLimitedUntil: activeRateLimit,
          }
        : {}),
    };
  });
  return {
    imported: totalImported,
    updated: totalUpdated,
    skipped: totalSkipped,
    rejected: totalRejected,
    rejectedExternalIds,
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Attaches tab-load listeners synchronously BEFORE navigation starts so a fast `status: 'loading'`
 * transition from `chrome.tabs.update()` is never missed.
 */
function prepareTabLoadWaiter(tabId, { waitForLoading = false, timeoutMs = TAB_LOAD_TIMEOUT_MS } = {}) {
  let settled = false;
  let sawLoading = !waitForLoading;
  let resolveFn;
  const finish = (ok) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    chrome.tabs.onUpdated.removeListener(onUpdated);
    chrome.tabs.onRemoved.removeListener(onRemoved);
    resolveFn(ok);
  };
  const onUpdated = (id, changeInfo, tab) => {
    if (id !== tabId) return;
    if (changeInfo.status === 'loading') sawLoading = true;
    if (changeInfo.status === 'complete' && sawLoading && tab?.url && !tab.url.startsWith('about:')) {
      finish(true);
    }
  };
  const onRemoved = (id) => {
    if (id === tabId) finish(false);
  };
  const promise = new Promise((resolve) => {
    resolveFn = resolve;
  });
  // Resolve false on timeout so callers never blindly scrape an unloaded or redirected tab.
  const timer = setTimeout(() => finish(false), timeoutMs);
  chrome.tabs.onUpdated.addListener(onUpdated);
  chrome.tabs.onRemoved.addListener(onRemoved);
  if (!waitForLoading) {
    chrome.tabs.get(tabId, (tab) => {
      if (chrome.runtime.lastError || !tab) finish(false);
      else if (tab.status === 'complete' && tab.url && !tab.url.startsWith('about:')) finish(true);
    });
  }
  return { promise, cancel: () => finish(false) };
}

function isDcardTabUrl(url) {
  return typeof url === 'string' && /^https:\/\/(?:www\.|m\.)?dcard\.tw(?:\/|$)/i.test(url);
}

async function verifyTabOnDcard(tabId) {
  if (typeof tabId !== 'number') return false;
  try {
    const tab = await chrome.tabs.get(tabId);
    return isDcardTabUrl(tab?.url);
  } catch {
    return false;
  }
}

function waitForTabComplete(tabId, opts = {}) {
  return prepareTabLoadWaiter(tabId, opts).promise;
}

const CF_TAB_TITLE_RE =
  /^\s*(?:just a moment|attention required|one more step|請稍候|请稍候|確認您是人類|确认您是人类|正在驗證|正在验证|安全性驗證|安全验证)/i;
const DCARD_TAB_TITLE_SUFFIX_RE = /(?:[-|｜]\s*Dcard)\s*$/i;

async function tryInjectDcardContentScript(tabId) {
  if (!chrome.scripting?.executeScript) return false;
  // Never inject MAIN-world or isolated-world Dcard scripts into a tab that navigated away from dcard.tw.
  if (!(await verifyTabOnDcard(tabId))) return false;
  try {
    // Also inject MAIN-world passive hook so pre-existing Dcard tabs after install/update capture passive JSON & 429s.
    try {
      await chrome.scripting.executeScript({
        target: { tabId },
        files: ['dcard-passive-hook.js'],
        world: 'MAIN',
      });
    } catch {
      // Continue with isolated-world script injection even if MAIN-world injection fails.
    }
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['extractors.js', 'content.js'],
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Cloudflare's check on a page usually passes by itself in seconds, reloading the page. 'passed' once Dcard is showing;
 * 'stays' if it had its full time; 'cut' if the task ran out of time first, which says nothing about the check.
 */
async function waitForDcardCheck(tabId) {
  for (let waited = 0; waited < DCARD_CHECK_WAIT_MS; waited += 1000) {
    if (dcardCheckWaitLeftMs <= 0) return 'cut';
    dcardCheckWaitLeftMs -= 1000;
    await sleep(1000);
    if (!(await verifyTabOnDcard(tabId))) return 'cut';
    const state = await new Promise((resolve) => {
      chrome.tabs.sendMessage(tabId, { type: 'NOTES_DCARD_PAGE_STATE' }, (reply) => {
        // No one answers while the page reloads.
        resolve(chrome.runtime.lastError ? 'loading' : reply?.state);
      });
    });
    if (state === 'ready') return 'passed';
  }
  return 'stays';
}

async function sendTabMessageWithRetry(tabId, message, attempts = 5) {
  let injected = false;
  let waitedForCheck = false;
  for (let i = 0; i < attempts; i++) {
    const res = await new Promise((resolve) => {
      chrome.tabs.sendMessage(tabId, message, (reply) => {
        if (chrome.runtime.lastError) {
          resolve({ __retryableError: chrome.runtime.lastError.message });
          return;
        }
        resolve(reply);
      });
    });
    if (res?.pageChallenge && !waitedForCheck) {
      waitedForCheck = true;
      const check = await waitForDcardCheck(tabId);
      if (check === 'stays') return res;
      // `blocked` stops the task here: the next page would only meet the check again.
      if (check === 'cut') {
        return { ok: false, blocked: true, checkCut: true, error: 'Dcard is still checking this browser. Try again in a moment.' };
      }
      i--;
      continue;
    }
    if (!res?.__retryableError) return res;
    if (!injected && /receiving end does not exist/i.test(res.__retryableError)) {
      injected = true;
      const ok = await tryInjectDcardContentScript(tabId);
      if (ok) {
        await sleep(120);
        continue;
      }
    }
    if (i < attempts - 1) await sleep(350 * (i + 1));
  }
  return { ok: false, error: 'Could not communicate with Dcard tab.' };
}

function tabMatchesDcardHint(tab, hint) {
  if (!hint || typeof tab?.url !== 'string') return false;
  try {
    const u = new URL(tab.url);
    const normPath = u.pathname.toLowerCase().replace(/\/+$/, '') || '/';
    if (hint.postId) {
      const pid = String(hint.postId).trim();
      if (!/^\d{6,15}$/.test(pid)) return false;
      const segs = normPath.split('/');
      const idx = segs.indexOf('p');
      return idx >= 0 && segs[idx + 1] === pid;
    }
    if (hint.board) {
      const b = String(hint.board).trim().toLowerCase();
      if (b === 'trending') return normPath === '/f' || normPath === '/';
      return normPath === `/f/${b}`;
    }
  } catch {
    // ignore
  }
  return false;
}

const DCARD_HOME_URL = 'https://www.dcard.tw/f';
const DCARD_PACE_BOARD_MIN_MS = 4000;
const DCARD_PACE_BOARD_MAX_MS = 7000;
const DCARD_PACE_NAV_MS = 2200;
const DCARD_HOT_PREFETCH_DEFAULT = 0;
const DCARD_HOT_PREFETCH_PACE_MIN_MS = 18000;
const DCARD_HOT_PREFETCH_PACE_MAX_MS = 30000;
const DCARD_HOT_PREFETCH_TTL_MS = 6 * 60 * 60_000;
const DCARD_HOT_PREFETCH_CACHE_MAX = 500;
const DCARD_COOLDOWN_MS = 45 * 60_000;
let hotPrefetchRunId = 0;

function jitteredSleep(minMs, maxMs) {
  const lo = Math.max(0, Number(minMs) || 0);
  const hi = Math.max(lo, Number(maxMs) || lo);
  return sleep(lo + Math.floor(Math.random() * (hi - lo + 1)));
}

function getDcardRateLimitedUntil(stats) {
  const ts = typeof stats?.dcard?.rateLimitedUntil === 'number' ? stats.dcard.rateLimitedUntil : 0;
  return ts > Date.now() ? ts : null;
}

function getDcardCooldownUntil(stats) {
  const cd = typeof stats?.dcard?.cooldownUntil === 'number' ? stats.dcard.cooldownUntil : 0;
  const rl = typeof stats?.dcard?.rateLimitedUntil === 'number' ? stats.dcard.rateLimitedUntil : 0;
  const best = Math.max(cd, rl);
  return best > Date.now() ? best : null;
}

async function getDcardPrefetchedMap() {
  try {
    const data = await chrome.storage.local.get(['dcardPrefetchedIds']);
    const raw = data?.dcardPrefetchedIds;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const now = Date.now();
    const fresh = {};
    for (const [id, ts] of Object.entries(raw)) {
      if (typeof ts === 'number' && Number.isFinite(ts) && now - ts < DCARD_HOT_PREFETCH_TTL_MS) {
        fresh[id] = ts;
      }
    }
    return fresh;
  } catch {
    return {};
  }
}

async function markDcardPrefetchedIds(postIds) {
  if (!Array.isArray(postIds) || !postIds.length) return;
  try {
    const map = await getDcardPrefetchedMap();
    const now = Date.now();
    for (const id of postIds) {
      if (typeof id === 'string' && /^\d{6,15}$/.test(id)) map[id] = now;
    }
    const entries = Object.entries(map)
      .sort((a, b) => b[1] - a[1])
      .slice(0, DCARD_HOT_PREFETCH_CACHE_MAX);
    await chrome.storage.local.set({ dcardPrefetchedIds: Object.fromEntries(entries) });
  } catch {
    // Ignore storage quota errors.
  }
}

function selectHotPostsForPrefetch(items, recentlyPrefetched = {}, maxCount = DCARD_HOT_PREFETCH_DEFAULT) {
  const now = Date.now();
  return [...items]
    .filter((it) => {
      if (!it || !it.externalId) return false;
      const alreadyFull = Array.isArray(it.dcardComments) && it.dcardComments.length > 0 && (it.text || '').length > 320;
      if (alreadyFull) return false;
      const parsed = parseDcardPostTarget({ url: it.url, postId: String(it.externalId).replace(/^dcard:/, '') });
      if (!parsed) return false;
      const prevTs = recentlyPrefetched[parsed.postId];
      if (typeof prevTs === 'number' && now - prevTs < DCARD_HOT_PREFETCH_TTL_MS) return false;
      return true;
    })
    .sort((a, b) => {
      const scoreA =
        (Number(a.dcardLikeCount) || 0) +
        (Number(a.dcardCommentCount) || 0) * 2 +
        ((Number(a.dcardImpressions) || 0) >= 100_000 ? 200 : 0);
      const scoreB =
        (Number(b.dcardLikeCount) || 0) +
        (Number(b.dcardCommentCount) || 0) * 2 +
        ((Number(b.dcardImpressions) || 0) >= 100_000 ? 200 : 0);
      if (scoreB !== scoreA) return scoreB - scoreA;
      return (Number(b.publishedAt) || 0) - (Number(a.publishedAt) || 0);
    })
    .slice(0, maxCount);
}

const DCARD_HOT_PREFETCH_SLICE_SIZE = 3;
const DCARD_HOT_PREFETCH_FLUSH_SIZE = 3;
let activePrefetchPromise = null;

async function getSessionStorage(key) {
  try {
    if (!chrome?.storage?.session?.get) return null;
    const data = await chrome.storage.session.get([key]);
    return data?.[key] ?? null;
  } catch {
    return null;
  }
}

async function setSessionStorage(key, value) {
  try {
    if (!chrome?.storage?.session?.set) return;
    await chrome.storage.session.set({ [key]: value });
  } catch {
    // Ignore session storage errors in restricted contexts.
  }
}

async function removeSessionStorage(key) {
  try {
    if (!chrome?.storage?.session?.remove) return;
    await chrome.storage.session.remove([key]);
  } catch {
    // Ignore session storage errors.
  }
}

const managedTempTabIds = new Set();
const activeOwnedTabIds = new Set();

function serializeTempTabStore(fn) {
  const next = tempTabStoreQueue.then(fn, fn);
  tempTabStoreQueue = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

async function persistManagedTempTabIdsLocked() {
  await setSessionStorage(SESSION_TEMP_TABS_KEY, [...managedTempTabIds]);
}

async function registerManagedTempTab(tabId) {
  if (typeof tabId !== 'number') return;
  await serializeTempTabStore(async () => {
    managedTempTabIds.add(tabId);
    activeOwnedTabIds.add(tabId);
    await persistManagedTempTabIdsLocked();
  });
}

async function unregisterManagedTempTab(tabId) {
  if (typeof tabId !== 'number') return;
  await serializeTempTabStore(async () => {
    managedTempTabIds.delete(tabId);
    activeOwnedTabIds.delete(tabId);
    await persistManagedTempTabIdsLocked();
  });
}

/**
 * Sweeps any background Dcard temp tabs left behind if the MV3 service worker suspended mid-sync.
 * Serialized through `tempTabStoreQueue` so it can never overwrite newly registered live temp tabs.
 */
async function sweepOrphanedTempTabs() {
  return serializeTempTabStore(async () => {
    try {
      const stored = await getSessionStorage(SESSION_TEMP_TABS_KEY);
      if (!Array.isArray(stored) || !stored.length) return;
      const toClose = [];
      for (const id of stored) {
        if (typeof id !== 'number') continue;
        if (activeOwnedTabIds.has(id)) {
          managedTempTabIds.add(id);
        } else {
          managedTempTabIds.delete(id);
          toClose.push(id);
        }
      }
      for (const id of toClose) {
        await chrome.tabs?.remove(id).catch(() => undefined);
      }
      await persistManagedTempTabIdsLocked();
    } catch {
      // Ignore sweep errors.
    }
  });
}

function ensureStartupSweep() {
  if (!startupSweepPromise) {
    startupSweepPromise = sweepOrphanedTempTabs();
  }
  return startupSweepPromise;
}

/** Prevents Chrome Memory Saver from discarding our own short-lived background temp tabs (never used on user tabs). */
function keepTempTabUndiscarded(tabId) {
  if (typeof tabId !== 'number') return;
  try {
    chrome.tabs.update(tabId, { autoDiscardable: false }).catch(() => undefined);
  } catch {
    // Ignore on browsers/contexts where autoDiscardable isn't supported.
  }
}

async function navigateTempTab(tabId, url) {
  // Register listeners BEFORE calling tabs.update so fast `status: 'loading'` events are never missed.
  const waiter = prepareTabLoadWaiter(tabId, { waitForLoading: true });
  try {
    await chrome.tabs.update(tabId, { url });
  } catch {
    waiter.cancel();
    return false;
  }
  const loaded = await waiter.promise;
  if (!loaded) return false;
  return verifyTabOnDcard(tabId);
}

/**
 * Opens ONE quiet background tab starting at `https://www.dcard.tw/f` (normal Dcard entry page rather
 * than a cold deep-link navigation with `Sec-Fetch-Site: none`) so same-origin fetches can run from a
 * warm Dcard session before ever falling back to navigating to a specific board/post/topic URL.
 */
async function createWarmDcardTab(initialUrl = DCARD_HOME_URL) {
  let created;
  try {
    created = await chrome.tabs.create({ url: initialUrl, active: false });
  } catch {
    return null;
  }
  if (typeof created?.id !== 'number') return null;
  const tabId = created.id;
  await registerManagedTempTab(tabId);
  keepTempTabUndiscarded(tabId);
  const loaded = await waitForTabComplete(tabId);
  if (!loaded || !(await verifyTabOnDcard(tabId))) {
    await closeWarmDcardTab(tabId);
    return null;
  }
  return tabId;
}

async function closeWarmDcardTab(tabId) {
  if (typeof tabId !== 'number') return;
  await unregisterManagedTempTab(tabId);
  await chrome.tabs.remove(tabId).catch(() => undefined);
}

async function clearPersistedPrefetchQueue() {
  try {
    await chrome.alarms?.clear(DCARD_PREFETCH_ALARM_NAME);
  } catch {
    // ignore
  }
  await removeSessionStorage(SESSION_PREFETCH_QUEUE_KEY);
}

let activePrefetchSleepCancel = null;

function cancellablePrefetchSleep(minMs, maxMs, runId) {
  if (runId !== hotPrefetchRunId) return Promise.resolve();
  const lo = Math.max(0, Number(minMs) || 0);
  const hi = Math.max(lo, Number(maxMs) || lo);
  const delay = lo + Math.floor(Math.random() * (hi - lo + 1));
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (activePrefetchSleepCancel === finish) activePrefetchSleepCancel = null;
      resolve();
    };
    activePrefetchSleepCancel = finish;
    const timer = setTimeout(finish, delay);
  });
}

/**
 * Cancels any running hot-post prefetch drip, wakes any active prefetch sleep immediately, clears its
 * persisted queue/alarm, and awaits its tab cleanup so interactive operations never stall or fight over tabs.
 */
async function cancelHotPostsPrefetch() {
  hotPrefetchRunId++;
  if (activePrefetchSleepCancel) {
    activePrefetchSleepCancel();
  }
  await clearPersistedPrefetchQueue();
  const prev = activePrefetchPromise;
  if (prev) {
    await prev.catch(() => undefined);
  }
}

/**
 * Persists hot-post targets in `chrome.storage.session` and drips them in bounded MV3-safe slices
 * (flushing every 3 posts, closing the temp tab at slice end, and continuing via alarm if more remain).
 */
function startHotPostsPrefetchDrip(hotTargets, { vaultId = '', handedOffTabId = null } = {}) {
  const compactTargets = (hotTargets || [])
    .map((hot) =>
      parseDcardPostTarget({
        url: hot?.url,
        postId: String(hot?.postId || hot?.externalId || '').replace(/^dcard:/, ''),
        forum: hot?.forum || hot?.dcardForum || '',
      }),
    )
    .filter(Boolean);

  if (!compactTargets.length) {
    void closeWarmDcardTab(handedOffTabId);
    return;
  }

  const runId = ++hotPrefetchRunId;
  const runPromise = enqueueDcardTask(async () => {
    // Nobody asked for these posts, so nobody waits for them.
    dcardCheckWaitLeftMs = 0;
    const ownedTabId = typeof handedOffTabId === 'number' ? handedOffTabId : null;
    try {
      if (runId !== hotPrefetchRunId) return;
      await setSessionStorage(SESSION_PREFETCH_QUEUE_KEY, {
        targets: compactTargets,
        vaultId: vaultId || '',
        queuedAt: Date.now(),
      });
      await runHotPostsPrefetchSlice(runId, ownedTabId);
    } finally {
      await closeWarmDcardTab(ownedTabId);
    }
  });
  activePrefetchPromise = runPromise;
  void runPromise.finally(() => {
    if (activePrefetchPromise === runPromise) activePrefetchPromise = null;
  });
}

async function resumeHotPostsPrefetchFromSession() {
  // Never cancel an actively running slice if the watchdog alarm fires while the slice is still in progress.
  if (activePrefetchPromise) {
    try {
      await chrome.alarms?.create(DCARD_PREFETCH_ALARM_NAME, { delayInMinutes: 1 });
    } catch {
      // ignore
    }
    return;
  }
  const { stats } = await getConfig();
  if (getDcardCooldownUntil(stats)) {
    await clearPersistedPrefetchQueue();
    return;
  }
  const saved = await getSessionStorage(SESSION_PREFETCH_QUEUE_KEY);
  if (!saved || !Array.isArray(saved.targets) || !saved.targets.length) return;
  if (typeof saved.queuedAt === 'number' && Date.now() - saved.queuedAt > 30 * 60_000) {
    await clearPersistedPrefetchQueue();
    return;
  }
  const runId = ++hotPrefetchRunId;
  const runPromise = enqueueDcardTask(async () => {
    // Nobody asked for these posts, so nobody waits for them.
    dcardCheckWaitLeftMs = 0;
    try {
      if (runId !== hotPrefetchRunId) return;
      // Never spawn a fresh cold hidden tab during alarm continuation — only continue when a live unfocused Dcard tab is open.
      const existingTab = await findReusableDcardTab(null, { preferUnfocused: true, unfocusedOnly: true });
      if (!existingTab) {
        await clearPersistedPrefetchQueue();
        return;
      }
      await runHotPostsPrefetchSlice(runId, null);
    } catch {
      await clearPersistedPrefetchQueue();
    }
  });
  activePrefetchPromise = runPromise;
  void runPromise.finally(() => {
    if (activePrefetchPromise === runPromise) activePrefetchPromise = null;
  });
}

async function runHotPostsPrefetchSlice(runId, ownedTabId) {
  const saved = await getSessionStorage(SESSION_PREFETCH_QUEUE_KEY);
  if (!saved || !Array.isArray(saved.targets) || !saved.targets.length) {
    await clearPersistedPrefetchQueue();
    return;
  }
  const queueVaultId = typeof saved.vaultId === 'string' ? saved.vaultId : '';
  const remaining = [...saved.targets];
  const cfgAtStart = await getConfig();
  const startToken = (cfgAtStart.tokens.dcard || '').trim();
  if (
    !startToken ||
    getDcardCooldownUntil(cfgAtStart.stats) ||
    (queueVaultId && cfgAtStart.dcardConfig.vaultId && cfgAtStart.dcardConfig.vaultId !== queueVaultId)
  ) {
    await clearPersistedPrefetchQueue();
    return;
  }

  const pendingBatch = [];
  const pendingPostIds = [];
  let hitVerify = false;
  let hitBlock = false;
  let hitRateLimit = false;
  let verifyErr = '';
  let stoppedOnBlock = false;
  let processedInSlice = 0;

  const persistRemaining = async () => {
    if (runId !== hotPrefetchRunId) return;
    if (!remaining.length) {
      await clearPersistedPrefetchQueue();
    } else {
      await setSessionStorage(SESSION_PREFETCH_QUEUE_KEY, {
        targets: remaining,
        vaultId: queueVaultId,
        queuedAt: saved.queuedAt || Date.now(),
      });
    }
  };

  const flushBatch = async (preserveVerification = false) => {
    if (!pendingBatch.length) return true;
    const latestCfg = await getConfig();
    if (
      (queueVaultId && latestCfg.dcardConfig.vaultId && latestCfg.dcardConfig.vaultId !== queueVaultId) ||
      (latestCfg.tokens.dcard || '').trim() !== startToken
    ) {
      pendingBatch.length = 0;
      pendingPostIds.length = 0;
      return false;
    }
    const chunk = pendingBatch.splice(0, pendingBatch.length);
    const ids = pendingPostIds.splice(0, pendingPostIds.length);
    const pushRes = await pushPlatformItems('dcard', chunk, { preserveVerification });
    if (!pushRes.error) {
      await markDcardPrefetchedIds(ids);
    }
    return !pushRes.fatal;
  };

  if (runId !== hotPrefetchRunId) return;
  // Arm watchdog alarm (2 min) BEFORE sleeping so MV3 30s SW idle termination never strands the queue,
  // while giving a normal 60–105s 3-post slice ample room to complete without colliding.
  try {
    await chrome.alarms?.create(DCARD_PREFETCH_ALARM_NAME, { delayInMinutes: 2 });
  } catch {
    // ignore alarm errors
  }
  if (runId !== hotPrefetchRunId) {
    try {
      await chrome.alarms?.clear(DCARD_PREFETCH_ALARM_NAME);
    } catch {
      // ignore
    }
    return;
  }

  while (remaining.length > 0 && processedInSlice < DCARD_HOT_PREFETCH_SLICE_SIZE) {
    if (runId !== hotPrefetchRunId) break;
    await cancellablePrefetchSleep(DCARD_HOT_PREFETCH_PACE_MIN_MS, DCARD_HOT_PREFETCH_PACE_MAX_MS, runId);
    if (runId !== hotPrefetchRunId) break;
    if (getDcardCooldownUntil((await getConfig()).stats)) {
      stoppedOnBlock = true;
      break;
    }

    const target = remaining[0];
    let tabId = ownedTabId;
    let allowSpaClick = ownedTabId !== null;
    if (tabId === null) {
      const reusable = await findReusableDcardTab({ board: target.forum }, { preferUnfocused: true, unfocusedOnly: true });
      tabId = typeof reusable?.id === 'number' ? reusable.id : null;
      allowSpaClick = tabId !== null;
    }
    if (typeof tabId !== 'number') {
      stoppedOnBlock = true;
      break;
    }

    const preRes = await sendTabMessageWithRetry(
      tabId,
      {
        type: 'NOTES_DCARD_FETCH_POST',
        postId: target.postId,
        forum: target.forum,
        allowDomFallback: false,
        allowSpaClick,
        spaOnly: true,
        lightweight: true,
      },
      1,
    );
    if (runId !== hotPrefetchRunId) break;
    if (preRes?.needsVerification) {
      hitVerify = true;
      verifyErr = preRes.error || '';
      stoppedOnBlock = true;
      break;
    }
    if (preRes?.notFound || preRes?.notOnPage) {
      remaining.shift();
      processedInSlice++;
      await persistRemaining();
      continue;
    }
    if (preRes?.rateLimited || preRes?.blocked || preRes?.throttled || !preRes?.ok || !preRes.item) {
      if (!preRes?.checkCut && (preRes?.rateLimited || preRes?.blocked || preRes?.throttled)) {
        hitBlock = true;
        hitRateLimit = !!preRes?.rateLimited;
        verifyErr = preRes.error || 'Dcard rate-limited background prefetch — paused for 45 minutes.';
      }
      stoppedOnBlock = true;
      break;
    }

    remaining.shift();
    processedInSlice++;
    pendingBatch.push(preRes.item);
    pendingPostIds.push(target.postId);
    if (pendingBatch.length >= DCARD_HOT_PREFETCH_FLUSH_SIZE) {
      const ok = await flushBatch(false);
      await persistRemaining();
      if (!ok) {
        stoppedOnBlock = true;
        break;
      }
    }
  }

  await flushBatch(hitVerify || hitBlock);
  if (hitVerify || hitBlock) {
    await recordDcardCooldown(verifyErr, { needsVerification: hitVerify, rateLimited: hitRateLimit });
    void appendDcardFetchLog({
      vaultId: reqVaultId || dcardConfig.vaultId,
      kind: 'post',
      target: 'Hot-post prefetch',
      source: 'spa-passive',
      status: hitRateLimit ? 'rate_limited' : hitVerify ? 'verify' : 'error',
      message: verifyErr,
    });
    await clearPersistedPrefetchQueue();
    return;
  }
  if (stoppedOnBlock || runId !== hotPrefetchRunId) {
    if (stoppedOnBlock) await clearPersistedPrefetchQueue();
    return;
  }
  await persistRemaining();
  if (remaining.length > 0) {
    try {
      await chrome.alarms?.create(DCARD_PREFETCH_ALARM_NAME, { delayInMinutes: 1 });
    } catch {
      // ignore alarm errors
    }
  }
}

async function findReusableDcardTab(hint = null, { preferUnfocused = false, unfocusedOnly = false } = {}) {
  try {
    const tabs = await chrome.tabs.query({ url: ['https://www.dcard.tw/*', 'https://dcard.tw/*'] });
    const live = tabs.filter((t) => {
      if (typeof t.id !== 'number' || managedTempTabIds.has(t.id) || t.status !== 'complete' || t.discarded) return false;
      if (unfocusedOnly && t.active) return false;
      const title = String(t.title || '');
      if (!DCARD_TAB_TITLE_SUFFIX_RE.test(title) && CF_TAB_TITLE_RE.test(title)) return false;
      return true;
    });
    if (!live.length) return null;
    const wwwLive = live.filter((t) => typeof t.url === 'string' && t.url.startsWith('https://www.dcard.tw/'));
    const pool = wwwLive.length ? wwwLive : live;
    let chosen = null;
    if (hint) {
      if (preferUnfocused) {
        chosen = pool.find((t) => !t.active && tabMatchesDcardHint(t, hint)) || null;
      }
      if (!chosen) {
        chosen = pool.find((t) => tabMatchesDcardHint(t, hint)) || null;
      }
    }
    if (!chosen) {
      if (preferUnfocused) {
        chosen = pool.find((t) => !t.active) || pool[0];
      } else {
        chosen = pool.find((t) => t.active) || pool[0];
      }
    }
    // Never mutate autoDiscardable on a user's own Dcard tab so Memory Saver stays respected.
    return chosen;
  } catch {
    return null;
  }
}

const DCARD_VERIFY_TTL_MS = 30 * 60_000;
const DCARD_REFUSED_MESSAGE = 'Dcard refused that request. It usually works again within the hour, so try again later.';

function isDcardVerifyNeeded(stats) {
  const at = typeof stats?.dcard?.needsVerificationAt === 'number' ? stats.dcard.needsVerificationAt : null;
  return stats?.dcard?.needsVerification === true && (!at || Date.now() - at < DCARD_VERIFY_TTL_MS);
}

async function recordDcardVerification(required, errorMessage = null) {
  const nowMs = Date.now();
  await updatePlatformStats('dcard', (prev) => {
    const activeRateLimit =
      typeof prev.rateLimitedUntil === 'number' && prev.rateLimitedUntil > nowMs ? prev.rateLimitedUntil : null;
    return {
      ...prev,
      ...(required ? { lastSyncedAt: nowMs, lastError: errorMessage || 'Dcard verification required' } : {}),
      // Never erase an active 429 rate-limit cooldown when a normal Dcard page loads!
      ...(!required && !activeRateLimit && (prev.needsVerification || prev.cooldownUntil) ? { lastError: null } : {}),
      needsVerification: !!required,
      needsVerificationAt: required ? nowMs : null,
      cooldownUntil: required ? Math.max(nowMs + DCARD_COOLDOWN_MS, activeRateLimit || 0) : activeRateLimit,
      ...(activeRateLimit ? { rateLimitedUntil: activeRateLimit } : {}),
    };
  });
}

async function recordDcardCooldown(errorMessage = null, { needsVerification = false, rateLimited = false } = {}) {
  const nowMs = Date.now();
  const until = nowMs + DCARD_COOLDOWN_MS;
  await updatePlatformStats('dcard', (prev) => ({
    ...prev,
    lastSyncedAt: nowMs,
    lastError:
      errorMessage ||
      prev.lastError ||
      (rateLimited
        ? 'Dcard rate-limited requests (429) — automatic sync paused for 45 minutes.'
        : 'Dcard sync paused temporarily to avoid verification.'),
    cooldownUntil: until,
    ...(rateLimited ? { rateLimitedUntil: until } : {}),
    ...(needsVerification ? { needsVerification: true, needsVerificationAt: nowMs } : {}),
  }));
  return until;
}

/**
 * Shared handler for `needsVerification` / `rateLimited` / `blocked` responses returned from `content.js`.
 * Only a Dcard page that stays on Cloudflare's check needs the person (`needsVerification`). A refused request
 * (`blocked`) only pauses automatic sync: opening Dcard shows them nothing to do.
 * Skips duplicate fetch-log writes when `res.alreadyLoggedVerify` is set (passive hook / page-challenge already logged).
 */
async function handleDcardVerifyOrBlockResult(
  res,
  { vaultId, kind, target, defaultSource = 'api', rateLimitMessage, verifyMessage },
) {
  if (!res) return null;
  if (res.needsVerification) {
    const errMsg = res.error || verifyMessage || 'Dcard requires browser verification — open www.dcard.tw in a tab once and try again.';
    await recordDcardVerification(true, errMsg);
    if (!res.alreadyLoggedVerify) {
      void appendDcardFetchLog({
        vaultId,
        kind,
        target,
        source: res.source || defaultSource,
        status: 'verify',
        message: errMsg,
      });
    }
    return { ok: false, needsVerification: true, error: errMsg };
  }
  if (res.checkCut) return { ok: false, blocked: true, error: res.error };
  if (res.rateLimited || res.blocked) {
    const isRl = !!res.rateLimited;
    const errMsg =
      res.error ||
      (isRl
        ? rateLimitMessage || 'Dcard rate-limited requests (429) — automatic sync paused for 45 minutes.'
        : verifyMessage || DCARD_REFUSED_MESSAGE);
    const until = await recordDcardCooldown(errMsg, { rateLimited: isRl });
    if (!res.alreadyLoggedVerify) {
      void appendDcardFetchLog({
        vaultId,
        kind,
        target,
        source: res.source || defaultSource,
        status: isRl ? 'rate_limited' : 'error',
        message: errMsg,
      });
    }
    return {
      ok: false,
      blocked: true,
      ...(isRl ? { rateLimited: true, inCooldown: true, rateLimitedUntil: until } : {}),
      error: isRl ? errMsg : DCARD_REFUSED_MESSAGE,
    };
  }
  return null;
}

async function syncDcardBoardsBackground(opts = {}) {
  const preCfg = await getConfig();
  const reqVaultId = typeof opts.vaultId === 'string' ? opts.vaultId.trim() : '';
  const requestedBoards = normalizeBoardList(opts.boards);
  const boards = requestedBoards.length ? requestedBoards : preCfg.dcardConfig.boards;
  const postsPerBoard = Math.max(5, Math.min(40, Number(opts.postsPerBoard) || preCfg.dcardConfig.postsPerBoard));
  const sort = opts.sort === 'latest' ? 'latest' : preCfg.dcardConfig.sort;
  const dedupeKey = `${reqVaultId}|${boards.join(',')}|${postsPerBoard}|${sort}`;
  const existing = inFlightBoardSyncs.get(dedupeKey);
  if (existing) return existing;

  const fromAlarm = opts.fromAlarm === true;
  const task = (async () => {
    const myEpoch = ++interactiveTaskEpoch;
    await cancelHotPostsPrefetch();
    return enqueueDcardTask(async () => {
      dcardCheckWaitLeftMs = DCARD_LONG_TASK_CHECK_WAIT_MS;
      await discardPendingPhase2TempTab();
      const { tokens, dcardConfig, stats } = await getConfig();
      if (!(tokens.dcard || '').trim()) {
        return {
          ok: false,
          missingToken: true,
          error: 'No Dcard Push Bridge token configured in the extension yet.',
        };
      }
      if (reqVaultId && dcardConfig.vaultId && dcardConfig.vaultId !== reqVaultId) {
        return { ok: false, error: 'Extension is paired to a different Dcard space.' };
      }
      const rateLimitedUntil = getDcardRateLimitedUntil(stats);
      if (rateLimitedUntil) {
        return {
          ok: false,
          inCooldown: true,
          rateLimited: true,
          rateLimitedUntil,
          error: 'Dcard rate-limited requests (429) — automatic sync is paused. Browsing Dcard normally still passively captures posts.',
        };
      }
      if (fromAlarm && getDcardCooldownUntil(stats)) {
        return {
          ok: false,
          inCooldown: true,
          needsVerification: isDcardVerifyNeeded(stats),
          error: 'Dcard auto-sync paused temporarily to avoid verification.',
        };
      }

      const collectedById = new Map();
      const pendingBoards = [];
      const syncedBoards = [];
      let lastBoardError = '';
      // 1. Fast path: if Dcard tab(s) are already open, prefer an unfocused tab so SPA-clicking a board
      //    link inside Dcard's UI (with passive JSON capture) runs with zero artificial API bursts.
      let apiBlocked = false;
      let hitRateLimit = false;
      for (let i = 0; i < boards.length; i++) {
        if (i > 0 && getDcardRateLimitedUntil((await getConfig()).stats)) {
          hitRateLimit = true;
          apiBlocked = true;
          lastBoardError = 'Dcard rate-limited requests (429) — automatic sync paused for 45 minutes.';
          break;
        }
        const board = boards[i];
        const boardTab = await findReusableDcardTab({ board }, { preferUnfocused: true });
        if (!boardTab || typeof boardTab.id !== 'number') {
          pendingBoards.push(...boards.slice(i));
          break;
        }
        if (hitRateLimit) break;
        // Once /service/api/v2/ returns 403/429/503, avoid hammering blocked endpoints on other tabs.
        if (apiBlocked && !tabMatchesDcardHint(boardTab, { board })) {
          pendingBoards.push(board);
          continue;
        }
        const res = await sendTabMessageWithRetry(
          boardTab.id,
          {
            type: 'NOTES_DCARD_FETCH_BOARD',
            forum: board,
            limit: postsPerBoard,
            sort,
            allowScrollFallback: false,
            allowSpaClick: !boardTab.active,
          },
          2,
        );
        if (res?.needsVerification) {
          return handleDcardVerifyOrBlockResult(res, {
            vaultId: reqVaultId || dcardConfig.vaultId,
            kind: 'board',
            target: board,
            defaultSource: opts.fromAlarm ? 'auto' : 'board-sync',
          });
        }
        if (res?.rateLimited) {
          hitRateLimit = true;
          apiBlocked = true;
          if (res?.error) lastBoardError = res.error;
          break;
        }
        if (res?.blocked || res?.apiBlocked) apiBlocked = true;
        if (res?.ok && Array.isArray(res.items)) {
          syncedBoards.push(board);
          for (const it of res.items) {
            if (it?.externalId && !collectedById.has(it.externalId)) collectedById.set(it.externalId, it);
          }
        } else {
          if (res?.error) lastBoardError = res.error;
          pendingBoards.push(board);
        }
        if (i < boards.length - 1) await jitteredSleep(DCARD_PACE_BOARD_MIN_MS, DCARD_PACE_BOARD_MAX_MS);
      }

      // 2. Background tab path: if an open Dcard tab already got 403/429, pause with a 45-min cooldown
      //    instead of opening a hidden tab and cold-navigating every board URL (which triggers Cloudflare).
      //    Only open ONE warm tab at `/f` when no live Dcard tab was open (or non-403 failure).
      let tempTabId = null;
      let effectiveApiBlocked = apiBlocked;
      try {
        if (pendingBoards.length > 0 && !apiBlocked && !hitRateLimit) {
          tempTabId = await createWarmDcardTab(DCARD_HOME_URL);
          if (tempTabId === null) {
            void appendDcardFetchLog({
              vaultId: reqVaultId || dcardConfig.vaultId,
              kind: 'board',
              target: pendingBoards.join(', '),
              source: opts.fromAlarm ? 'auto' : 'board-sync',
              status: 'error',
              message: 'Could not open background Dcard tab.',
            });
            return { ok: false, error: 'Could not open background Dcard tab.' };
          }
        }
        let tempApiBlocked = apiBlocked;
        let tempTabOnHome = true;
        for (let i = 0; tempTabId !== null && i < pendingBoards.length; i++) {
          const board = pendingBoards[i];
          const targetUrl = dcardBoardUrl(board);
          const alreadyOnTrending = board === 'trending' && tempTabOnHome;
          let res = null;
          if (!tempApiBlocked) {
            if (i > 0) await jitteredSleep(DCARD_PACE_BOARD_MIN_MS, DCARD_PACE_BOARD_MAX_MS);
            if (getDcardRateLimitedUntil((await getConfig()).stats)) {
              hitRateLimit = true;
              tempApiBlocked = true;
              lastBoardError = 'Dcard rate-limited requests (429) — automatic sync paused for 45 minutes.';
              break;
            }
            res = await sendTabMessageWithRetry(
              tempTabId,
              {
                type: 'NOTES_DCARD_FETCH_BOARD',
                forum: board,
                limit: postsPerBoard,
                sort,
                allowScrollFallback: alreadyOnTrending,
                allowSpaClick: true,
              },
              2,
            );
            if (res?.needsVerification) {
              return handleDcardVerifyOrBlockResult(res, {
                vaultId: reqVaultId || dcardConfig.vaultId,
                kind: 'board',
                target: board,
                defaultSource: opts.fromAlarm ? 'auto' : 'board-sync',
              });
            }
            if (res?.rateLimited) {
              hitRateLimit = true;
              tempApiBlocked = true;
              if (res?.error) lastBoardError = res.error;
              break;
            }
            if (res?.blocked || res?.apiBlocked) {
              tempApiBlocked = true;
              if (res?.error) lastBoardError = res.error;
            }
          }
          // Stop immediately on 403/429 instead of cold-navigating remaining board URLs.
          if (tempApiBlocked && (!res?.ok || !Array.isArray(res.items))) {
            break;
          }
          if (!res?.ok || !Array.isArray(res.items)) {
            if (!alreadyOnTrending) {
              await jitteredSleep(DCARD_PACE_NAV_MS, DCARD_PACE_NAV_MS + 900);
              const loaded = await navigateTempTab(tempTabId, targetUrl);
              if (!loaded) {
                const msg = 'Background Dcard tab timed out or was closed before finishing sync.';
                void appendDcardFetchLog({
                  vaultId: reqVaultId || dcardConfig.vaultId,
                  kind: 'board',
                  target: board,
                  source: opts.fromAlarm ? 'auto' : 'board-sync',
                  status: 'error',
                  message: msg,
                });
                return { ok: false, error: msg };
              }
              tempTabOnHome = board === 'trending';
            }
            res = await sendTabMessageWithRetry(tempTabId, {
              type: 'NOTES_DCARD_FETCH_BOARD',
              forum: board,
              limit: postsPerBoard,
              sort,
              allowScrollFallback: true,
              allowSpaClick: false,
            });
            if (res?.needsVerification) {
              return handleDcardVerifyOrBlockResult(res, {
                vaultId: reqVaultId || dcardConfig.vaultId,
                kind: 'board',
                target: board,
                defaultSource: opts.fromAlarm ? 'auto' : 'board-sync',
              });
            }
            if (res?.rateLimited || res?.blocked || res?.apiBlocked) {
              if (res?.rateLimited) hitRateLimit = true;
              tempApiBlocked = true;
              if (res?.error) lastBoardError = res.error;
              break;
            }
          }
          if (res?.ok && Array.isArray(res.items)) {
            syncedBoards.push(board);
            for (const it of res.items) {
              if (it?.externalId && !collectedById.has(it.externalId)) collectedById.set(it.externalId, it);
            }
          } else if (res?.error) {
            lastBoardError = res.error;
          }
        }
        effectiveApiBlocked = pendingBoards.length > 0 ? tempApiBlocked : apiBlocked;

        let cooldownRecordedUntil = null;
        if (effectiveApiBlocked || hitRateLimit) {
          cooldownRecordedUntil = await recordDcardCooldown(
            lastBoardError ||
              (hitRateLimit
                ? 'Dcard rate-limited requests (429) — automatic sync paused for 45 minutes.'
                : 'Dcard temporarily blocked board sync — paused for 45 minutes.'),
            { rateLimited: hitRateLimit },
          );
        }

        if (syncedBoards.length === 0 && boards.length > 0) {
          const errMsg = lastBoardError || 'Could not read posts from Dcard.';
          if (!effectiveApiBlocked && !hitRateLimit) {
            await updatePlatformStats('dcard', (prev) => ({ ...prev, lastSyncedAt: Date.now(), lastError: errMsg }));
          }
          void appendDcardFetchLog({
            vaultId: reqVaultId || dcardConfig.vaultId,
            kind: 'board',
            target: boards.join(', '),
            source: opts.fromAlarm ? 'auto' : 'board-sync',
            status: hitRateLimit ? 'rate_limited' : 'error',
            message: errMsg,
          });
          return {
            ok: false,
            ...(effectiveApiBlocked ? { blocked: true } : {}),
            ...(hitRateLimit
              ? { rateLimited: true, inCooldown: true, ...(cooldownRecordedUntil ? { rateLimitedUntil: cooldownRecordedUntil } : {}) }
              : {}),
            error: effectiveApiBlocked && !hitRateLimit ? DCARD_REFUSED_MESSAGE : errMsg,
          };
        }

        const allItems = [...collectedById.values()];
        if (!allItems.length) {
          if (!effectiveApiBlocked && !hitRateLimit) {
            await updatePlatformStats('dcard', (prev) => {
              const nowMs = Date.now();
              const activeRl =
                typeof prev.rateLimitedUntil === 'number' && prev.rateLimitedUntil > nowMs ? prev.rateLimitedUntil : null;
              return {
                ...prev,
                lastSyncedAt: nowMs,
                lastError: activeRl ? prev.lastError : null,
                needsVerification: false,
                needsVerificationAt: null,
                cooldownUntil: activeRl,
                rateLimitedUntil: activeRl,
              };
            });
          }
          void appendDcardFetchLog({
            vaultId: reqVaultId || dcardConfig.vaultId,
            kind: 'board',
            target: syncedBoards.join(', '),
            source: opts.fromAlarm ? 'auto' : 'board-sync',
            status: hitRateLimit ? 'rate_limited' : 'ok',
            count: 0,
            imported: 0,
            updated: 0,
          });
          return {
            ok: true,
            boardsSynced: syncedBoards.length,
            totalFound: 0,
            imported: 0,
            updated: 0,
            skipped: 0,
            ...(hitRateLimit
              ? { rateLimited: true, inCooldown: true, ...(cooldownRecordedUntil ? { rateLimitedUntil: cooldownRecordedUntil } : {}) }
              : effectiveApiBlocked
                ? { blocked: true, error: DCARD_REFUSED_MESSAGE }
                : {}),
          };
        }

        const latestCfg = await getConfig();
        if (
          (reqVaultId && latestCfg.dcardConfig.vaultId && latestCfg.dcardConfig.vaultId !== reqVaultId) ||
          latestCfg.tokens.dcard !== tokens.dcard
        ) {
          return { ok: false, error: 'Dcard extension pairing changed while syncing; please retry.' };
        }
        const pushRes = await pushPlatformItems('dcard', allItems, { preserveVerification: effectiveApiBlocked });
        if (pushRes.error) {
          void appendDcardFetchLog({
            vaultId: reqVaultId || dcardConfig.vaultId,
            kind: 'board',
            target: syncedBoards.join(', '),
            source: opts.fromAlarm ? 'auto' : 'board-sync',
            status: 'error',
            count: allItems.length,
            message: pushRes.error,
          });
          return { ok: false, error: pushRes.error, fatal: !!pushRes.fatal };
        }

        void appendDcardFetchLog({
          vaultId: reqVaultId || dcardConfig.vaultId,
          kind: 'board',
          target: syncedBoards.join(', '),
          source: opts.fromAlarm ? 'auto' : 'board-sync',
          status: hitRateLimit ? 'rate_limited' : 'ok',
          count: allItems.length,
          imported: pushRes.imported || 0,
          updated: pushRes.updated || 0,
        });

        // Phase 2: kick off a non-blocking bounded background drip for up to `hotPrefetchLimit` (0 / 10 / 30) hot posts
        // (skipping any prefetched within 6h, using lightweight mode + 8–15s jittered pacing).
        // Skip prefetch (and close tempTabId immediately) if disabled, blocked, or another interactive task arrived.
        let prefetchQueued = 0;
        const hotPrefetchLimit = dcardConfig.hotPrefetchLimit;
        if (!effectiveApiBlocked && hotPrefetchLimit > 0 && interactiveTaskEpoch === myEpoch) {
          const prefetchedMap = await getDcardPrefetchedMap();
          const hotTargets = selectHotPostsForPrefetch(allItems, prefetchedMap, hotPrefetchLimit);
          if (hotTargets.length > 0 && interactiveTaskEpoch === myEpoch) {
            const canUseWarmTab =
              typeof tempTabId === 'number' ||
              !!(await findReusableDcardTab(null, { preferUnfocused: true, unfocusedOnly: true }));
            if (canUseWarmTab && interactiveTaskEpoch === myEpoch) {
              prefetchQueued = hotTargets.length;
              const handedOffTabId = tempTabId;
              tempTabId = null; // Ownership transferred to startHotPostsPrefetchDrip's finally block.
              startHotPostsPrefetchDrip(hotTargets, {
                vaultId: reqVaultId,
                handedOffTabId,
              });
            }
          }
        }

        return {
          ok: true,
          boardsSynced: syncedBoards.length,
          totalFound: allItems.length,
          prefetchQueued,
          imported: pushRes.imported || 0,
          updated: pushRes.updated || 0,
          skipped: pushRes.skipped || 0,
          rejected: pushRes.rejected || 0,
          ...(hitRateLimit
            ? { rateLimited: true, inCooldown: true, ...(cooldownRecordedUntil ? { rateLimitedUntil: cooldownRecordedUntil } : {}) }
            : effectiveApiBlocked
              ? { blocked: true, error: DCARD_REFUSED_MESSAGE }
              : {}),
        };
      } finally {
        await closeWarmDcardTab(tempTabId);
      }
    });
  })().finally(() => {
    inFlightBoardSyncs.delete(dedupeKey);
  });

  inFlightBoardSyncs.set(dedupeKey, task);
  return task;
}

async function syncDcardPostBackground(opts = {}) {
  const target = parseDcardPostTarget(opts);
  if (!target) {
    return { ok: false, error: 'Invalid Dcard post URL or ID.' };
  }
  const includeComments = opts.includeComments !== false;
  const isManual = opts.manual === true;
  const reqVaultId = typeof opts.vaultId === 'string' ? opts.vaultId.trim() : '';
  const dedupeKey = `${reqVaultId}|${target.postId}|${includeComments ? 'full' : 'post'}|${isManual ? 'manual' : 'auto'}`;
  const existing = inFlightPostSyncs.get(dedupeKey);
  if (existing) return existing;

  const task = (async () => {
    interactiveTaskEpoch++;
    await cancelHotPostsPrefetch();
    return enqueueDcardTask(async () => {
      await discardPendingPhase2TempTab();
      const { tokens, dcardConfig, stats } = await getConfig();
      if (!(tokens.dcard || '').trim()) {
        return {
          ok: false,
          missingToken: true,
          error: 'No Dcard Push Bridge token configured in the extension yet.',
        };
      }
      if (reqVaultId && dcardConfig.vaultId && dcardConfig.vaultId !== reqVaultId) {
        return { ok: false, error: 'Extension is paired to a different Dcard space.' };
      }
      const activeRateLimit = getDcardRateLimitedUntil(stats);
      if (activeRateLimit) {
        return {
          ok: false,
          inCooldown: true,
          rateLimited: true,
          rateLimitedUntil: activeRateLimit,
          error: 'Dcard rate-limited requests (429) — automatic sync is paused. Browsing Dcard normally still passively captures posts.',
        };
      }
      if (!isManual && getDcardCooldownUntil(stats)) {
        return {
          ok: false,
          inCooldown: true,
          needsVerification: isDcardVerifyNeeded(stats),
          error: 'Dcard auto-sync is paused temporarily to avoid verification. Click Refresh to retry manually.',
        };
      }

      let fetched = null;
      let reusableApiNotFound = false;
      const postLogTarget = `${target.forum ? `${target.forum} ` : ''}#${target.postId}`;
      // 1. Fast path: reuse an already open Dcard tab (preferring an unfocused tab so passive cache / SPA-click
      //    works with zero artificial API calls and zero disruption to an active Dcard tab).
      const reusableTab = await findReusableDcardTab({ postId: target.postId }, { preferUnfocused: true });
      if (reusableTab && typeof reusableTab.id === 'number') {
        const res = await sendTabMessageWithRetry(
          reusableTab.id,
          {
            type: 'NOTES_DCARD_FETCH_POST',
            postId: target.postId,
            forum: target.forum,
            allowDomFallback: false,
            allowSpaClick: !reusableTab.active,
            allowBoardHop: false,
            includeComments,
            manual: isManual,
          },
          2,
        );
        const blockedRes = await handleDcardVerifyOrBlockResult(res, {
          vaultId: reqVaultId || dcardConfig.vaultId,
          kind: 'post',
          target: postLogTarget,
          defaultSource: 'api',
        });
        if (blockedRes) return blockedRes;
        if (res?.notFound) {
          reusableApiNotFound = true;
          return { ok: false, notFound: true, error: res.error || 'Dcard post was deleted or not found.' };
        }
        if (res?.ok && res.item) {
          fetched = res;
        }
      }

      // 2. Fallback path (only when no reusable Dcard tab was open, or non-403/429 failure): open ONE quiet tab at `/f`,
      //    try SPA-click / paced fallback, and NEVER cold-navigate on 403/429.
      let deferredPhase2TabId = null;
      if (!fetched && !reusableApiNotFound) {
        let tempTabId = null;
        let handoffTempTab = false;
        try {
          tempTabId = await createWarmDcardTab(DCARD_HOME_URL);
          if (tempTabId === null) {
            void appendDcardFetchLog({
              vaultId: reqVaultId || dcardConfig.vaultId,
              kind: 'post',
              target: postLogTarget,
              source: 'api',
              status: 'error',
              message: 'Could not open background Dcard post tab.',
            });
            return { ok: false, error: 'Could not open background Dcard post tab.' };
          }
          let res = await sendTabMessageWithRetry(
            tempTabId,
            {
              type: 'NOTES_DCARD_FETCH_POST',
              postId: target.postId,
              forum: target.forum,
              allowDomFallback: false,
              allowSpaClick: true,
              allowBoardHop: true,
              includeComments,
              manual: isManual,
            },
            2,
          );
          const tempBlocked1 = await handleDcardVerifyOrBlockResult(res, {
            vaultId: reqVaultId || dcardConfig.vaultId,
            kind: 'post',
            target: postLogTarget,
            defaultSource: 'api',
          });
          if (tempBlocked1) return tempBlocked1;
          if (res?.notFound) {
            return { ok: false, notFound: true, error: res.error || 'Dcard post was deleted or not found.' };
          }
          if (!res?.ok || !res.item) {
            await jitteredSleep(1200, 2000);
            const loaded = await navigateTempTab(tempTabId, target.canonicalUrl);
            if (!loaded) {
              void appendDcardFetchLog({
                vaultId: reqVaultId || dcardConfig.vaultId,
                kind: 'post',
                target: postLogTarget,
                source: 'dom',
                status: 'error',
                message: 'Background Dcard tab timed out or was closed before finishing sync.',
              });
              return { ok: false, error: 'Background Dcard tab timed out or was closed before finishing sync.' };
            }
            res = await sendTabMessageWithRetry(tempTabId, {
              type: 'NOTES_DCARD_FETCH_POST',
              postId: target.postId,
              forum: target.forum,
              allowDomFallback: true,
              allowSpaClick: false,
              allowBoardHop: false,
              includeComments,
              manual: isManual,
            });
            const tempBlocked2 = await handleDcardVerifyOrBlockResult(res, {
              vaultId: reqVaultId || dcardConfig.vaultId,
              kind: 'post',
              target: postLogTarget,
              defaultSource: 'dom',
            });
            if (tempBlocked2) return tempBlocked2;
          }
          if (!res?.ok || !res.item) {
            const errMsg = res?.error || 'Could not fetch Dcard post.';
            void appendDcardFetchLog({
              vaultId: reqVaultId || dcardConfig.vaultId,
              kind: 'post',
              target: postLogTarget,
              source: res?.source || 'api',
              status: 'error',
              message: errMsg,
            });
            return { ok: false, error: errMsg };
          }
          fetched = res;
          // Hold temp tab open only until pairing verification + push succeed, then arm the 15s Phase 2 handoff.
          if (!includeComments && res.commentsIncluded === false && res.expectedComments !== 0) {
            handoffTempTab = true;
            deferredPhase2TabId = tempTabId;
          }
        } finally {
          if (!handoffTempTab) {
            await closeWarmDcardTab(tempTabId);
          }
        }
      }

      try {
        const latestCfg = await getConfig();
        if (
          (reqVaultId && latestCfg.dcardConfig.vaultId && latestCfg.dcardConfig.vaultId !== reqVaultId) ||
          latestCfg.tokens.dcard !== tokens.dcard
        ) {
          return { ok: false, error: 'Dcard extension pairing changed while syncing this post; please retry.' };
        }
        const postRateLimited = !!fetched?.rateLimited;
        const postThrottled = !!(fetched?.throttled || postRateLimited);
        let postRlUntil = null;
        if (postRateLimited) {
          postRlUntil = await recordDcardCooldown(
            'Dcard rate-limited comment sync (429) — automatic sync paused for 45 minutes.',
            { rateLimited: true },
          );
        } else if (postThrottled) {
          await recordDcardCooldown(
            'Dcard blocked comment sync — background auto-sync paused for 45 minutes.',
          );
        }
        const pushRes = await pushPlatformItems('dcard', [fetched.item], { preserveVerification: postThrottled });
        if (pushRes.error) {
          void appendDcardFetchLog({
            vaultId: reqVaultId || dcardConfig.vaultId,
            kind: 'post',
            target: fetched.item.title || `${target.forum ? `${target.forum} ` : ''}#${target.postId}`,
            source: fetched.source || 'api',
            status: 'error',
            message: pushRes.error,
          });
          return { ok: false, error: pushRes.error, fatal: !!pushRes.fatal };
        }
        if (deferredPhase2TabId !== null) {
          armPendingPhase2TempTab(deferredPhase2TabId, target.postId);
          deferredPhase2TabId = null;
        }
        const commentsIncluded =
          fetched.commentsIncluded !== undefined
            ? Boolean(fetched.commentsIncluded)
            : includeComments ||
              (Array.isArray(fetched.item.dcardComments) && fetched.item.dcardComments.length > 0) ||
              fetched.item.dcardCommentCount === 0;
        if (commentsIncluded) {
          await markDcardPrefetchedIds([target.postId]);
        }
        const commCount = Array.isArray(fetched.item.dcardComments) ? fetched.item.dcardComments.length : 0;
        const expectedComments =
          typeof fetched.expectedComments === 'number'
            ? fetched.expectedComments
            : typeof fetched.item.dcardCommentCount === 'number'
              ? fetched.item.dcardCommentCount
              : null;
        void appendDcardFetchLog({
          vaultId: reqVaultId || dcardConfig.vaultId,
          kind: 'post',
          target: fetched.item.title || `${target.forum ? `${target.forum} ` : ''}#${target.postId}`,
          source: fetched.source || 'api',
          status: postRateLimited ? 'rate_limited' : 'ok',
          ...(commCount > 0 ? { count: commCount } : {}),
          imported: pushRes.imported || 0,
          updated: pushRes.updated || 0,
          ...(commCount > 0 ? { message: `${commCount} comments` } : {}),
        });
        return {
          ok: true,
          source: fetched.source || 'api',
          ...(postRateLimited
            ? { throttled: true, rateLimited: true, ...(postRlUntil ? { rateLimitedUntil: postRlUntil } : {}) }
            : postThrottled
              ? { throttled: true }
              : {}),
          imported: pushRes.imported || 0,
          updated: pushRes.updated || 0,
          skipped: pushRes.skipped || 0,
          author: fetched.item.author,
          commentCount: commCount,
          commentsIncluded,
          expectedComments,
          likeCount: fetched.item.dcardLikeCount,
          collectionCount: fetched.item.dcardCollectionCount,
        };
      } finally {
        if (deferredPhase2TabId !== null) {
          await closeWarmDcardTab(deferredPhase2TabId);
        }
      }
    });
  })().finally(() => {
    inFlightPostSyncs.delete(dedupeKey);
  });

  inFlightPostSyncs.set(dedupeKey, task);
  return task;
}

/**
 * Phase 2 of post-first loading: fetches ONLY comments for a Dcard post after the main post has already rendered,
 * harvesting passive/SPA comments first (0 extra requests) before falling back to a single paced comments API call.
 */
async function syncDcardPostCommentsBackground(opts = {}) {
  const target = parseDcardPostTarget(opts);
  if (!target) {
    return { ok: false, error: 'Invalid Dcard post URL or ID.' };
  }
  const isManual = opts.manual === true;
  const reqVaultId = typeof opts.vaultId === 'string' ? opts.vaultId.trim() : '';
  const dedupeKey = `${reqVaultId}|${target.postId}|${isManual ? 'manual' : 'auto'}`;
  const existing = inFlightCommentSyncs.get(dedupeKey);
  if (existing) return existing;

  const fallbackTitle = typeof opts.title === 'string' ? opts.title.trim().slice(0, 240) : '';
  const task = (async () => {
    interactiveTaskEpoch++;
    await cancelHotPostsPrefetch();
    return enqueueDcardTask(async () => {
      const { tokens, dcardConfig, stats } = await getConfig();
      if (!(tokens.dcard || '').trim()) {
        await discardPendingPhase2TempTab();
        return {
          ok: false,
          missingToken: true,
          error: 'No Dcard Push Bridge token configured in the extension yet.',
        };
      }
      if (reqVaultId && dcardConfig.vaultId && dcardConfig.vaultId !== reqVaultId) {
        await discardPendingPhase2TempTab();
        return { ok: false, error: 'Extension is paired to a different Dcard space.' };
      }
      const activeRateLimit = getDcardRateLimitedUntil(stats);
      if (activeRateLimit) {
        await discardPendingPhase2TempTab();
        return {
          ok: false,
          inCooldown: true,
          rateLimited: true,
          rateLimitedUntil: activeRateLimit,
          error: 'Dcard rate-limited requests (429) — automatic sync is paused. Browsing Dcard normally still passively captures posts.',
        };
      }
      if (!isManual && getDcardCooldownUntil(stats)) {
        await discardPendingPhase2TempTab();
        return {
          ok: false,
          inCooldown: true,
          needsVerification: isDcardVerifyNeeded(stats),
          error: 'Dcard auto-sync is paused temporarily to avoid verification. Click Refresh to retry manually.',
        };
      }

      await discardPendingPhase2TempTab(target.postId);
      const handedTabId = claimPendingPhase2TempTab(target.postId);
      const logTarget = fallbackTitle || `${target.forum ? `${target.forum} ` : ''}#${target.postId}`;
      let fetched = null;
      let deferredRes = null;
      if (handedTabId !== null) {
        try {
          const res = await sendTabMessageWithRetry(
            handedTabId,
            {
              type: 'NOTES_DCARD_FETCH_POST_COMMENTS',
              postId: target.postId,
              forum: target.forum,
              title: fallbackTitle,
              manual: isManual,
              allowSpaClick: true,
              allowBoardHop: true,
              allowDirectApi: isManual,
            },
            2,
          );
          const blockedRes = await handleDcardVerifyOrBlockResult(res, {
            vaultId: reqVaultId || dcardConfig.vaultId,
            kind: 'comments',
            target: logTarget,
            defaultSource: 'api',
            rateLimitMessage: 'Dcard rate-limited comment sync (429) — automatic sync paused for 45 minutes.',
          });
          if (blockedRes) return blockedRes;
          if (res?.notFound) {
            return { ok: false, notFound: true, error: res.error || 'Dcard post was deleted or not found.' };
          }
          if (res?.deferredDirectApi) {
            deferredRes = res;
          }
          if (res?.ok && res.item) {
            fetched = res;
          }
        } finally {
          await closeWarmDcardTab(handedTabId);
        }
      }

      const reusableTab = !fetched ? await findReusableDcardTab({ postId: target.postId }, { preferUnfocused: true }) : null;
      if (reusableTab && typeof reusableTab.id === 'number') {
        const res = await sendTabMessageWithRetry(
          reusableTab.id,
          {
            type: 'NOTES_DCARD_FETCH_POST_COMMENTS',
            postId: target.postId,
            forum: target.forum,
            title: fallbackTitle,
            manual: isManual,
            allowSpaClick: !reusableTab.active,
            allowBoardHop: false,
            allowDirectApi: isManual,
          },
          2,
        );
        const blockedRes = await handleDcardVerifyOrBlockResult(res, {
          vaultId: reqVaultId || dcardConfig.vaultId,
          kind: 'comments',
          target: logTarget,
          defaultSource: 'api',
          rateLimitMessage: 'Dcard rate-limited comment sync (429) — automatic sync paused for 45 minutes.',
        });
        if (blockedRes) return blockedRes;
        if (res?.notFound) {
          return { ok: false, notFound: true, error: res.error || 'Dcard post was deleted or not found.' };
        }
        if (res?.deferredDirectApi) {
          deferredRes = res;
        }
        if (res?.ok && res.item) {
          fetched = res;
        }
      }

      // On automatic post open, NEVER open a background `/f` tab just to fire a raw `/comments` API call
      // (a primary Cloudflare verification trigger). Only explicit manual Refresh opens a fallback tab.
      if (!fetched && !isManual) {
        const msg =
          deferredRes?.error ||
          'Skipped direct comment API call to avoid Cloudflare verification. Click Refresh to load comments or open on Dcard.';
        void appendDcardFetchLog({
          vaultId: reqVaultId || dcardConfig.vaultId,
          kind: 'comments',
          target: logTarget,
          source: 'passive-only',
          status: 'skipped',
          message: 'Skipped direct API to avoid Cloudflare verify',
        });
        return {
          ok: false,
          deferredDirectApi: true,
          source: 'passive-only',
          error: msg,
        };
      }

      if (!fetched) {
        let tempTabId = null;
        try {
          tempTabId = await createWarmDcardTab(DCARD_HOME_URL);
          if (tempTabId === null) {
            void appendDcardFetchLog({
              vaultId: reqVaultId || dcardConfig.vaultId,
              kind: 'comments',
              target: logTarget,
              source: 'api',
              status: 'error',
              message: 'Could not open background Dcard tab for comments.',
            });
            return { ok: false, error: 'Could not open background Dcard tab for comments.' };
          }
          const res = await sendTabMessageWithRetry(
            tempTabId,
            {
              type: 'NOTES_DCARD_FETCH_POST_COMMENTS',
              postId: target.postId,
              forum: target.forum,
              title: fallbackTitle,
              manual: isManual,
              allowSpaClick: true,
              allowBoardHop: true,
              allowDirectApi: true,
            },
            2,
          );
          const blockedRes = await handleDcardVerifyOrBlockResult(res, {
            vaultId: reqVaultId || dcardConfig.vaultId,
            kind: 'comments',
            target: logTarget,
            defaultSource: 'api',
            rateLimitMessage: 'Dcard rate-limited comment sync (429) — automatic sync paused for 45 minutes.',
          });
          if (blockedRes) return blockedRes;
          if (res?.notFound) {
            return { ok: false, notFound: true, error: res.error || 'Dcard post was deleted or not found.' };
          }
          if (!res?.ok || !res.item) {
            const errMsg = res?.error || 'Could not fetch Dcard comments.';
            void appendDcardFetchLog({
              vaultId: reqVaultId || dcardConfig.vaultId,
              kind: 'comments',
              target: logTarget,
              source: res?.source || 'api',
              status: 'error',
              message: errMsg,
            });
            return { ok: false, error: errMsg };
          }
          fetched = res;
        } finally {
          await closeWarmDcardTab(tempTabId);
        }
      }

      const latestCfg = await getConfig();
      if (
        (reqVaultId && latestCfg.dcardConfig.vaultId && latestCfg.dcardConfig.vaultId !== reqVaultId) ||
        latestCfg.tokens.dcard !== tokens.dcard
      ) {
        return { ok: false, error: 'Dcard extension pairing changed while syncing comments; please retry.' };
      }

      const pushRes = await pushPlatformItems('dcard', [fetched.item]);
      if (pushRes.error) {
        void appendDcardFetchLog({
          vaultId: reqVaultId || dcardConfig.vaultId,
          kind: 'comments',
          target: fetched.item.title || logTarget,
          source: fetched.source || 'api',
          status: 'error',
          message: pushRes.error,
        });
        return { ok: false, error: pushRes.error, fatal: !!pushRes.fatal };
      }
      await markDcardPrefetchedIds([target.postId]);
      const commCount = Array.isArray(fetched.item.dcardComments) ? fetched.item.dcardComments.length : 0;
      void appendDcardFetchLog({
        vaultId: reqVaultId || dcardConfig.vaultId,
        kind: 'comments',
        target: fetched.item.title || logTarget,
        source: fetched.source || 'api',
        status: 'ok',
        count: commCount,
        updated: pushRes.updated || 0,
        message: `${commCount} ${commCount === 1 ? 'comment' : 'comments'}`,
      });
      return {
        ok: true,
        source: fetched.source || 'api',
        updated: pushRes.updated || 0,
        commentCount: commCount,
      };
    });
  })().finally(() => {
    inFlightCommentSyncs.delete(dedupeKey);
  });

  inFlightCommentSyncs.set(dedupeKey, task);
  return task;
}

/**
 * Batch-refreshes up to 15 existing Dcard posts (e.g. upgrading older `匿名` cards or missing saved counts)
 * while reusing a single Dcard tab and stopping immediately if Cloudflare verification is requested.
 */
async function syncDcardPostsBatchBackground(opts = {}) {
  const rawPosts = Array.isArray(opts.posts) ? opts.posts : [];
  const targets = [];
  const seenIds = new Set();
  for (const p of rawPosts) {
    const parsed = parseDcardPostTarget(p);
    if (!parsed || seenIds.has(parsed.postId)) continue;
    seenIds.add(parsed.postId);
    targets.push(parsed);
    if (targets.length >= 15) break;
  }
  if (!targets.length) {
    return { ok: true, refreshed: 0, updated: 0, skipped: 0 };
  }

  const reqVaultId = typeof opts.vaultId === 'string' ? opts.vaultId.trim() : '';
  const dedupeKey = `${reqVaultId}|${targets.map((t) => t.postId).join(',')}`;
  const existing = inFlightBatchSyncs.get(dedupeKey);
  if (existing) return existing;

  const task = (async () => {
    interactiveTaskEpoch++;
    await cancelHotPostsPrefetch();
    return enqueueDcardTask(async () => {
      dcardCheckWaitLeftMs = DCARD_LONG_TASK_CHECK_WAIT_MS;
      await discardPendingPhase2TempTab();
      const { tokens, dcardConfig, stats } = await getConfig();
      const startToken = (tokens.dcard || '').trim();
      if (!startToken) {
        return { ok: false, missingToken: true, error: 'No Dcard Push Bridge token configured in the extension yet.' };
      }
      if (dcardConfig.vaultId && dcardConfig.vaultId !== reqVaultId) {
        return { ok: false, error: 'Extension is paired to a different Dcard space.' };
      }
      const batchRlUntil = getDcardRateLimitedUntil(stats);
      if (batchRlUntil) {
        return {
          ok: false,
          inCooldown: true,
          rateLimited: true,
          rateLimitedUntil: batchRlUntil,
          error: 'Dcard rate-limited requests (429) — batch refresh paused. Browsing Dcard normally still passively captures posts.',
        };
      }

      const fetchedItems = [];
      const pendingTargets = [];
      let apiBlocked = false;
      let hitRateLimit = false;
      let blockedErr = '';
      for (let i = 0; i < targets.length; i++) {
        if (i > 0 && getDcardRateLimitedUntil((await getConfig()).stats)) {
          apiBlocked = true;
          hitRateLimit = true;
          blockedErr = 'Dcard rate-limited batch refresh — paused for 45 minutes.';
          break;
        }
        const target = targets[i];
        const postTab = await findReusableDcardTab({ postId: target.postId }, { preferUnfocused: true });
        if (!postTab || typeof postTab.id !== 'number') {
          pendingTargets.push(...targets.slice(i));
          break;
        }
        if (hitRateLimit || (apiBlocked && !tabMatchesDcardHint(postTab, { postId: target.postId }))) {
          break;
        }
        const res = await sendTabMessageWithRetry(
          postTab.id,
          {
            type: 'NOTES_DCARD_FETCH_POST',
            postId: target.postId,
            forum: target.forum,
            allowDomFallback: false,
            allowSpaClick: !postTab.active,
            allowBoardHop: false,
            lightweight: true,
          },
          2,
        );
        if (res?.needsVerification) {
          return handleDcardVerifyOrBlockResult(res, {
            vaultId: reqVaultId || dcardConfig.vaultId,
            kind: 'post',
            target: `Batch refresh (${targets.length} posts)`,
            defaultSource: 'api',
          });
        }
        if (res?.notFound) {
          continue;
        }
        if (res?.ok && res.item) {
          fetchedItems.push(res.item);
          if (res.rateLimited || res.throttled) {
            apiBlocked = true;
            if (res.rateLimited) hitRateLimit = true;
            blockedErr =
              res.error ||
              (res.rateLimited
                ? 'Dcard rate-limited batch refresh — paused for 45 minutes.'
                : 'Dcard Cloudflare verification triggered during batch refresh.');
            break;
          }
        } else if (res?.rateLimited || res?.blocked || res?.throttled) {
          apiBlocked = true;
          if (res.rateLimited) hitRateLimit = true;
          blockedErr =
            res.error ||
            (res.rateLimited
              ? 'Dcard rate-limited batch refresh — paused for 45 minutes.'
              : 'Dcard Cloudflare verification triggered during batch refresh.');
          break;
        } else {
          pendingTargets.push(target);
        }
        if (i < targets.length - 1) await jitteredSleep(DCARD_PACE_BOARD_MIN_MS, DCARD_PACE_BOARD_MAX_MS);
      }

      let tempTabId = null;
      try {
        if (pendingTargets.length > 0 && !apiBlocked && !hitRateLimit) {
          tempTabId = await createWarmDcardTab(DCARD_HOME_URL);
        }
        for (let i = 0; tempTabId !== null && i < pendingTargets.length; i++) {
          const target = pendingTargets[i];
          if (i > 0) await jitteredSleep(DCARD_PACE_BOARD_MIN_MS, DCARD_PACE_BOARD_MAX_MS);
          if (getDcardRateLimitedUntil((await getConfig()).stats)) {
            apiBlocked = true;
            hitRateLimit = true;
            blockedErr = 'Dcard rate-limited batch refresh — paused for 45 minutes.';
            break;
          }
          const res = await sendTabMessageWithRetry(
            tempTabId,
            {
              type: 'NOTES_DCARD_FETCH_POST',
              postId: target.postId,
              forum: target.forum,
              allowDomFallback: false,
              allowSpaClick: true,
              allowBoardHop: true,
              lightweight: true,
            },
            2,
          );
          if (res?.needsVerification) {
            return handleDcardVerifyOrBlockResult(res, {
              vaultId: reqVaultId || dcardConfig.vaultId,
              kind: 'post',
              target: `Batch refresh (${targets.length} posts)`,
              defaultSource: 'api',
            });
          }
          if (res?.notFound) continue;
          if (res?.rateLimited || res?.blocked) {
            apiBlocked = true;
            if (res.rateLimited) hitRateLimit = true;
            blockedErr =
              res.error ||
              (res.rateLimited
                ? 'Dcard rate-limited batch refresh — paused for 45 minutes.'
                : 'Dcard Cloudflare verification triggered during batch refresh.');
            break;
          }
          if (res?.ok && res.item) {
            fetchedItems.push(res.item);
            if (res.rateLimited || res.throttled) {
              apiBlocked = true;
              if (res.rateLimited) hitRateLimit = true;
              blockedErr =
                res.error ||
                (res.rateLimited
                  ? 'Dcard rate-limited batch refresh — paused for 45 minutes.'
                  : 'Dcard Cloudflare verification triggered during batch refresh.');
              break;
            }
          }
        }
      } finally {
        await closeWarmDcardTab(tempTabId);
      }

      let recordedUntil = null;
      if (apiBlocked || hitRateLimit) {
        recordedUntil = await recordDcardCooldown(blockedErr, { rateLimited: hitRateLimit });
      }
      if (!fetchedItems.length) {
        void appendDcardFetchLog({
          vaultId: reqVaultId || dcardConfig.vaultId,
          kind: 'post',
          target: `Batch refresh (${targets.length} posts)`,
          source: 'api',
          status: hitRateLimit ? 'rate_limited' : 'error',
          message: blockedErr || 'Could not refetch Dcard posts.',
        });
        return {
          ok: false,
          ...(apiBlocked ? { blocked: true } : {}),
          ...(hitRateLimit
            ? { rateLimited: true, inCooldown: true, ...(recordedUntil ? { rateLimitedUntil: recordedUntil } : {}) }
            : {}),
          error: apiBlocked && !hitRateLimit ? DCARD_REFUSED_MESSAGE : blockedErr || 'Could not refetch Dcard posts.',
        };
      }
      const latestCfg = await getConfig();
      if (
        (dcardConfig.vaultId && latestCfg.dcardConfig.vaultId !== dcardConfig.vaultId) ||
        (latestCfg.tokens.dcard || '').trim() !== startToken
      ) {
        return { ok: false, error: 'Dcard extension pairing changed while refreshing; please retry.' };
      }
      const pushRes = await pushPlatformItems('dcard', fetchedItems, { preserveVerification: apiBlocked || hitRateLimit });
      if (pushRes.error) {
        void appendDcardFetchLog({
          vaultId: reqVaultId || dcardConfig.vaultId,
          kind: 'post',
          target: `Batch refresh (${fetchedItems.length} posts)`,
          source: 'api',
          status: 'error',
          message: pushRes.error,
        });
        return { ok: false, error: pushRes.error, fatal: !!pushRes.fatal };
      }
      void appendDcardFetchLog({
        vaultId: reqVaultId || dcardConfig.vaultId,
        kind: 'post',
        target: `Batch refresh (${fetchedItems.length} posts)`,
        source: 'api',
        status: hitRateLimit ? 'rate_limited' : 'ok',
        count: fetchedItems.length,
        imported: pushRes.imported || 0,
        updated: pushRes.updated || 0,
        ...(blockedErr ? { message: blockedErr } : {}),
      });
      return {
        ok: true,
        refreshed: fetchedItems.length,
        imported: pushRes.imported || 0,
        updated: pushRes.updated || 0,
        skipped: pushRes.skipped || 0,
        ...(hitRateLimit
          ? { rateLimited: true, inCooldown: true, ...(recordedUntil ? { rateLimitedUntil: recordedUntil } : {}) }
          : apiBlocked
            ? { blocked: true, error: DCARD_REFUSED_MESSAGE }
            : {}),
      };
    });
  })().finally(() => {
    inFlightBatchSyncs.delete(dedupeKey);
  });

  inFlightBatchSyncs.set(dedupeKey, task);
  return task;
}

async function fetchDcardTopicBackground(opts = {}) {
  const topic = String(opts.topic || '').replace(/^[#＃]+/, '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 40);
  const limit = Math.max(5, Math.min(30, Number(opts.limit) || 20));
  if (!topic || topic === '.' || topic === '..' || topic.includes('/') || topic.includes('\\')) {
    return { ok: false, error: 'Invalid topic name.' };
  }
  const reqVaultId = typeof opts.vaultId === 'string' ? opts.vaultId.trim() : '';
  const dedupeKey = `${reqVaultId}|${topic.toLowerCase()}|${limit}`;
  const existing = inFlightTopicFetches.get(dedupeKey);
  if (existing) return existing;

  const dedupePreviews = (rawList) => {
    const out = [];
    const seenIds = new Set();
    for (const it of rawList) {
      const parsed = parseDcardPostTarget({ url: it?.url, postId: String(it?.externalId || '').replace(/^dcard:/, '') });
      const postId = parsed?.postId || String(it?.externalId || '').replace(/^dcard:/, '');
      if (!/^\d{6,15}$/.test(postId) || seenIds.has(postId)) continue;
      seenIds.add(postId);
      const forum = it.dcardForum || parsed?.forum || '';
      const canonicalUrl =
        parsed?.canonicalUrl ||
        (forum ? `https://www.dcard.tw/f/${forum}/p/${postId}` : `https://www.dcard.tw/p/${postId}`);
      out.push({
        externalId: `dcard:${postId}`,
        postId,
        title: it.title || `Dcard #${postId}`,
        ...(it.text ? { text: it.text.slice(0, 320) } : {}),
        url: canonicalUrl,
        ...(it.author ? { author: it.author } : {}),
        ...(typeof it.publishedAt === 'number' ? { publishedAt: it.publishedAt } : {}),
        ...(Array.isArray(it.images) && it.images.length ? { images: it.images.slice(0, 2) } : {}),
        ...(forum ? { dcardForum: forum } : {}),
        ...(it.dcardForumName ? { dcardForumName: it.dcardForumName } : {}),
        ...(typeof it.dcardLikeCount === 'number' ? { dcardLikeCount: it.dcardLikeCount } : {}),
        ...(typeof it.dcardCommentCount === 'number' ? { dcardCommentCount: it.dcardCommentCount } : {}),
        ...(typeof it.dcardCollectionCount === 'number' ? { dcardCollectionCount: it.dcardCollectionCount } : {}),
        ...(typeof it.dcardImpressions === 'number' ? { dcardImpressions: it.dcardImpressions } : {}),
        ...(it.dcardImpressionLabel ? { dcardImpressionLabel: it.dcardImpressionLabel } : {}),
        ...(it.dcardAuthorGender ? { dcardAuthorGender: it.dcardAuthorGender } : {}),
        ...(it.dcardAuthorAvatar ? { dcardAuthorAvatar: it.dcardAuthorAvatar } : {}),
        ...(Array.isArray(it.dcardTopics) && it.dcardTopics.length ? { dcardTopics: it.dcardTopics } : {}),
      });
    }
    return out;
  };

  const task = (async () => {
    interactiveTaskEpoch++;
    await cancelHotPostsPrefetch();
    return enqueueDcardTask(async () => {
      await discardPendingPhase2TempTab();
      const { stats, dcardConfig } = await getConfig();
      const topicLogTarget = `#${topic}`;
      const topicRlUntil = getDcardRateLimitedUntil(stats);
      if (topicRlUntil) {
        return {
          ok: false,
          inCooldown: true,
          rateLimited: true,
          rateLimitedUntil: topicRlUntil,
          error: 'Dcard rate-limited requests (429) — topic loading is paused temporarily.',
        };
      }

      // 1. Fast path: reuse an open Dcard tab via passive cache / paced API.
      const openTab = await findReusableDcardTab(null, { preferUnfocused: true });
      if (openTab && typeof openTab.id === 'number') {
        const res = await sendTabMessageWithRetry(
          openTab.id,
          { type: 'NOTES_DCARD_FETCH_TOPIC', topic, limit, allowDomFallback: false },
          2,
        );
        const blockedRes = await handleDcardVerifyOrBlockResult(res, {
          vaultId: reqVaultId || dcardConfig.vaultId,
          kind: 'topic',
          target: topicLogTarget,
          defaultSource: 'api',
          rateLimitMessage: 'Dcard rate-limited requests (429) — topic loading paused for 45 minutes.',
        });
        if (blockedRes) return blockedRes;
        if (res?.ok && Array.isArray(res.items)) {
          await recordDcardVerification(false);
          const deduped = dedupePreviews(res.items);
          void appendDcardFetchLog({
            vaultId: reqVaultId || dcardConfig.vaultId,
            kind: 'topic',
            target: topicLogTarget,
            source: res.source || 'api',
            status: 'ok',
            count: deduped.length,
          });
          return { ok: true, topic, source: res.source || 'api', items: deduped };
        }
      }

      // 2. Fallback: only when no Dcard tab was open (never after 429/403).
      let tempTabId = null;
      try {
        tempTabId = await createWarmDcardTab(DCARD_HOME_URL);
        if (tempTabId === null) {
          void appendDcardFetchLog({
            vaultId: reqVaultId || dcardConfig.vaultId,
            kind: 'topic',
            target: topicLogTarget,
            source: 'api',
            status: 'error',
            message: 'Could not open background tab for Dcard topic.',
          });
          return { ok: false, error: 'Could not open background tab for Dcard topic.' };
        }
        let res = null;
        if (!openTab) {
          res = await sendTabMessageWithRetry(
            tempTabId,
            { type: 'NOTES_DCARD_FETCH_TOPIC', topic, limit, allowDomFallback: false },
            2,
          );
          const blockedRes = await handleDcardVerifyOrBlockResult(res, {
            vaultId: reqVaultId || dcardConfig.vaultId,
            kind: 'topic',
            target: topicLogTarget,
            defaultSource: 'api',
            rateLimitMessage: 'Dcard rate-limited requests (429) — topic loading paused for 45 minutes.',
          });
          if (blockedRes) return blockedRes;
        }
        if (!res?.ok || !Array.isArray(res.items)) {
          await sleep(600);
          const targetUrl = `https://www.dcard.tw/topics/${encodeURIComponent(topic)}`;
          const loaded = await navigateTempTab(tempTabId, targetUrl);
          if (!loaded) {
            void appendDcardFetchLog({
              vaultId: reqVaultId || dcardConfig.vaultId,
              kind: 'topic',
              target: topicLogTarget,
              source: 'dom',
              status: 'error',
              message: 'Background Dcard topic tab timed out or closed before finishing.',
            });
            return { ok: false, error: 'Background Dcard topic tab timed out or closed before finishing.' };
          }
          await sleep(600);
          res = await sendTabMessageWithRetry(
            tempTabId,
            { type: 'NOTES_DCARD_FETCH_TOPIC', topic, limit, allowDomFallback: true },
            3,
          );
          const blockedRes = await handleDcardVerifyOrBlockResult(res, {
            vaultId: reqVaultId || dcardConfig.vaultId,
            kind: 'topic',
            target: topicLogTarget,
            defaultSource: 'dom',
            rateLimitMessage: 'Dcard rate-limited requests (429) — topic loading paused for 45 minutes.',
          });
          if (blockedRes) return blockedRes;
        }
        if (!res?.ok || !Array.isArray(res.items)) {
          const errMsg = res?.error || 'Could not load Dcard topic posts.';
          void appendDcardFetchLog({
            vaultId: reqVaultId || dcardConfig.vaultId,
            kind: 'topic',
            target: topicLogTarget,
            source: res?.source || 'dom',
            status: 'error',
            message: errMsg,
          });
          return { ok: false, error: errMsg };
        }
        await recordDcardVerification(false);
        const deduped = dedupePreviews(res.items);
        void appendDcardFetchLog({
          vaultId: reqVaultId || dcardConfig.vaultId,
          kind: 'topic',
          target: topicLogTarget,
          source: res.source || 'dom',
          status: 'ok',
          count: deduped.length,
        });
        return { ok: true, topic, source: res.source || 'dom', items: deduped };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : 'Topic fetch failed.' };
      } finally {
        await closeWarmDcardTab(tempTabId);
      }
    });
  })().finally(() => {
    inFlightTopicFetches.delete(dedupeKey);
  });

  inFlightTopicFetches.set(dedupeKey, task);
  return task;
}

async function fetchDcardSubcommentsBackground(opts = {}) {
  const target = parseDcardPostTarget(opts);
  const floor = Math.floor(Number(opts.floor) || 0);
  const limit = Math.max(5, Math.min(30, Number(opts.limit) || 30));
  const rawCommentId = typeof opts.commentId === 'string' ? opts.commentId.trim() : '';
  const commentId = /^[a-zA-Z0-9_-]{1,64}$/.test(rawCommentId) ? rawCommentId : '';
  if (!target || floor < 1 || floor > 100_000) {
    return { ok: false, error: 'Invalid Dcard post or comment floor.' };
  }
  const reqVaultId = typeof opts.vaultId === 'string' ? opts.vaultId.trim() : '';
  const dedupeKey = `${reqVaultId}|${target.postId}|${floor}`;
  const existing = inFlightSubcommentFetches.get(dedupeKey);
  if (existing) return existing;

  const task = (async () => {
    interactiveTaskEpoch++;
    await cancelHotPostsPrefetch();
    return enqueueDcardTask(async () => {
      await discardPendingPhase2TempTab();
      const { stats, dcardConfig } = await getConfig();
      const subRlUntil = getDcardRateLimitedUntil(stats);
      if (subRlUntil) {
        return {
          ok: false,
          inCooldown: true,
          rateLimited: true,
          rateLimitedUntil: subRlUntil,
          error: 'Dcard rate-limited requests (429) — loading replies is paused temporarily.',
        };
      }
      const subLogTarget = `Post #${target.postId} B${floor} replies`;
      const openTab = await findReusableDcardTab({ postId: target.postId }, { preferUnfocused: true });
      if (openTab && typeof openTab.id === 'number') {
        const res = await sendTabMessageWithRetry(
          openTab.id,
          {
            type: 'NOTES_DCARD_FETCH_SUBCOMMENTS',
            postId: target.postId,
            floor,
            commentId,
            limit,
          },
          2,
        );
        const blockedRes = await handleDcardVerifyOrBlockResult(res, {
          vaultId: reqVaultId || dcardConfig.vaultId,
          kind: 'comments',
          target: subLogTarget,
          defaultSource: 'api',
        });
        if (blockedRes) return blockedRes;
        if (res?.ok && Array.isArray(res.subComments)) {
          await recordDcardVerification(false);
          void appendDcardFetchLog({
            vaultId: reqVaultId || dcardConfig.vaultId,
            kind: 'comments',
            target: subLogTarget,
            source: 'api',
            status: 'ok',
            count: res.subComments.length,
          });
          return {
            ok: true,
            floor,
            commentId: res.commentId || commentId || undefined,
            subComments: res.subComments,
          };
        }
        if (res?.notFound || res?.error) {
          const errMsg = res.error || 'Could not load replies from Dcard.';
          void appendDcardFetchLog({
            vaultId: reqVaultId || dcardConfig.vaultId,
            kind: 'comments',
            target: subLogTarget,
            source: 'api',
            status: 'error',
            message: errMsg,
          });
          return { ok: false, error: errMsg };
        }
      }

      // Only when no Dcard tab is open: open ONE quiet warm tab at `/f` and make the gentle same-origin call.
      let tempTabId = null;
      try {
        tempTabId = await createWarmDcardTab(DCARD_HOME_URL);
        if (tempTabId === null) {
          void appendDcardFetchLog({
            vaultId: reqVaultId || dcardConfig.vaultId,
            kind: 'comments',
            target: subLogTarget,
            source: 'api',
            status: 'error',
            message: 'Could not open background tab to load Dcard replies.',
          });
          return { ok: false, error: 'Could not open background tab to load Dcard replies.' };
        }
        const res = await sendTabMessageWithRetry(
          tempTabId,
          {
            type: 'NOTES_DCARD_FETCH_SUBCOMMENTS',
            postId: target.postId,
            floor,
            commentId,
            limit,
          },
          2,
        );
        const blockedRes = await handleDcardVerifyOrBlockResult(res, {
          vaultId: reqVaultId || dcardConfig.vaultId,
          kind: 'comments',
          target: subLogTarget,
          defaultSource: 'api',
        });
        if (blockedRes) return blockedRes;
        if (!res?.ok || !Array.isArray(res.subComments)) {
          const errMsg = res?.error || 'Could not load replies from Dcard.';
          void appendDcardFetchLog({
            vaultId: reqVaultId || dcardConfig.vaultId,
            kind: 'comments',
            target: subLogTarget,
            source: 'api',
            status: 'error',
            message: errMsg,
          });
          return { ok: false, error: errMsg };
        }
        await recordDcardVerification(false);
        void appendDcardFetchLog({
          vaultId: reqVaultId || dcardConfig.vaultId,
          kind: 'comments',
          target: subLogTarget,
          source: 'api',
          status: 'ok',
          count: res.subComments.length,
        });
        return {
          ok: true,
          floor,
          commentId: res.commentId || commentId || undefined,
          subComments: res.subComments,
        };
      } finally {
        await closeWarmDcardTab(tempTabId);
      }
    });
  })().finally(() => {
    inFlightSubcommentFetches.delete(dedupeKey);
  });

  inFlightSubcommentFetches.set(dedupeKey, task);
  return task;
}

async function syncDcardAlarm(minutes) {
  try {
    await chrome.alarms.clear(DCARD_ALARM_NAME);
    const num = Number(minutes) || 0;
    if (num >= 15 && num <= 360) {
      await chrome.alarms.create(DCARD_ALARM_NAME, { periodInMinutes: num });
    }
  } catch {
    // Ignore alarm errors in restricted environments.
  }
}

async function syncCustomBridgeContentScript() {
  if (!chrome?.scripting?.registerContentScripts) return;
  try {
    const { pushUrl, dcardConfig } = await getConfig();
    const candidates = [pushUrl, dcardConfig.pushUrl]
      .map((u) => parseAllowedPushUrl(u))
      .filter((u) => u && !TRUSTED_WEB_ORIGINS.has(u.origin))
      .map((u) => `${u.origin}/*`);
    const uniquePatterns = [...new Set(candidates)];
    const grantedPatterns = [];
    for (const pat of uniquePatterns) {
      const ok = await chrome.permissions?.contains({ origins: [pat] }).catch(() => false);
      if (ok) grantedPatterns.push(pat);
    }
    await chrome.scripting.unregisterContentScripts({ ids: [CUSTOM_BRIDGE_SCRIPT_ID] }).catch(() => undefined);
    if (grantedPatterns.length > 0) {
      await chrome.scripting.registerContentScripts([
        {
          id: CUSTOM_BRIDGE_SCRIPT_ID,
          matches: grantedPatterns,
          js: ['notes-bridge.js'],
          runAt: 'document_idle',
        },
      ]);
    }
  } catch {
    // Ignore dynamic script registration errors.
  }
}

async function isTrustedBridgeOrigin(senderOrigin) {
  if (!senderOrigin || typeof senderOrigin !== 'string') return false;
  if (TRUSTED_WEB_ORIGINS.has(senderOrigin)) return true;
  const { pushUrl, dcardConfig } = await getConfig();
  const allowedPush = parseAllowedPushUrl(pushUrl);
  const allowedDcard = parseAllowedPushUrl(dcardConfig.pushUrl);
  return (!!allowedPush && allowedPush.origin === senderOrigin) || (!!allowedDcard && allowedDcard.origin === senderOrigin);
}

const ALLOWED_SHORT_MEDIA_HOSTS = new Map([
  ['myppt.cc', 'myppt.cc'],
  ['www.myppt.cc', 'myppt.cc'],
  ['lurl.cc', 'lurl.cc'],
  ['www.lurl.cc', 'lurl.cc'],
  ['ppt.cc', 'ppt.cc'],
  ['www.ppt.cc', 'ppt.cc'],
  ['meee.com.tw', 'meee.com.tw'],
  ['www.meee.com.tw', 'meee.com.tw'],
  ['duk.tw', 'duk.tw'],
  ['www.duk.tw', 'duk.tw'],
  ['risu.io', 'risu.io'],
  ['www.risu.io', 'risu.io'],
  ['drrop.cc', 'drrop.cc'],
  ['www.drrop.cc', 'drrop.cc'],
  ['oktw.cc', 'oktw.cc'],
  ['www.oktw.cc', 'oktw.cc'],
  ['liurl.cc', 'liurl.cc'],
  ['www.liurl.cc', 'liurl.cc'],
  ['urlo.cc', 'urlo.cc'],
  ['www.urlo.cc', 'urlo.cc'],
]);
const SHORT_MEDIA_CODE_RE = /^[A-Za-z0-9_-]{3,40}$/;

const MEEE_SUBPATH_PREFIXES = new Set(['a', 'v', 'album', 's', 'p']);
// Intentionally excludes `'d'` (`drrop.cc/d/<token>` is the uploader's delete link).
const DRROP_SUBPATH_PREFIXES = new Set(['v', 'l', 'f', 'i', 'p', 's', 'a']);
const SHORT_MEDIA_RESERVED_PATHS = new Set([
  'about', 'abuse', 'account', 'admin', 'api', 'contact', 'dashboard', 'del', 'delete', 'destroy',
  'dmca', 'edit', 'faq', 'help', 'img', 'index', 'index.php',
  'login', 'logout', 'manage', 'member', 'policy', 'privacy', 'profile', 'register', 'remove',
  'report', 'revoke', 'robots.txt', 'service', 'settings', 'signin', 'signup', 'terms', 'tos', 'upload', 'video',
]);
const SHORT_MEDIA_RASTER_EXT_RE = /\.(?:jpe?g|png|webp|gif|avif|bmp|heic|heif)$/i;
const SHORT_MEDIA_DESTRUCTIVE_PATH_RE =
  /(?:^|\/)(?:d|del|delete|remove|destroy|revoke|manage|admin|edit|report|abuse|logout)(?:\/|$)/i;
const SHORT_MEDIA_DESTRUCTIVE_QUERY_RE =
  /(?:^|[?&])(?:action|mode|op|cmd)=(?:d|del|delete|remove|destroy|revoke|manage|admin|edit)\b|(?:^|[?&])(?:delete|del|remove|destroy|revoke|manage)=/i;

function isDestructiveShortMediaUrl(raw) {
  if (typeof raw !== 'string') return false;
  let u;
  try {
    u = new URL(raw.trim());
  } catch {
    return false;
  }
  if (SHORT_MEDIA_DESTRUCTIVE_PATH_RE.test(u.pathname)) return true;
  try {
    const decoded = decodeURIComponent(u.pathname);
    if (decoded !== u.pathname && SHORT_MEDIA_DESTRUCTIVE_PATH_RE.test(decoded)) return true;
  } catch {
    // ignore malformed percent-encoding
  }
  return SHORT_MEDIA_DESTRUCTIVE_QUERY_RE.test(u.search);
}

function parseAllowedShortMediaUrl(raw) {
  if (typeof raw !== 'string') return null;
  let u;
  try {
    u = new URL(raw.trim());
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' || u.username || u.password) return null;
  if (u.port) return null;
  if (isDestructiveShortMediaUrl(raw)) return null;
  const host = ALLOWED_SHORT_MEDIA_HOSTS.get(u.hostname.toLowerCase());
  if (!host) return null;
  const segs = u.pathname.split('/').filter(Boolean);
  if (host === 'meee.com.tw') {
    const prefix = (segs[0] || '').toLowerCase();
    const code = segs[1] || '';
    if (
      segs.length !== 2 ||
      !MEEE_SUBPATH_PREFIXES.has(prefix) ||
      SHORT_MEDIA_RASTER_EXT_RE.test(code) ||
      SHORT_MEDIA_RESERVED_PATHS.has(code.toLowerCase()) ||
      !SHORT_MEDIA_CODE_RE.test(code)
    ) {
      return null;
    }
    return { host, code, canonicalUrl: `https://${host}/${prefix}/${code}` };
  }
  if ((host === 'drrop.cc' || host === 'liurl.cc' || host === 'urlo.cc') && segs.length === 2) {
    const prefix = (segs[0] || '').toLowerCase();
    const code = segs[1] || '';
    if (
      !DRROP_SUBPATH_PREFIXES.has(prefix) ||
      SHORT_MEDIA_RASTER_EXT_RE.test(code) ||
      SHORT_MEDIA_RESERVED_PATHS.has(code.toLowerCase()) ||
      !SHORT_MEDIA_CODE_RE.test(code)
    ) {
      return null;
    }
    return { host, code, canonicalUrl: `https://${host}/${prefix}/${code}` };
  }
  const code = segs[0] || '';
  if (
    segs.length !== 1 ||
    SHORT_MEDIA_RASTER_EXT_RE.test(code) ||
    SHORT_MEDIA_RESERVED_PATHS.has(code.toLowerCase()) ||
    !SHORT_MEDIA_CODE_RE.test(code)
  ) {
    return null;
  }
  return { host, code, canonicalUrl: `https://${host}/${code}` };
}

function sanitizeShortMediaCandidates(rawList) {
  const out = [];
  if (!Array.isArray(rawList)) return out;
  for (const item of rawList) {
    if (typeof item !== 'string') continue;
    const clean = item.replace(/[\u0000-\u001f\u007f]/g, '').trim();
    if (!clean || clean.length > 32 || out.includes(clean)) continue;
    out.push(clean);
    if (out.length >= 4) break;
  }
  return out;
}

const SHORT_MEDIA_POPUP_GUARD_SCRIPT_ID = 'notes-short-media-popup-guard';
const SHORT_MEDIA_CLICK_BRIDGE_SCRIPT_ID = 'notes-short-media-click-bridge';
const SHORT_MEDIA_HOST_PATTERNS = [
  'https://myppt.cc/*',
  'https://www.myppt.cc/*',
  'https://lurl.cc/*',
  'https://www.lurl.cc/*',
  'https://ppt.cc/*',
  'https://www.ppt.cc/*',
  'https://meee.com.tw/*',
  'https://www.meee.com.tw/*',
  'https://duk.tw/*',
  'https://www.duk.tw/*',
  'https://risu.io/*',
  'https://www.risu.io/*',
  'https://drrop.cc/*',
  'https://www.drrop.cc/*',
  'https://oktw.cc/*',
  'https://www.oktw.cc/*',
  'https://liurl.cc/*',
  'https://www.liurl.cc/*',
  'https://urlo.cc/*',
  'https://www.urlo.cc/*',
];
const SHORT_MEDIA_ROOT_HOSTS = [
  'myppt.cc',
  'lurl.cc',
  'ppt.cc',
  'meee.com.tw',
  'duk.tw',
  'risu.io',
  'drrop.cc',
  'oktw.cc',
  'liurl.cc',
  'urlo.cc',
];
const SHORT_MEDIA_TRUSTED_CHILD_ROOTS = [
  'dcard.tw',
  'ptt.cc',
  'youtube.com',
  'youtu.be',
  'notes-app.yuncheng-dev.workers.dev',
];
const SHORT_MEDIA_DIRECT_MEDIA_PATH_RE =
  /\.(?:mp4|webm|m3u8|mov|m4v|mp3|m4a|ogg|wav|jpe?g|png|webp|gif|avif|bmp|heic|heif)$/i;
const SHORT_MEDIA_DEFERRED_URL_RE = /^(?:about:(?:blank|srcdoc)(?:[?#]|$)|blob:)/i;
const SHORT_MEDIA_SPAWN_TTL_MS = 12_000;
const SHORT_MEDIA_TRUSTED_CLICK_TTL_MS = 5_000;
const SHORT_MEDIA_MAX_TRACKED_TABS = 64;

const activeBridgeShortMediaTabs = new Set();
const pendingBridgeShortMediaUrls = new Map();
const shortMediaWatcherInFlight = new Set();
const shortMediaOpenTabs = new Map();
const shortMediaSpawnedTabs = new Map();
const pendingShortMediaCreated = new Map();
const shortMediaFollowUpTimers = new Map();
const trustedShortMediaChildClicks = new Map();
let shortMediaGuardSyncQueue = Promise.resolve();

/** Builds default Taiwan (Asia/Taipei, UTC+8) 4-digit `MMDD` date password candidates: `[today, yesterday]`. */
export function buildTaipeiDateCandidates(nowMs = Date.now()) {
  const safeNow = typeof nowMs === 'number' && Number.isFinite(nowMs) && nowMs > 0 ? nowMs : Date.now();
  const fmt = (ms) => {
    const taipei = new Date(ms + 8 * 60 * 60 * 1000);
    if (!Number.isFinite(taipei.getTime())) return null;
    return `${String(taipei.getUTCMonth() + 1).padStart(2, '0')}${String(taipei.getUTCDate()).padStart(2, '0')}`;
  };
  const out = [];
  for (const cand of [fmt(safeNow), fmt(safeNow - 24 * 60 * 60 * 1000)]) {
    if (cand && !out.includes(cand)) out.push(cand);
  }
  return out;
}

function isShortMediaHostTabUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
  let u;
  try {
    u = new URL(rawUrl.trim());
  } catch {
    return null;
  }
  if (u.protocol !== 'https:') return null;
  const h = u.hostname.toLowerCase().replace(/\.+$/, '');
  for (const root of SHORT_MEDIA_ROOT_HOSTS) {
    if (h === root || h.endsWith(`.${root}`)) return root;
  }
  return null;
}

/**
 * Returns true when a newly opened child tab spawned from an allowlisted short-media page is legitimate
 * (same/allowlisted short-media family, direct HTTPS media file, browser internal/newtab page, or trusted site),
 * and false when it looks like an off-origin ad/popunder tab (or destructive short-media link / HTTP downgrade).
 */
export function isAllowedShortMediaChildUrl(rawUrl, openerHost = '', extraTrustedOrigin = '') {
  if (typeof rawUrl !== 'string') return false;
  const trimmed = rawUrl.trim();
  if (!trimmed) return true;
  if (SHORT_MEDIA_DEFERRED_URL_RE.test(trimmed)) return false;
  if (/^(?:chrome|chrome-extension|edge|brave|vivaldi|opera|about):/i.test(trimmed)) {
    return true;
  }
  let u;
  try {
    u = new URL(trimmed);
  } catch {
    return false;
  }
  const h = u.hostname.toLowerCase().replace(/\.+$/, '');
  const isLocal = h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]';
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && isLocal)) return false;
  if (isShortMediaHostTabUrl(trimmed) && isDestructiveShortMediaUrl(trimmed)) return false;
  if (isLocal) return true;
  if (extraTrustedOrigin && u.origin === extraTrustedOrigin) return true;
  if (openerHost && (h === openerHost || h.endsWith(`.${openerHost}`))) return true;
  if (SHORT_MEDIA_ROOT_HOSTS.some((root) => h === root || h.endsWith(`.${root}`))) return true;
  if (SHORT_MEDIA_TRUSTED_CHILD_ROOTS.some((root) => h === root || h.endsWith(`.${root}`))) return true;
  if (u.protocol === 'https:' && SHORT_MEDIA_DIRECT_MEDIA_PATH_RE.test(u.pathname)) return true;
  return false;
}

/** Records a short-lived one-time allowance for a real user-trusted click on a visible `<a target="_blank">` link. */
export function recordTrustedShortMediaChildClick(openerTabId, rawUrl) {
  if (typeof openerTabId !== 'number' || typeof rawUrl !== 'string') return false;
  let u;
  try {
    u = new URL(rawUrl.trim());
  } catch {
    return false;
  }
  if (u.protocol !== 'https:') return false;
  if (isShortMediaHostTabUrl(u.href) && isDestructiveShortMediaUrl(u.href)) return false;
  const now = Date.now();
  for (const [k, exp] of trustedShortMediaChildClicks) {
    if (exp <= now) trustedShortMediaChildClicks.delete(k);
  }
  const key = `${openerTabId}|${u.href}`;
  if (trustedShortMediaChildClicks.size >= SHORT_MEDIA_MAX_TRACKED_TABS) {
    const oldest = trustedShortMediaChildClicks.keys().next().value;
    if (oldest !== undefined) trustedShortMediaChildClicks.delete(oldest);
  }
  trustedShortMediaChildClicks.set(key, now + SHORT_MEDIA_TRUSTED_CLICK_TTL_MS);
  return true;
}

function consumeTrustedShortMediaChildClick(openerTabId, rawUrl) {
  if (typeof openerTabId !== 'number' || typeof rawUrl !== 'string') return false;
  let u;
  try {
    u = new URL(rawUrl.trim());
  } catch {
    return false;
  }
  const now = Date.now();
  const exactKey = `${openerTabId}|${u.href}`;
  const exactExp = trustedShortMediaChildClicks.get(exactKey);
  if (exactExp && exactExp > now) {
    trustedShortMediaChildClicks.delete(exactKey);
    return true;
  }
  // Also allow same-origin redirect of the clicked URL (e.g. tracking strip or trailing slash).
  const prefix = `${openerTabId}|${u.origin}`;
  for (const [k, exp] of trustedShortMediaChildClicks) {
    if (exp <= now) {
      trustedShortMediaChildClicks.delete(k);
      continue;
    }
    if (k.startsWith(prefix)) {
      trustedShortMediaChildClicks.delete(k);
      return true;
    }
  }
  return false;
}

function clearShortMediaFollowUpTimer(tabId) {
  const timer = shortMediaFollowUpTimers.get(tabId);
  if (timer !== undefined) {
    clearTimeout(timer);
    shortMediaFollowUpTimers.delete(tabId);
  }
}

async function getShortMediaPrefs() {
  try {
    const data = await chrome.storage.local.get(['shortMediaAutoUnlock', 'shortMediaBlockAdPopups', 'pushUrl', 'dcardConfig']);
    const allowedPush = parseAllowedPushUrl(data.dcardConfig?.pushUrl || data.pushUrl);
    return {
      autoUnlock: data.shortMediaAutoUnlock !== false,
      blockAdPopups: data.shortMediaBlockAdPopups !== false,
      extraTrustedOrigin: allowedPush ? allowedPush.origin : '',
    };
  } catch {
    return { autoUnlock: true, blockAdPopups: true, extraTrustedOrigin: '' };
  }
}

function recordBlockedShortMediaPopup() {
  statsQueue = statsQueue
    .then(async () => {
      const data = await chrome.storage.local.get(['stats']);
      const stats = { ...(data.stats || {}) };
      stats.shortMediaPopupsBlocked = (Number(stats.shortMediaPopupsBlocked) || 0) + 1;
      await chrome.storage.local.set({ stats });
    })
    .catch(() => undefined);
  return statsQueue;
}

/** Serialized registration/unregistration of MAIN-world popup guard + ISOLATED-world trusted-click bridge. */
export function syncShortMediaPopupGuardScript() {
  const task = shortMediaGuardSyncQueue.then(async () => {
    if (!chrome.scripting?.registerContentScripts) return false;
    const prefs = await getShortMediaPrefs();
    try {
      await chrome.scripting.unregisterContentScripts({
        ids: [SHORT_MEDIA_POPUP_GUARD_SCRIPT_ID, SHORT_MEDIA_CLICK_BRIDGE_SCRIPT_ID],
      });
    } catch {
      // Not registered yet.
    }
    if (!prefs.blockAdPopups) return false;
    try {
      await chrome.scripting.registerContentScripts([
        {
          id: SHORT_MEDIA_POPUP_GUARD_SCRIPT_ID,
          matches: SHORT_MEDIA_HOST_PATTERNS,
          js: ['short-media-popup-guard.js'],
          runAt: 'document_start',
          world: 'MAIN',
        },
        {
          id: SHORT_MEDIA_CLICK_BRIDGE_SCRIPT_ID,
          matches: SHORT_MEDIA_HOST_PATTERNS,
          js: ['short-media-click-bridge.js'],
          runAt: 'document_start',
          world: 'ISOLATED',
        },
      ]);
      return true;
    } catch {
      return false;
    }
  });
  shortMediaGuardSyncQueue = task.catch(() => undefined);
  return task;
}

async function injectShortMediaPopupGuardNow(tabId) {
  if (typeof tabId !== 'number' || !chrome.scripting?.executeScript) return;
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['short-media-popup-guard.js'],
      world: 'MAIN',
    });
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['short-media-click-bridge.js'],
      world: 'ISOLATED',
    });
  } catch {
    // Ignore restricted/closed tabs.
  }
}

function rememberShortMediaOpenTab(tabId, host, canonicalUrl) {
  if (shortMediaOpenTabs.has(tabId)) shortMediaOpenTabs.delete(tabId);
  else if (shortMediaOpenTabs.size >= SHORT_MEDIA_MAX_TRACKED_TABS) {
    const oldest = shortMediaOpenTabs.keys().next().value;
    if (oldest !== undefined) shortMediaOpenTabs.delete(oldest);
  }
  shortMediaOpenTabs.set(tabId, { host, canonicalUrl, updatedAt: Date.now() });
}

function rememberShortMediaSpawnedTab(tabId, openerTabId, openerHost) {
  if (shortMediaSpawnedTabs.has(tabId)) shortMediaSpawnedTabs.delete(tabId);
  else if (shortMediaSpawnedTabs.size >= SHORT_MEDIA_MAX_TRACKED_TABS) {
    const oldest = shortMediaSpawnedTabs.keys().next().value;
    if (oldest !== undefined) shortMediaSpawnedTabs.delete(oldest);
  }
  shortMediaSpawnedTabs.set(tabId, { openerTabId, openerHost, createdAt: Date.now() });
}

async function evaluateSpawnedShortMediaTab(tabId, candidateUrl, extraTrustedOrigin = '') {
  const entry = shortMediaSpawnedTabs.get(tabId);
  if (!entry) return false;
  if (Date.now() - entry.createdAt > SHORT_MEDIA_SPAWN_TTL_MS) {
    shortMediaSpawnedTabs.delete(tabId);
    return false;
  }
  const urlStr = typeof candidateUrl === 'string' ? candidateUrl.trim() : '';
  // Keep tracking across blank/srcdoc/blob: trampolines until the real destination URL appears.
  if (!urlStr || SHORT_MEDIA_DEFERRED_URL_RE.test(urlStr)) {
    return false;
  }
  shortMediaSpawnedTabs.delete(tabId);
  if (isAllowedShortMediaChildUrl(urlStr, entry.openerHost, extraTrustedOrigin)) {
    return false;
  }
  if (consumeTrustedShortMediaChildClick(entry.openerTabId, urlStr)) {
    return false;
  }
  try {
    await chrome.tabs.remove(tabId);
    if (typeof entry.openerTabId === 'number') {
      await chrome.tabs.update(entry.openerTabId, { active: true }).catch(() => undefined);
    }
    await recordBlockedShortMediaPopup();
    return true;
  } catch {
    return false;
  }
}

async function runShortMediaAutoUnlockOnTab(tabId, parsed, fallbackCandidates, opts = {}) {
  if (typeof tabId !== 'number' || !parsed || !chrome.scripting?.executeScript) {
    return { done: true };
  }
  try {
    const liveTab = await chrome.tabs.get(tabId);
    if (isDestructiveShortMediaUrl(liveTab?.url)) return { done: true };
    const currentParsed = parseAllowedShortMediaUrl(liveTab?.url);
    if (!currentParsed || currentParsed.canonicalUrl !== parsed.canonicalUrl) return { done: true };
    if (opts.injectAdGuard !== false) {
      await injectShortMediaPopupGuardNow(tabId);
    }
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      args: [parsed.code, parsed.canonicalUrl, fallbackCandidates],
      func: (code, canonicalUrl, fallbackCands) => {
        const isVisibleEl = (el) => {
          if (!el || el.hidden) return false;
          const cs = typeof getComputedStyle === 'function' ? getComputedStyle(el) : null;
          if (cs && (cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0')) return false;
          return el.offsetParent !== null || (cs && cs.position === 'fixed');
        };
        const title = (document.title || '').trim();
        if (
          document.querySelector(
            '#challenge-running, #challenge-stage, #cf-challenge-running, #cf-wrapper, #challenge-form, .cf-turnstile, .g-recaptcha, .h-captcha',
          ) ||
          /^(?:Just a moment|Attention Required|One more step|請稍候|请稍候|確認您是人類)/i.test(title)
        ) {
          return { done: true, reason: 'challenge' };
        }
        const visibleBodyText = (document.body?.innerText || '').slice(0, 6000);
        if (
          /(?:嘗試次數過多|請勿頻繁|請求過於頻繁|too\s+many\s+(?:attempts|requests)|rate\s*limit)/i.test(
            visibleBodyText,
          )
        ) {
          return { done: true, reason: 'rate_limited' };
        }

        // Dismiss any visible 18+ age-confirmation modal BEFORE checking for the password input
        // (capped at 2 clicks per canonical URL in sessionStorage to prevent reload loops).
        try {
          document.cookie = 'over18_years=true; path=/; SameSite=Lax';
          document.cookie = 'age_sync=true; path=/; SameSite=Lax';
          document.cookie = 'over18=1; path=/; SameSite=Lax';
          document.cookie = 'is_over18=1; path=/; SameSite=Lax';
        } catch {
          // ignore
        }
        const ageModal = document.querySelector('#Modal_over18years, [id*="over18" i], [class*="over18" i]');
        let clickedAgeGate = false;
        if (ageModal && isVisibleEl(ageModal)) {
          const ageKey = `__notes_sm_age_${canonicalUrl}`;
          let ageClicks = 0;
          try {
            ageClicks = Number(sessionStorage.getItem(ageKey) || '0') || 0;
          } catch {
            // ignore
          }
          if (ageClicks < 2) {
            const negativeRe =
              /(?:未滿|不滿|未年滿|不同意|拒絕|離開|取消|否|\bunder\s*18\b|\bno\b|\bcancel\b|\bleave\b|\bexit\b)/i;
            const positiveRe = /(?:滿\s*18|年滿|已滿|over\s*18|\byes\b|confirm|進入|確認|同意)/i;
            const confirmBtn = [...ageModal.querySelectorAll('button, a, input[type="button"], input[type="submit"]')].find((el) => {
              if (!isVisibleEl(el)) return false;
              const label = (el.textContent || el.value || '').trim();
              if (!label || negativeRe.test(label) || !positiveRe.test(label)) return false;
              if (el.tagName === 'A') {
                const href = (el.getAttribute('href') || '').trim();
                if (href && !href.startsWith('#')) {
                  try {
                    const resolved = new URL(href, location.href);
                    if (resolved.protocol !== 'https:' || resolved.origin !== location.origin) return false;
                    if (
                      /(?:^|\/)(?:d|del|delete|remove|destroy|revoke|manage|admin|edit|report|abuse|logout)(?:\/|$)/i.test(resolved.pathname) ||
                      /(?:^|[?&])(?:action|mode|op|cmd)=(?:d|del|delete|remove|destroy|revoke|manage|admin|edit)\b|(?:^|[?&])(?:delete|del|remove|destroy|revoke|manage)=/i.test(resolved.search)
                    ) {
                      return false;
                    }
                  } catch {
                    return false;
                  }
                }
              }
              return true;
            });
            if (confirmBtn) {
              try {
                sessionStorage.setItem(ageKey, String(ageClicks + 1));
              } catch {
                // ignore
              }
              confirmBtn.click();
              clickedAgeGate = true;
            }
          }
        }

        const isAccountOrDestructiveContainer = (container) => {
          if (!container) return false;
          const act = typeof container.getAttribute === 'function' ? (container.getAttribute('action') || '').trim() : '';
          if (
            /(?:^|\/)(?:d|del|delete|remove|destroy|revoke|manage|admin|edit|report|abuse|logout|login|signin|sign-in|register|signup|sign-up|auth)(?:\/|$)/i.test(act) ||
            /(?:^|[?&])(?:action|mode|op|cmd)=(?:d|del|delete|remove|destroy|revoke|manage|admin|edit)\b|(?:^|[?&])(?:delete|del|remove|destroy|revoke|manage)=/i.test(act)
          ) {
            return true;
          }
          for (const btn of container.querySelectorAll('button, input[type="submit"]')) {
            const label = `${btn.textContent || ''} ${btn.value || ''}`;
            if (/(?:delete|remove|destroy|revoke|刪除|移除)/i.test(label)) return true;
          }
          for (const inp of container.querySelectorAll('input')) {
            const t = (inp.getAttribute('type') || 'text').toLowerCase();
            if (t === 'email') return true;
            const hay = `${inp.name || ''} ${inp.id || ''} ${inp.placeholder || ''}`;
            if (/(?:delete|remove|destroy|revoke|刪除|移除)/i.test(hay)) return true;
            if (['hidden', 'submit', 'button', 'checkbox', 'radio', 'password'].includes(t)) continue;
            if (/(?:email|e-mail|username|user_name|userid|account|帳號|信箱)/i.test(hay)) return true;
          }
          return false;
        };

        const pwdCandidates = [
          document.querySelector('#pasahaicsword'),
          ...document.querySelectorAll('form input[type="password"]:not([disabled]):not([readonly])'),
          ...document.querySelectorAll(
            'form input[name*="pass" i]:not([type="hidden"]):not([disabled]):not([readonly]), form input[name*="pwd" i]:not([type="hidden"]):not([disabled]):not([readonly])',
          ),
          document.querySelector('input#password:not([disabled]):not([readonly])'),
          ...document.querySelectorAll('input[type="password"]:not([disabled]):not([readonly])'),
        ].filter(Boolean);
        const pwdInput = pwdCandidates.find((el) => {
          const idName = `${el.id || ''} ${el.name || ''} ${el.placeholder || ''}`;
          if (/myppt_fuck|honeypot|hp_field|bot_trap|delete|remove|destroy|revoke|刪除|移除/i.test(idName)) return false;
          const fm = typeof el.closest === 'function' ? el.closest('form') : null;
          if (fm) {
            if (!isVisibleEl(fm) || isAccountOrDestructiveContainer(fm)) return false;
          } else {
            const localBox =
              (typeof el.closest === 'function' && el.closest('[role="dialog"], .modal, section, main, article')) ||
              el.parentElement?.parentElement ||
              el.parentElement;
            if (localBox && isAccountOrDestructiveContainer(localBox)) return false;
          }
          return isVisibleEl(el);
        });
        if (!pwdInput) {
          if (clickedAgeGate) return { done: false, reason: 'age_gate_clicked' };
          if (
            /(?:連結已失效|連結已過期|連結已被?移除|檔案已過期|檔案不存在|檔案已被?移除|(?:檔案|連結|影片|圖片|內容)已被?刪除|找不到(?:檔案|頁面|連結)|連結不存在|超過觀看次數|已達(?:觀看|瀏覽|下載)上限|(?:觀看|瀏覽|下載)次數已達上限|view\s+limit\s+reached|link\s+(?:has\s+)?expired|file\s+(?:not\s+found|expired|deleted))/i.test(
              visibleBodyText,
            )
          ) {
            return { done: true, reason: 'expired' };
          }
          return { done: true, reason: 'no_password_input' };
        }

        const key = `__notes_sm_tried_${canonicalUrl}`;
        let tried = [];
        try {
          const raw = sessionStorage.getItem(key);
          if (raw) {
            const arr = JSON.parse(raw);
            if (Array.isArray(arr)) tried = arr.filter((x) => typeof x === 'string');
          }
        } catch {
          // ignore
        }
        // Never overwrite a password the user has already started typing.
        const currentVal = String(pwdInput.value || '').trim();
        if (currentVal && !tried.includes(currentVal)) {
          return { done: true, reason: 'user_typing' };
        }
        if (tried.length >= 3) return { done: true, reason: 'max_attempts' };

        // Build ordered candidates: `.login_span` upload date -> explicitly labeled upload date -> supplied MMDD hints -> non-expiry bare YYYY-MM-DD.
        const cands = [];
        const pushCand = (v) => {
          if (!v || cands.includes(v) || cands.length >= 4) return;
          cands.push(v);
        };
        const pushDateParts = (mRaw, dRaw) => {
          const mo = Number(mRaw);
          const da = Number(dRaw);
          if (Number.isInteger(mo) && Number.isInteger(da) && mo >= 1 && mo <= 12 && da >= 1 && da <= 31) {
            pushCand(`${String(mo).padStart(2, '0')}${String(da).padStart(2, '0')}`);
          }
        };
        for (const sp of document.querySelectorAll('.login_span')) {
          const txt = (sp.textContent || '').trim();
          const m = txt.match(/(?:20\d{2}[/-])?(\d{1,2})[/-](\d{1,2})/) || txt.match(/(\d{1,2})\s*月\s*(\d{1,2})\s*日/);
          if (m) pushDateParts(m[1], m[2]);
        }
        const labeledDate =
          visibleBodyText.match(
            /(?:上傳(?:時間|日期)?|發布(?:時間|日期)?|建立(?:時間|日期)?|upload(?:ed)?(?:\s+(?:date|time|at))?)[^0-9]{0,20}(?:20\d{2}[/-])?(\d{1,2})[/-](\d{1,2})/i,
          ) ||
          visibleBodyText.match(
            /(?:上傳(?:時間|日期)?|發布(?:時間|日期)?|建立(?:時間|日期)?)[^0-9]{0,20}(?:20\d{2}\s*年\s*)?(\d{1,2})\s*月\s*(\d{1,2})\s*日/i,
          );
        if (labeledDate) pushDateParts(labeledDate[1], labeledDate[2]);
        for (const c of fallbackCands) pushCand(c);
        const bareDateMatch = visibleBodyText.match(/\b20\d{2}[/-](\d{1,2})[/-](\d{1,2})(?:\s+\d{1,2}:\d{2})?/);
        if (bareDateMatch && typeof bareDateMatch.index === 'number') {
          const before = visibleBodyText.slice(Math.max(0, bareDateMatch.index - 20), bareDateMatch.index);
          if (!/(?:到期|過期|失效|保留至|有效期限|expir)/i.test(before)) {
            pushDateParts(bareDateMatch[1], bareDateMatch[2]);
          }
        }
        if (!cands.length) return { done: true, reason: 'no_candidates' };

        const nextPwd = cands.find((c) => !tried.includes(c));
        if (!nextPwd) return { done: true, reason: 'exhausted' };

        tried.push(nextPwd);
        try {
          sessionStorage.setItem(key, JSON.stringify(tried));
        } catch {
          // ignore
        }

        try {
          document.cookie = `psc_${code}=${encodeURIComponent(nextPwd)}; path=/; SameSite=Lax`;
          document.cookie = `lurl_${code}=${encodeURIComponent(nextPwd)}; path=/; SameSite=Lax`;
          document.cookie = `liurl_${code}=${encodeURIComponent(nextPwd)}; path=/; SameSite=Lax`;
        } catch {
          // ignore
        }

        pwdInput.focus?.();
        const nativeSetter =
          typeof HTMLInputElement === 'function'
            ? Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
            : null;
        if (nativeSetter) nativeSetter.call(pwdInput, nextPwd);
        else pwdInput.value = nextPwd;
        if (typeof Event === 'function' && typeof pwdInput.dispatchEvent === 'function') {
          pwdInput.dispatchEvent(new Event('input', { bubbles: true }));
          pwdInput.dispatchEvent(new Event('change', { bubbles: true }));
        }

        const BLOCKED_BTN_RE =
          /(?:delete|remove|destroy|revoke|login|signin|logout|register|report|abuse|upload|cancel|close|show|hide|刪除|移除|登入|註冊|檢舉|上傳|取消|離開|關閉|顯示|隱藏)/i;
        const POSITIVE_BTN_RE = /(?:submit|unlock|confirm|enter|open|ok|go|verify|送出|確認|解鎖|提交|進入|開啟|驗證)/i;
        const form = (typeof pwdInput.closest === 'function' && pwdInput.closest('form')) || document.querySelector('#form_paskznblsword');
        if (form && !isAccountOrDestructiveContainer(form)) {
          const explicitSubmit = [...form.querySelectorAll('button[type="submit"], input[type="submit"]')].find(
            (b) => isVisibleEl(b) && !BLOCKED_BTN_RE.test(`${b.textContent || ''} ${b.value || ''}`),
          );
          const implicitSubmit =
            explicitSubmit ||
            [...form.querySelectorAll('button:not([type])')].find(
              (b) => isVisibleEl(b) && !BLOCKED_BTN_RE.test(`${b.textContent || ''} ${b.value || ''}`),
            );
          if (implicitSubmit && typeof implicitSubmit.click === 'function') {
            implicitSubmit.click();
          } else if (typeof form.requestSubmit === 'function') {
            form.requestSubmit();
          } else if (typeof form.submit === 'function') {
            form.submit();
          }
        } else {
          const localBox =
            (typeof pwdInput.closest === 'function' && pwdInput.closest('[role="dialog"], .modal, section, main, article')) ||
            pwdInput.parentElement?.parentElement ||
            pwdInput.parentElement;
          const scopedBtns = localBox
            ? [...localBox.querySelectorAll('button[type="submit"], input[type="submit"], button')]
            : [];
          const btn =
            scopedBtns.find(
              (b) =>
                isVisibleEl(b) &&
                !BLOCKED_BTN_RE.test(`${b.textContent || ''} ${b.value || ''}`) &&
                ((b.getAttribute?.('type') || '').toLowerCase() === 'submit' ||
                  POSITIVE_BTN_RE.test(`${b.textContent || ''} ${b.value || ''}`)),
            ) || null;
          if (btn && typeof btn.click === 'function') btn.click();
          else if (typeof location?.reload === 'function') location.reload();
        }
        return { done: false, tried: nextPwd };
      },
    });
    return results?.[0]?.result || { done: true };
  } catch {
    return { done: true };
  }
}

/**
 * Handles `chrome.tabs.onCreated` for tabs spawned from an allowlisted short-media site,
 * closing off-origin ad/popunder tabs and refocusing the user's media tab.
 */
export function handleShortMediaTabCreated(tab) {
  const tabId = tab?.id;
  // Synchronously claim bridge-opened tabs before any await so the universal watcher never races with OPEN_SHORT_MEDIA_WITH_DATE.
  if (typeof tabId === 'number') {
    const initialParsed = parseAllowedShortMediaUrl(tab?.pendingUrl || tab?.url || '');
    if (initialParsed && (pendingBridgeShortMediaUrls.get(initialParsed.canonicalUrl) || 0) > 0) {
      activeBridgeShortMediaTabs.add(tabId);
    }
  }
  const openerTabId = tab?.openerTabId;
  if (typeof tabId !== 'number' || typeof openerTabId !== 'number') return Promise.resolve(false);

  const work = (async () => {
    const prefs = await getShortMediaPrefs();
    if (!prefs.blockAdPopups) return false;

    let openerHost = shortMediaOpenTabs.get(openerTabId)?.host || null;
    if (!openerHost && typeof chrome.tabs?.get === 'function') {
      try {
        const opener = await chrome.tabs.get(openerTabId);
        openerHost = isShortMediaHostTabUrl(opener?.url);
        if (openerHost) rememberShortMediaOpenTab(openerTabId, openerHost, opener?.url || '');
      } catch {
        openerHost = null;
      }
    }
    if (!openerHost) return false;

    rememberShortMediaSpawnedTab(tabId, openerTabId, openerHost);
    let candidateUrl = tab.pendingUrl || tab.url || '';
    // Re-read live child tab in case it already navigated while we awaited prefs / opener lookup.
    if (typeof chrome.tabs?.get === 'function') {
      try {
        const liveChild = await chrome.tabs.get(tabId);
        const liveUrl = liveChild?.pendingUrl || liveChild?.url || '';
        if (liveUrl) candidateUrl = liveUrl;
      } catch {
        // Tab may already be closed.
        shortMediaSpawnedTabs.delete(tabId);
        return false;
      }
    }
    if (candidateUrl) {
      return evaluateSpawnedShortMediaTab(tabId, candidateUrl, prefs.extraTrustedOrigin);
    }
    return false;
  })();

  pendingShortMediaCreated.set(tabId, work);
  work.finally(() => {
    if (pendingShortMediaCreated.get(tabId) === work) pendingShortMediaCreated.delete(tabId);
  });
  return work;
}

/**
 * Handles `chrome.tabs.onUpdated` across ALL browser tabs:
 * 1) Awaits any in-flight `onCreated` classification and closes ad/popunder child tabs spawned from allowlisted short-media tabs.
 * 2) Tracks open short-media tabs and injects the MAIN-world popup guard + ISOLATED-world click bridge.
 * 3) Automatically tries Taiwan MMDD date passwords on allowlisted short-media pages
 *    regardless of whether the user opened the link from Notes or any other app.
 */
export async function handleShortMediaTabUpdated(tabId, changeInfo, tab) {
  if (typeof tabId !== 'number') return { action: 'noop' };
  const pendingCreate = pendingShortMediaCreated.get(tabId);
  if (pendingCreate) {
    const alreadyClosed = await pendingCreate.catch(() => false);
    if (alreadyClosed) return { action: 'closed_ad_popup' };
  }

  const effectiveUrl = changeInfo?.url || tab?.url || tab?.pendingUrl || '';

  if (shortMediaSpawnedTabs.has(tabId) && effectiveUrl) {
    const prefs = await getShortMediaPrefs();
    if (prefs.blockAdPopups) {
      const closed = await evaluateSpawnedShortMediaTab(tabId, effectiveUrl, prefs.extraTrustedOrigin);
      if (closed) return { action: 'closed_ad_popup' };
    } else {
      shortMediaSpawnedTabs.delete(tabId);
    }
  }

  if (changeInfo?.url) {
    clearShortMediaFollowUpTimer(tabId);
  }

  const hostOnTab = isShortMediaHostTabUrl(effectiveUrl);
  if (hostOnTab) {
    rememberShortMediaOpenTab(tabId, hostOnTab, effectiveUrl);
  } else if (changeInfo?.url || (changeInfo?.status === 'complete' && tab?.url)) {
    shortMediaOpenTabs.delete(tabId);
  }

  if (!hostOnTab) return { action: 'noop' };

  const prefs = await getShortMediaPrefs();
  if (changeInfo?.status === 'loading' && prefs.blockAdPopups) {
    await injectShortMediaPopupGuardNow(tabId);
    return { action: 'guarded' };
  }

  if (changeInfo?.status !== 'complete') return { action: 'noop' };
  if (prefs.blockAdPopups) {
    await injectShortMediaPopupGuardNow(tabId);
  }
  if (!prefs.autoUnlock) return { action: 'unlock_disabled' };
  if (activeBridgeShortMediaTabs.has(tabId) || shortMediaWatcherInFlight.has(tabId)) {
    return { action: 'skipped_managed' };
  }

  const parsed = parseAllowedShortMediaUrl(effectiveUrl);
  if (!parsed) return { action: 'not_share_url' };

  clearShortMediaFollowUpTimer(tabId);
  shortMediaWatcherInFlight.add(tabId);
  try {
    const res = await runShortMediaAutoUnlockOnTab(tabId, parsed, buildTaipeiDateCandidates(), {
      injectAdGuard: prefs.blockAdPopups,
    });
    if (res?.reason === 'age_gate_clicked') {
      const timer = setTimeout(() => {
        shortMediaFollowUpTimers.delete(tabId);
        void (async () => {
          const latestPrefs = await getShortMediaPrefs();
          if (!latestPrefs.autoUnlock) return;
          if (activeBridgeShortMediaTabs.has(tabId) || shortMediaWatcherInFlight.has(tabId)) return;
          shortMediaWatcherInFlight.add(tabId);
          try {
            await runShortMediaAutoUnlockOnTab(tabId, parsed, buildTaipeiDateCandidates(), {
              injectAdGuard: latestPrefs.blockAdPopups,
            });
          } finally {
            shortMediaWatcherInFlight.delete(tabId);
          }
        })();
      }, 700);
      shortMediaFollowUpTimers.set(tabId, timer);
    }
    return { action: 'auto_unlock', result: res };
  } finally {
    shortMediaWatcherInFlight.delete(tabId);
  }
}

/**
 * Opens an allowlisted short-media share page in a new foreground tab and gently tries
 * date passwords (page upload date -> supplied `MMDD` candidates -> Taipei today/yesterday, max 3)
 * without ever touching honeypots, delete/manage forms, or Cloudflare/CAPTCHA pages.
 */
async function openShortMediaWithDateInNewTab(payload) {
  const parsed = parseAllowedShortMediaUrl(payload?.url);
  if (!parsed) return { ok: false, error: 'Unsupported short-media URL.' };
  const supplied = sanitizeShortMediaCandidates(payload?.passwords);
  const initialCandidates = sanitizeShortMediaCandidates([...supplied, ...buildTaipeiDateCandidates()]);
  const prefs = await getShortMediaPrefs();
  pendingBridgeShortMediaUrls.set(
    parsed.canonicalUrl,
    (pendingBridgeShortMediaUrls.get(parsed.canonicalUrl) || 0) + 1,
  );
  let tab;
  try {
    tab = await chrome.tabs.create({ url: parsed.canonicalUrl, active: true });
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Could not open new tab.' };
  } finally {
    const remaining = (pendingBridgeShortMediaUrls.get(parsed.canonicalUrl) || 1) - 1;
    if (remaining <= 0) pendingBridgeShortMediaUrls.delete(parsed.canonicalUrl);
    else pendingBridgeShortMediaUrls.set(parsed.canonicalUrl, remaining);
  }
  const tabId = tab?.id;
  if (typeof tabId !== 'number' || !chrome.scripting?.executeScript) {
    if (typeof tabId === 'number') activeBridgeShortMediaTabs.delete(tabId);
    return { ok: true, opened: true, autoFilled: false };
  }

  activeBridgeShortMediaTabs.add(tabId);
  rememberShortMediaOpenTab(tabId, parsed.host, parsed.canonicalUrl);

  let attempts = 0;
  let cleaned = false;
  let followTimer = null;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    activeBridgeShortMediaTabs.delete(tabId);
    if (followTimer !== null) {
      clearTimeout(followTimer);
      followTimer = null;
    }
    clearTimeout(stopTimer);
    chrome.tabs.onUpdated.removeListener(onUpdated);
    chrome.tabs.onRemoved.removeListener(onRemoved);
  };
  const onRemoved = (id) => {
    if (id === tabId) cleanup();
  };
  const runOnce = () => {
    if (cleaned || shortMediaWatcherInFlight.has(tabId)) return;
    shortMediaWatcherInFlight.add(tabId);
    void runShortMediaAutoUnlockOnTab(tabId, parsed, initialCandidates, {
      injectAdGuard: prefs.blockAdPopups,
    })
      .then((res) => {
        if (res?.done) cleanup();
        else if (res?.reason === 'age_gate_clicked' && !cleaned) {
          if (followTimer !== null) clearTimeout(followTimer);
          followTimer = setTimeout(() => {
            followTimer = null;
            runOnce();
          }, 700);
        }
      })
      .finally(() => {
        shortMediaWatcherInFlight.delete(tabId);
      });
  };
  const onUpdated = (id, changeInfo) => {
    const injecting = shortMediaWatcherInFlight.has(tabId);
    if (cleaned || id !== tabId || changeInfo.status !== 'complete' || injecting) return;
    attempts++;
    if (attempts > 4) {
      cleanup();
      return;
    }
    runOnce();
  };
  const stopTimer = setTimeout(cleanup, 25_000);
  chrome.tabs.onUpdated.addListener(onUpdated);
  chrome.tabs.onRemoved.addListener(onRemoved);
  // Handle tabs that already finished loading before the listener attached.
  if (typeof chrome.tabs?.get === 'function') {
    chrome.tabs.get(tabId, (live) => {
      if (!cleaned && attempts === 0 && !chrome.runtime?.lastError && live?.status === 'complete') {
        onUpdated(tabId, { status: 'complete' });
      }
    });
  }
  return { ok: true, opened: true, autoFilled: true };
}

export async function handleWebBridgeMessage(msg, sender) {
  // Only accept messages from top-level frames of trusted Notes app origins.
  if (typeof sender?.frameId === 'number' && sender.frameId !== 0) {
    return { ok: false, error: 'Bridge only accepts top-level frames.' };
  }
  const senderUrl = sender?.origin || sender?.url || sender?.tab?.url || '';
  let senderOrigin = '';
  try {
    senderOrigin = new URL(senderUrl).origin;
  } catch {
    return { ok: false, error: 'Invalid sender origin.' };
  }
  if (!(await isTrustedBridgeOrigin(senderOrigin))) {
    return { ok: false, error: 'Untrusted origin.' };
  }

  const action = msg.action;
  const payload = msg.payload || {};

  if (action === 'OPEN_SHORT_MEDIA_WITH_DATE') {
    return openShortMediaWithDateInNewTab(payload);
  }

  if (action === 'PING') {
    const { pushUrl: savedPushUrl, tokens, dcardConfig, stats } = await getConfig();
    const hasToken = !!(tokens.dcard || '').trim();
    const pairedOrigin = hasToken ? originOf(dcardConfig.pushUrl || savedPushUrl) : '';
    const originMatches = !hasToken || pairedOrigin === senderOrigin;
    const verifyAt = typeof stats?.dcard?.needsVerificationAt === 'number' ? stats.dcard.needsVerificationAt : null;
    const needsVerification = originMatches && isDcardVerifyNeeded(stats);
    return {
      ok: true,
      installed: true,
      extensionId: chrome.runtime?.id || null,
      version: chrome.runtime.getManifest?.().version || '0.3.0',
      hasDcardToken: hasToken && originMatches,
      dcardVaultId: originMatches ? dcardConfig.vaultId : null,
      dcardSpaceName: originMatches ? dcardConfig.spaceName : null,
      dcardBoards: originMatches ? dcardConfig.boards : [],
      postsPerBoard: originMatches ? dcardConfig.postsPerBoard : 20,
      autoSyncMinutes: originMatches ? dcardConfig.autoSyncMinutes : 0,
      hotPrefetchLimit: originMatches ? dcardConfig.hotPrefetchLimit : DCARD_HOT_PREFETCH_DEFAULT,
      lastSyncedAt: originMatches ? stats?.dcard?.lastSyncedAt || null : null,
      cooldownUntil: originMatches ? getDcardCooldownUntil(stats) : null,
      rateLimitedUntil: originMatches ? getDcardRateLimitedUntil(stats) : null,
      needsVerification,
      needsVerificationAt: needsVerification ? verifyAt : null,
    };
  }

  if (action === 'CONFIGURE_DCARD') {
    const token = typeof payload.token === 'string' ? payload.token.trim() : '';
    const pushUrl = typeof payload.pushUrl === 'string' ? payload.pushUrl.trim() : '';
    const vaultId = typeof payload.vaultId === 'string' ? payload.vaultId.trim().slice(0, 64) : '';
    const spaceName = typeof payload.spaceName === 'string' ? payload.spaceName.trim().slice(0, 80) : '';
    if (token.length < 16 || token.length > 256) {
      return { ok: false, error: 'Invalid Dcard bridge token.' };
    }
    const parsedPush = parseAllowedPushUrl(pushUrl);
    if (
      !parsedPush ||
      parsedPush.origin !== senderOrigin ||
      parsedPush.pathname !== '/api/feeds/push' ||
      parsedPush.search ||
      parsedPush.hash
    ) {
      return {
        ok: false,
        error: 'Push URL must be the exact HTTPS (or localhost) /api/feeds/push endpoint on this Notes origin.',
      };
    }
    const { pushUrl: savedPushUrl, tokens, dcardConfig } = await getConfig();
    const existingToken = (tokens.dcard || '').trim();
    const existingOrigin = existingToken ? originOf(dcardConfig.pushUrl || savedPushUrl) : '';
    if (existingToken && existingOrigin && existingOrigin !== senderOrigin) {
      return {
        ok: false,
        error: `Extension is already paired with ${existingOrigin}. Click "Reset Dcard pairing" in extension Manual setup before pairing a different origin.`,
      };
    }
    const nextTokens = { ...tokens, dcard: token };
    const nextBoards = normalizeBoardList(payload.boards);
    const sameVault = !!vaultId && vaultId === dcardConfig.vaultId;
    const nextPostsPerBoard =
      typeof payload.postsPerBoard === 'number' && Number.isFinite(payload.postsPerBoard)
        ? Math.max(5, Math.min(40, Math.round(payload.postsPerBoard)))
        : sameVault
          ? dcardConfig.postsPerBoard
          : 20;
    const nextAutoSync =
      typeof payload.autoSyncMinutes === 'number' && [0, 30, 60, 180].includes(payload.autoSyncMinutes)
        ? payload.autoSyncMinutes
        : sameVault
          ? dcardConfig.autoSyncMinutes
          : 0;
    const nextHotPrefetchLimit =
      typeof payload.hotPrefetchLimit === 'number' && [0, 10, 30].includes(payload.hotPrefetchLimit)
        ? payload.hotPrefetchLimit
        : sameVault
          ? dcardConfig.hotPrefetchLimit
          : DCARD_HOT_PREFETCH_DEFAULT;
    const nextDcardConfig = {
      ...dcardConfig,
      boards: nextBoards.length ? nextBoards : sameVault ? dcardConfig.boards : [...DEFAULT_DCARD_BOARDS],
      postsPerBoard: nextPostsPerBoard,
      autoSyncMinutes: nextAutoSync,
      hotPrefetchLimit: nextHotPrefetchLimit,
      vaultId: vaultId || null,
      spaceName: spaceName || (sameVault ? dcardConfig.spaceName : null),
      pushUrl: parsedPush.href,
    };
    await chrome.storage.local.set({
      tokens: nextTokens,
      dcardConfig: nextDcardConfig,
    });
    await syncDcardAlarm(nextDcardConfig.autoSyncMinutes);
    await syncCustomBridgeContentScript();
    return {
      ok: true,
      configured: true,
      dcardVaultId: nextDcardConfig.vaultId,
      dcardSpaceName: nextDcardConfig.spaceName,
      dcardBoards: nextDcardConfig.boards,
      postsPerBoard: nextDcardConfig.postsPerBoard,
      autoSyncMinutes: nextDcardConfig.autoSyncMinutes,
      hotPrefetchLimit: nextDcardConfig.hotPrefetchLimit,
    };
  }

  // All paired Dcard actions must originate from the exact Notes origin the Dcard token is paired to.
  const requirePairedOriginAndVault = async ({ requireToken = true, requireVaultId = false } = {}) => {
    const { pushUrl: savedPushUrl, tokens, dcardConfig } = await getConfig();
    const hasToken = !!(tokens.dcard || '').trim();
    if (requireToken && !hasToken) {
      return { error: { ok: false, missingToken: true, error: 'Dcard extension is not paired yet.' } };
    }
    const pairedOrigin = hasToken ? originOf(dcardConfig.pushUrl || savedPushUrl) : '';
    if (pairedOrigin && pairedOrigin !== senderOrigin) {
      return { error: { ok: false, error: 'Extension is paired with a different Notes origin.' } };
    }
    const reqVaultId = typeof payload.vaultId === 'string' ? payload.vaultId.trim().slice(0, 64) : '';
    if (requireVaultId && !reqVaultId) {
      return { error: { ok: false, error: 'Missing paired Dcard space ID.' } };
    }
    if (dcardConfig.vaultId && dcardConfig.vaultId !== reqVaultId) {
      return { error: { ok: false, error: 'Extension is paired to a different Dcard space.' } };
    }
    return { dcardConfig, reqVaultId };
  };

  if (action === 'SYNC_DCARD_CONFIG') {
    const check = await requirePairedOriginAndVault({ requireToken: true });
    if (check.error) return check.error;
    const { dcardConfig } = check;
    const nextBoards = normalizeBoardList(payload.boards);
    const nextPostsPerBoard =
      typeof payload.postsPerBoard === 'number' && Number.isFinite(payload.postsPerBoard)
        ? Math.max(5, Math.min(40, Math.round(payload.postsPerBoard)))
        : dcardConfig.postsPerBoard;
    const nextAutoSync =
      typeof payload.autoSyncMinutes === 'number' && [0, 30, 60, 180].includes(payload.autoSyncMinutes)
        ? payload.autoSyncMinutes
        : dcardConfig.autoSyncMinutes;
    const nextHotPrefetchLimit =
      typeof payload.hotPrefetchLimit === 'number' && [0, 10, 30].includes(payload.hotPrefetchLimit)
        ? payload.hotPrefetchLimit
        : dcardConfig.hotPrefetchLimit;
    const spaceName = typeof payload.spaceName === 'string' && payload.spaceName.trim() ? payload.spaceName.trim().slice(0, 80) : dcardConfig.spaceName;
    const nextDcardConfig = {
      ...dcardConfig,
      boards: nextBoards.length ? nextBoards : dcardConfig.boards,
      postsPerBoard: nextPostsPerBoard,
      autoSyncMinutes: nextAutoSync,
      hotPrefetchLimit: nextHotPrefetchLimit,
      spaceName: spaceName || null,
    };
    await chrome.storage.local.set({ dcardConfig: nextDcardConfig });
    await syncDcardAlarm(nextDcardConfig.autoSyncMinutes);
    return {
      ok: true,
      dcardVaultId: nextDcardConfig.vaultId,
      dcardSpaceName: nextDcardConfig.spaceName,
      dcardBoards: nextDcardConfig.boards,
      postsPerBoard: nextDcardConfig.postsPerBoard,
      autoSyncMinutes: nextDcardConfig.autoSyncMinutes,
      hotPrefetchLimit: nextDcardConfig.hotPrefetchLimit,
    };
  }

  if (action === 'SYNC_DCARD_BOARDS') {
    const check = await requirePairedOriginAndVault({ requireToken: true });
    if (check.error) return check.error;
    return syncDcardBoardsBackground({
      boards: payload.boards,
      postsPerBoard: payload.postsPerBoard,
      sort: payload.sort,
      vaultId: check.reqVaultId,
    });
  }

  if (action === 'SYNC_DCARD_POST') {
    const check = await requirePairedOriginAndVault({ requireToken: true });
    if (check.error) return check.error;
    return syncDcardPostBackground({ ...payload, vaultId: check.reqVaultId });
  }

  if (action === 'SYNC_DCARD_POST_COMMENTS') {
    const check = await requirePairedOriginAndVault({ requireToken: true, requireVaultId: true });
    if (check.error) return check.error;
    return syncDcardPostCommentsBackground({ ...payload, vaultId: check.reqVaultId });
  }

  if (action === 'SYNC_DCARD_POSTS_BATCH') {
    const check = await requirePairedOriginAndVault({ requireToken: true });
    if (check.error) return check.error;
    return syncDcardPostsBatchBackground({ ...payload, vaultId: check.reqVaultId });
  }

  if (action === 'FETCH_DCARD_TOPIC') {
    const check = await requirePairedOriginAndVault({ requireToken: true, requireVaultId: true });
    if (check.error) return check.error;
    return fetchDcardTopicBackground({ ...payload, vaultId: check.reqVaultId });
  }

  if (action === 'FETCH_DCARD_SUBCOMMENTS') {
    const check = await requirePairedOriginAndVault({ requireToken: true, requireVaultId: true });
    if (check.error) return check.error;
    return fetchDcardSubcommentsBackground({ ...payload, vaultId: check.reqVaultId });
  }

  if (action === 'GET_DCARD_FETCH_LOG') {
    const check = await requirePairedOriginAndVault({ requireToken: true, requireVaultId: true });
    if (check.error) return check.error;
    const logs = await getDcardFetchLog(check.reqVaultId, payload.limit);
    return { ok: true, logs };
  }

  if (action === 'CLEAR_DCARD_FETCH_LOG') {
    const check = await requirePairedOriginAndVault({ requireToken: true, requireVaultId: true });
    if (check.error) return check.error;
    await clearDcardFetchLog(check.reqVaultId);
    return { ok: true };
  }

  return { ok: false, error: 'Unsupported bridge action.' };
}

if (typeof chrome !== 'undefined' && chrome.runtime) {
  // Cold-start sweep for any orphaned background temp tabs from a prior suspended SW instance (awaited inside enqueueDcardTask).
  void ensureStartupSweep().catch(() => undefined);

  chrome.tabs?.onRemoved?.addListener((tabId) => {
    if (pendingPhase2TempTab && pendingPhase2TempTab.tabId === tabId) {
      const prev = pendingPhase2TempTab;
      pendingPhase2TempTab = null;
      if (prev.timer) clearTimeout(prev.timer);
      try {
        void chrome.alarms?.clear(DCARD_PHASE2_CLEANUP_ALARM_NAME);
      } catch {
        // ignore
      }
    }
    if (managedTempTabIds.has(tabId)) {
      void unregisterManagedTempTab(tabId).catch(() => undefined);
    }
    activeBridgeShortMediaTabs.delete(tabId);
    shortMediaWatcherInFlight.delete(tabId);
    shortMediaOpenTabs.delete(tabId);
    shortMediaSpawnedTabs.delete(tabId);
    pendingShortMediaCreated.delete(tabId);
    clearShortMediaFollowUpTimer(tabId);
    const clickPrefix = `${tabId}|`;
    for (const k of trustedShortMediaChildClicks.keys()) {
      if (k.startsWith(clickPrefix)) trustedShortMediaChildClicks.delete(k);
    }
  });

  chrome.tabs.onCreated?.addListener((tab) => {
    void handleShortMediaTabCreated(tab).catch(() => undefined);
  });

  chrome.tabs.onUpdated?.addListener((tabId, changeInfo, tab) => {
    void handleShortMediaTabUpdated(tabId, changeInfo, tab).catch(() => undefined);
  });

  chrome.runtime.onInstalled?.addListener(() => {
    try {
      chrome.contextMenus?.removeAll(() => {
        void chrome.runtime.lastError;
        try {
          chrome.contextMenus?.create(
            {
              id: CONTEXT_MENU_ID,
              title: 'Save link/post to Notes',
              contexts: ['page', 'link', 'selection'],
            },
            () => {
              void chrome.runtime.lastError;
            },
          );
        } catch {
          // Ignore duplicate context menu errors on rapid reload.
        }
      });
    } catch {
      // Ignore contextMenus errors in restricted contexts.
    }
    void (async () => {
      await sweepOrphanedTempTabs();
      const { dcardConfig } = await getConfig();
      await syncDcardAlarm(dcardConfig.autoSyncMinutes);
      await syncCustomBridgeContentScript();
      await syncShortMediaPopupGuardScript();
    })().catch(() => undefined);
  });

  chrome.runtime.onStartup?.addListener(() => {
    void (async () => {
      await sweepOrphanedTempTabs();
      const { dcardConfig } = await getConfig();
      await syncDcardAlarm(dcardConfig.autoSyncMinutes);
      await syncCustomBridgeContentScript();
      await syncShortMediaPopupGuardScript();
    })().catch(() => undefined);
  });

  chrome.alarms?.onAlarm.addListener((alarm) => {
    if (alarm?.name === DCARD_ALARM_NAME) {
      void sweepOrphanedTempTabs()
        .then(() => syncDcardBoardsBackground({ fromAlarm: true }))
        .catch(() => undefined);
    } else if (alarm?.name === DCARD_PREFETCH_ALARM_NAME) {
      void sweepOrphanedTempTabs()
        .then(() => resumeHotPostsPrefetchFromSession())
        .catch(() => undefined);
    } else if (alarm?.name === DCARD_PHASE2_CLEANUP_ALARM_NAME) {
      void discardPendingPhase2TempTab()
        .then(() => sweepOrphanedTempTabs())
        .catch(() => undefined);
    }
  });

  chrome.contextMenus?.onClicked.addListener((info, tab) => {
    if (info.menuItemId !== CONTEXT_MENU_ID) return;
    void (async () => {
      const { pushUrl } = await getConfig();
      const base = originOf(pushUrl);
      const targetUrl = safeWebUrl(info.linkUrl) || safeWebUrl(info.pageUrl) || safeWebUrl(tab?.url);
      const params = new URLSearchParams();
      if (targetUrl) params.set('url', targetUrl);
      if (tab?.title) params.set('title', tab.title.slice(0, 240));
      if (info.selectionText) params.set('text', info.selectionText.slice(0, MAX_SELECTION_CHARS));
      await chrome.tabs.create({ url: `${base}/capture?${params.toString()}` });
    })().catch(() => undefined);
  });

  chrome.runtime.onMessageExternal?.addListener((msg, sender, sendResponse) => {
    if (msg?.type === 'NOTES_WEB_BRIDGE') {
      void handleWebBridgeMessage(msg, sender)
        .then(sendResponse)
        .catch((err) => sendResponse({ ok: false, error: err instanceof Error ? err.message : 'Bridge error' }));
      return true;
    }
    return false;
  });

  chrome.runtime.onMessage?.addListener((msg, sender, sendResponse) =>
    handleExtensionRuntimeMessage(msg, sender, sendResponse),
  );
}

function detectPlatformFromTabUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl) return null;
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'https:') return null;
    const h = u.hostname.toLowerCase();
    if (h === 'dcard.tw' || h === 'www.dcard.tw' || h === 'm.dcard.tw') return 'dcard';
    if (h === 'instagram.com' || h === 'www.instagram.com') return 'instagram';
    if (h === 'threads.net' || h === 'www.threads.net' || h === 'threads.com' || h === 'www.threads.com') return 'threads';
    if (h === 'x.com' || h === 'mobile.x.com' || h === 'twitter.com' || h === 'mobile.twitter.com') return 'x';
    if (h === 'www.facebook.com' || h === 'm.facebook.com' || h === 'web.facebook.com') return 'facebook';
    return null;
  } catch {
    return null;
  }
}

function isExtensionPageSender(sender) {
  const extPrefix = chrome.runtime?.getURL?.('');
  return !sender?.tab && typeof extPrefix === 'string' && typeof sender?.url === 'string' && sender.url.startsWith(extPrefix);
}

function recordPassiveDcardAlert({ kind, target, status, message, needsVerification, rateLimited }, sendResponse) {
  hotPrefetchRunId++;
  void recordDcardCooldown(message, { needsVerification, rateLimited })
    .then(() =>
      appendDcardFetchLog({
        kind,
        target,
        source: 'passive',
        status,
        message,
      }),
    )
    .then(() => cancelHotPostsPrefetch())
    .then(() => discardPendingPhase2TempTab())
    .catch(() => undefined)
    .finally(() => sendResponse({ ok: true }));
}

export function handleExtensionRuntimeMessage(msg, sender, sendResponse) {
  if (!chrome?.runtime?.id || sender?.id !== chrome.runtime.id) return false;
  if (msg?.type === 'NOTES_PUSH_ITEMS' && typeof msg.platform === 'string' && Array.isArray(msg.items)) {
    // A page being left is no longer the tab's frame 0, though it was when it sent this.
    const leaving = sender?.documentLifecycle === 'cached' || sender?.documentLifecycle === 'pending_deletion';
    if (typeof sender?.frameId === 'number' && sender.frameId !== 0 && !leaving) {
      sendResponse({ error: 'Only top-level frames may push feed items.' });
      return false;
    }
    // The page's own address first: a tab that's leaving may already have the next one's.
    const senderPlatform = detectPlatformFromTabUrl(sender?.url || sender?.tab?.url || '');
    if (!senderPlatform || senderPlatform !== msg.platform) {
      sendResponse({ error: 'Sender tab origin does not match push platform.' });
      return false;
    }
    void pushPlatformItems(msg.platform, msg.items)
      .then((res) => {
        if (msg.platform === 'dcard' && msg.items.length > 0) {
          const forums = [...new Set(msg.items.map((it) => it?.dcardForumName || it?.dcardForum).filter(Boolean))];
          const hasComments = msg.items.some((it) => Array.isArray(it?.dcardComments) && it.dcardComments.length > 0);
          const isSinglePost = msg.items.length === 1 && (hasComments || msg.items[0]?.dcardDetailSyncedAt);
          const target = isSinglePost
            ? String(msg.items[0]?.title || forums[0] || 'Dcard post')
            : forums.length
              ? forums.slice(0, 3).join(', ')
              : 'Dcard';
          void appendDcardFetchLog({
            kind: isSinglePost ? 'post' : 'board',
            target,
            source: typeof msg.source === 'string' ? msg.source : 'passive',
            status: res?.error ? 'error' : 'ok',
            count: msg.items.length,
            imported: Number(res?.imported || 0),
            updated: Number(res?.updated || 0),
            ...(res?.error ? { message: res.error } : {}),
          });
        }
        sendResponse(res);
      })
      .catch((err) => sendResponse({ error: err instanceof Error ? err.message : 'Unexpected extension error' }));
    return true;
  }
  if (msg?.type === 'NOTES_WEB_BRIDGE') {
    void handleWebBridgeMessage(msg, sender)
      .then(sendResponse)
      .catch((err) => sendResponse({ ok: false, error: err instanceof Error ? err.message : 'Bridge error' }));
    return true;
  }
  if (msg?.type === 'NOTES_DCARD_SYNC_BOARDS') {
    if (!isExtensionPageSender(sender)) {
      sendResponse({ ok: false, error: 'Unauthorized sender.' });
      return false;
    }
    void syncDcardBoardsBackground(msg)
      .then(sendResponse)
      .catch((err) => sendResponse({ ok: false, error: err instanceof Error ? err.message : 'Dcard sync error' }));
    return true;
  }
  if (msg?.type === 'NOTES_DCARD_PASSIVE_RATE_LIMIT') {
    if (typeof sender?.frameId === 'number' && sender.frameId !== 0) {
      sendResponse({ ok: false });
      return false;
    }
    const tabUrl = sender?.tab?.url || sender?.url || '';
    if (isDcardTabUrl(tabUrl)) {
      const kind = ALLOWED_FETCH_LOG_KINDS.has(msg.endpointKind) ? msg.endpointKind : 'board';
      const targetLabel = msg.postId
        ? `Post #${String(msg.postId).slice(0, 20)} (HTTP 429)`
        : msg.topic
          ? `#${String(msg.topic).slice(0, 40)} (HTTP 429)`
          : msg.forum
            ? `${String(msg.forum).slice(0, 40)} (HTTP 429)`
            : 'Dcard (HTTP 429)';
      recordPassiveDcardAlert(
        {
          kind,
          target: targetLabel,
          status: 'rate_limited',
          message: 'Rate-limited by Dcard (429) — auto-sync paused 45m',
          needsVerification: false,
          rateLimited: true,
        },
        sendResponse,
      );
      return true;
    }
    sendResponse({ ok: false });
    return false;
  }
  if (msg?.type === 'NOTES_DCARD_PASSIVE_VERIFY') {
    if (typeof sender?.frameId === 'number' && sender.frameId !== 0) {
      sendResponse({ ok: false });
      return false;
    }
    const tabUrl = sender?.tab?.url || sender?.url || '';
    if (isDcardTabUrl(tabUrl)) {
      const kind = ALLOWED_FETCH_LOG_KINDS.has(msg.endpointKind) ? msg.endpointKind : 'post';
      const statusCode = Number(msg.status) || 403;
      const targetLabel = msg.postId
        ? `Post #${String(msg.postId).slice(0, 20)}`
        : msg.topic
          ? `#${String(msg.topic).slice(0, 40)}`
          : msg.forum
            ? String(msg.forum).slice(0, 40)
            : 'Dcard';
      const detailMsg = msg.htmlResponse
        ? `Cloudflare challenge HTML (HTTP ${statusCode}) on Dcard SPA`
        : `Cloudflare verification triggered (HTTP ${statusCode}) on Dcard SPA`;
      recordPassiveDcardAlert(
        {
          kind,
          target: targetLabel,
          status: 'error',
          message: detailMsg,
          needsVerification: false,
          rateLimited: false,
        },
        sendResponse,
      );
      return true;
    }
    sendResponse({ ok: false });
    return false;
  }
  if (msg?.type === 'NOTES_DCARD_PAGE_CHALLENGE') {
    if (typeof sender?.frameId === 'number' && sender.frameId !== 0) {
      sendResponse({ ok: false });
      return false;
    }
    const tabUrl = sender?.tab?.url || sender?.url || '';
    if (isDcardTabUrl(tabUrl)) {
      const parsed = parseDcardPostTarget({ url: tabUrl });
      const kind = parsed ? 'post' : 'board';
      const targetLabel = parsed
        ? `${parsed.forum ? `${parsed.forum} ` : ''}#${parsed.postId}`
        : 'Dcard page';
      recordPassiveDcardAlert(
        {
          kind,
          target: targetLabel,
          status: 'verify',
          message: 'Cloudflare verification page shown on Dcard tab',
          needsVerification: true,
          rateLimited: false,
        },
        sendResponse,
      );
      return true;
    }
    sendResponse({ ok: false });
    return false;
  }
  if (msg?.type === 'NOTES_DCARD_PAGE_READY') {
    if (typeof sender?.frameId === 'number' && sender.frameId !== 0) {
      sendResponse({ ok: false });
      return false;
    }
    const tabUrl = sender?.tab?.url || sender?.url || '';
    if (isDcardTabUrl(tabUrl)) {
      void recordDcardVerification(false).finally(() => sendResponse({ ok: true }));
      return true;
    }
    sendResponse({ ok: false });
    return false;
  }
  if (msg?.type === 'NOTES_DCARD_UPDATE_ALARM') {
    if (!isExtensionPageSender(sender)) {
      sendResponse({ ok: false, error: 'Unauthorized sender.' });
      return false;
    }
    void syncDcardAlarm(msg.autoSyncMinutes)
      .then(() => sendResponse({ ok: true }))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }
  if (msg?.type === 'NOTES_DCARD_GET_FETCH_LOG') {
    if (!isExtensionPageSender(sender)) {
      sendResponse({ ok: false, error: 'Unauthorized sender.' });
      return false;
    }
    void getConfig()
      .then(({ dcardConfig }) => getDcardFetchLog(dcardConfig?.vaultId || '', msg.limit || 80))
      .then((logs) => sendResponse({ ok: true, logs }))
      .catch(() => sendResponse({ ok: false, logs: [] }));
    return true;
  }
  if (msg?.type === 'NOTES_DCARD_CLEAR_FETCH_LOG') {
    if (!isExtensionPageSender(sender)) {
      sendResponse({ ok: false, error: 'Unauthorized sender.' });
      return false;
    }
    void getConfig()
      .then(({ dcardConfig }) => clearDcardFetchLog(dcardConfig?.vaultId || ''))
      .then(() => sendResponse({ ok: true }))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }
  if (msg?.type === 'NOTES_DEV_RECORD_DCARD_LINK_HOST') {
    if (typeof sender?.frameId === 'number' && sender.frameId !== 0) {
      sendResponse({ ok: false });
      return false;
    }
    if (!sender?.tab) {
      sendResponse({ ok: false });
      return false;
    }
    const senderUrl = sender?.url || sender?.tab?.url || '';
    let senderOrigin = '';
    let senderHostname = '';
    try {
      const parsed = new URL(senderUrl);
      senderOrigin = parsed.origin;
      senderHostname = parsed.hostname;
    } catch {
      sendResponse({ ok: false });
      return false;
    }
    void isTrustedBridgeOrigin(senderOrigin)
      .then((trusted) => {
        if (!trusted) return { ok: false };
        return recordDevDcardLinkHost(msg.host, senderHostname).then((r) => ({ ok: true, ...r }));
      })
      .then((res) => sendResponse(res))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }
  if (msg?.type === 'NOTES_DEV_GET_DCARD_LINK_HOSTS') {
    if (!isExtensionPageSender(sender)) {
      sendResponse({ ok: false, error: 'Unauthorized sender.' });
      return false;
    }
    void getDevDcardLinkHosts()
      .then(({ enabled, hosts }) => sendResponse({ ok: true, enabled, hosts }))
      .catch(() => sendResponse({ ok: false, enabled: false, hosts: [] }));
    return true;
  }
  if (msg?.type === 'NOTES_DEV_CLEAR_DCARD_LINK_HOSTS') {
    if (!isExtensionPageSender(sender)) {
      sendResponse({ ok: false, error: 'Unauthorized sender.' });
      return false;
    }
    void clearDevDcardLinkHosts()
      .then(() => sendResponse({ ok: true }))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }
  if (msg?.type === 'NOTES_SYNC_CUSTOM_BRIDGE_ORIGIN') {
    if (!isExtensionPageSender(sender)) {
      sendResponse({ ok: false, error: 'Unauthorized sender.' });
      return false;
    }
    void syncCustomBridgeContentScript()
      .then(() => sendResponse({ ok: true }))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }
  if (msg?.type === 'NOTES_SYNC_SHORT_MEDIA_PREFS') {
    if (!isExtensionPageSender(sender)) {
      sendResponse({ ok: false, error: 'Unauthorized sender.' });
      return false;
    }
    void syncShortMediaPopupGuardScript()
      .then((registered) => sendResponse({ ok: true, registered }))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }
  if (msg?.type === 'NOTES_SHORT_MEDIA_ALLOW_CHILD') {
    if (typeof sender?.frameId === 'number' && sender.frameId !== 0) {
      sendResponse({ ok: false });
      return false;
    }
    const openerTabId = sender?.tab?.id;
    const openerUrl = sender?.tab?.url || sender?.url || '';
    if (typeof openerTabId === 'number' && isShortMediaHostTabUrl(openerUrl)) {
      const ok = recordTrustedShortMediaChildClick(openerTabId, msg.url);
      sendResponse({ ok });
      return false;
    }
    sendResponse({ ok: false });
    return false;
  }
  return false;
}
