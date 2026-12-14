import { describe, expect, it } from 'vitest';
import { removeExpired } from './cleanup';
import type { ServerDraft } from '../src/sync/protocol';
import { DRAFT_DAYS, MAX_DRAFT_BYTES, MAX_DRAFTS } from './drafts';
import { DAY, setup } from './testHarness';

const doc = (text: string) => ({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] });

async function withAccounts() {
  const t = setup();
  const ann = await t.signIn('ann');
  const ben = await t.signIn('ben');
  const put = (cookie: string, drafts: unknown) => t.call('/api/drafts', { method: 'PUT', body: JSON.stringify({ drafts }) }, cookie);
  const get = async (cookie: string, since?: number) =>
    (await (await t.call(`/api/drafts${since === undefined ? '' : `?since=${since}`}`, {}, cookie)).json()) as { drafts: ServerDraft[]; at: number };
  return { ...t, ann, ben, put, get };
}

describe('drafts that follow an account between devices', () => {
  it('keeps each draft for its own account, and gives back those changed since', async () => {
    const { ann, ben, put, get, advance } = await withAccounts();
    expect((await put(ann.cookie, [{ kind: 'journal', key: '/journal', value: doc('Buy milk') }, { kind: 'comment', key: 'card-1', value: 'Looks good' }])).status).toBe(200);
    const first = await get(ann.cookie);
    expect(first.drafts.map((d) => [d.kind, d.key, d.value])).toEqual([
      ['journal', '/journal', doc('Buy milk')],
      ['comment', 'card-1', 'Looks good'],
    ]);
    expect((await get(ben.cookie)).drafts).toEqual([]);

    advance(1000);
    await put(ann.cookie, [{ kind: 'comment', key: 'card-1', value: 'Looks good, but' }]);
    const next = await get(ann.cookie, first.at);
    expect(next.drafts.map((d) => d.value)).toEqual(['Looks good, but']);
    expect(next.at).toBeGreaterThan(first.at);
    expect((await get(ann.cookie, next.at)).drafts).toEqual([]);
  });

  it('keeps one sent or emptied as gone, for devices that had it, but not for one asking afresh', async () => {
    const { ann, put, get, advance } = await withAccounts();
    await put(ann.cookie, [{ kind: 'journal', key: '/journal', value: doc('Buy milk') }]);
    const before = await get(ann.cookie);
    advance(1000);
    await put(ann.cookie, [{ kind: 'journal', key: '/journal', value: null }]);
    expect((await get(ann.cookie, before.at)).drafts.map((d) => [d.key, d.value])).toEqual([['/journal', null]]);
    expect((await get(ann.cookie)).drafts).toEqual([]);
  });

  it('orders changes by when they arrive, even two in the same moment', async () => {
    const { ann, put, get } = await withAccounts();
    await put(ann.cookie, [{ kind: 'comment', key: 'c', value: 'one' }]);
    const seen = await get(ann.cookie);
    await put(ann.cookie, [{ kind: 'comment', key: 'c', value: 'two' }]);
    const later = await get(ann.cookie, seen.at);
    expect(later.drafts.map((d) => d.value)).toEqual(['two']);
  });

  it('turns down what it can’t keep', async () => {
    const { ann, put } = await withAccounts();
    expect((await put(ann.cookie, [])).status).toBe(400);
    expect((await put(ann.cookie, [{ kind: 'email', key: 'x', value: 'hi' }])).status).toBe(400);
    expect((await put(ann.cookie, [{ kind: 'comment', key: '', value: 'hi' }])).status).toBe(400);
    expect((await put(ann.cookie, [{ kind: 'comment', key: 'c' }])).status).toBe(400);
    expect((await put(ann.cookie, [{ kind: 'comment', key: 'c', value: 'x'.repeat(MAX_DRAFT_BYTES) }])).status).toBe(413);
  });

  it('needs a session', async () => {
    const { call } = await withAccounts();
    expect((await call('/api/drafts')).status).toBe(401);
  });

  it('forgets those left 30 days, at the daily cleanup, but keeps seen read watermarks and sticker metadata', async () => {
    const { ann, put, get, db } = await withAccounts();
    await put(ann.cookie, [
      { kind: 'comment', key: 'c', value: 'old' },
      { kind: 'seen', key: 'vault-1', value: { at: 999_000, unread: true } },
      { kind: 'stickers', key: 'favorites', value: [{ id: 'st-1', addedAt: 100 }] },
      { kind: 'translate', key: 'vault-1', value: { enabled: true, to: 'en', mode: 'bilingual' } },
    ]);
    await removeExpired(db, 1_000_000 + (DRAFT_DAYS - 1) * DAY);
    expect((await get(ann.cookie)).drafts).toHaveLength(4);
    await removeExpired(db, 1_000_000 + (DRAFT_DAYS + 1) * DAY);
    const remaining = (await get(ann.cookie)).drafts;
    expect(remaining).toHaveLength(3);
    expect(remaining.map((d) => d.kind).sort()).toEqual(['seen', 'stickers', 'translate']);
  });

  it('allows updating an existing draft when already at MAX_DRAFTS, while rejecting new ones', async () => {
    const { ann, put, db } = await withAccounts();
    const stmt = db.prepare(`INSERT INTO drafts (user_id, kind, key, body, updated_at) VALUES (?, 'comment', ?, '"x"', 1)`);
    await db.batch(Array.from({ length: MAX_DRAFTS }, (_, i) => stmt.bind(ann.user.id, `k-${i}`)));
    expect((await put(ann.cookie, [{ kind: 'comment', key: 'k-0', value: 'updated' }])).status).toBe(200);
    expect((await put(ann.cookie, [{ kind: 'comment', key: 'brand-new', value: 'over limit' }])).status).toBe(413);
  });
});
