import { describe, expect, it } from 'vitest';
import { buildOpml, parseOpml } from './opml';

describe('OPML import/export', () => {
  it('parses Feedly-style nested OPML folders, deduplicates URLs, and infers platforms', () => {
    const sample = `<?xml version="1.0" encoding="UTF-8"?>
      <opml version="2.0">
        <head><title>Feedly Subscriptions</title></head>
        <body>
          <outline text="Social" title="Social">
            <outline type="rss" text="@natgeo" title="Instagram @natgeo" xmlUrl="https://rsshub.example.com/instagram/user/natgeo?format=json" />
            <outline type="rss" text="Duplicate" xmlUrl="https://rsshub.example.com/instagram/user/natgeo?format=json" />
            <outline type="rss" text="Veritasium" xmlUrl="https://www.youtube.com/feeds/videos.xml?channel_id=123" />
          </outline>
          <outline text="Tech">
            <outline type="rss" text="Cloudflare &amp; Workers" xmlUrl="https://blog.cloudflare.com/rss/" />
            <outline type="rss" text="Bad scheme" xmlUrl="javascript:alert(1)" />
          </outline>
        </body>
      </opml>`;

    const entries = parseOpml(sample);
    expect(entries).toEqual([
      {
        url: 'https://rsshub.example.com/instagram/user/natgeo?format=json',
        title: 'Instagram @natgeo',
        folder: 'Social',
        platform: 'instagram',
      },
      {
        url: 'https://www.youtube.com/feeds/videos.xml?channel_id=123',
        title: 'Veritasium',
        folder: 'Social',
        platform: 'youtube',
      },
      {
        url: 'https://blog.cloudflare.com/rss/',
        title: 'Cloudflare & Workers',
        folder: 'Tech',
        platform: 'rss',
      },
    ]);
  });

  it('round-trips Space feeds through buildOpml -> parseOpml', () => {
    const xml = buildOpml('My News', [
      { title: 'Hacker News', url: 'https://hnrss.org/frontpage' },
      { title: 'Push Bridge (no url)', url: null },
      { title: 'Threads @zuck', url: 'https://rsshub.example.com/threads/zuck' },
    ]);
    const parsed = parseOpml(xml);
    expect(parsed).toHaveLength(2);
    expect(parsed[0]).toMatchObject({ title: 'Hacker News', url: 'https://hnrss.org/frontpage', folder: 'My News' });
    expect(parsed[1]).toMatchObject({ title: 'Threads @zuck', platform: 'threads' });
  });

  it('handles > inside quoted attributes, XML comments, anonymous wrappers, SSRF URLs, and XML control chars', () => {
    const sample = `<?xml version="1.0" encoding="UTF-8"?>
      <opml version="2.0">
        <body>
          <!-- <outline text="Commented Out" xmlUrl="https://evil.example/rss.xml" /> -->
          <outline text="Tech > AI">
            <outline>
              <outline type="rss" text="Safe &amp;lt;Feed&amp;gt;" xmlUrl="https://safe.example.com/rss.xml" />
              <outline type="rss" text="Localhost SSRF" xmlUrl="http://127.0.0.1/feed.xml" />
              <outline type="rss" text="LAN SSRF" xmlUrl="http://192.168.1.5/feed.xml" />
            </outline>
          </outline>
        </body>
      </opml>`;
    const entries = parseOpml(sample);
    expect(entries).toEqual([
      {
        url: 'https://safe.example.com/rss.xml',
        title: 'Safe &lt;Feed&gt;',
        folder: 'Tech > AI',
        platform: 'rss',
      },
    ]);

    // buildOpml strips illegal XML 1.0 control characters.
    const exported = buildOpml('Bad\x00Title\x08', [{ title: 'Feed\x0bOne', url: 'https://safe.example.com/rss.xml' }]);
    expect(exported).not.toMatch(/[\x00-\x08\x0b\x0c\x0e-\x1f]/);
    expect(parseOpml(exported)[0]).toMatchObject({ title: 'FeedOne', folder: 'BadTitle' });
  });
});
