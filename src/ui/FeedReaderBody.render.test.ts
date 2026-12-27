import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { JSONNode, NoteCard } from '../domain/types';

let links = 'card';
vi.mock('../state/CardsContext', () => ({ useServices: () => ({ keyring: { isEncrypted: () => false } }), useCardsSelect: (pick: (v: unknown) => unknown) => pick({ vaults: [], locked: new Set() }) }));
vi.mock('./viewOnly', () => ({ useViewOnly: () => false }));
vi.mock('./displayPrefs', () => ({ useDisplayPrefs: () => ({}), previewFor: () => ({ links }) }));
vi.mock('./Attachments', () => ({ AttachedPhotos: () => null, LinkCard: ({ url }: { url: string }) => createElement('i', { 'data-card': url }) }));
vi.mock('./bubbles', () => ({ FeedMedia: () => null }));
vi.mock('./DcardQuotedPostCard', () => ({ DcardQuotedPostCard: () => null }));
vi.mock('./FeedPhotoLightbox', () => ({ FeedPhotoLightbox: () => null }));
vi.mock('./FeedYouTubeEmbed', () => ({ FeedYouTubeEmbed: () => null }));
vi.mock('./ShortMediaLinkCard', () => ({ ShortMediaLinkCard: () => null }));

const { FeedReaderBody } = await import('./FeedReaderBody');

const A = 'https://a.example/post/1';
const B = 'https://b.example/post/2';
const link = (href: string, text = href): JSONNode => ({ type: 'text', text, marks: [{ type: 'link', attrs: { href } }] });
const p = (...inside: (string | JSONNode)[]): JSONNode => ({
  type: 'paragraph',
  content: inside.map((x) => (typeof x === 'string' ? (x === '\n' ? { type: 'hardBreak' } : { type: 'text', text: x }) : x)),
});
const list = (type: 'bulletList' | 'orderedList', ...items: JSONNode[]): JSONNode => ({ type, content: items.map((i) => ({ type: 'listItem', content: [i] })) });

/** What a post shows, its cards as `[address]`. */
function show(blocks: JSONNode[], platform = 'dcard') {
  const card = { id: 'c', type: 'note', vaultId: 'v', title: 'T', createdAt: 1, feed: { platform, externalId: 'x' } } as unknown as NoteCard;
  const html = renderToStaticMarkup(createElement(FeedReaderBody, { card, content: { type: 'doc', content: blocks } }));
  return html
    .replace(/<i data-card="([^"]*)"><\/i>/g, '|[$1]|')
    .replace(/<li value="(\d+)">/g, '|$1. ')
    .replace(/<li>/g, '|• ')
    .replace(/<(?:p|br|\/p|\/li)[^>]*>/g, '|')
    .replace(/<[^>]*>/g, '')
    .split('|')
    .map((s) => s.trim())
    .filter(Boolean);
}

describe('links in a feed post', () => {
  it('show once, where they were first written', () => {
    expect(show([p('hi'), p(A), p('more'), p(`about: ${B}`), p('bye'), p(A), p(`${A} ${B}`), list('bulletList', p(A), p(B))])).toEqual(['hi', `[${A}]`, 'more', 'about:', `[${B}]`, 'bye']);
    expect(show([p(`see ${A} here`), p('bye'), p(A)])).toEqual([`see ${A} here`, 'bye']);
    // One new and one not, on one line.
    expect(show([p(B), p(`${A} ${B}`)])).toEqual([`[${B}]`, `[${A}]`]);
    expect(show([p(`look ${A} ${A}`)])).toEqual(['look', `[${A}]`]);
  });

  it('are never lost', () => {
    // Its first showing is a link no one can see.
    for (const label of [' ', '\u200b']) expect(show([p('hi ', link(A, label)), p(A)]).at(-1)).toBe(`[${A}]`);
    expect(show([p(link(A, '▶'), ` ${B}`)])).toEqual(['▶', `[${B}]`]);
    expect(show([p(`${A}#one`), p(`${A}#two`)])).toEqual([`[${A}#one]`, `[${A}#two]`]);
    // Words that name it, before it or on the line before, keep it.
    expect(show([p(A), p(`source: ${A}`)])).toEqual([`[${A}]`, `source: ${A}`]);
    expect(show([p(A), p('原文：', '\n', A)])).toEqual([`[${A}]`, '原文：', A]);
    // More than are made cards.
    const many = Array.from({ length: 6 }, (_, i) => `https://many.example/post/${i}`);
    expect(show(many.map((u) => p(u)))).toEqual(many.map((u, i) => (i < 4 ? `[${u}]` : u)));
  });

  it('keep a numbered list’s numbers when one item shows nothing', () => {
    expect(show([p(A), list('orderedList', p('one'), p(A), p('three'))])).toEqual([`[${A}]`, '1.', 'one', '3.', 'three']);
  });

  it('stay whole when the BBS cut the address at its margin', () => {
    const cut = `${'字'.repeat(20)}https://news.example.com/2024/12/27`;
    expect(show([p(cut, '\n', '/story-123.html 很棒')], 'ptt')).toEqual([cut, '/story-123.html 很棒']);
    // Elsewhere lines aren't cut, however long.
    expect(show([p(cut, '\n', '/story-123.html 很棒')])).toEqual(['字'.repeat(20), '[https://news.example.com/2024/12/27]', '/story-123.html 很棒']);
  });

  it('stay addresses, once each, with previews off', () => {
    links = 'off';
    try {
      expect(show([p('hi'), p(A), p('bye'), p(A)])).toEqual(['hi', A, 'bye']);
    } finally {
      links = 'card';
    }
  });
});
