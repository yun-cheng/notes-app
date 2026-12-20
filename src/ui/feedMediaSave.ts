import { useMemo, useSyncExternalStore } from 'react';
import { canonicalFeedImageUrl, collectFeedEntryPhotoUrls } from '../domain/feedDisplay';
import { normalizePttImageUrl } from '../domain/pttParser';
import type { JSONNode, NoteCard, TodoCard } from '../domain/types';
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

function notifySaveListeners() {
  for (const fn of saveListeners) fn();
}

function setCardSaveProgress(cardId: string, progress: SaveProgress | null) {
  if (progress) inFlightSaves.set(cardId, progress);
  else inFlightSaves.delete(cardId);
  notifySaveListeners();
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

    setCardSaveProgress(card.id, { done: 0, total: targets.length });
    const savedNodes: JSONNode[] = [];
    const savedPhotoIds: string[] = [];
    const savedUrlToPhotoId = new Map<string, string>();
    const savedUrls = new Set<string>();
    let failed = 0;
    let fatalMsg: string | null = null;

    try {
      for (let i = 0; i < targets.length; i++) {
        const rawSrc = targets[i];
        const src = canonicalFeedImageUrl(rawSrc) ?? rawSrc;
        try {
          const blob = await fetchWebPicture(src);
          const { node } = await photos.addBlock('photo', blob, card.vaultId);
          savedNodes.push(node);
          const photoId = typeof node.attrs?.id === 'string' ? node.attrs.id : '';
          if (photoId) {
            savedPhotoIds.push(photoId);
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
          failed++;
        }
        setCardSaveProgress(card.id, { done: i + 1, total: targets.length });
      }

      if (savedNodes.length > 0) {
        opts?.onBeforePatch?.(savedUrlToPhotoId);
        const updated = await repo.patchWith(card.id, (latest) => {
          if (latest.type !== 'note' && latest.type !== 'todo') return null;
          const existingBlocks = (latest.content.content ?? []).filter(
            (b) => !(b.type === 'paragraph' && (!b.content || b.content.length === 0)),
          );
          const nextContent: JSONNode = {
            type: 'doc',
            content: [...savedNodes, ...(existingBlocks.length ? existingBlocks : [{ type: 'paragraph' }])],
          };
          if (!latest.feed) return { content: nextContent };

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
          return { content: nextContent, feed: nextFeed };
        });

        if (!updated) {
          await Promise.all(savedPhotoIds.map((pid) => photos.forget(pid).catch(() => undefined)));
          toast('Entry was deleted before photos could be saved.');
          return empty;
        }

        await photos.upload().catch(() => undefined);
        const these = savedNodes.length === 1 ? 'This photo stays' : 'These photos stay';
        if (!keptHere(these, card.vaultId)) {
          toast(
            fatalMsg
              ? `Saved ${savedNodes.length} ${savedNodes.length === 1 ? 'photo' : 'photos'} before stopping: ${fatalMsg}`
              : failed > 0
                ? `Saved ${savedNodes.length} ${savedNodes.length === 1 ? 'photo' : 'photos'} to Drive (${failed} expired/unavailable)`
                : `Saved ${savedNodes.length} ${savedNodes.length === 1 ? 'photo' : 'photos'} to Drive`,
          );
        }
        return savedUrlToPhotoId;
      }

      toast(fatalMsg ?? 'Could not download preview photos (links may have expired)');
      return empty;
    } catch (err) {
      await Promise.all(savedPhotoIds.map((pid) => photos.forget(pid).catch(() => undefined)));
      toast(err instanceof Error ? err.message : 'Could not save preview photos.');
      return empty;
    } finally {
      setCardSaveProgress(card.id, null);
    }
  };

  return {
    canSave,
    saving,
    photoCount: externalImages.length,
    saveToDrive,
  };
}
