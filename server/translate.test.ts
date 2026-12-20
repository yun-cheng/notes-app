import { describe, expect, it } from 'vitest';
import type { Vault } from '../src/domain/types';
import type { ServerTranslation } from '../src/sync/protocol';
import { removeExpired } from './cleanup';
import { TELEMETRY_RETENTION_DAYS } from './telemetry';
import { DAY, notePayload, rec, setup } from './testHarness';
import { DAILY_TRANSLATIONS, TRANSLATE_MODEL, translateIncomingSnippet, type AiBinding } from './translate';

const pin = { salt: 'c2FsdA==', hash: 'aGFzaA==', iterations: 300_000 };
const encryption = { version: 1, kdf: { name: 'argon2id', salt: 'c2FsdA==', memory: 19456, iterations: 2, parallelism: 1 }, wrapped: 'd3JhcHBlZA==', recovery: 'cmVjb3Zlcnk=' };

/** A stand-in for Workers AI: says the words are in `from`, and "translates" each piece by naming the language asked for. */
function fakeAi(from: string, answer?: (pieces: string[], to: string) => unknown) {
  const calls: { model: string; to: string; pieces: string[] }[] = [];
  const ai: AiBinding = {
    run: async (model, input) => {
      const { messages, response_format } = input as { messages: { content: string }[]; response_format: { json_schema: { schema: object } } };
      const pieces = JSON.parse(messages[1].content) as string[];
      const to = /\(([^)]+)\)/.exec(messages[0].content)![1];
      calls.push({ model, to, pieces });
      expect(response_format.json_schema.schema).toBeTruthy();
      const content = answer ? answer(pieces, to) : { from, pieces: pieces.map((p) => `${to}: ${p}`) };
      return { choices: [{ message: { content: JSON.stringify(content) } }] };
    },
  };
  return { ai, calls };
}

async function withNote(ai?: AiBinding) {
  const t = setup({ ai });
  const ann = await t.signIn('ann');
  const ben = await t.signIn('ben');
  await t.push(ann.cookie, [rec(ann.vault, 'n1', { payload: notePayload('駅はどこ') })]);
  const translate = (cookie: string, body: object) => t.call('/api/translate', { method: 'POST', body: JSON.stringify(body) }, cookie);
  return { ...t, ann, ben, translate };
}

describe('translating on the server', () => {
  it('translates an entry’s pieces into the language asked for, keeping blank ones blank', async () => {
    const { ai, calls } = fakeAi('ja');
    const { ann, translate } = await withNote(ai);
    const res = await translate(ann.cookie, { cardId: 'n1', pieces: ['駅はどこ', '', 'ありがとう'], to: 'en' });
    expect(await res.json()).toMatchObject<ServerTranslation>({ kind: 'done', from: 'ja', to: 'en', pieces: ['en: 駅はどこ', '', 'en: ありがとう'] });
    expect(calls).toEqual([{ model: TRANSLATE_MODEL, to: 'en', pieces: ['駅はどこ', '', 'ありがとう'] }]);
  });

  it('turns words already in that language into the other one asked for, or says they’re the same', async () => {
    const { ai, calls } = fakeAi('zh-Hant');
    const { ann, translate } = await withNote(ai);
    expect(await (await translate(ann.cookie, { cardId: 'n1', pieces: ['你好'], to: 'zh-Hant', otherwise: 'en' })).json()).toMatchObject({
      kind: 'done',
      from: 'zh-Hant',
      to: 'en',
      pieces: ['en: 你好'],
    });
    expect(calls.map((c) => c.to)).toEqual(['zh-Hant', 'en']);
    expect(await (await translate(ann.cookie, { cardId: 'n1', pieces: ['你好'], to: 'zh' })).json()).toMatchObject({ kind: 'same', from: 'zh-Hant' });
  });

  it('only for entries this account can read, and never from an encrypted vault', async () => {
    const { ai, calls } = fakeAi('ja');
    const { ann, ben, translate, call, push } = await withNote(ai);
    expect((await translate(ben.cookie, { cardId: 'n1', pieces: ['x'], to: 'en' })).status).toBe(404);
    const res = await call('/api/vaults', { method: 'POST', body: JSON.stringify({ name: 'Diary', pin, encryption }) }, ann.cookie);
    const diary = (await res.json()) as Vault;
    await push(ann.cookie, [rec(diary.id, 'sealed', { payload: 'e1:abc' })]);
    expect((await translate(ann.cookie, { cardId: 'sealed', pieces: ['secret'], to: 'en' })).status).toBe(403);
    expect(calls).toEqual([]);
  });

  it('turns down odd requests, and an answer that doesn’t come back whole', async () => {
    const { ai } = fakeAi('ja', (pieces) => ({ from: 'ja', pieces: pieces.slice(1) }));
    const { ann, translate } = await withNote(ai);
    for (const body of [{}, { cardId: 'n1', pieces: [], to: 'en' }, { cardId: 'n1', pieces: ['a'], to: 'english!' }, { cardId: 'n1', pieces: [1], to: 'en' }]) {
      expect((await translate(ann.cookie, body)).status, JSON.stringify(body)).toBe(400);
    }
    expect((await translate(ann.cookie, { cardId: 'n1', pieces: ['x'.repeat(9000)], to: 'en' })).status).toBe(413);
    expect((await translate(ann.cookie, { cardId: 'n1', pieces: ['a', 'b'], to: 'en' })).status).toBe(502);
  });

  it('says so where Workers AI isn’t bound', async () => {
    const { ann, translate } = await withNote();
    expect((await translate(ann.cookie, { cardId: 'n1', pieces: ['a'], to: 'en' })).status).toBe(501);
  });

  it('gives each account so many a day, and more the next', async () => {
    const { ai, calls } = fakeAi('ja');
    const { ann, ben, translate, advance, db, push } = await withNote(ai);
    await push(ben.cookie, [rec(ben.vault, 'b1', { payload: notePayload('駅') })]);
    const once = (cookie: string, cardId = 'n1', label = '駅') => translate(cookie, { cardId, pieces: [label], to: 'en' });
    for (let i = 0; i < DAILY_TRANSLATIONS; i++) expect((await once(ann.cookie, 'n1', `駅 ${i}`)).status).toBe(200);
    expect((await once(ann.cookie, 'n1', '駅 over')).status).toBe(429);
    expect(calls).toHaveLength(DAILY_TRANSLATIONS);
    // Each account's count is its own.
    expect((await once(ben.cookie, 'b1', '駅')).status).toBe(200);
    advance(DAY);
    expect((await once(ann.cookie, 'n1', '駅 next day')).status).toBe(200);
    // Retained for 90 days so /admin usage charts keep history, then pruned cleanly.
    await removeExpired(db, 1_000_000 + 3 * DAY);
    expect(await db.prepare('SELECT COUNT(*) AS n FROM translation_counts').first<{ n: number }>()).toEqual({ n: 3 });
    await removeExpired(db, 1_000_000 + (TELEMETRY_RETENTION_DAYS + 2) * DAY);
    expect(await db.prepare('SELECT COUNT(*) AS n FROM translation_counts').first<{ n: number }>()).toEqual({ n: 0 });
  });

  it('persists durable translations in D1, reuses them across devices/members with 0 AI calls or quota, and wipes them on encryption', async () => {
    const { ai, calls } = fakeAi('ja');
    const { ann, ben, translate, call, push, db } = await withNote(ai);

    // 1. First translation calls AI once and persists in card_translations.
    const r1 = await translate(ann.cookie, { cardId: 'n1', pieces: ['駅はどこ'], to: 'en' });
    expect(r1.status).toBe(200);
    expect(await r1.json()).toMatchObject({ kind: 'done', from: 'ja', to: 'en', pieces: ['en: 駅はどこ'] });
    expect(calls).toHaveLength(1);

    // 2. Repeating for the exact same text hits D1 directly: 0 new AI calls, 0 extra quota charged!
    const r2 = await translate(ann.cookie, { cardId: 'n1', pieces: ['駅はどこ'], to: 'en' });
    expect(r2.status).toBe(200);
    expect(await r2.json()).toEqual({ kind: 'done', from: 'ja', to: 'en', pieces: ['en: 駅はどこ'] });
    expect(calls).toHaveLength(1);
    expect(await db.prepare('SELECT count FROM translation_counts WHERE user_id = ?').bind(ann.user.id).first()).toEqual({ count: 1 });

    // 3. Another device (or shared-space member) syncs saved translations via GET /api/translations.
    await call('/api/cards/n1/shares', { method: 'POST', body: JSON.stringify({ email: ben.user.email, role: 'view' }) }, ann.cookie);
    const listAnn = (await (await call(`/api/translations?vault=${encodeURIComponent(ann.vault)}&to=en`, {}, ann.cookie)).json()) as {
      translations: { cardId: string; to: string; pieces: string[] }[];
      next: number;
      more: boolean;
    };
    expect(listAnn.translations).toHaveLength(1);
    expect(listAnn.translations[0]).toMatchObject({ cardId: 'n1', to: 'en', pieces: ['en: 駅はどこ'] });

    const listBen = (await (await call('/api/translations?since=0', {}, ben.cookie)).json()) as {
      translations: { cardId: string; to: string }[];
      next: number;
    };
    expect(listBen.translations.map((t) => `${t.cardId}:${t.to}`)).toEqual(['n1:en']);
    // Incremental cursor returns empty once caught up.
    const listBenAfter = (await (await call(`/api/translations?since=${listBen.next}`, {}, ben.cookie)).json()) as {
      translations: unknown[];
    };
    expect(listBenAfter.translations).toEqual([]);

    // 4. Moving a card into an encrypted vault wipes its server-stored translations.
    const encVault = (await (await call('/api/vaults', { method: 'POST', body: JSON.stringify({ name: 'Secret', pin, encryption }) }, ann.cookie)).json()) as Vault;
    await push(ann.cookie, [rec(encVault.id, 'n1', { seq: 1, payload: 'e1:ciphertext', updated_at: 2_000_000 })]);
    expect(await db.prepare('SELECT COUNT(*) AS n FROM card_translations WHERE card_id = ?').bind('n1').first()).toEqual({ n: 0 });

    // 5. Turning encryption on for a space wipes its cards' server-stored translations.
    const plainVault = (await (await call('/api/vaults', { method: 'POST', body: JSON.stringify({ name: 'SoonSecret' }) }, ann.cookie)).json()) as Vault;
    await push(ann.cookie, [
      rec(plainVault.id, 'p1', { payload: notePayload('こんにちは') }),
      rec(plainVault.id, 'p2', { payload: notePayload('こんばんは') }),
    ]);
    // Bare 'zh' and 'zh-Hans' share the same canonical D1 row (zero duplicate AI calls).
    expect((await translate(ann.cookie, { cardId: 'p1', pieces: ['こんにちは'], to: 'zh' })).status).toBe(200);
    const beforeBatchCalls = calls.length;
    const zhBatch = await call(
      '/api/translate/batch',
      { method: 'POST', body: JSON.stringify({ to: 'zh-Hans', items: [{ cardId: 'p1', pieces: ['こんにちは'] }] }) },
      ann.cookie,
    );
    expect(zhBatch.status).toBe(200);
    expect(calls).toHaveLength(beforeBatchCalls);

    // Space-scoped GET /api/translations?vault=...&limit=1 returns the newest translation first (bottom of chat).
    await translate(ann.cookie, { cardId: 'p2', pieces: ['こんばんは'], to: 'zh-Hans' });
    const newestOnly = (await (await call(`/api/translations?vault=${encodeURIComponent(plainVault.id)}&to=zh-Hans&limit=1`, {}, ann.cookie)).json()) as {
      translations: { cardId: string }[];
      more: boolean;
    };
    expect(newestOnly.translations.map((t) => t.cardId)).toEqual(['p2']);
    expect(newestOnly.more).toBe(true);

    expect((await call(`/api/vaults/${plainVault.id}`, { method: 'PATCH', body: JSON.stringify({ pin, encryption }) }, ann.cookie)).status).toBe(200);
    expect(await db.prepare('SELECT COUNT(*) AS n FROM card_translations WHERE card_id IN (?, ?)').bind('p1', 'p2').first()).toEqual({ n: 0 });
  });

  it('batch-translates multiple readable entries in one AI call, skips same-language and encrypted ones, and counts 1 unit', async () => {
    const calls: { to: string; items: { id: number; pieces: string[] }[] }[] = [];
    const ai: AiBinding = {
      run: async (_model, input) => {
        const { messages } = input as { messages: { content: string }[] };
        const items = JSON.parse(messages[1].content) as { id: number; pieces: string[] }[];
        const to = /\(([^)]+)\)/.exec(messages[0].content)![1];
        calls.push({ to, items });
        return {
          choices: [
            {
              message: {
                content: JSON.stringify({
                  items: items.map((it) =>
                    it.pieces[0] === 'Already English'
                      ? { id: it.id, from: 'en', same: true, pieces: [] }
                      : { id: it.id, from: 'ja', same: false, pieces: it.pieces.map((p) => (p ? `${to}: ${p}` : '')) },
                  ),
                }),
              },
            },
          ],
        };
      },
    };
    const t = setup({ ai });
    const ann = await t.signIn('ann');
    const ben = await t.signIn('ben');
    await t.push(ann.cookie, [
      rec(ann.vault, 'n1', { payload: notePayload('おはよう') }),
      rec(ann.vault, 'n2', { payload: notePayload('Already English') }),
    ]);
    const encRes = await t.call('/api/vaults', { method: 'POST', body: JSON.stringify({ name: 'Secret', pin, encryption }) }, ann.cookie);
    const encVault = (await encRes.json()) as Vault;
    await t.push(ann.cookie, [rec(encVault.id, 'sealed', { payload: 'e1:abc' })]);

    const res = await t.call(
      '/api/translate/batch',
      {
        method: 'POST',
        body: JSON.stringify({
          to: 'en',
          items: [
            { cardId: 'n1', pieces: ['おはよう', ''] },
            { cardId: 'n2', pieces: ['Already English'] },
            { cardId: 'sealed', pieces: ['secret'] },
          ],
        }),
      },
      ann.cookie,
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      results: [
        { cardId: 'n1', kind: 'done', from: 'ja', to: 'en', pieces: ['en: おはよう', ''] },
        { cardId: 'n2', kind: 'same', from: 'en' },
        { cardId: 'sealed', kind: 'skipped' },
      ],
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].items).toHaveLength(2);
    // Counts only 1 daily unit for the whole batch.
    expect(await t.db.prepare('SELECT count FROM translation_counts WHERE user_id = ?').bind(ann.user.id).first()).toEqual({ count: 1 });
    // Another user cannot batch-translate Ann's private cards.
    const denied = await t.call(
      '/api/translate/batch',
      { method: 'POST', body: JSON.stringify({ to: 'en', items: [{ cardId: 'n1', pieces: ['おはよう'] }] }) },
      ben.cookie,
    );
    expect(denied.status).toBe(404);
    // Once Ann shares n1 with Ben, Ben can batch-translate it — and since n1 is already saved in D1 from Ann's batch,
    // it returns straight from D1 with 0 new AI calls and 0 quota charged for Ben!
    await t.call('/api/cards/n1/shares', { method: 'POST', body: JSON.stringify({ email: ben.user.email, role: 'view' }) }, ann.cookie);
    const sharedRes = await t.call(
      '/api/translate/batch',
      { method: 'POST', body: JSON.stringify({ to: 'en', items: [{ cardId: 'n1', pieces: ['おはよう', ''] }] }) },
      ben.cookie,
    );
    expect(sharedRes.status).toBe(200);
    expect(await sharedRes.json()).toEqual({
      results: [{ cardId: 'n1', kind: 'done', from: 'ja', to: 'en', pieces: ['en: おはよう', ''] }],
    });
    expect(calls).toHaveLength(1);
    expect(await t.db.prepare('SELECT count FROM translation_counts WHERE user_id = ?').bind(ben.user.id).first()).toBeNull();
    // Same-language entries (n2: Already English) are also persisted in D1 so page refreshes make 0 AI calls.
    const repeatSame = await t.call(
      '/api/translate/batch',
      { method: 'POST', body: JSON.stringify({ to: 'en', items: [{ cardId: 'n2', pieces: ['Already English'] }] }) },
      ann.cookie,
    );
    expect(repeatSame.status).toBe(200);
    expect(await repeatSame.json()).toEqual({ results: [{ cardId: 'n2', kind: 'same', from: 'en' }] });
    expect(calls).toHaveLength(1);
    // Batch with only encrypted cards returns 403 and never invokes AI.
    const onlyEnc = await t.call(
      '/api/translate/batch',
      { method: 'POST', body: JSON.stringify({ to: 'en', items: [{ cardId: 'sealed', pieces: ['secret'] }] }) },
      ann.cookie,
    );
    expect(onlyEnc.status).toBe(403);
    expect(calls).toHaveLength(1);

    // Freshly scrolled local Telegram cards (not yet pushed to D1 cards table) still translate when vaultId is readable and non-encrypted,
    // and blank leading title pieces ("") are stripped/restored cleanly so model piece counts never mismatch.
    const unsyncedRes = await t.call(
      '/api/translate/batch',
      {
        method: 'POST',
        body: JSON.stringify({
          vaultId: ann.vault,
          to: 'en',
          items: [{ cardId: 'tg-unsynced-1', pieces: ['', 'こんばんは'] }],
        }),
      },
      ann.cookie,
    );
    expect(unsyncedRes.status).toBe(200);
    expect(await unsyncedRes.json()).toMatchObject({
      results: [{ cardId: 'tg-unsynced-1', kind: 'done', from: 'ja', to: 'en', pieces: ['', 'en: こんばんは'] }],
    });
    // Encrypted vaultId never allows translating unsynced local cards on the server.
    const encUnsynced = await t.call(
      '/api/translate/batch',
      {
        method: 'POST',
        body: JSON.stringify({
          vaultId: encVault.id,
          to: 'en',
          items: [{ cardId: 'enc-unsynced-1', pieces: ['', 'secret'] }],
        }),
      },
      ann.cookie,
    );
    expect(encUnsynced.status).toBe(403);
  });

  it('translates unsaved composer text via POST /api/translate/text without persisting in D1', async () => {
    const { ai, calls } = fakeAi('en');
    const { ann, call, db } = await withNote(ai);

    const res = await call('/api/translate/text', { method: 'POST', body: JSON.stringify({ pieces: ['See you at 5'], to: 'ja' }) }, ann.cookie);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ kind: 'done', from: 'en', to: 'ja', pieces: ['ja: See you at 5'] });
    expect(calls).toHaveLength(1);
    expect(await db.prepare('SELECT COUNT(*) AS n FROM card_translations').first()).toEqual({ n: 0 });

    // Already in target language returns kind: 'same'.
    const sameRes = await call('/api/translate/text', { method: 'POST', body: JSON.stringify({ pieces: ['Hello'], to: 'en' }) }, ann.cookie);
    expect(sameRes.status).toBe(200);
    expect(await sameRes.json()).toMatchObject({ kind: 'same', from: 'en' });

    // Rejects invalid language or empty pieces.
    expect((await call('/api/translate/text', { method: 'POST', body: JSON.stringify({ pieces: [], to: 'ja' }) }, ann.cookie)).status).toBe(400);
    expect((await call('/api/translate/text', { method: 'POST', body: JSON.stringify({ pieces: ['hi'], to: 'bad!' }) }, ann.cookie)).status).toBe(400);
  });

  it('respects skipLangs in batch translation while still allowing manual single-entry override', async () => {
    const ai: AiBinding = {
      run: async (_model, input) => {
        const { messages } = input as { messages: { content: string }[] };
        const parsed = JSON.parse(messages[1].content);
        const to = /\(([^)]+)\)/.exec(messages[0].content)![1];
        if (Array.isArray(parsed) && typeof parsed[0] === 'object') {
          const items = (parsed as { id: number; pieces: string[] }[]).map((it) => {
            const isZh = /[\u4e00-\u9fff]/.test(it.pieces.join(''));
            return {
              id: it.id,
              from: isZh ? 'zh-Hans' : 'ja',
              same: false,
              pieces: it.pieces.map((p) => (p.trim() ? `${to}: ${p}` : '')),
            };
          });
          return { choices: [{ message: { content: JSON.stringify({ items }) } }] };
        }
        const pieces = parsed as string[];
        return { choices: [{ message: { content: JSON.stringify({ from: 'zh-Hans', pieces: pieces.map((p) => `${to}: ${p}`) }) } }] };
      },
    };
    const t = setup({ ai });
    const ann = await t.signIn('ann');
    await t.push(ann.cookie, [
      rec(ann.vault, 'zh-1', { payload: notePayload('你好世界') }),
      rec(ann.vault, 'ja-1', { payload: notePayload('こんにちは') }),
    ]);

    // Batch with skipLangs: ['zh-Hans'] skips Chinese and translates Japanese.
    const batchRes = await t.call(
      '/api/translate/batch',
      {
        method: 'POST',
        body: JSON.stringify({
          to: 'en',
          skipLangs: ['zh-Hans'],
          items: [
            { cardId: 'zh-1', pieces: ['你好世界'] },
            { cardId: 'ja-1', pieces: ['こんにちは'] },
          ],
        }),
      },
      ann.cookie,
    );
    expect(batchRes.status).toBe(200);
    expect(await batchRes.json()).toMatchObject({
      results: [
        { cardId: 'zh-1', kind: 'same', from: 'zh-Hans' },
        { cardId: 'ja-1', kind: 'done', from: 'ja', to: 'en', pieces: ['en: こんにちは'] },
      ],
    });

    // Manual single-entry POST /api/translate still translates the skipped Chinese entry (and persists it to D1).
    const manualRes = await t.call(
      '/api/translate',
      { method: 'POST', body: JSON.stringify({ cardId: 'zh-1', pieces: ['你好世界'], to: 'en' }) },
      ann.cookie,
    );
    expect(manualRes.status).toBe(200);
    expect(await manualRes.json()).toMatchObject({ kind: 'done', from: 'zh-Hans', to: 'en', pieces: ['en: 你好世界'] });

    // Subsequent batch with skipLangs: ['zh-Hans'] still returns kind: 'same' even though zh-1 is now cached in D1.
    const batchCachedSkip = await t.call(
      '/api/translate/batch',
      {
        method: 'POST',
        body: JSON.stringify({ to: 'en', skipLangs: ['zh-Hans'], items: [{ cardId: 'zh-1', pieces: ['你好世界'] }] }),
      },
      ann.cookie,
    );
    expect(batchCachedSkip.status).toBe(200);
    expect(await batchCachedSkip.json()).toEqual({
      results: [{ cardId: 'zh-1', kind: 'same', from: 'zh-Hans' }],
    });
  });

  it('directly translates incoming messages on sync/push and delivers translated Web Push notifications', async () => {
    const pushed: { endpoint: string; title: string; body: string }[] = [];
    let aiCalls = 0;
    const ai: AiBinding = {
      run: async (_model, input) => {
        aiCalls++;
        const { messages } = input as { messages: { content: string }[] };
        const parsed = JSON.parse(messages[1].content) as { id: number; pieces: string[] }[];
        const to = /\(([^)]+)\)/.exec(messages[0].content)![1];
        const items = parsed.map((it) => ({
          id: it.id,
          from: 'ja',
          same: false,
          pieces: it.pieces.map((p) => (p.trim() ? `[${to}] ${p}` : '')),
        }));
        return { choices: [{ message: { content: JSON.stringify({ items }) } }] };
      },
    };
    const t = setup({
      ai,
      sendPush: async (target, payload) => {
        if (!(payload instanceof Uint8Array)) {
          const msg = payload as { title: string; body: string };
          pushed.push({ endpoint: target.endpoint, title: msg.title, body: msg.body });
        }
        return 'sent';
      },
    });

    const sender = await t.signIn('sender');
    const alice = await t.signIn('alice'); // wants space translated to English
    const carol = await t.signIn('carol'); // does NOT have space translation on
    const dave = await t.signIn('dave'); // has space translation to English, but skips Japanese

    // Create a shared space and add Alice, Carol, Dave as members.
    const sharedVault = (await (await t.call('/api/vaults', { method: 'POST', body: JSON.stringify({ name: 'Team Tokyo' }) }, sender.cookie)).json()) as Vault;
    for (const member of [alice, carol, dave]) {
      expect(
        (
          await t.call(
            `/api/vaults/${encodeURIComponent(sharedVault.id)}/members`,
            { method: 'POST', body: JSON.stringify({ email: member.user.email, role: 'editor' }) },
            sender.cookie,
          )
        ).status,
      ).toBe(200);
      expect(
        (
          await t.call(
            '/api/push/subscription',
            {
              method: 'PUT',
              body: JSON.stringify({
                endpoint: `https://push.test/${member.user.id}`,
                keys: { p256dh: 'B'.repeat(80), auth: 'A'.repeat(22) },
                timeZone: 'UTC',
                locale: 'en-US',
                remindAt: '09:00',
                lead: 0,
              }),
            },
            member.cookie,
          )
        ).status,
      ).toBe(200);
    }

    // Alice enables whole-space translation to English; Dave enables English + Do-Not-Translate Japanese.
    expect(
      (
        await t.call(
          '/api/drafts',
          {
            method: 'PUT',
            body: JSON.stringify({
              drafts: [{ kind: 'translate', key: sharedVault.id, value: { enabled: true, to: 'en', mode: 'bilingual' } }],
            }),
          },
          alice.cookie,
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await t.call(
          '/api/drafts',
          {
            method: 'PUT',
            body: JSON.stringify({
              drafts: [
                { kind: 'translate', key: sharedVault.id, value: { enabled: true, to: 'en', mode: 'bilingual' } },
                { kind: 'translate', key: '_prefs', value: { skipLangs: ['ja'] } },
              ],
            }),
          },
          dave.cookie,
        )
      ).status,
    ).toBe(200);

    // Sender pushes a fresh Japanese message.
    await t.push(sender.cookie, [rec(sharedVault.id, 'msg-ja-1', { payload: notePayload('明日の会議は3時です') })]);

    // Translation was eagerly saved to D1 card_translations with just 1 AI call.
    expect(aiCalls).toBe(1);
    const stored = await t.db
      .prepare('SELECT target_lang, from_lang, pieces FROM card_translations WHERE card_id = ?')
      .bind('msg-ja-1')
      .first<{ target_lang: string; from_lang: string; pieces: string }>();
    expect(stored).toEqual({
      target_lang: 'en',
      from_lang: 'ja',
      pieces: JSON.stringify(['[en] 明日の会議は3時です']),
    });

    // Alice gets the translated notification; Carol (off) and Dave (skips Japanese) get the original text.
    const byEndpoint = new Map(pushed.map((p) => [p.endpoint, p]));
    expect(byEndpoint.get(`https://push.test/${alice.user.id}`)?.body).toBe('[en] 明日の会議は3時です');
    expect(byEndpoint.get(`https://push.test/${carol.user.id}`)?.body).toBe('明日の会議は3時です');
    expect(byEndpoint.get(`https://push.test/${dave.user.id}`)?.body).toBe('明日の会議は3時です');

    // Solo vault push by Alice (with space translation ON for herself) does NOT trigger a duplicate server AI call.
    await t.call(
      '/api/drafts',
      {
        method: 'PUT',
        body: JSON.stringify({
          drafts: [{ kind: 'translate', key: alice.vault, value: { enabled: true, to: 'en', mode: 'bilingual' } }],
        }),
      },
      alice.cookie,
    );
    await t.push(alice.cookie, [rec(alice.vault, 'solo-ja-1', { payload: notePayload('個人メモ') })]);
    expect(aiCalls).toBe(1);

    // When Sender sends a card with `sentTranslation` (original preserved + English translation attached),
    // the server persists it into D1 card_translations with 0 AI calls, reuses it for Alice (en),
    // and delivers the sent translation in push notifications to Carol (space translate off) while
    // keeping original text for Dave (who skips Japanese and has space translate on).
    pushed.length = 0;
    await t.db.prepare('UPDATE vault_members SET last_notified_at = NULL WHERE vault_id = ?').bind(sharedVault.id).run();
    const sentCardPayload = JSON.stringify({
      type: 'note',
      createdAt: 2000,
      title: '',
      content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: '了解しました' }] }] },
      tags: [],
      author: { id: sender.user.id, name: 'Sender' },
      sentTranslation: {
        from: 'ja',
        to: 'en',
        source: '\n了解しました',
        pieces: ['', 'Understood'],
        via: 'server',
      },
    });
    await t.push(sender.cookie, [rec(sharedVault.id, 'msg-sent-tr-1', { payload: sentCardPayload })]);
    expect(aiCalls).toBe(1); // Zero extra AI calls!

    const storedSent = await t.db
      .prepare('SELECT target_lang, from_lang, pieces FROM card_translations WHERE card_id = ?')
      .bind('msg-sent-tr-1')
      .first<{ target_lang: string; from_lang: string; pieces: string }>();
    expect(storedSent).toEqual({
      target_lang: 'en',
      from_lang: 'ja',
      pieces: JSON.stringify(['', 'Understood']),
    });

    const sentByEndpoint = new Map(pushed.map((p) => [p.endpoint, p]));
    expect(sentByEndpoint.get(`https://push.test/${alice.user.id}`)?.body).toBe('Understood');
    expect(sentByEndpoint.get(`https://push.test/${carol.user.id}`)?.body).toBe('Understood');
    expect(sentByEndpoint.get(`https://push.test/${dave.user.id}`)?.body).toBe('了解しました');

    // A client-only on-device fallback (`via: 'device'`) is NOT saved directly to D1; Gemma 4 translates and stores it.
    const deviceFallbackPayload = JSON.stringify({
      type: 'note',
      createdAt: 2100,
      title: '',
      content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'また明日' }] }] },
      tags: [],
      author: { id: sender.user.id, name: 'Sender' },
      sentTranslation: {
        from: 'ja',
        to: 'en',
        source: '\nまた明日',
        pieces: ['', 'device rough translation'],
        via: 'device',
      },
    });
    await t.push(sender.cookie, [rec(sharedVault.id, 'msg-sent-device-1', { payload: deviceFallbackPayload })]);
    expect(aiCalls).toBe(2); // Server ran Gemma 4 instead of saving the on-device fallback into D1.
    const storedUpgraded = await t.db
      .prepare('SELECT target_lang, from_lang, pieces FROM card_translations WHERE card_id = ?')
      .bind('msg-sent-device-1')
      .first<{ target_lang: string; from_lang: string; pieces: string }>();
    expect(storedUpgraded).toEqual({
      target_lang: 'en',
      from_lang: 'ja',
      pieces: JSON.stringify(['', '[en] また明日']),
    });
  });

  it('reports per-user daily usage via GET /api/translate/usage and piggybacks usage on translate responses', async () => {
    const startAt = Date.UTC(2026, 11, 15, 10, 0, 0);
    const t = setup({
      startAt,
      ai: {
        run: async () => ({ choices: [{ message: { content: JSON.stringify({ from: 'ja', pieces: ['Hello'] }) } }] }),
      },
    });
    const ann = await t.signIn('ann');

    const before = await (await t.call('/api/translate/usage', { method: 'GET' }, ann.cookie)).json();
    expect(before).toEqual({ used: 0, limit: DAILY_TRANSLATIONS, day: '2026-12-15' });

    const trRes = await t.call(
      '/api/translate/text',
      { method: 'POST', body: JSON.stringify({ pieces: ['こんにちは'], to: 'en' }) },
      ann.cookie,
    );
    expect(trRes.status).toBe(200);
    expect(await trRes.json()).toEqual({
      kind: 'done',
      from: 'ja',
      to: 'en',
      pieces: ['Hello'],
      usage: { used: 1, limit: DAILY_TRANSLATIONS, day: '2026-12-15' },
    });

    const after = await (await t.call('/api/translate/usage', { method: 'GET' }, ann.cookie)).json();
    expect(after).toEqual({ used: 1, limit: DAILY_TRANSLATIONS, day: '2026-12-15' });
  });

  it('verifies HMAC sig on sentTranslation when a server secret is set, rejecting spoofed via=server payloads', async () => {
    let aiCalls = 0;
    const t = setup({
      startAt: Date.UTC(2026, 11, 15, 10, 0, 0),
      clientSecret: 'super-secret-signing-key',
      ai: {
        run: async (_model, input) => {
          aiCalls++;
          const { messages } = input as { messages: { content: string }[] };
          const parsed = JSON.parse(messages[1].content);
          if (Array.isArray(parsed) && typeof parsed[0] === 'object') {
            const items = (parsed as { id: number; pieces: string[] }[]).map((it) => ({
              id: it.id,
              from: 'ja',
              same: false,
              pieces: it.pieces.map((p) => (p.trim() ? `[gemma4] ${p}` : '')),
            }));
            return { choices: [{ message: { content: JSON.stringify({ items }) } }] };
          }
          return { choices: [{ message: { content: JSON.stringify({ from: 'ja', pieces: ['Verified Gemma 4'] }) } }] };
        },
      },
      sendPush: async () => 'sent',
    });

    const sender = await t.signIn('sender');
    const reader = await t.signIn('reader');
    const sharedVault = (await (await t.call('/api/vaults', { method: 'POST', body: JSON.stringify({ name: 'Signed' }) }, sender.cookie)).json()) as Vault;
    await t.call(`/api/vaults/${sharedVault.id}/members`, { method: 'POST', body: JSON.stringify({ email: reader.user.email, role: 'editor' }) }, sender.cookie);
    await t.call(
      '/api/drafts',
      { method: 'PUT', body: JSON.stringify({ drafts: [{ kind: 'translate', key: sharedVault.id, value: { enabled: true, to: 'en', mode: 'bilingual' } }] }) },
      reader.cookie,
    );

    // 1. Genuine POST /api/translate/text returns an HMAC `sig` that passes verification on push with 0 extra AI calls.
    const draftRes = (await (
      await t.call('/api/translate/text', { method: 'POST', body: JSON.stringify({ pieces: ['本物'], to: 'en' }) }, sender.cookie)
    ).json()) as { kind: 'done'; sig?: string };
    expect(draftRes.sig).toBeTruthy();
    expect(aiCalls).toBe(1);

    await t.push(sender.cookie, [
      rec(sharedVault.id, 'signed-ok', {
        updated_at: Date.UTC(2026, 11, 15, 10, 0, 1),
        payload: JSON.stringify({
          type: 'note',
          createdAt: 1000,
          title: '',
          content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: '本物' }] }] },
          tags: [],
          sentTranslation: { from: 'ja', to: 'en', source: '\n本物', pieces: ['', 'Verified Gemma 4'], via: 'server', sig: draftRes.sig },
        }),
      }),
    ]);
    expect(aiCalls).toBe(1); // Reused signed Gemma 4 translation with 0 extra AI calls!
    const okRow = await t.db.prepare('SELECT pieces FROM card_translations WHERE card_id = ?').bind('signed-ok').first<{ pieces: string }>();
    expect(okRow?.pieces).toBe(JSON.stringify(['', 'Verified Gemma 4']));

    // 2. Spoofed `via: 'server'` payload with a bad sig is NOT trusted — server translates via Gemma 4 instead.
    await t.push(sender.cookie, [
      rec(sharedVault.id, 'signed-forged', {
        updated_at: Date.UTC(2026, 11, 15, 10, 0, 2),
        payload: JSON.stringify({
          type: 'note',
          createdAt: 1001,
          title: '',
          content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: '偽物' }] }] },
          tags: [],
          sentTranslation: { from: 'ja', to: 'en', source: '\n偽物', pieces: ['', 'SPOOFED SPAM'], via: 'server', sig: 'bad-sig' },
        }),
      }),
    ]);
    expect(aiCalls).toBe(2); // Server rejected forged sig and ran Gemma 4!
    const forgedRow = await t.db.prepare('SELECT pieces FROM card_translations WHERE card_id = ?').bind('signed-forged').first<{ pieces: string }>();
    expect(forgedRow?.pieces).toBe(JSON.stringify(['', '[gemma4] 偽物']));
  });

  it('allows cloud translation on Screen-Locked spaces and blocks + purges cached translations when cloud_translate is turned off', async () => {
    const t = setup({
      ai: {
        run: async () => ({ choices: [{ message: { content: JSON.stringify({ from: 'ja', pieces: ['Hello'] }) } }] }),
      },
    });
    const ann = await t.signIn('ann');
    const locked = (await (await t.call('/api/vaults', { method: 'POST', body: JSON.stringify({ name: 'FamilyPC', pin }) }, ann.cookie)).json()) as { id: string; cloud_translate: boolean };
    expect(locked.cloud_translate).toBe(true);

    await t.push(ann.cookie, [rec(locked.id, 'pin-card-1', { payload: JSON.stringify({ type: 'note', createdAt: 100, title: '', content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'こんにちは' }] }] }, tags: [] }) })]);

    // Screen-Locked space with cloud_translate=true translates and caches cleanly.
    const ok = await t.call('/api/translate', { method: 'POST', body: JSON.stringify({ cardId: 'pin-card-1', pieces: ['こんにちは'], to: 'en' }) }, ann.cookie);
    expect(ok.status).toBe(200);
    expect((await t.db.prepare('SELECT COUNT(*) AS n FROM card_translations WHERE card_id = ?').bind('pin-card-1').first<{ n: number }>())?.n).toBe(1);

    // Turning cloud_translate off purges D1 translations and blocks further /api/translate and /api/translate/batch calls.
    const offRes = await t.call(`/api/vaults/${locked.id}`, { method: 'PATCH', body: JSON.stringify({ cloud_translate: false }) }, ann.cookie);
    expect(offRes.status).toBe(200);
    expect((await t.db.prepare('SELECT COUNT(*) AS n FROM card_translations WHERE card_id = ?').bind('pin-card-1').first<{ n: number }>())?.n).toBe(0);

    const blockedSingle = await t.call('/api/translate', { method: 'POST', body: JSON.stringify({ cardId: 'pin-card-1', pieces: ['こんにちは'], to: 'en' }) }, ann.cookie);
    expect(blockedSingle.status).toBe(403);

    const blockedBatch = await t.call(
      '/api/translate/batch',
      { method: 'POST', body: JSON.stringify({ to: 'en', vaultId: locked.id, items: [{ cardId: 'pin-card-1', pieces: ['こんにちは'] }] }) },
      ann.cookie,
    );
    expect(blockedBatch.status).toBe(403);
  });

  it('excludes PIN-locked and hidden spaces from global GET /api/translations sync while allowing space-scoped loads after unlock', async () => {
    const { ai } = fakeAi('ja');
    const t = setup({ ai });
    const ann = await t.signIn('ann');
    const pinVault = (await (await t.call('/api/vaults', { method: 'POST', body: JSON.stringify({ name: 'PinOnly', pin }) }, ann.cookie)).json()) as Vault;
    const hiddenVault = (await (await t.call('/api/vaults', { method: 'POST', body: JSON.stringify({ name: 'Hidden', pin, hidden: true }) }, ann.cookie)).json()) as Vault;
    await t.push(ann.cookie, [
      rec(ann.vault, 'open-1', { payload: notePayload('オープン') }),
      rec(pinVault.id, 'pin-1', { payload: notePayload('ピン秘密') }),
      rec(hiddenVault.id, 'hid-1', { payload: notePayload('隠し秘密') }),
    ]);

    for (const [id, text] of [
      ['open-1', 'オープン'],
      ['pin-1', 'ピン秘密'],
      ['hid-1', '隠し秘密'],
    ]) {
      expect((await t.call('/api/translate', { method: 'POST', body: JSON.stringify({ cardId: id, pieces: [text], to: 'en' }) }, ann.cookie)).status).toBe(200);
    }

    // Global startup sync must NOT return PIN-locked or hidden space plaintext/translations.
    const globalSync = (await (await t.call('/api/translations?since=0', {}, ann.cookie)).json()) as { translations: { cardId: string }[] };
    expect(globalSync.translations.map((x) => x.cardId)).toEqual(['open-1']);

    // Space-scoped fetch after unlock still loads PIN-locked and hidden space translations.
    const pinScoped = (await (await t.call(`/api/translations?vault=${encodeURIComponent(pinVault.id)}&to=en`, {}, ann.cookie)).json()) as { translations: { cardId: string }[] };
    expect(pinScoped.translations.map((x) => x.cardId)).toEqual(['pin-1']);
    const hidScoped = (await (await t.call(`/api/translations?vault=${encodeURIComponent(hiddenVault.id)}&to=en`, {}, ann.cookie)).json()) as { translations: { cardId: string }[] };
    expect(hidScoped.translations.map((x) => x.cardId)).toEqual(['hid-1']);
  });

  it('prevents viewer cache poisoning, blocks deleted/expired cards, eliminates card-ID oracle, and refunds quota on AI failure', async () => {
    let failAi = false;
    let blankAi = false;
    const ai: AiBinding = {
      run: async (_model, input) => {
        if (failAi) throw new Error('workers ai unavailable');
        const { messages } = input as { messages: { content: string }[] };
        const parsed = JSON.parse(messages[1].content);
        const to = /\(([^)]+)\)/.exec(messages[0].content)![1];
        if (Array.isArray(parsed) && typeof parsed[0] === 'object') {
          const items = (parsed as { id: number; pieces: string[] }[]).map((it) => ({
            id: it.id,
            from: 'ja',
            same: false,
            pieces: blankAi ? it.pieces.map(() => '   ') : it.pieces.map((p) => (p.trim() ? `${to}: ${p}` : '')),
          }));
          return { choices: [{ message: { content: JSON.stringify({ items }) } }] };
        }
        const pieces = parsed as string[];
        return { choices: [{ message: { content: JSON.stringify({ from: 'ja', pieces: blankAi ? pieces.map(() => '') : pieces.map((p) => `${to}: ${p}`) }) } }] };
      },
    };
    const t = setup({ ai });
    const ann = await t.signIn('ann');
    const ben = await t.signIn('ben');

    const bodyPayload = JSON.stringify({
      type: 'note',
      createdAt: 100,
      title: 'タイトル',
      content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: '行1\n行2' }] }] },
      tags: [],
    });
    await t.push(ann.cookie, [
      rec(ann.vault, 'shared-1', { payload: bodyPayload }),
      rec(ann.vault, 'victim-secret', { payload: notePayload('秘密') }),
      rec(ann.vault, 'exp-1', { payload: notePayload('消える'), expires_at: 500_000 }),
      rec(ann.vault, 'del-1', { payload: notePayload('消した'), deleted: true }),
    ]);
    await t.call('/api/cards/shared-1/shares', { method: 'POST', body: JSON.stringify({ email: ben.user.email, role: 'view' }) }, ann.cookie);

    // 1. Canonical translation persists cleanly in D1.
    expect(
      (await t.call('/api/translate', { method: 'POST', body: JSON.stringify({ cardId: 'shared-1', pieces: ['タイトル', '行1\n行2'], to: 'en' }) }, ann.cookie)).status,
    ).toBe(200);

    // 2. Read-only viewer attempting shifted-piece or junk poisoning gets a response for themselves but NEVER mutates shared D1 cache.
    expect(
      (await t.call('/api/translate', { method: 'POST', body: JSON.stringify({ cardId: 'shared-1', pieces: ['タイトル\n行1', '行2'], to: 'en' }) }, ben.cookie)).status,
    ).toBe(200);
    expect(
      (await t.call('/api/translate/batch', { method: 'POST', body: JSON.stringify({ to: 'en', items: [{ cardId: 'shared-1', pieces: ['junk'] }] }) }, ben.cookie)).status,
    ).toBe(200);
    const stored = await t.db.prepare('SELECT source_text, pieces FROM card_translations WHERE card_id = ?').bind('shared-1').first<{ source_text: string; pieces: string }>();
    expect(stored).toEqual({
      source_text: 'タイトル\n行1\n行2',
      pieces: JSON.stringify(['en: タイトル', 'en: 行1\n行2']),
    });

    // 3. Soft-deleted and expired cards are rejected with 404.
    expect((await t.call('/api/translate', { method: 'POST', body: JSON.stringify({ cardId: 'exp-1', pieces: ['消える'], to: 'en' }) }, ann.cookie)).status).toBe(404);
    expect((await t.call('/api/translate', { method: 'POST', body: JSON.stringify({ cardId: 'del-1', pieces: ['消した'], to: 'en' }) }, ann.cookie)).status).toBe(404);

    // 4. Card-ID existence oracle eliminated: encrypted vaultId returns 403 identically for existing victim cardId
    //    and non-existent cardId; batch with open vaultId also returns identical 200 without reading/writing victim's cache.
    const benEnc = (await (
      await t.call('/api/vaults', { method: 'POST', body: JSON.stringify({ name: 'BenEnc', pin, encryption }) }, ben.cookie)
    ).json()) as Vault;
    const probeEncExisting = await t.call(
      '/api/translate',
      { method: 'POST', body: JSON.stringify({ cardId: 'victim-secret', vaultId: benEnc.id, pieces: ['テスト'], to: 'en' }) },
      ben.cookie,
    );
    const probeEncMissing = await t.call(
      '/api/translate',
      { method: 'POST', body: JSON.stringify({ cardId: 'does-not-exist-xyz', vaultId: benEnc.id, pieces: ['テスト'], to: 'en' }) },
      ben.cookie,
    );
    expect(probeEncExisting.status).toBe(403);
    expect(probeEncMissing.status).toBe(403);

    const probeBatchExisting = await t.call(
      '/api/translate/batch',
      { method: 'POST', body: JSON.stringify({ vaultId: ben.vault, to: 'en', items: [{ cardId: 'victim-secret', pieces: ['テスト'] }] }) },
      ben.cookie,
    );
    const probeBatchMissing = await t.call(
      '/api/translate/batch',
      { method: 'POST', body: JSON.stringify({ vaultId: ben.vault, to: 'en', items: [{ cardId: 'does-not-exist-xyz', pieces: ['テスト'] }] }) },
      ben.cookie,
    );
    expect(probeBatchExisting.status).toBe(200);
    expect(probeBatchMissing.status).toBe(200);
    expect(await t.db.prepare('SELECT COUNT(*) AS n FROM card_translations WHERE card_id = ?').bind('victim-secret').first()).toEqual({ n: 0 });

    // 5. Overlong BCP 47 language tags are rejected with 400.
    expect(
      (await t.call('/api/translate/text', { method: 'POST', body: JSON.stringify({ pieces: ['hi'], to: 'en-aaaa-bbbb-cccc-dddd-eeee-ffff' }) }, ann.cookie)).status,
    ).toBe(400);

    // 6. Workers AI throw or blank output returns 502 and refunds quota cleanly.
    const beforeCount = (await t.db.prepare('SELECT count FROM translation_counts WHERE user_id = ?').bind(ann.user.id).first<{ count: number }>())?.count ?? 0;
    failAi = true;
    expect((await t.call('/api/translate/text', { method: 'POST', body: JSON.stringify({ pieces: ['こんにちは'], to: 'en' }) }, ann.cookie)).status).toBe(502);
    expect((await t.db.prepare('SELECT count FROM translation_counts WHERE user_id = ?').bind(ann.user.id).first<{ count: number }>())?.count).toBe(beforeCount);
    failAi = false;
    blankAi = true;
    expect((await t.call('/api/translate/text', { method: 'POST', body: JSON.stringify({ pieces: ['こんにちは'], to: 'en' }) }, ann.cookie)).status).toBe(502);
    expect((await t.db.prepare('SELECT count FROM translation_counts WHERE user_id = ?').bind(ann.user.id).first<{ count: number }>())?.count).toBe(beforeCount);

    // 7. translateIncomingSnippet honors vaultId cloud_translate=0 guard and refunds quota on AI throw.
    blankAi = false;
    const noCloud = (await (
      await t.call('/api/vaults', { method: 'POST', body: JSON.stringify({ name: 'NoCloud', cloud_translate: false }) }, ann.cookie)
    ).json()) as Vault;
    expect(await translateIncomingSnippet(t.db, ai, [ann.user.id], 'こんにちは', 'en', 1_000_000, noCloud.id)).toBeNull();
    failAi = true;
    expect(await translateIncomingSnippet(t.db, ai, [ann.user.id], 'こんにちは', 'en', 1_000_000, ann.vault)).toBeNull();
    expect((await t.db.prepare('SELECT count FROM translation_counts WHERE user_id = ?').bind(ann.user.id).first<{ count: number }>())?.count).toBe(beforeCount);
  });
});
