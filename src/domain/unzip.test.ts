import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { readZip } from './unzip';
import { zip } from './zip';

describe('unzip & zip hardening', () => {
  it('blocks zip bombs exceeding open(maxBytes) even when deflated size is tiny', async () => {
    const big = new Uint8Array(256 * 1024).fill(0x41);
    const archive = zipSync({ 'bomb.txt': big }, { level: 9 });
    const entries = await readZip(new Blob([archive as BlobPart]));
    expect(entries).toHaveLength(1);
    await expect(entries[0].open(4096)).rejects.toThrow(/size limit/i);
    const ok = await entries[0].open(512 * 1024);
    expect(ok.size).toBe(big.length);
  });

  it('skips path traversal entries in readZip and enforces zip() bounds', async () => {
    const archive = zipSync({ '../evil.txt': strToU8('bad'), '/abs.txt': strToU8('bad'), 'good.txt': strToU8('ok') });
    const entries = await readZip(new Blob([archive as BlobPart]));
    expect(entries.map((e) => e.path)).toEqual(['good.txt']);
    expect(await (await entries[0].open(1024)).text()).toBe('ok');

    expect(() => zip([{ name: 'a'.repeat(70_000), bytes: new Uint8Array([1]) }])).toThrow(RangeError);
  });
});
