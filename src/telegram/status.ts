import { useSyncExternalStore } from 'react';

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

export function setTelegramOn(accountId: string, on: boolean): void {
  try {
    if (on) localStorage.setItem(onKey(accountId), '1');
    else localStorage.removeItem(onKey(accountId));
  } catch {
    // Private browsing with storage off: it connects for this visit only.
  }
  setStatus(accountId, on ? { kind: 'starting' } : { kind: 'off' });
}

const statuses = new Map<string, TelegramStatus>();
const listeners = new Set<() => void>();
const queriedAccounts = new Set<string>();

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
        statuses.set(msg.accountId, msg.status);
        for (const listener of listeners) listener();
      } else if (msg.type === 'query') {
        const cur = statuses.get(msg.accountId);
        if (cur && cur.kind !== 'starting') {
          channel?.postMessage({ type: 'status', accountId: msg.accountId, status: cur } satisfies StatusMessage);
        }
      }
    });
  } catch {
    channel = null;
  }
  return channel;
}

export function setStatus(accountId: string, status: TelegramStatus): void {
  statuses.set(accountId, status);
  for (const listener of listeners) listener();
  try {
    getChannel()?.postMessage({ type: 'status', accountId, status } satisfies StatusMessage);
  } catch {
    // Ignore broadcast errors in restricted contexts.
  }
}

const subscribe = (listener: () => void) => {
  getChannel();
  listeners.add(listener);
  return () => listeners.delete(listener);
};

const OFF: TelegramStatus = { kind: 'off' };
const STARTING: TelegramStatus = { kind: 'starting' };

/** This account's Telegram connection on this device, as it is now. */
export function useTelegramStatus(accountId: string): TelegramStatus {
  return useSyncExternalStore(subscribe, () => {
    const cur = statuses.get(accountId);
    if (cur) return cur;
    if (telegramOn(accountId)) {
      if (!queriedAccounts.has(accountId)) {
        queriedAccounts.add(accountId);
        try {
          getChannel()?.postMessage({ type: 'query', accountId } satisfies StatusMessage);
        } catch {
          // Ignore broadcast errors.
        }
      }
      return STARTING;
    }
    return OFF;
  });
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
