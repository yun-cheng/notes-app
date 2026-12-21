import { describe, expect, it } from 'vitest';
import { resolveInlineImageUrl, splitInlineLines, stripImageUrlsFromExcerpt } from './FeedReaderBody';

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

  it('rejects non-image web pages, unsafe schemes, and private/localhost image hosts', () => {
    expect(resolveInlineImageUrl('https://www.ptt.cc/bbs/Stock/M.1700000001.A.111.html')).toBeNull();
    expect(resolveInlineImageUrl('javascript:alert(1)')).toBeNull();
    expect(resolveInlineImageUrl('data:image/svg+xml,<svg/>')).toBeNull();
    expect(resolveInlineImageUrl('http://example.com/plain-page')).toBeNull();
    expect(resolveInlineImageUrl('http://127.0.0.1/secret.jpg')).toBeNull();
    expect(resolveInlineImageUrl('https://10.0.0.5/internal.png')).toBeNull();
    expect(resolveInlineImageUrl('https://localhost/local.webp')).toBeNull();
    expect(resolveInlineImageUrl('https://[fc00::1]/ula.jpg')).toBeNull();
  });
});

describe('splitInlineLines', () => {
  it('splits literal LF and CRLF newlines inside text nodes', () => {
    expect(splitInlineLines([{ type: 'text', text: 'Line 1\nLine 2\r\nLine 3' }])).toEqual([
      [{ type: 'text', text: 'Line 1' }],
      [{ type: 'text', text: 'Line 2' }],
      [{ type: 'text', text: 'Line 3' }],
    ]);
    expect(splitInlineLines([{ type: 'text', text: 'Single line' }])).toEqual([
      [{ type: 'text', text: 'Single line' }],
    ]);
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
