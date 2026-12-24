import { describe, expect, it } from 'vitest';
import { splitLinks } from './content';
import { canonicalFeedImageUrl, resolveInlineImageUrl } from './feedDisplay';
import {
  buildDatePasswordCandidates,
  extractShortMediaLinksFromDocs,
  formatTaipeiMmdd,
  isShortMediaLinkUrl,
  parseShortMediaLink,
} from './shortMediaLink';

describe('shortMediaLink', () => {
  it('parses valid lurl.cc and myppt.cc share links and strips trailing CJK punctuation', () => {
    expect(parseShortMediaLink('https://lurl.cc/AbCd1')).toEqual({
      host: 'lurl.cc',
      label: 'lurl.cc',
      code: 'AbCd1',
      canonicalUrl: 'https://lurl.cc/AbCd1',
    });
    expect(parseShortMediaLink('http://www.lurl.cc/Demo_01，')).toEqual({
      host: 'lurl.cc',
      label: 'lurl.cc',
      code: 'Demo_01',
      canonicalUrl: 'https://lurl.cc/Demo_01',
    });
    expect(parseShortMediaLink('https://myppt.cc/XyZ99）')).toEqual({
      host: 'myppt.cc',
      label: 'myppt.cc',
      code: 'XyZ99',
      canonicalUrl: 'https://myppt.cc/XyZ99',
    });
    expect(isShortMediaLinkUrl('https://www.myppt.cc/Test02')).toBe(true);
  });

  it('rejects reserved routes, direct raster images, credentials, non-standard ports, and other hosts', () => {
    expect(parseShortMediaLink('https://lurl.cc/')).toBeNull();
    expect(parseShortMediaLink('https://lurl.cc/upload')).toBeNull();
    expect(parseShortMediaLink('https://myppt.cc/login')).toBeNull();
    expect(parseShortMediaLink('https://lurl.cc/photo.jpg')).toBeNull();
    expect(parseShortMediaLink('https://lurl.cc/a/b')).toBeNull();
    expect(parseShortMediaLink('https://user:pass@lurl.cc/AbCd1')).toBeNull();
    expect(parseShortMediaLink('https://lurl.cc:8443/AbCd1')).toBeNull();
    expect(parseShortMediaLink('https://evil.example/AbCd1')).toBeNull();
    expect(parseShortMediaLink('javascript:alert(1)')).toBeNull();
  });

  it('computes Taiwan (UTC+8) MMDD password candidates accurately across UTC midnight', () => {
    // 2026-12-20T18:00:00Z is 2026-12-21 02:00 in Asia/Taipei -> 1221
    const dec21Taipei = Date.UTC(2026, 11, 20, 18, 0, 0);
    const dec19Taipei = Date.UTC(2026, 11, 19, 4, 0, 0);
    expect(formatTaipeiMmdd(dec21Taipei)).toBe('1221');
    expect(buildDatePasswordCandidates({ postCreatedAt: dec19Taipei, now: dec21Taipei })).toEqual(['1219', '1221', '1220']);
    // When post date matches today, includes yesterday as a fallback candidate
    expect(buildDatePasswordCandidates({ postCreatedAt: dec21Taipei, now: dec21Taipei })).toEqual(['1221', '1220']);
    expect(buildDatePasswordCandidates({ now: dec21Taipei })).toEqual(['1221', '1220']);
  });

  it('extracts unique lurl.cc and myppt.cc links from personal notes & multi-page ProseMirror docs while skipping code blocks', () => {
    const doc1 = {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'Check https://lurl.cc/Note01 and ' },
            {
              type: 'text',
              text: 'this video',
              marks: [{ type: 'link', attrs: { href: 'https://myppt.cc/Vid02' } }],
            },
          ],
        },
        {
          type: 'codeBlock',
          content: [{ type: 'text', text: 'https://lurl.cc/InCode99' }],
        },
      ],
    };
    const doc2 = {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [{ type: 'text', text: 'Duplicate https://lurl.cc/Note01 plus https://myppt.cc/Page2A' }],
        },
      ],
    };
    const links = extractShortMediaLinksFromDocs([doc1, doc2], 12, ['Watch https://lurl.cc/TodoTitle1']);
    expect(links.map((l) => l.canonicalUrl)).toEqual([
      'https://lurl.cc/TodoTitle1',
      'https://lurl.cc/Note01',
      'https://myppt.cc/Vid02',
      'https://myppt.cc/Page2A',
    ]);
  });

  it('keeps CJK punctuation and password hints separate in splitLinks', () => {
    expect(splitLinks('分享圖片 https://lurl.cc/Demo01，密碼1221')).toEqual([
      { text: '分享圖片 ' },
      { text: 'https://lurl.cc/Demo01', href: 'https://lurl.cc/Demo01' },
      { text: '，密碼1221' },
    ]);
  });

  it('never treats lurl.cc or myppt.cc share pages as direct inline images even if listed in feed.images', () => {
    const pollutedFeedImages = new Set(['https://lurl.cc/Demo01', 'https://myppt.cc/Demo02']);
    expect(resolveInlineImageUrl('https://lurl.cc/Demo01', pollutedFeedImages)).toBeNull();
    expect(resolveInlineImageUrl('https://myppt.cc/Demo02', pollutedFeedImages)).toBeNull();
    expect(canonicalFeedImageUrl('https://lurl.cc/Demo01', pollutedFeedImages)).toBeNull();
    expect(canonicalFeedImageUrl('https://myppt.cc/Demo02', pollutedFeedImages)).toBeNull();
  });

  it('supports ppt.cc, duk.tw, risu.io, and meee.com.tw album/video shares while preserving single-image meee.com.tw inline links', () => {
    expect(parseShortMediaLink('https://ppt.cc/fAbC12x')).toEqual({
      host: 'ppt.cc',
      label: 'ppt.cc',
      code: 'fAbC12x',
      canonicalUrl: 'https://ppt.cc/fAbC12x',
    });
    expect(parseShortMediaLink('https://duk.tw/Abc987')).toEqual({
      host: 'duk.tw',
      label: 'duk.tw',
      code: 'Abc987',
      canonicalUrl: 'https://duk.tw/Abc987',
    });
    expect(parseShortMediaLink('https://risu.io/XyZ123')).toEqual({
      host: 'risu.io',
      label: 'risu.io',
      code: 'XyZ123',
      canonicalUrl: 'https://risu.io/XyZ123',
    });
    expect(parseShortMediaLink('https://meee.com.tw/album/DemoAlb1')).toEqual({
      host: 'meee.com.tw',
      label: 'meee.com.tw',
      code: 'DemoAlb1',
      canonicalUrl: 'https://meee.com.tw/album/DemoAlb1',
    });
    expect(parseShortMediaLink('https://meee.com.tw/v/DemoVid1')).toEqual({
      host: 'meee.com.tw',
      label: 'meee.com.tw',
      code: 'DemoVid1',
      canonicalUrl: 'https://meee.com.tw/v/DemoVid1',
    });
    // Single-segment meee.com.tw/<id> stays a direct PTT-style inline image link.
    expect(parseShortMediaLink('https://meee.com.tw/XyZ987')).toBeNull();
    expect(resolveInlineImageUrl('https://meee.com.tw/XyZ987')).toBe('https://i.meee.com.tw/XyZ987.jpg');

    // Direct ppt.cc raster images (`<id>@.jpg`) stay inline; non-raster share pages & site assets stay suppressed.
    expect(parseShortMediaLink('https://ppt.cc/fAbC12x@.jpg')).toBeNull();
    expect(resolveInlineImageUrl('https://ppt.cc/fAbC12x@.jpg')).toBe('https://ppt.cc/fAbC12x@.jpg');
    expect(resolveInlineImageUrl('https://ppt.cc/fAbC12x')).toBeNull();
    expect(resolveInlineImageUrl('https://ppt.cc/images/og.png')).toBeNull();
  });
});
