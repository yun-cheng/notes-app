import { describe, expect, it } from 'vitest';
import { feedMuteReason } from './chatSettings';
import {
  canonicalFeedImageUrl,
  collectFeedEntryPhotoUrls,
  effectiveFeedCommentCount,
  FEED_TIME_OPTIONS,
  feedAvatarInitial,
  feedImageDedupeKey,
  feedPreviewExcerpt,
  feedTimeRangeMs,
  formatFeedAuthor,
  formatFeedHeader,
  formatFeedSourceLabel,
  formatPttCommentTime,
  formatRelativeFeedTime,
  isDcardStickerUrl,
  isFeedSourceRedundant,
  joinSplitPttCommentLines,
  mergePttComments,
  parseFeedTimeRange,
  parseFeedTitle,
  resolveInlineImageUrl,
  stripImageUrlsFromExcerpt,
} from './feedDisplay';

describe('feedDisplay', () => {
  it('formats PTT authors cleanly without parenthetical nickname noise', () => {
    expect(formatFeedAuthor({ platform: 'ptt', author: 'opdev (原PO工程師)' })).toEqual({
      label: 'opdev',
      full: 'opdev (原PO工程師)',
    });
    expect(formatFeedAuthor({ platform: 'instagram', author: '@natgeo' })).toEqual({
      label: '@natgeo',
    });
  });

  it('builds clean source labels and strips PTT filter suffixes', () => {
    expect(formatFeedSourceLabel({ platform: 'ptt', pttBoard: 'Gossiping', source: 'PTT Gossiping (≥30推)' })).toBe(
      'PTT Gossiping',
    );
    expect(formatFeedSourceLabel({ platform: 'ptt', source: 'PTT Stock (爆)' })).toBe('PTT Stock');
    expect(formatFeedSourceLabel({ platform: 'instagram', source: 'My IG Home Feed' })).toBe('Instagram');
    expect(formatFeedSourceLabel({ platform: 'reddit', source: 'r/LocalLLaMA' })).toBe('r/LocalLLaMA');
    expect(formatFeedSourceLabel({ platform: 'rss', url: 'https://www.stratechery.com/feed/' })).toBe('stratechery.com');
  });

  it('hides redundant destination when already inside the matching Space, and shows Threads-style › outside it', () => {
    const ptt = { platform: 'ptt' as const, author: 'opdev (原PO)', pttBoard: 'Gossiping', source: 'PTT Gossiping' };
    expect(isFeedSourceRedundant(ptt, 'PTT Gossiping')).toBe(true);
    expect(isFeedSourceRedundant(ptt, 'Gossiping')).toBe(true);
    expect(isFeedSourceRedundant(ptt, 'Tech News')).toBe(false);

    expect(formatFeedHeader(ptt, { currentSpaceName: 'PTT Gossiping' })).toEqual({
      primary: 'opdev',
      primaryTitle: 'opdev (原PO)',
      destination: null,
      category: null,
      sourceLabel: 'PTT Gossiping',
    });

    // Inside a multi-board "PTT" Space, keep the board name while stripping the redundant "PTT " prefix.
    expect(isFeedSourceRedundant(ptt, 'PTT')).toBe(false);
    expect(isFeedSourceRedundant(ptt, 'PTT Stock & Gossiping')).toBe(false);
    expect(formatFeedHeader(ptt, { currentSpaceName: 'PTT' })).toEqual({
      primary: 'opdev',
      primaryTitle: 'opdev (原PO)',
      destination: 'Gossiping',
      category: null,
      sourceLabel: 'PTT Gossiping',
    });

    expect(formatFeedHeader(ptt, { currentSpaceName: 'All News' })).toEqual({
      primary: 'opdev',
      primaryTitle: 'opdev (原PO)',
      destination: 'PTT Gossiping',
      category: null,
      sourceLabel: 'PTT Gossiping',
    });

    expect(formatFeedHeader(ptt, { currentSpaceName: 'PTT Gossiping', alwaysShowSource: true })).toEqual({
      primary: 'opdev',
      primaryTitle: 'opdev (原PO)',
      destination: 'PTT Gossiping',
      category: null,
      sourceLabel: 'PTT Gossiping',
    });

    // Instagram Space hides redundant › Instagram, while cross-space shows @natgeo › Instagram.
    const ig = { platform: 'instagram' as const, author: '@natgeo', source: 'My IG Home Feed' };
    expect(formatFeedHeader(ig, { currentSpaceName: 'Instagram' }).destination).toBeNull();
    expect(formatFeedHeader(ig, { currentSpaceName: 'Instagram mx123' }).destination).toBeNull();
    expect(formatFeedHeader(ig).destination).toBe('Instagram');

    // No-author RSS post falls back to sourceLabel as primary with no dangling destination.
    const rss = { platform: 'rss' as const, source: 'Stratechery', url: 'https://stratechery.com/2026/post' };
    expect(formatFeedHeader(rss, { currentSpaceName: 'Stratechery' })).toEqual({
      primary: 'Stratechery',
      destination: null,
      category: null,
      sourceLabel: 'Stratechery',
    });
  });

  it('extracts PTT [category] subgroup labels into who › Board › Category and cleans the title', () => {
    const ptt = { platform: 'ptt' as const, author: 'alice (愛麗絲)', pttBoard: 'Gossiping', source: 'PTT Gossiping' };
    expect(parseFeedTitle(ptt, '[問卦] 為什麼今天這麼冷')).toEqual({
      category: '問卦',
      displayTitle: '為什麼今天這麼冷',
    });
    expect(parseFeedTitle(ptt, 'Re: [請益] 2026 軟體工程師面試心得')).toEqual({
      category: '請益',
      displayTitle: 'Re: 2026 軟體工程師面試心得',
    });
    expect(parseFeedTitle(ptt, 'Fw: [新聞] 台積電法說會')).toEqual({
      category: '新聞',
      displayTitle: 'Fw: 台積電法說會',
    });
    // Empty remainder or purely numeric bracket tags stay untouched.
    expect(parseFeedTitle(ptt, '[閒聊]')).toEqual({ category: null, displayTitle: '[閒聊]' });
    expect(parseFeedTitle(ptt, '[12/19] 今日重點')).toEqual({ category: null, displayTitle: '[12/19] 今日重點' });
    // Non-PTT feeds keep brackets untouched.
    expect(parseFeedTitle({ platform: 'rss' }, '[News] Release notes')).toEqual({
      category: null,
      displayTitle: '[News] Release notes',
    });

    // Multi-board PTT space renders alice › Gossiping › 問卦.
    expect(formatFeedHeader(ptt, { currentSpaceName: 'PTT', title: '[問卦] 為什麼今天這麼冷' })).toEqual({
      primary: 'alice',
      primaryTitle: 'alice (愛麗絲)',
      destination: 'Gossiping',
      category: '問卦',
      sourceLabel: 'PTT Gossiping',
    });
    // Single-board PTT Gossiping space omits redundant board and renders alice › 問卦.
    expect(formatFeedHeader(ptt, { currentSpaceName: 'PTT Gossiping', title: '[問卦] 為什麼今天這麼冷' })).toEqual({
      primary: 'alice',
      primaryTitle: 'alice (愛麗絲)',
      destination: null,
      category: '問卦',
      sourceLabel: 'PTT Gossiping',
    });
  });

  it('matches muted PTT author by base userId even with nested parens or legacy full-string mute', () => {
    expect(
      feedMuteReason(
        { author: 'opdev (台北新暱稱)', source: 'PTT Soft_Job' },
        '面試心得',
        { mutedAuthors: ['opdev'] },
      ),
    ).toBe('@opdev');
    expect(
      feedMuteReason(
        { author: 'alice ((つд⊂))', source: 'PTT Gossiping' },
        '閒聊',
        { mutedAuthors: ['alice'] },
      ),
    ).toBe('@alice');
    expect(
      feedMuteReason(
        { author: 'alice (新暱稱)', source: 'PTT Gossiping' },
        '閒聊',
        { mutedAuthors: ['alice (舊暱稱)'] },
      ),
    ).toBe('@alice');
  });

  it('collects all safe HTTPS photo URLs in document order across inline prose and enclosures without duplicates', () => {
    const urls = collectFeedEntryPhotoUrls({
      content: {
        type: 'doc',
        content: [
          {
            type: 'paragraph',
            content: [
              { type: 'text', text: 'Pic 1 https://imgur.com/First123 and pic 2 https://i.imgur.com/Second456.png' },
            ],
          },
          { type: 'image', attrs: { src: 'javascript:alert(1)' } },
          { type: 'image', attrs: { src: 'https://cdn.example.com/third.webp' } },
        ],
      },
      feed: {
        platform: 'ptt',
        images: ['https://i.imgur.com/First123.jpg', 'https://cdn.example.com/fourth.jpg'],
      },
    });
    expect(urls).toEqual([
      'https://i.imgur.com/First123.jpg',
      'https://i.imgur.com/Second456.png',
      'https://cdn.example.com/third.webp',
      'https://cdn.example.com/fourth.jpg',
    ]);
  });

  it('excludes already archivedImages from collectFeedEntryPhotoUrls to prevent duplicate Drive re-saves', () => {
    const urls = collectFeedEntryPhotoUrls({
      content: {
        type: 'doc',
        content: [
          {
            type: 'paragraph',
            content: [
              { type: 'text', text: 'Archived https://imgur.com/Done123 and remaining https://i.imgur.com/Keep456.jpg' },
            ],
          },
        ],
      },
      feed: {
        platform: 'ptt',
        images: ['https://imgur.com/Done123', 'https://cdn.example.com/done2.png', 'https://cdn.example.com/keep2.png'],
        archivedImages: ['https://i.imgur.com/Done123.jpg', 'https://cdn.example.com/done2.png'],
      },
    });
    expect(urls).toEqual(['https://i.imgur.com/Keep456.jpg', 'https://cdn.example.com/keep2.png']);
  });

  it('computes effective feed comment counts with PTT push-score & boom fallbacks and live overrides', () => {
    expect(effectiveFeedCommentCount({ platform: 'ptt', pttCommentCount: 0, pttPushScore: 25 })).toBe(25);
    expect(effectiveFeedCommentCount({ platform: 'ptt', pttCommentCount: 0, pttPushLabel: '爆', pttPushScore: 100 })).toBe(100);
    expect(effectiveFeedCommentCount({ platform: 'ptt', pttCommentCount: 12, pttPushScore: 30 })).toBe(30);
    expect(effectiveFeedCommentCount({ platform: 'ptt', pttCommentCount: 12, pttPushScore: 30 }, 48)).toBe(48);
    expect(effectiveFeedCommentCount({ platform: 'dcard', dcardCommentCount: 0, dcardComments: [{ floor: 1, author: 'A', content: 'hi' }] })).toBe(1);
  });

  it('preserves line breaks in feedPreviewExcerpt & stripImageUrlsFromExcerpt while stripping inline image URLs', () => {
    const excerpt = feedPreviewExcerpt(
      {
        type: 'doc',
        content: [
          {
            type: 'paragraph',
            content: [
              { type: 'text', text: '第一行重點' },
              { type: 'hardBreak' },
              { type: 'text', text: '第二行說明 https://imgur.com/AbCd123' },
            ],
          },
          {
            type: 'paragraph',
            content: [{ type: 'text', text: 'https://i.imgur.com/Solo999.jpg' }],
          },
          {
            type: 'paragraph',
            content: [{ type: 'text', text: '第三段結論   有多餘空白' }],
          },
        ],
      },
      ['https://i.imgur.com/Solo999.jpg'],
    );
    expect(excerpt).toBe('第一行重點\n第二行說明\n\n第三段結論 有多餘空白');
    expect(stripImageUrlsFromExcerpt('Line 1\nhttps://i.imgur.com/pic.png\nLine 2')).toBe('Line 1\n\nLine 2');

    // Bullet lists do not insert artificial double blank lines between items.
    const listExcerpt = feedPreviewExcerpt({
      type: 'doc',
      content: [
        {
          type: 'bulletList',
          content: [
            { type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Item 1' }] }] },
            { type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Item 2' }] }] },
          ],
        },
      ],
    });
    expect(listExcerpt).toBe('Item 1\nItem 2');
  });

  it('extracts code-point-safe avatar initials including emoji-prefixed handles', () => {
    expect(feedAvatarInitial('@natgeo')).toBe('N');
    expect(feedAvatarInitial('🚀TechNews')).toBe('🚀');
    expect(feedAvatarInitial('')).toBe('?');
  });

  it('formats recent PTT and epoch comment timestamps as Threads-style relative ages with full tooltips', () => {
    // 2026-12-20 14:30:00 Asia/Taipei (UTC+8) = 2026-12-20T06:30:00Z
    const now = Date.UTC(2026, 11, 20, 6, 30, 0);
    const postAt = Date.UTC(2026, 11, 20, 4, 0, 0);

    expect(formatPttCommentTime('114.32.12.5 12/20 14:25', { postCreatedAt: postAt, now })).toEqual({
      label: '5m',
      full: '12/20 14:25',
    });
    // Missing/zero postCreatedAt still resolves against current year instead of 1970.
    expect(formatPttCommentTime('12/20 14:25', { postCreatedAt: 0, now })).toEqual({
      label: '5m',
      full: '12/20 14:25',
    });
    expect(formatPttCommentTime('12/20 11:30', { postCreatedAt: postAt, now })).toEqual({
      label: '3h',
      full: '12/20 11:30',
    });
    expect(formatPttCommentTime('12/18 14:00', { postCreatedAt: postAt - 3 * 86_400_000, now })).toEqual({
      label: '2d',
      full: '12/18 14:00',
    });
    // Older than 7 days falls back to clean MM/DD HH:MM
    expect(formatPttCommentTime('12/01 09:15', { postCreatedAt: Date.UTC(2026, 11, 1, 0, 0, 0), now })).toEqual({
      label: '12/01 09:15',
      full: '12/01 09:15',
    });
    // Dec 31 -> Jan 1 year rollover
    const jan1Now = Date.UTC(2027, 0, 1, 0, 10, 0); // 2027-01-01 08:10 UTC+8
    const dec31Post = Date.UTC(2026, 11, 31, 15, 0, 0); // 2026-12-31 23:00 UTC+8
    expect(formatPttCommentTime('01/01 08:05', { postCreatedAt: dec31Post, now: jan1Now })).toEqual({
      label: '5m',
      full: '01/01 08:05',
    });
    expect(formatRelativeFeedTime(now - 30_000, now).label).toBe('now');
    expect(formatRelativeFeedTime(now - 45 * 60_000, now).label).toBe('45m');
  });

  it('merges consecutive split same-author PTT comments while preserving floor ranges and smart line breaks', () => {
    const postAt = Date.UTC(2026, 11, 20, 4, 0, 0);
    const merged = mergePttComments(
      [
        // 1-2: Mid-sentence CJK BBS column wrap (~46+ display cols) within same minute -> joins seamlessly without \n
        { tag: '推', userId: 'alice', content: '這篇整理真的非常詳細，尤其系統設計那一段完全講到重', time: '114.32.12.5 12/20 14:25' },
        { tag: '→', userId: 'alice', content: '點，感謝原PO無私分享！', time: '114.32.12.5 12/20 14:25' },
        // 3-4: Short manual two-line push across minute rollover (14:25 -> 14:26, <= 60s) -> merges with \n
        { tag: '推', userId: 'bob', content: '推分享！', time: '12/20 14:25' },
        { tag: '→', userId: 'bob', content: '請問底薪有保14嗎？', time: '12/20 14:26' },
        // 5: Same author bob, but 5 minutes later -> does NOT merge
        { tag: '→', userId: 'bob', content: '剛剛忘記問遠端政策', time: '12/20 14:31' },
        // 6-7: Opposite polarity (推 then 噓) -> never merges even in same minute
        { tag: '推', userId: 'carol', content: '前半段不錯', time: '12/20 14:32' },
        { tag: '噓', userId: 'carol', content: '後半段太水', time: '12/20 14:32' },
        // 8-9: Continuation followed by a fresh 推 -> does NOT merge
        { tag: '→', userId: 'dave', content: '先卡位', time: '12/20 14:33' },
        { tag: '推', userId: 'dave', content: '看完補推', time: '12/20 14:33' },
        // 10-11: Text followed by an image URL on the next → line -> merges with \n so inline thumbnail renders
        { tag: '→', userId: 'eve', content: '補充一張參考圖給大家看一下', time: '12/20 14:34' },
        { tag: '→', userId: 'eve', content: 'https://i.imgur.com/Ref123.jpg', time: '12/20 14:34' },
      ],
      { postCreatedAt: postAt },
    );

    expect(merged).toHaveLength(8);
    expect(merged[0]).toMatchObject({
      tag: '推',
      userId: 'alice',
      floor: 1,
      endFloor: 2,
      lineCount: 2,
      content: '這篇整理真的非常詳細，尤其系統設計那一段完全講到重點，感謝原PO無私分享！',
    });
    expect(merged[1]).toMatchObject({
      tag: '推',
      userId: 'bob',
      floor: 3,
      endFloor: 4,
      lineCount: 2,
      content: '推分享！\n請問底薪有保14嗎？',
    });
    expect(merged[2]).toMatchObject({
      tag: '→',
      userId: 'bob',
      floor: 5,
      endFloor: 5,
      lineCount: 1,
      content: '剛剛忘記問遠端政策',
    });
    expect(merged[3]).toMatchObject({ tag: '推', userId: 'carol', floor: 6, endFloor: 6 });
    expect(merged[4]).toMatchObject({ tag: '噓', userId: 'carol', floor: 7, endFloor: 7 });
    expect(merged[5]).toMatchObject({ tag: '→', userId: 'dave', floor: 8, endFloor: 8 });
    expect(merged[6]).toMatchObject({ tag: '推', userId: 'dave', floor: 9, endFloor: 9 });
    expect(merged[7]).toMatchObject({
      tag: '→',
      userId: 'eve',
      floor: 10,
      endFloor: 11,
      lineCount: 2,
      content: '補充一張參考圖給大家看一下\nhttps://i.imgur.com/Ref123.jpg',
    });
  });

  it('caps merged PTT continuation groups at 12 lines and joins ASCII mid-word-boundary wraps with a space', () => {
    const joined = joinSplitPttCommentLines(
      'This is a pretty long English push comment that reaches',
      'the PTT terminal width cleanly',
      'enguser',
    );
    expect(joined).toBe('This is a pretty long English push comment that reaches the PTT terminal width cleanly');

    const lines = Array.from({ length: 14 }, (_, i) => ({
      tag: i === 0 ? ('推' as const) : ('→' as const),
      userId: 'longwriter',
      content: `第${i + 1}段補充說明內容`,
      time: '12/20 15:00',
    }));
    const merged = mergePttComments(lines, { postCreatedAt: Date.UTC(2026, 11, 20, 4, 0, 0) });
    expect(merged).toHaveLength(2);
    expect(merged[0]).toMatchObject({ floor: 1, endFloor: 12, lineCount: 12 });
    expect(merged[1]).toMatchObject({ floor: 13, endFloor: 14, lineCount: 2 });
  });

  it('preserves line breaks across empty continuation lines and keeps distinct 推/噓 votes separate', () => {
    const postAt = Date.UTC(2026, 11, 20, 4, 0, 0);
    const merged = mergePttComments(
      [
        { tag: '推', userId: 'alice', content: '第一段寫滿整行快要超過五十個字元的時候如果中間插了一行空', time: '12/20 14:25' },
        { tag: '→', userId: 'alice', content: '   ', time: '12/20 14:25' },
        { tag: '→', userId: 'alice', content: '第二段應該換行而不是黏在一起', time: '12/20 14:25' },
        // Same-minute 推+推 are separate votes and must stay 1:1 with pushCount.
        { tag: '推', userId: 'bob', content: '一推', time: '12/20 14:26' },
        { tag: '推', userId: 'bob', content: '二推', time: '12/20 14:26' },
      ],
      { postCreatedAt: postAt },
    );
    expect(merged).toHaveLength(3);
    expect(merged[0]).toMatchObject({
      floor: 1,
      endFloor: 3,
      lineCount: 3,
      content: '第一段寫滿整行快要超過五十個字元的時候如果中間插了一行空\n第二段應該換行而不是黏在一起',
    });
    expect(merged[1]).toMatchObject({ floor: 4, endFloor: 4, content: '一推' });
    expect(merged[2]).toMatchObject({ floor: 5, endFloor: 5, content: '二推' });
  });

  it('rejects private, loopback, link-local, and ULA hosts in canonicalFeedImageUrl and collectFeedEntryPhotoUrls', () => {
    expect(canonicalFeedImageUrl('https://cdn.example.com/ok.jpg')).toBe('https://cdn.example.com/ok.jpg');
    expect(canonicalFeedImageUrl('http://127.0.0.1/secret.jpg')).toBeNull();
    expect(canonicalFeedImageUrl('https://169.254.169.254/latest.png')).toBeNull();
    expect(canonicalFeedImageUrl('https://localhost/local.png')).toBeNull();
    expect(canonicalFeedImageUrl('https://[fc00::1]/ula.jpg')).toBeNull();

    const urls = collectFeedEntryPhotoUrls({
      content: {
        type: 'doc',
        content: [
          { type: 'image', attrs: { src: 'http://127.0.0.1/private.jpg' } },
          { type: 'image', attrs: { src: 'https://cdn.example.com/public.jpg' } },
        ],
      },
      feed: {
        platform: 'rss',
        images: ['https://10.0.0.1/lan.png', 'https://cdn.example.com/enclosure.webp'],
      },
    });
    expect(urls).toEqual(['https://cdn.example.com/public.jpg', 'https://cdn.example.com/enclosure.webp']);
  });

  it('detects Dcard built-in sticker URLs so stickers render at compact native size instead of full post width', () => {
    expect(isDcardStickerUrl('https://sticker-assets.dcard.tw/images/abc-123/orig.png')).toBe(true);
    expect(isDcardStickerUrl('https://cdn.sticker-assets.dcard.tw/images/abc-123/orig.png')).toBe(true);
    expect(isDcardStickerUrl('https://STICKER-ASSETS.DCARD.TW./images/xyz/full.webp')).toBe(true);
    expect(isDcardStickerUrl('https://megapx-assets.dcard.tw/stickers/pack1/01.png')).toBe(true);
    expect(isDcardStickerUrl('https://megapx-assets.dcard.tw/%73tickers/pack1/01.png')).toBe(true);
    expect(isDcardStickerUrl('https://megapx-assets.dcard.tw/stickers%2Fpack1/01.png')).toBe(true);
    expect(isDcardStickerUrl('https://megapx-assets.dcard.tw/images/f59a4724-e40d-4ee9-b4fd-87062dbfa076/full.jpeg')).toBe(false);
    expect(isDcardStickerUrl('https://evil-sticker-assets.dcard.tw.example/a.png')).toBe(false);
    expect(isDcardStickerUrl('javascript:alert(1)')).toBe(false);

    // Unified UUID dedupe key collapses sticker-assets & megapx-assets duplicates into 1 image so a sticker never renders a second full-width image.
    const uuid = 'a1b2c3d4-e5f6-7890-abcd-ef1234567890';
    const stickerOrig = `https://sticker-assets.dcard.tw/images/${uuid}/orig.png`;
    const stickerFull = `https://sticker-assets.dcard.tw/images/${uuid}/full.png`;
    const megapxDup = `https://megapx-assets.dcard.tw/images/${uuid}/full.jpeg`;
    expect(feedImageDedupeKey(stickerOrig)).toBe(`dcard-megapx:${uuid}`);
    expect(feedImageDedupeKey(stickerFull)).toBe(`dcard-megapx:${uuid}`);
    expect(feedImageDedupeKey(megapxDup)).toBe(`dcard-megapx:${uuid}`);

    const urls = collectFeedEntryPhotoUrls({
      content: {
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: stickerOrig }] }],
      },
      feed: {
        platform: 'dcard',
        images: [megapxDup, stickerFull],
      },
    });
    expect(urls).toEqual([stickerOrig]);

    // When inline text has a megapx URL but feedImageSet contains the sticker-assets variant for the same UUID, prefer sticker-assets.
    expect(resolveInlineImageUrl(megapxDup, new Set([stickerOrig, megapxDup]))).toBe(stickerOrig);
    expect(resolveInlineImageUrl(`https://sticker-assets.dcard.tw/images/${uuid}`)).toBe(stickerOrig);
  });

  it('supports sub-24h feed time ranges (1h, 3h, 6h, 12h) alongside 24h, 3d, 7d, and all', () => {
    expect(FEED_TIME_OPTIONS.map((o) => o.key)).toEqual(['all', '1h', '3h', '6h', '12h', '24h', '3d', '7d']);
    expect(parseFeedTimeRange('1h')).toBe('1h');
    expect(parseFeedTimeRange('3h')).toBe('3h');
    expect(parseFeedTimeRange('6h')).toBe('6h');
    expect(parseFeedTimeRange('12h')).toBe('12h');
    expect(parseFeedTimeRange('24h')).toBe('24h');
    expect(parseFeedTimeRange('3d')).toBe('3d');
    expect(parseFeedTimeRange('7d')).toBe('7d');
    expect(parseFeedTimeRange('99h')).toBe('all');
    expect(parseFeedTimeRange(null)).toBe('all');

    expect(feedTimeRangeMs('all')).toBe(0);
    expect(feedTimeRangeMs('1h')).toBe(3_600_000);
    expect(feedTimeRangeMs('3h')).toBe(3 * 3_600_000);
    expect(feedTimeRangeMs('6h')).toBe(6 * 3_600_000);
    expect(feedTimeRangeMs('12h')).toBe(12 * 3_600_000);
    expect(feedTimeRangeMs('24h')).toBe(86_400_000);
    expect(feedTimeRangeMs('3d')).toBe(3 * 86_400_000);
    expect(feedTimeRangeMs('7d')).toBe(7 * 86_400_000);
  });
});
