import { useSyncExternalStore } from 'react';
import { formatLastSeen } from '../ui/spacePresence';

/**
 * Live Telegram chat presence, read receipts (`readOutboxMaxId`), typing indicators, and cached chat/user avatars
 * for linked Telegram chats. Kept free of `@mtcute/web` imports so UI components can subscribe without pulling the
 * Telegram library into the initial bundle.
 */

export type TelegramOnlineStatus = 'online' | 'offline' | 'recently' | 'within_week' | 'within_month' | 'long_time_ago' | 'bot';
export type TelegramTypingAction = 'typing' | 'recording' | 'uploading';

export interface TelegramTypingEntry {
  id: string;
  name: string;
  action: TelegramTypingAction;
  until: number;
}

export interface TelegramChatPresence {
  /** Marked Telegram peer ID (positive for users, negative for groups/channels). */
  peer: number;
  /** Highest outgoing Telegram message ID read by the recipient or group. */
  readOutboxMaxId: number;
  /** Online/last-seen status for 1-on-1 user chats (undefined for groups/channels). */
  status?: TelegramOnlineStatus;
  /** Epoch ms when the peer was last online (present when status === 'offline'). */
  lastOnlineAt?: number | null;
  /** Epoch ms when an 'online' status expires automatically. */
  nextOfflineAt?: number | null;
  /** Cached profile photo data URL for this chat/peer. */
  avatarUrl?: string | null;
  /** Active typers in this chat (auto-expire after ~6s). */
  typing: readonly TelegramTypingEntry[];
}

export interface TelegramPresenceActions {
  markRead: (vaultId: string, maxId?: number) => void;
  setTyping: (vaultId: string, typing: boolean) => void;
  refresh: (vaultId: string) => void;
}

const EMPTY_MAP: ReadonlyMap<string, TelegramChatPresence> = new Map();

const byAccount = new Map<string, Map<string, TelegramChatPresence>>();
const senderAvatars = new Map<string, Map<string, string>>();
const actionsByAccount = new Map<string, TelegramPresenceActions>();
const listeners = new Set<() => void>();
const expiryTimers = new Map<string, ReturnType<typeof setTimeout>>();

const emit = () => {
  for (const fn of listeners) fn();
};

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

function accountMap(accountId: string): Map<string, TelegramChatPresence> {
  let map = byAccount.get(accountId);
  if (!map) {
    map = new Map();
    byAccount.set(accountId, map);
  }
  return map;
}

function scheduleExpiry(key: string, until: number, fn: () => void) {
  const prev = expiryTimers.get(key);
  if (prev !== undefined) clearTimeout(prev);
  const delay = Math.max(50, until - Date.now() + 50);
  const timer = setTimeout(() => {
    expiryTimers.delete(key);
    fn();
  }, delay);
  expiryTimers.set(key, timer);
}

/** Updates one linked Telegram chat's presence/read/avatar state. */
export function setTelegramChatPresence(
  accountId: string,
  vaultId: string,
  patch: Partial<TelegramChatPresence>,
): void {
  const prevMap = accountMap(accountId);
  const prev = prevMap.get(vaultId) ?? { peer: 0, readOutboxMaxId: 0, typing: [] };
  const next: TelegramChatPresence = {
    ...prev,
    ...patch,
    readOutboxMaxId: Math.max(prev.readOutboxMaxId, patch.readOutboxMaxId ?? 0),
    typing: patch.typing ?? prev.typing,
  };
  // Replace map reference so useSyncExternalStore consumers reading the map see the update.
  const copy = new Map(prevMap);
  copy.set(vaultId, next);
  byAccount.set(accountId, copy);

  // When Telegram tells us when an 'online' user will go offline, trigger a refresh/redraw at that moment.
  if (next.status === 'online' && next.nextOfflineAt && next.nextOfflineAt > Date.now()) {
    scheduleExpiry(`online:${accountId}:${vaultId}`, next.nextOfflineAt, () => {
      const cur = byAccount.get(accountId)?.get(vaultId);
      if (!cur || cur.status !== 'online' || !cur.nextOfflineAt || cur.nextOfflineAt > Date.now()) return;
      setTelegramChatPresence(accountId, vaultId, {
        status: 'offline',
        lastOnlineAt: cur.nextOfflineAt,
        nextOfflineAt: null,
      });
    });
  }
  emit();
}

/** Updates or clears a live typing entry for a linked Telegram chat (with automatic expiry). */
export function setTelegramTyping(
  accountId: string,
  vaultId: string,
  update: TelegramTypingEntry | { id: string; cancel: true },
): void {
  const prevMap = accountMap(accountId);
  const prev = prevMap.get(vaultId) ?? { peer: 0, readOutboxMaxId: 0, typing: [] };
  const now = Date.now();
  const rest = prev.typing.filter((t) => t.id !== update.id && t.until > now);
  const timerKey = `typing:${accountId}:${vaultId}:${update.id}`;
  if ('cancel' in update) {
    const oldTimer = expiryTimers.get(timerKey);
    if (oldTimer !== undefined) {
      clearTimeout(oldTimer);
      expiryTimers.delete(timerKey);
    }
    if (rest.length === prev.typing.length) return;
    setTelegramChatPresence(accountId, vaultId, { typing: rest });
    return;
  }
  const nextTyping = [...rest, update];
  setTelegramChatPresence(accountId, vaultId, { typing: nextTyping });
  scheduleExpiry(timerKey, update.until, () => {
    setTelegramTyping(accountId, vaultId, { id: update.id, cancel: true });
  });
}

const MAX_SENDER_AVATARS = 200;

/** Caches a Telegram group sender's profile photo URL (keyed by export sender ID such as `user12345`), capped LRU. */
export function setTelegramSenderAvatar(accountId: string, senderId: string, url: string): void {
  let map = senderAvatars.get(accountId);
  if (!map) {
    map = new Map();
    senderAvatars.set(accountId, map);
  }
  if (map.get(senderId) === url) return;
  const copy = new Map(map);
  copy.delete(senderId);
  copy.set(senderId, url);
  while (copy.size > MAX_SENDER_AVATARS) {
    const oldest = copy.keys().next().value;
    if (oldest === undefined) break;
    copy.delete(oldest);
  }
  senderAvatars.set(accountId, copy);
  emit();
}

/** Clears live Telegram presence for an account (e.g. when Telegram disconnects or signs out). */
export function clearTelegramPresence(accountId: string, keepAvatars = true): void {
  for (const [key, timer] of expiryTimers) {
    if (key.includes(`:${accountId}:`)) {
      clearTimeout(timer);
      expiryTimers.delete(key);
    }
  }
  if (keepAvatars) {
    const prev = byAccount.get(accountId);
    if (prev) {
      const copy = new Map<string, TelegramChatPresence>();
      for (const [vaultId, state] of prev) {
        if (state.avatarUrl || state.readOutboxMaxId > 0) {
          copy.set(vaultId, {
            peer: state.peer,
            readOutboxMaxId: state.readOutboxMaxId,
            avatarUrl: state.avatarUrl,
            typing: [],
          });
        }
      }
      byAccount.set(accountId, copy);
    }
  } else {
    byAccount.delete(accountId);
    senderAvatars.delete(accountId);
  }
  emit();
}

/** Registers the live Telegram action callbacks while `follow()` is active for `accountId`. */
export function registerTelegramPresenceActions(accountId: string, actions: TelegramPresenceActions): () => void {
  actionsByAccount.set(accountId, actions);
  return () => {
    if (actionsByAccount.get(accountId) === actions) actionsByAccount.delete(accountId);
  };
}

export function markTelegramChatRead(accountId: string, vaultId: string, maxId?: number): void {
  actionsByAccount.get(accountId)?.markRead(vaultId, maxId);
}

export function sendTelegramTyping(accountId: string, vaultId: string, typing: boolean): void {
  actionsByAccount.get(accountId)?.setTyping(vaultId, typing);
}

export function refreshTelegramChatPresence(accountId: string, vaultId: string): void {
  actionsByAccount.get(accountId)?.refresh(vaultId);
}

/** Whether a Telegram 1-on-1 peer is currently online. */
export function isTelegramOnline(p: Pick<TelegramChatPresence, 'status' | 'nextOfflineAt'> | null | undefined, now = Date.now()): boolean {
  if (!p || p.status !== 'online') return false;
  return !p.nextOfflineAt || p.nextOfflineAt > now;
}

/** Human-friendly header subtitle for a linked Telegram 1-on-1 chat. */
export function formatTelegramStatus(
  p: Pick<TelegramChatPresence, 'status' | 'lastOnlineAt' | 'nextOfflineAt'> | null | undefined,
  now = Date.now(),
): { label: string; online: boolean } {
  if (!p?.status) return { label: '', online: false };
  if (p.status === 'online') {
    if (!p.nextOfflineAt || p.nextOfflineAt > now) return { label: 'Online', online: true };
    return { label: formatLastSeen(p.nextOfflineAt, now), online: false };
  }
  if (p.status === 'offline') {
    return { label: formatLastSeen(p.lastOnlineAt ?? null, now), online: false };
  }
  if (p.status === 'recently') return { label: 'Last seen recently', online: false };
  if (p.status === 'within_week') return { label: 'Last seen within a week', online: false };
  if (p.status === 'within_month') return { label: 'Last seen within a month', online: false };
  if (p.status === 'long_time_ago') return { label: 'Last seen a long time ago', online: false };
  if (p.status === 'bot') return { label: 'Bot', online: false };
  return { label: '', online: false };
}

/** Formats the live typing/recording/uploading indicator bar for a linked Telegram chat. */
export function formatTelegramTyping(typing: readonly TelegramTypingEntry[]): string {
  if (typing.length === 0) return '';
  if (typing.length === 1) {
    const t = typing[0];
    if (t.action === 'recording') return `${t.name} is recording a voice message…`;
    if (t.action === 'uploading') return `${t.name} is sending media…`;
    return `${t.name} is typing…`;
  }
  if (typing.length === 2) return `${typing[0].name} and ${typing[1].name} are typing…`;
  const rest = typing.length - 2;
  return `${typing[0].name}, ${typing[1].name} and ${rest} ${rest === 1 ? 'other' : 'others'} are typing…`;
}

/** All linked Telegram chats' live presence & cached avatars for `accountId` (for sidebar rows). */
export function useTelegramPresenceMap(accountId: string): ReadonlyMap<string, TelegramChatPresence> {
  return useSyncExternalStore(subscribe, () => byAccount.get(accountId) ?? EMPTY_MAP, () => EMPTY_MAP);
}

/** Live presence, read receipt watermark, typing, and avatar for one linked Telegram chat vault. */
export function useTelegramChatPresence(accountId: string, vaultId: string | null | undefined): TelegramChatPresence | null {
  return useSyncExternalStore(
    subscribe,
    () => (vaultId ? (byAccount.get(accountId)?.get(vaultId) ?? null) : null),
    () => null,
  );
}

/** Cached Telegram profile photo URL for a group chat sender (`user12345`), or null. */
export function useTelegramSenderAvatar(accountId: string, senderId: string | undefined): string | null {
  return useSyncExternalStore(
    subscribe,
    () => (senderId ? (senderAvatars.get(accountId)?.get(senderId) ?? null) : null),
    () => null,
  );
}
