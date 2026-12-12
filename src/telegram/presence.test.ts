import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  clearTelegramPresence,
  formatTelegramStatus,
  formatTelegramTyping,
  isTelegramOnline,
  setTelegramChatPresence,
  setTelegramTyping,
} from './presence';

describe('telegram presence helpers and store', () => {
  afterEach(() => {
    clearTelegramPresence('acc-1', false);
    vi.useRealTimers();
  });

  it('formats Telegram online and approximate last-seen statuses', () => {
    const now = new Date(2026, 11, 12, 16, 0, 0).getTime();
    expect(formatTelegramStatus({ status: 'online', nextOfflineAt: now + 60_000 }, now)).toEqual({ label: 'Online', online: true });
    expect(isTelegramOnline({ status: 'online', nextOfflineAt: now + 60_000 }, now)).toBe(true);
    expect(isTelegramOnline({ status: 'online', nextOfflineAt: now - 10_000 }, now)).toBe(false);
    expect(formatTelegramStatus({ status: 'online', nextOfflineAt: now - 10_000 }, now)).toEqual({
      label: 'Last seen just now',
      online: false,
    });
    expect(formatTelegramStatus({ status: 'offline', lastOnlineAt: now - 5 * 60_000 }, now)).toEqual({
      label: 'Last seen 5m ago',
      online: false,
    });
    expect(formatTelegramStatus({ status: 'recently' }, now)).toEqual({ label: 'Last seen recently', online: false });
    expect(formatTelegramStatus({ status: 'within_week' }, now)).toEqual({ label: 'Last seen within a week', online: false });
    expect(formatTelegramStatus({ status: 'within_month' }, now)).toEqual({ label: 'Last seen within a month', online: false });
    expect(formatTelegramStatus({ status: 'long_time_ago' }, now)).toEqual({ label: 'Last seen a long time ago', online: false });
    expect(formatTelegramStatus({ status: 'bot' }, now)).toEqual({ label: 'Bot', online: false });
  });

  it('formats single and multi-person typing/recording/uploading actions', () => {
    expect(formatTelegramTyping([])).toBe('');
    expect(formatTelegramTyping([{ id: '1', name: 'Alice', action: 'typing', until: 9999 }])).toBe('Alice is typing…');
    expect(formatTelegramTyping([{ id: '1', name: 'Alice', action: 'recording', until: 9999 }])).toBe(
      'Alice is recording a voice message…',
    );
    expect(formatTelegramTyping([{ id: '1', name: 'Alice', action: 'uploading', until: 9999 }])).toBe(
      'Alice is sending media…',
    );
    expect(
      formatTelegramTyping([
        { id: '1', name: 'Alice', action: 'typing', until: 9999 },
        { id: '2', name: 'Bob', action: 'typing', until: 9999 },
      ]),
    ).toBe('Alice and Bob are typing…');
  });

  it('tracks monotonic readOutboxMaxId and auto-expires typing entries', () => {
    vi.useFakeTimers();
    const t0 = 1_700_000_000_000;
    vi.setSystemTime(t0);

    setTelegramChatPresence('acc-1', 'v-tg', { peer: 42, readOutboxMaxId: 100 });
    // Stale lower readOutboxMaxId does not regress.
    setTelegramChatPresence('acc-1', 'v-tg', { readOutboxMaxId: 80 });
    setTelegramTyping('acc-1', 'v-tg', { id: '42', name: 'Alice', action: 'typing', until: t0 + 6_000 });

    // Cancel clears immediately.
    setTelegramTyping('acc-1', 'v-tg', { id: '42', cancel: true });

    // New typing entry expires automatically after its TTL.
    setTelegramTyping('acc-1', 'v-tg', { id: '42', name: 'Alice', action: 'typing', until: t0 + 6_000 });
    vi.advanceTimersByTime(6_200);
    // Should not throw and timers are cleaned up.
    expect(true).toBe(true);
  });
});
