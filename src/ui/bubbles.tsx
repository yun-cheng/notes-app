import { createContext, memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { albumLayout, aloneShape } from '../domain/photoLayout';
import { MediaAlbum } from './MediaAlbum';
import { count as plural } from '../domain/plural';
import { useLocation, useNavigate } from 'react-router';
import { linkTitle, resolveTags } from '../domain/cardIndex';
import { cardPages, checklistProgress, displayPhotoId, isStickerAnimation, liveMotion, formatLocation, linkedCardIds, CODE_CLOSE, CODE_OPEN, displayTitle, HIDE_CLOSE, HIDE_OPEN, leadLine, plainText, previewParts, splitLinks, translationPage, pagesHaveTranslation, withNewPage, withoutLeadLine, type PreviewPart } from '../domain/content';
import { formatClock } from '../domain/dates';
import { type CardAuthor, type CardLocation, type JSONNode, type NoteCard, type ServiceKind, type TelegramComing, type TodoCard } from '../domain/types';
import { nearestTown, townLabel } from '../domain/placeNames';
import { loadGazetteer } from './placeNames';
import { useCardsSelect, useIsUnsynced, useServices } from '../state/CardsContext';
import { setViewOnly, useInTrash, usePermissions, useViewOnly } from './viewOnly';
import { ScrollJump } from './ScrollJump';
import { useCanComment } from './Comments';
import { ReactionsRow } from './Reactions';
import { TagChips } from './components';
import { useJournalFilter } from './FilterPanel';
import { Icon, type IconName } from './Icon';
import { CallBubble } from './CallBubble';
import { DisappearingMark, LiveLocationBubble, ViewOnceBubble } from './ChatWaveBubbles';
import { AnimatedSticker } from './AnimatedSticker';
import { cardPath, mapFocusPath, sheetState } from './paths';
import { AttachedFiles, AttachedPhotos, factsIn, LiveBadge, PhotoViewer, useIsCardedAddress, videosIn } from './Attachments';
import { comingMedia, isPureMedia, mediaCaption, pureMediaPayload } from '../domain/mediaEntry';
import { formatReminderBadge, formatReminderTime } from '../domain/entryReminders';
import { feedMuteReason, isFeedCardSensitive } from '../domain/chatSettings';
import { resolveLockedDisplay } from '../domain/lockedDisplay';
import { formatDcardCountLabel, formatDcardImpressionsDisplay, formatDcardLikeLabel } from '../domain/dcardParser';
import { feedSourceKey } from '../domain/feedAdaptive';
import { effectiveFeedCommentCount, feedImageDedupeKey, formatFeedHeader, isDcardStickerUrl, parseFeedTitle, stripImageUrlsFromExcerpt } from '../domain/feedDisplay';
import { safeHttpHref } from '../domain/feedParser';
import { useLiveFeedCommentCount } from './feedCommentCounts';
import { FeedPhotoLightbox } from './FeedPhotoLightbox';
import { isFeedQuickCategoryActive, isFeedQuickSourceActive, isFeedQuickTopicActive, useFeedQuickFilter } from './feedQuickFilter';
import { useIsFeedCardRead } from './feedReadState';
import {
  canInteractWithFeedCard,
  ensureFeedInteractionsHydrated,
  setFeedCardSaved,
  setFeedCardVote,
  useFeedInteractions,
} from './feedInteractions';
import { formatPttPushLabel } from '../domain/pttParser';
import { isShortMediaHostedUrl } from '../domain/shortMediaLink';
import { isPttArticleCard, pttPushTone } from './PttComments';
import { canProxyFeedImageForVault, useFeedImageSrc } from './useFeedImageSrc';
import { getRequestAccount } from '../sync/http';
import { vaultAllowsCloudTranslate } from '../domain/privacyTiers';
import { matchesSkipLang } from '../domain/translatePieces';
import type { ScheduledCardItem } from '../sync/protocol';
import { deleteEntryReminder, rescheduleEntryReminder, useCardReminders } from '../state/entryReminders';
import { ReminderDialog } from './ReminderPicker';
import type { StreamItem } from '../domain/stream';
import { withTranscript } from '../domain/voice';
import { usePhotoUrl } from './editor/photo';
import { FileChip } from './files';
import { HoverPlay, InlineLoop, VideoMark, VideoStill } from './video';
import { VoiceMessage } from './voice';
import { colorClass } from './EntryStyle';
import { useSelectable, useSelection } from './selection';
import { writeClipboard } from './entryActions';
import { BubbleCopy } from './BubbleTools';
import { useEntryMenu } from './EntryMenu';
import { DueLabel, DueMenu, useTickTodo, WaitingMark } from './TodoDue';
import { SyncMark } from './SyncStatus';
import { languageLabel } from './codeLanguages';
import { HighlightedCode } from './highlight';
import { useToast } from './Toast';
import { useUndo } from './useUndo';
import { useSaveEntries } from './useSaveEntry';
import { composing } from './composing';
import { useCardDrag, type DragParts } from './pages/board';
import { isStack, moveInStack, stackEntries, stacksOf } from '../domain/stacks';
import { openStacks } from './useStacking';
import { deviceLanguage, googleTranslateUrl, hasTranslatableText, languageName, openOutside, sameLanguageCode, seedLocalTranslation, showTranslation, translateEntry, translatesOnDevice, translationEngineLabel, useTranslation, type Translation, type TranslationEngine } from './translate';
import { useSpaceTranslateContext, useTranslatedSnippet } from './spaceTranslate';
import { useStartFromTemplate } from './useTemplates';
import { eventLine, isEventLine } from '../domain/spaceEvents';
import { bigEmojiOf } from '../domain/bigEmoji';
import { MENTION_TOKEN } from '../domain/aliases';
import { senderColor } from '../domain/senderColor';
import { isOwnAuthor, useSpaceMentionMap, type SpaceMemberItem } from './spaceMembers';
import { isImageAvatar } from './Avatar';
import { formatSeenBy, seenByForEntry, useSpacePresenceContext } from './spacePresence';
import { useTelegramChatPresence, useTelegramSenderAvatar } from '../telegram/presence';
import { isSavedMessages } from '../domain/chatSettings';

/** The circle at the right of an entry (or grouped media batch) that picks it: shown while picking. */
export function PickCircle({ id }: { id: string | string[] }) {
  const selection = useSelection()!;
  const ids = Array.isArray(id) ? id : [id];
  const on = ids.length > 0 && ids.every((x) => selection.has(x));
  const toggle = (range: boolean) => {
    if (ids.length === 1) {
      selection.toggle(ids[0], range);
      return;
    }
    if (on) {
      for (const x of ids) if (selection.has(x)) selection.toggle(x);
    } else {
      if (range) selection.toggle(ids[0], true);
      selection.setMany(ids, true);
    }
  };
  return (
    <button
      type="button"
      className={`pick${on ? ' is-on' : ''}`}
      aria-pressed={on}
      aria-label={on ? 'Unselect' : 'Select'}
      title="Select (Shift-click for a range)"
      onClick={(e) => toggle(e.shiftKey)}
    >
      {on && <Icon name="check" size={14} />}
    </button>
  );
}

/** Reply and jump-to-quoted-entry hooks provided by the journal stream so bubbles stay memoized. */
export interface StreamChatActions {
  reply?: (card: NoteCard | TodoCard, quote?: string) => void;
  jump: (id: string) => void;
}
const StreamChatContext = createContext<StreamChatActions | null>(null);
export const StreamChatProvider = StreamChatContext.Provider;

/** Set in a chat with one other person (`isOneOnOne`): who wrote an entry goes without saying there, so isn't said. */
const OneOnOneContext = createContext(false);
export const OneOnOneProvider = OneOnOneContext.Provider;

/** Compact sender avatar + name shown on another member's entry in a shared vault or unified stream. */
function SenderHeader({ author }: { author: CardAuthor }) {
  const { accountId } = useServices();
  const tgPic = useTelegramSenderAvatar(accountId, !author.picture && author.id.startsWith('user') ? author.id : undefined);
  const picture = author.picture || tgPic;
  const [broken, setBroken] = useState<string | null>(null);
  const initial = (author.name.trim()[0] || '?').toUpperCase();
  const isImg = isImageAvatar(picture) && broken !== picture;
  const isEmoji = !!picture && !isImageAvatar(picture);
  return (
    <span className={`bubble__sender sender--${senderColor(author.id)}`}>
      {isImg ? (
        <img className="bubble__avatar" src={picture!} alt="" referrerPolicy="no-referrer" onError={() => setBroken(picture!)} />
      ) : isEmoji ? (
        <span className="bubble__avatar bubble__avatar--emoji" aria-hidden="true">
          {picture}
        </span>
      ) : (
        <span className="bubble__avatar" aria-hidden="true">
          {initial}
        </span>
      )}
      <span className="bubble__sender-name">{author.name}</span>
    </span>
  );
}

/** Quoted message header on a reply entry; clicking scrolls to (or opens) the original entry. */
function ReplyQuote({ card }: { card: NoteCard | TodoCard }) {
  const reply = card.replyTo;
  const chat = useContext(StreamChatContext);
  const navigate = useNavigate();
  const location = useLocation();
  const live = useCardsSelect((v) => (reply ? v.index.byId.get(reply.id) : undefined));
  const myAliasId = useCardsSelect((v) => v.vaults.find((x) => x.id === card.vaultId)?.my_alias_id ?? null);
  const { accountId } = useServices();
  const btnRef = useRef<HTMLButtonElement | null>(null);
  const liveEntry = live && live.type !== 'tag' && !live.deleted ? live : undefined;
  const rawFallback = reply?.quote ? reply.quote : liveEntry ? displayTitle(liveEntry) : reply?.preview || 'Original message';
  const translated = useTranslatedSnippet({
    card: reply && !reply.quote ? liveEntry : undefined,
    customId: reply?.quote ? `${card.id}:quote` : reply && !liveEntry && reply.preview ? `${card.id}:reply` : undefined,
    customText: reply?.quote ?? (!liveEntry ? reply?.preview : undefined),
    vaultId: card.vaultId,
    createdAt: card.createdAt,
    fallback: rawFallback,
    elRef: btnRef,
  });
  if (!reply) return null;
  const who = liveEntry?.author?.name || reply.authorName;
  // In the color of who wrote it, as their name is; one's own, and an entry with no author, in the app's.
  const by = liveEntry?.author?.id;
  const color = by && !isOwnAuthor(by, accountId, myAliasId ? { my_alias_id: myAliasId } : undefined) ? ` sender--${senderColor(by)}` : '';
  const snippet = reply.quote ? `“${translated}”` : translated;
  const onClick = (e: { stopPropagation: () => void; preventDefault: () => void }) => {
    e.stopPropagation();
    e.preventDefault();
    if (chat) chat.jump(reply.id);
    else if (liveEntry) void navigate(cardPath(liveEntry), { state: sheetState(location, liveEntry) });
  };
  return (
    <button ref={btnRef} type="button" className={`bubble__reply${color}`} onClick={onClick} title="Jump to original entry">
      {who && <span className="bubble__reply-author">{who}</span>}
      <span className="bubble__reply-text">{snippet}</span>
    </button>
  );
}

/** Set around a peeked muted feed post so its header can offer a quick Hide button to collapse it back. */
const FeedRemuteContext = createContext<(() => void) | null>(null);

/** Threads-style unified feed attribution bar (`author` or `author › Source`, hiding redundant source inside its own Space). */
export function FeedSourceHead({ card, alwaysShowSource = false, hideOpenLink = false }: { card: NoteCard | TodoCard; alwaysShowSource?: boolean; hideOpenLink?: boolean }) {
  const feed = card.feed;
  const onRemute = useContext(FeedRemuteContext);
  const quickFilter = useFeedQuickFilter();
  const filter = useJournalFilter();
  const currentSpaceName = useCardsSelect((v) =>
    filter.vaultId ? v.vaults.find((x) => x.id === filter.vaultId)?.name : undefined,
  );
  const cardVaultFeed = useCardsSelect((v) => v.vaults.find((x) => x.id === card.vaultId)?.chat?.feed);
  if (!feed) return null;
  const safeUrl = !hideOpenLink && feed.url ? safeHttpHref(feed.url) ?? undefined : undefined;
  const header = formatFeedHeader(feed, { currentSpaceName, alwaysShowSource, title: card.title });
  const srcKey = !alwaysShowSource ? feedSourceKey(feed) : '';
  const sensitive = isFeedCardSensitive(feed, cardVaultFeed);
  return (
    <div className="bubble__feed-head">
      <span className="bubble__feed-trail">
        {header.primaryIsSource && !alwaysShowSource && quickFilter?.onPickSource && srcKey ? (
          <button
            type="button"
            className={`bubble__feed-author bubble__feed-crumb${isFeedQuickSourceActive(quickFilter.activeSource, srcKey) ? ' is-active' : ''}`}
            title={`Filter by ${header.primary}`}
            onClick={(e) => {
              e.stopPropagation();
              quickFilter.onPickSource!(srcKey);
            }}
          >
            {header.primary}
          </button>
        ) : (
          <span className="bubble__feed-author" title={header.primaryTitle}>
            {header.primary}
          </span>
        )}
        {header.destination && (
          <>
            <span className="bubble__feed-sep" aria-hidden="true">
              ›
            </span>
            {!alwaysShowSource && quickFilter?.onPickSource && srcKey ? (
              <button
                type="button"
                className={`bubble__feed-source bubble__feed-crumb${isFeedQuickSourceActive(quickFilter.activeSource, srcKey) ? ' is-active' : ''}`}
                title={`Filter by ${header.destination}`}
                onClick={(e) => {
                  e.stopPropagation();
                  quickFilter.onPickSource!(srcKey);
                }}
              >
                {header.destination}
              </button>
            ) : (
              <span className="bubble__feed-source">{header.destination}</span>
            )}
          </>
        )}
        {header.category && (
          <>
            <span className="bubble__feed-sep" aria-hidden="true">
              ›
            </span>
            {!alwaysShowSource && quickFilter?.onPickCategory ? (
              <button
                type="button"
                className={`bubble__feed-category bubble__feed-crumb${isFeedQuickCategoryActive(quickFilter.activeCategory, header.category, srcKey) ? ' is-active' : ''}`}
                title={`Filter by ${header.destination ? `${header.destination} › ` : ''}${header.category}`}
                onClick={(e) => {
                  e.stopPropagation();
                  quickFilter.onPickCategory!(header.category!, srcKey || undefined);
                }}
              >
                {header.category}
              </button>
            ) : (
              <span className="bubble__feed-category">{header.category}</span>
            )}
          </>
        )}
        {sensitive && <span className="feed-sensitive-badge">Sensitive</span>}
      </span>
      {onRemute && (
        <button
          type="button"
          className="bubble__muffler-btn"
          onClick={(e) => {
            e.stopPropagation();
            onRemute();
          }}
        >
          Hide
        </button>
      )}
      {safeUrl && (
        <a
          className="bubble__feed-link"
          href={safeUrl}
          target="_blank"
          rel="noopener noreferrer"
          aria-label="Open original post"
          title="Open original post"
          onClick={(e) => e.stopPropagation()}
        >
          {alwaysShowSource ? 'Open original ↗' : '↗'}
        </a>
      )}
    </div>
  );
}

function FeedMediaTile({
  src,
  alt,
  label,
  allowHttpProxy = false,
  onOpen,
  onBroken,
}: {
  src: string;
  alt: string;
  label: string;
  allowHttpProxy?: boolean;
  onOpen: (src: string) => void;
  onBroken: (src: string) => void;
}) {
  const { displaySrc, broken, onError } = useFeedImageSrc(src, { allowHttpProxy });
  useEffect(() => {
    if (broken) onBroken(src);
  }, [broken, src, onBroken]);
  if (broken || !displaySrc) return null;
  const isSticker = isDcardStickerUrl(src);
  return (
    <button
      type="button"
      className={`bubble__feed-img-link bubble__feed-img-btn${isSticker ? ' bubble__feed-img-link--sticker' : ''}`}
      aria-label={isSticker ? 'View sticker' : label}
      onPointerDown={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onClick={(e) => {
        e.stopPropagation();
        onOpen(src);
      }}
    >
      <img
        src={displaySrc}
        alt={isSticker ? 'Dcard sticker' : alt}
        loading="lazy"
        referrerPolicy="no-referrer"
        className={`bubble__feed-img${isSticker ? ' bubble__feed-img--sticker' : ''}`}
        onError={onError}
      />
    </button>
  );
}

/** Responsive media strip for external preview images imported from a connected feed; clicking opens the app's PhotoViewer. */
export function FeedMedia({
  card,
  excludeUrls,
  excludeKeys,
}: {
  card: NoteCard | TodoCard;
  excludeUrls?: ReadonlySet<string>;
  excludeKeys?: ReadonlySet<string>;
}) {
  const { keyring } = useServices();
  const homeVault = useCardsSelect((v) => v.vaults.find((x) => x.id === card.vaultId));
  const allowHttpProxy = canProxyFeedImageForVault(homeVault, keyring.isEncrypted(card.vaultId));
  const rawImages = card.feed?.images;
  const images = useMemo(() => {
    if (!rawImages?.length) return [];
    const out: string[] = [];
    const keyToIdx = new Map<string, number>();
    for (const raw of rawImages) {
      const src = typeof raw === 'string' ? (safeHttpHref(raw) ?? '') : '';
      if (!src || isShortMediaHostedUrl(src) || excludeUrls?.has(src)) continue;
      const key = feedImageDedupeKey(src);
      if (key && excludeKeys?.has(key)) continue;
      if (key && keyToIdx.has(key)) {
        const prevIdx = keyToIdx.get(key)!;
        // Prefer `sticker-assets` over a duplicate `megapx-assets` entry sharing the same UUID.
        if (isDcardStickerUrl(src) && !isDcardStickerUrl(out[prevIdx])) {
          out[prevIdx] = src;
        }
        continue;
      }
      if (key) keyToIdx.set(key, out.length);
      out.push(src);
    }
    return out;
  }, [rawImages, excludeUrls, excludeKeys]);
  const imagesKey = `${card.id}:${images.join('\n')}`;
  const [broken, setBroken] = useState<Set<string>>(() => new Set());
  const [viewingUrl, setViewingUrl] = useState<string | null>(null);
  useEffect(() => {
    setBroken(new Set());
  }, [imagesKey]);
  const markBroken = useCallback((src: string) => {
    setBroken((cur) => {
      if (cur.has(src)) return cur;
      const next = new Set(cur);
      next.add(src);
      return next;
    });
  }, []);

  if (!images.length && !viewingUrl) return null;
  const safePostUrl = card.feed?.url ? safeHttpHref(card.feed.url) ?? undefined : undefined;
  const visible = images.filter((src) => !broken.has(src));

  let mediaEl: ReactNode = null;
  if (images.length > 0) {
    if (!visible.length) {
      mediaEl = (
        <div className="bubble__feed-expired">
          <span>Preview image unavailable</span>
          {safePostUrl && (
            <a href={safePostUrl} target="_blank" rel="noopener noreferrer" onClick={(e) => e.stopPropagation()}>
              Open original ↗
            </a>
          )}
        </div>
      );
    } else {
      const layoutClass =
        visible.length === 1
          ? 'bubble__feed-media--1'
          : visible.length === 2
            ? 'bubble__feed-media--2'
            : 'bubble__feed-media--multi';
      mediaEl = (
        <div className="bubble__feed-media-wrap">
          <div className={`bubble__feed-media ${layoutClass}`}>
            {visible.map((src, idx) => (
              <FeedMediaTile
                key={`${idx}-${src}`}
                src={src}
                alt={card.title ? `${card.title} (${idx + 1})` : `Feed photo ${idx + 1}`}
                label={card.title ? `View photo ${idx + 1} of ${card.title}` : `View photo ${idx + 1}`}
                allowHttpProxy={allowHttpProxy}
                onOpen={setViewingUrl}
                onBroken={markBroken}
              />
            ))}
          </div>
        </div>
      );
    }
  }

  return (
    <>
      {mediaEl}
      {viewingUrl && (
        <FeedPhotoLightbox card={card} startUrl={viewingUrl} allowHttpProxy={allowHttpProxy} onClose={() => setViewingUrl(null)} />
      )}
    </>
  );
}

/** Tapestry soft-mute muffler bar: collapses muted feed posts into a 1-line expandable stub without mounting `useBubble`. */
function MuffledBubble({ card, reason, mine, onPeek }: { card: NoteCard | TodoCard; reason: string; mine?: boolean; onPeek: () => void }) {
  const menu = useEntryMenu(card, {});
  const { selected, handlers } = useSelectable(card.id, onPeek, menu.onContextMenu, { singleClickOpen: true });
  const filter = useJournalFilter();
  const currentSpaceName = useCardsSelect((v) =>
    filter.vaultId ? v.vaults.find((x) => x.id === filter.vaultId)?.name : undefined,
  );
  const header = card.feed ? formatFeedHeader(card.feed, { currentSpaceName }) : null;
  return (
    <div
      className={`bubble bubble--feed bubble--muffled${mine ? ' bubble--mine' : ''}${selected ? ' is-selected' : ''}`}
      role="article"
      aria-current={selected || undefined}
      {...handlers}
    >
      <span className="bubble__muffler-text">
        Muted ({reason}){header?.primary ? ` · ${header.primary}` : ''}
      </span>
      <button
        type="button"
        className="bubble__muffler-btn"
        onClick={(e) => {
          e.stopPropagation();
          onPeek();
        }}
      >
        Peek
      </button>
      {menu.view}
    </div>
  );
}

/** Mounted ONLY for feed-sourced entries so non-feed bubbles pay zero muffler/vault subscription cost. */
function MuffledGate({ card, mine, children }: { card: NoteCard | TodoCard; mine?: boolean; children: ReactNode }) {
  const settings = useCardsSelect((v) => v.vaults.find((x) => x.id === card.vaultId)?.chat?.feed);
  const [peeked, setPeeked] = useState(false);
  const reason = useMemo(() => {
    if (!card.feed || !settings) return null;
    const hay = `${card.title} ${plainText(card.content)}`;
    return feedMuteReason(card.feed, hay, settings);
  }, [card.feed, card.title, card.content, settings]);

  if (reason && !peeked) {
    return <MuffledBubble card={card} reason={reason} mine={mine} onPeek={() => setPeeked(true)} />;
  }
  if (reason && peeked) {
    return <FeedRemuteContext.Provider value={() => setPeeked(false)}>{children}</FeedRemuteContext.Provider>;
  }
  return <>{children}</>;
}

/** When an entry was written. With one other person nobody's name is shown, as the side says who wrote it, so a screen
    reader is told here. */
function SentTime({ card, at }: { card: NoteCard | TodoCard; at: number }) {
  const { accountId } = useServices();
  const oneOnOne = useContext(OneOnOneContext);
  const myAliasId = useCardsSelect((v) => v.vaults.find((x) => x.id === card.vaultId)?.my_alias_id ?? null);
  const own = isOwnAuthor(card.author?.id, accountId, myAliasId ? { my_alias_id: myAliasId } : undefined);
  const sender = !oneOnOne ? undefined : own ? 'You' : card.author?.name;
  return (
    <time className="bubble__time" dateTime={new Date(at).toISOString()} aria-label={sender && `${sender}, ${formatClock(at)}`}>
      {formatClock(at)}
    </time>
  );
}

/** Top strip of a bubble (sender header + feed source + quoted reply), omitted when none is shown. */
function BubbleTop({ card, mine, grouped }: { card: NoteCard | TodoCard; mine?: boolean; grouped?: boolean }) {
  const { accountId } = useServices();
  const oneOnOne = useContext(OneOnOneContext);
  const showSender = !mine && !grouped && !oneOnOne && !!card.author && card.author.id !== accountId;
  const showFeed = !!card.feed;
  const showReply = !!card.replyTo;
  if (!showSender && !showFeed && !showReply && !card.forwardedFrom) return null;
  return (
    <div className="bubble__top">
      {showFeed && <FeedSourceHead card={card} />}
      {showSender && <SenderHeader author={card.author!} />}
      {card.forwardedFrom && (
        <span className="bubble__forwarded">
          Forwarded from <strong>{card.forwardedFrom}</strong>
        </span>
      )}
      {showReply && <ReplyQuote card={card} />}
    </div>
  );
}

/** Context set around a pending scheduled message so `EntryBubble` renders natively while routing edit/menu/footer to scheduled actions. */
export interface ScheduledBubbleActionCtx {
  item: ScheduledCardItem;
  locked: boolean;
  readOnly?: boolean;
  spaceName?: string;
  busy: boolean;
  onEdit: () => void;
  onReschedule: () => void;
  onSendNow: () => void;
  onToggleTodo?: () => void;
  onContextMenu: (e: ReactMouseEvent) => void;
}
export const ScheduledBubbleContext = createContext<ScheduledBubbleActionCtx | null>(null);

/**
 * An entry in the stream. Drawn again only when the entry itself changes, or what it shows of others (its tags'
 * names, the titles it links to, its vault, its comments): each reads those with `useCardsSelect`, not the cards
 * context, as one tick would otherwise redraw every bubble on screen.
 */
export const EntryBubble = memo(function EntryBubble({ card, at, mine, grouped, hideWaiting }: { card: NoteCard | TodoCard; at: number; mine?: boolean; grouped?: boolean; hideWaiting?: boolean }) {
  const renderBody = () => {
    if (card.viewOnce) return <ViewOnceBubble card={card} at={at} mine={mine} grouped={grouped} />;
    if (card.liveLocation && card.location) return <LiveLocationBubble card={card} at={at} mine={mine} grouped={grouped} />;
    if (card.type === 'note' && card.call) return <CallBubble note={card} at={at} mine={mine} />;
    if (card.service && card.type === 'note') return isEventLine(card.id) ? <EventLine note={card} at={at} /> : <ServiceLine note={card} at={at} />;
    if (card.type === 'todo') return <TodoBubble todo={card} at={at} mine={mine} grouped={grouped} hideWaiting={hideWaiting} />;
    const coming = card.telegram?.coming ? comingMedia(card) : null;
    if (coming) return <ComingBubble card={card} at={at} mine={mine} grouped={grouped} {...coming} />;
    if (isStack(card)) return <StackEntry stack={card} at={at} mine={mine} grouped={grouped} />;
    if (isPureMedia(card)) return <MediaBubble card={card} at={at} mine={mine} grouped={grouped} />;
    return <NoteBubble note={card} at={at} mine={mine} grouped={grouped} />;
  };
  if (card.feed) {
    return (
      <MuffledGate card={card} mine={mine}>
        {renderBody()}
      </MuffledGate>
    );
  }
  return renderBody();
});

function BubbleMeta({ card, at, fold, pager, lead, translateBadge, hideWaiting }: { card: NoteCard | TodoCard; at: number; fold: Fold; pager: Pager; lead?: ReactNode; translateBadge?: ReactNode; hideWaiting?: boolean }) {
  const sched = useContext(ScheduledBubbleContext);
  const may = usePermissions();
  const editable = !sched && may(card).edit;
  // An entry's tags and a todo's dates share a row over the rest: the tags on the left, the dates on the right. The
  // first of either is added from the entry's menu, so nothing waits on hover for them.
  const tagged = useCardsSelect((v) => resolveTags(v.index, card.tags).length > 0);
  const dated = card.type === 'todo' && !!(card.due || card.start);
  const waiting = !hideWaiting && card.type === 'todo' && card.waiting && card.status === 'open';
  if (sched) {
    return (
      <>
        {(tagged || dated) && (
          <span className="bubble__tags">
            <TagChips tagIds={card.tags} />
            {dated && (
              <span className="bubble__dates">
                {waiting && <WaitingMark />}
                <DueLabel todo={card} className="bubble__due" />
              </span>
            )}
          </span>
        )}
        <span className="bubble__meta">
          <span className="bubble__end bubble__sched-end">
            {lead}
            {(fold.long || fold.folded) && (
              <button type="button" className="bubble__fold" aria-expanded={!fold.folded} onClick={fold.toggle}>
                <Icon name={fold.folded ? 'down' : 'up'} size={14} />
                {fold.folded ? 'More' : 'Less'}
              </button>
            )}
            {sched.spaceName && <span className="bubble__sched-pill">{sched.spaceName}</span>}
            {sched.item.remind && (
              <span className="bubble__sched-pill">
                {sched.item.remindScope === 'everyone' ? 'Notify everyone' : 'Notify me'}
              </span>
            )}
            {!sched.locked && !sched.readOnly ? (
              <button
                type="button"
                className="bubble__rem-btn"
                title={`Sends ${formatReminderTime(sched.item.sendAt)} · Click to reschedule`}
                aria-label={`Reschedule (${formatReminderTime(sched.item.sendAt)})`}
                onPointerDown={(e) => e.stopPropagation()}
                onDoubleClick={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation();
                  sched.onReschedule();
                }}
              >
                <Icon name="clock" size={11} />
                <time dateTime={new Date(at).toISOString()}>{formatReminderBadge(sched.item.sendAt)}</time>
              </button>
            ) : (
              <span className="bubble__sched-time">
                <Icon name="clock" size={11} />
                <time dateTime={new Date(at).toISOString()}>{formatReminderBadge(sched.item.sendAt)}</time>
              </span>
            )}
            {!sched.locked && !sched.readOnly && (
              <button
                type="button"
                className="bubble__sched-act"
                disabled={sched.busy}
                onPointerDown={(e) => e.stopPropagation()}
                onDoubleClick={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation();
                  sched.onSendNow();
                }}
              >
                Send now
              </button>
            )}
          </span>
        </span>
      </>
    );
  }
  return (
    <>
      {(tagged || dated) && (
        <span className="bubble__tags">
          <TagChips tagIds={card.tags} />
          {dated && (
            <span className="bubble__dates">
              {waiting && <WaitingMark />}
              {editable ? <DueMenu card={card} look="label" /> : <DueLabel todo={card} className="bubble__due" />}
            </span>
          )}
        </span>
      )}
      {/* On the left, its reactions and integrated feed actions; on the right, More or Less, then the vault and the time it was written. */}
      <span className="bubble__meta">
        {card.viewOnly && <ViewOnlyMark />}
        <ReactionsRow card={card} />
        {card.feed && <FeedFooterActions card={card} />}
        <CommentButton card={card} />
        <ReplyButton card={card} />
        <span className="bubble__end">
          {lead}
          {card.template && <UseTemplate card={card} />}
          <CardBadges card={card} />
          {pager.count > 1 && (
            <span className="bubble__page" title={`Page ${pager.at + 1} of ${pager.count}`}>
              {pager.at + 1}/{pager.count}
            </span>
          )}
          {(fold.long || fold.folded) && (
            <button type="button" className="bubble__fold" aria-expanded={!fold.folded} onClick={fold.toggle}>
              <Icon name={fold.folded ? 'down' : 'up'} size={14} />
              {fold.folded ? 'More' : 'Less'}
            </button>
          )}
          {!dated && waiting && <WaitingMark />}
          <VaultLabel card={card} />
          <SyncMark id={card.id} />
          {/* Where it was written: a pin beside the time that jumps to our in-app Map zoomed on this spot, the place
              named in its tooltip rather than its coordinates on the bubble (since 2026-12-05; switched from external
              Google Maps to our Map on 2026-12-07). External Google Maps lives in the entry's context menu. */}
          {card.location && <BubblePlace cardId={card.id} location={card.location} />}
          {card.editedAt && (
            <span className="bubble__edited" title={`Edited ${new Date(card.editedAt).toLocaleString()}`}>
              edited
            </span>
          )}
          <ReminderMark card={card} />
          {card.silent && (
            <span className="bubble__silent" title="Sent without sound" aria-label="Sent without sound">
              <Icon name="bellOff" size={11} />
            </span>
          )}
          <DisappearingMark card={card} />
          {translateBadge}
          <SentTime card={card} at={at} />
          <ReadReceiptMark card={card} />
        </span>
      </span>
    </>
  );
}

/**
 * Sent (`✓`) or read (`✓✓`) mark on one's own messages in a shared space or linked Telegram chat.
 * In shared spaces, hovering `✓✓` reveals who has seen the message (using aliases for anonymous members).
 */
function ReadReceiptMark({ card }: { card: NoteCard | TodoCard }) {
  const { accountId } = useServices();
  const myAliasId = useCardsSelect((v) => v.vaults.find((x) => x.id === card.vaultId)?.my_alias_id ?? null);
  const isTelegramChat = useCardsSelect((v) => {
    if (!card.telegram) return false;
    const x = v.vaults.find((v2) => v2.id === card.vaultId);
    return !!(x?.chat?.telegram && !isSavedMessages(x));
  });
  if (card.service) return null;
  if (!isOwnAuthor(card.author?.id, accountId, myAliasId ? { my_alias_id: myAliasId } : undefined)) return null;
  return <OwnReadReceiptMark card={card} accountId={accountId} isTelegramChat={isTelegramChat} />;
}

function OwnReadReceiptMark({ card, accountId, isTelegramChat }: { card: NoteCard | TodoCard; accountId: string; isTelegramChat: boolean }) {
  const presence = useSpacePresenceContext();
  const unsynced = useIsUnsynced(card.id);
  const tgPresence = useTelegramChatPresence(accountId, isTelegramChat ? card.vaultId : null);

  if (unsynced) return null;

  // Linked Telegram chat read receipts (`readOutboxMaxId`).
  if (card.telegram && tgPresence) {
    if (tgPresence.readOutboxMaxId >= card.telegram.id) {
      return (
        <span className="read-mark read-mark--seen" role="img" aria-label="Read" title="Read">
          <Icon name="checkDouble" size={14} />
        </span>
      );
    }
    return (
      <span className="read-mark" role="img" aria-label="Sent" title="Sent">
        <Icon name="check" size={12} />
      </span>
    );
  }

  // Native shared-space read receipts.
  if (!presence || !presence.shareRead) return null;
  const readers = seenByForEntry(card.createdAt, presence.members);
  if (readers.length > 0) {
    const label = formatSeenBy(readers);
    return (
      <span className="read-mark read-mark--seen" role="img" aria-label={label} title={label}>
        <Icon name="checkDouble" size={14} />
      </span>
    );
  }
  return (
    <span className="read-mark" role="img" aria-label="Sent" title="Sent">
      <Icon name="check" size={12} />
    </span>
  );
}

/**
 * What an entry holds, at a glance, as on a Trello card: how much of its checklists is ticked (marked when all of
 * it is), and how many of its comments are still open.
 */
function CardBadges({ card }: { card: NoteCard | TodoCard }) {
  const openComments = useOpenComments(card);
  const checks = useMemo(() => checklistProgress(card.content), [card.content]);
  const comments = useCardsSelect((v) => v.commentCounts.get(card.id) ?? 0);
  if (!checks && !comments) return null;
  const all = !!checks && checks.done === checks.total;
  return (
    <>
      {checks && (
        <span className={`bubble__badge${all ? ' is-complete' : ''}`} title={`${checks.done} of ${checks.total} checklist items done`}>
          <Icon name="checklist" size={13} />
          {checks.done}/{checks.total}
        </span>
      )}
      {comments > 0 &&
        (openComments ? (
          <button
            type="button"
            className="bubble__badge bubble__badge--button"
            aria-label={comments === 1 ? '1 open comment' : `${comments} open comments`}
            title={`${comments === 1 ? '1 open comment' : `${comments} open comments`}: show`}
            onClick={openComments}
          >
            <Icon name="comment" size={13} />
            {comments}
          </button>
        ) : (
          <span className="bubble__badge" title={comments === 1 ? '1 open comment' : `${comments} open comments`}>
            <Icon name="comment" size={13} />
            {comments}
          </span>
        ))}
    </>
  );
}

/**
 * Opens an entry's sheet at its comments, with the box focused; null in the Trash, where a press picks it instead.
 * The press stays out of the bubble's own (opening, picking).
 */
function useOpenComments(card: NoteCard | TodoCard) {
  const navigate = useNavigate();
  const location = useLocation();
  const trashed = useInTrash();
  if (trashed) return null;
  return (e: { stopPropagation: () => void }) => {
    e.stopPropagation();
    void navigate(cardPath(card), { state: sheetState(location, card, { comments: true }) });
  };
}

/**
 * Source-agnostic feed engagement & comments action placed inside our app's native bottom bar (`BubbleMeta`).
 * Clicking the comments button opens `EntrySheet` scrolled directly to the post's live comments section.
 */
function FeedFooterActions({ card }: { card: NoteCard | TodoCard }) {
  const navigate = useNavigate();
  const location = useLocation();
  const trashed = useInTrash();
  const viewOnly = useViewOnly();
  const { accountId } = useServices();
  const homeVault = useCardsSelect((v) => v.vaults.find((x) => x.id === card.vaultId));
  const toast = useToast();
  const liveCommentCount = useLiveFeedCommentCount(card.id);
  const { votes: feedVotes, saved: feedSavedMap } = useFeedInteractions(accountId);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const feed = card.feed;
  const canInteract = !trashed && canInteractWithFeedCard(card, homeVault, viewOnly);
  useEffect(() => {
    if (canInteract) ensureFeedInteractionsHydrated(accountId, card.vaultId);
  }, [canInteract, accountId, card.vaultId]);
  if (!feed || trashed || card.deleted || card.seq <= 0) return null;

  const isSameActiveAccount = () => {
    if (!mountedRef.current) return false;
    const active = getRequestAccount();
    return !active || active === accountId;
  };
  const liked = (feedVotes.get(card.id) ?? 0) === 1;
  const saved = feedSavedMap.has(card.id);
  const isPtt = isPttArticleCard(card);
  const isDcard = feed.platform === 'dcard';
  const effectiveCount = effectiveFeedCommentCount(feed, liveCommentCount);
  const hasSourceComments = isPtt || (isDcard && effectiveCount > 0);
  const count = effectiveCount > 0 ? effectiveCount : null;
  const dcardLikeLabel = isDcard ? formatDcardLikeLabel(feed.dcardLikeCount) : '';
  const dcardSavedLabel = isDcard ? formatDcardCountLabel(feed.dcardCollectionCount) : '';
  const dcardImp = isDcard ? formatDcardImpressionsDisplay(feed.dcardImpressions, feed.dcardImpressionLabel) : null;
  const pttHeatText = !isDcard
    ? (feed.pttPushLabel ?? '').trim() ||
      (typeof feed.pttPushScore === 'number' && feed.pttPushScore !== 0 ? formatPttPushLabel(feed.pttPushScore) : '')
    : '';
  const pttHeatTone = pttHeatText ? pttPushTone(pttHeatText, feed.pttPushScore) : 'neutral';
  if (!canInteract && !hasSourceComments && !dcardLikeLabel && !pttHeatText && !dcardSavedLabel && !dcardImp) return null;

  const toggleLike = (e: ReactMouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    const nextVote: 0 | 1 = liked ? 0 : 1;
    void setFeedCardVote(accountId, card.id, nextVote)
      .then(() => {
        if (isSameActiveAccount()) toast(nextVote === 1 ? 'Liked · boosts similar topics & author' : 'Removed like');
      })
      .catch((err) => {
        if (!isSameActiveAccount() || (err instanceof Error && err.message === 'Account changed')) return;
        toast(err instanceof Error ? err.message : 'Could not update like.');
      });
  };
  const toggleSave = (e: ReactMouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    const nextSaved = !saved;
    void setFeedCardSaved(accountId, card.id, nextSaved)
      .then(() => {
        if (isSameActiveAccount()) toast(nextSaved ? 'Saved post' : 'Removed from saved');
      })
      .catch((err) => {
        if (!isSameActiveAccount() || (err instanceof Error && err.message === 'Account changed')) return;
        toast(err instanceof Error ? err.message : 'Could not update saved post.');
      });
  };

  return (
    <>
      {canInteract ? (
        <button
          type="button"
          className={`bubble__feed-action bubble__feed-action--like${liked ? ' is-active' : ''}`}
          aria-pressed={liked}
          aria-label={liked ? (dcardLikeLabel ? `Unlike (${dcardLikeLabel})` : 'Unlike') : dcardLikeLabel ? `Like (${dcardLikeLabel})` : 'Like'}
          title={
            liked
              ? 'Liked · boosts similar posts in For You (click to remove)'
              : dcardLikeLabel
                ? `${feed.dcardLikeCount ?? 0} likes · Like to boost similar posts`
                : 'Like · boosts similar posts in For You'
          }
          onPointerDown={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
          onClick={toggleLike}
        >
          <Icon name="heart" size={13} />
          {dcardLikeLabel && <span>{dcardLikeLabel}</span>}
        </button>
      ) : (
        dcardLikeLabel && (
          <span
            className="bubble__feed-stat"
            aria-label={`Likes ${dcardLikeLabel}`}
            title={`${feed.dcardLikeCount ?? 0} likes`}
          >
            <Icon name="heart" size={12} />
            <span>{dcardLikeLabel}</span>
          </span>
        )
      )}
      {pttHeatText && (
        <span
          className={`bubble__feed-heat bubble__feed-heat--${pttHeatTone}`}
          aria-label={`Engagement ${pttHeatText}`}
          title={`Engagement: ${pttHeatText}`}
        >
          {pttHeatText}
        </span>
      )}
      {hasSourceComments && (
        <button
          type="button"
          className="bubble__feed-action"
          aria-label={count !== null ? `Comments (${count})` : 'View comments'}
          title={count !== null ? `View ${count} comments` : 'View comments'}
          onPointerDown={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            void navigate(cardPath(card), { state: sheetState(location, card, { feedComments: true }) });
          }}
        >
          <Icon name="comment" size={13} />
          <span>{count !== null ? count : 'Comments'}</span>
        </button>
      )}
      {canInteract ? (
        <button
          type="button"
          className={`bubble__feed-action bubble__feed-action--save${saved ? ' is-active' : ''}`}
          aria-pressed={saved}
          aria-label={saved ? (dcardSavedLabel ? `Remove saved (${dcardSavedLabel})` : 'Remove saved') : dcardSavedLabel ? `Save (${dcardSavedLabel})` : 'Save'}
          title={
            saved
              ? 'Saved in your feed bookmarks (click to remove)'
              : dcardSavedLabel
                ? `${feed.dcardCollectionCount ?? 0} saved · Save to your feed bookmarks`
                : 'Save to your feed bookmarks'
          }
          onPointerDown={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
          onClick={toggleSave}
        >
          <Icon name="bookmark" size={13} />
          {dcardSavedLabel && <span>{dcardSavedLabel}</span>}
        </button>
      ) : (
        dcardSavedLabel && (
          <span
            className="bubble__feed-stat"
            aria-label={`Saved ${dcardSavedLabel}`}
            title={`${feed.dcardCollectionCount ?? 0} saved`}
          >
            <Icon name="bookmark" size={12} />
            <span>{dcardSavedLabel}</span>
          </span>
        )
      )}
      {dcardImp && (
        <span
          className={`bubble__feed-stat${dcardImp.isViral ? ' dcard-impressions--viral' : ''}`}
          aria-label={`Impressions ${dcardImp.full}`}
          title={dcardImp.full}
        >
          <Icon name="eye" size={12} />
          <span>{dcardImp.compact}</span>
        </span>
      )}
    </>
  );
}

/**
 * A button to comment, beside the one to react, faint until pointed at, on an entry others can see and comment on
 * that has no open comments yet (one that has some shows their count, which opens them too).
 */
function CommentButton({ card }: { card: NoteCard | TodoCard }) {
  const comments = useCardsSelect((v) => v.commentCounts.get(card.id) ?? 0);
  const writable = useCanComment(card);
  const open = useOpenComments(card);
  if (!writable || !open || comments > 0) return null;
  return (
    <button type="button" className="bubble__add bubble__comment" aria-label="Comment" title="Comment" onClick={open}>
      <Icon name="comment" size={12} />
    </button>
  );
}

/** Faint reply button beside react/comment, shown in the journal stream so any message can be quoted in one click. */
function ReplyButton({ card }: { card: NoteCard | TodoCard }) {
  const chat = useContext(StreamChatContext);
  const trashed = useInTrash();
  if (!chat?.reply || trashed || card.archived) return null;
  return (
    <button
      type="button"
      className="bubble__add bubble__comment"
      aria-label="Reply"
      title="Reply"
      onClick={(e) => {
        e.stopPropagation();
        chat.reply?.(card);
      }}
    >
      <Icon name="reply" size={12} />
    </button>
  );
}

/**
 * The vaults an entry is in: its own, where it's kept, then any it's also in, which share it with their members.
 * Only a label: they're changed from the entry's menu (Vaults…), and the journal is filtered to one from the
 * sidebar. Left out with only one vault, and when the journal already shows its one vault. An entry shared with
 * this account alone, from someone else's vault, says so.
 */
type VaultLabelDisplay =
  | { kind: 'none' }
  | { kind: 'shared' }
  | { kind: 'vaults'; list: { id: string; name: string; showLock: boolean }[] };

function sameVaultLabel(a: VaultLabelDisplay, b: VaultLabelDisplay): boolean {
  if (a.kind !== b.kind) return false;
  if (a.kind !== 'vaults' || b.kind !== 'vaults') return true;
  return (
    a.list.length === b.list.length &&
    a.list.every((x, i) => x.id === b.list[i].id && x.name === b.list[i].name && x.showLock === b.list[i].showLock)
  );
}

function VaultLabel({ card }: { card: NoteCard | TodoCard }) {
  const filter = useJournalFilter();
  const display = useCardsSelect((v): VaultLabelDisplay => {
    const into = v.sharedInto.get(card.id);
    const home = v.vaults.find((x) => x.id === card.vaultId);
    const also = into?.length ? v.vaults.filter((x) => x.id !== card.vaultId && into.includes(x.id)) : [];
    const inVaults = (home ? [home, ...also] : also).filter((x) => !(x.hidden && v.locked.has(x.id)));
    if (!inVaults.length) return v.shared.has(card.id) ? { kind: 'shared' } : { kind: 'none' };
    if (v.vaults.length < 2) return { kind: 'none' };
    if (filter.vaultId && inVaults.length < 2) return { kind: 'none' };
    return {
      kind: 'vaults',
      list: inVaults.map((x) => {
        const isLocked = v.locked.has(x.id);
        const shown = resolveLockedDisplay(x, isLocked);
        return { id: x.id, name: shown.name, showLock: isLocked ? shown.showLockIcon : x.lock === 'pin' };
      }),
    };
  }, sameVaultLabel);

  if (display.kind === 'none') return null;
  if (display.kind === 'shared') {
    return (
      <span className="bubble__vault" title="Shared with you from someone else's space">
        <Icon name="share" size={11} />
        Shared with you
      </span>
    );
  }
  const inVaults = display.list;
  return (
    // The label's gap spaces the names, so each but the last carries its comma.
    <span className="bubble__vault" title={`In ${inVaults.map((v) => v.name).join(', ')}`}>
      {inVaults.map((v, i) => (
        <span key={v.id} className="bubble__vault-name">
          {v.showLock && <Icon name="lock" size={11} />}
          {v.name}
          {i < inVaults.length - 1 && ','}
        </span>
      ))}
    </span>
  );
}

/**
 * Marks an entry set to view only in its bubble's bottom row. Only a mark: it's turned off from the entry's menu or
 * its sheet's bar (until 2026-11-18 a press on it did that too).
 */
function ViewOnlyMark() {
  return (
    <span className="bubble__view-only" title="View only" aria-label="View only">
      <Icon name="eye" size={12} />
    </span>
  );
}

/** In the writing box's place while view only is on: says so, with a way back to writing. */
export function ViewOnlyBar({ to }: { to: 'top' | 'bottom' }) {
  return (
    <div className="composer composer--view-only">
      <Icon name="eye" size={18} />
      <p>View only. Entries can be read and copied, not changed.</p>
      <button type="button" className="btn btn--quiet" onClick={() => setViewOnly(false)}>
        Turn off
      </button>
      <ScrollJump to={to} />
    </div>
  );
}

const FOLDED_LINES = 6;

/** Entries folded in the stream, kept while the app is open so a filter change doesn't unfold them. */
const foldedEntries = new Set<string>();

interface Fold {
  folded: boolean;
  /** Long enough to be worth folding. */
  long: boolean;
  toggle: () => void;
}

/** In a template's bubble: Use, which starts a new entry from it. */
function UseTemplate({ card }: { card: NoteCard | TodoCard }) {
  const use = useStartFromTemplate();
  const trashed = useInTrash();
  const viewOnly = useViewOnly() || trashed;
  if (viewOnly) {
    return (
      <span className="bubble__template" title="A template">
        <Icon name="template" size={13} />
        Template
      </span>
    );
  }
  return (
    <button type="button" className="bubble__template" title="Start a new entry from this template" onClick={() => void use(card)}>
      <Icon name="template" size={13} />
      Use
    </button>
  );
}

/**
 * Editorial card for the Templates gallery: clean title, multi-line body preview (with tidy checklist rows),
 * tags + checklist count + space footer, and a pine-tinted `Use` button — no chat chrome or timestamps.
 */
export const TemplateCard = memo(function TemplateCard({ card, showSpace }: { card: NoteCard | TodoCard; showSpace: boolean }) {
  const navigate = useNavigate();
  const location = useLocation();
  const startFrom = useStartFromTemplate();
  const trashed = useInTrash();
  const viewOnly = useViewOnly() || trashed;
  const selection = useSelection();
  const spaceName = useCardsSelect((v) => (showSpace ? v.vaults.find((x) => x.id === card.vaultId)?.name : undefined));
  const index = useCardsSelect((v) => v.index);
  const open = () => void navigate(cardPath(card), { state: sheetState(location, card) });
  const menu = useEntryMenu(card, {});
  const { selected, handlers } = useSelectable(card.id, open, menu.onContextMenu, { singleClickOpen: true });

  const title = displayTitle(card);
  const rawParts = useMemo(() => previewParts(card.content, (id, label) => linkTitle(index, id, label), { hidden: 'mask' }), [card.content, index]);
  const parts = useMemo(() => (card.title.trim() ? rawParts : withoutLeadLine(rawParts)), [card.title, rawParts]);
  const previewLines = useMemo(() => {
    const out: string[] = [];
    for (const part of parts) {
      if (part.kind === 'text') {
        for (const l of part.lines) if (l.trim()) out.push(l);
      } else if (part.text.trim()) {
        for (const l of part.text.split('\n')) if (l.trim()) out.push(l);
      }
      if (out.length >= 5) break;
    }
    return out.slice(0, 5);
  }, [parts]);
  const checklist = useMemo(() => checklistProgress(card.content), [card.content]);
  const hasTags = useMemo(() => resolveTags(index, card.tags).length > 0, [index, card.tags]);
  const showUse = !viewOnly && !selection?.selecting;
  const showFoot = hasTags || !!checklist || !!spaceName || showUse;

  return (
    <article
      className={`template-card${colorClass(card)}${selected ? ' is-selected' : ''}`}
      data-entry-id={card.id}
      aria-current={selected || undefined}
      {...handlers}
    >
      <div className="template-card__head">
        {selection?.selecting && <PickCircle id={card.id} />}
        <h3 className="template-card__title">{title}</h3>
      </div>
      {previewLines.length > 0 && (
        <div className="template-card__preview">
          {previewLines.map((line, i) => {
            const unchecked = line.startsWith('☐ ');
            const checked = line.startsWith('☑ ');
            if (unchecked || checked) {
              return (
                <div key={i} className={`template-card__line template-card__check${checked ? ' is-checked' : ''}`}>
                  <span className="template-card__box" aria-hidden="true">
                    {checked && <Icon name="check" size={10} />}
                  </span>
                  <span>{line.slice(2)}</span>
                </div>
              );
            }
            return (
              <div key={i} className="template-card__line">
                {line}
              </div>
            );
          })}
        </div>
      )}
      {showFoot && (
        <footer className="template-card__foot">
          <div className="template-card__meta">
            <TagChips tagIds={card.tags} />
            {checklist && (
              <span className="template-card__badge" title={`${checklist.total} checklist ${checklist.total === 1 ? 'item' : 'items'}`}>
                <Icon name="checklist" size={12} />
                {checklist.total}
              </span>
            )}
            {spaceName && (
              <span className="template-card__badge" title={`Space: ${spaceName}`}>
                {spaceName}
              </span>
            )}
          </div>
          {showUse && (
            <button
              type="button"
              className="template-card__use"
              title="Start a new entry from this template"
              onClick={(e) => {
                e.stopPropagation();
                void startFrom(card);
              }}
            >
              Use
            </button>
          )}
        </footer>
      )}
      {menu.view}
    </article>
  );
});

/**
 * One shared ResizeObserver for every visible bubble's fold check: avoids 150 separate observers and 150 synchronous
 * `useLayoutEffect` forced reflows on every stream mount, and reads computed line-height once per layout batch.
 */
const foldWatchers = new Map<HTMLElement, (long: boolean) => void>();
let foldObserver: ResizeObserver | null = null;
function getFoldObserver(): ResizeObserver | null {
  if (typeof ResizeObserver === 'undefined') return null;
  if (!foldObserver) {
    foldObserver = new ResizeObserver((entries) => {
      let lineHeight = 0;
      for (const entry of entries) {
        const el = entry.target as HTMLElement;
        const notify = foldWatchers.get(el);
        if (!notify) continue;
        if (!lineHeight) {
          const style = getComputedStyle(el);
          lineHeight = parseFloat(style.lineHeight) || parseFloat(style.fontSize) * 1.4;
        }
        notify(entry.contentRect.height > lineHeight * FOLDED_LINES + 1);
      }
    });
  }
  return foldObserver;
}

/**
 * A bubble's text, shown in full: lines of text, with inline code, and code blocks as code, indent kept, each with a
 * copy button. A long one can be folded to its first few lines, and unfolded again, with the toggle in the bubble's
 * bottom row (`BubbleMeta`), without opening the entry.
 */
function useFold(id: string, parts: PreviewPart[], disableFold = false) {
  // What the bubble shows, as one string, so its length is measured again only when it changes.
  const shown = parts.map((p) => (p.kind === 'text' ? p.lines.join('\n') : `\u0000${p.language ?? ''}\u0000${p.text}`)).join('\u0001');
  const ref = useRef<HTMLDivElement>(null);
  const [folded, setFolded] = useState(() => !disableFold && foldedEntries.has(id));
  const [long, setLong] = useState(false);

  useEffect(() => {
    const el = ref.current;
    if (!el || folded || disableFold) return;
    const observer = getFoldObserver();
    if (!observer) return;
    foldWatchers.set(el, setLong);
    observer.observe(el);
    return () => {
      foldWatchers.delete(el);
      observer.unobserve(el);
    };
  }, [shown, folded, disableFold]);

  const fold: Fold = disableFold
    ? NO_FOLD
    : {
        folded,
        long,
        toggle: () => {
          if (folded) foldedEntries.delete(id);
          else foldedEntries.add(id);
          setFolded(!folded);
        },
      };
  const view = parts.length ? (
    <div ref={ref} className={`bubble__text${folded ? ' is-folded' : ''}`}>
      {parts.map((part, i) =>
        part.kind === 'text' ? (
          <span key={i} className="bubble__lines">
            {indentRuns(part.lines).map((run, j) =>
              run.marker !== undefined ? (
                <span key={j} className="bubble__item" style={run.depth ? { paddingLeft: `${run.depth}em` } : undefined}>
                  <span className="bubble__marker">{run.marker}</span>
                  <span>
                    <LinkedText text={run.text} />
                  </span>
                </span>
              ) : run.depth ? (
                <span key={j} className="bubble__item" style={{ paddingLeft: `${run.depth}em` }}>
                  <span>
                    <LinkedText text={run.text} />
                  </span>
                </span>
              ) : (
                <LinkedText key={j} text={run.text} />
              ),
            )}
          </span>
        ) : (
          <CodeSnippet key={i} code={part.text} language={part.language} />
        ),
      )}
    </div>
  ) : null;
  return { fold, view };
}

/** A list item's marker at the start of a preview line, as `previewParts` writes it. */
const LIST_MARKER = /^(• |\d+\. |☐ |☑ )/;

/**
 * A bubble's lines in runs, for laying out lists: each list item, with its marker apart so a long item wraps under
 * its own text rather than under the marker; and how far a line is indented, which `previewParts` writes as two
 * spaces a level for a nested list, and which the bubble shows as an em of room a level (its text collapses the
 * spaces a line starts with). Other lines stay together in one run.
 */
function indentRuns(lines: string[]): { depth: number; marker?: string; text: string }[] {
  const runs: { depth: number; marker?: string; text: string }[] = [];
  for (const line of lines) {
    const depth = Math.floor((line.length - line.trimStart().length) / 2);
    const rest = line.trimStart();
    const marker = LIST_MARKER.exec(rest)?.[0];
    const last = runs[runs.length - 1];
    if (marker) runs.push({ depth, marker, text: rest.slice(marker.length) });
    else if (!depth && last && !last.depth && last.marker === undefined) last.text += `\n${line}`;
    else runs.push({ depth, text: depth ? rest : line });
  }
  return runs;
}

/**
 * A code block in a bubble: as typed, in a code font and its language's colors, scrolling sideways when wide, with a
 * button that copies it.
 */
function CodeSnippet({ code, language }: { code: string; language: string | null }) {
  const toast = useToast();
  const copy = async () => toast((await writeClipboard(code)) ? 'Copied the code' : "Couldn't copy here. Select the code instead.");
  const label = languageLabel(language);
  return (
    <div className="bubble__snippet">
      <pre>
        <HighlightedCode code={code} language={language} />
      </pre>
      {label && <span className="bubble__snippet-lang">{label}</span>}
      <button type="button" className="bubble__snippet-copy" aria-label="Copy code" title="Copy code" onClick={() => void copy()}>
        <Icon name="copy" size={13} />
      </button>
    </div>
  );
}

/**
 * Text with its web addresses as links that open in a new tab, inline code (between `CODE_OPEN` and `CODE_CLOSE`) as
 * code, and hidden text (between `HIDE_OPEN` and `HIDE_CLOSE`) blurred until pressed. Clicking a link doesn't open
 * or pick the entry.
 */
function LinkedText({ text }: { text: string }) {
  if (!text.includes(HIDE_OPEN)) return <ShownText text={text} />;
  // Split on hidden text: the odd pieces are hidden.
  const pieces = text.split(new RegExp(`${HIDE_OPEN}([^${HIDE_CLOSE}]*)${HIDE_CLOSE}`));
  return <>{pieces.map((piece, n) => (n % 2 ? <HiddenText key={n} text={piece} /> : <ShownText key={n} text={piece} />))}</>;
}

/**
 * Hidden words, blurred: a press shows them, and another hides them again, without opening or picking the entry.
 * Shown again each time the app opens.
 */
function HiddenText({ text }: { text: string }) {
  const [shown, setShown] = useState(false);
  const toggle = (e: { stopPropagation: () => void; preventDefault: () => void }) => {
    e.stopPropagation();
    e.preventDefault();
    setShown(!shown);
  };
  return (
    <span
      className={`hidden-text${shown ? ' is-shown' : ''}`}
      role="button"
      tabIndex={0}
      aria-pressed={shown}
      aria-label={shown ? undefined : 'Hidden text. Press to show'}
      title={shown ? 'Press to hide' : 'Press to show'}
      onClick={toggle}
      onKeyDown={(e) => (e.key === 'Enter' || e.key === ' ') && toggle(e)}
    >
      <ShownText text={text} />
    </span>
  );
}

function MentionedText({ text, members }: { text: string; members: ReadonlyMap<string, SpaceMemberItem> }) {
  if (!members.size || !text.includes('@')) return <>{text}</>;
  const out: ReactNode[] = [];
  let cursor = 0;
  let k = 0;
  for (const m of text.matchAll(MENTION_TOKEN)) {
    const start = (m.index ?? 0) + m[1].length;
    const handle = m[2];
    const member = members.get(handle.toLowerCase());
    if (!member) continue;
    if (start > cursor) out.push(text.slice(cursor, start));
    const end = start + 1 + handle.length;
    out.push(
      <span
        key={k++}
        className={`bubble__mention sender--${senderColor(member.id)}${member.isYou ? ' is-me' : ''}`}
        title={member.anonymous ? `${member.name} (Anonymous)` : member.name}
      >
        @{handle}
      </span>,
    );
    cursor = end;
  }
  if (!out.length) return <>{text}</>;
  if (cursor < text.length) out.push(text.slice(cursor));
  return <>{out}</>;
}

function ShownText({ text }: { text: string }) {
  const members = useSpaceMentionMap();
  // Split on inline code: the odd pieces are code.
  const pieces = text.split(new RegExp(`${CODE_OPEN}([^${CODE_CLOSE}]*)${CODE_CLOSE}`));
  return (
    <>
      {pieces.map((piece, n) =>
        n % 2 ? (
          <code key={n} className="bubble__code">
            {piece}
          </code>
        ) : (
          splitLinks(piece).map((part, i) =>
            part.href ? (
              <a key={`${n}-${i}`} className="bubble__link" href={part.href} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">
                {part.text}
              </a>
            ) : (
              <MentionedText key={`${n}-${i}`} text={part.text} members={members} />
            ),
          )
        ),
      )}
    </>
  );
}

/**
 * The page each entry in the stream shows, 1 for its second: kept while the app is open, so a filter change doesn't
 * take it back to the first.
 */
const shownPage = new Map<string, number>();

interface Pager {
  /** The pages after the first that have something on them; none on most entries. */
  pages: JSONNode[];
  /** How many pages it has, the first among them. */
  count: number;
  /** The page showing: 0 for the first. */
  at: number;
  /** The way the last step went, so the page shown slides in from that side; none until it's stepped. */
  went: '' | 'next' | 'prev';
  /** How many steps so far, so each plays its slide. */
  steps: number;
  /** To the next page (1) or the previous (-1), round from the last to the first and the other way. */
  step: (way: 1 | -1) => void;
}

/**
 * An entry with more than one page shows one at a time in its bubble: ‹ and › down its sides step through them,
 * round and round (`PageEdges`), and its bottom row says which it's on (1/3).
 */
function usePager(card: NoteCard | TodoCard): Pager {
  const pages = useMemo(() => cardPages(card), [card]);
  const [kept, setAt] = useState(() => shownPage.get(card.id) ?? 0);
  const [moved, setMoved] = useState<{ went: Pager['went']; steps: number }>({ went: '', steps: 0 });
  // A page taken out since leaves it on the first.
  const at = kept <= pages.length ? kept : 0;
  const count = pages.length + 1;
  return {
    pages,
    count,
    at,
    ...moved,
    step: (way) => {
      if (count < 2) return;
      const to = (at + way + count) % count;
      if (to) shownPage.set(card.id, to);
      else shownPage.delete(card.id);
      setMoved({ went: way > 0 ? 'next' : 'prev', steps: moved.steps + 1 });
      setAt(to);
    },
  };
}

/**
 * A bubble's classes for its pages: room at its sides for the arrows, and a slide for the page it just stepped to,
 * in from the right for the next and from the left for the previous. Each way has two names, taken in turn, so
 * every step plays.
 */
const pagerClass = (pager: Pager) => (pager.count > 1 ? ' has-pages' : '') + (pager.went ? ` page-in-${pager.went}${pager.steps % 2 ? '' : '-2'}` : '');

/** The previous and next page, each the full height of a bubble's side, going round past the last or the first. */
function PageEdges({ pager }: { pager: Pager }) {
  if (pager.count < 2) return null;
  return (
    <>
      <button type="button" className="page-edge page-edge--prev" aria-label="Previous page" title="Previous page" onClick={() => pager.step(-1)}>
        <Icon name="left" size={14} />
      </button>
      <button type="button" className="page-edge page-edge--next" aria-label="Next page" title="Next page" onClick={() => pager.step(1)}>
        <Icon name="right" size={14} />
      </button>
    </>
  );
}

/** Opens an entry in a sheet over this page: to edit, with its text focused, or (a tap on a phone) just to read. */
/** Opens an entry in its sheet. In the Trash, where nothing is changed, a press picks it instead, to restore. */
function useOpen(card: NoteCard | TodoCard) {
  const sched = useContext(ScheduledBubbleContext);
  const navigate = useNavigate();
  const location = useLocation();
  const trashed = useInTrash();
  const selection = useSelection();
  if (sched) return () => { if (!sched.locked && !sched.readOnly) sched.onEdit(); };
  if (trashed) return () => selection?.toggle(card.id);
  return (edit = false) => void navigate(cardPath(card), { state: sheetState(location, card, edit ? { edit } : {}) });
}

/**
 * Subtle bell chip inside `BubbleMeta` when an entry has an upcoming reminder (zero extra bubble row).
 * Click to snooze, reschedule, or clear.
 */
function ReminderMark({ card }: { card: NoteCard | TodoCard }) {
  const reminders = useCardReminders(card.id);
  if (!reminders.length) return null;
  return <ActiveReminderMark card={card} reminders={reminders} />;
}

function ActiveReminderMark({ card, reminders }: { card: NoteCard | TodoCard; reminders: ReturnType<typeof useCardReminders> }) {
  const { accountId } = useServices();
  const vault = useCardsSelect((v) => v.vaults.find((x) => x.id === card.vaultId));
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const btnRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  useLayoutEffect(() => {
    if (!open || !btnRef.current) {
      setPos(null);
      return;
    }
    const place = () => {
      if (!btnRef.current) return;
      const rect = btnRef.current.getBoundingClientRect();
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const menuW = menuRef.current?.offsetWidth ?? 184;
      const menuH = menuRef.current?.offsetHeight ?? 180;
      const left = Math.max(12, Math.min(rect.right - menuW, vw - menuW - 12));
      const aboveTop = rect.top - menuH - 6;
      const belowTop = rect.bottom + 6;
      const top =
        aboveTop >= 12
          ? aboveTop
          : belowTop + menuH <= vh - 12
            ? belowTop
            : Math.max(12, Math.min(vh - menuH - 12, aboveTop));
      setPos({ left, top });
    };
    place();
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, [open, selectedId, reminders.length]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (btnRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        setOpen(false);
      }
    };
    document.addEventListener('pointerdown', onDown);
    window.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [open]);

  if (!reminders.length) return null;
  const defaultActive = reminders.find((r) => r.userId === accountId && r.scope === 'me') ?? reminders[0];
  const active = (selectedId ? reminders.find((r) => r.id === selectedId) : undefined) ?? defaultActive;
  const canEdit = active.userId === accountId || (active.scope === 'everyone' && !!vault && vault.role !== 'viewer');
  const canRemindEveryone = !!vault && (vault.members ?? 1) > 1 && vault.role !== 'viewer';
  const shortLabel = formatReminderBadge(defaultActive.remindAt);
  const fullLabel = `${defaultActive.scope === 'everyone' ? 'Shared reminder' : 'Reminder'} · ${formatReminderTime(defaultActive.remindAt)}`;

  const snooze = (mins: number) => {
    const nextAt = Date.now() + mins * 60_000;
    setOpen(false);
    void rescheduleEntryReminder(active.id, { remindAt: nextAt })
      .then(() => toast(`Reminder moved · ${formatReminderTime(nextAt)}`))
      .catch(() => toast('Couldn’t update reminder'));
  };

  return (
    <span
      className="bubble__rem"
      onPointerDown={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
    >
      <button
        ref={btnRef}
        type="button"
        className="bubble__rem-btn"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={fullLabel}
        title={fullLabel}
        onClick={(e) => {
          e.stopPropagation();
          setEditing(false);
          setSelectedId(defaultActive.id);
          setOpen((v) => !v);
        }}
      >
        <Icon name="bell" size={11} />
        <span>{shortLabel}{reminders.length > 1 ? ` +${reminders.length - 1}` : ''}</span>
      </button>
      {open &&
        createPortal(
          <div
            ref={menuRef}
            className="bubble__rem-menu"
            role="dialog"
            aria-label="Entry reminder"
            style={pos ? { left: pos.left, top: pos.top } : { left: -9999, top: -9999 }}
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => e.stopPropagation()}
            onDoubleClick={(e) => e.stopPropagation()}
          >
            {reminders.length > 1 && (
              <div className="bubble__rem-tabs" role="tablist" aria-label="Reminders on this entry">
                {reminders.map((r) => (
                  <button
                    key={r.id}
                    type="button"
                    role="tab"
                    aria-selected={r.id === active.id}
                    className={`bubble__rem-tab${r.id === active.id ? ' is-active' : ''}`}
                    onClick={() => setSelectedId(r.id)}
                  >
                    {r.scope === 'everyone' ? 'Everyone' : 'Only me'}
                  </button>
                ))}
              </div>
            )}
            <span className="bubble__tr-info">
              <span>{formatReminderTime(active.remindAt)}</span>
              <span className="bubble__tr-engine">{active.scope === 'everyone' ? 'For everyone in space' : 'Only for you'}</span>
            </span>
            {canEdit && (
              <>
                <button type="button" onClick={() => snooze(15)}>
                  Snooze 15 min
                </button>
                <button type="button" onClick={() => snooze(60)}>
                  Snooze 1 hour
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setOpen(false);
                    setEditing(true);
                  }}
                >
                  Change time…
                </button>
                <button
                  type="button"
                  className="is-danger"
                  onClick={() => {
                    setOpen(false);
                    void deleteEntryReminder(active.id)
                      .then(() => toast('Reminder cleared'))
                      .catch(() => toast('Couldn’t clear reminder'));
                  }}
                >
                  Clear reminder
                </button>
              </>
            )}
          </div>,
          document.body,
        )}
      {editing && canEdit && (
        <ReminderDialog
          key={active.id}
          title="Edit reminder"
          subtitle={displayTitle(card) || undefined}
          onClose={() => setEditing(false)}
          mode="remind"
          initialAt={active.remindAt}
          initialScope={active.scope}
          canRemindEveryone={canRemindEveryone && (active.scope === 'me' || active.userId === accountId)}
          submitLabel="Save"
          onPick={async ({ at, scope }) => {
            await rescheduleEntryReminder(active.id, { remindAt: at, scope });
            toast(`Reminder updated · ${formatReminderTime(at)}`);
            setEditing(false);
          }}
          onClear={async () => {
            await deleteEntryReminder(active.id);
            toast('Reminder cleared');
            setEditing(false);
          }}
        />
      )}
    </span>
  );
}

/**
 * Tiny translate icon placed inside `BubbleMeta` (beside the timestamp — zero extra row).
 * Clicking it opens a compact popover with translation info and actions (Show original, Save as a page, Translate space).
 */
function TranslateMark({
  working,
  shown,
  from,
  to,
  via,
  onToggle,
  onSavePage,
  onTranslateSpace,
}: {
  working?: boolean;
  shown?: boolean;
  from?: string;
  to?: string;
  via?: TranslationEngine;
  onToggle?: () => void;
  onSavePage?: () => void;
  onTranslateSpace?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [alignLeft, setAlignLeft] = useState(false);
  const wrapRef = useRef<HTMLSpanElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  if (working) {
    return (
      <span className="bubble__tr-working" title="Translating…" aria-label="Translating">
        <Icon name="translate" size={12} />
      </span>
    );
  }
  if (!to || !onToggle) return null;

  const engine = translationEngineLabel(via);
  const baseLabel = shown
    ? from
      ? `Translated from ${from}`
      : `Translated to ${to}`
    : `Translation hidden (${to})`;
  const label = engine ? `${baseLabel} · ${engine}` : baseLabel;

  return (
    <span ref={wrapRef} className="bubble__tr" onDoubleClick={(e) => e.stopPropagation()}>
      <button
        type="button"
        className={`bubble__tr-btn${shown ? ' is-on' : ''}`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={label}
        title={label}
        onClick={(e) => {
          e.stopPropagation();
          if (!open && wrapRef.current) {
            setAlignLeft(wrapRef.current.getBoundingClientRect().right < 200);
          }
          setOpen((v) => !v);
        }}
      >
        <Icon name="translate" size={12} />
      </button>
      {open && (
        <span className={`bubble__tr-menu${alignLeft ? ' is-left' : ''}`} role="menu" onClick={(e) => e.stopPropagation()}>
          <span className="bubble__tr-info">
            <span>{from ? `From ${from} → ${to}` : `In ${to}`}</span>
            {engine && <span className="bubble__tr-engine">Translated by {engine}</span>}
          </span>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setOpen(false);
              onToggle();
            }}
          >
            {shown ? 'Show original' : `Show in ${to}`}
          </button>
          {shown && onSavePage && (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setOpen(false);
                onSavePage();
              }}
            >
              Save as a page
            </button>
          )}
          {shown && onTranslateSpace && (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setOpen(false);
                onTranslateSpace();
              }}
            >
              Translate space
            </button>
          )}
        </span>
      )}
    </span>
  );
}

/** What every bubble does: its text, folded when long; opening it; its menu; and picking it. */
/** Runs of text put back with their translations; code stays as it was. `pieces[0]` is the title's. */
function translatedParts(parts: PreviewPart[], pieces: string[]): PreviewPart[] {
  let next = 1;
  return parts.map((p) => (p.kind === 'text' ? { kind: 'text', lines: (pieces[next++] ?? p.lines.join('\n')).split('\n') } : p));
}

/**
 * What every bubble does: its text, folded when long; opening it; its menu; picking it; and translating what it
 * shows (`title` and the side it's on), into the bubble, with Show original to go back.
 */
/** Shared translation resolution for text bubbles and media captions, integrating `card.sentTranslation`. */
function resolveBubbleTranslation({
  sentTranslation,
  pieces,
  sourceKey,
  translation,
  autoOn,
  targetTo,
  mode,
  skipLangs,
  mine,
  allowSent = true,
}: {
  sentTranslation: NoteCard['sentTranslation'];
  pieces: readonly string[];
  sourceKey: string;
  translation: Translation | 'working' | undefined;
  autoOn: boolean;
  targetTo: string | undefined;
  mode: 'bilingual' | 'replace' | undefined;
  skipLangs: readonly string[];
  mine: boolean;
  allowSent?: boolean;
}) {
  const sentTr =
    allowSent &&
    sentTranslation &&
    sentTranslation.source === sourceKey &&
    sentTranslation.pieces.length === pieces.length &&
    sentTranslation.pieces.some((p, i) => p.trim() !== pieces[i].trim())
      ? sentTranslation
      : null;
  const sentMatchesTo = !!(autoOn && sentTr && targetTo && sameLanguageCode(sentTr.to, targetTo));
  const sentMatchesFrom = !!(autoOn && sentTr && targetTo && sentTr.from !== 'und' && sameLanguageCode(sentTr.from, targetTo));
  // Only honor an explicit user toggle (`!auto`) on `sentTr` so mode switches (Bilingual <-> Translated) stay clean.
  const sentManualToggle =
    sentTr && translation && translation !== 'working' && !translation.auto && translation.source === sourceKey && sameLanguageCode(translation.to, sentTr.to)
      ? translation
      : null;
  const storeMatched =
    translation &&
    translation !== 'working' &&
    translation.source === sourceKey &&
    (!targetTo || sameLanguageCode(translation.to, targetTo))
      ? translation
      : null;
  const sentVia = sentTr?.via ? { via: sentTr.via } : {};
  const sentFallback: Translation | null =
    sentTr && !storeMatched
      ? sentMatchesTo
        ? { source: sentTr.source, pieces: sentTr.pieces, from: sentTr.from, to: sentTr.to, shown: sentManualToggle ? sentManualToggle.shown : true, saved: false, auto: true, ...sentVia }
        : sentMatchesFrom && mine
          ? { source: sentTr.source, pieces: sentTr.pieces, from: sentTr.from, to: sentTr.to, shown: sentManualToggle ? sentManualToggle.shown : mode === 'bilingual', saved: false, auto: false, ...sentVia }
          : !autoOn
            ? { source: sentTr.source, pieces: sentTr.pieces, from: sentTr.from, to: sentTr.to, shown: sentManualToggle ? sentManualToggle.shown : true, saved: false, auto: false, ...sentVia }
            : null
      : null;
  const matched = storeMatched ?? sentFallback;
  const usingSentTr = !!sentTr && (!!sentFallback || (!!storeMatched && sameLanguageCode(storeMatched.to, sentTr.to)));
  const skippedByPref = autoOn && !!matched?.auto && !sentMatchesTo && matchesSkipLang(matched.from, skipLangs);
  const kept = matched && !skippedByPref && (autoOn || !matched.auto || usingSentTr) ? matched : null;
  const done = kept?.shown ? kept : null;
  const bilingual =
    !!done &&
    ((autoOn && (mode === 'bilingual' || (sentMatchesFrom && mine))) ||
      (!autoOn && usingSentTr));
  const skipAutoRequest = !!matched || sentMatchesTo || sentMatchesFrom;
  return { sentTr, matched, kept, done, bilingual, skippedByPref, skipAutoRequest };
}

/** With `titleFromText`, the first line of its text is shown as its name (`title`), so it's left out of the text. */
function useBubble(card: NoteCard | TodoCard, title: string, titleFromText = false, skipAutoTranslate = false, mine = false) {
  const sched = useContext(ScheduledBubbleContext);
  const { keyring, repo, latest } = useServices();
  const may = usePermissions();
  const { said } = useUndo();
  const toast = useToast();
  const pager = usePager(card);
  const doc = pager.at ? pager.pages[pager.at - 1] : card.content;
  const titleOf = (id: string, label: string) => linkTitle(latest().index, id, label);
  // The document's previews are worked out again only when it changes or a card it links to is renamed, not on
  // every redraw: what its links show is the one thing the index changes, and the bubble is drawn again for it.
  // Keep `masked` (and therefore `pieces` / `sourceKey`) aligned with raw `doc` so server translation caches match.
  const linked = useMemo(() => linkedCardIds(doc), [doc]);
  const linkTitles = useCardsSelect((v) => linked.map((id) => linkTitle(v.index, id, '')).join('\u0000'));
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const masked = useMemo(() => previewParts(doc, titleOf, { hidden: 'mask' }), [doc, linkTitles]);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const marked = useMemo(() => previewParts(doc, titleOf, { markCode: true, hidden: 'mark' }), [doc, linkTitles]);
  // What a translation covers: hidden words go as •••, and code isn't sent.
  // Only the first page's text gives the name.
  const named = (parts: PreviewPart[]) => (titleFromText && !pager.at ? withoutLeadLine(parts) : parts);
  const plain = named(masked);
  const pieces = [title, ...plain.flatMap((p) => (p.kind === 'text' ? [p.lines.join('\n')] : []))];
  const sourceKey = pieces.join('\n');
  // The server may translate it, and this device keep the translation, only where the space allows Cloud translation.
  const vaultCloudTranslate = useCardsSelect((v) => vaultAllowsCloudTranslate(v.vaults.find((x) => x.id === card.vaultId)));
  const server = !keyring.isEncrypted(card.vaultId) && vaultCloudTranslate;
  const spaceTranslate = useSpaceTranslateContext();
  const autoOn = !sched && !skipAutoTranslate && !card.service && !!spaceTranslate?.enabled && (spaceTranslate.vaultId === card.vaultId || server);
  const targetTo = autoOn ? spaceTranslate!.to : undefined;
  const requestAutoTranslate = spaceTranslate?.requestAutoTranslate;
  const bubbleRef = useRef<HTMLDivElement | null>(null);
  const piecesRef = useRef(pieces);
  piecesRef.current = pieces;

  const translation = useTranslation(card.id);
  const { sentTr, matched, kept, done, bilingual, skippedByPref, skipAutoRequest } = resolveBubbleTranslation({
    sentTranslation: card.sentTranslation,
    pieces,
    sourceKey,
    translation,
    autoOn,
    targetTo,
    mode: spaceTranslate?.mode,
    skipLangs: spaceTranslate?.skipLangs ?? [],
    mine,
    allowSent: !pager.at,
  });

  // Priority-ordered viewport & unread auto-translation when whole-space translation is turned on.
  // Keeps observing until translated so items evicted during fast scroll re-enqueue if scrolled back into view.
  const isUnread = !!spaceTranslate?.isUnread(card.id);
  const openedAt = spaceTranslate?.openedAt ?? 0;
  useEffect(() => {
    if (!autoOn || !requestAutoTranslate || skipAutoRequest || !hasTranslatableText(piecesRef.current)) return;
    const el = bubbleRef.current;
    const trigger = () => requestAutoTranslate(card.id, piecesRef.current, { createdAt: card.createdAt, el });
    if (isUnread || (openedAt > 0 && card.createdAt >= openedAt - 5_000)) trigger();
    if (!el || typeof IntersectionObserver === 'undefined') {
      trigger();
      return;
    }
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) trigger();
      },
      { rootMargin: '500px 0px' },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [autoOn, requestAutoTranslate, skipAutoRequest, card.id, card.createdAt, isUnread, openedAt, sourceKey, targetTo]);
  const replaceDone = done && !bilingual ? done : null;
  const isCarded = useIsCardedAddress(card);
  const displayParts = useMemo(() => {
    const base = replaceDone ? translatedParts(plain, replaceDone.pieces) : named(marked);
    if (!card.feed) return base;
    const out: PreviewPart[] = [];
    for (const part of base) {
      if (part.kind !== 'text') {
        out.push(part);
        continue;
      }
      const cleaned = part.lines
        .map((line) => stripImageUrlsFromExcerpt(line, card.feed?.images))
        .filter((line) => line.length > 0 && !isCarded(line));
      if (cleaned.length) out.push({ ...part, lines: cleaned });
    }
    return out;
  }, [replaceDone, plain, marked, card.feed, titleFromText, pager.at, isCarded]);
  const text = useFold(card.id, displayParts, !!card.feed);
  const open = useOpen(card);
  const withGoogle = () => openOutside(googleTranslateUrl(pieces.filter((p) => p.trim()).join('\n\n'), targetTo));
  const toggleShown = (nextShown: boolean, manual = false) => {
    if (translation && translation !== 'working' && translation.source === sourceKey && (!kept || sameLanguageCode(translation.to, kept.to))) {
      showTranslation(card.id, nextShown, manual);
    } else if (sentTr) {
      seedLocalTranslation(card.id, {
        source: sentTr.source,
        pieces: sentTr.pieces,
        from: sentTr.from,
        to: sentTr.to,
        keep: false,
        auto: false,
        shown: nextShown,
        via: sentTr.via,
      });
    }
  };
  const translate = async () => {
    if (kept) return toggleShown(!kept.shown, !autoOn);
    if (matched && (skippedByPref || (!autoOn && sameLanguageCode(matched.to, deviceLanguage())))) {
      return toggleShown(true, true);
    }
    if (!translatesOnDevice() && !server) return withGoogle();
    const result = await translateEntry(card.id, pieces, { server, keep: server, to: targetTo, vaultId: card.vaultId });
    if (result.kind === 'same') toast(`It's in ${languageName(result.language)} already`);
    else if (result.kind === 'limit') toast("That's all the translating for today. More tomorrow.", { action: { label: 'Translate with Google', run: withGoogle } });
    else if (result.kind !== 'done')
      toast(server ? "It couldn't be translated just now." : "This browser couldn't translate it on the device.", { action: { label: 'Translate with Google', run: withGoogle } });
  };
  // The first page's translation can go on a new page of its own after the others.
  const toPage = !!done && !pager.at && may(card).edit && !pagesHaveTranslation(pager.pages, done.pieces);
  const saveAsPage = (translatedPieces: string[]) => {
    const action = repo.action();
    void repo.update(card.id, withNewPage(card, translationPage(translatedPieces)));
    said(`Saved as page ${pager.count + 1}`, action);
  };
  const activeTr = done ?? kept;
  const translatedFrom = done && done.from && done.from !== 'und' ? languageName(done.from) : undefined;
  const markFrom = activeTr && activeTr.from && activeTr.from !== 'und' ? languageName(activeTr.from) : undefined;
  const translatedBy = translationEngineLabel(activeTr?.via);
  const chat = useContext(StreamChatContext);
  const menu = useEntryMenu(card, {
    open,
    reply: chat?.reply ? (quote?: string) => chat.reply!(card, quote) : undefined,
    translate: () => void translate(),
    translated: !!done,
    translatedFrom,
    translatedBy,
    keptIn: kept && !done ? languageName(kept.to) : undefined,
    translatesHere: server || translatesOnDevice(),
    saveTranslationAsPage: toPage && done ? () => saveAsPage(done.pieces) : undefined,
    translateSpace: !autoOn && done && spaceTranslate ? () => spaceTranslate.enable(done.to) : undefined,
    spaceTranslateOn: autoOn,
  });
  // Keep bubbles clean (Turrit-style): show a tiny translate icon beside the timestamp; click it (or right-click) for options.
  const translateBadge =
    translation === 'working' ? (
      <TranslateMark working />
    ) : activeTr ? (
      <TranslateMark
        shown={!!done}
        from={markFrom}
        to={languageName(activeTr.to)}
        via={activeTr.via}
        onToggle={() => toggleShown(!done, !autoOn)}
        onSavePage={toPage && done ? () => saveAsPage(done.pieces) : undefined}
        onTranslateSpace={!autoOn && done && spaceTranslate ? () => spaceTranslate.enable(done.to) : undefined}
      />
    ) : null;
  const bilingualTitle = bilingual ? (done!.pieces[0]?.trim() ?? '') : '';
  const bilingualBodyLines = bilingual ? done!.pieces.slice(1).filter((p) => p.trim()) : [];
  const bilingualView =
    bilingual && (bilingualTitle || bilingualBodyLines.length > 0) ? (
      <div className="bubble__bilingual" aria-label={translatedFrom ? `Translated from ${translatedFrom}` : `Translated to ${languageName(done!.to)}`}>
        {bilingualTitle && (
          <strong className="bubble__bilingual-title">
            <LinkedText text={bilingualTitle} />
          </strong>
        )}
        {bilingualBodyLines.map((chunk, i) => (
          <p key={i} className="bubble__bilingual-text">
            <LinkedText text={chunk} />
          </p>
        ))}
      </div>
    ) : null;
  const selectable = useSelectable(card.id, open, sched ? sched.onContextMenu : menu.onContextMenu, {
    singleClickOpen: !!card.feed && !sched,
  });
  // ← and → on the focused bubble step through its pages.
  const onKeyDown = (e: ReactKeyboardEvent) => {
    const way = e.key === 'ArrowLeft' ? -1 : e.key === 'ArrowRight' ? 1 : 0;
    if (way && e.target === e.currentTarget && pager.count > 1 && !e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey) {
      e.preventDefault();
      pager.step(way);
      return;
    }
    selectable.handlers.onKeyDown(e);
  };
  return {
    bubbleRef,
    text,
    pager,
    menu,
    title: replaceDone ? replaceDone.pieces[0] : title,
    translateBadge,
    bilingualView,
    selected: selectable.selected,
    handlers: { ...selectable.handlers, onKeyDown },
  };
}

function NoteBubble({ note, at, mine, grouped }: { note: NoteCard; at: number; mine?: boolean; grouped?: boolean }) {
  const sched = useContext(ScheduledBubbleContext);
  // One to three emoji alone are drawn large with no bubble, as in Telegram.
  const big = useMemo(() => bigEmojiOf(note), [note]);
  const isFeed = !!note.feed;
  const isFeedRead = useIsFeedCardRead(note.id, isFeed);
  const quickFilter = useFeedQuickFilter();
  const dcardCardTopics =
    isFeed && note.feed?.platform === 'dcard' && Array.isArray(note.feed.dcardTopics) && quickFilter?.onPickTopic
      ? note.feed.dcardTopics.slice(0, 3)
      : [];
  const { bubbleRef, text, pager, menu, title, translateBadge, bilingualView, selected, handlers } = useBubble(note, note.title.trim(), false, !!big, !!mine);
  if (big)
    return (
      <div className={`bubble bubble--emoji bubble--emoji-${big.count}${mine ? ' bubble--mine' : ''}${sched ? ' bubble--scheduled' : ''}${selected ? ' is-selected' : ''}`} role="article" aria-current={selected || undefined} {...handlers}>
        <BubbleTop card={note} mine={mine} grouped={grouped} />
        <p className="bubble__emoji">{big.text}</p>
        <BubbleMeta card={note} at={at} fold={NO_FOLD} pager={ONE_PAGE} />
        <BubbleCopy card={note} />
        {!sched && menu.view}
      </div>
    );
  const displayTitle = isFeed && title ? parseFeedTitle(note.feed, title).displayTitle : title;
  return (
    <div ref={bubbleRef} className={`bubble${isFeed ? ' bubble--feed' : ''}${isFeedRead ? ' is-read' : ''}${mine ? ' bubble--mine' : ''}${sched ? ' bubble--scheduled' : ''}${colorClass(note)}${pagerClass(pager)}${selected ? ' is-selected' : ''}`} role="article" aria-current={selected || undefined} {...handlers}>
      <BubbleTop card={note} mine={mine} grouped={grouped} />
      {!isFeed && <AttachedPhotos card={note} />}
      {displayTitle && (
        <strong className="bubble__title">
          <LinkedText text={displayTitle} />
        </strong>
      )}
      {text.view}
      {bilingualView}
      {isFeed && <AttachedPhotos card={note} />}
      <FeedMedia card={note} />
      {dcardCardTopics.length > 0 && (
        <div className="bubble__dcard-topics" aria-label="Post tags">
          {dcardCardTopics.map((topic) => (
            <button
              key={topic}
              type="button"
              className={`newsroom-label-pill${isFeedQuickTopicActive(quickFilter?.activeTopic, topic) ? ' is-active' : ''}`}
              title={`Filter feed by #${topic}`}
              onPointerDown={(e) => e.stopPropagation()}
              onDoubleClick={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                quickFilter?.onPickTopic?.(topic);
              }}
            >
              #{topic}
            </button>
          ))}
        </div>
      )}
      <AttachedFiles card={note} />
      <BubbleMeta card={note} at={at} fold={text.fold} pager={pager} translateBadge={translateBadge} />
      <PageEdges pager={pager} />
      <BubbleCopy card={note} />
      {!sched && menu.view}
    </div>
  );
}

/**
 * A line about the chat rather than a message in it ("Ann added Sam", "You pinned a message"), small in the middle of
 * the stream as Telegram shows one, with its time on hover. It picks and has a menu as any entry does, but doesn't
 * open, and its menu only copies, archives or removes it (`permissions`): what happened isn't edited or replied to.
 */
function ServiceLine({ note, at }: { note: NoteCard; at: number }) {
  const menu = useEntryMenu(note, {});
  const { selected, handlers } = useSelectable(note.id, NO_OPEN, menu.onContextMenu);
  const chat = useContext(StreamChatContext);
  const pinned = note.service === 'pinned' && note.replyTo ? note.replyTo : null;
  const { accountId } = useServices();
  const target = useCardsSelect((v) => (pinned ? v.index.byId.get(pinned.id) : undefined));
  const quote = target && target.type !== 'tag' && !target.deleted ? displayTitle(target) : pinned?.preview;
  const words = pinned ? eventLine({ id: note.id, at, actor: { id: note.author?.id ?? null, name: note.author?.name ?? 'Someone' }, kind: 'pinned' }, accountId, quote) : displayTitle(note);
  return (
    <div className={`bubble bubble--service${selected ? ' is-selected' : ''}`} role="article" aria-current={selected || undefined} title={new Date(at).toLocaleString()} {...handlers}>
      <LineBody kind={note.service} at={at}>
        {pinned && chat ? (
          <button
            type="button"
            className="bubble__service-jump"
            title="Go to the pinned message"
            onClick={(e) => {
              e.stopPropagation();
              chat.jump(pinned.id);
            }}
          >
            {words}
          </button>
        ) : (
          words
        )}
      </LineBody>
      {menu.view}
    </div>
  );
}

/** A line of what happened in a shared space ("Sam joined"), made from the space's record: no entry, so no menu. */
function EventLine({ note, at }: { note: NoteCard; at: number }) {
  return (
    <div className="bubble bubble--service" role="note" title={new Date(at).toLocaleString()}>
      <LineBody kind={note.service} at={at}>
        {note.title}
      </LineBody>
    </div>
  );
}

const LINE_ICONS: Record<ServiceKind, IconName> = {
  pinned: 'pin',
  created: 'comment',
  added: 'personAdd',
  joined: 'personAdd',
  left: 'personRemove',
  removed: 'personRemove',
  renamed: 'edit',
};

/**
 * A line's look, unlike a day's badge over it: an icon for what happened, plain words with no pill, and the time, so
 * the two never read as one another.
 */
function LineBody({ kind, at, children }: { kind: NoteCard['service']; at: number; children: ReactNode }) {
  return (
    <>
      <Icon name={typeof kind === 'string' ? LINE_ICONS[kind] : 'info'} size={14} />
      <span className="bubble__service-words">{children}</span>
      <time className="bubble__service-time" dateTime={new Date(at).toISOString()}>
        {formatClock(at)}
      </time>
    </>
  );
}

const NO_OPEN = () => undefined;
const NO_FOLD: Fold = { long: false, folded: false, toggle: () => undefined };
const ONE_PAGE: Pager = { pages: [], count: 1, at: 0, went: '', steps: 0, step: () => undefined };

/**
 * A photo or video from Telegram still to come (since 2026-12-10): drawn as it will be, at its own shape, with
 * Telegram's tiny blurred picture of it and a spinner, so nothing moves when it comes; its caption and time as they
 * will be. Opens its entry, as there's nothing yet to view.
 */
function ComingBubble({ card, at, mine, grouped, coming, caption }: { card: NoteCard; at: number; mine?: boolean; grouped?: boolean; coming: TelegramComing; caption: string }) {
  const trashed = useInTrash();
  const selection = useSelection();
  const openSheet = useOpen(card);
  const chat = useContext(StreamChatContext);
  const captionTr = useCaptionTranslate(card, caption, !!mine);
  const menu = useEntryMenu(card, {
    open: openSheet,
    reply: chat?.reply ? (quote?: string) => chat.reply!(card, quote) : undefined,
    ...captionTr.menuExtras,
  });
  const selected = selection?.has(card.id) ?? false;
  const video = coming.kind === 'video';
  // As it will show (`aloneStyles`), so nothing moves when it comes.
  const alone = aloneStyles(coming.width && coming.height ? coming.width / coming.height : video ? 16 / 9 : 1, coming.look);
  const what = video ? 'Video' : 'Photo';
  return (
    <div
      className={`bubble bubble--media bubble--media-visual${coming.look ? ` bubble--${coming.look}` : ''}${mine ? ' bubble--mine' : ''}${colorClass(card)}${selected ? ' is-selected' : ''}`}
      style={alone.bubble}
      role="article"
      tabIndex={0}
      aria-current={selected || undefined}
      onContextMenu={menu.onContextMenu}
    >
      <div className="media-bubble__top">
        <BubbleTop card={card} mine={mine} grouped={grouped} />
      </div>
      <button
        type="button"
        className={`media-bubble__frame media-bubble__frame--coming${video ? ' media-bubble__frame--video' : ''}${alone.frame ? ' media-bubble__frame--shaped' : ''}`}
        style={alone.frame}
        aria-label={`${what} coming from Telegram${caption ? `: ${caption}` : ''}`}
        aria-busy="true"
        onClick={(e) => {
          if (trashed || selection?.selecting || e.metaKey || e.ctrlKey || e.shiftKey) selection?.toggle(card.id, e.shiftKey);
          else openSheet();
        }}
      >
        <span className="media-bubble__coming">
          {coming.thumb && <img className="media-bubble__blur" src={coming.thumb} alt="" draggable={false} />}
          <span className="media-bubble__spinner" />
        </span>
      </button>
      <div className="media-bubble__foot">
        {captionTr.renderCaption()}
        <BubbleMeta card={card} at={at} fold={NO_FOLD} pager={ONE_PAGE} translateBadge={captionTr.translateBadge} />
      </div>
      {menu.view}
    </div>
  );
}

/** A photo alone, filling its frame, which has its shape (`aloneShape`). */
function MediaPhoto({ id }: { id: string }) {
  const { url } = usePhotoUrl(id, 1200);
  return url ? (
    <img src={url} alt="" loading="lazy" draggable={false} />
  ) : (
    <span className="media-bubble__empty">
      <Icon name="image" size={24} />
    </span>
  );
}

/**
 * A photo or video alone, whole at its own shape (`aloneShape`): its bubble as wide as that makes it, its frame of
 * that shape. A round video and a sticker keep their own.
 */
function aloneStyles(ratio: number | undefined, look: string | undefined): { bubble?: CSSProperties; frame?: CSSProperties } {
  if (look === 'round' || look === 'sticker') return {};
  const shape = aloneShape(ratio);
  return { bubble: { '--media-w': `${shape.width}px` } as CSSProperties, frame: shape.ratio ? { aspectRatio: String(shape.ratio) } : undefined };
}

/**
 * A pure photo, video, voice or file entry in the stream (since 2026-12-06): rendered as a frameless media bubble
 * (like Telegram or WhatsApp) with optional caption below, opening its viewer directly on tap while right-click opens
 * its entry menu (edit caption & tags, share, move, trash).
 */
/**
 * Translates captions on photo, video, voice, file, and collage bubbles using the same whole-space batch queue
 * and D1 storage shape (`['', caption]`) as note bubbles.
 */
function useCaptionTranslate(card: NoteCard | undefined, caption: string, mine = false) {
  const sched = useContext(ScheduledBubbleContext);
  const { keyring } = useServices();
  const toast = useToast();
  const spaceTranslate = useSpaceTranslateContext();
  const vaultCloudTranslate = useCardsSelect((v) => (card ? vaultAllowsCloudTranslate(v.vaults.find((x) => x.id === card.vaultId)) : false));
  const server = card ? !keyring.isEncrypted(card.vaultId) && vaultCloudTranslate : false;
  const hasCaption = !!card && !!caption.trim() && hasTranslatableText([caption]);
  const autoOn = !sched && hasCaption && !!spaceTranslate?.enabled && (spaceTranslate.vaultId === card!.vaultId || server);
  const targetTo = autoOn ? spaceTranslate!.to : undefined;
  const requestAutoTranslate = spaceTranslate?.requestAutoTranslate;
  const pieces = useMemo(() => ['', caption], [caption]);
  const sourceKey = `\n${caption}`;
  const ref = useRef<HTMLParagraphElement | null>(null);
  const piecesRef = useRef(pieces);
  piecesRef.current = pieces;

  const translation = useTranslation(card?.id ?? '');
  const { sentTr, matched, kept, done, bilingual: rawBilingual, skippedByPref, skipAutoRequest } = resolveBubbleTranslation({
    sentTranslation: hasCaption ? card?.sentTranslation : undefined,
    pieces,
    sourceKey,
    translation: hasCaption ? translation : undefined,
    autoOn,
    targetTo,
    mode: spaceTranslate?.mode,
    skipLangs: spaceTranslate?.skipLangs ?? [],
    mine,
    allowSent: hasCaption,
  });

  const isUnread = !!card && !!spaceTranslate?.isUnread(card.id);
  const openedAt = spaceTranslate?.openedAt ?? 0;
  useEffect(() => {
    if (!autoOn || !card || !requestAutoTranslate || skipAutoRequest) return;
    const el = ref.current;
    const trigger = () => requestAutoTranslate(card.id, piecesRef.current, { createdAt: card.createdAt, el });
    if (isUnread || (openedAt > 0 && card.createdAt >= openedAt - 5_000)) trigger();
    if (!el || typeof IntersectionObserver === 'undefined') {
      trigger();
      return;
    }
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) trigger();
      },
      { rootMargin: '500px 0px' },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [autoOn, card?.id, card?.createdAt, requestAutoTranslate, skipAutoRequest, isUnread, openedAt, sourceKey, targetTo]);
  const translatedText = done ? done.pieces.slice(1).filter((p) => p.trim()).join('\n') : '';
  const bilingual = rawBilingual && !!translatedText;
  const replaceText = done && !bilingual && translatedText ? translatedText : null;
  const activeTr = done ?? kept;
  const translatedFrom = done && done.from && done.from !== 'und' ? languageName(done.from) : undefined;
  const markFrom = activeTr && activeTr.from && activeTr.from !== 'und' ? languageName(activeTr.from) : undefined;
  const translatedBy = translationEngineLabel(activeTr?.via);

  const withGoogle = () => openOutside(googleTranslateUrl(caption, targetTo));
  const toggleShown = (nextShown: boolean, manual = false) => {
    if (!card) return;
    if (translation && translation !== 'working' && translation.source === sourceKey && (!kept || sameLanguageCode(translation.to, kept.to))) {
      showTranslation(card.id, nextShown, manual);
    } else if (sentTr) {
      seedLocalTranslation(card.id, {
        source: sentTr.source,
        pieces: sentTr.pieces,
        from: sentTr.from,
        to: sentTr.to,
        keep: false,
        auto: false,
        shown: nextShown,
        via: sentTr.via,
      });
    }
  };
  const translate = async () => {
    if (!card || !hasCaption) return;
    if (kept) return toggleShown(!kept.shown, !autoOn);
    if (matched && (skippedByPref || (!autoOn && sameLanguageCode(matched.to, deviceLanguage())))) {
      return toggleShown(true, true);
    }
    if (!translatesOnDevice() && !server) return withGoogle();
    const result = await translateEntry(card.id, pieces, { server, keep: server, to: targetTo, vaultId: card.vaultId });
    if (result.kind === 'same') toast(`It's in ${languageName(result.language)} already`);
    else if (result.kind === 'limit') toast("That's all the translating for today. More tomorrow.", { action: { label: 'Translate with Google', run: withGoogle } });
    else if (result.kind !== 'done')
      toast(server ? "It couldn't be translated just now." : "This browser couldn't translate it on the device.", { action: { label: 'Translate with Google', run: withGoogle } });
  };

  const translateBadge =
    translation === 'working' ? (
      <TranslateMark working />
    ) : hasCaption && activeTr ? (
      <TranslateMark
        shown={!!done}
        from={markFrom}
        to={languageName(activeTr.to)}
        via={activeTr.via}
        onToggle={() => toggleShown(!done, !autoOn)}
        onTranslateSpace={!autoOn && done && spaceTranslate ? () => spaceTranslate.enable(done.to) : undefined}
      />
    ) : null;

  const renderCaption = (extra?: ReactNode, onDoubleClick?: () => void) =>
    caption ? (
      <div className="media-bubble__caption-wrap">
        <p ref={ref} className="media-bubble__caption" onDoubleClick={onDoubleClick}>
          <LinkedText text={replaceText ?? caption} />
          {extra}
        </p>
        {bilingual && (
          <div className="bubble__bilingual" aria-label={translatedFrom ? `Translated from ${translatedFrom}` : `Translated to ${languageName(done!.to)}`}>
            <p className="bubble__bilingual-text">
              <LinkedText text={translatedText} />
            </p>
          </div>
        )}
      </div>
    ) : null;

  const menuExtras = hasCaption
    ? {
        translate: () => void translate(),
        translated: !!done,
        translatedFrom,
        translatedBy,
        keptIn: kept && !done ? languageName(kept.to) : undefined,
        translatesHere: server || translatesOnDevice(),
        translateSpace: !autoOn && done && spaceTranslate ? () => spaceTranslate.enable(done.to) : undefined,
        spaceTranslateOn: autoOn,
      }
    : {};

  return { renderCaption, translateBadge, menuExtras };
}

function MediaBubble({ card, at, mine, grouped }: { card: NoteCard; at: number; mine?: boolean; grouped?: boolean }) {
  const sched = useContext(ScheduledBubbleContext);
  const { repo } = useServices();
  const may = usePermissions();
  const { said } = useUndo();
  const trashed = useInTrash();
  const selection = useSelection();
  const openSheet = useOpen(card);
  const chat = useContext(StreamChatContext);
  const payload = useMemo(() => pureMediaPayload(card), [card]);
  const caption = useMemo(() => mediaCaption(card), [card]);
  const captionTr = useCaptionTranslate(card, caption, !!mine);
  const [viewing, setViewing] = useState(false);
  const [hover, setHover] = useState(false);

  const menu = useEntryMenu(card, {
    open: openSheet,
    reply: chat?.reply ? (quote?: string) => chat.reply!(card, quote) : undefined,
    ...captionTr.menuExtras,
  });
  const selected = selection?.has(card.id) ?? false;

  if (!payload) return <NoteBubble note={card} at={at} mine={mine} grouped={grouped} />;

  const trashPhoto = () => {
    const action = repo.action();
    void repo.setDeleted(card.id, true);
    setViewing(false);
    said('Moved to Trash', action);
  };

  if (payload.kind === 'photo' || payload.kind === 'video') {
    const item = payload.media;
    const isVid = payload.kind === 'video';
    // A sticker stands on its own without a bubble; a round video message is a circle; both, and a GIF, play on
    // their own while on screen, silent and looped, as in Telegram.
    const look = item.look;
    const alone = aloneStyles(item.ratio, look);
    const onActivate = (e: { metaKey: boolean; ctrlKey: boolean; shiftKey: boolean }) => {
      if (trashed || selection?.selecting || e.metaKey || e.ctrlKey || e.shiftKey) {
        selection?.toggle(card.id, e.shiftKey);
        return;
      }
      setViewing(true);
    };
    return (
      <div
        className={`bubble bubble--media bubble--media-visual${look ? ` bubble--${look}` : ''}${mine ? ' bubble--mine' : ''}${sched ? ' bubble--scheduled' : ''}${colorClass(card)}${selected ? ' is-selected' : ''}`}
        style={alone.bubble}
        role="article"
        tabIndex={0}
        aria-current={selected || undefined}
        onContextMenu={sched ? sched.onContextMenu : menu.onContextMenu}
        onKeyDown={(e) => {
          if (e.target !== e.currentTarget) return;
          if (e.key === 'Enter') {
            e.preventDefault();
            if (trashed) selection?.toggle(card.id);
            else setViewing(true);
          } else if (e.key === ' ') {
            e.preventDefault();
            selection?.toggle(card.id);
          }
        }}
      >
        <div className="media-bubble__top">
          <BubbleTop card={card} mine={mine} grouped={grouped} />
        </div>
        <button
          type="button"
          className={`media-bubble__frame${isVid ? ' media-bubble__frame--video' : ''}${alone.frame ? ' media-bubble__frame--shaped' : ''}`}
          style={alone.frame}
          aria-label={caption || (isVid ? `Play ${payload.file.name}` : 'Open photo')}
          onClick={onActivate}
          onPointerEnter={(e) => e.pointerType === 'mouse' && !isVid && liveMotion(item.facts) && setHover(true)}
          onPointerLeave={() => setHover(false)}
        >
          {isVid ? <VideoStill file={payload.file} lazy /> : <MediaPhoto id={displayPhotoId(item.id, item.facts)} />}
          {isVid && look && <InlineLoop file={payload.file} />}
          {!isVid && isStickerAnimation(item.facts?.motion) && <AnimatedSticker file={item.facts!.motion!} />}
          {!isVid && liveMotion(item.facts) && <HoverPlay file={liveMotion(item.facts)!} on={hover} />}
          {!isVid && liveMotion(item.facts) && <LiveBadge />}
          {isVid && look === 'gif' && (
            <span className="video-mark" aria-hidden="true">
              GIF
            </span>
          )}
          {isVid && (!look || look === 'round') && <VideoMark duration={payload.file.duration} />}
        </button>
        <div className="media-bubble__foot">
          {captionTr.renderCaption()}
          <BubbleMeta card={card} at={at} fold={NO_FOLD} pager={ONE_PAGE} />
        </div>
        {!sched && menu.view}
        {viewing && (
          <PhotoViewer
            ids={[item.id]}
            videos={videosIn([item])}
            facts={factsIn([item])}
            start={0}
            onClose={() => setViewing(false)}
            cardFor={() => card}
            caption={() => (
              <button type="button" className="viewer__caption" aria-label={`Open entry: ${displayTitle(card)}`} onClick={() => (setViewing(false), openSheet())}>
                <span className="viewer__caption-title">{displayTitle(card)}</span>
                <Icon name="right" size={14} />
              </button>
            )}
            onReply={!sched && chat?.reply ? (c) => chat.reply!(c) : undefined}
            canTrash={() => !sched && !trashed && may(card).manage}
            onTrash={trashPhoto}
          />
        )}
      </div>
    );
  }

  if (payload.kind === 'audio') {
    return (
      <div
        className={`bubble bubble--media bubble--media-audio${mine ? ' bubble--mine' : ''}${sched ? ' bubble--scheduled' : ''}${colorClass(card)}${selected ? ' is-selected' : ''}`}
        role="article"
        tabIndex={0}
        aria-current={selected || undefined}
        onClick={(e) => {
          if (e.target instanceof Element && e.target.closest('button, a, input, [role="slider"]')) return;
          if (sched && !sched.locked) {
            sched.onEdit();
            return;
          }
          if (trashed || selection?.selecting || e.metaKey || e.ctrlKey || e.shiftKey) selection?.toggle(card.id, e.shiftKey);
        }}
        onContextMenu={sched ? sched.onContextMenu : menu.onContextMenu}
      >
        <BubbleTop card={card} mine={mine} grouped={grouped} />
        <VoiceMessage
          file={payload.file}
          vaultId={card.vaultId}
          onTranscript={sched ? undefined : (words) => void repo.update(card.id, { content: withTranscript(card.content, payload.file.id, words) })}
        />
        {captionTr.renderCaption()}
        <BubbleMeta card={card} at={at} fold={NO_FOLD} pager={ONE_PAGE} translateBadge={captionTr.translateBadge} />
        {/* Its transcript, as a note's text, copied with the button beside it (since 2026-12-09; before, a Copy under it). */}
        <BubbleCopy card={card} />
        {!sched && menu.view}
      </div>
    );
  }

  return (
    <div
      className={`bubble bubble--media bubble--media-file${mine ? ' bubble--mine' : ''}${sched ? ' bubble--scheduled' : ''}${colorClass(card)}${selected ? ' is-selected' : ''}`}
      role="article"
      tabIndex={0}
      aria-current={selected || undefined}
      onClick={(e) => {
        if (e.target instanceof Element && e.target.closest('button, a')) return;
        if (sched && !sched.locked) {
          sched.onEdit();
          return;
        }
        if (trashed || selection?.selecting || e.metaKey || e.ctrlKey || e.shiftKey) selection?.toggle(card.id, e.shiftKey);
      }}
      onContextMenu={sched ? sched.onContextMenu : menu.onContextMenu}
    >
      <BubbleTop card={card} mine={mine} grouped={grouped} />
      <FileChip file={payload.file} vaultId={card.vaultId} />
      {captionTr.renderCaption()}
      <BubbleMeta card={card} at={at} fold={NO_FOLD} pager={ONE_PAGE} translateBadge={captionTr.translateBadge} />
      {!sched && menu.view}
    </div>
  );
}

const MAX_COLLAGE = 6;

/**
 * Multiple pure photo/video entries sent together in one batch, rendered as a single Telegram/WhatsApp-style collage
 * bubble in the stream while every photo remains its own independent entry (trashable, editable and movable on its own).
 */
export const MediaBatchBubble = memo(function MediaBatchBubble({ items, mine, grouped }: { items: StreamItem[]; mine?: boolean; grouped?: boolean }) {
  const { repo } = useServices();
  const may = usePermissions();
  const { said } = useUndo();
  const trashed = useInTrash();
  const selection = useSelection();
  const lead = items[0].card as NoteCard;
  const navigate = useNavigate();
  const location = useLocation();
  const openLead = useOpen(lead);
  const chat = useContext(StreamChatContext);
  const [viewing, setViewing] = useState<number | null>(null);
  const [menuCard, setMenuCard] = useState<NoteCard>(lead);
  const [hoverId, setHoverId] = useState<string | null>(null);

  const entries = useMemo(
    () =>
      items.flatMap((it) => {
        const p = pureMediaPayload(it.card);
        return p && (p.kind === 'photo' || p.kind === 'video') ? [{ item: it, card: it.card as NoteCard, media: p.media, video: p.kind === 'video' ? p.file : undefined }] : [];
      }),
    [items],
  );
  const allMedia = useMemo(() => entries.map((e) => e.media), [entries]);
  const captions = useMemo(() => entries.map((e, i) => ({ i, card: e.card, text: mediaCaption(e.card) })).filter((c) => c.text), [entries]);
  const caption = captions[0]?.text ?? '';
  const captionCard = captions[0]?.card ?? lead;
  const captionTr = useCaptionTranslate(captionCard, caption, !!mine);
  const extraCaptions = captions.length > 1 ? captions.length - 1 : 0;
  const openMenuCard = useOpen(menuCard);
  const menu = useEntryMenu(menuCard, {
    open: openMenuCard,
    reply: chat?.reply ? (quote?: string) => chat.reply!(lead, quote) : undefined,
    ...(menuCard.id === captionCard.id ? captionTr.menuExtras : {}),
  });

  if (!entries.length) return null;

  const selected = selection ? entries.every((e) => selection.has(e.card.id)) : false;
  const toggleAll = (range = false) => {
    if (!selection) return;
    const ids = entries.map((e) => e.card.id);
    if (selected) {
      for (const id of ids) if (selection.has(id)) selection.toggle(id);
    } else {
      if (range && ids.length) selection.toggle(ids[0], true);
      selection.setMany(ids, true);
    }
  };

  const visible = entries.slice(0, MAX_COLLAGE);
  const extra = entries.length - MAX_COLLAGE;
  const albumWidth = albumLayout(visible.map((entry) => entry.media.ratio)).width;

  return (
    <div
      className={`bubble bubble--media bubble--media-visual bubble--media-batch${mine ? ' bubble--mine' : ''}${colorClass(lead)}${selected ? ' is-selected' : ''}`}
      style={{ '--media-w': `${albumWidth}px` } as CSSProperties}
      role="article"
      tabIndex={0}
      aria-current={selected || undefined}
      onContextMenu={(e) => {
        setMenuCard(lead);
        menu.onContextMenu(e);
      }}
      onKeyDown={(e) => {
        if (e.target !== e.currentTarget) return;
        if (e.key === 'Enter') {
          e.preventDefault();
          if (trashed) toggleAll();
          else setViewing(0);
        } else if (e.key === ' ') {
          e.preventDefault();
          toggleAll();
        }
      }}
    >
      <div className="media-bubble__top">
        <BubbleTop card={lead} mine={mine} grouped={grouped} />
      </div>
      <MediaAlbum
        className="media-album"
        ratios={visible.map((entry) => entry.media.ratio)}
        tile={(i, style) => {
          const entry = visible[i];
          return (
              <button
                key={entry.card.id}
                type="button"
                style={style}
                className={`media-collage__tile${entry.video ? ' is-video' : ''}${selection?.has(entry.card.id) ? ' is-selected' : ''}`}
                data-entry-id={entry.card.id}
                title={mediaCaption(entry.card) || undefined}
                aria-label={entry.video ? `Play video ${i + 1} of ${entries.length}` : `Open photo ${i + 1} of ${entries.length}`}
                onClick={(e) => {
                  if (trashed || selection?.selecting || e.metaKey || e.ctrlKey || e.shiftKey) {
                    selection?.toggle(entry.card.id, e.shiftKey);
                    return;
                  }
                  setViewing(i);
                }}
                onContextMenu={(e) => {
                  e.stopPropagation();
                  setMenuCard(entry.card);
                  menu.onContextMenu(e);
                }}
                onPointerEnter={(e) => e.pointerType === 'mouse' && !entry.video && liveMotion(entry.media.facts) && setHoverId(entry.card.id)}
                onPointerLeave={() => setHoverId((cur) => (cur === entry.card.id ? null : cur))}
              >
                {entry.video ? <VideoStill file={entry.video} lazy /> : <CollageThumb id={displayPhotoId(entry.media.id, entry.media.facts)} />}
                {!entry.video && liveMotion(entry.media.facts) && <HoverPlay file={liveMotion(entry.media.facts)!} on={hoverId === entry.card.id} />}
                {!entry.video && liveMotion(entry.media.facts) && !(i === MAX_COLLAGE - 1 && extra > 0) && <LiveBadge />}
                {entry.video && !(i === MAX_COLLAGE - 1 && extra > 0) && <VideoMark duration={entry.video.duration} />}
                {i === MAX_COLLAGE - 1 && extra > 0 && <span className="thumb__more">+{extra}</span>}
              </button>
          );
        }}
      />
      <div className="media-bubble__foot">
        {captionTr.renderCaption(
          extraCaptions > 0 ? (
            <button
              type="button"
              className="media-bubble__more-captions"
              onClick={(e) => {
                e.stopPropagation();
                setViewing(captions[1]?.i ?? 0);
              }}
            >
              +{extraCaptions} more {extraCaptions === 1 ? 'caption' : 'captions'}
            </button>
          ) : null,
          () => openLead(true),
        )}
        <BubbleMeta card={lead} at={items[items.length - 1].at} fold={NO_FOLD} pager={ONE_PAGE} translateBadge={captionTr.translateBadge} />
      </div>
      {menu.view}
      {viewing !== null && (
        <PhotoViewer
          ids={entries.map((e) => e.media.id)}
          videos={videosIn(allMedia)}
          facts={factsIn(allMedia)}
          start={viewing}
          onClose={() => setViewing(null)}
          cardFor={(idx) => entries[idx]?.card}
          caption={(idx) => {
            const target = entries[idx]?.card ?? lead;
            return (
              <button
                type="button"
                className="viewer__caption"
                aria-label={`Open entry: ${displayTitle(target)}`}
                onClick={() => (setViewing(null), void navigate(cardPath(target), { state: sheetState(location, target) }))}
              >
                <span className="viewer__caption-title">{displayTitle(target)}</span>
                <Icon name="right" size={14} />
              </button>
            );
          }}
          onReply={chat?.reply ? (c) => chat.reply!(c) : undefined}
          canTrash={(idx) => !trashed && !!entries[idx] && may(entries[idx].card).manage}
          onTrash={(idx) => {
            const target = entries[idx]?.card;
            if (!target) return;
            const action = repo.action();
            void repo.setDeleted(target.id, true);
            if (entries.length <= 1) setViewing(null);
            said('Moved to Trash', action);
          }}
        />
      )}
    </div>
  );
});

function CollageThumb({ id }: { id: string }) {
  const { url } = usePhotoUrl(id, 800);
  return url ? <img src={url} alt="" draggable={false} /> : <span className="thumb__empty"><Icon name="image" size={18} /></span>;
}

type Entry = NoteCard | TodoCard;

/** A stack's list is one column to drag its entries up and down in. */
const STACK_PARTS: DragParts = { column: '.stack__cards', card: '.stack__card', grip: '.stack__grip', cards: '.stack__cards', fit: ':scope > .bubble' };

/** How many of its entries a closed stack names. */
const PEEK = 3;

/**
 * A stack in the stream: its name and text, the first few of its entries, and a button that opens it to show them
 * all, in its order, under it. Its cards fan out behind it.
 */
function StackEntry({ stack, at, mine, grouped }: { stack: NoteCard; at: number; mine?: boolean; grouped?: boolean }) {
  // With no title of its own, it's called by the first line of its text, and "Stack" only when it has none.
  const own = stack.title.trim();
  const stackLinks = useMemo(() => (own ? [] : linkedCardIds(stack.content)), [own, stack.content]);
  // Re-render only when this stack's member card objects or linked titles change, never on unrelated card edits.
  const members = useCardsSelect(
    (v) => {
      // A stack in the Trash has let its entries go back to the stream; shown there, it lists what restoring it takes back in.
      const of = stack.deleted
        ? new Map((stack.stack ?? []).filter((id) => !stacksOf(v.index).has(id)).map((id) => [id, stack.id]))
        : stacksOf(v.index);
      return stackEntries(stack, v.index.byId, of);
    },
    (a, b) => a.length === b.length && a.every((m, i) => m === b[i]),
  );
  const staticLead = useMemo(
    () => (own || stackLinks.length ? '' : leadLine(previewParts(stack.content, undefined, { hidden: 'mask' }))),
    [own, stackLinks.length, stack.content],
  );
  const dynamicLead = useCardsSelect((v) =>
    own || !stackLinks.length ? '' : leadLine(previewParts(stack.content, (id, label) => linkTitle(v.index, id, label), { hidden: 'mask' })),
  );
  const lead = stackLinks.length ? dynamicLead : staticLead;
  const { bubbleRef, text, pager, menu, title, translateBadge, bilingualView, selected, handlers } = useBubble(stack, own || lead || 'Stack', !!lead, false, !!mine);
  const [expanded, setExpanded] = useState(() => openStacks.has(stack.id));
  const toggle = () => {
    if (expanded) openStacks.delete(stack.id);
    else openStacks.add(stack.id);
    setExpanded(!expanded);
  };
  const count = `${plural(members.length, 'card')}`;
  return (
    <>
      <div ref={bubbleRef} className={`bubble bubble--stack${mine ? ' bubble--mine' : ''}${colorClass(stack)}${pagerClass(pager)}${selected ? ' is-selected' : ''}`} role="article" aria-current={selected || undefined} {...handlers}>
        <BubbleTop card={stack} mine={mine} grouped={grouped} />
        <AttachedPhotos card={stack} />
        <span className="stack__head">
          <Icon name="stack" size={15} />
          <strong className="bubble__title">
            <LinkedText text={title} />
          </strong>
        </span>
        {text.view}
        {bilingualView}
        {!expanded && members.length > 0 && (
          <ul className="stack__peek">
            {members.slice(0, PEEK).map((m) => (
              <li key={m.id}>
                {m.type === 'todo' ? (m.status === 'done' ? '☑ ' : '☐ ') : ''}
                {displayTitle(m)}
              </li>
            ))}
            {members.length > PEEK && <li className="stack__more">and {members.length - PEEK} more</li>}
          </ul>
        )}
        <AttachedFiles card={stack} />
        <BubbleMeta
          card={stack}
          at={at}
          fold={text.fold}
          pager={pager}
          translateBadge={translateBadge}
          lead={
            <button
              type="button"
              className="bubble__fold"
              aria-expanded={expanded}
              aria-label={`${expanded ? 'Close' : 'Open'} stack (${count})`}
              title={expanded ? 'Close the stack' : 'Open the stack'}
              onClick={toggle}
            >
              <Icon name={expanded ? 'up' : 'down'} size={14} />
              {count}
            </button>
          }
        />
        <PageEdges pager={pager} />
        <BubbleCopy card={stack} />
        {menu.view}
      </div>
      {expanded && <StackCards stack={stack} members={members} />}
    </>
  );
}

/**
 * An open stack's entries, in its order, each as in the stream, with its photos, files and link previews in its bubble. They're dragged up and down to change the order (a
 * mouse from anywhere on one, a finger from its grip), or moved with the arrow keys on the grip. While one is
 * dragged it moves among the others to where it would land, faded, and stays there when dropped: the new order shows
 * at once, before it's saved. Each change can be undone; taking one out is in its menu.
 */
function StackCards({ stack, members }: { stack: NoteCard; members: Entry[] }) {
  const { repo } = useServices();
  const may = usePermissions();
  const can = may(stack).edit;
  // The order just dropped, shown until it's saved: while the stack's saved list is one from before it (`stale`).
  const [dropped, setDropped] = useState<{ order: string[]; stale: string[] } | null>(null);
  const saved = (stack.stack ?? []).join('\n');
  const pending = dropped && dropped.stale.includes(saved) ? dropped.order : null;
  const list = pending ?? stack.stack ?? [];
  let base = members;
  if (pending) {
    const place = new Map(pending.map((id, i) => [id, i]));
    base = [...members].sort((a, b) => (place.get(a.id) ?? 0) - (place.get(b.id) ?? 0));
  }
  const shown = base.map((m) => m.id);

  const move = (id: string, index: number) => {
    const next = moveInStack(list, shown, id, index);
    if (next.join('\n') === list.join('\n')) return;
    setDropped({ order: next, stale: [...(pending && dropped ? dropped.stale : []), saved, list.join('\n')] });
    void repo.update(stack.id, { stack: next });
  };
  const drag = useCardDrag((id, to) => move(id, to.index), STACK_PARTS);
  const moveByKey = (e: ReactKeyboardEvent, id: string, at: number) => {
    const to = e.key === 'ArrowUp' ? at - 1 : e.key === 'ArrowDown' ? at + 1 : null;
    if (to === null || to < 0 || to >= members.length) return;
    e.preventDefault();
    move(id, to);
    // The card moves to another place: its grip keeps the focus there.
    requestAnimationFrame(() => document.querySelector<HTMLElement>(`[data-stack-entry="${CSS.escape(id)}"] .stack__grip`)?.focus());
  };

  // While dragging, the dragged one shows where it would land.
  let order = base;
  const moving = drag.dragging;
  if (moving?.to) {
    const card = base.find((c) => c.id === moving.id);
    const others = base.filter((c) => c.id !== moving.id);
    if (card) order = [...others.slice(0, moving.to.index), card, ...others.slice(moving.to.index)];
  }

  return (
    <div ref={drag.board} className={`stack__cards${moving ? ' is-dragging' : ''}`} data-column={stack.id} aria-label={`In ${stack.title.trim() || 'the stack'}`}>
      {order.map((card, at) => (
        <div
          key={card.id}
          className={`stack__card${moving?.id === card.id ? ' is-moving' : ''}`}
          data-stack-entry={card.id}
          onPointerDown={can ? (e) => drag.start(e, card.id) : undefined}
        >
          {can && (
            <button
              type="button"
              className="board__grip stack__grip"
              aria-label={`Move "${displayTitle(card)}"`}
              title="Drag to move, or use the arrow keys"
              onKeyDown={(e) => moveByKey(e, card.id, at)}
              onClick={(e) => e.preventDefault()}
            >
              <Icon name="grip" size={14} />
            </button>
          )}
          <EntryBubble card={card} at={card.createdAt} />
        </div>
      ))}
      {members.length === 0 && <p className="stack__empty">Nothing in this stack yet.</p>}
      {can && !stack.deleted && !stack.archived && <AddToStack stack={stack} />}
    </div>
  );
}

/** Inline quick-entry box to create a new note or todo directly inside a stack, as one undoable action. */
export function AddToStack({ stack }: { stack: NoteCard }) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const { saveText } = useSaveEntries();
  const toast = useToast();

  const save = async () => {
    if (!text.trim()) return;
    const result = await saveText(text, { vaultId: stack.vaultId, stackId: stack.id, template: stack.template });
    if (result.unlock) toast('Unlock the space first.');
    else if (result.saved) setText('');
  };

  if (!open) {
    return (
      <button type="button" className="stack__add" onClick={() => setOpen(true)}>
        <Icon name="plus" size={15} />
        Add entry
      </button>
    );
  }
  return (
    <form
      className="stack__add-form"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <textarea
        autoFocus
        rows={2}
        value={text}
        aria-label={`New entry in ${displayTitle(stack)}`}
        placeholder="Write an entry, or [] for a todo"
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey && !composing(e)) {
            e.preventDefault();
            void save();
          } else if (e.key === 'Escape') {
            e.preventDefault();
            e.stopPropagation();
            setOpen(false);
            setText('');
          }
        }}
      />
      <div className="stack__add-actions">
        <button type="submit" className="btn btn--primary" disabled={!text.trim()}>
          Add
        </button>
        <button
          type="button"
          className="btn btn--quiet"
          onClick={() => {
            setOpen(false);
            setText('');
          }}
        >
          Cancel
        </button>
      </div>
    </form>
  );
}

function TodoBubble({ todo, at, mine, grouped, hideWaiting }: { todo: TodoCard; at: number; mine?: boolean; grouped?: boolean; hideWaiting?: boolean }) {
  const sched = useContext(ScheduledBubbleContext);
  const may = usePermissions();
  const tick = useTickTodo();
  const isFeed = !!todo.feed;
  const { bubbleRef, text, pager, menu, title, translateBadge, bilingualView, selected, handlers } = useBubble(todo, displayTitle(todo), false, false, !!mine);
  const done = todo.status === 'done';
  const waiting = !done && !!todo.waiting;
  return (
    <div
      ref={bubbleRef}
      className={`bubble bubble--todo${isFeed ? ' bubble--feed' : ''}${mine ? ' bubble--mine' : ''}${sched ? ' bubble--scheduled' : ''}${colorClass(todo)}${pagerClass(pager)}${done ? ' is-done' : ''}${selected ? ' is-selected' : ''}`}
      role="article"
      aria-current={selected || undefined}
      {...handlers}
    >
      <BubbleTop card={todo} mine={mine} grouped={grouped} />
      <label className={`check${waiting ? ' check--waiting' : ''}`}>
        <input
          type="checkbox"
          checked={done}
          disabled={sched ? sched.locked || !!sched.readOnly || sched.busy : !may(todo).edit}
          aria-label={`Mark "${displayTitle(todo)}" ${done ? 'not done' : 'done'}`}
          onChange={() => (sched ? sched.onToggleTodo?.() : tick(todo))}
        />
      </label>
      <div className="bubble__body">
        <span className="bubble__title">
          <LinkedText text={title} />
        </span>
        {text.view}
        {bilingualView}
        <AttachedPhotos card={todo} />
        <FeedMedia card={todo} />
        <AttachedFiles card={todo} />
        <BubbleMeta card={todo} at={at} fold={text.fold} pager={pager} translateBadge={translateBadge} hideWaiting={hideWaiting} />
      </div>
      <PageEdges pager={pager} />
      <BubbleCopy card={todo} />
      {!sched && menu.view}
    </div>
  );
}

/**
 * Where an entry was written, as a pin beside its time that opens our in-app Map zoomed on this spot; its name, read
 * on the device, comes as it's pointed at, so the town list loads only for someone who looks.
 */
function BubblePlace({ cardId, location }: { cardId: string; location: CardLocation }) {
  const navigate = useNavigate();
  const [named, setNamed] = useState<string | null>(location.label?.trim() || null);
  const name = () => {
    if (named) return;
    void loadGazetteer().then((g) => {
      const town = nearestTown(g, location);
      if (town) setNamed(townLabel(town));
    }, () => undefined);
  };
  const where = named ?? formatLocation(location);
  return (
    <button
      type="button"
      className="bubble__location"
      aria-label={`Written at ${where}: show on map`}
      title={`Written at ${where}. Show on map`}
      onPointerEnter={name}
      onFocus={name}
      onClick={(e) => {
        e.stopPropagation();
        void navigate(mapFocusPath(location, { cardId }));
      }}
    >
      <Icon name="location" size={12} />
    </button>
  );
}
