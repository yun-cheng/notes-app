import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useLocation, useNavigate, useSearchParams } from 'react-router';
import { effectiveExpiresAt, isFeedCardSensitive } from '../../domain/chatSettings';
import { displayTitle, isAudio, type FileInfo } from '../../domain/content';
import { relativeDay } from '../../domain/dates';
import { FILE_KINDS, fileDays, fileKind, fileKindIn, linkDays, type DayItem, type FileKind, type ItemDay, type LinkInfo } from '../../domain/library';
import { entryMatcher, filterParams, isNarrowed, whenRange } from '../../domain/stream';
import { isPureMedia } from '../../domain/mediaEntry';
import { canUnfurlFeedLinksForVault } from '../../domain/privacyTiers';
import { COMMON_REACTIONS } from '../../domain/reactions';
import type { Card, NoteCard, TodoCard } from '../../domain/types';
import { useCards, useCardsSelect, useServices, useToday } from '../../state/CardsContext';
import { LinkCard } from '../Attachments';
import { useCanComment } from '../Comments';
import { Empty, Page } from '../components';
import { DriveLinkItems } from '../driveLink';
import { ContextMenu, Item, LinkItems, Shield, type Point } from '../EntryMenu';
import { FileChip, showsInTab, useFileActions } from '../files';
import { FilterBar, LayoutMenu, PickMenu, SpaceMenuFor, useDatesPicker, useJournalFilter, useSpaceTitle } from '../FilterPanel';
import { Icon, type IconName } from '../Icon';
import { cardPath, FILES_PATH, libraryPath, sheetState } from '../paths';
import { ReactionsRow, useReact } from '../Reactions';
import { useReplyInJournal, useShowInJournal } from '../showInJournal';
import { ScrollJump } from '../ScrollJump';
import { ScrollRail } from '../ScrollRail';
import { useInView } from '../useInView';
import { holdsWords, usePageSearch } from '../PageSearch';
import { VoiceMessage } from '../voice';
import { keptPreviews, shownPreview } from '../useLinkPreview';
import type { LinkPreview } from '../../sync/protocol';
import { useShownItems } from '../useShownItems';
import { goToPlace, keepPlace, placeOf, useKeepOnLeave } from '../scrollPlace';
import { useDirectUpload, type DirectUpload } from '../useDirectUpload';
import { useUndo } from '../useUndo';
import { usePermissions } from '../viewOnly';

/**
 * What the journal's entries hold, by day, for the Photos, Links or Files page: the notes and todos the journal's
 * filter keeps, not archived and not templates, through `days`. When `byItemDay` is set (Photos), the Date filter
 * applies to each item's own day (when the photo was taken, `shotAt`) rather than the entry's day.
 */
export function useLibrary<T extends { id: string }>(days: (cards: readonly Card[]) => ItemDay<T>[], { byItemDay = false } = {}) {
  const { index, sharedInto, vaults } = useCards();
  const today = useToday();
  const filter = useJournalFilter();
  const key = filterParams(filter).toString();
  const vaultChats = useMemo(() => new Map(vaults.map((v) => [v.id, v.chat])), [vaults]);
  const found = useMemo(() => {
    const keep = entryMatcher(byItemDay ? { ...filter, when: undefined } : filter, today, sharedInto);
    const now = Date.now();
    const filterVaultFeed = filter.vaultId ? vaultChats.get(filter.vaultId)?.feed : undefined;
    const all = days(
      index.live.filter((c) => {
        if ((c.type !== 'note' && c.type !== 'todo') || c.archived || c.template) return false;
        const exp = effectiveExpiresAt(c, vaultChats.get(c.vaultId));
        if (exp !== null && exp <= now) return false;
        if (
          c.feed &&
          (isFeedCardSensitive(c.feed, vaultChats.get(c.vaultId)?.feed) ||
            (filterVaultFeed ? isFeedCardSensitive(c.feed, filterVaultFeed) : false))
        ) {
          return false;
        }
        return keep(c);
      }),
    );
    if (!byItemDay || !filter.when) return all;
    const [from, to] = whenRange(filter.when, today);
    return all.filter((d) => d.day >= from && d.day <= to);
    // The filter by what it says, not which object it is.
  }, [index, key, today, sharedInto, days, byItemDay, vaultChats]);
  return { filter, days: found };
}

/** Opening an entry over the page, and going to it in the journal. */
export function useEntryActions() {
  const navigate = useNavigate();
  const location = useLocation();
  const showInJournal = useShowInJournal();
  return {
    open: (card: Card) => void navigate(cardPath(card), { state: sheetState(location, card) }),
    show: showInJournal,
  };
}

/** "3 links, in 2 entries". */
export function countLine(items: readonly { card: Card }[], one: string, many: string): string {
  const entries = new Set(items.map((i) => i.card.id)).size;
  return `${items.length === 1 ? `1 ${one}` : `${items.length.toLocaleString()} ${many}`}, in ${entries === 1 ? '1 entry' : `${entries.toLocaleString()} entries`}`;
}

/**
 * A right-click menu for something an entry holds (a photo, a link or a file): its entry and day named at the top,
 * then Open entry (over the page) and Show in journal, and after them what `children` offers for the thing itself;
 * `lead` goes before them instead, as a photo's Copy photo does.
 */
export function HeldMenu({ card, day, at, onOpen, onShow, onClose, label, lead, children }: { card: Card; day: string; at: Point; onOpen: () => void; onShow: () => void; onClose: () => void; label: string; lead?: ReactNode; children?: ReactNode }) {
  const today = useToday();
  const navigate = useNavigate();
  const location = useLocation();
  const replyInJournal = useReplyInJournal();
  const entryCard = card.type === 'tag' ? null : card;
  const run = (work: () => void) => () => {
    onClose();
    work();
  };
  return createPortal(
    <Shield>
      <ContextMenu at={at} label={label} onClose={onClose}>
        <span className="context-menu__head">
          <span className="context-menu__head-title">{displayTitle(card) || 'Untitled'}</span>
          <span>{relativeDay(day, today)}</span>
        </span>
        {entryCard && <HeldMenuReactions card={entryCard} onClose={onClose} />}
        {lead}
        <div className="style-menu__group">
          {entryCard && !entryCard.archived && !entryCard.deleted && (
            <Item icon="reply" onClick={run(() => replyInJournal(entryCard))}>
              Reply
            </Item>
          )}
          {entryCard && (
            <HeldMenuCommentItem
              card={entryCard}
              onOpen={run(() => void navigate(cardPath(entryCard), { state: sheetState(location, entryCard, { comments: true }) }))}
            />
          )}
          <Item icon="open" onClick={run(onOpen)}>
            Open entry
          </Item>
          <Item icon="notes" onClick={run(onShow)}>
            Show in journal
          </Item>
        </div>
        {children}
        <span className="context-menu__note context-menu__note--desktop">Shift-right-click for the browser's menu</span>
      </ContextMenu>
    </Shield>,
    document.body,
  );
}

function HeldMenuReactions({ card, onClose }: { card: NoteCard | TodoCard; onClose: () => void }) {
  const { accountId } = useServices();
  const react = useReact(card);
  if (!react) return null;
  return (
    <div className="style-menu__group">
      <div className="reaction-picker__quick" role="group" aria-label="Quick reactions">
        {COMMON_REACTIONS.map((emoji) => (
          <button
            key={emoji}
            type="button"
            className={`emoji-cell${card.reactions?.[emoji]?.includes(accountId) ? ' is-mine' : ''}`}
            aria-label={emoji}
            title={emoji}
            onClick={() => {
              react(emoji);
              onClose();
            }}
          >
            {emoji}
          </button>
        ))}
      </div>
    </div>
  );
}

function HeldMenuCommentItem({ card, onOpen }: { card: NoteCard | TodoCard; onOpen: () => void }) {
  const canComment = useCanComment(card);
  const count = useCardsSelect((v) => v.commentCounts.get(card.id) ?? 0);
  if (!canComment && !count) return null;
  return (
    <Item icon="comment" onClick={onOpen}>
      {count > 0 ? `Comments (${count})` : 'Comment'}
    </Item>
  );
}

function HeldRowMeta({ card, onOpen }: { card: Card; onOpen: () => void }) {
  const navigate = useNavigate();
  const location = useLocation();
  const replyInJournal = useReplyInJournal();
  const entry = card.type === 'tag' ? null : card;
  const comments = useCardsSelect((v) => (entry ? v.commentCounts.get(entry.id) ?? 0 : 0));
  return (
    <div className="held__meta">
      <button type="button" className="held__entry" title="Open the entry" onClick={onOpen}>
        <span>{displayTitle(card) || 'Untitled'}</span>
        <Icon name="right" size={13} />
      </button>
      {entry && (
        <span className="held__social">
          <ReactionsRow card={entry} />
          <HeldRowCommentButton
            card={entry}
            count={comments}
            onOpen={() => void navigate(cardPath(entry), { state: sheetState(location, entry, { comments: true }) })}
          />
          {!entry.archived && !entry.deleted && (
            <button
              type="button"
              className="bubble__add bubble__comment"
              aria-label="Reply"
              title="Reply"
              onClick={() => replyInJournal(entry)}
            >
              <Icon name="reply" size={12} />
            </button>
          )}
        </span>
      )}
    </div>
  );
}

function HeldRowCommentButton({ card, count, onOpen }: { card: NoteCard | TodoCard; count: number; onOpen: () => void }) {
  const canComment = useCanComment(card);
  if (!canComment && !count) return null;
  if (count > 0) {
    return (
      <button
        type="button"
        className="bubble__badge bubble__badge--button"
        aria-label={count === 1 ? '1 open comment' : `${count} open comments`}
        title={`${count === 1 ? '1 open comment' : `${count} open comments`}: show`}
        onClick={onOpen}
      >
        <Icon name="comment" size={13} />
        {count}
      </button>
    );
  }
  return (
    <button type="button" className="bubble__add bubble__comment" aria-label="Comment" title="Comment" onClick={onOpen}>
      <Icon name="comment" size={12} />
    </button>
  );
}

/** A right-click, as a point for a menu; Shift keeps the browser's own. */
export const menuAt = (open: (at: Point) => void) => (e: MouseEvent) => {
  if (e.shiftKey) return;
  e.preventDefault();
  open({ x: e.clientX, y: e.clientY });
};

interface ListProps<T extends { id: string }> {
  title: string;
  days: ItemDay<T>[];
  filtered: boolean;
  /** One and many of what's listed: link, links. */
  noun: [string, string];
  /** What one is called besides its entry, for the search: a link's address, a file's name. */
  text: (item: DayItem<T>) => string;
  empty: string;
  emptyFiltered: string;
  /** What goes first in the filter row, like the Files page's kinds of file. */
  lead?: ReactNode;
  /** Whether `lead` is a filter in use, which Clear all takes off too. */
  leadOn?: boolean;
  /** Optional direct upload controller (for writable spaces on the Files page). */
  upload?: DirectUpload;
  render: (item: DayItem<T>) => ReactNode;
  menu: (item: DayItem<T>, close: () => void) => ReactNode;
  menuLabel: string;
}

/**
 * A page listing what entries hold, newest first under the day each entry was written, each with its entry named
 * under it, pressed to open the entry. A right-click on one opens its menu (`HeldMenu`). The journal's filters
 * narrow it, as on the Photos page.
 */
function HeldList<T extends { id: string }>(props: ListProps<T>) {
  // Each view (its filters, its kind) afresh, keeping its own place.
  const { pathname, search } = useLocation();
  const { accountId } = useCards();
  return <HeldDays key={search} placeKey={`${accountId} ${pathname}${search}`} {...props} />;
}

function HeldDays<T extends { id: string }>({ title, days: held, filtered, noun, text, empty, emptyFiltered, lead, leadOn, upload, render, menu, menuLabel, placeKey }: ListProps<T> & { placeKey: string }) {
  const today = useToday();
  const filter = useJournalFilter();
  // A day's heading picks the days to show, as in the journal.
  const dates = useDatesPicker(filter);
  const shownTitle = useSpaceTitle(filter, title);
  const entry = useEntryActions();
  const [menuFor, setMenuFor] = useState<{ item: DayItem<T>; at: Point } | null>(null);
  // The title bar's search keeps those whose entry has its words, or that have them themselves (a link's address, a file's name).
  const search = usePageSearch({ placeholder: `Search ${noun[1]}` });
  const { words, found } = search;
  const days = useMemo(
    () => (found ? held.map((d) => ({ ...d, items: d.items.filter((i) => found.has(i.card.id) || holdsWords(text(i), words)) })).filter((d) => d.items.length) : held),
    [held, found, words, text],
  );
  const all = days.flatMap((d) => d.items);
  const keys = useMemo(() => days.flatMap((d) => d.items.map(() => d.day)), [days]);
  const list = useRef<HTMLDivElement>(null);
  const idOf = (item: DayItem<T>) => `${item.card.id} ${item.id}`;
  // Where it was left, when come back to.
  const [back] = useState(() => {
    const kept = placeOf(placeKey);
    if (!kept) return null;
    const at = all.findIndex((i) => idOf(i) === kept.id);
    return at < 0 ? null : { at, top: kept.top };
  });
  // Some at a time, as the journal draws its entries: thousands of link cards or voice messages at once are slow.
  const { first: from, shown, before, after, reveal } = useShownItems(all, false, -1, noun[1], back?.at);
  // Once, when the first show: there, or at the top.
  const opened = useRef(false);
  useLayoutEffect(() => {
    if (opened.current || !all.length) return;
    opened.current = true;
    if (!(back && list.current && goToPlace(list.current, back.at, back.top))) window.scrollTo(0, 0);
  }, [all.length]);
  useKeepOnLeave(() => {
    if (opened.current && list.current) keepPlace(placeKey, list.current, (at) => (all[at] ? idOf(all[at]) : undefined), false);
  });
  const to = from + shown.length;
  // Each one's place among them all, for the rail.
  let place = 0;
  return (
    <Page
      viewOnly={false}
      ownPlace={all.length > 0}
      title={shownTitle}
      actions={
        <>
          {upload?.canUpload && (
            <button type="button" className="icon-btn" aria-label={`Add ${noun[1]}`} title={`Add ${noun[1]}`} onClick={upload.pick}>
              <Icon name="plus" />
            </button>
          )}
          {search.button}
          <SpaceMenuFor filter={filter} />
        </>
      }
      search={search.field}
      below={
        <>
          <FilterBar filter={filter} lead={lead} leadOn={leadOn} end={<LayoutMenu filter={filter} />} />
        </>
      }
    >
      <div className={`upload-zone${upload?.dragging ? ' is-dragging' : ''}`} {...upload?.dropProps}>
        {upload?.input}
        {upload?.progress && (
          <p className="upload-status" role="status">
            Adding {upload.progress.done} of {upload.progress.total}…
          </p>
        )}
        {!all.length ? (
          <Empty>
            {words ? (
              `No ${noun[1]} here have “${words}” in them or their entries.`
            ) : upload?.canUpload && !filtered ? (
              <span className="upload-empty">
                <span>No {noun[1]} in this space yet. Drop them here or add from your device.</span>
                <button type="button" className="btn btn--primary" onClick={upload.pick}>
                  <Icon name="plus" size={15} />
                  Add {noun[1]}
                </button>
              </span>
            ) : filtered ? (
              emptyFiltered
            ) : (
              empty
            )}
          </Empty>
        ) : (
          <div className="held" ref={list}>
          <p className="photos__count">{countLine(all, ...noun)}</p>
          {before}
          {days.map(({ day, items }) => {
            const start = place;
            place += items.length;
            if (start + items.length <= from || start >= to) return null;
            return (
            <section key={day} className="held__day" aria-label={relativeDay(day, today)}>
              <h2 className="held__head">
                <button type="button" className="held__head-pick" title="Pick dates" onClick={() => dates.open(day)}>
                  {relativeDay(day, today)}
                </button>
              </h2>
              <ul className="held__items">
                {items.map((item, i) => start + i < from || start + i >= to ? null : (
                  <li key={`${item.card.id} ${item.id}`} className="held__item" data-rail-at={start + i} onContextMenu={menuAt((at) => setMenuFor({ item, at }))}>
                    {render(item)}
                    <HeldRowMeta card={item.card} onOpen={() => entry.open(item.card)} />
                  </li>
                ))}
              </ul>
            </section>
            );
          })}
          {after}
          <ScrollRail keys={keys} name={(day) => relativeDay(day, today)} root={list} reveal={reveal} />
          <ScrollJump to="both" floating />
          {dates.dialog}
        </div>
        )}
      </div>
      {menuFor && (
        <HeldMenu
          card={menuFor.item.card}
          day={menuFor.item.day}
          at={menuFor.at}
          label={menuLabel}
          onOpen={() => entry.open(menuFor.item.card)}
          onShow={() => entry.show(menuFor.item.card)}
          onClose={() => setMenuFor(null)}
        >
          {menu(menuFor.item, () => setMenuFor(null))}
        </HeldMenu>
      )}
    </Page>
  );
}

/**
 * Every web link in the journal's entries, as the cards under an entry show them but with each one's whole address,
 * and the page's title and picture when it can be previewed (not in an encrypted vault). A preview is asked for only as its link comes near the screen.
 */
export function LinksPage() {
  const { days, filter } = useLibrary<LinkInfo>(linkDays);
  const { repo, vaults, keyring } = useCards();
  // Its search finds a link by its page's title and description too, as this device has them: none is asked for to search.
  const previewed = useMemo(() => {
    const open = new Set(vaults.filter((v) => !v.encryption && !keyring.isEncrypted(v.id)).map((v) => v.id));
    return new Set(days.flatMap((d) => d.items.filter((i) => open.has(i.card.vaultId)).map((i) => i.id)));
  }, [days, vaults, keyring]);
  // Read again only when the links change, not each time an entry does.
  const asked = [...previewed].sort().join('\n');
  const [kept, setKept] = useState<ReadonlyMap<string, LinkPreview>>(new Map());
  useEffect(() => {
    let live = true;
    void keptPreviews(repo, asked ? asked.split('\n') : []).then(
      (got) => live && setKept(got),
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [repo, asked]);
  const linkText = useCallback(
    (link: DayItem<LinkInfo>) => {
      const preview = previewed.has(link.id) ? (shownPreview(link.id) ?? kept.get(link.id)) : undefined;
      return [link.id, preview?.title, preview?.description, preview?.site].filter(Boolean).join(' ');
    },
    [previewed, kept],
  );
  return (
    <HeldList
      title="Links"
      days={days}
      filtered={isNarrowed(filter)}
      noun={['link', 'links']}
      text={linkText}
      empty="No links yet. Paste or type a web address into an entry and it shows here."
      emptyFiltered="No links here match. Take a filter off above, or pick another."
      render={(item) => <LinkRow url={item.id} card={item.card} />}
      menuLabel="Link"
      menu={(item, close) => <LinkItems href={item.id} onClose={close} />}
    />
  );
}

const fileText = (file: DayItem<FileInfo>) => file.name;

function LinkRow({ url, card }: { url: string; card: Card }) {
  const { vaults, keyring } = useCards();
  const vault = vaults.find((v) => v.id === card.vaultId);
  const feed = card.type !== 'tag' && card.feed;
  const ref = useRef<HTMLSpanElement>(null);
  const near = useInView(ref, '600px 0px');
  return (
    <span ref={ref} className="held__thing">
      <LinkCard url={url} preview={near && !!vault && !vault.encryption && !keyring.isEncrypted(card.vaultId) && (!feed || canUnfurlFeedLinksForVault(vault))} address />
    </span>
  );
}

/**
 * Every file attached to the journal's entries, as chips that open the file or download it, and a voice message (a
 * sound) as it plays in its entry, with its transcript. A file in two entries (a template's copy) shows once, with the newer.
 */
/** Each kind of file's icon in the Type menu. */
const FILE_KIND_ICON: Record<FileKind, IconName> = {
  pdf: 'file',
  document: 'note',
  spreadsheet: 'checklist',
  slides: 'pages',
  audio: 'volume',
  image: 'image',
  video: 'video',
  archive: 'archive',
  other: 'attach',
};

export function FilesPage() {
  const { days: every, filter } = useLibrary<FileInfo>(fileDays);
  const { repo } = useServices();
  const may = usePermissions();
  const { said } = useUndo();
  const upload = useDirectUpload({ vaultId: filter.vaultId, across: filter.across, tagId: filter.tagId, mode: 'files' });
  const [params] = useSearchParams();
  const kind = fileKindIn(params);
  // The switch names the kinds the filters leave, and the one picked even when they leave none of it.
  const kinds = useMemo(() => {
    const held = new Set(every.flatMap((d) => d.items.map(fileKind)));
    return FILE_KINDS.filter(([k]) => held.has(k) || k === kind);
  }, [every, kind]);
  const days = useMemo(() => (kind ? every.map((d) => ({ ...d, items: d.items.filter((f) => fileKind(f) === kind) })).filter((d) => d.items.length) : every), [every, kind]);
  const ofKind = FILE_KINDS.find(([k]) => k === kind)?.[1];
  return (
    <HeldList
      title="Files"
      days={days}
      filtered={isNarrowed(filter) || !!kind}
      noun={['file', 'files']}
      text={fileText}
      empty="No files yet. Attach one to an entry with the paperclip, /file, or by dropping it in."
      emptyFiltered={ofKind ? `No ${ofKind === 'Audio' || ofKind === 'Video' ? `${ofKind.toLowerCase()} files` : ofKind.toLowerCase()} here. Pick Any type above, or take a filter off.` : 'No files here match. Take a filter off above, or pick another.'}
      upload={upload}
      // One kind of file, a chip like the others (since 2026-12-05; before, a switch), only worth showing when there's
      // more than one kind to tell apart.
      lead={
        (kinds.length > 1 || kind) && (
          <PickMenu
            name="Type"
            label="Kind of file"
            title="Type"
            value={ofKind}
            items={() =>
              [[undefined, 'Any type'] as const, ...kinds].map(([k, label]) => ({
                key: k ?? 'any',
                label,
                icon: k && FILE_KIND_ICON[k],
                checked: kind === k,
                to: libraryPath(FILES_PATH, filter, undefined, k),
              }))
            }
          />
        )
      }
      leadOn={!!kind}
      render={(item) => (
        <span className="held__thing">
          {isAudio(item) ? <VoiceMessage file={item} vaultId={item.card.vaultId} /> : <FileChip file={item} vaultId={item.card.vaultId} />}
        </span>
      )}
      menuLabel="File"
      menu={(item, close) => (
        <>
          <FileItems file={item} onClose={close} />
          {isPureMedia(item.card) && may(item.card).manage && (
            <div className="style-menu__group">
              <Item
                icon="trash"
                danger
                onClick={() => {
                  close();
                  const action = repo.action();
                  void repo.setDeleted(item.card.id, true);
                  said('Moved to Trash', action);
                }}
              >
                Move to Trash
              </Item>
            </div>
          )}
        </>
      )}
    />
  );
}

/** A file right-clicked: open it (one the browser shows), download it, or share it by its Google Drive link. */
function FileItems({ file, onClose }: { file: FileInfo; onClose: () => void }) {
  const act = useFileActions();
  return (
    <>
      <div className="style-menu__group">
        {showsInTab(file.mime) && (
          <Item icon="open" onClick={() => (onClose(), void act(file))}>
            Open file
          </Item>
        )}
        <Item icon="download" onClick={() => (onClose(), void act(file, true))}>
          Download
        </Item>
      </div>
      <DriveLinkItems id={file.id} noun="file" onClose={onClose} />
    </>
  );
}
