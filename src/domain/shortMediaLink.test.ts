import { describe, expect, it } from 'vitest';
import { splitLinks } from './content';
import { canonicalFeedImageUrl, resolveInlineImageUrl } from './feedDisplay';
import {
  buildDatePasswordCandidates,
  extractShortMediaLinksFromDocs,
  formatTaipeiMmdd,
  isShortMediaDestructiveUrl,
  isShortMediaHostedUrl,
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

  it('supports drrop.cc and oktw.cc share links while strictly rejecting delete/management URLs', () => {
    expect(parseShortMediaLink('https://drrop.cc/v/AbCd123')).toEqual({
      host: 'drrop.cc',
      label: 'drrop.cc',
      code: 'AbCd123',
      canonicalUrl: 'https://drrop.cc/v/AbCd123',
    });
    expect(parseShortMediaLink('https://www.drrop.cc/l/Short99，')).toEqual({
      host: 'drrop.cc',
      label: 'drrop.cc',
      code: 'Short99',
      canonicalUrl: 'https://drrop.cc/l/Short99',
    });
    expect(parseShortMediaLink('https://drrop.cc/DirectCode1')).toEqual({
      host: 'drrop.cc',
      label: 'drrop.cc',
      code: 'DirectCode1',
      canonicalUrl: 'https://drrop.cc/DirectCode1',
    });
    expect(parseShortMediaLink('https://oktw.cc/OkDemo1')).toEqual({
      host: 'oktw.cc',
      label: 'oktw.cc',
      code: 'OkDemo1',
      canonicalUrl: 'https://oktw.cc/OkDemo1',
    });
    expect(parseShortMediaLink('http://www.oktw.cc/Ok_99）')).toEqual({
      host: 'oktw.cc',
      label: 'oktw.cc',
      code: 'Ok_99',
      canonicalUrl: 'https://oktw.cc/Ok_99',
    });

    // CRITICAL: never match drrop.cc delete token links (/d/<token>) or management/admin routes on either host.
    expect(parseShortMediaLink('https://drrop.cc/d/SecretDeleteToken')).toBeNull();
    expect(parseShortMediaLink('https://drrop.cc/D/SecretDeleteToken')).toBeNull();
    expect(parseShortMediaLink('https://drrop.cc//d/SecretDeleteToken')).toBeNull();
    expect(parseShortMediaLink('https://drrop.cc/d%2fSecretDeleteToken')).toBeNull();
    expect(parseShortMediaLink('https://drrop.cc/d/SecretDeleteToken/')).toBeNull();
    expect(parseShortMediaLink('https://drrop.cc./d/SecretDeleteToken')).toBeNull();
    expect(parseShortMediaLink('https://drrop.cc/v/AbCd123?action=delete')).toBeNull();
    expect(parseShortMediaLink('https://drrop.cc/v/AbCd123?delete=1')).toBeNull();
    expect(parseShortMediaLink('https://drrop.cc/delete/Abc123')).toBeNull();
    expect(parseShortMediaLink('https://drrop.cc/v/login')).toBeNull();
    expect(parseShortMediaLink('https://drrop.cc/v/remove')).toBeNull();
    expect(parseShortMediaLink('https://drrop.cc/v/photo.jpg')).toBeNull();
    expect(parseShortMediaLink('https://drrop.cc/manage')).toBeNull();
    expect(parseShortMediaLink('https://drrop.cc/destroy')).toBeNull();
    expect(parseShortMediaLink('https://drrop.cc/abuse')).toBeNull();
    expect(parseShortMediaLink('https://oktw.cc/manage')).toBeNull();
    expect(parseShortMediaLink('https://oktw.cc/delete')).toBeNull();
    expect(parseShortMediaLink('https://oktw.cc/remove')).toBeNull();
    expect(parseShortMediaLink('https://oktw.cc/revoke')).toBeNull();
    expect(parseShortMediaLink('https://oktw.cc/settings')).toBeNull();
    expect(parseShortMediaLink('https://oktw.cc/admin')).toBeNull();
    expect(parseShortMediaLink('https://oktw.cc/m/ManageToken1')).toBeNull();
    expect(parseShortMediaLink('https://oktw.cc/OkDemo1?manage=1')).toBeNull();
    expect(parseShortMediaLink('https://oktw.cc/photo.jpg')).toBeNull();
    // Prototype-property hostnames & cross-scheme ports fail closed on client too.
    expect(parseShortMediaLink('https://constructor/AbCd123')).toBeNull();
    expect(parseShortMediaLink('https://toString/AbCd123')).toBeNull();
    expect(parseShortMediaLink('https://drrop.cc:80/v/AbCd123')).toBeNull();
    expect(parseShortMediaLink('http://oktw.cc:443/OkDemo1')).toBeNull();

    // Destructive URL detector catches path, encoded-slash, trailing-dot FQDN, and query variants.
    expect(isShortMediaDestructiveUrl('https://drrop.cc/d/SecretDeleteToken')).toBe(true);
    expect(isShortMediaDestructiveUrl('https://drrop.cc./d/SecretDeleteToken')).toBe(true);
    expect(isShortMediaDestructiveUrl('https://drrop.cc/d%2fSecretDeleteToken')).toBe(true);
    expect(isShortMediaDestructiveUrl('https://oktw.cc/manage/Token1')).toBe(true);
    expect(isShortMediaDestructiveUrl('https://oktw.cc/OkDemo1?action=delete')).toBe(true);
    expect(isShortMediaDestructiveUrl('https://drrop.cc/v/AbCd123')).toBe(false);
    expect(isShortMediaDestructiveUrl('https://oktw.cc/OkDemo1')).toBe(false);

    // Default-suppress: ALL hosted URLs & subdomains on drrop.cc and oktw.cc are suppressed from raw feed photos
    // (just like lurl.cc, myppt.cc, and risu.io) so site/OG link-card graphics never leak into posts!
    expect(isShortMediaHostedUrl('https://drrop.cc/v/AbCd123')).toBe(true);
    expect(isShortMediaHostedUrl('https://drrop.cc./v/AbCd123')).toBe(true);
    expect(isShortMediaHostedUrl('https://drrop.cc/images/og.png')).toBe(true);
    expect(isShortMediaHostedUrl('https://cdn.drrop.cc/images/photo1.jpg')).toBe(true);
    expect(isShortMediaHostedUrl('https://oktw.cc/OkDemo1')).toBe(true);
    expect(isShortMediaHostedUrl('https://oktw.cc/img/og.png')).toBe(true);
    expect(isShortMediaHostedUrl('https://oktw.cc/oktw-card.jpg')).toBe(true);
    expect(isShortMediaHostedUrl('https://oktw.cc/static/share.jpg')).toBe(true);
    expect(isShortMediaHostedUrl('https://i.oktw.cc/uploads/photo2.png')).toBe(true);
    expect(resolveInlineImageUrl('https://drrop.cc/v/AbCd123')).toBeNull();
    expect(resolveInlineImageUrl('https://oktw.cc/OkDemo1')).toBeNull();
    expect(resolveInlineImageUrl('https://oktw.cc/img/og.png')).toBeNull();
    expect(resolveInlineImageUrl('https://cdn.drrop.cc/images/photo1.jpg')).toBeNull();

    const extracted = extractShortMediaLinksFromDocs(
      [
        {
          type: 'doc',
          content: [
            {
              type: 'paragraph',
              content: [
                {
                  type: 'text',
                  text: 'See https://drrop.cc/v/AbCd123, https://oktw.cc/OkDemo1, ignore delete https://drrop.cc/d/DoNotTouch',
                },
              ],
            },
          ],
        },
      ],
      12,
    );
    expect(extracted.map((l) => l.canonicalUrl)).toEqual([
      'https://drrop.cc/v/AbCd123',
      'https://oktw.cc/OkDemo1',
    ]);
  });

  it('blocks percent-encoded, double-encoded, malformed, suffix, query-flag, hash, and raster-extension delete-URL bypasses', () => {
    const bypasses = [
      'https://drrop.cc/%64/SecretToken%ZZ',
      'https://drrop.cc/d%2fSecretToken%ZZ',
      'https://drrop.cc/%2564/SecretToken',
      'https://drrop.cc/d%252fSecretToken',
      'https://drrop.cc/d%5cSecretToken',
      'https://drrop.cc/delete.php?id=abc',
      'https://oktw.cc/del.php?t=abc',
      'https://drrop.cc/d.php?t=1',
      'https://drrop.cc/delete_file/abc',
      'https://drrop.cc/delete-item/abc',
      'https://drrop.cc/del_token/abc',
      'https://drrop.cc/d;v=1/SecretToken',
      'https://drrop.cc/v/AbCd123?action=%64elete',
      'https://drrop.cc/v/AbCd123?%64elete=1',
      'https://drrop.cc/v/AbCd123?delete',
      'https://drrop.cc/v/AbCd123?delete_token=xyz',
      'https://drrop.cc/v/AbCd123?del_key=xyz',
      'https://drrop.cc/v/AbCd123?do=delete',
      'https://drrop.cc/v/AbCd123?act=delete',
      'https://drrop.cc/v/AbCd123?method=delete',
      'https://drrop.cc/#/d/SecretToken',
      'https://drrop.cc/v/AbCd123#/delete/SecretToken',
      'https://drrop.cc/v/AbCd123#action=delete',
      'https://drrop.cc/delete。',
      'https://oktw.cc/delete)',
      'https://drrop.cc/d/SecretToken.jpg',
      'https://oktw.cc/delete/abc.png',
      'https://drrop.cc/v/abc.jpg?delete=1',
      'https://cdn.drrop.cc/d/SecretToken.jpg',
      'https://meee.com.tw/delete',
    ];
    for (const u of bypasses) {
      expect(isShortMediaDestructiveUrl(u), `expected destructive: ${u}`).toBe(true);
      expect(isShortMediaHostedUrl(u), `expected hosted-suppressed: ${u}`).toBe(true);
      expect(parseShortMediaLink(u), `expected unparsed: ${u}`).toBeNull();
      expect(resolveInlineImageUrl(u), `expected inline blocked: ${u}`).toBeNull();
    }

    // Mobile share hosts and drrop.cc/oktw.cc CDN subdomains are default-suppressed from raw feed photos/inline img.
    expect(isShortMediaHostedUrl('https://m.drrop.cc/v/AbCd123')).toBe(true);
    expect(isShortMediaHostedUrl('https://m.oktw.cc/OkDemo1')).toBe(true);
    expect(isShortMediaDestructiveUrl('https://drrop.cc/d_Ab12')).toBe(false);
    expect(isShortMediaDestructiveUrl('https://drrop.cc/del_9x')).toBe(false);
    expect(isShortMediaDestructiveUrl('https://oktw.cc/edition1')).toBe(false);
    expect(isShortMediaHostedUrl('https://cdn.drrop.cc/images/photo1.jpg')).toBe(true);
    expect(isShortMediaHostedUrl('https://i.oktw.cc/uploads/photo2.webp')).toBe(true);

    // Expanded trailing punctuation stripping (`》`, `}`, `”`, `…`).
    expect(parseShortMediaLink('https://drrop.cc/v/AbCd123》')?.canonicalUrl).toBe('https://drrop.cc/v/AbCd123');
    expect(parseShortMediaLink('https://oktw.cc/OkDemo1”')?.canonicalUrl).toBe('https://oktw.cc/OkDemo1');
    expect(parseShortMediaLink('https://drrop.cc/v/AbCd123}…')?.canonicalUrl).toBe('https://drrop.cc/v/AbCd123');

    // Percent-encoded site assets on exempted hosts and meee.com.tw homepage/reserved/multi-segment routes stay suppressed.
    expect(isShortMediaHostedUrl('https://ppt.cc/%69mages/og.jpg')).toBe(true);
    expect(isShortMediaHostedUrl('https://i.meee.com.tw/%6fg.png')).toBe(true);
    expect(isShortMediaHostedUrl('https://duk.tw/%61ssets/banner.png')).toBe(true);
    expect(isShortMediaHostedUrl('https://meee.com.tw/')).toBe(true);
    expect(isShortMediaHostedUrl('https://www.meee.com.tw/about')).toBe(true);
    expect(isShortMediaHostedUrl('https://meee.com.tw/upload')).toBe(true);
    expect(isShortMediaHostedUrl('https://meee.com.tw/foo/bar/baz')).toBe(true);
    // Direct single-segment image IDs and non-asset raster URLs remain allowed.
    expect(isShortMediaHostedUrl('https://meee.com.tw/AbCd123')).toBe(false);
    expect(isShortMediaHostedUrl('https://i.meee.com.tw/AbCd123.jpg')).toBe(false);
    expect(isShortMediaHostedUrl('https://ppt.cc/fAb12x@.jpg')).toBe(false);
  });

  it('supports liurl.cc and urlo.cc share links while refusing destructive routes and suppressing hosted assets', () => {
    expect(parseShortMediaLink('https://liurl.cc/LiDemo1')).toEqual({
      host: 'liurl.cc',
      label: 'liurl.cc',
      code: 'LiDemo1',
      canonicalUrl: 'https://liurl.cc/LiDemo1',
    });
    expect(parseShortMediaLink('https://www.liurl.cc/v/LiVid99')).toEqual({
      host: 'liurl.cc',
      label: 'liurl.cc',
      code: 'LiVid99',
      canonicalUrl: 'https://liurl.cc/v/LiVid99',
    });
    expect(parseShortMediaLink('https://urlo.cc/UrlDemo2')).toEqual({
      host: 'urlo.cc',
      label: 'urlo.cc',
      code: 'UrlDemo2',
      canonicalUrl: 'https://urlo.cc/UrlDemo2',
    });
    expect(parseShortMediaLink('http://www.urlo.cc/i/UrlPic8）')).toEqual({
      host: 'urlo.cc',
      label: 'urlo.cc',
      code: 'UrlPic8',
      canonicalUrl: 'https://urlo.cc/i/UrlPic8',
    });

    // Destructive routes fail closed on both hosts.
    for (const bad of [
      'https://liurl.cc/d/SecretDel1',
      'https://urlo.cc/d/SecretDel2',
      'https://liurl.cc/delete/Abc123',
      'https://urlo.cc/UrlDemo2?action=delete',
    ]) {
      expect(isShortMediaDestructiveUrl(bad)).toBe(true);
      expect(parseShortMediaLink(bad)).toBeNull();
    }

    // Hosted URLs & site link-card assets are default-suppressed from raw feed photos.
    expect(isShortMediaHostedUrl('https://liurl.cc/img/og.png')).toBe(true);
    expect(isShortMediaHostedUrl('https://cdn.liurl.cc/share.jpg')).toBe(true);
    expect(isShortMediaHostedUrl('https://urlo.cc/assets/card.png')).toBe(true);
    expect(resolveInlineImageUrl('https://liurl.cc/LiDemo1')).toBeNull();
    expect(resolveInlineImageUrl('https://urlo.cc/UrlDemo2')).toBeNull();
  });
});
