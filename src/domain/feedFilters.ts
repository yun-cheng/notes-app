import { isFeedSourceKeySensitive, type SpaceFeedSettings } from './chatSettings';
import { plainText } from './content';
import { feedSourceKey, formatFeedSourceKeyLabel } from './feedAdaptive';
import { FEED_PLATFORMS } from './feedParser';
import type { CardFeedSource, FeedPlatform, NoteCard, TodoCard } from './types';

/**
 * Subgroup / category filter scoped to an optional board/source key so `Stock › 新聞`
 * is strictly distinct from `Gossiping › 新聞`.
 */
export interface FeedCategoryFilter {
  category: string;
  /** Canonical source key (e.g. `ptt:stock`); when set, only posts from that board/source match. */
  sourceKey?: string;
}

export interface FeedSourceChoice {
  key: string;
  label: string;
  count?: number;
}

/** Drops "PTT " or "Dcard " from a board's name in a space already named after that site. */
function withoutSpacePlatform(label: string, spaceLow: string): string {
  const site = ['ptt', 'dcard'].find((s) => spaceLow.startsWith(s) && label.toLowerCase().startsWith(`${s} `));
  return site ? label.slice(site.length + 1) : label;
}

/** The Source chip's choices in one space: up to 50 boards that have posts, the most first. */
export function feedSourceChoices(
  feeds: Iterable<CardFeedSource | null | undefined>,
  spaceName: string | undefined,
  settings: SpaceFeedSettings | undefined,
): FeedSourceChoice[] {
  const counts = new Map<string, number>();
  for (const feed of feeds) {
    const key = feedSourceKey(feed);
    if (key) counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const spaceLow = spaceName?.trim().toLowerCase() ?? '';
  return [...counts]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 50)
    .map(([key, count]) => {
      const label = withoutSpacePlatform(formatFeedSourceKeyLabel(key) || key, spaceLow);
      return { key, label: isFeedSourceKeySensitive(key, settings) ? `${label} · Sensitive` : label, count };
    });
}

/** The Platform chip's choices over all feeds, always in the same order. */
export function feedPlatformChoices(present: ReadonlySet<FeedPlatform>): FeedSourceChoice[] {
  return FEED_PLATFORMS.filter((p) => present.has(p.id)).map((p) => ({ key: p.id, label: p.label }));
}

/** Sanitizes a clicked or URL-provided Dcard `#tag` / topic name (returns empty string when invalid). */
export function normalizeFeedTopic(raw: string | null | undefined): string {
  const clean = (raw ?? '')
    .replace(/^[#＃]+/, '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .slice(0, 40);
  if (!clean || clean === '.' || clean === '..' || clean.includes('/') || clean.includes('\\')) return '';
  return clean;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Returns true when a feed post carries the active `#tag` in its native `dcardTopics` or standalone `#tag` text. */
export function matchesFeedTopicFilter(
  topic: string | null | undefined,
  card: Pick<NoteCard | TodoCard, 'title' | 'content' | 'feed'>,
): boolean {
  const clean = normalizeFeedTopic(topic);
  if (!clean) return true;
  const low = clean.toLowerCase();
  const topics = card.feed?.dcardTopics ?? [];
  if (topics.some((t) => t.trim().toLowerCase() === low)) return true;
  const hay = `${card.title} ${plainText(card.content)}`.toLowerCase();
  // Require start/whitespace before `#`/`＃` and non-word/non-CJK boundary after so `#ai` doesn't match `#airbnb` or `https://example.com/#aim`.
  const re = new RegExp(`(?:^|[\\s(\\[「『（【,，、。!！?？:：;；])[#＃]${escapeRegExp(low)}(?=$|[\\s)\\]」』）】#＃,，、。!！?？:：;；])`);
  return re.test(hay);
}

/** Returns true when a post's `(category, sourceKey)` matches the active `FeedCategoryFilter`. */
export function matchesFeedCategoryFilter(
  filter: FeedCategoryFilter | null | undefined,
  category: string | null | undefined,
  sourceKey: string | null | undefined,
): boolean {
  if (!filter) return true;
  if (!category || category !== filter.category) return false;
  if (!filter.sourceKey) return true;
  return !!sourceKey && sourceKey === filter.sourceKey;
}

/** Formats the active category filter chip label (`Stock › 新聞` in multi-board views, or `新聞` inside a single-board space). */
export function formatFeedCategoryFilterLabel(
  filter: FeedCategoryFilter,
  currentSpaceName?: string | null,
): string {
  if (!filter.sourceKey) return filter.category;
  const boardLabel = formatFeedSourceKeyLabel(filter.sourceKey) || filter.sourceKey;
  const spaceLow = (currentSpaceName ?? '').trim().toLowerCase();
  const boardLow = boardLabel.toLowerCase();
  if (spaceLow && (spaceLow === boardLow || spaceLow === boardLow.replace(/^(?:ptt|dcard)\s+/i, ''))) {
    return filter.category;
  }
  return `${withoutSpacePlatform(boardLabel, spaceLow)} › ${filter.category}`;
}

export type FeedGenderFilter = '' | 'M' | 'F' | 'other';

/** Sanitizes a URL-provided Dcard author gender filter value (`M` | `F` | `other`, or `''` for all). */
export function normalizeFeedGenderFilter(raw: string | null | undefined): FeedGenderFilter {
  const clean = (raw ?? '').trim();
  if (clean === 'M' || clean === 'm') return 'M';
  if (clean === 'F' || clean === 'f') return 'F';
  if (clean.toLowerCase() === 'other' || clean === 'D' || clean === 'd') return 'other';
  return '';
}

/** Matches a Dcard post's author gender against the active `FeedGenderFilter`. */
export function matchesFeedGenderFilter(
  filter: FeedGenderFilter,
  card: Pick<NoteCard | TodoCard, 'feed'>,
): boolean {
  if (!filter) return true;
  if (card.feed?.platform !== 'dcard') return false;
  const g = card.feed.dcardAuthorGender;
  if (filter === 'M') return g === 'M';
  if (filter === 'F') return g === 'F';
  return g === 'D' || !g;
}
