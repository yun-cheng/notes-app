import { useCallback, useRef } from 'react';
import { useNavigate } from 'react-router';
import { canWriteIn } from '../domain/access';
import { canPostWithRole, isChatSpace, isFeedSpace } from '../domain/chatSettings';
import {
  fileAttachments,
  isVideo,
  motionId,
  originalId,
  photoFacts,
  photoIds,
  posterId,
  storedPages,
  walk,
  type FileInfo,
  type PhotoMotion,
  type PhotoOriginal,
} from '../domain/content';
import { sortVaults } from '../domain/locks';
import type { JSONNode, NoteCard, TodoCard, Vault } from '../domain/types';
import { withCopies } from '../photos/reseal';
import type { PhotoService } from '../photos/service';
import { useCards, useServices } from '../state/CardsContext';
import { entries } from './entryActions';
import { spacePath } from './paths';
import { authorForVault } from './spaceMembers';
import { useToast } from './Toast';
import { useAuthor } from './useSaveEntry';
import { useUndo } from './useUndo';
import { useViewOnly, VIEW_ONLY_NOTE } from './viewOnly';

type Entry = NoteCard | TodoCard;

/** Writable, unlocked non-Feed spaces that can receive forwarded/saved entries. */
export function forwardDestinations(vaults: readonly Vault[], locked: ReadonlySet<string>): Vault[] {
  return sortVaults([...vaults]).filter((v) => !locked.has(v.id) && !v.withheld && !isFeedSpace(v) && canPostWithRole(v.role, v.chat));
}

/** Attribution label for a forwarded copy: preserves existing `forwardedFrom`, else the author or source space name. */
export function forwardAttribution(card: Entry, sourceVaultName?: string): string | undefined {
  if (card.forwardedFrom?.trim()) return card.forwardedFrom.trim();
  if (card.feed?.author?.trim()) return card.feed.author.trim();
  if (card.feed?.source?.trim()) return card.feed.source.trim();
  if (card.author?.name?.trim()) return card.author.name.trim();
  if (sourceVaultName?.trim()) return sourceVaultName.trim();
  return undefined;
}

/**
 * Appends a clickable source URL paragraph when saving a feed post into a normal Space so the editable copy keeps
 * its original link after `card.feed` is stripped (unless the URL is already present in the document).
 */
export function appendSavedFeedUrl(doc: JSONNode, feedUrl?: string | null): JSONNode {
  if (!feedUrl || !/^https?:\/\//i.test(feedUrl)) return doc;
  let hasUrl = false;
  walk(doc, (n) => {
    if (hasUrl) return;
    if (typeof n.text === 'string' && n.text.includes(feedUrl)) hasUrl = true;
    if (Array.isArray(n.marks) && n.marks.some((m) => m.type === 'link' && m.attrs?.href === feedUrl)) hasUrl = true;
  });
  if (hasUrl) return doc;
  const linkPara: JSONNode = {
    type: 'paragraph',
    content: [{ type: 'text', text: feedUrl, marks: [{ type: 'link', attrs: { href: feedUrl } }] }],
  };
  return { ...doc, content: [...(doc.content ?? []), linkPara] };
}

/** Clones a document for forwarding, remapping copied attachments and optionally stripping Telegram-only sticker file IDs. */
export function prepareForwardedDoc(
  doc: JSONNode,
  renamed: ReadonlyMap<string, string | null>,
  stripTelegramIds: boolean,
): JSONNode {
  const copy = renamed.size ? withCopies(doc, renamed) : structuredClone(doc);
  if (stripTelegramIds) {
    walk(copy, (n) => {
      if ((n.type === 'photo' || n.type === 'file') && n.attrs && 'tgFileId' in n.attrs) {
        const { tgFileId: _drop, ...rest } = n.attrs;
        n.attrs = rest;
      }
    });
  }
  return copy;
}

/**
 * Copies every attachment held in `cards` into `dest` under fresh IDs so forwarded entries are independent of their
 * source vault (safe for E2EE sealing, Drive sharing, and AttachmentKeeper sweeping).
 */
export async function copyEntryAttachments(
  cards: readonly Entry[],
  dest: Vault,
  photos: Pick<PhotoService, 'copyAs' | 'places'>,
  newId: () => string = () => crypto.randomUUID(),
): Promise<{ renamed: Map<string, string | null>; failed: number }> {
  const held = new Map<string, FileInfo | null>();
  const originals = new Map<string, PhotoOriginal>();
  const motions = new Map<string, PhotoMotion>();
  for (const card of cards) {
    for (const page of [card.content, ...storedPages(card)]) {
      for (const id of photoIds(page)) if (!held.has(id)) held.set(id, null);
      for (const file of fileAttachments(page)) if (!held.has(file.id)) held.set(file.id, file);
      walk(page, (n) => {
        if (n.type !== 'photo' || typeof n.attrs?.id !== 'string') return;
        const facts = photoFacts(n.attrs);
        if (facts.original && !originals.has(n.attrs.id)) originals.set(n.attrs.id, facts.original);
        if (facts.motion && !motions.has(n.attrs.id)) motions.set(n.attrs.id, facts.motion);
        if (facts.edited && !held.has(facts.edited)) held.set(facts.edited, null);
      });
    }
  }
  const renamed = new Map<string, string | null>();
  let failed = 0;
  if (!held.size) return { renamed, failed };

  const seal = !!dest.encryption;
  const hides = seal && !(photos.places?.sharesPlaces(dest.id) ?? true);

  for (const [id, file] of held) {
    const by = newId();
    const facts = file
      ? { file: true, mime: file.mime ?? undefined, name: file.name, width: file.width, height: file.height, duration: file.duration }
      : { file: false };
    const clean = !!file && isVideo(file) && hides ? ('video' as const) : undefined;
    const copiedMain = await photos.copyAs(id, by, dest.id, seal, facts, clean);
    if (!copiedMain) {
      failed++;
      continue;
    }
    renamed.set(id, by);

    const original = file ? undefined : originals.get(id);
    if (original) {
      const origBy = originalId(by);
      const ok = await photos.copyAs(
        original.id,
        origBy,
        dest.id,
        seal,
        { file: true, mime: original.mime, name: original.name, width: original.width, height: original.height },
        hides,
      );
      renamed.set(original.id, ok ? origBy : null);
    }

    const motion = file ? undefined : motions.get(id);
    if (motion) {
      const motBy = motionId(by);
      const ok = await photos.copyAs(
        motion.id,
        motBy,
        dest.id,
        seal,
        { file: true, mime: motion.mime, duration: motion.duration ?? null },
        hides ? 'video' : undefined,
      );
      renamed.set(motion.id, ok ? motBy : null);
    }

    if (file?.poster) {
      const postBy = posterId(by);
      const ok = await photos.copyAs(file.poster, postBy, dest.id, seal, { file: false });
      renamed.set(file.poster, ok ? postBy : null);
    }
  }

  return { renamed, failed };
}

/** Forwards one or more entries into a destination space as copies carrying `forwardedFrom` attribution. */
export function useForwardEntries() {
  const { repo, vaults, photos } = useCards();
  const { latest, keyring } = useServices();
  const viewOnly = useViewOnly();
  const viewOnlyRef = useRef(viewOnly);
  viewOnlyRef.current = viewOnly;
  const author = useAuthor();
  const toast = useToast();
  const { undoButton } = useUndo();
  const navigate = useNavigate();

  return useCallback(
    async (cards: readonly Entry[], dest: Vault) => {
      const targets = cards
        .filter((c) => !c.deleted && !c.viewOnce && !(c.type === 'note' && c.service))
        .sort((a, b) => a.createdAt - b.createdAt);
      if (!targets.length) return;

      const checkAccess = (): Vault | null => {
        if (viewOnlyRef.current) {
          toast(VIEW_ONLY_NOTE);
          return null;
        }
        const snap = latest();
        const liveDest = snap.vaults.find((v) => v.id === dest.id);
        if (!liveDest || !canWriteIn(liveDest, snap.locked) || isFeedSpace(liveDest) || (liveDest.encryption && !keyring.key(liveDest.id))) {
          toast(`Unlock or check access to ${dest.name} first.`);
          return null;
        }
        if (targets.some((t) => snap.locked.has(t.vaultId))) {
          toast('A space locked before forwarding finished.');
          return null;
        }
        return liveDest;
      };

      const liveBefore = checkAccess();
      if (!liveBefore) return;

      const vaultNames = new Map(vaults.map((v) => [v.id, v.name]));
      const { renamed, failed } = await copyEntryAttachments(targets, liveBefore, photos);
      // Re-validate after awaiting attachment copies/re-encryption in case a space auto-locked or View-Only turned on.
      const liveAfter = checkAccess();
      if (!liveAfter) return;
      const stripTg = !liveAfter.chat?.telegram;
      const batches = new Map<string, string>();
      const batchFor = (old?: string | null) => {
        if (!old) return undefined;
        let next = batches.get(old);
        if (!next) {
          next = crypto.randomUUID();
          batches.set(old, next);
        }
        return next;
      };

      const destAuthor = authorForVault(author, dest);
      // Request all creates synchronously under one undoable action.
      const action = repo.action();
      const allFeedPosts = targets.every((c) => !!c.feed);
      const writes = targets.map((card) => {
        const prepared = prepareForwardedDoc(card.content, renamed, stripTg);
        // Saving a feed post into a normal Space strips `card.feed` so the copy is a normal editable note and never
        // turns the destination Space into a legacy feed space or duplicates into All Feeds.
        const content = card.feed ? appendSavedFeedUrl(prepared, card.feed.url) : prepared;
        const pages = storedPages(card).map((p) => prepareForwardedDoc(p, renamed, stripTg));
        const forwardedFrom = forwardAttribution(card, vaultNames.get(card.vaultId));
        const shared = {
          title: card.title,
          content,
          ...(pages.length ? { pages } : {}),
          vaultId: dest.id,
          ...(destAuthor ? { author: destAuthor } : {}),
          ...(forwardedFrom ? { forwardedFrom } : {}),
          ...(card.color ? { color: card.color } : {}),
          ...(card.preview ? { preview: card.preview } : {}),
          ...(card.location ? { location: card.location } : {}),
        };
        if (card.type === 'todo') {
          return repo.createTodo({
            ...shared,
            due: card.due,
            dueTime: card.dueTime,
            start: card.start,
            repeat: card.repeat,
            done: card.status === 'done',
            waiting: card.waiting,
          });
        }
        return repo.createNote({
          ...shared,
          ...(card.media ? { media: card.media } : {}),
          ...(card.batch ? { batch: batchFor(card.batch) } : {}),
        });
      });
      await Promise.all(writes);

      const verb = allFeedPosts ? 'Saved' : 'Forwarded';
      const summary =
        targets.length === 1
          ? `${verb} to “${dest.name}”`
          : `${verb} ${entries(targets.length)} to “${dest.name}”`;
      const msg = failed > 0 ? `${summary} (${failed} attachment${failed === 1 ? '' : 's'} not available offline)` : summary;
      toast(msg, {
        actions: [
          { label: 'Open', run: () => void navigate(spacePath(dest)) },
          undoButton(action),
        ],
      });
    },
    [repo, vaults, photos, author, toast, undoButton, navigate],
  );
}

/** Icon hint for a space row in the Forward destination menu. */
export function forwardSpaceIcon(vault: Vault): 'lock' | 'comment' | 'vault' {
  if (vault.lock === 'pin') return 'lock';
  if (isChatSpace(vault) || (vault.members ?? 1) > 1) return 'comment';
  return 'vault';
}
