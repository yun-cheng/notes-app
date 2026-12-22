import type { SealedFacts } from '../crypto/attachmentSeal';
import { VaultSealed } from '../crypto/keyring';
import type { PlacePatch } from '../domain/exifPlace';
import type { StoredAttachment } from '../domain/attachments';
import { fileAttachments, isVideo, motionId, originalId, photoFacts, photoIds, posterId, storedPages, walk, type FileInfo, type PhotoMotion, type PhotoOriginal } from '../domain/content';
import type { Card, JSONNode } from '../domain/types';
import type { CardPatch } from '../storage/journal';
import { VaultClosed } from './service';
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
  /** False when it can't be had now; null when where it was taken can't be taken out of it. */
  copyAs: (id: string, by: string, vaultId: string, seal: boolean, facts: { file: boolean } & Partial<Omit<SealedFacts, 'size'>>, clean?: boolean | 'video') => Promise<boolean | PlacePatch | null>;
  /** Whether the space shares where photos were taken: if not, a photo's original sealed for it has that taken out. */
  sharesPlaces?: (vaultId: string) => boolean;
  /** Moves the places of photos copied (`PhotoPlaces.moved`), with what was taken out of their originals now. */
  moved?: (pairs: { id: string; by: string | null }[], vaultId: string, patches: Record<string, PlacePatch>, seal: boolean) => Promise<void>;
  /** Changes a card from what's stored at that moment, not from what was read before (`CardRepository.rewrite`). */
  rewrite: (id: string, change: (card: Card) => CardPatch | null) => Promise<unknown>;
  /** Notes the old ones, each with the copy that replaced it (null for one nowhere to be had, or a copy not used after all), to delete once the copy is up. */
  replaced: (pairs: { id: string; by: string | null }[]) => Promise<void>;
  /** Forgets one kept only here, never uploaded: the copy replaces it, and it mustn't go up as it was. */
  forget: (id: string) => Promise<void>;
  newId?: () => string;
  now?: () => number;
}

type CopyFacts = Parameters<ResealDeps['copyAs']>[4];

/** How long after a photo or video went up one of its files that's nowhere may still be coming. */
const MISSING_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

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
  const now = deps.now ?? Date.now;
  const renamed = new Map<string, string | null>();
  const patches: Record<string, PlacePatch> = {};
  const left: ResealLeft = { failed: 0, unknown: 0 };
  for (const [id, file] of held) {
    const by = newId();
    const hides = seal && !deps.sharesPlaces?.(vaultId);
    const original = file ? undefined : originals.get(id);
    const motion = file ? undefined : motions.get(id);
    // Its own files, under the copy's IDs: a video's still, a photo's original and Live clip. The original first, as
    // the likeliest not to be had (a big one another member added), so a try that can't work copies nothing.
    const parts: { id: string; by: string; facts: CopyFacts; clean?: boolean | 'video' }[] = [
      ...(original ? [{ id: original.id, by: originalId(by), facts: { file: true, mime: original.mime, name: original.name, width: original.width, height: original.height }, clean: hides }] : []),
      ...(motion ? [{ id: motion.id, by: motionId(by), facts: { file: true, mime: motion.mime, duration: motion.duration ?? null }, clean: hides ? ('video' as const) : undefined }] : []),
      ...(file?.poster ? [{ id: file.poster, by: posterId(by), facts: { file: false } }] : []),
    ];
    const needs = await wrong(id);
    if (needs === null) {
      left.unknown++;
      continue;
    }
    const states = await Promise.all(parts.map((p) => wrong(p.id)));
    // One of its files left as it was while the rest were copied (by the native apps, until 2026-12-08) has them all copied again.
    if (!needs && !states.some(Boolean)) continue;
    // One that's nowhere may still be on its way up from the device that added it; unknown created_at is treated as fresh.
    const since = stored.get(id)?.created_at;
    if (states.includes(null) && (since === undefined || now() - since < MISSING_AFTER_MS)) {
      left.unknown++;
      continue;
    }
    const facts = file ? { file: true, mime: file.mime ?? undefined, name: file.name, width: file.width, height: file.height, duration: file.duration } : { file: false };
    // A video sealed for a space that doesn't share where it was shot has that blanked first (since 2026-12-06).
    const going = [...parts.filter((_, i) => states[i] !== null), { id, by, facts, clean: !!file && isVideo(file) && hides ? ('video' as const) : undefined }];
    const gone = parts.filter((_, i) => states[i] === null).map((p) => p.id);
    const copied = new Map<string, string>();
    const taken: Record<string, PlacePatch> = {};
    let lockedMidCopy = false;
    for (const p of going) {
      let got: boolean | PlacePatch | null;
      try {
        got = await deps.copyAs(p.id, p.by, vaultId, seal, p.facts, p.clean);
      } catch (err) {
        if (err instanceof VaultClosed || err instanceof VaultSealed) {
          lockedMidCopy = true;
          break;
        }
        throw err;
      }
      // An original that can't be freed of where it was taken isn't kept, as when one is added to the space.
      if (got === null && p.id !== id) {
        gone.push(p.id);
        continue;
      }
      if (!got) break;
      copied.set(p.id, p.by);
      if (Array.isArray(got) && got.length) taken[p.by] = got;
    }
    // All of it or none: were one left behind, its entry would hold it unsealed, or lose it for good.
    if (!copied.has(id)) {
      left.failed++;
      await deps.replaced([...copied.values()].map((made) => ({ id: made, by: null })));
      for (const made of copied.values()) await deps.forget(made);
      if (lockedMidCopy) break;
      continue;
    }
    Object.assign(patches, taken);
    for (const [from, to] of copied) renamed.set(from, to);
    for (const from of gone) renamed.set(from, null);
  }
  if (!renamed.size) return left;
  // Decrypting a vault is all-or-nothing: if any attachment failed or was unknown, the vault stays encrypted on the
  // server, so roll back any unsealed copies instead of leaving plaintext blobs in IDB or unuploadable card IDs.
  if (!seal && (left.failed > 0 || left.unknown > 0)) {
    for (const to of renamed.values()) if (to) await deps.forget(to);
    return left;
  }
  // Copying can take minutes (a long video), so each card changes from what it holds then, with any edit made meanwhile.
  // If the vault locks mid-rewrite (`VaultSealed`), commit only rewritten IDs that aren't still referenced by remaining
  // un-rewritten cards, clean up unused copies, and never abort cleanup if `deps.moved` sees the vault locked.
  const rewrittenIds = new Set<string>();
  const rewrittenCards = new Set<string>();
  let lockedMidRewrite = false;
  for (const card of cards) {
    const touchedInCard = new Set<string>();
    try {
      await deps.rewrite(card.id, (cur) => {
        touchedInCard.clear();
        const patch = withCopiesIn(cur, renamed);
        if (!patch) return null;
        const { held: cHeld, originals: cOrig, motions: cMot } = heldIn([cur]);
        for (const id of cHeld.keys()) if (renamed.has(id)) touchedInCard.add(id);
        for (const o of cOrig.values()) if (renamed.has(o.id)) touchedInCard.add(o.id);
        for (const m of cMot.values()) if (renamed.has(m.id)) touchedInCard.add(m.id);
        for (const f of cHeld.values()) if (f?.poster && renamed.has(f.poster)) touchedInCard.add(f.poster);
        return patch;
      });
      for (const id of touchedInCard) rewrittenIds.add(id);
      rewrittenCards.add(card.id);
    } catch (err) {
      if (err instanceof VaultSealed || err instanceof VaultClosed) {
        lockedMidRewrite = true;
        left.failed++;
        break;
      }
      throw err;
    }
  }
  const stillReferenced = new Set<string>();
  if (lockedMidRewrite) {
    const remaining = cards.filter((c) => !rewrittenCards.has(c.id));
    if (remaining.length) {
      const { held: rHeld, originals: rOrig, motions: rMot } = heldIn(remaining);
      for (const id of rHeld.keys()) stillReferenced.add(id);
      for (const o of rOrig.values()) stillReferenced.add(o.id);
      for (const m of rMot.values()) stillReferenced.add(m.id);
      for (const f of rHeld.values()) if (f?.poster) stillReferenced.add(f.poster);
    }
  }
  const committed = lockedMidRewrite
    ? new Map([...renamed].filter(([from]) => rewrittenIds.has(from) && !stillReferenced.has(from)))
    : renamed;
  if (lockedMidRewrite) {
    const unused = [...renamed].filter(([from, to]) => !rewrittenIds.has(from) && !!to).map(([, to]) => to!);
    if (unused.length) {
      await deps.replaced(unused.map((made) => ({ id: made, by: null })));
      for (const made of unused) await deps.forget(made);
    }
  }
  if (!committed.size) return left;
  await deps.replaced([...committed].map(([id, by]) => ({ id, by })));
  try {
    await deps.moved?.([...committed].map(([id, by]) => ({ id, by })), vaultId, patches, seal);
  } catch (err) {
    if (!lockedMidRewrite) throw err;
  }
  for (const id of committed.keys()) if ((await deps.local(id))?.uploaded === 0) await deps.forget(id);
  return left;
}
