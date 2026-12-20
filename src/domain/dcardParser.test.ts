import { describe, expect, it } from 'vitest';
import { feedMuteReason } from './chatSettings';
import {
  canonicalDcardExternalId,
  DCARD_FORUM_PRESETS,
  dcardForumDisplayName,
  dcardForumUrl,
  dcardLikeTone,
  formatDcardLikeLabel,
  isDirectDcardHost,
  MAX_DCARD_COMMENTS,
  normalizeDcardForumAlias,
  parseDcardPostUrl,
  parseDcardRssHubForum,
  sanitizeDcardComments,
} from './dcardParser';
import { computeRawEngagement, feedSourceKey, formatFeedSourceKeyLabel, scoreVelocityBoost } from './feedAdaptive';
import { feedAuthorKey } from './feedDigest';
import { formatFeedHeader, isGenericAnonymousAuthor, parseFeedTitle, resolveInlineImageUrl } from './feedDisplay';
import { detectFeedPlatform, parseFeedDocument } from './feedParser';
import { buildFeedSpacePayload, suggestFeedSpaceName } from './feedSourcesCatalog';
import type { NoteCard } from './types';

describe('dcardParser & first-class Dcard feed integration', () => {
  it('parses canonical Dcard post URLs and rejects non-Dcard, javascript:, or spoofed hosts', () => {
    expect(parseDcardPostUrl('https://www.dcard.tw/f/tech_job/p/256789012?cid=abc')).toEqual({
      forum: 'tech_job',
      postId: '256789012',
      canonicalUrl: 'https://www.dcard.tw/f/tech_job/p/256789012',
    });
    expect(parseDcardPostUrl('https://m.dcard.tw/p/256789012')).toEqual({
      postId: '256789012',
      canonicalUrl: 'https://www.dcard.tw/p/256789012',
    });
    expect(parseDcardPostUrl('https://evil-dcard.tw/f/tech_job/p/256789012')).toBeNull();
    expect(parseDcardPostUrl('https://user:pass@www.dcard.tw/f/tech_job/p/256789012')).toBeNull();
    expect(parseDcardPostUrl('javascript:alert(1)')).toBeNull();
    expect(parseDcardPostUrl('data:text/html,hi')).toBeNull();
    expect(parseDcardPostUrl('https://www.dcard.tw/f/tech_job')).toBeNull();
  });

  it('normalizes forum aliases from bare aliases, Chinese labels, paths, and URLs while rejecting garbage paths', () => {
    expect(normalizeDcardForumAlias('tech_job')).toBe('tech_job');
    expect(normalizeDcardForumAlias('科技業')).toBe('tech_job');
    expect(normalizeDcardForumAlias('/f/Stock/')).toBe('stock');
    expect(normalizeDcardForumAlias('https://www.dcard.tw/f/softwareengineer/p/256789012')).toBe('softwareengineer');
    expect(normalizeDcardForumAlias('https://www.dcard.tw/f')).toBe('trending');
    expect(normalizeDcardForumAlias('https://example.com/f/tech_job')).toBeNull();
    expect(normalizeDcardForumAlias('foo/bar')).toBeNull();
    expect(dcardForumDisplayName('tech_job')).toBe('科技業');
    expect(dcardForumDisplayName('custom_board', '自訂看板')).toBe('自訂看板');
    expect(dcardForumUrl('tech_job')).toBe('https://www.dcard.tw/f/tech_job');
    expect(dcardForumUrl('trending')).toBe('https://www.dcard.tw/f');
    expect(DCARD_FORUM_PRESETS.length).toBeGreaterThanOrEqual(12);
  });

  it('builds canonical post-ID externalIds, compact heart labels, and bounded sanitized B1/B2 comment snapshots', () => {
    expect(canonicalDcardExternalId('256789012', 'tech_job')).toBe('dcard:256789012');
    expect(canonicalDcardExternalId('256789012')).toBe('dcard:256789012');
    expect(canonicalDcardExternalId('bad')).toBe('');

    expect(formatDcardLikeLabel(0)).toBe('');
    expect(formatDcardLikeLabel(42)).toBe('42');
    expect(formatDcardLikeLabel(1250)).toBe('1.3k');
    expect(formatDcardLikeLabel(12_000)).toBe('1.2萬');

    const raw = [
      { floor: 1, author: '國立臺灣大學', content: '感謝分享！', likeCount: 38 },
      { floor: 1, author: 'dup', content: 'duplicate floor ignored' },
      { floor: 2, author: '  ', content: '原PO回覆補充', isHost: true, likeCount: 12 },
      { floor: 3, author: 'empty', content: '   ' },
    ];
    expect(sanitizeDcardComments(raw)).toEqual([
      { floor: 1, author: '國立臺灣大學', content: '感謝分享！', likeCount: 38 },
      { floor: 2, author: '匿名', content: '原PO回覆補充', likeCount: 12, isHost: true },
    ]);

    // Bounded raw scan & MAX_DCARD_COMMENTS (50) cap
    const huge = Array.from({ length: 300 }, (_, i) => ({ floor: i + 1, author: '匿名', content: `reply ${i + 1}` }));
    expect(sanitizeDcardComments(huge)).toHaveLength(MAX_DCARD_COMMENTS);
    expect(dcardLikeTone(0)).toBe('neutral');
    expect(dcardLikeTone(25)).toBe('warm');
    expect(dcardLikeTone(120)).toBe('hot');
    expect(dcardLikeTone(600)).toBe('boom');
    expect(parseDcardRssHubForum('https://rsshub.example/dcard/forum/tech_job/popular')).toBe('tech_job');
    expect(parseDcardRssHubForum(null, 'Dcard 股票')).toBe('stock');
    expect(parseDcardRssHubForum('https://rsshub.example/dcard/section/popular', 'Dcard RSSHub')).toBeNull();
    expect(parseDcardRssHubForum('https://rsshub.example/dcard/popular', 'Dcard')).toBeNull();
    expect(isDirectDcardHost('https://www.dcard.tw/f/tech_job')).toBe(true);
    expect(isDirectDcardHost('https://www.dcard.tw./f/tech_job')).toBe(true);
    expect(isDirectDcardHost('https://rsshub.example/dcard/forum/tech_job')).toBe(false);

    // URL-safe truncation never slices inside a trailing URL
    const longWithUrl = `${'a'.repeat(400)} https://megapx-assets.dcard.tw/images/very-long-cover-image.jpg`;
    const [sanitizedLong] = sanitizeDcardComments([{ floor: 1, author: '匿名', content: longWithUrl }]);
    expect(sanitizedLong.content).not.toContain('https://');
    expect(sanitizedLong.content.length).toBe(400);
  });

  it('formats Threads-style Dcard headers, parses #category tags, guards 匿名 authors, and scores adaptive velocity', () => {
    const feed = {
      platform: 'dcard' as const,
      dcardForum: 'tech_job',
      dcardForumName: '科技業',
      author: '國立臺灣大學',
      url: 'https://www.dcard.tw/f/tech_job/p/256789012',
      dcardLikeCount: 120,
      dcardCommentCount: 40,
    };
    expect(formatFeedHeader(feed, { title: '#請益 2026 外商面試' })).toEqual({
      primary: '國立臺灣大學',
      primaryTitle: undefined,
      destination: 'Dcard 科技業',
      category: '請益',
      sourceLabel: 'Dcard 科技業',
    });
    expect(parseFeedTitle(feed, '#請益 2026 外商面試')).toEqual({ category: '請益', displayTitle: '2026 外商面試' });
    expect(parseFeedTitle(feed, '＃分享 系統設計筆記')).toEqual({ category: '分享', displayTitle: '系統設計筆記' });
    expect(parseFeedTitle(feed, '[分享]系統設計筆記')).toEqual({ category: '分享', displayTitle: '系統設計筆記' });
    expect(parseFeedTitle(feed, '#2026 單純數字不拆')).toEqual({ category: null, displayTitle: '#2026 單純數字不拆' });
    expect(parseFeedTitle(feed, '#1,000 買到假貨')).toEqual({ category: null, displayTitle: '#1,000 買到假貨' });
    expect(parseFeedTitle(feed, '#??? 這是什麼')).toEqual({ category: null, displayTitle: '#??? 這是什麼' });
    expect(formatFeedHeader(feed, { currentSpaceName: 'Dcard' }).destination).toBe('科技業');
    expect(formatFeedHeader(feed, { currentSpaceName: 'Dcard 低卡' }).destination).toBe('科技業');
    expect(formatFeedHeader(feed, { currentSpaceName: 'Dcard & PTT' }).destination).toBe('Dcard 科技業');
    expect(formatFeedHeader(feed, { currentSpaceName: 'Dcard 科技業' }).destination).toBeNull();
    expect(
      feedMuteReason({ author: '匿名', source: 'Dcard' }, 'hello', { enabled: true, mutedAuthors: ['匿名'] }),
    ).toBeNull();
    expect(
      feedMuteReason({ author: '國立臺灣大學', source: 'Dcard' }, 'hello', { enabled: true, mutedAuthors: ['國立臺灣大學'] }),
    ).toBe('@國立臺灣大學');
    expect(
      formatFeedHeader({ platform: 'dcard', dcardForum: 'stock', url: 'https://www.dcard.tw/f/stock/p/256789012' }, { currentSpaceName: 'Dcard' }),
    ).toMatchObject({ primary: '股票', destination: null, primaryIsSource: true });
    expect(
      formatFeedHeader({ platform: 'dcard', source: 'Dcard Browser Bridge', author: '匿名' }).destination,
    ).toBe('Dcard');
    expect(isGenericAnonymousAuthor('匿名')).toBe(true);
    expect(isGenericAnonymousAuthor('Anonymous')).toBe(true);
    expect(isGenericAnonymousAuthor('國立臺灣大學')).toBe(false);
    expect(feedAuthorKey('匿名')).toBe('');
    expect(feedAuthorKey('國立臺灣大學')).toBe('國立臺灣大學');
    expect(resolveInlineImageUrl('https://megapx.dcard.tw/v1/images/abc123/640')).toBe('https://megapx.dcard.tw/v1/images/abc123/640');
    expect(resolveInlineImageUrl('https://imgur.dcard.tw/xyz987.jpg')).toBe('https://imgur.dcard.tw/xyz987.jpg');
    expect(feedSourceKey(feed)).toBe('dcard:tech_job');
    expect(formatFeedSourceKeyLabel('dcard:tech_job')).toBe('Dcard 科技業');
    expect(computeRawEngagement(feed)).toBeCloseTo(120 * 0.6 + 40 * 0.9, 5);

    const now = 1_766_100_000_000;
    const hotCard: NoteCard = {
      id: 'c1',
      vaultId: 'v1',
      type: 'note',
      title: 'Hot Dcard post',
      content: { type: 'doc', content: [] },
      tags: [],
      createdAt: now - 20 * 60_000,
      updatedAt: now,
      deleted: false,
      seq: 1,
      feed,
    };
    const velocity = scoreVelocityBoost(hotCard, undefined, now);
    expect(velocity.delta).toBeGreaterThanOrEqual(7);
    expect(velocity.reason).toBe('Fast rising in 科技業');
  });

  it('auto-detects and enriches RSSHub Dcard JSON, RSS 2.0, and Atom 1.0 feeds with canonical post-ID externalId', () => {
    expect(detectFeedPlatform('https://rsshub.example/dcard/forum/tech_job/popular?format=json')).toBe('dcard');
    const jsonFeed = JSON.stringify({
      version: 'https://jsonfeed.org/version/1.1',
      title: 'Dcard 科技業',
      items: [
        {
          id: 'https://www.dcard.tw/f/tech_job/p/256789012',
          url: 'https://www.dcard.tw/f/tech_job/p/256789012?utm=1',
          title: '2026 外商軟體面試分享',
          content_text: '整理幾家面試心得。',
          authors: [{ name: '國立清華大學' }],
        },
      ],
    });
    const parsedJson = parseFeedDocument(jsonFeed, 'https://rsshub.example/dcard/forum/tech_job/popular?format=json');
    expect(parsedJson?.items).toHaveLength(1);
    expect(parsedJson?.items[0]).toMatchObject({
      externalId: 'dcard:256789012',
      url: 'https://www.dcard.tw/f/tech_job/p/256789012',
      dcardForum: 'tech_job',
      dcardForumName: '科技業',
    });

    const rssXml = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0"><channel><title>Dcard 股票</title>
        <item>
          <title>台積電法說會</title>
          <link>https://www.dcard.tw/f/stock/p/256789999?cid=abc</link>
          <guid>https://www.dcard.tw/f/stock/p/256789999</guid>
          <description>長期持有心得</description>
        </item>
      </channel></rss>`;
    const parsedRss = parseFeedDocument(rssXml, 'https://rsshub.example/dcard/forum/stock/popular');
    expect(parsedRss?.items[0]).toMatchObject({
      externalId: 'dcard:256789999',
      url: 'https://www.dcard.tw/f/stock/p/256789999',
      dcardForum: 'stock',
      dcardForumName: '股票',
    });

    const atomXml = `<?xml version="1.0" encoding="UTF-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom"><title>Dcard 軟體工程師</title>
        <entry>
          <id>https://www.dcard.tw/f/softwareengineer/p/256789888</id>
          <title>系統設計整理</title>
          <link href="https://www.dcard.tw/f/softwareengineer/p/256789888"/>
          <summary>Rate limiter 筆記</summary>
        </entry>
      </feed>`;
    const parsedAtom = parseFeedDocument(atomXml, 'https://rsshub.example/dcard/forum/softwareengineer/popular');
    expect(parsedAtom?.items[0]).toMatchObject({
      externalId: 'dcard:256789888',
      dcardForum: 'softwareengineer',
      dcardForumName: '軟體工程師',
    });
  });

  it('builds New Space Wizard payloads for Dcard browser extension bridge, rejects invalid custom forums, and allows RSSHub URL', () => {
    expect(suggestFeedSpaceName('dcard', { dcardForums: ['tech_job'] })).toBe('Dcard 科技業');
    expect(suggestFeedSpaceName('dcard', { dcardForums: ['tech_job', 'stock'] })).toBe('Dcard');

    const bridge = buildFeedSpacePayload({ presetId: 'dcard', dcardForums: ['tech_job'] });
    expect(bridge.ok).toBe(true);
    if (bridge.ok) {
      expect(bridge.spaceName).toBe('Dcard 科技業');
      expect(bridge.feed).toEqual({ kind: 'push', platform: 'dcard', title: 'Dcard 科技業' });
    }

    const badCustom = buildFeedSpacePayload({ presetId: 'dcard', dcardForum: 'foo/bar' });
    expect(badCustom.ok).toBe(false);

    const directBlocked = buildFeedSpacePayload({
      presetId: 'dcard',
      url: 'https://www.dcard.tw/f/tech_job',
    });
    expect(directBlocked.ok).toBe(false);

    const rsshub = buildFeedSpacePayload({
      presetId: 'dcard',
      dcardForums: ['stock'],
      url: 'https://rsshub.example/dcard/forum/stock/popular?format=json',
    });
    expect(rsshub.ok).toBe(true);
    if (rsshub.ok) {
      expect(rsshub.feed).toMatchObject({
        kind: 'rss',
        platform: 'dcard',
        url: 'https://rsshub.example/dcard/forum/stock/popular?format=json',
      });
    }
  });
});
