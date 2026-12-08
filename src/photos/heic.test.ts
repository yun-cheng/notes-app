import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { heicMime, isHeicBytes, isHeicFile, isHeicMimeOrName } from './heic';
import { decodeHeicPixels } from './heicDecode';

const ftyp = (major: string, ...compat: string[]) => {
  const brands = [major, '\0\0\0\0', ...compat].join('');
  const size = 8 + brands.length;
  const out = new Uint8Array(size);
  out[3] = size;
  out.set(Array.from('ftyp' + brands, (c) => c.charCodeAt(0)), 4);
  return out;
};

describe('recognising HEIC and HEIF photos', () => {
  it('checks MIME types and file names, including when the browser leaves type blank', () => {
    expect(isHeicMimeOrName('image/heic', 'photo.jpg')).toBe(true);
    expect(isHeicMimeOrName('image/heif', null)).toBe(true);
    expect(isHeicMimeOrName('', 'IMG_0042.HEIC')).toBe(true);
    expect(isHeicMimeOrName('application/octet-stream', 'shot.heif')).toBe(true);
    expect(isHeicMimeOrName('image/jpeg', 'IMG_0042.JPG')).toBe(false);
    expect(isHeicFile(new File(['x'], 'IMG_0042.HEIC', { type: '' }))).toBe(true);
    expect(isHeicFile(new Blob(['x'], { type: 'image/heic' }))).toBe(true);
    expect(isHeicFile(new File(['x'], 'photo.png', { type: 'image/png' }))).toBe(false);
  });

  it('distinguishes HEIC and HEIF ftyp boxes from AVIF and JPEG', () => {
    expect(isHeicBytes(ftyp('heic', 'mif1'))).toBe(true);
    expect(isHeicBytes(ftyp('mif1', 'heic'))).toBe(true);
    expect(isHeicBytes(ftyp('mif1', 'msf1'))).toBe(true);
    expect(isHeicBytes(ftyp('avif', 'mif1'))).toBe(false);
    expect(isHeicBytes(ftyp('mif1', 'avif'))).toBe(false);
    expect(isHeicBytes(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16]))).toBe(false);
  });

  it('infers the MIME type from bytes, type or name', () => {
    const nameless = new Blob(['x']);
    expect(heicMime(nameless, ftyp('heic'))).toBe('image/heic');
    expect(heicMime(nameless, ftyp('mif1'))).toBe('image/heif');
    expect(heicMime(new File(['x'], 'a.HEIC', { type: '' }))).toBe('image/heic');
    expect(heicMime(new File(['x'], 'a.heif', { type: '' }))).toBe('image/heif');
    expect(heicMime(new File(['x'], 'a.jpg', { type: 'image/jpeg' }))).toBeNull();
  });
});

describe('decoding HEIC on the device', () => {
  it('decodes a real HEIC file into RGBA pixels', async () => {
    const bytes = new Uint8Array(readFileSync('scripts/demoPhotos/torii-original.heic'));
    expect(isHeicBytes(bytes)).toBe(true);
    const decoded = await decodeHeicPixels(bytes);
    expect(decoded.width).toBeGreaterThan(100);
    expect(decoded.height).toBeGreaterThan(100);
    expect(decoded.data.length).toBe(decoded.width * decoded.height * 4);
    expect(decoded.data.some((v) => v > 0)).toBe(true);
  });

  it('rejects non-HEIC bytes with a clear message', async () => {
    await expect(decodeHeicPixels(new Uint8Array([1, 2, 3, 4]))).rejects.toThrow(/HEIC/);
  });
});
