import { useEffect, useRef, useSyncExternalStore } from 'react';
import { extractMentionHandles, mentionHandle } from '../domain/aliases';
import { plainText } from '../domain/content';
import { useServices } from '../state/CardsContext';
import { getNotifyDefault } from '../state/notifyDefault';
import { telegramKeys } from '../telegram/keys';
import { getTelegramStatus, setStatus, setTelegramOn, subscribeTelegramStatus, telegramOn, useTelegramStatus } from '../telegram/status';
import { handleIncomingTelegramCard } from './incomingTranslate';
import { isOwnAuthor } from './spaceMembers';
import { useToast } from './Toast';
import { useAuthor } from './useSaveEntry';

/**
 * Keeps the chats linked to Telegram live up to date while the app is open (`telegramLive.ts`), once this device has signed
 * in to Telegram for the account. Only one tab does it at a time: the rest wait for it to close. The Telegram library
 * is loaded only then, not for anyone who never connects.
 */
export function useTelegramLive() {
  const { repo, photos, engine, accountId, latest, subscribe, drafts, keyring } = useServices();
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
    let backoffMs = 5_000;
    const wake = () => {
      const fn = wakeSleep;
      wakeSleep = null;
      fn?.();
    };
    const onOnline = () => {
      backoffMs = 5_000;
      wake();
    };
    const onVisible = () => {
      if (document.visibilityState === 'visible') wake();
    };
    const unsubStatus = subscribeTelegramStatus(() => {
      if (getTelegramStatus(accountId)?.kind === 'on') wake();
    });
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
      backoffMs = 5_000;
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
        let needsPassword = false;
        try {
          me = await live.signedInAs(client);
        } catch (err) {
          const code = err && typeof err === 'object' && 'text' in err ? String((err as { text: unknown }).text) : '';
          if (code === 'SESSION_PASSWORD_NEEDED') {
            needsPassword = true;
          } else {
            console.warn('Telegram:', err);
          }
          me = undefined;
        }
        if (stop.signal.aborted) return;
        if (needsPassword) {
          setStatus(accountId, { kind: 'problem', message: 'Telegram needs your two-step password. Open Settings → Telegram to finish signing in.' });
          // Pause until the user finishes 2FA (status becomes 'on'), then re-verify and start follow().
          while (!stop.signal.aborted && getTelegramStatus(accountId)?.kind !== 'on') {
            await sleepOrWake(60_000);
          }
          backoffMs = 5_000;
          continue;
        }
        if (me === null) {
          setTelegramOn(accountId, false, { kind: 'problem', message: 'Telegram ended this device’s sign-in. Connect again to keep your chats up to date.' });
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
          isVaultSealed: (vid: string) => keyring.isEncrypted(vid) && !keyring.key(vid),
          isVaultLocked: (vid: string) => latest().locked.has(vid),
          onIncomingCard: (card: import('../domain/types').Card, vault: import('../domain/types').Vault) => {
            const replied = card.type !== 'tag' && card.replyTo ? latest().index.byId.get(card.replyTo.id) : undefined;
            const repliedToMe =
              !!replied && replied.type !== 'tag' && !!replied.author && isOwnAuthor(replied.author.id, accountId, vault);
            const myHandle = mentionHandle(vault.my_alias ?? account.current.name).toLowerCase();
            const text = card.type !== 'tag' ? `${card.title} ${plainText(card.content)}` : '';
            const mentionedMe = !!myHandle && extractMentionHandles(text).includes(myHandle);
            void handleIncomingTelegramCard(card, vault, {
              drafts,
              isEncrypted: (vid) => keyring.isEncrypted(vid),
              isLocked: (vid) => latest().locked.has(vid),
              notifyDefault: getNotifyDefault(accountId),
              isReplyToMe: repliedToMe || mentionedMe,
            }).catch(() => undefined);
          },
        };
        const unfollow = live.follow(client, me, deps, (err) => {
          if (live.isAuthRevoked(err)) {
            setTelegramOn(accountId, false, {
              kind: 'problem',
              message: 'Telegram ended this device’s sign-in. Connect again to keep your chats up to date.',
            });
            stop.abort();
            return;
          }
          console.warn('Telegram:', err);
        });
        if (!stop.signal.aborted) await new Promise((done) => stop.signal.addEventListener('abort', done, { once: true }));
        unfollow();
        return;
      }
    };
    if (navigator.locks) void navigator.locks.request(`telegram-live:${accountId}`, { signal: stop.signal }, run).catch(() => undefined);
    else void run();
    return () => {
      unsubStatus();
      window.removeEventListener('online', onOnline);
      document.removeEventListener('visibilitychange', onVisible);
      stop.abort();
      wake();
    };
  }, [on, accountId, repo, photos, engine, latest, subscribe, drafts, keyring]);
}
