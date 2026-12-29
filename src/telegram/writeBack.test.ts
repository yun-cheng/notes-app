import { afterEach, describe, expect, it, vi } from 'vitest';
import { STICKER_ANIMATION_MIME } from '../domain/content';
import type { Card } from '../domain/types';
import type { CardRepository } from '../storage/repository';
import { DELETING_KEY } from './deleting';
import { floodWaitMs, isAuthRevoked, KNOWN_KEY, startWriteBack, UNSENT_KEY, type WriteBack, type WriteDeps } from './writeBack';

const ME = 'u-me';
const VAULT = 'v-chat';
const CHAT = '42';
const PEER = 42;
const SINCE = Date.now() - 3_600_000;
const old = Date.now() - 60_000;

const note = (id: string, words: string, extra: Partial<Card> = {}): Card =>
  ({
    id,
    vaultId: VAULT,
    type: 'note',
    title: '',
    tags: [],
    content: words ? { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: words }] }] } : { type: 'doc', content: [{ type: 'paragraph' }] },
    createdAt: SINCE + 1,
    updatedAt: old,
    deleted: false,
    author: { id: ME, name: 'Me' },
    ...extra,
  }) as Card;

/** Cards, meta, media blobs, and a Telegram that answers as Telegram does, kept in memory. */
function setUp(cards: Card[], blobs: Record<string, Blob> = {}, extraDeps: Partial<WriteDeps> = {}, since = SINCE) {
  const byId = new Map(cards.map((c) => [c.id, c]));
  const meta = new Map<string, unknown>();
  const mediaBlobs = new Map(Object.entries(blobs));
  let next = 100;
  const client = {
    sendText: vi.fn(async (_peer: unknown, _text: unknown, _opts?: unknown) => ({ id: ++next })),
    sendMedia: vi.fn(async (_peer: unknown, _media: unknown, _opts?: unknown) => ({ id: ++next })),
    sendMediaGroup: vi.fn(async (_peer: unknown, medias: unknown[], _opts?: unknown) => medias.map(() => ({ id: ++next }))),
    editMessage: vi.fn(async () => ({})),
    sendReaction: vi.fn(async () => null),
    deleteMessagesById: vi.fn(async () => undefined),
    getMessages: vi.fn(async () => [null]),
  };
  const repo = {
    getMeta: async (k: string) => meta.get(k),
    setMeta: async (k: string, v: unknown) => void meta.set(k, v),
    isKept: async (id: string) => {
      const c = byId.get(id);
      return !!c && !c.deleted;
    },
    action: () => 'act',
    setDeleted: async (id: string, deleted: boolean) => {
      const c = byId.get(id);
      if (c) byId.set(id, { ...c, deleted } as Card);
    },
    rewrite: async (id: string, change: (c: Card) => Partial<Card> | null) => {
      const c = byId.get(id);
      const patch = c && change(c);
      if (c && patch) byId.set(id, { ...c, ...patch } as Card);
      return byId.get(id);
    },
  } as unknown as CardRepository;
  const photos = {
    blob: vi.fn(async (id: string) => mediaBlobs.get(id) ?? null),
  };
  const told: string[] = [];
  const w = startWriteBack(
    client as never,
    { repo, photos, accountId: ME, cards: () => byId, onCards: () => () => undefined, tell: (t) => told.push(t), ...extraDeps },
    async () => ({ [CHAT]: { peer: PEER, vault: VAULT, since } }),
    async () => undefined,
  );
  running.push(w);
  return { byId, meta, mediaBlobs, photos, client, told, w, pass: async () => (w.nudge(), w.settled()) };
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

  it('never sends a conflict copy, nor one renamed since, nor an entry with no author', async () => {
    const photo = (id: string) => ({ type: 'doc', content: [{ type: 'photo', attrs: { id } }] });
    const { byId, client, pass } = setUp(
      [
        note('copy', 'Lunch?', { title: 'Untitled (conflict copy)' }),
        note('album-1', '', { title: 'Photo (conflict copy)', content: photo('p1'), batch: 'b' } as Partial<Card>),
        note('album-2', '', { title: 'Photo (conflict copy)', content: photo('p2'), batch: 'b' } as Partial<Card>),
        note('whose', 'Written by someone', { author: undefined }),
      ],
      { p1: new Blob(['1'], { type: 'image/jpeg' }), p2: new Blob(['2'], { type: 'image/jpeg' }) },
    );
    await pass();
    byId.set('copy', { ...byId.get('copy')!, title: '' } as Card);
    await pass();
    expect(client.sendText).not.toHaveBeenCalled();
    expect(client.sendMedia).not.toHaveBeenCalled();
    expect(client.sendMediaGroup).not.toHaveBeenCalled();
    expect(byId.get('copy')!.telegram).toBeUndefined();
  });

  it('keeps back entries over a day old, whatever made them look new, and says so once', async () => {
    const old = Date.now() - 25 * 3_600_000;
    const { client, told, pass } = setUp([note('a', 'Old', { createdAt: old }), note('b', 'Older', { createdAt: old - 1 }), note('blank', '', { createdAt: old }), note('c', 'New')], {}, {}, old - 10);
    await pass();
    await pass();
    expect(client.sendText).toHaveBeenCalledTimes(1);
    expect(client.sendText).toHaveBeenCalledWith(PEER, { text: 'New', entities: [] }, expect.anything());
    expect(told).toEqual(['2 entries written over a day ago weren’t sent to Telegram.']);
  });

  it('holds back a flood of waiting entries, and says so once', async () => {
    const at = Date.now() - 20 * 60_000;
    const { client, told, pass } = setUp([...Array.from({ length: 31 }, (_, i) => note(`w${i}`, `Waiting ${i}`, { createdAt: at })), note('new', 'New', { createdAt: Date.now() - 5_000 })]);
    await pass();
    await pass();
    expect(client.sendText).toHaveBeenCalledTimes(1);
    expect(client.sendText).toHaveBeenCalledWith(PEER, { text: 'New', entities: [] }, expect.anything());
    expect(told).toEqual(['31 entries were waiting to go to Telegram at once, so they weren’t sent.']);
  });

  it('writes nothing while the owner has it switched off, and catches up once it’s on', async () => {
    let on = false;
    const { client, pass } = setUp([note('a', 'Hello')], {}, { allowed: async () => on });
    await pass();
    expect(client.sendText).not.toHaveBeenCalled();
    on = true;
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

  it('sends photos (preferring edited copies), videos, voice messages, audio, documents, and location entries', async () => {
    const jpg = new Blob([new Uint8Array([1, 2, 3])], { type: 'image/jpeg' });
    const mp4 = new Blob([new Uint8Array([4, 5, 6])], { type: 'video/mp4' });
    const poster = new Blob([new Uint8Array([7, 8])], { type: 'image/jpeg' });
    const ogg = new Blob([new Uint8Array([9, 10])], { type: 'audio/ogg' });
    const webm = new Blob([new Uint8Array([11, 12])], { type: 'audio/webm' });
    const pdf = new Blob([new Uint8Array([13, 14])], { type: 'application/pdf' });

    const { byId, client, pass } = setUp(
      [
        note('pic', '', {
          media: 'photo',
          content: {
            type: 'doc',
            content: [
              { type: 'photo', attrs: { id: 'p1', edited: 'p1-ed' } },
              { type: 'paragraph', content: [{ type: 'text', text: 'Sunset' }] },
            ],
          },
        } as Partial<Card>),
        note('vid', '', {
          media: 'video',
          content: {
            type: 'doc',
            content: [{ type: 'file', attrs: { id: 'v1', name: 'clip.mp4', mime: 'video/mp4', size: 3, poster: 'v1-poster', width: 1280, height: 720, duration: 14.4 } }],
          },
        } as Partial<Card>),
        note('voice', '', {
          media: 'audio',
          content: {
            type: 'doc',
            content: [{ type: 'file', attrs: { id: 'a1', name: 'Voice.ogg', mime: 'audio/ogg', size: 2, duration: 5.2, peaks: [0, 50, 100] } }],
          },
        } as Partial<Card>),
        note('aud', '', {
          media: 'audio',
          content: {
            type: 'doc',
            content: [{ type: 'file', attrs: { id: 'a2', name: 'Voice.webm', mime: 'audio/webm', size: 2, duration: 4 } }],
          },
        } as Partial<Card>),
        note('doc', '', {
          media: 'file',
          content: {
            type: 'doc',
            content: [{ type: 'file', attrs: { id: 'f1', name: 'plan.pdf', mime: 'application/pdf', size: 2 } }],
          },
        } as Partial<Card>),
        note('geo', '', { location: { lat: 35.6762, lng: 139.6503, label: 'Tokyo' } }),
      ],
      { 'p1-ed': jpg, v1: mp4, 'v1-poster': poster, a1: ogg, a2: webm, f1: pdf },
    );

    await pass();
    expect(client.sendMedia).toHaveBeenCalledTimes(6);
    expect(client.sendMedia).toHaveBeenNthCalledWith(
      1,
      PEER,
      expect.objectContaining({ type: 'photo', file: jpg, caption: { text: 'Sunset', entities: [] } }),
      expect.any(Object),
    );
    expect(client.sendMedia).toHaveBeenNthCalledWith(
      2,
      PEER,
      expect.objectContaining({ type: 'video', file: mp4, thumb: poster, width: 1280, height: 720, duration: 14, supportsStreaming: true }),
      expect.any(Object),
    );
    expect(client.sendMedia).toHaveBeenNthCalledWith(
      3,
      PEER,
      expect.objectContaining({ type: 'voice', file: ogg, duration: 5, waveform: [0, 16, 31] }),
      expect.any(Object),
    );
    expect(client.sendMedia).toHaveBeenNthCalledWith(
      4,
      PEER,
      expect.objectContaining({ type: 'audio', file: webm, duration: 4 }),
      expect.any(Object),
    );
    expect(client.sendMedia).toHaveBeenNthCalledWith(
      5,
      PEER,
      expect.objectContaining({ type: 'document', file: pdf, fileName: 'plan.pdf', fileMime: 'application/pdf' }),
      expect.any(Object),
    );
    expect(client.sendMedia).toHaveBeenNthCalledWith(
      6,
      PEER,
      { type: 'geo', latitude: 35.6762, longitude: 139.6503 },
      expect.any(Object),
    );
    expect(byId.get('pic')!.telegram?.id).toBe(101);

    // Clearing the caption on a sent media card edits the Telegram caption to empty string.
    byId.set('pic', { ...byId.get('pic')!, content: { type: 'doc', content: [{ type: 'photo', attrs: { id: 'p1', edited: 'p1-ed' } }] } } as Card);
    await pass();
    expect(client.editMessage).toHaveBeenCalledWith({ chatId: PEER, message: 101, text: { text: '', entities: [] } });
  });

  it('sends multi-photo batches as a Telegram media group in order, and splits mixed inline attachments', async () => {
    const b1 = new Blob([new Uint8Array([1])], { type: 'image/jpeg' });
    const b2 = new Blob([new Uint8Array([2])], { type: 'image/jpeg' });
    const pdf = new Blob([new Uint8Array([3])], { type: 'application/pdf' });

    const { byId, client, w, pass } = setUp(
      [
        note('theirs', 'Show me', { author: { id: 'telegram:user7', name: 'Kim' }, telegram: { chat: CHAT, id: 9 } }),
        note('alb-2', '', {
          media: 'photo',
          batch: 'trip-1',
          createdAt: SINCE + 20,
          content: { type: 'doc', content: [{ type: 'photo', attrs: { id: 'p2' } }] },
        } as Partial<Card>),
        note('alb-1', '', {
          media: 'photo',
          batch: 'trip-1',
          createdAt: SINCE + 10,
          replyTo: { id: 'theirs' },
          content: {
            type: 'doc',
            content: [
              { type: 'photo', attrs: { id: 'p1' } },
              { type: 'paragraph', content: [{ type: 'text', text: 'Two shots' }] },
            ],
          },
        } as Partial<Card>),
        note('mixed', '', {
          content: {
            type: 'doc',
            content: [
              { type: 'photo', attrs: { id: 'p1' } },
              { type: 'file', attrs: { id: 'f1', name: 'notes.pdf', mime: 'application/pdf', size: 1 } },
              { type: 'paragraph', content: [{ type: 'text', text: 'Attached' }] },
            ],
          },
        }),
      ],
      { p1: b1, p2: b2, f1: pdf },
    );

    await pass();
    expect(client.sendMediaGroup).toHaveBeenCalledTimes(1);
    expect(client.sendMediaGroup).toHaveBeenCalledWith(
      PEER,
      [
        expect.objectContaining({ type: 'photo', file: b1, caption: { text: 'Two shots', entities: [] } }),
        expect.objectContaining({ type: 'photo', file: b2 }),
      ],
      { replyTo: 9 },
    );
    expect(byId.get('alb-1')!.telegram).toEqual({ chat: CHAT, id: 101 });
    expect(byId.get('alb-2')!.telegram).toEqual({ chat: CHAT, id: 102 });
    expect(w.sentCard(VAULT, CHAT, 101)).toBe('alb-1');
    expect(w.sentCard(VAULT, CHAT, 102)).toBe('alb-2');

    // Mixed card sent photo + document sequentially; both IDs map back to 'mixed'.
    expect(client.sendMedia).toHaveBeenCalledTimes(2);
    expect(byId.get('mixed')!.telegram).toEqual({ chat: CHAT, id: 103 });
    expect(w.sentCard(VAULT, CHAT, 103)).toBe('mixed');
    expect(w.sentCard(VAULT, CHAT, 104)).toBe('mixed');
  });

  it('sends stickers immediately (native Telegram file ID, animated .tgs, and static WebP) and splits overlong captions', async () => {
    const tgs = new Blob([new Uint8Array([0x1f, 0x8b])], { type: STICKER_ANIMATION_MIME });
    const webp = new Blob([new Uint8Array([1, 2])], { type: 'image/webp' });
    const jpg = new Blob([new Uint8Array([3, 4])], { type: 'image/jpeg' });
    const longCaption = 'a'.repeat(1100);

    const { client, pass } = setUp(
      [
        note('st-tg', '', {
          media: 'photo',
          updatedAt: Date.now(), // Sent immediately without waiting SETTLE_NEW!
          content: { type: 'doc', content: [{ type: 'photo', attrs: { id: 's1', look: 'sticker', tgFileId: 'CAACAgIAAxkBAAI' } }] },
        } as Partial<Card>),
        note('st-tgs', '', {
          media: 'photo',
          updatedAt: Date.now(),
          content: {
            type: 'doc',
            content: [{ type: 'photo', attrs: { id: 's2', look: 'sticker', motion: { id: 's2-motion', mime: STICKER_ANIMATION_MIME, size: 2 } } }],
          },
        } as Partial<Card>),
        note('st-webp', '', {
          media: 'photo',
          updatedAt: Date.now(),
          content: { type: 'doc', content: [{ type: 'photo', attrs: { id: 's3', look: 'sticker', emoji: '🎉' } }] },
        } as Partial<Card>),
        note('long-pic', '', {
          content: {
            type: 'doc',
            content: [
              { type: 'photo', attrs: { id: 'p-long' } },
              { type: 'paragraph', content: [{ type: 'text', text: longCaption }] },
            ],
          },
        }),
      ],
      { 's2-motion': tgs, s3: webp, 'p-long': jpg },
    );

    await pass();
    expect(client.sendMedia).toHaveBeenCalledWith(PEER, { type: 'sticker', file: 'CAACAgIAAxkBAAI' }, expect.any(Object));
    expect(client.sendMedia).toHaveBeenCalledWith(
      PEER,
      expect.objectContaining({ type: 'sticker', file: tgs, isAnimated: true, fileMime: STICKER_ANIMATION_MIME }),
      expect.any(Object),
    );
    expect(client.sendMedia).toHaveBeenCalledWith(
      PEER,
      expect.objectContaining({ type: 'sticker', file: webp, alt: '🎉' }),
      expect.any(Object),
    );
    // Overlong caption sent as media without caption + follow-up text reply.
    expect(client.sendMedia).toHaveBeenCalledWith(
      PEER,
      expect.objectContaining({ type: 'photo', file: jpg }),
      expect.any(Object),
    );
    const photoCall = client.sendMedia.mock.calls.find((c) => (c[1] as { type?: string }).type === 'photo')!;
    expect((photoCall[1] as { caption?: unknown }).caption).toBeUndefined();
    expect(client.sendText).toHaveBeenCalledWith(PEER, { text: longCaption, entities: [] }, expect.objectContaining({ replyTo: 104 }));
  });

  it('retries later when an attachment blob is not available yet, and reports Telegram media refusals once', async () => {
    const { byId, client, told, pass } = setUp([
      note('waiting-pic', '', { media: 'photo', content: { type: 'doc', content: [{ type: 'photo', attrs: { id: 'not-here-yet' } }] } } as Partial<Card>),
      note('denied-pic', '', { media: 'photo', content: { type: 'doc', content: [{ type: 'photo', attrs: { id: 'denied' } }] } } as Partial<Card>),
    ], { denied: new Blob([new Uint8Array([1])], { type: 'image/jpeg' }) });

    client.sendMedia.mockRejectedValueOnce({ text: 'CHAT_SEND_PHOTOS_FORBIDDEN' });
    await pass();
    await pass();
    // Waiting photo isn't sent and doesn't spam a refusal toast.
    expect(byId.get('waiting-pic')!.telegram).toBeUndefined();
    // Denied photo tells the user once in plain English.
    expect(told).toEqual(['Not sent to Telegram. Telegram doesn’t let you send that kind of media in this chat.']);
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

  it('batches multiple ready deletions in the same chat into a single Telegram RPC', async () => {
    const { meta, client, pass } = setUp([
      note('d1', 'One', { telegram: { chat: CHAT, id: 21 }, deleted: true }),
      note('d2', 'Two', { telegram: { chat: CHAT, id: 22 }, deleted: true, author: { id: 'user999', name: 'Alice' } }),
    ]);
    const past = Date.now() - 10_000;
    meta.set(DELETING_KEY, { d1: past, d2: past });
    await pass();
    expect(client.deleteMessagesById).toHaveBeenCalledTimes(1);
    expect(client.deleteMessagesById).toHaveBeenCalledWith(PEER, [21, 22], { revoke: true });
    expect(meta.get(DELETING_KEY)).toEqual({});
  });

  it('claims an unsent local entry when its outgoing Telegram echo arrives first and removes raced duplicate echo cards', async () => {
    const { telegramCardId } = await import('../domain/telegramImport');
    const createdAt = Date.now() - 10_000;
    const { byId, w } = setUp([note('local-1', 'Translated hello', { createdAt })]);
    const claimed = await w.claimUnsentCard(VAULT, CHAT, { id: 777, at: createdAt + 1200, authorId: ME, text: 'Translated hello' });
    expect(claimed).toBe('local-1');
    expect(byId.get('local-1')!.telegram).toEqual({ chat: CHAT, id: 777 });
    expect(w.sentCard(VAULT, CHAT, 777)).toBe('local-1');

    // If a deterministic telegramCardId echo card already raced in from another device, recordSent deletes it.
    const dupId = await telegramCardId(VAULT, CHAT, 101);
    const { byId: byId2, pass: pass2 } = setUp([
      note('local-2', 'Hello once'),
      note(dupId, 'Hello once', { telegram: { chat: CHAT, id: 101 } }),
    ]);
    await pass2();
    expect(byId2.get('local-2')!.telegram).toEqual({ chat: CHAT, id: 101 });
    expect(byId2.get(dupId)!.deleted).toBe(true);
  });

  it('skips viewOnce/expired cards, preserves DELETING_KEY on sealed vaults, and aborts cleanly on AUTH_KEY_UNREGISTERED', async () => {
    const errors: unknown[] = [];
    const { meta, client, pass } = setUp(
      [
        note('ephemeral', 'Secret once', { viewOnce: true } as Partial<Card>),
        note('expired', 'Already expired', { expiresAt: Date.now() - 1000 } as Partial<Card>),
        note('normal', 'Send me'),
      ],
      {},
      { onError: (e) => errors.push(e) },
    );

    client.sendText.mockRejectedValueOnce({ text: 'AUTH_KEY_UNREGISTERED' });
    await pass();
    // Ephemeral & expired cards are never sent; AUTH_KEY_UNREGISTERED aborts without marking normal as UNSENT.
    expect(client.sendText).toHaveBeenCalledTimes(1);
    expect(meta.get(UNSENT_KEY)).toBeUndefined();
    expect(errors).toEqual([{ text: 'AUTH_KEY_UNREGISTERED' }]);
    expect(isAuthRevoked({ text: 'AUTH_KEY_UNREGISTERED' })).toBe(true);
    expect(isAuthRevoked({ text: 'CHAT_WRITE_FORBIDDEN' })).toBe(false);
    expect(floodWaitMs({ text: 'FLOOD_WAIT_%d', seconds: 45 })).toBe(46_000);
    expect(floodWaitMs({ text: 'FLOOD_WAIT_12' })).toBe(13_000);

    // Sealed vaults never clear queued deletes in DELETING_KEY.
    const sealed = setUp(
      [note('sealed-del', 'Locked', { telegram: { chat: CHAT, id: 99 }, deleted: true })],
      {},
      { isVaultSealed: (vid) => vid === VAULT },
    );
    const past = Date.now() - 10_000;
    sealed.meta.set(DELETING_KEY, { 'sealed-del': past });
    await sealed.pass();
    expect(sealed.client.deleteMessagesById).not.toHaveBeenCalled();
    expect(sealed.meta.get(DELETING_KEY)).toEqual({ 'sealed-del': past });
  });

  it('cancels irreversible Telegram delete if Undo removes the entry from DELETING_KEY right before the RPC', async () => {
    const past = Date.now() - 10_000;
    const customById = new Map<string, Card>([
      ['undo-me', note('undo-me', 'Keep me', { telegram: { chat: CHAT, id: 88 }, deleted: true })],
    ]);
    const customMeta = new Map<string, unknown>([[DELETING_KEY, { 'undo-me': past }]]);
    const client = {
      sendText: vi.fn(),
      sendMedia: vi.fn(),
      sendMediaGroup: vi.fn(),
      editMessage: vi.fn(),
      sendReaction: vi.fn(),
      deleteMessagesById: vi.fn(async () => undefined),
      getMessages: vi.fn(async () => [null]),
    };
    let reads = 0;
    const customRepo = {
      getMeta: async (k: string) => {
        if (k === DELETING_KEY) {
          reads++;
          // On the fresh re-read right before `deleteMessagesById`, simulate Undo restoring the card and clearing DELETING_KEY.
          if (reads === 2) {
            customMeta.set(DELETING_KEY, {});
            customById.set('undo-me', { ...customById.get('undo-me')!, deleted: false } as Card);
          }
        }
        return customMeta.get(k);
      },
      setMeta: async (k: string, v: unknown) => void customMeta.set(k, v),
      isKept: async () => true,
      action: () => 'a',
      setDeleted: async () => undefined,
      rewrite: async () => undefined,
    } as unknown as CardRepository;
    const w2 = startWriteBack(
      client as never,
      { repo: customRepo, accountId: ME, cards: () => customById, onCards: () => () => undefined, tell: () => undefined },
      async () => ({ [CHAT]: { peer: PEER, vault: VAULT, since: SINCE } }),
      async () => undefined,
    );
    running.push(w2);
    await w2.settled();
    expect(reads).toBeGreaterThanOrEqual(2);
    expect(client.deleteMessagesById).not.toHaveBeenCalled();
  });

  it('persists overflow-caption secondary IDs across reload and claims unambiguous media-only echoes', async () => {
    const jpg = new Blob([new Uint8Array([1, 2])], { type: 'image/jpeg' });
    const longCaption = 'b'.repeat(1100);
    const { meta, byId, client, pass } = setUp(
      [
        note('overflow', '', {
          content: {
            type: 'doc',
            content: [
              { type: 'photo', attrs: { id: 'p-ov' } },
              { type: 'paragraph', content: [{ type: 'text', text: longCaption }] },
            ],
          },
        }),
      ],
      { 'p-ov': jpg },
    );
    await pass();
    const known = meta.get(KNOWN_KEY) as Record<string, { extraIds?: { ids: number[] } }>;
    expect(known.overflow?.extraIds?.ids).toEqual([102]);

    // Fresh WriteBack instance after reload hydrates extraIds from KNOWN_KEY.
    const reloadRepo = {
      getMeta: async (k: string) => meta.get(k),
      setMeta: async (k: string, v: unknown) => void meta.set(k, v),
      isKept: async () => true,
      action: () => 'a',
      setDeleted: async () => undefined,
      rewrite: async (id: string, change: (c: Card) => Partial<Card> | null) => {
        const c = byId.get(id);
        const patch = c && change(c);
        if (c && patch) byId.set(id, { ...c, ...patch } as Card);
        return byId.get(id);
      },
    } as unknown as CardRepository;
    const reloaded = startWriteBack(
      client as never,
      { repo: reloadRepo, accountId: ME, cards: () => byId, onCards: () => () => undefined, tell: () => undefined },
      async () => ({ [CHAT]: { peer: PEER, vault: VAULT, since: SINCE } }),
      async () => undefined,
    );
    running.push(reloaded);
    await reloaded.settled();
    expect(reloaded.sentCard(VAULT, CHAT, 102)).toBe('overflow');

    // Unambiguous media-only echo claims the matching unsent local photo card.
    const createdAt = Date.now() - 5000;
    const mediaOnly = note('local-pic', '', {
      createdAt,
      media: 'photo',
      content: { type: 'doc', content: [{ type: 'photo', attrs: { id: 'p-only' } }] },
    } as Partial<Card>);
    byId.set('local-pic', mediaOnly);
    const claimed = await reloaded.claimUnsentCard(VAULT, CHAT, { id: 901, at: createdAt + 500, authorId: ME, text: '', hasMedia: true });
    expect(claimed).toBe('local-pic');
  });

  it('blocks disappearing/view-once notes and todos and auto-delete vaults from write-back', async () => {
    const t = SINCE + 5000;
    const ephemeralNote = note('ephemeral-note', 'secret note', { createdAt: t, updatedAt: old, expiresAt: Date.now() + 60_000 });
    const viewOnceTodo: Card = {
      id: 'view-once-todo',
      type: 'todo',
      vaultId: VAULT,
      title: 'secret task',
      status: 'open',
      due: null,
      completedAt: null,
      content: { type: 'doc', content: [{ type: 'paragraph' }] },
      tags: [],
      createdAt: t,
      updatedAt: old,
      deleted: false,
      seq: 1,
      author: { id: ME, name: 'Me' },
      viewOnce: true,
    };
    const expiringTodo: Card = {
      id: 'expiring-todo',
      type: 'todo',
      vaultId: VAULT,
      title: 'burn task',
      status: 'open',
      due: null,
      completedAt: null,
      content: { type: 'doc', content: [{ type: 'paragraph' }] },
      tags: [],
      createdAt: t,
      updatedAt: old,
      deleted: false,
      seq: 1,
      author: { id: ME, name: 'Me' },
      expiresAt: Date.now() + 60_000,
    };
    const { client, pass } = setUp([ephemeralNote, viewOnceTodo, expiringTodo]);
    await pass();
    expect(client.sendText).not.toHaveBeenCalled();

    // Auto-delete space blocks even normal cards from writing back to Telegram.
    const autoDel = setUp([note('normal', 'should not leak', { createdAt: t, updatedAt: old })], {}, { isAutoDeleteVault: () => true });
    await autoDel.pass();
    expect(autoDel.client.sendText).not.toHaveBeenCalled();
  });

  it('records primary media message before overflow text so overflow failures never duplicate media, and deletes extraIds via authoritative repo.getCard', async () => {
    const longCaption = 'x'.repeat(1200);
    const t = SINCE + 5000;
    const overCard = note('c-over', longCaption, {
      createdAt: t,
      updatedAt: old,
      media: 'photo',
      content: {
        type: 'doc',
        content: [{ type: 'photo', attrs: { id: 'p-1' } }, { type: 'paragraph', content: [{ type: 'text', text: longCaption }] }],
      },
    } as Partial<Card>);
    const { byId, client, pass } = setUp([overCard], { 'p-1': new Blob(['img'], { type: 'image/jpeg' }) });
    client.sendMedia.mockResolvedValue({ id: 501 });
    client.sendText.mockRejectedValue(new Error('network hiccup'));

    await pass();
    expect(client.sendMedia).toHaveBeenCalledTimes(1);
    expect(byId.get('c-over')?.telegram).toEqual({ chat: CHAT, id: 501 });
    // Second pass must NOT resend media even though overflow text failed (and retries only sendText once retry window clears).
    await pass();
    expect(client.sendMedia).toHaveBeenCalledTimes(1);

    // Editing a card whose caption was sent as a separate companion text message targets that explicit textMsgId even if shortened below 1024 chars.
    const shortClient = {
      sendText: vi.fn(async () => ({ id: 702 })),
      sendMedia: vi.fn(async () => ({ id: 701 })),
      sendMediaGroup: vi.fn(),
      editMessage: vi.fn(async () => ({})),
      sendReaction: vi.fn(),
      deleteMessagesById: vi.fn(async () => undefined),
      getMessages: vi.fn(async () => [null]),
    };
    const overCard2 = note('c-over2', longCaption, {
      createdAt: t,
      updatedAt: old,
      media: 'photo',
      content: {
        type: 'doc',
        content: [{ type: 'photo', attrs: { id: 'p-1' } }, { type: 'paragraph', content: [{ type: 'text', text: longCaption }] }],
      },
    } as Partial<Card>);
    const shortById = new Map<string, Card>([['c-over2', overCard2]]);
    const shortMeta = new Map<string, unknown>();
    const shortRepo = {
      getMeta: async (k: string) => shortMeta.get(k),
      setMeta: async (k: string, v: unknown) => void shortMeta.set(k, v),
      getCard: async (id: string) => shortById.get(id),
      isKept: async (id: string) => !!shortById.get(id),
      action: () => 'act',
      setDeleted: async () => undefined,
      rewrite: async (id: string, change: (c: Card) => Partial<Card> | null) => {
        const c = shortById.get(id);
        const patch = c && change(c);
        if (c && patch) shortById.set(id, { ...c, ...patch } as Card);
        return shortById.get(id);
      },
    } as unknown as CardRepository;
    const wShort = startWriteBack(
      shortClient as never,
      {
        repo: shortRepo,
        photos: { blob: async () => new Blob(['img'], { type: 'image/jpeg' }) },
        accountId: ME,
        cards: () => shortById,
        onCards: () => () => undefined,
        tell: () => undefined,
      },
      async () => ({ [CHAT]: { peer: PEER, vault: VAULT, since: SINCE } }),
      async () => undefined,
    );
    running.push(wShort);
    await wShort.settled();
    expect(shortClient.sendMedia).toHaveBeenCalledTimes(1);
    expect(shortClient.sendText).toHaveBeenCalledTimes(1);
    // Shorten the caption below 1024 chars -> must still edit message 702 (companion text), NOT 701 (photo).
    shortById.set('c-over2', {
      ...shortById.get('c-over2')!,
      updatedAt: old,
      content: {
        type: 'doc',
        content: [{ type: 'photo', attrs: { id: 'p-1' } }, { type: 'paragraph', content: [{ type: 'text', text: 'Shortened fix' }] }],
      },
    } as Card);
    wShort.nudge();
    await wShort.settled();
    expect(shortClient.editMessage).toHaveBeenCalledWith({
      chatId: PEER,
      message: 702,
      text: { text: 'Shortened fix', entities: [] },
    });

    // Deleting a card with persisted extraIds deletes both primary + overflow IDs, trusting authoritative repo.getCard even if deps.cards() lags.
    const cDel = note('c-del', 'hi', { createdAt: t, updatedAt: old, deleted: true, telegram: { chat: CHAT, id: 601 } });
    const delClient = {
      sendText: vi.fn(),
      sendMedia: vi.fn(),
      sendMediaGroup: vi.fn(),
      editMessage: vi.fn(),
      sendReaction: vi.fn(),
      deleteMessagesById: vi.fn(async () => undefined),
      getMessages: vi.fn(async () => [null]),
    };
    const delMeta = new Map<string, unknown>([
      [KNOWN_KEY, { 'c-del': { t: 'hi', r: '', extraIds: { vault: VAULT, chat: CHAT, ids: [602] } } }],
      [DELETING_KEY, { 'c-del': Date.now() - 20_000 }],
    ]);
    const delRepo = {
      getMeta: async (k: string) => delMeta.get(k),
      setMeta: async (k: string, v: unknown) => void delMeta.set(k, v),
      getCard: async (id: string) => (id === 'c-del' ? cDel : undefined),
      isKept: async () => false,
      action: () => 'act',
      setDeleted: async () => undefined,
      rewrite: async () => undefined,
    } as unknown as CardRepository;
    // First call returns deleted cDel (initial scan); second call simulates stale React map where c-del looks not-deleted.
    let calls = 0;
    const staleCards = new Map<string, Card>([['c-del', { ...cDel, deleted: false } as Card]]);
    const initialCards = new Map<string, Card>([['c-del', cDel]]);
    const wDel = startWriteBack(
      delClient as never,
      { repo: delRepo, accountId: ME, cards: () => (calls++ === 0 ? initialCards : staleCards), onCards: () => () => undefined, tell: () => undefined },
      async () => ({ [CHAT]: { peer: PEER, vault: VAULT, since: SINCE } }),
      async () => undefined,
    );
    running.push(wDel);
    await wDel.settled();
    expect(delClient.deleteMessagesById).toHaveBeenCalledWith(PEER, [601, 602], { revoke: true });
  });
});
