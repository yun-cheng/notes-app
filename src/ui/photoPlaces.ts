import { useMemo, useSyncExternalStore } from 'react';
import { pointOf } from '../domain/photoPlaces';
import { useCardsSelect, useServices } from '../state/CardsContext';
import type { KnownPlace } from '../photos/places';

const NONE: ReadonlyMap<string, KnownPlace> = new Map();
const noop = () => () => undefined;

/** Where photos were taken, as this account may know it (`PhotoPlaces`), filtered against locked and non-sharing spaces. */
export function usePhotoPlaces(): ReadonlyMap<string, KnownPlace> {
  const { photos } = useServices();
  const places = photos.places;
  const raw = useSyncExternalStore(places?.subscribe ?? noop, places?.getState ?? (() => NONE));
  const { vaults, locked } = useCardsSelect(
    (v) => ({ vaults: v.vaults, locked: v.locked }),
    (a, b) => a.vaults === b.vaults && a.locked === b.locked,
  );
  return useMemo(() => {
    if (!raw.size) return NONE;
    const byId = new Map(vaults.map((v) => [v.id, v]));
    let dropped = false;
    const filtered = new Map<string, KnownPlace>();
    for (const [id, k] of raw) {
      if (locked.has(k.vaultId) || (!k.mine && !byId.get(k.vaultId)?.chat?.sharePlaces)) {
        dropped = true;
        continue;
      }
      filtered.set(id, k);
    }
    return dropped ? filtered : raw;
  }, [raw, vaults, locked]);
}

/** Just the points, by photo ID, for the map. */
export function usePlacePoints(): ReadonlyMap<string, { lat: number; lng: number }> {
  const places = usePhotoPlaces();
  return useMemo(() => new Map([...places].flatMap(([id, k]) => (pointOf(k.place) ? [[id, pointOf(k.place)!] as const] : []))), [places]);
}
