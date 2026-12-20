// Content script for Instagram, Threads, X, Facebook, and Dcard tabs.
// Supports both 1-click "Sync current tab" from the popup and optional passive auto-capture while scrolling.
(() => {
  const api = globalThis.NotesFeedExtractors;
  if (!api) return;

  const sentIds = new Set();
  const sentDcardMeta = new Map();
  const MAX_SENT_CACHE = 1000;
  const BASE_FLUSH_MS = 2500;
  const MAX_BACKOFF_MS = 60_000;
  let autoCapture = false;
  let autoPausedOnFatal = false;
  let errorStreak = 0;
  let flushTimer = null;
  let inFlight = false;
  let pendingAutoFlush = false;
  let observer = null;

  function remember(id) {
    if (sentIds.size >= MAX_SENT_CACHE) {
      const oldest = sentIds.values().next().value;
      if (oldest) {
        sentIds.delete(oldest);
        sentDcardMeta.delete(oldest);
      }
    }
    sentIds.add(id);
  }

  function recordDcardMeta(it) {
    const prev = sentDcardMeta.get(it.externalId) || {
      maxTextLen: 0,
      maxImgLen: 0,
      maxLikes: 0,
      maxCommCount: 0,
      seenFloors: new Set(),
    };
    const textLen = typeof it.text === 'string' ? it.text.length : 0;
    const imgLen = Array.isArray(it.images) ? it.images.length : 0;
    const likes = typeof it.dcardLikeCount === 'number' ? it.dcardLikeCount : 0;
    const commCount = typeof it.dcardCommentCount === 'number' ? it.dcardCommentCount : 0;
    prev.maxTextLen = Math.max(prev.maxTextLen, textLen);
    prev.maxImgLen = Math.max(prev.maxImgLen, imgLen);
    prev.maxLikes = Math.max(prev.maxLikes, likes);
    prev.maxCommCount = Math.max(prev.maxCommCount, commCount);
    if (Array.isArray(it.dcardComments)) {
      for (const c of it.dcardComments) {
        if (typeof c?.floor === 'number') prev.seenFloors.add(c.floor);
      }
    }
    sentDcardMeta.set(it.externalId, prev);
  }

  function shouldSendItem(it) {
    if (!sentIds.has(it.externalId)) return true;
    if (it.platform !== 'dcard') return false;
    const prev = sentDcardMeta.get(it.externalId);
    if (!prev) return true;
    const textLen = typeof it.text === 'string' ? it.text.length : 0;
    const imgLen = Array.isArray(it.images) ? it.images.length : 0;
    const likes = typeof it.dcardLikeCount === 'number' ? it.dcardLikeCount : 0;
    const commCount = typeof it.dcardCommentCount === 'number' ? it.dcardCommentCount : 0;
    if (textLen > prev.maxTextLen + 20) return true;
    if (imgLen > prev.maxImgLen) return true;
    if (likes > prev.maxLikes) return true;
    if (commCount > prev.maxCommCount) return true;
    if (Array.isArray(it.dcardComments)) {
      for (const c of it.dcardComments) {
        if (typeof c?.floor === 'number' && !prev.seenFloors.has(c.floor)) return true;
      }
    }
    return false;
  }

  function scanAndSend(forceAll) {
    if (inFlight && !forceAll) {
      pendingAutoFlush = true;
      return Promise.resolve({ skippedInFlight: true });
    }
    const skipIds = forceAll ? null : sentIds;
    const { platform, items } = api.extractPostsForDocument(document, location.href, skipIds);
    if (!platform || !items.length) return Promise.resolve({ platform, found: 0, imported: 0, updated: 0, skipped: 0 });
    const batch = forceAll ? items : items.filter(shouldSendItem);
    if (!batch.length) return Promise.resolve({ platform, found: items.length, imported: 0, updated: 0, skipped: items.length });

    inFlight = true;
    return new Promise((resolve) => {
      chrome.runtime.sendMessage({ type: 'NOTES_PUSH_ITEMS', platform, items: batch }, (res) => {
        inFlight = false;
        if (chrome.runtime.lastError) {
          errorStreak = Math.min(errorStreak + 1, 6);
          resolve({ platform, found: items.length, error: chrome.runtime.lastError.message });
          return;
        }
        if (res && !res.error) {
          errorStreak = 0;
          autoPausedOnFatal = false;
          const rejected = new Set(Array.isArray(res.rejectedExternalIds) ? res.rejectedExternalIds : []);
          for (const it of batch) {
            if (!rejected.has(it.externalId)) {
              remember(it.externalId);
              if (it.platform === 'dcard') {
                recordDcardMeta(it);
              }
            }
          }
        } else {
          errorStreak = Math.min(errorStreak + 1, 6);
          if (res?.fatal && !forceAll) {
            autoPausedOnFatal = true;
          }
        }
        resolve({ platform, found: items.length, ...(res || {}) });
        if (pendingAutoFlush && autoCapture && !autoPausedOnFatal) {
          pendingAutoFlush = false;
          scheduleAutoFlush();
        }
      });
    });
  }

  // Throttle (not debounce) so busy SPAs with constant DOM mutations never starve auto-capture or churn timers.
  function scheduleAutoFlush() {
    if (!autoCapture || autoPausedOnFatal || flushTimer !== null) return;
    const delay = errorStreak > 0 ? Math.min(BASE_FLUSH_MS * 2 ** errorStreak, MAX_BACKOFF_MS) : BASE_FLUSH_MS;
    flushTimer = setTimeout(() => {
      flushTimer = null;
      void scanAndSend(false);
    }, delay);
  }

  function setAutoCapture(enabled) {
    autoCapture = !!enabled;
    if (autoCapture && !observer) {
      observer = new MutationObserver(() => scheduleAutoFlush());
      observer.observe(document.body || document.documentElement, { childList: true, subtree: true });
      window.addEventListener('scroll', scheduleAutoFlush, { passive: true });
      scheduleAutoFlush();
    } else if (!autoCapture && observer) {
      observer.disconnect();
      observer = null;
      window.removeEventListener('scroll', scheduleAutoFlush);
      if (flushTimer !== null) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
      pendingAutoFlush = false;
    }
  }

  function refreshAutoSetting() {
    const platform = api.detectPlatformFromUrl(location.href);
    if (!platform) return;
    chrome.storage.local.get(['autoCapture'], (data) => {
      const map = data?.autoCapture || {};
      setAutoCapture(!!map[platform]);
    });
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type === 'NOTES_SYNC_NOW') {
      void scanAndSend(true).then(sendResponse);
      return true;
    }
    if (msg?.type === 'NOTES_SCAN_PREVIEW') {
      const { platform, items } = api.extractPostsForDocument(document, location.href);
      sendResponse({ platform, count: items.length });
      return false;
    }
    return false;
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes.tokens || changes.pushUrl) {
      // Resume auto-capture once the user fixes their token or server URL.
      autoPausedOnFatal = false;
      errorStreak = 0;
      if (autoCapture) scheduleAutoFlush();
    }
    if (changes.autoCapture) refreshAutoSetting();
  });

  refreshAutoSetting();
})();
