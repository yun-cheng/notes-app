import { describe, expect, it } from 'vitest';
import { isFeedQuickCategoryActive, isFeedQuickTopicActive } from '../ui/feedQuickFilter';
import {
  formatFeedCategoryFilterLabel,
  matchesFeedCategoryFilter,
  matchesFeedGenderFilter,
  matchesFeedTopicFilter,
  normalizeFeedGenderFilter,
  normalizeFeedTopic,
} from './feedFilters';
import { EMPTY_DOC } from './types';

describe('board-scoped feed category filtering', () => {
  it('treats Stock › 新聞 as strictly distinct from Gossiping › 新聞', () => {
    const stockNews = { category: '新聞', sourceKey: 'ptt:stock' };
    expect(matchesFeedCategoryFilter(stockNews, '新聞', 'ptt:stock')).toBe(true);
    expect(matchesFeedCategoryFilter(stockNews, '新聞', 'ptt:gossiping')).toBe(false);
    expect(matchesFeedCategoryFilter(stockNews, '問卦', 'ptt:stock')).toBe(false);

    expect(isFeedQuickCategoryActive(stockNews, '新聞', 'ptt:stock')).toBe(true);
    expect(isFeedQuickCategoryActive(stockNews, '新聞', 'ptt:gossiping')).toBe(false);
  });

  it('formats scoped category chip labels cleanly across multi-board and single-board spaces', () => {
    expect(formatFeedCategoryFilterLabel({ category: '新聞', sourceKey: 'ptt:stock' }, 'PTT')).toBe('Stock › 新聞');
    expect(formatFeedCategoryFilterLabel({ category: '新聞', sourceKey: 'ptt:stock' }, 'Daily News')).toBe('PTT Stock › 新聞');
    expect(formatFeedCategoryFilterLabel({ category: '新聞', sourceKey: 'ptt:stock' }, 'PTT Stock')).toBe('新聞');
    expect(formatFeedCategoryFilterLabel({ category: '新聞', sourceKey: 'ptt:stock' }, 'Stock')).toBe('新聞');
  });
});

describe('Dcard #topic tag filtering in Feeds page', () => {
  it('sanitizes topic strings and rejects path traversal characters', () => {
    expect(normalizeFeedTopic('#外商面試')).toBe('外商面試');
    expect(normalizeFeedTopic('＃系統設計 ')).toBe('系統設計');
    expect(normalizeFeedTopic('..')).toBe('');
    expect(normalizeFeedTopic('foo/bar')).toBe('');
    expect(normalizeFeedTopic('foo\\bar')).toBe('');
  });

  it('matches native dcardTopics case-insensitively and #tag mentions in title/content', () => {
    const cardWithTopic = {
      title: '外商面試經驗',
      content: EMPTY_DOC,
      feed: { platform: 'dcard' as const, dcardTopics: ['外商面試', 'LeetCode'] },
    };
    const cardWithHashtagInTitle = {
      title: '聊聊 #LeetCode 刷題策略',
      content: EMPTY_DOC,
      feed: { platform: 'dcard' as const },
    };
    const unrelatedCard = {
      title: '早餐吃什麼',
      content: EMPTY_DOC,
      feed: { platform: 'dcard' as const, dcardTopics: ['美食'] },
    };

    const urlFragmentCard = {
      title: 'See https://example.com/#aim and #airbnb review',
      content: EMPTY_DOC,
      feed: { platform: 'dcard' as const },
    };

    expect(isFeedQuickTopicActive('leetcode', '#LeetCode')).toBe(true);
    expect(matchesFeedTopicFilter('外商面試', cardWithTopic)).toBe(true);
    expect(matchesFeedTopicFilter('leetcode', cardWithTopic)).toBe(true);
    expect(matchesFeedTopicFilter('leetcode', cardWithHashtagInTitle)).toBe(true);
    expect(matchesFeedTopicFilter('外商面試', unrelatedCard)).toBe(false);
    expect(matchesFeedTopicFilter('ai', urlFragmentCard)).toBe(false);
  });
});

describe('Dcard author gender filtering', () => {
  it('normalizes URL query values and filters M / F / other posts accurately', () => {
    expect(normalizeFeedGenderFilter('M')).toBe('M');
    expect(normalizeFeedGenderFilter('f')).toBe('F');
    expect(normalizeFeedGenderFilter('D')).toBe('other');
    expect(normalizeFeedGenderFilter('other')).toBe('other');
    expect(normalizeFeedGenderFilter('invalid')).toBe('');

    const malePost = { feed: { platform: 'dcard' as const, dcardAuthorGender: 'M' as const } };
    const femalePost = { feed: { platform: 'dcard' as const, dcardAuthorGender: 'F' as const } };
    const neutralPost = { feed: { platform: 'dcard' as const, dcardAuthorGender: 'D' as const } };
    const unspecifiedPost = { feed: { platform: 'dcard' as const } };
    const pttPost = { feed: { platform: 'ptt' as const } };

    expect(matchesFeedGenderFilter('', malePost)).toBe(true);
    expect(matchesFeedGenderFilter('M', malePost)).toBe(true);
    expect(matchesFeedGenderFilter('M', femalePost)).toBe(false);
    expect(matchesFeedGenderFilter('M', pttPost)).toBe(false);
    expect(matchesFeedGenderFilter('F', femalePost)).toBe(true);
    expect(matchesFeedGenderFilter('F', malePost)).toBe(false);
    expect(matchesFeedGenderFilter('other', neutralPost)).toBe(true);
    expect(matchesFeedGenderFilter('other', unspecifiedPost)).toBe(true);
    expect(matchesFeedGenderFilter('other', malePost)).toBe(false);
  });
});
