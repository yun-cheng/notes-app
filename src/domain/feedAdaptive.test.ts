import { describe, expect, it } from 'vitest';
import { decodeEmbedding, quantizeEmbedding } from './photoVision';
import {
  blendTasteCentroid,
  buildSourceVelocityBaselines,
  computeAdaptivePollMinutes,
  computeAdaptiveReadingPace,
  computePostVelocity,
  computeRawEngagement,
  extractFeedKeywords,
  feedSourceKey,
  formatFeedSourceKeyLabel,
  recordDailyRead,
  scoreKeywordAffinity,
  scoreSemanticAffinity,
  scoreSourceBandit,
  scoreVelocityBoost,
  suggestUnfollowedPttBoards,
  updateLearnedKeywords,
  updateSourceBandit,
  DEFAULT_FEED_READING_BUDGET,
} from './feedAdaptive';
import { note } from './testFixtures';

describe('feedAdaptive', () => {
  const NOW = 1_766_000_000_000;

  it('normalizes canonical source keys and user-facing labels across platforms', () => {
    expect(feedSourceKey({ platform: 'ptt', pttBoard: 'Soft_Job' })).toBe('ptt:soft_job');
    expect(feedSourceKey({ platform: 'reddit', source: 'r/LocalLLaMA' })).toBe('reddit:localllama');
    expect(feedSourceKey({ platform: 'rss', url: 'https://www.stratechery.com/feed/' })).toBe('rss:stratechery.com');
    expect(feedSourceKey({ platform: 'instagram', author: '@natgeo' })).toBe('instagram');

    expect(formatFeedSourceKeyLabel('ptt:soft_job')).toBe('PTT Soft_Job');
    expect(formatFeedSourceKeyLabel('reddit:rust')).toBe('r/rust');
    expect(formatFeedSourceKeyLabel('rss:stratechery.com')).toBe('stratechery.com');
  });

  it('ranks 30 comments in 5 minutes far above 30 comments in 5 days, normalized by board baseline', () => {
    const fastSoftJob = note('sj-fast', 'Fast Soft_Job', {
      createdAt: NOW - 5 * 60_000,
      feed: { platform: 'ptt', pttBoard: 'Soft_Job', pttPushScore: 30, pttCommentCount: 30 },
    });
    const slowSoftJob = note('sj-slow', 'Slow Soft_Job', {
      createdAt: NOW - 5 * 86_400_000,
      feed: { platform: 'ptt', pttBoard: 'Soft_Job', pttPushScore: 30, pttCommentCount: 30 },
    });
    const fastGossip = note('g-fast', 'Fast Gossiping', {
      createdAt: NOW - 5 * 60_000,
      feed: { platform: 'ptt', pttBoard: 'Gossiping', pttPushScore: 30, pttCommentCount: 30 },
    });

    const vFast = computePostVelocity(computeRawEngagement(fastSoftJob.feed)!, 5 * 60_000);
    const vSlow = computePostVelocity(computeRawEngagement(slowSoftJob.feed)!, 5 * 86_400_000);
    expect(vFast).toBeGreaterThan(vSlow * 50);

    const baselines = buildSourceVelocityBaselines([fastSoftJob, slowSoftJob, fastGossip], NOW);
    const boostFastSj = scoreVelocityBoost(fastSoftJob, baselines, NOW);
    const boostSlowSj = scoreVelocityBoost(slowSoftJob, baselines, NOW);
    const boostFastGossip = scoreVelocityBoost(fastGossip, baselines, NOW);

    expect(boostFastSj.delta).toBeGreaterThan(boostSlowSj.delta + 10);
    // Same 30 comments in 5 min is hotter relative to Soft_Job's lower baseline than Gossiping's higher baseline.
    expect(boostFastSj.delta).toBeGreaterThan(boostFastGossip.delta);
    expect(boostFastSj.reason).toBe('Fast rising in Soft_Job');

    // Non-PTT RSS card with no engagement metrics gets neutral 0 (never penalized).
    const rss = note('r1', 'RSS', { createdAt: NOW - 3_600_000, feed: { platform: 'rss', url: 'https://a.example/1' } });
    expect(scoreVelocityBoost(rss, baselines, NOW)).toEqual({ delta: 0, reason: null });
  });

  it('adapts board/source priority via Beta-Bernoulli bandit on reads vs skips', () => {
    let stats = {};
    // User engages with Stock 4 times and skips Gossiping 6 times.
    for (let i = 0; i < 4; i++) stats = updateSourceBandit(stats, 'ptt:stock', 0.45, NOW);
    for (let i = 0; i < 6; i++) stats = updateSourceBandit(stats, 'ptt:gossiping', -0.2, NOW);

    const stockScore = scoreSourceBandit('ptt:stock', stats, {}, NOW);
    const gossipScore = scoreSourceBandit('ptt:gossiping', stats, {}, NOW);
    expect(stockScore.delta).toBeGreaterThan(5);
    expect(gossipScore.delta).toBeLessThan(-2);
    // Vote undo (`reverse: true`) reverses `a` back toward prior instead of inflating `b`.
    let undoStats = updateSourceBandit({}, 'ptt:stock', 0.45, NOW);
    const beforeB = undoStats['ptt:stock'].b;
    undoStats = updateSourceBandit(undoStats, 'ptt:stock', -0.45, NOW, { reverse: true });
    expect(undoStats['ptt:stock'].b).toBe(beforeB);
    expect(undoStats['ptt:stock'].a).toBe(2);
  });

  it('extracts bilingual CJK + English keywords and learns from interactions', () => {
    const kw = extractFeedKeywords('[新聞] 台積電 2nm 先進製程法說會釋出 AI 展望', ['TSMC'], ['Semiconductors']);
    expect(kw).toContain('tsmc');
    expect(kw).toContain('semiconductors');
    expect(kw).toContain('台積電');
    expect(kw).toContain('2nm');
    expect(kw).not.toContain('新聞');

    // 2-letter English stopwords are ignored while explicit tech acronyms (ai, ts, 5g) are preserved.
    const enKw = extractFeedKeywords('How to build an AI app in TS on 5G', [], []);
    expect(enKw).toContain('ai');
    expect(enKw).toContain('ts');
    expect(enKw).toContain('5g');
    expect(enKw).not.toContain('in');
    expect(enKw).not.toContain('on');
    expect(enKw).not.toContain('to');
    expect(enKw).not.toContain('an');

    let learned = {};
    learned = updateLearnedKeywords(learned, kw, 0.45);
    learned = updateLearnedKeywords(learned, kw, 0.45);
    const affinity = scoreKeywordAffinity('[情報] 台積電法說會後外資報告', ['TSMC'], [], learned);
    expect(affinity.delta).toBeGreaterThan(4);
    expect(affinity.reason).toContain('Matches');
  });

  it('blends BGE-M3 taste centroids and scores semantic similarity cleanly', () => {
    const techVec = quantizeEmbedding([1, 0, 0, 0, 0.2, 0.1, 0, 0])!;
    const sportsVec = quantizeEmbedding([0, 0, 1, 0, 0, 0, 0.2, 0.1])!;
    const techRelated = quantizeEmbedding([0.95, 0.05, 0, 0, 0.25, 0.1, 0, 0])!;

    const posB64 = blendTasteCentroid('', techVec, 0.3);
    const negB64 = blendTasteCentroid('', sportsVec, 0.3);
    const pos = decodeEmbedding(posB64);
    const neg = decodeEmbedding(negB64);

    const hit = scoreSemanticAffinity(decodeEmbedding(techRelated), pos, neg);
    const miss = scoreSemanticAffinity(decodeEmbedding(sportsVec), pos, neg);
    expect(hit.delta).toBeGreaterThan(10);
    expect(miss.delta).toBeLessThan(-10);
    expect(hit.reason).toBe('Semantically similar to posts you read');
  });

  it('tracks daily reading budget without intraday EMA compounding or backward-TZ corruption', () => {
    let budget = { ...DEFAULT_FEED_READING_BUDGET };
    for (let i = 0; i < 6; i++) budget = recordDailyRead(budget, '2026-12-17');
    expect(budget.todayReads).toBe(6);
    expect(budget.emaDailyReads).toBe(0);
    expect(computeAdaptiveReadingPace(budget).pace).toBe('light');

    // Backward timezone date shift does not corrupt EMA or reset todayReads.
    budget = recordDailyRead(budget, '2026-12-16');
    expect(budget.todayDay).toBe('2026-12-17');
    expect(budget.todayReads).toBe(7);

    // Forward day rollover folds yesterday's total once into EMA.
    budget = recordDailyRead(budget, '2026-12-18');
    expect(budget.emaDailyReads).toBe(7);
    expect(budget.todayReads).toBe(1);
    for (let i = 0; i < 44; i++) budget = recordDailyRead(budget, '2026-12-18');
    const pace = computeAdaptiveReadingPace(budget);
    expect(pace.pace).not.toBe('light');
    expect(pace.recommendedSerendipity).toBeGreaterThan(0.12);
  });

  it('suggests relevant unfollowed PTT boards from learned keywords and cached public embeddings', () => {
    const vec = quantizeEmbedding([1, 0, 0, 0, 0.1, 0, 0, 0])!;
    const discoveries = suggestUnfollowedPttBoards({
      subscribedBoards: new Set(['Gossiping']),
      learnedKeywords: { 台積電: 1.2, etf: 0.9 },
      learnedLabels: {},
      labelWeights: {},
      sourceWeights: {},
      posVec: decodeEmbedding(vec),
      publicItems: [
        {
          urlHash: 'h1',
          platform: 'ptt',
          sourceKey: 'ptt:stock',
          title: '[新聞] 台積電2nm良率突破新高',
          url: 'https://www.ptt.cc/bbs/Stock/M.1.A.1.html',
          author: 'trader',
          pushLabel: '爆',
          pushScore: 100,
          commentCount: 120,
          publishedAt: NOW - 60_000,
          embedding: vec,
        },
      ],
    });
    expect(discoveries.length).toBeGreaterThan(0);
    expect(discoveries[0].board).toBe('Stock');
    expect(discoveries[0].samplePosts[0]?.title).toContain('台積電');

    // Latin substring false positive guard: "daily" must NOT match Stock's "ai" keyword!
    const noFalseHit = suggestUnfollowedPttBoards({
      subscribedBoards: new Set(['Gossiping']),
      learnedKeywords: { daily: 1.8, train: 1.5 },
      learnedLabels: {},
      labelWeights: {},
      sourceWeights: {},
    });
    expect(noFalseHit).toEqual([]);
  });

  it('names no topic when told not to, as one may be from a space that is locked, and suggests the same boards', () => {
    const suggest = (nameTopics?: boolean) =>
      suggestUnfollowedPttBoards({ subscribedBoards: new Set(), learnedKeywords: {}, learnedLabels: { 台積電法說: 1 }, labelWeights: {}, sourceWeights: {}, nameTopics });
    expect(suggest()[0].reason).toContain('台積電法說');
    expect(suggest(false)[0].reason).toBe('Posts similar to what you read');
    expect(suggest(false).map((d) => d.board)).toEqual(suggest().map((d) => d.board));
  });

  it('adapts cron poll interval faster for hot engaged boards and preserves user intervals > 240m', () => {
    let engaged: Record<string, { a: number; b: number; seenAt: number }> = {};
    for (let i = 0; i < 6; i++) engaged = updateSourceBandit(engaged, 'ptt:stock', 0.5, NOW);
    let skipped: Record<string, { a: number; b: number; seenAt: number }> = {};
    for (let i = 0; i < 8; i++) skipped = updateSourceBandit(skipped, 'ptt:gossiping', -0.4, NOW);

    const fast = computeAdaptivePollMinutes({ baseMinutes: 30, sourceStat: engaged['ptt:stock'], lastImported: 3, now: NOW });
    const slow = computeAdaptivePollMinutes({ baseMinutes: 30, sourceStat: skipped['ptt:gossiping'], lastImported: 0, now: NOW });
    const idle = computeAdaptivePollMinutes({
      baseMinutes: 30,
      readingBudget: { emaDailyReads: 5, todayDay: '2026-12-01', todayReads: 2 },
      now: Date.parse('2026-12-18T00:00:00Z'),
    });
    const slowBasePreserved = computeAdaptivePollMinutes({
      baseMinutes: 720,
      sourceStat: skipped['ptt:gossiping'],
      now: NOW,
    });

    expect(fast).toBeLessThan(30);
    expect(slow).toBeGreaterThan(50);
    expect(idle).toBeGreaterThan(60);
    expect(slowBasePreserved).toBe(720);
  });
});
