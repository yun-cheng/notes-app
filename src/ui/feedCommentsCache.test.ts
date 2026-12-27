import { afterEach, describe, expect, it, vi } from 'vitest';
import { BEFORE_LOCK_EVENT } from '../domain/locks';
import type { Vault } from '../domain/types';
import type { PttCommentsResponse, PttCommentsSummaryResponse } from '../sync/http';
import {
  clearCachedCommentSummaries,
  clearCachedCommentSummaryForCard,
  clearCachedPttCommentsForCard,
  clearFeedCommentsCache,
  clearFeedCommentsCacheForVault,
  commentSummaryCacheKey,
  getCachedCommentSummary,
  getCachedPttComments,
  isCachedPttCommentsFresh,
  isVaultFeedCommentsCacheEligible,
  isVaultFeedCommentSummaryCacheEligible,
  pruneIneligibleFeedCommentsCache,
  PTT_COMMENTS_FRESH_MS,
  putCachedCommentSummary,
  putCachedPttComments,
} from './feedCommentsCache';

const mkComments = (n = 2): PttCommentsResponse => ({
  board: 'Gossiping',
  articleId: 'M.1766500000.A.001',
  url: 'https://www.ptt.cc/bbs/Gossiping/M.1766500000.A.001.html',
  author: 'tester',
  authorId: 'tester',
  title: '[問卦] Test',
  publishedAt: 1_766_500_000_000,
  comments: Array.from({ length: n }, (_, i) => ({
    tag: '推' as const,
    userId: `u${i}`,
    content: `comment ${i}`,
    time: '12/25 10:00',
    floor: i + 1,
  })),
  pushCount: n,
  booCount: 0,
  arrowCount: 0,
  netScore: n,
  pushLabel: String(n),
  fetchedAt: 1_766_500_000_000,
  cached: true,
});

const mkSummary = (text = 'Summary'): PttCommentsSummaryResponse => ({
  summary: text,
  highlights: ['Point 1'],
  contrarian: '',
  commentCount: 10,
  cached: true,
  usage: { used: 1, limit: 100, remaining: 99, resetsAt: '2026-12-26T00:00:00.000Z' },
});

const mkVault = (over: Partial<Vault> = {}): Vault => ({
  id: 'v-1',
  name: 'PTT',
  owner_id: 'owner-1',
  role: 'owner',
  lock: 'none',
  ai_access: 'read',
  created_at: 1_766_500_000_000,
  pin: null,
  encryption: null,
  hidden: false,
  ...over,
});

describe('feedCommentsCache', () => {
  afterEach(() => {
    clearFeedCommentsCache();
    vi.unstubAllGlobals();
  });

  it('caches PTT comments per account with freshness TTL, rejects local, and isolates accounts', () => {
    const t0 = 1_766_500_000_000;
    putCachedPttComments('local', 'c1', 'v-ptt', mkComments(1), t0);
    expect(getCachedPttComments('local', 'c1')).toBeNull();

    putCachedPttComments('acct-1', 'c1', 'v-ptt', mkComments(3), t0);
    putCachedPttComments('acct-2', 'c1', 'v-ptt', mkComments(5), t0);
    const hit = getCachedPttComments('acct-1', 'c1');
    expect(hit?.data.comments).toHaveLength(3);
    expect(isCachedPttCommentsFresh(hit, t0 + 60_000)).toBe(true);
    expect(isCachedPttCommentsFresh(hit, t0 + PTT_COMMENTS_FRESH_MS + 1)).toBe(false);
    expect(getCachedPttComments('acct-2', 'c1')?.data.comments).toHaveLength(5);

    clearFeedCommentsCache('acct-1');
    expect(getCachedPttComments('acct-1', 'c1')).toBeNull();
    expect(getCachedPttComments('acct-2', 'c1')?.data.comments).toHaveLength(5);

    clearCachedPttCommentsForCard('acct-2', 'c1');
    expect(getCachedPttComments('acct-2', 'c1')).toBeNull();
  });

  it('evicts oldest LRU entries beyond 60 per account while promoting touched entries', () => {
    const t0 = 1_766_500_000_000;
    for (let i = 0; i < 60; i++) {
      putCachedPttComments('acct-1', `c-${i}`, 'v-1', mkComments(1), t0 + i);
    }
    // Touch c-0 so c-1 becomes the oldest entry.
    expect(getCachedPttComments('acct-1', 'c-0')).not.toBeNull();
    putCachedPttComments('acct-1', 'c-60', 'v-1', mkComments(1), t0 + 60);
    expect(getCachedPttComments('acct-1', 'c-0')).not.toBeNull();
    expect(getCachedPttComments('acct-1', 'c-1')).toBeNull();
    expect(getCachedPttComments('acct-1', 'c-60')).not.toBeNull();
  });

  it('matches comment summaries by composite space+account language key and prunes ineligible vaults', () => {
    const t0 = 1_766_500_000_000;
    const keyZh = commentSummaryCacheKey('zh-Hant', 'en');
    const keyAutoEn = commentSummaryCacheKey('', 'en');
    const keyAutoJa = commentSummaryCacheKey('', 'ja');

    putCachedCommentSummary('acct-1', 'c1', 'v-1', keyZh, mkSummary('中文摘要'), t0);
    putCachedCommentSummary('acct-1', 'c2', 'v-2', keyAutoEn, mkSummary('English summary'), t0);
    expect(getCachedCommentSummary('acct-1', 'c1', keyZh)?.summary).toBe('中文摘要');
    expect(getCachedCommentSummary('acct-1', 'c2', keyAutoEn)?.summary).toBe('English summary');
    expect(getCachedCommentSummary('acct-1', 'c2', keyAutoJa)).toBeNull();

    // Clearing summaries keeps raw PTT comments intact.
    putCachedPttComments('acct-1', 'c1', 'v-1', mkComments(2), t0);
    clearCachedCommentSummaries('acct-1');
    expect(getCachedCommentSummary('acct-1', 'c1', keyZh)).toBeNull();
    expect(getCachedPttComments('acct-1', 'c1')?.data.comments).toHaveLength(2);

    // Pruning evicts newly locked/hidden/cloud-AI-disabled vaults independently for comments vs summaries.
    putCachedPttComments('acct-1', 'c2', 'v-2', mkComments(2), t0);
    putCachedCommentSummary('acct-1', 'c1', 'v-1', keyZh, mkSummary('V1'), t0);
    putCachedCommentSummary('acct-1', 'c2', 'v-2', keyAutoEn, mkSummary('V2'), t0);
    pruneIneligibleFeedCommentsCache('acct-1', new Set(['v-1']), new Set());
    expect(getCachedPttComments('acct-1', 'c1')).not.toBeNull();
    expect(getCachedPttComments('acct-1', 'c2')).toBeNull();
    expect(getCachedCommentSummary('acct-1', 'c1', keyZh)).toBeNull();
    expect(getCachedCommentSummary('acct-1', 'c2', keyAutoEn)).toBeNull();

    clearCachedCommentSummaryForCard('acct-1', 'c1');
    clearFeedCommentsCacheForVault('acct-1', 'v-1');
    expect(getCachedPttComments('acct-1', 'c1')).toBeNull();
  });

  it('clears all cached comments and summaries when BEFORE_LOCK_EVENT fires on window', async () => {
    const listeners = new Map<string, Array<() => void>>();
    vi.stubGlobal('window', {
      addEventListener: (event: string, fn: () => void) => {
        const list = listeners.get(event) ?? [];
        list.push(fn);
        listeners.set(event, list);
      },
    });
    vi.resetModules();
    const freshMod = await import('./feedCommentsCache');
    const t0 = 1_766_500_000_000;
    freshMod.putCachedPttComments('acct-1', 'c-lock', 'v-1', mkComments(2), t0);
    freshMod.putCachedCommentSummary('acct-1', 'c-lock', 'v-1', 'zh-Hant|', mkSummary('Lock test'), t0);
    expect(freshMod.getCachedPttComments('acct-1', 'c-lock')).not.toBeNull();
    expect(freshMod.getCachedCommentSummary('acct-1', 'c-lock', 'zh-Hant|')).not.toBeNull();

    const handlers = listeners.get(BEFORE_LOCK_EVENT) ?? [];
    expect(handlers.length).toBeGreaterThanOrEqual(1);
    for (const h of handlers) h();
    expect(freshMod.getCachedPttComments('acct-1', 'c-lock')).toBeNull();
    expect(freshMod.getCachedCommentSummary('acct-1', 'c-lock', 'zh-Hant|')).toBeNull();
  });

  it('keeps comments of a PIN or hidden space in memory, but none of an encrypted or withheld one, nor a summary with cloud AI off', () => {
    expect(isVaultFeedCommentsCacheEligible(mkVault())).toBe(true);
    expect(isVaultFeedCommentSummaryCacheEligible(mkVault())).toBe(true);
    expect(isVaultFeedCommentsCacheEligible(mkVault({ cloud_translate: false }))).toBe(true);
    expect(isVaultFeedCommentSummaryCacheEligible(mkVault({ cloud_translate: false }))).toBe(false);
    expect(isVaultFeedCommentsCacheEligible(undefined)).toBe(false);
    for (const over of [{ lock: 'pin' as const }, { pin: { hash: 'h', salt: 's', iterations: 100_000 } }, { hidden: true }, { members_need_pin: true }]) {
      expect(isVaultFeedCommentsCacheEligible(mkVault(over))).toBe(true);
      expect(isVaultFeedCommentSummaryCacheEligible(mkVault(over))).toBe(true);
    }
    expect(isVaultFeedCommentsCacheEligible(mkVault({ withheld: true }))).toBe(false);
    expect(isVaultFeedCommentSummaryCacheEligible(mkVault({ withheld: true }))).toBe(false);
    expect(
      isVaultFeedCommentsCacheEligible(
        mkVault({ encryption: { version: 1, kdf: { name: 'argon2id', salt: 's', memory: 1, iterations: 1, parallelism: 1 }, wrapped: 'w', recovery: 'r' } }),
      ),
    ).toBe(false);
  });
});
