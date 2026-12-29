import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import { feedMuteReason, parseVaultChatSettings } from './chatSettings';
import {
  canonicalDcardExternalId,
  DCARD_FORUM_PRESETS,
  dcardForumDisplayName,
  dcardForumUrl,
  dcardLikeTone,
  formatDcardCountLabel,
  formatDcardImpressionsDisplay,
  formatDcardLikeLabel,
  isDirectDcardHost,
  MAX_DCARD_COMMENTS,
  normalizeDcardBoardList,
  normalizeDcardForumAlias,
  parseDcardImpressions,
  parseDcardPostUrl,
  parseDcardRssHubForum,
  sanitizeDcardAvatarUrl,
  sanitizeDcardComments,
  truncatePreservingUrls,
} from './dcardParser';
import { computeRawEngagement, feedSourceKey, formatFeedSourceKeyLabel, scoreVelocityBoost } from './feedAdaptive';
import { feedAuthorKey } from './feedDigest';
import {
  dcardMegapxFallbackUrls,
  feedImageDedupeKey,
  formatFeedHeader,
  isGenericAnonymousAuthor,
  normalizeDcardMegapxImageUrl,
  parseFeedTitle,
  parseYouTubeEmbed,
  resolveInlineImageUrl,
} from './feedDisplay';
import { isShortMediaHostedUrl } from './shortMediaLink';
import { detectFeedPlatform, parseFeedDocument } from './feedParser';
import { buildFeedSpacePayload, suggestFeedSpaceName } from './feedSourcesCatalog';
import { isDcardExtensionLinkedToVault, type DcardExtensionStatus } from '../ui/dcardExtensionBridge';
import type { CardFeedSource, NoteCard } from './types';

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
    expect(parseDcardPostUrl('https://www.dcard.tw:8443/f/tech_job/p/256789012')).toBeNull();
    expect(normalizeDcardForumAlias('https://www.dcard.tw:8443/f/tech_job')).toBeNull();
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
      { floor: 2, author: '匿名', content: '原PO回覆補充', likeCount: 12, isHost: true, authorKey: 'op' },
    ]);

    // Bounded raw scan & MAX_DCARD_COMMENTS (50) cap
    const huge = Array.from({ length: 300 }, (_, i) => ({ floor: i + 1, author: '匿名', content: `reply ${i + 1}` }));
    expect(sanitizeDcardComments(huge)).toHaveLength(MAX_DCARD_COMMENTS);
    // Dcard gives comments by likes: the best liked aren't lost to earlier ones.
    const liked = { floor: 330, author: 'A', content: 'Liked', likeCount: 9 };
    expect(sanitizeDcardComments([liked, ...huge]).at(-1)).toMatchObject({ floor: 330 });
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

    // URL-safe truncation never slices inside a trailing URL (including CJK-adjacent URLs) or splits UTF-16 surrogates.
    const longWithUrl = `${'a'.repeat(400)} https://megapx-assets.dcard.tw/images/very-long-cover-image.jpg`;
    const [sanitizedLong] = sanitizeDcardComments([{ floor: 1, author: '匿名', content: longWithUrl }]);
    expect(sanitizedLong.content).not.toContain('https://');
    expect(sanitizedLong.content.length).toBe(400);

    const cjkAdjacent = '看這個https://megapx-assets.dcard.tw/images/very-long-cover-image.jpg';
    expect(truncatePreservingUrls(cjkAdjacent, 20)).toBe('看這個');

    // Emoji '😀' is a UTF-16 surrogate pair (length 2); cutting at index 10 must back up to 9 instead of emitting a lone high surrogate.
    const withEmoji = `${'a'.repeat(9)}😀🎉`;
    const cutEmoji = truncatePreservingUrls(withEmoji, 10);
    expect(cutEmoji).toBe('a'.repeat(9));
    const lastCode = cutEmoji.charCodeAt(cutEmoji.length - 1);
    expect(lastCode < 0xd800 || lastCode > 0xdbff).toBe(true);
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
      category: null,
      sourceLabel: 'Dcard 科技業',
    });
    // Dcard titles keep [xxx] and #xxx prefixes verbatim (unlike PTT's mandatory [分類] subgroups).
    expect(parseFeedTitle(feed, '#請益 2026 外商面試')).toEqual({ category: null, displayTitle: '#請益 2026 外商面試' });
    expect(parseFeedTitle(feed, '＃分享 系統設計筆記')).toEqual({ category: null, displayTitle: '＃分享 系統設計筆記' });
    expect(parseFeedTitle(feed, '[分享]系統設計筆記')).toEqual({ category: null, displayTitle: '[分享]系統設計筆記' });
    expect(parseFeedTitle(feed, '[2026最新] 外商面試心得')).toEqual({ category: null, displayTitle: '[2026最新] 外商面試心得' });
    // Corrupted `[object Object]` and impression-count marks (`10萬+次曝光`) are treated as anonymous noise.
    expect(isGenericAnonymousAuthor('[object Object]')).toBe(true);
    expect(isGenericAnonymousAuthor('10萬+次曝光')).toBe(true);
    expect(isGenericAnonymousAuthor('5.2萬次瀏覽')).toBe(true);
    expect(formatFeedHeader({ ...feed, author: '[object Object]' }).primary).toBe('匿名');
    expect(formatFeedHeader({ ...feed, author: '10萬+次曝光' }).primary).toBe('匿名');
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

  it('normalizes Dcard boards in SpaceFeedSettings and scores saved (collectionCount) in engagement velocity', () => {
    expect(formatDcardCountLabel(0)).toBe('');
    expect(formatDcardCountLabel(85)).toBe('85');
    expect(formatDcardCountLabel(1_500)).toBe('1.5k');
    expect(normalizeDcardBoardList(['tech_job', '股票', 'TECH_JOB', 'invalid/x', 'https://www.dcard.tw/f/house'])).toEqual([
      'tech_job',
      'stock',
      'house',
    ]);
    const parsedChat = parseVaultChatSettings({
      feed: { enabled: true, dcardBoards: ['tech_job', '股票', 'tech_job'] },
    });
    expect(parsedChat?.feed?.dcardBoards).toEqual(['tech_job', 'stock']);

    const withSaves: CardFeedSource = {
      platform: 'dcard',
      dcardForum: 'tech_job',
      dcardLikeCount: 100,
      dcardCommentCount: 20,
      dcardCollectionCount: 50,
    };
    expect(computeRawEngagement(withSaves)).toBeCloseTo(100 * 0.6 + 20 * 0.9 + 50 * 1.1, 5);
  });

  it('formats all Dcard API v2 author identity types (nickname, job title, school+dept, anonymous) and extracts saved counts & comments', () => {
    const src = readFileSync(resolve(process.cwd(), 'extension/extractors.js'), 'utf8');
    const sandbox: Record<string, unknown> = { URL, Date, Math, Number, String, Array, Set, Map, RegExp, Object, module: { exports: {} } };
    sandbox.globalThis = sandbox;
    sandbox.self = sandbox;
    vm.runInNewContext(src, sandbox);
    const ext = sandbox.NotesFeedExtractors as {
      formatDcardApiAuthor: (obj: Record<string, unknown>) => string;
      extractDcardApiPost: (
        post: Record<string, unknown>,
        comments?: Record<string, unknown>[] | null,
        fallbackForum?: string,
      ) => Record<string, unknown> | null;
    };

    expect(ext.formatDcardApiAuthor({ withNickname: true, school: '工程師小明', department: 'ming_dev' })).toBe('工程師小明');
    expect(ext.formatDcardApiAuthor({ withNickname: true, personaNickname: '科技宅日記', department: 'tech_diary' })).toBe('科技宅日記');
    expect(ext.formatDcardApiAuthor({ withNickname: true, school: '', department: 'anon_nick' })).toBe('@anon_nick');
    expect(ext.formatDcardApiAuthor({ company: '台積電', jobTitle: '研發工程師' })).toBe('台積電 · 研發工程師');
    expect(ext.formatDcardApiAuthor({ jobTitle: '資深前端工程師' })).toBe('資深前端工程師');
    expect(
      ext.formatDcardApiAuthor({
        anonymousSchool: false,
        anonymousDepartment: false,
        school: '國立臺灣大學',
        department: '資訊工程學系',
      }),
    ).toBe('國立臺灣大學 資訊工程學系');
    expect(
      ext.formatDcardApiAuthor({
        anonymousSchool: false,
        anonymousDepartment: true,
        school: '國立清華大學',
        department: '電機工程學系',
      }),
    ).toBe('國立清華大學');
    expect(
      ext.formatDcardApiAuthor({
        anonymousSchool: false,
        anonymousDepartment: false,
        school: '國立臺灣大學',
        department: 'CSIE',
      }),
    ).toBe('國立臺灣大學 CSIE');
    expect(ext.formatDcardApiAuthor({ anonymousSchool: true, anonymousDepartment: true, gender: 'M' })).toBe('匿名');

    // Extension vault-binding guard prevents cross-space/cross-account contamination.
    const boundExt: DcardExtensionStatus = {
      installed: true,
      version: '0.3.0',
      hasDcardToken: true,
      dcardVaultId: 'vault-a',
      dcardSpaceName: 'Dcard',
      dcardBoards: ['tech_job'],
      postsPerBoard: 20,
      autoSyncMinutes: 0,
      lastSyncedAt: null,
    };
    expect(isDcardExtensionLinkedToVault(boundExt, 'vault-a')).toBe(true);
    expect(isDcardExtensionLinkedToVault(boundExt, 'vault-b')).toBe(false);
    expect(isDcardExtensionLinkedToVault({ ...boundExt, dcardVaultId: null }, 'vault-b')).toBe(true);
    expect(isDcardExtensionLinkedToVault({ ...boundExt, hasDcardToken: false }, 'vault-a')).toBe(false);

    const extracted = ext.extractDcardApiPost(
      {
        id: 256999001,
        title: '#請益 2026 外商面試準備',
        content: '完整分享刷題與系統設計筆記。\nhttps://megapx-assets.dcard.tw/images/chart.jpg',
        forumAlias: 'tech_job',
        forumName: '科技業',
        anonymousSchool: false,
        anonymousDepartment: false,
        school: '國立臺灣大學',
        department: '資訊工程學系',
        likeCount: 328,
        commentCount: 42,
        collectionCount: 95,
        createdAt: '2026-12-20T03:00:00.000Z',
        mediaMeta: [
          { type: 'image/jpeg', url: 'https://megapx-assets.dcard.tw/images/chart.jpg' },
          { type: 'image/thumbnail', url: 'https://megapx-assets.dcard.tw/images/chart-thumb.jpg' },
        ],
      },
      [
        {
          floor: 1,
          content: '感謝整理，超詳細！',
          withNickname: true,
          school: '後端小王子',
          department: 'backend_king',
          likeCount: 15,
          createdAt: '2026-12-20T03:15:00.000Z',
        },
        {
          floor: 2,
          content: '已被刪除的留言',
          hidden: true,
        },
        {
          floor: 3,
          content: '補充：二面會考分散式鎖。',
          host: true,
          jobTitle: '軟體工程師',
          likeCount: 24,
          createdAt: '2026-12-20T03:30:00.000Z',
        },
      ],
    );

    expect(extracted).toMatchObject({
      externalId: 'dcard:256999001',
      platform: 'dcard',
      author: '國立臺灣大學 資訊工程學系',
      title: '#請益 2026 外商面試準備',
      dcardForum: 'tech_job',
      dcardForumName: '科技業',
      dcardLikeCount: 328,
      dcardCommentCount: 42,
      dcardCollectionCount: 95,
      images: ['https://megapx-assets.dcard.tw/images/chart.jpg'],
    });
    expect(extracted?.dcardComments).toEqual([
      {
        floor: 1,
        author: '後端小王子',
        authorKey: 'persona:backend_king',
        content: '感謝整理，超詳細！',
        likeCount: 15,
        createdAt: Date.parse('2026-12-20T03:15:00.000Z'),
      },
      {
        floor: 3,
        author: '軟體工程師',
        authorKey: 'op',
        content: '補充：二面會考分散式鎖。',
        likeCount: 24,
        isHost: true,
        createdAt: Date.parse('2026-12-20T03:30:00.000Z'),
      },
    ]);
  });

  it('extracts real authors and counts from single-wrapper styled-components DOM and __NEXT_DATA__ JSON', () => {
    const src = readFileSync(resolve(process.cwd(), 'extension/extractors.js'), 'utf8');
    const sandbox: Record<string, unknown> = { URL, Date, Math, Number, String, Array, Set, Map, RegExp, Object, module: { exports: {} } };
    sandbox.globalThis = sandbox;
    sandbox.self = sandbox;
    vm.runInNewContext(src, sandbox);
    const ext = sandbox.NotesFeedExtractors as {
      formatDcardApiAuthor: (obj: Record<string, unknown>) => string;
      extractDcardNextDataPosts: (doc: unknown, fallbackForum: string) => Array<Record<string, unknown>>;
      extractDcardPosts: (doc: unknown, pageUrl: string) => Array<Record<string, unknown>>;
    };

    // Expanded author fields: string persona, nickname, displayName, author; generic anonymous tokens stay `匿名`
    expect(ext.formatDcardApiAuthor({ persona: '軟體工程師' })).toBe('軟體工程師');
    expect(ext.formatDcardApiAuthor({ nickname: '股市老司機' })).toBe('股市老司機');
    expect(ext.formatDcardApiAuthor({ displayName: '國立陽明交通大學' })).toBe('國立陽明交通大學');
    expect(ext.formatDcardApiAuthor({ author: '前端小菜雞' })).toBe('前端小菜雞');
    expect(ext.formatDcardApiAuthor({ anonymousSchool: true, anonymousDepartment: true, persona: 'anonymous' })).toBe('匿名');
    expect(ext.formatDcardApiAuthor({ anonymousSchool: true, anonymousDepartment: true, author: '匿名使用者' })).toBe('匿名');

    // Layer 2: __NEXT_DATA__ hydration JSON extraction
    const nextPayload = {
      props: {
        pageProps: {
          initialState: {
            posts: {
              '257001234': {
                id: 257001234,
                title: '台積電面試分享',
                excerpt: '分享一面到二面的過程…',
                forumAlias: 'tech_job',
                forumName: '科技業',
                school: '國立清華大學',
                department: '電機工程學系',
                anonymousSchool: false,
                anonymousDepartment: false,
                likeCount: 145,
                commentCount: 29,
                collectionCount: 64,
                createdAt: '2026-12-20T05:00:00.000Z',
              },
            },
          },
        },
      },
    };
    const nextDoc = {
      getElementById: (id: string) =>
        id === '__NEXT_DATA__' ? { textContent: JSON.stringify(nextPayload) } : null,
      querySelectorAll: () => [],
    };
    const fromNext = ext.extractDcardNextDataPosts(nextDoc, 'tech_job');
    expect(fromNext).toHaveLength(1);
    expect(fromNext[0]).toMatchObject({
      externalId: 'dcard:257001234',
      author: '國立清華大學 電機工程學系',
      title: '台積電面試分享',
      dcardLikeCount: 145,
      dcardCommentCount: 29,
      dcardCollectionCount: 64,
    });

    // Layer 3 DOM: single-wrapper <div> inside <article> (real Dcard styled-components card!)
    type FakeEl = {
      tagName: string;
      textContent: string;
      children: FakeEl[];
      parentElement: FakeEl | null;
      firstElementChild: FakeEl | null;
      previousElementSibling: FakeEl | null;
      nextElementSibling: FakeEl | null;
      getAttribute: (name: string) => string | null;
      hasAttribute: (name: string) => boolean;
      closest: (sel: string) => FakeEl | null;
      querySelector: (sel: string) => FakeEl | null;
      querySelectorAll: (sel: string) => FakeEl[];
    };
    const makeEl = (tag: string, attrs: Record<string, string> = {}, text = '', children: FakeEl[] = []): FakeEl => {
      const el: FakeEl = {
        tagName: tag.toUpperCase(),
        textContent: text,
        children,
        parentElement: null,
        firstElementChild: children[0] ?? null,
        previousElementSibling: null,
        nextElementSibling: null,
        getAttribute: (name) => attrs[name] ?? null,
        hasAttribute: (name) => name in attrs,
        closest(sel: string) {
          const tags = sel.split(',').map((s) => s.trim().toUpperCase());
          let cur: FakeEl | null = this;
          while (cur) {
            if (tags.includes(cur.tagName)) return cur;
            cur = cur.parentElement;
          }
          return null;
        },
        querySelector(sel: string) {
          return this.querySelectorAll(sel)[0] ?? null;
        },
        querySelectorAll(sel: string) {
          const out: FakeEl[] = [];
          const parts = sel.split(',').map((s) => s.trim()).filter(Boolean);
          const matchesPart = (node: FakeEl, part: string): boolean => {
            if (part === 'a[href*="/p/"]') {
              return node.tagName === 'A' && (node.getAttribute('href') || '').includes('/p/');
            }
            if (part === '[aria-label]') {
              return node.getAttribute('aria-label') !== null;
            }
            if (part.startsWith('[data-')) return false;
            const cleanTag = part.replace(/\[.*\]/, '').trim().toUpperCase();
            return cleanTag ? node.tagName === cleanTag : false;
          };
          const walk = (node: FakeEl) => {
            for (const c of node.children) {
              if (parts.some((p) => matchesPart(c, p))) out.push(c);
              walk(c);
            }
          };
          walk(this);
          return out;
        },
      };
      for (let i = 0; i < children.length; i++) {
        children[i].parentElement = el;
        children[i].previousElementSibling = i > 0 ? children[i - 1] : null;
        children[i].nextElementSibling = i + 1 < children.length ? children[i + 1] : null;
      }
      if (!text && children.length) {
        el.textContent = children.map((c) => c.textContent).join(' ');
      }
      return el;
    };

    const headerMeta = makeEl('div', {}, '', [
      makeEl('span', {}, '科技業'),
      makeEl('span', {}, '國立成功大學'),
      makeEl('span', {}, '2 小時前'),
    ]);
    const headingLink = makeEl('a', { href: '/f/tech_job/p/257009999' }, '#請益 聯發科部門選擇');
    const heading = makeEl('h2', {}, '#請益 聯發科部門選擇', [headingLink]);
    const excerpt = makeEl('p', {}, '想請問大家兩個部門的風氣與工時差別。');
    const footerBar = makeEl('div', {}, '', [
      makeEl('div', { 'aria-label': '心情 88' }, '88'),
      makeEl('div', { 'aria-label': '留言 19' }, '19'),
      makeEl('div', { 'aria-label': '收藏 33' }, '33'),
    ]);
    // Wrap everything in a single styled-components inner <div> inside <article> — previously broke author & counts!
    const singleInnerWrapper = makeEl('div', {}, '', [headerMeta, heading, excerpt, footerBar]);
    const article = makeEl('article', {}, '', [singleInnerWrapper]);

    const domDoc = {
      getElementById: () => null,
      querySelector: () => null,
      querySelectorAll: (sel: string) => (sel.includes('article') ? [article] : []),
    };
    const domItems = ext.extractDcardPosts(domDoc, 'https://www.dcard.tw/f/tech_job');
    expect(domItems).toHaveLength(1);
    expect(domItems[0]).toMatchObject({
      externalId: 'dcard:257009999',
      author: '國立成功大學',
      title: '#請益 聯發科部門選擇',
      dcardLikeCount: 88,
      dcardCommentCount: 19,
      dcardCollectionCount: 33,
    });
    expect(article.children).toHaveLength(1);
  });

  it('validates app-managed dcardPostsPerBoard, dcardAutoSyncMinutes, and dcardHotPrefetchLimit in vault chat settings', async () => {
    const { parseVaultChatSettings } = await import('./chatSettings');
    const parsed = parseVaultChatSettings({
      feed: {
        enabled: true,
        dcardBoards: ['tech_job', 'stock'],
        dcardPostsPerBoard: 30,
        dcardAutoSyncMinutes: 60,
        dcardHotPrefetchLimit: 10,
      },
    });
    expect(parsed?.feed).toMatchObject({
      enabled: true,
      dcardBoards: ['tech_job', 'stock'],
      dcardPostsPerBoard: 30,
      dcardAutoSyncMinutes: 60,
      dcardHotPrefetchLimit: 10,
    });

    // Default 0 (Off · Passive capture only) is normalized/omitted; 10 and 30 are preserved; invalid numbers are rejected.
    expect(parseVaultChatSettings({ feed: { enabled: true, dcardHotPrefetchLimit: 0 } })?.feed?.dcardHotPrefetchLimit).toBeUndefined();
    expect(parseVaultChatSettings({ feed: { enabled: true, dcardHotPrefetchLimit: 30 } })?.feed?.dcardHotPrefetchLimit).toBe(30);
    expect(parseVaultChatSettings({ feed: { enabled: true, dcardHotPrefetchLimit: 15 as unknown as 10 } })).toBeUndefined();

    // Invalid numbers reject vault settings cleanly
    const cleaned = parseVaultChatSettings({
      feed: {
        enabled: true,
        dcardPostsPerBoard: 999,
        dcardAutoSyncMinutes: 17,
      },
    });
    expect(cleaned).toBeUndefined();
  });

  it('normalizes bare Dcard megapx UUID image links with fallback cascade and suppresses myppt.cc/lurl.cc hosted thumbnails', () => {
    const bare = 'https://megapx-assets.dcard.tw/images/f59a4724-e40d-4ee9-b4fd-87062dbfa076';
    expect(normalizeDcardMegapxImageUrl(bare)).toBe(`${bare}/full.jpeg`);
    expect(
      normalizeDcardMegapxImageUrl(bare, new Set([`${bare}/orig.png`])),
    ).toBe(`${bare}/orig.png`);
    expect(dcardMegapxFallbackUrls(`${bare}/full.jpeg`)).toEqual([
      `${bare}/orig.jpeg`,
      `${bare}/1280.webp`,
      `${bare}/640.jpeg`,
    ]);
    expect(resolveInlineImageUrl(bare)).toBe(`${bare}/full.jpeg`);
    // myppt.cc / lurl.cc hosted OG/link-preview graphics are never treated as auto-inline feed images.
    expect(isShortMediaHostedUrl('https://myppt.cc/images/link-preview.png')).toBe(true);
    expect(isShortMediaHostedUrl('https://lurl.cc/static/og.jpg')).toBe(true);
    expect(isShortMediaHostedUrl('https://megapx-assets.dcard.tw/images/f59a4724-e40d-4ee9-b4fd-87062dbfa076')).toBe(false);
    expect(resolveInlineImageUrl('https://myppt.cc/images/link-preview.png')).toBeNull();
  });

  it('distinguishes passive Cloudflare scripts/widgets on normal Dcard pages from genuine challenge interstitials', () => {
    const src = readFileSync(resolve(process.cwd(), 'extension/extractors.js'), 'utf8');
    const sandbox: Record<string, unknown> = { URL, Date, Math, Number, String, Array, Set, Map, RegExp, Object, module: { exports: {} } };
    sandbox.globalThis = sandbox;
    sandbox.self = sandbox;
    vm.runInNewContext(src, sandbox);
    const ext = sandbox.NotesFeedExtractors as {
      isCloudflareChallengeDocument: (doc: unknown) => boolean;
      hasDcardPageContent: (doc: unknown) => boolean;
    };

    const makeDoc = (opts: { title?: string; selectors?: string[]; hasNextData?: boolean }) => {
      const selSet = new Set(opts.selectors ?? []);
      return {
        title: opts.title ?? '科技業板 - Dcard',
        getElementById: (id: string) => (id === '__NEXT_DATA__' && opts.hasNextData ? { id } : null),
        querySelector: (selector: string) => {
          const parts = selector.split(',').map((s) => s.trim());
          return parts.some((p) => selSet.has(p)) ? { matched: selector } : null;
        },
      };
    };

    // Normal Dcard page with passive Cloudflare JS Detection script (/cdn-cgi/challenge-platform/.../jsd/main.js)
    // and/or embedded Turnstile widget MUST NOT falsely trigger "requires browser verification".
    expect(
      ext.isCloudflareChallengeDocument(
        makeDoc({
          title: '科技業板 - Dcard',
          hasNextData: true,
          selectors: ['article', 'script[src*="/cdn-cgi/challenge-platform"]', '.cf-turnstile'],
        }),
      ),
    ).toBe(false);

    // Normal hydrating Dcard page (no articles painted yet) with passive /cdn-cgi/challenge-platform script -> still false!
    expect(
      ext.isCloudflareChallengeDocument(
        makeDoc({
          title: '科技業板 - Dcard',
          selectors: ['script[src*="/cdn-cgi/challenge-platform"]'],
        }),
      ),
    ).toBe(false);

    // Genuine Cloudflare challenge interstitials (EN, zh-TW, zh-CN, active orchestrator, #challenge-running, or standalone Turnstile with no Dcard content) -> true!
    expect(ext.isCloudflareChallengeDocument(makeDoc({ title: 'Just a moment...' }))).toBe(true);
    expect(ext.isCloudflareChallengeDocument(makeDoc({ title: '請稍候...' }))).toBe(true);
    expect(ext.isCloudflareChallengeDocument(makeDoc({ title: '请稍候...' }))).toBe(true);
    expect(ext.isCloudflareChallengeDocument(makeDoc({ title: '確認您是人類' }))).toBe(true);
    expect(ext.isCloudflareChallengeDocument(makeDoc({ title: '确认您是人类' }))).toBe(true);
    expect(ext.isCloudflareChallengeDocument(makeDoc({ title: 'Dcard', selectors: ['#challenge-running'] }))).toBe(true);
    expect(
      ext.isCloudflareChallengeDocument(
        makeDoc({ title: 'www.dcard.tw', selectors: ['script[src*="/cdn-cgi/challenge-platform"][src*="orchestrate"]'] }),
      ),
    ).toBe(true);
    expect(ext.isCloudflareChallengeDocument(makeDoc({ title: 'Dcard', selectors: ['.cf-turnstile'] }))).toBe(true);
    expect(
      ext.isCloudflareChallengeDocument(
        makeDoc({ title: 'Dcard', selectors: ['iframe[src*="challenges.cloudflare.com"]'] }),
      ),
    ).toBe(true);

    // Normal Dcard post titles discussing verification (ending with "- Dcard" / "| Dcard") MUST NOT false-positive!
    expect(ext.isCloudflareChallengeDocument(makeDoc({ title: '安全性驗證一直失敗怎麼辦 - 理財板 | Dcard' }))).toBe(false);
    expect(ext.isCloudflareChallengeDocument(makeDoc({ title: '確認您是人類卡住 - 閒聊板 - Dcard' }))).toBe(false);
  });

  it('preserves comment line breaks, OP-pinned & popular flags, Threads subcomments, gender, topics, quoted posts, image variant dedupe, YouTube embeds, and object/impression author safety', () => {
    const sanitized = sanitizeDcardComments([
      {
        floor: 1,
        author: '國立臺灣大學',
        content: '第一行重點\r\n第二行補充\n\n\n第三行整理',
        likeCount: 45,
        isPinned: true,
        isPopular: true,
        gender: 'M',
        authorKey: '國立臺灣大學',
        subCommentCount: 3,
        subComments: [
          { subFloor: 1, author: '原PO', content: '謝謝回覆！\n已更新內文', isHost: true, gender: 'F', likeCount: 5 },
          { subFloor: 2, author: '[object Object]', content: '卡一個', gender: 'M', authorKey: 'persona:card_lover' },
        ],
      },
    ]);
    expect(sanitized).toEqual([
      {
        floor: 1,
        author: '國立臺灣大學',
        content: '第一行重點\n第二行補充\n\n第三行整理',
        likeCount: 45,
        isPinned: true,
        isPopular: true,
        gender: 'M',
        subCommentCount: 3,
        subComments: [
          { subFloor: 1, author: '原PO', content: '謝謝回覆！\n已更新內文', isHost: true, gender: 'F', authorKey: 'op', likeCount: 5 },
          { subFloor: 2, author: '匿名', content: '卡一個', gender: 'M', authorKey: 'persona:card_lover' },
        ],
      },
    ]);

    expect(feedImageDedupeKey('https://megapx-assets.dcard.tw/images/5b89e47f-1234-4abc-9def-0123456789ab/orig.jpeg')).toBe(
      feedImageDedupeKey('https://megapx-assets.dcard.tw/images/5b89e47f-1234-4abc-9def-0123456789ab/640.webp'),
    );
    expect(feedImageDedupeKey('https://imgur.dcard.tw/AbCd123.jpg')).toBe(
      feedImageDedupeKey('https://i.imgur.com/AbCd123.png'),
    );
    expect(feedImageDedupeKey('https://i.imgur.com/AbCd123l.jpg')).toBe(
      feedImageDedupeKey('https://i.imgur.com/AbCd123.jpg'),
    );
    expect(feedImageDedupeKey('https://i.imgur.com/AbCd123.jpg')).not.toBe(
      feedImageDedupeKey('https://i.imgur.com/abcd123.jpg'),
    );
    expect(feedImageDedupeKey('https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg')).toBe('ytimg:dQw4w9WgXcQ');

    expect(parseYouTubeEmbed('https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=1m30s')).toMatchObject({
      videoId: 'dQw4w9WgXcQ',
      startSeconds: 90,
      embedUrl: 'https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ?autoplay=1&rel=0&start=90',
    });
    expect(parseYouTubeEmbed('https://youtu.be/dQw4w9WgXcQ?t=42')).toMatchObject({
      videoId: 'dQw4w9WgXcQ',
      startSeconds: 42,
    });
    expect(parseYouTubeEmbed('https://www.youtube.com/shorts/dQw4w9WgXcQ')).toMatchObject({
      videoId: 'dQw4w9WgXcQ',
      isShort: true,
    });
    expect(parseYouTubeEmbed('https://www.youtube.com/@channelname')).toBeNull();
    expect(parseYouTubeEmbed('https://evil.example/watch?v=dQw4w9WgXcQ')).toBeNull();

    const src = readFileSync(resolve(process.cwd(), 'extension/extractors.js'), 'utf8');
    const sandbox: Record<string, unknown> = { URL, Date, Math, Number, String, Array, Set, Map, RegExp, Object, module: { exports: {} } };
    sandbox.globalThis = sandbox;
    sandbox.self = sandbox;
    vm.runInNewContext(src, sandbox);
    const ext = sandbox.NotesFeedExtractors as {
      formatDcardApiAuthor: (obj: Record<string, unknown>) => string;
      extractDcardApiPost: (
        post: Record<string, unknown>,
        comments?: Record<string, unknown>[] | null,
        fallbackForum?: string,
      ) => Record<string, unknown> | null;
    };

    expect(ext.formatDcardApiAuthor({ author: { nickname: '拆開物件作者' } })).toBe('拆開物件作者');
    expect(ext.formatDcardApiAuthor({ school: { name: '國立成功大學' }, anonymousSchool: false })).toBe('國立成功大學');
    expect(ext.formatDcardApiAuthor({ author: '[object Object]' })).toBe('匿名');
    expect(ext.formatDcardApiAuthor({ author: '10萬+次曝光' })).toBe('匿名');
    expect(ext.formatDcardApiAuthor({ school: '國立臺灣大學 10萬+次曝光', anonymousSchool: false })).toBe('國立臺灣大學');

    const richPost = ext.extractDcardApiPost(
      {
        id: 257888001,
        title: '[心得] 2026 轉職記錄',
        content: '正文第一段\nhttps://megapx-assets.dcard.tw/images/aaaaaaaa-1111-2222-3333-bbbbbbbbbbbb/orig.jpeg',
        forumAlias: 'tech_job',
        forumName: '科技業',
        gender: 'F',
        school: '國立臺灣大學',
        anonymousSchool: false,
        topics: ['台積電', '#面試', '轉職'],
        pinnedCommentId: 'cid-99',
        quotePost: {
          id: 257777001,
          title: '前情提要：去年面試失敗檢討',
          excerpt: '去年沒拿到 offer 的反思',
          forumAlias: 'tech_job',
          forumName: '科技業',
          school: '國立臺灣大學',
          gender: 'F',
          likeCount: 88,
          commentCount: 19,
        },
        mediaMeta: [
          { type: 'image/jpeg', url: 'https://megapx-assets.dcard.tw/images/aaaaaaaa-1111-2222-3333-bbbbbbbbbbbb/640.jpeg' },
          {
            type: 'image/jpeg',
            url: 'https://megapx-assets.dcard.tw/images/aaaaaaaa-1111-2222-3333-bbbbbbbbbbbb/1280.webp',
            normalizedUrl: 'https://megapx-assets.dcard.tw/images/aaaaaaaa-1111-2222-3333-bbbbbbbbbbbb/orig.jpeg',
          },
        ],
      },
      [
        {
          id: 'cid-99',
          floor: 5,
          content: '原PO置頂補充：\n面試題庫放在這邊',
          host: true,
          gender: 'F',
          likeCount: 66,
          subCommentCount: 1,
          __subComments: [{ subFloor: 1, content: '感謝整理\n超清楚', school: '國立清華大學', gender: 'M', likeCount: 3 }],
        },
      ],
    );

    expect(richPost).toMatchObject({
      dcardAuthorGender: 'F',
      dcardTopics: ['台積電', '面試', '轉職'],
      images: ['https://megapx-assets.dcard.tw/images/aaaaaaaa-1111-2222-3333-bbbbbbbbbbbb/orig.jpeg'],
      dcardQuotedPosts: [
        {
          postId: '257777001',
          title: '前情提要：去年面試失敗檢討',
          forum: 'tech_job',
          forumName: '科技業',
          gender: 'F',
          likeCount: 88,
          commentCount: 19,
        },
      ],
    });
    expect(richPost?.dcardComments).toEqual([
      {
        floor: 5,
        commentId: 'cid-99',
        author: '匿名',
        content: '原PO置頂補充：\n面試題庫放在這邊',
        likeCount: 66,
        isHost: true,
        isPinned: true,
        gender: 'F',
        authorKey: 'op',
        subCommentCount: 1,
        subComments: [{ subFloor: 1, author: '國立清華大學', content: '感謝整理\n超清楚', likeCount: 3, gender: 'M' }],
      },
    ]);

    // Impressions (`20萬+次曝光`, `100萬+次曝光` 紫爆) & custom persona avatars
    expect(parseDcardImpressions('20萬+次曝光')).toBe(200_000);
    expect(parseDcardImpressions('120萬+次曝光')).toBe(1_200_000);
    expect(formatDcardImpressionsDisplay(200_000, '20萬+次曝光')).toEqual({
      compact: '20萬+',
      full: '20萬+次曝光',
      isViral: false,
    });
    expect(formatDcardImpressionsDisplay(1_200_000, '120萬+次曝光')).toEqual({
      compact: '120萬+',
      full: '120萬+次曝光',
      isViral: true,
    });
    // Numeric count outgrowing an older label must not render stale "20萬+" styled as purple viral!
    expect(formatDcardImpressionsDisplay(1_200_000, '20萬+次曝光')).toEqual({
      compact: '120萬',
      full: '120萬次曝光',
      isViral: true,
    });
    expect(sanitizeDcardAvatarUrl('https://megapx-assets.dcard.tw/images/avatar-1.jpg')).toBe(
      'https://megapx-assets.dcard.tw/images/avatar-1.jpg',
    );
    expect(sanitizeDcardAvatarUrl('http://insecure.example/a.jpg')).toBeUndefined();
    expect(sanitizeDcardAvatarUrl('javascript:alert(1)')).toBeUndefined();
    expect(sanitizeDcardAvatarUrl('https://localhost:8443/avatar.jpg')).toBeUndefined();
    expect(sanitizeDcardAvatarUrl('https://127.0.0.1/avatar.jpg')).toBeUndefined();
    expect(sanitizeDcardAvatarUrl('https://megapx-assets.dcard.tw/images/default.svg')).toBeUndefined();

    const viralPost = ext.extractDcardApiPost(
      {
        id: 262617117,
        title: '高曝光測試貼文',
        content: '正文內容',
        forumAlias: 'relationship',
        forumName: '感情',
        gender: 'F',
        withNickname: true,
        school: '感情小日記',
        department: 'love_diary',
        avatar: 'https://megapx-assets.dcard.tw/images/custom-persona-avatar.jpg',
        impressionCount: 200_000,
        impressionLabel: '20萬+次曝光',
      },
      [
        {
          floor: 1,
          content: '卡稱頭貼測試',
          withNickname: true,
          school: '工程師小明',
          department: 'ming_dev',
          avatar: 'https://megapx-assets.dcard.tw/images/comment-avatar.jpg',
        },
      ],
    );
    expect(viralPost).toMatchObject({
      dcardAuthorAvatar: 'https://megapx-assets.dcard.tw/images/custom-persona-avatar.jpg',
      dcardImpressions: 200_000,
      dcardImpressionLabel: '20萬+次曝光',
    });
    expect((viralPost?.dcardComments as Array<{ avatar?: string }>)[0]?.avatar).toBe(
      'https://megapx-assets.dcard.tw/images/comment-avatar.jpg',
    );
  });

  it('preserves full post content and lurl.cc / myppt.cc links across both Dcard API v2 and DOM link preview cards', () => {
    const src = readFileSync(resolve(process.cwd(), 'extension/extractors.js'), 'utf8');
    const sandbox: Record<string, unknown> = { URL, Date, Math, Number, String, Array, Set, Map, RegExp, Object, module: { exports: {} } };
    sandbox.globalThis = sandbox;
    sandbox.self = sandbox;
    vm.runInNewContext(src, sandbox);
    const ext = sandbox.NotesFeedExtractors as {
      extractDcardApiPost: (
        post: Record<string, unknown>,
        comments?: Record<string, unknown>[] | null,
        fallbackForum?: string,
      ) => Record<string, unknown> | null;
      extractDcardPosts: (doc: unknown, baseUrl?: string) => Array<Record<string, unknown>>;
    };

    // 1. Dcard API v2: excerpt strips external links and mediaMeta includes a `type: "link"` entry for lurl.cc.
    //    `text` MUST include the lurl.cc link, and `images` MUST NOT be polluted by non-image short links!
    const apiPost = ext.extractDcardApiPost({
      id: 262900111,
      title: '分享一下今天的隨拍',
      excerpt: '密碼今天日期',
      forumAlias: 'talk',
      forumName: '閒聊',
      links: ['https://lurl.cc/Demo01'],
      mediaMeta: [
        { type: 'link', url: 'https://lurl.cc/Demo01', normalizedUrl: 'https://lurl.cc/Demo01' },
        { type: 'image/jpeg', url: 'https://megapx-assets.dcard.tw/images/11111111-2222-3333-4444-555555555555/orig.jpeg' },
      ],
    });
    expect(apiPost?.text).toContain('密碼今天日期');
    expect(apiPost?.text).toContain('https://lurl.cc/Demo01');
    expect(apiPost?.images).toEqual([
      'https://megapx-assets.dcard.tw/images/11111111-2222-3333-4444-555555555555/orig.jpeg',
    ]);

    // 2. Dcard DOM article: prose text + nested external link preview card (`<a href="https://lurl.cc/..."><div>...</div></a>`)
    //    inside a single wrapper `<div>` MUST preserve surrounding prose AND extract both lurl.cc and myppt.cc URLs!
    type DomNode = {
      nodeType: number;
      nodeValue?: string;
      tagName?: string;
      textContent: string;
      childNodes: DomNode[];
      children: DomNode[];
      firstElementChild: DomNode | null;
      nextElementSibling: DomNode | null;
      parentElement: DomNode | null;
      getAttribute: (name: string) => string | null;
      hasAttribute: (name: string) => boolean;
      matches: (sel: string) => boolean;
      closest: (sel: string) => DomNode | null;
      querySelector: (sel: string) => DomNode | null;
      querySelectorAll: (sel: string) => DomNode[];
    };
    const makeText = (value: string): DomNode => ({
      nodeType: 3,
      nodeValue: value,
      textContent: value,
      childNodes: [],
      children: [],
      firstElementChild: null,
      nextElementSibling: null,
      parentElement: null,
      getAttribute: () => null,
      hasAttribute: () => false,
      matches: () => false,
      closest: () => null,
      querySelector: () => null,
      querySelectorAll: () => [],
    });
    const matchesSimple = (node: DomNode, sel: string): boolean => {
      if (node.nodeType !== 1) return false;
      return sel
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
        .some((part) => {
          if (part.startsWith('[') && part.endsWith(']')) {
            const m = part.match(/^\[([a-z0-9_-]+)(?:="([^"]*)")?\]$/i);
            if (!m) return false;
            return m[2] !== undefined ? node.getAttribute(m[1]) === m[2] : node.hasAttribute(m[1]);
          }
          if (part === 'a[href*="/p/"]') return node.tagName === 'A' && (node.getAttribute('href') || '').includes('/p/');
          if (part === 'a[href^="/topics/"]' || part === 'a[href*="/topics/"]') {
            return node.tagName === 'A' && (node.getAttribute('href') || '').includes('/topics/');
          }
          const cleanTag = part.replace(/\[.*\]/, '').trim().toUpperCase();
          return !!cleanTag && node.tagName === cleanTag;
        });
    };
    const makeNode = (tag: string, attrs: Record<string, string> = {}, childNodes: DomNode[] = []): DomNode => {
      const children = childNodes.filter((n) => n.nodeType === 1);
      const el: DomNode = {
        nodeType: 1,
        tagName: tag.toUpperCase(),
        textContent: childNodes.map((n) => n.textContent).join(''),
        childNodes,
        children,
        firstElementChild: children[0] ?? null,
        nextElementSibling: null,
        parentElement: null,
        getAttribute: (name) => attrs[name] ?? null,
        hasAttribute: (name) => name in attrs,
        matches(sel) {
          return matchesSimple(this, sel);
        },
        closest(sel) {
          let cur: DomNode | null = this;
          while (cur) {
            if (matchesSimple(cur, sel)) return cur;
            cur = cur.parentElement;
          }
          return null;
        },
        querySelector(sel) {
          return this.querySelectorAll(sel)[0] ?? null;
        },
        querySelectorAll(sel) {
          const out: DomNode[] = [];
          const walk = (n: DomNode) => {
            for (const c of n.children) {
              if (matchesSimple(c, sel)) out.push(c);
              walk(c);
            }
          };
          walk(this);
          return out;
        },
      };
      for (const c of childNodes) c.parentElement = el;
      for (let i = 0; i < children.length; i++) {
        children[i].nextElementSibling = children[i + 1] ?? null;
      }
      return el;
    };

    const linkPreviewCard = makeNode('a', { href: 'https://lurl.cc/Demo01' }, [
      makeNode('div', {}, [makeNode('div', {}, [makeText('LURL')]), makeNode('div', {}, [makeText('lurl.cc')])]),
    ]);
    const inlineMypptLink = makeNode('a', { href: 'https://myppt.cc/Demo02' }, [makeText('https://myppt.cc/Demo02')]);
    const bodyWrapper = makeNode('div', {}, [
      makeText('第一段分享內容'),
      makeNode('br'),
      linkPreviewCard,
      makeNode('span', {}, [makeText('密碼今天日期 1221，備用連結：'), inlineMypptLink]),
    ]);
    const h1 = makeNode('h1', {}, [makeText('分享一下今天的隨拍')]);
    const article = makeNode('article', {}, [h1, bodyWrapper]);
    const domDoc = {
      body: makeNode('body', {}, [article]),
      getElementById: () => null,
      querySelector: (sel: string) => (sel.includes('article') ? article : sel === 'h1' ? h1 : null),
      querySelectorAll: (sel: string) => (sel.includes('article') ? [article] : []),
    };

    const domItems = ext.extractDcardPosts(domDoc, 'https://www.dcard.tw/f/talk/p/262900111');
    expect(domItems).toHaveLength(1);
    const bodyText = String(domItems[0].text || '');
    expect(bodyText).toContain('第一段分享內容');
    expect(bodyText).toContain('https://lurl.cc/Demo01');
    expect(bodyText).toContain('密碼今天日期 1221');
    expect(bodyText).toContain('https://myppt.cc/Demo02');

    // 3. Adjacent CJK text right after bare `<a href="https://myppt.cc/...">` gets a clean space so splitLinks never fuses it!
    const adjacentEl = makeNode('div', {}, [
      makeNode('a', { href: 'https://myppt.cc/Demo02' }, [makeText('https://myppt.cc/Demo02')]),
      makeText('密碼1221'),
    ]);
    const adjArticle = makeNode('article', {}, [makeNode('h1', {}, [makeText('相鄰文字測試')]), adjacentEl]);
    const adjItems = ext.extractDcardPosts(
      {
        body: makeNode('body', {}, [adjArticle]),
        getElementById: () => null,
        querySelector: (sel: string) => (sel.includes('article') ? adjArticle : null),
        querySelectorAll: (sel: string) => (sel.includes('article') ? [adjArticle] : []),
      },
      'https://www.dcard.tw/f/talk/p/262900112',
    );
    expect(adjItems[0]?.text).toBe('https://myppt.cc/Demo02 密碼1221');

    // 4. `mediaMeta` thumbnail entries must NOT leak into `text`, AND short DOM with an `<img>` must NOT clobber long `__NEXT_DATA__` prose!
    const thumbPost = ext.extractDcardApiPost({
      id: 262900113,
      title: '縮圖隔離測試',
      content: '正文內容',
      forumAlias: 'talk',
      mediaMeta: [
        { type: 'image/thumbnail', url: 'https://megapx-assets.dcard.tw/images/thumb-1/320.jpeg' },
        { type: 'thumbnail', url: 'https://external-thumb.example/t.jpg' },
      ],
    });
    expect(thumbPost?.text).toBe('正文內容');

    const longProse = '這是一段很長很完整的原PO內文，'.repeat(30);
    const nextPayload = {
      props: {
        pageProps: {
          post: {
            id: 262900114,
            title: '長文保護測試',
            content: longProse,
            forumAlias: 'talk',
            likeCount: 10,
          },
        },
      },
    };
    const imgOnlyDom = makeNode('article', {}, [
      makeNode('h1', {}, [makeText('長文保護測試')]),
      makeNode('img', { src: 'https://megapx-assets.dcard.tw/images/abc/orig.jpeg', width: '400', height: '300' }),
    ]);
    const protectedItems = ext.extractDcardPosts(
      {
        body: makeNode('body', {}, [imgOnlyDom]),
        getElementById: (id: string) => (id === '__NEXT_DATA__' ? { textContent: JSON.stringify(nextPayload) } : null),
        querySelector: (sel: string) => (sel.includes('article') ? imgOnlyDom : null),
        querySelectorAll: (sel: string) => (sel.includes('article') ? [imgOnlyDom] : []),
      },
      'https://www.dcard.tw/f/talk/p/262900114',
    );
    expect(protectedItems[0]?.text).toBe(longProse);

    // 3. Board list <article> with NO <header> and NO /@ link: meta row sits as a sibling div above <h2>.
    const avatarUrl = 'https://megapx-assets.dcard.tw/images/persona-board-avatar-01/full.jpeg';
    const postThumbUrl = 'https://megapx-assets.dcard.tw/images/post-photo-thumb-02/full.jpeg';
    const boardCard = makeNode('article', {}, [
      makeNode('div', { class: 'meta-row' }, [
        makeNode('img', { src: avatarUrl, width: '20', height: '20', alt: '' }),
        makeNode('span', {}, [makeText('科技業')]),
        makeNode('span', {}, [makeText('工程師小王')]),
      ]),
      makeNode('h2', {}, [
        makeNode('a', { href: '/f/tech_job/p/262900201' }, [makeText('看板列表頭貼測試文章')]),
      ]),
      makeNode('p', {}, [makeText('分享一個關於面試的心得')]),
      makeNode('a', { href: '/f/tech_job/p/262900201' }, [
        makeNode('img', { src: postThumbUrl, width: '180', height: '180', alt: '' }),
      ]),
    ]);
    const listDoc = {
      body: makeNode('body', {}, [boardCard]),
      getElementById: () => null,
      querySelector: () => null,
      querySelectorAll: (sel: string) => (sel.includes('article') ? [boardCard] : []),
    };
    const listItems = ext.extractDcardPosts(listDoc, 'https://www.dcard.tw/f/tech_job');
    expect(listItems).toHaveLength(1);
    expect(listItems[0]?.dcardAuthorAvatar).toBe(avatarUrl);
    // Custom persona avatar must NOT leak into post attachment images, while post photo stays.
    expect(listItems[0]?.images).toEqual([postThumbUrl]);

    // 4. Hydrated __NEXT_DATA__ persona lookup map keyed by personaUid attaches avatar to board posts.
    const nextAvatarUrl = 'https://megapx-assets.dcard.tw/images/persona-hydrated-03/full.jpeg';
    const nextPersonaPayload = {
      props: {
        pageProps: {
          personas: {
            dev_alice: { uid: 'dev_alice', avatar: nextAvatarUrl },
          },
          posts: [
            {
              id: 262900202,
              title: 'Hydrated persona avatar post',
              excerpt: 'Testing __NEXT_DATA__ persona map',
              forumAlias: 'tech_job',
              personaUid: 'dev_alice',
              withNickname: true,
              school: 'Alice',
              likeCount: 42,
            },
          ],
        },
      },
    };
    const nextDoc = {
      body: makeNode('body', {}, []),
      getElementById: (id: string) => (id === '__NEXT_DATA__' ? { textContent: JSON.stringify(nextPersonaPayload) } : null),
      querySelector: () => null,
      querySelectorAll: () => [],
    };
    const hydratedItems = ext.extractDcardPosts(nextDoc, 'https://www.dcard.tw/f/tech_job');
    expect(hydratedItems).toHaveLength(1);
    expect(hydratedItems[0]?.dcardAuthorAvatar).toBe(nextAvatarUrl);

    // 5. Dcard API & DOM posts preserve drrop.cc and oktw.cc share links without polluting `images` with link-card thumbnails.
    const shortMediaApiPost = ext.extractDcardApiPost({
      id: 262900203,
      title: '短網址圖床測試',
      content: '分享兩張圖',
      forumAlias: 'talk',
      links: ['https://drrop.cc/v/DrDemo1', 'https://oktw.cc/OkDemo1'],
      mediaMeta: [
        { type: 'image/megapx', url: 'https://megapx-assets.dcard.tw/images/real-photo-01/full.jpeg' },
        { type: 'image/og', url: 'https://drrop.cc/images/og.png' },
        { type: 'image/og', url: 'https://oktw.cc/static/share.jpg' },
        { type: 'link', url: 'https://drrop.cc/v/DrDemo1' },
      ],
    });
    expect(shortMediaApiPost?.text).toContain('https://drrop.cc/v/DrDemo1');
    expect(shortMediaApiPost?.text).toContain('https://oktw.cc/OkDemo1');
    expect(shortMediaApiPost?.images).toEqual(['https://megapx-assets.dcard.tw/images/real-photo-01/full.jpeg']);

    const drropCardAnchor = makeNode('a', { href: 'https://drrop.cc/v/DrDemo1' }, [
      makeNode('img', { src: 'https://drrop.cc/og-card.png', width: '320', height: '180' }),
      makeNode('span', {}, [makeText('drrop.cc')]),
    ]);
    const oktwCardAnchor = makeNode('a', { href: 'https://oktw.cc/OkDemo1' }, [
      makeNode('img', { src: 'https://oktw.cc/og-card.jpg', width: '320', height: '180' }),
      makeNode('span', {}, [makeText('oktw.cc')]),
    ]);
    const realPhotoImg = makeNode('img', {
      src: 'https://megapx-assets.dcard.tw/images/real-photo-02/full.jpeg',
      width: '600',
      height: '400',
    });
    const shortMediaArticle = makeNode('article', {}, [
      makeNode('h1', {}, [makeText('DOM 短網址測試')]),
      makeNode('div', {}, [drropCardAnchor, oktwCardAnchor, realPhotoImg]),
    ]);
    const shortMediaDomItems = ext.extractDcardPosts(
      {
        body: makeNode('body', {}, [shortMediaArticle]),
        getElementById: () => null,
        querySelector: (sel: string) => (sel.includes('article') ? shortMediaArticle : null),
        querySelectorAll: (sel: string) => (sel.includes('article') ? [shortMediaArticle] : []),
      },
      'https://www.dcard.tw/f/talk/p/262900204',
    );
    expect(shortMediaDomItems).toHaveLength(1);
    expect(shortMediaDomItems[0]?.text).toContain('https://drrop.cc/v/DrDemo1');
    expect(shortMediaDomItems[0]?.text).toContain('https://oktw.cc/OkDemo1');
    expect(shortMediaDomItems[0]?.images).toEqual(['https://megapx-assets.dcard.tw/images/real-photo-02/full.jpeg']);
  });

  it('rejects short-media delete/share URLs, CGNAT/metadata/LAN hosts, and .svgz in sanitizeDcardAvatarUrl, and preserves URLs before trailing punctuation in truncatePreservingUrls', () => {
    expect(sanitizeDcardAvatarUrl('https://megapx-assets.dcard.tw/images/avatar1/640.jpeg')).toBe(
      'https://megapx-assets.dcard.tw/images/avatar1/640.jpeg',
    );
    expect(sanitizeDcardAvatarUrl('https://drrop.cc/d/SecretDeleteToken')).toBeUndefined();
    expect(sanitizeDcardAvatarUrl('https://drrop.cc/v/AbCd123')).toBeUndefined();
    expect(sanitizeDcardAvatarUrl('https://lurl.cc/AbCd1')).toBeUndefined();
    expect(sanitizeDcardAvatarUrl('https://100.64.0.1/avatar.jpg')).toBeUndefined();
    expect(sanitizeDcardAvatarUrl('https://metadata.goog/avatar.png')).toBeUndefined();
    expect(sanitizeDcardAvatarUrl('https://router.lan/avatar.png')).toBeUndefined();
    expect(sanitizeDcardAvatarUrl('https://cdn.example.com/icon.svgz')).toBeUndefined();

    // URL fits completely within maxChars (420), with only a trailing period at index 420.
    const prefix = 'a'.repeat(395);
    const url = 'https://drrop.cc/v/AbCd1'; // length 24 -> 395 + 1 + 24 = 420
    expect(truncatePreservingUrls(`${prefix} ${url}.`, 420)).toBe(`${prefix} ${url}`);
  });
});
