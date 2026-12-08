import { tokenize } from './search';

/**
 * On-device People / face clustering domain model (since 2026-12-07): runs 100% locally in the browser and works in
 * encrypted spaces too. Each detected face carries a normalized crop box, a compact 96x96 avatar crop, and a 128-dim
 * Float32 face descriptor (encoded as base64) used to cluster matching faces into People groups.
 */

export interface FaceBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface DetectedFace {
  id: string;
  photoId: string;
  vaultId: string;
  box: FaceBox;
  /** Base64-encoded 128-dim Float32 face descriptor (512 bytes). */
  descriptor: string;
  personId: string;
  /** Compact 96x96 JPEG or SVG data-URL avatar crop so People circles paint immediately offline. */
  avatar: string;
}

export interface PersonRecord {
  id: string;
  name: string;
  hidden?: boolean;
  coverFaceId: string;
  updatedAt: number;
}

export interface PeopleData {
  /** Photo IDs already scanned on this device (even if zero faces were found, so rescanning skips them). */
  scanned: string[];
  faces: DetectedFace[];
  people: PersonRecord[];
}

export interface PersonSummary {
  id: string;
  name: string;
  hidden: boolean;
  avatar: string;
  faceCount: number;
  photoIds: string[];
}

export const EMPTY_PEOPLE: PeopleData = { scanned: [], faces: [], people: [] };

/**
 * Euclidean distance cutoff over 128-dim FaceNet/ResNet34 descriptors (`@vladmandic/face-api`):
 * 0.54 balances recall across lighting/angles against avoiding false merges between different people.
 */
export const FACE_DISTANCE_THRESHOLD = 0.54;

/** Encodes a Float32 face descriptor as compact base64 (~684 chars for 128 floats). */
export function encodeDescriptor(vec: Float32Array | readonly number[]): string {
  const f32 = vec instanceof Float32Array ? vec : Float32Array.from(vec);
  const bytes = new Uint8Array(f32.buffer, f32.byteOffset, f32.byteLength);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

/** Decodes a base64 Float32 face descriptor back into a Float32Array, or null if invalid. */
export function decodeDescriptor(b64: string | null | undefined): Float32Array | null {
  if (!b64) return null;
  try {
    const bin = atob(b64);
    if (!bin.length || bin.length % 4 !== 0) return null;
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new Float32Array(bytes.buffer);
  } catch {
    return null;
  }
}

/** Euclidean distance between two equal-length face descriptors (`Infinity` if mismatched). */
export function faceDistance(a: Float32Array, b: Float32Array): number {
  if (!a.length || a.length !== b.length) return Number.POSITIVE_INFINITY;
  let sum = 0;
  for (let i = 0; i < a.length; i++) {
    const d = a[i] - b[i];
    sum += d * d;
  }
  return Math.sqrt(sum);
}

function centroidOf(vectors: Float32Array[]): Float32Array | null {
  if (!vectors.length) return null;
  const dim = vectors[0].length;
  const out = new Float32Array(dim);
  let count = 0;
  for (const v of vectors) {
    if (v.length !== dim) continue;
    for (let i = 0; i < dim; i++) out[i] += v[i];
    count++;
  }
  if (!count) return null;
  for (let i = 0; i < dim; i++) out[i] /= count;
  return out;
}

/** Faces' descriptors, each decoded once: a scan looks at all of them again for every photo. */
const decoded = new WeakMap<DetectedFace, Float32Array | null>();

/**
 * Assigns newly detected faces to existing People clusters (or creates new clusters) while recording scanned photo IDs.
 * Enforces that two distinct faces in the same photo never collapse onto the same person.
 */
export function assignFacesToPeople(
  existing: PeopleData,
  newFaces: readonly Omit<DetectedFace, 'personId'>[],
  scannedPhotoIds: readonly string[],
  now = Date.now(),
  newPersonId: () => string = () => `person-${crypto.randomUUID()}`,
  threshold = FACE_DISTANCE_THRESHOLD,
): PeopleData {
  const scannedSet = new Set(existing.scanned);
  for (const pid of scannedPhotoIds) scannedSet.add(pid);

  // Drop any stale faces for photos being rescanned so re-running never duplicates faces.
  const rescanning = new Set(scannedPhotoIds);
  const keptFaces = existing.faces.filter((f) => !rescanning.has(f.photoId));
  const people = existing.people.map((p) => ({ ...p }));
  const peopleById = new Map(people.map((p) => [p.id, p]));

  // Build per-person descriptor lists and photo occupancy map.
  const personVecs = new Map<string, Float32Array[]>();
  const photoPeople = new Map<string, Set<string>>();
  for (const f of keptFaces) {
    let v = decoded.get(f);
    if (v === undefined) decoded.set(f, (v = decodeDescriptor(f.descriptor)));
    if (v) {
      const list = personVecs.get(f.personId);
      if (list) list.push(v);
      else personVecs.set(f.personId, [v]);
    }
    const used = photoPeople.get(f.photoId) ?? new Set<string>();
    used.add(f.personId);
    photoPeople.set(f.photoId, used);
  }
  const centroids = new Map<string, Float32Array>();
  for (const [pid, vecs] of personVecs) {
    const c = centroidOf(vecs);
    if (c) centroids.set(pid, c);
  }

  const assigned: DetectedFace[] = [...keptFaces];
  for (const face of newFaces) {
    const vec = decodeDescriptor(face.descriptor);
    const usedInPhoto = photoPeople.get(face.photoId) ?? new Set<string>();
    let bestId: string | null = null;
    let bestDist = threshold;
    if (vec) {
      for (const [pid, centroid] of centroids) {
        if (usedInPhoto.has(pid) || !peopleById.has(pid)) continue;
        const dist = faceDistance(vec, centroid);
        if (dist <= bestDist) {
          bestDist = dist;
          bestId = pid;
        }
      }
    }
    if (!bestId) {
      bestId = newPersonId();
      const created: PersonRecord = { id: bestId, name: '', coverFaceId: face.id, updatedAt: now };
      people.push(created);
      peopleById.set(bestId, created);
    }
    assigned.push({ ...face, personId: bestId });
    usedInPhoto.add(bestId);
    photoPeople.set(face.photoId, usedInPhoto);
    if (vec) {
      const list = personVecs.get(bestId) ?? [];
      list.push(vec);
      personVecs.set(bestId, list);
      const c = centroidOf(list);
      if (c) centroids.set(bestId, c);
    }
  }

  return pruneEmptyPeople({ scanned: [...scannedSet], faces: assigned, people });
}

/** Removes any person who no longer has faces and repairs coverFaceId if its cover face was removed. */
function pruneEmptyPeople(data: PeopleData): PeopleData {
  const facesByPerson = new Map<string, DetectedFace[]>();
  for (const f of data.faces) {
    const list = facesByPerson.get(f.personId);
    if (list) list.push(f);
    else facesByPerson.set(f.personId, [f]);
  }
  const people: PersonRecord[] = [];
  for (const p of data.people) {
    const list = facesByPerson.get(p.id);
    if (!list?.length) continue;
    const hasCover = list.some((f) => f.id === p.coverFaceId);
    people.push(hasCover ? p : { ...p, coverFaceId: list[0].id });
  }
  return { scanned: data.scanned, faces: data.faces, people };
}

export function renamePerson(data: PeopleData, personId: string, name: string, now = Date.now()): PeopleData {
  const trimmed = name.trim().slice(0, 60);
  return {
    ...data,
    people: data.people.map((p) => (p.id === personId ? { ...p, name: trimmed, updatedAt: now } : p)),
  };
}

/** Merges `sourceId` into `targetId`, preserving `targetId`'s name (or adopting `sourceId`'s if `targetId` is unnamed). */
export function mergePeople(data: PeopleData, sourceId: string, targetId: string, now = Date.now()): PeopleData {
  if (sourceId === targetId) return data;
  const source = data.people.find((p) => p.id === sourceId);
  const target = data.people.find((p) => p.id === targetId);
  if (!source || !target) return data;
  const nextName = target.name || source.name;
  const faces = data.faces.map((f) => (f.personId === sourceId ? { ...f, personId: targetId } : f));
  const people = data.people
    .filter((p) => p.id !== sourceId)
    .map((p) => (p.id === targetId ? { ...p, name: nextName, hidden: false, updatedAt: now } : p));
  return pruneEmptyPeople({ ...data, faces, people });
}

/** Detaches a mis-clustered face ("Not this person") into its own separate person group. */
export function removeFaceFromPerson(
  data: PeopleData,
  faceId: string,
  now = Date.now(),
  newPersonId: () => string = () => `person-${crypto.randomUUID()}`,
): PeopleData {
  const target = data.faces.find((f) => f.id === faceId);
  if (!target) return data;
  const siblings = data.faces.filter((f) => f.personId === target.personId);
  // If this face is already alone in its person, drop the face instead of spawning an identical singleton.
  if (siblings.length <= 1) {
    return pruneEmptyPeople({ ...data, faces: data.faces.filter((f) => f.id !== faceId) });
  }
  const splitId = newPersonId();
  const faces = data.faces.map((f) => (f.id === faceId ? { ...f, personId: splitId } : f));
  const people = [...data.people, { id: splitId, name: '', coverFaceId: faceId, updatedAt: now }];
  return pruneEmptyPeople({ ...data, faces, people });
}

export function toggleHidePerson(data: PeopleData, personId: string, now = Date.now()): PeopleData {
  return {
    ...data,
    people: data.people.map((p) => (p.id === personId ? { ...p, hidden: !p.hidden, updatedAt: now } : p)),
  };
}

/**
 * Visible People groups restricted strictly to faces inside `allowedVaults` (so locked private/encrypted spaces never
 * leak faces or counts). Named people appear first, then by photo count descending.
 */
export function visiblePeople(data: PeopleData, allowedVaults: ReadonlySet<string>, includeHidden = false): PersonSummary[] {
  const facesByPerson = new Map<string, DetectedFace[]>();
  for (const f of data.faces) {
    if (!allowedVaults.has(f.vaultId)) continue;
    const list = facesByPerson.get(f.personId);
    if (list) list.push(f);
    else facesByPerson.set(f.personId, [f]);
  }
  const out: PersonSummary[] = [];
  for (const p of data.people) {
    if (p.hidden && !includeHidden) continue;
    const faces = facesByPerson.get(p.id);
    if (!faces?.length) continue;
    const cover = faces.find((f) => f.id === p.coverFaceId) ?? faces[0];
    const photoIds = [...new Set(faces.map((f) => f.photoId))];
    out.push({
      id: p.id,
      name: p.name,
      hidden: !!p.hidden,
      avatar: cover.avatar,
      faceCount: faces.length,
      photoIds,
    });
  }
  out.sort((a, b) => Number(!!b.name) - Number(!!a.name) || b.photoIds.length - a.photoIds.length || a.name.localeCompare(b.name));
  return out;
}

/** People detected in one specific photo (within allowed spaces), for the photo viewer Details panel. */
export function peopleInPhoto(data: PeopleData, photoId: string, allowedVaults: ReadonlySet<string>): { face: DetectedFace; person: PersonRecord }[] {
  const byId = new Map(data.people.map((p) => [p.id, p]));
  const out: { face: DetectedFace; person: PersonRecord }[] = [];
  for (const face of data.faces) {
    if (face.photoId !== photoId || !allowedVaults.has(face.vaultId)) continue;
    const person = byId.get(face.personId);
    if (person) out.push({ face, person });
  }
  return out;
}

/** Photo IDs belonging to any named person matching every token in `query` (prefix match). */
export function photosMatchingPersonQuery(data: PeopleData, allowedVaults: ReadonlySet<string>, query: string): Set<string> {
  const qTokens = tokenize(query.toLowerCase());
  const out = new Set<string>();
  if (!qTokens.length) return out;
  for (const person of visiblePeople(data, allowedVaults, true)) {
    if (!person.name) continue;
    const pTokens = tokenize(person.name.toLowerCase());
    if (qTokens.every((q) => pTokens.some((t) => t.startsWith(q)))) {
      for (const photoId of person.photoIds) out.add(photoId);
    }
  }
  return out;
}
