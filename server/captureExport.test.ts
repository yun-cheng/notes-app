import { describe, expect, it } from 'vitest';
import { makeBackup } from '../src/domain/backup';
import { connectAi, rec, setup } from './testHarness';
import { htmlToReadableMarkdown } from './unfurl';

describe('server capture, clip-url, outgoing .ics feed, Drive backup, and MCP boosters', () => {
  it('extracts clean readable Markdown while preserving pre blocks, article headers, self-closing boilerplate, and fences', () => {
    const html = `<!doctype html>
      <html>
        <head><title>Ignored</title></head>
        <body>
          <nav><a href="/home">Home</a></nav>
          <article>
            <header><h1>Great Post</h1></header>
            <svg class="icon" viewBox="0 0 24 24" />
            <p>Hello <strong>world</strong> and <a href="/docs(v2)">docs</a>. Literal &amp;lt;tag&amp;gt;.</p>
            <pre><code>function id&lt;T&gt;(x: T) {\n\n  return x;\n}</code></pre>
            <pre><code>\`\`\`ts\nconst x = 1;\n\`\`\`</code></pre>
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
    // Blank line inside <pre> is preserved verbatim
    expect(md).toContain('```\nfunction id<T>(x: T) {\n\n  return x;\n}\n```');
    // Embedded triple backticks switch to ~~~ fences so Markdown parsers don't break
    expect(md).toContain('~~~\n```ts\nconst x = 1;\n```\n~~~');
    expect(md).toContain('- First item');
    expect(md).toContain('> Wise quote');
    expect(md).not.toContain('alert("xss")');
    expect(md).not.toContain('unclosed_trailing_script');
    expect(md).not.toContain('Copyright');
  });

  it('clips public URLs and blocks private/loopback addresses via POST /api/clip-url', async () => {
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
    });
    const ann = await t.signIn('ann');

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
  });

  it('serves token-protected .ics todo feeds, excludes private vaults, redacts locked cardLinks, and supports rotation/disable', async () => {
    const t = setup({ clientSecret: 'secret' });
    const ann = await t.signIn('ann');

    const privRes = await t.call(
      '/api/vaults',
      { method: 'POST', body: JSON.stringify({ name: 'Private', pin: { salt: 'c2FsdA==', hash: 'aGFzaA==', iterations: 300_000 } }) },
      ann.cookie,
    );
    expect(privRes.status).toBe(201);
    const privVaultId = ((await privRes.json()) as { id: string }).id;

    await t.push(ann.cookie, [
      rec(ann.vault, 'open-ref', {
        payload: JSON.stringify({
          type: 'note',
          title: 'Release Checklist',
          content: { type: 'doc', content: [] },
          tags: [],
          createdAt: 900,
        }),
      }),
      rec(ann.vault, 'todo-open', {
        payload: JSON.stringify({
          type: 'todo',
          title: 'Ship release',
          status: 'open',
          due: '2026-12-20',
          dueTime: '14:30',
          completedAt: null,
          content: {
            type: 'doc',
            content: [
              {
                type: 'paragraph',
                content: [
                  { type: 'text', text: 'See ' },
                  { type: 'cardLink', attrs: { id: 'open-ref', label: 'Stale Name' } },
                  { type: 'text', text: ' and ' },
                  { type: 'cardLink', attrs: { id: 'todo-secret', label: 'Leaked Secret Title' } },
                ],
              },
            ],
          },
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

    // Reject encrypted/PIN vault filter
    expect(
      (await t.call('/api/export/calendar-feed/enable', { method: 'POST', body: JSON.stringify({ vaultId: privVaultId }) }, ann.cookie)).status,
    ).toBe(400);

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
    // Open cardLink resolves its live title, while private cardLink is redacted to Locked
    expect(icsText).toContain('DESCRIPTION:See Release Checklist and Locked');
    expect(icsText).not.toContain('Leaked Secret Title');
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
  });

  it('uploads Google Drive backups via direct raw JSON (multipart <=4 MiB and resumable >4 MiB) and supports drive_backup leases', async () => {
    let uploadedFilename: string | null = null;
    let resumableStarted = false;
    let resumableChunks = 0;

    const t = setup({
      clientSecret: 'secret',
      googleFetch: async (url, init) => {
        const s = String(url);
        if (s.includes('/drive/v3/files?fields=id')) {
          return new Response(JSON.stringify({ id: 'drive-folder-1' }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        if (s.includes('upload_id=sess-1')) {
          resumableChunks++;
          const cr = new Headers(init?.headers).get('content-range') ?? '';
          const m = /bytes (\d+)-(\d+)\/(\d+)/.exec(cr);
          const end = m ? Number(m[2]) : 0;
          const total = m ? Number(m[3]) : 0;
          if (end + 1 < total) {
            return new Response('', { status: 308, headers: { range: `bytes=0-${end}` } });
          }
          return new Response(JSON.stringify({ id: 'drive-backup-resumable-1' }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (s.includes('uploadType=resumable')) {
          resumableStarted = true;
          const meta = JSON.parse(String(init?.body ?? '{}')) as { name?: string };
          uploadedFilename = meta.name ?? null;
          return new Response('', {
            status: 200,
            headers: { location: 'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=sess-1' },
          });
        }
        if (s.includes('uploadType=multipart')) {
          const text = new TextDecoder().decode(init?.body as ArrayBuffer);
          const m = /"name":"([^"]+)"/.exec(text);
          uploadedFilename = m?.[1] ?? null;
          return new Response(JSON.stringify({ id: 'drive-backup-file-1' }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        return new Response('not found', { status: 404 });
      },
    });
    const ann = await t.signIn('ann');
    const backupJson = JSON.stringify(makeBackup([], []));

    // Disconnected Drive returns 409
    expect(
      (await t.call('/api/drive/backup?filename=notes-backup.json', { method: 'POST', body: backupJson }, ann.cookie)).status,
    ).toBe(409);

    await t.db
      .prepare(
        `INSERT INTO drive_accounts (user_id, email, refresh_token, access_token, access_expires_at, folder_id, connected_at)
         VALUES (?, 'ann@example.com', 'ref-1', 'acc-1', ?, NULL, ?)`,
      )
      .bind(ann.user.id, 9_999_999_999, 1000)
      .run();

    // Reject invalid backup format
    expect(
      (await t.call('/api/drive/backup', { method: 'POST', body: '{"bad":true}' }, ann.cookie)).status,
    ).toBe(400);

    // Direct raw JSON body + ?filename=... (primary client path, multipart)
    const upRes = await t.call(
      '/api/drive/backup?filename=notes-backup-2026-12-13.json',
      { method: 'POST', body: backupJson },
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

    // >4 MiB backup switches to Drive resumable chunk upload
    const padding = 'a'.repeat(4_500_000);
    const largeBackup = JSON.stringify({
      ...makeBackup([], []),
      cards: [{ id: 'big', vaultId: ann.vault, type: 'note', title: padding }],
    });
    const bigRes = await t.call(
      '/api/drive/backup?filename=notes-backup-large.json',
      { method: 'POST', body: largeBackup },
      ann.cookie,
    );
    expect(bigRes.status).toBe(200);
    expect(resumableStarted).toBe(true);
    expect(resumableChunks).toBe(2);
    expect(uploadedFilename).toBe('notes-backup-large.json');

    // Invalid >4 MiB payload (missing backup format marker) returns 400
    const badLarge = `{"notBackup":"${'x'.repeat(4_300_000)}"}`;
    expect((await t.call('/api/drive/backup', { method: 'POST', body: badLarge }, ann.cookie)).status).toBe(400);

    // Rejects >20 MiB via Content-Length upfront with 413
    const tooBigRes = await t.call(
      '/api/drive/backup',
      { method: 'POST', headers: { 'content-length': String(21 * 1024 * 1024) }, body: backupJson },
      ann.cookie,
    );
    expect(tooBigRes.status).toBe(413);

    // Coordinator accepts drive_backup lease
    const leaseRes = await t.call(
      '/api/integrations/drive_backup/lease',
      { method: 'POST', body: JSON.stringify({ deviceId: 'mac-dev-1', platform: 'mac_desktop' }) },
      ann.cookie,
    );
    expect(leaseRes.status).toBe(200);
  });

  it('runs MCP clip_url (without auto-linking untrusted HTML) and atomic batch_create_cards', async () => {
    const t = setup({
      clientSecret: 'secret',
      webFetch: async (url) => {
        if (url === 'https://blog.example.com/article') {
          return new Response(
            `<html><head><meta property="og:title" content="Deep Work Guide"/><meta property="og:site_name" content="Example Blog"/></head>
             <body><article><h1>Deep Work Guide</h1><p>Focus without distractions and see [[Private Diary]].</p></article></body></html>`,
            { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } },
          );
        }
        return new Response('not found', { status: 404 });
      },
    });
    const ann = await t.signIn('ann');
    await t.push(ann.cookie, [
      rec(ann.vault, 'note-private-diary', {
        payload: JSON.stringify({
          type: 'note',
          title: 'Private Diary',
          content: { type: 'doc', content: [] },
          tags: [],
          createdAt: 900,
        }),
      }),
    ]);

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

    // Untrusted webpage text `[[Private Diary]]` must stay plain text, never resolving into a cardLink
    const pulled = await t.db
      .prepare(`SELECT payload FROM cards WHERE vault_id = ? AND json_extract(payload, '$.title') = 'Deep Work Guide'`)
      .bind(ann.vault)
      .first<{ payload: string }>();
    expect(pulled?.payload).not.toContain('"type":"cardLink"');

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

  it('blocks non-owners from exporting owner PIN-locked/hidden spaces, excludes view-once/expired todos & out-of-scope cardLinks, and rejects oversized legacy backup wrappers', async () => {
    const startAt = Date.parse('2026-12-20T12:00:00Z');
    const t = setup({ startAt, clientSecret: 'secret' });
    const ann = await t.signIn('ann');
    const ben = await t.signIn('ben');

    // Ann creates a PIN-locked shared space (without members_need_pin) and invites Ben.
    const lockedShared = (await (
      await t.call(
        '/api/vaults',
        {
          method: 'POST',
          body: JSON.stringify({
            name: 'Owner Locked Shared',
            pin: { salt: 'c2FsdA==', hash: 'aGFzaA==', iterations: 300_000 },
          }),
        },
        ann.cookie,
      )
    ).json()) as { id: string };
    await t.call(`/api/vaults/${lockedShared.id}/members`, { method: 'POST', body: JSON.stringify({ email: ben.user.email, role: 'editor' }) }, ann.cookie);

    // Ann also creates an open shared space and another open space (out of scope for a scoped feed).
    const openSpace = (await (await t.call('/api/vaults', { method: 'POST', body: JSON.stringify({ name: 'Open Shared' }) }, ann.cookie)).json()) as { id: string };
    await t.call(`/api/vaults/${openSpace.id}/members`, { method: 'POST', body: JSON.stringify({ email: ben.user.email, role: 'editor' }) }, ann.cookie);

    await t.push(ann.cookie, [
      rec(lockedShared.id, 'locked-todo', {
        payload: JSON.stringify({ type: 'todo', title: 'Owner Secret Todo', status: 'open', due: '2026-12-22', content: { type: 'doc', content: [] }, tags: [], createdAt: startAt }),
      }),
      rec(openSpace.id, 'vo-todo', {
        payload: JSON.stringify({ type: 'todo', title: 'ViewOnce Todo', status: 'open', due: '2026-12-22', viewOnce: true, content: { type: 'doc', content: [] }, tags: [], createdAt: startAt }),
      }),
      rec(openSpace.id, 'exp-todo', {
        expires_at: startAt - 1000,
        payload: JSON.stringify({ type: 'todo', title: 'Expired Todo', status: 'open', due: '2026-12-22', expiresAt: startAt - 1000, content: { type: 'doc', content: [] }, tags: [], createdAt: startAt - 5000 }),
      }),
      rec(openSpace.id, 'live-expiring-todo', {
        expires_at: startAt + 60_000,
        payload: JSON.stringify({
          type: 'todo',
          title: 'Live Expiring Todo',
          status: 'open',
          due: '2026-12-22',
          expiresAt: startAt + 60_000,
          content: {
            type: 'doc',
            content: [{ type: 'paragraph', content: [{ type: 'cardLink', attrs: { id: 'ben-other-note', title: 'Fallback' } }] }],
          },
          tags: [],
          createdAt: startAt,
        }),
      }),
    ]);
    await t.push(ben.cookie, [
      rec(ben.vault, 'ben-other-note', {
        payload: JSON.stringify({ type: 'note', title: 'OutOfScope Personal Title', content: { type: 'doc', content: [] }, tags: [], createdAt: startAt }),
      }),
    ]);

    // Ben CANNOT enable a calendar feed scoped to Ann's owner-PIN-locked shared space.
    expect(
      (await t.call('/api/export/calendar-feed/enable', { method: 'POST', body: JSON.stringify({ vaultId: lockedShared.id }) }, ben.cookie)).status,
    ).toBe(400);

    // Even an all-spaces feed for Ben must exclude Ann's owner-PIN-locked shared space, viewOnce todos, and expired todos.
    const allFeed = (await (await t.call('/api/export/calendar-feed/enable', { method: 'POST', body: JSON.stringify({}) }, ben.cookie)).json()) as { url: string };
    const allRes = await t.call(new URL(allFeed.url).pathname);
    expect(allRes.status).toBe(200);
    expect(allRes.headers.get('cache-control')).toBe('private, no-store');
    const allText = await allRes.text();
    expect(allText).toContain('SUMMARY:Live Expiring Todo');
    expect(allText).not.toContain('Owner Secret Todo');
    expect(allText).not.toContain('ViewOnce Todo');
    expect(allText).not.toContain('Expired Todo');

    // A feed scoped to openSpace must NOT resolve cardLink titles from Ben's other spaces.
    const scopedFeed = (await (
      await t.call('/api/export/calendar-feed/enable', { method: 'POST', body: JSON.stringify({ vaultId: openSpace.id }) }, ben.cookie)
    ).json()) as { url: string };
    const scopedText = await (await t.call(new URL(scopedFeed.url).pathname)).text();
    expect(scopedText).toContain('SUMMARY:Live Expiring Todo');
    expect(scopedText).not.toContain('OutOfScope Personal Title');

    // Oversized >4 MiB legacy `{ json: ... }` envelope is rejected cleanly with 400 instead of uploaded verbatim.
    const wrappedLarge = JSON.stringify({ filename: 'old.json', json: JSON.stringify({ ...makeBackup([], []), pad: 'x'.repeat(4_300_000) }) });
    expect((await t.call('/api/drive/backup', { method: 'POST', body: wrappedLarge }, ann.cookie)).status).toBe(400);
  });
});
