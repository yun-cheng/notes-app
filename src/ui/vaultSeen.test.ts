import { afterEach, describe, expect, it } from 'vitest';
import { buildIndex } from '../domain/cardIndex';
import type { Card, NoteCard, Vault } from '../domain/types';
import { Drafts, type DraftStorage } from '../state/drafts';
import type { DraftChange, ServerDraft } from '../sync/protocol';
import {
  bindVaultSeenDrafts,
  forgetVaultSeen,
  getVaultSeen,
  isVaultManuallyUnread,
  markVaultSeen,
  markVaultUnread,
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
    expect(getVaultSeen('me', 'v1')).toBe(0);
    expect(isVaultManuallyUnread('me', 'v1')).toBe(false);

    markVaultSeen('me', 'v1', 5000);
    expect(getVaultSeen('me', 'v1')).toBe(5000);
    expect(isVaultManuallyUnread('me', 'v1')).toBe(false);

    // Never regresses read timestamp.
    markVaultSeen('me', 'v1', 3000);
    expect(getVaultSeen('me', 'v1')).toBe(5000);

    // Manual unread keeps watermark and sets unread flag.
    markVaultUnread('me', 'v1');
    expect(getVaultSeen('me', 'v1')).toBe(5000);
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

    expect(getVaultSeen('me', 'v1')).toBe(4000);
    expect(isVaultManuallyUnread('me', 'v1')).toBe(false);
    expect(isVaultManuallyUnread('me', 'v2')).toBe(true);

    // Phone reads v2 later -> laptop receives remote read and clears unread.
    phoneDrafts.set('seen', 'v2', { at: 6000 });
    await phoneDrafts.send();
    await laptopDrafts.sync();

    expect(getVaultSeen('me', 'v2')).toBe(6000);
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
});
