import { beforeEach, describe, expect, it } from 'vitest';
import { BEFORE_LOCK_EVENT } from '../domain/locks';
import type { FeedCardAi } from '../domain/feedDigest';
import {
  clearCachedFeedCardAiForVault,
  pruneCachedFeedCardAi,
  clearFeedAutoSummarizePrefsCache,
  getCachedFeedCardAi,
  putCachedFeedCardAiBatch,
  updateFeedAutoSummarizePrefs,
} from './feedAutoSummarizePrefs';

function makeAi(overrides: Partial<FeedCardAi> = {}): FeedCardAi {
  return {
    cardId: 'c1',
    vaultId: 'v-feed',
    lang: 'zh-Hant',
    labels: ['Tech'],
    summary: 'A concise summary',
    clusterKey: 'tech',
    clusterTitle: 'Tech',
    kind: 'news',
    quality: 4,
    entities: [],
    updatedAt: 2000,
    ...overrides,
  };
}

describe('feedAutoSummarizePrefs cache invalidation & privacy', () => {
  beforeEach(() => {
    clearFeedAutoSummarizePrefsCache();
  });

  it('validates language, sourceKey, minUpdatedAt, vault clear, and skipVaultIds', () => {
    putCachedFeedCardAiBatch(
      'acct-1',
      [makeAi({ cardId: 'c1', vaultId: 'v-open' }), makeAi({ cardId: 'c2', vaultId: 'v-priv' })],
      {
        sourceKeys: new Map([['c1', 'Title\nBody v1']]),
        skipVaultIds: new Set(['v-priv']),
      },
    );

    expect(getCachedFeedCardAi('acct-1', 'c2', 'zh-Hant')).toBeNull();
    expect(getCachedFeedCardAi('acct-1', 'c1', 'zh-TW', { sourceKey: 'Title\nBody v1', minUpdatedAt: 2000 })?.summary).toBe('A concise summary');
    expect(getCachedFeedCardAi('acct-1', 'c1', 'en')).toBeNull();
    expect(getCachedFeedCardAi('acct-1', 'c1', 'zh-Hant', { sourceKey: 'Title\nBody v2' })).toBeNull();
    // Entries verified with matching `sourceKey` stay valid even if `minUpdatedAt` ticks forward; unverified batch entries do not.
    expect(getCachedFeedCardAi('acct-1', 'c1', 'zh-Hant', { sourceKey: 'Title\nBody v1', minUpdatedAt: 3000 })?.summary).toBe('A concise summary');
    putCachedFeedCardAiBatch('acct-1', [makeAi({ cardId: 'c3', vaultId: 'v-open', updatedAt: 1500 })]);
    expect(getCachedFeedCardAi('acct-1', 'c3', 'zh-Hant', { sourceKey: 'Title\nBody v1', minUpdatedAt: 3000 })).toBeNull();

    clearCachedFeedCardAiForVault('acct-1', 'v-open');
    expect(getCachedFeedCardAi('acct-1', 'c1', 'zh-Hant')).toBeNull();
  });

  it('drops the summaries of spaces that are no longer eligible, and only those', () => {
    putCachedFeedCardAiBatch('acct-1', [makeAi({ cardId: 'c1', vaultId: 'v-open' }), makeAi({ cardId: 'c2', vaultId: 'v-now-private' })]);
    pruneCachedFeedCardAi('acct-1', new Set(['v-open']));
    expect(getCachedFeedCardAi('acct-1', 'c1', 'zh-Hant')).not.toBeNull();
    expect(getCachedFeedCardAi('acct-1', 'c2', 'zh-Hant')).toBeNull();
  });

  it('invalidates cached summaries on language change and BEFORE_LOCK_EVENT', () => {
    updateFeedAutoSummarizePrefs('acct-1', { lang: 'en', autoSummarizePosts: true });
    putCachedFeedCardAiBatch('acct-1', [makeAi({ cardId: 'c1', lang: 'en' })]);
    expect(getCachedFeedCardAi('acct-1', 'c1', 'en')).not.toBeNull();

    updateFeedAutoSummarizePrefs('acct-1', { lang: 'ja' });
    expect(getCachedFeedCardAi('acct-1', 'c1', 'en')).toBeNull();

    putCachedFeedCardAiBatch('acct-1', [makeAi({ cardId: 'c1', lang: 'ja' })]);
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new Event(BEFORE_LOCK_EVENT));
      expect(getCachedFeedCardAi('acct-1', 'c1', 'ja')).toBeNull();
    }
  });
});
