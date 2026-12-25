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
import { normalizePttImageUrl } from '../domain/pttParser';
import { reflowPttDoc } from '../domain/pttReflow';
import { pttStyleClassName, pttStyleDataToken } from '../domain/pttStyle';
import {
  isShortMediaDestructiveUrl,
  isShortMediaHostedUrl,
  parseShortMediaLink,
  type ParsedShortMediaLink,
} from '../domain/shortMediaLink';
import type { DcardQuotedPost, JSONNode, NoteCard, TodoCard, Vault } from '../domain/types';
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

export const MAX_FEED_LINKS = 4;

/** Canonical deduplication key for comparing feed links (ignores scheme, leading `www.`, trailing slash, and `#hash`). */
export function normalizeFeedLinkKey(raw: string): string | null {
  const safe = safeHttpHref(raw);
  if (!safe) return null;
  try {
    const u = new URL(safe);
    const host = u.hostname.toLowerCase().replace(/^www\./, '');
    const path = u.pathname.replace(/\/+$/, '') || '/';
    return `${host}${u.port ? `:${u.port}` : ''}${path}${u.search}`;
  } catch {
    return null;
  }
}

/**
 * Fail-closed gate for sending feed post URLs to `/api/unfurl`: matches normal-space `Attachments.tsx`
 * plus `viewOnly` and hidden/PIN guards so private, encrypted, locked, withheld, or anonymous views never leak URLs.
 */
export function canUnfurlFeedLinksForVault(
  vault: Vault | null | undefined,
  opts: { viewOnly?: boolean; isVaultLocked?: boolean; isKeyringEncrypted?: boolean } = {},
): boolean {
  if (opts.viewOnly || opts.isVaultLocked || opts.isKeyringEncrypted || !vault) return false;
  if (vault.encryption || vault.withheld || vault.hidden || vault.lock === 'pin' || vault.pin || vault.members_need_pin) {
    return false;
  }
  return true;
}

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

/**
 * Extracts ordinary public web URLs from a feed post body for `<LinkCard>` unfurl previews,
 * skipping URLs already rendered inline as images, YouTube videos, Dcard quoted posts, or short-media cards,
 * as well as code blocks, non-public/non-default-port URLs, and the post's own canonical `selfUrl`.
 */
export function extractFeedPreviewLinks(
  content: JSONNode | undefined | null,
  opts: {
    feedImageSet?: ReadonlySet<string>;
    quotedPostById?: ReadonlyMap<string, DcardQuotedPost>;
    selfUrl?: string | null;
  } = {},
): string[] {
  if (!content) return [];
  const feedImageSet = opts.feedImageSet ?? new Set<string>();
  const quotedPostById = opts.quotedPostById ?? new Map<string, DcardQuotedPost>();
  const selfKey = opts.selfUrl ? normalizeFeedLinkKey(opts.selfUrl) : null;
  const selfDcardPostId = opts.selfUrl ? (parseDcardPostUrl(opts.selfUrl)?.postId ?? null) : null;
  const seenKeys = new Set<string>();
  const out: string[] = [];

  const consider = (raw: string) => {
    if (!raw) return;
    if (resolveInlineImageUrl(raw, feedImageSet)) return;
    if (parseYouTubeEmbed(raw)) return;
    const parsedDcard = parseDcardPostUrl(raw);
    if (parsedDcard && (quotedPostById.has(parsedDcard.postId) || (selfDcardPostId && parsedDcard.postId === selfDcardPostId))) {
      return;
    }
    if (parseShortMediaLink(raw)) return;
    const safe = safeHttpHref(raw);
    if (!safe || !isPreviewableFeedLinkUrl(safe)) return;
    const key = normalizeFeedLinkKey(safe);
    if (!key || key === selfKey || seenKeys.has(key)) return;
    seenKeys.add(key);
    out.push(safe);
  };

  const walk = (node: JSONNode | undefined) => {
    if (!node || node.type === 'codeBlock') return;
    if (node.type === 'text' && typeof node.text === 'string') {
      const linkMark = (node.marks ?? []).find((m) => m.type === 'link' && typeof m.attrs?.href === 'string');
      if (linkMark) {
        consider(String(linkMark.attrs?.href ?? ''));
      } else {
        for (const part of splitLinks(node.text)) {
          if (part.href) consider(part.href);
        }
      }
      return;
    }
    if (node.content?.length) {
      for (const child of node.content) walk(child);
    }
  };
  walk(content);
  return out;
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

function renderBlock(node: JSONNode, idx: number, ctx: RenderContext): ReactNode {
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

      lines.forEach((line, lIdx) => {
        const { nodes, images, videos, quotedPosts, shortMedia, hasVisibleText } = renderInlineChildren(
          line,
          ctx,
          `${key}-l${lIdx}`,
        );
        if (hasVisibleText) {
          pendingLines.push(<Fragment key={`ln-${lIdx}`}>{nodes}</Fragment>);
        }
        if (images.length || videos.length || quotedPosts.length || shortMedia.length) {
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
      return (
        <blockquote key={key}>
          {(node.content ?? []).map((c, i) => renderBlock(c, i, ctx))}
        </blockquote>
      );
    case 'bulletList':
      return (
        <ul key={key}>
          {(node.content ?? []).map((c, i) => renderBlock(c, i, ctx))}
        </ul>
      );
    case 'orderedList':
      return (
        <ol key={key}>
          {(node.content ?? []).map((c, i) => renderBlock(c, i, ctx))}
        </ol>
      );
    case 'listItem':
      return (
        <li key={key}>
          {(node.content ?? []).map((c, i) => renderBlock(c, i, ctx))}
        </li>
      );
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
  const { renderedBlocks, embeddedUrls, embeddedKeys, previewLinks } = useMemo(() => {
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
      title: card.title,
      onOpenImage: setViewingUrl,
    };
    const blocks = (effectiveContent.content ?? []).map((node, idx) => renderBlock(node, idx, ctx));
    const links = extractFeedPreviewLinks(effectiveContent, {
      feedImageSet,
      quotedPostById,
      selfUrl: card.feed?.url,
    });
    const excluded = new Set<string>(seen);
    for (const raw of rawFeedImages) {
      const norm = normalizePttImageUrl(raw) ?? raw;
      const key = feedImageDedupeKey(raw);
      if (seen.has(raw) || seen.has(norm) || (key && seenKeys.has(key))) {
        excluded.add(raw);
        excluded.add(norm);
      }
    }
    return { renderedBlocks: blocks, embeddedUrls: excluded, embeddedKeys: seenKeys, previewLinks: links };
  }, [
    content,
    card.vaultId,
    card.createdAt,
    allowHttpProxy,
    card.feed?.platform,
    card.feed?.url,
    card.feed?.images,
    card.feed?.archivedImages,
    card.feed?.dcardQuotedPosts,
    card.title,
    preserveLineBreaks,
    autoLoadShortMedia,
  ]);

  const shownPreviewLinks = linkStyle === 'off' ? [] : previewLinks.slice(0, MAX_FEED_LINKS);
  const extraLinkCount = linkStyle === 'off' ? 0 : Math.max(0, previewLinks.length - MAX_FEED_LINKS);

  return (
    <div className="note-sheet__feed-body">
      <div className="feed-reader-prose">{renderedBlocks}</div>
      {shownPreviewLinks.length > 0 && (
        <div className="feed-reader-links" aria-label="Link previews">
          {shownPreviewLinks.map((url) => (
            <LinkCard key={url} url={url} preview={allowLinkPreviews} compact={linkStyle === 'compact'} />
          ))}
          {extraLinkCount > 0 && (
            <span className="attachments__more">
              and {extraLinkCount} more {extraLinkCount === 1 ? 'link' : 'links'}
            </span>
          )}
        </div>
      )}
      <FeedMedia card={card} excludeUrls={embeddedUrls} excludeKeys={embeddedKeys} />
      <AttachedPhotos card={card} includePureMedia />
      {viewingUrl && (
        <FeedPhotoLightbox card={card} startUrl={viewingUrl} allowHttpProxy={allowHttpProxy} onClose={() => setViewingUrl(null)} />
      )}
    </div>
  );
}
