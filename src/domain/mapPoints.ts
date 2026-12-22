import { effectiveExpiresAt, type VaultChatSettings } from './chatSettings';
import { displayPhotoId, mediaItems, type FileInfo } from './content';
import { onEveryPage } from './library';
import { shotAt } from './photos';
import type { Card } from './types';

/**
 * What the Map shows (since 2026-12-05): each entry written somewhere (its `location`), and each photo that says
 * where it was taken (its `place`), as a point. A photo in an entry written there too is a point of its own.
 */
export interface MapPoint {
  /** The entry's ID for an entry, the photo's for a photo. */
  id: string;
  kind: 'entry' | 'photo';
  card: Card;
  lat: number;
  lng: number;
  /** When: the entry written, or the photo taken (on its camera's clock, else its entry's). */
  at: number;
  /** The day of `at`, as the rest of the app names days. */
  day: string;
  /** What to show for it: a photo itself, a video's still (since 2026-12-06). */
  thumb?: string;
  /** Set for a video. */
  video?: FileInfo;
  /** True when this point is an active live-location share (rendered with a pulsing marker). */
  live?: boolean;
}

/** Which points the Map shows: both, or entries alone, or photos alone (its Show chip, `?show=`). */
export type MapShown = 'entries' | 'photos' | undefined;

const real = (lat: unknown, lng: unknown): lat is number =>
  typeof lat === 'number' && typeof lng === 'number' && Number.isFinite(lat) && Number.isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180 && !(lat === 0 && lng === 0);

/**
 * The points in `cards` (the entries already narrowed to those to show), newest first, a photo's from where it was
 * taken as this account may know it (`places`). A photo in two entries (a template's copy) is one point, with the
 * newer entry. When `range` (`[from, to]`) is given, each entry pin is filtered by its day written and each photo or
 * video pin by the day it was taken (`shotAt`).
 */
export function mapPoints(
  cards: readonly Card[],
  show?: MapShown,
  places?: ReadonlyMap<string, { lat: number; lng: number }>,
  range?: readonly [string, string],
  now = Date.now(),
  vaultChats?: ReadonlyMap<string, VaultChatSettings | null | undefined>,
): MapPoint[] {
  const points: MapPoint[] = [];
  const seen = new Set<string>();
  const inRange = (day: string) => !range || (day >= range[0] && day <= range[1]);
  const sorted = [...cards].sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? -1 : 1));
  for (const card of sorted) {
    if (card.type === 'tag' || card.viewOnce) continue;
    const exp = effectiveExpiresAt(card, vaultChats?.get(card.vaultId));
    if (exp !== null && exp <= now) continue;
    const loc = card.location;
    if (show !== 'photos' && loc && real(loc.lat, loc.lng)) {
      const day = dayKey(new Date(card.createdAt));
      const live = !!card.liveLocation?.active && card.liveLocation.expiresAt > now;
      if (inRange(day)) points.push({ id: card.id, kind: 'entry', card, lat: loc.lat, lng: loc.lng, at: card.createdAt, day, ...(live ? { live: true } : {}) });
    }
    if (show === 'entries') continue;
    for (const media of onEveryPage(card, mediaItems)) {
      // Kept apart from the entry since 2026-12-05 (`PhotoPlaces`); in the photo's block before.
      const place = places?.get(media.id) ?? media.facts?.place;
      if (!place || !real(place.lat, place.lng) || seen.has(media.id)) continue;
      seen.add(media.id);
      const shot = shotAt(media, card);
      if (inRange(shot.day)) {
        points.push({ id: media.id, kind: 'photo', card, lat: place.lat, lng: place.lng, at: shot.at, day: shot.day, thumb: media.video ? (media.video.poster ?? undefined) : displayPhotoId(media.id, media.facts), ...(media.video ? { video: media.video } : {}) });
      }
    }
  }
  return points.sort((a, b) => b.at - a.at);
}

const dayKey = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

/** West, south, east, north, as a map's edges are; west past east where the view crosses the date line. */
export type Bounds = [number, number, number, number];

/** Whether a point is within the edges of the map in view. */
export function inBounds(point: Pick<MapPoint, 'lat' | 'lng'>, [w, s, e, n]: Bounds): boolean {
  if (point.lat < s || point.lat > n) return false;
  // A view wider than the world, or wrapped past the date line.
  if (e - w >= 360) return true;
  const lng = ((((point.lng - w) % 360) + 360) % 360) + w;
  return lng <= e;
}

/** The edges around every point, a little wider, to fit them all in view; null for none. */
export function boundsOf(points: readonly Pick<MapPoint, 'lat' | 'lng'>[]): Bounds | null {
  if (!points.length) return null;
  let [w, s, e, n] = [180, 90, -180, -90];
  for (const p of points) {
    w = Math.min(w, p.lng);
    e = Math.max(e, p.lng);
    s = Math.min(s, p.lat);
    n = Math.max(n, p.lat);
  }
  return [w, s, e, n];
}

/** Whether an entry has anything for the Map matching `show`, `range`, and (when given) inside `bounds`. */
export const hasPlace = (
  card: Card,
  places?: ReadonlyMap<string, { lat: number; lng: number }>,
  range?: readonly [string, string],
  show?: MapShown,
  bounds?: Bounds | null,
) => mapPoints([card], show, places, range).some((p) => !bounds || inBounds(p, bounds));
