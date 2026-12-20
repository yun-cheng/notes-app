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

  const DCARD_FORUM_LABELS = {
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
  };
  const DCARD_FORUM_LABEL_SET = new Set(Object.values(DCARD_FORUM_LABELS));

  const DCARD_META_NOISE_RE =
    /^(?:[·•・|｜/／\-–—]+|原PO|追蹤|追蹤中|已追蹤|分享|收藏|已收藏|留言|回應|檢舉|更多|置頂|熱門|最新|官方|剛剛|昨天|前天|\d+\s*(?:秒|分鐘|小時|天|週|個月|年)前|\d{1,2}月\d{1,2}日(?:\s*\d{1,2}:\d{2})?|(?:20\d{2}[/-])?\d{1,2}[/-]\d{1,2}(?:\s+\d{1,2}:\d{2})?|\d{1,2}:\d{2}(?:\s*[AP]M)?|B\d{1,5}|\d+(?:\.\d+)?[kKmM萬]?)$/i;

  function cleanDcardIdentityPart(raw) {
    return String(raw || '')
      .replace(/\s+/g, ' ')
      .replace(/\s*原PO\s*/g, ' ')
      .trim();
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

  function collectDcardApiMediaUrls(mediaMeta, media) {
    const out = [];
    const seen = new Set();
    const pushUrl = (raw) => {
      if (typeof raw !== 'string') return;
      const u = raw.trim();
      if (!u.startsWith('https://') || seen.has(u)) return;
      if (/\.(?:mp4|m3u8|webm)(?:[?#]|$)/i.test(u)) return;
      seen.add(u);
      out.push(u);
    };
    if (Array.isArray(mediaMeta)) {
      for (const m of mediaMeta) {
        if (!m || typeof m !== 'object') continue;
        const type = String(m.type || '').toLowerCase();
        if (type.includes('video') || type.includes('thumbnail')) continue;
        pushUrl(m.url || m.normalizedUrl);
        if (out.length >= MAX_IMAGES) break;
      }
    }
    if (out.length < MAX_IMAGES && Array.isArray(media)) {
      for (const m of media) {
        if (!m || typeof m !== 'object') continue;
        pushUrl(m.url);
        if (out.length >= MAX_IMAGES) break;
      }
    }
    return out.slice(0, MAX_IMAGES);
  }

  function extractDcardApiComment(raw) {
    if (!raw || typeof raw !== 'object') return null;
    if (raw.hidden === true || raw.hiddenByAuthor === true) return null;
    const floor = Number(raw.floor);
    if (!Number.isInteger(floor) || floor < 1) return null;
    const author = formatDcardApiAuthor(raw).slice(0, 60) || '匿名';
    const rawText = cleanText(typeof raw.content === 'string' ? raw.content : '');
    const commentImgs = collectDcardApiMediaUrls(raw.mediaMeta, raw.media).slice(0, 2);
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
    const trimmedText =
      rawText.length > textBudget ? rawText.slice(0, textBudget).replace(/\s+https?:\/\/\S*$/i, '').trimEnd() : rawText;
    const content = [trimmedText, imgSuffix].filter(Boolean).join(' ');
    if (!content) return null;
    const likeCount = typeof raw.likeCount === 'number' && Number.isFinite(raw.likeCount) && raw.likeCount > 0 ? Math.round(raw.likeCount) : undefined;
    const createdAtMs = typeof raw.createdAt === 'string' ? Date.parse(raw.createdAt) : typeof raw.createdAt === 'number' ? raw.createdAt : NaN;
    const createdAt = Number.isFinite(createdAtMs) && createdAtMs > 0 ? Math.round(createdAtMs) : undefined;
    return {
      floor,
      author,
      content,
      ...(likeCount !== undefined ? { likeCount } : {}),
      ...(raw.host === true ? { isHost: true } : {}),
      ...(createdAt !== undefined ? { createdAt } : {}),
    };
  }

  /** Converts a Dcard API v2 post JSON object (plus optional comments JSON array) into a normalized push item. */
  function extractDcardApiPost(postJson, commentsJson = null, fallbackForum = '') {
    if (!postJson || typeof postJson !== 'object') return null;
    if (postJson.hidden === true) return null;
    const idRaw = String(postJson.id ?? '').trim();
    if (!/^\d{6,15}$/.test(idRaw)) return null;
    const forum = String(postJson.forumAlias || fallbackForum || '').trim().toLowerCase();
    const forumName = cleanText(String(postJson.forumName || '')).slice(0, 40);
    const title = cleanText(String(postJson.title || '')).slice(0, 240);
    const text = cleanText(typeof postJson.content === 'string' && postJson.content.trim() ? postJson.content : String(postJson.excerpt || ''));
    const author = formatDcardApiAuthor(postJson);
    const url = forum ? `https://www.dcard.tw/f/${forum}/p/${idRaw}` : `https://www.dcard.tw/p/${idRaw}`;
    const createdAtMs = typeof postJson.createdAt === 'string' ? Date.parse(postJson.createdAt) : typeof postJson.createdAt === 'number' ? postJson.createdAt : NaN;
    const publishedAt = Number.isFinite(createdAtMs) && createdAtMs > 0 ? Math.round(createdAtMs) : undefined;
    const images = collectDcardApiMediaUrls(postJson.mediaMeta, postJson.media);
    const likeCount = typeof postJson.likeCount === 'number' && Number.isFinite(postJson.likeCount) ? Math.max(0, Math.round(postJson.likeCount)) : undefined;
    const collectionCount =
      typeof postJson.collectionCount === 'number' && Number.isFinite(postJson.collectionCount)
        ? Math.max(0, Math.round(postJson.collectionCount))
        : undefined;
    const comments = Array.isArray(commentsJson)
      ? commentsJson.map(extractDcardApiComment).filter(Boolean).slice(0, 50)
      : [];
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
        ...(comments.length ? { dcardComments: comments } : {}),
      },
    ]);
    return normalized[0] || null;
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
      (it.dcardCollectionCount !== undefined ? 2 : 0) +
      (it.dcardComments?.length ? 3 : 0) +
      Math.min(4, Math.floor((it.text || '').length / 80));
    const foundById = new Map();
    const stack = [{ node: parsed, depth: 0 }];
    let visited = 0;
    const normFallback = fallbackForum ? fallbackForum.toLowerCase() : '';
    while (stack.length && visited < 2000 && foundById.size < MAX_ITEMS_PER_SCAN * 2) {
      const { node, depth } = stack.pop();
      if (!node || typeof node !== 'object' || depth > 14) continue;
      visited++;
      if (Array.isArray(node)) {
        for (let i = node.length - 1; i >= 0; i--) {
          if (node[i] && typeof node[i] === 'object') stack.push({ node: node[i], depth: depth + 1 });
        }
        continue;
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
        const item = extractDcardApiPost(node, Array.isArray(node.comments) ? node.comments : null, fallbackForum);
        if (item) {
          const prev = foundById.get(idStr);
          if (!prev || scoreNextItem(item) > scoreNextItem(prev)) {
            foundById.set(idStr, item);
          }
        }
        continue;
      }
      for (const val of Object.values(node)) {
        if (val && typeof val === 'object') stack.push({ node: val, depth: depth + 1 });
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

    // Custom nickname (卡稱) link scoped strictly to header / top metadata roots so body `/@mention` links never hijack author.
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
        if (isInsideDcardComment(el, scope) || el.closest('button, time')) continue;
        const href = el.tagName === 'A' ? el.getAttribute('href') || '' : '';
        if (href && /^\/f\/[a-z0-9_]+\/?$/i.test(href)) continue;
        const raw = cleanDcardIdentityPart(el.textContent || '');
        if (!raw || raw.length > 60) continue;
        // Split inline "科技業 · 國立臺灣大學 · 3小時前" strings if combined in a single leaf node.
        const tokens = raw.split(/\s*[·•・]\s*/).map((s) => s.trim()).filter(Boolean);
        for (const tok of tokens) {
          if (!tok || tok === forumName || tok === title) continue;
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
        const likeM = footerText.match(/(?:心情|❤️|♥)\s*(\d+(?:\.\d+)?[kKmM萬]?)/);
        const commM = footerText.match(/(?:留言|💬)\s*(\d+(?:\.\d+)?[kKmM萬]?)/);
        const collM = footerText.match(/(?:收藏|🔖)\s*(\d+(?:\.\d+)?[kKmM萬]?)/);
        if (likeCount === undefined && likeM) likeCount = parseCompactCount(likeM[1]);
        if (commentCount === undefined && commM) commentCount = parseCompactCount(commM[1]);
        if (collectionCount === undefined && collM) collectionCount = parseCompactCount(collM[1]);
        if (likeCount !== undefined && commentCount !== undefined && collectionCount !== undefined) break;
      }
    }

    // Real Dcard styled-components fallback: unwrap single-child wrappers before inspecting the bottom action bar,
    // which renders [icon + number] triplets in order: likes (心情), comments (留言), saved (收藏).
    if (likeCount === undefined && commentCount === undefined && collectionCount === undefined) {
      let unwrapped = container;
      for (let depth = 0; depth < 6 && unwrapped.children.length === 1 && !unwrapped.querySelector('footer'); depth++) {
        unwrapped = unwrapped.firstElementChild;
      }
      const bottomBar = container.querySelector('footer') || unwrapped.lastElementChild;
      if (bottomBar && bottomBar !== unwrapped && !isInsideDcardComment(bottomBar, container) && bottomBar.querySelector('svg')) {
        const statNums = [];
        for (const el of bottomBar.querySelectorAll('span, div, button')) {
          if (el.querySelector('span, div, button')) continue;
          const t = (el.textContent || '').trim();
          if (/^\d+(?:\.\d+)?[kKmM萬]?$/.test(t)) {
            const n = parseCompactCount(t);
            if (n !== undefined) statNums.push(n);
            if (statNums.length >= 3) break;
          }
        }
        if (statNums.length >= 2) {
          likeCount = statNums[0];
          commentCount = statNums[1];
          if (statNums.length >= 3) collectionCount = statNums[2];
        }
      }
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

      const explicitAuthorEl = node.querySelector('[data-key="comment-author"], .comment-author, a[href*="/@"]');
      const headerText = headerSpaced || spacedElementText(explicitAuthorEl);
      let author = cleanDcardIdentityPart(explicitAuthorEl?.textContent || '').slice(0, 60);
      if (!author || DCARD_META_NOISE_RE.test(author)) {
        author = '';
        const authorScope = headerEl || node;
        for (const el of authorScope.querySelectorAll('strong, span, a, div')) {
          if (el.children.length > 0) continue;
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
      const title = cleanText(
        article.querySelector('h1')?.textContent || doc.querySelector('h1')?.textContent || hydrated?.title || '',
      ).slice(0, 240);
      const forumName = cleanText(
        article.querySelector('[data-key="post-forum"], header a[href^="/f/"], a[href^="/f/"]:not([href*="/p/"])')?.textContent ||
          hydrated?.dcardForumName ||
          (forum ? DCARD_FORUM_LABELS[forum] || '' : ''),
      ).slice(0, 40);
      const domAuthor = extractDcardAuthorFromContainer(article, forumName, title, article);
      const author = domAuthor !== '匿名' ? domAuthor : hydrated?.author || domAuthor;
      const explicitContent = article.querySelector('[data-key="post-content"]');
      const bodyScope = explicitContent || article;
      const articleHeading = article.querySelector('h1');
      const isBeforeHeading = (el) => {
        if (!articleHeading || explicitContent || typeof articleHeading.compareDocumentPosition !== 'function') return false;
        try {
          // Node.DOCUMENT_POSITION_PRECEDING === 2: `el` appears before `<h1>` in document order (header/author metadata).
          return Boolean(articleHeading.compareDocumentPosition(el) & 2);
        } catch {
          return false;
        }
      };
      const collectArticleBody = (selector) => {
        const parts = [];
        const emittedNodes = new Set();
        let proseLength = 0;
        const hasEmittedAncestor = (node) => {
          for (let p = node.parentElement; p && p !== bodyScope; p = p.parentElement) {
            if (emittedNodes.has(p)) return true;
          }
          return false;
        };
        for (const el of bodyScope.querySelectorAll(selector)) {
          if (
            isInsideDcardComment(el, article) ||
            el.closest(
              'header, footer, nav, aside, form, h1, h2, h3, time, [role="navigation"], [role="complementary"], [role="toolbar"], [role="menu"], [aria-hidden="true"], a[href*="/p/"]',
            ) ||
            isBeforeHeading(el)
          ) {
            continue;
          }
          if (el.tagName === 'IMG') {
            const src = resolveImageSrc(el);
            if (isContentImage(el, src) && !parts.includes(src)) parts.push(src);
            continue;
          }
          if (el.closest('button, [role="button"]')) continue;
          if (hasEmittedAncestor(el)) continue;
          if (el.querySelector('p, div, li, blockquote, article, section, ul, ol, img')) continue;
          const t = cleanText(el.textContent || '');
          if (!t || t === title || t === author || t === forumName || DCARD_META_NOISE_RE.test(t)) continue;
          emittedNodes.add(el);
          if (!parts.includes(t)) {
            parts.push(t);
            proseLength += t.length;
          }
        }
        return { text: cleanText(parts.join('\n\n')), proseLength };
      };
      let extractedBody = collectArticleBody(explicitContent ? 'p, div, img' : 'p, img');
      // Real Dcard article pages sometimes render paragraphs purely inside styled <div>/<span> blocks with zero <p> tags
      // (even when the post has inline <img> photos). Never run broad extraction across the entire `doc.body`.
      if (!explicitContent && extractedBody.proseLength === 0 && bodyScope !== doc.body) {
        const broad = collectArticleBody('div, span, li, blockquote, img');
        if (broad.proseLength > 0) extractedBody = broad;
      }
      const hydratedText = hydrated?.text || '';
      const text =
        extractedBody.proseLength === 0 && hydratedText
          ? hydratedText
          : extractedBody.proseLength >= hydratedText.length
            ? extractedBody.text
            : hydratedText;
      const domImages = collectImages(article, 'img', (img) => !isInsideDcardComment(img, article));
      const images = domImages.length ? domImages : hydrated?.images || [];
      const counts = extractDcardCounts(article);
      const likeCount = counts.likeCount ?? hydrated?.dcardLikeCount;
      const commentCount = counts.commentCount ?? hydrated?.dcardCommentCount;
      const collectionCount = counts.collectionCount ?? hydrated?.dcardCollectionCount;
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
      const author = domAuthor !== '匿名' ? domAuthor : hydrated?.author || domAuthor;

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
      const domText = cleanText(excerptParts.join('\n\n'));
      const text = domText || hydrated?.text || '';
      const domImages = collectImages(card, 'img');
      const images = domImages.length ? domImages : hydrated?.images || [];
      const counts = extractDcardCounts(card);
      const likeCount = counts.likeCount ?? hydrated?.dcardLikeCount;
      const commentCount = counts.commentCount ?? hydrated?.dcardCommentCount;
      const collectionCount = counts.collectionCount ?? hydrated?.dcardCollectionCount;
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
        ...(typeof it.dcardCollectionCount === 'number' && Number.isFinite(it.dcardCollectionCount)
          ? { dcardCollectionCount: Math.max(0, Math.round(it.dcardCollectionCount)) }
          : {}),
        ...(Array.isArray(it.dcardComments) && it.dcardComments.length ? { dcardComments: it.dcardComments.slice(0, 50) } : {}),
      });
    }
    return out;
  }

  const CF_CHALLENGE_TITLE_RE =
    /^\s*(?:just a moment|attention required|one more step|請稍候|请稍候|確認您是人類|确认您是人类|正在驗證|正在验证|安全性驗證|安全验证)/i;
  const DCARD_PAGE_TITLE_SUFFIX_RE = /(?:[-|｜]\s*Dcard)\s*$/i;

  function hasDcardPageContent(doc) {
    if (!doc) return false;
    if (doc.getElementById?.('__NEXT_DATA__') || doc.querySelector?.('script#__NEXT_DATA__')) return true;
    if (doc.querySelector?.('article, [data-key^="post-"], a[href*="/p/"]')) return true;
    return false;
  }

  /**
   * Detects ONLY genuine full-page Cloudflare challenge interstitials — never passive
   * Bot Management JS detection scripts (`/cdn-cgi/challenge-platform/.../jsd/main.js`)
   * or embedded Turnstile widgets inside an already-loaded Dcard page.
   */
  function isCloudflareChallengeDocument(doc) {
    if (!doc) return false;
    // Unambiguous full-page Cloudflare interstitial containers always win immediately.
    if (
      doc.querySelector?.(
        '#challenge-running, #challenge-stage, #cf-challenge-running, #cf-wrapper, form#challenge-form, #challenge-error-text, .cf-browser-verification',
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
    detectPlatformFromUrl,
    hasDcardPageContent,
    isCloudflareChallengeDocument,
    extractInstagramPosts,
    extractThreadsPosts,
    extractXPosts,
    extractFacebookPosts,
    extractDcardPosts,
    extractDcardNextDataPosts,
    extractDcardApiPost,
    extractDcardApiComment,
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
