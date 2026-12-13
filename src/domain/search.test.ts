import { describe, expect, it } from 'vitest';
import { buildIndex } from './cardIndex';
import { buildSearch, cardKindMask, KIND_FILE, KIND_LINK, KIND_PHOTO, matchesKindMask, recentSearchesKey, tokenize } from './search';
import { doc, note, p, tag, text } from './testFixtures';
import type { Card } from './types';

describe('search', () => {
  const t = tag('t', 'Travel');
  const cards: Card[] = [
    t,
    note('a', 'Kyoto itinerary', { tags: ['t'], content: doc(p(text('Temples and gardens in autumn'))) }),
    note('b', 'Groceries', { content: doc(p(text('oat milk, garden peas'))) }),
    note('c', '高中同学聚会', { content: doc(p(text('十一月的计划 with friends'))) }),
    note('d', 'Deleted temple', { deleted: true }),
  ];
  const search = buildSearch(buildIndex(cards));
  const ids = (q: string) => search.search(q).map((h) => h.card.id);

  it('matches title and body by prefix', () => {
    expect(ids('kyo')).toEqual(['a']);
    expect(ids('garden').sort()).toEqual(['a', 'b']);
  });
  it('requires every term', () => expect(ids('garden temples')).toEqual(['a']));
  it('finds cards by tag name', () => expect(ids('travel')).toContain('a'));
  it('tolerates a small typo', () => expect(ids('itinerery')).toEqual(['a']));
  it('does not return deleted cards', () => expect(ids('deleted')).toEqual([]));
  it('finds Chinese text inside a longer run', () => {
    expect(ids('同学')).toEqual(['c']);
    expect(ids('计划')).toEqual(['c']);
  });
  it('tokenizes mixed scripts', () => expect(tokenize('Hi 同学, ok_1')).toEqual(['Hi', '同', '学', 'ok_1']));
  it('returns nothing for an empty query', () => expect(ids('   ')).toEqual([]));
  it('shows a snippet around the match', () => {
    expect(search.search('autumn')[0].snippet).toContain('autumn');
  });
});

describe('search with locked vaults', () => {
  it('finds nothing in a locked vault, even through a link label', () => {
    const secret = note('s', 'Zanzibar plans', { vaultId: 'private', content: doc(p(text('hidden words'))) });
    const open = note('o', 'Open', { content: doc(p({ type: 'cardLink', attrs: { id: 's', label: 'Zanzibar plans' } })) });
    const locked = buildSearch(buildIndex([secret, open], new Set(['private'])));
    expect(locked.search('zanzibar')).toEqual([]);
    expect(locked.search('hidden')).toEqual([]);
    expect(buildSearch(buildIndex([secret, open])).search('hidden').map((h) => h.card.id)).toEqual(['s']);
  });
});

describe('search inside photos (vision index)', () => {
  it('matches photo descriptions, labels and OCR text and surfaces an "In photo:" snippet', () => {
    const pic = note('p1', '', {
      content: doc({ type: 'photo', attrs: { id: 'demo-photo-torii' } }),
    });
    const vision = new Map([
      [
        'demo-photo-torii',
        {
          summary: 'Red torii gates lining a quiet hillside path.',
          labels: ['shrine', 'torii', 'Japan'],
          ocr: '伏見稲荷大社',
          updatedAt: 1,
        },
      ],
    ]);
    const search = buildSearch(buildIndex([pic]), vision);
    const byScene = search.search('torii');
    expect(byScene.map((h) => h.card.id)).toEqual(['p1']);
    expect(byScene[0].snippet).toMatch(/^In photo: /);
    expect(search.search('伏見').map((h) => h.card.id)).toEqual(['p1']);
    expect(search.search('beach')).toEqual([]);
    // Photos looks at each photo itself, so only at what its entry says.
    expect(search.search('torii', { photos: false })).toEqual([]);
  });
});

describe('search kind classification', () => {
  it('classifies photo, video file, non-video file, link marks, raw URLs, back pages, and tags', () => {
    const photo = note('p', 'Photo', { content: { type: 'doc', content: [{ type: 'photo', attrs: { id: 'img-1' } }] } });
    expect(cardKindMask(photo)).toBe(KIND_PHOTO);
    expect(matchesKindMask(photo, cardKindMask(photo), 'photo')).toBe(true);
    expect(matchesKindMask(photo, cardKindMask(photo), 'file')).toBe(false);

    const video = note('v', 'Clip', { content: { type: 'doc', content: [{ type: 'file', attrs: { id: 'vid-1', mime: 'video/mp4' } }] } });
    expect(cardKindMask(video)).toBe(KIND_PHOTO | KIND_FILE);

    const pdf = note('f', 'Doc', { content: { type: 'doc', content: [{ type: 'file', attrs: { id: 'pdf-1', mime: 'application/pdf' } }] } });
    expect(cardKindMask(pdf)).toBe(KIND_FILE);

    const linkMark = note('lm', 'Ref', {
      content: {
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: 'docs', marks: [{ type: 'link', attrs: { href: 'https://example.com' } }] }] }],
      },
    });
    expect(cardKindMask(linkMark)).toBe(KIND_LINK);

    const mailtoOnly = note('m', 'Contact', {
      content: {
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: 'mail', marks: [{ type: 'link', attrs: { href: 'mailto:a@b.com' } }] }] }],
      },
    });
    expect(cardKindMask(mailtoOnly)).toBe(0);

    const rawUrl = note('ru', 'Raw', { content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'see https://notes.dev/help' }] }] } });
    expect(cardKindMask(rawUrl)).toBe(KIND_LINK);

    const legacyBack: Card = {
      ...note('b', 'Two-sided'),
      back: { type: 'doc', content: [{ type: 'photo', attrs: { id: 'back-img' } }, { type: 'paragraph', content: [{ type: 'text', text: 'https://back.example' }] }] },
    };
    expect(cardKindMask(legacyBack)).toBe(KIND_PHOTO | KIND_LINK);

    const tagCard: Card = {
      ...tag('t', 'Work'),
      content: { type: 'doc', content: [{ type: 'photo', attrs: { id: 'ignored' } }] },
    };
    expect(cardKindMask(tagCard)).toBe(0);
    expect(matchesKindMask(tagCard, 0, 'tag')).toBe(true);
  });

  it('scopes recent searches per account', () => {
    expect(recentSearchesKey('u-1')).toBe('notes-app:recent-searches:u-1');
  });
});
