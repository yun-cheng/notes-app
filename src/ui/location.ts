import type { CardLocation } from '../domain/types';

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
