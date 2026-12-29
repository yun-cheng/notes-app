import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type {
  CreateSpaceFeedResponse,
  PttCommentsResponse,
  PttCommentsSummaryResponse,
  PullResponse,
  SpaceFeedListResponse,
  SyncSpaceFeedResponse,
} from '../src/sync/protocol';
import { pollDueSpaceFeeds, pruneExpiredFeedCards } from './spaceFeeds';
import { setup } from './testHarness';
import type { AiBinding } from './translate';
import type { WebFetch } from './unfurl';

const SAMPLE_JSON_FEED = (extra = false) =>
  JSON.stringify({
    version: 'https://jsonfeed.org/version/1.1',
    title: 'Instagram @natgeo',
    home_page_url: 'https://www.instagram.com/natgeo/',
    items: [
      {
        id: 'ig-1',
        url: 'https://www.instagram.com/p/POST1/',
        title: 'Glacier dawn',
        content_html: '<p>Glacier dawn over Patagonia.</p><img src="https://cdn.example.com/p1.jpg">',
        date_published: '2026-12-16T08:00:00Z',
        authors: [{ name: '@natgeo' }],
      },
      ...(extra
        ? [
            {
              id: 'ig-2',
              url: 'https://www.instagram.com/p/POST2/',
              content_text: 'Second post from Antarctica',
              date_published: '2026-12-16T09:00:00Z',
              authors: [{ name: '@natgeo' }],
              attachments: [{ url: 'https://cdn.example.com/p2.jpg', mime_type: 'image/jpeg' }],
            },
          ]
        : []),
    ],
  });

describe('Feed-Linked Spaces (RSS/JSON pull + Push bridge)', () => {
  it('subscribes a Space to an RSSHub JSON feed, saves parsed title, deduplicates items, honors ETag 304, rejects duplicates/SSRF, and polls via cron', async () => {
    let etag = '"v1"';
    let includeSecond = false;
    let fetchCalls = 0;

    const webFetch: WebFetch = async (_url, init) => {
      fetchCalls++;
      const headers = new Headers(init.headers);
      if (headers.get('if-none-match') === etag) {
        return new Response(null, { status: 304, headers: { etag } });
      }
      return new Response(SAMPLE_JSON_FEED(includeSecond), {
        status: 200,
        headers: { 'content-type': 'application/feed+json', etag },
      });
    };

    const { db, signIn, call, pull, advance } = setup({ startAt: 1_765_875_000_000, webFetch });
    const ann = await signIn('ann');
    const bob = await signIn('bob');

    const vRes = await call('/api/vaults', { method: 'POST', body: JSON.stringify({ name: 'Instagram' }) }, ann.cookie);
    const igSpace = (await vRes.json()) as { id: string };

    // Add Bob as viewer; viewers cannot manage feeds.
    await call(`/api/vaults/${igSpace.id}/members`, { method: 'POST', body: JSON.stringify({ email: 'bob@example.com', role: 'viewer' }) }, ann.cookie);
    const bobDenied = await call(`/api/vaults/${igSpace.id}/feeds`, {}, bob.cookie);
    expect(bobDenied.status).toBe(403);

    // SSRF guard blocks localhost/private feed URLs.
    const ssrfRes = await call(
      `/api/vaults/${igSpace.id}/feeds`,
      { method: 'POST', body: JSON.stringify({ kind: 'rss', url: 'http://127.0.0.1:1200/instagram/user/natgeo' }) },
      ann.cookie,
    );
    expect(ssrfRes.status).toBe(400);

    // Subscribe to RSSHub Instagram JSON feed -> imports 1st item and saves parsed feed title!
    const feedUrl = 'https://rsshub.example.com/instagram/user/natgeo?format=json';
    const addRes = await call(
      `/api/vaults/${igSpace.id}/feeds`,
      { method: 'POST', body: JSON.stringify({ kind: 'rss', url: feedUrl, intervalMinutes: 15 }) },
      ann.cookie,
    );
    expect(addRes.status).toBe(201);
    const added = (await addRes.json()) as CreateSpaceFeedResponse;
    expect(added.feed.platform).toBe('instagram');
    expect(added.feed.title).toBe('Instagram @natgeo');
    expect(added.imported).toBe(1);

    // Duplicate RSS URL in the same Space returns 409.
    const dupRes = await call(
      `/api/vaults/${igSpace.id}/feeds`,
      { method: 'POST', body: JSON.stringify({ kind: 'rss', url: feedUrl }) },
      ann.cookie,
    );
    expect(dupRes.status).toBe(409);

    // Verify synced card in the Instagram Space has full feed metadata & images.
    const pulled = (await pull(ann.cookie, 0)) as PullResponse;
    const igCards = pulled.records.filter((r) => r.vault_id === igSpace.id && !r.deleted);
    expect(igCards).toHaveLength(1);
    const parsedCard = JSON.parse(igCards[0].payload) as { feed?: { platform: string; author?: string; url?: string; images?: string[] } };
    expect(parsedCard.feed).toMatchObject({
      platform: 'instagram',
      author: '@natgeo',
      url: 'https://www.instagram.com/p/POST1/',
      images: ['https://cdn.example.com/p1.jpg'],
    });

    // Advance 16 minutes -> cron poll hits ETag 304 -> 0 new items.
    advance(16 * 60_000);
    const env = { DB: db };
    const cron1 = await pollDueSpaceFeeds(env, 1_765_875_000_000 + 16 * 60_000, webFetch);
    expect(cron1).toEqual({ polled: 1, imported: 0 });

    // Upstream adds 2nd post with new ETag -> next cron imports ONLY the new post (deduplicates ig-1).
    etag = '"v2"';
    includeSecond = true;
    advance(16 * 60_000);
    const cron2 = await pollDueSpaceFeeds(env, 1_765_875_000_000 + 32 * 60_000, webFetch);
    expect(cron2).toEqual({ polled: 1, imported: 1 });
    expect(fetchCalls).toBe(3);

    // Manual sync with same content imports 0 and skips 2.
    const syncRes = await call(`/api/vaults/${igSpace.id}/feeds/${added.feed.id}/sync`, { method: 'POST' }, ann.cookie);
    expect(syncRes.status).toBe(200);
    const synced = (await syncRes.json()) as SyncSpaceFeedResponse;
    expect(synced.imported).toBe(0);
    expect(synced.skipped).toBe(2);

    // Pausing blocks manual sync with 409.
    await call(`/api/vaults/${igSpace.id}/feeds/${added.feed.id}`, { method: 'PATCH', body: JSON.stringify({ paused: true }) }, ann.cookie);
    const pausedSync = await call(`/api/vaults/${igSpace.id}/feeds/${added.feed.id}/sync`, { method: 'POST' }, ann.cookie);
    expect(pausedSync.status).toBe(409);

    const listRes = await call(`/api/vaults/${igSpace.id}/feeds`, {}, ann.cookie);
    const listed = (await listRes.json()) as SpaceFeedListResponse;
    expect(listed.feeds).toHaveLength(1);
    expect(listed.feeds[0].lastItemCount).toBe(2);
  });

  it('stamps an already-imported post as seen at most once a day, so repeat polls write nothing', async () => {
    const start = 1_765_875_000_000;
    const webFetch: WebFetch = async () =>
      new Response(SAMPLE_JSON_FEED(), { status: 200, headers: { 'content-type': 'application/feed+json' } });
    const { db, signIn, call, advance } = setup({ startAt: start, webFetch });
    const ann = await signIn('ann');
    const space = (await (
      await call('/api/vaults', { method: 'POST', body: JSON.stringify({ name: 'Instagram' }) }, ann.cookie)
    ).json()) as { id: string };
    const added = (await (
      await call(
        `/api/vaults/${space.id}/feeds`,
        { method: 'POST', body: JSON.stringify({ kind: 'rss', url: 'https://rsshub.example.com/ig?format=json', intervalMinutes: 15 }) },
        ann.cookie,
      )
    ).json()) as CreateSpaceFeedResponse;
    expect(added.imported).toBe(1);
    const lastSeen = async () =>
      (await db.prepare(`SELECT last_seen_at FROM space_feed_items WHERE vault_id = ?`).bind(space.id).first<{ last_seen_at: number }>())
        ?.last_seen_at;
    expect(await lastSeen()).toBe(start);

    // Seen again 16 minutes and then 23 hours later: still fresh, so the stamp stays as it was.
    advance(16 * 60_000);
    expect(await pollDueSpaceFeeds({ DB: db }, start + 16 * 60_000, webFetch)).toEqual({ polled: 1, imported: 0 });
    expect(await lastSeen()).toBe(start);
    advance(23 * 3_600_000);
    await call(`/api/vaults/${space.id}/feeds/${added.feed.id}/sync`, { method: 'POST' }, ann.cookie);
    expect(await lastSeen()).toBe(start);

    // Over a day since the last stamp: the next poll that sees it refreshes it.
    advance(60 * 60_000);
    const later = start + 16 * 60_000 + 24 * 3_600_000;
    expect(await pollDueSpaceFeeds({ DB: db }, later, webFetch)).toEqual({ polled: 1, imported: 0 });
    expect(await lastSeen()).toBe(later);
  });

  it('handles mid-stream errors, binary responses, and parse errors with backoff without poisoning cron', async () => {
    const webFetch: WebFetch = async (url) => {
      if (url.includes('stream-abort')) {
        const body = new ReadableStream({
          start(controller) {
            controller.error(new Error('Connection reset mid-stream'));
          },
        });
        return new Response(body, { status: 200, headers: { 'content-type': 'application/xml' } });
      }
      if (url.includes('binary-video')) {
        return new Response('fake-mp4', { status: 200, headers: { 'content-type': 'video/mp4' } });
      }
      return new Response('<html><body>Please log in</body></html>', { status: 200, headers: { 'content-type': 'text/html' } });
    };

    const start = 1_765_875_000_000;
    const { db, signIn, call } = setup({ startAt: start, webFetch });
    const ann = await signIn('ann');
    const vRes = await call('/api/vaults', { method: 'POST', body: JSON.stringify({ name: 'Errors' }) }, ann.cookie);
    const space = (await vRes.json()) as { id: string };

    // Mid-stream abort does NOT return 500 and records lastError + future nextPollAt.
    const r1 = await call(
      `/api/vaults/${space.id}/feeds`,
      { method: 'POST', body: JSON.stringify({ kind: 'rss', url: 'https://broken.example.com/stream-abort', intervalMinutes: 15 }) },
      ann.cookie,
    );
    expect(r1.status).toBe(201);
    const f1 = ((await r1.json()) as CreateSpaceFeedResponse).feed;
    expect(f1.lastError).toContain('Connection reset');
    expect(f1.nextPollAt).toBeGreaterThan(start);

    // Binary content-type rejected cleanly.
    const r2 = await call(
      `/api/vaults/${space.id}/feeds`,
      { method: 'POST', body: JSON.stringify({ kind: 'rss', url: 'https://broken.example.com/binary-video', intervalMinutes: 15 }) },
      ann.cookie,
    );
    const f2 = ((await r2.json()) as CreateSpaceFeedResponse).feed;
    expect(f2.lastError).toContain('Unsupported feed content type');

    // Parse error applies exponential backoff on repeated failures.
    const r3 = await call(
      `/api/vaults/${space.id}/feeds`,
      { method: 'POST', body: JSON.stringify({ kind: 'rss', url: 'https://broken.example.com/html-login', intervalMinutes: 15 }) },
      ann.cookie,
    );
    const f3a = ((await r3.json()) as CreateSpaceFeedResponse).feed;
    expect(f3a.nextPollAt).toBe(start + 15 * 60_000);
    await pollDueSpaceFeeds({ DB: db }, start + 15 * 60_000, webFetch);
    const rowAfter2nd = await db.prepare(`SELECT next_poll_at, error_streak FROM space_feeds WHERE id = ?`).bind(f3a.id).first<{ next_poll_at: number; error_streak: number }>();
    expect(rowAfter2nd?.error_streak).toBe(2);
    expect(rowAfter2nd?.next_poll_at).toBe(start + 15 * 60_000 + 30 * 60_000);
  });

  it('supports Push bridge token auth, idempotent push, token rotation, demoted admin revocation, pause enforcement, and blocks E2EE spaces', async () => {
    const { db, signIn, call, pull } = setup({ startAt: 1_765_875_000_000 });
    const ann = await signIn('ann');
    const bob = await signIn('bob');

    // Create normal Threads space with Bob promoted to admin.
    const vRes = await call('/api/vaults', { method: 'POST', body: JSON.stringify({ name: 'Threads' }) }, ann.cookie);
    const threads = (await vRes.json()) as { id: string };
    await call(`/api/vaults/${threads.id}/members`, { method: 'POST', body: JSON.stringify({ email: 'bob@example.com', role: 'admin' }) }, ann.cookie);

    // Bob (admin) creates a push bridge.
    const createRes = await call(
      `/api/vaults/${threads.id}/feeds`,
      { method: 'POST', body: JSON.stringify({ kind: 'push', platform: 'threads', title: 'My Threads Bridge' }) },
      bob.cookie,
    );
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as CreateSpaceFeedResponse;
    expect(created.token).toBeTruthy();
    expect(created.pushUrl).toContain('/api/feeds/push');

    // Invalid token -> 401.
    const badAuth = await call('/api/feeds/push', {
      method: 'POST',
      headers: { authorization: 'Bearer wrong-token-value-123456' },
      body: JSON.stringify({ items: [] }),
    });
    expect(badAuth.status).toBe(401);

    // Valid push -> imports 1 item, second identical push skips it.
    const pushBody = JSON.stringify({
      items: [
        {
          externalId: 'th:999',
          author: '@zuck',
          text: 'Hello from Threads push bridge!',
          url: 'https://www.threads.net/@zuck/post/999',
          images: ['https://cdn.example.com/th999.jpg'],
        },
      ],
    });
    const p1 = await call('/api/feeds/push', {
      method: 'POST',
      headers: { authorization: `Bearer ${created.token}` },
      body: pushBody,
    });
    expect(p1.status).toBe(200);
    expect(await p1.json()).toMatchObject({ imported: 1, skipped: 0 });

    const p2 = await call('/api/feeds/push', {
      method: 'POST',
      headers: { authorization: `Bearer ${created.token}` },
      body: pushBody,
    });
    expect(await p2.json()).toMatchObject({ imported: 0, skipped: 1 });

    // Demoting Bob from admin -> editor IMMEDIATELY revokes his bridge token from pushing!
    await call(`/api/vaults/${threads.id}/members/${bob.user.id}`, { method: 'PATCH', body: JSON.stringify({ role: 'editor' }) }, ann.cookie);
    const demotedPush = await call('/api/feeds/push', {
      method: 'POST',
      headers: { authorization: `Bearer ${created.token}` },
      body: JSON.stringify({ items: [{ externalId: 'th:demoted', text: 'Should be blocked' }] }),
    });
    expect(demotedPush.status).toBe(409);

    // Ann (owner) rotates token -> adopts bridge ownership, old token rejected, new token works.
    const rotRes = await call(
      `/api/vaults/${threads.id}/feeds/${created.feed.id}`,
      { method: 'PATCH', body: JSON.stringify({ rotateToken: true }) },
      ann.cookie,
    );
    const rotated = (await rotRes.json()) as CreateSpaceFeedResponse;
    expect(rotated.token).toBeTruthy();
    expect(rotated.token).not.toBe(created.token);

    const oldPush = await call('/api/feeds/push', {
      method: 'POST',
      headers: { authorization: `Bearer ${created.token}` },
      body: pushBody,
    });
    expect(oldPush.status).toBe(401);

    const newPush = await call('/api/feeds/push', {
      method: 'POST',
      headers: { authorization: `Bearer ${rotated.token}` },
      body: JSON.stringify({ items: [{ externalId: 'th:1000', author: '@zuck', text: 'Second Threads post' }] }),
    });
    expect(newPush.status).toBe(200);
    expect(await newPush.json()).toMatchObject({ imported: 1, skipped: 0 });

    // Pause bridge -> rejects push with 403.
    await call(`/api/vaults/${threads.id}/feeds/${created.feed.id}`, { method: 'PATCH', body: JSON.stringify({ paused: true }) }, ann.cookie);
    const pausedPush = await call('/api/feeds/push', {
      method: 'POST',
      headers: { authorization: `Bearer ${rotated.token}` },
      body: pushBody,
    });
    expect(pausedPush.status).toBe(403);

    const pulled = (await pull(ann.cookie, 0)) as PullResponse;
    const cards = pulled.records.filter((r) => r.vault_id === threads.id && !r.deleted);
    expect(cards).toHaveLength(2);

    // E2EE spaces cannot attach server feeds, and encrypting a space later blocks existing bridges too.
    const encRes = await call('/api/vaults', { method: 'POST', body: JSON.stringify({ name: 'Secret' }) }, ann.cookie);
    const secret = (await encRes.json()) as { id: string };
    await db.prepare(`UPDATE vaults SET encryption = '{"v":1}' WHERE id = ?`).bind(secret.id).run();
    const encFeed = await call(
      `/api/vaults/${secret.id}/feeds`,
      { method: 'POST', body: JSON.stringify({ kind: 'push', platform: 'x', title: 'Blocked' }) },
      ann.cookie,
    );
    expect(encFeed.status).toBe(409);

    await call(`/api/vaults/${threads.id}/feeds/${created.feed.id}`, { method: 'PATCH', body: JSON.stringify({ paused: false }) }, ann.cookie);
    await db.prepare(`UPDATE vaults SET encryption = '{"v":1}' WHERE id = ?`).bind(threads.id).run();
    const encPush = await call('/api/feeds/push', {
      method: 'POST',
      headers: { authorization: `Bearer ${rotated.token}` },
      body: JSON.stringify({ items: [{ externalId: 'th:1001', text: 'Should be blocked' }] }),
    });
    expect(encPush.status).toBe(409);

    // CORS preflight works on /api/feeds/push for browser extensions.
    const corsRes = await call('/api/feeds/push', { method: 'OPTIONS' });
    expect(corsRes.status).toBe(204);
    expect(corsRes.headers.get('access-control-allow-origin')).toBe('*');
  });

  it('auto-discovers feed URLs (skipping wp-json and rejecting duplicates) and prunes only untouched expired feed cards without pinned starvation', async () => {
    const webFetch: WebFetch = async (url) => {
      if (url === 'https://blog.example.com/') {
        return new Response(
          `<html><head>
            <link rel="alternate" type="application/json" title="WP REST" href="/wp-json/wp/v2/posts">
            <link rel="alternate" type="application/feed+json" title="Example Blog" href="/feed.json">
          </head><body>Hi</body></html>`,
          { status: 200, headers: { 'content-type': 'text/html' } },
        );
      }
      if (url === 'https://blog.example.com/wp-json/wp/v2/posts') {
        return new Response(JSON.stringify({ id: 1, type: 'wp_post' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (url === 'https://blog.example.com/alias/') {
        return new Response(
          `<html><head><link rel="alternate" type="application/feed+json" href="https://blog.example.com/feed.json"></head></html>`,
          { status: 200, headers: { 'content-type': 'text/html' } },
        );
      }
      if (url === 'https://blog.example.com/feed.json') {
        return new Response(
          JSON.stringify({
            version: 'https://jsonfeed.org/version/1.1',
            title: 'Example Blog',
            items: [
              { id: 'old-plain', content_text: 'Old disposable post', date_published: '2026-11-01T00:00:00Z' },
              { id: 'old-pinned', content_text: 'Old pinned post', date_published: '2026-11-01T00:00:00Z' },
              { id: 'old-commented', content_text: 'Old commented post', date_published: '2026-11-01T00:00:00Z' },
              { id: 'old-reminded', content_text: 'Old reminded post', date_published: '2026-11-01T00:00:00Z' },
              { id: 'old-todo', content_text: 'Old converted todo', date_published: '2026-11-01T00:00:00Z' },
              { id: 'old-tagged', content_text: 'Old tagged post', date_published: '2026-11-01T00:00:00Z' },
              { id: 'old-saved-photo', content_text: 'Old Drive photo post', date_published: '2026-11-01T00:00:00Z' },
              { id: 'fresh-post', content_text: 'Fresh post', date_published: '2026-12-25T00:00:00Z' },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/feed+json' } },
        );
      }
      return new Response('Not found', { status: 404 });
    };

    const now = Date.parse('2026-12-16T12:00:00Z');
    const { db, signIn, call, pull } = setup({ startAt: now, webFetch });
    const ann = await signIn('ann');

    const vRes = await call(
      '/api/vaults',
      { method: 'POST', body: JSON.stringify({ name: 'News', chat: { feed: { retentionDays: 14 } } }) },
      ann.cookie,
    );
    const news = (await vRes.json()) as { id: string };

    // Paste regular site URL -> skips wp-json, auto-discovers /feed.json, and imports all 8 posts!
    const addRes = await call(
      `/api/vaults/${news.id}/feeds`,
      { method: 'POST', body: JSON.stringify({ kind: 'rss', url: 'https://blog.example.com/' }) },
      ann.cookie,
    );
    expect(addRes.status).toBe(201);
    const added = (await addRes.json()) as CreateSpaceFeedResponse;
    expect(added.feed.url).toBe('https://blog.example.com/feed.json');
    expect(added.feed.title).toBe('Example Blog');
    expect(added.imported).toBe(8);

    // Pasting another URL that discovers the same /feed.json returns 409 Conflict and leaves no broken row.
    const dupRes = await call(
      `/api/vaults/${news.id}/feeds`,
      { method: 'POST', body: JSON.stringify({ kind: 'rss', url: 'https://blog.example.com/alias/' }) },
      ann.cookie,
    );
    expect(dupRes.status).toBe(409);
    const listAfterDup = (await (await call(`/api/vaults/${news.id}/feeds`, {}, ann.cookie)).json()) as { feeds: unknown[] };
    expect(listAfterDup.feeds).toHaveLength(1);

    // Freshly imported posts (even with old publishedAt) are NOT pruned on the day they were imported.
    expect(await pruneExpiredFeedCards(db, now)).toBe(0);

    const pulled1 = (await pull(ann.cookie, 0)) as PullResponse;
    const byExt = new Map<string, { id: string; payload: string }>();
    for (const r of pulled1.records) {
      if (r.vault_id !== news.id) continue;
      const p = JSON.parse(r.payload) as { feed?: { externalId?: string } };
      if (p.feed?.externalId) byExt.set(p.feed.externalId, { id: r.id, payload: r.payload });
    }

    // Protect user-acted-on posts: pin, comment, reminder (even after sent_at), todo conversion, tag, Drive-saved photo.
    const pinnedRec = byExt.get('old-pinned')!;
    await db
      .prepare(`UPDATE cards SET payload = ? WHERE id = ?`)
      .bind(JSON.stringify({ ...JSON.parse(pinnedRec.payload), pinnedAt: now }), pinnedRec.id)
      .run();

    const commentedRec = byExt.get('old-commented')!;
    await call(`/api/cards/${commentedRec.id}/comments`, { method: 'POST', body: JSON.stringify({ body: 'Keep me!' }) }, ann.cookie);

    const remindedRec = byExt.get('old-reminded')!;
    await call(
      '/api/entry-reminders',
      { method: 'POST', body: JSON.stringify({ cardId: remindedRec.id, vaultId: news.id, remindAt: now + 3_600_000 }) },
      ann.cookie,
    );
    // Even after the reminder fires (`sent_at` set), the post remains protected.
    await db.prepare(`UPDATE entry_reminders SET sent_at = ? WHERE card_id = ?`).bind(now + 3_600_000, remindedRec.id).run();

    const todoRec = byExt.get('old-todo')!;
    await db
      .prepare(`UPDATE cards SET payload = ? WHERE id = ?`)
      .bind(JSON.stringify({ ...JSON.parse(todoRec.payload), type: 'todo', status: 'open' }), todoRec.id)
      .run();

    const taggedRec = byExt.get('old-tagged')!;
    await db
      .prepare(`UPDATE cards SET payload = ? WHERE id = ?`)
      .bind(JSON.stringify({ ...JSON.parse(taggedRec.payload), tags: ['tag-1'] }), taggedRec.id)
      .run();

    const savedPhotoRec = byExt.get('old-saved-photo')!;
    await db
      .prepare(`UPDATE cards SET payload = ? WHERE id = ?`)
      .bind(
        JSON.stringify({
          ...JSON.parse(savedPhotoRec.payload),
          content: { type: 'doc', content: [{ type: 'photo', attrs: { id: 'drive-photo-1' } }] },
        }),
        savedPhotoRec.id,
      )
      .run();

    // Insert 210 older pinned feed cards to prove pinned cards never starve SQL pruning window.
    const pinBatch = [];
    for (let i = 0; i < 210; i++) {
      pinBatch.push(
        db
          .prepare(`INSERT INTO cards (id, vault_id, updated_at, deleted, seq, payload) VALUES (?, ?, ?, 0, ?, ?)`)
          .bind(
            `pinned-bulk-${i}`,
            news.id,
            now - 60 * 86_400_000 + i,
            1000 + i,
            JSON.stringify({
              type: 'note',
              title: '',
              content: { type: 'doc', content: [{ type: 'paragraph' }] },
              tags: [],
              createdAt: now - 60 * 86_400_000,
              pinnedAt: now - 50 * 86_400_000,
              feed: { platform: 'rss', externalId: `bulk-${i}` },
            }),
          ),
      );
    }
    await db.batch(pinBatch);

    // Update `fresh-post` so it was imported 5 days before the prune run (still inside the 14-day window).
    const freshRec = byExt.get('fresh-post')!;
    const recentAt = now + 10 * 86_400_000;
    await db
      .prepare(`UPDATE cards SET updated_at = ?, payload = ? WHERE id = ?`)
      .bind(recentAt, JSON.stringify({ ...JSON.parse(freshRec.payload), createdAt: recentAt }), freshRec.id)
      .run();

    // Advance 15 days -> ONLY `old-plain` is soft-deleted; every user-acted-on post and fresh post survive!
    const pruned = await pruneExpiredFeedCards(db, now + 15 * 86_400_000);
    expect(pruned).toBe(1);

    const pulled2 = (await pull(ann.cookie, pulled1.next)) as PullResponse;
    const deletedIds = pulled2.records.filter((r) => r.deleted).map((r) => r.id);
    expect(deletedIds).toEqual([byExt.get('old-plain')!.id]);
  });

  it('subscribes to a native Taiwan PTT board, sends over18=1, filters by minPush/announcements, serves live cached comments & AI summary, and preserves PTT fields on push', async () => {
    const requestedUrls: string[] = [];
    const seenCookies: Record<string, string | null> = {};
    let extraLiveComment = false;

    const indexHtml = `
      <!DOCTYPE html>
      <html>
      <head>
        <meta charset="utf-8">
        <script>
        (() => {
          if (document.cookie.indexOf('over18=1') === -1) {
            location = 'https://www.ptt.cc/ask/over18?from=' + encodeURIComponent(location.pathname);
          }
        })();
        </script>
      </head>
      <body>
      <div class="btn-group btn-group-paging">
        <a class="btn wide" href="/bbs/Gossiping/index39000.html">&lsaquo; 上頁</a>
      </div>
      <div class="r-list-container action-bar-margin bbs-screen">
        <div class="r-ent">
          <div class="nrec"><span class="hl f1">爆</span></div>
          <div class="title"><a href="/bbs/Gossiping/M.1765872000.A.111.html">[問卦] 台灣半導體最新突破</a></div>
          <div class="meta"><div class="author">opuser</div><div class="date">12/16</div></div>
        </div>
        <div class="r-ent">
          <div class="nrec"><span class="hl f2">5</span></div>
          <div class="title"><a href="/bbs/Gossiping/M.1765872100.A.222.html">[問卦] 冷門廢文</a></div>
          <div class="meta"><div class="author">quietuser</div><div class="date">12/16</div></div>
        </div>
        <div class="r-list-sep"></div>
        <div class="r-ent">
          <div class="nrec"><span class="hl f1">爆</span></div>
          <div class="title"><a href="/bbs/Gossiping/M.1765800000.A.999.html">[公告] 八卦板規</a></div>
          <div class="meta"><div class="author">mod</div><div class="date">12/01</div></div>
        </div>
      </div>
      </body></html>
    `;

    const prevIndexHtml = `
      <div class="r-list-container action-bar-margin bbs-screen">
        <div class="r-ent">
          <div class="nrec"><span class="hl f3">42</span></div>
          <div class="title"><a href="/bbs/Gossiping/M.1765871000.A.333.html">[新聞] 昨日熱門新聞</a></div>
          <div class="meta"><div class="author">newsbot</div><div class="date">12/16</div></div>
        </div>
      </div>
    `;

    const articleHtml = (id: string, title: string, extraComment = false) => `
      <div id="main-content" class="bbs-screen bbs-content">
        <div class="article-metaline"><span class="article-meta-tag">作者</span><span class="article-meta-value">opuser (原PO)</span></div>
        <div class="article-metaline-right"><span class="article-meta-tag">看板</span><span class="article-meta-value">Gossiping</span></div>
        <div class="article-metaline"><span class="article-meta-tag">標題</span><span class="article-meta-value">${title}</span></div>
        <div class="article-metaline"><span class="article-meta-tag">時間</span><span class="article-meta-value">Wed Dec 16 12:00:00 2026</span></div>
        這是正文內容 (${id})
        https://i.imgur.com/pttimg1.jpg
        --
        <span class="f2">※ 發信站: 批踢踢實業坊(ptt.cc)</span>
        <div class="push"><span class="hl push-tag">推 </span><span class="f3 hl push-userid">alice</span><span class="f3 push-content">: 太神啦！</span><span class="push-ipdatetime"> 12/16 12:01</span></div>
        <div class="push"><span class="f1 hl push-tag">噓 </span><span class="f3 hl push-userid">bob</span><span class="f3 push-content">: 還好吧</span><span class="push-ipdatetime"> 12/16 12:02</span></div>
        <div class="push"><span class="f1 hl push-tag">→ </span><span class="f3 hl push-userid">opuser</span><span class="f3 push-content">: 補充說明一下</span><span class="push-ipdatetime"> 12/16 12:03</span></div>
        ${extraComment ? '<div class="push"><span class="hl push-tag">推 </span><span class="f3 hl push-userid">carol</span><span class="f3 push-content">: 最新即時推文</span><span class="push-ipdatetime"> 12/16 12:05</span></div>' : ''}
      </div>
    `;

    const webFetch: WebFetch = async (url, init) => {
      requestedUrls.push(url);
      const headers = new Headers(init.headers);
      seenCookies[url] = headers.get('cookie');
      if (url === 'https://www.ptt.cc/bbs/Gossiping/index.html') {
        return new Response(indexHtml, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
      }
      if (url === 'https://www.ptt.cc/bbs/Gossiping/index39000.html') {
        return new Response(prevIndexHtml, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
      }
      if (url === 'https://www.ptt.cc/bbs/Gossiping/M.1765872000.A.111.html') {
        return new Response(articleHtml('111', '[問卦] 台灣半導體最新突破', extraLiveComment), {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      }
      if (url === 'https://www.ptt.cc/bbs/Gossiping/M.1765871000.A.333.html') {
        return new Response(articleHtml('333', '[新聞] 昨日熱門新聞', false), {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
        });
      }
      return new Response('Not found', { status: 404 });
    };

    const ai: AiBinding = {
      run: async () => ({
        response: JSON.stringify({
          summary: '鄉民普遍正面看好，原PO補充了更多細節。',
          highlights: ['alice 稱讚太神啦', 'opuser 補充說明背景'],
          contrarian: 'bob 認為反應過度、還好而已。',
        }),
      }),
    };

    const start = Date.parse('2026-12-16T12:10:00Z');
    const { db, signIn, call, pull, advance } = setup({ startAt: start, webFetch, ai });
    const ann = await signIn('ann');
    const bob = await signIn('bob');
    const carol = await signIn('carol');

    // Create PTT Space with cloud AI disabled initially; add Bob as viewer.
    const vRes = await call('/api/vaults', { method: 'POST', body: JSON.stringify({ name: 'PTT 八卦' }) }, ann.cookie);
    const pttSpace = (await vRes.json()) as { id: string };
    await call(
      `/api/vaults/${pttSpace.id}/members`,
      { method: 'POST', body: JSON.stringify({ email: 'bob@example.com', role: 'viewer' }) },
      ann.cookie,
    );

    // Subscribe to Gossiping with minPush=30 and skipAnnouncements=true.
    const addRes = await call(
      `/api/vaults/${pttSpace.id}/feeds`,
      {
        method: 'POST',
        body: JSON.stringify({ kind: 'rss', pttBoard: 'Gossiping', minPush: 30, skipAnnouncements: true }),
      },
      ann.cookie,
    );
    expect(addRes.status).toBe(201);
    const added = (await addRes.json()) as CreateSpaceFeedResponse;
    expect(added.feed.platform).toBe('ptt');
    expect(added.feed.title).toBe('PTT Gossiping (≥30推)');
    expect(added.feed.url).toBe('https://www.ptt.cc/bbs/Gossiping/index.html#minPush=30');
    // Imports the `爆` post from index.html + the `42` post from prevPageUrl (skips `5` post & `[公告]`).
    expect(added.imported).toBe(2);
    expect(seenCookies['https://www.ptt.cc/bbs/Gossiping/index.html']).toBe('over18=1');
    expect(seenCookies['https://www.ptt.cc/bbs/Gossiping/M.1765872000.A.111.html']).toBe('over18=1');

    // Duplicate board (case-insensitive) returns 409.
    const dupBoard = await call(
      `/api/vaults/${pttSpace.id}/feeds`,
      { method: 'POST', body: JSON.stringify({ kind: 'rss', pttBoard: 'gossiping', minPush: 10 }) },
      ann.cookie,
    );
    expect(dupBoard.status).toBe(409);

    // Manual re-sync skips already-imported articles WITHOUT re-fetching their article HTML!
    const countBeforeResync = requestedUrls.length;
    const resync = await call(`/api/vaults/${pttSpace.id}/feeds/${added.feed.id}/sync`, { method: 'POST' }, ann.cookie);
    expect(resync.status).toBe(200);
    expect((await resync.json()) as SyncSpaceFeedResponse).toMatchObject({ imported: 0, skipped: 2 });
    const urlsDuringResync = requestedUrls.slice(countBeforeResync);
    expect(urlsDuringResync.every((u) => !u.includes('/M.'))).toBe(true);

    // Verify synced card metadata.
    const pulled = (await pull(ann.cookie, 0)) as PullResponse;
    const pttCards = pulled.records.filter((r) => r.vault_id === pttSpace.id && !r.deleted);
    expect(pttCards).toHaveLength(2);
    const hotCard = pttCards.find((r) => r.payload.includes('M.1765872000.A.111'))!;
    const hotPayload = JSON.parse(hotCard.payload) as {
      feed?: { platform: string; pttBoard?: string; pttPushLabel?: string; pttCommentCount?: number; images?: string[] };
    };
    expect(hotPayload.feed).toMatchObject({
      platform: 'ptt',
      pttBoard: 'Gossiping',
      pttCommentCount: 3,
      images: ['https://i.imgur.com/pttimg1.jpg'],
    });

    // Live comments endpoint: viewer Bob is authorized, non-member Carol gets 404.
    const carolDenied = await call(`/api/feeds/ptt/comments?cardId=${hotCard.id}`, {}, carol.cookie);
    expect(carolDenied.status).toBe(404);

    const c1Res = await call(`/api/feeds/ptt/comments?cardId=${hotCard.id}`, {}, bob.cookie);
    expect(c1Res.status).toBe(200);
    const c1 = (await c1Res.json()) as PttCommentsResponse;
    expect(c1.cached).toBe(false);
    expect(c1.board).toBe('Gossiping');
    expect(c1.authorId).toBe('opuser');
    expect(c1.pushCount).toBe(1);
    expect(c1.booCount).toBe(1);
    expect(c1.arrowCount).toBe(1);
    expect(c1.comments).toHaveLength(3);

    // 2nd call within 15s returns cached result; refresh=1 fetches live new comment.
    extraLiveComment = true;
    const c2 = (await (await call(`/api/feeds/ptt/comments?cardId=${hotCard.id}`, {}, bob.cookie)).json()) as PttCommentsResponse;
    expect(c2.cached).toBe(true);
    expect(c2.comments).toHaveLength(3);

    const c3 = (await (await call(`/api/feeds/ptt/comments?cardId=${hotCard.id}&refresh=1`, {}, bob.cookie)).json()) as PttCommentsResponse;
    expect(c3.cached).toBe(false);
    expect(c3.comments).toHaveLength(4);
    expect(c3.comments[3].userId).toBe('carol');

    // Non-PTT card returns 400.
    await db
      .prepare(`INSERT INTO cards (id, vault_id, updated_at, deleted, seq, payload) VALUES (?, ?, ?, 0, 999, ?)`)
      .bind('non-ptt-card', pttSpace.id, start, JSON.stringify({ type: 'note', title: 'Hi', content: { type: 'doc', content: [] }, tags: [], createdAt: start }))
      .run();
    const nonPtt = await call(`/api/feeds/ptt/comments?cardId=non-ptt-card`, {}, ann.cookie);
    expect(nonPtt.status).toBe(400);

    // AI comment summary requires cloud_translate = 1.
    await db.prepare(`UPDATE vaults SET cloud_translate = 0 WHERE id = ?`).bind(pttSpace.id).run();
    const sumBlocked = await call(
      '/api/feeds/ptt/comments/summarize',
      { method: 'POST', body: JSON.stringify({ cardId: hotCard.id }) },
      ann.cookie,
    );
    expect(sumBlocked.status).toBe(403);

    await db.prepare(`UPDATE vaults SET cloud_translate = 1 WHERE id = ?`).bind(pttSpace.id).run();
    advance(20_000);
    const sumRes = await call(
      '/api/feeds/ptt/comments/summarize',
      { method: 'POST', body: JSON.stringify({ cardId: hotCard.id, lang: 'zh-Hant' }) },
      ann.cookie,
    );
    expect(sumRes.status).toBe(200);
    const sumData = (await sumRes.json()) as PttCommentsSummaryResponse;
    expect(sumData.summary).toContain('鄉民');
    expect(sumData.highlights).toHaveLength(2);
    expect(sumData.contrarian).toContain('bob');
    expect(sumData.commentCount).toBe(4);
    expect(sumData.usage.used).toBe(1);

    // Push bridge preserves PTT fields for future PyPtt real-time bridge compatibility.
    const pushBridgeRes = await call(
      `/api/vaults/${pttSpace.id}/feeds`,
      { method: 'POST', body: JSON.stringify({ kind: 'push', platform: 'ptt', title: 'PyPtt Real-time' }) },
      ann.cookie,
    );
    const bridge = (await pushBridgeRes.json()) as CreateSpaceFeedResponse;
    const pttPush = await call('/api/feeds/push', {
      method: 'POST',
      headers: { authorization: `Bearer ${bridge.token}` },
      body: JSON.stringify({
        items: [
          {
            externalId: 'ptt:Stock:M.1765879999.A.ABC',
            platform: 'ptt',
            title: '[情報] 即時盤中快訊',
            text: '來自 PyPtt WebSocket',
            url: 'https://www.ptt.cc/bbs/Stock/M.1765879999.A.ABC.html',
            pttBoard: 'Stock',
            pttPushLabel: '爆',
            pttPushScore: 100,
            pttCommentCount: 152,
          },
        ],
      }),
    });
    expect(pttPush.status).toBe(200);
    const pulledPush = (await pull(ann.cookie, pulled.next)) as PullResponse;
    const pushedCard = pulledPush.records.find((r) => r.payload.includes('M.1765879999.A.ABC'))!;
    expect(JSON.parse(pushedCard.payload).feed).toMatchObject({
      platform: 'ptt',
      pttBoard: 'Stock',
      pttPushLabel: '爆',
      pttPushScore: 100,
      pttCommentCount: 152,
    });
  });

  it('supports PTT board tag/keyword/author filters (POST & PATCH), live BBS comment snapshots, and push-metric updates', async () => {
    const start = 1_765_880_000_000;
    const indexHtml = `
      <div class="r-list-container">
        <div class="r-ent">
          <div class="nrec"><span class="hl f3">42</span></div>
          <div class="title"><a href="/bbs/Stock/M.1765880100.A.AAA.html">[標的] 2330 台積電法說多</a></div>
          <div class="meta"><div class="author">trader1</div><div class="date">12/16</div></div>
        </div>
        <div class="r-ent">
          <div class="nrec"><span class="hl f3">88</span></div>
          <div class="title"><a href="/bbs/Stock/M.1765880200.A.BBB.html">[閒聊] 今天天氣真好</a></div>
          <div class="meta"><div class="author">other</div><div class="date">12/16</div></div>
        </div>
      </div>`;
    const articleHtml = `
      <div id="main-content">
        <div class="article-metaline"><span class="article-meta-tag">作者</span><span class="article-meta-value">trader1 (Chip)</span></div>
        <div class="article-metaline"><span class="article-meta-tag">標題</span><span class="article-meta-value">[標的] 2330 台積電法說多</span></div>
        看好 Q4 毛利率！
        --
        ※ 發信站: 批踢踢實業坊(ptt.cc)
        <div class="push"><span class="hl push-tag">推 </span><span class="push-userid">u1</span><span class="push-content">: 已上車</span><span class="push-ipdatetime">12/16 10:00</span></div>
      </div>`;

    const webFetch: WebFetch = async (url) => {
      if (url === 'https://www.ptt.cc/bbs/Stock/index.html') return new Response(indexHtml, { status: 200 });
      if (url === 'https://www.ptt.cc/bbs/Stock/M.1765880100.A.AAA.html') return new Response(articleHtml, { status: 200 });
      return new Response('Not found yet on web mirror', { status: 404 });
    };

    const { signIn, call, pull, advance } = setup({ startAt: start, webFetch });
    const ann = await signIn('ann');
    const vRes = await call('/api/vaults', { method: 'POST', body: JSON.stringify({ name: 'PTT Stock' }) }, ann.cookie);
    const space = (await vRes.json()) as { id: string };

    // Subscribe with titleTags + keywords + authors filter -> only 1 of 2 posts matches.
    const createRes = await call(
      `/api/vaults/${space.id}/feeds`,
      {
        method: 'POST',
        body: JSON.stringify({
          kind: 'rss',
          pttBoard: 'Stock',
          minPush: 30,
          titleTags: ['[標的]', '情報'],
          keywords: ['台積電'],
          authors: ['trader1'],
        }),
      },
      ann.cookie,
    );
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as CreateSpaceFeedResponse;
    expect(created.imported).toBe(1);
    expect(created.feed.url).toContain('tags=');
    expect(created.feed.url).toContain('authors=trader1');

    // PATCH updates PTT board filters cleanly without recreating the feed.
    const patchRes = await call(
      `/api/vaults/${space.id}/feeds/${created.feed.id}`,
      { method: 'PATCH', body: JSON.stringify({ minPush: 10, titleTags: [], keywords: [], authors: [] }) },
      ann.cookie,
    );
    expect(patchRes.status).toBe(200);
    const patched = (await patchRes.json()) as CreateSpaceFeedResponse;
    expect(patched.feed.url).toBe('https://www.ptt.cc/bbs/Stock/index.html#minPush=10');

    // Create a PyPtt real-time push bridge and push a brand-new BBS article with live comments (404 on www.ptt.cc).
    const bridgeRes = await call(
      `/api/vaults/${space.id}/feeds`,
      { method: 'POST', body: JSON.stringify({ kind: 'push', platform: 'ptt', title: 'PyPtt Live' }) },
      ann.cookie,
    );
    const bridge = (await bridgeRes.json()) as CreateSpaceFeedResponse;

    const push1Res = await call('/api/feeds/push', {
      method: 'POST',
      headers: { authorization: `Bearer ${bridge.token}` },
      body: JSON.stringify({
        items: [
          {
            externalId: 'ptt:Stock:M.1765880555.A.LIVE',
            platform: 'ptt',
            pttBoard: 'Stock',
            author: 'liveop (Live)',
            title: '[LIVE] 盤中即時串',
            text: 'BBS 即時開盤觀察',
            url: 'https://www.ptt.cc/bbs/Stock/M.1765880555.A.LIVE.html',
            publishedAt: start,
            pttComments: [
              { tag: '推', userId: 'a1', content: '頭推', time: '12/16 09:00' },
              { tag: '推', userId: 'a2', content: '來了', time: '12/16 09:01' },
            ],
          },
        ],
      }),
    });
    expect(push1Res.status).toBe(200);
    const push1 = (await push1Res.json()) as { imported: number; updated: number; cardIds: string[] };
    expect(push1.imported).toBe(1);
    expect(push1.updated).toBe(0);
    const liveCardId = push1.cardIds[0];

    // GET /api/feeds/ptt/comments serves instant BBS snapshot even though www.ptt.cc returns 404!
    const liveComments1 = (await (
      await call(`/api/feeds/ptt/comments?cardId=${liveCardId}`, {}, ann.cookie)
    ).json()) as PttCommentsResponse;
    expect(liveComments1.source).toBe('bbs');
    expect(liveComments1.pushCount).toBe(2);
    expect(liveComments1.comments).toHaveLength(2);

    // Re-pushing the same article with more comments updates push badge & BBS snapshot without duplicating the card.
    advance(90_000);
    const push2Res = await call('/api/feeds/push', {
      method: 'POST',
      headers: { authorization: `Bearer ${bridge.token}` },
      body: JSON.stringify({
        items: [
          {
            externalId: 'ptt:Stock:M.1765880555.A.LIVE',
            platform: 'ptt',
            pttBoard: 'Stock',
            author: 'liveop (Live)',
            title: '[LIVE] 盤中即時串',
            text: 'BBS 即時開盤觀察',
            url: 'https://www.ptt.cc/bbs/Stock/M.1765880555.A.LIVE.html',
            publishedAt: start,
            pttPushScore: 100,
            pttPushLabel: '爆',
            pttComments: [
              { tag: '推', userId: 'a1', content: '頭推', time: '12/16 09:00' },
              { tag: '推', userId: 'a2', content: '來了', time: '12/16 09:01' },
              { tag: '推', userId: 'a3', content: '噴爆了', time: '12/16 09:02' },
            ],
          },
        ],
      }),
    });
    expect(push2Res.status).toBe(200);
    const push2 = (await push2Res.json()) as { imported: number; updated: number };
    expect(push2.imported).toBe(0);
    expect(push2.updated).toBe(1);

    const pulled = (await pull(ann.cookie, 0)) as PullResponse;
    const liveRecords = pulled.records.filter((r) => r.id === liveCardId);
    expect(liveRecords).toHaveLength(1);
    expect(JSON.parse(liveRecords[0].payload).feed).toMatchObject({
      pttPushLabel: '爆',
      pttPushScore: 100,
      pttCommentCount: 3,
    });

    const liveComments2 = (await (
      await call(`/api/feeds/ptt/comments?cardId=${liveCardId}&refresh=1`, {}, ann.cookie)
    ).json()) as PttCommentsResponse;
    expect(liveComments2.source).toBe('bbs');
    expect(liveComments2.comments).toHaveLength(3);
    expect(liveComments2.comments[2].content).toBe('噴爆了');
  });

  it('persists uncapped >500 viral PTT comment totals on live comments fetch without overwriting on viewer/broadcast-restricted reads', async () => {
    const viralArticleUrl = 'https://www.ptt.cc/bbs/Gossiping/M.1765880999.A.VIR.html';
    const pushesHtml = Array.from({ length: 525 }, (_, i) =>
      `<div class="push"><span class="hl push-tag">推 </span><span class="f3 hl push-userid">u${i}</span><span class="f3 push-content">: comment ${i}</span><span class="push-ipdatetime"> 12/16 10:00</span></div>`,
    ).join('');
    const viralArticleHtml = `<!DOCTYPE html><html><body><div id="main-content">
      <div class="article-metaline"><span class="article-meta-tag">作者</span><span class="article-meta-value">viralop (Viral)</span></div>
      <div class="article-metaline"><span class="article-meta-tag">標題</span><span class="article-meta-value">[爆卦] 超級熱門文</span></div>
      <div class="article-metaline"><span class="article-meta-tag">時間</span><span class="article-meta-value">Tue Dec 16 10:00:00 2025</span></div>
      超級熱門內容
      ${pushesHtml}
    </div></body></html>`;

    const webFetch: WebFetch = async (url) => {
      if (url === viralArticleUrl) {
        return new Response(viralArticleHtml, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
      }
      return new Response('not found', { status: 404 });
    };

    const { call, signIn, pull } = setup({ webFetch });
    const ann = await signIn('ann');
    const bridge = (await (
      await call(
        `/api/vaults/${ann.vault}/feeds`,
        { method: 'POST', body: JSON.stringify({ kind: 'push', platform: 'ptt', title: 'PTT Bridge' }) },
        ann.cookie,
      )
    ).json()) as CreateSpaceFeedResponse;

    const pushRes = await call('/api/feeds/push', {
      method: 'POST',
      headers: { authorization: `Bearer ${bridge.token}` },
      body: JSON.stringify({
        items: [
          {
            externalId: 'ptt:Gossiping:M.1765880999.A.VIR',
            platform: 'ptt',
            pttBoard: 'Gossiping',
            author: 'viralop (Viral)',
            title: '[爆卦] 超級熱門文',
            text: '超級熱門內容',
            url: viralArticleUrl,
            pttPushScore: 100,
            pttPushLabel: '爆',
            pttCommentCount: 0,
          },
        ],
      }),
    });
    expect(pushRes.status).toBe(200);
    const pushed = (await pushRes.json()) as { cardIds: string[] };
    const viralCardId = pushed.cardIds[0];

    const commentsRes = (await (
      await call(`/api/feeds/ptt/comments?cardId=${viralCardId}`, {}, ann.cookie)
    ).json()) as PttCommentsResponse;
    expect(commentsRes.comments).toHaveLength(500);
    expect(commentsRes.pushCount).toBe(525);

    const pulled = (await pull(ann.cookie, 0)) as PullResponse;
    const rec = pulled.records.find((r) => r.id === viralCardId);
    expect(rec).toBeDefined();
    expect(JSON.parse(rec!.payload).feed.pttCommentCount).toBe(525);
  });

  it('reports an age-gate error only when ptt.cc returns an interstitial without board markup', async () => {
    const webFetch: WebFetch = async () =>
      new Response(
        '<!DOCTYPE html><html><body><div class="over18-notice"><p>本網站已依網站內容分級規定處理</p><button class="btn-big" name="yes">我同意，我已年滿十八歲</button></div></body></html>',
        { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } },
      );
    const { call, signIn } = setup({ webFetch });
    const ann = await signIn('ann');
    const created = (await (
      await call(
        `/api/vaults/${ann.vault}/feeds`,
        {
          method: 'POST',
          body: JSON.stringify({ kind: 'rss', pttBoard: 'Gossiping' }),
        },
        ann.cookie,
      )
    ).json()) as CreateSpaceFeedResponse;
    expect(created.imported).toBe(0);
    expect(created.feed.lastError).toMatch(/age verification gate/i);
  });

  it('prevents pruning starvation behind tagged/reacted/photo cards, survives stray malformed JSON payloads, canonicalizes PTT bridge externalId casing, and preserves admin feed renames on sync', async () => {
    const start = Date.parse('2026-12-18T10:00:00Z');
    const webFetch: WebFetch = async () =>
      new Response(
        JSON.stringify({
          version: 'https://jsonfeed.org/version/1.1',
          title: 'Upstream Auto Title',
          items: [{ id: 'item-1', content_text: 'Hello', date_published: '2026-12-18T09:00:00Z' }],
        }),
        { status: 200, headers: { 'content-type': 'application/feed+json' } },
      );

    const { db, call, signIn } = setup({ startAt: start, webFetch });
    const ann = await signIn('ann');
    const space = (await (
      await call(
        '/api/vaults',
        { method: 'POST', body: JSON.stringify({ name: 'HardeningSpace', chat: { feed: { retentionDays: 7 } } }) },
        ann.cookie,
      )
    ).json()) as { id: string };

    // 1. Admin rename is preserved even when upstream feed reports a different title on sync.
    const added = (await (
      await call(
        `/api/vaults/${space.id}/feeds`,
        { method: 'POST', body: JSON.stringify({ kind: 'rss', url: 'https://blog.example.com/feed.json', syncNow: false }) },
        ann.cookie,
      )
    ).json()) as CreateSpaceFeedResponse;
    await call(
      `/api/vaults/${space.id}/feeds/${added.feed.id}`,
      { method: 'PATCH', body: JSON.stringify({ title: 'My Custom Title' }) },
      ann.cookie,
    );
    const synced = (await (
      await call(`/api/vaults/${space.id}/feeds/${added.feed.id}/sync`, { method: 'POST' }, ann.cookie)
    ).json()) as SyncSpaceFeedResponse;
    expect(synced.feed.title).toBe('My Custom Title');

    // 2. Push bridge canonicalizes PTT externalId board casing from URL so `stock` vs `Stock` deduplicate cleanly.
    const bridge = (await (
      await call(
        `/api/vaults/${space.id}/feeds`,
        { method: 'POST', body: JSON.stringify({ kind: 'push', platform: 'ptt', title: 'PTT Case Bridge' }) },
        ann.cookie,
      )
    ).json()) as CreateSpaceFeedResponse;
    const p1 = await call('/api/feeds/push', {
      method: 'POST',
      headers: { authorization: `Bearer ${bridge.token}` },
      body: JSON.stringify({
        items: [
          {
            externalId: 'ptt:stock:M.1766000001.A.001',
            platform: 'ptt',
            pttBoard: 'stock',
            title: 'Case dedupe',
            text: 'Body',
            url: 'https://www.ptt.cc/bbs/Stock/M.1766000001.A.001.html',
          },
        ],
      }),
    });
    expect(await p1.json()).toMatchObject({ imported: 1, skipped: 0 });
    const p2 = await call('/api/feeds/push', {
      method: 'POST',
      headers: { authorization: `Bearer ${bridge.token}` },
      body: JSON.stringify({
        items: [
          {
            externalId: 'ptt:STOCK:M.1766000001.A.001',
            platform: 'ptt',
            pttBoard: 'Stock',
            title: 'Case dedupe',
            text: 'Body',
            url: 'https://www.ptt.cc/bbs/Stock/M.1766000001.A.001.html',
          },
        ],
      }),
    });
    expect(await p2.json()).toMatchObject({ imported: 0, skipped: 1 });

    // 3. Insert 210 older tagged feed cards + 1 stray malformed JSON payload + 1 eligible old plain card.
    const oldAt = start - 30 * 86_400_000;
    const batch = [];
    for (let i = 0; i < 210; i++) {
      batch.push(
        db
          .prepare(`INSERT INTO cards (id, vault_id, updated_at, deleted, seq, payload) VALUES (?, ?, ?, 0, ?, ?)`)
          .bind(
            `tagged-bulk-${i}`,
            space.id,
            oldAt + i,
            2000 + i,
            JSON.stringify({
              type: 'note',
              title: '',
              content: { type: 'doc', content: [{ type: 'paragraph' }] },
              tags: ['keep-me'],
              createdAt: oldAt,
              feed: { platform: 'rss', externalId: `tbulk-${i}` },
            }),
          ),
      );
    }
    batch.push(
      db
        .prepare(`INSERT INTO cards (id, vault_id, updated_at, deleted, seq, payload) VALUES (?, ?, ?, 0, 2500, ?)`)
        .bind('non-json-card', space.id, oldAt, 'enc:v1:opaque-ciphertext-payload'),
      db
        .prepare(`INSERT INTO cards (id, vault_id, updated_at, deleted, seq, payload) VALUES (?, ?, ?, 0, 2501, ?)`)
        .bind(
          'eligible-old-plain',
          space.id,
          oldAt + 1000,
          JSON.stringify({
            type: 'note',
            title: 'Disposable',
            content: { type: 'doc', content: [{ type: 'paragraph' }] },
            tags: [],
            createdAt: oldAt,
            feed: { platform: 'rss', externalId: 'old-plain-x' },
          }),
        ),
    );
    await db.batch(batch);

    const pruned = await pruneExpiredFeedCards(db, start);
    expect(pruned).toBe(1);
    const plainRow = await db.prepare(`SELECT deleted FROM cards WHERE id = 'eligible-old-plain'`).first<{ deleted: number }>();
    const nonJsonRow = await db.prepare(`SELECT deleted FROM cards WHERE id = 'non-json-card'`).first<{ deleted: number }>();
    expect(plainRow?.deleted).toBe(1);
    expect(nonJsonRow?.deleted).toBe(0);
  });

  it('preserves PTT ANSI text styles on native board sync, ANSI push bridge, and upgrades existing plain PTT cards on live fetch', async () => {
    const start = Date.parse('2026-12-20T08:00:00Z');
    const styledUrl = 'https://www.ptt.cc/bbs/Stock/M.1766217600.A.555.html';
    const legacyUrl = 'https://www.ptt.cc/bbs/Stock/M.1766217500.A.444.html';
    const deletedUpstreamUrl = 'https://www.ptt.cc/bbs/Stock/M.1766217400.A.333.html';
    const indexHtml = `
      <div class="r-list-container action-bar-margin bbs-screen">
        <div class="r-ent">
          <div class="nrec"><span class="hl f3">52</span></div>
          <div class="title"><a href="/bbs/Stock/M.1766217600.A.555.html">[標的] 2330 重點分析</a></div>
          <div class="meta"><div class="author">stockop</div><div class="date">12/20</div></div>
        </div>
      </div>
    `;
    const styledArticleHtml = `
      <div id="main-content" class="bbs-screen bbs-content">
        <div class="article-metaline"><span class="article-meta-tag">作者</span><span class="article-meta-value">stockop (分析師)</span></div>
        <div class="article-metaline-right"><span class="article-meta-tag">看板</span><span class="article-meta-value">Stock</span></div>
        <div class="article-metaline"><span class="article-meta-tag">標題</span><span class="article-meta-value">[標的] 2330 重點分析</span></div>
        <div class="article-metaline"><span class="article-meta-tag">時間</span><span class="article-meta-value">Sun Dec 20 16:00:00 2026</span></div>
        標的：<span class="f1 hl">2330 台積電</span>
        <span class="b4 f3 hl">藍底黃字重點</span>
        --
        <span class="f2">※ 發信站: 批踢踢實業坊(ptt.cc)</span>
        <div class="push"><span class="hl push-tag">推 </span><span class="f3 hl push-userid">u1</span><span class="f3 push-content">: 推分析</span><span class="push-ipdatetime"> 12/20 16:05</span></div>
      </div>
    `;
    const legacyArticleHtml = `
      <div id="main-content" class="bbs-screen bbs-content">
        <div class="article-metaline"><span class="article-meta-tag">作者</span><span class="article-meta-value">oldop (舊文)</span></div>
        <div class="article-metaline-right"><span class="article-meta-tag">看板</span><span class="article-meta-value">Stock</span></div>
        <div class="article-metaline"><span class="article-meta-tag">標題</span><span class="article-meta-value">[心得] 舊文升級</span></div>
        <div class="article-metaline"><span class="article-meta-tag">時間</span><span class="article-meta-value">Sun Dec 20 15:50:00 2026</span></div>
        <span class="f3 hl">舊文補上亮黃重點</span>
        --
        <span class="f2">※ 發信站: 批踢踢實業坊(ptt.cc)</span>
      </div>
    `;
    const deletedUpstreamHtml = `
      <div id="main-content" class="bbs-screen bbs-content">
        <div class="article-metaline"><span class="article-meta-tag">作者</span><span class="article-meta-value">oldop (舊文)</span></div>
        <div class="article-metaline-right"><span class="article-meta-tag">看板</span><span class="article-meta-value">Stock</span></div>
        <div class="article-metaline"><span class="article-meta-tag">標題</span><span class="article-meta-value">[心得] 已刪文測試</span></div>
        <div class="article-metaline"><span class="article-meta-tag">時間</span><span class="article-meta-value">Sun Dec 20 15:40:00 2026</span></div>
        <span class="f1">已刪文</span>
        --
        <span class="f2">※ 發信站: 批踢踢實業坊(ptt.cc)</span>
      </div>
    `;
    const webFetch: WebFetch = async (url) => {
      if (url === 'https://www.ptt.cc/bbs/Stock/index.html') return new Response(indexHtml, { status: 200 });
      if (url === styledUrl) return new Response(styledArticleHtml, { status: 200 });
      if (url === legacyUrl) return new Response(legacyArticleHtml, { status: 200 });
      if (url === deletedUpstreamUrl) return new Response(deletedUpstreamHtml, { status: 200 });
      return new Response('Not found', { status: 404 });
    };

    const { signIn, call, pull } = setup({ startAt: start, webFetch });
    const ann = await signIn('ann');
    const vRes = await call('/api/vaults', { method: 'POST', body: JSON.stringify({ name: 'PTT Stock' }) }, ann.cookie);
    const space = (await vRes.json()) as { id: string };

    // 1. Native PTT board sync persists pttStyle marks directly in card.content.
    const addBoard = await call(
      `/api/vaults/${space.id}/feeds`,
      { method: 'POST', body: JSON.stringify({ kind: 'rss', pttBoard: 'Stock', minPush: 0 }) },
      ann.cookie,
    );
    expect(addBoard.status).toBe(201);

    // 2. Push bridge parses ANSI SGR codes into pttStyle marks even when platform is inherited from the feed (no per-item platform/URL);
    //    also push plain-text legacy PTT cards to verify safe in-place upgrade vs upstream-deletion preservation.
    const addPush = await call(
      `/api/vaults/${space.id}/feeds`,
      { method: 'POST', body: JSON.stringify({ kind: 'push', platform: 'ptt', title: 'PyPtt' }) },
      ann.cookie,
    );
    const { token } = (await addPush.json()) as { token: string };
    const pushRes = await call('/api/feeds/push', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        items: [
          {
            externalId: 'ptt:Stock:M.1766217700.A.666',
            title: '[情報] ANSI 推文',
            text: '\x1b[1;31m漲停板\x1b[m 一般文字',
            publishedAt: start,
          },
          {
            externalId: 'ptt:Stock:M.1766217500.A.444',
            platform: 'ptt',
            title: '[心得] 舊文升級',
            text: '舊文補上亮黃重點',
            url: legacyUrl,
            publishedAt: start - 60_000,
          },
          {
            externalId: 'ptt:Stock:M.1766217400.A.333',
            platform: 'ptt',
            title: '[心得] 已刪文測試',
            text: '珍貴的已備份原文內容不能被覆蓋',
            url: deletedUpstreamUrl,
            publishedAt: start - 120_000,
          },
        ],
      }),
    });
    expect(pushRes.status).toBe(200);

    const p1 = (await pull(ann.cookie, 0)) as PullResponse;
    const syncedCard = p1.records.find((r) => r.payload.includes('M.1766217600.A.555'))!;
    expect(syncedCard.payload).toContain('"type":"pttStyle"');
    expect(syncedCard.payload).toContain('"fg":"f1"');
    expect(syncedCard.payload).toContain('"bg":"b4"');

    const ansiCard = p1.records.find((r) => r.payload.includes('M.1766217700.A.666'))!;
    expect(ansiCard.payload).toContain('"type":"pttStyle"');
    expect(ansiCard.payload).toContain('"fg":"f1"');
    expect(ansiCard.payload).not.toContain('\\u001b');

    // 3. Opening the legacy plain-text card with matching text upgrades card.content with pttStyle marks even with 0 comments!
    const legacyCard = p1.records.find((r) => r.payload.includes('M.1766217500.A.444'))!;
    expect(legacyCard.payload).not.toContain('"type":"pttStyle"');
    const commentsRes = await call(`/api/feeds/ptt/comments?cardId=${legacyCard.id}`, {}, ann.cookie);
    expect(commentsRes.status).toBe(200);

    // 4. Opening a card whose upstream post was wiped ("已刪文") does NOT clobber the archived original body!
    const archivedCard = p1.records.find((r) => r.payload.includes('M.1766217400.A.333'))!;
    const delCommentsRes = await call(`/api/feeds/ptt/comments?cardId=${archivedCard.id}`, {}, ann.cookie);
    expect(delCommentsRes.status).toBe(200);

    const p2 = (await pull(ann.cookie, 0)) as PullResponse;
    const upgradedLegacy = p2.records.find((r) => r.id === legacyCard.id)!;
    expect(upgradedLegacy.payload).toContain('"type":"pttStyle"');
    expect(upgradedLegacy.payload).toContain('"fg":"f3"');
    const preservedArchived = p2.records.find((r) => r.id === archivedCard.id)!;
    expect(preservedArchived.payload).toContain('珍貴的已備份原文內容不能被覆蓋');
    expect(preservedArchived.payload).not.toContain('已刪文"');
  });

  it('clears feed posts via POST /vaults/:vaultId/feeds/clear, preserves pinned & manual notes, resets dedupe for fresh refetch, and enforces admin/unencrypted checks', async () => {
    const start = Date.parse('2026-12-20T10:00:00Z');
    const { db, call, signIn, pull } = setup({ startAt: start });
    const ann = await signIn('ann');
    const bob = await signIn('bob');

    const space = (await (
      await call(
        '/api/vaults',
        { method: 'POST', body: JSON.stringify({ name: 'Dcard Clear Test', chat: { feed: { enabled: true } } }) },
        ann.cookie,
      )
    ).json()) as { id: string };

    // Share with Bob as editor (non-admin) -> must get 403 on clear
    await call(
      `/api/vaults/${space.id}/members`,
      { method: 'POST', body: JSON.stringify({ email: 'bob@example.com', role: 'editor' }) },
      ann.cookie,
    );
    const forbidden = await call(
      `/api/vaults/${space.id}/feeds/clear`,
      { method: 'POST', body: JSON.stringify({ keepPinned: true }) },
      bob.cookie,
    );
    expect(forbidden.status).toBe(403);

    // Create a Dcard push bridge and push 2 feed posts (1 will be pinned, 1 unpinned) + 1 manual note
    const bridge = (await (
      await call(
        `/api/vaults/${space.id}/feeds`,
        { method: 'POST', body: JSON.stringify({ kind: 'push', platform: 'dcard', title: 'Dcard Bridge' }) },
        ann.cookie,
      )
    ).json()) as CreateSpaceFeedResponse;

    const push1 = (await (
      await call('/api/feeds/push', {
        method: 'POST',
        headers: { authorization: `Bearer ${bridge.token}` },
        body: JSON.stringify({
          items: [
            {
              externalId: 'dcard:257111001',
              platform: 'dcard',
              dcardForum: 'tech_job',
              author: '匿名',
              title: '舊版匿名貼文',
              text: '需要重新抓取作者',
              url: 'https://www.dcard.tw/f/tech_job/p/257111001',
            },
            {
              externalId: 'dcard:257111002',
              platform: 'dcard',
              dcardForum: 'tech_job',
              author: '國立臺灣大學',
              title: '已釘選的重要貼文',
              text: '釘選應該被保留',
              url: 'https://www.dcard.tw/f/tech_job/p/257111002',
            },
          ],
        }),
      })
    ).json()) as { imported: number; cardIds: string[] };
    expect(push1.imported).toBe(2);
    const [unpinnedCardId, pinnedCardId] = push1.cardIds;

    // Pin the second feed card and insert a manual note into the same space
    const pinnedRow = await db.prepare(`SELECT payload FROM cards WHERE id = ?`).bind(pinnedCardId).first<{ payload: string }>();
    const pinnedParsed = JSON.parse(pinnedRow!.payload);
    pinnedParsed.pinnedAt = start;
    await db.prepare(`UPDATE cards SET payload = ? WHERE id = ?`).bind(JSON.stringify(pinnedParsed), pinnedCardId).run();

    await db
      .prepare(`INSERT INTO cards (id, vault_id, updated_at, deleted, seq, payload) VALUES (?, ?, ?, 0, 999, ?)`)
      .bind(
        'manual-note-1',
        space.id,
        start,
        JSON.stringify({ type: 'note', title: 'Manual note', content: { type: 'doc', content: [] }, createdAt: start }),
      )
      .run();

    // Clear with keepPinned: true -> removes only unpinned feed card, keeps pinned feed card & manual note
    const clear1Res = await call(
      `/api/vaults/${space.id}/feeds/clear`,
      { method: 'POST', body: JSON.stringify({ keepPinned: true }) },
      ann.cookie,
    );
    expect(clear1Res.status).toBe(200);
    const clear1 = (await clear1Res.json()) as { cleared: number; keptPinned: number };
    expect(clear1).toEqual({ cleared: 1, keptPinned: 1, keptSaved: 0 });

    const pulled1 = (await pull(ann.cookie, 0)) as PullResponse;
    expect(pulled1.records.find((r) => r.id === unpinnedCardId)?.deleted).toBe(true);
    expect(pulled1.records.find((r) => r.id === pinnedCardId)?.deleted).toBe(false);
    expect(pulled1.records.find((r) => r.id === 'manual-note-1')?.deleted).toBe(false);

    // Re-pushing the cleared externalId imports fresh (dedupe row was cleaned!) with upgraded real author
    const push2 = (await (
      await call('/api/feeds/push', {
        method: 'POST',
        headers: { authorization: `Bearer ${bridge.token}` },
        body: JSON.stringify({
          items: [
            {
              externalId: 'dcard:257111001',
              platform: 'dcard',
              dcardForum: 'tech_job',
              author: '國立清華大學 資訊工程學系',
              title: '舊版匿名貼文',
              text: '需要重新抓取作者',
              url: 'https://www.dcard.tw/f/tech_job/p/257111001',
              dcardCollectionCount: 42,
            },
          ],
        }),
      })
    ).json()) as { imported: number; cardIds: string[] };
    expect(push2.imported).toBe(1);
    const pulled2 = (await pull(ann.cookie, 0)) as PullResponse;
    const fresh = pulled2.records.find((r) => r.id === push2.cardIds[0]);
    expect(fresh).toBeDefined();
    expect(JSON.parse(fresh!.payload).feed).toMatchObject({
      author: '國立清華大學 資訊工程學系',
      dcardCollectionCount: 42,
    });

    // Clear with keepPinned: false -> clears BOTH pinned and unpinned feed cards, still keeps manual note
    const clear2Res = await call(
      `/api/vaults/${space.id}/feeds/clear`,
      { method: 'POST', body: JSON.stringify({ keepPinned: false }) },
      ann.cookie,
    );
    expect(clear2Res.status).toBe(200);
    expect(await clear2Res.json()).toEqual({ cleared: 2, keptPinned: 0, keptSaved: 0 });
    const manualAfter = await db.prepare(`SELECT deleted FROM cards WHERE id = 'manual-note-1'`).first<{ deleted: number }>();
    expect(manualAfter?.deleted).toBe(0);

    // Encrypted spaces reject clear with 409
    const encSpace = (await (
      await call('/api/vaults', { method: 'POST', body: JSON.stringify({ name: 'Secret E2EE' }) }, ann.cookie)
    ).json()) as { id: string };
    await db.prepare(`UPDATE vaults SET encryption = '{"v":1}' WHERE id = ?`).bind(encSpace.id).run();
    const encClear = await call(
      `/api/vaults/${encSpace.id}/feeds/clear`,
      { method: 'POST', body: JSON.stringify({ keepPinned: true }) },
      ann.cookie,
    );
    expect(encClear.status).toBe(409);
  });

  it('turns away the counts of a Dcard post read as having a million likes, and repairs those stored', async () => {
    const { call, signIn, pull, db } = setup({ startAt: Date.parse('2026-12-29T02:45:00Z') });
    const ann = await signIn('ann');
    const space = (await (
      await call('/api/vaults', { method: 'POST', body: JSON.stringify({ name: 'Dcard', chat: { feed: { enabled: true } } }) }, ann.cookie)
    ).json()) as { id: string };
    const bridge = (await (
      await call(`/api/vaults/${space.id}/feeds`, { method: 'POST', body: JSON.stringify({ kind: 'push', platform: 'dcard', title: 'Dcard' }) }, ann.cookie)
    ).json()) as { token: string };
    const push = (counts: Record<string, number>, id = '262655304') =>
      call('/api/feeds/push', {
        method: 'POST',
        headers: { authorization: `Bearer ${bridge.token}` },
        body: JSON.stringify({
          items: [{ externalId: `dcard:${id}`, platform: 'dcard', title: `Post ${id}`, text: 'Words', url: `https://www.dcard.tw/f/talk/p/${id}`, ...counts }],
        }),
      });
    const feeds = async () =>
      (await pull(ann.cookie)).records
        .filter((r) => r.vault_id === space.id)
        .map((r) => ({ seq: r.seq, feed: (JSON.parse(r.payload!) as { feed: Record<string, unknown> }).feed }));

    await push({ dcardLikeCount: 42_000_000, dcardCommentCount: 1, dcardCollectionCount: 3 });
    expect((await feeds())[0].feed).not.toHaveProperty('dcardLikeCount');
    expect((await feeds())[0].feed).not.toHaveProperty('dcardCommentCount');
    expect((await feeds())[0].feed).not.toHaveProperty('dcardCollectionCount');

    await push({ dcardLikeCount: 3302, dcardCommentCount: 48 }, '262640329');
    await push({ dcardLikeCount: 5, dcardCommentCount: 1 }, '262651436');
    // Two as they were stored before.
    db.raw.exec(`UPDATE cards SET payload = json_set(payload, '$.feed.dcardLikeCount', 1000000, '$.feed.dcardCommentCount', 1)
      WHERE payload LIKE '%262655304%' OR payload LIKE '%262651436%'`);
    // And one by someone named "1111".
    await push({ dcardLikeCount: 5, dcardCommentCount: 2 }, '262652997');
    db.raw.exec(`UPDATE cards SET payload = json_set(payload, '$.feed.dcardLikeCount', 1111, '$.feed.author', 'K') WHERE payload LIKE '%262652997%'`);
    const before = await feeds();
    const last = Math.max(...before.map((c) => c.seq));
    db.raw.exec(readFileSync(new URL('../migrations/0082_dcard_misread.sql', import.meta.url), 'utf8'));

    const after = await feeds();
    const repaired = after.filter((c) => c.feed.externalId !== 'dcard:262640329');
    expect(repaired.map((c) => c.seq).sort((a, b) => a - b)).toEqual([last + 1, last + 2, last + 3]);
    expect(repaired.map((c) => c.feed.author).filter(Boolean)).toEqual(['1111']);
    for (const c of repaired) {
      expect(c.feed).not.toHaveProperty('dcardLikeCount');
      expect(c.feed).not.toHaveProperty('dcardCommentCount');
    }
    expect(after.find((c) => c.feed.externalId === 'dcard:262640329')).toEqual(before.find((c) => c.feed.externalId === 'dcard:262640329'));

    // The next true reading takes its place.
    await push({ dcardLikeCount: 2, dcardCommentCount: 3 });
    expect((await feeds()).find((c) => c.feed.externalId === 'dcard:262655304')?.feed).toMatchObject({ dcardLikeCount: 2, dcardCommentCount: 3 });
  });

  it('keeps a Dcard author without the badge for their first post, and repairs those stored', async () => {
    const { call, signIn, pull, db } = setup({ startAt: Date.parse('2026-12-29T02:45:00Z') });
    const ann = await signIn('ann');
    const space = (await (
      await call('/api/vaults', { method: 'POST', body: JSON.stringify({ name: 'Dcard', chat: { feed: { enabled: true } } }) }, ann.cookie)
    ).json()) as { id: string };
    const bridge = (await (
      await call(`/api/vaults/${space.id}/feeds`, { method: 'POST', body: JSON.stringify({ kind: 'push', platform: 'dcard', title: 'Dcard' }) }, ann.cookie)
    ).json()) as { token: string };
    const names: Record<string, string> = {
      '成為 工程師 的第一篇內容 工程師': '工程師',
      '成為 AI 人工智慧工程師 的第一篇內容 AI 人工智慧工程師': 'AI 人工智慧工程師',
      '成為 軟體工程師 的第一篇內容': '軟體工程師',
      '國立清華大學 資訊工程研究所': '國立清華大學 資訊工程研究所',
    };
    const items = Object.keys(names).map((author, i) => ({
      externalId: `dcard:26265677${i}`,
      platform: 'dcard',
      author,
      title: `Post ${i}`,
      text: 'Words',
      url: `https://www.dcard.tw/f/tech_job/p/26265677${i}`,
    }));
    await call('/api/feeds/push', { method: 'POST', headers: { authorization: `Bearer ${bridge.token}` }, body: JSON.stringify({ items }) });
    const authors = async () => {
      const cards = (await pull(ann.cookie)).records.filter((r) => r.vault_id === space.id);
      const feeds = cards.map((r) => ({ seq: r.seq, feed: (JSON.parse(r.payload!) as { feed: { author: string; externalId: string } }).feed }));
      return feeds.sort((a, b) => a.feed.externalId.localeCompare(b.feed.externalId)).map((c) => ({ seq: c.seq, author: c.feed.author }));
    };
    expect((await authors()).map((a) => a.author)).toEqual(Object.values(names));

    for (const item of items) {
      db.raw.prepare(`UPDATE cards SET payload = json_set(payload, '$.feed.author', ?) WHERE payload LIKE ?`).run(item.author, `%${item.externalId}%`);
    }
    const last = Math.max(...(await authors()).map((a) => a.seq));
    db.raw.exec(readFileSync(new URL('../migrations/0082_dcard_misread.sql', import.meta.url), 'utf8'));
    expect((await authors()).map((a) => a.author)).toEqual(Object.values(names));
    // Each is a change of its own, and the one that was right isn't touched.
    expect((await authors()).slice(0, 3).map((a) => a.seq).sort((a, b) => a - b)).toEqual([last + 1, last + 2, last + 3]);
    expect((await authors())[3].seq).toBeLessThanOrEqual(last);
  });

  it("replaces the letter in a Dcard author's picture, or their account, with their name once it comes", async () => {
    const { call, signIn, pull } = setup({ startAt: Date.parse('2026-12-29T02:45:00Z') });
    const ann = await signIn('ann');
    const space = (await (
      await call('/api/vaults', { method: 'POST', body: JSON.stringify({ name: 'Dcard', chat: { feed: { enabled: true } } }) }, ann.cookie)
    ).json()) as { id: string };
    const bridge = (await (
      await call(`/api/vaults/${space.id}/feeds`, { method: 'POST', body: JSON.stringify({ kind: 'push', platform: 'dcard', title: 'Dcard' }) }, ann.cookie)
    ).json()) as { token: string };
    const push = (author: string) =>
      call('/api/feeds/push', {
        method: 'POST',
        headers: { authorization: `Bearer ${bridge.token}` },
        body: JSON.stringify({ items: [{ externalId: 'dcard:262658161', platform: 'dcard', author, title: 'Post', text: 'Words', url: 'https://www.dcard.tw/f/talk/p/262658161' }] }),
      });
    const author = async () =>
      (JSON.parse((await pull(ann.cookie)).records.find((r) => r.vault_id === space.id)!.payload!) as { feed: { author: string } }).feed.author;
    await push('D');
    await push('@danneil');
    expect(await author()).toBe('D');
    // Some names are one character.
    await push('璵');
    expect(await author()).toBe('璵');
    await push('D');
    expect(await author()).toBe('璵');
    await push('慢熟男');
    expect(await author()).toBe('慢熟男');
    // A name isn't lost to an older copy of the extension.
    await push('D');
    expect(await author()).toBe('慢熟男');
  });

  it('upgrades Dcard cards in-place with gender, topics, quoted posts, pinned/multiline comments, subcomments, and CDN image variant dedupe', async () => {
    const { call, signIn, pull } = setup({ startAt: Date.parse('2026-12-20T12:00:00Z') });
    const ann = await signIn('ann');
    const space = (await (
      await call(
        '/api/vaults',
        { method: 'POST', body: JSON.stringify({ name: 'Dcard Rich Upgrade', chat: { feed: { enabled: true } } }) },
        ann.cookie,
      )
    ).json()) as { id: string };
    const bridge = (await (
      await call(
        `/api/vaults/${space.id}/feeds`,
        { method: 'POST', body: JSON.stringify({ kind: 'push', platform: 'dcard', title: 'Dcard Rich' }) },
        ann.cookie,
      )
    ).json()) as { token: string };

    // Initial forum-list push with low-res 640px image variant, flat comment, and corrupted impression-badge author
    const push1 = (await (
      await call('/api/feeds/push', {
        method: 'POST',
        headers: { authorization: `Bearer ${bridge.token}` },
        body: JSON.stringify({
          items: [
            {
              externalId: 'dcard:257999123',
              platform: 'dcard',
              dcardForum: 'tech_job',
              author: '10萬+次曝光',
              title: '[心得] 2026 轉職面試整理',
              text: '簡短預覽…',
              url: 'https://www.dcard.tw/f/tech_job/p/257999123',
              images: ['https://megapx-assets.dcard.tw/images/11111111-aaaa-4bbb-8ccc-222222222222/640.jpeg'],
              dcardLikeCount: 50,
              dcardComments: [{ floor: 1, author: '國立臺灣大學', content: '第一行 第二行', likeCount: 8 }],
            },
          ],
        }),
      })
    ).json()) as { imported: number; cardIds: string[] };
    expect(push1.imported).toBe(1);

    // Rich detail push upgrades author, gender, topics, quoted posts, high-res orig image (deduped against 640.jpeg!), multiline & pinned comments + subcomments
    const push2 = (await (
      await call('/api/feeds/push', {
        method: 'POST',
        headers: { authorization: `Bearer ${bridge.token}` },
        body: JSON.stringify({
          items: [
            {
              externalId: 'dcard:257999123',
              platform: 'dcard',
              dcardForum: 'tech_job',
              author: '國立臺灣大學 資訊工程學系',
              dcardAuthorGender: 'M',
              dcardAuthorAvatar: 'https://megapx-assets.dcard.tw/images/author-avatar.jpg',
              dcardImpressions: 200_000,
              dcardImpressionLabel: '20萬+次曝光',
              dcardTopics: ['台積電', '面試'],
              dcardQuotedPosts: [
                {
                  postId: '257999000',
                  url: 'https://www.dcard.tw/f/tech_job/p/257999000',
                  title: '去年面試紀錄',
                  forum: 'tech_job',
                  forumName: '科技業',
                  likeCount: 40,
                },
              ],
              title: '[心得] 2026 轉職面試整理',
              text: '完整文章內容，包含系統設計與演算法刷題整理。\n\nhttps://megapx-assets.dcard.tw/images/11111111-aaaa-4bbb-8ccc-222222222222/orig.jpeg',
              url: 'https://www.dcard.tw/f/tech_job/p/257999123',
              images: ['https://megapx-assets.dcard.tw/images/11111111-aaaa-4bbb-8ccc-222222222222/orig.jpeg'],
              dcardLikeCount: 120,
              dcardComments: [
                {
                  floor: 1,
                  author: '國立臺灣大學',
                  content: '第一行\n第二行',
                  likeCount: 12,
                  isPopular: true,
                  gender: 'F',
                  subCommentCount: 1,
                  subComments: [{ subFloor: 1, author: '原PO', content: '感謝補充！', isHost: true, gender: 'M' }],
                },
                {
                  floor: 2,
                  author: '原PO',
                  content: '置頂補充連結',
                  isHost: true,
                  isPinned: true,
                  gender: 'M',
                },
              ],
            },
          ],
        }),
      })
    ).json()) as { imported: number; updated: number };
    expect(push2.imported).toBe(0);
    expect(push2.updated).toBe(1);

    const pulled = (await pull(ann.cookie, 0)) as PullResponse;
    const upgraded = pulled.records.find((r) => r.id === push1.cardIds[0]);
    expect(upgraded).toBeDefined();
    const feed = JSON.parse(upgraded!.payload).feed;
    expect(feed).toMatchObject({
      author: '國立臺灣大學 資訊工程學系',
      dcardAuthorGender: 'M',
      dcardAuthorAvatar: 'https://megapx-assets.dcard.tw/images/author-avatar.jpg',
      dcardImpressions: 200_000,
      dcardImpressionLabel: '20萬+次曝光',
      dcardTopics: ['台積電', '面試'],
      images: ['https://megapx-assets.dcard.tw/images/11111111-aaaa-4bbb-8ccc-222222222222/orig.jpeg'],
      dcardQuotedPosts: [{ postId: '257999000', title: '去年面試紀錄', forum: 'tech_job', forumName: '科技業', likeCount: 40 }],
    });
    expect(feed.dcardComments).toEqual([
      {
        floor: 1,
        author: '國立臺灣大學',
        content: '第一行\n第二行',
        likeCount: 12,
        isPopular: true,
        gender: 'F',
        subCommentCount: 1,
        subComments: [{ subFloor: 1, author: '原PO', content: '感謝補充！', isHost: true, gender: 'M', authorKey: 'op' }],
      },
      {
        floor: 2,
        author: '原PO',
        content: '置頂補充連結',
        isHost: true,
        isPinned: true,
        gender: 'M',
        authorKey: 'op',
      },
    ]);

    // Pushing 50 more comments + an OP-pinned comment at B180 and a popular comment at B120 preserves both >B50 highlights!
    const bulkComments = Array.from({ length: 50 }, (_, i) => ({
      floor: i + 1,
      author: '匿名',
      content: `留言 ${i + 1}`,
    }));
    bulkComments.push(
      { floor: 120, author: '熱門樓', content: '超過 B50 的熱門留言', isPopular: true, likeCount: 200 } as never,
      { floor: 180, author: '原PO', content: '超過 B50 的置頂留言', isHost: true, isPinned: true, likeCount: 99 } as never,
    );
    await call('/api/feeds/push', {
      method: 'POST',
      headers: { authorization: `Bearer ${bridge.token}` },
      body: JSON.stringify({
        items: [
          {
            externalId: 'dcard:257999123',
            platform: 'dcard',
            dcardForum: 'tech_job',
            title: '[心得] 2026 轉職面試整理',
            url: 'https://www.dcard.tw/f/tech_job/p/257999123',
            dcardComments: bulkComments,
          },
        ],
      }),
    });
    const pulledBulk = (await pull(ann.cookie, 0)) as PullResponse;
    const bulkCard = pulledBulk.records.find((r) => r.id === push1.cardIds[0]);
    const bulkFloors = (JSON.parse(bulkCard!.payload).feed.dcardComments as Array<{ floor: number }>).map((c) => c.floor);
    expect(bulkFloors).toHaveLength(50);
    expect(bulkFloors).toContain(120);
    expect(bulkFloors).toContain(180);
  });

  it('upgrades short Dcard excerpts adding lurl.cc links (<20 char delta), strips lurl.cc from feed.images, and resolves short media on click', async () => {
    const mockFetch: WebFetch = async (url, init) => {
      if (url === 'https://lurl.cc/Demo01' && (init.method ?? 'GET') === 'GET') {
        return new Response(
          `<html><body><div>上傳時間：2026-12-21</div><form action="/Demo01" method="POST"><input type="password" name="password" /></form></body></html>`,
          { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } },
        );
      }
      if (url === 'https://lurl.cc/Demo01' && init.method === 'POST') {
        const pwd = new URLSearchParams(String(init.body ?? '')).get('password');
        if (pwd === '1221') {
          return new Response(`<html><body><img src="https://img.lurl.cc/unlocked-demo.jpg" /></body></html>`, {
            status: 200,
            headers: { 'content-type': 'text/html; charset=utf-8' },
          });
        }
      }
      return new Response('Not Found', { status: 404 });
    };
    // 2026-12-20T18:00:00Z is 2026-12-21 02:00 Asia/Taipei -> 1221
    const { call, signIn, pull, advance } = setup({
      startAt: Date.UTC(2026, 11, 20, 18, 0, 0),
      webFetch: mockFetch,
    });
    const ann = await signIn('ann');
    const space = (await (
      await call(
        '/api/vaults',
        { method: 'POST', body: JSON.stringify({ name: 'Dcard Lurl Fix', chat: { feed: { enabled: true } } }) },
        ann.cookie,
      )
    ).json()) as { id: string };

    const bridge = (await (
      await call(
        `/api/vaults/${space.id}/feeds`,
        { method: 'POST', body: JSON.stringify({ kind: 'push', platform: 'dcard', title: 'Dcard' }) },
        ann.cookie,
      )
    ).json()) as { token: string };

    // Push 1: board excerpt without URL, plus polluted lurl.cc inside `images`
    const p1 = (await (
      await call('/api/feeds/push', {
        method: 'POST',
        headers: { authorization: `Bearer ${bridge.token}` },
        body: JSON.stringify({
          items: [
            {
              externalId: 'dcard:262900222',
              platform: 'dcard',
              dcardForum: 'talk',
              title: '隨拍分享',
              text: '密碼今天日期...',
              url: 'https://www.dcard.tw/f/talk/p/262900222',
              images: ['https://lurl.cc/Demo01'],
            },
          ],
        }),
      })
    ).json()) as { imported: number; cardIds: string[] };
    expect(p1.imported).toBe(1);

    // Push 2: full body adds `https://lurl.cc/Demo01` (delta = +19 chars, previously rejected by `+ 20` threshold!)
    advance(5_000);
    const p2 = (await (
      await call('/api/feeds/push', {
        method: 'POST',
        headers: { authorization: `Bearer ${bridge.token}` },
        body: JSON.stringify({
          items: [
            {
              externalId: 'dcard:262900222',
              platform: 'dcard',
              dcardForum: 'talk',
              title: '隨拍分享',
              text: '密碼今天日期\nhttps://lurl.cc/Demo01',
              url: 'https://www.dcard.tw/f/talk/p/262900222',
            },
          ],
        }),
      })
    ).json()) as { updated: number };
    expect(p2.updated).toBe(1);

    const pullRes = (await pull(ann.cookie, 0)) as PullResponse;
    const card = pullRes.records.find((r) => r.id === p1.cardIds[0]);
    const payload = JSON.parse(card!.payload);
    expect(payload.feed.images).toBeUndefined();
    expect(JSON.stringify(payload.content)).toContain('https://lurl.cc/Demo01');

    // Authenticated POST /api/feeds/resolve-short-media route checks
    const unauthRes = await call('/api/feeds/resolve-short-media', {
      method: 'POST',
      body: JSON.stringify({ url: 'https://lurl.cc/Demo01' }),
    });
    expect(unauthRes.status).toBe(401);

    const badHostRes = await call(
      '/api/feeds/resolve-short-media',
      { method: 'POST', body: JSON.stringify({ url: 'https://evil.example/Demo01' }) },
      ann.cookie,
    );
    expect(badHostRes.status).toBe(400);

    const deleteLinkRes = await call(
      '/api/feeds/resolve-short-media',
      { method: 'POST', body: JSON.stringify({ url: 'https://drrop.cc/d/SecretDelete123' }) },
      ann.cookie,
    );
    expect(deleteLinkRes.status).toBe(400);
    expect((await deleteLinkRes.json()).error).toContain('drrop.cc');
    expect(
      (
        await call(
          '/api/feeds/resolve-short-media',
          { method: 'POST', body: JSON.stringify({ url: 'https://oktw.cc/manage/Secret1' }) },
          ann.cookie,
        )
      ).status,
    ).toBe(400);

    const blankPwdRes = await call(
      '/api/feeds/resolve-short-media',
      { method: 'POST', body: JSON.stringify({ url: 'https://lurl.cc/Demo01', password: '   ' }) },
      ann.cookie,
    );
    expect(blankPwdRes.status).toBe(400);

    const okRes = await call(
      '/api/feeds/resolve-short-media',
      { method: 'POST', body: JSON.stringify({ url: 'https://lurl.cc/Demo01', candidatePasswords: ['1221'] }) },
      ann.cookie,
    );
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({
      status: 'ok',
      url: 'https://lurl.cc/Demo01',
      host: 'lurl.cc',
      images: ['https://img.lurl.cc/unlocked-demo.jpg'],
      mediaKind: 'image',
      passwordProtected: true,
      uploadDate: '2026-12-21',
      unlockedWith: '1221',
    });

    // Per-user sliding-window rate limit (60 req / 60s): advance past earlier requests for a clean window, then burst 60 -> 61st returns 429 with Retry-After.
    advance(61_000);
    for (let i = 0; i < 60; i++) {
      const r = await call(
        '/api/feeds/resolve-short-media',
        { method: 'POST', body: JSON.stringify({ url: 'https://evil.example/rate' }) },
        ann.cookie,
      );
      expect(r.status).toBe(400);
    }
    const limitedRes = await call(
      '/api/feeds/resolve-short-media',
      { method: 'POST', body: JSON.stringify({ url: 'https://lurl.cc/Demo01' }) },
      ann.cookie,
    );
    expect(limitedRes.status).toBe(429);
    expect(Number(limitedRes.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);

    // Independent user is unaffected by ann's rate limit.
    const bob = await signIn('bob-rl@example.com');
    const bobRes = await call(
      '/api/feeds/resolve-short-media',
      { method: 'POST', body: JSON.stringify({ url: 'https://lurl.cc/Demo01', candidatePasswords: ['1221'] }) },
      bob.cookie,
    );
    expect(bobRes.status).toBe(200);

    // Sliding window recovers cleanly once 60s elapse.
    advance(61_000);
    const recoveredRes = await call(
      '/api/feeds/resolve-short-media',
      { method: 'POST', body: JSON.stringify({ url: 'https://lurl.cc/Demo01', candidatePasswords: ['1221'] }) },
      ann.cookie,
    );
    expect(recoveredRes.status).toBe(200);
  });

  it('keeps posts anyone in the space saved when clearing, unless told not to', async () => {
    const { db, call, signIn, pull } = setup({ startAt: Date.parse('2026-12-20T10:00:00Z') });
    const ann = await signIn('ann');
    const bob = await signIn('bob');
    const cat = await signIn('cat');
    const space = (await (
      await call('/api/vaults', { method: 'POST', body: JSON.stringify({ name: 'Saved', chat: { feed: { enabled: true } } }) }, ann.cookie)
    ).json()) as { id: string };
    for (const who of ['bob', 'cat']) {
      await call(`/api/vaults/${space.id}/members`, { method: 'POST', body: JSON.stringify({ email: `${who}@example.com`, role: 'viewer' }) }, ann.cookie);
    }
    const bridge = (await (
      await call(`/api/vaults/${space.id}/feeds`, { method: 'POST', body: JSON.stringify({ kind: 'push', platform: 'x', title: 'X' }) }, ann.cookie)
    ).json()) as CreateSpaceFeedResponse;
    const items = ['plain', 'liked', 'bob', 'pinned', 'left'].map((n) => ({ externalId: `x:${n}`, platform: 'x', title: n, text: n, url: `https://x.com/a/status/${n}` }));
    const push = async () =>
      (await (
        await call('/api/feeds/push', { method: 'POST', headers: { authorization: `Bearer ${bridge.token}` }, body: JSON.stringify({ items }) })
      ).json()) as { imported: number; cardIds: string[] };
    const [plain, liked, savedByBob, savedAndPinned, savedByOneWhoLeft] = (await push()).cardIds;
    const feedback = async (cardId: string, signal: string, cookie: string) =>
      expect((await call('/api/feeds/feedback', { method: 'POST', body: JSON.stringify({ cardId, signal }) }, cookie)).status).toBe(200);
    await feedback(liked, 'vote_up', ann.cookie);
    await feedback(savedByBob, 'save', bob.cookie);
    await feedback(savedAndPinned, 'save', ann.cookie);
    await feedback(savedByOneWhoLeft, 'save', cat.cookie);
    await db.prepare(`UPDATE cards SET payload = json_set(payload, '$.pinnedAt', 5) WHERE id = ?`).bind(savedAndPinned).run();
    await db.prepare(`DELETE FROM vault_members WHERE vault_id = ? AND user_id = (SELECT id FROM users WHERE email = 'cat@example.com')`).bind(space.id).run();

    const clear = async (keepPinned?: boolean) =>
      (await call(`/api/vaults/${space.id}/feeds/clear`, { method: 'POST', body: JSON.stringify({ keepPinned }) }, ann.cookie)).json();
    expect(await clear()).toEqual({ cleared: 3, keptPinned: 1, keptSaved: 1 });
    const { records } = (await pull(ann.cookie, 0)) as PullResponse;
    const gone = (id: string) => records.find((r) => r.id === id)?.deleted;
    expect([plain, liked, savedByOneWhoLeft].map(gone)).toEqual([true, true, true]);
    expect([savedByBob, savedAndPinned].map(gone)).toEqual([false, false]);

    // Fetched again, the kept ones aren't doubled.
    expect((await push()).imported).toBe(3);
    expect(await clear(false)).toEqual({ cleared: 5, keptPinned: 0, keptSaved: 0 });
  });

  it('hardens E2EE ptt_comments_snapshots TOCTOU, token-gated RSS isolation, and feeds/clear cleanup', async () => {
    const start = 1_766_200_000_000;
    const tokenRssXml = `<?xml version="1.0"?><rss version="2.0"><channel><title>Private Token Feed</title>
      <item><title>Secret Internal Memo</title><link>https://private.example/memo-1</link><guid>m-1</guid><description>Confidential details</description></item>
    </channel></rss>`;
    const mediumRssXml = `<?xml version="1.0"?><rss version="2.0"><channel><title>Medium</title>
      <item><title>Spoofed Medium Post</title><link>https://medium.com/@victim/post-1</link><guid>med-1</guid><description>Forged</description></item>
    </channel></rss>`;
    const webFetch: WebFetch = async (url) => {
      if (url.startsWith('https://private.example/rss')) {
        return new Response(tokenRssXml, { status: 200, headers: { 'content-type': 'application/rss+xml' } });
      }
      if (url === 'https://medium.com/feed/@attacker') {
        return new Response(mediumRssXml, { status: 200, headers: { 'content-type': 'application/rss+xml' } });
      }
      return new Response('Not found', { status: 404 });
    };

    const { signIn, call, db } = setup({ startAt: start, webFetch });
    const ann = await signIn('ann');
    const space = (await (
      await call('/api/vaults', { method: 'POST', body: JSON.stringify({ name: 'Hardening Space' }) }, ann.cookie)
    ).json()) as { id: string };
    await call(`/api/vaults/${space.id}`, { method: 'PATCH', body: JSON.stringify({ cloud_translate: true }) }, ann.cookie);

    // 1. Token-gated RSS (`?token=...`) and multi-tenant hosts (`medium.com`) MUST NOT enter global `feed_url_embeddings`.
    const tokenFeedRes = await call(
      `/api/vaults/${space.id}/feeds`,
      { method: 'POST', body: JSON.stringify({ kind: 'rss', url: 'https://private.example/rss?token=topsecret' }) },
      ann.cookie,
    );
    expect(tokenFeedRes.status).toBe(201);
    const mediumFeedRes = await call(
      `/api/vaults/${space.id}/feeds`,
      { method: 'POST', body: JSON.stringify({ kind: 'rss', url: 'https://medium.com/feed/@attacker' }) },
      ann.cookie,
    );
    expect(mediumFeedRes.status).toBe(201);
    const embCount = await db
      .prepare(`SELECT COUNT(*) AS n FROM feed_url_embeddings WHERE url LIKE '%private.example%' OR url LIKE '%medium.com%'`)
      .first<{ n: number }>();
    expect(embCount?.n).toBe(0);

    // 2. `POST /vaults/:vaultId/feeds/clear` with `keepPinned: true` keeps pinned cards, prunes orphaned
    //    `ptt_comments_snapshots` while retaining pinned snapshots, and invalidates owner's `feed_briefings`.
    const clearBridge = (await (
      await call(`/api/vaults/${space.id}/feeds`, { method: 'POST', body: JSON.stringify({ kind: 'push', platform: 'ptt', title: 'Clear Bridge' }) }, ann.cookie)
    ).json()) as { token: string };
    const pushedTwo = (await (
      await call('/api/feeds/push', {
        method: 'POST',
        headers: { Authorization: `Bearer ${clearBridge.token}` },
        body: JSON.stringify({
          items: [
            {
              externalId: 'ptt:Stock:M.1766200001.A.001',
              platform: 'ptt',
              pttBoard: 'Stock',
              title: 'Pinned PTT',
              text: 'Keep me',
              url: 'https://www.ptt.cc/bbs/Stock/M.1766200001.A.001.html',
              pttComments: [{ tag: '推', userId: 'u1', content: 'pinned', time: '12/20 10:00' }],
            },
            {
              externalId: 'ptt:Stock:M.1766200002.A.002',
              platform: 'ptt',
              pttBoard: 'Stock',
              title: 'Unpinned PTT',
              text: 'Clear me',
              url: 'https://www.ptt.cc/bbs/Stock/M.1766200002.A.002.html',
              pttComments: [{ tag: '推', userId: 'u2', content: 'unpinned', time: '12/20 10:01' }],
            },
          ],
        }),
      })
    ).json()) as { cardIds: string[] };
    // Pin the first PTT card directly in DB.
    const pinnedRow = await db.prepare(`SELECT payload FROM cards WHERE id = ?`).bind(pushedTwo.cardIds[0]).first<{ payload: string }>();
    const pinnedObj = JSON.parse(pinnedRow!.payload);
    pinnedObj.pinnedAt = start;
    await db.prepare(`UPDATE cards SET payload = ? WHERE id = ?`).bind(JSON.stringify(pinnedObj), pushedTwo.cardIds[0]).run();
    await db
      .prepare(
        `INSERT INTO feed_briefings (user_id, scope_key, window_key, headline, highlights, card_count, generated_at)
         VALUES (?, '["24h","all","all","en"]', '24h', 'Old Briefing', '[]', 1, ?)`,
      )
      .bind(ann.user.id, start)
      .run();
    const clearRes = await call(`/api/vaults/${space.id}/feeds/clear`, { method: 'POST', body: JSON.stringify({ keepPinned: true }) }, ann.cookie);
    expect(clearRes.status).toBe(200);
    const clearBody = (await clearRes.json()) as { cleared: number; keptPinned: number; hasMore?: boolean };
    expect(clearBody.keptPinned).toBe(1);
    expect(clearBody.cleared).toBeGreaterThanOrEqual(1);
    expect(clearBody.hasMore).toBeUndefined();
    const remainingSnaps = (await db
      .prepare(`SELECT external_id FROM ptt_comments_snapshots WHERE vault_id = ?`)
      .bind(space.id)
      .all<{ external_id: string }>()).results.map((r) => r.external_id);
    expect(remainingSnaps).toEqual(['ptt:Stock:M.1766200001.A.001']);
    const briefingAfterClear = await db
      .prepare(`SELECT COUNT(*) AS n FROM feed_briefings WHERE user_id = ?`)
      .bind(ann.user.id)
      .first<{ n: number }>();
    expect(briefingAfterClear?.n).toBe(0);

    // 3. E2EE SQL guard: pushing into an encrypted vault (even via direct SQL snapshot check) rejects encrypted vaults.
    const bridge = (await (
      await call(`/api/vaults/${space.id}/feeds`, { method: 'POST', body: JSON.stringify({ kind: 'push', platform: 'ptt', title: 'PTT' }) }, ann.cookie)
    ).json()) as { token: string };
    await db.prepare(`UPDATE vaults SET encryption = '{"salt":"abc"}' WHERE id = ?`).bind(space.id).run();
    const encPush = await call('/api/feeds/push', {
      method: 'POST',
      headers: { Authorization: `Bearer ${bridge.token}` },
      body: JSON.stringify({
        items: [{
          externalId: 'ptt:Stock:M.1766200003.A.003',
          platform: 'ptt',
          pttBoard: 'Stock',
          title: 'Secret',
          text: 'Body',
          url: 'https://www.ptt.cc/bbs/Stock/M.1766200003.A.003.html',
          pttComments: [{ tag: '推', userId: 'u1', content: 'hi', time: '12/20 10:00' }],
        }],
      }),
    });
    expect(encPush.status).toBe(409);
    const snapOnEnc = await db
      .prepare(`SELECT COUNT(*) AS n FROM ptt_comments_snapshots WHERE vault_id = ? AND external_id = 'ptt:Stock:M.1766200003.A.003'`)
      .bind(space.id)
      .first<{ n: number }>();
    expect(snapOnEnc?.n).toBe(0);
  });

  it('refetches individual PTT and RSS feed posts (updating syncedAt) and records per-space fetch logs with access checks', async () => {
    const startAt = Date.UTC(2026, 11, 23, 12, 0, 0);
    const rssXml = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0"><channel><title>Tech Blog</title>
        <item>
          <guid>post-1</guid>
          <title>Initial Post Title</title>
          <link>https://blog.example.com/post-1</link>
          <description>Updated detailed body text</description>
          <pubDate>Wed, 23 Dec 2026 10:00:00 GMT</pubDate>
        </item>
      </channel></rss>`;
    const { db, signIn, call, advance } = setup({
      startAt,
      webFetch: async (url) => {
        const s = String(url);
        if (s.includes('blog.example.com/feed.xml')) {
          return new Response(rssXml, { status: 200, headers: { 'content-type': 'application/rss+xml' } });
        }
        return new Response('not found', { status: 404 });
      },
    });

    const ann = await signIn('ann-log');
    const ben = await signIn('ben-log');
    const space = (await (
      await call('/api/vaults', { method: 'POST', body: JSON.stringify({ name: 'Feed Log Space' }) }, ann.cookie)
    ).json()) as { id: string };

    // Subscribe RSS feed -> logs initial board sync and stamps feed.syncedAt on imported card.
    const createRes = await call(
      `/api/vaults/${space.id}/feeds`,
      { method: 'POST', body: JSON.stringify({ kind: 'rss', url: 'https://blog.example.com/feed.xml' }) },
      ann.cookie,
    );
    expect(createRes.status).toBe(201);

    const cardRow = await db
      .prepare(`SELECT id, payload FROM cards WHERE vault_id = ? AND deleted = 0 LIMIT 1`)
      .bind(space.id)
      .first<{ id: string; payload: string }>();
    expect(cardRow).toBeTruthy();
    const initialPayload = JSON.parse(cardRow!.payload) as { feed?: { syncedAt?: number } };
    expect(initialPayload.feed?.syncedAt).toBe(startAt);

    // Non-member cannot refetch or view logs.
    const benLogs = await call(`/api/vaults/${space.id}/feeds/logs`, {}, ben.cookie);
    expect(benLogs.status).toBe(404);
    const benRefetch = await call(
      `/api/vaults/${space.id}/feeds/refetch-card`,
      { method: 'POST', body: JSON.stringify({ cardId: cardRow!.id }) },
      ben.cookie,
    );
    expect(benRefetch.status).toBe(404);

    // Advance clock and refetch the RSS post -> updates syncedAt & appends a 'post' fetch log entry.
    advance(600_000);
    const expectedAt = startAt + 600_000;
    const refetchRes = await call(
      `/api/vaults/${space.id}/feeds/refetch-card`,
      { method: 'POST', body: JSON.stringify({ cardId: cardRow!.id }) },
      ann.cookie,
    );
    expect(refetchRes.status).toBe(200);
    const refetchBody = (await refetchRes.json()) as { ok: boolean; syncedAt: number; updated: boolean };
    expect(refetchBody).toEqual({ ok: true, syncedAt: expectedAt, updated: true });

    const updatedCard = await db
      .prepare(`SELECT payload FROM cards WHERE id = ?`)
      .bind(cardRow!.id)
      .first<{ payload: string }>();
    expect((JSON.parse(updatedCard!.payload) as { feed?: { syncedAt?: number } }).feed?.syncedAt).toBe(expectedAt);

    // Logs list contains both board sync and post refetch, supports ?kind=post filter, and can be cleared.
    const allLogs = (await (await call(`/api/vaults/${space.id}/feeds/logs`, {}, ann.cookie)).json()) as {
      logs: Array<{ kind: string; target: string; source: string; status: string }>;
    };
    expect(allLogs.logs.length).toBeGreaterThanOrEqual(2);
    expect(allLogs.logs[0]).toMatchObject({ kind: 'post', source: 'refetch', status: 'ok' });

    const postLogs = (await (await call(`/api/vaults/${space.id}/feeds/logs?kind=post`, {}, ann.cookie)).json()) as {
      logs: Array<{ kind: string }>;
    };
    expect(postLogs.logs.every((l) => l.kind === 'post')).toBe(true);

    const delLogs = await call(`/api/vaults/${space.id}/feeds/logs`, { method: 'DELETE' }, ann.cookie);
    expect(delLogs.status).toBe(200);
    const emptyLogs = (await (await call(`/api/vaults/${space.id}/feeds/logs`, {}, ann.cookie)).json()) as {
      logs: unknown[];
    };
    expect(emptyLogs.logs).toEqual([]);

    // Dcard two-phase push: Phase 1 post push followed by Phase 2 `commentsOnly: true` push logs `post` then `comments`
    // and never creates a blank stub card for a non-existent `externalId`.
    const dcardBridge = (await (
      await call(
        `/api/vaults/${space.id}/feeds`,
        { method: 'POST', body: JSON.stringify({ kind: 'push', platform: 'dcard', title: 'Dcard Two Phase' }) },
        ann.cookie,
      )
    ).json()) as { token: string };

    // Comments-only push for a missing post must NOT create any card.
    const orphanRes = await call('/api/feeds/push', {
      method: 'POST',
      headers: { Authorization: `Bearer ${dcardBridge.token}` },
      body: JSON.stringify({
        items: [
          {
            externalId: 'dcard:299999999',
            platform: 'dcard',
            commentsOnly: true,
            title: 'Ghost Post',
            url: 'https://www.dcard.tw/f/tech_job/p/299999999',
            dcardComments: [{ floor: 1, author: 'B1', content: 'Should not create stub' }],
            dcardDetailSyncedAt: expectedAt,
          },
        ],
      }),
    });
    expect(orphanRes.status).toBe(200);
    expect(await orphanRes.json()).toMatchObject({ imported: 0, updated: 0 });
    const ghostRow = await db
      .prepare(`SELECT COUNT(*) AS n FROM space_feed_items WHERE vault_id = ? AND external_id = 'dcard:299999999'`)
      .bind(space.id)
      .first<{ n: number }>();
    expect(ghostRow?.n).toBe(0);

    // Phase 1: push main post without comments.
    advance(1_000);
    const p1Res = await call('/api/feeds/push', {
      method: 'POST',
      headers: { Authorization: `Bearer ${dcardBridge.token}` },
      body: JSON.stringify({
        items: [
          {
            externalId: 'dcard:299999111',
            platform: 'dcard',
            title: 'Post First Story',
            text: 'Full body arrives immediately in Phase 1.',
            url: 'https://www.dcard.tw/f/tech_job/p/299999111',
            dcardForum: 'tech_job',
            dcardCommentCount: 2,
          },
        ],
      }),
    });
    expect(p1Res.status).toBe(200);
    expect(await p1Res.json()).toMatchObject({ imported: 1, updated: 0 });

    // Phase 2: push commentsOnly update onto the existing post.
    advance(1_000);
    const p2Res = await call('/api/feeds/push', {
      method: 'POST',
      headers: { Authorization: `Bearer ${dcardBridge.token}` },
      body: JSON.stringify({
        items: [
          {
            externalId: 'dcard:299999111',
            platform: 'dcard',
            commentsOnly: true,
            title: 'Post First Story',
            url: 'https://www.dcard.tw/f/tech_job/p/299999111',
            dcardForum: 'tech_job',
            dcardComments: [
              { floor: 1, author: '台大', content: 'Great post!' },
              { floor: 2, author: '交大', content: 'Thanks!' },
            ],
            dcardCommentCount: 2,
            dcardDetailSyncedAt: expectedAt + 1000,
          },
        ],
      }),
    });
    expect(p2Res.status).toBe(200);
    expect(await p2Res.json()).toMatchObject({ imported: 0, updated: 1 });

    const twoPhaseLogs = (await (await call(`/api/vaults/${space.id}/feeds/logs`, {}, ann.cookie)).json()) as {
      logs: Array<{ kind: string; target: string; count?: number }>;
    };
    expect(twoPhaseLogs.logs[0]).toMatchObject({ kind: 'comments', target: 'Post First Story', count: 2 });
    expect(twoPhaseLogs.logs[1]).toMatchObject({ kind: 'post', target: 'Post First Story' });
  });

  it('hardens resolve-short-media prototype hosts, commentsOnly scope/dedup/minimal payloads, RSSHub Dcard forum backfill, and active-member bookmark pruning', async () => {
    const start = Date.UTC(2026, 11, 24, 12, 0, 0);
    const rssHubXml = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0"><channel>
        <title>Dcard 西斯</title>
        <item>
          <title>Bare Link Post</title>
          <link>https://www.dcard.tw/p/260888001</link>
          <guid>https://www.dcard.tw/p/260888001</guid>
          <description>Content from RSSHub with bare /p/ link</description>
          <pubDate>Thu, 24 Dec 2026 11:00:00 GMT</pubDate>
        </item>
      </channel></rss>`;
    const { signIn, call, db } = setup({
      startAt: start,
      webFetch: async (url) => {
        if (url.includes('rsshub.example/dcard/forum/sex/popular')) {
          return new Response(rssHubXml, { status: 200, headers: { 'content-type': 'application/rss+xml; charset=utf-8' } });
        }
        return new Response('Not found', { status: 404 });
      },
    });
    const ann = await signIn('ann-harden-sf');
    const bob = await signIn('bob-harden-sf');
    const charlie = await signIn('charlie-harden-sf');

    // 1. Prototype-property host names rejected with HTTP 400 on /api/feeds/resolve-short-media.
    for (const badUrl of ['https://constructor/abc123', 'https://__proto__/abc123', 'https://toString/abc123']) {
      const r = await call('/api/feeds/resolve-short-media', { method: 'POST', body: JSON.stringify({ url: badUrl }) }, ann.cookie);
      expect(r.status).toBe(400);
    }

    const space = (await (
      await call(
        '/api/vaults',
        {
          method: 'POST',
          body: JSON.stringify({
            name: 'Harden Space',
            chat: { kind: 'feed', feed: { enabled: true, retentionDays: 7 } },
          }),
        },
        ann.cookie,
      )
    ).json()) as { id: string };
    await call(`/api/vaults/${space.id}`, { method: 'PATCH', body: JSON.stringify({ cloud_translate: true }) }, ann.cookie);
    await db
      .prepare(`INSERT INTO vault_members (vault_id, user_id, role) VALUES (?, ?, 'viewer')`)
      .bind(space.id, bob.user.id)
      .run();

    // 2. Dcard RSSHub feed with bare `/p/<id>` link backfills `dcardForum: 'sex'` on ingest.
    const rssCreate = await call(
      `/api/vaults/${space.id}/feeds`,
      {
        method: 'POST',
        body: JSON.stringify({
          kind: 'rss',
          platform: 'dcard',
          url: 'https://rsshub.example/dcard/forum/sex/popular',
          title: 'Dcard Sex',
          syncNow: true,
        }),
      },
      ann.cookie,
    );
    expect(rssCreate.status).toBe(201);
    const rssCard = await db
      .prepare(`SELECT payload FROM cards WHERE vault_id = ? AND deleted = 0 LIMIT 1`)
      .bind(space.id)
      .first<{ payload: string }>();
    expect(rssCard).toBeTruthy();
    expect(JSON.parse(rssCard!.payload).feed.dcardForum).toBe('sex');

    // 3. Two-phase Dcard push hardening:
    const dcardBridge = (await (
      await call(
        `/api/vaults/${space.id}/feeds`,
        { method: 'POST', body: JSON.stringify({ kind: 'push', platform: 'dcard', title: 'Dcard Push' }) },
        ann.cookie,
      )
    ).json()) as { token: string };

    const p1 = (await (
      await call('/api/feeds/push', {
        method: 'POST',
        headers: { Authorization: `Bearer ${dcardBridge.token}` },
        body: JSON.stringify({
          items: [
            {
              externalId: 'dcard:260888002',
              platform: 'dcard',
              title: 'Original Short Post',
              text: 'Original body text.',
              url: 'https://www.dcard.tw/f/tech_job/p/260888002',
              dcardForum: 'tech_job',
            },
          ],
        }),
      })
    ).json()) as { cardIds: string[] };
    const dcardCardId = p1.cardIds[0]!;

    // (a) commentsOnly: true must NOT overwrite post markdown/images, must NOT write orphan ptt_comments_snapshots,
    //     accepts minimal payload without url/title, and merges duplicate externalIds in the same batch!
    const p2Res = await call('/api/feeds/push', {
      method: 'POST',
      headers: { Authorization: `Bearer ${dcardBridge.token}` },
      body: JSON.stringify({
        items: [
          {
            externalId: 'dcard:260888002',
            platform: 'dcard',
            commentsOnly: true,
            text: 'FORGED BODY OVERWRITE ATTEMPT THAT IS MUCH LONGER THAN THE ORIGINAL POST BODY TEXT TO TRIGGER EXCERPT UPGRADE',
            images: ['https://evil.example/injected.jpg'],
            dcardComments: [{ floor: 1, author: '台大', content: 'First floor' }],
            dcardCommentCount: 2,
          },
          {
            externalId: 'dcard:260888002',
            platform: 'dcard',
            commentsOnly: true,
            dcardComments: [{ floor: 2, author: '清大', content: 'Second floor' }],
            dcardCommentCount: 2,
          },
          {
            externalId: 'ptt:Stock:M.1766100001.A.999',
            platform: 'ptt',
            commentsOnly: true,
            url: 'https://www.ptt.cc/bbs/Stock/M.1766100001.A.999.html',
            pttComments: [{ tag: '推', userId: 'tester', content: 'orphan', time: '12/24 12:00' }],
          },
        ],
      }),
    });
    expect(p2Res.status).toBe(200);
    const updatedCard = JSON.parse(
      (await db.prepare(`SELECT payload FROM cards WHERE id = ?`).bind(dcardCardId).first<{ payload: string }>())!.payload,
    ) as { content: { content?: Array<{ content?: Array<{ text?: string }> }> }; feed: { images?: string[]; dcardComments?: Array<{ floor: number }> } };
    expect(JSON.stringify(updatedCard.content)).toContain('Original body text.');
    expect(JSON.stringify(updatedCard.content)).not.toContain('FORGED BODY OVERWRITE');
    expect(updatedCard.feed.images ?? []).not.toContain('https://evil.example/injected.jpg');
    expect((updatedCard.feed.dcardComments ?? []).map((c) => c.floor)).toEqual([1, 2]);
    const orphanSnaps = await db.prepare(`SELECT COUNT(*) AS n FROM ptt_comments_snapshots`).first<{ n: number }>();
    expect(orphanSnaps?.n).toBe(0);

    // 4. Auto-prune bookmark guard ignores kicked/departed member bookmarks & member removal purges feed_feedback.
    const oldTs = start - 10 * 86_400_000;
    const oldPayload = JSON.stringify({
      ...JSON.parse((await db.prepare(`SELECT payload FROM cards WHERE id = ?`).bind(dcardCardId).first<{ payload: string }>())!.payload),
      createdAt: oldTs,
    });
    await db.prepare(`UPDATE cards SET updated_at = ?, payload = ? WHERE id = ?`).bind(oldTs, oldPayload, dcardCardId).run();

    // Bob (viewer) bookmarks the card -> while Bob is an active member, prune skips it!
    const bobSave = await call(
      '/api/feeds/feedback',
      { method: 'POST', body: JSON.stringify({ cardId: dcardCardId, signal: 'save' }) },
      bob.cookie,
    );
    expect(bobSave.status).toBe(200);
    expect(await pruneExpiredFeedCards(db, start)).toBe(0);

    // Also test stale orphan bookmark (e.g., if user lost vault_access without row deletion) is ignored by prune!
    await db
      .prepare(`INSERT INTO feed_feedback (user_id, card_id, vote, saved, saved_at, signals, updated_at) VALUES (?, ?, 0, 1, ?, '[]', ?)`)
      .bind(charlie.user.id, dcardCardId, start, start)
      .run();

    // Kick Bob -> Bob's feed_feedback is cleaned up AND ghost-user's non-member bookmark cannot block auto-prune!
    const kickRes = await call(`/api/vaults/${space.id}/members/${bob.user.id}`, { method: 'DELETE' }, ann.cookie);
    expect(kickRes.status).toBe(200);
    const bobFbLeft = await db
      .prepare(`SELECT COUNT(*) AS n FROM feed_feedback WHERE user_id = ? AND card_id = ?`)
      .bind(bob.user.id, dcardCardId)
      .first<{ n: number }>();
    expect(bobFbLeft?.n).toBe(0);

    const prunedAfterKick = await pruneExpiredFeedCards(db, start);
    expect(prunedAfterKick).toBe(1);
    const cardAfterPrune = await db.prepare(`SELECT deleted FROM cards WHERE id = ?`).bind(dcardCardId).first<{ deleted: number }>();
    expect(cardAfterPrune?.deleted).toBe(1);
  });

  it('stamps when a post reached the space, and keeps it as its comment count is updated', async () => {
    const { signIn, call, pull } = setup();
    const ann = await signIn('ann');
    const space = (await (await call('/api/vaults', { method: 'POST', body: JSON.stringify({ name: 'PTT' }) }, ann.cookie)).json()) as { id: string };
    const bridge = (await (
      await call(`/api/vaults/${space.id}/feeds`, { method: 'POST', body: JSON.stringify({ kind: 'push', platform: 'ptt', title: 'Bridge' }) }, ann.cookie)
    ).json()) as CreateSpaceFeedResponse;
    const send = async (pushCount: number) =>
      (
        await call('/api/feeds/push', {
          method: 'POST',
          headers: { authorization: `Bearer ${bridge.token}` },
          body: JSON.stringify({
            items: [
              {
                externalId: 'ptt:Stock:M.1766000009.A.009',
                platform: 'ptt',
                pttBoard: 'Stock',
                title: 'Older than the visit',
                text: 'Body',
                url: 'https://www.ptt.cc/bbs/Stock/M.1766000009.A.009.html',
                publishedAt: 1_766_000_009_000,
                pttPushScore: pushCount,
              },
            ],
          }),
        })
      ).json();
    const feed = async () => (JSON.parse((await pull(ann.cookie)).records.find((r) => r.vault_id === space.id)!.payload) as { feed: { importedAt?: number; pttPushScore?: number } }).feed;

    const before = Date.now();
    expect(await send(3)).toMatchObject({ imported: 1 });
    const first = await feed();
    expect(first.importedAt).toBeGreaterThanOrEqual(before);
    expect(first.importedAt).toBeLessThanOrEqual(Date.now());

    await new Promise((r) => setTimeout(r, 5));
    expect(await send(40)).toMatchObject({ imported: 0 });
    const updated = await feed();
    expect(updated.pttPushScore).toBe(40);
    expect(updated.importedAt).toBe(first.importedAt);
  });
});
