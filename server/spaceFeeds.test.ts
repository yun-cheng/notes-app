import { describe, expect, it } from 'vitest';
import type { CreateSpaceFeedResponse, PullResponse, SpaceFeedListResponse, SyncSpaceFeedResponse } from '../src/sync/protocol';
import { pollDueSpaceFeeds } from './spaceFeeds';
import { setup } from './testHarness';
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
  it('subscribes a Space to an RSSHub JSON feed, deduplicates items, honors ETag 304, polls via cron, and enforces SSRF & admin checks', async () => {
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

    // Subscribe to RSSHub Instagram JSON feed -> imports 1st item immediately.
    const addRes = await call(
      `/api/vaults/${igSpace.id}/feeds`,
      {
        method: 'POST',
        body: JSON.stringify({
          kind: 'rss',
          url: 'https://rsshub.example.com/instagram/user/natgeo?format=json',
          intervalMinutes: 15,
        }),
      },
      ann.cookie,
    );
    expect(addRes.status).toBe(201);
    const added = (await addRes.json()) as CreateSpaceFeedResponse;
    expect(added.feed.platform).toBe('instagram');
    expect(added.imported).toBe(1);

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

    const listRes = await call(`/api/vaults/${igSpace.id}/feeds`, {}, ann.cookie);
    const listed = (await listRes.json()) as SpaceFeedListResponse;
    expect(listed.feeds).toHaveLength(1);
    expect(listed.feeds[0].lastItemCount).toBe(2);
  });

  it('supports Push bridge token auth, idempotent push, token rotation, pause enforcement, and blocks E2EE spaces', async () => {
    const { db, signIn, call, pull } = setup({ startAt: 1_765_875_000_000 });
    const ann = await signIn('ann');

    // Create normal Threads space.
    const vRes = await call('/api/vaults', { method: 'POST', body: JSON.stringify({ name: 'Threads' }) }, ann.cookie);
    const threads = (await vRes.json()) as { id: string };

    const createRes = await call(
      `/api/vaults/${threads.id}/feeds`,
      { method: 'POST', body: JSON.stringify({ kind: 'push', platform: 'threads', title: 'My Threads Bridge' }) },
      ann.cookie,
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

    // Pause bridge -> rejects push with 403.
    await call(`/api/vaults/${threads.id}/feeds/${created.feed.id}`, { method: 'PATCH', body: JSON.stringify({ paused: true }) }, ann.cookie);
    const pausedPush = await call('/api/feeds/push', {
      method: 'POST',
      headers: { authorization: `Bearer ${created.token}` },
      body: pushBody,
    });
    expect(pausedPush.status).toBe(403);

    // Resume + rotate token -> old token rejected, new token works.
    const rotRes = await call(
      `/api/vaults/${threads.id}/feeds/${created.feed.id}`,
      { method: 'PATCH', body: JSON.stringify({ paused: false, rotateToken: true }) },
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

    await db.prepare(`UPDATE vaults SET encryption = '{"v":1}' WHERE id = ?`).bind(threads.id).run();
    const encPush = await call('/api/feeds/push', {
      method: 'POST',
      headers: { authorization: `Bearer ${rotated.token}` },
      body: JSON.stringify({ items: [{ externalId: 'th:1001', text: 'Should be blocked' }] }),
    });
    expect(encPush.status).toBe(409);
  });
});
