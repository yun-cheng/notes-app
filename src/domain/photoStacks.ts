import { displayPhotoId } from './content';
import type { PhotoDay, PhotoItem } from './photos';
import { hammingDistance } from '../photos/photoHash';

/** Maximum gap between consecutive shots in a burst to chain them into one Photo Stack (debounced window). */
export const STACK_DEBOUNCE_MS = 20_000;

/**
 * Maximum 64-bit dHash Hamming distance for two consecutive shots in a time burst to stay visually stacked.
 * Generous enough for tilted/re-exposed retakes and burst portraits, while splitting unrelated subjects snapped
 * seconds apart.
 */
export const STACK_VISUAL_MAX_BITS = 18;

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
  /** Optional cached 64-bit dHashes keyed by `displayPhotoId(item.id, item.facts)`. */
  hashes?: ReadonlyMap<string, bigint | null>;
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

function shouldChain(
  prev: PhotoItem,
  curr: PhotoItem,
  hashes?: ReadonlyMap<string, bigint | null>,
): boolean {
  const tPrev = takenTimestamp(prev);
  const tCurr = takenTimestamp(curr);
  if (tPrev === null || tCurr === null) return false;
  if (Math.abs(tPrev - tCurr) > STACK_DEBOUNCE_MS) return false;
  if (hashes) {
    const idPrev = displayPhotoId(prev.id, prev.facts);
    const idCurr = displayPhotoId(curr.id, curr.facts);
    if (idPrev !== idCurr) {
      const hPrev = hashes.get(idPrev);
      const hCurr = hashes.get(idCurr);
      if (hPrev !== undefined && hPrev !== null && hCurr !== undefined && hCurr !== null) {
        if (hammingDistance(hPrev, hCurr) > STACK_VISUAL_MAX_BITS) return false;
      }
    }
  }
  return true;
}

/**
 * Returns only the photos that fall into time-debounced burst candidates (>= 2 consecutive photos within
 * `STACK_DEBOUNCE_MS`), so visual similarity hashing only ever inspects a tiny fraction of a large photo library.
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
      } else if (shouldChain(run[run.length - 1], item)) {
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
 * Groups consecutive similar photos taken within `STACK_DEBOUNCE_MS` into Google Photos-style Photo Stacks
 * (since 2026-12-06). When disabled, every photo and video renders as its own standalone tile.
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
      } else if (shouldChain(run[run.length - 1], item, options.hashes)) {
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
