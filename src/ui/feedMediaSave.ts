import { useMemo, useSyncExternalStore } from 'react';
import { canonicalFeedImageUrl, collectFeedEntryPhotoUrls } from '../domain/feedDisplay';
import { normalizePttImageUrl } from '../domain/pttParser';
import type { JSONNode, NoteCard, TodoCard } from '../domain/types';
import { VaultClosed } from '../photos/service';
import { useServices } from '../state/CardsContext';
import { SyncAuthExpired, SyncOffline } from '../sync/engine';
import { fetchWebPicture } from '../sync/http';
import { useKeptHere } from './useKeptHere';
import { useToast } from './Toast';
import { usePermissions } from './viewOnly';

type SaveProgress = { done: number; total: number };

const MAX_ARCHIVED_URLS = 60;

/**
 * Module-level per-card save lock shared across `EntryMenu` and `FeedPhotoLightbox` so unmounting a context menu
 * immediately on click never drops the lock or allows duplicate concurrent Drive uploads for the same entry.
 */
const inFlightSaves = new Map<string, SaveProgress>();
const saveListeners = new Set<() => void>();
let saveEpoch = 0;

function notifySaveListeners() {
  for (const fn of saveListeners) fn();
}

function setCardSaveProgress(cardId: string, progress: SaveProgress | null) {
  if (progress) inFlightSaves.set(cardId, progress);
  else inFlightSaves.delete(cardId);
  notifySaveListeners();
}

/** Clears per-card save locks and invalidates any in-flight save from a previous account session. */
export function clearFeedMediaSaveState(): void {
  saveEpoch++;
  if (!inFlightSaves.size) return;
  inFlightSaves.clear();
  notifySaveListeners();
}

/** Collects every stored blob ID created by `photos.addBlock(...)` (display/video + optional poster/original/motion). */
export function collectPhotoNodeBlobIds(node: JSONNode): string[] {
  const ids: string[] = [];
  const attrs = node.attrs as
    | { id?: unknown; poster?: unknown; original?: string | { id?: unknown } | null; motion?: string | { id?: unknown } | null }
    | undefined;
  if (typeof attrs?.id === 'string' && attrs.id) ids.push(attrs.id);
  if (typeof attrs?.poster === 'string' && attrs.poster) ids.push(attrs.poster);
  const orig = attrs?.original;
  if (typeof orig === 'string' && orig) ids.push(orig);
  else if (orig && typeof orig === 'object' && typeof orig.id === 'string' && orig.id) ids.push(orig.id);
  const mot = attrs?.motion;
  if (typeof mot === 'string' && mot) ids.push(mot);
  else if (mot && typeof mot === 'object' && typeof mot.id === 'string' && mot.id) ids.push(mot.id);
  return ids;
}

function subscribeSaveProgress(onStoreChange: () => void): () => void {
  saveListeners.add(onStoreChange);
  return () => {
    saveListeners.delete(onStoreChange);
  };
}

function useCardSaveProgress(cardId: string | undefined): SaveProgress | null {
  return useSyncExternalStore(
    subscribeSaveProgress,
    () => (cardId ? (inFlightSaves.get(cardId) ?? null) : null),
    () => null,
  );
}

/**
 * Downloads external preview/inline photos from a feed entry and archives them into the user's Google Drive
 * as durable local attachments on the card. Used by EntryMenu and PhotoViewer (never cluttering feed card surfaces).
 */
export function useSaveFeedImagesToDrive(card: NoteCard | TodoCard | undefined) {
  const { photos, repo } = useServices();
  const may = usePermissions();
  const toast = useToast();
  const keptHere = useKeptHere();

  const externalImages = useMemo(() => (card ? collectFeedEntryPhotoUrls(card) : []), [card]);
  const saving = useCardSaveProgress(card?.id);
  const canSave = !!card && !!card.feed && may(card).edit && !card.deleted && externalImages.length > 0;

  const saveToDrive = async (
    onlyUrls?: readonly string[],
    opts?: { onBeforePatch?: (urlToPhotoId: ReadonlyMap<string, string>) => void },
  ): Promise<ReadonlyMap<string, string>> => {
    const empty = new Map<string, string>();
    const targets = onlyUrls?.length ? [...onlyUrls] : externalImages;
    if (!card || !canSave || !card.feed || !targets.length) return empty;
    if (inFlightSaves.has(card.id)) return empty;

    const myEpoch = saveEpoch;
    const expectedVaultId = card.vaultId;
    setCardSaveProgress(card.id, { done: 0, total: targets.length });
    const savedNodes: JSONNode[] = [];
    const savedBlobIds: string[] = [];
    const savedUrlToPhotoId = new Map<string, string>();
    const savedUrls = new Set<string>();
    let failed = 0;
    let fatalMsg: string | null = null;

    const forgetAll = async () => {
      if (!savedBlobIds.length) return;
      await Promise.all(savedBlobIds.map((pid) => photos.forget(pid).catch(() => undefined)));
    };

    try {
      for (let i = 0; i < targets.length; i++) {
        if (myEpoch !== saveEpoch) {
          await forgetAll();
          return empty;
        }
        const rawSrc = targets[i];
        const src = canonicalFeedImageUrl(rawSrc) ?? rawSrc;
        try {
          const blob = await fetchWebPicture(src);
          if (myEpoch !== saveEpoch) {
            await forgetAll();
            return empty;
          }
          const { node } = await photos.addBlock('photo', blob, expectedVaultId);
          const blobIds = collectPhotoNodeBlobIds(node);
          savedBlobIds.push(...blobIds);
          if (myEpoch !== saveEpoch) {
            await forgetAll();
            return empty;
          }
          savedNodes.push(node);
          const photoId = typeof node.attrs?.id === 'string' ? node.attrs.id : '';
          if (photoId) {
            savedUrlToPhotoId.set(rawSrc, photoId);
            savedUrlToPhotoId.set(src, photoId);
          }
          savedUrls.add(rawSrc);
          savedUrls.add(src);
        } catch (err) {
          if (err instanceof SyncOffline) {
            fatalMsg = 'You are offline — connect to the internet to download preview photos.';
            break;
          }
          if (err instanceof SyncAuthExpired) {
            fatalMsg = 'Your session expired — sign in again to save photos.';
            break;
          }
          if (err instanceof VaultClosed) {
            fatalMsg = err.message || 'Open the space first to save photos.';
            break;
          }
          failed++;
        }
        if (myEpoch === saveEpoch) {
          setCardSaveProgress(card.id, { done: i + 1, total: targets.length });
        }
      }

      if (myEpoch !== saveEpoch) {
        await forgetAll();
        return empty;
      }

      if (savedNodes.length > 0) {
        let abortReason: 'deleted' | 'moved' | null = null;
        const updated = await repo.patchWith(card.id, (latest) => {
          if (latest.type !== 'note' && latest.type !== 'todo') {
            abortReason = 'deleted';
            return null;
          }
          // Re-verify vault inside the write queue so E2EE sealing always matches the card's current space.
          if (latest.vaultId !== expectedVaultId) {
            abortReason = 'moved';
            return null;
          }
          const existingBlocks = (latest.content.content ?? []).filter(
            (b) => !(b.type === 'paragraph' && (!b.content || b.content.length === 0)),
          );
          const nextContent: JSONNode = {
            type: 'doc',
            content: [...savedNodes, ...(existingBlocks.length ? existingBlocks : [{ type: 'paragraph' }])],
          };
          if (!latest.feed) {
            if (myEpoch === saveEpoch) opts?.onBeforePatch?.(savedUrlToPhotoId);
            return { content: nextContent };
          }

          const latestImages = latest.feed.images ?? [];
          const feedImageSet = new Set(
            latestImages.map((u) => normalizePttImageUrl(u) ?? u).filter((u): u is string => typeof u === 'string' && u.length > 0),
          );
          const remainingImages = latestImages.filter((u) => {
            if (savedUrls.has(u)) return false;
            const norm = canonicalFeedImageUrl(u, feedImageSet);
            return !(norm && savedUrls.has(norm));
          });

          const archivedSet = new Set<string>(latest.feed.archivedImages ?? []);
          for (const u of savedUrls) {
            const norm = canonicalFeedImageUrl(u, feedImageSet) ?? u;
            if (norm.startsWith('https://') || norm.startsWith('http://')) archivedSet.add(norm);
          }
          const nextArchived = [...archivedSet].slice(-MAX_ARCHIVED_URLS);

          const { images: _drop, archivedImages: _dropArchived, ...feedRest } = latest.feed;
          const nextFeed = {
            ...feedRest,
            ...(remainingImages.length ? { images: remainingImages } : {}),
            ...(nextArchived.length ? { archivedImages: nextArchived } : {}),
          };
          // Notify callers (e.g. lightbox URL->photoId remapping) inside build after guards pass so liveQuery
          // sees the remapping immediately on putCards without firing on deleted/sealed/moved cards.
          if (myEpoch === saveEpoch) {
            opts?.onBeforePatch?.(savedUrlToPhotoId);
          }
          return { content: nextContent, feed: nextFeed };
        });

        if (!updated) {
          await forgetAll();
          if (myEpoch === saveEpoch) {
            toast(
              abortReason === 'moved'
                ? 'Entry moved to another space before photos could be saved.'
                : 'Entry was deleted or locked before photos could be saved.',
            );
          }
          return empty;
        }

        await photos.upload().catch(() => undefined);
        if (myEpoch === saveEpoch) {
          const these = savedNodes.length === 1 ? 'This photo stays' : 'These photos stay';
          if (!keptHere(these, expectedVaultId)) {
            toast(
              fatalMsg
                ? `Saved ${savedNodes.length} ${savedNodes.length === 1 ? 'photo' : 'photos'} before stopping: ${fatalMsg}`
                : failed > 0
                  ? `Saved ${savedNodes.length} ${savedNodes.length === 1 ? 'photo' : 'photos'} to Drive (${failed} expired/unavailable)`
                  : `Saved ${savedNodes.length} ${savedNodes.length === 1 ? 'photo' : 'photos'} to Drive`,
            );
          }
        }
        return savedUrlToPhotoId;
      }

      if (myEpoch === saveEpoch) {
        toast(fatalMsg ?? 'Could not download preview photos (links may have expired)');
      }
      return empty;
    } catch (err) {
      await forgetAll();
      if (myEpoch === saveEpoch) {
        toast(err instanceof Error ? err.message : 'Could not save preview photos.');
      }
      return empty;
    } finally {
      if (myEpoch === saveEpoch) {
        setCardSaveProgress(card.id, null);
      }
    }
  };

  return {
    canSave,
    saving,
    photoCount: externalImages.length,
    saveToDrive,
  };
}
