import { useEffect, useMemo, useState } from 'react';
import { displayPhotoId } from '../domain/content';
import { buildMemories } from '../domain/memories';
import type { PhotoItem } from '../domain/photos';
import { useToday } from '../state/CardsContext';
import { factsIn, PhotoViewer, videosIn } from './Attachments';
import { usePhotoUrl } from './editor/photo';
import { Icon } from './Icon';
import { usePlacePoints } from './photoPlaces';
import { useGazetteer } from './placeNames';
import { VideoStill } from './video';

/**
 * Horizontal strip of curated photo memories ("On this day" from previous years and named Trips away from home)
 * at the top of the Photos page (since 2026-12-06). Tapping any memory opens PhotoViewer scoped to that memory.
 */
export function MemoriesStrip({ items }: { items: readonly PhotoItem[] }) {
  const today = useToday();
  const places = usePlacePoints();
  const gazetteer = useGazetteer();
  const memories = useMemo(() => buildMemories(items, places, today, gazetteer), [items, places, today, gazetteer]);
  const [openId, setOpenId] = useState<string | null>(null);
  const open = useMemo(() => (openId ? memories.find((m) => m.id === openId) ?? null : null), [memories, openId]);

  // Clear open memory immediately if its photos disappear (e.g. a private space locks while viewing it).
  useEffect(() => {
    if (openId && !open) setOpenId(null);
  }, [openId, open]);

  if (!memories.length) return null;

  return (
    <section className="memories" aria-label="Memories">
      <div className="memories__row" role="list">
        {memories.map((m) => (
          <button key={m.id} type="button" role="listitem" className="memory-card" onClick={() => setOpenId(m.id)}>
            <MemoryCover item={m.cover} />
            <span className="memory-card__scrim" aria-hidden="true" />
            <span className="memory-card__kind">
              <Icon name={m.kind === 'trip' ? 'location' : 'calendar'} size={11} />
              {m.kind === 'trip' ? 'Trip' : 'On this day'}
            </span>
            <span className="memory-card__meta">
              <strong className="memory-card__title">{m.title}</strong>
              <span className="memory-card__sub">{m.subtitle}</span>
            </span>
          </button>
        ))}
      </div>
      {open && (
        <PhotoViewer
          ids={open.items.map((i) => i.id)}
          videos={videosIn(open.items)}
          facts={factsIn(open.items)}
          start={0}
          onClose={() => setOpenId(null)}
          cardFor={(at) => {
            const c = open.items[at]?.card;
            return c && c.type !== 'tag' ? c : undefined;
          }}
          caption={() => (
            <span className="viewer__caption viewer__caption--static">
              <span className="viewer__caption-title">{open.title}</span>
              <span className="viewer__caption-day">{open.subtitle}</span>
            </span>
          )}
        />
      )}
    </section>
  );
}

function MemoryCover({ item }: { item: PhotoItem }) {
  const id = item.video ? '' : displayPhotoId(item.id, item.facts);
  const { url } = usePhotoUrl(id, 480);
  if (item.video) return <VideoStill file={item.video} lazy />;
  return url ? <img src={url} alt="" loading="lazy" draggable={false} /> : <span className="memory-card__empty" />;
}
