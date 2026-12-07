import type { SealedFacts } from '../crypto/attachmentSeal';
import type { PlacePatch } from '../domain/exifPlace';
import type { StoredAttachment } from '../domain/attachments';
import { fileAttachments, isVideo, motionId, originalId, photoFacts, photoIds, posterId, storedPages, walk, type FileInfo, type PhotoMotion, type PhotoOriginal } from '../domain/content';
import type { Card, JSONNode } from '../domain/types';
import type { CardPatch } from '../storage/journal';
import type { PhotoRecord } from './types';

/**
 * Bringing a vault's photos and files in line with how it keeps them: sealed on the device in an encrypted vault,
 * as they are in any other. Turning encryption on, or off, changes the vault's cards; this changes what they hold.
 * The server keeps each as it came under its ID, and devices keep what they fetched, so each is copied under a new
 * ID, sealed or opened, and its entries are changed to hold the copy. The old one is deleted, from Drive too, once
 * the copy is up and no entry here holds it (`AttachmentKeeper`'s `replaced`).
 */

export interface ResealDeps {
  /** The cards in these vaults, the Trash's too: no other vault's are opened. */
  cards: (vaultIds: string[]) => Promise<Card[]>;
  /** The server's photos and files (`GET /attachments`), to tell which are sealed without fetching each. */
  stored: () => Promise<StoredAttachment[]>;
  local: (id: string) => Promise<PhotoRecord | undefined>;
  copyAs: (id: string, by: string, vaultId: string, seal: boolean, facts: { file: boolean } & Partial<Omit<SealedFacts, 'size'>>, clean?: boolean | 'video') => Promise<boolean | PlacePatch>;
  /** Whether the space shares where photos were taken: if not, a photo's original sealed for it has that taken out. */
  sharesPlaces?: (vaultId: string) => boolean;
  /** Moves the places of photos copied (`PhotoPlaces.moved`), with what was taken out of their originals now. */
  moved?: (pairs: { id: string; by: string | null }[], vaultId: string, patches: Record<string, PlacePatch>, seal: boolean) => Promise<void>;
  /** Changes a card from what's stored at that moment, not from what was read before (`CardRepository.rewrite`). */
  rewrite: (id: string, change: (card: Card) => CardPatch | null) => Promise<unknown>;
  /** Notes the old ones, each with the copy that replaced it (null for a still dropped), to delete once the copy is up. */
  replaced: (pairs: { id: string; by: string | null }[]) => Promise<void>;
  /** Forgets one kept only here, never uploaded: the copy replaces it, and it mustn't go up as it was. */
  forget: (id: string) => Promise<void>;
  newId?: () => string;
}

/**
 * The photos and files the vault's cards hold, each once: a file with what its block says of it, a photo with
 * nothing; and each photo's original, by the photo's ID.
 */
function heldIn(cards: Card[]): { held: Map<string, FileInfo | null>; originals: Map<string, PhotoOriginal>; motions: Map<string, PhotoMotion> } {
  const held = new Map<string, FileInfo | null>();
  const originals = new Map<string, PhotoOriginal>();
  const motions = new Map<string, PhotoMotion>();
  for (const card of cards) {
    if (card.type === 'tag') continue;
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
  return { held, originals, motions };
}

/** A document with each photo and file in `renamed` holding its copy instead; a still that couldn't be copied (null) is dropped. */
export function withCopies(doc: JSONNode, renamed: ReadonlyMap<string, string | null>): JSONNode {
  const copy = structuredClone(doc);
  walk(copy, (n) => {
    if ((n.type !== 'photo' && n.type !== 'file') || !n.attrs) return;
    const by = typeof n.attrs.id === 'string' ? renamed.get(n.attrs.id) : undefined;
    if (by) n.attrs = { ...n.attrs, id: by };
    if (n.type === 'file' && typeof n.attrs.poster === 'string' && renamed.has(n.attrs.poster)) n.attrs = { ...n.attrs, poster: renamed.get(n.attrs.poster) ?? null };
    if (n.type === 'photo' && typeof n.attrs.edited === 'string' && renamed.has(n.attrs.edited)) {
      const to = renamed.get(n.attrs.edited);
      n.attrs = { ...n.attrs, edited: to ?? null };
    }
    const original = n.type === 'photo' ? (n.attrs.original as { id?: unknown } | null | undefined) : null;
    if (original && typeof original.id === 'string' && renamed.has(original.id)) {
      const to = renamed.get(original.id);
      n.attrs = { ...n.attrs, original: to ? { ...original, id: to } : null };
    }
    const motion = n.type === 'photo' ? (n.attrs.motion as { id?: unknown } | null | undefined) : null;
    if (motion && typeof motion.id === 'string' && renamed.has(motion.id)) {
      const to = renamed.get(motion.id);
      n.attrs = { ...n.attrs, motion: to ? { ...motion, id: to } : null };
    }
  });
  return copy;
}

/** A card's change to hold the copies in `renamed`, on every page; null when it holds none of them. */
function withCopiesIn(card: Card, renamed: ReadonlyMap<string, string | null>): CardPatch | null {
  if (card.type === 'tag') return null;
  const content = withCopies(card.content, renamed);
  const pages = storedPages(card).map((p) => withCopies(p, renamed));
  if (JSON.stringify([content, pages]) === JSON.stringify([card.content, storedPages(card)])) return null;
  return { content, ...(Array.isArray(card.pages) ? { pages } : pages.length ? { back: pages[0] } : {}) };
}

/** What's left of a vault to do: ones that need copying but couldn't be had now, and ones whose kind can't be told yet. */
export interface ResealLeft {
  /** Known to need copying, but not to be had now: offline, or sealed in a vault locked here. */
  failed: number;
  /** Neither here nor on the server yet: another device's, still to upload. */
  unknown: number;
}

/**
 * Copies each photo and file the cards of each vault hold that isn't kept as that vault keeps them (`seal`), and has
 * its entries hold the copies. Sealed for another vault (an entry moved here) counts as not sealed for this one.
 * Answers what couldn't be done now, to try again.
 */
export async function resealVaults(deps: ResealDeps, vaults: { vaultId: string; seal: boolean }[]): Promise<ResealLeft> {
  const left: ResealLeft = { failed: 0, unknown: 0 };
  if (!vaults.length) return left;
  const all = await deps.cards(vaults.map((v) => v.vaultId));
  let stored: Map<string, StoredAttachment> | null = null;
  for (const { vaultId, seal } of vaults) {
    const cards = all.filter((c) => c.vaultId === vaultId);
    const { held, originals, motions } = heldIn(cards);
    if (!held.size) continue;
    stored ??= new Map((await deps.stored()).map((a) => [a.id, a]));
    const done = await resealOne(deps, cards, held, originals, motions, stored, vaultId, seal);
    left.failed += done.failed;
    left.unknown += done.unknown;
  }
  return left;
}

async function resealOne(deps: ResealDeps, cards: Card[], held: Map<string, FileInfo | null>, originals: ReadonlyMap<string, PhotoOriginal>, motions: ReadonlyMap<string, PhotoMotion>, stored: ReadonlyMap<string, StoredAttachment>, vaultId: string, seal: boolean): Promise<ResealLeft> {
  /** Whether it needs copying; null when that can't be told now. */
  const wrong = async (id: string): Promise<boolean | null> => {
    const local = await deps.local(id);
    // One fetched from the server and kept here says only what it came as; what the server says is the same.
    const kept = local && (local.sealed || local.vaultId) ? { sealed: !!local.sealed, vault: local.vaultId } : null;
    const there = stored.get(id);
    const known = kept ?? (there ? { sealed: !!there.sealed, vault: there.vault_id } : null);
    if (!known) return null;
    return seal ? !known.sealed || known.vault !== vaultId : known.sealed;
  };
  const newId = deps.newId ?? (() => crypto.randomUUID());
  const renamed = new Map<string, string | null>();
  const patches: Record<string, PlacePatch> = {};
  const left: ResealLeft = { failed: 0, unknown: 0 };
  for (const [id, file] of held) {
    const needs = await wrong(id);
    if (needs === null) left.unknown++;
    if (!needs) continue;
    const by = newId();
    const facts = file ? { file: true, mime: file.mime ?? undefined, name: file.name, width: file.width, height: file.height, duration: file.duration } : { file: false };
    // A video sealed for a space that doesn't share where it was shot has that blanked first (since 2026-12-06).
    const blankVideo = !!file && isVideo(file) && seal && !deps.sharesPlaces?.(vaultId);
    const copied = await deps.copyAs(id, by, vaultId, seal, facts, blankVideo ? 'video' : undefined);
    if (!copied) {
      left.failed++;
      continue;
    }
    if (Array.isArray(copied) && copied.length) patches[by] = copied;
    renamed.set(id, by);
    // A video's still goes with it, under the copy's own still's ID.
    if (file?.poster) renamed.set(file.poster, (await deps.copyAs(file.poster, posterId(by), vaultId, seal, { file: false })) ? posterId(by) : null);
    // A photo's original too, under the copy's own original's ID; one that can't be had now is let go with the old.
    const original = file ? undefined : originals.get(id);
    if (original) {
      const facts = { file: true, mime: original.mime, name: original.name, width: original.width, height: original.height };
      const got = await deps.copyAs(original.id, originalId(by), vaultId, seal, facts, seal && !deps.sharesPlaces?.(vaultId));
      renamed.set(original.id, got ? originalId(by) : null);
      if (Array.isArray(got) && got.length) patches[originalId(by)] = got;
    }
    const motion = file ? undefined : motions.get(id);
    if (motion) {
      const mFacts = { file: true, mime: motion.mime, duration: motion.duration ?? null };
      const got = await deps.copyAs(motion.id, motionId(by), vaultId, seal, mFacts, seal && !deps.sharesPlaces?.(vaultId) ? 'video' : undefined);
      renamed.set(motion.id, got ? motionId(by) : null);
      if (Array.isArray(got) && got.length) patches[motionId(by)] = got;
    }
  }
  if (!renamed.size) return left;
  // Copying can take minutes (a long video), so each card changes from what it holds then, with any edit made meanwhile.
  for (const { id } of cards) await deps.rewrite(id, (card) => withCopiesIn(card, renamed));
  await deps.replaced([...renamed].map(([id, by]) => ({ id, by })));
  await deps.moved?.([...renamed].map(([id, by]) => ({ id, by })), vaultId, patches, seal);
  for (const id of renamed.keys()) if ((await deps.local(id))?.uploaded === 0) await deps.forget(id);
  return left;
}
