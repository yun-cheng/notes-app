import { describe, expect, it } from 'vitest';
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

  it('ignores pushes to another user’s private vault and closes cleanly on timeout', async () => {
    const { ann, ben, push, call } = await people();
    const res = await call('/api/sync/events?since=0&timeout=120', {}, ben.cookie);
    const reading = readStreamText(res);

    await new Promise((r) => setTimeout(r, 20));
    await push(ann.cookie, [rec(ann.vault, 'private-1')]);

    const body = await reading;
    expect(body).toContain('event: hello');
    expect(body).not.toContain('event: sync');
    expect(body).toContain(': keepalive');
  });
});
