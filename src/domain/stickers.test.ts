import { describe, expect, it } from 'vitest';
import { STICKER_ANIMATION_MIME } from './content';
import {
  createStickerCollection,
  deleteStickerCollection,
  filterStickersByEmoji,
  isDriveBackedSticker,
  isFavoriteSticker,
  isStickerInCollection,
  matchesStickerQuery,
  moveFavoriteSticker,
  moveStickerCollection,
  moveStickerInCollection,
  readFavoriteStickers,
  readStickerCollections,
  readStickerLabels,
  recentStickers,
  renameStickerCollection,
  reorderFavoriteStickers,
  reorderStickerCollections,
  reorderStickerInCollection,
  stickerOfCard,
  telegramStickerMatchesId,
  toggleFavoriteSticker,
  toggleStickerInCollection,
  upgradeBackedCollections,
  upgradeBackedStickerList,
  visibleSavedStickers,
  visibleStickerCollections,
  withStickerLabel,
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

  it('deduplicates recent stickers across resends by tgFileId, stickerKey, and motion/video size', () => {
    const cards: Card[] = [
      // Same Telegram sticker sent twice (different attachment IDs, same tgFileId) -> keep newest only.
      stickerCard('tg-1', 'v1', 100, { type: 'photo', attrs: { id: 'att-tg-old', look: 'sticker', tgFileId: 'CAAC_A', emoji: '😺' } }),
      stickerCard('tg-2', 'v1', 400, { type: 'photo', attrs: { id: 'att-tg-new', look: 'sticker', tgFileId: 'CAAC_A', emoji: '😺' } }),
      // Same local favorite sent twice (different attachment IDs, same stickerKey) -> keep newest only.
      stickerCard('loc-1', 'v1', 150, { type: 'photo', attrs: { id: 'att-loc-old', look: 'sticker', stickerKey: 'fav-1', emoji: '🚀' } }),
      stickerCard('loc-2', 'v1', 350, { type: 'photo', attrs: { id: 'att-loc-new', look: 'sticker', stickerKey: 'fav-1', emoji: '🚀' } }),
      // Same animated .tgs sticker imported twice (different attachment IDs, same motion size + dimensions + emoji) -> keep newest only.
      stickerCard('tgs-1', 'v1', 200, {
        type: 'photo',
        attrs: { id: 'att-tgs-old', look: 'sticker', width: 512, height: 512, emoji: '🎉', motion: { id: 'm1', mime: STICKER_ANIMATION_MIME, size: 12345 } },
      }),
      stickerCard('tgs-2', 'v1', 300, {
        type: 'photo',
        attrs: { id: 'att-tgs-new', look: 'sticker', width: 512, height: 512, emoji: '🎉', motion: { id: 'm2', mime: STICKER_ANIMATION_MIME, size: 12345 } },
      }),
      // Same video .webm sticker sent twice (different attachment IDs, same file size + emoji) -> keep newest only.
      stickerCard(
        'vid-1',
        'v1',
        50,
        { type: 'file', attrs: { id: 'att-vid-old', name: 's.webm', mime: 'video/webm', size: 9999, look: 'sticker', emoji: '😎' } },
        'video',
      ),
      stickerCard(
        'vid-2',
        'v1',
        250,
        { type: 'file', attrs: { id: 'att-vid-new', name: 's.webm', mime: 'video/webm', size: 9999, look: 'sticker', emoji: '😎' } },
        'video',
      ),
    ];
    const recent = recentStickers(cards, 'u-me', new Set());
    expect(recent.map((s) => s.id)).toEqual(['att-tg-new', 'att-loc-new', 'att-tgs-new', 'att-vid-new']);
    expect(recent[0].sourceId).toBe('tg:CAAC_A');
    expect(recent[1].sourceId).toBe('fav-1');
  });

  it('toggles favorite stickers, normalizes stored meta, and supports custom labels & keyword/emoji matching', () => {
    const a = toggleFavoriteSticker([], { id: 'st-1', emoji: '🔥' }, 10);
    expect(a.added).toBe(true);
    expect(isFavoriteSticker(a.list, 'st-1')).toBe(true);

    const b = toggleFavoriteSticker(a.list, { id: 'st-2', emoji: '❤' }, 20);
    expect(b.list.map((s) => s.id)).toEqual(['st-2', 'st-1']);

    // Resent copy of a favorited sticker matches via sourceId (no duplicate favorite).
    expect(isFavoriteSticker(b.list, 'st-1-resent', 'st-1')).toBe(true);
    const removedBySource = toggleFavoriteSticker(b.list, { id: 'st-1-resent', sourceId: 'st-1', emoji: '🔥' }, 30);
    expect(removedBySource.added).toBe(false);
    expect(removedBySource.list.map((s) => s.id)).toEqual(['st-2']);

    // Custom labels CRUD & normalization.
    let labels = readStickerLabels({ 'st-1': '  good morning  ', bad: 42, empty: '   ' });
    expect(labels).toEqual({ 'st-1': 'good morning' });
    labels = withStickerLabel(labels, 'st-2', 'love cat');
    expect(labels['st-2']).toBe('love cat');
    labels = withStickerLabel(labels, 'st-1', '   ');
    expect(labels['st-1']).toBeUndefined();

    // Matches custom labels, pack titles, normalized variation-selector emojis (❤️ vs ❤), and keyword-resolved emojis.
    expect(matchesStickerQuery({ emoji: '❤', label: 'love cat' }, 'cat')).toBe(true);
    expect(matchesStickerQuery({ emoji: '❤' }, '❤️')).toBe(true);
    expect(matchesStickerQuery({ emoji: '😂' }, 'laugh', ['😂', '🤣'])).toBe(true);
    expect(matchesStickerQuery({ emoji: '🐱', packTitle: 'Cute Ducks' }, 'duck')).toBe(true);
    expect(filterStickersByEmoji(b.list, 'cat', { labelOf: (s) => labels[s.id] }).map((s) => s.id)).toEqual(['st-2']);

    const c = toggleFavoriteSticker(b.list, { id: 'st-1' }, 30);
    expect(c.added).toBe(false);
    expect(c.list.map((s) => s.id)).toEqual(['st-2']);

    expect(readFavoriteStickers([{ id: 'st-2', addedAt: 20 }, { id: 'st-2' }, null, { bad: 1 }])).toEqual([{ id: 'st-2', addedAt: 20 }]);
  });

  it('manages custom sticker collections and keeps Telegram saved stickers scoped to linked Telegram chats', () => {
    const localSt = { id: 'local-1', emoji: '🚀' };
    const tgSt = { id: 'tg-file-1', tgPackId: 'pack-99', emoji: '🐱' };

    // Favorites preserve tgPackId and hide Telegram favorites outside linked Telegram chats.
    const favs = toggleFavoriteSticker(toggleFavoriteSticker([], localSt, 10).list, tgSt, 20).list;
    expect(visibleSavedStickers(favs, true).map((s) => s.id)).toEqual(['tg-file-1', 'local-1']);
    expect(visibleSavedStickers(favs, false).map((s) => s.id)).toEqual(['local-1']);

    // Create, toggle, rename, normalize, and delete custom collections.
    const created1 = createStickerCollection([], '  Cats  ', tgSt, 100, () => 'col-cats');
    expect(created1.collection?.name).toBe('Cats');
    const created2 = createStickerCollection(created1.list, 'Work', localSt, 200, () => 'col-work');
    expect(created2.list).toHaveLength(2);

    // Outside linked Telegram chats, Telegram-only collection is hidden while local collection stays visible.
    expect(visibleStickerCollections(created2.list, true).map((c) => c.id)).toEqual(['col-cats', 'col-work']);
    expect(visibleStickerCollections(created2.list, false).map((c) => c.id)).toEqual(['col-work']);

    // Adding a local sticker to Cats makes it visible outside Telegram too (with only its local sticker).
    const toggledIn = toggleStickerInCollection(created2.list, 'col-cats', localSt, 300);
    expect(toggledIn.added).toBe(true);
    expect(isStickerInCollection(toggledIn.list[0], 'local-1')).toBe(true);
    const nonTgCols = visibleStickerCollections(toggledIn.list, false);
    expect(nonTgCols.find((c) => c.id === 'col-cats')?.stickers.map((s) => s.id)).toEqual(['local-1']);

    // Toggling again removes the sticker.
    const toggledOut = toggleStickerInCollection(toggledIn.list, 'col-cats', localSt, 400);
    expect(toggledOut.added).toBe(false);
    expect(isStickerInCollection(toggledOut.list[0], 'local-1')).toBe(false);

    // Rename & round-trip readStickerCollections & delete.
    const renamed = renameStickerCollection(toggledOut.list, 'col-work', 'Launch');
    expect(readStickerCollections(renamed).map((c) => c.name)).toEqual(['Cats', 'Launch']);

    // Reorder collections by arrow move and drag-and-drop.
    expect(moveStickerCollection(renamed, 'col-work', -1).map((c) => c.id)).toEqual(['col-work', 'col-cats']);
    expect(reorderStickerCollections(renamed, 'col-cats', 'col-work').map((c) => c.id)).toEqual(['col-work', 'col-cats']);

    // Reorder stickers inside a collection and inside Favorites.
    const twoInWork = toggleStickerInCollection(renamed, 'col-work', { id: 'local-2', emoji: '🔥' }, 500).list;
    expect(twoInWork.find((c) => c.id === 'col-work')?.stickers.map((s) => s.id)).toEqual(['local-2', 'local-1']);
    const shifted = moveStickerInCollection(twoInWork, 'col-work', 'local-1', -1);
    expect(shifted.find((c) => c.id === 'col-work')?.stickers.map((s) => s.id)).toEqual(['local-1', 'local-2']);
    const dragged = reorderStickerInCollection(shifted, 'col-work', 'local-2', 'local-1');
    expect(dragged.find((c) => c.id === 'col-work')?.stickers.map((s) => s.id)).toEqual(['local-2', 'local-1']);

    const favOrder = moveFavoriteSticker(favs, 'local-1', -1);
    expect(favOrder.map((s) => s.id)).toEqual(['local-1', 'tg-file-1']);
    expect(reorderFavoriteStickers(favOrder, 'tg-file-1', 'local-1').map((s) => s.id)).toEqual(['tg-file-1', 'local-1']);

    const afterDel = deleteStickerCollection(renamed, 'col-cats');
    expect(afterDel.map((c) => c.id)).toEqual(['col-work']);
  });

  it('reconciles cross-platform Telegram sticker IDs across collections and tgMatchesId', () => {
    const androidSaved = { id: 'tg:55501', sourceId: 'tg:55501', tgPackId: 'pack-7', emoji: '🐱' };
    const webDescriptor = { id: 'AgAD_unique_web', sourceId: 'tg:55501', tgPackId: 'pack-7', emoji: '🐱' };

    const { list: cols } = createStickerCollection([], 'Cats', androidSaved, 100, () => 'col-cats');
    expect(isStickerInCollection(cols[0], webDescriptor.id, webDescriptor.sourceId)).toBe(true);
    expect(isStickerInCollection(cols[0], 'other-id', 'tg:99999')).toBe(false);

    // Toggling from Web with a different uniqueId but matching sourceId removes instead of duplicating.
    const toggled = toggleStickerInCollection(cols, 'col-cats', webDescriptor, 200);
    expect(toggled.added).toBe(false);
    expect(toggled.list[0].stickers).toEqual([]);

    const liveItem = { uniqueId: 'AgAD_unique_web', fileId: 'CAAC_file_1', docId: '55501' };
    expect(telegramStickerMatchesId(liveItem, 'AgAD_unique_web')).toBe(true);
    expect(telegramStickerMatchesId(liveItem, 'CAAC_file_1')).toBe(true);
    expect(telegramStickerMatchesId(liveItem, '55501')).toBe(true);
    expect(telegramStickerMatchesId(liveItem, 'tg:55501')).toBe(true);
    expect(telegramStickerMatchesId(liveItem, 'tg:99999')).toBe(false);
  });

  it('upgrades Telegram favorites and collections to Drive-backed attachments in place', () => {
    const rawFavs = readFavoriteStickers([
      { id: 'tg:777', sourceId: 'tg:777', tgPackId: 'pack-1', emoji: '🔥', addedAt: 10 },
    ]);
    expect(isDriveBackedSticker(rawFavs[0])).toBe(false);

    const favRes = upgradeBackedStickerList(rawFavs, 'tg:777', {
      id: 'att-still-1',
      motionId: 'att-tgs-1',
    });
    expect(favRes.changed).toBe(true);
    expect(favRes.list[0]).toMatchObject({
      id: 'att-still-1',
      sourceId: 'tg:777',
      motionId: 'att-tgs-1',
      tgPackId: 'pack-1',
      emoji: '🔥',
      driveBacked: true,
    });
    expect(isDriveBackedSticker(favRes.list[0])).toBe(true);
    expect(readFavoriteStickers(favRes.list)[0].driveBacked).toBe(true);

    const cols = createStickerCollection([], 'Faves', rawFavs[0], 20, () => 'c1').list;
    const colRes = upgradeBackedCollections(cols, 'tg:777', { id: 'att-vid-1', isVideo: true, poster: 'att-p-1' });
    expect(colRes.changed).toBe(true);
    expect(colRes.list[0].stickers[0]).toMatchObject({
      id: 'att-vid-1',
      sourceId: 'tg:777',
      isVideo: true,
      poster: 'att-p-1',
      driveBacked: true,
    });
  });
});
