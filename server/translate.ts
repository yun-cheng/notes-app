import type { Hono } from 'hono';
import { parsePayload } from '../src/domain/payload';
import {
  extractCardTranslationPieces,
  isValidLanguageCode,
  matchesSkipLang,
  parseSkipLangsDraft,
  parseTranslateDraft,
  TRANSLATE_PREFS_KEY,
  translatedSnippet,
  validSentTranslation,
} from '../src/domain/translatePieces';
import type {
  ServerBatchTranslation,
  ServerBatchTranslationItem,
  ServerTranslation,
  SyncedTranslation,
  TranslateUsage,
  TranslationsResponse,
} from '../src/sync/protocol';
import { allows, cardAccess, SHARED_WITH } from './access';
import type { AppEnv, Bindings, Database } from './db';
import type { Written } from './versions';

/** Cloudflare's Workers AI, as a Worker reaches it through its `AI` binding: no key, the account's own. */
export interface AiBinding {
  run(model: string, input: unknown, options?: { websocket?: boolean }): Promise<unknown>;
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
const MAX_SYNC_LIMIT = 500;

/** Extracts canonical non-empty trimmed pieces for cache-persistence integrity validation. */
const nonEmptyTrimmed = (pieces: readonly string[]): string[] => pieces.map((p) => p.trim()).filter(Boolean);

/**
 * Verifies that client-supplied `pieces` match the card's canonical Page-1 pieces in D1 so read-only viewers or
 * multi-page/custom requests cannot poison or clobber shared `card_translations` rows.
 */
function matchesCardPayloadPieces(payload: string, pieces: readonly string[], cardId: string, vaultId: string, at: number): boolean {
  if (payload.startsWith('e1:')) return false;
  try {
    const parsed = parsePayload(payload);
    if (parsed.viewOnce) return false;
    const expected = extractCardTranslationPieces(
      {
        ...parsed,
        id: cardId,
        vaultId,
        updatedAt: 0,
        deleted: false,
        seq: 0,
      },
      undefined,
      at,
    );
    if (!expected) return false;
    const a = nonEmptyTrimmed(pieces);
    const b = nonEmptyTrimmed(expected);
    return a.length > 0 && a.length === b.length && a.every((v, i) => v === b[i]);
  } catch {
    return false;
  }
}

interface StoredTranslationRow {
  card_id: string;
  target_lang: string;
  source_text: string;
  from_lang: string;
  pieces: string;
  updated_at: number;
}

function parseStoredPieces(raw: string): string[] | null {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) && parsed.every((p) => typeof p === 'string') ? parsed : null;
  } catch {
    return null;
  }
}

function toSyncedTranslation(row: StoredTranslationRow): SyncedTranslation | null {
  const pieces = parseStoredPieces(row.pieces);
  if (!pieces) return null;
  return {
    cardId: row.card_id,
    source: row.source_text,
    from: row.from_lang,
    to: row.target_lang,
    pieces,
    updatedAt: row.updated_at,
  };
}

/** Saves durable translations into D1, guarded so encrypted, deleted, expired, or view-once cards can never persist plaintext even under a race. */
async function saveCardTranslations(
  db: Database,
  rows: { cardId: string; to: string; source: string; from: string; pieces: string[] }[],
  at: number,
): Promise<void> {
  if (!rows.length) return;
  await db.batch(
    rows.map((r, idx) =>
      db
        .prepare(
          `INSERT INTO card_translations (card_id, target_lang, source_text, from_lang, pieces, updated_at)
           SELECT ?1, ?2, ?3, ?4, ?5, ?6
           WHERE EXISTS (
             SELECT 1 FROM cards c JOIN vaults v ON v.id = c.vault_id
             WHERE c.id = ?1
               AND c.deleted = 0
               AND (c.expires_at IS NULL OR c.expires_at > ?7)
               AND (CASE WHEN substr(c.payload, 1, 1) = '{' AND json_valid(c.payload) THEN COALESCE(json_extract(c.payload, '$.viewOnce'), 0) = 0 ELSE 1 END)
               AND v.encryption IS NULL
               AND v.cloud_translate = 1
           )
           ON CONFLICT (card_id, target_lang) DO UPDATE SET
             source_text = excluded.source_text,
             from_lang = excluded.from_lang,
             pieces = excluded.pieces,
             updated_at = MAX(excluded.updated_at, card_translations.updated_at + 1)`,
        )
        .bind(r.cardId, r.to, r.source, r.from, JSON.stringify(r.pieces), at + idx, at),
    ),
  );
}

const base = (code: string) => code.toLowerCase().split('-')[0];
/** Canonicalizes bare `zh` to `zh-Hans` for D1 storage/lookup so single-entry and whole-space Chinese rows share hits. */
export const dbLang = (code: string): string => {
  const lower = code.trim().toLowerCase();
  if (lower === 'zh' || lower === 'zh-hans' || lower === 'zh-cn' || lower === 'zh-sg') return 'zh-Hans';
  if (lower === 'zh-hant' || lower === 'zh-tw' || lower === 'zh-hk' || lower === 'zh-mo') return 'zh-Hant';
  return code.trim();
};
/** Treats explicit Simplified (zh-Hans) vs Traditional (zh-Hant) as distinct while matching regional variants like en-US == en. */
export const sameLanguage = (a: string, b: string) => {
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

export function languageName(code: string): string {
  try {
    return new Intl.DisplayNames(['en'], { type: 'language' }).of(code) ?? code;
  } catch {
    return code;
  }
}

/** What the model answers, read from either shape Workers AI gives: a chat completion, or a bare `response`. */
export function answerOf(out: unknown): unknown {
  const o = out as { choices?: { message?: { content?: unknown } }[]; response?: unknown };
  const content = o?.choices?.[0]?.message?.content ?? o?.response;
  if (typeof content !== 'string') return content;
  try {
    return JSON.parse(content.trim().replace(/^```(?:json)?\s*|\s*```$/g, '').trim());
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
  const from = typeof answer.from === 'string' && isValidLanguageCode(answer.from.trim()) ? answer.from.trim() : 'und';
  // Reject blank outputs for non-empty source pieces so malformed model responses never blank out bubbles.
  for (let i = 0; i < pieces.length; i++) {
    if (pieces[i].trim() && !(answer.pieces[i] as string).trim()) return null;
  }
  // Blank pieces stay blank, whatever came back for them.
  return { from, pieces: (answer.pieces as string[]).map((p, i) => (pieces[i].trim() ? p : pieces[i])) };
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
  skipLangs: readonly string[] = [],
): Promise<ServerBatchTranslationItem[] | null> {
  const target = `${languageName(to)} (${to})`;
  const skipPrompt =
    skipLangs.length > 0
      ? ` Also set "same": true if the entry is written in any of these languages the user already reads: ${skipLangs.map((c) => `${languageName(c)} (${c})`).join(', ')}.`
      : '';
  // Strip blank pieces (e.g. empty note titles `""`) before sending to the LLM so the model never drops an empty slot
  // and causes a length mismatch; blank slots are restored at their exact original indices below.
  const prepared = items.map((item, idx) => {
    const nonEmptyIdx: number[] = [];
    const nonEmpty: string[] = [];
    item.pieces.forEach((p, i) => {
      if (p.trim()) {
        nonEmptyIdx.push(i);
        nonEmpty.push(p);
      }
    });
    return { idx, item, nonEmptyIdx, nonEmpty };
  });
  const active = prepared.filter((p) => p.nonEmpty.length > 0);
  if (!active.length) return items.map((item) => ({ cardId: item.cardId, kind: 'same', from: to }));

  const payload = active.map((p) => ({ id: p.idx, pieces: p.nonEmpty }));
  const totalChars = active.reduce((sum, p) => sum + p.nonEmpty.join('').length, 0);
  const out = await ai.run(TRANSLATE_MODEL, {
    messages: [
      {
        role: 'system',
        content:
          `You translate a batch of chat/note entries into ${target}, using neighboring entries as conversational context. ` +
          `You receive a JSON array of {"id": number, "pieces": string[]} items. ` +
          `Answer with JSON only: {"items": [{"id": number, "from": BCP 47 language code of the entry, "same": boolean (true if the entry is already in ${target} or has no translatable words), "pieces": string[]}]} in the exact same order.${skipPrompt} ` +
          `When "same" is true, return "pieces": []. When "same" is false, return the exact same number of pieces translated into ${target}. ` +
          'Keep line breaks, list markers, emoji, web addresses, numbers, #tags, @mentions and "•••" intact. ' +
          'Never add, merge, drop or explain pieces.',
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
              minItems: active.length,
              maxItems: active.length,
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
  for (const entry of prepared) {
    const { idx, item, nonEmptyIdx, nonEmpty } = entry;
    if (!nonEmpty.length) {
      results.push({ cardId: item.cardId, kind: 'same', from: to });
      continue;
    }
    const got = byId.get(idx);
    if (!got) {
      results.push({ cardId: item.cardId, kind: 'skipped' });
      continue;
    }
    const from = typeof got.from === 'string' && isValidLanguageCode(got.from.trim()) ? got.from.trim() : 'und';
    if (got.same === true || (from !== 'und' && (sameLanguage(from, to) || matchesSkipLang(from, skipLangs)))) {
      results.push({ cardId: item.cardId, kind: 'same', from });
      continue;
    }
    if (!Array.isArray(got.pieces) || !got.pieces.every((p) => typeof p === 'string')) {
      results.push({ cardId: item.cardId, kind: 'skipped' });
      continue;
    }
    let translatedNonEmpty: string[] | null = null;
    if (got.pieces.length === nonEmpty.length) {
      translatedNonEmpty = got.pieces as string[];
    } else if (nonEmpty.length === 1 && got.pieces.length > 0) {
      // Single-piece messages occasionally get split across lines by the model; rejoin rather than dropping the entry.
      translatedNonEmpty = [(got.pieces as string[]).join('\n')];
    } else if (got.pieces.length === item.pieces.length) {
      translatedNonEmpty = nonEmptyIdx.map((origI) => (got.pieces as string[])[origI]);
    }
    if (!translatedNonEmpty || translatedNonEmpty.some((p) => !p.trim())) {
      results.push({ cardId: item.cardId, kind: 'skipped' });
      continue;
    }
    const rebuilt = [...item.pieces];
    nonEmptyIdx.forEach((origI, k) => {
      rebuilt[origI] = translatedNonEmpty![k];
    });
    results.push({
      cardId: item.cardId,
      kind: 'done',
      from,
      to,
      pieces: rebuilt,
    });
  }
  return results;
}

/** UTC's date for a moment, the day a translation counts towards. */
export const utcDay = (at: number) => new Date(at).toISOString().slice(0, 10);

/** Emits a metadata-only structured telemetry log for translation traffic & cache hit ratio (zero message content). */
function logTranslateTelemetry(entry: {
  op: 'single' | 'batch' | 'text' | 'incoming';
  to: string;
  items: number;
  cacheHits: number;
  aiCalls: number;
  ms: number;
}): void {
  console.log(
    JSON.stringify({
      telemetry: 'translate',
      op: entry.op,
      to: entry.to,
      items: entry.items,
      cacheHits: entry.cacheHits,
      aiCalls: entry.aiCalls,
      ms: Math.max(0, Math.round(entry.ms)),
    }),
  );
}

/** Reads an account's server translation count for `day`. */
async function getTranslationCount(db: Database, userId: string, day: string): Promise<number> {
  const row = await db
    .prepare(`SELECT count FROM translation_counts WHERE user_id = ? AND day = ?`)
    .bind(userId, day)
    .first<{ count: number }>();
  return row?.count ?? 0;
}

/**
 * Counts one more translation for an account today, unless it has had `DAILY_TRANSLATIONS` already (`null` then).
 * One statement, so two at once can't both take the last one.
 */
async function countTranslation(db: Database, userId: string, day: string): Promise<number | null> {
  const row = await db
    .prepare(
      `INSERT INTO translation_counts (user_id, day, count) VALUES (?, ?, 1)
       ON CONFLICT (user_id, day) DO UPDATE SET count = count + 1 WHERE count < ?
       RETURNING count`,
    )
    .bind(userId, day, DAILY_TRANSLATIONS)
    .first<{ count: number }>();
  return row ? row.count : null;
}

/** Refunds one daily translation unit when Workers AI fails or returns malformed output. */
async function refundTranslation(db: Database, userId: string, day: string): Promise<void> {
  await db
    .prepare(`UPDATE translation_counts SET count = MAX(0, count - 1) WHERE user_id = ? AND day = ?`)
    .bind(userId, day)
    .run()
    .catch(() => undefined);
}

const usagePayload = (used: number, day: string): TranslateUsage => ({ used, limit: DAILY_TRANSLATIONS, day });

const encText = new TextEncoder();

/** Canonical non-empty text join used to sign & verify `/api/translate/text` Gemma 4 outputs across doc/bubble piece shapes. */
const canonicalSentText = (pieces: readonly string[]): string =>
  pieces
    .map((p) => p.trim())
    .filter(Boolean)
    .join('\n');

export function translateSigningSecret(env: Pick<Bindings, 'VAPID_PRIVATE_KEY' | 'GOOGLE_CLIENT_SECRET'>): string {
  return env.VAPID_PRIVATE_KEY || env.GOOGLE_CLIENT_SECRET || '';
}

async function signSentTranslation(
  secret: string,
  payload: { userId: string; to: string; from: string; sourcePieces: readonly string[]; translatedPieces: readonly string[] },
): Promise<string> {
  const key = await crypto.subtle.importKey('raw', encText.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const msg = JSON.stringify([
    'v1',
    payload.userId,
    dbLang(payload.to),
    payload.from,
    canonicalSentText(payload.sourcePieces),
    canonicalSentText(payload.translatedPieces),
  ]);
  const raw = new Uint8Array(await crypto.subtle.sign('HMAC', key, encText.encode(msg)));
  let bin = '';
  for (const b of raw) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function verifySentTranslationSig(
  secret: string,
  sig: string | undefined,
  payload: { userId: string; to: string; from: string; sourcePieces: readonly string[]; translatedPieces: readonly string[] },
): Promise<boolean> {
  if (!sig) return false;
  const expected = await signSentTranslation(secret, payload);
  if (sig.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < sig.length; i++) diff |= sig.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

/**
 * `POST /translate {cardId, pieces, to, otherwise}` translates what an entry's bubble shows: into `to`, or into
 * `otherwise` when the entry is in `to` already. The entry has to be one this account can read, and not in an
 * encrypted vault, whose words never reach the server. Durable translations are saved in `card_translations` so
 * repeat lookups across devices (or shared-space members) return instantly with zero AI calls or quota spent.
 */
export function translateRoutes(app: Hono<AppEnv>, now: () => number) {
  /** Reports this account's daily server translation usage & limit (UTC day). */
  app.get('/translate/usage', async (c) => {
    const day = utcDay(now());
    const used = await getTranslationCount(c.env.DB, c.get('user').id, day);
    return c.json<TranslateUsage>(usagePayload(used, day));
  });

  /** Lists durable saved translations readable by this account (for a single space or incrementally via `since`). */
  app.get('/translations', async (c) => {
    const userId = c.get('user').id;
    const vaultId = c.req.query('vault')?.trim() || undefined;
    const to = c.req.query('to')?.trim() || undefined;
    const rawSince = Number(c.req.query('since') ?? 0);
    const rawLimit = Number(c.req.query('limit') ?? MAX_SYNC_LIMIT);
    if (to && !isValidLanguageCode(to)) return c.json({ error: 'Invalid language' }, 400);
    if (!Number.isSafeInteger(rawSince) || rawSince < 0) return c.json({ error: 'Invalid cursor' }, 400);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(Math.floor(rawLimit), MAX_SYNC_LIMIT) : MAX_SYNC_LIMIT;
    const at = now();

    const where: string[] = [
      'v.encryption IS NULL',
      'v.cloud_translate = 1',
      'c.deleted = 0',
      '(c.expires_at IS NULL OR c.expires_at > ?)',
      `(CASE WHEN substr(c.payload, 1, 1) = '{' AND json_valid(c.payload) THEN COALESCE(json_extract(c.payload, '$.viewOnce'), 0) = 0 ELSE 1 END)`,
      `(c.vault_id IN (SELECT vault_id FROM vault_access WHERE user_id = ?) OR EXISTS (SELECT 1 FROM card_shares s WHERE s.card_id = c.id AND ${SHARED_WITH}))`,
    ];
    const args: unknown[] = [at, userId, userId, userId];

    if (vaultId) {
      where.push(
        `(c.vault_id = ? OR EXISTS (SELECT 1 FROM card_shares s WHERE s.card_id = c.id AND s.target_type = 'vault' AND s.target_id = ?))`,
      );
      args.push(vaultId, vaultId);
    } else {
      // Global startup sync must NEVER dump plaintext source_text or translations from PIN-locked or hidden spaces
      // onto disk/memory before the user unlocks them. Space-scoped loads (`?vault=...`) still fetch them after unlock.
      where.push(
        `v.lock != 'pin' AND v.hidden = 0 AND NOT EXISTS (SELECT 1 FROM vault_members m WHERE m.vault_id = v.id AND m.user_id = ? AND (m.pin_hash IS NOT NULL OR m.hidden = 1))`,
      );
      args.push(userId);
    }
    if (to) {
      where.push('t.target_lang = ?');
      args.push(dbLang(to));
    }
    if (rawSince > 0) {
      where.push('t.updated_at > ?');
      args.push(rawSince);
    }

    // Space-scoped initial loads fetch the newest translations first (bottom of chat); incremental `since` sync goes oldest-first.
    const newestFirst = !!vaultId && rawSince === 0;
    const dir = newestFirst ? 'DESC' : 'ASC';
    const { results } = await c.env.DB.prepare(
      `SELECT t.card_id, t.target_lang, t.source_text, t.from_lang, t.pieces, t.updated_at
       FROM card_translations t
       JOIN cards c ON c.id = t.card_id
       JOIN vaults v ON v.id = c.vault_id
       WHERE ${where.join(' AND ')}
       ORDER BY t.updated_at ${dir}, t.card_id ${dir}
       LIMIT ?`,
    )
      .bind(...args, limit + 1)
      .all<StoredTranslationRow>();

    const more = results.length > limit;
    const slice = results.slice(0, limit);
    const translations = slice.flatMap((row) => {
      const parsed = toSyncedTranslation(row);
      return parsed ? [parsed] : [];
    });
    const next = slice.length ? (newestFirst ? slice[0].updated_at : slice[slice.length - 1].updated_at) : rawSince;
    return c.json<TranslationsResponse>({ translations, next, more });
  });

  app.post('/translate', async (c) => {
    const body = await c.req.json<{ cardId?: unknown; pieces?: unknown; to?: unknown; otherwise?: unknown; vaultId?: unknown }>().catch(() => null);
    const { cardId, pieces, to, otherwise, vaultId } = body ?? {};
    if (
      typeof cardId !== 'string' ||
      !Array.isArray(pieces) ||
      !pieces.length ||
      pieces.length > MAX_PIECES ||
      !pieces.every((p) => typeof p === 'string') ||
      !isValidLanguageCode(to) ||
      (otherwise !== undefined && !isValidLanguageCode(otherwise)) ||
      (vaultId !== undefined && typeof vaultId !== 'string')
    ) {
      return c.json({ error: 'Invalid translation' }, 400);
    }
    if ((pieces as string[]).join('').length > MAX_CHARS) return c.json({ error: 'Too long to translate here' }, 413);
    const at = now();
    const userId = c.get('user').id;
    const hasCard = allows(await cardAccess(c.env.DB, userId, cardId), 'read');
    let canPersist = false;
    if (hasCard) {
      const cardVault = await c.env.DB.prepare(
        `SELECT c.vault_id, c.deleted, c.expires_at, (v.encryption IS NOT NULL) AS encrypted, v.cloud_translate, c.payload
         FROM cards c JOIN vaults v ON v.id = c.vault_id WHERE c.id = ?`,
      )
        .bind(cardId)
        .first<{ vault_id: string; deleted: number; expires_at: number | null; encrypted: number; cloud_translate: number; payload: string }>();
      if (!cardVault || cardVault.deleted !== 0 || (cardVault.expires_at != null && cardVault.expires_at <= at)) {
        return c.json({ error: 'Card not found' }, 404);
      }
      if (cardVault.encrypted) return c.json({ error: 'Entries in an encrypted space aren’t sent to the server' }, 403);
      if (cardVault.cloud_translate === 0) return c.json({ error: 'Cloud translation is turned off for this space' }, 403);
      if (!cardVault.payload.startsWith('e1:')) {
        try {
          const parsed = parsePayload(cardVault.payload);
          if (parsed.viewOnce) return c.json({ error: 'View-once entries aren’t sent to the server for translation' }, 403);
          if (typeof parsed.expiresAt === 'number' && parsed.expiresAt > 0 && parsed.expiresAt <= at) {
            return c.json({ error: 'Card not found' }, 404);
          }
        } catch {
          // Ignore unparseable payload.
        }
      }
      canPersist = matchesCardPayloadPieces(cardVault.payload, pieces as string[], cardId, cardVault.vault_id, at);
    } else if (vaultId) {
      // Validate the caller's vault FIRST so encrypted / cloud_translate=0 vaults return 403 uniformly
      // without leaking card existence via 404 vs 403, then reject any existing unreadable cardId with 404.
      const vaultRow = await c.env.DB.prepare(
        `SELECT (v.encryption IS NOT NULL) AS encrypted, v.cloud_translate
         FROM vaults v
         JOIN vault_access a ON a.vault_id = v.id AND a.user_id = ?
         WHERE v.id = ?`,
      )
        .bind(userId, vaultId)
        .first<{ encrypted: number; cloud_translate: number }>();
      if (!vaultRow) return c.json({ error: 'Card not found' }, 404);
      if (vaultRow.encrypted !== 0) return c.json({ error: 'Entries in an encrypted space aren’t sent to the server' }, 403);
      if (vaultRow.cloud_translate === 0) return c.json({ error: 'Cloud translation is turned off for this space' }, 403);
      const existingCard = await c.env.DB.prepare(`SELECT 1 AS yes FROM cards WHERE id = ?`).bind(cardId).first<{ yes: number }>();
      if (existingCard) return c.json({ error: 'Card not found' }, 404);
    } else {
      return c.json({ error: 'Card not found' }, 404);
    }

    const text = pieces as string[];
    const sourceText = text.join('\n');
    const storedTo = dbLang(to);
    const storedOtherwise = otherwise ? dbLang(otherwise) : undefined;
    // Check durable D1 translations first for synced cards: instant hit with zero AI calls and zero quota spent.
    if (hasCard) {
      const langs = storedOtherwise && !sameLanguage(storedOtherwise, storedTo) ? [storedTo, storedOtherwise] : [storedTo];
      const { results: savedRows } = await c.env.DB.prepare(
        `SELECT card_id, target_lang, source_text, from_lang, pieces, updated_at
         FROM card_translations
         WHERE card_id = ? AND source_text = ? AND target_lang IN (${langs.map(() => '?').join(',')})`,
      )
        .bind(cardId, sourceText, ...langs)
        .all<StoredTranslationRow>();
      const directHit = savedRows.find((r) => r.target_lang === storedTo);
      const fallbackHit = storedOtherwise ? savedRows.find((r) => r.target_lang === storedOtherwise && sameLanguage(r.from_lang, to)) : undefined;
      if (directHit) {
        const savedPieces = parseStoredPieces(directHit.pieces);
        if (savedPieces && savedPieces.length === text.length) {
          return c.json<ServerTranslation>({ kind: 'done', from: directHit.from_lang, to, pieces: savedPieces });
        }
        if (savedPieces && savedPieces.length === 0 && sameLanguage(directHit.from_lang, to) && (!otherwise || sameLanguage(otherwise, to))) {
          return c.json<ServerTranslation>({ kind: 'same', from: directHit.from_lang });
        }
      }
      if (fallbackHit) {
        const savedPieces = parseStoredPieces(fallbackHit.pieces);
        if (savedPieces && savedPieces.length === text.length) {
          return c.json<ServerTranslation>({ kind: 'done', from: fallbackHit.from_lang, to: otherwise ?? fallbackHit.target_lang, pieces: savedPieces });
        }
      }
    }

    const ai = c.env.AI;
    if (!ai) return c.json({ error: 'Translating isn’t set up on this server' }, 501);
    const day = utcDay(at);
    const used = await countTranslation(c.env.DB, userId, day);
    if (used === null) {
      return c.json(
        { error: `That’s ${DAILY_TRANSLATIONS} translations today, as many as a day has`, usage: usagePayload(DAILY_TRANSLATIONS, day) },
        429,
      );
    }
    const usage = usagePayload(used, day);

    let into = to;
    const t0 = Date.now();
    let aiCalls = 1;
    let done = await translatePieces(ai, text, into).catch(() => null);
    if (done && sameLanguage(done.from, into)) {
      if (!otherwise || sameLanguage(otherwise, into)) {
        if (hasCard && canPersist && done.from !== 'und') {
          await saveCardTranslations(c.env.DB, [{ cardId, to: dbLang(into), source: sourceText, from: done.from, pieces: [] }], at);
        }
        logTranslateTelemetry({ op: 'single', to: dbLang(into), items: 1, cacheHits: 0, aiCalls, ms: Date.now() - t0 });
        return c.json<ServerTranslation>({ kind: 'same', from: done.from, usage });
      }
      into = otherwise;
      aiCalls++;
      done = await translatePieces(ai, text, into).catch(() => null);
    }
    logTranslateTelemetry({ op: 'single', to: dbLang(into), items: 1, cacheHits: 0, aiCalls, ms: Date.now() - t0 });
    if (!done) {
      await refundTranslation(c.env.DB, userId, day);
      return c.json({ error: 'The translation didn’t come back whole' }, 502);
    }
    if (hasCard && canPersist) {
      await saveCardTranslations(c.env.DB, [{ cardId, to: dbLang(into), source: sourceText, from: done.from, pieces: done.pieces }], at);
    }
    return c.json<ServerTranslation>({ kind: 'done', from: done.from, to: into, pieces: done.pieces, usage });
  });

  /**
   * `POST /translate/batch {to, items: [{cardId, pieces}]}` translates up to `MAX_BATCH_ITEMS` entries in one LLM call
   * for whole-space auto-translation. Saved translations in `card_translations` return immediately without using AI
   * or quota; newly translated entries are persisted durably for all devices and shared-space members.
   */
  app.post('/translate/batch', async (c) => {
    const body = await c.req.json<{ to?: unknown; items?: unknown; vaultId?: unknown; skipLangs?: unknown }>().catch(() => null);
    const { to, items, vaultId, skipLangs: rawSkip } = body ?? {};
    if (
      !isValidLanguageCode(to) ||
      !Array.isArray(items) ||
      !items.length ||
      items.length > MAX_BATCH_ITEMS ||
      (vaultId !== undefined && typeof vaultId !== 'string') ||
      (rawSkip !== undefined && (!Array.isArray(rawSkip) || rawSkip.length > 30 || !rawSkip.every((s) => isValidLanguageCode(s))))
    ) {
      return c.json({ error: 'Invalid translation batch' }, 400);
    }
    const skipLangs = (rawSkip as string[] | undefined) ?? [];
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

    const at = now();
    const userId = c.get('user').id;
    const placeholders = valid.map(() => '?').join(',');
    const [cardRowsRes, vaultRow] = await Promise.all([
      c.env.DB.prepare(
        `SELECT c.id, c.vault_id, c.deleted, c.expires_at, (v.encryption IS NOT NULL) AS encrypted, v.cloud_translate, c.payload,
                (c.vault_id IN (SELECT vault_id FROM vault_access WHERE user_id = ?)
                 OR EXISTS (SELECT 1 FROM card_shares s WHERE s.card_id = c.id AND ${SHARED_WITH})) AS readable
         FROM cards c
         JOIN vaults v ON v.id = c.vault_id
         WHERE c.id IN (${placeholders})`,
      )
        .bind(userId, userId, userId, ...valid.map((item) => item.cardId))
        .all<{
          id: string;
          vault_id: string;
          deleted: number;
          expires_at: number | null;
          encrypted: number;
          cloud_translate: number;
          payload: string;
          readable: number;
        }>(),
      vaultId
        ? c.env.DB.prepare(
            `SELECT (v.encryption IS NOT NULL) AS encrypted, v.cloud_translate
             FROM vaults v
             JOIN vault_access a ON a.vault_id = v.id AND a.user_id = ?
             WHERE v.id = ?`,
          )
            .bind(userId, vaultId)
            .first<{ encrypted: number; cloud_translate: number }>()
        : Promise.resolve(null),
    ]);
    const cardById = new Map(
      cardRowsRes.results.map((r) => {
        let isViewOnce = false;
        let payloadExpired = false;
        if (!r.payload.startsWith('e1:')) {
          try {
            const parsed = parsePayload(r.payload);
            isViewOnce = !!parsed.viewOnce;
            payloadExpired = typeof parsed.expiresAt === 'number' && parsed.expiresAt > 0 && parsed.expiresAt <= at;
          } catch {
            // Ignore.
          }
        }
        return [
          r.id,
          {
            vaultId: r.vault_id,
            payload: r.payload,
            deleted: r.deleted !== 0,
            expired: (r.expires_at != null && r.expires_at <= at) || payloadExpired,
            encrypted: r.encrypted !== 0,
            cloudTranslate: r.cloud_translate !== 0,
            readable: r.readable !== 0,
            viewOnce: isViewOnce,
          },
        ];
      }),
    );
    const vaultAllowsUnsynced = !!vaultRow && vaultRow.encrypted === 0 && vaultRow.cloud_translate !== 0;
    const allowed: BatchTranslateInput[] = [];
    const syncedAllowedIds: string[] = [];
    const persistableIds = new Set<string>();
    let anyEncrypted = !!vaultRow && vaultRow.encrypted !== 0;
    let anyTranslateOff = !!vaultRow && vaultRow.encrypted === 0 && vaultRow.cloud_translate === 0;
    for (const item of valid) {
      const row = cardById.get(item.cardId);
      if (row && row.readable) {
        if (row.deleted || row.expired || row.viewOnce) continue;
        if (row.encrypted) anyEncrypted = true;
        else if (!row.cloudTranslate) anyTranslateOff = true;
        else {
          allowed.push(item);
          syncedAllowedIds.push(item.cardId);
          if (matchesCardPayloadPieces(row.payload, item.pieces, item.cardId, row.vaultId, at)) {
            persistableIds.add(item.cardId);
          }
        }
      } else if (vaultAllowsUnsynced) {
        // Card either exists only locally (not yet synced) or is unreadable to this user: treat both identically
        // without reading or writing D1 `card_translations` so victim card IDs can never be probed or poisoned.
        allowed.push(item);
      }
    }
    if (!allowed.length) {
      return c.json(
        { error: anyEncrypted ? 'Entries in an encrypted space aren’t sent to the server' : anyTranslateOff ? 'Cloud translation is turned off for this space' : 'Card not found' },
        anyEncrypted || anyTranslateOff ? 403 : 404,
      );
    }

    // Serve any synced readable entries already translated for this exact text + target language directly from D1 (0 AI calls, 0 quota).
    const storedTo = dbLang(to);
    const savedById = new Map<string, StoredTranslationRow>();
    if (syncedAllowedIds.length) {
      const allowedPlaceholders = syncedAllowedIds.map(() => '?').join(',');
      const { results: savedRows } = await c.env.DB.prepare(
        `SELECT card_id, target_lang, source_text, from_lang, pieces, updated_at
         FROM card_translations
         WHERE card_id IN (${allowedPlaceholders}) AND target_lang = ?`,
      )
        .bind(...syncedAllowedIds, storedTo)
        .all<StoredTranslationRow>();
      for (const r of savedRows) savedById.set(r.card_id, r);
    }

    const resolved = new Map<string, ServerBatchTranslationItem>();
    const missing: BatchTranslateInput[] = [];
    for (const item of allowed) {
      const hit = savedById.get(item.cardId);
      const savedPieces = hit && hit.source_text === item.pieces.join('\n') ? parseStoredPieces(hit.pieces) : null;
      if (hit && savedPieces && savedPieces.length === 0) {
        resolved.set(item.cardId, { cardId: item.cardId, kind: 'same', from: hit.from_lang });
      } else if (hit && savedPieces && savedPieces.length === item.pieces.length) {
        if (matchesSkipLang(hit.from_lang, skipLangs)) {
          resolved.set(item.cardId, { cardId: item.cardId, kind: 'same', from: hit.from_lang });
        } else {
          resolved.set(item.cardId, { cardId: item.cardId, kind: 'done', from: hit.from_lang, to, pieces: savedPieces });
        }
      } else {
        missing.push(item);
      }
    }

    const cacheHits = allowed.length - missing.length;
    let usage: TranslateUsage | undefined;
    if (missing.length) {
      const ai = c.env.AI;
      if (!ai) return c.json({ error: 'Translating isn’t set up on this server' }, 501);
      const day = utcDay(at);
      const used = await countTranslation(c.env.DB, userId, day);
      if (used === null) {
        return c.json(
          { error: `That’s ${DAILY_TRANSLATIONS} translations today, as many as a day has`, usage: usagePayload(DAILY_TRANSLATIONS, day) },
          429,
        );
      }
      usage = usagePayload(used, day);

      const t0 = Date.now();
      const done = await translateBatchPieces(ai, missing, to, skipLangs).catch(() => null);
      logTranslateTelemetry({ op: 'batch', to: storedTo, items: allowed.length, cacheHits, aiCalls: 1, ms: Date.now() - t0 });
      if (!done) {
        await refundTranslation(c.env.DB, userId, day);
        return c.json({ error: 'The translation didn’t come back whole' }, 502);
      }

      const sourceById = new Map(missing.map((m) => [m.cardId, m.pieces.join('\n')]));
      const toPersist: { cardId: string; to: string; source: string; from: string; pieces: string[] }[] = [];
      for (const r of done) {
        resolved.set(r.cardId, r);
        const source = sourceById.get(r.cardId);
        if (source === undefined || !persistableIds.has(r.cardId)) continue;
        if (r.kind === 'done') {
          toPersist.push({ cardId: r.cardId, to: storedTo, source, from: r.from, pieces: r.pieces });
        } else if (r.kind === 'same' && r.from !== 'und' && sameLanguage(r.from, to)) {
          // Persist truly-same-language detections (not personal skipLangs skips) so reloads & other devices make 0 AI calls.
          toPersist.push({ cardId: r.cardId, to: storedTo, source, from: r.from, pieces: [] });
        }
      }
      await saveCardTranslations(c.env.DB, toPersist, at);
    }

    const results: ServerBatchTranslationItem[] = valid.map((item) => resolved.get(item.cardId) ?? { cardId: item.cardId, kind: 'skipped' });
    return c.json<ServerBatchTranslation>({ results, ...(usage ? { usage } : {}) });
  });

  /**
   * `POST /translate/text {pieces, to}` translates unsaved composer text ("translate as you send").
   * Requires an authenticated session and counts against `DAILY_TRANSLATIONS`. Nothing is persisted in D1.
   */
  app.post('/translate/text', async (c) => {
    const ai = c.env.AI;
    if (!ai) return c.json({ error: 'Translating isn’t set up on this server' }, 501);
    const body = await c.req.json<{ pieces?: unknown; to?: unknown }>().catch(() => null);
    const { pieces, to } = body ?? {};
    if (
      !Array.isArray(pieces) ||
      !pieces.length ||
      pieces.length > MAX_PIECES ||
      !pieces.every((p) => typeof p === 'string') ||
      !isValidLanguageCode(to)
    ) {
      return c.json({ error: 'Invalid translation' }, 400);
    }
    if ((pieces as string[]).join('').length > MAX_CHARS) return c.json({ error: 'Too long to translate here' }, 413);
    const userId = c.get('user').id;
    const day = utcDay(now());
    const used = await countTranslation(c.env.DB, userId, day);
    if (used === null) {
      return c.json(
        { error: `That’s ${DAILY_TRANSLATIONS} translations today, as many as a day has`, usage: usagePayload(DAILY_TRANSLATIONS, day) },
        429,
      );
    }
    const usage = usagePayload(used, day);

    const text = pieces as string[];
    const t0 = Date.now();
    const done = await translatePieces(ai, text, to).catch(() => null);
    logTranslateTelemetry({ op: 'text', to: dbLang(to), items: 1, cacheHits: 0, aiCalls: 1, ms: Date.now() - t0 });
    if (!done) {
      await refundTranslation(c.env.DB, userId, day);
      return c.json({ error: 'The translation didn’t come back whole' }, 502);
    }
    if (sameLanguage(done.from, to)) return c.json<ServerTranslation>({ kind: 'same', from: done.from, usage });
    const secret = translateSigningSecret(c.env);
    const sig = secret
      ? await signSentTranslation(secret, {
          userId,
          to,
          from: done.from,
          sourcePieces: text,
          translatedPieces: done.pieces,
        })
      : undefined;
    return c.json<ServerTranslation>({ kind: 'done', from: done.from, to, pieces: done.pieces, usage, ...(sig ? { sig } : {}) });
  });
}

export interface IncomingTranslation {
  from: string;
  to: string;
  pieces: string[];
  snippet: string;
}

const MAX_INCOMING_AGE_MS = 24 * 60 * 60_000;

/**
 * Eagerly translates fresh incoming cards for non-encrypted spaces where at least one other member
 * (`user_id != senderId`) has whole-space translation turned on (`drafts` `kind = 'translate'`).
 * Persists results to `card_translations` so recipients see translations instantly on open, and returns
 * a lookup map (`${cardId}:${dbLang(to)}`) for push notifications. Skips solo/pushing-device vaults so
 * live Telegram messages translated on the pushing device don't trigger a duplicate AI call.
 */
export async function autoTranslateIncomingCards(
  db: Database,
  ai: AiBinding | undefined,
  senderId: string,
  written: readonly Written[],
  now: number,
  signingSecret = '',
): Promise<Map<string, IncomingTranslation>> {
  const out = new Map<string, IncomingTranslation>();
  const fresh = written
    .filter(
      (w) =>
        !w.previous &&
        !w.record.deleted &&
        !(w.record.expires_at != null && w.record.expires_at <= now) &&
        !w.record.payload.startsWith('e1:') &&
        now - w.record.updated_at <= MAX_INCOMING_AGE_MS,
    )
    .slice(0, MAX_BATCH_ITEMS);
  if (!fresh.length) return out;

  // Persist any valid client-supplied `sentTranslation` straight into D1 `card_translations` (0 AI calls, 0 quota)
  // so every other device and shared-space member reading in that language reuses it immediately.
  const cardsByVault = new Map<string, BatchTranslateInput[]>();
  const sentToPersist: { cardId: string; to: string; source: string; from: string; pieces: string[] }[] = [];
  for (const w of fresh) {
    let pieces: string[] | null = null;
    let card: ReturnType<typeof parsePayload>;
    try {
      card = parsePayload(w.record.payload);
      if (card.viewOnce) continue;
      if (typeof card.expiresAt === 'number' && card.expiresAt > 0 && card.expiresAt <= now) continue;
      pieces = extractCardTranslationPieces(
        {
          ...card,
          id: w.record.id,
          vaultId: w.record.vault_id,
          updatedAt: w.record.updated_at,
          deleted: false,
          seq: w.record.seq,
        },
        undefined,
        now,
      );
    } catch {
      continue;
    }
    if (!pieces || pieces.length > MAX_PIECES || pieces.join('').length > MAX_CHARS) continue;
    const list = cardsByVault.get(w.record.vault_id) ?? [];
    list.push({ cardId: w.record.id, pieces });
    cardsByVault.set(w.record.vault_id, list);

    // Only persist Gemma 4 (`via === 'server'`) sentTranslations into D1 `card_translations` so shared
    // server translations are always Gemma 4; when a server secret is configured, require a valid HMAC `sig`.
    const sentTr = validSentTranslation(card.sentTranslation, pieces, MAX_CHARS);
    const trustedSent =
      sentTr &&
      sentTr.via === 'server' &&
      (!signingSecret ||
        (await verifySentTranslationSig(signingSecret, sentTr.sig, {
          userId: senderId,
          to: sentTr.to,
          from: sentTr.from,
          sourcePieces: pieces,
          translatedPieces: sentTr.pieces,
        })));
    if (sentTr && trustedSent) {
      const storedTo = dbLang(sentTr.to);
      sentToPersist.push({ cardId: w.record.id, to: storedTo, source: sentTr.source, from: sentTr.from, pieces: sentTr.pieces });
      out.set(`${w.record.id}:${storedTo}`, {
        from: sentTr.from,
        to: sentTr.to,
        pieces: sentTr.pieces,
        snippet: translatedSnippet(sentTr.pieces),
      });
    }
  }
  if (sentToPersist.length) {
    await saveCardTranslations(db, sentToPersist, now);
  }
  if (!ai || !cardsByVault.size) return out;

  const vaultIds = [...cardsByVault.keys()];
  const { results: prefRows } = await db
    .prepare(
      `SELECT d.user_id, d.key AS vault_id, d.body, p.body AS prefs_body
       FROM drafts d
       JOIN vault_access a ON a.vault_id = d.key AND a.user_id = d.user_id
       JOIN vaults v ON v.id = d.key AND v.encryption IS NULL AND v.cloud_translate = 1
       LEFT JOIN drafts p ON p.user_id = d.user_id AND p.kind = 'translate' AND p.key = ?
       WHERE d.kind = 'translate' AND d.body IS NOT NULL AND d.user_id != ? AND d.key IN (SELECT value FROM json_each(?))`,
    )
    .bind(TRANSLATE_PREFS_KEY, senderId, JSON.stringify(vaultIds))
    .all<{ user_id: string; vault_id: string; body: string; prefs_body: string | null }>();

  if (!prefRows.length) return out;

  // Group subscribing users per (vaultId, targetLang).
  const subsByVaultLang = new Map<string, { vaultId: string; to: string; storedTo: string; users: { userId: string; skipLangs: string[] }[] }>();
  for (const row of prefRows) {
    const parsed = parseTranslateDraft(row.body);
    if (!parsed) continue;
    const storedTo = dbLang(parsed.to);
    const key = `${row.vault_id}\0${storedTo}`;
    const bucket = subsByVaultLang.get(key) ?? { vaultId: row.vault_id, to: parsed.to, storedTo, users: [] };
    bucket.users.push({ userId: row.user_id, skipLangs: parseSkipLangsDraft(row.prefs_body) });
    subsByVaultLang.set(key, bucket);
  }
  if (!subsByVaultLang.size) return out;

  const day = utcDay(now);
  for (const { vaultId, to, storedTo, users } of subsByVaultLang.values()) {
    const items = cardsByVault.get(vaultId);
    if (!items?.length) continue;

    // Check D1 cache first (0 AI calls, 0 quota).
    const placeholders = items.map(() => '?').join(',');
    const { results: savedRows } = await db
      .prepare(
        `SELECT card_id, target_lang, source_text, from_lang, pieces, updated_at
         FROM card_translations
         WHERE card_id IN (${placeholders}) AND target_lang = ?`,
      )
      .bind(...items.map((i) => i.cardId), storedTo)
      .all<StoredTranslationRow>();
    const savedById = new Map(savedRows.map((r) => [r.card_id, r]));

    const missing: BatchTranslateInput[] = [];
    let missingChars = 0;
    for (const item of items) {
      const hit = savedById.get(item.cardId);
      const savedPieces = hit && hit.source_text === item.pieces.join('\n') ? parseStoredPieces(hit.pieces) : null;
      if (hit && savedPieces && savedPieces.length === 0) {
        continue;
      }
      if (hit && savedPieces && savedPieces.length === item.pieces.length) {
        out.set(`${item.cardId}:${storedTo}`, {
          from: hit.from_lang,
          to,
          pieces: savedPieces,
          snippet: translatedSnippet(savedPieces),
        });
      } else {
        const len = item.pieces.join('').length;
        if (missing.length > 0 && missingChars + len > MAX_BATCH_CHARS) continue;
        missing.push(item);
        missingChars += len;
      }
    }

    if (!missing.length) continue;

    // Claim quota from any subscriber who still has daily budget left.
    let billedUser: string | null = null;
    for (const u of users) {
      if ((await countTranslation(db, u.userId, day)) !== null) {
        billedUser = u.userId;
        break;
      }
    }
    if (!billedUser) continue;

    // Only skip a language at LLM time if EVERY subscriber for this (vault, targetLang) skips it;
    // per-recipient notifications still filter against each recipient's own skipLangs.
    const commonSkip = users.length
      ? users[0].skipLangs.filter((code) => users.every((u) => matchesSkipLang(code, u.skipLangs)))
      : [];

    const t0 = Date.now();
    const done = await translateBatchPieces(ai, missing, to, commonSkip).catch(() => null);
    logTranslateTelemetry({ op: 'incoming', to: storedTo, items: items.length, cacheHits: items.length - missing.length, aiCalls: 1, ms: Date.now() - t0 });
    if (!done) {
      await refundTranslation(db, billedUser, day);
      continue;
    }

    const sourceById = new Map(missing.map((m) => [m.cardId, m.pieces.join('\n')]));
    const toPersist: { cardId: string; to: string; source: string; from: string; pieces: string[] }[] = [];
    for (const r of done) {
      const source = sourceById.get(r.cardId);
      if (r.kind === 'same' && source !== undefined && r.from !== 'und' && sameLanguage(r.from, to)) {
        toPersist.push({ cardId: r.cardId, to: storedTo, source, from: r.from, pieces: [] });
        continue;
      }
      if (r.kind !== 'done') continue;
      if (source !== undefined) toPersist.push({ cardId: r.cardId, to: storedTo, source, from: r.from, pieces: r.pieces });
      out.set(`${r.cardId}:${storedTo}`, {
        from: r.from,
        to,
        pieces: r.pieces,
        snippet: translatedSnippet(r.pieces),
      });
    }
    await saveCardTranslations(db, toPersist, now);
  }

  return out;
}

/** Translates a single short comment snippet for push notifications when recipients have space translation enabled. */
export async function translateIncomingSnippet(
  db: Database,
  ai: AiBinding | undefined,
  userIds: readonly string[],
  text: string,
  to: string,
  now: number,
  vaultId?: string,
): Promise<{ from: string; text: string } | null> {
  if (!ai || !text.trim() || text.length > MAX_CHARS || !isValidLanguageCode(to)) return null;
  if (vaultId) {
    const allowed = await db
      .prepare(`SELECT 1 AS ok FROM vaults WHERE id = ? AND encryption IS NULL AND cloud_translate = 1`)
      .bind(vaultId)
      .first<{ ok: number }>();
    if (!allowed) return null;
  }
  const day = utcDay(now);
  let billedUser: string | null = null;
  for (const uid of userIds) {
    if ((await countTranslation(db, uid, day)) !== null) {
      billedUser = uid;
      break;
    }
  }
  if (!billedUser) return null;
  const done = await translatePieces(ai, [text], to).catch(() => null);
  if (!done) {
    await refundTranslation(db, billedUser, day);
    return null;
  }
  if (sameLanguage(done.from, to)) return null;
  return { from: done.from, text: done.pieces[0].replace(/\s+/g, ' ').trim().slice(0, 140) };
}
