import { useEffect, useRef, useState } from 'react';
import { readSticker } from '../domain/stickerFile';
import type { PhotoService } from '../photos/service';
import { useServices } from '../state/CardsContext';
import { useWindowFocused } from './useWindowFocused';

/** Stickers' animations read lately, by attachment ID, so one sent again and again is fetched and unzipped once. */
const read = new Map<string, Promise<string | null>>();
const KEPT = 64;

function animationOf(photos: PhotoService, id: string): Promise<string | null> {
  const had = read.get(id);
  if (had) {
    read.delete(id);
    read.set(id, had);
    return had;
  }
  const made = photos.blob(id).then((blob) => (blob ? readSticker(blob) : null)).catch(() => null);
  read.set(id, made);
  void made.then((json) => json === null && read.delete(id));
  while (read.size > KEPT) read.delete(read.keys().next().value!);
  return made;
}

/**
 * An animated sticker playing over its still (since 2026-12-10), looped and silent as Telegram plays one, only while
 * it's on screen; its player let go once it's scrolled away. Where motion is turned down, the still stays.
 */
export function AnimatedSticker({ file }: { file: { id: string } }) {
  const ref = useRef<HTMLSpanElement>(null);
  const { photos } = useServices();
  const focused = useWindowFocused();
  const [seen, setSeen] = useState(false);
  const [playing, setPlaying] = useState(false);
  const active = seen && focused;
  useEffect(() => {
    const el = ref.current;
    if (!el || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const root = el.closest('.sticker-picker__body');
    const watch = new IntersectionObserver(([entry]) => setSeen(entry.isIntersecting), { root, rootMargin: '0px' });
    watch.observe(el);
    return () => watch.disconnect();
  }, []);
  useEffect(() => {
    const el = ref.current;
    if (!active || !el) return;
    let live = true;
    let stop: (() => void) | null = null;
    void (async () => {
      const [json, { playSticker }] = await Promise.all([animationOf(photos, file.id), import('./stickerAnimation')]);
      if (!live || !json) return;
      stop = playSticker(el, json, () => live && setPlaying(true));
    })().catch(() => undefined);
    return () => {
      live = false;
      stop?.();
      setPlaying(false);
    };
  }, [active, file.id, photos]);
  return <span ref={ref} className={`sticker-anim${playing ? ' is-playing' : ''}`} aria-hidden="true" />;
}
