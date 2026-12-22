import {
  calendarEventCardId,
  calendarEventToDoc,
  calendarSourceId,
  parseIcsCalendar,
  reconcileCalendarLinks,
  type CalendarEvent,
  type LinkedCalendarSource,
} from '../domain/calendarImport';
import type { CardIndex } from '../domain/cardIndex';
import { isGroupName } from '../domain/tagGroups';
import { tagNamedIn, type SharedInto } from '../domain/tagScope';
import type { CardAuthor, Vault } from '../domain/types';
import type { CardRepository } from '../storage/repository';
import {
  deleteIntegrationSyncedLink,
  fetchIcsFeed,
  fetchIntegrationSyncedLinks,
  pullGoogleCalendarEvents,
  upsertIntegrationSyncedLink,
} from '../sync/http';
import { authorForVault } from '../ui/spaceMembers';

export const CALENDAR_LINKS_KEY = 'calendar:links';
export const CALENDAR_AUTOSYNC_KEY = 'notes:calendar:autosync';

export interface CalendarSyncDeps {
  index: CardIndex;
  repo: CardRepository;
  sync: () => void;
  accountId: string;
  author: CardAuthor | undefined;
  sharedInto: SharedInto;
  /** Optional cancellation guard checked after every async step (e.g. account switch / unmount). */
  isCancelled?: () => boolean;
  /** Optional live vault-open check so auto-lock mid-pull prevents writing into a locked space. */
  isVaultOpen?: (vaultId: string) => boolean;
}

export interface CalendarSyncOutcome {
  addedCount: number;
  updatedCount: number;
  removedCount: number;
  nextLink?: LinkedCalendarSource;
}

export function isCalendarAutoSyncEnabled(): boolean {
  try {
    return localStorage.getItem(CALENDAR_AUTOSYNC_KEY) !== 'off';
  } catch {
    return true;
  }
}

export function setCalendarAutoSyncEnabled(enabled: boolean): void {
  try {
    localStorage.setItem(CALENDAR_AUTOSYNC_KEY, enabled ? 'on' : 'off');
  } catch {
    // Ignore storage restriction.
  }
}

export async function readLocalCalendarLinks(repo: CardRepository): Promise<LinkedCalendarSource[]> {
  const saved = await repo.getMeta(CALENDAR_LINKS_KEY);
  return Array.isArray(saved) ? (saved as LinkedCalendarSource[]) : [];
}

export async function writeLocalCalendarLinks(repo: CardRepository, links: LinkedCalendarSource[]): Promise<void> {
  await repo.setMeta(CALENDAR_LINKS_KEY, links);
}

/** Loads linked Google Calendars and `.ics` feeds, reconciling each provider independently when its fetch succeeds. */
export async function loadSyncedCalendarLinks(
  repo: CardRepository,
  opts?: { accountId?: string; isCancelled?: () => boolean },
): Promise<LinkedCalendarSource[]> {
  const local = await readLocalCalendarLinks(repo);
  if (opts?.isCancelled?.()) return local;
  const [gcalRemote, icsRemote] = await Promise.all([
    fetchIntegrationSyncedLinks('google_calendar', opts?.accountId),
    fetchIntegrationSyncedLinks('ics', opts?.accountId),
  ]);
  if (opts?.isCancelled?.() || (gcalRemote === null && icsRemote === null)) return local;

  const localGcal = local.filter((l) => l.provider === 'google_calendar');
  const localIcs = local.filter((l) => l.provider === 'ics');

  const gcalRes = gcalRemote !== null ? reconcileCalendarLinks(localGcal, gcalRemote) : { next: localGcal, changed: false, pushToServer: [] };
  const icsRes = icsRemote !== null ? reconcileCalendarLinks(localIcs, icsRemote) : { next: localIcs, changed: false, pushToServer: [] };

  const next = [...gcalRes.next, ...icsRes.next].sort(
    (a, b) => Math.max(b.updatedAt, b.lastSyncedAt) - Math.max(a.updatedAt, a.lastSyncedAt),
  );
  if (gcalRes.changed || icsRes.changed) await writeLocalCalendarLinks(repo, next);
  for (const item of [...gcalRes.pushToServer, ...icsRes.pushToServer]) {
    if (opts?.isCancelled?.()) break;
    void upsertIntegrationSyncedLink(
      item.provider,
      item.id,
      {
        sourceType: item.provider === 'ics' ? 'feed' : 'calendar',
        title: item.title,
        vaultId: item.vaultId,
        lastSyncedAt: item.lastSyncedAt,
        meta: { sourceKey: item.sourceKey },
      },
      opts?.accountId,
    );
  }
  return next;
}

export async function saveSyncedCalendarLink(
  repo: CardRepository,
  _staleLinks: LinkedCalendarSource[],
  link: LinkedCalendarSource,
  opts?: { accountId?: string; onlyIfPresent?: boolean; isCancelled?: () => boolean },
): Promise<LinkedCalendarSource[]> {
  // Always re-read live local links so concurrent unlinks or additions in another tab/dialog aren't clobbered.
  const latest = await readLocalCalendarLinks(repo);
  if (opts?.isCancelled?.()) return latest;
  if (opts?.onlyIfPresent && !latest.some((l) => l.id === link.id)) return latest;
  const next = [link, ...latest.filter((l) => l.id !== link.id)];
  await writeLocalCalendarLinks(repo, next);
  void upsertIntegrationSyncedLink(
    link.provider,
    link.id,
    {
      sourceType: link.provider === 'ics' ? 'feed' : 'calendar',
      title: link.title,
      vaultId: link.vaultId,
      lastSyncedAt: link.lastSyncedAt,
      meta: { sourceKey: link.sourceKey },
    },
    opts?.accountId,
  );
  return next;
}

export async function unlinkSyncedCalendarLink(
  repo: CardRepository,
  _staleLinks: LinkedCalendarSource[],
  link: LinkedCalendarSource,
  opts?: { accountId?: string },
): Promise<LinkedCalendarSource[]> {
  const latest = await readLocalCalendarLinks(repo);
  const next = latest.filter((l) => l.id !== link.id);
  await writeLocalCalendarLinks(repo, next);
  void deleteIntegrationSyncedLink(link.provider, link.id, opts?.accountId);
  return next;
}

async function resolveTagId(
  deps: CalendarSyncDeps,
  vaultId: string,
  tagName: string,
  actionOpts: { auto?: true; more?: string },
): Promise<string | null> {
  const clean = tagName.trim();
  if (!clean) return null;
  const existing = tagNamedIn(deps.index.tags, clean, vaultId, deps.sharedInto);
  if (existing) return existing.id;
  if (isGroupName(clean, deps.index.tagGroups.groups)) return null;
  deps.repo.action(actionOpts);
  const created = await deps.repo.createTag({ title: clean, vaultId });
  return created.id;
}

/** Imports or incrementally updates a batch of `CalendarEvent` items into `vault` as dated Todo cards. */
export async function applyCalendarEvents(
  deps: CalendarSyncDeps,
  vault: Vault,
  sourceId: string,
  calendarName: string,
  events: CalendarEvent[],
  opts?: { tagWithCalendarName?: boolean; auto?: boolean },
): Promise<{ addedCount: number; updatedCount: number; removedCount: number }> {
  const vaultAuthor = authorForVault(deps.author, vault);
  const actionId = deps.repo.action(opts?.auto ? { auto: true } : undefined);
  let tagId: string | null | undefined = opts?.tagWithCalendarName ? undefined : null;
  const ensureTagId = async (): Promise<string | null> => {
    if (tagId === undefined) tagId = await resolveTagId(deps, vault.id, calendarName, opts?.auto ? { auto: true } : { more: actionId });
    return tagId;
  };

  let addedCount = 0;
  let updatedCount = 0;
  let removedCount = 0;
  // Track cards created/updated/deleted within this batch so duplicate UIDs don't re-create or double-delete.
  const seen = new Map<
    string,
    { deleted: boolean; title: string; due: string; dueTime: string | null; start: string | null; contentJson: string; tags: string[] }
  >();

  for (const ev of events) {
    if (deps.isCancelled?.() || (deps.isVaultOpen && !deps.isVaultOpen(vault.id))) break;
    const cid = await calendarEventCardId(vault.id, sourceId, ev.uid);
    if (deps.isCancelled?.() || (deps.isVaultOpen && !deps.isVaultOpen(vault.id))) break;
    if (deps.index.lockedCards.has(cid)) continue;
    const inBatch = seen.get(cid);
    const existing = deps.index.byId.get(cid);

    if (ev.cancelled) {
      const isLive = inBatch ? !inBatch.deleted : !!existing && !existing.deleted;
      if (isLive) {
        deps.repo.action(opts?.auto ? { auto: true } : { more: actionId });
        await deps.repo.setDeleted(cid, true);
        seen.set(cid, {
          deleted: true,
          title: '',
          due: '',
          dueTime: null,
          start: null,
          contentJson: '',
          tags: [],
        });
        removedCount++;
      }
      continue;
    }

    if (!ev.startDate) continue;
    // Never resurrect a card the user already trashed in Notes.
    if ((inBatch && inBatch.deleted) || (!inBatch && existing?.deleted)) continue;

    const due = ev.endDate && ev.endDate >= ev.startDate ? ev.endDate : ev.startDate;
    const start = ev.endDate && ev.endDate > ev.startDate ? ev.startDate : null;
    // Do not attach start-day clock time to `endDate` on multi-day timed events (would fire 24h+ late).
    const dueTime = ev.allDay || start !== null ? null : ev.startTime;
    const content = calendarEventToDoc(ev);
    const contentJson = JSON.stringify(content);
    const resolvedTag = await ensureTagId();
    if (deps.isCancelled?.() || (deps.isVaultOpen && !deps.isVaultOpen(vault.id))) break;

    if (inBatch || existing) {
      if (!inBatch && existing?.type !== 'todo') continue;
      const curTitle = inBatch ? inBatch.title : existing!.title;
      const curDue = inBatch ? inBatch.due : existing!.type === 'todo' ? (existing!.due ?? '') : '';
      const curDueTime = inBatch ? inBatch.dueTime : existing!.type === 'todo' ? (existing!.dueTime ?? null) : null;
      const curStart = inBatch ? inBatch.start : existing!.type === 'todo' ? (existing!.start ?? null) : null;
      const curContentJson = inBatch ? inBatch.contentJson : JSON.stringify(existing!.content);
      const curTags = inBatch ? inBatch.tags : existing!.tags;
      const nextTags = resolvedTag && !curTags.includes(resolvedTag) ? [...curTags, resolvedTag] : curTags;

      const same =
        curTitle === ev.summary &&
        curDue === due &&
        curDueTime === dueTime &&
        curStart === start &&
        curContentJson === contentJson &&
        nextTags.length === curTags.length;
      if (same) continue;

      deps.repo.action(opts?.auto ? { auto: true } : { more: actionId });
      await deps.repo.update(cid, {
        title: ev.summary,
        due,
        dueTime,
        start,
        content,
        tags: nextTags,
      });
      seen.set(cid, { deleted: false, title: ev.summary, due, dueTime, start, contentJson, tags: nextTags });
      updatedCount++;
    } else {
      const tags = resolvedTag ? [resolvedTag] : [];
      deps.repo.action(opts?.auto ? { auto: true } : { more: actionId });
      await deps.repo.createTodo({
        id: cid,
        title: ev.summary,
        due,
        dueTime,
        start,
        content,
        tags,
        vaultId: vault.id,
        done: false,
        ...(vaultAuthor ? { author: vaultAuthor } : {}),
      });
      seen.set(cid, { deleted: false, title: ev.summary, due, dueTime, start, contentJson, tags });
      addedCount++;
    }
  }

  if (addedCount > 0 || updatedCount > 0 || removedCount > 0) deps.sync();
  return { addedCount, updatedCount, removedCount };
}

/** Pulls events for one linked Google Calendar or `.ics` feed and updates its watermark. */
export async function syncCalendarSource(
  deps: CalendarSyncDeps,
  vault: Vault,
  source: LinkedCalendarSource,
  opts?: { tagWithCalendarName?: boolean; auto?: boolean },
): Promise<CalendarSyncOutcome> {
  const localTz = (() => {
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
    } catch {
      return undefined;
    }
  })();
  const events =
    source.provider === 'google_calendar'
      ? await pullGoogleCalendarEvents(source.sourceKey, 30, 180, localTz, deps.accountId)
      : parseIcsCalendar(await fetchIcsFeed(source.sourceKey, deps.accountId), source.title).events;

  if (deps.isCancelled?.() || (deps.isVaultOpen && !deps.isVaultOpen(vault.id))) {
    return { addedCount: 0, updatedCount: 0, removedCount: 0 };
  }

  const counts = await applyCalendarEvents(deps, vault, source.id, source.title, events, {
    tagWithCalendarName: opts?.tagWithCalendarName ?? true,
    auto: opts?.auto ?? true,
  });

  if (deps.isCancelled?.() || (deps.isVaultOpen && !deps.isVaultOpen(vault.id))) {
    return counts;
  }

  const now = Date.now();
  const nextLink: LinkedCalendarSource = { ...source, lastSyncedAt: now, updatedAt: now };
  return { ...counts, nextLink };
}

/** Convenience helper to build a `LinkedCalendarSource` with deterministic `sourceId`. */
export async function makeLinkedCalendarSource(
  provider: 'google_calendar' | 'ics',
  sourceKey: string,
  title: string,
  vaultId: string,
): Promise<LinkedCalendarSource> {
  const kind = provider === 'google_calendar' ? 'gcal' : 'ics';
  const id = await calendarSourceId(kind, sourceKey);
  const now = Date.now();
  return { id, provider, sourceKey, title, vaultId, lastSyncedAt: 0, updatedAt: now };
}
