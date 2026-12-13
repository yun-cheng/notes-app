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

/** Loads linked Google Calendars and `.ics` feeds, reconciling with the server's synced link registry across devices. */
export async function loadSyncedCalendarLinks(repo: CardRepository): Promise<LinkedCalendarSource[]> {
  const local = await readLocalCalendarLinks(repo);
  const [gcalRemote, icsRemote] = await Promise.all([
    fetchIntegrationSyncedLinks('google_calendar'),
    fetchIntegrationSyncedLinks('ics'),
  ]);
  const combinedRemote = [...(gcalRemote ?? []), ...(icsRemote ?? [])];
  if (gcalRemote === null && icsRemote === null) return local;

  const { next, changed, pushToServer } = reconcileCalendarLinks(local, combinedRemote);
  if (changed) await writeLocalCalendarLinks(repo, next);
  for (const item of pushToServer) {
    void upsertIntegrationSyncedLink(item.provider, item.id, {
      sourceType: item.provider === 'ics' ? 'feed' : 'calendar',
      title: item.title,
      vaultId: item.vaultId,
      lastSyncedAt: item.lastSyncedAt,
      meta: { sourceKey: item.sourceKey },
    });
  }
  return next;
}

export async function saveSyncedCalendarLink(
  repo: CardRepository,
  links: LinkedCalendarSource[],
  link: LinkedCalendarSource,
): Promise<LinkedCalendarSource[]> {
  const next = [link, ...links.filter((l) => l.id !== link.id)];
  await writeLocalCalendarLinks(repo, next);
  void upsertIntegrationSyncedLink(link.provider, link.id, {
    sourceType: link.provider === 'ics' ? 'feed' : 'calendar',
    title: link.title,
    vaultId: link.vaultId,
    lastSyncedAt: link.lastSyncedAt,
    meta: { sourceKey: link.sourceKey },
  });
  return next;
}

export async function unlinkSyncedCalendarLink(
  repo: CardRepository,
  links: LinkedCalendarSource[],
  link: LinkedCalendarSource,
): Promise<LinkedCalendarSource[]> {
  const next = links.filter((l) => l.id !== link.id);
  await writeLocalCalendarLinks(repo, next);
  void deleteIntegrationSyncedLink(link.provider, link.id);
  return next;
}

async function resolveTagId(
  deps: CalendarSyncDeps,
  vaultId: string,
  tagName: string,
): Promise<string | null> {
  const clean = tagName.trim();
  if (!clean) return null;
  const existing = tagNamedIn(deps.index.tags, clean, vaultId, deps.sharedInto);
  if (existing) return existing.id;
  if (isGroupName(clean, deps.index.tagGroups.groups)) return null;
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
  const tagId = opts?.tagWithCalendarName ? await resolveTagId(deps, vault.id, calendarName) : null;
  const tags = tagId ? [tagId] : [];
  let addedCount = 0;
  let updatedCount = 0;
  let removedCount = 0;

  for (const ev of events) {
    const cid = await calendarEventCardId(vault.id, sourceId, ev.uid);
    const existing = deps.index.byId.get(cid);
    const kept = existing ? !existing.deleted : await deps.repo.isKept(cid);

    if (ev.cancelled) {
      if (kept) {
        deps.repo.action(opts?.auto ? { auto: true } : { more: actionId });
        await deps.repo.setDeleted(cid, true);
        removedCount++;
      }
      continue;
    }

    if (!ev.startDate) continue;
    const due = ev.endDate && ev.endDate >= ev.startDate ? ev.endDate : ev.startDate;
    const start = ev.endDate && ev.endDate > ev.startDate ? ev.startDate : null;
    const dueTime = ev.allDay ? null : ev.startTime;
    const content = calendarEventToDoc(ev);

    deps.repo.action(opts?.auto ? { auto: true } : { more: actionId });
    if (kept && existing?.type === 'todo') {
      const nextTags = tagId && !existing.tags.includes(tagId) ? [...existing.tags, tagId] : existing.tags;
      await deps.repo.update(cid, {
        title: ev.summary,
        due,
        dueTime,
        start,
        content,
        tags: nextTags,
      });
      updatedCount++;
    } else if (!kept) {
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
        createdAt: ev.createdAt ?? undefined,
        ...(vaultAuthor ? { author: vaultAuthor } : {}),
      });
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
  const events =
    source.provider === 'google_calendar'
      ? await pullGoogleCalendarEvents(source.sourceKey)
      : parseIcsCalendar(await fetchIcsFeed(source.sourceKey), source.title).events;

  const counts = await applyCalendarEvents(deps, vault, source.id, source.title, events, {
    tagWithCalendarName: opts?.tagWithCalendarName ?? true,
    auto: opts?.auto ?? true,
  });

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
