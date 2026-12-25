import { Node } from '@tiptap/core';
import { NodeViewWrapper, ReactNodeViewRenderer, type ReactNodeViewProps } from '@tiptap/react';
import { withEditorMenu } from './nodeMenu';
import { useEffect, useState } from 'react';
import { useServices } from '../../state/CardsContext';
import { SealedUnreadable } from '../../photos/service';
import { mediaLook } from '../../domain/content';

type PhotoState = 'loading' | 'ready' | 'waiting' | 'offline' | 'unreadable';

const RETRY_MS = 30_000;

/** An attribute kept as JSON, or null for none or anything that doesn't read. */
const json = (v: string | null): unknown => {
  try {
    return v ? JSON.parse(v) : null;
  } catch {
    return null;
  }
};

/**
 * An object URL for a photo, retrying while the server doesn't have it yet, or can't be reached. An empty ID (no
 * photo) finds none. One sealed with a key its vault doesn't have is `unreadable`, and not asked for again.
 */
/** `edge`, for a thumbnail: the photo shrunk to that many pixels on its longer side. */
export function usePhotoUrl(id: string, edge?: number): { url: string | null; state: PhotoState } {
  const { photos } = useServices();
  const [result, setResult] = useState<{ url: string | null; state: PhotoState }>({ url: null, state: 'loading' });

  useEffect(() => {
    if (!id) return setResult({ url: null, state: 'waiting' });
    setResult({ url: null, state: 'loading' });
    let live = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const attempt = () => {
      (edge ? photos.thumbUrl(id, edge) : photos.url(id)).then(
        (url) => {
          if (!live) return;
          setResult(url ? { url, state: 'ready' } : { url: null, state: 'waiting' });
          if (!url) timer = setTimeout(attempt, RETRY_MS);
        },
        (err: unknown) => {
          if (!live) return;
          const unreadable = err instanceof SealedUnreadable;
          setResult({ url: null, state: unreadable ? 'unreadable' : 'offline' });
          if (!unreadable) timer = setTimeout(attempt, RETRY_MS);
        },
      );
    };
    attempt();
    return () => {
      live = false;
      if (timer) clearTimeout(timer);
    };
  }, [photos, id, edge]);
  return result;
}

/** What's said of a sealed one its vault's key doesn't open. */
export const UNREADABLE = {
  photo: 'This photo can’t be opened: it’s damaged, or was encrypted with another key.',
  file: 'This file can’t be opened: it’s damaged, or was encrypted with another key.',
  video: 'This video can’t be opened: it’s damaged, or was encrypted with another key.',
};

function PhotoView({ node, selected }: ReactNodeViewProps) {
  const id = String(node.attrs.id ?? '');
  const shownId = String(node.attrs.edited || id);
  const alt = typeof node.attrs.alt === 'string' ? node.attrs.alt : '';
  const { url, state } = usePhotoUrl(shownId);
  return (
    <NodeViewWrapper as="figure" className={`photo${selected ? ' is-selected' : ''}`} data-photo-id={id} data-drag-handle>
      {url ? (
        <img src={url} alt={alt || 'Photo'} draggable={false} />
      ) : (
        <div className="photo__placeholder" role="img" aria-label="Photo">
          {state === 'loading' ? 'Loading photo…' : state === 'waiting' ? "This photo hasn't been uploaded from its device yet." : state === 'unreadable' ? UNREADABLE.photo : 'Photo unavailable offline.'}
        </div>
      )}
    </NodeViewWrapper>
  );
}

/** A photo block. The card stores only the attachment ID; the image lives on the device and in Drive. */
export const Photo = Node.create({
  name: 'photo',
  group: 'block',
  atom: true,
  draggable: true,
  selectable: true,

  addAttributes() {
    return {
      id: { default: null, parseHTML: (el) => el.getAttribute('data-photo-id') },
      alt: { default: null, parseHTML: (el) => el.getAttribute('data-alt') },
      // Its size in pixels, when known as it was added, so its shape is known before it loads (the Photos page).
      width: { default: null, parseHTML: (el) => Number(el.getAttribute('data-width')) || null },
      height: { default: null, parseHTML: (el) => Number(el.getAttribute('data-height')) || null },
      // What its file said of it (`PhotoFacts`, since 2026-12-05): when, where and on what it was taken, and the
      // original it was shrunk from. Kept through copying and pasting between entries as JSON.
      taken: { default: null, parseHTML: (el) => el.getAttribute('data-taken') },
      place: { default: null, parseHTML: (el) => json(el.getAttribute('data-place')) },
      camera: { default: null, parseHTML: (el) => json(el.getAttribute('data-camera')) },
      original: { default: null, parseHTML: (el) => json(el.getAttribute('data-original')) },
      favorite: { default: null, parseHTML: (el) => (el.getAttribute('data-favorite') === '1' ? true : null) },
      edit: { default: null, parseHTML: (el) => json(el.getAttribute('data-edit')) },
      edited: { default: null, parseHTML: (el) => el.getAttribute('data-edited') },
      baseWidth: { default: null, parseHTML: (el) => Number(el.getAttribute('data-base-width')) || null },
      baseHeight: { default: null, parseHTML: (el) => Number(el.getAttribute('data-base-height')) || null },
      motion: { default: null, parseHTML: (el) => json(el.getAttribute('data-motion')) },
      // A sticker's look in a chat (`MediaLook`, since 2026-12-10).
      look: { default: null, parseHTML: (el) => mediaLook(el.getAttribute('data-look')) ?? null },
      tgFileId: { default: null, parseHTML: (el) => el.getAttribute('data-tg-file-id') },
      emoji: { default: null, parseHTML: (el) => el.getAttribute('data-emoji') },
    };
  },

  parseHTML() {
    return [{ tag: 'figure[data-photo-id]' }];
  },

  renderHTML({ node }) {
    const a = node.attrs;
    return [
      'figure',
      {
        'data-photo-id': String(a.id),
        ...(a.alt ? { 'data-alt': String(a.alt) } : {}),
        ...(a.width && a.height ? { 'data-width': String(a.width), 'data-height': String(a.height) } : {}),
        ...(a.taken ? { 'data-taken': String(a.taken) } : {}),
        ...(a.place ? { 'data-place': JSON.stringify(a.place) } : {}),
        ...(a.camera ? { 'data-camera': JSON.stringify(a.camera) } : {}),
        ...(a.original ? { 'data-original': JSON.stringify(a.original) } : {}),
        ...(a.favorite === true ? { 'data-favorite': '1' } : {}),
        ...(a.edit ? { 'data-edit': JSON.stringify(a.edit) } : {}),
        ...(a.edited ? { 'data-edited': String(a.edited) } : {}),
        ...(a.baseWidth && a.baseHeight ? { 'data-base-width': String(a.baseWidth), 'data-base-height': String(a.baseHeight) } : {}),
        ...(a.motion ? { 'data-motion': JSON.stringify(a.motion) } : {}),
        ...(mediaLook(a.look) ? { 'data-look': String(a.look) } : {}),
        ...(a.tgFileId ? { 'data-tg-file-id': String(a.tgFileId) } : {}),
        ...(a.emoji ? { 'data-emoji': String(a.emoji) } : {}),
      },
    ];
  },

  renderText() {
    return '';
  },

  addNodeView() {
    return withEditorMenu(ReactNodeViewRenderer(PhotoView));
  },
});
