import { describe, expect, it } from 'vitest';
import {
  assignFacesToPeople,
  decodeDescriptor,
  EMPTY_PEOPLE,
  encodeDescriptor,
  faceDistance,
  mergePeople,
  peopleInPhoto,
  photosMatchingPersonQuery,
  removeFaceFromPerson,
  renamePerson,
  toggleHidePerson,
  visiblePeople,
} from './photoPeople';

const vec = (base: number, jitter = 0) => {
  const out = new Float32Array(128);
  for (let i = 0; i < 128; i++) out[i] = (i % 4 === 0 ? base : 0) + jitter * ((i % 3) - 1);
  return encodeDescriptor(out);
};

describe('photoPeople', () => {
  it('round-trips Float32 face descriptors through compact base64', () => {
    const raw = Float32Array.from({ length: 128 }, (_, i) => (i - 64) / 100);
    const decoded = decodeDescriptor(encodeDescriptor(raw))!;
    expect(decoded.length).toBe(128);
    expect(faceDistance(raw, decoded)).toBeCloseTo(0, 5);
  });

  it('clusters matching faces across photos while keeping two faces in the same photo separate', () => {
    let seq = 0;
    const nextId = () => `p-${++seq}`;
    const d1 = assignFacesToPeople(
      EMPTY_PEOPLE,
      [
        { id: 'f1', photoId: 'img-1', vaultId: 'v1', box: { x: 0.1, y: 0.1, w: 0.2, h: 0.2 }, descriptor: vec(0.1), avatar: 'a1' },
        { id: 'f2', photoId: 'img-1', vaultId: 'v1', box: { x: 0.5, y: 0.1, w: 0.2, h: 0.2 }, descriptor: vec(0.1, 0.01), avatar: 'a2' },
        { id: 'f3', photoId: 'img-2', vaultId: 'v1', box: { x: 0.2, y: 0.2, w: 0.2, h: 0.2 }, descriptor: vec(0.1, 0.002), avatar: 'a3' },
        { id: 'f4', photoId: 'img-3', vaultId: 'v-secret', box: { x: 0.2, y: 0.2, w: 0.2, h: 0.2 }, descriptor: vec(0.9), avatar: 'a4' },
      ],
      ['img-1', 'img-2', 'img-3'],
      100,
      nextId,
    );

    // f1 and f2 are in the same photo so they stay distinct people; f3 joins f1's cluster; f4 is in v-secret.
    expect(d1.people.map((p) => p.id)).toEqual(['p-1', 'p-2', 'p-3']);
    expect(d1.faces.find((f) => f.id === 'f3')?.personId).toBe('p-1');

    // Locked/disallowed vault faces are never exposed in visiblePeople.
    const openOnly = visiblePeople(d1, new Set(['v1']));
    expect(openOnly.map((p) => p.id)).toEqual(['p-1', 'p-2']);
    expect(openOnly[0].photoIds).toEqual(['img-1', 'img-2']);
  });

  it('supports renaming, searching by person name, merging, detaching a wrong match, and hiding', () => {
    let seq = 0;
    const nextId = () => `p-${++seq}`;
    let data = assignFacesToPeople(
      EMPTY_PEOPLE,
      [
        { id: 'f1', photoId: 'img-1', vaultId: 'v1', box: { x: 0, y: 0, w: 0.2, h: 0.2 }, descriptor: vec(0.1), avatar: 'a1' },
        { id: 'f2', photoId: 'img-2', vaultId: 'v1', box: { x: 0, y: 0, w: 0.2, h: 0.2 }, descriptor: vec(0.9), avatar: 'a2' },
      ],
      ['img-1', 'img-2'],
      100,
      nextId,
    );
    data = renamePerson(data, 'p-1', 'Sam');
    expect([...photosMatchingPersonQuery(data, new Set(['v1']), 'sa')]).toEqual(['img-1']);

    // Merge p-2 into p-1 -> both photos belong to Sam.
    data = mergePeople(data, 'p-2', 'p-1');
    expect(visiblePeople(data, new Set(['v1']))).toHaveLength(1);
    expect(visiblePeople(data, new Set(['v1']))[0].photoIds).toEqual(['img-1', 'img-2']);

    // Detach f2 ("Not this person") -> splits back into its own person.
    data = removeFaceFromPerson(data, 'f2', 200, nextId);
    expect(peopleInPhoto(data, 'img-2', new Set(['v1']))[0].person.id).toBe('p-3');

    // Hide p-3 -> hidden from default visiblePeople.
    data = toggleHidePerson(data, 'p-3');
    expect(visiblePeople(data, new Set(['v1'])).map((p) => p.id)).toEqual(['p-1']);
    expect(visiblePeople(data, new Set(['v1']), true).map((p) => p.id)).toEqual(['p-1', 'p-3']);
  });
});
