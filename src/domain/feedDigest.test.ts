import { describe, expect, it } from 'vitest';
import {
  applyTasteDelta,
  applyTasteSignal,
  clampBriefingHour,
  clampTzOffsetMinutes,
  computeLabelTrends,
  computeTasteCheckInSuggestions,
  DEFAULT_FEED_TASTE_PROFILE,
  estimateReadingMinutes,
  formatReadingTime,
  groupAndRankFeedCards,
  hasVisualFeedMedia,
  localDateAndHour,
  normalizeClusterKey,
  normalizeFeedLabel,
  parseInterestPromptTerms,
  sanitizeTimeZone,
  scoreFeedCard,
  TASTE_CHECKIN_COOLDOWN_MS,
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

  it('supports Phase 3 Explore mode, Visual Wall detection, local timezone math, and Taste Check-In suggestions', () => {
    // Timezone helper: DST-safe IANA timeZone + static offset fallback; strict hour clamping rejects booleans/arrays/whitespace.
    const lateUtc = Date.parse('2026-12-17T23:30:00Z');
    expect(localDateAndHour(lateUtc, 480)).toEqual({ localDay: '2026-12-18', localHour: 7 });
    expect(localDateAndHour(lateUtc, -420)).toEqual({ localDay: '2026-12-17', localHour: 16 });
    expect(localDateAndHour(Date.parse('2026-07-15T15:00:00Z'), -480, 'America/Los_Angeles')).toEqual({
      localDay: '2026-07-15',
      localHour: 8,
    });
    expect(localDateAndHour(Date.parse('2026-12-17T16:00:00Z'), -420, 'America/Los_Angeles')).toEqual({
      localDay: '2026-12-17',
      localHour: 8,
    });
    expect(sanitizeTimeZone('Asia/Taipei')).toBe('Asia/Taipei');
    expect(sanitizeTimeZone('Not/A_Zone')).toBe('');
    expect(clampBriefingHour(8)).toBe(8);
    expect(clampBriefingHour('8')).toBe(8);
    expect(clampBriefingHour(25)).toBeNull();
    expect(clampBriefingHour(null)).toBeNull();
    expect(clampBriefingHour(false)).toBeNull();
    expect(clampBriefingHour([])).toBeNull();
    expect(clampBriefingHour('   ')).toBeNull();
    expect(clampTzOffsetMinutes(9999)).toBe(840);
    expect(clampTzOffsetMinutes(-9999)).toBe(-720);

    // Explore mode surfaces fresh high-quality unboosted stories above heavily-boosted topics while hiding muted/negative-prompt/promo items.
    const profile: FeedTasteProfile = {
      ...DEFAULT_FEED_TASTE_PROFILE,
      interestPrompt: 'More AI; less gossip',
      labelWeights: { ai: 3, crypto: -2 },
      authorWeights: { author_boosted: 3 },
      learnedLabels: { ai: 1.5 },
    };
    const cBoosted = card('boosted', NOW - HOUR);
    const cFresh = card('fresh', NOW - 2 * HOUR);
    const cMuted = card('muted', NOW - HOUR);
    const cNegPrompt = card('gossip', NOW - HOUR, { title: 'Celebrity gossip roundup' });
    const cPromo = card('promo', NOW - HOUR);
    const aiMap = new Map<string, FeedCardAi>([
      ['boosted', ai('boosted', { labels: ['AI'], quality: 4 })],
      ['fresh', ai('fresh', { labels: ['Architecture'], quality: 4 })],
      ['muted', ai('muted', { labels: ['Crypto'], quality: 5 })],
      ['gossip', ai('gossip', { labels: ['Culture'], quality: 4 })],
      ['promo', ai('promo', { labels: ['Deals'], kind: 'promo', quality: 4 })],
    ]);
    const explored = groupAndRankFeedCards([cBoosted, cFresh, cMuted, cNegPrompt, cPromo], aiMap, profile, new Map(), NOW, {
      exploreMode: true,
    });
    expect(explored.map((c) => c.primary.card.id)).toEqual(['fresh', 'boosted']);
    expect(explored[0].exploratory).toBe(true);
    expect(explored[1].primary.reasons[0].text).toContain('usual boosted topics');

    // Visual Wall media detection (feed preview image, embedded photo node, or AI kind='visual').
    const imgCard = card('img', NOW, { feed: { platform: 'instagram', externalId: 'i1', images: ['https://cdn.test/a.jpg'] } });
    const docPhotoCard = card('docphoto', NOW, {
      content: { type: 'doc', content: [{ type: 'photo', attrs: { id: 'p1' } }] },
    });
    const textOnlyCard = card('text', NOW);
    expect(hasVisualFeedMedia(imgCard)).toBe(true);
    expect(hasVisualFeedMedia(docPhotoCard)).toBe(true);
    expect(hasVisualFeedMedia(textOnlyCard)).toBe(false);
    expect(hasVisualFeedMedia(textOnlyCard, ai('text', { kind: 'visual' }))).toBe(true);

    // Taste Check-In suggestions: proposes strong learned preferences not yet overridden, and honors 7-day cooldown.
    const learnedProfile: FeedTasteProfile = {
      ...DEFAULT_FEED_TASTE_PROFILE,
      labelWeights: { ai: 2 }, // already explicitly set -> must NOT be re-suggested
      learnedLabels: { ai: 1.4, travel: 1.1, promos: -0.9, mild: 0.4 },
      learnedAuthors: { natgeo: 0.95 },
      learnedKinds: { 'deep-dive': 0.8 },
    };
    const displays = new Map([['travel', 'Travel'], ['promos', 'Promos']]);
    const suggestions = computeTasteCheckInSuggestions(learnedProfile, displays, NOW);
    expect(suggestions.map((s) => `${s.bucket}:${s.key}:${s.suggestedWeight}`)).toEqual([
      'labelWeights:travel:2',
      'authorWeights:natgeo:2',
      'labelWeights:promos:-2',
      'kindWeights:deep-dive:2',
    ]);
    // Cooldown suppresses banner for 7 days after dismissal, then resumes.
    const dismissed = { ...learnedProfile, checkinDismissedAt: NOW - DAY };
    expect(computeTasteCheckInSuggestions(dismissed, displays, NOW)).toEqual([]);
    const expiredCooldown = { ...learnedProfile, checkinDismissedAt: NOW - TASTE_CHECKIN_COOLDOWN_MS - 1 };
    expect(computeTasteCheckInSuggestions(expiredCooldown, displays, NOW)).toHaveLength(4);
  });

  it('estimates and formats reading time for English, CJK, mixed text, and short micro-posts', () => {
    expect(estimateReadingMinutes('')).toBe(0);
    expect(estimateReadingMinutes('Just a quick tweet with twenty words or less.')).toBe(0);
    expect(formatReadingTime(0)).toBe('');

    // ~60 Latin words -> 1 min read (minimum non-zero badge once >= 40 equivalent words).
    const shortArticle = Array.from({ length: 60 }, (_, i) => `word${i}`).join(' ');
    expect(estimateReadingMinutes(shortArticle)).toBe(1);
    expect(formatReadingTime(estimateReadingMinutes(shortArticle))).toBe('1 min read');

    // ~440 Latin words -> 2 min read.
    const mediumArticle = Array.from({ length: 440 }, (_, i) => `paragraph${i}`).join(' ');
    expect(estimateReadingMinutes(mediumArticle)).toBe(2);
    expect(formatReadingTime(estimateReadingMinutes(mediumArticle))).toBe('2 min read');

    // ~800 CJK characters -> 800 * 0.55 = 440 equivalent words -> 2 min read.
    const cjkArticle = '台積電最新製程技術發表會整理'.repeat(58);
    expect(estimateReadingMinutes(cjkArticle)).toBe(2);
    expect(estimateReadingMinutes('哈囉早安')).toBe(0);

    // Mixed English + CJK prose.
    const mixedArticle = `${'Camera ISP pipeline optimization '.repeat(55)}${'影像處理演算法深度解析'.repeat(25)}`;
    expect(estimateReadingMinutes(mixedArticle)).toBe(2);

    // Markdown URLs, bare links, and code fences must not inflate reading time of short posts.
    const linkHeavyMicroPost =
      'Check out [docs](https://example.com/very/long/path/with/many/query/segments?a=1&b=2&c=3&d=4) and https://example.org/another/huge/url/that/looks/like/twenty/words/if/split\n```typescript\nconst x = 1;\n```';
    expect(estimateReadingMinutes(linkHeavyMicroPost)).toBe(0);

    // Accented Latin & non-ASCII scripts count as words rather than splitting or dropping to 0.
    const accented = 'Résumé café naïve über '.repeat(15);
    expect(estimateReadingMinutes(accented)).toBe(1);
    const cyrillic = 'Привет мир новости технологии '.repeat(15);
    expect(estimateReadingMinutes(cyrillic)).toBe(1);

    // Non-finite formatting guards.
    expect(formatReadingTime(Number.NaN)).toBe('');
    expect(formatReadingTime(Number.POSITIVE_INFINITY)).toBe('');
    expect(formatReadingTime(2.6)).toBe('3 min read');
  });
});
