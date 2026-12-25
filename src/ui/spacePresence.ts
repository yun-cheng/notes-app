import { createContext, createElement, useContext, useEffect, useState, useSyncExternalStore, type ReactNode } from 'react';
import { SyncHttpError } from '../sync/engine';
import { fetchOnlineSpaces, fetchSpacePresence } from '../sync/http';
import type { SpaceMemberPresence, SpacePresenceResponse } from '../sync/protocol';

const ONLINE_POLL_MS = 90_000;
const SPACE_POLL_MS = 12_000;
const MAX_PRESENCE_BACKOFF_MS = 300_000;
const EMPTY_SET: ReadonlySet<string> = new Set();

const visListeners = new Set<() => void>();
let visListening = false;
const readVisible = (): boolean => (typeof document === 'undefined' ? true : document.visibilityState === 'visible');
const notifyVis = () => visListeners.forEach((l) => l());

function subscribeVisible(listener: () => void): () => void {
  visListeners.add(listener);
  if (!visListening && typeof document !== 'undefined') {
    visListening = true;
    document.addEventListener('visibilitychange', notifyVis);
  }
  return () => {
    visListeners.delete(listener);
    if (!visListeners.size && visListening && typeof document !== 'undefined') {
      visListening = false;
      document.removeEventListener('visibilitychange', notifyVis);
    }
  };
}

function useTabVisible(): boolean {
  return useSyncExternalStore(subscribeVisible, readVisible, () => true);
}

/** Human-friendly "Last seen …" string for a 1-on-1 chat header. */
export function formatLastSeen(ts: number | null, now = Date.now()): string {
  if (!ts || ts <= 0) return '';
  const diff = Math.max(0, now - ts);
  if (diff < 60_000) return 'Last seen just now';
  if (diff < 3_600_000) return `Last seen ${Math.floor(diff / 60_000)}m ago`;
  if (diff < 86_400_000) return `Last seen ${Math.floor(diff / 3_600_000)}h ago`;
  const then = new Date(ts);
  const cur = new Date(now);
  const yesterday = new Date(cur.getFullYear(), cur.getMonth(), cur.getDate() - 1);
  if (then.getFullYear() === yesterday.getFullYear() && then.getMonth() === yesterday.getMonth() && then.getDate() === yesterday.getDate()) {
    return 'Last seen yesterday';
  }
  return `Last seen ${then.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}`;
}

/** Non-self space members who have read up to or past `createdAt`. */
export function seenByForEntry(createdAt: number, members: readonly SpaceMemberPresence[]): SpaceMemberPresence[] {
  return members.filter((m) => !m.isYou && m.readAt !== null && m.readAt >= createdAt);
}

/** Formats the "Seen by …" label shown on read-receipt tooltips and message menus. */
export function formatSeenBy(readers: readonly { name: string }[]): string {
  if (readers.length === 0) return '';
  if (readers.length === 1) return `Seen by ${readers[0].name}`;
  if (readers.length === 2) return `Seen by ${readers[0].name} and ${readers[1].name}`;
  const rest = readers.length - 2;
  return `Seen by ${readers[0].name}, ${readers[1].name} and ${rest} ${rest === 1 ? 'other' : 'others'}`;
}

/** Formats the live typing indicator bar above the composer. */
export function formatTyping(typing: readonly { name: string }[]): string {
  if (typing.length === 0) return '';
  if (typing.length === 1) return `${typing[0].name} is typing…`;
  if (typing.length === 2) return `${typing[0].name} and ${typing[1].name} are typing…`;
  const rest = typing.length - 2;
  return `${typing[0].name}, ${typing[1].name} and ${rest} ${rest === 1 ? 'other' : 'others'} are typing…`;
}

/**
 * Keeps the user's online heartbeat warm and returns the set of shared vault IDs that currently have at least one
 * other member online (for sidebar green dots). Pauses automatically when the tab is hidden.
 */
export function useOnlineSpaces(enabled: boolean): ReadonlySet<string> {
  const visible = useTabVisible();
  const [online, setOnline] = useState<ReadonlySet<string>>(EMPTY_SET);

  useEffect(() => {
    if (!enabled || !visible) return;
    let alive = true;
    let timer: number | undefined;
    let backoff = ONLINE_POLL_MS;
    const schedule = (ms: number) => {
      if (!alive) return;
      timer = window.setTimeout(tick, ms);
    };
    const tick = () => {
      // GET /api/presence/online updates last_seen_at on the server, so no separate /presence/ping is needed.
      void fetchOnlineSpaces()
        .then((res) => {
          if (!alive) return;
          backoff = ONLINE_POLL_MS;
          setOnline(new Set(res.onlineVaultIds));
          schedule(ONLINE_POLL_MS);
        })
        .catch(() => {
          if (!alive) return;
          backoff = Math.min(backoff * 2, MAX_PRESENCE_BACKOFF_MS);
          schedule(backoff);
        });
    };
    tick();
    return () => {
      alive = false;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [enabled, visible]);

  return enabled ? online : EMPTY_SET;
}

/**
 * Polls member online status, read watermarks, and active typers for an open shared space.
 * Zero traffic in personal spaces or when the browser tab is hidden.
 */
export function useSpacePresence(vaultId: string | null | undefined, enabled: boolean): SpacePresenceResponse | null {
  const visible = useTabVisible();
  const [presence, setPresence] = useState<SpacePresenceResponse | null>(null);

  useEffect(() => {
    setPresence(null);
  }, [vaultId, enabled]);

  useEffect(() => {
    if (!enabled || !vaultId || !visible) return;
    let alive = true;
    let timer: number | undefined;
    let backoff = SPACE_POLL_MS;
    const schedule = (ms: number) => {
      if (!alive) return;
      timer = window.setTimeout(poll, ms);
    };
    const poll = () => {
      void fetchSpacePresence(vaultId)
        .then((res) => {
          if (!alive) return;
          backoff = SPACE_POLL_MS;
          setPresence(res);
          schedule(SPACE_POLL_MS);
        })
        .catch((err) => {
          if (!alive) return;
          if (err instanceof SyncHttpError && (err.status === 403 || err.status === 404)) {
            setPresence(null);
            return;
          }
          backoff = Math.min(backoff * 2, MAX_PRESENCE_BACKOFF_MS);
          schedule(backoff);
        });
    };
    poll();
    return () => {
      alive = false;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [vaultId, enabled, visible]);

  return enabled && vaultId ? presence : null;
}

const SpacePresenceContext = createContext<SpacePresenceResponse | null>(null);

export function SpacePresenceProvider({ value, children }: { value: SpacePresenceResponse | null; children: ReactNode }) {
  return createElement(SpacePresenceContext.Provider, { value }, children);
}

/** Live presence & read-receipt state for the currently open shared space, or `null` in personal/multi-space views. */
export function useSpacePresenceContext(): SpacePresenceResponse | null {
  return useContext(SpacePresenceContext);
}
