import { useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type PointerEvent } from 'react';
import { rangeBetween } from '../../domain/batch';
import { displayPhotoId, displayTitle } from '../../domain/content';
import { relativeDay } from '../../domain/dates';
import { useNavigate, useSearchParams } from 'react-router';
import { layoutPhotos, mediaShowing, photoDays, type Box, type MediaShown, type PhotoItem } from '../../domain/photos';
import { photosMatchingPersonQuery } from '../../domain/photoPeople';
import { visionMatches } from '../../domain/photoVision';
import { buildSearch } from '../../domain/search';
import { isFiltered } from '../../domain/stream';
import { isPureMedia } from '../../domain/mediaEntry';
import { patchMediaAttrs, removePhotoFromCard } from '../../domain/mediaPatch';
import { findBurstCandidates, stackPhotoDays, type PhotoSlot } from '../../domain/photoStacks';
import { reactionCounts } from '../../domain/reactions';
import { count as plural } from '../../domain/plural';
import type { NoteCard, TodoCard } from '../../domain/types';
import { cachedPhotoSignature, cachedPhotoSignatures, computePhotoSignature, type PhotoSignature } from '../../photos/photoHash';
import { useServices, useToday, useCards } from '../../state/CardsContext';
import { usePhotoPeople, useUnlockedVaultIds, useVisiblePeople } from '../photoPeople';
import { usePlacePoints } from '../photoPlaces';
import { usePhotoVision, useSemanticPhotoMatches } from '../photoVision';
import { usePermissions } from '../viewOnly';
import { useUndo } from '../useUndo';
import { useToast } from '../Toast';
import { factsIn, LiveBadge, mediaCount, PhotoViewer, videosIn } from '../Attachments';
import { Empty, Page } from '../components';
import { useDisplayPrefs } from '../displayPrefs';
import type { Point } from '../EntryMenu';
import { usePhotoUrl } from '../editor/photo';
import { FilterBar, LayoutMenu, PickMenu, SpaceMenuFor, useDatesPicker, useSpaceTitle } from '../FilterPanel';
import { Icon, type IconName } from '../Icon';
import { usePageSearch } from '../PageSearch';
import { useCopyPhoto } from '../copyPhoto';
import { canSharePhotos, usePhotoActions } from '../photoActions';
import { restackPhotoGroup, setStackTopPick, unstackPhotoGroup, usePhotoStackPrefs } from '../photoStackPrefs';
import { LONG_PRESS_MS } from '../selection';
import { MOD } from '../Shortcuts';
import { Item, LocationItems } from '../EntryMenu';
import { favoritesIn, libraryPath, mediaShownIn, personIn, PHOTOS_PATH } from '../paths';
import { ScrollJump } from '../ScrollJump';
import { ScrollRail } from '../ScrollRail';
import { DriveLinkItems } from '../driveLink';
import { useInView } from '../useInView';
import { useDirectUpload } from '../useDirectUpload';
import { MemoriesStrip } from '../MemoriesStrip';
import { PeopleStrip } from '../PeopleStrip';
import { PhotoLibraryImport } from '../PhotoLibraryImport';
import { HoverPlay, VideoMark, VideoStill } from '../video';
import { keepPhotoShape, photoShape, photoSizes, PhotoTileImage } from '../photoGrid';
import { HeldMenu, menuAt, useEntryActions, useLibrary } from './library';

/**
 * Every photo and video in the journal, newest first (a video marked with its length, playing full screen), under the day its entry was written, laid out as a photo library does:
 * whole, in rows of about one height that fill the width, a day with a few beside the day before (`layoutPhotos`).
 * A photo opens full screen, where all of them page past in turn, each naming its entry, which opens from there.
 * The journal's filters narrow it: one tag's photos, one vault's, or those in todos; a switch first in the filter row,
 * to photos alone or videos alone. Photos load as they come near.
 *
 * Photos are picked as in a photo library: by the check on each (or on a day, for all of it), Cmd/Ctrl-click, a long
 * press on a touch screen, or Cmd/Ctrl+A for all; then a click picks, and Shift picks everything from the last one.
 * The bar on top then copies one, or downloads or shares all of them. Escape stops.
 */
export function PhotosPage() {
  const { repo, photos } = useServices();
  const { index } = useCards();
  const vision = usePhotoVision();
  const placePoints = usePlacePoints();
  const may = usePermissions();
  const { said } = useUndo();
  const toast = useToast();
  const today = useToday();
  const { photoStacks } = useDisplayPrefs();
  const stacksOn = photoStacks === 'on';
  const stackPrefs = usePhotoStackPrefs();
  const { filter, days: found } = useLibrary(photoDays, { byItemDay: true });
  // A day's heading picks the days to show, as in the journal.
  const dates = useDatesPicker(filter);
  const spaceTitle = useSpaceTitle(filter, 'Photos');
  const upload = useDirectUpload({ vaultId: filter.vaultId, across: filter.across, tagId: filter.tagId, mode: 'media' });
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const show = mediaShownIn(params);
  const favOnly = favoritesIn(params);
  const pickedPersonId = personIn(params);
  const peopleData = usePhotoPeople();
  const unlockedVaults = useUnlockedVaultIds();
  const visiblePeopleList = useVisiblePeople(filter.vaultId, !!pickedPersonId);
  const pickedPerson = useMemo(() => (pickedPersonId ? visiblePeopleList.find((p) => p.id === pickedPersonId) : undefined), [visiblePeopleList, pickedPersonId]);
  const pickedPersonPhotos = useMemo(() => (pickedPerson ? new Set(pickedPerson.photoIds) : null), [pickedPerson]);

  // Seed sample demo people once on the demo account (never overwrites user scans or resets).
  useEffect(() => {
    const store = photos.people;
    if (!store || !found.length) return;
    const flat = found.flatMap((d) => d.items.map((i) => ({ id: i.id, vaultId: i.card.vaultId })));
    if (flat.some((i) => i.id.startsWith('demo-photo-'))) void store.seedDemoIfEmpty(flat);
  }, [photos.people, found]);

  const scannablePhotos = useMemo(() => {
    const seen = new Set<string>();
    const out: { id: string; displayId: string; vaultId: string }[] = [];
    for (const d of found) {
      for (const item of d.items) {
        if (item.video || seen.has(item.id)) continue;
        seen.add(item.id);
        out.push({ id: item.id, displayId: displayPhotoId(item.id, item.facts), vaultId: item.card.vaultId });
      }
    }
    return out;
  }, [found]);
  const unscannedForPeople = useMemo(() => {
    const done = new Set(peopleData.scanned);
    return scannablePhotos.filter((p) => !done.has(p.id)).length;
  }, [scannablePhotos, peopleData.scanned]);

  const initialQuery = params.get('q') ?? undefined;
  // Search matches entry text/tags, recognized objects/OCR, semantic embeddings, AND named People!
  const search = usePageSearch({ placeholder: 'Search photos, people, things, or text', initial: initialQuery });
  // Clear a deep-linked `?q=` param once the user closes the search box so it doesn't re-open on filter changes.
  useEffect(() => {
    if (!search.field && params.has('q')) {
      const next = new URLSearchParams(params);
      next.delete('q');
      setParams(next, { replace: true });
    }
  }, [search.field, params, setParams]);
  const cardTextHits = useMemo(() => (search.words ? new Set(buildSearch(index, vision).search(search.words, { photos: false }).map((h) => h.card.id)) : null), [index, vision, search.words]);
  const semanticHits = useSemanticPhotoMatches(search.words, filter.vaultId);
  const personHits = useMemo(() => (search.words ? photosMatchingPersonQuery(peopleData, unlockedVaults, search.words) : null), [peopleData, unlockedVaults, search.words]);
  const days = useMemo(() => {
    let shown = mediaShowing(found, show, favOnly);
    if (pickedPersonPhotos) {
      shown = shown.map((d) => ({ ...d, items: d.items.filter((i) => pickedPersonPhotos.has(i.id)) })).filter((d) => d.items.length);
    }
    if (!search.words) return shown;
    return shown
      .map((d) => ({
        ...d,
        items: d.items.filter(
          (i) => cardTextHits?.has(i.card.id) || visionMatches(vision.get(i.id), search.words) || semanticHits.has(i.id) || personHits?.has(i.id),
        ),
      }))
      .filter((d) => d.items.length);
  }, [found, show, favOnly, pickedPersonPhotos, search.words, cardTextHits, vision, semanticHits, personHits]);

  const [signatures, setSignatures] = useState<ReadonlyMap<string, PhotoSignature | null>>(() => cachedPhotoSignatures());
  const stackedDays = useMemo(
    () => stackPhotoDays(days, { enabled: stacksOn, signatures, unstacked: stackPrefs.unstacked, topPicks: stackPrefs.topPicks }),
    [days, stacksOn, signatures, stackPrefs],
  );
  const gridSlots = useMemo(() => stackedDays.flatMap((d) => d.slots), [stackedDays]);
  const stackTotal = useMemo(() => gridSlots.reduce((n, s) => n + (s.items.length > 1 ? 1 : 0), 0), [gridSlots]);
  // Full flat list for PhotoViewer, with every stack's shots placed contiguously so stepping moves cleanly through a stack.
  const all = useMemo(() => gridSlots.flatMap((s) => s.items), [gridSlots]);
  const viewerIndexById = useMemo(() => {
    const map = new Map<string, number>();
    all.forEach((item, idx) => map.set(item.id, idx));
    return map;
  }, [all]);
  const stackById = useMemo(() => {
    const map = new Map<string, PhotoSlot>();
    for (const slot of gridSlots) {
      if (slot.items.length > 1) for (const item of slot.items) map.set(item.id, slot);
    }
    return map;
  }, [gridSlots]);
  const railKeys = useMemo(() => gridSlots.map((s) => s.top.day), [gridSlots]);
  const [viewing, setViewing] = useState<number | null>(null);
  const [importingLib, setImportingLib] = useState(false);
  const entry = useEntryActions();
  const copyPhoto = useCopyPhoto();
  const act = usePhotoActions();
  // A photo right-clicked, in the grid or full screen: its entry, to open or go to.
  const [menu, setMenu] = useState<{ at: number; point: Point; slot?: PhotoSlot } | null>(null);
  const openEntry = (item: PhotoItem) => {
    setViewing(null);
    entry.open(item.card);
  };

  // The photos picked, by ID (each shows once here). Picks a filter hides are let go.
  const [picked, setPicked] = useState<ReadonlySet<string>>(new Set());
  const anchor = useRef<string | null>(null);
  const order = useMemo(() => all.map((i) => i.id), [all]);
  const chosen = all.filter((i) => picked.has(i.id));
  const selecting = chosen.length > 0;
  useEffect(() => {
    if (!selecting && picked.size) setPicked(new Set());
  }, [selecting, picked]);
  const pick = (id: string, range = false) => {
    const from = range ? anchor.current : null;
    setPicked((now) => {
      const next = new Set(now);
      if (from) rangeBetween(order, from, id).forEach((x) => next.add(x));
      else if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
    anchor.current = id;
  };
  const pickSlot = (slot: PhotoSlot, range = false) => {
    if (slot.items.length === 1) {
      pick(slot.top.id, range);
      return;
    }
    const ids = slot.items.map((i) => i.id);
    const from = range ? anchor.current : null;
    setPicked((now) => {
      const next = new Set(now);
      if (from) rangeBetween(order, from, slot.top.id).forEach((x) => next.add(x));
      else if (ids.every((id) => now.has(id))) ids.forEach((id) => next.delete(id));
      else ids.forEach((id) => next.add(id));
      return next;
    });
    anchor.current = slot.top.id;
  };
  const pickDay = (ids: string[]) => {
    setPicked((now) => {
      const next = new Set(now);
      if (ids.every((id) => now.has(id))) ids.forEach((id) => next.delete(id));
      else ids.forEach((id) => next.add(id));
      return next;
    });
    anchor.current = ids.at(-1) ?? null;
  };
  const clear = () => {
    setPicked(new Set());
    anchor.current = null;
  };

  // Cmd/Ctrl+A picks them all, Cmd/Ctrl+C copies the one picked, and Escape stops; a photo full screen or a menu takes the keys first.
  const keys = useRef({ order, selecting, chosen, clear, copyPhoto });
  keys.current = { order, selecting, chosen, clear, copyPhoto };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented || document.querySelector('.dialog-backdrop, .context-menu')) return;
      if (e.target instanceof Element && e.target.closest('input, textarea, select, [contenteditable="true"]')) return;
      const k = keys.current;
      const mod = (e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey;
      if (e.key === 'Escape' && k.selecting) {
        e.preventDefault();
        k.clear();
      } else if (mod && e.key.toLowerCase() === 'a' && k.order.length) {
        e.preventDefault();
        setPicked(new Set(k.order));
      } else if (mod && e.key.toLowerCase() === 'c' && k.chosen.length === 1 && !k.chosen[0].video && !window.getSelection()?.toString()) {
        e.preventDefault();
        k.copyPhoto(displayPhotoId(k.chosen[0].id, k.chosen[0].facts));
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // The width to fill, and a count of shapes learned, each a new layout.
  const canvas = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);
  const [learned, setLearned] = useState(0);
  const any = all.length > 0;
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
    () =>
      width
        ? layoutPhotos(
            stackedDays.map((d) => d.slots.map((s) => photoShape(displayPhotoId(s.top.id, s.top.facts)) ?? s.top.ratio ?? 1)),
            photoSizes(width),
          )
        : null,
    [stackedDays, width, learned],
  );
  // The stretch of the canvas near the screen, in its own pixels: only what's in it is drawn, as thousands of tiles
  // at once take seconds to lay out. It moves in steps of half a screen, so scrolling redraws now and then, not on
  // every frame.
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
  const tiles = useMemo(() => layout?.tiles.flat() ?? [], [layout]);
  // What's on screen stays where it is when photos above it stack or turn out another shape.
  const placed = useRef<{ days: typeof days; tiles: Box[]; slots: PhotoSlot[] } | null>(null);
  useLayoutEffect(() => {
    const was = placed.current;
    placed.current = layout && { days, tiles, slots: gridSlots };
    const el = canvas.current;
    if (!was || !el || !layout || was.days !== days) return;
    const top = -el.getBoundingClientRect().top;
    const at = top > 0 ? was.tiles.findIndex((b) => b.y + b.h > top) : -1;
    if (at < 0) return;
    const id = was.slots[at].top.id;
    const now = gridSlots.findIndex((s) => s.items.some((i) => i.id === id));
    const moved = now < 0 ? 0 : tiles[now].y - was.tiles[at].y;
    if (Math.abs(moved) >= 1) window.scrollBy({ top: moved, behavior: 'instant' });
  }, [layout]);
  // Photos taken moments apart are looked at to see whether they're one shot retaken (kept in memory and localStorage):
  // those of the days near the screen, as each is fetched for it, and a library holds thousands.
  const nearDays = useMemo(() => {
    if (!stacksOn || !layout || near[1] <= near[0]) return '';
    return days.flatMap((_, d) => ((layout.tiles[d].at(-1)?.y ?? 0) + (layout.tiles[d].at(-1)?.h ?? 0) < near[0] || layout.heads[d].y > near[1] ? [] : [d])).join(' ');
  }, [stacksOn, layout, near, days]);
  const burstCandidates = useMemo(() => (nearDays ? findBurstCandidates(nearDays.split(' ').map((d) => days[Number(d)])) : []), [days, nearDays]);
  useEffect(() => {
    if (!stacksOn || !burstCandidates.length) return;
    let cancelled = false;
    const known = new Map<string, PhotoSignature | null>();
    const missing = new Set<string>();
    for (const item of burstCandidates) {
      const key = displayPhotoId(item.id, item.facts);
      if (known.has(key) || missing.has(key)) continue;
      const cached = cachedPhotoSignature(key);
      if (cached !== undefined) known.set(key, cached);
      else missing.add(key);
    }
    if (known.size) {
      setSignatures((prev) => {
        let changed = false;
        for (const [k, v] of known) if (!prev.has(k) || prev.get(k) !== v) changed = true;
        return changed ? new Map([...prev, ...known]) : prev;
      });
    }
    if (!missing.size) return;
    void (async () => {
      const computed = new Map<string, PhotoSignature | null>();
      for (const key of missing) {
        if (cancelled) return;
        try {
          const blob = await photos.blob(key);
          if (blob) computed.set(key, await computePhotoSignature(key, blob));
        } catch {
          // Offline or unavailable; leave unstacked rather than guessing on time alone.
        }
      }
      if (!cancelled && computed.size) setSignatures((prev) => new Map([...prev, ...computed]));
    })();
    return () => {
      cancelled = true;
    };
  }, [stacksOn, burstCandidates, photos]);
  // The rail going to a photo not drawn: scroll near it, which draws it, and the rail finds it the frame after.
  const reveal = (index: number) => {
    const el = canvas.current;
    const box = tiles[index];
    if (el && box) window.scrollTo({ top: el.getBoundingClientRect().top + window.scrollY + box.y - window.innerHeight / 3, behavior: 'instant' });
  };
  const onShape = (id: string, ratio: number) => {
    if (Math.abs((photoShape(id) ?? 1) - ratio) < 0.01) return;
    keepPhotoShape(id, ratio);
    setLearned((n) => n + 1);
  };

  const caption = (at: number) => {
    const { card, day } = all[at];
    const title = displayTitle(card) || 'Untitled';
    return (
      <button
        type="button"
        className="viewer__caption"
        aria-label={`Open the entry: ${title}`}
        onClick={() => openEntry(all[at])}
      >
        <span className="viewer__caption-title">{title}</span>
        <span className="viewer__caption-day">{relativeDay(day, today)}</span>
        <Icon name="right" size={14} />
      </button>
    );
  };

  const entries = new Set(all.map((i) => i.card.id)).size;
  const videos = useMemo(() => videosIn(all), [all]);
  const facts = useMemo(() => factsIn(all), [all]);
  const canTrashChosen = selecting && chosen.every((item) => isPureMedia(item.card) && may(item.card).edit);
  const editableChosen = chosen.filter((item) => item.card.type !== 'tag' && may(item.card).edit);
  const allChosenFav = editableChosen.length > 0 && editableChosen.every((item) => !!item.facts?.favorite);
  const setFavorites = (items: readonly PhotoItem[], next: boolean) => {
    const byCard = new Map<string, { card: NoteCard | TodoCard; ids: string[] }>();
    for (const item of items) {
      if (item.card.type === 'tag' || !may(item.card).edit) continue;
      const entry = byCard.get(item.card.id) ?? { card: item.card, ids: [] };
      entry.ids.push(item.id);
      byCard.set(item.card.id, entry);
    }
    if (!byCard.size) return;
    const action = repo.action();
    let changed = 0;
    for (const { card, ids } of byCard.values()) {
      let draft: NoteCard | TodoCard = card;
      let patch: ReturnType<typeof patchMediaAttrs> = null;
      for (const id of ids) {
        const step = patchMediaAttrs(draft, id, { favorite: next });
        if (step) {
          draft = { ...draft, ...(step.content ? { content: step.content } : {}), ...(step.pages ? { pages: step.pages } : {}) };
          patch = { ...(patch ?? {}), ...step };
          changed++;
        }
      }
      if (patch) void repo.update(card.id, patch);
    }
    if (!changed) return;
    said(
      next
        ? changed === 1 ? 'Added to Favorites' : `Added ${plural(changed, 'item')} to Favorites`
        : changed === 1 ? 'Removed from Favorites' : `Removed ${plural(changed, 'item')} from Favorites`,
      action,
    );
  };
  const trashItems = (items: readonly PhotoItem[]) => {
    const ids = [...new Set(items.filter((i) => isPureMedia(i.card) && may(i.card).edit).map((i) => i.card.id))];
    if (!ids.length) return;
    const action = repo.action();
    for (const id of ids) void repo.setDeleted(id, true);
    clear();
    said(ids.length === 1 ? 'Moved to Trash' : `Moved ${plural(ids.length, 'item')} to Trash`, action);
  };
  const removeStackExtras = (slot: PhotoSlot, keepId: string) => {
    const extras = slot.items.filter((i) => i.id !== keepId && i.card.type !== 'tag' && may(i.card).edit);
    if (!extras.length) return;
    const pureCardIds = new Set<string>();
    const inlineByCard = new Map<string, { card: NoteCard | TodoCard; ids: string[] }>();
    for (const item of extras) {
      if (item.card.type === 'tag') continue;
      if (isPureMedia(item.card)) pureCardIds.add(item.card.id);
      else {
        const bucket = inlineByCard.get(item.card.id) ?? { card: item.card, ids: [] };
        bucket.ids.push(item.id);
        inlineByCard.set(item.card.id, bucket);
      }
    }
    const action = repo.action();
    let removed = 0;
    for (const id of pureCardIds) {
      void repo.setDeleted(id, true);
      removed++;
    }
    for (const { card, ids } of inlineByCard.values()) {
      let draft: NoteCard | TodoCard = card;
      let patch: ReturnType<typeof removePhotoFromCard> = null;
      for (const mediaId of ids) {
        const step = removePhotoFromCard(draft, mediaId);
        if (step) {
          draft = { ...draft, ...(step.content ? { content: step.content } : {}), ...(step.pages ? { pages: step.pages } : {}) };
          patch = { ...(patch ?? {}), ...step };
          removed++;
        }
      }
      if (patch) void repo.update(card.id, patch);
    }
    if (!removed) return;
    said(removed === 1 ? 'Removed 1 other shot' : `Removed ${plural(removed, 'other shot')}`, action);
  };
  const unstackSlot = (stackKey: string) => {
    unstackPhotoGroup(stackKey);
    toast('Stack unstacked', { action: { label: 'Undo', run: () => restackPhotoGroup(stackKey) } });
  };
  let n = 0;
  return (
    <Page
      viewOnly={false}
      title={
        selecting ? (
          <span className="photos__picked">
            <button type="button" className="icon-btn photos__unpick" aria-label="Stop selecting" title="Stop selecting (Esc)" onClick={clear}>
              ×
            </button>
            {chosen.length} selected
          </span>
        ) : (
          spaceTitle
        )
      }
      actions={
        selecting ? (
          <>
            {chosen.length === 1 && !chosen[0].video && (
              <button type="button" className="icon-btn" aria-label="Copy photo" title={`Copy the photo (${MOD}C)`} onClick={() => copyPhoto(displayPhotoId(chosen[0].id, chosen[0].facts))}>
                <Icon name="copy" />
              </button>
            )}
            {canSharePhotos() && (
              <button type="button" className="icon-btn" aria-label="Share" title="Share" onClick={() => void act.share(chosen)}>
                <Icon name="share" />
              </button>
            )}
            <button type="button" className="icon-btn" aria-label="Download" title={chosen.length === 1 ? 'Download' : 'Download, in a zip'} onClick={() => void act.download(chosen)}>
              <Icon name="download" />
            </button>
            {editableChosen.length > 0 && (
              <button
                type="button"
                className={`icon-btn${allChosenFav ? ' is-fav' : ''}`}
                aria-label={allChosenFav ? 'Remove from Favorites' : 'Add to Favorites'}
                title={allChosenFav ? 'Remove from Favorites' : 'Add to Favorites'}
                onClick={() => setFavorites(editableChosen, !allChosenFav)}
              >
                <Icon name="star" />
              </button>
            )}
            {canTrashChosen && (
              <button type="button" className="icon-btn" aria-label="Move to Trash" title="Move to Trash" onClick={() => trashItems(chosen)}>
                <Icon name="trash" />
              </button>
            )}
          </>
        ) : (
          <>
            {upload.canUpload && (
              <button type="button" className="icon-btn" aria-label="Add photos" title="Add photos or videos" onClick={upload.pick}>
                <Icon name="plus" />
              </button>
            )}
            {search.button}
            <SpaceMenuFor filter={filter} />
          </>
        )
      }
      search={search.field}
      below={
        <>
        <FilterBar
          filter={filter}
          // Photos or videos alone, a chip like the others (since 2026-12-05; before, a switch of All, Photos and Videos).
          lead={
            <>
              <PickMenu
                name="Type"
                label="Photos or videos"
                title="Type"
                value={SHOWN.find(([value]) => value && value === show)?.[1]}
                items={() =>
                  SHOWN.map(([value, label, icon]) => ({
                    key: value ?? 'any',
                    label,
                    icon,
                    checked: show === value,
                    to: libraryPath(PHOTOS_PATH, filter, undefined, value, favOnly),
                  }))
                }
              />
              <button
                type="button"
                className={`chip filter-chip filter-chip--toggle filter-chip--fav${favOnly ? ' is-set' : ''}`}
                aria-pressed={favOnly}
                title={favOnly ? 'Showing Favorites only' : 'Show Favorites only'}
                onClick={() => void navigate(libraryPath(PHOTOS_PATH, filter, undefined, show, !favOnly), { replace: true })}
              >
                <Icon name="star" size={14} />
                Favorites
              </button>
            </>
          }
          leadOn={!!show || favOnly || !!pickedPersonId}
          end={<LayoutMenu filter={filter} />}
        />
        </>
      }
    >
      <div className={`upload-zone${upload.dragging ? ' is-dragging' : ''}`} {...upload.dropProps}>
        {upload.input}
        {upload.progress && (
          <p className="upload-status" role="status">
            Adding {upload.progress.done} of {upload.progress.total}…
          </p>
        )}
        {!all.length ? (
          <Empty>
            {search.words ? (
              `No photos or videos here are in entries with “${search.words}”.`
            ) : favOnly ? (
              'No favorited photos or videos here yet. Open any photo and press the star (or F) to favorite it.'
            ) : upload.canUpload && !isFiltered(filter) && !show ? (
              <span className="upload-empty">
                <span>No photos or videos in this space yet. Drop them here, add from your device, or import a library.</span>
                <span className="upload-empty__actions">
                  <button type="button" className="btn btn--primary" onClick={upload.pick}>
                    <Icon name="plus" size={15} />
                    Add photos
                  </button>
                  <button type="button" className="btn" onClick={() => setImportingLib(true)}>
                    <Icon name="folder" size={15} />
                    Import library
                  </button>
                </span>
              </span>
            ) : (
              emptyText(show, isFiltered(filter))
            )}
          </Empty>
        ) : (
          <div className={`photos${selecting ? ' is-selecting' : ''}`}>
          {!selecting && !search.words && !show && !favOnly && !pickedPersonId && !filter.when && !filter.tagId && <MemoriesStrip items={all} />}
          {!selecting && !search.words && (
            <PeopleStrip
              people={visiblePeopleList}
              selectedId={pickedPersonId}
              onSelect={(pid) => void navigate(libraryPath(PHOTOS_PATH, filter, undefined, show, favOnly, pid), { replace: true })}
              onScan={() => void photos.people?.scanPhotos(scannablePhotos, (displayId) => photos.blob(displayId))}
              unscannedCount={unscannedForPeople}
            />
          )}
          <p className="photos__count">
            {mediaCount(all)}, in {entries === 1 ? '1 entry' : `${entries} entries`}
            {stacksOn && stackTotal > 0 ? ` · ${plural(stackTotal, 'stack')}` : ''}
          </p>
          <div className="photos__canvas" ref={canvas} style={{ height: layout?.height }}>
            {layout &&
              stackedDays.map(({ day, slots }, d) => {
                const first = n;
                n += slots.length;
                const head = layout.heads[d];
                const boxes = layout.tiles[d];
                const foot = boxes.reduce((y, b) => Math.max(y, b.y + b.h), head.y + head.h);
                if (foot < near[0] || head.y > near[1]) return null;
                const dayItemIds = slots.flatMap((s) => s.items.map((i) => i.id));
                const whole = dayItemIds.every((id) => picked.has(id));
                const label = relativeDay(day, today);
                return (
                  <section key={day} className="photos__daygroup" aria-label={label}>
                    <h2 className="photos__day" style={{ left: head.x, top: head.y, width: head.w, height: head.h }}>
                      <button
                        type="button"
                        className={`photos__check photos__check--day${whole ? ' is-picked' : ''}`}
                        role="checkbox"
                        aria-checked={whole}
                        aria-label={`Select ${label}`}
                        title={whole ? `Unselect ${label}` : `Select ${label}`}
                        onClick={() => pickDay(dayItemIds)}
                      >
                        <Icon name="check" size={12} />
                      </button>
                      {selecting ? (
                        <span className="photos__day-name">{label}</span>
                      ) : (
                        <button type="button" className="photos__day-name photos__day-pick" title="Pick dates" onClick={() => dates.open(day)}>
                          {label}
                        </button>
                      )}
                    </h2>
                    {slots.map((slot, i) => {
                      if (boxes[i].y + boxes[i].h < near[0] || boxes[i].y > near[1]) return null;
                      const viewerAt = viewerIndexById.get(slot.top.id) ?? 0;
                      const slotPicked = slot.items.every((x) => picked.has(x.id));
                      return (
                        <Tile
                          key={slot.id}
                          item={slot.top}
                          stackCount={slot.items.length > 1 ? slot.items.length : 0}
                          at={first + i}
                          box={layout.tiles[d][i]}
                          picked={slotPicked}
                          selecting={selecting}
                          onShape={onShape}
                          onOpen={() => setViewing(viewerAt)}
                          onPick={(range) => pickSlot(slot, range)}
                          onMenu={(point) => setMenu({ at: viewerAt, point, slot: slot.items.length > 1 ? slot : undefined })}
                        />
                      );
                    })}
                  </section>
                );
              })}
          </div>
          <ScrollRail keys={railKeys} name={(day) => relativeDay(day, today)} root={canvas} reveal={reveal} />
          <ScrollJump to="both" floating />
          {dates.dialog}
        </div>
        )}
      </div>
      {importingLib && <PhotoLibraryImport defaultVaultId={filter.vaultId} onClose={() => setImportingLib(false)} />}
      {viewing !== null && (
        <PhotoViewer
          ids={order}
          videos={videos}
          facts={facts}
          start={viewing}
          onClose={() => setViewing(null)}
          caption={caption}
          onMenu={(at, point) => setMenu({ at, point })}
          cardFor={(at) => {
            const c = all[at]?.card;
            return c && c.type !== 'tag' ? c : undefined;
          }}
          canTrash={(at) => !!all[at] && isPureMedia(all[at].card) && may(all[at].card).edit}
          onTrash={(at) => {
            if (!all[at]) return;
            trashItems([all[at]]);
            if (all.length <= 1) setViewing(null);
          }}
          stackBar={(at, jumpTo) => {
            const current = all[at];
            const slot = current ? stackById.get(current.id) : undefined;
            if (!slot || !slot.stackKey || slot.items.length < 2) return null;
            const removableExtras = slot.items.filter((i) => i.id !== current.id && i.card.type !== 'tag' && may(i.card).edit).length;
            return (
              <PhotoStackBar
                slot={slot}
                currentId={current.id}
                removableExtras={removableExtras}
                onSelect={(id) => {
                  const idx = viewerIndexById.get(id);
                  if (idx !== undefined) jumpTo(idx);
                }}
                onSetTopPick={() => {
                  setStackTopPick(slot.stackKey!, current.id);
                  toast('Set as top pick');
                }}
                onKeepOnly={() => removeStackExtras(slot, current.id)}
                onUnstack={() => unstackSlot(slot.stackKey!)}
              />
            );
          }}
        />
      )}
      {menu && all[menu.at] && (
        <HeldMenu
          card={all[menu.at].card}
          day={all[menu.at].day}
          at={menu.point}
          label={all[menu.at].video ? 'Video' : 'Photo'}
          onOpen={() => openEntry(all[menu.at])}
          onShow={() => entry.show(all[menu.at].card)}
          onClose={() => setMenu(null)}
          lead={
            <>
              <div className="style-menu__group">
                {all[menu.at].video ? (
                  <Item icon="download" onClick={() => (setMenu(null), void act.download([all[menu.at]]))}>
                    Download video
                  </Item>
                ) : (
                  <>
                    <Item icon="copy" onClick={() => (setMenu(null), copyPhoto(displayPhotoId(all[menu.at].id, all[menu.at].facts)))}>
                      Copy photo
                    </Item>
                    {all[menu.at].facts?.original && (
                      <Item icon="download" onClick={() => (setMenu(null), void act.download([all[menu.at]]))}>
                        Download original
                      </Item>
                    )}
                  </>
                )}
                {viewing === null && (
                  <Item
                    icon="check"
                    onClick={() => {
                      const targetSlot = menu.slot;
                      const id = all[menu.at].id;
                      setMenu(null);
                      if (targetSlot) pickSlot(targetSlot);
                      else pick(id);
                    }}
                  >
                    {picked.has(all[menu.at].id) ? 'Unselect' : 'Select'}
                  </Item>
                )}
                {menu.slot?.stackKey && (
                  <Item
                    icon="stack"
                    onClick={() => {
                      const key = menu.slot!.stackKey!;
                      setMenu(null);
                      unstackSlot(key);
                    }}
                  >
                    Unstack {menu.slot.items.length} photos
                  </Item>
                )}
                {all[menu.at].card.type !== 'tag' && may(all[menu.at].card).edit && (
                  <Item
                    icon="star"
                    onClick={() => {
                      const target = all[menu.at];
                      setMenu(null);
                      if (target) setFavorites([target], !target.facts?.favorite);
                    }}
                  >
                    {all[menu.at].facts?.favorite ? 'Remove from Favorites' : 'Add to Favorites'}
                  </Item>
                )}
              </div>
              <DriveLinkItems id={all[menu.at].video?.id ?? all[menu.at].id} noun={all[menu.at].video ? 'video' : 'photo'} onClose={() => setMenu(null)} />
              {isPureMedia(all[menu.at].card) && may(all[menu.at].card).edit && (
                <div className="style-menu__group">
                  <Item
                    icon="trash"
                    danger
                    onClick={() => {
                      const target = all[menu.at];
                      setMenu(null);
                      if (target) trashItems([target]);
                    }}
                  >
                    Move to Trash
                  </Item>
                </div>
              )}
            </>
          }
        >
          {(() => {
            const target = all[menu.at];
            const photoPlace = placePoints.get(target.id) ?? target.facts?.place;
            return photoPlace ? (
              <LocationItems
                place={photoPlace}
                cardId={target.card.type !== 'tag' ? target.card.id : undefined}
                photoId={target.id}
                onBeforeNavigate={viewing !== null ? () => setViewing(null) : undefined}
                onClose={() => setMenu(null)}
              />
            ) : null;
          })()}
        </HeldMenu>
      )}
    </Page>
  );
}

/**
 * A photo in the layout, at its place; it loads once it's near the screen. Pressed, it opens, or while picking it's
 * picked (with Shift, everything from the last one). Its check, Cmd/Ctrl-click or a long press on a touch screen
 * picks it. A right-click with a mouse opens its menu.
 */
/** The switch first in the filter row: everything, or photos alone, or videos alone. */
const SHOWN: [MediaShown, string, IconName | undefined][] = [
  [undefined, 'Any type', undefined],
  ['photos', 'Photos', 'image'],
  ['videos', 'Videos', 'video'],
];

function emptyText(show: MediaShown, filtered: boolean): string {
  if (show) return `No ${show} here${filtered ? ' match' : ''}. Pick All above to see everything${filtered ? ', or take a filter off' : ''}.`;
  return filtered ? 'No photos or videos here match. Take a filter off above, or pick another.' : 'No photos or videos yet. Add one to an entry with its photo button, or paste or drop one in.';
}

function Tile({ item, stackCount = 0, at, box, picked, selecting, onShape, onOpen, onPick, onMenu }: { item: PhotoItem; stackCount?: number; at: number; box: Box; picked: boolean; selecting: boolean; onShape: (id: string, ratio: number) => void; onOpen: () => void; onPick: (range: boolean) => void; onMenu: (at: Point) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const seen = useInView(ref, '600px 0px');
  const press = useLongPress(() => onPick(false));
  const title = displayTitle(item.card) || 'Untitled';
  // A mouse resting on a video plays it, muted; a finger's touch doesn't.
  const [hover, setHover] = useState(false);
  const reactions = item.card.type === 'tag' ? [] : reactionCounts(item.card.reactions, '');
  const reactionTotal = reactions.reduce((sum, r) => sum + r.count, 0);
  return (
    <div ref={ref} className={`photo-tile${picked ? ' is-picked' : ''}`} data-rail-at={at} style={{ left: box.x, top: box.y, width: box.w, height: box.h }}>
      <button
        type="button"
        className="photo-tile__open"
        aria-label={stackCount > 1 ? `Photo stack of ${stackCount} shots in ${title}` : `${item.video ? 'Video' : 'Photo'} in ${title}`}
        onClick={(e) => {
          if (press.fired()) return;
          if (selecting || e.metaKey || e.ctrlKey || e.shiftKey) onPick(e.shiftKey);
          else onOpen();
        }}
        // Shift keeps the browser's menu, to save the photo, say. A long press on a touch screen picks instead.
        onContextMenu={(e: MouseEvent) => (press.touch() ? e.preventDefault() : menuAt(onMenu)(e))}
        {...press.handlers}
        onPointerEnter={(e) => e.pointerType === 'mouse' && setHover(true)}
        onPointerLeave={() => setHover(false)}
      >
        {seen && (item.video ? <VideoStill file={item.video} onShape={(r) => onShape(item.id, r)} /> : <PhotoTileImage id={displayPhotoId(item.id, item.facts)} onShape={(r) => onShape(displayPhotoId(item.id, item.facts), r)} />)}
        {seen && (item.video ?? item.facts?.motion) && <HoverPlay file={(item.video ?? item.facts!.motion)!} on={hover} />}
        {!item.video && item.facts?.motion && <LiveBadge />}
        {item.video && <VideoMark duration={item.video.duration} />}
        {stackCount > 1 && (
          <span className="photo-tile__stack" aria-label={`Stack of ${stackCount} similar photos`} title={`Stack of ${stackCount} similar photos`}>
            <Icon name="stack" size={11} />
            {stackCount}
          </span>
        )}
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
      </button>
      <button
        type="button"
        className={`photos__check${picked ? ' is-picked' : ''}`}
        role="checkbox"
        aria-checked={picked}
        aria-label={`Select the ${item.video ? 'video' : 'photo'} in ${title}`}
        title={picked ? 'Unselect' : 'Select'}
        onClick={(e) => onPick(e.shiftKey)}
      >
        <Icon name="check" size={14} />
      </button>
    </div>
  );
}

/** A long press with a finger or pen runs `run`; the click that ends it is to be let go (`fired`). */
function useLongPress(run: () => void) {
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const start = useRef<{ x: number; y: number } | null>(null);
  const fired = useRef(false);
  const touch = useRef(false);
  const cancel = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  };
  useEffect(() => cancel, []);
  return {
    touch: () => touch.current,
    fired: () => {
      const was = fired.current;
      fired.current = false;
      return was;
    },
    handlers: {
      onPointerDown: (e: PointerEvent) => {
        touch.current = e.pointerType !== 'mouse';
        fired.current = false;
        cancel();
        if (!touch.current) return;
        start.current = { x: e.clientX, y: e.clientY };
        timer.current = setTimeout(() => {
          timer.current = null;
          fired.current = true;
          navigator.vibrate?.(10);
          run();
        }, LONG_PRESS_MS);
      },
      onPointerMove: (e: PointerEvent) => {
        if (start.current && Math.hypot(e.clientX - start.current.x, e.clientY - start.current.y) > 10) cancel();
      },
      onPointerUp: cancel,
      onPointerCancel: cancel,
    },
  };
}

/**
 * Google Photos-style Photo Stack bar inside `PhotoViewer` (since 2026-12-06): lets you compare shots in a burst,
 * set a different Top pick, keep only the current shot (removing the rest with Undo), or unstack the group.
 */
function PhotoStackBar({
  slot,
  currentId,
  removableExtras,
  onSelect,
  onSetTopPick,
  onKeepOnly,
  onUnstack,
}: {
  slot: PhotoSlot;
  currentId: string;
  removableExtras: number;
  onSelect: (id: string) => void;
  onSetTopPick: () => void;
  onKeepOnly: () => void;
  onUnstack: () => void;
}) {
  const pos = Math.max(0, slot.items.findIndex((i) => i.id === currentId));
  const isTop = slot.top.id === currentId;
  return (
    <div
      className="viewer__stack-bar"
      role="region"
      aria-label={`Photo stack (${slot.items.length} shots)`}
      onPointerDown={(e) => e.stopPropagation()}
      onClick={(e) => e.stopPropagation()}
    >
      <div className="viewer__stack-head">
        <span className="viewer__stack-label">
          <Icon name="stack" size={12} />
          <span>
            Stack · {pos + 1} of {slot.items.length}
          </span>
          {isTop && <span className="viewer__stack-top-tag">Top pick</span>}
        </span>
        <div className="viewer__stack-actions">
          {!isTop && (
            <button type="button" className="viewer__stack-btn" onClick={onSetTopPick}>
              Set as top pick
            </button>
          )}
          {removableExtras > 0 && (
            <button type="button" className="viewer__stack-btn viewer__stack-btn--keep" onClick={onKeepOnly}>
              Keep only this
            </button>
          )}
          <button type="button" className="viewer__stack-btn" onClick={onUnstack}>
            Unstack
          </button>
        </div>
      </div>
      <div className="viewer__stack-thumbs" role="group" aria-label="Shots in this stack">
        {slot.items.map((item, idx) => (
          <StackThumb
            key={item.id}
            id={displayPhotoId(item.id, item.facts)}
            current={item.id === currentId}
            isTop={item.id === slot.top.id}
            label={`Shot ${idx + 1} of ${slot.items.length}${item.id === slot.top.id ? ' (Top pick)' : ''}`}
            onPick={() => onSelect(item.id)}
          />
        ))}
      </div>
    </div>
  );
}

function StackThumb({ id, current, isTop, label, onPick }: { id: string; current: boolean; isTop: boolean; label: string; onPick: () => void }) {
  const { url } = usePhotoUrl(id, 160);
  return (
    <button
      type="button"
      className={`viewer__stack-thumb${current ? ' is-current' : ''}`}
      aria-label={label}
      aria-pressed={current}
      onClick={onPick}
    >
      {url ? <img src={url} alt="" draggable={false} /> : <span className="viewer__stack-empty" />}
      {isTop && <span className="viewer__stack-dot" title="Top pick" aria-hidden="true" />}
    </button>
  );
}
