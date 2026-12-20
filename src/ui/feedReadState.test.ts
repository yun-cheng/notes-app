import { beforeEach, describe, expect, it } from 'vitest';
import {
  getFeedCardReadAt,
  getReadFeedTimesSnapshot,
  isFeedCardRead,
  markFeedCardRead,
  markFeedCardUnread,
  resetReadFeedCacheForTest,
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
});
