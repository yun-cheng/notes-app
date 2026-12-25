import { splitLinks } from './content';
import { dcardForumDisplayName, parseDcardPostUrl } from './dcardParser';
import { cleanHttpUrl, feedPlatformLabel, isFeedPlatform, safeHttpHref } from './feedParser';
import { cleanPttCommentTime, extractPttAuthorId, normalizePttImageUrl, type PttComment, type PttCommentTag } from './pttParser';
import { pttDisplayWidth, reflowPttDoc } from './pttReflow';
import { isShortMediaHostedUrl, isShortMediaLinkUrl } from './shortMediaLink';
import type { CardFeedSource, JSONNode, NoteCard, TodoCard } from './types';

export { pttDisplayWidth };

/**
 * Unified, source-agnostic display formatting for Feed-Linked entries across the stream, Newsroom, and EntrySheet.
 * Produces a clean Threads-style header (`author › Source`), hides redundant source context when already viewing a
 * dedicated single-source Space, and keeps metadata minimal across PTT, Instagram, Threads, X, Facebook, Reddit,
 * YouTube, and RSS/Web.
 */

export interface FeedHeaderDisplay {
  /** Primary display name (clean author handle/ID, or clean source name when no author exists). */
  primary: string;
  /** Full raw author string for hover tooltips when shortened (e.g. PTT `id (Nickname)`). */
  primaryTitle?: string;
  /** Optional Threads-style destination/source shown after `›` (omitted when redundant with the current Space). */
  destination: string | null;
  /** True when the post has no author so `primary` itself represents the source/board (clickable when not redundant). */
  primaryIsSource?: boolean;
  /** Optional subgroup / category label parsed from post title (e.g. PTT `[問卦]` -> `問卦`, Dcard `#請益` -> `請益`). */
  category: string | null;
  /** Clean canonical source label (always computed, even when `destination` is hidden inside a matching Space). */
  sourceLabel: string;
}

const GENERIC_ANON_AUTHORS = new Set(['匿名', '匿名用戶', 'anonymous', 'dcard', 'dcard卡友', '卡友']);
const OBJECT_TOSTRING_RE = /^\[object\s+\w+\]$/i;
const DCARD_IMPRESSION_AUTHOR_RE =
  /^\d+(?:[.,]\d+)?\s*[kKmM萬億]?\+?\s*(?:次(?:曝光|瀏覽|觀看|閱讀|點擊|查看)|人(?:看過|瀏覽|觀看)|views?|impressions?)$/i;

/** True when a feed author string is a generic anonymous placeholder (or corrupted `[object Object]` / impression mark) that must never be muted or learned as a person. */
export function isGenericAnonymousAuthor(raw: string | undefined | null): boolean {
  if (!raw) return true;
  const trimmed = raw.trim();
  if (!trimmed || OBJECT_TOSTRING_RE.test(trimmed) || DCARD_IMPRESSION_AUTHOR_RE.test(trimmed)) return true;
  const norm = trimmed.replace(/^@+/, '').replace(/\s+/g, '').toLowerCase();
  return !norm || GENERIC_ANON_AUTHORS.has(norm);
}

const PTT_FILTER_SUFFIX_RE = /\s*\((?:爆|≥\d+推)\)\s*$/u;
const PTT_TITLE_CATEGORY_RE = /^((?:(?:Re|Fw)\s*:\s*)*)(?:\[([^\]\r\n]{1,12})\]|［([^］\r\n]{1,12})］)\s*(.*)$/iu;
const PURE_NUMERIC_TAG_RE = /^[\d,/\-.:]+(?:st|nd|rd|th)?$/i;

/**
 * Extracts a platform subgroup/category tag from a feed post title:
 * - PTT: `[問卦] 標題` -> category `問卦`, displayTitle `標題` (`Re: [請益] 標題` -> `請益`, `Re: 標題`)
 * - Dcard & other platforms: keep titles verbatim (`[xxx]` in Dcard titles is normal title text, not a PTT board subgroup;
 *   Dcard's native topic tags live in `card.feed.dcardTopics`).
 */
export function parseFeedTitle(
  feed: CardFeedSource | undefined | null,
  rawTitle: string | undefined | null,
): { category: string | null; displayTitle: string } {
  const original = (rawTitle ?? '').trim();
  if (!original || !feed) {
    return { category: null, displayTitle: original };
  }
  if (feed.platform === 'ptt') {
    const match = original.match(PTT_TITLE_CATEGORY_RE);
    if (!match) return { category: null, displayTitle: original };
    const rawPrefix = (match[1] ?? '').trim();
    const category = (match[2] ?? match[3] ?? '').trim();
    const rest = (match[4] ?? '').trim();
    if (!category || !rest || PURE_NUMERIC_TAG_RE.test(category)) {
      return { category: null, displayTitle: original };
    }
    const prefix = rawPrefix.replace(/\s*:\s*/g, ': ').replace(/\s+/g, ' ').trim();
    return {
      category,
      displayTitle: prefix ? `${prefix} ${rest}` : rest,
    };
  }
  return { category: null, displayTitle: original };
}

/** Normalizes a Space name or source label for redundancy matching (`PTT Gossiping` vs `Gossiping`, `r/rust` vs `rust`). */
function normalizeMatchKey(raw: string | undefined | null): string {
  if (!raw) return '';
  return raw
    .replace(PTT_FILTER_SUFFIX_RE, '')
    .replace(/^r\//i, '')
    .toLowerCase()
    .replace(/[\s_-]+/g, ' ')
    .trim();
}

/** Extracts a concise author handle suitable for a single-line Threads-style feed header. */
export function formatFeedAuthor(feed: CardFeedSource): { label: string; full?: string } {
  const raw = (feed.author ?? '').replace(/\s+/g, ' ').trim();
  if (!raw) return { label: '' };
  if (OBJECT_TOSTRING_RE.test(raw) || DCARD_IMPRESSION_AUTHOR_RE.test(raw)) {
    return { label: feed.platform === 'dcard' ? '匿名' : '' };
  }
  if (feed.platform === 'ptt') {
    const id = extractPttAuthorId(raw);
    if (id && id !== raw) return { label: id, full: raw };
  }
  return { label: raw };
}

/** Produces a clean, non-redundant source label for any feed platform (e.g. `PTT Gossiping`, `r/LocalLLaMA`, `Instagram`). */
export function formatFeedSourceLabel(feed: CardFeedSource): string {
  const platform = isFeedPlatform(feed.platform) ? feed.platform : 'web';
  if (platform === 'ptt') {
    if (feed.pttBoard?.trim()) return `PTT ${feed.pttBoard.trim()}`;
    const cleaned = (feed.source ?? '').replace(PTT_FILTER_SUFFIX_RE, '').trim();
    if (cleaned) return cleaned;
    return 'PTT';
  }
  if (platform === 'dcard') {
    const forum = feed.dcardForum?.trim() || parseDcardPostUrl(feed.url)?.forum;
    const forumLabel = dcardForumDisplayName(forum, feed.dcardForumName);
    if (forumLabel) return `Dcard ${forumLabel}`;
    const raw = (feed.source ?? '').replace(/\s+/g, ' ').trim();
    if (raw && !/(?:push|browser) bridge$/i.test(raw)) return raw;
    return 'Dcard';
  }
  const rawSource = (feed.source ?? '').replace(/\s+/g, ' ').trim();
  if (platform === 'reddit') {
    if (rawSource) return rawSource;
    if (feed.url) {
      const m = feed.url.match(/\/r\/([A-Za-z0-9_]+)/i);
      if (m) return `r/${m[1]}`;
    }
    return 'Reddit';
  }
  if (platform === 'instagram' || platform === 'threads' || platform === 'x' || platform === 'facebook') {
    return feedPlatformLabel(platform);
  }
  if (rawSource) return rawSource;
  if (platform === 'rss' || platform === 'web') {
    if (feed.url) {
      try {
        return new URL(feed.url).hostname.replace(/^www\./i, '');
      } catch {
        // Fall through to platform label.
      }
    }
  }
  return feedPlatformLabel(platform);
}

const MULTI_SOURCE_SPACE_RE = /[&+/|,、]/;

/**
 * Returns true when the feed's destination/source label is already communicated by the Space the user is currently in
 * (e.g., viewing a post from `PTT Gossiping` inside a Space named `PTT Gossiping` or `Gossiping`).
 */
export function isFeedSourceRedundant(feed: CardFeedSource, currentSpaceName?: string | null): boolean {
  const spaceKey = normalizeMatchKey(currentSpaceName);
  if (!spaceKey) return false;
  const sourceLabel = formatFeedSourceLabel(feed);
  const sourceKey = normalizeMatchKey(sourceLabel);
  const isCompositeSpace = MULTI_SOURCE_SPACE_RE.test(currentSpaceName ?? '');
  if (sourceKey && (spaceKey === sourceKey || (!isCompositeSpace && spaceKey.startsWith(`${sourceKey} `)))) return true;
  if (feed.platform === 'ptt' && feed.pttBoard) {
    const boardKey = normalizeMatchKey(feed.pttBoard);
    if (
      boardKey &&
      (spaceKey === boardKey ||
        spaceKey === `ptt ${boardKey}` ||
        (!isCompositeSpace && spaceKey.endsWith(` ${boardKey}`)))
    ) {
      return true;
    }
  }
  if (feed.platform === 'dcard') {
    const forumAlias = feed.dcardForum?.trim() || parseDcardPostUrl(feed.url)?.forum;
    const forumLabel = dcardForumDisplayName(forumAlias, feed.dcardForumName);
    for (const candidate of [forumAlias, forumLabel]) {
      const k = normalizeMatchKey(candidate);
      if (
        k &&
        (spaceKey === k ||
          spaceKey === `dcard ${k}` ||
          (!isCompositeSpace && spaceKey.endsWith(` ${k}`)))
      ) {
        return true;
      }
    }
  }
  const platKey = normalizeMatchKey(feedPlatformLabel(isFeedPlatform(feed.platform) ? feed.platform : 'web'));
  if (platKey && spaceKey === platKey && sourceKey === platKey) {
    return true;
  }
  return false;
}

/** Strips a redundant platform prefix when viewing a multi-subsource platform space (e.g. `PTT Soft_Job` inside `PTT` / `PTT 看板` -> `Soft_Job`). */
function trimSpacePrefix(sourceLabel: string, currentSpaceName?: string | null): string {
  const spaceKey = normalizeMatchKey(currentSpaceName);
  if (!spaceKey) return sourceLabel;
  const trimmed = sourceLabel.trim();
  const spaceWords = spaceKey.split(' ').filter(Boolean);
  const lead = spaceWords[0];
  const isCompositeSpace = MULTI_SOURCE_SPACE_RE.test(currentSpaceName ?? '');
  if (spaceWords.length === 1 || (!isCompositeSpace && (lead === 'ptt' || lead === 'dcard'))) {
    const prefixRe = new RegExp(`^${lead.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s+(.+)$`, 'i');
    const m = trimmed.match(prefixRe);
    if (m?.[1]?.trim()) return m[1].trim();
  }
  return trimmed;
}

/** Formats the Threads-style feed entry header (`primary › destination › category`). */
export function formatFeedHeader(
  feed: CardFeedSource,
  opts: { currentSpaceName?: string | null; alwaysShowSource?: boolean; title?: string | null } = {},
): FeedHeaderDisplay {
  const author = formatFeedAuthor(feed);
  const sourceLabel = formatFeedSourceLabel(feed);
  const redundant = !opts.alwaysShowSource && isFeedSourceRedundant(feed, opts.currentSpaceName);
  const displayDest = opts.alwaysShowSource ? sourceLabel : trimSpacePrefix(sourceLabel, opts.currentSpaceName);
  const parsedCategory = parseFeedTitle(feed, opts.title).category;

  const dedupCategory = (primary: string, destination: string | null): string | null => {
    if (!parsedCategory) return null;
    const catKey = normalizeMatchKey(parsedCategory);
    if (!catKey) return null;
    if (catKey === normalizeMatchKey(primary) || (destination && catKey === normalizeMatchKey(destination))) {
      return null;
    }
    return parsedCategory;
  };

  if (author.label) {
    const authorSameAsSource = normalizeMatchKey(author.label) === normalizeMatchKey(sourceLabel);
    const destination = redundant || authorSameAsSource ? null : displayDest;
    return {
      primary: author.label,
      primaryTitle: author.full,
      destination,
      category: dedupCategory(author.label, destination),
      sourceLabel,
    };
  }

  return {
    primary: displayDest,
    destination: null,
    ...(!redundant ? { primaryIsSource: true } : {}),
    category: dedupCategory(displayDest, null),
    sourceLabel,
  };
}

const EXTRA_IMAGE_HOST_RE = /^https?:\/\/(?:(?:megapx-assets|megapx|imgur|sticker-assets)\.dcard\.tw|pbs\.twimg\.com\/media)\//i;
const DCARD_MEGAPX_BARE_RE = /^https?:\/\/(?:megapx-assets|megapx|sticker-assets)\.dcard\.tw\/(?:v1\/)?images\/([a-z0-9_-]{8,80})\/?$/i;
const DCARD_MEGAPX_VARIANT_RE = /^https?:\/\/(?:megapx-assets|megapx)\.dcard\.tw\/(?:v1\/)?images\/([a-z0-9_-]{8,80})\/([^/?#]+)$/i;
const BARE_URL_RE = /https?:\/\/[^\s<>"'\]）」。，、]+/gi;

/**
 * True when `raw` points to a Dcard built-in sticker asset (e.g. `https://sticker-assets.dcard.tw/images/...`).
 * Stickers render at compact native sticker size without a full-width frame or border, matching Dcard's real layout.
 */
export function isDcardStickerUrl(raw: string | null | undefined): boolean {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  try {
    const u = new URL(trimmed);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
    const h = u.hostname.toLowerCase().replace(/\.+$/, '');
    if (h === 'sticker-assets.dcard.tw' || h.endsWith('.sticker-assets.dcard.tw')) return true;
    if (h !== 'dcard.tw' && !h.endsWith('.dcard.tw')) return false;
    let decoded = u.pathname;
    for (let i = 0; i < 2; i++) {
      try {
        const next = decodeURIComponent(decoded);
        if (next === decoded) break;
        decoded = next;
      } catch {
        break;
      }
    }
    return /\/stickers?\//i.test(u.pathname) || /\/stickers?\//i.test(decoded);
  } catch {
    return false;
  }
}

function rankDcardMegapxVariant(url: string): number {
  const stickerBonus = isDcardStickerUrl(url) ? 10 : 0;
  if (/\/orig\.[a-z]+(?:[?#]|$)/i.test(url)) return stickerBonus + 4;
  if (/\/full\.[a-z]+(?:[?#]|$)/i.test(url)) return stickerBonus + 3;
  if (/\/1280\.[a-z]+(?:[?#]|$)/i.test(url)) return stickerBonus + 2;
  if (/\/(?:640|320|160)\.[a-z]+(?:[?#]|$)/i.test(url)) return stickerBonus + 1;
  if (DCARD_MEGAPX_BARE_RE.test(url)) return stickerBonus;
  return stickerBonus + 2;
}

/**
 * Normalizes a bare-UUID Dcard CDN URL (`https://megapx-assets.dcard.tw/images/<uuid>`,
 * `https://megapx.dcard.tw/v1/images/<uuid>`, or `https://sticker-assets.dcard.tw/images/<uuid>`) into a
 * directly renderable HTTPS image URL, preferring any concrete variant already present in `feedImageSet`
 * (preferring `sticker-assets` when both exist) and otherwise falling back to `/orig.png` (stickers) or `/full.jpeg`.
 */
export function normalizeDcardMegapxImageUrl(raw: string, feedImageSet?: ReadonlySet<string>): string | null {
  const safe = cleanHttpUrl(raw);
  if (!safe) return null;
  const bareMatch = safe.match(DCARD_MEGAPX_BARE_RE);
  if (!bareMatch) return null;
  const uuid = bareMatch[1];
  const targetKey = `dcard-megapx:${uuid.toLowerCase()}`;
  if (feedImageSet?.size) {
    let best: string | null = null;
    let bestRank = 0;
    for (const candidate of feedImageSet) {
      if (feedImageDedupeKey(candidate) !== targetKey) continue;
      if (DCARD_MEGAPX_BARE_RE.test(candidate)) continue;
      const r = rankDcardMegapxVariant(candidate);
      if (r > bestRank) {
        bestRank = r;
        best = candidate;
      }
    }
    if (best) return best;
  }
  if (isDcardStickerUrl(safe)) {
    return `https://sticker-assets.dcard.tw/images/${uuid}/orig.png`;
  }
  return `https://megapx-assets.dcard.tw/images/${uuid}/full.jpeg`;
}

/**
 * Returns ordered fallback variant URLs for a Dcard `megapx-assets.dcard.tw/images/<uuid>` image
 * so if `/full.jpeg` fails `<img>` load (e.g. PNG/WebP-only asset), `useFeedImageSrc` cascades cleanly
 * before ever falling back to a raw link.
 */
export function dcardMegapxFallbackUrls(raw: string | undefined): string[] {
  if (!raw) return [];
  const bareMatch = raw.match(DCARD_MEGAPX_BARE_RE);
  const variantMatch = !bareMatch ? raw.match(DCARD_MEGAPX_VARIANT_RE) : null;
  const uuid = bareMatch?.[1] ?? variantMatch?.[1];
  if (!uuid) return [];
  const candidates = [
    `https://megapx-assets.dcard.tw/images/${uuid}/full.jpeg`,
    `https://megapx-assets.dcard.tw/images/${uuid}/orig.jpeg`,
    `https://megapx-assets.dcard.tw/images/${uuid}/1280.webp`,
    `https://megapx-assets.dcard.tw/images/${uuid}/640.jpeg`,
  ];
  return candidates.filter((u) => u.toLowerCase() !== raw.toLowerCase());
}

function upgradeDcardStickerFromSet(url: string, feedImageSet?: ReadonlySet<string>): string {
  if (!isDcardStickerUrl(url) && feedImageSet?.size) {
    const key = feedImageDedupeKey(url);
    if (key.startsWith('dcard-megapx:')) {
      let best: string | null = null;
      let bestRank = -1;
      for (const cand of feedImageSet) {
        if (!isDcardStickerUrl(cand) || feedImageDedupeKey(cand) !== key) continue;
        const r = rankDcardMegapxVariant(cand);
        if (r > bestRank) {
          bestRank = r;
          best = cand;
        }
      }
      if (best) {
        return normalizeDcardMegapxImageUrl(best, feedImageSet) ?? cleanHttpUrl(best) ?? url;
      }
    }
  }
  return url;
}

/** Resolves a raw link/URL into a safe public HTTP(S) image URL if it points to a direct image, Imgur/meee page, Dcard megapx asset, or known feed image. */
export function resolveInlineImageUrl(raw: string, feedImageSet?: ReadonlySet<string>): string | null {
  const trimmed = raw.trim().replace(/[.,;:!?)】」）。，、]+$/, '');
  if (!trimmed || isShortMediaLinkUrl(trimmed) || isShortMediaHostedUrl(trimmed)) return null;
  const dcardBare = normalizeDcardMegapxImageUrl(trimmed, feedImageSet);
  if (dcardBare) return upgradeDcardStickerFromSet(dcardBare, feedImageSet);
  const pttImg = normalizePttImageUrl(trimmed);
  if (pttImg) return upgradeDcardStickerFromSet(pttImg, feedImageSet);
  const safe = cleanHttpUrl(trimmed);
  if (!safe) return null;
  if (feedImageSet?.has(safe) || EXTRA_IMAGE_HOST_RE.test(safe)) {
    return upgradeDcardStickerFromSet(safe, feedImageSet);
  }
  return null;
}

/**
 * Strips raw image URLs from feed card preview excerpts while preserving meaningful line breaks so multi-line
 * posts read naturally instead of collapsing into a single wall of text.
 */
export function stripImageUrlsFromExcerpt(text: string, feedImages?: readonly string[]): string {
  if (!text) return '';
  const imgSet = feedImages?.length
    ? new Set(feedImages.map((u) => normalizePttImageUrl(u) ?? u).filter(Boolean))
    : undefined;
  const cleaned = text
    .replace(/\r\n?/g, '\n')
    .replace(BARE_URL_RE, (match) => (resolveInlineImageUrl(match, imgSet) ? '' : match));
  const lines = cleaned.split('\n').map((line) => line.replace(/[ \t]{2,}/g, ' ').trim());
  const out: string[] = [];
  let prevBlank = true;
  for (const line of lines) {
    if (!line) {
      if (!prevBlank) {
        out.push('');
        prevBlank = true;
      }
      continue;
    }
    out.push(line);
    prevBlank = false;
  }
  while (out.length && out[out.length - 1] === '') out.pop();
  return out.join('\n');
}

const PREVIEW_LEAF_BLOCK_TYPES = new Set(['paragraph', 'heading', 'codeBlock']);
const PREVIEW_CONTAINER_BLOCK_TYPES = new Set(['blockquote', 'listItem', 'taskItem']);

/** Extracts a Unicode code-point-safe initial for feed/comment avatars (so emoji-prefixed names never split surrogate pairs). */
export function feedAvatarInitial(name: string | undefined | null): string {
  const cleaned = (name ?? '').replace(/^@/, '').trim();
  const first = Array.from(cleaned)[0];
  return first ? first.toUpperCase() : '?';
}

/**
 * Extracts a clean multi-line preview excerpt from a feed entry's TipTap document:
 * preserves the post's original line breaks & paragraph structure, strips embedded/bare image URLs, and truncates cleanly.
 */
export function feedPreviewExcerpt(
  content: JSONNode | undefined | null,
  feedImages?: readonly string[],
  maxChars = 360,
  opts?: { platform?: string; reflowPtt?: boolean },
): string {
  if (!content) return '';
  const imgSet = feedImages?.length
    ? new Set(feedImages.map((u) => normalizePttImageUrl(u) ?? u).filter(Boolean))
    : undefined;
  const effectiveContent =
    opts?.reflowPtt === true && opts?.platform === 'ptt'
      ? reflowPttDoc(content, { isImageUrl: (raw) => !!resolveInlineImageUrl(raw, imgSet) })
      : content;
  const parts: string[] = [];
  const walk = (node: JSONNode | undefined) => {
    if (!node) return;
    if (node.type === 'image' || node.type === 'photo') return;
    if (node.type === 'file') {
      if (typeof node.attrs?.transcript === 'string' && node.attrs.transcript.trim()) {
        parts.push(node.attrs.transcript.trim(), '\n');
      }
      return;
    }
    if (node.type === 'hardBreak') {
      parts.push('\n');
      return;
    }
    if (node.type === 'cardLink') {
      const label = String(node.attrs?.label ?? '');
      if (label) parts.push(label);
      return;
    }
    if (node.type === 'text' && typeof node.text === 'string') {
      const linkMark = (node.marks ?? []).find((m) => m.type === 'link' && typeof m.attrs?.href === 'string');
      if (linkMark) {
        const href = String(linkMark.attrs?.href ?? '');
        const imgSrc = resolveInlineImageUrl(href, imgSet);
        const labelTrim = node.text.trim();
        const labelIsRawUrl =
          !labelTrim ||
          labelTrim === href ||
          labelTrim === imgSrc ||
          resolveInlineImageUrl(labelTrim, imgSet) === imgSrc;
        if (imgSrc && labelIsRawUrl) return;
      }
      parts.push(node.text);
      return;
    }
    if (node.content?.length) {
      for (const child of node.content) walk(child);
    }
    if (PREVIEW_LEAF_BLOCK_TYPES.has(node.type)) {
      parts.push('\n');
    } else if (PREVIEW_CONTAINER_BLOCK_TYPES.has(node.type) && parts[parts.length - 1] !== '\n') {
      parts.push('\n');
    }
  };
  walk(effectiveContent);

  const cleaned = stripImageUrlsFromExcerpt(parts.join(''), feedImages);
  if (!cleaned || cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

const PTT_TZ_OFFSET_MS = 8 * 3_600_000;
const PTT_TIME_RE = /^(?:(\d{4})\/)?(\d{1,2})\/(\d{1,2})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?$/;
const SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;

/** Formats an epoch timestamp into a Threads-style compact relative age (`now`, `5m`, `3h`, `2d`) when recent. */
export function formatRelativeFeedTime(
  epochMs: number,
  now = Date.now(),
  fallbackLabel?: string,
): { label: string; full: string } {
  if (!Number.isFinite(epochMs) || epochMs <= 0) {
    return { label: fallbackLabel ?? '', full: fallbackLabel ?? '' };
  }
  const d = new Date(epochMs);
  const full =
    fallbackLabel ||
    `${SHORT_MONTHS[d.getMonth()]} ${d.getDate()}, ${d.getFullYear()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  const diffMs = now - epochMs;
  if (diffMs >= -15 * 60_000 && diffMs < 60_000) return { label: 'now', full };
  if (diffMs >= 60_000 && diffMs < 3_600_000) return { label: `${Math.floor(diffMs / 60_000)}m`, full };
  if (diffMs >= 3_600_000 && diffMs < 86_400_000) return { label: `${Math.floor(diffMs / 3_600_000)}h`, full };
  if (diffMs >= 86_400_000 && diffMs < 7 * 86_400_000) return { label: `${Math.floor(diffMs / 86_400_000)}d`, full };
  if (fallbackLabel) return { label: fallbackLabel, full };
  const sameYear = new Date(now).getFullYear() === d.getFullYear();
  const abs = sameYear
    ? `${SHORT_MONTHS[d.getMonth()]} ${d.getDate()}`
    : `${SHORT_MONTHS[d.getMonth()]} ${d.getDate()}, ${d.getFullYear()}`;
  return { label: abs, full };
}

/** Parses a cleaned PTT comment timestamp (`MM/DD HH:MM` in Taiwan UTC+8) into an epoch ms using post/current year context. */
export function parsePttCommentEpoch(
  cleanedTime: string,
  opts: { postCreatedAt?: number; now?: number } = {},
): number | null {
  const m = cleanedTime.trim().match(PTT_TIME_RE);
  if (!m) return null;
  const explicitYear = m[1] ? Number(m[1]) : null;
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = m[6] ? Number(m[6]) : 0;
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) return null;

  const now = opts.now ?? Date.now();
  const toEpoch = (year: number): number | null => {
    const utc = Date.UTC(year, month - 1, day, hour, minute, second) - PTT_TZ_OFFSET_MS;
    const check = new Date(utc + PTT_TZ_OFFSET_MS);
    if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) {
      return null;
    }
    return utc;
  };

  if (explicitYear !== null) return toEpoch(explicitYear);

  const nowTaipeiYear = new Date(now + PTT_TZ_OFFSET_MS).getUTCFullYear();
  const yearSet = new Set<number>([nowTaipeiYear, nowTaipeiYear - 1]);
  if (typeof opts.postCreatedAt === 'number' && Number.isFinite(opts.postCreatedAt) && opts.postCreatedAt > 0) {
    const postTaipeiYear = new Date(opts.postCreatedAt + PTT_TZ_OFFSET_MS).getUTCFullYear();
    yearSet.add(postTaipeiYear);
    yearSet.add(postTaipeiYear + 1);
  }

  const candidates: number[] = [];
  for (const y of yearSet) {
    const ep = toEpoch(y);
    if (ep !== null) candidates.push(ep);
  }
  if (!candidates.length) return null;

  // Prefer timestamps not far in the future and at/after the post creation time (with a small grace window for clock drift).
  const notFuture = candidates.filter((ep) => ep <= now + 15 * 60_000);
  const pool = notFuture.length ? notFuture : candidates;
  const postAt =
    typeof opts.postCreatedAt === 'number' && Number.isFinite(opts.postCreatedAt) && opts.postCreatedAt > 0
      ? opts.postCreatedAt
      : null;
  if (postAt !== null) {
    const afterPost = pool.filter((ep) => ep >= postAt - 36 * 3_600_000);
    if (afterPost.length) {
      afterPost.sort((a, b) => Math.abs(a - postAt) - Math.abs(b - postAt));
      return afterPost[0];
    }
  }
  pool.sort((a, b) => Math.abs(now - a) - Math.abs(now - b));
  return pool[0];
}

/** Formats a raw PTT comment timestamp (`IP MM/DD HH:MM`) as a compact relative time when recent, with exact time in `full`. */
export function formatPttCommentTime(
  raw: string | undefined | null,
  opts: { postCreatedAt?: number; now?: number } = {},
): { label: string; full: string } {
  const cleaned = cleanPttCommentTime(raw);
  if (!cleaned) return { label: '', full: '' };
  const epoch = parsePttCommentEpoch(cleaned, opts);
  if (epoch === null) return { label: cleaned, full: cleaned };
  return formatRelativeFeedTime(epoch, opts.now ?? Date.now(), cleaned);
}

/** A PTT comment after combining consecutive split lines from the same author within PTT's wrap window. */
export interface MergedPttComment {
  tag: PttCommentTag;
  userId: string;
  content: string;
  time: string;
  /** First 1-based raw PTT floor included in this comment. */
  floor: number;
  /** Last 1-based raw PTT floor included in this comment (`endFloor === floor` when unmerged). */
  endFloor: number;
  /** Number of raw PTT push rows combined into this comment. */
  lineCount: number;
  /** Stable React key. */
  key: string;
}

const PTT_MERGE_STEP_MS = 60_000;
const PTT_MERGE_SPAN_MS = 120_000;
const PTT_MERGE_MAX_LINES = 12;
const ENDS_WITH_URL_RE = /https?:\/\/\S+$/i;
const STARTS_WITH_URL_RE = /^https?:\/\//i;
const SENTENCE_END_RE = /[。！？!?…」】》)~～]$/;
const NEWLINE_PREFIX_RE = /^(?:\d+[.、)]|[-•*#>@]|Re:)/i;
const ASCII_WORD_END_RE = /[A-Za-z0-9,.;:]$/;
const ASCII_WORD_START_RE = /^[A-Za-z0-9]/;

/** Determines the cleanest join separator (`\n`, ` `, or `''`) between two consecutive split PTT push lines. */
function pttLineJoinSeparator(prevLine: string, nextLine: string, userId: string): '\n' | ' ' | '' {
  if (
    ENDS_WITH_URL_RE.test(prevLine) ||
    STARTS_WITH_URL_RE.test(nextLine) ||
    SENTENCE_END_RE.test(prevLine) ||
    NEWLINE_PREFIX_RE.test(nextLine)
  ) {
    return '\n';
  }
  const prevCols = pttDisplayWidth(prevLine);
  const totalCols = pttDisplayWidth(userId) + prevCols;
  // PTT push lines allow ~48-56 cols across `userId + content`; lines well under that were manually broken by Enter.
  if (prevCols < 34 && totalCols < 46) {
    return '\n';
  }
  return ASCII_WORD_END_RE.test(prevLine) && ASCII_WORD_START_RE.test(nextLine) ? ' ' : '';
}

/**
 * Joins two consecutive split PTT push lines from the same author:
 * - Joins seamlessly without a newline when `prevLine` hit PTT's ~46-54 column BBS wrap limit mid-sentence
 *   (inserting a space on ASCII word boundaries).
 * - Preserves a newline (`\n`) when `prevLine` was short, ended a sentence, or either side is a URL / list item.
 */
export function joinSplitPttCommentLines(prevLine: string, nextLine: string, userId: string): string {
  const prev = prevLine.trimEnd();
  const next = nextLine.trimStart();
  if (!prev) return next;
  if (!next) return prev;
  return `${prev}${pttLineJoinSeparator(prev, next, userId)}${next}`;
}

/**
 * Combines consecutive PTT push comments by the same author that were split across multiple BBS lines
 * (typically `推`/`噓`/`→` followed by `→` lines within the same minute or ≤60s).
 * Never merges opposite votes (`推` + `噓`) or distinct replies minutes apart, and preserves exact floor ranges.
 */
export function mergePttComments(
  comments: readonly PttComment[],
  opts: { postCreatedAt?: number; now?: number } = {},
): MergedPttComment[] {
  if (!comments.length) return [];
  const out: MergedPttComment[] = [];
  let prevUserLow = '';
  let prevFirstEpoch: number | null = null;
  let prevLastEpoch: number | null = null;
  let prevLastCleanedTime = '';
  let prevLastRawLine = '';

  for (let i = 0; i < comments.length; i++) {
    const c = comments[i];
    const floor = i + 1;
    const userLow = c.userId.trim().toLowerCase();
    const cleanedTime = cleanPttCommentTime(c.time);
    const epoch = cleanedTime ? parsePttCommentEpoch(cleanedTime, opts) : null;

    const prev = out[out.length - 1];
    let canMerge = false;
    if (prev && userLow && userLow === prevUserLow && prev.lineCount < PTT_MERGE_MAX_LINES) {
      // On PTT, BBS auto-wrapping always uses `→` for continuation lines; separate `推`/`噓` votes stay 1:1 with vote counts.
      if (c.tag === '→') {
        if (epoch !== null && prevLastEpoch !== null) {
          const stepMs = epoch - prevLastEpoch;
          const spanMs = prevFirstEpoch !== null ? epoch - prevFirstEpoch : stepMs;
          canMerge = stepMs >= 0 && stepMs <= PTT_MERGE_STEP_MS && spanMs >= 0 && spanMs <= PTT_MERGE_SPAN_MS;
        } else if (cleanedTime && cleanedTime === prevLastCleanedTime) {
          canMerge = true;
        }
      }
    }

    if (canMerge && prev) {
      const nextClean = c.content.trimStart();
      if (nextClean) {
        const prevClean = prevLastRawLine.trimEnd();
        const sep = prevClean ? pttLineJoinSeparator(prevClean, nextClean, c.userId) : '\n';
        prev.content = prev.content.trimEnd() ? `${prev.content.trimEnd()}${sep}${nextClean}` : nextClean;
        prevLastRawLine = nextClean;
      } else {
        // Preserve a line break across an empty continuation line rather than fusing paragraphs mid-sentence.
        prevLastRawLine = '';
      }
      prev.endFloor = floor;
      prev.lineCount += 1;
      prevLastEpoch = epoch ?? prevLastEpoch;
      prevLastCleanedTime = cleanedTime || prevLastCleanedTime;
    } else {
      out.push({
        tag: c.tag,
        userId: c.userId,
        content: c.content,
        time: c.time,
        floor,
        endFloor: floor,
        lineCount: 1,
        key: `${floor}-${c.userId}-${c.time}`,
      });
      prevUserLow = userLow;
      prevFirstEpoch = epoch;
      prevLastEpoch = epoch;
      prevLastCleanedTime = cleanedTime;
      prevLastRawLine = c.content;
    }
  }
  return out;
}

/**
 * Computes a canonical deduplication key for a feed image URL so CDN size/format variants
 * of the exact same photo (e.g. Dcard `megapx-assets.dcard.tw/images/<uuid>/orig.jpeg` vs
 * `/full.jpeg` vs `/1280.webp` vs `/640.jpeg`, or `imgur.dcard.tw/<id>.jpg` vs `i.imgur.com/<id>.jpg`)
 * are never rendered twice (inline inside the body AND again at the end of the post).
 */
export function feedImageDedupeKey(raw: string): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return '';
  const norm = normalizePttImageUrl(trimmed) ?? safeHttpHref(trimmed) ?? trimmed;
  try {
    const u = new URL(norm);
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
      return `imgur:${path}`;
    }
    if (host === 'i.ytimg.com' || host === 'img.youtube.com') {
      const m = path.match(/^\/vi(?:_webp)?\/([A-Za-z0-9_-]{11})(?:\/|$)/);
      if (m?.[1]) return `ytimg:${m[1]}`;
    }
    if (host === 'i.redd.it' || host === 'pbs.twimg.com') {
      return `${host}${path.toLowerCase()}`;
    }
    return `${host}${path}${u.search}`;
  } catch {
    return norm.toLowerCase();
  }
}

export interface YouTubeEmbedInfo {
  videoId: string;
  startSeconds?: number;
  isShort?: boolean;
  canonicalUrl: string;
  thumbnailUrl: string;
  embedUrl: string;
}

const YOUTUBE_ID_RE = /^[A-Za-z0-9_-]{11}$/;

function parseYouTubeTimestamp(raw: string | null): number | undefined {
  if (!raw) return undefined;
  const clean = raw.trim().toLowerCase();
  if (!clean) return undefined;
  if (/^\d+$/.test(clean)) {
    const secs = Number(clean);
    return Number.isFinite(secs) && secs > 0 && secs <= 86_400 ? secs : undefined;
  }
  const m = clean.match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s?)?$/);
  if (!m || (!m[1] && !m[2] && !m[3])) return undefined;
  const secs = Number(m[1] || 0) * 3600 + Number(m[2] || 0) * 60 + Number(m[3] || 0);
  return Number.isFinite(secs) && secs > 0 && secs <= 86_400 ? secs : undefined;
}

/**
 * Parses a safe public YouTube video link (`youtube.com/watch?v=`, `youtu.be/`, `/shorts/`, `/live/`, `/embed/`)
 * into a privacy-enhanced embed descriptor (`youtube-nocookie.com`) for inline rendering in entries and comments.
 */
export function parseYouTubeEmbed(raw: string | undefined | null): YouTubeEmbedInfo | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim().replace(/[.,;:!?)】」）。，、]+$/, '');
  const safe = safeHttpHref(trimmed);
  if (!safe) return null;
  try {
    const u = new URL(safe);
    const host = u.hostname.toLowerCase().replace(/^www\./, '');
    let videoId = '';
    let isShort = false;
    if (host === 'youtu.be') {
      const seg = u.pathname.split('/').filter(Boolean)[0] ?? '';
      if (YOUTUBE_ID_RE.test(seg)) videoId = seg;
    } else if (
      host === 'youtube.com' ||
      host === 'm.youtube.com' ||
      host === 'music.youtube.com' ||
      host === 'youtube-nocookie.com'
    ) {
      const parts = u.pathname.split('/').filter(Boolean);
      if (parts[0] === 'watch') {
        const v = u.searchParams.get('v') ?? '';
        if (YOUTUBE_ID_RE.test(v)) videoId = v;
      } else if (parts[0] === 'shorts' && parts[1] && YOUTUBE_ID_RE.test(parts[1])) {
        videoId = parts[1];
        isShort = true;
      } else if ((parts[0] === 'embed' || parts[0] === 'live' || parts[0] === 'v') && parts[1] && YOUTUBE_ID_RE.test(parts[1])) {
        videoId = parts[1];
      }
    }
    if (!videoId) return null;
    const startSeconds = parseYouTubeTimestamp(u.searchParams.get('t') ?? u.searchParams.get('start'));
    const canonicalUrl = startSeconds
      ? `https://www.youtube.com/watch?v=${videoId}&t=${startSeconds}s`
      : `https://www.youtube.com/watch?v=${videoId}`;
    const embedUrl = `https://www.youtube-nocookie.com/embed/${videoId}?autoplay=1&rel=0${startSeconds ? `&start=${startSeconds}` : ''}`;
    return {
      videoId,
      ...(startSeconds ? { startSeconds } : {}),
      ...(isShort ? { isShort: true } : {}),
      canonicalUrl,
      thumbnailUrl: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
      embedUrl,
    };
  } catch {
    return null;
  }
}

/** Normalizes any feed image or inline URL to its canonical public HTTP(S) image URL (or null if unsafe/private). */
export function canonicalFeedImageUrl(raw: string, feedImageSet?: ReadonlySet<string>): string | null {
  if (typeof raw !== 'string' || isShortMediaLinkUrl(raw) || isShortMediaHostedUrl(raw)) return null;
  const resolved = resolveInlineImageUrl(raw, feedImageSet);
  if (resolved) return resolved;
  return cleanHttpUrl(raw) ?? null;
}

/**
 * Collects every safe HTTP(S) photo URL belonging to a feed entry in document order:
 * inline image URLs inside `card.content` first, followed by any remaining `card.feed.images` enclosures (deduplicated),
 * excluding any URLs already archived to Google Drive (`card.feed.archivedImages`).
 */
export function collectFeedEntryPhotoUrls(card: Pick<NoteCard | TodoCard, 'content' | 'feed'>): string[] {
  const rawFeedImages = card.feed?.images ?? [];
  const feedImageSet = new Set(
    rawFeedImages.map((u) => normalizePttImageUrl(u) ?? u).filter((u): u is string => typeof u === 'string' && u.length > 0),
  );
  const archivedSet = new Set<string>();
  const archivedKeys = new Set<string>();
  for (const raw of card.feed?.archivedImages ?? []) {
    if (typeof raw !== 'string' || !raw) continue;
    archivedSet.add(raw);
    const k = feedImageDedupeKey(raw);
    if (k) archivedKeys.add(k);
    const norm = canonicalFeedImageUrl(raw, feedImageSet);
    if (norm) {
      archivedSet.add(norm);
      const nk = feedImageDedupeKey(norm);
      if (nk) archivedKeys.add(nk);
    }
  }

  const out: string[] = [];
  const seen = new Set<string>();
  const seenKeys = new Set<string>();
  const add = (url: string | null) => {
    if (!url || (!url.startsWith('https://') && !url.startsWith('http://')) || seen.has(url) || archivedSet.has(url)) return;
    const key = feedImageDedupeKey(url);
    if (key && (seenKeys.has(key) || archivedKeys.has(key))) return;
    seen.add(url);
    if (key) seenKeys.add(key);
    out.push(url);
  };

  const walk = (node: JSONNode | undefined) => {
    if (!node) return;
    if (node.type === 'image' && typeof node.attrs?.src === 'string') {
      add(canonicalFeedImageUrl(node.attrs.src, feedImageSet));
    }
    if (node.type === 'text' && typeof node.text === 'string') {
      const linkMark = (node.marks ?? []).find((m) => m.type === 'link' && typeof m.attrs?.href === 'string');
      if (linkMark) {
        add(resolveInlineImageUrl(String(linkMark.attrs?.href ?? ''), feedImageSet));
      } else {
        for (const part of splitLinks(node.text)) {
          if (part.href) add(resolveInlineImageUrl(part.href, feedImageSet));
        }
      }
    }
    if (node.content?.length) {
      for (const child of node.content) walk(child);
    }
  };
  walk(card.content);

  for (const raw of rawFeedImages) {
    if (typeof raw !== 'string') continue;
    add(canonicalFeedImageUrl(raw, feedImageSet));
  }
  return out;
}

/**
 * Computes the best available comment count for a feed post, falling back cleanly from live-fetched counts to stored
 * `pttCommentCount` / `dcardCommentCount` and, for PTT index-only refreshes, `|pttPushScore|` (or 100 for `爆`).
 */
export function effectiveFeedCommentCount(feed: CardFeedSource | undefined | null, liveCount?: number | null): number {
  if (!feed) return 0;
  if (typeof liveCount === 'number' && Number.isFinite(liveCount) && liveCount > 0) {
    return Math.round(liveCount);
  }
  if (feed.platform === 'ptt') {
    const stored = typeof feed.pttCommentCount === 'number' && feed.pttCommentCount > 0 ? feed.pttCommentCount : 0;
    const scoreFloor = typeof feed.pttPushScore === 'number' && Number.isFinite(feed.pttPushScore)
      ? Math.abs(Math.round(feed.pttPushScore))
      : 0;
    const boomFloor = feed.pttPushLabel?.trim() === '爆' ? 100 : 0;
    return Math.max(stored, scoreFloor, boomFloor);
  }
  if (feed.platform === 'dcard') {
    const stored = typeof feed.dcardCommentCount === 'number' && feed.dcardCommentCount > 0 ? feed.dcardCommentCount : 0;
    const embedded = Array.isArray(feed.dcardComments) ? feed.dcardComments.length : 0;
    return Math.max(stored, embedded);
  }
  return 0;
}

export type FeedTimeRange = 'all' | '1h' | '3h' | '6h' | '12h' | '24h' | '3d' | '7d';

export interface FeedTimeOption {
  readonly key: FeedTimeRange;
  readonly label: string;
  readonly short: string;
  readonly ms: number;
}

const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

export const FEED_TIME_OPTIONS: readonly FeedTimeOption[] = [
  { key: 'all', label: 'All time', short: 'Time', ms: 0 },
  { key: '1h', label: 'Last 1h', short: '1h', ms: HOUR_MS },
  { key: '3h', label: 'Last 3h', short: '3h', ms: 3 * HOUR_MS },
  { key: '6h', label: 'Last 6h', short: '6h', ms: 6 * HOUR_MS },
  { key: '12h', label: 'Last 12h', short: '12h', ms: 12 * HOUR_MS },
  { key: '24h', label: 'Last 24h', short: '24h', ms: DAY_MS },
  { key: '3d', label: 'Last 3 days', short: '3d', ms: 3 * DAY_MS },
  { key: '7d', label: 'Last 7 days', short: '7d', ms: 7 * DAY_MS },
];

export function parseFeedTimeRange(raw: string | null | undefined): FeedTimeRange {
  const hit = FEED_TIME_OPTIONS.find((opt) => opt.key === raw);
  return hit ? hit.key : 'all';
}

export function feedTimeRangeMs(range: FeedTimeRange): number {
  return FEED_TIME_OPTIONS.find((opt) => opt.key === range)?.ms ?? 0;
}
