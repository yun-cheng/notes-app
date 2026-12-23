import { useEffect, useRef } from 'react';
import * as maplibregl from 'maplibre-gl';
import { beforeSnapshot } from './snapshot';
import type { ExpressionSpecification, GeoJSONSource, Map as MapLibre, Marker } from 'maplibre-gl';
// The package lets only its script be imported by name; its style sheet and worker are taken by path.
import '../../node_modules/maplibre-gl/dist/maplibre-gl.css';
import workerUrl from '../../node_modules/maplibre-gl/dist/maplibre-gl-worker.mjs?url';
import { heatPeak, type HeatSpot } from '../domain/heat';
import { BEFORE_LOCK_EVENT } from '../domain/locks';
import { boundsOf, type Bounds, type MapPoint } from '../domain/mapPoints';

maplibregl.setWorkerUrl(workerUrl);

/**
 * The map itself (since 2026-12-05), MapLibre over OpenFreeMap's tiles: free, with no key or account, drawn from
 * OpenStreetMap. Loaded only when a map is first shown, as it's most of a megabyte. A heat map shows where most
 * was written of what's in view, and over it are clusters, each a circle with its count, or the newest photo in it
 * when it holds any, as a photo library's map does, and then to each entry's pin and each photo. A cluster pressed
 * zooms into it; a pin or a photo opens it. Nothing of the entries leaves the device: the tile server learns only
 * which part of the world is looked at.
 */

/** Where each place's map was left, by `keep`, while the app stays open, so going back opens it there. */
const left = new Map<string, { center: [number, number]; zoom: number; height: number }>();

export interface MapHighlightPoint {
  id: string;
  lat: number;
  lng: number;
  /** Thumbnail ID for photo/video points so clustered or pins-off hover shows the photo preview instead of a bare dot. */
  thumb?: string;
}

export interface MapHighlight {
  /** Specific point ID to match (photo or entry pin). When set, only that exact pin rings. */
  id?: string;
  /** Card ID to match all pins belonging to an entry (used when hovering a whole entry, never a single photo). */
  cardId?: string;
  /** Exact points to mark with pulsing beacons or photo previews (one for a single photo, one or more for a multi-point entry). */
  at: readonly MapHighlightPoint[];
}

export interface MapViewProps {
  points: readonly MapPoint[];
  /** OpenFreeMap style JSON URL (`resolveMapStyle`). */
  styleUrl: string;
  /** The place this map is of (a space's, or across spaces), to open where it was left. */
  keep: string;
  /** Come back to, as it was left: with as much of it under the list as there was. */
  asLeft?: boolean;
  /** A photo's thumbnail. */
  thumb: (photoId: string) => Promise<string | null>;
  /** The edges of what's in view, each time it settles. */
  onView: (bounds: Bounds) => void;
  onOpen: (point: MapPoint) => void;
  /** Whether the map couldn't be drawn: no connection, most likely. */
  onProblem: (offline: boolean) => void;
  /** Initial center and zoom to open on (overrides saved view and fitBounds, e.g. Show on map). */
  initial?: { lat: number; lng: number; zoom: number } | null;
  /** A place to go to: a city searched for, current location, or `'fit'` to fit every point in view. */
  go?: { key: number; to: 'fit' | { lat: number; lng: number; zoom: number } } | null;
  /** The device's current location, shown as a blue dot once located. */
  you?: { lat: number; lng: number } | null;
  /** The entry or photo currently hovered/focused below the map, highlighted at its exact coordinates. */
  ringed?: MapHighlight | null;
  /** Whether grouped note/photo pins and clusters are drawn over the always-on heat map. */
  pins?: boolean;
}

const asFeatures = (points: readonly MapPoint[]) => ({
  type: 'FeatureCollection' as const,
  features: points.map((p) => ({ type: 'Feature' as const, geometry: { type: 'Point' as const, coordinates: [p.lng, p.lat] }, properties: { id: p.id, kind: p.kind, at: p.at, thumb: p.thumb ?? '' } })),
});

/**
 * The heat map's colors, as a weather map's: from blue where there's least to red at the busiest place in view, which
 * is always all of `heatmap-density` (`heatPeak`). Spaced by how many times less a place has, not how many, as a home
 * can have a thousand times a day trip's.
 */
const HEAT: ExpressionSpecification = [
  'interpolate', ['linear'], ['heatmap-density'],
  0, 'rgba(70,90,255,0)', 0.015, 'rgba(70,90,255,0.7)', 0.05, 'rgba(0,180,255,0.75)', 0.12, 'rgba(20,205,120,0.8)', 0.28, 'rgba(255,225,40,0.85)', 0.55, 'rgba(255,135,20,0.88)', 1, 'rgba(225,20,35,0.92)',
];
/** What entries at one spot count for: less than each alone, or a day trip's few couldn't be seen beside a home's hundreds. */
const HEAT_POWER = 0.5;
/** How far a spot's heat reaches, in pixels, by zoom. */
const HEAT_RADIUS = [[0, 12], [5, 20], [11, 34], [16, 44]];
function heatRadius(zoom: number): number {
  const to = HEAT_RADIUS.findIndex(([z]) => z >= zoom);
  if (to <= 0) return HEAT_RADIUS.at(to)![1];
  const [[z0, r0], [z1, r1]] = [HEAT_RADIUS[to - 1], HEAT_RADIUS[to]];
  return r0 + ((zoom - z0) / (z1 - z0)) * (r1 - r0);
}
/** Softer near the streets, whose names it covers. The same with pins or without, so Pins changes only the pins. */
const HEAT_OPACITY: ExpressionSpecification = ['interpolate', ['linear'], ['zoom'], 0, 0.88, 10, 0.8, 15, 0.65];

function addLayers(map: MapLibre, points: readonly MapPoint[]) {
  const data = asFeatures(points);
  // Entries at nearly one spot are drawn as one that counts for more: a thousand drawn each would end in a hard edge.
  if (!map.getSource('heat')) map.addSource('heat', { type: 'geojson', data, cluster: true, clusterRadius: 8, clusterMaxZoom: 16 });
  if (!map.getSource('points'))
    map.addSource('points', {
      type: 'geojson',
      data,
      cluster: true,
      clusterRadius: 56,
      clusterMaxZoom: 17,
      clusterProperties: {
        photos: ['+', ['case', ['all', ['==', ['get', 'kind'], 'photo'], ['!=', ['get', 'thumb'], '']], 1, 0]],
      },
    });
  if (!map.getLayer('heat'))
    map.addLayer({
      id: 'heat',
      type: 'heatmap',
      source: 'heat',
      paint: {
        'heatmap-weight': ['^', ['coalesce', ['get', 'point_count'], 1], HEAT_POWER],
        'heatmap-intensity': 0,
        'heatmap-intensity-transition': { duration: 250, delay: 0 },
        'heatmap-radius': ['interpolate', ['linear'], ['zoom'], ...HEAT_RADIUS.flat()] as unknown as ExpressionSpecification,
        'heatmap-opacity': HEAT_OPACITY,
        'heatmap-color': HEAT,
      },
    });
  // Unseen: it has the clusters' tiles loaded, for the markers drawn over them.
  if (!map.getLayer('points')) map.addLayer({ id: 'points', type: 'circle', source: 'points', paint: { 'circle-radius': 1, 'circle-opacity': 0 } });
}

/** Stable fingerprint of visible map geometry & thumbnails so unrelated re-renders/syncs never reset markers. */
function pointsKey(points: readonly MapPoint[]): string {
  let out = `${points.length}:`;
  for (const p of points) out += `${p.id},${p.lat},${p.lng},${p.thumb ?? ''};`;
  return out;
}

/**
 * The last address of each thumbnail, so markers paint at once on pan and zoom without flashing blank. An address is
 * let go once enough others are shown, or its space locks, so each is asked for again too, and put right if it changed.
 */
const MAX_THUMB_CACHE = 256;
const thumbCache = new Map<string, string>();
let thumbCacheAccount = '';

/** Purges cached thumbnail URLs and last-visited map coordinates (used on vault lock and account switch). */
export function clearMapViewCaches() {
  thumbCache.clear();
  left.clear();
}

function cacheThumb(id: string, url: string) {
  thumbCache.delete(id);
  thumbCache.set(id, url);
  while (thumbCache.size > MAX_THUMB_CACHE) {
    const oldest = thumbCache.keys().next().value;
    if (oldest !== undefined) thumbCache.delete(oldest);
  }
}

export default function MapView({ points, styleUrl, keep, asLeft = false, thumb, onView, onOpen, onProblem, initial = null, go, you = null, ringed = null, pins = true }: MapViewProps) {
  const box = useRef<HTMLDivElement>(null);
  const mapRef = useRef<MapLibre | null>(null);
  const meMarker = useRef<Marker | null>(null);
  const liveMarkers = useRef<Map<string, Marker>>(new Map());
  const hoverMarkers = useRef<{ marker: Marker; el: HTMLElement }[]>([]);
  const latest = useRef({ points, thumb, onView, onOpen, onProblem, initial, ringed, pins, you });
  latest.current = { points, thumb, onView, onOpen, onProblem, initial, ringed, pins, you };
  const byId = useRef(new Map<string, MapPoint>());
  byId.current = new Map(points.map((p) => [p.id, p]));
  const markers = useRef(new Map<string, { marker: Marker; el: HTMLElement }>());
  const style = useRef(styleUrl);
  const lastPointsKey = useRef(pointsKey(points));
  const dataGen = useRef(0);
  const settle = useRef<() => void>(() => undefined);
  const firstFit = useRef(!initial && !left.has(keep) && !points.length);

  // Made once; the style changes with the theme, the points with the filters.
  useEffect(() => {
    if (!box.current) return;
    const accountPrefix = keep.split('|')[0] ?? '';
    if (accountPrefix !== thumbCacheAccount) {
      clearMapViewCaches();
      thumbCacheAccount = accountPrefix;
    }
    const onLock = () => clearMapViewCaches();
    window.addEventListener(BEFORE_LOCK_EVENT, onLock);
    lastPointsKey.current = pointsKey(latest.current.points);
    const start = latest.current.initial;
    const map_kept = left.get(keep);
    const around = boundsOf(latest.current.points);
    firstFit.current = !start && !map_kept && !latest.current.points.length;
    // The map can be taller than what shows of it, its stage, which the list slides over (`MapGrip`): see `fit` below.
    const el = box.current;
    const stage = el.parentElement!;
    let tall = Math.max(1, stage.clientHeight, asLeft && map_kept ? map_kept.height : 0);
    el.style.height = `${tall}px`;
    let map: MapLibre;
    try {
      map = new maplibregl.Map({
        container: box.current,
        style: style.current,
        ...(start
          ? { center: [start.lng, start.lat] as [number, number], zoom: start.zoom }
          : map_kept
            ? { center: map_kept.center, zoom: map_kept.zoom }
            : around
              ? { bounds: around, fitBoundsOptions: { padding: 64, maxZoom: 13 } }
              : { center: [10, 30], zoom: 1 }),
        // GeoNames, which names the places listed beside it (`placeNames`), is credited in Settings, Appearance, Map.
        attributionControl: { compact: true },
        dragRotate: false,
        pitchWithRotate: false,
        touchPitch: false,
        renderWorldCopies: true,
      });
    } catch {
      latest.current.onProblem(true);
      return;
    }
    map.touchZoomRotate.disableRotation();
    // On a phone the credits start behind their ⓘ, which OpenStreetMap allows on a small screen: written out, they'd run under
    // the buttons. MapLibre opens them only when it's the one to make them compact.
    if (map.getContainer().clientWidth < 600) map.getContainer().querySelector('.maplibregl-ctrl-attrib')?.classList.add('maplibregl-compact');
    map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'top-right');
    mapRef.current = map;
    const redraw = () => void map.redraw();
    beforeSnapshot.add(redraw);

    const report = () => {
      const b = map.getBounds();
      const center = map.getCenter();
      left.set(keep, { center: [center.lng, center.lat], zoom: map.getZoom(), height: tall });
      latest.current.onView([b.getWest(), b.getSouth(), b.getEast(), b.getNorth()]);
    };

    /** Sets the heat map's red to the busiest place in view. */
    let heat = 0;
    const scaleHeat = () => {
      if (!map.getLayer('heat') || !map.isSourceLoaded('heat')) return;
      // A spot near a tile's edge is in both tiles.
      const spots = new Map<string, HeatSpot>();
      for (const f of map.querySourceFeatures('heat')) {
        const [lng, lat] = (f.geometry as { coordinates: [number, number] }).coordinates;
        const { x, y } = map.project([lng, lat]);
        spots.set(`${Math.round(x)},${Math.round(y)}`, { x, y, weight: ((f.properties.point_count as number | undefined) ?? 1) ** HEAT_POWER });
      }
      const width = el.clientWidth;
      const shown = Math.min(tall, stage.clientHeight) || tall;
      const peak = heatPeak([...spots.values()], heatRadius(map.getZoom()), (s) => s.x >= 0 && s.x <= width && s.y >= 0 && s.y <= shown);
      if (!peak || Math.abs(1 / peak / heat - 1) < 0.02) return;
      heat = 1 / peak;
      map.setPaintProperty('heat', 'heatmap-intensity', heat);
    };
    let heatTimer: ReturnType<typeof setTimeout> | undefined;
    const scheduleHeat = () => {
      heatTimer ??= setTimeout(() => {
        heatTimer = undefined;
        scaleHeat();
      }, 120);
    };

    /**
     * Makes the map as tall as given, its top edge staying where it is. The list sliding over it leaves it as tall as
     * it was, so nothing on it moves and the list stays the same; it's made as short as what shows once it's next
     * touched or sent somewhere (`settle`), before it moves, so what it's centered on and lists is what's seen.
     */
    let quiet = false;
    let told: ReturnType<typeof setTimeout> | undefined;
    const fit = (height: number) => {
      const center = map.unproject([map.project(map.getCenter()).x, height / 2]);
      tall = height;
      el.style.height = `${height}px`;
      quiet = true;
      map.resize();
      map.jumpTo({ center });
      quiet = false;
      // Once it's stopped changing: the list is drawn again with it.
      clearTimeout(told);
      told = setTimeout(report, 150);
    };
    const markCovered = () => el.style.setProperty('--covered', `${Math.max(0, tall - stage.clientHeight)}px`);
    settle.current = () => {
      if (stage.clientHeight && stage.clientHeight !== tall) fit(stage.clientHeight);
      markCovered();
    };
    const touched = () => settle.current();
    for (const type of ['pointerdown', 'wheel', 'keydown']) el.addEventListener(type, touched, { capture: true, passive: true });

    let drawFrame = 0;
    const resolveThumb = (id: string, apply: (url: string | null) => void) => {
      const cached = thumbCache.get(id);
      if (cached) apply(cached);
      void latest.current.thumb(id).then(
        (url) => {
          if (!url) {
            thumbCache.delete(id);
            if (cached) apply(null);
            return;
          }
          cacheThumb(id, url);
          if (url !== cached) apply(url);
        },
        () => {
          thumbCache.delete(id);
          if (cached) apply(null);
        },
      );
    };

    /** The markers for what's shown now: clusters and points, reconciled atomically without blank flash frames. */
    const drawMarkers = () => {
      if (!map.getSource('points') || !map.isSourceLoaded('points')) return;
      const features = map.querySourceFeatures('points');
      // Avoid wiping existing markers during a mid-tile-swap frame when the map is still loading GeoJSON tiles.
      if (!features.length && latest.current.points.length > 0 && !map.areTilesLoaded()) return;
      const source = map.getSource('points') as GeoJSONSource;
      const gen = dataGen.current;
      const z = Math.floor(map.getZoom());
      const seen = new Set<string>();
      // Only `isConnected`, not the data gen: point markers outlive a gen (their key has none), so a gen check would
      // leave a reused point's photo unapplied, while a stale cluster's marker is removed and so disconnected anyway.
      const applyThumb = (el: HTMLElement, thumbId: string) => {
        resolveThumb(thumbId, (url) => {
          if (!el.isConnected) return;
          if (url) applyPinImage(el, thumbId, url);
          else clearPinImage(el);
        });
      };
      for (const f of features) {
        const props = f.properties as { cluster?: boolean; cluster_id?: number; point_count?: number; photos?: number; id?: string; kind?: string };
        const [lng, lat] = (f.geometry as { coordinates: number[] }).coordinates;
        const point = props.cluster ? undefined : byId.current.get(props.id!);
        const key = props.cluster ? `g${gen}:c${props.cluster_id}@${z}` : `p${props.id}:${point?.thumb ?? ''}`;
        if (seen.has(key)) continue;
        seen.add(key);
        if (markers.current.has(key)) continue;
        const el = document.createElement('button');
        el.type = 'button';
        if (props.cluster) {
          const count = props.point_count ?? 0;
          el.className = 'map-pin map-pin--cluster';
          el.setAttribute('aria-label', `${count} here: zoom in`);
          el.innerHTML = `<span class="map-pin__count">${count >= 1000 ? `${Math.round(count / 100) / 10}k` : count}</span>`;
          el.style.setProperty('--size', `${Math.min(64, 34 + Math.log2(count) * 4)}px`);
          if (props.photos) {
            // Apply `.has-photo` only once a real thumbnail image decodes on a still-mounted cluster marker,
            // so posterless videos or slow/failed loads stay a clean count circle instead of a blank square.
            void source.getClusterLeaves(props.cluster_id!, Math.min(count, 200), 0).then((leaves) => {
              if (gen !== dataGen.current || !el.isConnected) return;
              const newestThumb = newestPhotoThumb(leaves);
              if (newestThumb) applyThumb(el, newestThumb);
            }, () => undefined);
          }
          el.addEventListener('click', (e) => {
            e.stopPropagation();
            void source.getClusterExpansionZoom(props.cluster_id!).then(
              (zoom) => {
                if (mapRef.current !== map) return;
                map.easeTo({ center: [lng, lat], zoom: Math.min(zoom + 0.5, 18) });
              },
              () => undefined,
            );
          });
        } else {
          el.className = `map-pin map-pin--${props.kind}`;
          el.dataset.point = props.id;
          if (point) el.dataset.card = point.card.id;
          el.setAttribute('aria-label', point?.video ? 'Video: open' : props.kind === 'photo' ? 'Photo: open' : 'Entry: open');
          if (props.kind === 'photo') {
            el.innerHTML = `<span class="map-pin__fallback" aria-hidden="true">${FALLBACK_PIN_ICON}</span>`;
          }
          el.addEventListener('click', (e) => {
            e.stopPropagation();
            const now = byId.current.get(props.id!) ?? point;
            if (now) latest.current.onOpen(now);
          });
        }
        const marker = new maplibregl.Marker({ element: el, anchor: props.kind === 'entry' ? 'bottom' : 'center' }).setLngLat([lng, lat]).addTo(map);
        markers.current.set(key, { marker, el });
        // Resolve after `.addTo(map)` so synchronous `thumbCache` hits see `el.isConnected === true`.
        if (point?.thumb) applyThumb(el, point.thumb);
      }
      for (const [key, { marker }] of markers.current) {
        if (seen.has(key)) continue;
        marker.remove();
        markers.current.delete(key);
      }
      ring();
    };
    const scheduleMarkers = () => {
      if (drawFrame) return;
      drawFrame = requestAnimationFrame(() => {
        drawFrame = 0;
        drawMarkers();
      });
    };

    map.on('style.load', () => {
      dataGen.current += 1;
      addLayers(map, latest.current.points);
      heat = 0;
      scheduleHeat();
      scheduleMarkers();
    });
    map.on('load', () => {
      latest.current.onProblem(false);
      // Its credits folded to the (i), as a map's are, rather than open over it.
      box.current?.querySelector('.maplibregl-compact-show')?.classList.remove('maplibregl-compact-show');
      report();
      scheduleMarkers();
    });
    map.on('moveend', () => {
      if (!quiet) report();
      scheduleMarkers();
    });
    map.on('move', scheduleHeat);
    map.on('idle', () => {
      scaleHeat();
      scheduleMarkers();
    });
    map.on('sourcedata', (e: { sourceId?: string; isSourceLoaded?: boolean }) => {
      if (e.sourceId === 'points' && e.isSourceLoaded) scheduleMarkers();
      if (e.sourceId === 'heat' && e.isSourceLoaded) scheduleHeat();
    });
    map.on('error', (event) => {
      const e = event as unknown as { error?: Error & { status?: number } };
      // The style or the tiles not reached: offline, or the server down. The list still works.
      const status = e.error?.status;
      const fatalStatus = typeof status === 'number' && (status >= 500 || status === 429 || status === 403 || (!map.isStyleLoaded() && status >= 400));
      if (!navigator.onLine || status === 0 || fatalStatus || /fetch|network|load/i.test(String(e.error?.message))) latest.current.onProblem(true);
    });
    // Back online, the style and tiles are asked for again.
    const online = () => {
      latest.current.onProblem(false);
      map.setStyle(style.current, { diff: false });
    };
    window.addEventListener('online', online);
    let wide = stage.clientWidth;
    const resize = new ResizeObserver(() => {
      if (stage.clientWidth !== wide) {
        wide = stage.clientWidth;
        map.resize();
      }
      if (stage.clientHeight > tall) fit(stage.clientHeight);
      markCovered();
    });
    resize.observe(stage);
    if (latest.current.you) {
      const el = document.createElement('div');
      el.className = 'map-me';
      el.setAttribute('aria-label', 'Your current location');
      meMarker.current = new maplibregl.Marker({ element: el, anchor: 'center' }).setLngLat([latest.current.you.lng, latest.current.you.lat]).addTo(map);
    }
    return () => {
      cancelAnimationFrame(drawFrame);
      clearTimeout(heatTimer);
      clearTimeout(told);
      settle.current = () => undefined;
      for (const type of ['pointerdown', 'wheel', 'keydown']) el.removeEventListener(type, touched, { capture: true });
      window.removeEventListener('online', online);
      window.removeEventListener(BEFORE_LOCK_EVENT, onLock);
      resize.disconnect();
      for (const { marker } of markers.current.values()) marker.remove();
      markers.current.clear();
      meMarker.current?.remove();
      meMarker.current = null;
      for (const m of liveMarkers.current.values()) m.remove();
      liveMarkers.current.clear();
      for (const { marker } of hoverMarkers.current) marker.remove();
      hoverMarkers.current = [];
      beforeSnapshot.delete(redraw);
      map.remove();
      mapRef.current = null;
    };
    // The map is made once per place; what changes is passed on below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [keep]);

  // Map style changes live when the user picks a theme or toggles light/dark.
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    if (styleUrl === style.current) return;
    style.current = styleUrl;
    map.setStyle(styleUrl, { diff: false });
  }, [styleUrl]);

  // The filters' points, in place of the last: skipped when geometry/thumbs are unchanged, and reconciled atomically on tile load.
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    const nextKey = pointsKey(points);
    if (nextKey === lastPointsKey.current) return;
    lastPointsKey.current = nextKey;
    dataGen.current += 1;
    const data = asFeatures(points);
    (map.getSource('heat') as GeoJSONSource | undefined)?.setData(data);
    (map.getSource('points') as GeoJSONSource | undefined)?.setData(data);
    if (!points.length) {
      for (const { marker } of markers.current.values()) marker.remove();
      markers.current.clear();
    }
    // Opened before the entries had come (a first sync): fitted once they come.
    if (firstFit.current && points.length) {
      firstFit.current = false;
      const b = boundsOf(points);
      if (b) map.fitBounds(b, { padding: 64, maxZoom: 13, duration: 0 });
    }
  }, [points]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !go) return;
    firstFit.current = false;
    settle.current();
    if (go.to === 'fit') {
      const b = boundsOf(latest.current.points);
      if (b) map.fitBounds(b, { padding: 64, maxZoom: 13 });
      else map.easeTo({ center: [10, 30], zoom: 1 });
    } else map.flyTo({ center: [go.to.lng, go.to.lat], zoom: go.to.zoom, maxDuration: 2500 });
  }, [go]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    if (!you) {
      meMarker.current?.remove();
      meMarker.current = null;
      return;
    }
    if (!meMarker.current) {
      const el = document.createElement('div');
      el.className = 'map-me';
      el.setAttribute('aria-label', 'Your current location');
      meMarker.current = new maplibregl.Marker({ element: el, anchor: 'center' }).setLngLat([you.lng, you.lat]).addTo(map);
    } else {
      meMarker.current.setLngLat([you.lng, you.lat]);
    }
  }, [you]);

  // Active live-location shares rendered as pulsing green markers on the map.
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    const livePts = points.filter((p) => p.live);
    const keepLive = new Set(livePts.map((p) => p.id));
    for (const [id, marker] of liveMarkers.current.entries()) {
      if (!keepLive.has(id)) {
        marker.remove();
        liveMarkers.current.delete(id);
      }
    }
    for (const p of livePts) {
      const existing = liveMarkers.current.get(p.id);
      if (existing) {
        existing.setLngLat([p.lng, p.lat]);
      } else {
        const el = document.createElement('button');
        el.type = 'button';
        el.className = 'map-live-pin';
        el.setAttribute('aria-label', `${p.card.author?.name || 'Live'} location`);
        el.title = `${p.card.author?.name || 'Live'} · Live location`;
        el.onclick = (e) => {
          e.stopPropagation();
          const fresh = latest.current.points.find((pt) => pt.id === p.id) ?? p;
          latest.current.onOpen(fresh);
        };
        const marker = new maplibregl.Marker({ element: el, anchor: 'center' }).setLngLat([p.lng, p.lat]).addTo(map);
        liveMarkers.current.set(p.id, marker);
      }
    }
  }, [points, keep]);

  /** Highlights the hovered entry/photo on the map: rings matching pin(s) if unclustered and pops a pulsing photo preview (or entry beacon) when clustered or Pins are off. */
  const ring = () => {
    const h = latest.current.ringed;
    const pinsVisible = latest.current.pins;
    const visibleRingedIds = new Set<string>();
    for (const { el } of markers.current.values()) {
      const match = !!h && (h.id ? el.dataset.point === h.id : !!h.cardId && el.dataset.card === h.cardId);
      el.classList.toggle('is-ringed', match);
      if (match && pinsVisible && el.dataset.point) visibleRingedIds.add(el.dataset.point);
    }
    const map = mapRef.current;
    if (!map) return;
    const coords = h?.at ?? [];
    while (hoverMarkers.current.length > coords.length) {
      hoverMarkers.current.pop()?.marker.remove();
    }
    for (let i = 0; i < coords.length; i++) {
      const { id, lng, lat, thumb: thumbId } = coords[i];
      let entry = hoverMarkers.current[i];
      if (!entry) {
        const el = document.createElement('div');
        el.className = 'map-hover-ring';
        el.setAttribute('aria-hidden', 'true');
        const marker = new maplibregl.Marker({ element: el, anchor: 'center' }).setLngLat([lng, lat]).addTo(map);
        entry = { marker, el };
        hoverMarkers.current.push(entry);
      } else {
        entry.marker.setLngLat([lng, lat]);
      }
      const { el } = entry;
      const showPhoto = !!thumbId && !visibleRingedIds.has(id);
      if (showPhoto) {
        if (el.dataset.thumb !== thumbId) {
          el.dataset.thumb = thumbId;
          clearPinImage(el);
          const cached = thumbCache.get(thumbId);
          if (cached) applyPinImage(el, thumbId, cached);
          void latest.current.thumb(thumbId).then(
            (url) => {
              if (!url) {
                thumbCache.delete(thumbId);
                if (el.dataset.thumb === thumbId) clearPinImage(el);
                return;
              }
              cacheThumb(thumbId, url);
              if (el.dataset.thumb === thumbId && (url !== cached || !el.classList.contains('has-photo'))) applyPinImage(el, thumbId, url);
            },
            () => {
              thumbCache.delete(thumbId);
              if (el.dataset.thumb === thumbId) clearPinImage(el);
            },
          );
        }
      } else {
        delete el.dataset.thumb;
        clearPinImage(el);
      }
    }
  };
  useEffect(ring, [ringed, pins, keep]);

  return <div ref={box} className={`map-view__map${pins ? '' : ' is-pins-hidden'}`} />;
}

interface ClusterLeafProps {
  kind?: string;
  at?: number;
  thumb?: string;
}

const FALLBACK_PIN_ICON =
  '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 21s-6-5.3-6-10a6 6 0 1 1 12 0c0 4.7-6 10-6 10Z"/><circle cx="12" cy="11" r="2.2"/></svg>';

function newestPhotoThumb(leaves: ReadonlyArray<{ properties?: unknown }>): string {
  let newestThumb = '';
  let newestAt = -Infinity;
  for (const leaf of leaves) {
    const lp = leaf.properties as ClusterLeafProps | undefined;
    if (lp?.kind === 'photo' && lp.thumb && (lp.at ?? 0) > newestAt) {
      newestAt = lp.at ?? 0;
      newestThumb = lp.thumb;
    }
  }
  return newestThumb;
}

function clearPinImage(el: HTMLElement) {
  delete el.dataset.thumbUrl;
  el.classList.remove('has-photo');
  const img = el.querySelector<HTMLImageElement>(':scope > .map-pin__img');
  if (img) {
    img.onload = null;
    img.onerror = null;
    img.remove();
  }
}

function applyPinImage(el: HTMLElement, thumbId: string, url: string) {
  if (el.dataset.thumbUrl === url && el.classList.contains('has-photo')) return;
  el.dataset.thumbUrl = url;
  let img = el.querySelector<HTMLImageElement>(':scope > .map-pin__img');
  if (!img) {
    img = document.createElement('img');
    img.className = 'map-pin__img';
    img.alt = '';
    img.decoding = 'async';
    el.prepend(img);
  }
  const activeImg = img;
  const onLoad = () => {
    if (!el.isConnected || !activeImg.isConnected || el.dataset.thumbUrl !== url) return;
    if (activeImg.naturalWidth > 0) el.classList.add('has-photo');
    else onError();
  };
  const onError = () => {
    if (!el.isConnected || !activeImg.isConnected || el.dataset.thumbUrl !== url) return;
    if (thumbCache.get(thumbId) === url) thumbCache.delete(thumbId);
    clearPinImage(el);
  };
  activeImg.onload = onLoad;
  activeImg.onerror = onError;
  if (activeImg.getAttribute('src') !== url) {
    el.classList.remove('has-photo');
    activeImg.src = url;
  }
  if (activeImg.complete && activeImg.naturalWidth > 0) onLoad();
}
