import { useEffect, useState, useSyncExternalStore } from 'react';
import type { PhotoVision } from '../domain/photoVision';
import { vaultAllowsPhotoOcr } from '../domain/privacyTiers';
import type { VisionProgress } from '../photos/vision';
import { useCards, useServices } from '../state/CardsContext';
import { useDisplayPrefs } from './displayPrefs';

const NONE: ReadonlyMap<string, PhotoVision> = new Map();
const NO_HITS: ReadonlyMap<string, number> = new Map();
const IDLE: VisionProgress = { running: false, done: 0, total: 0, limited: false, unavailable: false };
const noop = () => () => undefined;

/** Recognized photo descriptions, labels and OCR text (`PhotoVisionStore`), by photo ID. */
export function usePhotoVision(): ReadonlyMap<string, PhotoVision> {
  const { photos } = useServices();
  const vision = photos.vision;
  return useSyncExternalStore(vision?.subscribe ?? noop, vision?.getState ?? (() => NONE));
}

/** Progress of an active "Scan older photos" background pass. */
export function usePhotoVisionProgress(): VisionProgress {
  const { photos } = useServices();
  const vision = photos.vision;
  return useSyncExternalStore(vision?.subscribe ?? noop, vision?.getProgress ?? (() => IDLE));
}

/**
 * Debounced semantic photo search (`photoId -> similarity score`) using Workers AI BGE-M3 embeddings scored locally
 * against all synced photo embeddings. Returns an empty map immediately when offline or query is short.
 *
 * The words searched for go to the server for it, so only with Search inside photos on, and never while a space with
 * Photo search & OCR off (or encrypted) is open among those searched: `vaultId`, or all of them (since 2026-12-08).
 */
export function useSemanticPhotoMatches(query: string, vaultId?: string): ReadonlyMap<string, number> {
  const { photos } = useServices();
  const vision = usePhotoVision();
  const [hits, setHits] = useState<ReadonlyMap<string, number>>(NO_HITS);
  const { vaults, locked } = useCards();
  const on = useDisplayPrefs().photoSearch === 'on';
  const among = vaults.some((v) => (!vaultId || v.id === vaultId) && !vaultAllowsPhotoOcr(v) && !locked.has(v.id));
  const trimmed = on && !among ? query.trim() : '';

  useEffect(() => {
    const store = photos.vision;
    if (!store || trimmed.length < 2 || !store.getEmbeddings().size) {
      setHits(NO_HITS);
      return;
    }
    let active = true;
    const timer = setTimeout(() => {
      void store.searchSemantic(trimmed).then((found) => {
        if (active) setHits(found.size ? found : NO_HITS);
      });
    }, 260);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [photos.vision, trimmed, vision]);

  return hits;
}
