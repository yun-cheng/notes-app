import { describe, expect, it } from 'vitest';
import { isOneOnOne, isSavedMessages, parseVaultChatSettings, SPACE_LAYOUTS } from './chatSettings';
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

describe('a chat with one other person', () => {
  it('is a Telegram chat with a person, as Telegram says, else one where at most one other has written; or a space of two', () => {
    const tg = (personal?: boolean) => ({ chat: { telegram: { chat: '5', ...(personal !== undefined ? { personal } : {}) } } });
    expect(isOneOnOne(tg(true), 0)).toBe(true);
    expect(isOneOnOne(tg(false), 1)).toBe(false);
    expect(isOneOnOne(tg(), 1)).toBe(true);
    expect(isOneOnOne(tg(), 2)).toBe(false);
    expect(isOneOnOne({ members: 2 }, 1)).toBe(true);
    expect(isOneOnOne({ members: 3 }, 1)).toBe(false);
    // Not a chat at all, and Saved Messages, which is one's own alone.
    expect(isOneOnOne({ members: 1 }, 0)).toBe(false);
    expect(isOneOnOne({ chat: { telegram: { chat: '7', me: 'user7' } } }, 0)).toBe(false);
    expect(parseVaultChatSettings({ telegram: { chat: '5', personal: false } })?.telegram).toEqual({ chat: '5', personal: false });
    expect(parseVaultChatSettings({ telegram: { chat: '5', personal: 'no' } })).toBeUndefined();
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
