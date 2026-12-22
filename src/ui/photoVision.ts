import { useEffect, useState, useSyncExternalStore } from 'react';
import { canWriteIn } from '../domain/access';
import { effectiveExpiresAt } from '../domain/chatSettings';
import { displayPhotoId, mediaItems } from '../domain/content';
import { onEveryPage } from '../domain/library';
import type { PhotoVision } from '../domain/photoVision';
import { vaultAllowsPhotoOcr } from '../domain/privacyTiers';
import type { Card, Vault } from '../domain/types';
import type { VisionProgress } from '../photos/vision';
import { useCards, useServices } from '../state/CardsContext';
import { useDisplayPrefs } from './displayPrefs';

export interface EligibleVisionPhoto {
  id: string;
  displayId: string;
  vaultId: string;
}

/** Photos in unlocked writable spaces whose privacy settings allow server Photo search & OCR (excludes view-once and disappearing/auto-delete cards). */
export function eligibleVisionPhotos(liveCards: readonly Card[], vaults: readonly Vault[], locked: ReadonlySet<string>): EligibleVisionPhoto[] {
  const eligibleVaults = new Map(vaults.filter((v) => vaultAllowsPhotoOcr(v) && canWriteIn(v, locked)).map((v) => [v.id, v]));
  const seen = new Set<string>();
  const out: EligibleVisionPhoto[] = [];
  for (const card of liveCards) {
    if (card.type === 'tag') continue;
    const vault = eligibleVaults.get(card.vaultId);
    if (!vault) continue;
    if (card.viewOnce || effectiveExpiresAt(card, vault.chat) !== null) continue;
    for (const m of onEveryPage(card, mediaItems)) {
      if (seen.has(m.id)) continue;
      const displayId = m.video ? (m.video.poster ?? '') : displayPhotoId(m.id, m.facts);
      if (!displayId) continue;
      seen.add(m.id);
      out.push({ id: m.id, displayId, vaultId: card.vaultId });
    }
  }
  return out;
}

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
