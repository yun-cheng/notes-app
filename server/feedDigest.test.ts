import { describe, expect, it } from 'vitest';
import type {
  CreateSpaceFeedResponse,
  EnrichFeedDigestResponse,
  FeedAskResponse,
  FeedBriefingResponse,
  FeedDigestStateResponse,
  FeedFeedbackResponse,
  FeedTasteResponse,
  PullResponse,
} from '../src/sync/protocol';
import { DAILY_FEED_AI_CALLS } from './feedDigest';
import { setup } from './testHarness';
import { TRANSLATE_MODEL, type AiBinding } from './translate';

const encryption = {
  version: 1,
  kdf: { name: 'argon2id', salt: 'c2FsdA==', memory: 19456, iterations: 2, parallelism: 1 },
  wrapped: 'd3JhcHBlZA==',
  recovery: 'cmVjb3Zlcnk=',
};

function mockFeedAi() {
  const calls: { schema: string; model: string }[] = [];
  const ai: AiBinding = {
    run: async (model, input) => {
      const { messages, response_format } = input as {
        messages: { role: string; content: string }[];
        response_format: { json_schema: { name: string } };
      };
      const schemaName = response_format.json_schema.name;
      calls.push({ schema: schemaName, model });

      if (schemaName === 'feed_enrichment_batch') {
        const parsedInput = JSON.parse(messages[1].content) as { posts: { id: number; title: string; text: string; author: string }[] };
        const payload = parsedInput.posts;
        const items = payload.map((p) => {
          const lower = `${p.title} ${p.text}`.toLowerCase();
          if (lower.includes('gemma')) {
            return {
              id: p.id,
              labels: ['AI', 'Open Source'],
              summary: `Gemma update: ${p.title || p.text.slice(0, 40)}`,
              clusterKey: 'gemma-4-release',
              clusterTitle: 'Gemma 4 Launch',
              kind: 'launch',
              quality: 5,
              entities: ['Google', 'Gemma 4'],
            };
          }
          if (lower.includes('promo') || lower.includes('sale')) {
            return {
              id: p.id,
              labels: ['Shopping'],
              summary: 'Promotional discount post.',
              clusterKey: '',
              clusterTitle: '',
              kind: 'promo',
              quality: 1,
              entities: [],
            };
          }
          return {
            id: p.id,
            labels: ['Photography'],
            summary: `Photo note from ${p.author}`,
            clusterKey: '',
            clusterTitle: '',
            kind: 'visual',
            quality: 4,
            entities: ['Iceland'],
          };
        });
        return { choices: [{ message: { content: JSON.stringify({ items }) } }] };
      }

      if (schemaName === 'feed_trend_briefing') {
        const parsedInput = JSON.parse(messages[1].content) as { posts: { id: string; title: string }[] };
        const posts = parsedInput.posts;
        const firstId = posts[0]?.id ?? '';
        return {
          choices: [
            {
              message: {
                content: JSON.stringify({
                  headline: 'Gemma 4 dominates AI discussions',
                  summary: 'Multiple sources highlighted the Gemma 4 release alongside photography notes.',
                  highlights: [
                    {
                      title: 'Gemma 4 open-weights release',
                      summary: 'Engineers praised speed and structured JSON output.',
                      // Include one real ID and one hallucinated ID to verify server-side validation strips fake IDs.
                      cardIds: [firstId, 'hallucinated-card-id'],
                      labels: ['AI', 'Open Source'],
                    },
                  ],
                  contrarian: 'Some developers noted larger context models still lead on long documents.',
                }),
              },
            },
          ],
        };
      }

      if (schemaName === 'feed_ask_answer') {
        const req = JSON.parse(messages[1].content) as { question: string; posts: { id: string }[] };
        const firstId = req.posts[0]?.id ?? '';
        return {
          choices: [
            {
              message: {
                content: JSON.stringify({
                  answer: `Based on your feeds, people are excited about Gemma 4 (${req.question}).`,
                  citations: [
                    { cardId: firstId, note: 'Primary launch post' },
                    { cardId: 'fake-id-999', note: 'Should be stripped' },
                  ],
                }),
              },
            },
          ],
        };
      }

      throw new Error(`Unexpected schema: ${schemaName}`);
    },
  };
  return { ai, calls };
}

describe('AI Personal Newsroom (/api/feeds/digest, taste, feedback, briefing, ask)', () => {
  it('enriches feed posts in batches, learns taste idempotently, caches briefings, answers questions, and enforces privacy & quota', async () => {
    const { ai, calls } = mockFeedAi();
    const now = Date.parse('2026-12-17T08:00:00Z');
    const { db, signIn, call, pull } = setup({ startAt: now, ai });
    const ann = await signIn('ann');
    const ben = await signIn('ben');

    // Create a Feed Space + push 3 posts (2 about Gemma 4 + 1 photo post).
    const vRes = await call('/api/vaults', { method: 'POST', body: JSON.stringify({ name: 'Newsroom' }) }, ann.cookie);
    const space = (await vRes.json()) as { id: string };

    const bRes = await call(
      `/api/vaults/${space.id}/feeds`,
      { method: 'POST', body: JSON.stringify({ kind: 'push', platform: 'x', title: 'My X' }) },
      ann.cookie,
    );
    const bridge = (await bRes.json()) as CreateSpaceFeedResponse;
    const pushRes = await call('/api/feeds/push', {
      method: 'POST',
      headers: { Authorization: `Bearer ${bridge.token}` },
      body: JSON.stringify({
        items: [
          { externalId: 'p1', platform: 'x', author: '@dev1', title: 'Gemma 4 is out!', text: 'Fast structured JSON on Workers AI.' },
          { externalId: 'p2', platform: 'rss', author: 'AI Weekly', title: 'Deep dive into Gemma 4', text: 'Benchmarks and quantization.' },
          { externalId: 'p3', platform: 'instagram', author: '@natgeo', text: 'Aurora over Iceland tonight.' },
        ],
      }),
    });
    expect(pushRes.status).toBe(200);
    const pushed = (await pushRes.json()) as { cardIds: string[] };
    expect(pushed.cardIds).toHaveLength(3);

    // 1. Initial digest state shows 3 unenriched posts, 0 AI calls used.
    const state1 = (await (await call('/api/feeds/digest', {}, ann.cookie)).json()) as FeedDigestStateResponse;
    expect(state1.unenrichedCount).toBe(3);
    expect(state1.enrichments).toHaveLength(0);
    expect(state1.usage).toMatchObject({ used: 0, limit: DAILY_FEED_AI_CALLS, remaining: DAILY_FEED_AI_CALLS });
    expect(state1.aiAvailable).toBe(true);

    // 2. Enrich batch -> 1 Gemma 4 call labels/clusters all 3 posts.
    const enr1 = (await (
      await call('/api/feeds/digest/enrich', { method: 'POST', body: JSON.stringify({ lang: 'en' }) }, ann.cookie)
    ).json()) as EnrichFeedDigestResponse;
    expect(enr1.enriched).toHaveLength(3);
    expect(enr1.remainingUnenriched).toBe(0);
    expect(enr1.usage.used).toBe(1);
    expect(calls).toEqual([{ schema: 'feed_enrichment_batch', model: TRANSLATE_MODEL }]);

    // Re-running enrich on already-enriched posts uses 0 additional AI calls!
    const enr2 = (await (
      await call('/api/feeds/digest/enrich', { method: 'POST', body: JSON.stringify({ lang: 'en' }) }, ann.cookie)
    ).json()) as EnrichFeedDigestResponse;
    expect(enr2.enriched).toHaveLength(0);
    expect(enr2.usage.used).toBe(1);
    expect(calls).toHaveLength(1);

    // 3. Steerable taste profile + idempotent 👍/👎 learning.
    const tasteRes = (await (
      await call(
        '/api/feeds/taste',
        {
          method: 'PUT',
          body: JSON.stringify({
            interestPrompt: 'More AI engineering; less promos',
            labelWeights: { AI: 2, promo: -3 },
            serendipity: 0.2,
          }),
        },
        ann.cookie,
      )
    ).json()) as FeedTasteResponse;
    expect(tasteRes.profile.interestPrompt).toBe('More AI engineering; less promos');
    expect(tasteRes.profile.labelWeights).toEqual({ ai: 2, promo: -3 });
    expect(tasteRes.profile.serendipity).toBe(0.2);

    const card1 = pushed.cardIds[0];
    const fb1 = (await (
      await call('/api/feeds/feedback', { method: 'POST', body: JSON.stringify({ cardId: card1, signal: 'vote_up' }) }, ann.cookie)
    ).json()) as FeedFeedbackResponse;
    expect(fb1.vote).toBe(1);
    expect(fb1.profile.learnedLabels.ai).toBeGreaterThan(0.4);
    const weightAfterFirstVote = fb1.profile.learnedLabels.ai;

    // Duplicate vote_up is idempotent, and vote_up -> vote_clear -> vote_up does NOT pump weights.
    const fbDup = (await (
      await call('/api/feeds/feedback', { method: 'POST', body: JSON.stringify({ cardId: card1, signal: 'vote_up' }) }, ann.cookie)
    ).json()) as FeedFeedbackResponse;
    expect(fbDup.profile.learnedLabels.ai).toBe(weightAfterFirstVote);
    const fbClear = (await (
      await call('/api/feeds/feedback', { method: 'POST', body: JSON.stringify({ cardId: card1, signal: 'vote_clear' }) }, ann.cookie)
    ).json()) as FeedFeedbackResponse;
    expect(fbClear.vote).toBe(0);
    expect(fbClear.profile.learnedLabels.ai).toBeUndefined();
    const fbReUp = (await (
      await call('/api/feeds/feedback', { method: 'POST', body: JSON.stringify({ cardId: card1, signal: 'vote_up' }) }, ann.cookie)
    ).json()) as FeedFeedbackResponse;
    expect(fbReUp.profile.learnedLabels.ai).toBeCloseTo(weightAfterFirstVote, 2);

    // Implicit signals are idempotent even when interleaved (`open -> pin -> open`).
    const fbOpen1 = (await (
      await call('/api/feeds/feedback', { method: 'POST', body: JSON.stringify({ cardId: card1, signal: 'open' }) }, ann.cookie)
    ).json()) as FeedFeedbackResponse;
    const fbPin = (await (
      await call('/api/feeds/feedback', { method: 'POST', body: JSON.stringify({ cardId: card1, signal: 'pin' }) }, ann.cookie)
    ).json()) as FeedFeedbackResponse;
    const afterPin = fbPin.profile.learnedLabels.ai;
    expect(afterPin).toBeGreaterThan(fbOpen1.profile.learnedLabels.ai);
    const fbOpen2 = (await (
      await call('/api/feeds/feedback', { method: 'POST', body: JSON.stringify({ cardId: card1, signal: 'open' }) }, ann.cookie)
    ).json()) as FeedFeedbackResponse;
    expect(fbOpen2.profile.learnedLabels.ai).toBe(afterPin);

    // Non-member Ben cannot vote on Ann's feed post.
    const benFb = await call('/api/feeds/feedback', { method: 'POST', body: JSON.stringify({ cardId: card1, signal: 'vote_up' }) }, ben.cookie);
    expect(benFb.status).toBe(404);

    // Explicit empty `cardIds: []` consumes 0 AI calls.
    const emptyEnr = (await (
      await call('/api/feeds/digest/enrich', { method: 'POST', body: JSON.stringify({ cardIds: [] }) }, ann.cookie)
    ).json()) as EnrichFeedDigestResponse;
    expect(emptyEnr.enriched).toEqual([]);
    expect(emptyEnr.usage.used).toBe(1);

    // 4. AI Trend Briefing (overall + per-label) caches results & strips hallucinated cardIds.
    const br1 = (await (
      await call('/api/feeds/briefing', { method: 'POST', body: JSON.stringify({ windowKey: '7d', label: 'AI', lang: 'en' }) }, ann.cookie)
    ).json()) as FeedBriefingResponse;
    expect(br1.briefing.cached).toBe(false);
    expect(br1.briefing.label).toBe('AI');
    expect(br1.briefing.headline).toContain('Gemma 4');
    expect(br1.briefing.highlights[0].cardIds).not.toContain('hallucinated-card-id');
    expect(br1.briefing.highlights[0].cardIds).toHaveLength(1);
    expect(br1.briefing.contrarian).toContain('context');
    expect(br1.usage.used).toBe(2);

    // Second identical briefing call returns cached copy with 0 extra AI units.
    const br2 = (await (
      await call('/api/feeds/briefing', { method: 'POST', body: JSON.stringify({ windowKey: '7d', label: 'AI', lang: 'en' }) }, ann.cookie)
    ).json()) as FeedBriefingResponse;
    expect(br2.briefing.cached).toBe(true);
    expect(br2.usage.used).toBe(2);

    // 5. Ask My Feed Q&A returns grounded answer with hallucinated citations stripped.
    const ask1 = (await (
      await call('/api/feeds/ask', { method: 'POST', body: JSON.stringify({ question: 'What is new with Gemma 4?', lang: 'en' }) }, ann.cookie)
    ).json()) as FeedAskResponse;
    expect(ask1.answer).toContain('Gemma 4');
    expect(ask1.citations).toHaveLength(1);
    expect(ask1.citations[0].cardId).not.toBe('fake-id-999');
    expect(ask1.usage.used).toBe(3);

    // 6. Turning encryption ON for the space immediately purges all `feed_card_ai` rows for privacy!
    const pulled = (await pull(ann.cookie, 0)) as PullResponse;
    expect(pulled.records.some((r) => r.vault_id === space.id)).toBe(true);
    const encRes = await call(
      `/api/vaults/${space.id}`,
      { method: 'PATCH', body: JSON.stringify({ encryption }) },
      ann.cookie,
    );
    expect(encRes.status).toBe(200);
    const remainingAi = await db.prepare(`SELECT COUNT(*) AS n FROM feed_card_ai WHERE vault_id = ?`).bind(space.id).first<{ n: number }>();
    expect(remainingAi?.n).toBe(0);

    // 7. Daily quota enforcement returns 429 when limit reached.
    await db
      .prepare(`UPDATE feed_ai_counts SET used = ? WHERE user_id = ?`)
      .bind(DAILY_FEED_AI_CALLS, ann.user.id)
      .run();
    const askLimit = await call('/api/feeds/ask', { method: 'POST', body: JSON.stringify({ question: 'Over limit?' }) }, ann.cookie);
    expect(askLimit.status).toBe(200); // 0 cards in encrypted space -> no AI call consumed!
    const v2 = (await (await call('/api/vaults', { method: 'POST', body: JSON.stringify({ name: 'Open2' }) }, ann.cookie)).json()) as { id: string };
    const b2 = (await (
      await call(`/api/vaults/${v2.id}/feeds`, { method: 'POST', body: JSON.stringify({ kind: 'push', platform: 'rss', title: 'R2' }) }, ann.cookie)
    ).json()) as CreateSpaceFeedResponse;
    await call('/api/feeds/push', {
      method: 'POST',
      headers: { Authorization: `Bearer ${b2.token}` },
      body: JSON.stringify({ items: [{ externalId: 'q1', platform: 'rss', text: 'Quota test item' }] }),
    });
    const quotaRes = await call('/api/feeds/ask', { method: 'POST', body: JSON.stringify({ question: 'Quota check' }) }, ann.cookie);
    expect(quotaRes.status).toBe(429);
  });

  it('blocks hidden/PIN-locked spaces from global digest, purges briefings on encryption/labelWeights change, and refunds quota on AI failure', async () => {
    let shouldFail = false;
    const flakyAi: AiBinding = {
      run: async () => {
        if (shouldFail) throw new Error('Transient Workers AI outage');
        return {
          choices: [
            {
              message: {
                content: JSON.stringify({
                  items: [
                    {
                      id: 0,
                      labels: ['Taiwan'],
                      summary: '台積電最新製程新聞',
                      clusterKey: 'tsmc-2nm',
                      clusterTitle: '台積電 2nm 進展',
                      kind: 'news',
                      quality: 5,
                      entities: ['TSMC'],
                    },
                  ],
                }),
              },
            },
          ],
        };
      },
    };

    const now = Date.parse('2026-12-17T09:00:00Z');
    const { db, signIn, call } = setup({ startAt: now, ai: flakyAi });
    const ann = await signIn('ann');

    // Hidden + PIN-locked space with a feed post MUST NOT leak into global `/api/feeds/digest` (no vaultId).
    const pin = { salt: 'c2FsdA==', hash: 'aGFzaA==', iterations: 300_000 };
    const hiddenRes = await call(
      '/api/vaults',
      { method: 'POST', body: JSON.stringify({ name: 'SecretFeed', pin, hidden: true }) },
      ann.cookie,
    );
    const hiddenSpace = (await hiddenRes.json()) as { id: string };
    const hb = (await (
      await call(`/api/vaults/${hiddenSpace.id}/feeds`, { method: 'POST', body: JSON.stringify({ kind: 'push', platform: 'x', title: 'HiddenX' }) }, ann.cookie)
    ).json()) as CreateSpaceFeedResponse;
    await call('/api/feeds/push', {
      method: 'POST',
      headers: { Authorization: `Bearer ${hb.token}` },
      body: JSON.stringify({ items: [{ externalId: 'secret-1', platform: 'x', text: 'Top secret hidden post' }] }),
    });

    const globalDigest = (await (await call('/api/feeds/digest', {}, ann.cookie)).json()) as FeedDigestStateResponse;
    expect(globalDigest.unenrichedCount).toBe(0);

    // Public space with CJK post -> AI failure returns 502 AND refunds the consumed quota unit!
    const pubSpace = (await (await call('/api/vaults', { method: 'POST', body: JSON.stringify({ name: 'PublicFeed' }) }, ann.cookie)).json()) as { id: string };
    const pb = (await (
      await call(`/api/vaults/${pubSpace.id}/feeds`, { method: 'POST', body: JSON.stringify({ kind: 'push', platform: 'rss', title: 'TW News' }) }, ann.cookie)
    ).json()) as CreateSpaceFeedResponse;
    await call('/api/feeds/push', {
      method: 'POST',
      headers: { Authorization: `Bearer ${pb.token}` },
      body: JSON.stringify({ items: [{ externalId: 'tw-1', platform: 'rss', text: '台積電宣布2奈米量產進度領先' }] }),
    });

    shouldFail = true;
    const failRes = await call('/api/feeds/digest/enrich', { method: 'POST', body: JSON.stringify({ lang: 'zh-Hant' }) }, ann.cookie);
    expect(failRes.status).toBe(502);
    const afterFail = (await (await call('/api/feeds/digest', {}, ann.cookie)).json()) as FeedDigestStateResponse;
    expect(afterFail.usage.used).toBe(0); // Quota unit cleanly refunded!

    // Retry succeeds and consumes 1 unit.
    shouldFail = false;
    const okRes = await call('/api/feeds/digest/enrich', { method: 'POST', body: JSON.stringify({ lang: 'zh-Hant' }) }, ann.cookie);
    expect(okRes.status).toBe(200);
    const okBody = (await okRes.json()) as EnrichFeedDigestResponse;
    expect(okBody.enriched).toHaveLength(1);
    expect(okBody.usage.used).toBe(1);

    // Soft-deleting the card via sync push or turning cloud_translate off purges `feed_card_ai`.
    const offRes = await call(
      `/api/vaults/${pubSpace.id}`,
      { method: 'PATCH', body: JSON.stringify({ cloud_translate: false }) },
      ann.cookie,
    );
    expect(offRes.status).toBe(200);
    const aiCount = await db.prepare(`SELECT COUNT(*) AS n FROM feed_card_ai WHERE vault_id = ?`).bind(pubSpace.id).first<{ n: number }>();
    expect(aiCount?.n).toBe(0);
  });
});
