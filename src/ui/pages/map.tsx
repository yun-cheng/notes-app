import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { displayPhotoId, displayTitle, mediaItems } from '../../domain/content';
import { relativeDay } from '../../domain/dates';
import { onEveryPage } from '../../domain/library';
import type { PhotoDay, PhotoItem } from '../../domain/photos';
import type { NoteCard, TodoCard } from '../../domain/types';
import { inBounds, mapPoints, type Bounds, type MapPoint, type MapShown } from '../../domain/mapPoints';
import { entryMatcher, filterParams, isFiltered, whenRange } from '../../domain/stream';
import { useCards, useServices, useToday } from '../../state/CardsContext';
import { factsIn, PhotoViewer, videosIn } from '../Attachments';
import { Page } from '../components';
import { useCopyPhoto } from '../copyPhoto';
import { MAP_STYLES, setDisplayPrefs, useDisplayPrefs, useIsDark, type MapStylePref } from '../displayPrefs';
import { Item, type Point } from '../EntryMenu';
import { usePhotoUrl } from '../editor/photo';
import { FilterBar, LayoutMenu, PickMenu, SpaceMenuFor, useJournalFilter, useSpaceTitle } from '../FilterPanel';
import { Icon, type IconName } from '../Icon';
import { getCurrentLocation } from '../location';
import { concreteMapStyle, isDarkMapStyle, MAP_STYLE_SWATCH, resolveMapStyle } from '../mapStyles';
import { usePageSearch } from '../PageSearch';
import { MapPhotoGrid } from '../photoGrid';
import { RAIL_AT, ScrollRail } from '../ScrollRail';
import { useGazetteer } from '../placeNames';
import { usePlacePoints } from '../photoPlaces';
import { useToast } from '../Toast';
import { usePopover } from '../usePopover';
import { findTowns, nearestTown, placesOf, townLabel, type Gazetteer, type Town } from '../../domain/placeNames';
import { libraryPath, MAP_PATH, mapShownIn } from '../paths';
import { HeldMenu, useEntryActions } from './library';

const MapView = lazy(() => import('../MapView'));

const SHOWN: [MapShown, string, IconName | undefined][] = [
  [undefined, 'Entries and photos', undefined],
  ['entries', 'Entries', 'note'],
  ['photos', 'Photos', 'image'],
];
/** Rows the list shows at once; zooming in shows the rest. */
const ROWS = 150;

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
 * and across spaces from More, with a Space chip. The filter row narrows it as it does Photos, and Show picks entries
 * or photos alone. Beside the map on a computer, and in a sheet from its foot on a phone, a list of what's in view,
 * newest first, each opening its entry or photo; pointing at one rings its pin; or Places, the towns written in
 * most, each going there. The search finds towns too, to go to, named on the device (`placeNames`). Show all fits
 * every point in view.
 */
export function MapPage() {
  const { index, sharedInto, vaults } = useCards();
  const { photos } = useServices();
  const today = useToday();
  const filter = useJournalFilter();
  const [params] = useSearchParams();
  const show = mapShownIn(params);
  const title = useSpaceTitle(filter, 'Map');
  const search = usePageSearch({ placeholder: 'Search the map' });
  const prefs = useDisplayPrefs();
  const dark = useIsDark();
  const styleUrl = resolveMapStyle(prefs.mapStyle, dark);
  const mapDark = isDarkMapStyle(prefs.mapStyle, dark);
  const entry = useEntryActions();
  const key = filterParams(filter).toString();
  const placePoints = usePlacePoints();

  const points = useMemo(() => {
    // Entries filter by day written, photos and videos by the day taken (`shotAt`), via `mapPoints`'s range.
    const keep = entryMatcher({ ...filter, when: undefined }, today, sharedInto);
    const hits = search.found;
    const range = filter.when ? whenRange(filter.when, today) : undefined;
    const cards = index.live.filter((c) => (c.type === 'note' || c.type === 'todo') && !c.archived && !c.template && keep(c) && (!hits || hits.has(c.id)));
    return mapPoints(cards, show, placePoints, range);
    // The filter by what it says, not which object it is.
  }, [index, key, today, sharedInto, show, search.found, placePoints]);

  const toast = useToast();
  const copyPhoto = useCopyPhoto();
  const photosScroll = useRef<HTMLDivElement>(null);
  const rowsScroll = useRef<HTMLUListElement>(null);
  const photoReveal = useRef<((index: number) => void) | null>(null);
  const [rowLimit, setRowLimit] = useState(ROWS);
  useEffect(() => {
    setRowLimit(ROWS);
  }, [key, show]);
  const [view, setView] = useState<Bounds | null>(null);
  const shown = useMemo(() => (view ? points.filter((p) => inBounds(p, view)) : points), [points, view]);
  const [offline, setOffline] = useState(!navigator.onLine);
  const [go, setGo] = useState<{ key: number; to: 'fit' | { lat: number; lng: number; zoom: number } } | null>(null);
  const [you, setYou] = useState<{ lat: number; lng: number } | null>(null);
  const [locating, setLocating] = useState(false);
  const [pickedPlace, setPickedPlace] = useState<Town | null>(null);
  const towns = useGazetteer(points.length > 0 || !!search.words);
  const places = useMemo(() => (towns ? placesOf(towns, points) : []), [towns, points]);
  const found = useMemo(() => (towns && search.words ? findTowns(towns, search.words, 4) : []), [towns, search.words]);
  const goTo = (town: Town) => {
    setPickedPlace(town);
    setGo({ key: Date.now(), to: { lat: town.lat, lng: town.lng, zoom: 11 } });
  };
  const showAllPlaces = () => {
    setPickedPlace(null);
    setGo({ key: Date.now(), to: 'fit' });
  };
  const onMapView = useCallback((bounds: Bounds) => {
    setView(bounds);
    setPickedPlace((prev) => (prev && !inBounds(prev, bounds) ? null : prev));
  }, []);
  const locateHere = async () => {
    setLocating(true);
    try {
      const got = await getCurrentLocation();
      setPickedPlace(null);
      setYou({ lat: got.lat, lng: got.lng });
      setGo({ key: Date.now(), to: { lat: got.lat, lng: got.lng, zoom: 13 } });
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Could not get your current location.');
    } finally {
      setLocating(false);
    }
  };
  const [ringed, setRinged] = useState<string | null>(null);
  const [listTall, setListTall] = useState(false);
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

  // When Show -> Photos is active, group visible photo points by day so the bottom pane reuses the Photos grid view.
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

  const railKeys = useMemo(
    () => (show === 'photos' ? photoGridDays.flatMap((d) => d.items.map((item) => item.day)) : shown.map((p) => p.day)),
    [show, photoGridDays, shown],
  );
  const activeScroll = show === 'photos' ? photosScroll : rowsScroll;
  const revealRail = useCallback(
    (index: number) => {
      if (show === 'photos') photoReveal.current?.(index);
      else setRowLimit((n) => Math.max(n, index + 60));
    },
    [show],
  );
  const onRowsScroll = () => {
    const el = rowsScroll.current;
    if (!el || rowLimit >= shown.length) return;
    if (el.scrollHeight - el.scrollTop - el.clientHeight < 300) {
      setRowLimit((n) => Math.min(shown.length, n + ROWS));
    }
  };

  // What the photos and videos in view say of themselves, and which are videos, to play.
  const held = useMemo(() => {
    if (!viewing) return { facts: new Map(), videos: new Map(), cards: new Map<string, NoteCard | TodoCard>() };
    const cards = new Map<string, NoteCard | TodoCard>();
    const media = [...new Set(shown.filter((p) => p.kind === 'photo').map((p) => p.card))].flatMap((c) => {
      const items = onEveryPage(c, mediaItems);
      if (c.type !== 'tag') for (const m of items) cards.set(m.id, c);
      return items;
    });
    return { facts: factsIn(media), videos: videosIn(media), cards };
  }, [viewing, shown]);

  const openPhotoId = (id: string) => {
    const ids = shown.filter((p) => p.kind === 'photo').map((p) => p.id);
    const at = ids.indexOf(id);
    setViewing(at >= 0 ? { ids, at } : { ids: [id], at: 0 });
  };
  const open = (point: MapPoint) => {
    if (point.kind === 'entry') return entry.open(point.card);
    openPhotoId(point.id);
  };
  const spaceOf = (point: MapPoint) => (filter.vaultId && !filter.across ? null : vaults.find((v) => v.id === point.card.vaultId)?.name);
  const thumb = useMemo(() => (id: string) => photos.thumbUrl(id, 112), [photos]);
  const photoCount = shown.filter((p) => p.kind === 'photo').length;
  const entryCount = shown.length - photoCount;
  const counted = !shown.length ? 'Nothing' : [entryCount && (entryCount === 1 ? '1 entry' : `${entryCount} entries`), photoCount && (photoCount === 1 ? '1 photo' : `${photoCount} photos`)].filter(Boolean).join(' and ');

  return (
    <Page
      viewOnly={false}
      title={title}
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
          end={<LayoutMenu filter={filter} />}
        />
      }
    >
      <div className={`map-view${listTall ? ' is-list-tall' : ''}`}>
        <div className="map-view__stage" data-map-dark={mapDark ? '1' : '0'}>
          <Suspense fallback={<div className="map-view__map map-view__loading">Loading the map…</div>}>
            <MapView
              points={points}
              styleUrl={styleUrl}
              keep={`${filter.vaultId ?? ''}|${filter.across ? 'across' : ''}`}
              thumb={thumb}
              onView={onMapView}
              onOpen={open}
              onProblem={setOffline}
              go={go}
              you={you}
              ringed={ringed}
              pins={showPins}
            />
          </Suspense>
          <div className="map-view__controls-bl">
            <MapStyleMenu value={prefs.mapStyle} appDark={dark} />
            {points.length > 0 && (
              <button
                type="button"
                className={`map-view__tool${showPins ? ' is-on' : ''}`}
                aria-pressed={showPins}
                onClick={togglePins}
                title={showPins ? 'Hide grouped notes and photos on the map' : 'Show grouped notes and photos on the map'}
              >
                <Icon name="location" size={15} />
                Pins
              </button>
            )}
          </div>
          <button
            type="button"
            className="map-view__locate"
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
        <section className="map-view__list" aria-label="What’s in view">
          <div className="map-view__bar">
            <span className="map-view__count">{view ? `${counted} in view` : counted}</span>
            <button
              type="button"
              className="map-view__expand"
              aria-expanded={listTall}
              aria-label={listTall ? 'Show more map' : 'Expand list'}
              title={listTall ? 'Show more map' : 'Expand list'}
              onClick={() => setListTall((v) => !v)}
            >
              <Icon name={listTall ? 'down' : 'up'} size={16} />
            </button>
          </div>
          {points.length > 0 && shown.length === 0 && found.length === 0 ? (
            <p className="map-view__none">
              No {show === 'photos' ? 'photos' : show === 'entries' ? 'entries' : 'entries or photos'} in this area — zoom out, pan around, or{' '}
              <button type="button" className="link-btn" onClick={showAllPlaces}>
                show all places
              </button>
              .
            </p>
          ) : show === 'photos' ? (
            <div ref={photosScroll} className="map-view__photos-scroll">
              {found.length > 0 && (
                <ul className="map-view__rows map-view__rows--towns">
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
              <MapPhotoGrid
                days={photoGridDays}
                today={today}
                scrollRef={photosScroll}
                revealRef={photoReveal}
                onOpen={(item) => openPhotoId(item.id)}
                onMenu={(item, point) => setPhotoMenu({ item, point })}
                onPoint={setRinged}
              />
            </div>
          ) : (
            <ul ref={rowsScroll} className="map-view__rows" onScroll={onRowsScroll}>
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
              {shown.slice(0, rowLimit).map((point, idx) => (
                <PlaceRow
                  key={`${point.kind}:${point.id}`}
                  at={idx}
                  point={point}
                  day={relativeDay(point.day, today)}
                  town={townOf(towns, point)}
                  space={spaceOf(point)}
                  onOpen={() => open(point)}
                  onPoint={(on) => setRinged(on ? point.id : null)}
                />
              ))}
            </ul>
          )}
        </section>
      </div>
      <ScrollRail key={show ?? 'all'} keys={railKeys} name={(k) => relativeDay(k, today)} root={activeScroll} scroller={activeScroll} reveal={revealRail} />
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
      {photoMenu && (
        <HeldMenu
          card={photoMenu.item.card}
          day={photoMenu.item.day}
          at={photoMenu.point}
          label={photoMenu.item.video ? 'Video' : 'Photo'}
          onClose={() => setPhotoMenu(null)}
          onOpen={() => entry.open(photoMenu.item.card)}
          onShow={() => entry.show(photoMenu.item.card)}
          lead={
            !photoMenu.item.video ? (
              <Item
                icon="copy"
                onClick={() => {
                  const target = photoMenu.item;
                  setPhotoMenu(null);
                  copyPhoto(displayPhotoId(target.id, target.facts));
                }}
              >
                Copy photo
              </Item>
            ) : undefined
          }
        />
      )}
    </Page>
  );
}

/** One place in the list: a photo's thumbnail or an entry's pin, its entry's title, its day and, across spaces, its space. */
function PlaceRow({ at, point, day, town, space, onOpen, onPoint }: { at: number; point: MapPoint; day: string; town?: string | null; space?: string | null; onOpen: () => void; onPoint: (on: boolean) => void }) {
  const title = displayTitle(point.card) || 'Untitled';
  return (
    <li {...{ [RAIL_AT]: at }}>
      <button type="button" className="map-row" onClick={onOpen} onPointerEnter={() => onPoint(true)} onPointerLeave={() => onPoint(false)} onFocus={() => onPoint(true)} onBlur={() => onPoint(false)}>
        {point.kind === 'photo' && point.thumb ? <RowThumb id={point.thumb} /> : <i className="map-row__pin"><Icon name={point.video ? 'video' : 'location'} size={18} /></i>}
        <span className="map-row__body">
          <span className="map-row__title">{title}</span>
          <span className="map-row__meta">{[point.video ? `Video · ${day}` : point.kind === 'photo' ? `Photo · ${day}` : day, town, space].filter(Boolean).join(' · ')}</span>
        </span>
      </button>
    </li>
  );
}

/** The town a point is in or near, once the towns have loaded. */
const townOf = (g: Gazetteer | null, point: MapPoint) => (g ? (nearestTown(g, point)?.name ?? null) : null);

function RowThumb({ id }: { id: string }) {
  const { url } = usePhotoUrl(id, 112);
  return <span className="map-row__thumb" style={url ? { backgroundImage: `url("${url}")` } : undefined} />;
}

/** Floating Map theme picker inside `.map-view__tools`, synced with Settings → Appearance → Map. */
function MapStyleMenu({ value, appDark }: { value: MapStylePref; appDark: boolean }) {
  const popover = usePopover<HTMLSpanElement>();
  const resolved = concreteMapStyle(value, appDark);
  const [land, water] = MAP_STYLE_SWATCH[resolved];
  const label = value === 'auto' ? MAP_STYLES[resolved] : MAP_STYLES[value];

  return (
    <span ref={popover.root} className="map-style-picker">
      <button
        type="button"
        className={`map-view__tool${popover.open ? ' is-open' : ''}`}
        aria-haspopup="menu"
        aria-expanded={!!popover.open}
        aria-label={`Map theme: ${MAP_STYLES[value]}`}
        title="Choose map theme"
        onClick={popover.toggle}
      >
        <span className="map-style-swatch" style={{ background: `linear-gradient(135deg, ${land} 52%, ${water} 52%)` }} aria-hidden="true" />
        <span className="map-style-picker__label">{label}</span>
        <Icon name="down" size={14} />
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
                  {key === 'auto' && <span className="style-menu__hint">{MAP_STYLES[concrete]}</span>}
                </button>
              );
            })}
          </div>
        </div>
      )}
    </span>
  );
}
