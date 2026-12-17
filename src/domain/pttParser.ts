import { cleanHttpUrl, decodeEntities } from './feedParser';

/**
 * Pure Taiwan PTT (`www.ptt.cc`) URL helpers, board index parser, and article/comment parser.
 * Works zero-login against `www.ptt.cc/bbs/<Board>/...` (with `Cookie: over18=1` sent by the server)
 * and uses the same structured data model as a future real-time BBS WebSocket (`PyPtt`) bridge.
 */

export type PttCommentTag = '推' | '噓' | '→';

export interface PttComment {
  tag: PttCommentTag;
  userId: string;
  content: string;
  time: string;
}

export interface PttBoardPreset {
  board: string;
  label: string;
  category: string;
}

export const PTT_BOARD_PRESETS: readonly PttBoardPreset[] = [
  { board: 'Gossiping', label: '八卦', category: '熱門' },
  { board: 'Stock', label: '股板', category: '理財' },
  { board: 'Soft_Job', label: '軟體工作', category: '科技' },
  { board: 'Tech_Job', label: '科技業', category: '科技' },
  { board: 'C_Chat', label: '西洽 ACG', category: '娛樂' },
  { board: 'Lifeismoney', label: '省錢', category: '生活' },
  { board: 'MobileComm', label: '手機通訊', category: '科技' },
  { board: 'NBA', label: 'NBA', category: '運動' },
  { board: 'Baseball', label: '棒球', category: '運動' },
  { board: 'Beauty', label: '表特', category: '熱門' },
  { board: 'Japan_Travel', label: '日旅', category: '旅遊' },
  { board: 'home-sale', label: '房板', category: '理財' },
];

export const PTT_MIN_PUSH_OPTIONS = [
  { value: 0, label: 'All posts' },
  { value: 10, label: '≥ 10 推' },
  { value: 30, label: '≥ 30 推' },
  { value: 50, label: '≥ 50 推' },
  { value: 100, label: '爆 (100+ 推)' },
] as const;

const BOARD_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,39}$/;
const PTT_ARTICLE_PATH_RE = /^\/bbs\/([A-Za-z0-9][A-Za-z0-9_.-]{0,39})\/([MG]\.(\d{9,12})\.A\.[A-Za-z0-9]{1,8})\.html$/;
const PTT_BOARD_PATH_RE = /^\/bbs\/([A-Za-z0-9][A-Za-z0-9_.-]{0,39})(?:\/(?:index\d*\.html)?)?$/;
const PTT_ATOM_PATH_RE = /^\/atom\/([A-Za-z0-9][A-Za-z0-9_.-]{0,39})\.xml$/;
const ANNOUNCEMENT_TITLE_RE = /^(?:Re:\s*|Fw:\s*)*\[(?:公告|版務)\]/i;
const IMAGE_URL_RE = /^https:\/\/[^\s<>"']+\.(?:jpe?g|png|webp|gif|avif)(?:[?#][^\s<>"']*)?$/i;
const IMGUR_PAGE_RE = /^https?:\/\/(?:m\.)?imgur\.com\/([A-Za-z0-9]{5,12})(?:[?#].*)?$/i;

export interface ParsedPttBoardUrl {
  board: string;
  fetchUrl: string;
  canonicalUrl: string;
  minPush: number;
  skipAnnouncements: boolean;
}

export interface ParsedPttArticleUrl {
  board: string;
  articleId: string;
  publishedAtMs: number | null;
  canonicalUrl: string;
}

export interface PttBoardIndexEntry {
  board: string;
  articleId: string;
  externalId: string;
  url: string;
  title: string;
  author: string;
  date: string;
  pushLabel: string;
  pushScore: number;
  mark: string;
  isSticky: boolean;
  isAnnouncement: boolean;
  publishedAt: number;
}

export interface ParsedPttBoardIndex {
  board: string;
  entries: PttBoardIndexEntry[];
  prevPageUrl: string | null;
}

export interface ParsedPttArticle {
  board: string;
  articleId: string;
  url: string;
  author: string;
  authorId: string;
  title: string;
  publishedAt: number;
  markdown: string;
  images: string[];
  comments: PttComment[];
  pushCount: number;
  booCount: number;
  arrowCount: number;
  netScore: number;
  pushLabel: string;
  pollUrl: string | null;
}

/** Decodes common HTML entities found in `www.ptt.cc` pages (single-pass, rejects NUL). */
export function decodePttEntities(raw: string): string {
  return decodeEntities(raw).replace(/\u0000/g, '');
}

/** Strips `<div class="richcontent">...</div>` blocks in linear time using balanced `<div>` nesting depth. */
function stripRichContentDivs(html: string): string {
  const openMarkerRe = /<div\b[^>]*class="[^"]*\brichcontent\b[^"]*"[^>]*>/gi;
  const tagRe = /<\/?div\b[^>]*>/gi;
  let out = '';
  let cursor = 0;
  while (cursor < html.length) {
    openMarkerRe.lastIndex = cursor;
    const startMatch = openMarkerRe.exec(html);
    if (!startMatch) {
      out += html.slice(cursor);
      break;
    }
    out += html.slice(cursor, startMatch.index);
    let depth = 1;
    tagRe.lastIndex = startMatch.index + startMatch[0].length;
    let endPos = html.length;
    let tagMatch: RegExpExecArray | null;
    while ((tagMatch = tagRe.exec(html)) !== null) {
      if (tagMatch[0].startsWith('</')) {
        depth--;
        if (depth === 0) {
          endPos = tagMatch.index + tagMatch[0].length;
          break;
        }
      } else {
        depth++;
      }
    }
    cursor = endPos;
  }
  return out;
}

function stripTags(html: string): string {
  return decodePttEntities(html.replace(/<[^>]+>/g, ''));
}

/** Validates and extracts a PTT board name from either a bare name (`Stock`) or a `ptt.cc` URL. */
export function normalizePttBoardName(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (BOARD_NAME_RE.test(trimmed)) return trimmed;
  try {
    const u = new URL(trimmed.startsWith('http') ? trimmed : `https://${trimmed}`);
    const host = u.hostname.toLowerCase();
    if (host !== 'www.ptt.cc' && host !== 'ptt.cc') return null;
    const mBoard = u.pathname.match(PTT_BOARD_PATH_RE);
    if (mBoard) return mBoard[1];
    const mArt = u.pathname.match(PTT_ARTICLE_PATH_RE);
    if (mArt) return mArt[1];
    const mAtom = u.pathname.match(PTT_ATOM_PATH_RE);
    if (mAtom) return mAtom[1];
  } catch {
    return null;
  }
  return null;
}

/** Builds a canonical PTT board feed URL storing optional filter params in the URL hash (never sent to `ptt.cc`). */
export function buildPttBoardUrl(
  boardRaw: string,
  opts: { minPush?: number; skipAnnouncements?: boolean } = {},
): string | null {
  const board = normalizePttBoardName(boardRaw);
  if (!board) return null;
  const base = `https://www.ptt.cc/bbs/${board}/index.html`;
  const params = new URLSearchParams();
  const minPush = typeof opts.minPush === 'number' && Number.isFinite(opts.minPush) ? Math.max(0, Math.min(100, Math.round(opts.minPush))) : 0;
  if (minPush > 0) params.set('minPush', String(minPush));
  if (opts.skipAnnouncements === false) params.set('skipAnn', '0');
  const frag = params.toString();
  return frag ? `${base}#${frag}` : base;
}

/** Parses a `www.ptt.cc` board URL (with optional `#minPush=30&skipAnn=0` filter config). */
export function parsePttBoardUrl(rawUrl: string): ParsedPttBoardUrl | null {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    return null;
  }
  const host = u.hostname.toLowerCase();
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  if (host !== 'www.ptt.cc' && host !== 'ptt.cc') return null;
  const match = u.pathname.match(PTT_BOARD_PATH_RE);
  if (!match) return null;
  const board = match[1];
  const hash = u.hash.startsWith('#') ? u.hash.slice(1) : u.hash;
  const params = new URLSearchParams(hash);
  const rawMin = Number(params.get('minPush') ?? '0');
  const minPush = Number.isFinite(rawMin) ? Math.max(0, Math.min(100, Math.round(rawMin))) : 0;
  const skipAnnouncements = params.get('skipAnn') !== '0';
  const fetchUrl = `https://www.ptt.cc/bbs/${board}/index.html`;
  const canonicalUrl = buildPttBoardUrl(board, { minPush, skipAnnouncements })!;
  return { board, fetchUrl, canonicalUrl, minPush, skipAnnouncements };
}

/** Strictly validates a `www.ptt.cc` article permalink (`https://www.ptt.cc/bbs/<Board>/M.<ts>.A.<hex>.html`). */
export function parsePttArticleUrl(rawUrl: string): ParsedPttArticleUrl | null {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    return null;
  }
  const host = u.hostname.toLowerCase();
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  if (host !== 'www.ptt.cc' && host !== 'ptt.cc') return null;
  const match = u.pathname.match(PTT_ARTICLE_PATH_RE);
  if (!match) return null;
  const [, board, articleId, secStr] = match;
  const sec = Number(secStr);
  const publishedAtMs = Number.isFinite(sec) && sec > 700_000_000 ? sec * 1000 : null;
  return {
    board,
    articleId,
    publishedAtMs,
    canonicalUrl: `https://www.ptt.cc/bbs/${board}/${articleId}.html`,
  };
}

/** Parses PTT's push count badge (`爆`, `1..99`, `X1..X9`, `XX`, or empty) into a sortable numeric score. */
export function parsePttPushCount(raw: string): { label: string; score: number } {
  const s = raw.trim();
  if (!s) return { label: '', score: 0 };
  if (s === '爆') return { label: '爆', score: 100 };
  if (s === 'XX') return { label: 'XX', score: -100 };
  const xMatch = s.match(/^X([1-9])$/i);
  if (xMatch) return { label: `X${xMatch[1]}`, score: -Number(xMatch[1]) * 10 };
  if (/^\d{1,3}$/.test(s)) {
    const n = Number(s);
    return { label: n >= 100 ? '爆' : String(n), score: Math.min(100, n) };
  }
  return { label: s.slice(0, 6), score: 0 };
}

/** Formats numeric net push score (`pushCount - booCount`) into PTT's standard badge (`爆`, `43`, `X2`, or `''`). */
export function formatPttPushLabel(netScore: number): string {
  if (netScore >= 100) return '爆';
  if (netScore > 0) return String(netScore);
  if (netScore <= -100) return 'XX';
  if (netScore <= -10) return `X${Math.min(9, Math.floor(Math.abs(netScore) / 10))}`;
  return '';
}

/** Extracts bare PTT user ID from `askaleroux (Falcon)` -> `askaleroux`. */
export function extractPttAuthorId(author: string | undefined | null): string {
  if (!author) return '';
  const m = author.trim().match(/^([A-Za-z0-9_]+)/);
  return m ? m[1] : author.trim();
}

const PREV_PAGE_PATH_RE = /^\/bbs\/([A-Za-z0-9][A-Za-z0-9_.-]{0,39})\/index(\d{1,7})\.html$/;
const MAX_BOARD_INDEX_ENTRIES = 80;

/** Parses a PTT board index page (`https://www.ptt.cc/bbs/<Board>/index.html`). */
export function parsePttBoardIndex(html: string, board: string, now = Date.now()): ParsedPttBoardIndex {
  const entries: PttBoardIndexEntry[] = [];
  const seenByExtId = new Map<string, number>();

  let prevPageUrl: string | null = null;
  const prevMatch = html.match(/<a[^>]+href="([^"]+)"[^>]*>[^<]*上頁/i);
  if (prevMatch) {
    const rawPath = decodePttEntities(prevMatch[1]).trim();
    const pathMatch = rawPath.match(PREV_PAGE_PATH_RE);
    if (pathMatch && pathMatch[1].toLowerCase() === board.toLowerCase()) {
      prevPageUrl = `https://www.ptt.cc/bbs/${pathMatch[1]}/index${pathMatch[2]}.html`;
    }
  }

  const sepIdx = html.indexOf('class="r-list-sep"');
  const normalPart = sepIdx >= 0 ? html.slice(0, sepIdx) : html;
  const stickyPart = sepIdx >= 0 ? html.slice(sepIdx) : '';

  const parseSegment = (segment: string, isSticky: boolean) => {
    const parts = segment.split(/<div class="r-ent">/i);
    for (let i = 1; i < parts.length; i++) {
      const block = parts[i];
      const titleDivMatch = block.match(/<div class="title">([\s\S]*?)<\/div>/i);
      if (!titleDivMatch) continue;
      const linkMatch = titleDivMatch[1].match(/<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i);
      if (!linkMatch) continue; // Deleted article: `(本文已被刪除)`
      const rawHref = decodePttEntities(linkMatch[1].trim());
      const fullUrl = rawHref.startsWith('http') ? rawHref : `https://www.ptt.cc${rawHref}`;
      const parsedUrl = parsePttArticleUrl(fullUrl);
      if (!parsedUrl) continue;

      const title = stripTags(linkMatch[2]).replace(/\s+/g, ' ').trim().slice(0, 240);
      if (!title) continue;

      const externalId = `ptt:${parsedUrl.board}:${parsedUrl.articleId}`;
      const existingIdx = seenByExtId.get(externalId);
      if (existingIdx !== undefined) {
        if (isSticky && !entries[existingIdx].isSticky) {
          entries[existingIdx] = { ...entries[existingIdx], isSticky: true, isAnnouncement: true };
        }
        continue;
      }
      if (entries.length >= MAX_BOARD_INDEX_ENTRIES) continue;

      const nrecMatch = block.match(/<div class="nrec">([\s\S]*?)<\/div>/i);
      const push = parsePttPushCount(nrecMatch ? stripTags(nrecMatch[1]) : '');
      const authorMatch = block.match(/<div class="author">([\s\S]*?)<\/div>/i);
      const author = authorMatch ? stripTags(authorMatch[1]).trim().slice(0, 80) : '';
      const dateMatch = block.match(/<div class="date">([\s\S]*?)<\/div>/i);
      const date = dateMatch ? stripTags(dateMatch[1]).trim() : '';
      const markMatch = block.match(/<div class="mark">([\s\S]*?)<\/div>/i);
      const mark = markMatch ? stripTags(markMatch[1]).trim() : '';

      seenByExtId.set(externalId, entries.length);
      entries.push({
        board: parsedUrl.board,
        articleId: parsedUrl.articleId,
        externalId,
        url: parsedUrl.canonicalUrl,
        title,
        author: author === '-' ? '' : author,
        date,
        pushLabel: push.label,
        pushScore: push.score,
        mark,
        isSticky,
        isAnnouncement: isSticky || ANNOUNCEMENT_TITLE_RE.test(title),
        publishedAt: parsedUrl.publishedAtMs ?? now,
      });
    }
  };

  parseSegment(normalPart, false);
  if (stickyPart) parseSegment(stickyPart, true);

  return { board, entries, prevPageUrl };
}

function normalizePttImageUrl(raw: string): string | null {
  const trimmed = raw.trim();
  const imgur = trimmed.match(IMGUR_PAGE_RE);
  const candidate = imgur ? `https://i.imgur.com/${imgur[1]}.jpg` : IMAGE_URL_RE.test(trimmed) ? trimmed : null;
  if (!candidate) return null;
  const cleaned = cleanHttpUrl(candidate);
  if (!cleaned || !cleaned.startsWith('https://')) return null;
  return cleaned;
}

/** Parses an individual PTT article HTML page into full Markdown body, images, and structured 推/噓/→ comments. */
export function parsePttArticleHtml(html: string, articleUrl: string, now = Date.now()): ParsedPttArticle | null {
  const parsedUrl = parsePttArticleUrl(articleUrl);
  if (!parsedUrl) return null;

  const mainStart = html.indexOf('id="main-content"');
  if (mainStart < 0) return null;
  const openEnd = html.indexOf('>', mainStart);
  if (openEnd < 0) return null;
  let main = html.slice(openEnd + 1);
  const pollMarkerIdx = main.indexOf('id="article-polling"');
  const pollTagStart = pollMarkerIdx >= 0 ? main.lastIndexOf('<', pollMarkerIdx) : -1;
  const footerNavIdx = main.indexOf('<div id="navigation-container"');
  const endCut =
    pollTagStart >= 0
      ? pollTagStart
      : pollMarkerIdx >= 0
        ? pollMarkerIdx
        : footerNavIdx >= 0
          ? footerNavIdx
          : main.lastIndexOf('</div>');
  const pollSlice = pollMarkerIdx >= 0 ? main.slice(pollMarkerIdx, pollMarkerIdx + 600) : '';
  if (endCut >= 0) main = main.slice(0, endCut);

  const pollMatch = pollSlice.match(/data-pollurl="([^"]+)"/i);
  const rawPollUrl = pollMatch ? decodePttEntities(pollMatch[1]).trim() : null;
  const pollUrl = rawPollUrl && rawPollUrl.startsWith('/poll/') ? rawPollUrl : null;

  // 1. Extract article header metadata (`作者`, `看板`, `標題`, `時間`).
  let author = '';
  let board = parsedUrl.board;
  let title = '';
  let publishedAt = parsedUrl.publishedAtMs ?? now;

  const metaRe =
    /<div class="article-metaline(?:-right)?">\s*<span class="article-meta-tag">([\s\S]*?)<\/span>\s*<span class="article-meta-value">([\s\S]*?)<\/span>\s*<\/div>/gi;
  let m: RegExpExecArray | null;
  while ((m = metaRe.exec(main)) !== null) {
    const tag = stripTags(m[1]).trim();
    const val = stripTags(m[2]).replace(/\s+/g, ' ').trim();
    if (tag === '作者') author = val;
    else if (tag === '看板' && BOARD_NAME_RE.test(val)) board = val;
    else if (tag === '標題') title = val.slice(0, 240);
    else if (tag === '時間') {
      // PTT header timestamps are Taiwan time (`Asia/Taipei`, UTC+8) without an explicit offset.
      const parsedDate = Date.parse(`${val} GMT+0800`);
      if (Number.isFinite(parsedDate) && parsedDate > 700_000_000_000) publishedAt = parsedDate;
    }
  }

  // 2. Parse all `<div class="push">` comments in linear time (each bounded to its own `</div>` so notices like
  //    `檔案過大！部分文章無法顯示` or 1 MB-truncated HTML cannot corrupt adjacent comments or trigger backtracking).
  const comments: PttComment[] = [];
  let pushCount = 0;
  let booCount = 0;
  let arrowCount = 0;

  const pushBlocks = main.split(/<div class="push">/i);
  for (let i = 1; i < pushBlocks.length; i++) {
    const closeIdx = pushBlocks[i].indexOf('</div>');
    const chunk = closeIdx >= 0 ? pushBlocks[i].slice(0, closeIdx) : pushBlocks[i].slice(0, 2_048);
    const userMatch = chunk.match(/<span[^>]*class="[^"]*push-userid[^"]*"[^>]*>([\s\S]*?)<\/span>/i);
    if (!userMatch) continue;
    const userId = stripTags(userMatch[1]).trim();
    if (!userId) continue;
    const tagMatch = chunk.match(/<span[^>]*class="[^"]*push-tag[^"]*"[^>]*>([\s\S]*?)<\/span>/i);
    const contentMatch = chunk.match(/<span[^>]*class="[^"]*push-content[^"]*"[^>]*>([\s\S]*?)<\/span>/i);
    const timeMatch = chunk.match(/<span[^>]*class="[^"]*push-ipdatetime[^"]*"[^>]*>([\s\S]*?)<\/span>/i);
    const rawTag = tagMatch ? stripTags(tagMatch[1]).trim() : '';
    const tag: PttCommentTag = rawTag === '推' ? '推' : rawTag === '噓' ? '噓' : '→';
    const rawContent = contentMatch ? stripTags(contentMatch[1]).replace(/^\s*:\s?/, '').trim() : '';
    const time = timeMatch ? stripTags(timeMatch[1]).replace(/\s+/g, ' ').trim() : '';
    if (tag === '推') pushCount++;
    else if (tag === '噓') booCount++;
    else arrowCount++;
    comments.push({ tag, userId, content: rawContent, time });
  }

  // 3. Extract clean article body before `--\n※ 發信站` and before the first `<div class="push">`.
  let bodyHtml = stripRichContentDivs(
    main
      .replace(metaRe, '')
      .replace(/<div class="push">[\s\S]*/i, '')
      .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, ''),
  );

  // Strip PTT origin signature footer (`--\n※ 發信站: 批踢踢實業坊(ptt.cc)...`, including colored lines ending with `</span>`).
  const originIdx = bodyHtml.search(/(?:^|\n|<\/span>)--\s*(?:<\/span>)?\s*\n\s*(?:<span[^>]*>)?※ 發信站:/);
  if (originIdx >= 0) {
    const cutAt = bodyHtml.slice(originIdx).startsWith('</span>') ? originIdx + 7 : originIdx;
    bodyHtml = bodyHtml.slice(0, cutAt);
  }

  // Extract up to 6 public HTTPS image URLs from anchor hrefs and bare URLs in the body (including Imgur links).
  const images: string[] = [];
  const seenImages = new Set<string>();
  const addImageCandidate = (rawUrl: string) => {
    if (images.length >= 6) return;
    const candidate = normalizePttImageUrl(decodePttEntities(rawUrl));
    if (candidate && !seenImages.has(candidate)) {
      seenImages.add(candidate);
      images.push(candidate);
    }
  };
  const hrefRe = /<a[^>]+href="(https?:\/\/[^"]+)"[^>]*>/gi;
  while ((m = hrefRe.exec(bodyHtml)) !== null) {
    addImageCandidate(m[1]);
    if (images.length >= 6) break;
  }
  if (images.length < 6) {
    const bareUrlRe = /https?:\/\/[^\s<>"']+/gi;
    while ((m = bareUrlRe.exec(bodyHtml)) !== null) {
      addImageCandidate(m[0]);
      if (images.length >= 6) break;
    }
  }

  // Convert body HTML into readable Markdown in a single entity-decode pass (no double-decoding or `<...>` stripping).
  const linkTokens: string[] = [];
  const bodyWithPlaceholders = bodyHtml
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<a[^>]+href="(https?:\/\/[^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, (_all, href: string, inner: string) => {
      const cleanHref = decodePttEntities(href).trim();
      const safeHref = cleanHttpUrl(cleanHref);
      const label = stripTags(inner).replace(/[\[\]]/g, '').trim();
      const rendered = !safeHref
        ? label
        : !label || label === cleanHref || label === safeHref
          ? safeHref
          : `[${label}](${safeHref.replace(/\(/g, '%28').replace(/\)/g, '%29')})`;
      const idx = linkTokens.length;
      linkTokens.push(rendered);
      return `\u0001PTTLINK${idx}\u0002`;
    })
    .replace(/<[^>]+>/g, '');

  const bodyPlain = decodePttEntities(bodyWithPlaceholders)
    .replace(/\u0001PTTLINK(\d+)\u0002/g, (_all, idxStr: string) => linkTokens[Number(idxStr)] ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  const mdLines = bodyPlain.split('\n').map((line) => {
    if (/^:(?:\s|$)/.test(line)) return `> ${line.replace(/^:\s?/, '')}`;
    return line;
  });
  const markdown = mdLines.join('\n').trim().slice(0, 8_000);

  const netScore = pushCount - booCount;
  return {
    board,
    articleId: parsedUrl.articleId,
    url: parsedUrl.canonicalUrl,
    author,
    authorId: extractPttAuthorId(author),
    title,
    publishedAt,
    markdown,
    images,
    comments,
    pushCount,
    booCount,
    arrowCount,
    netScore,
    pushLabel: formatPttPushLabel(netScore),
    pollUrl,
  };
}
