// Manifest V3 service worker for Notes Social Feed Bridge.
// Handles authenticated batch pushes to POST /api/feeds/push, right-click "Save to Notes",
// background Dcard board syncing (same-origin API or inactive background tab scroll),
// and on-demand single-post syncing triggered from the Notes web app.

const DEFAULT_PUSH_URL = 'https://notes-app.yuncheng-dev.workers.dev/api/feeds/push';
const ALLOWED_PLATFORMS = new Set(['instagram', 'threads', 'x', 'facebook', 'dcard']);
const DEFAULT_DCARD_BOARDS = ['trending', 'tech_job', 'stock'];
const DCARD_ALARM_NAME = 'notes-dcard-auto-sync';
const MAX_BATCH = 40;
const MAX_BOARDS_PER_SYNC = 8;
const FETCH_TIMEOUT_MS = 15_000;
const TAB_LOAD_TIMEOUT_MS = 18_000;
const MAX_SELECTION_CHARS = 2000;
const CONTEXT_MENU_ID = 'notes-save-to-capture';
const TRUSTED_WEB_ORIGINS = new Set([
  'https://notes-app.yuncheng-dev.workers.dev',
  'http://localhost:5191',
  'http://127.0.0.1:5191',
]);

let statsQueue = Promise.resolve();
let activeBoardSyncPromise = null;
let activeBatchSyncPromise = null;
const inFlightPostSyncs = new Map();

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
  return {
    pushUrl: (data.pushUrl || DEFAULT_PUSH_URL).trim(),
    tokens: data.tokens || {},
    stats: data.stats || {},
    dcardConfig: {
      boards: boards.length ? boards : DEFAULT_DCARD_BOARDS,
      postsPerBoard,
      sort: dc.sort === 'latest' ? 'latest' : 'popular',
      autoSyncMinutes,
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

function originOf(url) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') throw new Error();
    return parsed.origin;
  } catch {
    return new URL(DEFAULT_PUSH_URL).origin;
  }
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
  let parsedUrl;
  try {
    parsedUrl = new URL(effectivePushUrl);
    if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') throw new Error();
  } catch {
    return { error: 'Invalid Push URL in extension settings.', fatal: true };
  }

  let totalImported = 0;
  let totalUpdated = 0;
  let totalSkipped = 0;
  let totalRejected = 0;
  const rejectedExternalIds = [];

  for (let i = 0; i < items.length; i += MAX_BATCH) {
    const chunk = items.slice(i, i + MAX_BATCH);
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
      await updatePlatformStats(platform, (prev) => ({ ...prev, lastError: message, lastSyncedAt: Date.now() }));
      return { error: message, fatal };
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

  await updatePlatformStats(platform, (prev) => ({
    lastSyncedAt: Date.now(),
    lastImported: totalImported,
    lastUpdated: totalUpdated,
    totalImported: Number(prev.totalImported || 0) + totalImported,
    lastError: opts.preserveVerification ? prev.lastError : totalRejected > 0 ? `${totalRejected} item(s) could not be saved` : null,
    ...(platform === 'dcard' && !opts.preserveVerification
      ? { needsVerification: false, needsVerificationAt: null }
      : {}),
  }));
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
  const timer = setTimeout(() => finish(true), timeoutMs);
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

function waitForTabComplete(tabId, opts = {}) {
  return prepareTabLoadWaiter(tabId, opts).promise;
}

const CF_TAB_TITLE_RE =
  /^\s*(?:just a moment|attention required|one more step|請稍候|请稍候|確認您是人類|确认您是人类|正在驗證|正在验证|安全性驗證|安全验证)/i;
const DCARD_TAB_TITLE_SUFFIX_RE = /(?:[-|｜]\s*Dcard)\s*$/i;

async function tryInjectDcardContentScript(tabId) {
  if (!chrome.scripting?.executeScript) return false;
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['extractors.js', 'content.js'],
    });
    return true;
  } catch {
    return false;
  }
}

async function sendTabMessageWithRetry(tabId, message, attempts = 5) {
  let injected = false;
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
const DCARD_PACE_FAST_MS = 650;
const DCARD_PACE_NAV_MS = 900;
const DCARD_HOT_PREFETCH_LIMIT = 30;
const DCARD_HOT_PREFETCH_PACE_MS = 2500;
const DCARD_HOT_PREFETCH_BATCH_SIZE = 5;
const DCARD_HOT_PREFETCH_TTL_MS = 6 * 60 * 60_000;
const DCARD_HOT_PREFETCH_CACHE_MAX = 500;
let hotPrefetchRunId = 0;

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

function selectHotPostsForPrefetch(items, recentlyPrefetched = {}, maxCount = DCARD_HOT_PREFETCH_LIMIT) {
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

/**
 * Slowly drips full post bodies + comments for up to top 30 hot posts in the background after a board sync
 * finishes, so the board listing lands immediately while hot posts arrive progressively in batches of 5.
 * Never opens extra tabs, paces 2.5s between posts, remembers prefetched IDs for 6h, and stops immediately on 403/verification.
 */
function startHotPostsPrefetchDrip(hotTargets, { vaultId = '', startToken = '', handedOffTabId = null } = {}) {
  const runId = ++hotPrefetchRunId;
  if (!hotTargets.length || !startToken) {
    closeWarmDcardTab(handedOffTabId);
    return;
  }

  void (async () => {
    const ownedTabId = typeof handedOffTabId === 'number' ? handedOffTabId : null;
    const pendingBatch = [];
    const pendingPostIds = [];
    let hitVerify = false;
    let verifyErr = '';

    const flushBatch = async (preserveVerification = false) => {
      if (!pendingBatch.length) return true;
      const latestCfg = await getConfig();
      if (
        (vaultId && latestCfg.dcardConfig.vaultId && latestCfg.dcardConfig.vaultId !== vaultId) ||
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

    try {
      for (let i = 0; i < hotTargets.length; i++) {
        if (runId !== hotPrefetchRunId) break;
        const hot = hotTargets[i];
        const parsed = parseDcardPostTarget({
          url: hot.url,
          postId: String(hot.externalId || '').replace(/^dcard:/, ''),
          forum: hot.dcardForum,
        });
        if (!parsed) continue;
        await sleep(DCARD_HOT_PREFETCH_PACE_MS);
        if (runId !== hotPrefetchRunId) break;

        const tabId = ownedTabId !== null ? ownedTabId : (await findReusableDcardTab())?.id ?? null;
        if (typeof tabId !== 'number') break;

        const preRes = await sendTabMessageWithRetry(
          tabId,
          {
            type: 'NOTES_DCARD_FETCH_POST',
            postId: parsed.postId,
            forum: parsed.forum,
            allowDomFallback: false,
          },
          1,
        );
        if (runId !== hotPrefetchRunId) break;
        if (preRes?.needsVerification) {
          hitVerify = true;
          verifyErr = preRes.error || '';
          break;
        }
        if (preRes?.blocked || !preRes?.ok || !preRes.item) break;
        pendingBatch.push(preRes.item);
        pendingPostIds.push(parsed.postId);
        if (pendingBatch.length >= DCARD_HOT_PREFETCH_BATCH_SIZE) {
          const ok = await flushBatch(false);
          if (!ok) break;
        }
      }
      await flushBatch(hitVerify);
      if (hitVerify) {
        await recordDcardVerification(true, verifyErr);
      }
    } finally {
      closeWarmDcardTab(ownedTabId);
    }
  })();
}

const managedTempTabIds = new Set();

/** Prevents Chrome Memory Saver from discarding an open Dcard tab (zero network requests). */
function keepTabUndiscarded(tabId) {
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
  return waiter.promise;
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
  managedTempTabIds.add(tabId);
  keepTabUndiscarded(tabId);
  const loaded = await waitForTabComplete(tabId);
  if (!loaded) {
    closeWarmDcardTab(tabId);
    return null;
  }
  return tabId;
}

function closeWarmDcardTab(tabId) {
  if (typeof tabId !== 'number') return;
  managedTempTabIds.delete(tabId);
  chrome.tabs.remove(tabId).catch(() => undefined);
}

async function findReusableDcardTab(hint = null) {
  try {
    const tabs = await chrome.tabs.query({ url: ['https://www.dcard.tw/*', 'https://dcard.tw/*'] });
    const live = tabs.filter((t) => {
      if (typeof t.id !== 'number' || managedTempTabIds.has(t.id) || t.status !== 'complete' || t.discarded) return false;
      const title = String(t.title || '');
      if (!DCARD_TAB_TITLE_SUFFIX_RE.test(title) && CF_TAB_TITLE_RE.test(title)) return false;
      return true;
    });
    if (!live.length) return null;
    let chosen = null;
    if (hint) {
      chosen = live.find((t) => tabMatchesDcardHint(t, hint)) || null;
    }
    if (!chosen) {
      chosen =
        live.find((t) => t.active && typeof t.url === 'string' && t.url.startsWith('https://www.dcard.tw/')) ||
        live.find((t) => typeof t.url === 'string' && t.url.startsWith('https://www.dcard.tw/')) ||
        live[0];
    }
    if (chosen && typeof chosen.id === 'number') keepTabUndiscarded(chosen.id);
    return chosen;
  } catch {
    return null;
  }
}

const DCARD_VERIFY_TTL_MS = 30 * 60_000;

async function recordDcardVerification(required, errorMessage = null) {
  await updatePlatformStats('dcard', (prev) => ({
    ...prev,
    ...(required ? { lastSyncedAt: Date.now(), lastError: errorMessage || 'Dcard verification required' } : {}),
    ...(!required && prev.needsVerification ? { lastError: null } : {}),
    needsVerification: !!required,
    needsVerificationAt: required ? Date.now() : null,
  }));
}

async function syncDcardBoardsBackground(opts = {}) {
  if (activeBoardSyncPromise) return activeBoardSyncPromise;
  // Cancel any older background hot-post drip before starting a fresh board sync.
  hotPrefetchRunId++;
  activeBoardSyncPromise = (async () => {
    const { tokens, dcardConfig } = await getConfig();
    if (!(tokens.dcard || '').trim()) {
      return {
        ok: false,
        missingToken: true,
        error: 'No Dcard Push Bridge token configured in the extension yet.',
      };
    }
    const requestedBoards = normalizeBoardList(opts.boards);
    const boards = requestedBoards.length ? requestedBoards : dcardConfig.boards;
    const postsPerBoard = Math.max(5, Math.min(40, Number(opts.postsPerBoard) || dcardConfig.postsPerBoard));
    const sort = opts.sort === 'latest' ? 'latest' : dcardConfig.sort;

    const collectedById = new Map();
    const pendingBoards = [];
    const syncedBoards = [];
    let lastBoardError = '';
    // 1. Fast path: if Dcard tab(s) are already open, fetch boards via same-origin API (or loaded DOM on matching board tab) with zero new tabs.
    let apiBlocked = false;
    for (let i = 0; i < boards.length; i++) {
      const board = boards[i];
      const boardTab = await findReusableDcardTab({ board });
      if (!boardTab || typeof boardTab.id !== 'number') {
        pendingBoards.push(...boards.slice(i));
        break;
      }
      // Once /service/api/v2/ returns 403/503, only read from tabs already showing that exact board (avoid hammering 403s).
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
        },
        2,
      );
      if (res?.needsVerification) {
        await recordDcardVerification(true, res.error);
        return { ok: false, needsVerification: true, error: res.error };
      }
      if (res?.ok && Array.isArray(res.items)) {
        syncedBoards.push(board);
        for (const it of res.items) {
          if (it?.externalId && !collectedById.has(it.externalId)) collectedById.set(it.externalId, it);
        }
      } else {
        if (res?.blocked) apiBlocked = true;
        if (res?.error) lastBoardError = res.error;
        pendingBoards.push(board);
      }
      if (i < boards.length - 1) await sleep(DCARD_PACE_FAST_MS);
    }

    // 2. Background tab path: open ONE inactive tab starting at `/f` (warm entry, not a cold deep link),
    //    try same-origin API first, and only navigate that tab to board URLs if API is blocked.
    let tempTabId = null;
    let effectiveApiBlocked = apiBlocked;
    try {
      if (pendingBoards.length > 0) {
        tempTabId = await createWarmDcardTab(DCARD_HOME_URL);
        if (tempTabId === null) {
          return { ok: false, error: 'Could not open background Dcard tab.' };
        }
      }
      let tempApiBlocked = apiBlocked;
      let tempTabOnHome = true;
      for (let i = 0; i < pendingBoards.length; i++) {
        const board = pendingBoards[i];
        const targetUrl = dcardBoardUrl(board);
        const alreadyOnTrending = board === 'trending' && tempTabOnHome;
        let res = null;
        // First try same-origin API from the already-loaded tab (avoids extra full-page board navigations).
        if (!tempApiBlocked) {
          if (i > 0) await sleep(DCARD_PACE_FAST_MS);
          res = await sendTabMessageWithRetry(
            tempTabId,
            {
              type: 'NOTES_DCARD_FETCH_BOARD',
              forum: board,
              limit: postsPerBoard,
              sort,
              allowScrollFallback: alreadyOnTrending,
            },
            2,
          );
          if (res?.needsVerification) {
            await recordDcardVerification(true, res.error);
            return { ok: false, needsVerification: true, error: res.error };
          }
          if (res?.blocked || res?.apiBlocked) tempApiBlocked = true;
        }
        if (!res?.ok || !Array.isArray(res.items)) {
          if (!alreadyOnTrending) {
            await sleep(DCARD_PACE_NAV_MS);
            const loaded = await navigateTempTab(tempTabId, targetUrl);
            if (!loaded) {
              return { ok: false, error: 'Background Dcard tab was closed before finishing sync.' };
            }
            tempTabOnHome = board === 'trending';
          }
          res = await sendTabMessageWithRetry(tempTabId, {
            type: 'NOTES_DCARD_FETCH_BOARD',
            forum: board,
            limit: postsPerBoard,
            sort,
            allowScrollFallback: true,
          });
          if (res?.needsVerification) {
            await recordDcardVerification(true, res.error);
            return { ok: false, needsVerification: true, error: res.error };
          }
          if (res?.blocked || res?.apiBlocked) tempApiBlocked = true;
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

      if (syncedBoards.length === 0 && boards.length > 0) {
        const errMsg = lastBoardError || 'Could not read posts from Dcard.';
        await updatePlatformStats('dcard', (prev) => ({ ...prev, lastSyncedAt: Date.now(), lastError: errMsg }));
        return { ok: false, error: errMsg };
      }

      const allItems = [...collectedById.values()];
      if (!allItems.length) {
        await updatePlatformStats('dcard', (prev) => ({
          ...prev,
          lastSyncedAt: Date.now(),
          lastError: null,
          needsVerification: false,
          needsVerificationAt: null,
        }));
        return {
          ok: true,
          boardsSynced: syncedBoards.length,
          totalFound: 0,
          imported: 0,
          updated: 0,
          skipped: 0,
        };
      }

      const latestCfg = await getConfig();
      if (
        (opts.vaultId && latestCfg.dcardConfig.vaultId && latestCfg.dcardConfig.vaultId !== opts.vaultId) ||
        latestCfg.tokens.dcard !== tokens.dcard
      ) {
        return { ok: false, error: 'Dcard extension pairing changed while syncing; please retry.' };
      }
      const pushRes = await pushPlatformItems('dcard', allItems);
      if (pushRes.error) {
        return { ok: false, error: pushRes.error, fatal: !!pushRes.fatal };
      }

      // Phase 2: kick off a non-blocking slow background drip for up to top 30 hot posts (skipping any prefetched within 6h).
      let prefetchQueued = 0;
      if (!effectiveApiBlocked) {
        const prefetchedMap = await getDcardPrefetchedMap();
        const hotTargets = selectHotPostsForPrefetch(allItems, prefetchedMap, DCARD_HOT_PREFETCH_LIMIT);
        if (hotTargets.length > 0) {
          const canUseWarmTab = typeof tempTabId === 'number' || !!(await findReusableDcardTab());
          if (canUseWarmTab) {
            prefetchQueued = hotTargets.length;
            const handedOffTabId = tempTabId;
            tempTabId = null; // Ownership transferred to startHotPostsPrefetchDrip's finally block.
            startHotPostsPrefetchDrip(hotTargets, {
              vaultId: opts.vaultId || '',
              startToken: (tokens.dcard || '').trim(),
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
      };
    } finally {
      closeWarmDcardTab(tempTabId);
    }
  })().finally(() => {
    activeBoardSyncPromise = null;
  });

  return activeBoardSyncPromise;
}

async function syncDcardPostBackground(opts = {}) {
  const target = parseDcardPostTarget(opts);
  if (!target) {
    return { ok: false, error: 'Invalid Dcard post URL or ID.' };
  }
  const existing = inFlightPostSyncs.get(target.postId);
  if (existing) return existing;

  const task = (async () => {
    const { tokens } = await getConfig();
    if (!(tokens.dcard || '').trim()) {
      return {
        ok: false,
        missingToken: true,
        error: 'No Dcard Push Bridge token configured in the extension yet.',
      };
    }

    let fetched = null;
    // 1. Fast path: reuse an already open Dcard tab (preferring one already on this post) via same-origin API or loaded DOM (~300ms, zero tab flicker).
    const reusableTab = await findReusableDcardTab({ postId: target.postId });
    if (reusableTab && typeof reusableTab.id === 'number') {
      const res = await sendTabMessageWithRetry(
        reusableTab.id,
        {
          type: 'NOTES_DCARD_FETCH_POST',
          postId: target.postId,
          forum: target.forum,
          allowDomFallback: false,
        },
        2,
      );
      if (res?.needsVerification) {
        await recordDcardVerification(true, res.error);
        return { ok: false, needsVerification: true, error: res.error };
      }
      if (res?.ok && res.item) {
        fetched = res;
      }
    }

    // 2. Fallback path: open ONE quiet tab at `/f` first (avoiding cold deep-link navigation), try same-origin API,
    //    and only navigate that warm tab to the post URL if the API is blocked.
    if (!fetched) {
      let tempTabId = null;
      try {
        tempTabId = await createWarmDcardTab(DCARD_HOME_URL);
        if (tempTabId === null) {
          return { ok: false, error: 'Could not open background Dcard post tab.' };
        }
        // If we already tried same-origin API on a live Dcard tab and it was blocked, go straight to navigating the warm tab.
        let res = null;
        if (!reusableTab) {
          res = await sendTabMessageWithRetry(
            tempTabId,
            {
              type: 'NOTES_DCARD_FETCH_POST',
              postId: target.postId,
              forum: target.forum,
              allowDomFallback: false,
            },
            2,
          );
          if (res?.needsVerification) {
            await recordDcardVerification(true, res.error);
            return { ok: false, needsVerification: true, error: res.error };
          }
        }
        if (!res?.ok || !res.item) {
          await sleep(500);
          const loaded = await navigateTempTab(tempTabId, target.canonicalUrl);
          if (!loaded) {
            return { ok: false, error: 'Background Dcard tab was closed before finishing sync.' };
          }
          res = await sendTabMessageWithRetry(tempTabId, {
            type: 'NOTES_DCARD_FETCH_POST',
            postId: target.postId,
            forum: target.forum,
            allowDomFallback: true,
          });
          if (res?.needsVerification) {
            await recordDcardVerification(true, res.error);
            return { ok: false, needsVerification: true, error: res.error };
          }
        }
        if (!res?.ok || !res.item) {
          return { ok: false, error: res?.error || 'Could not fetch Dcard post.' };
        }
        fetched = res;
      } finally {
        closeWarmDcardTab(tempTabId);
      }
    }

    const latestCfg = await getConfig();
    if (
      (opts.vaultId && latestCfg.dcardConfig.vaultId && latestCfg.dcardConfig.vaultId !== opts.vaultId) ||
      latestCfg.tokens.dcard !== tokens.dcard
    ) {
      return { ok: false, error: 'Dcard extension pairing changed while syncing this post; please retry.' };
    }
    const pushRes = await pushPlatformItems('dcard', [fetched.item]);
    if (pushRes.error) {
      return { ok: false, error: pushRes.error, fatal: !!pushRes.fatal };
    }
    await markDcardPrefetchedIds([target.postId]);
    return {
      ok: true,
      source: fetched.source || 'api',
      imported: pushRes.imported || 0,
      updated: pushRes.updated || 0,
      skipped: pushRes.skipped || 0,
      author: fetched.item.author,
      commentCount: Array.isArray(fetched.item.dcardComments) ? fetched.item.dcardComments.length : 0,
      likeCount: fetched.item.dcardLikeCount,
      collectionCount: fetched.item.dcardCollectionCount,
    };
  })().finally(() => {
    inFlightPostSyncs.delete(target.postId);
  });

  inFlightPostSyncs.set(target.postId, task);
  return task;
}

/**
 * Batch-refreshes up to 15 existing Dcard posts (e.g. upgrading older `匿名` cards or missing saved counts)
 * while reusing a single Dcard tab and stopping immediately if Cloudflare verification is requested.
 */
async function syncDcardPostsBatchBackground(opts = {}) {
  if (activeBatchSyncPromise) return activeBatchSyncPromise;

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

  activeBatchSyncPromise = (async () => {
    const { tokens, dcardConfig } = await getConfig();
    const startToken = (tokens.dcard || '').trim();
    if (!startToken) {
      return { ok: false, missingToken: true, error: 'No Dcard Push Bridge token configured in the extension yet.' };
    }
    const reqVaultId = typeof opts.vaultId === 'string' ? opts.vaultId.trim() : '';
    if (dcardConfig.vaultId && dcardConfig.vaultId !== reqVaultId) {
      return { ok: false, error: 'Extension is paired to a different Dcard space.' };
    }

    const fetchedItems = [];
    const pendingTargets = [];
    let apiBlocked = false;
    for (let i = 0; i < targets.length; i++) {
      const target = targets[i];
      const postTab = await findReusableDcardTab({ postId: target.postId });
      if (!postTab || typeof postTab.id !== 'number') {
        pendingTargets.push(...targets.slice(i));
        break;
      }
      if (apiBlocked && !tabMatchesDcardHint(postTab, { postId: target.postId })) {
        pendingTargets.push(target);
        continue;
      }
      const res = await sendTabMessageWithRetry(
        postTab.id,
        {
          type: 'NOTES_DCARD_FETCH_POST',
          postId: target.postId,
          forum: target.forum,
          allowDomFallback: false,
        },
        2,
      );
      if (res?.needsVerification) {
        await recordDcardVerification(true, res.error);
        return { ok: false, needsVerification: true, error: res.error };
      }
      if (res?.ok && res.item) {
        fetchedItems.push(res.item);
      } else {
        if (res?.blocked) apiBlocked = true;
        pendingTargets.push(target);
      }
      if (i < targets.length - 1) await sleep(DCARD_PACE_FAST_MS);
    }

    let tempTabId = null;
    try {
      if (pendingTargets.length > 0) {
        tempTabId = await createWarmDcardTab(DCARD_HOME_URL);
      }
      let tempApiBlocked = apiBlocked;
      for (let i = 0; tempTabId !== null && i < pendingTargets.length; i++) {
        const target = pendingTargets[i];
        let res = null;
        if (!tempApiBlocked) {
          if (i > 0) await sleep(DCARD_PACE_FAST_MS);
          res = await sendTabMessageWithRetry(
            tempTabId,
            {
              type: 'NOTES_DCARD_FETCH_POST',
              postId: target.postId,
              forum: target.forum,
              allowDomFallback: false,
            },
            2,
          );
          if (res?.needsVerification) {
            await recordDcardVerification(true, res.error);
            return { ok: false, needsVerification: true, error: res.error };
          }
          if (res?.blocked) tempApiBlocked = true;
        }
        if (!res?.ok || !res.item) {
          await sleep(DCARD_PACE_NAV_MS);
          const loaded = await navigateTempTab(tempTabId, target.canonicalUrl);
          if (!loaded) break;
          res = await sendTabMessageWithRetry(tempTabId, {
            type: 'NOTES_DCARD_FETCH_POST',
            postId: target.postId,
            forum: target.forum,
            allowDomFallback: true,
          });
          if (res?.needsVerification) {
            await recordDcardVerification(true, res.error);
            return { ok: false, needsVerification: true, error: res.error };
          }
        }
        if (res?.ok && res.item) fetchedItems.push(res.item);
      }
    } finally {
      closeWarmDcardTab(tempTabId);
    }

    if (!fetchedItems.length) {
      return { ok: false, error: 'Could not refetch Dcard posts.' };
    }
    const latestCfg = await getConfig();
    if (
      (dcardConfig.vaultId && latestCfg.dcardConfig.vaultId !== dcardConfig.vaultId) ||
      (latestCfg.tokens.dcard || '').trim() !== startToken
    ) {
      return { ok: false, error: 'Dcard extension pairing changed while refreshing; please retry.' };
    }
    const pushRes = await pushPlatformItems('dcard', fetchedItems);
    if (pushRes.error) {
      return { ok: false, error: pushRes.error, fatal: !!pushRes.fatal };
    }
    return {
      ok: true,
      refreshed: fetchedItems.length,
      imported: pushRes.imported || 0,
      updated: pushRes.updated || 0,
      skipped: pushRes.skipped || 0,
    };
  })().finally(() => {
    activeBatchSyncPromise = null;
  });

  return activeBatchSyncPromise;
}

const inFlightTopicFetches = new Map();

async function fetchDcardTopicBackground(opts = {}) {
  const topic = String(opts.topic || '').replace(/^[#＃]+/, '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 40);
  const limit = Math.max(5, Math.min(30, Number(opts.limit) || 20));
  if (!topic || topic === '.' || topic === '..' || topic.includes('/') || topic.includes('\\')) {
    return { ok: false, error: 'Invalid topic name.' };
  }
  const dedupeKey = topic.toLowerCase();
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
    // 1. Fast path: reuse an open Dcard tab via same-origin API.
    const openTab = await findReusableDcardTab();
    if (openTab && typeof openTab.id === 'number') {
      const res = await sendTabMessageWithRetry(
        openTab.id,
        { type: 'NOTES_DCARD_FETCH_TOPIC', topic, limit, allowDomFallback: false },
        2,
      );
      if (res?.needsVerification) {
        await recordDcardVerification(true, res.error);
        return { ok: false, needsVerification: true, error: res.error };
      }
      if (res?.ok && Array.isArray(res.items)) {
        await recordDcardVerification(false);
        return { ok: true, topic, source: res.source || 'api', items: dedupePreviews(res.items) };
      }
    }

    // 2. Fallback: open a quiet background tab at `/f` first (warm entry), try same-origin API,
    //    then navigate to `/topics/<topic>` only if API is blocked.
    let tempTabId = null;
    try {
      tempTabId = await createWarmDcardTab(DCARD_HOME_URL);
      if (tempTabId === null) {
        return { ok: false, error: 'Could not open background tab for Dcard topic.' };
      }
      let res = null;
      if (!openTab) {
        res = await sendTabMessageWithRetry(
          tempTabId,
          { type: 'NOTES_DCARD_FETCH_TOPIC', topic, limit, allowDomFallback: false },
          2,
        );
        if (res?.needsVerification) {
          await recordDcardVerification(true, res.error);
          return { ok: false, needsVerification: true, error: res.error };
        }
      }
      if (!res?.ok || !Array.isArray(res.items)) {
        await sleep(500);
        const targetUrl = `https://www.dcard.tw/topics/${encodeURIComponent(topic)}`;
        const loaded = await navigateTempTab(tempTabId, targetUrl);
        if (!loaded) {
          return { ok: false, error: 'Background Dcard topic tab closed before finishing.' };
        }
        await sleep(600);
        res = await sendTabMessageWithRetry(
          tempTabId,
          { type: 'NOTES_DCARD_FETCH_TOPIC', topic, limit, allowDomFallback: true },
          3,
        );
        if (res?.needsVerification) {
          await recordDcardVerification(true, res.error);
          return { ok: false, needsVerification: true, error: res.error };
        }
      }
      if (!res?.ok || !Array.isArray(res.items)) {
        return { ok: false, error: res?.error || 'Could not load Dcard topic posts.' };
      }
      await recordDcardVerification(false);
      return { ok: true, topic, source: res.source || 'dom', items: dedupePreviews(res.items) };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'Topic fetch failed.' };
    } finally {
      closeWarmDcardTab(tempTabId);
    }
  })().finally(() => {
    inFlightTopicFetches.delete(dedupeKey);
  });

  inFlightTopicFetches.set(dedupeKey, task);
  return task;
}

async function syncDcardAlarm(minutes) {
  try {
    await chrome.alarms.clear(DCARD_ALARM_NAME);
    const num = Number(minutes) || 0;
    if (num >= 15 && num <= 360) {
      chrome.alarms.create(DCARD_ALARM_NAME, { periodInMinutes: num });
    }
  } catch {
    // Ignore alarm errors in restricted environments.
  }
}

async function isTrustedBridgeOrigin(senderOrigin) {
  if (!senderOrigin || typeof senderOrigin !== 'string') return false;
  if (TRUSTED_WEB_ORIGINS.has(senderOrigin)) return true;
  const { pushUrl, dcardConfig } = await getConfig();
  return originOf(pushUrl) === senderOrigin || (!!dcardConfig.pushUrl && originOf(dcardConfig.pushUrl) === senderOrigin);
}

async function handleWebBridgeMessage(msg, sender) {
  // Only accept messages from top-level frames of trusted Notes app origins.
  if (typeof sender?.frameId === 'number' && sender.frameId !== 0) {
    return { ok: false, error: 'Bridge only accepts top-level frames.' };
  }
  const senderUrl = sender?.url || sender?.tab?.url || '';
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

  if (action === 'PING') {
    const { tokens, dcardConfig, stats } = await getConfig();
    const verifyAt = typeof stats?.dcard?.needsVerificationAt === 'number' ? stats.dcard.needsVerificationAt : null;
    const needsVerification =
      stats?.dcard?.needsVerification === true && (!verifyAt || Date.now() - verifyAt < DCARD_VERIFY_TTL_MS);
    return {
      ok: true,
      installed: true,
      version: chrome.runtime.getManifest?.().version || '0.3.0',
      hasDcardToken: !!(tokens.dcard || '').trim(),
      dcardVaultId: dcardConfig.vaultId,
      dcardSpaceName: dcardConfig.spaceName,
      dcardBoards: dcardConfig.boards,
      postsPerBoard: dcardConfig.postsPerBoard,
      autoSyncMinutes: dcardConfig.autoSyncMinutes,
      lastSyncedAt: stats?.dcard?.lastSyncedAt || null,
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
    let parsedPush;
    try {
      parsedPush = new URL(pushUrl);
      if (
        parsedPush.origin !== senderOrigin ||
        parsedPush.pathname !== '/api/feeds/push' ||
        parsedPush.search ||
        parsedPush.hash ||
        parsedPush.username ||
        parsedPush.password
      ) {
        return { ok: false, error: 'Push URL must be the exact /api/feeds/push endpoint on this Notes origin.' };
      }
    } catch {
      return { ok: false, error: 'Invalid Push URL.' };
    }
    const { tokens, dcardConfig } = await getConfig();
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
    const nextDcardConfig = {
      ...dcardConfig,
      boards: nextBoards.length ? nextBoards : sameVault ? dcardConfig.boards : [...DEFAULT_DCARD_BOARDS],
      postsPerBoard: nextPostsPerBoard,
      autoSyncMinutes: nextAutoSync,
      vaultId: vaultId || null,
      spaceName: spaceName || (sameVault ? dcardConfig.spaceName : null),
      pushUrl: parsedPush.href,
    };
    await chrome.storage.local.set({
      tokens: nextTokens,
      dcardConfig: nextDcardConfig,
    });
    await syncDcardAlarm(nextDcardConfig.autoSyncMinutes);
    return {
      ok: true,
      configured: true,
      dcardVaultId: nextDcardConfig.vaultId,
      dcardSpaceName: nextDcardConfig.spaceName,
      dcardBoards: nextDcardConfig.boards,
      postsPerBoard: nextDcardConfig.postsPerBoard,
      autoSyncMinutes: nextDcardConfig.autoSyncMinutes,
    };
  }

  if (action === 'SYNC_DCARD_CONFIG') {
    const { tokens, dcardConfig } = await getConfig();
    if (!(tokens.dcard || '').trim()) {
      return { ok: false, missingToken: true, error: 'Dcard extension is not paired yet.' };
    }
    const vaultId = typeof payload.vaultId === 'string' ? payload.vaultId.trim().slice(0, 64) : '';
    if (dcardConfig.vaultId && dcardConfig.vaultId !== vaultId) {
      return { ok: false, error: 'Extension is paired to a different Dcard space.' };
    }
    const nextBoards = normalizeBoardList(payload.boards);
    const nextPostsPerBoard =
      typeof payload.postsPerBoard === 'number' && Number.isFinite(payload.postsPerBoard)
        ? Math.max(5, Math.min(40, Math.round(payload.postsPerBoard)))
        : dcardConfig.postsPerBoard;
    const nextAutoSync =
      typeof payload.autoSyncMinutes === 'number' && [0, 30, 60, 180].includes(payload.autoSyncMinutes)
        ? payload.autoSyncMinutes
        : dcardConfig.autoSyncMinutes;
    const spaceName = typeof payload.spaceName === 'string' && payload.spaceName.trim() ? payload.spaceName.trim().slice(0, 80) : dcardConfig.spaceName;
    const nextDcardConfig = {
      ...dcardConfig,
      boards: nextBoards.length ? nextBoards : dcardConfig.boards,
      postsPerBoard: nextPostsPerBoard,
      autoSyncMinutes: nextAutoSync,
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
    };
  }

  if (action === 'SYNC_DCARD_BOARDS') {
    const { dcardConfig } = await getConfig();
    const reqVaultId = typeof payload.vaultId === 'string' ? payload.vaultId.trim() : '';
    if (dcardConfig.vaultId && dcardConfig.vaultId !== reqVaultId) {
      return { ok: false, error: 'Extension is paired to a different Dcard space.' };
    }
    return syncDcardBoardsBackground({ ...payload, vaultId: reqVaultId });
  }

  if (action === 'SYNC_DCARD_POST') {
    const { dcardConfig } = await getConfig();
    const reqVaultId = typeof payload.vaultId === 'string' ? payload.vaultId.trim() : '';
    if (dcardConfig.vaultId && dcardConfig.vaultId !== reqVaultId) {
      return { ok: false, error: 'Extension is paired to a different Dcard space.' };
    }
    return syncDcardPostBackground({ ...payload, vaultId: reqVaultId });
  }

  if (action === 'SYNC_DCARD_POSTS_BATCH') {
    return syncDcardPostsBatchBackground(payload);
  }

  if (action === 'FETCH_DCARD_TOPIC') {
    return fetchDcardTopicBackground(payload);
  }

  return { ok: false, error: 'Unsupported bridge action.' };
}

chrome.runtime.onInstalled.addListener(async () => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: CONTEXT_MENU_ID,
      title: 'Save link/post to Notes',
      contexts: ['page', 'link', 'selection'],
    });
  });
  const { dcardConfig } = await getConfig();
  await syncDcardAlarm(dcardConfig.autoSyncMinutes);
});

chrome.runtime.onStartup?.addListener(async () => {
  const { dcardConfig } = await getConfig();
  await syncDcardAlarm(dcardConfig.autoSyncMinutes);
});

chrome.alarms?.onAlarm.addListener((alarm) => {
  if (alarm?.name === DCARD_ALARM_NAME) {
    void syncDcardBoardsBackground();
  }
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId !== CONTEXT_MENU_ID) return;
  const { pushUrl } = await getConfig();
  const base = originOf(pushUrl);
  const targetUrl = safeWebUrl(info.linkUrl) || safeWebUrl(info.pageUrl) || safeWebUrl(tab?.url);
  const params = new URLSearchParams();
  if (targetUrl) params.set('url', targetUrl);
  if (tab?.title) params.set('title', tab.title.slice(0, 240));
  if (info.selectionText) params.set('text', info.selectionText.slice(0, MAX_SELECTION_CHARS));
  await chrome.tabs.create({ url: `${base}/capture?${params.toString()}` });
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (sender?.id && sender.id !== chrome.runtime.id) return false;
  if (msg?.type === 'NOTES_PUSH_ITEMS' && typeof msg.platform === 'string' && Array.isArray(msg.items)) {
    void pushPlatformItems(msg.platform, msg.items)
      .then(sendResponse)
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
    void syncDcardBoardsBackground(msg)
      .then(sendResponse)
      .catch((err) => sendResponse({ ok: false, error: err instanceof Error ? err.message : 'Dcard sync error' }));
    return true;
  }
  if (msg?.type === 'NOTES_DCARD_PAGE_READY') {
    if (typeof sender?.frameId === 'number' && sender.frameId !== 0) {
      sendResponse({ ok: false });
      return false;
    }
    const tabUrl = sender?.tab?.url || sender?.url || '';
    if (/^https:\/\/(?:www\.|m\.)?dcard\.tw(?:\/|$)/i.test(tabUrl)) {
      void recordDcardVerification(false).finally(() => sendResponse({ ok: true }));
      return true;
    }
    sendResponse({ ok: false });
    return false;
  }
  if (msg?.type === 'NOTES_DCARD_UPDATE_ALARM') {
    void syncDcardAlarm(msg.autoSyncMinutes)
      .then(() => sendResponse({ ok: true }))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }
  return false;
});
