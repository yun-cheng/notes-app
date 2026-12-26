import { describe, expect, it } from 'vitest';
import { notifyUsers, wakeUsers } from './live';
import { people, rec } from './testHarness';

async function readStreamText(res: Response): Promise<string> {
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let out = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    out += decoder.decode(value, { stream: true });
  }
  return out;
}

describe('live sync events (SSE)', () => {
  it('immediately emits sync when cursor is behind', async () => {
    const { ann, push, call } = await people();
    await push(ann.cookie, [rec(ann.vault, 'c1')]);

    const res = await call('/api/sync/events?since=0&timeout=500', {}, ann.cookie);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const body = await readStreamText(res);
    expect(body).toContain('event: hello');
    expect(body).toContain('event: sync');
    expect(body).toContain('"seq":1');
  });

  it('wakes immediately when another member pushes to a shared vault', async () => {
    const { ann, ben, send, push, call, json } = await people();
    const shared = await json<{ id: string }>(send(ann.cookie, 'POST', '/api/vaults', { name: 'Family' }));
    await send(ann.cookie, 'POST', `/api/vaults/${shared.id}/members`, { email: ben.user.email, role: 'editor' });

    const res = await call('/api/sync/events?since=0&timeout=4000', {}, ben.cookie);
    const reading = readStreamText(res);

    // Push shortly after opening the stream; ben should wake up immediately rather than waiting 4s.
    await new Promise((r) => setTimeout(r, 30));
    const started = Date.now();
    await push(ann.cookie, [rec(shared.id, 'msg-1')]);

    const body = await reading;
    const elapsed = Date.now() - started;
    expect(body).toContain('event: sync');
    expect(body).toContain('"seq":1');
    expect(elapsed).toBeLessThan(300);
  });

  it('wakes immediately when a comment is posted on a shared card', async () => {
    const { ann, ben, send, push, call, json } = await people();
    const shared = await json<{ id: string }>(send(ann.cookie, 'POST', '/api/vaults', { name: 'Family' }));
    await send(ann.cookie, 'POST', `/api/vaults/${shared.id}/members`, { email: ben.user.email, role: 'editor' });
    await push(ann.cookie, [rec(shared.id, 'card-1')]);

    const res = await call('/api/sync/events?since=1&timeout=4000', {}, ben.cookie);
    const reading = readStreamText(res);

    await new Promise((r) => setTimeout(r, 30));
    const started = Date.now();
    await send(ann.cookie, 'POST', '/api/cards/card-1/comments', { body: 'Looks great!' });

    const body = await reading;
    const elapsed = Date.now() - started;
    expect(body).toContain('event: sync');
    expect(elapsed).toBeLessThan(300);
  });

  it('marks non-seq wakeups (e.g. resolving a comment) as changed so clients still sync', async () => {
    const { ann, ben, send, push, call, json } = await people();
    const shared = await json<{ id: string }>(send(ann.cookie, 'POST', '/api/vaults', { name: 'Family' }));
    await send(ann.cookie, 'POST', `/api/vaults/${shared.id}/members`, { email: ben.user.email, role: 'editor' });
    await push(ann.cookie, [rec(shared.id, 'card-1')]);
    const { comments } = await json<{ comments: { id: string }[] }>(send(ann.cookie, 'POST', '/api/cards/card-1/comments', { body: 'Hi' }));

    const res = await call('/api/sync/events?since=1&timeout=4000', {}, ben.cookie);
    const reading = readStreamText(res);
    await new Promise((r) => setTimeout(r, 30));
    await send(ann.cookie, 'PATCH', `/api/cards/card-1/comments/${comments[0].id}`, { resolved: true });

    const body = await reading;
    expect(body).toContain('event: sync');
    expect(body).toContain('"changed":true');
  });

  it('ignores pushes to another user’s private vault and closes cleanly on timeout', async () => {
    const { ann, ben, push, call } = await people();
    const res = await call('/api/sync/events?since=0&timeout=120', {}, ben.cookie);
    const reading = readStreamText(res);

    await new Promise((r) => setTimeout(r, 20));
    await push(ann.cookie, [rec(ann.vault, 'private-1')]);

    const body = await reading;
    expect(body).toContain('event: hello');
    expect(body).not.toContain('event: sync');
    expect(body).toContain('event: done');
    expect(body).toContain(': keepalive');
  });

  it('wakes within a few seconds for a write seen by another server instance, by its change mark', async () => {
    const { ann, call, db } = await people();
    const res = await call('/api/sync/events?since=0&timeout=6000', {}, ann.cookie);
    const reading = readStreamText(res);
    await new Promise((r) => setTimeout(r, 30));
    // Another isolate's write bumps the mark, without waking this one's listeners.
    await db.prepare(`UPDATE users SET live_mark = live_mark + 1 WHERE id = ?`).bind(ann.user.id).run();
    const started = Date.now();
    const body = await reading;
    expect(body).toContain('event: sync');
    expect(Date.now() - started).toBeLessThan(3800);
  });

  it('says a comment came while the stream was away, from the last one it saw', async () => {
    const { ann, ben, send, push, call, json, advance } = await people();
    const shared = await json<{ id: string }>(send(ann.cookie, 'POST', '/api/vaults', { name: 'Family' }));
    await send(ann.cookie, 'POST', `/api/vaults/${shared.id}/members`, { email: ben.user.email, role: 'editor' });
    await push(ann.cookie, [rec(shared.id, 'card-1')]);
    const hello = await readStreamText(await call('/api/sync/events?since=1&timeout=50', {}, ben.cookie));
    const seen = (JSON.parse(hello.split('data: ')[1].split('\n')[0]) as { comments: number }).comments;
    advance(1000);
    await send(ann.cookie, 'POST', '/api/cards/card-1/comments', { body: 'Looks great!' });
    const body = await readStreamText(await call(`/api/sync/events?since=1&commentsSince=${seen}&timeout=50`, {}, ben.cookie));
    expect(body).toContain('event: sync');
  });

  it('says a non-seq wakeup (e.g. a call or voice room) came while the stream was away, from markSince', async () => {
    const { ann, call, db } = await people();
    const hello = await readStreamText(await call('/api/sync/events?since=0&timeout=50', {}, ann.cookie));
    const mark = (JSON.parse(hello.split('data: ')[1].split('\n')[0]) as { mark: number }).mark;
    await wakeUsers(db, [ann.user.id]);
    const body = await readStreamText(await call(`/api/sync/events?since=0&markSince=${mark}&timeout=50`, {}, ann.cookie));
    expect(body).toContain('event: sync');
    expect(body).toContain('"changed":true');
    expect(body).toContain(`"mark":${mark + 1}`);
  });

  it('does not drop a wakeup that arrives before the stream enters its wait loop', async () => {
    const { ann, call, db } = await people();
    const realPrepare = db.prepare;
    let fired = false;
    db.prepare = (sql) => {
      // Simulate an in-isolate notify firing right while latestWatermark is running, before waitStep starts.
      if (!fired && sql.includes('UNION ALL')) {
        fired = true;
        notifyUsers([ann.user.id]);
      }
      return realPrepare(sql);
    };
    const started = Date.now();
    const body = await readStreamText(await call('/api/sync/events?since=0&timeout=4000', {}, ann.cookie));
    db.prepare = realPrepare;
    expect(body).toContain('event: sync');
    expect(Date.now() - started).toBeLessThan(300);
  });

  it('chunks wakeUsers into <= 80 bound parameters per statement for large spaces', async () => {
    const { ann, db } = await people();
    const realPrepare = db.prepare;
    const paramCounts: number[] = [];
    db.prepare = (sql) => {
      const stmt = realPrepare(sql);
      if (sql.includes('SET live_mark = live_mark + 1')) {
        return {
          ...stmt,
          bind(...values: unknown[]) {
            paramCounts.push(values.length);
            return stmt.bind(...values);
          },
        };
      }
      return stmt;
    };
    const many = [ann.user.id, ...Array.from({ length: 120 }, (_, i) => `u-${i}`)];
    await wakeUsers(db, many);
    db.prepare = realPrepare;
    expect(paramCounts).toEqual([80, 41]);
    const row = await db.prepare(`SELECT live_mark FROM users WHERE id = ?`).bind(ann.user.id).first<{ live_mark: number }>();
    expect(row?.live_mark).toBe(1);
  });

  it('tells of read status on its own, without a sync and with the stream left open', async () => {
    const { ann, call, send, push } = await people();
    await push(ann.cookie, [rec(ann.vault, 'post')]);
    const res = await call('/api/sync/events?since=1&timeout=400', {}, ann.cookie);
    const reading = readStreamText(res);
    await new Promise((r) => setTimeout(r, 30));
    await send(ann.cookie, 'PUT', '/api/feeds/reads', { reads: [{ cardId: 'post', at: 1, read: true }] });
    await new Promise((r) => setTimeout(r, 30));
    await send(ann.cookie, 'PUT', '/api/drafts', { drafts: [{ kind: 'seen', key: ann.vault, value: { at: 5 } }] });

    const body = await reading;
    expect(body).toMatch(/event: hello\ndata: \{[^}]*"reads":0/);
    expect(body).toMatch(/event: reads\ndata: \{"reads":1\}[\s\S]*event: reads\ndata: \{"reads":2\}/);
    expect(body).not.toContain('event: sync');
    expect(body).toContain('event: done');
  });

  it('takes several changes to read status at once, or a late wake for one, for nothing more than that', async () => {
    const { ann, call, send, push, db } = await people();
    await push(ann.cookie, [rec(ann.vault, 'a'), rec(ann.vault, 'b')]);
    const res = await call('/api/sync/events?since=2&timeout=400', {}, ann.cookie);
    const reading = readStreamText(res);
    await new Promise((r) => setTimeout(r, 30));
    await Promise.all([
      send(ann.cookie, 'PUT', '/api/feeds/reads', { reads: [{ cardId: 'a', at: 1, read: true }] }),
      send(ann.cookie, 'PUT', '/api/feeds/reads', { reads: [{ cardId: 'b', at: 1, read: true }] }),
      send(ann.cookie, 'PUT', '/api/drafts', { drafts: [{ kind: 'seen', key: ann.vault, value: { at: 5 } }] }),
    ]);
    // Its change was already told, by the stream's own look, when this wake comes.
    for (let i = 0; i < 3; i++) notifyUsers([ann.user.id], 'reads');
    const body = await reading;
    expect(body).toContain('event: reads');
    expect(body).not.toContain('event: sync');
    expect(body).toContain('event: done');
    expect(await db.prepare('SELECT read_mark FROM users WHERE id = ?').bind(ann.user.id).first()).toEqual({ read_mark: 3 });
  });

  it('still syncs for an entry that comes after read status changed', async () => {
    const { ann, call, send, push } = await people();
    await push(ann.cookie, [rec(ann.vault, 'post')]);
    const res = await call('/api/sync/events?since=1&timeout=4000', {}, ann.cookie);
    const reading = readStreamText(res);
    await new Promise((r) => setTimeout(r, 30));
    await send(ann.cookie, 'PUT', '/api/feeds/reads', { reads: [{ cardId: 'post', at: 1, read: true }] });
    await push(ann.cookie, [rec(ann.vault, 'next')]);
    const body = await reading;
    expect(body).toContain('event: reads');
    expect(body).toMatch(/event: sync\ndata: \{"seq":2/);
  });
});
