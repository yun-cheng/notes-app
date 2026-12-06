import { describe, expect, it } from 'vitest';
import { dHashFromGrayscale, groupDuplicates, hammingDistance, itemKey, type FingerprintedPhoto } from './duplicates';
import type { PhotoItem } from '../domain/photos';
import type { NoteCard } from '../domain/types';

const makeCard = (id: string, createdAt: number): NoteCard => ({
  id,
  type: 'note',
  title: '',
  content: { type: 'doc', content: [] },
  tags: [],
  vaultId: 'v1',
  createdAt,
  updatedAt: createdAt,
  deleted: false,
  seq: 0,
});

const fpItem = (
  id: string,
  sha256: string,
  dHash: bigint,
  at: number,
  extra: Partial<PhotoItem['facts']> = {},
): FingerprintedPhoto => {
  const item: PhotoItem = {
    id,
    day: '2026-12-06',
    card: makeCard(`card-${id}`, at),
    facts: extra,
  };
  return { item, displayId: id, at, fp: { sha256, dHash, bytes: 100_000 } };
};

describe('photo duplicate detection', () => {
  it('computes 64-bit dHash and Hamming distance cleanly', () => {
    // Horizontal ramp left->right: every adjacent pair increases (a[x] > a[x+1] is false => 0n)
    const rampUp = new Uint8Array(72);
    const rampDown = new Uint8Array(72);
    for (let y = 0; y < 8; y++) {
      for (let x = 0; x < 9; x++) {
        rampUp[y * 9 + x] = x * 28;
        rampDown[y * 9 + x] = (8 - x) * 28;
      }
    }
    const hUp = dHashFromGrayscale(rampUp);
    const hDown = dHashFromGrayscale(rampDown);
    expect(hUp).toBe(0n);
    expect(hammingDistance(hUp, hDown)).toBe(64);
    expect(hammingDistance(0b1011n, 0b1001n)).toBe(1);
  });

  it('groups exact duplicates and visually similar burst shots, recommending the best keeper', () => {
    const entries: FingerprintedPhoto[] = [
      // Exact duplicate pair (same sha256); second is favourited so it should win as keeper!
      fpItem('dup-a', 'sha-same', 0x1234n, 10_000),
      fpItem('dup-b', 'sha-same', 0x1234n, 20_000, { favorite: true }),
      // Similar burst shots (2 bits apart, 1 second apart)
      fpItem('sim-a', 'sha-1', 0xff00ff00n, 50_000),
      fpItem('sim-b', 'sha-2', 0xff00ff03n, 51_000),
      // Completely unrelated photo
      fpItem('other', 'sha-3', 0x00ff00ff00ff00ffn, 90_000),
    ];

    const groups = groupDuplicates(entries);
    expect(groups).toHaveLength(2);
    expect(groups[0].kind).toBe('exact');
    expect(groups[0].bestKey).toBe(itemKey(entries[1].item));
    expect(groups[1].kind).toBe('similar');
    expect(groups[1].items).toHaveLength(2);
  });
});
