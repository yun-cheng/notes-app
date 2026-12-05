import type { PhotoCamera } from './content';

/**
 * How a photo's details read in its Info panel (since 2026-12-05), as a photo library shows them: when on the
 * camera's own clock, its size, and how it was taken.
 */

/** An exposure as cameras say it: "1/120 s" under a second, "2.5 s" over. */
export function exposureLabel(seconds: number): string {
  if (seconds >= 1) return `${+seconds.toFixed(1)} s`;
  return `1/${Math.round(1 / seconds)} s`;
}

/** "12.2 MP": its pixels in millions, one decimal under 100. */
export function megapixels(width: number, height: number): string {
  const mp = (width * height) / 1e6;
  return `${mp < 100 ? +mp.toFixed(1) : Math.round(mp)} MP`;
}

/** How it was taken, in a line: "ƒ/1.8 · 1/120 s · ISO 50 · 6.9 mm (24 mm)"; empty when the camera said none of it. */
export function exposureLine(camera: PhotoCamera): string {
  const parts: string[] = [];
  if (camera.f) parts.push(`ƒ/${+camera.f.toFixed(1)}`);
  if (camera.exposure) parts.push(exposureLabel(camera.exposure));
  if (camera.iso) parts.push(`ISO ${camera.iso}`);
  if (camera.focal) parts.push(`${+camera.focal.toFixed(1)} mm${camera.focal35 && Math.round(camera.focal35) !== Math.round(camera.focal) ? ` (${camera.focal35} mm)` : ''}`);
  return parts.join(' · ');
}

/**
 * When it was taken, on the camera's clock wherever it was, not this device's: its day ("Friday, May 3, 2024"), its
 * time ("2:22 PM"), and the clock's zone when the camera said it ("GMT+9").
 */
export function takenLabel(taken: string, locale?: string): { day: string; time: string; zone: string | null } {
  const [y, mo, d, h, mi] = taken.match(/\d+/g)!.map(Number);
  const wall = new Date(y, mo - 1, d, h, mi);
  const zone = /([+-])(\d{2}):(\d{2})$/.exec(taken);
  return {
    day: wall.toLocaleDateString(locale, { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' }),
    time: wall.toLocaleTimeString(locale, { hour: 'numeric', minute: '2-digit' }),
    zone: zone ? (zone[2] === '00' && zone[3] === '00' ? 'GMT' : `GMT${zone[1]}${Number(zone[2])}${zone[3] === '00' ? '' : `:${zone[3]}`}`) : null,
  };
}
