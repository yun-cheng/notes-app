import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type ReactNode, type RefObject } from 'react';
import { afterClosing, useBackToClose } from './backStack';
import { useEscapeToClose } from './useEscapeToClose';
import { currentVisualViewport, isEditableElement, onVisualViewportChange } from './useVisualViewport';
import { endOf, isInputControlSelection, offerWordStyles, styledWords } from './bubbleWords';
import type { ChipAnchor } from './clipboardChoice';
import { clipboardPrefs } from './clipboardPrefs';
import { createPortal } from 'react-dom';
import type { NoteCard, TodoCard } from '../domain/types';
import { useCards } from '../state/CardsContext';
import { useEntryViewOnly } from './BubbleTools';
import { entries, useEntryActions, writeClipboard } from './entryActions';
import { useCopyPhoto } from './copyPhoto';
import { ColorSwatches } from './EntryStyle';
import { Icon, type IconName } from './Icon';
import { useSelection } from './selection';
import { ShareDialog } from './ShareDialog';
import { PlacePicker } from './PlacePicker';
import { DuePanel, DueSheet } from './TodoDue';
import { PHONE_QUERY, useMediaQuery } from './useMediaQuery';
import { ReminderDialog } from './ReminderPicker';
import { canScheduleExistingCard, useScheduleExistingEntry } from './useScheduleExisting';
import { canRemindEveryone as vaultAllowsRemindEveryone, formatReminderTime } from '../domain/entryReminders';
import { deleteEntryReminder, rescheduleEntryReminder, setEntryReminder, useCardReminders } from '../state/entryReminders';
import { TagPicker } from './components';
import { useCanRestore, useInTrash, usePermissions, useViewOnly } from './viewOnly';
import { useSaveAsTemplate, useStartFromTemplate } from './useTemplates';
import { isStack, stackPlan } from '../domain/stacks';
import { useCanChangeVaults, VaultChoices } from './VaultChoices';
import { useTakeOut } from './useStacking';
import { useLocation, useNavigate } from 'react-router';
import { displayPhotoId, displayTitle, locationMapUrl, mediaItems, photoFactsIn, storedPages, textToDoc, type FileInfo, type PhotoOriginal } from '../domain/content';
import { useAuthor } from './useSaveEntry';
import { onEveryPage } from '../domain/library';
import { useFileActions } from './files';
import { useSaveOriginal } from './photoActions';
import { usePlacePoints } from './photoPlaces';
import { cardPath, entryLink, mapFocusPath, sheetState } from './paths';
import { useSayReminderSet } from './useSayReminderSet';
import { useToast } from './Toast';
import { DriveLinkItems } from './driveLink';
import { googleSearchUrl, googleTranslateUrl, openOutside } from './translate';
import { BUILTIN_ALL } from '../domain/chatFolders';
import { isFeedSpace, isVaultAdmin, normalizeFeedAuthorMatchKey, normalizeFeedMuteList, parseVaultChatSettings } from '../domain/chatSettings';
import { formatFeedAuthor, isGenericAnonymousAuthor } from '../domain/feedDisplay';
import { safeHttpHref } from '../domain/feedParser';
import { useSaveFeedImagesToDrive } from './feedMediaSave';
import { markFeedCardRead, markFeedCardUnread, useIsFeedCardRead } from './feedReadState';
import { useFeedVote } from './useFeedVote';
import { useVaultSaver } from './AiAccessField';
import { useUndo } from './useUndo';
import { canDeleteInTelegram } from '../telegram/deleting';
import { telegramOn } from '../telegram/status';
import {
  createStickerCollection,
  FAVORITE_STICKERS_KEY,
  isFavoriteSticker,
  isStickerInCollection,
  readFavoriteStickers,
  readStickerCollections,
  STICKER_COLLECTIONS_KEY,
  stickerOfCard,
  toggleFavoriteSticker,
  toggleStickerInCollection,
  type StickerCollection,
} from '../domain/stickers';
import { saveStickerCollections, saveStickerFavorites } from '../state/stickerSync';
import { SpaceAvatar } from './Avatar';
import { forwardDestinations, forwardSpaceIcon, useForwardEntries } from './forwardEntry';
import { buildSpacePickerFolders, filterSpacePickerDestinations } from './SpacePickerDialog';
import { authorForVault, isOwnAuthor } from './spaceMembers';
import { formatSeenBy, seenByForEntry, useSpacePresenceContext } from './spacePresence';

type Entry = NoteCard | TodoCard;

export interface Point {
  x: number;
  y: number;
}

/** Events inside a portal still reach the bubble through React, so they're stopped before they open or pick it. */
const stop = (e: { stopPropagation: () => void }) => e.stopPropagation();
export const Shield = ({ children }: { children: ReactNode }) => (
  <div
    style={{ display: 'contents' }}
    onClick={stop}
    onDoubleClick={stop}
    onMouseDown={stop}
    onPointerDown={stop}
    onKeyDown={stop}
    onContextMenu={(e) => {
      if (!(e.target instanceof Element && e.target.closest('input, textarea, a[href]'))) e.preventDefault();
      stop(e);
    }}
  >
    {children}
  </div>
);

/** What a bubble adds to its menu: opening it, replying to it, and translating what it shows. */
export interface MenuExtras {
  /** Opens the entry in its sheet, to edit where it may be changed. */
  open?: (edit?: boolean) => void;
  /** Starts a reply to this entry (optionally quoting highlighted text) in the journal box. */
  reply?: (quote?: string) => void;
  translate?: () => void;
  /** Showing a translation: the item takes it away instead. */
  translated?: boolean;
  /** Source language name of the active translation (shown cleanly inside the context menu, not blocking a row in the bubble). */
  translatedFrom?: string;
  /** Human-readable translation engine name (e.g. `Gemma 4` or `Browser (on-device)`). */
  translatedBy?: string;
  /** A translation kept but not shown, by the language it's in: the item shows it again, asking nothing. */
  keptIn?: string;
  /** Translated in the bubble, on the device or by the server; otherwise it's Translate with Google. */
  translatesHere?: boolean;
  /** Saves the active translation as a new page on this entry (moved into the context menu). */
  saveTranslationAsPage?: () => void;
  /** Turns on whole-space translation from a single translated entry (moved into the context menu). */
  translateSpace?: () => void;
  /** True while whole-space translation is enabled, so manual Translate on untranslated/skipped entries is one click away. */
  spaceTranslateOn?: boolean;
  /** Current feed ranking vote (`1` = More, `-1` = Less, `0` = neutral). */
  feedVote?: -1 | 0 | 1;
  /** Toggle "More like this" feed ranking signal. */
  onFeedMore?: () => void;
  /** Toggle "Less like this" feed ranking signal. */
  onFeedLess?: () => void;
  /** Custom pin handler (e.g. records a feed ranking signal alongside pinning). */
  onFeedPin?: () => void;
  /** Hook fired when opening the original feed URL from the context menu. */
  onFeedOpenOriginal?: () => void;
  /** Suppresses the batch-selection `Select` item in views that don't support multi-select (e.g. For You Newsroom). */
  hideSelect?: boolean;
}

/**
 * Returns the trimmed text and cloned range of a non-collapsed DOM selection that belongs to `container`,
 * ignoring selections inside form controls (`input`, `textarea`, `select`).
 */
export function selectedWordsIn(container: Node, selection: Selection | null): { text: string; range: Range } | null {
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return null;
  const range = selection.getRangeAt(0);
  if (isInputControlSelection(range)) return null;
  const inContainer =
    (selection.anchorNode !== null && container.contains(selection.anchorNode)) ||
    (selection.focusNode !== null && container.contains(selection.focusNode));
  if (!inContainer) return null;
  const text = selection.toString().trim();
  if (!text) return null;
  return { text, range: range.cloneRange() };
}

/** True when pointer `(x, y)` lies on or within `slop` px of any rendered box of `range`. */
export function pointNearRange(range: Range, x: number, y: number, slop = 6): boolean {
  const rawRects = typeof range.getClientRects === 'function' ? Array.from(range.getClientRects()) : [];
  const rects = rawRects.length > 0 ? rawRects : [range.getBoundingClientRect()];
  return rects.some(
    (r) =>
      (r.width > 0 || r.height > 0) &&
      x >= r.left - slop &&
      x <= r.right + slop &&
      y >= r.top - slop &&
      y <= r.bottom + slop,
  );
}

/** Point where a context menu opens: the pointer coordinates, else near the selected text or container corner (Menu key / Shift+F10). */
function contextMenuPoint(e: { clientX: number; clientY: number }, fallbackEl: Element, range?: Range | null): Point {
  if (e.clientX || e.clientY) return { x: e.clientX, y: e.clientY };
  if (range) {
    const sr = range.getBoundingClientRect();
    if (sr.width > 0 || sr.height > 0) return { x: sr.left + 12, y: sr.bottom + 4 };
  }
  const r = fallbackEl.getBoundingClientRect();
  return { x: r.left + 12, y: r.top + 12 };
}

/**
 * An entry's menu: from a right-click on its bubble, or the menu key or Shift+F10 on it. A right-click on text selected in
 * the bubble gets a menu for those words instead (`TextMenu`), one on a link a menu to open it or copy its
 * address (`LinkItems`), and one on a photo a menu to copy it (`PhotoItems`). With Shift it gets the browser's own menu. On a touch screen a long press keeps picking the
 * entry; its sheet has every action.
 */
export function useEntryMenu(card: Entry, extras: MenuExtras = {}) {
  const [at, setAt] = useState<Point | null>(null);
  const [words, setWords] = useState<{ text: string; end: ChipAnchor } | null>(null);
  const [link, setLink] = useState<string | null>(null);
  const [photo, setPhoto] = useState<string | null>(null);
  const [sharing, setSharing] = useState(false);
  const [placing, setPlacing] = useState(false);
  const { repo } = useCards();
  const { said } = useUndo();

  const onContextMenu = (e: ReactMouseEvent<HTMLElement>) => {
    if (e.shiftKey || (e.target instanceof Element && e.target.closest('input, textarea, select, .clip-choice'))) return;
    setLink(e.target instanceof Element ? (e.target.closest<HTMLAnchorElement>('a[href]')?.href ?? null) : null);
    setPhoto(photoAt(e.target));
    // Taken now: the menu takes the focus, and with it the selection.
    const picked = selectedWordsIn(e.currentTarget, window.getSelection());
    setWords(picked ? { text: picked.text, end: endOf(picked.range) } : null);
    e.preventDefault();
    setAt(contextMenuPoint(e, e.currentTarget, picked?.range));
  };

  const openAt = (point: Point) => {
    setLink(null);
    setPhoto(null);
    setWords(null);
    setAt(point);
  };

  const view = (
    <>
      {at &&
        createPortal(
          <Shield>
            {photo ? (
              (() => {
                const facts = photoFactsIn([card.content, ...storedPages(card)], photo);
                return (
                  <ContextMenu at={at} label="Photo" onClose={() => setAt(null)}>
                    <PhotoItems id={displayPhotoId(photo, facts)} photoId={photo} original={facts.original} place={facts.place} cardId={card.id} onClose={() => setAt(null)} />
                  </ContextMenu>
                );
              })()
            ) : words ? (
              <TextMenu card={card} words={words.text} end={words.end} at={at} link={link} onReply={extras.reply} onClose={() => setAt(null)} />
            ) : link ? (
              <ContextMenu at={at} label="Link" onClose={() => setAt(null)}>
                <LinkItems href={link} onClose={() => setAt(null)} />
              </ContextMenu>
            ) : (
              <EntryMenu card={card} at={at} extras={extras} onShare={() => afterClosing(() => setSharing(true))} onPlace={() => afterClosing(() => setPlacing(true))} onClose={() => setAt(null)} />
            )}
          </Shield>,
          document.body,
        )}
      {sharing &&
        createPortal(
          <Shield>
            <ShareDialog card={card} onClose={() => setSharing(false)} />
          </Shield>,
          document.body,
        )}
      {placing && (
        <Shield>
          <PlacePicker
            initial={card.location}
            onSave={(location) => {
              const action = repo.action();
              void repo.update(card.id, { location });
              said(location ? 'Location saved' : 'Location removed', action);
            }}
            onClose={() => setPlacing(false)}
          />
        </Shield>
      )}
    </>
  );
  return { onContextMenu, openAt, view };
}

/**
 * Right-click and keyboard (`ContextMenu` / `Shift+F10`) menu for the read-only full-page feed post view
 * (`EntrySheet` `.feed-post-page`): shows `TextMenu` when text is selected inside `bodyRef` (and the pointer falls
 * on/near the selection, or triggered via keyboard), and `PhotoItems`/`VideoItems`/`LinkItems` when right-clicking an
 * attached photo, video, or link. Unselected blank areas, external images/videos, and distant clicks keep the browser's menu.
 */
export function useFeedReaderMenu(card: Entry, bodyRef: RefObject<HTMLElement | null>, enabled = true) {
  const [menu, setMenu] = useState<{
    at: Point;
    words: { text: string; end: ChipAnchor } | null;
    link: string | null;
    photo: string | null;
    video: FileInfo | null;
  } | null>(null);

  useEffect(() => {
    if (!enabled) return;
    const bodyEl = bodyRef.current;
    if (!bodyEl) return;
    // Listen on `.feed-post-page` (the focus container) so keyboard Shift+F10 / ContextMenu key reaches us even when
    // focus sits on `.feed-post-page` rather than a focusable child inside `.feed-post-page__body`.
    const hostEl = bodyEl.closest<HTMLElement>('.feed-post-page') ?? bodyEl;

    const onContextMenu = (e: MouseEvent) => {
      if (e.defaultPrevented || e.shiftKey) return;
      const target = e.target instanceof Node ? e.target : null;
      const targetEl = target instanceof Element ? target : target?.parentElement ?? null;
      if (targetEl?.closest('input, textarea, select, .clip-choice, [role="menu"]')) return;
      const isPointer = !!(e.clientX || e.clientY);
      const inBody = !!target && bodyEl.contains(target);
      const headerLink = !inBody ? (targetEl?.closest<HTMLAnchorElement>('.feed-post-page__head a[href]')?.href ?? null) : null;
      // Ignore non-link right-clicks in the sticky header bar; allow external links in the sticky header
      // (such as "Open original") and keyboard triggers fired on `.feed-post-page` itself.
      if (!inBody && !headerLink && (isPointer || target !== hostEl)) return;

      const hitPhoto = inBody ? photoAt(target) : null;
      const hitVideo = inBody ? videoAt(target) : null;
      const hitLink = inBody ? (targetEl?.closest<HTMLAnchorElement>('a[href]')?.href ?? null) : headerLink;
      const rawPicked = headerLink ? null : selectedWordsIn(bodyEl, window.getSelection());
      // For pointer clicks, only treat a selection as active when clicking on/near the highlighted text so a stale
      // selection never hijacks unrelated links, external images/videos, blank space, or distant comments.
      const picked =
        rawPicked && (!isPointer || pointNearRange(rawPicked.range, e.clientX, e.clientY)) ? rawPicked : null;
      if (!picked && !hitPhoto && !hitVideo && !hitLink) return;

      e.preventDefault();
      setMenu({
        at: contextMenuPoint(e, targetEl ?? bodyEl, picked?.range),
        words: picked ? { text: picked.text, end: endOf(picked.range) } : null,
        link: hitLink,
        photo: hitPhoto,
        video: hitVideo,
      });
    };

    hostEl.addEventListener('contextmenu', onContextMenu);
    return () => hostEl.removeEventListener('contextmenu', onContextMenu);
  }, [bodyRef, enabled]);

  const close = () => setMenu(null);
  const view = menu
    ? createPortal(
        <Shield>
          {menu.photo ? (
            (() => {
              const facts = photoFactsIn([card.content, ...storedPages(card)], menu.photo);
              return (
                <ContextMenu at={menu.at} label="Photo" onClose={close}>
                  <PhotoItems id={displayPhotoId(menu.photo, facts)} photoId={menu.photo} original={facts.original} place={facts.place} cardId={card.id} onClose={close} />
                </ContextMenu>
              );
            })()
          ) : menu.video ? (
            <ContextMenu at={menu.at} label="Video" onClose={close}>
              <VideoItems video={menu.video} cardId={card.id} onClose={close} />
            </ContextMenu>
          ) : menu.words ? (
            <TextMenu card={card} words={menu.words.text} end={menu.words.end} at={menu.at} link={menu.link} onClose={close} />
          ) : menu.link ? (
            <ContextMenu at={menu.at} label="Link" onClose={close}>
              <LinkItems href={menu.link} onClose={close} />
            </ContextMenu>
          ) : null}
        </Shield>,
        document.body,
      )
    : null;

  return { view };
}

interface MenuProps {
  card: Entry;
  at: Point;
  extras: MenuExtras;
  onShare: () => void;
  /** Where it was written, set or moved on a map (`PlacePicker`). */
  onPlace: () => void;
  onClose: () => void;
}

/** Words shown in a menu item: the start of them, in quotes. */
const quoted = (words: string) => {
  const line = words.replace(/\s+/g, ' ');
  return `“${line.length > 24 ? `${line.slice(0, 23).trimEnd()}…` : line}”`;
};

/**
 * Words selected in a bubble, right-clicked: copy them (in the Copy setting's style), and what `WordItems` offers,
 * a new note going in the same vault as the entry where this account may write there. Shift with the right-click
 * still gives the browser's own menu.
 */
function TextMenu({
  card,
  words,
  end,
  at,
  link,
  onReply,
  onClose,
}: {
  card: Entry;
  words: string;
  end: ChipAnchor;
  at: Point;
  link?: string | null;
  onReply?: (quote?: string) => void;
  onClose: () => void;
}) {
  const { vaults } = useCards();
  const may = usePermissions();
  const viewOnly = useViewOnly();
  const toast = useToast();
  const canReply = !!onReply && !viewOnly && !card.archived && !card.deleted;
  const homeVault = vaults.find((v) => v.id === card.vaultId);
  // Notes created from feed entries land in the user's own default writable space rather than a read-only Feed Space.
  const targetVaultId = !card.feed && may(card).edit && (!homeVault || !isFeedSpace(homeVault)) ? card.vaultId : undefined;
  // In the Copy setting's style, with the chip under where the words end.
  const copy = async () => {
    const style = clipboardPrefs().copy;
    const { text, html } = styledWords(words, style);
    if (await writeClipboard(text, undefined, html)) offerWordStyles(words, style, end);
    else toast("Couldn't copy here.");
  };
  return (
    <ContextMenu at={at} label="Selected text" onClose={onClose}>
      {link && <LinkItems href={link} onClose={onClose} />}
      <div className="style-menu__group">
        <Item icon="copy" onClick={() => (onClose(), void copy())}>
          Copy
        </Item>
        {canReply && (
          <Item icon="reply" onClick={() => (onClose(), onReply!(words))}>
            Reply to selection
          </Item>
        )}
      </div>
      <WordItems words={words} vaultId={targetVaultId} onClose={onClose} />
      <span className="context-menu__note context-menu__note--desktop">Shift-right-click for the browser's menu</span>
    </ContextMenu>
  );
}

/**
 * What can be done with words selected, after copying them: start a new note with them (in `vaultId`, else the
 * account's own vault), look them up on Google or translate them with Google (both open a new tab, and send the
 * words there).
 */
export function WordItems({ words, vaultId, onClose }: { words: string; vaultId?: string; onClose: () => void }) {
  const { repo } = useCards();
  const viewOnly = useViewOnly();
  const toast = useToast();
  const { undoButton } = useUndo();
  const navigate = useNavigate();
  const location = useLocation();
  const run = (work: () => unknown) => () => {
    onClose();
    void work();
  };
  const newNote = async () => {
    const action = repo.action();
    const note = await repo.createNote({ content: textToDoc(words), vaultId });
    toast('Made a new note from the selection', {
      actions: [
        { label: 'Open', run: () => void navigate(cardPath(note), { state: sheetState(location, note, { edit: true }) }) },
        undoButton(action),
      ],
    });
  };
  return (
    <>
      {!viewOnly && (
        <div className="style-menu__group">
          <Item icon="plus" onClick={run(newNote)}>
            New note from selection
          </Item>
        </div>
      )}
      <div className="style-menu__group">
        <Item icon="search" onClick={run(() => openOutside(googleSearchUrl(words)))}>
          Search Google for {quoted(words)}
        </Item>
        <Item icon="translate" onClick={run(() => openOutside(googleTranslateUrl(words)))}>
          Translate with Google
        </Item>
      </div>
    </>
  );
}

function validPlace(loc: { lat: number; lng: number } | null | undefined): loc is { lat: number; lng: number; label?: string } {
  return (
    !!loc &&
    typeof loc.lat === 'number' &&
    typeof loc.lng === 'number' &&
    Number.isFinite(loc.lat) &&
    Number.isFinite(loc.lng) &&
    Math.abs(loc.lat) <= 90 &&
    Math.abs(loc.lng) <= 180 &&
    !(loc.lat === 0 && loc.lng === 0)
  );
}

/** Resolves a card's map place: its own location first, else its first geotagged photo or video. */
function placeForCard(
  card: Entry,
  placePoints: ReadonlyMap<string, { lat: number; lng: number }>,
): { lat: number; lng: number; label?: string; photoId?: string } | null {
  if (validPlace(card.location)) return card.location;
  for (const m of onEveryPage(card, mediaItems)) {
    const pt = placePoints.get(m.id) ?? m.facts?.place;
    if (validPlace(pt)) return { lat: pt.lat, lng: pt.lng, photoId: m.id };
  }
  return null;
}

/** Map actions for a geotagged entry, photo or video: zoom into it on our Map, or open external Google Maps. */
export function LocationItems({
  place,
  cardId,
  photoId,
  onBeforeNavigate,
  onClose,
}: {
  place: { lat: number; lng: number; label?: string };
  cardId?: string;
  photoId?: string;
  onBeforeNavigate?: () => void;
  onClose: () => void;
}) {
  const navigate = useNavigate();
  if (!validPlace(place)) return null;
  return (
    <div className="style-menu__group">
      <Item
        icon="map"
        onClick={() => {
          onClose();
          onBeforeNavigate?.();
          afterClosing(() => void navigate(mapFocusPath(place, { cardId, photoId })));
        }}
      >
        Show on map
      </Item>
      <Item
        icon="open"
        onClick={() => {
          onClose();
          openOutside(locationMapUrl(place));
        }}
      >
        Open in Google Maps
      </Item>
    </div>
  );
}

/** The photo a right-click landed on, by the ID its thumbnail or block carries; null for anything else. */
export const photoAt = (target: EventTarget | null): string | null =>
  (target instanceof Element ? target.closest<HTMLElement>('[data-photo-id]')?.dataset.photoId : null) || null;

/** A photo right-clicked: copy it, to paste as a picture, locate it on a map, or share it by its Google Drive link. */
export function PhotoItems({
  id,
  photoId,
  original,
  place,
  cardId,
  onBeforeNavigate,
  onClose,
}: {
  id: string;
  /** Canonical photo ID in `photoPlaces` when `id` is an edited display photo ID. */
  photoId?: string;
  original?: PhotoOriginal;
  place?: { lat: number; lng: number };
  cardId?: string;
  onBeforeNavigate?: () => void;
  onClose: () => void;
}) {
  const copyPhoto = useCopyPhoto();
  const saveOriginal = useSaveOriginal();
  const placePoints = usePlacePoints();
  const canonicalId = photoId ?? id;
  const resolvedPlace = placePoints.get(canonicalId) ?? place;
  return (
    <>
      <div className="style-menu__group">
        <Item icon="copy" onClick={() => (onClose(), copyPhoto(id))}>
          Copy photo
        </Item>
        {original && (
          <Item icon="download" onClick={() => (onClose(), void saveOriginal(original))}>
            Download original
          </Item>
        )}
      </div>
      {validPlace(resolvedPlace) && (
        <LocationItems place={resolvedPlace} cardId={cardId} photoId={canonicalId} onBeforeNavigate={onBeforeNavigate} onClose={onClose} />
      )}
      <DriveLinkItems id={id} noun="photo" onClose={onClose} />
    </>
  );
}

/** The video a right-click landed on, by the ID and name its player carries; null for anything else. */
export function videoAt(target: EventTarget | null): FileInfo | null {
  const el = target instanceof Element ? target.closest<HTMLElement>('[data-video-id]') : null;
  const id = el?.dataset.videoId;
  return id ? { id, name: el.dataset.videoName || 'Video', mime: el.dataset.videoMime || null, size: null } : null;
}

/** A video right-clicked: download it, as itself, locate it on a map, or share it by its Google Drive link. */
export function VideoItems({
  video,
  place,
  cardId,
  onBeforeNavigate,
  onClose,
}: {
  video: FileInfo;
  place?: { lat: number; lng: number };
  cardId?: string;
  onBeforeNavigate?: () => void;
  onClose: () => void;
}) {
  const act = useFileActions();
  const placePoints = usePlacePoints();
  const resolvedPlace = placePoints.get(video.id) ?? place;
  return (
    <>
      <div className="style-menu__group">
        <Item icon="download" onClick={() => (onClose(), void act(video, true))}>
          Download video
        </Item>
      </div>
      {validPlace(resolvedPlace) && (
        <LocationItems place={resolvedPlace} cardId={cardId} photoId={video.id} onBeforeNavigate={onBeforeNavigate} onClose={onClose} />
      )}
      <DriveLinkItems id={video.id} noun="video" onClose={onClose} />
    </>
  );
}

/** A link right-clicked: open it in a new tab, or copy its address. */
export function LinkItems({ href, onClose }: { href: string; onClose: () => void }) {
  const toast = useToast();
  return (
    <div className="style-menu__group">
      <Item icon="open" onClick={() => (onClose(), openOutside(href))}>
        Open link
      </Item>
      <Item icon="link" onClick={() => (onClose(), void writeClipboard(href).then((ok) => toast(ok ? 'Copied the link' : "Couldn't copy here.")))}>
        Copy link address
      </Item>
    </div>
  );
}

/** What one entry can do, or, right-clicked among several picked ones, what all of them can. */
function EntryMenu({ card, at, extras, onShare, onPlace, onClose }: MenuProps) {
  const { repo, drafts, index, vaults, chatFolders, locked, accountId } = useCards();
  const author = useAuthor();
  const toast = useToast();
  const sayReminderSet = useSayReminderSet();
  const [panel, setPanel] = useState<'tags' | 'due' | 'remind' | 'schedule' | 'vaults' | 'stack' | 'forward' | 'stickerCollections' | 'more' | null>(null);
  const phone = useMediaQuery(PHONE_QUERY);
  const scheduleExisting = useScheduleExistingEntry();
  const cardReminders = useCardReminders(card.id);
  const activeReminder = cardReminders.find((r) => r.userId === accountId && r.scope === 'me') ?? cardReminders[0] ?? null;
  const [forwardQuery, setForwardQuery] = useState('');
  const [forwardFolder, setForwardFolder] = useState<string>(BUILTIN_ALL);
  const [newStickerCol, setNewStickerCol] = useState('');
  const [newStickerColOpen, setNewStickerColOpen] = useState(false);
  const forwardTo = useForwardEntries();
  const presence = useSpacePresenceContext();
  const saveVault = useVaultSaver();
  const isFeedEntry = !!card.feed;
  const isFeedRead = useIsFeedCardRead(card.id, isFeedEntry);
  const ownVote = useFeedVote(card);
  // The feed's own list brings its own, which keep its ranking in step.
  const feedVote = extras.onFeedMore || extras.onFeedLess ? { vote: extras.feedVote, more: extras.onFeedMore, less: extras.onFeedLess } : ownVote;
  const feedMediaSave = useSaveFeedImagesToDrive(isFeedEntry ? card : undefined);
  const forwardSpaces = forwardDestinations(vaults, locked);
  // A line about the chat ("Sam pinned …") belongs where it happened: it's archived or removed, never moved.
  const line = card.type === 'note' && !!card.service;
  const movable = useCanChangeVaults(card) && !line;
  const may = usePermissions();
  const actions = useEntryActions();
  const selection = useSelection();
  const toggleViewOnly = useEntryViewOnly(card);
  const saveAsTemplate = useSaveAsTemplate();
  const startFrom = useStartFromTemplate();
  const viewOnly = useViewOnly();
  const { stackOf, takeOut } = useTakeOut();
  const { said } = useUndo();
  const placePoints = usePlacePoints();
  const entryPlace = placeForCard(card, placePoints);
  const currentStack = stackOf(card);
  const inStack = !viewOnly && !!currentStack;
  const targetStacks = !viewOnly && !isStack(card) && !card.deleted && !line
    ? index.live.filter((c): c is NoteCard => isStack(c) && !c.archived && c.id !== currentStack?.id && may(c).edit)
    : [];
  const can = may(card);
  const trashed = useInTrash();
  const canRestore = useCanRestore();
  const sticker = stickerOfCard(card);
  const [favSticker, setFavSticker] = useState(false);
  const [stickerCols, setStickerCols] = useState<StickerCollection[]>([]);
  useEffect(() => {
    if (!sticker) return;
    let alive = true;
    void Promise.all([repo.getMeta(FAVORITE_STICKERS_KEY), repo.getMeta(STICKER_COLLECTIONS_KEY)]).then(([rawFavs, rawCols]) => {
      if (!alive) return;
      setFavSticker(isFavoriteSticker(readFavoriteStickers(rawFavs), sticker.id));
      setStickerCols(readStickerCollections(rawCols));
    });
    return () => {
      alive = false;
    };
  }, [repo, sticker?.id]);
  const toggleStickerFavorite = async () => {
    if (!sticker) return;
    const prev = readFavoriteStickers(await repo.getMeta(FAVORITE_STICKERS_KEY));
    const { list, added } = toggleFavoriteSticker(prev, sticker);
    await saveStickerFavorites(repo, drafts, list);
    toast(added ? 'Saved to favorite stickers' : 'Removed from favorite stickers');
  };
  const toggleStickerCollection = async (col: StickerCollection) => {
    if (!sticker) return;
    const prev = readStickerCollections(await repo.getMeta(STICKER_COLLECTIONS_KEY));
    const { list, added } = toggleStickerInCollection(prev, col.id, sticker);
    setStickerCols(list);
    await saveStickerCollections(repo, drafts, list);
    toast(added ? `Added to “${col.name}”` : `Removed from “${col.name}”`);
  };
  const createStickerCollectionFromBubble = async () => {
    if (!sticker) return;
    const name = newStickerCol.trim();
    if (!name) return;
    const prev = readStickerCollections(await repo.getMeta(STICKER_COLLECTIONS_KEY));
    const { list, collection } = createStickerCollection(prev, name, sticker);
    if (!collection) return;
    setStickerCols(list);
    setNewStickerCol('');
    await saveStickerCollections(repo, drafts, list);
    toast(`Added to new collection “${collection.name}”`);
  };
  const run = (work: () => unknown) => () => {
    onClose();
    void work();
  };

  // In the Trash: copy, pick, and bring back; nothing else changes an entry there.
  if (trashed) {
    const several = !!selection && selection.has(card.id) && selection.ids.length > 1;
    const ids = several ? selection!.ids : [card.id];
    const restorable = ids.some((id) => {
      const c = index.byId.get(id);
      return !!c && canRestore(c);
    });
    const n = entries(ids.length);
    return (
      <ContextMenu at={at} label={several ? `${n} selected` : 'Entry'} onClose={onClose}>
        <div className="style-menu__group">
          {/* One entry is copied and picked from its bubble; several picked together, here. */}
          {several && <span className="style-menu__label">{n} selected</span>}
          {several && (
            <Item icon="copy" onClick={run(() => actions.copy(ids))}>
              Copy
            </Item>
          )}
          {!several && extras.translate && (
            <Item icon="translate" onClick={run(extras.translate)}>
              {extras.translated ? 'Show original' : extras.keptIn ? `Show in ${extras.keptIn}` : extras.translatesHere ? 'Translate' : 'Translate with Google'}
            </Item>
          )}
          {several && (
            <Item icon="check" onClick={run(() => selection!.clear())}>
              Stop selecting
            </Item>
          )}
        </div>
        {restorable && (
          <div className="style-menu__group">
            <Item icon="undo" onClick={run(() => (selection?.clear(), actions.restore(ids)))}>
              Restore
            </Item>
          </div>
        )}
      </ContextMenu>
    );
  }

  const several = !!selection && selection.has(card.id) && selection.ids.length > 1;
  const pickedCards = several
    ? selection!.ids.map((id) => index.byId.get(id)).filter((c): c is Entry => !!c && c.type !== 'tag' && !c.deleted)
    : [];
  const forwardable = several
    ? pickedCards.filter((c) => !c.viewOnce && !(c.type === 'note' && c.service))
    : line || card.deleted || card.viewOnce
      ? []
      : [card];
  const canForward = !viewOnly && forwardable.length > 0 && forwardSpaces.length > 0;

  if (panel === 'forward') {
    const folderTabs = buildSpacePickerFolders(forwardSpaces, chatFolders);
    const activeFolderId = folderTabs.some((t) => t.id === forwardFolder) ? forwardFolder : BUILTIN_ALL;
    const shownSpaces = filterSpacePickerDestinations(forwardSpaces, activeFolderId, chatFolders, forwardQuery);
    const allFeed = forwardable.every((c) => !!c.feed);
    const panelTitle = allFeed
      ? several
        ? `Save ${entries(forwardable.length)} to Space`
        : 'Save to Space'
      : several
        ? `Forward ${entries(forwardable.length)} to`
        : 'Forward to';
    return (
      <ContextMenu at={at} label={allFeed ? 'Save to Space' : 'Forward to'} onClose={onClose} layout={panel} wide>
        <PanelHeader
          title={panelTitle}
          onBack={() => {
            setForwardQuery('');
            setForwardFolder(BUILTIN_ALL);
            setPanel(null);
          }}
        />
        <div className="style-menu__search">
          <input
            type="search"
            className="pick-menu__search"
            placeholder="Search spaces…"
            aria-label="Filter spaces"
            value={forwardQuery}
            onChange={(e) => setForwardQuery(e.target.value)}
            autoFocus={!phone}
          />
        </div>
        {folderTabs.length > 1 && (
          <div className="space-picker__folders style-menu__folders" role="tablist" aria-label="Filter spaces by folder">
            {folderTabs.map((tab) => (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={tab.id === activeFolderId}
                className={`space-picker__folder${tab.id === activeFolderId ? ' is-active' : ''}`}
                onClick={() => setForwardFolder(tab.id)}
              >
                <span>{tab.label}</span>
              </button>
            ))}
          </div>
        )}
        <div className="style-menu__group style-menu__scroll">
          {shownSpaces.map((dest) => (
            <button
              key={dest.id}
              type="button"
              role="menuitem"
              tabIndex={-1}
              className="context-menu__item style-menu__space-item"
              onClick={run(() => {
                if (several) selection!.clear();
                return forwardTo(forwardable, dest);
              })}
            >
              <span className="style-menu__space-avatar" aria-hidden="true">
                <SpaceAvatar vault={dest} fallbackIcon={forwardSpaceIcon(dest)} size={22} />
              </span>
              <span className="style-menu__space-name">{dest.name}</span>
              {dest.id === card.vaultId && !several && <span className="context-menu__hint">Here</span>}
            </button>
          ))}
          {shownSpaces.length === 0 && <span className="style-menu__label">No matching spaces</span>}
        </div>
      </ContextMenu>
    );
  }

  if (several) {
    const ids = selection!.ids;
    const manageable = pickedCards.filter((c) => may(c).manage);
    const pinnable = pickedCards.filter((c) => !c.archived && !c.template && may(c).pin);
    const removable = manageable.length;
    // Archive while any of them is out in the journal; all archived already, bring them back.
    const archiving = manageable.some((c) => !c.archived);
    const pinning = pinnable.some((c) => !c.pinnedAt);
    const n = entries(ids.length);
    return (
      <ContextMenu at={at} label={`${n} selected`} onClose={onClose}>
        <div className="style-menu__group">
          <span className="style-menu__label">{n} selected</span>
          <Item icon="copy" onClick={run(() => actions.copy(ids))}>
            Copy
          </Item>
          {canForward && (
            <Item icon="forward" onClick={() => setPanel('forward')}>
              Forward to…
            </Item>
          )}
          {removable > 0 && (
            <Item icon="cut" onClick={run(() => (selection!.clear(), actions.cut(ids)))}>
              Cut
            </Item>
          )}
          <Item icon="check" onClick={run(selection!.clear)}>
            Stop selecting
          </Item>
        </div>
        {(pinnable.length > 0 || removable > 0) && (
          <div className="style-menu__group">
            {pinnable.length > 0 && (
              <Item
                icon="pin"
                onClick={run(() => (selection!.clear(), actions.pin(ids, pinning)))}
              >
                {pinning ? 'Pin' : 'Unpin'}
              </Item>
            )}
            {removable > 0 && (
              <>
                <Item icon="archive" onClick={run(() => (selection!.clear(), actions.archive(ids, archiving)))}>
                  {archiving ? 'Archive' : 'Unarchive'}
                </Item>
                <Item icon="trash" danger onClick={run(() => (selection!.clear(), actions.trash(ids)))}>
                  Move to Trash
                </Item>
                {telegramOn(accountId) &&
                  pickedCards.some((c) => canDeleteInTelegram(c, vaults.find((v) => v.id === c.vaultId), accountId)) && (
                    <Item icon="trash" onClick={run(() => (selection!.clear(), actions.trash(ids, 'Moved', { keepInTelegram: true })))}>
                      Remove here only
                    </Item>
                  )}
              </>
            )}
          </div>
        )}
      </ContextMenu>
    );
  }

  // Tags and a todo's dates open in the menu's place, for an entry without any to show in its bubble too.
  if (panel === 'tags') {
    return (
      <ContextMenu at={at} label="Tags" onClose={onClose} wide layout={panel}>
        <PanelHeader title="Tags" onBack={() => setPanel(null)} />
        <TagPicker tagIds={card.tags} vaultId={card.vaultId} onChange={(tags) => void repo.update(card.id, { tags })} autoFocus inMenu />
      </ContextMenu>
    );
  }
  if (panel === 'vaults') {
    return (
      <ContextMenu at={at} label="Spaces" onClose={onClose} layout={panel}>
        <PanelHeader title="Spaces" onBack={() => setPanel('more')} />
        <VaultChoices card={card} onMoved={onClose} />
      </ContextMenu>
    );
  }
  if (panel === 'stack') {
    const allStacks = index.live.filter((c): c is NoteCard => isStack(c));
    return (
      <ContextMenu at={at} label="Add to stack" onClose={onClose} layout={panel}>
        <PanelHeader title="Add to stack" onBack={() => setPanel('more')} />
        <div className="style-menu__group">
          {targetStacks.map((s) => (
            <Item
              key={s.id}
              icon="stack"
              onClick={run(() => {
                const action = repo.action();
                const lists = stackPlan([card.id], s, allStacks);
                for (const [id, stack] of lists) void repo.update(id, { stack });
                said(`Added to “${displayTitle(s)}”`, action);
              })}
            >
              {displayTitle(s)}
            </Item>
          ))}
        </div>
      </ContextMenu>
    );
  }
  if (panel === 'stickerCollections' && sticker) {
    return (
      <ContextMenu at={at} label="Sticker collections" onClose={onClose} layout={panel}>
        <PanelHeader title="Sticker collections" onBack={() => setPanel(null)} />
        <div className="style-menu__group style-menu__scroll">
          {stickerCols.map((col) => (
            <Item
              key={col.id}
              icon="folder"
              checked={isStickerInCollection(col, sticker.id)}
              onClick={() => void toggleStickerCollection(col)}
            >
              {col.name}
            </Item>
          ))}
          {!newStickerColOpen && (
            <Item
              icon="plus"
              onClick={() => {
                setNewStickerCol('');
                setNewStickerColOpen(true);
              }}
            >
              New collection…
            </Item>
          )}
        </div>
        {newStickerColOpen && (
          <form
            className="style-menu__search sticker-menu__new-col"
            onSubmit={(e) => {
              e.preventDefault();
              void createStickerCollectionFromBubble();
              setNewStickerColOpen(false);
            }}
          >
            <input
              type="text"
              className="pick-menu__search"
              placeholder="Collection name…"
              aria-label="New sticker collection name"
              maxLength={40}
              autoFocus
              value={newStickerCol}
              onChange={(e) => setNewStickerCol(e.target.value)}
            />
            {newStickerCol.trim() && (
              <button type="submit" className="sticker-picker__label-btn sticker-picker__label-btn--save">
                Add
              </button>
            )}
          </form>
        )}
      </ContextMenu>
    );
  }
  if (panel === 'due' && card.type === 'todo') {
    if (phone) return <DueSheet card={card} onClose={onClose} />;
    return (
      <ContextMenu at={at} label="Due date" onClose={onClose} wide layout={panel}>
        <PanelHeader title="Due date" onBack={() => setPanel(null)} />
        <div className="context-menu__panel">
          <DuePanel card={card} onDone={onClose} />
        </div>
      </ContextMenu>
    );
  }
  if (panel === 'remind') {
    const remVault = vaults.find((v) => v.id === card.vaultId);
    const canRemindEveryone = vaultAllowsRemindEveryone(remVault) && !isFeedSpace(remVault);
    const isEncrypted = !!remVault?.encryption;
    const canEditActive =
      !!activeReminder &&
      (activeReminder.userId === accountId || (activeReminder.scope === 'everyone' && !!remVault && remVault.role !== 'viewer'));
    const editableReminder = canEditActive ? activeReminder : null;
    const cardLabel = displayTitle(card);
    return (
      <ReminderDialog
        title={editableReminder ? 'Edit reminder' : 'Remind me'}
        subtitle={cardLabel || undefined}
        onClose={onClose}
        mode="remind"
        initialAt={editableReminder?.remindAt}
        initialScope={editableReminder?.scope ?? 'me'}
        canRemindEveryone={canRemindEveryone}
        onPick={async ({ at: remindAt, scope }) => {
          if (editableReminder && (editableReminder.scope === scope || editableReminder.userId === accountId)) {
            await rescheduleEntryReminder(editableReminder.id, { remindAt, scope });
          } else {
            await setEntryReminder({
              cardId: card.id,
              vaultId: card.vaultId,
              remindAt,
              scope,
              title: isEncrypted ? '' : cardLabel,
            });
          }
          sayReminderSet(
            scope === 'everyone'
              ? `Reminder set for everyone · ${formatReminderTime(remindAt)}`
              : `Reminder set · ${formatReminderTime(remindAt)}`,
          );
          onClose();
        }}
        onClear={
          editableReminder
            ? async () => {
                await deleteEntryReminder(editableReminder.id);
                toast('Reminder cleared');
                onClose();
              }
            : undefined
        }
      />
    );
  }
  if (panel === 'schedule') {
    const schedVault = vaults.find((v) => v.id === card.vaultId);
    const canRemindEveryone = vaultAllowsRemindEveryone(schedVault);
    const cardLabel = displayTitle(card);
    return (
      <ReminderDialog
        title="Schedule for later"
        subtitle={cardLabel || undefined}
        note="Moves this entry out of the stream until the scheduled time."
        submitLabel="Schedule"
        onClose={onClose}
        mode="schedule"
        canRemindEveryone={canRemindEveryone}
        onPick={async (pick) => {
          await scheduleExisting(card, pick);
          onClose();
        }}
      />
    );
  }

  const to = card.type === 'note' ? 'todo' : 'note';
  const useIt = !viewOnly && !!card.template;
  const saveIt = can.edit && !card.template && !isStack(card);
  const homeVaultForRead = vaults.find((v) => v.id === card.vaultId);
  const seenReaders =
    presence && presence.shareRead && !card.service && isOwnAuthor(card.author?.id, accountId, homeVaultForRead)
      ? seenByForEntry(card.createdAt, presence.members)
      : [];
  const copyEntryLink = async () => {
    const ok = await writeClipboard(entryLink(card.id));
    if (!ok) return toast("Couldn't copy here.");
    const shared = (vaults.find((v) => v.id === card.vaultId)?.members ?? 1) > 1;
    toast(shared ? 'Copied link · Only people in this space can open it' : 'Copied link · Only you can open it');
  };
  const safeFeedUrl = card.feed?.url ? safeHttpHref(card.feed.url) ?? undefined : undefined;
  const feedAuthor = card.feed ? formatFeedAuthor(card.feed).label : '';
  const homeVault = vaults.find((v) => v.id === card.vaultId);
  const feedAuthorKeyNorm = normalizeFeedAuthorMatchKey(feedAuthor || card.feed?.author);
  const alreadyMutedAuthor =
    !!feedAuthorKeyNorm &&
    (homeVault?.chat?.feed?.mutedAuthors ?? []).some((a) => normalizeFeedAuthorMatchKey(a) === feedAuthorKeyNorm);
  const canToggleMuteFeedAuthor =
    isFeedEntry &&
    !viewOnly &&
    !!feedAuthor &&
    (!isGenericAnonymousAuthor(feedAuthor) || alreadyMutedAuthor) &&
    !!homeVault &&
    isFeedSpace(homeVault) &&
    isVaultAdmin(homeVault.role);
  const toggleMuteFeedAuthor = () => {
    if (!homeVault || !feedAuthor) return;
    const prev = homeVault.chat?.feed ?? {};
    const existing = prev.mutedAuthors ?? [];
    const nextAuthors = alreadyMutedAuthor
      ? existing.filter((a) => normalizeFeedAuthorMatchKey(a) !== feedAuthorKeyNorm)
      : normalizeFeedMuteList([...existing, feedAuthor], { stripLeadingAt: true });
    const nextChat = parseVaultChatSettings({ ...(homeVault.chat ?? {}), feed: { ...prev, enabled: true, mutedAuthors: nextAuthors } });
    if (nextChat === undefined) return;
    void saveVault(
      homeVault.id,
      { chat: nextChat },
      alreadyMutedAuthor ? `Showing posts from ${feedAuthor}` : `Hid posts from ${feedAuthor} in ${homeVault.name}`,
    );
  };
  const showTranslatePrimary = !!extras.translate && (!!extras.translated || !!extras.spaceTranslateOn);
  const showTranslateInMore = !!extras.translate && !showTranslatePrimary;
  const hasMoreOrganize = can.edit || movable || targetStacks.length > 0 || inStack;
  const hasMoreTools = showTranslateInMore || can.share || !line || saveIt || can.protect;
  const hasMore = hasMoreOrganize || !!entryPlace || hasMoreTools;

  if (panel === 'more') {
    return (
      <ContextMenu at={at} label="More" onClose={onClose} layout={panel}>
        <PanelHeader title="More" onBack={() => setPanel(null)} />
        {hasMoreOrganize && (
          <div className="style-menu__group">
            {can.edit && (
              <Item icon={to} onClick={run(() => actions.retype(card.id, to))}>
                {to === 'todo' ? 'Make it a todo' : 'Make it a note'}
              </Item>
            )}
            {movable && (
              <Item icon="vault" onClick={() => setPanel('vaults')}>
                Spaces…
              </Item>
            )}
            {targetStacks.length > 0 && (
              <Item icon="stack" onClick={() => setPanel('stack')}>
                Add to stack…
              </Item>
            )}
            {inStack && (
              <Item icon="stack" onClick={run(() => takeOut(card))}>
                Take out of the stack
              </Item>
            )}
            {can.edit && (
              <Item icon="location" onClick={run(onPlace)}>
                {card.location ? 'Location…' : 'Add location…'}
              </Item>
            )}
          </div>
        )}
        {entryPlace && <LocationItems place={entryPlace} cardId={card.id} photoId={entryPlace.photoId} onClose={onClose} />}
        {hasMoreTools && (
          <div className="style-menu__group">
            {showTranslateInMore && (
              <Item icon="translate" onClick={run(extras.translate!)}>
                {extras.keptIn ? `Show in ${extras.keptIn}` : extras.translatesHere ? 'Translate' : 'Translate with Google'}
              </Item>
            )}
            {can.share && (
              <Item icon="share" onClick={run(onShare)}>
                Share…
              </Item>
            )}
            {!line && (
              <Item icon="link" onClick={run(copyEntryLink)}>
                Copy link
              </Item>
            )}
            {/* A copy under Templates, to start new entries from; the entry stays where it is. */}
            {saveIt && (
              <Item icon="template" onClick={run(() => saveAsTemplate(card))}>
                Save as template
              </Item>
            )}
            {can.protect && (
              <Item icon="eye" checked={!!card.viewOnly} onClick={run(toggleViewOnly)}>
                View only
              </Item>
            )}
          </div>
        )}
      </ContextMenu>
    );
  }

  const canRemind = !card.archived && !card.template && !(card.type === 'note' && card.service);
  const canScheduleLater = canScheduleExistingCard(card, homeVaultForRead, locked, can.manage, viewOnly);
  const hasPrimary =
    !!extras.open ||
    (!!extras.reply && !viewOnly && !card.archived) ||
    canForward ||
    canRemind ||
    canScheduleLater ||
    (can.pin && !card.archived && !card.template) ||
    !!selection ||
    useIt ||
    showTranslatePrimary ||
    !!sticker;

  // View-once entries expose only safe actions (never Forward, Pin, Copy link, Share, Edit, Schedule, Remind, or History).
  if (card.viewOnce) {
    return (
      <ContextMenu at={at} label="View-once entry" onClose={onClose} layout="entry">
        {can.manage && (
          <div className="style-menu__group">
            <Item icon="trash" danger onClick={run(() => actions.trash([card.id]))}>
              Delete
            </Item>
          </div>
        )}
      </ContextMenu>
    );
  }

  // Feed posts are read-only reader items: expose clean reading/curating actions only (no Edit/Reply/Todo/Color/Stack/Location/Template).
  if (isFeedEntry) {
    return (
      <ContextMenu at={at} label="Feed post" onClose={onClose} layout="entry">
        <div className="style-menu__group">
          {extras.open && (
            <Item icon="open" shortcut="Enter" onClick={run(() => afterClosing(() => extras.open!(false)))}>
              Open
            </Item>
          )}
          {safeFeedUrl && (
            <Item
              icon="open"
              onClick={run(() => {
                markFeedCardRead(card.id);
                extras.onFeedOpenOriginal?.();
                openOutside(safeFeedUrl);
              })}
            >
              Open original
            </Item>
          )}
          <Item
            icon="check"
            onClick={run(() => {
              if (isFeedRead) markFeedCardUnread(card.id);
              else markFeedCardRead(card.id);
            })}
          >
            {isFeedRead ? 'Mark as unread' : 'Mark as read'}
          </Item>
          {canForward && (
            <Item icon="forward" onClick={() => setPanel('forward')}>
              Save to Space…
            </Item>
          )}
          {feedMediaSave.canSave && (
            <Item icon="image" onClick={run(() => void feedMediaSave.saveToDrive())}>
              {feedMediaSave.saving
                ? `Saving ${feedMediaSave.saving.done}/${feedMediaSave.saving.total}…`
                : feedMediaSave.photoCount === 1
                  ? 'Save photo to Drive'
                  : `Save ${feedMediaSave.photoCount} photos to Drive`}
            </Item>
          )}
          {can.pin && !card.archived && !card.template && (
            <Item
              icon="pin"
              onClick={run(() => {
                if (extras.onFeedPin) {
                  extras.onFeedPin();
                  return;
                }
                const action = repo.action();
                const pinning = !card.pinnedAt;
                void repo.update(card.id, { pinnedAt: pinning ? Date.now() : null });
                said(pinning ? 'Pinned' : 'Unpinned', action);
              })}
            >
              {card.pinnedAt ? 'Unpin' : 'Pin'}
            </Item>
          )}
          {canRemind && !viewOnly && (
            <Item icon="bell" onClick={() => setPanel('remind')}>
              {activeReminder ? `Reminder · ${formatReminderTime(activeReminder.remindAt)}` : 'Remind…'}
            </Item>
          )}
          {extras.translate && (
            <Item icon="translate" onClick={run(extras.translate)}>
              {extras.translated
                ? 'Show original'
                : extras.keptIn
                  ? `Show in ${extras.keptIn}`
                  : extras.translatesHere
                    ? 'Translate'
                    : 'Translate with Google'}
            </Item>
          )}
          {selection && !extras.hideSelect && (
            <Item icon="check" onClick={run(() => selection.toggle(card.id))}>
              {selection.has(card.id) ? 'Unselect' : 'Select'}
            </Item>
          )}
        </div>
        {(feedVote.more || feedVote.less) && (
          <div className="style-menu__group">
            {feedVote.more && (
              <Item
                icon={feedVote.vote === 1 ? 'check' : 'up'}
                shortcut={feedVote.vote === 1 ? 'On' : undefined}
                onClick={run(feedVote.more)}
              >
                More like this
              </Item>
            )}
            {feedVote.less && (
              <Item
                icon={feedVote.vote === -1 ? 'check' : 'down'}
                shortcut={feedVote.vote === -1 ? 'On' : undefined}
                onClick={run(feedVote.less)}
              >
                Less like this
              </Item>
            )}
          </div>
        )}
        <div className="style-menu__group">
          <Item icon="copy" onClick={run(() => actions.copy([card.id]))}>
            Copy
          </Item>
          <Item
            icon="link"
            onClick={run(() =>
              writeClipboard(safeFeedUrl ?? entryLink(card.id)).then((ok) =>
                toast(ok ? 'Copied link' : "Couldn't copy here."),
              ),
            )}
          >
            {safeFeedUrl ? 'Copy original link' : 'Copy link'}
          </Item>
          {can.share && (
            <Item icon="share" onClick={run(onShare)}>
              Share…
            </Item>
          )}
          {canToggleMuteFeedAuthor && (
            <Item icon={alreadyMutedAuthor ? 'eye' : 'hide'} onClick={run(toggleMuteFeedAuthor)}>
              {alreadyMutedAuthor ? `Show posts from ${feedAuthor}` : `Hide posts from ${feedAuthor}`}
            </Item>
          )}
        </div>
        {can.manage && (
          <div className="style-menu__group">
            {card.archived && (
              <Item icon="archive" onClick={run(() => actions.archive([card.id], false))}>
                Unarchive
              </Item>
            )}
            <Item icon="trash" danger onClick={run(() => actions.trash([card.id]))}>
              Move to Trash
            </Item>
          </div>
        )}
      </ContextMenu>
    );
  }

  // Keep the top-level menu compact: everyday actions + quick organize (Tags, Due date, Color),
  // with secondary management actions grouped under More….
  return (
    <ContextMenu at={at} label="Entry" onClose={onClose} layout="entry">
      {hasPrimary && (
        <div className="style-menu__group">
          {/* An entry shared only to read, or set to view only, just opens. */}
          {extras.open && (
            <Item icon={can.edit ? 'edit' : 'open'} shortcut="Enter" onClick={run(() => afterClosing(() => extras.open!(can.edit)))}>
              {can.edit ? 'Edit' : 'Open'}
            </Item>
          )}
          {extras.reply && !viewOnly && !card.archived && (
            <Item icon="reply" onClick={run(() => extras.reply!())}>
              Reply
            </Item>
          )}
          {canForward && (
            <Item icon="forward" onClick={() => setPanel('forward')}>
              Forward to…
            </Item>
          )}
          {canRemind && (
            <Item icon="bell" onClick={() => setPanel('remind')}>
              {activeReminder
                ? `Reminder · ${formatReminderTime(activeReminder.remindAt)}`
                : 'Remind…'}
            </Item>
          )}
          {canScheduleLater && (
            <Item icon="clock" onClick={() => setPanel('schedule')}>
              Schedule for later…
            </Item>
          )}
          {can.pin && !card.archived && !card.template && (
            <Item
              icon="pin"
              onClick={run(() => {
                const action = repo.action();
                const pinning = !card.pinnedAt;
                void repo.update(card.id, { pinnedAt: pinning ? Date.now() : null });
                // In a shared space, a line says who pinned what, as a chat app shows one; Undo takes it too.
                const homeVault = vaults.find((v) => v.id === card.vaultId);
                const shared = (homeVault?.members ?? 1) > 1;
                const pinAuthor = authorForVault(author, homeVault);
                if (pinning && shared && pinAuthor) {
                  repo.action({ more: action });
                  void repo.createNote({ vaultId: card.vaultId, author: pinAuthor, service: 'pinned', replyTo: { id: card.id, ...(card.author ? { authorName: card.author.name } : {}), preview: displayTitle(card).slice(0, 120) } });
                }
                said(pinning ? 'Pinned' : 'Unpinned', action);
              })}
            >
              {card.pinnedAt ? 'Unpin' : 'Pin'}
            </Item>
          )}
          {selection && !extras.hideSelect && (
            <Item icon="check" onClick={run(() => selection.toggle(card.id))}>
              {selection.has(card.id) ? 'Unselect' : 'Select'}
            </Item>
          )}
          {useIt && (
            <Item icon="template" onClick={run(() => afterClosing(() => void startFrom(card)))}>
              Use this template
            </Item>
          )}
          {showTranslatePrimary && extras.translate && (() => {
            const details = [extras.translatedFrom, extras.translatedBy].filter(Boolean).join(' · ');
            return (
              <>
                <Item icon="translate" onClick={run(extras.translate)}>
                  {extras.translated
                    ? details
                      ? `Show original (${details})`
                      : 'Show original'
                    : extras.keptIn
                      ? extras.translatedBy
                        ? `Show in ${extras.keptIn} (${extras.translatedBy})`
                        : `Show in ${extras.keptIn}`
                      : extras.translatesHere
                        ? 'Translate'
                        : 'Translate with Google'}
                </Item>
                {extras.translated && extras.saveTranslationAsPage && (
                  <Item icon="note" onClick={run(extras.saveTranslationAsPage)}>
                    Save translation as page
                  </Item>
                )}
                {extras.translated && extras.translateSpace && (
                  <Item icon="translate" onClick={run(extras.translateSpace)}>
                    Translate whole space
                  </Item>
                )}
              </>
            );
          })()}
          {sticker && (
            <>
              <Item icon="star" checked={favSticker} onClick={run(toggleStickerFavorite)}>
                {favSticker ? 'Favorite sticker' : 'Save to favorite stickers'}
              </Item>
              <Item icon="tag" onClick={() => setPanel('stickerCollections')}>
                Add to sticker collection…
              </Item>
            </>
          )}
        </div>
      )}
      {can.edit && (
        <div className="style-menu__group">
          <Item icon="tag" onClick={() => setPanel('tags')}>
            Tags…
          </Item>
          {card.type === 'todo' && (
            <Item icon="calendar" onClick={() => setPanel('due')}>
              Due date…
            </Item>
          )}
          <span className="style-menu__label">Color</span>
          <ColorSwatches value={card.color} onPick={(color) => (onClose(), void repo.update(card.id, { color }))} />
        </div>
      )}
      {hasMore && (
        <div className="style-menu__group">
          <Item icon="more" onClick={() => setPanel('more')}>
            More…
          </Item>
        </div>
      )}
      {can.manage && (
        <div className="style-menu__group">
          <Item icon="archive" onClick={run(() => actions.archive([card.id], !card.archived))}>
            {card.archived ? 'Unarchive' : 'Archive'}
          </Item>
          <Item icon="trash" danger onClick={run(() => actions.trash([card.id]))}>
            Move to Trash
          </Item>
          {/* In a linked Telegram chat, Move to Trash also deletes on Telegram after Undo's 5s grace window; this keeps it in Telegram. */}
          {telegramOn(accountId) && canDeleteInTelegram(card, vaults.find((v) => v.id === card.vaultId), accountId) && (
            <Item icon="trash" onClick={run(() => actions.trash([card.id], 'Moved', { keepInTelegram: true }))}>
              Remove here only
            </Item>
          )}
        </div>
      )}
      {seenReaders.length > 0 && (
        <div className="style-menu__group">
          <span className="context-menu__seen">
            <Icon name="checkDouble" size={14} />
            <span>{formatSeenBy(seenReaders)}</span>
          </span>
        </div>
      )}
    </ContextMenu>
  );
}

/** The top of a panel the menu opened into: what it is, and a way back to the menu. */
function PanelHeader({ title, onBack }: { title: string; onBack: () => void }) {
  return (
    <div className="context-menu__header">
      <button type="button" className="icon-btn" aria-label="Back to the menu" title="Back" onClick={onBack}>
        <Icon name="left" size={16} />
      </button>
      <span>{title}</span>
    </div>
  );
}

interface ItemProps {
  icon: IconName;
  onClick: () => void;
  children: ReactNode;
  hint?: string;
  /** Keyboard shortcut label — hidden on touch/narrow mobile devices. */
  shortcut?: string;
  /** A switch, ticked while it's on. */
  checked?: boolean;
  danger?: boolean;
}

export function Item({ icon, onClick, children, hint, shortcut, checked, danger }: ItemProps) {
  return (
    <button
      type="button"
      role={checked === undefined ? 'menuitem' : 'menuitemcheckbox'}
      aria-checked={checked}
      className={`context-menu__item${danger ? ' context-menu__item--danger' : ''}`}
      tabIndex={-1}
      onClick={onClick}
    >
      <Icon name={icon} size={16} />
      {children}
      {hint && <span className="style-menu__hint">{hint}</span>}
      {shortcut && <span className="style-menu__hint style-menu__key">{shortcut}</span>}
      {checked && (
        <span className="context-menu__tick">
          <Icon name="check" size={14} />
        </span>
      )}
    </button>
  );
}

/**
 * A menu at a point on the screen, kept inside it. Arrow keys move through its items, and a press outside it,
 * Escape, scrolling or leaving the window closes it. Escape comes before the page's own (stop picking).
 */
export function ContextMenu({ at, label, onClose, children, wide, layout }: { at: Point; label: string; onClose: () => void; children: ReactNode; wide?: boolean; layout?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number; maxHeight: number } | null>(null);
  const close = useRef(onClose);
  close.current = onClose;
  useBackToClose(() => close.current());
  const back = useRef<Element | null>(document.activeElement);
  // Escape gives the focus back, showing it only if it showed before: a bubble right-clicked was focused by the mouse.
  const backVisible = useRef(!!document.activeElement?.matches(':focus-visible'));

  useLayoutEffect(() => {
    const place = () => {
      const el = ref.current;
      if (!el) return;
      const { width, height } = el.getBoundingClientRect();
      const vv = currentVisualViewport();
      const maxHeight = Math.max(120, Math.round(vv.height - 16));
      const clampedHeight = Math.min(height, maxHeight);
      const left = Math.round(Math.max(8, Math.min(at.x, vv.width - width - 8)));
      const minTop = vv.top + 8;
      const maxTop = Math.max(minTop, vv.bottom - clampedHeight - 8);
      const preferredTop = at.y + clampedHeight > vv.bottom - 8 ? at.y - clampedHeight : at.y;
      const top = Math.round(Math.max(minTop, Math.min(preferredTop, maxTop)));
      setPos((prev) => (prev && prev.left === left && prev.top === top && prev.maxHeight === maxHeight ? prev : { left, top, maxHeight }));
    };
    place();
    const el = ref.current;
    // A panel with a field of its own (`autoFocus`) keeps it.
    if (el && !el.contains(document.activeElement)) el.focus({ preventScroll: true });
    return onVisualViewportChange(place);
    // Placed again when it shows a panel instead, which is bigger.
  }, [at.x, at.y, layout]);

  useEscapeToClose(() => {
    close.current();
    if (back.current instanceof HTMLElement) back.current.focus({ focusVisible: backVisible.current });
  });

  useEffect(() => {
    let width = window.innerWidth;
    const shut = () => close.current();
    const away = (e: PointerEvent) => {
      if (!(e.target instanceof Node) || !ref.current?.contains(e.target)) shut();
    };
    const hasFocusedInput = () => isEditableElement(document.activeElement) && !!ref.current?.contains(document.activeElement);
    document.addEventListener('pointerdown', away, true);
    // Scrolling the page closes it; scrolling a list inside it or iOS keyboard reveal scroll while typing doesn't.
    // Arm after the opening frame so any trailing scroll-into-view from clicking the trigger button doesn't slam the menu shut.
    let scrollArmed = false;
    const scrollArmRaf = requestAnimationFrame(() => {
      scrollArmed = true;
    });
    const onScroll = (e: Event) => {
      if (!scrollArmed || hasFocusedInput()) return;
      if (!(e.target instanceof Node) || !ref.current?.contains(e.target)) shut();
    };
    // Height-only resizes while an input inside the menu is focused come from Android's soft keyboard opening.
    const onResize = () => {
      const nextWidth = window.innerWidth;
      const widthChanged = nextWidth !== width;
      width = nextWidth;
      if (!widthChanged && hasFocusedInput()) return;
      shut();
    };
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onResize);
    window.addEventListener('blur', shut);
    return () => {
      cancelAnimationFrame(scrollArmRaf);
      document.removeEventListener('pointerdown', away, true);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onResize);
      window.removeEventListener('blur', shut);
    };
  }, []);

  const onKeyDown = (e: ReactKeyboardEvent) => {
    const activeTag = document.activeElement?.tagName;
    if ((activeTag === 'INPUT' || activeTag === 'TEXTAREA') && (e.key === 'Home' || e.key === 'End')) {
      return;
    }
    const items = [...(ref.current?.querySelectorAll<HTMLElement>('[role^="menuitem"]') ?? [])];
    if (!items.length) return;
    const i = items.indexOf(document.activeElement as HTMLElement);
    const go = { ArrowDown: i + 1, ArrowUp: (i < 0 ? items.length : i) - 1, Home: 0, End: items.length - 1 }[e.key];
    if (go === undefined) return;
    e.preventDefault();
    items[(go + items.length) % items.length].focus();
  };

  return (
    <div
      ref={ref}
      className={`style-menu context-menu${wide ? ' context-menu--wide' : ''}`}
      role="menu"
      aria-label={label}
      tabIndex={-1}
      // Placed before it's painted, so it never shows off the screen first; maxHeight + scroll keep tall panels above the keyboard.
      style={{
        position: 'fixed',
        left: pos?.left ?? at.x,
        top: pos?.top ?? at.y,
        right: 'auto',
        bottom: 'auto',
        ...(pos ? { maxHeight: pos.maxHeight, overflowY: 'auto' } : {}),
      }}
      onKeyDown={onKeyDown}
    >
      {children}
    </div>
  );
}
