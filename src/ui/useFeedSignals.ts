import { useEffect, useRef, type RefObject } from 'react';
import type { FeedFeedbackSignal, FeedTasteProfile } from '../domain/feedDigest';
import { BEFORE_LOCK_EVENT } from '../domain/locks';
import { sendFeedFeedbackBatch } from '../sync/http';

/**
 * Lightweight, account-isolated, privacy-safe implicit feed signal collector:
 * - Resets completely on account switch / sign-out (`setFeedSignalsAccount`) with a generation guard
 *   so in-flight requests from Account A never leak into Account B's state or profile.
 * - Deduplicates `(cardId, signal)` per session so scrolling up & down never double-counts.
 * - Batches implicit events (`open`, `dwell`, `expand_summary`, `skip`) into a single debounced `POST /api/feeds/feedback/batch` call.
 * - Uses `keepalive: true` when flushing on tab hide / `pagehide`.
 */

const FLUSH_DELAY_MS = 15_000;
const FLUSH_BATCH_SIZE = 25;
const DWELL_THRESHOLD_MS = 6_000;
const SKIP_VISIBLE_MIN_MS = 1_500;
const MAX_ENGAGED_CARDS = 2_000;

interface QueuedEvent {
  cardId: string;
  signal: FeedFeedbackSignal;
}

let activeAccountId: string | null = null;
let accountGeneration = 0;
const sentSignals = new Set<string>();
const engagedCards = new Set<string>();
const pendingQueue: QueuedEvent[] = [];
const profileListeners = new Set<(profile: FeedTasteProfile) => void>();
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let flushingGen: number | null = null;
let lifecycleHooked = false;

// Purge queued signals and session card-ID sets immediately whenever private spaces lock.
if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener(BEFORE_LOCK_EVENT, () => {
    resetFeedSignalsSession();
  });
}

function clearPendingTimer(): void {
  if (flushTimer !== null) {
    globalThis.clearTimeout(flushTimer);
    flushTimer = null;
  }
}

/** Called by `AuthContext` on account switch or sign-out to prevent cross-account signal or profile leaks. */
export function setFeedSignalsAccount(accountId: string | null): void {
  if (accountId === activeAccountId) return;
  activeAccountId = accountId;
  accountGeneration++;
  flushingGen = null;
  clearPendingTimer();
  pendingQueue.length = 0;
  sentSignals.clear();
  engagedCards.clear();
}

/** Clears session dedupe sets and invalidates any in-flight flush after the user resets learned taste signals. */
export function resetFeedSignalsSession(): void {
  accountGeneration++;
  flushingGen = null;
  clearPendingTimer();
  pendingQueue.length = 0;
  sentSignals.clear();
  engagedCards.clear();
}

function scheduleFlush(): void {
  if (pendingQueue.length >= FLUSH_BATCH_SIZE) {
    void flushFeedSignals();
    return;
  }
  if (flushTimer !== null) return;
  flushTimer = globalThis.setTimeout(() => {
    flushTimer = null;
    void flushFeedSignals();
  }, FLUSH_DELAY_MS);
}

export async function flushFeedSignals(opts: { keepalive?: boolean } = {}): Promise<void> {
  if (!pendingQueue.length || !activeAccountId || activeAccountId === 'local') return;
  const gen = accountGeneration;
  const targetAccountId = activeAccountId;
  if (opts.keepalive) {
    // On pagehide / visibilitychange, bypass any in-flight non-keepalive flush with a single bounded keepalive batch
    // (avoids concurrent server CAS races while staying well inside the 64KB keepalive budget).
    clearPendingTimer();
    const batch = pendingQueue.splice(0, 20);
    try {
      const res = await sendFeedFeedbackBatch(batch, opts, targetAccountId);
      if (gen === accountGeneration && res?.profile) {
        for (const listener of profileListeners) listener(res.profile);
      }
    } catch {
      // Best-effort during unload.
    }
    if (gen === accountGeneration && pendingQueue.length > 0 && activeAccountId && activeAccountId !== 'local') {
      scheduleFlush();
    }
    return;
  }
  if (flushingGen === gen) return;
  clearPendingTimer();
  flushingGen = gen;
  const batch = pendingQueue.splice(0, 20);
  try {
    const res = await sendFeedFeedbackBatch(batch, opts, targetAccountId);
    if (gen === accountGeneration && res?.profile) {
      for (const listener of profileListeners) listener(res.profile);
    }
  } catch {
    // Implicit signals are best-effort; drop silently on offline / transient errors so we never spam retries.
  } finally {
    if (flushingGen === gen) flushingGen = null;
    if (gen === accountGeneration && pendingQueue.length > 0 && activeAccountId && activeAccountId !== 'local') {
      scheduleFlush();
    }
  }
}

function ensureLifecycleHooks(): void {
  if (lifecycleHooked || typeof window === 'undefined') return;
  lifecycleHooked = true;
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden' && pendingQueue.length > 0) {
      void flushFeedSignals({ keepalive: true });
    }
  });
  window.addEventListener('pagehide', () => {
    if (pendingQueue.length > 0) void flushFeedSignals({ keepalive: true });
  });
}

function recordEngagedCard(cardId: string): void {
  if (!cardId) return;
  engagedCards.delete(cardId);
  engagedCards.add(cardId);
  if (engagedCards.size > MAX_ENGAGED_CARDS) {
    const oldest = engagedCards.values().next().value;
    if (oldest !== undefined) engagedCards.delete(oldest);
  }
  // Drop any unsent `skip` still sitting in the debounce queue for this card so a quick scroll-back + engage never contradicts itself.
  for (let i = pendingQueue.length - 1; i >= 0; i--) {
    if (pendingQueue[i]?.cardId === cardId && pendingQueue[i]?.signal === 'skip') {
      pendingQueue.splice(i, 1);
    }
  }
  if (pendingQueue.length === 0) clearPendingTimer();
}

/** Marks a feed card as positively interacted with so scrolling past it later never queues a `skip`. */
export function markFeedCardEngaged(cardId: string): void {
  recordEngagedCard(cardId);
}

/** Queues an implicit feed signal (`open`, `dwell`, `skip`, etc.) deduplicated for this session. */
export function queueFeedSignal(cardId: string, signal: FeedFeedbackSignal): void {
  if (!cardId || !activeAccountId || activeAccountId === 'local') return;
  if (signal === 'skip' && engagedCards.has(cardId)) return;
  if (signal !== 'skip' && signal !== 'dismiss' && signal !== 'vote_down') {
    recordEngagedCard(cardId);
  }
  const key = `${cardId}:${signal}`;
  if (sentSignals.has(key)) return;
  sentSignals.add(key);
  if (sentSignals.size > 2000) {
    const first = sentSignals.values().next().value;
    if (first) sentSignals.delete(first);
  }
  ensureLifecycleHooks();
  pendingQueue.push({ cardId, signal });
  scheduleFlush();
}

/** Subscribes to updated `FeedTasteProfile` snapshots returned by batched implicit signal flushes. */
export function useFeedSignalProfileUpdates(onProfile?: (profile: FeedTasteProfile) => void): void {
  const cbRef = useRef(onProfile);
  cbRef.current = onProfile;
  useEffect(() => {
    const handler = (p: FeedTasteProfile) => cbRef.current?.(p);
    profileListeners.add(handler);
    return () => {
      profileListeners.delete(handler);
    };
  }, []);
}

/**
 * Tracks opening and meaningful reading dwell (>= 6s while visible) for a feed card in `EntrySheet`.
 * Strictly gated by `enabled` (open unlocked visible Space with cloud AI allowed, non-view-only, live synced card).
 */
export function useFeedDwellTracker(cardId: string | null | undefined, enabled: boolean): void {
  useEffect(() => {
    if (!enabled || !cardId) return;
    queueFeedSignal(cardId, 'open');

    let accumulatedMs = 0;
    let visibleSince: number | null = document.visibilityState === 'visible' ? Date.now() : null;
    let dwellSent = false;
    let timer: number | null = null;

    const clearTimer = () => {
      if (timer !== null) {
        window.clearTimeout(timer);
        timer = null;
      }
    };

    const armTimer = () => {
      clearTimer();
      if (dwellSent || visibleSince === null) return;
      const remaining = Math.max(0, DWELL_THRESHOLD_MS - accumulatedMs);
      timer = window.setTimeout(() => {
        dwellSent = true;
        queueFeedSignal(cardId, 'dwell');
      }, remaining);
    };

    const onVisibility = () => {
      if (dwellSent) return;
      if (document.visibilityState === 'visible') {
        if (visibleSince === null) visibleSince = Date.now();
        armTimer();
      } else {
        if (visibleSince !== null) {
          accumulatedMs += Math.max(0, Date.now() - visibleSince);
          visibleSince = null;
        }
        clearTimer();
      }
    };

    armTimer();
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      clearTimer();
      document.removeEventListener('visibilitychange', onVisibility);
      // Flush `'open'` promptly when closing the sheet so reloads and immediate return to Newsroom reflect the read.
      void flushFeedSignals();
    };
  }, [cardId, enabled]);
}

/**
 * Observes rendered `[data-feed-card-id]` items inside a Newsroom container and queues a gentle `skip`
 * signal when a card stays visible >= 1.5s while the tab is active and then scrolls completely past the top unopened.
 */
export function useFeedScrollSkipObserver(
  containerRef: RefObject<HTMLElement | null>,
  enabled: boolean,
  depsKey: string,
): void {
  useEffect(() => {
    if (!enabled || typeof IntersectionObserver === 'undefined') return;
    const root = containerRef.current;
    if (!root) return;

    const visibleSince = new Map<string, number>();
    const onVisibility = () => {
      if (document.visibilityState !== 'visible') visibleSince.clear();
    };
    document.addEventListener('visibilitychange', onVisibility);

    const observer = new IntersectionObserver(
      (entries) => {
        if (document.visibilityState !== 'visible') {
          visibleSince.clear();
          return;
        }
        const now = Date.now();
        for (const entry of entries) {
          const el = entry.target as HTMLElement;
          const cardId = el.dataset.feedCardId;
          if (!cardId) continue;
          const rect = entry.boundingClientRect;
          const viewportH = entry.rootBounds?.height || (typeof window !== 'undefined' ? window.innerHeight : 0);
          const visiblePx = entry.intersectionRect.height;
          // Cards taller than ~2.5× viewport height can never reach intersectionRatio >= 0.4; qualify them
          // once they cover at least half of the viewport height.
          const sufficientlyVisible =
            entry.intersectionRatio >= 0.4 ||
            (viewportH > 0 && visiblePx >= Math.min(rect.height * 0.4, viewportH * 0.5));
          if (entry.isIntersecting && rect.height > 0 && sufficientlyVisible) {
            if (!visibleSince.has(cardId)) visibleSince.set(cardId, now);
          } else if (!entry.isIntersecting) {
            const started = visibleSince.get(cardId);
            if (started !== undefined) {
              visibleSince.delete(cardId);
              // Require non-zero height + strictly negative bottom so display:none / collapsed panels never emit false skips.
              if (rect.height > 0 && rect.bottom < 0 && now - started >= SKIP_VISIBLE_MIN_MS && !engagedCards.has(cardId)) {
                queueFeedSignal(cardId, 'skip');
              }
            }
          }
        }
      },
      { threshold: [0, 0.1, 0.2, 0.4] },
    );

    const nodes = root.querySelectorAll<HTMLElement>('[data-feed-card-id]');
    nodes.forEach((n) => observer.observe(n));

    return () => {
      observer.disconnect();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [containerRef, enabled, depsKey]);
}
