import { describe, expect, it } from 'vitest';
import { applyPatch, saysPlace, stripPlace } from './exifPlace';

const ascii = (s: string) => Array.from(s, (c) => c.charCodeAt(0));
/** A big-endian TIFF whose GPS directory has one entry: GPSLatitudeRef "N". */
const TIFF = [0x4d, 0x4d, 0, 0x2a, 0, 0, 0, 8, 0, 1, 0x88, 0x25, 0, 4, 0, 0, 0, 1, 0, 0, 0, 26, 0, 0, 0, 0, 0, 1, 0, 1, 0, 2, 0, 0, 0, 2, 0x4e, 0, 0, 0, 0, 0, 0, 0];
const EXIF = [...ascii('Exif\0\0'), ...TIFF];
const be32 = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const box = (type: string, body: number[]) => [...be32(8 + body.length), ...ascii(type), ...body];

describe('taking where a photo was taken out of its file', () => {
  it('reads only a JPEG’s head, not its picture, and puts it all back', () => {
    const app1 = [0xff, 0xe1, 0, EXIF.length + 2, ...EXIF];
    // Picture data that happens to look like EXIF is the picture's, and isn't touched.
    const picture = [0xff, 0xda, 0, 2, ...EXIF, 0xff, 0xd9];
    const file = new Uint8Array([0xff, 0xd8, ...app1, ...picture]);
    expect(saysPlace(file)).toBe(true);
    const out = stripPlace(file)!;
    expect(saysPlace(out.bytes)).toBe(false);
    expect([...out.bytes.slice(file.length - picture.length)]).toEqual(picture);
    expect(applyPatch(out.bytes, out.patch)).toEqual(file);
  });

  it('finds a HEIC’s Exif item wherever its locations put it', () => {
    const infe = box('infe', [2, 0, 0, 0, 0, 1, 0, 0, ...ascii('Exif'), 0]);
    const iinf = box('iinf', [0, 0, 0, 0, 0, 1, ...infe]);
    const ftyp = box('ftyp', ascii('heicmif1'));
    // iloc version 0: offsets and lengths of 4 bytes, no base offset; one item, one extent, its offset filled in below.
    const ilocBody = (offset: number, length: number) => [0, 0, 0, 0, 0x44, 0x00, 0, 1, 0, 1, 0, 0, 0, 1, ...be32(offset), ...be32(length)];
    const item = [0, 0, 0, 6, ...EXIF];
    const metaFor = (offset: number) => box('meta', [0, 0, 0, 0, ...iinf, ...box('iloc', ilocBody(offset, item.length))]);
    const before = ftyp.length + metaFor(0).length + 8 + 4096;
    const file = new Uint8Array([...ftyp, ...metaFor(before), ...box('mdat', [...new Array(4096).fill(7), ...item])]);
    expect(saysPlace(file)).toBe(true);
    const out = stripPlace(file)!;
    expect(saysPlace(out.bytes)).toBe(false);
    expect(applyPatch(out.bytes, out.patch)).toEqual(file);
  });

  it('blanks XMP’s GPS fields, leaving the reference letters as they say nothing', () => {
    const xmp = ascii('<x:xmpmeta><rdf:RDF><rdf:Description exif:GPSLatitude="34,58.0N" exif:GPSLatitudeRef="N"/></rdf:RDF></x:xmpmeta>');
    const file = new Uint8Array([0xff, 0xd8, 0xff, 0xe1, 0, xmp.length + 2, ...xmp, 0xff, 0xda, 0, 2, 0xff, 0xd9]);
    expect(saysPlace(file)).toBe(true);
    const text = new TextDecoder('latin1').decode(stripPlace(file)!.bytes);
    expect(text).toContain('exif:GPSLatitude="        "');
  });

  it('strips GPS directly from a TIFF-based RAW file (DNG/NEF/ARW) and restores it', () => {
    const file = new Uint8Array(TIFF);
    expect(saysPlace(file)).toBe(true);
    const out = stripPlace(file)!;
    expect(saysPlace(out.bytes)).toBe(false);
    expect(applyPatch(out.bytes, out.patch)).toEqual(file);
  });

  it('finds it in Canon’s CR3 and Olympus’s ORF, and refuses a kind of file it can’t read when strict', () => {
    // A CR3's GPS box is a TIFF whose own directory is the GPS one.
    const gps = [0x4d, 0x4d, 0, 0x2a, 0, 0, 0, 8, 0, 1, 0, 1, 0, 2, 0, 0, 0, 2, 0x4e, 0, 0, 0, 0, 0, 0, 0];
    const cr3 = new Uint8Array([...box('ftyp', ascii('crx 0001')), ...box('moov', box('uuid', [...new Array(16).fill(9), ...box('CMT4', gps)])), ...box('mdat', [1, 2, 3])]);
    const orf = new Uint8Array([...ascii('MMOR'), ...TIFF.slice(4)]);
    for (const file of [cr3, orf]) {
      expect(saysPlace(file)).toBe(true);
      const out = stripPlace(file, { strict: true })!;
      expect(saysPlace(out.bytes)).toBe(false);
      expect(applyPatch(out.bytes, out.patch)).toEqual(file);
    }
    expect(stripPlace(new Uint8Array(40).fill(3), { strict: true })).toBeNull();
  });

  it('blanks where a motion photo’s clip was shot, after a JPEG or in a HEIC', () => {
    const where = '+34.9671+135.7727/';
    const clip = [...box('ftyp', ascii('mp42')), ...box('mdat', [1, 2, 3]), ...box('moov', box('udta', box('\u00a9xyz', [0, where.length, 0, 0, ...ascii(where)])))];
    const xmp = ascii('<x:xmpmeta GCamera:MotionPhoto="1"></x:xmpmeta>');
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe1, 0, xmp.length + 2, ...xmp, 0xff, 0xda, 0, 2, 5, 0xff, 0xd9, ...clip]);
    const heic = new Uint8Array([...box('ftyp', ascii('heicmif1')), ...box('mdat', [4]), ...box('mpvd', clip)]);
    for (const file of [jpeg, heic]) {
      expect(saysPlace(file)).toBe(true);
      const out = stripPlace(file)!;
      expect(new TextDecoder('latin1').decode(out.bytes)).not.toContain(where);
      expect(applyPatch(out.bytes, out.patch)).toEqual(file);
    }
  });

  it('strips single-quoted XMP attributes, element attributes, duplicate GPS IFDs, and fails closed on compressed PNG XMP', () => {
    const xmp = ascii(
      `<x:xmpmeta><rdf:RDF><rdf:Description exif:GPSLatitude='34,58.0N'><exif:GPSLongitude xml:lang="x-default">135,46.0E</exif:GPSLongitude></rdf:Description></rdf:RDF></x:xmpmeta>`,
    );
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe1, 0, xmp.length + 2, ...xmp, 0xff, 0xda, 0, 2, 0xff, 0xd9]);
    expect(saysPlace(jpeg)).toBe(true);
    const stripped = stripPlace(jpeg)!;
    expect(saysPlace(stripped.bytes)).toBe(false);
    expect(applyPatch(stripped.bytes, stripped.patch)).toEqual(jpeg);

    // Compressed PNG iTXt XMP chunk (compressionFlag = 1) must fail closed (return null).
    const pngSig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
    const itxtData = [...ascii('XML:com.adobe.xmp'), 0, 1, 0, 0, 0, 0x78, 0x9c];
    const itxtChunk = [...be32(itxtData.length), ...ascii('iTXt'), ...itxtData, 0, 0, 0, 0];
    const iendChunk = [...be32(0), ...ascii('IEND'), 0xae, 0x42, 0x60, 0x82];
    const pngCompressed = new Uint8Array([...pngSig, ...itxtChunk, ...iendChunk]);
    expect(stripPlace(pngCompressed)).toBeNull();
    // Truncated PNG missing IEND must also fail closed rather than falling back to raw scan.
    expect(stripPlace(new Uint8Array([...pngSig, ...itxtChunk]))).toBeNull();

    // Uncompressed PNG eXIf chunk updates CRC32 and restores byte-for-byte with applyPatch.
    const exifChunk = [...be32(TIFF.length), ...ascii('eXIf'), ...TIFF, 0x12, 0x34, 0x56, 0x78];
    const pngUncompressed = new Uint8Array([...pngSig, ...exifChunk, ...iendChunk]);
    const pngOut = stripPlace(pngUncompressed)!;
    expect(saysPlace(pngOut.bytes)).toBe(false);
    expect(applyPatch(pngOut.bytes, pngOut.patch)).toEqual(pngUncompressed);

    // Malformed MPF with out-of-bounds entry offset does not throw RangeError.
    const badMpf = new Uint8Array([
      0xff, 0xd8, 0xff, 0xe2, 0, 34, ...ascii('MPF\0'),
      0x4d, 0x4d, 0, 0x2a, 0, 0, 0, 8,
      0, 1, 0xb0, 0x02, 0, 7, 0, 0, 0, 64, 0x7f, 0xff, 0xff, 0xff,
      0xff, 0xda, 0, 2, 0xff, 0xd9,
    ]);
    expect(() => saysPlace(badMpf)).not.toThrow();
  });
});
