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

export function setStatus(accountId: string, status: TelegramStatus): void {
  statuses.set(accountId, status);
  for (const listener of listeners) listener();
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

const OFF: TelegramStatus = { kind: 'off' };
const STARTING: TelegramStatus = { kind: 'starting' };

/** This account's Telegram connection on this device, as it is now. */
export function useTelegramStatus(accountId: string): TelegramStatus {
  return useSyncExternalStore(subscribe, () => statuses.get(accountId) ?? (telegramOn(accountId) ? STARTING : OFF));
}
