import { describe, expect, it } from 'vitest';
import { buildIndex } from './cardIndex';
import { displayTitle } from './content';
import { buildSearch, cardKindMask, dedupLeadingTitle, KIND_FILE, KIND_LINK, KIND_PHOTO, matchesKindMask, recentSearchesKey, snippet, tokenize } from './search';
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

describe('snippet word-boundary snapping & untitled dedup', () => {
  it('snaps left and right slice boundaries to whole words instead of slicing mid-word', () => {
    const prose =
      'Yesterday morning we walked slowly through the old town square and people were setting up lanterns near the riverfront before sunset and dinner later tonight';
    const out = snippet(prose, ['lanterns'], 80);
    expect(out.startsWith('…')).toBe(true);
    expect(out.endsWith('…')).toBe(true);
    // Must not start mid-word (e.g. "…uare and people") or end mid-word.
    const inner = out.slice(1, -1);
    const leftEdge = prose.indexOf(inner);
    expect(leftEdge).toBeGreaterThan(0);
    expect(/\s/.test(prose[leftEdge - 1])).toBe(true);
    const rightEdge = leftEdge + inner.length;
    expect(rightEdge).toBeLessThan(prose.length);
    expect(/\s/.test(prose[rightEdge])).toBe(true);
    expect(inner).toContain('lanterns');
  });

  it('keeps CJK and spaceless text intact without skipping the matched term', () => {
    const cjk = '这是一段很长的中文日记内容用来测试在没有任何空格的情况下搜索关键词京都红叶时摘要不会跳过匹配词而且两端能够安全截断继续阅读后面的文字内容';
    const out = snippet(cjk, ['京都红叶'], 32);
    expect(out).toContain('京都红叶');
    expect(out.startsWith('…')).toBe(true);
    expect(out.endsWith('…')).toBe(true);
  });

  it('never splits UTF-16 surrogate pairs when emoji sit on snippet slice boundaries', () => {
    const loneHigh = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/;
    const loneLow = /(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
    // Place surrogate-pair emoji right at both start and end boundaries without whitespace so snapping cannot move past them.
    const prefix = 'a'.repeat(5) + '🏮'.repeat(20);
    const suffix = '🚀'.repeat(20) + 'z'.repeat(5);
    const text = `${prefix}kyoto${suffix}`;
    for (const width of [20, 21, 22, 23, 30, 31]) {
      const out = snippet(text, ['kyoto'], width);
      expect(out).toContain('kyoto');
      expect(loneHigh.test(out)).toBe(false);
      expect(loneLow.test(out)).toBe(false);
    }
  });

  it('deduplicates line 1 from untitled notes when displayTitle already shows it', () => {
    const singleLine = note('u1', '', { content: doc(p(text('Weekly grocery list'))) });
    expect(dedupLeadingTitle(singleLine, 'Weekly grocery list')).toBe('');

    const multiLine = note('u2', '', {
      content: doc(p(text('Weekly grocery list')), p(text('oat milk, garden peas, coffee'))),
    });
    expect(dedupLeadingTitle(multiLine, 'Weekly grocery list oat milk, garden peas, coffee')).toBe(
      'oat milk, garden peas, coffee',
    );

    const titled = note('u3', 'Groceries', { content: doc(p(text('Groceries for Friday'))) });
    expect(dedupLeadingTitle(titled, 'Groceries for Friday')).toBe('Groceries for Friday');

    const idx = buildIndex([singleLine, multiLine]);
    const eng = buildSearch(idx);
    expect(eng.search('grocery').find((h) => h.card.id === 'u1')?.snippet).toBe('');
    expect(eng.search('grocery').find((h) => h.card.id === 'u2')?.snippet).toBe('oat milk, garden peas, coffee');
  });

  it('keeps dedupLeadingTitle intact when displayTitle truncates with ellipsis or only shares a word prefix', () => {
    const longFirstLine =
      'This untitled note opens with a very long sentence that exceeds the display title truncation limit so it ends with an ellipsis';
    const truncated = note('u-long', '', { content: doc(p(text(longFirstLine))) });
    expect(displayTitle(truncated).endsWith('…')).toBe(true);
    expect(dedupLeadingTitle(truncated, longFirstLine)).toBe(longFirstLine);

    const prefixOnly = note('u-prefix', '', { content: doc(p(text('Plan'))) });
    expect(dedupLeadingTitle(prefixOnly, 'Planning the autumn Kyoto itinerary')).toBe('Planning the autumn Kyoto itinerary');
  });

  it('handles Turkish case-folding expansion (İ) in snippet without shifting match indices', () => {
    const turkish = `${'İ'.repeat(60)}needle`;
    expect(turkish.toLowerCase().length).toBeGreaterThan(turkish.length);
    const out = snippet(turkish, ['needle']);
    expect(out).toContain('needle');
    expect(out.length).toBeGreaterThan(0);

    const narrow = snippet(`${'İ'.repeat(60)}needle trailing words`, ['needle'], 30);
    expect(narrow).toContain('needle');
  });

  it('falls back cleanly from the start when no search term matches the snippet text', () => {
    expect(snippet('Short Kyoto note', ['unmatched'], 140)).toBe('Short Kyoto note');

    const longProse =
      'Morning walk along the Philosopher Path before stopping at a quiet tea house overlooking the canal';
    const out = snippet(longProse, ['unmatched'], 40);
    expect(out.startsWith('Morning walk')).toBe(true);
    expect(out.endsWith('…')).toBe(true);
    const inner = out.slice(0, -1);
    expect(/\s/.test(longProse[inner.length])).toBe(true);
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

  it('excludes cards expired by space-level autoDeleteSeconds at search time', () => {
    const autoCard = { ...note('a1', 'Ephemeral secret', { createdAt: 1_000 }), vaultId: 'auto-vault' };
    const normalCard = { ...note('n1', 'Ephemeral normal', { createdAt: 1_000 }), vaultId: 'plain-vault' };
    const eng = buildSearch(buildIndex([autoCard, normalCard]));
    const vaultChats = new Map([['auto-vault', { autoDeleteSeconds: 60 }]]);
    expect(eng.search('ephemeral', { vaultChats, now: 30_000 }).map((h) => h.card.id)).toEqual(['a1', 'n1']);
    expect(eng.search('ephemeral', { vaultChats, now: 120_000 }).map((h) => h.card.id)).toEqual(['n1']);
  });

  it('excludes posts from sensitive feed boards by default unless includeSensitive is true', () => {
    const sensPost = {
      ...note('s1', 'Shared keyword sensitive'),
      vaultId: 'feed-vault',
      feed: { platform: 'dcard' as const, dcardForum: 'sex' },
    };
    const safePost = {
      ...note('s2', 'Shared keyword safe'),
      vaultId: 'feed-vault',
      feed: { platform: 'dcard' as const, dcardForum: 'tech_job' },
    };
    const eng = buildSearch(buildIndex([sensPost, safePost]));
    const vaultChats = new Map([['feed-vault', { feed: { enabled: true as const, sensitiveSources: ['dcard:sex'] } }]]);
    expect(eng.search('keyword', { vaultChats }).map((h) => h.card.id)).toEqual(['s2']);
    expect(eng.search('keyword', { vaultChats, includeSensitive: true }).map((h) => h.card.id).sort()).toEqual(['s1', 's2']);
  });
});
