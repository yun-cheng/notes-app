import { describe, expect, it } from 'vitest';
import { extractMotionVideo, findMotionVideoOffset, pairLivePhotoFiles } from './motionPhoto';

/** Minimal valid ISO BMFF ftyp + mdat payload large enough to pass MIN_MP4_BYTES. */
function fakeMp4(size = 1400): Uint8Array {
  const b = new Uint8Array(size);
  // ftyp box of size 20: [0,0,0,20,'f','t','y','p','i','s','o','m',...]
  b[3] = 20;
  b.set([0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d], 4);
  b[23] = 8;
  b.set([0x6d, 0x64, 0x61, 0x74], 24);
  return b;
}

/** Wraps an XMP string into a minimal JPEG SOI + APP1(XMP) + EOI + optional trailing bytes. */
function fakeJpegWithXmp(xmp: string, trailing: Uint8Array): Uint8Array {
  const header = new TextEncoder().encode('http://ns.adobe.com/xap/1.0/\0');
  const body = new TextEncoder().encode(xmp);
  const segLen = 2 + header.length + body.length;
  const out = new Uint8Array(2 + 2 + segLen + 2 + trailing.length);
  let p = 0;
  out[p++] = 0xff;
  out[p++] = 0xd8;
  out[p++] = 0xff;
  out[p++] = 0xe1;
  out[p++] = (segLen >> 8) & 0xff;
  out[p++] = segLen & 0xff;
  out.set(header, p);
  p += header.length;
  out.set(body, p);
  p += body.length;
  out[p++] = 0xff;
  out[p++] = 0xd9;
  out.set(trailing, p);
  return out;
}

describe('motionPhoto extraction and Live Photo pairing', () => {
  it('extracts Google Pixel MicroVideoOffset MP4 clips', async () => {
    const mp4 = fakeMp4(1500);
    const jpeg = fakeJpegWithXmp(`<x:xmpmeta GCamera:MicroVideo="1" GCamera:MicroVideoOffset="${mp4.length}"/>`, mp4);
    const offset = findMotionVideoOffset(jpeg);
    expect(offset).toBe(jpeg.length - mp4.length);
    const extracted = await extractMotionVideo(new Blob([jpeg as BlobPart], { type: 'image/jpeg' }));
    expect(extracted?.mime).toBe('video/mp4');
    expect(extracted?.blob.size).toBe(mp4.length);
  });

  it('extracts Android Container:Item MotionPhoto MP4 clips', () => {
    const mp4 = fakeMp4(1800);
    const xmp = `<rdf:Description Camera:MotionPhoto="1"><Container:Directory><rdf:Seq><rdf:li><Container:Item Item:Mime="image/jpeg" Item:Semantic="Primary"/></rdf:li><rdf:li><Container:Item Item:Mime="video/mp4" Item:Semantic="MotionPhoto" Item:Length="${mp4.length}"/></rdf:li></rdf:Seq></Container:Directory></rdf:Description>`;
    const jpeg = fakeJpegWithXmp(xmp, mp4);
    expect(findMotionVideoOffset(jpeg)).toBe(jpeg.length - mp4.length);
  });

  it('extracts Samsung MotionPhoto_Data clips', () => {
    const mp4 = fakeMp4(1200);
    const marker = new TextEncoder().encode('MotionPhoto_Data');
    const jpeg = new Uint8Array(100 + marker.length + mp4.length);
    jpeg[0] = 0xff;
    jpeg[1] = 0xd8;
    jpeg.set(marker, 100);
    jpeg.set(mp4, 100 + marker.length);
    expect(findMotionVideoOffset(jpeg)).toBe(100 + marker.length);
  });

  it('returns null for ordinary JPEGs without embedded motion video', async () => {
    const jpeg = fakeJpegWithXmp('<x:xmpmeta/>', new Uint8Array(200));
    expect(findMotionVideoOffset(jpeg)).toBeNull();
    expect(await extractMotionVideo(new Blob([jpeg as BlobPart], { type: 'image/jpeg' }))).toBeNull();
  });

  it('pairs Apple Live Photo HEIC/JPG with matching MOV uploaded together', () => {
    const heic = new File([new Uint8Array(100)], 'IMG_4127.HEIC', { type: 'image/heic' });
    const mov = new File([new Uint8Array(2000)], 'IMG_4127.MOV', { type: 'video/quicktime' });
    const other = new File([new Uint8Array(2000)], 'clip.mp4', { type: 'video/mp4' });
    const paired = pairLivePhotoFiles([heic, mov, other]);
    expect(paired).toHaveLength(2);
    expect(paired[0].file).toBe(heic);
    expect(paired[0].motionVideo).toBe(mov);
    expect(paired[1].file).toBe(other);
    expect(paired[1].motionVideo).toBeUndefined();
  });
});
