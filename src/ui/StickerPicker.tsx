import { useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  FAVORITE_STICKERS_KEY,
  isFavoriteSticker,
  matchesStickerQuery,
  readFavoriteStickers,
  readStickerLabels,
  recentStickers,
  STICKER_LABELS_KEY,
  toggleFavoriteSticker,
  withStickerLabel,
  type FavoriteSticker,
} from '../domain/stickers';
import { useCards } from '../state/CardsContext';
import { LINKED_KEY } from '../telegram/deleting';
import type { TelegramStickerItem, TelegramStickerPack } from '../telegram/stickers';
import { AnimatedSticker } from './AnimatedSticker';
import { searchEmoji } from './emojiData';
import { Icon } from './Icon';
import { StickerMaker, type MadeSticker } from './StickerMaker';
import { usePhotoUrl } from './editor/photo';
import { useWindowFocused } from './useWindowFocused';

export type PickedSticker =
  | { kind: 'local'; sticker: FavoriteSticker }
  | { kind: 'made'; sticker: MadeSticker }
  | { kind: 'telegram'; item: TelegramStickerItem };

type Tab = 'favorites' | 'recent' | `tg:${string}`;

/** Common mood emoji chips beside the search box for one-tap filtering, matching Telegram's sticker search bar. */
const QUICK_EMOJIS = ['👍', '❤️', '😂', '😍', '🔥', '😢', '😡', '🤔', '🎉', '🙏', '😎', '😴'] as const;

const prefersReducedMotion = () => typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/** Tracks whether an element is visible inside the picker viewport AND the window is focused. */
function useVisible(ref: React.RefObject<HTMLElement | null>, enabled: boolean): boolean {
  const focused = useWindowFocused();
  const [seen, setSeen] = useState(false);
  useEffect(() => {
    if (!enabled || prefersReducedMotion()) {
      setSeen(false);
      return;
    }
    const el = ref.current;
    if (!el || typeof IntersectionObserver === 'undefined') return;
    const watch = new IntersectionObserver(([entry]) => setSeen(entry.isIntersecting), { rootMargin: '80px' });
    watch.observe(el);
    return () => watch.disconnect();
  }, [ref, enabled]);
  return seen && focused;
}

/** One tile for a local (favorite or recent) sticker — animates `.tgs` Lottie and `.webm` video stickers while visible. */
function LocalStickerTile({
  sticker,
  favorite,
  label,
  busy,
  onPick,
  onToggleFavorite,
  onEditLabel,
}: {
  sticker: FavoriteSticker;
  favorite: boolean;
  label?: string;
  busy: boolean;
  onPick: () => void;
  onToggleFavorite: () => void;
  onEditLabel: () => void;
}) {
  const btnRef = useRef<HTMLButtonElement>(null);
  const fallbackVideoRef = useRef<HTMLVideoElement>(null);
  const focused = useWindowFocused();
  const thumbId = sticker.isVideo && sticker.poster ? sticker.poster : sticker.id;
  const { url: thumbUrl } = usePhotoUrl(thumbId, 160);
  const visible = useVisible(btnRef, !!sticker.isVideo);
  const { url: videoUrl } = usePhotoUrl(visible && sticker.isVideo && !!sticker.poster ? sticker.id : '');
  const [videoPlaying, setVideoPlaying] = useState(false);

  useEffect(() => {
    if (!visible) setVideoPlaying(false);
  }, [visible]);

  useEffect(() => {
    const v = fallbackVideoRef.current;
    if (!v || prefersReducedMotion()) return;
    if (focused) void v.play().catch(() => undefined);
    else v.pause();
  }, [focused, thumbUrl]);

  const title = [label, sticker.emoji].filter(Boolean).join(' · ') || 'Send sticker';

  return (
    <div
      className="sticker-tile"
      onContextMenu={(e) => {
        e.preventDefault();
        onEditLabel();
      }}
    >
      <button
        ref={btnRef}
        type="button"
        className="sticker-tile__btn"
        disabled={busy}
        title={title}
        onClick={onPick}
      >
        {thumbUrl ? (
          sticker.isVideo && !sticker.poster ? (
            <video ref={fallbackVideoRef} src={thumbUrl} muted playsInline loop autoPlay={focused && !prefersReducedMotion()} className="sticker-tile__img" />
          ) : (
            <img src={thumbUrl} alt={label || sticker.emoji || 'Sticker'} className="sticker-tile__img" loading="lazy" />
          )
        ) : (
          <span className="sticker-tile__placeholder">{sticker.emoji || '…'}</span>
        )}
        {sticker.motionId && <AnimatedSticker file={{ id: sticker.motionId }} />}
        {visible && sticker.isVideo && sticker.poster && videoUrl && (
          <video
            src={videoUrl}
            muted
            playsInline
            loop
            autoPlay
            onPlaying={() => setVideoPlaying(true)}
            className={`sticker-tile__video${videoPlaying ? ' is-playing' : ''}`}
          />
        )}
        {label && <span className="sticker-tile__label">{label}</span>}
      </button>
      <button
        type="button"
        className={`sticker-tile__tag${label ? ' has-label' : ''}`}
        aria-label={label ? `Edit label "${label}"` : 'Add search label'}
        title={label ? `Label: ${label} (click to edit)` : 'Add search label'}
        onClick={(e) => {
          e.stopPropagation();
          onEditLabel();
        }}
      >
        <Icon name="tag" size={11} />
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

/**
 * One tile for a Telegram pack sticker: shows its raster thumbnail immediately, and animates `.tgs` Lottie or
 * `.webm` video stickers smoothly while scrolled into view (respecting `prefers-reduced-motion`).
 */
function TelegramStickerTile({
  item,
  label,
  busy,
  onPick,
  onEditLabel,
}: {
  item: TelegramStickerItem;
  label?: string;
  busy: boolean;
  onPick: () => void;
  onEditLabel: () => void;
}) {
  const btnRef = useRef<HTMLButtonElement>(null);
  const animRef = useRef<HTMLSpanElement>(null);
  const [thumbUrl, setThumbUrl] = useState<string | null>(null);
  const [videoUrl, setVideoUrl] = useState<string | null>(null);
  const [animPlaying, setAnimPlaying] = useState(false);
  const [videoPlaying, setVideoPlaying] = useState(false);

  const animated = item.sourceType === 'animated';
  const video = item.sourceType === 'video';
  const visible = useVisible(btnRef, animated || video);

  useEffect(() => {
    let alive = true;
    let objectUrl: string | null = null;
    void item.downloadThumb().then((blob) => {
      if (!alive || !blob) return;
      objectUrl = URL.createObjectURL(blob);
      setThumbUrl(objectUrl);
    });
    return () => {
      alive = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [item]);

  // Play Lottie `.tgs` animation while visible in the picker viewport.
  useEffect(() => {
    const el = animRef.current;
    if (!animated || !visible || !el) {
      setAnimPlaying(false);
      return;
    }
    let alive = true;
    let stop: (() => void) | null = null;
    void (async () => {
      const [json, { playSticker }] = await Promise.all([item.loadAnimationJson(), import('./stickerAnimation')]);
      if (!alive || !json) return;
      stop = playSticker(el, json, () => alive && setAnimPlaying(true));
    })().catch(() => undefined);
    return () => {
      alive = false;
      stop?.();
      setAnimPlaying(false);
    };
  }, [animated, visible, item]);

  // Play muted looping `.webm` video sticker while visible in the picker viewport.
  useEffect(() => {
    if (!video || !visible) {
      setVideoUrl(null);
      setVideoPlaying(false);
      return;
    }
    let alive = true;
    let objectUrl: string | null = null;
    void item.downloadFull().then((blob) => {
      if (!alive || !blob) return;
      objectUrl = URL.createObjectURL(blob);
      setVideoUrl(objectUrl);
    });
    return () => {
      alive = false;
      setVideoPlaying(false);
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [video, visible, item]);

  const title = [label, item.emoji].filter(Boolean).join(' · ') || 'Send Telegram sticker';

  return (
    <div
      className="sticker-tile"
      onContextMenu={(e) => {
        e.preventDefault();
        onEditLabel();
      }}
    >
      <button
        ref={btnRef}
        type="button"
        className="sticker-tile__btn"
        disabled={busy}
        title={title}
        onClick={onPick}
      >
        {thumbUrl ? (
          <img src={thumbUrl} alt={label || item.emoji || 'Sticker'} className="sticker-tile__img" loading="lazy" />
        ) : (
          <span className="sticker-tile__placeholder">{item.emoji || '…'}</span>
        )}
        {animated && <span ref={animRef} className={`sticker-anim${animPlaying ? ' is-playing' : ''}`} aria-hidden="true" />}
        {video && videoUrl && (
          <video
            src={videoUrl}
            muted
            playsInline
            loop
            autoPlay
            onPlaying={() => setVideoPlaying(true)}
            className={`sticker-tile__video${videoPlaying ? ' is-playing' : ''}`}
          />
        )}
        {label && <span className="sticker-tile__label">{label}</span>}
      </button>
      <button
        type="button"
        className={`sticker-tile__tag${label ? ' has-label' : ''}`}
        aria-label={label ? `Edit label "${label}"` : 'Add search label'}
        title={label ? `Label: ${label} (click to edit)` : 'Add search label'}
        onClick={(e) => {
          e.stopPropagation();
          onEditLabel();
        }}
      >
        <Icon name="tag" size={11} />
      </button>
    </div>
  );
}

/** Icon-only tab button for a Telegram sticker pack, showing its cover or first sticker just like Telegram. */
function TelegramPackTab({
  pack,
  active,
  onSelect,
}: {
  pack: TelegramStickerPack;
  active: boolean;
  onSelect: () => void;
}) {
  const [iconUrl, setIconUrl] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    let objectUrl: string | null = null;
    void pack.downloadIcon().then((blob) => {
      if (!alive || !blob) return;
      objectUrl = URL.createObjectURL(blob);
      setIconUrl(objectUrl);
    });
    return () => {
      alive = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [pack]);

  const fallbackLetter = pack.title.trim().slice(0, 1).toUpperCase() || '•';
  return (
    <button
      type="button"
      role="tab"
      aria-selected={active}
      aria-label={pack.title}
      className={`sticker-picker__tab sticker-picker__tab--pack${active ? ' is-active' : ''}`}
      title={`${pack.title} (${pack.count})`}
      onClick={onSelect}
    >
      {iconUrl ? (
        <img src={iconUrl} alt="" className="sticker-picker__pack-icon" loading="lazy" />
      ) : (
        <span className="sticker-picker__pack-fallback" aria-hidden="true">{fallbackLetter}</span>
      )}
    </button>
  );
}

/**
 * Unified sticker picker popover anchored above the composer:
 * - Favorites & Recent (user's own recently sent stickers, plus "+ Make" from a photo) work in every space.
 * - Telegram's installed sticker packs appear ONLY inside a linked Telegram chat (never copied into other spaces).
 * - Search matches across ALL tabs by English emoji keywords, emoji, pack name, or custom per-sticker labels.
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
  const bodyRef = useRef<HTMLDivElement>(null);
  const pickedTabManually = useRef(false);
  const [favorites, setFavorites] = useState<FavoriteSticker[]>([]);
  const [favsLoaded, setFavsLoaded] = useState(false);
  const [labels, setLabels] = useState<Record<string, string>>({});
  const [editingLabel, setEditingLabel] = useState<{ key: string; emoji?: string; value: string } | null>(null);
  const [tab, setTab] = useState<Tab>('favorites');
  const [query, setQuery] = useState('');
  const [making, setMaking] = useState(false);

  // Telegram packs are strictly restricted to linked Telegram spaces on this device.
  const [isLinkedTelegram, setIsLinkedTelegram] = useState(false);
  const [tgPacks, setTgPacks] = useState<TelegramStickerPack[] | null>(null);
  const [tgLoading, setTgLoading] = useState(false);
  const [tgError, setTgError] = useState<string | null>(null);
  const [tgItems, setTgItems] = useState<Record<string, TelegramStickerItem[]>>({});
  const [tgPackLoading, setTgPackLoading] = useState(false);
  const [tgSearchLoading, setTgSearchLoading] = useState(false);

  const activeVault = vaultId ? vaults.find((v) => v.id === vaultId) : undefined;
  const tgChatId = activeVault?.chat?.telegram?.chat;

  const recents = useMemo(() => recentStickers(index.live, accountId, locked), [index.live, accountId, locked]);

  const selectTab = (next: Tab) => {
    pickedTabManually.current = true;
    setTab(next);
    if (bodyRef.current) bodyRef.current.scrollTop = 0;
  };

  // Always start at the top when switching tabs or changing the search/mood filter.
  useLayoutEffect(() => {
    if (bodyRef.current) bodyRef.current.scrollTop = 0;
  }, [tab, query]);

  useEffect(() => {
    let alive = true;
    void Promise.all([repo.getMeta(FAVORITE_STICKERS_KEY), repo.getMeta(STICKER_LABELS_KEY)]).then(([rawFavs, rawLabels]) => {
      if (!alive) return;
      const favs = readFavoriteStickers(rawFavs);
      setFavorites(favs);
      setLabels(readStickerLabels(rawLabels));
      setFavsLoaded(true);
      if (!pickedTabManually.current && !favs.length && recents.length) setTab('recent');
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
    setTgError(null);
    if (!tgChatId) return;
    void repo.getMeta(LINKED_KEY).then(async (raw) => {
      const linked = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
      if (!alive || !linked[tgChatId]) return;
      setIsLinkedTelegram(true);
      setTgLoading(true);
      try {
        const mod = await import('../telegram/stickers');
        const cached = mod.cachedTelegramStickerPacks(accountId);
        if (cached && alive) {
          setTgPacks(cached);
          setTgLoading(false);
          return;
        }
        const packs = await mod.listTelegramStickerPacks(accountId);
        if (!alive) return;
        setTgPacks(packs ?? []);
        if (packs === null) setTgError('Connect Telegram in Settings to load your sticker packs.');
      } catch (err) {
        console.warn('Telegram stickers:', err);
        if (alive) {
          setTgPacks([]);
          setTgError('Couldn’t load Telegram sticker packs right now.');
        }
      } finally {
        if (alive) setTgLoading(false);
      }
    });
    return () => {
      alive = false;
    };
  }, [tgChatId, repo, accountId]);

  // If Favorites & Recent are empty inside a linked Telegram chat, jump right to the first Telegram pack once loaded.
  useEffect(() => {
    if (pickedTabManually.current || !favsLoaded || favorites.length > 0 || recents.length > 0) return;
    if (isLinkedTelegram && tgPacks && tgPacks.length > 0 && tab === 'favorites') {
      setTab(`tg:${tgPacks[0].id}`);
    }
  }, [favsLoaded, favorites.length, recents.length, isLinkedTelegram, tgPacks, tab]);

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
      .catch((err) => {
        console.warn('Telegram sticker pack:', err);
        if (alive) setTgItems((prev) => ({ ...prev, [packId]: [] }));
      })
      .finally(() => {
        if (alive) setTgPackLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [tab, tgPacks, tgItems, accountId]);

  // When searching inside a linked Telegram chat, lazily load any unloaded packs so search covers EVERY installed pack.
  const trimmedQuery = query.trim();
  useEffect(() => {
    if (!trimmedQuery || !isLinkedTelegram || !tgPacks?.length) return;
    const missing = tgPacks.filter((p) => !tgItems[p.id]);
    if (!missing.length) return;
    let alive = true;
    setTgSearchLoading(true);
    void (async () => {
      const { loadTelegramStickerPack } = await import('../telegram/stickers');
      // Load a few packs at a time so search stays fast without triggering FLOOD_WAIT.
      for (let i = 0; i < missing.length && alive; i += 3) {
        const batch = missing.slice(i, i + 3);
        const loaded = await Promise.all(
          batch.map(async (p) => [p.id, await loadTelegramStickerPack(accountId, p).catch(() => [] as TelegramStickerItem[])] as const),
        );
        if (!alive) return;
        setTgItems((prev) => {
          const next = { ...prev };
          for (const [id, items] of loaded) next[id] = items;
          return next;
        });
      }
      if (alive) setTgSearchLoading(false);
    })();
    return () => {
      alive = false;
    };
  }, [trimmedQuery, isLinkedTelegram, tgPacks, accountId]);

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
        if (editingLabel) setEditingLabel(null);
        else onClose();
      }
    };
    document.addEventListener('pointerdown', onDown);
    window.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [making, editingLabel, onClose]);

  const toggleFav = async (item: Omit<FavoriteSticker, 'addedAt'>) => {
    const { list } = toggleFavoriteSticker(favorites, item);
    setFavorites(list);
    await repo.setMeta(FAVORITE_STICKERS_KEY, list);
  };

  const openLabelEditor = (key: string, emoji?: string) => {
    setEditingLabel({ key, emoji, value: labels[key] ?? '' });
  };

  const saveLabel = async (e?: FormEvent) => {
    e?.preventDefault();
    if (!editingLabel) return;
    const next = withStickerLabel(labels, editingLabel.key, editingLabel.value);
    setLabels(next);
    setEditingLabel(null);
    await repo.setMeta(STICKER_LABELS_KEY, next);
  };

  const clearLabel = async () => {
    if (!editingLabel) return;
    const next = withStickerLabel(labels, editingLabel.key, '');
    setLabels(next);
    setEditingLabel(null);
    await repo.setMeta(STICKER_LABELS_KEY, next);
  };

  const activeTgPackId = tab.startsWith('tg:') ? tab.slice(3) : null;
  const activeTgPack = activeTgPackId ? (tgPacks ?? []).find((p) => p.id === activeTgPackId) : undefined;
  const activeTgList = activeTgPackId ? (tgItems[activeTgPackId] ?? []) : [];

  // Unified cross-tab search results when a query is entered.
  const searchResults = useMemo(() => {
    if (!trimmedQuery) return null;
    const matchingEmojis = searchEmoji(trimmedQuery);
    const localSeen = new Set<string>();
    const localHits: FavoriteSticker[] = [];
    for (const s of [...favorites, ...recents]) {
      if (localSeen.has(s.id)) continue;
      if (matchesStickerQuery({ emoji: s.emoji, label: labels[s.id] }, trimmedQuery, matchingEmojis)) {
        localSeen.add(s.id);
        localHits.push(s);
      }
    }
    const tgSeen = new Set<string>();
    const tgHits: TelegramStickerItem[] = [];
    if (isLinkedTelegram && tgPacks) {
      for (const pack of tgPacks) {
        const items = tgItems[pack.id];
        if (!items) continue;
        for (const item of items) {
          if (tgSeen.has(item.fileId)) continue;
          if (matchesStickerQuery({ emoji: item.emoji, label: labels[item.fileId], packTitle: pack.title }, trimmedQuery, matchingEmojis)) {
            tgSeen.add(item.fileId);
            tgHits.push(item);
          }
        }
      }
    }
    return { localHits, tgHits };
  }, [trimmedQuery, favorites, recents, labels, isLinkedTelegram, tgPacks, tgItems]);

  return (
    <>
      <div ref={rootRef} className="sticker-picker" role="dialog" aria-label="Sticker picker">
        <div className="sticker-picker__bar">
          <div className="sticker-picker__tabs" role="tablist" aria-label="Sticker sections">
            <button
              type="button"
              role="tab"
              aria-selected={!trimmedQuery && tab === 'favorites'}
              aria-label="Favorites"
              title="Favorites"
              className={`sticker-picker__tab sticker-picker__tab--icon${!trimmedQuery && tab === 'favorites' ? ' is-active' : ''}`}
              onClick={() => {
                setQuery('');
                selectTab('favorites');
              }}
            >
              <Icon name="star" size={18} />
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={!trimmedQuery && tab === 'recent'}
              aria-label="Recent"
              title="Recent"
              className={`sticker-picker__tab sticker-picker__tab--icon${!trimmedQuery && tab === 'recent' ? ' is-active' : ''}`}
              onClick={() => {
                setQuery('');
                selectTab('recent');
              }}
            >
              <Icon name="clock" size={18} />
            </button>
            {isLinkedTelegram && tgLoading && (
              <span className="sticker-picker__tab sticker-picker__tab--loading" aria-live="polite" title="Loading Telegram sticker packs">
                …
              </span>
            )}
            {isLinkedTelegram &&
              (tgPacks ?? []).map((p) => (
                <TelegramPackTab
                  key={p.id}
                  pack={p}
                  active={!trimmedQuery && tab === `tg:${p.id}`}
                  onSelect={() => {
                    setQuery('');
                    selectTab(`tg:${p.id}`);
                  }}
                />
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

        <div className="sticker-picker__search">
          <input
            type="search"
            className="field__input sticker-picker__search-input"
            placeholder="Search…"
            aria-label="Search stickers"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <div className="sticker-picker__quick" role="group" aria-label="Quick emoji filters">
            {QUICK_EMOJIS.map((em) => {
              const active = trimmedQuery === em;
              return (
                <button
                  key={em}
                  type="button"
                  aria-pressed={active}
                  aria-label={`Filter by ${em}`}
                  title={`Filter by ${em}`}
                  className={`sticker-picker__quick-btn${active ? ' is-active' : ''}`}
                  onClick={() => setQuery(active ? '' : em)}
                >
                  {em}
                </button>
              );
            })}
          </div>
        </div>

        {editingLabel && (
          <form className="sticker-picker__label-bar" onSubmit={(e) => void saveLabel(e)}>
            <input
              type="text"
              className="field__input"
              placeholder={`Custom label${editingLabel.emoji ? ` for ${editingLabel.emoji}` : ''} (e.g. ok, cat)…`}
              aria-label="Sticker label"
              maxLength={80}
              autoFocus
              value={editingLabel.value}
              onChange={(e) => setEditingLabel((prev) => prev && { ...prev, value: e.target.value })}
            />
            <button type="submit" className="sticker-picker__label-btn sticker-picker__label-btn--save">
              Save
            </button>
            {labels[editingLabel.key] && (
              <button type="button" className="sticker-picker__label-btn" onClick={() => void clearLabel()}>
                Clear
              </button>
            )}
            <button type="button" className="icon-btn" aria-label="Cancel label edit" onClick={() => setEditingLabel(null)}>
              <Icon name="close" size={14} />
            </button>
          </form>
        )}

        <div ref={bodyRef} className="sticker-picker__body">
          {searchResults ? (
            searchResults.localHits.length > 0 || searchResults.tgHits.length > 0 ? (
              <>
                {searchResults.localHits.length > 0 && (
                  <>
                    {searchResults.tgHits.length > 0 && <div className="sticker-picker__pack-title">Saved &amp; Recent</div>}
                    <div className="sticker-picker__grid">
                      {searchResults.localHits.map((s) => (
                        <LocalStickerTile
                          key={s.id}
                          sticker={s}
                          favorite={isFavoriteSticker(favorites, s.id)}
                          label={labels[s.id]}
                          busy={busy}
                          onPick={() => void onSend({ kind: 'local', sticker: s })}
                          onToggleFavorite={() => void toggleFav(s)}
                          onEditLabel={() => openLabelEditor(s.id, s.emoji)}
                        />
                      ))}
                    </div>
                  </>
                )}
                {searchResults.tgHits.length > 0 && (
                  <>
                    <div className="sticker-picker__pack-title">Telegram packs</div>
                    <div className="sticker-picker__grid">
                      {searchResults.tgHits.map((item) => (
                        <TelegramStickerTile
                          key={item.fileId}
                          item={item}
                          label={labels[item.fileId]}
                          busy={busy}
                          onPick={() => void onSend({ kind: 'telegram', item })}
                          onEditLabel={() => openLabelEditor(item.fileId, item.emoji)}
                        />
                      ))}
                    </div>
                  </>
                )}
                {tgSearchLoading && <p className="sticker-picker__note">Searching remaining Telegram packs…</p>}
              </>
            ) : (
              <div className="sticker-picker__empty">
                <p>{tgSearchLoading ? 'Searching Telegram packs…' : `No stickers match “${trimmedQuery}”.`}</p>
                {!tgSearchLoading && <p className="sticker-picker__hint">Tip: hover or right-click any sticker to add a custom label.</p>}
              </div>
            )
          ) : (
            <>
              {tab === 'favorites' && (
                favorites.length ? (
                  <div className="sticker-picker__grid">
                    {favorites.map((s) => (
                      <LocalStickerTile
                        key={s.id}
                        sticker={s}
                        favorite
                        label={labels[s.id]}
                        busy={busy}
                        onPick={() => void onSend({ kind: 'local', sticker: s })}
                        onToggleFavorite={() => void toggleFav(s)}
                        onEditLabel={() => openLabelEditor(s.id, s.emoji)}
                      />
                    ))}
                  </div>
                ) : (
                  <div className="sticker-picker__empty">
                    <p>No favorite stickers yet.</p>
                    <button type="button" className="btn btn--ghost" onClick={() => setMaking(true)}>
                      Make a sticker from a photo
                    </button>
                  </div>
                )
              )}

              {tab === 'recent' && (
                recents.length ? (
                  <div className="sticker-picker__grid">
                    {recents.map((s) => (
                      <LocalStickerTile
                        key={s.id}
                        sticker={s}
                        favorite={isFavoriteSticker(favorites, s.id)}
                        label={labels[s.id]}
                        busy={busy}
                        onPick={() => void onSend({ kind: 'local', sticker: s })}
                        onToggleFavorite={() => void toggleFav(s)}
                        onEditLabel={() => openLabelEditor(s.id, s.emoji)}
                      />
                    ))}
                  </div>
                ) : (
                  <div className="sticker-picker__empty">
                    <p>Stickers you send appear here.</p>
                  </div>
                )
              )}

              {activeTgPackId && (
                tgPackLoading ? (
                  <div className="sticker-picker__empty"><p>Loading Telegram pack…</p></div>
                ) : activeTgList.length ? (
                  <>
                    {activeTgPack && <div className="sticker-picker__pack-title">{activeTgPack.title}</div>}
                    <div className="sticker-picker__grid">
                      {activeTgList.map((item) => (
                        <TelegramStickerTile
                          key={item.fileId}
                          item={item}
                          label={labels[item.fileId]}
                          busy={busy}
                          onPick={() => void onSend({ kind: 'telegram', item })}
                          onEditLabel={() => openLabelEditor(item.fileId, item.emoji)}
                        />
                      ))}
                    </div>
                    <p className="sticker-picker__note">Telegram packs stay in linked Telegram chats.</p>
                  </>
                ) : (
                  <div className="sticker-picker__empty"><p>This pack has no stickers.</p></div>
                )
              )}

              {isLinkedTelegram && tgError && !activeTgPackId && (
                <p className="sticker-picker__note">{tgError}</p>
              )}
            </>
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
