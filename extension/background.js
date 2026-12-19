// Manifest V3 service worker for Notes Social Feed Bridge.
// Handles authenticated batch pushes to POST /api/feeds/push and a right-click "Save to Notes" menu.

const DEFAULT_PUSH_URL = 'https://notes-app.yuncheng-dev.workers.dev/api/feeds/push';
const ALLOWED_PLATFORMS = new Set(['instagram', 'threads', 'x', 'facebook', 'dcard']);
const MAX_BATCH = 40;
const FETCH_TIMEOUT_MS = 15_000;
const MAX_SELECTION_CHARS = 2000;
const CONTEXT_MENU_ID = 'notes-save-to-capture';

let statsQueue = Promise.resolve();

async function getConfig() {
  const data = await chrome.storage.local.get(['pushUrl', 'tokens']);
  return {
    pushUrl: (data.pushUrl || DEFAULT_PUSH_URL).trim(),
    tokens: data.tokens || {},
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

async function pushPlatformItems(platform, items) {
  if (!ALLOWED_PLATFORMS.has(platform)) {
    return { error: 'Unsupported platform.', fatal: true };
  }
  const { pushUrl, tokens } = await getConfig();
  const token = (tokens[platform] || '').trim();
  if (!token) {
    return {
      error: `No Push Bridge token configured for ${platform}. Open extension settings to paste one.`,
      fatal: true,
    };
  }
  let parsedUrl;
  try {
    parsedUrl = new URL(pushUrl);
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
        signal: typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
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
    totalImported: Number(prev.totalImported || 0) + totalImported,
    lastError: totalRejected > 0 ? `${totalRejected} item(s) could not be saved` : null,
  }));
  return {
    imported: totalImported,
    updated: totalUpdated,
    skipped: totalSkipped,
    rejected: totalRejected,
    rejectedExternalIds,
  };
}

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: CONTEXT_MENU_ID,
      title: 'Save link/post to Notes',
      contexts: ['page', 'link', 'selection'],
    });
  });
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
  return false;
});
