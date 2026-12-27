import { Fragment, useMemo, useState, type ReactNode } from 'react';
import { Link, useLocation } from 'react-router';
import { displayTitle, splitLinks } from '../domain/content';
import { parseDcardPostUrl } from '../domain/dcardParser';
import {
  feedImageDedupeKey,
  isDcardStickerUrl,
  parseYouTubeEmbed,
  resolveInlineImageUrl,
  stripImageUrlsFromExcerpt,
  type YouTubeEmbedInfo,
} from '../domain/feedDisplay';
import { cleanHttpUrl, safeHttpHref } from '../domain/feedParser';
import { sameLinkKey } from '../domain/linkAddress';
import { normalizePttImageUrl } from '../domain/pttParser';
import { canUnfurlFeedLinksForVault } from '../domain/privacyTiers';
import { pttDisplayWidth, reflowPttDoc } from '../domain/pttReflow';
import { pttStyleClassName, pttStyleDataToken } from '../domain/pttStyle';
import {
  isShortMediaDestructiveUrl,
  isShortMediaHostedUrl,
  parseShortMediaLink,
  type ParsedShortMediaLink,
} from '../domain/shortMediaLink';
import type { DcardQuotedPost, JSONNode, NoteCard, TodoCard } from '../domain/types';
import { useCardsSelect, useServices } from '../state/CardsContext';
import { AttachedPhotos, LinkCard } from './Attachments';
import { FeedMedia } from './bubbles';
import { DcardQuotedPostCard } from './DcardQuotedPostCard';
import { previewFor, useDisplayPrefs } from './displayPrefs';
import { FeedPhotoLightbox } from './FeedPhotoLightbox';
import { FeedYouTubeEmbed } from './FeedYouTubeEmbed';
import { cardPath, sheetState } from './paths';
import { ShortMediaLinkCard } from './ShortMediaLinkCard';
import { canProxyFeedImageForVault, isPublicFeedImageUrl, useFeedImageSrc } from './useFeedImageSrc';
import { useViewOnly } from './viewOnly';

export { resolveInlineImageUrl, stripImageUrlsFromExcerpt };

/** How many of a post's links become cards; the rest stay as they were written. */
export const MAX_FEED_LINKS = 4;

/**
 * Returns true when a feed link is safe and eligible for `/api/unfurl` previewing (public `http(s)` host,
 * default port only, <=2048 encoded chars, never short-media, destructive, or IANA special-purpose IPv6).
 */
export function isPreviewableFeedLinkUrl(raw: string): boolean {
  const safe = safeHttpHref(raw);
  if (!safe || safe.length > 2048 || !isPublicFeedImageUrl(safe)) return false;
  if (isShortMediaHostedUrl(safe) || isShortMediaDestructiveUrl(safe)) return false;
  try {
    const parsed = new URL(safe);
    // Match `server/unfurl.ts:isPublicWebUrl` which rejects explicit non-default ports and IANA special-purpose IPv6 ranges with HTTP 400.
    if (parsed.port) return false;
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (host.includes(':') && /^(?:2001:0?0?0?2:|2001:0?0?(?:1[0-9a-f]|2[0-9a-f]):)/i.test(host)) return false;
  } catch {
    return false;
  }
  return true;
}

interface LinkSurroundings {
  feedImageSet?: ReadonlySet<string>;
  quotedPostById?: ReadonlyMap<string, DcardQuotedPost>;
}

/** Whether a link shows where it was written as a photo, YouTube, a quoted post or short media, not by its address. */
export function showsInPlace(raw: string, { feedImageSet, quotedPostById }: LinkSurroundings = {}): boolean {
  return !!(
    resolveInlineImageUrl(raw, feedImageSet ?? new Set<string>()) ||
    parseYouTubeEmbed(raw) ||
    parseShortMediaLink(raw) ||
    quotedPostById?.has(parseDcardPostUrl(raw)?.postId ?? '')
  );
}

/**
 * The key (`sameLinkKey`) of a link to show as a card, or null for one that shows as something else, can't be previewed,
 * or is to the post itself.
 */
export function feedLinkCardKey(raw: string, opts: LinkSurroundings & { selfUrl?: string | null } = {}): string | null {
  if (!raw || showsInPlace(raw, opts) || !isPreviewableFeedLinkUrl(raw)) return null;
  const key = sameLinkKey(raw);
  if (!key || !opts.selfUrl) return key;
  const dcardId = parseDcardPostUrl(raw)?.postId;
  return key === sameLinkKey(opts.selfUrl) || (dcardId && dcardId === parseDcardPostUrl(opts.selfUrl)?.postId) ? null : key;
}

const AFTER_ADDRESS = new Set(' \t\u3000.。,，;；!！');

/**
 * Text without what may follow an address at the end of a line and go with it. Null after "…" or "..", as that address was
 * cut short. A bracket stays: its other half is before the address.
 */
function untilAddress(text: string): string | null {
  let end = text.length;
  while (end > 0 && AFTER_ADDRESS.has(text[end - 1])) end--;
  return /^(?:\.\.|…)/.test(text.slice(end)) || text[end - 1] === '…' ? null : text.slice(0, end);
}

/** An address as written, and not a link with words of its own. Sites cut a long one short with "…". */
function isWrittenAddress(label: string, href: string): boolean {
  const bare = (t: string) => {
    const plain = t.trim().replace(/^https?:\/\//i, '').replace(/^www\./i, '').toLowerCase();
    try {
      return decodeURI(plain);
    } catch {
      return plain;
    }
  };
  const written = bare(label).replace(/(?:…|\.{3})$/, '');
  return !label.trim() || (!!written && /[./]/.test(written) && bare(href).startsWith(written));
}

const linkHref = (node: JSONNode): string | null => {
  const href = node.marks?.find((m) => m.type === 'link')?.attrs?.href;
  return typeof href === 'string' ? href : null;
};

/** What says nothing on a line once its address is gone: a quote's colon, an arrow, a bullet. */
const MARKS_ONLY = /^[\s:：>＞→➜※|｜•‧·*–—-]*$/;
const saysNothing = (line: readonly JSONNode[]) => line.every((n) => n.type === 'text' && linkHref(n) === null && MARKS_ONLY.test(n.text ?? ''));

/** Whether a line says something besides addresses. */
const hasWords = (line: readonly JSONNode[]) =>
  line.some((n) => {
    if (n.type !== 'text') return true;
    const href = linkHref(n);
    if (href !== null) return !isWrittenAddress(n.text ?? '', href);
    return splitLinks(n.text ?? '').some((part) => !part.href && !MARKS_ONLY.test(part.text));
  });

/**
 * What to do with an address at the end of a line: take it out, for its card to show in its place; pass over it, as it
 * shows as something else (a photo, a video); or leave it, and those before it, in the text.
 */
type LineEndLink = 'take' | 'pass' | 'leave';

/**
 * Takes the addresses at the end of a line out of it. One with words after it, or words for its label, is part of a
 * sentence and stays. `decide` is told whether the line says something besides.
 */
export function takeLineEndLinks(line: readonly JSONNode[], decide: (url: string, withWords: boolean) => LineEndLink): JSONNode[] {
  let kept = [...line];
  let taken = false;
  let at = [...line];
  const passed: JSONNode[] = [];
  for (;;) {
    const last = at[at.length - 1];
    if (last?.type !== 'text' || typeof last.text !== 'string' || last.marks?.some((m) => m.type === 'code')) break;
    const before = at.slice(0, -1);
    const href = linkHref(last);
    if (href === null) {
      const text = untilAddress(last.text);
      if (text === null) break;
      if (!text) {
        at = before;
        continue;
      }
      const end = splitLinks(text).at(-1);
      if (!end?.href) break;
      const head = text.slice(0, text.length - end.text.length);
      if (head) before.push({ ...last, text: head });
      const what = decide(end.href, hasWords(before));
      if (what === 'leave') break;
      if (what === 'pass') passed.unshift({ ...last, text: end.text });
      else kept = [...before, ...passed];
      taken ||= what === 'take';
    } else {
      if (!last.text.trim() || !isWrittenAddress(last.text, href)) break;
      const what = decide(href, hasWords(before));
      if (what === 'leave') break;
      if (what === 'pass') passed.unshift(last);
      else kept = [...before, ...passed];
      taken ||= what === 'take';
    }
    at = before;
  }
  return taken && saysNothing(kept) ? [] : kept;
}

/** Columns a line of a BBS post has when it was likely cut at the margin (80, less what quoting and long words leave). */
const FULL_LINE = 70;

const textOf = (line: readonly JSONNode[]) => line.map((n) => (n.type === 'text' ? (n.text ?? '') : '\uFFFC')).join('');

/**
 * Whether the BBS cut the address ending this line at its margin, the rest of it starting the next: alone, it would open
 * the wrong page.
 */
export const isCutAtMargin = (line: readonly JSONNode[], next: readonly JSONNode[] | undefined): boolean =>
  !!next && pttDisplayWidth(textOf(line).trimEnd()) >= FULL_LINE && /^(?!https?:|--|[=_*]{3})[\w~!$&'()*+,;=:@%/?#.-]/i.test(textOf(next));

/** Blocks inside one, or null when none of them shows anything, so a list has no bullet with nothing by it. */
function renderInside(node: JSONNode, ctx: RenderContext): ReactNode[] | null {
  const start = node.type === 'orderedList' ? Number(node.attrs?.start ?? 1) || 1 : null;
  const inside = (node.content ?? []).map((c, i) => renderBlock(c, i, ctx, start === null ? undefined : start + i));
  return inside.some((n) => n !== null) ? inside : null;
}

/**
 * Returns the set of `dcardQuotedPosts` post IDs whose URL appears inline inside `content`
 * so `EntrySheet` only renders non-inline structured `quotePost` items at the end of the post.
 */
export function collectInlineDcardQuotedPostIds(
  content: JSONNode | undefined | null,
  quotedPosts: readonly DcardQuotedPost[] | undefined | null,
): Set<string> {
  const out = new Set<string>();
  if (!content || !Array.isArray(quotedPosts) || !quotedPosts.length) return out;
  const knownIds = new Set(quotedPosts.map((q) => q.postId).filter(Boolean));
  if (!knownIds.size) return out;

  const checkUrl = (raw: string) => {
    const parsed = parseDcardPostUrl(raw);
    if (parsed && knownIds.has(parsed.postId)) out.add(parsed.postId);
  };
  const walk = (node: JSONNode | undefined) => {
    if (!node || node.type === 'codeBlock') return;
    if (node.type === 'text' && typeof node.text === 'string') {
      const linkMark = (node.marks ?? []).find((m) => m.type === 'link' && typeof m.attrs?.href === 'string');
      if (linkMark) {
        checkUrl(String(linkMark.attrs?.href ?? ''));
      } else {
        for (const part of splitLinks(node.text)) {
          if (part.href) checkUrl(part.href);
        }
      }
    }
    if (node.content?.length) {
      for (const child of node.content) walk(child);
    }
  };
  walk(content);
  return out;
}

function FeedCardLink({ id, label }: { id: string; label: string }) {
  const { target, locked } = useCardsSelect(
    (v) => ({ target: v.index.byId.get(id), locked: v.index.lockedCards.has(id) }),
    (a, b) => a.target === b.target && a.locked === b.locked,
  );
  const location = useLocation();
  if (locked) {
    return (
      <span className="card-link card-link--dead" title="This card is in a locked space">
        Locked
      </span>
    );
  }
  if (!target) {
    return (
      <span className="card-link card-link--dead" title="This card isn't shared with you">
        Not shared
      </span>
    );
  }
  if (target.deleted) {
    return (
      <span className="card-link card-link--dead" title="This card was deleted">
        {label}
      </span>
    );
  }
  return (
    <Link className="card-link" to={cardPath(target)} state={sheetState(location, target)}>
      {displayTitle(target)}
    </Link>
  );
}

function FeedInlineImage({
  src,
  rawHref,
  alt,
  allowHttpProxy = false,
  onOpen,
}: {
  src: string;
  rawHref: string;
  alt: string;
  allowHttpProxy?: boolean;
  onOpen: (src: string) => void;
}) {
  const { displaySrc, broken, onError } = useFeedImageSrc(src, { allowHttpProxy });
  if (broken || !displaySrc) {
    const fallback = safeHttpHref(rawHref) ?? src;
    return (
      <p className="feed-inline-img__fallback">
        <a href={fallback} target="_blank" rel="noopener noreferrer">
          {rawHref}
        </a>
      </p>
    );
  }
  const isSticker = isDcardStickerUrl(src);
  return (
    <figure className={`feed-inline-img${isSticker ? ' feed-inline-img--sticker' : ''}`}>
      <button
        type="button"
        className={`feed-inline-img__link feed-inline-img__btn${isSticker ? ' feed-inline-img__btn--sticker' : ''}`}
        aria-label={isSticker ? 'View sticker' : `View ${alt}`}
        onClick={(e) => {
          e.stopPropagation();
          onOpen(src);
        }}
      >
        <img
          src={displaySrc}
          alt={isSticker ? 'Dcard sticker' : alt}
          loading="lazy"
          referrerPolicy="no-referrer"
          className={`feed-inline-img__img${isSticker ? ' feed-inline-img__img--sticker' : ''}`}
          onError={onError}
        />
      </button>
    </figure>
  );
}

interface ExtractedInline {
  nodes: ReactNode[];
  images: { src: string; rawHref: string }[];
  videos: YouTubeEmbedInfo[];
  quotedPosts: DcardQuotedPost[];
  shortMedia: ParsedShortMediaLink[];
  hasVisibleText: boolean;
}

interface RenderContext {
  vaultId: string;
  postCreatedAt: number;
  autoLoadShortMedia: boolean;
  allowHttpProxy: boolean;
  feedImageSet: ReadonlySet<string>;
  seenImages: Set<string>;
  seenImageKeys: Set<string>;
  seenVideoIds: Set<string>;
  seenShortMediaUrls: Set<string>;
  quotedPostById: ReadonlyMap<string, DcardQuotedPost>;
  seenQuotedIds: Set<string>;
  /** The card key of a link, or null (`feedLinkCardKey`). */
  linkCardKey: (raw: string) => string | null;
  /** Whether a link shows as a photo, a video, a quoted post or short media instead of its address. */
  showsInPlace: (raw: string) => boolean;
  /** Links shown so far, as cards or in the text. */
  seenLinkKeys: Set<string>;
  isPtt: boolean;
  /** The line before ends in a colon, naming what comes next. */
  afterColon: boolean;
  /** How many more may be cards: none with link previews off. */
  linkCardsLeft: number;
  allowLinkPreviews: boolean;
  compactLinks: boolean;
  title: string;
  onOpenImage: (src: string) => void;
}

function renderInlineChildren(
  children: readonly JSONNode[] | undefined,
  ctx: RenderContext,
  keyPrefix: string,
): ExtractedInline {
  const nodes: ReactNode[] = [];
  const images: { src: string; rawHref: string }[] = [];
  const videos: YouTubeEmbedInfo[] = [];
  const quotedPosts: DcardQuotedPost[] = [];
  const shortMedia: ParsedShortMediaLink[] = [];
  let hasVisibleText = false;

  if (!children?.length) return { nodes, images, videos, quotedPosts, shortMedia, hasVisibleText };

  const noteTextLink = (href: string) => {
    const key = ctx.linkCardKey(href);
    if (key) ctx.seenLinkKeys.add(key);
  };

  const pushShortMedia = (sm: ParsedShortMediaLink) => {
    if (ctx.seenShortMediaUrls.has(sm.canonicalUrl)) return;
    ctx.seenShortMediaUrls.add(sm.canonicalUrl);
    shortMedia.push(sm);
  };

  const pushImage = (src: string, rawHref: string) => {
    const key = feedImageDedupeKey(src);
    if (ctx.seenImages.has(src) || (key && ctx.seenImageKeys.has(key))) return;
    ctx.seenImages.add(src);
    if (key) ctx.seenImageKeys.add(key);
    images.push({ src, rawHref });
  };

  const pushVideo = (yt: YouTubeEmbedInfo) => {
    if (ctx.seenVideoIds.has(yt.videoId)) return;
    ctx.seenVideoIds.add(yt.videoId);
    // Suppress duplicate YouTube thumbnail in bottom FeedMedia strip when the video itself is embedded inline.
    ctx.seenImageKeys.add(`ytimg:${yt.videoId}`);
    videos.push(yt);
  };

  const matchQuotedPost = (rawHref: string): DcardQuotedPost | null => {
    if (!ctx.quotedPostById.size) return null;
    const parsed = parseDcardPostUrl(rawHref);
    if (!parsed) return null;
    return ctx.quotedPostById.get(parsed.postId) ?? null;
  };

  const pushQuotedPost = (q: DcardQuotedPost) => {
    if (ctx.seenQuotedIds.has(q.postId)) return;
    ctx.seenQuotedIds.add(q.postId);
    quotedPosts.push(q);
  };

  children.forEach((child, idx) => {
    const k = `${keyPrefix}-${idx}`;
    if (child.type === 'hardBreak') {
      nodes.push(<br key={k} />);
      return;
    }
    if (child.type === 'cardLink') {
      const linkId = typeof child.attrs?.id === 'string' ? child.attrs.id : '';
      const linkLabel = typeof child.attrs?.label === 'string' && child.attrs.label.trim() ? child.attrs.label : 'Untitled';
      if (linkId) {
        hasVisibleText = true;
        nodes.push(<FeedCardLink key={k} id={linkId} label={linkLabel} />);
      }
      return;
    }
    if (child.type !== 'text' || typeof child.text !== 'string') return;
    const text = child.text;
    const marks = child.marks ?? [];
    const linkMark = marks.find((m) => m.type === 'link' && typeof m.attrs?.href === 'string');

    if (linkMark) {
      const rawHref = String(linkMark.attrs?.href ?? '');
      const labelTrim = text.trim();
      const imgSrc = resolveInlineImageUrl(rawHref, ctx.feedImageSet);
      const labelIsRawUrl =
        !labelTrim ||
        labelTrim === rawHref ||
        labelTrim === imgSrc ||
        resolveInlineImageUrl(labelTrim, ctx.feedImageSet) === imgSrc ||
        (!!imgSrc &&
          /^https?:\/\/(?:megapx-assets|megapx)\.dcard\.tw\//i.test(rawHref) &&
          /^(?:https?:\/\/)?(?:megapx-assets|megapx)\.dcard\.tw\b/i.test(labelTrim));
      if (imgSrc) {
        pushImage(imgSrc, rawHref);
        if (labelIsRawUrl) return;
      }
      const yt = !imgSrc ? parseYouTubeEmbed(rawHref) : null;
      if (yt) {
        pushVideo(yt);
        const labelIsYtUrl = !labelTrim || labelTrim === rawHref || parseYouTubeEmbed(labelTrim)?.videoId === yt.videoId;
        if (labelIsYtUrl) return;
      }
      const quoted = !imgSrc && !yt ? matchQuotedPost(rawHref) : null;
      if (quoted && !ctx.seenQuotedIds.has(quoted.postId)) {
        pushQuotedPost(quoted);
        const labelIsQuotedUrl =
          !labelTrim || labelTrim === rawHref || parseDcardPostUrl(labelTrim)?.postId === quoted.postId;
        if (labelIsQuotedUrl) return;
      }
      const sm = !imgSrc && !yt && !quoted ? parseShortMediaLink(rawHref) : null;
      if (sm) {
        pushShortMedia(sm);
        const labelIsShortUrl =
          !labelTrim ||
          labelTrim === rawHref ||
          labelTrim === sm.canonicalUrl ||
          parseShortMediaLink(labelTrim)?.canonicalUrl === sm.canonicalUrl;
        if (labelIsShortUrl) return;
      }

      const safe = safeHttpHref(rawHref);
      // Not one whose label shows nothing: written again, it's the first anyone sees.
      if (safe && /[^\s\p{Cf}]/u.test(text)) noteTextLink(safe);
      if (labelTrim) hasVisibleText = true;
      let inner: ReactNode = text;
      let pttClass = '';
      let pttToken = '';
      for (const m of marks) {
        if (m.type === 'bold') inner = <strong>{inner}</strong>;
        else if (m.type === 'italic') inner = <em>{inner}</em>;
        else if (m.type === 'code') inner = <code>{inner}</code>;
        else if (m.type === 'strike') inner = <s>{inner}</s>;
        else if (m.type === 'pttStyle') {
          const cls = pttStyleClassName(m.attrs);
          if (cls) {
            pttClass = cls;
            pttToken = pttStyleDataToken(m.attrs);
          }
        }
      }
      const linkNode = safe ? (
        <a key={k} href={safe} target="_blank" rel="noopener noreferrer">
          {inner}
        </a>
      ) : (
        <Fragment key={k}>{inner}</Fragment>
      );
      nodes.push(
        pttClass ? (
          <span key={k} className={pttClass} data-ptt-style={pttToken}>
            {linkNode}
          </span>
        ) : (
          linkNode
        ),
      );
      return;
    }

    // Plain text node: split out bare links and embed any bare image, YouTube, or referenced Dcard post URLs inline.
    const parts = splitLinks(text);
    const renderedParts: ReactNode[] = [];
    parts.forEach((part, pIdx) => {
      if (part.href) {
        const imgSrc = resolveInlineImageUrl(part.href, ctx.feedImageSet);
        if (imgSrc) {
          pushImage(imgSrc, part.href);
          return;
        }
        const yt = parseYouTubeEmbed(part.href);
        if (yt) {
          pushVideo(yt);
          return;
        }
        const quoted = matchQuotedPost(part.href);
        if (quoted && !ctx.seenQuotedIds.has(quoted.postId)) {
          pushQuotedPost(quoted);
          return;
        }
        const sm = parseShortMediaLink(part.href);
        if (sm) {
          pushShortMedia(sm);
          return;
        }
        const safe = safeHttpHref(part.href);
        if (safe) noteTextLink(safe);
        hasVisibleText = true;
        renderedParts.push(
          safe ? (
            <a key={`${k}-l${pIdx}`} href={safe} target="_blank" rel="noopener noreferrer">
              {part.text}
            </a>
          ) : (
            <Fragment key={`${k}-t${pIdx}`}>{part.text}</Fragment>
          ),
        );
      } else {
        if (part.text.trim()) hasVisibleText = true;
        renderedParts.push(<Fragment key={`${k}-p${pIdx}`}>{part.text}</Fragment>);
      }
    });

    if (!renderedParts.length) return;
    let wrapped: ReactNode = <Fragment key={k}>{renderedParts}</Fragment>;
    for (const m of marks) {
      if (m.type === 'bold') wrapped = <strong key={k}>{wrapped}</strong>;
      else if (m.type === 'italic') wrapped = <em key={k}>{wrapped}</em>;
      else if (m.type === 'code') wrapped = <code key={k}>{wrapped}</code>;
      else if (m.type === 'strike') wrapped = <s key={k}>{wrapped}</s>;
      else if (m.type === 'pttStyle') {
        const cls = pttStyleClassName(m.attrs);
        if (cls) {
          wrapped = (
            <span key={k} className={cls} data-ptt-style={pttStyleDataToken(m.attrs)}>
              {wrapped}
            </span>
          );
        }
      }
    }
    nodes.push(wrapped);
  });

  return { nodes, images, videos, quotedPosts, shortMedia, hasVisibleText };
}

/** Splits inline paragraph children into logical lines on both `hardBreak` nodes and literal `\n` characters. */
export function splitInlineLines(children: readonly JSONNode[] | undefined): JSONNode[][] {
  if (!children?.length) return [];
  const lines: JSONNode[][] = [[]];
  for (const child of children) {
    if (child.type === 'hardBreak') {
      lines.push([]);
      continue;
    }
    if (child.type === 'text' && typeof child.text === 'string' && /[\r\n]/.test(child.text)) {
      const parts = child.text.split(/\r\n?|\n/);
      parts.forEach((part, idx) => {
        if (idx > 0) lines.push([]);
        if (part) lines[lines.length - 1].push({ ...child, text: part });
      });
      continue;
    }
    lines[lines.length - 1].push(child);
  }
  return lines;
}

/** `number` is an item's own in its numbered list, for the rest to keep theirs when one shows nothing. */
function renderBlock(node: JSONNode, idx: number, ctx: RenderContext, number?: number): ReactNode {
  const key = `b-${idx}`;
  switch (node.type) {
    case 'paragraph': {
      // Split single-newline PTT/Markdown lines on `hardBreak` so inline images, YouTube embeds, and quoted Dcard posts
      // appear at their exact line positions without leaving trailing `<br><br>` gaps around stripped raw URLs.
      const lines = splitInlineLines(node.content);
      const segments: ReactNode[] = [];
      let pendingLines: ReactNode[] = [];
      let segIdx = 0;

      const flushPending = () => {
        if (!pendingLines.length) return;
        segments.push(
          <p key={`${key}-p-${segIdx++}`}>
            {pendingLines.map((lineNodes, lIdx) => (
              <Fragment key={lIdx}>
                {lIdx > 0 && <br />}
                {lineNodes}
              </Fragment>
            ))}
          </p>,
        );
        pendingLines = [];
      };

      lines.forEach((written, lIdx) => {
        const cards: string[] = [];
        const onThisLine = new Set<string>();
        let lineEnd = true;
        const line = takeLineEndLinks(written, (url, withWords) => {
          const linkKey = ctx.linkCardKey(url);
          if (!linkKey) return ctx.showsInPlace(url) ? 'pass' : 'leave';
          if (ctx.isPtt && lineEnd && isCutAtMargin(written, lines[lIdx + 1])) return 'leave';
          lineEnd = false;
          // Once each: one written again, or added at the end by its source, goes. Not from after words that name it.
          if (ctx.seenLinkKeys.has(linkKey)) return (withWords || ctx.afterColon) && !onThisLine.has(linkKey) ? 'leave' : 'take';
          if (ctx.linkCardsLeft === 0) return 'leave';
          onThisLine.add(linkKey);
          ctx.seenLinkKeys.add(linkKey);
          ctx.linkCardsLeft--;
          cards.unshift(url);
          return 'take';
        });
        const { nodes, images, videos, quotedPosts, shortMedia, hasVisibleText } = renderInlineChildren(
          line,
          ctx,
          `${key}-l${lIdx}`,
        );
        const said = textOf(line).trim();
        if (said || cards.length) ctx.afterColon = !cards.length && /[:：]$/.test(said);
        if (hasVisibleText) {
          pendingLines.push(<Fragment key={`ln-${lIdx}`}>{nodes}</Fragment>);
        }
        if (images.length || videos.length || quotedPosts.length || shortMedia.length || cards.length) {
          flushPending();
          images.forEach((img, i) => {
            segments.push(
              <FeedInlineImage
                key={`${key}-l${lIdx}-img-${i}`}
                src={img.src}
                rawHref={img.rawHref}
                alt={ctx.title ? `${ctx.title} image` : 'Post image'}
                allowHttpProxy={ctx.allowHttpProxy}
                onOpen={ctx.onOpenImage}
              />,
            );
          });
          videos.forEach((yt) => {
            segments.push(<FeedYouTubeEmbed key={`${key}-l${lIdx}-yt-${yt.videoId}`} embed={yt} />);
          });
          quotedPosts.forEach((q) => {
            segments.push(
              <DcardQuotedPostCard key={`${key}-l${lIdx}-q-${q.postId}`} quoted={q} vaultId={ctx.vaultId} inline />,
            );
          });
          shortMedia.forEach((sm) => {
            segments.push(
              <ShortMediaLinkCard
                key={`${key}-l${lIdx}-sm-${sm.canonicalUrl}`}
                link={sm}
                postCreatedAt={ctx.postCreatedAt}
                allowServerPreview={ctx.autoLoadShortMedia}
                autoLoad={ctx.autoLoadShortMedia}
              />,
            );
          });
          cards.forEach((url) => {
            segments.push(
              <div key={`${key}-l${lIdx}-link-${url}`} className="feed-reader-link">
                <LinkCard url={url} preview={ctx.allowLinkPreviews} compact={ctx.compactLinks} />
              </div>,
            );
          });
        }
      });
      flushPending();
      if (!segments.length) return null;
      return <Fragment key={key}>{segments}</Fragment>;
    }
    case 'heading': {
      const level = Number(node.attrs?.level ?? 3);
      const { nodes, images, videos, quotedPosts, shortMedia } = renderInlineChildren(node.content, ctx, key);
      const headingEl = level <= 2 ? <h3>{nodes}</h3> : <h4>{nodes}</h4>;
      return (
        <Fragment key={key}>
          {headingEl}
          {images.map((img, i) => (
            <FeedInlineImage
              key={`${key}-img-${i}`}
              src={img.src}
              rawHref={img.rawHref}
              alt={ctx.title ? `${ctx.title} image` : 'Post image'}
              allowHttpProxy={ctx.allowHttpProxy}
              onOpen={ctx.onOpenImage}
            />
          ))}
          {videos.map((yt) => (
            <FeedYouTubeEmbed key={`${key}-yt-${yt.videoId}`} embed={yt} />
          ))}
          {quotedPosts.map((q) => (
            <DcardQuotedPostCard key={`${key}-q-${q.postId}`} quoted={q} vaultId={ctx.vaultId} inline />
          ))}
          {shortMedia.map((sm) => (
            <ShortMediaLinkCard
              key={`${key}-sm-${sm.canonicalUrl}`}
              link={sm}
              postCreatedAt={ctx.postCreatedAt}
              allowServerPreview={ctx.autoLoadShortMedia}
              autoLoad={ctx.autoLoadShortMedia}
            />
          ))}
        </Fragment>
      );
    }
    case 'blockquote':
    case 'bulletList':
    case 'orderedList': {
      const inside = renderInside(node, ctx);
      if (!inside) return null;
      const Tag = ({ blockquote: 'blockquote', bulletList: 'ul', orderedList: 'ol' } as const)[node.type];
      return <Tag key={key}>{inside}</Tag>;
    }
    case 'listItem': {
      const inside = renderInside(node, ctx);
      return inside && (
        <li key={key} value={number}>
          {inside}
        </li>
      );
    }
    case 'codeBlock': {
      const codeText = (node.content ?? []).map((c) => (typeof c.text === 'string' ? c.text : '')).join('');
      return (
        <pre key={key}>
          <code>{codeText}</code>
        </pre>
      );
    }
    case 'horizontalRule':
      return <hr key={key} />;
    case 'image': {
      const rawSrc = typeof node.attrs?.src === 'string' ? node.attrs.src : '';
      const sm = parseShortMediaLink(rawSrc);
      if (sm) {
        if (ctx.seenShortMediaUrls.has(sm.canonicalUrl)) return null;
        ctx.seenShortMediaUrls.add(sm.canonicalUrl);
        return (
          <ShortMediaLinkCard
            key={key}
            link={sm}
            postCreatedAt={ctx.postCreatedAt}
            allowServerPreview={ctx.autoLoadShortMedia}
            autoLoad={ctx.autoLoadShortMedia}
          />
        );
      }
      if (isShortMediaHostedUrl(rawSrc)) return null;
      const imgSrc = resolveInlineImageUrl(rawSrc, ctx.feedImageSet) ?? cleanHttpUrl(rawSrc);
      const dedupeKey = imgSrc ? feedImageDedupeKey(imgSrc) : '';
      if (!imgSrc || ctx.seenImages.has(imgSrc) || (dedupeKey && ctx.seenImageKeys.has(dedupeKey))) return null;
      ctx.seenImages.add(imgSrc);
      if (dedupeKey) ctx.seenImageKeys.add(dedupeKey);
      const alt =
        typeof node.attrs?.alt === 'string' && node.attrs.alt.trim()
          ? node.attrs.alt
          : ctx.title
            ? `${ctx.title} image`
            : 'Post image';
      return (
        <FeedInlineImage
          key={key}
          src={imgSrc}
          rawHref={rawSrc}
          alt={alt}
          allowHttpProxy={ctx.allowHttpProxy}
          onOpen={ctx.onOpenImage}
        />
      );
    }
    default:
      if (node.content?.length) {
        return <Fragment key={key}>{(node.content ?? []).map((c, i) => renderBlock(c, i, ctx))}</Fragment>;
      }
      return null;
  }
}

/**
 * Clean read-only Feed Reader body: renders post prose with images, YouTube videos, and referenced Dcard posts
 * embedded directly inline where their URLs appear, followed by any genuinely distinct remaining enclosure images
 * (deduplicated by CDN image ID) and Drive-archived attachments.
 */
export function FeedReaderBody({
  card,
  content,
  preserveLineBreaks = false,
  autoLoadShortMedia = false,
}: {
  card: NoteCard | TodoCard;
  content: JSONNode;
  preserveLineBreaks?: boolean;
  autoLoadShortMedia?: boolean;
}) {
  const { keyring } = useServices();
  const viewOnly = useViewOnly();
  const displayPrefs = useDisplayPrefs();
  const linkStyle = previewFor(card.preview, displayPrefs).links;
  const { homeVault, isVaultLocked } = useCardsSelect(
    (v) => ({
      homeVault: v.vaults.find((x) => x.id === card.vaultId),
      isVaultLocked: v.locked.has(card.vaultId),
    }),
    (a, b) => a.homeVault === b.homeVault && a.isVaultLocked === b.isVaultLocked,
  );
  const allowHttpProxy = canProxyFeedImageForVault(homeVault, keyring.isEncrypted(card.vaultId));
  const allowLinkPreviews = canUnfurlFeedLinksForVault(homeVault, {
    viewOnly,
    isVaultLocked,
    isKeyringEncrypted: keyring.isEncrypted(card.vaultId),
  });
  const [viewingUrl, setViewingUrl] = useState<string | null>(null);
  const { renderedBlocks, embeddedUrls, embeddedKeys } = useMemo(() => {
    const rawFeedImages = card.feed?.images ?? [];
    const rawArchivedImages = card.feed?.archivedImages ?? [];
    const feedImageSet = new Set(
      [...rawFeedImages, ...rawArchivedImages]
        .filter((u): u is string => typeof u === 'string' && !!u)
        .map((u) => normalizePttImageUrl(u) ?? u)
        .filter(Boolean),
    );
    const effectiveContent =
      card.feed?.platform === 'ptt' && !preserveLineBreaks
        ? reflowPttDoc(content, { isImageUrl: (raw) => !!resolveInlineImageUrl(raw, feedImageSet) })
        : content;
    const seen = new Set<string>();
    const seenKeys = new Set<string>();
    for (const rawArchived of card.feed?.archivedImages ?? []) {
      if (typeof rawArchived !== 'string' || !rawArchived) continue;
      seen.add(rawArchived);
      const norm = normalizePttImageUrl(rawArchived) ?? rawArchived;
      seen.add(norm);
      const k = feedImageDedupeKey(rawArchived);
      if (k) seenKeys.add(k);
    }
    const quotedPostById = new Map<string, DcardQuotedPost>();
    if (Array.isArray(card.feed?.dcardQuotedPosts)) {
      for (const q of card.feed.dcardQuotedPosts) {
        if (q?.postId) quotedPostById.set(q.postId, q);
      }
    }
    const ctx: RenderContext = {
      vaultId: card.vaultId,
      postCreatedAt: card.createdAt,
      autoLoadShortMedia,
      allowHttpProxy,
      feedImageSet,
      seenImages: seen,
      seenImageKeys: seenKeys,
      seenVideoIds: new Set<string>(),
      seenShortMediaUrls: new Set<string>(),
      quotedPostById,
      seenQuotedIds: new Set<string>(),
      linkCardKey: (raw) => feedLinkCardKey(raw, { feedImageSet, quotedPostById, selfUrl: card.feed?.url }),
      showsInPlace: (raw) => showsInPlace(raw, { feedImageSet, quotedPostById }),
      seenLinkKeys: new Set<string>(),
      isPtt: card.feed?.platform === 'ptt',
      afterColon: false,
      linkCardsLeft: linkStyle === 'off' ? 0 : MAX_FEED_LINKS,
      allowLinkPreviews,
      compactLinks: linkStyle === 'compact',
      title: card.title,
      onOpenImage: setViewingUrl,
    };
    const blocks = (effectiveContent.content ?? []).map((node, idx) => renderBlock(node, idx, ctx));
    const excluded = new Set<string>(seen);
    for (const raw of rawFeedImages) {
      const norm = normalizePttImageUrl(raw) ?? raw;
      const key = feedImageDedupeKey(raw);
      if (seen.has(raw) || seen.has(norm) || (key && seenKeys.has(key))) {
        excluded.add(raw);
        excluded.add(norm);
      }
    }
    return { renderedBlocks: blocks, embeddedUrls: excluded, embeddedKeys: seenKeys };
  }, [
    content,
    card.vaultId,
    card.createdAt,
    allowHttpProxy,
    allowLinkPreviews,
    linkStyle,
    card.feed?.platform,
    card.feed?.url,
    card.feed?.images,
    card.feed?.archivedImages,
    card.feed?.dcardQuotedPosts,
    card.title,
    preserveLineBreaks,
    autoLoadShortMedia,
  ]);

  return (
    <div className="note-sheet__feed-body">
      <div className="feed-reader-prose">{renderedBlocks}</div>
      <FeedMedia card={card} excludeUrls={embeddedUrls} excludeKeys={embeddedKeys} />
      <AttachedPhotos card={card} includePureMedia />
      {viewingUrl && (
        <FeedPhotoLightbox card={card} startUrl={viewingUrl} allowHttpProxy={allowHttpProxy} onClose={() => setViewingUrl(null)} />
      )}
    </div>
  );
}
