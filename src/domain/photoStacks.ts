import { displayPhotoId } from './content';
import type { PhotoDay, PhotoItem } from './photos';
import { isVisuallySimilar, type PhotoSignature } from '../photos/photoHash';

/** Maximum gap between consecutive shots in a burst to consider chaining them into one Photo Stack (debounced window). */
export const STACK_DEBOUNCE_MS = 20_000;

/** One tile slot on the Photos page: either a standalone photo/video or a collapsed Photo Stack of >= 2 photos. */
export interface PhotoSlot {
  /** Stable slot ID (its displayed Top pick's photo ID). */
  id: string;
  /** The photo or video rendered on the grid tile (Top pick when stacked). */
  top: PhotoItem;
  /** All items in this slot (length 1 for standalone; >= 2 in chronological order oldest->newest for a Photo Stack). */
  items: PhotoItem[];
  /** Stable key identifying this stack's members (for persisting manual Unstack / Top pick choices). */
  stackKey?: string;
}

export interface StackedPhotoDay {
  day: string;
  slots: PhotoSlot[];
}

export interface StackOptions {
  enabled: boolean;
  /** Perceptual visual signatures keyed by `displayPhotoId(item.id, item.facts)`. Stacking requires visual confirmation. */
  signatures?: ReadonlyMap<string, PhotoSignature | null>;
  /** Stack keys explicitly unstacked by the user. */
  unstacked?: ReadonlySet<string>;
  /** User-chosen Top pick photo ID keyed by `stackKey`. */
  topPicks?: ReadonlyMap<string, string>;
}

/**
 * Shot timestamp in ms ONLY when the photo carries an actual `taken` timestamp. Photos without `taken` return
 * `null` so batch-uploading unrelated screenshots or files never falsely stacks them by `createdAt`.
 */
export function takenTimestamp(item: Pick<PhotoItem, 'video' | 'facts'>): number | null {
  if (item.video) return null;
  const taken = item.facts?.taken;
  if (!taken) return null;
  const ms = Date.parse(taken);
  return Number.isFinite(ms) ? ms : null;
}

/** Stable identifier for a group of stacked photo IDs. */
export const stackKeyOf = (items: readonly PhotoItem[]): string =>
  items
    .map((i) => i.id)
    .sort()
    .join('|');

/** Scores a shot in a Photo Stack to pick the automatic Top pick: favourite > edited > Live > original > resolution > earliest. */
function topPickScore(item: PhotoItem): number {
  let score = 0;
  if (item.facts?.favorite) score += 10_000;
  if (item.facts?.edit) score += 5_000;
  if (item.facts?.motion) score += 2_000;
  if (item.facts?.original) score += 1_500;
  const w = item.facts?.original?.width ?? 0;
  const h = item.facts?.original?.height ?? 0;
  score += Math.min(500, Math.round((w * h) / 100_000));
  return score;
}

/** Chooses the automatic Top pick from a Photo Stack. */
export function bestInStack(items: readonly PhotoItem[]): PhotoItem {
  let best = items[0];
  let bestScore = topPickScore(best);
  for (let i = 1; i < items.length; i++) {
    const s = topPickScore(items[i]);
    const atCur = takenTimestamp(items[i]) ?? items[i].card.createdAt;
    const atBest = takenTimestamp(best) ?? best.card.createdAt;
    if (s > bestScore || (s === bestScore && atCur < atBest)) {
      best = items[i];
      bestScore = s;
    }
  }
  return best;
}

function withinTimeWindow(prev: PhotoItem, curr: PhotoItem): boolean {
  const tPrev = takenTimestamp(prev);
  const tCurr = takenTimestamp(curr);
  if (tPrev === null || tCurr === null) return false;
  return Math.abs(tPrev - tCurr) <= STACK_DEBOUNCE_MS;
}

function visuallyMatches(
  a: PhotoItem,
  b: PhotoItem,
  signatures?: ReadonlyMap<string, PhotoSignature | null>,
): boolean {
  const idA = displayPhotoId(a.id, a.facts);
  const idB = displayPhotoId(b.id, b.facts);
  if (idA === idB) return true;
  if (!signatures) return false;
  const sigA = signatures.get(idA);
  const sigB = signatures.get(idB);
  if (!sigA || !sigB) return false;
  return isVisuallySimilar(sigA, sigB);
}

/**
 * Joins `curr` into `run` only when:
 * 1. It is within `STACK_DEBOUNCE_MS` of the previous shot, AND
 * 2. It is visually confirmed similar to BOTH the previous shot AND the stack's anchor shot (preventing moving-train
 *    / panning drift from chaining unrelated scenes into one stack).
 */
function canJoinStack(
  run: readonly PhotoItem[],
  curr: PhotoItem,
  signatures?: ReadonlyMap<string, PhotoSignature | null>,
): boolean {
  const prev = run[run.length - 1];
  if (!withinTimeWindow(prev, curr)) return false;
  if (!visuallyMatches(prev, curr, signatures)) return false;
  if (run.length > 1 && !visuallyMatches(run[0], curr, signatures)) return false;
  return true;
}

/**
 * Returns only the photos that fall into time-debounced burst candidates (>= 2 consecutive photos within
 * `STACK_DEBOUNCE_MS`), so visual signature hashing only ever inspects a tiny fraction of a large photo library.
 */
export function findBurstCandidates(days: readonly PhotoDay[]): PhotoItem[] {
  const candidates: PhotoItem[] = [];
  for (const day of days) {
    let run: PhotoItem[] = [];
    const flush = () => {
      if (run.length >= 2) candidates.push(...run);
      run = [];
    };
    for (const item of day.items) {
      if (item.video || takenTimestamp(item) === null) {
        flush();
        continue;
      }
      if (!run.length) {
        run.push(item);
      } else if (withinTimeWindow(run[run.length - 1], item)) {
        run.push(item);
      } else {
        flush();
        run.push(item);
      }
    }
    flush();
  }
  return candidates;
}

/**
 * Groups consecutive visually similar photos taken within `STACK_DEBOUNCE_MS` into Google Photos-style Photo Stacks
 * (since 2026-12-06). Never stacks on time alone: shots stay separate until perceptual similarity confirms they share
 * the same scene/subject. When disabled, every photo and video renders as its own standalone tile.
 */
export function stackPhotoDays(days: readonly PhotoDay[], options: StackOptions): StackedPhotoDay[] {
  if (!options.enabled) {
    return days.map((d) => ({
      day: d.day,
      slots: d.items.map((item) => ({ id: item.id, top: item, items: [item] })),
    }));
  }

  return days.map((day) => {
    const slots: PhotoSlot[] = [];
    let run: PhotoItem[] = [];

    const flush = () => {
      if (!run.length) return;
      if (run.length === 1) {
        slots.push({ id: run[0].id, top: run[0], items: run });
        run = [];
        return;
      }
      const key = stackKeyOf(run);
      if (options.unstacked?.has(key)) {
        for (const item of run) slots.push({ id: item.id, top: item, items: [item] });
        run = [];
        return;
      }
      // Order stack shots chronologically (oldest -> newest) so burst filmstrip reads left-to-right.
      const ordered = [...run].sort((a, b) => (takenTimestamp(a) ?? a.card.createdAt) - (takenTimestamp(b) ?? b.card.createdAt));
      const manualId = options.topPicks?.get(key);
      const top = (manualId && ordered.find((i) => i.id === manualId)) || bestInStack(ordered);
      slots.push({ id: top.id, top, items: ordered, stackKey: key });
      run = [];
    };

    for (const item of day.items) {
      if (item.video || takenTimestamp(item) === null) {
        flush();
        slots.push({ id: item.id, top: item, items: [item] });
        continue;
      }
      if (!run.length) {
        run.push(item);
      } else if (canJoinStack(run, item, options.signatures)) {
        run.push(item);
      } else {
        flush();
        run.push(item);
      }
    }
    flush();

    return { day: day.day, slots };
  });
}
