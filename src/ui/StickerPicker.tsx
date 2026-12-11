import { useEffect, useMemo, useRef, useState } from 'react';
import {
  FAVORITE_STICKERS_KEY,
  filterStickersByEmoji,
  isFavoriteSticker,
  readFavoriteStickers,
  recentStickers,
  toggleFavoriteSticker,
  type FavoriteSticker,
} from '../domain/stickers';
import { useCards } from '../state/CardsContext';
import { LINKED_KEY } from '../telegram/deleting';
import type { TelegramStickerItem, TelegramStickerPack } from '../telegram/stickers';
import { Icon } from './Icon';
import { StickerMaker, type MadeSticker } from './StickerMaker';
import { usePhotoUrl } from './editor/photo';

export type PickedSticker =
  | { kind: 'local'; sticker: FavoriteSticker }
  | { kind: 'made'; sticker: MadeSticker }
  | { kind: 'telegram'; item: TelegramStickerItem };

type Tab = 'favorites' | 'recent' | `tg:${string}`;

/** One tile for a local (favorite or recent) sticker using `PhotoService`'s cached thumbnail URL. */
function LocalStickerTile({
  sticker,
  favorite,
  busy,
  onPick,
  onToggleFavorite,
}: {
  sticker: FavoriteSticker;
  favorite: boolean;
  busy: boolean;
  onPick: () => void;
  onToggleFavorite: () => void;
}) {
  const thumbId = sticker.isVideo && sticker.poster ? sticker.poster : sticker.id;
  const { url } = usePhotoUrl(thumbId, 160);
  return (
    <div className="sticker-tile">
      <button
        type="button"
        className="sticker-tile__btn"
        disabled={busy}
        title={sticker.emoji ? `Send sticker ${sticker.emoji}` : 'Send sticker'}
        onClick={onPick}
      >
        {url ? (
          sticker.isVideo && !sticker.poster ? (
            <video src={url} muted playsInline loop autoPlay className="sticker-tile__img" />
          ) : (
            <img src={url} alt={sticker.emoji || 'Sticker'} className="sticker-tile__img" loading="lazy" />
          )
        ) : (
          <span className="sticker-tile__placeholder">{sticker.emoji || '…'}</span>
        )}
      </button>
      <button
        type="button"
        className={`sticker-tile__star${favorite ? ' is-fav' : ''}`}
        aria-label={favorite ? 'Remove from favorite stickers' : 'Save to favorite stickers'}
        title={favorite ? 'Remove from favorites' : 'Save to favorites'}
        onClick={(e) => {
          e.stopPropagation();
          onToggleFavorite();
        }}
      >
        <Icon name="star" size={12} />
      </button>
    </div>
  );
}

/** One tile for a Telegram pack sticker, lazily downloading its small thumbnail on mount. */
function TelegramStickerTile({
  item,
  busy,
  onPick,
}: {
  item: TelegramStickerItem;
  busy: boolean;
  onPick: () => void;
}) {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    let objectUrl: string | null = null;
    void item.downloadThumb().then((blob) => {
      if (!alive || !blob) return;
      objectUrl = URL.createObjectURL(blob);
      setUrl(objectUrl);
    });
    return () => {
      alive = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [item]);

  return (
    <div className="sticker-tile">
      <button
        type="button"
        className="sticker-tile__btn"
        disabled={busy}
        title={item.emoji ? `Send Telegram sticker ${item.emoji}` : 'Send Telegram sticker'}
        onClick={onPick}
      >
        {url ? (
          <img src={url} alt={item.emoji || 'Sticker'} className="sticker-tile__img" loading="lazy" />
        ) : (
          <span className="sticker-tile__placeholder">{item.emoji || '…'}</span>
        )}
      </button>
    </div>
  );
}

/**
 * Unified sticker picker popover anchored above the composer:
 * - Favorites & Recent (plus "+ Make sticker" from a photo) work in every space.
 * - Telegram's installed sticker packs appear ONLY inside a linked Telegram chat (never copied into other spaces).
 */
export function StickerPicker({
  vaultId,
  busy,
  onSend,
  onClose,
}: {
  vaultId: string | undefined;
  busy: boolean;
  onSend: (picked: PickedSticker) => Promise<void>;
  onClose: () => void;
}) {
  const { index, vaults, repo, accountId, locked } = useCards();
  const rootRef = useRef<HTMLDivElement>(null);
  const [favorites, setFavorites] = useState<FavoriteSticker[]>([]);
  const [tab, setTab] = useState<Tab>('favorites');
  const [query, setQuery] = useState('');
  const [making, setMaking] = useState(false);

  // Telegram packs are strictly restricted to linked Telegram spaces on this device.
  const [isLinkedTelegram, setIsLinkedTelegram] = useState(false);
  const [tgPacks, setTgPacks] = useState<TelegramStickerPack[] | null>(null);
  const [tgLoading, setTgLoading] = useState(false);
  const [tgItems, setTgItems] = useState<Record<string, TelegramStickerItem[]>>({});
  const [tgPackLoading, setTgPackLoading] = useState(false);

  const activeVault = vaultId ? vaults.find((v) => v.id === vaultId) : undefined;
  const tgChatId = activeVault?.chat?.telegram?.chat;

  const recents = useMemo(() => recentStickers(index.live, locked), [index.live, locked]);

  useEffect(() => {
    let alive = true;
    void repo.getMeta(FAVORITE_STICKERS_KEY).then((raw) => {
      if (!alive) return;
      const favs = readFavoriteStickers(raw);
      setFavorites(favs);
      if (!favs.length && recents.length) setTab('recent');
    });
    return () => {
      alive = false;
    };
  }, [repo]);

  // Check if the current space is an actively linked Telegram chat, and load Telegram packs lazily if so.
  useEffect(() => {
    let alive = true;
    setIsLinkedTelegram(false);
    setTgPacks(null);
    if (!tgChatId) return;
    void repo.getMeta(LINKED_KEY).then(async (raw) => {
      const linked = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
      if (!alive || !linked[tgChatId]) return;
      setIsLinkedTelegram(true);
      setTgLoading(true);
      try {
        const { listTelegramStickerPacks } = await import('../telegram/stickers');
        const packs = await listTelegramStickerPacks(accountId);
        if (alive) setTgPacks(packs);
      } catch {
        if (alive) setTgPacks([]);
      } finally {
        if (alive) setTgLoading(false);
      }
    });
    return () => {
      alive = false;
    };
  }, [tgChatId, repo, accountId]);

  // Load stickers for the selected Telegram pack on demand.
  useEffect(() => {
    if (!tab.startsWith('tg:') || !tgPacks) return;
    const packId = tab.slice(3);
    if (tgItems[packId]) return;
    const pack = tgPacks.find((p) => p.id === packId);
    if (!pack) return;
    let alive = true;
    setTgPackLoading(true);
    void import('../telegram/stickers')
      .then(({ loadTelegramStickerPack }) => loadTelegramStickerPack(accountId, pack))
      .then((items) => {
        if (alive) setTgItems((prev) => ({ ...prev, [packId]: items }));
      })
      .catch(() => {
        if (alive) setTgItems((prev) => ({ ...prev, [packId]: [] }));
      })
      .finally(() => {
        if (alive) setTgPackLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [tab, tgPacks, tgItems, accountId]);

  // Close on outside click or Escape (when StickerMaker modal isn't open on top).
  useEffect(() => {
    if (making) return;
    const onDown = (e: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    document.addEventListener('pointerdown', onDown);
    window.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [making, onClose]);

  const toggleFav = async (item: Omit<FavoriteSticker, 'addedAt'>) => {
    const { list } = toggleFavoriteSticker(favorites, item);
    setFavorites(list);
    await repo.setMeta(FAVORITE_STICKERS_KEY, list);
  };

  const shownFavs = useMemo(() => filterStickersByEmoji(favorites, query), [favorites, query]);
  const shownRecents = useMemo(() => filterStickersByEmoji(recents, query), [recents, query]);
  const activeTgPackId = tab.startsWith('tg:') ? tab.slice(3) : null;
  const shownTg = useMemo(
    () => (activeTgPackId ? filterStickersByEmoji(tgItems[activeTgPackId] ?? [], query) : []),
    [activeTgPackId, tgItems, query],
  );

  return (
    <>
      <div ref={rootRef} className="sticker-picker" role="dialog" aria-label="Sticker picker">
        <div className="sticker-picker__bar">
          <div className="sticker-picker__tabs" role="tablist" aria-label="Sticker sections">
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'favorites'}
              className={`sticker-picker__tab${tab === 'favorites' ? ' is-active' : ''}`}
              onClick={() => setTab('favorites')}
            >
              <Icon name="star" size={14} />
              <span>Favorites</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'recent'}
              className={`sticker-picker__tab${tab === 'recent' ? ' is-active' : ''}`}
              onClick={() => setTab('recent')}
            >
              <Icon name="clock" size={14} />
              <span>Recent</span>
            </button>
            {isLinkedTelegram &&
              (tgPacks ?? []).map((p) => (
                <button
                  key={p.id}
                  type="button"
                  role="tab"
                  aria-selected={tab === `tg:${p.id}`}
                  className={`sticker-picker__tab${tab === `tg:${p.id}` ? ' is-active' : ''}`}
                  title={`${p.title} (${p.count})`}
                  onClick={() => setTab(`tg:${p.id}`)}
                >
                  <span>{p.title}</span>
                </button>
              ))}
          </div>
          <button
            type="button"
            className="sticker-picker__make"
            title="Make a sticker from a photo"
            onClick={() => setMaking(true)}
          >
            <Icon name="plus" size={14} />
            <span>Make</span>
          </button>
        </div>

        {(favorites.length > 0 || recents.length > 0 || activeTgPackId) && (
          <div className="sticker-picker__search">
            <input
              type="search"
              className="field__input"
              placeholder="Filter by emoji…"
              aria-label="Filter stickers by emoji"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
        )}

        <div className="sticker-picker__body">
          {tab === 'favorites' && (
            shownFavs.length ? (
              <div className="sticker-picker__grid">
                {shownFavs.map((s) => (
                  <LocalStickerTile
                    key={s.id}
                    sticker={s}
                    favorite
                    busy={busy}
                    onPick={() => void onSend({ kind: 'local', sticker: s })}
                    onToggleFavorite={() => void toggleFav(s)}
                  />
                ))}
              </div>
            ) : (
              <div className="sticker-picker__empty">
                <p>{query ? 'No favorite stickers match.' : 'No favorite stickers yet.'}</p>
                {!query && (
                  <button type="button" className="btn btn--ghost" onClick={() => setMaking(true)}>
                    Make a sticker from a photo
                  </button>
                )}
              </div>
            )
          )}

          {tab === 'recent' && (
            shownRecents.length ? (
              <div className="sticker-picker__grid">
                {shownRecents.map((s) => (
                  <LocalStickerTile
                    key={s.id}
                    sticker={s}
                    favorite={isFavoriteSticker(favorites, s.id)}
                    busy={busy}
                    onPick={() => void onSend({ kind: 'local', sticker: s })}
                    onToggleFavorite={() => void toggleFav(s)}
                  />
                ))}
              </div>
            ) : (
              <div className="sticker-picker__empty">
                <p>{query ? 'No recent stickers match.' : 'Stickers sent or received in your spaces appear here.'}</p>
              </div>
            )
          )}

          {activeTgPackId && (
            tgPackLoading ? (
              <div className="sticker-picker__empty"><p>Loading Telegram pack…</p></div>
            ) : shownTg.length ? (
              <>
                <div className="sticker-picker__grid">
                  {shownTg.map((item) => (
                    <TelegramStickerTile
                      key={item.fileId}
                      item={item}
                      busy={busy}
                      onPick={() => void onSend({ kind: 'telegram', item })}
                    />
                  ))}
                </div>
                <p className="sticker-picker__note">Telegram packs stay in linked Telegram chats.</p>
              </>
            ) : (
              <div className="sticker-picker__empty"><p>{query ? 'No stickers match in this pack.' : 'This pack has no stickers.'}</p></div>
            )
          )}

          {isLinkedTelegram && tgLoading && !activeTgPackId && (
            <p className="sticker-picker__note">Loading your Telegram sticker packs…</p>
          )}
        </div>
      </div>

      {making && (
        <StickerMaker
          busy={busy}
          onCreate={async (made) => {
            await onSend({ kind: 'made', sticker: made });
            setMaking(false);
          }}
          onClose={() => setMaking(false)}
        />
      )}
    </>
  );
}
