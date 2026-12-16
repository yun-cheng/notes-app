import { describe, expect, it } from 'vitest';
import { detectFeedPlatform, feedHtmlToMarkdown, parseFeedDocument } from './feedParser';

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

    const feed = parseFeedDocument(xml, 'https://rsshub.local/instagram/user/natgeo', 1_700_000_000_000);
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

  it('parses Atom 1.0 feeds with media:thumbnail and author/name', () => {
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
          <media:thumbnail url="https://i.ytimg.com/vi/xyz987/hqdefault.jpg" />
          <summary>New explainer episode.</summary>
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
      markdown: 'New explainer episode.',
    });
  });

  it('parses JSON Feed 1.1 (such as RSSHub ?format=json)', () => {
    const json = JSON.stringify({
      version: 'https://jsonfeed.org/version/1.1',
      title: 'Threads @diygod',
      home_page_url: 'https://www.threads.net/@diygod',
      items: [
        {
          id: 'th-1',
          url: 'https://www.threads.net/@diygod/post/1',
          content_html: '<p>Shipping <b>feed support</b> today!</p><img src="https://cdn.example.com/th1.webp">',
          date_published: '2026-12-16T08:00:00Z',
          authors: [{ name: '@diygod' }],
          attachments: [{ url: 'https://cdn.example.com/th2.webp', mime_type: 'image/webp' }],
        },
      ],
    });

    const feed = parseFeedDocument(json, 'https://rsshub.local/threads/diygod?format=json', 1_700_000_000_000);
    expect(feed).not.toBeNull();
    expect(feed!.title).toBe('Threads @diygod');
    expect(feed!.items[0]).toMatchObject({
      externalId: 'th-1',
      author: '@diygod',
      markdown: 'Shipping **feed support** today!',
      images: ['https://cdn.example.com/th2.webp', 'https://cdn.example.com/th1.webp'],
    });
  });

  it('strips scripts and ignores non-https or 1x1 tracking images', () => {
    const md = feedHtmlToMarkdown('<p>Hello<script>alert(1)</script> world</p><img src="http://insecure.example/a.jpg" /><img width="1" height="1" src="https://track.example/p.gif" />');
    expect(md).toBe('Hello world');
  });
});
