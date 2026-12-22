import { useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { quickNotesVault } from '../domain/access';
import { useBackToClose } from './backStack';
import { useEscapeToClose } from './useEscapeToClose';
import { STICKER_ANIMATION_MIME } from '../domain/content';
import { readSticker } from '../domain/stickerFile';
import {
  createStickerCollection,
  deleteStickerCollection,
  FAVORITE_STICKERS_KEY,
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
  readTelegramStickersEverywhere,
  recentStickers,
  renameStickerCollection,
  reorderFavoriteStickers,
  reorderStickerCollections,
  reorderStickerInCollection,
  STICKER_COLLECTIONS_KEY,
  STICKER_LABELS_KEY,
  TELEGRAM_STICKERS_EVERYWHERE_KEY,
  telegramStickerMatchesId,
  toggleFavoriteSticker,
  toggleStickerInCollection,
  upgradeBackedCollections,
  upgradeBackedStickerList,
  visibleSavedStickers,
  visibleStickerCollections,
  withStickerLabel,
  type FavoriteSticker,
  type StickerCollection,
} from '../domain/stickers';
import { useCards } from '../state/CardsContext';
import { saveStickerCollections, saveStickerFavorites, saveStickerLabels } from '../state/stickerSync';
import { useTelegramStatus } from '../telegram/status';
import type { TelegramStickerItem, TelegramStickerPack } from '../telegram/stickers';
import { AnimatedSticker } from './AnimatedSticker';
import { emojisIn } from '../domain/reactions';
import { EMOJI_GROUP_ICON, EMOJI_GROUPS, readRecentEmojis, rememberRecentEmoji, searchEmoji, searchEmojiEntries } from './emojiData';
import { Icon } from './Icon';
import { GifPickerPane } from './GifPickerPane';
import type { GifItem } from '../sync/protocol';
import { usePhotoUrl } from './editor/photo';
import { useWindowFocused } from './useWindowFocused';

export type PickedSticker =
  | { kind: 'local'; sticker: FavoriteSticker }
  | { kind: 'telegram'; item: TelegramStickerItem };

type Tab = 'favorites' | 'recent' | `col:${string}` | `tg:${string}`;
type PickerMode = 'emoji' | 'stickers' | 'gifs';

const PICKER_MODE_KEY = 'notes-app:picker-mode';

function readPickerMode(hasEmoji: boolean, hasGifs: boolean): PickerMode {
  try {
    const saved = localStorage.getItem(PICKER_MODE_KEY);
    if (saved === 'emoji' && hasEmoji) return 'emoji';
    if (saved === 'gifs' && hasGifs) return 'gifs';
    return 'stickers';
  } catch {
    return 'stickers';
  }
}

function savePickerMode(mode: PickerMode) {
  try {
    localStorage.setItem(PICKER_MODE_KEY, mode);
  } catch {
    // Ignore storage refusal.
  }
}

/** Common mood emoji chips beside the search box for one-tap filtering, matching Telegram's sticker search bar. */
const QUICK_EMOJIS = ['👍', '❤️', '😂', '😍', '🔥', '😢', '😡', '🤔', '🎉', '🙏', '😎', '😴'] as const;

const prefersReducedMotion = () => typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/** Session cache of attachment ID -> content fingerprint so pre-existing duplicate static stickers are collapsed once. */
const stickerDigestCache = new Map<string, string>();
/** Deduplicates in-flight Telegram sticker -> Google Drive backups per account + canonical sourceId. */
const inFlightDriveStickerBackups = new Set<string>();
/** Tracks legacy auto-backfill attempts per account + canonical sourceId so failures aren't loop-retried every pack load. */
const attemptedDriveStickerBackups = new Set<string>();

async function blobFingerprint(id: string, blob: Blob): Promise<string> {
  const cached = stickerDigestCache.get(id);
  if (cached) return cached;
  const buf = await blob.arrayBuffer();
  let digest: string;
  if (typeof crypto !== 'undefined' && crypto.subtle) {
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', buf));
    digest = Array.from(hash, (b) => b.toString(16).padStart(2, '0')).join('');
  } else {
    const bytes = new Uint8Array(buf);
    const head = Array.from(bytes.slice(0, 16)).join(',');
    const tail = Array.from(bytes.slice(-16)).join(',');
    digest = `${bytes.byteLength}:${head}:${tail}`;
  }
  stickerDigestCache.set(id, digest);
  return digest;
}

/** Tracks whether an element is strictly visible inside the picker viewport AND the window is focused. */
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
    const root = el.closest('.sticker-picker__body');
    const watch = new IntersectionObserver(([entry]) => setSeen(entry.isIntersecting), { root, rootMargin: '0px' });
    watch.observe(el);
    return () => watch.disconnect();
  }, [ref, enabled]);
  return seen && focused;
}

interface TileDragProps {
  draggable?: boolean;
  dropTarget?: boolean;
  onDragStart?: () => void;
  onDragOver?: () => void;
  onDragLeave?: () => void;
  onDrop?: () => void;
  onDragEnd?: () => void;
}

/** One tile for a local (favorite or recent) sticker — animates `.tgs` Lottie and `.webm` video stickers while visible. */
function LocalStickerTile({
  sticker,
  favorite,
  label,
  busy,
  drag,
  onPick,
  onToggleFavorite,
  onEditLabel,
}: {
  sticker: FavoriteSticker;
  favorite: boolean;
  label?: string;
  busy: boolean;
  drag?: TileDragProps;
  onPick: () => void;
  onToggleFavorite: () => void;
  onEditLabel: () => void;
}) {
  const btnRef = useRef<HTMLButtonElement>(null);
  const fallbackVideoRef = useRef<HTMLVideoElement>(null);
  const thumbId = sticker.isVideo && sticker.poster ? sticker.poster : sticker.id;
  const { url: thumbUrl } = usePhotoUrl(thumbId, sticker.isVideo && !sticker.poster ? undefined : 160);
  const visible = useVisible(btnRef, !!sticker.isVideo);
  const { url: videoUrl } = usePhotoUrl(visible && sticker.isVideo && !!sticker.poster ? sticker.id : '');
  const [videoPlaying, setVideoPlaying] = useState(false);

  useEffect(() => {
    if (!visible) setVideoPlaying(false);
  }, [visible]);

  useEffect(() => {
    const v = fallbackVideoRef.current;
    if (!v || prefersReducedMotion()) return;
    if (visible) void v.play().catch(() => undefined);
    else v.pause();
  }, [visible, thumbUrl]);

  const title = [label, sticker.emoji].filter(Boolean).join(' · ') || 'Send sticker';

  return (
    <div
      className={`sticker-tile${drag?.dropTarget ? ' is-drop-target' : ''}`}
      draggable={drag?.draggable}
      onDragStart={drag?.onDragStart}
      onDragOver={drag?.onDragOver ? (e) => { e.preventDefault(); drag.onDragOver!(); } : undefined}
      onDragLeave={drag?.onDragLeave}
      onDrop={drag?.onDrop ? (e) => { e.preventDefault(); drag.onDrop!(); } : undefined}
      onDragEnd={drag?.onDragEnd}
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
            <video ref={fallbackVideoRef} src={thumbUrl} muted playsInline loop autoPlay={visible} className="sticker-tile__img" />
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
        aria-label={label ? `Edit label "${label}"` : 'Organize sticker'}
        title={label ? `Label: ${label} (click to edit or add to collection)` : 'Label or add to collection'}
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
  favorite,
  label,
  busy,
  drag,
  onPick,
  onToggleFavorite,
  onEditLabel,
}: {
  item: TelegramStickerItem;
  favorite: boolean;
  label?: string;
  busy: boolean;
  drag?: TileDragProps;
  onPick: () => void;
  onToggleFavorite: () => void;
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
      className={`sticker-tile${drag?.dropTarget ? ' is-drop-target' : ''}`}
      draggable={drag?.draggable}
      onDragStart={drag?.onDragStart}
      onDragOver={drag?.onDragOver ? (e) => { e.preventDefault(); drag.onDragOver!(); } : undefined}
      onDragLeave={drag?.onDragLeave}
      onDrop={drag?.onDrop ? (e) => { e.preventDefault(); drag.onDrop!(); } : undefined}
      onDragEnd={drag?.onDragEnd}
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
        aria-label={label ? `Edit label "${label}"` : 'Organize sticker'}
        title={label ? `Label: ${label} (click to edit or add to collection)` : 'Label or add to collection'}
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

/** First visible grapheme (emoji or letter) as fallback cover for an empty custom collection tab. */
function firstSymbol(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) return '•';
  if (typeof Intl !== 'undefined' && 'Segmenter' in Intl) {
    const seg = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
    const first = seg.segment(trimmed)[Symbol.iterator]().next().value?.segment;
    if (first) return first.toUpperCase();
  }
  return Array.from(trimmed)[0]?.toUpperCase() || '•';
}

/** Icon-only tab button for a user-created sticker collection, showing its first sticker as the tab icon. */
function CustomCollectionTab({
  collection,
  tgItem,
  active,
  dropTarget,
  onDragStart,
  onDragOver,
  onDragLeave,
  onDrop,
  onDragEnd,
  onSelect,
}: {
  collection: StickerCollection;
  tgItem?: TelegramStickerItem;
  active: boolean;
  dropTarget?: boolean;
  onDragStart?: () => void;
  onDragOver?: () => void;
  onDragLeave?: () => void;
  onDrop?: () => void;
  onDragEnd?: () => void;
  onSelect: () => void;
}) {
  const first = collection.stickers[0];
  const firstIsDrive = Boolean(first && isDriveBackedSticker(first));
  const localThumbId = first && firstIsDrive ? (first.isVideo && first.poster ? first.poster : first.id) : '';
  const { url: localUrl } = usePhotoUrl(localThumbId, 96);
  const [tgUrl, setTgUrl] = useState<string | null>(null);

  useEffect(() => {
    if (!tgItem || firstIsDrive) {
      setTgUrl(null);
      return;
    }
    let alive = true;
    let objectUrl: string | null = null;
    void tgItem.downloadThumb().then((blob) => {
      if (!alive || !blob) return;
      objectUrl = URL.createObjectURL(blob);
      setTgUrl(objectUrl);
    });
    return () => {
      alive = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [tgItem, firstIsDrive]);

  const iconUrl = firstIsDrive ? localUrl : tgUrl;
  const fallback = first?.emoji || firstSymbol(collection.name);

  return (
    <button
      type="button"
      role="tab"
      aria-selected={active}
      aria-label={collection.name}
      className={`sticker-picker__tab sticker-picker__tab--pack${active ? ' is-active' : ''}${dropTarget ? ' is-drop-target' : ''}`}
      title={`${collection.name} (${collection.stickers.length})`}
      draggable
      onDragStart={onDragStart}
      onDragOver={(e) => {
        e.preventDefault();
        onDragOver?.();
      }}
      onDragLeave={onDragLeave}
      onDrop={(e) => {
        e.preventDefault();
        onDrop?.();
      }}
      onDragEnd={onDragEnd}
      onClick={onSelect}
    >
      {iconUrl ? (
        first && firstIsDrive && first.isVideo && !first.poster ? (
          <video src={iconUrl} muted playsInline className="sticker-picker__pack-icon" />
        ) : (
          <img src={iconUrl} alt="" className="sticker-picker__pack-icon" loading="lazy" />
        )
      ) : (
        <span className="sticker-picker__pack-fallback" aria-hidden="true">{fallback}</span>
      )}
    </button>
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
  onPickEmoji,
  onSendGif,
  onClose,
}: {
  vaultId: string | undefined;
  busy: boolean;
  onSend: (picked: PickedSticker) => Promise<void>;
  /** Inserts an emoji at the cursor in the composer; when provided, shows the unified Emoji | Stickers | GIFs switcher. */
  onPickEmoji?: (emoji: string) => void;
  /** Downloads and sends a GIF from the GIFs tab as a looping `look: 'gif'` media entry. */
  onSendGif?: (gif: GifItem) => Promise<boolean>;
  onClose: () => void;
}) {
  const { index, vaults, repo, drafts, photos, accountId, locked } = useCards();
  const rootRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const emojiBodyRef = useRef<HTMLDivElement>(null);
  const pickedTabManually = useRef(false);
  const [mode, setMode] = useState<PickerMode>(() => readPickerMode(!!onPickEmoji, !!onSendGif));
  const [emojiSearchOpen, setEmojiSearchOpen] = useState(false);
  const [emojiQuery, setEmojiQuery] = useState('');
  const [emojiGroup, setEmojiGroup] = useState<string>('recent');
  const [recentEmojis, setRecentEmojis] = useState<string[]>(() => readRecentEmojis());
  const [favorites, setFavorites] = useState<FavoriteSticker[]>([]);
  const [collections, setCollections] = useState<StickerCollection[]>([]);
  const [favsLoaded, setFavsLoaded] = useState(false);
  const [labels, setLabels] = useState<Record<string, string>>({});
  const [editing, setEditing] = useState<Omit<FavoriteSticker, 'addedAt'> | null>(null);
  const [labelEditing, setLabelEditing] = useState(false);
  const [labelDraft, setLabelDraft] = useState('');
  const [newColOpen, setNewColOpen] = useState(false);
  const [newColName, setNewColName] = useState('');
  const [renamingCol, setRenamingCol] = useState<{ id: string; value: string } | null>(null);
  const [draggingCol, setDraggingCol] = useState<string | null>(null);
  const [dropCol, setDropCol] = useState<string | null>(null);
  const [draggingTile, setDraggingTile] = useState<string | null>(null);
  const [dropTile, setDropTile] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>('favorites');
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState('');

  // Telegram packs appear in linked Telegram chats, or in every space when the user opts in via Settings -> Stickers.
  const tgStatus = useTelegramStatus(accountId);
  const tgConnected = tgStatus.kind === 'on' || tgStatus.kind === 'starting';
  const tgProblemMessage = tgStatus.kind === 'problem' ? tgStatus.message : '';
  const [tgEverywhere, setTgEverywhere] = useState(false);
  const [tgPacks, setTgPacks] = useState<TelegramStickerPack[] | null>(null);
  const [tgFaved, setTgFaved] = useState<TelegramStickerItem[]>([]);
  const [tgLoading, setTgLoading] = useState(false);
  const [tgError, setTgError] = useState<string | null>(null);
  const [tgPacksReload, setTgPacksReload] = useState(0);
  const forcePacksRefreshRef = useRef(false);
  const [tgItems, setTgItems] = useState<Record<string, TelegramStickerItem[]>>({});
  const [tgPackError, setTgPackError] = useState<Record<string, boolean>>({});
  const [tgPackRetry, setTgPackRetry] = useState<Record<string, number>>({});
  const [loadingPackId, setLoadingPackId] = useState<string | null>(null);
  const [tgSearchLoading, setTgSearchLoading] = useState(false);

  const activeVault = vaultId ? vaults.find((v) => v.id === vaultId) : undefined;
  const tgChatId = activeVault?.chat?.telegram?.chat;
  const isTelegramSpace = Boolean(tgChatId);
  // Saved Drive-backed Telegram favorites/collections work even on devices not linked to Telegram.
  const allowSavedTelegramStickers = isTelegramSpace || tgEverywhere;
  const allowTelegramStickers = isTelegramSpace || (tgEverywhere && (tgConnected || tgStatus.kind === 'problem'));

  const rawRecents = useMemo(() => recentStickers(index.live, accountId, locked), [index.live, accountId, locked]);
  const [dedupedRecentIds, setDedupedRecentIds] = useState<Set<string> | null>(null);

  // Content-hash deduplication for older sent/imported stickers already cached on this device that predate `stickerKey` / `tgFileId`.
  useEffect(() => {
    if (mode !== 'stickers' || rawRecents.length < 2) {
      setDedupedRecentIds(null);
      return;
    }
    let alive = true;
    void (async () => {
      const seenHashes = new Set<string>();
      const drop = new Set<string>();
      for (const s of rawRecents) {
        const blobId = s.motionId ?? s.id;
        let fp = stickerDigestCache.get(blobId);
        if (!fp) {
          const blob = await photos.cachedBlob(blobId).catch(() => null);
          if (!alive) return;
          if (blob) fp = await blobFingerprint(blobId, blob);
        }
        if (!alive) return;
        if (fp) {
          if (seenHashes.has(fp)) drop.add(s.id);
          else seenHashes.add(fp);
        }
      }
      if (alive) setDedupedRecentIds(drop.size ? drop : null);
    })();
    return () => {
      alive = false;
    };
  }, [mode, rawRecents, photos]);

  const recents = useMemo(
    () => (dedupedRecentIds ? rawRecents.filter((s) => !dedupedRecentIds.has(s.id)) : rawRecents),
    [rawRecents, dedupedRecentIds],
  );

  const selectTab = (next: Tab) => {
    pickedTabManually.current = true;
    setTab(next);
    if (bodyRef.current) bodyRef.current.scrollTop = 0;
  };

  // Always start at the top when switching tabs or changing the search/mood filter.
  useLayoutEffect(() => {
    if (bodyRef.current) bodyRef.current.scrollTop = 0;
  }, [tab, query, mode]);

  useLayoutEffect(() => {
    if (emojiBodyRef.current) emojiBodyRef.current.scrollTop = 0;
  }, [emojiQuery, mode]);

  const switchMode = (next: PickerMode) => {
    setMode(next);
    savePickerMode(next);
  };

  const pickEmoji = (emoji: string) => {
    setRecentEmojis(rememberRecentEmoji(emoji));
    onPickEmoji?.(emoji);
  };

  const jumpEmojiGroup = (groupId: string) => {
    setEmojiQuery('');
    setEmojiGroup(groupId);
    requestAnimationFrame(() => {
      const target = emojiBodyRef.current?.querySelector<HTMLElement>(`[data-emoji-group="${CSS.escape(groupId)}"]`);
      if (target && emojiBodyRef.current) {
        emojiBodyRef.current.scrollTop = Math.max(0, target.offsetTop - 4);
      }
    });
  };

  const trimmedEmojiQuery = emojiQuery.trim();
  const emojiMatches = useMemo(() => {
    if (!trimmedEmojiQuery) return null;
    const direct = emojisIn(trimmedEmojiQuery);
    const byWord = searchEmojiEntries(trimmedEmojiQuery);
    const seen = new Set<string>();
    const out: { char: string; title: string }[] = [];
    for (const c of direct) {
      if (seen.has(c)) continue;
      seen.add(c);
      out.push({ char: c, title: c });
    }
    for (const e of byWord) {
      if (seen.has(e.char)) continue;
      seen.add(e.char);
      out.push({ char: e.char, title: e.words.split(' ')[0] || e.char });
    }
    return out;
  }, [trimmedEmojiQuery]);

  useEffect(() => {
    let alive = true;
    const loadMeta = (initial: boolean) =>
      void Promise.all([
        repo.getMeta(FAVORITE_STICKERS_KEY),
        repo.getMeta(STICKER_LABELS_KEY),
        repo.getMeta(STICKER_COLLECTIONS_KEY),
        repo.getMeta(TELEGRAM_STICKERS_EVERYWHERE_KEY),
      ]).then(([rawFavs, rawLabels, rawCols, rawTgEverywhere]) => {
        if (!alive) return;
        const favs = readFavoriteStickers(rawFavs);
        setFavorites(favs);
        setLabels(readStickerLabels(rawLabels));
        setCollections(readStickerCollections(rawCols));
        const draftTg = drafts.get('stickers', 'tgEverywhere');
        setTgEverywhere(readTelegramStickersEverywhere(draftTg !== undefined ? draftTg : rawTgEverywhere));
        setFavsLoaded(true);
        if (initial && !pickedTabManually.current && !favs.length && recents.length && !tgConnected) setTab('recent');
      });
    loadMeta(true);
    const unsub = repo.subscribeMeta(() => loadMeta(false));
    const unsubDrafts = drafts.subscribe((kind) => {
      if (kind === 'stickers') loadMeta(false);
    });
    return () => {
      alive = false;
      unsub();
      unsubDrafts();
    };
  }, [repo, drafts]);

  // Clear per-pack state whenever the signed-in Notes account changes or Telegram packs are disabled.
  useEffect(() => {
    setTgItems({});
    setTgPackError({});
    setTgPackRetry({});
    setLoadingPackId(null);
  }, [accountId, allowTelegramStickers]);

  // Load installed Telegram sticker packs + Telegram faved stickers lazily whenever allowed in this space.
  // Re-runs when Telegram transitions from `starting` -> `on` or when the user taps Try again.
  useEffect(() => {
    let alive = true;
    setTgError(null);
    if (!allowTelegramStickers) {
      setTgPacks(null);
      setTgFaved([]);
      setTgLoading(false);
      return;
    }
    if (tgStatus.kind === 'starting') {
      setTgLoading(true);
      void import('../telegram/stickers').then((mod) => {
        if (!alive) return;
        const cachedPacks = mod.cachedTelegramStickerPacks(accountId);
        const cachedFaved = mod.cachedTelegramFavedStickers(accountId);
        if (cachedPacks) setTgPacks(cachedPacks);
        if (cachedFaved) setTgFaved(cachedFaved);
      });
      return () => {
        alive = false;
      };
    }
    if (tgStatus.kind === 'problem') {
      setTgPacks([]);
      setTgFaved([]);
      setTgItems({});
      setTgPackError({});
      setLoadingPackId(null);
      setTgLoading(false);
      setTgError(tgProblemMessage || 'Can’t reach Telegram right now.');
      return;
    }
    if (tgStatus.kind !== 'on') {
      setTgPacks([]);
      setTgFaved([]);
      setTgItems({});
      setTgPackError({});
      setLoadingPackId(null);
      setTgLoading(false);
      if (isTelegramSpace) setTgError('Connect Telegram in Settings → Your data to load your sticker packs.');
      return;
    }
    const forceRefresh = forcePacksRefreshRef.current;
    forcePacksRefreshRef.current = false;
    setTgLoading(true);
    void (async () => {
      try {
        const mod = await import('../telegram/stickers');
        const cachedPacks = forceRefresh ? null : mod.cachedTelegramStickerPacks(accountId);
        const cachedFaved = forceRefresh ? null : mod.cachedTelegramFavedStickers(accountId);
        if (cachedPacks && cachedFaved && alive) {
          setTgPacks(cachedPacks);
          setTgFaved(cachedFaved);
          setTgLoading(false);
          return;
        }
        const [packs, faved] = await Promise.all([
          cachedPacks ? Promise.resolve(cachedPacks) : mod.listTelegramStickerPacks(accountId, forceRefresh),
          cachedFaved ? Promise.resolve(cachedFaved) : mod.listTelegramFavedStickers(accountId, forceRefresh).catch(() => []),
        ]);
        if (!alive) return;
        setTgPacks(packs ?? []);
        setTgFaved(faved ?? []);
        if (packs === null && isTelegramSpace) setTgError('Connect Telegram in Settings → Your data to load your sticker packs.');
      } catch (err) {
        console.warn('Telegram stickers:', err);
        if (alive) {
          setTgPacks([]);
          setTgError('Couldn’t load Telegram sticker packs right now.');
        }
      } finally {
        if (alive) setTgLoading(false);
      }
    })();
    return () => {
      alive = false;
    };
  }, [allowTelegramStickers, isTelegramSpace, tgStatus.kind, tgProblemMessage, tgPacksReload, accountId]);

  const tgMatchesSaved = (item: TelegramStickerItem, saved: Pick<FavoriteSticker, 'id' | 'sourceId'>): boolean =>
    telegramStickerMatchesId(item, saved.id) || (saved.sourceId ? telegramStickerMatchesId(item, saved.sourceId) : false);

  const shownFavorites = useMemo(() => visibleSavedStickers(favorites, allowSavedTelegramStickers), [favorites, allowSavedTelegramStickers]);
  const shownCollections = useMemo(() => visibleStickerCollections(collections, allowSavedTelegramStickers), [collections, allowSavedTelegramStickers]);
  const extraTgFaved = useMemo(
    () =>
      allowTelegramStickers
        ? tgFaved.filter((item) => !shownFavorites.some((f) => tgMatchesSaved(item, f)))
        : [],
    [allowTelegramStickers, tgFaved, shownFavorites],
  );

  // Reset any stale Telegram pack tab if Telegram disconnects, becomes disallowed here, or the pack disappears.
  useEffect(() => {
    if (!tab.startsWith('tg:')) return;
    if (!allowTelegramStickers || (tgStatus.kind !== 'on' && tgStatus.kind !== 'starting')) {
      setTab('favorites');
      return;
    }
    if (tgPacks !== null && !tgLoading && !tgPacks.some((p) => p.id === tab.slice(3))) {
      setTab('favorites');
    }
  }, [tab, allowTelegramStickers, tgStatus.kind, tgPacks, tgLoading]);

  // If Favorites & Recent are empty and Telegram packs are enabled here, jump right to the first Telegram pack once loaded.
  useEffect(() => {
    if (pickedTabManually.current || !favsLoaded || tgLoading || shownFavorites.length > 0 || extraTgFaved.length > 0 || recents.length > 0) return;
    if (allowTelegramStickers && tgPacks && tgPacks.length > 0 && tab === 'favorites') {
      setTab(`tg:${tgPacks[0].id}`);
    }
  }, [favsLoaded, tgLoading, shownFavorites.length, extraTgFaved.length, recents.length, allowTelegramStickers, tgPacks, tab]);

  // Load stickers for the selected Telegram pack on demand.
  const activePackRetryCount = tab.startsWith('tg:') ? (tgPackRetry[tab.slice(3)] ?? 0) : 0;
  useEffect(() => {
    if (!tab.startsWith('tg:') || !tgPacks) {
      setLoadingPackId(null);
      return;
    }
    const packId = tab.slice(3);
    if (tgItems[packId]) {
      setLoadingPackId((cur) => (cur === packId ? null : cur));
      return;
    }
    const pack = tgPacks.find((p) => p.id === packId);
    if (!pack) {
      setLoadingPackId(null);
      return;
    }
    let alive = true;
    const forcePackRefresh = activePackRetryCount > 0;
    setLoadingPackId(packId);
    setTgPackError((prev) => (prev[packId] ? { ...prev, [packId]: false } : prev));
    void import('../telegram/stickers')
      .then(({ loadTelegramStickerPack }) => loadTelegramStickerPack(accountId, pack, forcePackRefresh))
      .then((items) => {
        if (alive) setTgItems((prev) => ({ ...prev, [packId]: items }));
      })
      .catch((err) => {
        console.warn('Telegram sticker pack:', err);
        if (alive) setTgPackError((prev) => ({ ...prev, [packId]: true }));
      })
      .finally(() => {
        if (alive) setLoadingPackId((cur) => (cur === packId ? null : cur));
      });
    return () => {
      alive = false;
      setLoadingPackId((cur) => (cur === packId ? null : cur));
    };
  }, [tab, tgPacks, tgItems, activePackRetryCount, accountId]);

  // When searching with Telegram packs available, lazily load any unloaded packs so search covers EVERY installed pack.
  const trimmedQuery = query.trim();
  useEffect(() => {
    if (!trimmedQuery || !allowTelegramStickers || !tgPacks?.length) return;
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
          batch.map(async (p) => [p.id, await loadTelegramStickerPack(accountId, p).catch(() => null)] as const),
        );
        if (!alive) return;
        setTgItems((prev) => {
          const next = { ...prev };
          for (const [id, items] of loaded) {
            if (items !== null) next[id] = items;
          }
          return next;
        });
      }
      if (alive) setTgSearchLoading(false);
    })();
    return () => {
      alive = false;
      setTgSearchLoading(false);
    };
  }, [trimmedQuery, allowTelegramStickers, tgPacks, accountId]);

  // Lazily load any Telegram packs referenced by saved Telegram favorites or custom collections.
  const referencedTgPackIds = useMemo(() => {
    if (!allowTelegramStickers || !tgPacks?.length) return '';
    const ids = new Set<string>();
    for (const s of favorites) if (s.tgPackId && !tgItems[s.tgPackId]) ids.add(s.tgPackId);
    for (const c of collections) {
      for (const s of c.stickers) if (s.tgPackId && !tgItems[s.tgPackId]) ids.add(s.tgPackId);
    }
    return [...ids].sort().join(',');
  }, [allowTelegramStickers, tgPacks, favorites, collections, tgItems]);

  useEffect(() => {
    if (!referencedTgPackIds || !tgPacks) return;
    const needed = referencedTgPackIds
      .split(',')
      .map((id) => tgPacks.find((p) => p.id === id))
      .filter((p): p is TelegramStickerPack => !!p);
    if (!needed.length) return;
    let alive = true;
    void (async () => {
      const { loadTelegramStickerPack } = await import('../telegram/stickers');
      for (let i = 0; i < needed.length && alive; i += 3) {
        const batch = needed.slice(i, i + 3);
        const loaded = await Promise.all(
          batch.map(async (p) => [p.id, await loadTelegramStickerPack(accountId, p).catch(() => null)] as const),
        );
        if (!alive) return;
        setTgItems((prev) => {
          const next = { ...prev };
          for (const [id, items] of loaded) {
            if (items !== null) next[id] = items;
          }
          return next;
        });
      }
    })();
    return () => {
      alive = false;
    };
  }, [referencedTgPackIds, tgPacks, accountId]);

  // Prevent wheel/trackpad scrolling inside the picker from chaining to the background page — including at scroll
  // boundaries, on short/empty tabs, or when scrolling over the tab bar, search row, manage bar, or mode switcher.
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const onWheel = (e: WheelEvent) => {
      if (e.ctrlKey) return;
      const target = e.target instanceof Element ? e.target : null;

      const hStrip = target?.closest<HTMLElement>('.sticker-picker__tabs, .sticker-picker__quick');
      if (hStrip) {
        const maxX = hStrip.scrollWidth - hStrip.clientWidth;
        if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
          const atLeft = e.deltaX < 0 && hStrip.scrollLeft <= 0;
          const atRight = e.deltaX > 0 && hStrip.scrollLeft >= maxX - 1;
          if (maxX <= 1 || atLeft || atRight) e.preventDefault();
          return;
        }
        if (maxX > 1 && e.deltaY !== 0) hStrip.scrollLeft += e.deltaY;
        e.preventDefault();
        return;
      }

      const body = target?.closest<HTMLElement>('.sticker-picker__body, .sticker-picker__sheet-list');
      if (!body) {
        e.preventDefault();
        return;
      }
      const maxY = body.scrollHeight - body.clientHeight;
      if (maxY <= 1) {
        e.preventDefault();
        return;
      }
      const atTop = e.deltaY < 0 && body.scrollTop <= 0;
      const atBottom = e.deltaY > 0 && body.scrollTop >= maxY - 1;
      if (atTop || atBottom || (e.deltaY === 0 && e.deltaX !== 0)) {
        e.preventDefault();
      }
    };
    root.addEventListener('wheel', onWheel, { passive: false });
    return () => root.removeEventListener('wheel', onWheel);
  }, []);

  const closeSearch = () => {
    setSearchOpen(false);
    setQuery('');
  };

  const closeEmojiSearch = () => {
    setEmojiSearchOpen(false);
    setEmojiQuery('');
  };

  const closeManage = () => {
    setEditing(null);
    setLabelEditing(false);
    setLabelDraft('');
    setNewColOpen(false);
    setNewColName('');
  };

  const stepBack = () => {
    if (labelEditing) setLabelEditing(false);
    else if (newColOpen) {
      setNewColOpen(false);
      setNewColName('');
    } else if (editing) closeManage();
    else if (renamingCol) setRenamingCol(null);
    else if (mode === 'emoji' && emojiSearchOpen) closeEmojiSearch();
    else if (mode === 'stickers' && searchOpen) closeSearch();
    else onClose();
  };
  useBackToClose(onClose);
  useBackToClose(closeSearch, mode === 'stickers' && searchOpen);
  useBackToClose(closeEmojiSearch, mode === 'emoji' && emojiSearchOpen);
  useBackToClose(() => setRenamingCol(null), !!renamingCol);
  useBackToClose(closeManage, !!editing);
  useBackToClose(() => {
    setNewColOpen(false);
    setNewColName('');
  }, newColOpen);
  useBackToClose(() => setLabelEditing(false), labelEditing);
  useEscapeToClose(stepBack);

  // Close on outside click.
  useEffect(() => {
    const onDown = (e: PointerEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest('.composer')) return;
      if (rootRef.current && !rootRef.current.contains(target)) onClose();
    };
    document.addEventListener('pointerdown', onDown);
    return () => {
      document.removeEventListener('pointerdown', onDown);
    };
  }, [onClose]);

  const tgMatchesId = telegramStickerMatchesId;

  const tgLabelOf = (item: TelegramStickerItem): string | undefined =>
    labels[item.uniqueId] ?? labels[item.fileId] ?? labels[item.docId] ?? labels[`tg:${item.docId}`];

  const isTgItemFav = (item: TelegramStickerItem): boolean =>
    favorites.some((f) => tgMatchesSaved(item, f)) ||
    tgFaved.some((f) => tgMatchesId(item, f.uniqueId));

  const tgDescriptor = (item: TelegramStickerItem, packId?: string): Omit<FavoriteSticker, 'addedAt'> => ({
    id: item.uniqueId,
    sourceId: `tg:${item.docId}`,
    tgPackId: packId || item.packId || 'faved',
    ...(item.emoji ? { emoji: item.emoji } : {}),
    ...(item.sourceType === 'video' ? { isVideo: true } : {}),
  });

  const findTgItem = (id: string, packId?: string): TelegramStickerItem | undefined => {
    const favedHit = tgFaved.find((x) => tgMatchesId(x, id));
    if (favedHit) return favedHit;
    if (packId && tgItems[packId]) {
      const hit = tgItems[packId].find((x) => tgMatchesId(x, id));
      if (hit) return hit;
    }
    for (const list of Object.values(tgItems)) {
      const hit = list.find((x) => tgMatchesId(x, id));
      if (hit) return hit;
    }
    return undefined;
  };

  const toggleFav = async (item: Omit<FavoriteSticker, 'addedAt'>) => {
    const { list } = toggleFavoriteSticker(favorites, item);
    setFavorites(list);
    await saveStickerFavorites(repo, drafts, list);
  };

  /** Backs up a starred/collected Telegram sticker once to Google Drive so devices without Telegram can display and send it. */
  const backupTelegramItemToDrive = async (item: TelegramStickerItem) => {
    const sourceId = `tg:${item.docId}`;
    const dedupKey = `${accountId}:${sourceId}`;
    if (!accountId || inFlightDriveStickerBackups.has(dedupKey)) return;

    inFlightDriveStickerBackups.add(dedupKey);
    try {
      // Reuse an existing Drive-backed copy from Favorites or Collections before uploading a duplicate to Drive.
      const [preFavsRaw, preColsRaw] = await Promise.all([
        repo.getMeta(FAVORITE_STICKERS_KEY),
        repo.getMeta(STICKER_COLLECTIONS_KEY),
      ]);
      const preFavs = readFavoriteStickers(preFavsRaw);
      const preCols = readStickerCollections(preColsRaw);
      const existingBacked =
        preFavs.find((s) => s.driveBacked && (s.sourceId === sourceId || s.id === sourceId)) ??
        preCols.flatMap((c) => c.stickers).find((s) => s.driveBacked && (s.sourceId === sourceId || s.id === sourceId));
      if (existingBacked) {
        const favUp = upgradeBackedStickerList(preFavs, sourceId, existingBacked);
        if (favUp.changed) {
          setFavorites(favUp.list);
          await saveStickerFavorites(repo, drafts, favUp.list);
        }
        const colUp = upgradeBackedCollections(preCols, sourceId, existingBacked);
        if (colUp.changed) {
          setCollections(colUp.list);
          await saveStickerCollections(repo, drafts, colUp.list);
        }
        return;
      }

      const reusableVault =
        vaults.find((v) => v.id === quickNotesVault(vaults, accountId)?.id && v.lock === 'none' && !locked.has(v.id))?.id ??
        vaults.find((v) => (!v.role || v.role === 'owner') && v.lock === 'none' && !locked.has(v.id))?.id ??
        vaults.find((v) => (!v.role || v.role === 'owner') && !locked.has(v.id))?.id;
      if (!reusableVault) return;

      const full = await item.downloadFull();
      if (!full) return;
      let backed: Pick<FavoriteSticker, 'id' | 'motionId' | 'isVideo' | 'poster'> | null = null;
      if (item.sourceType === 'animated') {
        const json = await readSticker(full);
        const drawn = json ? await import('./stickerAnimation').then(({ stickerStill }) => stickerStill(json)).catch(() => null) : null;
        const still = drawn ?? (await item.downloadThumb());
        if (!still) return;
        const motionVideo = new File([full], 'sticker.tgs', { type: STICKER_ANIMATION_MIME });
        const added = await photos.addBlock('photo', new File([still], 'Sticker.webp', { type: still.type || 'image/webp' }), reusableVault, { motionVideo });
        const id = typeof added.node.attrs?.id === 'string' ? added.node.attrs.id : '';
        const motion = added.node.attrs?.motion as { id?: string } | undefined;
        if (!id) return;
        backed = { id, ...(motion?.id ? { motionId: motion.id } : {}) };
      } else if (item.sourceType === 'video') {
        const added = await photos.addBlock('video', new File([full], 'Sticker.webm', { type: item.mime || 'video/webm' }), reusableVault);
        const id = typeof added.node.attrs?.id === 'string' ? added.node.attrs.id : '';
        const poster = typeof added.node.attrs?.poster === 'string' && added.node.attrs.poster ? added.node.attrs.poster : undefined;
        if (!id) return;
        backed = { id, isVideo: true, ...(poster ? { poster } : {}) };
      } else {
        const added = await photos.addBlock('photo', new File([full], 'Sticker.webp', { type: item.mime || 'image/webp' }), reusableVault);
        const id = typeof added.node.attrs?.id === 'string' ? added.node.attrs.id : '';
        if (!id) return;
        backed = { id };
      }

      const [latestFavsRaw, latestColsRaw] = await Promise.all([
        repo.getMeta(FAVORITE_STICKERS_KEY),
        repo.getMeta(STICKER_COLLECTIONS_KEY),
      ]);
      const favUp = upgradeBackedStickerList(readFavoriteStickers(latestFavsRaw), sourceId, backed);
      if (favUp.changed) {
        setFavorites(favUp.list);
        await saveStickerFavorites(repo, drafts, favUp.list);
      }
      const colUp = upgradeBackedCollections(readStickerCollections(latestColsRaw), sourceId, backed);
      if (colUp.changed) {
        setCollections(colUp.list);
        await saveStickerCollections(repo, drafts, colUp.list);
      }
    } catch (err) {
      console.warn('Sticker Drive backup:', err);
    } finally {
      inFlightDriveStickerBackups.delete(dedupKey);
    }
  };

  // Quietly back up any legacy unbacked Telegram favorites/collections to Google Drive once per session when live Telegram loads them.
  useEffect(() => {
    if (mode !== 'stickers' || !allowTelegramStickers || tgStatus.kind !== 'on' || !accountId) return;
    let alive = true;
    const unbacked: { s: FavoriteSticker; item: TelegramStickerItem }[] = [];
    const seen = new Set<string>();
    const consider = (s: FavoriteSticker) => {
      if (!s.tgPackId || s.driveBacked) return;
      const key = s.sourceId || s.id;
      const attemptKey = `${accountId}:${key}`;
      if (seen.has(key) || attemptedDriveStickerBackups.has(attemptKey)) return;
      const item = findTgItem(key, s.tgPackId);
      if (!item) return;
      seen.add(key);
      attemptedDriveStickerBackups.add(attemptKey);
      unbacked.push({ s, item });
    };
    for (const s of favorites) consider(s);
    for (const c of collections) for (const s of c.stickers) consider(s);
    if (unbacked.length === 0) return;

    void (async () => {
      for (const { item } of unbacked) {
        if (!alive) return;
        await backupTelegramItemToDrive(item);
      }
    })();
    return () => {
      alive = false;
    };
  }, [mode, allowTelegramStickers, tgStatus.kind, accountId, favorites, collections, tgFaved, tgItems]);

  const toggleTgFav = async (item: TelegramStickerItem, packId?: string) => {
    const inLocal = favorites.find((f) => tgMatchesSaved(item, f));
    const inTg = tgFaved.some((f) => tgMatchesId(item, f.uniqueId));
    if (inLocal || inTg) {
      if (inLocal) {
        const next = favorites.filter((f) => !tgMatchesSaved(item, f));
        setFavorites(next);
        await saveStickerFavorites(repo, drafts, next);
      }
      if (inTg) {
        setTgFaved((prev) => prev.filter((f) => !tgMatchesId(item, f.uniqueId)));
        void import('../telegram/stickers').then(({ setTelegramStickerFaved }) => setTelegramStickerFaved(accountId, item, false));
      }
      return;
    }
    const desc = tgDescriptor(item, packId);
    const { list } = toggleFavoriteSticker(favorites, desc);
    setFavorites(list);
    await saveStickerFavorites(repo, drafts, list);
    void backupTelegramItemToDrive(item);
  };

  const toggleInCollection = async (collectionId: string, item: Omit<FavoriteSticker, 'addedAt'>) => {
    const { list, added } = toggleStickerInCollection(collections, collectionId, item);
    setCollections(list);
    await saveStickerCollections(repo, drafts, list);
    if (added && item.tgPackId && !item.driveBacked) {
      const liveItem = findTgItem(item.sourceId || item.id, item.tgPackId);
      if (liveItem) void backupTelegramItemToDrive(liveItem);
    }
  };

  const addNewCollection = async (e?: FormEvent) => {
    e?.preventDefault();
    const name = newColName.trim();
    if (!name) return;
    const { list, collection } = createStickerCollection(collections, name, editing ?? undefined);
    if (!collection) return;
    setCollections(list);
    setNewColName('');
    setNewColOpen(false);
    await saveStickerCollections(repo, drafts, list);
    if (editing?.tgPackId && !editing.driveBacked) {
      const liveItem = findTgItem(editing.sourceId || editing.id, editing.tgPackId);
      if (liveItem) void backupTelegramItemToDrive(liveItem);
    }
  };

  const saveCollectionRename = async (e?: FormEvent) => {
    e?.preventDefault();
    if (!renamingCol) return;
    const next = renameStickerCollection(collections, renamingCol.id, renamingCol.value);
    setCollections(next);
    setRenamingCol(null);
    await saveStickerCollections(repo, drafts, next);
  };

  const removeCollection = async (id: string) => {
    const next = deleteStickerCollection(collections, id);
    setCollections(next);
    if (tab === `col:${id}`) setTab('favorites');
    if (renamingCol?.id === id) setRenamingCol(null);
    await saveStickerCollections(repo, drafts, next);
  };

  const shiftCollection = async (id: string, delta: -1 | 1) => {
    const next = moveStickerCollection(collections, id, delta);
    setCollections(next);
    await saveStickerCollections(repo, drafts, next);
  };

  const dropCollectionOn = async (fromId: string, toId: string) => {
    setDraggingCol(null);
    setDropCol(null);
    if (fromId === toId) return;
    const next = reorderStickerCollections(collections, fromId, toId);
    setCollections(next);
    await saveStickerCollections(repo, drafts, next);
  };

  const shiftActiveSticker = async (stickerId: string, delta: -1 | 1) => {
    if (activeCollection) {
      const next = moveStickerInCollection(collections, activeCollection.id, stickerId, delta);
      setCollections(next);
      await saveStickerCollections(repo, drafts, next);
    } else if (tab === 'favorites') {
      const next = moveFavoriteSticker(favorites, stickerId, delta);
      setFavorites(next);
      await saveStickerFavorites(repo, drafts, next);
    }
  };

  const dropStickerOn = async (fromId: string, toId: string) => {
    setDraggingTile(null);
    setDropTile(null);
    if (fromId === toId) return;
    if (activeCollection) {
      const next = reorderStickerInCollection(collections, activeCollection.id, fromId, toId);
      setCollections(next);
      await saveStickerCollections(repo, drafts, next);
    } else if (tab === 'favorites') {
      const next = reorderFavoriteStickers(favorites, fromId, toId);
      setFavorites(next);
      await saveStickerFavorites(repo, drafts, next);
    }
  };

  const tileDrag = (stickerId: string): TileDragProps => ({
    draggable: true,
    dropTarget: dropTile === stickerId && draggingTile !== stickerId,
    onDragStart: () => setDraggingTile(stickerId),
    onDragOver: () => {
      if (draggingTile && draggingTile !== stickerId) setDropTile(stickerId);
    },
    onDragLeave: () => {
      if (dropTile === stickerId) setDropTile(null);
    },
    onDrop: () => {
      if (draggingTile) void dropStickerOn(draggingTile, stickerId);
    },
    onDragEnd: () => {
      setDraggingTile(null);
      setDropTile(null);
    },
  });

  const labelKeyOf = (s: Pick<FavoriteSticker, 'id' | 'sourceId'>): string => s.sourceId || s.id;
  const labelOfSaved = (s: Pick<FavoriteSticker, 'id' | 'sourceId'>): string | undefined =>
    (s.sourceId ? labels[s.sourceId] : undefined) ?? labels[s.id];

  const openManage = (item: Omit<FavoriteSticker, 'addedAt'>) => {
    setEditing(item);
    setLabelEditing(false);
    setLabelDraft(labelOfSaved(item) ?? '');
    setNewColOpen(false);
    setNewColName('');
  };

  const saveLabel = async (e?: FormEvent) => {
    e?.preventDefault();
    if (!editing) return;
    const key = labelKeyOf(editing);
    let next = withStickerLabel(labels, key, labelDraft);
    if (editing.id !== key && next[editing.id]) next = withStickerLabel(next, editing.id, '');
    setLabels(next);
    setLabelEditing(false);
    await saveStickerLabels(repo, drafts, next);
  };

  const clearLabel = async () => {
    if (!editing) return;
    const key = labelKeyOf(editing);
    let next = withStickerLabel(labels, key, '');
    if (editing.id !== key && next[editing.id]) next = withStickerLabel(next, editing.id, '');
    setLabels(next);
    setLabelDraft('');
    setLabelEditing(false);
    await saveStickerLabels(repo, drafts, next);
  };

  const activeColId = tab.startsWith('col:') ? tab.slice(4) : null;
  const activeCollection = activeColId ? shownCollections.find((c) => c.id === activeColId) : undefined;
  const activeTgPackId = tab.startsWith('tg:') ? tab.slice(3) : null;
  const activeTgPack = activeTgPackId ? (tgPacks ?? []).find((p) => p.id === activeTgPackId) : undefined;
  const activeTgList = activeTgPackId ? (tgItems[activeTgPackId] ?? []) : [];

  // Unified cross-tab search results across Favorites, Recent, Custom Collections, and Telegram packs.
  const searchResults = useMemo(() => {
    if (!trimmedQuery) return null;
    const matchingEmojis = searchEmoji(trimmedQuery);
    const localSeen = new Set<string>();
    const localHits: FavoriteSticker[] = [];
    const tgSeen = new Set<string>();
    const tgHits: { item: TelegramStickerItem; packId: string }[] = [];

    const considerLocal = (s: FavoriteSticker, packTitle?: string) => {
      if (!isDriveBackedSticker(s) || localSeen.has(s.id) || (s.sourceId && localSeen.has(s.sourceId))) return;
      if (matchesStickerQuery({ emoji: s.emoji, label: labelOfSaved(s), packTitle }, trimmedQuery, matchingEmojis)) {
        localSeen.add(s.id);
        if (s.sourceId) localSeen.add(s.sourceId);
        localHits.push(s);
      }
    };

    for (const s of [...shownFavorites, ...recents]) considerLocal(s);
    for (const c of shownCollections) {
      for (const s of c.stickers) {
        if (isDriveBackedSticker(s)) {
          considerLocal(s, c.name);
        } else if (allowTelegramStickers) {
          const item = findTgItem(s.id, s.tgPackId);
          if (item && !tgSeen.has(item.uniqueId) && matchesStickerQuery({ emoji: item.emoji, label: tgLabelOf(item), packTitle: c.name }, trimmedQuery, matchingEmojis)) {
            tgSeen.add(item.uniqueId);
            tgHits.push({ item, packId: s.tgPackId ?? item.packId ?? 'faved' });
          }
        }
      }
    }
    if (allowTelegramStickers) {
      for (const item of tgFaved) {
        if (tgSeen.has(item.uniqueId) || localSeen.has(`tg:${item.docId}`)) continue;
        if (matchesStickerQuery({ emoji: item.emoji, label: tgLabelOf(item), packTitle: 'Favorites' }, trimmedQuery, matchingEmojis)) {
          tgSeen.add(item.uniqueId);
          tgHits.push({ item, packId: item.packId ?? 'faved' });
        }
      }
      if (tgPacks) {
        for (const pack of tgPacks) {
          const items = tgItems[pack.id];
          if (!items) continue;
          for (const item of items) {
            if (tgSeen.has(item.uniqueId) || localSeen.has(`tg:${item.docId}`)) continue;
            if (matchesStickerQuery({ emoji: item.emoji, label: tgLabelOf(item), packTitle: pack.title }, trimmedQuery, matchingEmojis)) {
              tgSeen.add(item.uniqueId);
              tgHits.push({ item, packId: pack.id });
            }
          }
        }
      }
    }
    return { localHits, tgHits };
  }, [trimmedQuery, shownFavorites, recents, shownCollections, labels, allowTelegramStickers, tgPacks, tgItems, tgFaved]);

  return (
    <>
      <div ref={rootRef} className="sticker-picker" role="dialog" aria-label={mode === 'emoji' ? 'Emoji picker' : 'Sticker picker'}>
        {mode === 'emoji' && onPickEmoji ? (
          <>
            <div className="sticker-picker__bar">
              {emojiSearchOpen ? (
                <div className="sticker-picker__search-pill">
                  <Icon name="search" size={15} />
                  <input
                    type="search"
                    className="sticker-picker__search-field"
                    placeholder="Search emoji…"
                    aria-label="Search emoji"
                    autoFocus
                    value={emojiQuery}
                    onChange={(e) => setEmojiQuery(e.target.value)}
                  />
                  <button
                    type="button"
                    className="sticker-picker__search-close"
                    aria-label="Close emoji search"
                    title="Close search"
                    onClick={closeEmojiSearch}
                  >
                    <Icon name="close" size={14} />
                  </button>
                </div>
              ) : (
                <>
                  <div className="sticker-picker__tabs" role="tablist" aria-label="Emoji categories">
                    {recentEmojis.length > 0 && (
                      <button
                        type="button"
                        role="tab"
                        aria-selected={!trimmedEmojiQuery && emojiGroup === 'recent'}
                        aria-label="Recent emoji"
                        title="Recent"
                        className={`sticker-picker__tab sticker-picker__tab--icon${!trimmedEmojiQuery && emojiGroup === 'recent' ? ' is-active' : ''}`}
                        onClick={() => jumpEmojiGroup('recent')}
                      >
                        <Icon name="clock" size={17} />
                      </button>
                    )}
                    {EMOJI_GROUPS.map((g) => (
                      <button
                        key={g.name}
                        type="button"
                        role="tab"
                        aria-selected={!trimmedEmojiQuery && emojiGroup === g.name}
                        aria-label={g.name}
                        title={g.name}
                        className={`sticker-picker__tab sticker-picker__tab--icon sticker-picker__tab--emoji${!trimmedEmojiQuery && emojiGroup === g.name ? ' is-active' : ''}`}
                        onClick={() => jumpEmojiGroup(g.name)}
                      >
                        <span aria-hidden="true">{EMOJI_GROUP_ICON[g.name] ?? g.emoji[0]?.char ?? '😀'}</span>
                      </button>
                    ))}
                  </div>
                  <button
                    type="button"
                    className="sticker-picker__tab sticker-picker__tab--icon sticker-picker__search-toggle"
                    aria-label="Search emoji"
                    title="Search emoji"
                    onClick={() => setEmojiSearchOpen(true)}
                  >
                    <Icon name="search" size={16} />
                  </button>
                </>
              )}
            </div>
            <div ref={emojiBodyRef} className="sticker-picker__body emoji-picker__body">
              {emojiMatches ? (
                emojiMatches.length > 0 ? (
                  <div className="emoji-picker__grid">
                    {emojiMatches.map((e) => (
                      <button
                        key={e.char}
                        type="button"
                        className="emoji-picker__cell"
                        aria-label={e.char}
                        title={e.title}
                        onMouseDown={(ev) => ev.preventDefault()}
                        onClick={() => pickEmoji(e.char)}
                      >
                        {e.char}
                      </button>
                    ))}
                  </div>
                ) : (
                  <div className="sticker-picker__empty">
                    <p>No emoji match “{trimmedEmojiQuery}”.</p>
                  </div>
                )
              ) : (
                <>
                  {recentEmojis.length > 0 && (
                    <section className="emoji-picker__section" data-emoji-group="recent">
                      <div className="sticker-picker__pack-title">Recent</div>
                      <div className="emoji-picker__grid">
                        {recentEmojis.map((char) => (
                          <button
                            key={char}
                            type="button"
                            className="emoji-picker__cell"
                            aria-label={char}
                            title={char}
                            onMouseDown={(ev) => ev.preventDefault()}
                            onClick={() => pickEmoji(char)}
                          >
                            {char}
                          </button>
                        ))}
                      </div>
                    </section>
                  )}
                  {EMOJI_GROUPS.map((g) => (
                    <section key={g.name} className="emoji-picker__section" data-emoji-group={g.name}>
                      <div className="sticker-picker__pack-title">{g.name}</div>
                      <div className="emoji-picker__grid">
                        {g.emoji.map((e) => (
                          <button
                            key={`${g.name}:${e.char}`}
                            type="button"
                            className="emoji-picker__cell"
                            aria-label={e.char}
                            title={e.words.split(' ')[0] || e.char}
                            onMouseDown={(ev) => ev.preventDefault()}
                            onClick={() => pickEmoji(e.char)}
                          >
                            {e.char}
                          </button>
                        ))}
                      </div>
                    </section>
                  ))}
                </>
              )}
            </div>
          </>
        ) : mode === 'gifs' && onSendGif ? (
          <GifPickerPane busy={busy} onSendGif={onSendGif} />
        ) : (
          <>
        <div className="sticker-picker__bar">
          {searchOpen ? (
            <div className="sticker-picker__search-pill">
              <Icon name="search" size={15} />
              <input
                type="search"
                className="sticker-picker__search-field"
                placeholder="Search stickers…"
                aria-label="Search stickers"
                autoFocus
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
              <button
                type="button"
                className="sticker-picker__search-close"
                aria-label="Close sticker search"
                title="Close search"
                onClick={closeSearch}
              >
                <Icon name="close" size={14} />
              </button>
            </div>
          ) : (
            <>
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
                {shownCollections.map((c) => {
                  const first = c.stickers[0];
                  const tgCover = first && !isDriveBackedSticker(first) ? findTgItem(first.id, first.tgPackId) : undefined;
                  return (
                    <CustomCollectionTab
                      key={c.id}
                      collection={c}
                      tgItem={tgCover}
                      active={!trimmedQuery && tab === `col:${c.id}`}
                      dropTarget={dropCol === c.id && draggingCol !== c.id}
                      onDragStart={() => setDraggingCol(c.id)}
                      onDragOver={() => {
                        if (draggingCol && draggingCol !== c.id) setDropCol(c.id);
                      }}
                      onDragLeave={() => {
                        if (dropCol === c.id) setDropCol(null);
                      }}
                      onDrop={() => {
                        if (draggingCol) void dropCollectionOn(draggingCol, c.id);
                      }}
                      onDragEnd={() => {
                        setDraggingCol(null);
                        setDropCol(null);
                      }}
                      onSelect={() => {
                        setQuery('');
                        setRenamingCol(null);
                        selectTab(`col:${c.id}`);
                      }}
                    />
                  );
                })}
                {allowTelegramStickers && tgLoading && (
                  <span className="sticker-picker__tab sticker-picker__tab--loading" aria-live="polite" title="Loading Telegram sticker packs">
                    …
                  </span>
                )}
                {allowTelegramStickers &&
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
                className="sticker-picker__tab sticker-picker__tab--icon sticker-picker__search-toggle"
                aria-label="Search stickers"
                title="Search stickers"
                onClick={() => setSearchOpen(true)}
              >
                <Icon name="search" size={16} />
              </button>
            </>
          )}
        </div>

        {searchOpen && (
          <div className="sticker-picker__search">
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
        )}

        {editing && (
          <div className="sticker-picker__sheet-backdrop" onMouseDown={(e) => { if (e.target === e.currentTarget) closeManage(); }}>
            <div className="sticker-picker__sheet" role="region" aria-label="Organize sticker">
              <div className="sticker-picker__sheet-head">
                <span className="sticker-picker__sheet-title">
                  {editing.emoji ? `${editing.emoji} ` : ''}Organize sticker
                </span>
                <button type="button" className="icon-btn" aria-label="Close sticker options" onClick={closeManage}>
                  <Icon name="close" size={14} />
                </button>
              </div>
              <div className="sticker-picker__sheet-list">
                {(() => {
                  const editingTg = editing.tgPackId ? findTgItem(editing.id, editing.tgPackId) : undefined;
                  const favOn = editingTg ? isTgItemFav(editingTg) : isFavoriteSticker(favorites, editing.id, editing.sourceId);
                  return (
                    <button
                      type="button"
                      aria-pressed={favOn}
                      className={`sticker-picker__sheet-row${favOn ? ' is-on' : ''}`}
                      onClick={() => void (editingTg ? toggleTgFav(editingTg, editing.tgPackId) : toggleFav(editing))}
                    >
                      <Icon name="star" size={15} />
                      <span className="sticker-picker__sheet-label">Favorites</span>
                      {favOn && <Icon name="check" size={14} />}
                    </button>
                  );
                })()}

                {labelEditing ? (
                  <form className="sticker-picker__sheet-form" onSubmit={(e) => void saveLabel(e)}>
                    <input
                      type="text"
                      className="sticker-picker__sheet-input"
                      placeholder="Custom search label…"
                      aria-label="Sticker label"
                      maxLength={80}
                      autoFocus
                      value={labelDraft}
                      onChange={(e) => setLabelDraft(e.target.value)}
                    />
                    <button type="submit" className="sticker-picker__label-btn sticker-picker__label-btn--save">
                      Save
                    </button>
                    {labelOfSaved(editing) && (
                      <button type="button" className="sticker-picker__label-btn" onClick={() => void clearLabel()}>
                        Clear
                      </button>
                    )}
                    <button type="button" className="sticker-picker__label-btn" onClick={() => setLabelEditing(false)}>
                      Cancel
                    </button>
                  </form>
                ) : (
                  <button
                    type="button"
                    className="sticker-picker__sheet-row"
                    onClick={() => {
                      setLabelDraft(labelOfSaved(editing) ?? '');
                      setLabelEditing(true);
                    }}
                  >
                    <Icon name="tag" size={15} />
                    <span className="sticker-picker__sheet-label">
                      {labelOfSaved(editing) ? 'Label' : 'Add label…'}
                    </span>
                    {labelOfSaved(editing) && <span className="sticker-picker__sheet-value">{labelOfSaved(editing)}</span>}
                  </button>
                )}

                <div className="sticker-picker__sheet-divider" />

                {shownCollections.map((c) => {
                  const inCol = isStickerInCollection(c, editing.id, editing.sourceId);
                  return (
                    <button
                      key={c.id}
                      type="button"
                      aria-pressed={inCol}
                      className={`sticker-picker__sheet-row${inCol ? ' is-on' : ''}`}
                      onClick={() => void toggleInCollection(c.id, editing)}
                    >
                      <Icon name="folder" size={15} />
                      <span className="sticker-picker__sheet-label">{c.name}</span>
                      {inCol && <Icon name="check" size={14} />}
                    </button>
                  );
                })}

                {newColOpen ? (
                  <form className="sticker-picker__sheet-form" onSubmit={(e) => void addNewCollection(e)}>
                    <input
                      type="text"
                      className="sticker-picker__sheet-input"
                      placeholder="Collection name…"
                      aria-label="New collection name"
                      maxLength={40}
                      autoFocus
                      value={newColName}
                      onChange={(e) => setNewColName(e.target.value)}
                    />
                    <button type="submit" className="sticker-picker__label-btn sticker-picker__label-btn--save" disabled={!newColName.trim()}>
                      Add
                    </button>
                    <button
                      type="button"
                      className="sticker-picker__label-btn"
                      onClick={() => {
                        setNewColOpen(false);
                        setNewColName('');
                      }}
                    >
                      Cancel
                    </button>
                  </form>
                ) : (
                  <button
                    type="button"
                    className="sticker-picker__sheet-row sticker-picker__sheet-row--accent"
                    onClick={() => {
                      setNewColName('');
                      setNewColOpen(true);
                    }}
                  >
                    <Icon name="plus" size={15} />
                    <span className="sticker-picker__sheet-label">New collection…</span>
                  </button>
                )}

                {(() => {
                  if (trimmedQuery) return null;
                  const list = activeCollection ? activeCollection.stickers : tab === 'favorites' ? shownFavorites : null;
                  if (!list || list.length < 2) return null;
                  const idx = list.findIndex((x) => x.id === editing.id);
                  if (idx < 0) return null;
                  return (
                    <>
                      <div className="sticker-picker__sheet-divider" />
                      <div className="sticker-picker__sheet-order">
                        <span>Position</span>
                        <div className="sticker-picker__reorder" role="group" aria-label="Reorder sticker">
                          <button
                            type="button"
                            className="sticker-picker__reorder-btn"
                            disabled={idx === 0}
                            aria-label="Move sticker earlier"
                            title="Move earlier (first sticker is the collection icon)"
                            onClick={() => void shiftActiveSticker(editing.id, -1)}
                          >
                            <Icon name="left" size={12} />
                          </button>
                          <button
                            type="button"
                            className="sticker-picker__reorder-btn"
                            disabled={idx === list.length - 1}
                            aria-label="Move sticker later"
                            title="Move later"
                            onClick={() => void shiftActiveSticker(editing.id, 1)}
                          >
                            <Icon name="right" size={12} />
                          </button>
                        </div>
                      </div>
                    </>
                  );
                })()}
              </div>
            </div>
          </div>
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
                          onEditLabel={() => openManage(s)}
                        />
                      ))}
                    </div>
                  </>
                )}
                {searchResults.tgHits.length > 0 && (
                  <>
                    <div className="sticker-picker__pack-title">Telegram packs</div>
                    <div className="sticker-picker__grid">
                      {searchResults.tgHits.map(({ item, packId }) => {
                        const desc = tgDescriptor(item, packId);
                        return (
                          <TelegramStickerTile
                            key={item.uniqueId}
                            item={item}
                            favorite={isTgItemFav(item)}
                            label={tgLabelOf(item)}
                            busy={busy}
                            onPick={() => void onSend({ kind: 'telegram', item })}
                            onToggleFavorite={() => void toggleTgFav(item, packId)}
                            onEditLabel={() => openManage(desc)}
                          />
                        );
                      })}
                    </div>
                  </>
                )}
                {tgSearchLoading && <p className="sticker-picker__note">Searching remaining Telegram packs…</p>}
              </>
            ) : (
              <div className="sticker-picker__empty">
                <p>{tgSearchLoading ? 'Searching Telegram packs…' : `No stickers match “${trimmedQuery}”.`}</p>
                {!tgSearchLoading && <p className="sticker-picker__hint">Tip: hover or right-click any sticker to label it or add it to a collection.</p>}
              </div>
            )
          ) : (
            <>
              {tab === 'favorites' && (
                shownFavorites.length || extraTgFaved.length ? (
                  <div className="sticker-picker__grid">
                    {shownFavorites.map((s) => {
                      if (!isDriveBackedSticker(s)) {
                        const item = findTgItem(s.id, s.tgPackId);
                        if (!item) {
                          return (
                            <div key={s.id} className="sticker-tile">
                              <button type="button" className="sticker-tile__btn" disabled title="Loading Telegram sticker…">
                                <span className="sticker-tile__placeholder">{s.emoji || '…'}</span>
                              </button>
                              <button
                                type="button"
                                className="sticker-tile__star is-fav"
                                aria-label="Remove from favorite stickers"
                                title="Remove from favorites"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  void toggleFav(s);
                                }}
                              >
                                <Icon name="star" size={12} />
                              </button>
                            </div>
                          );
                        }
                        return (
                          <TelegramStickerTile
                            key={s.id}
                            item={item}
                            favorite
                            label={tgLabelOf(item) ?? labels[s.id]}
                            busy={busy}
                            drag={tileDrag(s.id)}
                            onPick={() => void onSend({ kind: 'telegram', item })}
                            onToggleFavorite={() => void toggleTgFav(item, s.tgPackId)}
                            onEditLabel={() => openManage(s)}
                          />
                        );
                      }
                      return (
                        <LocalStickerTile
                          key={s.id}
                          sticker={s}
                          favorite
                          label={labelOfSaved(s)}
                          busy={busy}
                          drag={tileDrag(s.id)}
                          onPick={() => void onSend({ kind: 'local', sticker: s })}
                          onToggleFavorite={() => void toggleFav(s)}
                          onEditLabel={() => openManage(s)}
                        />
                      );
                    })}
                    {extraTgFaved.map((item) => {
                      const desc = tgDescriptor(item, item.packId);
                      return (
                        <TelegramStickerTile
                          key={`tgfav:${item.uniqueId}`}
                          item={item}
                          favorite
                          label={tgLabelOf(item)}
                          busy={busy}
                          onPick={() => void onSend({ kind: 'telegram', item })}
                          onToggleFavorite={() => void toggleTgFav(item, item.packId)}
                          onEditLabel={() => openManage(desc)}
                        />
                      );
                    })}
                  </div>
                ) : tgLoading && allowTelegramStickers ? (
                  <div className="sticker-picker__empty">
                    <p>Loading favorite stickers…</p>
                  </div>
                ) : (
                  <div className="sticker-picker__empty">
                    <p>No favorite stickers yet.</p>
                    <p className="sticker-picker__hint">Star any sticker to pin it here, or create one in Settings → Stickers.</p>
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
                        favorite={isFavoriteSticker(favorites, s.id, s.sourceId)}
                        label={labels[s.id] ?? (s.sourceId ? labels[s.sourceId] : undefined)}
                        busy={busy}
                        onPick={() => void onSend({ kind: 'local', sticker: s })}
                        onToggleFavorite={() => void toggleFav(s)}
                        onEditLabel={() => openManage(s)}
                      />
                    ))}
                  </div>
                ) : (
                  <div className="sticker-picker__empty">
                    <p>Stickers you send appear here.</p>
                  </div>
                )
              )}

              {activeCollection && (
                <>
                  <div className="sticker-picker__pack-head">
                    {renamingCol?.id === activeCollection.id ? (
                      <form className="sticker-picker__rename" onSubmit={(e) => void saveCollectionRename(e)}>
                        <input
                          type="text"
                          className="field__input"
                          aria-label="Collection name"
                          maxLength={40}
                          autoFocus
                          value={renamingCol.value}
                          onChange={(e) => setRenamingCol({ id: activeCollection.id, value: e.target.value })}
                        />
                        <button type="submit" className="sticker-picker__label-btn sticker-picker__label-btn--save">
                          Save
                        </button>
                        <button type="button" className="sticker-picker__label-btn" onClick={() => setRenamingCol(null)}>
                          Cancel
                        </button>
                      </form>
                    ) : (
                      <>
                        <div className="sticker-picker__pack-title">{activeCollection.name}</div>
                        <div className="sticker-picker__pack-actions">
                          {shownCollections.length > 1 && (() => {
                            const colIdx = shownCollections.findIndex((c) => c.id === activeCollection.id);
                            return (
                              <>
                                <button
                                  type="button"
                                  className="sticker-picker__pack-action"
                                  disabled={colIdx <= 0}
                                  aria-label="Move collection left"
                                  title="Move tab left"
                                  onClick={() => void shiftCollection(activeCollection.id, -1)}
                                >
                                  <Icon name="left" size={12} />
                                </button>
                                <button
                                  type="button"
                                  className="sticker-picker__pack-action"
                                  disabled={colIdx < 0 || colIdx >= shownCollections.length - 1}
                                  aria-label="Move collection right"
                                  title="Move tab right"
                                  onClick={() => void shiftCollection(activeCollection.id, 1)}
                                >
                                  <Icon name="right" size={12} />
                                </button>
                              </>
                            );
                          })()}
                          <button
                            type="button"
                            className="sticker-picker__pack-action"
                            onClick={() => setRenamingCol({ id: activeCollection.id, value: activeCollection.name })}
                          >
                            Rename
                          </button>
                          <button
                            type="button"
                            className="sticker-picker__pack-action sticker-picker__pack-action--danger"
                            onClick={() => void removeCollection(activeCollection.id)}
                          >
                            Delete
                          </button>
                        </div>
                      </>
                    )}
                  </div>
                  {activeCollection.stickers.length ? (
                    <div className="sticker-picker__grid">
                      {activeCollection.stickers.map((s) => {
                        if (!isDriveBackedSticker(s)) {
                          const item = findTgItem(s.id, s.tgPackId);
                          if (!item) {
                            return (
                              <div key={s.id} className="sticker-tile">
                                <button type="button" className="sticker-tile__btn" disabled title="Loading Telegram sticker…">
                                  <span className="sticker-tile__placeholder">{s.emoji || '…'}</span>
                                </button>
                              </div>
                            );
                          }
                          return (
                            <TelegramStickerTile
                              key={s.id}
                              item={item}
                              favorite={isTgItemFav(item)}
                              label={tgLabelOf(item) ?? labels[s.id]}
                              busy={busy}
                              drag={tileDrag(s.id)}
                              onPick={() => void onSend({ kind: 'telegram', item })}
                              onToggleFavorite={() => void toggleTgFav(item, s.tgPackId)}
                              onEditLabel={() => openManage(s)}
                            />
                          );
                        }
                        return (
                          <LocalStickerTile
                            key={s.id}
                            sticker={s}
                            favorite={isFavoriteSticker(favorites, s.id, s.sourceId)}
                            label={labelOfSaved(s)}
                            busy={busy}
                            drag={tileDrag(s.id)}
                            onPick={() => void onSend({ kind: 'local', sticker: s })}
                            onToggleFavorite={() => void toggleFav(s)}
                            onEditLabel={() => openManage(s)}
                          />
                        );
                      })}
                    </div>
                  ) : (
                    <div className="sticker-picker__empty">
                      <p>No stickers in “{activeCollection.name}” yet.</p>
                      <p className="sticker-picker__hint">Right-click any sticker to add it here.</p>
                    </div>
                  )}
                </>
              )}

              {activeTgPackId && (
                (loadingPackId === activeTgPackId || (Boolean(activeTgPack) && !(activeTgPackId in tgItems) && !tgPackError[activeTgPackId])) ? (
                  <div className="sticker-picker__empty"><p>Loading Telegram pack…</p></div>
                ) : activeTgList.length ? (
                  <>
                    {activeTgPack && <div className="sticker-picker__pack-title">{activeTgPack.title}</div>}
                    <div className="sticker-picker__grid">
                      {activeTgList.map((item) => {
                        const desc = tgDescriptor(item, activeTgPackId);
                        return (
                          <TelegramStickerTile
                            key={item.uniqueId}
                            item={item}
                            favorite={isTgItemFav(item)}
                            label={tgLabelOf(item)}
                            busy={busy}
                            onPick={() => void onSend({ kind: 'telegram', item })}
                            onToggleFavorite={() => void toggleTgFav(item, activeTgPackId)}
                            onEditLabel={() => openManage(desc)}
                          />
                        );
                      })}
                    </div>
                    {!tgEverywhere && <p className="sticker-picker__note">Telegram packs stay in linked Telegram chats.</p>}
                  </>
                ) : tgPackError[activeTgPackId] ? (
                  <div className="sticker-picker__empty">
                    <p>Couldn’t load this Telegram sticker pack.</p>
                    <button
                      type="button"
                      className="btn btn--quiet"
                      onClick={() => {
                        setTgPackError((prev) => ({ ...prev, [activeTgPackId]: false }));
                        setTgPackRetry((prev) => ({ ...prev, [activeTgPackId]: (prev[activeTgPackId] ?? 0) + 1 }));
                      }}
                    >
                      Try again
                    </button>
                  </div>
                ) : (
                  <div className="sticker-picker__empty"><p>This pack has no stickers.</p></div>
                )
              )}

              {allowTelegramStickers && tgError && (!activeTgPackId || tgStatus.kind === 'problem') && (
                <p className="sticker-picker__note">
                  {tgError}{' '}
                  {tgStatus.kind === 'on' && (
                    <button
                      type="button"
                      className="btn btn--quiet"
                      onClick={() => {
                        forcePacksRefreshRef.current = true;
                        setTgPackError({});
                        setTgPacksReload((n) => n + 1);
                      }}
                    >
                      Try again
                    </button>
                  )}
                </p>
              )}
              {!allowTelegramStickers && tgConnected && !tgEverywhere && !activeTgPackId && (
                <p className="sticker-picker__note">Telegram stickers are set to Linked chats only (Settings → Stickers).</p>
              )}
            </>
          )}
        </div>
          </>
        )}
        {(onPickEmoji || onSendGif) && (
          <div className="sticker-picker__mode-bar" role="tablist" aria-label="Emoji, stickers, or GIFs">
            {onPickEmoji && (
              <button
                type="button"
                role="tab"
                aria-selected={mode === 'emoji'}
                className={`sticker-picker__mode-btn${mode === 'emoji' ? ' is-active' : ''}`}
                onClick={() => switchMode('emoji')}
              >
                <Icon name="smile" size={15} />
                <span>Emoji</span>
              </button>
            )}
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'stickers'}
              className={`sticker-picker__mode-btn${mode === 'stickers' ? ' is-active' : ''}`}
              onClick={() => switchMode('stickers')}
            >
              <Icon name="sticker" size={15} />
              <span>Stickers</span>
            </button>
            {onSendGif && (
              <button
                type="button"
                role="tab"
                aria-selected={mode === 'gifs'}
                className={`sticker-picker__mode-btn${mode === 'gifs' ? ' is-active' : ''}`}
                onClick={() => switchMode('gifs')}
              >
                <Icon name="video" size={15} />
                <span>GIFs</span>
              </button>
            )}
          </div>
        )}
      </div>
    </>
  );
}
