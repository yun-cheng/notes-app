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
