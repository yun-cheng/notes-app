import { describe, expect, it } from 'vitest';
import { openCommentCounts } from './comments';
import { AUTO_DIGEST_DAILY_CAP, runScheduledFeedAi } from './feedDigest';
import { wakeUsers } from './live';
import { pullRecords } from './sync';
import { notePayload, people, rec, setup } from './testHarness';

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

describe('D1 row-read hardening invariants', () => {
  it('keeps comments.vault_id synced across card moves so openCommentCounts stays accurate via comments_vault_open', async () => {
    const { ann, ben, send, push, json, db } = await people();
    const spaceA = await json<{ id: string }>(send(ann.cookie, 'POST', '/api/vaults', { name: 'Space A' }));
    const spaceB = await json<{ id: string }>(send(ann.cookie, 'POST', '/api/vaults', { name: 'Space B' }));
    await send(ann.cookie, 'POST', `/api/vaults/${spaceB.id}/members`, { email: ben.user.email, role: 'editor' });

    await push(ann.cookie, [rec(spaceA.id, 'card-move-1')]);
    await send(ann.cookie, 'POST', '/api/cards/card-move-1/comments', { body: 'Open comment' });

    // Before move: ann sees 1 open comment, ben sees 0.
    expect(await openCommentCounts(db, ann.user.id)).toEqual([{ card_id: 'card-move-1', open: 1 }]);
    expect(await openCommentCounts(db, ben.user.id)).toEqual([]);

    // Move card from Space A to Space B (where ben is a member).
    await push(ann.cookie, [rec(spaceB.id, 'card-move-1', { seq: 1, updated_at: 2000 })]);

    const commentRow = await db
      .prepare(`SELECT vault_id FROM comments WHERE card_id = ?`)
      .bind('card-move-1')
      .first<{ vault_id: string }>();
    expect(commentRow?.vault_id).toBe(spaceB.id);

    // After move: both ann and ben see the open comment via comments_vault_open without scanning all comments.
    expect(await openCommentCounts(db, ann.user.id)).toEqual([{ card_id: 'card-move-1', open: 1 }]);
    expect(await openCommentCounts(db, ben.user.id)).toEqual([{ card_id: 'card-move-1', open: 1 }]);
  });

  it('fast-paths idle SSE reconnects when mark === markSince without running latestWatermark, isolates cross-tenant comments, and preserves self-save sync skipping', async () => {
    const { ann, ben, send, push, call, db, advance } = await people();
    const firstBody = await readStreamText(await call('/api/sync/events?since=0&timeout=40', {}, ann.cookie));
    const helloData = JSON.parse(firstBody.split('data: ')[1].split('\n')[0]) as { seq: number; comments: number; mark: number };

    // On idle reconnect with matching markSince, latestWatermark (UNION ALL) must be skipped completely.
    const realPrepare = db.prepare;
    let watermarkRan = false;
    db.prepare = (sql: string) => {
      if (sql.includes('UNION ALL')) watermarkRan = true;
      return realPrepare(sql);
    };
    try {
      advance(5_000);
      const secondBody = await readStreamText(
        await call(`/api/sync/events?since=${helloData.seq}&commentsSince=${helloData.comments}&markSince=${helloData.mark}&timeout=40`, {}, ann.cookie),
      );
      expect(watermarkRan).toBe(false);
      expect(secondBody).toContain('event: hello');
      expect(secondBody).not.toContain('event: sync');
      const hello2 = JSON.parse(secondBody.split('data: ')[1].split('\n')[0]) as { comments: number; mark: number };
      expect(hello2.comments).toBeGreaterThan(helloData.comments);
      expect(hello2.mark).toBe(helloData.mark);
    } finally {
      db.prepare = realPrepare;
    }

    // Cross-tenant comment from ben does NOT trigger sync for ann, yet advances ann's hello comments cursor past ben's comment.
    await push(ben.cookie, [rec(ben.vault, 'ben-private')]);
    advance(5_000);
    await send(ben.cookie, 'POST', '/api/cards/ben-private/comments', { body: 'Ben secret comment' });
    advance(3_000);
    const thirdBody = await readStreamText(
      await call(`/api/sync/events?since=${helloData.seq}&commentsSince=${helloData.comments}&timeout=40`, {}, ann.cookie),
    );
    expect(thirdBody).toContain('event: hello');
    expect(thirdBody).not.toContain('event: sync');
    const hello3 = JSON.parse(thirdBody.split('data: ')[1].split('\n')[0]) as { comments: number };
    expect(hello3.comments).toBeGreaterThan(helloData.comments);

    // Self-save push without any comment must NOT advance `comments` in the `sync` event (preserving self-save short-circuit).
    advance(2_000);
    await push(ann.cookie, [rec(ann.vault, 'ann-self-save')]);
    const syncBody = await readStreamText(
      await call(`/api/sync/events?since=0&commentsSince=${hello3.comments}&markSince=${helloData.mark}&timeout=40`, {}, ann.cookie),
    );
    expect(syncBody).toContain('event: sync');
    const syncLine = syncBody.split('\n').find((l, i, arr) => i > 0 && arr[i - 1] === 'event: sync' && l.startsWith('data: '))!;
    const syncPayload = JSON.parse(syncLine.slice(6)) as { seq: number; comments: number; changed?: boolean };
    expect(syncPayload.seq).toBeGreaterThan(0);
    expect(syncPayload.comments).toBe(hello3.comments);
    expect(syncPayload.changed).toBeUndefined();

    // Mid-stream self-save wakeup without a comment must also keep `comments === commentsSince` (not `hello`'s `now()`).
    const baseCursor = hello3.comments;
    advance(2_000);
    const liveRes = await call(`/api/sync/events?since=${syncPayload.seq}&commentsSince=${baseCursor}&timeout=4000`, {}, ann.cookie);
    const reading = readStreamText(liveRes);
    await new Promise((r) => setTimeout(r, 30));
    advance(2_000);
    await push(ann.cookie, [rec(ann.vault, 'ann-mid-stream-save')]);
    const midStreamBody = await reading;
    const midSyncLine = midStreamBody.split('\n').find((l, i, arr) => i > 0 && arr[i - 1] === 'event: sync' && l.startsWith('data: '))!;
    const midSyncPayload = JSON.parse(midSyncLine.slice(6)) as { seq: number; comments: number; changed?: boolean };
    expect(midSyncPayload.seq).toBeGreaterThan(syncPayload.seq);
    expect(midSyncPayload.comments).toBe(baseCursor);
    expect(midSyncPayload.changed).toBeUndefined();

    // Coalesced push + non-seq wakeup (e.g. incoming call in the same window) bumps mark by >= 2 -> MUST emit changed: true.
    const markRow = await db.prepare(`SELECT live_mark FROM users WHERE id = ?`).bind(ann.user.id).first<{ live_mark: number }>();
    const markBefore = markRow!.live_mark;
    advance(2_000);
    await push(ann.cookie, [rec(ann.vault, 'ann-coalesced-push')]);
    await wakeUsers(db, [ann.user.id]);
    const coalescedBody = await readStreamText(
      await call(`/api/sync/events?since=${midSyncPayload.seq}&commentsSince=${baseCursor}&markSince=${markBefore}&timeout=40`, {}, ann.cookie),
    );
    const coalescedLine = coalescedBody.split('\n').find((l, i, arr) => i > 0 && arr[i - 1] === 'event: sync' && l.startsWith('data: '))!;
    const coalescedPayload = JSON.parse(coalescedLine.slice(6)) as { seq: number; changed?: boolean };
    expect(coalescedPayload.seq).toBeGreaterThan(midSyncPayload.seq);
    expect(coalescedPayload.changed).toBe(true);
  });

  it('short-circuits GET /api/calls/active when no ringing or active calls exist', async () => {
    const { ann, call, db } = await people();
    const realPrepare = db.prepare;
    let ranListOrPrune = false;
    db.prepare = (sql: string) => {
      if (sql.includes('DELETE FROM call_signals') || sql.includes('LEFT JOIN users u ON u.id = c.created_by')) {
        ranListOrPrune = true;
      }
      return realPrepare(sql);
    };
    try {
      const res = await call('/api/calls/active', {}, ann.cookie);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ calls: [] });
      expect(ranListOrPrune).toBe(false);
    } finally {
      db.prepare = realPrepare;
    }
  });

  it('supports GET /api/feeds/digest?profileOnly=1 without querying cards or feed_feedback', async () => {
    const { ann, call, db } = await people();
    const realPrepare = db.prepare;
    let touchedCardsOrFeedback = false;
    db.prepare = (sql: string) => {
      if (sql.includes('FROM cards') || sql.includes('FROM feed_feedback')) {
        touchedCardsOrFeedback = true;
      }
      return realPrepare(sql);
    };
    try {
      const res = await call('/api/feeds/digest?limit=1&profileOnly=1', {}, ann.cookie);
      expect(res.status).toBe(200);
      const body = (await res.json()) as { enrichments: unknown[]; configuredSources: unknown[]; profile: { lang: string } };
      expect(body.enrichments).toEqual([]);
      expect(Array.isArray(body.configuredSources)).toBe(true);
      expect(typeof body.profile.lang).toBe('string');
      expect(touchedCardsOrFeedback).toBe(false);
    } finally {
      db.prepare = realPrepare;
    }
  });

  it('watermarks runScheduledFeedAi with last_auto_digest_seq so caught-up ticks skip card scans and reset when new cards or settings arrive', async () => {
    const nowMs = 1_000_000;
    const { ann, send, push, db } = await people();
    await send(ann.cookie, 'PUT', '/api/feeds/taste', { autoDigest: true, lang: 'en' });
    const pushed = await push(ann.cookie, [
      rec(ann.vault, 'feed-wm-1', {
        updated_at: nowMs,
        payload: JSON.stringify({
          type: 'note',
          title: 'Hello world news',
          content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Full body content for summary.' }] }] },
          createdAt: nowMs,
          feed: { platform: 'rss', source: 'TechBlog', url: 'https://example.com/p1', externalId: 'rss:p1' },
        }),
      }),
    ]);
    expect(pushed[0]?.status).toBe('ok');

    const fakeAi = {
      run: async (_model: string, input: { messages?: { content: string }[] }) => {
        const parsedInput = JSON.parse(input.messages?.[1]?.content ?? '{"posts":[]}') as { posts?: { id: number }[] };
        const items = (parsedInput.posts ?? []).map((p) => ({
          id: p.id,
          labels: ['tech'],
          summary: 'Quick news summary.',
          clusterKey: '',
          clusterTitle: '',
          kind: 'news',
          quality: 4,
          entities: [],
        }));
        return { choices: [{ message: { content: JSON.stringify({ items }) } }] };
      },
    };

    const tick1 = await runScheduledFeedAi({ DB: db, AI: fakeAi as never }, nowMs + 60_000);
    expect(tick1.autoDigestedCards).toBe(1);

    // Watermark must be advanced; second tick must skip querying feed cards / feed_card_ai entirely.
    const realPrepare = db.prepare;
    let scannedFeedCards = false;
    db.prepare = (sql: string) => {
      if (sql.includes("json_type(c.payload, '$.feed')") || sql.includes('FROM feed_card_ai')) {
        scannedFeedCards = true;
      }
      return realPrepare(sql);
    };
    try {
      const tick2 = await runScheduledFeedAi({ DB: db, AI: fakeAi as never }, nowMs + 120_000);
      expect(tick2.autoDigestedCards).toBe(0);
      expect(scannedFeedCards).toBe(false);
    } finally {
      db.prepare = realPrepare;
    }

    // Changing vault summaryLang resets last_auto_digest_seq so cron re-evaluates on the next tick.
    await send(ann.cookie, 'PATCH', `/api/vaults/${ann.vault}`, {
      chat: { feed: { enabled: true, summaryLang: 'zh-Hant' } },
    });
    const wm = await db
      .prepare(`SELECT last_auto_digest_seq FROM feed_taste_profiles WHERE user_id = ?`)
      .bind(ann.user.id)
      .first<{ last_auto_digest_seq: number }>();
    expect(wm?.last_auto_digest_seq).toBe(0);
  });

  it('auto-digests only the last two days of posts, and finishes the next day what the budget left over', async () => {
    const HOUR = 3_600_000;
    const now = Date.UTC(2026, 11, 20, 12);
    const { signIn, call, push, db } = setup({ startAt: now });
    const ann = await signIn('ann');
    await call('/api/feeds/taste', { method: 'PUT', body: JSON.stringify({ autoDigest: true, lang: 'en' }) }, ann.cookie);
    const post = (id: string, createdAt: number) =>
      rec(ann.vault, id, {
        updated_at: createdAt,
        payload: JSON.stringify({
          type: 'note',
          title: `Story ${id}`,
          content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: `Body of ${id}.` }] }] },
          createdAt,
          feed: { platform: 'rss', source: 'TechBlog', url: `https://example.com/${id}`, externalId: `rss:${id}` },
        }),
      });
    const ai = {
      run: async (_model: string, input: { messages?: { content: string }[] }) => {
        const { posts = [] } = JSON.parse(input.messages?.[1]?.content ?? '{}') as { posts?: { id: number }[] };
        const items = posts.map((p) => ({ id: p.id, labels: ['tech'], summary: 'Summary.', clusterKey: '', clusterTitle: '', kind: 'news', quality: 3, entities: [] }));
        return { choices: [{ message: { content: JSON.stringify({ items }) } }] };
      },
    };
    const summarized = async () =>
      (await db.prepare(`SELECT card_id FROM feed_card_ai ORDER BY card_id`).all<{ card_id: string }>()).results.map((r) => r.card_id);

    // One call left today and 12 posts in the window: the newest 10 are summarized, two are left over.
    const recent = Array.from({ length: 12 }, (_, i) => post(`recent-${String(i).padStart(2, '0')}`, now - (i + 1) * HOUR));
    const pushed = await push(ann.cookie, [...recent, post('three-days-old', now - 72 * HOUR)]);
    expect(pushed.every((r) => r.status === 'ok')).toBe(true);
    await db
      .prepare(`INSERT INTO feed_ai_counts (user_id, day, used) VALUES (?, '2026-12-20', ?)`)
      .bind(ann.user.id, AUTO_DIGEST_DAILY_CAP - 1)
      .run();
    expect((await runScheduledFeedAi({ DB: db, AI: ai as never }, now)).autoDigestedCards).toBe(10);
    expect(await summarized()).not.toContain('recent-11');

    // The next day's budget reaches those two; the three-day-old post stays out of the window.
    expect((await runScheduledFeedAi({ DB: db, AI: ai as never }, now + 24 * HOUR)).autoDigestedCards).toBe(2);
    expect(await summarized()).toEqual(recent.map((r) => r.id).sort());
  });

  it('looks up reported and summarized posts by ID, and only where they may be read', async () => {
    const now = Date.UTC(2026, 11, 20, 12);
    const summary = { labels: ['tech'], summary: 'Summary.', clusterKey: '', clusterTitle: '', kind: 'news', quality: 3, entities: [] };
    const ai = {
      run: async (_model: string, input: { messages: { content: string }[] }) => {
        const { posts } = JSON.parse(input.messages[1].content) as { posts: { id: number }[] };
        return { choices: [{ message: { content: JSON.stringify({ items: posts.map((p) => ({ id: p.id, ...summary })) }) } }] };
      },
    };
    const { signIn, call, push, db } = setup({ startAt: now, ai: ai as never });
    const ann = await signIn('ann');
    const ben = await signIn('ben');
    const space = async (cookie: string, name: string) =>
      ((await (await call('/api/vaults', { method: 'POST', body: JSON.stringify({ name }) }, cookie)).json()) as { id: string }).id;
    const post = async (cookie: string, vault: string, id: string) => {
      const payload = notePayload(id, { createdAt: now, feed: { platform: 'rss', source: 'Blog', url: `https://example.com/${id}`, externalId: id } });
      expect((await push(cookie, [rec(vault, id, { payload })]))[0].status).toBe('ok');
    };

    // One post in each kind of space, closed after the post is in it as its owner or an admin would.
    const closed: Record<string, string> = {
      encrypted: `UPDATE vaults SET encryption = '{}' WHERE id = ?`,
      'no-cloud-ai': `UPDATE vaults SET cloud_translate = 0 WHERE id = ?`,
      locked: `UPDATE vaults SET lock = 'pin' WHERE id = ?`,
      hidden: `UPDATE vaults SET hidden = 1 WHERE id = ?`,
      'own-pin': `UPDATE vault_members SET pin_hash = 'x' WHERE vault_id = ?`,
      'hidden-by-me': `UPDATE vault_members SET hidden = 1 WHERE vault_id = ?`,
      trashed: `UPDATE cards SET deleted = 1 WHERE vault_id = ?`,
    };
    await post(ann.cookie, ann.vault, 'open');
    for (const [id, close] of Object.entries(closed)) {
      const vault = await space(ann.cookie, id);
      await post(ann.cookie, vault, id);
      await db.prepare(close).bind(vault).run();
    }
    // Ann is a member of this one but withheld until she sets the PIN its owner asks for.
    const withheld = await space(ben.cookie, 'withheld');
    await post(ben.cookie, withheld, 'withheld');
    await db.prepare(`INSERT INTO vault_members (vault_id, user_id, role) VALUES (?, ?, 'editor')`).bind(withheld, ann.user.id).run();
    await db.prepare(`UPDATE vaults SET members_need_pin = 1 WHERE id = ?`).bind(withheld).run();

    const ids = ['open', ...Object.keys(closed), 'withheld'];
    const lookups: string[] = [];
    const realPrepare = db.prepare;
    db.prepare = (sql: string) => {
      if (/^SELECT c\.id, c\.vault_id, c\.payload/.test(sql)) lookups.push(sql);
      return realPrepare(sql);
    };
    const events = ids.map((cardId) => ({ cardId, signal: 'open' }));
    const reported = await call('/api/feeds/feedback/batch', { method: 'POST', body: JSON.stringify({ events }) }, ann.cookie);
    expect(((await reported.json()) as { processed: number }).processed).toBe(1);
    const learned = await db.prepare(`SELECT card_id FROM feed_feedback`).all<{ card_id: string }>();
    expect(learned.results.map((r) => r.card_id)).toEqual(['open']);
    for (const vaultId of [undefined, ann.vault]) {
      await call('/api/feeds/digest/enrich', { method: 'POST', body: JSON.stringify({ cardIds: ids, vaultId }) }, ann.cookie);
    }
    db.prepare = realPrepare;
    const summarized = await db.prepare(`SELECT card_id FROM feed_card_ai`).all<{ card_id: string }>();
    expect(summarized.results.map((r) => r.card_id)).toEqual(['open']);

    // With no `sqlite_stat1`, as on D1, each must find the cards by the IDs given, not by walking a space.
    expect(lookups).toHaveLength(3);
    for (const sql of lookups) {
      const plan = db.raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[];
      expect(plan.map((p) => p.detail).join('\n'), sql).toMatch(/SEARCH c USING INDEX sqlite_autoindex_cards_1/);
    }
  });

  it('merges multi-vault cards and shared cards accurately in seq order via covering-index pullRecords', async () => {
    const { ann, ben, send, push, json, db } = await people();
    const v2 = await json<{ id: string }>(send(ann.cookie, 'POST', '/api/vaults', { name: 'Second' }));
    await push(ann.cookie, [rec(ann.vault, 'a1'), rec(v2.id, 'b1')]);
    await push(ben.cookie, [rec(ben.vault, 'shared-from-ben')]);
    await send(ben.cookie, 'POST', '/api/cards/shared-from-ben/shares', { email: ann.user.email, role: 'view' });
    await push(ann.cookie, [rec(ann.vault, 'a2')]);

    const res = await pullRecords(db, ann.user.id, 0);
    expect(res.records.map((r) => r.id)).toEqual(['a1', 'b1', 'shared-from-ben', 'a2']);
    expect(res.more).toBe(false);
    expect(res.next).toBe(res.records[res.records.length - 1].seq);

    // Incremental pull from `res.next` returns empty cleanly.
    const empty = await pullRecords(db, ann.user.id, res.next);
    expect(empty.records).toEqual([]);
    expect(empty.next).toBe(res.next);
    expect(empty.more).toBe(false);
  });
});
