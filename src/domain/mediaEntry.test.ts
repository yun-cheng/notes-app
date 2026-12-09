import { describe, expect, it } from 'vitest';
import { displayTitle } from './content';
import { entriesFromDoc } from './entry';
import { captionParagraph, detectPureMediaKind, extractShortCaption, groupMediaBatches, isPureMedia, mediaCaption, mediaKindOf, photoCaptionIn, pureMediaPayload, splitPureMediaEntries, withMediaCaption } from './mediaEntry';
import { doc, note, p, text } from './testFixtures';
import type { JSONNode, NoteCard } from './types';

const photo = (id: string): JSONNode => ({ type: 'photo', attrs: { id, width: 800, height: 600 } });
const video = (id: string, name = 'clip.mp4'): JSONNode => ({ type: 'file', attrs: { id, name, mime: 'video/mp4', size: 1200, duration: 5 } });
const voice = (id: string): JSONNode => ({ type: 'file', attrs: { id, name: 'Voice.webm', mime: 'audio/webm', size: 400, duration: 3 } });
const pdf = (id: string, name = 'Plan.pdf'): JSONNode => ({ type: 'file', attrs: { id, name, mime: 'application/pdf', size: 900 } });

describe('pure media entries', () => {
  it('turns single media sends with optional captions into pure media entries', () => {
    const entries = entriesFromDoc(doc(photo('p1'), p(text('Sunset from the pier #travel'))), '2026-12-06');
    const split = splitPureMediaEntries(entries, () => 'batch-1');
    expect(split).toHaveLength(1);
    expect(split[0].media).toBe('photo');
    expect(split[0].batch).toBeUndefined();
    expect(split[0].tags).toEqual(['travel']);
    expect(detectPureMediaKind(split[0].content)).toBe('photo');

    const vEntries = splitPureMediaEntries(entriesFromDoc(doc(video('v1')), '2026-12-06'), () => 'b');
    expect(vEntries[0].media).toBe('video');

    const aEntries = splitPureMediaEntries(entriesFromDoc(doc(voice('a1')), '2026-12-06'), () => 'b');
    expect(aEntries[0].media).toBe('audio');

    const fEntries = splitPureMediaEntries(entriesFromDoc(doc(pdf('f1')), '2026-12-06'), () => 'b');
    expect(fEntries[0].media).toBe('file');
  });

  it('splits multi-photo/video sends into one entry per item sharing a batch ID, with caption on the first', () => {
    const entries = entriesFromDoc(doc(photo('p1'), photo('p2'), video('v1'), p(text('Kyoto walk #japan'))), '2026-12-06');
    const split = splitPureMediaEntries(entries, () => 'batch-kyoto');
    expect(split).toHaveLength(3);
    expect(split.map((e) => [e.media, e.batch, e.tags])).toEqual([
      ['photo', 'batch-kyoto', ['japan']],
      ['photo', 'batch-kyoto', ['japan']],
      ['video', 'batch-kyoto', ['japan']],
    ]);
    // Caption sits on the first entry alone so the collage shows one caption underneath.
    expect(split[0].content.content?.some((n) => n.type === 'paragraph')).toBe(true);
    expect(split[1].content.content).toHaveLength(1);
  });

  it('splits multiple files into separate pure file entries without a visual collage batch', () => {
    const entries = entriesFromDoc(doc(pdf('f1', 'A.pdf'), pdf('f2', 'B.pdf')), '2026-12-06');
    const split = splitPureMediaEntries(entries, () => 'batch-x');
    expect(split).toHaveLength(2);
    expect(split.map((e) => [e.media, e.batch])).toEqual([
      ['file', undefined],
      ['file', undefined],
    ]);
  });

  it('keeps a note with words between its photos as written', () => {
    const entries = entriesFromDoc(doc(p(text('Before')), photo('p1'), p(text('After')), photo('p2')), '2026-12-08');
    expect(splitPureMediaEntries(entries, () => 'b')).toEqual(entries);
    const around = entriesFromDoc(doc(p(text('Before')), photo('p1'), p(text('After'))), '2026-12-08');
    expect(splitPureMediaEntries(around, () => 'b')).toEqual(around);
  });

  it('leaves rich notes with headings, lists or long prose as regular notes with inline attachments', () => {
    const rich = entriesFromDoc(doc({ type: 'heading', attrs: { level: 2 }, content: [text('Trip plan')] }, photo('p1')), '2026-12-06');
    expect(splitPureMediaEntries(rich, () => 'b')[0].media).toBeUndefined();

    const longText = 'word '.repeat(70);
    const essay = entriesFromDoc(doc(p(text(longText)), photo('p1')), '2026-12-06');
    expect(splitPureMediaEntries(essay, () => 'b')[0].media).toBeUndefined();
  });

  it('names captionless pure media entries meaningfully and falls back to normal note when edited rich', () => {
    const pCard = note('c1', '', { content: doc(photo('p1')), media: 'photo' }) as NoteCard;
    const fCard = note('c2', '', { content: doc(pdf('f1', 'Itinerary.pdf')), media: 'file' }) as NoteCard;
    const aCard = note('c3', '', { content: doc(voice('a1')), media: 'audio' }) as NoteCard;
    const captioned = note('c4', '', { content: doc(photo('p2'), p(text('Harbour lights'))), media: 'photo' }) as NoteCard;
    expect(isPureMedia(pCard)).toBe(true);
    expect(displayTitle(pCard)).toBe('Photo');
    expect(displayTitle(fCard)).toBe('Itinerary.pdf');
    expect(displayTitle(aCard)).toBe('Voice message');
    expect(displayTitle(captioned)).toBe('Harbour lights');
    expect(mediaCaption(captioned)).toBe('Harbour lights');
    expect(pureMediaPayload(pCard)?.kind).toBe('photo');

    // One from before entries said what they were is one too when it's an attachment alone, without a word…
    const older = note('c5', '', { content: doc(voice('a2'), p()), tags: ['home'] });
    expect(mediaKindOf(older)).toBe('audio');
    expect(displayTitle(older)).toBe('Voice message');
    expect(mediaKindOf(note('c6', '', { content: doc(photo('p3')) }))).toBe('photo');
    // …but with words, as it was written, it stays a note.
    expect(mediaKindOf(note('c7', '', { content: doc(photo('p4'), p(text('The view'))) }))).toBeNull();

    // A pure media entry given a title or extra page degrades cleanly to a regular note.
    const promoted = { ...pCard, title: 'Now a full note' };
    expect(mediaKindOf(promoted)).toBeNull();
  });

  it('groups consecutive batched photo/video entries on the same day into one collage unit', () => {
    const mk = (id: string, batch: string | null, at: number, author = 'u1') => ({
      card: note(id, '', { content: doc(photo(id)), media: 'photo', batch, author: { id: author, name: 'Ann' }, createdAt: at }) as NoteCard,
      day: '2026-12-06',
      at,
    });
    const textItem = { card: note('n1', '', { content: doc(p(text('hi'))), createdAt: 30 }), day: '2026-12-06', at: 30 };
    const units = groupMediaBatches([mk('p1', 'b1', 10), mk('p2', 'b1', 11), mk('p3', 'b1', 12), textItem, mk('p4', 'b2', 40)]);
    expect(units.map((u) => (u.kind === 'batch' ? ['batch', u.batch, u.items.map((x) => x.card.id)] : ['single', u.item.card.id]))).toEqual([
      ['batch', 'b1', ['p1', 'p2', 'p3']],
      ['single', 'n1'],
      // A batch with only 1 remaining entry renders as a single photo bubble.
      ['single', 'p4'],
    ]);
  });

  it('recognizes empty or short plain composer text for the Send Media sheet and builds caption paragraphs', () => {
    expect(extractShortCaption(doc(p()))).toBe('');
    expect(extractShortCaption(doc(p(text('Weekend hike'))))).toBe('Weekend hike');
    expect(extractShortCaption(doc(p(text('Line 1')), p(text('Line 2'))))).toBe('Line 1\nLine 2');
    expect(extractShortCaption(doc({ type: 'heading', attrs: { level: 2 }, content: [text('Heading')] }))).toBeNull();
    expect(extractShortCaption(doc({ type: 'taskList', content: [] }))).toBeNull();
    expect(extractShortCaption(doc(photo('p1')))).toBeNull();
    expect(extractShortCaption(doc(p(text('code '), { type: 'text', text: '1234', marks: [{ type: 'hidden' }] })))).toBeNull();
    expect(extractShortCaption(doc(p(text('x '.repeat(200)))))).toBeNull();

    const para = captionParagraph('First line\nSecond line');
    expect(para).toEqual({
      type: 'paragraph',
      content: [{ type: 'text', text: 'First line' }, { type: 'hardBreak' }, { type: 'text', text: 'Second line' }],
    });
    expect(captionParagraph('   ')).toBeNull();
  });

  it('adds, updates, and clears captions on pure media entries and reads alt captions on inline photos', () => {
    const bare = note('p-bare', '', { content: doc(photo('ph1')), media: 'photo' }) as NoteCard;
    expect(photoCaptionIn(bare, 'ph1')).toBe('');
    const added = withMediaCaption(bare, 'Sunset pier');
    expect(added).not.toBeNull();
    const withCap = { ...bare, content: added! };
    expect(mediaCaption(withCap)).toBe('Sunset pier');
    expect(photoCaptionIn(withCap, 'ph1')).toBe('Sunset pier');
    expect(withMediaCaption(withCap, 'Sunset pier')).toBeNull();
    const cleared = withMediaCaption(withCap, '  ');
    expect(cleared).toEqual({ type: 'doc', content: [photo('ph1')] });

    const rich = note('n-rich', 'Trip', { content: doc(p(text('Notes')), { type: 'photo', attrs: { id: 'ph2', alt: 'Torii gate' } }) }) as NoteCard;
    expect(photoCaptionIn(rich, 'ph2')).toBe('Torii gate');
    expect(withMediaCaption(rich, 'New')).toBeNull();
  });
});
