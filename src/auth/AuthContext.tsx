import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { claimLegacyNotes } from '../storage/legacy';
import { CardsProvider, forgetAccountStorage, hasUnsent, openAccountStorage } from '../state/CardsContext';
import { clearCallAccountStorage, leaveActiveCallsBeforeSignOut } from '../state/CallContext';
import { resetViewOnceState } from '../state/chatWave';
import { resetEntryReminders } from '../state/entryReminders';
import { forgetFeaturesCache, hydrateFeatures, setFeaturesAccount } from '../state/features';
import { leavePushHere } from '../reminders/push';
import { forgetPhotoSignatures, setPhotoHashAccount } from '../photos/photoHash';
import { deleteAccountOnServer, fetchSignedInAccounts, setRequestAccount, signInWithGoogle, signOutOfServer } from '../sync/http';
import { forgetTelegramAccountStorage } from '../telegram/status';
import { clearLiveFeedCommentCounts } from '../ui/feedCommentCounts';
import { clearFeedMediaSaveState } from '../ui/feedMediaSave';
import { clearFeedReadState, setFeedReadStateAccount } from '../ui/feedReadState';
import { clearFeedInteractions } from '../ui/feedInteractions';
import { resetDcardExtensionBridgeState } from '../ui/dcardExtensionBridge';
import { clearFeedImageProxyCache } from '../ui/useFeedImageSrc';
import { resetIncomingNotifyState } from '../ui/incomingTranslate';
import { resetShortMediaCache } from '../ui/shortMediaStore';
import { setFeedSignalsAccount } from '../ui/useFeedSignals';
import { clearFeedAutoSummarizePrefsCache } from '../ui/feedAutoSummarizePrefs';
import { clearFeedCommentsCache } from '../ui/feedCommentsCache';
import { clearFeedDigestCache } from '../ui/feedDigestCache';
import { clearFeedPasses } from '../ui/feedPasses';
import { resetFeedSpaceSession } from '../ui/feedSpaceSession';
import { resetSpaceHistory } from '../ui/spaceHistory';
import { forgetFolderScope, setFolderScopeAccount } from '../ui/folderScope';
import { forgetPlaceChoices, setPlaceChoicesAccount } from '../ui/location';
import { forgetBoardPrefs, setBoardPrefsAccount } from '../ui/pages/board';
import { forgetPhotoShapes, setPhotoShapesAccount } from '../ui/photoGrid';
import { forgetVoiceHidden, setVoiceHiddenAccount } from '../ui/voice';
import type { Account, SessionInfo } from '../sync/protocol';
import { SignInScreen } from './SignInScreen';

/** The account this browser opens with: the one last chosen in any tab. */
const ACCOUNT_KEY = 'notes-app:account';
/** Every account signed in on this browser, so the account menu can list them offline too. */
const ACCOUNTS_KEY = 'notes-app:accounts';

function load<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

function save(key: string, value: unknown) {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Private windows can refuse storage; the account still works until the tab closes.
  }
}

interface AuthValue {
  account: Account;
  /** The other accounts signed in on this browser, to switch to without signing in again. */
  others: Account[];
  switchTo: (account: Account) => void;
  /** Shows sign-in, to add another Google account while keeping this one. */
  addAccount: () => void;
  /** Signs this account out, and opens the next signed-in account if there is one. */
  signOut: () => Promise<void>;
  /** Deletes this account for good, given its email, then its copy on this device, and opens the next signed-in account. */
  deleteAccount: (email: string) => Promise<void>;
  /** Updates the signed-in account's displayed avatar/photo locally after saving on the server. */
  updateProfilePicture: (picture: string | null) => void;
}

const AuthContext = createContext<AuthValue | null>(null);

export function useAccount(): AuthValue {
  const value = useContext(AuthContext);
  if (!value) throw new Error('useAccount must be used inside AuthGate');
  return value;
}

/** Current account when inside AuthGate, or null in tests without sign-in. */
export function useOptionalAccount(): AuthValue | null {
  return useContext(AuthContext);
}

const sameAccount = (a: Account, b: Account) => a.id === b.id && a.name === b.name && a.email === b.email && (a.picture ?? null) === (b.picture ?? null);

/**
 * Shows sign-in until there is an account. The account is remembered on the device, so the app opens offline.
 * A browser can be signed in to several accounts; each has its own local database, and switching opens another's.
 */
export function AuthGate({ children }: { children: ReactNode }) {
  const [account, setAccount] = useState<Account | null>(() => {
    const saved = load<Account | null>(ACCOUNT_KEY, null);
    const id = saved?.id ?? null;
    setRequestAccount(id);
    setFeedSignalsAccount(id);
    setFeedReadStateAccount(id);
    setPhotoHashAccount(id);
    setPhotoShapesAccount(id);
    setPlaceChoicesAccount(id);
    setVoiceHiddenAccount(id);
    setBoardPrefsAccount(id);
    setFolderScopeAccount(id);
    return saved;
  });
  const activeAccountIdRef = useRef<string | null>(account?.id ?? null);
  const [signedIn, setSignedIn] = useState<Account[]>(() => load(ACCOUNTS_KEY, []));
  const [adding, setAdding] = useState(false);

  const open = useCallback((user: Account | null) => {
    const nextId = user?.id ?? null;
    const changed = activeAccountIdRef.current !== nextId;
    // Update request account BEFORE clearing per-account caches so in-flight responses for the outgoing account
    // see the new account immediately and cannot re-hydrate cleared buckets.
    setRequestAccount(nextId);
    if (changed) {
      activeAccountIdRef.current = nextId;
      clearFeedImageProxyCache();
      clearLiveFeedCommentCounts();
      clearFeedMediaSaveState();
      clearFeedInteractions();
      resetFeedSpaceSession();
      resetDcardExtensionBridgeState();
      resetShortMediaCache();
      resetEntryReminders(nextId);
      resetViewOnceState();
    }
    setFeedSignalsAccount(nextId);
    setFeedReadStateAccount(nextId);
    setPhotoHashAccount(nextId);
    setPhotoShapesAccount(nextId);
    setPlaceChoicesAccount(nextId);
    setVoiceHiddenAccount(nextId);
    setBoardPrefsAccount(nextId);
    setFolderScopeAccount(nextId);
    save(ACCOUNT_KEY, user);
    setAccount(user);
    setAdding(false);
  }, []);

  useEffect(() => {
    setFeaturesAccount(account?.id ?? null);
    setPhotoHashAccount(account?.id ?? null);
  }, [account?.id]);

  // The server knows which accounts this browser is signed in to. Asked again whenever another account opens.
  useEffect(() => {
    let live = true;
    fetchSignedInAccounts()
      .then((list) => {
        if (!live) return;
        save(ACCOUNTS_KEY, list);
        setSignedIn(list);
        // A name or photo changed at Google since this device last signed in.
        const fresh = account && list.find((a) => a.id === account.id);
        if (fresh && !sameAccount(fresh, account)) open(fresh);
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
    // Only when the open account changes, not when its details are refreshed.
  }, [account?.id, open]);

  const finish = useCallback(
    async ({ user, vaults, features }: SessionInfo) => {
      if (features) hydrateFeatures(user.id, features);
      const { store, keyring, repo } = openAccountStorage(user.id);
      try {
        await repo.putVaults(vaults);
        // Hydrate keyring before repo.init() so crash-journal replay respects encrypted vaults.
        keyring.setVaults(vaults);
        await repo.init();
        await claimLegacyNotes(repo);
      } finally {
        store.close({ permanent: true });
      }
      open(user);
    },
    [open],
  );

  const signIn = useCallback(async (credential: string) => finish(await signInWithGoogle(credential)), [finish]);

  // The account's copy on this device goes with it (its cards, photos, keys and drafts), unless it holds changes not
  // yet on the server: those stay, to sync at its next sign-in here.
  const signOut = useCallback(async () => {
    const leaving = account?.id;
    const keep = leaving ? await hasUnsent(leaving).catch(() => true) : true;
    const lastAccount = signedIn.every((a) => a.id === leaving);
    // Reminders and active WebRTC calls stop cleanly while this account's session cookie is still valid.
    await Promise.all([
      leavePushHere(leaving, lastAccount).catch(() => undefined),
      leaving ? leaveActiveCallsBeforeSignOut(leaving).catch(() => undefined) : Promise.resolve(),
    ]);
    const rest = await signOutOfServer().catch(() => signedIn.filter((a) => a.id !== account?.id));
    save(ACCOUNTS_KEY, rest);
    setSignedIn(rest);
    open(rest[0] ?? null);
    // Once its notes are closed, which opening another account does.
    if (leaving) {
      clearFeedAutoSummarizePrefsCache(leaving);
      clearFeedCommentsCache(leaving);
      clearFeedDigestCache(leaving);
      clearFeedPasses(leaving);
      resetFeedSpaceSession(leaving);
      resetSpaceHistory();
      clearFeedReadState(leaving);
      clearFeedInteractions(leaving);
      resetDcardExtensionBridgeState();
      clearCallAccountStorage(leaving);
      forgetPhotoSignatures(leaving);
      forgetPhotoShapes(leaving);
      forgetPlaceChoices(leaving);
      forgetVoiceHidden(leaving);
      forgetBoardPrefs(leaving);
      forgetFolderScope(leaving);
      resetIncomingNotifyState();
      // Always wipe Telegram MTProto keys & caches on sign-out even if unsent notes remain in Dexie.
      await forgetTelegramAccountStorage(leaving).catch(() => undefined);
    }
    if (leaving && !keep) await forgetAccountStorage(leaving).catch(() => undefined);
  }, [account, signedIn, open]);

  const deleteAccount = useCallback(
    async (email: string) => {
      if (!account) return;
      const lastAccount = signedIn.every((a) => a.id === account.id);
      await Promise.all([
        leavePushHere(account.id, lastAccount).catch(() => undefined),
        leaveActiveCallsBeforeSignOut(account.id).catch(() => undefined),
      ]);
      const rest = await deleteAccountOnServer(email);
      save(ACCOUNTS_KEY, rest);
      setSignedIn(rest);
      open(rest[0] ?? null);
      // Once its notes are closed, which opening another account does.
      forgetFeaturesCache(account.id);
      clearFeedAutoSummarizePrefsCache(account.id);
      clearFeedCommentsCache(account.id);
      clearFeedDigestCache(account.id);
      clearFeedPasses(account.id);
      resetFeedSpaceSession(account.id);
      resetSpaceHistory();
      clearFeedReadState(account.id);
      clearFeedInteractions(account.id);
      resetDcardExtensionBridgeState();
      clearCallAccountStorage(account.id);
      forgetPhotoSignatures(account.id);
      resetIncomingNotifyState();
      await forgetAccountStorage(account.id);
    },
    [account, signedIn, open],
  );

  const updateProfilePicture = useCallback(
    (picture: string | null) => {
      if (!account) return;
      const next: Account = { ...account, picture };
      save(ACCOUNT_KEY, next);
      setAccount(next);
      setSignedIn((prev) => {
        const updated = prev.map((a) => (a.id === account.id ? next : a));
        save(ACCOUNTS_KEY, updated);
        return updated;
      });
    },
    [account],
  );

  const value = useMemo<AuthValue | null>(
    () =>
      account
        ? { account, others: signedIn.filter((a) => a.id !== account.id), switchTo: open, addAccount: () => setAdding(true), signOut, deleteAccount, updateProfilePicture }
        : null,
    [account, signedIn, open, signOut, deleteAccount, updateProfilePicture],
  );

  if (!value || adding) {
    return (
      <SignInScreen
        onCredential={signIn}
        // Accounts still signed in on this browser open with one press, no Google needed.
        accounts={value ? [] : signedIn}
        onPick={open}
        onCancel={value ? () => setAdding(false) : undefined}
      />
    );
  }
  return (
    <AuthContext.Provider value={value}>
      <CardsProvider key={value.account.id} accountId={value.account.id}>
        {children}
      </CardsProvider>
    </AuthContext.Provider>
  );
}
