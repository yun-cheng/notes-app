import { linkUrls, splitLinks } from './content';
import { canonicalFeedImageUrl, feedImageDedupeKey, resolveInlineImageUrl } from './feedDisplay';
import { sameLinkKey } from './linkAddress';
import { normalizePttImageUrl } from './pttParser';
import { isShortMediaDestructiveUrl, parseShortMediaLink } from './shortMediaLink';
import type { JSONNode, NoteCard, TodoCard } from './types';

type FeedSource = NonNullable<NoteCard['feed']>;

/** How many of an entry's links show as cards under its text. */
export const MAX_LINK_CARDS = 3;

/** One key for the addresses of one page, or of one shared photo. */
export function linkCardKey(url: string): string {
  const sm = parseShortMediaLink(url);
  return sm ? `sm:${sm.canonicalUrl}` : (sameLinkKey(url) ?? url);
}

const pictureSet = (images: readonly string[]) => new Set(images.map((u) => normalizePttImageUrl(u) ?? u).filter(Boolean));

/**
 * An entry's links to show as cards under its text, one page once however its address was shared. A feed post's photos
 * aren't among them, as they show as photos, nor are links that delete what they're to.
 */
export function linksToCard(card: Pick<NoteCard | TodoCard, 'title' | 'content' | 'feed'>): string[] {
  const pictures = [...(card.feed?.images ?? []), ...(card.feed?.archivedImages ?? [])];
  const set = pictureSet(pictures);
  const shown = new Set([...set].map(feedImageDedupeKey));
  const isShownPhoto = (url: string) => {
    if (!shown.size) return false;
    const image = resolveInlineImageUrl(url, set);
    return !!image && shown.has(feedImageDedupeKey(image));
  };
  const found = new Map<string, string>();
  const add = (url: string) => {
    const key = linkCardKey(url);
    if (!found.has(key) && !isShortMediaDestructiveUrl(url) && !isShownPhoto(url)) found.set(key, url);
  };
  // Single-line todos store their text in the title.
  for (const part of splitLinks(card.title ?? '')) if (part.href && parseShortMediaLink(part.href)) add(part.href);
  for (const url of linkUrls(card.content)) add(url);
  return [...found.values()];
}

/** What a preview writes before a list's item. */
const LIST_MARKER = /^(?:[•☐☑]|\d+\.)\s+/;

/** Whether a line is only addresses whose keys (`linkCardKey`) are in `carded`, so it needn't be written as well. */
export function isOnlyCardedLinks(line: string, carded: ReadonlySet<string>): boolean {
  if (!carded.size) return false;
  const parts = splitLinks(line.trim().replace(LIST_MARKER, ''));
  return parts.some((p) => p.href) && parts.every((p) => (p.href ? carded.has(linkCardKey(p.href)) : /^[\s.。,，;；!！]*$/.test(p.text)));
}

const MAX_ARCHIVED_URLS = 60;

/**
 * A feed post once photos of it (`savedUrls`) are saved: they're at its top as the entry's own (`nodes`), and no longer
 * among those shown from their site.
 */
export function withSavedPhotos(
  card: Pick<NoteCard | TodoCard, 'content' | 'feed'>,
  nodes: readonly JSONNode[],
  savedUrls: ReadonlySet<string>,
): { content: JSONNode; feed?: FeedSource } {
  const blocks = (card.content.content ?? []).filter((b) => !(b.type === 'paragraph' && !b.content?.length));
  const content: JSONNode = { type: 'doc', content: [...nodes, ...(blocks.length ? blocks : [{ type: 'paragraph' }])] };
  if (!card.feed) return { content };
  const images = card.feed.images ?? [];
  const set = pictureSet(images);
  const left = images.filter((u) => !savedUrls.has(u) && !savedUrls.has(canonicalFeedImageUrl(u, set) ?? u));
  const archived = new Set<string>(card.feed.archivedImages ?? []);
  for (const u of savedUrls) {
    const url = canonicalFeedImageUrl(u, set) ?? u;
    if (/^https?:\/\//.test(url)) archived.add(url);
  }
  const { images: _images, archivedImages: _archived, ...rest } = card.feed;
  const kept = [...archived].slice(-MAX_ARCHIVED_URLS);
  return { content, feed: { ...rest, ...(left.length ? { images: left } : {}), ...(kept.length ? { archivedImages: kept } : {}) } };
}

