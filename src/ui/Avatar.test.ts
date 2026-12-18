import { describe, expect, it } from 'vitest';
import { isPeerNamedSpace, monogramInitial, resolveSpaceAvatar } from './Avatar';

describe('monogramInitial', () => {
  it('returns an uppercased first grapheme cluster and handles empty or unicode strings', () => {
    expect(monogramInitial('Family')).toBe('F');
    expect(monogramInitial('  health')).toBe('H');
    expect(monogramInitial('   ')).toBe('?');
    expect(monogramInitial('🏡 Home')).toBe('🏡');
    expect(monogramInitial('🇹🇼 Taiwan')).toBe('🇹🇼');
  });
});

describe('isPeerNamedSpace', () => {
  it('matches only a two-member space whose name equals the peer name (case-insensitive, trimmed)', () => {
    const peer = { id: 'u-sam', name: 'Sam', picture: null };
    expect(isPeerNamedSpace({ name: 'Sam', members: 2, peer })).toBe(true);
    expect(isPeerNamedSpace({ name: '  sam ', members: 2, peer })).toBe(true);
    expect(isPeerNamedSpace({ name: 'Family', members: 2, peer })).toBe(false);
    expect(isPeerNamedSpace({ name: 'Just us', members: 2, peer })).toBe(false);
    expect(isPeerNamedSpace({ name: 'Sam', members: 2, peer: null })).toBe(false);
    expect(isPeerNamedSpace({ name: '   ', members: 2, peer: { id: 'u-blank', name: '', picture: null } })).toBe(false);
    expect(isPeerNamedSpace({ name: 'Sam', members: 3, peer })).toBe(false);
    expect(isPeerNamedSpace({ name: 'Sam', peer })).toBe(false);
  });
});

describe('resolveSpaceAvatar', () => {
  const peer = { id: 'u-sam', name: 'Sam', picture: 'https://example.com/sam.png' };

  it('uses peer avatar for peer-named DMs, and per-space monogram for topical shared spaces', () => {
    expect(
      resolveSpaceAvatar({ id: 'v-dm', name: 'Sam', members: 2, peer, hidden: false }),
    ).toEqual({ kind: 'peer', id: 'u-sam', name: 'Sam', picture: 'https://example.com/sam.png' });

    expect(
      resolveSpaceAvatar({ id: 'v-family', name: 'Family', members: 2, peer, hidden: false }),
    ).toEqual({ kind: 'monogram', id: 'v-family', name: 'Family' });

    expect(
      resolveSpaceAvatar({ id: 'v-work', name: 'Work', members: 4, peer: null, hidden: false }),
    ).toEqual({ kind: 'monogram', id: 'v-work', name: 'Work' });
  });

  it('prefers custom emoji, locked padlock, disguise, and Telegram image over monogram/fallback', () => {
    expect(
      resolveSpaceAvatar({ id: 'v-1', name: 'Family', members: 2, peer, chat: { icon: '🏡' }, hidden: false }),
    ).toEqual({ kind: 'emoji', emoji: '🏡' });

    expect(
      resolveSpaceAvatar(
        { id: 'v-2', name: 'Secret', members: 1, peer: null, hidden: false, locked_display: { style: 'locked' } },
        { locked: true },
      ),
    ).toEqual({ kind: 'lock' });

    expect(
      resolveSpaceAvatar(
        { id: 'v-3', name: 'Secret', members: 2, peer, hidden: false, locked_display: { style: 'disguise', name: 'Groceries' } },
        { locked: true },
      ),
    ).toEqual({ kind: 'fallback' });

    expect(
      resolveSpaceAvatar(
        { id: 'v-tg', name: 'Telegram Group', members: 5, peer: null, hidden: false },
        { avatarUrl: 'https://example.com/tg.png' },
      ),
    ).toEqual({ kind: 'image', id: 'v-tg', name: 'Telegram Group', picture: 'https://example.com/tg.png' });
  });

  it('follows the cross-platform order: Telegram photo before peer, peer before monogram', () => {
    const tg = { avatarUrl: 'https://example.com/tg.png' };
    expect(resolveSpaceAvatar({ id: 'v-dm', name: 'Sam', members: 2, peer, hidden: false }, tg)).toEqual({
      kind: 'image',
      id: 'v-dm',
      name: 'Sam',
      picture: 'https://example.com/tg.png',
    });
    expect(resolveSpaceAvatar({ id: 'v-dm', name: 'Sam', members: 2, peer, chat: { icon: '🐱' }, hidden: false }, tg)).toEqual({
      kind: 'emoji',
      emoji: '🐱',
    });
    expect(resolveSpaceAvatar({ id: 'v-trio', name: 'Sam', members: 3, peer, hidden: false })).toEqual({
      kind: 'monogram',
      id: 'v-trio',
      name: 'Sam',
    });
    expect(
      resolveSpaceAvatar({ id: 'v-dm', name: 'Sam', members: 2, peer, hidden: true, locked_display: { style: 'disguise', name: 'Groceries' } }, {
        ...tg,
        locked: true,
      }),
    ).toEqual({ kind: 'fallback' });
  });

  it('redacts peer and shared-space avatars to fallback when a hidden space is locked', () => {
    expect(
      resolveSpaceAvatar(
        { id: 'v-hidden-dm', name: 'Sam', members: 2, peer, hidden: true },
        { locked: true },
      ),
    ).toEqual({ kind: 'fallback' });

    expect(
      resolveSpaceAvatar(
        { id: 'v-hidden-shared', name: 'Family', members: 4, peer: null, hidden: true },
        { locked: true },
      ),
    ).toEqual({ kind: 'fallback' });
  });

  it('keeps fallback icon for personal spaces without custom emoji or avatar', () => {
    expect(
      resolveSpaceAvatar({ id: 'v-me', name: 'Personal', members: 1, peer: null, hidden: false }),
    ).toEqual({ kind: 'fallback' });
  });
});
