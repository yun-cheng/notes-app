import { useEffect, useSyncExternalStore } from 'react';
import { clearTelegramPresence } from './presence';

/**
 * Whether this device is connected to Telegram for an account, without loading the Telegram library (`telegramLive.ts`),
 * which is loaded only once someone connects. Kept in localStorage, one for each of the app's accounts.
 */

export type TelegramStatus =
  | { kind: 'off' }
  | { kind: 'starting' }
  | { kind: 'on'; name: string; phone?: string }
  /** Signed out from elsewhere (another device ended this one's session), or it can't connect. */
  | { kind: 'problem'; message: string };

const onKey = (accountId: string) => `telegram:${accountId}`;

/** Whether this device signed in to Telegram for this account, so it connects when the app opens. */
export const telegramOn = (accountId: string): boolean => {
  try {
    return localStorage.getItem(onKey(accountId)) === '1';
  } catch {
    return false;
  }
};

function sameStatus(a: TelegramStatus | undefined, b: TelegramStatus): boolean {
  if (!a || a.kind !== b.kind) return false;
  if (a.kind === 'on' && b.kind === 'on') return a.name === b.name && a.phone === b.phone;
  if (a.kind === 'problem' && b.kind === 'problem') return a.message === b.message;
  return true;
}

const statuses = new Map<string, TelegramStatus>();
const listeners = new Set<() => void>();

/** Lazy client-reset hook registered by `telegramLive.ts` so cross-tab sign-outs evict stale cached `TelegramClient` instances. */
let clientResetter: ((accountId: string) => Promise<void> | void) | null = null;
/** Lazy sticker-cache reset hook registered by `stickers.ts` so sign-out clears in-memory sticker maps without importing `@mtcute/web`. */
let stickerResetter: ((accountId: string) => void) | null = null;

export function registerTelegramClientReset(fn: (accountId: string) => Promise<void> | void): void {
  clientResetter = fn;
}

export function registerTelegramStickerReset(fn: (accountId: string) => void): void {
  stickerResetter = fn;
}

type StatusMessage =
  | { type: 'status'; accountId: string; status: TelegramStatus }
  | { type: 'query'; accountId: string };

let channel: BroadcastChannel | null = null;
function getChannel(): BroadcastChannel | null {
  if (channel || typeof BroadcastChannel === 'undefined') return channel;
  try {
    channel = new BroadcastChannel('notes-telegram-status');
    channel.addEventListener('message', (e: MessageEvent<StatusMessage>) => {
      const msg = e.data;
      if (!msg || typeof msg !== 'object' || typeof msg.accountId !== 'string') return;
      if (msg.type === 'status' && msg.status && typeof msg.status.kind === 'string') {
        if (msg.status.kind === 'off') clientResetter?.(msg.accountId);
        if (sameStatus(statuses.get(msg.accountId), msg.status)) return;
        statuses.set(msg.accountId, msg.status);
        for (const listener of listeners) listener();
      } else if (msg.type === 'query') {
        const cur = statuses.get(msg.accountId);
        if (!cur || cur.kind === 'starting') return;
        // Never let a stale tab overwrite an active connection with 'off' while localStorage says Telegram is on.
        if (cur.kind === 'off' && telegramOn(msg.accountId)) return;
        channel?.postMessage({ type: 'status', accountId: msg.accountId, status: cur } satisfies StatusMessage);
      }
    });
  } catch {
    channel = null;
  }
  return channel;
}

export function setStatus(accountId: string, status: TelegramStatus): void {
  if (sameStatus(statuses.get(accountId), status)) return;
  statuses.set(accountId, status);
  for (const listener of listeners) listener();
  try {
    getChannel()?.postMessage({ type: 'status', accountId, status } satisfies StatusMessage);
  } catch {
    // Ignore broadcast errors in restricted contexts.
  }
}

export function setTelegramOn(accountId: string, on: boolean, status?: TelegramStatus): void {
  try {
    if (on) localStorage.setItem(onKey(accountId), '1');
    else localStorage.removeItem(onKey(accountId));
  } catch {
    // Private browsing with storage off: it connects for this visit only.
  }
  if (!on) clientResetter?.(accountId);
  const next = status ?? (on ? (statuses.get(accountId)?.kind === 'on' ? statuses.get(accountId)! : { kind: 'starting' }) : { kind: 'off' });
  setStatus(accountId, next);
}

const subscribe = (listener: () => void) => {
  getChannel();
  listeners.add(listener);
  return () => listeners.delete(listener);
};

/** Subscribes to status transitions (e.g. so `useTelegramLive` wakes when 2FA finishes in the dialog). */
export const subscribeTelegramStatus = subscribe;

export const getTelegramStatus = (accountId: string): TelegramStatus | undefined => statuses.get(accountId);

const OFF: TelegramStatus = { kind: 'off' };
const STARTING: TelegramStatus = { kind: 'starting' };

/** This account's Telegram connection on this device, as it is now. */
export function useTelegramStatus(accountId: string): TelegramStatus {
  const status = useSyncExternalStore(subscribe, () => statuses.get(accountId) ?? (telegramOn(accountId) ? STARTING : OFF));
  useEffect(() => {
    if (statuses.has(accountId) || !telegramOn(accountId)) return;
    try {
      getChannel()?.postMessage({ type: 'query', accountId } satisfies StatusMessage);
    } catch {
      // Ignore broadcast errors.
    }
  }, [accountId]);
  return status;
}

/** Lazy flusher registered by `telegramLive.ts` once loaded, so PWA reloads flush mtcute IndexedDB without bundling it eagerly. */
let flusher: (() => Promise<void>) | null = null;

export function registerTelegramFlusher(fn: () => Promise<void>): void {
  flusher = fn;
}

export async function flushActiveTelegramStorage(): Promise<void> {
  if (!flusher) return;
  await flusher().catch(() => undefined);
}

/** Deletes an account's `@mtcute/web` IndexedDB (`telegram-<accountId>`) without importing `@mtcute/web`. */
export function deleteTelegramIdb(accountId: string): Promise<void> {
  if (typeof indexedDB === 'undefined' || typeof indexedDB.deleteDatabase !== 'function') return Promise.resolve();
  return new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, 3_000);
    try {
      const req = indexedDB.deleteDatabase(`telegram-${accountId}`);
      req.onsuccess = finish;
      req.onerror = finish;
      req.onblocked = finish;
    } catch {
      finish();
    }
  });
}

/**
 * Removes all local Telegram session keys, caches, presence, and preferences for `accountId` on sign-out or account
 * deletion without pulling `@mtcute/web` into the main bundle.
 */
export async function forgetTelegramAccountStorage(accountId: string): Promise<void> {
  // Update localStorage & status first without double-invoking clientResetter; await client teardown BEFORE deleting IDB.
  try {
    localStorage.removeItem(onKey(accountId));
    localStorage.removeItem(`telegram:scroll:${accountId}`);
    localStorage.removeItem(`notes:tg:deviceId:${accountId}`);
  } catch {
    // Ignore storage refusals in private browsing.
  }
  setStatus(accountId, { kind: 'off' });
  await Promise.resolve(clientResetter?.(accountId)).catch(() => undefined);
  clearTelegramPresence(accountId, false);
  stickerResetter?.(accountId);
  if (typeof caches !== 'undefined') {
    await Promise.all([
      caches.delete(`telegram-stickers-v1:${accountId}`).catch(() => undefined),
      caches.delete('telegram-stickers-v1').catch(() => undefined),
    ]);
  }
  await deleteTelegramIdb(accountId);
}
