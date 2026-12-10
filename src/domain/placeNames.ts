/**
 * Places named on the device (since 2026-12-05), from the world's towns and cities of 5,000 people or more
 * (`public/places/cities.tsv`, from GeoNames, built by scripts/buildPlaces.mjs), so naming where something was
 * written, or finding a city to go to on the map, asks no one: nothing of where entries were written leaves the
 * device, encrypted spaces' included, and it works offline once fetched.
 */

export interface Town {
  name: string;
  /** Its country's two-letter code. */
  country: string;
  lat: number;
  lng: number;
  /** Its place by size, 0 the largest. */
  rank: number;
}

export interface Gazetteer {
  towns: Town[];
  /** The towns in each one-degree square, by `cell`. */
  cells: Map<number, Town[]>;
}

const cell = (lat: number, lng: number) => (Math.floor(lat) + 90) * 400 + (Math.floor(lng) + 180);

/** The list as the file has it: a town a line, name, country, latitude and longitude, largest first. */
export function readGazetteer(text: string): Gazetteer {
  const towns: Town[] = [];
  const cells = new Map<number, Town[]>();
  for (const line of text.split('\n')) {
    const [name, country, lat, lng] = line.split('\t');
    if (!name || !lat || !lng) continue;
    const town = { name, country, lat: Number(lat), lng: Number(lng), rank: towns.length };
    towns.push(town);
    const at = cell(town.lat, town.lng);
    (cells.get(at) ?? cells.set(at, []).get(at)!).push(town);
  }
  return { towns, cells };
}

/** Kilometres between two places, near enough. */
export function distanceKm(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLng = (b.lng - a.lng) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 12742 * Math.asin(Math.min(1, Math.sqrt(h)));
}

/**
 * The town a place is in or near: the nearest within 50 km, a larger one winning over a smaller one a little nearer
 * (a city's suburb is named by the city when the city is about as near). Null out at sea or in the wilds.
 */
export function nearestTown(g: Gazetteer, at: { lat: number; lng: number }, withinKm = 50): Town | null {
  let best: Town | null = null;
  let bestScore = Infinity;
  for (let dLat = -1; dLat <= 1; dLat++)
    for (let dLng = -1; dLng <= 1; dLng++) {
      for (const town of g.cells.get(cell(at.lat + dLat, at.lng + dLng)) ?? []) {
        const km = distanceKm(at, town);
        if (km > withinKm) continue;
        // Size counts for a little: each place down the list is a hair further.
        const score = km * (1 + Math.log10(2 + town.rank) / 8);
        if (score < bestScore) {
          best = town;
          bestScore = score;
        }
      }
    }
  return best;
}

/**
 * The city a place is in or around, for grouping as a photo library's Places does: the largest town within 25 km, so
 * London's neighbourhoods are London, falling back to the nearest town further out.
 */
export function cityOf(g: Gazetteer, at: { lat: number; lng: number }, withinKm = 25): Town | null {
  let best: Town | null = null;
  for (let dLat = -1; dLat <= 1; dLat++)
    for (let dLng = -1; dLng <= 1; dLng++)
      for (const town of g.cells.get(cell(at.lat + dLat, at.lng + dLng)) ?? []) if (town.rank < (best?.rank ?? Infinity) && distanceKm(at, town) <= withinKm) best = town;
  return best ?? nearestTown(g, at);
}

/** Towns whose name starts with the words typed (any case, any accents), largest first. */
export function findTowns(g: Gazetteer, words: string, limit = 6): Town[] {
  const want = fold(words.trim());
  if (want.length < 2) return [];
  const found: Town[] = [];
  for (const town of g.towns) {
    if (!fold(town.name).startsWith(want)) continue;
    found.push(town);
    if (found.length >= limit) break;
  }
  return found;
}

/** Letters as they're typed without their marks: "Łódź" as "lodz", "Malmö" as "malmo". */
const LETTERS: Record<string, string> = { ł: 'l', ø: 'o', đ: 'd', ð: 'd', þ: 'th', ß: 'ss', æ: 'ae', œ: 'oe', ı: 'i' };
export const fold = (s: string) =>
  s
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[łøđðþßæœı]/g, (c) => LETTERS[c]);

/** A country's name in the reader's language, from its code: "JP" is "Japan". */
export function countryName(code: string, locale?: string): string {
  try {
    return new Intl.DisplayNames(locale ? [locale] : undefined, { type: 'region' }).of(code) ?? code;
  } catch {
    return code;
  }
}

/** "Kyoto, Japan". */
export const townLabel = (town: Town, locale?: string) => `${town.name}, ${countryName(town.country, locale)}`;

/**
 * The places most written in, for the Map's Places: each point named by its city (`cityOf`), the cities by how many points
 * each has, most first, with the newest point's photo, if any, for its cover.
 */
export function placesOf<P extends { lat: number; lng: number; at: number; kind: string; id: string; thumb?: string }>(g: Gazetteer, points: readonly P[]): { town: Town; count: number; cover: string | null; points: P[] }[] {
  const by = new Map<Town, P[]>();
  for (const p of points) {
    const town = cityOf(g, p);
    if (town) (by.get(town) ?? by.set(town, []).get(town)!).push(p);
  }
  return [...by]
    .map(([town, ps]) => {
      const newest = [...ps].filter((p) => p.kind === 'photo' && (p.thumb ?? p.id)).sort((a, b) => b.at - a.at)[0];
      return { town, count: ps.length, cover: newest ? (newest.thumb ?? newest.id) : null, points: ps };
    })
    .sort((a, b) => b.count - a.count || a.town.rank - b.town.rank);
}
