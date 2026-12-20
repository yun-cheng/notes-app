import { describe, expect, it } from 'vitest';
import {
  formatFeedCategoryFilterLabel,
  isFeedQuickCategoryActive,
  matchesFeedCategoryFilter,
} from './feedQuickFilter';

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
