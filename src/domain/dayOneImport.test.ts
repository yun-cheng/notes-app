import { describe, expect, it } from 'vitest';
import { dayOneCardId, isDayOneJson, parseDayOneExport } from './dayOneImport';

describe('dayOneImport', () => {
  it('parses Day One JSON entries with dates, GPS locations, tags, starred pins, and photo refs', async () => {
    const raw = {
      metadata: { version: '1.0' },
      entries: [
        {
          uuid: 'ABC-123',
          creationDate: '2025-11-15T18:30:00Z',
          modifiedDate: '2025-11-15T19:00:00Z',
          starred: true,
          tags: ['Travel', 'Japan'],
          text: '# Kyoto Evening\n\nWalked through Gion\\.\n![](dayone-moment://PHOTO1)',
          location: {
            latitude: 35.0037,
            longitude: 135.7785,
            placeName: 'Gion',
            localityName: 'Kyoto',
            country: 'Japan',
          },
          photos: [{ md5: 'deadbeef1234', type: 'jpeg' }],
        },
      ],
    };

    expect(isDayOneJson(raw)).toBe(true);
    const entries = parseDayOneExport(raw);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      uuid: 'ABC-123',
      title: 'Kyoto Evening',
      tags: ['Travel', 'Japan'],
      location: { lat: 35.0037, lng: 135.7785, label: 'Gion, Kyoto' },
      media: [{ kind: 'photo', md5: 'deadbeef1234', ext: 'jpeg' }],
    });
    expect(entries[0].pinnedAt).toBe(Date.parse('2025-11-15T18:30:00Z'));

    const id1 = await dayOneCardId('diary', 'ABC-123');
    const id2 = await dayOneCardId('diary', 'ABC-123');
    expect(id1).toBe(id2);
    expect(id1.startsWith('do-')).toBe(true);

    // Single-slash dayone-moment:/video/... is stripped and (0, 0) sentinel location is ignored.
    const edge = parseDayOneExport({
      entries: [
        {
          uuid: 'EDGE-1',
          creationDate: '2025-11-16T10:00:00Z',
          text: 'Clip\n![](dayone-moment:/video/VID1)',
          location: { latitude: 0, longitude: 0 },
        },
      ],
    });
    expect(edge).toHaveLength(1);
    expect(edge[0].location).toBeUndefined();
    expect(JSON.stringify(edge[0].content)).not.toContain('dayone-moment');
  });
});
