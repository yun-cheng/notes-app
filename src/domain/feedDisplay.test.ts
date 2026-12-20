import { describe, expect, it } from 'vitest';
import { feedMuteReason } from './chatSettings';
import {
  collectFeedEntryPhotoUrls,
  effectiveFeedCommentCount,
  feedAvatarInitial,
  feedPreviewExcerpt,
  formatFeedAuthor,
  formatFeedHeader,
  formatFeedSourceLabel,
  formatPttCommentTime,
  formatRelativeFeedTime,
  isFeedSourceRedundant,
  parseFeedTitle,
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
});
