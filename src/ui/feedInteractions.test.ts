import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockFetchFeedDigestState = vi.fn();
const mockSendFeedFeedback = vi.fn();
let mockRequestAccount: string | null = 'u-a';

vi.mock('../sync/http', () => ({
  fetchFeedDigestState: (...args: unknown[]) => mockFetchFeedDigestState(...args),
  sendFeedFeedback: (...args: unknown[]) => mockSendFeedFeedback(...args),
  getRequestAccount: () => mockRequestAccount,
}));

import {
  captureFeedInteractionsHydrationToken,
  clearFeedInteractions,
  ensureFeedInteractionsHydrated,
  getFeedInteractionsSnapshot,
  hydrateFeedInteractions,
  registerFeedInteractionsHydration,
  setFeedCardSaved,
  setFeedCardVote,
} from './feedInteractions';

describe('feedInteractions store hardening', () => {
  beforeEach(() => {
    mockRequestAccount = 'u-a';
    clearFeedInteractions();
    mockFetchFeedDigestState.mockReset();
    mockSendFeedFeedback.mockReset();
  });

  it('prevents stale /api/feeds/digest hydration from wiping a completed Like/Save or resurrecting an Unsaved post', async () => {
    hydrateFeedInteractions('u-a', {}, { 'c-unsave': 1000 }, { scopeKey: 'all' });
    const token = captureFeedInteractionsHydrationToken('u-a');

    mockSendFeedFeedback
      .mockResolvedValueOnce({ ok: true, vote: 0, saved: true })
      .mockResolvedValueOnce({ ok: true, vote: 0, saved: false });

    await setFeedCardSaved('u-a', 'c-new', true);
    await setFeedCardSaved('u-a', 'c-unsave', false);

    // Slow digest returns pre-click snapshot (`c-unsave` present, `c-new` absent) with fullSavedScope
    hydrateFeedInteractions('u-a', {}, { 'c-unsave': 1000 }, {
      scopeKey: 'all',
      fullSavedScope: true,
      fullVoteScope: true,
      startedToken: token,
    });

    const snap = getFeedInteractionsSnapshot('u-a');
    expect(snap.saved.has('c-new')).toBe(true);
    expect(snap.saved.has('c-unsave')).toBe(false);
  });

  it('does not overwrite confirmedSaved while a newer toggle is in flight, so rollback restores the true confirmed value', async () => {
    hydrateFeedInteractions('u-a', {}, { 'c1': 1000 }, { scopeKey: 'vault:v1' });
    const staleToken = captureFeedInteractionsHydrationToken('u-a');

    // Click 1: Unsave succeeds -> confirmedSaved no longer has c1
    mockSendFeedFeedback.mockResolvedValueOnce({ ok: true, vote: 0, saved: false });
    await setFeedCardSaved('u-a', 'c1', false);

    // Click 2: Save is in-flight
    let rejectClick2!: (e: Error) => void;
    let markStarted!: () => void;
    const click2Started = new Promise<void>((r) => {
      markStarted = r;
    });
    mockSendFeedFeedback.mockImplementationOnce(
      () =>
        new Promise((_res, rej) => {
          rejectClick2 = rej;
          markStarted();
        }),
    );
    const p2 = setFeedCardSaved('u-a', 'c1', true);
    expect(getFeedInteractionsSnapshot('u-a').saved.has('c1')).toBe(true);
    await click2Started;

    // Stale digest (started before Click 1) arrives with `c1: 1000` while Click 2 is in-flight
    hydrateFeedInteractions('u-a', {}, { 'c1': 1000 }, { scopeKey: 'vault:v1', startedToken: staleToken });

    // Click 2 fails -> rollback MUST restore Unsaved (not pre-Click-1 Saved!)
    rejectClick2(new Error('500'));
    await expect(p2).rejects.toThrow('500');
    expect(getFeedInteractionsSnapshot('u-a').saved.has('c1')).toBe(false);
  });

  it('blocks post-sign-out stale hydration after clearFeedInteractions even when requestAccount is null and avoids ghost buckets', () => {
    const token = captureFeedInteractionsHydrationToken('u-a');
    mockRequestAccount = null;
    clearFeedInteractions('u-a');

    // Reading snapshot for a signed-out account must return EMPTY_SNAPSHOT without creating a ghost bucket.
    expect(getFeedInteractionsSnapshot('u-a').saved.size).toBe(0);

    // Stale hydration from before sign-out resolves while signed out -> ignored via clearEpoch!
    hydrateFeedInteractions('u-a', { 'c-secret': 1 }, { 'c-secret': 5000 }, { scopeKey: 'all', startedToken: token });
    expect(getFeedInteractionsSnapshot('u-a').saved.size).toBe(0);
    expect(getFeedInteractionsSnapshot('u-a').votes.size).toBe(0);

    // Signing back in still sees an unhydrated scope and fetches fresh state.
    mockRequestAccount = 'u-a';
    mockFetchFeedDigestState.mockResolvedValueOnce({ votes: {}, saved: {} });
    ensureFeedInteractionsHydrated('u-a', 'v1');
    expect(mockFetchFeedDigestState).toHaveBeenCalledTimes(1);
  });

  it('dedupes vault-scoped ensureFeedInteractionsHydrated when an "all" hydration is already in flight', async () => {
    let resolveAll!: () => void;
    const allPromise = new Promise<void>((r) => {
      resolveAll = r;
    });
    registerFeedInteractionsHydration('u-a', 'all', allPromise);

    ensureFeedInteractionsHydrated('u-a', 'v1');
    ensureFeedInteractionsHydrated('u-a', 'v2');
    expect(mockFetchFeedDigestState).not.toHaveBeenCalled();

    resolveAll();
    await allPromise;
  });

  it('prevents stale vote hydration from overwriting confirmedVotes during rapid like/unlike', async () => {
    hydrateFeedInteractions('u-a', { c1: 1 }, {}, { scopeKey: 'vault:v1' });
    const staleToken = captureFeedInteractionsHydrationToken('u-a');
    mockSendFeedFeedback.mockResolvedValueOnce({ ok: true, vote: 0, saved: false });
    await setFeedCardVote('u-a', 'c1', 0);

    let rejectClick2!: (e: Error) => void;
    let markStarted!: () => void;
    const click2Started = new Promise<void>((r) => {
      markStarted = r;
    });
    mockSendFeedFeedback.mockImplementationOnce(
      () =>
        new Promise((_res, rej) => {
          rejectClick2 = rej;
          markStarted();
        }),
    );
    const p2 = setFeedCardVote('u-a', 'c1', 1);
    await click2Started;
    hydrateFeedInteractions('u-a', { c1: 1 }, {}, { scopeKey: 'vault:v1', startedToken: staleToken });
    rejectClick2(new Error('500'));
    await expect(p2).rejects.toThrow('500');
    expect(getFeedInteractionsSnapshot('u-a').votes.get('c1')).toBeUndefined();
  });

  it('clearing one account does not invalidate another account’s in-flight hydration token', () => {
    mockRequestAccount = 'u-b';
    const tokenB = captureFeedInteractionsHydrationToken('u-b');
    clearFeedInteractions('u-a');
    hydrateFeedInteractions('u-b', { 'c-b': 1 }, { 'c-b': 2000 }, { scopeKey: 'all', startedToken: tokenB });
    expect(getFeedInteractionsSnapshot('u-b').votes.get('c-b')).toBe(1);
    expect(getFeedInteractionsSnapshot('u-b').saved.get('c-b')).toBe(2000);
  });
});
