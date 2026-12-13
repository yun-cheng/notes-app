import { describe, expect, it } from 'vitest';
import { makeBackup } from '../src/domain/backup';
import { connectAi, rec, setup } from './testHarness';
import { htmlToReadableMarkdown } from './unfurl';

describe('server capture, clip-url, outgoing .ics feed, Drive backup, and MCP boosters', () => {
  it('extracts clean readable Markdown from HTML while preserving pre blocks, article headers, and stripping scripts', () => {
    const html = `<!doctype html>
      <html>
        <head><title>Ignored</title></head>
        <body>
          <nav><a href="/home">Home</a></nav>
          <article>
            <header><h1>Great Post</h1></header>
            <p>Hello <strong>world</strong> and <a href="/docs(v2)">docs</a>. Literal &amp;lt;tag&amp;gt;.</p>
            <pre><code>function id&lt;T&gt;(x: T) {\n  return x;\n}</code></pre>
            <script>alert("xss")</script >
            <ul><li>First item</li><li>Second item</li></ul>
            <blockquote>Wise quote</blockquote>
            <script>unclosed_trailing_script()
          </article>
          <footer>Copyright</footer>
        </body>
      </html>`;
    const md = htmlToReadableMarkdown(html, 'https://example.com/blog/post');
    expect(md).toContain('# Great Post');
    expect(md).toContain('**world**');
    expect(md).toContain('[docs](https://example.com/docs%28v2%29)');
    expect(md).toContain('Literal &lt;tag&gt;.');
    expect(md).toContain('function id<T>(x: T) {\n  return x;\n}');
    expect(md).toContain('- First item');
    expect(md).toContain('> Wise quote');
    expect(md).not.toContain('alert("xss")');
    expect(md).not.toContain('unclosed_trailing_script');
    expect(md).not.toContain('Copyright');
  });

  it('clips public URLs, blocks private URLs, serves token-protected .ics todo feeds, uploads Drive backups, and runs MCP clip_url + batch_create_cards', async () => {
    let uploadedFilename: string | null = null;
    const t = setup({
      clientSecret: 'secret',
      webFetch: async (url) => {
        if (url === 'https://blog.example.com/article') {
          return new Response(
            `<html><head><meta property="og:title" content="Deep Work Guide"/><meta property="og:site_name" content="Example Blog"/></head>
             <body><article><h1>Deep Work Guide</h1><p>Focus without distractions for 90 minutes.</p></article></body></html>`,
            { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } },
          );
        }
        return new Response('not found', { status: 404 });
      },
      googleFetch: async (url, init) => {
        const s = String(url);
        if (s.includes('/drive/v3/files?fields=id')) {
          return new Response(JSON.stringify({ id: 'drive-folder-1' }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (s.includes('/upload/drive/v3/files')) {
          const text = new TextDecoder().decode(init?.body as ArrayBuffer);
          const m = /"name":"([^"]+)"/.exec(text);
          uploadedFilename = m?.[1] ?? null;
          return new Response(JSON.stringify({ id: 'drive-backup-file-1' }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return new Response('not found', { status: 404 });
      },
    });

    const ann = await t.signIn('ann');

    // 1) POST /api/clip-url
    expect(
      (await t.call('/api/clip-url', { method: 'POST', body: JSON.stringify({ url: 'http://127.0.0.1/secret' }) }, ann.cookie)).status,
    ).toBe(400);

    const clipRes = await t.call(
      '/api/clip-url',
      { method: 'POST', body: JSON.stringify({ url: 'https://blog.example.com/article' }) },
      ann.cookie,
    );
    expect(clipRes.status).toBe(200);
    const clip = (await clipRes.json()) as { title: string; site: string; markdown: string };
    expect(clip.title).toBe('Deep Work Guide');
    expect(clip.site).toBe('Example Blog');
    expect(clip.markdown).toContain('Focus without distractions');

    // 2) Outgoing .ics feed: seed open timed todo, open all-day todo, done todo, and encrypted-vault todo
    const privRes = await t.call(
      '/api/vaults',
      { method: 'POST', body: JSON.stringify({ name: 'Private', pin: { salt: 'c2FsdA==', hash: 'aGFzaA==', iterations: 300_000 } }) },
      ann.cookie,
    );
    expect(privRes.status).toBe(201);
    const privVaultId = ((await privRes.json()) as { id: string }).id;

    await t.push(ann.cookie, [
      rec(ann.vault, 'todo-open', {
        payload: JSON.stringify({
          type: 'todo',
          title: 'Ship release',
          status: 'open',
          due: '2026-12-20',
          dueTime: '14:30',
          completedAt: null,
          content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Check CI first' }] }] },
          tags: [],
          createdAt: 1000,
        }),
      }),
      rec(ann.vault, 'todo-done', {
        payload: JSON.stringify({
          type: 'todo',
          title: 'Already finished',
          status: 'done',
          due: '2026-12-19',
          completedAt: 2000,
          content: { type: 'doc', content: [] },
          tags: [],
          createdAt: 1000,
        }),
      }),
      rec(privVaultId, 'todo-secret', {
        payload: 'e1:ciphertext-blob',
      }),
    ]);

    const feedSt0 = (await (await t.call('/api/export/calendar-feed/status', {}, ann.cookie)).json()) as { enabled: boolean };
    expect(feedSt0.enabled).toBe(false);

    // Reject encrypted vault filter
    const badVaultFeed = await t.call(
      '/api/export/calendar-feed/enable',
      { method: 'POST', body: JSON.stringify({ vaultId: privVaultId }) },
      ann.cookie,
    );
    expect(badVaultFeed.status).toBe(400);

    const enabled = (await (
      await t.call('/api/export/calendar-feed/enable', { method: 'POST', body: JSON.stringify({}) }, ann.cookie)
    ).json()) as { enabled: boolean; url: string };
    expect(enabled.enabled).toBe(true);
    expect(enabled.url).toContain('/api/public/calendar/');

    const publicPath = new URL(enabled.url).pathname;
    const icsRes = await t.call(publicPath);
    expect(icsRes.status).toBe(200);
    expect(icsRes.headers.get('content-type')).toContain('text/calendar');
    const icsText = await icsRes.text();
    expect(icsText).toContain('BEGIN:VCALENDAR');
    expect(icsText).toContain('SUMMARY:Ship release');
    expect(icsText).toContain('DTSTART:20261220T143000');
    expect(icsText).toContain('DTEND:20261220T153000');
    expect(icsText).not.toContain('Already finished');
    expect(icsText).not.toContain('todo-secret');

    // Rotate invalidates old URL
    const rotated = (await (
      await t.call('/api/export/calendar-feed/enable', { method: 'POST', body: JSON.stringify({ rotate: true }) }, ann.cookie)
    ).json()) as { url: string };
    expect(rotated.url).not.toBe(enabled.url);
    expect((await t.call(publicPath)).status).toBe(404);
    expect((await t.call(new URL(rotated.url).pathname)).status).toBe(200);

    // Disable revokes feed
    expect((await t.call('/api/export/calendar-feed', { method: 'DELETE' }, ann.cookie)).status).toBe(200);
    expect((await t.call(new URL(rotated.url).pathname)).status).toBe(404);

    // 3) Google Drive backup snapshot
    const backupJson = JSON.stringify(makeBackup([], []));
    // Disconnected Drive returns 409
    const noDrive = await t.call(
      '/api/drive/backup',
      { method: 'POST', body: JSON.stringify({ json: backupJson }) },
      ann.cookie,
    );
    expect(noDrive.status).toBe(409);

    // Connect Drive row directly in DB for test
    await t.db
      .prepare(
        `INSERT INTO drive_accounts (user_id, email, refresh_token, access_token, access_expires_at, folder_id, connected_at)
         VALUES (?, 'ann@example.com', 'ref-1', 'acc-1', ?, NULL, ?)`,
      )
      .bind(ann.user.id, 9_999_999_999, 1000)
      .run();

    // Reject invalid backup format
    expect(
      (await t.call('/api/drive/backup', { method: 'POST', body: JSON.stringify({ json: '{"bad":true}' }) }, ann.cookie)).status,
    ).toBe(400);

    const upRes = await t.call(
      '/api/drive/backup',
      { method: 'POST', body: JSON.stringify({ filename: 'notes-backup-2026-12-13.json', json: backupJson }) },
      ann.cookie,
    );
    expect(upRes.status).toBe(200);
    expect(uploadedFilename).toBe('notes-backup-2026-12-13.json');

    const bkSt = (await (await t.call('/api/drive/backup/status', {}, ann.cookie)).json()) as {
      driveConnected: boolean;
      filename: string;
      fileId: string;
    };
    expect(bkSt).toMatchObject({ driveConnected: true, filename: 'notes-backup-2026-12-13.json', fileId: 'drive-backup-file-1' });

    // Coordinator accepts drive_backup lease
    const leaseRes = await t.call(
      '/api/integrations/drive_backup/lease',
      { method: 'POST', body: JSON.stringify({ deviceId: 'mac-dev-1', platform: 'mac_desktop' }) },
      ann.cookie,
    );
    expect(leaseRes.status).toBe(200);

    // 4) MCP clip_url and batch_create_cards
    await t.call(`/api/vaults/${ann.vault}`, { method: 'PATCH', body: JSON.stringify({ ai_access: 'write' }) }, ann.cookie);
    const ai = await connectAi(t.call, ann.cookie);
    const mcpCall = async (name: string, args: Record<string, unknown>) => {
      const res = await t.call('/api/mcp', {
        method: 'POST',
        headers: { authorization: `Bearer ${ai.access_token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
      });
      return (await res.json()) as { result?: { content: { text: string }[]; isError?: boolean } };
    };

    const mcpClip = await mcpCall('clip_url', {
      url: 'https://blog.example.com/article',
      note: 'Read this weekend',
      tags: ['Reading'],
    });
    expect(mcpClip.result?.isError).toBeFalsy();
    expect(mcpClip.result?.content[0].text).toContain('Clipped "Deep Work Guide"');

    // Unreachable/404 URL must fail loudly instead of creating a stub note
    const mcpClipMissing = await mcpCall('clip_url', { url: 'https://blog.example.com/missing' });
    expect(mcpClipMissing.result?.isError).toBe(true);

    const mcpBatch = await mcpCall('batch_create_cards', {
      cards: [
        { type: 'note', title: 'Bookmark 1', markdown: 'https://one.example', tags: ['Bookmarks'] },
        { type: 'todo', title: 'Call plumber', due: '2026-12-22', time: '09:00', tags: ['Home'] },
      ],
    });
    expect(mcpBatch.result?.isError).toBeFalsy();
    expect(mcpBatch.result?.content[0].text).toContain('Created 2 cards');

    // Batch exceeding PUSH_LIMIT (cards + new tags > 40) must be rejected atomically
    const hugeBatch = await mcpCall('batch_create_cards', {
      cards: Array.from({ length: 21 }, (_, i) => ({
        type: 'note',
        title: `Item ${i}`,
        tags: [`UniqueTagA${i}`, `UniqueTagB${i}`],
      })),
    });
    expect(hugeBatch.result?.isError).toBe(true);
  });
});
