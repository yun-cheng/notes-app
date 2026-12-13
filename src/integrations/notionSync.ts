import type { CardIndex } from '../domain/cardIndex';
import { notionAttachmentId, notionBlocksToDoc, notionCardId, type PulledNotionPage } from '../domain/notionBlocks';
import { isGroupName } from '../domain/tagGroups';
import { tagNamedIn, type SharedInto } from '../domain/tagScope';
import type { CardAuthor, JSONNode, Vault } from '../domain/types';
import { inferMimeType } from '../domain/whatsappImport';
import type { PhotoService } from '../photos/service';
import type { CardRepository } from '../storage/repository';
import {
  deleteIntegrationSyncedLink,
  fetchIntegrationSyncedLinks,
  fetchNotionMediaBlob,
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
}

export interface NotionSyncDeps {
  index: CardIndex;
  repo: CardRepository;
  photos: PhotoService;
  sync: () => void;
  accountId: string;
  author: CardAuthor | undefined;
  sharedInto: SharedInto;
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
  const remoteIds = new Set(remote.map((r) => r.sourceId));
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
        byId.set(r.sourceId, { ...cur, type: rType, title: nextTitle, vaultId: nextVault, lastSyncedAt: mergedLast, updatedAt: mergedUpdated });
        changed = true;
      }
    }
  }

  const next = [...byId.values()].sort((a, b) => (b.updatedAt ?? b.lastSyncedAt) - (a.updatedAt ?? a.lastSyncedAt));
  const pushToServer = next.filter((l) => !remoteIds.has(l.id));
  return { next, changed, pushToServer };
}

/** Loads local `notion:links`, reconciles with the server registry, persists locally, and seeds missing entries. */
export async function loadSyncedNotionLinks(repo: CardRepository): Promise<LinkedNotionSource[]> {
  const kept = await repo.getMeta(NOTION_LINKS_KEY);
  const local = Array.isArray(kept) ? (kept as LinkedNotionSource[]) : [];
  const remote = await fetchIntegrationSyncedLinks('notion');
  if (!remote) return local;

  const { next, changed, pushToServer } = reconcileNotionLinks(local, remote);
  if (changed) await repo.setMeta(NOTION_LINKS_KEY, next);
  for (const link of pushToServer) {
    void upsertIntegrationSyncedLink('notion', link.id, {
      sourceType: link.type,
      title: link.title,
      vaultId: link.vaultId,
      lastSyncedAt: link.lastSyncedAt,
    });
  }
  return next;
}

/** Persists a linked Notion source locally and mirrors it to the server for all other devices. */
export async function saveSyncedNotionLink(repo: CardRepository, nextLink: LinkedNotionSource): Promise<LinkedNotionSource[]> {
  const kept = await repo.getMeta(NOTION_LINKS_KEY);
  const prev = Array.isArray(kept) ? (kept as LinkedNotionSource[]) : [];
  const stamped: LinkedNotionSource = { ...nextLink, updatedAt: Date.now() };
  const next = [stamped, ...prev.filter((l) => l.id !== stamped.id)];
  await repo.setMeta(NOTION_LINKS_KEY, next);
  void upsertIntegrationSyncedLink('notion', stamped.id, {
    sourceType: stamped.type,
    title: stamped.title,
    vaultId: stamped.vaultId,
    lastSyncedAt: stamped.lastSyncedAt,
  });
  return next;
}

/** Removes a linked Notion source locally and writes a server tombstone so other devices unlink it too. */
export async function removeSyncedNotionLink(repo: CardRepository, sourceId: string): Promise<LinkedNotionSource[]> {
  const kept = await repo.getMeta(NOTION_LINKS_KEY);
  const prev = Array.isArray(kept) ? (kept as LinkedNotionSource[]) : [];
  const next = prev.filter((l) => l.id !== sourceId);
  await repo.setMeta(NOTION_LINKS_KEY, next);
  void deleteIntegrationSyncedLink('notion', sourceId);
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
  const pulledPages: PulledNotionPage[] = [];
  let cursor: string | undefined;
  let truncated = false;
  for (let batch = 0; batch < MAX_PULL_BATCHES; batch++) {
    const res = await pullNotionTarget(item.id, item.type, existingLink?.lastSyncedAt, cursor);
    pulledPages.push(...res.pages);
    if (!res.hasMore || !res.nextCursor) break;
    cursor = res.nextCursor;
    if (batch === MAX_PULL_BATCHES - 1) truncated = true;
  }

  if (!pulledPages.length) return null;

  const vault = targetVault ?? (await deps.repo.createVaultLocal(deps.accountId, { name: item.title.slice(0, 60) || 'Notion' }));
  const vaultAuthor = authorForVault(deps.author, vault);
  const actionId = deps.repo.action(opts?.auto ? { auto: true } : undefined);
  const createdTags = new Map<string, string>();
  let addedCount = 0;
  let updatedCount = 0;
  let failedCount = 0;
  let maxEdited = existingLink?.lastSyncedAt ?? 0;

  for (const page of pulledPages) {
    try {
      maxEdited = Math.max(maxEdited, page.editedAt);
      const cardId = await notionCardId(vault.id, page.id);
      const { content, media } = notionBlocksToDoc(page.blocks);

      const mediaNodes: JSONNode[] = [];
      let firstMedia: 'photo' | 'video' | 'audio' | 'file' | undefined;
      for (let mIdx = 0; mIdx < media.length; mIdx++) {
        const m = media[mIdx];
        const blob = await fetchNotionMediaBlob(m.url);
        if (!blob) continue;
        try {
          const mime = blob.type || inferMimeType(m.name);
          const file = new File([blob], m.name, mime ? { type: mime } : undefined);
          const attId = await notionAttachmentId(vault.id, page.id, mIdx, m.name);
          if (m.kind === 'photo' || m.kind === 'video') {
            const added = await deps.photos.addBlock(m.kind, file, vault.id, { id: attId });
            mediaNodes.push(added.node);
            firstMedia ??= m.kind;
          } else {
            const attrs = await deps.photos.addFile(file, vault.id, null, attId);
            mediaNodes.push({ type: 'file', attrs });
            firstMedia ??= m.kind;
          }
        } catch {
          // Skip unreadable attachment without failing the page sync.
        }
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

      const existingCard = deps.index.byId.get(cardId);
      deps.repo.action(opts?.auto ? { auto: true } : { more: actionId });
      if (existingCard && !existingCard.deleted && existingCard.type === 'note') {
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
    } catch (err) {
      console.warn('Notion page sync skipped:', err);
      failedCount++;
    }
  }

  const nextLink: LinkedNotionSource = {
    id: item.id,
    type: item.type,
    title: item.title,
    vaultId: vault.id,
    lastSyncedAt: truncated ? (existingLink?.lastSyncedAt ?? 0) : maxEdited || Date.now(),
    updatedAt: Date.now(),
  };
  await saveSyncedNotionLink(deps.repo, nextLink);
  void deps.photos.upload();
  deps.sync();

  return { vault, addedCount, updatedCount, failedCount, truncated, actionId, nextLink };
}
