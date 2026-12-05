import { useMemo, useSyncExternalStore } from 'react';
import { pointOf } from '../domain/photoPlaces';
import { useServices } from '../state/CardsContext';
import type { KnownPlace } from '../photos/places';

const NONE: ReadonlyMap<string, KnownPlace> = new Map();
const noop = () => () => undefined;

/** Where photos were taken, as this account may know it (`PhotoPlaces`), by photo ID. */
export function usePhotoPlaces(): ReadonlyMap<string, KnownPlace> {
  const { photos } = useServices();
  const places = photos.places;
  return useSyncExternalStore(places?.subscribe ?? noop, places?.getState ?? (() => NONE));
}

/** Just the points, by photo ID, for the map. */
export function usePlacePoints(): ReadonlyMap<string, { lat: number; lng: number }> {
  const places = usePhotoPlaces();
  return useMemo(() => new Map([...places].flatMap(([id, k]) => (pointOf(k.place) ? [[id, pointOf(k.place)!] as const] : []))), [places]);
}
