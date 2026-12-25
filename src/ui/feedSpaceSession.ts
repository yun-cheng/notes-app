import { useSyncExternalStore } from 'react';
import type { Location } from 'react-router';
import { BEFORE_LOCK_EVENT } from '../domain/locks';
import type { SheetState } from './paths';

export interface SavedFeedScroll {
  scrollY: number;
  anchorCardId?: string;
  anchorTop?: number;
}

export interface RememberedFeedPost {
  cardId: string;
  /** Full path of the feed view beneath the post (e.g. `/journal?vault=v1` or `/journal?vault=v1&mode=stream`). */
  backgroundPath: string;
  feedScrollY: number;
  postScrollTop: number;
  anchorCardId?: string;
  anchorTop?: number;
}

export interface SavedFeedOrder {
  viewKey: string;
  ids: readonly string[];
}

const MAX_REMEMBERED_POSTS = 64;
const MAX_REMEMBERED_SCROLLS = 128;
const MAX_REMEMBERED_ORDERS = 64;

const rememberedPosts = new Map<string, RememberedFeedPost>();
const rememberedScrolls = new Map<string, SavedFeedScroll>();
const rememberedSpaceViews = new Map<string, string>();
const rememberedOrders = new Map<string, SavedFeedOrder>();
const rememberedTopPosts = new Map<string, Map<string, string>>(); // accountId -> (vaultId -> cardId)
const topPostListeners = new Set<() => void>();
const EMPTY_TOP_POSTS: ReadonlyMap<string, string> = new Map();
const pendingRestores = new Map<string, number>();
const restoreListeners = new Set<() => void>();
let restoreSeq = 0;
let activeRestoreStop: (() => void) | null = null;

function setLru<V>(map: Map<string, V>, key: string, value: V, limit: number): void {
  if (map.has(key)) map.delete(key);
  else if (map.size >= limit) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

function getLru<V>(map: Map<string, V>, key: string): V | undefined {
  const hit = map.get(key);
  if (hit === undefined) return undefined;
  map.delete(key);
  map.set(key, hit);
  return hit;
}

function postKey(accountId: string, vaultId: string): string {
  return `${accountId}::${vaultId}`;
}

function scrollKey(accountId: string, viewPath: string): string {
  return `${accountId}::${viewPath}`;
}

export function rememberFeedPost(accountId: string, vaultId: string, entry: RememberedFeedPost): void {
  if (!accountId || !vaultId || !entry.cardId) return;
  setLru(rememberedPosts, postKey(accountId, vaultId), { ...entry }, MAX_REMEMBERED_POSTS);
}

export function getRememberedFeedPost(accountId: string, vaultId: string): RememberedFeedPost | undefined {
  if (!accountId || !vaultId) return undefined;
  return getLru(rememberedPosts, postKey(accountId, vaultId));
}

export function updateRememberedFeedPostScroll(
  accountId: string,
  vaultId: string,
  cardId: string,
  postScrollTop: number,
): void {
  if (!accountId || !vaultId || !cardId) return;
  const k = postKey(accountId, vaultId);
  const prev = rememberedPosts.get(k);
  if (!prev || prev.cardId !== cardId) return;
  setLru(rememberedPosts, k, { ...prev, postScrollTop: Math.max(0, Math.round(postScrollTop)) }, MAX_REMEMBERED_POSTS);
}

export function clearRememberedFeedPost(accountId: string, vaultId: string): void {
  if (!accountId || !vaultId) return;
  rememberedPosts.delete(postKey(accountId, vaultId));
}

export function rememberFeedScroll(accountId: string, viewPath: string, scroll: SavedFeedScroll): void {
  if (!accountId || !viewPath) return;
  if (scroll.scrollY < 4 && !scroll.anchorCardId) {
    rememberedScrolls.delete(scrollKey(accountId, viewPath));
    return;
  }
  setLru(rememberedScrolls, scrollKey(accountId, viewPath), { ...scroll }, MAX_REMEMBERED_SCROLLS);
}

export function getRememberedFeedScroll(accountId: string, viewPath: string): SavedFeedScroll | undefined {
  if (!accountId || !viewPath) return undefined;
  return getLru(rememberedScrolls, scrollKey(accountId, viewPath));
}

export function clearRememberedFeedScroll(accountId: string, viewPath: string): void {
  if (!accountId || !viewPath) return;
  rememberedScrolls.delete(scrollKey(accountId, viewPath));
}

/** Marks a feed scroll restore as pending without firing yet (prevents browser `popstate` scroll-to-0 from clobbering the saved scroll). */
export function markFeedScrollRestorePending(accountId: string, viewPath: string): void {
  if (!accountId || !viewPath) return;
  setLru(pendingRestores, scrollKey(accountId, viewPath), ++restoreSeq, MAX_REMEMBERED_SCROLLS);
}

export function hasPendingFeedScrollRestore(accountId: string, viewPath: string): boolean {
  if (!accountId || !viewPath) return false;
  return pendingRestores.has(scrollKey(accountId, viewPath));
}

/** Signals the mounted feed view at `viewPath` to re-apply its saved scroll position immediately (e.g. when closing a restored post). */
export function requestFeedScrollRestore(accountId: string, viewPath: string): void {
  if (!accountId || !viewPath) return;
  setLru(pendingRestores, scrollKey(accountId, viewPath), ++restoreSeq, MAX_REMEMBERED_SCROLLS);
  for (const fn of restoreListeners) fn();
}

export function subscribeFeedScrollRestore(fn: () => void): () => void {
  restoreListeners.add(fn);
  return () => restoreListeners.delete(fn);
}

export function consumePendingFeedScrollRestore(accountId: string, viewPath: string): boolean {
  const k = scrollKey(accountId, viewPath);
  if (!pendingRestores.has(k)) return false;
  pendingRestores.delete(k);
  return true;
}

export function rememberSpaceViewPath(accountId: string, vaultId: string, fullPath: string): void {
  if (!accountId || !vaultId || !isVaultJournalPath(fullPath, vaultId)) return;
  setLru(rememberedSpaceViews, postKey(accountId, vaultId), fullPath, MAX_REMEMBERED_POSTS);
}

export function getRememberedSpaceViewPath(accountId: string, vaultId: string): string | undefined {
  if (!accountId || !vaultId) return undefined;
  return getLru(rememberedSpaceViews, postKey(accountId, vaultId));
}

/**
 * Remembers the displayed ranked post order for a Space (or All Feeds) under a specific filter signature
 * so opening a post, syncing its details/AI summary, or clicking Back never reshuffles the feed list
 * until the user explicitly refreshes or changes a filter.
 */
export function rememberFeedOrder(accountId: string, scopeKey: string, viewKey: string, ids: readonly string[]): void {
  if (!accountId || !scopeKey || !viewKey || ids.length === 0) return;
  setLru(rememberedOrders, postKey(accountId, scopeKey), { viewKey, ids: [...ids] }, MAX_REMEMBERED_ORDERS);
}

export function getRememberedFeedOrder(accountId: string, scopeKey: string): SavedFeedOrder | undefined {
  if (!accountId || !scopeKey) return undefined;
  return getLru(rememberedOrders, postKey(accountId, scopeKey));
}

export function clearRememberedFeedOrder(accountId: string, scopeKey: string): void {
  if (!accountId || !scopeKey) return;
  rememberedOrders.delete(postKey(accountId, scopeKey));
}

/**
 * Applies a previously frozen post order (`frozenIds`) to a freshly ranked cluster list so existing items
 * stay at their exact positions while retaining up-to-date metadata, AI summaries, and counts.
 * Any newly arrived clusters not present in `frozenIds` are appended cleanly at the end in ranked order.
 */
export function applyFrozenFeedClusterOrder<T extends { primary: { card: { id: string } }; related: readonly { card: { id: string } }[] }>(
  ranked: readonly T[],
  frozenIds: readonly string[] | undefined,
): T[] {
  if (!frozenIds?.length || ranked.length <= 1) return [...ranked];
  const rankById = new Map<string, number>();
  for (let i = 0; i < frozenIds.length; i++) rankById.set(frozenIds[i], i);
  let matched = 0;
  const keyed = ranked.map((cluster, idx) => {
    let pos = rankById.get(cluster.primary.card.id);
    if (pos === undefined) {
      for (const rel of cluster.related) {
        const relPos = rankById.get(rel.card.id);
        if (relPos !== undefined && (pos === undefined || relPos < pos)) pos = relPos;
      }
    }
    if (pos !== undefined) matched++;
    return { cluster, pos, idx };
  });
  if (matched === 0) return [...ranked];
  keyed.sort((a, b) => {
    if (a.pos !== undefined && b.pos !== undefined) return a.pos - b.pos || a.idx - b.idx;
    if (a.pos !== undefined) return -1;
    if (b.pos !== undefined) return 1;
    return a.idx - b.idx;
  });
  return keyed.map((k) => k.cluster);
}

export function rememberFeedTopPost(accountId: string, vaultId: string, cardId: string | null): void {
  if (!accountId || !vaultId) return;
  const cur = rememberedTopPosts.get(accountId);
  const prev = cur?.get(vaultId);
  if (cardId ? prev === cardId : prev === undefined) return;
  const next = new Map(cur ?? []);
  if (cardId) next.set(vaultId, cardId);
  else next.delete(vaultId);
  if (next.size > MAX_REMEMBERED_POSTS) {
    const oldest = next.keys().next().value;
    if (oldest !== undefined) next.delete(oldest);
  }
  rememberedTopPosts.set(accountId, next);
  for (const fn of topPostListeners) fn();
}

function subscribeTopPosts(fn: () => void): () => void {
  topPostListeners.add(fn);
  return () => topPostListeners.delete(fn);
}

export function useRememberedFeedTopPosts(accountId: string): ReadonlyMap<string, string> {
  return useSyncExternalStore(
    subscribeTopPosts,
    () => rememberedTopPosts.get(accountId) ?? EMPTY_TOP_POSTS,
    () => EMPTY_TOP_POSTS,
  );
}

export function resetFeedSpaceSession(accountId?: string): void {
  if (activeRestoreStop) {
    activeRestoreStop();
    activeRestoreStop = null;
  }
  if (!accountId) {
    rememberedPosts.clear();
    rememberedScrolls.clear();
    rememberedSpaceViews.clear();
    rememberedOrders.clear();
    if (rememberedTopPosts.size > 0) {
      rememberedTopPosts.clear();
      for (const fn of topPostListeners) fn();
    }
    pendingRestores.clear();
    return;
  }
  const prefix = `${accountId}::`;
  for (const k of [...rememberedPosts.keys()]) if (k.startsWith(prefix)) rememberedPosts.delete(k);
  for (const k of [...rememberedScrolls.keys()]) if (k.startsWith(prefix)) rememberedScrolls.delete(k);
  for (const k of [...rememberedSpaceViews.keys()]) if (k.startsWith(prefix)) rememberedSpaceViews.delete(k);
  for (const k of [...rememberedOrders.keys()]) if (k.startsWith(prefix)) rememberedOrders.delete(k);
  if (rememberedTopPosts.delete(accountId)) {
    for (const fn of topPostListeners) fn();
  }
  for (const k of [...pendingRestores.keys()]) if (k.startsWith(prefix)) pendingRestores.delete(k);
}

// Clear remembered feed posts/scrolls/view paths whenever a private space locks so sensitive views never linger in RAM.
if (typeof window !== 'undefined') {
  window.addEventListener(BEFORE_LOCK_EVENT, () => {
    resetFeedSpaceSession();
  });
}

/**
 * True only when `path` is that specific vault's own journal feed view (`/journal?vault=<vaultId>...`,
 * excluding Archive, Templates, and cross-space All Feeds / Search views). Prevents opening a post from
 * More → Feeds or Search from poisoning the Feed Space's remembered post and trapping sidebar clicks.
 */
export function isVaultJournalPath(path: string, vaultId: string): boolean {
  if (!path || !vaultId) return false;
  try {
    const parsed = new URL(path, 'https://notes.local');
    if (parsed.pathname !== '/journal') return false;
    if (parsed.searchParams.get('vault') !== vaultId) return false;
    if (parsed.searchParams.get('archived') === '1') return false;
    if (parsed.searchParams.get('template') === '1') return false;
    if (parsed.searchParams.get('feeds') === '1') return false;
    return true;
  } catch {
    return false;
  }
}

/** Builds a React Router `SheetState` that reopens a remembered feed post over its feed space background. */
export function makeRestoredFeedPostState(backgroundPath: string): SheetState {
  let pathname = '/journal';
  let search = '';
  let hash = '';
  try {
    const parsed = new URL(backgroundPath, 'https://notes.local');
    pathname = parsed.pathname || '/journal';
    search = parsed.search || '';
    hash = parsed.hash || '';
  } catch {
    pathname = '/journal';
  }
  const background: Location = {
    pathname,
    search,
    hash,
    state: null,
    key: `restored-${Date.now().toString(36)}`,
  };
  return {
    background,
    restoredFromSpaceSwitch: true,
  };
}

/** Captures the current window scroll position and first visible feed card anchor inside `root`. */
export function captureFeedListScroll(root?: HTMLElement | null): SavedFeedScroll {
  if (typeof window === 'undefined') return { scrollY: 0 };
  const scrollY = Math.max(0, Math.round(window.scrollY));
  if (scrollY < 4) return { scrollY: 0 };
  const container = root ?? document.querySelector<HTMLElement>('main.main');
  if (!container) return { scrollY };
  const nodes = container.querySelectorAll<HTMLElement>('[data-feed-anchor-id], [data-entry-id]');
  for (const el of nodes) {
    const rect = el.getBoundingClientRect();
    if (rect.bottom <= 0) continue;
    const id = el.getAttribute('data-feed-anchor-id') || el.getAttribute('data-entry-id');
    if (id) return { scrollY, anchorCardId: id, anchorTop: Math.round(rect.top) };
  }
  return { scrollY };
}

const RESTORE_HOLD_MS = 1500;
const RESTORE_CANCEL_EVENTS = ['wheel', 'touchstart', 'keydown', 'pointerdown'] as const;

/**
 * Restores a feed list's scroll position using its anchor card (exact even when card heights shift),
 * falling back to raw `scrollY`, and holds it briefly against async image/digest layout shifts until user input.
 */
export function restoreFeedListScroll(scroll: SavedFeedScroll, root?: HTMLElement | null): () => void {
  if (activeRestoreStop) {
    activeRestoreStop();
    activeRestoreStop = null;
  }
  if (typeof window === 'undefined') return () => {};
  const align = (): boolean => {
    const container = root && root.isConnected ? root : document.querySelector<HTMLElement>('main.main');
    if (scroll.anchorCardId && typeof scroll.anchorTop === 'number' && container) {
      const escaped = typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
        ? CSS.escape(scroll.anchorCardId)
        : scroll.anchorCardId.replace(/["\\]/g, '\\$&');
      const el = container.querySelector<HTMLElement>(
        `[data-feed-anchor-id="${escaped}"], [data-entry-id="${escaped}"]`,
      );
      if (el) {
        const delta = el.getBoundingClientRect().top - scroll.anchorTop;
        if (Math.abs(delta) >= 1) {
          window.scrollTo({ top: Math.max(0, window.scrollY + delta), behavior: 'instant' });
        }
        return true;
      }
    }
    if (scroll.scrollY > 0) {
      const doc = document.documentElement;
      if (doc.scrollHeight - window.innerHeight >= scroll.scrollY - 2) {
        window.scrollTo({ top: scroll.scrollY, behavior: 'instant' });
        return true;
      }
      window.scrollTo({ top: scroll.scrollY, behavior: 'instant' });
      return false;
    }
    return true;
  };

  align();
  if (typeof ResizeObserver !== 'function') return () => {};

  let stopped = false;
  let rafId = 0;
  if (typeof window.requestAnimationFrame === 'function') {
    rafId = window.requestAnimationFrame(() => {
      rafId = 0;
      if (!stopped) align();
    });
  }
  const watch = new ResizeObserver(() => {
    if (stopped) return;
    align();
  });
  const timer = window.setTimeout(stop, RESTORE_HOLD_MS);
  function stop() {
    if (stopped) return;
    stopped = true;
    if (rafId && typeof window.cancelAnimationFrame === 'function') {
      window.cancelAnimationFrame(rafId);
      rafId = 0;
    }
    if (activeRestoreStop === stop) activeRestoreStop = null;
    watch.disconnect();
    window.clearTimeout(timer);
    for (const ev of RESTORE_CANCEL_EVENTS) window.removeEventListener(ev, stop);
  }
  activeRestoreStop = stop;
  watch.observe(document.body);
  if (root && root.isConnected) watch.observe(root);
  for (const ev of RESTORE_CANCEL_EVENTS) window.addEventListener(ev, stop, { passive: true });
  return stop;
}

/**
 * Jumps directly to an element inside `.feed-post-page` (or the window) with zero smooth-scroll animation,
 * placing it cleanly below the sticky `.feed-post-page__head` header.
 */
export function jumpToFeedCommentsInstant(targetEl: HTMLElement | null): void {
  if (!targetEl) return;
  const scroller = targetEl.closest<HTMLElement>('.feed-post-page');
  if (scroller) {
    const headHeight = scroller.querySelector<HTMLElement>('.feed-post-page__head')?.getBoundingClientRect().height ?? 0;
    const scrollerRect = scroller.getBoundingClientRect();
    const targetRect = targetEl.getBoundingClientRect();
    const nextTop = Math.max(0, scroller.scrollTop + (targetRect.top - scrollerRect.top) - headHeight - 8);
    scroller.scrollTop = nextTop;
    return;
  }
  targetEl.scrollIntoView({ behavior: 'instant', block: 'start' });
}
