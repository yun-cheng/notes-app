import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation, useSearchParams } from 'react-router';
import { displayPhotoId, locationMapUrl, mediaItems } from '../../domain/content';
import { isFeedCardSensitive } from '../../domain/chatSettings';
import { relativeDay } from '../../domain/dates';
import { onEveryPage } from '../../domain/library';
import type { PhotoDay, PhotoItem } from '../../domain/photos';
import type { NoteCard, TodoCard } from '../../domain/types';
import { inBounds, mapPoints, type Bounds, type MapPoint, type MapShown } from '../../domain/mapPoints';
import { entryMatcher, filterParams, isFiltered, whenRange } from '../../domain/stream';
import { useCards, useServices, useToday } from '../../state/CardsContext';
import { factsIn, PhotoViewer, videosIn } from '../Attachments';
import { marked } from '../backStack';
import { EntryBubble } from '../bubbles';
import { Page } from '../components';
import { useCopyPhoto } from '../copyPhoto';
import { MAP_STYLES, setDisplayPrefs, useDisplayPrefs, useIsDark, type MapStylePref } from '../displayPrefs';
import { Item, type Point } from '../EntryMenu';
import { FilterBar, LayoutMenu, PickMenu, SpaceMenuFor, useJournalFilter, useSpaceTitle } from '../FilterPanel';
import { Icon, type IconName } from '../Icon';
import { getCurrentLocation } from '../location';
import { MapGrip, stopHeight, type MapStop } from '../MapGrip';
import type { MapHighlight } from '../MapView';
import { concreteMapStyle, isDarkMapStyle, MAP_STYLE_SWATCH, resolveMapStyle } from '../mapStyles';
import { usePageSearch } from '../PageSearch';
import { MapPhotoGrid } from '../photoGrid';
import { RAIL_AT, ScrollRail } from '../ScrollRail';
import { useGazetteer } from '../placeNames';
import { usePlacePoints } from '../photoPlaces';
import { useToast } from '../Toast';
import { usePopover } from '../usePopover';
import { findTowns, placesOf, townLabel, type Town } from '../../domain/placeNames';
import { libraryPath, MAP_FOCUS_ZOOM, MAP_PATH, mapFocusIn, mapShownIn } from '../paths';
import { openOutside } from '../translate';
import { HeldMenu, useEntryActions } from './library';

const MapView = lazy(() => import('../MapView'));

const SHOWN: [MapShown, string, IconName | undefined][] = [
  [undefined, 'Entries and photos', undefined],
  ['entries', 'Entries', 'note'],
  ['photos', 'Photos', 'image'],
];
/** Entries rendered per scroll step below the map; scrolling or the year rail loads more. */
const ENTRY_STEP = 50;

/** Where the list was slid to (`MapGrip`), by history entry: back from an entry it's as it was, opened anew it's halfway. */
const stops = new Map<string, MapStop>();

const PINS_KEY = 'notes-app:map-pins';
/** Whether grouped note/photo pins show over the always-on heat map, as last left on this device. */
function pinsKept(): boolean {
  try {
    return localStorage.getItem(PINS_KEY) !== '0';
  } catch {
    return true;
  }
}

/**
 * Where entries were written and photos taken, on a map (since 2026-12-05): a layout of a space, in its Layout menu,
 * and across spaces from More, with a Space chip. The filter row narrows it as it does Photos, with Show (entries
 * or photos alone) and Place (visited cities by count, flying straight there). A sticky full-width map sits above
 * the page's own Photos view (when Show -> Photos is active) or Entry list view (Journal bubbles grouped by day),
 * scrolling naturally with the right-side year ScrollRail. The grip between them slides the list over the map (`MapGrip`).
 */
export function MapPage() {
  const { index, sharedInto, accountId, vaults, locked } = useCards();
  const { photos } = useServices();
  const today = useToday();
  const filter = useJournalFilter();
  const location = useLocation();
  const [params, setParams] = useSearchParams();
  const show = mapShownIn(params);
  const focus = useMemo(() => mapFocusIn(params), [params]);
  const focusLocked = !!(focus?.cardId && index.lockedCards.has(focus.cardId));
  const visibleFocus = focusLocked ? null : focus;
  const focusKey = visibleFocus ? `${visibleFocus.lat},${visibleFocus.lng},${visibleFocus.zoom},${visibleFocus.cardId ?? ''},${visibleFocus.photoId ?? ''}` : '';
  const keepKey = `${accountId}|${filter.vaultId ?? ''}|${filter.across ? 'across' : ''}`;
  const title = useSpaceTitle(filter, 'Map');
  const search = usePageSearch({ placeholder: 'Search the map' });
  const prefs = useDisplayPrefs();
  const dark = useIsDark();
  const styleUrl = resolveMapStyle(prefs.mapStyle, dark);
  const mapDark = isDarkMapStyle(prefs.mapStyle, dark);
  const entry = useEntryActions();
  const key = filterParams(filter).toString();
  const placePoints = usePlacePoints();
  const vaultChats = useMemo(() => new Map(vaults.map((v) => [v.id, v.chat])), [vaults]);

  const points = useMemo(() => {
    // Entries filter by day written, photos and videos by the day taken (`shotAt`), via `mapPoints`'s range.
    const keep = entryMatcher({ ...filter, when: undefined }, today, sharedInto);
    const hits = search.found;
    const range = filter.when ? whenRange(filter.when, today) : undefined;
    const filterVaultFeed = filter.vaultId ? vaultChats.get(filter.vaultId)?.feed : undefined;
    const cards = index.live.filter((c) => {
      if ((c.type !== 'note' && c.type !== 'todo') || c.archived || c.template) return false;
      if (
        c.feed &&
        (isFeedCardSensitive(c.feed, vaultChats.get(c.vaultId)?.feed) ||
          (filterVaultFeed ? isFeedCardSensitive(c.feed, filterVaultFeed) : false))
      ) {
        return false;
      }
      return keep(c) && (!hits || hits.has(c.id));
    });
    return mapPoints(cards, show, placePoints, range, Date.now(), vaultChats);
    // The filter by what it says, not which object it is.
  }, [index, key, today, sharedInto, show, search.found, placePoints, vaultChats]);

  const toast = useToast();
  const copyPhoto = useCopyPhoto();
  const contentRef = useRef<HTMLDivElement>(null);
  const photoReveal = useRef<((index: number) => void) | null>(null);
  const [entryLimit, setEntryLimit] = useState(ENTRY_STEP);
  useEffect(() => {
    setEntryLimit(ENTRY_STEP);
  }, [key, show]);

  const [view, setView] = useState<Bounds | null>(null);
  useEffect(() => {
    setView(null);
  }, [keepKey]);
  const shown = useMemo(() => (view ? points.filter((p) => inBounds(p, view)) : points), [points, view]);
  const [offline, setOffline] = useState(!navigator.onLine);
  const [styleMenuOpen, setStyleMenuOpen] = useState(false);
  const [go, setGo] = useState<{ key: number; to: 'fit' | { lat: number; lng: number; zoom: number } } | null>(null);
  const [asLeft] = useState(() => stops.has(location.key));
  const [stop, setStop] = useState<MapStop>(() => stops.get(location.key) ?? 'half');
  useEffect(() => void stops.set(location.key, stop), [location.key, stop]);
  const stage = useRef<HTMLDivElement>(null);
  const mountedRef = useRef(true);
  const locateSeqRef = useRef(0);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const goOn = (to: 'fit' | { lat: number; lng: number; zoom: number }) => {
    locateSeqRef.current++;
    setLocating(false);
    // With only a strip of the map left, going somewhere on it shows more of it.
    setStop((s) => (s === 'list' ? 'half' : s));
    setGo({ key: Date.now(), to });
  };
  const [you, setYou] = useState<{ lat: number; lng: number } | null>(null);
  const [locating, setLocating] = useState(false);
  const [pickedPlace, setPickedPlace] = useState<Town | null>(null);
  const [focusPinned, setFocusPinned] = useState(!!visibleFocus);
  const didMountFocus = useRef(false);
  const prevKeepKey = useRef(keepKey);
  const wentFor = useRef(location.key);
  useEffect(() => {
    const sameKeep = prevKeepKey.current === keepKey;
    prevKeepKey.current = keepKey;
    if (!didMountFocus.current) {
      didMountFocus.current = true;
      return;
    }
    if (!visibleFocus) {
      setFocusPinned(false);
      return;
    }
    // Gone to once for each Show on map, which has a history entry of its own, even for the same place again. A menu
    // opening over the map is a step too (marked), and one closing, or a filter picked in it, comes back by this entry:
    // those leave the map where it was moved to.
    if (marked(location) || wentFor.current === location.key) return;
    wentFor.current = location.key;
    setPickedPlace(null);
    setFocusPinned(true);
    if (sameKeep) {
      goOn({ lat: visibleFocus.lat, lng: visibleFocus.lng, zoom: visibleFocus.zoom });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusKey, location.key, keepKey]);
  // If a focused card's space locks while viewing it on /map (or immediately via "Lock after: Leaving the space"),
  // strip its GPS coordinates from the URL and pan away to unlocked points.
  const prevLockedSize = useRef(locked.size);
  useEffect(() => {
    const grew = locked.size > prevLockedSize.current;
    prevLockedSize.current = locked.size;
    if (!focusLocked && !(grew && focus)) return;
    if (focusLocked || (focus?.cardId && !points.some((p) => p.card.id === focus.cardId))) {
      setFocusPinned(false);
      const next = new URLSearchParams(params);
      for (const k of ['lat', 'lng', 'z', 'focus', 'photo']) next.delete(k);
      setParams(next, { replace: true });
      goOn('fit');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusLocked, locked]);
  const towns = useGazetteer(points.length > 0 || !!search.words);
  const places = useMemo(() => (towns ? placesOf(towns, points) : []), [towns, points]);
  const found = useMemo(() => (towns && search.words ? findTowns(towns, search.words, 4) : []), [towns, search.words]);
  const goTo = (town: Town) => {
    setPickedPlace(town);
    setFocusPinned(false);
    goOn({ lat: town.lat, lng: town.lng, zoom: 11 });
  };
  const showAllPlaces = () => {
    setPickedPlace(null);
    setFocusPinned(false);
    goOn('fit');
  };
  const onMapView = useCallback((bounds: Bounds) => {
    setView(bounds);
    setPickedPlace((prev) => (prev && !inBounds(prev, bounds) ? null : prev));
  }, []);
  const locateHere = async () => {
    const seq = ++locateSeqRef.current;
    setLocating(true);
    try {
      const got = await getCurrentLocation();
      if (!mountedRef.current || locateSeqRef.current !== seq) return;
      setPickedPlace(null);
      setFocusPinned(false);
      setYou({ lat: got.lat, lng: got.lng });
      goOn({ lat: got.lat, lng: got.lng, zoom: 13 });
    } catch (err) {
      if (!mountedRef.current || locateSeqRef.current !== seq) return;
      toast(err instanceof Error ? err.message : 'Could not get your current location.');
    } finally {
      if (mountedRef.current && locateSeqRef.current === seq) setLocating(false);
    }
  };

  const [ringed, setRinged] = useState<MapHighlight | null>(null);
  const focusHighlight = useMemo((): MapHighlight | null => {
    if (!visibleFocus) return null;
    const toSpot = (p: MapPoint) => ({ id: p.id, lat: p.lat, lng: p.lng, ...(p.thumb ? { thumb: p.thumb } : {}) });
    if (visibleFocus.photoId) {
      const hit = points.find((p) => p.id === visibleFocus.photoId);
      if (hit) return { id: hit.id, at: [toSpot(hit)] };
      return { id: visibleFocus.photoId, at: [{ id: visibleFocus.photoId, lat: visibleFocus.lat, lng: visibleFocus.lng }] };
    }
    if (visibleFocus.cardId) {
      const cardPts = points.filter((p) => p.card.id === visibleFocus.cardId);
      if (cardPts.length === 1) return { id: cardPts[0].id, at: [toSpot(cardPts[0])] };
      if (cardPts.length > 1) {
        const entryPin = cardPts.find((p) => p.kind === 'entry');
        if (entryPin) return { id: entryPin.id, at: [toSpot(entryPin)] };
        return { cardId: visibleFocus.cardId, at: cardPts.map(toSpot) };
      }
      return { cardId: visibleFocus.cardId, at: [{ id: visibleFocus.cardId, lat: visibleFocus.lat, lng: visibleFocus.lng }] };
    }
    return { at: [{ id: 'focus', lat: visibleFocus.lat, lng: visibleFocus.lng }] };
  }, [visibleFocus, points]);
  const activeRinged = ringed ?? (focusPinned ? focusHighlight : null);
  const highlights = useMemo(() => {
    const byPoint = new Map<string, MapHighlight>();
    const cardPoints = new Map<string, MapPoint[]>();
    const toSpot = (p: MapPoint) => ({ id: p.id, lat: p.lat, lng: p.lng, ...(p.thumb ? { thumb: p.thumb } : {}) });
    for (const p of shown) {
      if (!byPoint.has(p.id)) byPoint.set(p.id, { id: p.id, at: [toSpot(p)] });
      const list = cardPoints.get(p.card.id);
      if (list) list.push(p);
      else cardPoints.set(p.card.id, [p]);
    }
    const byCard = new Map<string, MapHighlight>();
    for (const [cardId, pts] of cardPoints) {
      if (pts.length === 1) {
        byCard.set(cardId, { id: pts[0].id, at: [toSpot(pts[0])] });
      } else {
        const byCoord = new Map<string, ReturnType<typeof toSpot>>();
        for (const p of pts) {
          const key = `${p.lat},${p.lng}`;
          const prev = byCoord.get(key);
          if (!prev || (!prev.thumb && p.thumb)) byCoord.set(key, toSpot(p));
        }
        byCard.set(cardId, { cardId, at: [...byCoord.values()] });
      }
    }
    return { byPoint, byCard };
  }, [shown]);
  const highlightEntry = (cardId: string, target: EventTarget | null) => {
    setFocusPinned(false);
    const photoId = target instanceof Element ? target.closest<HTMLElement>('[data-photo-id]')?.dataset.photoId : undefined;
    const next = (photoId && highlights.byPoint.get(photoId)) || highlights.byCard.get(cardId) || null;
    setRinged((cur) => (cur === next ? cur : next));
  };
  const [showPins, setShowPins] = useState(pinsKept);
  const togglePins = () =>
    setShowPins((on) => {
      try {
        localStorage.setItem(PINS_KEY, on ? '0' : '1');
      } catch {
        // Not kept: pins show by default next time.
      }
      return !on;
    });
  // A photo opened full screen, among the photos in view.
  const [viewing, setViewing] = useState<{ ids: string[]; at: number } | null>(null);
  const [photoMenu, setPhotoMenu] = useState<{ item: PhotoItem; point: Point } | null>(null);

  // Show -> Photos: group visible photo points by day to reuse the Photos view directly below the map.
  const photoGridDays = useMemo((): PhotoDay[] => {
    if (show !== 'photos') return [];
    const byId = new Map<string, ReturnType<typeof mediaItems>[number]>();
    for (const card of new Set(shown.filter((p) => p.kind === 'photo').map((p) => p.card))) {
      for (const m of onEveryPage(card, mediaItems)) {
        if (!byId.has(m.id)) byId.set(m.id, m);
      }
    }
    const groups: PhotoDay[] = [];
    const byDay = new Map<string, PhotoItem[]>();
    for (const point of shown) {
      if (point.kind !== 'photo') continue;
      const m = byId.get(point.id);
      const item: PhotoItem = {
        id: point.id,
        card: point.card,
        day: point.day,
        video: m?.video,
        ratio: m?.ratio,
        facts: m?.facts,
      };
      const list = byDay.get(point.day);
      if (list) list.push(item);
      else {
        const next = [item];
        byDay.set(point.day, next);
        groups.push({ day: point.day, items: next });
      }
    }
    return groups;
  }, [show, shown]);

  // Entries & photos / Entries: deduplicate visible points by card to reuse the Entry list view (Journal bubbles).
  const shownEntries = useMemo(() => {
    if (show === 'photos') return [];
    const seen = new Set<string>();
    const out: { card: NoteCard | TodoCard; day: string; at: number }[] = [];
    for (const p of shown) {
      if (p.card.type === 'tag' || seen.has(p.card.id)) continue;
      seen.add(p.card.id);
      out.push({ card: p.card, day: p.day, at: p.at });
    }
    return out;
  }, [show, shown]);

  const entryDays = useMemo(() => {
    const groups: { day: string; items: { card: NoteCard | TodoCard; day: string; at: number; index: number }[] }[] = [];
    const slice = shownEntries.slice(0, entryLimit);
    for (let i = 0; i < slice.length; i++) {
      const item = slice[i];
      const last = groups.at(-1);
      if (last && last.day === item.day) last.items.push({ ...item, index: i });
      else groups.push({ day: item.day, items: [{ ...item, index: i }] });
    }
    return groups;
  }, [shownEntries, entryLimit]);

  // Progressively load more entries when scrolling near the bottom of the page.
  useEffect(() => {
    if (show === 'photos' || entryLimit >= shownEntries.length) return;
    const onScroll = () => {
      if (document.documentElement.scrollHeight - window.scrollY - window.innerHeight < 700) {
        setEntryLimit((n) => Math.min(shownEntries.length, n + ENTRY_STEP));
      }
    };
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, [show, entryLimit, shownEntries.length]);

  const railKeys = useMemo(
    () => (show === 'photos' ? photoGridDays.flatMap((d) => d.items.map((item) => item.day)) : shownEntries.map((e) => e.day)),
    [show, photoGridDays, shownEntries],
  );
  const revealRail = useCallback(
    (index: number) => {
      if (show === 'photos') photoReveal.current?.(index);
      else setEntryLimit((n) => Math.max(n, index + 40));
    },
    [show],
  );

  // What the photos and videos on the map say of themselves (indexed from `points` so edge-of-viewport pins keep metadata).
  const held = useMemo(() => {
    if (!viewing) return { facts: new Map(), videos: new Map(), cards: new Map<string, NoteCard | TodoCard>() };
    const cards = new Map<string, NoteCard | TodoCard>();
    const media = [...new Set(points.filter((p) => p.kind === 'photo').map((p) => p.card))].flatMap((c) => {
      const items = onEveryPage(c, mediaItems);
      if (c.type !== 'tag') for (const m of items) cards.set(m.id, c);
      return items;
    });
    return { facts: factsIn(media), videos: videosIn(media), cards };
  }, [viewing, points]);

  const openPhotoId = (id: string) => {
    const ids = shown.filter((p) => p.kind === 'photo').map((p) => p.id);
    const at = ids.indexOf(id);
    setViewing(at >= 0 ? { ids, at } : { ids: [id], at: 0 });
  };
  // Reconcile photoMenu, hovered marker, and pickedPlace against visible unlocked points so locking clears them at once.
  useEffect(() => {
    if (photoMenu && !points.some((p) => p.id === photoMenu.item.id)) setPhotoMenu(null);
  }, [photoMenu, points]);
  useEffect(() => {
    if (!ringed) return;
    const stillVisible = ringed.id
      ? points.some((p) => p.id === ringed.id)
      : ringed.cardId
        ? points.some((p) => p.card.id === ringed.cardId)
        : false;
    if (!stillVisible) setRinged(null);
  }, [ringed, points]);
  const prevLockedForPlace = useRef(locked.size);
  useEffect(() => {
    const grew = locked.size > prevLockedForPlace.current;
    prevLockedForPlace.current = locked.size;
    if (grew && pickedPlace && !places.some((p) => p.town.rank === pickedPlace.rank)) setPickedPlace(null);
  }, [locked, pickedPlace, places]);

  // Reconcile an open PhotoViewer against all live unlocked photos so locking a space closes it immediately without
  // dropping edge-of-viewport pins or stepping past index 0.
  useEffect(() => {
    if (!viewing) return;
    const liveIds = new Set(points.filter((p) => p.kind === 'photo').map((p) => p.id));
    const filtered = viewing.ids.filter((id) => liveIds.has(id));
    if (!filtered.length) {
      setViewing(null);
      return;
    }
    if (filtered.length !== viewing.ids.length) {
      const activeId = viewing.ids[viewing.at];
      const nextAt = activeId && liveIds.has(activeId) ? Math.max(0, filtered.indexOf(activeId)) : Math.min(viewing.at, filtered.length - 1);
      setViewing({ ids: filtered, at: nextAt });
    }
  }, [viewing, points]);
  const open = (point: MapPoint) => {
    if (point.kind === 'entry') return entry.open(point.card);
    openPhotoId(point.id);
  };
  const thumb = useMemo(() => (id: string) => photos.thumbUrl(id, 112), [photos]);
  const visibleCount = show === 'photos' ? railKeys.length : shownEntries.length;

  return (
    <Page
      className="page--wide"
      viewOnly={false}
      title={
        <>
          {title}
          {points.length > 0 && <span className="page__count">{visibleCount.toLocaleString()}</span>}
        </>
      }
      actions={
        <>
          {search.button}
          <SpaceMenuFor filter={filter} />
        </>
      }
      search={search.field}
      below={
        <FilterBar
          filter={filter}
          lead={
            <>
              <PickMenu
                name="Show"
                label="Entries or photos"
                title="Show"
                value={SHOWN.find(([value]) => value && value === show)?.[1]}
                items={() =>
                  SHOWN.map(([value, label, icon]) => ({
                    key: value ?? 'any',
                    label,
                    icon,
                    checked: show === value,
                    to: libraryPath(MAP_PATH, filter, undefined, value),
                  }))
                }
              />
              {places.length > 0 && (
                <PickMenu
                  name="Place"
                  label="Place"
                  title="Places"
                  noun="places"
                  value={pickedPlace?.name}
                  items={() => [
                    { key: 'all', label: 'All places', checked: !pickedPlace, onPick: showAllPlaces },
                    ...places.map(({ town, count }) => ({
                      key: String(town.rank),
                      label: townLabel(town),
                      hint: String(count),
                      icon: 'location' as const,
                      checked: pickedPlace?.rank === town.rank,
                      onPick: () => goTo(town),
                    })),
                  ]}
                />
              )}
            </>
          }
          leadOn={!!show || !!pickedPlace}
          onClear={showAllPlaces}
          mapBounds={view}
          end={<LayoutMenu filter={filter} />}
        />
      }
    >
      <div className="map-page">
        <div className="map-stage-wrap" style={styleMenuOpen ? { zIndex: 20 } : undefined}>
          <div ref={stage} className={`map-view__stage${stop === 'list' ? ' is-strip' : ''}`} style={{ height: stopHeight(stop) }} data-map-dark={mapDark ? '1' : '0'}>
            <Suspense fallback={<div className="map-view__map map-view__loading">Loading the map…</div>}>
              <MapView
                points={points}
                styleUrl={styleUrl}
                keep={keepKey}
                asLeft={asLeft}
                thumb={thumb}
                onView={onMapView}
                onOpen={open}
                onProblem={setOffline}
                initial={visibleFocus}
                go={go}
                you={you}
                ringed={activeRinged}
                pins={showPins}
              />
            </Suspense>
            <div className="map-view__controls-bl">
              <MapStyleMenu value={prefs.mapStyle} appDark={dark} onOpenChange={setStyleMenuOpen} />
              {points.length > 0 && (
                <button
                  type="button"
                  className={`map-view__tool${showPins ? ' is-on' : ''}`}
                  aria-pressed={showPins}
                  onClick={togglePins}
                  title={showPins ? 'Hide pins' : 'Show pins'}
                  aria-label="Pins"
                >
                  <Icon name="location" size={18} />
                </button>
              )}
            </div>
            <button
              type="button"
              className="map-view__tool map-view__locate"
              disabled={locating}
              onClick={() => void locateHere()}
              title="Move to current location"
              aria-label={locating ? 'Finding current location' : 'Move to current location'}
            >
              <Icon name="locate" size={18} />
            </button>
            {offline && <p className="map-view__note">The map needs a connection to draw. What’s on it is listed all the same.</p>}
            {!points.length && (
              <div className="map-view__empty">
                {search.words ? (
                  <p>No entries with “{search.words}” were written somewhere, nor have photos that say where they were taken.</p>
                ) : isFiltered(filter) || show ? (
                  <p>Nothing here has a place. Entries show once written somewhere, and photos once they say where they were taken.</p>
                ) : (
                  <p>
                    Nothing’s on the map yet. Entries show here once they’re written somewhere, with <Link to="/settings/writing">Add location to new entries</Link> on or
                    Current location from +, and photos once they say where they were taken (kept in spaces that keep locations).
                  </p>
                )}
              </div>
            )}
          </div>
          <MapGrip stage={stage} stop={stop} onStop={setStop} />
        </div>

        {found.length > 0 && (
          <ul className="map-towns">
            {found.map((town) => (
              <li key={`town:${town.rank}`}>
                <button type="button" className="map-row" onClick={() => goTo(town)}>
                  <i className="map-row__pin">
                    <Icon name="map" size={18} />
                  </i>
                  <span className="map-row__body">
                    <span className="map-row__title">{townLabel(town)}</span>
                    <span className="map-row__meta">Go there on the map</span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}

        {points.length > 0 && visibleCount === 0 && found.length === 0 ? (
          <p className="map-view__none">
            No {show === 'photos' ? 'photos' : show === 'entries' ? 'entries' : 'entries or photos'} in this area — zoom out, pan around, or{' '}
            <button type="button" className="link-btn" onClick={showAllPlaces}>
              show all places
            </button>
            .
          </p>
        ) : show === 'photos' ? (
          <div ref={contentRef} className="photos map-photos">
            <MapPhotoGrid
              days={photoGridDays}
              today={today}
              revealRef={photoReveal}
              onOpen={(item) => openPhotoId(item.id)}
              onMenu={(item, point) => setPhotoMenu({ item, point })}
              onPoint={(id) => {
                if (id) setFocusPinned(false);
                setRinged(id ? (highlights.byPoint.get(id) ?? null) : null);
              }}
            />
          </div>
        ) : (
          <div ref={contentRef} className="map-entries">
            <div className="stream stream--top">
              {entryDays.map(({ day, items }) => (
                <section key={`day:${day}`} className="stream__group" aria-label={relativeDay(day, today)}>
                  <p className="stream__day">{relativeDay(day, today)}</p>
                  {items.map((item) => (
                    <div
                      key={item.card.id}
                      className="stream__item"
                      onPointerOver={(e) => highlightEntry(item.card.id, e.target)}
                      onPointerLeave={() => setRinged(null)}
                      onFocus={(e) => highlightEntry(item.card.id, e.target)}
                      onBlur={(e) => {
                        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setRinged(null);
                      }}
                    >
                      <div className="stream__entry" data-entry-id={item.card.id} {...{ [RAIL_AT]: item.index }}>
                        <EntryBubble card={item.card} at={item.at} />
                      </div>
                    </div>
                  ))}
                </section>
              ))}
            </div>
          </div>
        )}
      </div>

      <ScrollRail key={show ?? 'all'} keys={railKeys} name={(k) => relativeDay(k, today)} root={contentRef} reveal={revealRail} />

      {viewing && (
        <PhotoViewer
          ids={viewing.ids}
          videos={held.videos}
          facts={held.facts}
          start={viewing.at}
          onClose={() => setViewing(null)}
          cardFor={(idx) => held.cards.get(viewing.ids[idx])}
        />
      )}
      {photoMenu && (() => {
        const target = photoMenu.item;
        const photoPlace = placePoints.get(target.id) ?? target.facts?.place;
        return (
          <HeldMenu
            card={target.card}
            day={target.day}
            at={photoMenu.point}
            label={target.video ? 'Video' : 'Photo'}
            onClose={() => setPhotoMenu(null)}
            onOpen={() => entry.open(target.card)}
            onShow={() => entry.show(target.card)}
            lead={
              !target.video ? (
                <div className="style-menu__group">
                  <Item
                    icon="copy"
                    onClick={() => {
                      setPhotoMenu(null);
                      copyPhoto(displayPhotoId(target.id, target.facts));
                    }}
                  >
                    Copy photo
                  </Item>
                </div>
              ) : undefined
            }
          >
            {photoPlace && (
              <div className="style-menu__group">
                <Item
                  icon="map"
                  onClick={() => {
                    setPhotoMenu(null);
                    setPickedPlace(null);
                    setFocusPinned(false);
                    goOn({ lat: photoPlace.lat, lng: photoPlace.lng, zoom: MAP_FOCUS_ZOOM });
                    setRinged(highlights.byPoint.get(target.id) ?? { id: target.id, at: [{ id: target.id, lat: photoPlace.lat, lng: photoPlace.lng }] });
                  }}
                >
                  Show on map
                </Item>
                <Item
                  icon="open"
                  onClick={() => {
                    setPhotoMenu(null);
                    openOutside(locationMapUrl(photoPlace));
                  }}
                >
                  Open in Google Maps
                </Item>
              </div>
            )}
          </HeldMenu>
        );
      })()}
    </Page>
  );
}

/** Floating Map theme picker at bottom-left of the map, synced with Settings → Appearance → Map. */
function MapStyleMenu({ value, appDark, onOpenChange }: { value: MapStylePref; appDark: boolean; onOpenChange?: (open: boolean) => void }) {
  const popover = usePopover<HTMLSpanElement>();
  useEffect(() => {
    onOpenChange?.(!!popover.open);
  }, [popover.open, onOpenChange]);

  return (
    <span ref={popover.root} className="map-style-picker">
      <button
        type="button"
        className={`map-view__tool${popover.open ? ' is-open' : ''}`}
        aria-haspopup="menu"
        aria-expanded={!!popover.open}
        aria-label={`Map theme: ${MAP_STYLES[value]}`}
        title={`Map theme: ${MAP_STYLES[value]}`}
        onClick={popover.toggle}
      >
        <Icon name="stack" size={18} />
      </button>
      {popover.open && (
        <div className="style-menu map-style-menu" role="menu" aria-label="Map theme" style={popover.fixedStyle(216)}>
          <div className="style-menu__group">
            <span className="style-menu__label">Map theme</span>
            {(Object.keys(MAP_STYLES) as MapStylePref[]).map((key) => {
              const concrete = concreteMapStyle(key, appDark);
              const [l, w] = MAP_STYLE_SWATCH[concrete];
              return (
                <button
                  key={key}
                  type="button"
                  role="menuitemradio"
                  aria-checked={value === key}
                  onClick={() => {
                    setDisplayPrefs({ mapStyle: key });
                    popover.close();
                  }}
                >
                  <span className="map-style-swatch" style={{ background: `linear-gradient(135deg, ${l} 52%, ${w} 52%)` }} aria-hidden="true" />
                  <span>{MAP_STYLES[key]}</span>
                </button>
              );
            })}
          </div>
        </div>
      )}
    </span>
  );
}
