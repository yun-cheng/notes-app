import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { applyFrozenFeedClusterOrder } from '../ui/feedSpaceSession';
import { DEFAULT_FEED_TASTE_PROFILE, groupAndRankFeedCards, type FeedCardAi, type FeedStoryCluster, type FeedTasteProfile } from './feedDigest';
import type { FeedPass } from './feedPasses';
import { decodeEmbedding } from './photoVision';
import type { CardFeedSource, NoteCard } from './types';

const PATH = resolve(dirname(fileURLToPath(import.meta.url)), '../../spec/vectors/feed-stories.json');

interface ProfileSpec extends Partial<Omit<FeedTasteProfile, 'sourceStats'>> {
  sourceStats?: Record<string, { a: number; b: number; elapsedDays: number }>;
}
interface Expected {
  id: string;
  headline: string;
  score: number;
  posts: { id: string; score: number; reasons: string[] }[];
  labels: string[];
  platforms: string[];
  exploratory: boolean;
}
interface Vectors {
  nowIso: string;
  cards: (Pick<NoteCard, 'id' | 'title'> & {
    body: string;
    ageHours: number;
    pinned?: boolean;
    feed: CardFeedSource;
    ai?: Omit<FeedCardAi, 'cardId' | 'vaultId' | 'lang' | 'updatedAt'>;
    vote?: -1 | 1;
    vector?: string;
  })[];
  profiles: Record<string, ProfileSpec>;
  cases: { name: string; profile: string; label?: string; highSignalOnly?: boolean; explore?: boolean; passes?: Record<string, FeedPass>; expected: Expected[] }[];
  keepingOrder: { profile: string; shown: string[]; expected: string[] };
  byTime: { profile: string; times: Record<string, number>; expected: string[] };
}

const spec = JSON.parse(readFileSync(PATH, 'utf8')) as Vectors;
const now = Date.parse(spec.nowIso);
const cards: NoteCard[] = spec.cards.map((c) => {
  const createdAt = now - c.ageHours * 3_600_000;
  return {
    id: c.id,
    vaultId: 'v-feeds',
    type: 'note',
    title: c.title,
    content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: c.body }] }] },
    tags: [],
    createdAt,
    updatedAt: createdAt,
    deleted: false,
    seq: 1,
    ...(c.pinned ? { pinnedAt: createdAt } : {}),
    feed: c.feed,
  };
});
const ai = new Map(
  spec.cards.flatMap((c) => (c.ai ? [[c.id, { ...c.ai, cardId: c.id, vaultId: 'v-feeds', lang: 'en', updatedAt: now }] as [string, FeedCardAi]] : [])),
);
const votes = new Map(spec.cards.flatMap((c) => (c.vote ? [[c.id, c.vote] as [string, -1 | 1]] : [])));
const embeddingsByCard = new Map(spec.cards.flatMap((c) => (c.vector ? [[c.id, decodeEmbedding(c.vector)!] as [string, Int8Array]] : [])));

function profile(name: string): FeedTasteProfile {
  const { sourceStats = {}, ...rest } = spec.profiles[name];
  return {
    ...DEFAULT_FEED_TASTE_PROFILE,
    ...rest,
    sourceStats: Object.fromEntries(
      Object.entries(sourceStats).map(([key, s]) => [key, { a: s.a, b: s.b, seenAt: now - s.elapsedDays * 86_400_000 }]),
    ),
  };
}

function rank(name: string, opts: { label?: string; highSignalOnly?: boolean; explore?: boolean; passes?: Record<string, FeedPass> } = {}) {
  return groupAndRankFeedCards(cards, ai, profile(name), votes, now, {
    filterLabel: opts.label,
    highSignalOnly: opts.highSignalOnly,
    exploreMode: opts.explore,
    embeddingsByCard,
    passes: new Map(Object.entries(opts.passes ?? {})),
  });
}

const shape = (c: FeedStoryCluster): Expected => ({
  id: c.id,
  headline: c.headline,
  score: c.score,
  posts: [c.primary, ...c.related].map((i) => ({ id: i.card.id, score: i.score, reasons: i.reasons.map((r) => r.text) })),
  labels: c.labels,
  platforms: c.platforms,
  exploratory: c.exploratory ?? false,
});

const byTime = (stories: FeedStoryCluster[], times: Record<string, number>) => {
  const time = (c: FeedStoryCluster) => Math.max(...[c.primary, ...c.related].map((i) => times[i.card.id] ?? 0));
  return [...stories].sort((a, b) => time(b) - time(a) || b.score - a.score || b.primary.card.createdAt - a.primary.card.createdAt);
};
const ids = (stories: FeedStoryCluster[]) => stories.map((c) => c.primary.card.id);

// After a wanted change to the ranking: WRITE_FEED_STORIES=1 npx vitest run src/domain/feedStoriesVectors.test.ts
if (process.env.WRITE_FEED_STORIES) {
  for (const c of spec.cases) c.expected = rank(c.profile, c).map(shape);
  spec.keepingOrder.expected = ids(applyFrozenFeedClusterOrder(rank(spec.keepingOrder.profile), spec.keepingOrder.shown));
  spec.byTime.expected = ids(byTime(rank(spec.byTime.profile), spec.byTime.times));
  writeFileSync(PATH, `${JSON.stringify(spec, null, 1)}\n`);
}

describe('feed stories (spec/vectors/feed-stories.json)', () => {
  it.each(spec.cases)('$name', (c) => {
    expect(c.expected.length).toBeGreaterThan(0);
    expect(rank(c.profile, c).map(shape)).toEqual(c.expected);
  });

  it('keeps the order first shown, with new stories after it', () => {
    const { profile: name, shown, expected } = spec.keepingOrder;
    expect(ids(applyFrozenFeedClusterOrder(rank(name), shown))).toEqual(expected);
  });

  it('goes by the latest time of any post in a story', () => {
    const { profile: name, times, expected } = spec.byTime;
    expect(ids(byTime(rank(name), times))).toEqual(expected);
  });
});
