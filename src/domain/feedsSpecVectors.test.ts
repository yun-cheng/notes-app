import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  canonicalDcardExternalId,
  dcardForumDisplayName,
  dcardLikeTone,
  formatDcardCountLabel,
  formatDcardImpressionsDisplay,
  normalizeDcardForumAlias,
  parseDcardImpressions,
  parseDcardPostUrl,
  parseDcardRssHubForum,
  sanitizeDcardAvatarUrl,
  sanitizeDcardComments,
  sanitizeDcardQuotedPosts,
  truncatePreservingUrls,
} from './dcardParser';
import {
  computeAdaptiveReadingPace,
  computePostVelocity,
  computeRawEngagement,
  decayedSourceStat,
  feedSourceKey,
  recordDailyRead,
  scoreSourceBandit,
  scoreVelocityBoost,
  type FeedReadingBudget,
  type FeedSourceStat,
} from './feedAdaptive';
import {
  DEFAULT_FEED_TASTE_PROFILE,
  groupAndRankFeedCards,
  parseInterestPromptTerms,
  scoreFeedCard,
  type FeedCardAi,
  type FeedContentKind,
  type FeedTasteProfile,
} from './feedDigest';
import { mergePttComments } from './feedDisplay';
import {
  cleanPttCommentTime,
  extractPttTitleTag,
  formatPttPushLabel,
  matchesPttBoardFilters,
  normalizePttBoardName,
  normalizePttSeriesKey,
  parsePttArticleHtml,
  parsePttArticleUrl,
  parsePttBoardIndex,
  parsePttBoardUrl,
  parsePttPushCount,
  type PttComment,
} from './pttParser';
import { pttDisplayWidth, reflowPttPlainLines } from './pttReflow';
import {
  mergePttStyles,
  parsePttAnsiText,
  parsePttSpanClasses,
  pttStyleClassName,
  pttStyleDataToken,
  type PttBgColor,
  type PttFgColor,
  type PttStyleAttrs,
} from './pttStyle';
import {
  buildDatePasswordCandidates,
  extractShortMediaLinksFromDocs,
  formatTaipeiMmdd,
  isShortMediaHostedUrl,
  parseShortMediaLink,
} from './shortMediaLink';
import type { CardFeedSource, FeedPlatform, JSONNode, NoteCard } from './types';

const SPEC_PATH = resolve(dirname(fileURLToPath(import.meta.url)), '../../spec/feeds-vectors.json');

interface PttStyleSpec {
  fg: PttFgColor | null;
  bg: PttBgColor | null;
  hl: boolean;
}

interface FeedSourceSpec {
  platform: FeedPlatform;
  url: string | null;
  source: string | null;
  author: string | null;
  pttBoard: string | null;
  pttPushScore: number | null;
  pttPushLabel: string | null;
  pttCommentCount: number | null;
  dcardForum: string | null;
  dcardLikeCount: number | null;
  dcardCommentCount: number | null;
  dcardCollectionCount: number | null;
}

interface DcardSubCommentInput {
  subFloor: number;
  author: string;
  content: string;
  isHost: boolean;
  likeCount: number;
}

interface DcardCommentInput {
  floor: number;
  author: string;
  content: string;
  isHost: boolean;
  isPinned: boolean;
  isPopular: boolean;
  gender: string | null;
  likeCount: number;
  subComments: DcardSubCommentInput[];
}

interface FeedsVectors {
  $schemaVersion: number;
  pttParser: {
    normalizeBoardName: { name: string; input: string; expected: string | null }[];
    parseBoardUrl: {
      name: string;
      input: string;
      expected: {
        board: string;
        fetchUrl: string;
        canonicalUrl: string;
        minPush: number;
        skipAnnouncements: boolean;
        titleTags: string[];
        keywords: string[];
        authors: string[];
      } | null;
    }[];
    parseArticleUrl: {
      name: string;
      input: string;
      expected: {
        board: string;
        articleId: string;
        publishedAtMs: number | null;
        canonicalUrl: string;
      } | null;
    }[];
    parsePushCount: { input: string; expected: { label: string; score: number } }[];
    formatPushLabel: { netScore: number; expected: string }[];
    cleanCommentTime: { input: string; expected: string }[];
    titleTagAndSeries: {
      name: string;
      board: string;
      title: string;
      expectedTag: string | null;
      expectedSeries: { key: string; baseTitle: string; isReply: boolean; isForward: boolean } | null;
    }[];
    matchesBoardFilters: {
      name: string;
      entry: { title: string; author: string; pushScore: number; isAnnouncement: boolean };
      filter: { minPush: number; skipAnnouncements: boolean; titleTags: string[]; keywords: string[]; authors: string[] };
      expected: boolean;
    }[];
    parseBoardIndex: {
      name: string;
      board: string;
      nowIso: string;
      html: string;
      expectedPrevPageUrl: string | null;
      expectedEntries: {
        articleId: string;
        externalId: string;
        title: string;
        author: string;
        pushLabel: string;
        pushScore: number;
        isSticky: boolean;
        isAnnouncement: boolean;
      }[];
    };
    parseArticleHtml: {
      name: string;
      articleUrl: string;
      nowIso: string;
      html: string;
      expected: {
        board: string;
        authorId: string;
        title: string;
        markdown: string;
        hasStyles: boolean;
        pushCount: number;
        booCount: number;
        arrowCount: number;
        netScore: number;
        pushLabel: string;
        commentCount: number;
      };
    };
    mergeComments: {
      name: string;
      postCreatedAtIso: string;
      nowIso: string;
      comments: PttComment[];
      expected: {
        tag: PttComment['tag'];
        userId: string;
        content: string;
        time: string;
        floor: number;
        endFloor: number;
        lineCount: number;
      }[];
    }[];
  };
  pttReflow: {
    displayWidth: { input: string; expected: number }[];
    plainLines: { name: string; inQuote: boolean; lines: string[]; expected: string[] }[];
  };
  pttStyle: {
    spanClasses: {
      name: string;
      input: string;
      expectedAttrs: PttStyleSpec | null;
      expectedClassName: string;
      expectedDataToken: string;
    }[];
    mergeStyles: {
      name: string;
      parent: PttStyleSpec | null;
      child: PttStyleSpec | null;
      expected: PttStyleSpec | null;
    }[];
    parseAnsiText: {
      name: string;
      input: string;
      expectedMarkdown: string;
      expectedHasStyles: boolean;
      expectedBlocks: string[];
      expectedRuns: { text: string; style: PttStyleSpec | null }[];
    }[];
  };
  dcardParser: {
    parsePostUrl: {
      name: string;
      input: string;
      expected: {
        forum: string | null;
        postId: string;
        canonicalUrl: string;
        externalId: string;
      } | null;
    }[];
    normalizeForumAlias: { input: string; expectedAlias: string | null; expectedDisplayName: string }[];
    parseRssHubForum: { name: string; url: string | null; title: string | null; expected: string | null }[];
    sanitizeAvatarUrl: { name: string; input: string; expected: string | null }[];
    truncatePreservingUrls: { name: string; input: string; maxChars: number; expected: string }[];
    impressions: {
      name: string;
      count: number | null;
      rawLabel: string | null;
      expectedParsedLabel: number | null;
      expectedParsedCount: number | null;
      expectedDisplay: { compact: string; full: string; isViral: boolean } | null;
    }[];
    countAndTone: { count: number; expectedLabel: string; expectedTone: string }[];
    sanitizeQuotedPosts: {
      name: string;
      inputs: { postId: string | null; url: string | null; forum: string | null; title: string | null; excerpt: string | null }[];
      expected: { postId: string; url: string; title: string; forum: string | null }[];
    };
    sanitizeComments: {
      name: string;
      normalizationInputs: DcardCommentInput[];
      normalizationExpected: {
        floor: number;
        author: string;
        content: string;
        isHost: boolean;
        authorKey: string | null;
        gender: string | null;
        likeCount: number;
        subCommentCount: number;
        subCommentFloors: number[];
      }[];
      priorityCapRule: {
        maxComments: number;
        extraTailComments: DcardCommentInput[];
        baseFloorsCount: number;
        expectedCount: number;
        expectedFirstFloors: number[];
        expectedLastFloors: number[];
      };
    };
  };
  shortMediaLink: {
    parseLink: {
      name: string;
      input: string;
      expected: { host: string; label: string; code: string; canonicalUrl: string } | null;
    }[];
    isHostedUrl: { input: string; expected: boolean }[];
    datePasswordCandidates: {
      name: string;
      postCreatedAtIso: string;
      nowIso: string;
      expectedPostMmdd: string;
      expectedCandidates: string[];
    }[];
    extractFromDocs: {
      name: string;
      doc: JSONNode;
      extraTexts: string[];
      expectedCanonicalUrls: string[];
    };
  };
  feedRankingAndVelocity: {
    feedSourceKey: { input: FeedSourceSpec; expected: string }[];
    rawEngagement: { name: string; input: FeedSourceSpec; expected: number | null }[];
    postVelocity: { name: string; engagement: number; ageHours: number; expected: number }[];
    velocityBoost: {
      name: string;
      nowIso: string;
      ageHours: number;
      feed: FeedSourceSpec;
      expectedDelta: number;
      expectedReason: string | null;
    }[];
    sourceBandit: {
      nowIso: string;
      decayCases: { name: string; a: number; b: number; elapsedDays: number; expectedA: number; expectedB: number }[];
      scoreCases: {
        name: string;
        sourceKey: string;
        stat: { a: number; b: number; elapsedDays: number };
        explicitWeight: number;
        expectedDelta: number;
        expectedReason: string | null;
      }[];
    };
    interestPrompt: { name: string; prompt: string; expectedPositive: string[]; expectedNegative: string[] }[];
    scoreFeedCard: {
      nowIso: string;
      cases: {
        name: string;
        card: {
          id: string;
          title: string;
          body: string;
          ageHours: number;
          pinned: boolean;
          feed: FeedSourceSpec;
        };
        ai: {
          quality: number;
          kind: FeedContentKind;
          labels: string[];
          summary: string;
          entities: string[];
        };
        profile: {
          interestPrompt: string;
          labelWeights: Record<string, number>;
          authorWeights: Record<string, number>;
          kindWeights: Record<string, number>;
          sourceWeights: Record<string, number>;
          learnedLabels: Record<string, number>;
          learnedAuthors: Record<string, number>;
          learnedKinds: Record<string, number>;
          learnedKeywords: Record<string, number>;
          sourceStats: Record<string, FeedSourceStat>;
        };
        vote: -1 | 0 | 1;
        expectedScore: number;
        expectedTopReasons: string[];
      }[];
    };
    groupAndRank: {
      name: string;
      nowIso: string;
      cards: {
        id: string;
        title: string;
        body: string;
        ageHours: number;
        pinned: boolean;
        clusterKey: string;
        clusterTitle: string;
        quality: number;
        kind: FeedContentKind;
        labels: string[];
        feed: FeedSourceSpec;
      }[];
      negativeLabel: string;
      expectedNormalClusterKeys: string[];
      expectedNormalPrimaryIds: string[];
      expectedMergedRelatedCount: number;
      expectedExploreClusterKeys: string[];
    };
    readingBudget: {
      rolloverCases: { name: string; budget: FeedReadingBudget; localDay: string; expected: FeedReadingBudget }[];
      paceCases: {
        budget: FeedReadingBudget;
        expected: { pace: 'light' | 'steady' | 'avid'; dailyReads: number; recommendedSerendipity: number };
      }[];
    };
  };
}

const vectors = JSON.parse(readFileSync(SPEC_PATH, 'utf8')) as FeedsVectors;

function requireNonEmpty<T>(items: T[], label: string): T[] {
  expect(items.length, `${label} must not be empty`).toBeGreaterThan(0);
  return items;
}

function toPttStyleAttrs(spec: PttStyleSpec | null): PttStyleAttrs | null {
  if (!spec) return null;
  return {
    ...(spec.fg ? { fg: spec.fg } : {}),
    ...(spec.bg ? { bg: spec.bg } : {}),
    ...(spec.hl ? { hl: true as const } : {}),
  };
}

function fromPttStyleAttrs(attrs: PttStyleAttrs | null): PttStyleSpec | null {
  if (!attrs) return null;
  return {
    fg: attrs.fg ?? null,
    bg: attrs.bg ?? null,
    hl: attrs.hl === true,
  };
}

function toCardFeedSource(spec: FeedSourceSpec): CardFeedSource {
  return {
    platform: spec.platform,
    ...(spec.url !== null ? { url: spec.url } : {}),
    ...(spec.source !== null ? { source: spec.source } : {}),
    ...(spec.author !== null ? { author: spec.author } : {}),
    ...(spec.pttBoard !== null ? { pttBoard: spec.pttBoard } : {}),
    ...(spec.pttPushScore !== null ? { pttPushScore: spec.pttPushScore } : {}),
    ...(spec.pttPushLabel !== null ? { pttPushLabel: spec.pttPushLabel } : {}),
    ...(spec.pttCommentCount !== null ? { pttCommentCount: spec.pttCommentCount } : {}),
    ...(spec.dcardForum !== null ? { dcardForum: spec.dcardForum } : {}),
    ...(spec.dcardLikeCount !== null ? { dcardLikeCount: spec.dcardLikeCount } : {}),
    ...(spec.dcardCommentCount !== null ? { dcardCommentCount: spec.dcardCommentCount } : {}),
    ...(spec.dcardCollectionCount !== null ? { dcardCollectionCount: spec.dcardCollectionCount } : {}),
  };
}

function collectTextRuns(doc: JSONNode): { text: string; style: PttStyleSpec | null }[] {
  const runs: { text: string; style: PttStyleSpec | null }[] = [];
  const walk = (node: JSONNode) => {
    if (node.type === 'text' && typeof node.text === 'string') {
      const pttMark = node.marks?.find((m) => m.type === 'pttStyle');
      runs.push({
        text: node.text,
        style: pttMark?.attrs ? fromPttStyleAttrs(pttMark.attrs as PttStyleAttrs) : null,
      });
    }
    if (Array.isArray(node.content)) {
      for (const child of node.content) walk(child);
    }
  };
  walk(doc);
  return runs;
}

function makeFeedCard(
  spec: { id: string; title: string; body: string; ageHours: number; pinned?: boolean; feed: FeedSourceSpec },
  now: number,
): NoteCard {
  const createdAt = now - spec.ageHours * 3_600_000;
  return {
    id: spec.id,
    vaultId: 'v-feeds',
    type: 'note',
    title: spec.title,
    content: {
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: spec.body }] }],
    },
    tags: [],
    createdAt,
    updatedAt: createdAt,
    deleted: false,
    seq: 1,
    ...(spec.pinned ? { pinnedAt: createdAt } : {}),
    feed: toCardFeedSource(spec.feed),
  };
}

describe('cross-platform feeds golden vectors (spec/feeds-vectors.json)', () => {
  it('declares schema version 1', () => {
    expect(vectors.$schemaVersion).toBe(1);
  });

  it('matches pttParser vectors (URLs, filters, HTML board/article parsing, push counts, split comment merging)', () => {
    const p = vectors.pttParser;

    for (const c of requireNonEmpty(p.normalizeBoardName, 'pttParser.normalizeBoardName')) {
      expect(normalizePttBoardName(c.input), c.name).toBe(c.expected);
    }
    for (const c of requireNonEmpty(p.parseBoardUrl, 'pttParser.parseBoardUrl')) {
      expect(parsePttBoardUrl(c.input), c.name).toEqual(c.expected);
    }
    for (const c of requireNonEmpty(p.parseArticleUrl, 'pttParser.parseArticleUrl')) {
      expect(parsePttArticleUrl(c.input), c.name).toEqual(c.expected);
    }
    for (const c of requireNonEmpty(p.parsePushCount, 'pttParser.parsePushCount')) {
      expect(parsePttPushCount(c.input), JSON.stringify(c.input)).toEqual(c.expected);
    }
    for (const c of requireNonEmpty(p.formatPushLabel, 'pttParser.formatPushLabel')) {
      expect(formatPttPushLabel(c.netScore), String(c.netScore)).toBe(c.expected);
    }
    for (const c of requireNonEmpty(p.cleanCommentTime, 'pttParser.cleanCommentTime')) {
      expect(cleanPttCommentTime(c.input), c.input).toBe(c.expected);
    }
    for (const c of requireNonEmpty(p.titleTagAndSeries, 'pttParser.titleTagAndSeries')) {
      expect(extractPttTitleTag(c.title), `${c.name}: tag`).toBe(c.expectedTag);
      expect(normalizePttSeriesKey(c.board, c.title), `${c.name}: series`).toEqual(c.expectedSeries);
    }
    for (const c of requireNonEmpty(p.matchesBoardFilters, 'pttParser.matchesBoardFilters')) {
      expect(matchesPttBoardFilters(c.entry, c.filter), c.name).toBe(c.expected);
    }

    const idx = parsePttBoardIndex(p.parseBoardIndex.html, p.parseBoardIndex.board, Date.parse(p.parseBoardIndex.nowIso));
    expect(idx.prevPageUrl, `${p.parseBoardIndex.name}: prevPageUrl`).toBe(p.parseBoardIndex.expectedPrevPageUrl);
    expect(
      idx.entries.map(({ articleId, externalId, title, author, pushLabel, pushScore, isSticky, isAnnouncement }) => ({
        articleId,
        externalId,
        title,
        author,
        pushLabel,
        pushScore,
        isSticky,
        isAnnouncement,
      })),
      p.parseBoardIndex.name,
    ).toEqual(p.parseBoardIndex.expectedEntries);

    const art = parsePttArticleHtml(
      p.parseArticleHtml.html,
      p.parseArticleHtml.articleUrl,
      Date.parse(p.parseArticleHtml.nowIso),
    );
    expect(art, p.parseArticleHtml.name).not.toBeNull();
    expect(
      {
        board: art!.board,
        authorId: art!.authorId,
        title: art!.title,
        markdown: art!.markdown,
        hasStyles: art!.hasStyles,
        pushCount: art!.pushCount,
        booCount: art!.booCount,
        arrowCount: art!.arrowCount,
        netScore: art!.netScore,
        pushLabel: art!.pushLabel,
        commentCount: art!.comments.length,
      },
      p.parseArticleHtml.name,
    ).toEqual(p.parseArticleHtml.expected);

    for (const c of requireNonEmpty(p.mergeComments, 'pttParser.mergeComments')) {
      const merged = mergePttComments(c.comments, {
        postCreatedAt: Date.parse(c.postCreatedAtIso),
        now: Date.parse(c.nowIso),
      }).map(({ tag, userId, content, time, floor, endFloor, lineCount }) => ({
        tag,
        userId,
        content,
        time,
        floor,
        endFloor,
        lineCount,
      }));
      expect(merged, c.name).toEqual(c.expected);
    }
  });

  it('matches pttReflow vectors (80-col CJK reflow, ASCII art/tables/lists/URLs)', () => {
    const r = vectors.pttReflow;

    for (const c of requireNonEmpty(r.displayWidth, 'pttReflow.displayWidth')) {
      expect(pttDisplayWidth(c.input), JSON.stringify(c.input)).toBe(c.expected);
    }
    for (const c of requireNonEmpty(r.plainLines, 'pttReflow.plainLines')) {
      expect(reflowPttPlainLines(c.lines, { inQuote: c.inQuote }), c.name).toEqual(c.expected);
    }
  });

  it('matches pttStyle vectors (span classes, style inheritance, ANSI escapes & block structure)', () => {
    const s = vectors.pttStyle;

    for (const c of requireNonEmpty(s.spanClasses, 'pttStyle.spanClasses')) {
      const attrs = parsePttSpanClasses(c.input);
      expect(fromPttStyleAttrs(attrs), `${c.name}: attrs`).toEqual(c.expectedAttrs);
      expect(pttStyleClassName(attrs), `${c.name}: className`).toBe(c.expectedClassName);
      expect(pttStyleDataToken(attrs), `${c.name}: dataToken`).toBe(c.expectedDataToken);
    }
    for (const c of requireNonEmpty(s.mergeStyles, 'pttStyle.mergeStyles')) {
      expect(fromPttStyleAttrs(mergePttStyles(toPttStyleAttrs(c.parent), toPttStyleAttrs(c.child))), c.name).toEqual(
        c.expected,
      );
    }
    for (const c of requireNonEmpty(s.parseAnsiText, 'pttStyle.parseAnsiText')) {
      const parsed = parsePttAnsiText(c.input);
      expect(parsed.markdown, `${c.name}: markdown`).toBe(c.expectedMarkdown);
      expect(parsed.hasStyles, `${c.name}: hasStyles`).toBe(c.expectedHasStyles);
      expect((parsed.doc.content ?? []).map((b) => b.type), `${c.name}: blocks`).toEqual(c.expectedBlocks);
      expect(collectTextRuns(parsed.doc), `${c.name}: runs`).toEqual(c.expectedRuns);
    }
  });

  it('matches dcardParser vectors (URLs, avatars, truncation, impressions/紫爆, quoted posts, comment ordering)', () => {
    const d = vectors.dcardParser;

    for (const c of requireNonEmpty(d.parsePostUrl, 'dcardParser.parsePostUrl')) {
      const parsed = parseDcardPostUrl(c.input);
      if (c.expected === null) {
        expect(parsed, c.name).toBeNull();
      } else {
        expect(parsed, c.name).not.toBeNull();
        expect(parsed!.forum ?? null, `${c.name}: forum`).toBe(c.expected.forum);
        expect(parsed!.postId, `${c.name}: postId`).toBe(c.expected.postId);
        expect(parsed!.canonicalUrl, `${c.name}: canonicalUrl`).toBe(c.expected.canonicalUrl);
        expect(canonicalDcardExternalId(parsed!.postId, parsed!.forum), `${c.name}: externalId`).toBe(
          c.expected.externalId,
        );
      }
    }
    for (const c of requireNonEmpty(d.normalizeForumAlias, 'dcardParser.normalizeForumAlias')) {
      const alias = normalizeDcardForumAlias(c.input);
      expect(alias, `${c.input}: alias`).toBe(c.expectedAlias);
      expect(dcardForumDisplayName(alias), `${c.input}: displayName`).toBe(c.expectedDisplayName);
    }
    for (const c of requireNonEmpty(d.parseRssHubForum, 'dcardParser.parseRssHubForum')) {
      expect(parseDcardRssHubForum(c.url, c.title), c.name).toBe(c.expected);
    }
    for (const c of requireNonEmpty(d.sanitizeAvatarUrl, 'dcardParser.sanitizeAvatarUrl')) {
      expect(sanitizeDcardAvatarUrl(c.input) ?? null, c.name).toBe(c.expected);
    }
    for (const c of requireNonEmpty(d.truncatePreservingUrls, 'dcardParser.truncatePreservingUrls')) {
      expect(truncatePreservingUrls(c.input, c.maxChars), c.name).toBe(c.expected);
    }
    for (const c of requireNonEmpty(d.impressions, 'dcardParser.impressions')) {
      if (c.rawLabel !== null) {
        expect(parseDcardImpressions(c.rawLabel) ?? null, `${c.name}: parsed label`).toBe(c.expectedParsedLabel);
      }
      if (c.count !== null) {
        expect(parseDcardImpressions(c.count) ?? null, `${c.name}: parsed count`).toBe(c.expectedParsedCount);
      }
      expect(formatDcardImpressionsDisplay(c.count, c.rawLabel), `${c.name}: display`).toEqual(c.expectedDisplay);
    }
    for (const c of requireNonEmpty(d.countAndTone, 'dcardParser.countAndTone')) {
      expect(formatDcardCountLabel(c.count), `${c.count}: label`).toBe(c.expectedLabel);
      expect(dcardLikeTone(c.count), `${c.count}: tone`).toBe(c.expectedTone);
    }

    const quoted = sanitizeDcardQuotedPosts(d.sanitizeQuotedPosts.inputs).map(({ postId, url, title, forum }) => ({
      postId,
      url,
      title,
      forum: forum ?? null,
    }));
    expect(quoted, d.sanitizeQuotedPosts.name).toEqual(d.sanitizeQuotedPosts.expected);

    const cm = d.sanitizeComments;
    const normalized = sanitizeDcardComments(cm.normalizationInputs).map((x) => ({
      floor: x.floor,
      author: x.author,
      content: x.content,
      isHost: x.isHost === true,
      authorKey: x.authorKey ?? null,
      gender: x.gender ?? null,
      likeCount: x.likeCount ?? 0,
      subCommentCount: x.subCommentCount ?? 0,
      subCommentFloors: (x.subComments ?? []).map((s) => s.subFloor),
    }));
    expect(normalized, `${cm.name}: normalization`).toEqual(cm.normalizationExpected);

    const cap = cm.priorityCapRule;
    const baseComments: DcardCommentInput[] = Array.from({ length: cap.baseFloorsCount }, (_, idx) => ({
      floor: idx + 1,
      author: `User ${idx + 1}`,
      content: `Comment B${idx + 1}`,
      isHost: false,
      isPinned: false,
      isPopular: false,
      gender: null,
      likeCount: 0,
      subComments: [],
    }));
    const capped = sanitizeDcardComments([...baseComments, ...cap.extraTailComments]);
    expect(capped, `${cm.name}: cap`).toHaveLength(cap.expectedCount);
    expect(capped.slice(0, 3).map((x) => x.floor), `${cm.name}: first floors`).toEqual(cap.expectedFirstFloors);
    expect(capped.slice(-3).map((x) => x.floor), `${cm.name}: last floors`).toEqual(cap.expectedLastFloors);
  });

  it('matches shortMediaLink vectors (lurl.cc / myppt.cc extraction & Taipei MMDD hints)', () => {
    const sm = vectors.shortMediaLink;

    for (const c of requireNonEmpty(sm.parseLink, 'shortMediaLink.parseLink')) {
      expect(parseShortMediaLink(c.input), c.name).toEqual(c.expected);
    }
    for (const c of requireNonEmpty(sm.isHostedUrl, 'shortMediaLink.isHostedUrl')) {
      expect(isShortMediaHostedUrl(c.input), c.input).toBe(c.expected);
    }
    for (const c of requireNonEmpty(sm.datePasswordCandidates, 'shortMediaLink.datePasswordCandidates')) {
      const postMs = Date.parse(c.postCreatedAtIso);
      const nowMs = Date.parse(c.nowIso);
      expect(formatTaipeiMmdd(postMs), `${c.name}: postMmdd`).toBe(c.expectedPostMmdd);
      expect(buildDatePasswordCandidates({ postCreatedAt: postMs, now: nowMs }), `${c.name}: candidates`).toEqual(
        c.expectedCandidates,
      );
    }
    const extracted = extractShortMediaLinksFromDocs([sm.extractFromDocs.doc], 12, sm.extractFromDocs.extraTexts);
    expect(
      extracted.map((x) => x.canonicalUrl),
      sm.extractFromDocs.name,
    ).toEqual(sm.extractFromDocs.expectedCanonicalUrls);
  });

  it('matches feedDigest and feedAdaptive ranking, clustering & velocity math vectors', () => {
    const fr = vectors.feedRankingAndVelocity;

    for (const c of requireNonEmpty(fr.feedSourceKey, 'feedSourceKey')) {
      expect(feedSourceKey(toCardFeedSource(c.input)), c.expected).toBe(c.expected);
    }
    for (const c of requireNonEmpty(fr.rawEngagement, 'rawEngagement')) {
      expect(computeRawEngagement(toCardFeedSource(c.input)), c.name).toBe(c.expected);
    }
    for (const c of requireNonEmpty(fr.postVelocity, 'postVelocity')) {
      expect(computePostVelocity(c.engagement, c.ageHours * 3_600_000), c.name).toBeCloseTo(c.expected, 5);
    }
    for (const c of requireNonEmpty(fr.velocityBoost, 'velocityBoost')) {
      const now = Date.parse(c.nowIso);
      const card = makeFeedCard({ id: 'vel', title: 'Velocity', body: 'Body', ageHours: c.ageHours, feed: c.feed }, now);
      expect(scoreVelocityBoost(card, undefined, now), c.name).toEqual({
        delta: c.expectedDelta,
        reason: c.expectedReason,
      });
    }

    const banditNow = Date.parse(fr.sourceBandit.nowIso);
    for (const c of requireNonEmpty(fr.sourceBandit.decayCases, 'sourceBandit.decayCases')) {
      const stat: FeedSourceStat = { a: c.a, b: c.b, seenAt: banditNow - c.elapsedDays * 86_400_000 };
      const dec = decayedSourceStat(stat, banditNow);
      expect(dec.a, `${c.name}: a`).toBeCloseTo(c.expectedA, 5);
      expect(dec.b, `${c.name}: b`).toBeCloseTo(c.expectedB, 5);
    }
    for (const c of requireNonEmpty(fr.sourceBandit.scoreCases, 'sourceBandit.scoreCases')) {
      const stat: FeedSourceStat = {
        a: c.stat.a,
        b: c.stat.b,
        seenAt: banditNow - c.stat.elapsedDays * 86_400_000,
      };
      const scored = scoreSourceBandit(
        c.sourceKey,
        { [c.sourceKey]: stat },
        c.explicitWeight !== 0 ? { [c.sourceKey]: c.explicitWeight } : {},
        banditNow,
      );
      expect(scored, c.name).toEqual({ delta: c.expectedDelta, reason: c.expectedReason });
    }

    for (const c of requireNonEmpty(fr.interestPrompt, 'interestPrompt')) {
      const parsed = parseInterestPromptTerms(c.prompt);
      expect(parsed.positive, `${c.name}: positive`).toEqual(c.expectedPositive);
      expect(parsed.negative, `${c.name}: negative`).toEqual(c.expectedNegative);
    }

    const rankNow = Date.parse(fr.scoreFeedCard.nowIso);
    for (const c of requireNonEmpty(fr.scoreFeedCard.cases, 'scoreFeedCard.cases')) {
      const card = makeFeedCard(c.card, rankNow);
      const ai: FeedCardAi = {
        cardId: card.id,
        vaultId: card.vaultId,
        lang: 'en',
        labels: c.ai.labels,
        summary: c.ai.summary,
        clusterKey: card.id,
        clusterTitle: card.title,
        kind: c.ai.kind,
        quality: c.ai.quality,
        entities: c.ai.entities,
        updatedAt: rankNow,
      };
      const profile: FeedTasteProfile = { ...DEFAULT_FEED_TASTE_PROFILE, ...c.profile };
      const ranked = scoreFeedCard(card, ai, profile, c.vote, rankNow);
      expect(ranked.score, `${c.name}: score`).toBe(c.expectedScore);
      expect(ranked.reasons.map((r) => r.text), `${c.name}: reasons`).toEqual(c.expectedTopReasons);
    }

    // Story clustering & Explore-mode negative suppression.
    const gr = fr.groupAndRank;
    const grNow = Date.parse(gr.nowIso);
    const grCards = gr.cards.map((c) => makeFeedCard(c, grNow));
    const grAi = new Map<string, FeedCardAi>(
      gr.cards.map((c) => [
        c.id,
        {
          cardId: c.id,
          vaultId: 'v-feeds',
          lang: 'en',
          labels: c.labels,
          summary: c.body,
          clusterKey: c.clusterKey,
          clusterTitle: c.clusterTitle,
          kind: c.kind,
          quality: c.quality,
          entities: [],
          updatedAt: grNow,
        },
      ]),
    );
    const grProfile: FeedTasteProfile = {
      ...DEFAULT_FEED_TASTE_PROFILE,
      labelWeights: { [gr.negativeLabel]: -2 },
    };
    const normalClusters = groupAndRankFeedCards(grCards, grAi, grProfile, new Map(), grNow);
    expect(normalClusters.map((c) => c.clusterKey), `${gr.name}: normal keys`).toEqual(gr.expectedNormalClusterKeys);
    expect(normalClusters.map((c) => c.primary.card.id), `${gr.name}: normal primary ids`).toEqual(
      gr.expectedNormalPrimaryIds,
    );
    expect(normalClusters[0].related.length, `${gr.name}: merged related count`).toBe(gr.expectedMergedRelatedCount);

    const exploreClusters = groupAndRankFeedCards(grCards, grAi, grProfile, new Map(), grNow, { exploreMode: true });
    expect(exploreClusters.map((c) => c.clusterKey), `${gr.name}: explore keys`).toEqual(gr.expectedExploreClusterKeys);

    for (const c of requireNonEmpty(fr.readingBudget.rolloverCases, 'readingBudget.rolloverCases')) {
      expect(recordDailyRead(c.budget, c.localDay), c.name).toEqual(c.expected);
    }
    for (const c of requireNonEmpty(fr.readingBudget.paceCases, 'readingBudget.paceCases')) {
      expect(computeAdaptiveReadingPace(c.budget)).toEqual(c.expected);
    }
  });
});
