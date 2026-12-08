import { describe, expect, it } from 'vitest';
import { buildIndex } from './cardIndex';
import { buildSearch, tokenize } from './search';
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
