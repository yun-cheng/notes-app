import { cityOf, distanceKm, type Gazetteer } from './placeNames';
import { shotAt, type PhotoItem } from './photos';
import { count as plural } from './plural';

export type MemoryKind = 'on-this-day' | 'trip';

/** An automatically curated photo memory ("On this day" or a trip away from home), shown at the top of Photos. */
export interface Memory {
  id: string;
  kind: MemoryKind;
  title: string;
  subtitle: string;
  cover: PhotoItem;
  items: PhotoItem[];
}

export interface LatLng {
  lat: number;
  lng: number;
}

const DAY_MS = 86_400_000;
const HOME_RADIUS_KM = 60;
const TRIP_MAX_GAP_DAYS = 4;
const TRIP_MAX_JUMP_KM = 350;
const MAX_MEMORIES = 12;

function pickCover(items: readonly PhotoItem[]): PhotoItem {
  return items.find((i) => i.facts?.favorite && !i.video) ?? items.find((i) => !i.video) ?? items[0];
}

function parseDay(day: string): Date {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(y, (m || 1) - 1, d || 1);
}

function formatRange(firstDay: string, lastDay: string, todayYear: number, locale?: string): string {
  const a = parseDay(firstDay);
  const b = parseDay(lastDay);
  const sameYear = a.getFullYear() === b.getFullYear();
  const showYear = !sameYear || a.getFullYear() !== todayYear;
  if (firstDay === lastDay) {
    return a.toLocaleDateString(locale, { month: 'short', day: 'numeric', ...(showYear ? { year: 'numeric' } : {}) });
  }
  if (sameYear && a.getMonth() === b.getMonth()) {
    const mon = a.toLocaleDateString(locale, { month: 'short' });
    return `${mon} ${a.getDate()}–${b.getDate()}${showYear ? `, ${a.getFullYear()}` : ''}`;
  }
  const left = a.toLocaleDateString(locale, { month: 'short', day: 'numeric', ...(sameYear ? {} : { year: 'numeric' }) });
  const right = b.toLocaleDateString(locale, { month: 'short', day: 'numeric', ...(showYear ? { year: 'numeric' } : {}) });
  return `${left} – ${right}`;
}

function mediaSummary(items: readonly PhotoItem[]): string {
  const videos = items.filter((i) => i.video).length;
  const photos = items.length - videos;
  if (photos && videos) return `${plural(photos, 'photo')}, ${plural(videos, 'video')}`;
  return videos ? plural(videos, 'video') : plural(photos, 'photo');
}

/**
 * Estimates the user's "home" coordinates from the densest ~0.5° (~55 km) bucket of geolocated photos,
 * requiring at least 6 geolocated photos and at least 25% of them in the top bucket so a travel-only space still
 * surfaces trips cleanly.
 */
export function estimateHome(points: readonly LatLng[]): LatLng | null {
  if (points.length < 6) return null;
  const buckets = new Map<string, LatLng[]>();
  for (const p of points) {
    const key = `${Math.round(p.lat * 2)},${Math.round(p.lng * 2)}`;
    (buckets.get(key) ?? buckets.set(key, []).get(key)!).push(p);
  }
  let best: LatLng[] = [];
  for (const list of buckets.values()) if (list.length > best.length) best = list;
  if (best.length < Math.max(3, Math.ceil(points.length * 0.25))) return null;
  const lat = best.reduce((s, p) => s + p.lat, 0) / best.length;
  const lng = best.reduce((s, p) => s + p.lng, 0) / best.length;
  return { lat, lng };
}

function nameTrip(coords: readonly LatLng[], gazetteer?: Gazetteer | null): string {
  if (!gazetteer) return 'Trip';
  const counts = new Map<string, { name: string; count: number }>();
  for (const pt of coords) {
    const city = cityOf(gazetteer, pt);
    if (!city) continue;
    const key = `${city.name}|${city.country}`;
    const cur = counts.get(key) ?? { name: city.name, count: 0 };
    cur.count++;
    counts.set(key, cur);
  }
  const top = [...counts.values()].sort((a, b) => b.count - a.count);
  if (!top.length) return 'Trip';
  if (top.length >= 2 && top[1].count >= Math.max(2, Math.ceil(top[0].count * 0.4))) {
    return `${top[0].name} & ${top[1].name}`;
  }
  return `Trip to ${top[0].name}`;
}

/**
 * Builds "On this day" and "Trip" memories from the visible photo items, their private places, and today's `YYYY-MM-DD`.
 */
export function buildMemories(
  items: readonly PhotoItem[],
  places: ReadonlyMap<string, LatLng>,
  today: string,
  gazetteer?: Gazetteer | null,
  locale?: string,
): Memory[] {
  if (!items.length || !/^\d{4}-\d{2}-\d{2}$/.test(today)) return [];
  const todayYear = Number(today.slice(0, 4));
  const todayMonthDay = today.slice(5, 10);

  const memories: Memory[] = [];

  // 1. "On this day" from previous years (exact MM-DD match, newest past year first).
  const byYear = new Map<number, PhotoItem[]>();
  for (const item of items) {
    const { day } = shotAt(item, item.card);
    if (day.slice(5, 10) !== todayMonthDay) continue;
    const year = Number(day.slice(0, 4));
    if (!Number.isFinite(year) || year >= todayYear) continue;
    (byYear.get(year) ?? byYear.set(year, []).get(year)!).push(item);
  }
  for (const year of [...byYear.keys()].sort((a, b) => b - a)) {
    const list = byYear.get(year)!;
    const ago = todayYear - year;
    const dayStr = `${year}-${todayMonthDay}`;
    memories.push({
      id: `on-this-day:${year}`,
      kind: 'on-this-day',
      title: ago === 1 ? '1 year ago' : `${ago} years ago`,
      subtitle: `${formatRange(dayStr, dayStr, todayYear, locale)} · ${mediaSummary(list)}`,
      cover: pickCover(list),
      items: list,
    });
  }

  // 2. Trips: geolocated photos clustered by time & distance away from estimated home.
  const located: { item: PhotoItem; day: string; at: number; pt: LatLng }[] = [];
  for (const item of items) {
    const pt = places.get(item.id) ?? item.facts?.place;
    if (!pt || !Number.isFinite(pt.lat) || !Number.isFinite(pt.lng)) continue;
    const shot = shotAt(item, item.card);
    located.push({ item, day: shot.day, at: shot.at, pt });
  }
  if (located.length >= 2) {
    const home = estimateHome(located.map((x) => x.pt));
    const away = home ? located.filter((x) => distanceKm(home, x.pt) > HOME_RADIUS_KM) : located;
    away.sort((a, b) => a.at - b.at);

    const clusters: (typeof away)[] = [];
    for (const entry of away) {
      const last = clusters.at(-1);
      const prev = last?.at(-1);
      if (
        last &&
        prev &&
        entry.at - prev.at <= TRIP_MAX_GAP_DAYS * DAY_MS &&
        distanceKm(prev.pt, entry.pt) <= TRIP_MAX_JUMP_KM
      ) {
        last.push(entry);
      } else {
        clusters.push([entry]);
      }
    }

    const trips = clusters
      .filter((c) => c.length >= 2)
      .sort((a, b) => b[b.length - 1].at - a[a.length - 1].at);

    for (const cluster of trips) {
      const firstDay = cluster[0].day;
      const lastDay = cluster[cluster.length - 1].day;
      const ordered = [...cluster].reverse().map((c) => c.item);
      memories.push({
        id: `trip:${firstDay}:${cluster[0].item.id}`,
        kind: 'trip',
        title: nameTrip(cluster.map((c) => c.pt), gazetteer),
        subtitle: `${formatRange(firstDay, lastDay, todayYear, locale)} · ${mediaSummary(ordered)}`,
        cover: pickCover(ordered),
        items: ordered,
      });
    }
  }

  return memories.slice(0, MAX_MEMORIES);
}
