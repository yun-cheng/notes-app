import { unzipSync, strFromU8 } from 'fflate';
import { describe, expect, it } from 'vitest';
import { buildIndex } from './cardIndex';
import { buildMarkdownMediaZip, cardsToPrintableHtml, makeWebClipperBookmarklet, todosToIcs } from './richExport';
import type { Card } from './types';

describe('richExport (Markdown+Media ZIP, Printable HTML, Outgoing ICS, Web Clipper)', () => {
  const sampleCards: Card[] = [
    {
      id: 'tag-1',
      vaultId: 'v1',
      type: 'tag',
      title: 'Travel',
      pinned: false,
      content: { type: 'doc', content: [] },
      tags: [],
      createdAt: 1000,
      updatedAt: 1000,
      deleted: false,
      seq: 1,
    },
    {
      id: 'note-1',
      vaultId: 'v1',
      type: 'note',
      title: 'Kyoto Trip',
      content: {
        type: 'doc',
        content: [
          { type: 'paragraph', content: [{ type: 'text', text: 'Fushimi Inari at sunrise' }] },
          { type: 'photo', attrs: { id: 'photo-abc', alt: 'Torii gates' } },
          { type: 'file', attrs: { id: 'file-pdf', name: 'rail-pass.pdf' } },
        ],
      },
      tags: ['tag-1'],
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
      deleted: false,
      seq: 2,
    },
    {
      id: 'todo-1',
      vaultId: 'v1',
      type: 'todo',
      title: 'Book Shinkansen',
      status: 'open',
      due: '2026-10-15',
      dueTime: '09:00',
      start: null,
      completedAt: null,
      content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Window seat E' }] }] },
      tags: ['tag-1'],
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
      deleted: false,
      seq: 3,
    },
    {
      id: 'todo-2',
      vaultId: 'v1',
      type: 'todo',
      title: 'All-day packing',
      status: 'open',
      due: '2026-10-14',
      start: '2026-10-12',
      completedAt: null,
      content: { type: 'doc', content: [] },
      tags: [],
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
      deleted: false,
      seq: 4,
    },
  ];

  it('builds Markdown + Media ZIP with assets/ and rewritten relative links', async () => {
    const index = buildIndex(sampleCards);
    const blobs: Record<string, Blob> = {
      'photo-abc': new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'image/jpeg' }),
      'file-pdf': new Blob([new Uint8Array([5, 6, 7])], { type: 'application/pdf' }),
    };

    const res = await buildMarkdownMediaZip(index, sampleCards, async (id) => blobs[id] ?? null);
    expect(res.cardCount).toBe(4);
    expect(res.assetCount).toBe(2);

    const files = unzipSync(res.zipBytes);
    expect(Object.keys(files)).toContain('notes/Kyoto Trip.md');
    expect(Object.keys(files)).toContain('assets/photo-abc.jpg');
    expect(Object.keys(files)).toContain('assets/rail-pass.pdf');

    const md = strFromU8(files['notes/Kyoto Trip.md']);
    expect(md).toContain('![Torii gates](../assets/photo-abc.jpg)');
    expect(md).toContain('[rail-pass.pdf](../assets/rail-pass.pdf)');
  });

  it('fetches edited photo renders, skips unreferenced RAW/motion/deleted media, and deduplicates packed assets', async () => {
    const editedCard: Card = {
      id: 'note-edited',
      vaultId: 'v1',
      type: 'note',
      title: 'Edited Photo',
      content: {
        type: 'doc',
        content: [
          {
            type: 'photo',
            attrs: {
              id: 'photo-base',
              alt: 'Sunset',
              edited: 'photo-edited-v2',
              original: { id: 'photo-raw-dng', name: 'IMG_001.DNG' },
              motion: { id: 'photo-live-mov' },
            },
          },
          { type: 'photo', attrs: { id: 'photo-alias', alt: 'Same edit', edited: 'photo-edited-v2' } },
          { type: 'file', attrs: { id: 'file-audio', name: 'memo', mime: 'audio/mp4' } },
        ],
      },
      tags: [],
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
      deleted: false,
      seq: 5,
    };
    const deletedCard: Card = {
      id: 'note-deleted',
      vaultId: 'v1',
      type: 'note',
      title: 'Trashed',
      content: { type: 'doc', content: [{ type: 'photo', attrs: { id: 'photo-trashed' } }] },
      tags: [],
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
      deleted: true,
      seq: 6,
    };
    const requested: string[] = [];
    const index = buildIndex([editedCard, deletedCard]);
    const res = await buildMarkdownMediaZip(index, [editedCard, deletedCard], async (id) => {
      requested.push(id);
      if (id === 'photo-edited-v2') return new Blob([new Uint8Array([9, 8, 7])], { type: 'image/jpeg' });
      if (id === 'file-audio') return new Blob([new Uint8Array([1, 2])], { type: '' });
      return null;
    });

    expect(requested).toEqual(['photo-edited-v2', 'file-audio']);
    expect(requested).not.toContain('photo-raw-dng');
    expect(requested).not.toContain('photo-live-mov');
    expect(requested).not.toContain('photo-trashed');
    expect(res.cardCount).toBe(1);
    expect(res.assetCount).toBe(2);

    const files = unzipSync(res.zipBytes);
    expect(Object.keys(files)).toContain('assets/photo-base.jpg');
    expect(Object.keys(files)).toContain('assets/memo.m4a');
    const md = strFromU8(files['notes/Edited Photo.md']);
    expect(md).toContain('![Sunset](../assets/photo-base.jpg)');
    expect(md).toContain('![Same edit](../assets/photo-base.jpg)');
  });

  it('percent-encodes special characters (# and parentheses) in Markdown asset links', async () => {
    const trickyCard: Card = {
      id: 'note-tricky',
      vaultId: 'v1',
      type: 'note',
      title: 'Special',
      content: {
        type: 'doc',
        content: [{ type: 'file', attrs: { id: 'f-tricky', name: 'report #1 (final).pdf' } }],
      },
      tags: [],
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
      deleted: false,
      seq: 5,
    };
    const idx = buildIndex([trickyCard]);
    const zipRes = await buildMarkdownMediaZip(idx, [trickyCard], async (id) =>
      id === 'f-tricky' ? new Blob([new Uint8Array([1, 2])], { type: 'application/pdf' }) : null,
    );
    const md = strFromU8(unzipSync(zipRes.zipBytes)['notes/Special.md']);
    expect(md).toContain('(../assets/report%20%231%20%28final%29.pdf)');
  });

  it('renders clean printable HTML with escaped text, inline images, stack entries, and SVG XSS protection', () => {
    const stackCard: Card = {
      id: 'stack-1',
      vaultId: 'v1',
      type: 'note',
      title: 'Trip Itinerary',
      stack: ['note-1', 'todo-1'],
      content: {
        type: 'doc',
        content: [
          { type: 'heading', attrs: { level: Number.NaN }, content: [{ type: 'text', text: 'Safe Heading' }] },
          { type: 'photo', attrs: { id: 'p-svg', alt: 'XSS' } },
        ],
      },
      tags: [],
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
      deleted: false,
      seq: 7,
    };
    const all = [...sampleCards, stackCard];
    const index = buildIndex(all);
    const imgs = new Map([
      ['photo-abc', 'data:image/jpeg;base64,AQIDBA=='],
      ['p-svg', 'data:image/svg+xml;base64,PHN2Zy8+" onerror="alert(1)'],
    ]);
    const html = cardsToPrintableHtml(index, all, { title: 'Japan <2026>', imageDataUrls: imgs });
    expect(html).toContain('<title>Japan &lt;2026&gt;</title>');
    expect(html).toContain('Kyoto Trip');
    expect(html).toContain('data:image/jpeg;base64,AQIDBA==');
    expect(html).toContain('#Travel');
    expect(html).toContain('In this stack');
    expect(html).toContain('<li>Kyoto Trip</li>');
    expect(html).toContain('<li>Book Shinkansen</li>');
    expect(html).toContain('<h2>Safe Heading</h2>');
    expect(html).not.toContain('onerror=');
    expect(html).not.toContain('image/svg+xml');
  });

  it('generates valid RFC 5545 .ics calendar with folding, escaping, midnight rollover, and cardLink redaction', () => {
    const ics = todosToIcs(sampleCards, { calendarName: 'My Tasks, Q4; Plan', now: 1_700_000_000_000 });
    expect(ics).toContain('BEGIN:VCALENDAR');
    expect(ics).toContain('X-WR-CALNAME:My Tasks\\, Q4\\; Plan');
    expect(ics).toContain('SUMMARY:Book Shinkansen');
    expect(ics).toContain('DTSTART:20261015T090000');
    expect(ics).toContain('DTEND:20261015T100000');
    expect(ics).toContain('SUMMARY:All-day packing');
    expect(ics).toContain('DTSTART;VALUE=DATE:20261012');
    expect(ics).toContain('DTEND;VALUE=DATE:20261015');

    // RFC 5545 VEVENT uses STATUS:CONFIRMED, folds long emoji lines at <=75 UTF-8 octets, rolls 23:30 across midnight, and respects titleOf
    const lateTodo: Card = {
      id: 'todo-late',
      vaultId: 'v1',
      type: 'todo',
      title: '🚀'.repeat(25) + ' Late task',
      status: 'done',
      due: '2026-10-15',
      dueTime: '23:30',
      completedAt: 1_700_000_000_000,
      content: {
        type: 'doc',
        content: [
          {
            type: 'paragraph',
            content: [
              { type: 'text', text: 'Check ' },
              { type: 'cardLink', attrs: { id: 'secret-card', label: 'Top Secret Label' } },
            ],
          },
        ],
      },
      tags: [],
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
      deleted: false,
      seq: 6,
    };
    const lateIcs = todosToIcs([lateTodo], {
      includeDone: true,
      now: 1_700_000_000_000,
      titleOf: (id) => (id === 'secret-card' ? 'Locked' : id),
    });
    expect(lateIcs).toContain('DTSTART:20261015T233000');
    expect(lateIcs).toContain('DTEND:20261016T003000');
    expect(lateIcs).toContain('STATUS:CONFIRMED');
    expect(lateIcs).not.toContain('STATUS:COMPLETED');
    expect(lateIcs).toContain('DESCRIPTION:Check Locked');
    expect(lateIcs).not.toContain('Top Secret Label');
    expect(lateIcs).not.toContain('\uFFFD');

    const rawLines = lateIcs.trimEnd().split('\r\n');
    expect(rawLines.some((l) => l.startsWith(' '))).toBe(true);
    for (const line of rawLines) {
      expect(new TextEncoder().encode(line).byteLength).toBeLessThanOrEqual(75);
    }

    // Repeating todos emit RRULE and view-once todos are never exported to .ics
    const repeating: Card[] = [
      { ...lateTodo, id: 'rep-weekday', status: 'open', dueTime: null, repeat: { unit: 'weekday', every: 1 } },
      { ...lateTodo, id: 'rep-biweekly', status: 'open', dueTime: null, repeat: { unit: 'week', every: 2 } },
      { ...lateTodo, id: 'vo-todo', status: 'open', title: 'Secret view once', viewOnce: true },
    ];
    const repIcs = todosToIcs(repeating, { now: 1_700_000_000_000 });
    expect(repIcs).toContain('RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR');
    expect(repIcs).toContain('RRULE:FREQ=WEEKLY;INTERVAL=2');
    expect(repIcs).not.toContain('Secret view once');
  });

  it('builds a safe Web Clipper bookmarklet URL and falls back on non-http origins', () => {
    const href = makeWebClipperBookmarklet('https://notes.example.com/');
    expect(href.startsWith('javascript:')).toBe(true);
    expect(decodeURIComponent(href)).toContain('https://notes.example.com/capture');

    const unsafe = makeWebClipperBookmarklet('javascript:alert(1)');
    expect(decodeURIComponent(unsafe)).toContain('https://notes.example.com/capture');
    expect(decodeURIComponent(unsafe)).not.toContain('alert(1)');
  });

  it('prevents ZIP Slip on malicious attachment IDs, excludes locked/viewOnce/expired cards, enforces size caps & AbortSignal, and renders rich metadata', async () => {
    const secretLocked: Card = {
      id: 'locked-1',
      vaultId: 'v-locked',
      type: 'note',
      title: 'Vault Secret',
      content: { type: 'doc', content: [{ type: 'photo', attrs: { id: 'photo-locked' } }] },
      tags: [],
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
      deleted: false,
      seq: 10,
    };
    const viewOnceCard: Card = {
      id: 'vo-1',
      vaultId: 'v1',
      type: 'note',
      title: 'Burn Secret',
      viewOnce: true,
      content: { type: 'doc', content: [{ type: 'photo', attrs: { id: 'photo-vo' } }] },
      tags: [],
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
      deleted: false,
      seq: 11,
    };
    const trickyCard: Card = {
      id: 'rich-1',
      vaultId: 'v1',
      type: 'todo',
      title: 'Rich Item',
      status: 'open',
      due: '2026-12-20',
      completedAt: null,
      waiting: true,
      archived: true,
      color: 'blue',
      location: { lat: 37.77, lng: -122.41, label: 'SF' },
      forwardedFrom: 'Dave',
      content: {
        type: 'doc',
        content: [
          { type: 'paragraph', content: [{ type: 'cardLink', attrs: { id: 'vo-1', label: 'Burn Secret' } }] },
          { type: 'photo', attrs: { id: '../../etc/passwd', alt: 'Traversal' } },
          { type: 'file', attrs: { id: 'big-file', name: 'huge.bin' } },
        ],
      },
      tags: [],
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
      deleted: false,
      seq: 12,
    };
    const all = [secretLocked, viewOnceCard, trickyCard];
    const index = buildIndex(all, new Set(['v-locked']));
    const fetched: string[] = [];

    const zipRes = await buildMarkdownMediaZip(
      index,
      all,
      async (id) => {
        fetched.push(id);
        if (id === '../../etc/passwd') return new Blob([new Uint8Array([1, 2, 3])], { type: 'image/jpeg' });
        if (id === 'big-file') return new Blob([new Uint8Array(2048)], { type: 'application/octet-stream' });
        return null;
      },
      undefined,
      { maxAssetBytes: 512, maxTotalBytes: 1024 },
    );

    expect(zipRes.cardCount).toBe(1);
    expect(zipRes.assetCount).toBe(1);
    expect(zipRes.skippedAssets).toBe(1);
    expect(fetched).not.toContain('photo-locked');
    expect(fetched).not.toContain('photo-vo');

    const entries = unzipSync(zipRes.zipBytes);
    for (const entryPath of Object.keys(entries)) {
      expect(entryPath).not.toContain('..');
    }
    const md = strFromU8(entries['todos/Rich Item.md']);
    expect(md).toContain('waiting: true');
    expect(md).toContain('location: "SF (37.77, -122.41)"');
    expect(md).not.toContain('Burn Secret');
    expect(md).not.toContain('Vault Secret');

    // Printable HTML excludes hidden cards and renders rich metadata safely.
    const html = cardsToPrintableHtml(index, all, { title: 'Test' });
    expect(html).not.toContain('Vault Secret');
    expect(html).not.toContain('Burn Secret');
    expect(html).toContain('Waiting');
    expect(html).toContain('SF');

    // AbortSignal aborts cleanly.
    const ctrl = new AbortController();
    ctrl.abort();
    await expect(buildMarkdownMediaZip(index, all, async () => null, undefined, { signal: ctrl.signal })).rejects.toThrow();
  });
});
