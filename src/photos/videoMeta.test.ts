import { describe, expect, it } from 'vitest';
import { iso6709, videoTaken } from '../domain/videoMeta';
import { blankVideoPlace, readVideoMeta } from './videoMeta';

const ascii = (s: string) => Array.from(new TextEncoder().encode(s));
const be32 = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
const box = (type: number[] | string, body: number[]) => [...be32(8 + body.length), ...(typeof type === 'string' ? Array.from(type, (c) => c.charCodeAt(0)) : type), ...body];

/** A phone's video, its movie header at the end as an iPhone's is: where in user data (Android), the rest in metadata keys (iPhone). */
function video() {
  const xyz = ascii('+34.9671+135.7727/');
  const udta = box('udta', box('©xyz', [0, xyz.length, 0x15, 0xc7, ...xyz]));
  const keyNames = ['com.apple.quicktime.make', 'com.apple.quicktime.model', 'com.apple.quicktime.creationdate', 'com.apple.quicktime.location.ISO6709'];
  const keys = box('keys', [0, 0, 0, 0, ...be32(keyNames.length), ...keyNames.flatMap((k) => box('mdta', ascii(k)))]);
  const values = ['Apple', 'iPhone 15 Pro', '2024-05-03T14:22:10+0900', '+34.9672+135.7728+012.000/'];
  const ilst = box('ilst', values.flatMap((v, i) => box(be32(i + 1), box('data', [0, 0, 0, 1, 0, 0, 0, 0, ...ascii(v)]))));
  const meta = box('meta', [...box('hdlr', new Array(24).fill(0)), ...keys, ...ilst]);
  const mvhd = box('mvhd', [0, 0, 0, 0, ...be32(3797557330), ...new Array(92).fill(0)]);
  const moov = box('moov', [...mvhd, ...udta, ...meta]);
  return new Uint8Array([...box('ftyp', ascii('qt  ')), ...box('mdat', new Array(5000).fill(1)), ...moov]);
}

describe('what a video says of itself', () => {
  it('reads when, on what and where, and which bytes say where', async () => {
    const bytes = video();
    const meta = await readVideoMeta(new Blob([bytes]));
    expect(meta.taken).toBe('2024-05-03T14:22:10+09:00');
    expect(meta.camera).toEqual({ make: 'Apple', model: 'iPhone 15 Pro' });
    expect(meta.place).toEqual({ lat: 34.9671, lng: 135.7727 });
    const said = meta.placeBytes.map(([at, length]) => new TextDecoder().decode(bytes.slice(at, at + length)));
    expect(said).toEqual(['+34.9671+135.7727/', '+34.9672+135.7728+012.000/']);
  });

  it('blanks those bytes without copying the rest, and can put them back', async () => {
    const bytes = video();
    const meta = await readVideoMeta(new Blob([bytes]));
    const { blob, patch } = await blankVideoPlace(new Blob([bytes]), meta.placeBytes);
    expect(blob.size).toBe(bytes.length);
    const after = await readVideoMeta(blob);
    expect(after.place).toBeUndefined();
    expect(after.camera?.model).toBe('iPhone 15 Pro');
    const out = new Uint8Array(await blob.arrayBuffer());
    for (const [at, was] of patch) out.set(was, at);
    expect(out).toEqual(bytes);
  });

  it('reads nothing from a file that isn’t a movie', async () => {
    expect(await readVideoMeta(new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xd9, 0, 0, 0, 0])]))).toEqual({ placeBytes: [] });
  });

  it('reads ISO 6709 places and QuickTime dates', () => {
    expect(iso6709('-33.8688+151.2093+005.000/')).toEqual({ lat: -33.8688, lng: 151.2093 });
    expect(iso6709('+00.0000+000.0000/')).toBeUndefined();
    expect(videoTaken('2024-05-03T14:22:10-0700')).toBe('2024-05-03T14:22:10-07:00');
    expect(videoTaken('2024-05-03T14:22:10Z')).toBe('2024-05-03T14:22:10Z');
  });
});
