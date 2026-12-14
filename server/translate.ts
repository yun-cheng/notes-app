import type { Hono } from 'hono';
import type { ServerBatchTranslation, ServerBatchTranslationItem, ServerTranslation } from '../src/sync/protocol';
import { allows, cardAccess, inEncryptedVault, SHARED_WITH } from './access';
import type { AppEnv, Database } from './db';

/** Cloudflare's Workers AI, as a Worker reaches it through its `AI` binding: no key, the account's own. */
export interface AiBinding {
  run(model: string, input: unknown): Promise<unknown>;
}

/**
 * The model that translates: Google's Gemma 4, which knows many languages, names the one it's reading, and keeps
 * the pieces apart when told to answer in a fixed shape. On Workers AI, so the words go no further than Cloudflare,
 * which already keeps the notes, and aren't used to train it.
 */
export const TRANSLATE_MODEL = '@cf/google/gemma-4-26b-a4b-it';

/** How many entries one account may have translated a day: plenty for a person, a ceiling on what it can cost. */
export const DAILY_TRANSLATIONS = 200;

const MAX_PIECES = 60;
const MAX_CHARS = 8000;
/** Max entries translated in a single whole-space batch call (counts as 1 daily translation unit). */
export const MAX_BATCH_ITEMS = 10;
const MAX_BATCH_CHARS = 12_000;
const LANGUAGE = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/;

const base = (code: string) => code.toLowerCase().split('-')[0];
/** Treats explicit Simplified (zh-Hans) vs Traditional (zh-Hant) as distinct while matching regional variants like en-US == en. */
const sameLanguage = (a: string, b: string) => {
  const al = a.toLowerCase();
  const bl = b.toLowerCase();
  if (base(al) === 'zh' && base(bl) === 'zh') {
    const aHant = /^zh-(tw|hk|mo|hant)/.test(al);
    const aHans = /^zh-(cn|sg|hans)/.test(al);
    const bHant = /^zh-(tw|hk|mo|hant)/.test(bl);
    const bHans = /^zh-(cn|sg|hans)/.test(bl);
    if ((aHant && bHans) || (aHans && bHant)) return false;
    return true;
  }
  return base(al) === base(bl);
};

function languageName(code: string): string {
  try {
    return new Intl.DisplayNames(['en'], { type: 'language' }).of(code) ?? code;
  } catch {
    return code;
  }
}

/** What the model answers, read from either shape Workers AI gives: a chat completion, or a bare `response`. */
function answerOf(out: unknown): unknown {
  const o = out as { choices?: { message?: { content?: unknown } }[]; response?: unknown };
  const content = o?.choices?.[0]?.message?.content ?? o?.response;
  if (typeof content !== 'string') return content;
  try {
    return JSON.parse(content.replace(/^```(?:json)?\s*|\s*```$/g, ''));
  } catch {
    return null;
  }
}

/** One call: the language the pieces are in, and each piece in `to`, in order. Null if the answer doesn't fit. */
export async function translatePieces(ai: AiBinding, pieces: string[], to: string): Promise<{ from: string; pieces: string[] } | null> {
  const target = `${languageName(to)} (${to})`;
  const out = await ai.run(TRANSLATE_MODEL, {
    messages: [
      {
        role: 'system',
        content:
          `You translate a person's notes into ${target}. You get a JSON array of pieces of one note. ` +
          `Answer with JSON only: {"from": the BCP 47 code of the language the note is mostly written in, "pieces": each piece translated into ${target}, in the same order}. ` +
          'Keep line breaks, list markers, emoji, web addresses, numbers, #tags and "•••" exactly as they are. ' +
          'An empty piece stays empty. Never add, merge, drop or explain pieces.',
      },
      { role: 'user', content: JSON.stringify(pieces) },
    ],
    response_format: {
      type: 'json_schema',
      json_schema: {
        name: 'translation',
        strict: true,
        schema: {
          type: 'object',
          properties: { from: { type: 'string' }, pieces: { type: 'array', items: { type: 'string' }, minItems: pieces.length, maxItems: pieces.length } },
          required: ['from', 'pieces'],
          additionalProperties: false,
        },
      },
    },
    chat_template_kwargs: { enable_thinking: false },
    temperature: 0.2,
    max_completion_tokens: Math.min(8192, 400 + pieces.join('').length * 3),
  });
  const answer = answerOf(out) as { from?: unknown; pieces?: unknown } | null;
  if (!answer || !Array.isArray(answer.pieces) || answer.pieces.length !== pieces.length || !answer.pieces.every((p) => typeof p === 'string')) return null;
  const from = typeof answer.from === 'string' && LANGUAGE.test(answer.from.trim()) ? answer.from.trim() : 'und';
  // Blank pieces stay blank, whatever came back for them.
  return { from, pieces: answer.pieces.map((p: string, i) => (pieces[i].trim() ? p : pieces[i])) };
}

export interface BatchTranslateInput {
  cardId: string;
  pieces: string[];
}

/**
 * Translates a batch of entries in one conversational LLM call so whole-space translation is fast, context-aware,
 * and economical on Workers AI. Entries already in `to` come back as `same`.
 */
export async function translateBatchPieces(
  ai: AiBinding,
  items: BatchTranslateInput[],
  to: string,
): Promise<ServerBatchTranslationItem[] | null> {
  const target = `${languageName(to)} (${to})`;
  const payload = items.map((item, idx) => ({ id: idx, pieces: item.pieces }));
  const totalChars = items.reduce((sum, item) => sum + item.pieces.join('').length, 0);
  const out = await ai.run(TRANSLATE_MODEL, {
    messages: [
      {
        role: 'system',
        content:
          `You translate a batch of chat/note entries into ${target}, using neighboring entries as conversational context. ` +
          `You receive a JSON array of {"id": number, "pieces": string[]} items. ` +
          `Answer with JSON only: {"items": [{"id": number, "from": BCP 47 language code of the entry, "same": boolean (true if the entry is already in ${target} or has no translatable words), "pieces": string[]}]} in the exact same order. ` +
          `When "same" is true, return "pieces": []. When "same" is false, return the exact same number of pieces translated into ${target}. ` +
          'Keep line breaks, list markers, emoji, web addresses, numbers, #tags, @mentions and "•••" intact. ' +
          'An empty piece stays empty. Never add, merge, drop or explain pieces.',
      },
      { role: 'user', content: JSON.stringify(payload) },
    ],
    response_format: {
      type: 'json_schema',
      json_schema: {
        name: 'batch_translation',
        strict: true,
        schema: {
          type: 'object',
          properties: {
            items: {
              type: 'array',
              minItems: items.length,
              maxItems: items.length,
              items: {
                type: 'object',
                properties: {
                  id: { type: 'integer' },
                  from: { type: 'string' },
                  same: { type: 'boolean' },
                  pieces: { type: 'array', items: { type: 'string' } },
                },
                required: ['id', 'from', 'same', 'pieces'],
                additionalProperties: false,
              },
            },
          },
          required: ['items'],
          additionalProperties: false,
        },
      },
    },
    chat_template_kwargs: { enable_thinking: false },
    temperature: 0.2,
    max_completion_tokens: Math.min(8192, 500 + totalChars * 3),
  });
  const answer = answerOf(out) as { items?: unknown } | null;
  if (!answer || !Array.isArray(answer.items)) return null;
  const byId = new Map<number, { from?: unknown; same?: unknown; pieces?: unknown }>();
  for (const raw of answer.items) {
    if (!raw || typeof raw !== 'object') continue;
    const rec = raw as { id?: unknown; from?: unknown; same?: unknown; pieces?: unknown };
    if (typeof rec.id === 'number') byId.set(rec.id, rec);
  }
  const results: ServerBatchTranslationItem[] = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const got = byId.get(i);
    if (!got) {
      results.push({ cardId: item.cardId, kind: 'skipped' });
      continue;
    }
    const from = typeof got.from === 'string' && LANGUAGE.test(got.from.trim()) ? got.from.trim() : 'und';
    if (got.same === true || (from !== 'und' && sameLanguage(from, to))) {
      results.push({ cardId: item.cardId, kind: 'same', from });
      continue;
    }
    if (!Array.isArray(got.pieces) || got.pieces.length !== item.pieces.length || !got.pieces.every((p) => typeof p === 'string')) {
      results.push({ cardId: item.cardId, kind: 'skipped' });
      continue;
    }
    results.push({
      cardId: item.cardId,
      kind: 'done',
      from,
      to,
      pieces: got.pieces.map((p: string, idx) => (item.pieces[idx].trim() ? p : item.pieces[idx])),
    });
  }
  return results;
}

/** UTC's date for a moment, the day a translation counts towards. */
export const utcDay = (at: number) => new Date(at).toISOString().slice(0, 10);

/**
 * Counts one more translation for an account today, unless it has had `DAILY_TRANSLATIONS` already: false then.
 * One statement, so two at once can't both take the last one.
 */
async function countTranslation(db: Database, userId: string, day: string): Promise<boolean> {
  const row = await db
    .prepare(
      `INSERT INTO translation_counts (user_id, day, count) VALUES (?, ?, 1)
       ON CONFLICT (user_id, day) DO UPDATE SET count = count + 1 WHERE count < ?
       RETURNING count`,
    )
    .bind(userId, day, DAILY_TRANSLATIONS)
    .first<{ count: number }>();
  return !!row;
}

/**
 * `POST /translate {cardId, pieces, to, otherwise}` translates what an entry's bubble shows: into `to`, or into
 * `otherwise` when the entry is in `to` already. The entry has to be one this account can read, and not in an
 * encrypted vault, whose words never reach the server. Each account gets `DAILY_TRANSLATIONS` a day (UTC), after
 * which it's a 429 until tomorrow. Nothing of the words is kept.
 */
export function translateRoutes(app: Hono<AppEnv>, now: () => number) {
  app.post('/translate', async (c) => {
    const ai = c.env.AI;
    if (!ai) return c.json({ error: 'Translating isn’t set up on this server' }, 501);
    const body = await c.req.json<{ cardId?: unknown; pieces?: unknown; to?: unknown; otherwise?: unknown }>().catch(() => null);
    const { cardId, pieces, to, otherwise } = body ?? {};
    if (
      typeof cardId !== 'string' ||
      !Array.isArray(pieces) ||
      !pieces.length ||
      pieces.length > MAX_PIECES ||
      !pieces.every((p) => typeof p === 'string') ||
      typeof to !== 'string' ||
      !LANGUAGE.test(to) ||
      (otherwise !== undefined && (typeof otherwise !== 'string' || !LANGUAGE.test(otherwise)))
    ) {
      return c.json({ error: 'Invalid translation' }, 400);
    }
    if ((pieces as string[]).join('').length > MAX_CHARS) return c.json({ error: 'Too long to translate here' }, 413);
    if (!allows(await cardAccess(c.env.DB, c.get('user').id, cardId), 'read')) return c.json({ error: 'Card not found' }, 404);
    if (await inEncryptedVault(c.env.DB, cardId)) return c.json({ error: 'Entries in an encrypted space aren’t sent to the server' }, 403);
    if (!(await countTranslation(c.env.DB, c.get('user').id, utcDay(now())))) {
      return c.json({ error: `That’s ${DAILY_TRANSLATIONS} translations today, as many as a day has` }, 429);
    }

    const text = pieces as string[];
    let into = to;
    let done = await translatePieces(ai, text, into);
    if (done && sameLanguage(done.from, into)) {
      if (!otherwise || sameLanguage(otherwise, into)) return c.json<ServerTranslation>({ kind: 'same', from: done.from });
      into = otherwise;
      done = await translatePieces(ai, text, into);
    }
    if (!done) return c.json({ error: 'The translation didn’t come back whole' }, 502);
    return c.json<ServerTranslation>({ kind: 'done', from: done.from, to: into, pieces: done.pieces });
  });

  /**
   * `POST /translate/batch {to, items: [{cardId, pieces}]}` translates up to `MAX_BATCH_ITEMS` entries in one LLM call
   * for whole-space auto-translation. Each entry must be readable by this account and not in an encrypted vault.
   * Counts as 1 unit against `DAILY_TRANSLATIONS` so scrolling a chat stays fast and within quota.
   */
  app.post('/translate/batch', async (c) => {
    const ai = c.env.AI;
    if (!ai) return c.json({ error: 'Translating isn’t set up on this server' }, 501);
    const body = await c.req.json<{ to?: unknown; items?: unknown }>().catch(() => null);
    const { to, items } = body ?? {};
    if (typeof to !== 'string' || !LANGUAGE.test(to) || !Array.isArray(items) || !items.length || items.length > MAX_BATCH_ITEMS) {
      return c.json({ error: 'Invalid translation batch' }, 400);
    }
    const valid: BatchTranslateInput[] = [];
    const seen = new Set<string>();
    let totalChars = 0;
    for (const raw of items) {
      const it = raw as Partial<BatchTranslateInput> | null;
      if (
        !it ||
        typeof it.cardId !== 'string' ||
        !it.cardId ||
        seen.has(it.cardId) ||
        !Array.isArray(it.pieces) ||
        !it.pieces.length ||
        it.pieces.length > MAX_PIECES ||
        !it.pieces.every((p) => typeof p === 'string')
      ) {
        return c.json({ error: 'Invalid translation batch' }, 400);
      }
      seen.add(it.cardId);
      totalChars += it.pieces.join('').length;
      valid.push({ cardId: it.cardId, pieces: it.pieces });
    }
    if (totalChars > MAX_BATCH_CHARS) return c.json({ error: 'Too long to translate in one batch' }, 413);

    const userId = c.get('user').id;
    const placeholders = valid.map(() => '?').join(',');
    const { results: accessRows } = await c.env.DB.prepare(
      `SELECT c.id, (v.encryption IS NOT NULL) AS encrypted
       FROM cards c
       JOIN vaults v ON v.id = c.vault_id
       WHERE c.id IN (${placeholders})
         AND (c.vault_id IN (SELECT vault_id FROM vault_access WHERE user_id = ?)
           OR EXISTS (SELECT 1 FROM card_shares s WHERE s.card_id = c.id AND ${SHARED_WITH}))`,
    )
      .bind(...valid.map((item) => item.cardId), userId, userId, userId)
      .all<{ id: string; encrypted: number }>();
    const accessById = new Map(accessRows.map((r) => [r.id, r.encrypted !== 0]));
    const allowed: BatchTranslateInput[] = [];
    let anyEncrypted = false;
    for (const item of valid) {
      if (!accessById.has(item.cardId)) continue;
      if (accessById.get(item.cardId)) anyEncrypted = true;
      else allowed.push(item);
    }
    if (!allowed.length) {
      return c.json(
        { error: anyEncrypted ? 'Entries in an encrypted space aren’t sent to the server' : 'Card not found' },
        anyEncrypted ? 403 : 404,
      );
    }
    if (!(await countTranslation(c.env.DB, userId, utcDay(now())))) {
      return c.json({ error: `That’s ${DAILY_TRANSLATIONS} translations today, as many as a day has` }, 429);
    }

    const done = await translateBatchPieces(ai, allowed, to);
    if (!done) return c.json({ error: 'The translation didn’t come back whole' }, 502);
    const byId = new Map(done.map((r) => [r.cardId, r]));
    const results: ServerBatchTranslationItem[] = valid.map((item) => byId.get(item.cardId) ?? { cardId: item.cardId, kind: 'skipped' });
    return c.json<ServerBatchTranslation>({ results });
  });
}
