import type { Location } from 'react-router';
import { isFeedSpace } from '../domain/chatSettings';
import { fileKindIn, type FileKind } from '../domain/library';
import type { MediaShown } from '../domain/photos';
import type { MapShown } from '../domain/mapPoints';
import { filterParams, type StreamFilter } from '../domain/stream';
import type { Card, Vault } from '../domain/types';

/** Notes and todos open in a sheet, over whatever page they were opened from. */
export const entryPath = (id: string) => `/journal/${encodeURIComponent(id)}`;

/** Absolute direct link to an entry for people who already have access to its space. */
export const entryLink = (id: string, origin = typeof window !== 'undefined' ? window.location.origin : '') => `${origin}${entryPath(id)}`;

/** Absolute invite link to join a shared space. */
export const joinLink = (token: string, origin = typeof window !== 'undefined' ? window.location.origin : '') => `${origin}/join/${encodeURIComponent(token)}`;

/** Where the space last opened on this device is kept, by account. */
export const lastSpaceKey = (accountId: string) => `notes-app:last-space:${accountId}`;

/** Records the space most recently opened on this device so desktop reopens it on startup. */
export function rememberSpace(accountId: string, vaultId: string) {
  try {
    localStorage.setItem(lastSpaceKey(accountId), vaultId);
  } catch {
    // Storage unavailable; desktop falls back to Quick notes.
  }
}

/**
 * Where a space opens by default (since 2026-12-06): its configured `defaultLayout` (e.g. Photos for a Camera roll
 * space, Files for Documents, Map for Travel), or the journal stream (`list`) when unset.
 */
export function spacePath(vault: Pick<Vault, 'id' | 'chat'>, sort?: StreamFilter['sort'], board?: string): string {
  if (isFeedSpace(vault)) return journalPath({ vaultId: vault.id });
  const layout = vault.chat?.defaultLayout;
  switch (layout) {
    case 'photos':
      return libraryPath(PHOTOS_PATH, { vaultId: vault.id });
    case 'files':
      return libraryPath(FILES_PATH, { vaultId: vault.id });
    case 'links':
      return libraryPath(LINKS_PATH, { vaultId: vault.id });
    case 'map':
      return libraryPath(MAP_PATH, { vaultId: vault.id });
    case 'calendar':
      return datedPath('/calendar', { vaultId: vault.id });
    case 'timeline':
      return datedPath('/timeline', { vaultId: vault.id });
    case 'board':
      return journalPath({ vaultId: vault.id, board: board ?? 'state' });
    default:
      return journalPath({ vaultId: vault.id, sort });
  }
}

/** The journal, narrowed by a filter. Archived entries are a page of their own, the Archive, filtered the same way. */
export function journalPath(filter: StreamFilter): string {
  const page = filter.archived ? ARCHIVE_PATH : '/journal';
  // A list is a space's or across them by what it narrows to, so it has no `across`; the Archive, a place, may.
  const query = filterParams({ ...filter, archived: undefined, across: filter.archived ? filter.across : undefined }).toString();
  return query ? `${page}?${query}` : page;
}

/** Archived entries, put away out of the journal: the journal's page, showing them instead. */
export const ARCHIVE_PATH = '/archive';

/** Entries and tags moved to the Trash, to restore. */
export const TRASH_PATH = '/trash';

/**
 * The Trash, narrowed by the journal's filters. It has no order, board, archive or templates of its own: it holds
 * whatever was trashed, newest first.
 */
export function trashPath(filter: StreamFilter): string {
  const query = filterParams(trashFilter(filter)).toString();
  return query ? `${TRASH_PATH}?${query}` : TRASH_PATH;
}

/** The parts of a filter the Trash takes. */
export const trashFilter = (filter: StreamFilter): StreamFilter => ({ ...filter, sort: undefined, board: undefined, archived: undefined, template: undefined, feeds: undefined, feedPlatform: undefined });

/** The journal's Templates filter, where templates are kept, written and filtered like any entry. */
export const TEMPLATES_PATH = '/journal?template=1';

/** The History's changes to settings: a space's, or (no space) all of this account's. */
export function settingsHistoryPath(vaultId?: string, across?: boolean): string {
  const params = new URLSearchParams({ settings: '1' });
  if (vaultId) params.set('vault', vaultId);
  if (across) params.set('across', '1');
  return `/history?${params}`;
}

/** The history of changes, narrowed the way the journal is. */
export function historyPath(filter: StreamFilter): string {
  const query = filterParams(filter).toString();
  return query ? `/history?${query}` : '/history';
}

/** Every photo in the journal's entries, by the day each was written; `LINKS_PATH` and `FILES_PATH` are its links and files. */
export const PHOTOS_PATH = '/photos';
export const LINKS_PATH = '/links';
export const FILES_PATH = '/files';
/** Where entries were written and photos taken, on a map (since 2026-12-05). */
export const MAP_PATH = '/map';

/** The pages listing what the journal's entries hold: its photos, its links and its files; and the Map of their places. */
export type LibraryPage = typeof PHOTOS_PATH | typeof LINKS_PATH | typeof FILES_PATH | typeof MAP_PATH;
export const isLibraryPage = (pathname: string): pathname is LibraryPage => pathname === PHOTOS_PATH || pathname === LINKS_PATH || pathname === FILES_PATH || pathname === MAP_PATH;

/**
 * The Photos, Links or Files page, narrowed by the journal's filters. Its entries are those holding what it lists,
 * not archived and not templates, newest first, so the order, the board and Contains don't apply to it. On Photos,
 * whether it shows only photos or only videos, and on Files only one kind of file, from `own` (the address it's on)
 * or `show`.
 */
export function libraryPath(page: LibraryPage, filter: StreamFilter, own?: URLSearchParams, show?: MediaShown | FileKind | MapShown, fav?: boolean, person?: string | null): string {
  const params = filterParams(libraryFilter(filter));
  const shown = show ?? (own ? (page === PHOTOS_PATH ? mediaShownIn(own) : page === FILES_PATH ? fileKindIn(own) : page === MAP_PATH ? mapShownIn(own) : undefined) : undefined);
  if (shown && (page === PHOTOS_PATH || page === MAP_PATH)) params.set('show', shown);
  if (shown && page === FILES_PATH) params.set('kind', shown);
  const favorites = fav ?? (own && page === PHOTOS_PATH ? favoritesIn(own) : false);
  if (favorites && page === PHOTOS_PATH) params.set('fav', '1');
  const pickedPerson = person === undefined ? (own && page === PHOTOS_PATH ? personIn(own) : undefined) : person ?? undefined;
  if (pickedPerson && page === PHOTOS_PATH) params.set('person', pickedPerson);
  const query = params.toString();
  return query ? `${page}?${query}` : page;
}
export const photosPath = (filter: StreamFilter) => libraryPath(PHOTOS_PATH, filter);

/** Whether the Photos page's address says to show only favorited photos and videos. */
export const favoritesIn = (params: URLSearchParams): boolean => params.get('fav') === '1';

/** Which Person ID the Photos page is filtered to, if any (`?person=<id>`). */
export const personIn = (params: URLSearchParams): string | undefined => params.get('person') || undefined;

/** Whether the Photos page's address says to show only photos or only videos. */
export function mediaShownIn(params: URLSearchParams): MediaShown {
  const show = params.get('show');
  return show === 'photos' || show === 'videos' ? show : undefined;
}

/** Whether the Map's address says to show only entries or only photos. */
export function mapShownIn(params: URLSearchParams): MapShown {
  const show = params.get('show');
  return show === 'entries' || show === 'photos' ? show : undefined;
}

/** Neighborhood scale zoom when opening an entry or photo on our Map to find nearby location-related entries. */
export const MAP_FOCUS_ZOOM = 14;

export interface MapFocus {
  lat: number;
  lng: number;
  zoom: number;
  cardId?: string;
  photoId?: string;
}

/** Opens our in-app Map centered and zoomed on a place, optionally highlighting a specific entry or photo. */
export function mapFocusPath(
  loc: { lat: number; lng: number },
  opts: { zoom?: number; cardId?: string; photoId?: string; show?: MapShown } = {},
): string {
  const params = new URLSearchParams();
  params.set('lat', loc.lat.toFixed(5));
  params.set('lng', loc.lng.toFixed(5));
  const z = opts.zoom ?? MAP_FOCUS_ZOOM;
  if (Number.isFinite(z)) params.set('z', String(Math.max(1, Math.min(18, Math.round(z)))));
  if (opts.cardId) params.set('focus', opts.cardId);
  if (opts.photoId) params.set('photo', opts.photoId);
  if (opts.show) params.set('show', opts.show);
  return `${MAP_PATH}?${params}`;
}

/** Reads a deep-linked map target (`?lat=...&lng=...&z=...&focus=...&photo=...`) from the Map's address. */
export function mapFocusIn(params: URLSearchParams): MapFocus | null {
  const rawLat = params.get('lat');
  const rawLng = params.get('lng');
  if (rawLat === null || rawLng === null || !rawLat.trim() || !rawLng.trim()) return null;
  const lat = Number(rawLat);
  const lng = Number(rawLng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < -90 || lat > 90 || lng < -180 || lng > 180) return null;
  if (lat === 0 && lng === 0) return null;
  const rawZoom = params.get('z');
  const parsedZoom = rawZoom !== null && rawZoom.trim() !== '' ? Number(rawZoom) : MAP_FOCUS_ZOOM;
  const zoom = Number.isFinite(parsedZoom) ? Math.max(1, Math.min(18, parsedZoom)) : MAP_FOCUS_ZOOM;
  const cardId = params.get('focus') || undefined;
  const photoId = params.get('photo') || undefined;
  return { lat, lng, zoom, cardId, photoId };
}

/**
 * The parts of a filter the Photos, Links and Files pages take: not the type or a todo status (2026-11-20), as nobody
 * looks for a photo, link or file by the kind of entry it's in, nor the order, the board, Contains or Templates.
 */
export const libraryFilter = (filter: StreamFilter): StreamFilter => ({ ...filter, type: undefined, status: undefined, sort: undefined, board: undefined, has: undefined, archived: undefined, template: undefined, feeds: undefined, feedPlatform: undefined });

/** The pages showing todos by their dates. */
export type DatedPage = '/calendar' | '/timeline';
export const isDatedPage = (pathname: string): pathname is DatedPage => pathname === '/calendar' || pathname === '/timeline';

/**
 * The calendar or the timeline, narrowed by a filter, with what it keeps of its own in the address (the month, the
 * day picked, where the timeline starts) kept as they are.
 */
export function datedPath(page: DatedPage, filter: StreamFilter, own?: URLSearchParams | Record<string, string>): string {
  const query = datedParams(filter, own).toString();
  return query ? `${page}?${query}` : page;
}

/** The address's query for `datedPath`. */
export function datedParams(filter: StreamFilter, own?: URLSearchParams | Record<string, string>): URLSearchParams {
  const kept = new URLSearchParams(own);
  const params = new URLSearchParams();
  for (const key of ['m', 'd', 'from']) {
    const v = kept.get(key);
    if (v) params.set(key, v);
  }
  for (const [k, v] of filterParams(filter)) params.set(k, v);
  return params;
}

export const opensInSheet = (card: Card) => card.type === 'note' || card.type === 'todo';

export const cardPath = (card: Card) => (opensInSheet(card) ? entryPath(card.id) : `/card/${card.id}`);

/** An entry's own history: every version of it, with restore. */
export const versionsPath = (card: Card) => `/card/${card.id}/history`;

/** Router state for a link that opens a sheet: the page to keep showing under it. */
export interface SheetState {
  background?: Location;
  /** Just created from the sidebar, so the editor starts focused. */
  fresh?: boolean;
  /** Opened with Edit (or Enter), so its text starts focused, ready to type. */
  edit?: boolean;
  /** Opened from a bubble's comment button or count, so it starts at its comments, with the box focused. */
  comments?: boolean;
  /** Opened from a feed card's source-comments button in the bottom bar, scrolling directly to its comments section. */
  feedComments?: boolean;
  /** Reopened automatically when returning to a Feed Space whose open post was remembered across a space switch. */
  restoredFromSpaceSwitch?: boolean;
}

/** Keeps the page under an open sheet when one sheet links to another, stripping any transient overlay marker. */
export function sheetState(location: Location, card: Card, extra: Omit<SheetState, 'background'> = {}): SheetState | undefined {
  if (!opensInSheet(card)) return undefined;
  const raw = (location.state as SheetState | null)?.background ?? location;
  const rawState = raw.state;
  let background = raw;
  if (rawState && typeof rawState === 'object' && 'overlay' in rawState) {
    const { overlay: _overlay, ...rest } = rawState as Record<string, unknown>;
    background = { ...raw, state: Object.keys(rest).length ? rest : null };
  }
  return { ...extra, background };
}
