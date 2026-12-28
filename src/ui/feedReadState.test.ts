import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FeedReadChange } from '../sync/protocol';
import {
  bindFeedReadSync,
  clearFeedReadState,
  getFeedCardReadAt,
  getReadFeedTimesSnapshot,
  isFeedCardRead,
  markFeedCardRead,
  markFeedCardUnread,
  resetReadFeedCacheForTest,
  setFeedReadStateAccount,
  subscribeRemoteFeedReads,
  syncFeedReads,
  type FeedReadApi,
  type RemoteReads,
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

/** The server's side of read status, as `server/feedReads.ts` keeps it. */
function mockServer() {
  const rows = new Map<string, FeedReadChange & { updatedAt: number }>();
  let clock = 1_000_000;
  const sent: FeedReadChange[][] = [];
  const api: FeedReadApi = {
    send: async (reads) => {
      sent.push(reads);
      clock += 1000;
      for (const r of reads) if (r.at > (rows.get(r.cardId)?.at ?? 0)) rows.set(r.cardId, { ...r, updatedAt: clock });
    },
    fetch: async (since) => {
      const news = [...rows.values()].filter((r) => r.updatedAt > since);
      return { reads: news.map(({ cardId, at, read }) => ({ cardId, at, read })), at: Math.max(since, ...news.map((r) => r.updatedAt)) };
    },
  };
  return { api, rows, sent };
}

describe('read posts across an account’s devices', () => {
  let stops: (() => void)[] = [];
  /** Picks up a device: its own storage, signed in as `account`. */
  function use(store: Map<string, string>, api: FeedReadApi, account = 'me') {
    stops.forEach((stop) => stop());
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, String(v)), removeItem: (k: string) => void store.delete(k) },
    });
    resetReadFeedCacheForTest();
    setFeedReadStateAccount(account);
    stops = [bindFeedReadSync(account, api)];
  }
  const device = () => new Map<string, string>();
  const pending = (store: Map<string, string>) => JSON.parse(store.get('notes.feed.readPending.v1:me') ?? '{}') as Record<string, unknown>;

  afterEach(() => {
    stops.forEach((stop) => stop());
    stops = [];
    vi.useRealTimers();
    resetStorage();
  });

  it('shows a post read, or marked unread, on one device on the other', async () => {
    const { api } = mockServer();
    const phone = device();
    const laptop = device();
    use(phone, api);
    markFeedCardRead('p1');
    markFeedCardRead('p2');
    await syncFeedReads();
    expect(pending(phone)).toEqual({});

    use(laptop, api);
    const told: RemoteReads[] = [];
    stops.push(subscribeRemoteFeedReads((change) => told.push(change)));
    await syncFeedReads();
    expect(isFeedCardRead('p1') && isFeedCardRead('p2')).toBe(true);
    expect(told).toEqual([{ read: ['p1', 'p2'], unread: [] }]);
    await syncFeedReads();
    expect(told).toHaveLength(1);
    markFeedCardUnread('p1');
    await syncFeedReads();
    // What's done here isn't news from another device.
    expect(told).toHaveLength(1);

    use(phone, api);
    await syncFeedReads();
    expect(isFeedCardRead('p1')).toBe(false);
    expect(isFeedCardRead('p2')).toBe(true);
  });

  it('is sent by itself a second after the last change', async () => {
    vi.useFakeTimers();
    const { api, sent } = mockServer();
    use(device(), api);
    await syncFeedReads();
    markFeedCardRead('p1');
    await vi.advanceTimersByTimeAsync(600);
    markFeedCardRead('p2');
    await vi.advanceTimersByTimeAsync(600);
    expect(sent).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(600);
    expect(sent.map((batch) => batch.map((r) => r.cardId))).toEqual([['p1', 'p2']]);
  });

  it('sends what was read here before read status was synced, once', async () => {
    const { api, rows, sent } = mockServer();
    const old = device();
    const now = Date.now();
    old.set('notes.feed.readIds.v2:me', JSON.stringify(['old', 'a', 'b']));
    old.set('notes.feed.readTimes.v2:me', JSON.stringify({ a: now - 5000, b: now - 3000.5, old: now - 40 * 86_400_000 }));
    use(old, api);
    await syncFeedReads();
    await syncFeedReads();
    expect(sent).toHaveLength(1);
    expect([...rows.values()].map(({ cardId, at }) => [cardId, at])).toEqual([['a', now - 5000], ['b', now - 3001]]);
    // Too long ago to be worth a write each.
    expect(isFeedCardRead('old')).toBe(true);
  });

  it('keeps what it couldn’t send, over an older reading from elsewhere', async () => {
    const { api } = mockServer();
    const phone = device();
    await api.send([{ cardId: 'p1', at: 500, read: true }]);
    use(phone, { ...api, send: () => Promise.reject(new Error('offline')) });
    markFeedCardRead('p1');
    markFeedCardUnread('p1');
    await expect(syncFeedReads()).rejects.toThrow('offline');
    expect(Object.keys(pending(phone))).toEqual(['p1']);

    use(phone, api);
    await syncFeedReads();
    expect(isFeedCardRead('p1')).toBe(false);
    expect(pending(phone)).toEqual({});
  });

  it('takes a later action from another device when the clock here runs ahead', async () => {
    const server = mockServer();
    const now = Date.now();
    // The server holds a time to come to now.
    const api: FeedReadApi = { ...server.api, send: (reads) => server.api.send(reads.map((r) => ({ ...r, at: Math.min(r.at, now) }))) };
    use(device(), api);
    markFeedCardRead('p1', now + 20_000);
    await syncFeedReads();
    await server.api.send([{ cardId: 'p1', at: now + 5000, read: false }]);
    await syncFeedReads();
    expect(isFeedCardRead('p1')).toBe(false);
  });

  it('sends again a post changed while it was on its way', async () => {
    const server = mockServer();
    const phone = device();
    let sends = 0;
    use(phone, {
      ...server.api,
      send: async (reads) => {
        if (++sends === 1) markFeedCardUnread('p1');
        await server.api.send(reads);
      },
    });
    markFeedCardRead('p1');
    await syncFeedReads();
    expect(isFeedCardRead('p1')).toBe(false);
    expect(Object.keys(pending(phone))).toEqual(['p1']);
    await syncFeedReads();
    expect(server.rows.get('p1')!.read).toBe(false);
    expect(pending(phone)).toEqual({});
  });

  it('gives nothing of one account’s to another when it changes on the way', async () => {
    const mine = mockServer();
    await mine.api.send([{ cardId: 'mine', at: 500, read: true }]);
    const browser = device();
    let answer!: () => void;
    const held = new Promise<void>((r) => (answer = r));
    use(browser, { ...mine.api, fetch: async (since) => (await held, mine.api.fetch(since)) });
    const sync = syncFeedReads();
    await Promise.resolve();
    use(browser, mockServer().api, 'other');
    answer();
    await sync;
    expect(isFeedCardRead('mine')).toBe(false);
    expect(browser.get('notes.feed.readCursor.v1:me')).toBeUndefined();
  });

  it('still does what was asked while a sync that fails is running', async () => {
    const server = mockServer();
    let fetches = 0;
    use(device(), { ...server.api, fetch: (since) => (++fetches === 1 ? Promise.reject(new Error('dropped')) : server.api.fetch(since)) });
    const first = syncFeedReads();
    const second = syncFeedReads();
    await Promise.all([first, second]);
    expect(fetches).toBe(2);
  });

  it('drops a waiting entry it can’t make sense of rather than never sending the rest', async () => {
    const { api, sent } = mockServer();
    const phone = device();
    phone.set('notes.feed.readCursor.v1:me', '1');
    phone.set('notes.feed.readPending.v1:me', JSON.stringify({ bad: null, worse: { at: 'x', read: true }, ok: { at: 5, read: true } }));
    use(phone, api);
    await syncFeedReads();
    expect(sent).toEqual([[{ cardId: 'ok', at: 5, read: true }]]);
  });

  it('forgets what was waiting when signed out', () => {
    const phone = device();
    use(phone, mockServer().api);
    markFeedCardRead('p1');
    expect(Object.keys(pending(phone))).toEqual(['p1']);
    clearFeedReadState('me');
    expect(phone.size).toBe(0);
  });
});

/** The same cases the Mac, iPhone and Android apps are held to. */
describe('spec/vectors/feed-reads.json', () => {
  type Times = Record<string, number>;
  const vectors = JSON.parse(readFileSync(new URL('../../spec/vectors/feed-reads.json', import.meta.url), 'utf8')) as {
    mark: { name: string; times: Times; now: number; cardId: string; read: boolean; expectedTimes: Times; expectedSent: { at: number; read: boolean } | null }[];
    applyRemote: { name: string; times: Times; pending: string[]; reads: FeedReadChange[]; expectedTimes: Times; expectedRead: string[]; expectedUnread: string[] }[];
    firstSync: { name: string; now: number; times: Times; pending: FeedReadChange[]; expected: FeedReadChange[] }[];
  };
  const PENDING = 'notes.feed.readPending.v1:me';
  const CURSOR = 'notes.feed.readCursor.v1:me';
  const pendingJson = (changes: FeedReadChange[]) => JSON.stringify(Object.fromEntries(changes.map(({ cardId, at, read }) => [cardId, { at, read }])));
  let store: Map<string, string>;
  let stop: (() => void) | undefined;

  const start = (times: Times) => {
    store = resetStorage();
    store.set('notes.feed.readTimes.v2:me', JSON.stringify(times));
    setFeedReadStateAccount('me');
  };
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => {
    stop?.();
    stop = undefined;
    vi.useRealTimers();
  });

  it.each(vectors.mark)('$name', (c) => {
    vi.setSystemTime(c.now);
    start(c.times);
    if (c.read) markFeedCardRead(c.cardId);
    else markFeedCardUnread(c.cardId);
    expect(Object.fromEntries(getReadFeedTimesSnapshot())).toEqual(c.expectedTimes);
    expect(JSON.parse(store.get(PENDING) ?? '{}')).toEqual(c.expectedSent ? { [c.cardId]: c.expectedSent } : {});
  });

  it.each(vectors.applyRemote)('$name', async (c) => {
    start(c.times);
    store.set(CURSOR, '1');
    const changes: RemoteReads[] = [];
    const unsubscribe = subscribeRemoteFeedReads((change) => changes.push(change));
    stop = bindFeedReadSync('me', {
      send: async () => undefined,
      fetch: async () => {
        // Done here while the answer was on its way.
        store.set(PENDING, pendingJson(c.pending.map((cardId) => ({ cardId, at: 1, read: true }))));
        return { reads: c.reads, at: 2 };
      },
    });
    await syncFeedReads();
    unsubscribe();
    expect(Object.fromEntries(getReadFeedTimesSnapshot())).toEqual(c.expectedTimes);
    expect(changes.flatMap((x) => x.read)).toEqual(c.expectedRead);
    expect(changes.flatMap((x) => x.unread)).toEqual(c.expectedUnread);
  });

  it.each(vectors.firstSync)('$name', async (c) => {
    vi.setSystemTime(c.now);
    start(c.times);
    store.set(PENDING, pendingJson(c.pending));
    const sent: FeedReadChange[] = [];
    stop = bindFeedReadSync('me', { send: async (reads) => void sent.push(...reads), fetch: async () => ({ reads: [], at: 1 }) });
    await syncFeedReads();
    const byId = (a: FeedReadChange, b: FeedReadChange) => a.cardId.localeCompare(b.cardId);
    expect(sent.sort(byId)).toEqual([...c.expected].sort(byId));
  });
});
