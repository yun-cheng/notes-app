import { useEffect, useMemo, useRef, useState, type MouseEvent } from 'react';
import { displayPhotoId, displayTitle } from '../domain/content';
import { relativeDay } from '../domain/dates';
import { layoutPhotos, type Box, type PhotoDay, type PhotoItem } from '../domain/photos';
import { reactionCounts } from '../domain/reactions';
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
const shapes: Map<string, number> = (() => {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(SHAPES_KEY) ?? '{}');
    return new Map(Object.entries(raw ?? {}).filter((e): e is [string, number] => typeof e[1] === 'number' && e[1] > 0));
  } catch {
    return new Map<string, number>();
  }
})();
let saving: ReturnType<typeof setTimeout> | null = null;

export function photoShape(id: string): number | undefined {
  return shapes.get(id);
}

export function keepPhotoShape(id: string, ratio: number) {
  shapes.set(id, ratio);
  if (saving) return;
  saving = setTimeout(() => {
    saving = null;
    try {
      localStorage.setItem(SHAPES_KEY, JSON.stringify(Object.fromEntries(shapes)));
    } catch {
      // Kept for this visit.
    }
  }, 500);
}

export function PhotoTileImage({ id, onShape }: { id: string; onShape: (ratio: number) => void }) {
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

/** Row heights for the Map's bottom photo pane: slightly more compact than full-page Photos so two rows show at once. */
const mapGridSizes = (width: number) =>
  width < 600 ? { width, row: 112, gap: 3, dayGap: 10, head: 34 } : { width, row: 156, gap: 4, dayGap: 12, head: 36 };

/**
 * Justified day-grouped photo grid embedded inside a scrollable pane (used at the bottom of the Map when Show → Photos
 * is active, reusing the Photos page's layout, badges, hover-to-play, reactions and viewer).
 */
export function MapPhotoGrid({
  days,
  today,
  scrollRef,
  revealRef,
  onOpen,
  onMenu,
  onPoint,
}: {
  days: readonly PhotoDay[];
  today: string;
  scrollRef: React.RefObject<HTMLDivElement | null>;
  revealRef?: React.MutableRefObject<((index: number) => void) | null>;
  onOpen: (item: PhotoItem) => void;
  onMenu: (item: PhotoItem, at: Point) => void;
  onPoint: (id: string | null) => void;
}) {
  const canvas = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const [learned, setLearned] = useState(0);
  const any = days.length > 0;

  useEffect(() => {
    const el = canvas.current;
    if (!el) return;
    setWidth(el.clientWidth);
    const watch = new ResizeObserver(() => setWidth(el.clientWidth));
    watch.observe(el);
    return () => watch.disconnect();
  }, [any]);

  const layout = useMemo(
    () =>
      width
        ? layoutPhotos(
            days.map((d) => d.items.map((item) => photoShape(displayPhotoId(item.id, item.facts)) ?? item.ratio ?? 1)),
            mapGridSizes(width),
          )
        : null,
    [days, width, learned],
  );
  const flatBoxes = useMemo(() => layout?.tiles.flat() ?? [], [layout]);
  useEffect(() => {
    if (!revealRef) return;
    revealRef.current = (index: number) => {
      const scroller = scrollRef.current;
      const box = flatBoxes[index];
      if (scroller && box) scroller.scrollTo({ top: Math.max(0, box.y - scroller.clientHeight / 3), behavior: 'instant' });
    };
    return () => {
      revealRef.current = null;
    };
  }, [revealRef, scrollRef, flatBoxes]);

  // Virtualize against the scroll container so panning/zooming over hundreds of photos stays instant.
  const [near, setNear] = useState<readonly [number, number]>([-400, 1200]);
  useEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    let frame = 0;
    const update = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const top = scroller.scrollTop;
        const h = Math.max(300, scroller.clientHeight);
        const step = Math.max(150, h / 2);
        const from = Math.floor((top - h * 1.5) / step) * step;
        const to = Math.ceil((top + h * 2.5) / step) * step;
        setNear((was) => (was[0] === from && was[1] === to ? was : [from, to]));
      });
    };
    update();
    scroller.addEventListener('scroll', update, { passive: true });
    const watch = new ResizeObserver(update);
    watch.observe(scroller);
    return () => {
      cancelAnimationFrame(frame);
      scroller.removeEventListener('scroll', update);
      watch.disconnect();
    };
  }, [scrollRef, any]);

  const onShape = (id: string, ratio: number) => {
    if (Math.abs((photoShape(id) ?? 1) - ratio) < 0.01) return;
    keepPhotoShape(id, ratio);
    setLearned((n) => n + 1);
  };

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
  const reactions = item.card.type === 'tag' ? [] : reactionCounts(item.card.reactions, '');
  const reactionTotal = reactions.reduce((sum, r) => sum + r.count, 0);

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
        {seen &&
          (item.video ? (
            <VideoStill file={item.video} onShape={(r) => onShape(item.id, r)} />
          ) : (
            <PhotoTileImage id={displayPhotoId(item.id, item.facts)} onShape={(r) => onShape(displayPhotoId(item.id, item.facts), r)} />
          ))}
        {seen && (item.video ?? item.facts?.motion) && <HoverPlay file={(item.video ?? item.facts!.motion)!} on={hover} />}
        {!item.video && item.facts?.motion && <LiveBadge />}
        {item.video && <VideoMark duration={item.video.duration} />}
        {item.facts?.favorite && (
          <span className="photo-tile__fav" aria-label="Favourite" title="Favourite">
            <Icon name="star" size={14} />
          </span>
        )}
        {reactions.length > 0 && (
          <span className="photo-tile__react" aria-label={`${reactionTotal} reactions`}>
            <span>{reactions.slice(0, 2).map((r) => r.emoji).join('')}</span>
            {reactionTotal > 1 && <span>{reactionTotal}</span>}
          </span>
        )}
      </button>
    </div>
  );
}
