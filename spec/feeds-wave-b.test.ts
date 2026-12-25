import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  isFeedCardSensitive,
  isFeedSourceKeySensitive,
  normalizeSensitiveSources,
  toggleSensitiveSource,
} from '../src/domain/chatSettings';
import { computeRawEngagement, type FeedSourceStat } from '../src/domain/feedAdaptive';
import {
  DEFAULT_FEED_TASTE_PROFILE,
  effectiveFeedCardSignals,
  inferDeterministicFeedKind,
  inferDeterministicFeedLabels,
  scoreFeedCard,
  sourceKeySupportsComments,
  toggleBatchAutoSummarize,
  type FeedCardAi,
  type FeedContentKind,
  type FeedTasteProfile,
} from '../src/domain/feedDigest';
import {
  extractShortMediaLinksFromDocs,
  isShortMediaDestructiveUrl,
  isShortMediaHostedUrl,
  parseShortMediaLink,
} from '../src/domain/shortMediaLink';
import type { CardFeedSource, JSONNode, NoteCard } from '../src/domain/types';

const __dirname = dirname(fileURLToPath(import.meta.url));
const vectors = JSON.parse(readFileSync(resolve(__dirname, 'vectors/feeds-wave-b.json'), 'utf8')) as WaveBVectors;

interface WaveBVectors {
  $schemaVersion: number;
  sensitiveSources: {
    normalize: { name: string; input: string[]; expected: string[] }[];
    toggle: { name: string; current: string[]; sourceKey: string; expected: string[] }[];
    isSourceKeySensitive: { name: string; sourceKey: string | null; sensitiveSources: string[]; expected: boolean }[];
    isCardSensitive: {
      name: string;
      feed: {
        platform: CardFeedSource['platform'];
        url: string | null;
        source: string | null;
        pttBoard: string | null;
        dcardForum: string | null;
      } | null;
      sensitiveSources: string[];
      expected: boolean;
    }[];
  };
  zeroAiRanking: {
    rawEngagementWithImpressions: {
      name: string;
      feed: {
        platform: CardFeedSource['platform'];
        dcardForum: string | null;
        dcardLikeCount: number | null;
        dcardCommentCount: number | null;
        dcardCollectionCount: number | null;
        dcardImpressions: number | null;
      };
      expected: number | null;
      tolerance: number;
    }[];
    inferDeterministicFeedKind: {
      name: string;
      hasFeed: boolean;
      title: string;
      body: string;
      bodyRepeatCount: number;
      inCodeBlock: boolean;
      hasPhotoNode: boolean;
      images: string[];
      dcardCommentCount: number | null;
      pttCommentCount: number | null;
      expectedKind: FeedContentKind | null;
    }[];
    inferDeterministicFeedLabels: {
      name: string;
      dcardTopics: string[];
      expectedLabels: string[];
    }[];
    effectiveFeedCardSignals: {
      name: string;
      title: string;
      body: string;
      dcardTopics: string[];
      ai: { kind: FeedContentKind | null; labels: string[] } | null;
      expectedKind: FeedContentKind | null;
      expectedLabels: string[];
    }[];
    scoreFeedCardZeroAi: {
      nowIso: string;
      cases: {
        name: string;
        card: {
          id: string;
          title: string;
          body: string;
          bodyRepeatCount: number;
          ageHours: number;
          pinned: boolean;
          feed: {
            platform: CardFeedSource['platform'];
            url: string | null;
            source: string | null;
            author: string | null;
            dcardForum: string | null;
            dcardLikeCount: number | null;
            dcardCommentCount: number | null;
            dcardCollectionCount: number | null;
            dcardImpressions: number | null;
            dcardTopics: string[];
          };
        };
        profile: Pick<
          FeedTasteProfile,
          | 'interestPrompt'
          | 'labelWeights'
          | 'authorWeights'
          | 'kindWeights'
          | 'sourceWeights'
          | 'learnedLabels'
          | 'learnedAuthors'
          | 'learnedKinds'
          | 'learnedKeywords'
        > & {
          sourceStats: Record<string, FeedSourceStat>;
        };
        vote: -1 | 0 | 1;
        expectedScore: number;
        expectedReasonsContain: string[];
      }[];
    };
  };
  autoSummarizeBatch: {
    sourceKeySupportsComments: { sourceKey: string; expected: boolean }[];
    toggleBatchAutoSummarize: {
      name: string;
      enabled: boolean;
      selectedSources: string[];
      allKnownKeys: string[];
      targetKeys: string[];
      nextOn: boolean;
      expected: { enabled: boolean; sources: string[] };
    }[];
  };
  shortMediaLinks: {
    parseLink: {
      name: string;
      input: string;
      expected: { host: string; label: string; code: string; canonicalUrl: string } | null;
    }[];
    isDestructiveUrl: {
      name: string;
      input: string;
      expected: boolean;
    }[];
    isHostedUrl: { input: string; expected: boolean }[];
    extractFromDocs: {
      name: string;
      doc: JSONNode;
      extraTexts: string[];
      expectedCanonicalUrls: string[];
    }[];
  };
}

function makeNoteCard(opts: {
  id?: string;
  title: string;
  body: string;
  inCodeBlock?: boolean;
  hasPhotoNode?: boolean;
  createdAt?: number;
  pinned?: boolean;
  feed?: CardFeedSource;
}): NoteCard {
  const nodes: JSONNode[] = [];
  if (opts.hasPhotoNode) {
    nodes.push({ type: 'photo', attrs: { id: 'photo-vec-1' } });
  }
  nodes.push({
    type: opts.inCodeBlock ? 'codeBlock' : 'paragraph',
    content: opts.body ? [{ type: 'text', text: opts.body }] : [],
  });
  return {
    id: opts.id ?? 'card-vec-1',
    vaultId: 'v-feed',
    type: 'note',
    title: opts.title,
    content: { type: 'doc', content: nodes },
    tags: [],
    createdAt: opts.createdAt ?? 1_700_000_000_000,
    updatedAt: opts.createdAt ?? 1_700_000_000_000,
    deleted: false,
    seq: 1,
    ...(opts.pinned ? { pinned: true } : {}),
    ...(opts.feed ? { feed: opts.feed } : {}),
  };
}

describe('spec/vectors/feeds-wave-b.json cross-platform golden vectors', () => {
  it('uses schema version 1', () => {
    expect(vectors.$schemaVersion).toBe(1);
  });

  describe('sensitiveSources', () => {
    for (const c of vectors.sensitiveSources.normalize) {
      it(`normalize: ${c.name}`, () => {
        expect(normalizeSensitiveSources(c.input)).toEqual(c.expected);
      });
    }

    for (const c of vectors.sensitiveSources.toggle) {
      it(`toggle: ${c.name}`, () => {
        expect(toggleSensitiveSource(c.current, c.sourceKey)).toEqual(c.expected);
      });
    }

    for (const c of vectors.sensitiveSources.isSourceKeySensitive) {
      it(`isSourceKeySensitive: ${c.name}`, () => {
        expect(isFeedSourceKeySensitive(c.sourceKey, { enabled: true, sensitiveSources: c.sensitiveSources })).toBe(
          c.expected,
        );
      });
    }

    for (const c of vectors.sensitiveSources.isCardSensitive) {
      it(`isCardSensitive: ${c.name}`, () => {
        const feed: CardFeedSource | null = c.feed
          ? {
              platform: c.feed.platform,
              ...(c.feed.url !== null ? { url: c.feed.url } : {}),
              ...(c.feed.source !== null ? { source: c.feed.source } : {}),
              ...(c.feed.pttBoard !== null ? { pttBoard: c.feed.pttBoard } : {}),
              ...(c.feed.dcardForum !== null ? { dcardForum: c.feed.dcardForum } : {}),
            }
          : null;
        expect(isFeedCardSensitive(feed, { enabled: true, sensitiveSources: c.sensitiveSources })).toBe(c.expected);
      });
    }
  });

  describe('zeroAiRanking', () => {
    for (const c of vectors.zeroAiRanking.rawEngagementWithImpressions) {
      it(`computeRawEngagement: ${c.name}`, () => {
        const feed: CardFeedSource = {
          platform: c.feed.platform,
          ...(c.feed.dcardForum !== null ? { dcardForum: c.feed.dcardForum } : {}),
          ...(c.feed.dcardLikeCount !== null ? { dcardLikeCount: c.feed.dcardLikeCount } : {}),
          ...(c.feed.dcardCommentCount !== null ? { dcardCommentCount: c.feed.dcardCommentCount } : {}),
          ...(c.feed.dcardCollectionCount !== null ? { dcardCollectionCount: c.feed.dcardCollectionCount } : {}),
          ...(c.feed.dcardImpressions !== null ? { dcardImpressions: c.feed.dcardImpressions } : {}),
        };
        const actual = computeRawEngagement(feed);
        if (c.expected === null) {
          expect(actual).toBeNull();
        } else {
          expect(actual).not.toBeNull();
          expect(Math.abs(actual! - c.expected)).toBeLessThanOrEqual(c.tolerance);
        }
      });
    }

    for (const c of vectors.zeroAiRanking.inferDeterministicFeedKind) {
      it(`inferDeterministicFeedKind: ${c.name}`, () => {
        const feed: CardFeedSource | undefined = c.hasFeed
          ? {
              platform: 'dcard',
              ...(c.images.length ? { images: c.images } : {}),
              ...(c.dcardCommentCount !== null ? { dcardCommentCount: c.dcardCommentCount } : {}),
              ...(c.pttCommentCount !== null ? { pttCommentCount: c.pttCommentCount } : {}),
            }
          : undefined;
        const card = makeNoteCard({
          title: c.title,
          body: c.body.repeat(c.bodyRepeatCount),
          inCodeBlock: c.inCodeBlock,
          hasPhotoNode: c.hasPhotoNode,
          feed,
        });
        expect(inferDeterministicFeedKind(card) ?? null).toBe(c.expectedKind);
      });
    }

    for (const c of vectors.zeroAiRanking.inferDeterministicFeedLabels) {
      it(`inferDeterministicFeedLabels: ${c.name}`, () => {
        const card = makeNoteCard({
          title: 'Dcard post',
          body: 'Body',
          feed: { platform: 'dcard', ...(c.dcardTopics.length ? { dcardTopics: c.dcardTopics } : {}) },
        });
        expect(inferDeterministicFeedLabels(card)).toEqual(c.expectedLabels);
      });
    }

    for (const c of vectors.zeroAiRanking.effectiveFeedCardSignals) {
      it(`effectiveFeedCardSignals: ${c.name}`, () => {
        const card = makeNoteCard({
          title: c.title,
          body: c.body,
          feed: { platform: 'dcard', dcardTopics: c.dcardTopics },
        });
        const ai = c.ai
          ? ({
              labels: c.ai.labels,
              ...(c.ai.kind !== null ? { kind: c.ai.kind } : {}),
            } as Pick<FeedCardAi, 'labels' | 'kind'>)
          : null;
        const actual = effectiveFeedCardSignals(card, ai);
        expect(actual.kind ?? null).toBe(c.expectedKind);
        expect(actual.labels).toEqual(c.expectedLabels);
      });
    }

    const nowMs = Date.parse(vectors.zeroAiRanking.scoreFeedCardZeroAi.nowIso);
    for (const c of vectors.zeroAiRanking.scoreFeedCardZeroAi.cases) {
      it(`scoreFeedCard (zero-AI): ${c.name}`, () => {
        const createdAt = nowMs - c.card.ageHours * 3_600_000;
        const card = makeNoteCard({
          id: c.card.id,
          title: c.card.title,
          body: c.card.body.repeat(c.card.bodyRepeatCount),
          createdAt,
          pinned: c.card.pinned,
          feed: {
            platform: c.card.feed.platform,
            ...(c.card.feed.url !== null ? { url: c.card.feed.url } : {}),
            ...(c.card.feed.source !== null ? { source: c.card.feed.source } : {}),
            ...(c.card.feed.author !== null ? { author: c.card.feed.author } : {}),
            ...(c.card.feed.dcardForum !== null ? { dcardForum: c.card.feed.dcardForum } : {}),
            ...(c.card.feed.dcardLikeCount !== null ? { dcardLikeCount: c.card.feed.dcardLikeCount } : {}),
            ...(c.card.feed.dcardCommentCount !== null ? { dcardCommentCount: c.card.feed.dcardCommentCount } : {}),
            ...(c.card.feed.dcardCollectionCount !== null ? { dcardCollectionCount: c.card.feed.dcardCollectionCount } : {}),
            ...(c.card.feed.dcardImpressions !== null ? { dcardImpressions: c.card.feed.dcardImpressions } : {}),
            ...(c.card.feed.dcardTopics.length ? { dcardTopics: c.card.feed.dcardTopics } : {}),
          },
        });
        const profile: FeedTasteProfile = {
          ...DEFAULT_FEED_TASTE_PROFILE,
          ...c.profile,
          serendipity: 0,
        };
        const scored = scoreFeedCard(card, undefined, profile, c.vote, nowMs);
        expect(scored.score).toBe(c.expectedScore);
        const reasonTexts = scored.reasons.map((r) => r.text);
        for (const reason of c.expectedReasonsContain) {
          expect(reasonTexts).toContain(reason);
        }
      });
    }
  });

  describe('autoSummarizeBatch', () => {
    for (const c of vectors.autoSummarizeBatch.sourceKeySupportsComments) {
      it(`sourceKeySupportsComments("${c.sourceKey}") === ${c.expected}`, () => {
        expect(sourceKeySupportsComments(c.sourceKey)).toBe(c.expected);
      });
    }

    for (const c of vectors.autoSummarizeBatch.toggleBatchAutoSummarize) {
      it(`toggleBatchAutoSummarize: ${c.name}`, () => {
        expect(
          toggleBatchAutoSummarize(c.enabled, c.selectedSources, c.allKnownKeys, c.targetKeys, c.nextOn),
        ).toEqual(c.expected);
      });
    }
  });

  describe('shortMediaLinks', () => {
    for (const c of vectors.shortMediaLinks.parseLink) {
      it(`parseShortMediaLink: ${c.name}`, () => {
        expect(parseShortMediaLink(c.input)).toEqual(c.expected);
      });
    }

    for (const c of vectors.shortMediaLinks.isDestructiveUrl) {
      it(`isShortMediaDestructiveUrl: ${c.name}`, () => {
        expect(isShortMediaDestructiveUrl(c.input)).toBe(c.expected);
      });
    }

    for (const c of vectors.shortMediaLinks.isHostedUrl) {
      it(`isShortMediaHostedUrl("${c.input}") === ${c.expected}`, () => {
        expect(isShortMediaHostedUrl(c.input)).toBe(c.expected);
      });
    }

    for (const c of vectors.shortMediaLinks.extractFromDocs) {
      it(`extractShortMediaLinksFromDocs: ${c.name}`, () => {
        const extracted = extractShortMediaLinksFromDocs([c.doc], 12, c.extraTexts).map((l) => l.canonicalUrl);
        expect(extracted).toEqual(c.expectedCanonicalUrls);
      });
    }
  });
});
