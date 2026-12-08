import { encodeDescriptor, type DetectedFace, type PeopleData } from '../domain/photoPeople';

/** Generates a clean SVG avatar data URL for seeded demo people (since demo photos are minimal illustrations). */
function demoAvatar(initials: string, bg: string): string {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 96"><rect width="96" height="96" fill="${bg}"/><circle cx="48" cy="36" r="17" fill="#fff" opacity=".92"/><path d="M20 88c2-18 14-28 28-28s26 10 28 28" fill="#fff" opacity=".92"/><text x="48" y="42" text-anchor="middle" font-family="system-ui,sans-serif" font-size="14" font-weight="700" fill="${bg}">${initials}</text></svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

/** Deterministic 128-dim unit-like descriptor for demo people clusters. */
function demoDescriptor(seed: number): string {
  const arr = new Float32Array(128);
  for (let i = 0; i < 128; i++) arr[i] = Math.sin((i + 1) * seed) * 0.15;
  return encodeDescriptor(arr);
}

/**
 * Sample on-device People data seeded once for the demo account's illustrative photos (whose vector shapes don't have
 * photographic faces) so People filtering, renaming, merging, search-by-name, and Details face chips can be tried out
 * of the box against `npm run demo`. Real uploaded photos are scanned by `@vladmandic/face-api` on-device.
 */
export function buildDemoPeople(items: readonly { id: string; vaultId: string }[]): PeopleData | null {
  const byId = new Map(items.map((i) => [i.id, i.vaultId]));
  const beachVault = byId.get('demo-photo-beach-family');
  const cakeVault = byId.get('demo-photo-cake');
  const lakeVault = byId.get('demo-photo-lake-retake');
  if (!beachVault && !cakeVault && !lakeVault) return null;

  const samAvatar = demoAvatar('S', '#2b7a78');
  const avaAvatar = demoAvatar('A', '#d97706');
  const samDesc = demoDescriptor(1.7);
  const avaDesc = demoDescriptor(4.3);
  const now = Date.now();
  const faces: DetectedFace[] = [];
  const scanned: string[] = [];

  if (beachVault) {
    scanned.push('demo-photo-beach-family');
    faces.push(
      { id: 'demo-face-sam-1', photoId: 'demo-photo-beach-family', vaultId: beachVault, box: { x: 0.28, y: 0.48, w: 0.14, h: 0.18 }, descriptor: samDesc, personId: 'demo-person-sam', avatar: samAvatar },
      { id: 'demo-face-ava-1', photoId: 'demo-photo-beach-family', vaultId: beachVault, box: { x: 0.45, y: 0.56, w: 0.12, h: 0.16 }, descriptor: avaDesc, personId: 'demo-person-ava', avatar: avaAvatar },
    );
  }
  if (lakeVault) {
    scanned.push('demo-photo-lake-retake');
    faces.push({
      id: 'demo-face-sam-2',
      photoId: 'demo-photo-lake-retake',
      vaultId: lakeVault,
      box: { x: 0.42, y: 0.4, w: 0.14, h: 0.18 },
      descriptor: samDesc,
      personId: 'demo-person-sam',
      avatar: samAvatar,
    });
  }
  if (cakeVault) {
    scanned.push('demo-photo-cake');
    faces.push({
      id: 'demo-face-ava-2',
      photoId: 'demo-photo-cake',
      vaultId: cakeVault,
      box: { x: 0.36, y: 0.34, w: 0.16, h: 0.2 },
      descriptor: avaDesc,
      personId: 'demo-person-ava',
      avatar: avaAvatar,
    });
  }

  const people = [];
  if (faces.some((f) => f.personId === 'demo-person-sam')) {
    people.push({ id: 'demo-person-sam', name: 'Sam', coverFaceId: faces.find((f) => f.personId === 'demo-person-sam')!.id, updatedAt: now });
  }
  if (faces.some((f) => f.personId === 'demo-person-ava')) {
    people.push({ id: 'demo-person-ava', name: 'Ava', coverFaceId: faces.find((f) => f.personId === 'demo-person-ava')!.id, updatedAt: now });
  }
  return people.length ? { scanned, faces, people } : null;
}
