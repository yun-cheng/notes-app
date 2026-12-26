import { describe, expect, it } from 'vitest';
import {
  clearRememberedFeedPost,
  consumePendingFeedScrollRestore,
  getRememberedFeedPost,
  isVaultJournalPath,
  makeRestoredFeedPostState,
  rememberFeedPost,
  requestFeedScrollRestore,
  resetFeedSpaceSession,
  updateRememberedFeedPostScroll,
} from './feedSpaceSession';
import {
  extractFeedPreviewLinks,
  isPreviewableFeedLinkUrl,
  normalizeFeedLinkKey,
  resolveInlineImageUrl,
  splitInlineLines,
  stripImageUrlsFromExcerpt,
} from './FeedReaderBody';
import { canUnfurlFeedLinksForVault } from '../domain/privacyTiers';
import type { Vault } from '../domain/types';

describe('resolveInlineImageUrl', () => {
  it('normalizes direct image links and Imgur / meee.com.tw pages to HTTPS', () => {
    expect(resolveInlineImageUrl('https://i.imgur.com/AbCd123.jpg')).toBe('https://i.imgur.com/AbCd123.jpg');
    expect(resolveInlineImageUrl('http://imgur.com/AbCd123')).toBe('https://i.imgur.com/AbCd123.jpg');
    expect(resolveInlineImageUrl('https://meee.com.tw/XyZ987')).toBe('https://i.meee.com.tw/XyZ987.jpg');
    expect(resolveInlineImageUrl('https://cdn.example.com/photo.webp?w=1200')).toBe(
      'https://cdn.example.com/photo.webp?w=1200',
    );
  });

  it('recognizes known Dcard/X CDN hosts, normalizes bare Dcard megapx UUID links, and uses feed enclosure URLs', () => {
    expect(resolveInlineImageUrl('https://megapx-assets.dcard.tw/images/abc123/full.jpeg')).toBe(
      'https://megapx-assets.dcard.tw/images/abc123/full.jpeg',
    );
    // Bare Dcard megapx UUID without /full.jpeg suffix upgrades to /full.jpeg or matches exact feedImageSet variant.
    expect(
      resolveInlineImageUrl('https://megapx-assets.dcard.tw/images/f59a4724-e40d-4ee9-b4fd-87062dbfa076'),
    ).toBe('https://megapx-assets.dcard.tw/images/f59a4724-e40d-4ee9-b4fd-87062dbfa076/full.jpeg');
    const withOrigPng = new Set([
      'https://megapx-assets.dcard.tw/images/f59a4724-e40d-4ee9-b4fd-87062dbfa076/orig.png',
    ]);
    expect(
      resolveInlineImageUrl('https://megapx-assets.dcard.tw/images/f59a4724-e40d-4ee9-b4fd-87062dbfa076', withOrigPng),
    ).toBe('https://megapx-assets.dcard.tw/images/f59a4724-e40d-4ee9-b4fd-87062dbfa076/orig.png');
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

  it('also removes URLs listed in feedImages and bare Dcard megapx UUID image URLs', () => {
    const raw =
      'Chart below https://media.example.org/enclosure/42 and https://megapx-assets.dcard.tw/images/f59a4724-e40d-4ee9-b4fd-87062dbfa076 looks bullish.';
    expect(stripImageUrlsFromExcerpt(raw, ['https://media.example.org/enclosure/42'])).toBe(
      'Chart below and looks bullish.',
    );
  });
});

describe('feedSpaceSession', () => {
  it('remembers open feed post, post scrollTop, and pending feed scroll restore per account & vault', () => {
    resetFeedSpaceSession();
    rememberFeedPost('acc-1', 'v-dcard', {
      cardId: 'card-8',
      backgroundPath: '/journal?vault=v-dcard',
      feedScrollY: 840,
      postScrollTop: 0,
      anchorCardId: 'card-8',
      anchorTop: 120,
    });
    updateRememberedFeedPostScroll('acc-1', 'v-dcard', 'card-8', 310);
    expect(getRememberedFeedPost('acc-1', 'v-dcard')).toEqual({
      cardId: 'card-8',
      backgroundPath: '/journal?vault=v-dcard',
      feedScrollY: 840,
      postScrollTop: 310,
      anchorCardId: 'card-8',
      anchorTop: 120,
    });
    expect(getRememberedFeedPost('acc-2', 'v-dcard')).toBeUndefined();

    const restoredState = makeRestoredFeedPostState('/journal?vault=v-dcard&mode=stream');
    expect(restoredState.restoredFromSpaceSwitch).toBe(true);
    expect(restoredState.background?.pathname).toBe('/journal');
    expect(restoredState.background?.search).toBe('?vault=v-dcard&mode=stream');

    requestFeedScrollRestore('acc-1', '/journal?vault=v-dcard');
    expect(consumePendingFeedScrollRestore('acc-1', '/journal?vault=v-dcard')).toBe(true);
    expect(consumePendingFeedScrollRestore('acc-1', '/journal?vault=v-dcard')).toBe(false);

    clearRememberedFeedPost('acc-1', 'v-dcard');
    expect(getRememberedFeedPost('acc-1', 'v-dcard')).toBeUndefined();
    expect(isVaultJournalPath('/journal?vault=v-dcard', 'v-dcard')).toBe(true);
    expect(isVaultJournalPath('/journal?vault=v-dcard&mode=stream', 'v-dcard')).toBe(true);
    expect(isVaultJournalPath('/journal?feeds=1', 'v-dcard')).toBe(false);
    expect(isVaultJournalPath('/search?q=dcard', 'v-dcard')).toBe(false);
    expect(isVaultJournalPath('/journal?vault=v-dcard&archived=1', 'v-dcard')).toBe(false);
    resetFeedSpaceSession();
  });
});

describe('extractFeedPreviewLinks', () => {
  it('extracts ordinary public web links while skipping inline media, self-links, code blocks, duplicates, and private/non-default-port URLs', () => {
    const doc = {
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [
            { type: 'text', text: 'Read this article https://news.example.com/story/42 and ' },
            {
              type: 'text',
              text: 'GitHub repo',
              marks: [{ type: 'link', attrs: { href: 'https://github.com/org/repo#readme' } }],
            },
            // Duplicate of first URL differing only by www./scheme/trailing slash/fragment
            { type: 'text', text: ' again http://www.news.example.com/story/42/#top' },
          ],
        },
        {
          type: 'paragraph',
          content: [
            // Inline image, YouTube, short-media, destructive short-media, quoted Dcard post, self-link, private IP, non-default port
            {
              type: 'text',
              text: [
                'https://i.imgur.com/AbCd123.jpg',
                'https://youtu.be/dQw4w9WgXcQ',
                'https://lurl.cc/AbCdE',
                'https://drrop.cc/d/secret-token',
                'https://www.dcard.tw/f/tech/p/250000001',
                'https://www.ptt.cc/bbs/Stock/M.1766500000.A.001.html',
                'http://127.0.0.1/admin',
                'https://example.com:8443/internal',
                'https://blog.example.org/deep-dive',
              ].join('\n'),
            },
          ],
        },
        {
          type: 'codeBlock',
          content: [{ type: 'text', text: 'curl https://ignored-in-code.example.com/api' }],
        },
      ],
    };
    const quoted = new Map([
      [
        '250000001',
        {
          postId: '250000001',
          url: 'https://www.dcard.tw/f/tech/p/250000001',
          title: 'Quoted post',
        },
      ],
    ]);

    const links = extractFeedPreviewLinks(doc, {
      feedImageSet: new Set(['https://media.example.org/enclosure/42']),
      quotedPostById: quoted,
      selfUrl: 'http://ptt.cc/bbs/Stock/M.1766500000.A.001.html',
    });

    expect(links).toEqual([
      'https://news.example.com/story/42',
      'https://github.com/org/repo#readme',
      'https://blog.example.org/deep-dive',
    ]);
    expect(normalizeFeedLinkKey('https://www.Example.com/a/')).toBe('example.com/a');
    expect(isPreviewableFeedLinkUrl('https://example.com/ok')).toBe(true);
    expect(isPreviewableFeedLinkUrl('https://example.com:8080/bad-port')).toBe(false);
    expect(isPreviewableFeedLinkUrl('http://localhost/nope')).toBe(false);
    expect(isPreviewableFeedLinkUrl('https://user:pass@example.com/auth')).toBe(false);
    expect(isPreviewableFeedLinkUrl('https://lurl.cc/abc')).toBe(false);
    expect(isPreviewableFeedLinkUrl('https://[2001:2::1]/bench')).toBe(false);
    expect(isPreviewableFeedLinkUrl('https://[2001:10::1]/orchid')).toBe(false);
    // Percent-encoded CJK URL > 2048 chars must be rejected client-side to match server/unfurl.ts.
    expect(isPreviewableFeedLinkUrl(`https://zh.wikipedia.org/wiki/${'中'.repeat(300)}`)).toBe(false);

    // Trailing CJK punctuation, meee.com.tw / megapx / ppt.cc / archived extensionless image, and Dcard self-link variants.
    const edgeLinks = extractFeedPreviewLinks(
      {
        type: 'doc',
        content: [
          {
            type: 'paragraph',
            content: [
              {
                type: 'text',
                text: [
                  '看這篇 https://example.org/article。',
                  'https://i.imgur.com/AbCd123.jpg。',
                  'https://meee.com.tw/XyZ987',
                  'https://meee.com.tw/a/Album1',
                  'https://megapx-assets.dcard.tw/images/f59a4724-e40d-4ee9-b4fd-87062dbfa076',
                  'https://ppt.cc/fAbCd',
                  'https://media.example.org/archived/42',
                  'https://www.dcard.tw/f/tech/p/250000999-some-slug?utm_source=share',
                  'https://www.dcard.tw/p/250000999',
                ].join('\n'),
              },
            ],
          },
        ],
      },
      {
        feedImageSet: new Set(['https://media.example.org/archived/42']),
        selfUrl: 'https://www.dcard.tw/f/tech/p/250000999',
      },
    );
    expect(edgeLinks).toEqual(['https://example.org/article']);
  });

  it('fail-closes canUnfurlFeedLinksForVault across every privacy, lock, encryption, and viewOnly boundary', () => {
    const baseVault: Vault = {
      id: 'v-1',
      name: 'PTT',
      owner_id: 'owner-1',
      role: 'owner',
      lock: 'none',
      ai_access: 'read',
      created_at: 1_766_500_000_000,
      pin: null,
      encryption: null,
      hidden: false,
    };
    expect(canUnfurlFeedLinksForVault(baseVault)).toBe(true);
    expect(canUnfurlFeedLinksForVault(undefined)).toBe(false);
    expect(canUnfurlFeedLinksForVault(baseVault, { viewOnly: true })).toBe(false);
    expect(canUnfurlFeedLinksForVault(baseVault, { isVaultLocked: true })).toBe(false);
    expect(canUnfurlFeedLinksForVault(baseVault, { isKeyringEncrypted: true })).toBe(false);
    expect(canUnfurlFeedLinksForVault({ ...baseVault, lock: 'pin' })).toBe(false);
    expect(
      canUnfurlFeedLinksForVault({ ...baseVault, pin: { hash: 'h', salt: 's', iterations: 100_000 } }),
    ).toBe(false);
    expect(canUnfurlFeedLinksForVault({ ...baseVault, hidden: true })).toBe(false);
    expect(canUnfurlFeedLinksForVault({ ...baseVault, withheld: true })).toBe(false);
    expect(canUnfurlFeedLinksForVault({ ...baseVault, members_need_pin: true })).toBe(false);
    expect(
      canUnfurlFeedLinksForVault({
        ...baseVault,
        encryption: {
          version: 1,
          kdf: { name: 'argon2id', salt: 's', memory: 1, iterations: 1, parallelism: 1 },
          wrapped: 'w',
          recovery: 'r',
        },
      }),
    ).toBe(false);
  });
});
