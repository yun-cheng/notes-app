import { cleanHttpUrl, decodeEntities } from './feedParser';
import {
  buildPttStyledDoc,
  mergePttStyles,
  parseRawPttSpanClasses,
  type PttStyleAttrs,
  type PttStyledRun,
} from './pttStyle';
import { pttDisplayWidth } from './pttReflow';
import type { JSONNode } from './types';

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

export const PTT_COMMON_TAGS = [
  '情報',
  '新聞',
  '討論',
  '標的',
  '心得',
  '問卦',
  '請益',
  '爆卦',
  'LIVE',
  '正妹',
] as const;

const BOARD_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,39}$/;
const PTT_ARTICLE_PATH_RE = /^\/bbs\/([A-Za-z0-9][A-Za-z0-9_.-]{0,39})\/([MG]\.(\d{9,12})\.A\.[A-Za-z0-9]{1,8})\.html$/;
const PTT_BOARD_PATH_RE = /^\/bbs\/([A-Za-z0-9][A-Za-z0-9_.-]{0,39})(?:\/(?:index\d*\.html)?)?$/;
const PTT_ATOM_PATH_RE = /^\/atom\/([A-Za-z0-9][A-Za-z0-9_.-]{0,39})\.xml$/;
const ANNOUNCEMENT_TITLE_RE = /^(?:Re:\s*|Fw:\s*)*\[(?:公告|版務)\]/i;
const SERIES_PREFIX_RE = /^(?:(Re:\s*)|(Fw:\s*|\[Fw\]\s*))/i;
const TITLE_TAG_RE = /^\[([^\[\]]{1,16})\]/;
const IMAGE_URL_RE = /^https?:\/\/[^\s<>"']+\.(?:jpe?g|png|webp|gif|avif)(?:[?#][^\s<>"']*)?$/i;
const HTTPS_IMAGE_HOSTS = new Set([
  'i.imgur.com',
  'imgur.com',
  'm.imgur.com',
  'i.meee.com.tw',
  'meee.com.tw',
  'www.meee.com.tw',
  'pbs.twimg.com',
  'megapx-assets.dcard.tw',
  'megapx.dcard.tw',
  'i.redd.it',
  'preview.redd.it',
]);
const IMGUR_PAGE_RE = /^https?:\/\/(?:m\.)?imgur\.com\/([A-Za-z0-9]{5,12})(?:[?#].*)?$/i;
const MEEE_PAGE_RE = /^https?:\/\/(?:www\.)?meee\.com\.tw\/([A-Za-z0-9]{6,14})(?:[?#].*)?$/i;
const YT_ID_RE = /^[A-Za-z0-9_-]{11}$/;

export interface PttBoardFilterOptions {
  minPush?: number;
  skipAnnouncements?: boolean;
  titleTags?: readonly string[];
  keywords?: readonly string[];
  authors?: readonly string[];
}

export interface ParsedPttBoardUrl {
  board: string;
  fetchUrl: string;
  canonicalUrl: string;
  minPush: number;
  skipAnnouncements: boolean;
  titleTags: string[];
  keywords: string[];
  authors: string[];
}

export interface PttSeriesInfo {
  key: string;
  baseTitle: string;
  isReply: boolean;
  isForward: boolean;
}

export interface PttCommentMedia {
  images: string[];
  youtube: { id: string; url: string }[];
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
  /** TipTap document preserving PTT ANSI colors/backgrounds/highlights (`pttStyle` marks), links, and `: ` quotes. */
  contentDoc: JSONNode;
  /** True when the article body contains at least one PTT ANSI text style (`f0`..`f7`, `b0`..`b7`, `hl`). */
  hasStyles: boolean;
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

const HTML_TAG_RE = /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)([^>]*)>/g;
const ATTR_CLASS_RE = /(?:^|\s)class\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i;
const ATTR_HREF_RE = /(?:^|\s)href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i;
const MAX_STYLE_STACK = 24;

const LINE_ENDING_IN_LINK_RE = /^(.*)<a\b[^>]*\bhref="([^"]+)"[^>]*>([^<]+)<\/a>$/;
const REST_OF_LINK_RE = /^(?!https?:)(?=.*[A-Za-z0-9])[\w\-.~%/?#=&+:@!$,;]+$/i;

/**
 * PTT's editor cuts a line at 80 columns, through the middle of a long address, and the site then links only its first
 * part. Puts such an address back together: a full line ending in one, then a line holding nothing but what's left of it.
 */
function joinCutLinks(bodyHtml: string): string {
  const fillsTheLine = (text: string) => {
    const columns = pttDisplayWidth(text);
    return columns >= 78 && columns <= 80;
  };
  const out: string[] = [];
  let cut = false;
  for (const line of bodyHtml.split('\n')) {
    const link = cut && REST_OF_LINK_RE.test(line) ? out[out.length - 1].match(LINE_ENDING_IN_LINK_RE) : null;
    if (link) {
      const url = link[2] + line;
      out[out.length - 1] = `${link[1]}<a href="${url}">${url}</a>`;
      cut = fillsTheLine(decodePttEntities(line));
    } else {
      out.push(line);
      const shown = line.endsWith('</a>') && line.length < 2_000 ? line.match(LINE_ENDING_IN_LINK_RE) : null;
      cut = !!shown && shown[2] === shown[3] && fillsTheLine(stripTags(line));
    }
  }
  return out.join('\n');
}

/**
 * Parses PTT `#main-content` body HTML into a TipTap `JSONNode` document, stripping comments/non-content blocks
 * (`<script>`, `<style>`, `<iframe>`, `<noscript>`, `<svg>`, `<div class="richcontent">`) and preserving nested
 * `<span class="f0..f7 b0..b7 hl">` text styles, safe HTTP(S) links, basic inline formatting, and `: ` quotes
 * in a single linear pass with single-pass HTML entity decoding (no double-decoding, no raw HTML rendering).
 */
export function parsePttBodyHtmlToDoc(rawBodyHtml: string): { doc: JSONNode; hasStyles: boolean } {
  const bodyHtml = stripRichContentDivs(
    rawBodyHtml
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/<(?:script|style|iframe|noscript|svg)\b[^>]*\/>/gi, '')
      .replace(/<(script|style|iframe|noscript|svg)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ''),
  );
  const lines: PttStyledRun[][] = [[]];
  const spanStack: (PttStyleAttrs | null)[] = [];
  const hrefStack: (string | undefined)[] = [];
  let boldDepth = 0;
  let italicDepth = 0;
  let strikeDepth = 0;

  const currentStyle = (): PttStyleAttrs | null => (spanStack.length ? spanStack[spanStack.length - 1] : null);
  const currentHref = (): string | undefined => {
    for (let i = hrefStack.length - 1; i >= 0; i--) {
      if (hrefStack[i]) return hrefStack[i];
    }
    return undefined;
  };

  const pushText = (rawChunk: string) => {
    if (!rawChunk) return;
    const decoded = decodePttEntities(rawChunk).replace(/\r\n?/g, '\n');
    const style = currentStyle();
    const href = currentHref();
    const bold = boldDepth > 0;
    const italic = italicDepth > 0;
    const strike = strikeDepth > 0;
    const parts = decoded.split('\n');
    parts.forEach((part, idx) => {
      if (idx > 0) lines.push([]);
      if (!part) return;
      const line = lines[lines.length - 1];
      const prev = line.at(-1);
      if (
        prev &&
        prev.href === href &&
        !!prev.bold === bold &&
        !!prev.italic === italic &&
        !!prev.strike === strike &&
        (prev.style?.fg ?? '') === (style?.fg ?? '') &&
        (prev.style?.bg ?? '') === (style?.bg ?? '') &&
        !!prev.style?.hl === !!style?.hl
      ) {
        prev.text += part;
      } else {
        line.push({ text: part, style, href, bold, italic, strike });
      }
    });
  };

  let cursor = 0;
  HTML_TAG_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = HTML_TAG_RE.exec(bodyHtml)) !== null) {
    if (m.index > cursor) pushText(bodyHtml.slice(cursor, m.index));
    cursor = m.index + m[0].length;

    const isClose = m[1] === '/';
    const tag = m[2].toLowerCase();
    const attrs = m[3] ?? '';
    const isSelfClose = /\/\s*$/.test(attrs);

    if (tag === 'br') {
      lines.push([]);
      continue;
    }
    if (tag === 'p' || tag === 'div') {
      if (isClose || lines[lines.length - 1].length > 0) lines.push([]);
      continue;
    }
    if (tag === 'span') {
      if (isClose) {
        if (spanStack.length) spanStack.pop();
      } else if (!isSelfClose && spanStack.length < MAX_STYLE_STACK) {
        const cm = ATTR_CLASS_RE.exec(attrs);
        const classVal = cm ? decodePttEntities(cm[1] ?? cm[2] ?? cm[3] ?? '') : '';
        spanStack.push(mergePttStyles(currentStyle(), parseRawPttSpanClasses(classVal)));
      }
      continue;
    }
    if (tag === 'a') {
      if (isClose) {
        if (hrefStack.length) hrefStack.pop();
      } else if (!isSelfClose && hrefStack.length < MAX_STYLE_STACK) {
        const hm = ATTR_HREF_RE.exec(attrs);
        // Pass raw attribute value straight to `cleanHttpUrl` so entities decode exactly once.
        const rawHref = hm ? (hm[1] ?? hm[2] ?? hm[3] ?? '').replace(/\u0000/g, '').trim() : '';
        hrefStack.push(cleanHttpUrl(rawHref));
      }
      continue;
    }
    if (tag === 'b' || tag === 'strong') {
      if (isClose) boldDepth = Math.max(0, boldDepth - 1);
      else if (!isSelfClose) boldDepth++;
      continue;
    }
    if (tag === 'i' || tag === 'em') {
      if (isClose) italicDepth = Math.max(0, italicDepth - 1);
      else if (!isSelfClose) italicDepth++;
      continue;
    }
    if (tag === 's' || tag === 'del' || tag === 'strike') {
      if (isClose) strikeDepth = Math.max(0, strikeDepth - 1);
      else if (!isSelfClose) strikeDepth++;
    }
  }
  if (cursor < bodyHtml.length) pushText(bodyHtml.slice(cursor));

  return buildPttStyledDoc(lines);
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

/** Sanitizes a list of PTT board filter terms (title tags, keywords, or author IDs). */
export function normalizePttFilterList(
  raw: readonly string[] | string | undefined | null,
  opts: { maxItems?: number; maxLen?: number; stripBrackets?: boolean; authorId?: boolean } = {},
): string[] {
  const maxItems = opts.maxItems ?? 8;
  const maxLen = opts.maxLen ?? 32;
  const parts = Array.isArray(raw)
    ? raw.flatMap((x) => (typeof x === 'string' ? x.split(/[,，\n]+/) : []))
    : typeof raw === 'string'
      ? raw.split(/[,，\n]+/)
      : [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of parts) {
    if (typeof item !== 'string') continue;
    let clean = item.replace(/\s+/g, ' ').trim();
    if (opts.stripBrackets) clean = clean.replace(/^\[+|\]+$/g, '').trim();
    if (opts.authorId) {
      clean = extractPttAuthorId(clean.replace(/^@+/, ''));
      if (!/^[A-Za-z0-9_]{2,24}$/.test(clean)) continue;
    }
    clean = clean.slice(0, maxLen).trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= maxItems) break;
  }
  return out;
}

/** Builds a canonical PTT board feed URL storing optional filter params in the URL hash (never sent to `ptt.cc`). */
export function buildPttBoardUrl(boardRaw: string, opts: PttBoardFilterOptions = {}): string | null {
  const board = normalizePttBoardName(boardRaw);
  if (!board) return null;
  const base = `https://www.ptt.cc/bbs/${board}/index.html`;
  const params = new URLSearchParams();
  const minPush =
    typeof opts.minPush === 'number' && Number.isFinite(opts.minPush)
      ? Math.max(0, Math.min(100, Math.round(opts.minPush)))
      : 0;
  const titleTags = normalizePttFilterList(opts.titleTags, { maxItems: 8, maxLen: 16, stripBrackets: true });
  const keywords = normalizePttFilterList(opts.keywords, { maxItems: 8, maxLen: 32 });
  const authors = normalizePttFilterList(opts.authors, { maxItems: 12, maxLen: 24, authorId: true });
  if (minPush > 0) params.set('minPush', String(minPush));
  if (opts.skipAnnouncements === false) params.set('skipAnn', '0');
  if (titleTags.length) params.set('tags', titleTags.join(','));
  if (keywords.length) params.set('q', keywords.join(','));
  if (authors.length) params.set('authors', authors.join(','));
  const frag = params.toString();
  const built = frag ? `${base}#${frag}` : base;
  return built.length <= 1900 ? built : null;
}

/** Parses a `www.ptt.cc` board URL (with optional `#minPush=30&skipAnn=0&tags=情報&q=AI&authors=id` filter config). */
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
  const titleTags = normalizePttFilterList(params.get('tags'), { maxItems: 8, maxLen: 16, stripBrackets: true });
  const keywords = normalizePttFilterList(params.get('q'), { maxItems: 8, maxLen: 32 });
  const authors = normalizePttFilterList(params.get('authors'), { maxItems: 12, maxLen: 24, authorId: true });
  const fetchUrl = `https://www.ptt.cc/bbs/${board}/index.html`;
  const canonicalUrl =
    buildPttBoardUrl(board, { minPush, skipAnnouncements, titleTags, keywords, authors }) ??
    buildPttBoardUrl(board, { minPush, skipAnnouncements })!;
  return { board, fetchUrl, canonicalUrl, minPush, skipAnnouncements, titleTags, keywords, authors };
}

/** Extracts the primary PTT category bracket tag from a title (e.g. `Re: [情報] ...` -> `情報`). */
export function extractPttTitleTag(title: string | undefined | null): string | null {
  if (!title) return null;
  let rest = title.trim();
  for (let i = 0; i < 6; i++) {
    const m = rest.match(SERIES_PREFIX_RE);
    if (!m) break;
    rest = rest.slice(m[0].length).trimStart();
  }
  const tagMatch = rest.match(TITLE_TAG_RE);
  if (!tagMatch) return null;
  const tag = tagMatch[1].replace(/\s+/g, ' ').trim();
  return tag || null;
}

/** Normalizes a PTT post title into a `Re:` / `Fw:` series key (`同標題串`) scoped to its board. */
export function normalizePttSeriesKey(
  board: string | undefined | null,
  title: string | undefined | null,
): PttSeriesInfo | null {
  const cleanBoard = (board ?? '').trim().toLowerCase();
  if (!cleanBoard || !title) return null;
  let rest = title.replace(/\s+/g, ' ').trim();
  let isReply = false;
  let isForward = false;
  for (let i = 0; i < 8; i++) {
    const m = rest.match(SERIES_PREFIX_RE);
    if (!m) break;
    if (m[1]) isReply = true;
    if (m[2]) isForward = true;
    rest = rest.slice(m[0].length).trimStart();
  }
  const baseTitle = rest.trim();
  if (baseTitle.length < 2) return null;
  return {
    key: `${cleanBoard}::${baseTitle.toLowerCase()}`,
    baseTitle,
    isReply,
    isForward,
  };
}

/** Evaluates per-board PTT filters (`minPush`, `skipAnnouncements`, `titleTags`, `keywords`, `authors`). */
export function matchesPttBoardFilters(
  entry: { title: string; author?: string | null; pushScore: number; isAnnouncement?: boolean },
  filter: PttBoardFilterOptions,
): boolean {
  const skipAnnouncements = filter.skipAnnouncements !== false;
  if (skipAnnouncements && (entry.isAnnouncement || ANNOUNCEMENT_TITLE_RE.test(entry.title))) {
    return false;
  }
  const minPush = typeof filter.minPush === 'number' && Number.isFinite(filter.minPush) ? filter.minPush : 0;
  if (entry.pushScore < minPush) return false;

  if (filter.titleTags && filter.titleTags.length > 0) {
    const tag = extractPttTitleTag(entry.title)?.toLowerCase();
    if (!tag || !filter.titleTags.some((t) => t.toLowerCase() === tag)) return false;
  }
  if (filter.keywords && filter.keywords.length > 0) {
    const lowerTitle = entry.title.toLowerCase();
    if (!filter.keywords.some((kw) => lowerTitle.includes(kw.toLowerCase()))) return false;
  }
  if (filter.authors && filter.authors.length > 0) {
    const authorId = extractPttAuthorId(entry.author).toLowerCase();
    if (!authorId || !filter.authors.some((a) => a.toLowerCase() === authorId)) return false;
  }
  return true;
}

/** Formats active PTT board filter rules into a concise summary string for settings UI. */
export function formatPttFilterSummary(cfg: PttBoardFilterOptions): string {
  const parts: string[] = [];
  if (cfg.minPush && cfg.minPush >= 100) parts.push('爆');
  else if (cfg.minPush && cfg.minPush > 0) parts.push(`≥${cfg.minPush}推`);
  if (cfg.titleTags && cfg.titleTags.length > 0) parts.push(cfg.titleTags.map((t) => `[${t}]`).join(' '));
  if (cfg.keywords && cfg.keywords.length > 0) parts.push(`關鍵字: ${cfg.keywords.join(', ')}`);
  if (cfg.authors && cfg.authors.length > 0) parts.push(`作者: ${cfg.authors.join(', ')}`);
  if (cfg.skipAnnouncements === false) parts.push('含公告');
  return parts.join(' · ');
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

const LEADING_IPV4 = String.raw`\d{1,3}(?:\.\d{1,3}){3}`;
const LEADING_IPV6_FULL = String.raw`[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){7}`;
const LEADING_IPV6_COMP = String.raw`(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4})*)?::(?:(?:[0-9a-f]{1,4}:)*(?:${LEADING_IPV4}|[0-9a-f]{1,4}))?`;
const LEADING_IP_RE = new RegExp(`^(?:${LEADING_IPV4}|${LEADING_IPV6_FULL}|${LEADING_IPV6_COMP})(?:\\s+|$)`, 'i');

/** Strips useless IPv4/IPv6 prefixes from PTT comment `push-ipdatetime` values, leaving clean date/time (e.g. `12/18 14:20`). */
export function cleanPttCommentTime(raw: string | undefined | null): string {
  const normalized = (raw ?? '').replace(/\s+/g, ' ').trim();
  if (!normalized) return '';
  // Remove leading IPv4 (`114.32.12.5`) or IPv6 (`2001:b011:3800::1`, `::ffff:114.32.12.5`) tokens often prepended by www.ptt.cc.
  return normalized.replace(LEADING_IP_RE, '').trim();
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

/**
 * Normalizes direct HTTP(S) image URLs plus single-image Imgur and Taiwan `meee.com.tw` links into safe public image URLs.
 * Upgrades known HTTPS-capable hosts (`i.imgur.com`, `i.meee.com.tw`, etc.) from `http://` to `https://` automatically
 * while preserving clean `http://` URLs for legacy image hosts so the reader can upgrade or proxy them cleanly.
 */
export function normalizePttImageUrl(raw: string): string | null {
  const trimmed = raw.trim();
  const imgur = trimmed.match(IMGUR_PAGE_RE);
  const meee = !imgur ? trimmed.match(MEEE_PAGE_RE) : null;
  const candidate = imgur
    ? `https://i.imgur.com/${imgur[1]}.jpg`
    : meee
      ? `https://i.meee.com.tw/${meee[1]}.jpg`
      : IMAGE_URL_RE.test(trimmed)
        ? trimmed
        : null;
  if (!candidate) return null;
  const cleaned = cleanHttpUrl(candidate);
  if (!cleaned) return null;
  if (cleaned.startsWith('http://')) {
    try {
      const u = new URL(cleaned);
      if (HTTPS_IMAGE_HOSTS.has(u.hostname.toLowerCase())) {
        u.protocol = 'https:';
        return u.href;
      }
    } catch {
      return null;
    }
  }
  return cleaned;
}

/** Extracts a valid 11-character YouTube video ID from a `youtube.com` or `youtu.be` link. */
export function extractYouTubeId(raw: string): string | null {
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    const host = u.hostname.toLowerCase();
    let id = '';
    if (host === 'youtu.be') {
      id = u.pathname.replace(/^\/+/, '').split('/')[0] ?? '';
    } else if (host === 'www.youtube.com' || host === 'youtube.com' || host === 'm.youtube.com') {
      if (u.pathname === '/watch') id = u.searchParams.get('v') ?? '';
      else if (u.pathname.startsWith('/shorts/') || u.pathname.startsWith('/live/')) {
        id = u.pathname.split('/')[2] ?? '';
      }
    }
    return YT_ID_RE.test(id) ? id : null;
  } catch {
    return null;
  }
}

/** Extracts safe inline HTTPS image previews and YouTube links mentioned inside a PTT 推文 comment. */
export function extractPttCommentMedia(text: string): PttCommentMedia {
  const images: string[] = [];
  const youtube: { id: string; url: string }[] = [];
  const seenImg = new Set<string>();
  const seenYt = new Set<string>();
  const urlRe = /https?:\/\/[^\s<>"'\]）」。，、]+/gi;
  let m: RegExpExecArray | null;
  while ((m = urlRe.exec(text)) !== null) {
    const raw = m[0].replace(/[.,;:!?)】」]+$/, '');
    if (images.length < 3) {
      const img = normalizePttImageUrl(raw);
      if (img && !seenImg.has(img)) {
        seenImg.add(img);
        images.push(img);
        continue;
      }
    }
    if (youtube.length < 2) {
      const ytId = extractYouTubeId(raw);
      if (ytId && !seenYt.has(ytId)) {
        seenYt.add(ytId);
        youtube.push({ id: ytId, url: `https://www.youtube.com/watch?v=${ytId}` });
      }
    }
  }
  return { images, youtube };
}

/** Parses an individual PTT article HTML page into full Markdown body, images, and structured 推/噓/→ comments. */
export function parsePttArticleHtml(
  html: string,
  articleUrl: string,
  now = Date.now(),
  opts: { skipComments?: boolean } = {},
): ParsedPttArticle | null {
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

  // Slice body vs. push comments once up front so header/body regexes never scan hundreds of KB of 推文 HTML.
  const firstPushMatch = /<div class="push">/i.exec(main);
  const firstPushIdx = firstPushMatch ? firstPushMatch.index : -1;
  const headerAndBody = firstPushIdx >= 0 ? main.slice(0, firstPushIdx) : main;
  const pushesHtml = firstPushIdx >= 0 ? main.slice(firstPushIdx) : '';

  // 1. Extract article header metadata (`作者`, `看板`, `標題`, `時間`) from the header/body slice only.
  let author = '';
  let board = parsedUrl.board;
  let title = '';
  let publishedAt = parsedUrl.publishedAtMs ?? now;

  const metaRe =
    /<div class="article-metaline(?:-right)?">\s*<span class="article-meta-tag">([\s\S]*?)<\/span>\s*<span class="article-meta-value">([\s\S]*?)<\/span>\s*<\/div>/gi;
  let m: RegExpExecArray | null;
  while ((m = metaRe.exec(headerAndBody)) !== null) {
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

  // 2. Parse `<div class="push">` comments (or fast-count them during board sync to stay well under Worker CPU limits).
  const comments: PttComment[] = [];
  let pushCount = 0;
  let booCount = 0;
  let arrowCount = 0;

  if (pushesHtml) {
    if (opts.skipComments) {
      // Fast linear scan of push tags without allocating per-comment strings/objects.
      let pos = 0;
      const needle = 'push-tag">';
      while ((pos = pushesHtml.indexOf(needle, pos)) !== -1) {
        pos += needle.length;
        const end = pushesHtml.indexOf('<', pos);
        const tagText = (end >= 0 ? pushesHtml.slice(pos, end) : pushesHtml.slice(pos, pos + 8)).trim();
        if (tagText === '推') pushCount++;
        else if (tagText === '噓') booCount++;
        else arrowCount++;
      }
    } else {
      const pushBlocks = pushesHtml.split(/<div class="push">/i);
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
        const time = timeMatch ? cleanPttCommentTime(stripTags(timeMatch[1])) : '';
        if (tag === '推') pushCount++;
        else if (tag === '噓') booCount++;
        else arrowCount++;
        comments.push({ tag, userId, content: rawContent, time });
      }
    }
  }

  // 3. Extract clean article body before `--\n※ 發信站` from the header/body slice only.
  let bodyHtml = stripRichContentDivs(
    headerAndBody
      .replace(metaRe, '')
      .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, ''),
  );

  // Strip PTT origin signature footer (`--\n※ 發信站: 批踢踢實業坊(ptt.cc)...`, including colored lines ending with `</span>`).
  const originIdx = bodyHtml.search(/(?:^|\n|<\/span>)[ \t]*--\s*(?:<\/span>)?\s*\n\s*(?:<span[^>]*>)?※ 發信站:/);
  if (originIdx >= 0) {
    const cutAt = bodyHtml.slice(originIdx).startsWith('</span>') ? originIdx + 7 : originIdx;
    bodyHtml = bodyHtml.slice(0, cutAt);
  }
  bodyHtml = joinCutLinks(bodyHtml);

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
    const bareUrlRe = /https?:\/\/[^\s<>"'\u3000-\u303f\uff00-\uffef\u4e00-\u9fff]+/gi;
    while ((m = bareUrlRe.exec(bodyHtml)) !== null) {
      const cleaned = m[0].replace(/[.,;:!?)\]}】」』）。，、]+$/, '');
      if (cleaned) addImageCandidate(cleaned);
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

  const styled = parsePttBodyHtmlToDoc(bodyHtml);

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
    contentDoc: styled.doc,
    hasStyles: styled.hasStyles,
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
