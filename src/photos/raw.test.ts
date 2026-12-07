import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { extractRawPreview, isAndroidBrowser, isRawBytes, isRawFile, jpegHasOrientation, mediaPickerAccept, RAW_ACCEPT, rawMime } from './raw';

const ascii = (s: string) => Array.from(s, (c) => c.charCodeAt(0));
const be32 = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const le16 = (n: number) => [n & 255, (n >>> 8) & 255];
const le32 = (n: number) => [n & 255, (n >>> 8) & 255, (n >>> 16) & 255, (n >>> 24) & 255];
const box = (type: string, body: number[]) => [...be32(8 + body.length), ...ascii(type), ...body];

/** A minimal valid-looking JPEG of `bodyLen` bytes after SOS. */
const fakeJpeg = (bodyLen: number, marker = 0xe0) =>
  new Uint8Array([0xff, 0xd8, 0xff, marker, 0, 4, 0, 0, 0xff, 0xda, 0, 2, ...new Array(bodyLen).fill(0x42), 0xff, 0xd9]);

/** Little-endian TIFF IFD entry (12 bytes). */
const entry = (tag: number, type: number, count: number, value: number) => [...le16(tag), ...le16(type), ...le32(count), ...le32(value)];

describe('recognising camera RAW photos', () => {
  it('checks extensions, MIME types and magic bytes', () => {
    expect(isRawFile(new File(['x'], 'IMG_001.DNG', { type: '' }))).toBe(true);
    expect(isRawFile(new File(['x'], 'DSC_001.NEF', { type: 'application/octet-stream' }))).toBe(true);
    expect(isRawFile(new File(['x'], 'IMG_001.CR3', { type: '' }))).toBe(true);
    expect(isRawFile(new Blob(['x'], { type: 'image/x-sony-arw' }))).toBe(true);
    expect(isRawFile(new File(['x'], 'photo.jpg', { type: 'image/jpeg' }))).toBe(false);

    expect(rawMime(new File(['x'], 'DSCF2231.RAF', { type: '' }))).toBe('image/x-fuji-raf');
    expect(rawMime(new File(['x'], 'photo.cr3', { type: '' }))).toBe('image/x-canon-cr3');
    expect(rawMime(new Blob(['x']), new Uint8Array([0x49, 0x49, 0x52, 0x4f, 8, 0, 0, 0]))).toBe('image/x-olympus-orf');
    expect(rawMime(new Blob(['x']), new Uint8Array([0x49, 0x49, 0x55, 0x00, 8, 0, 0, 0]))).toBe('image/x-panasonic-rw2');
    expect(isRawBytes(new Uint8Array(box('ftyp', ascii('crx \0\0\0\0'))))).toBe(true);
    expect(isRawBytes(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe(false);
  });

  it('uses strict image/*,video/* on mobile so OS photo pickers open, while keeping HEIC and RAW extensions on desktop', () => {
    const desktop = `image/*,.heic,.heif,${RAW_ACCEPT},video/*`;
    expect(mediaPickerAccept('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15', 5)).toBe('image/*,video/*');
    expect(mediaPickerAccept('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15', 5)).toBe('image/*,video/*');
    expect(mediaPickerAccept('Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/141.0.0.0 Mobile Safari/537.36', 5)).toBe('image/*,video/*');
    expect(mediaPickerAccept('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/141.0.0.0 Safari/537.36', 0)).toBe(desktop);
    expect(mediaPickerAccept('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/141.0.0.0 Safari/537.36', 10)).toBe(desktop);
    expect(isAndroidBrowser('Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36')).toBe(true);
    expect(isAndroidBrowser('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)')).toBe(false);
  });
});

describe('extracting embedded JPEG previews from RAW files', () => {
  it('reads Fujifilm RAF previews using the RAF header', () => {
    const raf = new Uint8Array(readFileSync('scripts/demoPhotos/coast-sunset-original.raf'));
    const jpg = new Uint8Array(readFileSync('scripts/demoPhotos/coast-sunset.jpg'));
    expect(isRawBytes(raf)).toBe(true);
    const preview = extractRawPreview(raf);
    expect(preview).not.toBeNull();
    expect(preview!.jpeg).toEqual(jpg);
  });

  it('picks the largest SubIFD preview in a TIFF-based RAW (DNG/NEF/ARW/CR2) with orientation and full dimensions', () => {
    const smallThumb = fakeJpeg(200);
    const bigPreview = fakeJpeg(1200);

    // Layout:
    // 0..8: TIFF header -> IFD0 at 8
    // 8..74: IFD0 (5 entries = 2 + 60 + 4 = 66 bytes): Orientation=6, SubIFDs=[subIfd], JPEGOff=thumbOff, JPEGLen=smallThumb.length, next=0
    // 74..128: SubIFD (4 entries = 2 + 48 + 4 = 54 bytes): ImageWidth=6000, ImageLength=4000, JPEGOff=bigOff, JPEGLen=bigPreview.length
    const ifd0At = 8;
    const subAt = ifd0At + 2 + 4 * 12 + 4;
    const thumbAt = subAt + 2 + 4 * 12 + 4;
    const bigAt = thumbAt + smallThumb.length;

    const ifd0 = [
      ...le16(4),
      ...entry(0x0112, 3, 1, 6), // Orientation = 6 (90° CW)
      ...entry(0x014a, 4, 1, subAt), // SubIFDs
      ...entry(0x0201, 4, 1, thumbAt),
      ...entry(0x0202, 4, 1, smallThumb.length),
      ...le32(0),
    ];
    const subIfd = [
      ...le16(4),
      ...entry(0x0100, 4, 1, 6000),
      ...entry(0x0101, 4, 1, 4000),
      ...entry(0x0201, 4, 1, bigAt),
      ...entry(0x0202, 4, 1, bigPreview.length),
      ...le32(0),
    ];
    const dng = new Uint8Array([0x49, 0x49, 42, 0, ...le32(ifd0At), ...ifd0, ...subIfd, ...smallThumb, ...bigPreview]);
    const preview = extractRawPreview(dng);
    expect(preview).not.toBeNull();
    expect(preview!.jpeg).toEqual(bigPreview);
    expect(preview!.orientation).toBe(6);
    expect(preview!.source).toEqual({ width: 6000, height: 4000 });
  });

  it('extracts the embedded JPEG from Canon CR3 moov tracks and PRVW boxes', () => {
    const prvwJpeg = fakeJpeg(300);
    const fullJpeg = fakeJpeg(900);
    const ftyp = box('ftyp', ascii('crx \0\0\0\0crx isom'));
    const prvw = box('PRVW', [...new Array(12).fill(0), ...be32(prvwJpeg.length), ...prvwJpeg]);
    const uuid = box('uuid', [...new Array(16).fill(1), ...prvw]);

    // Build trak pointing at fullJpeg stored in mdat right after moov.
    const buildFile = (mdatOffset: number) => {
      const stsz = box('stsz', [0, 0, 0, 0, ...be32(fullJpeg.length), ...be32(1)]);
      const stco = box('stco', [0, 0, 0, 0, ...be32(1), ...be32(mdatOffset)]);
      const trak = box('trak', box('mdia', box('minf', box('stbl', [...stsz, ...stco]))));
      const moov = box('moov', [...uuid, ...trak]);
      const mdat = box('mdat', [...fullJpeg]);
      return { bytes: new Uint8Array([...ftyp, ...moov, ...mdat]), dataAt: ftyp.length + moov.length + 8 };
    };
    const { dataAt } = buildFile(0);
    const cr3 = buildFile(dataAt).bytes;

    const preview = extractRawPreview(cr3);
    expect(preview).not.toBeNull();
    expect(preview!.jpeg).toEqual(fullJpeg);
  });

  it('extracts Panasonic RW2 JpgFromRaw (tag 0x002e)', () => {
    const jpg = fakeJpeg(400);
    const ifdAt = 8;
    const jpgAt = ifdAt + 2 + 12 + 4;
    const rw2 = new Uint8Array([0x49, 0x49, 0x55, 0x00, ...le32(ifdAt), ...le16(1), ...entry(0x002e, 7, jpg.length, jpgAt), ...le32(0), ...jpg]);
    const preview = extractRawPreview(rw2);
    expect(preview).not.toBeNull();
    expect(preview!.jpeg).toEqual(jpg);
  });

  it('detects whether a JPEG already carries an EXIF orientation tag', () => {
    expect(jpegHasOrientation(fakeJpeg(100))).toBe(false);
    // APP1 with Exif\0\0 + little-endian TIFF containing Orientation (0x0112) = 6.
    const tiff = [0x49, 0x49, 42, 0, ...le32(8), ...le16(1), ...entry(0x0112, 3, 1, 6), ...le32(0)];
    const app1Body = [...ascii('Exif\0\0'), ...tiff];
    const withOrient = new Uint8Array([0xff, 0xd8, 0xff, 0xe1, 0, app1Body.length + 2, ...app1Body, 0xff, 0xda, 0, 2, 0xff, 0xd9]);
    expect(jpegHasOrientation(withOrient)).toBe(true);
  });
});
