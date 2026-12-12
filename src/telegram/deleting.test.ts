import { describe, expect, it, vi } from 'vitest';
import type { CardRepository } from '../storage/repository';
import {
  askToDeleteInTelegram,
  cancelDeleteInTelegram,
  canDeleteInTelegram,
  DELETING_KEY,
  LINKED_KEY,
  onTelegramDeleteAsked,
} from './deleting';

function fakeRepo(initial: Record<string, unknown> = {}) {
  const meta = new Map<string, unknown>(Object.entries(initial));
  return {
    meta,
    repo: {
      getMeta: async (k: string) => meta.get(k),
      setMeta: async (k: string, v: unknown) => {
        meta.set(k, v);
      },
    } as unknown as CardRepository,
  };
}

describe('telegram deleting helpers', () => {
  it('allows deleting own messages in any Telegram chat and any message in 1-on-1 chats, but not others’ group messages', () => {
    const personal = { chat: { telegram: { chat: 'c1', personal: true } } };
    const group = { chat: { telegram: { chat: 'c2', personal: false } } };
    const saved = { chat: { telegram: { chat: 'c3', saved: true as const } } };

    expect(canDeleteInTelegram({ telegram: { chat: 'c1', id: 1 }, author: { id: 'me', name: 'Me' } }, personal, 'me')).toBe(true);
    expect(canDeleteInTelegram({ telegram: { chat: 'c1', id: 2 }, author: { id: 'other', name: 'Alice' } }, personal, 'me')).toBe(true);
    expect(canDeleteInTelegram({ telegram: { chat: 'c2', id: 3 }, author: { id: 'me', name: 'Me' } }, group, 'me')).toBe(true);
    expect(canDeleteInTelegram({ telegram: { chat: 'c2', id: 4 }, author: { id: 'other', name: 'Bob' } }, group, 'me')).toBe(false);
    expect(canDeleteInTelegram({ telegram: { chat: 'c3', id: 5 }, author: { id: 'me', name: 'Me' } }, saved, 'me')).toBe(true);
    expect(canDeleteInTelegram({ telegram: { chat: 'c1', id: 6 }, author: { id: 'me', name: 'Me' }, service: true }, personal, 'me')).toBe(false);
    expect(canDeleteInTelegram({ telegram: null, author: { id: 'me', name: 'Me' } }, personal, 'me')).toBe(false);
  });

  it('queues only linked chats, notifies listeners immediately, and supports cancellation', async () => {
    const { repo, meta } = fakeRepo({ [LINKED_KEY]: { c1: { peer: 1, vault: 'v1' } } });
    const listener = vi.fn();
    const off = onTelegramDeleteAsked(listener);
    try {
      const queued = await askToDeleteInTelegram(repo, [
        { id: 'card-1', chatId: 'c1' },
        { id: 'card-2', chatId: 'unlinked' },
      ]);
      expect(queued).toEqual(['card-1']);
      expect(listener).toHaveBeenCalledTimes(1);
      expect(Object.keys((meta.get(DELETING_KEY) as Record<string, number>) ?? {})).toEqual(['card-1']);

      await cancelDeleteInTelegram(repo, ['card-1']);
      expect(meta.get(DELETING_KEY)).toEqual({});
    } finally {
      off();
    }
  });
});
