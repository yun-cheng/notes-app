import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  applyFrozenFeedClusterOrder,
  captureFeedListScroll,
  clearRememberedFeedOrder,
  getRememberedFeedOrder,
  getRememberedFeedPost,
  getRememberedFeedScroll,
  rememberFeedOrder,
  rememberFeedPost,
  rememberFeedScroll,
  resetFeedSpaceSession,
  restoreFeedListScroll,
} from './feedSpaceSession';

describe('feedSpaceSession', () => {
  afterEach(() => {
    resetFeedSpaceSession();
    vi.unstubAllGlobals();
  });

  it('bounds rememberedPosts and rememberedScrolls with LRU eviction', () => {
    for (let i = 0; i < 80; i++) {
      rememberFeedPost('acct1', `v${i}`, {
        cardId: `c${i}`,
        backgroundPath: `/journal?vault=v${i}`,
        feedScrollY: 100,
        postScrollTop: 50,
      });
    }
    // Oldest entries (0..15) evicted when cap (64) exceeded; newest kept.
    expect(getRememberedFeedPost('acct1', 'v0')).toBeUndefined();
    expect(getRememberedFeedPost('acct1', 'v15')).toBeUndefined();
    expect(getRememberedFeedPost('acct1', 'v16')?.cardId).toBe('c16');
    expect(getRememberedFeedPost('acct1', 'v79')?.cardId).toBe('c79');

    // Touching v16 refreshed its LRU recency so inserting one more evicts v17 instead of v16.
    rememberFeedPost('acct1', 'v80', {
      cardId: 'c80',
      backgroundPath: '/journal?vault=v80',
      feedScrollY: 100,
      postScrollTop: 50,
    });
    expect(getRememberedFeedPost('acct1', 'v16')?.cardId).toBe('c16');
    expect(getRememberedFeedPost('acct1', 'v17')).toBeUndefined();

    for (let i = 0; i < 140; i++) {
      rememberFeedScroll('acct1', `/journal?vault=v${i}`, { scrollY: 300 });
    }
    expect(getRememberedFeedScroll('acct1', '/journal?vault=v0')).toBeUndefined();
    expect(getRememberedFeedScroll('acct1', '/journal?vault=v139')?.scrollY).toBe(300);
  });

  it('skips visible nodes with empty anchor IDs in captureFeedListScroll', () => {
    const emptyEl = {
      getBoundingClientRect: () => ({ top: 10, bottom: 100 }),
      getAttribute: () => '',
    };
    const validEl = {
      getBoundingClientRect: () => ({ top: 120, bottom: 240 }),
      getAttribute: (name: string) => (name === 'data-feed-anchor-id' ? 'card-2' : null),
    };
    const root = {
      querySelectorAll: () => [emptyEl, validEl],
    } as unknown as HTMLElement;
    vi.stubGlobal('window', { scrollY: 420 });

    expect(captureFeedListScroll(root)).toEqual({
      scrollY: 420,
      anchorCardId: 'card-2',
      anchorTop: 120,
    });
  });

  it('disconnects the previous ResizeObserver, cleans up listeners/timers, and ignores superseded stop handles', () => {
    const disconnects: number[] = [];
    let instanceId = 0;
    let nextTimer = 0;
    const clearTimeoutSpy = vi.fn();
    const removeEventListenerSpy = vi.fn();
    class FakeResizeObserver {
      private id = ++instanceId;
      observe() {}
      disconnect() {
        disconnects.push(this.id);
      }
    }
    vi.stubGlobal('ResizeObserver', FakeResizeObserver);
    vi.stubGlobal('window', {
      scrollY: 0,
      innerHeight: 800,
      scrollTo: vi.fn(),
      setTimeout: vi.fn(() => ++nextTimer),
      clearTimeout: clearTimeoutSpy,
      addEventListener: vi.fn(),
      removeEventListener: removeEventListenerSpy,
    });
    vi.stubGlobal('document', {
      body: {},
      documentElement: { scrollHeight: 2000 },
      querySelector: () => null,
    });

    const stop1 = restoreFeedListScroll({ scrollY: 300 });
    expect(disconnects).toEqual([]);
    // Starting a second restore immediately cancels the first observer, its timer, and its listeners.
    restoreFeedListScroll({ scrollY: 500 });
    expect(disconnects).toEqual([1]);
    expect(clearTimeoutSpy).toHaveBeenCalledWith(1);
    expect(removeEventListenerSpy).toHaveBeenCalledTimes(4);
    // Calling the superseded stop1() handle must be a no-op and leave observer #2 intact.
    stop1();
    expect(disconnects).toEqual([1]);
    // Resetting session cancels the active observer #2 cleanly too.
    resetFeedSpaceSession();
    expect(disconnects).toEqual([1, 2]);
    expect(clearTimeoutSpy).toHaveBeenCalledWith(2);
    expect(removeEventListenerSpy).toHaveBeenCalledTimes(8);
  });

  it('freezes feed cluster order per Space & filter signature and clears cleanly on refresh or account reset', () => {
    rememberFeedOrder('acct1', 'v1', 'v1|for-you|unread', ['c2', 'c1', 'c3']);
    expect(getRememberedFeedOrder('acct1', 'v1')).toEqual({
      viewKey: 'v1|for-you|unread',
      ids: ['c2', 'c1', 'c3'],
    });

    // Even if fresh algorithm scoring puts c3 first and c1 second (plus a brand-new c4), frozen order keeps [c2, c1, c3, c4].
    const freshlyRanked = [
      { primary: { card: { id: 'c3' } }, related: [] },
      { primary: { card: { id: 'c4' } }, related: [] },
      { primary: { card: { id: 'c1' } }, related: [] },
      { primary: { card: { id: 'c2' } }, related: [] },
    ];
    const stabilized = applyFrozenFeedClusterOrder(freshlyRanked, getRememberedFeedOrder('acct1', 'v1')?.ids);
    expect(stabilized.map((c) => c.primary.card.id)).toEqual(['c2', 'c1', 'c3', 'c4']);

    // Clearing on explicit refresh removes the frozen snapshot; resetFeedSpaceSession clears by account.
    clearRememberedFeedOrder('acct1', 'v1');
    expect(getRememberedFeedOrder('acct1', 'v1')).toBeUndefined();

    rememberFeedOrder('acct1', 'v1', 'k1', ['a']);
    rememberFeedOrder('acct2', 'v1', 'k1', ['b']);
    resetFeedSpaceSession('acct1');
    expect(getRememberedFeedOrder('acct1', 'v1')).toBeUndefined();
    expect(getRememberedFeedOrder('acct2', 'v1')?.ids).toEqual(['b']);
  });
});
