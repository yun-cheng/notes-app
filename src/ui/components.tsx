import { useEffect, useRef, useState, type ReactNode } from 'react';
import { canWriteIn, mainVault, quickNotesVault } from '../domain/access';
import { effectiveExpiresAt, isFeedCardSensitive } from '../domain/chatSettings';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router';
import { cardText, resolveTags, type Backlink } from '../domain/cardIndex';
import { displayTitle } from '../domain/content';
import { dedupLeadingTitle, tokenize } from '../domain/search';
import { clashingTags, orderTags, pickInGroup, withTag, type TagGroup } from '../domain/tagGroups';
import type { Card, TagCard } from '../domain/types';
import { useCards, useCardsSelect, useServices } from '../state/CardsContext';
import { usePermissions, useViewOnly, VIEW_ONLY_NOTE, ViewOnlyIndicator } from './viewOnly';
import { Icon, type IconName } from './Icon';
import { cardPath, entryPath, journalPath, sheetState } from './paths';
import { useToast } from './Toast';
import { useUndo } from './useUndo';
import { askToDeleteInTelegram, cancelDeleteInTelegram, canDeleteInTelegram } from '../telegram/deleting';
import { telegramOn } from '../telegram/status';
import { useEntryActions } from './entryActions';
import { usePopover } from './usePopover';
import { colorClass } from './EntryStyle';
import { SyncBadge } from './SyncStatus';
import { DemoTag } from './AccountBadge';
import { VoiceBar } from './voice';
import { composing } from './composing';
import { usePagePlace } from './scrollPlace';
import { tagsFor } from '../domain/tagScope';
import { BEFORE_LOCK_EVENT } from '../domain/locks';
import { placeNow, placeSoon } from './location';

/**
 * A page under its title bar. `below` is a second row of the bar, like the journal's filter chips, and stays in it as
 * the page scrolls. `viewOnly={false}` leaves out the view-only switch, on a page where nothing it stops can be done
 * (the Photos, Links and Files pages, settings, the vaults list, a page saying something is locked or not here). It
 * opens where it was left, or at the top (`usePagePlace`); `ownPlace` is for one whose list keeps its own place, as
 * the journal's does.
 */
export function Page({
  title,
  back,
  up,
  search,
  className,
  actions,
  below,
  viewOnly = true,
  ownPlace = false,
  home = false,
  children,
}: {
  title: ReactNode;
  /** A way back before the title, as a space's back to the list of spaces on a phone. Left out, a phone has `PhoneBack`. */
  back?: ReactNode;
  /**
   * The page this one sits under, as a settings page under Settings: its arrow back shows on a computer too, where
   * nothing else leads back, and goes there when the page wasn't opened from inside the app.
   */
  up?: string;
  /**
   * The page's search field while it's open (`usePageSearch`): in the title's place, as a phone's apps put it, so
   * nothing under the bar moves (since 2026-12-05; before, a row of its own under the title).
   */
  search?: ReactNode;
  /** The phone's first page, the list of spaces, which has no way back. */
  home?: boolean;
  /** Added to the page's own, for what it is (a space). */
  className?: string;
  actions?: ReactNode;
  below?: ReactNode;
  viewOnly?: boolean;
  ownPlace?: boolean;
  children: ReactNode;
}) {
  usePagePlace(ownPlace);
  const page = useRef<HTMLDivElement>(null);
  const head = useRef<HTMLElement>(null);
  // What sticks under the title bar (a day's badge in the journal) needs its height, which changes with the phone's notch.
  useEffect(() => {
    const el = head.current;
    if (!el) return;
    const watch = new ResizeObserver(() => page.current?.style.setProperty('--head-height', `${el.offsetHeight}px`));
    watch.observe(el);
    return () => watch.disconnect();
  }, []);
  return (
    <div className={`page page--headed${className ? ` ${className}` : ''}`} ref={page}>
      <header className={`page__head${below ? ' page__head--below' : ''}${search ? ' is-searching' : ''}`} ref={head}>
        {back ?? (!home && <PhoneBack up={up} />)}
        {search || <h1>{title}</h1>}
        <DemoTag />
        <SyncBadge />
        {viewOnly && <ViewOnlyIndicator />}
        {actions && <div className="page__actions">{actions}</div>}
        {below && <div className="page__below">{below}</div>}
        <VoiceBar />
      </header>
      {children}
    </div>
  );
}

/**
 * A phone has no tab bar: every page but the list of spaces has an arrow back, to where it was opened from, or to the
 * list of spaces when it was opened from outside the app (a link, a reload). A page with a page above it (`up`), as
 * the settings pages have, shows it on a computer too (since 2026-12-05), going there when opened from outside.
 */
function PhoneBack({ up }: { up?: string }) {
  const navigate = useNavigate();
  const { key } = useLocation();
  const className = `icon-btn page__back${up ? '' : ' only-mobile'}`;
  if (key === 'default')
    return (
      <Link className={className} to={up ?? '/journal'} replace={!!up} aria-label={up ? 'Back' : 'All spaces'} title={up ? 'Back' : 'All spaces'}>
        <Icon name="left" />
      </Link>
    );
  return (
    <button type="button" className={className} aria-label="Back" title="Back" onClick={() => void navigate(-1)}>
      <Icon name="left" />
    </button>
  );
}

export function Section({ title, tone, children }: { title: string; tone?: 'alert'; children: ReactNode }) {
  return (
    <section className="section">
      <h2 className={tone === 'alert' ? 'is-alert' : undefined}>{title}</h2>
      <div className="section__card">{children}</div>
    </section>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="empty">{children}</p>;
}

const TYPE_ICON: Record<Card['type'], IconName> = { note: 'note', todo: 'todo', tag: 'tag' };

/**
 * An entry's tags, grouped ones first (Priority before Topics, in each group's order). A grouped tag is marked
 * and named with its group on hover; two tags from a one-choice group, as edits from two devices can leave, are
 * marked as a clash. With `onChange`, a grouped tag is a button that opens its group's tags, to switch it in place.
 * In an open entry (`inSheet`), each one-choice group it has no tag from (Priority) offers itself too, to set one,
 * and the menus sit fixed so the scrolling sheet doesn't clip them.
 */
export function TagChips({ tagIds, onChange, inSheet = false }: { tagIds: string[]; onChange?: (tags: string[]) => void; inSheet?: boolean }) {
  return onChange ? <EditableTagChips tagIds={tagIds} onChange={onChange} inSheet={inSheet} /> : <ShownTagChips tagIds={tagIds} />;
}

/** A tag chip as `ShownTagChips` draws it: plain words, so a list of them can be compared. */
interface ChipLook {
  id: string;
  title: string;
  className: string;
  tip?: string;
}
const sameLooks = (a: ChipLook[], b: ChipLook[]) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Tags only shown, as under an entry in the stream: worked out from the cards as plain words, so the chips are drawn
 * again only when they'd look different, not each time any card changes (every bubble has them).
 */
function ShownTagChips({ tagIds }: { tagIds: string[] }) {
  const looks = useCardsSelect((v): ChipLook[] => {
    const { groupOf } = v.index.tagGroups;
    const clashes = clashingTags(tagIds, groupOf);
    return resolveTags(v.index, orderTags(tagIds, v.index.tagGroups)).map((t) => {
      const group = groupOf.get(t.id);
      const clash = clashes.has(t.id);
      return {
        id: t.id,
        title: t.title,
        className: `chip chip--small${colorClass(t)}${group ? ' chip--grouped' : ''}${clash ? ' chip--clash' : ''}`,
        tip: group ? `${group.title}: ${t.title}${clash ? ` (more than one ${group.title.toLowerCase()})` : ''}` : undefined,
      };
    });
  }, sameLooks);
  if (!looks.length) return null;
  return (
    <span className="chips">
      {looks.map((t) => (
        <span className={t.className} key={t.id} title={t.tip}>
          {t.title}
        </span>
      ))}
    </span>
  );
}

function EditableTagChips({ tagIds, onChange, inSheet }: { tagIds: string[]; onChange: (tags: string[]) => void; inSheet: boolean }) {
  const { index } = useCards();
  const { groupOf, groups } = index.tagGroups;
  const tags = resolveTags(index, orderTags(tagIds, index.tagGroups));
  const unset = inSheet ? groups.filter((g) => g.choice === 'one' && g.members.length && !g.members.some((m) => tagIds.includes(m.id))) : [];
  if (!tags.length && !unset.length) return null;
  const clashes = clashingTags(tagIds, groupOf);
  return (
    <span className="chips">
      {tags.map((t) => {
        const group = groupOf.get(t.id);
        const clash = clashes.has(t.id);
        const className = `chip chip--small${colorClass(t)}${group ? ' chip--grouped' : ''}${clash ? ' chip--clash' : ''}`;
        const title = group ? `${group.title}: ${t.title}${clash ? ` (more than one ${group.title.toLowerCase()})` : ''}` : undefined;
        if (group && onChange) return <GroupChip key={t.id} tag={t} group={group} tagIds={tagIds} className={className} title={title!} onChange={onChange} fixed={inSheet} />;
        return (
          <span className={className} key={t.id} title={title}>
            {t.title}
          </span>
        );
      })}
      {unset.map((g) => (
          <GroupChip key={g.id} group={g} tagIds={tagIds} className="chip chip--small chip--unset" title={`No ${g.title.toLowerCase()}`} onChange={onChange} fixed={inSheet} />
        ))}
    </span>
  );
}

/** A grouped tag that opens its group's tags: pick another to switch to it (or, in a group of any number, to add or remove it). */
function GroupChip({
  tag,
  group,
  tagIds,
  className,
  title,
  onChange,
  fixed = false,
}: {
  /** Missing for a group the entry has no tag from, which shows as "+ Priority". */
  tag?: TagCard;
  group: TagGroup;
  tagIds: string[];
  className: string;
  title: string;
  onChange: (tags: string[]) => void;
  fixed?: boolean;
}) {
  const { open, root, toggle, close, fixedStyle } = usePopover<HTMLSpanElement>();
  const one = group.choice === 'one';
  const pick = (id: string | null) => {
    const next = pickInGroup(tagIds, group, id);
    if (next.join() !== tagIds.join()) onChange(next);
    if (one) close();
  };
  return (
    // Clicks here stay out of the bubble's own click handling (picking).
    <span ref={root} className="group-chip" onClick={(e) => e.stopPropagation()}>
      <button type="button" className={`${className} chip--button`} title={`${title}. Click to change`} aria-haspopup="menu" aria-expanded={!!open} onClick={toggle}>
        {tag ? tag.title : `+ ${group.title}`}
      </button>
      {open && (
        <span className={`style-menu group-chip__menu${open === 'up' ? ' style-menu--up' : ''}`} style={fixed ? fixedStyle(200) : undefined} role="menu" aria-label={group.title}>
          <span className="style-menu__group">
            <span className="style-menu__label">{group.title}</span>
            {group.members.map((m) => (
              <button key={m.id} type="button" role={one ? 'menuitemradio' : 'menuitemcheckbox'} aria-checked={tagIds.includes(m.id)} onClick={() => pick(m.id)}>
                {m.title}
              </button>
            ))}
            {one && (
              <button type="button" role="menuitemradio" aria-checked={false} className="group-chip__none" onClick={() => pick(null)}>
                No {group.title.toLowerCase()}
              </button>
            )}
          </span>
        </span>
      )}
    </span>
  );
}

/** A link to a card. Notes and todos open in a sheet over the current page. */
export function CardLink({ card, className, children }: { card: Card; className?: string; children: ReactNode }) {
  const location = useLocation();
  return (
    <Link className={className} to={cardPath(card)} state={sheetState(location, card)}>
      {children}
    </Link>
  );
}

const REGEX_META = /[.*+?^${}()|[\]\\]/g;
let cachedHighlight: { query: string; regex: RegExp | null } | null = null;

export function getHighlightRegex(query: string): RegExp | null {
  if (cachedHighlight?.query === query) return cachedHighlight.regex;
  const raw = tokenize(query);
  const tokens = raw.length ? raw : query.trim().split(/\s+/).filter(Boolean);
  const terms = [...new Set(tokens.map((t) => t.toLowerCase()))].sort((a, b) => b.length - a.length);
  const regex = terms.length ? new RegExp(`(${terms.map((t) => t.replace(REGEX_META, '\\$&')).join('|')})`, 'gi') : null;
  cachedHighlight = { query, regex };
  return regex;
}

/** Highlights case-insensitive occurrences of query words using `<mark className="search-hit">` without innerHTML. */
export function HighlightText({ text, query }: { text: string; query?: string }) {
  if (!query || !text) return <>{text}</>;
  const pattern = getHighlightRegex(query);
  if (!pattern) return <>{text}</>;
  const parts = text.split(pattern);
  if (parts.length <= 1) return <>{text}</>;
  return (
    <>
      {parts.map((part, i) =>
        i % 2 === 1 ? (
          <mark key={i} className="search-hit">
            {part}
          </mark>
        ) : (
          part
        ),
      )}
    </>
  );
}

export function CardRow({ card, detail, meta, highlight }: { card: Card; detail?: string; meta?: string; highlight?: string }) {
  const { index } = useCards();
  const title = displayTitle(card);
  const preview = detail !== undefined ? detail : dedupLeadingTitle(card, cardText(index, card)).slice(0, 140);
  return (
    <CardLink className="row row--link" card={card}>
      <span className="row__icon">
        <Icon name={TYPE_ICON[card.type]} size={18} />
      </span>
      <span className="row__body">
        <span className="row__head">
          <span className="row__title">{highlight ? <HighlightText text={title} query={highlight} /> : title}</span>
          {meta && <span className="row__meta">{meta}</span>}
        </span>
        {preview && <span className="row__preview">{highlight ? <HighlightText text={preview} query={highlight} /> : preview}</span>}
        <TagChips tagIds={card.tags} />
      </span>
    </CardLink>
  );
}

export function TitleField({ value, onSave, autoFocus, readOnly, saveDelay = 300 }: { value: string; onSave: (title: string) => void; autoFocus?: boolean; readOnly?: boolean; saveDelay?: number }) {
  const [draft, setDraft] = useState(value);
  const focused = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pending = useRef<string | null>(null);
  const save = useRef(onSave);
  save.current = onSave;
  const field = useRef<HTMLTextAreaElement>(null);

  // Focused on opening, the cursor goes after the title, to carry on typing, rather than before it.
  useEffect(() => {
    const el = field.current;
    if (!autoFocus || readOnly || !el) return;
    el.focus();
    el.setSelectionRange(el.value.length, el.value.length);
    // Only when it first shows.
  }, []);

  const flush = useRef(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    if (pending.current !== null) {
      const next = pending.current;
      pending.current = null;
      save.current(next);
    }
  }).current;

  useEffect(() => {
    const onHide = () => {
      if (document.visibilityState === 'hidden') flush();
    };
    // Capture phase ensures pending title edits enqueue before VaultLocks's bubble-phase listener forgets E2EE keys.
    document.addEventListener('visibilitychange', onHide, true);
    window.addEventListener('pagehide', flush);
    window.addEventListener(BEFORE_LOCK_EVENT, flush);
    return () => {
      document.removeEventListener('visibilitychange', onHide, true);
      window.removeEventListener('pagehide', flush);
      window.removeEventListener(BEFORE_LOCK_EVENT, flush);
      flush();
    };
  }, [flush]);

  useEffect(() => {
    if (!focused.current && pending.current === null) setDraft(value);
  }, [value]);

  return (
    <textarea
      ref={field}
      className="title-field"
      rows={1}
      value={draft}
      readOnly={readOnly}
      placeholder="Untitled"
      aria-label="Title"
      onFocus={() => (focused.current = true)}
      onBlur={() => {
        focused.current = false;
        flush();
      }}
      onKeyDown={(e) => {
        if (e.key === 'Enter') e.preventDefault();
      }}
      onChange={(e) => {
        const next = e.target.value.replace(/\n/g, ' ');
        setDraft(next);
        pending.current = next;
        if (timer.current) clearTimeout(timer.current);
        if (saveDelay <= 0) flush();
        else timer.current = setTimeout(flush, saveDelay);
      }}
    />
  );
}

/**
 * An entry's tags to change: each with × to take it off, and a field to add one, found or made. In an entry's menu
 * (`inMenu`) the tags aren't links to their journal (a click there would leave the menu for another page): a grouped
 * one (Priority: High) opens its group's tags under the field instead, to switch it with one click, and a one-choice
 * group the entry has no tag from offers itself as "+ Priority". Only the group asked for shows, so one of dozens of
 * topics takes no room until then, and the field still finds any tag offered in the entry's vault (`vaultId`), where
 * a new one is made, kept to it.
 */
export function TagPicker({ tagIds, vaultId, onChange, autoFocus = false, inMenu = false }: { tagIds: string[]; vaultId: string; onChange: (tags: string[]) => void; autoFocus?: boolean; inMenu?: boolean }) {
  const { index, repo, sharedInto } = useCards();
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState(false);
  const [shown, setShown] = useState<string | null>(null);
  const { groupOf, groups } = index.tagGroups;
  const current = resolveTags(index, inMenu ? orderTags(tagIds, index.tagGroups) : tagIds);
  const q = query.trim().toLowerCase();
  const offered = tagsFor(index.tags, vaultId, sharedInto);
  const options = offered.filter((t) => !tagIds.includes(t.id) && t.title.toLowerCase().includes(q)).slice(0, 6);
  const unset = inMenu ? groups.filter((g) => g.choice === 'one' && g.members.length && !g.members.some((m) => tagIds.includes(m.id))) : [];
  const group = groups.find((g) => g.id === shown);
  const groupButton = (g: TagGroup, label: string, className?: string) => (
    <button type="button" className={className} aria-expanded={shown === g.id} title={`${g.title}: pick another`} onClick={() => setShown(shown === g.id ? null : g.id)}>
      {label}
    </button>
  );
  const exact = offered.find((t) => t.title.toLowerCase() === q);

  const add = (id: string) => {
    onChange(withTag(tagIds, id, index.tagGroups.groupOf));
    setQuery('');
  };
  const submit = () => {
    const title = query.trim();
    if (!title) return;
    if (exact) {
      if (!tagIds.includes(exact.id)) add(exact.id);
      else setQuery('');
      return;
    }
    const id = repo.newId();
    void repo.createTag({ id, title, vaultId });
    add(id);
  };

  return (
    <div className="tag-picker">
      <div className="chips">
        {current.map((t) => {
          const g = inMenu ? groupOf.get(t.id) : undefined;
          return (
            <span className={`chip${colorClass(t)}${g ? ' chip--grouped' : ''}${g && shown === g.id ? ' is-open' : ''}`} key={t.id}>
              {g ? groupButton(g, t.title, 'chip__group') : inMenu ? t.title : <Link to={journalPath({ tagId: t.id })}>{t.title}</Link>}
              <button type="button" aria-label={`Remove tag ${t.title}`} onClick={() => onChange(tagIds.filter((x) => x !== t.id))}>
                ×
              </button>
            </span>
          );
        })}
        {unset.map((g) => (
          <span key={g.id} className={`chip chip--unset${shown === g.id ? ' is-open' : ''}`}>
            {groupButton(g, `+ ${g.title}`, 'chip__group')}
          </span>
        ))}
        <input
          className="tag-picker__input"
          value={query}
          placeholder="Add tag"
          aria-label="Add tag"
          autoFocus={autoFocus}
          enterKeyHint="done"
          onChange={(e) => setQuery(e.target.value)}
          onFocus={() => setOpen(true)}
          onBlur={() => setOpen(false)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !composing(e)) {
              e.preventDefault();
              submit();
            } else if (e.key === 'Backspace' && !query && tagIds.length) {
              onChange(tagIds.slice(0, -1));
            }
          }}
        />
      </div>
      {open && (options.length > 0 || (q && !exact)) && (
        <div className="tag-picker__options">
          {options.map((t) => (
            <button key={t.id} type="button" className="chip chip--option" onMouseDown={(e) => e.preventDefault()} onClick={() => add(t.id)}>
              {t.title}
            </button>
          ))}
          {q && !exact && (
            <button type="button" className="chip chip--option chip--new" onMouseDown={(e) => e.preventDefault()} onClick={submit}>
              Create “{query.trim()}”
            </button>
          )}
        </div>
      )}
      {group && <GroupChoices group={group} tagIds={tagIds} onChange={onChange} />}
    </div>
  );
}

/**
 * One tag group's tags, the entry's filled: a click on one sets it (in a one-choice group, in place of the group's
 * other), and on a filled one takes it off. A long group scrolls.
 */
function GroupChoices({ group, tagIds, onChange }: { group: TagGroup; tagIds: string[]; onChange: (tags: string[]) => void }) {
  return (
    <div className="tag-groups" role="group" aria-label={group.title}>
      <span className="tag-groups__name">{group.title}</span>
      <span className="chips">
        {group.members.map((m) => {
          const on = tagIds.includes(m.id);
          return (
            <button
              key={m.id}
              type="button"
              className={`chip chip--small chip--option chip--button${colorClass(m)}${on ? ' is-on' : ''}`}
              aria-pressed={on}
              onClick={() => onChange(pickInGroup(tagIds, group, on ? (group.choice === 'one' ? null : m.id) : m.id))}
            >
              {m.title}
            </button>
          );
        })}
      </span>
    </div>
  );
}

/**
 * The open vaults a card can move between, this account can write to, and a move with an undo in its toast; null
 * when there's nowhere to move it, or it isn't this account's to move.
 */
export function useVaultMove(card: Card) {
  const { vaults, locked } = useCards();
  const may = usePermissions();
  const actions = useEntryActions();
  const options = vaults.filter((v) => canWriteIn(v, locked));
  if (options.length < 2 || !may(card).manage) return null;
  const move = (vaultId: string) => void actions.move([card.id], vaultId);
  return { options, move };
}

/** Moves a card between the vaults that are open. Hidden when there's nowhere to move it unless `fallback` is given. `compact` is the select alone, for a toolbar. */
export function VaultField({ card, compact = false, fallback = null }: { card: Card; compact?: boolean; fallback?: ReactNode }) {
  const vaultMove = useVaultMove(card);
  if (!vaultMove) return fallback;
  const { options, move } = vaultMove;
  const select = (
    <select className={compact ? 'vault-select' : undefined} value={card.vaultId} aria-label={compact ? 'Space' : undefined} title={compact ? 'Move to another space' : undefined} onChange={(e) => move(e.target.value)}>
      {options.map((v) => (
        <option key={v.id} value={v.id}>
          {v.name}
        </option>
      ))}
    </select>
  );
  if (compact) return select;
  return (
    <div className="field-row">
      <label>
        Space
        <select value={card.vaultId} onChange={(e) => move(e.target.value)}>
          {options.map((v) => (
            <option key={v.id} value={v.id}>
              {v.name}
            </option>
          ))}
        </select>
      </label>
    </div>
  );
}

export function Backlinks({ cardId, isTag }: { cardId: string; isTag?: boolean }) {
  const { index, vaults } = useCards();
  const now = Date.now();
  const vaultChats = new Map(vaults.map((v) => [v.id, v.chat]));
  const links: Backlink[] = (index.backlinks.get(cardId) ?? []).filter((l) => {
    if (l.from.type === 'tag') return true;
    if (l.from.viewOnce) return false;
    if (l.from.feed && isFeedCardSensitive(l.from.feed, vaultChats.get(l.from.vaultId)?.feed)) return false;
    const exp = effectiveExpiresAt(l.from, vaultChats.get(l.from.vaultId));
    return exp === null || exp > now;
  });
  const tagged = links.filter((l) => l.kind === 'tag').map((l) => l.from);
  const seen = new Set(tagged.map((c) => c.id));
  const linked = links.filter((l) => l.kind === 'link' && !seen.has(l.from.id)).map((l) => l.from);
  return (
    <>
      {isTag && (
        <Section title={`Tagged (${tagged.length})`}>
          {tagged.length ? (
            <div className="list">
              {tagged.map((c) => (
                <CardRow key={c.id} card={c} />
              ))}
            </div>
          ) : (
            <Empty>Nothing has this tag yet.</Empty>
          )}
        </Section>
      )}
      {linked.length > 0 && (
        <Section title={`Linked from (${linked.length})`}>
          <div className="list">
            {linked.map((c) => (
              <CardRow key={c.id} card={c} />
            ))}
          </div>
        </Section>
      )}
    </>
  );
}

/** Soft-deletes a card and offers an undo (plus Telegram deletion with "Keep in Telegram" in linked Telegram chats). `goTo` null leaves navigation to the caller, as a sheet closes itself. */
export function useDeleteCard() {
  const { repo, vaults, accountId } = useCards();
  const navigate = useNavigate();
  const toast = useToast();
  const { said, undoButton } = useUndo();
  return (card: Card, goTo: string | null) => {
    const action = repo.action();
    const tgChatId =
      card.type !== 'tag' &&
      telegramOn(accountId) &&
      canDeleteInTelegram(card, vaults.find((v) => v.id === card.vaultId), accountId)
        ? (card.telegram?.chat ?? null)
        : null;
    const del = repo.setDeleted(card.id, true);
    if (goTo) void navigate(goTo, { replace: true });
    if (tgChatId) {
      const chatId = tgChatId;
      void del.then(async () => {
        const queued = await askToDeleteInTelegram(repo, [{ id: card.id, chatId }]);
        if (!queued.length) {
          said('Moved to Trash', action);
          return;
        }
        const undo = undoButton(action);
        toast('Moved to Trash · Deleting in Telegram…', {
          actions: [
            {
              label: undo.label,
              run: () => {
                void cancelDeleteInTelegram(repo, queued);
                undo.run();
              },
            },
            {
              label: 'Keep in Telegram',
              run: () => {
                void cancelDeleteInTelegram(repo, queued);
                toast('Kept in Telegram');
              },
            },
          ],
        });
      });
      return;
    }
    said('Moved to Trash', action);
  };
}

/** Makes an empty note and opens it in a sheet over the current page, ready to type. */
export function useNewNote() {
  const { repo, vaults, locked, accountId } = useCards();
  const { latest, keyring } = useServices();
  const navigate = useNavigate();
  const location = useLocation();
  const viewOnly = useViewOnly();
  const viewOnlyRef = useRef(viewOnly);
  viewOnlyRef.current = viewOnly;
  const toast = useToast();
  // In the space being looked at if unlocked and writable, else in Quick notes (or main vault if Quick notes is locked).
  const [params] = useSearchParams();
  const writable = (v: (typeof vaults)[number] | undefined, lck: ReadonlySet<string>) =>
    !!v && canWriteIn(v, lck) && (!v.encryption || !!keyring.key(v.id));
  const current = vaults.find((v) => v.id === params.get('vault'));
  const here = writable(current, locked) ? current!.id : undefined;
  const quickVault = quickNotesVault(vaults, accountId);
  const quick = writable(quickVault, locked) ? quickVault!.id : mainVault(vaults, accountId)?.id;
  return async (tags: string[] = [], vaultId?: string) => {
    if (viewOnlyRef.current) return toast(VIEW_ONLY_NOTE);
    const snap = latest();
    const chosenId = vaultId ?? here ?? quick;
    const chosenVault = chosenId ? snap.vaults.find((v) => v.id === chosenId) : undefined;
    // Never silently downgrade an explicitly requested locked/private vaultId into the unencrypted main vault.
    const space = vaultId ? vaultId : writable(chosenVault, snap.locked) ? chosenId : mainVault(snap.vaults, accountId)?.id;
    const finalVault = space ? snap.vaults.find((v) => v.id === space) : undefined;
    if (!writable(finalVault, snap.locked)) {
      toast('Unlock this space first to add a note.');
      return;
    }
    // With Add location on for its space, where the device is: known already, or added once found, so the note opens at once.
    const place = placeNow(space);
    const card = await repo.createNote({ tags, vaultId: space, location: place });
    void navigate(entryPath(card.id), { state: sheetState(location, card, { fresh: true }) });
    if (!place) {
      void placeSoon(space).then((found) => {
        if (!found || viewOnlyRef.current) return;
        const after = latest();
        const target = space ? after.vaults.find((v) => v.id === space) : undefined;
        if (!writable(target, after.locked)) return;
        void repo.update(card.id, { location: found });
      });
    }
  };
}
