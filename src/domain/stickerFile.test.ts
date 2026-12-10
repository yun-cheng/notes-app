import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { readSticker } from './stickerFile';

const animation = JSON.stringify({ v: '5.5.2', fr: 60, ip: 0, op: 180, w: 512, h: 512, tgs: 1, layers: [] });

describe('sticker file', () => {
  it('reads a gzipped animation, as Telegram keeps one, and a plain one', async () => {
    expect(await readSticker(new Blob([gzipSync(animation)]))).toBe(animation);
    expect(await readSticker(new Blob([animation]))).toBe(animation);
  });

  it('turns down what is not an animation', async () => {
    expect(await readSticker(new Blob([gzipSync('{"a":1}')]))).toBeNull();
    expect(await readSticker(new Blob(['not json']))).toBeNull();
    expect(await readSticker(new Blob([gzipSync('[1,2]')]))).toBeNull();
  });

  it('stops unzipping one that grows too big', async () => {
    const big = JSON.stringify({ fr: 60, ip: 0, op: 1, w: 1, h: 1, layers: [], pad: 'x'.repeat(200_000) });
    expect(await readSticker(new Blob([gzipSync(big)]), 100_000)).toBeNull();
    expect(await readSticker(new Blob([gzipSync(big)]), 300_000)).toBe(big);
  });
});
