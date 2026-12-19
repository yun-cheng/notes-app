import { describe, expect, it, vi } from 'vitest';
import type { CardRepository } from '../storage/repository';
import { LINKED_KEY } from './deleting';
import { askLink, linksChanged, onLinkAsked, onLinksChanged, unlinkHere, type LinkAnswer } from './spaceLink';
import { matchDeleteTargetPeer } from './telegramLive';

const fakeRepo = (meta: Record<string, unknown>) => ({ getMeta: async (k: string) => meta[k], setMeta: async (k: string, v: unknown) => void (meta[k] = v) }) as unknown as CardRepository;

describe('a space’s link to its Telegram chat', () => {
  it('unlinks one chat on this device, leaving the others', async () => {
    const meta: Record<string, unknown> = { [LINKED_KEY]: { '1': { vault: 'a' }, '2': { vault: 'b' } } };
    await unlinkHere(fakeRepo(meta), '1');
    expect(meta[LINKED_KEY]).toEqual({ '2': { vault: 'b' } });
    await unlinkHere(fakeRepo(meta), '9');
    expect(meta[LINKED_KEY]).toEqual({ '2': { vault: 'b' } });
  });

  it('asks the tab keeping the chats up to date, which says it heard and how it went', async () => {
    const heard: unknown[] = [];
    const stop = onLinkAsked('acc', async (ask) => {
      heard.push(ask);
      return { type: 'linked', chat: ask.chat, saved: 3 };
    });
    const answers: LinkAnswer[] = [];
    const listen = new BroadcastChannel('telegram:links:acc');
    const done = new Promise<void>((resolve) => {
      listen.onmessage = (e: MessageEvent<LinkAnswer>) => {
        if (e.data.type === 'working' || e.data.type === 'linked') answers.push(e.data);
        if (e.data.type === 'linked') resolve();
      };
    });
    askLink('acc', { type: 'link', chat: '42', mode: 'scroll' });
    await done;
    stop();
    listen.close();
    expect(heard).toEqual([{ type: 'link', chat: '42', mode: 'scroll' }]);
    expect(answers).toEqual([
      { type: 'working', chat: '42' },
      { type: 'linked', chat: '42', saved: 3 },
    ]);
  });

  it('delivers same-tab linksChanged only once and normalizes mtcute channelId for supergroup deletions', async () => {
    const spy = vi.fn();
    const unsub = onLinksChanged(spy);
    linksChanged();
    await new Promise((r) => setTimeout(r, 20));
    unsub();
    expect(spy).toHaveBeenCalledTimes(1);

    // mtcute DeleteMessageUpdate.channelId is already marked negative (-1e12 - bareId); positive bare IDs still normalize.
    expect(matchDeleteTargetPeer(-1_001_234_567_890)).toBe(-1_001_234_567_890);
    expect(matchDeleteTargetPeer(1_234_567_890)).toBe(-1_001_234_567_890);
    expect(matchDeleteTargetPeer(null)).toBeNull();
    expect(matchDeleteTargetPeer(undefined)).toBeNull();
  });
});
