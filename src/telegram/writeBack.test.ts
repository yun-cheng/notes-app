import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Card } from '../domain/types';
import type { CardRepository } from '../storage/repository';
import { DELETING_KEY } from './deleting';
import { startWriteBack, type WriteBack } from './writeBack';

const ME = 'u-me';
const VAULT = 'v-chat';
const CHAT = '42';
const PEER = 42;
const SINCE = 1_000_000;
const old = Date.now() - 60_000;

const note = (id: string, words: string, extra: Partial<Card> = {}): Card =>
  ({
    id,
    vaultId: VAULT,
    type: 'note',
    title: '',
    tags: [],
    content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: words }] }] },
    createdAt: SINCE + 1,
    updatedAt: old,
    deleted: false,
    author: { id: ME, name: 'Me' },
    ...extra,
  }) as Card;

/** Cards, meta and a Telegram that answers as Telegram does, kept in memory. */
function setUp(cards: Card[]) {
  const byId = new Map(cards.map((c) => [c.id, c]));
  const meta = new Map<string, unknown>();
  let next = 100;
  const client = {
    sendText: vi.fn(async () => ({ id: ++next })),
    editMessage: vi.fn(async () => ({})),
    sendReaction: vi.fn(async () => null),
    deleteMessagesById: vi.fn(async () => undefined),
    getMessages: vi.fn(async () => [null]),
  };
  const repo = {
    getMeta: async (k: string) => meta.get(k),
    setMeta: async (k: string, v: unknown) => void meta.set(k, v),
    rewrite: async (id: string, change: (c: Card) => Partial<Card> | null) => {
      const c = byId.get(id);
      const patch = c && change(c);
      if (c && patch) byId.set(id, { ...c, ...patch } as Card);
      return byId.get(id);
    },
  } as unknown as CardRepository;
  const told: string[] = [];
  const w = startWriteBack(
    client as never,
    { repo, accountId: ME, cards: () => byId, onCards: () => () => undefined, tell: (t) => told.push(t) },
    async () => ({ [CHAT]: { peer: PEER, vault: VAULT, since: SINCE } }),
    async () => undefined,
  );
  running.push(w);
  return { byId, meta, client, told, w, pass: async () => (w.nudge(), w.settled()) };
}

const running: WriteBack[] = [];
afterEach(() => running.splice(0).forEach((w) => w.stop()));

describe('writing back to Telegram', () => {
  it('sends what was written since linking, as a reply to what it answers, and knows it once sent', async () => {
    const { byId, client, w, pass } = setUp([
      note('theirs', 'Lunch?', { author: { id: 'telegram:user7', name: 'Kim' }, telegram: { chat: CHAT, id: 9 } }),
      note('mine', 'Yes!', { replyTo: { id: 'theirs' } }),
      note('before', 'Written before linking', { createdAt: SINCE - 1 }),
      note('typing', 'Still typ', { updatedAt: Date.now() }),
    ]);
    await pass();
    expect(client.sendText).toHaveBeenCalledTimes(1);
    expect(client.sendText).toHaveBeenCalledWith(PEER, { text: 'Yes!', entities: [] }, expect.objectContaining({ replyTo: 9 }));
    expect(byId.get('mine')!.telegram).toEqual({ chat: CHAT, id: 101 });
    expect(w.sentCard(VAULT, CHAT, 101)).toBe('mine');
    // Sent once, however often it's looked at again.
    await pass();
    expect(client.sendText).toHaveBeenCalledTimes(1);
  });

  it('edits one’s own message once its words change, and sends a reaction, not someone else’s words', async () => {
    const { byId, client, pass } = setUp([note('mine', 'Hi', { telegram: { chat: CHAT, id: 5 } }), note('theirs', 'Yo', { author: { id: 'telegram:user7', name: 'Kim' }, telegram: { chat: CHAT, id: 6 } })]);
    await pass();
    expect(client.editMessage).not.toHaveBeenCalled();
    byId.set('mine', { ...byId.get('mine')!, content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Hi there' }] }] } } as Card);
    byId.set('theirs', { ...byId.get('theirs')!, reactions: { '👍': [ME] } } as Card);
    await pass();
    expect(client.editMessage).toHaveBeenCalledWith({ chatId: PEER, message: 5, text: { text: 'Hi there', entities: [] } });
    expect(client.sendReaction).toHaveBeenCalledWith({ chatId: PEER, message: 6, emoji: ['👍'] });
  });

  it('holds a photo back, saying so once — including rich notes, nested blocks, and todos', async () => {
    const { client, told, pass } = setUp([
      note('pic', '', { media: 'photo', content: { type: 'doc', content: [{ type: 'photo', attrs: { id: 'p1' } }] } } as Partial<Card>),
      note('rich', '', {
        title: 'Trip',
        content: {
          type: 'doc',
          content: [
            { type: 'paragraph', content: [{ type: 'text', text: 'See photo' }] },
            { type: 'blockquote', content: [{ type: 'photo', attrs: { id: 'p2' } }] },
          ],
        },
      }),
      {
        ...note('todo-pic', ''),
        type: 'todo',
        title: 'Check receipt',
        status: 'open',
        content: { type: 'doc', content: [{ type: 'photo', attrs: { id: 'p3' } }] },
      } as Card,
    ]);
    await pass();
    await pass();
    expect(client.sendText).not.toHaveBeenCalled();
    expect(told).toHaveLength(3);
  });

  it('preserves a concurrent Delete for everyone queued while another deletion is in flight', async () => {
    const { meta, client, pass } = setUp([
      note('gone1', 'First', { telegram: { chat: CHAT, id: 7 }, deleted: true }),
      note('gone2', 'Second', { telegram: { chat: CHAT, id: 8 }, deleted: true }),
    ]);
    const t1 = Date.now() - 10_000;
    const t2 = Date.now();
    meta.set(DELETING_KEY, { gone1: t1 });
    client.deleteMessagesById.mockImplementationOnce(async () => {
      meta.set(DELETING_KEY, { ...(meta.get(DELETING_KEY) as Record<string, number>), gone2: t2 });
    });
    await pass();
    expect(meta.get(DELETING_KEY)).toEqual({ gone2: t2 });
  });

  it('deletes for everyone only once Undo’s moment has passed, and not if it was brought back', async () => {
    const { byId, meta, client, pass } = setUp([
      note('gone', 'Oops', { telegram: { chat: CHAT, id: 7 }, deleted: true }),
      note('back', 'Kept', { telegram: { chat: CHAT, id: 8 } }),
      note('now', 'Just now', { telegram: { chat: CHAT, id: 9 }, deleted: true }),
    ]);
    meta.set(DELETING_KEY, { gone: Date.now() - 10_000, back: Date.now() - 10_000, now: Date.now() });
    await pass();
    expect(client.deleteMessagesById).toHaveBeenCalledTimes(1);
    expect(client.deleteMessagesById).toHaveBeenCalledWith(PEER, [7], { revoke: true });
    expect(meta.get(DELETING_KEY)).toEqual({ now: expect.any(Number) });
    expect(byId.get('back')!.deleted).toBe(false);
  });
});
