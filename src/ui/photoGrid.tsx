import { useEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import { displayPhotoId, displayTitle, liveMotion } from '../domain/content';
import { relativeDay } from '../domain/dates';
import { layoutPhotos, type Box, type PhotoDay, type PhotoItem } from '../domain/photos';
import { reactionCounts } from '../domain/reactions';
import { useServices } from '../state/CardsContext';
import { LiveBadge } from './Attachments';
import type { Point } from './EntryMenu';
import { Icon } from './Icon';
import { usePhotoUrl } from './editor/photo';
import { useInView } from './useInView';
import { HoverPlay, VideoMark, VideoStill } from './video';

/**
 * Each photo's width over its height, once it's been shown, kept on this device so Photos and the Map's photo grid lay
 * out at once next time instead of moving as photos load. Storage can be off; then it's kept for this visit.
 */
const SHAPES_KEY = 'notes-app:photo-shapes';
let shapesAccountId: string | null = null;
const shapesStorageKey = (accountId: string | null) => (accountId ? `${SHAPES_KEY}:${accountId}` : null);

function loadShapes(accountId: string | null): Map<string, number> {
  const key = shapesStorageKey(accountId);
  if (!key) return new Map();
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(key) ?? '{}');
    return new Map(Object.entries(raw ?? {}).filter((e): e is [string, number] => typeof e[1] === 'number' && e[1] > 0));
  } catch {
    return new Map<string, number>();
  }
}

let shapes: Map<string, number> = new Map();
/** Persisted subset (excludes photos in E2EE, PIN-locked, or hidden spaces so private attachment IDs never touch localStorage). */
let persistedShapes: Map<string, number> = new Map();
let saving: ReturnType<typeof setTimeout> | null = null;

export function setPhotoShapesAccount(accountId: string | null) {
  if (saving) {
    clearTimeout(saving);
    saving = null;
  }
  shapesAccountId = accountId;
  persistedShapes = loadShapes(accountId);
  shapes = new Map(persistedShapes);
}

export function forgetPhotoShapes(accountId: string) {
  if (shapesAccountId === accountId) {
    if (saving) {
      clearTimeout(saving);
      saving = null;
    }
    shapes.clear();
    persistedShapes.clear();
  }
  try {
    localStorage.removeItem(`${SHAPES_KEY}:${accountId}`);
    localStorage.removeItem(SHAPES_KEY);
  } catch {
    // Ignore storage errors.
  }
}

function photoShape(id: string): number | undefined {
  return shapes.get(id);
}

function keepPhotoShape(id: string, ratio: number, persist: boolean) {
  shapes.set(id, ratio);
  if (!persist) return;
  const key = shapesStorageKey(shapesAccountId);
  if (!key) return;
  persistedShapes.set(id, ratio);
  if (saving) return;
  const targetKey = key;
  saving = setTimeout(() => {
    saving = null;
    if (shapesStorageKey(shapesAccountId) !== targetKey) return;
    try {
      localStorage.setItem(targetKey, JSON.stringify(Object.fromEntries(persistedShapes)));
    } catch {
      // Kept for this visit.
    }
  }, 500);
}

function PhotoTileImage({ id, onShape }: { id: string; onShape: (ratio: number) => void }) {
  const { url } = usePhotoUrl(id, 800);
  if (!url) return <Icon name="image" size={18} />;
  return (
    <img
      src={url}
      alt=""
      draggable={false}
      onLoad={(e) => {
        const { naturalWidth: w, naturalHeight: h } = e.currentTarget;
        if (w && h) onShape(w / h);
      }}
    />
  );
}

/** The sizes of the rows, for this width. */
const photoSizes = (width: number) =>
  width < 600 ? { width, row: 120, gap: 3, dayGap: 12, head: 40 } : { width, row: 200, gap: 4, dayGap: 16, head: 44 };

/**
 * The layout of days of photos on a canvas as wide as it's given, for Photos and the Map's photo grid: each photo's
 * box (`layout`), laid out again as their shapes are learned (`onShape`), and the stretch of the canvas near the
 * screen (`near`), in its own pixels.
 */
export function usePhotoCanvas(days: readonly (readonly PhotoItem[])[]) {
  const { latest } = useServices();
  const canvas = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  // A count of shapes learned, each a new layout.
  const [learned, setLearned] = useState(0);
  const any = days.length > 0;
  useEffect(() => {
    const el = canvas.current;
    if (!el) return;
    // At once, as well: a page in the background may not hear from the observer until it's shown.
    setWidth(el.clientWidth);
    const watch = new ResizeObserver(() => setWidth(el.clientWidth));
    watch.observe(el);
    return () => watch.disconnect();
  }, [any]);
  const layout = useMemo(
    () => (width ? layoutPhotos(days.map((d) => d.map((item) => photoShape(displayPhotoId(item.id, item.facts)) ?? item.ratio ?? 1)), photoSizes(width)) : null),
    [days, width, learned],
  );
  // Only what's near the screen is drawn, as thousands of tiles at once take seconds to lay out. It moves in steps of
  // half a screen, so scrolling redraws now and then, not on every frame.
  const [near, setNear] = useState<readonly [number, number]>([0, 0]);
  useEffect(() => {
    const el = canvas.current;
    if (!el) return;
    let frame = 0;
    const update = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const top = el.getBoundingClientRect().top;
        const screen = window.innerHeight;
        const step = Math.max(200, screen / 2);
        const from = Math.floor((-top - screen * 1.5) / step) * step;
        const to = Math.ceil((-top + screen * 2.5) / step) * step;
        setNear((was) => (was[0] === from && was[1] === to ? was : [from, to]));
      });
    };
    update();
    window.addEventListener('scroll', update, { passive: true });
    window.addEventListener('resize', update);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener('scroll', update);
      window.removeEventListener('resize', update);
    };
  }, [any]);
  const photoVaultById = useMemo(() => {
    const map = new Map<string, string>();
    for (const day of days) {
      for (const item of day) {
        map.set(item.id, item.card.vaultId);
        map.set(displayPhotoId(item.id, item.facts), item.card.vaultId);
      }
    }
    return map;
  }, [days]);
  const onShape = (id: string, ratio: number) => {
    if (Math.abs((photoShape(id) ?? 1) - ratio) < 0.01) return;
    const vid = photoVaultById.get(id);
    const v = vid ? latest().vaults.find((x) => x.id === vid) : undefined;
    const isPrivate =
      !v || !!v.encryption || v.lock !== 'none' || !!v.pin || !!v.hidden || !!v.members_need_pin || !!v.withheld;
    keepPhotoShape(id, ratio, !isPrivate);
    setLearned((n) => n + 1);
  };
  return { canvas, layout, near, onShape };
}

/** What a photo's tile shows: the photo or a video's still, playing while a mouse rests on it (`hover`), and its marks. */
export function TileFace({ item, seen, hover, onShape, children }: { item: PhotoItem; seen: boolean; hover: boolean; onShape: (id: string, ratio: number) => void; children?: ReactNode }) {
  const displayId = displayPhotoId(item.id, item.facts);
  const plays = item.video ?? liveMotion(item.facts);
  const reactions = item.card.type === 'tag' ? [] : reactionCounts(item.card.reactions, '');
  const reactionTotal = reactions.reduce((sum, r) => sum + r.count, 0);
  return (
    <>
      {seen && (item.video ? <VideoStill file={item.video} onShape={(r) => onShape(item.id, r)} /> : <PhotoTileImage id={displayId} onShape={(r) => onShape(displayId, r)} />)}
      {seen && plays && <HoverPlay file={plays} on={hover} />}
      {!item.video && liveMotion(item.facts) && <LiveBadge />}
      {item.video && <VideoMark duration={item.video.duration} />}
      {children}
      {item.facts?.favorite && (
        <span className="photo-tile__fav" aria-label="Favorite" title="Favorite">
          <Icon name="star" size={14} />
        </span>
      )}
      {reactions.length > 0 && (
        <span className="photo-tile__react" aria-label={`${reactionTotal} reactions`}>
          <span>{reactions.slice(0, 2).map((r) => r.emoji).join('')}</span>
          {reactionTotal > 1 && <span>{reactionTotal}</span>}
        </span>
      )}
    </>
  );
}

/**
 * Justified day-grouped photo grid (reusing the Photos page's exact sizing, badges, hover-to-play, reactions and
 * window virtualization) for embedding directly beneath the Map when Show → Photos is active.
 */
export function MapPhotoGrid({
  days,
  today,
  revealRef,
  onOpen,
  onMenu,
  onPoint,
}: {
  days: readonly PhotoDay[];
  today: string;
  revealRef?: React.MutableRefObject<((index: number) => void) | null>;
  onOpen: (item: PhotoItem) => void;
  onMenu: (item: PhotoItem, at: Point) => void;
  onPoint: (id: string | null) => void;
}) {
  const { canvas, layout, near, onShape } = usePhotoCanvas(useMemo(() => days.map((d) => d.items), [days]));
  const flatBoxes = useMemo(() => layout?.tiles.flat() ?? [], [layout]);
  useEffect(() => {
    if (!revealRef) return;
    revealRef.current = (index: number) => {
      const el = canvas.current;
      const box = flatBoxes[index];
      if (!el || !box) return;
      const stickyBottom = document.querySelector('.main .map-stage-wrap')?.getBoundingClientRect().bottom ?? 0;
      window.scrollTo({ top: Math.max(0, el.getBoundingClientRect().top + window.scrollY + box.y - stickyBottom - 24), behavior: 'instant' });
    };
    return () => {
      revealRef.current = null;
    };
  }, [revealRef, flatBoxes]);

  const dayOffsets = useMemo(() => {
    const out: number[] = [];
    let offset = 0;
    for (const group of days) {
      out.push(offset);
      offset += group.items.length;
    }
    return out;
  }, [days]);

  return (
    <div ref={canvas} className="photos__canvas map-view__photos-canvas" style={{ height: layout?.height ?? 0 }}>
      {layout &&
        days.map((group, d) => {
          const head = layout.heads[d];
          const boxes = layout.tiles[d];
          const last = boxes.at(-1);
          if (!last || last.y + last.h < near[0] || head.y > near[1]) return null;
          const base = dayOffsets[d];
          return (
            <div key={group.day}>
              <div className="photos__day map-view__photos-day" style={{ left: head.x, top: head.y, width: head.w }}>
                <span className="photos__day-title">{relativeDay(group.day, today)}</span>
              </div>
              {group.items.map((item, i) => {
                const box = boxes[i];
                if (box.y + box.h < near[0] || box.y > near[1]) return null;
                return (
                  <MapPhotoTile
                    key={item.id}
                    item={item}
                    at={base + i}
                    box={box}
                    onShape={onShape}
                    onOpen={() => onOpen(item)}
                    onMenu={(at) => onMenu(item, at)}
                    onPoint={(on) => onPoint(on ? item.id : null)}
                  />
                );
              })}
            </div>
          );
        })}
    </div>
  );
}

function MapPhotoTile({
  item,
  at,
  box,
  onShape,
  onOpen,
  onMenu,
  onPoint,
}: {
  item: PhotoItem;
  at: number;
  box: Box;
  onShape: (id: string, ratio: number) => void;
  onOpen: () => void;
  onMenu: (at: Point) => void;
  onPoint: (on: boolean) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const seen = useInView(ref, '600px 0px');
  const title = displayTitle(item.card) || 'Untitled';
  const [hover, setHover] = useState(false);
  return (
    <div ref={ref} className="photo-tile" data-rail-at={at} style={{ left: box.x, top: box.y, width: box.w, height: box.h }}>
      <button
        type="button"
        className="photo-tile__open"
        aria-label={`${item.video ? 'Video' : 'Photo'} in ${title}`}
        onClick={onOpen}
        onContextMenu={(e: MouseEvent) => {
          if (e.shiftKey) return;
          e.preventDefault();
          onMenu({ x: e.clientX, y: e.clientY });
        }}
        onPointerEnter={(e) => {
          if (e.pointerType === 'mouse') setHover(true);
          onPoint(true);
        }}
        onPointerLeave={() => {
          setHover(false);
          onPoint(false);
        }}
        onFocus={() => onPoint(true)}
        onBlur={() => onPoint(false)}
      >
        <TileFace item={item} seen={seen} hover={hover} onShape={onShape} />
      </button>
    </div>
  );
}
