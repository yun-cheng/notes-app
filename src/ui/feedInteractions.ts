import { useSyncExternalStore } from 'react';
import { vaultAllowsFeedAi, vaultIsOpenToFeedAi } from '../domain/privacyTiers';
import type { NoteCard, TodoCard, Vault } from '../domain/types';
import { fetchFeedDigestState, getRequestAccount, sendFeedFeedback } from '../sync/http';
import type { FeedFeedbackResponse } from '../sync/protocol';

/**
 * Shared reactive per-account store for in-app feed post interactions:
 * - **Like** (`vote = 1`, backed by `feed_feedback.vote` via `POST /api/feeds/feedback` — directly trains the personal ranking algorithm)
 * - **Save / Bookmark** (`saved = true`, backed by `feed_feedback.saved` — personal bookmark list distinct from Pin and Save to Space)
 *
 * Keeps `FeedNewsroom` cards, `Latest` stream bubbles, and `EntrySheet` post detail views 100% in sync
 * across navigation with per-card serialized mutations, confirmed-state rollback, and strict account isolation.
 */

export interface FeedInteractionsSnapshot {
  votes: ReadonlyMap<string, -1 | 0 | 1>;
  saved: ReadonlyMap<string, number>;
}

interface AccountBucket {
  votes: Map<string, -1 | 0 | 1>;
  confirmedVotes: Map<string, -1 | 0 | 1>;
  saved: Map<string, number>;
  confirmedSaved: Map<string, number>;
  voteSeq: Map<string, number>;
  saveSeq: Map<string, number>;
  mutationVersion: number;
  voteMutatedAt: Map<string, number>;
  saveMutatedAt: Map<string, number>;
  voteQueue: Map<string, Promise<unknown>>;
  saveQueue: Map<string, Promise<unknown>>;
  snapshot: FeedInteractionsSnapshot;
  hydratedScopes: Set<string>;
  inflightHydrate: Map<string, Promise<unknown>>;
}

export interface FeedInteractionsHydrationToken {
  accountId: string;
  globalClearEpoch: number;
  accountClearEpoch: number;
  mutationVersion: number;
}

const EMPTY_SNAPSHOT: FeedInteractionsSnapshot = {
  votes: new Map(),
  saved: new Map(),
};

const buckets = new Map<string, AccountBucket>();
const listeners = new Set<() => void>();
let globalClearEpoch = 0;
const accountClearEpochs = new Map<string, number>();

function emit() {
  for (const l of listeners) l();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function isBucketCurrent(accountId: string, b: AccountBucket): boolean {
  if (buckets.get(accountId) !== b) return false;
  const active = getRequestAccount();
  return !active || active === accountId;
}

function bucketFor(accountId: string): AccountBucket {
  let b = buckets.get(accountId);
  if (!b) {
    const votes = new Map<string, -1 | 0 | 1>();
    const saved = new Map<string, number>();
    b = {
      votes,
      confirmedVotes: new Map(),
      saved,
      confirmedSaved: new Map(),
      voteSeq: new Map(),
      saveSeq: new Map(),
      mutationVersion: 0,
      voteMutatedAt: new Map(),
      saveMutatedAt: new Map(),
      voteQueue: new Map(),
      saveQueue: new Map(),
      snapshot: { votes, saved },
      hydratedScopes: new Set(),
      inflightHydrate: new Map(),
    };
    buckets.set(accountId, b);
  }
  return b;
}

/** Captures a pre-fetch token so slow `/api/feeds/digest` responses cannot overwrite newer clicks or survive sign-out/switch. */
export function captureFeedInteractionsHydrationToken(accountId: string): FeedInteractionsHydrationToken {
  return {
    accountId,
    globalClearEpoch,
    accountClearEpoch: accountId ? (accountClearEpochs.get(accountId) ?? 0) : 0,
    mutationVersion: accountId ? (buckets.get(accountId)?.mutationVersion ?? 0) : 0,
  };
}

/** Registers an external `/api/feeds/digest` load (e.g. `FeedNewsroom`) so `ensureFeedInteractionsHydrated` dedupes against it. */
export function registerFeedInteractionsHydration(
  accountId: string,
  scopeKey: string,
  promise: Promise<unknown>,
): void {
  if (!accountId || !scopeKey) return;
  const active = getRequestAccount();
  if (active && active !== accountId) return;
  const b = bucketFor(accountId);
  b.inflightHydrate.set(scopeKey, promise);
  void promise.catch(() => undefined).finally(() => {
    if (buckets.get(accountId) === b && b.inflightHydrate.get(scopeKey) === promise) {
      b.inflightHydrate.delete(scopeKey);
    }
  });
}

function commitSnapshot(b: AccountBucket) {
  b.snapshot = {
    votes: new Map(b.votes),
    saved: new Map(b.saved),
  };
  emit();
}

/** True when a feed card supports server-backed in-app Like & Save/Bookmark actions. */
export function canInteractWithFeedCard(
  card: NoteCard | TodoCard | null | undefined,
  vault: Vault | null | undefined,
  viewOnly: boolean,
): boolean {
  if (viewOnly || !card || !card.feed || card.deleted || card.archived || card.template || card.seq <= 0) return false;
  return vaultAllowsFeedAi(vault);
}

/** What to say once a post is liked or shown less. In a PIN or hidden space that's kept on the post alone, and teaches nothing. */
export function feedVoteMessage(vote: 1 | -1, { teaches = true }: Pick<FeedFeedbackResponse, 'teaches'>): string {
  if (vote === 1) return teaches ? 'Liked · boosts similar topics & author' : 'Liked';
  return teaches ? 'Dialed down similar topics & author' : 'Shown less';
}

/** The Like button's tooltip, by the same rule. */
export function feedLikeTitle(liked: boolean, vault: Vault | undefined): string {
  const name = liked ? 'Liked' : 'Like';
  return vaultIsOpenToFeedAi(vault) ? `${name} · boosts similar posts in For You` : name;
}

/**
 * Hydrates server `votes` and `saved` maps from `/api/feeds/digest` into the shared store.
 * Preserves any card that currently has a newer local optimistic mutation in flight, and
 * reconciles stale entries only within `scopedCardIds` (when provided) so cards outside the
 * response scope (e.g., other spaces or older posts) are never wiped.
 */
export function hydrateFeedInteractions(
  accountId: string,
  votes: Record<string, -1 | 0 | 1> | undefined,
  saved: Record<string, number> | undefined,
  opts: {
    scopeKey?: string;
    scopedCardIds?: readonly string[];
    fullSavedScope?: boolean;
    fullVoteScope?: boolean;
    startedToken?: FeedInteractionsHydrationToken;
  } = {},
): void {
  if (!accountId) return;
  if (opts.startedToken) {
    if (
      opts.startedToken.accountId !== accountId ||
      opts.startedToken.globalClearEpoch !== globalClearEpoch ||
      opts.startedToken.accountClearEpoch !== (accountClearEpochs.get(accountId) ?? 0)
    ) {
      return;
    }
  }
  const active = getRequestAccount();
  if (active && active !== accountId) return;
  const b = bucketFor(accountId);
  const startedVersion = opts.startedToken?.mutationVersion;
  const voteLocked = (id: string) =>
    (b.voteSeq.get(id) ?? 0) > 0 || (startedVersion !== undefined && (b.voteMutatedAt.get(id) ?? 0) > startedVersion);
  const saveLocked = (id: string) =>
    (b.saveSeq.get(id) ?? 0) > 0 || (startedVersion !== undefined && (b.saveMutatedAt.get(id) ?? 0) > startedVersion);
  let changed = false;

  if (opts.scopeKey) b.hydratedScopes.add(opts.scopeKey);

  if (opts.scopedCardIds) {
    for (const id of opts.scopedCardIds) {
      if (!voteLocked(id) && (!votes || !(id in votes))) {
        b.confirmedVotes.delete(id);
        if (b.votes.delete(id)) changed = true;
      }
      if (!saveLocked(id) && (!saved || !(id in saved))) {
        b.confirmedSaved.delete(id);
        if (b.saved.delete(id)) changed = true;
      }
    }
  }

  if (opts.fullSavedScope && saved) {
    for (const id of [...b.saved.keys()]) {
      if (!saveLocked(id) && !(id in saved)) {
        b.confirmedSaved.delete(id);
        if (b.saved.delete(id)) changed = true;
      }
    }
  }

  if (opts.fullVoteScope && votes) {
    for (const id of [...b.votes.keys()]) {
      if (!voteLocked(id) && !(id in votes)) {
        b.confirmedVotes.delete(id);
        if (b.votes.delete(id)) changed = true;
      }
    }
  }

  if (votes) {
    for (const [cardId, v] of Object.entries(votes)) {
      // Never overwrite confirmed or live vote state for a card mutated after this hydration started.
      if (voteLocked(cardId)) continue;
      if (v === 1 || v === -1) {
        b.confirmedVotes.set(cardId, v);
        if (b.votes.get(cardId) !== v) {
          b.votes.set(cardId, v);
          changed = true;
        }
      } else {
        b.confirmedVotes.delete(cardId);
        if (b.votes.delete(cardId)) changed = true;
      }
    }
  }

  if (saved) {
    for (const [cardId, ts] of Object.entries(saved)) {
      // Never overwrite confirmed or live bookmark state for a card mutated after this hydration started.
      if (saveLocked(cardId)) continue;
      if (typeof ts === 'number' && Number.isFinite(ts) && ts > 0) {
        b.confirmedSaved.set(cardId, ts);
        if (b.saved.get(cardId) !== ts) {
          b.saved.set(cardId, ts);
          changed = true;
        }
      } else {
        b.confirmedSaved.delete(cardId);
        if (b.saved.delete(cardId)) changed = true;
      }
    }
  }

  if (changed) commitSnapshot(b);
}

/** Lazily loads `votes` & `saved` for a feed space when opening a feed post or stream outside `FeedNewsroom`. */
export function ensureFeedInteractionsHydrated(accountId: string, vaultId?: string): void {
  if (!accountId) return;
  const active = getRequestAccount();
  if (active && active !== accountId) return;
  const scopeKey = vaultId ? `vault:${vaultId}` : 'all';
  const b = bucketFor(accountId);
  if (
    b.hydratedScopes.has(scopeKey) ||
    b.inflightHydrate.has(scopeKey) ||
    b.hydratedScopes.has('all') ||
    b.inflightHydrate.has('all')
  ) {
    return;
  }
  const startedToken = captureFeedInteractionsHydrationToken(accountId);
  const p = fetchFeedDigestState({ vaultId, limit: 250, privateSpaces: [] }, accountId)
    .then((res) => {
      if (!isBucketCurrent(accountId, b)) return;
      hydrateFeedInteractions(accountId, res.votes, res.saved, { scopeKey, startedToken });
    })
    .catch(() => undefined)
    .finally(() => {
      if (buckets.get(accountId) === b && b.inflightHydrate.get(scopeKey) === p) {
        b.inflightHydrate.delete(scopeKey);
      }
    });
  b.inflightHydrate.set(scopeKey, p);
}

/**
 * Optimistically sets a card's vote (`1 | 0 | -1`) and serializes server mutations per `cardId`
 * so rapid toggles stay ordered on D1 and error rollback always restores the last confirmed server value.
 */
export function setFeedCardVote(
  accountId: string,
  cardId: string,
  nextVote: -1 | 0 | 1,
): Promise<FeedFeedbackResponse> {
  const b = bucketFor(accountId);
  const seq = (b.voteSeq.get(cardId) ?? 0) + 1;
  b.voteSeq.set(cardId, seq);
  b.voteMutatedAt.set(cardId, ++b.mutationVersion);

  if (nextVote === 0) b.votes.delete(cardId);
  else b.votes.set(cardId, nextVote);
  commitSnapshot(b);

  const signal = nextVote === 1 ? 'vote_up' : nextVote === -1 ? 'vote_down' : 'vote_clear';
  const prev = b.voteQueue.get(cardId) ?? Promise.resolve();
  const task = prev
    .catch(() => undefined)
    .then(async () => {
      if (!isBucketCurrent(accountId, b)) throw new Error('Account changed');
      const res = await sendFeedFeedback(cardId, signal, accountId);
      if (!isBucketCurrent(accountId, b)) return res;
      b.voteMutatedAt.set(cardId, ++b.mutationVersion);
      if (res.vote === 0) b.confirmedVotes.delete(cardId);
      else b.confirmedVotes.set(cardId, res.vote);
      if (b.voteSeq.get(cardId) === seq) {
        b.voteSeq.delete(cardId);
        if (res.vote === 0) b.votes.delete(cardId);
        else b.votes.set(cardId, res.vote);
        commitSnapshot(b);
      }
      return res;
    })
    .catch((err) => {
      if (isBucketCurrent(accountId, b) && b.voteSeq.get(cardId) === seq) {
        b.voteSeq.delete(cardId);
        const confirmed = b.confirmedVotes.get(cardId) ?? 0;
        if (confirmed === 0) b.votes.delete(cardId);
        else b.votes.set(cardId, confirmed);
        commitSnapshot(b);
      }
      throw err;
    });

  const settled = task.catch(() => undefined).finally(() => {
    if (buckets.get(accountId) === b && b.voteQueue.get(cardId) === settled) {
      b.voteQueue.delete(cardId);
    }
  });
  b.voteQueue.set(cardId, settled);
  return task;
}

/**
 * Optimistically toggles a card's personal bookmark (`saved`) and serializes server mutations per `cardId`
 * so rapid toggles stay ordered on D1 and error rollback always restores the last confirmed server value.
 */
export function setFeedCardSaved(
  accountId: string,
  cardId: string,
  nextSaved: boolean,
): Promise<FeedFeedbackResponse> {
  const b = bucketFor(accountId);
  const seq = (b.saveSeq.get(cardId) ?? 0) + 1;
  b.saveSeq.set(cardId, seq);
  b.saveMutatedAt.set(cardId, ++b.mutationVersion);

  const optimisticTs = b.saved.get(cardId) ?? Date.now();
  if (nextSaved) b.saved.set(cardId, optimisticTs);
  else b.saved.delete(cardId);
  commitSnapshot(b);

  const prev = b.saveQueue.get(cardId) ?? Promise.resolve();
  const task = prev
    .catch(() => undefined)
    .then(async () => {
      if (!isBucketCurrent(accountId, b)) throw new Error('Account changed');
      const res = await sendFeedFeedback(cardId, nextSaved ? 'save' : 'unsave', accountId);
      if (!isBucketCurrent(accountId, b)) return res;
      b.saveMutatedAt.set(cardId, ++b.mutationVersion);
      if (res.saved) b.confirmedSaved.set(cardId, b.confirmedSaved.get(cardId) ?? Date.now());
      else b.confirmedSaved.delete(cardId);
      if (b.saveSeq.get(cardId) === seq) {
        b.saveSeq.delete(cardId);
        if (res.saved) b.saved.set(cardId, b.confirmedSaved.get(cardId) ?? Date.now());
        else b.saved.delete(cardId);
        commitSnapshot(b);
      }
      return res;
    })
    .catch((err) => {
      if (isBucketCurrent(accountId, b) && b.saveSeq.get(cardId) === seq) {
        b.saveSeq.delete(cardId);
        const confirmedTs = b.confirmedSaved.get(cardId) ?? 0;
        if (confirmedTs > 0) b.saved.set(cardId, confirmedTs);
        else b.saved.delete(cardId);
        commitSnapshot(b);
      }
      throw err;
    });

  const settled = task.catch(() => undefined).finally(() => {
    if (buckets.get(accountId) === b && b.saveQueue.get(cardId) === settled) {
      b.saveQueue.delete(cardId);
    }
  });
  b.saveQueue.set(cardId, settled);
  return task;
}

/** Clears cached interactions on sign-out, account switch, or account deletion. */
export function clearFeedInteractions(accountId?: string): void {
  if (accountId) {
    accountClearEpochs.set(accountId, (accountClearEpochs.get(accountId) ?? 0) + 1);
    buckets.delete(accountId);
  } else {
    globalClearEpoch++;
    accountClearEpochs.clear();
    buckets.clear();
  }
  emit();
}

/** Non-hook snapshot accessor (read-only; never creates a bucket). */
export function getFeedInteractionsSnapshot(accountId: string): FeedInteractionsSnapshot {
  return (accountId ? buckets.get(accountId)?.snapshot : undefined) ?? EMPTY_SNAPSHOT;
}

/** Reactive hook returning the current account's `{ votes, saved }` feed interaction maps. */
export function useFeedInteractions(accountId: string): FeedInteractionsSnapshot {
  return useSyncExternalStore(
    subscribe,
    () => getFeedInteractionsSnapshot(accountId),
    () => EMPTY_SNAPSHOT,
  );
}
