import { describe, expect, it } from 'vitest';
import {
  activeAiSession,
  effectiveAiAccess,
  formatRemainingCountdown,
  PRIVACY_TIERS,
  vaultAllowsCloudTranslate,
  vaultAllowsPhotoOcr,
  vaultPrivacyTier,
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
  it('classifies vaults into standard, locked, and encrypted tiers', () => {
    expect(vaultPrivacyTier(makeVault())).toBe('standard');
    expect(vaultPrivacyTier(makeVault({ lock: 'pin' }))).toBe('locked');
    expect(vaultPrivacyTier(makeVault({ lock: 'pin', encryption: enc }))).toBe('encrypted');
    expect(PRIVACY_TIERS.map((t) => t.id)).toEqual(['standard', 'locked', 'encrypted']);
  });

  it('allows cloud translation and photo OCR on Standard & Screen-Locked spaces unless opted out or encrypted', () => {
    expect(vaultAllowsCloudTranslate(makeVault({ lock: 'pin' }))).toBe(true);
    expect(vaultAllowsPhotoOcr(makeVault({ lock: 'pin' }))).toBe(true);
    expect(vaultAllowsCloudTranslate(makeVault({ lock: 'pin', cloud_translate: false }))).toBe(false);
    expect(vaultAllowsPhotoOcr(makeVault({ lock: 'pin', photo_ocr: false }))).toBe(false);
    expect(vaultAllowsCloudTranslate(makeVault({ lock: 'pin', encryption: enc, cloud_translate: true }))).toBe(false);
    expect(vaultAllowsPhotoOcr(makeVault({ lock: 'pin', encryption: enc, photo_ocr: true }))).toBe(false);
  });

  it('computes activeAiSession, effectiveAiAccess, and countdown formatting accurately', () => {
    const now = 100_000;
    const active = makeVault({ lock: 'pin', ai_access: 'off', ai_temp_access: 'read', ai_access_until: now + 90_500 });
    expect(activeAiSession(active, now)).toEqual({ access: 'read', until: now + 90_500, remainingMs: 90_500 });
    expect(effectiveAiAccess(active, now)).toBe('read');
    expect(activeAiSession(active, now + 90_500)).toBeNull();
    expect(effectiveAiAccess(active, now + 90_500)).toBe('off');

    // Permanent write stays higher than temporary read; temporary write upgrades permanent read.
    expect(effectiveAiAccess(makeVault({ ai_access: 'write', ai_temp_access: 'read', ai_access_until: now + 5_000 }), now)).toBe('write');
    expect(effectiveAiAccess(makeVault({ ai_access: 'read', ai_temp_access: 'write', ai_access_until: now + 5_000 }), now)).toBe('write');

    // Encrypted vaults never expose a temporary session.
    expect(activeAiSession(makeVault({ encryption: enc, ai_temp_access: 'write', ai_access_until: now + 5_000 }), now)).toBeNull();
    expect(effectiveAiAccess(makeVault({ encryption: enc, ai_temp_access: 'write', ai_access_until: now + 5_000 }), now)).toBe('off');

    expect(formatRemainingCountdown(272_000)).toBe('4:32');
    expect(formatRemainingCountdown(8_100)).toBe('0:09');
    expect(formatRemainingCountdown(0)).toBe('0:00');
  });
});
