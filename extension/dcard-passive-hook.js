// Read-only MAIN-world passive observer for Dcard's own SPA network responses.
// Runs at document_start strictly on dcard.tw so when the user browses (or our extension
// gently SPA-clicks a board/post link), Dcard's OWN JSON responses are captured with ZERO
// extra artificial /service/api/v2/ requests.
//
// Strict invariants:
// - Read-only: never alters, delays, blocks, retries, or initiates any network request.
// - Never reads cookies, tokens, Authorization headers, or private endpoints (/me, /messages, etc.).
// - Only observes same-origin GET responses to public Dcard post/board/comment/topic JSON endpoints and post pages.
// - Emits `kind: 'rate_limit'` immediately on HTTP 429 and `kind: 'verify'` on HTTP 403/503 or HTML challenge responses.
(() => {
  const HOOK_GUARD = Symbol.for('notes.dcard.passive.hooked');
  if (globalThis[HOOK_GUARD]) return;
  Object.defineProperty(globalThis, HOOK_GUARD, { value: true, enumerable: false, configurable: false });

  const CHANNEL = 'notes-dcard-passive';
  const READY_CHANNEL = 'notes-dcard-passive-ready';
  const MAX_JSON_BYTES = 1_500_000;
  const MAX_PRE_READY_QUEUE = 10;

  let contentReady = false;
  let preReadyQueue = [];

  // Auto-drop pre-ready buffer after 15s in case content.js never mounts (e.g. non-standard frame).
  const preReadyTimer = setTimeout(() => {
    preReadyQueue = [];
  }, 15_000);

  window.addEventListener('message', (ev) => {
    if (ev.source !== window || ev.origin !== location.origin) return;
    if (ev.data && ev.data.channel === READY_CHANNEL) {
      contentReady = true;
      clearTimeout(preReadyTimer);
      const pending = preReadyQueue;
      preReadyQueue = [];
      for (const item of pending) {
        try {
          window.postMessage(item, location.origin);
        } catch {
          // Never disturb Dcard's own runtime.
        }
      }
    }
  });

  function classifyDcardEndpoint(rawUrl) {
    if (!rawUrl || typeof rawUrl !== 'string') return null;
    let u;
    try {
      u = new URL(rawUrl, location.origin);
    } catch {
      return null;
    }
    if (u.origin !== location.origin) return null;
    const p = u.pathname;

    // 0. A post opened by a click: its page data, with the post and its first comments, instead of JSON.
    const pageMatch = u.searchParams.has('_rsc') ? p.match(/^\/f\/[a-z0-9_]{1,40}\/p\/(\d{6,15})\/?$/i) : null;
    if (pageMatch) return { kind: 'page', postId: pageMatch[1] };

    // Comments sorted by likes (v2/commentRanking) or by age (v3). "nextKey" asks for more of them.
    const sortedMatch =
      p.match(/^\/service\/api\/v2\/commentRanking\/posts\/(\d{6,15})\/comments\/?$/) ||
      p.match(/^\/service\/api\/v3\/posts\/(\d{6,15})\/comments\/?$/);
    if (sortedMatch) {
      return {
        kind: 'comments',
        postId: sortedMatch[1],
        popular: false,
        paginated: u.searchParams.has('nextKey'),
        parentId: (u.searchParams.get('parentId') || '').trim(),
      };
    }

    if (!p.startsWith('/service/api/v2/')) return null;

    // 1. Single post comments: /service/api/v2/posts/:id/comments
    const commentsMatch = p.match(/^\/service\/api\/v2\/posts\/(\d{6,15})\/comments\/?$/);
    if (commentsMatch) {
      return {
        kind: 'comments',
        postId: commentsMatch[1],
        popular: u.searchParams.get('popular') === 'true',
        paginated: u.searchParams.has('after') || u.searchParams.has('ids'),
        parentId: (u.searchParams.get('parentId') || '').trim(),
      };
    }

    // 2. Subcomments alternate route: /service/api/v2/posts/:id/comments/:cid/subComments
    const subMatch = p.match(/^\/service\/api\/v2\/posts\/(\d{6,15})\/comments\/([a-zA-Z0-9_-]{1,64})\/subComments\/?$/);
    if (subMatch) {
      return {
        kind: 'comments',
        postId: subMatch[1],
        popular: false,
        parentId: subMatch[2],
      };
    }

    // 3. Single post detail: /service/api/v2/posts/:id
    const postMatch = p.match(/^\/service\/api\/v2\/posts\/(\d{6,15})\/?$/);
    if (postMatch) {
      return {
        kind: 'post',
        postId: postMatch[1],
      };
    }

    // 4. Forum board list: /service/api/v2/forums/:forum/posts
    const forumMatch = p.match(/^\/service\/api\/v2\/forums\/([a-z0-9_]{1,40})\/posts\/?$/i);
    if (forumMatch) {
      const limitParam = Number(u.searchParams.get('limit') || 0);
      const isNonHead =
        u.searchParams.has('before') ||
        u.searchParams.get('pinned') === 'true' ||
        u.searchParams.has('ids') ||
        (limitParam > 0 && limitParam < 10);
      return {
        kind: 'board',
        forum: forumMatch[1].toLowerCase(),
        popular: u.searchParams.get('popular') !== 'false',
        paginated: isNonHead,
      };
    }

    // 5. All/trending board list: /service/api/v2/posts
    if (p === '/service/api/v2/posts' || p === '/service/api/v2/posts/') {
      const limitParam = Number(u.searchParams.get('limit') || 0);
      const isNonHead =
        u.searchParams.has('before') ||
        u.searchParams.get('pinned') === 'true' ||
        u.searchParams.has('ids') ||
        (limitParam > 0 && limitParam < 10);
      return {
        kind: 'board',
        forum: 'trending',
        popular: u.searchParams.get('popular') !== 'false',
        paginated: isNonHead,
      };
    }

    // 6. Topic posts: /service/api/v2/topics/:topic/posts
    const topicMatch = p.match(/^\/service\/api\/v2\/topics\/([^/]{1,120})\/posts\/?$/);
    if (topicMatch) {
      let topic = topicMatch[1];
      try {
        topic = decodeURIComponent(topic);
      } catch {
        // keep raw
      }
      return {
        kind: 'topic',
        topic,
      };
    }

    // 7. Search posts: /service/api/v2/search/posts?query=...
    if (p === '/service/api/v2/search/posts' || p === '/service/api/v2/search/posts/') {
      const q = (u.searchParams.get('query') || '').trim();
      if (q) return { kind: 'topic', topic: q };
    }

    return null;
  }

  function postPassive(payload) {
    const envelope = { channel: CHANNEL, ...payload };
    if (!contentReady) {
      const isAlert = payload?.kind === 'rate_limit' || payload?.kind === 'verify';
      const dupAlert = isAlert && preReadyQueue.some((item) => item?.kind === payload.kind);
      if (!dupAlert) {
        if (preReadyQueue.length >= MAX_PRE_READY_QUEUE) {
          // Evict the oldest non-alert entry first so startup 429 / Cloudflare verify signals are never dropped.
          const dropIdx = preReadyQueue.findIndex(
            (item) => item?.kind !== 'rate_limit' && item?.kind !== 'verify',
          );
          preReadyQueue.splice(dropIdx >= 0 ? dropIdx : 0, 1);
        }
        preReadyQueue.push(envelope);
      }
    }
    try {
      window.postMessage(envelope, location.origin);
    } catch {
      // Never disturb Dcard's own runtime.
    }
  }

  function handleStatus(meta, status, contentType = '', cfMitigated = '') {
    if (status === 429) {
      postPassive({
        kind: 'rate_limit',
        status: 429,
        endpointKind: meta?.kind || 'board',
        ...(meta?.postId ? { postId: meta.postId } : {}),
        ...(meta?.forum ? { forum: meta.forum } : {}),
        ...(meta?.topic ? { topic: meta.topic } : {}),
      });
      return false;
    }
    const ct = typeof contentType === 'string' ? contentType.toLowerCase() : '';
    const isJson = ct.includes('json');
    const isHtml = ct.includes('text/html');
    const hasCfChallenge = typeof cfMitigated === 'string' && cfMitigated.toLowerCase().includes('challenge');
    // Only treat as Cloudflare verification when `cf-mitigated: challenge`, an HTML response on a JSON API route,
    // or a non-JSON 403/503 is returned — never poison global cooldown on Dcard's own 403 JSON (18+/login-gated).
    if (hasCfChallenge || (isHtml && status >= 200) || ((status === 403 || status === 503) && !isJson)) {
      postPassive({
        kind: 'verify',
        status: Number(status) || 403,
        endpointKind: meta?.kind || 'post',
        ...(meta?.postId ? { postId: meta.postId } : {}),
        ...(meta?.forum ? { forum: meta.forum } : {}),
        ...(meta?.topic ? { topic: meta.topic } : {}),
        ...(isHtml ? { htmlResponse: true } : {}),
      });
      return false;
    }
    return status >= 200 && status < 300;
  }

  // 1. Passive fetch observer
  if (typeof window.fetch === 'function') {
    const origFetch = window.fetch;
    window.fetch = function notesPassiveFetch(input, init) {
      let url = '';
      let method = 'GET';
      try {
        if (typeof input === 'string') url = input;
        else if (input instanceof URL) url = input.href;
        else if (input && typeof input.url === 'string') {
          url = input.url;
          if (typeof input.method === 'string') method = input.method.toUpperCase();
        }
        if (init && typeof init.method === 'string') method = init.method.toUpperCase();
      } catch {
        url = '';
      }

      const meta = method === 'GET' ? classifyDcardEndpoint(url) : null;
      const promise = origFetch.apply(this, arguments);
      if (!meta || !promise || typeof promise.then !== 'function') return promise;

      try {
        promise.then(
          (res) => {
            try {
              if (!res) return;
              const ct = (res.headers && typeof res.headers.get === 'function' ? res.headers.get('content-type') || '' : '').toLowerCase();
              if (meta.kind === 'page') {
                if (res.status === 429) handleStatus({ ...meta, kind: 'post' }, 429);
                // Refused otherwise, Dcard loads the page itself, where a check shows: nothing to say here.
                if (!res.ok || !ct.includes('text/x-component') || typeof res.clone !== 'function') return;
                res
                  .clone()
                  .arrayBuffer()
                  .then((buffer) => {
                    if (buffer.byteLength > 0 && buffer.byteLength <= MAX_JSON_BYTES) {
                      postPassive({ ...meta, bytes: new Uint8Array(buffer) });
                    }
                  })
                  .catch(() => undefined);
                return;
              }
              const cfMitigated =
                res.headers && typeof res.headers.get === 'function' ? res.headers.get('cf-mitigated') || '' : '';
              if (!handleStatus(meta, res.status, ct, cfMitigated)) return;
              if (!ct.includes('json')) return;
              const len = Number(res.headers?.get?.('content-length') || 0);
              if (len > MAX_JSON_BYTES) return;
              if (typeof res.clone !== 'function') return;
              res
                .clone()
                .text()
                .then((text) => {
                  try {
                    if (typeof text !== 'string' || text.length === 0 || text.length > MAX_JSON_BYTES) return;
                    const data = JSON.parse(text);
                    if (data !== null && typeof data === 'object') {
                      postPassive({ ...meta, data });
                    }
                  } catch {
                    // Ignore malformed JSON.
                  }
                })
                .catch(() => undefined);
            } catch {
              // Never allow unhandled rejections into Dcard's page runtime.
            }
          },
          () => undefined,
        );
      } catch {
        // Ignore observer errors.
      }
      return promise;
    };
  }

  // 2. Passive XMLHttpRequest observer
  if (typeof window.XMLHttpRequest === 'function' && window.XMLHttpRequest.prototype) {
    const proto = window.XMLHttpRequest.prototype;
    const origOpen = proto.open;
    const origSend = proto.send;
    proto.open = function notesPassiveOpen(method, url) {
      try {
        const m = String(method || 'GET').toUpperCase();
        this.__notesPassiveMeta = m === 'GET' ? classifyDcardEndpoint(String(url || '')) : null;
      } catch {
        this.__notesPassiveMeta = null;
      }
      return origOpen.apply(this, arguments);
    };
    proto.send = function notesPassiveSend() {
      if (this.__notesPassiveMeta && !this.__notesPassiveBound) {
        this.__notesPassiveBound = true;
        this.addEventListener('load', () => {
          // Always read current meta on `this` (never close over an earlier request's meta) so reused XHR instances
          // cannot leak private/mutating responses under a stale public endpoint tag.
          const meta = this.__notesPassiveMeta;
          this.__notesPassiveMeta = null;
          if (!meta) return;
          try {
            const ct = String(this.getResponseHeader('content-type') || '').toLowerCase();
            const cfMitigated = String(this.getResponseHeader('cf-mitigated') || '');
            if (!handleStatus(meta, this.status, ct, cfMitigated)) return;
            if (!ct.includes('json')) return;
            const cl = Number(this.getResponseHeader('content-length') || 0);
            if (Number.isFinite(cl) && cl > MAX_JSON_BYTES) return;
            if (this.responseType === 'json' && this.response && typeof this.response === 'object') {
              // Always enforce decoded size caps for responseType='json' (covers chunked, compressed, or malformed Content-Length).
              if (Array.isArray(this.response) && this.response.length > 200) return;
              const serialized = JSON.stringify(this.response);
              if (!serialized || serialized.length > MAX_JSON_BYTES) return;
              postPassive({ ...meta, data: this.response });
            } else if ((!this.responseType || this.responseType === 'text') && typeof this.responseText === 'string' && this.responseText.length <= MAX_JSON_BYTES) {
              const data = JSON.parse(this.responseText);
              if (data !== null && typeof data === 'object') {
                postPassive({ ...meta, data });
              }
            }
          } catch {
            // Ignore malformed JSON.
          }
        });
      }
      return origSend.apply(this, arguments);
    };
  }
})();
