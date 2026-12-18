import { describe, expect, it, vi } from 'vitest';

vi.mock('virtual:pwa-register', () => ({
  registerSW: () => () => Promise.resolve(),
}));

import { countAiOpenSpaces, isSettingsGroupAvailable } from './SettingsPage';

describe('isSettingsGroupAvailable', () => {
  it('gates /settings/ai behind ai_mcp while keeping other groups available', () => {
    expect(isSettingsGroupAvailable('ai', true)).toBe(true);
    expect(isSettingsGroupAvailable('ai', false)).toBe(false);
    expect(isSettingsGroupAvailable('privacy', false)).toBe(true);
    expect(isSettingsGroupAvailable('account', false)).toBe(true);
    expect(isSettingsGroupAvailable('unknown', true)).toBe(false);
    expect(isSettingsGroupAvailable('__proto__', true)).toBe(false);
  });
});

describe('countAiOpenSpaces', () => {
  const base = { role: 'owner' as const, encryption: null, lock: 'none' as const, hidden: false, ai_access: 'write' as const };

  it('counts owned, unencrypted, unlocked spaces with AI access enabled', () => {
    const vaults = [
      { ...base, id: 'v-open-write', ai_access: 'write' as const },
      { ...base, id: 'v-open-read', role: undefined, ai_access: 'read' as const },
      { ...base, id: 'v-off', ai_access: 'off' as const },
      { ...base, id: 'v-editor', role: 'editor' as const },
      { ...base, id: 'v-viewer', role: 'viewer' as const },
      { ...base, id: 'v-admin', role: 'admin' as const },
      { ...base, id: 'v-e2ee', encryption: { v: 1 } as never },
    ];
    expect(countAiOpenSpaces(vaults, new Set())).toBe(2);
  });

  it('excludes locked Screen-Locked and locked hidden spaces until unlocked', () => {
    const vaults = [
      { ...base, id: 'v-pin', lock: 'pin' as const, hidden: false, ai_access: 'write' as const },
      { ...base, id: 'v-hidden', lock: 'pin' as const, hidden: true, ai_access: 'read' as const },
      { ...base, id: 'v-hidden-off', lock: 'pin' as const, hidden: true, ai_access: 'off' as const },
    ];

    expect(countAiOpenSpaces(vaults, new Set(['v-pin', 'v-hidden', 'v-hidden-off']))).toBe(0);
    expect(countAiOpenSpaces(vaults, new Set(['v-hidden']))).toBe(1);
    expect(countAiOpenSpaces(vaults, new Set())).toBe(2);
  });
});
