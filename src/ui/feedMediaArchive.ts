import type { JSONNode, NoteCard, TodoCard } from '../domain/types';
import { VaultClosed, type PhotoService } from '../photos/service';
import type { CardRepository } from '../storage/repository';
import { SyncAuthExpired, SyncOffline } from '../sync/engine';
import { fetchWebPicture } from '../sync/http';

const SAFE_HTTPS_URL = /^https:\/\//i;

/** Per-repository, per-card in-flight archival tracking so concurrent calls coalesce safely without colliding across accounts or vault moves. */
const inFlightByRepo = new WeakMap<
  object,
  Map<string, { targetVaultId: string; task: Promise<ArchiveFeedImagesResult> }>
>();

export interface ArchiveFeedImagesResult {
  saved: number;
  failed: number;
  fatalMsg: string | null;
  deleted: boolean;
  vaultChanged: boolean;
}

/** Collects every stored attachment ID created by `photos.addBlock('photo', ...)` (display + optional original/motion). */
function collectNodeAttachmentIds(node: JSONNode): string[] {
  const ids: string[] = [];
  const attrs = node.attrs as
    | { id?: unknown; original?: { id?: unknown } | null; motion?: { id?: unknown } | null }
    | undefined;
  if (typeof attrs?.id === 'string' && attrs.id) ids.push(attrs.id);
  if (typeof attrs?.original?.id === 'string' && attrs.original.id) ids.push(attrs.original.id);
  if (typeof attrs?.motion?.id === 'string' && attrs.motion.id) ids.push(attrs.motion.id);
  return ids;
}

/** Returns deduplicated safe `https://` external preview image URLs on a feed card (optionally skipping known-broken URLs). */
export function safeFeedImageUrls(card: Pick<NoteCard | TodoCard, 'feed'>, skip?: ReadonlySet<string>): string[] {
  const raw = card.feed?.images;
  if (!raw?.length) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const src of raw) {
    if (typeof src !== 'string' || !SAFE_HTTPS_URL.test(src)) continue;
    if (skip?.has(src) || seen.has(src)) continue;
    seen.add(src);
    out.push(src);
  }
  return out;
}

/**
 * Downloads external CDN preview images from a feed card (`card.feed.images`), saves them as native Drive/local
 * `photo` blocks at the top of the card, removes archived URLs from `card.feed.images`, and triggers upload.
 *
 * - Deduplicates concurrent runs for the same `card.id`.
 * - Verifies `latest.vaultId === targetVaultId` inside the repository queue so E2EE sealing always matches the card's vault.
 * - Uses `repo.rewrite` when `opts.auto` is true so background auto-archive on Pin/Promote never hijacks `Ctrl+Z` Undo.
 * - Cleans up every created attachment blob (`id`, `original.id`, `motion.id`) if the card was deleted, moved, or errored.
 */
export function archiveFeedImagesToDrive(
  card: Pick<NoteCard | TodoCard, 'id' | 'vaultId' | 'feed'>,
  services: {
    photos: Pick<PhotoService, 'addBlock' | 'forget' | 'upload'>;
    repo: Pick<CardRepository, 'patchWith' | 'rewrite'>;
  },
  opts: {
    targetVaultId?: string;
    skipUrls?: ReadonlySet<string>;
    auto?: boolean;
    onProgress?: (done: number, total: number) => void;
  } = {},
): Promise<ArchiveFeedImagesResult> {
  const targetVaultId = opts.targetVaultId ?? card.vaultId;
  let repoMap = inFlightByRepo.get(services.repo);
  if (!repoMap) {
    repoMap = new Map();
    inFlightByRepo.set(services.repo, repoMap);
  }
  const existing = repoMap.get(card.id);
  if (existing && existing.targetVaultId === targetVaultId) return existing.task;

  const start = () => runArchiveFeedImages(card, services, opts);
  const task = (existing ? existing.task.catch(() => undefined).then(start) : start()).finally(() => {
    if (repoMap.get(card.id)?.task === task) repoMap.delete(card.id);
  });
  repoMap.set(card.id, { targetVaultId, task });
  return task;
}

async function runArchiveFeedImages(
  card: Pick<NoteCard | TodoCard, 'id' | 'vaultId' | 'feed'>,
  services: {
    photos: Pick<PhotoService, 'addBlock' | 'forget' | 'upload'>;
    repo: Pick<CardRepository, 'patchWith' | 'rewrite'>;
  },
  opts: {
    targetVaultId?: string;
    skipUrls?: ReadonlySet<string>;
    auto?: boolean;
    onProgress?: (done: number, total: number) => void;
  },
): Promise<ArchiveFeedImagesResult> {
  const urls = safeFeedImageUrls(card, opts.skipUrls);
  if (!urls.length || !card.feed) {
    return { saved: 0, failed: 0, fatalMsg: null, deleted: false, vaultChanged: false };
  }

  const vaultId = opts.targetVaultId ?? card.vaultId;
  const downloaded: { url: string; node: JSONNode; photoIds: string[] }[] = [];
  let failed = 0;
  let fatalMsg: string | null = null;

  const forgetIds = async (ids: readonly string[]) => {
    if (!ids.length) return;
    await Promise.all(ids.map((pid) => services.photos.forget(pid).catch(() => undefined)));
  };

  try {
    for (let i = 0; i < urls.length; i++) {
      const src = urls[i];
      try {
        const blob = await fetchWebPicture(src);
        const { node } = await services.photos.addBlock('photo', blob, vaultId);
        downloaded.push({ url: src, node, photoIds: collectNodeAttachmentIds(node) });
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
          fatalMsg = err.message || 'Open the space first to archive photos.';
          break;
        }
        failed++;
      }
      opts.onProgress?.(i + 1, urls.length);
    }

    if (!downloaded.length) {
      return { saved: 0, failed, fatalMsg, deleted: false, vaultChanged: false };
    }

    const state: { outcome: 'patched' | 'deleted' | 'vaultChanged' | 'alreadyArchived'; appliedCount: number } = {
      outcome: 'deleted',
      appliedCount: 0,
    };
    const unusedIds: string[] = [];

    const buildPatch = (latest: Parameters<Parameters<CardRepository['patchWith']>[1]>[0]) => {
      if (latest.deleted || (latest.type !== 'note' && latest.type !== 'todo')) {
        state.outcome = 'deleted';
        return null;
      }
      if (latest.vaultId !== vaultId) {
        state.outcome = 'vaultChanged';
        return null;
      }
      const latestImageSet = new Set(latest.feed?.images ?? []);
      const keptDownloads: typeof downloaded = [];
      for (const item of downloaded) {
        if (latestImageSet.has(item.url)) keptDownloads.push(item);
        else unusedIds.push(...item.photoIds);
      }
      if (!keptDownloads.length) {
        state.outcome = 'alreadyArchived';
        return null;
      }
      const existingBlocks = (latest.content.content ?? []).filter(
        (b) => !(b.type === 'paragraph' && (!b.content || b.content.length === 0)),
      );
      const nextContent: JSONNode = {
        type: 'doc',
        content: [...keptDownloads.map((d) => d.node), ...(existingBlocks.length ? existingBlocks : [{ type: 'paragraph' }])],
      };
      const appliedUrls = new Set(keptDownloads.map((d) => d.url));
      const remainingImages = (latest.feed?.images ?? []).filter((u) => !appliedUrls.has(u));
      state.outcome = 'patched';
      state.appliedCount = keptDownloads.length;
      if (!latest.feed) return { content: nextContent };
      const { images: _drop, ...feedRest } = latest.feed;
      const nextFeed = remainingImages.length ? { ...feedRest, images: remainingImages } : feedRest;
      return { content: nextContent, feed: nextFeed };
    };

    const result = opts.auto
      ? await services.repo.rewrite(card.id, buildPatch)
      : await services.repo.patchWith(card.id, buildPatch);

    if (state.outcome !== 'patched' || !result) {
      await forgetIds(downloaded.flatMap((d) => d.photoIds));
      return {
        saved: 0,
        failed,
        fatalMsg,
        deleted: state.outcome === 'deleted',
        vaultChanged: state.outcome === 'vaultChanged',
      };
    }

    if (unusedIds.length) {
      await forgetIds(unusedIds);
    }

    await services.photos.upload().catch(() => undefined);
    return { saved: state.appliedCount, failed, fatalMsg, deleted: false, vaultChanged: false };
  } catch (err) {
    await forgetIds(downloaded.flatMap((d) => d.photoIds));
    throw err;
  }
}

/** Runs an async archival worker over a batch of items with bounded concurrency (default 2). */
export async function runBounded<T>(items: readonly T[], worker: (item: T) => Promise<void>, concurrency = 2): Promise<void> {
  if (!items.length) return;
  let cursor = 0;
  const limit = Math.max(1, Math.min(concurrency, items.length));
  await Promise.all(
    Array.from({ length: limit }, async () => {
      while (cursor < items.length) {
        const next = items[cursor++];
        await worker(next).catch(() => undefined);
      }
    }),
  );
}
