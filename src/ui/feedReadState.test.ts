import { beforeEach, describe, expect, it } from 'vitest';
import {
  clearFeedReadState,
  getFeedCardReadAt,
  getReadFeedTimesSnapshot,
  isFeedCardRead,
  markFeedCardRead,
  markFeedCardUnread,
  resetReadFeedCacheForTest,
  setFeedReadStateAccount,
} from './feedReadState';

function resetStorage() {
  const store = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, String(v)),
      removeItem: (k: string) => void store.delete(k),
      clear: () => store.clear(),
    },
  });
  setFeedReadStateAccount(null);
  resetReadFeedCacheForTest();
  return store;
}

describe('feedReadState timestamps & read-time ordering', () => {
  beforeEach(() => {
    resetStorage();
  });

  it('records strictly increasing read timestamps even when called back-to-back', () => {
    markFeedCardRead('post-1');
    markFeedCardRead('post-2');
    markFeedCardRead('post-3');

    const t1 = getFeedCardReadAt('post-1') ?? 0;
    const t2 = getFeedCardReadAt('post-2') ?? 0;
    const t3 = getFeedCardReadAt('post-3') ?? 0;
    expect(t1).toBeGreaterThan(0);
    expect(t2).toBeGreaterThan(t1);
    expect(t3).toBeGreaterThan(t2);
  });

  it('updates read timestamp on rapid <1s A -> B -> A re-read and clears it when marked unread', () => {
    markFeedCardRead('post-a', 1_700_000_001_000);
    markFeedCardRead('post-b', 1_700_000_001_200);
    expect(getFeedCardReadAt('post-b')!).toBeGreaterThan(getFeedCardReadAt('post-a')!);

    // Rapidly re-opening post-a within 1s after post-b must still bump post-a above post-b.
    markFeedCardRead('post-a', 1_700_000_001_500);
    expect(getFeedCardReadAt('post-a')).toBe(1_700_000_001_500);
    expect(getReadFeedTimesSnapshot().get('post-a')!).toBeGreaterThan(getReadFeedTimesSnapshot().get('post-b')!);

    // Marking unread removes both read status and timestamp.
    markFeedCardUnread('post-a');
    expect(isFeedCardRead('post-a')).toBe(false);
    expect(getFeedCardReadAt('post-a')).toBeUndefined();
  });

  it('migrates legacy notes.feed.readIds.v1 arrays preserving insertion order when readTimes is absent', () => {
    const store = resetStorage();
    store.set('notes.feed.readIds.v1', JSON.stringify(['legacy-1', 'legacy-2', 'legacy-3']));
    resetReadFeedCacheForTest();

    expect(isFeedCardRead('legacy-1')).toBe(true);
    expect(isFeedCardRead('legacy-3')).toBe(true);
    expect(getFeedCardReadAt('legacy-3')!).toBeGreaterThan(getFeedCardReadAt('legacy-2')!);
    expect(getFeedCardReadAt('legacy-2')!).toBeGreaterThan(getFeedCardReadAt('legacy-1')!);
  });

  it('scopes read state by accountId, migrates legacy v1 once, and clears on sign-out / deletion', () => {
    const store = resetStorage();
    store.set('notes.feed.readIds.v1', JSON.stringify(['legacy-post']));

    // First signed-in account inherits legacy v1 once and deletes legacy unscoped keys.
    setFeedReadStateAccount('acct-a');
    expect(isFeedCardRead('legacy-post')).toBe(true);
    expect(store.has('notes.feed.readIds.v1')).toBe(false);
    expect(store.has('notes.feed.readIds.v2:acct-a')).toBe(true);

    markFeedCardRead('a-only');
    expect(isFeedCardRead('a-only')).toBe(true);

    // Second account on the same browser does not see Account A's read IDs or deleted legacy keys.
    setFeedReadStateAccount('acct-b');
    expect(isFeedCardRead('legacy-post')).toBe(false);
    expect(isFeedCardRead('a-only')).toBe(false);
    markFeedCardRead('b-only');
    expect(isFeedCardRead('b-only')).toBe(true);

    // Switching back restores Account A's scoped history.
    setFeedReadStateAccount('acct-a');
    expect(isFeedCardRead('a-only')).toBe(true);
    expect(isFeedCardRead('b-only')).toBe(false);

    // Clearing Account A removes its persisted keys without touching Account B.
    clearFeedReadState('acct-a');
    expect(isFeedCardRead('a-only')).toBe(false);
    expect(store.has('notes.feed.readIds.v2:acct-a')).toBe(false);
    expect(store.has('notes.feed.readTimes.v2:acct-a')).toBe(false);

    setFeedReadStateAccount('acct-b');
    expect(isFeedCardRead('b-only')).toBe(true);
  });
});
