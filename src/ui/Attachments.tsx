import { memo, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { shownRatio } from '../domain/photoLayout';
import { MediaAlbum } from './MediaAlbum';
import { useLocation, useNavigate } from 'react-router';
import { useBackToClose } from './backStack';
import { createPortal } from 'react-dom';
import { displayPhotoId, fileAttachments, liveMotion, isAudio, isVideo, linkUrls, mediaItems, siteName, splitLinks, type FileInfo, type Media, type PhotoFacts, type PhotoOriginal } from '../domain/content';
import { safeHttpHref } from '../domain/feedParser';
import { isPureMedia } from '../domain/mediaEntry';
import { patchMediaAttrs } from '../domain/mediaPatch';
import { canUnfurlFeedLinksForVault } from '../domain/privacyTiers';
import { isHeicMimeOrName, renderHeicToJpeg } from '../photos/heic';
import { useCanComment } from './Comments';
import { PhotoEditor } from './PhotoEditor';
import { PhotoInfo } from './PhotoInfo';
import { ReactionsRow } from './Reactions';
import { cardPath, sheetState } from './paths';
import { useReplyInJournal } from './showInJournal';
import type { Card, NoteCard, TodoCard } from '../domain/types';
import { useCardsSelect, useServices } from '../state/CardsContext';
import { usePermissions } from './viewOnly';
import { useUndo } from './useUndo';
import { usePhotoUrl } from './editor/photo';
import { usePhotoZoom, useTouchSwipe } from './photoZoom';
import { previewFor, useDisplayPrefs } from './displayPrefs';
import { FileChip } from './files';
import { ContextMenu, PhotoItems, Shield, VideoItems, type Point } from './EntryMenu';
import { Icon } from './Icon';
import { useLinkPreview } from './useLinkPreview';
import { sameLinkKey } from '../domain/linkAddress';
import { isShortMediaDestructiveUrl, isShortMediaHostedUrl, parseShortMediaLink } from '../domain/shortMediaLink';
import { ShortMediaLinkCard } from './ShortMediaLinkCard';
import { useBackdropClose } from './useBackdrop';
import { useCopyPhoto } from './copyPhoto';
import { isPublicFeedImageUrl, useFeedImageSrc } from './useFeedImageSrc';
import { useInView } from './useInView';
import { HoverPlay, VideoMark, VideoPlayer, VideoStill } from './video';
import { VoiceMessage } from './voice';
import { useSelection } from './selection';
import { composing } from './composing';
import { withTranscript } from '../domain/voice';

/** The videos among photos and videos, by ID, for the viewer to play. */
export const videosIn = (items: readonly Media[]): ReadonlyMap<string, FileInfo> => new Map(items.flatMap((m) => (m.video ? [[m.id, m.video] as const] : [])));

/** What the photos among them say of themselves, by ID, for the viewer's details. */
export const factsIn = (items: readonly Media[]): ReadonlyMap<string, PhotoFacts> => new Map(items.flatMap((m) => (m.facts ? [[m.id, m.facts] as const] : [])));

/** Compact LIVE pill shown in the corner of Live Photos / Motion Photos. */
export function LiveBadge() {
  return (
    <span className="live-badge" aria-label="Live Photo" title="Live Photo">
      <Icon name="live" size={12} />
      LIVE
    </span>
  );
}

/** "3 photos", "1 video", "2 photos and 1 video". */
export function mediaCount(items: readonly Media[]): string {
  const videos = items.filter((m) => m.video).length;
  const photos = items.length - videos;
  const say = (n: number, one: string) => (n === 1 ? `1 ${one}` : `${n} ${one}s`);
  return photos && videos ? `${say(photos, 'photo')} and ${say(videos, 'video')}` : videos ? say(videos, 'video') : say(photos, 'photo');
}

const MAX_PHOTOS = 6;
const MAX_LINKS = 3;

/** One key for the addresses of one page, or of one shared photo. */
const cardedLinkKey = (url: string) => {
  const sm = parseShortMediaLink(url);
  return sm ? `sm:${sm.canonicalUrl}` : (sameLinkKey(url) ?? url);
};

/** An entry's photos and videos, its voice messages, files and web links, worked out again only when its text changes. */
function useAttached(card: Card) {
  return useMemo(() => {
    const all = fileAttachments(card.content);
    const rawLinks = linkUrls(card.content);
    // Single-line todos store their text in `card.title`; include any `lurl.cc`/`myppt.cc` links there too,
    // and show one page once, however its address was shared.
    const found: string[] = [];
    const seen = new Set<string>();
    const addLink = (url: string) => {
      const key = cardedLinkKey(url);
      if (seen.has(key)) return;
      seen.add(key);
      found.push(url);
    };
    if (card.type !== 'tag' && card.title) {
      for (const part of splitLinks(card.title)) {
        if (part.href && parseShortMediaLink(part.href)) addLink(part.href);
      }
    }
    for (const url of rawLinks) addLink(url);
    return { photos: mediaItems(card.content), voices: all.filter(isAudio), files: all.filter((f) => !isVideo(f) && !isAudio(f)), found };
  }, [card.content, card.type, card.type === 'tag' ? '' : card.title]);
}

/** The entry's own style, from its style menu, or else the device's setting. */
function usePreview(card: Card) {
  return previewFor(card.type === 'tag' ? undefined : card.preview, useDisplayPrefs());
}

/**
 * An entry's photos and videos, inside its bubble at the top, as Telegram and WhatsApp show a photo with a caption
 * (since 2026-12-09; before, they sat under the bubble, which made them look like entries of their own): one as wide
 * as the bubble at its own shape, several as an album of up to six with "+N" on the last, or as a count when the
 * entry's style says so. A click opens the viewer, or picks the entry while picking; a right-click copies the photo,
 * or downloads the video. A photo-only entry has its own bubble (`MediaBubble`), so this shows nothing for it.
 */
export const AttachedPhotos = memo(function AttachedPhotos({ card, includePureMedia = false }: { card: Card; includePureMedia?: boolean }) {
  const prefs = usePreview(card);
  const selection = useSelection();
  const { photos } = useAttached(card);
  const [viewing, setViewing] = useState<number | null>(null);
  // A photo right-clicked: a menu to copy it, or a video's to download it, in place of the entry's.
  const [photoMenu, setPhotoMenu] = useState<{ id: string; photoId: string; video?: FileInfo; facts?: PhotoFacts; at: Point } | null>(null);
  const [hoverId, setHoverId] = useState<string | null>(null);

  useEffect(() => {
    setViewing(null);
    setPhotoMenu(null);
    setHoverId(null);
  }, [card.id]);

  useEffect(() => {
    if (!photos.length) {
      setViewing(null);
      setPhotoMenu(null);
      setHoverId(null);
      return;
    }
    setPhotoMenu((cur) => (cur && !photos.some((m) => m.id === cur.photoId) ? null : cur));
  }, [photos]);

  if ((!includePureMedia && isPureMedia(card)) || !photos.length) return null;
  const shown = photos.slice(0, MAX_PHOTOS);
  const extra = photos.length - MAX_PHOTOS;
  const one = photos.length === 1 ? photos[0] : null;
  const photoTile = (i: number, style: CSSProperties | undefined) => {
    const { id, video, facts, ratio } = shown[i];
    return (
            <button
              key={id}
              type="button"
              style={style}
              className={one ? `media-bubble__frame${video ? ' media-bubble__frame--video' : ''}` : `media-collage__tile${video ? ' is-video' : ''}`}
              data-photo-id={id}
              aria-label={`Open ${video ? 'video' : 'photo'} ${i + 1} of ${photos.length}`}
              onClick={(e) => {
                if (selection && (selection.selecting || e.metaKey || e.ctrlKey || e.shiftKey) && card.type !== 'tag') {
                  selection.toggle(card.id, e.shiftKey);
                  return;
                }
                setViewing(i);
              }}
              onContextMenu={(e) => {
                // Shift keeps the browser's menu; otherwise the photo's own, not the entry's.
                if (e.shiftKey) return;
                e.preventDefault();
                e.stopPropagation();
                setPhotoMenu({ id: displayPhotoId(id, facts), photoId: id, video, facts, at: { x: e.clientX, y: e.clientY } });
              }}
              onPointerEnter={(e) => e.pointerType === 'mouse' && liveMotion(facts) && setHoverId(id)}
              onPointerLeave={() => setHoverId((cur) => (cur === id ? null : cur))}
            >
              {video ? <VideoStill file={video} lazy /> : <Thumb id={displayPhotoId(id, facts)} ratio={one ? ratio : undefined} />}
              {!video && liveMotion(facts) && <HoverPlay file={liveMotion(facts)!} on={hoverId === id} />}
              {!video && liveMotion(facts) && <LiveBadge />}
              {video && !(i === MAX_PHOTOS - 1 && extra > 0) && <VideoMark duration={video.duration} />}
              {i === MAX_PHOTOS - 1 && extra > 0 && <span className="thumb__more">+{extra}</span>}
            </button>
    );
  };

  return (
    <>
      {prefs.photos === 'off' ? (
        <button type="button" className="attachments__count" onClick={() => setViewing(0)}>
          <Icon name={photos.every((m) => m.video) ? 'video' : 'image'} size={16} />
          {mediaCount(photos)}
        </button>
      ) : one ? (
        <div className={`attached-photos${prefs.photos === 'large' ? ' attached-photos--large' : ''}`}>{photoTile(0, undefined)}</div>
      ) : (
        <MediaAlbum className={`attached-photos${prefs.photos === 'large' ? ' attached-photos--large' : ''}`} ratios={shown.map((m) => m.ratio)} tile={photoTile} />
      )}
      {viewing !== null && (
        <PhotoViewer
          ids={photos.map((m) => m.id)}
          videos={videosIn(photos)}
          facts={factsIn(photos)}
          start={viewing}
          onClose={() => setViewing(null)}
          cardFor={() => (card.type === 'tag' ? undefined : card)}
        />
      )}
      {photoMenu && (
        <PhotoMenu
          id={photoMenu.id}
          photoId={photoMenu.photoId}
          video={photoMenu.video}
          facts={photoMenu.facts}
          cardId={card.type === 'tag' ? undefined : card.id}
          at={photoMenu.at}
          onClose={() => setPhotoMenu(null)}
        />
      )}
    </>
  );
});

/** What `previewParts` writes before a list's item. */
const LIST_MARKER = /^(?:[•☐☑]|\d+\.)\s+/;

/**
 * Whether a line of a feed post's bubble is only addresses that have their cards under the text, so they needn't be
 * written as well. A source often gives a post's links again at its end.
 */
export function useIsCardedAddress(card: Card): (line: string) => boolean {
  const off = usePreview(card).links === 'off' || card.type === 'tag' || !card.feed;
  const { found } = useAttached(card);
  return useMemo(() => {
    const keys = new Set(off ? [] : found.filter((url) => !isShortMediaDestructiveUrl(url)).slice(0, MAX_LINKS).map(cardedLinkKey));
    return (line) => {
      if (!keys.size) return false;
      const parts = splitLinks(line.trim().replace(LIST_MARKER, ''));
      return parts.some((p) => p.href) && parts.every((p) => (p.href ? keys.has(cardedLinkKey(p.href)) : /^[\s.。,，;；!！]*$/.test(p.text)));
    };
  }, [off, found]);
}

/**
 * An entry's voice messages, files and web links, inside its bubble under its text and above its tags and time
 * (since 2026-12-09; before, under the bubble): voice messages playing where they are, with their transcripts; files
 * as rows that open them; links as previews with a bar at their left, as one line each, or not at all (they stay
 * links in the text), as the entry's style says.
 */
export const AttachedFiles = memo(function AttachedFiles({ card }: { card: Card }) {
  const { repo } = useServices();
  const prefs = usePreview(card);
  // Links in an encrypted, locked, withheld, or invisible vault aren't sent anywhere to preview, nor a feed's in a PIN or
  // hidden one, as when the post is open.
  const previews = useCardsSelect((v) => {
    const vault = v.vaults.find((x) => x.id === card.vaultId);
    if (card.type !== 'tag' && card.feed && !canUnfurlFeedLinksForVault(vault)) return false;
    return !!vault && !vault.encryption && !vault.withheld && !v.locked.has(card.vaultId) && !v.keyring.isEncrypted(card.vaultId);
  });
  const { voices, files, found } = useAttached(card);
  const links = prefs.links === 'off' ? [] : found.filter((url) => !isShortMediaDestructiveUrl(url));
  if (isPureMedia(card) || (!voices.length && !files.length && !links.length)) return null;
  return (
    <div className="attached-files">
      {voices.map((file) => (
        <VoiceMessage
          key={file.id}
          file={file}
          vaultId={card.vaultId}
          onTranscript={(words) => void repo.update(card.id, { content: withTranscript(card.content, file.id, words) })}
        />
      ))}
      {files.map((file) => (
        <FileChip key={file.id} file={file} vaultId={card.vaultId} />
      ))}
      {links.slice(0, MAX_LINKS).map((url) => {
        const sm = parseShortMediaLink(url);
        if (sm) {
          return (
            <ShortMediaLinkCard
              key={sm.canonicalUrl}
              link={sm}
              postCreatedAt={card.createdAt}
              compact
              allowServerPreview={previews}
              autoLoad={false}
            />
          );
        }
        return <LinkCard key={url} url={url} preview={previews} compact={prefs.links === 'compact'} />;
      })}
      {links.length > MAX_LINKS && <span className="attachments__more">and {links.length - MAX_LINKS} more links</span>}
    </div>
  );
});

function Thumb({ id, ratio }: { id: string; ratio?: number }) {
  // As wide as its bubble, at most about 560 points on a sharp screen; alone, whole at its own shape, smaller when
  // tall rather than cut (only an extreme one is, `shownRatio`).
  const { url } = usePhotoUrl(id, 1200);
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const shape = ratio ? { aspectRatio: String(shownRatio(ratio)) } : undefined;
  return url && failedUrl !== url ? (
    <img src={url} alt="" draggable={false} style={shape} onError={() => setFailedUrl(url)} />
  ) : (
    <span className="thumb__empty" style={shape}>
      <Icon name="image" size={18} />
    </span>
  );
}

/**
 * A link as a card opening in a new tab: the page's own title, description and image when it can be previewed,
 * or else its site and path. The image loads from the page's site, with no referrer. With `address`, its whole
 * address shows under it in place of the site, as the Links page has it.
 */
export function LinkCard({ url, preview: allowed, compact = false, address = false }: { url: string; preview: boolean; compact?: boolean; address?: boolean }) {
  const safeHref = safeHttpHref(url);
  const destructive = !!safeHref && isShortMediaDestructiveUrl(safeHref);
  const shortMedia = safeHref && !destructive ? parseShortMediaLink(safeHref) : null;
  const preview = useLinkPreview(
    safeHref ?? '',
    !!safeHref && allowed && !shortMedia && !isShortMediaHostedUrl(safeHref) && !destructive,
  );
  const [failedImageSrc, setFailedImageSrc] = useState<string | null>(null);
  if (!safeHref) return null;
  if (shortMedia) {
    return <ShortMediaLinkCard link={shortMedia} compact allowServerPreview={allowed} autoLoad={false} />;
  }
  const safePreviewImage = (() => {
    if (destructive || !preview?.image) return null;
    const candidate = safeHttpHref(preview.image);
    if (
      !candidate ||
      !isPublicFeedImageUrl(candidate) ||
      isShortMediaDestructiveUrl(candidate) ||
      isShortMediaHostedUrl(candidate)
    ) {
      return null;
    }
    return candidate;
  })();
  let path = '';
  let whole = safeHref;
  try {
    const u = new URL(safeHref);
    path = decodeURI(u.pathname + u.search).replace(/\/$/, '');
    whole = decodeURI(safeHref);
  } catch {
    // Shown as typed.
  }
  if (destructive) {
    return (
      <span className={`link-card${compact ? ' link-card--compact' : ''}`} title={safeHref}>
        <span className="link-card__icon">
          <Icon name="link" size={compact ? 14 : 16} />
        </span>
        <span className="link-card__text">
          <span className="link-card__title">Delete / manage link · preview disabled</span>
          <span className="link-card__site">{siteName(safeHref)}</span>
        </span>
      </span>
    );
  }
  if (compact) {
    return (
      <a className="link-card link-card--compact" href={safeHref} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer" title={safeHref}>
        <Icon name="link" size={14} />
        <span className="link-card__title">{preview?.title ?? (path ? `${siteName(safeHref)}${path}` : siteName(safeHref))}</span>
        {preview?.title && <span className="link-card__site">{preview.site ?? siteName(safeHref)}</span>}
      </a>
    );
  }
  const hasPreviewImage = !!(safePreviewImage && failedImageSrc !== safePreviewImage);
  const isRich = !!(preview?.title || preview?.description || hasPreviewImage);
  return (
    <a className={`link-card${isRich ? ' link-card--rich' : ''}`} href={safeHref} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">
      {hasPreviewImage ? (
        <img
          className="link-card__image"
          src={safePreviewImage}
          alt=""
          loading="lazy"
          referrerPolicy="no-referrer"
          onError={() => setFailedImageSrc(safePreviewImage)}
        />
      ) : (
        <span className="link-card__icon">
          <Icon name="link" size={16} />
        </span>
      )}
      <span className="link-card__text">
        {preview?.title && <span className="link-card__title">{preview.title}</span>}
        {preview?.description && <span className="link-card__desc">{preview.description}</span>}
        {(!address || !preview?.title) && <span className="link-card__site">{preview?.site ?? siteName(safeHref)}</span>}
        {address ? <span className="link-card__address">{whole}</span> : path && !preview?.title && <span className="link-card__path">{path}</span>}
      </span>
    </a>
  );
}

/**
 * Photos and videos full size, one at a time (a video, among `videos`, playing), with arrows and keys to move between them, and, for more than one, a row of them
 * all along the bottom, the one shown marked and kept in sight, any of them pressed to show it. Each zooms with the
 * wheel or a pinch (`usePhotoZoom`), and Cmd+C (Ctrl+C) copies the one shown. `caption` puts something about the
 * photo shown above the row. A right-click opens a menu to copy the photo or download the video, or `onMenu`'s instead: on the Photos
 * page, its entry and what to do with it, as well.
 */
export function PhotoViewer({
  ids,
  videos,
  facts,
  externalUrls,
  proxyExternalOnError = false,
  allowExternalHttpProxy = false,
  replaceIds,
  onSaveExternal,
  savingExternal,
  start,
  onClose,
  caption,
  onMenu,
  cardFor,
  canTrash,
  onTrash,
  onReply,
  stackBar,
}: {
  ids: string[];
  videos?: ReadonlyMap<string, FileInfo>;
  /** What each photo says of itself, for its details (Info, or I) and to zoom into its original. */
  facts?: ReadonlyMap<string, PhotoFacts>;
  /** Optional external HTTPS image URLs keyed by id (e.g. feed entry photos not yet archived to Drive). */
  externalUrls?: ReadonlyMap<string, string>;
  /** When true, fall back to `/api/fetch-image` if direct `https://` image loading fails (e.g. short-media images). */
  proxyExternalOnError?: boolean;
  /** When true, allow falling back to `/api/fetch-image` for legacy `http://` external images in open spaces. */
  allowExternalHttpProxy?: boolean;
  /** Optional mapping from an old item ID to its replacement ID (e.g. external URL archived into a Drive photo ID) so the viewer stays on the same photo. */
  replaceIds?: ReadonlyMap<string, string>;
  /** Optional handler to archive the currently shown external feed photo into Google Drive. */
  onSaveExternal?: (url: string) => void;
  savingExternal?: boolean;
  start: number;
  onClose: () => void;
  caption?: (at: number) => ReactNode;
  onMenu?: (at: number, point: Point) => void;
  /** The entry holding the photo or video at `at`, enabling Favorite, Reactions, Comments, Reply, Details and editing. */
  cardFor?: (at: number) => NoteCard | TodoCard | undefined;
  /** Whether the photo at `at` can be moved to Trash directly from the viewer (a pure media entry the user may edit). */
  canTrash?: (at: number) => boolean;
  onTrash?: (at: number) => void;
  /** Optional in-place reply callback (when opened from a stream bubble); otherwise navigates to the space stream with Reply open. */
  onReply?: (card: NoteCard | TodoCard) => void;
  /** Optional Photo Stack bar rendered above the bottom strip when the current photo belongs to a stack. */
  stackBar?: (at: number, jumpTo: (index: number) => void) => ReactNode;
}) {
  const { repo, photos } = useServices();
  const may = usePermissions();
  const { said } = useUndo();
  useBackToClose(onClose);
  const [rawAt, setAt] = useState(start);
  const at = ids.length ? Math.max(0, Math.min(Number.isFinite(rawAt) ? rawAt : 0, ids.length - 1)) : 0;
  const shownIdRef = useRef(ids[at] ?? '');
  useEffect(() => {
    if (!ids.length) {
      onClose();
      return;
    }
    // If `ids` shrank or reordered (e.g. "Keep this only" inside a Photo Stack, or an external photo archived to Drive), stay on the same photo when still present.
    if (shownIdRef.current && ids[at] !== shownIdRef.current) {
      const targetId = replaceIds?.get(shownIdRef.current) ?? shownIdRef.current;
      const moved = ids.indexOf(targetId);
      if (moved >= 0) {
        shownIdRef.current = targetId;
        setAt(moved);
        return;
      }
    }
    shownIdRef.current = ids[at] ?? '';
  }, [ids, at, onClose, replaceIds]);
  const pickAt = (next: number) => {
    const clamped = ids.length ? Math.max(0, Math.min(next, ids.length - 1)) : 0;
    shownIdRef.current = ids[clamped] ?? '';
    setAt(clamped);
  };
  const currentId = ids[at] ?? '';
  const rawExternalUrl = externalUrls?.get(currentId);
  const safeExt = rawExternalUrl ? safeHttpHref(rawExternalUrl) : null;
  const externalUrl = safeExt && !isShortMediaDestructiveUrl(safeExt) ? safeExt : undefined;
  const [fullFailedUrl, setFullFailedUrl] = useState<string | null>(null);
  const currentCard = ids.length && !externalUrl ? cardFor?.(at) : undefined;
  const canEdit = !!currentCard && !currentCard.deleted && may(currentCard).edit;
  const video = externalUrl ? undefined : videos?.get(currentId);
  const shown = externalUrl ? undefined : facts?.get(currentId);
  const displayId = externalUrl ? currentId : displayPhotoId(currentId, shown);
  // A video or external feed photo isn't fetched through the Drive attachment pipeline.
  const { url: storedUrl, state } = usePhotoUrl(video || !displayId || externalUrl ? '' : displayId);
  const externalImg = useFeedImageSrc(externalUrl, {
    proxyOnError: proxyExternalOnError,
    allowHttpProxy: allowExternalHttpProxy || proxyExternalOnError,
  });
  const url = externalUrl ? (externalImg.broken ? null : (externalImg.displaySrc ?? null)) : storedUrl;
  const step = (d: number) => {
    if (!ids.length) return;
    pickAt((at + d + ids.length) % ids.length);
  };
  const zoom = usePhotoZoom(displayId);
  const favorite = !!shown?.favorite;
  const [info, setInfo] = useState(() => infoOpen());
  const [editing, setEditing] = useState(false);
  const swipe = useTouchSwipe({ enabled: ids.length > 1 && zoom.zoom.scale === 1 && !editing, onStep: step });
  const backdrop = useBackdropClose(() => {
    if (!swipe.suppressClick()) onClose();
  });
  const [playingLive, setPlayingLive] = useState(false);
  const [liveUrl, setLiveUrl] = useState<string | null>(null);
  const liveVideoRef = useRef<HTMLVideoElement | null>(null);
  const motion = video ? undefined : liveMotion(shown);
  const toggleInfo = () => setInfo((open) => (rememberInfo(!open), !open));
  // Only swap in the untouched original on zoom when the photo hasn't been edited (an edited render is already up to 2400px).
  const full = useOriginalWhenZoomed(currentId, video || externalUrl || shown?.edit ? undefined : shown?.original, zoom.zoom.scale > 1);
  const copyPhoto = useCopyPhoto();
  const [menu, setMenu] = useState<Point | null>(null);
  const trashable = !!ids.length && !!onTrash && !!canTrash?.(at);

  // Auto-play a Live Photo's motion clip on open or navigation (just like a video), respecting reduced motion.
  useEffect(() => {
    setEditing(false);
    setLiveUrl(null);
    setPlayingLive(!!motion && !window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  }, [currentId, motion?.id]);

  // Where its clip plays from, asked for once it's to play.
  useEffect(() => {
    if (!playingLive || liveUrl || !motion) return;
    let active = true;
    const play = (address: string | null) => {
      if (!active) return;
      if (address) setLiveUrl(address);
      else setPlayingLive(false);
    };
    void photos.playAddress(motion.id).then(play, () => play(null));
    return () => {
      active = false;
    };
  }, [playingLive, liveUrl, currentId, motion?.id, photos]);

  // Ensure Live Photo autoplay succeeds even if browser autoplay policy blocks unmuted playback (e.g. via arrow keys).
  useEffect(() => {
    if (!playingLive || !liveUrl) return;
    const el = liveVideoRef.current;
    if (!el) return;
    let cancelled = false;
    el.currentTime = 0;
    const attempt = el.play();
    if (attempt && typeof attempt.catch === 'function') {
      void attempt.catch(() => {
        if (cancelled || liveVideoRef.current !== el) return;
        el.muted = true;
        void el.play().catch(() => {
          if (!cancelled && liveVideoRef.current === el) setPlayingLive(false);
        });
      });
    }
    return () => {
      cancelled = true;
    };
  }, [playingLive, liveUrl]);

  // Stop Live Photo playback when zooming in or opening the photo editor so the crisp still takes over.
  useEffect(() => {
    if (editing || zoom.zoom.scale > 1) setPlayingLive(false);
  }, [editing, zoom.zoom.scale]);

  const toggleLive = () => {
    if (motion) setPlayingLive((on) => !on);
  };

  const toggleFavorite = () => {
    if (!canEdit || !currentCard || !currentId) return;
    const next = !favorite;
    const patch = patchMediaAttrs(currentCard, currentId, { favorite: next });
    if (!patch) return;
    const action = repo.action();
    void repo.update(currentCard.id, patch);
    said(next ? 'Added to Favorites' : 'Removed from Favorites', action);
  };

  const onKeyRef = useRef<(e: KeyboardEvent) => void>(() => {});
  onKeyRef.current = (e: KeyboardEvent) => {
    if (composing(e)) return;
    // A menu or dialog open over the photo takes the keys: Escape closes it alone.
    if (document.querySelector('.context-menu, .reaction-menu, .place-picker, .photo-editor, .shortcuts, .palette')) return;
    if (e.target instanceof Element && e.target.closest('input, textarea, select, [contenteditable="true"]')) return;
    const unmodified = !e.metaKey && !e.ctrlKey && !e.altKey;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopImmediatePropagation();
      onClose();
    } else if (e.key === 'ArrowRight' && unmodified) {
      e.preventDefault();
      step(1);
    } else if (e.key === 'ArrowLeft' && unmodified) {
      e.preventDefault();
      step(-1);
    } else if (e.key === 'i' && unmodified && !externalUrl) toggleInfo();
    else if (e.key === 'f' && unmodified && canEdit) {
      e.preventDefault();
      toggleFavorite();
    } else if (e.key === 'e' && unmodified && canEdit && !video) {
      e.preventDefault();
      setEditing(true);
    } else if (e.key === 'l' && unmodified && motion) {
      e.preventDefault();
      toggleLive();
    } else if (video) return;
    else if ((e.key === '+' || e.key === '=') && unmodified) {
      e.preventDefault();
      zoom.zoomIn();
    } else if (e.key === '-' && unmodified) {
      e.preventDefault();
      zoom.zoomOut();
    } else if (e.key === '0' && unmodified) {
      e.preventDefault();
      zoom.fit();
    } else if (e.key === 'c' && (e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && !externalUrl && !window.getSelection()?.toString()) {
      // The photo alone: not the entries picked under the viewer too.
      e.preventDefault();
      e.stopPropagation();
      copyPhoto(displayId);
    }
  };
  useEffect(() => {
    // Before the sheet's own Escape handler, so Escape closes only the photo.
    const onKey = (e: KeyboardEvent) => onKeyRef.current(e);
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);

  if (!ids.length) return null;

  return createPortal(
    <Shield>
    <div
      ref={zoom.area}
      className={`dialog-backdrop viewer${ids.length > 1 ? ' viewer--strip' : ''}${info ? ' viewer--info' : ''}`}
      role="dialog"
      aria-modal="true"
      aria-label={video ? 'Video' : 'Photo'}
      {...backdrop}
      {...swipe.handlers}
    >
      {video ? (
        <span
          className="viewer__video"
          style={swipe.style}
          onContextMenu={(e) => {
            if (e.shiftKey) {
              e.stopPropagation();
              return;
            }
            e.preventDefault();
            e.stopPropagation();
            const point = { x: e.clientX, y: e.clientY };
            if (onMenu) onMenu(at, point);
            else setMenu(point);
          }}
        >
          <VideoPlayer key={ids[at]} file={video} autoPlay />
        </span>
      ) : playingLive && liveUrl ? (
        <video
          ref={liveVideoRef}
          key={motion?.id}
          className="viewer__img viewer__live-video"
          style={swipe.style}
          src={liveUrl}
          poster={url ?? undefined}
          autoPlay
          playsInline
          onEnded={() => setPlayingLive(false)}
          onError={() => setPlayingLive(false)}
          onClick={(e) => {
            e.stopPropagation();
            setPlayingLive(false);
          }}
          onContextMenu={(e) => {
            if (e.shiftKey) {
              e.stopPropagation();
              return;
            }
            e.preventDefault();
            e.stopPropagation();
            const point = { x: e.clientX, y: e.clientY };
            if (onMenu) onMenu(at, point);
            else setMenu(point);
          }}
        />
      ) : url ? (
        <img
          className="viewer__img"
          src={!externalUrl && full && full !== fullFailedUrl ? full : url}
          alt={`Photo ${at + 1} of ${ids.length}`}
          referrerPolicy={externalUrl ? 'no-referrer' : undefined}
          onError={
            externalUrl
              ? externalImg.onError
              : () => {
                  if (full && full !== fullFailedUrl) setFullFailedUrl(full);
                }
          }
          {...zoom.image}
          style={zoom.zoom.scale === 1 && swipe.style ? { ...zoom.image.style, ...swipe.style } : zoom.image.style}
          onContextMenu={(e) => {
            // Shift or external feed photos keep the browser's native image menu.
            if (e.shiftKey || externalUrl) {
              e.stopPropagation();
              return;
            }
            e.preventDefault();
            // Not the entry's menu, for the bubble the viewer opened from.
            e.stopPropagation();
            const point = { x: e.clientX, y: e.clientY };
            if (onMenu) onMenu(at, point);
            else setMenu(point);
          }}
        />
      ) : (
        <p className="viewer__note">
          {externalUrl && externalImg.broken
            ? 'This image couldn’t be loaded.'
            : state === 'loading'
              ? 'Loading photo…'
              : 'This photo isn’t available yet.'}
        </p>
      )}
      {!video && zoom.zoom.scale > 1 && (
        <button type="button" className="viewer__fit" title="Fit the photo to the screen (0)" onClick={zoom.fit}>
          {Math.round(zoom.zoom.scale * 100)}% · Fit
        </button>
      )}
      {caption?.(at)}
      {currentCard && !currentCard.deleted && <ViewerSocial card={currentCard} hasCaption={!!caption} onClose={onClose} onReply={onReply} />}
      {stackBar?.(at, pickAt)}
      {ids.length > 1 && (
        <>
          <button type="button" className="viewer__nav viewer__nav--prev" aria-label="Previous" onClick={() => step(-1)}>
            <Icon name="left" />
          </button>
          <button type="button" className="viewer__nav viewer__nav--next" aria-label="Next" onClick={() => step(1)}>
            <Icon name="right" />
          </button>
          <span className="viewer__count">
            {at + 1} / {ids.length}
          </span>
          <div className="viewer__strip" role="group" aria-label="All of them">
            {ids.map((id, i) => {
              const rawExt = externalUrls?.get(id);
              const safe = rawExt ? safeHttpHref(rawExt) : null;
              const ext = safe && !isShortMediaDestructiveUrl(safe) ? safe : undefined;
              return (
                <StripThumb
                  key={id}
                  id={ext ? id : displayPhotoId(id, facts?.get(id))}
                  externalUrl={ext}
                  proxyExternalOnError={proxyExternalOnError}
                  allowExternalHttpProxy={allowExternalHttpProxy || proxyExternalOnError}
                  video={ext ? undefined : videos?.get(id)}
                  label={`${!ext && videos?.has(id) ? 'Video' : 'Photo'} ${i + 1} of ${ids.length}`}
                  current={i === at}
                  onPick={() => pickAt(i)}
                />
              );
            })}
          </div>
        </>
      )}
      <div className="viewer__bar">
        {motion && (
          <button
            type="button"
            className={`viewer__btn viewer__live-btn${playingLive ? ' is-on' : ''}`}
            aria-label={playingLive ? 'Stop Live Photo' : 'Play Live Photo'}
            aria-pressed={playingLive}
            title={playingLive ? 'Stop Live Photo (L)' : 'Play Live Photo (L)'}
            onClick={toggleLive}
          >
            <Icon name="live" size={16} />
            <span>LIVE</span>
          </button>
        )}
        {canEdit && (
          <button
            type="button"
            className={`viewer__btn viewer__fav-btn${favorite ? ' is-on' : ''}`}
            aria-label={favorite ? 'Remove from Favorites' : 'Add to Favorites'}
            aria-pressed={favorite}
            title={favorite ? 'Remove from Favorites (F)' : 'Add to Favorites (F)'}
            onClick={toggleFavorite}
          >
            <Icon name="star" />
          </button>
        )}
        {canEdit && !video && (
          <button
            type="button"
            className={`viewer__btn viewer__edit-btn${shown?.edit ? ' is-edited' : ''}`}
            aria-label="Edit photo"
            title="Edit photo (E)"
            onClick={() => setEditing(true)}
          >
            <Icon name="crop" />
          </button>
        )}
        {trashable && (
          <button type="button" className="viewer__btn viewer__trash-btn" aria-label="Move to Trash" title="Move to Trash" onClick={() => onTrash(at)}>
            <Icon name="trash" />
          </button>
        )}
        {externalUrl && onSaveExternal && (
          <button
            type="button"
            className="viewer__btn"
            disabled={!!savingExternal}
            aria-label="Save photo to Drive"
            title="Save photo to Drive"
            onClick={() => onSaveExternal(externalUrl)}
          >
            <Icon name="download" />
          </button>
        )}
        {externalUrl && (
          <a
            className="viewer__btn"
            href={externalUrl}
            target="_blank"
            rel="noopener noreferrer"
            aria-label="Open original image"
            title="Open original image"
          >
            <Icon name="open" />
          </a>
        )}
        {!externalUrl && (
          <button type="button" className={`viewer__btn viewer__info-btn${info ? ' is-on' : ''}`} aria-label="Details" aria-pressed={info} title="Details (I)" onClick={toggleInfo}>
            <Icon name="info" />
          </button>
        )}
        <button type="button" className="viewer__btn viewer__close" aria-label="Close" onClick={onClose}>
          ×
        </button>
      </div>
      {!externalUrl && info && currentId && <PhotoInfo id={currentId} facts={shown} video={video} card={currentCard} canEdit={canEdit} onClose={toggleInfo} onCloseViewer={onClose} />}
      {editing && currentId && currentCard && !video && <PhotoEditor id={currentId} facts={shown} card={currentCard} onClose={() => setEditing(false)} />}
      {menu && currentId && (
        <PhotoMenu
          id={displayId}
          photoId={currentId}
          video={video}
          facts={shown}
          cardId={currentCard?.id}
          onBeforeNavigate={onClose}
          at={menu}
          onClose={() => setMenu(null)}
        />
      )}
    </div>
    </Shield>,
    document.body,
  );
}

/** Reactions, comments and reply controls inside `PhotoViewer` so photo/video entries act just like normal entries. */
function ViewerSocial({
  card,
  hasCaption,
  onClose,
  onReply,
}: {
  card: NoteCard | TodoCard;
  hasCaption: boolean;
  onClose: () => void;
  onReply?: (card: NoteCard | TodoCard) => void;
}) {
  const navigate = useNavigate();
  const location = useLocation();
  const replyInJournal = useReplyInJournal();
  const canComment = useCanComment(card);
  const comments = useCardsSelect((v) => v.commentCounts.get(card.id) ?? 0);
  const openComments = () => {
    onClose();
    void navigate(cardPath(card), { state: sheetState(location, card, { comments: true }) });
  };
  const reply = () => {
    onClose();
    if (onReply) onReply(card);
    else replyInJournal(card);
  };
  return (
    <div
      className={`viewer__social${hasCaption ? ' viewer__social--below' : ''}`}
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
    >
      <ReactionsRow card={card} />
      {(canComment || comments > 0) && (
        <button
          type="button"
          className="viewer__social-btn"
          aria-label={comments > 0 ? `${comments} open comments` : 'Comment'}
          title={comments > 0 ? `${comments} open comments` : 'Comment'}
          onClick={openComments}
        >
          <Icon name="comment" size={14} />
          {comments > 0 && <span>{comments}</span>}
        </button>
      )}
      {!card.archived && (
        <button type="button" className="viewer__social-btn" aria-label="Reply" title="Reply" onClick={reply}>
          <Icon name="reply" size={14} />
        </button>
      )}
    </div>
  );
}

/** A photo's own menu, on a right-click: copy it; or a video's, to download it. */
function PhotoMenu({
  id,
  photoId,
  video,
  facts,
  cardId,
  onBeforeNavigate,
  at,
  onClose,
}: {
  id: string;
  photoId: string;
  video?: FileInfo;
  facts?: PhotoFacts;
  cardId?: string;
  onBeforeNavigate?: () => void;
  at: Point;
  onClose: () => void;
}) {
  return createPortal(
    <Shield>
      <ContextMenu at={at} label={video ? 'Video' : 'Photo'} onClose={onClose}>
        {video ? (
          <VideoItems video={video} place={facts?.place} cardId={cardId} onBeforeNavigate={onBeforeNavigate} onClose={onClose} />
        ) : (
          <PhotoItems id={id} photoId={photoId} original={facts?.original} place={facts?.place} cardId={cardId} onBeforeNavigate={onBeforeNavigate} onClose={onClose} />
        )}
      </ContextMenu>
    </Shield>,
    document.body,
  );
}

/**
 * One photo in the viewer's bottom row, whole, at the row's height; the one shown scrolls into the middle of the row.
 * It loads once it's near sight in the row, which can hold every photo there is.
 */
function StripThumb({
  id,
  externalUrl,
  proxyExternalOnError = false,
  allowExternalHttpProxy = false,
  video,
  label,
  current,
  onPick,
}: {
  id: string;
  externalUrl?: string;
  proxyExternalOnError?: boolean;
  allowExternalHttpProxy?: boolean;
  video?: FileInfo;
  label: string;
  current: boolean;
  onPick: () => void;
}) {
  const ref = useRef<HTMLButtonElement>(null);
  const seen = useInView(ref, '0px 400px', true);
  useEffect(() => {
    const el = ref.current;
    const row = el?.parentElement;
    // The row alone scrolls (it's what the thumbnail is placed in), not the page under the viewer.
    if (!current || !el || !row) return;
    const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    row.scrollTo({ left: el.offsetLeft - (row.clientWidth - el.offsetWidth) / 2, behavior: still ? 'auto' : 'smooth' });
  }, [current]);
  return (
    <button ref={ref} type="button" className={`viewer__thumb${current ? ' is-current' : ''}`} aria-label={label} aria-current={current || undefined} onClick={onPick}>
      {seen || current ? (
        externalUrl ? (
          <ExternalStripImage
            externalUrl={externalUrl}
            proxyOnError={proxyExternalOnError}
            allowHttpProxy={allowExternalHttpProxy}
          />
        ) : video ? (
          <VideoStill file={video} />
        ) : (
          <StripImage id={id} />
        )
      ) : (
        <Icon name={video ? 'video' : 'image'} size={16} />
      )}
      {video && <VideoMark duration={video.duration} />}
    </button>
  );
}

function ExternalStripImage({
  externalUrl,
  proxyOnError = false,
  allowHttpProxy = false,
}: {
  externalUrl: string;
  proxyOnError?: boolean;
  allowHttpProxy?: boolean;
}) {
  const { displaySrc, broken, onError } = useFeedImageSrc(externalUrl, { proxyOnError, allowHttpProxy });
  return !broken && displaySrc ? (
    <img src={displaySrc} alt="" referrerPolicy="no-referrer" draggable={false} onError={onError} />
  ) : (
    <Icon name="image" size={16} />
  );
}

function StripImage({ id }: { id: string }) {
  const { url } = usePhotoUrl(id, 240);
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  return url && failedUrl !== url ? (
    <img src={url} alt="" draggable={false} onError={() => setFailedUrl(url)} />
  ) : (
    <Icon name="image" size={16} />
  );
}

const INFO_KEY = 'notes-app:photo-info';
/** Whether the details were open when last shown, on this device, as a photo library keeps them. */
function infoOpen(): boolean {
  try {
    return localStorage.getItem(INFO_KEY) === '1' && window.matchMedia('(min-width: 860px)').matches;
  } catch {
    return false;
  }
}
function rememberInfo(open: boolean) {
  try {
    localStorage.setItem(INFO_KEY, open ? '1' : '0');
  } catch {
    // Not kept: it opens closed next time.
  }
}

/**
 * The photo's original, to show in the copy's place once zoomed in, as a photo library loads the full photo then:
 * from the server as it is (the browser keeps it), or opened here when sealed. Shown only once it's loaded. For a
 * HEIC on a browser that can't draw it natively (Chrome, Firefox), falls back to decoding it on the device with WASM;
 * formats that still can't be drawn (a RAW) leave the copy.
 */
function useOriginalWhenZoomed(id: string, original: PhotoOriginal | undefined, zoomed: boolean): string | null {
  const { photos } = useServices();
  const [loaded, setLoaded] = useState<{ id: string; url: string; photos: typeof photos } | null>(null);
  const owned = useRef<string | null>(null);
  const originalId = original?.id;
  const want = zoomed && !!originalId;

  const revokeOwned = () => {
    if (owned.current) {
      URL.revokeObjectURL(owned.current);
      owned.current = null;
    }
  };

  useEffect(() => revokeOwned, []);

  // Revoke any decoded HEIC blob URL as soon as we switch photos or accounts instead of retaining it until viewer close.
  useEffect(() => {
    if (loaded && (loaded.id !== originalId || loaded.photos !== photos)) {
      revokeOwned();
      setLoaded(null);
    }
  }, [originalId, photos, loaded]);

  useEffect(() => {
    if (!want || !original || !originalId || (loaded?.id === originalId && loaded.photos === photos)) return;
    let live = true;
    const ac = new AbortController();
    void photos.playAddress(originalId).then(
      (url) => {
        if (!url || !live) return;
        const img = new Image();
        img.onload = () => {
          if (!live) return;
          revokeOwned();
          setLoaded({ id: originalId, url, photos });
        };
        img.onerror = () => {
          if (!live || !isHeicMimeOrName(original.mime, original.name)) return;
          void fetch(url, { credentials: 'same-origin', signal: ac.signal })
            .then((res) => (res.ok ? res.blob() : null))
            .then((blob) => (blob && live ? renderHeicToJpeg(blob, null, 0.92) : null))
            .then((rendered) => {
              if (!rendered) return;
              const decodedUrl = URL.createObjectURL(rendered.blob);
              if (!live) {
                URL.revokeObjectURL(decodedUrl);
                return;
              }
              revokeOwned();
              owned.current = decodedUrl;
              setLoaded({ id: originalId, url: decodedUrl, photos });
            })
            .catch(() => undefined);
        };
        img.src = url;
      },
      () => undefined,
    );
    return () => {
      live = false;
      ac.abort();
    };
  }, [want, original, originalId, loaded, photos]);
  return loaded && loaded.id === originalId && loaded.photos === photos && id ? loaded.url : null;
}
