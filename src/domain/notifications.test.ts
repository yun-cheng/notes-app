import { describe, expect, it } from 'vitest';
import { effectiveNotify, isMutedNow, isQuietNow, parseNotifyMode, parseVaultNotify, shouldNotifyVault, type VaultNotify } from './notifications';

const utc = (iso: string) => new Date(iso).getTime();

describe('the account default for shared spaces', () => {
  it('stands for a space with no mode of its own, and every message without one', () => {
    expect(effectiveNotify(null, 'replies').mode).toBe('replies');
    expect(effectiveNotify({ throttleSeconds: 60 }, 'off')).toEqual({ throttleSeconds: 60, mode: 'off' });
    expect(effectiveNotify({ mode: 'all' }, 'off').mode).toBe('all');
    expect(effectiveNotify(undefined, null).mode).toBe('all');
    expect(shouldNotifyVault(effectiveNotify(null, 'replies'), { isReplyToMe: false, lastNotifiedAt: null, now: 0, timeZone: 'UTC' })).toBe(false);
  });
  it('reads only the three modes', () => {
    expect(parseNotifyMode('replies')).toBe('replies');
    expect(parseNotifyMode(null)).toBeNull();
    expect(parseNotifyMode('loud')).toBeUndefined();
  });
});

describe('vault notification rules', () => {
  it('validates and normalizes notification settings', () => {
    expect(parseVaultNotify(null)).toBeNull();
    expect(parseVaultNotify({})).toBeNull();
    // Every message, said outright, is kept: missing means the account's default, which may be another.
    expect(parseVaultNotify({ mode: 'all', throttleSeconds: 0 })).toEqual({ mode: 'all' });
    expect(parseVaultNotify({ mode: 'replies', throttleSeconds: 300, quiet: { start: '22:00', end: '08:00', days: [5, 1, 1] }, timeZone: 'Asia/Taipei' })).toEqual({
      mode: 'replies',
      throttleSeconds: 300,
      quiet: { start: '22:00', end: '08:00', days: [1, 5] },
      timeZone: 'Asia/Taipei',
    });
    expect(parseVaultNotify({ mode: 'bogus' })).toBeUndefined();
    expect(parseVaultNotify({ throttleSeconds: -1 })).toBeUndefined();
    expect(parseVaultNotify({ quiet: { start: '99:00', end: '08:00' } })).toBeUndefined();
    expect(parseVaultNotify({ timeZone: 'Not/A_Zone' })).toBeUndefined();
  });

  it('respects mode (all, replies, off)', () => {
    const now = utc('2026-12-03T12:00:00Z');
    expect(shouldNotifyVault(null, { isReplyToMe: false, lastNotifiedAt: null, now, timeZone: 'UTC' })).toBe(true);
    expect(shouldNotifyVault({ mode: 'off' }, { isReplyToMe: true, lastNotifiedAt: null, now, timeZone: 'UTC' })).toBe(false);
    expect(shouldNotifyVault({ mode: 'replies' }, { isReplyToMe: false, lastNotifiedAt: null, now, timeZone: 'UTC' })).toBe(false);
    expect(shouldNotifyVault({ mode: 'replies' }, { isReplyToMe: true, lastNotifiedAt: null, now, timeZone: 'UTC' })).toBe(true);
  });

  it('respects temporary mute and throttle cooldown', () => {
    const now = utc('2026-12-03T12:00:00Z');
    expect(shouldNotifyVault({ mutedUntil: now + 60_000 }, { isReplyToMe: true, lastNotifiedAt: null, now, timeZone: 'UTC' })).toBe(false);
    expect(shouldNotifyVault({ mutedUntil: now - 1 }, { isReplyToMe: false, lastNotifiedAt: null, now, timeZone: 'UTC' })).toBe(true);

    const throttled: VaultNotify = { throttleSeconds: 300 };
    expect(shouldNotifyVault(throttled, { isReplyToMe: false, lastNotifiedAt: now - 60_000, now, timeZone: 'UTC' })).toBe(false);
    expect(shouldNotifyVault(throttled, { isReplyToMe: false, lastNotifiedAt: now - 300_000, now, timeZone: 'UTC' })).toBe(true);
  });

  it('handles same-day and overnight quiet hours with weekdays and time zones', () => {
    // 2026-12-03 is Thursday (weekday 4).
    const thuMorning = utc('2026-12-03T09:30:00Z');
    const thuEvening = utc('2026-12-03T23:00:00Z');
    const friEarly = utc('2026-12-04T06:30:00Z');
    const friMidday = utc('2026-12-04T12:00:00Z');

    // Same-day work focus window (09:00–17:00 UTC)
    expect(isQuietNow({ start: '09:00', end: '17:00' }, thuMorning, 'UTC')).toBe(true);
    expect(isQuietNow({ start: '09:00', end: '17:00' }, thuEvening, 'UTC')).toBe(false);

    // Overnight quiet hours (22:00–08:00) on Thursdays only (day 4): covers Thu 23:00 AND Fri 06:30!
    const thuNight = { start: '22:00', end: '08:00', days: [4] };
    expect(isQuietNow(thuNight, thuEvening, 'UTC')).toBe(true);
    expect(isQuietNow(thuNight, friEarly, 'UTC')).toBe(true);
    expect(isQuietNow(thuNight, friMidday, 'UTC')).toBe(false);
    expect(isQuietNow(thuNight, utc('2026-12-04T23:00:00Z'), 'UTC')).toBe(false);

    // Time zone conversion: 15:00 UTC is 23:00 in Asia/Taipei (UTC+8).
    expect(isMutedNow({ quiet: { start: '22:00', end: '08:00' }, timeZone: 'Asia/Taipei' }, utc('2026-12-03T15:00:00Z'), 'UTC')).toBe(true);
    expect(isMutedNow({ quiet: { start: '22:00', end: '08:00' }, timeZone: 'UTC' }, utc('2026-12-03T15:00:00Z'), 'UTC')).toBe(false);
  });
});
