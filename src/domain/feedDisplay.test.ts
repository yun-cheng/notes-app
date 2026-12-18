import { describe, expect, it } from 'vitest';
import { formatFeedAuthor, formatFeedHeader, formatFeedSourceLabel, isFeedSourceRedundant } from './feedDisplay';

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
      sourceLabel: 'PTT Gossiping',
    });

    // Inside a multi-board "PTT" Space, keep the board name while stripping the redundant "PTT " prefix.
    expect(isFeedSourceRedundant(ptt, 'PTT')).toBe(false);
    expect(isFeedSourceRedundant(ptt, 'PTT Stock & Gossiping')).toBe(false);
    expect(formatFeedHeader(ptt, { currentSpaceName: 'PTT' })).toEqual({
      primary: 'opdev',
      primaryTitle: 'opdev (原PO)',
      destination: 'Gossiping',
      sourceLabel: 'PTT Gossiping',
    });

    expect(formatFeedHeader(ptt, { currentSpaceName: 'All News' })).toEqual({
      primary: 'opdev',
      primaryTitle: 'opdev (原PO)',
      destination: 'PTT Gossiping',
      sourceLabel: 'PTT Gossiping',
    });

    expect(formatFeedHeader(ptt, { currentSpaceName: 'PTT Gossiping', alwaysShowSource: true })).toEqual({
      primary: 'opdev',
      primaryTitle: 'opdev (原PO)',
      destination: 'PTT Gossiping',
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
      sourceLabel: 'Stratechery',
    });
  });
});
