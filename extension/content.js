// Content script for Instagram, Threads, X, Facebook, and Dcard tabs.
// Supports 1-click "Sync visible posts", optional passive auto-capture while scrolling,
// and background same-origin Dcard API / scroll-fallback sync requested by background.js.
(() => {
  if (globalThis.__notesFeedContentLoaded) return;
  const api = globalThis.NotesFeedExtractors;
  if (!api) return;
  globalThis.__notesFeedContentLoaded = true;

  const sentIds = new Set();
  const sentDcardMeta = new Map();
  const personaAvatarCache = new Map();
  const MAX_SENT_CACHE = 1000;
  const BASE_FLUSH_MS = 2500;
  const MAX_BACKOFF_MS = 60_000;
  const API_TIMEOUT_MS = 10_000;
  let autoCapture = false;
  let autoPausedOnFatal = false;
  let errorStreak = 0;
  let flushTimer = null;
  let inFlight = false;
  let pendingAutoFlush = false;
  let observer = null;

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
    if (!prev.hasRealAuthor && !isGenericAnon(it.author)) return true;
    if (!prev.hasAvatar && typeof it.dcardAuthorAvatar === 'string' && it.dcardAuthorAvatar.startsWith('https://')) return true;
    if (!prev.hasTopics && Array.isArray(it.dcardTopics) && it.dcardTopics.length > 0) return true;
    if (!prev.hasQuoted && Array.isArray(it.dcardQuotedPosts) && it.dcardQuotedPosts.length > 0) return true;
    if (linkCount > (prev.maxLinkCount || 0)) return true;
    if (textLen > prev.maxTextLen && (prev.maxTextLen <= 420 || textLen > prev.maxTextLen + 20)) return true;
    if (imgLen > prev.maxImgLen) return true;
    if (likes > prev.maxLikes) return true;
    if (commCount > prev.maxCommCount) return true;
    if (collections > prev.maxCollections) return true;
    if (impressions > prev.maxImpressions) return true;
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

  async function fetchDcardApiJson(path) {
    try {
      const res = await fetch(path, {
        credentials: 'include',
        headers: { Accept: 'application/json' },
        signal:
          typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
            ? AbortSignal.timeout(API_TIMEOUT_MS)
            : undefined,
      });
      if (res.status === 403 || res.status === 429 || res.status === 503) {
        return { ok: false, blocked: true, status: res.status };
      }
      if (res.status === 404 || res.status === 410) {
        return { ok: false, notFound: true, status: res.status };
      }
      const ct = (res.headers.get('content-type') || '').toLowerCase();
      if (ct.includes('text/html')) {
        // Cloudflare interstitials or WAF challenge pages often return text/html on /service/api/v2/*.
        return { ok: false, blocked: true, status: res.status, htmlResponse: true };
      }
      if (!res.ok) {
        return { ok: false, status: res.status };
      }
      if (!ct.includes('json')) {
        return { ok: false, blocked: true, status: res.status };
      }
      const data = await res.json();
      return { ok: true, data };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'Fetch error' };
    }
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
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

  async function handleDcardFetchBoard(opts = {}) {
    if (isCloudflareChallengePage(document)) {
      return {
        ok: false,
        needsVerification: true,
        error: 'Dcard requires browser verification — open www.dcard.tw in a tab once and try again.',
      };
    }
    const forum = String(opts.forum || '').trim().toLowerCase();
    const limit = Math.max(5, Math.min(40, Number(opts.limit) || 20));
    const popular = opts.sort !== 'latest';
    const allowScrollFallback = opts.allowScrollFallback === true;

    // 1. Primary path: same-origin Dcard v2 JSON API (instant, exact school/job/nickname authors + likes/comments/saved).
    const apiPath =
      !forum || forum === 'trending'
        ? `/service/api/v2/posts?popular=${popular}&limit=${limit}`
        : `/service/api/v2/forums/${encodeURIComponent(forum)}/posts?popular=${popular}&limit=${limit}`;
    const apiRes = await fetchDcardApiJson(apiPath);
    if (apiRes.ok && Array.isArray(apiRes.data)) {
      // Only attach already-cached persona avatars on board listings (0 extra network requests).
      await enrichPersonaAvatars(apiRes.data, 0);
      const items = apiRes.data
        .map((post) => api.extractDcardApiPost(post, null, forum === 'trending' ? '' : forum))
        .filter(Boolean)
        .slice(0, limit);
      return { ok: true, source: 'api', items };
    }

    if (!allowScrollFallback) {
      // If this open tab is already showing the requested board, read its loaded DOM/__NEXT_DATA__ directly
      // without scrolling the user's tab or opening a background tab.
      const requestedBoard = forum || 'trending';
      if (currentDcardBoardAlias() === requestedBoard) {
        const { items } = api.extractPostsForDocument(document, location.href);
        if (items.length > 0) {
          return { ok: true, source: 'dom', items: items.slice(0, limit) };
        }
      }
      return {
        ok: false,
        blocked: !!apiRes.blocked,
        error: apiRes.blocked ? 'Dcard API returned 403/429/503 or challenge HTML' : apiRes.error || 'Dcard API unavailable',
      };
    }

    // 2. Fallback path: already inside a background tab for this board — check challenge, then scroll to collect posts.
    const waitState = await waitForDomCondition(() => document.querySelectorAll('article, a[href*="/p/"]').length > 0, 5000);
    if (waitState === 'challenge') {
      return {
        ok: false,
        needsVerification: true,
        error: 'Dcard requires browser verification — open www.dcard.tw in a tab once and try again.',
      };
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
    for (let step = 0; step < 6 && collected.size < limit; step++) {
      if (isCloudflareChallengePage(document)) {
        return {
          ok: false,
          needsVerification: true,
          error: 'Dcard requires browser verification — open www.dcard.tw in a tab once and try again.',
        };
      }
      window.scrollBy({ top: Math.max(window.innerHeight * 0.85, 700), behavior: 'auto' });
      await sleep(750);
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
      ...(apiRes.blocked ? { apiBlocked: true } : {}),
      items: [...collected.values()].slice(0, limit),
    };
  }

  async function resolvePersonaAvatar(uid) {
    const clean = String(uid || '').replace(/^@+/, '').trim().toLowerCase();
    if (!/^[a-z0-9_.-]{1,50}$/.test(clean)) return { url: '', blocked: false };
    if (personaAvatarCache.has(clean)) return { url: personaAvatarCache.get(clean), blocked: false };
    const res = await fetchDcardApiJson(`/service/api/v2/personas/${encodeURIComponent(clean)}`);
    // Do not poison the negative cache on transient 403/503/network failures.
    if (!res.ok) return { url: '', blocked: !!res.blocked };
    let avatarUrl = '';
    if (res.data && typeof res.data === 'object') {
      const cand = res.data.avatar || res.data.avatarUrl || res.data.photoUrl || '';
      const raw =
        typeof cand === 'string'
          ? cand.trim()
          : typeof cand?.normalizedUrl === 'string'
            ? cand.normalizedUrl.trim()
            : typeof cand?.url === 'string'
              ? cand.url.trim()
              : typeof cand?.src === 'string'
                ? cand.src.trim()
                : '';
      if (raw.startsWith('https://') && !/\.svg(?:[?#]|$)/i.test(raw)) {
        avatarUrl = raw;
      }
    }
    if (personaAvatarCache.size >= 200) {
      const oldest = personaAvatarCache.keys().next().value;
      if (oldest !== undefined) personaAvatarCache.delete(oldest);
    }
    personaAvatarCache.set(clean, avatarUrl);
    return { url: avatarUrl, blocked: false };
  }

  function hasExistingApiAvatar(r) {
    return !!(
      r.avatar ||
      r.avatarUrl ||
      r.personaAvatar ||
      r.persona?.avatar ||
      r.persona?.avatarUrl ||
      r.author?.avatar ||
      r.author?.avatarUrl ||
      r.identity?.avatar ||
      r.profile?.avatar
    );
  }

  function personaUidFromRaw(raw) {
    if (!raw || typeof raw !== 'object') return '';
    const persona = raw.persona && typeof raw.persona === 'object' ? raw.persona : null;
    const dept = typeof raw.department === 'string' ? raw.department.trim() : '';
    const uid =
      (typeof raw.personaUid === 'string' && raw.personaUid.trim()) ||
      (typeof persona?.uid === 'string' && persona.uid.trim()) ||
      (raw.withNickname === true && /^[a-z0-9_.-]{1,50}$/i.test(dept) ? dept : '');
    return uid.replace(/^@+/, '').toLowerCase();
  }

  async function enrichPersonaAvatars(records, maxLookups = 2) {
    const targets = [];
    const seenUids = new Set();
    for (const r of records) {
      if (!r || typeof r !== 'object' || hasExistingApiAvatar(r)) continue;
      const uid = personaUidFromRaw(r);
      if (!uid) continue;
      if (personaAvatarCache.has(uid)) {
        const cached = personaAvatarCache.get(uid);
        if (cached) r.avatar = cached;
        continue;
      }
      if (maxLookups > 0 && !seenUids.has(uid) && seenUids.size < maxLookups) {
        seenUids.add(uid);
      }
      if (seenUids.has(uid)) targets.push({ record: r, uid });
    }
    if (!seenUids.size) return;
    const uids = [...seenUids];
    for (let i = 0; i < uids.length; i++) {
      if (i > 0) await sleep(180);
      const res = await resolvePersonaAvatar(uids[i]);
      if (res.blocked) break;
    }
    for (const { record, uid } of targets) {
      const url = personaAvatarCache.get(uid);
      if (url && !record.avatar) record.avatar = url;
    }
  }

  async function handleDcardFetchTopic(opts = {}) {
    if (isCloudflareChallengePage(document)) {
      return {
        ok: false,
        needsVerification: true,
        error: 'Dcard requires browser verification — open www.dcard.tw in a tab once and try again.',
      };
    }
    const topic = String(opts.topic || '').replace(/^[#＃]+/, '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 40);
    const limit = Math.max(5, Math.min(30, Number(opts.limit) || 20));
    const allowDomFallback = opts.allowDomFallback === true;
    if (!topic || topic === '.' || topic === '..' || topic.includes('/') || topic.includes('\\')) {
      return { ok: false, error: 'Invalid topic name.' };
    }

    const encoded = encodeURIComponent(topic);
    let apiRes = await fetchDcardApiJson(`/service/api/v2/topics/${encoded}/posts?limit=${limit}`);
    if (!apiRes.blocked && (!apiRes.ok || !Array.isArray(apiRes.data) || apiRes.data.length === 0)) {
      await sleep(180);
      const searchRes = await fetchDcardApiJson(`/service/api/v2/search/posts?query=${encoded}&limit=${limit}&sort=like`);
      if (searchRes.ok && Array.isArray(searchRes.data)) {
        apiRes = searchRes;
      } else if (searchRes.blocked) {
        apiRes = searchRes;
      }
    }
    if (apiRes.ok && Array.isArray(apiRes.data)) {
      await enrichPersonaAvatars(apiRes.data, 0);
      const rawItems = apiRes.data
        .map((post) => api.extractDcardApiPost(post, null, ''))
        .filter(Boolean);
      const items = api.normalizeExtractedItems(rawItems).slice(0, limit);
      return { ok: true, topic, source: 'api', items };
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
        blocked: !!apiRes.blocked,
        error: apiRes.blocked ? 'Dcard API returned 403/429/503 or challenge HTML' : apiRes.error || 'Dcard topic API unavailable',
      };
    }

    const waitState = await waitForDomCondition(() => document.querySelectorAll('article, a[href*="/p/"]').length > 0, 5000);
    if (waitState === 'challenge') {
      return {
        ok: false,
        needsVerification: true,
        error: 'Dcard requires browser verification — open www.dcard.tw in a tab once and try again.',
      };
    }
    const { items } = api.extractPostsForDocument(document, location.href);
    return { ok: true, topic, source: 'dom', items: items.slice(0, limit) };
  }

  async function handleDcardFetchPost(opts = {}) {
    if (isCloudflareChallengePage(document)) {
      return {
        ok: false,
        needsVerification: true,
        error: 'Dcard requires browser verification — open www.dcard.tw in a tab once and try again.',
      };
    }
    const postId = String(opts.postId || '').trim();
    const forum = String(opts.forum || '').trim().toLowerCase();
    const allowDomFallback = opts.allowDomFallback === true;
    if (!/^\d{6,15}$/.test(postId)) {
      return { ok: false, error: 'Invalid Dcard post ID.' };
    }

    // 1. Primary path: gentle, sequential same-origin Dcard API v2 calls (avoiding bursty Promise.all fan-outs).
    const postRes = await fetchDcardApiJson(`/service/api/v2/posts/${encodeURIComponent(postId)}`);
    if (postRes.notFound) {
      return {
        ok: false,
        notFound: true,
        status: postRes.status,
        error: 'Dcard post was deleted or not found.',
      };
    }
    if (postRes.ok && postRes.data && typeof postRes.data === 'object' && !Array.isArray(postRes.data)) {
      const encodedId = encodeURIComponent(postId);
      const expectedComments =
        typeof postRes.data.commentCount === 'number' && Number.isFinite(postRes.data.commentCount)
          ? postRes.data.commentCount
          : null;
      let apiThrottled = false;

      let allRes = { ok: false, data: null, blocked: false };
      let popularRes = { ok: false, data: null, blocked: false };
      if (expectedComments !== 0) {
        await sleep(160);
        allRes = await fetchDcardApiJson(`/service/api/v2/posts/${encodedId}/comments?limit=50`);
        if (allRes.blocked) apiThrottled = true;
        const shouldFetchPopular =
          expectedComments !== null
            ? expectedComments > 10
            : Array.isArray(allRes.data) && allRes.data.length >= 10;
        if (!apiThrottled && shouldFetchPopular) {
          await sleep(160);
          popularRes = await fetchDcardApiJson(`/service/api/v2/posts/${encodedId}/comments?popular=true&limit=10`);
          if (popularRes.blocked) apiThrottled = true;
        }
      }
      const byFloor = new Map();
      const orderedComments = [];
      const addComment = (c, flags = {}) => {
        if (!c || typeof c !== 'object') return;
        const fl = Number(c.floor);
        if (!Number.isInteger(fl) || fl < 1) return;
        const existing = byFloor.get(fl);
        if (!existing) {
          const entry = { ...c, ...flags };
          byFloor.set(fl, entry);
          orderedComments.push(entry);
        } else {
          if (flags.__isPopular) existing.__isPopular = true;
          if (flags.__isPinned) existing.__isPinned = true;
          if (c.pinned === true || c.isPinned === true) existing.pinned = true;
        }
      };
      if (popularRes.ok && Array.isArray(popularRes.data)) {
        for (const c of popularRes.data) addComment(c, { __isPopular: true });
      }
      if (allRes.ok && Array.isArray(allRes.data)) {
        for (const c of allRes.data) addComment(c);
      }

      // Ensure OP-pinned comment is captured at the front even if it's beyond floor 50.
      const pinnedId =
        postRes.data.pinnedCommentId !== undefined && postRes.data.pinnedCommentId !== null
          ? String(postRes.data.pinnedCommentId).trim()
          : '';
      if (pinnedId) {
        const existingPinned = orderedComments.find((c) => c.id !== undefined && String(c.id) === pinnedId);
        if (existingPinned) {
          existingPinned.__isPinned = true;
        } else if (postRes.data.pinnedComment && typeof postRes.data.pinnedComment === 'object') {
          addComment(postRes.data.pinnedComment, { __isPinned: true });
        } else if (!apiThrottled) {
          await sleep(160);
          const pinnedRes = await fetchDcardApiJson(
            `/service/api/v2/posts/${encodedId}/comments/${encodeURIComponent(pinnedId)}`,
          );
          if (pinnedRes.blocked) apiThrottled = true;
          else if (pinnedRes.ok && pinnedRes.data && typeof pinnedRes.data === 'object' && !Array.isArray(pinnedRes.data)) {
            addComment(pinnedRes.data, { __isPinned: true });
          }
        }
      }
      // Prioritize pinned, then popular, then chronological floors so >B50 pinned/popular comments are never truncated.
      orderedComments.sort((a, b) => {
        const pA = a.__isPinned || a.pinned || a.isPinned ? 2 : a.__isPopular || a.isPopular ? 1 : 0;
        const pB = b.__isPinned || b.pinned || b.isPinned ? 2 : b.__isPopular || b.isPopular ? 1 : 0;
        if (pA !== pB) return pB - pA;
        return (Number(a.floor) || 0) - (Number(b.floor) || 0);
      });

      // Gently fetch nested subcomments (B1-1, B1-2…) sequentially for top 4 comments with replies, stopping immediately on 403/503.
      if (!apiThrottled) {
        const parentsWithReplies = orderedComments
          .filter((c) => c.id && typeof c.subCommentCount === 'number' && c.subCommentCount > 0)
          .sort((a, b) => {
            const scoreA = (a.__isPinned || a.pinned ? 2 : 0) + (a.__isPopular ? 1 : 0);
            const scoreB = (b.__isPinned || b.pinned ? 2 : 0) + (b.__isPopular ? 1 : 0);
            if (scoreA !== scoreB) return scoreB - scoreA;
            return (Number(a.floor) || 0) - (Number(b.floor) || 0);
          })
          .slice(0, 4);
        for (const parent of parentsWithReplies) {
          await sleep(180);
          const pid = encodeURIComponent(String(parent.id));
          let subRes = await fetchDcardApiJson(`/service/api/v2/posts/${encodedId}/comments?parentId=${pid}&limit=15`);
          if (subRes.blocked) {
            apiThrottled = true;
            break;
          }
          if (!subRes.ok || !Array.isArray(subRes.data)) {
            await sleep(160);
            subRes = await fetchDcardApiJson(`/service/api/v2/posts/${encodedId}/comments/${pid}/subComments?limit=15`);
            if (subRes.blocked) {
              apiThrottled = true;
              break;
            }
          }
          if (subRes.ok && Array.isArray(subRes.data) && subRes.data.length > 0) {
            parent.__subComments = subRes.data;
          }
        }
      }

      // Sequentially resolve up to 2 embedded / referenced Dcard post URLs into rich quoted-post cards.
      const extraQuotedPosts = [];
      if (!apiThrottled && typeof api.extractDcardReferencedPostUrls === 'function') {
        const existingQuotedIds = new Set([postId]);
        for (const qField of ['quotePost', 'quotedPost', 'replyPost', 'repliedPost']) {
          const qObj = postRes.data[qField];
          if (qObj && typeof qObj === 'object' && qObj.id !== undefined) {
            existingQuotedIds.add(String(qObj.id));
          }
        }
        const refUrls = api
          .extractDcardReferencedPostUrls(postRes.data.content || '', postRes.data.links || null, postId)
          .filter((r) => !existingQuotedIds.has(r.postId))
          .slice(0, 2);
        for (const ref of refUrls) {
          await sleep(180);
          const rr = await fetchDcardApiJson(`/service/api/v2/posts/${encodeURIComponent(ref.postId)}`);
          if (rr.blocked) {
            apiThrottled = true;
            break;
          }
          if (rr.ok && rr.data && typeof rr.data === 'object' && !Array.isArray(rr.data)) {
            extraQuotedPosts.push(rr.data);
          }
        }
      }

      await enrichPersonaAvatars(
        [
          postRes.data,
          ...orderedComments.slice(0, 15),
          ...orderedComments.flatMap((c) => (Array.isArray(c.__subComments) ? c.__subComments.slice(0, 3) : [])),
          ...extraQuotedPosts,
        ],
        apiThrottled ? 0 : 2,
      );
      const item = api.extractDcardApiPost(
        postRes.data,
        orderedComments.length ? orderedComments : null,
        forum,
        extraQuotedPosts.length ? extraQuotedPosts : null,
      );
      if (item) {
        return { ok: true, source: 'api', item };
      }
    }

    if (!allowDomFallback) {
      // If this open tab is already viewing this exact post, read its loaded DOM/__NEXT_DATA__ directly.
      const pagePost =
        typeof api.parseDcardPostHref === 'function' ? api.parseDcardPostHref(location.href, location.href) : null;
      if (pagePost?.postId === postId) {
        const { items } = api.extractPostsForDocument(document, location.href);
        if (items.length > 0) {
          return { ok: true, source: 'dom', item: items[0] };
        }
      }
      return {
        ok: false,
        blocked: !!postRes.blocked,
        error: postRes.blocked ? 'Dcard API returned 403/429/503 or challenge HTML' : postRes.error || 'Dcard post API unavailable',
      };
    }

    // 2. Fallback path: inside a background tab navigated to the post URL — wait for article + lazy comments, then extract DOM.
    const waitState = await waitForDomCondition(() => !!document.querySelector('h1'), 5000);
    if (waitState === 'challenge') {
      return {
        ok: false,
        needsVerification: true,
        error: 'Dcard requires browser verification — open www.dcard.tw in a tab once and try again.',
      };
    }

    // Gentle scroll to trigger lazy comment rendering below the fold.
    const scrollTarget = Math.min(document.documentElement?.scrollHeight || 1600, 2200);
    window.scrollTo({ top: scrollTarget, behavior: 'auto' });
    await sleep(900);

    const { items } = api.extractPostsForDocument(document, location.href);
    if (!items.length) {
      return { ok: false, error: 'Could not read Dcard post content from page.' };
    }
    return { ok: true, source: 'dom', item: items[0] };
  }

  /**
   * When manually syncing a Dcard tab, enrich DOM items with same-origin API data when available
   * so real school/job/nickname authors, saved counts, and B1/B2 comments are always captured.
   */
  async function extractWithDcardApiEnrichment(skipIds) {
    const platform = api.detectPlatformFromUrl(location.href);
    if (platform !== 'dcard') {
      return api.extractPostsForDocument(document, location.href, skipIds);
    }

    const pagePost = typeof api.parseDcardPostHref === 'function' ? api.parseDcardPostHref(location.href, location.href) : null;
    if (pagePost) {
      const apiPost = await handleDcardFetchPost({ postId: pagePost.postId, forum: pagePost.forum, allowDomFallback: false });
      if (apiPost.ok && apiPost.item) {
        return { platform: 'dcard', items: [apiPost.item] };
      }
      return api.extractPostsForDocument(document, location.href, skipIds);
    }

    const domResult = api.extractPostsForDocument(document, location.href, skipIds);
    // On a forum page, if DOM items are mostly missing collectionCount or author, merge in same-origin API data.
    const needsEnrich =
      domResult.items.length === 0 ||
      domResult.items.some((it) => it.dcardCollectionCount === undefined || isGenericAnon(it.author));
    if (needsEnrich) {
      const forumMatch = location.pathname.match(/^\/f\/([a-z0-9_]{1,40})(?:\/|$)/i);
      const forum = forumMatch ? forumMatch[1].toLowerCase() : 'trending';
      const apiBoard = await handleDcardFetchBoard({ forum, limit: 30, allowScrollFallback: false });
      if (apiBoard.ok && apiBoard.items.length > 0) {
        const byId = new Map(apiBoard.items.map((it) => [it.externalId, it]));
        if (domResult.items.length === 0) {
          const fresh = skipIds ? apiBoard.items.filter((it) => !skipIds.has(it.externalId)) : apiBoard.items;
          return { platform: 'dcard', items: fresh };
        }
        const merged = domResult.items.map((domItem) => byId.get(domItem.externalId) || domItem);
        return { platform: 'dcard', items: merged };
      }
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
    if (msg?.type === 'NOTES_DCARD_FETCH_TOPIC') {
      void handleDcardFetchTopic(msg)
        .then(sendResponse)
        .catch((err) => sendResponse({ ok: false, error: err instanceof Error ? err.message : 'Topic fetch error' }));
      return true;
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

  function notifyDcardReadyIfVerified() {
    if (api.detectPlatformFromUrl(location.href) !== 'dcard') return;
    // Only clear verification from a freshly loaded top-level Dcard page, never from an older tab programmatically injected hours later.
    if (window.top !== window) return;
    if (typeof performance !== 'undefined' && performance.now() > 60_000) return;

    const tryCheck = () => {
      if (isCloudflareChallengePage(document)) return 'blocked';
      if (typeof api.hasDcardPageContent === 'function' && api.hasDcardPageContent(document)) {
        try {
          chrome.runtime.sendMessage({ type: 'NOTES_DCARD_PAGE_READY' }, () => {
            void chrome.runtime.lastError;
          });
        } catch {
          // Ignore extension unload races.
        }
        return 'sent';
      }
      return 'pending';
    };

    if (tryCheck() !== 'pending') return;

    // Client-hydrated Dcard SPA pages may finish rendering shortly after document_idle; observe briefly up to 15s.
    let done = false;
    let pollId = null;
    let timeoutId = null;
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
      if (timeoutId !== null) {
        clearTimeout(timeoutId);
        timeoutId = null;
      }
    };
    const tick = () => {
      if (done) return;
      if (tryCheck() !== 'pending') cleanup();
    };
    if (typeof MutationObserver === 'function' && (document.body || document.documentElement)) {
      readyObserver = new MutationObserver(tick);
      readyObserver.observe(document.body || document.documentElement, { childList: true, subtree: true });
    }
    pollId = setInterval(tick, 1000);
    timeoutId = setTimeout(cleanup, 15_000);
  }

  refreshAutoSetting();
  notifyDcardReadyIfVerified();
})();
