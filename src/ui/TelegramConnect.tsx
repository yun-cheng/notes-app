import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { createPortal } from 'react-dom';
import { useNavigate } from 'react-router';
import { encode } from 'uqr';
import { chatKind, chatKindTabs, chatMatches, sortChats, type ChatKind, type ChatOrder } from '../domain/chatSearch';
import { resolveLockedDisplay } from '../domain/lockedDisplay';
import { canBringIn } from '../domain/telegramImport';
import { count as plural } from '../domain/plural';
import type { Vault } from '../domain/types';
import { useCards } from '../state/CardsContext';
import { trackEvent } from '../state/telemetry';
import { LOG_LIMIT } from '../storage/repository';
import { telegramKeys } from '../telegram/keys';
import type { Linked, LinkProgress, LiveChat } from '../telegram/telegramLive';
import { setTelegramOn } from '../telegram/status';
import { useBackToClose } from './backStack';
import { SCROLL_PAGE, type LinkMode } from '../telegram/scroll';
import { ChatKindTabs, ChatListTools } from './ChatListTools';
import { Icon } from './Icon';
import { spacePath } from './paths';
import { PinInput } from './PinInput';
import { useBackdropClose } from './useBackdrop';
import { useAuthor } from './useSaveEntry';
import { useUndo } from './useUndo';

type Live = typeof import('../telegram/telegramLive');
type Client = NonNullable<ReturnType<Live['telegramClient']>>;
type Me = Awaited<ReturnType<Live['signedInAs']>>;

type Stage = 'checking' | 'qr' | 'phone' | 'code' | 'password' | 'chats' | 'linking';

const rpcText = (err: unknown): string => (err && typeof err === 'object' && 'text' in err ? String((err as { text: unknown }).text) : '');

/** What Telegram's refusal means, said plainly, from its code (`PHONE_CODE_INVALID`, `FLOOD_WAIT_%d`, …). */
function problemText(err: unknown): string {
  if (err instanceof Error && err.message === 'VAULT_LOCKED') {
    return 'Unlock this hidden space first before linking its Telegram chat.';
  }
  const text = rpcText(err);
  if (text.startsWith('FLOOD_WAIT') || text.startsWith('SLOWMODE_WAIT') || text.startsWith('FLOOD_PREMIUM_WAIT')) {
    const rawSecs = err && typeof err === 'object' && 'seconds' in err ? Number((err as { seconds: unknown }).seconds) : NaN;
    const suffix = /_(\d+)$/.exec(text);
    const secs = Number.isFinite(rawSecs) && rawSecs > 0 ? rawSecs : suffix ? Number(suffix[1]) : 60;
    const minutes = Math.ceil(secs / 60);
    return `Telegram asks to wait ${minutes <= 1 ? 'a minute' : `${minutes} minutes`} before trying again.`;
  }
  switch (text) {
    case 'AUTH_KEY_UNREGISTERED':
    case 'SESSION_REVOKED':
    case 'AUTH_KEY_DUPLICATED':
      return 'Telegram ended this device’s sign-in. Sign in again to continue.';
    case 'PHONE_NUMBER_INVALID':
      return 'That isn’t a phone number Telegram knows. Put it with its country code, like +44 7700 900123.';
    case 'PHONE_NUMBER_BANNED':
      return 'Telegram has banned this phone number.';
    case 'PHONE_CODE_INVALID':
      return 'That code isn’t right. Check the one Telegram sent and try again.';
    case 'PHONE_CODE_EXPIRED':
      return 'That code has expired. Go back and send a new one.';
    case 'PASSWORD_HASH_INVALID':
      return 'That isn’t your Telegram password.';
    case 'AUTH_TOKEN_EXPIRED':
      return 'The code timed out. A new one is showing.';
    default:
      return navigator.onLine ? 'Telegram didn’t answer as expected. Try again.' : 'You’re offline. Connect to the internet and try again.';
  }
}

/** A QR code, black on white (`.telegram-connect__qr`). */
function QrCode({ text, label }: { text: string; label: string }) {
  const qr = useMemo(() => encode(text, { ecc: 'M', border: 2 }), [text]);
  const path = useMemo(() => {
    let d = '';
    qr.data.forEach((row, y) => row.forEach((on, x) => on && (d += `M${x},${y}h1v1h-1z`)));
    return d;
  }, [qr]);
  return (
    <svg className="telegram-connect__qr" viewBox={`0 0 ${qr.size} ${qr.size}`} role="img" aria-label={label} shapeRendering="crispEdges">
      <path d={path} fill="currentColor" />
    </svg>
  );
}

const when = (at?: number) => {
  if (!at) return '';
  const d = new Date(at);
  const today = new Date();
  if (d.toDateString() === today.toDateString()) return d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  return d.toLocaleDateString(undefined, d.getFullYear() === today.getFullYear() ? { month: 'short', day: 'numeric' } : { year: 'numeric', month: 'short', day: 'numeric' });
};

/**
 * Connects this device to the person's own Telegram account (since 2026-12-10), as Telegram's own apps do: by
 * scanning a QR code with Telegram on their phone, or with their phone number and the code Telegram sends, and their
 * two-step password if they have one. Then lists their chats, in tabs by kind, to link those with people, groups and Saved Messages: each linked one comes
 * into a space with its whole history and is kept up to date while the app is open (`useTelegramLive`).
 */
export function TelegramConnect({ onClose }: { onClose: () => void }) {
  const { repo, photos, engine, accountId, vaults, locked, keyring } = useCards();
  const author = useAuthor();
  const navigate = useNavigate();
  const { said } = useUndo();
  const keys = telegramKeys();

  const [stage, setStage] = useState<Stage>('checking');
  const [problem, setProblem] = useState('');
  const [busy, setBusy] = useState(false);
  const [qr, setQr] = useState('');
  const [scanned, setScanned] = useState(false);
  const [phone, setPhone] = useState('');
  const [code, setCode] = useState('');
  const [codeSent, setCodeSent] = useState<{ hash: string; type: string; length: number } | null>(null);
  const [password, setPassword] = useState('');
  const [hint, setHint] = useState('');
  const [me, setMe] = useState<NonNullable<Me> | null>(null);
  const [chats, setChats] = useState<LiveChat[] | null>(null);
  const [linked, setLinked] = useState<Linked>({});
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [progress, setProgress] = useState<{ chat: string; at: number; of: number; p?: LinkProgress }>({ chat: '', at: 0, of: 0 });
  const [results, setResults] = useState<Record<string, number>>({});
  /** Photos and files of each linked chat still to come after its words. */
  const [coming, setComing] = useState<Record<string, number>>({});
  const [query, setQuery] = useState('');
  const [order, setOrder] = useState<ChatOrder>('latest');
  /** How the chats picked come in: all of each, or as it's scrolled to. */
  const [mode, setMode] = useState<LinkMode>('all');
  const [kind, setKind] = useState<ChatKind>('all');

  const live = useRef<Live | null>(null);
  const client = useRef<Client | null>(null);
  const signIn = useRef<AbortController | null>(null);
  const linking = useRef<AbortController | null>(null);
  /** The two-step password, for a sign-in by QR code waiting on it. */
  const passwordWanted = useRef<((password: string) => void) | null>(null);
  const mounted = useRef(true);
  const checkGen = useRef(0);

  const close = () => {
    if (stage === 'linking') {
      linking.current?.abort();
      return;
    }
    onClose();
  };
  const backdrop = useBackdropClose(close);
  useBackToClose(close);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopImmediatePropagation();
      // A search typed is cleared first, as a search field's Escape does.
      if (query && stage === 'chats') return setQuery('');
      close();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  });
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      checkGen.current += 1;
      signIn.current?.abort();
      linking.current?.abort();
    };
  }, []);

  const signedIn = async (who: NonNullable<Me>) => {
    signIn.current?.abort();
    passwordWanted.current = null;
    if (client.current && live.current) {
      await live.current.flushTelegramStorage(client.current);
    }
    setTelegramOn(accountId, true, { kind: 'on', name: who.displayName, ...(who.phoneNumber ? { phone: who.phoneNumber } : {}) });
    if (!mounted.current) return;
    setMe(who);
    setStage('chats');
    await loadChats(who);
  };

  const loadChats = async (who: NonNullable<Me>) => {
    setChats(null);
    try {
      const [list, kept] = await Promise.all([live.current!.listChats(client.current!, who), live.current!.linkedChats(repo)]);
      setChats(list);
      setLinked(kept);
    } catch (err) {
      setProblem(problemText(err));
      setChats([]);
    }
  };

  const startQr = () => {
    if (!mounted.current || !client.current) return;
    signIn.current?.abort();
    passwordWanted.current = null;
    setBusy(false);
    const abort = new AbortController();
    signIn.current = abort;
    setStage('qr');
    setQr('');
    setScanned(false);
    setProblem('');
    client.current
      .signInQr({
        onUrlUpdated: (url) => {
          if (mounted.current) setQr(url);
        },
        onQrScanned: () => {
          if (mounted.current) setScanned(true);
        },
        password: () =>
          new Promise<string>((give) => {
            passwordWanted.current = give;
            void client.current!.getPasswordHint().then((h) => {
              if (mounted.current) setHint(h ?? '');
            }, () => undefined);
            if (mounted.current) setStage('password');
          }),
        invalidPasswordCallback: () => {
          if (mounted.current) setProblem('That isn’t your Telegram password.');
        },
        abortSignal: abort.signal,
      })
      .then((who) => void signedIn(who))
      .catch((err) => {
        if (abort.signal.aborted || !mounted.current) return;
        setProblem(problemText(err));
      });
  };

  const checkExisting = async () => {
    const gen = ++checkGen.current;
    const isStale = () => !mounted.current || checkGen.current !== gen;
    setStage('checking');
    setProblem('');
    try {
      live.current = await import('../telegram/telegramLive');
      if (isStale()) return;
      client.current = live.current.telegramClient(accountId);
      const who = await live.current.signedInAs(client.current!);
      if (isStale()) return;
      if (who) {
        setMe(who);
        setTelegramOn(accountId, true, { kind: 'on', name: who.displayName, ...(who.phoneNumber ? { phone: who.phoneNumber } : {}) });
        setStage('chats');
        await loadChats(who);
      } else startQr();
    } catch (err) {
      if (isStale()) return;
      if (rpcText(err) === 'SESSION_PASSWORD_NEEDED' && client.current) {
        passwordWanted.current = null;
        setHint((await client.current.getPasswordHint().catch(() => null)) ?? '');
        if (isStale()) return;
        setPassword('');
        setStage('password');
      } else {
        setProblem(problemText(err));
      }
    }
  };

  // Connects, and goes on from where this device is: signed in, its chats; else signing in.
  useEffect(() => {
    if (!keys) return;
    void checkExisting();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const sendCode = async (e?: FormEvent) => {
    e?.preventDefault();
    if (!phone.trim()) return;
    setBusy(true);
    setProblem('');
    try {
      const sent = await client.current!.sendCode({ phone: phone.trim() });
      if ('phoneCodeHash' in sent) {
        setCodeSent({ hash: sent.phoneCodeHash, type: sent.type, length: sent.length });
        setCode('');
        setStage('code');
      } else await signedIn(sent);
    } catch (err) {
      setProblem(problemText(err));
    } finally {
      setBusy(false);
    }
  };

  const checkCode = async (e?: FormEvent) => {
    e?.preventDefault();
    if (!codeSent || !code.trim()) return;
    setBusy(true);
    setProblem('');
    try {
      await signedIn(await client.current!.signIn({ phone: phone.trim(), phoneCodeHash: codeSent.hash, phoneCode: code.trim() }));
    } catch (err) {
      if (rpcText(err) === 'SESSION_PASSWORD_NEEDED') {
        setHint((await client.current!.getPasswordHint().catch(() => null)) ?? '');
        setPassword('');
        setStage('password');
      } else setProblem(problemText(err));
    } finally {
      setBusy(false);
    }
  };

  const checkPassword = async (e?: FormEvent) => {
    e?.preventDefault();
    if (!password) return;
    setProblem('');
    // Signing in by QR code waits on it there; by phone, it's checked here.
    if (passwordWanted.current) {
      const give = passwordWanted.current;
      passwordWanted.current = null;
      setBusy(true);
      give(password);
      setPassword('');
      return;
    }
    setBusy(true);
    try {
      await signedIn(await client.current!.checkPassword(password));
    } catch (err) {
      setProblem(problemText(err));
    } finally {
      setPassword('');
      setBusy(false);
    }
  };
  // A wrong password by QR code asks again.
  useEffect(() => {
    if (problem && stage === 'password') setBusy(false);
  }, [problem, stage]);

  // How many photos and files are still to come, as they come in behind the words.
  useEffect(() => {
    if (stage !== 'chats' || !live.current) return;
    const look = () =>
      void live.current!.comingFiles(repo).then((c) => setComing(Object.fromEntries(Object.entries(c).map(([id, { ids }]) => [id, ids.length]))), () => undefined);
    look();
    const timer = window.setInterval(look, 3000);
    return () => window.clearInterval(timer);
  }, [stage, repo]);

  const isHiddenLockedChat = (chatId: string): boolean => {
    const id = linked[chatId]?.vault;
    const found = vaults.find((v) => (id ? v.id === id : v.chat?.telegram?.chat === chatId));
    return !!found && (!!found.withheld || (!!found.hidden && locked.has(found.id)));
  };

  const spaceOf = (chatId: string): Vault | undefined => {
    const id = linked[chatId]?.vault;
    const found = vaults.find((v) => (id ? v.id === id : v.chat?.telegram?.chat === chatId) && !v.withheld);
    if (found && found.hidden && locked.has(found.id)) return undefined;
    return found;
  };

  const link = async () => {
    if (!me || !chats) return;
    const chosen = chats.filter((c) => picked.has(c.chat.id));
    if (!chosen.length) return;
    const abort = new AbortController();
    linking.current = abort;
    setStage('linking');
    setProblem('');
    const action = { current: '' };
    const deps = {
      repo,
      photos,
      accountId,
      account: author ?? { id: accountId, name: 'You' },
      vaults: () => vaults,
      sync: () => void engine.sync(),
      isVaultSealed: (vid: string) => keyring.isEncrypted(vid) && !keyring.key(vid),
      isVaultLocked: (vid: string) => locked.has(vid),
    };
    const got: Record<string, number> = {};
    let total = 0;
    for (const [i, c] of chosen.entries()) {
      if (abort.signal.aborted) break;
      setProgress({ chat: c.chat.name, at: i + 1, of: chosen.length });
      try {
        const { saved } = await live.current!.linkChat(client.current!, me, c, deps, { signal: abort.signal, action, mode, onProgress: (p) => setProgress({ chat: c.chat.name, at: i + 1, of: chosen.length, p }) });
        trackEvent('telegram_linked');
        got[c.chat.id] = saved;
        total += saved;
      } catch (err) {
        setProblem(`${c.chat.name}: ${problemText(err)}`);
      }
    }
    if (total) {
      const text = `Brought in ${plural(total, 'message')} from Telegram`;
      if (total <= LOG_LIMIT) said(text, action.current);
    }
    setResults((cur) => ({ ...cur, ...got }));
    setPicked(new Set());
    setLinked(await live.current!.linkedChats(repo));
    setStage('chats');
  };

  /** Changes how a linked chat comes in; to all of it, what's not in yet comes, as linking brings it. */
  const changeMode = async (c: LiveChat, to: LinkMode) => {
    if (!me) return;
    const abort = new AbortController();
    linking.current = abort;
    const deps = {
      repo,
      photos,
      accountId,
      account: author ?? { id: accountId, name: 'You' },
      vaults: () => vaults,
      sync: () => void engine.sync(),
      isVaultSealed: (vid: string) => keyring.isEncrypted(vid) && !keyring.key(vid),
      isVaultLocked: (vid: string) => locked.has(vid),
    };
    if (to === 'all') {
      setStage('linking');
      setProgress({ chat: c.chat.name, at: 1, of: 1 });
    }
    try {
      const saved = await live.current!.setLinkMode(client.current!, me, c.chat.id, to, deps, { signal: abort.signal, action: { current: '' }, onProgress: (p) => setProgress({ chat: c.chat.name, at: 1, of: 1, p }) });
      if (saved) setResults((cur) => ({ ...cur, [c.chat.id]: (cur[c.chat.id] ?? 0) + saved }));
    } catch (err) {
      setProblem(`${c.chat.name}: ${problemText(err)}`);
    }
    setLinked(await live.current!.linkedChats(repo));
    setStage('chats');
  };

  const unlink = async (chatId: string) => {
    await live.current!.unlinkChat(repo, chatId, accountId);
    setLinked(await live.current!.linkedChats(repo));
  };

  const signOutOfTelegram = async () => {
    setBusy(true);
    try {
      // Await `signOut` BEFORE `setTelegramOn(false)` because `setTelegramOn(false)` immediately destroys the cached client.
      await live.current!.signOut(client.current!, accountId, repo);
    } finally {
      setTelegramOn(accountId, false);
      if (mounted.current) setBusy(false);
    }
    onClose();
  };

  const open = (vault: Vault) => {
    onClose();
    void navigate(spacePath(vault));
  };

  // Every chat, in tabs by kind; channels and bots shown as coming later.
  const tabs = chatKindTabs((chats ?? []).map((c) => c.chat.type));
  const inTab = tabs.some((t) => t.id === kind) ? kind : 'all';
  const shown = sortChats(
    (chats ?? []).filter((c) => (inTab === 'all' || chatKind(c.chat.type) === inTab) && chatMatches(c.chat.name, query)),
    order,
    (c) => c.chat.name,
    (c) => c.at ?? 0,
  );
  const isVisiblyLinked = (chatId: string) => !!linked[chatId] && !isHiddenLockedChat(chatId);
  // Exclude hidden locked chats from "Select all" so bulk-linking never mutates or leaks hidden locked spaces.
  const unlinked = (chats ?? []).filter((c) => canBringIn(c.chat) && !isVisiblyLinked(c.chat.id) && !isHiddenLockedChat(c.chat.id));
  // Select all picks the chats shown, as a filtered list's does; ones picked before stay picked.
  const shownUnlinked = shown.filter((c) => canBringIn(c.chat) && !isVisiblyLinked(c.chat.id) && !isHiddenLockedChat(c.chat.id));
  const narrowed = !!query || inTab !== 'all';
  const allPicked = shownUnlinked.length > 0 && shownUnlinked.every((c) => picked.has(c.chat.id));
  const togglePick = (id: string) => setPicked((cur) => (cur.has(id) ? new Set([...cur].filter((x) => x !== id)) : new Set([...cur, id])));
  const pct = progress.p?.total ? Math.round((progress.p.done / progress.p.total) * 100) : 0;

  return createPortal(
    <div className="dialog-backdrop" {...backdrop}>
      <div className="dialog photo-import telegram-import telegram-connect" role="dialog" aria-modal="true" aria-label="Telegram">
        <div className="dialog__head">
          <h2>{me ? 'Telegram' : 'Connect Telegram'}</h2>
          <button type="button" className="icon-btn" aria-label={stage === 'linking' ? 'Stop' : 'Close'} onClick={close}>
            <Icon name="close" size={18} />
          </button>
        </div>

        {!keys && (
          <div className="photo-import__body">
            <p className="prose-note">This copy of the app was built without a Telegram app’s keys, so it can’t connect to Telegram. Import from Telegram Desktop’s export still works.</p>
            <div className="photo-import__actions">
              <button type="button" className="btn btn--primary" onClick={onClose}>
                Close
              </button>
            </div>
          </div>
        )}

        {keys && stage === 'checking' && (
          <div className="photo-import__body">
            {problem ? (
              <>
                <p className="telegram-connect__problem" role="alert">
                  {problem}
                </p>
                <div className="photo-import__actions">
                  <button
                    type="button"
                    className="btn btn--quiet"
                    onClick={() => {
                      if (client.current) startQr();
                      else void checkExisting();
                    }}
                  >
                    Sign in again
                  </button>
                  <button type="button" className="btn btn--primary" onClick={() => void checkExisting()}>
                    Try again
                  </button>
                </div>
              </>
            ) : (
              <p className="photo-import__reading" role="status">
                Connecting to Telegram…
              </p>
            )}
          </div>
        )}

        {keys && stage === 'qr' && (
          <div className="photo-import__body telegram-connect__signin">
            <div className="telegram-connect__qr-box" aria-live="polite">
              {qr ? <QrCode text={qr} label="QR code to sign in with Telegram" /> : <div className="telegram-connect__qr telegram-connect__qr--waiting" />}
              {scanned && <p className="telegram-connect__scanned">Scanned. Signing in…</p>}
            </div>
            <ol className="telegram-import__steps">
              <li>Open Telegram on your phone.</li>
              <li>
                Go to <strong>Settings → Devices → Link Desktop Device</strong>.
              </li>
              <li>Point your phone at this code.</li>
            </ol>
            {problem && (
              <p className="telegram-connect__problem" role="alert">
                {problem}{' '}
                <button type="button" className="btn btn--quiet" onClick={startQr}>
                  Try again
                </button>
              </p>
            )}
            <p className="prose-note">This device signs in to Telegram itself, as Telegram’s own apps do: your chats come straight from Telegram, never through this app’s server.</p>
            <div className="photo-import__actions">
              <button
                type="button"
                className="btn btn--quiet"
                onClick={() => {
                  signIn.current?.abort();
                  passwordWanted.current = null;
                  setBusy(false);
                  setProblem('');
                  setStage('phone');
                }}
              >
                Sign in with phone number
              </button>
            </div>
          </div>
        )}

        {keys && stage === 'phone' && (
          <form className="photo-import__body" onSubmit={(e) => void sendCode(e)}>
            <label className="field">
              <span>Your phone number</span>
              <input className="text-input" type="tel" autoComplete="tel" inputMode="tel" placeholder="+44 7700 900123" value={phone} onChange={(e) => setPhone(e.target.value)} autoFocus />
            </label>
            <p className="prose-note">With its country code. Telegram sends a code to your Telegram app on another device, or by text message.</p>
            {problem && (
              <p className="telegram-connect__problem" role="alert">
                {problem}
              </p>
            )}
            <div className="photo-import__actions">
              <button type="button" className="btn btn--quiet" onClick={startQr}>
                Use QR code
              </button>
              <button type="submit" className="btn btn--primary" disabled={busy || !phone.trim()}>
                {busy ? 'Sending…' : 'Next'}
              </button>
            </div>
          </form>
        )}

        {keys && stage === 'code' && codeSent && (
          <form className="photo-import__body" onSubmit={(e) => void checkCode(e)}>
            <label className="field">
              <span>Code</span>
              <input
                className="text-input telegram-connect__code"
                inputMode="numeric"
                autoComplete="one-time-code"
                maxLength={codeSent.length || 8}
                value={code}
                onChange={(e) => {
                  const next = e.target.value.replace(/\D/g, '');
                  setCode(next);
                }}
                autoFocus
              />
            </label>
            <p className="prose-note">
              {codeSent.type === 'app' ? `Telegram sent it to your Telegram app on another device, in a chat from Telegram.` : codeSent.type === 'sms' ? `Telegram sent it by text message to ${phone}.` : codeSent.type === 'call' ? `Telegram is calling ${phone} to say it.` : `Telegram sent it to ${phone}.`}
            </p>
            {problem && (
              <p className="telegram-connect__problem" role="alert">
                {problem}
              </p>
            )}
            <div className="photo-import__actions">
              <button type="button" className="btn btn--quiet" onClick={() => (setProblem(''), setStage('phone'))}>
                Back
              </button>
              <button type="submit" className="btn btn--primary" disabled={busy || !code.trim()}>
                {busy ? 'Checking…' : 'Sign in'}
              </button>
            </div>
          </form>
        )}

        {keys && stage === 'password' && (
          <form className="photo-import__body" onSubmit={(e) => void checkPassword(e)}>
            <label className="field">
              <span>Your Telegram password</span>
              <PinInput value={password} onChange={(e) => setPassword(e.target.value)} autoFocus aria-label="Your Telegram password" />
            </label>
            <p className="prose-note">Your account has two-step verification: the password you set in Telegram, not a code.{hint ? ` Hint: ${hint}` : ''}</p>
            {problem && (
              <p className="telegram-connect__problem" role="alert">
                {problem}
              </p>
            )}
            <div className="photo-import__actions">
              <button type="button" className="btn btn--quiet" onClick={startQr}>
                Start again
              </button>
              <button type="submit" className="btn btn--primary" disabled={busy || !password}>
                {busy ? 'Checking…' : 'Sign in'}
              </button>
            </div>
          </form>
        )}

        {keys && stage === 'chats' && me && (
          <div className="photo-import__body">
            <p className="telegram-connect__who">
              Signed in as <strong>{me.displayName}</strong>
              {me.phoneNumber ? ` (+${me.phoneNumber})` : ''}
            </p>
            {problem && (
              <p className="telegram-connect__problem" role="alert">
                {problem}
              </p>
            )}
            {!chats ? (
              <p className="photo-import__reading" role="status">
                Getting your chats…
              </p>
            ) : (
              <>
                <ChatKindTabs tabs={tabs} kind={inTab} onKind={setKind} />
                <ChatListTools count={chats.length} query={query} onQuery={setQuery} order={order} onOrder={setOrder} />
                {shownUnlinked.length > 1 && (
                  <div className="telegram-import__all">
                    <span>{picked.size ? `${picked.size} of ${unlinked.length} chats` : `${plural(unlinked.length, 'chat')} not linked`}</span>
                    <button
                      type="button"
                      className="btn btn--quiet"
                      onClick={() =>
                        setPicked((cur) => {
                          const next = new Set(cur);
                          for (const c of shownUnlinked) {
                            if (allPicked) next.delete(c.chat.id);
                            else next.add(c.chat.id);
                          }
                          return next;
                        })
                      }
                    >
                      {allPicked ? (narrowed ? 'Select none of these' : 'Select none') : narrowed ? `Select these ${shownUnlinked.length}` : 'Select all'}
                    </button>
                  </div>
                )}
                {query && !shown.length && <p className="prose-note">No chats called “{query.trim()}”.</p>}
                <ul className="telegram-import__chats" hidden={!shown.length}>
                  {shown.map((c) => {
                    const hiddenLocked = isHiddenLockedChat(c.chat.id);
                    const isLinked = !!linked[c.chat.id] && !hiddenLocked;
                    const can = canBringIn(c.chat);
                    const space = spaceOf(c.chat.id);
                    const spaceLocked = !!space && locked.has(space.id);
                    const spaceName = space ? resolveLockedDisplay(space, spaceLocked).name : '';
                    const facts = [when(c.at), c.unread ? `${c.unread.toLocaleString()} unread` : '', !hiddenLocked && results[c.chat.id] ? `${plural(results[c.chat.id], 'message')} brought in` : '', !hiddenLocked && coming[c.chat.id] ? `${plural(coming[c.chat.id], 'photo or file', 'photos and files')} to come` : '', !isLinked && space ? `adds what’s new to “${spaceName}”` : '', can ? '' : `${chatKind(c.chat.type) === 'bots' ? 'bots' : 'channels'} come later`].filter(Boolean).join(' · ');
                    return (
                      <li key={c.chat.id} className={`telegram-import__chat${can ? '' : ' is-later'}`}>
                        {isLinked ? (
                          <div className="telegram-import__pick telegram-connect__linked">
                            <Icon name="check" size={16} />
                            <span className="telegram-import__name">{c.chat.name}</span>
                            <span className="telegram-import__facts">
                              Linked · {linked[c.chat.id].mode === 'scroll' ? (linked[c.chat.id].complete ? 'as you scroll, all in' : 'as you scroll') : 'everything'}
                              {facts ? ` · ${facts}` : ''}
                            </span>
                          </div>
                        ) : (
                          <label className="telegram-import__pick">
                            <input type="checkbox" disabled={!can} checked={can && picked.has(c.chat.id)} onChange={() => togglePick(c.chat.id)} />
                            <span className="telegram-import__name">{c.chat.name}</span>
                            <span className="telegram-import__facts">
                              {c.preview}
                              {c.preview && facts ? ' · ' : ''}
                              {facts}
                            </span>
                          </label>
                        )}
                        {isLinked && (
                          <span className="telegram-connect__row-actions">
                            <select
                              className="telegram-import__order"
                              aria-label={`How ${c.chat.name} comes in`}
                              value={linked[c.chat.id].mode ?? 'all'}
                              onChange={(e) => void changeMode(c, e.target.value as LinkMode)}
                            >
                              <option value="all">Everything</option>
                              <option value="scroll">As I scroll</option>
                            </select>
                            {space && !spaceLocked && (
                              <button type="button" className="btn btn--quiet" onClick={() => open(space)}>
                                Open
                              </button>
                            )}
                            <button type="button" className="btn btn--quiet" onClick={() => void unlink(c.chat.id)}>
                              Unlink
                            </button>
                          </span>
                        )}
                      </li>
                    );
                  })}
                </ul>
                {!chats.length && !problem && <p className="prose-note">No chats yet.</p>}
                {picked.size > 0 && (
                  <label className="telegram-connect__mode">
                    <span>Bring in</span>
                    <select className="telegram-import__order" value={mode} onChange={(e) => setMode(e.target.value as LinkMode)}>
                      <option value="all">Everything</option>
                      <option value="scroll">As I scroll</option>
                    </select>
                    <span className="prose-note">
                      {mode === 'all'
                        ? 'The whole history: search, Photos and the Map find all of it.'
                        : `The latest ${SCROLL_PAGE} messages, then earlier ones as you scroll up to them, kept once in. For big chats; search finds only what’s in.`}
                    </span>
                  </label>
                )}
                <p className="prose-note">
                  Each linked chat comes into a space of its own: everything, its words in moments and then its photos, videos, voice messages and files behind them, newest first, while the app is open; or as you scroll. New messages, edits and deletions come in while the app is open, and what came meanwhile when it opens. Your messages show on the right, as yours. Saved Messages comes in too, as a space of your notes to yourself. Channels and bots come later; sending from here comes next.
                </p>
              </>
            )}
            <div className="photo-import__actions">
              <button type="button" className="btn btn--quiet" disabled={busy} onClick={() => void signOutOfTelegram()}>
                Sign out of Telegram
              </button>
              <button type="button" className="btn btn--primary" disabled={!picked.size} onClick={() => void link()}>
                {picked.size === 1 ? `Link ${chats?.find((c) => picked.has(c.chat.id))?.chat.name}` : picked.size ? `Link ${plural(picked.size, 'chat')}` : 'Link'}
              </button>
            </div>
          </div>
        )}

        {keys && stage === 'linking' && (
          <div className="photo-import__body">
            <div className="dups-progress" role="status">
              <p>
                {progress.p?.stage === 'saving'
                  ? `Bringing in ${progress.p.done.toLocaleString()} of ${plural(progress.p.total, 'message')}…`
                  : progress.p?.stage === 'fetching'
                    ? `Getting messages from Telegram… ${progress.p.done.toLocaleString()} so far`
                    : 'Getting messages from Telegram…'}
              </p>
              <div className="dups-progress__track" aria-hidden="true">
                <div className={`dups-progress__fill${progress.p?.stage === 'saving' ? '' : ' dups-progress__fill--busy'}`} style={{ width: progress.p?.stage === 'saving' ? `${pct}%` : '30%' }} />
              </div>
              <p className="prose-note photo-import__file">
                {progress.chat}
                {progress.of > 1 ? ` (${progress.at} of ${progress.of})` : ''}
              </p>
            </div>
            <div className="photo-import__actions">
              <button type="button" className="btn btn--quiet" onClick={() => linking.current?.abort()}>
                Stop
              </button>
            </div>
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
}
