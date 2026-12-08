import { storedPages } from './content';
import type { JSONNode, NoteCard, TodoCard } from './types';

type Paged = Pick<NoteCard | TodoCard, 'type' | 'content' | 'pages' | 'back'>;

/** What to save on a card whose photos or videos changed: only the parts that did. */
export type MediaPatch = { content?: JSONNode; pages?: JSONNode[]; back?: null };

/** Runs `change` over a card's front and its other pages; it returns the same node where there's nothing to change. */
function patchPages(card: Paged, change: (doc: JSONNode) => JSONNode): MediaPatch | null {
  const content = change(card.content);
  const was = storedPages(card);
  const pages = was.map(change);
  const turned = pages.some((page, i) => page !== was[i]);
  if (content === card.content && !turned) return null;
  return {
    ...(content !== card.content ? { content } : {}),
    ...(turned ? { pages, ...(card.back != null ? { back: null } : {}) } : {}),
  };
}

const unset = (value: unknown) => value === undefined || value === null || value === false;

function patchDocMedia(node: JSONNode, mediaId: string, patch: Record<string, unknown>): JSONNode {
  if ((node.type === 'photo' || node.type === 'file') && node.attrs?.id === mediaId) {
    const attrs: Record<string, unknown> = { ...node.attrs };
    let changed = false;
    for (const [k, v] of Object.entries(patch)) {
      if (unset(v) ? !unset(attrs[k]) : JSON.stringify(attrs[k]) !== JSON.stringify(v)) changed = true;
      if (unset(v)) delete attrs[k];
      else attrs[k] = v;
    }
    return changed ? { ...node, attrs } : node;
  }
  const was = node.content;
  if (!was?.length) return node;
  const content = was.map((child) => patchDocMedia(child, mediaId, patch));
  return content.some((child, i) => child !== was[i]) ? { ...node, content } : node;
}

/**
 * Updates attributes on one photo or video block across a card's front and extra pages (e.g. toggling `favorite`,
 * editing `taken`, or saving a non-destructive `edit`). Keys set to `null`, `undefined` or `false` are removed so
 * TipTap JSON stays compact. Returns `null` when the media block wasn't found or nothing changed.
 */
export const patchMediaAttrs = (card: Paged, mediaId: string, patch: Record<string, unknown>): MediaPatch | null =>
  patchPages(card, (doc) => patchDocMedia(doc, mediaId, patch));

function stripDocPhoto(node: JSONNode, mediaId: string): JSONNode {
  if (!node.content?.length) return node;
  const kept = node.content.filter((child) => !(child.type === 'photo' && child.attrs?.id === mediaId));
  const content = kept.map((child) => stripDocPhoto(child, mediaId));
  if (kept.length === node.content.length && content.every((child, i) => child === kept[i])) return node;
  return { ...node, content: content.length ? content : [{ type: 'paragraph' }] };
}

/** Removes a single inline `photo` block matching `mediaId` from a card's front and extra pages. */
export const removePhotoFromCard = (card: Paged, mediaId: string): MediaPatch | null => patchPages(card, (doc) => stripDocPhoto(doc, mediaId));

/** Makes `change` to each of a card's `mediaIds`, all in one patch, and counts those it changed. */
export function patchEach(card: Paged, mediaIds: readonly string[], change: (card: Paged, mediaId: string) => MediaPatch | null): { patch: MediaPatch | null; changed: number } {
  const patch: MediaPatch = {};
  let changed = 0;
  for (const id of mediaIds) {
    const step = change({ ...card, ...patch }, id);
    if (!step) continue;
    Object.assign(patch, step);
    changed++;
  }
  return { patch: changed ? patch : null, changed };
}
