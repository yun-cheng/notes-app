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

  it('renders clean printable HTML with escaped text and inline images', () => {
    const index = buildIndex(sampleCards);
    const imgs = new Map([['photo-abc', 'data:image/jpeg;base64,AQIDBA==']]);
    const html = cardsToPrintableHtml(index, sampleCards, { title: 'Japan <2026>', imageDataUrls: imgs });
    expect(html).toContain('<title>Japan &lt;2026&gt;</title>');
    expect(html).toContain('Kyoto Trip');
    expect(html).toContain('data:image/jpeg;base64,AQIDBA==');
    expect(html).toContain('#Travel');
  });

  it('generates valid RFC 5545 .ics calendar for timed and multi-day todos', () => {
    const ics = todosToIcs(sampleCards, { calendarName: 'My Tasks', now: 1_700_000_000_000 });
    expect(ics).toContain('BEGIN:VCALENDAR');
    expect(ics).toContain('X-WR-CALNAME:My Tasks');
    expect(ics).toContain('SUMMARY:Book Shinkansen');
    expect(ics).toContain('DTSTART:20261015T090000');
    expect(ics).toContain('DTEND:20261015T100000');
    expect(ics).toContain('SUMMARY:All-day packing');
    expect(ics).toContain('DTSTART;VALUE=DATE:20261012');
    expect(ics).toContain('DTEND;VALUE=DATE:20261015');
  });

  it('builds a valid Web Clipper bookmarklet URL and resists HTML/SVG XSS & special filenames', async () => {
    const href = makeWebClipperBookmarklet('https://notes.example.com/');
    expect(href.startsWith('javascript:')).toBe(true);
    expect(decodeURIComponent(href)).toContain('https://notes.example.com/capture');

    // Special chars (#, parentheses) in attachment filenames are safely percent-encoded in Markdown links
    const trickyCard: Card = {
      id: 'note-tricky',
      vaultId: 'v1',
      type: 'note',
      title: 'Special',
      content: {
        type: 'doc',
        content: [
          { type: 'heading', attrs: { level: Number.NaN }, content: [{ type: 'text', text: 'Safe Heading' }] },
          { type: 'photo', attrs: { id: 'p-svg', alt: 'XSS' } },
          { type: 'file', attrs: { id: 'f-tricky', name: 'report #1 (final).pdf' } },
        ],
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

    // Reject SVG and quote-injection data URLs + sanitize NaN heading level
    const html = cardsToPrintableHtml(idx, [trickyCard], {
      title: 'Security',
      imageDataUrls: new Map([['p-svg', 'data:image/svg+xml;base64,PHN2Zy8+" onerror="alert(1)']]),
    });
    expect(html).toContain('<h2>Safe Heading</h2>');
    expect(html).not.toContain('onerror=');
    expect(html).not.toContain('image/svg+xml');

    // RFC 5545 VEVENT uses STATUS:CONFIRMED (never STATUS:COMPLETED) and rolls 23:30 across midnight
    const lateTodo: Card = {
      id: 'todo-late',
      vaultId: 'v1',
      type: 'todo',
      title: '🚀'.repeat(25) + ' Late task',
      status: 'done',
      due: '2026-10-15',
      dueTime: '23:30',
      completedAt: 1_700_000_000_000,
      content: { type: 'doc', content: [] },
      tags: [],
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
      deleted: false,
      seq: 6,
    };
    const ics = todosToIcs([lateTodo], { includeDone: true, now: 1_700_000_000_000 });
    expect(ics).toContain('DTSTART:20261015T233000');
    expect(ics).toContain('DTEND:20261016T003000');
    expect(ics).toContain('STATUS:CONFIRMED');
    expect(ics).not.toContain('STATUS:COMPLETED');
  });
});
