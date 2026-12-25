import type { Hono } from 'hono';
import { toBase64 } from '../src/domain/base64';
import { cleanLabels, parseVisionResponse, quantizeEmbedding, visionSearchText } from '../src/domain/photoVision';
import { writableVault } from './access';
import type { AppEnv, Database } from './db';
import { readBoundedBody } from './photos';
import { PHOTOS_CHANGED, photosVersion } from './photoVersions';
import { utcDay, type AiBinding } from './translate';

/**
 * Vision model used to index photos for search (things, scenes, and visible text / OCR) on Cloudflare Workers AI.
 * Runs only on non-encrypted spaces; results are stored in `photo_vision` and synced to devices for instant offline search.
 */
export const VISION_MODEL = '@cf/google/gemma-4-26b-a4b-it';

/** Multilingual embedding model (1024-dim, 100+ languages) powering fuzzy / natural-language semantic photo search. */
export const EMBED_MODEL = '@cf/baai/bge-m3';

/** Daily cap per account (UTC day) so automatic & backfill indexing stays safely within Cloudflare's free Neuron pool. */
export const DAILY_VISION_PHOTOS = 200;

/** How many searches an account can have turned into an embedding a day: far more than anyone types, a cap on the cost. */
export const DAILY_SEARCHES = 1000;

/** Maximum image payload accepted for vision indexing (client downscales to <= 768px JPEG, usually 40–120 KB). */
export const MAX_VISION_BYTES = 1.5 * 1024 * 1024;

const PROMPT =
  'Analyze this photo for personal photo-library search. Reply with valid JSON only, no markdown, matching this exact shape:\n' +
  '{"summary":"one concise sentence describing the scene and main subjects","labels":["5 to 12 short searchable keywords: objects, setting, food, animals, colors, activities, and document type like receipt/whiteboard/menu/screenshot/sign if applicable"],"ocr":"all clearly visible text transcribed verbatim preserving original language, or empty string if none"}';

export interface VisionRow {
  photo_id: string;
  vault_id: string;
  summary: string;
  labels: string[];
  ocr: string;
  embedding?: string;
  updated_at: number;
}

interface RawVisionRow {
  photo_id: string;
  vault_id: string;
  summary: string;
  labels: string;
  ocr: string;
  embedding?: string | null;
  updated_at: number;
}

/** Detects JPEG, PNG, or WebP from magic bytes and returns its MIME type, or null for unsupported bytes. */
export function imageMime(bytes: Uint8Array): 'image/jpeg' | 'image/png' | 'image/webp' | null {
  if (bytes.length < 12) return null;
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp';
  }
  return null;
}

function toVisionRow(r: RawVisionRow): VisionRow {
  let labels: string[] = [];
  try {
    labels = cleanLabels(JSON.parse(r.labels));
  } catch {
    labels = [];
  }
  return {
    photo_id: r.photo_id,
    vault_id: r.vault_id,
    summary: r.summary,
    labels,
    ocr: r.ocr,
    ...(r.embedding ? { embedding: r.embedding } : {}),
    updated_at: r.updated_at,
  };
}

/** Runs BGE-M3 on Workers AI and returns a compact base64 Int8 embedding, or null if unavailable/failed. */
async function embedText(ai: AiBinding | undefined, text: string): Promise<string | null> {
  const clean = text.trim().slice(0, 1200);
  if (!ai || !clean) return null;
  try {
    const out = (await ai.run(EMBED_MODEL, { text: [clean] })) as { data?: unknown };
    const vec = Array.isArray(out?.data) && Array.isArray(out.data[0]) ? (out.data[0] as number[]) : null;
    return vec ? quantizeEmbedding(vec) : null;
  } catch {
    return null;
  }
}

/** Embeds a short search query using the account's daily semantic-search quota; returns null if unavailable or capped. */
export async function embedSearchQuery(db: Database, ai: AiBinding | undefined, userId: string, text: string, at: number): Promise<string | null> {
  const clean = text.trim();
  if (!ai || !clean || clean.length > 300) return null;
  if (!(await countOne(db, userId, `${utcDay(at)} search`, DAILY_SEARCHES))) return null;
  return embedText(ai, clean);
}

/** Counts one more for `userId` on `day` unless that would be past `most`. Searches are counted under "<day> search". */
async function countOne(db: Database, userId: string, day: string, most: number): Promise<boolean> {
  const row = await db
    .prepare(
      `INSERT INTO vision_counts (user_id, day, count) VALUES (?, ?, 1)
       ON CONFLICT (user_id, day) DO UPDATE SET count = count + 1 WHERE count < ?
       RETURNING count`,
    )
    .bind(userId, day, most)
    .first<{ count: number }>();
  return !!row;
}

const BASE_PHOTO_ID_SQL = (col: string) =>
  `CASE
    WHEN ${col} LIKE '%-original' THEN substr(${col}, 1, length(${col}) - 9)
    WHEN ${col} LIKE '%-poster' THEN substr(${col}, 1, length(${col}) - 7)
    WHEN ${col} LIKE '%-motion' THEN substr(${col}, 1, length(${col}) - 7)
    ELSE ${col}
  END`;

const CARD_AUTO_DELETE_EXPIRED_SQL = (nowParam: string) => `(
  COALESCE(json_extract(v.chat_settings, '$.autoDeleteSeconds'), 0) > 0
  AND EXISTS (
    SELECT 1 FROM cards c
    WHERE c.vault_id = v.id
      AND substr(c.payload, 1, 1) = '{' AND json_valid(c.payload)
      AND COALESCE(json_extract(c.payload, '$.type'), '') != 'tag'
      AND COALESCE(json_extract(c.payload, '$.pinnedAt'), 0) = 0
      AND COALESCE(json_extract(c.payload, '$.archived'), 0) = 0
      AND COALESCE(json_extract(c.payload, '$.template'), 0) = 0
      AND json_extract(c.payload, '$.service') IS NULL
      AND json_extract(c.payload, '$.createdAt') IS NOT NULL
      AND (json_extract(c.payload, '$.createdAt') + json_extract(v.chat_settings, '$.autoDeleteSeconds') * 1000) <= ${nowParam}
      AND (instr(c.payload, pv.photo_id) > 0 OR instr(c.payload, ${BASE_PHOTO_ID_SQL('pv.photo_id')}) > 0)
  )
)`;

const photoBaseId = (id: string) => id.replace(/-(?:original|poster|motion)$/, '');

/**
 * Splits ephemeral checks into targeted partial-index probes (`idx_cards_vault_expires`, `idx_cards_vault_view_once`,
 * `idx_cards_vault_json_expires`) plus an `autoDeleteSeconds`-gated fallback so normal spaces with 0 ephemeral cards
 * touch 0 card rows instead of running an O(P*C) vault-wide `instr(payload)` scan.
 */
const NOT_EPHEMERAL_VISION = `(
  NOT EXISTS (
    SELECT 1 FROM cards c
    WHERE c.vault_id = pv.vault_id AND c.expires_at IS NOT NULL AND c.expires_at <= ?2
      AND (instr(c.payload, pv.photo_id) > 0 OR instr(c.payload, ${BASE_PHOTO_ID_SQL('pv.photo_id')}) > 0)
  )
  AND NOT EXISTS (
    SELECT 1 FROM cards c
    WHERE c.vault_id = pv.vault_id
      AND substr(c.payload, 1, 1) = '{' AND json_valid(c.payload)
      AND COALESCE(json_extract(c.payload, '$.viewOnce'), 0) != 0
      AND (instr(c.payload, pv.photo_id) > 0 OR instr(c.payload, ${BASE_PHOTO_ID_SQL('pv.photo_id')}) > 0)
  )
  AND NOT EXISTS (
    SELECT 1 FROM cards c
    WHERE c.vault_id = pv.vault_id
      AND substr(c.payload, 1, 1) = '{' AND json_valid(c.payload)
      AND json_extract(c.payload, '$.expiresAt') IS NOT NULL
      AND json_extract(c.payload, '$.expiresAt') > 0 AND json_extract(c.payload, '$.expiresAt') <= ?2
      AND (instr(c.payload, pv.photo_id) > 0 OR instr(c.payload, ${BASE_PHOTO_ID_SQL('pv.photo_id')}) > 0)
  )
  AND NOT ${CARD_AUTO_DELETE_EXPIRED_SQL('?2')}
)`;

const EPHEMERAL_PHOTO_CHECK_SQL = (vaultExpr: string, idParam: string, baseParam: string, nowParam: string) => `(
  EXISTS (
    SELECT 1 FROM cards c
    WHERE c.vault_id = ${vaultExpr} AND c.expires_at IS NOT NULL AND c.expires_at <= ${nowParam}
      AND (instr(c.payload, ${idParam}) > 0 OR instr(c.payload, ${baseParam}) > 0)
  )
  OR EXISTS (
    SELECT 1 FROM cards c
    WHERE c.vault_id = ${vaultExpr}
      AND substr(c.payload, 1, 1) = '{' AND json_valid(c.payload)
      AND COALESCE(json_extract(c.payload, '$.viewOnce'), 0) != 0
      AND (instr(c.payload, ${idParam}) > 0 OR instr(c.payload, ${baseParam}) > 0)
  )
  OR EXISTS (
    SELECT 1 FROM cards c
    WHERE c.vault_id = ${vaultExpr}
      AND substr(c.payload, 1, 1) = '{' AND json_valid(c.payload)
      AND json_extract(c.payload, '$.expiresAt') IS NOT NULL
      AND json_extract(c.payload, '$.expiresAt') > 0 AND json_extract(c.payload, '$.expiresAt') <= ${nowParam}
      AND (instr(c.payload, ${idParam}) > 0 OR instr(c.payload, ${baseParam}) > 0)
  )
  OR (
    COALESCE(json_extract(v.chat_settings, '$.autoDeleteSeconds'), 0) > 0
    AND EXISTS (
      SELECT 1 FROM cards c
      WHERE c.vault_id = ${vaultExpr}
        AND substr(c.payload, 1, 1) = '{' AND json_valid(c.payload)
        AND COALESCE(json_extract(c.payload, '$.type'), '') != 'tag'
        AND COALESCE(json_extract(c.payload, '$.pinnedAt'), 0) = 0
        AND COALESCE(json_extract(c.payload, '$.archived'), 0) = 0
        AND COALESCE(json_extract(c.payload, '$.template'), 0) = 0
        AND json_extract(c.payload, '$.service') IS NULL
        AND json_extract(c.payload, '$.createdAt') IS NOT NULL
        AND (json_extract(c.payload, '$.createdAt') + json_extract(v.chat_settings, '$.autoDeleteSeconds') * 1000) <= ${nowParam}
        AND (instr(c.payload, ${idParam}) > 0 OR instr(c.payload, ${baseParam}) > 0)
    )
  )
)`;

const VISIBLE = `FROM photo_vision pv JOIN vault_access a ON a.vault_id = pv.vault_id AND a.user_id = ?1
  JOIN vaults v ON v.id = pv.vault_id
  WHERE v.encryption IS NULL AND v.photo_ocr = 1 AND ${NOT_EPHEMERAL_VISION}`;

/** The photo vision rows `userId` may read, in non-encrypted spaces with photo OCR enabled: those changed since `since`. */
export async function visibleVision(db: Database, userId: string, since = 0, at = Date.now()): Promise<VisionRow[]> {
  const { results } = await db
    .prepare(
      `SELECT pv.photo_id, pv.vault_id, pv.summary, pv.labels, pv.ocr, pv.embedding, pv.updated_at ${VISIBLE} AND pv.updated_at >= ?3`,
    )
    .bind(userId, at, since)
    .all<RawVisionRow>();
  return results.map(toVisionRow);
}

export function photoVisionRoutes(app: Hono<AppEnv>, now: () => number) {
  /**
   * With `since`, only what changed from then on, and how many there are in all (`count`), so a device asks for the
   * whole index, megabytes of it, only when its own no longer adds up: a photo deleted, or a space joined or left.
   * With the `version` it was last given, only `unchanged` when there's nothing new since (`photosVersion`).
   */
  app.get('/photo-vision', async (c) => {
    const userId = c.get('user').id;
    const version = await photosVersion(c.env.DB, 'vision', userId);
    if (c.req.query('version') === version) return c.json({ unchanged: true, version });
    const since = Number(c.req.query('since')) || 0;
    const at = now();
    if (since <= 0) {
      const items = await visibleVision(c.env.DB, userId, 0, at);
      return c.json({ items, count: items.length, version });
    }
    const [total, items] = await Promise.all([
      c.env.DB.prepare(`SELECT count(*) AS n ${VISIBLE}`).bind(userId, at).first<{ n: number }>(),
      visibleVision(c.env.DB, userId, since, at),
    ]);
    return c.json({ items, count: total?.n ?? 0, version });
  });

  /**
   * `POST /photo-vision/embed` turns a short search query into a quantized BGE-M3 embedding so the client can score
   * semantic similarity locally across all synced photo embeddings (supports synonyms and cross-lingual queries).
   */
  app.post('/photo-vision/embed', async (c) => {
    const ai = c.env.AI;
    if (!ai) return c.json({ error: 'Semantic photo search isn’t set up on this server' }, 501);
    const body = await c.req.json<{ text?: unknown }>().catch(() => null);
    const text = typeof body?.text === 'string' ? body.text.trim() : '';
    if (!text || text.length > 300) return c.json({ error: 'Invalid query' }, 400);
    if (!(await countOne(c.env.DB, c.get('user').id, `${utcDay(now())} search`, DAILY_SEARCHES))) return c.json({ error: 'Too many searches today' }, 429);
    const embedding = await embedText(ai, text);
    if (!embedding) return c.json({ error: 'Could not embed search query' }, 502);
    return c.json({ embedding });
  });

  /**
   * `POST /photo-vision/:id?vault=<vaultId>[&force=1]` analyzes a resized JPEG/PNG/WebP copy of a photo in a writable,
   * non-encrypted space using Workers AI, stores `{ summary, labels, ocr, embedding }` in `photo_vision`, and returns it.
   * Returns an existing cached entry without spending vision quota unless `force=1` (backfilling a missing embedding if needed).
   */
  app.post('/photo-vision/:id', async (c) => {
    const userId = c.get('user').id;
    const id = c.req.param('id');
    if (!/^[\w-]{6,80}$/.test(id)) return c.json({ error: 'Invalid photo ID' }, 400);
    const vaultId = c.req.query('vault') ?? '';
    const vault = await writableVault(c.env.DB, vaultId, userId);
    if (!vault) return c.json({ error: 'Space not found' }, 404);
    if (vault.encrypted) return c.json({ error: 'Photos in an encrypted space aren’t sent to the server' }, 403);
    if (!vault.photoOcr) return c.json({ error: 'Photo search & OCR is turned off for this space' }, 403);
    // A photo already stored or indexed in another space (or sealed) can never be re-indexed under a different space,
    // preventing cross-space vision hijacking and bypassing photo_ocr = 0 / encryption rules.
    const elsewhere = await c.env.DB.prepare(
      `SELECT 1 AS yes FROM (
         SELECT vault_id, sealed FROM attachments WHERE id = ?
         UNION ALL
         SELECT vault_id, 0 FROM photo_vision WHERE photo_id = ?
       ) WHERE sealed = 1 OR vault_id != ?`,
    )
      .bind(id, id, vaultId)
      .first();
    if (elsewhere) return c.json({ error: 'Photo not found' }, 404);
    const at = now();
    const baseId = photoBaseId(id);
    const blockedEphemeral = await c.env.DB.prepare(
      `SELECT 1 AS yes FROM vaults v
       WHERE v.id = ?1 AND ${EPHEMERAL_PHOTO_CHECK_SQL('v.id', '?2', '?3', '?4')}
       LIMIT 1`,
    )
      .bind(vaultId, id, baseId, at)
      .first<{ yes: number }>();
    if (blockedEphemeral) {
      return c.json({ error: 'View-once and expired photos aren’t indexed for search' }, 403);
    }

    const force = c.req.query('force') === '1';
    if (!force) {
      const existing = await c.env.DB
        .prepare(`SELECT photo_id, vault_id, summary, labels, ocr, embedding, updated_at FROM photo_vision WHERE photo_id = ? AND vault_id = ?`)
        .bind(id, vaultId)
        .first<RawVisionRow>();
      if (existing) {
        const row = toVisionRow(existing);
        if (!row.embedding && c.env.AI) {
          const emb = await embedText(c.env.AI, visionSearchText(row));
          if (emb) {
            await c.env.DB.batch([
              c.env.DB.prepare(PHOTOS_CHANGED('vision', `SELECT vault_id FROM photo_vision WHERE photo_id = ?`)).bind(id),
              c.env.DB.prepare(`UPDATE photo_vision SET embedding = ?, updated_at = ? WHERE photo_id = ?`).bind(emb, now(), id),
            ]);
            row.embedding = emb;
          }
        }
        return c.json(row);
      }
    }

    const ai = c.env.AI;
    if (!ai) return c.json({ error: 'Photo search indexing isn’t set up on this server' }, 501);

    const rawBuf = await readBoundedBody(c.req.raw, MAX_VISION_BYTES);
    if (!rawBuf) return c.json({ error: 'Image is too large to analyze' }, 413);
    const bytes = new Uint8Array(rawBuf);
    const mime = imageMime(bytes);
    if (!mime) return c.json({ error: 'Unsupported image format' }, 400);

    if (!(await countOne(c.env.DB, userId, utcDay(now()), DAILY_VISION_PHOTOS))) {
      return c.json({ error: `Indexed ${DAILY_VISION_PHOTOS} photos today — more will resume tomorrow` }, 429);
    }

    const dataUri = `data:${mime};base64,${toBase64(bytes)}`;
    let raw: unknown;
    try {
      raw = await ai.run(VISION_MODEL, {
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: PROMPT },
              { type: 'image_url', image_url: { url: dataUri } },
            ],
          },
        ],
        max_tokens: 320,
        temperature: 0.1,
      });
    } catch (err) {
      console.error('Photo vision AI call failed', err);
      return c.json({ error: 'Could not read what is in this photo' }, 502);
    }
    const parsed = parseVisionResponse(raw);
    if (!parsed) return c.json({ error: 'Could not read what is in this photo' }, 502);

    const embedding = await embedText(ai, visionSearchText(parsed));
    const updatedAt = now();
    const saved = await c.env.DB.prepare(
      `INSERT INTO photo_vision (photo_id, vault_id, summary, labels, ocr, embedding, updated_at)
       SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7
       FROM vaults v
       WHERE v.id = ?2 AND v.encryption IS NULL AND v.photo_ocr = 1
       AND NOT EXISTS (
         SELECT 1 FROM attachments a WHERE a.id = ?1 AND (a.sealed = 1 OR a.vault_id != ?2)
       )
       AND NOT ${EPHEMERAL_PHOTO_CHECK_SQL('?2', '?1', '?8', '?7')}
       ON CONFLICT(photo_id) DO UPDATE SET summary = excluded.summary, labels = excluded.labels, ocr = excluded.ocr, embedding = excluded.embedding, updated_at = excluded.updated_at
       WHERE photo_vision.vault_id = excluded.vault_id
       RETURNING photo_id`,
    )
      .bind(id, vaultId, parsed.summary, JSON.stringify(parsed.labels), parsed.ocr, embedding, updatedAt, baseId)
      .first<{ photo_id: string }>();
    if (!saved) return c.json({ error: 'Photo is no longer eligible for vision indexing' }, 409);
    await c.env.DB.prepare(PHOTOS_CHANGED('vision', `SELECT id AS vault_id FROM vaults WHERE id = ?`)).bind(vaultId).run();

    return c.json<VisionRow>({
      photo_id: id,
      vault_id: vaultId,
      summary: parsed.summary,
      labels: parsed.labels,
      ocr: parsed.ocr,
      ...(embedding ? { embedding } : {}),
      updated_at: updatedAt,
    });
  });

  app.delete('/photo-vision/:id', async (c) => {
    const userId = c.get('user').id;
    const id = c.req.param('id');
    const row = await c.env.DB.prepare(`SELECT vault_id FROM photo_vision WHERE photo_id = ?`).bind(id).first<{ vault_id: string }>();
    if (!row) return c.json({ ok: true });
    const vault = await writableVault(c.env.DB, row.vault_id, userId);
    if (!vault) return c.json({ error: 'Space not found' }, 404);
    await c.env.DB.batch([
      c.env.DB.prepare(PHOTOS_CHANGED('vision', `SELECT vault_id FROM photo_vision WHERE photo_id = ?`)).bind(id),
      c.env.DB.prepare(`DELETE FROM photo_vision WHERE photo_id = ?`).bind(id),
    ]);
    return c.json({ ok: true });
  });
}
