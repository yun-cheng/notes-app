import { describe, expect, it } from 'vitest';
import type { StoredAttachment } from '../domain/attachments';
import { doc, note } from '../domain/testFixtures';
import type { Card } from '../domain/types';
import type { CardPatch } from '../storage/journal';
import { resealVaults, withCopies, type ResealDeps } from './reseal';
import type { PhotoRecord } from './types';

const stored = (id: string, over: Partial<StoredAttachment> = {}): StoredAttachment => ({ id, vault_id: 'diary', mime: 'image/jpeg', size: 1, name: null, created_at: 0, trashed_at: null, trashed_from: null, ...over });
const photo = (id: string) => ({ type: 'photo', attrs: { id } });
const video = (id: string, poster: string | null) => ({ type: 'file', attrs: { id, name: 'Clip.mp4', mime: 'video/mp4', size: 9, poster, width: 640, height: 360, duration: 3 } });

function setup(cards: Card[], server: StoredAttachment[], local: PhotoRecord[] = [], refuse: string[] = []) {
  const copies: [string, string, boolean, unknown][] = [];
  const updates: [string, CardPatch][] = [];
  const replaced: { id: string; by: string | null }[] = [];
  const forgotten: string[] = [];
  let n = 0;
  const deps: ResealDeps = {
    cards: async (vaultIds) => cards.filter((c) => vaultIds.includes(c.vaultId)),
    stored: async () => server,
    local: async (id) => local.find((l) => l.id === id),
    copyAs: async (id, by, _vault, seal, facts) => {
      if (refuse.includes(id)) return false;
      copies.push([id, by, seal, facts]);
      return true;
    },
    rewrite: async (id, change) => {
      const patch = change(cards.find((c) => c.id === id)!);
      if (patch) updates.push([id, patch]);
    },
    replaced: async (pairs) => void replaced.push(...pairs),
    forget: async (id) => void forgotten.push(id),
    newId: () => `new-${++n}`,
  };
  return { deps, copies, updates, replaced, forgotten };
}

describe('resealing a vault’s photos and files', () => {
  it('copies the ones not sealed into sealed ones, a video with its still, and has the entries hold the copies', async () => {
    const card = note('n1', 'Day', { vaultId: 'diary', content: doc(photo('p1'), video('v1', 'v1-poster')), pages: [doc(photo('p2'))] });
    const other = note('n2', 'Elsewhere', { vaultId: 'home', content: doc(photo('h1')) });
    const t = setup([card, other], [stored('p1'), stored('p2', { sealed: 1 }), stored('v1', { mime: 'video/mp4' }), stored('v1-poster')]);
    expect(await resealVaults(t.deps, [{ vaultId: 'diary', seal: true }])).toEqual({ failed: 0, unknown: 0 });
    expect(t.copies).toEqual([
      ['p1', 'new-1', true, { file: false }],
      ['v1-poster', 'new-2-poster', true, { file: false }],
      ['v1', 'new-2', true, { file: true, mime: 'video/mp4', name: 'Clip.mp4', width: 640, height: 360, duration: 3 }],
    ]);
    expect(t.updates).toEqual([['n1', { content: doc(photo('new-1'), video('new-2', 'new-2-poster')), pages: [doc(photo('p2'))] }]]);
    expect(t.replaced).toEqual([
      { id: 'p1', by: 'new-1' },
      { id: 'v1-poster', by: 'new-2-poster' },
      { id: 'v1', by: 'new-2' },
    ]);
  });

  it('copies a photo with its original or not at all, and lets go of an original long gone', async () => {
    const original = (id: string) => ({ id, name: 'IMG_1.HEIC', mime: 'image/heic', size: 40, width: 4032, height: 3024 });
    const shot = (id: string) => ({ type: 'photo', attrs: { id, taken: '2024-05-03T14:22:10', original: original(`${id}-original`) } });
    const card = note('n1', 'Day', { vaultId: 'diary', content: doc(shot('p1'), shot('p2'), shot('p3'), shot('p4')) });
    const now = 30 * 24 * 60 * 60 * 1000;
    const t = setup([card], [stored('p1'), stored('p1-original', { name: 'IMG_1.HEIC' }), stored('p2'), stored('p2-original'), stored('p3'), stored('p4', { created_at: now })], [], ['p2-original']);
    // The second's can't be fetched now, the third's is nowhere, and the fourth's may still be on its way up.
    expect(await resealVaults({ ...t.deps, now: () => now }, [{ vaultId: 'diary', seal: true }])).toEqual({ failed: 1, unknown: 1 });
    expect(t.copies).toContainEqual(['p1-original', 'new-1-original', true, { file: true, mime: 'image/heic', name: 'IMG_1.HEIC', width: 4032, height: 3024 }]);
    expect(t.updates[0][1].content).toEqual(
      doc(
        { type: 'photo', attrs: { id: 'new-1', taken: '2024-05-03T14:22:10', original: original('new-1-original') } },
        shot('p2'),
        { type: 'photo', attrs: { id: 'new-3', taken: '2024-05-03T14:22:10', original: null } },
        shot('p4'),
      ),
    );
    expect(t.replaced.map((r) => r.id)).toEqual(['p1-original', 'p1', 'p3', 'p3-original']);
  });

  it('keeps a Live Photo whole when its clip can’t be copied, and seals an original left readable', async () => {
    const live = { type: 'photo', attrs: { id: 'p1', original: { id: 'p1-original', name: 'A.HEIC', mime: 'image/heic', size: 4, width: 1, height: 1 }, motion: { id: 'p1-motion', mime: 'video/mp4', size: 4 } } };
    const left = { type: 'photo', attrs: { id: 'p2', original: { id: 'p2-original', name: 'B.HEIC', mime: 'image/heic', size: 4, width: 1, height: 1 } } };
    const card = note('n1', 'Day', { vaultId: 'diary', content: doc(live, left) });
    const t = setup([card], [stored('p1'), stored('p1-original'), stored('p1-motion'), stored('p2', { sealed: 1 }), stored('p2-original')], [], ['p1-motion']);
    expect(await resealVaults(t.deps, [{ vaultId: 'diary', seal: true }])).toEqual({ failed: 1, unknown: 0 });
    expect(t.updates[0][1].content).toEqual(doc(live, { type: 'photo', attrs: { id: 'new-2', original: { ...left.attrs.original, id: 'new-2-original' } } }));
    // The copy of its original made before the clip failed goes; nothing of its own does.
    expect(t.forgotten).toEqual(['new-1-original']);
    expect(t.replaced).toEqual([{ id: 'new-1-original', by: null }, { id: 'p2-original', by: 'new-2-original' }, { id: 'p2', by: 'new-2' }]);
  });

  it('takes where a photo was taken out of its original as a space that doesn’t share it is encrypted, and moves its place', async () => {
    const shot = { type: 'photo', attrs: { id: 'p1', original: { id: 'p1-original', name: 'IMG.HEIC', mime: 'image/heic', size: 40, width: 1, height: 1 } } };
    const card = note('n1', 'Day', { vaultId: 'diary', content: doc(shot) });
    const t = setup([card], [stored('p1'), stored('p1-original', { name: 'IMG.HEIC' })]);
    const cleaned: (boolean | 'video' | undefined)[] = [];
    const moves: unknown[] = [];
    const patch: [number, Uint8Array][] = [[3, new Uint8Array([1])]];
    await resealVaults(
      {
        ...t.deps,
        copyAs: async (id, ...rest) => (cleaned.push(rest[4]), id.endsWith('-original') ? patch : true),
        sharesPlaces: () => false,
        moved: async (...args) => void moves.push(args),
      },
      [{ vaultId: 'diary', seal: true }],
    );
    expect(cleaned).toEqual([true, undefined]);
    expect(moves).toEqual([[[{ id: 'p1-original', by: 'new-1-original' }, { id: 'p1', by: 'new-1' }], 'diary', { 'new-1-original': patch }, true]]);
  });

  it('rolls back partial unsealed copies when decrypting a vault hits failed or unknown attachments, and commits when all succeed', async () => {
    const card = note('n1', 'Day', { vaultId: 'diary', content: doc(photo('p1'), photo('p2'), photo('p3'), photo('p4')) });
    const kept = (id: string): PhotoRecord => ({ id, vaultId: 'diary', blob: new Blob([]), mime: 'application/octet-stream', width: null, height: null, sealed: 1, uploaded: 0, addedAt: 0 });
    const t = setup([card], [stored('p1', { sealed: 1 }), stored('p2')], [kept('p3'), kept('p5')], ['p3']);
    card.content = doc(photo('p1'), photo('p2'), photo('p3'), photo('p4'), photo('p5'));
    // Partial failure while turning off encryption must NOT leave plaintext copies in IDB or rewrite cards.
    expect(await resealVaults(t.deps, [{ vaultId: 'diary', seal: false }])).toEqual({ failed: 1, unknown: 1 });
    expect(t.copies.map((c) => c.slice(0, 3))).toEqual([['p1', 'new-1', false], ['p5', 'new-5', false]]);
    expect(t.forgotten).toEqual(['new-1', 'new-5']);
    expect(t.updates).toEqual([]);

    // When every sealed attachment succeeds, all cards rewrite cleanly and unsynced sealed originals are forgotten.
    const card2 = note('n2', 'All ok', { vaultId: 'diary', content: doc(photo('p1'), photo('p2'), photo('p5')) });
    const t2 = setup([card2], [stored('p1', { sealed: 1 }), stored('p2')], [kept('p5')]);
    expect(await resealVaults(t2.deps, [{ vaultId: 'diary', seal: false }])).toEqual({ failed: 0, unknown: 0 });
    expect(t2.copies.map((c) => c.slice(0, 3))).toEqual([['p1', 'new-1', false], ['p5', 'new-3', false]]);
    expect(t2.forgotten).toEqual(['p5']);
    expect(t2.updates).toEqual([['n2', { content: doc(photo('new-1'), photo('p2'), photo('new-3')) }]]);
  });

  it('keeps an edit made to an entry while its photos were being copied', async () => {
    const swam = { type: 'paragraph', content: [{ type: 'text', text: 'Swam to the island.' }] };
    const cards: Card[] = [note('n1', 'Day', { vaultId: 'diary', content: doc(photo('p1')) })];
    const t = setup(cards, [stored('p1')]);
    const copy = t.deps.copyAs;
    t.deps.copyAs = async (...args) => {
      // Typed while a long video was being sealed.
      cards[0] = { ...cards[0], content: doc(photo('p1'), swam) };
      return copy(...args);
    };
    await resealVaults(t.deps, [{ vaultId: 'diary', seal: true }]);
    expect(t.updates).toEqual([['n1', { content: doc(photo('new-1'), swam) }]]);
  });

  it('counts one sealed for another vault as not sealed for this one', async () => {
    const card = note('n1', 'Moved', { vaultId: 'diary', content: doc(photo('p1')) });
    const t = setup([card], [stored('p1', { sealed: 1, vault_id: 'journal' })]);
    await resealVaults(t.deps, [{ vaultId: 'diary', seal: true }]);
    expect(t.copies.map((c) => c[0])).toEqual(['p1']);
  });

  it('drops a still that couldn’t be copied', () => {
    expect(withCopies(doc(video('v1', 'v1-poster')), new Map([['v1', 'v2'], ['v1-poster', null]]))).toEqual(doc(video('v2', null)));
  });

  it('treats an unuploaded companion whose parent is not yet on the server as unknown instead of stripping it', async () => {
    const original = { id: 'p-new-original', name: 'IMG.HEIC', mime: 'image/heic', size: 40, width: 4032, height: 3024 };
    const shot = { type: 'photo', attrs: { id: 'p-new', original } };
    const card = note('n1', 'Fresh', { vaultId: 'diary', content: doc(shot) });
    const localPhoto: PhotoRecord = { id: 'p-new', vaultId: 'diary', blob: new Blob([]), mime: 'image/jpeg', width: 1, height: 1, uploaded: 0, addedAt: 1000 };
    // Neither p-new nor p-new-original is in server `stored` yet, and p-new-original isn't in `local` here (e.g. uploaded from another device).
    const t = setup([card], [], [localPhoto]);
    expect(await resealVaults(t.deps, [{ vaultId: 'diary', seal: true }])).toEqual({ failed: 0, unknown: 1 });
    expect(t.updates).toEqual([]);
  });
});
