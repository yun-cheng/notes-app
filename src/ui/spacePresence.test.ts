import { describe, expect, it } from 'vitest';
import { formatLastSeen, formatSeenBy, formatTyping, seenByForEntry } from './spacePresence';

describe('spacePresence formatting helpers', () => {
  it('formats last-seen timestamps cleanly across ranges', () => {
    const now = new Date(2026, 11, 12, 15, 30, 0).getTime();
    expect(formatLastSeen(null, now)).toBe('');
    expect(formatLastSeen(now - 20_000, now)).toBe('Last seen just now');
    expect(formatLastSeen(now - 5 * 60_000, now)).toBe('Last seen 5m ago');
    expect(formatLastSeen(now - 3 * 3_600_000, now)).toBe('Last seen 3h ago');
    expect(formatLastSeen(new Date(2026, 11, 11, 10, 0, 0).getTime(), now)).toBe('Last seen yesterday');
    expect(formatLastSeen(new Date(2026, 11, 5, 10, 0, 0).getTime(), now)).toMatch(/^Last seen /);
  });

  it('filters readers excluding self and formats Seen by & typing labels', () => {
    const members = [
      { id: 'me', name: 'Me', picture: null, anonymous: false, isYou: true, online: true, lastSeenAt: 1000, readAt: 5000 },
      { id: 'a', name: 'Sam', picture: null, anonymous: false, isYou: false, online: true, lastSeenAt: 1000, readAt: 2000 },
      { id: 'b', name: 'Silver Fox', picture: null, anonymous: true, isYou: false, online: false, lastSeenAt: 900, readAt: 1500 },
      { id: 'c', name: 'Ann', picture: null, anonymous: false, isYou: false, online: null, lastSeenAt: null, readAt: null },
    ];
    expect(seenByForEntry(1800, members).map((m) => m.name)).toEqual(['Sam']);
    expect(seenByForEntry(1500, members).map((m) => m.name)).toEqual(['Sam', 'Silver Fox']);
    expect(seenByForEntry(3000, members)).toEqual([]);

    expect(formatSeenBy([])).toBe('');
    expect(formatSeenBy([{ name: 'Sam' }])).toBe('Seen by Sam');
    expect(formatSeenBy([{ name: 'Sam' }, { name: 'Silver Fox' }])).toBe('Seen by Sam and Silver Fox');
    expect(formatSeenBy([{ name: 'Sam' }, { name: 'Silver Fox' }, { name: 'Ann' }])).toBe('Seen by Sam, Silver Fox and 1 other');
    expect(formatSeenBy([{ name: 'Sam' }, { name: 'Silver Fox' }, { name: 'Ann' }, { name: 'Bo' }])).toBe('Seen by Sam, Silver Fox and 2 others');

    expect(formatTyping([])).toBe('');
    expect(formatTyping([{ name: 'Sam' }])).toBe('Sam is typing…');
    expect(formatTyping([{ name: 'Sam' }, { name: 'Silver Fox' }])).toBe('Sam and Silver Fox are typing…');
    expect(formatTyping([{ name: 'Sam' }, { name: 'Silver Fox' }, { name: 'Ann' }])).toBe('Sam, Silver Fox and 1 other are typing…');
  });
});
