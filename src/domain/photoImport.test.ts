import { strToU8, zipSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import { collectImportItems, isJunkPath, matchTakeoutSidecar, parseTakeoutJson, takenFrom } from './photoImport';

describe('parseTakeoutJson', () => {
  it('parses timestamp, non-zero geoData, description, and favorited', () => {
    const json = JSON.stringify({
      title: 'IMG_1001.jpg',
      description: 'Sunset over Kyoto',
      photoTakenTime: { timestamp: '1700000000' },
      creationTime: { timestamp: '1700000500' },
      geoData: { latitude: 35.011636, longitude: 135.768029 },
      favorited: true,
    });
    expect(parseTakeoutJson(json)).toEqual({
      taken: '2023-11-14T22:13:20Z',
      lat: 35.011636,
      lng: 135.768029,
      description: 'Sunset over Kyoto',
      favorite: true,
    });
  });

  it('ignores (0, 0) placeholder coordinates and falls back to geoDataExif and creationTime', () => {
    const json = JSON.stringify({
      creationTime: { timestamp: '1690000000' },
      geoData: { latitude: 0, longitude: 0 },
      geoDataExif: { latitude: 37.7749, longitude: -122.4194 },
    });
    expect(parseTakeoutJson(json)).toEqual({
      taken: '2023-07-22T04:26:40Z',
      lat: 37.7749,
      lng: -122.4194,
    });
  });

  it('returns null for non-Takeout or invalid JSON', () => {
    expect(parseTakeoutJson('{bad')).toBeNull();
    expect(parseTakeoutJson(JSON.stringify({ hello: 'world' }))).toBeNull();
  });
});

describe('matchTakeoutSidecar', () => {
  it('matches standard, supplemental-metadata, numbered duplicates, and title fallback', () => {
    const map = new Map<string, string>([
      ['photos/a.jpg.json', '{"title":"a.jpg"}'],
      ['photos/b.jpg.supplemental-metadata.json', '{"title":"b.jpg"}'],
      ['photos/img_1234.jpg(1).json', '{"title":"IMG_1234.jpg"}'],
    ]);
    const byTitle = new Map<string, string>([['photos/renamed.heic', '{"title":"renamed.heic"}']]);

    expect(matchTakeoutSidecar('Photos/a.jpg', map)).toBe('{"title":"a.jpg"}');
    expect(matchTakeoutSidecar('Photos/b.jpg', map)).toBe('{"title":"b.jpg"}');
    expect(matchTakeoutSidecar('Photos/IMG_1234(1).jpg', map)).toBe('{"title":"IMG_1234.jpg"}');
    expect(matchTakeoutSidecar('Photos/renamed.heic', map, byTitle)).toBe('{"title":"renamed.heic"}');
  });
});

describe('isJunkPath', () => {
  it('filters __MACOSX, .DS_Store, and resource forks', () => {
    expect(isJunkPath('__MACOSX/Takeout/._a.jpg')).toBe(true);
    expect(isJunkPath('Takeout/.DS_Store')).toBe(true);
    expect(isJunkPath('Takeout/._photo.jpg')).toBe(true);
    expect(isJunkPath('Takeout/Google Photos/photo.jpg')).toBe(false);
  });
});

describe('collectImportItems', () => {
  it('unpacks a Google Takeout / iCloud ZIP, pairs Live Photos per folder, and attaches Takeout metadata', async () => {
    const jpgBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
    const movBytes = new Uint8Array(2048);
    const sidecar = JSON.stringify({
      title: 'IMG_0010.JPG',
      description: 'Harbour walk',
      photoTakenTime: { timestamp: '1710000000' },
      geoData: { latitude: 22.3193, longitude: 114.1694 },
      favorited: true,
    });
    const zipped = zipSync({
      '__MACOSX/Takeout/._IMG_0010.JPG': jpgBytes,
      'Takeout/Google Photos/Hong Kong/IMG_0010.JPG': jpgBytes,
      'Takeout/Google Photos/Hong Kong/IMG_0010.JPG.supplemental-metadata.json': strToU8(sidecar),
      'Takeout/Google Photos/Hong Kong/IMG_0010.MOV': movBytes,
      'Takeout/Google Photos/Photos from 2024/clip.mp4': movBytes,
      'Takeout/Google Photos/Photos from 2024/readme.txt': strToU8('notes'),
    });
    const zipFile = new File([zipped as BlobPart], 'takeout.zip', { type: 'application/zip' });

    const plan = await collectImportItems([zipFile]);
    expect(plan.photos).toBe(1);
    expect(plan.videos).toBe(1);
    expect(plan.livePhotos).toBe(1);
    expect(plan.withSidecar).toBe(1);
    expect(plan.skipped).toBe(1);

    const live = plan.items.find((i) => i.kind === 'photo');
    expect(live?.file.name).toBe('IMG_0010.JPG');
    expect(live?.motionVideo?.name).toBe('IMG_0010.MOV');
    // Read from the ZIP only now, unpacked.
    const files = await live!.open();
    expect(new Uint8Array(await files.file.arrayBuffer())).toEqual(jpgBytes);
    expect(files.motionVideo!.size).toBe(2048);
    expect(live?.meta).toEqual({
      taken: '2024-03-09T16:00:00Z',
      lat: 22.3193,
      lng: 114.1694,
      description: 'Harbour walk',
      favorite: true,
      album: 'Hong Kong',
    });
  });
});

describe('takenFrom', () => {
  it('keeps the camera’s own clock when the Takeout record is the same moment, and takes a corrected date', () => {
    // 7:10 in Taipei is the day before in UTC.
    expect(takenFrom('2024-05-03T07:10:00', '2024-05-02T23:10:00Z')).toBe('2024-05-03T07:10:00');
    expect(takenFrom('2024-05-03T07:10:00+08:00', '2024-05-02T23:10:00Z')).toBe('2024-05-03T07:10:00+08:00');
    const corrected = takenFrom('2001-01-01T00:00:00', '2024-05-02T23:10:00Z')!;
    expect(Date.parse(corrected)).toBe(Date.parse('2024-05-02T23:10:00Z'));
    expect(corrected).toMatch(/[+-]\d{2}:\d{2}$/);
    expect(takenFrom('2024-05-03T07:10:00', undefined)).toBe('2024-05-03T07:10:00');
    expect(takenFrom('2024-05-03T07:10:00', 'not-a-date')).toBe('2024-05-03T07:10:00');
    expect(parseTakeoutJson(JSON.stringify({ photoTakenTime: { timestamp: '999999999999999' }, description: 'kept' }))).toEqual({
      description: 'kept',
    });
  });
});
