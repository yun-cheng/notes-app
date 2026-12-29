import { MAX_FEED_PASSES, type FeedPass } from '../domain/feedPasses';
import { BEFORE_LOCK_EVENT } from '../domain/locks';

/**
 * The feed posts scrolled past on this device or, as the server last said, on any other. Kept here too so that a page opened
 * again ranks with them at once, not a moment later with the posts moving. Only posts of spaces with no PIN go to the browser's
 * storage, where they'd stay while a space is locked.
 */
interface StoredPass extends FeedPass {
  /** When it was passed on this device, or 0 if only the server said so. */
  at: number;
  /** Its space, or null if that one's posts mustn't go to the browser's storage. */
  space: string | null;
}

const STORAGE_PREFIX = 'notes.feedPasses.v1:';
const MAX_STORED = 600;
/** One this new may still be on its way to the server, as when the page was closed right after. */
const UNSENT_MS = 60_000;
const byAccount = new Map<string, Map<string, StoredPass>>();

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener(BEFORE_LOCK_EVENT, () => byAccount.clear());
}

function read(accountId: string): Map<string, StoredPass> {
  const known = byAccount.get(accountId);
  if (known) return known;
  const passes = new Map<string, StoredPass>();
  try {
    const stored: unknown = JSON.parse(window.localStorage.getItem(STORAGE_PREFIX + accountId) ?? '[]');
    for (const item of Array.isArray(stored) ? stored : []) {
      const [id, times, comments, at, space] = Array.isArray(item) ? item : [];
      if (typeof id !== 'string' || typeof space !== 'string' || !Number.isInteger(times) || times < 1) continue;
      passes.set(id, { times, comments: typeof comments === 'number' ? comments : null, at: Number(at) || 0, space });
    }
  } catch {
    // Nothing readable there: the server's answer fills it.
  }
  byAccount.set(accountId, passes);
  return passes;
}

function store(accountId: string, passes: ReadonlyMap<string, StoredPass>): void {
  try {
    const kept = [...passes].filter(([, p]) => p.space !== null).slice(-MAX_STORED);
    window.localStorage.setItem(STORAGE_PREFIX + accountId, JSON.stringify(kept.map(([id, p]) => [id, p.times, p.comments, p.at, p.space])));
  } catch {
    // Private browsing, or no room left.
  }
}

function usable(accountId: string | null | undefined): accountId is string {
  return !!accountId && accountId !== 'local';
}

/** A copy, so an order made from it doesn't change while someone reads. */
export function getFeedPasses(accountId: string | null | undefined): ReadonlyMap<string, FeedPass> {
  return usable(accountId) ? new Map(read(accountId)) : new Map();
}

/** `getFeedPasses` without the posts that aren't lowered, whatever device they were read, saved or liked on. */
export function feedPassesToRank(
  accountId: string | null | undefined,
  known: { read: ReadonlySet<string>; saved: ReadonlyMap<string, number>; votes: ReadonlyMap<string, -1 | 0 | 1> },
): ReadonlyMap<string, FeedPass> {
  return new Map([...getFeedPasses(accountId)].filter(([id]) => !known.read.has(id) && !known.saved.has(id) && known.votes.get(id) !== 1));
}

/** Drops from the browser's storage the posts of a space that isn't among these, as one given a PIN since. */
export function pruneStoredFeedPasses(accountId: string, storableSpaces: ReadonlySet<string>): void {
  if (!usable(accountId)) return;
  const passes = read(accountId);
  let changed = false;
  for (const [id, pass] of passes) {
    if (pass.space === null || storableSpaces.has(pass.space)) continue;
    passes.set(id, { ...pass, space: null });
    changed = true;
  }
  if (changed) store(accountId, passes);
}

/** `space`: null if its posts mustn't go to the browser's storage. */
export function noteFeedPass(accountId: string | null | undefined, cardId: string, comments: number | null, space: string | null): void {
  if (!usable(accountId)) return;
  const passes = read(accountId);
  const times = Math.min(MAX_FEED_PASSES, (passes.get(cardId)?.times ?? 0) + 1);
  passes.delete(cardId);
  passes.set(cardId, { times, comments, at: Date.now(), space });
  store(accountId, passes);
}

export function forgetFeedPass(accountId: string | null | undefined, cardId: string): void {
  if (!usable(accountId)) return;
  const passes = read(accountId);
  if (passes.delete(cardId)) store(accountId, passes);
}

/** Takes the server's counts for the posts it was asked about: `asked`, or every post if left out. */
export function takeServerFeedPasses(
  accountId: string | null | undefined,
  fromServer: Readonly<Record<string, FeedPass>>,
  opts: { asked?: readonly string[]; spaceOf: (cardId: string) => string | null },
): void {
  if (!usable(accountId)) return;
  const passes = read(accountId);
  const now = Date.now();
  for (const id of opts.asked ?? [...passes.keys()]) {
    if (now - (passes.get(id)?.at ?? 0) > UNSENT_MS) passes.delete(id);
  }
  // The server's latest come first, and the last ones here are the last to be dropped.
  for (const [id, pass] of Object.entries(fromServer).reverse()) {
    const here = passes.get(id);
    if (here && here.times > pass.times) continue;
    passes.delete(id);
    passes.set(id, { times: pass.times, comments: pass.comments, at: here?.at ?? 0, space: opts.spaceOf(id) });
  }
  store(accountId, passes);
}

export function clearFeedPasses(accountId: string): void {
  byAccount.delete(accountId);
  try {
    window.localStorage.removeItem(STORAGE_PREFIX + accountId);
  } catch {
    // Storage is off, so there's nothing in it.
  }
}
