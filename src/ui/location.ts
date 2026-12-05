import type { CardLocation } from '../domain/types';
import { getDisplayPrefs } from './displayPrefs';

/** Reads the device's current coordinates via the browser's Geolocation API (works offline with GPS/OS location). */
export function getCurrentLocation(): Promise<CardLocation> {
  return new Promise((resolve, reject) => {
    if (typeof navigator === 'undefined' || !navigator.geolocation) {
      reject(new Error('Location is not available in this browser.'));
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (pos) => resolve({ lat: Number(pos.coords.latitude.toFixed(6)), lng: Number(pos.coords.longitude.toFixed(6)) }),
      (err) => {
        if (err.code === err.PERMISSION_DENIED) reject(new Error('Location access was denied. Allow it in your browser settings.'));
        else if (err.code === err.TIMEOUT) reject(new Error('Could not get your location in time. Try again.'));
        else reject(new Error('Could not determine your current location.'));
      },
      { enableHighAccuracy: true, timeout: 10_000, maximumAge: 60_000 },
    );
  });
}

/** Where this device was last found, and when, for entries written soon after (`placeForNewEntry`). */
let lastPlace: { at: number; place: CardLocation } | null = null;
let finding: Promise<CardLocation | undefined> | null = null;
/** A place this recent is where an entry is written. */
const FRESH = 10 * 60_000;
/** How long saving waits for a place it has to ask for, before writing the entry without one. */
const WAIT = 2_000;

/** Asks where the device is, keeping it for the next entry; nothing when it can't say. One question at a time. */
function findPlace(): Promise<CardLocation | undefined> {
  finding ??= getCurrentLocation()
    .then((place) => ((lastPlace = { at: Date.now(), place }), place))
    .catch(() => undefined)
    .finally(() => (finding = null));
  return finding;
}

/**
 * With Add location on (Settings, Writing), finds where the device is ahead of writing, as the box is opened, so an
 * entry is saved at once with it. Nothing when it's off.
 */
export function warmPlace() {
  if (getDisplayPrefs().addPlace !== 'on') return;
  if (!lastPlace || Date.now() - lastPlace.at > FRESH / 2) void findPlace();
}

/**
 * Where a new entry is written, with Add location on: the place found in the last ten minutes, or one asked for now,
 * waited for a moment at most, so saving never hangs on it; nothing when it's off, refused or slow.
 */
export async function placeForNewEntry(): Promise<CardLocation | undefined> {
  if (getDisplayPrefs().addPlace !== 'on') return undefined;
  if (lastPlace && Date.now() - lastPlace.at < FRESH) return lastPlace.place;
  return Promise.race([findPlace(), new Promise<undefined>((done) => setTimeout(() => done(undefined), WAIT))]);
}

/** The place found in the last ten minutes, with Add location on, for an entry made at once (New note). */
export function placeNow(): CardLocation | undefined {
  if (getDisplayPrefs().addPlace !== 'on' || !lastPlace || Date.now() - lastPlace.at >= FRESH) return undefined;
  return lastPlace.place;
}

/** With Add location on, where the device is, asked for now and waited for: for a note already made without it. */
export async function placeSoon(): Promise<CardLocation | undefined> {
  return getDisplayPrefs().addPlace === 'on' ? findPlace() : undefined;
}

/** Turning Add location on asks the browser for leave now, rather than at the next entry: false when it's refused. */
export async function askForPlace(): Promise<boolean> {
  try {
    lastPlace = { at: Date.now(), place: await getCurrentLocation() };
    return true;
  } catch {
    return false;
  }
}
