import MiniSearch from 'minisearch';
import { cardText, pagesText, resolveTags, type CardIndex } from './cardIndex';
import { effectiveExpiresAt, isFeedCardSensitive, type VaultChatSettings } from './chatSettings';
import { displayTitle, mediaItems, storedPages, walk } from './content';
import { feedPlatformLabel } from './feedParser';
import { onEveryPage } from './library';
import type { PhotoVision } from './photoVision';
import type { Card } from './types';

import { tokenize } from './tokenize';
export { tokenize };

export interface SearchHit {
  card: Card;
  snippet: string;
}

export interface CardSearch {
  /** The cards with all its words; with `photos` false, not those that only have them in what AI read in a photo. */
  search(
    query: string,
    opts?: {
      photos?: boolean;
      vaultChats?: ReadonlyMap<string, VaultChatSettings | null | undefined>;
      now?: number;
      includeSensitive?: boolean;
    },
  ): SearchHit[];
}

const built = new WeakMap<CardIndex, { vision: ReadonlyMap<string, PhotoVision> | undefined; search: CardSearch }>();

/**
 * The search over an index's cards (and any recognized photo vision text, since 2026-12-07), made once for each index
 * and vision snapshot: indexing thousands of entries takes a while, so the search page, the command palette and a
 * page's search share it.
 */
export function buildSearch(index: CardIndex, vision?: ReadonlyMap<string, PhotoVision>): CardSearch {
  const effective = vision?.size ? vision : undefined;
  const cached = built.get(index);
  if (cached && cached.vision === effective) return cached.search;
  const search = makeSearch(index, effective);
  built.set(index, { vision: effective, search });
  return search;
}

const mediaIdsOf = new WeakMap<Card, string[]>();
const kindMaskOf = new WeakMap<Card, number>();

function cardMediaIds(card: Card): string[] {
  let ids = mediaIdsOf.get(card);
  if (!ids) {
    ids = card.type === 'tag' ? [] : onEveryPage(card, mediaItems).map((m) => m.id);
    mediaIdsOf.set(card, ids);
  }
  return ids;
}

function cardVisionText(card: Card, vision: ReadonlyMap<string, PhotoVision>): string {
  const ids = cardMediaIds(card);
  if (!ids.length) return '';
  const parts: string[] = [];
  for (const id of ids) {
    const v = vision.get(id);
    if (!v) continue;
    const text = [v.summary, v.labels.join(' '), v.ocr].filter(Boolean).join(' ');
    if (text) parts.push(text);
  }
  return parts.join(' ');
}

function cardTagNames(index: CardIndex, card: Card): string {
  if (!card.tags.length) return '';
  const resolved = resolveTags(index, card.tags);
  if (!resolved.length) return '';
  let out = resolved[0].title;
  for (let i = 1; i < resolved.length; i++) out += ` ${resolved[i].title}`;
  return out;
}

function makeSearch(index: CardIndex, vision?: ReadonlyMap<string, PhotoVision>): CardSearch {
  const engine = new MiniSearch<{ id: string; title: string; text: string; tags: string; feed: string; vision: string }>({
    fields: ['title', 'text', 'tags', 'feed', 'vision'],
    tokenize,
    searchOptions: { boost: { title: 3, tags: 2, feed: 1.5, vision: 1.2 }, prefix: true, fuzzy: 0.15, combineWith: 'AND', tokenize },
  });
  const texts = new Map<string, string>();
  const visions = new Map<string, string>();
  const now = Date.now();
  for (const card of index.live) {
    if (card.viewOnce || (card.expiresAt && card.expiresAt <= now)) continue;
    // Words on the pages behind a card's front are found too, plus any recognized photo descriptions/labels/OCR.
    const front = cardText(index, card);
    const back = pagesText(index, card);
    const text = front && back ? `${front} ${back}` : front || back;
    const visionText = vision ? cardVisionText(card, vision) : '';
    const feedText =
      card.type !== 'tag' && card.feed
        ? [card.feed.author, card.feed.source, feedPlatformLabel(card.feed.platform)].filter(Boolean).join(' ')
        : '';
    texts.set(card.id, text);
    if (visionText) visions.set(card.id, visionText);
    engine.add({ id: card.id, title: card.title, text, tags: cardTagNames(index, card), feed: feedText, vision: visionText });
  }

  return {
    search(query, { photos = true, vaultChats, now, includeSensitive = false } = {}) {
      if (!query.trim()) return [];
      const searchNow = now ?? Date.now();
      return engine.search(query, photos ? {} : { fields: ['title', 'text', 'tags', 'feed'] }).flatMap((r) => {
        const card = index.byId.get(String(r.id));
        if (!card || card.viewOnce) return [];
        const chat = vaultChats?.get(card.vaultId);
        const exp = vaultChats ? effectiveExpiresAt(card, chat) : (card.expiresAt ?? null);
        if (exp !== null && exp <= searchNow) return [];
        if (!includeSensitive && card.type !== 'tag' && isFeedCardSensitive(card.feed, chat?.feed)) return [];
        const body = texts.get(card.id) ?? '';
        const vis = visions.get(card.id) ?? '';
        const matchedVision = !!vis && Object.values(r.match).some((fields) => fields.includes('vision')) && !Object.values(r.match).some((fields) => fields.includes('text'));
        const previewBody = matchedVision ? vis : dedupLeadingTitle(card, body);
        return [{ card, snippet: matchedVision ? `In photo: ${snippet(previewBody, r.terms)}` : snippet(previewBody, r.terms) }];
      });
    },
  };
}

/**
 * Strips the leading line from an untitled card's body preview when `displayTitle` already shows it in full,
 * avoiding verbatim line-1 repetition underneath the title in search and card rows.
 */
export function dedupLeadingTitle(card: Card, body: string): string {
  if (!body || card.title.trim()) return body;
  const lead = displayTitle(card);
  if (!lead || lead.endsWith('…')) return body;
  if (body === lead) return '';
  if (body.startsWith(lead) && /\s/.test(body[lead.length])) {
    return body.slice(lead.length).trimStart();
  }
  return body;
}

const SNAP_WINDOW = 20;
const REGEX_META = /[.*+?^${}()|[\]\\]/g;

/**
 * Extracts a readable excerpt around the earliest matched term, snapping left and right edges to nearby
 * whitespace so words aren't sliced mid-word while keeping CJK / spaceless text safe.
 */
export function snippet(text: string, terms: string[], width = 140): string {
  if (!text) return '';
  // Match directly against `text` via case-insensitive RegExp so case-folding expansions
  // (e.g. Turkish `İ` -> `i\u0307`) never shift slice indices past `text.length`.
  let at = -1;
  let matchLen = 0;
  for (const term of terms) {
    if (!term) continue;
    const match = new RegExp(term.replace(REGEX_META, '\\$&'), 'i').exec(text);
    if (match && (at < 0 || match.index < at)) {
      at = match.index;
      matchLen = match[0].length;
    }
  }
  const hasMatch = at >= 0;
  const anchor = hasMatch ? at : 0;
  const leadIn = Math.min(40, Math.floor(width / 3));

  let start = Math.max(0, anchor - leadIn);
  if (start > 0) {
    if (!/\s/.test(text[start - 1])) {
      // Mid-word cut on the left: step forward to the next whitespace within SNAP_WINDOW without crossing the match.
      const limit = Math.min(start + SNAP_WINDOW, anchor);
      let ws = -1;
      for (let i = start; i < limit; i++) {
        if (/\s/.test(text[i])) {
          ws = i;
          break;
        }
      }
      if (ws >= 0) {
        let next = ws;
        while (next < anchor && /\s/.test(text[next])) next++;
        if (next <= anchor) start = next;
      }
    } else {
      while (start < anchor && /\s/.test(text[start])) start++;
    }
  }

  let end = Math.min(text.length, start + width);
  if (end < text.length) {
    const minEnd = hasMatch ? Math.min(end, anchor + matchLen) : start;
    if (end > minEnd && !/\s/.test(text[end - 1]) && !/\s/.test(text[end])) {
      // Mid-word cut on the right: step back to the last whitespace within SNAP_WINDOW without chopping the match.
      const floor = Math.max(minEnd, end - SNAP_WINDOW);
      for (let i = end - 1; i >= floor; i--) {
        if (/\s/.test(text[i])) {
          end = i;
          break;
        }
      }
    }
    while (end > minEnd && /\s/.test(text[end - 1])) end--;
  }

  // Avoid splitting UTF-16 surrogate pairs at slice boundaries.
  if (start > 0 && start < text.length) {
    const code = text.charCodeAt(start);
    if (code >= 0xdc00 && code <= 0xdfff) start--;
  }
  if (end > start && end < text.length) {
    const code = text.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end--;
  }

  const body = text.slice(start, end).trim();
  if (!body) return '';
  return `${start > 0 ? '…' : ''}${body}${end < text.length ? '…' : ''}`;
}

export type SearchKind = 'all' | 'note' | 'todo' | 'photo' | 'link' | 'file' | 'tag';

export const KIND_PHOTO = 1;
export const KIND_LINK = 2;
export const KIND_FILE = 4;
const KIND_ALL_CONTENT = KIND_PHOTO | KIND_LINK | KIND_FILE;
const URL_IN_TEXT = /\bhttps?:\/\/[^\s<>"']*[^\s<>"'.,;:!?)\]}]/;

export function recentSearchesKey(accountId: string): string {
  return `notes-app:recent-searches:${accountId}`;
}

export function cardKindMask(card: Card): number {
  const cached = kindMaskOf.get(card);
  if (cached !== undefined) return cached;
  if (card.type === 'tag') {
    kindMaskOf.set(card, 0);
    return 0;
  }
  let mask = 0;
  if (card.feed?.images?.length) mask |= KIND_PHOTO;
  if (card.feed?.url) mask |= KIND_LINK;
  for (const page of [card.content, ...storedPages(card)]) {
    if (!page) continue;
    walk(page, (n) => {
      if (mask === KIND_ALL_CONTENT) return;
      if (n.type === 'photo' && typeof n.attrs?.id === 'string') {
        mask |= KIND_PHOTO;
      } else if (n.type === 'file' && typeof n.attrs?.id === 'string') {
        mask |= KIND_FILE;
        // Videos are stored as file nodes but also belong under Photos.
        if (typeof n.attrs.mime === 'string' && n.attrs.mime.startsWith('video/')) mask |= KIND_PHOTO;
      } else if (n.type === 'text' && !(mask & KIND_LINK)) {
        const hasLinkMark = n.marks?.some((m) => m.type === 'link' && typeof m.attrs?.href === 'string' && /^https?:\/\//i.test(m.attrs.href));
        if (hasLinkMark || (n.text && URL_IN_TEXT.test(n.text))) mask |= KIND_LINK;
      }
    });
    if (mask === KIND_ALL_CONTENT) break;
  }
  kindMaskOf.set(card, mask);
  return mask;
}

export function matchesKindMask(card: Card, mask: number, kind: SearchKind): boolean {
  switch (kind) {
    case 'all': return true;
    case 'note': return card.type === 'note';
    case 'todo': return card.type === 'todo';
    case 'tag': return card.type === 'tag';
    case 'photo': return (mask & KIND_PHOTO) !== 0;
    case 'link': return (mask & KIND_LINK) !== 0;
    case 'file': return (mask & KIND_FILE) !== 0;
  }
}
