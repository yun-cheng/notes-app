import type { CardIndex } from './cardIndex';
import { effectiveExpiresAt, isFeedCardSensitive, type VaultChatSettings } from './chatSettings';
import { checklistProgress, fileAttachments, hasPhoto, isAudio, isVideo, linkedCardIds, linkUrls, walk } from './content';
import { addDays, addMonths, formatRange, isDateKey, relativeDay, toDateKey } from './dates';
import { isStack } from './stacks';
import { rankIn, type TagGroup } from './tagGroups';
import type { Card, FeedPlatform, JSONNode, NoteCard, TodoCard } from './types';
import { isFeedPlatform } from './feedParser';

/**
 * One bubble in the journal stream. `day` is the date it's grouped under: the day it was written, or with other
 * sorts the day it was edited or is due ('' for no due date). `at` orders it within the stream.
 */
export interface StreamItem {
  card: NoteCard | TodoCard;
  day: string;
  at: number;
}

/** Notes (stacks left out), todos, or stacks: notes holding other entries (`stacks.ts`). */
export type EntryType = 'note' | 'todo' | 'stack';
/**
 * For todos: open or done, or open and due by today, after today, or with no date, or waiting. A waiting todo is
 * open, but left out of the three by date: it's not up to you yet.
 */
export type TodoStatus = 'open' | 'done' | 'today' | 'upcoming' | 'undated' | 'waiting';
/**
 * When it was written: a preset (today, yesterday, the past 7 or 30 days, this or last month, this or last year), one
 * day (a date key), or a range of days written `from..to` (`2026-11-03..2026-11-09`). The presets move with the day,
 * so a bookmark to This month stays this month.
 */
export type When = 'today' | 'yesterday' | 'week' | 'month' | 'this-month' | 'last-month' | 'this-year' | 'last-year' | string;

/**
 * Entries holding something besides plain text: web links, photos, videos, sounds (voice messages most often), files
 * of any kind (videos and sounds too, as the Files page has them), checklists, code, links to other entries, a place,
 * or hidden text.
 */
export type Contains = 'link' | 'photo' | 'video' | 'audio' | 'file' | 'checklist' | 'code' | 'entry' | 'location' | 'hidden';

/**
 * Oldest first like a chat (the default), newest first, most recently edited last, by due date, or by an ordered
 * tag group (`group:<id>`), like Priority, highest first.
 */
export type StreamSort = 'written' | 'newest' | 'edited' | 'due' | `group:${string}`;
export type BaseSort = Exclude<StreamSort, `group:${string}`>;

/** What the journal is narrowed to, and how it's ordered. Every field is optional and they combine. */
export interface StreamFilter {
  sort?: StreamSort;
  type?: EntryType;
  status?: TodoStatus;
  when?: When;
  tagId?: string;
  vaultId?: string;
  /**
   * The spaces of the folder picked above the list of spaces, when it isn't All and no one space is: a view across
   * spaces (Today, the calendar, Photos) keeps to them. Not in the address; it's the folder's.
   */
  vaultIds?: readonly string[];
  has?: Contains;
  /** Archived entries instead of the rest. The journal leaves them out otherwise. */
  archived?: boolean;
  /** Templates instead of the rest (`templates.ts`): entries kept to start new ones from. The journal leaves them out otherwise. */
  template?: boolean;
  /** Unified Scheduled messages & Reminders view (`entry_reminders` + `scheduled_cards`), shown under Type in the journal. */
  reminder?: boolean;
  /** Unified All Feeds view showing entries imported via Feed-Linked Spaces (`card.feed != null`). */
  feeds?: boolean;
  /** Optional platform filter when `feeds` is active (e.g. `'instagram'`, `'x'`, `'threads'`, `'facebook'`). */
  feedPlatform?: FeedPlatform;
  /**
   * Shown as a board, with a tag group's tags as columns (`board.ts`): the group's ID, or `pick` to choose one.
   * Like the sort, it's how the entries show, not which.
   */
  board?: string;
  /**
   * A layout across spaces (the calendar, the timeline, Photos, Links or Files from More), which a space picked in
   * its Space chip narrows, rather than a space's own layout, which is that space (`across=1` in the address).
   */
  across?: boolean;
}

const TYPES: EntryType[] = ['note', 'todo', 'stack'];
const STATUSES: TodoStatus[] = ['open', 'done', 'today', 'upcoming', 'undated', 'waiting'];
const WHENS = ['today', 'yesterday', 'week', 'month', 'this-month', 'last-month', 'this-year', 'last-year'];
const SORTS: BaseSort[] = ['written', 'newest', 'edited', 'due'];
const CONTAINS: Contains[] = ['link', 'photo', 'video', 'audio', 'file', 'checklist', 'code', 'entry', 'location', 'hidden'];

export function parseFilter(params: URLSearchParams): StreamFilter {
  const pick = <T extends string>(key: string, allowed: readonly string[]) => {
    const v = params.get(key);
    return v && allowed.includes(v) ? (v as T) : undefined;
  };
  const when = params.get('when');
  const rawSort = params.get('sort');
  const sort = rawSort && /^group:./.test(rawSort) ? (rawSort as StreamSort) : pick<StreamSort>('sort', SORTS);
  return {
    sort,
    type: pick<EntryType>('type', TYPES),
    status: pick<TodoStatus>('status', STATUSES),
    when: when && (WHENS.includes(when) || isDateKey(when) || dayRange(when)) ? when : undefined,
    tagId: params.get('tag') || undefined,
    vaultId: params.get('vault') || undefined,
    has: pick<Contains>('has', CONTAINS),
    archived: params.get('archived') === '1' || undefined,
    template: params.get('template') === '1' || undefined,
    reminder: params.get('reminder') === '1' || params.get('scheduled') === '1' || undefined,
    feeds: params.get('feeds') === '1' || undefined,
    feedPlatform: (() => {
      const p = params.get('platform');
      return p && isFeedPlatform(p) ? p : undefined;
    })(),
    board: params.get('board') || undefined,
    across: params.get('across') === '1' || undefined,
  };
}

/**
 * What a filter names that this account doesn't have: a vault it isn't in, or a tag it can't see (a tag in a locked
 * vault counts as there). A link from another account, or an address left from before switching accounts.
 */
export function missingFromFilter(filter: StreamFilter, has: { vault: (id: string) => boolean; card: (id: string) => boolean }): 'vault' | 'tag' | null {
  if (filter.vaultId && !has.vault(filter.vaultId)) return 'vault';
  if (filter.tagId && !has.card(filter.tagId)) return 'tag';
  return null;
}

export function filterParams(filter: StreamFilter): URLSearchParams {
  const params = new URLSearchParams();
  if (filter.sort) params.set('sort', filter.sort);
  if (filter.type) params.set('type', filter.type);
  if (filter.status) params.set('status', filter.status);
  if (filter.when) params.set('when', filter.when);
  if (filter.tagId) params.set('tag', filter.tagId);
  if (filter.vaultId) params.set('vault', filter.vaultId);
  if (filter.has) params.set('has', filter.has);
  if (filter.archived) params.set('archived', '1');
  if (filter.template) params.set('template', '1');
  if (filter.reminder) params.set('reminder', '1');
  if (filter.feeds) params.set('feeds', '1');
  if (filter.feeds && filter.feedPlatform) params.set('platform', filter.feedPlatform);
  if (filter.board) params.set('board', filter.board);
  if (filter.across) params.set('across', '1');
  return params;
}

export const isFiltered = (f: StreamFilter) => !!(f.type || f.status || f.when || f.tagId || f.vaultId || f.has || f.archived || f.template || f.reminder || f.feeds);

/** Whether a filter that can be taken off narrows it: a space's own page is that space, not a filter on it. */
export const isNarrowed = (f: StreamFilter) => isFiltered(f.across ? f : { ...f, vaultId: undefined });

/**
 * A filter as the calendar and the timeline take it: they show todos with dates, so a todo status, a tag and a
 * vault narrow them. Null for a filter they can't show (notes, stacks, when written, what an entry holds, todos
 * with no date, templates, the archive), which is the journal's.
 */
export function datedFilter(f: StreamFilter): StreamFilter | null {
  if (f.type === 'note' || f.type === 'stack' || f.when || f.has || f.status === 'undated' || f.template || f.archived || f.reminder || f.feeds) return null;
  return { status: f.status, tagId: f.tagId, vaultId: f.vaultId, across: f.across };
}

/** One part of a filter, as a chip names it. */
export type FilterPart = 'type' | 'status' | 'when' | 'tagId' | 'vaultId' | 'has' | 'archived' | 'template' | 'reminder' | 'feeds';

/**
 * The parts a filter is made of, in the order they're named, each with the filter that's left without it (same
 * order). A todo status means todos, so it comes with the type Todos: taking the status off leaves Todos, and
 * taking the type off takes the status with it.
 */
export function filterParts(f: StreamFilter): { part: FilterPart; without: StreamFilter }[] {
  const type = effectiveType(f);
  const parts: { part: FilterPart; without: StreamFilter }[] = [];
  if (type) parts.push({ part: 'type', without: { ...f, type: undefined, status: undefined } });
  if (f.status) parts.push({ part: 'status', without: { ...f, type, status: undefined } });
  for (const part of ['when', 'tagId', 'vaultId', 'has', 'archived', 'template', 'reminder', 'feeds'] as const) {
    if (f[part]) parts.push({ part, without: { ...f, [part]: undefined, ...(part === 'feeds' ? { feedPlatform: undefined } : {}) } });
  }
  return parts;
}

/** A todo status only makes sense for todos, so it narrows to them. */
export const effectiveType = (f: StreamFilter): EntryType | undefined => (f.status ? 'todo' : f.type);

/** The first and last day of a `from..to` range, or null when it isn't one. */
function dayRange(when: When): [string, string] | null {
  const m = /^(\d{4}-\d{2}-\d{2})\.\.(\d{4}-\d{2}-\d{2})$/.exec(when);
  return m && isDateKey(m[1]) && isDateKey(m[2]) && m[1] <= m[2] ? [m[1], m[2]] : null;
}

/** The `when` for the days from one to another, in either order: a single day when they're the same. */
export function daysWhen(a: string, b: string): When {
  if (a === b) return a;
  return a < b ? `${a}..${b}` : `${b}..${a}`;
}

/** A length of time the date picker can measure from a picked day: "2 weeks ending Nov 9". */
export type SpanUnit = 'day' | 'week' | 'month' | 'year';
/** Whether the days start on the picked day, end on it, or reach the same length to each side of it. */
export type SpanSide = 'starting' | 'ending' | 'around';
export interface Span {
  count: number;
  unit: SpanUnit;
  side: SpanSide;
}

/** The date `count` units on from `day` (back, when negative): the same date of the month, or the month's last day when it's shorter. */
function moveBy(day: string, count: number, unit: SpanUnit): string {
  if (unit === 'day' || unit === 'week') return addDays(day, count * (unit === 'week' ? 7 : 1));
  const months = count * (unit === 'month' ? 1 : 12);
  const [y, m, d] = day.split('-').map(Number);
  const last = new Date(y, m - 1 + months + 1, 0, 12).getDate();
  return toDateKey(new Date(y, m - 1 + months, Math.min(d, last), 12));
}

/**
 * The first and last day of a span from a picked day, both included: a week starting Nov 3 is Nov 3 to 9, a week
 * ending Nov 9 is Nov 3 to 9, and a week either side of Nov 9 is Nov 2 to 16.
 */
export function spanRange(day: string, { count, unit, side }: Span): [string, string] {
  if (side === 'starting') return [day, addDays(moveBy(day, count, unit), -1)];
  if (side === 'ending') return [addDays(moveBy(day, -count, unit), 1), day];
  return [moveBy(day, -count, unit), moveBy(day, count, unit)];
}

/** Starting from the day, unless that would run past today, where nothing is written yet. */
export function spanSide(day: string, count: number, unit: SpanUnit, today: string): SpanSide {
  return spanRange(day, { count, unit, side: 'starting' })[1] > today ? 'ending' : 'starting';
}

/** The first and last day of a `when`, as date keys. */
export function whenRange(when: When, today: string): [string, string] {
  if (when === 'today') return [today, today];
  if (when === 'yesterday') return [addDays(today, -1), addDays(today, -1)];
  if (when === 'week') return [addDays(today, -6), today];
  if (when === 'month') return [addDays(today, -29), today];
  const month = today.slice(0, 7);
  if (when === 'this-month') return [`${month}-01`, today];
  if (when === 'last-month') {
    const last = addMonths(month, -1);
    return [`${last}-01`, addDays(`${month}-01`, -1)];
  }
  const year = Number(today.slice(0, 4));
  if (when === 'this-year') return [`${year}-01-01`, today];
  if (when === 'last-year') return [`${year - 1}-01-01`, `${year - 1}-12-31`];
  return dayRange(when) ?? [when, when];
}

/** "Nov 3 – 9", "Oct 28 – Nov 3", with the year when either end isn't this year. */
function rangeLabel([from, to]: [string, string], today: string, locale?: string): string {
  return formatRange(from, to, today, { locale });
}

export const CONTAINS_LABEL: Record<Contains, string> = {
  link: 'With links',
  photo: 'With photos',
  video: 'With videos',
  audio: 'With voice or sound',
  file: 'With files',
  checklist: 'With checklists',
  code: 'With code',
  entry: 'With links to entries',
  location: 'With a place',
  hidden: 'With hidden text',
};

/** Whether the body holds a node of this type, or a text with this mark. */
function holds(content: JSONNode, type: string, mark = false): boolean {
  let found = false;
  walk(content, (n) => {
    if (!found && (mark ? !!n.marks?.some((m) => m.type === type) : n.type === type)) found = true;
  });
  return found;
}

/** Whether an entry holds what a Contains filter asks for. */
export function contains(card: Card, has: Contains): boolean {
  const content = card.content;
  switch (has) {
    case 'link':
      return linkUrls(content).length > 0 || (card.type !== 'tag' && !!card.feed?.url);
    case 'photo':
      return hasPhoto(content) || (card.type !== 'tag' && !!card.feed?.images?.length);
    case 'video':
      return fileAttachments(content).some(isVideo);
    case 'audio':
      return fileAttachments(content).some(isAudio);
    case 'file':
      return fileAttachments(content).length > 0;
    case 'checklist':
      return !!checklistProgress(content);
    case 'code':
      return holds(content, 'codeBlock') || holds(content, 'code', true);
    case 'entry':
      return linkedCardIds(content).length > 0;
    case 'location':
      return !!card.location;
    case 'hidden':
      return holds(content, 'hidden', true);
  }
}
export const SORT_LABEL: Record<BaseSort, string> = { written: 'Oldest first', newest: 'Newest first', edited: 'Recently edited', due: 'Due date' };
export const STATUS_LABEL: Record<TodoStatus, string> = { open: 'Open', done: 'Done', today: 'Due today', upcoming: 'Upcoming', undated: 'No date', waiting: 'Waiting' };
export const TYPE_LABEL: Record<EntryType, string> = { note: 'Notes', todo: 'Todos', stack: 'Stacks' };
/** The presets, in the order the date picker offers them. */
export const WHEN_LABEL: Record<string, string> = {
  today: 'Today',
  yesterday: 'Yesterday',
  week: 'Past 7 days',
  month: 'Past 30 days',
  'this-month': 'This month',
  'last-month': 'Last month',
  'this-year': 'This year',
  'last-year': 'Last year',
};

/** The group a sort orders by, if it's a group sort and the group is still there. */
export function sortGroup(sort: StreamSort | undefined, groups: TagGroup[]): TagGroup | undefined {
  return sort?.startsWith('group:') ? groups.find((g) => `group:${g.id}` === sort) : undefined;
}

export function sortLabel(sort: StreamSort, groups: TagGroup[]): string {
  const group = sortGroup(sort, groups);
  if (group) return `By ${group.title.toLowerCase()}`;
  return SORT_LABEL[sort as BaseSort] ?? SORT_LABEL.written;
}

export function whenLabel(when: When, today: string, locale?: string): string {
  if (WHEN_LABEL[when]) return WHEN_LABEL[when];
  const range = dayRange(when);
  return range ? rangeLabel(range, today, locale) : relativeDay(when, today, locale);
}

function matchesStatus(todo: TodoCard, status: TodoStatus, today: string): boolean {
  if (status === 'done') return todo.status === 'done';
  if (todo.status !== 'open') return false;
  if (status === 'open') return true;
  if (status === 'waiting') return !!todo.waiting;
  if (todo.waiting) return false;
  if (status === 'today') return todo.due !== null && todo.due <= today;
  if (status === 'upcoming') return todo.due !== null && todo.due > today;
  if (status === 'undated') return todo.due === null;
  return true;
}

/** The day an entry was written on, cached per immutable Card object so edits don't allocate thousands of Dates. */
const entryDayCache = new WeakMap<Card, string>();
const entryDay = (card: Card) => {
  let day = entryDayCache.get(card);
  if (!day) entryDayCache.set(card, (day = toDateKey(new Date(card.createdAt))));
  return day;
};

/** The vaults each card is shared into besides its own, by card ID. A card shows in those vaults too. */
export type SharedInto = ReadonlyMap<string, readonly string[]>;

/**
 * Whether an entry passes a filter. Tags aren't entries, so none does. The Archived filter keeps archived entries
 * only; without it, archived ones still pass here (their history shows), and the journal leaves them out itself.
 */
export function entryMatcher(filter: StreamFilter, today: string, sharedInto?: SharedInto): (card: Card, day?: string) => boolean {
  const { tagId, vaultId, status, has, archived, template, feeds, feedPlatform } = filter;
  const type = effectiveType(filter);
  const within = filter.vaultIds && !vaultId ? new Set(filter.vaultIds) : null;
  const [from, to] = filter.when ? whenRange(filter.when, today) : ['', '9999'];
  return (card, day = entryDay(card)) =>
    card.type !== 'tag' &&
    (!type || (type === 'stack' ? isStack(card) : card.type === type && !isStack(card))) &&
    (!tagId || card.tags.includes(tagId)) &&
    (!vaultId || card.vaultId === vaultId || !!sharedInto?.get(card.id)?.includes(vaultId)) &&
    (!within || within.has(card.vaultId) || !!sharedInto?.get(card.id)?.some((v) => within.has(v))) &&
    (!status || (card.type === 'todo' && matchesStatus(card, status, today))) &&
    (!has || contains(card, has)) &&
    (!archived || !!card.archived) &&
    (!template || !!card.template) &&
    (!feeds || (!!card.feed && (!feedPlatform || card.feed.platform === feedPlatform))) &&
    day >= from &&
    day <= to;
}

/**
 * Collapses accidental cross-device / write-back duplicates that share the exact same Telegram message
 * `(vaultId, telegram.chat, telegram.id)` in a space, keeping the richer (non-coming / media / earlier) entry.
 */
function dedupeTelegramItems(items: StreamItem[]): StreamItem[] {
  let seen: Map<string, number> | null = null;
  let hasDup = false;
  const keep = new Array<boolean>(items.length).fill(true);

  const score = (c: NoteCard | TodoCard) =>
    (c.type === 'note' && c.telegram?.coming ? 0 : 4) +
    (c.type === 'note' && c.media ? 2 : 0) +
    (c.reactions && Object.keys(c.reactions).length ? 1 : 0);

  for (let i = 0; i < items.length; i++) {
    const c = items[i].card;
    if (!c.telegram || c.service) continue;
    const key = `${c.vaultId}\0${c.telegram.chat}\0${c.telegram.id}`;
    if (!seen) seen = new Map();
    const prevIdx = seen.get(key);
    if (prevIdx === undefined) {
      seen.set(key, i);
      continue;
    }
    hasDup = true;
    const prev = items[prevIdx].card;
    if (score(c) > score(prev)) {
      keep[prevIdx] = false;
      seen.set(key, i);
    } else {
      keep[i] = false;
    }
  }
  return hasDup ? items.filter((_, i) => keep[i]) : items;
}

/** Notes and todos in the order they were written, oldest first, like messages in a chat. Archived ones only with the Archived filter. */
export function streamItems(
  index: CardIndex,
  filter: StreamFilter = {},
  today = toDateKey(new Date()),
  sharedInto?: SharedInto,
  vaultChats?: ReadonlyMap<string, VaultChatSettings | null | undefined>,
  now = Date.now(),
  opts?: { includeSensitive?: boolean },
): StreamItem[] {
  const keep = entryMatcher(filter, today, sharedInto);
  const group = sortGroup(filter.sort, index.tagGroups.groups);
  // A sort by a group that's gone falls back to the usual order.
  const sort = filter.sort && filter.sort in SORT_LABEL ? (filter.sort as BaseSort) : 'written';
  const wantArchived = !!filter.archived;
  const wantTemplate = !!filter.template;
  const includeSensitive = !!opts?.includeSensitive;
  const filterVaultFeed = filter.vaultId ? vaultChats?.get(filter.vaultId)?.feed : undefined;
  const hiddenSensitive = (card: NoteCard | TodoCard) => {
    if (includeSensitive || !card.feed || !vaultChats) return false;
    return (
      isFeedCardSensitive(card.feed, vaultChats.get(card.vaultId)?.feed) ||
      (filterVaultFeed ? isFeedCardSensitive(card.feed, filterVaultFeed) : false)
    );
  };
  const expired = (card: NoteCard | TodoCard) => {
    const exp = effectiveExpiresAt(card, vaultChats?.get(card.vaultId));
    return exp !== null && exp <= now;
  };

  // `entriesByCreated` is already sorted by `createdAt` ascending, so `written` and `newest` skip O(N log N) sorting.
  if (!group && (sort === 'written' || sort === 'newest')) {
    const src = index.entriesByCreated;
    const items: StreamItem[] = [];
    if (sort === 'written') {
      for (let i = 0; i < src.length; i++) {
        const card = src[i];
        if (!!card.archived !== wantArchived || !!card.template !== wantTemplate || expired(card) || hiddenSensitive(card)) continue;
        const day = entryDay(card);
        if (keep(card, day)) items.push({ card, day, at: card.createdAt });
      }
    } else {
      for (let i = src.length - 1; i >= 0; i--) {
        const card = src[i];
        if (!!card.archived !== wantArchived || !!card.template !== wantTemplate || expired(card) || hiddenSensitive(card)) continue;
        const day = entryDay(card);
        if (keep(card, day)) items.push({ card, day, at: card.createdAt });
      }
    }
    return dedupeTelegramItems(items);
  }

  const items: StreamItem[] = [];
  for (const card of index.live) {
    // Archived entries only under Archived, and templates only under Templates.
    if ((card.type !== 'note' && card.type !== 'todo') || !!card.archived !== wantArchived || !!card.template !== wantTemplate || expired(card) || hiddenSensitive(card)) continue;
    const day = entryDay(card);
    if (keep(card, day)) items.push({ card, day, at: card.createdAt });
  }
  const deduped = dedupeTelegramItems(items);
  if (group) return sortByGroup(deduped, group);
  return sortItems(deduped, sort);
}

/** Highest in the group first, each of its tags under its own heading (`day` is the tag's ID), then entries with none. */
function sortByGroup(items: StreamItem[], group: TagGroup): StreamItem[] {
  const ranked = items.map((i) => {
    const rank = rankIn(group, i.card.tags);
    return { item: { ...i, day: group.members[rank]?.id ?? '' }, rank };
  });
  return ranked.sort((a, b) => a.rank - b.rank || a.item.at - b.item.at).map((r) => r.item);
}

function sortItems(items: StreamItem[], sort: BaseSort): StreamItem[] {
  if (sort === 'written') return items.sort((a, b) => a.at - b.at);
  if (sort === 'newest') return items.sort((a, b) => b.at - a.at);
  if (sort === 'edited') {
    const edited = items.map((i) => ({ ...i, at: i.card.updatedAt, day: toDateKey(new Date(i.card.updatedAt)) }));
    return edited.sort((a, b) => a.at - b.at);
  }
  // By due date, soonest first, and on a day by time, with todos due any time that day after the timed ones;
  // anything without a due date after, oldest written first.
  const time = (i: StreamItem) => (i.card.type === 'todo' && i.card.dueTime) || '24:00';
  const due = items.map((i) => ({ ...i, day: i.card.type === 'todo' ? (i.card.due ?? '') : '' }));
  const order = (x: string, y: string) => (x < y ? -1 : x > y ? 1 : 0);
  return due.sort((a, b) => (a.day === b.day ? order(time(a), time(b)) || a.at - b.at : !a.day ? 1 : !b.day ? -1 : order(a.day, b.day)));
}
