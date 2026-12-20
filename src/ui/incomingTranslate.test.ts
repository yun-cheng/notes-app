import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NoteCard, Vault } from '../domain/types';
import { Drafts } from '../state/drafts';
import { handleIncomingTelegramCard, resetIncomingNotifyState, type IncomingNotificationPayload } from './incomingTranslate';
import { saveSkipLangs, saveSpaceTranslate } from './spaceTranslate';
import type { Translation } from './translate';

function memoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
    removeItem: (k: string) => void map.delete(k),
  };
}

function makeDrafts() {
  return new Drafts(
    'acc1',
    { fetch: async () => ({ drafts: [], at: 0 }), send: async () => undefined },
    memoryStorage(),
  );
}

function makeVault(overrides: Partial<Vault> = {}): Vault {
  return {
    id: 'v-tg',
    owner_id: 'acc1',
    name: 'Tokyo Chat',
    lock: 'none',
    ai_access: 'off',
    pin: null,
    hidden: false,
    role: 'owner',
    members: 1,
    created_at: 1000,
    ...overrides,
  };
}

function makeCard(text: string, overrides: Partial<NoteCard> = {}): NoteCard {
  return {
    id: 'tg-1',
    vaultId: 'v-tg',
    type: 'note',
    title: '',
    content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] },
    tags: [],
    createdAt: 2000,
    updatedAt: 2000,
    deleted: false,
    seq: 0,
    author: { id: 'tg:42', name: 'Ken' },
    ...overrides,
  };
}

describe('handleIncomingTelegramCard', () => {
  beforeEach(() => {
    resetIncomingNotifyState();
  });

  it('directly translates on arrival and shows the translated message in the notification', async () => {
    const drafts = makeDrafts();
    saveSpaceTranslate(drafts, 'v-tg', { enabled: true, to: 'en', mode: 'bilingual', sendEnabled: false, sendTo: 'ja' });

    const translatedStore = new Map<string, Translation>();
    const translateBatch = vi.fn(async (entries: { cardId: string; pieces: string[] }[]) => {
      for (const e of entries) {
        translatedStore.set(e.cardId, {
          source: e.pieces.join('\n'),
          pieces: ['', 'Good morning everyone!'],
          from: 'ja',
          to: 'en',
          shown: true,
          saved: true,
          auto: true,
        });
      }
      return { kind: 'ok' as const, translated: entries.length, same: 0 };
    });

    const shown: IncomingNotificationPayload[] = [];
    await handleIncomingTelegramCard(makeCard('みなさんおはよう！'), makeVault(), {
      drafts,
      isEncrypted: () => false,
      notifyDefault: 'all',
      isSpaceFocused: () => false,
      canNotify: () => true,
      showNotification: (p) => void shown.push(p),
      translateBatch,
      getTranslation: (id) => translatedStore.get(id),
    });

    expect(translateBatch).toHaveBeenCalledTimes(1);
    expect(shown).toEqual([
      {
        title: 'Ken in Tokyo Chat',
        body: 'Good morning everyone!',
        tag: 'chat:v-tg',
        url: '/journal?vault=v-tg',
      },
    ]);
  });

  it('still directly translates when the space is focused, without firing a duplicate notification', async () => {
    const drafts = makeDrafts();
    saveSpaceTranslate(drafts, 'v-tg', { enabled: true, to: 'en', mode: 'bilingual', sendEnabled: false, sendTo: 'ja' });

    const translateBatch = vi.fn(async () => ({ kind: 'ok' as const, translated: 1, same: 0 }));
    const showNotification = vi.fn();

    await handleIncomingTelegramCard(makeCard('おはよう'), makeVault(), {
      drafts,
      isEncrypted: () => false,
      notifyDefault: 'all',
      isSpaceFocused: () => true,
      canNotify: () => true,
      showNotification,
      translateBatch,
    });

    expect(translateBatch).toHaveBeenCalledTimes(1);
    expect(showNotification).not.toHaveBeenCalled();
  });

  it('respects skipLangs, PIN-lock privacy, and vault mute settings', async () => {
    const drafts = makeDrafts();
    saveSpaceTranslate(drafts, 'v-tg', { enabled: true, to: 'en', mode: 'bilingual', sendEnabled: false, sendTo: 'ja' });
    saveSkipLangs(drafts, ['ja']);

    const translatedStore = new Map<string, Translation>([
      [
        'tg-1',
        { source: '\nおはよう', pieces: ['', 'Good morning'], from: 'ja', to: 'en', shown: true, saved: true, auto: true },
      ],
    ]);
    const translateBatch = vi.fn(async () => ({ kind: 'ok' as const, translated: 0, same: 1 }));
    const shown: IncomingNotificationPayload[] = [];

    // Skipped language keeps original text in notification.
    await handleIncomingTelegramCard(makeCard('おはよう'), makeVault(), {
      drafts,
      isEncrypted: () => false,
      notifyDefault: 'all',
      isSpaceFocused: () => false,
      canNotify: () => true,
      showNotification: (p) => void shown.push(p),
      translateBatch,
      getTranslation: (id) => translatedStore.get(id),
    });
    expect(translateBatch).toHaveBeenCalledWith(
      [{ cardId: 'tg-1', pieces: ['', 'おはよう'] }],
      expect.objectContaining({ skipLangs: ['ja'] }),
    );
    expect(shown[0]?.body).toBe('おはよう');

    // PIN-locked space never leaks message text (discreet by default -> neutral "New message").
    shown.length = 0;
    resetIncomingNotifyState();
    await handleIncomingTelegramCard(makeCard('おはよう'), makeVault({ lock: 'pin' }), {
      drafts,
      isEncrypted: () => false,
      notifyDefault: 'all',
      isSpaceFocused: () => false,
      canNotify: () => true,
      showNotification: (p) => void shown.push(p),
      translateBatch,
      getTranslation: (id) => translatedStore.get(id),
    });
    expect(shown[0]?.body).toBe('New message');

    // Muted space suppresses notification completely.
    shown.length = 0;
    resetIncomingNotifyState();
    await handleIncomingTelegramCard(makeCard('おはよう'), makeVault({ notify: { mode: 'off' } }), {
      drafts,
      isEncrypted: () => false,
      notifyDefault: 'all',
      isSpaceFocused: () => false,
      canNotify: () => true,
      showNotification: (p) => void shown.push(p),
      translateBatch,
    });
    expect(shown).toHaveLength(0);

    // Replies-only mode suppresses normal messages and delivers notifications for replies/mentions.
    shown.length = 0;
    resetIncomingNotifyState();
    await handleIncomingTelegramCard(makeCard('おはよう'), makeVault({ notify: { mode: 'replies' } }), {
      drafts,
      isEncrypted: () => false,
      notifyDefault: 'all',
      isReplyToMe: false,
      isSpaceFocused: () => false,
      canNotify: () => true,
      showNotification: (p) => void shown.push(p),
      translateBatch,
    });
    expect(shown).toHaveLength(0);

    await handleIncomingTelegramCard(makeCard('おはよう'), makeVault({ notify: { mode: 'replies' } }), {
      drafts,
      isEncrypted: () => false,
      notifyDefault: 'all',
      isReplyToMe: true,
      isSpaceFocused: () => false,
      canNotify: () => true,
      showNotification: (p) => void shown.push(p),
      translateBatch,
      getTranslation: (id) => translatedStore.get(id),
    });
    expect(shown).toHaveLength(1);

    // Locked hidden spaces stay completely silent (never notify or expose /vaults/hidden) AND never fire translateBatch.
    shown.length = 0;
    translateBatch.mockClear();
    resetIncomingNotifyState();
    await handleIncomingTelegramCard(makeCard('secret'), makeVault({ lock: 'pin', hidden: true }), {
      drafts,
      isEncrypted: () => false,
      isLocked: () => true,
      notifyDefault: 'all',
      isSpaceFocused: () => false,
      canNotify: () => true,
      showNotification: (p) => void shown.push(p),
      translateBatch,
    });
    expect(shown).toHaveLength(0);
    expect(translateBatch).not.toHaveBeenCalled();
  });

  it('never translates or leaks viewOnce messages, locked PIN spaces, or expired disappearing messages', async () => {
    const drafts = makeDrafts();
    saveSpaceTranslate(drafts, 'v-tg', { enabled: true, to: 'en', mode: 'bilingual', sendEnabled: false, sendTo: 'ja' });

    const translateBatch = vi.fn(async () => ({ kind: 'ok' as const, translated: 1, same: 0 }));
    const shown: IncomingNotificationPayload[] = [];

    // 1. View-once message skips translateBatch and redacts notification body.
    await handleIncomingTelegramCard(makeCard('Secret one-time code 9999', { viewOnce: true, media: 'photo' }), makeVault(), {
      drafts,
      isEncrypted: () => false,
      notifyDefault: 'all',
      isSpaceFocused: () => false,
      canNotify: () => true,
      showNotification: (p) => void shown.push(p),
      translateBatch,
    });
    expect(translateBatch).not.toHaveBeenCalled();
    expect(shown[0]?.body).toBe('View-once photo');

    // 2. Locked PIN space never triggers eager translateBatch while locked.
    shown.length = 0;
    resetIncomingNotifyState();
    await handleIncomingTelegramCard(makeCard('おはよう'), makeVault({ lock: 'pin' }), {
      drafts,
      isEncrypted: () => false,
      isLocked: () => true,
      notifyDefault: 'all',
      isSpaceFocused: () => false,
      canNotify: () => true,
      showNotification: (p) => void shown.push(p),
      translateBatch,
    });
    expect(translateBatch).not.toHaveBeenCalled();
    expect(shown[0]?.body).toBe('New message');

    // 3. Expired disappearing message is skipped completely.
    shown.length = 0;
    resetIncomingNotifyState();
    await handleIncomingTelegramCard(makeCard('Expired secret', { expiresAt: 500 }), makeVault(), {
      drafts,
      isEncrypted: () => false,
      notifyDefault: 'all',
      now: () => 1000,
      isSpaceFocused: () => false,
      canNotify: () => true,
      showNotification: (p) => void shown.push(p),
      translateBatch,
    });
    expect(translateBatch).not.toHaveBeenCalled();
    expect(shown).toHaveLength(0);
  });
});
