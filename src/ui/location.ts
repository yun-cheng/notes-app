import type { CardLocation } from '../domain/types';
import { useSyncExternalStore } from 'react';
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

/** A space's own choice on this device, Add location being on or off there whatever the default (since 2026-12-05). */
export type PlaceChoice = 'on' | 'off';
const CHOICES = 'notes-app:place-by-space';
let choicesAccountId: string | null = null;
const choicesKey = (accountId: string | null) => (accountId ? `${CHOICES}:${accountId}` : CHOICES);
let choices: Record<string, PlaceChoice> = readChoices(null);
const choiceListeners = new Set<() => void>();

function readChoices(accountId: string | null): Record<string, PlaceChoice> {
  try {
    const raw = JSON.parse(localStorage.getItem(choicesKey(accountId)) ?? '{}') as Record<string, unknown>;
    return Object.fromEntries(Object.entries(raw).filter((e): e is [string, PlaceChoice] => e[1] === 'on' || e[1] === 'off'));
  } catch {
    return {};
  }
}

export function setPlaceChoicesAccount(accountId: string | null) {
  choicesAccountId = accountId;
  lastPlace = null;
  choices = readChoices(accountId);
  choiceListeners.forEach((l) => l());
}

export function forgetPlaceChoices(accountId: string) {
  if (choicesAccountId === accountId) {
    lastPlace = null;
    choices = {};
    choiceListeners.forEach((l) => l());
  }
  try {
    localStorage.removeItem(`${CHOICES}:${accountId}`);
    localStorage.removeItem(CHOICES);
  } catch {
    // Ignore storage errors.
  }
}

/** The spaces with a choice of their own on this device, by ID. */
export const placeChoices = (): Readonly<Record<string, PlaceChoice>> => choices;

/** Gives a space its own choice, or (null) sets it back to the default. */
export function setPlaceChoice(vaultId: string, choice: PlaceChoice | null) {
  const next = { ...choices };
  if (choice) next[vaultId] = choice;
  else delete next[vaultId];
  choices = next;
  try {
    localStorage.setItem(choicesKey(choicesAccountId), JSON.stringify(next));
  } catch {
    // Kept for this visit.
  }
  choiceListeners.forEach((l) => l());
}

export function usePlaceChoices(): Readonly<Record<string, PlaceChoice>> {
  return useSyncExternalStore(
    (l) => (choiceListeners.add(l), () => choiceListeners.delete(l)),
    () => choices,
  );
}

/** Whether entries written into `vaultId` on this device get where it is: its own choice, else the default. */
export function placeWanted(vaultId: string | undefined): boolean {
  const own = vaultId ? choices[vaultId] : undefined;
  return (own ?? getDisplayPrefs().addPlace) === 'on';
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
 * With Add location on for the space written into (`placeWanted`), finds where the device is ahead of writing, as the
 * box is opened, so an entry is saved at once with it. Nothing when it's off there.
 */
export function warmPlace(vaultId: string | undefined) {
  if (!placeWanted(vaultId)) return;
  if (!lastPlace || Date.now() - lastPlace.at > FRESH / 2) void findPlace();
}

/**
 * Where an entry being saved is written, for a space with Add location on (`placeWanted`): the place found in the last
 * ten minutes, or one asked for now, waited for a moment at most, so saving never hangs on it; nothing when it's
 * refused or slow.
 */
export async function placeForNewEntry(): Promise<CardLocation | undefined> {
  if (lastPlace && Date.now() - lastPlace.at < FRESH) return lastPlace.place;
  return Promise.race([findPlace(), new Promise<undefined>((done) => setTimeout(() => done(undefined), WAIT))]);
}

/** The place found in the last ten minutes, with Add location on, for an entry made at once (New note). */
export function placeNow(vaultId: string | undefined): CardLocation | undefined {
  if (!placeWanted(vaultId) || !lastPlace || Date.now() - lastPlace.at >= FRESH) return undefined;
  return lastPlace.place;
}

/** With Add location on, where the device is, asked for now and waited for: for a note already made without it. */
export async function placeSoon(vaultId: string | undefined): Promise<CardLocation | undefined> {
  return placeWanted(vaultId) ? findPlace() : undefined;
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
