import type { MapStylePref } from './displayPrefs';

/**
 * OpenFreeMap vector tile styles, all free with no key or account (drawn from OpenStreetMap).
 * `auto` ("Auto (light or dark)") uses Bright in light mode and Fiord ("Night blue") in dark mode — OpenFreeMap's `dark` style
 * has very low contrast between land, water and road labels, whereas Fiord keeps slate-blue land, deep navy water and
 * bright haloed labels readable at every zoom.
 */
export type ConcreteMapStyle = Exclude<MapStylePref, 'auto'>;

export const MAP_STYLE_URLS: Record<ConcreteMapStyle, string> = {
  bright: 'https://tiles.openfreemap.org/styles/bright',
  liberty: 'https://tiles.openfreemap.org/styles/liberty',
  positron: 'https://tiles.openfreemap.org/styles/positron',
  fiord: 'https://tiles.openfreemap.org/styles/fiord',
  dark: 'https://tiles.openfreemap.org/styles/dark',
};

/** Dual-tone swatch (land, water) shown beside each map theme in the Map style menu. */
export const MAP_STYLE_SWATCH: Record<ConcreteMapStyle, readonly [land: string, water: string]> = {
  bright: ['#f8f4f0', '#9cc6df'],
  liberty: ['#ede9df', '#8db4f5'],
  positron: ['#eef0ec', '#bcc3c6'],
  fiord: ['#4c5a7a', '#2f3a54'],
  dark: ['#1e2022', '#0d0e10'],
};

/** The concrete OpenFreeMap style key for a preference and app dark-mode state. */
export function concreteMapStyle(pref: MapStylePref, appDark: boolean): ConcreteMapStyle {
  if (pref !== 'auto') return pref;
  return appDark ? 'fiord' : 'bright';
}

/** The OpenFreeMap style JSON URL to pass to MapLibre. */
export function resolveMapStyle(pref: MapStylePref, appDark: boolean): string {
  return MAP_STYLE_URLS[concreteMapStyle(pref, appDark)];
}

/** Whether the resolved map tiles themselves are a dark palette (independent of the app's UI theme). */
export function isDarkMapStyle(pref: MapStylePref, appDark: boolean): boolean {
  const resolved = concreteMapStyle(pref, appDark);
  return resolved === 'fiord' || resolved === 'dark';
}
