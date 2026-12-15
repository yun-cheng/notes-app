import { describe, expect, it } from 'vitest';
import { parseLockedDisplay, resolveLockedDisplay } from './lockedDisplay';

describe('lockedDisplay', () => {
  it('parses valid locked_display configs and rejects malformed ones', () => {
    expect(parseLockedDisplay(null)).toBeNull();
    expect(parseLockedDisplay({ style: 'discreet' })).toBeNull();
    expect(parseLockedDisplay({ style: 'locked' })).toEqual({ style: 'locked' });
    expect(parseLockedDisplay({ style: 'disguise', name: '  Groceries  ', icon: '🛒', preview: 'Milk' })).toEqual({
      style: 'disguise',
      name: 'Groceries',
      icon: '🛒',
      preview: 'Milk',
    });
    expect(parseLockedDisplay({ style: 'bogus' })).toBeUndefined();
    expect(parseLockedDisplay('not-an-object')).toBeUndefined();
  });

  it('resolves discreet, disguise, locked, and hidden appearances cleanly', () => {
    const base = { name: 'Diary', hidden: false, chat: { icon: '📓' } };
    expect(resolveLockedDisplay(base, true)).toEqual({
      style: 'discreet',
      name: 'Diary',
      icon: '📓',
      preview: '',
      showLockIcon: false,
    });
    expect(resolveLockedDisplay({ ...base, locked_display: { style: 'locked' } }, true)).toEqual({
      style: 'locked',
      name: 'Diary',
      icon: undefined,
      preview: 'Locked',
      showLockIcon: true,
    });
    expect(
      resolveLockedDisplay(
        { ...base, locked_display: { style: 'disguise', name: 'Groceries', icon: '🛒', preview: 'Milk, eggs' } },
        true,
      ),
    ).toEqual({
      style: 'disguise',
      name: 'Groceries',
      icon: '🛒',
      preview: 'Milk, eggs',
      showLockIcon: false,
    });
    // Hidden locked spaces never expose their real name.
    expect(resolveLockedDisplay({ name: 'Secret', hidden: true }, true)).toMatchObject({
      name: 'Notes',
      preview: '',
      showLockIcon: false,
    });
  });
});
