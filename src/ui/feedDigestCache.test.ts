import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_FEED_TASTE_PROFILE, type FeedCardAi } from '../domain/feedDigest';
import type { FeedDigestStateResponse } from '../sync/protocol';
import {
  clearFeedDigestCache,
  clearFeedDigestCacheForVault,
  FEED_DIGEST_FRESH_MS,
  getFeedDigestCacheEntry,
  isFeedDigestCacheFresh,
  patchFeedDigestCacheEnrichments,
  patchFeedDigestCacheProfile,
  persistFeedDigestScopeIfEligible,
  pruneIneligibleFeedDigestCache,
  putFeedDigestCacheEntry,
  seedFeedDigestCacheFromGlobal,
} from './feedDigestCache';

const mkAi = (cardId: string, vaultId: string, summary: string, lang = 'zh-Hant'): FeedCardAi => ({
  cardId,
  vaultId,
  lang,
  summary,
  labels: ['Tech'],
  clusterKey: '',
  clusterTitle: '',
  kind: 'news',
  quality: 4,
  entities: [],
  updatedAt: 1_766_000_000_000,
});

const mkRes = (enrichments: FeedCardAi[], votes: Record<string, -1 | 0 | 1> = {}): FeedDigestStateResponse => ({
  enrichments,
  profile: { ...DEFAULT_FEED_TASTE_PROFILE, lang: 'zh-Hant' },
  votes,
  saved: {},
  unenrichedCount: 0,
  usage: { used: 0, limit: 100, remaining: 100, resetsAt: '2026-12-25T00:00:00Z' },
  aiAvailable: true,
  latestMorningBriefing: null,
  embeddings: {},
  discoveries: [],
});

describe('feedDigestCache', () => {
  const storage = new Map<string, string>();

  beforeEach(() => {
    storage.clear();
    vi.stubGlobal('window', {
      localStorage: {
        getItem: (k: string) => storage.get(k) ?? null,
        setItem: (k: string, v: string) => void storage.set(k, v),
        removeItem: (k: string) => void storage.delete(k),
      },
      addEventListener: vi.fn(),
    });
    clearFeedDigestCache();
  });

  afterEach(() => {
    clearFeedDigestCache();
    vi.unstubAllGlobals();
  });

  it('stores per-space snapshots in RAM and localStorage, preserving rankingSnapshot across revalidations', () => {
    const t0 = 1_766_500_000_000;
    const ai1 = mkAi('c1', 'v-ptt', '台積電法說會重點整理');
    putFeedDigestCacheEntry('acct-1', 'v-ptt', mkRes([ai1], { c1: 1 }), {
      lang: 'zh-Hant',
      persistable: true,
      now: t0,
    });

    const hit = getFeedDigestCacheEntry('acct-1', 'v-ptt', 'zh-Hant');
    expect(hit).not.toBeNull();
    expect(hit?.enrichments.get('c1')?.summary).toBe('台積電法說會重點整理');
    expect(isFeedDigestCacheFresh(hit, t0 + 5_000)).toBe(true);
    expect(isFeedDigestCacheFresh(hit, t0 + FEED_DIGEST_FRESH_MS + 1)).toBe(false);

    // Background revalidation preserves the frozen rankingSnapshot so order never jumps mid-scroll.
    const ai2 = mkAi('c2', 'v-ptt', '新文章摘要');
    putFeedDigestCacheEntry('acct-1', 'v-ptt', mkRes([ai1, ai2], { c1: 1, c2: 1 }), {
      lang: 'zh-Hant',
      persistable: true,
      preserveRankingSnapshot: true,
      now: t0 + 40_000,
    });
    const updated = getFeedDigestCacheEntry('acct-1', 'v-ptt', 'zh-Hant');
    expect(updated?.enrichments.size).toBe(2);
    expect(updated?.rankingSnapshot.now).toBe(t0);

    // Account isolation: acct-2 cannot read acct-1's cache.
    expect(getFeedDigestCacheEntry('acct-2', 'v-ptt', 'zh-Hant')).toBeNull();
  });

  it('never writes non-persistable (encrypted/PIN/hidden) spaces to localStorage', () => {
    const aiSecret = mkAi('c-sec', 'v-secret', 'Secret summary');
    putFeedDigestCacheEntry('acct-1', 'v-secret', mkRes([aiSecret]), {
      lang: 'zh-Hant',
      persistable: false,
      now: 1_766_500_000_000,
    });
    expect(storage.size).toBe(0);
    expect(getFeedDigestCacheEntry('acct-1', 'v-secret', 'zh-Hant')?.enrichments.get('c-sec')?.summary).toBe('Secret summary');
  });

  it('splits global digest responses across eligible open Feed Spaces and excludes ineligible spaces', () => {
    const pttAi = mkAi('p1', 'v-ptt', 'PTT 摘要');
    const dcardAi = mkAi('d1', 'v-dcard', 'Dcard 摘要');
    const hiddenAi = mkAi('h1', 'v-hidden', 'Hidden summary');

    seedFeedDigestCacheFromGlobal(
      'acct-1',
      mkRes([pttAi, dcardAi, hiddenAi], { p1: 1, d1: 1, h1: 1 }),
      new Set(['v-ptt', 'v-dcard']),
      'zh-Hant',
      { now: 1_766_500_000_000 },
    );

    const pttHit = getFeedDigestCacheEntry('acct-1', 'v-ptt', 'zh-Hant');
    const dcardHit = getFeedDigestCacheEntry('acct-1', 'v-dcard', 'zh-Hant');
    const globalHit = getFeedDigestCacheEntry('acct-1', undefined, 'zh-Hant');
    expect(pttHit?.enrichments.get('p1')?.summary).toBe('PTT 摘要');
    expect(pttHit?.enrichments.has('d1')).toBe(false);
    expect(dcardHit?.enrichments.get('d1')?.summary).toBe('Dcard 摘要');
    expect(getFeedDigestCacheEntry('acct-1', 'v-hidden', 'zh-Hant')).toBeNull();
    // Hidden/ineligible vault MUST NEVER leak into global `scopes.__all__` in RAM or localStorage!
    expect(globalHit?.enrichments.has('h1')).toBe(false);
    expect([...storage.values()].join('')).not.toContain('Hidden summary');
    // A post summarized in a PIN space joins all feeds in memory, never the browser's storage.
    patchFeedDigestCacheEnrichments('acct-1', [mkAi('h2', 'v-hidden', 'Secret PIN summary')], {
      persistableVaultIds: new Set(['v-ptt', 'v-dcard']),
    });
    expect(getFeedDigestCacheEntry('acct-1', undefined, 'zh-Hant')?.enrichments.has('h2')).toBe(true);
    expect([...storage.values()].join('')).not.toContain('Secret PIN summary');
    const all = getFeedDigestCacheEntry('acct-1', undefined, 'zh-Hant')!;
    (all as { latestMorningBriefing: unknown }).latestMorningBriefing = { headline: 'About v-dcard' };
    // Pruning when `v-dcard` becomes PIN-locked/no-AI immediately purges `v-dcard` from RAM and localStorage!
    pruneIneligibleFeedDigestCache('acct-1', new Set(['v-ptt']));
    expect(getFeedDigestCacheEntry('acct-1', 'v-dcard', 'zh-Hant')).toBeNull();
    expect(getFeedDigestCacheEntry('acct-1', undefined, 'zh-Hant')?.enrichments.has('d1')).toBe(false);
    // The briefing doesn't say which spaces it's about, so it goes, and is asked for again.
    expect(getFeedDigestCacheEntry('acct-1', undefined, 'zh-Hant')).toMatchObject({ latestMorningBriefing: null, fetchedAt: 0 });
    expect([...storage.values()].join('')).not.toContain('Dcard 摘要');
    // Seeded entries paint immediately but still allow a direct space-scoped revalidation (discoveries/full 300 cap).
    expect(isFeedDigestCacheFresh(pttHit, 1_766_500_000_000)).toBe(false);
  });

  it("keeps an unlocked PIN space's summaries in memory only, and drops them once it locks", () => {
    const saved = () => [...storage.values()].join('');
    const open = new Set(['v-ptt']);
    const unlocked = new Set(['v-ptt', 'v-pin']);
    const seed = () =>
      seedFeedDigestCacheFromGlobal('acct-1', mkRes([mkAi('p1', 'v-ptt', 'PTT 摘要'), mkAi('s1', 'v-pin', 'PIN 摘要')]), unlocked, 'zh-Hant', {
        now: 1_766_500_000_000,
        persistVaultIds: open,
      });
    seed();
    expect(getFeedDigestCacheEntry('acct-1', 'v-pin', 'zh-Hant')?.enrichments.has('s1')).toBe(true);
    expect(getFeedDigestCacheEntry('acct-1', undefined, 'zh-Hant')?.enrichments.has('s1')).toBe(true);
    expect(saved()).toContain('PTT 摘要');
    expect(saved()).not.toContain('PIN 摘要');

    // Still unlocked: pruning takes nothing. Then it locks.
    pruneIneligibleFeedDigestCache('acct-1', unlocked, open);
    expect(getFeedDigestCacheEntry('acct-1', 'v-pin', 'zh-Hant')?.enrichments.has('s1')).toBe(true);
    expect(saved()).not.toContain('PIN 摘要');
    pruneIneligibleFeedDigestCache('acct-1', open, open);
    expect(getFeedDigestCacheEntry('acct-1', 'v-pin', 'zh-Hant')).toBeNull();
    expect(getFeedDigestCacheEntry('acct-1', undefined, 'zh-Hant')?.enrichments.has('s1')).toBe(false);
    expect(getFeedDigestCacheEntry('acct-1', 'v-ptt', 'zh-Hant')?.enrichments.has('p1')).toBe(true);

    // A space given a PIN after its summaries were stored loses them from storage, while memory may keep them.
    seedFeedDigestCacheFromGlobal('acct-1', mkRes([mkAi('s1', 'v-pin', 'PIN 摘要')]), unlocked, 'zh-Hant', { now: 1_766_500_000_000 });
    expect(saved()).toContain('PIN 摘要');
    pruneIneligibleFeedDigestCache('acct-1', unlocked, open);
    expect(saved()).not.toContain('PIN 摘要');
    expect(getFeedDigestCacheEntry('acct-1', 'v-pin', 'zh-Hant')?.enrichments.has('s1')).toBe(true);
  });

  it('patches enrichments/profile, invalidates on language switch, and clears per-vault or per-account', () => {
    putFeedDigestCacheEntry('acct-1', 'v-ptt', mkRes([mkAi('c1', 'v-ptt', 'Old')]), {
      lang: 'zh-Hant',
      persistable: true,
      now: 1_766_500_000_000,
    });
    patchFeedDigestCacheEnrichments('acct-1', [mkAi('c1', 'v-ptt', 'Updated')]);
    expect(getFeedDigestCacheEntry('acct-1', 'v-ptt', 'zh-Hant')?.enrichments.get('c1')?.summary).toBe('Updated');

    // Language switch invalidates cached summaries in the old language.
    patchFeedDigestCacheProfile('acct-1', { ...DEFAULT_FEED_TASTE_PROFILE, lang: 'en' });
    expect(getFeedDigestCacheEntry('acct-1', 'v-ptt', 'en')).toBeNull();

    putFeedDigestCacheEntry('acct-1', 'v-ptt', mkRes([mkAi('c2', 'v-ptt', 'English summary', 'en')]), {
      lang: 'en',
      persistable: true,
      now: 1_766_500_000_000,
    });
    clearFeedDigestCacheForVault('acct-1', 'v-ptt');
    expect(getFeedDigestCacheEntry('acct-1', 'v-ptt', 'en')).toBeNull();

    putFeedDigestCacheEntry('acct-1', 'v-dcard', mkRes([mkAi('d1', 'v-dcard', 'Dcard', 'en')]), {
      lang: 'en',
      persistable: true,
      now: 1_766_500_000_000,
    });
    clearFeedDigestCache('acct-1');
    expect(getFeedDigestCacheEntry('acct-1', 'v-dcard', 'en')).toBeNull();
    expect(storage.size).toBe(0);
  });

  it('never evicts a visited space with summaries from localStorage when background warmup sees many empty Feed Spaces', () => {
    const t0 = Date.now();
    putFeedDigestCacheEntry('acct-1', 'v-active', mkRes([mkAi('c1', 'v-active', 'Active summary', 'en')]), {
      lang: 'en',
      persistable: true,
      now: t0,
    });
    const manyVaults = new Set(['v-active', ...Array.from({ length: 20 }, (_, i) => `v-empty-${i}`)]);
    seedFeedDigestCacheFromGlobal('acct-1', mkRes([]), manyVaults, 'en', { now: t0 + 1200 });

    // Simulate a fresh page load (RAM cleared, hydrating strictly from localStorage).
    const savedBlob = storage.get('notes.feedDigestCache.v1:acct-1');
    clearFeedDigestCache('acct-1');
    if (savedBlob) storage.set('notes.feedDigestCache.v1:acct-1', savedBlob);

    const hydrated = getFeedDigestCacheEntry('acct-1', 'v-active', 'en');
    expect(hydrated?.enrichments.get('c1')?.summary).toBe('Active summary');
  });

  it('invalidates cached entries on clearing global profile.lang to Auto and rejects mismatched spaceSummaryLang', () => {
    const t0 = Date.now();
    const resInherit = {
      ...mkRes([mkAi('c1', 'v-inherit', 'Old EN summary', 'en')]),
      profile: { ...DEFAULT_FEED_TASTE_PROFILE, lang: 'en' },
    };
    const resPinned = {
      ...mkRes([mkAi('c2', 'v-pinned', 'Pinned JA summary', 'ja')]),
      profile: { ...DEFAULT_FEED_TASTE_PROFILE, lang: 'en' },
    };
    putFeedDigestCacheEntry('acct-1', 'v-inherit', resInherit, {
      lang: 'en',
      spaceSummaryLang: '',
      persistable: true,
      now: t0,
    });
    putFeedDigestCacheEntry('acct-1', 'v-pinned', resPinned, {
      lang: 'en',
      spaceSummaryLang: 'ja',
      persistable: true,
      now: t0,
    });

    // Rejects cached scope when expectedSpaceSummaryLang differs (e.g. cross-device update before reload).
    expect(getFeedDigestCacheEntry('acct-1', 'v-pinned', undefined, { expectedSpaceSummaryLang: 'zh-Hant' })).toBeNull();
    expect(getFeedDigestCacheEntry('acct-1', 'v-pinned', undefined, { expectedSpaceSummaryLang: 'ja' })?.enrichments.get('c2')?.summary).toBe('Pinned JA summary');

    // Clearing global profile.lang ('en' -> '') invalidates inheriting scopes in RAM & localStorage while keeping pinned spaces!
    patchFeedDigestCacheProfile('acct-1', { ...DEFAULT_FEED_TASTE_PROFILE, lang: '' });
    expect(getFeedDigestCacheEntry('acct-1', 'v-inherit')).toBeNull();
    expect(getFeedDigestCacheEntry('acct-1', 'v-pinned', undefined, { expectedSpaceSummaryLang: 'ja' })?.enrichments.get('c2')?.summary).toBe('Pinned JA summary');
  });

  it('promotes an unpersisted RAM scope into localStorage once its vault loads and is confirmed eligible', () => {
    const t0 = Date.now();
    putFeedDigestCacheEntry('acct-1', 'v-new', mkRes([mkAi('n1', 'v-new', 'Fresh summary', 'zh-Hant')]), {
      lang: 'zh-Hant',
      spaceSummaryLang: '',
      persistable: false,
      now: t0,
    });
    expect(storage.size).toBe(0);

    persistFeedDigestScopeIfEligible('acct-1', 'v-new', '');
    const savedBlob = storage.get('notes.feedDigestCache.v1:acct-1');
    expect(savedBlob).toBeTruthy();

    clearFeedDigestCache('acct-1');
    if (savedBlob) storage.set('notes.feedDigestCache.v1:acct-1', savedBlob);
    expect(getFeedDigestCacheEntry('acct-1', 'v-new', undefined, { expectedSpaceSummaryLang: '' })?.enrichments.get('n1')?.summary).toBe('Fresh summary');
  });

  it('marks global __all__ stale on clearFeedDigestCacheForVault and never merges stale items across Auto <-> en profile.lang flips', () => {
    const t0 = Date.now();
    // 1. Seed fresh global cache with two spaces, then invalidate v-1 -> __all__ stays SWR-readable for v-2 but stale (`fetchedAt === 0`).
    seedFeedDigestCacheFromGlobal(
      'acct-1',
      mkRes([mkAi('c1', 'v-1', 'Old V1', 'zh-Hant'), mkAi('c2', 'v-2', 'Keep V2', 'zh-Hant')]),
      new Set(['v-1', 'v-2']),
      'zh-Hant',
      { now: t0 },
    );
    expect(isFeedDigestCacheFresh(getFeedDigestCacheEntry('acct-1', undefined), t0 + 1000)).toBe(true);

    clearFeedDigestCacheForVault('acct-1', 'v-1');
    const globalAfter = getFeedDigestCacheEntry('acct-1', undefined);
    expect(globalAfter?.enrichments.has('c1')).toBe(false);
    expect(globalAfter?.enrichments.get('c2')?.summary).toBe('Keep V2');
    expect(globalAfter?.fetchedAt).toBe(0);
    expect(isFeedDigestCacheFresh(globalAfter, t0 + 1000)).toBe(false);

    // After reload, persisted `__all__` must NOT be dropped as expired (7-day TTL) and still serves v-2 for SWR!
    const savedAfterClear = storage.get('notes.feedDigestCache.v1:acct-1');
    clearFeedDigestCache('acct-1');
    if (savedAfterClear) storage.set('notes.feedDigestCache.v1:acct-1', savedAfterClear);
    const reloadedGlobal = getFeedDigestCacheEntry('acct-1', undefined);
    expect(reloadedGlobal?.enrichments.get('c2')?.summary).toBe('Keep V2');
    expect(reloadedGlobal?.enrichments.has('c1')).toBe(false);
    expect(reloadedGlobal?.fetchedAt).toBe(0);

    // Cold-reload patchFeedDigestCacheEnrichments hydrates from storage first and preserves other Spaces in `__all__`.
    clearFeedDigestCache('acct-1');
    if (savedAfterClear) storage.set('notes.feedDigestCache.v1:acct-1', savedAfterClear);
    patchFeedDigestCacheEnrichments('acct-1', [mkAi('c3', 'v-2', 'Cold patched V2', 'zh-Hant')], {
      persistableVaultIds: new Set(['v-1', 'v-2']),
    });
    const patchedReload = getFeedDigestCacheEntry('acct-1', undefined);
    expect(patchedReload?.enrichments.get('c2')?.summary).toBe('Keep V2');
    expect(patchedReload?.enrichments.get('c3')?.summary).toBe('Cold patched V2');

    // 2. Existing per-space entry under profile.lang='' (Auto on an English browser -> lang='en') must NOT merge stale items
    // when profile.lang changes to explicit 'en' (still lang='en'!).
    const resAuto = {
      ...mkRes([mkAi('old-1', 'v-ptt', 'Old Auto zh-Hant summary', 'zh-Hant')]),
      profile: { ...DEFAULT_FEED_TASTE_PROFILE, lang: '' },
    };
    putFeedDigestCacheEntry('acct-1', 'v-ptt', resAuto, {
      lang: 'en',
      spaceSummaryLang: '',
      persistable: true,
      now: t0,
    });
    const resForcedEn = {
      ...mkRes([mkAi('new-1', 'v-ptt', 'New forced EN summary', 'en')]),
      profile: { ...DEFAULT_FEED_TASTE_PROFILE, lang: 'en' },
    };
    seedFeedDigestCacheFromGlobal('acct-1', resForcedEn, new Set(['v-ptt']), 'en', {
      now: t0 + 500,
    });
    const updated = getFeedDigestCacheEntry('acct-1', 'v-ptt');
    expect(updated?.enrichments.get('new-1')?.summary).toBe('New forced EN summary');
    expect(updated?.enrichments.has('old-1')).toBe(false);
  });

  it('promotes an unknown-spaceSummaryLang RAM entry once the vault loads from Dexie', () => {
    const t0 = Date.now();
    // Cold load before Dexie populated vaults leaves `spaceSummaryLang` undefined.
    putFeedDigestCacheEntry('acct-1', 'v-en', mkRes([mkAi('e1', 'v-en', 'English summary', 'en')]), {
      lang: 'en',
      persistable: false,
      now: t0,
    });
    expect(getFeedDigestCacheEntry('acct-1', 'v-en', undefined, { expectedSpaceSummaryLang: 'en' })?.enrichments.get('e1')?.summary).toBe('English summary');

    // Promoting once Dexie confirms `summaryLang: 'en'` stamps and persists `spaceSummaryLang: 'en'`.
    persistFeedDigestScopeIfEligible('acct-1', 'v-en', 'en');
    const savedBlob = storage.get('notes.feedDigestCache.v1:acct-1');
    expect(savedBlob).toBeTruthy();
    clearFeedDigestCache('acct-1');
    if (savedBlob) storage.set('notes.feedDigestCache.v1:acct-1', savedBlob);
    expect(getFeedDigestCacheEntry('acct-1', 'v-en', undefined, { expectedSpaceSummaryLang: 'en' })?.enrichments.get('e1')?.summary).toBe('English summary');
    expect(getFeedDigestCacheEntry('acct-1', 'v-en', undefined, { expectedSpaceSummaryLang: 'ja' })).toBeNull();
  });
});
