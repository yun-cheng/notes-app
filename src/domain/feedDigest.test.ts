import { describe, expect, it } from 'vitest';
import {
  applyTasteDelta,
  applyTasteSignal,
  canonicalFeedLang,
  clampBriefingHour,
  clampTzOffsetMinutes,
  computeLabelTrends,
  computeTasteCheckInSuggestions,
  DEFAULT_FEED_TASTE_PROFILE,
  detectFeedPostLang,
  effectiveFeedCardSignals,
  FEED_SUMMARY_LANG_AUTO,
  groupAndRankFeedCards,
  hasVisualFeedMedia,
  isSourceAutoSummarizeEnabled,
  localDateAndHour,
  matchesAutoSourceFilter,
  normalizeClusterKey,
  normalizeFeedLabel,
  parseInterestPromptTerms,
  resolveFeedCardSummaryLang,
  resolveFeedSpaceDefaultLang,
  sanitizeSourceKeyList,
  sanitizeTimeZone,
  scoreFeedCard,
  shouldAutoSummarizeComments,
  shouldAutoSummarizePost,
  sourceKeySupportsComments,
  spaceFeedSourceKey,
  TASTE_CHECKIN_COOLDOWN_MS,
  noRoomForSources,
  toggleBatchAutoSummarize,
  togglePerBoardAutoSummarize,
  tzOffsetMinutesForZone,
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

    // Clock-skew tolerance: cards timestamped up to +4 min ahead of client clock still count in computeLabelTrends,
    // while far-future bogus timestamps (+1 hour) remain excluded.
    const slightlyFuture = card('skew-ok', NOW + 4 * 60_000);
    const farFuture = card('skew-bad', NOW + 60 * 60_000);
    const skewAi = new Map<string, FeedCardAi>([
      ['skew-ok', ai('skew-ok', { labels: ['Live'] })],
      ['skew-bad', ai('skew-bad', { labels: ['Bogus'] })],
    ]);
    const skewTrends = computeLabelTrends([slightlyFuture, farFuture], skewAi, NOW, 7 * DAY);
    expect(skewTrends.map((t) => t.key)).toEqual(['live']);

    // Direct vote flip with reverseBandit cleanly unwinds sourceStats without pumping both sides.
    let flipped = DEFAULT_FEED_TASTE_PROFILE;
    const opts = { sourceKey: 'ptt:soft_job', title: 'Rust systems design' };
    flipped = applyTasteDelta(flipped, { labels: ['Rust'], kind: 'news' }, '@dev', VOTE_WEIGHT[1], NOW, opts);
    const aAfterUp = flipped.sourceStats?.['ptt:soft_job']?.a ?? 0;
    const bAfterUp = flipped.sourceStats?.['ptt:soft_job']?.b ?? 0;
    expect(aAfterUp).toBeGreaterThan(2);
    // Reverse prior upvote then apply downvote.
    flipped = applyTasteDelta(flipped, { labels: ['Rust'], kind: 'news' }, '@dev', -VOTE_WEIGHT[1], NOW + 1, {
      skipDecay: true,
      reverseBandit: true,
      ...opts,
    });
    expect(flipped.sourceStats?.['ptt:soft_job']?.a).toBeCloseTo(2, 1);
    expect(flipped.sourceStats?.['ptt:soft_job']?.b).toBeCloseTo(bAfterUp, 1);
    flipped = applyTasteDelta(flipped, { labels: ['Rust'], kind: 'news' }, '@dev', VOTE_WEIGHT[-1], NOW + 1, {
      skipDecay: true,
      reverseBandit: false,
      ...opts,
    });
    expect(flipped.sourceStats?.['ptt:soft_job']?.a).toBeCloseTo(2, 1);
    expect(flipped.sourceStats?.['ptt:soft_job']?.b).toBeGreaterThan(2);

    // tzOffsetMinutesForZone computes accurate signed offsets (Asia/Taipei = +480, America/Los_Angeles summer = -420, winter = -480).
    expect(tzOffsetMinutesForZone('Asia/Taipei', NOW)).toBe(480);
    expect(tzOffsetMinutesForZone('America/Los_Angeles', Date.parse('2026-07-15T12:00:00Z'))).toBe(-420);
    expect(tzOffsetMinutesForZone('America/Los_Angeles', Date.parse('2026-12-17T12:00:00Z'))).toBe(-480);
  });

  it('sanitizes per-board automation lists and evaluates auto-digest & auto-summarize comment filters', () => {
    expect(sanitizeSourceKeyList(['PTT:Stock', 'ptt:stock', '  Dcard:Tech_Job  ', '', 123])).toEqual([
      'ptt:stock',
      'dcard:tech_job',
    ]);
    const stockFeed = {
      platform: 'ptt' as const,
      source: 'PTT Stock',
      pttBoard: 'Stock',
      url: 'https://www.ptt.cc/bbs/Stock/M.1766000000.A.001.html',
    };
    const gossipFeed = {
      platform: 'ptt' as const,
      source: 'PTT Gossiping',
      pttBoard: 'Gossiping',
      url: 'https://www.ptt.cc/bbs/Gossiping/M.1766000000.A.002.html',
    };
    expect(matchesAutoSourceFilter(stockFeed, [])).toBe(true);
    expect(matchesAutoSourceFilter(stockFeed, ['ptt:stock'])).toBe(true);
    expect(matchesAutoSourceFilter(gossipFeed, ['ptt:stock'])).toBe(false);

    const autoProfile = {
      autoSummarizeComments: true,
      autoSummarizeSources: ['ptt:stock'],
    };
    expect(shouldAutoSummarizeComments(autoProfile, stockFeed, 5)).toBe(true);
    expect(shouldAutoSummarizeComments(autoProfile, stockFeed, 4)).toBe(false);
    expect(shouldAutoSummarizeComments(autoProfile, gossipFeed, 50)).toBe(false);
    expect(shouldAutoSummarizeComments({ autoSummarizeComments: true, autoSummarizeSources: [] }, gossipFeed, 10)).toBe(true);
    expect(shouldAutoSummarizeComments({ autoSummarizeComments: false, autoSummarizeSources: [] }, stockFeed, 50)).toBe(false);

    // Per-board auto-summarize post on open (min 120 chars + board scoping)
    const postAutoProfile = {
      autoSummarizePosts: true,
      autoSummarizePostSources: ['ptt:stock'],
    };
    expect(shouldAutoSummarizePost(postAutoProfile, stockFeed, 120)).toBe(true);
    expect(shouldAutoSummarizePost(postAutoProfile, stockFeed, 119)).toBe(false);
    expect(shouldAutoSummarizePost(postAutoProfile, gossipFeed, 400)).toBe(false);
    expect(shouldAutoSummarizePost({ autoSummarizePosts: true, autoSummarizePostSources: [] }, gossipFeed, 150)).toBe(true);
    expect(shouldAutoSummarizePost({ autoSummarizePosts: false, autoSummarizePostSources: [] }, stockFeed, 500)).toBe(false);
    expect(shouldAutoSummarizePost(postAutoProfile, stockFeed, Number.NaN)).toBe(false);
    expect(shouldAutoSummarizePost(postAutoProfile, stockFeed, -10)).toBe(false);
    expect(shouldAutoSummarizePost(null, stockFeed, 500)).toBe(false);

    // Bare platform keys (`ptt`, `dcard`) match any board on that platform (matching SQL filtering).
    expect(matchesAutoSourceFilter(stockFeed, ['ptt'])).toBe(true);
    expect(isSourceAutoSummarizeEnabled(true, ['ptt'], 'ptt:stock')).toBe(true);
    expect(isSourceAutoSummarizeEnabled(true, ['dcard'], 'dcard:tech_job')).toBe(true);
    expect(isSourceAutoSummarizeEnabled(true, ['dcard'], 'ptt:stock')).toBe(false);

    // Pure per-board toggle helper (`isSourceAutoSummarizeEnabled` + `togglePerBoardAutoSummarize`)
    const known = ['ptt:stock', 'ptt:gossiping', 'dcard:tech_job'];
    expect(isSourceAutoSummarizeEnabled(false, [], 'ptt:stock')).toBe(false);
    expect(isSourceAutoSummarizeEnabled(true, [], 'ptt:stock')).toBe(true);
    expect(isSourceAutoSummarizeEnabled(true, ['ptt:stock'], 'ptt:stock')).toBe(true);
    expect(isSourceAutoSummarizeEnabled(true, ['ptt:stock'], 'ptt:gossiping')).toBe(false);

    // OFF -> ON single board
    expect(togglePerBoardAutoSummarize(false, [], known, 'PTT:Stock', true)).toEqual({
      enabled: true,
      sources: ['ptt:stock'],
    });
    // ON specific -> add second board
    expect(togglePerBoardAutoSummarize(true, ['ptt:stock'], known, 'dcard:tech_job', true)).toEqual({
      enabled: true,
      sources: ['ptt:stock', 'dcard:tech_job'],
    });
    // ON specific -> remove last board -> OFF
    expect(togglePerBoardAutoSummarize(true, ['ptt:stock'], known, 'ptt:stock', false)).toEqual({
      enabled: false,
      sources: [],
    });
    // ON all (`[]`) -> disable one board -> expands to remaining known boards
    expect(togglePerBoardAutoSummarize(true, [], known, 'ptt:gossiping', false)).toEqual({
      enabled: true,
      sources: ['ptt:stock', 'dcard:tech_job'],
    });
    // ON all (`[]`) with only 1 known board -> disable it -> OFF
    expect(togglePerBoardAutoSummarize(true, [], ['ptt:stock'], 'ptt:stock', false)).toEqual({
      enabled: false,
      sources: [],
    });
    // Bare platform wildcard (`ptt`) expands to sibling boards when disabling one board
    expect(togglePerBoardAutoSummarize(true, ['ptt', 'dcard:tech_job'], known, 'ptt:stock', false)).toEqual({
      enabled: true,
      sources: ['ptt:gossiping', 'dcard:tech_job'],
    });
    // Bare platform wildcard in allKnownKeys does not survive when disabling from "All boards" (`[]`)
    expect(togglePerBoardAutoSummarize(true, [], ['ptt', 'ptt:stock', 'ptt:gossiping'], 'ptt:stock', false)).toEqual({
      enabled: true,
      sources: ['ptt:gossiping'],
    });

    // `spaceFeedSourceKey` maps PTT RSS, Dcard RSSHub, generic RSS, and push bridges cleanly
    expect(
      spaceFeedSourceKey({
        kind: 'rss',
        platform: 'ptt',
        title: 'PTT Soft_Job',
        url: 'https://www.ptt.cc/bbs/Soft_Job/index.html',
      }),
    ).toBe('ptt:soft_job');
    expect(
      spaceFeedSourceKey({
        kind: 'rss',
        platform: 'dcard',
        title: 'Dcard 科技業',
        url: 'https://rsshub.example/dcard/tech_job',
      }),
    ).toBe('dcard:tech_job');
    expect(
      spaceFeedSourceKey({
        kind: 'rss',
        platform: 'rss',
        title: 'Stratechery',
        url: 'https://stratechery.com/feed/',
      }),
    ).toBe('rss:stratechery.com');
    expect(spaceFeedSourceKey({ kind: 'push', platform: 'dcard', title: 'Dcard Bridge', url: null })).toBe('dcard');

    // `sourceKeySupportsComments` matches PTT and Dcard boards only
    expect(sourceKeySupportsComments('ptt:stock')).toBe(true);
    expect(sourceKeySupportsComments('PTT:Gossiping')).toBe(true);
    expect(sourceKeySupportsComments('ptt')).toBe(true);
    expect(sourceKeySupportsComments('dcard:tech_job')).toBe(true);
    expect(sourceKeySupportsComments('dcard')).toBe(true);
    expect(sourceKeySupportsComments('rss:stratechery.com')).toBe(false);
    expect(sourceKeySupportsComments('instagram')).toBe(false);
    expect(sourceKeySupportsComments('')).toBe(false);

    // `toggleBatchAutoSummarize` toggles visible Space boards while preserving other Spaces' boards
    const pttBoards = ['ptt:stock', 'ptt:gossiping'];
    const allBoards = ['ptt:stock', 'ptt:gossiping', 'dcard:tech_job'];

    // OFF -> enable all PTT boards
    expect(toggleBatchAutoSummarize(false, [], allBoards, pttBoards, true)).toEqual({
      enabled: true,
      sources: ['ptt:stock', 'ptt:gossiping'],
    });
    // ON for another Space's board -> enable all PTT boards -> preserves Dcard board
    expect(toggleBatchAutoSummarize(true, ['dcard:tech_job'], allBoards, pttBoards, true)).toEqual({
      enabled: true,
      sources: ['dcard:tech_job', 'ptt:stock', 'ptt:gossiping'],
    });
    // ON for "All boards" (`[]`) -> disable PTT Space boards -> keeps Dcard board enabled!
    expect(toggleBatchAutoSummarize(true, [], allBoards, pttBoards, false)).toEqual({
      enabled: true,
      sources: ['dcard:tech_job'],
    });
    // ON with bare platform wildcard `ptt` + `dcard:tech_job` -> disable PTT Space boards -> keeps Dcard board
    expect(toggleBatchAutoSummarize(true, ['ptt', 'dcard:tech_job'], allBoards, pttBoards, false)).toEqual({
      enabled: true,
      sources: ['dcard:tech_job'],
    });
    // ON with only PTT boards -> disable PTT Space boards -> turns flag OFF
    expect(toggleBatchAutoSummarize(true, ['ptt:stock', 'ptt:gossiping'], allBoards, pttBoards, false)).toEqual({
      enabled: false,
      sources: [],
    });
    // ON for "All boards" (`[]`) -> disable ALL known boards -> turns flag OFF
    expect(toggleBatchAutoSummarize(true, [], allBoards, allBoards, false)).toEqual({
      enabled: false,
      sources: [],
    });
    // Only so many are kept, so the boards turned off mustn't take the places of those elsewhere.
    const here = Array.from({ length: 45 }, (_, i) => `rss:here${i}`);
    const elsewhere = Array.from({ length: 30 }, (_, i) => `ptt:elsewhere${i}`);
    expect(toggleBatchAutoSummarize(true, [], [...here, ...elsewhere], here, false)).toEqual({ enabled: true, sources: elsewhere });
    expect(toggleBatchAutoSummarize(true, ['rss', 'ptt'], [...here, ...elsewhere], here, false)).toEqual({ enabled: true, sources: ['ptt'] });
    // Turned on again they're too many to name, but they're all there are: all boards. Not so while another is left out.
    expect(toggleBatchAutoSummarize(true, elsewhere, [...here, ...elsewhere], here, true)).toEqual({ enabled: true, sources: [] });
    expect(toggleBatchAutoSummarize(true, elsewhere, [...here, ...elsewhere, 'dcard:left_out'], here, true)).toEqual({
      enabled: true,
      sources: [...elsewhere, ...here.slice(0, 10)],
    });
    const full = { enabled: true, sources: here.slice(0, 40) };
    const more = togglePerBoardAutoSummarize(true, full.sources, here, 'rss:here44', true);
    expect(noRoomForSources(full, more)).toBe(true);
    // Off, with the names left from before: turning on does something.
    expect(noRoomForSources({ ...full, enabled: false }, full)).toBe(false);
    expect(noRoomForSources({ enabled: true, sources: ['ptt:a'] }, { enabled: true, sources: ['ptt:a', 'ptt:b'] })).toBe(false);
    // Already "All boards" (`[]`) -> enable batch -> stays "All boards" (`[]`)
    expect(toggleBatchAutoSummarize(true, [], allBoards, pttBoards, true)).toEqual({
      enabled: true,
      sources: [],
    });
    // Empty target list is a no-op
    expect(toggleBatchAutoSummarize(true, ['dcard:tech_job'], allBoards, [], false)).toEqual({
      enabled: true,
      sources: ['dcard:tech_job'],
    });
  });

  it('learns visual media kind, native Dcard topics, and weights Dcard impressions even with zero AI enrichment', () => {
    const photoCard: NoteCard = {
      id: 'dc-visual-1',
      vaultId: 'v-feed',
      type: 'note',
      title: '日本京都楓葉實拍',
      content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: '分享今天拍到的風景' }] }] },
      tags: [],
      createdAt: NOW - 8 * 3_600_000,
      updatedAt: NOW - 8 * 3_600_000,
      seq: 1,
      deleted: false,
      feed: {
        platform: 'dcard',
        dcardForum: 'travel',
        dcardForumName: '旅遊',
        dcardLikeCount: 15,
        dcardCommentCount: 3,
        dcardCollectionCount: 2,
        dcardImpressions: 250_000,
        dcardTopics: ['京都', '攝影'],
        images: ['https://megapx-assets.dcard.tw/images/kyoto-1/full.jpeg'],
        url: 'https://www.dcard.tw/f/travel/p/260000101',
      },
    };
    const plainCard: NoteCard = {
      ...photoCard,
      id: 'dc-plain-1',
      title: '純文字心得',
      feed: {
        platform: 'dcard',
        dcardForum: 'travel',
        dcardForumName: '旅遊',
        dcardLikeCount: 15,
        dcardCommentCount: 3,
        dcardCollectionCount: 2,
        images: [],
        url: 'https://www.dcard.tw/f/travel/p/260000102',
      },
    };

    // High-impression Dcard post gets higher velocity score than identical engagement with no impressions.
    const basePhoto = scoreFeedCard(photoCard, undefined, DEFAULT_FEED_TASTE_PROFILE, 0, NOW);
    const basePlain = scoreFeedCard(plainCard, undefined, DEFAULT_FEED_TASTE_PROFILE, 0, NOW);
    expect(basePhoto.score).toBeGreaterThan(basePlain.score);

    // Liking an unenriched visual Dcard post trains BOTH learnedKinds.visual and learnedLabels from native dcardTopics.
    const inferred = effectiveFeedCardSignals(photoCard, null);
    expect(inferred.kind).toBe('visual');
    expect(inferred.labels).toEqual(['京都', '攝影']);
    const trained = applyTasteSignal(DEFAULT_FEED_TASTE_PROFILE, inferred, undefined, 'vote_up', NOW + 1);
    expect(trained.learnedKinds.visual).toBeGreaterThan(0);
    expect(trained.learnedLabels['京都']).toBeGreaterThan(0);
    expect(trained.learnedLabels['攝影']).toBeGreaterThan(0);

    // Another unenriched visual post tagged #京都 immediately scores higher under the trained profile.
    const nextPhoto: NoteCard = { ...photoCard, id: 'dc-visual-2', feed: { ...photoCard.feed!, dcardImpressions: undefined } };
    const scoredNextPhoto = scoreFeedCard(nextPhoto, undefined, trained, 0, NOW + 2);
    const scoredPlain = scoreFeedCard(plainCard, undefined, trained, 0, NOW + 2);
    expect(scoredNextPhoto.score).toBeGreaterThan(scoredPlain.score);

    // Zero-AI keyword affinity also matches native Dcard #topics not repeated in the title.
    const topicOnlyCard: NoteCard = {
      ...plainCard,
      id: 'dc-topic-kw',
      title: '今天出門走走',
      feed: { ...plainCard.feed!, dcardTopics: ['京都'] },
    };
    const kwProfile: FeedTasteProfile = {
      ...DEFAULT_FEED_TASTE_PROFILE,
      learnedKeywords: { '京都': 1.5 },
    };
    expect(scoreFeedCard(topicOnlyCard, undefined, kwProfile, 0, NOW + 2).score).toBeGreaterThan(
      scoreFeedCard(plainCard, undefined, kwProfile, 0, NOW + 2).score,
    );
  });

  it('keeps custom-titled Dcard push bridges keyed to bare "dcard" and preserves >40 known keys during wildcard expansion', () => {
    expect(
      spaceFeedSourceKey({ kind: 'push', platform: 'dcard', title: 'Dcard Personal', url: null }),
    ).toBe('dcard');
    expect(
      spaceFeedSourceKey({ kind: 'push', platform: 'dcard', title: 'Dcard Main', url: null }),
    ).toBe('dcard');

    // Wildcard expansion with >40 known keys still keeps the 41st+ boards when excluding one board.
    const many = Array.from({ length: 45 }, (_, i) => `ptt:board_${i}`);
    const expanded = togglePerBoardAutoSummarize(true, [], many, 'ptt:board_0', false);
    expect(expanded.enabled).toBe(true);
    expect(expanded.sources).not.toContain('ptt:board_0');
    expect(expanded.sources).toContain('ptt:board_1');
    expect(expanded.sources).toHaveLength(40);
  });

  it('resolves per-space summaryLang, PTT/Dcard/CJK auto-detection, and explicit overrides cleanly', () => {
    expect(canonicalFeedLang('zh-TW')).toBe('zh-Hant');
    expect(canonicalFeedLang('zh-Hant-TW')).toBe('zh-Hant');
    expect(canonicalFeedLang('zh-Hant-HK')).toBe('zh-Hant');
    expect(canonicalFeedLang('zh-CN')).toBe('zh-Hans');
    expect(canonicalFeedLang('zh-Hans-CN')).toBe('zh-Hans');
    expect(canonicalFeedLang('en-US')).toBe('en');
    expect(canonicalFeedLang('AUTO')).toBe(FEED_SUMMARY_LANG_AUTO);
    expect(canonicalFeedLang('not valid!!')).toBe('');

    // PTT & Dcard default to zh-Hant even when browser is en-US and profile.lang is unset.
    expect(
      resolveFeedCardSummaryLang({
        platform: 'ptt',
        title: '[新聞] 台積電法說會公布最新毛利率',
        browserLang: 'en',
      }),
    ).toBe('zh-Hant');
    expect(
      resolveFeedCardSummaryLang({
        platform: 'dcard',
        title: '科技業面試心得分享',
        browserLang: 'en',
      }),
    ).toBe('zh-Hant');

    // Explicit per-space summaryLang always overrides platform/script and account default.
    expect(
      resolveFeedCardSummaryLang({
        spaceSummaryLang: 'en',
        profileLang: 'zh-Hant',
        platform: 'ptt',
        title: '[新聞] 台積電法說會',
      }),
    ).toBe('en');
    expect(
      resolveFeedCardSummaryLang({
        spaceSummaryLang: 'zh-Hant',
        profileLang: 'en',
        platform: 'rss',
        title: 'Cloudflare Workers AI launches Gemma 4',
      }),
    ).toBe('zh-Hant');

    // Per-space `'auto'` matches each post's script even when account `profileLang` is pinned.
    expect(
      resolveFeedCardSummaryLang({
        spaceSummaryLang: 'auto',
        profileLang: 'en',
        platform: 'rss',
        title: '台灣半導體產業最新動態與營收成長分析',
      }),
    ).toBe('zh-Hant');
    expect(
      resolveFeedCardSummaryLang({
        spaceSummaryLang: 'auto',
        profileLang: 'zh-Hant',
        platform: 'rss',
        title: 'Deep dive into distributed systems consensus algorithms',
        browserLang: 'en',
      }),
    ).toBe('en');

    // Script detection handles Traditional, Simplified, Japanese, Korean, and English cleanly.
    expect(detectFeedPostLang({ platform: 'rss', title: '这是简体中文科技新闻报道与讨论' })).toBe('zh-Hans');
    expect(detectFeedPostLang({ platform: 'rss', title: '這是繁體中文科技新聞報導與討論' })).toBe('zh-Hant');
    expect(detectFeedPostLang({ platform: 'rss', title: '日本の最新AIニュースまとめ' })).toBe('ja');
    expect(detectFeedPostLang({ platform: 'rss', title: '한국 인공지능 뉴스 요약' })).toBe('ko');
    expect(detectFeedPostLang({ platform: 'rss', title: 'Pure English headline with https://example.tw/path' })).toBeNull();

    // Space default language resolves PTT/Dcard spaces to zh-Hant when unset.
    expect(resolveFeedSpaceDefaultLang({ platforms: ['ptt', 'ptt'], browserLang: 'en' })).toBe('zh-Hant');
    expect(resolveFeedSpaceDefaultLang({ spaceSummaryLang: 'en', platforms: ['ptt'], browserLang: 'zh-Hant' })).toBe('en');
    expect(resolveFeedSpaceDefaultLang({ profileLang: 'ja', platforms: ['ptt'], browserLang: 'en' })).toBe('ja');
  });

  it('treats expand_summary as a gentle positive taste signal below open and stronger than skip', () => {
    const now = Date.parse('2026-12-24T12:00:00Z');
    const ai = { labels: ['Semiconductor'], kind: 'news' as const, entities: ['TSMC'] };
    const opts = { sourceKey: 'ptt:stock', title: 'TSMC N2 yield update' };

    const afterExpand = applyTasteSignal(DEFAULT_FEED_TASTE_PROFILE, ai, 'analyst1', 'expand_summary', now, opts);
    const afterOpen = applyTasteSignal(DEFAULT_FEED_TASTE_PROFILE, ai, 'analyst1', 'open', now, opts);
    const afterSkip = applyTasteSignal(DEFAULT_FEED_TASTE_PROFILE, ai, 'analyst1', 'skip', now, opts);

    expect(afterExpand.learnedLabels.semiconductor).toBeGreaterThan(0);
    expect(afterExpand.learnedLabels.semiconductor).toBeLessThan(afterOpen.learnedLabels.semiconductor);
    expect(afterExpand.learnedLabels.semiconductor).toBeGreaterThan(Math.abs(afterSkip.learnedLabels.semiconductor));
    expect(afterExpand.learnedAuthors.analyst1).toBeGreaterThan(0);
    expect(afterExpand.learnedKinds.news).toBeGreaterThan(0);
    expect(afterExpand.sourceStats?.['ptt:stock']?.a ?? 0).toBeGreaterThan(DEFAULT_FEED_TASTE_PROFILE.sourceStats?.['ptt:stock']?.a ?? 1);
    expect(afterExpand.learnedKeywords?.tsmc ?? 0).toBeGreaterThan(0);
  });

  it('excludes cards whose feed.images only hold suppressed short-media host URLs from hasVisualFeedMedia', () => {
    const base: NoteCard = {
      id: 'c-oktw',
      type: 'note',
      vaultId: 'v-feed',
      title: 'Post with site OG graphic only',
      content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Plain text' }] }] },
      tags: [],
      createdAt: 1000,
      updatedAt: 1000,
      deleted: false,
      seq: 1,
      feed: {
        platform: 'ptt',
        url: 'https://www.ptt.cc/bbs/Gossiping/M.123.A.123.html',
        images: ['https://oktw.cc/img/og.png', 'https://drrop.cc/assets/logo.png', 'javascript:alert(1)'],
      },
    };
    expect(hasVisualFeedMedia(base)).toBe(false);

    const withRealImg: NoteCard = {
      ...base,
      feed: {
        ...base.feed!,
        images: ['https://oktw.cc/img/og.png', 'https://i.imgur.com/realphoto.jpg'],
      },
    };
    expect(hasVisualFeedMedia(withRealImg)).toBe(true);
  });
});
