import { describe, expect, it } from 'vitest';
import {
  isFeedCardSensitive,
  isFeedSpace,
  isOneOnOne,
  isSavedMessages,
  normalizeSensitiveSources,
  parseVaultChatSettings,
  SPACE_LAYOUTS,
  toggleSensitiveSource,
} from './chatSettings';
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

describe('Feed Spaces', () => {
  it('recognizes dedicated Feed Spaces and preserves chat.feed when retentionDays is cleared', () => {
    expect(isFeedSpace({ chat: { feed: { enabled: true } } })).toBe(true);
    expect(isFeedSpace({ chat: { feed: { retentionDays: 14 } } })).toBe(true);
    expect(isFeedSpace({ chat: null })).toBe(false);
    // Telegram/WhatsApp chat spaces never become Feed Spaces even if feed settings somehow exist.
    expect(isFeedSpace({ chat: { telegram: { chat: '5' }, feed: { enabled: true } } })).toBe(false);

    // Clearing retentionDays=0 & calmMode=false while keeping enabled:true preserves `feed`.
    expect(parseVaultChatSettings({ feed: { enabled: true, retentionDays: 0, calmMode: false, mutedKeywords: [] } })).toEqual({
      feed: { enabled: true },
    });
    // defaultMode omits 'for-you' (the default) and persists 'latest'.
    expect(parseVaultChatSettings({ feed: { enabled: true, defaultMode: 'for-you' } })).toEqual({
      feed: { enabled: true },
    });
    expect(parseVaultChatSettings({ feed: { enabled: true, defaultMode: 'latest' } })).toEqual({
      feed: { enabled: true, defaultMode: 'latest' },
    });
    expect(parseVaultChatSettings({ feed: { enabled: true, defaultMode: 'calendar' } })).toBeUndefined();
    expect(parseVaultChatSettings({ feed: { enabled: 'yes' } })).toBeUndefined();
  });

  it('normalizes, validates, toggles, and matches sensitive board sources cleanly', () => {
    expect(normalizeSensitiveSources(['Dcard:Sex', 'dcard:sex', 'PTT:Sex', ''])).toEqual(['dcard:sex', 'ptt:sex']);
    expect(
      parseVaultChatSettings({ feed: { enabled: true, sensitiveSources: ['Dcard:Sex', 'dcard:sex', 'PTT:Gossiping'] } }),
    ).toEqual({
      feed: { enabled: true, sensitiveSources: ['dcard:sex', 'ptt:gossiping'] },
    });
    expect(parseVaultChatSettings({ feed: { enabled: true, sensitiveSources: [123] } })).toBeUndefined();

    const toggledOn = toggleSensitiveSource(undefined, 'Dcard:Sex');
    expect(toggledOn).toEqual(['dcard:sex']);
    expect(toggleSensitiveSource(toggledOn, 'dcard:sex')).toEqual([]);

    const settings = { enabled: true as const, sensitiveSources: ['dcard:sex', 'ptt:sex'] };
    expect(isFeedCardSensitive({ platform: 'dcard', dcardForum: 'sex' }, settings)).toBe(true);
    expect(isFeedCardSensitive({ platform: 'dcard', dcardForum: 'tech_job' }, settings)).toBe(false);
    expect(isFeedCardSensitive({ platform: 'ptt', pttBoard: 'Sex' }, settings)).toBe(true);
    expect(isFeedCardSensitive({ platform: 'ptt', pttBoard: 'Stock' }, settings)).toBe(false);

    // Bare platform keys (e.g. from a push bridge or multi-forum feed) match all boards on that platform.
    const barePlatformSettings = { enabled: true as const, sensitiveSources: ['dcard'] };
    expect(isFeedCardSensitive({ platform: 'dcard', dcardForum: 'sex' }, barePlatformSettings)).toBe(true);
    expect(isFeedCardSensitive({ platform: 'dcard', dcardForum: 'tech_job' }, barePlatformSettings)).toBe(true);
    expect(isFeedCardSensitive({ platform: 'ptt', pttBoard: 'Stock' }, barePlatformSettings)).toBe(false);

    // Unmarking a specific board while bare platform is marked sensitive expands bare 'dcard' to remaining siblings.
    expect(toggleSensitiveSource(['dcard'], 'dcard:tech_job', ['dcard:tech_job', 'dcard:stock', 'ptt:stock'])).toEqual([
      'dcard:stock',
    ]);
    expect(toggleSensitiveSource(['dcard'], 'dcard:tech_job', ['dcard:tech_job'])).toEqual([]);
  });

  it('validates and canonicalizes per-space feed summaryLang cleanly', () => {
    expect(parseVaultChatSettings({ feed: { enabled: true, summaryLang: 'zh-TW' } })).toEqual({
      feed: { enabled: true, summaryLang: 'zh-Hant' },
    });
    expect(parseVaultChatSettings({ feed: { enabled: true, summaryLang: 'zh-CN' } })).toEqual({
      feed: { enabled: true, summaryLang: 'zh-Hans' },
    });
    expect(parseVaultChatSettings({ feed: { enabled: true, summaryLang: 'en-US' } })).toEqual({
      feed: { enabled: true, summaryLang: 'en' },
    });
    expect(parseVaultChatSettings({ feed: { enabled: true, summaryLang: 'AUTO' } })).toEqual({
      feed: { enabled: true, summaryLang: 'auto' },
    });
    expect(parseVaultChatSettings({ feed: { enabled: true, summaryLang: '   ' } })).toEqual({
      feed: { enabled: true },
    });
    expect(parseVaultChatSettings({ feed: { enabled: true, summaryLang: 'invalid lang!!' } })).toBeUndefined();
    expect(parseVaultChatSettings({ feed: { enabled: true, summaryLang: 42 } })).toBeUndefined();
  });
});
