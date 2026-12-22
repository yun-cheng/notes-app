import { VaultSealed } from '../crypto/keyring';
import type { CardIndex } from '../domain/cardIndex';
import { notionAttachmentId, notionBlocksToDoc, notionCardId, type PulledNotionPage } from '../domain/notionBlocks';
import { isGroupName } from '../domain/tagGroups';
import { tagNamedIn, type SharedInto } from '../domain/tagScope';
import type { CardAuthor, JSONNode, Vault } from '../domain/types';
import { inferMimeType } from '../domain/whatsappImport';
import { VaultClosed, type PhotoService } from '../photos/service';
import type { CardRepository } from '../storage/repository';
import {
  deleteIntegrationSyncedLink,
  fetchIntegrationSyncedLinks,
  fetchNotionMedia,
  pullNotionTarget,
  upsertIntegrationSyncedLink,
  type SyncedIntegrationLink,
} from '../sync/http';
import { authorForVault } from '../ui/spaceMembers';

export const NOTION_LINKS_KEY = 'notion:links';
export const NOTION_AUTOSYNC_KEY = 'notes:notion:autosync';
const MAX_PULL_BATCHES = 15;

export interface LinkedNotionSource {
  id: string;
  type: 'page' | 'database';
  title: string;
  vaultId: string;
  lastSyncedAt: number;
  updatedAt?: number;
  /** Continuation cursor saved when a large database exceeds `MAX_PULL_BATCHES` so the next sync advances forward. */
  nextCursor?: string;
  /** High-water `editedAt` accumulated across truncated cursor batches until the final batch completes. */
  pendingLastSyncedAt?: number;
}

export interface NotionSyncDeps {
  index: CardIndex;
  repo: CardRepository;
  photos: PhotoService;
  sync: () => void;
  accountId: string;
  author: CardAuthor | undefined;
  sharedInto: SharedInto;
  /** Optional cancellation guard checked after every async step (e.g. account switch / unmount). */
  isCancelled?: () => boolean;
  /** Optional live vault-open check so auto-lock mid-pull prevents writing into a locked space. */
  isVaultOpen?: (vaultId: string) => boolean;
}

export interface NotionSyncOutcome {
  vault: Vault;
  addedCount: number;
  updatedCount: number;
  failedCount: number;
  truncated: boolean;
  actionId: string;
  nextLink: LinkedNotionSource;
}

export function isNotionAutoSyncEnabled(): boolean {
  try {
    return localStorage.getItem(NOTION_AUTOSYNC_KEY) !== 'off';
  } catch {
    return true;
  }
}

export function setNotionAutoSyncEnabled(enabled: boolean): void {
  try {
    localStorage.setItem(NOTION_AUTOSYNC_KEY, enabled ? 'on' : 'off');
  } catch {
    // Ignore storage restriction.
  }
}

/**
 * Pure reconciliation between local `notion:links` and the server's synced Notion links:
 * - Adopts linked Notion pages/databases created on another device.
 * - Advances `lastSyncedAt` monotonically (`Math.max`) so neither device re-pulls already-synced edits.
 * - Removes links whose remote unlink tombstone (`deleted: true`) is newer than local `updatedAt`.
 * - Lists local-only links missing on the server so pre-existing links are seeded automatically.
 */
export function reconcileNotionLinks(
  local: readonly LinkedNotionSource[],
  remote: readonly SyncedIntegrationLink[],
): { next: LinkedNotionSource[]; changed: boolean; pushToServer: LinkedNotionSource[] } {
  const byId = new Map<string, LinkedNotionSource>();
  for (const l of local) byId.set(l.id, { ...l });
  const liveRemoteIds = new Set(remote.filter((r) => !r.deleted).map((r) => r.sourceId));
  let changed = false;

  for (const r of remote) {
    const cur = byId.get(r.sourceId);
    if (r.deleted) {
      if (cur && r.updatedAt > (cur.updatedAt ?? cur.lastSyncedAt ?? 0)) {
        byId.delete(r.sourceId);
        changed = true;
      }
      continue;
    }

    const rType: 'page' | 'database' = r.sourceType === 'database' ? 'database' : 'page';
    if (!cur) {
      byId.set(r.sourceId, {
        id: r.sourceId,
        type: rType,
        title: r.title,
        vaultId: r.vaultId,
        lastSyncedAt: r.lastSyncedAt,
        updatedAt: r.updatedAt,
      });
      changed = true;
    } else {
      const mergedLast = Math.max(cur.lastSyncedAt, r.lastSyncedAt);
      const mergedUpdated = Math.max(cur.updatedAt ?? 0, r.updatedAt);
      const nextTitle = r.updatedAt >= (cur.updatedAt ?? 0) && r.title ? r.title : cur.title;
      const nextVault = r.updatedAt >= (cur.updatedAt ?? 0) && r.vaultId ? r.vaultId : cur.vaultId;
      if (mergedLast !== cur.lastSyncedAt || nextTitle !== cur.title || nextVault !== cur.vaultId || mergedUpdated !== (cur.updatedAt ?? 0)) {
        const dropCursor = mergedLast !== cur.lastSyncedAt || nextVault !== cur.vaultId;
        const updated: LinkedNotionSource = { ...cur, type: rType, title: nextTitle, vaultId: nextVault, lastSyncedAt: mergedLast, updatedAt: mergedUpdated };
        if (dropCursor) {
          delete updated.nextCursor;
          delete updated.pendingLastSyncedAt;
        }
        byId.set(r.sourceId, updated);
        changed = true;
      }
    }
  }

  const next = [...byId.values()].sort((a, b) => (b.updatedAt ?? b.lastSyncedAt) - (a.updatedAt ?? a.lastSyncedAt));
  const pushToServer = next.filter((l) => !liveRemoteIds.has(l.id));
  return { next, changed, pushToServer };
}

/** Loads local `notion:links`, reconciles with the server registry, persists locally, and seeds missing entries. */
export async function loadSyncedNotionLinks(
  repo: CardRepository,
  opts?: { accountId?: string; isCancelled?: () => boolean },
): Promise<LinkedNotionSource[]> {
  const kept = await repo.getMeta(NOTION_LINKS_KEY);
  const local = Array.isArray(kept) ? (kept as LinkedNotionSource[]) : [];
  if (opts?.isCancelled?.()) return local;
  const remote = await fetchIntegrationSyncedLinks('notion', opts?.accountId);
  if (!remote || opts?.isCancelled?.()) return local;

  const { next, changed, pushToServer } = reconcileNotionLinks(local, remote);
  if (changed) await repo.setMeta(NOTION_LINKS_KEY, next);
  for (const link of pushToServer) {
    if (opts?.isCancelled?.()) break;
    void upsertIntegrationSyncedLink(
      'notion',
      link.id,
      {
        sourceType: link.type,
        title: link.title,
        vaultId: link.vaultId,
        lastSyncedAt: link.lastSyncedAt,
      },
      opts?.accountId,
    );
  }
  return next;
}

/** Persists a linked Notion source locally and mirrors it to the server for all other devices. */
export async function saveSyncedNotionLink(
  repo: CardRepository,
  nextLink: LinkedNotionSource,
  opts?: { accountId?: string; onlyIfPresent?: boolean; isCancelled?: () => boolean },
): Promise<LinkedNotionSource[]> {
  const kept = await repo.getMeta(NOTION_LINKS_KEY);
  const prev = Array.isArray(kept) ? (kept as LinkedNotionSource[]) : [];
  if (opts?.isCancelled?.()) return prev;
  if (opts?.onlyIfPresent && !prev.some((l) => l.id === nextLink.id)) return prev;
  const stamped: LinkedNotionSource = { ...nextLink, updatedAt: Date.now() };
  const next = [stamped, ...prev.filter((l) => l.id !== stamped.id)];
  await repo.setMeta(NOTION_LINKS_KEY, next);
  void upsertIntegrationSyncedLink(
    'notion',
    stamped.id,
    {
      sourceType: stamped.type,
      title: stamped.title,
      vaultId: stamped.vaultId,
      lastSyncedAt: stamped.lastSyncedAt,
    },
    opts?.accountId,
  );
  return next;
}

/** Removes a linked Notion source locally and writes a server tombstone so other devices unlink it too. */
export async function removeSyncedNotionLink(
  repo: CardRepository,
  sourceId: string,
  opts?: { accountId?: string },
): Promise<LinkedNotionSource[]> {
  const kept = await repo.getMeta(NOTION_LINKS_KEY);
  const prev = Array.isArray(kept) ? (kept as LinkedNotionSource[]) : [];
  const next = prev.filter((l) => l.id !== sourceId);
  await repo.setMeta(NOTION_LINKS_KEY, next);
  void deleteIntegrationSyncedLink('notion', sourceId, opts?.accountId);
  return next;
}

/**
 * Pulls a Notion page or database (paginating cursors), converts blocks & attachments using deterministic IDs,
 * updates/creates cards in `targetVault` (creating a new space only if `targetVault` is undefined and pages exist),
 * and mirrors the updated sync watermark to the server.
 */
export async function syncNotionSource(
  deps: NotionSyncDeps,
  item: { id: string; type: 'page' | 'database'; title: string },
  targetVault: Vault | undefined,
  existingLink?: LinkedNotionSource,
  opts?: { auto?: boolean },
): Promise<NotionSyncOutcome | null> {
  // If the target space was deleted, start a full re-pull rather than passing stale `lastSyncedAt`/`nextCursor`.
  const since = targetVault ? existingLink?.lastSyncedAt : undefined;
  let cursor: string | undefined = targetVault ? existingLink?.nextCursor : undefined;
  const pulledPages: PulledNotionPage[] = [];
  let truncated = false;
  for (let batch = 0; batch < MAX_PULL_BATCHES; batch++) {
    if (deps.isCancelled?.() || (targetVault && deps.isVaultOpen && !deps.isVaultOpen(targetVault.id))) return null;
    const res = await pullNotionTarget(item.id, item.type, since, cursor, deps.accountId);
    pulledPages.push(...res.pages);
    if (!res.hasMore || !res.nextCursor) {
      cursor = undefined;
      break;
    }
    cursor = res.nextCursor;
    if (batch === MAX_PULL_BATCHES - 1) truncated = true;
  }

  if (deps.isCancelled?.() || (targetVault && deps.isVaultOpen && !deps.isVaultOpen(targetVault.id))) return null;
  if (!pulledPages.length) {
    // If a truncated multi-batch database ends on an empty final cursor page, clear `nextCursor` and commit the accumulated watermark.
    if (targetVault && existingLink?.nextCursor && !truncated) {
      const committed = Math.max(existingLink.lastSyncedAt, existingLink.pendingLastSyncedAt ?? 0) || Date.now();
      const cleared: LinkedNotionSource = {
        id: item.id,
        type: item.type,
        title: item.title,
        vaultId: targetVault.id,
        lastSyncedAt: committed,
        updatedAt: Date.now(),
      };
      await saveSyncedNotionLink(deps.repo, cleared, {
        accountId: deps.accountId,
        onlyIfPresent: !!opts?.auto,
        isCancelled: deps.isCancelled,
      });
    }
    return null;
  }

  const createdLocally = !targetVault;
  const vault = targetVault ?? (await deps.repo.createVaultLocal(deps.accountId, { name: item.title.slice(0, 60) || 'Notion' }));
  // A freshly created local vault is unencrypted and may not be in React's `vaults` state yet on this microtask.
  const isVaultReady = () => createdLocally || !deps.isVaultOpen || deps.isVaultOpen(vault.id);
  if (deps.isCancelled?.() || !isVaultReady()) return null;
  const vaultAuthor = authorForVault(deps.author, vault);
  const actionId = deps.repo.action(opts?.auto ? { auto: true } : undefined);
  const createdTags = new Map<string, string>();
  const seen = new Set<string>();
  const skipVision = !!vault.chat?.autoDeleteSeconds;
  let addedCount = 0;
  let updatedCount = 0;
  let failedCount = 0;
  let vaultLockedMidSync = false;
  let maxEdited = Math.max(since ?? 0, targetVault ? (existingLink?.pendingLastSyncedAt ?? 0) : 0);

  for (const page of pulledPages) {
    if (deps.isCancelled?.() || !isVaultReady()) {
      vaultLockedMidSync = true;
      failedCount++;
      break;
    }
    try {
      const cardId = await notionCardId(vault.id, page.id);
      if (seen.has(cardId) || deps.index.lockedCards.has(cardId)) continue;
      const existingCard = deps.index.byId.get(cardId);
      // Never resurrect a card the user trashed in Notes, and never overwrite a converted Todo with a Note (`seq: 0`).
      if (existingCard && (existingCard.deleted || existingCard.type !== 'note')) continue;

      const { content, media } = notionBlocksToDoc(page.blocks);
      const existingMediaById = new Map<string, JSONNode>();
      if (existingCard) {
        for (const node of existingCard.content.content ?? []) {
          if ((node.type === 'photo' || node.type === 'file') && typeof node.attrs?.id === 'string') {
            existingMediaById.set(node.attrs.id, node);
          }
        }
      }

      const mediaNodes: JSONNode[] = [];
      let firstMedia: 'photo' | 'video' | 'audio' | 'file' | undefined;
      let mediaFailed = false;
      for (let mIdx = 0; mIdx < media.length; mIdx++) {
        if (deps.isCancelled?.() || !isVaultReady()) {
          vaultLockedMidSync = true;
          mediaFailed = true;
          break;
        }
        const m = media[mIdx];
        const attId = await notionAttachmentId(vault.id, page.id, mIdx, m.name);
        // Reuse already-imported deterministic attachment nodes on card updates instead of re-downloading & re-uploading.
        const keptNode = existingMediaById.get(attId);
        if (keptNode) {
          mediaNodes.push(keptNode);
          firstMedia ??= m.kind;
          continue;
        }
        const mediaRes = await fetchNotionMedia(m.url, deps.accountId);
        if (!('blob' in mediaRes)) {
          // Only transient network/5xx errors stall `lastSyncedAt`; permanent 400/403/404/410 external-host rejections skip cleanly.
          if (!mediaRes.permanent) mediaFailed = true;
          continue;
        }
        const { blob } = mediaRes;
        if (deps.isCancelled?.() || !isVaultReady()) {
          vaultLockedMidSync = true;
          mediaFailed = true;
          break;
        }
        try {
          const mime = blob.type || inferMimeType(m.name);
          const file = new File([blob], m.name, mime ? { type: mime } : undefined);
          if (m.kind === 'photo' || m.kind === 'video') {
            const added = await deps.photos.addBlock(m.kind, file, vault.id, { id: attId, skipVision });
            mediaNodes.push(added.node);
            firstMedia ??= m.kind;
          } else {
            const attrs = await deps.photos.addFile(file, vault.id, null, attId);
            mediaNodes.push({ type: 'file', attrs });
            firstMedia ??= m.kind;
          }
        } catch (err) {
          if (err instanceof VaultClosed || err instanceof VaultSealed) {
            vaultLockedMidSync = true;
            mediaFailed = true;
            throw err;
          }
          // Skip a single corrupt or unsupported attachment without aborting the entire page's text & other media.
          console.warn('Notion attachment skipped:', err);
        }
      }
      if (deps.isCancelled?.() || vaultLockedMidSync || !isVaultReady()) {
        vaultLockedMidSync = true;
        failedCount++;
        break;
      }
      const doc: JSONNode = mediaNodes.length ? { type: 'doc', content: [...mediaNodes, ...(content.content ?? [])] } : content;

      const tagIds: string[] = [];
      for (const rawTag of page.tags) {
        const tName = rawTag.trim();
        if (!tName || isGroupName(tName, deps.index.tagGroups.groups)) continue;
        const key = `${vault.id}:${tName.toLowerCase()}`;
        let tagId = createdTags.get(key);
        if (!tagId) {
          const found = tagNamedIn(deps.index.tags, tName, vault.id, deps.sharedInto);
          if (found) tagId = found.id;
          else {
            deps.repo.action(opts?.auto ? { auto: true } : { more: actionId });
            tagId = (await deps.repo.createTag({ title: tName, vaultId: vault.id })).id;
          }
          createdTags.set(key, tagId);
        }
        if (!tagIds.includes(tagId)) tagIds.push(tagId);
      }

      deps.repo.action(opts?.auto ? { auto: true } : { more: actionId });
      if (existingCard) {
        await deps.repo.update(cardId, {
          title: page.title,
          content: doc,
          tags: tagIds,
          media: firstMedia ?? null,
        });
        updatedCount++;
      } else {
        await deps.repo.createNote({
          id: cardId,
          title: page.title,
          content: doc,
          tags: tagIds,
          vaultId: vault.id,
          createdAt: page.createdAt,
          ...(vaultAuthor ? { author: vaultAuthor } : {}),
          ...(page.editedAt > page.createdAt ? { editedAt: page.editedAt } : {}),
          ...(firstMedia ? { media: firstMedia } : {}),
        });
        addedCount++;
      }
      seen.add(cardId);
      if (mediaFailed) failedCount++;
      else maxEdited = Math.max(maxEdited, page.editedAt);
    } catch (err) {
      if (err instanceof VaultClosed || err instanceof VaultSealed) {
        vaultLockedMidSync = true;
        failedCount++;
        break;
      }
      console.warn('Notion page sync skipped:', err);
      failedCount++;
    }
  }

  // Only advance `lastSyncedAt` or `nextCursor` when the batch succeeded cleanly without lock/cancellation/failures.
  const priorCursor = targetVault ? existingLink?.nextCursor : undefined;
  const priorPending = targetVault ? existingLink?.pendingLastSyncedAt : undefined;
  let nextLink: LinkedNotionSource;
  if (failedCount > 0) {
    nextLink = {
      id: item.id,
      type: item.type,
      title: item.title,
      vaultId: vault.id,
      lastSyncedAt: since ?? 0,
      updatedAt: Date.now(),
      ...(priorCursor ? { nextCursor: priorCursor } : {}),
      ...(priorPending ? { pendingLastSyncedAt: priorPending } : {}),
    };
  } else if (truncated && cursor) {
    nextLink = {
      id: item.id,
      type: item.type,
      title: item.title,
      vaultId: vault.id,
      lastSyncedAt: since ?? 0,
      updatedAt: Date.now(),
      nextCursor: cursor,
      ...(maxEdited > 0 ? { pendingLastSyncedAt: maxEdited } : {}),
    };
  } else {
    nextLink = {
      id: item.id,
      type: item.type,
      title: item.title,
      vaultId: vault.id,
      lastSyncedAt: maxEdited || Date.now(),
      updatedAt: Date.now(),
    };
  }

  if (!deps.isCancelled?.() && !vaultLockedMidSync) {
    await saveSyncedNotionLink(deps.repo, nextLink, {
      accountId: deps.accountId,
      onlyIfPresent: !!opts?.auto && !!existingLink,
      isCancelled: deps.isCancelled,
    });
  }
  if (addedCount > 0 || updatedCount > 0) {
    void deps.photos.upload();
    deps.sync();
  }

  return { vault, addedCount, updatedCount, failedCount, truncated, actionId, nextLink };
}
