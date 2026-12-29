// Pure DOM extractors for Instagram, Threads, X (Twitter), and Facebook.
// Loaded in Manifest V3 content scripts & popup (globalThis.NotesFeedExtractors)
// and in Playwright / CommonJS tests via `module.exports`.
(function (root) {
  'use strict';

  const DEFAULT_PUSH_URL = 'https://notes-app.yuncheng-dev.workers.dev/api/feeds/push';
  const MAX_IMAGES = 6;
  const MAX_TEXT = 8000;
  const MAX_ITEMS_PER_SCAN = 40;

  function detectPlatformFromUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== 'string') return null;
    try {
      const host = new URL(rawUrl).hostname.toLowerCase();
      if (host === 'instagram.com' || host.endsWith('.instagram.com')) return 'instagram';
      if (host === 'threads.net' || host.endsWith('.threads.net') || host === 'threads.com' || host.endsWith('.threads.com')) return 'threads';
      if (host === 'x.com' || host.endsWith('.x.com') || host === 'twitter.com' || host.endsWith('.twitter.com')) return 'x';
      if (host === 'facebook.com' || host.endsWith('.facebook.com')) return 'facebook';
      if (host === 'dcard.tw' || host.endsWith('.dcard.tw')) return 'dcard';
    } catch {
      return null;
    }
    return null;
  }

  function hashString(input) {
    let h1 = 0x811c9dc5;
    let h2 = 0x9e3779b9;
    for (let i = 0; i < input.length; i++) {
      const c = input.charCodeAt(i);
      h1 = Math.imul(h1 ^ c, 0x01000193);
      h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b);
    }
    return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
  }

  function stripQueryHash(rawUrl) {
    if (!rawUrl || typeof rawUrl !== 'string') return '';
    try {
      const u = new URL(rawUrl);
      return `${u.origin}${u.pathname}`;
    } catch {
      return rawUrl.split(/[?#]/)[0];
    }
  }

  function absUrl(href, baseUrl) {
    if (!href || typeof href !== 'string') return '';
    try {
      const u = new URL(href, baseUrl);
      if (u.protocol !== 'https:' && u.protocol !== 'http:') return '';
      return u.href;
    } catch {
      return '';
    }
  }

  function resolveImageSrc(img) {
    const cur = typeof img.currentSrc === 'string' ? img.currentSrc.trim() : '';
    const attr = (img.getAttribute('src') || '').trim();
    if (cur.startsWith('https://')) return cur;
    if (attr.startsWith('https://')) return attr;
    return cur || attr;
  }

  function isContentImage(img, src) {
    if (!src || !src.startsWith('https://')) return false;
    if (/emoji|static\.xx\.fbcdn\.net\/images\/emoji|twemoji|profile_images|s150x150|p50x50|p40x40|p32x32/i.test(src)) {
      return false;
    }
    const alt = (img.getAttribute('alt') || '').toLowerCase();
    if (alt.includes('profile picture') || alt.includes("'s avatar")) return false;

    // Reject if EITHER rendered dimensions OR natural dimensions are explicitly tiny (blocks Retina 32px avatars).
    const rw = Number(img.clientWidth || img.width || img.getAttribute('width') || 0);
    const rh = Number(img.clientHeight || img.height || img.getAttribute('height') || 0);
    const nw = Number(img.naturalWidth || 0);
    const nh = Number(img.naturalHeight || 0);
    if ((rw > 0 && rw < 80) || (rh > 0 && rh < 80)) return false;
    if ((nw > 0 && nw < 80) || (nh > 0 && nh < 80)) return false;
    return true;
  }

  function parseTimeEl(container) {
    const timeEl = container.querySelector('time[datetime]');
    const dt = timeEl ? timeEl.getAttribute('datetime') : null;
    if (!dt) return undefined;
    const ms = Date.parse(dt);
    return Number.isFinite(ms) && ms > 0 ? ms : undefined;
  }

  function normalizeTextNoTruncate(raw) {
    return (raw || '')
      .replace(/\r\n|\r/g, '\n')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  function cleanText(raw) {
    return normalizeTextNoTruncate(raw).slice(0, MAX_TEXT);
  }

  function collectImages(container, selector, filterFn) {
    const out = [];
    const seen = new Set();
    const imgs = container.querySelectorAll(selector || 'img');
    for (const img of imgs) {
      if (filterFn && !filterFn(img)) continue;
      const src = resolveImageSrc(img);
      if (!isContentImage(img, src) || seen.has(src)) continue;
      seen.add(src);
      out.push(src);
      if (out.length >= MAX_IMAGES) break;
    }
    return out;
  }

  function hasSponsoredMarker(el, patterns) {
    const nodes = el.querySelectorAll('span, a, div');
    let leafChecked = 0;
    for (const node of nodes) {
      // Count ONLY leaf nodes so deeply nested wrapper <div>s never exhaust the budget before the ad label.
      if (node.children.length > 0) continue;
      if (++leafChecked > 150) break;
      const t = (node.textContent || '').trim();
      if (!t || t.length > 32) continue;
      for (const re of patterns) {
        if (re.test(t)) return true;
      }
    }
    return false;
  }

  function extractInstagramPosts(doc, baseUrl = 'https://www.instagram.com/', skipIds = null) {
    const articles = doc.querySelectorAll('article');
    const items = [];
    for (const article of articles) {
      if (items.length >= MAX_ITEMS_PER_SCAN) break;
      if (hasSponsoredMarker(article, [/^sponsored$/i, /^paid partnership$/i, /^ad$/i])) continue;

      let permalink = '';
      let shortcode = '';
      for (const a of article.querySelectorAll('a[href]')) {
        const href = a.getAttribute('href') || '';
        const m = /\/(p|reel|tv)\/([A-Za-z0-9_-]{5,30})\/?/.exec(href);
        if (m) {
          shortcode = m[2];
          permalink = absUrl(`/${m[1]}/${m[2]}/`, baseUrl);
          break;
        }
      }
      if (shortcode && skipIds && skipIds.has(`ig:${shortcode}`)) continue;

      let author = '';
      const header = article.querySelector('header') || article;
      for (const a of header.querySelectorAll('a[href]')) {
        const href = a.getAttribute('href') || '';
        const m = /^\/([A-Za-z0-9._]{1,40})\/?$/.exec(href);
        if (m && !['explore', 'reels', 'direct', 'accounts', 'p', 'reel', 'stories'].includes(m[1])) {
          author = `@${m[1]}`;
          break;
        }
      }

      const captionParts = [];
      for (const el of article.querySelectorAll('h1, ul li span[dir="auto"], div[dir="auto"] > span, span[dir="auto"]')) {
        if (el.closest('header')) continue;
        if (el.querySelector('span[dir="auto"]')) continue;
        const t = cleanText(el.textContent || '');
        if (!t || t === author.slice(1) || t === author) continue;
        if (
          /^(like|comment|share|save|more|verified|follow|following|original audio|audio is muted|suggested for you|\d+[smhdw]|\d[\d,.]*[km]?\s+likes?|\d[\d,.]*[km]?\s+comments?|view all \d[\d,.]* comments?|liked by .+)$/i.test(
            t,
          )
        ) {
          continue;
        }
        if (t.length >= 2 && !captionParts.includes(t)) {
          captionParts.push(t);
          if (captionParts.length >= 3) break;
        }
      }
      const text = cleanText(captionParts.join('\n\n'));
      const images = collectImages(article, 'img');
      const publishedAt = parseTimeEl(article);

      if (!text && !images.length) continue;
      const externalId = shortcode
        ? `ig:${shortcode}`
        : `ig:h:${hashString([author, text.slice(0, 200), stripQueryHash(images[0] || '')].join('|'))}`;
      if (skipIds && skipIds.has(externalId)) continue;

      items.push({
        externalId,
        platform: 'instagram',
        author,
        text,
        url: permalink || undefined,
        publishedAt,
        images,
      });
    }
    return normalizeExtractedItems(items);
  }

  function extractThreadsPosts(doc, baseUrl = 'https://www.threads.net/', skipIds = null) {
    const containers = doc.querySelectorAll('[data-pressable-container="true"], article');
    const items = [];
    for (const box of containers) {
      if (items.length >= MAX_ITEMS_PER_SCAN) break;
      // Skip nested quoted-post containers inside an outer Threads post.
      if (box.parentElement && box.parentElement.closest('[data-pressable-container="true"], article')) continue;
      if (hasSponsoredMarker(box, [/^sponsored$/i, /^ad$/i])) continue;

      const belongsToBox = (el) => el.closest('[data-pressable-container="true"], article') === box;

      let permalink = '';
      let postId = '';
      let author = '';
      for (const a of box.querySelectorAll('a[href]')) {
        if (!belongsToBox(a)) continue;
        const href = a.getAttribute('href') || '';
        const pm = /\/@([A-Za-z0-9._]{1,40})\/post\/([A-Za-z0-9_-]{4,40})/.exec(href);
        if (pm) {
          author = author || `@${pm[1]}`;
          postId = pm[2];
          permalink = absUrl(`/@${pm[1]}/post/${pm[2]}`, baseUrl);
          break;
        }
        if (!author) {
          const am = /^\/@([A-Za-z0-9._]{1,40})\/?$/.exec(href);
          if (am) author = `@${am[1]}`;
        }
      }
      if (!postId) continue;
      if (skipIds && skipIds.has(`threads:${postId}`)) continue;

      const textParts = [];
      for (const el of box.querySelectorAll('div[dir="auto"], span[dir="auto"]')) {
        if (!belongsToBox(el)) continue;
        if (el.closest('a[href^="/@"]')) continue;
        // Skip wrapper divs that contain nested block `div[dir="auto"]`, but keep `div[dir="auto"]` with inline `span`s (mentions/hashtags).
        if (el.tagName === 'DIV' && el.querySelector('div[dir="auto"]')) continue;
        if (el.tagName === 'SPAN' && el.parentElement && el.parentElement.closest('div[dir="auto"]')) continue;
        const t = cleanText(el.textContent || '');
        if (!t || t === author || t === author.slice(1)) continue;
        if (/^(\d+[smhdw]|\d+(?:\.\d+)?[km]?|like|reply|repost|share|translate|follow)$/i.test(t)) continue;
        if (!textParts.includes(t)) textParts.push(t);
      }
      const text = cleanText(textParts.join('\n'));
      const images = collectImages(box, 'img', belongsToBox);
      const publishedAt = parseTimeEl(box);

      if (!text && !images.length) continue;
      items.push({
        externalId: `threads:${postId}`,
        platform: 'threads',
        author,
        text,
        url: permalink || undefined,
        publishedAt,
        images,
      });
    }
    return normalizeExtractedItems(items);
  }

  function extractXPosts(doc, baseUrl = 'https://x.com/', skipIds = null) {
    const tweets = doc.querySelectorAll('article[data-testid="tweet"]');
    const items = [];
    for (const tweet of tweets) {
      if (items.length >= MAX_ITEMS_PER_SCAN) break;
      if (hasSponsoredMarker(tweet, [/^promoted$/i, /^ad$/i])) continue;

      let permalink = '';
      let tweetId = '';
      let author = '';
      // Prefer the focal tweet's timestamp link so embedded quoted tweets don't hijack the outer tweet's ID/author.
      const timeLink = tweet.querySelector('time')?.closest('a[href*="/status/"]');
      const linkCandidates = timeLink ? [timeLink, ...tweet.querySelectorAll('a[href*="/status/"]')] : [...tweet.querySelectorAll('a[href*="/status/"]')];
      for (const a of linkCandidates) {
        const href = a.getAttribute('href') || '';
        const m = /^\/([A-Za-z0-9_]{1,30})\/status\/(\d{5,30})/.exec(href);
        if (m) {
          author = `@${m[1]}`;
          tweetId = m[2];
          permalink = absUrl(`/${m[1]}/status/${m[2]}`, baseUrl);
          break;
        }
      }
      if (!tweetId) continue;
      if (skipIds && skipIds.has(`x:${tweetId}`)) continue;

      const textNodes = tweet.querySelectorAll('[data-testid="tweetText"]');
      const mainText = textNodes[0] ? cleanText(textNodes[0].textContent || '') : '';
      const quoteText = textNodes[1] ? cleanText(textNodes[1].textContent || '') : '';
      const text = quoteText ? `${mainText}\n\n> ${quoteText.replace(/\n/g, '\n> ')}`.trim() : mainText;
      const images = collectImages(tweet, '[data-testid="tweetPhoto"] img, img[src*="pbs.twimg.com/media/"]');
      const publishedAt = parseTimeEl(tweet);

      if (!text && !images.length) continue;
      items.push({
        externalId: `x:${tweetId}`,
        platform: 'x',
        author,
        text,
        url: permalink || undefined,
        publishedAt,
        images,
      });
    }
    return normalizeExtractedItems(items);
  }

  function extractFacebookPosts(doc, baseUrl = 'https://www.facebook.com/', skipIds = null) {
    const articles = doc.querySelectorAll('[role="article"]');
    const items = [];
    for (const article of articles) {
      if (items.length >= MAX_ITEMS_PER_SCAN) break;
      // Skip nested comment articles inside a post.
      if (article.parentElement && article.parentElement.closest('[role="article"]')) continue;
      if (hasSponsoredMarker(article, [/^sponsored$/i])) continue;

      const belongsToPost = (el) => el.closest('[role="article"]') === article;

      let author = '';
      const authorEl = article.querySelector('h2 a, h3 a, h4 a, strong a, h2 strong, h3 strong');
      if (authorEl && belongsToPost(authorEl)) author = cleanText(authorEl.textContent || '').slice(0, 100);

      let permalink = '';
      let postKey = '';
      for (const a of article.querySelectorAll('a[href]')) {
        if (!belongsToPost(a)) continue;
        const href = a.getAttribute('href') || '';
        const full = absUrl(href, baseUrl);
        if (!full) continue;
        const m = /(?:\/posts\/|\/permalink\/|\/videos\/|\/reel\/|\/photo\/?\?fbid=|story_fbid=)([A-Za-z0-9._-]{4,80})/.exec(full);
        if (m) {
          postKey = m[1];
          // Strip noisy tracking params while keeping essential query IDs.
          try {
            const u = new URL(full);
            for (const p of [...u.searchParams.keys()]) {
              if (!['fbid', 'story_fbid', 'id', 'v'].includes(p)) u.searchParams.delete(p);
            }
            permalink = u.href;
          } catch {
            permalink = full;
          }
          break;
        }
      }
      if (postKey && skipIds && skipIds.has(`fb:${postKey}`)) continue;

      const msgRoot = article.querySelector('[data-ad-preview="message"], [data-ad-comet-preview="message"]') || article;
      const parts = [];
      for (const el of msgRoot.querySelectorAll('div[dir="auto"]')) {
        if (!belongsToPost(el)) continue;
        if (el.closest('h2, h3, h4, [role="button"], form')) continue;
        if (el.querySelector('div[dir="auto"]')) continue;
        const t = cleanText(el.textContent || '');
        if (!t || t === author) continue;
        if (/^(like|comment|share|send|see more|all reactions:|most relevant|\d+\s+comments?|\d+\s+shares?)$/i.test(t)) continue;
        if (!parts.includes(t)) {
          parts.push(t);
          if (parts.length >= 6) break;
        }
      }
      const text = cleanText(parts.join('\n\n'));
      const images = collectImages(article, 'img[src*="scontent"], img[src*="fbcdn"]', belongsToPost);

      if (!text && !images.length) continue;
      const externalId = postKey
        ? `fb:${postKey}`
        : `fb:h:${hashString([author, text.slice(0, 200), stripQueryHash(images[0] || '')].join('|'))}`;
      if (skipIds && skipIds.has(externalId)) continue;

      items.push({
        externalId,
        platform: 'facebook',
        author,
        text,
        url: permalink || undefined,
        images,
      });
    }
    return normalizeExtractedItems(items);
  }

  function parseCompactCount(raw) {
    if (typeof raw === 'number' && Number.isFinite(raw) && raw >= 0) return Math.round(raw);
    if (typeof raw !== 'string') return undefined;
    // Strip Dcard floor tokens (e.g. "B1 讚 12") so floor numbers are never mistaken for like counts.
    const clean = raw.replace(/\bB\d{1,5}\b/gi, ' ').replace(/,/g, '').trim();
    // A small "m" is minutes: Dcard writes a fresh post's or comment's age as "42m".
    const m = clean.match(/(\d+(?:\.\d+)?)\s*([kKM萬](?![a-z]))?/);
    if (!m) return undefined;
    const base = Number(m[1]);
    if (!Number.isFinite(base) || base < 0) return undefined;
    const unit = (m[2] || '').toLowerCase();
    if (unit === 'k') return Math.round(base * 1000);
    if (unit === 'm') return Math.round(base * 1_000_000);
    if (m[2] === '萬') return Math.round(base * 10_000);
    return Math.round(base);
  }

  const DCARD_COMMENT_SUBPART_KEYS = new Set([
    'comment-author',
    'comment-content',
    'comment-header',
    'comment-footer',
    'comment-likes',
    'comment-actions',
  ]);
  const DCARD_POST_SUBPART_KEYS = new Set([
    'post-author',
    'post-content',
    'post-excerpt',
    'post-forum',
    'post-footer',
    'post-header',
    'post-title',
  ]);
  const DCARD_HOST_BADGE_RE = /(?:^|[\s(（[【·])原PO(?=$|[\s)）\]】·,:：])/;
  const DCARD_PINNED_BADGE_RE = /(?:^|[\s(（[【·])(?:原PO)?置頂(?:留言)?(?=$|[\s)）\]】·,:：])/;
  const DCARD_PERSONA_HANDLE_RE = /^[a-z0-9_.-]{1,50}$/i;
  const DCARD_INLINE_POST_URL_RE = /https?:\/\/(?:www\.|m\.)?dcard\.tw\/(?:f\/[a-z0-9_]{1,40}\/)?p\/(\d{6,15})(?:[^\s<>"'\]）」。，、]*)?/gi;

  function dcardImageDedupeKey(raw) {
    if (typeof raw !== 'string') return '';
    const trimmed = raw.trim();
    if (!trimmed) return '';
    try {
      const u = new URL(trimmed);
      const host = u.hostname.toLowerCase();
      const path = u.pathname;
      if (
        host === 'megapx-assets.dcard.tw' ||
        host === 'megapx.dcard.tw' ||
        host === 'sticker-assets.dcard.tw' ||
        host.endsWith('.sticker-assets.dcard.tw')
      ) {
        const m = path.match(/\/images\/([a-z0-9_-]{8,80})(?:\/|$)/i);
        if (m?.[1]) return `dcard-megapx:${m[1].toLowerCase()}`;
        const sm = path.match(/\/stickers?\/([a-z0-9_/-]{4,120})(?:\/(?:orig|full|\d+)\.[a-z]+)?$/i);
        if (sm?.[1]) return `dcard-sticker:${sm[1].toLowerCase()}`;
        return `${host}${path.toLowerCase()}`;
      }
      if (host === 'imgur.dcard.tw' || host === 'i.imgur.com' || host === 'imgur.com' || host === 'm.imgur.com') {
        const m = path.match(/^\/([A-Za-z0-9]{7}|[A-Za-z0-9]{5})[sbtmlh]?(?:\.[a-z0-9]+)?$/i);
        if (m?.[1]) return `imgur:${m[1]}`;
      }
      return `${host}${path}${u.search}`;
    } catch {
      return trimmed.toLowerCase();
    }
  }

  const DCARD_MEGAPX_BARE_IMG_RE =
    /^https?:\/\/(?:megapx-assets|megapx|sticker-assets)\.dcard\.tw\/(?:v1\/)?images\/([a-z0-9_-]{8,80})\/?$/i;

  function rankDcardImageUrl(url) {
    // Prefer `sticker-assets.dcard.tw` over `megapx-assets.dcard.tw` duplicates sharing the same image UUID.
    const stickerBonus = /^https?:\/\/(?:[a-z0-9-]+\.)*sticker-assets\.dcard\.tw\//i.test(url) ? 10 : 0;
    if (/\/orig\.[a-z]+(?:[?#]|$)/i.test(url)) return stickerBonus + 4;
    if (/\/full\.[a-z]+(?:[?#]|$)/i.test(url)) return stickerBonus + 3;
    if (/\/1280\.[a-z]+(?:[?#]|$)/i.test(url)) return stickerBonus + 2;
    if (/\/(?:640|320|160)\.[a-z]+(?:[?#]|$)/i.test(url)) return stickerBonus + 1;
    if (DCARD_MEGAPX_BARE_IMG_RE.test(url)) return stickerBonus;
    return stickerBonus + 2;
  }

  function dedupeImageUrls(urls) {
    const byKey = new Map();
    const order = [];
    for (const raw of urls) {
      if (typeof raw !== 'string') continue;
      const u = raw.trim();
      if (!u.startsWith('https://')) continue;
      const key = dcardImageDedupeKey(u) || u;
      const prev = byKey.get(key);
      if (!prev) {
        byKey.set(key, u);
        order.push(key);
      } else if (rankDcardImageUrl(u) > rankDcardImageUrl(prev)) {
        byKey.set(key, u);
      }
    }
    return order
      .map((k) => {
        const chosen = byKey.get(k);
        const bare = chosen ? chosen.match(DCARD_MEGAPX_BARE_IMG_RE) : null;
        if (!bare) return chosen;
        const isSticker = /^https?:\/\/sticker-assets\.dcard\.tw\//i.test(chosen);
        return isSticker
          ? `https://sticker-assets.dcard.tw/images/${bare[1]}/orig.png`
          : `https://megapx-assets.dcard.tw/images/${bare[1]}/full.jpeg`;
      })
      .slice(0, MAX_IMAGES);
  }

  function normalizeDcardGender(raw) {
    if (typeof raw !== 'string') return undefined;
    const g = raw.trim().toUpperCase();
    if (g === 'M' || g === 'F' || g === 'D') return g;
    if (g === 'MALE' || g === '男' || g === '藍頭') return 'M';
    if (g === 'FEMALE' || g === '女' || g === '粉頭') return 'F';
    return undefined;
  }

  function detectDcardGenderFromEl(el, rootScope) {
    if (!el || typeof el.getAttribute !== 'function') return undefined;
    const direct = normalizeDcardGender(el.getAttribute('data-gender'));
    if (direct) return direct;
    const scope = el.querySelector?.('header, [data-key="comment-header"], [data-key="post-header"]') || el;
    for (const node of scope.querySelectorAll?.('[data-gender], svg[aria-label], img[alt], [aria-label]') || []) {
      if (rootScope && isInsideDcardComment(node, rootScope) && !isDcardCommentContainer(el)) continue;
      const attr = normalizeDcardGender(node.getAttribute('data-gender'));
      if (attr) return attr;
      const label = `${node.getAttribute('aria-label') || ''} ${node.getAttribute('alt') || ''}`.trim();
      if (!label || label.length > 40) continue;
      if (/(?:男性|男頭|藍頭|\bmale\b|性別[：:\s]*男)/i.test(label) || label === '男') return 'M';
      if (/(?:女性|女頭|粉頭|\bfemale\b|性別[：:\s]*女)/i.test(label) || label === '女') return 'F';
    }
    return undefined;
  }

  /**
   * Returns a verified unique commenter key ONLY when Dcard guarantees identity across comments:
   * - `'op'` for the post author (`host === true`)
   * - `'persona:<handle>'` for a unique custom nickname (卡稱) handle
   * School names, departments, job titles, and anonymous labels return `undefined` so two different
   * commenters from the same school (e.g. two `國立臺灣大學` students) are never conflated as one person.
   */
  function extractDcardAuthorKey(obj) {
    if (!obj || typeof obj !== 'object') return undefined;
    if (obj.host === true) return 'op';
    const persona = obj.persona && typeof obj.persona === 'object' ? obj.persona : null;
    const personaStr = typeof obj.persona === 'string' ? obj.persona.trim() : '';
    const dept = typeof obj.department === 'string' ? obj.department.trim() : '';
    const rawUid =
      (typeof obj.personaUid === 'string' && obj.personaUid.trim()) ||
      (typeof persona?.uid === 'string' && persona.uid.trim()) ||
      (personaStr && DCARD_PERSONA_HANDLE_RE.test(personaStr) ? personaStr : '') ||
      (obj.withNickname === true && dept && DCARD_PERSONA_HANDLE_RE.test(dept) ? dept : '');
    const cleanUid = rawUid.replace(/^@+/, '').toLowerCase();
    if (
      cleanUid &&
      DCARD_PERSONA_HANDLE_RE.test(cleanUid) &&
      !/^(?:anonymous|anon|user|none|null|undefined)$/.test(cleanUid)
    ) {
      return `persona:${cleanUid}`;
    }
    return undefined;
  }

  const BLOCK_BREAK_TAGS = new Set(['P', 'DIV', 'LI', 'BLOCKQUOTE', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6']);

  /** Extracts text from a DOM element while preserving explicit `<br>` and block-element line breaks. */
  function extractTextWithLineBreaks(el) {
    if (!el) return '';
    let out = '';
    const walk = (node) => {
      if (!node) return;
      if (node.nodeType === 3) {
        out += node.nodeValue || '';
        return;
      }
      if (node.nodeType !== 1) return;
      const tag = (node.tagName || '').toUpperCase();
      if (tag === 'BR') {
        out += '\n';
        return;
      }
      if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'BUTTON') return;
      const isBlock = BLOCK_BREAK_TAGS.has(tag);
      if (isBlock && out && !out.endsWith('\n')) out += '\n';
      for (const child of node.childNodes || []) walk(child);
      if (isBlock && out && !out.endsWith('\n')) out += '\n';
    };
    walk(el);
    return cleanText(out);
  }

  function extractAvatarUrlCandidate(c) {
    let url = '';
    if (typeof c === 'string') url = c.trim();
    else if (c && typeof c === 'object') {
      const pick = c.normalizedUrl || c.url || c.src || c.thumbnail || '';
      if (typeof pick === 'string') url = pick.trim();
    }
    if (!url || url.length > 1024) return undefined;
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      return undefined;
    }
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port) return undefined;
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
    if (
      !host ||
      !host.includes('.') ||
      host.includes(':') ||
      host === 'localhost' ||
      /\.(?:localhost|local|localdomain|internal|intranet|corp|lan|home|private|arpa)$/.test(host) ||
      /^(?:0\.|10\.|127\.|169\.254\.|172\.(?:1[6-9]|2\d|3[01])\.|192\.168\.|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(host)
    ) {
      return undefined;
    }
    if (/\.svgz?$/i.test(parsed.pathname) || /default[_-]?avatar|anonymous|emoji/i.test(parsed.pathname)) {
      return undefined;
    }
    return parsed.href.length <= 1024 ? parsed.href : undefined;
  }

  function extractDcardApiAvatar(raw, personaAvatarByKey = null) {
    if (!raw || typeof raw !== 'object') return undefined;
    const candidates = [
      raw.avatar,
      raw.avatarUrl,
      raw.personaAvatar,
      raw.authorAvatar,
      raw.customStyle?.avatar,
      raw.customStyle?.avatarUrl,
      raw.persona?.avatar,
      raw.persona?.avatarUrl,
      raw.author?.avatar,
      raw.author?.avatarUrl,
      raw.identity?.avatar,
      raw.profile?.avatar,
    ];
    for (const c of candidates) {
      const url = extractAvatarUrlCandidate(c);
      if (url) return url;
    }
    if (personaAvatarByKey && typeof personaAvatarByKey.get === 'function') {
      const isAnonymousNonPersona =
        raw.anonymousDepartment === true || (raw.anonymousSchool === true && raw.withNickname !== true);
      if (!isAnonymousNonPersona) {
        const lookupKeys = [raw.personaUid, raw.personaId, raw.persona?.uid, raw.persona?.id];
        // On Dcard, `department` is only a unique persona handle when `withNickname === true` and ASCII handle-shaped;
        // otherwise it is a shared university department (e.g. "資工系") that must NEVER map across unrelated authors.
        if (raw.withNickname === true && typeof raw.department === 'string' && DCARD_PERSONA_HANDLE_RE.test(raw.department.trim())) {
          lookupKeys.push(raw.department);
        }
        if (typeof raw.persona?.department === 'string' && DCARD_PERSONA_HANDLE_RE.test(raw.persona.department.trim())) {
          lookupKeys.push(raw.persona.department);
        }
        for (const k of lookupKeys) {
          if (typeof k !== 'string' && typeof k !== 'number') continue;
          const norm = String(k).trim().toLowerCase();
          if (!norm) continue;
          const hit = personaAvatarByKey.get(norm);
          if (hit) return hit;
        }
      }
    }
    return undefined;
  }

  function extractBackgroundAvatarUrl(el) {
    if (!el) return undefined;
    const inlineBg = el.style?.backgroundImage || el.getAttribute?.('style') || '';
    const m = inlineBg.match(/url\(\s*["']?(https:\/\/[^"'()\s]+)["']?\s*\)/i);
    if (!m?.[1]) return undefined;
    return extractAvatarUrlCandidate(m[1]);
  }

  function collectDcardMetaRoots(container, rootScope) {
    const scope = rootScope || container;
    const metaRoots = [];
    for (const h of container.querySelectorAll('header, [data-key="post-header"], [data-key="comment-header"]')) {
      if (!isInsideDcardComment(h, scope) && !metaRoots.includes(h)) {
        metaRoots.push(h);
      }
    }
    const heading = container.querySelector('h1, h2, h3');
    if (heading && !isInsideDcardComment(heading, scope)) {
      const levelRoots = [];
      let cur = heading;
      while (cur && cur !== container && cur.parentElement) {
        const parent = cur.parentElement;
        const sibs = [];
        for (let sib = parent.firstElementChild; sib && sib !== cur; sib = sib.nextElementSibling) {
          if (!isInsideDcardComment(sib, scope)) sibs.push(sib);
        }
        if (sibs.length) levelRoots.unshift(...sibs);
        cur = parent;
      }
      for (const sib of levelRoots) {
        if (!metaRoots.includes(sib)) metaRoots.push(sib);
      }
    }
    return metaRoots;
  }

  function extractDcardDomAvatar(container, rootScope) {
    if (!container || typeof container.querySelectorAll !== 'function') return undefined;
    const isComment = isDcardCommentContainer(container);
    const belongsToOwner = (el) => {
      if (!isComment) return !rootScope || !isInsideDcardComment(el, rootScope);
      let cur = el;
      while (cur && cur !== container) {
        if (isDcardCommentContainer(cur)) return false;
        cur = cur.parentElement;
      }
      return true;
    };

    // 1. Prefer the post/comment's own header or top metadata rows above `h1`/`h2`/`h3`
    // (on Dcard board list `<article>` cards, the author row sits in sibling `<div>`s above `<h2>` without `<header>` or `/@` links).
    const strictHeaderRoots = [];
    for (const h of container.querySelectorAll('header, [data-key="post-header"], [data-key="comment-header"]')) {
      if (belongsToOwner(h) && !strictHeaderRoots.includes(h)) {
        strictHeaderRoots.push(h);
      }
    }
    const siblingMetaRoots = isComment
      ? []
      : collectDcardMetaRoots(container, rootScope).filter((r) => !strictHeaderRoots.includes(r));

    const pickAvatarFromRoot = (root, mode) => {
      const isStrictHeader = mode === 'header';
      const isSiblingMeta = mode === 'meta';
      const imgs = root.tagName === 'IMG' ? [root] : [...root.querySelectorAll('img')];
      for (const img of imgs) {
        if (!belongsToOwner(img)) continue;
        // Never pick post thumbnails (`a[href*="/p/"]`) or board/forum icons (`a[href*="/f/"]`).
        if (!isComment && (img.closest('a[href*="/p/"]') || img.closest('a[href*="/f/"]'))) continue;
        if (!isStrictHeader && !isSiblingMeta && img.closest('[data-key="post-content"], [data-key="post-excerpt"], p, blockquote, footer')) {
          continue;
        }
        const src = extractAvatarUrlCandidate(resolveImageSrc(img));
        if (!src) continue;
        const alt = (img.getAttribute('alt') || '').toLowerCase();
        const hasExplicitHint =
          !!img.closest('a[href*="/@"]') || alt.includes('avatar') || alt.includes('頭貼') || alt.includes('profile');
        const rw = Number(img.clientWidth || img.width || img.getAttribute('width') || 0);
        const rh = Number(img.clientHeight || img.height || img.getAttribute('height') || 0);
        const isSmallSquare = rw > 0 && rw <= 96 && rh > 0 && rh <= 96;
        // Inside sibling meta rows above <h2> (no <header>), require measured small avatar dimensions OR explicit hint
        // so unmeasured cover photos above the title are never misidentified as avatars.
        if (isStrictHeader && (isSmallSquare || rw === 0)) return src;
        if (isSiblingMeta && (isSmallSquare || hasExplicitHint)) return src;
        if (!isStrictHeader && !isSiblingMeta && hasExplicitHint && (isSmallSquare || rw === 0)) return src;
      }
      if (isStrictHeader || isSiblingMeta) {
        const bgEls = [root, ...root.querySelectorAll('[style*="background-image"]')];
        for (const el of bgEls) {
          if (!belongsToOwner(el)) continue;
          if (!isComment && (el.closest('a[href*="/p/"]') || el.closest('a[href*="/f/"]'))) continue;
          const bgUrl = extractBackgroundAvatarUrl(el);
          if (!bgUrl) continue;
          if (isSiblingMeta) {
            const label = `${el.getAttribute?.('aria-label') || ''} ${typeof el.className === 'string' ? el.className : ''}`.toLowerCase();
            const hasExplicitHint =
              !!el.closest('a[href*="/@"]') || label.includes('avatar') || label.includes('頭貼') || label.includes('profile');
            const rw = Number(el.clientWidth || 0);
            const rh = Number(el.clientHeight || 0);
            const isSmallSquare = rw > 0 && rw <= 96 && rh > 0 && rh <= 96;
            if (!isSmallSquare && !hasExplicitHint) continue;
          }
          return bgUrl;
        }
      }
      return undefined;
    };

    for (const root of strictHeaderRoots) {
      const hit = pickAvatarFromRoot(root, 'header');
      if (hit) return hit;
    }
    for (const root of siblingMetaRoots) {
      const hit = pickAvatarFromRoot(root, 'meta');
      if (hit) return hit;
    }
    return pickAvatarFromRoot(container, 'fallback');
  }

  const DCARD_IMPRESSION_MATCH_RE =
    /(\d+(?:[.,]\d+)?)\s*([kKmM萬億])?(\+)?\s*次(?:曝光|瀏覽|觀看|閱讀)/i;
  const DCARD_STANDALONE_IMPRESSION_RE =
    /^(?:[·•・|｜]\s*)?(\d+(?:[.,]\d+)?)\s*([kKmM萬億])?(\+)?\s*次(?:曝光|瀏覽|觀看|閱讀)(?:\s*[·•・|｜])?$/i;

  function parseDcardImpressionCount(raw) {
    if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
      return Math.min(1_000_000_000, Math.round(raw));
    }
    if (typeof raw !== 'string') return undefined;
    const clean = raw.replace(/,/g, '').trim();
    const m = clean.match(/(\d+(?:[.,]\d+)?)\s*([kKmM萬億])?/);
    if (!m) return undefined;
    const base = Number(m[1]);
    if (!Number.isFinite(base) || base <= 0) return undefined;
    const unit = m[2] || '';
    let mult = 1;
    if (unit === '萬') mult = 10_000;
    else if (unit === '億') mult = 100_000_000;
    else if (unit.toLowerCase() === 'k') mult = 1_000;
    else if (unit.toLowerCase() === 'm') mult = 1_000_000;
    return Math.min(1_000_000_000, Math.round(base * mult));
  }

  function extractDcardImpressionsFromObj(obj) {
    if (!obj || typeof obj !== 'object') return {};
    const numCand =
      obj.impressionCount ??
      obj.impressions ??
      obj.viewCount ??
      obj.reachCount ??
      obj.exposureCount ??
      obj.stats?.impressions ??
      obj.stats?.viewCount;
    const labelCand =
      (typeof obj.impressionLabel === 'string' && obj.impressionLabel) ||
      (typeof obj.hotBadge?.text === 'string' && obj.hotBadge.text) ||
      (typeof obj.badgeText === 'string' && obj.badgeText) ||
      (typeof obj.viewsText === 'string' && obj.viewsText) ||
      '';
    const labelMatch = labelCand ? labelCand.match(DCARD_IMPRESSION_MATCH_RE) : null;
    const label = labelMatch ? labelMatch[0].replace(/\s+/g, '') : undefined;
    const count = parseDcardImpressionCount(numCand) ?? (label ? parseDcardImpressionCount(label) : undefined);
    return {
      ...(count ? { dcardImpressions: count } : {}),
      ...(label ? { dcardImpressionLabel: label } : {}),
    };
  }

  function extractDcardImpressionsFromContainer(container, rootScope) {
    if (!container || typeof container.querySelectorAll !== 'function') return {};
    const scope = rootScope || container;
    for (const el of container.querySelectorAll('span, div, strong')) {
      if (el.children.length > 0) continue;
      if (isInsideDcardComment(el, scope)) continue;
      // Never scrape post titles, body prose, excerpts, or embedded/quoted post cards as official Dcard impression badges.
      if (el.closest('h1, h2, h3, p, a[href*="/p/"], [data-key="post-content"], [data-key="post-excerpt"]')) continue;
      const t = (el.textContent || '').trim();
      if (!t || t.length > 28) continue;
      const m = t.match(DCARD_STANDALONE_IMPRESSION_RE);
      if (m) {
        const label = m[0].replace(/^[·•・|｜\s]+|[·•・|｜\s]+$/g, '').replace(/\s+/g, '');
        const count = parseDcardImpressionCount(label);
        return {
          ...(count ? { dcardImpressions: count } : {}),
          dcardImpressionLabel: label,
        };
      }
    }
    return {};
  }

  function extractDcardQuotedPostObj(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const idRaw = String(raw.id ?? raw.postId ?? '').trim();
    if (!/^\d{6,15}$/.test(idRaw)) return null;
    const forum = String(raw.forumAlias || raw.forum || '').trim().toLowerCase();
    const forumName = cleanText(String(raw.forumName || (forum ? DCARD_FORUM_LABELS[forum] || '' : ''))).slice(0, 40);
    const title = cleanText(String(raw.title || '')).slice(0, 200);
    const excerpt = cleanText(String(raw.excerpt || (typeof raw.content === 'string' ? raw.content : '') || '')).slice(0, 260);
    if (!title && !excerpt) return null;
    const url = forum ? `https://www.dcard.tw/f/${forum}/p/${idRaw}` : `https://www.dcard.tw/p/${idRaw}`;
    const author = formatDcardApiAuthor(raw);
    const gender = normalizeDcardGender(raw.gender);
    const avatar = extractDcardApiAvatar(raw);
    const likeCount = typeof raw.likeCount === 'number' && Number.isFinite(raw.likeCount) && raw.likeCount >= 0 ? Math.round(raw.likeCount) : undefined;
    const commentCount = typeof raw.commentCount === 'number' && Number.isFinite(raw.commentCount) && raw.commentCount >= 0 ? Math.round(raw.commentCount) : undefined;
    return {
      postId: idRaw,
      url,
      title: title || `Dcard #${idRaw}`,
      ...(excerpt && excerpt !== title ? { excerpt } : {}),
      ...(forum ? { forum } : {}),
      ...(forumName ? { forumName } : {}),
      ...(author ? { author } : {}),
      ...(gender ? { gender } : {}),
      ...(avatar ? { avatar } : {}),
      ...(likeCount !== undefined ? { likeCount } : {}),
      ...(commentCount !== undefined ? { commentCount } : {}),
    };
  }

  function extractDcardReferencedPostUrls(text, links, selfPostId) {
    const out = [];
    const seen = new Set();
    if (selfPostId) seen.add(String(selfPostId));
    const scan = (str) => {
      if (typeof str !== 'string' || !str) return;
      DCARD_INLINE_POST_URL_RE.lastIndex = 0;
      let m;
      while ((m = DCARD_INLINE_POST_URL_RE.exec(str)) !== null) {
        const parsed = parseDcardPostHref(m[0], 'https://www.dcard.tw/');
        if (!parsed || seen.has(parsed.postId)) continue;
        seen.add(parsed.postId);
        out.push(parsed);
        if (out.length >= 2) return;
      }
    };
    scan(text);
    if (out.length < 2 && Array.isArray(links)) {
      for (const link of links) {
        if (typeof link === 'string') scan(link);
        else if (link && typeof link === 'object' && typeof link.url === 'string') scan(link.url);
        if (out.length >= 2) break;
      }
    }
    return out;
  }

  function isDcardCommentContainer(el) {
    if (!el || typeof el.getAttribute !== 'function') return false;
    if (el.hasAttribute('data-floor')) return true;
    const id = el.getAttribute('id') || '';
    if (/^comment-\d+/i.test(id)) return true;
    const key = (el.getAttribute('data-key') || '').toLowerCase();
    if (key.startsWith('comment-') && !DCARD_COMMENT_SUBPART_KEYS.has(key)) return true;
    return false;
  }

  function isInsideDcardComment(el, rootContainer) {
    let cur = el;
    while (cur && cur !== rootContainer) {
      if (isDcardCommentContainer(cur)) return true;
      cur = cur.parentElement;
    }
    return false;
  }

  function parseDcardPostHref(href, baseUrl) {
    const abs = absUrl(href, baseUrl);
    if (!abs) return null;
    try {
      const u = new URL(abs);
      const host = u.hostname.toLowerCase();
      if (host !== 'dcard.tw' && host !== 'www.dcard.tw' && host !== 'm.dcard.tw') return null;
      const withForum = u.pathname.match(/^\/f\/([a-z0-9_]{1,40})\/p\/(\d{6,15})(?:\/|$)/i);
      if (withForum) {
        const forum = withForum[1].toLowerCase();
        const postId = withForum[2];
        return { forum, postId, canonicalUrl: `https://www.dcard.tw/f/${forum}/p/${postId}` };
      }
      const bare = u.pathname.match(/^\/p\/(\d{6,15})(?:\/|$)/i);
      if (bare) {
        const postId = bare[1];
        return { forum: '', postId, canonicalUrl: `https://www.dcard.tw/p/${postId}` };
      }
      return null;
    } catch {
      return null;
    }
  }

  function extractDcardPageForum(baseUrl) {
    try {
      const u = new URL(baseUrl);
      const m = u.pathname.match(/^\/f\/([a-z0-9_]{1,40})(?:\/|$)/i);
      return m ? m[1].toLowerCase() : '';
    } catch {
      return '';
    }
  }

  const DCARD_FORUM_LABELS = Object.assign(Object.create(null), {
    trending: '熱門',
    tech_job: '科技業',
    softwareengineer: '軟體工程師',
    stock: '股票',
    money: '理財',
    job: '工作',
    work: '工作',
    house: '購屋',
    '3c': '3C',
    apple: 'Apple',
    relationship: '感情',
    mood: '心情',
    talk: '閒聊',
    funny: '有趣',
    food: '美食',
    travel: '旅遊',
    acg: '動漫',
    graduate: '研究所',
    girl: '女孩',
    boy: '男孩',
    dressup: '穿搭',
    makeup: '美妝',
    car: '汽機車',
    movie: '電影',
    game: '遊戲',
    pet: '寵物',
    meme: '梗圖',
  });
  const DCARD_FORUM_LABEL_SET = new Set(Object.values(DCARD_FORUM_LABELS));

  const DCARD_IMPRESSION_BADGE_RE =
    /\d+(?:[.,]\d+)?\s*[kKmM萬億]?\+?\s*(?:次(?:曝光|瀏覽|觀看|閱讀|點擊|查看)|人(?:看過|瀏覽|觀看)|views?|impressions?)/gi;

  const DCARD_META_NOISE_RE =
    /^(?:[·•・|｜/／\-–—]+|原PO|原PO置頂|置頂留言|追蹤|追蹤中|已追蹤|分享|收藏|已收藏|留言|回應|檢舉|更多|置頂|熱門|最新|官方|熱門文章|精選文章|曝光|剛剛|昨天|前天|\d+\s*(?:秒|分鐘|小時|天|週|個月|年)前|\d{1,2}月\d{1,2}日(?:\s*\d{1,2}:\d{2})?|(?:20\d{2}[/-])?\d{1,2}[/-]\d{1,2}(?:\s+\d{1,2}:\d{2})?|\d{1,2}:\d{2}(?:\s*[AP]M)?|B\d{1,5}(?:-\d{1,4})?|\d+(?:\.\d+)?[kKmM萬]?\+?|\d+(?:[.,]\d+)?\s*[kKmM萬億]?\+?\s*(?:次(?:曝光|瀏覽|觀看|閱讀|點擊|查看)|人(?:看過|瀏覽|觀看)|views?|impressions?))$/i;

  const OBJECT_TOSTRING_RE = /^\[object\s+\w+\]$/i;

  /** Dcard's own badge beside the author, "成為 工程師 的第一篇內容" (their first post as an engineer): it names who they are. */
  const DCARD_FIRST_POST_BADGE_RE = /^成為\s*(.+?)\s*的第一篇內容(?:\s*\1)?$/;

  function cleanDcardIdentityPart(raw) {
    if (raw === null || raw === undefined) return '';
    let str = '';
    if (typeof raw === 'string') {
      str = raw;
    } else if (typeof raw === 'object' && !Array.isArray(raw)) {
      const candidate =
        raw.nickname ||
        raw.displayName ||
        raw.name ||
        raw.title ||
        raw.label ||
        raw.text ||
        raw.school ||
        raw.company ||
        raw.jobTitle ||
        raw.uid ||
        '';
      if (typeof candidate === 'string') str = candidate;
    }
    const cleaned = str
      .replace(DCARD_IMPRESSION_BADGE_RE, ' ')
      .replace(/\s+/g, ' ')
      .replace(/\s*原PO\s*/g, ' ')
      .trim();
    if (!cleaned || OBJECT_TOSTRING_RE.test(cleaned)) return '';
    return cleaned;
  }

  /**
   * Formats a Dcard API v2 post or comment author into the exact identity shown on Dcard:
   * custom nickname (卡稱), workplace job title / company, school (+ department), or generic 匿名.
   */
  function formatDcardApiAuthor(obj) {
    if (!obj || typeof obj !== 'object') return '匿名';
    const persona = obj.persona && typeof obj.persona === 'object' ? obj.persona : null;
    const personaStr = typeof obj.persona === 'string' ? cleanDcardIdentityPart(obj.persona) : '';
    const identity = obj.identity && typeof obj.identity === 'object' ? obj.identity : null;
    const school = cleanDcardIdentityPart(obj.school);
    const department = cleanDcardIdentityPart(obj.department);

    // 1. Custom nickname (卡稱)
    const explicitNick = cleanDcardIdentityPart(
      obj.personaNickname || obj.nickname || obj.displayName || persona?.nickname || identity?.nickname,
    );
    const uid = cleanDcardIdentityPart(
      obj.personaUid ||
        persona?.uid ||
        personaStr ||
        (obj.withNickname && department && /^[a-z0-9_.-]{2,40}$/i.test(department) ? department : ''),
    );
    if (obj.withNickname === true || explicitNick) {
      const nick = explicitNick || (school && school !== '匿名' ? school : '');
      if (nick) return nick.slice(0, 120);
      if (uid) return `@${uid.replace(/^@+/, '')}`.slice(0, 120);
    }

    // 2. Workplace / job title identity (職業身分)
    const company = cleanDcardIdentityPart(obj.company || persona?.company || identity?.company);
    const jobTitle = cleanDcardIdentityPart(obj.jobTitle || persona?.jobTitle || identity?.jobTitle);
    if (company || jobTitle) {
      if (company && jobTitle && !jobTitle.includes(company)) {
        return `${company} · ${jobTitle}`.slice(0, 120);
      }
      return (jobTitle || company).slice(0, 120);
    }

    // 3. School (+ optional department) or workplace label stored in `school`
    if (obj.anonymousSchool !== true && school) {
      if (obj.anonymousDepartment !== true && department && department !== school) {
        return `${school} ${department}`.slice(0, 120);
      }
      return school.slice(0, 120);
    }

    // 4. Department-only or string persona / explicit author if school is hidden
    if (obj.anonymousDepartment !== true && department) {
      return department.slice(0, 120);
    }
    const GENERIC_PERSONA_RE = /^(?:anonymous|anon|user|none|null|undefined|匿名|匿名使用者)$/i;
    if (personaStr && !GENERIC_PERSONA_RE.test(personaStr)) {
      return (/^[a-z0-9_.-]{2,40}$/i.test(personaStr) ? `@${personaStr}` : personaStr).slice(0, 120);
    }
    const explicitAuthor = cleanDcardIdentityPart(obj.author);
    if (explicitAuthor && !GENERIC_PERSONA_RE.test(explicitAuthor)) {
      return explicitAuthor.slice(0, 120);
    }

    return '匿名';
  }

  const SHORT_MEDIA_ROOT_HOSTS = [
    'lurl.cc',
    'myppt.cc',
    'ppt.cc',
    'meee.com.tw',
    'duk.tw',
    'risu.io',
    'drrop.cc',
    'oktw.cc',
    'liurl.cc',
    'urlo.cc',
  ];
  const SHORT_MEDIA_SITE_ASSET_PATH_RE =
    /(?:^|\/)(?:img|images?|static|assets|public|og|share|meta|logo|brand|default|preview|card|banner|cover|thumb|icons?|site|ui|_next|_nuxt)\b/i;

  function isShortMediaHostedUrl(rawUrl) {
    if (typeof rawUrl !== 'string') return false;
    try {
      const u = new URL(rawUrl.trim());
      if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
      const host = u.hostname.toLowerCase().replace(/\.+$/, '');
      if (!SHORT_MEDIA_ROOT_HOSTS.some((root) => host === root || host.endsWith(`.${root}`))) {
        return false;
      }
      if (host === 'ppt.cc' || host.endsWith('.ppt.cc')) {
        const path = u.pathname.toLowerCase();
        if (/\.(?:jpe?g|png|webp|gif|avif|heic|heif|bmp)$/i.test(path)) {
          return SHORT_MEDIA_SITE_ASSET_PATH_RE.test(path);
        }
        return true;
      }
      if (host === 'meee.com.tw' || host.endsWith('.meee.com.tw')) {
        if (host === 'i.meee.com.tw') {
          return /\.(?:jpe?g|png|webp|gif|avif|heic|heif|bmp)$/i.test(u.pathname)
            ? SHORT_MEDIA_SITE_ASSET_PATH_RE.test(u.pathname)
            : true;
        }
        if (host !== 'meee.com.tw' && host !== 'www.meee.com.tw') {
          return true;
        }
        const segs = u.pathname.split('/').filter(Boolean);
        if (segs.length === 2 && /^(?:a|v|album|s|p)$/i.test(segs[0])) return true;
        return SHORT_MEDIA_SITE_ASSET_PATH_RE.test(u.pathname);
      }
      if (host === 'duk.tw' || host.endsWith('.duk.tw')) {
        const path = u.pathname.toLowerCase();
        if (/\.(?:jpe?g|png|webp|gif|avif|heic|heif|bmp)$/i.test(path)) {
          return SHORT_MEDIA_SITE_ASSET_PATH_RE.test(path);
        }
        return true;
      }
      // Default-suppress all other allowlisted short-media hosts (`lurl.cc`, `myppt.cc`, `risu.io`, `drrop.cc`, `oktw.cc`).
      return true;
    } catch {
      return false;
    }
  }

  function isInsideShortMediaLinkAnchor(img, baseUrl = 'https://www.dcard.tw/') {
    const anchor = typeof img?.closest === 'function' ? img.closest('a[href]') : null;
    if (!anchor) return false;
    const rawHref = (anchor.getAttribute('href') || '').trim();
    if (!rawHref) return false;
    const abs = absUrl(rawHref, baseUrl);
    return !!abs && isShortMediaHostedUrl(abs);
  }

  function isShortMediaOrNonImagePageUrl(rawUrl) {
    if (typeof rawUrl !== 'string') return false;
    try {
      const u = new URL(rawUrl.trim());
      if (/\.(?:jpe?g|png|webp|gif|avif|heic|heif|bmp)(?:$|[?#])/i.test(u.pathname)) return false;
      const host = u.hostname.toLowerCase().replace(/\.+$/, '');
      if (
        host === 'lurl.cc' ||
        host === 'www.lurl.cc' ||
        host === 'myppt.cc' ||
        host === 'www.myppt.cc' ||
        host === 'ppt.cc' ||
        host === 'www.ppt.cc' ||
        host === 'meee.com.tw' ||
        host === 'www.meee.com.tw' ||
        host === 'duk.tw' ||
        host === 'www.duk.tw' ||
        host === 'risu.io' ||
        host === 'www.risu.io' ||
        host === 'drrop.cc' ||
        host === 'www.drrop.cc' ||
        host === 'oktw.cc' ||
        host === 'www.oktw.cc' ||
        host === 'liurl.cc' ||
        host === 'www.liurl.cc' ||
        host === 'urlo.cc' ||
        host === 'www.urlo.cc' ||
        host === 'youtu.be' ||
        host === 'youtube.com' ||
        host === 'www.youtube.com' ||
        host === 'm.youtube.com'
      ) {
        return true;
      }
      if ((host === 'dcard.tw' || host === 'www.dcard.tw' || host === 'm.dcard.tw') && /^\/(?:f\/|p\/|@|topics\/)/i.test(u.pathname)) {
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  function collectDcardApiMediaUrls(mediaMeta, media) {
    const rawUrls = [];
    const pushUrl = (raw) => {
      if (typeof raw !== 'string') return;
      const u = raw.trim();
      if (!u.startsWith('https://')) return;
      if (/\.(?:mp4|m3u8|webm)(?:[?#]|$)/i.test(u)) return;
      if (isShortMediaOrNonImagePageUrl(u) || isShortMediaHostedUrl(u)) return;
      rawUrls.push(u);
    };
    if (Array.isArray(mediaMeta)) {
      for (const m of mediaMeta) {
        if (!m || typeof m !== 'object') continue;
        const type = String(m.type || '').toLowerCase();
        if (type.includes('video') || type.includes('thumbnail') || type.includes('link') || type.includes('external')) {
          continue;
        }
        // Skip OG / external link-card preview images (e.g. myppt.cc / lurl.cc link-card graphics).
        if (
          Array.isArray(m.tags) &&
          m.tags.some((t) => /^(?:og[_-]?image|link|link[_-]?preview|thumbnail)$/i.test(String(t || '')))
        ) {
          continue;
        }
        // Skip non-image link cards (`type: "link"`, `type: "external"`, etc.) so short-link pages never pollute `images`.
        if (type && !type.startsWith('image')) continue;
        // Prefer `sticker-assets` `m.url` for sticker items, and `normalizedUrl` / `orig` for photos.
        if (type.includes('sticker')) {
          pushUrl(m.url);
          pushUrl(m.normalizedUrl);
        } else {
          pushUrl(m.normalizedUrl);
          pushUrl(m.url);
        }
      }
    }
    if (Array.isArray(media)) {
      for (const m of media) {
        if (!m || typeof m !== 'object') continue;
        const type = String(m.type || '').toLowerCase();
        if (type && !type.startsWith('image')) continue;
        pushUrl(m.url);
      }
    }
    return dedupeImageUrls(rawUrls);
  }

  const DCARD_IMAGE_CDN_HOSTS = new Set([
    'megapx-assets.dcard.tw',
    'megapx.dcard.tw',
    'sticker-assets.dcard.tw',
    'imgur.dcard.tw',
  ]);

  const TEXT_URL_TOKEN_RE = /https?:\/\/[^\s<>"'\]）」。，、)]+/gi;

  function normalizeComparableUrl(raw) {
    const trimmed = String(raw || '').trim().replace(/[.,;:!?)】」]+$/, '');
    if (!trimmed) return '';
    try {
      return new URL(trimmed).href;
    } catch {
      return trimmed;
    }
  }

  function extractUrlsFromText(text) {
    const out = [];
    const seen = new Set();
    const matches = String(text || '').match(TEXT_URL_TOKEN_RE) || [];
    for (const raw of matches) {
      const cleaned = raw.replace(/[.,;:!?)】」]+$/, '');
      const norm = normalizeComparableUrl(cleaned);
      if (norm && !seen.has(norm)) {
        seen.add(norm);
        out.push(norm);
      }
    }
    return out;
  }

  /** Exact URL boundary match so `https://lurl.cc/Demo1` does not false-match `https://lurl.cc/Demo12`. */
  function textContainsUrl(text, targetUrl) {
    const targetNorm = normalizeComparableUrl(targetUrl);
    if (!targetNorm) return false;
    const rawTarget = String(targetUrl || '').trim();
    const matches = String(text || '').match(TEXT_URL_TOKEN_RE) || [];
    for (const m of matches) {
      const cleaned = m.replace(/[.,;:!?)】」]+$/, '');
      if (cleaned === rawTarget || normalizeComparableUrl(cleaned) === targetNorm) return true;
    }
    return false;
  }

  function extractExternalUrlsFromText(text) {
    const out = [];
    const seen = new Set();
    for (const href of extractUrlsFromText(text)) {
      try {
        const u = new URL(href);
        const host = u.hostname.toLowerCase();
        if (
          host === 'dcard.tw' ||
          host === 'www.dcard.tw' ||
          host === 'm.dcard.tw' ||
          DCARD_IMAGE_CDN_HOSTS.has(host)
        ) {
          continue;
        }
        if (
          !isShortMediaOrNonImagePageUrl(href) &&
          /\.(?:jpe?g|png|webp|gif|avif|heic|heif)(?:$|[?#])/i.test(u.pathname)
        ) {
          continue;
        }
        if (!seen.has(href)) {
          seen.add(href);
          out.push(href);
        }
      } catch {
        // ignore
      }
    }
    return out.slice(0, 8);
  }

  /**
   * Appends missing external links to a post body while reserving tail budget BEFORE `MAX_TEXT` truncation,
   * iterating to fixed point so shrinking the head budget never drops another URL near the truncation boundary.
   */
  function appendExternalLinksPreservingBudget(rawText, externalLinks, maxLen = MAX_TEXT) {
    const normalized = normalizeTextNoTruncate(rawText);
    const allCandidates = [...(externalLinks || []), ...extractExternalUrlsFromText(normalized)];
    const uniqueCandidates = [];
    const seenCand = new Set();
    for (const raw of allCandidates) {
      const href = normalizeComparableUrl(raw);
      if (!href || seenCand.has(href)) continue;
      seenCand.add(href);
      uniqueCandidates.push(href);
    }
    if (!uniqueCandidates.length) return normalized.slice(0, maxLen);

    const maxTailBudget = Math.min(maxLen, 2000);
    let trimmedHead = normalized.slice(0, maxLen);
    let fitted = [];
    for (let pass = 0; pass < 3; pass++) {
      const missing = uniqueCandidates.filter((href) => !textContainsUrl(trimmedHead, href));
      const nextFitted = [];
      let tailLen = 0;
      for (const href of missing) {
        const addLen = (nextFitted.length > 0 ? 2 : 0) + href.length;
        if (tailLen + addLen > maxTailBudget) break;
        nextFitted.push(href);
        tailLen += addLen;
      }
      const same =
        nextFitted.length === fitted.length && nextFitted.every((u, idx) => u === fitted[idx]);
      fitted = nextFitted;
      if (!fitted.length) return normalized.slice(0, maxLen);
      const suffix = fitted.join('\n\n');
      const sep = normalized ? '\n\n' : '';
      const headBudget = Math.max(0, maxLen - sep.length - suffix.length);
      const nextHead =
        normalized.length > headBudget
          ? normalized.slice(0, headBudget).replace(/\s+https?:\/\/\S*$/i, '').trimEnd()
          : normalized;
      if (same && nextHead === trimmedHead) break;
      trimmedHead = nextHead;
    }
    const suffix = fitted.join('\n\n');
    return [trimmedHead, suffix].filter(Boolean).join('\n\n').slice(0, maxLen);
  }

  /** Collects non-Dcard external URLs (`lurl.cc`, `myppt.cc`, etc.) from `postJson.links` and link-type `mediaMeta`. */
  function collectDcardApiExternalLinks(postJson, imageUrls = []) {
    const out = [];
    const seen = new Set();
    const imgSet = new Set(imageUrls.map((u) => normalizeComparableUrl(u)));
    const addLink = (raw) => {
      const candidate =
        typeof raw === 'string'
          ? raw.trim()
          : raw && typeof raw === 'object' && typeof raw.url === 'string'
            ? raw.url.trim()
            : '';
      if (!candidate || (!candidate.startsWith('https://') && !candidate.startsWith('http://'))) return;
      try {
        const u = new URL(candidate);
        const host = u.hostname.toLowerCase();
        if (
          host === 'dcard.tw' ||
          host === 'www.dcard.tw' ||
          host === 'm.dcard.tw' ||
          DCARD_IMAGE_CDN_HOSTS.has(host)
        ) {
          return;
        }
        const href = u.href;
        if (imgSet.has(href) || seen.has(href)) return;
        seen.add(href);
        out.push(href);
      } catch {
        // ignore invalid URL
      }
    };
    if (Array.isArray(postJson?.links)) {
      for (const entry of postJson.links) addLink(entry);
    }
    if (Array.isArray(postJson?.mediaMeta)) {
      for (const m of postJson.mediaMeta) {
        if (!m || typeof m !== 'object') continue;
        const type = String(m.type || '').toLowerCase();
        if (type.includes('thumbnail') || type.includes('video')) continue;
        const rawUrl =
          typeof m.normalizedUrl === 'string' && m.normalizedUrl.trim()
            ? m.normalizedUrl.trim()
            : typeof m.url === 'string'
              ? m.url.trim()
              : '';
        if ((type && !type.startsWith('image')) || isShortMediaOrNonImagePageUrl(rawUrl)) {
          addLink(rawUrl);
        }
      }
    }
    return out.slice(0, 8);
  }

  function buildDcardCommentContent(rawText, commentImgs, commentLinks = []) {
    const MAX_DCARD_COMMENT_CHARS = 420;
    const normalizedText = normalizeTextNoTruncate(rawText);
    const rawExtras = [...(commentImgs || []), ...(commentLinks || []), ...extractExternalUrlsFromText(normalizedText)];
    const uniqueExtras = [];
    const seenExtras = new Set();
    for (const rawUrl of rawExtras) {
      const u = normalizeComparableUrl(rawUrl);
      if (!u || seenExtras.has(u)) continue;
      seenExtras.add(u);
      uniqueExtras.push(u);
    }
    let trimmedText = normalizedText.slice(0, MAX_DCARD_COMMENT_CHARS);
    let fittedExtras = [];
    for (let pass = 0; pass < 3; pass++) {
      const nextFitted = [];
      let extraBudget = 0;
      for (const u of uniqueExtras) {
        if (textContainsUrl(trimmedText, u)) continue;
        const sep = nextFitted.length > 0 || normalizedText ? 1 : 0;
        if (extraBudget + sep + u.length <= MAX_DCARD_COMMENT_CHARS) {
          nextFitted.push(u);
          extraBudget += sep + u.length;
        }
      }
      const same =
        nextFitted.length === fittedExtras.length && nextFitted.every((u, idx) => u === fittedExtras[idx]);
      fittedExtras = nextFitted;
      const extraSuffix = fittedExtras.join('\n');
      const textBudget = extraSuffix
        ? Math.max(0, MAX_DCARD_COMMENT_CHARS - extraSuffix.length - 1)
        : MAX_DCARD_COMMENT_CHARS;
      const nextTrimmed =
        normalizedText.length > textBudget
          ? normalizedText.slice(0, textBudget).replace(/\s+https?:\/\/\S*$/i, '').trimEnd()
          : normalizedText;
      if (same && nextTrimmed === trimmedText) break;
      trimmedText = nextTrimmed;
    }
    const extraSuffix = fittedExtras.join('\n');
    return [trimmedText, extraSuffix].filter(Boolean).join('\n');
  }

  function extractDcardApiSubComment(raw, fallbackSubFloor) {
    if (!raw || typeof raw !== 'object') return null;
    if (raw.hidden === true || raw.hiddenByAuthor === true) return null;
    const rawFloor = Number(raw.subFloor ?? raw.floor);
    const subFloor = Number.isInteger(rawFloor) && rawFloor >= 1 ? rawFloor : fallbackSubFloor;
    if (!Number.isInteger(subFloor) || subFloor < 1) return null;
    const author = formatDcardApiAuthor(raw).slice(0, 60) || '匿名';
    const rawText = normalizeTextNoTruncate(typeof raw.content === 'string' ? raw.content : '');
    const commentImgs = collectDcardApiMediaUrls(raw.mediaMeta, raw.media).slice(0, 2);
    const commentLinks = collectDcardApiExternalLinks(raw, commentImgs).slice(0, 4);
    const content = buildDcardCommentContent(rawText, commentImgs, commentLinks);
    if (!content) return null;
    const likeCount =
      typeof raw.likeCount === 'number' && Number.isFinite(raw.likeCount) && raw.likeCount > 0
        ? Math.round(raw.likeCount)
        : undefined;
    const gender = normalizeDcardGender(raw.gender);
    const avatar = extractDcardApiAvatar(raw);
    const authorKey = extractDcardAuthorKey(raw);
    const createdAtMs =
      typeof raw.createdAt === 'string' ? Date.parse(raw.createdAt) : typeof raw.createdAt === 'number' ? raw.createdAt : NaN;
    const createdAt = Number.isFinite(createdAtMs) && createdAtMs > 0 ? Math.round(createdAtMs) : undefined;
    return {
      subFloor,
      author,
      content,
      ...(likeCount !== undefined ? { likeCount } : {}),
      ...(raw.host === true ? { isHost: true } : {}),
      ...(gender ? { gender } : {}),
      ...(avatar ? { avatar } : {}),
      ...(authorKey ? { authorKey } : {}),
      ...(createdAt !== undefined ? { createdAt } : {}),
    };
  }

  function extractDcardApiComment(raw, pinnedCommentId = '') {
    if (!raw || typeof raw !== 'object') return null;
    if (raw.hidden === true || raw.hiddenByAuthor === true) return null;
    const floor = Number(raw.floor);
    if (!Number.isInteger(floor) || floor < 1) return null;
    const author = formatDcardApiAuthor(raw).slice(0, 60) || '匿名';
    const rawText = normalizeTextNoTruncate(typeof raw.content === 'string' ? raw.content : '');
    const commentImgs = collectDcardApiMediaUrls(raw.mediaMeta, raw.media).slice(0, 2);
    const commentLinks = collectDcardApiExternalLinks(raw, commentImgs).slice(0, 4);
    const content = buildDcardCommentContent(rawText, commentImgs, commentLinks);
    if (!content) return null;
    const likeCount =
      typeof raw.likeCount === 'number' && Number.isFinite(raw.likeCount) && raw.likeCount > 0
        ? Math.round(raw.likeCount)
        : undefined;
    const isPinned =
      raw.pinned === true ||
      raw.isPinned === true ||
      raw.__isPinned === true ||
      (!!pinnedCommentId && raw.id !== undefined && String(raw.id) === pinnedCommentId);
    const isPopular = raw.__isPopular === true || raw.isPopular === true;
    const gender = normalizeDcardGender(raw.gender);
    const avatar = extractDcardApiAvatar(raw);
    const authorKey = extractDcardAuthorKey(raw);
    const createdAtMs =
      typeof raw.createdAt === 'string' ? Date.parse(raw.createdAt) : typeof raw.createdAt === 'number' ? raw.createdAt : NaN;
    const createdAt = Number.isFinite(createdAtMs) && createdAtMs > 0 ? Math.round(createdAtMs) : undefined;
    const rawSubs = Array.isArray(raw.__subComments)
      ? raw.__subComments
      : Array.isArray(raw.subComments)
        ? raw.subComments
        : [];
    const subComments = rawSubs
      .map((s, idx) => extractDcardApiSubComment(s, idx + 1))
      .filter(Boolean)
      .slice(0, 15);
    const rawSubCount =
      typeof raw.subCommentCount === 'number' && Number.isFinite(raw.subCommentCount) && raw.subCommentCount > 0
        ? Math.round(raw.subCommentCount)
        : undefined;
    const subCommentCount =
      rawSubCount !== undefined || subComments.length > 0 ? Math.max(rawSubCount ?? 0, subComments.length) : undefined;
    const rawCommentId = raw.id !== undefined && raw.id !== null ? String(raw.id).trim() : '';
    const commentId = /^[a-zA-Z0-9_-]{1,64}$/.test(rawCommentId) ? rawCommentId : undefined;
    return {
      floor,
      ...(commentId ? { commentId } : {}),
      author,
      content,
      ...(likeCount !== undefined ? { likeCount } : {}),
      ...(raw.host === true ? { isHost: true } : {}),
      ...(isPinned ? { isPinned: true } : {}),
      ...(isPopular ? { isPopular: true } : {}),
      ...(gender ? { gender } : {}),
      ...(avatar ? { avatar } : {}),
      ...(authorKey ? { authorKey } : {}),
      ...(createdAt !== undefined ? { createdAt } : {}),
      ...(subCommentCount !== undefined ? { subCommentCount } : {}),
      ...(subComments.length ? { subComments } : {}),
    };
  }

  /** Converts a Dcard API v2 post JSON object (plus optional comments JSON array & extra quoted posts) into a normalized push item. */
  /** Normalizes a raw Dcard comments array (preserving OP-pinned and popular comments) using optional raw post metadata. */
  function extractDcardApiCommentsList(commentsJson, postJson = null) {
    const pinnedCommentId =
      postJson && postJson.pinnedCommentId !== undefined && postJson.pinnedCommentId !== null
        ? String(postJson.pinnedCommentId).trim()
        : postJson && postJson.pinnedComment && typeof postJson.pinnedComment === 'object' && postJson.pinnedComment.id !== undefined
          ? String(postJson.pinnedComment.id).trim()
          : '';
    const rawCommentsList = Array.isArray(commentsJson) ? [...commentsJson] : [];
    if (postJson && postJson.pinnedComment && typeof postJson.pinnedComment === 'object') {
      const pinnedFloor = Number(postJson.pinnedComment.floor);
      if (Number.isInteger(pinnedFloor) && pinnedFloor >= 1 && !rawCommentsList.some((c) => Number(c?.floor) === pinnedFloor)) {
        rawCommentsList.unshift({ ...postJson.pinnedComment, __isPinned: true });
      }
    }
    const parsedComments = rawCommentsList
      .map((c) => extractDcardApiComment(c, pinnedCommentId))
      .filter(Boolean);
    // Of more than 50, keep the pinned, the popular, then the best liked, then the earliest, as the app does.
    return parsedComments
      .sort((a, b) => {
        const pA = a.isPinned ? 2 : a.isPopular ? 1 : 0;
        const pB = b.isPinned ? 2 : b.isPopular ? 1 : 0;
        return pB - pA || (b.likeCount || 0) - (a.likeCount || 0) || a.floor - b.floor;
      })
      .slice(0, 50)
      .sort((a, b) => a.floor - b.floor);
  }

  function extractDcardApiPost(
    postJson,
    commentsJson = null,
    fallbackForum = '',
    extraQuotedPosts = null,
    personaAvatarByKey = null,
  ) {
    if (!postJson || typeof postJson !== 'object') return null;
    if (postJson.hidden === true) return null;
    const idRaw = String(postJson.id ?? '').trim();
    if (!/^\d{6,15}$/.test(idRaw)) return null;
    const forum = String(postJson.forumAlias || fallbackForum || '').trim().toLowerCase();
    const forumName = cleanText(String(postJson.forumName || '')).slice(0, 40);
    const title = cleanText(String(postJson.title || '')).slice(0, 240);
    const rawBodyText = normalizeTextNoTruncate(
      typeof postJson.content === 'string' && postJson.content.trim() ? postJson.content : String(postJson.excerpt || ''),
    );
    const author = formatDcardApiAuthor(postJson);
    const authorGender = normalizeDcardGender(postJson.gender);
    const authorAvatar = extractDcardApiAvatar(postJson, personaAvatarByKey);
    const impressionMeta = extractDcardImpressionsFromObj(postJson);
    const url = forum ? `https://www.dcard.tw/f/${forum}/p/${idRaw}` : `https://www.dcard.tw/p/${idRaw}`;
    const createdAtMs = typeof postJson.createdAt === 'string' ? Date.parse(postJson.createdAt) : typeof postJson.createdAt === 'number' ? postJson.createdAt : NaN;
    const publishedAt = Number.isFinite(createdAtMs) && createdAtMs > 0 ? Math.round(createdAtMs) : undefined;
    const images = collectDcardApiMediaUrls(postJson.mediaMeta, postJson.media);
    // Preserve external links (e.g. `lurl.cc`, `myppt.cc`) from `postJson.links` / link `mediaMeta` while reserving tail budget before MAX_TEXT truncation.
    const apiExternalLinks = collectDcardApiExternalLinks(postJson, images);
    const text = appendExternalLinksPreservingBudget(rawBodyText, apiExternalLinks, MAX_TEXT);
    const likeCount = typeof postJson.likeCount === 'number' && Number.isFinite(postJson.likeCount) ? Math.max(0, Math.round(postJson.likeCount)) : undefined;
    const collectionCount =
      typeof postJson.collectionCount === 'number' && Number.isFinite(postJson.collectionCount)
        ? Math.max(0, Math.round(postJson.collectionCount))
        : undefined;
    const topics = Array.isArray(postJson.topics)
      ? [...new Set(postJson.topics.map((t) => cleanText(String(t || '')).replace(/^[#＃]+/, '').trim().slice(0, 32)).filter(Boolean))].slice(0, 8)
      : [];
    const quotedPosts = [];
    const seenQuoted = new Set([idRaw]);
    const pushQuoted = (rawQ) => {
      if (quotedPosts.length >= 3) return;
      const q = extractDcardQuotedPostObj(rawQ);
      if (!q || seenQuoted.has(q.postId)) return;
      seenQuoted.add(q.postId);
      quotedPosts.push(q);
    };
    pushQuoted(postJson.quotePost);
    pushQuoted(postJson.quotedPost);
    pushQuoted(postJson.replyPost);
    pushQuoted(postJson.repliedPost);
    if (Array.isArray(extraQuotedPosts)) {
      for (const extra of extraQuotedPosts) pushQuoted(extra);
    }

    const comments = extractDcardApiCommentsList(commentsJson, postJson);
    const rawCommentCount =
      typeof postJson.commentCount === 'number' && Number.isFinite(postJson.commentCount)
        ? Math.max(0, Math.round(postJson.commentCount))
        : undefined;
    const commentCount =
      rawCommentCount !== undefined || comments.length > 0 ? Math.max(rawCommentCount ?? 0, comments.length) : undefined;
    if (!title && !text && !images.length) return null;
    const normalized = normalizeExtractedItems([
      {
        externalId: `dcard:${idRaw}`,
        platform: 'dcard',
        author,
        title,
        text,
        url,
        publishedAt,
        images,
        ...(forum ? { dcardForum: forum } : {}),
        ...(forumName ? { dcardForumName: forumName } : {}),
        ...(likeCount !== undefined ? { dcardLikeCount: likeCount } : {}),
        ...(commentCount !== undefined ? { dcardCommentCount: commentCount } : {}),
        ...(collectionCount !== undefined ? { dcardCollectionCount: collectionCount } : {}),
        ...(impressionMeta.dcardImpressions !== undefined ? { dcardImpressions: impressionMeta.dcardImpressions } : {}),
        ...(impressionMeta.dcardImpressionLabel ? { dcardImpressionLabel: impressionMeta.dcardImpressionLabel } : {}),
        ...(authorGender ? { dcardAuthorGender: authorGender } : {}),
        ...(authorAvatar ? { dcardAuthorAvatar: authorAvatar } : {}),
        ...(topics.length ? { dcardTopics: topics } : {}),
        ...(quotedPosts.length ? { dcardQuotedPosts: quotedPosts } : {}),
        ...(comments.length ? { dcardComments: comments } : {}),
      },
    ]);
    return normalized[0] || null;
  }

  // Row tags in React's page data whose content is a length in hex, a comma, then that many bytes (the rest end in a newline).
  const FLIGHT_SIZED_ROW_TAGS = 'TAOobUSsLlGgMmV';

  /** Splits React's page data (what Next.js calls the flight, or RSC, payload) into its rows, by id. */
  function parseFlightRows(bytes) {
    const decoder = new TextDecoder();
    const rows = new Map();
    let at = 0;
    while (at < bytes.length) {
      const colon = bytes.indexOf(0x3a, at);
      if (colon < 0) break;
      const id = decoder.decode(bytes.subarray(at, colon)).trim();
      const tag = String.fromCharCode(bytes[colon + 1] || 0);
      if (FLIGHT_SIZED_ROW_TAGS.includes(tag)) {
        const comma = bytes.indexOf(0x2c, colon);
        const size = comma < 0 ? NaN : parseInt(decoder.decode(bytes.subarray(colon + 2, comma)), 16);
        if (!Number.isFinite(size)) break;
        if (tag === 'T') rows.set(id, { text: decoder.decode(bytes.subarray(comma + 1, comma + 1 + size)) });
        at = comma + 1 + size;
        continue;
      }
      const newline = bytes.indexOf(0x0a, colon);
      const end = newline < 0 ? bytes.length : newline;
      if (tag === '[' || tag === '{' || tag === '"') {
        try {
          rows.set(id, { json: JSON.parse(decoder.decode(bytes.subarray(colon + 1, end))) });
        } catch {
          // Not one we need.
        }
      }
      at = end + 1;
    }
    return rows;
  }

  /** Fills in what a value in React's page data only points to: "$1f" is row 1f, and "$1f:props:data" a place inside it. */
  function resolveFlightValue(rows, value, depth = 0) {
    if (depth > 24) return undefined;
    if (typeof value === 'string') {
      if (!value.startsWith('$')) return value;
      if (value.startsWith('$$')) return value.slice(1);
      if (value.startsWith('$D')) return value.slice(2);
      const ref = value.match(/^\$([0-9a-f]+)((?::[^:]+)*)$/);
      const row = ref ? rows.get(ref[1]) : null;
      if (!row) return undefined;
      if (row.text !== undefined) return row.text;
      let target = row.json;
      for (const key of ref[2].split(':').slice(1)) {
        if (typeof target === 'string') target = resolveFlightValue(rows, target, depth + 1);
        if (!target || typeof target !== 'object') return undefined;
        // An element is written ["$", type, key, props], but pointed into by name.
        const elementIndex = Array.isArray(target) && target[0] === '$' ? { type: 1, key: 2, props: 3 }[key] : undefined;
        const index = elementIndex ?? key;
        if (!Object.hasOwn(target, index)) return undefined;
        target = target[index];
      }
      return resolveFlightValue(rows, target, depth + 1);
    }
    if (Array.isArray(value)) return value.map((v) => resolveFlightValue(rows, v, depth + 1));
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolveFlightValue(rows, v, depth + 1)]));
    }
    return value;
  }

  /**
   * Reads the post and its first comments out of the page data Dcard sends with a post's page. Dcard asks for neither
   * separately, so this is the only place they show. Returns `{ post, comments }`, both as its API gives them, or null.
   */
  function extractDcardFlightPost(bytes, postId) {
    if (!ArrayBuffer.isView(bytes) || !bytes.length || !/^\d{6,15}$/.test(String(postId || ''))) return null;
    const rows = parseFlightRows(bytes);
    let post = null;
    let comments = null;
    const visit = (node, depth) => {
      if (!node || typeof node !== 'object' || depth > 24) return;
      const key = Array.isArray(node.queryKey) ? node.queryKey : null;
      if (key) {
        if (String(key[1]) !== String(postId)) return;
        if (key[0] === 'post' && !post) {
          const data = resolveFlightValue(rows, node.state?.data);
          if (data && String(data.id) === String(postId)) post = data;
        } else if (key[0] === 'comments' && !comments) {
          const data = resolveFlightValue(rows, node.state?.data);
          if (Array.isArray(data?.pages)) {
            comments = data.pages.flatMap((page) => (Array.isArray(page?.items) ? page.items : [])).filter(Boolean);
          }
        }
        return;
      }
      for (const child of Object.values(node)) visit(child, depth + 1);
    };
    for (const row of rows.values()) visit(row.json, 0);
    return post ? { post, comments: comments || [] } : null;
  }

  /** The page data Next.js leaves in a page's scripts, as `self.__next_f.push([1, "…"])` (3 is the same in base64). */
  function readPageFlightBytes(doc) {
    const PREFIX = 'self.__next_f.push(';
    const parts = [];
    for (const script of doc?.querySelectorAll?.('script:not([src])') || []) {
      const code = (script.textContent || '').trim();
      if (!code.startsWith(PREFIX)) continue;
      try {
        const [kind, chunk] = JSON.parse(code.slice(PREFIX.length, code.lastIndexOf(')')));
        if (typeof chunk !== 'string') continue;
        if (kind === 1) parts.push(new TextEncoder().encode(chunk));
        else if (kind === 3) parts.push(Uint8Array.from(atob(chunk), (c) => c.charCodeAt(0)));
      } catch {
        // Not page data.
      }
    }
    const bytes = new Uint8Array(parts.reduce((sum, p) => sum + p.length, 0));
    let at = 0;
    for (const p of parts) {
      bytes.set(p, at);
      at += p.length;
    }
    return bytes;
  }

  /**
   * Extracts structured Dcard post objects embedded inside Next.js `<script id="__NEXT_DATA__">` hydration JSON.
   * Gives exact school/job/nickname authors and like/comment/saved counts even when DOM classes change or API returns 403.
   */
  function extractDcardNextDataPosts(doc, fallbackForum = '') {
    const scriptEl = doc?.getElementById?.('__NEXT_DATA__') || doc?.querySelector?.('script#__NEXT_DATA__');
    if (!scriptEl || !scriptEl.textContent) return [];
    let parsed;
    try {
      parsed = JSON.parse(scriptEl.textContent);
    } catch {
      return [];
    }
    const scoreNextItem = (it) =>
      (it.author && it.author !== '匿名' ? 4 : 0) +
      (it.dcardAuthorAvatar ? 2 : 0) +
      (it.dcardCollectionCount !== undefined ? 2 : 0) +
      (it.dcardComments?.length ? 3 : 0) +
      Math.min(4, Math.floor((it.text || '').length / 80));
    const personaAvatarByKey = new Map();
    const rawPostNodes = [];
    const stack = [{ node: parsed, depth: 0 }];
    let visited = 0;
    const normFallback = fallbackForum ? fallbackForum.toLowerCase() : '';
    while (stack.length && visited < 2400 && rawPostNodes.length < MAX_ITEMS_PER_SCAN * 3) {
      const { node, depth } = stack.pop();
      if (!node || typeof node !== 'object' || depth > 14) continue;
      visited++;
      if (Array.isArray(node)) {
        for (let i = node.length - 1; i >= 0; i--) {
          if (node[i] && typeof node[i] === 'object') stack.push({ node: node[i], depth: depth + 1 });
        }
        continue;
      }
      // Index persona/profile objects in __NEXT_DATA__ carrying custom avatar URLs using unique persona identifiers only
      // (never post IDs or shared school departments like "資工系" that collide across unrelated students).
      const isPostLikeNode =
        typeof node.forumAlias === 'string' ||
        typeof node.commentCount === 'number' ||
        typeof node.likeCount === 'number' ||
        typeof node.title === 'string';
      const nodeAvatar = extractAvatarUrlCandidate(node.avatar || node.avatarUrl || node.personaAvatar);
      if (nodeAvatar) {
        const keysToIndex = [];
        if (node.uid) keysToIndex.push(node.uid);
        if (node.personaUid) keysToIndex.push(node.personaUid);
        if (node.username) keysToIndex.push(node.username);
        if (!isPostLikeNode && node.id !== undefined && node.id !== null) keysToIndex.push(node.id);
        if (
          typeof node.department === 'string' &&
          DCARD_PERSONA_HANDLE_RE.test(node.department.trim()) &&
          (!isPostLikeNode || node.withNickname === true)
        ) {
          keysToIndex.push(node.department);
        }
        for (const k of keysToIndex) {
          if (typeof k !== 'string' && typeof k !== 'number') continue;
          const normKey = String(k).trim().toLowerCase();
          if (normKey && !personaAvatarByKey.has(normKey)) personaAvatarByKey.set(normKey, nodeAvatar);
        }
      }
      const idStr = node.id !== undefined && node.id !== null ? String(node.id).trim() : '';
      if (
        /^\d{6,15}$/.test(idStr) &&
        !node.isSponsored &&
        !node.sponsored &&
        typeof node.title === 'string' &&
        node.title.trim() &&
        (typeof node.forumAlias === 'string' ||
          typeof node.likeCount === 'number' ||
          typeof node.commentCount === 'number' ||
          typeof node.anonymousSchool === 'boolean')
      ) {
        const nodeForum = typeof node.forumAlias === 'string' ? node.forumAlias.trim().toLowerCase() : '';
        if (normFallback && normFallback !== 'trending' && nodeForum && nodeForum !== normFallback) {
          continue;
        }
        rawPostNodes.push({ idStr, node });
        continue;
      }
      for (const val of Object.values(node)) {
        if (val && typeof val === 'object') stack.push({ node: val, depth: depth + 1 });
      }
    }
    const foundById = new Map();
    for (const { idStr, node } of rawPostNodes) {
      const item = extractDcardApiPost(
        node,
        Array.isArray(node.comments) ? node.comments : null,
        fallbackForum,
        null,
        personaAvatarByKey,
      );
      if (item) {
        const prev = foundById.get(idStr);
        if (!prev || scoreNextItem(item) > scoreNextItem(prev)) {
          foundById.set(idStr, item);
        }
      }
    }
    return [...foundById.values()].slice(0, MAX_ITEMS_PER_SCAN);
  }

  function extractDcardAuthorFromContainer(container, forumName, title, rootContainer) {
    const scope = rootContainer || container;
    const explicit = container.querySelector('[data-key="post-author"], [data-author]');
    if (explicit && !isInsideDcardComment(explicit, scope)) {
      const val = cleanDcardIdentityPart(explicit.getAttribute('data-author') || explicit.textContent || '');
      if (val && val !== forumName && val !== title) return val.slice(0, 120);
    }

    // Collect metadata roots FIRST: `<header>` if present, plus preceding sibling blocks at every ancestor level
    // from heading up to `container` (so both single-wrapper styled-components cards AND headings with an inline
    // badge sibling still include the outer `.meta` header!).
    const metaRoots = [];
    const header = container.querySelector('header');
    if (header && !isInsideDcardComment(header, scope)) metaRoots.push(header);
    const heading = container.querySelector('h1, h2, h3');
    if (heading && !isInsideDcardComment(heading, scope)) {
      const levelRoots = [];
      let cur = heading;
      while (cur && cur !== container && cur.parentElement) {
        const parent = cur.parentElement;
        const sibs = [];
        for (let sib = parent.firstElementChild; sib && sib !== cur; sib = sib.nextElementSibling) {
          if (!isInsideDcardComment(sib, scope)) sibs.push(sib);
        }
        if (sibs.length) levelRoots.unshift(...sibs);
        cur = parent;
      }
      for (const sib of levelRoots) {
        if (!metaRoots.includes(sib)) metaRoots.push(sib);
      }
    }

    // An open post has its name under the title instead, in the block around its time.
    if (!metaRoots.length && heading) {
      const ownArticle = heading.closest('article');
      let block = [...container.querySelectorAll('time')].find((el) => !isInsideDcardComment(el, scope) && el.closest('article') === ownArticle);
      while (block && block.parentElement !== container && !block.parentElement.contains(heading)) block = block.parentElement;
      if (block) metaRoots.push(block);
    }

    // Custom nickname (卡稱) link scoped strictly to header / top metadata roots so body `/@mention` links never hijack author.
    // The picture, the name and, on an open post, the time all link to the person: the name is the one of words alone,
    // whatever they are ("1111" is someone's). The picture has none, or a letter drawn for one, with the name as its label.
    const persona = metaRoots
      .flatMap((root) => [root, ...root.querySelectorAll('a[href*="/@"]')])
      .filter((a) => a.tagName === 'A' && (a.getAttribute('href') || '').includes('/@') && !isInsideDcardComment(a, scope) && !a.closest('footer, nav'));
    const named = persona.find((a) => !a.querySelector('img, picture, svg, time, [aria-label]') && cleanDcardIdentityPart(a.textContent || ''));
    const personaName = named
      ? cleanDcardIdentityPart(named.textContent || '')
      : cleanDcardIdentityPart(persona.map((a) => a.querySelector('[aria-label]')?.getAttribute('aria-label')).find(Boolean));
    if (personaName) return personaName.slice(0, 120);
    for (const root of metaRoots) {
      for (const a of root.querySelectorAll('a[href*="/@"]')) {
        if (isInsideDcardComment(a, scope) || a.closest('footer, nav')) continue;
        const t = cleanDcardIdentityPart(a.textContent || '');
        if (t && t !== forumName && t !== title && !DCARD_META_NOISE_RE.test(t)) return t.slice(0, 120);
        const hrefMatch = (a.getAttribute('href') || '').match(/\/@([A-Za-z0-9_.-]{2,40})/);
        if (hrefMatch?.[1]) return `@${hrefMatch[1]}`.slice(0, 120);
      }
    }

    const candidates = [];
    const seenCand = new Set();
    for (const root of metaRoots) {
      const leaves = root.querySelectorAll('span, a, div, p, strong');
      const nodes = leaves.length ? leaves : [root];
      for (const el of nodes) {
        if (el.children.length > 0) continue;
        if (isInsideDcardComment(el, scope) || el.closest('button, time, script, style')) continue;
        const href = el.tagName === 'A' ? el.getAttribute('href') || '' : '';
        if (href && /^\/f\/[a-z0-9_]+\/?$/i.test(href)) continue;
        const raw = cleanDcardIdentityPart(el.textContent || '');
        if (!raw || raw.length > 60) continue;
        // Split inline "科技業 · 國立臺灣大學 · 3小時前" strings if combined in a single leaf node.
        const tokens = raw.split(/\s*[·•・]\s*/).map((s) => s.trim()).filter(Boolean);
        for (const text of tokens) {
          if (!text || text === forumName || text === title) continue;
          const tok = text.replace(DCARD_FIRST_POST_BADGE_RE, '$1');
          if (DCARD_META_NOISE_RE.test(tok)) continue;
          if (seenCand.has(tok)) continue;
          seenCand.add(tok);
          candidates.push(tok);
          if (candidates.length >= 4) break;
        }
        if (candidates.length >= 4) break;
      }
    }

    // Strip a leading board label BEFORE filtering `匿名` when forumName was unknown (e.g. /f trending: "科技業 · 匿名" or "考試 · 匿名").
    const trimmed = [...candidates];
    if (!forumName && trimmed.length >= 2) {
      if (DCARD_FORUM_LABEL_SET.has(trimmed[0])) {
        trimmed.shift();
      } else if (trimmed.length === 2 && trimmed[1] === '匿名') {
        return '匿名';
      }
    }
    const nonAnon = trimmed.filter((c) => c !== '匿名');
    if (nonAnon.length >= 2 && nonAnon[0].length + nonAnon[1].length <= 40 && !nonAnon[1].startsWith('@')) {
      return `${nonAnon[0]} ${nonAnon[1]}`.slice(0, 120);
    }
    if (nonAnon.length >= 1) return nonAnon[0].slice(0, 120);
    return trimmed[0] || '匿名';
  }

  function extractDcardCounts(container) {
    let likeCount;
    let commentCount;
    let collectionCount;
    const directLike = container.getAttribute('data-like-count');
    if (directLike) likeCount = parseCompactCount(directLike);
    const directComment = container.getAttribute('data-comment-count');
    if (directComment) commentCount = parseCompactCount(directComment);
    const directCollection = container.getAttribute('data-collection-count');
    if (directCollection) collectionCount = parseCompactCount(directCollection);

    if (likeCount === undefined) {
      for (const el of container.querySelectorAll('[data-like-count]')) {
        if (isInsideDcardComment(el, container)) continue;
        const n = parseCompactCount(el.getAttribute('data-like-count'));
        if (n !== undefined) {
          likeCount = n;
          break;
        }
      }
    }
    if (commentCount === undefined) {
      for (const el of container.querySelectorAll('[data-comment-count]')) {
        if (isInsideDcardComment(el, container)) continue;
        const n = parseCompactCount(el.getAttribute('data-comment-count'));
        if (n !== undefined) {
          commentCount = n;
          break;
        }
      }
    }
    if (collectionCount === undefined) {
      for (const el of container.querySelectorAll('[data-collection-count]')) {
        if (isInsideDcardComment(el, container)) continue;
        const n = parseCompactCount(el.getAttribute('data-collection-count'));
        if (n !== undefined) {
          collectionCount = n;
          break;
        }
      }
    }

    for (const el of container.querySelectorAll('[aria-label], button, span')) {
      if (isInsideDcardComment(el, container)) continue;
      const aria = (el.getAttribute('aria-label') || '').trim();
      if (aria) {
        if (likeCount === undefined && /(?:心情|喜歡|讚|likes?|reactions?)/i.test(aria)) {
          const n = parseCompactCount(aria) ?? parseCompactCount(el.textContent || '');
          if (n !== undefined) likeCount = n;
        }
        if (commentCount === undefined && /(?:留言|回應|comments?)/i.test(aria)) {
          const n = parseCompactCount(aria) ?? parseCompactCount(el.textContent || '');
          if (n !== undefined) commentCount = n;
        }
        if (collectionCount === undefined && /(?:收藏|書籤|saves?|saved|bookmarks?|collections?)/i.test(aria)) {
          const n = parseCompactCount(aria) ?? parseCompactCount(el.textContent || '');
          if (n !== undefined) collectionCount = n;
        }
      }
      if (likeCount !== undefined && commentCount !== undefined && collectionCount !== undefined) break;
    }

    if (likeCount === undefined || commentCount === undefined || collectionCount === undefined) {
      for (const footerEl of container.querySelectorAll('footer, [data-key="post-footer"], [class*="footer"]')) {
        if (isInsideDcardComment(footerEl, container)) continue;
        const footerText = cleanText(footerEl.textContent || '');
        if (!footerText) continue;
        const likeM = footerText.match(/(?:心情|❤️|♥)\s*(\d+(?:\.\d+)?[kKM萬]?)/);
        const commM = footerText.match(/(?:留言|💬)\s*(\d+(?:\.\d+)?[kKM萬]?)/);
        const collM = footerText.match(/(?:收藏|🔖)\s*(\d+(?:\.\d+)?[kKM萬]?)/);
        if (likeCount === undefined && likeM) likeCount = parseCompactCount(likeM[1]);
        if (commentCount === undefined && commM) commentCount = parseCompactCount(commM[1]);
        if (collectionCount === undefined && collM) collectionCount = parseCompactCount(collM[1]);
        if (likeCount !== undefined && commentCount !== undefined && collectionCount !== undefined) break;
      }
    }

    // Real Dcard cards name none of their counts: the row of buttons under a post is likes (心情), comments (留言), saved
    // (收藏), then sharing, each an icon and its count, left blank at zero. So each is read by its place in that row.
    if (likeCount === undefined && commentCount === undefined && collectionCount === undefined) {
      const isCount = (el) =>
        el.querySelector('svg') && /^(?:\d+(?:\.\d+)?[kKM萬]?\+?)?$/.test((el.textContent || '').replace(/,/g, '').trim());
      // A post quoted inside this one is an article of its own, with its own row.
      const ownArticle = container.closest('article') || container.querySelector('article');
      const buttons = [...container.querySelectorAll('button')].filter(
        (el) => !isInsideDcardComment(el, container) && el.closest('article') === ownArticle && isCount(el),
      );
      const heading = container.querySelector('h1, h2, h3');
      // The row is the last button's, so a video's play button further up isn't taken for the likes.
      let row = buttons.at(-1)?.parentElement;
      while (row && row !== container && buttons.filter((el) => row.contains(el)).length < 3) row = row.parentElement;
      const counts = row && row !== container && !(heading && row.contains(heading)) ? buttons.filter((el) => row.contains(el)) : [];
      if (counts.length >= 3) [likeCount, commentCount, collectionCount] = counts.map((el) => parseCompactCount((el.textContent || '').replace('+', '')));
    }

    return { likeCount, commentCount, collectionCount };
  }

  function spacedElementText(el) {
    if (!el) return '';
    const parts = [];
    const walk = (n) => {
      if (n.nodeType === 3) {
        const t = (n.nodeValue || '').trim();
        if (t) parts.push(t);
      } else if (n.childNodes) {
        for (const child of n.childNodes) walk(child);
      }
    };
    walk(el);
    return parts.join(' ');
  }

  function extractDcardCommentsFromDoc(rootEl) {
    const byFloor = new Map();
    const order = [];
    const nodes = rootEl.querySelectorAll('[data-floor], [id^="comment-"], [data-key^="comment-"]');
    for (const node of nodes) {
      if (order.length >= 50) break;
      if (!isDcardCommentContainer(node)) continue;

      const headerEl = node.querySelector('header, [data-key="comment-header"]');
      const headerSpaced = spacedElementText(headerEl);
      const attrFloor = (node.getAttribute('data-floor') || '').trim();
      // Only allow optional `B?` on the explicit `data-floor` attribute; require `B{floor}-{subFloor}` on free text
      // so dates like `2026-12-20` or ranges like `3-5` never misclassify a top-level comment as a subcomment.
      const subMatch =
        attrFloor.match(/^B?(\d{1,5})-(\d{1,4})$/i) ||
        headerSpaced.match(/\bB(\d{1,5})-(\d{1,4})\b/);
      const isNestedInsideComment = isInsideDcardComment(node.parentElement, rootEl);
      if (isNestedInsideComment && !subMatch) continue;
      // Do not descend more than 1 level of subcomment nesting.
      if (isNestedInsideComment && isInsideDcardComment(node.parentElement?.parentElement, rootEl)) continue;

      const floorRaw = subMatch
        ? subMatch[1]
        : attrFloor.match(/^B?(\d{1,5})$/i)?.[1] ||
          headerSpaced.match(/\bB(\d{1,5})\b/)?.[1] ||
          spacedElementText(node).match(/\bB(\d{1,5})\b/)?.[1] ||
          '';
      const floor = Number(floorRaw);
      const subFloor = subMatch ? Number(subMatch[2]) : 0;
      if (!Number.isInteger(floor) || floor < 1) continue;
      if (!subFloor && byFloor.has(floor)) continue;

      const belongsToThisComment = (el) => {
        let cur = el;
        while (cur && cur !== node) {
          if (isDcardCommentContainer(cur)) return false;
          cur = cur.parentElement;
        }
        return true;
      };
      const ownHeader = headerEl && belongsToThisComment(headerEl) ? headerEl : null;
      const ownHeaderSpaced = ownHeader ? spacedElementText(ownHeader) : '';
      const explicitAuthorCand = node.querySelector('[data-key="comment-author"], .comment-author, a[href*="/@"]');
      const explicitAuthorEl = explicitAuthorCand && belongsToThisComment(explicitAuthorCand) ? explicitAuthorCand : null;
      const headerText = ownHeaderSpaced || spacedElementText(explicitAuthorEl);
      let author = cleanDcardIdentityPart(explicitAuthorEl?.textContent || '').slice(0, 60);
      if (!author || DCARD_META_NOISE_RE.test(author)) {
        author = '';
        const authorScope = ownHeader || node;
        for (const el of authorScope.querySelectorAll('strong, span, a, div')) {
          if (el.children.length > 0 || !belongsToThisComment(el)) continue;
          if (el.closest('time, button, p, [data-key="comment-content"]')) continue;
          const cand = cleanDcardIdentityPart(el.textContent || '');
          if (!cand || cand.length > 60 || DCARD_META_NOISE_RE.test(cand)) continue;
          author = cand.slice(0, 60);
          break;
        }
      }
      if (!author) author = '匿名';
      const isHost =
        node.getAttribute('data-host') === 'true' ||
        (() => {
          const h = node.querySelector('[data-host="true"]');
          return !!h && belongsToThisComment(h);
        })() ||
        DCARD_HOST_BADGE_RE.test(headerText);
      const isPinned =
        !subFloor &&
        (node.getAttribute('data-pinned') === 'true' ||
          (() => {
            const p = node.querySelector('[data-pinned="true"]');
            return !!p && belongsToThisComment(p);
          })() ||
          DCARD_PINNED_BADGE_RE.test(headerText));
      const gender = detectDcardGenderFromEl(node, rootEl);
      const avatar = extractDcardDomAvatar(node, rootEl);
      const personaLink = (ownHeader || node).querySelector('a[href*="/@"]');
      const personaMatch =
        personaLink && belongsToThisComment(personaLink)
          ? (personaLink.getAttribute('href') || '').match(/\/@([A-Za-z0-9_.-]{1,50})/)
          : null;
      const authorKey = isHost ? 'op' : personaMatch?.[1] ? `persona:${personaMatch[1].toLowerCase()}` : undefined;
      const bodyCand = node.querySelector('[data-key="comment-content"], p, .comment-content, [dir="auto"]');
      const bodyEl = bodyCand && belongsToThisComment(bodyCand) ? bodyCand : null;
      const rawText = extractTextWithLineBreaks(bodyEl);
      const commentImgs = collectImages(
        node,
        'img',
        (img) =>
          belongsToThisComment(img) &&
          !img.closest('header, [data-key="comment-header"]') &&
          !isInsideShortMediaLinkAnchor(img) &&
          !isShortMediaHostedUrl(resolveImageSrc(img)),
      ).slice(0, 2);
      const commentLinks = [];
      const seenCommentLinks = new Set(commentImgs.map((u) => normalizeComparableUrl(u)));
      for (const a of node.querySelectorAll('a[href]')) {
        if (!belongsToThisComment(a) || a.closest('header, [data-key="comment-header"]')) continue;
        const rawHref = (a.getAttribute('href') || '').trim();
        if (!rawHref || /^\/(?:f\/|topics\/|@)/i.test(rawHref)) continue;
        const abs = absUrl(rawHref, 'https://www.dcard.tw/');
        if (!abs) continue;
        try {
          const u = new URL(abs);
          const host = u.hostname.toLowerCase();
          if (
            host === 'dcard.tw' ||
            host === 'www.dcard.tw' ||
            host === 'm.dcard.tw' ||
            DCARD_IMAGE_CDN_HOSTS.has(host)
          ) {
            continue;
          }
          if (seenCommentLinks.has(u.href)) continue;
          seenCommentLinks.add(u.href);
          commentLinks.push(u.href);
          if (commentLinks.length >= 4) break;
        } catch {
          // ignore
        }
      }
      const content = buildDcardCommentContent(rawText, commentImgs, commentLinks);
      if (!content) continue;

      const likeCand = node.querySelector('[data-like-count], [aria-label*="讚"], [aria-label*="心情"], [aria-label*="like" i]');
      const likeEl = likeCand && belongsToThisComment(likeCand) ? likeCand : null;
      const likeCount = likeEl
        ? (parseCompactCount(likeEl.getAttribute('data-like-count')) ??
            parseCompactCount(likeEl.getAttribute('aria-label')) ??
            parseCompactCount(likeEl.textContent || ''))
        : undefined;
      const createdAt = parseTimeEl(ownHeader || node);

      if (subFloor >= 1) {
        const parent = byFloor.get(floor);
        if (parent) {
          parent.subComments = parent.subComments || [];
          if (parent.subComments.length < 15 && !parent.subComments.some((s) => s.subFloor === subFloor)) {
            parent.subComments.push({
              subFloor,
              author,
              content,
              ...(likeCount !== undefined && likeCount > 0 ? { likeCount } : {}),
              ...(isHost ? { isHost: true } : {}),
              ...(gender ? { gender } : {}),
              ...(avatar ? { avatar } : {}),
              ...(authorKey ? { authorKey } : {}),
              ...(createdAt !== undefined ? { createdAt } : {}),
            });
            parent.subCommentCount = Math.max(parent.subCommentCount || 0, parent.subComments.length);
          }
        }
        continue;
      }

      const entry = {
        floor,
        author,
        content,
        ...(likeCount !== undefined && likeCount > 0 ? { likeCount } : {}),
        ...(isHost ? { isHost: true } : {}),
        ...(isPinned ? { isPinned: true } : {}),
        ...(gender ? { gender } : {}),
        ...(avatar ? { avatar } : {}),
        ...(authorKey ? { authorKey } : {}),
        ...(createdAt !== undefined ? { createdAt } : {}),
      };
      byFloor.set(floor, entry);
      order.push(entry);
    }
    return order;
  }

  /**
   * The title of the post that's open, not one in a list. Dcard's own pages title both with an <h2>, but only a list's post
   * has its time link to the post.
   */
  function findOpenDcardPostHeading(doc) {
    const h1 = doc.querySelector('[role="dialog"] article h1') || doc.querySelector('article h1');
    if (h1) return h1;
    for (const art of doc.querySelectorAll('[role="dialog"] article, main article, article')) {
      const heading = art.querySelector('h2');
      const time = art.querySelector('time');
      if (heading && time && !time.closest('a[href*="/p/"]')) return heading;
    }
    return null;
  }

  function findDcardArticleRoot(doc) {
    // Dcard SPA often opens an article inside a modal dialog above the forum list.
    const modalArticle = doc.querySelector('[role="dialog"] article');
    if (modalArticle) return modalArticle;
    const modal = doc.querySelector('[role="dialog"]');
    if (modal && modal.querySelector('h1')) return modal;
    for (const art of doc.querySelectorAll('main article, article')) {
      if (art.querySelector('h1')) return art;
    }
    const open = findOpenDcardPostHeading(doc)?.closest('article');
    if (open) return open;
    return doc.querySelector('main article, article') || doc.body;
  }

  function extractDcardPosts(doc, baseUrl = 'https://www.dcard.tw/', skipIds = null) {
    const items = [];
    const pageForum = extractDcardPageForum(baseUrl);
    const pagePost = parseDcardPostHref(baseUrl, baseUrl);

    const nextDataItems = extractDcardNextDataPosts(doc, pageForum);
    const nextDataById = new Map(nextDataItems.map((it) => [it.externalId, it]));

    // 1. Single Dcard article page (/f/<forum>/p/<postId> or /p/<postId>) — always extracts full body,
    //    inline images in DOM order, fresher counts, and B1/B2 comments (content.js deduplicates by signature).
    if (pagePost) {
      const forum = pagePost.forum || pageForum;
      const externalId = `dcard:${pagePost.postId}`;
      const hydrated = nextDataById.get(externalId);
      const modalRoot = doc.querySelector('[role="dialog"]');
      const commentScope = modalRoot && modalRoot.querySelector('h1, article') ? modalRoot : doc;
      const comments = extractDcardCommentsFromDoc(commentScope);
      const article = findDcardArticleRoot(doc);
      // Dcard's own pages now title an open post with an <h2>.
      const articleHeading = article.querySelector('h1') || (article.tagName === 'ARTICLE' ? article.querySelector('h2') : null);
      const title = cleanText(
        articleHeading?.textContent || doc.querySelector('h1')?.textContent || hydrated?.title || '',
      ).slice(0, 240);
      const forumName = cleanText(
        article.querySelector('[data-key="post-forum"], header a[href^="/f/"], a[href^="/f/"]:not([href*="/p/"])')?.textContent ||
          hydrated?.dcardForumName ||
          (forum ? DCARD_FORUM_LABELS[forum] || '' : ''),
      ).slice(0, 40);
      const domAuthor = extractDcardAuthorFromContainer(article, forumName, title, article);
      // Dcard's own data names each of these; the page only shows them, so it's what's left without the data.
      const author = hydrated?.author && hydrated.author !== '匿名' ? hydrated.author : domAuthor;
      const explicitContent = article.querySelector('[data-key="post-content"]');
      const bodyScope = explicitContent || article;
      const isBeforeHeading = (el) => {
        if (!articleHeading || explicitContent || typeof articleHeading.compareDocumentPosition !== 'function') return false;
        try {
          // Node.DOCUMENT_POSITION_PRECEDING === 2: `el` appears before the title in document order (header/author metadata).
          return Boolean(articleHeading.compareDocumentPosition(el) & 2);
        } catch {
          return false;
        }
      };
      const SKIP_BODY_SELECTOR =
        'header, footer, nav, aside, form, h1, h2, h3, time, [role="navigation"], [role="complementary"], [role="toolbar"], [role="menu"], [aria-hidden="true"], [id="comment"], [id="comments"], [data-key="comments"], [data-key="comment-list"], [data-key="related-posts"], script, style, noscript, svg, template';
      const BLOCK_TAGS = new Set(['P', 'DIV', 'LI', 'BLOCKQUOTE', 'PRE', 'SECTION', 'ARTICLE', 'FIGURE', 'UL', 'OL']);
      const COMMENT_HEADER_NOISE_RE = /^(?:熱門留言|所有留言|全部留言|留言區|共\s*\d+\s*則留言|\d+\s*則留言)$/i;
      const LEADING_SEP_OR_PUNCT_RE = /^[\s.,;:!?)\]）】」』》。，、；：！？]/;

      /**
       * Recursively walks the article DOM in reading order so posts containing external link preview cards
       * (e.g. `<a href="https://lurl.cc/..."><div>...</div></a>`) or nested `<div>`/`<span>` wrappers never drop
       * surrounding prose text or the link's actual `href`.
       */
      const collectArticleBodyRecursive = (rootEl) => {
        const blocks = [];
        const externalLinks = [];
        let buf = '';
        let justEmittedBareUrl = false;
        const flushBlock = () => {
          justEmittedBareUrl = false;
          const cleaned = normalizeTextNoTruncate(buf);
          buf = '';
          if (!cleaned) return;
          const metaStripped = cleaned.replace(/^[\s·•・|｜/／\-–—]+|[\s·•・|｜/／\-–—]+$/g, '').trim();
          if (
            !metaStripped ||
            metaStripped === title ||
            metaStripped === author ||
            metaStripped === forumName ||
            DCARD_META_NOISE_RE.test(metaStripped) ||
            COMMENT_HEADER_NOISE_RE.test(metaStripped)
          ) {
            return;
          }
          if (!blocks.includes(cleaned)) blocks.push(cleaned);
        };
        const pushStandalone = (token) => {
          flushBlock();
          if (token && !blocks.includes(token)) blocks.push(token);
        };
        const walk = (node) => {
          if (!node) return;
          if (node.nodeType === 3) {
            const raw = node.nodeValue || '';
            if (raw) {
              if (justEmittedBareUrl && !LEADING_SEP_OR_PUNCT_RE.test(raw)) {
                buf += ' ';
              }
              justEmittedBareUrl = false;
              buf += raw;
            }
            return;
          }
          if (node.nodeType !== 1) return;
          const el = node;
          if (el !== rootEl) {
            if (isInsideDcardComment(el, article) || isBeforeHeading(el)) return;
            if (typeof el.matches === 'function' && el.matches(SKIP_BODY_SELECTOR)) return;
          }
          const tag = (el.tagName || '').toUpperCase();
          if (tag === 'BR') {
            justEmittedBareUrl = false;
            buf += '\n';
            return;
          }
          if (tag === 'IMG') {
            const src = resolveImageSrc(el);
            if (isContentImage(el, src)) pushStandalone(src);
            return;
          }
          // Skip UI button labels, but preserve clickable lightbox `<button><img .../></button>` content photos.
          if (tag === 'BUTTON' || (typeof el.matches === 'function' && el.matches('[role="button"]'))) {
            for (const img of el.querySelectorAll('img')) {
              const src = resolveImageSrc(img);
              if (isContentImage(img, src)) pushStandalone(src);
            }
            return;
          }
          if (tag === 'A') {
            const rawHref = (el.getAttribute('href') || '').trim();
            if (!rawHref) return;
            const parsedQ = parseDcardPostHref(rawHref, baseUrl);
            if (parsedQ) {
              if ((explicitContent || el.closest('p, blockquote')) && parsedQ.postId !== pagePost.postId) {
                pushStandalone(parsedQ.canonicalUrl);
              }
              return;
            }
            // Skip Dcard internal navigation / topic / board / persona links (already captured separately).
            if (/^\/(?:topics\/|f\/|@)/i.test(rawHref)) return;
            const abs = absUrl(rawHref, baseUrl);
            if (!abs) return;
            try {
              const u = new URL(abs);
              const host = u.hostname.toLowerCase();
              if (host === 'dcard.tw' || host === 'www.dcard.tw' || host === 'm.dcard.tw') return;
              if (!DCARD_IMAGE_CDN_HOSTS.has(host) && !/\.(?:jpe?g|png|webp|gif|avif|heic|heif)(?:$|[?#])/i.test(u.pathname)) {
                if (!externalLinks.includes(abs)) externalLinks.push(abs);
              }
              const isCardAnchor = !!el.querySelector('div, p, h1, h2, h3, h4, img, figure, section, article');
              const label = cleanText(el.textContent || '');
              const labelIsDomainOrUrl =
                !label ||
                label === abs ||
                label.includes(abs) ||
                label.toLowerCase() === host ||
                label.toLowerCase() === host.replace(/^www\./, '') ||
                /^https?:\/\//i.test(label) ||
                label.endsWith('...') ||
                label.endsWith('…');
              if (isCardAnchor) {
                pushStandalone(abs);
              } else if (labelIsDomainOrUrl) {
                if (buf && !/[\s\n]$/.test(buf)) buf += ' ';
                buf += abs;
                justEmittedBareUrl = true;
              } else {
                const safeLabel = label.replace(/[\[\]]/g, '');
                if (buf && !/[\s\n]$/.test(buf)) buf += ' ';
                buf += `[${safeLabel}](${abs.replace(/\(/g, '%28').replace(/\)/g, '%29')})`;
                justEmittedBareUrl = false;
              }
            } catch {
              // ignore invalid URL
            }
            return;
          }
          const isBlock = el !== rootEl && BLOCK_TAGS.has(tag);
          if (isBlock) flushBlock();
          for (const child of el.childNodes || []) walk(child);
          if (isBlock) flushBlock();
        };
        walk(rootEl);
        flushBlock();
        const textOut = normalizeTextNoTruncate(blocks.join('\n\n'));
        return { text: textOut, proseLength: textOut.length, externalLinks };
      };

      const hasPostParagraphs =
        !explicitContent &&
        Array.from(bodyScope.querySelectorAll('p')).some(
          (p) =>
            !isInsideDcardComment(p, article) &&
            !isBeforeHeading(p) &&
            !p.closest(SKIP_BODY_SELECTOR) &&
            cleanText(p.textContent || '').length > 0,
        );

      const collectNarrowParagraphBody = (rootEl) => {
        const blocks = [];
        const externalLinks = [];
        const emitted = new Set();
        const isSkipped = (el) =>
          isInsideDcardComment(el, article) || isBeforeHeading(el) || !!el.closest(SKIP_BODY_SELECTOR);
        const hasEmittedAncestor = (el) => {
          for (let p = el.parentElement; p && p !== rootEl; p = p.parentElement) {
            if (emitted.has(p)) return true;
          }
          return false;
        };
        for (const el of rootEl.querySelectorAll('p, blockquote, img, a[href]')) {
          if (isSkipped(el) || hasEmittedAncestor(el)) continue;
          const tag = (el.tagName || '').toUpperCase();
          if (tag === 'IMG') {
            if (el.closest('a[href]')) continue;
            const src = resolveImageSrc(el);
            if (isContentImage(el, src) && !blocks.includes(src)) blocks.push(src);
            continue;
          }
          if (tag === 'A') {
            const rawHref = (el.getAttribute('href') || '').trim();
            if (!rawHref || /^\/(?:topics\/|f\/|@)/i.test(rawHref)) continue;
            const parsedQ = parseDcardPostHref(rawHref, baseUrl);
            if (parsedQ) {
              if (el.closest('p, blockquote') && parsedQ.postId !== pagePost.postId && !blocks.includes(parsedQ.canonicalUrl)) {
                emitted.add(el);
                blocks.push(parsedQ.canonicalUrl);
              }
              continue;
            }
            const abs = absUrl(rawHref, baseUrl);
            if (!abs) continue;
            try {
              const host = new URL(abs).hostname.toLowerCase();
              if (host === 'dcard.tw' || host === 'www.dcard.tw' || host === 'm.dcard.tw') continue;
              if (!DCARD_IMAGE_CDN_HOSTS.has(host) && !/\.(?:jpe?g|png|webp|gif|avif|heic|heif)(?:$|[?#])/i.test(abs)) {
                if (!externalLinks.includes(abs)) externalLinks.push(abs);
              }
              if (!blocks.includes(abs)) {
                emitted.add(el);
                blocks.push(abs);
              }
            } catch {
              // ignore
            }
            continue;
          }
          // Walk `<p>` / `<blockquote>` recursively so inline links, `<br>`, and images inside paragraphs stay intact.
          emitted.add(el);
          const sub = collectArticleBodyRecursive(el);
          for (const lk of sub.externalLinks) {
            if (!externalLinks.includes(lk)) externalLinks.push(lk);
          }
          if (sub.text && !blocks.includes(sub.text)) blocks.push(sub.text);
        }
        const textOut = normalizeTextNoTruncate(blocks.join('\n\n'));
        return { text: textOut, proseLength: textOut.length, externalLinks };
      };

      const extractedBody =
        bodyScope !== doc.body || explicitContent
          ? hasPostParagraphs
            ? collectNarrowParagraphBody(bodyScope)
            : collectArticleBodyRecursive(bodyScope)
          : { text: '', proseLength: 0, externalLinks: [] };
      const hydratedText = hydrated?.text || '';
      const hydratedExternalLinks = extractExternalUrlsFromText(hydratedText);
      const allExternalLinks = [...new Set([...extractedBody.externalLinks, ...hydratedExternalLinks])];
      let text;
      if (!extractedBody.text && hydratedText) {
        text = appendExternalLinksPreservingBudget(hydratedText, allExternalLinks, MAX_TEXT);
      } else if (extractedBody.text.length >= hydratedText.length) {
        // Merge external links symmetrically so __NEXT_DATA__ links (e.g. `lurl.cc`) survive even when DOM prose is longer.
        text = appendExternalLinksPreservingBudget(extractedBody.text, allExternalLinks, MAX_TEXT);
      } else {
        // Keep full hydrated prose while preserving any non-image external links only found in DOM, reserving tail budget.
        text = appendExternalLinksPreservingBudget(hydratedText, allExternalLinks, MAX_TEXT);
      }
      const domGender = detectDcardGenderFromEl(article, article);
      const authorGender = domGender || hydrated?.dcardAuthorGender;
      const authorAvatar = extractDcardDomAvatar(article, article) || hydrated?.dcardAuthorAvatar;
      const authorAvatarKey = authorAvatar ? dcardImageDedupeKey(authorAvatar) || authorAvatar : '';
      const domImages = collectImages(article, 'img', (img) => {
        if (isInsideDcardComment(img, article)) return false;
        if (img.closest('header, [data-key="post-header"]')) return false;
        const src = resolveImageSrc(img);
        if (authorAvatarKey && src && (dcardImageDedupeKey(src) || src) === authorAvatarKey) return false;
        return !isInsideShortMediaLinkAnchor(img, baseUrl) && !isShortMediaHostedUrl(src);
      });
      const images = domImages.length ? domImages : hydrated?.images || [];
      const domImpressions = extractDcardImpressionsFromContainer(article, article);
      const dcardImpressions = domImpressions.dcardImpressions ?? hydrated?.dcardImpressions;
      const dcardImpressionLabel = domImpressions.dcardImpressionLabel || hydrated?.dcardImpressionLabel;
      const domTopics = [];
      const seenTopic = new Set();
      for (const a of article.querySelectorAll('a[href^="/topics/"], a[href*="/topics/"]')) {
        if (isInsideDcardComment(a, article) || a.closest('nav, aside')) continue;
        const label = cleanText(a.textContent || '').replace(/^[#＃]+/, '').trim().slice(0, 32);
        if (!label || seenTopic.has(label.toLowerCase())) continue;
        seenTopic.add(label.toLowerCase());
        domTopics.push(label);
        if (domTopics.length >= 8) break;
      }
      const topics = domTopics.length ? domTopics : hydrated?.dcardTopics || [];
      const domQuoted = [];
      const seenQuoted = new Set([pagePost.postId]);
      for (const q of hydrated?.dcardQuotedPosts || []) {
        if (q?.postId && !seenQuoted.has(q.postId)) {
          seenQuoted.add(q.postId);
          domQuoted.push(q);
        }
      }
      if (domQuoted.length < 3) {
        for (const a of bodyScope.querySelectorAll('a[href*="/p/"]')) {
          if (isInsideDcardComment(a, article) || a.closest('header, nav, aside, footer')) continue;
          const parsedQ = parseDcardPostHref(a.getAttribute('href'), baseUrl);
          if (!parsedQ || seenQuoted.has(parsedQ.postId)) continue;
          const qTitle = cleanText(a.querySelector('h2, h3, strong')?.textContent || a.textContent || '').slice(0, 200);
          if (!qTitle || qTitle === parsedQ.canonicalUrl) continue;
          seenQuoted.add(parsedQ.postId);
          domQuoted.push({
            postId: parsedQ.postId,
            url: parsedQ.canonicalUrl,
            title: qTitle,
            ...(parsedQ.forum ? { forum: parsedQ.forum, forumName: DCARD_FORUM_LABELS[parsedQ.forum] || undefined } : {}),
          });
          if (domQuoted.length >= 3) break;
        }
      }
      const counts = extractDcardCounts(article);
      const likeCount = hydrated?.dcardLikeCount ?? counts.likeCount;
      const commentCount = hydrated?.dcardCommentCount ?? counts.commentCount;
      const collectionCount = hydrated?.dcardCollectionCount ?? counts.collectionCount;
      const publishedAt = parseTimeEl(article) ?? hydrated?.publishedAt;
      const mergedComments = comments.length ? comments : hydrated?.dcardComments || [];
      if (title || text || images.length) {
        items.push({
          externalId,
          platform: 'dcard',
          author,
          title,
          text,
          url: pagePost.canonicalUrl,
          publishedAt,
          images,
          ...(forum ? { dcardForum: forum } : {}),
          ...(forumName ? { dcardForumName: forumName } : {}),
          ...(likeCount !== undefined ? { dcardLikeCount: likeCount } : {}),
          ...(commentCount !== undefined || mergedComments.length > 0
            ? { dcardCommentCount: Math.max(commentCount ?? 0, mergedComments.length) }
            : {}),
          ...(collectionCount !== undefined ? { dcardCollectionCount: collectionCount } : {}),
          ...(dcardImpressions !== undefined ? { dcardImpressions } : {}),
          ...(dcardImpressionLabel ? { dcardImpressionLabel } : {}),
          ...(authorGender ? { dcardAuthorGender: authorGender } : {}),
          ...(authorAvatar ? { dcardAuthorAvatar: authorAvatar } : {}),
          ...(topics.length ? { dcardTopics: topics } : {}),
          ...(domQuoted.length ? { dcardQuotedPosts: domQuoted } : {}),
          ...(mergedComments.length ? { dcardComments: mergedComments } : {}),
        });
      }
      return normalizeExtractedItems(items);
    }

    // 2. Dcard forum / trending feed list page (/f, /f/<forum>).
    const cards = doc.querySelectorAll('article, [data-key^="post-"]');
    const seenCards = new Set();
    let sawDomCard = 0;
    for (const card of cards) {
      if (items.length >= MAX_ITEMS_PER_SCAN) break;
      const key = (card.getAttribute('data-key') || '').toLowerCase();
      if (key && DCARD_POST_SUBPART_KEYS.has(key)) continue;
      if (seenCards.has(card)) continue;
      // Skip child elements inside an already-processed card container.
      let insideSeen = false;
      for (let p = card.parentElement; p; p = p.parentElement) {
        if (seenCards.has(p)) {
          insideSeen = true;
          break;
        }
      }
      if (insideSeen) continue;
      seenCards.add(card);
      if (hasSponsoredMarker(card, [/^(?:贊助|廣告|合作|sponsored|promoted)$/i])) continue;

      const postLink = card.querySelector('a[href*="/p/"]');
      const parsed = postLink ? parseDcardPostHref(postLink.getAttribute('href'), baseUrl) : null;
      if (!parsed) continue;
      sawDomCard++;
      const forum = parsed.forum || pageForum;
      const externalId = `dcard:${parsed.postId}`;
      if (skipIds && skipIds.has(externalId)) continue;

      const hydrated = nextDataById.get(externalId);
      const title = cleanText(
        card.querySelector('h2, h3')?.textContent || postLink.textContent || hydrated?.title || '',
      ).slice(0, 240);
      const forumName = cleanText(
        card.querySelector('[data-key="post-forum"], a[href^="/f/"]:not([href*="/p/"])')?.textContent ||
          hydrated?.dcardForumName ||
          (forum ? DCARD_FORUM_LABELS[forum] || '' : ''),
      ).slice(0, 40);
      const domAuthor = extractDcardAuthorFromContainer(card, forumName, title, card);
      // Dcard's own data names each of these; the page only shows them, so it's what's left without the data.
      const author = hydrated?.author && hydrated.author !== '匿名' ? hydrated.author : domAuthor;

      const excerptParts = [];
      for (const el of card.querySelectorAll('[data-key="post-excerpt"], p, [dir="auto"]')) {
        if (el.closest('h1, h2, h3, header, footer, button')) continue;
        if (el.querySelector('p')) continue;
        const t = cleanText(el.textContent || '');
        if (!t || t === title || t === author || t === forumName || DCARD_META_NOISE_RE.test(t)) continue;
        if (!excerptParts.includes(t)) {
          excerptParts.push(t);
          if (excerptParts.length >= 3) break;
        }
      }
      const domText = cleanText(excerptParts.join('\n\n'));
      const text = domText || hydrated?.text || '';
      const authorGender = detectDcardGenderFromEl(card, card) || hydrated?.dcardAuthorGender;
      const authorAvatar = extractDcardDomAvatar(card, card) || hydrated?.dcardAuthorAvatar;
      const authorAvatarKey = authorAvatar ? dcardImageDedupeKey(authorAvatar) || authorAvatar : '';
      const domImages = collectImages(card, 'img', (img) => {
        if (img.closest('header, [data-key="post-header"]')) return false;
        const src = resolveImageSrc(img);
        if (authorAvatarKey && src && (dcardImageDedupeKey(src) || src) === authorAvatarKey) return false;
        return !isInsideShortMediaLinkAnchor(img, baseUrl) && !isShortMediaHostedUrl(src);
      });
      const images = domImages.length ? domImages : hydrated?.images || [];
      const counts = extractDcardCounts(card);
      const likeCount = hydrated?.dcardLikeCount ?? counts.likeCount;
      const commentCount = hydrated?.dcardCommentCount ?? counts.commentCount;
      const collectionCount = hydrated?.dcardCollectionCount ?? counts.collectionCount;
      const domImpressions = extractDcardImpressionsFromContainer(card, card);
      const dcardImpressions = domImpressions.dcardImpressions ?? hydrated?.dcardImpressions;
      const dcardImpressionLabel = domImpressions.dcardImpressionLabel || hydrated?.dcardImpressionLabel;
      const topics = hydrated?.dcardTopics || [];
      const quotedPosts = hydrated?.dcardQuotedPosts || [];
      const publishedAt = parseTimeEl(card) ?? hydrated?.publishedAt;

      if (!title && !text && !images.length) continue;
      items.push({
        externalId,
        platform: 'dcard',
        author,
        title,
        text,
        url: parsed.canonicalUrl,
        publishedAt,
        images,
        ...(forum ? { dcardForum: forum } : {}),
        ...(forumName ? { dcardForumName: forumName } : {}),
        ...(likeCount !== undefined ? { dcardLikeCount: likeCount } : {}),
        ...(commentCount !== undefined ? { dcardCommentCount: commentCount } : {}),
        ...(collectionCount !== undefined ? { dcardCollectionCount: collectionCount } : {}),
        ...(dcardImpressions !== undefined ? { dcardImpressions } : {}),
        ...(dcardImpressionLabel ? { dcardImpressionLabel } : {}),
        ...(authorGender ? { dcardAuthorGender: authorGender } : {}),
        ...(authorAvatar ? { dcardAuthorAvatar: authorAvatar } : {}),
        ...(topics.length ? { dcardTopics: topics } : {}),
        ...(quotedPosts.length ? { dcardQuotedPosts: quotedPosts } : {}),
      });
    }
    if (sawDomCard === 0 && items.length === 0 && nextDataItems.length > 0) {
      for (const it of nextDataItems) {
        if (skipIds && skipIds.has(it.externalId)) continue;
        items.push(it);
        if (items.length >= MAX_ITEMS_PER_SCAN) break;
      }
    }
    return normalizeExtractedItems(items);
  }

  function normalizeExtractedItems(rawItems) {
    const out = [];
    const seen = new Set();
    for (const it of rawItems) {
      if (!it || !it.externalId || seen.has(it.externalId)) continue;
      seen.add(it.externalId);
      const images = Array.isArray(it.images) ? dedupeImageUrls(it.images) : [];
      const title = cleanText(it.title || '').slice(0, 240);
      const text = cleanText(it.text || '');
      if (!title && !text && !images.length && !it.url) continue;
      const authorGender = normalizeDcardGender(it.dcardAuthorGender);
      const dcardTopics = Array.isArray(it.dcardTopics)
        ? [...new Set(it.dcardTopics.map((t) => cleanText(String(t || '')).replace(/^[#＃]+/, '').trim().slice(0, 32)).filter(Boolean))].slice(0, 8)
        : [];
      const dcardQuotedPosts = Array.isArray(it.dcardQuotedPosts) ? it.dcardQuotedPosts.slice(0, 3) : [];
      const authorAvatar = extractAvatarUrlCandidate(it.dcardAuthorAvatar);
      out.push({
        externalId: String(it.externalId).slice(0, 240),
        platform: it.platform,
        ...(it.author ? { author: String(it.author).trim().slice(0, 120) } : {}),
        ...(title ? { title } : {}),
        ...(text ? { text } : {}),
        ...(it.url ? { url: String(it.url).slice(0, 2048) } : {}),
        ...(typeof it.publishedAt === 'number' && Number.isFinite(it.publishedAt) ? { publishedAt: it.publishedAt } : {}),
        ...(images.length ? { images } : {}),
        ...(it.dcardForum ? { dcardForum: String(it.dcardForum).trim().slice(0, 40) } : {}),
        ...(it.dcardForumName ? { dcardForumName: String(it.dcardForumName).trim().slice(0, 40) } : {}),
        ...(typeof it.dcardLikeCount === 'number' && Number.isFinite(it.dcardLikeCount)
          ? { dcardLikeCount: Math.max(0, Math.round(it.dcardLikeCount)) }
          : {}),
        ...(typeof it.dcardCommentCount === 'number' && Number.isFinite(it.dcardCommentCount)
          ? { dcardCommentCount: Math.max(0, Math.round(it.dcardCommentCount)) }
          : {}),
        ...(typeof it.dcardCollectionCount === 'number' && Number.isFinite(it.dcardCollectionCount)
          ? { dcardCollectionCount: Math.max(0, Math.round(it.dcardCollectionCount)) }
          : {}),
        ...(typeof it.dcardImpressions === 'number' && Number.isFinite(it.dcardImpressions) && it.dcardImpressions > 0
          ? { dcardImpressions: Math.min(1_000_000_000, Math.round(it.dcardImpressions)) }
          : {}),
        ...(typeof it.dcardImpressionLabel === 'string' && it.dcardImpressionLabel.trim()
          ? { dcardImpressionLabel: it.dcardImpressionLabel.replace(/\s+/g, '').trim().slice(0, 24) }
          : {}),
        ...(authorGender ? { dcardAuthorGender: authorGender } : {}),
        ...(authorAvatar ? { dcardAuthorAvatar: authorAvatar } : {}),
        ...(dcardTopics.length ? { dcardTopics } : {}),
        ...(dcardQuotedPosts.length ? { dcardQuotedPosts } : {}),
        ...(Array.isArray(it.dcardComments) && it.dcardComments.length ? { dcardComments: it.dcardComments.slice(0, 50) } : {}),
      });
    }
    return out;
  }

  const CF_CHALLENGE_TITLE_RE =
    /^\s*(?:just a moment|attention required|one more step|access denied|sorry,\s*you have been blocked|you have been blocked|error\s*1020|error\s*1015|too many requests|請稍候|请稍候|確認您是人類|确认您是人类|正在驗證|正在验证|安全性驗證|安全验证)/i;
  const DCARD_PAGE_TITLE_SUFFIX_RE = /(?:[-|｜]\s*Dcard)\s*$/i;

  function hasDcardPageContent(doc) {
    if (!doc) return false;
    if (doc.getElementById?.('__NEXT_DATA__') || doc.querySelector?.('script#__NEXT_DATA__')) return true;
    if (doc.querySelector?.('article, [data-key^="post-"], a[href*="/p/"]')) return true;
    return false;
  }

  /**
   * Detects genuine full-page Cloudflare challenge/block interstitials — never passive
   * Bot Management JS detection scripts (`/cdn-cgi/challenge-platform/.../jsd/main.js`)
   * or embedded Turnstile widgets inside an already-loaded Dcard page.
   */
  function isCloudflareChallengeDocument(doc) {
    if (!doc) return false;
    // Unambiguous full-page Cloudflare interstitial / WAF block containers always win immediately.
    if (
      doc.querySelector?.(
        '#challenge-running, #challenge-stage, #cf-challenge-running, #cf-wrapper, form#challenge-form, #challenge-error-text, .cf-browser-verification, .cf-error-details',
      )
    ) {
      return true;
    }
    // If real Dcard content or Next.js hydration payload is rendered, the page already passed Cloudflare.
    if (hasDcardPageContent(doc)) return false;

    const title = String(doc.title || '');
    if (!DCARD_PAGE_TITLE_SUFFIX_RE.test(title) && CF_CHALLENGE_TITLE_RE.test(title)) {
      return true;
    }

    // Active (non-JSD) Cloudflare challenge orchestrator or standalone Turnstile gate on an empty non-Dcard page.
    if (
      doc.querySelector?.(
        'script[src*="/cdn-cgi/challenge-platform"][src*="orchestrate"], #turnstile-wrapper, .cf-turnstile, [name="cf-turnstile-response"], iframe[src*="challenges.cloudflare.com"]',
      )
    ) {
      return true;
    }

    // Detect Cloudflare WAF block pages ("Sorry, you have been blocked" / "Access denied" + Cloudflare/Ray ID).
    const bodyText = String(doc.body?.textContent || '').slice(0, 4000);
    if (/sorry,\s*you have been blocked/i.test(bodyText)) return true;
    if (/access denied/i.test(bodyText) && /(?:cloudflare|ray\s*id|cf-ray|error\s*1020)/i.test(bodyText)) {
      return true;
    }
    return false;
  }

  function extractPostsForDocument(doc, url, skipIds = null) {
    const platform = detectPlatformFromUrl(url);
    if (platform === 'instagram') return { platform, items: extractInstagramPosts(doc, url, skipIds) };
    if (platform === 'threads') return { platform, items: extractThreadsPosts(doc, url, skipIds) };
    if (platform === 'x') return { platform, items: extractXPosts(doc, url, skipIds) };
    if (platform === 'facebook') return { platform, items: extractFacebookPosts(doc, url, skipIds) };
    if (platform === 'dcard') return { platform, items: extractDcardPosts(doc, url, skipIds) };
    return { platform: null, items: [] };
  }

  const api = {
    DEFAULT_PUSH_URL,
    SHORT_MEDIA_ROOT_HOSTS,
    detectPlatformFromUrl,
    findOpenDcardPostHeading,
    hasDcardPageContent,
    isCloudflareChallengeDocument,
    extractInstagramPosts,
    extractThreadsPosts,
    extractXPosts,
    extractFacebookPosts,
    extractDcardPosts,
    extractDcardNextDataPosts,
    extractDcardFlightPost,
    readPageFlightBytes,
    extractDcardApiPost,
    extractDcardApiComment,
    extractDcardApiCommentsList,
    extractDcardApiSubComment,
    textContainsUrl,
    appendExternalLinksPreservingBudget,
    extractDcardReferencedPostUrls,
    extractDcardQuotedPostObj,
    formatDcardApiAuthor,
    parseDcardPostHref,
    extractDcardCounts,
    extractPostsForDocument,
    normalizeExtractedItems,
  };

  root.NotesFeedExtractors = api;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : self);
