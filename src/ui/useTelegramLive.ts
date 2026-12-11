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
    const run = async () => {
      const live = await import('../telegram/telegramLive');
      const client = live.telegramClient(accountId);
      if (!client || stop.signal.aborted) return;
      const me = await live.signedInAs(client).catch(() => undefined);
      if (stop.signal.aborted) return;
      if (me === null) {
        setTelegramOn(accountId, false);
        setStatus(accountId, { kind: 'problem', message: 'Telegram ended this device’s sign-in. Connect again to keep your chats up to date.' });
        return;
      }
      if (!me) {
        setStatus(accountId, { kind: 'problem', message: 'Can’t reach Telegram right now. It tries again when the app opens.' });
        return;
      }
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
    };
    if (navigator.locks) void navigator.locks.request(`telegram-live:${accountId}`, { signal: stop.signal }, run).catch(() => undefined);
    else void run();
    return () => stop.abort();
  }, [on, accountId, repo, photos, engine, latest, subscribe]);
}
