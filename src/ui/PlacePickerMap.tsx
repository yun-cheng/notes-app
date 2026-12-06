import { useEffect, useRef } from 'react';
import * as maplibregl from 'maplibre-gl';
import type { Map as MapLibre, Marker } from 'maplibre-gl';
import '../../node_modules/maplibre-gl/dist/maplibre-gl.css';
import workerUrl from '../../node_modules/maplibre-gl/dist/maplibre-gl-worker.mjs?url';

maplibregl.setWorkerUrl(workerUrl);

/**
 * The map in the place picker (`PlacePicker`): a pin where the place is, moved by pressing the map or dragging it.
 * `go` moves the view (a town picked, the device's place found), with the pin.
 */
export default function PlacePickerMap({ at, styleUrl, go, onPick, onProblem }: { at: { lat: number; lng: number } | null; styleUrl: string; go: { key: number; lat: number; lng: number; zoom: number } | null; onPick: (at: { lat: number; lng: number }) => void; onProblem: (offline: boolean) => void }) {
  const box = useRef<HTMLDivElement>(null);
  const mapRef = useRef<MapLibre | null>(null);
  const pin = useRef<Marker | null>(null);
  const style = useRef(styleUrl);
  const latest = useRef({ onPick, onProblem });
  latest.current = { onPick, onProblem };

  const place = (map: MapLibre, to: { lat: number; lng: number }) => {
    if (!pin.current) {
      const el = document.createElement('div');
      el.className = 'map-pin map-pin--entry map-pin--picked';
      pin.current = new maplibregl.Marker({ element: el, anchor: 'bottom', draggable: true }).setLngLat([to.lng, to.lat]).addTo(map);
      pin.current.on('dragend', () => {
        const { lng, lat } = pin.current!.getLngLat();
        latest.current.onPick({ lat, lng });
      });
    } else pin.current.setLngLat([to.lng, to.lat]);
  };

  useEffect(() => {
    if (!box.current) return;
    let map: MapLibre;
    try {
      map = new maplibregl.Map({
        container: box.current,
        style: style.current,
        center: at ? [at.lng, at.lat] : [10, 30],
        zoom: at ? 13 : 1,
        attributionControl: { compact: true },
        dragRotate: false,
        pitchWithRotate: false,
      });
    } catch {
      latest.current.onProblem(true);
      return;
    }
    map.touchZoomRotate.disableRotation();
    map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'top-right');
    mapRef.current = map;
    if (at) place(map, at);
    map.on('load', () => {
      latest.current.onProblem(false);
      box.current?.querySelector('.maplibregl-compact-show')?.classList.remove('maplibregl-compact-show');
    });
    map.on('error', () => {
      if (!navigator.onLine) latest.current.onProblem(true);
    });
    map.on('click', (e) => {
      const to = { lat: e.lngLat.lat, lng: e.lngLat.wrap().lng };
      place(map, to);
      latest.current.onPick(to);
    });
    const resize = new ResizeObserver(() => map.resize());
    resize.observe(box.current);
    return () => {
      resize.disconnect();
      pin.current = null;
      map.remove();
      mapRef.current = null;
    };
    // Made once; moved below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || styleUrl === style.current) return;
    style.current = styleUrl;
    map.setStyle(styleUrl, { diff: false });
  }, [styleUrl]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !go) return;
    place(map, go);
    map.flyTo({ center: [go.lng, go.lat], zoom: go.zoom, maxDuration: 2000 });
  }, [go]);

  return <div ref={box} className="place-picker__map" />;
}
