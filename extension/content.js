// Content script for Instagram, Threads, X, Facebook, and Dcard tabs.
// Dcard v0.10.0 architecture:
// - Passively captures Dcard's OWN SPA JSON responses via `dcard-passive-hook.js` (0 extra requests to Dcard).
// - Uses slow, human-paced SPA-clicking FIRST for boards & posts so Dcard's own frontend loads them naturally.
// - Enforces a strict global API pacer (min 3.5s gap), hard 2-call cap on explicit post opens (0 extra
//   popular/pinned/quoted/persona fan-out), and immediate full-stop on HTTP 429 rate limits.
(() => {
  if (globalThis.__notesFeedContentLoaded) return;
  const api = globalThis.NotesFeedExtractors;
  if (!api) return;
  globalThis.__notesFeedContentLoaded = true;

  const PASSIVE_CHANNEL = 'notes-dcard-passive';
  const PASSIVE_READY_CHANNEL = 'notes-dcard-passive-ready';
  const MAX_PASSIVE_PUSH_QUEUE = 200;
  const sentIds = new Set();
  const sentDcardMeta = new Map();
  const MAX_SENT_CACHE = 1000;
  const BASE_FLUSH_MS = 15000;
  const PASSIVE_FLUSH_MS = 15000;
  // A post someone is looking at is sent sooner: they may be waiting for its comments in the app. In a hidden tab the
  // background asks for it too, so it isn't sent early as well.
  const OPEN_POST_FLUSH_MS = 1500;
  const MAX_BACKOFF_MS = 60_000;
  const API_TIMEOUT_MS = 10_000;
  const MIN_API_GAP_MS = 3500;
  const COMMENTS_API_GAP_MS = 5500;
  const PASSIVE_RATE_LIMIT_MS = 45 * 60_000;
  const PASSIVE_VERIFY_DEBOUNCE_MS = 5000;
  const PASSIVE_BOARD_TTL_MS = 30 * 60_000;
  const PASSIVE_POST_TTL_MS = 30 * 60_000;
  const PASSIVE_FRESH_BOARD_MS = 90_000;
  const MAX_PASSIVE_BOARDS = 20;
  const MAX_PASSIVE_POSTS = 150;
  const MAX_PASSIVE_TOPICS = 20;

  let autoCapture = false;
  let dcardPassiveEnabled = false;
  let passiveReadySent = false;
  let autoPausedOnFatal = false;
  let errorStreak = 0;
  let flushTimer = null;
  let passiveFlushTimer = null;
  let inFlight = false;
  let pendingAutoFlush = false;
  let observer = null;
  let lastApiCallAt = 0;
  let lastPassiveRateLimitAt = 0;
  let lastPassiveVerifyAt = 0;
  let lastPassiveVerifySentAt = 0;
  let pageChallengeSent = false;
  let syncedRateLimitedUntil = 0;
  // Remembers which Dcard subcomment endpoint succeeded in this session so we never spam 404 retries on a dead path.
  let workingSubcommentMode = null;
  // Tracks a background SPA post modal kept open briefly between Phase 1 (post) and Phase 2 (comments) so Dcard's own SPA comments land passively.
  let pendingSpaModal = null; // { postId, prevHref, openedAt, timer }

  // Bounded in-memory caches populated passively from Dcard's own SPA network responses (0 extra requests).
  const passiveBoards = new Map(); // forum -> { items, at }
  const passivePosts = new Map(); // postId -> { post, commentsByFloor, popularFloors, subCommentsByParent, at, commentsAt, chronologicalCommentsAt }
  // `chronologicalCommentsAt` is when the first page of all comments came, by age or, as Dcard now sorts most posts, by likes.
  const passiveTopics = new Map(); // topicLower -> { items, at }
  const passivePushQueue = new Map(); // externalId -> item

  let contextInvalidated = false;

  function isExtensionAlive() {
    if (contextInvalidated) return false;
    try {
      if (typeof chrome !== 'undefined' && chrome?.runtime?.id) return true;
    } catch {
      // ignore
    }
    contextInvalidated = true;
    teardownOnInvalidation();
    return false;
  }

  function teardownOnInvalidation() {
    autoCapture = false;
    dcardPassiveEnabled = false;
    autoPausedOnFatal = true;
    passivePushQueue.clear();
    if (observer) {
      observer.disconnect();
      observer = null;
    }
    try {
      window.removeEventListener('scroll', scheduleAutoFlush);
    } catch {
      // ignore
    }
    if (flushTimer !== null) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    if (passiveFlushTimer !== null) {
      clearTimeout(passiveFlushTimer);
      passiveFlushTimer = null;
    }
    if (pendingSpaModal?.timer) {
      clearTimeout(pendingSpaModal.timer);
      pendingSpaModal = null;
    }
  }

  function safeSendRuntimeMessage(message, onReply) {
    if (!isExtensionAlive()) {
      if (typeof onReply === 'function') onReply(null, 'Extension context invalidated');
      return;
    }
    try {
      chrome.runtime.sendMessage(message, (res) => {
        let lastErr = null;
        try {
          lastErr = chrome.runtime?.lastError?.message || null;
        } catch (err) {
          lastErr = err instanceof Error ? err.message : 'Extension context invalidated';
        }
        if (lastErr && /context invalidated/i.test(lastErr)) {
          contextInvalidated = true;
          teardownOnInvalidation();
        }
        if (typeof onReply === 'function') onReply(res, lastErr);
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Extension context invalidated';
      if (/context invalidated/i.test(msg)) {
        contextInvalidated = true;
        teardownOnInvalidation();
      }
      if (typeof onReply === 'function') onReply(null, msg);
    }
  }

  function isGenericAnon(author) {
    const clean = String(author || '').trim().toLowerCase();
    return !clean || clean === '匿名' || clean === 'anonymous' || clean === 'dcard';
  }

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

  function countExternalUrls(text) {
    return (String(text || '').match(/https?:\/\/[^\s<>"']+/gi) || []).length;
  }

  function recordDcardMeta(it) {
    const prev = sentDcardMeta.get(it.externalId) || {
      maxTextLen: 0,
      maxLinkCount: 0,
      maxImgLen: 0,
      maxLikes: 0,
      maxCommCount: 0,
      maxCollections: 0,
      maxImpressions: 0,
      hasRealAuthor: false,
      hasAvatar: false,
      hasTopics: false,
      hasQuoted: false,
      hasDetailSynced: false,
      seenFloors: new Set(),
      subCountsByFloor: new Map(),
    };
    const textLen = typeof it.text === 'string' ? it.text.length : 0;
    const linkCount = countExternalUrls(it.text);
    const imgLen = Array.isArray(it.images) ? it.images.length : 0;
    const likes = typeof it.dcardLikeCount === 'number' ? it.dcardLikeCount : 0;
    const commCount = typeof it.dcardCommentCount === 'number' ? it.dcardCommentCount : 0;
    const collections = typeof it.dcardCollectionCount === 'number' ? it.dcardCollectionCount : 0;
    const impressions = typeof it.dcardImpressions === 'number' ? it.dcardImpressions : 0;
    prev.maxTextLen = Math.max(prev.maxTextLen, textLen);
    prev.maxLinkCount = Math.max(prev.maxLinkCount, linkCount);
    prev.maxImgLen = Math.max(prev.maxImgLen, imgLen);
    prev.maxLikes = Math.max(prev.maxLikes, likes);
    prev.maxCommCount = Math.max(prev.maxCommCount, commCount);
    prev.maxCollections = Math.max(prev.maxCollections, collections);
    prev.maxImpressions = Math.max(prev.maxImpressions, impressions);
    if (!isGenericAnon(it.author)) prev.hasRealAuthor = true;
    if (typeof it.dcardAuthorAvatar === 'string' && it.dcardAuthorAvatar.startsWith('https://')) prev.hasAvatar = true;
    if (Array.isArray(it.dcardTopics) && it.dcardTopics.length > 0) prev.hasTopics = true;
    if (Array.isArray(it.dcardQuotedPosts) && it.dcardQuotedPosts.length > 0) prev.hasQuoted = true;
    if (typeof it.dcardDetailSyncedAt === 'number' && it.dcardDetailSyncedAt > 0) prev.hasDetailSynced = true;
    if (Array.isArray(it.dcardComments)) {
      for (const c of it.dcardComments) {
        if (typeof c?.floor === 'number') {
          prev.seenFloors.add(c.floor);
          const subLen = Array.isArray(c.subComments) ? c.subComments.length : 0;
          if (subLen > (prev.subCountsByFloor.get(c.floor) || 0)) {
            prev.subCountsByFloor.set(c.floor, subLen);
          }
        }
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
    const linkCount = countExternalUrls(it.text);
    const imgLen = Array.isArray(it.images) ? it.images.length : 0;
    const likes = typeof it.dcardLikeCount === 'number' ? it.dcardLikeCount : 0;
    const commCount = typeof it.dcardCommentCount === 'number' ? it.dcardCommentCount : 0;
    const collections = typeof it.dcardCollectionCount === 'number' ? it.dcardCollectionCount : 0;
    const impressions = typeof it.dcardImpressions === 'number' ? it.dcardImpressions : 0;
    if (!prev.hasDetailSynced && typeof it.dcardDetailSyncedAt === 'number' && it.dcardDetailSyncedAt > 0) return true;
    if (!prev.hasRealAuthor && !isGenericAnon(it.author)) return true;
    if (!prev.hasAvatar && typeof it.dcardAuthorAvatar === 'string' && it.dcardAuthorAvatar.startsWith('https://')) return true;
    if (!prev.hasTopics && Array.isArray(it.dcardTopics) && it.dcardTopics.length > 0) return true;
    if (!prev.hasQuoted && Array.isArray(it.dcardQuotedPosts) && it.dcardQuotedPosts.length > 0) return true;
    if (linkCount > (prev.maxLinkCount || 0)) return true;
    if (textLen > prev.maxTextLen && (prev.maxTextLen <= 420 || textLen > prev.maxTextLen + 20)) return true;
    if (imgLen > prev.maxImgLen) return true;
    if (likes >= prev.maxLikes + Math.max(20, Math.ceil(prev.maxLikes * 0.2))) return true;
    if (commCount >= prev.maxCommCount + 5) return true;
    if (collections >= prev.maxCollections + Math.max(10, Math.ceil(prev.maxCollections * 0.25))) return true;
    if (impressions >= prev.maxImpressions + Math.max(500, Math.ceil(prev.maxImpressions * 0.5))) return true;
    if (Array.isArray(it.dcardComments)) {
      for (const c of it.dcardComments) {
        if (typeof c?.floor === 'number') {
          if (!prev.seenFloors.has(c.floor)) return true;
          const subLen = Array.isArray(c.subComments) ? c.subComments.length : 0;
          if (subLen > (prev.subCountsByFloor.get(c.floor) || 0)) return true;
        }
      }
    }
    return false;
  }

  function isCloudflareChallengePage(doc) {
    return typeof api.isCloudflareChallengeDocument === 'function'
      ? api.isCloudflareChallengeDocument(doc)
      : false;
  }

  function openPostTitle() {
    const heading = typeof api.findOpenDcardPostHeading === 'function' ? api.findOpenDcardPostHeading(document) : null;
    return (heading?.textContent || '').trim();
  }

  function isRateLimitedRecently() {
    const nowMs = Date.now();
    return (
      (lastPassiveRateLimitAt > 0 && nowMs - lastPassiveRateLimitAt < PASSIVE_RATE_LIMIT_MS) ||
      (syncedRateLimitedUntil > nowMs)
    );
  }

  function notifyPassiveRateLimit(status = 429, meta = null) {
    lastPassiveRateLimitAt = Date.now();
    safeSendRuntimeMessage({
      type: 'NOTES_DCARD_PASSIVE_RATE_LIMIT',
      status,
      ...(meta?.endpointKind ? { endpointKind: meta.endpointKind } : {}),
      ...(meta?.postId ? { postId: meta.postId } : {}),
      ...(meta?.forum ? { forum: meta.forum } : {}),
      ...(meta?.topic ? { topic: meta.topic } : {}),
    });
  }

  function notifyPassiveVerify(meta = null) {
    const nowMs = Date.now();
    lastPassiveVerifyAt = nowMs;
    if (nowMs - lastPassiveVerifySentAt < PASSIVE_VERIFY_DEBOUNCE_MS) return;
    lastPassiveVerifySentAt = nowMs;
    safeSendRuntimeMessage({
      type: 'NOTES_DCARD_PASSIVE_VERIFY',
      status: Number(meta?.status) || 403,
      ...(meta?.endpointKind ? { endpointKind: meta.endpointKind } : {}),
      ...(meta?.postId ? { postId: meta.postId } : {}),
      ...(meta?.forum ? { forum: meta.forum } : {}),
      ...(meta?.topic ? { topic: meta.topic } : {}),
      ...(meta?.htmlResponse ? { htmlResponse: true } : {}),
    });
  }

  function makePageChallengeResult() {
    return {
      ok: false,
      needsVerification: true,
      pageChallenge: true,
      source: 'dom',
      ...(pageChallengeSent ? { alreadyLoggedVerify: true } : {}),
      error: 'Dcard requires browser verification — open www.dcard.tw in a tab once and try again.',
    };
  }

  /** Gently nudges Dcard's open post modal or page scroll so Dcard's own React lazy-loader fetches comments passively. */
  function nudgeDcardCommentsScroll() {
    try {
      const dialog = document.querySelector('[role="dialog"]');
      if (dialog) {
        const candidates = [dialog, ...Array.from(dialog.querySelectorAll('div'))];
        const scroller = candidates.find((el) => {
          const h = el.clientHeight || 0;
          const sh = el.scrollHeight || 0;
          return h > 180 && sh > h + 80;
        });
        if (scroller) {
          const target = Math.min(scroller.scrollHeight, Math.max(scroller.scrollTop + 650, 700));
          scroller.scrollTop = target;
          scroller.dispatchEvent(new Event('scroll', { bubbles: true }));
          return;
        }
      }
      const target = Math.min(document.documentElement?.scrollHeight || 1600, Math.max(window.scrollY + 650, 700));
      window.scrollTo({ top: target, behavior: 'auto' });
    } catch {
      // ignore scroll errors
    }
  }

  function currentDcardBoardAlias() {
    try {
      const path = location.pathname || '';
      const forumMatch = path.match(/^\/f\/([a-z0-9_]{1,40})(?:\/(?:p\/\d+.*)?)?\/?$/i);
      if (forumMatch && !path.includes('/p/')) return forumMatch[1].toLowerCase();
      if (path === '/f' || path === '/f/' || path === '/') return 'trending';
    } catch {
      // ignore
    }
    return '';
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function jitteredSleep(minMs, maxMs) {
    const lo = Math.max(0, Number(minMs) || 0);
    const hi = Math.max(lo, Number(maxMs) || lo);
    const delay = lo + Math.floor(Math.random() * (hi - lo + 1));
    return sleep(delay);
  }

  function setBoundedMap(map, key, val, maxEntries) {
    if (map.size >= maxEntries && !map.has(key)) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) map.delete(oldest);
    }
    map.set(key, val);
  }

  /** Orders comments pinned → popular (explicit or high-like fallback) → chronological floor. */
  function buildOrderedDcardComments(rawPost, commentsList, popularFloorSet = null) {
    const pinnedId =
      rawPost?.pinnedCommentId !== undefined && rawPost?.pinnedCommentId !== null
        ? String(rawPost.pinnedCommentId).trim()
        : '';
    const byFloor = new Map();
    const ordered = [];
    const addComment = (c, flags = {}) => {
      if (!c || typeof c !== 'object') return;
      const fl = Number(c.floor);
      if (!Number.isInteger(fl) || fl < 1) return;
      const isPinned =
        !!flags.__isPinned ||
        c.pinned === true ||
        c.isPinned === true ||
        (!!pinnedId && c.id !== undefined && String(c.id) === pinnedId);
      const isPop = !!flags.__isPopular || c.__isPopular === true || c.isPopular === true || !!popularFloorSet?.has(fl);
      const existing = byFloor.get(fl);
      if (!existing) {
        const entry = { ...c, ...(isPinned ? { __isPinned: true } : {}), ...(isPop ? { __isPopular: true } : {}) };
        byFloor.set(fl, entry);
        ordered.push(entry);
      } else {
        if (isPop) existing.__isPopular = true;
        if (isPinned) existing.__isPinned = true;
        if (Array.isArray(c.__subComments) && c.__subComments.length && !existing.__subComments?.length) {
          existing.__subComments = c.__subComments;
        }
      }
    };
    if (rawPost?.pinnedComment && typeof rawPost.pinnedComment === 'object') {
      addComment(rawPost.pinnedComment, { __isPinned: true });
    }
    for (const c of commentsList) addComment(c);

    // If no explicit popular list was captured, gently mark the top high-like comments locally (0 extra API calls).
    if (!ordered.some((c) => c.__isPopular)) {
      const highLike = ordered
        .filter((c) => !c.__isPinned && Number(c.likeCount || 0) >= 10)
        .sort((a, b) => (Number(b.likeCount) || 0) - (Number(a.likeCount) || 0))
        .slice(0, 3);
      for (const c of highLike) c.__isPopular = true;
    }

    ordered.sort((a, b) => {
      const pA = a.__isPinned || a.pinned || a.isPinned ? 2 : a.__isPopular || a.isPopular ? 1 : 0;
      const pB = b.__isPinned || b.pinned || b.isPinned ? 2 : b.__isPopular || b.isPopular ? 1 : 0;
      if (pA !== pB) return pB - pA;
      return (Number(a.floor) || 0) - (Number(b.floor) || 0);
    });
    return ordered;
  }

  function buildPassivePostItem(entry, fallbackForum = '') {
    if (!entry?.post || typeof entry.post !== 'object') return null;
    const rawComments = [];
    for (const c of entry.commentsByFloor.values()) {
      const cid = c.id !== undefined && c.id !== null ? String(c.id).trim() : '';
      const subs = cid && entry.subCommentsByParent.has(cid) ? entry.subCommentsByParent.get(cid) : null;
      rawComments.push(subs ? { ...c, __subComments: subs } : c);
    }
    const ordered = buildOrderedDcardComments(entry.post, rawComments, entry.popularFloors);
    const item = api.extractDcardApiPost(entry.post, ordered.length ? ordered : null, fallbackForum, null);
    if (!item) return null;
    // Only stamp `dcardDetailSyncedAt` once a first page of all comments (not just popular/subcomments) resolved, or the post has 0 comments.
    const hasResolvedComments = (entry.chronologicalCommentsAt || 0) > 0 || entry.post.commentCount === 0;
    return {
      ...item,
      ...(hasResolvedComments ? { dcardDetailSyncedAt: entry.chronologicalCommentsAt || entry.at || Date.now() } : {}),
    };
  }

  /** Chrome drops the reply, not what was sent, when the page is kept for the Back button. */
  function isReplyDropped(errMsg) {
    return /back\/forward cache/i.test(errMsg);
  }

  function flushPassivePushQueue() {
    passiveFlushTimer = null;
    if (!dcardPassiveEnabled || autoPausedOnFatal || passivePushQueue.size === 0) return;
    if (inFlight) {
      passiveFlushTimer = setTimeout(flushPassivePushQueue, PASSIVE_FLUSH_MS);
      return;
    }
    const candidates = [...passivePushQueue.values()];
    passivePushQueue.clear();
    const batch = candidates.filter(shouldSendItem);
    if (!batch.length) return;

    if (!isExtensionAlive()) return;
    inFlight = true;
    safeSendRuntimeMessage({ type: 'NOTES_PUSH_ITEMS', platform: 'dcard', items: batch, source: 'passive' }, (res, errMsg) => {
      inFlight = false;
      if (errMsg) {
        if (!isReplyDropped(errMsg)) errorStreak = Math.min(errorStreak + 1, 6);
        return;
      }
      if (res && !res.error) {
        errorStreak = 0;
        autoPausedOnFatal = false;
        const rejected = new Set(Array.isArray(res.rejectedExternalIds) ? res.rejectedExternalIds : []);
        for (const it of batch) {
          if (!rejected.has(it.externalId)) {
            remember(it.externalId);
            recordDcardMeta(it);
          }
        }
      } else {
        errorStreak = Math.min(errorStreak + 1, 6);
        if (res?.fatal) autoPausedOnFatal = true;
      }
      if (passivePushQueue.size > 0 && dcardPassiveEnabled && !autoPausedOnFatal && isExtensionAlive()) {
        schedulePassivePush(typeof res?.retryAfterMs === 'number' ? res.retryAfterMs : 0);
      }
    });
  }

  function sendOpenPostSoon() {
    if (document.visibilityState !== 'visible' || errorStreak > 0 || passiveFlushTimer === null) return;
    clearTimeout(passiveFlushTimer);
    passiveFlushTimer = setTimeout(flushPassivePushQueue, OPEN_POST_FLUSH_MS);
  }

  /** Hiding a tab also comes before closing or reloading it, when the timer would never run. */
  function sendBeforeLeaving() {
    if (document.visibilityState !== 'hidden' || errorStreak > 0 || passiveFlushTimer === null) return;
    if (inFlight) {
      // A copy, in case the tab is closing. The timer still sends these, as the server may drop one of two sends at once.
      const batch = [...passivePushQueue.values()].filter(shouldSendItem);
      if (batch.length) safeSendRuntimeMessage({ type: 'NOTES_PUSH_ITEMS', platform: 'dcard', items: batch, source: 'passive' });
      return;
    }
    clearTimeout(passiveFlushTimer);
    flushPassivePushQueue();
  }

  function schedulePassivePush(minDelayMs = 0) {
    if (!dcardPassiveEnabled || autoPausedOnFatal || passiveFlushTimer !== null) return;
    const baseDelay = errorStreak > 0 ? Math.min(PASSIVE_FLUSH_MS * 2 ** errorStreak, MAX_BACKOFF_MS) : PASSIVE_FLUSH_MS;
    const extraDelay = typeof minDelayMs === 'number' && Number.isFinite(minDelayMs) ? minDelayMs : 0;
    const delay = Math.max(baseDelay, extraDelay);
    passiveFlushTimer = setTimeout(flushPassivePushQueue, delay);
  }

  function queuePassivePushItems(items) {
    if (!dcardPassiveEnabled || autoPausedOnFatal) return;
    if (!Array.isArray(items) || !items.length) return;
    let added = false;
    for (const it of items) {
      if (!it?.externalId) continue;
      if (!shouldSendItem(it)) continue;
      if (passivePushQueue.size >= MAX_PASSIVE_PUSH_QUEUE && !passivePushQueue.has(it.externalId)) {
        const oldest = passivePushQueue.keys().next().value;
        if (oldest !== undefined) passivePushQueue.delete(oldest);
      }
      passivePushQueue.set(it.externalId, it);
      added = true;
    }
    if (added) {
      schedulePassivePush();
    }
  }

  /** Takes the post and comments that came inside its page as if Dcard had asked for each. */
  function handlePostPage(postId, bytes) {
    const page = typeof api.extractDcardFlightPost === 'function' ? api.extractDcardFlightPost(bytes, postId) : null;
    if (!page) return;
    handlePassiveMessage({ kind: 'post', postId, data: page.post });
    if (page.comments.length) handlePassiveMessage({ kind: 'comments', postId, data: page.comments });
    sendOpenPostSoon();
  }

  function readOpenedPostPage() {
    const open = typeof api.parseDcardPostHref === 'function' ? api.parseDcardPostHref(location.href, location.href) : null;
    if (open?.postId && typeof api.readPageFlightBytes === 'function') {
      handlePostPage(open.postId, api.readPageFlightBytes(document));
    }
  }

  function handlePassiveMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.kind === 'page') {
      handlePostPage(String(msg.postId || ''), msg.bytes);
      return;
    }
    // Dcard's newer comment addresses wrap the list: { items, nextKey }.
    if (msg.kind === 'comments' && Array.isArray(msg.data?.items)) msg = { ...msg, data: msg.data.items };
    if (msg.kind === 'rate_limit') {
      notifyPassiveRateLimit(msg.status || 429, msg);
      return;
    }
    if (msg.kind === 'verify') {
      notifyPassiveVerify(msg);
      return;
    }

    const nowMs = Date.now();
    if (msg.kind === 'board' && Array.isArray(msg.data)) {
      const forum = String(msg.forum || 'trending').trim().toLowerCase() || 'trending';
      const sortKey = msg.popular === false ? 'latest' : 'popular';
      const items = msg.data
        .map((post) => api.extractDcardApiPost(post, null, forum === 'trending' ? '' : forum))
        .filter(Boolean);
      if (items.length > 0) {
        // Only cache non-paginated top-of-board responses, and never let a tiny pinned/widget subset (<5 items)
        // overwrite a fresh larger board snapshot.
        if (!msg.paginated) {
          const boardKey = `${forum}:${sortKey}`;
          const prev = passiveBoards.get(boardKey);
          const prevIsFreshLarger =
            prev && nowMs - prev.at < PASSIVE_FRESH_BOARD_MS && prev.items.length >= 5 && items.length < 5;
          if (!prevIsFreshLarger) {
            setBoundedMap(passiveBoards, boardKey, { items, at: nowMs }, MAX_PASSIVE_BOARDS);
          }
        }
        queuePassivePushItems(items);
      }
      return;
    }

    if (msg.kind === 'post' && msg.data && typeof msg.data === 'object' && !Array.isArray(msg.data)) {
      const postId = String(msg.postId || msg.data.id || '').trim();
      if (!/^\d{6,15}$/.test(postId)) return;
      const existing = passivePosts.get(postId) || {
        post: null,
        commentsByFloor: new Map(),
        popularFloors: new Set(),
        subCommentsByParent: new Map(),
        at: nowMs,
        commentsAt: 0,
        chronologicalCommentsAt: 0,
      };
      existing.post = msg.data;
      existing.at = nowMs;
      setBoundedMap(passivePosts, postId, existing, MAX_PASSIVE_POSTS);
      const item = buildPassivePostItem(existing);
      if (item) queuePassivePushItems([item]);
      return;
    }

    if (msg.kind === 'comments' && Array.isArray(msg.data)) {
      const postId = String(msg.postId || '').trim();
      if (!/^\d{6,15}$/.test(postId)) return;
      const existing = passivePosts.get(postId) || {
        post: null,
        commentsByFloor: new Map(),
        popularFloors: new Set(),
        subCommentsByParent: new Map(),
        at: nowMs,
        commentsAt: 0,
        chronologicalCommentsAt: 0,
      };
      const parentId = typeof msg.parentId === 'string' ? msg.parentId.trim() : '';
      if (parentId) {
        existing.subCommentsByParent.set(parentId, msg.data);
      } else {
        for (const c of msg.data) {
          if (!c || typeof c !== 'object') continue;
          const fl = Number(c.floor);
          if (!Number.isInteger(fl) || fl < 1) continue;
          existing.commentsByFloor.set(fl, c);
          if (msg.popular) existing.popularFloors.add(fl);
        }
        if (!msg.popular && !msg.paginated) {
          existing.chronologicalCommentsAt = nowMs;
        }
      }
      existing.commentsAt = nowMs;
      setBoundedMap(passivePosts, postId, existing, MAX_PASSIVE_POSTS);
      if (existing.post) {
        const item = buildPassivePostItem(existing);
        if (item) queuePassivePushItems([item]);
      }
      return;
    }

    if (msg.kind === 'topic' && Array.isArray(msg.data)) {
      const topic = String(msg.topic || '').trim().toLowerCase();
      if (!topic) return;
      const rawItems = msg.data.map((post) => api.extractDcardApiPost(post, null, '')).filter(Boolean);
      const items = api.normalizeExtractedItems(rawItems);
      if (items.length > 0) {
        setBoundedMap(passiveTopics, topic, { items, at: nowMs }, MAX_PASSIVE_TOPICS);
      }
    }
  }

  if (api.detectPlatformFromUrl(location.href) === 'dcard') {
    window.addEventListener('message', (ev) => {
      if (ev.source !== window || ev.origin !== location.origin) return;
      const data = ev.data;
      if (!data || data.channel !== PASSIVE_CHANNEL) return;
      handlePassiveMessage(data);
    });
    document.addEventListener('visibilitychange', sendBeforeLeaving);
    // PASSIVE_READY_CHANNEL is posted inside refreshAutoSetting() once `dcardPassiveEnabled` is read from storage
    // so startup preReadyQueue replays are never dropped while `dcardPassiveEnabled` is still false.
  }

  /**
   * Strictly paced same-origin JSON fetch used ONLY as a rare interactive fallback when a post/subcomment
   * isn't already captured passively or clickable on screen. Respects MIN_API_GAP_MS and halts on 429.
   */
  async function fetchDcardApiJson(path, opts = {}) {
    if (isRateLimitedRecently()) {
      return { ok: false, blocked: true, rateLimited: true, status: 429 };
    }
    const minGapMs = Math.max(MIN_API_GAP_MS, Number(opts.minGapMs) || MIN_API_GAP_MS);
    const elapsed = Date.now() - lastApiCallAt;
    if (lastApiCallAt > 0 && elapsed < minGapMs) {
      await jitteredSleep(minGapMs - elapsed, minGapMs - elapsed + 900);
    }
    if (isRateLimitedRecently()) {
      return { ok: false, blocked: true, rateLimited: true, status: 429 };
    }
    lastApiCallAt = Date.now();
    try {
      const res = await fetch(path, {
        credentials: 'include',
        headers: { Accept: 'application/json' },
        signal:
          typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
            ? AbortSignal.timeout(API_TIMEOUT_MS)
            : undefined,
      });
      if (res.status === 429) {
        notifyPassiveRateLimit(429);
        return { ok: false, blocked: true, rateLimited: true, status: 429 };
      }
      if (res.status === 404 || res.status === 410) {
        return { ok: false, notFound: true, status: res.status };
      }
      const ct = (res.headers.get('content-type') || '').toLowerCase();
      const cfMitigated = (res.headers.get('cf-mitigated') || '').toLowerCase();
      const isJson = ct.includes('json');
      const isHtml = ct.includes('text/html');
      const hasCfChallenge = cfMitigated.includes('challenge');
      if (hasCfChallenge || (isHtml && res.status >= 200)) {
        return {
          ok: false,
          blocked: true,
          status: res.status,
          ...(isHtml ? { htmlResponse: true } : {}),
          error: isHtml
            ? `Dcard returned Cloudflare challenge HTML (HTTP ${res.status})`
            : `Dcard Cloudflare verification triggered (HTTP ${res.status})`,
        };
      }
      if ((res.status === 403 || res.status === 503) && !isJson) {
        return {
          ok: false,
          blocked: true,
          status: res.status,
          error: `Dcard Cloudflare verification triggered (HTTP ${res.status})`,
        };
      }
      if (res.status === 403 && isJson) {
        return {
          ok: false,
          status: 403,
          error: 'Dcard denied access (HTTP 403)',
        };
      }
      if (!res.ok) {
        return { ok: false, status: res.status, error: `Dcard API error (HTTP ${res.status})` };
      }
      if (!isJson) {
        return {
          ok: false,
          blocked: true,
          status: res.status,
          error: `Dcard API returned non-JSON response (HTTP ${res.status})`,
        };
      }
      const data = await res.json();
      return { ok: true, data };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'Fetch error' };
    }
  }

  async function waitForDomCondition(predicate, timeoutMs = 4500, intervalMs = 250) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (isCloudflareChallengePage(document)) return 'challenge';
      if (predicate()) return 'ready';
      await sleep(intervalMs);
    }
    return isCloudflareChallengePage(document) ? 'challenge' : predicate() ? 'ready' : 'timeout';
  }

  function getFreshPassiveBoard(forum, maxAgeMs = PASSIVE_BOARD_TTL_MS, sort = 'popular') {
    const key = `${forum || 'trending'}:${sort === 'latest' ? 'latest' : 'popular'}`;
    const hit = passiveBoards.get(key);
    if (!hit) return null;
    if (Date.now() - hit.at > maxAgeMs) return null;
    return hit;
  }

  /**
   * Navigates client-side inside Dcard's React/Next.js SPA by clicking an existing board link (`<a href="/f/...">`)
   * instead of hitting raw `/service/api/v2/` endpoints. Prefers the passively captured JSON response triggered
   * by Dcard's own SPA, falling back cleanly to DOM extraction if React served cached state.
   */
  async function trySpaClickDcardBoard(forum, limit, sort = 'popular') {
    if (isCloudflareChallengePage(document)) {
      return makePageChallengeResult();
    }
    const targetBoard = forum || 'trending';
    const sortKey = sort === 'latest' ? 'latest' : 'popular';
    const boardCacheKey = `${targetBoard}:${sortKey}`;
    if (currentDcardBoardAlias() === targetBoard) {
      const passiveHit = getFreshPassiveBoard(targetBoard, PASSIVE_BOARD_TTL_MS, sortKey);
      if (passiveHit?.items?.length) {
        return { ok: true, source: 'passive', items: passiveHit.items.slice(0, limit) };
      }
      const { items } = api.extractPostsForDocument(document, location.href);
      if (items.length > 0) return { ok: true, source: 'dom', items: items.slice(0, limit) };
    }
    const anchors = Array.from(document.querySelectorAll('a[href]'));
    const boardLink = anchors.find((a) => {
      const href = (a.getAttribute('href') || '').trim();
      if (!href || href.includes('/p/')) return false;
      try {
        const u = new URL(href, location.origin);
        if (u.origin !== location.origin) return false;
        const p = u.pathname.toLowerCase().replace(/\/+$/, '') || '/';
        if (targetBoard === 'trending') return p === '/f' || p === '/';
        return p === `/f/${targetBoard}`;
      } catch {
        return false;
      }
    });
    if (!boardLink) return { ok: false, notOnPage: true };

    const clickStartedAt = Date.now();
    const snapshotPostHrefs = () =>
      Array.from(document.querySelectorAll('article a[href*="/p/"], main a[href*="/p/"]'))
        .slice(0, 6)
        .map((a) => a.getAttribute('href') || '')
        .filter(Boolean);
    const prevPostHrefs = snapshotPostHrefs();

    const minBoardItems = Math.min(limit, 5);
    boardLink.click();
    const waitState = await waitForDomCondition(() => {
      if (lastPassiveRateLimitAt >= clickStartedAt || lastPassiveVerifyAt >= clickStartedAt) return true;
      const freshPassive = passiveBoards.get(boardCacheKey);
      if (freshPassive && freshPassive.at >= clickStartedAt && freshPassive.items.length >= minBoardItems) return true;
      if (currentDcardBoardAlias() !== targetBoard) return false;
      const curHrefs = snapshotPostHrefs();
      if (!curHrefs.length) return false;
      if (targetBoard !== 'trending') {
        if (curHrefs.some((h) => h.toLowerCase().includes(`/f/${targetBoard}/p/`))) return true;
      }
      return !prevPostHrefs.length || curHrefs.some((h) => !prevPostHrefs.includes(h));
    }, 5500);

    if (lastPassiveRateLimitAt >= clickStartedAt) {
      return {
        ok: false,
        blocked: true,
        rateLimited: true,
        error: 'Dcard rate-limited requests (429) — paused for 45 minutes.',
      };
    }
    if (lastPassiveVerifyAt >= clickStartedAt) {
      return {
        ok: false,
        blocked: true,
        source: 'spa-passive',
        alreadyLoggedVerify: true,
        error: 'Dcard SPA triggered Cloudflare verification while loading board.',
      };
    }
    if (waitState === 'challenge') {
      return makePageChallengeResult();
    }
    if (waitState !== 'ready') return { ok: false, timeout: true };
    await jitteredSleep(450, 850);

    const freshPassive = passiveBoards.get(boardCacheKey);
    if (freshPassive && freshPassive.at >= clickStartedAt && freshPassive.items.length > 0) {
      return { ok: true, source: 'spa-passive', items: freshPassive.items.slice(0, limit) };
    }
    const { items } = api.extractPostsForDocument(document, location.href);
    if (items.length > 0) return { ok: true, source: 'spa-click', items: items.slice(0, limit) };
    return { ok: false, empty: true };
  }

  async function closeDcardSpaModal(prevHref) {
    try {
      const closeBtn = document.querySelector(
        '[role="dialog"] button[aria-label*="關閉"], [role="dialog"] button[aria-label*="close" i], [role="dialog"] [data-key="close"]',
      );
      if (closeBtn && typeof closeBtn.click === 'function') {
        closeBtn.click();
      } else if (prevHref && location.href !== prevHref) {
        history.back();
      }
      await waitForDomCondition(
        () => !document.querySelector('[role="dialog"]') || (!!prevHref && location.href === prevHref),
        1500,
        150,
      );
    } catch {
      // ignore cleanup errors
    }
  }

  async function clearPendingSpaModal() {
    if (!pendingSpaModal) return;
    const prev = pendingSpaModal;
    pendingSpaModal = null;
    if (prev.timer) clearTimeout(prev.timer);
    // Never close or call `history.back()` if the user switched to this tab or navigated away from the modal's post.
    const cur =
      typeof api.parseDcardPostHref === 'function' ? api.parseDcardPostHref(location.href, location.href) : null;
    if (document.visibilityState !== 'visible' && cur?.postId === prev.postId) {
      await closeDcardSpaModal(prev.prevHref);
    }
  }

  /**
   * Opens a Dcard post client-side inside Dcard's own React/Next.js SPA by clicking its `<a href*="/p/{postId}">`
   * card link, captures Dcard's OWN passive JSON response with ZERO extra `/service/api/v2/` calls,
   * falls back to modal/article DOM if served from React cache, and closes the modal cleanly afterward.
   * When `includeComments` is false, returns as soon as the main post arrives so the app can render it immediately
   * while Phase 2 harvests Dcard's own SPA comments.
   */
  async function trySpaClickDcardPost(postId, forum, opts = {}) {
    const includeComments = opts.includeComments !== false;
    const manual = opts.manual === true;
    if (isCloudflareChallengePage(document)) {
      return makePageChallengeResult();
    }
    if (pendingSpaModal && pendingSpaModal.postId !== postId) {
      await clearPendingSpaModal();
    }
    const pagePost =
      typeof api.parseDcardPostHref === 'function' ? api.parseDcardPostHref(location.href, location.href) : null;
    if (pagePost?.postId === postId && !manual) {
      const passiveEntry = passivePosts.get(postId);
      const passiveItem = passiveEntry ? buildPassivePostItem(passiveEntry, forum) : null;
      if (passiveItem) {
        const hasComments =
          (passiveEntry.chronologicalCommentsAt || 0) > 0 || passiveEntry.post?.commentCount === 0;
        return {
          ok: true,
          source: 'passive',
          item: passiveItem,
          commentsIncluded: hasComments,
          expectedComments:
            typeof passiveEntry.post?.commentCount === 'number'
              ? passiveEntry.post.commentCount
              : (passiveItem.dcardCommentCount ?? null),
        };
      }
      const { items } = api.extractPostsForDocument(document, location.href);
      if (items.length > 0) {
        const hasDomDetail = (items[0].dcardComments?.length ?? 0) > 0 || items[0].dcardCommentCount === 0;
        return {
          ok: true,
          source: 'dom',
          item: { ...items[0], ...(hasDomDetail ? { dcardDetailSyncedAt: Date.now() } : {}) },
          commentsIncluded: hasDomDetail,
          expectedComments: items[0].dcardCommentCount ?? null,
        };
      }
    }

    const findPostLinkOnPage = () => {
      const anchors = Array.from(document.querySelectorAll('a[href*="/p/"]'));
      return anchors.find((a) => {
        if (a.closest('[role="dialog"], [data-floor], [id^="comment-"]')) return false;
        const parsed =
          typeof api.parseDcardPostHref === 'function'
            ? api.parseDcardPostHref(a.getAttribute('href'), location.href)
            : null;
        return parsed?.postId === postId;
      });
    };

    let postLink = findPostLinkOnPage();
    // Only hop boards on managed temp/handed tabs (never navigate a user's open Dcard tab away from what they're reading).
    if (!postLink && opts.allowBoardHop === true && !pagePost && forum && currentDcardBoardAlias() !== forum) {
      const boardHop = await trySpaClickDcardBoard(forum, 20, 'popular');
      if (boardHop.needsVerification || boardHop.rateLimited || boardHop.blocked) return boardHop;
      if (boardHop.ok) {
        postLink = findPostLinkOnPage();
      }
    }
    if (!postLink) return { ok: false, notOnPage: true };

    const clickStartedAt = Date.now();
    const prevHref = location.href;
    const prevTitle = openPostTitle();
    try {
      postLink.scrollIntoView({ block: 'center', behavior: 'auto' });
    } catch {
      // ignore scroll errors
    }
    await jitteredSleep(250, 520);
    postLink.click();

    const waitState = await waitForDomCondition(() => {
      if (lastPassiveRateLimitAt >= clickStartedAt || lastPassiveVerifyAt >= clickStartedAt) return true;
      const pe = passivePosts.get(postId);
      if (pe?.post && pe.at >= clickStartedAt) {
        if (!includeComments) return true;
        if ((pe.chronologicalCommentsAt || 0) >= clickStartedAt || pe.post.commentCount === 0) return true;
      }
      const curPost =
        typeof api.parseDcardPostHref === 'function' ? api.parseDcardPostHref(location.href, location.href) : null;
      // Require URL to match `postId` before accepting modal/article DOM so login/18+ age-gate dialogs are never scraped as post content.
      if (curPost?.postId === postId) {
        const modalHeading = document.querySelector('[role="dialog"] article h1, [role="dialog"] article h2');
        if ((modalHeading?.textContent || '').trim()) return true;
        const title = openPostTitle();
        if (title && title !== prevTitle) return true;
      }
      return false;
    }, includeComments ? 5500 : 4000);

    let extractedItem = null;
    let source = 'spa-click';
    let commentsIncluded = false;
    let expectedComments = null;
    const hitRateLimit = lastPassiveRateLimitAt >= clickStartedAt;
    const hitVerify = lastPassiveVerifyAt >= clickStartedAt;

    if (!hitRateLimit && !hitVerify && (waitState === 'ready' || waitState === 'timeout')) {
      if (waitState === 'ready') {
        if (includeComments) {
          // Gently scroll the modal down toward comments so Dcard's own SPA triggers chronological comments loading.
          const prePe = passivePosts.get(postId);
          if (!(prePe && ((prePe.chronologicalCommentsAt || 0) >= clickStartedAt || prePe.post?.commentCount === 0))) {
            nudgeDcardCommentsScroll();
          }
          await waitForDomCondition(() => {
            if (lastPassiveRateLimitAt >= clickStartedAt || lastPassiveVerifyAt >= clickStartedAt) return true;
            const pe = passivePosts.get(postId);
            return !!(pe?.post && ((pe.chronologicalCommentsAt || 0) >= clickStartedAt || pe.post.commentCount === 0));
          }, 2600, 200);
        } else {
          // Wait briefly for Dcard's own SPA post JSON (`pe.post`) to land before falling back to skeleton modal DOM,
          // without waiting for comments!
          const curPe = passivePosts.get(postId);
          if (!(curPe?.post && curPe.at >= clickStartedAt)) {
            await waitForDomCondition(() => {
              if (lastPassiveRateLimitAt >= clickStartedAt || lastPassiveVerifyAt >= clickStartedAt) return true;
              const pe = passivePosts.get(postId);
              return !!(pe?.post && pe.at >= clickStartedAt);
            }, 1200, 150);
          }
        }
      }

      const pe = passivePosts.get(postId);
      const hasFreshPassive = !!(pe?.post && (waitState === 'ready' || pe.at >= clickStartedAt));
      const passiveItem = hasFreshPassive ? buildPassivePostItem(pe, forum) : null;
      if (passiveItem) {
        extractedItem = passiveItem;
        source = 'spa-passive';
        // In Phase 1 (`!includeComments`), require chronological comments (or 0 comments) before marking
        // `commentsIncluded: true` so popular-only comments never abort Phase 2 modal scroll-nudging.
        commentsIncluded =
          (pe.chronologicalCommentsAt || 0) >= clickStartedAt ||
          (includeComments && (pe.commentsAt || 0) >= clickStartedAt && pe.commentsByFloor.size > 0) ||
          pe.post.commentCount === 0;
        expectedComments =
          typeof pe.post.commentCount === 'number' ? pe.post.commentCount : (passiveItem.dcardCommentCount ?? null);
      } else if (waitState === 'ready') {
        const curPost =
          typeof api.parseDcardPostHref === 'function' ? api.parseDcardPostHref(location.href, location.href) : null;
        // Only run DOM fallback when the browser URL actually navigated to `postId` (never scrape unrelated login/age-gate modals).
        if (curPost?.postId === postId) {
          const { items } = api.extractPostsForDocument(document, location.href);
          if (items.length > 0) {
            const hasDomDetail = (items[0].dcardComments?.length ?? 0) > 0 || items[0].dcardCommentCount === 0;
            extractedItem = { ...items[0], ...(hasDomDetail ? { dcardDetailSyncedAt: Date.now() } : {}) };
            commentsIncluded = hasDomDetail;
            expectedComments = items[0].dcardCommentCount ?? null;
          }
        }
      }
    }

    // If post-first mode returned before Dcard's SPA comments landed, keep the modal open briefly so Phase 2
    // harvests the passive comments with 0 extra requests, then closes it (with a 10s safety timeout).
    const deferModalClose =
      !includeComments && !hitRateLimit && !hitVerify && !!extractedItem && !commentsIncluded && expectedComments !== 0;
    if (deferModalClose) {
      if (pendingSpaModal?.timer) clearTimeout(pendingSpaModal.timer);
      const modalState = {
        postId,
        prevHref,
        openedAt: clickStartedAt,
        timer: setTimeout(() => {
          if (pendingSpaModal === modalState) {
            pendingSpaModal = null;
            // Never close or call `history.back()` if the user switched to this tab or navigated elsewhere.
            const cur =
              typeof api.parseDcardPostHref === 'function'
                ? api.parseDcardPostHref(location.href, location.href)
                : null;
            if (document.visibilityState !== 'visible' && cur?.postId === postId) {
              void closeDcardSpaModal(prevHref);
            }
          }
        }, 10_000),
      };
      pendingSpaModal = modalState;
    } else {
      // The post's data can come before Dcard opens it: closing it too soon would leave the tab on the post.
      if (!hitRateLimit && !hitVerify) {
        await waitForDomCondition(
          () => api.parseDcardPostHref?.(location.href, location.href)?.postId === postId,
          1500,
          100,
        );
      }
      // Someone who has switched to this tab meanwhile stays on what they see.
      if (document.visibilityState !== 'visible') await closeDcardSpaModal(prevHref);
    }

    if (hitRateLimit || lastPassiveRateLimitAt >= clickStartedAt) {
      return {
        ok: false,
        blocked: true,
        rateLimited: true,
        error: 'Dcard rate-limited requests (429) — paused for 45 minutes.',
      };
    }
    if (hitVerify || lastPassiveVerifyAt >= clickStartedAt) {
      return {
        ok: false,
        blocked: true,
        source: 'spa-passive',
        alreadyLoggedVerify: true,
        error: 'Dcard SPA triggered Cloudflare verification while opening post.',
      };
    }
    if (waitState === 'challenge') {
      return makePageChallengeResult();
    }
    if (extractedItem) {
      return {
        ok: true,
        source,
        item: extractedItem,
        commentsIncluded,
        expectedComments,
      };
    }
    return { ok: false, timeout: true };
  }

  async function handleDcardFetchBoard(opts = {}) {
    if (isCloudflareChallengePage(document)) {
      return makePageChallengeResult();
    }
    if (isRateLimitedRecently()) {
      return {
        ok: false,
        blocked: true,
        rateLimited: true,
        error: 'Dcard rate-limited requests (429) — paused for 45 minutes.',
      };
    }

    if (pendingSpaModal) {
      await clearPendingSpaModal();
    }

    const forum = String(opts.forum || '').trim().toLowerCase();
    const targetBoard = forum || 'trending';
    const limit = Math.max(5, Math.min(40, Number(opts.limit) || 20));
    const popular = opts.sort !== 'latest';
    const allowScrollFallback = opts.allowScrollFallback === true;
    const allowSpaClick = opts.allowSpaClick === true;
    const spaOnly = opts.spaOnly === true;

    const sortKey = popular ? 'popular' : 'latest';
    // 1. Passive-first: if Dcard's own SPA just loaded this board recently (<90s), return it with 0 requests!
    const freshPassive = getFreshPassiveBoard(targetBoard, PASSIVE_FRESH_BOARD_MS, sortKey);
    if (freshPassive?.items?.length) {
      return { ok: true, source: 'passive', items: freshPassive.items.slice(0, limit) };
    }

    // 2. If this tab is already on the requested board, read its passive capture or loaded DOM directly (0 requests!).
    if (currentDcardBoardAlias() === targetBoard) {
      const anyPassive = getFreshPassiveBoard(targetBoard, PASSIVE_BOARD_TTL_MS, sortKey);
      if (anyPassive?.items?.length) {
        return { ok: true, source: 'passive', items: anyPassive.items.slice(0, limit) };
      }
      const { items } = api.extractPostsForDocument(document, location.href);
      if (items.length > 0) {
        return { ok: true, source: 'dom', items: items.slice(0, limit) };
      }
    }

    // 3. SPA-click FIRST (preferred): click `<a href="/f/{forum}">` inside the unfocused Dcard tab so Dcard's
    //    own React frontend loads the board naturally and our passive observer captures the exact JSON!
    if (allowSpaClick) {
      const spaRes = await trySpaClickDcardBoard(forum, limit, sortKey);
      if (spaRes.needsVerification || spaRes.rateLimited || spaRes.blocked) return spaRes;
      if (spaRes.ok && Array.isArray(spaRes.items) && spaRes.items.length > 0) {
        return spaRes;
      }
    }

    if (spaOnly) {
      return { ok: false, notOnPage: true, error: `Board "${targetBoard}" link is not visible on the open Dcard tab.` };
    }

    // 4. Last-resort single paced API read (ONLY when the board wasn't clickable on screen and NOT rate-limited).
    //    Never followed by SPA-click or scrolling on 429/403!
    const apiPath =
      !forum || forum === 'trending'
        ? `/service/api/v2/posts?popular=${popular}&limit=${limit}`
        : `/service/api/v2/forums/${encodeURIComponent(forum)}/posts?popular=${popular}&limit=${limit}`;
    const apiRes = await fetchDcardApiJson(apiPath);
    if (apiRes.ok && Array.isArray(apiRes.data)) {
      const items = apiRes.data
        .map((post) => api.extractDcardApiPost(post, null, forum === 'trending' ? '' : forum))
        .filter(Boolean)
        .slice(0, limit);
      setBoundedMap(passiveBoards, `${targetBoard}:${sortKey}`, { items, at: Date.now() }, MAX_PASSIVE_BOARDS);
      return { ok: true, source: 'api', items };
    }
    if (apiRes.rateLimited || apiRes.blocked) {
      return {
        ok: false,
        blocked: true,
        ...(apiRes.status ? { status: apiRes.status } : {}),
        ...(apiRes.rateLimited ? { rateLimited: true } : {}),
        error:
          apiRes.error ||
          (apiRes.rateLimited
            ? 'Dcard rate-limited requests (429) — paused for 45 minutes.'
            : 'Dcard API returned 403/503 or challenge HTML'),
      };
    }

    if (!allowScrollFallback) {
      return {
        ok: false,
        error: apiRes.error || 'Dcard board unavailable on current tab',
      };
    }

    // 5. Controlled DOM scroll capture ONLY when inside a dedicated background tab that isn't blocked/rate-limited.
    const waitState = await waitForDomCondition(() => document.querySelectorAll('article, a[href*="/p/"]').length > 0, 5000);
    if (waitState === 'challenge') {
      return makePageChallengeResult();
    }
    const collected = new Map();
    const captureCurrent = () => {
      const { items } = api.extractPostsForDocument(document, location.href);
      for (const it of items) {
        if (!collected.has(it.externalId)) collected.set(it.externalId, it);
      }
    };
    captureCurrent();
    let prevHeight = document.documentElement?.scrollHeight || 0;
    let stagnantSteps = 0;
    for (let step = 0; step < 5 && collected.size < limit; step++) {
      if (isCloudflareChallengePage(document)) {
        return makePageChallengeResult();
      }
      if (isRateLimitedRecently()) {
        return { ok: false, blocked: true, rateLimited: true, error: 'Dcard rate-limited requests (429) — paused for 45 minutes.' };
      }
      window.scrollBy({ top: Math.max(window.innerHeight * 0.85, 700), behavior: 'auto' });
      await jitteredSleep(900, 1400);
      captureCurrent();
      const nextHeight = document.documentElement?.scrollHeight || 0;
      if (nextHeight <= prevHeight + 20) {
        stagnantSteps++;
        if (stagnantSteps >= 2) break;
      } else {
        stagnantSteps = 0;
        prevHeight = nextHeight;
      }
    }

    return {
      ok: true,
      source: 'dom',
      items: [...collected.values()].slice(0, limit),
    };
  }

  async function handleDcardFetchTopic(opts = {}) {
    if (isCloudflareChallengePage(document)) {
      return makePageChallengeResult();
    }
    if (isRateLimitedRecently()) {
      return {
        ok: false,
        blocked: true,
        rateLimited: true,
        error: 'Dcard rate-limited requests (429) — paused for 45 minutes.',
      };
    }
    const topic = String(opts.topic || '').replace(/^[#＃]+/, '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 40);
    const limit = Math.max(5, Math.min(30, Number(opts.limit) || 20));
    const allowDomFallback = opts.allowDomFallback === true;
    if (!topic || topic === '.' || topic === '..' || topic.includes('/') || topic.includes('\\')) {
      return { ok: false, error: 'Invalid topic name.' };
    }

    // Check passive cache first (0 requests!)
    const cachedTopic = passiveTopics.get(topic.toLowerCase());
    if (cachedTopic && Date.now() - cachedTopic.at < 15 * 60_000 && cachedTopic.items.length > 0) {
      return { ok: true, topic, source: 'passive', items: cachedTopic.items.slice(0, limit) };
    }

    const encoded = encodeURIComponent(topic);
    let apiRes = await fetchDcardApiJson(`/service/api/v2/topics/${encoded}/posts?limit=${limit}`);
    if (!apiRes.blocked && !apiRes.rateLimited && (!apiRes.ok || !Array.isArray(apiRes.data) || apiRes.data.length === 0)) {
      const searchRes = await fetchDcardApiJson(`/service/api/v2/search/posts?query=${encoded}&limit=${limit}&sort=like`);
      if (searchRes.ok && Array.isArray(searchRes.data)) {
        apiRes = searchRes;
      } else if (searchRes.blocked || searchRes.rateLimited) {
        apiRes = searchRes;
      }
    }
    if (apiRes.ok && Array.isArray(apiRes.data)) {
      const rawItems = apiRes.data.map((post) => api.extractDcardApiPost(post, null, '')).filter(Boolean);
      const items = api.normalizeExtractedItems(rawItems).slice(0, limit);
      setBoundedMap(passiveTopics, topic.toLowerCase(), { items, at: Date.now() }, MAX_PASSIVE_TOPICS);
      return { ok: true, topic, source: 'api', items };
    }
    if (apiRes.rateLimited || apiRes.blocked) {
      return {
        ok: false,
        blocked: true,
        ...(apiRes.status ? { status: apiRes.status } : {}),
        ...(apiRes.rateLimited ? { rateLimited: true } : {}),
        error:
          apiRes.error ||
          (apiRes.rateLimited
            ? 'Dcard rate-limited requests (429) — paused for 45 minutes.'
            : 'Dcard API returned 403/503 or challenge HTML'),
      };
    }

    if (!allowDomFallback) {
      let decodedPath = '';
      try {
        decodedPath = decodeURIComponent(location.pathname || '').toLowerCase();
      } catch {
        decodedPath = (location.pathname || '').toLowerCase();
      }
      if (decodedPath === `/topics/${topic.toLowerCase()}`) {
        const { items } = api.extractPostsForDocument(document, location.href);
        if (items.length > 0) return { ok: true, topic, source: 'dom', items: items.slice(0, limit) };
      }
      return {
        ok: false,
        error: apiRes.error || 'Dcard topic API unavailable',
      };
    }

    const waitState = await waitForDomCondition(() => document.querySelectorAll('article, a[href*="/p/"]').length > 0, 5000);
    if (waitState === 'challenge') {
      return makePageChallengeResult();
    }
    const { items } = api.extractPostsForDocument(document, location.href);
    return { ok: true, topic, source: 'dom', items: items.slice(0, limit) };
  }

  async function handleDcardFetchPost(opts = {}) {
    if (isCloudflareChallengePage(document)) {
      return makePageChallengeResult();
    }
    const postId = String(opts.postId || '').trim();
    const forum = String(opts.forum || '').trim().toLowerCase();
    const allowDomFallback = opts.allowDomFallback === true;
    const allowSpaClick = opts.allowSpaClick === true;
    const spaOnly = opts.spaOnly === true;
    const lightweight = opts.lightweight === true;
    const includeComments = opts.includeComments !== false;
    const manual = opts.manual === true;
    if (!/^\d{6,15}$/.test(postId)) {
      return { ok: false, error: 'Invalid Dcard post ID.' };
    }
    if (pendingSpaModal && pendingSpaModal.postId !== postId) {
      await clearPendingSpaModal();
    }

    // 0. Passive cache first (skipped on explicit manual Refetch so users always get fresh post content/counts).
    const passiveEntry = passivePosts.get(postId);
    if (!manual && passiveEntry?.post && Date.now() - passiveEntry.at < PASSIVE_POST_TTL_MS) {
      const passiveItem = buildPassivePostItem(passiveEntry, forum);
      if (passiveItem) {
        const hasResolvedComments =
          (passiveEntry.chronologicalCommentsAt || 0) > 0 || passiveEntry.post.commentCount === 0;
        if (!includeComments || hasResolvedComments) {
          return {
            ok: true,
            source: 'passive',
            item: passiveItem,
            commentsIncluded: hasResolvedComments,
            expectedComments:
              typeof passiveEntry.post.commentCount === 'number'
                ? passiveEntry.post.commentCount
                : (passiveItem.dcardCommentCount ?? null),
          };
        }
      }
    }

    if (isRateLimitedRecently()) {
      return {
        ok: false,
        blocked: true,
        rateLimited: true,
        error: 'Dcard rate-limited requests (429) — paused for 45 minutes.',
      };
    }

    // 1. Lowest-footprint live path: if this tab is already on this post, or SPA-click is allowed on an unfocused
    //    Dcard tab and the post card link is on screen, click it so Dcard's own SPA loads it cleanly (0 raw API calls!).
    const curPagePost =
      typeof api.parseDcardPostHref === 'function' ? api.parseDcardPostHref(location.href, location.href) : null;
    if (!manual && curPagePost?.postId === postId) {
      const { items } = api.extractPostsForDocument(document, location.href);
      if (items.length > 0) {
        const hasDomDetail = (items[0].dcardComments?.length ?? 0) > 0 || items[0].dcardCommentCount === 0;
        return {
          ok: true,
          source: 'dom',
          item: { ...items[0], ...(hasDomDetail ? { dcardDetailSyncedAt: Date.now() } : {}) },
          commentsIncluded: hasDomDetail,
          expectedComments: items[0].dcardCommentCount ?? null,
        };
      }
    }
    if (allowSpaClick) {
      const spaRes = await trySpaClickDcardPost(postId, forum, {
        includeComments,
        manual,
        allowBoardHop: opts.allowBoardHop === true && !spaOnly,
      });
      if (spaRes.needsVerification || spaRes.rateLimited || spaRes.blocked) return spaRes;
      if (spaRes.ok && spaRes.item) return spaRes;
    }

    // Background slow-click prefetch NEVER fires raw /service/api/v2/ calls!
    if (spaOnly) {
      return { ok: false, notOnPage: true, error: 'Post link not visible on open Dcard tab.' };
    }

    // 2. Interactive fallback (main post first; comments fetched separately when `includeComments === false` so the post renders immediately).
    const postRes = await fetchDcardApiJson(`/service/api/v2/posts/${encodeURIComponent(postId)}`);
    if (postRes.notFound) {
      return {
        ok: false,
        notFound: true,
        status: postRes.status,
        error: 'Dcard post was deleted or not found.',
      };
    }
    if (postRes.rateLimited || postRes.blocked) {
      return {
        ok: false,
        blocked: true,
        ...(postRes.status ? { status: postRes.status } : {}),
        ...(postRes.rateLimited ? { rateLimited: true } : {}),
        error:
          postRes.error ||
          (postRes.rateLimited
            ? 'Dcard rate-limited requests (429) — paused for 45 minutes.'
            : 'Dcard API returned 403/503 or challenge HTML'),
      };
    }
    if (postRes.ok && postRes.data && typeof postRes.data === 'object' && !Array.isArray(postRes.data)) {
      const nowMs = Date.now();
      const existingPassive = passivePosts.get(postId) || {
        post: null,
        commentsByFloor: new Map(),
        popularFloors: new Set(),
        subCommentsByParent: new Map(),
        at: nowMs,
        commentsAt: 0,
        chronologicalCommentsAt: 0,
      };
      existingPassive.post = postRes.data;
      existingPassive.at = nowMs;
      setBoundedMap(passivePosts, postId, existingPassive, MAX_PASSIVE_POSTS);

      const encodedId = encodeURIComponent(postId);
      const expectedComments =
        typeof postRes.data.commentCount === 'number' && Number.isFinite(postRes.data.commentCount)
          ? postRes.data.commentCount
          : null;

      if (!includeComments) {
        const item = api.extractDcardApiPost(postRes.data, null, forum, null);
        if (item) {
          const commentsDone = expectedComments === 0;
          const enriched = { ...item, ...(commentsDone ? { dcardDetailSyncedAt: nowMs } : {}) };
          return {
            ok: true,
            source: 'api',
            item: enriched,
            commentsIncluded: commentsDone,
            expectedComments,
          };
        }
      }

      let apiThrottled = false;
      let apiRateLimited = false;
      let apiError = '';

      let allRes = { ok: false, data: null, blocked: false, rateLimited: false, error: '' };
      if (expectedComments !== 0) {
        allRes = await fetchDcardApiJson(
          `/service/api/v2/posts/${encodedId}/comments?limit=${lightweight ? 30 : 50}`,
          { minGapMs: COMMENTS_API_GAP_MS },
        );
        if (allRes.rateLimited) {
          apiThrottled = true;
          apiRateLimited = true;
          apiError = allRes.error || 'Dcard rate-limited comment sync (429) — paused for 45 minutes.';
        } else if (allRes.blocked) {
          apiThrottled = true;
          apiError = allRes.error || 'Dcard Cloudflare verification triggered while loading comments.';
        }
      }

      const rawComments = allRes.ok && Array.isArray(allRes.data) ? allRes.data : [];
      const orderedComments = buildOrderedDcardComments(postRes.data, rawComments);
      const item = api.extractDcardApiPost(
        postRes.data,
        orderedComments.length ? orderedComments : null,
        forum,
        null,
      );
      if (item) {
        const commentsResolved = expectedComments === 0 || (allRes.ok && Array.isArray(allRes.data));
        const enriched = { ...item, ...(commentsResolved ? { dcardDetailSyncedAt: Date.now() } : {}) };
        return {
          ok: true,
          source: 'api',
          ...(apiThrottled ? { throttled: true } : {}),
          ...(apiRateLimited ? { rateLimited: true } : {}),
          ...(apiError ? { error: apiError } : {}),
          item: enriched,
          commentsIncluded: commentsResolved,
          expectedComments,
        };
      }
    }

    if (!allowDomFallback) {
      return {
        ok: false,
        error: postRes.error || 'Dcard post API unavailable',
      };
    }

    const waitState = await waitForDomCondition(() => !!openPostTitle() || !!document.querySelector('h1'), 5000);
    if (waitState === 'challenge') {
      return makePageChallengeResult();
    }
    const scrollTarget = Math.min(document.documentElement?.scrollHeight || 1600, 2200);
    window.scrollTo({ top: scrollTarget, behavior: 'auto' });
    await sleep(900);

    const { items } = api.extractPostsForDocument(document, location.href);
    if (!items.length) {
      return { ok: false, error: 'Could not read Dcard post content from page.' };
    }
    const hasDomDetail = (items[0].dcardComments?.length ?? 0) > 0 || items[0].dcardCommentCount === 0;
    return {
      ok: true,
      source: 'dom',
      item: { ...items[0], ...(hasDomDetail ? { dcardDetailSyncedAt: Date.now() } : {}) },
      commentsIncluded: hasDomDetail,
      expectedComments: items[0].dcardCommentCount ?? null,
    };
  }

  function buildCommentsOnlyPushItem(postId, forum, rawComments, rawPost = null, popularFloors = null, fallbackTitle = '') {
    const ordered = buildOrderedDcardComments(rawPost, rawComments, popularFloors);
    const parsedComments =
      typeof api.extractDcardApiCommentsList === 'function'
        ? api.extractDcardApiCommentsList(ordered, rawPost)
        : [];
    const resolvedForum = String(rawPost?.forumAlias || forum || '').trim().toLowerCase();
    const url = resolvedForum
      ? `https://www.dcard.tw/f/${resolvedForum}/p/${postId}`
      : `https://www.dcard.tw/p/${postId}`;
    const rawCount =
      typeof rawPost?.commentCount === 'number' && Number.isFinite(rawPost.commentCount)
        ? Math.max(0, Math.round(rawPost.commentCount))
        : 0;
    const title = String(rawPost?.title || fallbackTitle || '').trim().slice(0, 240);
    return {
      externalId: `dcard:${postId}`,
      platform: 'dcard',
      commentsOnly: true,
      ...(title ? { title } : {}),
      url,
      ...(resolvedForum ? { dcardForum: resolvedForum } : {}),
      ...(parsedComments.length ? { dcardComments: parsedComments } : {}),
      dcardCommentCount: Math.max(rawCount, parsedComments.length),
      dcardDetailSyncedAt: Date.now(),
    };
  }

  async function handleDcardFetchPostComments(opts = {}) {
    if (isCloudflareChallengePage(document)) {
      return makePageChallengeResult();
    }
    const postId = String(opts.postId || '').trim();
    const forum = String(opts.forum || '').trim().toLowerCase();
    const fallbackTitle = String(opts.title || '').trim();
    const lightweight = opts.lightweight === true;
    const forceRefresh = opts.manual === true;
    const allowSpaClick = opts.allowSpaClick === true;
    const allowBoardHop = opts.allowBoardHop === true;
    // Never fire direct `/service/api/v2/posts/{id}/comments` requests automatically — Cloudflare WAF flags raw
    // comments fetches aggressively. Direct API fallback runs ONLY on explicit user-triggered Refresh/Load.
    const allowDirectApi = opts.allowDirectApi !== undefined ? opts.allowDirectApi === true : forceRefresh;
    if (!/^\d{6,15}$/.test(postId)) {
      return { ok: false, error: 'Invalid Dcard post ID.' };
    }
    if (pendingSpaModal && pendingSpaModal.postId !== postId) {
      await clearPendingSpaModal();
    }

    const collectPassiveComments = (entry) => {
      const rawComments = [];
      for (const c of entry.commentsByFloor.values()) {
        const cid = c.id !== undefined && c.id !== null ? String(c.id).trim() : '';
        const subs = cid && entry.subCommentsByParent.has(cid) ? entry.subCommentsByParent.get(cid) : null;
        rawComments.push(subs ? { ...c, __subComments: subs } : c);
      }
      return rawComments;
    };

    // 0. If Phase 1 left Dcard's SPA modal open for this post, gently nudge scroll so Dcard's own lazy-loader
    //    fetches comments passively with 0 direct API calls!
    const modalMatches = pendingSpaModal && pendingSpaModal.postId === postId;
    const modalOpenedAt = modalMatches ? pendingSpaModal.openedAt : 0;
    if (modalMatches) {
      const phase2StartedAt = Date.now();
      const prePe = passivePosts.get(postId);
      if (!(prePe && ((prePe.chronologicalCommentsAt || 0) >= modalOpenedAt || prePe.post?.commentCount === 0))) {
        nudgeDcardCommentsScroll();
      }
      let nudgedTwice = false;
      await waitForDomCondition(() => {
        if (lastPassiveRateLimitAt >= modalOpenedAt || lastPassiveVerifyAt >= modalOpenedAt) return true;
        const pe = passivePosts.get(postId);
        if (pe && ((pe.chronologicalCommentsAt || 0) >= modalOpenedAt || pe.post?.commentCount === 0)) return true;
        if (!nudgedTwice && Date.now() - phase2StartedAt >= 1600) {
          nudgedTwice = true;
          nudgeDcardCommentsScroll();
        }
        return false;
      }, 4500, 200);
      await clearPendingSpaModal();
      if (lastPassiveRateLimitAt >= modalOpenedAt) {
        return {
          ok: false,
          blocked: true,
          rateLimited: true,
          source: 'spa-passive',
          error: 'Dcard rate-limited requests (429) — paused for 45 minutes.',
        };
      }
      if (lastPassiveVerifyAt >= modalOpenedAt) {
        return {
          ok: false,
          blocked: true,
          source: 'spa-passive',
          alreadyLoggedVerify: true,
          error: 'Dcard SPA triggered Cloudflare verification while loading comments.',
        };
      }
    }

    const pe = passivePosts.get(postId);
    const nowCheck = Date.now();
    const hasAnyFreshPassiveComments =
      !!pe &&
      (((pe.chronologicalCommentsAt || 0) > 0 && nowCheck - pe.chronologicalCommentsAt < PASSIVE_POST_TTL_MS) ||
        ((pe.commentsAt || 0) > 0 && pe.commentsByFloor.size > 0 && nowCheck - pe.commentsAt < PASSIVE_POST_TTL_MS) ||
        pe.post?.commentCount === 0);
    const hasFreshModalComments =
      modalMatches &&
      !!pe &&
      ((pe.chronologicalCommentsAt || 0) >= modalOpenedAt ||
        ((pe.commentsAt || 0) >= modalOpenedAt && pe.commentsByFloor.size > 0) ||
        (pe.post?.commentCount === 0 && (pe.at || 0) >= modalOpenedAt));
    if ((!forceRefresh && hasAnyFreshPassiveComments) || (forceRefresh && hasFreshModalComments)) {
      const item = buildCommentsOnlyPushItem(
        postId,
        forum,
        collectPassiveComments(pe),
        pe.post,
        pe.popularFloors,
        fallbackTitle,
      );
      return { ok: true, source: modalMatches ? 'spa-passive' : 'passive', item };
    }

    if (isRateLimitedRecently()) {
      return {
        ok: false,
        blocked: true,
        rateLimited: true,
        error: 'Dcard rate-limited requests (429) — paused for 45 minutes.',
      };
    }

    // 1. If this tab is ALREADY on `/p/{postId}`, only scroll when unfocused/allowed (never yank an active user tab),
    //    and on explicit manual Refresh require fresh post-start passive comments (never return stale cached/DOM replies).
    const curPagePost =
      typeof api.parseDcardPostHref === 'function' ? api.parseDcardPostHref(location.href, location.href) : null;
    if (curPagePost?.postId === postId) {
      const startedAt = Date.now();
      const canNudgePage = allowSpaClick || document.visibilityState !== 'visible';
      if (canNudgePage) {
        nudgeDcardCommentsScroll();
        await waitForDomCondition(() => {
          if (lastPassiveRateLimitAt >= startedAt || lastPassiveVerifyAt >= startedAt) return true;
          const curPe = passivePosts.get(postId);
          return !!(
            curPe &&
            ((curPe.chronologicalCommentsAt || 0) >= startedAt ||
              (curPe.commentsAt || 0) >= startedAt ||
              curPe.post?.commentCount === 0)
          );
        }, 2200, 200);
        if (lastPassiveRateLimitAt >= startedAt) {
          return {
            ok: false,
            blocked: true,
            rateLimited: true,
            source: 'spa-passive',
            error: 'Dcard rate-limited requests (429) — paused for 45 minutes.',
          };
        }
        if (lastPassiveVerifyAt >= startedAt) {
          return {
            ok: false,
            blocked: true,
            source: 'spa-passive',
            alreadyLoggedVerify: true,
            error: 'Dcard SPA triggered Cloudflare verification while loading comments.',
          };
        }
      }
      const curPe = passivePosts.get(postId);
      const hasFreshCurPe =
        !!curPe &&
        (forceRefresh
          ? (curPe.chronologicalCommentsAt || 0) >= startedAt ||
            ((curPe.commentsAt || 0) >= startedAt && curPe.commentsByFloor.size > 0)
          : curPe.commentsByFloor.size > 0 || curPe.post?.commentCount === 0);
      if (hasFreshCurPe) {
        const item = buildCommentsOnlyPushItem(
          postId,
          forum,
          collectPassiveComments(curPe),
          curPe.post,
          curPe.popularFloors,
          fallbackTitle,
        );
        return { ok: true, source: 'passive', item };
      }
      if (!forceRefresh) {
        const { items } = api.extractPostsForDocument(document, location.href);
        if (items.length > 0 && ((items[0].dcardComments?.length ?? 0) > 0 || items[0].dcardCommentCount === 0)) {
          return {
            ok: true,
            source: 'dom',
            item: {
              externalId: `dcard:${postId}`,
              platform: 'dcard',
              commentsOnly: true,
              ...(items[0].title || fallbackTitle ? { title: items[0].title || fallbackTitle } : {}),
              url: items[0].url,
              ...(items[0].dcardForum || forum ? { dcardForum: items[0].dcardForum || forum } : {}),
              ...(items[0].dcardComments?.length ? { dcardComments: items[0].dcardComments } : {}),
              dcardCommentCount: Math.max(items[0].dcardCommentCount ?? 0, items[0].dcardComments?.length ?? 0),
              dcardDetailSyncedAt: Date.now(),
            },
          };
        }
      }
    }

    // 2. SPA-click FIRST (preferred): if on an unfocused/temp Dcard tab, click the post card (with optional
    //    single SPA board hop on managed tabs only) so Dcard's own React frontend loads comments naturally (0 direct API calls!).
    if (allowSpaClick && !modalMatches) {
      const spaRes = await trySpaClickDcardPost(postId, forum, {
        includeComments: true,
        manual: forceRefresh,
        allowBoardHop,
      });
      if (spaRes.needsVerification || spaRes.rateLimited || spaRes.blocked) return spaRes;
      if (
        spaRes.ok &&
        spaRes.item &&
        (spaRes.commentsIncluded || (spaRes.item.dcardComments?.length ?? 0) > 0 || spaRes.expectedComments === 0)
      ) {
        return {
          ok: true,
          source: spaRes.source || 'spa-passive',
          item: {
            externalId: `dcard:${postId}`,
            platform: 'dcard',
            commentsOnly: true,
            ...(spaRes.item.title || fallbackTitle ? { title: spaRes.item.title || fallbackTitle } : {}),
            url: spaRes.item.url,
            ...(spaRes.item.dcardForum || forum ? { dcardForum: spaRes.item.dcardForum || forum } : {}),
            ...(spaRes.item.dcardComments?.length ? { dcardComments: spaRes.item.dcardComments } : {}),
            dcardCommentCount: Math.max(
              spaRes.item.dcardCommentCount ?? 0,
              spaRes.item.dcardComments?.length ?? 0,
            ),
            dcardDetailSyncedAt: Date.now(),
          },
        };
      }
    }

    // 3. Guard against automatic direct `/comments` API calls (major Cloudflare verification trigger).
    if (!allowDirectApi) {
      return {
        ok: false,
        deferredDirectApi: true,
        source: 'passive-only',
        error: 'Skipped direct comment API call to avoid Cloudflare verification. Click Refresh to load comments or open on Dcard.',
      };
    }

    // 4. Explicit manual fallback ONLY: single strictly paced API call for comments ONLY (min 5.5s gap).
    const encodedId = encodeURIComponent(postId);
    const allRes = await fetchDcardApiJson(
      `/service/api/v2/posts/${encodedId}/comments?limit=${lightweight ? 30 : 50}`,
      { minGapMs: COMMENTS_API_GAP_MS },
    );
    if (allRes.notFound) {
      return {
        ok: false,
        notFound: true,
        status: allRes.status,
        error: 'Dcard post was deleted or not found.',
      };
    }
    if (allRes.rateLimited || allRes.blocked) {
      return {
        ok: false,
        blocked: true,
        ...(allRes.status ? { status: allRes.status } : {}),
        ...(allRes.rateLimited ? { rateLimited: true } : {}),
        error:
          allRes.error ||
          (allRes.rateLimited
            ? 'Dcard rate-limited comment sync (429) — paused for 45 minutes.'
            : 'Dcard API returned 403/503 or challenge HTML'),
      };
    }
    if (!allRes.ok || !Array.isArray(allRes.data)) {
      return { ok: false, error: allRes.error || 'Could not fetch Dcard comments.' };
    }

    const nowMs = Date.now();
    const cacheEntry = pe || {
      post: null,
      commentsByFloor: new Map(),
      popularFloors: new Set(),
      subCommentsByParent: new Map(),
      at: nowMs,
      commentsAt: 0,
      chronologicalCommentsAt: 0,
    };
    for (const c of allRes.data) {
      if (!c || typeof c !== 'object') continue;
      const fl = Number(c.floor);
      if (Number.isInteger(fl) && fl >= 1) cacheEntry.commentsByFloor.set(fl, c);
    }
    cacheEntry.commentsAt = nowMs;
    cacheEntry.chronologicalCommentsAt = nowMs;
    setBoundedMap(passivePosts, postId, cacheEntry, MAX_PASSIVE_POSTS);

    const item = buildCommentsOnlyPushItem(
      postId,
      forum,
      allRes.data,
      cacheEntry.post,
      cacheEntry.popularFloors,
      fallbackTitle,
    );
    return { ok: true, source: 'api', item };
  }

  async function handleDcardFetchSubcomments(opts = {}) {
    if (isCloudflareChallengePage(document)) {
      return makePageChallengeResult();
    }
    if (isRateLimitedRecently()) {
      return {
        ok: false,
        blocked: true,
        rateLimited: true,
        error: 'Dcard rate-limited requests (429) — paused for 45 minutes.',
      };
    }
    const postId = String(opts.postId || '').trim();
    const floor = Math.floor(Number(opts.floor) || 0);
    const limit = Math.max(5, Math.min(30, Number(opts.limit) || 30));
    const rawCommentId = typeof opts.commentId === 'string' ? opts.commentId.trim() : '';
    if (!/^\d{6,15}$/.test(postId) || floor < 1 || floor > 100_000) {
      return { ok: false, error: 'Invalid Dcard post or comment floor.' };
    }
    const encodedId = encodeURIComponent(postId);
    let targetCommentId = /^[a-zA-Z0-9_-]{1,64}$/.test(rawCommentId) ? rawCommentId : '';

    // Check passive cache for already-captured subcomments first (0 requests!).
    const pe = passivePosts.get(postId);
    if (!targetCommentId && pe?.commentsByFloor.has(floor)) {
      const hit = pe.commentsByFloor.get(floor);
      if (hit?.id !== undefined && hit?.id !== null) targetCommentId = String(hit.id).trim();
    }
    if (targetCommentId && pe?.subCommentsByParent.has(targetCommentId)) {
      const cachedSubs = pe.subCommentsByParent
        .get(targetCommentId)
        .map((s, idx) => api.extractDcardApiSubComment(s, idx + 1))
        .filter(Boolean)
        .slice(0, limit);
      if (cachedSubs.length > 0) {
        return { ok: true, floor, commentId: targetCommentId, subComments: cachedSubs };
      }
    }

    if (!targetCommentId) {
      const afterParam = floor > 40 ? `after=${Math.max(0, floor - 10)}&` : '';
      const lookupRes = await fetchDcardApiJson(
        `/service/api/v2/posts/${encodedId}/comments?${afterParam}limit=50`,
      );
      if (lookupRes.notFound) {
        return { ok: false, notFound: true, error: 'Dcard post or comment was not found.' };
      }
      if (lookupRes.rateLimited || lookupRes.blocked) {
        return {
          ok: false,
          blocked: true,
          ...(lookupRes.status ? { status: lookupRes.status } : {}),
          ...(lookupRes.rateLimited ? { rateLimited: true } : {}),
          error:
            lookupRes.error ||
            (lookupRes.rateLimited
              ? 'Dcard rate-limited requests (429) — paused for 45 minutes.'
              : 'Dcard API returned 403/503 or challenge HTML'),
        };
      }
      if (lookupRes.ok && Array.isArray(lookupRes.data)) {
        const hit = lookupRes.data.find((c) => c && Number(c.floor) === floor && c.id !== undefined && c.id !== null);
        if (hit) targetCommentId = String(hit.id).trim();
      }
      if (!targetCommentId) {
        return { ok: false, error: `Could not locate B${floor} on Dcard.` };
      }
    }

    const pid = encodeURIComponent(targetCommentId);
    let subRes = { ok: false, data: null, blocked: false, rateLimited: false, notFound: false, status: 0 };
    if (workingSubcommentMode === 'subComments') {
      subRes = await fetchDcardApiJson(
        `/service/api/v2/posts/${encodedId}/comments/${pid}/subComments?limit=${limit}`,
      );
    } else {
      subRes = await fetchDcardApiJson(
        `/service/api/v2/posts/${encodedId}/comments?parentId=${pid}&limit=${limit}`,
      );
      if (subRes.ok && Array.isArray(subRes.data)) {
        workingSubcommentMode = 'parentId';
      } else if (!subRes.blocked && !subRes.rateLimited && workingSubcommentMode === null) {
        const altRes = await fetchDcardApiJson(
          `/service/api/v2/posts/${encodedId}/comments/${pid}/subComments?limit=${limit}`,
        );
        if (altRes.rateLimited || altRes.blocked) {
          return {
            ok: false,
            blocked: true,
            ...(altRes.status ? { status: altRes.status } : {}),
            ...(altRes.rateLimited ? { rateLimited: true } : {}),
            error:
              altRes.error ||
              (altRes.rateLimited
                ? 'Dcard rate-limited requests (429) — paused for 45 minutes.'
                : 'Dcard API returned 403/503 or challenge HTML'),
          };
        }
        if (altRes.ok && Array.isArray(altRes.data)) {
          workingSubcommentMode = 'subComments';
          subRes = altRes;
        } else {
          return { ok: false, error: altRes.error || 'Could not load replies from Dcard.' };
        }
      }
    }

    if (subRes.rateLimited || subRes.blocked) {
      return {
        ok: false,
        blocked: true,
        ...(subRes.status ? { status: subRes.status } : {}),
        ...(subRes.rateLimited ? { rateLimited: true } : {}),
        error:
          subRes.error ||
          (subRes.rateLimited
            ? 'Dcard rate-limited requests (429) — paused for 45 minutes.'
            : 'Dcard API returned 403/503 or challenge HTML'),
      };
    }
    if (!subRes.ok || !Array.isArray(subRes.data)) {
      return { ok: false, error: subRes.error || 'Could not load replies from Dcard.' };
    }

    const subComments = subRes.data
      .map((s, idx) => api.extractDcardApiSubComment(s, idx + 1))
      .filter(Boolean)
      .slice(0, limit);
    return {
      ok: true,
      floor,
      commentId: targetCommentId,
      subComments,
    };
  }

  /**
   * When manually clicking "Sync visible posts" on a Dcard tab, prefer passively captured JSON first
   * (0 extra requests!) before falling back to DOM extraction.
   */
  async function extractWithDcardApiEnrichment(skipIds) {
    const platform = api.detectPlatformFromUrl(location.href);
    if (platform !== 'dcard') {
      return api.extractPostsForDocument(document, location.href, skipIds);
    }

    const pagePost = typeof api.parseDcardPostHref === 'function' ? api.parseDcardPostHref(location.href, location.href) : null;
    if (pagePost) {
      const pe = passivePosts.get(pagePost.postId);
      const passiveItem = pe?.post ? buildPassivePostItem(pe, pagePost.forum) : null;
      if (passiveItem) return { platform: 'dcard', items: [passiveItem] };
      return api.extractPostsForDocument(document, location.href, skipIds);
    }

    const board = currentDcardBoardAlias() || 'trending';
    const passiveBoard = getFreshPassiveBoard(board);
    const domResult = api.extractPostsForDocument(document, location.href, skipIds);
    if (passiveBoard?.items?.length) {
      const byId = new Map(passiveBoard.items.map((it) => [it.externalId, it]));
      if (domResult.items.length === 0) {
        const fresh = skipIds ? passiveBoard.items.filter((it) => !skipIds.has(it.externalId)) : passiveBoard.items;
        return { platform: 'dcard', items: fresh };
      }
      const merged = domResult.items.map((domItem) => byId.get(domItem.externalId) || domItem);
      return { platform: 'dcard', items: merged };
    }
    return domResult;
  }

  async function scanAndSend(forceAll) {
    if (inFlight && !forceAll) {
      pendingAutoFlush = true;
      return { skippedInFlight: true };
    }
    const skipIds = forceAll ? null : sentIds;
    const { platform, items } = forceAll
      ? await extractWithDcardApiEnrichment(skipIds)
      : api.extractPostsForDocument(document, location.href, skipIds);
    if (!platform || !items.length) return { platform, found: 0, imported: 0, updated: 0, skipped: 0 };
    const batch = forceAll ? items : items.filter(shouldSendItem);
    if (!batch.length) return { platform, found: items.length, imported: 0, updated: 0, skipped: items.length };

    if (!isExtensionAlive()) {
      return { platform, found: items.length, error: 'Extension context invalidated — reload this tab.' };
    }
    inFlight = true;
    return new Promise((resolve) => {
      safeSendRuntimeMessage({ type: 'NOTES_PUSH_ITEMS', platform, items: batch, source: forceAll ? 'manual' : 'auto' }, (res, errMsg) => {
        inFlight = false;
        if (errMsg) {
          if (!isReplyDropped(errMsg)) errorStreak = Math.min(errorStreak + 1, 6);
          resolve({ platform, found: items.length, error: errMsg });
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
        if (pendingAutoFlush && autoCapture && !autoPausedOnFatal && isExtensionAlive()) {
          pendingAutoFlush = false;
          scheduleAutoFlush(typeof res?.retryAfterMs === 'number' ? res.retryAfterMs : 0);
        }
      });
    });
  }

  function scheduleAutoFlush(minDelayMs = 0) {
    if (!autoCapture || autoPausedOnFatal || flushTimer !== null) return;
    const baseDelay = errorStreak > 0 ? Math.min(BASE_FLUSH_MS * 2 ** errorStreak, MAX_BACKOFF_MS) : BASE_FLUSH_MS;
    const extraDelay = typeof minDelayMs === 'number' && Number.isFinite(minDelayMs) ? minDelayMs : 0;
    const delay = Math.max(baseDelay, extraDelay);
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
    if (!isExtensionAlive()) return;
    const platform = api.detectPlatformFromUrl(location.href);
    if (!platform) return;
    try {
      chrome.storage.local.get(['autoCapture', 'tokens', 'stats'], (data) => {
        if (chrome.runtime?.lastError || !data) return;
        const map = data.autoCapture || {};
        const tokens = data.tokens || {};
        setAutoCapture(!!map[platform]);
        if (platform === 'dcard') {
          const storedRl = Number(data?.stats?.dcard?.rateLimitedUntil || 0);
          if (storedRl > syncedRateLimitedUntil) syncedRateLimitedUntil = storedRl;
          else if (storedRl === 0 || storedRl <= Date.now()) syncedRateLimitedUntil = 0;
          // Passive JSON capture runs automatically on Dcard whenever paired (unless explicitly disabled: `autoCapture.dcard === false`),
          // sending zero extra requests to Dcard.
          const nextEnabled = !!(tokens.dcard || '').trim() && map.dcard !== false;
          dcardPassiveEnabled = nextEnabled;
          if (!passiveReadySent) {
            passiveReadySent = true;
            try {
              window.postMessage({ channel: PASSIVE_READY_CHANNEL }, location.origin);
            } catch {
              // ignore
            }
            readOpenedPostPage();
          }
          if (!nextEnabled) {
            passivePushQueue.clear();
            if (passiveFlushTimer !== null) {
              clearTimeout(passiveFlushTimer);
              passiveFlushTimer = null;
            }
          } else if (passivePushQueue.size > 0) {
            schedulePassivePush();
          }
        }
      });
    } catch {
      contextInvalidated = true;
      teardownOnInvalidation();
    }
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
    if (msg?.type === 'NOTES_DCARD_PAGE_STATE') {
      sendResponse({ ok: true, state: dcardPageState() });
      return false;
    }
    if (msg?.type === 'NOTES_DCARD_FETCH_BOARD') {
      void handleDcardFetchBoard(msg)
        .then(sendResponse)
        .catch((err) => sendResponse({ ok: false, error: err instanceof Error ? err.message : 'Board fetch error' }));
      return true;
    }
    if (msg?.type === 'NOTES_DCARD_FETCH_POST') {
      void handleDcardFetchPost(msg)
        .then(sendResponse)
        .catch((err) => sendResponse({ ok: false, error: err instanceof Error ? err.message : 'Post fetch error' }));
      return true;
    }
    if (msg?.type === 'NOTES_DCARD_FETCH_POST_COMMENTS') {
      void handleDcardFetchPostComments(msg)
        .then(sendResponse)
        .catch((err) => sendResponse({ ok: false, error: err instanceof Error ? err.message : 'Comments fetch error' }));
      return true;
    }
    if (msg?.type === 'NOTES_DCARD_FETCH_TOPIC') {
      void handleDcardFetchTopic(msg)
        .then(sendResponse)
        .catch((err) => sendResponse({ ok: false, error: err instanceof Error ? err.message : 'Topic fetch error' }));
      return true;
    }
    if (msg?.type === 'NOTES_DCARD_FETCH_SUBCOMMENTS') {
      void handleDcardFetchSubcomments(msg)
        .then(sendResponse)
        .catch((err) => sendResponse({ ok: false, error: err instanceof Error ? err.message : 'Subcomment fetch error' }));
      return true;
    }
    return false;
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes.tokens || changes.pushUrl) {
      autoPausedOnFatal = false;
      errorStreak = 0;
      refreshAutoSetting();
      if (autoCapture) scheduleAutoFlush();
    }
    if (changes.autoCapture) refreshAutoSetting();
    if (changes.stats && api.detectPlatformFromUrl(location.href) === 'dcard') {
      const storedRl = Number(changes.stats.newValue?.dcard?.rateLimitedUntil || 0);
      syncedRateLimitedUntil = storedRl > Date.now() ? storedRl : 0;
    }
  });

  /** How long Cloudflare's check may stay on a page before the person is told: most pass by themselves in seconds. */
  const CHALLENGE_GRACE_MS = 15_000;
  const CHALLENGE_WATCH_MS = 10 * 60_000;

  function dcardPageState() {
    if (isCloudflareChallengePage(document)) return 'challenge';
    return typeof api.hasDcardPageContent === 'function' && api.hasDcardPageContent(document) ? 'ready' : 'pending';
  }

  /** Tells the background once Dcard is showing, which clears the notice, or that its page stays on a check. */
  function notifyDcardReadyIfVerified() {
    if (api.detectPlatformFromUrl(location.href) !== 'dcard') return;
    if (window.top !== window) return;
    if (typeof performance !== 'undefined' && performance.now() > 60_000) return;

    const startedAt = Date.now();
    let challengeSince = 0;
    let lastChallengeAt = 0;
    const tryCheck = () => {
      const state = dcardPageState();
      const nowMs = Date.now();
      if (state === 'ready') {
        safeSendRuntimeMessage({ type: 'NOTES_DCARD_PAGE_READY' });
        return 'done';
      }
      if (state === 'challenge') {
        challengeSince ||= nowMs;
        lastChallengeAt = nowMs;
        if (!pageChallengeSent && nowMs - challengeSince >= CHALLENGE_GRACE_MS) {
          pageChallengeSent = true;
          safeSendRuntimeMessage({
            type: 'NOTES_DCARD_PAGE_CHALLENGE',
            url: location.href,
          });
        }
        return nowMs - challengeSince > CHALLENGE_WATCH_MS ? 'done' : 'watching';
      }
      return nowMs - (lastChallengeAt || startedAt) > 15_000 ? 'done' : 'watching';
    };

    if (tryCheck() === 'done') return;

    let done = false;
    let pollId = null;
    let readyObserver = null;
    const cleanup = () => {
      if (done) return;
      done = true;
      if (readyObserver) {
        readyObserver.disconnect();
        readyObserver = null;
      }
      if (pollId !== null) {
        clearInterval(pollId);
        pollId = null;
      }
    };
    const tick = () => {
      if (done) return;
      if (tryCheck() === 'done') cleanup();
    };
    if (typeof MutationObserver === 'function' && (document.body || document.documentElement)) {
      readyObserver = new MutationObserver(tick);
      readyObserver.observe(document.body || document.documentElement, { childList: true, subtree: true });
    }
    pollId = setInterval(tick, 1000);
  }

  refreshAutoSetting();
  notifyDcardReadyIfVerified();
})();
