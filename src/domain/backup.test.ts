import { describe, expect, it } from 'vitest';
import { buildIndex } from './cardIndex';
import { filterRestorableBackup, makeBackup, markdownFiles, parseBackup } from './backup';
import { toMarkdown } from './markdown';
import { base, doc, link, note, p, tag, text, todo } from './testFixtures';
import type { JSONNode } from './types';

describe('markdown', () => {
  const none = (_: string, fallback: string) => fallback;
  it('renders marks, headings, links and escapes', () => {
    const out = toMarkdown(
      doc(
        { type: 'heading', attrs: { level: 2 }, content: [text('Head')] },
        p(text('bold', [{ type: 'bold' }]), text(' '), text('it', [{ type: 'italic' }]), text(' '), text('c*d', [{ type: 'code' }])),
        p(text('site', [{ type: 'link', attrs: { href: 'https://x.dev' } }])),
        p(text('a*b snake_case _x_')),
        p(text('# not a heading')),
      ),
      none,
    );
    expect(out).toBe('## Head\n\n**bold** *it* `c*d`\n\n[site](https://x.dev)\n\na\\*b snake_case \\_x\\_\n\n\\# not a heading');
  });
  it('renders nested lists, quotes and code', () => {
    const li = (...c: JSONNode[]): JSONNode => ({ type: 'listItem', content: c });
    const out = toMarkdown(
      doc(
        { type: 'bulletList', content: [li(p(text('a')), { type: 'orderedList', attrs: { start: 3 }, content: [li(p(text('b')))] })] },
        { type: 'blockquote', content: [p(text('q'))] },
        { type: 'codeBlock', attrs: { language: 'js' }, content: [text('x*y')] },
        { type: 'horizontalRule' },
      ),
      none,
    );
    expect(out).toBe('- a\n\n  3. b\n\n> q\n\n```js\nx*y\n```\n\n---');
  });
  it('writes card links with the current title, so renames carry over', () => {
    expect(toMarkdown(doc(p(link('a', 'Old'))), () => 'New')).toBe('[[New]]');
  });
});

describe('backup', () => {
  const t = tag('t', 'Work');
  it('writes one Markdown file per card, with de-duplicated safe names', () => {
    const index = buildIndex([
      t,
      note('a', 'Plan: A/B', { tags: ['t'] }),
      note('b', 'plan: a/b'),
      todo('x', '2026-11-12', { title: 'Call' }),
    ]);
    const files = markdownFiles(index);
    const paths = files.map((f) => f.path).sort();
    expect(paths).toContain('todos/Call.md');
    expect(paths.filter((x) => x.toLowerCase().startsWith('notes/plan a b'))).toHaveLength(2);
    const noteFile = files.find((f) => f.text.includes('id: a'))!;
    expect(noteFile.text).toContain('tags: ["Work"]');
    expect(files.find((f) => f.path.startsWith('todos'))!.text).toContain('due: 2026-11-12');
  });
  it('exports no locked card, and no locked title through a link', () => {
    const secret = note('s', 'Secret title', { vaultId: 'private' });
    const open = note('o', 'Open', { content: doc(p(link('s', 'Secret title'))) });
    const files = markdownFiles(buildIndex([secret, open], new Set(['private'])));
    expect(files).toHaveLength(1);
    expect(files[0].text).toContain('[[Locked]]');
    expect(files[0].text).not.toContain('Secret title');
  });
  it('round-trips and rejects files it cannot restore', () => {
    const b = makeBackup([], [t], 0);
    expect(parseBackup(JSON.stringify(b)).cards).toEqual([t]);
    expect(() => parseBackup('{')).toThrow(/valid JSON/);
    expect(() => parseBackup('{"format":"x"}')).toThrow(/not a backup/);
    expect(() => parseBackup(JSON.stringify({ ...b, version: 9 }))).toThrow(/version 9/);
    expect(() => parseBackup(JSON.stringify({ ...b, cards: [{ id: 1 }] }))).toThrow(/damaged/);
    expect(() => parseBackup(JSON.stringify({ ...b, vaults: [null] }))).toThrow(/damaged/);
    expect(() => parseBackup(JSON.stringify({ ...b, vaults: [{ id: '', name: 'Bad' }] }))).toThrow(/damaged/);
    expect(() => parseBackup(JSON.stringify({ ...b, vaults: [{ id: 'v1', name: 'Bad', lock: 'magic' }] }))).toThrow(/damaged/);
  });
  it('refuses a card missing what the app reads from it', () => {
    const b = makeBackup([], [t, todo('x', '2026-11-12'), note('n', 'N')], 0);
    expect(parseBackup(JSON.stringify(b)).cards).toHaveLength(3);
    const damaged = (change: (cards: Record<string, unknown>[]) => void) => {
      const copy = JSON.parse(JSON.stringify(b)) as { cards: Record<string, unknown>[] };
      change(copy.cards);
      return () => parseBackup(JSON.stringify(copy));
    };
    expect(damaged((c) => (c[1].status = 'maybe'))).toThrow(/damaged/);
    expect(damaged((c) => (c[1].due = 'friday'))).toThrow(/damaged/);
    expect(damaged((c) => (c[1].repeat = { unit: 'fortnight', every: 1 }))).toThrow(/damaged/);
    expect(damaged((c) => delete c[2].createdAt)).toThrow(/damaged/);
    expect(damaged((c) => (c[2].tags = [1]))).toThrow(/damaged/);
    expect(damaged((c) => (c[2].content = { type: 'paragraph' }))).toThrow(/damaged/);
    expect(damaged((c) => delete c[0].pinned)).toThrow(/damaged/);
  });
  it('restores an old backup’s diary cards as notes', () => {
    const old = { ...base, id: 'd', title: '', type: 'diary', date: '2026-11-10', content: doc(p(text('hello'))) };
    const [card] = parseBackup(JSON.stringify({ ...makeBackup([], [], 0), cards: [old] })).cards;
    expect(card).toMatchObject({ id: 'd', type: 'note', content: old.content });
    expect(card).not.toHaveProperty('date');
  });

  it('excludes withheld, sealed, viewOnce, and expired cards and strips vault secrets in makeBackup', () => {
    const sealed = { ...note('sealed-1', 'Sealed secret'), [Symbol('sealed')]: true };
    const viewOnceCard = note('vo-1', 'Burn after reading', { viewOnce: true });
    const expiredCard = note('exp-1', 'Expired secret', { expiresAt: 500 });
    const withheldCard = note('wh-1', 'Withheld secret', { vaultId: 'v-withheld' });
    const okCard = note('ok-1', 'Safe note', { vaultId: 'v-open' });
    const vaults = [
      { id: 'v-open', name: 'Open', owner_id: 'u1', lock: 'pin' as const, ai_access: 'off' as const, hidden: false, created_at: 1, pin: { hash: 'secret-hash', salt: 's', iterations: 1000 } as never, encryption: { wrapped: 'key' } as never, my_alias_id: 'anon:123' },
      { id: 'v-withheld', name: 'Secret Vault', owner_id: 'u2', lock: 'pin' as const, ai_access: 'off' as const, hidden: false, created_at: 1, pin: null, withheld: true },
    ];
    const b = makeBackup(vaults, [sealed, viewOnceCard, expiredCard, withheldCard, okCard], 1000);
    expect(b.vaults).toHaveLength(1);
    expect(b.vaults[0].id).toBe('v-open');
    expect(b.vaults[0].pin).toBeNull();
    expect(b.vaults[0]).not.toHaveProperty('encryption');
    expect(b.vaults[0]).not.toHaveProperty('my_alias_id');
    expect(b.cards.map((c) => c.id)).toEqual(['ok-1']);
  });

  it('normalizes retyped note->todo cards, deduplicates cards/vaults, and rejects non-objects, proto keys, bad timestamps, and deep docs', () => {
    // Retyped Note -> Todo carrying stale note-only fields (stack/media/batch/call) should still import cleanly.
    const retypedTodo = {
      ...todo('rt-1', '2026-12-01', { title: 'Converted', updatedAt: 200 }),
      pages: [doc(p(text('kept page')))],
      stack: ['other-1'],
      media: 'audio',
      batch: 'batch-1',
    };
    const olderDup = { ...todo('rt-1', '2026-12-01', { title: 'Older copy', updatedAt: 100 }) };
    const vaults = [
      { id: 'v1', name: 'First', owner_id: 'u1', lock: 'none' as const, created_at: 1 },
      { id: 'v1', name: 'Second', owner_id: 'u1', lock: 'none' as const, created_at: 2 },
    ];
    const parsed = parseBackup(JSON.stringify({ format: 'notes-app-backup', version: 1, exportedAt: '2026-01-01T00:00:00.000Z', vaults, cards: [olderDup, retypedTodo] }));
    expect(parsed.vaults).toHaveLength(1);
    expect(parsed.cards).toHaveLength(1);
    expect(parsed.cards[0].title).toBe('Converted');
    expect(parsed.cards[0]).toHaveProperty('pages');
    expect(parsed.cards[0]).not.toHaveProperty('stack');
    expect(parsed.cards[0]).not.toHaveProperty('media');
    expect(parsed.cards[0]).not.toHaveProperty('batch');

    // Non-plain-object roots and prototype pollution
    expect(() => parseBackup('null')).toThrow(/not a backup/);
    expect(() => parseBackup('[]')).toThrow(/not a backup/);
    const protoParsed = parseBackup(
      '{"format":"notes-app-backup","version":1,"exportedAt":"2026-01-01T00:00:00.000Z","vaults":[],"cards":[],"__proto__":{"polluted":true}}',
    );
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(protoParsed, '__proto__')).toBe(false);

    // Out-of-range timestamps & malformed nested JSONNode
    const b = makeBackup([], [note('n1', 'Hello')], 1000);
    expect(() => parseBackup(JSON.stringify({ ...b, cards: [{ ...b.cards[0], createdAt: 1e20 }] }))).toThrow(/damaged/);
    expect(() =>
      parseBackup(JSON.stringify({ ...b, cards: [{ ...b.cards[0], content: { type: 'doc', content: [{ type: 123 }] } }] })),
    ).toThrow(/damaged/);
    let deep: JSONNode = { type: 'paragraph', content: [text('x')] };
    for (let i = 0; i < 70; i++) deep = { type: 'blockquote', content: [deep] };
    expect(() => parseBackup(JSON.stringify({ ...b, cards: [{ ...b.cards[0], content: { type: 'doc', content: [deep] } }] }))).toThrow(/damaged/);
  });

  it('exports rich metadata and hides viewOnce/expired cards in markdownFiles', () => {
    const rich = todo('r1', '2026-12-10', {
      title: 'Rich Todo',
      waiting: true,
      archived: true,
      color: 'blue',
      pinnedAt: 1_700_000_000_000,
      location: { lat: 35.68, lng: 139.76, label: 'Tokyo' },
      forwardedFrom: 'Bob',
      replyTo: { id: 'secret-vo', authorName: 'Bob', quote: 'prev' },
    });
    const secretVo = note('secret-vo', 'Secret One-Time', { viewOnce: true });
    const expired = note('exp-2', 'Expired Note', { expiresAt: 1 });
    const index = buildIndex([rich, secretVo, expired]);
    const files = markdownFiles(index);
    expect(files).toHaveLength(1);
    const md = files[0].text;
    expect(md).toContain('waiting: true');
    expect(md).toContain('archived: true');
    expect(md).toContain('color: blue');
    expect(md).toContain('pinned: 2023-11-14T22:13:20.000Z');
    expect(md).toContain('location: "Tokyo (35.68, 139.76)"');
    expect(md).toContain('forwardedFrom: "Bob"');
    expect(md).toContain('> Replying to Bob: prev');
    expect(md).not.toContain('Secret One-Time');
    expect(md).not.toContain('Expired Note');
  });

  it('prevents deleted private spaces in a backup from downgrading into the default unencrypted space', () => {
    const b = makeBackup(
      [
        { id: 'v-open', name: 'Personal', owner_id: 'u1', lock: 'none', ai_access: 'off', hidden: false, created_at: 1, pin: null },
        { id: 'v-pin-gone', name: 'Old Diary', owner_id: 'u1', lock: 'pin', ai_access: 'off', hidden: false, created_at: 2, pin: null },
        { id: 'v-hidden-gone', name: 'Old Secret', owner_id: 'u1', lock: 'none', ai_access: 'off', hidden: true, created_at: 3, pin: null },
        { id: 'v-pin-kept', name: 'Diary', owner_id: 'u1', lock: 'pin', ai_access: 'off', hidden: false, created_at: 4, pin: null },
      ],
      [
        note('c1', 'Public', { vaultId: 'v-open' }),
        note('c2', 'Secret 1', { vaultId: 'v-pin-gone' }),
        note('c3', 'Secret 2', { vaultId: 'v-hidden-gone' }),
        note('c4', 'Kept diary', { vaultId: 'v-pin-kept' }),
      ],
      1000,
    );
    const { backup, skippedPrivate } = filterRestorableBackup(b, [{ id: 'v-open' }, { id: 'v-pin-kept' }]);
    expect(skippedPrivate).toBe(2);
    expect(backup.cards.map((c) => c.id)).toEqual(['c1', 'c4']);
  });

  it('preserves privacy flags on duplicate vault IDs and rejects forbidden IDs and invalid heading levels', () => {
    const raw = {
      format: 'notes-app-backup',
      version: 1,
      exportedAt: new Date(1000).toISOString(),
      vaults: [
        { id: 'v-dup', name: 'Secret', owner_id: 'u1', lock: 'pin', hidden: true, created_at: 1, pin: null },
        { id: 'v-dup', name: 'Public Override', owner_id: 'u1', lock: 'none', hidden: false, created_at: 2, pin: null },
      ],
      cards: [note('c-dup', 'Private note', { vaultId: 'v-dup' })],
    };
    const parsed = parseBackup(JSON.stringify(raw));
    expect(parsed.vaults).toHaveLength(1);
    expect(parsed.vaults[0].lock).toBe('pin');
    expect(parsed.vaults[0].hidden).toBe(true);
    expect(filterRestorableBackup(parsed, []).skippedPrivate).toBe(1);

    expect(() =>
      parseBackup(JSON.stringify({ ...raw, vaults: [{ id: '__proto__', name: 'Bad' }], cards: [] })),
    ).toThrow(/damaged/);
    expect(() =>
      parseBackup(
        JSON.stringify({
          ...raw,
          cards: [
            {
              ...note('c-bad', 'Bad heading', { vaultId: 'v-dup' }),
              content: { type: 'doc', content: [{ type: 'heading', attrs: { level: 99 }, content: [text('x')] }] },
            },
          ],
        }),
      ),
    ).toThrow(/damaged/);

    // Valid TelegramSource with `coming` media placeholder round-trips cleanly.
    const tgCard = note('c-tg', 'Telegram media', {
      vaultId: 'v-dup',
      telegram: { chat: '4001001', id: 16, coming: { kind: 'photo', width: 1600, height: 900, thumb: 'data:image/jpeg;base64,AA==' } },
    });
    expect(parseBackup(JSON.stringify({ ...raw, cards: [tgCard] })).cards[0].telegram?.coming?.kind).toBe('photo');
    expect(() =>
      parseBackup(
        JSON.stringify({ ...raw, cards: [{ ...tgCard, telegram: { chat: '4001001', id: 16, coming: { kind: 'evil' } } }] }),
      ),
    ).toThrow(/damaged/);
  });
});
