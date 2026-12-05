import { describe, expect, it } from 'vitest';
import { cameraName, hasPlace, readPhotoFacts, takenAt, withoutPlace } from './exif';
import { applyPatch, saysPlace } from '../domain/exifPlace';

type Field = { tag: number; type: 2 | 3 | 4 | 5; values: string | number[] };

/** A big-endian TIFF with IFD0, an Exif IFD and a GPS IFD, each laid out after the one before. */
function tiff(ifd0: Field[], exif: Field[], gps: Field[]): Uint8Array {
  const out: number[] = [0x4d, 0x4d, 0, 0x2a, 0, 0, 0, 8];
  const u16 = (at: number, v: number) => ((out[at] = v >> 8), (out[at + 1] = v & 255));
  const u32 = (at: number, v: number) => [24, 16, 8, 0].forEach((s, i) => (out[at + i] = (v >>> s) & 255));
  const write = (fields: Field[]): { at: number; pointers: Map<number, number> } => {
    const at = out.length;
    const pointers = new Map<number, number>();
    out.push(0, 0);
    u16(at, fields.length);
    const entries = out.length;
    for (let i = 0; i < fields.length * 12 + 4; i++) out.push(0);
    fields.forEach((f, i) => {
      const e = entries + i * 12;
      const bytes: number[] = [];
      if (f.type === 2) bytes.push(...Array.from(`${f.values as string}\0`, (c) => c.charCodeAt(0)));
      else
        for (const v of f.values as number[]) {
          if (f.type === 3) bytes.push(v >> 8, v & 255);
          else if (f.type === 4) bytes.push(0, 0, 0, 0), u32Into(bytes, bytes.length - 4, v);
          else bytes.push(0, 0, 0, 0, 0, 0, 0, 0), u32Into(bytes, bytes.length - 8, Math.round(v * 1000)), u32Into(bytes, bytes.length - 4, 1000);
        }
      u16(e, f.tag);
      u16(e + 2, f.type);
      u32(e + 4, f.type === 2 ? bytes.length : (f.values as number[]).length);
      if (bytes.length <= 4) bytes.forEach((b, j) => (out[e + 8 + j] = b));
      else {
        u32(e + 8, out.length);
        out.push(...bytes);
      }
      if (f.tag === 0x8769 || f.tag === 0x8825) pointers.set(f.tag, e + 8);
    });
    return { at, pointers };
  };
  const first = write(ifd0);
  const ex = write(exif);
  u32(first.pointers.get(0x8769)!, ex.at);
  const g = write(gps);
  u32(first.pointers.get(0x8825)!, g.at);
  return new Uint8Array(out);
}

function u32Into(bytes: number[], at: number, v: number) {
  [24, 16, 8, 0].forEach((s, i) => (bytes[at + i] = (v >>> s) & 255));
}

/** A JPEG holding only that TIFF in its APP1, which is all a reader of its EXIF looks at. */
function jpeg(t: Uint8Array, xmp = ''): Blob {
  const app1 = [...Array.from('Exif\0\0', (c) => c.charCodeAt(0)), ...t];
  const parts = [0xff, 0xd8, 0xff, 0xe1, (app1.length + 2) >> 8, (app1.length + 2) & 255, ...app1];
  if (xmp) {
    const body = Array.from(`http://ns.adobe.com/xap/1.0/\0${xmp}`, (c) => c.charCodeAt(0));
    parts.push(0xff, 0xe1, (body.length + 2) >> 8, (body.length + 2) & 255, ...body);
  }
  parts.push(0xff, 0xd9);
  return new Blob([new Uint8Array(parts)], { type: 'image/jpeg' });
}

const kyoto = () =>
  tiff(
    [
      { tag: 0x010f, type: 2, values: 'Apple' },
      { tag: 0x0110, type: 2, values: 'iPhone 15 Pro' },
      { tag: 0x8769, type: 4, values: [0] },
      { tag: 0x8825, type: 4, values: [0] },
    ],
    [
      { tag: 0x829d, type: 5, values: [1.78] },
      { tag: 0x8827, type: 3, values: [50] },
      { tag: 0x9003, type: 2, values: '2024:05:03 14:22:10' },
      { tag: 0x9011, type: 2, values: '+09:00' },
    ],
    [
      { tag: 1, type: 2, values: 'N' },
      { tag: 2, type: 5, values: [34, 58, 1.56] },
      { tag: 3, type: 2, values: 'E' },
      { tag: 4, type: 5, values: [135, 46, 21.72] },
    ],
  );

describe('photo facts', () => {
  it('reads when, where and on what a photo was taken', async () => {
    const facts = await readPhotoFacts(jpeg(kyoto()));
    expect(facts.taken).toBe('2024-05-03T14:22:10+09:00');
    expect(facts.place?.lat).toBeCloseTo(34.9671, 3);
    expect(facts.place?.lng).toBeCloseTo(135.7727, 3);
    expect(facts.camera).toMatchObject({ make: 'Apple', model: 'iPhone 15 Pro', f: 1.78, iso: 50 });
  });

  it('reads nothing from a file without EXIF', async () => {
    expect(await readPhotoFacts(new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])], { type: 'image/jpeg' }))).toEqual({});
  });

  it('takes where a photo was taken out of its file, and nothing else', async () => {
    const before = jpeg(kyoto(), '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF><rdf:Description exif:GPSLatitude="34,58.026N" exif:GPSLongitude="135,46.362E"/></rdf:RDF></x:xmpmeta>');
    expect(await hasPlace(before)).toBe(true);
    const { blob: after, patch } = (await withoutPlace(before))!;
    expect(after.size).toBe(before.size);
    // What was taken out puts it back as it was.
    expect(applyPatch(new Uint8Array(await after.arrayBuffer()), patch)).toEqual(new Uint8Array(await before.arrayBuffer()));
    expect(await hasPlace(after)).toBe(false);
    const facts = await readPhotoFacts(after);
    expect(facts.place).toBeUndefined();
    expect(facts.taken).toBe('2024-05-03T14:22:10+09:00');
    expect(facts.camera?.model).toBe('iPhone 15 Pro');
    expect(saysPlace(new Uint8Array(await before.arrayBuffer()))).toBe(true);
    expect(saysPlace(new Uint8Array(await after.arrayBuffer()))).toBe(false);
  });

  it('writes when as the camera’s clock says', () => {
    expect(takenAt('2024:05:03 14:22:10')).toBe('2024-05-03T14:22:10');
    expect(takenAt('2024:05:03 14:22:10', '-07:00')).toBe('2024-05-03T14:22:10-07:00');
    expect(takenAt('0000:00:00 00:00:00')).toBeUndefined();
    expect(takenAt(undefined)).toBeUndefined();
  });

  it('names a camera without saying its maker twice', () => {
    expect(cameraName({ make: 'Apple', model: 'iPhone 15 Pro' })).toBe('Apple iPhone 15 Pro');
    expect(cameraName({ make: 'Canon', model: 'Canon EOS R5' })).toBe('Canon EOS R5');
    expect(cameraName({ make: 'NIKON CORPORATION', model: 'NIKON Z 6' })).toBe('NIKON Z 6');
    expect(cameraName({ make: 'FUJIFILM' })).toBe('FUJIFILM');
  });
});
