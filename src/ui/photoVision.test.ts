import { describe, expect, it } from 'vitest';
import type { Card, NoteCard, Vault } from '../domain/types';
import { eligibleVisionPhotos } from './photoVision';

const enc = {
  version: 1 as const,
  kdf: { name: 'argon2id' as const, salt: 's', memory: 65536, iterations: 3, parallelism: 1 },
  wrapped: 'w',
  recovery: 'r',
};

const makeVault = (over: Partial<Vault> = {}): Vault => ({
  id: 'v-open',
  name: 'Space',
  owner_id: 'u1',
  lock: 'none',
  ai_access: 'off',
  created_at: 1,
  pin: null,
  hidden: false,
  ...over,
});

const photoNote = (id: string, vaultId: string, photoId: string): NoteCard => ({
  id,
  vaultId,
  type: 'note',
  title: '',
  content: { type: 'doc', content: [{ type: 'photo', attrs: { id: photoId } }] },
  tags: [],
  createdAt: 1,
  updatedAt: 1,
  deleted: false,
  seq: 1,
});

describe('eligibleVisionPhotos', () => {
  it('includes Standard & unlocked Screen-Locked spaces and excludes opted-out, encrypted, locked, viewer, and tag cards', () => {
    const vaults: Vault[] = [
      makeVault({ id: 'v-std' }),
      makeVault({ id: 'v-pin-open', lock: 'pin' }),
      makeVault({ id: 'v-pin-locked', lock: 'pin' }),
      makeVault({ id: 'v-ocr-off', photo_ocr: false }),
      makeVault({ id: 'v-enc', lock: 'pin', encryption: enc, photo_ocr: true }),
      makeVault({ id: 'v-viewer', role: 'viewer' }),
      makeVault({ id: 'v-auto', chat: { autoDeleteSeconds: 3600 } }),
    ];
    const tagCard: Card = {
      id: 't1',
      vaultId: 'v-std',
      type: 'tag',
      title: 'Work',
      content: { type: 'doc', content: [] },
      tags: [],
      pinned: false,
      createdAt: 1,
      updatedAt: 1,
      deleted: false,
      seq: 1,
    };
    const cards: Card[] = [
      photoNote('c1', 'v-std', 'p-std'),
      photoNote('c2', 'v-std', 'p-std'), // duplicate photo id
      photoNote('c3', 'v-pin-open', 'p-pin-open'),
      photoNote('c4', 'v-pin-locked', 'p-pin-locked'),
      photoNote('c5', 'v-ocr-off', 'p-ocr-off'),
      photoNote('c6', 'v-enc', 'p-enc'),
      photoNote('c7', 'v-viewer', 'p-viewer'),
      { ...photoNote('c8', 'v-std', 'p-view-once'), viewOnce: true },
      { ...photoNote('c9', 'v-std', 'p-expired'), expiresAt: 500 },
      photoNote('c10', 'v-auto', 'p-auto-delete'),
      tagCard,
    ];

    const out = eligibleVisionPhotos(cards, vaults, new Set(['v-pin-locked']));
    expect(out.map((p) => ({ id: p.id, vaultId: p.vaultId }))).toEqual([
      { id: 'p-std', vaultId: 'v-std' },
      { id: 'p-pin-open', vaultId: 'v-pin-open' },
    ]);
  });
});
