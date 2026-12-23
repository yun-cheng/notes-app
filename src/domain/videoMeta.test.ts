import { describe, expect, it } from 'vitest';
import { placeIn, takenAt } from '../photos/exif';
import { clipPlaceBytes, iso6709, movieMeta, readMoov, videoTaken } from './videoMeta';

const ascii = (s: string) => Array.from(s, (c) => c.charCodeAt(0));
const be32 = (n: number) => [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
const box = (type: string, body: number[]) => [...be32(8 + body.length), ...ascii(type), ...body];
const box64 = (type: string, body: number[]) => {
  const total = 16 + body.length;
  return [...be32(1), ...ascii(type), ...be32(Math.floor(total / 2 ** 32)), ...be32(total >>> 0), ...body];
};

describe('videoMeta & EXIF place hardening', () => {
  it('handles 0-degree latitude/longitude, negative DMS arrays, NUL-padded refs, and signed coords without double-negating', () => {
    expect(placeIn({ GPSLatitude: [-33, 52, 7.68], GPSLatitudeRef: '\0S ', GPSLongitude: [151, 12, 33.48], GPSLongitudeRef: 'E\0' })).toEqual({
      lat: -33.8688,
      lng: 151.2093,
    });
    expect(placeIn({ GPSLatitude: 0, GPSLatitudeRef: 'N', GPSLongitude: 10.5, GPSLongitudeRef: 'W' })).toEqual({
      lat: 0,
      lng: -10.5,
    });
    expect(placeIn({ GPSLatitude: 0, GPSLatitudeRef: 'S', GPSLongitude: 0, GPSLongitudeRef: 'W' })).toBeUndefined();
    expect(takenAt('2026:02:30 12:00:00')).toBeUndefined();
    expect(takenAt('2026:05:03 14:22:10', '+09:00')).toBe('2026-05-03T14:22:10+09:00');
  });

  it('parses 64-bit extended moov boxes and ignores out-of-range mvhd v1 timestamps without throwing RangeError', async () => {
    const where = '+00.0000-078.4678/';
    const mvhdHuge = box('mvhd', [1, 0, 0, 0, 0x00, 0x10, 0x00, 0x00, 0, 0, 0, 0, 0, 0, 0, 0]);
    const xyz = box('\u00a9xyz', [0, where.length, 0, 0, ...ascii(where)]);
    const moov = box64('moov', [...mvhdHuge, ...box('udta', xyz)]);
    const file = new Uint8Array([...box('ftyp', ascii('mp42')), ...moov]);

    const meta = await movieMeta(file.length, async (from, to) => file.subarray(from, to));
    expect(meta.taken).toBeUndefined();
    expect(meta.place).toEqual({ lat: 0, lng: -78.4678 });
    expect(meta.placeBytes).toHaveLength(1);
    const [off, len] = meta.placeBytes[0];
    expect(new TextDecoder().decode(file.subarray(off, off + len))).toBe(where);
    expect(clipPlaceBytes(file, 0)).toEqual(meta.placeBytes);
  });

  it('bounds deeply nested udta recursion and validates ISO 6709 / videoTaken', () => {
    let nested: number[] = [];
    for (let i = 0; i < 120; i++) nested = box('udta', nested);
    const moov = new Uint8Array(box('moov', nested));
    expect(() => readMoov(moov, 0)).not.toThrow();

    expect(iso6709('+34.9671+135.7727+012.345/')).toEqual({ lat: 34.9671, lng: 135.7727 });
    expect(iso6709('+00.0000001-000.0000001/')).toBeUndefined();
    expect(iso6709('+34.9671+135.7727garbage')).toBeUndefined();
    expect(videoTaken('2026-02-30T10:00:00Z')).toBeUndefined();
    expect(videoTaken('2026-05-03T14:22:10+0900')).toBe('2026-05-03T14:22:10+09:00');
  });
});
