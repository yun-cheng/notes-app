import { describe, expect, it } from 'vitest';
import { STICKER_ANIMATION_MIME } from './content';
import {
  filterStickersByEmoji,
  isFavoriteSticker,
  readFavoriteStickers,
  recentStickers,
  stickerOfCard,
  toggleFavoriteSticker,
} from './stickers';
import type { Card } from './types';

const stickerCard = (
  id: string,
  vaultId: string,
  createdAt: number,
  block: object,
  media: 'photo' | 'video' = 'photo',
  deleted = false,
  authorId = 'u-me',
): Card =>
  ({
    id,
    vaultId,
    type: 'note',
    title: '',
    tags: [],
    media,
    author: { id: authorId, name: authorId === 'u-me' ? 'Me' : 'Other' },
    content: { type: 'doc', content: [block] },
    createdAt,
    updatedAt: createdAt,
    deleted,
    seq: 0,
  }) as Card;

describe('stickers domain helpers', () => {
  it('extracts static, animated .tgs, and video stickers and ignores normal photos', () => {
    const plain = stickerCard('n1', 'v1', 100, { type: 'photo', attrs: { id: 'p-plain' } });
    expect(stickerOfCard(plain)).toBeNull();

    const staticSt = stickerCard('s1', 'v1', 100, { type: 'photo', attrs: { id: 'p-st', look: 'sticker', emoji: '🔥' } });
    expect(stickerOfCard(staticSt)).toEqual({ id: 'p-st', emoji: '🔥' });

    const animSt = stickerCard('s2', 'v1', 200, {
      type: 'photo',
      attrs: { id: 'p-anim', look: 'sticker', motion: { id: 'p-anim-motion', mime: STICKER_ANIMATION_MIME, size: 1200 }, emoji: '🎉' },
    });
    expect(stickerOfCard(animSt)).toEqual({ id: 'p-anim', motionId: 'p-anim-motion', emoji: '🎉' });

    const vidSt = stickerCard(
      's3',
      'v1',
      300,
      { type: 'file', attrs: { id: 'v-st', name: 'sticker.webm', mime: 'video/webm', size: 800, poster: 'v-st-poster', look: 'sticker', emoji: '😎' } },
      'video',
    );
    expect(stickerOfCard(vidSt)).toEqual({ id: 'v-st', isVideo: true, poster: 'v-st-poster', emoji: '😎' });
  });

  it('collects only the user’s own recent stickers newest first, deduplicated, and hides others’ stickers and locked/deleted vaults', () => {
    const cards: Card[] = [
      stickerCard('old', 'v-open', 100, { type: 'photo', attrs: { id: 'st-1', look: 'sticker', emoji: '😊' } }),
      stickerCard('dup', 'v-open', 300, { type: 'photo', attrs: { id: 'st-1', look: 'sticker', emoji: '😊' } }),
      stickerCard('new', 'v-open', 200, { type: 'photo', attrs: { id: 'st-2', look: 'sticker', emoji: '🚀' } }),
      stickerCard('theirs', 'v-open', 450, { type: 'photo', attrs: { id: 'st-other', look: 'sticker', emoji: '👋' } }, 'photo', false, 'telegram:user9'),
      stickerCard('locked', 'v-secret', 500, { type: 'photo', attrs: { id: 'st-secret', look: 'sticker', emoji: '🤫' } }),
      stickerCard('trashed', 'v-open', 400, { type: 'photo', attrs: { id: 'st-trash', look: 'sticker' } }, 'photo', true),
    ];
    const recent = recentStickers(cards, 'u-me', new Set(['v-secret']));
    expect(recent.map((s) => s.id)).toEqual(['st-1', 'st-2']);
  });

  it('toggles favorite stickers, normalizes stored meta, and filters by emoji', () => {
    const a = toggleFavoriteSticker([], { id: 'st-1', emoji: '🔥' }, 10);
    expect(a.added).toBe(true);
    expect(isFavoriteSticker(a.list, 'st-1')).toBe(true);

    const b = toggleFavoriteSticker(a.list, { id: 'st-2', emoji: '🎉' }, 20);
    expect(b.list.map((s) => s.id)).toEqual(['st-2', 'st-1']);
    expect(filterStickersByEmoji(b.list, '🔥').map((s) => s.id)).toEqual(['st-1']);

    const c = toggleFavoriteSticker(b.list, { id: 'st-1' }, 30);
    expect(c.added).toBe(false);
    expect(c.list.map((s) => s.id)).toEqual(['st-2']);

    expect(readFavoriteStickers([{ id: 'st-2', addedAt: 20 }, { id: 'st-2' }, null, { bad: 1 }])).toEqual([{ id: 'st-2', addedAt: 20 }]);
  });
});
