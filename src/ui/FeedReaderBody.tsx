import { Fragment, useMemo, useState, type ReactNode } from 'react';
import { splitLinks } from '../domain/content';
import { resolveInlineImageUrl, stripImageUrlsFromExcerpt } from '../domain/feedDisplay';
import { safeHttpHref } from '../domain/feedParser';
import { normalizePttImageUrl } from '../domain/pttParser';
import { reflowPttDoc } from '../domain/pttReflow';
import { pttStyleClassName, pttStyleDataToken } from '../domain/pttStyle';
import type { JSONNode, NoteCard, TodoCard } from '../domain/types';
import { AttachedPhotos } from './Attachments';
import { FeedMedia } from './bubbles';
import { FeedPhotoLightbox } from './FeedPhotoLightbox';
import { useFeedImageSrc } from './useFeedImageSrc';

export { resolveInlineImageUrl, stripImageUrlsFromExcerpt };

function FeedInlineImage({
  src,
  rawHref,
  alt,
  onOpen,
}: {
  src: string;
  rawHref: string;
  alt: string;
  onOpen: (src: string) => void;
}) {
  const { displaySrc, broken, onError } = useFeedImageSrc(src);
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
  return (
    <figure className="feed-inline-img">
      <button
        type="button"
        className="feed-inline-img__link feed-inline-img__btn"
        aria-label={`View ${alt}`}
        onClick={(e) => {
          e.stopPropagation();
          onOpen(src);
        }}
      >
        <img
          src={displaySrc}
          alt={alt}
          loading="lazy"
          referrerPolicy="no-referrer"
          className="feed-inline-img__img"
          onError={onError}
        />
      </button>
    </figure>
  );
}

interface ExtractedInline {
  nodes: ReactNode[];
  images: { src: string; rawHref: string }[];
  hasVisibleText: boolean;
}

function renderInlineChildren(
  children: readonly JSONNode[] | undefined,
  feedImageSet: ReadonlySet<string>,
  seenImages: Set<string>,
  keyPrefix: string,
): ExtractedInline {
  const nodes: ReactNode[] = [];
  const images: { src: string; rawHref: string }[] = [];
  let hasVisibleText = false;

  if (!children?.length) return { nodes, images, hasVisibleText };

  const pushImage = (src: string, rawHref: string) => {
    if (seenImages.has(src)) return;
    seenImages.add(src);
    images.push({ src, rawHref });
  };

  children.forEach((child, idx) => {
    const k = `${keyPrefix}-${idx}`;
    if (child.type === 'hardBreak') {
      nodes.push(<br key={k} />);
      return;
    }
    if (child.type !== 'text' || typeof child.text !== 'string') return;
    const text = child.text;
    const marks = child.marks ?? [];
    const linkMark = marks.find((m) => m.type === 'link' && typeof m.attrs?.href === 'string');

    if (linkMark) {
      const rawHref = String(linkMark.attrs?.href ?? '');
      const imgSrc = resolveInlineImageUrl(rawHref, feedImageSet);
      const labelTrim = text.trim();
      const labelIsRawUrl =
        !labelTrim ||
        labelTrim === rawHref ||
        labelTrim === imgSrc ||
        resolveInlineImageUrl(labelTrim, feedImageSet) === imgSrc;
      if (imgSrc) {
        pushImage(imgSrc, rawHref);
        // Hide ugly raw image URL text when the image itself is embedded directly below.
        if (labelIsRawUrl) return;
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

    // Plain text node: split out bare links and embed any bare image URLs inline.
    const parts = splitLinks(text);
    const renderedParts: ReactNode[] = [];
    parts.forEach((part, pIdx) => {
      if (part.href) {
        const imgSrc = resolveInlineImageUrl(part.href, feedImageSet);
        if (imgSrc) {
          pushImage(imgSrc, part.href);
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

  return { nodes, images, hasVisibleText };
}

function splitInlineLines(children: readonly JSONNode[] | undefined): JSONNode[][] {
  if (!children?.length) return [];
  const lines: JSONNode[][] = [[]];
  for (const child of children) {
    if (child.type === 'hardBreak') {
      lines.push([]);
    } else {
      lines[lines.length - 1].push(child);
    }
  }
  return lines;
}

function renderBlock(
  node: JSONNode,
  idx: number,
  feedImageSet: ReadonlySet<string>,
  seenImages: Set<string>,
  title: string,
  onOpenImage: (src: string) => void,
): ReactNode {
  const key = `b-${idx}`;
  switch (node.type) {
    case 'paragraph': {
      // Split single-newline PTT/Markdown lines on `hardBreak` so inline images appear at their exact line positions
      // without leaving trailing `<br><br>` gaps around stripped image URLs.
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
        const { nodes, images, hasVisibleText } = renderInlineChildren(
          line,
          feedImageSet,
          seenImages,
          `${key}-l${lIdx}`,
        );
        if (hasVisibleText) {
          pendingLines.push(<Fragment key={`ln-${lIdx}`}>{nodes}</Fragment>);
        }
        if (images.length) {
          flushPending();
          images.forEach((img, i) => {
            segments.push(
              <FeedInlineImage
                key={`${key}-l${lIdx}-img-${i}`}
                src={img.src}
                rawHref={img.rawHref}
                alt={title ? `${title} image` : 'Post image'}
                onOpen={onOpenImage}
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
      const { nodes, images } = renderInlineChildren(node.content, feedImageSet, seenImages, key);
      const headingEl = level <= 2 ? <h3>{nodes}</h3> : <h4>{nodes}</h4>;
      return (
        <Fragment key={key}>
          {headingEl}
          {images.map((img, i) => (
            <FeedInlineImage
              key={`${key}-img-${i}`}
              src={img.src}
              rawHref={img.rawHref}
              alt={title ? `${title} image` : 'Post image'}
              onOpen={onOpenImage}
            />
          ))}
        </Fragment>
      );
    }
    case 'blockquote':
      return (
        <blockquote key={key}>
          {(node.content ?? []).map((c, i) => renderBlock(c, i, feedImageSet, seenImages, title, onOpenImage))}
        </blockquote>
      );
    case 'bulletList':
      return (
        <ul key={key}>
          {(node.content ?? []).map((c, i) => renderBlock(c, i, feedImageSet, seenImages, title, onOpenImage))}
        </ul>
      );
    case 'orderedList':
      return (
        <ol key={key}>
          {(node.content ?? []).map((c, i) => renderBlock(c, i, feedImageSet, seenImages, title, onOpenImage))}
        </ol>
      );
    case 'listItem':
      return (
        <li key={key}>
          {(node.content ?? []).map((c, i) => renderBlock(c, i, feedImageSet, seenImages, title, onOpenImage))}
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
      const imgSrc = resolveInlineImageUrl(rawSrc, feedImageSet) ?? safeHttpHref(rawSrc);
      if (!imgSrc || seenImages.has(imgSrc)) return null;
      seenImages.add(imgSrc);
      const alt = typeof node.attrs?.alt === 'string' && node.attrs.alt.trim() ? node.attrs.alt : title ? `${title} image` : 'Post image';
      return <FeedInlineImage key={key} src={imgSrc} rawHref={rawSrc} alt={alt} onOpen={onOpenImage} />;
    }
    default:
      if (node.content?.length) {
        return (
          <Fragment key={key}>
            {node.content.map((c, i) => renderBlock(c, i, feedImageSet, seenImages, title, onOpenImage))}
          </Fragment>
        );
      }
      return null;
  }
}

/**
 * Clean read-only Feed Reader body: renders post prose with images embedded directly inline where their URLs appear,
 * opening the app's native PhotoViewer across all photos in the entry on click, followed by any remaining external
 * enclosure images (not already inline) and Drive-archived attachments.
 */
export function FeedReaderBody({
  card,
  content,
  preserveLineBreaks = false,
}: {
  card: NoteCard | TodoCard;
  content: JSONNode;
  preserveLineBreaks?: boolean;
}) {
  const [viewingUrl, setViewingUrl] = useState<string | null>(null);
  const { renderedBlocks, embeddedUrls } = useMemo(() => {
    const rawFeedImages = card.feed?.images ?? [];
    const feedImageSet = new Set(
      rawFeedImages.map((u) => normalizePttImageUrl(u) ?? u).filter(Boolean),
    );
    const effectiveContent =
      card.feed?.platform === 'ptt' && !preserveLineBreaks
        ? reflowPttDoc(content, { isImageUrl: (raw) => !!resolveInlineImageUrl(raw, feedImageSet) })
        : content;
    const seen = new Set<string>();
    for (const rawArchived of card.feed?.archivedImages ?? []) {
      if (typeof rawArchived !== 'string' || !rawArchived) continue;
      seen.add(rawArchived);
      const norm = normalizePttImageUrl(rawArchived) ?? rawArchived;
      seen.add(norm);
    }
    const blocks = (effectiveContent.content ?? []).map((node, idx) =>
      renderBlock(node, idx, feedImageSet, seen, card.title, setViewingUrl),
    );
    const excluded = new Set<string>(seen);
    for (const raw of rawFeedImages) {
      const norm = normalizePttImageUrl(raw) ?? raw;
      if (seen.has(raw) || seen.has(norm)) {
        excluded.add(raw);
        excluded.add(norm);
      }
    }
    return { renderedBlocks: blocks, embeddedUrls: excluded };
  }, [content, card.feed?.platform, card.feed?.images, card.feed?.archivedImages, card.title, preserveLineBreaks]);

  return (
    <div className="note-sheet__feed-body">
      <div className="feed-reader-prose">{renderedBlocks}</div>
      <FeedMedia card={card} excludeUrls={embeddedUrls} />
      <AttachedPhotos card={card} includePureMedia />
      {viewingUrl && <FeedPhotoLightbox card={card} startUrl={viewingUrl} onClose={() => setViewingUrl(null)} />}
    </div>
  );
}
