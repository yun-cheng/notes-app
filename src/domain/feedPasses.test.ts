import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { DEFAULT_FEED_TASTE_PROFILE, groupAndRankFeedCards, type FeedCardAi } from './feedDigest';
import { feedCommentCount, feedPassPenalty, isFeedPassRevived, type FeedPass } from './feedPasses';
import type { CardFeedSource, NoteCard } from './types';

const NOW = Date.parse('2026-12-30T12:00:00Z');
const HOUR = 3_600_000;

const post = (id: string, extra: Partial<NoteCard> = {}, hoursAgo = 1): NoteCard => ({
  id,
  type: 'note',
  vaultId: 'v1',
  title: `${id} title`,
  content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: `Body ${id}` }] }] },
  tags: [],
  createdAt: NOW - hoursAgo * HOUR,
  updatedAt: NOW - hoursAgo * HOUR,
  deleted: false,
  seq: 1,
  feed: { platform: 'x', externalId: id, author: `@${id}` },
  ...extra,
});

const ai = (cardId: string, quality: number, clusterKey = ''): FeedCardAi => ({
  cardId,
  vaultId: 'v1',
  lang: 'en',
  labels: [cardId],
  summary: `Summary ${cardId}`,
  clusterKey,
  clusterTitle: clusterKey,
  kind: 'news',
  quality,
  entities: [],
  updatedAt: 1,
});

const NO_SERENDIPITY = { ...DEFAULT_FEED_TASTE_PROFILE, serendipity: 0 };
const passed = (times: number, comments: number | null = null): FeedPass => ({ times, comments });

function rank(cards: NoteCard[], qualities: Record<string, number>, passes: Record<string, FeedPass>, votes: Record<string, -1 | 0 | 1> = {}) {
  const map = new Map(cards.map((c) => [c.id, ai(c.id, qualities[c.id] ?? 3)]));
  return groupAndRankFeedCards(cards, map, NO_SERENDIPITY, new Map(Object.entries(votes)), NOW, { passes: new Map(Object.entries(passes)) });
}
const ids = (clusters: ReturnType<typeof rank>) => clusters.map((c) => c.primary.card.id);

const vectors = JSON.parse(readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../../spec/vectors/feed-passes.json'), 'utf8')) as {
  cases: { name: string; pass: FeedPass; feed: CardFeedSource; expected: { delta: number; text: string } | null }[];
};

describe('feedPassPenalty (spec/vectors/feed-passes.json)', () => {
  it.each(vectors.cases)('$name', (c) => {
    expect(feedPassPenalty(c.pass, c.feed)).toEqual(c.expected);
  });
});

describe('feedPassPenalty', () => {
  it('takes more off each time, up to three', () => {
    const deltas = [1, 2, 3, 9].map((times) => feedPassPenalty(passed(times), undefined)?.delta ?? 0);
    expect(deltas[0]).toBeLessThan(0);
    expect(deltas[1]).toBeLessThan(deltas[0]);
    expect(deltas[2]).toBeLessThan(deltas[1]);
    expect(deltas[3]).toBe(deltas[2]);
    expect(feedPassPenalty(undefined, undefined)).toBeNull();
    expect(feedPassPenalty(passed(0), undefined)).toBeNull();
  });

  it('counts one pass fewer once many comments came', () => {
    const feed = (dcardCommentCount: number) => ({ platform: 'dcard', externalId: 'd', dcardCommentCount }) as const;
    expect(feedPassPenalty(passed(1, 10), feed(29))?.text).toBe('Scrolled past once');
    expect(feedPassPenalty(passed(1, 10), feed(30))).toBeNull();
    expect(feedPassPenalty(passed(2, 10), feed(30))?.text).toBe('Scrolled past once');
  });

  it('asks for half as many again on a busy post, and never guesses without counts', () => {
    expect(isFeedPassRevived(passed(1, 200), 299)).toBe(false);
    expect(isFeedPassRevived(passed(1, 200), 300)).toBe(true);
    expect(isFeedPassRevived(passed(1, null), 500)).toBe(false);
    expect(isFeedPassRevived(passed(1, 5), null)).toBe(false);
    expect(isFeedPassRevived(passed(1, 50), 3)).toBe(false);
  });

  it('reads the comment count a source gives', () => {
    expect(feedCommentCount({ platform: 'ptt', externalId: 'p', pttCommentCount: 0 })).toBe(0);
    expect(feedCommentCount({ platform: 'x', externalId: 'x' })).toBeNull();
    expect(feedCommentCount(undefined)).toBeNull();
  });
});

describe('ranking posts that were scrolled past', () => {
  it('puts a post passed once below one like it, but still above a poorer one', () => {
    const cards = [post('a'), post('b'), post('poor')];
    const qualities = { a: 3, b: 3, poor: 1 };
    expect(ids(rank(cards, qualities, { a: passed(1) }))).toEqual(['b', 'a', 'poor']);
    expect(ids(rank(cards, qualities, { a: passed(2) }))).toEqual(['b', 'poor', 'a']);
  });

  it('puts one passed three times below all that is unseen, and keeps it in the list', () => {
    const cards = [post('best'), post('old', {}, 24 * 6), post('poor')];
    expect(ids(rank(cards, { best: 5, old: 2, poor: 1 }, { best: passed(3) }))).toEqual(['poor', 'old', 'best']);
  });

  it('says so under the score', () => {
    const [top] = rank([post('a')], {}, { a: passed(2) });
    expect(top.primary.reasons.map((r) => r.text)).toContain('Scrolled past twice');
    expect(top.score).toBe(top.primary.score);
  });

  it('says so even with bigger reasons beside it', () => {
    const loved = { ...NO_SERENDIPITY, labelWeights: { a: 2 }, authorWeights: { '@a': 2 }, kindWeights: { news: 2 }, sourceWeights: { x: 2 } };
    const [top] = groupAndRankFeedCards([post('a')], new Map([['a', ai('a', 5)]]), loved, new Map(), NOW, { passes: new Map([['a', passed(1)]]) });
    expect(top.primary.reasons).toHaveLength(4);
    expect(top.primary.reasons.map((r) => r.text)).toContain('Scrolled past once');
  });

  it('leaves liked and pinned posts where they were', () => {
    const cards = [post('a'), post('pinned', { pinnedAt: NOW })];
    const before = rank(cards, {}, {}, { a: 1 });
    const after = rank(cards, {}, { a: passed(3), pinned: passed(3) }, { a: 1 });
    expect(after.map((c) => [c.id, c.score])).toEqual(before.map((c) => [c.id, c.score]));
  });

  it('lowers a whole story, without another post of it taking its place', () => {
    const cards = [post('s1'), post('s2', { feed: { platform: 'threads', externalId: 's2', author: '@s2' } }), post('other')];
    const map = new Map([
      ['s1', ai('s1', 5, 'quake')],
      ['s2', ai('s2', 4, 'quake')],
      ['other', ai('other', 2)],
    ]);
    const order = (passes: Map<string, FeedPass>) => groupAndRankFeedCards(cards, map, NO_SERENDIPITY, new Map(), NOW, { passes });
    expect(order(new Map())[0].related).toHaveLength(1);
    const after = order(new Map([['s1', passed(3)]]));
    expect(after.map((c) => c.primary.card.id)).toEqual(['other', 's1']);
  });

  it('keeps every unseen post above the passed ones, however many picks from outside your taste there are', () => {
    for (const serendipity of [0.12, 0.22, 0.5]) {
      for (let count = 6; count <= 24; count++) {
        for (let seen = 1; seen < count; seen++) {
          const cards = Array.from({ length: count }, (_, i) => post(`p${i}`, {}, 1 + i / 60));
          const map = new Map(cards.map((c) => [c.id, ai(c.id, 4)]));
          const passes = new Map(cards.slice(0, seen).map((c) => [c.id, passed(1)] as const));
          const ranked = groupAndRankFeedCards(cards, map, { ...DEFAULT_FEED_TASTE_PROFILE, serendipity }, new Map(), NOW, { passes });
          expect(ranked).toHaveLength(count);
          expect(ranked.slice(-seen).every((c) => passes.has(c.primary.card.id)), `${seen} of ${count} passed, serendipity ${serendipity}`).toBe(true);
        }
      }
    }
  });

  it('never brings one back up as a pick from outside your taste', () => {
    const cards = Array.from({ length: 30 }, (_, i) => post(`p${i}`));
    const map = new Map(cards.map((c) => [c.id, ai(c.id, 4)]));
    const passes = new Map(cards.slice(0, 15).map((c) => [c.id, passed(3)] as const));
    const ranked = groupAndRankFeedCards(cards, map, { ...DEFAULT_FEED_TASTE_PROFILE, serendipity: 0.5 }, new Map(), NOW, { passes });
    const picks = ranked.filter((c) => c.exploratory).map((c) => c.primary.card.id);
    expect(picks.length).toBeGreaterThan(0);
    expect(picks.filter((id) => passes.has(id))).toEqual([]);
    expect(ranked.slice(0, 15).some((c) => passes.has(c.primary.card.id))).toBe(false);
  });
});
