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

describe('how far each space has been read, across devices', () => {
  const seen = (value: unknown, key = 'space') => ({ kind: 'seen', key, value });
  async function withSeen() {
    const t = await withAccounts();
    const mark = async (value: unknown) => {
      t.advance(1000);
      expect((await t.put(t.ann.cookie, [seen(value)])).status).toBe(200);
      return (await t.get(t.ann.cookie)).drafts.find((d) => d.key === 'space')!.value;
    };
    const readMark = async () => (await t.db.prepare('SELECT read_mark FROM users WHERE id = ?').bind(t.ann.user.id).first<{ read_mark: number }>())!.read_mark;
    return { ...t, mark, readMark };
  }

  it('only moves forward, so a device back from offline doesn’t bring entries back as unread', async () => {
    const { mark } = await withSeen();
    await mark({ at: 500, feedAt: 900 });
    expect(await mark({ at: 200, feedAt: 300 })).toEqual({ at: 500, feedAt: 900 });
    // Each half on its own: seen further in its entries here, and in its posts there.
    expect(await mark({ at: 600, feedAt: 100 })).toEqual({ at: 600, feedAt: 900 });
    expect(await mark({ at: 100, feedAt: 950 })).toEqual({ at: 600, feedAt: 950 });
  });

  it('takes “Mark as unread”, and opening the space after it', async () => {
    const { mark } = await withSeen();
    await mark({ at: 500, feedAt: 900 });
    expect(await mark({ at: 500, feedAt: 900, unread: true })).toEqual({ at: 500, feedAt: 900, unread: true });
    // An old visit reported late doesn't take it off; one that saw as much does.
    expect(await mark({ at: 400, feedAt: 800 })).toEqual({ at: 500, feedAt: 900, unread: true });
    expect(await mark({ at: 500, feedAt: 900 })).toEqual({ at: 500, feedAt: 900 });
  });

  it('takes a bare time or something unreadable without losing what it had', async () => {
    const { mark } = await withSeen();
    expect(await mark(400)).toEqual({ at: 400 });
    expect(await mark(300)).toEqual({ at: 400 });
    expect(await mark('soon')).toEqual({ at: 400 });
    expect(await mark({ at: 'x', feedAt: -1 })).toEqual({ at: 400 });
  });

  it('counts a feed space as seen when an app that sends no post time opens it', async () => {
    const { mark, put, get, ann, ben, db, call, advance } = await withSeen();
    const { id } = (await (await call('/api/vaults', { method: 'POST', body: JSON.stringify({ name: 'News' }) }, ann.cookie)).json()) as { id: string };
    const made = await call(`/api/vaults/${id}/feeds`, { method: 'POST', body: JSON.stringify({ kind: 'push', platform: 'ptt', title: 'PTT' }) }, ann.cookie);
    expect(made.status).toBe(201);
    const value = async () => (await get(ann.cookie)).drafts.find((d) => d.key === id)!.value as { at: number; feedAt?: number };

    advance(1000);
    await put(ann.cookie, [seen({ at: 500 }, id)]);
    const first = await value();
    expect(first.at).toBe(500);
    expect(first.feedAt).toBeGreaterThan(1_000_000);

    // The same or an older visit sent again, days later, says nothing about posts that came since.
    advance(3 * DAY);
    await put(ann.cookie, [seen({ at: 500 }, id)]);
    await put(ann.cookie, [seen({ at: 300 }, id)]);
    expect(await value()).toEqual(first);
    await put(ann.cookie, [seen({ at: 700 }, id)]);
    expect((await value()).feedAt).toBeGreaterThan(first.feedAt!);

    // Nor does it tell someone outside the space that it has feeds.
    await put(ben.cookie, [seen({ at: 500 }, id)]);
    expect((await get(ben.cookie)).drafts.map((d) => d.value)).toEqual([{ at: 500 }]);

    // A space without feeds has no such time to keep.
    expect(await mark({ at: 500 })).toEqual({ at: 500 });
    expect(await db.prepare('SELECT COUNT(*) AS n FROM space_feeds').first()).toEqual({ n: 1 });
  });

  it('tells the account’s open devices about a mark, not about other drafts', async () => {
    const { mark, put, ann, readMark } = await withSeen();
    const before = await readMark();
    await put(ann.cookie, [{ kind: 'comment', key: 'c', value: 'hi' }]);
    expect(await readMark()).toBe(before);
    await mark({ at: 500 });
    expect(await readMark()).toBe(before + 1);
  });
});
