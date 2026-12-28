import { describe, expect, it } from 'vitest';
import {
  withTelegramFolder,
  BUILTIN_ALL,
  BUILTIN_FEEDS,
  BUILTIN_PERSONAL,
  BUILTIN_SHARED,
  computeVaultActivity,
  filterVaultsByFolder,
  formatChatTime,
  parseChatFolders,
  parseStoredChatFolders,
  sortVaultsByActivity,
} from './chatFolders';
import { folderTabs } from '../ui/folderScope';
import type { NoteCard, Vault } from './types';

const vault = (id: string, name: string, members = 1): Vault => ({
  id,
  name,
  owner_id: 'u1',
  lock: 'none',
  ai_access: 'off',
  created_at: 1,
  pin: null,
  hidden: false,
  role: 'owner',
  members,
});

const note = (id: string, vaultId: string, createdAt: number, title: string, author?: { id: string; name: string }): NoteCard => ({
  id,
  vaultId,
  type: 'note',
  title,
  content: { type: 'doc', content: [{ type: 'paragraph' }] },
  tags: [],
  createdAt,
  updatedAt: createdAt,
  deleted: false,
  seq: 1,
  ...(author ? { author } : {}),
});

describe('chatFolders', () => {
  it('validates and deduplicates chat folders', () => {
    expect(parseChatFolders([{ id: 'f1', name: '  Work  ', vaultIds: ['v1', 'v1', 'v2'] }])).toEqual([
      { id: 'f1', name: 'Work', vaultIds: ['v1', 'v2'] },
    ]);
    expect(parseChatFolders([{ id: 'all', name: 'All', vaultIds: [] }])).toBeUndefined();
    expect(parseChatFolders([{ id: 'feeds', name: 'Feeds', vaultIds: [] }])).toBeUndefined();
    expect(parseChatFolders([{ id: 'f1', name: '', vaultIds: [] }])).toBeUndefined();
    expect(parseChatFolders('nope')).toBeUndefined();
  });

  it('migrates legacy stored custom folder id="feeds" without dropping sibling folders', () => {
    expect(
      parseStoredChatFolders([
        { id: 'work', name: 'Work', vaultIds: ['v1'] },
        { id: 'feeds', name: 'Feeds', vaultIds: ['v2'] },
      ]),
    ).toEqual([
      { id: 'work', name: 'Work', vaultIds: ['v1'] },
      { id: 'feeds-custom', name: 'Feeds', vaultIds: ['v2'] },
    ]);
    // Avoids colliding when 'feeds-custom' already exists.
    expect(
      parseStoredChatFolders([
        { id: 'feeds-custom', name: 'Custom Feeds', vaultIds: ['v1'] },
        { id: 'feeds', name: 'Legacy Feeds', vaultIds: ['v2'] },
      ]),
    ).toEqual([
      { id: 'feeds-custom', name: 'Custom Feeds', vaultIds: ['v1'] },
      { id: 'feeds-custom-2', name: 'Legacy Feeds', vaultIds: ['v2'] },
    ]);
  });

  it('computes last message preview, relative time, sorting, and folder filtering', () => {
    const now = new Date('2026-12-03T15:00:00Z').getTime();
    const vPersonal = vault('v-personal', 'Personal', 1);
    const vFamily = vault('v-family', 'Family', 4);
    const vWork = vault('v-work', 'Work', 3);
    const cards = [
      note('n1', 'v-personal', now - 2 * 60 * 60_000, 'Groceries'),
      note('n2', 'v-family', now - 3 * 60_000, 'Dinner at 6?', { id: 'u2', name: 'Sam' }),
      note('n3', 'v-work', now - 20_000, 'Shipped the build', { id: 'u1', name: 'Alex' }),
    ];
    const activity = computeVaultActivity([vPersonal, vFamily, vWork], cards, new Map(), new Set(), 'u1', now);
    expect(activity.get('v-work')?.preview).toBe('You: Shipped the build');
    expect(activity.get('v-work')?.timeLabel).toBe('now');
    expect(activity.get('v-family')?.preview).toBe('Sam: Dinner at 6?');
    expect(activity.get('v-family')?.timeLabel).toBe('3m');
    expect(activity.get('v-personal')?.preview).toBe('Groceries');

    // A pin's line says who pinned what, You for one's own, with no name before it.
    const pins = (id: string) => ({ ...note('p1', 'v-family', now, '', { id, name: id === 'u1' ? 'Alex' : 'Sam' }), service: 'pinned' as const, replyTo: { id: 'n2', preview: 'Dinner at 6?' } });
    expect(computeVaultActivity([vFamily], [pins('u1')], new Map(), new Set(), 'u1', now).get('v-family')?.preview).toBe('You pinned “Dinner at 6?”');
    expect(computeVaultActivity([vFamily], [pins('u2')], new Map(), new Set(), 'u1', now).get('v-family')?.preview).toBe('Sam pinned “Dinner at 6?”');

    // In a chat with one other person, as in Telegram and WhatsApp, no name before it, theirs or one's own.
    const vSam = vault('v-sam', 'Sam', 2);
    const two = [note('s1', 'v-sam', now - 60_000, 'See you', { id: 'u2', name: 'Sam' }), note('s2', 'v-sam', now, 'Bye', { id: 'u1', name: 'Alex' })];
    expect(computeVaultActivity([vSam], two, new Map(), new Set(), 'u1', now).get('v-sam')?.preview).toBe('Bye');
    expect(computeVaultActivity([vSam], two.slice(0, 1), new Map(), new Set(), 'u1', now).get('v-sam')?.preview).toBe('See you');
    const group = { ...vault('v-tg', 'Hikers'), chat: { telegram: { chat: '9', personal: false } } };
    expect(computeVaultActivity([group], [note('t1', 'v-tg', now, 'Hi', { id: 'telegram:user2', name: 'Mia' })], new Map(), new Set(), 'u1', now).get('v-tg')?.preview).toBe('Mia: Hi');

    const sorted = sortVaultsByActivity([vPersonal, vFamily, vWork], activity);
    expect(sorted.map((v) => v.id)).toEqual(['v-work', 'v-family', 'v-personal']);

    // Pinned vaults sort above unpinned vaults, newest-pinned first.
    const pinnedSorted = sortVaultsByActivity([{ ...vPersonal, pinned_at: 200 }, { ...vFamily, pinned_at: 100 }, vWork], activity);
    expect(pinnedSorted.map((v) => v.id)).toEqual(['v-personal', 'v-family', 'v-work']);

    const folders = [{ id: 'custom-1', name: 'Favorites', vaultIds: ['v-family'] }];
    expect(filterVaultsByFolder(sorted, BUILTIN_ALL, folders).length).toBe(3);
    expect(filterVaultsByFolder(sorted, BUILTIN_SHARED, folders).map((v) => v.id)).toEqual(['v-work', 'v-family']);
    expect(filterVaultsByFolder(sorted, BUILTIN_PERSONAL, folders).map((v) => v.id)).toEqual(['v-personal']);
    expect(filterVaultsByFolder(sorted, 'custom-1', folders).map((v) => v.id)).toEqual(['v-family']);
    expect(formatChatTime(now - 24 * 60 * 60_000, now)).toBe('Yesterday');

    // Feed Spaces automatically appear under the built-in Feeds tab and stay out of Personal.
    const vFeed: Vault = { ...vault('v-feed', 'PTT News', 1), chat: { feed: { enabled: true } } };
    const withFeed = [vPersonal, vFamily, vFeed];
    expect(folderTabs([vPersonal, vFamily], []).map((t) => t.id)).toEqual([BUILTIN_ALL, BUILTIN_SHARED, BUILTIN_PERSONAL]);
    expect(folderTabs(withFeed, []).map((t) => t.id)).toEqual([BUILTIN_ALL, BUILTIN_FEEDS, BUILTIN_SHARED, BUILTIN_PERSONAL]);
    expect(folderTabs([vPersonal, vFeed], []).map((t) => t.id)).toEqual([BUILTIN_ALL, BUILTIN_FEEDS]);
    expect(filterVaultsByFolder(withFeed, BUILTIN_FEEDS, []).map((v) => v.id)).toEqual(['v-feed']);
    expect(filterVaultsByFolder(withFeed, BUILTIN_PERSONAL, []).map((v) => v.id)).toEqual(['v-personal']);
    expect(filterVaultsByFolder(withFeed, BUILTIN_ALL, []).map((v) => v.id)).toEqual(['v-personal', 'v-family', 'v-feed']);
  });
});

describe('withTelegramFolder', () => {
  it('makes the Telegram folder last of the tabs, then adds each chat once', () => {
    const mine = { id: 'f1', name: 'Home', vaultIds: ['v1'] };
    const made = withTelegramFolder([mine], 'tg1')!;
    expect(made).toEqual([mine, { id: 'telegram', name: 'Telegram', vaultIds: ['tg1'] }]);
    expect(withTelegramFolder(made, 'tg2')![1].vaultIds).toEqual(['tg1', 'tg2']);
    expect(withTelegramFolder(made, 'tg1')).toBeNull();
  });

  it('keeps a name the person gave it, and leaves it be with no room', () => {
    expect(withTelegramFolder([{ id: 'telegram', name: 'TG', vaultIds: [] }], 'tg1')).toEqual([{ id: 'telegram', name: 'TG', vaultIds: ['tg1'] }]);
    const full = Array.from({ length: 20 }, (_, i) => ({ id: `f${i}`, name: `F${i}`, vaultIds: [] }));
    expect(withTelegramFolder(full, 'tg1')).toBeNull();
  });
});

describe('computeVaultActivity for Feed Spaces', () => {
  it('shows the top-ranked non-sensitive unread post instead of a lower-signal latest post, and never leaks sensitive titles', () => {
    const now = Date.UTC(2026, 11, 23, 20, 0, 0);
    const dcardSpace: Vault = {
      ...vault('v-dcard', 'Dcard', 1),
      chat: { feed: { enabled: true, sensitiveSources: ['dcard:sex'] } },
    };
    const makePost = (
      id: string,
      title: string,
      createdAt: number,
      feed: NonNullable<NoteCard['feed']>,
    ): NoteCard => ({
      id,
      type: 'note',
      vaultId: 'v-dcard',
      title,
      content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: title }] }] },
      tags: [],
      createdAt,
      updatedAt: createdAt,
      deleted: false,
      seq: 1,
      feed,
    });

    // Latest post (5m ago) has 0 likes/comments; an earlier post (20m ago) is viral (400 likes, 80 comments);
    // an even newer post (1m ago) is from a sensitive board (`dcard:sex`).
    const viralPost = makePost('c-viral', 'Viral Top Story', now - 20 * 60_000, {
      platform: 'dcard',
      dcardForum: 'tech_job',
      dcardLikeCount: 400,
      dcardCommentCount: 80,
    });
    const latestQuietPost = makePost('c-latest', 'Quiet Latest Post', now - 5 * 60_000, {
      platform: 'dcard',
      dcardForum: 'tech_job',
      dcardLikeCount: 0,
      dcardCommentCount: 0,
    });
    const sensitiveNewest = makePost('c-sens', 'Hidden Sensitive Post', now - 60_000, {
      platform: 'dcard',
      dcardForum: 'sex',
      dcardLikeCount: 999,
      dcardCommentCount: 200,
    });

    const act = computeVaultActivity(
      [dcardSpace],
      [viralPost, latestQuietPost, sensitiveNewest],
      new Map(),
      new Set(),
      'u1',
      now,
    );
    expect(act.get('v-dcard')?.preview).toBe('Viral Top Story');
    expect(act.get('v-dcard')?.lastCard?.id).toBe('c-viral');

    // Once the viral top post is marked read, preview advances to the next unread non-sensitive post.
    const actAfterRead = computeVaultActivity(
      [dcardSpace],
      [viralPost, latestQuietPost, sensitiveNewest],
      new Map(),
      new Set(),
      'u1',
      now,
      undefined,
      { readFeedIds: new Set(['c-viral']) },
    );
    expect(actAfterRead.get('v-dcard')?.preview).toBe('Quiet Latest Post');

    // If ONLY sensitive posts exist in the space, the sidebar never leaks the sensitive title.
    const onlySensAct = computeVaultActivity(
      [dcardSpace],
      [sensitiveNewest],
      new Map(),
      new Set(),
      'u1',
      now,
    );
    expect(onlySensAct.get('v-dcard')?.preview).toBe('Sensitive posts hidden');
    expect(onlySensAct.get('v-dcard')?.lastCard).toBeUndefined();

    // When `defaultMode === 'latest'`, the newest non-sensitive post wins even if a remembered For You top ID exists.
    const latestSpace: Vault = {
      ...dcardSpace,
      chat: { feed: { enabled: true, defaultMode: 'latest', sensitiveSources: ['dcard:sex'] } },
    };
    const latestAct = computeVaultActivity(
      [latestSpace],
      [viralPost, latestQuietPost, sensitiveNewest],
      new Map(),
      new Set(),
      'u1',
      now,
      undefined,
      { topFeedCardIds: new Map([['v-dcard', 'c-viral']]) },
    );
    expect(latestAct.get('v-dcard')?.preview).toBe('Quiet Latest Post');
  });

  it('says a Feed Space has no posts yet, and any other space no messages', () => {
    const empty = (id: string, chat: Vault['chat']) =>
      computeVaultActivity([{ ...vault(id, 'Feeds', 1), chat }], [], new Map(), new Set(), 'u1', Date.now()).get(id)?.preview;
    expect(empty('v-feeds', { feed: { enabled: true } })).toBe('No posts yet');
    expect(empty('v-plain', { description: '' })).toBe('No messages yet');
    expect(empty('v-about', { feed: { enabled: true }, description: 'Tech news' })).toBe('Tech news');
  });
});
