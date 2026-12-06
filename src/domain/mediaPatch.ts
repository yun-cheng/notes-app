import { storedPages } from './content';
import type { JSONNode, NoteCard, TodoCard } from './types';

/** Immutably updates `attrs` on any `photo` or `file` block matching `mediaId` inside a TipTap document. */
function patchDocMedia(node: JSONNode, mediaId: string, patch: Record<string, unknown>): { node: JSONNode; changed: boolean } {
  if ((node.type === 'photo' || node.type === 'file') && node.attrs?.id === mediaId) {
    const prev = node.attrs ?? {};
    const next: Record<string, unknown> = { ...prev };
    let changed = false;
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined || v === null || v === false) {
        if (k in next && next[k] !== undefined && next[k] !== null && next[k] !== false) {
          delete next[k];
          changed = true;
        } else if (k in next) {
          delete next[k];
        }
      } else if (JSON.stringify(next[k]) !== JSON.stringify(v)) {
        next[k] = v;
        changed = true;
      }
    }
    return changed ? { node: { ...node, attrs: next }, changed: true } : { node, changed: false };
  }
  if (!node.content?.length) return { node, changed: false };
  let changed = false;
  const content = node.content.map((child) => {
    const res = patchDocMedia(child, mediaId, patch);
    if (res.changed) changed = true;
    return res.node;
  });
  return changed ? { node: { ...node, content }, changed: true } : { node, changed: false };
}

/**
 * Updates attributes on one photo or video block across a card's front and extra pages (e.g. toggling `favorite`,
 * editing `taken`, or saving a non-destructive `edit`). Keys set to `null`, `undefined` or `false` are removed so
 * TipTap JSON stays compact. Returns `null` when the media block wasn't found or nothing changed.
 */
export function patchMediaAttrs(
  card: Pick<NoteCard | TodoCard, 'type' | 'content' | 'pages' | 'back'>,
  mediaId: string,
  patch: Record<string, unknown>,
): { content?: JSONNode; pages?: JSONNode[]; back?: null } | null {
  const front = patchDocMedia(card.content, mediaId, patch);
  const pages = storedPages(card);
  let pagesChanged = false;
  const nextPages = pages.map((page) => {
    const res = patchDocMedia(page, mediaId, patch);
    if (res.changed) pagesChanged = true;
    return res.node;
  });
  if (!front.changed && !pagesChanged) return null;
  return {
    ...(front.changed ? { content: front.node } : {}),
    ...(pagesChanged ? { pages: nextPages, ...(card.back != null ? { back: null } : {}) } : {}),
  };
}

function stripDocPhoto(node: JSONNode, mediaId: string): { node: JSONNode; changed: boolean } {
  if (!node.content?.length) return { node, changed: false };
  let changed = false;
  const next: JSONNode[] = [];
  for (const child of node.content) {
    if (child.type === 'photo' && child.attrs?.id === mediaId) {
      changed = true;
      continue;
    }
    const res = stripDocPhoto(child, mediaId);
    if (res.changed) changed = true;
    next.push(res.node);
  }
  if (!changed) return { node, changed: false };
  return { node: { ...node, content: next.length ? next : [{ type: 'paragraph' }] }, changed: true };
}

/** Removes a single inline `photo` block matching `mediaId` from a card's front and extra pages. */
export function removePhotoFromCard(
  card: Pick<NoteCard | TodoCard, 'type' | 'content' | 'pages' | 'back'>,
  mediaId: string,
): { content?: JSONNode; pages?: JSONNode[]; back?: null } | null {
  const front = stripDocPhoto(card.content, mediaId);
  const pages = storedPages(card);
  let pagesChanged = false;
  const nextPages = pages.map((page) => {
    const res = stripDocPhoto(page, mediaId);
    if (res.changed) pagesChanged = true;
    return res.node;
  });
  if (!front.changed && !pagesChanged) return null;
  return {
    ...(front.changed ? { content: front.node } : {}),
    ...(pagesChanged ? { pages: nextPages, ...(card.back != null ? { back: null } : {}) } : {}),
  };
}
