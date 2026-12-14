import { useEffect, useRef, useSyncExternalStore } from 'react';
import { useServices } from '../state/CardsContext';
import { telegramKeys } from '../telegram/keys';
import { setStatus, setTelegramOn, telegramOn, useTelegramStatus } from '../telegram/status';
import { useToast } from './Toast';
import { useAuthor } from './useSaveEntry';

/**
 * Keeps the chats linked to Telegram live up to date while the app is open (`telegramLive.ts`), once this device has signed
 * in to Telegram for the account. Only one tab does it at a time: the rest wait for it to close. The Telegram library
 * is loaded only then, not for anyone who never connects.
 */
export function useTelegramLive() {
  const { repo, photos, engine, accountId, latest, subscribe } = useServices();
  const toast = useToast();
  const tellRef = useRef(toast);
  tellRef.current = toast;
  const author = useAuthor();
  const account = useRef(author ?? { id: accountId, name: 'You' });
  account.current = author ?? { id: accountId, name: 'You' };
  // Redrawn as the status changes, so a sign-in or sign-out in the dialog is seen here; another tab's, by `storage`.
  useTelegramStatus(accountId);
  const on = useSyncExternalStore(
    (listener) => {
      window.addEventListener('storage', listener);
      return () => window.removeEventListener('storage', listener);
    },
    () => telegramOn(accountId),
  );

  useEffect(() => {
    if (!on || !telegramKeys()) return;
    const stop = new AbortController();
    let wakeSleep: (() => void) | null = null;
    const wake = () => {
      const fn = wakeSleep;
      wakeSleep = null;
      fn?.();
    };
    const onOnline = () => wake();
    const onVisible = () => {
      if (document.visibilityState === 'visible') wake();
    };
    window.addEventListener('online', onOnline);
    document.addEventListener('visibilitychange', onVisible);

    const sleepOrWake = (ms: number) =>
      new Promise<void>((resolve) => {
        if (stop.signal.aborted) return resolve();
        const done = () => {
          clearTimeout(timer);
          stop.signal.removeEventListener('abort', done);
          if (wakeSleep === done) wakeSleep = null;
          resolve();
        };
        const timer = window.setTimeout(done, ms);
        wakeSleep = done;
        stop.signal.addEventListener('abort', done, { once: true });
      });

    const run = async () => {
      let backoffMs = 5_000;
      while (!stop.signal.aborted) {
        let live: typeof import('../telegram/telegramLive');
        try {
          live = await import('../telegram/telegramLive');
        } catch {
          if (stop.signal.aborted) return;
          setStatus(accountId, { kind: 'problem', message: 'Couldn’t load Telegram sync — retrying. Reload if an update is ready.' });
          await sleepOrWake(backoffMs);
          backoffMs = Math.min(backoffMs * 2, 60_000);
          continue;
        }
        if (stop.signal.aborted) return;
        const client = live.telegramClient(accountId);
        if (!client || stop.signal.aborted) return;
        let me: Awaited<ReturnType<typeof live.signedInAs>> | undefined;
        try {
          me = await live.signedInAs(client);
        } catch (err) {
          console.warn('Telegram:', err);
          me = undefined;
        }
        if (stop.signal.aborted) return;
        if (me === null) {
          setTelegramOn(accountId, false);
          setStatus(accountId, { kind: 'problem', message: 'Telegram ended this device’s sign-in. Connect again to keep your chats up to date.' });
          return;
        }
        if (!me) {
          setStatus(accountId, { kind: 'problem', message: 'Can’t reach Telegram right now — retrying automatically.' });
          await sleepOrWake(backoffMs);
          backoffMs = Math.min(backoffMs * 2, 60_000);
          continue;
        }
        backoffMs = 5_000;
        setStatus(accountId, { kind: 'on', name: me.displayName, ...(me.phoneNumber ? { phone: me.phoneNumber } : {}) });
        const deps = {
          repo,
          photos,
          accountId,
          account: account.current,
          vaults: () => latest().vaults,
          sync: () => void engine.sync(),
          cards: () => latest().index.byId,
          onCards: subscribe,
          tell: (text: string) => tellRef.current(text, { sticky: true }),
        };
        const unfollow = live.follow(client, me, deps, (err) => console.warn('Telegram:', err));
        if (!stop.signal.aborted) await new Promise((done) => stop.signal.addEventListener('abort', done, { once: true }));
        unfollow();
        return;
      }
    };
    if (navigator.locks) void navigator.locks.request(`telegram-live:${accountId}`, { signal: stop.signal }, run).catch(() => undefined);
    else void run();
    return () => {
      window.removeEventListener('online', onOnline);
      document.removeEventListener('visibilitychange', onVisible);
      stop.abort();
      wake();
    };
  }, [on, accountId, repo, photos, engine, latest, subscribe]);
}
