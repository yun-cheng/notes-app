import { fromBase64, toBase64 } from './base64';
import type { PlacePatch } from './exifPlace';

/**
 * Where a photo was taken, kept for the person who added it (since 2026-12-05), apart from the entry everyone in its
 * space reads: on the server (`photo_places`), sealed with the space's key in an encrypted space, and sent to
 * everyone in the space only when it shares photo locations (`sharePlaces`), else to its owner alone. With it, the
 * bytes taken out of the photo's files where that was done before they left the device, by attachment ID, to put back
 * for its owner (`applyPatch`).
 */
export interface PhotoPlace {
  lat?: number;
  lng?: number;
  patches?: Record<string, PlacePatch>;
  /**
   * A video's bytes that say where it was shot, offset and length (since 2026-12-06): readable, so the server blanks
   * them in what it sends to those its space doesn't show where, piece by piece as a video plays.
   */
  hide?: [number, number][];
}

/** A place as the server keeps it, readable: what's sealed is sealed around this. */
export function placeJson(place: PhotoPlace): string {
  return JSON.stringify({
    ...(place.lat !== undefined && place.lng !== undefined ? { lat: place.lat, lng: place.lng } : {}),
    ...(place.patches && Object.keys(place.patches).length
      ? { patches: Object.fromEntries(Object.entries(place.patches).map(([id, patch]) => [id, patch.map(([at, was]) => [at, toBase64(was)])])) }
      : {}),
    ...(place.hide?.length ? { hide: place.hide } : {}),
  });
}

/** A place read back; null for anything that isn't one. */
export function parsePlace(text: string): PhotoPlace | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as { lat?: unknown; lng?: unknown; patches?: unknown; hide?: unknown };
  const place: PhotoPlace = {};
  if (typeof o.lat === 'number' && typeof o.lng === 'number' && Math.abs(o.lat) <= 90 && Math.abs(o.lng) <= 180) {
    place.lat = o.lat;
    place.lng = o.lng;
  }
  if (o.patches && typeof o.patches === 'object') {
    const patches: Record<string, PlacePatch> = {};
    for (const [id, runs] of Object.entries(o.patches as Record<string, unknown>)) {
      if (!Array.isArray(runs)) continue;
      const patch = runs.flatMap((r): PlacePatch => (Array.isArray(r) && typeof r[0] === 'number' && typeof r[1] === 'string' ? [[r[0], fromBase64(r[1])]] : []));
      if (patch.length) patches[id] = patch;
    }
    if (Object.keys(patches).length) place.patches = patches;
  }
  const hide = hideRanges(o.hide);
  if (hide.length) place.hide = hide;
  return place;
}

/** A place's point, when it has one. */
export const pointOf = (place: PhotoPlace | undefined): { lat: number; lng: number } | undefined =>
  place && place.lat !== undefined && place.lng !== undefined ? { lat: place.lat, lng: place.lng } : undefined;

/** A video's bytes to blank (`PhotoPlace.hide`), each a whole, sane offset and length; none for anything else. */
export function hideRanges(raw: unknown): [number, number][] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((r): [number, number][] =>
    Array.isArray(r) && Number.isSafeInteger(r[0]) && Number.isSafeInteger(r[1]) && r[0] >= 0 && r[1] > 0 && r[1] <= 4096 ? [[r[0], r[1]]] : [],
  ).slice(0, 16);
}
