import { afterEach, describe, expect, it } from 'vitest';
import { buildIndex } from '../domain/cardIndex';
import type { Card, NoteCard, Vault } from '../domain/types';
import { Drafts, type DraftStorage } from '../state/drafts';
import type { DraftChange, ServerDraft } from '../sync/protocol';
import {
  bindVaultSeenDrafts,
  forgetVaultSeen,
  getSeenEntry,
  isVaultManuallyUnread,
  markVaultSeen,
  markVaultUnread,
  newestIn,
  unreadBySpace,
} from './vaultSeen';

function memory(): DraftStorage {
  const data = new Map<string, string>();
  return { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v), removeItem: (k) => void data.delete(k) };
}

function mockServer() {
  const rows = new Map<string, ServerDraft>();
  let clock = 1000;
  return {
    rows,
    api: {
      send: async (changes: DraftChange[]) => {
        for (const d of changes) rows.set(`${d.kind}:${d.key}`, { ...d, at: ++clock });
      },
      fetch: async (since: number) => {
        const drafts = [...rows.values()].filter((d) => d.at > since && (since || d.value !== null));
        return { drafts, at: Math.max(since, ...drafts.map((d) => d.at)) };
      },
    },
  };
}

const vault = (id: string, extra: Partial<Vault> = {}): Vault => ({
  id,
  name: id,
  owner_id: 'me',
  lock: 'none',
  ai_access: 'off',
  created_at: 1,
  pin: null,
  hidden: false,
  ...extra,
});

const note = (id: string, vaultId: string, createdAt: number, authorId: string): NoteCard => ({
  id,
  type: 'note',
  vaultId,
  title: id,
  content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: id }] }] },
  tags: [],
  createdAt,
  updatedAt: createdAt,
  deleted: false,
  seq: 1,
  author: { id: authorId, name: authorId },
});

describe('vaultSeen', () => {
  afterEach(() => {
    forgetVaultSeen('me');
    forgetVaultSeen('other');
  });

  it('tracks read watermarks and manual unread toggles', () => {
    expect(getSeenEntry('me', 'v1')?.at ?? 0).toBe(0);
    expect(isVaultManuallyUnread('me', 'v1')).toBe(false);

    markVaultSeen('me', 'v1', 5000);
    expect(getSeenEntry('me', 'v1')?.at ?? 0).toBe(5000);
    expect(isVaultManuallyUnread('me', 'v1')).toBe(false);

    // Never regresses read timestamp.
    markVaultSeen('me', 'v1', 3000);
    expect(getSeenEntry('me', 'v1')?.at ?? 0).toBe(5000);

    // Manual unread keeps watermark and sets unread flag.
    markVaultUnread('me', 'v1');
    expect(getSeenEntry('me', 'v1')?.at ?? 0).toBe(5000);
    expect(isVaultManuallyUnread('me', 'v1')).toBe(true);

    // Marking seen again clears manual unread.
    markVaultSeen('me', 'v1', 5000);
    expect(isVaultManuallyUnread('me', 'v1')).toBe(false);
  });

  it('counts unread in shared spaces, visited Telegram chats, and manually unread spaces', () => {
    const shared = vault('shared', { members: 2 });
    const tgFresh = vault('tg-fresh', { chat: { telegram: { chat: '111' } } });
    const tgVisited = vault('tg-visited', { chat: { telegram: { chat: '222' } } });
    const personal = vault('personal');
    const locked = vault('locked', { members: 2, lock: 'pin' });
    const hiddenLocked = vault('hidden-locked', { members: 2, lock: 'pin', hidden: true });
    const withheld = vault('withheld', { members: 2, lock: 'none', withheld: true });

    const cards: Card[] = [
      note('s1', 'shared', 100, 'sam'),
      note('s2', 'shared', 200, 'me'),
      note('s3', 'shared', 300, 'sam'),
      note('tf1', 'tg-fresh', 100, 'tg:1'),
      note('tv1', 'tg-visited', 100, 'tg:2'),
      note('tv2', 'tg-visited', 300, 'tg:2'),
      note('p1', 'personal', 100, 'me'),
      note('l1', 'locked', 100, 'sam'),
      note('hl1', 'hidden-locked', 250, 'sam'),
    ];
    const index = buildIndex(cards, new Set(['locked', 'hidden-locked']));

    const counts = unreadBySpace({
      index,
      sharedInto: new Map(),
      vaults: [shared, tgFresh, tgVisited, personal, locked, hiddenLocked, withheld],
      locked: new Set(['locked', 'hidden-locked']),
      accountId: 'me',
      seen: {
        shared: { at: 150 },
        'tg-visited': { at: 200 },
        personal: { at: 100, unread: true },
        locked: { at: 0, unread: true },
        'hidden-locked': { at: 0, unread: true },
        withheld: { at: 0, unread: true },
      },
    });

    expect(counts.get('shared')).toBe(1); // only s3 (after 150, not own s2)
    expect(counts.has('tg-fresh')).toBe(false); // unvisited Telegram import stays calm
    expect(counts.get('tg-visited')).toBe(1); // tv2 arrived after 200
    expect(counts.get('personal')).toBe(1); // manually marked unread
    expect(counts.get('locked')).toBe(1); // visible locked space keeps unread badge without leaking content
    expect(counts.has('hidden-locked')).toBe(false); // locked hidden space never leaks into unread badge or tab title
    expect(counts.has('withheld')).toBe(false); // withheld space excluded
  });

  it('syncs read watermarks and manual unread across devices via Drafts', async () => {
    const srv = mockServer();
    const phoneDrafts = new Drafts('me', srv.api, memory());
    const laptopDrafts = new Drafts('me', srv.api, memory());

    // Phone reads v1 up to 4000 and marks v2 unread.
    const stopPhone = bindVaultSeenDrafts('me', phoneDrafts);
    markVaultSeen('me', 'v1', 4000);
    markVaultUnread('me', 'v2');
    await phoneDrafts.send();
    stopPhone();

    // Simulate switching to laptop (fresh local vaultSeen state).
    forgetVaultSeen('me');
    await laptopDrafts.sync();
    const stopLaptop = bindVaultSeenDrafts('me', laptopDrafts);

    expect(getSeenEntry('me', 'v1')?.at ?? 0).toBe(4000);
    expect(isVaultManuallyUnread('me', 'v1')).toBe(false);
    expect(isVaultManuallyUnread('me', 'v2')).toBe(true);

    // Phone reads v2 later -> laptop receives remote read and clears unread.
    phoneDrafts.set('seen', 'v2', { at: 6000 });
    await phoneDrafts.send();
    await laptopDrafts.sync();

    expect(getSeenEntry('me', 'v2')?.at).toBe(6000);
    expect(isVaultManuallyUnread('me', 'v2')).toBe(false);
    stopLaptop();
  });

  it('tracks unread feed posts on personal Feed Spaces and lets Reeder Calm Mode suppress automatic counts without breaking manual unread', () => {
    const feedSpace = vault('ig-feed');
    const calmFeedSpace = vault('calm-feed', { chat: { feed: { calmMode: true } } });
    const calmManualUnread = vault('calm-manual', { chat: { feed: { calmMode: true } } });

    const feedCard = (id: string, vaultId: string, createdAt: number): NoteCard => ({
      ...note(id, vaultId, createdAt, 'me'),
      author: undefined,
      feed: { platform: 'instagram', externalId: id },
    });

    const cards: Card[] = [
      feedCard('f1', 'ig-feed', 100),
      feedCard('f2', 'ig-feed', 300),
      feedCard('f3', 'calm-feed', 300),
      feedCard('f4', 'calm-manual', 300),
    ];
    const index = buildIndex(cards, new Set());
    const counts = unreadBySpace({
      index,
      sharedInto: new Map(),
      vaults: [feedSpace, calmFeedSpace, calmManualUnread],
      locked: new Set(),
      accountId: 'me',
      seen: {
        'ig-feed': { at: 200 },
        'calm-feed': { at: 200 },
        'calm-manual': { at: 200, unread: true },
      },
    });

    expect(counts.get('ig-feed')).toBe(1); // f2 arrived after 200 on visited personal Feed Space
    expect(counts.has('calm-feed')).toBe(false); // Calm Mode suppresses automatic feed unread badge
    expect(counts.get('calm-manual')).toBe(1); // explicit manual "Mark as unread" still works in Calm Mode
  });

  const post = (id: string, vaultId: string, createdAt: number, importedAt?: number, feed: Partial<NonNullable<NoteCard['feed']>> = {}): NoteCard => ({
    ...note(id, vaultId, createdAt, 'me'),
    author: undefined,
    feed: { platform: 'ptt', externalId: id, ...(importedAt ? { importedAt } : {}), ...feed },
  });
  const countIn = (cards: Card[], seen: Parameters<typeof unreadBySpace>[0]['seen'], over: { vaults?: Vault[]; readFeedIds?: ReadonlySet<string> } = {}) =>
    unreadBySpace({ index: buildIndex(cards, new Set()), sharedInto: new Map(), vaults: over.vaults ?? [vault('news')], locked: new Set(), accountId: 'me', seen, readFeedIds: over.readFeedIds });

  it('counts feed posts by when they reached the space, however long ago they were published', () => {
    const cards = [
      post('seen-then', 'news', 500, 1000),
      post('published-earlier', 'news', 100, 2000),
      post('published-later', 'news', 900, 2000),
    ];
    const seen = { news: { at: 500, feedAt: 1000 } };
    expect(countIn(cards, seen).get('news')).toBe(2);
    expect(countIn(cards, { news: { at: 900, feedAt: 2000 } }).has('news')).toBe(false);
  });

  it('goes by the publishing time for posts from before their arrival was kept', () => {
    const cards = [post('old-seen', 'news', 400), post('old-new', 'news', 600), post('stamped', 'news', 100, 2000)];
    expect(countIn(cards, { news: { at: 500 } }).get('news')).toBe(2);
    expect(countIn(cards, { news: { at: 500, feedAt: 2000 } }).get('news')).toBe(1);
  });

  it('leaves out posts already read, muted, or hidden for being sensitive', () => {
    const cards = [
      post('a', 'news', 1, 2000),
      post('b', 'news', 1, 2000),
      post('muted-author', 'news', 1, 2000, { author: 'spammer' }),
      post('c', 'news', 1, 2000),
    ];
    const seen = { news: { at: 500, feedAt: 1000 } };
    const vaults = [vault('news', { chat: { feed: { mutedAuthors: ['spammer'] } } })];
    expect(countIn(cards, seen, { vaults }).get('news')).toBe(3);
    expect(countIn(cards, seen, { vaults, readFeedIds: new Set(['a', 'c']) }).get('news')).toBe(1);
    expect(countIn(cards, seen, { vaults, readFeedIds: new Set(['a', 'b', 'c']) }).has('news')).toBe(false);
  });

  it('finds the newest entry written and the newest post that arrived, which needn’t be the same', () => {
    const cards = [post('late', 'news', 100, 3000), post('early', 'news', 900, 1000), post('elsewhere', 'other', 5000, 5000)];
    expect(newestIn(buildIndex(cards, new Set()), new Map(), 'news')).toEqual({ at: 900, feedAt: 3000 });
    expect(newestIn(buildIndex(cards, new Set()), new Map(), 'empty')).toEqual({ at: 0, feedAt: 0 });
  });

  it('carries how far the posts were seen to another device, never back', async () => {
    const server = mockServer();
    const phone = new Drafts('me', server.api, memory());
    const laptop = new Drafts('me', server.api, memory());
    const unbind = bindVaultSeenDrafts('me', phone);
    markVaultSeen('me', 'news', 500, 1000);
    expect(getSeenEntry('me', 'news')).toEqual({ at: 500, feedAt: 1000 });
    markVaultSeen('me', 'news', 400, 900);
    expect(getSeenEntry('me', 'news')).toEqual({ at: 500, feedAt: 1000 });
    await phone.sync();
    unbind();

    forgetVaultSeen('me');
    bindVaultSeenDrafts('me', laptop);
    await laptop.sync();
    expect(getSeenEntry('me', 'news')).toEqual({ at: 500, feedAt: 1000 });
  });
});
