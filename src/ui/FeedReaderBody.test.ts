import { describe, expect, it } from 'vitest';
import { resolveInlineImageUrl, stripImageUrlsFromExcerpt } from './FeedReaderBody';

describe('resolveInlineImageUrl', () => {
  it('normalizes direct image links and Imgur / meee.com.tw pages to HTTPS', () => {
    expect(resolveInlineImageUrl('https://i.imgur.com/AbCd123.jpg')).toBe('https://i.imgur.com/AbCd123.jpg');
    expect(resolveInlineImageUrl('http://imgur.com/AbCd123')).toBe('https://i.imgur.com/AbCd123.jpg');
    expect(resolveInlineImageUrl('https://meee.com.tw/XyZ987')).toBe('https://i.meee.com.tw/XyZ987.jpg');
    expect(resolveInlineImageUrl('https://cdn.example.com/photo.webp?w=1200')).toBe(
      'https://cdn.example.com/photo.webp?w=1200',
    );
  });

  it('recognizes known Dcard/X CDN hosts and feed enclosure URLs', () => {
    expect(resolveInlineImageUrl('https://megapx-assets.dcard.tw/images/abc123/full.jpeg')).toBe(
      'https://megapx-assets.dcard.tw/images/abc123/full.jpeg',
    );
    expect(resolveInlineImageUrl('https://pbs.twimg.com/media/Fx12345?format=jpg')).toBe(
      'https://pbs.twimg.com/media/Fx12345?format=jpg',
    );
    const known = new Set(['https://media.example.org/enclosure/42']);
    expect(resolveInlineImageUrl('https://media.example.org/enclosure/42', known)).toBe(
      'https://media.example.org/enclosure/42',
    );
  });

  it('strips trailing full-width CJK punctuation from inline image URLs', () => {
    expect(resolveInlineImageUrl('https://i.imgur.com/AbCd123.jpg。')).toBe('https://i.imgur.com/AbCd123.jpg');
    expect(resolveInlineImageUrl('https://i.imgur.com/AbCd123.jpg）')).toBe('https://i.imgur.com/AbCd123.jpg');
    expect(resolveInlineImageUrl('https://imgur.com/AbCd123，')).toBe('https://i.imgur.com/AbCd123.jpg');
  });

  it('rejects non-image web pages and unsafe schemes', () => {
    expect(resolveInlineImageUrl('https://www.ptt.cc/bbs/Stock/M.1700000001.A.111.html')).toBeNull();
    expect(resolveInlineImageUrl('javascript:alert(1)')).toBeNull();
    expect(resolveInlineImageUrl('data:image/svg+xml,<svg/>')).toBeNull();
    expect(resolveInlineImageUrl('http://example.com/plain-page')).toBeNull();
  });
});

describe('stripImageUrlsFromExcerpt', () => {
  it('removes raw image URLs while preserving prose and non-image links', () => {
    const raw =
      'Opening remark https://i.imgur.com/AbCd123.jpg middle text https://www.ptt.cc/bbs/Stock/index.html closing https://meee.com.tw/XyZ987';
    expect(stripImageUrlsFromExcerpt(raw)).toBe(
      'Opening remark middle text https://www.ptt.cc/bbs/Stock/index.html closing',
    );
  });

  it('also removes URLs listed in feedImages', () => {
    const raw = 'Chart below https://media.example.org/enclosure/42 looks bullish.';
    expect(stripImageUrlsFromExcerpt(raw, ['https://media.example.org/enclosure/42'])).toBe(
      'Chart below looks bullish.',
    );
  });
});
