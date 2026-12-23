import { useRef } from 'react';
import { parseEntries, type Entry } from '../domain/entry';
import { canPostWithRole, isFeedSpace } from '../domain/chatSettings';
import { canWriteIn, diaryVault, mainVault, quickNotesVault } from '../domain/access';
import { isDateKey, parseDateKey } from '../domain/dates';
import type { StreamFilter } from '../domain/stream';
import { isGroupName, settleTags } from '../domain/tagGroups';
import { isStack } from '../domain/stacks';
import { tagNamedIn } from '../domain/tagScope';
import type { Card, CardAuthor, CardLocation, CardReply, LiveLocation } from '../domain/types';
import { useOptionalAccount } from '../auth/AuthContext';
import { useToday, useServices } from '../state/CardsContext';
import { trackEvent } from '../state/telemetry';
import { useToast } from './Toast';
import { useViewOnly, VIEW_ONLY_NOTE } from './viewOnly';
import { placeForNewEntry, placeWanted } from './location';
import { authorForVault } from './spaceMembers';

/** How many entries were saved, or the vault to unlock first when it's locked. Unsaved text stays in the box. */
export interface SaveResult {
  saved: number;
  /** The entries made, in the order they were typed. */
  ids: string[];
  unlock?: string;
  /** What was saved, as one action to undo. */
  action?: string;
}

/** Where entries go: the journal filter's tag and vault, its todo default, "due today" or waiting, the day it shows, and whether they're templates. */
export interface SaveOptions {
  due?: string;
  /** Todos start out waiting. */
  waiting?: boolean;
  tagId?: string;
  /** More tags every entry gets, after `tagId`: a board column's. */
  tags?: string[];
  vaultId?: string;
  /** A day other than today: entries are written on it, at this time of day, so they show on that day. */
  date?: string;
  /** Entries are made as templates: written under the Templates filter. */
  template?: boolean;
  /** Current location attached to the entry. */
  location?: CardLocation;
  /**
   * Whether these are written here and now, so they get where the device is when Add location is on: not for
   * entries pasted or imported, which were written elsewhere. True unless said otherwise.
   */
  writtenHere?: boolean;
  /** Append created entries to this stack in the same undoable action. */
  stackId?: string;
  /** Entry this one replies to. */
  replyTo?: CardReply;
  /** Send without sound / push notification. */
  silent?: boolean;
  /** Epoch ms when this disappearing entry expires. */
  expiresAt?: number | null;
  /** View-once entry flag. */
  viewOnce?: boolean;
  /** Live location state paired with `location`. */
  liveLocation?: LiveLocation | null;
  /** Optional existing action group ID so incremental saves share one undo step. */
  action?: string;
}

/** What the journal is narrowed to, as defaults for what is written or pasted into it. */
export function journalDefaults(filter: StreamFilter, today: string): SaveOptions {
  const date = filter.when && isDateKey(filter.when) && filter.when !== today ? filter.when : undefined;
  return { due: filter.status === 'today' ? today : undefined, waiting: filter.status === 'waiting' || undefined, tagId: filter.tagId, vaultId: filter.vaultId, date, template: filter.template };
}

/**
 * Whether an entry written here should automatically receive the device's current GPS when "Add location to new
 * entries" is on. Pure photo and video uploads carry their own place (from EXIF/video metadata) and are often older
 * camera shots uploaded from elsewhere, so they skip auto-location unless the user explicitly attached one via
 * `+ → Current location` (`opts.location`).
 */
export function wantsAutoLocation(entry: Pick<Entry, 'media'>, writtenHere: boolean | undefined, wantedInVault: boolean): boolean {
  if (writtenHere === false || !wantedInVault) return false;
  return entry.media !== 'photo' && entry.media !== 'video';
}

/** Who writes an entry here, kept on it so a shared space shows whose each is (photos and files added straight to it too). */
export function useAuthor(): CardAuthor | undefined {
  const account = useOptionalAccount()?.account;
  return account ? { id: account.id, name: account.name, ...(account.picture ? { picture: account.picture } : {}) } : undefined;
}

/** The moment `date` shows the clock's time, so entries written for another day keep the order they're written in. */
function onDay(date: string, now = new Date()): number {
  const day = parseDateKey(date);
  day.setHours(now.getHours(), now.getMinutes(), now.getSeconds(), now.getMilliseconds());
  return day.getTime();
}

/** Saves entries read from the journal box, or typed text read the same way (`saveText`). */
export function useSaveEntries() {
  // The cards as they are when saving: drawing nothing, it needn't redraw each time they change.
  const { repo, accountId, latest, keyring } = useServices();
  const author = useAuthor();
  const today = useToday();
  const viewOnly = useViewOnly();
  const viewOnlyRef = useRef(viewOnly);
  viewOnlyRef.current = viewOnly;
  const toast = useToast();

  const saveEntries = async (entries: Entry[], opts: SaveOptions = {}): Promise<SaveResult> => {
    if (!entries.length) return { saved: 0, ids: [] };

    const checkTargets = (): { ok: true; snap: ReturnType<typeof latest>; diary?: string; main?: string; quick?: string } | { ok: false; result: SaveResult } => {
      if (viewOnlyRef.current) {
        toast(VIEW_ONLY_NOTE);
        return { ok: false, result: { saved: 0, ids: [] } };
      }
      const snap = latest();
      const { vaults, locked } = snap;
      const diary = diaryVault(vaults, accountId)?.id;
      const main = mainVault(vaults, accountId)?.id;
      // Written outside any space (Today, a tag), it goes to Quick notes.
      const quick = quickNotesVault(vaults, accountId)?.id;
      const targetIds = entries.map((entry) => (entry.diary && diary ? diary : opts.vaultId ?? quick));
      // Nothing is saved if part of it can't be, so the whole text stays in the box.
      const lockedIn = targetIds.find((vid) => {
        if (!vid) return false;
        const v = vaults.find((x) => x.id === vid);
        return locked.has(vid) || (!!v?.encryption && !keyring.key(vid));
      });
      if (lockedIn) return { ok: false, result: { saved: 0, ids: [], unlock: lockedIn } };
      for (const vid of targetIds) {
        if (!vid) continue;
        const v = vaults.find((x) => x.id === vid);
        if (!v) continue;
        if (isFeedSpace(v)) {
          toast('Feed spaces are read-only.');
          return { ok: false, result: { saved: 0, ids: [] } };
        }
        if (v.withheld || !canPostWithRole(v.role, v.chat) || !canWriteIn(v, locked)) {
          toast('You can’t add entries in this space.');
          return { ok: false, result: { saved: 0, ids: [] } };
        }
      }
      return { ok: true, snap, diary, main, quick };
    };

    const initial = checkTargets();
    if (!initial.ok) return initial.result;

    const initialVaultOf = (entry: Entry) => (entry.diary && initial.diary ? initial.diary : opts.vaultId ?? initial.quick);
    // Where they're written, for the spaces with Add location on: asked for before the writes, which go together as
    // one action, and only when one of them wants it (skipping pure photo/video uploads and view-once entries).
    const wants = (entry: Entry) => !opts.viewOnce && wantsAutoLocation(entry, opts.writtenHere, placeWanted(initialVaultOf(entry)));
    const found = !opts.location && entries.some(wants) ? await placeForNewEntry() : undefined;

    // Re-validate after awaiting GPS so an auto-lock, key wipe, or View-Only toggle mid-flight cannot write.
    const verified = checkTargets();
    if (!verified.ok) return verified.result;
    const { index, vaults, sharedInto } = verified.snap;
    const { diary, main, quick } = verified;
    const vaultOf = (entry: Entry) => (entry.diary && diary ? diary : opts.vaultId ?? quick);
    const placeOf = (entry: Entry) => opts.location ?? (!opts.viewOnce && wantsAutoLocation(entry, opts.writtenHere, placeWanted(vaultOf(entry))) ? found : undefined);

    // Tags typed in several entries are made once. Their saves are waited for with the entries', so a failed one is told.
    const made = new Map<string, string>();
    const tagging: Promise<Card>[] = [];
    const { groups, groupOf } = index.tagGroups;
    // A typed tag is the one offered in the entry's vault by that name, or a new one kept to that vault.
    const tagIdsFor = (names: string[], vaultId: string | undefined) => {
      const ids = [...new Set([...(opts.tagId ? [opts.tagId] : []), ...(opts.tags ?? [])])];
      for (const name of names) {
        if (isGroupName(name, groups)) continue;
        const key = `${vaultId}:${name.toLowerCase()}`;
        let id = tagNamedIn(index.tags, name, vaultId, sharedInto)?.id ?? made.get(key);
        if (!id) {
          id = repo.newId();
          made.set(key, id);
          tagging.push(repo.createTag({ id, title: name, vaultId }));
        }
        if (!ids.includes(id)) ids.push(id);
      }
      // A one-choice group (Priority) keeps the last of its tags: what was typed wins over the journal's filter.
      return settleTags(ids, groupOf);
    };

    const vaultById = new Map(vaults.map((v) => [v.id, v]));
    // Everything is asked for in one go, with no waiting in between, so it's one action to undo.
    const action = repo.action({ more: opts.action });
    const at = opts.date ? onDay(opts.date) : undefined;
    const createdIds: string[] = [];
    const making: Promise<Card>[] = entries.map((entry, i) => {
      const id = entry.id ?? repo.newId();
      createdIds.push(id);
      const targetVaultId = vaultOf(entry);
      const targetVault = targetVaultId ? vaultById.get(targetVaultId) : undefined;
      const common = {
        id,
        title: entry.title,
        content: entry.content,
        pages: entry.pages,
        tags: tagIdsFor(entry.tags, targetVaultId ?? main),
        vaultId: targetVaultId,
        createdAt: entry.createdAt ?? (at === undefined ? undefined : at + i),
        template: opts.template || entry.template,
        location: placeOf(entry),
        liveLocation: opts.liveLocation ?? undefined,
        silent: opts.silent || undefined,
        expiresAt: opts.expiresAt ?? undefined,
        viewOnce: opts.viewOnce || undefined,
        author: authorForVault(author, targetVault),
        replyTo: i === 0 ? opts.replyTo : undefined,
        sentTranslation: entry.sentTranslation ?? undefined,
      };
      if (entry.kind === 'note') return repo.createNote({ ...common, media: entry.media, batch: entry.batch });
      const due = entry.due ?? opts.due ?? null;
      return repo.createTodo({ ...common, due, start: entry.start, dueTime: entry.dueTime, repeat: entry.repeat, done: entry.done, waiting: opts.waiting });
    });
    const stackTarget = opts.stackId ? index.byId.get(opts.stackId) : undefined;
    const stacking = stackTarget && isStack(stackTarget) ? repo.update(stackTarget.id, { stack: [...(stackTarget.stack ?? []), ...createdIds] }) : Promise.resolve();
    const [ids] = await Promise.all([Promise.all(making).then((cards) => cards.map((card) => card.id)), Promise.all(tagging), stacking]);
    if (entries.length > 0) trackEvent('entry_created');
    return { saved: entries.length, ids, action };
  };

  /** Typed text, like the command box's. With `todo`, every line is a todo. */
  const saveText = (text: string, opts: SaveOptions & { todo?: boolean } = {}) => saveEntries(parseEntries(text, today, { allTodos: opts.todo }), opts);

  return { saveEntries, saveText };
}
