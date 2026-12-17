import { describe, expect, it } from 'vitest';
import {
  applyTasteDelta,
  applyTasteSignal,
  computeLabelTrends,
  DEFAULT_FEED_TASTE_PROFILE,
  groupAndRankFeedCards,
  normalizeClusterKey,
  normalizeFeedLabel,
  parseInterestPromptTerms,
  scoreFeedCard,
  VOTE_WEIGHT,
  type FeedCardAi,
  type FeedTasteProfile,
} from './feedDigest';
import type { NoteCard } from './types';

const card = (id: string, createdAt: number, extra: Partial<NoteCard> = {}): NoteCard => ({
  id,
  type: 'note',
  vaultId: 'v1',
  title: id,
  content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: `Body ${id}` }] }] },
  tags: [],
  createdAt,
  updatedAt: createdAt,
  deleted: false,
  seq: 1,
  feed: { platform: 'x', externalId: id, author: `@author_${id}` },
  ...extra,
});

const ai = (cardId: string, overrides: Partial<FeedCardAi> = {}): FeedCardAi => ({
  cardId,
  vaultId: 'v1',
  lang: 'en',
  labels: ['AI'],
  summary: `Summary for ${cardId}`,
  clusterKey: '',
  clusterTitle: '',
  kind: 'news',
  quality: 3,
  entities: [],
  updatedAt: 1,
  ...overrides,
});

describe('feedDigest domain ranking, clustering, taste learning, and trends', () => {
  const NOW = Date.parse('2026-12-17T12:00:00Z');
  const HOUR = 3_600_000;
  const DAY = 86_400_000;

  it('normalizes labels, cluster keys, and splits positive/negative terms from interest prompts', () => {
    expect(normalizeFeedLabel('  #machine learning  ')).toBe('Machine Learning');
    expect(normalizeFeedLabel('AI')).toBe('AI');
    expect(normalizeFeedLabel('攝影')).toBe('攝影');
    expect(normalizeClusterKey('Apple M5 Launch!!')).toBe('apple-m5-launch');

    const parsed = parseInterestPromptTerms('More camera ISP, deep engineering, less crypto hype; no promos');
    expect(parsed.positive).toEqual(expect.arrayContaining(['camera', 'isp', 'deep', 'engineering']));
    expect(parsed.negative).toEqual(expect.arrayContaining(['crypto', 'hype', 'promos']));
    expect(parsed.negative).not.toContain('no');
    expect(parsed.negative).not.toContain('engineering');

    // Word-boundary matching: "ai" must NOT match "main" or "said", and "no" must NOT match "now".
    const strictProfile: FeedTasteProfile = {
      ...DEFAULT_FEED_TASTE_PROFILE,
      interestPrompt: 'More ai; no crypto',
    };
    const unrelated = card('u1', NOW - HOUR, { title: 'Main road said hello now' });
    const scoredUnrelated = scoreFeedCard(unrelated, undefined, strictProfile, 0, NOW);
    expect(scoredUnrelated.reasons.some((r) => r.text.includes('Matches') || r.text.includes('Avoids'))).toBe(false);
  });

  it('ranks boosted labels/authors/prompt matches above promos and explains rank reasons transparently', () => {
    const profile: FeedTasteProfile = {
      ...DEFAULT_FEED_TASTE_PROFILE,
      interestPrompt: 'More camera ISP; less crypto',
      labelWeights: { camera: 2, promo: -2 },
      authorWeights: { natgeo: 2 },
    };

    const top = card('c-top', NOW - 2 * HOUR, {
      title: 'Camera ISP denoiser breakdown',
      feed: { platform: 'rss', externalId: '1', author: '@natgeo' },
    });
    const low = card('c-low', NOW - 1 * HOUR, {
      title: 'Buy crypto coin promo',
      feed: { platform: 'x', externalId: '2', author: '@spammer' },
    });

    const topRanked = scoreFeedCard(top, ai('c-top', { labels: ['Camera', 'Engineering'], kind: 'deep-dive', quality: 5 }), profile, 0, NOW);
    const lowRanked = scoreFeedCard(low, ai('c-low', { labels: ['Crypto'], kind: 'promo', quality: 1 }), profile, 0, NOW);

    expect(topRanked.score).toBeGreaterThan(lowRanked.score + 60);
    expect(topRanked.reasons.map((r) => r.text)).toEqual(expect.arrayContaining(['#Camera', '@natgeo']));
    expect(lowRanked.reasons.some((r) => r.delta < 0)).toBe(true);
  });

  it('groups multi-source posts sharing a clusterKey into one Story Cluster and mixes exploratory serendipity picks', () => {
    const cards: NoteCard[] = [
      card('g1', NOW - 1 * HOUR, { feed: { platform: 'x', externalId: 'g1', author: '@dev1' } }),
      card('g2', NOW - 2 * HOUR, { feed: { platform: 'rss', externalId: 'g2', author: 'TechBlog' } }),
      card('s1', NOW - 3 * HOUR),
      card('s2', NOW - 4 * HOUR),
      card('s3', NOW - 5 * HOUR),
      card('s4', NOW - 6 * HOUR),
      card('s5', NOW - 7 * HOUR),
      card('s6', NOW - 8 * HOUR),
    ];
    const aiMap = new Map<string, FeedCardAi>([
      ['g1', ai('g1', { labels: ['AI'], clusterKey: 'gemma-4-launch', clusterTitle: 'Gemma 4 launches', quality: 5 })],
      ['g2', ai('g2', { labels: ['AI', 'Open Source'], clusterKey: 'gemma-4-launch', clusterTitle: 'Gemma 4 launches', quality: 4 })],
      ['s1', ai('s1', { labels: ['AI'], quality: 4 })],
      ['s2', ai('s2', { labels: ['AI'], quality: 4 })],
      ['s3', ai('s3', { labels: ['AI'], quality: 4 })],
      ['s4', ai('s4', { labels: ['AI'], quality: 3 })],
      ['s5', ai('s5', { labels: ['Design'], quality: 4 })],
      ['s6', ai('s6', { labels: ['Photography'], quality: 4 })],
    ]);
    const profile: FeedTasteProfile = {
      ...DEFAULT_FEED_TASTE_PROFILE,
      labelWeights: { ai: 3 },
      serendipity: 0.25,
    };

    const clusters = groupAndRankFeedCards(cards, aiMap, profile, new Map(), NOW);
    // 8 cards -> 7 clusters because g1 + g2 merged into one story cluster.
    expect(clusters).toHaveLength(7);
    expect(clusters[0].clusterKey).toBe('gemma-4-launch');
    expect(clusters[0].headline).toBe('Gemma 4 launches');
    expect(clusters[0].primary.card.id).toBe('g1');
    expect(clusters[0].related.map((r) => r.card.id)).toEqual(['g2']);
    expect(clusters[0].platforms).toEqual(['x', 'rss']);
    expect(clusters.some((c) => c.exploratory)).toBe(true);
  });

  it('learns implicit taste weights from positive and negative signals and computes spiking/new/cooling label trends', () => {
    let profile = DEFAULT_FEED_TASTE_PROFILE;
    profile = applyTasteSignal(profile, { labels: ['Photography', 'Camera'], kind: 'visual' }, '@natgeo', 'pin', NOW);
    profile = applyTasteSignal(profile, { labels: ['Photography'], kind: 'visual' }, '@natgeo', 'vote_up', NOW + 1);
    profile = applyTasteSignal(profile, { labels: ['Crypto'], kind: 'promo' }, '@spam', 'vote_down', NOW + 2);

    expect(profile.learnedLabels.photography).toBeGreaterThan(0.7);
    expect(profile.learnedAuthors.natgeo).toBeGreaterThan(0.6);
    expect(profile.learnedLabels.crypto).toBeLessThan(-0.4);

    // Trend radar: AI spiked (1 -> 3), Agents is NEW (0 -> 2), Crypto cooled (3 -> 1).
    const trendCards: NoteCard[] = [
      card('r1', NOW - 1 * DAY),
      card('r2', NOW - 2 * DAY),
      card('r3', NOW - 3 * DAY),
      card('r4', NOW - 1 * DAY),
      card('p1', NOW - 10 * DAY),
      card('p2', NOW - 11 * DAY),
      card('p3', NOW - 12 * DAY),
    ];
    const aiMap = new Map<string, FeedCardAi>([
      ['r1', ai('r1', { labels: ['AI', 'Agents'] })],
      ['r2', ai('r2', { labels: ['AI', 'Agents'] })],
      ['r3', ai('r3', { labels: ['AI'] })],
      ['r4', ai('r4', { labels: ['Crypto'] })],
      ['p1', ai('p1', { labels: ['AI', 'Crypto'] })],
      ['p2', ai('p2', { labels: ['Crypto'] })],
      ['p3', ai('p3', { labels: ['Crypto'] })],
    ]);
    const trends = computeLabelTrends(trendCards, aiMap, NOW, 7 * DAY);
    const byKey = new Map(trends.map((t) => [t.key, t]));
    expect(byKey.get('ai')).toMatchObject({ recentCount: 3, priorCount: 1, deltaPct: 200, status: 'spiking' });
    expect(byKey.get('agents')).toMatchObject({ recentCount: 2, priorCount: 0, status: 'new' });
    expect(byKey.get('crypto')).toMatchObject({ recentCount: 1, priorCount: 3, status: 'cooling' });

    // Net vote reversal (`vote_up -> vote_clear -> vote_down`) cleanly unwinds prior vote weight without pumping.
    let vp = DEFAULT_FEED_TASTE_PROFILE;
    vp = applyTasteDelta(vp, { labels: ['AI', 'ai'], kind: 'news' }, '@dev', VOTE_WEIGHT[1] - VOTE_WEIGHT[0], NOW);
    expect(vp.learnedLabels.ai).toBeCloseTo(0.45, 2);
    vp = applyTasteDelta(vp, { labels: ['AI'], kind: 'news' }, '@dev', VOTE_WEIGHT[0] - VOTE_WEIGHT[1], NOW + 1, { skipDecay: true });
    expect(vp.learnedLabels.ai).toBeUndefined();
    vp = applyTasteDelta(vp, { labels: ['AI'], kind: 'news' }, '@dev', VOTE_WEIGHT[-1] - VOTE_WEIGHT[0], NOW + 2);
    expect(vp.learnedLabels.ai).toBeCloseTo(-0.55, 2);

    // Deleted, archived, and template cards are excluded from ranking and trend calculation.
    const hiddenCards = [
      card('del', NOW - HOUR, { deleted: true }),
      card('arch', NOW - HOUR, { archived: true }),
      card('tmpl', NOW - HOUR, { template: true }),
    ];
    const hiddenAi = new Map<string, FeedCardAi>(hiddenCards.map((c) => [c.id, ai(c.id, { labels: ['Ghost'] })]));
    expect(groupAndRankFeedCards(hiddenCards, hiddenAi, DEFAULT_FEED_TASTE_PROFILE, new Map(), NOW)).toEqual([]);
    expect(computeLabelTrends(hiddenCards, hiddenAi, NOW, 7 * DAY)).toEqual([]);
  });
});
