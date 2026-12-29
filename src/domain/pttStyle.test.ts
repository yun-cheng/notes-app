import { describe, expect, it } from 'vitest';
import { parsePttArticleHtml, parsePttBodyHtmlToDoc } from './pttParser';
import {
  docHasPttStyle,
  mergePttStyles,
  parsePttAnsiText,
  parsePttSpanClasses,
  pttStyleClassName,
  pttStyleDataToken,
  sanitizePttStyleAttrs,
} from './pttStyle';
import { plainText } from './content';

describe('pttStyle & PTT rich text parsing', () => {
  it('strictly allowlists PTT ANSI classes and drops no-op defaults', () => {
    expect(parsePttSpanClasses('f3 hl')).toEqual({ fg: 'f3', hl: true });
    expect(parsePttSpanClasses('b4 f7 hl xss-attempt style="color:red"')).toEqual({ fg: 'f7', bg: 'b4', hl: true });
    // Plain f7 without dark bg is default text, so it drops to null.
    expect(parsePttSpanClasses('f7')).toBeNull();
    expect(parsePttSpanClasses('f7 b7')).toEqual({ bg: 'b7' });
    expect(sanitizePttStyleAttrs({ fg: 'f9', bg: 'evil', hl: false })).toBeNull();
    expect(pttStyleClassName({ fg: 'f1', bg: 'b3', hl: true })).toBe('ptt-s ptt-f1 ptt-b3 ptt-hl');
    expect(mergePttStyles({ fg: 'f3', hl: true }, { fg: 'f1' })).toEqual({ fg: 'f1', hl: true });
    expect(mergePttStyles({ bg: 'b4' }, { fg: 'f3', hl: true })).toEqual({ fg: 'f3', bg: 'b4', hl: true });
  });

  it('preserves nested PTT HTML spans, colored links, and : quotes without double-decoding entities', () => {
    const html = [
      '<div id="main-content" class="bbs-screen bbs-content">',
      '<div class="article-metaline"><span class="article-meta-tag">作者</span><span class="article-meta-value">stockgod (股神)</span></div>',
      '<div class="article-metaline-right"><span class="article-meta-tag">看板</span><span class="article-meta-value">Stock</span></div>',
      '<div class="article-metaline"><span class="article-meta-tag">標題</span><span class="article-meta-value">[標的] 2330 台積電</span></div>',
      '<div class="article-metaline"><span class="article-meta-tag">時間</span><span class="article-meta-value">Sun Dec 20 10:00:00 2026</span></div>',
      '前言 <span class="f3 hl">重點<span class="f1">紅字</span>回黃</span>',
      '<span class="b4 f3 hl">藍底亮黃</span> 與 <span class="f6"><a href="https://example.com/r?a=1&amp;b=2">報告連結</a></span>',
      '安全測試 &amp;lt;script&amp;gt;',
      '',
      '<span class="f2">※ 引述《prev (前一位)》之銘言：',
      '</span><span class="f6">: 原文第一行',
      '</span><span class="f6">: 原文<span class="f3 hl">高光重點</span>',
      '</span>',
      '同意樓上！',
      '--',
      '<span class="f2">※ 發信站: 批踢踢實業坊(ptt.cc), 來自: 114.32.12.5</span>',
      '</div>',
    ].join('\n');
    const parsed = parsePttArticleHtml(html, 'https://www.ptt.cc/bbs/Stock/M.1766196000.A.001.html');
    expect(parsed).not.toBeNull();
    expect(parsed!.hasStyles).toBe(true);
    expect(docHasPttStyle(parsed!.contentDoc)).toBe(true);

    const blocks = parsed!.contentDoc.content ?? [];
    // Paragraph 1 (3 lines), Paragraph 2 (※ 引述), Blockquote (2 quoted lines), Paragraph 3 (同意樓上！)
    expect(blocks.map((b) => b.type)).toEqual(['paragraph', 'paragraph', 'blockquote', 'paragraph']);

    const p1Nodes = blocks[0].content ?? [];
    expect(p1Nodes.find((n) => n.text === '重點')?.marks).toEqual([{ type: 'pttStyle', attrs: { fg: 'f3', hl: true } }]);
    expect(p1Nodes.find((n) => n.text === '紅字')?.marks).toEqual([{ type: 'pttStyle', attrs: { fg: 'f1', hl: true } }]);
    expect(p1Nodes.find((n) => n.text === '回黃')?.marks).toEqual([{ type: 'pttStyle', attrs: { fg: 'f3', hl: true } }]);
    expect(p1Nodes.find((n) => n.text === '藍底亮黃')?.marks).toEqual([
      { type: 'pttStyle', attrs: { fg: 'f3', bg: 'b4', hl: true } },
    ]);
    expect(p1Nodes.find((n) => n.text === '報告連結')?.marks).toEqual([
      { type: 'pttStyle', attrs: { fg: 'f6' } },
      { type: 'link', attrs: { href: 'https://example.com/r?a=1&b=2' } },
    ]);
    // Single-pass entity decoding: `&amp;lt;script&amp;gt;` stays literal `&lt;script&gt;`, never `<script>`.
    const allText = plainText(parsed!.contentDoc);
    expect(allText).toContain('&lt;script&gt;');
    expect(allText).not.toContain('發信站');

    // Quoted lines preserve inner highlight inside blockquote with leading `: ` stripped.
    const quoteNodes = blocks[2].content?.[0]?.content ?? [];
    expect(quoteNodes.find((n) => n.text === '原文第一行')?.marks).toEqual([{ type: 'pttStyle', attrs: { fg: 'f6' } }]);
    expect(quoteNodes.find((n) => n.text === '高光重點')?.marks).toEqual([
      { type: 'pttStyle', attrs: { fg: 'f3', hl: true } },
    ]);
  });

  it('parses raw PTT BBS ANSI SGR sequences into pttStyle marks and clean Markdown', () => {
    const raw = '\x1b[1;33m台積電法說會\x1b[m 普通字 \x1b[44;1;31m紅字藍底\x1b[0m\n\x1b[36m: 引文\x1b[m';
    const res = parsePttAnsiText(raw);
    expect(res.hasStyles).toBe(true);
    expect(res.markdown).toBe('台積電法說會 普通字 紅字藍底\n> 引文');
    expect(res.markdown).not.toContain('\x1b');

    const p0 = res.doc.content?.[0]?.content ?? [];
    expect(p0[0]).toEqual({ type: 'text', text: '台積電法說會', marks: [{ type: 'pttStyle', attrs: { fg: 'f3', hl: true } }] });
    expect(p0[1]).toEqual({ type: 'text', text: ' 普通字 ' });
    expect(p0[2]).toEqual({
      type: 'text',
      text: '紅字藍底',
      marks: [{ type: 'pttStyle', attrs: { fg: 'f1', bg: 'b4', hl: true } }],
    });
    expect(res.doc.content?.[1]?.type).toBe('blockquote');
  });

  it('puts back together an address the editor cut at the right margin, and only that', () => {
    const start = 'https://www.espn.ph/nba/story/_/id/50879890/luka-doncic-lakers-staff-christmas-';
    const a = (url: string) => `<a href="${url}" target="_blank" rel="nofollow">${url}</a>`;
    const parse = (body: string) => {
      const page = `<div id="main-content" class="bbs-screen bbs-content">${body}\n--\n<span class="f2">※ 發信站: 批踢踢實業坊(ptt.cc)</span></div>`;
      return parsePttArticleHtml(page, 'https://www.ptt.cc/bbs/NBA/M.1798504371.A.C76.html')!;
    };
    const lines = (body: string) => parse(body).markdown.split('\n').filter(Boolean);

    const post = parse(`${a(start)}\ngift\n\nLuka`);
    expect(post.markdown).toBe(`${start}gift\n\nLuka`);
    expect(JSON.stringify(post.contentDoc)).toContain(`"href":"${start}gift"`);
    // Cut twice.
    const middle = 'x'.repeat(79);
    expect(lines(`${a(start)}\n${middle}\nend.html\nnext`)).toEqual([`${start}${middle}end.html`, 'next']);

    // What follows is something else, or the address wasn't cut.
    for (const next of ['gift 給大家', '----', '好看']) expect(lines(`${a(start)}\n${next}`)).toEqual([start, next]);
    expect(lines(`${a(start)}\n${a('https://example.com/b')}`)).toEqual([start, 'https://example.com/b']);
    expect(lines(`${a('https://example.com/a')}\ngift`)).toEqual(['https://example.com/a', 'gift']);
  });

  it('handles nested f7 color resets, pushed HTML sanitization, data-href/class immunity, and ANSI edge cases', () => {
    // Nested <span class="f7"> overrides inherited foreground color cleanly.
    const nested = parsePttBodyHtmlToDoc(
      '<span class="f3">黃<span class="f7">原色</span></span> <span class="b4 f3">藍底黃<span class="f7 hl">藍底亮白</span></span>',
    );
    const nodes = nested.doc.content?.[0]?.content ?? [];
    expect(nodes.find((n) => n.text === '黃')?.marks).toEqual([{ type: 'pttStyle', attrs: { fg: 'f3' } }]);
    expect(nodes.find((n) => n.text === '原色')?.marks).toBeUndefined();
    expect(nodes.find((n) => n.text === '藍底亮白')?.marks).toEqual([
      { type: 'pttStyle', attrs: { fg: 'f7', bg: 'b4', hl: true } },
    ]);

    // Pushed raw HTML strips script/style/comments/richcontent, ignores data-class/data-href, and single-decodes href.
    const dirty = parsePttBodyHtmlToDoc(
      '<!-- secret --><script>alert(1)</script><style>.x{color:red}</style>' +
        '<div class="richcontent"><img src="https://x.test/a.jpg"/>embed</div>' +
        '<span data-class="f1" class="f2">安全</span> ' +
        '<a data-href="https://evil.example" href="https://good.example/p?x=1&amp;amp;y=2">連結</a>',
    );
    const dirtyText = plainText(dirty.doc);
    expect(dirtyText).not.toContain('secret');
    expect(dirtyText).not.toContain('alert');
    expect(dirtyText).not.toContain('embed');
    const dirtyNodes = dirty.doc.content?.[0]?.content ?? [];
    expect(dirtyNodes.find((n) => n.text === '安全')?.marks).toEqual([{ type: 'pttStyle', attrs: { fg: 'f2' } }]);
    expect(dirtyNodes.find((n) => n.text === '連結')?.marks).toEqual([
      { type: 'link', attrs: { href: 'https://good.example/p?x=1&amp;y=2' } },
    ]);

    // ANSI edge cases: 256-color/RGB sub-params don't bleed as background codes, \x1b[1M & truncated trailing ESC stripped.
    const ansiEdge = parsePttAnsiText('\x1b[38;5;41m256色\x1b[1M\x1b[1;33m亮黃\x1b[1;3');
    expect(ansiEdge.markdown).toBe('256色亮黃');
    expect(ansiEdge.markdown).not.toContain('\x1b');
    const edgeNodes = ansiEdge.doc.content?.[0]?.content ?? [];
    expect(edgeNodes.find((n) => n.text === '256色')?.marks).toBeUndefined();
    expect(edgeNodes.find((n) => n.text === '亮黃')?.marks).toEqual([{ type: 'pttStyle', attrs: { fg: 'f3', hl: true } }]);

    // Clipboard round-trip token & `ptt-` prefixed class parsing.
    expect(pttStyleDataToken({ fg: 'f3', bg: 'b4', hl: true })).toBe('f3 b4 hl');
    expect(parsePttSpanClasses('ptt-s ptt-f3 ptt-hl')).toEqual({ fg: 'f3', hl: true });
  });
});
