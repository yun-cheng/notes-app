import { describe, expect, it, vi } from 'vitest';
import { describeSettingsChange, type SettingsChange } from '../domain/settingsChanges';
import type { Vault } from '../domain/types';
import type { CardRepository } from '../storage/repository';
import type { SyncEngine } from '../sync/engine';
import { revertSettingsChange } from './revertSettings';

const change = (field: string, before: unknown, after: unknown): SettingsChange => ({
  id: 'c1',
  at: 1,
  scope: 'space',
  vault_id: 'v1',
  user_id: 'u1',
  actor_id: 'u1',
  via: null,
  field,
  before,
  after,
});

const vault: Vault = { id: 'v1', name: 'Space', owner_id: 'u1', lock: 'pin', ai_access: 'off', created_at: 1, pin: null, hidden: false, cloud_translate: false, photo_ocr: true };

describe('settings history for privacy levels', () => {
  it('takes a Cloud translation or Photo search & OCR change back', async () => {
    const updateVaultLocal = vi.fn(async () => vault);
    const sync = vi.fn(async () => undefined);
    const deps = { repo: { updateVaultLocal } as unknown as CardRepository, engine: { sync } as unknown as SyncEngine, vaults: [vault], accountId: 'u1' };
    await revertSettingsChange(change('cloud_translate', true, false), deps);
    await revertSettingsChange(change('photo_ocr', false, true), deps);
    expect(updateVaultLocal.mock.calls).toEqual([
      ['v1', { cloud_translate: true }],
      ['v1', { photo_ocr: false }],
    ]);
    expect(sync).toHaveBeenCalledTimes(2);
  });

  it('describes timed AI sessions opening and ending', () => {
    expect(describeSettingsChange(change('ai_session', null, { access: 'write', minutes: 15, until: 2 })).what).toBe('Opened temporary AI access (Read and write, 15 min)');
    expect(describeSettingsChange(change('ai_session', { access: 'read', until: 2 }, null)).what).toBe('Revoked temporary AI access');
    expect(describeSettingsChange(change('cloud_translate', true, false))).toEqual({ what: 'Cloud translation', from: 'On', to: 'Off' });
  });
});
