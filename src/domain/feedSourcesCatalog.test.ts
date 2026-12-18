import { describe, expect, it } from 'vitest';
import {
  buildFeedSpacePayload,
  FEED_SOURCE_CATALOG,
  normalizeRedditSubreddit,
  suggestFeedSpaceName,
} from './feedSourcesCatalog';

describe('feedSourcesCatalog', () => {
  it('exposes direct and bridge feed source presets cleanly', () => {
    expect(FEED_SOURCE_CATALOG.some((s) => s.id === 'ptt' && s.group === 'direct')).toBe(true);
    expect(FEED_SOURCE_CATALOG.some((s) => s.id === 'ptt-live' && s.group === 'bridge')).toBe(true);
    expect(FEED_SOURCE_CATALOG.some((s) => s.id === 'reddit' && s.group === 'direct')).toBe(true);
  });

  it('normalizes Reddit subreddits and suggests clean space names', () => {
    expect(normalizeRedditSubreddit('LocalLLaMA')).toBe('LocalLLaMA');
    expect(normalizeRedditSubreddit('r/programming')).toBe('programming');
    expect(normalizeRedditSubreddit('/r/programming/')).toBe('programming');
    expect(normalizeRedditSubreddit('https://www.reddit.com/r/MachineLearning/new/')).toBe('MachineLearning');
    expect(normalizeRedditSubreddit('https://old.reddit.com/r/rust')).toBe('rust');
    expect(normalizeRedditSubreddit('https://m.reddit.com/r/typescript/')).toBe('typescript');
    expect(normalizeRedditSubreddit('https://evil.example/r/foo')).toBeNull();
    expect(normalizeRedditSubreddit('evil/r/foo')).toBeNull();
    expect(normalizeRedditSubreddit('foo/bar')).toBeNull();
    expect(normalizeRedditSubreddit('bad space!')).toBeNull();

    expect(suggestFeedSpaceName('ptt', { pttBoard: 'Stock' })).toBe('PTT Stock');
    expect(suggestFeedSpaceName('reddit', { subreddit: 'r/LocalLLaMA' })).toBe('r/LocalLLaMA');
    expect(suggestFeedSpaceName('youtube', { url: 'https://www.youtube.com/@3blue1brown' })).toBe('YouTube @3blue1brown');
    expect(suggestFeedSpaceName('youtube', { url: '@3blue1brown' })).toBe('YouTube @3blue1brown');
    expect(suggestFeedSpaceName('rss', { url: 'https://www.stratechery.com/feed/' })).toBe('stratechery.com');
    expect(suggestFeedSpaceName('instagram')).toBe('Instagram');
  });

  it('builds validated payloads for PTT, Reddit, RSS, and Push bridge spaces', () => {
    const ptt = buildFeedSpacePayload({
      presetId: 'ptt',
      pttBoard: 'https://www.ptt.cc/bbs/Soft_Job/index.html',
      minPush: 30,
      skipAnnouncements: true,
      titleTags: ['[情報]', '心得'],
      keywordsText: 'AI, 外商',
      authorsText: '@alice',
    });
    expect(ptt).toMatchObject({
      ok: true,
      spaceName: 'PTT Soft_Job',
      feed: {
        kind: 'rss',
        platform: 'ptt',
        pttBoard: 'Soft_Job',
        minPush: 30,
        skipAnnouncements: true,
        titleTags: ['情報', '心得'],
        keywords: ['AI', '外商'],
        authors: ['alice'],
        intervalMinutes: 30,
      },
    });

    const multiPtt = buildFeedSpacePayload({
      presetId: 'ptt',
      pttBoards: ['Gossiping', 'Stock', 'Soft_Job'],
    });
    expect(multiPtt.ok).toBe(true);
    if (multiPtt.ok) {
      expect(multiPtt.spaceName).toBe('PTT');
      expect(multiPtt.feeds.map((f) => f.pttBoard)).toEqual(['Gossiping', 'Stock', 'Soft_Job']);
    }

    const reddit = buildFeedSpacePayload({ presetId: 'reddit', subreddit: 'r/rust' });
    expect(reddit).toMatchObject({
      ok: true,
      spaceName: 'r/rust',
      feed: {
        kind: 'rss',
        platform: 'reddit',
        url: 'https://www.reddit.com/r/rust/.rss',
        title: 'r/rust',
        intervalMinutes: 30,
      },
    });

    const pttLive = buildFeedSpacePayload({ presetId: 'ptt-live', spaceName: 'PTT 盤中即時' });
    expect(pttLive).toMatchObject({
      ok: true,
      spaceName: 'PTT 盤中即時',
      feed: {
        kind: 'push',
        platform: 'ptt',
        title: 'PyPtt Real-Time Bridge',
      },
    });

    const ytHandle = buildFeedSpacePayload({ presetId: 'youtube', url: '@3blue1brown' });
    expect(ytHandle).toMatchObject({
      ok: true,
      spaceName: 'YouTube @3blue1brown',
      feed: {
        kind: 'rss',
        platform: 'youtube',
        url: 'https://www.youtube.com/@3blue1brown',
        intervalMinutes: 30,
      },
    });

    expect(buildFeedSpacePayload({ presetId: 'ptt', pttBoard: '' }).ok).toBe(false);
    expect(buildFeedSpacePayload({ presetId: 'ptt', pttBoard: 'not a valid board!' }).ok).toBe(false);
    expect(
      buildFeedSpacePayload({
        presetId: 'ptt',
        pttBoards: ['B1', 'B2', 'B3', 'B4', 'B5', 'B6', 'B7', 'B8', 'B9', 'B10', 'B11', 'B12'],
        pttBoard: 'B13',
      }).ok,
    ).toBe(false);
    expect(buildFeedSpacePayload({ presetId: 'rss', url: 'javascript:alert(1)' }).ok).toBe(false);
    expect(buildFeedSpacePayload({ presetId: 'rss', url: 'javascript:123' }).ok).toBe(false);
    expect(buildFeedSpacePayload({ presetId: 'rss', url: 'https://user:pass@example.com/feed' }).ok).toBe(false);
    expect(buildFeedSpacePayload({ presetId: 'rss', url: 'http://localhost/feed' }).ok).toBe(false);
    expect(buildFeedSpacePayload({ presetId: 'youtube', url: 'https://example.com/@notyoutube' }).ok).toBe(false);
  });
});
