import Dexie from 'dexie';
import { getDisplayPrefs, lockAfterMs, locksOnSpaceLeave, subscribeDisplayPrefs } from '../ui/displayPrefs';
import { canMaintainVault } from '../domain/access';
import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { buildIndex, getIndexDelta, updateIndex, type CardIndex } from '../domain/cardIndex';
import { recentSearchesKey } from '../domain/search';
import type { ChatFolder } from '../domain/chatFolders';
import { toDateKey } from '../domain/dates';
import { lockedVaultIds, sortVaults, unreadVaultIds, VaultLocks, type VaultKeyHooks } from '../domain/locks';
import { vaultAllowsCloudTranslate, vaultAllowsPhotoOcr } from '../domain/privacyTiers';
import type { Card, CardRecord, Vault } from '../domain/types';
import { DexieStore } from '../storage/dexieStore';
import { localStorageJournal } from '../storage/journal';
import { CardRepository, isSealed } from '../storage/repository';
import { SyncEngine, SyncOffline, type SyncStatus } from '../sync/engine';
import { LiveSync } from '../sync/live';
import type { CommentCount, SharedCard, VaultShare } from '../sync/protocol';
import { deleteAttachment, fetchDrafts, fetchFeedReads, httpTransport, listAttachments, markAttachments, photoTransportFor, placesApiFor, sendDrafts, sendFeedReads, visionApiFor } from '../sync/http';
import { AttachmentKeeper } from '../photos/keeper';
import { reminderOf } from '../domain/reminders';
import { sealReminders } from '../reminders/sealed';
import { preparePhoto } from '../photos/prepare';
import { probeVideo } from '../photos/video';
import { PhotoService, type PhotoState } from '../photos/service';
import { resealVaults, type ResealLeft } from '../photos/reseal';
import { Keyring } from '../crypto/keyring';
import { decryptPayload, encryptPayload, unlockWithPin } from '../crypto/vaultKeys';
import { PhotoPlaces } from '../photos/places';
import { PhotoVisionStore } from '../photos/vision';
import { PhotoPeopleStore } from '../photos/people';
import { forgetPhotoSignatures } from '../photos/photoHash';
import { forgetTranslations, keepTranslationsIn, markTranslationsHydrated, syncTranslationsFromServer } from '../ui/translate';
import { closeChoiceNear } from '../ui/clipboardChoice';
import { forgetFolderScope } from '../ui/folderScope';
import { forgetPlaceChoices } from '../ui/location';
import { forgetBoardPrefs } from '../ui/pages/board';
import { forgetPhotoShapes } from '../ui/photoGrid';
import { forgetVoiceHidden, forgetVoiceMemory } from '../ui/voice';
import { forgetFeaturesCache } from './features';
import { diaryVault } from '../domain/access';
import { bindFeedReadSync, syncFeedReads } from '../ui/feedReadState';
import { bindVaultSeenDrafts, forgetVaultSeen } from '../ui/vaultSeen';
import { pendingScheduledVaultIds } from './entryReminders';
import { bindStickerMetaDrafts } from './stickerSync';
import { Drafts, forgetDrafts } from './drafts';
import { sealComments } from './sealedComments';
import { finishEncrypting } from './encrypting';
import { Unsynced } from './unsynced';
import { setNotifyDefaultLocal } from './notifyDefault';
import { forgetTelegramAccountStorage } from '../telegram/status';

/** Each account has its own database and journal, so accounts on one browser stay apart. */
export function openAccountStorage(accountId: string) {
  const store = new DexieStore(`notes-app:user:${accountId}`);
  const keyring = new Keyring();
  const repo = new CardRepository(store, keyring, undefined, undefined, localStorageJournal(`notes-app:journal:${accountId}`), `vault-${accountId}`);
  return { store, repo, keyring };
}

/** Whether an account's copy on this device holds changes or photos not yet on the server. */
export async function hasUnsent(accountId: string): Promise<boolean> {
  const store = new DexieStore(`notes-app:user:${accountId}`);
  try {
    return (await store.unsent()) > 0;
  } finally {
    store.close({ permanent: true });
  }
}

const activeAccountTeardowns = new Map<string, (permanent: boolean) => void>();

/** Removes an account's copy on this device: its notes, photos, keys, unsaved-edit journal and drafts. */
export async function forgetAccountStorage(accountId: string) {
  // Tear down all background loops & permanently close the open Dexie handle BEFORE deleting localStorage/IDB
  // so no in-flight sync/draft/photo write can resurrect the deleted database or keys while React unmounts.
  const teardown = activeAccountTeardowns.get(accountId);
  if (teardown) {
    activeAccountTeardowns.delete(accountId);
    teardown(true);
  }
  try {
    localStorage.removeItem(`notes-app:journal:${accountId}`);
    localStorage.removeItem(recentSearchesKey(accountId));
    localStorage.removeItem(`notes-app:view-once:${accountId}`);
    localStorage.removeItem(`notes-app:view-once-pending:${accountId}`);
    localStorage.removeItem(`notes-app:last-space:${accountId}`);
    localStorage.removeItem(`notes-app:notify-default:${accountId}`);
    localStorage.removeItem(`notes.call.peerVolumes:${accountId}`);
    localStorage.removeItem(`notes:drive:autobackup:${accountId}`);
  } catch {
    // Storage the browser refuses holds nothing to remove.
  }
  forgetFeaturesCache(accountId);
  forgetDrafts(accountId);
  forgetVaultSeen(accountId);
  forgetPhotoSignatures(accountId);
  forgetPhotoShapes(accountId);
  forgetPlaceChoices(accountId);
  forgetVoiceHidden(accountId);
  forgetBoardPrefs(accountId);
  forgetFolderScope(accountId);
  await forgetTelegramAccountStorage(accountId).catch(() => undefined);
  await Dexie.delete(`notes-app:user:${accountId}`);
}

/** Where a vault's key is kept on this device for fingerprint unlock. Never extractable. */
export const deviceKeyName = (vaultId: string) => `devicekey:${vaultId}`;

function openAccount(accountId: string) {
  const { store, repo, keyring } = openAccountStorage(accountId);
  const engine = new SyncEngine(repo, httpTransport(() => repo.deviceId(), accountId));
  repo.onChange = () => engine.schedule();
  engine.onNotifyDefault = (mode) => setNotifyDefaultLocal(accountId, mode);
  // Deferring `keyring.forget*` until `repo.settled()` lets editor writes queued during `BEFORE_LOCK_EVENT` finish
  // encrypting before keys are wiped, while Keyring's per-vault `keyVersion` protects any freshly unlocked key
  // (including direct `keyring.set` callers like wizard/encrypt/recover).
  const keys: VaultKeyHooks = {
    unlock: async (vault, pin) => {
      const key = vault.encryption && (await unlockWithPin(vault.encryption, pin, vault.id));
      if (key) keyring.set(vault.id, key);
      return !!key;
    },
    unlockStored: async (vault) => {
      const key = await repo.getMeta(deviceKeyName(vault.id));
      if (!(key instanceof CryptoKey)) return false;
      keyring.set(vault.id, key);
      return true;
    },
    forget: (id) => {
      const ver = keyring.keyVersion(id);
      void repo.settled().finally(() => {
        if (keyring.keyVersion(id) === ver) keyring.forget(id);
      });
    },
    forgetAll: () => {
      const snap = new Map(keyring.keyIds().map((id) => [id, keyring.keyVersion(id)]));
      if (!snap.size) return;
      void repo.settled().finally(() => {
        for (const [id, oldVer] of snap) {
          if (keyring.keyVersion(id) === oldVer) keyring.forget(id);
        }
      });
    },
  };
  const photos = new PhotoService(store, photoTransportFor(accountId), preparePhoto, undefined, undefined, probeVideo, keyring);
  // Where photos were taken, apart from the entries: sealed with an encrypted space's key, opened here as it's open.
  const places = new PhotoPlaces(placesApiFor(accountId), { get: (key) => repo.getMeta(key), set: (key, value) => repo.setMeta(key, value) }, {
    isEncrypted: (vaultId) => keyring.isEncrypted(vaultId),
    seal: async (vaultId, photoId, text) => {
      const key = keyring.key(vaultId);
      return key ? encryptPayload(key, text, photoId, vaultId) : null;
    },
    open: async (vaultId, photoId, data) => {
      const key = keyring.key(vaultId);
      return key ? decryptPayload(key, data, photoId, vaultId) : null;
    },
    subscribe: (listener) => keyring.subscribe(listener),
  });
  photos.places = places;
  photos.restore = places.restore;
  const vision = new PhotoVisionStore(
    visionApiFor(accountId),
    { get: (key) => repo.getMeta(key), set: (key, value) => repo.setMeta(key, value) },
    (vaultId) => keyring.isEncrypted(vaultId),
    () => getDisplayPrefs().photoSearch === 'on',
  );
  photos.vision = vision;
  // Faces found in an encrypted space are kept on this device sealed with its key, as its entries are.
  const people = new PhotoPeopleStore({ get: (key) => repo.getMeta(key), set: (key, value) => repo.setMeta(key, value) }, undefined, undefined, undefined, {
    isEncrypted: (vaultId) => keyring.isEncrypted(vaultId),
    isOpen: (vaultId) => !!keyring.key(vaultId),
    seal: async (vaultId, text) => {
      const key = keyring.key(vaultId);
      return key ? encryptPayload(key, text, 'photoPeople', vaultId) : null;
    },
    open: async (vaultId, data) => {
      const key = keyring.key(vaultId);
      return key ? decryptPayload(key, data, 'photoPeople', vaultId) : null;
    },
    subscribe: (listener) => keyring.subscribe(listener),
  });
  photos.people = people;
  // The server's list says which are sealed, so a sealed video is known without fetching its start.
  const listed = async () => {
    const stored = await listAttachments(accountId);
    photos.learn(stored);
    return stored;
  };
  const attachments = new AttachmentKeeper(
    {
      list: listed,
      mark: (change) => markAttachments(change, accountId),
      remove: (id) => deleteAttachment(id, accountId),
    },
    { get: (key) => repo.getMeta(key), set: (key, value) => repo.setMeta(key, value) },
    (id) => photos.forget(id),
    undefined,
    async (id) => {
      const facts = await photos.sealedFacts(id);
      return facts && { mime: facts.mime, name: facts.name ?? null, size: facts.size, width: facts.width ?? null, height: facts.height ?? null, duration: facts.duration ?? null };
    },
  );
  // One at a time: encrypting a vault starts one, and so does opening it, and two would copy the same photos twice.
  let resealing: Promise<unknown> = Promise.resolve();
  const reseal = (vaults: { vaultId: string; seal: boolean }[]) => {
    const run = resealing.then(() =>
      resealVaults(
        {
          cards: (vaultIds) => repo.cardsIn(vaultIds),
          stored: listed,
          local: photos.local,
          copyAs: (...args) => photos.copyAs(...args),
          rewrite: (id, change) => repo.rewrite(id, change),
          replaced: (pairs) => attachments.replaced(pairs),
          sharesPlaces: (vaultId) => places.sharesPlaces(vaultId),
          moved: (pairs, vaultId, patches, seal) => places.moved(pairs, vaultId, patches, seal),
          forget: (id) => photos.forget(id),
        },
        vaults,
      ),
    );
    resealing = run.catch(() => undefined);
    return run;
  };
  return {
    store,
    repo,
    engine,
    keyring,
    locks: new VaultLocks(undefined, undefined, keys),
    photos,
    attachments,
    reseal,
    unsynced: new Unsynced(),
    drafts: new Drafts(accountId, {
      fetch: (since) => fetchDrafts(since, accountId),
      send: (items) => sendDrafts(items, accountId),
    }),
  };
}

interface CardsValue {
  index: CardIndex;
  repo: CardRepository;
  engine: SyncEngine;
  vaults: Vault[];
  locks: VaultLocks;
  photos: PhotoService;
  /** Photos and files no entry holds, in the Trash for 30 days, then deleted from Drive too. */
  attachments: AttachmentKeeper;
  /** Copies the photos and files in these vaults that aren't kept as each keeps them, sealed or not (`resealVaults`). */
  reseal: (vaults: { vaultId: string; seal: boolean }[]) => Promise<ResealLeft>;
  keyring: Keyring;
  /** Cards with changes not yet sent to the server. */
  unsynced: Unsynced;
  /** What's written in the journal box or a comment box but not yet sent, following the account between devices. */
  drafts: Drafts;
  accountId: string;
  /** Cards shared with this account from outside its vaults, by card ID. */
  shared: ReadonlyMap<string, SharedCard>;
  /** The vaults each card is shared into, by card ID, besides its own: it shows in those vaults too. */
  sharedInto: ReadonlyMap<string, readonly string[]>;
  /** How many comments on each card are still open, by card ID, as of the last sync. Cards with none are missing. */
  commentCounts: ReadonlyMap<string, number>;
  /** User's custom chat folders grouping vaults, synced offline-first. */
  chatFolders: readonly ChatFolder[];
  /** Vaults with a PIN that aren't open on this device. */
  locked: ReadonlySet<string>;
}

const CardsContext = createContext<CardsValue | null>(null);

/**
 * What doesn't change while an account is open (its storage, sync, keys), and a way to the cards as they are now. An
 * entry's bubble reads these rather than `useCards`, which redraws everything that reads it whenever any card changes:
 * with thousands of entries and 150 drawn, one tick redrew them all. What a bubble shows it takes with
 * `useCardsSelect`, which redraws it only when that changes; what it needs only to act, from `latest()` at the time.
 */
export interface CardsServices {
  repo: CardRepository;
  engine: SyncEngine;
  locks: VaultLocks;
  photos: PhotoService;
  attachments: AttachmentKeeper;
  reseal: CardsValue['reseal'];
  keyring: Keyring;
  unsynced: Unsynced;
  drafts: Drafts;
  accountId: string;
  /** The cards and all that goes with them, as they are now: to read while acting, never to draw from. */
  latest: () => CardsValue;
  /** Hears each change to `latest()`. */
  subscribe: (listener: () => void) => () => void;
}

const ServicesContext = createContext<CardsServices | null>(null);

export function CardsProvider({ accountId, children }: { accountId: string; children: ReactNode }) {
  const [{ store, repo, engine, locks, photos, attachments, reseal, keyring, unsynced, drafts }] = useState(() => openAccount(accountId));
  // The latest value, set as it's drawn, and those to tell once it's on screen (`useCardsSelect`).
  const current = useRef<CardsValue | null>(null);
  const [heard] = useState(() => new Set<() => void>());
  const [services] = useState<CardsServices>(() => ({
    repo,
    engine,
    locks,
    photos,
    attachments,
    reseal,
    keyring,
    unsynced,
    drafts,
    accountId,
    latest: () => {
      if (!current.current) throw new Error('The cards are not read yet');
      return current.current;
    },
    subscribe: (listener) => {
      heard.add(listener);
      return () => heard.delete(listener);
    },
  }));
  // This account's durable translations: hydrated from local IndexedDB first, then synced incrementally from D1.
  useEffect(() => {
    let alive = true;
    void keepTranslationsIn(store).then(async () => {
      if (!alive) return;
      if (accountId !== 'local') await syncTranslationsFromServer(repo);
      if (alive) markTranslationsHydrated();
    });
    return () => {
      alive = false;
      void keepTranslationsIn(null);
    };
  }, [store, repo, accountId]);
  const [cards, setCards] = useState<Card[] | null>(null);
  const [vaults, setVaults] = useState<Vault[] | null>(null);
  const open = useSyncExternalStore(locks.subscribe, locks.getOpen);
  const locked = useMemo(() => lockedVaultIds(vaults ?? [], open), [vaults, open]);
  // Waits for the vault list, so a locked card can't flash up before its lock is known.
  const prevIndex = useRef<{ cards: Card[]; locked: ReadonlySet<string>; index: CardIndex } | null>(null);
  const index = useMemo<CardIndex | null>(() => {
    if (!cards || !vaults) return null;
    const prev = prevIndex.current;
    const next = prev && prev.locked === locked ? updateIndex(prev.index, prev.cards, cards, locked) : buildIndex(cards, locked);
    prevIndex.current = { cards, locked, index: next };
    return next;
  }, [cards, vaults, locked]);
  const [error, setError] = useState<string | null>(null);
  const [shared, setShared] = useState<ReadonlyMap<string, SharedCard>>(new Map());
  const [sharedInto, setSharedInto] = useState<ReadonlyMap<string, readonly string[]>>(new Map());
  const [commentCounts, setCommentCounts] = useState<ReadonlyMap<string, number>>(new Map());
  const [chatFolders, setChatFolders] = useState<readonly ChatFolder[]>([]);
  // The same object until something in it changes, since every entry on screen reads it.
  const value = useMemo<CardsValue | null>(
    () => (index && vaults ? { index, repo, engine, vaults, locks, locked, photos, attachments, reseal, keyring, unsynced, drafts, accountId, shared, sharedInto, commentCounts, chatFolders } : null),
    [index, repo, engine, vaults, locks, locked, photos, attachments, reseal, keyring, unsynced, drafts, accountId, shared, sharedInto, commentCounts, chatFolders],
  );

  // After a sync that left nothing to send, photos and files no entry holds go to the Trash, and those 30 days
  // there are deleted. Judged against every card readable here; a vault this device can't read all of (locked here,
  // or with cards it can't open, as just after another device encrypted it), or one this account can only view,
  // isn't judged, and nothing is deleted for good while there is one.
  const sweepView = useRef({ index, vaults, locked });
  sweepView.current = { index, vaults, locked };
  useEffect(() => {
    attachments.watch(() => {
      const { index: now, vaults: all, locked: shut } = sweepView.current;
      const { state, pending, lastSyncedAt } = engine.getStatus();
      const unread = unreadVaultIds(shut, all ?? [], now?.byId.values() ?? [], (c) => isSealed(c as Card), (id) => !!keyring.key(id));
      for (const vid of pendingScheduledVaultIds()) unread.add(vid);
      return {
        ready: state === 'idle' && !pending && !!lastSyncedAt && !!now,
        cards: () => now?.byId.values() ?? [],
        fresh: async () => (await repo.exportAll(shut)).cards,
        judges: (id) => {
          const vault = all?.find((v) => v.id === id);
          return !!vault && canMaintainVault(vault, unread);
        },
        mayDelete: unread.size === 0,
      };
    });
    return engine.subscribe(() => {
      const { state, pending, lastSyncedAt } = engine.getStatus();
      if (state === 'idle' && !pending && lastSyncedAt) {
        void attachments.sweep();
        void photos.places?.load();
        void photos.vision?.load();
      }
    });
  }, [attachments, engine, repo, keyring, photos]);

  // Per-space read state syncs privately across the user's devices via `drafts` (`kind: 'seen'`).
  useEffect(() => bindVaultSeenDrafts(accountId, drafts), [accountId, drafts]);
  // Which feed posts are read syncs the same way, by its own route: a row a post, where a draft is one value for a space.
  useEffect(
    () => bindFeedReadSync(accountId, { fetch: (since) => fetchFeedReads(since, accountId), send: (reads) => sendFeedReads(reads, accountId) }),
    [accountId],
  );
  // Sticker favorites, custom collections, and custom labels sync across the user's devices via `drafts` (`kind: 'stickers'`).
  useEffect(() => bindStickerMetaDrafts(repo, drafts), [repo, drafts]);

  // Drafts are sent and fetched after each sync, as the journal comes from other devices then too; and sent as the
  // app is left, rather than a moment later.
  useEffect(() => {
    let last: number | null = null;
    const stop = engine.subscribe(() => {
      const { state, lastSyncedAt } = engine.getStatus();
      if (state !== 'idle' || !lastSyncedAt || lastSyncedAt === last) return;
      last = lastSyncedAt;
      void drafts.sync().catch(() => undefined);
      void syncFeedReads().catch(() => undefined);
    });
    const leaving = () => {
      if (document.visibilityState !== 'hidden') return;
      void drafts.send().catch(() => undefined);
      void syncFeedReads().catch(() => undefined);
    };
    document.addEventListener('visibilitychange', leaving);
    return () => {
      stop();
      document.removeEventListener('visibilitychange', leaving);
    };
  }, [engine, drafts]);

  const prevLockedRef = useRef<Set<string>>(new Set());
  const prevNoCloudTranslateKeyRef = useRef<string>('');

  // An entry in a space with Cloud translation off (or encrypted) keeps no saved translation here. A Screen-Locked space's
  // stay while it's open (the server keeps them too) and go when it locks, below.
  // Only when a space actually transitions into `locked`, wipe in-memory translations, private drafts, voice buffers, and copy offers.
  useEffect(() => {
    if (!index || !vaults) return;
    const noCloudTranslateIds = new Set(vaults.filter((v) => !vaultAllowsCloudTranslate(v)).map((v) => v.id));
    const noCloudKey = noCloudTranslateIds.size ? [...noCloudTranslateIds].sort().join(',') : '';
    const noCloudChanged = noCloudKey !== prevNoCloudTranslateKeyRef.current;
    prevNoCloudTranslateKeyRef.current = noCloudKey;
    if (noCloudTranslateIds.size) {
      const delta = getIndexDelta(index);
      const needsForget =
        noCloudChanged ||
        !delta ||
        delta.changed.some(
          ({ old, next }) => (old && noCloudTranslateIds.has(old.vaultId)) || (next && noCloudTranslateIds.has(next.vaultId)),
        );
      if (needsForget) {
        forgetTranslations((id) => {
          const vid = index.byId.get(id)?.vaultId ?? index.lockedCards.get(id) ?? '';
          return noCloudTranslateIds.has(vid);
        });
      }
    }
    const prevLocked = prevLockedRef.current;
    const newlyLocked = new Set<string>();
    for (const id of locked) {
      if (!prevLocked.has(id)) newlyLocked.add(id);
    }
    prevLockedRef.current = new Set(locked);
    if (newlyLocked.size) {
      const diaryId = diaryVault(vaults, accountId)?.id;
      const diaryLocked = !!diaryId && newlyLocked.has(diaryId);
      forgetTranslations((id) => {
        const vid = index.lockedCards.get(id);
        return !!vid && newlyLocked.has(vid);
      }, true);
      drafts.clearMemory((kind, key) => {
        if (kind === 'comment') {
          const vid = index.lockedCards.get(key);
          return !!vid && newlyLocked.has(vid);
        }
        if (kind === 'journal') {
          const params = new URLSearchParams(key.includes('?') ? key.slice(key.indexOf('?') + 1) : key);
          const vid = params.get('vault');
          return (!!vid && newlyLocked.has(vid)) || (!vid && diaryLocked);
        }
        return false;
      });
      closeChoiceNear();
      forgetVoiceMemory();
    }
  }, [index, vaults, locked, drafts, accountId]);

  // A vault whose encryption was turned on but not finished (the tab closed, a sync failed) is finished when opened.
  useEffect(() => {
    for (const vault of vaults ?? []) {
      if (vault.encryption && !locked.has(vault.id)) void finishEncrypting(repo, engine, keyring, vault.id).catch(() => false);
    }
  }, [vaults, locked, repo, engine, keyring]);

  // Guards deferred sync/reseal timers against firing after an account switch.
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // Comments sealed as each encrypted vault open here seals its cards: once a session for each (an entry moved in
  // from another device, or while this one was away), and again a moment after an entry moves into one, once the
  // move has reached the server. Turning encryption on seals them too (see `finishEncrypting`).
  const commentHomes = useRef(new Map<string, string>());
  const commentsSealed = useRef(new Set<string>());
  useEffect(() => {
    if (!index || !vaults) return;
    const open = new Set(vaults.filter((v) => v.encryption && canMaintainVault(v, locked)).map((v) => v.id));
    if (!open.size) return;
    const due = new Set([...open].filter((id) => !commentsSealed.current.has(id)));
    const homes = commentHomes.current;
    const delta = homes.size > 0 ? getIndexDelta(index) : undefined;
    if (delta) {
      for (const { old, next } of delta.openChanged) {
        if (next) {
          const was = homes.get(next.id);
          if (was !== undefined && was !== next.vaultId && open.has(next.vaultId)) due.add(next.vaultId);
          homes.set(next.id, next.vaultId);
        } else if (old) {
          homes.delete(old.id);
        }
      }
    } else {
      for (const [id, card] of index.byId) {
        const was = homes.get(id);
        if (was !== undefined && was !== card.vaultId && open.has(card.vaultId)) due.add(card.vaultId);
        homes.set(id, card.vaultId);
      }
    }
    if (!due.size) return;
    due.forEach((id) => commentsSealed.current.add(id));
    // Not cancelled by the next change: what's due is already marked, so it must run while mounted.
    // One that couldn't be done (locked since, offline) is tried again at the next change.
    const retry = (id: string) => commentsSealed.current.delete(id);
    setTimeout(() => {
      if (!mounted.current) return;
      void engine.sync().then(
        async () => {
          if (!mounted.current) return;
          for (const id of due) {
            if (!mounted.current) return;
            const key = keyring.key(id);
            if (!key) retry(id);
            else await sealComments(id, key).catch(() => retry(id));
          }
        },
        () => due.forEach(retry),
      );
    }, 3000);
  }, [index, vaults, locked, engine, keyring]);

  // Photos and files kept as each vault open here keeps them: sealed in an encrypted vault (one encrypted before
  // photos were, or an entry moved in), as they are in any other (an entry moved out of one). Once a session for
  // each, after a sync, again when a card moves across an encryption boundary, and again while some couldn't be done.
  // Keyed by what's due, not the vault list itself, which every sync stores again: that would put it off and off.
  const resealing = useMemo(
    () =>
      JSON.stringify(
        vaults?.some((v) => v.encryption)
          ? vaults.filter((v) => canMaintainVault(v, locked)).map((v) => ({ vaultId: v.id, seal: !!v.encryption }))
          : [],
      ),
    [vaults, locked],
  );
  const resealed = useRef(new Set<string>());
  const resealHomes = useRef(new Map<string, string>());
  const [resealTick, setResealTick] = useState(0);
  useEffect(() => {
    if (!index || !vaults?.some((v) => v.encryption)) return;
    const vaultById = new Map(vaults.map((v) => [v.id, v]));
    const enc = new Set(vaults.filter((v) => v.encryption).map((v) => v.id));
    const homes = resealHomes.current;
    const delta = homes.size > 0 ? getIndexDelta(index) : undefined;
    let moved = false;
    const visit = (id: string, vaultId: string) => {
      const was = homes.get(id);
      if (was !== undefined && was !== vaultId && (enc.has(was) || enc.has(vaultId))) {
        const dest = vaultById.get(vaultId);
        if (dest) {
          resealed.current.delete(`${dest.id}:${!!dest.encryption}`);
          if (canMaintainVault(dest, locked)) moved = true;
        }
      }
      homes.set(id, vaultId);
    };
    if (delta) {
      for (const { old, next } of delta.openChanged) {
        if (next) visit(next.id, next.vaultId);
        else if (old) homes.delete(old.id);
      }
    } else {
      for (const [id, card] of index.byId) visit(id, card.vaultId);
    }
    if (moved) setResealTick((n) => n + 1);
  }, [index, vaults, locked]);
  useEffect(() => {
    const due = (JSON.parse(resealing) as { vaultId: string; seal: boolean }[]).filter((t) => !resealed.current.has(`${t.vaultId}:${t.seal}`));
    if (!due.length) return;
    const timer = setTimeout(() => {
      if (!mounted.current) return;
      const keys = due.map((t) => `${t.vaultId}:${t.seal}`);
      keys.forEach((k) => resealed.current.add(k));
      void engine
        .sync()
        .then(() => (mounted.current ? reseal(due) : { failed: 0, unknown: 0 }))
        .then(
          (left) => {
            if (left.failed || left.unknown) keys.forEach((k) => resealed.current.delete(k));
          },
          (err: unknown) => {
            keys.forEach((k) => resealed.current.delete(k));
            if (!(err instanceof SyncOffline)) console.error('Sealing photos and files failed', err);
          },
        );
    }, 5000);
    return () => clearTimeout(timer);
  }, [resealing, resealTick, engine, reseal]);

  // Reminders for todos in encrypted vaults open here, sealed for each of this account's browsers: a moment after their
  // cards change, and every half hour, as browsers turn reminders on elsewhere and reminders pass.
  // Only what reminds counts, so edits elsewhere don't start it (`index.todos` keeps identity across note edits).
  const activeTodos = index?.todos;
  const sealing = useMemo(() => {
    const open = (vaults ?? []).filter((v) => v.encryption && canMaintainVault(v, locked));
    if (!open.length) return { open, todos: [] as Card[], key: '' };
    const ids = new Set(open.map((v) => v.id));
    const todos = (activeTodos ?? []).filter((c) => ids.has(c.vaultId));
    const key = JSON.stringify([
      open.map((v) => [v.id, !!v.hidden, v.locked_display ?? null, v.chat?.autoDeleteSeconds ?? null]),
      todos.map((c) => [c.id, c.vaultId, !!c.viewOnce, !!c.pinnedAt, c.expiresAt ?? null, reminderOf(c)]),
    ]);
    return { open, todos, key };
  }, [activeTodos, vaults, locked]);
  const sealingRef = useRef(sealing);
  sealingRef.current = sealing;
  useEffect(() => {
    if (!sealingRef.current.open.length) return;
    let cancelled = false;
    const run = () =>
      void sealReminders(repo, sealingRef.current.open, sealingRef.current.todos, undefined, {
        accountId,
        isCancelled: () => cancelled,
      }).catch(() => undefined);
    const soon = setTimeout(run, 3000);
    const often = setInterval(run, 30 * 60_000);
    return () => {
      cancelled = true;
      clearTimeout(soon);
      clearInterval(often);
    };
  }, [sealing.key, repo, accountId]);

  // The shared lists change only when a sync brings new ones.
  useEffect(() => {
    let live = true;
    let last = '';
    const read = () =>
      void Promise.all([repo.getMeta('shared'), repo.getMeta('vaultShares'), repo.getMeta('commentCounts'), repo.getMeta('chatFolders')]).then(([list, into, counts, folders]) => {
        // Every sync ends here; lists the same as before must not redraw everything that reads them.
        const json = JSON.stringify([list ?? [], into ?? [], counts ?? [], folders ?? []]);
        if (!live || json === last) return;
        last = json;
        setShared(new Map(((list as SharedCard[] | undefined) ?? []).map((s) => [s.card_id, s])));
        const byCard = new Map<string, string[]>();
        for (const s of (into as VaultShare[] | undefined) ?? []) byCard.set(s.card_id, [...(byCard.get(s.card_id) ?? []), s.vault_id]);
        setSharedInto(byCard);
        setCommentCounts(new Map(((counts as CommentCount[] | undefined) ?? []).map((k) => [k.card_id, k.open])));
        setChatFolders((folders as ChatFolder[] | undefined) ?? []);
      }).catch(() => undefined);
    read();
    const stop = engine.subscribe(() => engine.getStatus().state !== 'syncing' && read());
    const stopRepo = repo.subscribeMeta(read);
    return () => {
      live = false;
      stop();
      stopRepo();
    };
  }, [repo, engine]);

  useEffect(() => {
    let active = true;
    let latest = 0;
    // Kept by what's stored: a card stored again under the same time (written out or sealed as its vault's encryption
    // changes) has another payload, so it's read again; one only marked as sent keeps its payload, and stays.
    const decoded = new Map<string, { at: number; payload: string; deleted: boolean; generation: number; card: Card }>();
    let lastRecords: CardRecord[] = [];

    const load = async (records: CardRecord[]) => {
      lastRecords = records;
      const run = ++latest;
      const generation = keyring.getGeneration();
      // Only the cards that changed are decoded; plaintext and locked/sealed cards decode synchronously without allocating
      // tens of thousands of Promises on a 10k-card warm reload.
      const loaded: Card[] = new Array<Card>(records.length);
      const misses: Promise<void>[] = [];
      for (let i = 0; i < records.length; i++) {
        const r = records[i];
        const hit = decoded.get(r.id);
        if (hit && hit.at === r.updated_at && hit.payload === r.payload && hit.deleted === r.deleted && hit.card.vaultId === r.vault_id && hit.generation === generation) {
          loaded[i] = hit.card;
          continue;
        }
        const syncCard = repo.decodeSync(r);
        if (syncCard) {
          decoded.set(r.id, { at: r.updated_at, payload: r.payload, deleted: r.deleted, generation, card: syncCard });
          loaded[i] = syncCard;
        } else {
          misses.push(
            repo.decode(r).then((card) => {
              decoded.set(r.id, { at: r.updated_at, payload: r.payload, deleted: r.deleted, generation, card });
              loaded[i] = card;
            }),
          );
        }
      }
      if (misses.length) await Promise.all(misses);
      if (decoded.size > records.length) {
        const keep = new Set(records.map((r) => r.id));
        for (const id of decoded.keys()) if (!keep.has(id)) decoded.delete(id);
      }
      // A sync that only marked cards as sent changes none of them: nothing to redraw.
      if (active && run === latest) setCards((prev) => (prev && prev.length === loaded.length && prev.every((card, i) => card === loaded[i]) ? prev : loaded));
    };
    // Opening or forgetting a key changes what can be read.
    const stopKeys = keyring.subscribe(() => load(lastRecords).catch((e: unknown) => active && setError(String(e))));

    let stopSync: (() => void) | null = null;
    let stopPhotos: (() => void) | null = null;
    let stopLive: (() => void) | null = null;
    const stopPlaces = photos.places?.start() ?? null;
    const stopVision = photos.vision?.start() ?? null;
    const stopPeople = photos.people?.start() ?? null;
    const live = new LiveSync(
      accountId,
      () => repo.getCursor(),
      async (news) => {
        const wakeCalls = () => {
          if (typeof window !== 'undefined') {
            window.dispatchEvent(new CustomEvent('notes:live-wake', { detail: { accountId, changed: !!news.changed } }));
          }
        };
        // This device's own save wakes it too: once the sync that pushed it has pulled up to the server's newest, there's
        // nothing more to fetch, so skip both the redundant sync and wake fanout.
        await engine.settled();
        if (!news.comments && !news.changed && engine.getStatus().state === 'idle' && (await repo.getCursor()) >= news.seq) return true;
        // Wake calls/reminders immediately for remote events (before waiting on a potentially long sync).
        wakeCalls();
        await engine.sync();
        return engine.getStatus().state === 'idle';
      },
      () => engine.getStatus().state !== 'expired',
      () => Promise.all([drafts.sync(), syncFeedReads()]).then(() => true),
    );
    void (async () => {
      // Hydrate vault encryption & privacy metadata BEFORE `repo.init()` (which replays crash journal) and
      // BEFORE starting `SyncEngine`/`PhotoService`, so cold-boot writes & uploads never fail open.
      const initialVaults = await repo.store.listVaults();
      if (!active) return;
      keyring.setVaults(initialVaults);
      photos.vision?.setPrivate(initialVaults.filter((v) => !vaultAllowsPhotoOcr(v) || !!v.chat?.autoDeleteSeconds).map((v) => v.id));
      photos.places?.setShares(new Map(initialVaults.map((v) => [v.id, !!v.chat?.sharePlaces])));
      await repo.init();
      if (!active) return;
      stopSync = engine.start();
      stopPhotos = photos.start();
      stopLive = live.start();
      void photos.places?.loadCached();
      void photos.vision?.loadCached();
      void photos.people?.loadCached();
    })().catch((e: unknown) => active && setError(String(e)));
    void navigator.storage?.persist?.();
    const stop = repo.store.subscribe((records) => {
      load(records).catch((e: unknown) => active && setError(String(e)));
    });
    // Only the latest list counts, if an earlier one is still being checked.
    let dirtyRound = 0;
    const stopDirty = repo.store.subscribeDirty((ids) => {
      const round = ++dirtyRound;
      void repo.waiting(ids).then((waiting) => round === dirtyRound && unsynced.set(waiting), () => undefined);
    });
    const stopVaults = repo.store.subscribeVaults((list) => {
      keyring.setVaults(list);
      // Which share where photos were taken, for photos added to them (`addPhoto`) and copied (`resealVaults`).
      photos.vision?.setPrivate(list.filter((v) => !vaultAllowsPhotoOcr(v) || !!v.chat?.autoDeleteSeconds).map((v) => v.id));
      photos.places?.setShares(new Map(list.map((v) => [v.id, !!v.chat?.sharePlaces])));
      // Every sync stores the list again: the same one keeps its identity, so what reads it doesn't redraw.
      const sorted = sortVaults(list);
      setVaults((was) => (was && JSON.stringify(was) === JSON.stringify(sorted) ? was : sorted));
    });
    const stopLocks = locks.start();
    const stopDrafts = drafts.start();
    // How long private spaces stay open, as set on this device (Settings, Privacy and security).
    const lockAsSet = () => {
      const prefs = getDisplayPrefs();
      locks.setAutoLock(lockAfterMs(prefs));
      locks.setLockOnBlur(locksOnSpaceLeave(prefs));
    };
    lockAsSet();
    const stopLockPrefs = subscribeDisplayPrefs(lockAsSet);
    let tornDown = false;
    const teardown = (permanent: boolean) => {
      if (tornDown) return;
      tornDown = true;
      active = false;
      stop();
      stopKeys();
      stopVaults();
      stopLockPrefs();
      stopDirty();
      stopLocks();
      stopDrafts();
      if (stopSync) stopSync();
      else engine.stop();
      stopPhotos?.();
      stopLive?.();
      stopPlaces?.();
      stopVision?.();
      stopPeople?.();
      if (activeAccountTeardowns.get(accountId) === teardown) activeAccountTeardowns.delete(accountId);
      store.close({ permanent });
    };
    activeAccountTeardowns.set(accountId, teardown);
    return () => teardown(false);
  }, [store, repo, engine, locks, photos, unsynced, drafts, accountId]);

  current.current = value;
  // Told after the change is drawn, so what reads it sees the same cards as what's drawn around it.
  useLayoutEffect(() => {
    if (value) for (const listener of [...heard]) listener();
  }, [value, heard]);

  if (error) {
    return (
      <div className="boot">
        <h1>Your notes couldn't be opened</h1>
        <p>This browser is blocking local storage, which can happen in a private window.</p>
        <pre>{error}</pre>
      </div>
    );
  }
  if (!value) return <div className="boot" aria-busy="true" />;
  return (
    <ServicesContext.Provider value={services}>
      <CardsContext.Provider value={value}>{children}</CardsContext.Provider>
    </ServicesContext.Provider>
  );
}

/** What doesn't change while the account is open: reading it never redraws (`CardsServices`). */
export function useServices(): CardsServices {
  const services = useContext(ServicesContext);
  if (!services) throw new Error('useServices must be used inside CardsProvider');
  return services;
}

/**
 * A piece of the cards, picked by `select`, redrawing only when what it picks changes (by `same`, else identity). The
 * picking runs on each change to any card, so it's to be quick: a lookup, not a walk through every card.
 */
export function useCardsSelect<T>(select: (cards: CardsValue) => T, same: (a: T, b: T) => boolean = Object.is): T {
  const { latest, subscribe } = useServices();
  const last = useRef<{ value: T } | null>(null);
  const pick = () => {
    const next = select(latest());
    if (last.current && same(last.current.value, next)) return last.current.value;
    last.current = { value: next };
    return next;
  };
  return useSyncExternalStore(subscribe, pick);
}

export function useCards(): CardsValue {
  const value = useContext(CardsContext);
  if (!value) throw new Error('useCards must be used inside CardsProvider');
  return value;
}

export function useSyncStatus(): SyncStatus {
  const { engine } = useServices();
  return useSyncExternalStore(engine.subscribe, engine.getStatus);
}

/** Today's date key, kept current if the app stays open past midnight. */
/** Every card with changes not yet sent to the server. */
export function useUnsynced(): ReadonlySet<string> {
  const { unsynced } = useServices();
  return useSyncExternalStore(unsynced.subscribe, unsynced.getIds);
}

/** Whether this card has changes not yet sent. Redraws only when that answer changes. */
export function useIsUnsynced(id: string): boolean {
  const { unsynced } = useServices();
  return useSyncExternalStore(unsynced.subscribe, () => unsynced.getIds().has(id));
}

export function useToday(): string {
  const [today, setToday] = useState(() => toDateKey(new Date()));
  useEffect(() => {
    const check = () => setToday(toDateKey(new Date()));
    const timer = setInterval(check, 60_000);
    document.addEventListener('visibilitychange', check);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', check);
    };
  }, []);
  return today;
}

export function usePhotoState(): PhotoState {
  const { photos } = useServices();
  return useSyncExternalStore(photos.subscribe, photos.getState);
}
