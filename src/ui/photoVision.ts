import { useSyncExternalStore } from 'react';
import type { PhotoVision } from '../domain/photoVision';
import type { VisionProgress } from '../photos/vision';
import { useServices } from '../state/CardsContext';

const NONE: ReadonlyMap<string, PhotoVision> = new Map();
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
