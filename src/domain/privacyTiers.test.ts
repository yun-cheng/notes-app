import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AI_SESSION_GRACE_MS,
  aiSessionAccessOptions,
  aiSessionListVaults,
  aiSessionState,
  canOpenAiSession,
  formatRemainingCountdown,
  PRIVACY_TIERS,
  quickAiSessionAccess,
  startCountdown,
  vaultAllowsCloudTranslate,
  vaultAllowsFeedAi,
  vaultAllowsPhotoOcr,
  vaultPrivacyTier,
  watchAiSessions,
} from './privacyTiers';
import type { Vault } from './types';

const enc = { version: 1 as const, kdf: { name: 'argon2id' as const, salt: 's', memory: 65536, iterations: 3, parallelism: 1 }, wrapped: 'w', recovery: 'r' };

const makeVault = (over: Partial<Vault> = {}): Vault => ({
  id: 'v1',
  name: 'Space',
  owner_id: 'u1',
  lock: 'none',
  ai_access: 'off',
  created_at: 1,
  pin: null,
  hidden: false,
  ...over,
});

describe('privacyTiers', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('classifies vaults into standard, locked, and encrypted tiers', () => {
    expect(vaultPrivacyTier(makeVault())).toBe('standard');
    expect(vaultPrivacyTier(makeVault({ lock: 'pin' }))).toBe('locked');
    expect(vaultPrivacyTier(makeVault({ lock: 'pin', encryption: enc }))).toBe('encrypted');
  });

  it('keeps jargon and old wording out of the tier copy', () => {
    const text = JSON.stringify(PRIVACY_TIERS);
    for (const word of ['Gemma', 'e1:', 'D1', 'Read & write', 'Claude']) expect(text).not.toContain(word);
  });

  it('allows cloud translation and photo OCR on Standard & Screen-Locked spaces unless opted out or encrypted', () => {
    expect(vaultAllowsCloudTranslate(makeVault({ lock: 'pin' }))).toBe(true);
    expect(vaultAllowsPhotoOcr(makeVault({ lock: 'pin' }))).toBe(true);
    expect(vaultAllowsCloudTranslate(makeVault({ cloud_translate: false }))).toBe(false);
    expect(vaultAllowsPhotoOcr(makeVault({ lock: 'pin', photo_ocr: false }))).toBe(false);
    expect(vaultAllowsCloudTranslate(makeVault({ lock: 'pin', encryption: enc, cloud_translate: true }))).toBe(false);
    expect(vaultAllowsPhotoOcr(makeVault({ lock: 'pin', encryption: enc, photo_ocr: true }))).toBe(false);
    // A photo whose space isn't known isn't scanned.
    expect(vaultAllowsPhotoOcr(undefined)).toBe(false);
  });

  it('tells active, ending (grace for a fast clock) and gone sessions apart, for the owner of an open space only', () => {
    const until = 100_000;
    const vault = makeVault({ ai_temp_access: 'read', ai_access_until: until });
    expect(aiSessionState(vault, until - 1)).toEqual({ phase: 'active', access: 'read', until });
    expect(aiSessionState(vault, until)).toEqual({ phase: 'ending', access: 'read', until });
    expect(aiSessionState(vault, until + AI_SESSION_GRACE_MS - 1)?.phase).toBe('ending');
    expect(aiSessionState(vault, until + AI_SESSION_GRACE_MS)).toBeNull();
    expect(aiSessionState({ ...vault, role: 'editor' }, 0)).toBeNull();
    expect(aiSessionState({ ...vault, encryption: enc }, 0)).toBeNull();
    expect(aiSessionState(makeVault(), 0)).toBeNull();
  });

  it('watches sessions with one timer per phase change, and none once they are gone', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    vi.setSystemTime(0);
    const onChange = vi.fn();
    const stop = watchAiSessions([makeVault({ ai_temp_access: 'write', ai_access_until: 60_000 }), makeVault({ id: 'v2' })], onChange);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(59_999);
    expect(onChange).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(onChange).toHaveBeenCalledTimes(1); // active -> ending
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(AI_SESSION_GRACE_MS);
    expect(onChange).toHaveBeenCalledTimes(2); // ending -> gone
    expect(vi.getTimerCount()).toBe(0);
    stop();
    // Nothing to watch, nothing scheduled.
    watchAiSessions([makeVault()], onChange);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('counts down once a second on whole seconds and stops by itself at the end', () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    vi.setSystemTime(0);
    const ticks: string[] = [];
    startCountdown(3_500, () => ticks.push(formatRemainingCountdown(3_500 - Date.now())));
    vi.advanceTimersByTime(10_000);
    expect(ticks).toEqual(['0:03', '0:02', '0:01', '0:00']);
    expect(vi.getTimerCount()).toBe(0);
    // Stopped early, it schedules nothing more.
    const stop = startCountdown(Date.now() + 5_000, () => ticks.push('late'));
    stop();
    vi.advanceTimersByTime(10_000);
    expect(ticks).not.toContain('late');
    // An ended one never starts.
    startCountdown(Date.now() - 1, () => ticks.push('ended'));
    expect(vi.getTimerCount()).toBe(0);
  });

  it('lists sessions in Settings only for own, open, unlocked spaces (hidden or not)', () => {
    const session = { ai_temp_access: 'read' as const, ai_access_until: 10_000 };
    const vaults = [
      makeVault({ id: 'open', ...session }),
      makeVault({ id: 'locked', lock: 'pin', ...session }),
      makeVault({ id: 'hidden', lock: 'pin', hidden: true, ...session }),
      makeVault({ id: 'unlocked', lock: 'pin', ...session }),
      makeVault({ id: 'shared', role: 'editor', ...session }),
      makeVault({ id: 'none' }),
    ];
    expect(aiSessionListVaults(vaults, new Set(['locked', 'hidden'])).map((v) => v.id)).toEqual(['open', 'unlocked']);
  });

  it('offers timed sessions only where they add access', () => {
    expect(canOpenAiSession(makeVault({ ai_access: 'write' }))).toBe(false);
    expect(canOpenAiSession(makeVault({ ai_access: 'read', role: 'viewer' }))).toBe(false);
    expect(canOpenAiSession(makeVault({ lock: 'pin', encryption: enc }))).toBe(false);
    expect(aiSessionAccessOptions(makeVault({ ai_access: 'off' }))).toEqual(['read', 'write']);
    expect(aiSessionAccessOptions(makeVault({ ai_access: 'read' }))).toEqual(['write']);
    expect(quickAiSessionAccess()).toBe('write');
  });

  it('allows feed AI in a PIN or hidden space, and only encryption, being withheld or cloud AI off stops it', () => {
    const pin = { salt: 's', hash: 'h', iterations: 1 };
    for (const over of [{}, { lock: 'pin' as const, pin }, { hidden: true }, { members_need_pin: true }]) expect(vaultAllowsFeedAi(makeVault(over))).toBe(true);
    for (const over of [{ encryption: enc }, { cloud_translate: false }, { withheld: true }]) expect(vaultAllowsFeedAi(makeVault(over))).toBe(false);
    expect(vaultAllowsFeedAi(undefined)).toBe(false);
  });

  it('formats the countdown', () => {
    expect(formatRemainingCountdown(272_000)).toBe('4:32');
    expect(formatRemainingCountdown(8_100)).toBe('0:09');
    expect(formatRemainingCountdown(-5)).toBe('0:00');
  });
});
