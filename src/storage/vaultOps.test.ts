import { describe, expect, it } from 'vitest';
import type { Vault } from '../domain/types';
import { applyVaultChanges, newLocalVault } from './vaultOps';

const enc = { version: 1 as const, kdf: { name: 'argon2id' as const, salt: 's', memory: 65536, iterations: 3, parallelism: 1 }, wrapped: 'w', recovery: 'r' };
const pin = { salt: 'c2FsdA==', hash: 'aGFzaA==', iterations: 300_000 };
const session = { ai_temp_access: 'read' as const, ai_access_until: 10_000 };

const vault = (over: Partial<Vault> = {}): Vault => ({
  id: 'v1',
  name: 'Space',
  owner_id: 'u1',
  lock: 'none',
  ai_access: 'off',
  created_at: 1,
  pin: null,
  hidden: false,
  role: 'owner',
  cloud_translate: true,
  photo_ocr: true,
  ...over,
});

describe('offline vault changes (as the server makes them)', () => {
  it('makes new spaces with both cloud features on, open AI write by default, and private AI off', () => {
    expect(newLocalVault('a', 'u1', { name: 'A' }, 1)).toMatchObject({ ai_access: 'write', cloud_translate: true, photo_ocr: true });
    expect(newLocalVault('b', 'u1', { name: 'B', pin, photo_ocr: false }, 1)).toMatchObject({ ai_access: 'off', cloud_translate: true, photo_ocr: false });
    expect(newLocalVault('c', 'u1', { name: 'C', encryption: enc, cloud_translate: true }, 1)).toMatchObject({ ai_access: 'off', cloud_translate: false, photo_ocr: false });
  });

  it('sets the cloud toggles as asked, and turns both off on encrypting', () => {
    expect(applyVaultChanges(vault(), { cloud_translate: false })).toMatchObject({ cloud_translate: false, photo_ocr: true });
    expect(applyVaultChanges(vault({ photo_ocr: false }), { photo_ocr: true }).photo_ocr).toBe(true);
    expect(applyVaultChanges(vault({ lock: 'pin', pin }), { encryption: enc })).toMatchObject({ cloud_translate: false, photo_ocr: false });
  });

  it('keeps both off after encryption is turned off, unless that change turns one on (D4)', () => {
    const encrypted = vault({ lock: 'pin', encryption: enc, cloud_translate: false, photo_ocr: false });
    expect(applyVaultChanges(encrypted, { encryption: null, pin })).toMatchObject({ cloud_translate: false, photo_ocr: false });
    expect(applyVaultChanges(encrypted, { encryption: null, pin, photo_ocr: true })).toMatchObject({ cloud_translate: false, photo_ocr: true });
    // A stored copy from before the toggles existed doesn't come back on either.
    const legacy = vault({ lock: 'pin', encryption: enc, cloud_translate: undefined, photo_ocr: undefined });
    expect(applyVaultChanges(legacy, { encryption: null, pin })).toMatchObject({ cloud_translate: false, photo_ocr: false });
  });

  it('ends a timed AI session on encrypting or making an open space private, not on dropping a PIN or other edits', () => {
    expect(applyVaultChanges(vault(session), { pin })).toMatchObject({ ai_temp_access: null, ai_access_until: null });
    expect(applyVaultChanges(vault({ lock: 'pin', pin, ...session }), { encryption: enc })).toMatchObject({ ai_temp_access: null, ai_access_until: null });
    expect(applyVaultChanges(vault({ lock: 'pin', pin, ...session }), { pin: null })).toMatchObject(session);
    expect(applyVaultChanges(vault(session), { name: 'Renamed', cloud_translate: false })).toMatchObject(session);
  });
});
