import { useEffect, useState } from 'react';
import { nearestTown, readGazetteer, townLabel, type Gazetteer } from '../domain/placeNames';

const URL_ = '/places/cities.tsv';
const CACHE = 'notes-app-places';
let loading: Promise<Gazetteer> | null = null;
let loaded: Gazetteer | null = null;

/**
 * The world's towns, to name places on the device (`src/domain/placeNames.ts`): fetched the first time a place is
 * named, about 600 KB, and kept in the browser's cache storage so it works offline after.
 */
export function loadGazetteer(): Promise<Gazetteer> {
  loading ??= (async () => {
    let text = null as string | null;
    try {
      const cache = await caches.open(CACHE);
      const kept = await cache.match(URL_);
      if (kept) text = await kept.text();
      else {
        const res = await fetch(URL_);
        if (res.ok) {
          await cache.put(URL_, res.clone());
          text = await res.text();
        }
      }
    } catch {
      // No cache storage (a private window, an old browser): fetched as it is.
    }
    if (text === null) {
      const res = await fetch(URL_);
      text = res.ok ? await res.text() : '';
    }
    loaded = readGazetteer(text);
    return loaded;
  })().catch((err: unknown) => {
    loading = null;
    throw err;
  });
  return loading;
}

/** The towns, once loaded; null until then, or when `want` is false (nothing to name, so nothing fetched). */
export function useGazetteer(want = true): Gazetteer | null {
  const [g, setG] = useState<Gazetteer | null>(loaded);
  useEffect(() => {
    if (!want || g) return;
    let live = true;
    void loadGazetteer().then((got) => live && setG(got), () => undefined);
    return () => {
      live = false;
    };
  }, [want, g]);
  return g;
}

/** "Kyoto, Japan" for where something was written or taken; null until the towns load, or far from any. */
export function usePlaceName(at: { lat: number; lng: number } | null | undefined): string | null {
  const g = useGazetteer(!!at);
  if (!g || !at) return null;
  const town = nearestTown(g, at);
  return town ? townLabel(town) : null;
}
