import { useEffect, useRef } from 'react';
import { isFeedSpace } from '../domain/chatSettings';
import {
  DEFAULT_FEED_TASTE_PROFILE,
  type FeedBriefing,
  type FeedCardAi,
  type FeedTasteProfile,
} from '../domain/feedDigest';
import type { FeedBoardDiscovery } from '../domain/feedAdaptive';
import { BEFORE_LOCK_EVENT } from '../domain/locks';
import { decodeEmbedding } from '../domain/photoVision';
import { vaultAllowsCloudTranslate } from '../domain/privacyTiers';
import type { Vault } from '../domain/types';
import { useCardsSelect, useServices } from '../state/CardsContext';
import { fetchFeedDigestState, getRequestAccount } from '../sync/http';
import type { FeedDigestStateResponse } from '../sync/protocol';
import {
  clearCachedFeedCardAiForVault,
  getFeedAutoSummarizePrefsVersion,
  putCachedFeedCardAiBatch,
  updateFeedAutoSummarizePrefs,
} from './feedAutoSummarizePrefs';
import {
  clearFeedCommentsCacheForVault,
  isVaultFeedCommentsCacheEligible,
  isVaultFeedCommentSummaryCacheEligible,
  pruneIneligibleFeedCommentsCache,
} from './feedCommentsCache';
import {
  captureFeedInteractionsHydrationToken,
  hydrateFeedInteractions,
  registerFeedInteractionsHydration,
} from './feedInteractions';
import { defaultTargetLanguage, sameLanguageCode } from './translate';
import { useViewOnly } from './viewOnly';

/**
 * Per-account, per-space Stale-While-Revalidate cache for Feed Newsroom digest state
 * (`enrichments`, decoded `embeddings`, `profile`, `votes`, `discoveries`, and frozen
 * ranking snapshot).
 *
 * - RAM cache: bounded LRU per account (`MAX_SCOPES_PER_ACCOUNT = 16`), holds already-decoded
 *   `Int8Array` embeddings and frozen ranking snapshots so switching Feed Spaces renders at t=0ms
 *   with zero network wait and zero list order jump.
 * - `localStorage` persistence: stores compact `FeedCardAi` summaries & profile ONLY for open,
 *   non-encrypted, unlocked, visible, Cloud-AI-enabled Feed Spaces so even a fresh page load
 *   shows already-summarized posts immediately on first paint.
 * - Privacy & multi-account: strictly keyed by `accountId`, cleared on sign-out/account deletion
 *   and `BEFORE_LOCK_EVENT`, and never caches encrypted, PIN-locked, hidden, or Cloud-AI-off spaces.
 */

export const FEED_DIGEST_FRESH_MS = 300_000;
const STORAGE_PREFIX = 'notes.feedDigestCache.v1:';
const MAX_SCOPES_PER_ACCOUNT = 16;
const MAX_PERSISTED_SCOPES = 16;
const MAX_PERSISTED_ENRICHMENTS_PER_SCOPE = 200;
const PERSISTED_MAX_AGE_MS = 7 * 86_400_000;

export interface FeedRankingSnapshot {
  profile: FeedTasteProfile;
  votes: ReadonlyMap<string, -1 | 0 | 1>;
  now: number;
}

export interface FeedDigestCacheEntry {
  scopeKey: string;
  lang: string;
  /** Space's configured `chat.feed.summaryLang` at fetch time (`''`, `'auto'`, `'zh-Hant'`, `'en'`, ...). */
  spaceSummaryLang?: string;
  fetchedAt: number;
  aiAvailable: boolean;
  profile: FeedTasteProfile;
  enrichments: ReadonlyMap<string, FeedCardAi>;
  embeddingsByCard: ReadonlyMap<string, Int8Array>;
  votes: ReadonlyMap<string, -1 | 0 | 1>;
  discoveries: readonly FeedBoardDiscovery[];
  latestMorningBriefing: FeedBriefing | null;
  rankingSnapshot: FeedRankingSnapshot;
  /** True when seeded from a global `/api/feeds/digest` call rather than a direct space-scoped fetch. */
  seededFromGlobal?: boolean;
}

interface PersistedScope {
  lang: string;
  spaceSummaryLang?: string;
  fetchedAt: number;
  aiAvailable: boolean;
  enrichments: FeedCardAi[];
  votes: Record<string, -1 | 0 | 1>;
}

interface PersistedAccountBlob {
  profile?: FeedTasteProfile;
  scopes: Record<string, PersistedScope>;
}

const ramByAccount = new Map<string, Map<string, FeedDigestCacheEntry>>();
const warmedAccounts = new Set<string>();
const inflightWarmup = new Set<string>();
const hydratedAccounts = new Set<string>();
let cacheGeneration = 0;

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener(BEFORE_LOCK_EVENT, () => {
    cacheGeneration++;
    ramByAccount.clear();
    warmedAccounts.clear();
    inflightWarmup.clear();
    hydratedAccounts.clear();
  });
}

export function feedDigestScopeKey(vaultId?: string | null): string {
  return vaultId ? vaultId : '__all__';
}

export function isVaultFeedCacheEligible(v: Vault | undefined): boolean {
  return (
    !!v &&
    !v.encryption &&
    v.lock !== 'pin' &&
    !v.pin &&
    !v.hidden &&
    !v.members_need_pin &&
    !v.withheld &&
    vaultAllowsCloudTranslate(v)
  );
}

function storageKey(accountId: string): string {
  return `${STORAGE_PREFIX}${accountId}`;
}

function readPersisted(accountId: string): PersistedAccountBlob | null {
  if (!accountId || accountId === 'local' || typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(storageKey(accountId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as PersistedAccountBlob;
    if (!parsed || typeof parsed !== 'object' || !parsed.scopes || typeof parsed.scopes !== 'object') return null;
    return parsed;
  } catch {
    return null;
  }
}

function writePersisted(accountId: string, blob: PersistedAccountBlob): void {
  if (!accountId || accountId === 'local' || typeof window === 'undefined') return;
  try {
    // Keep up to MAX_PERSISTED_SCOPES scopes, preferring scopes that actually have cached summaries
    // so empty background-warmed Feed Spaces never evict an active space's persisted summaries.
    const entries = Object.entries(blob.scopes)
      .sort((a, b) => {
        const aHas = (a[1].enrichments?.length ?? 0) > 0 ? 1 : 0;
        const bHas = (b[1].enrichments?.length ?? 0) > 0 ? 1 : 0;
        if (bHas !== aHas) return bHas - aHas;
        return (b[1].fetchedAt ?? 0) - (a[1].fetchedAt ?? 0);
      })
      .slice(0, MAX_PERSISTED_SCOPES);
    const trimmed: PersistedAccountBlob = {
      ...(blob.profile ? { profile: blob.profile } : {}),
      scopes: Object.fromEntries(entries),
    };
    window.localStorage.setItem(storageKey(accountId), JSON.stringify(trimmed));
  } catch {
    // Ignore Safari private mode / storage quota errors.
  }
}

function removePersisted(accountId: string): void {
  if (!accountId || accountId === 'local' || typeof window === 'undefined') return;
  try {
    window.localStorage.removeItem(storageKey(accountId));
  } catch {
    // Ignore.
  }
}

function accountMap(accountId: string): Map<string, FeedDigestCacheEntry> {
  let map = ramByAccount.get(accountId);
  if (!map) {
    map = new Map();
    ramByAccount.set(accountId, map);
  }
  return map;
}

function setLruEntry(map: Map<string, FeedDigestCacheEntry>, key: string, entry: FeedDigestCacheEntry): void {
  if (map.has(key)) map.delete(key);
  else if (map.size >= MAX_SCOPES_PER_ACCOUNT) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, entry);
}

function ensureHydratedFromStorage(accountId: string): void {
  if (!accountId || accountId === 'local' || hydratedAccounts.has(accountId)) return;
  hydratedAccounts.add(accountId);
  const persisted = readPersisted(accountId);
  if (!persisted) return;
  const now = Date.now();
  const baseProfile: FeedTasteProfile = persisted.profile
    ? { ...DEFAULT_FEED_TASTE_PROFILE, ...persisted.profile }
    : DEFAULT_FEED_TASTE_PROFILE;
  const map = accountMap(accountId);
  for (const [scopeKey, scope] of Object.entries(persisted.scopes)) {
    if (!scope || typeof scope !== 'object' || now - (scope.fetchedAt ?? 0) > PERSISTED_MAX_AGE_MS) continue;
    if (map.has(scopeKey)) continue;
    const aiMap = new Map<string, FeedCardAi>();
    for (const item of Array.isArray(scope.enrichments) ? scope.enrichments : []) {
      if (item && typeof item.cardId === 'string' && typeof item.summary === 'string') {
        aiMap.set(item.cardId, item);
      }
    }
    const voteMap = new Map<string, -1 | 0 | 1>();
    if (scope.votes && typeof scope.votes === 'object') {
      for (const [k, v] of Object.entries(scope.votes)) {
        if (v === -1 || v === 0 || v === 1) voteMap.set(k, v);
      }
    }
    // Persisted entries always have fetchedAt = 0 in RAM so the UI paints immediately at t=0ms
    // AND quietly revalidates fresh data in the background once.
    setLruEntry(map, scopeKey, {
      scopeKey,
      lang: typeof scope.lang === 'string' ? scope.lang : '',
      spaceSummaryLang: typeof scope.spaceSummaryLang === 'string' ? scope.spaceSummaryLang : '',
      fetchedAt: 0,
      aiAvailable: scope.aiAvailable !== false,
      profile: baseProfile,
      enrichments: aiMap,
      embeddingsByCard: new Map(),
      votes: voteMap,
      discoveries: [],
      latestMorningBriefing: null,
      rankingSnapshot: { profile: baseProfile, votes: new Map(voteMap), now },
    });
  }
}

function decodeEmbeddingsRecord(raw: Record<string, string> | undefined): Map<string, Int8Array> {
  const out = new Map<string, Int8Array>();
  if (!raw) return out;
  for (const [id, b64] of Object.entries(raw)) {
    const vec = decodeEmbedding(b64);
    if (vec) out.set(id, vec);
  }
  return out;
}

export function getFeedDigestCacheEntry(
  accountId: string | undefined | null,
  vaultId: string | undefined | null,
  expectedLang?: string,
  opts?: { expectedSpaceSummaryLang?: string },
): FeedDigestCacheEntry | null {
  if (!accountId || accountId === 'local') return null;
  ensureHydratedFromStorage(accountId);
  const scopeKey = feedDigestScopeKey(vaultId);
  const map = ramByAccount.get(accountId);
  const hit = map?.get(scopeKey) ?? null;
  if (!hit) return null;
  if (
    opts?.expectedSpaceSummaryLang !== undefined &&
    hit.spaceSummaryLang !== undefined &&
    hit.spaceSummaryLang !== opts.expectedSpaceSummaryLang
  ) {
    return null;
  }
  if (expectedLang && hit.lang && !sameLanguageCode(hit.lang, expectedLang)) {
    return null;
  }
  // Touch LRU recency.
  map!.delete(scopeKey);
  map!.set(scopeKey, hit);
  return hit;
}

export function isFeedDigestCacheFresh(entry: FeedDigestCacheEntry | null, now = Date.now()): boolean {
  if (!entry || entry.fetchedAt <= 0 || entry.seededFromGlobal) return false;
  return now - entry.fetchedAt < FEED_DIGEST_FRESH_MS;
}

export function putFeedDigestCacheEntry(
  accountId: string | undefined | null,
  vaultId: string | undefined | null,
  res: FeedDigestStateResponse,
  opts: {
    lang: string;
    spaceSummaryLang?: string;
    persistable: boolean;
    preserveRankingSnapshot?: boolean;
    seededFromGlobal?: boolean;
    now?: number;
  },
): FeedDigestCacheEntry | null {
  if (!accountId || accountId === 'local') return null;
  ensureHydratedFromStorage(accountId);
  const now = opts.now ?? Date.now();
  const scopeKey = feedDigestScopeKey(vaultId);
  const map = accountMap(accountId);
  const prev = map.get(scopeKey);
  const profile: FeedTasteProfile = { ...DEFAULT_FEED_TASTE_PROFILE, ...res.profile };

  const aiMap = new Map<string, FeedCardAi>();
  for (const item of res.enrichments) {
    if (item?.cardId) aiMap.set(item.cardId, item);
  }
  const voteMap = new Map<string, -1 | 0 | 1>();
  for (const [k, v] of Object.entries(res.votes ?? {})) {
    voteMap.set(k, v);
  }
  const embeddingsByCard = decodeEmbeddingsRecord(res.embeddings);

  const rankingSnapshot: FeedRankingSnapshot =
    opts.preserveRankingSnapshot && prev?.rankingSnapshot
      ? prev.rankingSnapshot
      : { profile, votes: new Map(voteMap), now };

  const spaceSummaryLang = opts.spaceSummaryLang;
  const entry: FeedDigestCacheEntry = {
    scopeKey,
    lang: opts.lang,
    ...(spaceSummaryLang !== undefined ? { spaceSummaryLang } : {}),
    fetchedAt: now,
    aiAvailable: res.aiAvailable,
    profile,
    enrichments: aiMap,
    embeddingsByCard,
    votes: voteMap,
    discoveries: res.discoveries ?? [],
    latestMorningBriefing: res.latestMorningBriefing ?? null,
    rankingSnapshot,
    seededFromGlobal: opts.seededFromGlobal,
  };
  setLruEntry(map, scopeKey, entry);

  if (opts.persistable) {
    persistScopeEntry(accountId, entry);
  }
  return entry;
}

function persistScopeEntry(accountId: string, entry: FeedDigestCacheEntry): void {
  const persisted = readPersisted(accountId) ?? { scopes: {} };
  persisted.profile = entry.profile;
  const compactEnrichments = [...entry.enrichments.values()].slice(0, MAX_PERSISTED_ENRICHMENTS_PER_SCOPE);
  const compactVotes: Record<string, -1 | 0 | 1> = {};
  let vCount = 0;
  for (const [k, v] of entry.votes) {
    if (vCount++ >= 250) break;
    compactVotes[k] = v;
  }
  persisted.scopes[entry.scopeKey] = {
    lang: entry.lang,
    ...(entry.spaceSummaryLang ? { spaceSummaryLang: entry.spaceSummaryLang } : {}),
    fetchedAt: entry.fetchedAt,
    aiAvailable: entry.aiAvailable,
    enrichments: compactEnrichments,
    votes: compactVotes,
  };
  writePersisted(accountId, persisted);
}

/**
 * Promotes an existing in-memory digest entry into `localStorage` once its vault loads and is confirmed
 * open & Cloud-AI-eligible (covers the race where `GET /api/feeds/digest` resolves before Dexie syncs a newly created Space).
 */
export function persistFeedDigestScopeIfEligible(
  accountId: string | undefined | null,
  vaultId: string | undefined | null,
  expectedSpaceSummaryLang?: string,
): void {
  if (!accountId || accountId === 'local' || !vaultId) return;
  const scopeKey = feedDigestScopeKey(vaultId);
  const map = ramByAccount.get(accountId);
  const entry = map?.get(scopeKey);
  if (!entry || entry.enrichments.size === 0) return;
  if (
    expectedSpaceSummaryLang !== undefined &&
    entry.spaceSummaryLang !== undefined &&
    entry.spaceSummaryLang !== expectedSpaceSummaryLang
  ) {
    return;
  }
  const promoted: FeedDigestCacheEntry =
    expectedSpaceSummaryLang !== undefined && entry.spaceSummaryLang === undefined
      ? { ...entry, spaceSummaryLang: expectedSpaceSummaryLang }
      : entry;
  if (promoted !== entry && map) {
    map.set(scopeKey, promoted);
  }
  const persisted = readPersisted(accountId);
  const existing = persisted?.scopes[scopeKey];
  if (
    existing &&
    existing.fetchedAt >= promoted.fetchedAt &&
    existing.enrichments.length >= promoted.enrichments.size &&
    (existing.spaceSummaryLang ?? '') === (promoted.spaceSummaryLang ?? '')
  ) {
    return;
  }
  persistScopeEntry(accountId, promoted);
}

/**
 * Splits a global `GET /api/feeds/digest` response into per-space cache entries for every eligible open
 * Cloud-AI Feed Space so clicking into any Feed Space (e.g., PTT, Dcard) renders existing AI summaries at t=0ms.
 * Strictly filters out ineligible (encrypted, PIN-locked, hidden, Cloud-AI-off) vaults BEFORE storing in
 * either RAM or `localStorage` under `scopes.__all__`.
 */
export function seedFeedDigestCacheFromGlobal(
  accountId: string | undefined | null,
  res: FeedDigestStateResponse,
  eligibleFeedVaultIds: ReadonlySet<string>,
  lang: string,
  opts: {
    now?: number;
    preserveRankingSnapshot?: boolean;
    spaceSummaryLangByVault?: ReadonlyMap<string, string>;
  } = {},
): void {
  if (!accountId || accountId === 'local') return;
  const now = opts.now ?? Date.now();
  const preserveRankingSnapshot = opts.preserveRankingSnapshot ?? true;
  ensureHydratedFromStorage(accountId);
  warmedAccounts.add(accountId);

  const filteredEnrichments = res.enrichments.filter((item) => !!item?.vaultId && eligibleFeedVaultIds.has(item.vaultId));
  const eligibleCardIds = new Set(filteredEnrichments.map((e) => e.cardId));
  const filteredVotes: Record<string, -1 | 0 | 1> = {};
  for (const [cardId, v] of Object.entries(res.votes ?? {})) {
    if (eligibleCardIds.has(cardId)) filteredVotes[cardId] = v;
  }
  const rawEmbeddings = res.embeddings ?? {};
  const filteredEmbeddings: Record<string, string> = {};
  for (const [cardId, b64] of Object.entries(rawEmbeddings)) {
    if (eligibleCardIds.has(cardId)) filteredEmbeddings[cardId] = b64;
  }

  // Store global `'__all__'` scope strictly with eligible open vaults only.
  putFeedDigestCacheEntry(
    accountId,
    undefined,
    {
      ...res,
      enrichments: filteredEnrichments,
      votes: filteredVotes,
      embeddings: filteredEmbeddings,
    },
    {
      lang,
      persistable: eligibleFeedVaultIds.size > 0,
      preserveRankingSnapshot,
      now,
    },
  );

  const byVault = new Map<string, FeedCardAi[]>();
  for (const vid of eligibleFeedVaultIds) byVault.set(vid, []);
  for (const item of filteredEnrichments) {
    let bucket = byVault.get(item.vaultId);
    if (!bucket) {
      bucket = [];
      byVault.set(item.vaultId, bucket);
    }
    bucket.push(item);
  }

  for (const [vid, items] of byVault) {
    const nextSpaceLang = opts.spaceSummaryLangByVault?.get(vid) ?? '';
    const existing = ramByAccount.get(accountId)?.get(vid);
    const existingMatchesSpaceLang =
      existing?.spaceSummaryLang !== undefined && existing.spaceSummaryLang === nextSpaceLang;
    const existingMatchesProfileLang =
      nextSpaceLang !== '' || (existing?.profile.lang || '') === (res.profile.lang || '');
    const existingMatchesLang = !existing?.lang || sameLanguageCode(existing.lang, lang);
    const existingLangCompatible = existingMatchesSpaceLang && existingMatchesProfileLang && existingMatchesLang;
    // Don't downgrade a fresher direct per-space fetch with a global slice (unless its effective language changed).
    if (
      existing &&
      existingLangCompatible &&
      !existing.seededFromGlobal &&
      existing.fetchedAt > 0 &&
      now - existing.fetchedAt < FEED_DIGEST_FRESH_MS
    ) {
      continue;
    }
    const scopedEmbeddings: Record<string, string> = {};
    const scopedVotes: Record<string, -1 | 0 | 1> = {};
    for (const item of items) {
      if (filteredEmbeddings[item.cardId]) scopedEmbeddings[item.cardId] = filteredEmbeddings[item.cardId];
      if (filteredVotes[item.cardId] !== undefined) scopedVotes[item.cardId] = filteredVotes[item.cardId];
    }
    // Preserve any existing space-specific enrichments not included in the global top-300 cap ONLY when
    // spaceSummaryLang, inherited profile.lang, and resolved lang all match.
    const mergedEnrichments = [...items];
    if (existing && existingLangCompatible) {
      const seen = new Set(items.map((x) => x.cardId));
      for (const oldItem of existing.enrichments.values()) {
        if (!seen.has(oldItem.cardId)) mergedEnrichments.push(oldItem);
      }
    }
    putFeedDigestCacheEntry(
      accountId,
      vid,
      {
        ...res,
        enrichments: mergedEnrichments,
        votes: scopedVotes,
        embeddings: scopedEmbeddings,
        discoveries: [...(existing?.discoveries ?? [])],
        latestMorningBriefing: null,
      },
      {
        lang,
        spaceSummaryLang: nextSpaceLang,
        // Don't persist empty background-warmed spaces into localStorage (keeps storage lean & prevents eviction).
        persistable: mergedEnrichments.length > 0,
        preserveRankingSnapshot: true,
        seededFromGlobal: true,
        now,
      },
    );
  }
}

export function patchFeedDigestCacheEnrichments(
  accountId: string | undefined | null,
  items: readonly FeedCardAi[],
  opts?: { persistableVaultIds?: ReadonlySet<string> },
): void {
  if (!accountId || accountId === 'local' || items.length === 0) return;
  ensureHydratedFromStorage(accountId);
  const map = ramByAccount.get(accountId);
  if (!map) return;
  const persisted = readPersisted(accountId);
  let persistedDirty = false;
  for (const [scopeKey, entry] of map) {
    let changed = false;
    let nextEnrichments: Map<string, FeedCardAi> | null = null;
    for (const item of items) {
      if (!item?.cardId || !item.summary) continue;
      if (scopeKey === '__all__') {
        // Never leak private/PIN-locked/hidden/no-AI vault summaries into the global `__all__` cache.
        if (opts?.persistableVaultIds && !opts.persistableVaultIds.has(item.vaultId)) continue;
      } else if (item.vaultId !== scopeKey) {
        continue;
      }
      if (!nextEnrichments) nextEnrichments = new Map(entry.enrichments);
      nextEnrichments.set(item.cardId, item);
      changed = true;
    }
    if (changed && nextEnrichments) {
      map.set(scopeKey, { ...entry, enrichments: nextEnrichments });
      if (persisted?.scopes[scopeKey]) {
        const canPersistScope =
          scopeKey === '__all__'
            ? true
            : !opts?.persistableVaultIds || opts.persistableVaultIds.has(scopeKey);
        if (canPersistScope) {
          const persistableItems = [...nextEnrichments.values()]
            .filter((e) => !opts?.persistableVaultIds || opts.persistableVaultIds.has(e.vaultId))
            .slice(0, MAX_PERSISTED_ENRICHMENTS_PER_SCOPE);
          persisted.scopes[scopeKey] = {
            ...persisted.scopes[scopeKey],
            enrichments: persistableItems,
          };
          persistedDirty = true;
        }
      }
    }
  }
  if (persisted && persistedDirty) writePersisted(accountId, persisted);
}

/**
 * Purges any RAM or `localStorage` cached scopes/enrichments belonging to vaults that are no longer
 * eligible (e.g. encrypted, PIN-locked, hidden, or Cloud AI disabled locally or on another device).
 */
export function pruneIneligibleFeedDigestCache(
  accountId: string | undefined | null,
  eligibleVaultIds: ReadonlySet<string>,
): void {
  if (!accountId || accountId === 'local') return;
  ensureHydratedFromStorage(accountId);
  const map = ramByAccount.get(accountId);
  if (map) {
    for (const [scopeKey, entry] of [...map.entries()]) {
      if (scopeKey === '__all__') {
        let removed = false;
        const next = new Map<string, FeedCardAi>();
        for (const [cid, ai] of entry.enrichments) {
          if (eligibleVaultIds.has(ai.vaultId)) next.set(cid, ai);
          else removed = true;
        }
        if (removed) map.set('__all__', { ...entry, enrichments: next });
      } else if (!eligibleVaultIds.has(scopeKey)) {
        map.delete(scopeKey);
      }
    }
  }
  const persisted = readPersisted(accountId);
  if (persisted) {
    let dirty = false;
    for (const scopeKey of Object.keys(persisted.scopes)) {
      if (scopeKey === '__all__') {
        const prev = persisted.scopes.__all__.enrichments;
        const next = prev.filter((e) => eligibleVaultIds.has(e.vaultId));
        if (next.length !== prev.length) {
          persisted.scopes.__all__.enrichments = next;
          dirty = true;
        }
      } else if (!eligibleVaultIds.has(scopeKey)) {
        delete persisted.scopes[scopeKey];
        dirty = true;
      }
    }
    if (dirty) writePersisted(accountId, persisted);
  }
}

export function patchFeedDigestCacheProfile(
  accountId: string | undefined | null,
  profile: FeedTasteProfile,
  opts?: { rerankScopeKey?: string; rerankAll?: boolean },
): void {
  if (!accountId || accountId === 'local') return;
  cacheGeneration++;
  const clean: FeedTasteProfile = { ...DEFAULT_FEED_TASTE_PROFILE, ...profile };
  const map = ramByAccount.get(accountId);
  const now = Date.now();
  const nextProfileLang = clean.lang || '';
  if (map) {
    for (const [scopeKey, entry] of [...map.entries()]) {
      const prevProfileLang = entry.profile.lang || '';
      const profileLangChanged = prevProfileLang !== nextProfileLang;
      // Only invalidate scopes that inherit account `profile.lang` (`!entry.spaceSummaryLang` or global `__all__`).
      const inheritsProfileLang = scopeKey === '__all__' || !entry.spaceSummaryLang;
      const directLangMismatch = !!(nextProfileLang && inheritsProfileLang && entry.lang && !sameLanguageCode(nextProfileLang, entry.lang));
      if ((profileLangChanged && inheritsProfileLang) || directLangMismatch) {
        map.delete(scopeKey);
        continue;
      }
      const shouldRerank = opts?.rerankAll || (opts?.rerankScopeKey && opts.rerankScopeKey === scopeKey);
      map.set(scopeKey, {
        ...entry,
        profile: clean,
        rankingSnapshot: shouldRerank
          ? { profile: clean, votes: entry.rankingSnapshot.votes, now }
          : entry.rankingSnapshot,
      });
    }
  }
  const persisted = readPersisted(accountId);
  if (persisted) {
    const prevPersistedLang = persisted.profile?.lang || '';
    const profileLangChanged = prevPersistedLang !== nextProfileLang;
    persisted.profile = clean;
    for (const [k, sc] of Object.entries(persisted.scopes)) {
      const inheritsProfileLang = k === '__all__' || !sc.spaceSummaryLang;
      const directLangMismatch = !!(nextProfileLang && inheritsProfileLang && sc.lang && !sameLanguageCode(nextProfileLang, sc.lang));
      if ((profileLangChanged && inheritsProfileLang) || directLangMismatch) {
        delete persisted.scopes[k];
      }
    }
    writePersisted(accountId, persisted);
  }
}

export function clearFeedDigestCacheForVault(accountId: string | undefined | null, vaultId: string): void {
  if (!accountId || accountId === 'local' || !vaultId) return;
  cacheGeneration++;
  const map = ramByAccount.get(accountId);
  if (map) {
    map.delete(vaultId);
    const globalEntry = map.get('__all__');
    if (globalEntry) {
      const next = new Map<string, FeedCardAi>();
      for (const [k, v] of globalEntry.enrichments) {
        if (v.vaultId !== vaultId) next.set(k, v);
      }
      // Mark `__all__` stale (`fetchedAt: 0`) so SWR still paints remaining Spaces at t=0ms
      // while forcing immediate background revalidation to fetch `vaultId`'s new-language summaries.
      map.set('__all__', { ...globalEntry, enrichments: next, fetchedAt: 0 });
    }
  }
  const persisted = readPersisted(accountId);
  if (persisted) {
    let dirty = false;
    if (persisted.scopes[vaultId]) {
      delete persisted.scopes[vaultId];
      dirty = true;
    }
    if (persisted.scopes.__all__) {
      persisted.scopes.__all__.enrichments = persisted.scopes.__all__.enrichments.filter((e) => e.vaultId !== vaultId);
      dirty = true;
    }
    if (dirty) writePersisted(accountId, persisted);
  }
}

export function clearFeedDigestCache(accountId?: string): void {
  cacheGeneration++;
  if (accountId) {
    ramByAccount.delete(accountId);
    warmedAccounts.delete(accountId);
    inflightWarmup.delete(accountId);
    hydratedAccounts.delete(accountId);
    removePersisted(accountId);
  } else {
    for (const acct of [...ramByAccount.keys(), ...hydratedAccounts]) {
      removePersisted(acct);
    }
    ramByAccount.clear();
    warmedAccounts.clear();
    inflightWarmup.clear();
    hydratedAccounts.clear();
  }
}

/**
 * Quietly warms all open Cloud-AI Feed Spaces' summaries once per browser session after initial paint,
 * and prunes any cached entries for spaces that became locked/hidden/encrypted/Cloud-AI-disabled.
 */
export function useFeedDigestWarmup(): void {
  const { accountId } = useServices();
  const viewOnly = useViewOnly();
  const vaults = useCardsSelect((v) => v.vaults);
  const vaultsRef = useRef(vaults);
  vaultsRef.current = vaults;

  const eligibleAllVaultKey = vaults
    .filter((v) => isVaultFeedCacheEligible(v))
    .map((v) => v.id)
    .sort()
    .join(',');

  const eligibleCommentsVaultKey = vaults
    .filter((v) => isVaultFeedCommentsCacheEligible(v))
    .map((v) => `${v.id}:${isVaultFeedCommentSummaryCacheEligible(v) ? 1 : 0}`)
    .sort()
    .join(',');

  const eligibleFeedVaultKey = vaults
    .filter((v) => isFeedSpace(v) && isVaultFeedCacheEligible(v))
    .map((v) => v.id)
    .sort()
    .join(',');

  const summaryLangSignature = vaults
    .filter((v) => isFeedSpace(v))
    .map((v) => `${v.id}=${v.chat?.feed?.summaryLang ?? ''}`)
    .sort()
    .join('|');
  const prevSummaryLangByVaultRef = useRef<Map<string, string>>(new Map());

  // Whenever a Feed Space's `summaryLang` changes (locally, from sync, or on fresh reload against stale localStorage),
  // purge any cached summaries for that vault whose stored `spaceSummaryLang` no longer matches.
  useEffect(() => {
    if (!accountId || accountId === 'local') {
      prevSummaryLangByVaultRef.current = new Map();
      return;
    }
    ensureHydratedFromStorage(accountId);
    const prev = prevSummaryLangByVaultRef.current;
    const next = new Map<string, string>();
    const map = ramByAccount.get(accountId);
    for (const v of vaultsRef.current) {
      if (!isFeedSpace(v)) continue;
      const lang = v.chat?.feed?.summaryLang ?? '';
      next.set(v.id, lang);
      const cachedEntry = map?.get(v.id);
      const storedMismatch =
        !!cachedEntry && cachedEntry.spaceSummaryLang !== undefined && cachedEntry.spaceSummaryLang !== lang;
      if ((prev.has(v.id) && prev.get(v.id) !== lang) || storedMismatch) {
        clearFeedDigestCacheForVault(accountId, v.id);
        clearCachedFeedCardAiForVault(accountId, v.id);
        clearFeedCommentsCacheForVault(accountId, v.id);
      }
    }
    prevSummaryLangByVaultRef.current = next;
  }, [accountId, summaryLangSignature]);

  // Whenever vault privacy metadata changes (locally or from sync), purge any newly ineligible scopes immediately.
  useEffect(() => {
    if (!accountId || accountId === 'local' || vaultsRef.current.length === 0) return;
    const eligibleAll = new Set(vaultsRef.current.filter((v) => isVaultFeedCacheEligible(v)).map((v) => v.id));
    pruneIneligibleFeedDigestCache(accountId, eligibleAll);
    const eligibleComments = new Set(
      vaultsRef.current.filter((v) => isVaultFeedCommentsCacheEligible(v)).map((v) => v.id),
    );
    const eligibleSummaries = new Set(
      vaultsRef.current.filter((v) => isVaultFeedCommentSummaryCacheEligible(v)).map((v) => v.id),
    );
    pruneIneligibleFeedCommentsCache(accountId, eligibleComments, eligibleSummaries);
  }, [accountId, eligibleAllVaultKey, eligibleCommentsVaultKey]);

  useEffect(() => {
    if (viewOnly || !accountId || accountId === 'local' || !eligibleFeedVaultKey) return;
    if (warmedAccounts.has(accountId) || inflightWarmup.has(accountId)) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return;

    let cancelled = false;
    const timer = window.setTimeout(() => {
      if (cancelled || warmedAccounts.has(accountId) || inflightWarmup.has(accountId)) return;
      if (getRequestAccount() && getRequestAccount() !== accountId) return;
      inflightWarmup.add(accountId);
      const startedGen = cacheGeneration;
      const startedPrefsVersion = getFeedAutoSummarizePrefsVersion();
      const startedSpaceLangs = new Map<string, string>();
      for (const v of vaultsRef.current) {
        if (isFeedSpace(v)) startedSpaceLangs.set(v.id, v.chat?.feed?.summaryLang ?? '');
      }
      const browserLang = defaultTargetLanguage(typeof navigator === 'undefined' ? 'en' : navigator.language);
      const startedToken = captureFeedInteractionsHydrationToken(accountId);
      const reqPromise = fetchFeedDigestState({ limit: 300, lang: browserLang }, accountId);
      registerFeedInteractionsHydration(accountId, 'all', reqPromise);
      void reqPromise
        .then((res) => {
          const voteCount = Object.keys(res.votes ?? {}).length;
          const savedCount = Object.keys(res.saved ?? {}).length;
          hydrateFeedInteractions(accountId, res.votes, res.saved, {
            scopeKey: 'all',
            fullSavedScope: savedCount < 500,
            fullVoteScope: voteCount < 500,
            startedToken,
          });
          if (getRequestAccount() && getRequestAccount() !== accountId) return;
          if (cacheGeneration !== startedGen) return;
          const eligibleIds = new Set<string>();
          const skipVaultIds = new Set<string>();
          const spaceSummaryLangByVault = new Map<string, string>();
          for (const v of vaultsRef.current) {
            const currentSpaceLang = v.chat?.feed?.summaryLang ?? '';
            const langChangedInFlight =
              isFeedSpace(v) && startedSpaceLangs.has(v.id) && startedSpaceLangs.get(v.id) !== currentSpaceLang;
            if (!isVaultFeedCacheEligible(v) || langChangedInFlight) {
              skipVaultIds.add(v.id);
              continue;
            }
            if (isFeedSpace(v)) {
              eligibleIds.add(v.id);
              if (currentSpaceLang) spaceSummaryLangByVault.set(v.id, currentSpaceLang);
            }
          }
          if (eligibleIds.size === 0) return;
          const resolvedLang = res.profile.lang || browserLang;
          seedFeedDigestCacheFromGlobal(accountId, res, eligibleIds, resolvedLang, { spaceSummaryLangByVault });
          putCachedFeedCardAiBatch(accountId, res.enrichments, { skipVaultIds });
          if (getFeedAutoSummarizePrefsVersion() === startedPrefsVersion) {
            updateFeedAutoSummarizePrefs(accountId, res.profile);
          }
        })
        .catch(() => undefined)
        .finally(() => {
          inflightWarmup.delete(accountId);
        });
    }, 1200);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [accountId, viewOnly, eligibleFeedVaultKey]);
}
