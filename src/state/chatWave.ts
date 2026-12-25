import { useEffect, useSyncExternalStore } from 'react';
import { expiredCardsToDelete } from '../domain/autoArchive';
import type { CardLocation, LiveLocation } from '../domain/types';
import { fetchViewOnceState, markCardViewedOnce } from '../sync/http';
import type { ViewOnceRecord } from '../sync/protocol';
import { useServices } from './CardsContext';

// ── View-Once Consumption Store ────────────────────────────────────────────

const VIEW_ONCE_PREFIX = 'notes-app:view-once:';
const VIEW_ONCE_PENDING_PREFIX = 'notes-app:view-once-pending:';
let viewOnceAccount = '';
let viewOnceMap: Record<string, ViewOnceRecord> = {};
const viewOnceListeners = new Set<() => void>();

function readPendingViewOnce(accountId: string): string[] {
  try {
    const raw = localStorage.getItem(`${VIEW_ONCE_PENDING_PREFIX}${accountId}`);
    const parsed = raw ? (JSON.parse(raw) as unknown) : [];
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function writePendingViewOnce(accountId: string, ids: string[]) {
  try {
    if (ids.length) localStorage.setItem(`${VIEW_ONCE_PENDING_PREFIX}${accountId}`, JSON.stringify(ids));
    else localStorage.removeItem(`${VIEW_ONCE_PENDING_PREFIX}${accountId}`);
  } catch {
    // Ignore storage refusal.
  }
}

export async function flushPendingViewOnce(accountId: string): Promise<void> {
  if (!accountId || accountId === 'local' || viewOnceAccount !== accountId) return;
  const pending = readPendingViewOnce(accountId);
  if (!pending.length) return;
  const remaining: string[] = [];
  for (const cardId of pending) {
    if (viewOnceAccount !== accountId) return;
    try {
      await markCardViewedOnce(cardId, accountId);
    } catch {
      remaining.push(cardId);
    }
  }
  if (viewOnceAccount !== accountId) return;
  writePendingViewOnce(accountId, remaining);
}

function emitViewOnce() {
  viewOnceListeners.forEach((l) => l());
}

/** Clears in-memory view-once cache synchronously on sign-out or account switch. */
export function resetViewOnceState(): void {
  if (!viewOnceAccount && Object.keys(viewOnceMap).length === 0) return;
  viewOnceAccount = '';
  viewOnceMap = {};
  emitViewOnce();
}

function readLocalViewOnce(accountId: string): Record<string, ViewOnceRecord> {
  try {
    const raw = localStorage.getItem(`${VIEW_ONCE_PREFIX}${accountId}`);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return parsed as Record<string, ViewOnceRecord>;
  } catch {
    return {};
  }
}

function writeLocalViewOnce(accountId: string, map: Record<string, ViewOnceRecord>) {
  try {
    localStorage.setItem(`${VIEW_ONCE_PREFIX}${accountId}`, JSON.stringify(map));
  } catch {
    // Ignore storage quota errors.
  }
}

export function initViewOnceAccount(accountId: string) {
  if (viewOnceAccount === accountId) return;
  viewOnceAccount = accountId;
  viewOnceMap = readLocalViewOnce(accountId);
  emitViewOnce();
}

export async function refreshViewOnceFromServer(accountId: string): Promise<void> {
  if (!accountId || accountId === 'local' || viewOnceAccount !== accountId) return;
  try {
    const { viewed } = await fetchViewOnceState(accountId);
    if (viewOnceAccount !== accountId) return;
    const merged: Record<string, ViewOnceRecord> = { ...viewOnceMap };
    for (const [id, rec] of Object.entries(viewed)) {
      const prev = merged[id];
      merged[id] = {
        viewedAt: rec.viewedAt ?? prev?.viewedAt ?? null,
        viewedByOther: rec.viewedByOther || !!prev?.viewedByOther,
      };
    }
    viewOnceMap = merged;
    writeLocalViewOnce(accountId, merged);
    emitViewOnce();
  } catch {
    // Offline or demo account — keep local state.
  }
}

export async function consumeViewOnce(cardId: string, accountId: string): Promise<number> {
  const now = Date.now();
  const prev = viewOnceMap[cardId];
  const viewedAt = prev?.viewedAt ?? now;
  viewOnceMap = {
    ...viewOnceMap,
    [cardId]: { viewedAt, viewedByOther: prev?.viewedByOther ?? false },
  };
  if (accountId) writeLocalViewOnce(accountId, viewOnceMap);
  emitViewOnce();
  if (accountId && accountId !== 'local') {
    const prevPending = readPendingViewOnce(accountId);
    if (!prevPending.includes(cardId)) writePendingViewOnce(accountId, [...prevPending, cardId]);
    try {
      const res = await markCardViewedOnce(cardId, accountId);
      if (viewOnceAccount !== accountId) return viewedAt;
      writePendingViewOnce(accountId, readPendingViewOnce(accountId).filter((id) => id !== cardId));
      if (res.viewedAt) {
        viewOnceMap = {
          ...viewOnceMap,
          [cardId]: { viewedAt: res.viewedAt, viewedByOther: viewOnceMap[cardId]?.viewedByOther ?? false },
        };
        writeLocalViewOnce(accountId, viewOnceMap);
        emitViewOnce();
        return res.viewedAt;
      }
    } catch {
      // Queued in pendingViewOnce for retry on reconnect.
    }
  }
  return viewedAt;
}

export function useViewOnceRecord(cardId: string): ViewOnceRecord | undefined {
  const map = useSyncExternalStore(
    (cb) => {
      viewOnceListeners.add(cb);
      return () => void viewOnceListeners.delete(cb);
    },
    () => viewOnceMap,
  );
  return map[cardId];
}

// ── Live Location Sharing Manager ──────────────────────────────────────────

export interface ActiveLiveShare {
  cardId: string;
  vaultId: string;
  expiresAt: number;
  updatedAt: number;
}

interface LiveShareHandle extends ActiveLiveShare {
  watchId: number | null;
  expiryTimer: number;
  lastWriteAt: number;
  stop: () => Promise<void>;
}

const activeLiveShares = new Map<string, LiveShareHandle>();
let liveSnapshot: readonly ActiveLiveShare[] = [];
const liveListeners = new Set<() => void>();

function emitLiveShares() {
  liveSnapshot = [...activeLiveShares.values()].map(({ cardId, vaultId, expiresAt, updatedAt }) => ({
    cardId,
    vaultId,
    expiresAt,
    updatedAt,
  }));
  liveListeners.forEach((l) => l());
}

export function useActiveLiveShares(): readonly ActiveLiveShare[] {
  return useSyncExternalStore(
    (cb) => {
      liveListeners.add(cb);
      return () => void liveListeners.delete(cb);
    },
    () => liveSnapshot,
  );
}

const MIN_UPDATE_INTERVAL_MS = 15_000;

export function startLiveLocationTracking(opts: {
  cardId: string;
  vaultId: string;
  expiresAt: number;
  initialLocation: CardLocation;
  updateCard: (cardId: string, loc: CardLocation, live: LiveLocation) => Promise<void>;
}): void {
  stopLiveLocationTracking(opts.cardId, false);
  const now = Date.now();
  const remaining = opts.expiresAt - now;
  if (remaining <= 0) return;

  let latestLoc = opts.initialLocation;
  const stop = async () => {
    const handle = activeLiveShares.get(opts.cardId);
    if (!handle) return;
    activeLiveShares.delete(opts.cardId);
    if (handle.watchId !== null && typeof navigator !== 'undefined' && navigator.geolocation) {
      navigator.geolocation.clearWatch(handle.watchId);
    }
    window.clearTimeout(handle.expiryTimer);
    emitLiveShares();
    try {
      await opts.updateCard(opts.cardId, latestLoc, {
        active: false,
        expiresAt: opts.expiresAt,
        updatedAt: Date.now(),
      });
    } catch {
      // Best-effort mark stopped.
    }
  };

  const expiryTimer = window.setTimeout(() => {
    void stop();
  }, remaining);

  let watchId: number | null = null;
  if (typeof navigator !== 'undefined' && navigator.geolocation) {
    watchId = navigator.geolocation.watchPosition(
      (pos) => {
        const cur = activeLiveShares.get(opts.cardId);
        if (!cur) return;
        const t = Date.now();
        if (t >= cur.expiresAt) {
          void cur.stop();
          return;
        }
        latestLoc = {
          lat: Number(pos.coords.latitude.toFixed(6)),
          lng: Number(pos.coords.longitude.toFixed(6)),
        };
        if (t - cur.lastWriteAt < MIN_UPDATE_INTERVAL_MS) return;
        cur.lastWriteAt = t;
        cur.updatedAt = t;
        emitLiveShares();
        const heading = typeof pos.coords.heading === 'number' && Number.isFinite(pos.coords.heading) ? Math.round(pos.coords.heading) : undefined;
        const speed = typeof pos.coords.speed === 'number' && Number.isFinite(pos.coords.speed) ? Number(pos.coords.speed.toFixed(2)) : undefined;
        void opts.updateCard(opts.cardId, latestLoc, {
          active: true,
          expiresAt: cur.expiresAt,
          updatedAt: t,
          ...(heading !== undefined ? { heading } : {}),
          ...(speed !== undefined ? { speed } : {}),
        }).catch(() => undefined);
      },
      () => {
        // Keep active until timeout or manual stop even if a single GPS reading hiccups.
      },
      { enableHighAccuracy: true, maximumAge: 10_000, timeout: 15_000 },
    );
  }

  activeLiveShares.set(opts.cardId, {
    cardId: opts.cardId,
    vaultId: opts.vaultId,
    expiresAt: opts.expiresAt,
    updatedAt: now,
    watchId,
    expiryTimer,
    lastWriteAt: now,
    stop,
  });
  emitLiveShares();
}

export function stopLiveLocationTracking(cardId: string, writeStopped = true): void {
  const handle = activeLiveShares.get(cardId);
  if (!handle) return;
  if (writeStopped) {
    void handle.stop();
    return;
  }
  activeLiveShares.delete(cardId);
  if (handle.watchId !== null && typeof navigator !== 'undefined' && navigator.geolocation) {
    navigator.geolocation.clearWatch(handle.watchId);
  }
  window.clearTimeout(handle.expiryTimer);
  emitLiveShares();
}

export function stopLiveSharesForVault(vaultId: string): void {
  for (const h of [...activeLiveShares.values()]) {
    if (h.vaultId === vaultId) void h.stop();
  }
}

export function stopAllLiveShares(): void {
  for (const h of [...activeLiveShares.values()]) {
    void h.stop();
  }
}

// ── Background Watcher Hook (mounted once in Layout) ───────────────────────

/**
 * Syncs view-once consumption, sweeps expired disappearing entries on the client (for E2EE & offline),
 * and stops active live-location shares automatically when a space is locked or on sign-out.
 */
export function useChatWaveWatchers() {
  const { repo, engine, accountId, latest, subscribe } = useServices();

  useEffect(() => {
    initViewOnceAccount(accountId);
    const hasViewOnce = () => latest().index.live.some((c) => !!c.viewOnce);
    void flushPendingViewOnce(accountId).then(() => refreshViewOnceFromServer(accountId));
    const onOnline = () => void flushPendingViewOnce(accountId).then(() => refreshViewOnceFromServer(accountId));
    const onWake = (ev: Event) => {
      const detail = (ev as CustomEvent<{ accountId?: string }>).detail;
      if (!detail?.accountId || detail.accountId === accountId) {
        if (hasViewOnce()) void flushPendingViewOnce(accountId).then(() => refreshViewOnceFromServer(accountId));
      }
    };
    window.addEventListener('online', onOnline);
    window.addEventListener('notes:live-wake', onWake);
    const interval = window.setInterval(() => {
      if (document.visibilityState === 'visible' && hasViewOnce()) {
        void flushPendingViewOnce(accountId).then(() => refreshViewOnceFromServer(accountId));
      }
    }, 300_000);
    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('notes:live-wake', onWake);
      window.clearInterval(interval);
      stopAllLiveShares();
    };
  }, [accountId, latest]);

  useEffect(() => {
    const inFlight = new Set<string>();
    const sweep = () => {
      const { index, vaults, locked } = latest();
      // Stop any live location share whose vault was locked.
      for (const s of liveSnapshot) {
        if (locked.has(s.vaultId)) stopLiveSharesForVault(s.vaultId);
      }
      const due = expiredCardsToDelete(index.live, vaults, locked, Date.now()).filter((c) => !inFlight.has(c.id));
      if (due.length) {
        for (const c of due) inFlight.add(c.id);
        void Promise.all(
          due.map(async (c) => {
            try {
              // Scrub plaintext/media/location before deleting so expired disappearing cards are never restorable from Trash.
              await repo.rewrite(c.id, () => ({
                title: '',
                content: { type: 'doc', content: [{ type: 'paragraph' }] },
                pages: null,
                back: null,
                location: null,
                liveLocation: null,
                expiresAt: null,
              }));
              await repo.setDeleted(c.id, true);
            } finally {
              inFlight.delete(c.id);
            }
          }),
        ).then(() => void engine.sync());
      }
    };
    const timer = window.setInterval(sweep, 30_000);
    const unsub = subscribe(sweep);
    sweep();
    return () => {
      window.clearInterval(timer);
      unsub();
    };
  }, [repo, engine, latest, subscribe]);
}
