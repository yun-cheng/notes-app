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

  function normalizeExtractedItems(rawItems) {
    const out = [];
    const seen = new Set();
    for (const it of rawItems) {
      if (!it || !it.externalId || seen.has(it.externalId)) continue;
      seen.add(it.externalId);
      const images = Array.isArray(it.images)
        ? [...new Set(it.images.filter((u) => typeof u === 'string' && u.startsWith('https://')))].slice(0, MAX_IMAGES)
        : [];
      const text = cleanText(it.text || '');
      if (!text && !images.length && !it.url) continue;
      out.push({
        externalId: String(it.externalId).slice(0, 240),
        platform: it.platform,
        ...(it.author ? { author: String(it.author).trim().slice(0, 120) } : {}),
        ...(text ? { text } : {}),
        ...(it.url ? { url: String(it.url).slice(0, 2048) } : {}),
        ...(typeof it.publishedAt === 'number' && Number.isFinite(it.publishedAt) ? { publishedAt: it.publishedAt } : {}),
        ...(images.length ? { images } : {}),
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
    return { platform: null, items: [] };
  }

  const api = {
    DEFAULT_PUSH_URL,
    detectPlatformFromUrl,
    extractInstagramPosts,
    extractThreadsPosts,
    extractXPosts,
    extractFacebookPosts,
    extractPostsForDocument,
    normalizeExtractedItems,
  };

  root.NotesFeedExtractors = api;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : self);
