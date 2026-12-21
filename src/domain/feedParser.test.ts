import { describe, expect, it } from 'vitest';
import { bigEmojiOf } from './bigEmoji';
import { feedMuteReason, parseVaultChatSettings } from './chatSettings';
import { displayTitle, isBlank } from './content';
import {
  detectFeedPlatform,
  discoverFeedLinks,
  feedHtmlToMarkdown,
  normalizeExternalId,
  parseFeedDocument,
  safeHttpHref,
} from './feedParser';
import { EMPTY_DOC, type NoteCard } from './types';

describe('feedParser', () => {
  it('detects social platforms from RSSHub and native URLs', () => {
    expect(detectFeedPlatform('https://rsshub.local/instagram/user/natgeo')).toBe('instagram');
    expect(detectFeedPlatform('https://rsshub.local/threads/zuck')).toBe('threads');
    expect(detectFeedPlatform('https://rsshub.local/twitter/user/vercel')).toBe('x');
    expect(detectFeedPlatform('https://x.com/openai')).toBe('x');
    expect(detectFeedPlatform('https://rsshub.local/facebook/page/meta')).toBe('facebook');
    expect(detectFeedPlatform('https://www.youtube.com/feeds/videos.xml?channel_id=123')).toBe('youtube');
    expect(detectFeedPlatform('https://www.reddit.com/r/programming/.rss')).toBe('reddit');
    expect(detectFeedPlatform('https://bsky.app/profile/jay.bsky.team/rss')).toBe('bluesky');
    expect(detectFeedPlatform('https://blog.example.com/feed.xml')).toBe('rss');
  });

  it('parses RSS 2.0 feeds including RSSHub-style CDATA HTML images and dc:creator', () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:dc="http://purl.org/dc/elements/1.1/">
        <channel>
          <title>Instagram @natgeo</title>
          <link>https://www.instagram.com/natgeo/</link>
          <item>
            <title><![CDATA[Golden hour over Patagonia]]></title>
            <link>https://www.instagram.com/p/ABC123/</link>
            <guid isPermaLink="false">ig-ABC123</guid>
            <dc:creator>@natgeo</dc:creator>
            <pubDate>Wed, 16 Dec 2026 12:00:00 GMT</pubDate>
            <description><![CDATA[<p>Captured at sunrise.<br/>Read more at <a href="https://natgeo.com/story">NatGeo</a></p><img src="https://cdn.example.com/photo1.jpg" /><img src="https://cdn.example.com/photo2.jpg" />]]></description>
          </item>
        </channel>
      </rss>`;

    const feed = parseFeedDocument(xml, 'https://rsshub.example.com/instagram/user/natgeo', 1_700_000_000_000);
    expect(feed).not.toBeNull();
    expect(feed!.title).toBe('Instagram @natgeo');
    expect(feed!.items).toHaveLength(1);
    const item = feed!.items[0];
    expect(item.externalId).toBe('ig-ABC123');
    expect(item.title).toBe('Golden hour over Patagonia');
    expect(item.author).toBe('@natgeo');
    expect(item.url).toBe('https://www.instagram.com/p/ABC123/');
    expect(item.publishedAt).toBe(Date.parse('Wed, 16 Dec 2026 12:00:00 GMT'));
    expect(item.images).toEqual(['https://cdn.example.com/photo1.jpg', 'https://cdn.example.com/photo2.jpg']);
    expect(item.markdown).toContain('Captured at sunrise.');
    expect(item.markdown).toContain('[NatGeo](https://natgeo.com/story)');
  });

  it('parses Atom 1.0 feeds with media:thumbnail, preserves type="text", and ignores video media:content', () => {
    const atom = `<?xml version="1.0" encoding="UTF-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom" xmlns:media="http://search.yahoo.com/mrss/">
        <title>Veritasium</title>
        <link rel="alternate" href="https://www.youtube.com/channel/UCHnyfMqiRRG1u-2MsSQLbXA" />
        <entry>
          <id>yt:video:xyz987</id>
          <title>Why the universe expands</title>
          <link rel="alternate" href="https://www.youtube.com/watch?v=xyz987" />
          <author><name>Veritasium</name></author>
          <published>2026-12-15T10:30:00Z</published>
          <media:content url="https://cdn.example.com/reel.mp4" medium="video" />
          <media:thumbnail url="https://i.ytimg.com/vi/xyz987/hqdefault.jpg" />
          <content type="text">Compare std::vector&lt;int&gt; speed.</content>
        </entry>
      </feed>`;

    const feed = parseFeedDocument(atom, 'https://www.youtube.com/feeds/videos.xml', 1_700_000_000_000);
    expect(feed).not.toBeNull();
    expect(feed!.title).toBe('Veritasium');
    expect(feed!.items[0]).toMatchObject({
      externalId: 'yt:video:xyz987',
      title: 'Why the universe expands',
      author: 'Veritasium',
      url: 'https://www.youtube.com/watch?v=xyz987',
      images: ['https://i.ytimg.com/vi/xyz987/hqdefault.jpg'],
      markdown: 'Compare std::vector<int> speed.',
    });
  });

  it('parses JSON Feed 1.1 and ignores non-image enclosures/attachments and private-network images', () => {
    const json = JSON.stringify({
      version: 'https://jsonfeed.org/version/1.1',
      title: 'Threads @diygod',
      home_page_url: 'https://www.threads.net/@diygod',
      items: [
        {
          id: 'th-1',
          url: 'https://www.threads.net/@diygod/post/1',
          content_html:
            '<p>Shipping <b>feed support</b> today!</p><img src="https://cdn.example.com/th1.webp"><img src="https://127.0.0.1/secret.jpg">',
          date_published: '2026-12-16T08:00:00Z',
          authors: [{ name: '@diygod' }],
          attachments: [
            { url: 'https://cdn.example.com/th2.webp', mime_type: 'IMAGE/WEBP' },
            { url: 'https://cdn.example.com/podcast.mp3' },
            { url: 'https://cdn.example.com/clip.mp4', mime_type: 'video/mp4' },
          ],
        },
      ],
    });

    const feed = parseFeedDocument(json, 'https://rsshub.example.com/threads/diygod?format=json', 1_700_000_000_000);
    expect(feed).not.toBeNull();
    expect(feed!.title).toBe('Threads @diygod');
    expect(feed!.items[0]).toMatchObject({
      externalId: 'th-1',
      author: '@diygod',
      markdown: 'Shipping **feed support** today!',
      images: ['https://cdn.example.com/th2.webp', 'https://cdn.example.com/th1.webp'],
    });
  });

  it('generates deterministic externalIds for captionless photo-only RSS items (never random)', () => {
    const xml = `<rss version="2.0"><channel><title>Photos</title>
      <item>
        <enclosure url="https://cdn.example.com/only-photo.jpg" type="image/jpeg" />
        <enclosure url="https://cdn.example.com/audio.mp3" />
      </item>
    </channel></rss>`;
    const a = parseFeedDocument(xml, 'https://photos.example.com/rss', 1_700_000_000_000)!;
    const b = parseFeedDocument(xml, 'https://photos.example.com/rss', 1_700_000_000_000)!;
    expect(a.items).toHaveLength(1);
    expect(a.items[0].images).toEqual(['https://cdn.example.com/only-photo.jpg']);
    expect(a.items[0].externalId).toBe(b.items[0].externalId);
    expect(a.items[0].externalId.startsWith('h:')).toBe(true);
  });

  it('handles self-closing <svg/>, scripts, and single-pass entity decoding in feedHtmlToMarkdown', () => {
    const md = feedHtmlToMarkdown(
      '<svg class="icon" /><p>Keep this <a href="https://example.com/cpp">vector&lt;int&gt;</a></p><blockquote>2 &lt; 3 &amp; 5 &gt; 4</blockquote><svg><path/></svg><script>alert(1)</script>',
    );
    expect(md).toContain('Keep this [vector<int>](https://example.com/cpp)');
    expect(md).toContain('> 2 < 3 & 5 > 4');
    expect(md).not.toContain('alert(1)');
  });

  it('treats image-only feed cards as non-blank with readable displayTitle and disables bigEmoji on feed cards', () => {
    const photoOnly: NoteCard = {
      id: 'c1',
      vaultId: 'v1',
      type: 'note',
      title: '',
      content: EMPTY_DOC,
      tags: [],
      createdAt: 1_700_000_000_000,
      updatedAt: 1_700_000_000_000,
      deleted: false,
      seq: 1,
      feed: { platform: 'instagram', author: '@natgeo', images: ['https://cdn.example.com/a.jpg'] },
    };
    expect(isBlank(photoOnly)).toBe(false);
    expect(displayTitle(photoOnly)).toBe('@natgeo · Photo');

    const emojiCaption: NoteCard = {
      ...photoOnly,
      content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: '🔥' }] }] },
    };
    expect(bigEmojiOf(emojiCaption)).toBeNull();
  });

  it('discovers alternate RSS, Atom, and JSON Feed links while ranking wp-json last and ignoring comments/self-links', () => {
    const html = `<!doctype html><html><head>
      <title>Acme Blog</title>
      <!-- <link rel="alternate" type="application/rss+xml" title="Commented" href="/commented.xml"> -->
      <link rel="stylesheet" href="/app.css">
      <link rel="alternate" type="application/json" title="WP REST" href="/wp-json/wp/v2/posts">
      <link rel="alternate" type="application/rss+xml" title="Self" href="https://blog.acme.example/posts/">
      <link rel="alternate" type="application/rss+xml" title="Acme RSS" href="/rss.xml">
      <link rel="alternate" type="application/feed+json" title="Acme JSON" href="/feed.json">
      <link rel="alternate" type="application/atom+xml" title="Local Bad" href="http://127.0.0.1/atom.xml">
    </head><body>Hello</body></html>`;
    const links = discoverFeedLinks(html, 'https://blog.acme.example/posts/');
    expect(links).toEqual([
      { url: 'https://blog.acme.example/rss.xml', title: 'Acme RSS', type: 'application/rss+xml' },
      { url: 'https://blog.acme.example/feed.json', title: 'Acme JSON', type: 'application/feed+json' },
      { url: 'https://blog.acme.example/wp-json/wp/v2/posts', title: 'WP REST', type: 'application/json' },
    ]);
  });

  it('parses SpaceFeedSettings and evaluates Tapestry soft-mute mufflers for exact authors, sources, and keywords', () => {
    const chat = parseVaultChatSettings({
      feed: {
        retentionDays: 30,
        calmMode: true,
        mutedKeywords: ['Spoilers', 'spoilers', '  giveaway  '],
        mutedAuthors: ['@NoisyBrand', 'noisybrand', '@ai', 'SpamNews'],
      },
    });
    expect(chat?.feed).toEqual({
      retentionDays: 30,
      calmMode: true,
      mutedKeywords: ['Spoilers', 'giveaway'],
      mutedAuthors: ['NoisyBrand', 'ai', 'SpamNews'],
    });
    expect(feedMuteReason({ author: '@noisybrand' }, 'Normal caption', chat?.feed)).toBe('@NoisyBrand');
    // Short handle `@ai` must NOT accidentally mute `@alice` or `@openai`.
    expect(feedMuteReason({ author: '@alice' }, 'Hello world', chat?.feed)).toBeNull();
    expect(feedMuteReason({ author: '@openai' }, 'Hello world', chat?.feed)).toBeNull();
    // Matching source name does not prepend a spurious `@`.
    expect(feedMuteReason({ source: 'SpamNews' }, 'Daily roundup', chat?.feed)).toBe('SpamNews');
    expect(feedMuteReason({ author: '@friend' }, 'Huge SPOILERS for episode 5', chat?.feed)).toBe('Spoilers');
    expect(feedMuteReason({ author: '@friend' }, 'Lovely sunrise photo', chat?.feed)).toBeNull();
  });

  it('rejects HTML documents mentioning <item>/<feed>, hashes >240-char externalIds without collisions, and enforces safeHttpHref & strict IPv6 blocking', () => {
    // HTML page containing literal <item> or <feed> in docs/code must return null so auto-discovery runs.
    const htmlWithFeedTag = `<!DOCTYPE html><html><head><link rel="alternate" type="application/rss+xml" href="/rss.xml"></head><body><pre>&lt;rss&gt;<item><title>Doc</title></item></pre></body></html>`;
    expect(parseFeedDocument(htmlWithFeedTag, 'https://docs.example.com/', 1_700_000_000_000)).toBeNull();

    // Long Google News-style URLs sharing the first 250 chars must normalize to distinct <= 240-char externalIds.
    const prefix = `https://news.google.com/rss/articles/${'A'.repeat(230)}`;
    const id1 = normalizeExternalId(`${prefix}-article-1`);
    const id2 = normalizeExternalId(`${prefix}-article-2`);
    expect(id1.length).toBeLessThanOrEqual(240);
    expect(id2.length).toBeLessThanOrEqual(240);
    expect(id1).not.toBe(id2);
    expect(normalizeExternalId('short-guid-123')).toBe('short-guid-123');

    // safeHttpHref rejects javascript:, data:, credentials-in-URL, and malformed URLs.
    expect(safeHttpHref('https://example.com/post?a=1')).toBe('https://example.com/post?a=1');
    expect(safeHttpHref('javascript:alert(1)')).toBeNull();
    expect(safeHttpHref('data:text/html,<script>alert(1)</script>')).toBeNull();
    expect(safeHttpHref('https://user:pass@example.com/secret')).toBeNull();
    expect(safeHttpHref('https://')).toBeNull();

    // IPv6 private/reserved site-local (fec0::) and unspecified-prefix (0::) images are blocked.
    const xmlWithBadIpv6 = `<rss version="2.0"><channel><title>T</title><item>
      <title>Test</title>
      <description><![CDATA[<img src="https://[fec0::1]/a.jpg"><img src="https://[0::1]/b.jpg"><img src="https://cdn.example.com/ok.jpg">]]></description>
    </item></channel></rss>`;
    const parsed = parseFeedDocument(xmlWithBadIpv6, 'https://example.com/rss', 1_700_000_000_000)!;
    expect(parsed.items[0].images).toEqual(['https://cdn.example.com/ok.jpg']);
  });

  it('hardens HTML stripping (>20KB script/style/svg, data-href) and XML parsing (CDATA </item>, self-closing <content/>)', () => {
    const hugeScript = `<script>const x = "${'A'.repeat(25_000)}";</script>`;
    const hugeStyle = `<style>.a { content: "${'B'.repeat(25_000)}"; }</style>`;
    const hugeSvg = `<svg><path d="${'M0 0 '.repeat(5_000)}"/></svg>`;
    const tail = `<p><a data-href="https://evil.example/a" href="https://good.example/b">Good</a> and <a data-href="https://only-data.example/c">Plain</a></p>`;

    for (const [block, needle] of [
      [hugeScript, 'AAAA'],
      [hugeStyle, 'BBBB'],
      [hugeSvg, 'M0 0'],
    ] as const) {
      const md = feedHtmlToMarkdown(`${block}${tail}`);
      expect(md).toContain('[Good](https://good.example/b)');
      expect(md).not.toContain('evil.example');
      expect(md).not.toContain('only-data.example');
      expect(md).toContain('Plain');
      expect(md).not.toContain(needle);
    }

    // Literal </item> inside CDATA must not split an RSS item prematurely.
    const cdataRss = `<?xml version="1.0"?><rss version="2.0"><channel><title>CDATA</title>
      <item>
        <title>First</title>
        <guid>g1</guid>
        <description><![CDATA[Mentions </item> inside code example]]></description>
      </item>
      <item>
        <title>Second</title>
        <guid>g2</guid>
        <description>Second body</description>
      </item>
    </channel></rss>`;
    const parsedRss = parseFeedDocument(cdataRss, 'https://example.com/rss', 1_700_000_000_000)!;
    expect(parsedRss.items).toHaveLength(2);
    expect(parsedRss.items[0].title).toBe('First');
    expect(parsedRss.items[0].markdown).toBe('Mentions inside code example');
    expect(parsedRss.items[1].title).toBe('Second');

    // Self-closing <content/> in Atom must be skipped cleanly so <summary> is still extracted.
    const atomSelfClosing = `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><title>Atom</title>
      <entry>
        <id>a1</id>
        <title>Entry One</title>
        <content/>
        <summary type="html">&lt;p&gt;Actual body content&lt;/p&gt;</summary>
      </entry>
    </feed>`;
    const parsedAtom = parseFeedDocument(atomSelfClosing, 'https://example.com/atom.xml', 1_700_000_000_000)!;
    expect(parsedAtom.items).toHaveLength(1);
    expect(parsedAtom.items[0].markdown).toContain('Actual body content');
  });
});
