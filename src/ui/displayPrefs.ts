import { useEffect, useState, useSyncExternalStore } from 'react';
import type { RailSpacingChoice } from '../domain/rail';
import type { LinkStyle, PhotoStyle, PreviewStyle } from '../domain/types';

export type { LinkStyle, PhotoStyle };

export type Theme = 'system' | 'light' | 'dark';
export type TextSize = 'small' | 'default' | 'large';
export type WeekStart = 'auto' | 'sunday' | 'monday';
export type LockAfter = 'space' | '1' | '5' | '15' | 'leave';
export type AddPlace = 'off' | 'on';
export type PhotoStacksPref = 'on' | 'off';
export type PhotoSearchPref = 'on' | 'off';
export type MapStylePref = 'auto' | 'bright' | 'liberty' | 'positron' | 'fiord' | 'dark';

export interface DisplayPrefs {
  links: LinkStyle;
  photos: PhotoStyle;
  /** How the rail beside a long page spaces its years (`railSpacing`). */
  rail: RailSpacingChoice;
  /** Light or dark, or as the device is set. */
  theme: Theme;
  /** The size of entries' text, in the journal and an open entry. */
  textSize: TextSize;
  /** The first day of the calendar's weeks: as the browser's language has it, or set. */
  weekStart: WeekStart;
  /** How long private spaces stay open with nothing done, or until leaving the space or app. */
  lockAfter: LockAfter;
  /** Whether entries written on this device get where it is (`placeForNewEntry`). Off unless turned on. */
  addPlace: AddPlace;
  /** Whether similar photos taken close together automatically collapse into Photo Stacks on the Photos page. */
  photoStacks: PhotoStacksPref;
  /** Whether photos in non-encrypted spaces are automatically indexed for objects, scenes and text (OCR) search. */
  photoSearch: PhotoSearchPref;
  /** Map tile theme: follows the app theme (Bright / Night blue) or uses a chosen OpenFreeMap style. */
  mapStyle: MapStylePref;
}

export const LINK_STYLES: Record<LinkStyle, string> = { card: 'Cards', compact: 'One line', off: 'Off' };
export const PHOTO_STYLES: Record<PhotoStyle, string> = { large: 'Large', thumbs: 'Thumbnails', off: 'Off' };
export const RAIL_SPACINGS: Record<RailSpacingChoice, string> = { entries: 'By entries', near: 'Nearer years larger' };
export const THEMES: Record<Theme, string> = { system: 'As the device', light: 'Light', dark: 'Dark' };
export const TEXT_SIZES: Record<TextSize, string> = { small: 'Smaller', default: 'Default', large: 'Larger' };
export const WEEK_STARTS: Record<WeekStart, string> = { auto: 'As the language', sunday: 'Sunday', monday: 'Monday' };
export const LOCK_AFTERS: Record<LockAfter, string> = { space: 'Leaving the space', '1': '1 minute', '5': '5 minutes', '15': '15 minutes', leave: 'Leaving the app' };
export const ADD_PLACES: Record<AddPlace, string> = { off: 'Off', on: 'On' };
export const PHOTO_STACKS: Record<PhotoStacksPref, string> = { on: 'On', off: 'Off' };
export const PHOTO_SEARCH: Record<PhotoSearchPref, string> = { on: 'On', off: 'Off' };
export const MAP_STYLES: Record<MapStylePref, string> = {
  auto: 'Auto (light or dark)',
  bright: 'Bright',
  liberty: 'Classic',
  positron: 'Minimal',
  fiord: 'Night blue',
  dark: 'Midnight',
};

const KEY = 'notes-app:display';
const DEFAULTS: DisplayPrefs = { links: 'card', photos: 'thumbs', rail: 'entries', theme: 'system', textSize: 'default', weekStart: 'auto', lockAfter: '5', addPlace: 'off', photoStacks: 'on', photoSearch: 'off', mapStyle: 'auto' };

/** One stored choice, if it's one of `options`, else the default. */
function pick<T extends string>(raw: unknown, options: Record<T, string>, fallback: T): T {
  return typeof raw === 'string' && raw in options ? (raw as T) : fallback;
}

/** Kept on this device only: a phone and a computer may want different looks. Storage can be off; the defaults apply then. */
function read(): DisplayPrefs {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<Record<keyof DisplayPrefs | 'photoScan', unknown>>;
    return {
      links: typeof raw.links === 'string' && raw.links in LINK_STYLES ? (raw.links as LinkStyle) : DEFAULTS.links,
      photos: typeof raw.photos === 'string' && raw.photos in PHOTO_STYLES ? (raw.photos as PhotoStyle) : DEFAULTS.photos,
      rail: typeof raw.rail === 'string' && raw.rail in RAIL_SPACINGS ? (raw.rail as RailSpacingChoice) : DEFAULTS.rail,
      theme: pick(raw.theme, THEMES, DEFAULTS.theme),
      textSize: pick(raw.textSize, TEXT_SIZES, DEFAULTS.textSize),
      weekStart: pick(raw.weekStart, WEEK_STARTS, DEFAULTS.weekStart),
      lockAfter: pick(raw.lockAfter, LOCK_AFTERS, DEFAULTS.lockAfter),
      addPlace: pick(raw.addPlace, ADD_PLACES, DEFAULTS.addPlace),
      photoStacks: pick(raw.photoStacks, PHOTO_STACKS, DEFAULTS.photoStacks),
      // Off until turned on, since 2026-12-08: an "on" kept from before was the default, not a choice (`photoScan` marks one).
      photoSearch: raw.photoScan === '1' ? pick(raw.photoSearch, PHOTO_SEARCH, DEFAULTS.photoSearch) : 'off',
      mapStyle: pick(raw.mapStyle, MAP_STYLES, DEFAULTS.mapStyle),
    };
  } catch {
    return DEFAULTS;
  }
}

let current = typeof window === 'undefined' ? DEFAULTS : read();
const listeners = new Set<() => void>();
const notify = () => {
  applyLook();
  listeners.forEach((l) => l());
};

/** The theme and text size, on the page's root, where the styles read them. */
function applyLook() {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  if (current.theme === 'system') delete root.dataset.theme;
  else root.dataset.theme = current.theme;
  if (current.textSize === 'default') delete root.dataset.textSize;
  else root.dataset.textSize = current.textSize;
  // The browser's own bar, in the page's color: each of the two follows the device unless a theme is picked.
  for (const meta of document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')) {
    meta.dataset.media ??= meta.media;
    meta.media = current.theme === 'system' ? meta.dataset.media : meta.dataset.media.includes(current.theme) ? 'all' : 'not all';
  }
}

/** Whether the page is dark now: as picked, or as the device is. */
export function isDark(): boolean {
  if (current.theme !== 'system') return current.theme === 'dark';
  return typeof window !== 'undefined' && window.matchMedia('(prefers-color-scheme: dark)').matches;
}

/** Reactive dark-mode state, updating when the user changes Theme or the device color scheme changes. */
export function useIsDark(): boolean {
  const [dark, setDark] = useState(isDark);
  useEffect(() => {
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    const update = () => setDark(isDark());
    update();
    media.addEventListener('change', update);
    const off = subscribeDisplayPrefs(update);
    return () => {
      media.removeEventListener('change', update);
      off();
    };
  }, []);
  return dark;
}
applyLook();

/** The choices now, for what isn't drawn (the lock's timer, the calendar's first day). */
export const getDisplayPrefs = () => current;

/** How long private spaces stay open with nothing done, or `null` when locking on leaving the space or app. */
export const lockAfterMs = (prefs: Pick<DisplayPrefs, 'lockAfter'>) =>
  prefs.lockAfter === 'leave' || prefs.lockAfter === 'space' ? null : Number(prefs.lockAfter) * 60_000;

/** Whether private spaces lock immediately when leaving the space or unfocusing the window. */
export const locksOnSpaceLeave = (prefs: Pick<DisplayPrefs, 'lockAfter'>) => prefs.lockAfter === 'space';

if (typeof window !== 'undefined') {
  // Another tab changed them.
  window.addEventListener('storage', (e) => {
    if (e.key !== KEY) return;
    current = read();
    notify();
  });
}

export function setDisplayPrefs(patch: Partial<DisplayPrefs>) {
  current = { ...current, ...patch };
  try {
    localStorage.setItem(KEY, JSON.stringify({ ...current, photoScan: '1' }));
  } catch {
    // Kept for this visit only.
  }
  notify();
}

export const subscribeDisplayPrefs = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

export function useDisplayPrefs(): DisplayPrefs {
  return useSyncExternalStore(subscribeDisplayPrefs, () => current, () => DEFAULTS);
}

/**
 * How one entry's previews show: its own style where it has one, else this device's setting. Values from another
 * app version that this one doesn't know fall back to the setting.
 */
export function previewFor(own: PreviewStyle | undefined, prefs: Pick<DisplayPrefs, 'links' | 'photos'>): Pick<DisplayPrefs, 'links' | 'photos'> {
  const links = own?.links;
  const photos = own?.photos;
  return {
    links: typeof links === 'string' && links in LINK_STYLES ? links : prefs.links,
    photos: typeof photos === 'string' && photos in PHOTO_STYLES ? photos : prefs.photos,
  };
}
