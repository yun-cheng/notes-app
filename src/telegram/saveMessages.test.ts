import { describe, expect, it } from 'vitest';
import type { TelegramMessage } from '../domain/telegramImport';
import type { Card, JSONNode } from '../domain/types';
import { VaultClosed, type PhotoService } from '../photos/service';
import { comingMedia } from '../domain/mediaEntry';
import type { CardRepository } from '../storage/repository';
import { fillFile, saveMessage, standIn, type Saving } from './saveMessages';

/** A store of entries in memory, with what the saving asks of the real one. */
function setUp() {
  const cards = new Map<string, Card>();
  const repo = {
    isKept: async (id: string) => cards.has(id),
    action: () => 'a1',
    createNote: async (init: Omit<Card, 'type'>) => void cards.set(init.id, { ...init, type: 'note' } as Card),
    rewrite: async (id: string, change: (card: Card) => Partial<Card> | null) => {
      const card = cards.get(id);
      const patch = card && change(card);
      if (!card || !patch) return undefined;
      const next = { ...card, ...patch } as Card;
      cards.set(id, next);
      return next;
    },
  } as unknown as CardRepository;
  const photos = { addBlock: async () => ({ node: { type: 'image', attrs: { photoId: 'p1' } } }) } as unknown as PhotoService;
  const files = new Map([['tg/7/photo.jpg', async () => new Blob(['x'], { type: 'image/jpeg' })]]);
  const saving: Saving = { repo, photos, vaultId: 'v1', chatId: '42', files, known: new Map(), action: { current: '' }, later: true };
  return { cards, saving };
}

const words = (text: string): JSONNode => ({ type: 'paragraph', content: [{ type: 'text', text }] });
const photo: TelegramMessage = { id: 7, at: 1000, author: { id: 'telegram:user1', name: 'Ann' }, content: [words('Lunch')], media: { kind: 'photo', path: 'tg/7/photo.jpg', name: 'photo.jpg', mime: 'image/jpeg' } };
const noBatch = () => undefined;

describe('words first, files after', () => {
  it('saves the words with what the photo is in its place, then puts the photo first in place of that', async () => {
    const { cards, saving } = setUp();
    expect(await saveMessage(saving, photo, noBatch)).toBe('saved-later');
    const [id] = cards.keys();
    expect(cards.get(id)).toMatchObject({ content: { content: [words('Lunch'), words('📎 Photo (in Telegram)')] } });
    expect(cards.get(id)).not.toHaveProperty('media');

    expect(await fillFile(saving, photo, () => 'batch-1')).toBe(true);
    expect(cards.get(id)).toMatchObject({ media: 'photo', batch: 'batch-1', content: { content: [{ type: 'image' }, words('Lunch')] } });
    // Once in, never twice.
    expect(await fillFile(saving, photo, noBatch)).toBe(false);
  });

  it('stands in at the photo’s shape, with Telegram’s tiny picture of it, until it comes', async () => {
    const thumb = 'data:image/jpeg;base64,/9j/';
    const sized = { ...photo, media: { ...photo.media!, width: 1280, height: 960, thumb } };
    const { cards, saving } = setUp();
    await saveMessage(saving, sized, noBatch);
    const [id] = cards.keys();
    expect(cards.get(id)).toMatchObject({ telegram: { chat: '42', id: 7, coming: { kind: 'photo', width: 1280, height: 960, thumb } } });
    expect(comingMedia(cards.get(id)!)).toEqual({ coming: { kind: 'photo', width: 1280, height: 960, thumb }, caption: 'Lunch' });

    await fillFile(saving, sized, noBatch);
    expect(cards.get(id)!.telegram).toEqual({ chat: '42', id: 7 });
    expect(comingMedia(cards.get(id)!)).toBeNull();
  });

  it('says a photo that can’t be had is in Telegram, rather than standing in as coming', async () => {
    const gone = { ...photo, id: 8, media: { ...photo.media!, path: 'tg/8/photo.jpg', width: 10, height: 10 } };
    const { cards, saving } = setUp();
    await saveMessage(saving, gone, noBatch);
    const [id] = cards.keys();
    expect(await fillFile(saving, gone, noBatch)).toBe(false);
    expect(cards.get(id)).toMatchObject({ telegram: { chat: '42', id: 8 }, content: { content: [words('Lunch'), words('📎 Photo (in Telegram)')] } });
    expect(cards.get(id)!.telegram).not.toHaveProperty('coming');
  });

  it('stands a sticker in as its emoji, and leaves an entry deleted since alone', async () => {
    const sticker = { ...photo, content: [], media: { ...photo.media!, look: 'sticker' as const, emoji: '🐱' } };
    expect(standIn(sticker)).toBe('🐱');
    const { cards, saving } = setUp();
    await saveMessage(saving, sticker, noBatch);
    const [id] = cards.keys();
    expect(cards.get(id)).toMatchObject({ content: { content: [words('🐱')] } });
    cards.delete(id);
    expect(await fillFile(saving, sticker, noBatch)).toBe(false);
  });

  it('rethrows VaultClosed in fillFile without stripping telegram.coming from the sealed card', async () => {
    const sized = { ...photo, id: 19, media: { ...photo.media!, path: 'tg/19/photo.jpg', width: 800, height: 600 } };
    const { cards, saving } = setUp();
    saving.files = new Map([['tg/19/photo.jpg', async () => new Blob(['x'], { type: 'image/jpeg' })]]);
    await saveMessage(saving, sized, noBatch);
    const [id] = cards.keys();
    saving.photos = {
      addBlock: async () => {
        throw new VaultClosed('Open the space first.');
      },
    } as unknown as PhotoService;

    await expect(fillFile(saving, sized, noBatch)).rejects.toBeInstanceOf(VaultClosed);
    expect(cards.get(id)?.telegram?.coming).toBeDefined();
  });

  it('rethrows transient errors in fillFile without wiping coming, while swallowing permanent Telegram media errors', async () => {
    const sized = { ...photo, id: 25, media: { ...photo.media!, path: 'tg/25/photo.jpg', width: 800, height: 600 } };
    const { cards, saving } = setUp();
    saving.files = new Map([
      [
        'tg/25/photo.jpg',
        async () => {
          throw { text: 'FLOOD_WAIT_30' };
        },
      ],
    ]);
    await saveMessage(saving, sized, noBatch);
    const [id] = cards.keys();
    await expect(fillFile(saving, sized, noBatch)).rejects.toEqual({ text: 'FLOOD_WAIT_30' });
    expect(cards.get(id)?.telegram?.coming).toBeDefined();

    // Permanent FILE_ID_INVALID drops coming cleanly.
    saving.files = new Map([
      [
        'tg/25/photo.jpg',
        async () => {
          throw { text: 'FILE_ID_INVALID' };
        },
      ],
    ]);
    await expect(fillFile(saving, sized, noBatch)).resolves.toBe(false);
    expect(cards.get(id)?.telegram?.coming).toBeUndefined();
  });

  it('skips Vision OCR for disappearing/view-once media and does not resurrect locally trashed cards during live sync', async () => {
    const { cards, saving } = setUp();
    let capturedSkipVision: boolean | undefined;
    saving.later = false;
    saving.auto = true;
    saving.photos = {
      addBlock: async (_k: string, _f: Blob, _v: string, opts?: { skipVision?: boolean }) => {
        capturedSkipVision = opts?.skipVision;
        return { node: { type: 'image', attrs: { photoId: 'p1' } } };
      },
    } as unknown as PhotoService;
    (saving.repo as unknown as { getCard: (id: string) => Promise<Card | undefined> }).getCard = async (id) => cards.get(id);
    (saving.repo as unknown as { isKept: (id: string) => Promise<boolean> }).isKept = async (id) => {
      const c = cards.get(id);
      return !!c && !c.deleted;
    };

    const expiringPhoto: TelegramMessage = { ...photo, id: 30, expiresAt: Date.now() + 60_000 };
    saving.files = new Map([['tg/7/photo.jpg', async () => new Blob(['img'], { type: 'image/jpeg' })]]);
    expect(await saveMessage(saving, expiringPhoto, noBatch)).toBe('saved-file');
    expect(capturedSkipVision).toBe(true);
    const [id] = cards.keys();
    expect(cards.get(id)?.expiresAt).toBe(expiringPhoto.expiresAt);

    // Mark card deleted locally ("Keep in Telegram"); live sync (auto: true) must NOT resurrect it.
    cards.set(id, { ...cards.get(id)!, deleted: true });
    expect(await saveMessage(saving, expiringPhoto, noBatch)).toBe('had');
  });
});
