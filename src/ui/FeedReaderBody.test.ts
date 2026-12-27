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
  feedLinkCardKey,
  isCutAtMargin,
  isPreviewableFeedLinkUrl,
  resolveInlineImageUrl,
  splitInlineLines,
  stripImageUrlsFromExcerpt,
  takeLineEndLinks,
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

describe('which links in a post become cards', () => {
  const opts = {
    feedImageSet: new Set(['https://media.example.org/enclosure/42']),
    quotedPostById: new Map([['250000001', { postId: '250000001', url: 'https://www.dcard.tw/f/tech/p/250000001', title: 'Quoted post' }]]),
    selfUrl: 'http://ptt.cc/bbs/Stock/M.1766500000.A.001.html',
  };

  it('are ordinary public pages, not what shows as something else, nor the post itself', () => {
    expect(feedLinkCardKey('https://news.example.com/story/42', opts)).toBe('news.example.com/story/42');
    for (const url of [
      'https://i.imgur.com/AbCd123.jpg',
      'https://media.example.org/enclosure/42',
      'https://megapx-assets.dcard.tw/images/f59a4724-e40d-4ee9-b4fd-87062dbfa076',
      'https://youtu.be/dQw4w9WgXcQ',
      'https://lurl.cc/AbCdE',
      'https://drrop.cc/d/secret-token',
      'https://www.dcard.tw/f/tech/p/250000001',
      'https://www.ptt.cc/bbs/Stock/M.1766500000.A.001.html',
      'http://127.0.0.1/admin',
      'https://example.com:8443/internal',
      '',
    ]) {
      expect(feedLinkCardKey(url, opts), url).toBeNull();
    }
    const dcardSelf = { selfUrl: 'https://www.dcard.tw/f/tech/p/250000999' };
    expect(feedLinkCardKey('https://www.dcard.tw/p/250000999', dcardSelf)).toBeNull();
    expect(feedLinkCardKey('https://www.dcard.tw/f/tech/p/250000999-some-slug?utm_source=share', dcardSelf)).toBeNull();
    expect(feedLinkCardKey('https://www.dcard.tw/f/tech/p/250000998', dcardSelf)).not.toBeNull();
  });

  it('can be previewed by the server', () => {
    expect(isPreviewableFeedLinkUrl('https://example.com/ok')).toBe(true);
    expect(isPreviewableFeedLinkUrl('https://example.com:8080/bad-port')).toBe(false);
    expect(isPreviewableFeedLinkUrl('http://localhost/nope')).toBe(false);
    expect(isPreviewableFeedLinkUrl('https://user:pass@example.com/auth')).toBe(false);
    expect(isPreviewableFeedLinkUrl('https://lurl.cc/abc')).toBe(false);
    expect(isPreviewableFeedLinkUrl('https://[2001:2::1]/bench')).toBe(false);
    expect(isPreviewableFeedLinkUrl('https://[2001:10::1]/orchid')).toBe(false);
    // Percent-encoded CJK URL > 2048 chars must be rejected client-side to match server/unfurl.ts.
    expect(isPreviewableFeedLinkUrl(`https://zh.wikipedia.org/wiki/${'中'.repeat(300)}`)).toBe(false);
  });

  it('sends links for a preview from any space but an encrypted, withheld or locked one, and never in view-only', () => {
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
    // A PIN or hidden space is as any other while it's unlocked.
    expect(canUnfurlFeedLinksForVault({ ...baseVault, lock: 'pin' })).toBe(true);
    expect(
      canUnfurlFeedLinksForVault({ ...baseVault, pin: { hash: 'h', salt: 's', iterations: 100_000 } }),
    ).toBe(true);
    expect(canUnfurlFeedLinksForVault({ ...baseVault, hidden: true })).toBe(true);
    expect(canUnfurlFeedLinksForVault({ ...baseVault, withheld: true })).toBe(false);
    expect(canUnfurlFeedLinksForVault({ ...baseVault, members_need_pin: true })).toBe(true);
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

describe('takeLineEndLinks', () => {
  const A = 'https://www.threads.com/@someone/post/DExample123';
  const B = 'https://news.example.com/story/42';
  const t = (text: string, ...marks: { type: string; attrs?: Record<string, unknown> }[]) => ({ type: 'text', text, ...(marks.length ? { marks } : {}) });
  const link = (href: string) => ({ type: 'link', attrs: { href } });
  const run = (line: Parameters<typeof takeLineEndLinks>[0], decide: Parameters<typeof takeLineEndLinks>[1] = () => 'take') => {
    const urls: string[] = [];
    const left = takeLineEndLinks(line, (url, withWords) => {
      const what = decide(url, withWords);
      if (what === 'take') urls.unshift(url);
      return what;
    });
    return [left.map((n) => n.text ?? n.type).join(''), urls];
  };

  it('takes an address on a line of its own, plain or as a link', () => {
    expect(run([t(A)])).toEqual(['', [A]]);
    expect(run([t(`  ${A}  `)])).toEqual(['', [A]]);
    expect(run([t(A, link(A))])).toEqual(['', [A]]);
    // As Dcard and Threads cut a long one short.
    expect(run([t('threads.com/@someone/po…', link(A))])).toEqual(['', [A]]);
    expect(run([t('www.threads.com/@someone/po...', link(A))])).toEqual(['', [A]]);
  });

  it('takes one that ends a line, and leaves the words before it', () => {
    expect(run([t(`來源：${A}`)])).toEqual(['來源：', [A]]);
    expect(run([t('看這篇 '), t(A, link(A)), t('。')])).toEqual(['看這篇 ', [A]]);
    expect(run([t(`兩篇 ${A} ${B}`)])).toEqual(['兩篇 ', [A, B]]);
    // A quote's colon or an arrow says nothing with its address gone.
    expect(run([t(`: ${A}`)])).toEqual(['', [A]]);
    expect(run([t('→ '), t(A, link(A))])).toEqual(['', [A]]);
  });

  it('leaves one that’s part of a sentence', () => {
    for (const line of [
      [t(`看 ${A} 這篇`)],
      [t(`（來源 ${A}）`)],
      [t(`${A} ?`)],
      [t('全文', link(A))],
      [t('threads.com', link(B))],
      [t(A, { type: 'code' })],
      [t(A), { type: 'cardLink', attrs: { id: 'x' } }],
      [t('No link here.')],
      [t('。')],
      [],
    ]) {
      expect(run(line)).toEqual([line.map((n) => ('text' in n ? n.text : n.type)).join(''), []]);
    }
    expect(run([{ type: 'cardLink', attrs: { id: 'x' } }, t(` ${A}`)])).toEqual(['cardLink ', [A]]);
  });

  it('leaves one its source cut short, and an address’s own last character', () => {
    expect(run([t(`${A}…`)])).toEqual([`${A}…`, []]);
    expect(run([t(`${A}...`)])).toEqual([`${A}...`, []]);
    expect(run([t('https://people.example.edu/~')])).toEqual(['', ['https://people.example.edu/~']]);
    expect(run([t('EXAMPLE.com/%E4%B8%AD', link('https://example.com/中'))])).toEqual(['', ['https://example.com/中']]);
  });

  it('never takes with it anything that says something', () => {
    expect(run([t('▶', link(B)), t(` ${A}`)])).toEqual(['▶ ', [A]]);
    expect(run([t(`★★★★☆ ${A}`)])).toEqual(['★★★★☆ ', [A]]);
    expect(run([t(`❤️ ${A}`)])).toEqual(['❤️ ', [A]]);
  });

  it('stops at the first one it’s told to leave', () => {
    expect(run([t(`${A} ${B}`)], (url) => (url === B ? 'take' : 'leave'))).toEqual([`${A} `, [B]]);
    expect(run([t(`${A} ${B}`)], (url) => (url === A ? 'take' : 'leave'))).toEqual([`${A} ${B}`, []]);
    // Passed over, but with nothing before it to take: the line is as it was.
    expect(run([t(`看 ${B}。`)], () => 'pass')).toEqual([`看 ${B}。`, []]);
  });

  it('reaches one written before a photo on the line, and leaves the photo', () => {
    const photo = 'https://i.imgur.com/AbCd123.jpg';
    expect(run([t(`${A} ${photo}`)], (url) => (url === photo ? 'pass' : 'take'))).toEqual([photo, [A]]);
    expect(run([t('看 '), t(A, link(A)), t(' '), t(photo, link(photo))], (url) => (url === photo ? 'pass' : 'take'))).toEqual([`看 ${photo}`, [A]]);
  });

  it('says whether there are words before the address', () => {
    const words: boolean[] = [];
    const note = (_: string, withWords: boolean) => (words.push(withWords), 'take' as const);
    run([t(`原文：${A}`)], note);
    run([t(`: ${A}`)], note);
    run([t('來源 ', { type: 'bold' }), t(A, link(A))], note);
    run([t(`${A} ${B}`)], note);
    run([t(A, link(A)), t(' '), t(B, link(B))], note);
    run([t('▶', link(A)), t(` ${B}`)], note);
    expect(words).toEqual([true, false, true, false, false, false, false, true]);
  });

  it('keeps an ellipsis that is a link’s own label', () => {
    expect(run([t('今天天氣很好'), t('…', link(A))])).toEqual(['今天天氣很好…', []]);
  });

  it('knows an address the BBS cut at its margin from one that ends a line', () => {
    const full = `${'字'.repeat(19)}https://news.example.com/2024/12/27/b`;
    expect(isCutAtMargin([t(full)], [t('usiness/story-123.html 這篇很棒')])).toBe(true);
    expect(isCutAtMargin([t(full)], [t('-123.html')])).toBe(true);
    expect(isCutAtMargin([t(full)], undefined)).toBe(false);
    for (const next of ['', '這篇很棒', '--', '======', 'https://b.example/x']) expect(isCutAtMargin([t(full)], [t(next)]), next).toBe(false);
    expect(isCutAtMargin([t(A)], [t('Read.me')])).toBe(false);
  });

  it('takes a long run of punctuation in its stride', () => {
    const started = performance.now();
    run([t(`${'。'.repeat(200_000)}a`)]);
    run([t(`a${'。'.repeat(200_000)}`)]);
    expect(performance.now() - started).toBeLessThan(500);
  });
});
