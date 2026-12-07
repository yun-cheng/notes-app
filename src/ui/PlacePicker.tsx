import { lazy, Suspense, useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { locationMapUrl } from '../domain/content';
import { findTowns, townLabel } from '../domain/placeNames';
import type { CardLocation } from '../domain/types';
import { useBackToClose } from './backStack';
import { useDisplayPrefs, useIsDark } from './displayPrefs';
import { Icon } from './Icon';
import { getCurrentLocation } from './location';
import { isDarkMapStyle, resolveMapStyle } from './mapStyles';
import { useGazetteer, usePlaceName } from './placeNames';
import { useToast } from './Toast';
import { useBackdropClose } from './useBackdrop';

const PickerMap = lazy(() => import('./PlacePickerMap'));

/**
 * Where an entry was written, set or moved by hand (since 2026-12-05): for one written before locations were kept, or
 * somewhere else than where it was saved. A map to press or drag a pin on, a town to find and go to, and Use current
 * location; Save keeps the pin, Remove takes the place off. Named on the device as the pin moves (`usePlaceName`).
 */
export function PlacePicker({
  initial,
  onSave,
  onClose,
  title = 'Where it was written',
  prompt = 'Press the map where it was written, or find a town.',
}: {
  initial: CardLocation | null | undefined;
  onSave: (location: CardLocation | null) => void;
  onClose: () => void;
  title?: string;
  prompt?: string;
}) {
  const toast = useToast();
  const backdrop = useBackdropClose(onClose);
  useBackToClose(onClose);
  const prefs = useDisplayPrefs();
  const dark = useIsDark();
  const styleUrl = resolveMapStyle(prefs.mapStyle, dark);
  const mapDark = isDarkMapStyle(prefs.mapStyle, dark);
  const [at, setAt] = useState<{ lat: number; lng: number } | null>(initial ? { lat: initial.lat, lng: initial.lng } : null);
  const [go, setGo] = useState<{ key: number; lat: number; lng: number; zoom: number } | null>(null);
  const [query, setQuery] = useState('');
  const [finding, setFinding] = useState(false);
  const [offline, setOffline] = useState(!navigator.onLine);
  const towns = useGazetteer();
  const found = useMemo(() => (towns && query.trim() ? findTowns(towns, query, 5) : []), [towns, query]);
  const name = usePlaceName(at);
  const moved = !initial || !at || Math.abs(initial.lat - at.lat) > 1e-6 || Math.abs(initial.lng - at.lng) > 1e-6;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopImmediatePropagation();
      onClose();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onClose]);

  const here = async () => {
    setFinding(true);
    try {
      const got = await getCurrentLocation();
      setAt({ lat: got.lat, lng: got.lng });
      setGo({ key: Date.now(), lat: got.lat, lng: got.lng, zoom: 15 });
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Could not get your current location.');
    } finally {
      setFinding(false);
    }
  };

  return createPortal(
    <div className="dialog-backdrop" {...backdrop}>
      <div className="dialog place-picker" role="dialog" aria-modal="true" aria-label={title}>
        <div className="dialog__head">
          <h2>{title}</h2>
          <button type="button" className="icon-btn" aria-label="Close" onClick={onClose}>
            <Icon name="close" size={18} />
          </button>
        </div>
        <div className="place-picker__find">
          <input className="text-input" type="search" placeholder="Find a town or city" aria-label="Find a town or city" value={query} onChange={(e) => setQuery(e.target.value)} />
          {found.length > 0 && (
            <ul className="place-picker__found">
              {found.map((town) => (
                <li key={town.rank}>
                  <button
                    type="button"
                    onClick={() => {
                      setQuery('');
                      setAt({ lat: town.lat, lng: town.lng });
                      setGo({ key: Date.now(), lat: town.lat, lng: town.lng, zoom: 12 });
                    }}
                  >
                    {townLabel(town)}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
        <div className="place-picker__stage" data-map-dark={mapDark ? '1' : '0'}>
          <Suspense fallback={<div className="place-picker__map map-view__loading">Loading the map…</div>}>
            <PickerMap at={at} styleUrl={styleUrl} go={go} onPick={setAt} onProblem={setOffline} />
          </Suspense>
          {offline && <p className="map-view__note">The map needs a connection to draw.</p>}
        </div>
        <p className="prose-note place-picker__name">
          {at ? (
            <>
              {name ?? `${at.lat.toFixed(4)}, ${at.lng.toFixed(4)}`}
              {' · '}
              <a href={locationMapUrl(at)} target="_blank" rel="noreferrer">
                Open in Google Maps
              </a>
            </>
          ) : (
            prompt
          )}
        </p>
        <div className="place-picker__actions">
          <button type="button" className="btn btn--quiet" disabled={finding} onClick={() => void here()}>
            <Icon name="location" size={16} />
            {finding ? 'Finding…' : 'Use current location'}
          </button>
          <span className="note-sheet__spacer" />
          {initial && (
            <button type="button" className="btn btn--quiet" onClick={() => (onSave(null), onClose())}>
              Remove
            </button>
          )}
          <button type="button" className="btn btn--primary" disabled={!at || !moved} onClick={() => (at && onSave({ lat: Math.round(at.lat * 1e6) / 1e6, lng: Math.round(at.lng * 1e6) / 1e6 }), onClose())}>
            Save
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
