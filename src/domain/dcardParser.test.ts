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
  formatDcardLikeLabel,
  isDirectDcardHost,
  MAX_DCARD_COMMENTS,
  normalizeDcardBoardList,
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
      version: '0.2.0',
      hasDcardToken: true,
      dcardVaultId: 'vault-a',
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
        content: '感謝整理，超詳細！',
        likeCount: 15,
        createdAt: Date.parse('2026-12-20T03:15:00.000Z'),
      },
      {
        floor: 3,
        author: '軟體工程師',
        content: '補充：二面會考分散式鎖。',
        likeCount: 24,
        isHost: true,
        createdAt: Date.parse('2026-12-20T03:30:00.000Z'),
      },
    ]);
  });
});
