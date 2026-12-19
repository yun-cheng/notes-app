import { describe, expect, it } from 'vitest';
import { isAllowedNotionMediaUrl } from './notion';
import { setup } from './testHarness';

describe('server Notion API integration', () => {
  it('validates allowed Notion media hosts strictly to prevent SSRF', () => {
    expect(isAllowedNotionMediaUrl('https://prod-files-secure.s3.us-west-2.amazonaws.com/x/a.png')).toBe(true);
    expect(isAllowedNotionMediaUrl('https://s3.us-west-2.amazonaws.com/secure.notion-static.com/abc/photo.jpg')).toBe(true);
    expect(isAllowedNotionMediaUrl('https://www.notion.so/image/a.png')).toBe(true);
    expect(isAllowedNotionMediaUrl('https://file.notion.so/f/f/abc/doc.pdf')).toBe(true);
    expect(isAllowedNotionMediaUrl('https://images.unsplash.com/photo-123')).toBe(true);

    // Block arbitrary AWS buckets/EC2, userinfo, non-443 ports, HTTP, and metadata IPs.
    expect(isAllowedNotionMediaUrl('https://attacker-bucket.s3.us-east-1.amazonaws.com/x')).toBe(false);
    expect(isAllowedNotionMediaUrl('https://ec2-1-2-3-4.compute-1.amazonaws.com/x')).toBe(false);
    expect(isAllowedNotionMediaUrl('https://s3.us-west-2.amazonaws.com/other-bucket/a.png')).toBe(false);
    expect(isAllowedNotionMediaUrl('https://prod-files-secure.s3.us-west-2.amazonaws.com:8443/x')).toBe(false);
    expect(isAllowedNotionMediaUrl('https://user@www.notion.so/image/a.png')).toBe(false);
    expect(isAllowedNotionMediaUrl('http://prod-files-secure.s3.us-west-2.amazonaws.com/a.png')).toBe(false);
    expect(isAllowedNotionMediaUrl('https://169.254.169.254/latest/meta-data')).toBe(false);
    expect(isAllowedNotionMediaUrl('https://evil.example.com/a.png')).toBe(false);
  });

  it('connects via token, searches, pulls pages & databases with pagination/errors, proxies media safely, and disconnects', async () => {
    let failBlocksWith429 = false;
    const t = setup({
      googleFetch: async (input, init) => {
        const url = String(input);
        if (url === 'https://api.notion.com/v1/users/me') {
          const auth = (init?.headers as Record<string, string>)?.Authorization;
          if (auth !== 'Bearer ntn_valid_token_12345') return new Response('{}', { status: 401 });
          return new Response(JSON.stringify({ name: 'My Bot', bot: { workspace_name: 'Design Hub' } }), { status: 200 });
        }
        if (url === 'https://api.notion.com/v1/search') {
          return new Response(
            JSON.stringify({
              results: [
                {
                  object: 'page',
                  id: '11111111-2222-3333-4444-555555555555',
                  url: 'https://www.notion.so/11111111222233334444555555555555',
                  last_edited_time: '2026-12-10T10:00:00.000Z',
                  icon: { type: 'emoji', emoji: '📘' },
                  properties: { title: { type: 'title', title: [{ plain_text: 'Design Doc' }] } },
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (url.includes('/v1/pages/11111111-2222-3333-4444-555555555555')) {
          return new Response(
            JSON.stringify({
              object: 'page',
              id: '11111111-2222-3333-4444-555555555555',
              url: 'https://www.notion.so/11111111222233334444555555555555',
              created_time: '2026-12-09T10:00:00.000Z',
              last_edited_time: '2026-12-10T10:00:00.000Z',
              properties: { title: { type: 'title', title: [{ plain_text: 'Design Doc' }] } },
            }),
            { status: 200 },
          );
        }
        if (url.includes('/v1/databases/22222222-2222-3333-4444-555555555555/query')) {
          return new Response(
            JSON.stringify({
              results: [
                {
                  object: 'page',
                  id: '11111111-2222-3333-4444-555555555555',
                  created_time: '2026-12-09T10:00:00.000Z',
                  last_edited_time: '2026-12-10T10:00:00.000Z',
                  properties: { title: { type: 'title', title: [{ plain_text: 'DB Row 1' }] } },
                },
              ],
              has_more: true,
              next_cursor: 'cur_2',
            }),
            { status: 200 },
          );
        }
        if (url.includes('/v1/blocks/11111111-2222-3333-4444-555555555555/children')) {
          if (failBlocksWith429) return new Response('{}', { status: 429 });
          return new Response(
            JSON.stringify({
              results: [{ id: 'b1', type: 'paragraph', paragraph: { rich_text: [{ plain_text: 'Hello Notion' }] } }],
              has_more: false,
            }),
            { status: 200 },
          );
        }
        if (url === 'https://www.notion.so/image/redirect-safe') {
          return new Response(null, { status: 302, headers: { location: 'https://prod-files-secure.s3.us-west-2.amazonaws.com/test.png' } });
        }
        if (url === 'https://www.notion.so/image/redirect-evil') {
          return new Response(null, { status: 302, headers: { location: 'https://evil.example.com/pwn.png' } });
        }
        if (url.startsWith('https://prod-files-secure.s3.us-west-2.amazonaws.com/test.png')) {
          return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200, headers: { 'content-type': 'image/png' } });
        }
        if (url.startsWith('https://prod-files-secure.s3.us-west-2.amazonaws.com/html')) {
          return new Response('<html>evil</html>', { status: 200, headers: { 'content-type': 'text/html' } });
        }
        if (url.startsWith('https://prod-files-secure.s3.us-west-2.amazonaws.com/huge')) {
          return new Response(new Uint8Array([1]), {
            status: 200,
            headers: { 'content-type': 'application/octet-stream', 'content-length': String(30 * 1024 * 1024) },
          });
        }
        return new Response('not found', { status: 404 });
      },
    });

    const ann = await t.signIn('ann');
    const bob = await t.signIn('bob');

    // Disconnected search returns 409 (not 401 which would trigger client logout).
    expect((await t.call('/api/integrations/notion/search', {}, ann.cookie)).status).toBe(409);

    // Malformed token with CR/LF rejected with 400.
    expect(
      (await t.call('/api/integrations/notion/connect', { method: 'POST', body: JSON.stringify({ token: 'ntn_bad\r\nX-Inject: 1' }) }, ann.cookie)).status,
    ).toBe(400);

    // Invalid token rejected.
    expect(
      (await t.call('/api/integrations/notion/connect', { method: 'POST', body: JSON.stringify({ token: 'ntn_wrong_token_000' }) }, ann.cookie)).status,
    ).toBe(400);

    // Valid token connects and stays isolated per user.
    const conn = await t.call('/api/integrations/notion/connect', { method: 'POST', body: JSON.stringify({ token: 'ntn_valid_token_12345' }) }, ann.cookie);
    expect(conn.status).toBe(200);
    expect(await conn.json()).toEqual({ connected: true, workspaceName: 'Design Hub' });
    expect(((await (await t.call('/api/integrations/notion/status', {}, bob.cookie)).json()) as { connected: boolean }).connected).toBe(false);

    // Search returns shared items.
    const search = (await (await t.call('/api/integrations/notion/search?q=Design', {}, ann.cookie)).json()) as {
      items: { id: string; title: string; icon: string | null }[];
    };
    expect(search.items).toHaveLength(1);
    expect(search.items[0]).toMatchObject({ title: 'Design Doc', icon: '📘' });

    // Pull returns page + blocks; incremental pull > 60s newer returns 0 pages.
    const pull1 = (await (
      await t.call(
        '/api/integrations/notion/pull',
        { method: 'POST', body: JSON.stringify({ targetId: '11111111-2222-3333-4444-555555555555', targetType: 'page' }) },
        ann.cookie,
      )
    ).json()) as { pages: { title: string; blocks: unknown[] }[] };
    expect(pull1.pages).toHaveLength(1);
    expect(pull1.pages[0].title).toBe('Design Doc');

    const pull2 = (await (
      await t.call(
        '/api/integrations/notion/pull',
        {
          method: 'POST',
          body: JSON.stringify({
            targetId: '11111111-2222-3333-4444-555555555555',
            targetType: 'page',
            since: Date.parse('2026-12-10T10:02:00.000Z'),
          }),
        },
        ann.cookie,
      )
    ).json()) as { pages: unknown[] };
    expect(pull2.pages).toHaveLength(0);

    // Database pull returns nextCursor for pagination.
    const dbPull = (await (
      await t.call(
        '/api/integrations/notion/pull',
        { method: 'POST', body: JSON.stringify({ targetId: '22222222-2222-3333-4444-555555555555', targetType: 'database' }) },
        ann.cookie,
      )
    ).json()) as { pages: unknown[]; hasMore: boolean; nextCursor: string | null };
    expect(dbPull.pages).toHaveLength(1);
    expect(dbPull.hasMore).toBe(true);
    expect(dbPull.nextCursor).toBe('cur_2');

    // Upstream 429 during block fetch propagates 429 instead of overwriting with blank blocks.
    failBlocksWith429 = true;
    const pull429 = await t.call(
      '/api/integrations/notion/pull',
      { method: 'POST', body: JSON.stringify({ targetId: '11111111-2222-3333-4444-555555555555', targetType: 'page' }) },
      ann.cookie,
    );
    expect(pull429.status).toBe(429);
    failBlocksWith429 = false;

    // Media proxy follows safe Notion redirect, blocks unsafe redirect, and sandboxes HTML responses.
    const mediaOk = await t.call(
      '/api/integrations/notion/media',
      { method: 'POST', body: JSON.stringify({ url: 'https://www.notion.so/image/redirect-safe' }) },
      ann.cookie,
    );
    expect(mediaOk.status).toBe(200);
    expect(new Uint8Array(await mediaOk.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3, 4]));

    const mediaEvilRedirect = await t.call(
      '/api/integrations/notion/media',
      { method: 'POST', body: JSON.stringify({ url: 'https://www.notion.so/image/redirect-evil' }) },
      ann.cookie,
    );
    expect(mediaEvilRedirect.status).toBe(400);

    const mediaHtml = await t.call(
      '/api/integrations/notion/media',
      { method: 'POST', body: JSON.stringify({ url: 'https://prod-files-secure.s3.us-west-2.amazonaws.com/html' }) },
      ann.cookie,
    );
    expect(mediaHtml.status).toBe(200);
    expect(mediaHtml.headers.get('content-security-policy')).toBe('sandbox');
    expect(mediaHtml.headers.get('content-disposition')).toBe('attachment');

    // Oversized media rejected with 413 and unconfigured OAuth start returns 501.
    expect(
      (
        await t.call(
          '/api/integrations/notion/media',
          { method: 'POST', body: JSON.stringify({ url: 'https://prod-files-secure.s3.us-west-2.amazonaws.com/huge' }) },
          ann.cookie,
        )
      ).status,
    ).toBe(413);
    expect((await t.call('/api/integrations/notion/oauth/start', { method: 'POST' }, ann.cookie)).status).toBe(501);

    // Disconnect wipes token.
    expect((await t.call('/api/integrations/notion', { method: 'DELETE' }, ann.cookie)).status).toBe(200);
    const s1 = (await (await t.call('/api/integrations/notion/status', {}, ann.cookie)).json()) as { connected: boolean };
    expect(s1.connected).toBe(false);
  });

  it('skips inaccessible nested child blocks on 403/404, forwards Retry-After on 429, and clears revoked tokens on 401', async () => {
    let revokeToken = false;
    let rateLimitSearch = false;
    const t = setup({
      googleFetch: async (input) => {
        const url = String(input);
        if (url === 'https://api.notion.com/v1/users/me') {
          return new Response(JSON.stringify({ name: 'Bot', bot: { workspace_name: 'Team' } }), { status: 200 });
        }
        if (url === 'https://api.notion.com/v1/search') {
          if (revokeToken) return new Response('{}', { status: 401 });
          if (rateLimitSearch) return new Response('{}', { status: 429, headers: { 'retry-after': '17' } });
          return new Response(JSON.stringify({ results: [] }), { status: 200 });
        }
        if (url.includes('/v1/pages/11111111-2222-3333-4444-555555555555')) {
          return new Response(
            JSON.stringify({
              object: 'page',
              id: '11111111-2222-3333-4444-555555555555',
              created_time: '2026-12-09T10:00:00.000Z',
              last_edited_time: '2026-12-10T10:00:00.000Z',
              properties: { title: { type: 'title', title: [{ plain_text: 'Synced Doc' }] } },
            }),
            { status: 200 },
          );
        }
        if (url.includes('/v1/blocks/11111111-2222-3333-4444-555555555555/children')) {
          return new Response(
            JSON.stringify({
              results: [
                { id: 'b-keep', type: 'paragraph', has_children: false, paragraph: { rich_text: [{ plain_text: 'Visible' }] } },
                { id: 'b-nested-403', type: 'synced_block', has_children: true, synced_block: { synced_from: { block_id: 'other' } } },
              ],
              has_more: false,
            }),
            { status: 200 },
          );
        }
        if (url.includes('/v1/blocks/b-nested-403/children')) {
          return new Response(JSON.stringify({ code: 'restricted_resource' }), { status: 403 });
        }
        return new Response('not found', { status: 404 });
      },
    });

    const ann = await t.signIn('ann');
    expect(
      (await t.call('/api/integrations/notion/connect', { method: 'POST', body: JSON.stringify({ token: 'ntn_valid_token_99999' }) }, ann.cookie)).status,
    ).toBe(200);

    // Nested child 403 is skipped cleanly rather than aborting the whole page pull.
    const pullRes = await t.call(
      '/api/integrations/notion/pull',
      { method: 'POST', body: JSON.stringify({ targetId: '11111111-2222-3333-4444-555555555555', targetType: 'page' }) },
      ann.cookie,
    );
    expect(pullRes.status).toBe(200);
    const pullData = (await pullRes.json()) as { pages: { blocks: { id: string }[] }[] };
    expect(pullData.pages).toHaveLength(1);
    expect(pullData.pages[0].blocks.map((b) => b.id)).toEqual(['b-keep', 'b-nested-403']);

    // 429 forwards Retry-After header.
    rateLimitSearch = true;
    const rlRes = await t.call('/api/integrations/notion/search', {}, ann.cookie);
    expect(rlRes.status).toBe(429);
    expect(rlRes.headers.get('retry-after')).toBe('17');
    rateLimitSearch = false;

    // 401 from Notion revokes stored token and returns 409 so client prompts reconnect cleanly.
    revokeToken = true;
    expect((await t.call('/api/integrations/notion/search', {}, ann.cookie)).status).toBe(409);
    expect(((await (await t.call('/api/integrations/notion/status', {}, ann.cookie)).json()) as { connected: boolean }).connected).toBe(false);
  });
});
