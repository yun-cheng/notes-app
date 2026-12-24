import type { Location, NavigateFunction } from 'react-router';
import { parseFilter } from '../domain/stream';
import { entryPath, type SheetState } from './paths';
import { makeRestoredFeedPostState } from './feedSpaceSession';

/**
 * Space-scoped browser navigation history isolation.
 *
 * Keeps browser Back / Forward strictly inside the active Space:
 * - Within a Space (e.g. Feed list ↔ Post detail, Space ↔ Space Settings ↔ Sources & sync,
 *   Space ↔ Trash/Archive/History), browser Back and Forward work natively.
 * - Switching to a different Space via Sidebar or Cmd+K waits for any open `useBackToClose`
 *   overlay to unwind, unwinds any sub-entries pushed inside the previous Space, bumps the
 *   Space history epoch (`__spaceEpoch`), and places the new Space at the root (with any
 *   restored Feed Post pushed cleanly on top of its feed list so both in-app Back and browser
 *   Back return to that Space's feed).
 * - If the user clicks browser Back or Forward onto a stale history entry belonging to another
 *   Space (or a previous Space epoch, e.g. stale Forward entry after switching Spaces), the
 *   capture-phase boundary guard immediately snaps back inside the current Space before React
 *   Router mounts the forbidden route.
 * - On mobile (`< 860px`), Spaces still open over `SpacesHome` (`/journal` with no vault) so Back
 *   from a Space root returns cleanly to `SpacesHome`, never to a different Space.
 */

export const SPACE_ID_KEY = '__spaceId';
export const SPACE_EPOCH_KEY = '__spaceEpoch';
export const SPACE_ROOT_KEY = '__spaceRoot';

interface HistoryUsr {
  [SPACE_ID_KEY]?: string;
  [SPACE_EPOCH_KEY]?: number;
  [SPACE_ROOT_KEY]?: boolean;
  background?: Location;
  [key: string]: unknown;
}

interface RawHistoryState {
  idx?: number;
  key?: string;
  usr?: HistoryUsr | null;
}

export interface PendingSpaceSwitch {
  epoch: number;
  targetIdx: number;
  timer: ReturnType<typeof setTimeout> | null;
  apply: () => void;
}

export interface ActiveSpaceHistory {
  spaceId: string | null;
  epoch: number;
  rootIdx: number;
  lastGoodIdx: number;
  lastGoodPath: string;
  lastGoodState: unknown;
}

const DESKTOP_MQ = '(min-width: 860px)';
const UNWIND_FALLBACK_MS = 800;

let epochCounter = 0;
let active: ActiveSpaceHistory = {
  spaceId: null,
  epoch: 0,
  rootIdx: 0,
  lastGoodIdx: 0,
  lastGoodPath: '/journal',
  lastGoodState: null,
};
let pendingSwitch: PendingSpaceSwitch | null = null;
let bounceGuardUntil = 0;
let bounceTargetIdx: number | null = null;
/** Remembers the root history index for each `(spaceId, epoch)` so popping back from `/settings` preserves rootIdx. */
const knownRootsByEpoch = new Map<string, number>();

function isDesktopViewport(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return true;
  return window.matchMedia(DESKTOP_MQ).matches;
}

function readRawHistoryState(): RawHistoryState {
  if (typeof window === 'undefined') return {};
  return ((window.history.state as RawHistoryState | null) ?? {}) as RawHistoryState;
}

function recordKnownRoot(spaceId: string, epoch: number, rootIdx: number): void {
  const key = `${spaceId}:${epoch}`;
  const prev = knownRootsByEpoch.get(key);
  if (prev === undefined || rootIdx < prev) {
    knownRootsByEpoch.set(key, rootIdx);
    if (knownRootsByEpoch.size > 64) {
      const oldest = knownRootsByEpoch.keys().next().value;
      if (oldest !== undefined) knownRootsByEpoch.delete(oldest);
    }
  }
}

export function currentHistoryIdx(): number {
  const idx = readRawHistoryState().idx;
  return typeof idx === 'number' && Number.isFinite(idx) ? idx : 0;
}

export function readHistorySpaceMeta(): { spaceId: string | null; epoch: number | null; isRoot: boolean } {
  const usr = readRawHistoryState().usr;
  const spaceId = typeof usr?.[SPACE_ID_KEY] === 'string' && usr[SPACE_ID_KEY] ? usr[SPACE_ID_KEY] : null;
  const epoch = typeof usr?.[SPACE_EPOCH_KEY] === 'number' && Number.isFinite(usr[SPACE_EPOCH_KEY]) ? usr[SPACE_EPOCH_KEY] : null;
  const isRoot = usr?.[SPACE_ROOT_KEY] === true;
  return { spaceId, epoch, isRoot };
}

export function isSpacesHomeLocation(loc: Pick<Location, 'pathname' | 'search'>): boolean {
  if (loc.pathname !== '/journal') return false;
  const f = parseFilter(new URLSearchParams(loc.search));
  return !(f.vaultId || f.tagId || f.status || f.template || f.reminder || f.when || f.archived || f.feeds || f.across);
}

/**
 * Infers the owning Space (`vaultId`) from a route location (or `null` for cross-space views like
 * Today, All Feeds, Search, Global Settings, `across=1` views, or mobile `SpacesHome`).
 */
export function inferSpaceIdFromLocation(
  loc: Pick<Location, 'pathname' | 'search' | 'state'>,
  getCardVaultId?: (cardId: string) => string | undefined,
): string | null {
  const { pathname, search } = loc;
  const params = new URLSearchParams(search);
  const across = params.get('across') === '1';

  // Explicit Space Settings routes: `/vault/:id` or `/vault/:id/:section`
  const vaultMatch = pathname.match(/^\/vault\/([^/]+)(?:\/|$)/);
  if (vaultMatch?.[1]) {
    try {
      return decodeURIComponent(vaultMatch[1]);
    } catch {
      return vaultMatch[1];
    }
  }

  // Space-scoped list/layout/place routes: `/journal?vault=V`, `/photos?vault=V`, `/trash?vault=V`, etc.
  const queryVault = params.get('vault')?.trim();
  if (queryVault && !across && params.get('feeds') !== '1') {
    return queryVault;
  }

  // Entry overlay or direct entry route: `/journal/:id`, `/card/:id`, `/card/:id/history`
  const state = loc.state as SheetState | HistoryUsr | null;
  if (state && typeof state === 'object') {
    if (typeof (state as HistoryUsr)[SPACE_ID_KEY] === 'string' && (state as HistoryUsr)[SPACE_ID_KEY]) {
      return (state as HistoryUsr)[SPACE_ID_KEY]!;
    }
    const bg = (state as SheetState).background;
    if (bg) {
      const bgSpace = inferSpaceIdFromLocation(bg, getCardVaultId);
      if (bgSpace) return bgSpace;
    }
  }

  const entryMatch = pathname.match(/^\/(?:journal|card)\/([^/]+)(?:\/history)?$/);
  if (entryMatch?.[1] && getCardVaultId) {
    try {
      const cid = decodeURIComponent(entryMatch[1]);
      return getCardVaultId(cid) ?? null;
    } catch {
      return getCardVaultId(entryMatch[1]) ?? null;
    }
  }

  return null;
}

/** Silently stamps space metadata onto the current `window.history.state.usr` without pushing or re-rendering. */
export function stampCurrentHistorySpace(spaceId: string, epoch: number, isRoot = false): void {
  if (typeof window === 'undefined' || typeof window.history.replaceState !== 'function') return;
  const raw = readRawHistoryState();
  const prevUsr = (raw.usr && typeof raw.usr === 'object' ? raw.usr : {}) as HistoryUsr;
  if (
    prevUsr[SPACE_ID_KEY] === spaceId &&
    prevUsr[SPACE_EPOCH_KEY] === epoch &&
    (!isRoot || prevUsr[SPACE_ROOT_KEY] === true)
  ) {
    return;
  }
  const nextUsr: HistoryUsr = {
    ...prevUsr,
    [SPACE_ID_KEY]: spaceId,
    [SPACE_EPOCH_KEY]: epoch,
    ...(isRoot ? { [SPACE_ROOT_KEY]: true } : {}),
  };
  try {
    window.history.replaceState({ ...raw, usr: nextUsr }, '', window.location.pathname + window.location.search + window.location.hash);
  } catch {
    // Ignore history API restrictions in sandboxed frames.
  }
}

export function getActiveSpaceHistory(): Readonly<ActiveSpaceHistory> {
  return active;
}

export function hasPendingSpaceSwitch(): boolean {
  return pendingSwitch !== null;
}

function clearPendingSwitch(): void {
  if (pendingSwitch?.timer !== null && pendingSwitch?.timer !== undefined) {
    clearTimeout(pendingSwitch.timer);
  }
  pendingSwitch = null;
}

export function resetSpaceHistory(): void {
  clearPendingSwitch();
  bounceGuardUntil = 0;
  bounceTargetIdx = null;
  knownRootsByEpoch.clear();
  active = {
    spaceId: null,
    epoch: 0,
    rootIdx: 0,
    lastGoodIdx: 0,
    lastGoodPath: '/journal',
    lastGoodState: null,
  };
}

/**
 * Called by `BackStack` whenever a non-POP navigation commits (or on initial mount).
 * Keeps `active` synchronized with the current route and stamps space metadata on in-space entries.
 */
export function syncSpaceHistoryOnCommit(
  location: Location,
  getCardVaultId?: (cardId: string) => string | undefined,
): void {
  const idx = currentHistoryIdx();
  const fullPath = `${location.pathname}${location.search}${location.hash}`;
  const usr = (location.state && typeof location.state === 'object' ? location.state : null) as HistoryUsr | null;
  const explicitSpace = typeof usr?.[SPACE_ID_KEY] === 'string' ? usr[SPACE_ID_KEY] : null;
  const explicitEpoch = typeof usr?.[SPACE_EPOCH_KEY] === 'number' ? usr[SPACE_EPOCH_KEY] : null;
  const explicitRoot = usr?.[SPACE_ROOT_KEY] === true;
  const inferred = explicitSpace ?? inferSpaceIdFromLocation(location, getCardVaultId);

  if (!inferred) {
    active = {
      spaceId: null,
      epoch: active.epoch,
      rootIdx: idx,
      lastGoodIdx: idx,
      lastGoodPath: fullPath,
      lastGoodState: location.state,
    };
    return;
  }

  if (active.spaceId !== inferred || (explicitEpoch !== null && explicitEpoch !== active.epoch)) {
    const nextEpoch = explicitEpoch ?? ++epochCounter;
    if (nextEpoch > epochCounter) epochCounter = nextEpoch;
    const savedRoot = knownRootsByEpoch.get(`${inferred}:${nextEpoch}`);
    const rootIdx = explicitRoot ? idx : savedRoot !== undefined ? Math.min(savedRoot, idx) : idx;
    recordKnownRoot(inferred, nextEpoch, rootIdx);
    active = {
      spaceId: inferred,
      epoch: nextEpoch,
      rootIdx,
      lastGoodIdx: idx,
      lastGoodPath: fullPath,
      lastGoodState: location.state,
    };
    stampCurrentHistorySpace(inferred, nextEpoch, idx === rootIdx);
    return;
  }

  // Same Space & same epoch: record latest valid in-space location and stamp metadata if caller omitted it.
  const nextRootIdx = explicitRoot ? idx : Math.min(active.rootIdx, idx);
  recordKnownRoot(inferred, active.epoch, nextRootIdx);
  active = {
    spaceId: inferred,
    epoch: active.epoch,
    rootIdx: nextRootIdx,
    lastGoodIdx: idx,
    lastGoodPath: fullPath,
    lastGoodState: location.state,
  };
  stampCurrentHistorySpace(inferred, active.epoch, explicitRoot || idx === nextRootIdx);
}

/**
 * Resynchronizes `active` after an allowed `POP` commits (e.g. pressing Back from `/settings` or
 * mobile Forward from `SpacesHome` into a previously visited Space), restoring its stamped `rootIdx`
 * so opening a post afterwards never traps the user at `rootIdx = postIdx`.
 */
export function syncSpaceHistoryOnPop(
  location: Location,
  getCardVaultId?: (cardId: string) => string | undefined,
): void {
  const idx = currentHistoryIdx();
  const fullPath = `${location.pathname}${location.search}${location.hash}`;
  const rawUsr = readRawHistoryState().usr;
  const usr = (rawUsr && typeof rawUsr === 'object' ? rawUsr : location.state && typeof location.state === 'object' ? location.state : null) as HistoryUsr | null;
  const explicitSpace = typeof usr?.[SPACE_ID_KEY] === 'string' && usr[SPACE_ID_KEY] ? usr[SPACE_ID_KEY] : null;
  const explicitEpoch = typeof usr?.[SPACE_EPOCH_KEY] === 'number' ? usr[SPACE_EPOCH_KEY] : null;
  const explicitRoot = usr?.[SPACE_ROOT_KEY] === true;
  const inferred = explicitSpace ?? inferSpaceIdFromLocation(location, getCardVaultId);

  if (!inferred) {
    active = {
      spaceId: null,
      epoch: active.epoch,
      rootIdx: idx,
      lastGoodIdx: idx,
      lastGoodPath: fullPath,
      lastGoodState: location.state,
    };
    return;
  }

  const nextEpoch = explicitEpoch ?? (active.spaceId === inferred ? active.epoch : ++epochCounter);
  if (nextEpoch > epochCounter) epochCounter = nextEpoch;
  const savedRoot = knownRootsByEpoch.get(`${inferred}:${nextEpoch}`);
  const rootIdx = explicitRoot
    ? idx
    : savedRoot !== undefined
      ? Math.min(savedRoot, idx)
      : active.spaceId === inferred && active.epoch === nextEpoch
        ? Math.min(active.rootIdx, idx)
        : idx;
  recordKnownRoot(inferred, nextEpoch, rootIdx);
  active = {
    spaceId: inferred,
    epoch: nextEpoch,
    rootIdx,
    lastGoodIdx: idx,
    lastGoodPath: fullPath,
    lastGoodState: location.state,
  };
  stampCurrentHistorySpace(inferred, nextEpoch, explicitRoot || idx === rootIdx);
}

/**
 * Evaluates a `POP` (browser Back / Forward) event against the active Space boundary.
 * Returns:
 * - `'pending-switch'`: a space-switch unwind landed and its target navigation was dispatched.
 * - `'blocked'`: the POP crossed into another Space or stale epoch and was bounced back cleanly.
 * - `'allowed'`: normal within-space Back/Forward (or mobile return to `SpacesHome`).
 */
export function interceptSpacePop(
  opts: {
    getCardVaultId?: (cardId: string) => string | undefined;
    isOverlayUnwinding?: boolean;
    navigate?: NavigateFunction | null;
  } = {},
): 'pending-switch' | 'blocked' | 'allowed' {
  const landedIdx = currentHistoryIdx();

  // 1. Complete any in-flight desktop Space-switch unwind FIRST so the previous Space never flashes.
  if (pendingSwitch) {
    if (landedIdx <= pendingSwitch.targetIdx) {
      const apply = pendingSwitch.apply;
      clearPendingSwitch();
      apply();
      return 'pending-switch';
    }
    return 'pending-switch';
  }

  // 2. If we are currently landing back from our own bounce guard, absorb cleanly.
  if (bounceTargetIdx !== null && Date.now() < bounceGuardUntil) {
    if (landedIdx === bounceTargetIdx) {
      bounceTargetIdx = null;
      bounceGuardUntil = 0;
      return 'blocked';
    }
  } else {
    bounceTargetIdx = null;
  }

  if (opts.isOverlayUnwinding) {
    return 'allowed';
  }

  const raw = readRawHistoryState();
  const landedUsr = (raw.usr && typeof raw.usr === 'object' ? raw.usr : null) as HistoryUsr | null;
  const locLike = {
    pathname: typeof window !== 'undefined' ? window.location.pathname : '/journal',
    search: typeof window !== 'undefined' ? window.location.search : '',
    hash: typeof window !== 'undefined' ? window.location.hash : '',
    state: landedUsr,
  };
  const landedSpaceId =
    (typeof landedUsr?.[SPACE_ID_KEY] === 'string' && landedUsr[SPACE_ID_KEY] ? landedUsr[SPACE_ID_KEY] : null) ??
    inferSpaceIdFromLocation(locLike, opts.getCardVaultId);
  const landedEpoch = typeof landedUsr?.[SPACE_EPOCH_KEY] === 'number' ? landedUsr[SPACE_EPOCH_KEY] : null;
  const landedIsRoot = landedUsr?.[SPACE_ROOT_KEY] === true;

  // If we were on a non-Space route (e.g. `/settings`, `/search`, mobile `SpacesHome`), allow popping
  // back into a Space and immediately resync `active` (preserving its stamped rootIdx!).
  if (!active.spaceId) {
    if (landedSpaceId) {
      const nextEpoch = landedEpoch ?? ++epochCounter;
      if (nextEpoch > epochCounter) epochCounter = nextEpoch;
      const savedRoot = knownRootsByEpoch.get(`${landedSpaceId}:${nextEpoch}`);
      const rootIdx = landedIsRoot ? landedIdx : savedRoot !== undefined ? Math.min(savedRoot, landedIdx) : landedIdx;
      recordKnownRoot(landedSpaceId, nextEpoch, rootIdx);
      active = {
        spaceId: landedSpaceId,
        epoch: nextEpoch,
        rootIdx,
        lastGoodIdx: landedIdx,
        lastGoodPath: `${locLike.pathname}${locLike.search}${locLike.hash}`,
        lastGoodState: landedUsr,
      };
    }
    return 'allowed';
  }

  const desktop = isDesktopViewport();

  // Mobile Back from Space root to SpacesHome (`/journal`) is always allowed.
  if (!desktop && isSpacesHomeLocation(locLike)) {
    active = {
      spaceId: null,
      epoch: active.epoch,
      rootIdx: landedIdx,
      lastGoodIdx: landedIdx,
      lastGoodPath: `${locLike.pathname}${locLike.search}`,
      lastGoodState: landedUsr,
    };
    return 'allowed';
  }

  const sameSpace = landedSpaceId === active.spaceId;
  const sameEpoch = landedEpoch === null || landedEpoch === active.epoch;
  const beforeRootOnDesktop = desktop && landedIdx < active.rootIdx;
  const crossedSpace = !sameSpace || !sameEpoch || beforeRootOnDesktop;

  if (!crossedSpace) {
    // Valid within-space Back or Forward (e.g. Feed list ↔ Post detail, Space ↔ Space Settings).
    active = {
      ...active,
      lastGoodIdx: landedIdx,
      lastGoodPath: `${locLike.pathname}${locLike.search}${locLike.hash}`,
      lastGoodState: landedUsr,
    };
    return 'allowed';
  }

  // Block cross-space Back/Forward leak and snap right back to the active Space's last valid entry!
  const delta = active.lastGoodIdx - landedIdx;
  if (delta !== 0 && typeof window !== 'undefined' && typeof window.history.go === 'function') {
    bounceTargetIdx = active.lastGoodIdx;
    bounceGuardUntil = Date.now() + 800;
    window.history.go(delta);
  } else if (opts.navigate) {
    void opts.navigate(active.lastGoodPath, { replace: true, state: active.lastGoodState });
  }
  return 'blocked';
}

export interface SwitchToSpaceOptions {
  targetSpaceId: string;
  to: string;
  state?: unknown;
  /** When restoring a remembered Feed Post, place its background feed list at the Space root and push the post on top. */
  restorePost?: { cardId: string; backgroundPath: string } | null;
  /** True on mobile `SpacesHome` (`account` present) so tapping a Space pushes over `SpacesHome`. */
  pushFromMobileHome?: boolean;
  /** Optional hook to close any active `useBackToClose` overlays before switching. */
  dismissOverlays?: () => void;
  /** Optional hook to wait for overlay unwind before measuring history depth / replacing (`afterClosing`). */
  afterOverlayClose?: (go: () => void) => void;
}

/**
 * Switches cleanly to `targetSpaceId` while isolating browser Back/Forward history to the new Space:
 * - Waits for any `useBackToClose` overlay mark to unwind BEFORE measuring Space depth.
 * - Unwinds any sub-entries pushed inside the previous Space (posts, settings, trash, archive, history)
 *   so pressing Back in the new Space never lands in the old Space.
 * - Stamps a fresh `__spaceEpoch` so any stale Forward entries from the old Space are blocked by `interceptSpacePop`.
 * - For restored Feed Posts, places the Space's feed view underneath the post so both in-app Back and
 *   browser Back return to that Space's feed list.
 */
export function switchToSpace(navigate: NavigateFunction, opts: SwitchToSpaceOptions): void {
  const { targetSpaceId, to, state, restorePost, pushFromMobileHome = false } = opts;
  clearPendingSwitch();
  opts.dismissOverlays?.();

  const nextEpoch = ++epochCounter;
  const runNavigate = (replaceRoot: boolean) => {
    const rootStateBase =
      state && typeof state === 'object' ? { ...(state as Record<string, unknown>) } : {};
    if (restorePost) {
      const bgState: HistoryUsr = {
        [SPACE_ID_KEY]: targetSpaceId,
        [SPACE_EPOCH_KEY]: nextEpoch,
        [SPACE_ROOT_KEY]: true,
      };
      const postState: HistoryUsr = {
        ...(makeRestoredFeedPostState(restorePost.backgroundPath) as unknown as Record<string, unknown>),
        [SPACE_ID_KEY]: targetSpaceId,
        [SPACE_EPOCH_KEY]: nextEpoch,
      };
      const expectedRootIdx = replaceRoot ? currentHistoryIdx() : currentHistoryIdx() + 1;
      recordKnownRoot(targetSpaceId, nextEpoch, expectedRootIdx);
      active = {
        spaceId: targetSpaceId,
        epoch: nextEpoch,
        rootIdx: expectedRootIdx,
        lastGoodIdx: expectedRootIdx + 1,
        lastGoodPath: entryPath(restorePost.cardId),
        lastGoodState: postState,
      };
      void navigate(restorePost.backgroundPath, { replace: replaceRoot, state: bgState });
      void navigate(entryPath(restorePost.cardId), { state: postState });
      return;
    }

    const nextState: HistoryUsr = {
      ...rootStateBase,
      [SPACE_ID_KEY]: targetSpaceId,
      [SPACE_EPOCH_KEY]: nextEpoch,
      [SPACE_ROOT_KEY]: true,
    };
    const expectedRootIdx = replaceRoot ? currentHistoryIdx() : currentHistoryIdx() + 1;
    recordKnownRoot(targetSpaceId, nextEpoch, expectedRootIdx);
    active = {
      spaceId: targetSpaceId,
      epoch: nextEpoch,
      rootIdx: expectedRootIdx,
      lastGoodIdx: expectedRootIdx,
      lastGoodPath: to,
      lastGoodState: nextState,
    };
    void navigate(to, { replace: replaceRoot, state: nextState });
  };

  // Run the actual history unwind + navigation only AFTER any open overlay mark has finished unwinding,
  // so `currentHistoryIdx()` never double-counts an overlay entry or races `BackStack`'s `scheduleSettle()`.
  const executeSwitch = () => {
    if (pushFromMobileHome) {
      runNavigate(false);
      return;
    }

    const curIdx = currentHistoryIdx();
    const unwindSteps = active.spaceId && curIdx > active.rootIdx ? curIdx - active.rootIdx : 0;
    if (unwindSteps > 0 && typeof window !== 'undefined' && typeof window.history.go === 'function') {
      const targetIdx = active.rootIdx;
      const apply = () => runNavigate(true);
      const timer = setTimeout(() => {
        if (pendingSwitch?.epoch === nextEpoch) {
          clearPendingSwitch();
          apply();
        }
      }, UNWIND_FALLBACK_MS);
      pendingSwitch = { epoch: nextEpoch, targetIdx, timer, apply };
      window.history.go(-unwindSteps);
      return;
    }

    runNavigate(true);
  };

  if (opts.afterOverlayClose) opts.afterOverlayClose(executeSwitch);
  else executeSwitch();
}
