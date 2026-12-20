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

  function cleanText(raw) {
    return (raw || '')
      .replace(/\r\n|\r/g, '\n')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim()
      .slice(0, MAX_TEXT);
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
    const m = clean.match(/(\d+(?:\.\d+)?)\s*([kKmM萬])?/);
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

  function extractDcardCounts(container) {
    let likeCount;
    let commentCount;
    const directLike = container.getAttribute('data-like-count');
    if (directLike) likeCount = parseCompactCount(directLike);
    const directComment = container.getAttribute('data-comment-count');
    if (directComment) commentCount = parseCompactCount(directComment);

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
      }
      if (likeCount !== undefined && commentCount !== undefined) break;
    }

    if (likeCount === undefined || commentCount === undefined) {
      for (const footerEl of container.querySelectorAll('footer, [data-key="post-footer"], [class*="footer"]')) {
        if (isInsideDcardComment(footerEl, container)) continue;
        const footerText = cleanText(footerEl.textContent || '');
        if (!footerText) continue;
        const likeM = footerText.match(/(?:心情|❤️|♥)\s*(\d+(?:\.\d+)?[kKmM萬]?)/);
        const commM = footerText.match(/(?:留言|💬)\s*(\d+(?:\.\d+)?[kKmM萬]?)/);
        if (likeCount === undefined && likeM) likeCount = parseCompactCount(likeM[1]);
        if (commentCount === undefined && commM) commentCount = parseCompactCount(commM[1]);
        if (likeCount !== undefined && commentCount !== undefined) break;
      }
    }
    return { likeCount, commentCount };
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
    const out = [];
    const seenFloor = new Set();
    const nodes = rootEl.querySelectorAll('[data-floor], [id^="comment-"], [data-key^="comment-"]');
    for (const node of nodes) {
      if (out.length >= 50) break;
      if (!isDcardCommentContainer(node)) continue;
      if (isInsideDcardComment(node.parentElement, rootEl)) continue;

      const headerEl = node.querySelector('header, [data-key="comment-header"]');
      const headerSpaced = spacedElementText(headerEl);
      const floorRaw =
        node.getAttribute('data-floor') ||
        headerSpaced.match(/\bB(\d{1,5})\b/)?.[1] ||
        spacedElementText(node).match(/\bB(\d{1,5})\b/)?.[1] ||
        '';
      const floor = Number(floorRaw);
      if (!Number.isInteger(floor) || floor < 1 || seenFloor.has(floor)) continue;

      const authorEl = node.querySelector('[data-key="comment-author"], header strong, header span, .comment-author');
      const headerText = headerSpaced || spacedElementText(authorEl);
      const author = cleanText(authorEl?.textContent || '').replace(/\s*原PO\s*/g, '').slice(0, 60) || '匿名';
      const isHost =
        node.getAttribute('data-host') === 'true' ||
        !!node.querySelector('[data-host="true"]') ||
        DCARD_HOST_BADGE_RE.test(headerText);
      const bodyEl = node.querySelector('[data-key="comment-content"], p, .comment-content, [dir="auto"]');
      const rawText = cleanText(bodyEl?.textContent || '');
      const commentImgs = collectImages(node, 'img', (img) => !img.closest('header, [data-key="comment-header"]')).slice(0, 2);
      const MAX_DCARD_COMMENT_CHARS = 420;
      const fittedImgs = [];
      let imgBudget = 0;
      for (const u of commentImgs) {
        if (rawText.includes(u)) continue;
        const sep = fittedImgs.length > 0 || rawText ? 1 : 0;
        if (imgBudget + sep + u.length <= MAX_DCARD_COMMENT_CHARS) {
          fittedImgs.push(u);
          imgBudget += sep + u.length;
        }
      }
      const imgSuffix = fittedImgs.join(' ');
      const textBudget = imgSuffix ? Math.max(0, MAX_DCARD_COMMENT_CHARS - imgSuffix.length - 1) : MAX_DCARD_COMMENT_CHARS;
      const trimmedText = rawText.length > textBudget ? rawText.slice(0, textBudget).replace(/\s+https?:\/\/\S*$/i, '').trimEnd() : rawText;
      const content = [trimmedText, imgSuffix].filter(Boolean).join(' ');
      if (!content) continue;

      const likeEl = node.querySelector('[data-like-count], [aria-label*="讚"], [aria-label*="心情"], [aria-label*="like" i]');
      const likeCount = likeEl
        ? (parseCompactCount(likeEl.getAttribute('data-like-count')) ??
            parseCompactCount(likeEl.getAttribute('aria-label')) ??
            parseCompactCount(likeEl.textContent || ''))
        : undefined;
      const createdAt = parseTimeEl(node);

      seenFloor.add(floor);
      out.push({
        floor,
        author,
        content,
        ...(likeCount !== undefined && likeCount > 0 ? { likeCount } : {}),
        ...(isHost ? { isHost: true } : {}),
        ...(createdAt !== undefined ? { createdAt } : {}),
      });
    }
    return out;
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
    return doc.querySelector('main article, article') || doc.body;
  }

  function extractDcardPosts(doc, baseUrl = 'https://www.dcard.tw/', skipIds = null) {
    const items = [];
    const pageForum = extractDcardPageForum(baseUrl);
    const pagePost = parseDcardPostHref(baseUrl, baseUrl);

    // 1. Single Dcard article page (/f/<forum>/p/<postId> or /p/<postId>) — always extracts full body,
    //    inline images in DOM order, fresher counts, and B1/B2 comments (content.js deduplicates by signature).
    if (pagePost) {
      const forum = pagePost.forum || pageForum;
      const externalId = `dcard:${pagePost.postId}`;
      const modalRoot = doc.querySelector('[role="dialog"]');
      const commentScope = modalRoot && modalRoot.querySelector('h1, article') ? modalRoot : doc;
      const comments = extractDcardCommentsFromDoc(commentScope);
      const article = findDcardArticleRoot(doc);
      const title = cleanText(
        article.querySelector('h1')?.textContent || doc.querySelector('h1')?.textContent || '',
      ).slice(0, 240);
      const author =
        cleanText(
          article.querySelector('[data-key="post-author"], header [data-author], header a[href*="/@"], header span')?.textContent || '',
        ).slice(0, 120) || '匿名';
      const forumName = cleanText(
        article.querySelector('[data-key="post-forum"], header a[href^="/f/"]')?.textContent || '',
      ).slice(0, 40);
      const explicitContent = article.querySelector('[data-key="post-content"]');
      const bodyScope = explicitContent || article;
      const bodySelector = explicitContent ? 'p, div, img' : 'p, img';
      const bodyParts = [];
      for (const el of bodyScope.querySelectorAll(bodySelector)) {
        if (isInsideDcardComment(el, article) || el.closest('header, footer, nav')) continue;
        if (el.tagName === 'IMG') {
          const src = resolveImageSrc(el);
          if (isContentImage(el, src) && !bodyParts.includes(src)) bodyParts.push(src);
          continue;
        }
        if (el.closest('button')) continue;
        if (el.querySelector('p, div')) continue;
        const t = cleanText(el.textContent || '');
        if (!t || t === title || t === author) continue;
        if (!bodyParts.includes(t)) bodyParts.push(t);
      }
      const text = cleanText(bodyParts.join('\n\n'));
      const images = collectImages(article, 'img', (img) => !isInsideDcardComment(img, article));
      const { likeCount, commentCount } = extractDcardCounts(article);
      const publishedAt = parseTimeEl(article);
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
          ...(commentCount !== undefined || comments.length > 0
            ? { dcardCommentCount: Math.max(commentCount ?? 0, comments.length) }
            : {}),
          ...(comments.length ? { dcardComments: comments } : {}),
        });
      }
      return normalizeExtractedItems(items);
    }

    // 2. Dcard forum / trending feed list page (/f, /f/<forum>).
    const cards = doc.querySelectorAll('article, [data-key^="post-"]');
    const seenCards = new Set();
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
      const forum = parsed.forum || pageForum;
      const externalId = `dcard:${parsed.postId}`;
      if (skipIds && skipIds.has(externalId)) continue;

      const title = cleanText(
        card.querySelector('h2, h3')?.textContent || postLink.textContent || '',
      ).slice(0, 240);
      const forumName = cleanText(
        card.querySelector('[data-key="post-forum"], a[href^="/f/"]:not([href*="/p/"])')?.textContent || '',
      ).slice(0, 40);
      const authorRaw = cleanText(
        card.querySelector('[data-key="post-author"], header [data-author], header span')?.textContent || '',
      );
      const author = (authorRaw && authorRaw !== forumName ? authorRaw : '匿名').slice(0, 120);

      const excerptParts = [];
      for (const el of card.querySelectorAll('[data-key="post-excerpt"], p, [dir="auto"]')) {
        if (el.closest('h1, h2, h3, header, footer, button')) continue;
        if (el.querySelector('p')) continue;
        const t = cleanText(el.textContent || '');
        if (!t || t === title || t === author || t === forumName) continue;
        if (!excerptParts.includes(t)) {
          excerptParts.push(t);
          if (excerptParts.length >= 3) break;
        }
      }
      const text = cleanText(excerptParts.join('\n\n'));
      const images = collectImages(card, 'img');
      const { likeCount, commentCount } = extractDcardCounts(card);
      const publishedAt = parseTimeEl(card);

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
      });
    }
    return normalizeExtractedItems(items);
  }

  function normalizeExtractedItems(rawItems) {
    const out = [];
    const seen = new Set();
    for (const it of rawItems) {
      if (!it || !it.externalId || seen.has(it.externalId)) continue;
      seen.add(it.externalId);
      const images = Array.isArray(it.images)
        ? [...new Set(it.images.filter((u) => typeof u === 'string' && u.startsWith('https://')))].slice(0, MAX_IMAGES)
        : [];
      const title = cleanText(it.title || '').slice(0, 240);
      const text = cleanText(it.text || '');
      if (!title && !text && !images.length && !it.url) continue;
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
        ...(Array.isArray(it.dcardComments) && it.dcardComments.length ? { dcardComments: it.dcardComments.slice(0, 50) } : {}),
      });
    }
    return out;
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
    detectPlatformFromUrl,
    extractInstagramPosts,
    extractThreadsPosts,
    extractXPosts,
    extractFacebookPosts,
    extractDcardPosts,
    extractPostsForDocument,
    normalizeExtractedItems,
  };

  root.NotesFeedExtractors = api;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : self);
