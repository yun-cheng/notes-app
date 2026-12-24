import { describe, expect, it } from 'vitest';
import { feedPreviewExcerpt, resolveInlineImageUrl } from './feedDisplay';
import {
  isPttStructuredBlock,
  pttDisplayWidth,
  pttReflowJoinSeparator,
  reflowPttDoc,
  reflowPttPlainLines,
} from './pttReflow';
import { parsePttAnsiText } from './pttStyle';
import type { JSONNode } from './types';

describe('pttReflow', () => {
  it('unwraps classic 70-80 col PTT BBS auto-wrapped CJK prose without inserting stray spaces', () => {
    const lines = [
      '我覺得這個方案最大的問題在於初期建置成本實在太高了，加上後續維護的人力需',
      '求也不是小數目，如果團隊規模不夠大的話其實很容易做到一半就卡住。',
    ];
    expect(reflowPttPlainLines(lines)).toEqual([
      '我覺得這個方案最大的問題在於初期建置成本實在太高了，加上後續維護的人力需求也不是小數目，如果團隊規模不夠大的話其實很容易做到一半就卡住。',
    ]);
  });

  it('unwraps manual ~34-50 col PTT comma-ended wraps into flowing prose', () => {
    const lines = [
      '今天去面試一間位於竹科的 IC 設計公司，',
      '主管人非常好，聊了大概一個半小時，',
      '主要是針對系統架構跟之前做過的專案深入討論。',
    ];
    expect(reflowPttPlainLines(lines)).toEqual([
      '今天去面試一間位於竹科的 IC 設計公司，主管人非常好，聊了大概一個半小時，主要是針對系統架構跟之前做過的專案深入討論。',
    ]);
  });

  it('handles mixed English/CJK inverse word-wrap and ASCII word-boundary spacing', () => {
    const lines = [
      'We discussed the distributed system design around Kubernetes',
      'orchestration and database sharding in detail during the panel',
      'interview.',
    ];
    expect(reflowPttPlainLines(lines)).toEqual([
      'We discussed the distributed system design around Kubernetes orchestration and database sharding in detail during the panel interview.',
    ]);
    // Inverse word-wrap: prev is 48 cols, next token is 22 cols (48 + 1 + 22 = 71 >= 68).
    expect(
      reflowPttPlainLines([
        '這間外商後端團隊目前正在重構核心的微服務架構，特別強調 ',
        'DistributedTransaction 與一致性保證。',
      ]),
    ).toEqual(['這間外商後端團隊目前正在重構核心的微服務架構，特別強調 DistributedTransaction 與一致性保證。']);
    expect(pttReflowJoinSeparator('foo', 'bar')).toBe(' ');
    expect(pttReflowJoinSeparator('人力需', '求')).toBe('');
    expect(pttReflowJoinSeparator('使用 ', 'React')).toBe(' ');
    expect(pttDisplayWidth('中文AB')).toBe(6);
  });

  it('preserves short conversational Gossiping lines and poems without mashing clauses together', () => {
    const gossiping = ['如題', '剛剛去買便當', '發現雞腿飯漲到130了', '有沒有八卦？'];
    expect(reflowPttPlainLines(gossiping)).toEqual(gossiping);

    const casual = [
      '剛剛去吃拉麵排隊排了一個小時',
      '結果湯頭超鹹叉燒又很柴',
      '完全不推這家店',
    ];
    expect(reflowPttPlainLines(casual)).toEqual(casual);

    const poem = ['床前明月光', '疑是地上霜', '舉頭望明月', '低頭思故鄉'];
    expect(reflowPttPlainLines(poem)).toEqual(poem);
  });

  it('joins sentence-ending periods ONLY near the BBS right margin while keeping intentional short sentence breaks', () => {
    const intentional = [
      '這間公司的文化非常開放，大家都很樂意互相幫忙。',
      '不過加班頻率比預期高一點，需要自己評估一下。',
    ];
    expect(reflowPttPlainLines(intentional)).toEqual(intentional);

    const bbsNews = [
      '台積電今日公布最新季度財報，營收創下歷史新高，法人普遍看好下半年成長動能。',
      '外資報告指出，隨著 AI 伺服器需求持續爆發，先進製程產能利用率已接近滿載，',
      '預計今年資本支出將維持高檔水準。',
    ];
    expect(reflowPttPlainLines(bbsNews)).toEqual([
      '台積電今日公布最新季度財報，營收創下歷史新高，法人普遍看好下半年成長動能。外資報告指出，隨著 AI 伺服器需求持續爆發，先進製程產能利用率已接近滿載，預計今年資本支出將維持高檔水準。',
    ]);
  });

  it('preserves PTT news templates, key-value fields, fullwidth Chinese paragraph indents, lists, URLs, and metadata', () => {
    const news = [
      '1.媒體來源:',
      'ETtoday新聞雲',
      '2.記者署名:',
      '王小明',
      '3.完整新聞標題:',
      '台股早盤大漲三百點',
      '4.完整新聞內文:',
      '\u3000\u3000台積電今日公布最新季度財報，營收創下歷史新高，外資報告指出先進製程產',
      '能利用率已接近滿載。',
      '\u3000\u3000市場分析師進一步表示，下半年成長動能依舊強勁。',
      '5.完整新聞連結:',
      'https://finance.example.com/news/123',
      'Sent from JPTT on my iPhone',
    ];
    expect(reflowPttPlainLines(news)).toEqual([
      '1.媒體來源:',
      'ETtoday新聞雲',
      '2.記者署名:',
      '王小明',
      '3.完整新聞標題:',
      '台股早盤大漲三百點',
      '4.完整新聞內文:',
      '\u3000\u3000台積電今日公布最新季度財報，營收創下歷史新高，外資報告指出先進製程產能利用率已接近滿載。',
      '\u3000\u3000市場分析師進一步表示，下半年成長動能依舊強勁。',
      '5.完整新聞連結:',
      'https://finance.example.com/news/123',
      'Sent from JPTT on my iPhone',
    ]);
  });

  it('unwraps long wrapped list items while keeping each new list item on its own line', () => {
    const list = [
      '1. 這是第一點非常長的說明文字，因為超過七十欄所以被 BBS 編輯器自動換行到下一',
      '行繼續補充細節。',
      '2. 這是第二點短說明。',
    ];
    expect(reflowPttPlainLines(list)).toEqual([
      '1. 這是第一點非常長的說明文字，因為超過七十欄所以被 BBS 編輯器自動換行到下一行繼續補充細節。',
      '2. 這是第二點短說明。',
    ]);
  });

  it('never reflows ASCII/ANSI art or column-aligned tables', () => {
    const table = [
      '球隊      勝    敗    勝率',
      '中信兄弟  45    30    .600',
      '統一獅    42    33    .560',
    ];
    expect(isPttStructuredBlock(table)).toBe(true);
    expect(reflowPttPlainLines(table)).toEqual(table);

    const boxArt = ['┌───────┐', '│  PTT  │', '└───────┘'];
    expect(isPttStructuredBlock(boxArt)).toBe(true);
    expect(reflowPttPlainLines(boxArt)).toEqual(boxArt);

    const roundedArt = ['╭───────╮', '╰───────╯'];
    expect(isPttStructuredBlock(roundedArt)).toBe(true);
    expect(reflowPttPlainLines(roundedArt)).toEqual(roundedArt);

    // Space-painted ANSI pixel art (`\x1b[41m  \x1b[44m  \x1b[m`) must never be reflowed.
    const spaceArt = parsePttAnsiText('\x1b[41m  \x1b[44m  \x1b[m\n\x1b[44m  \x1b[41m  \x1b[m').doc;
    expect(reflowPttDoc(spaceArt)).toBe(spaceArt);
  });

  it('preserves fullwidth-colon key-value fields, odd/2-dash dividers, and unwraps wrapped decimals and CRLF text', () => {
    // Fullwidth-colon key-value lines without trailing space (`薪資：150萬`, `缺點：...`).
    const kv = [
      '優點：團隊氣氛很好，而且主管很願意帶新人，專案技術棧也算現代化，',
      '缺點：工時偏長且偶爾需要支援跨時區會議。',
      '薪資：150萬',
      '地點：台北內湖',
    ];
    expect(reflowPttPlainLines(kv)).toEqual(kv);

    // Dividers of any length (`--`, `---`, `-----`) stay on their own lines.
    const withDividers = [
      '今天去面試一間位於竹科的 IC 設計公司，主管人非常好，聊了大概一個半小時，',
      '---',
      '以上僅供參考。',
      '--',
    ];
    expect(reflowPttPlainLines(withDividers)).toEqual(withDividers);

    // Decimal/version numbers at the start of a wrapped line (`58.5%`, `2.4GHz`) are NOT numbered list items.
    const decimalWrap = [
      '台積電本季毛利率表現大幅優於市場原先預期，最新公布的數字來到驚人的',
      '58.5% 並創下近兩年新高。',
    ];
    expect(reflowPttPlainLines(decimalWrap)).toEqual([
      '台積電本季毛利率表現大幅優於市場原先預期，最新公布的數字來到驚人的58.5% 並創下近兩年新高。',
    ]);

    // Literal `\r\n` inside a text node splits and reflows cleanly without leaving stray `\r`.
    const crlfDoc: JSONNode = {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            {
              type: 'text',
              text: '今天去面試一間位於竹科的 IC 設計公司，主管人非常好，聊了大概一個半小時，\r\n主要是針對系統架構深入討論。',
            },
          ],
        },
      ],
    };
    const reflowedCrlf = reflowPttDoc(crlfDoc);
    const crlfText = (reflowedCrlf.content?.[0]?.content ?? []).map((n) => n.text ?? '').join('');
    expect(crlfText).not.toContain('\r');
    expect(crlfText).toBe('今天去面試一間位於竹科的 IC 設計公司，主管人非常好，聊了大概一個半小時，主要是針對系統架構深入討論。');
  });

  it('reflows TipTap PTT documents losslessly while preserving pttStyle marks, inline images, quotes, and paragraph boundaries', () => {
    const rawAnsi = [
      '\x1b[1;33m今天去面試一間位於竹科的 IC 設計公司，主管人非常好，聊了大概一個半小時，\x1b[m',
      '\x1b[1;33m主要是針對系統架構跟之前做過的專案深入討論。\x1b[m',
      'https://i.imgur.com/DemoChart.png',
      '這張圖整理了各階段時程。',
      '',
      ': ※ 引述《prevuser (前作者)》之銘言：',
      ': 我覺得這個方案最大的問題在於初期建置成本實在太高了，加上後續維護的人力',
      ': 需求也不是小數目。',
    ].join('\n');

    const { doc } = parsePttAnsiText(rawAnsi);
    const snapshotBefore = JSON.stringify(doc);
    const reflowed = reflowPttDoc(doc, {
      isImageUrl: (u) => !!resolveInlineImageUrl(u),
    });

    // Input doc is never mutated (required for toggling Original line breaks).
    expect(JSON.stringify(doc)).toBe(snapshotBefore);

    // Paragraph 1: wrapped yellow styled lines joined cleanly; inline image and following line stay separate.
    const p1 = reflowed.content?.[0];
    expect(p1?.type).toBe('paragraph');
    const p1Plain = (p1?.content ?? [])
      .map((n) => (n.type === 'hardBreak' ? '\n' : (n.text ?? '')))
      .join('');
    expect(p1Plain).toBe(
      '今天去面試一間位於竹科的 IC 設計公司，主管人非常好，聊了大概一個半小時，主要是針對系統架構跟之前做過的專案深入討論。\nhttps://i.imgur.com/DemoChart.png\n這張圖整理了各階段時程。',
    );
    // Styled marks survive reflow intact.
    expect(p1?.content?.[0]?.marks).toEqual([{ type: 'pttStyle', attrs: { fg: 'f3', hl: true } }]);

    // Blockquote: `※ 引述` stays on its own line while wrapped quote prose unwraps cleanly.
    const bq = reflowed.content?.[1];
    expect(bq?.type).toBe('blockquote');
    const bqPlain = (bq?.content?.[0]?.content ?? [])
      .map((n) => (n.type === 'hardBreak' ? '\n' : (n.text ?? '')))
      .join('');
    expect(bqPlain).toBe(
      '※ 引述《prevuser (前作者)》之銘言：\n我覺得這個方案最大的問題在於初期建置成本實在太高了，加上後續維護的人力需求也不是小數目。',
    );
  });

  it('preserves original line breaks in feedPreviewExcerpt by default (no comma line-concatenation in feed list) and still supports explicit reflowPtt', () => {
    const doc: JSONNode = {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: '今天去面試一間位於竹科的 IC 設計公司，主管人非常好，聊了大概一個半小時，' },
            { type: 'hardBreak' },
            { type: 'text', text: '主要是針對系統架構跟之前做過的專案深入討論。' },
          ],
        },
        {
          type: 'paragraph',
          content: [{ type: 'text', text: '第二段短結論。' }],
        },
      ],
    };

    // Feed list previews keep original line breaks across all platforms (including PTT).
    expect(feedPreviewExcerpt(doc, undefined, 360, { platform: 'ptt' })).toBe(
      '今天去面試一間位於竹科的 IC 設計公司，主管人非常好，聊了大概一個半小時，\n主要是針對系統架構跟之前做過的專案深入討論。\n第二段短結論。',
    );
    expect(feedPreviewExcerpt(doc, undefined, 360, { platform: 'rss' })).toBe(
      '今天去面試一間位於竹科的 IC 設計公司，主管人非常好，聊了大概一個半小時，\n主要是針對系統架構跟之前做過的專案深入討論。\n第二段短結論。',
    );
    // Explicit opt-in reflow remains available when requested.
    expect(feedPreviewExcerpt(doc, undefined, 360, { platform: 'ptt', reflowPtt: true })).toBe(
      '今天去面試一間位於竹科的 IC 設計公司，主管人非常好，聊了大概一個半小時，主要是針對系統架構跟之前做過的專案深入討論。\n第二段短結論。',
    );
  });
});
