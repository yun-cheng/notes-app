import { describe, expect, it } from 'vitest';
import type { Entry } from './entry';
import type { JSONNode } from './types';
import { applyDocPieces, applyEntriesPieces, extractDocPieces, extractEntriesPieces } from './translateDoc';

describe('translateDoc', () => {
  it('extracts and replaces prose while preserving code blocks, inline code, links, and spacing around marks', () => {
    const doc: JSONNode = {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'Hello ' },
            { type: 'text', text: 'world', marks: [{ type: 'bold' }] },
            { type: 'text', text: ' ' },
            { type: 'text', text: 'const x = 1', marks: [{ type: 'code' }] },
            { type: 'text', text: ' see ' },
            { type: 'text', text: 'https://example.com', marks: [{ type: 'link', attrs: { href: 'https://example.com' } }] },
          ],
        },
        {
          type: 'codeBlock',
          content: [{ type: 'text', text: 'doNotTranslate()' }],
        },
      ],
    };

    const pieces = extractDocPieces(doc);
    expect(pieces).toEqual(['Hello ', 'world', ' see ']);

    const next = applyDocPieces(doc, ['こんにちは', '世界', '見て']);
    const p = next.content![0].content!;
    expect(p[0].text).toBe('こんにちは ');
    expect(p[1].text).toBe('世界');
    expect(p[3].text).toBe('const x = 1');
    expect(p[4].text).toBe(' 見て ');
    expect(p[5].text).toBe('https://example.com');
    expect(next.content![1].content![0].text).toBe('doNotTranslate()');
  });

  it('translates both todo titles and note bodies across multiple entries', () => {
    const entries: Entry[] = [
      {
        kind: 'todo',
        title: 'Buy milk',
        content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'From the corner shop' }] }] },
        tags: ['errands'],
        due: null,
      },
      {
        kind: 'note',
        title: '',
        content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'See you tonight' }] }] },
        tags: [],
        due: null,
      },
    ];

    const pieces = extractEntriesPieces(entries);
    expect(pieces).toEqual(['Buy milk', 'From the corner shop', 'See you tonight']);

    const out = applyEntriesPieces(entries, ['牛乳を買う', '角のお店で', '今夜会いましょう']);
    expect(out[0].title).toBe('牛乳を買う');
    expect(out[0].content.content![0].content![0].text).toBe('角のお店で');
    expect(out[1].title).toBe('');
    expect(out[1].content.content![0].content![0].text).toBe('今夜会いましょう');
    expect(out[0].tags).toEqual(['errands']);
  });

  it('skips hidden/spoiler marks so ||spoiler|| text is never extracted or sent to cloud translate', () => {
    const doc: JSONNode = {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'Visible ' },
            { type: 'text', text: 'top secret', marks: [{ type: 'hidden' }] },
            { type: 'text', text: ' end' },
          ],
        },
      ],
    };
    const pieces = extractDocPieces(doc);
    expect(pieces).toEqual(['Visible ', ' end']);
    const next = applyDocPieces(doc, ['見える', '終わり']);
    const p = next.content![0].content!;
    expect(p[0].text).toBe('見える ');
    expect(p[1].text).toBe('top secret');
    expect(p[2].text).toBe(' 終わり');
  });
});
