import { describe, expect, it } from 'vitest';
import { isSavedMessages, parseVaultChatSettings, SPACE_LAYOUTS } from './chatSettings';
import { describeSettingsChange, REVERTIBLE, type SettingsChange } from './settingsChanges';

describe('parseVaultChatSettings defaultLayout', () => {
  it('accepts every valid space layout and omits list (the default)', () => {
    for (const layout of SPACE_LAYOUTS) {
      const parsed = parseVaultChatSettings({ defaultLayout: layout });
      if (layout === 'list') expect(parsed).toBeNull();
      else expect(parsed).toEqual({ defaultLayout: layout });
    }
    expect(parseVaultChatSettings({ defaultLayout: null })).toBeNull();
  });

  it('rejects unknown or non-string layouts', () => {
    expect(parseVaultChatSettings({ defaultLayout: 'gallery' })).toBeUndefined();
    expect(parseVaultChatSettings({ defaultLayout: 42 })).toBeUndefined();
  });

  it('describes defaultLayout changes in settings history and marks them revertible', () => {
    expect(REVERTIBLE.has('defaultLayout')).toBe(true);
    const change: SettingsChange = {
      id: 'c1',
      at: 1,
      scope: 'space',
      vault_id: 'v1',
      user_id: 'u1',
      actor_id: 'u1',
      via: null,
      field: 'defaultLayout',
      before: null,
      after: 'photos',
    };
    expect(describeSettingsChange(change)).toEqual({ what: 'Default layout', from: 'List', to: 'Photos' });
  });
});

describe('Saved Messages', () => {
  it('is marked so, or is the chat whose ID is one’s own, and the mark is kept', () => {
    expect(isSavedMessages({ chat: { telegram: { chat: '777', me: 'user777' } } })).toBe(true);
    expect(isSavedMessages({ chat: { telegram: { chat: '555', me: 'user777', saved: true } } })).toBe(true);
    expect(isSavedMessages({ chat: { telegram: { chat: '555', me: 'user777' } } })).toBe(false);
    expect(parseVaultChatSettings({ telegram: { chat: '555', me: 'user777', saved: true } })?.telegram).toEqual({ chat: '555', me: 'user777', saved: true });
    expect(parseVaultChatSettings({ telegram: { chat: '555', saved: 'yes' } })).toBeUndefined();
  });
});
