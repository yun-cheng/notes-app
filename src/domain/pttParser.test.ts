import { describe, expect, it } from 'vitest';
import {
  buildPttBoardUrl,
  cleanPttCommentTime,
  extractPttAuthorId,
  extractPttCommentMedia,
  extractPttTitleTag,
  extractYouTubeId,
  formatPttFilterSummary,
  formatPttPushLabel,
  matchesPttBoardFilters,
  normalizePttBoardName,
  normalizePttImageUrl,
  normalizePttSeriesKey,
  parsePttArticleHtml,
  parsePttArticleUrl,
  parsePttBoardIndex,
  parsePttBoardUrl,
  parsePttPushCount,
} from './pttParser';

const SAMPLE_BOARD_HTML = `
<div class="btn-group btn-group-paging">
  <a class="btn wide" href="/bbs/Soft_Job/index1.html">最舊</a>
  <a class="btn wide" href="/bbs/Soft_Job/index1999.html">&lsaquo; 上頁</a>
  <a class="btn wide disabled">下頁 &rsaquo;</a>
</div>
<div class="r-list-container action-bar-margin bbs-screen">
  <div class="r-ent">
    <div class="nrec"><span class="hl f1">爆</span></div>
    <div class="title"><a href="/bbs/Soft_Job/M.1797391815.A.CA4.html">[心得] &quot;蕾潔時刻&quot; - AI 工程師實戰</a></div>
    <div class="meta"><div class="author">askaleroux</div><div class="date">12/16</div><div class="mark">M</div></div>
  </div>
  <div class="r-ent">
    <div class="nrec"><span class="hl f3">35</span></div>
    <div class="title"><a href="/bbs/Soft_Job/M.1797392000.A.1B2.html">[討論] Leetcode 還有意義嗎</a></div>
    <div class="meta"><div class="author">dev99</div><div class="date">12/16</div><div class="mark"></div></div>
  </div>
  <div class="r-ent">
    <div class="nrec"><span class="hl f0">X2</span></div>
    <div class="title"><a href="/bbs/Soft_Job/M.1797392100.A.3C4.html">[廢文] 測試被噓爆</a></div>
    <div class="meta"><div class="author">troll</div><div class="date">12/16</div><div class="mark"></div></div>
  </div>
  <div class="r-ent">
    <div class="nrec"></div>
    <div class="title">(本文已被刪除) [ghost]</div>
    <div class="meta"><div class="author">-</div><div class="date">12/16</div><div class="mark"></div></div>
  </div>
  <div class="r-list-sep"></div>
  <div class="r-ent">
    <div class="nrec"><span class="hl f2">5</span></div>
    <div class="title"><a href="/bbs/Soft_Job/M.1700000001.A.AAA.html">[公告] 板規說明</a></div>
    <div class="meta"><div class="author">mod1</div><div class="date">11/01</div><div class="mark">!</div></div>
  </div>
</div>`;

const SAMPLE_ARTICLE_HTML = `<!DOCTYPE html>
<html><body>
<div id="main-content" class="bbs-screen bbs-content">
<div class="article-metaline"><span class="article-meta-tag">作者</span><span class="article-meta-value">askaleroux (Falcon)</span></div>
<div class="article-metaline-right"><span class="article-meta-tag">看板</span><span class="article-meta-value">Soft_Job</span></div>
<div class="article-metaline"><span class="article-meta-tag">標題</span><span class="article-meta-value">Re: [閒聊] 做了一個 GalGame 陪伴刷題</span></div>
<div class="article-metaline"><span class="article-meta-tag">時間</span><span class="article-meta-value">Wed Dec 16 11:30:13 2026</span></div>

<a href="https://imgur.com/AbCd123" target="_blank">https://imgur.com/AbCd123</a>
<a href="https://i.imgur.com/photo99.png" target="_blank">https://i.imgur.com/photo99.png</a>

最近無聊的一次更新，加入了 Live2D 動態功能。

<span class="f2">※ 引述《olduser》之銘言：</span>
<span class="f6">: 之前寫了七年工程師</span>
--
<span class="f2">※ 發信站: 批踢踢實業坊(ptt.cc), 來自: 1.2.3.4</span>
<div class="push"><span class="hl push-tag">推 </span><span class="f3 hl push-userid">kurtsgm</span><span class="f3 push-content">: 猛哥推一個</span><span class="push-ipdatetime"> 12/16 11:53</span></div>
<div class="push"><span class="f1 hl push-tag">噓 </span><span class="f3 hl push-userid">hater01</span><span class="f3 push-content">: 刷題無用論</span><span class="push-ipdatetime"> 12/16 12:01</span></div>
<div class="push"><span class="f1 hl push-tag">→ </span><span class="f3 hl push-userid">askaleroux</span><span class="f3 push-content">: 感謝回饋！</span><span class="push-ipdatetime"> 12/16 12:05</span></div>
<div id="article-polling" data-pollurl="/poll/Soft_Job/M.1797391815.A.CA4.html?offset=1234"></div>
</div>
</body></html>`;

describe('pttParser', () => {
  it('normalizes board names, builds/parses board filter URLs, and strictly validates article URLs', () => {
    expect(normalizePttBoardName('Stock')).toBe('Stock');
    expect(normalizePttBoardName('https://www.ptt.cc/bbs/Gossiping/index.html')).toBe('Gossiping');
    expect(normalizePttBoardName('https://www.ptt.cc/atom/Soft_Job.xml')).toBe('Soft_Job');
    expect(normalizePttBoardName('https://evil.example.com/bbs/Stock/index.html')).toBeNull();
    expect(normalizePttBoardName('bad board!')).toBeNull();

    const built = buildPttBoardUrl('Gossiping', {
      minPush: 30,
      skipAnnouncements: true,
      titleTags: ['[爆卦]', '新聞'],
      keywords: ['AI', '台積電'],
      authors: ['@alice (Nick)'],
    });
    expect(built).toContain('https://www.ptt.cc/bbs/Gossiping/index.html#minPush=30');
    expect(parsePttBoardUrl(built!)).toEqual({
      board: 'Gossiping',
      fetchUrl: 'https://www.ptt.cc/bbs/Gossiping/index.html',
      canonicalUrl: built,
      minPush: 30,
      skipAnnouncements: true,
      titleTags: ['爆卦', '新聞'],
      keywords: ['AI', '台積電'],
      authors: ['alice'],
    });
    expect(formatPttFilterSummary(parsePttBoardUrl(built!)!)).toBe('≥30推 · [爆卦] [新聞] · 關鍵字: AI, 台積電 · 作者: alice');

    const art = parsePttArticleUrl('https://www.ptt.cc/bbs/Soft_Job/M.1797391815.A.CA4.html');
    expect(art).toMatchObject({
      board: 'Soft_Job',
      articleId: 'M.1797391815.A.CA4',
      publishedAtMs: 1797391815 * 1000,
    });
    expect(parsePttArticleUrl('https://evil.test/bbs/Soft_Job/M.1797391815.A.CA4.html')).toBeNull();
    expect(parsePttArticleUrl('https://www.ptt.cc/bbs/Soft_Job/index.html')).toBeNull();
  });

  it('parses push count badges and board index entries while flagging sticky announcements and skipping deleted rows', () => {
    expect(parsePttPushCount('爆')).toEqual({ label: '爆', score: 100 });
    expect(parsePttPushCount('43')).toEqual({ label: '43', score: 43 });
    expect(parsePttPushCount('X2')).toEqual({ label: 'X2', score: -20 });
    expect(parsePttPushCount('XX')).toEqual({ label: 'XX', score: -100 });
    expect(formatPttPushLabel(105)).toBe('爆');
    expect(formatPttPushLabel(-25)).toBe('X2');
    expect(extractPttAuthorId('askaleroux (Falcon)')).toBe('askaleroux');

    const idx = parsePttBoardIndex(SAMPLE_BOARD_HTML, 'Soft_Job');
    expect(idx.prevPageUrl).toBe('https://www.ptt.cc/bbs/Soft_Job/index1999.html');
    expect(idx.entries).toHaveLength(4); // Deleted row skipped.
    expect(idx.entries[0]).toMatchObject({
      articleId: 'M.1797391815.A.CA4',
      externalId: 'ptt:Soft_Job:M.1797391815.A.CA4',
      title: '[心得] "蕾潔時刻" - AI 工程師實戰',
      pushLabel: '爆',
      pushScore: 100,
      isSticky: false,
      isAnnouncement: false,
    });
    expect(idx.entries[2]).toMatchObject({ pushLabel: 'X2', pushScore: -20 });
    expect(idx.entries[3]).toMatchObject({
      title: '[公告] 板規說明',
      isSticky: true,
      isAnnouncement: true,
    });
  });

  it('parses article body, image URLs, quoted lines, and 推/噓/→ comments accurately', () => {
    const parsed = parsePttArticleHtml(SAMPLE_ARTICLE_HTML, 'https://www.ptt.cc/bbs/Soft_Job/M.1797391815.A.CA4.html');
    expect(parsed).not.toBeNull();
    expect(parsed!.board).toBe('Soft_Job');
    expect(parsed!.author).toBe('askaleroux (Falcon)');
    expect(parsed!.authorId).toBe('askaleroux');
    expect(parsed!.title).toBe('Re: [閒聊] 做了一個 GalGame 陪伴刷題');
    expect(parsed!.images).toEqual(['https://i.imgur.com/AbCd123.jpg', 'https://i.imgur.com/photo99.png']);
    expect(parsed!.markdown).toContain('最近無聊的一次更新');
    expect(parsed!.markdown).toContain('> 之前寫了七年工程師');
    expect(parsed!.markdown).not.toContain('※ 發信站');
    expect(parsed!.pushCount).toBe(1);
    expect(parsed!.booCount).toBe(1);
    expect(parsed!.arrowCount).toBe(1);
    expect(parsed!.netScore).toBe(0);
    expect(parsed!.pollUrl).toBe('/poll/Soft_Job/M.1797391815.A.CA4.html?offset=1234');
    expect(parsed!.comments).toEqual([
      { tag: '推', userId: 'kurtsgm', content: '猛哥推一個', time: '12/16 11:53' },
      { tag: '噓', userId: 'hater01', content: '刷題無用論', time: '12/16 12:01' },
      { tag: '→', userId: 'askaleroux', content: '感謝回饋！', time: '12/16 12:05' },
    ]);
  });

  it('handles nested richcontent embeds, 檔案過大 push notices, colored signatures, private image SSRF, cross-board prevPageUrl, and emoticons', () => {
    const weirdIndex = `
      <a class="btn wide" href="/bbs/OtherBoard/index99.html">&lsaquo; 上頁</a>
      <div class="r-ent"><div class="title">(本文已被刪除)</div><div class="dropdown"><a href="/bbs/Soft_Job/M.1797391815.A.AAA.html">ignored</a></div></div>
    `;
    const idx = parsePttBoardIndex(weirdIndex, 'Soft_Job');
    expect(idx.prevPageUrl).toBeNull();
    expect(idx.entries).toEqual([]);

    const trickyArticle = [
      '<div id="main-content" class="bbs-screen bbs-content">',
      '<div class="article-metaline"><span class="article-meta-tag">標題</span><span class="article-meta-value">Edge Cases</span></div>',
      '<div class="richcontent"><img src="https://i.imgur.com/one.jpg" /></div>',
      'MIDDLE TEXT MUST SURVIVE',
      ':D keep smiley intact',
      '<a href="https://127.0.0.1/secret.jpg">https://127.0.0.1/secret.jpg</a>',
      '<a href="https://i.imgur.com/public1.png">https://i.imgur.com/public1.png</a>',
      '<div class="richcontent"><div class="resize-container"><div class="resize-content"><iframe></iframe></div></div></div>',
      '<span class="f6">: quoted line\n</span>--\n<span class="f2">※ 發信站: 批踢踢實業坊(ptt.cc)</span>',
      '<div class="push"><span class="f1 hl push-tag">檔案過大！部分文章無法顯示</span></div>',
      '<div class="push"><span class="hl push-tag">推 </span><span class="f3 hl push-userid">alice</span><span class="f3 push-content">: 沒被吃掉</span><span class="push-ipdatetime"> 12/16 13:00</span></div>',
      '</div><div id="article-polling" data-pollurl="https://evil.test/poll"></div>',
    ].join('\n');
    const parsed = parsePttArticleHtml(trickyArticle, 'https://www.ptt.cc/bbs/Soft_Job/M.1797391815.A.CA4.html');
    expect(parsed).not.toBeNull();
    expect(parsed!.markdown).toContain('MIDDLE TEXT MUST SURVIVE');
    expect(parsed!.markdown).toContain(':D keep smiley intact');
    expect(parsed!.markdown).toContain('> quoted line');
    expect(parsed!.markdown).not.toContain('※ 發信站');
    expect(parsed!.images).toEqual(['https://i.imgur.com/public1.png']);
    expect(parsed!.pollUrl).toBeNull();
    expect(parsed!.comments).toEqual([{ tag: '推', userId: 'alice', content: '沒被吃掉', time: '12/16 13:00' }]);
  });

  it('extracts PTT title tags, Re:/Fw: series keys, board filter matches, and inline comment media', () => {
    expect(extractPttTitleTag('[標的] 2330 台積電多')).toBe('標的');
    expect(extractPttTitleTag('Re: [情報] 限時特價')).toBe('情報');
    expect(extractPttTitleTag('Fw: [新聞] 快訊')).toBe('新聞');
    expect(extractPttTitleTag('No bracket title')).toBeNull();

    const orig = normalizePttSeriesKey('Stock', '[標的] 2330 台積電多');
    const reply = normalizePttSeriesKey('Stock', 'Re: [標的] 2330   台積電多');
    const fwd = normalizePttSeriesKey('Stock', 'Fw: Re: [標的] 2330 台積電多');
    expect(orig).toEqual({ key: 'stock::[標的] 2330 台積電多', baseTitle: '[標的] 2330 台積電多', isReply: false, isForward: false });
    expect(reply?.key).toBe(orig?.key);
    expect(reply?.isReply).toBe(true);
    expect(fwd?.key).toBe(orig?.key);
    expect(fwd?.isForward).toBe(true);

    expect(
      matchesPttBoardFilters(
        { title: 'Re: [情報] 台積電 AI 折扣', author: 'Alice (TW)', pushScore: 45 },
        { minPush: 30, titleTags: ['情報', '標的'], keywords: ['台積電'], authors: ['alice'] },
      ),
    ).toBe(true);
    expect(
      matchesPttBoardFilters(
        { title: '[閒聊] 台積電 AI 折扣', author: 'Alice', pushScore: 45 },
        { minPush: 30, titleTags: ['情報', '標的'] },
      ),
    ).toBe(false);
    expect(
      matchesPttBoardFilters(
        { title: '[公告] 板規', author: 'mod', pushScore: 100 },
        { skipAnnouncements: true },
      ),
    ).toBe(false);

    expect(normalizePttImageUrl('https://meee.com.tw/AbCd1234')).toBe('https://i.meee.com.tw/AbCd1234.jpg');
    expect(normalizePttImageUrl('http://i.imgur.com/Legacy12.jpg')).toBe('https://i.imgur.com/Legacy12.jpg');
    expect(normalizePttImageUrl('http://legacy-host.example.com/pics/photo.JPG')).toBe(
      'http://legacy-host.example.com/pics/photo.JPG',
    );
    expect(normalizePttImageUrl('http://127.0.0.1/secret.jpg')).toBeNull();
    expect(normalizePttImageUrl('https://imgur.com/a/album123')).toBeNull();
    expect(extractYouTubeId('https://youtu.be/dQw4w9WgXcQ?t=42')).toBe('dQw4w9WgXcQ');
    expect(extractYouTubeId('https://www.youtube.com/shorts/dQw4w9WgXcQ')).toBe('dQw4w9WgXcQ');

    const media = extractPttCommentMedia(
      '看這張 https://imgur.com/AbCd123 和 https://meee.com.tw/XyZ98765，影片 https://youtu.be/dQw4w9WgXcQ。',
    );
    expect(media.images).toEqual([
      'https://i.imgur.com/AbCd123.jpg',
      'https://i.meee.com.tw/XyZ98765.jpg',
    ]);
    expect(media.youtube).toEqual([{ id: 'dQw4w9WgXcQ', url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' }]);
  });

  it('fast-counts push/boo/arrow tags identically when skipComments is enabled', () => {
    const html = `
      <div id="main-content" class="bbs-screen bbs-content">
        <div class="article-metaline"><span class="article-meta-tag">作者</span><span class="article-meta-value">alice (A)</span></div>
        <div class="article-metaline-right"><span class="article-meta-tag">看板</span><span class="article-meta-value">Stock</span></div>
        <div class="article-metaline"><span class="article-meta-tag">標題</span><span class="article-meta-value">[情報] 測試文章</span></div>
        <div class="article-metaline"><span class="article-meta-tag">時間</span><span class="article-meta-value">Thu Dec 17 10:00:00 2026</span></div>
        正文內容
        --
        <span class="f2">※ 發信站: 批踢踢實業坊(ptt.cc)</span>
        <div class="push"><span class="hl push-tag">推 </span><span class="f3 hl push-userid">u1</span><span class="f3 push-content">: +1</span><span class="push-ipdatetime"> 12/17 10:01</span></div>
        <div class="push"><span class="hl push-tag">推 </span><span class="f3 hl push-userid">u2</span><span class="f3 push-content">: +2</span><span class="push-ipdatetime"> 12/17 10:02</span></div>
        <div class="push"><span class="f1 hl push-tag">噓 </span><span class="f3 hl push-userid">u3</span><span class="f3 push-content">: -1</span><span class="push-ipdatetime"> 12/17 10:03</span></div>
        <div class="push"><span class="f1 hl push-tag">→ </span><span class="f3 hl push-userid">u4</span><span class="f3 push-content">: note</span><span class="push-ipdatetime"> 12/17 10:04</span></div>
      </div>
    `;
    const url = 'https://www.ptt.cc/bbs/Stock/M.1765936800.A.001.html';
    const full = parsePttArticleHtml(html, url);
    const fast = parsePttArticleHtml(html, url, Date.now(), { skipComments: true });
    expect(full).not.toBeNull();
    expect(fast).not.toBeNull();
    expect(fast!.title).toBe(full!.title);
    expect(fast!.markdown).toBe(full!.markdown);
    expect(fast!.pushCount).toBe(2);
    expect(fast!.booCount).toBe(1);
    expect(fast!.arrowCount).toBe(1);
    expect(fast!.netScore).toBe(1);
    expect(fast!.pushLabel).toBe('1');
    expect(fast!.comments).toEqual([]);

    expect(cleanPttCommentTime('114.32.12.5 12/18 14:20')).toBe('12/18 14:20');
    expect(cleanPttCommentTime('2001:b011:3800::1 12/18 14:20')).toBe('12/18 14:20');
    expect(cleanPttCommentTime('::ffff:114.32.12.5 12/18 14:20')).toBe('12/18 14:20');
    expect(cleanPttCommentTime('114.32.12.5')).toBe('');
    expect(cleanPttCommentTime('12/18 14:20')).toBe('12/18 14:20');
    expect(cleanPttCommentTime('14:20:35')).toBe('14:20:35');
  });

  it('strips trailing punctuation from bare image URLs in PTT article bodies', () => {
    const html = `
      <div id="main-content" class="bbs-screen bbs-content">
        <div class="article-metaline"><span class="article-meta-tag">標題</span><span class="article-meta-value">Punctuation</span></div>
        參考圖 (https://i.imgur.com/Paren123.jpg) 以及 https://i.imgur.com/Cjk456.png。還有 [https://i.imgur.com/Brack789.webp],
        --
        <span class="f2">※ 發信站: 批踢踢實業坊(ptt.cc)</span>
      </div>
    `;
    const parsed = parsePttArticleHtml(html, 'https://www.ptt.cc/bbs/Stock/M.1765936800.A.002.html');
    expect(parsed).not.toBeNull();
    expect(parsed!.images).toEqual([
      'https://i.imgur.com/Paren123.jpg',
      'https://i.imgur.com/Cjk456.png',
      'https://i.imgur.com/Brack789.webp',
    ]);
  });
});
