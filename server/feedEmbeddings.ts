import { plainText } from '../src/domain/content';
import { dcardForumDisplayName, parseDcardPostUrl } from '../src/domain/dcardParser';
import {
  computeRawEngagement,
  feedSourceKey,
  type FeedPublicPreviewItem,
} from '../src/domain/feedAdaptive';
import { quantizeEmbedding } from '../src/domain/photoVision';
import { parsePttArticleUrl } from '../src/domain/pttParser';
import type { NoteCard, TodoCard } from '../src/domain/types';
import type { Database } from './db';
import { EMBED_MODEL } from './photoVision';
import type { AiBinding } from './translate';
import { isPublicWebUrl } from './unfurl';

/**
 * Shared public-URL BGE-M3 embedding cache (`feed_url_embeddings`).
 *
 * Strict privacy & anti-poisoning contract:
 * - ONLY server-polled `kind = 'rss'` public feeds from open (`encryption IS NULL`, `lock = 'none'`,
 *   `hidden = 0`, `cloud_translate = 1`) Spaces may write to this shared table.
 * - Private Push-bridge cards, encrypted/PIN-locked/hidden Spaces, and user-edited titles/notes NEVER
 *   write to `feed_url_embeddings`.
 * - For `platform = 'ptt'`, URLs MUST pass `parsePttArticleUrl` (`https://www.ptt.cc/bbs/<Board>/M.*.html`)
 *   on both write and read, and `push_score` is clamped to `[-100, 100]` so no user can poison cross-user discovery.
 */

const STRIP_QUERY_PARAMS = new Set([
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_term',
  'utm_content',
  'fbclid',
  'gclid',
  'igshid',
  'mc_cid',
  'mc_eid',
]);

/** Rejects token-gated / private signed URLs so secret query params never enter the global cache. */
const SECRET_QUERY_PARAM_RE = /(?:^|_)(?:token|key|auth|sig|signature|secret|password|passwd|session|cookie|jwt|bearer)$/i;

/** Deterministic 64-bit FNV-1a hex fingerprint for canonical URLs & source text. */
function hash64(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

/** Normalizes a public HTTPS feed URL for cross-user embedding deduplication; returns null for private/non-public/token-gated URLs. */
export function canonicalPublicFeedUrl(rawUrl: string | undefined | null): { url: string; urlHash: string } | null {
  const trimmed = (rawUrl ?? '').trim();
  if (!trimmed || trimmed.length > 1000) return null;
  if (!isPublicWebUrl(trimmed)) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:') return null;
  parsed.hash = '';
  for (const key of [...parsed.searchParams.keys()]) {
    if (SECRET_QUERY_PARAM_RE.test(key)) return null;
    if (STRIP_QUERY_PARAMS.has(key.toLowerCase())) parsed.searchParams.delete(key);
  }
  const canonical = parsed.toString();
  return { url: canonical, urlHash: hash64(canonical.toLowerCase()) };
}

function clampPushScore(raw: number | null | undefined): number | null {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return null;
  return Math.max(-100, Math.min(100, Math.round(raw)));
}

function isTrustedPublicRecord(platform: string, url: string): boolean {
  if (platform === 'ptt') {
    return parsePttArticleUrl(url) !== null;
  }
  if (platform === 'dcard') {
    return parseDcardPostUrl(url) !== null;
  }
  return true;
}

export interface PublicFeedMetaRecord {
  url: string;
  platform: string;
  sourceKey: string;
  title: string;
  author: string;
  pushLabel?: string;
  pushScore?: number | null;
  commentCount?: number | null;
  publishedAt: number;
}

/**
 * Batch-upserts strictly server-fetched public `kind = 'rss'` feed metadata into `feed_url_embeddings`
 * without overwriting existing embeddings.
 */
export async function upsertPublicFeedMetadata(
  db: Database,
  items: readonly PublicFeedMetaRecord[],
  now: number,
): Promise<void> {
  if (!items.length) return;
  const deduped = new Map<string, PublicFeedMetaRecord & { urlHash: string }>();
  for (const item of items) {
    const canon = canonicalPublicFeedUrl(item.url);
    if (!canon || !item.title.trim()) continue;
    if (!isTrustedPublicRecord(item.platform, canon.url)) continue;
    deduped.set(canon.urlHash, { ...item, url: canon.url, urlHash: canon.urlHash });
  }
  if (!deduped.size) return;

  const stmts = [...deduped.values()].slice(0, 40).map((r) => {
    const pttParsed = r.platform === 'ptt' ? parsePttArticleUrl(r.url) : null;
    const dcardParsed = r.platform === 'dcard' ? parseDcardPostUrl(r.url) : null;
    const safeSourceKey = pttParsed
      ? `ptt:${pttParsed.board.toLowerCase()}`
      : dcardParsed?.forum
        ? `dcard:${dcardParsed.forum.toLowerCase()}`
        : r.sourceKey.slice(0, 64);
    return db
      .prepare(
        `INSERT INTO feed_url_embeddings
         (url_hash, platform, source_key, title, url, author, push_label, push_score, comment_count, published_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (url_hash) DO UPDATE SET
           title = CASE WHEN length(excluded.title) > 0 THEN excluded.title ELSE feed_url_embeddings.title END,
           author = CASE WHEN length(excluded.author) > 0 THEN excluded.author ELSE feed_url_embeddings.author END,
           push_label = CASE WHEN length(excluded.push_label) > 0 THEN excluded.push_label ELSE feed_url_embeddings.push_label END,
           push_score = COALESCE(excluded.push_score, feed_url_embeddings.push_score),
           comment_count = COALESCE(excluded.comment_count, feed_url_embeddings.comment_count),
           published_at = MAX(feed_url_embeddings.published_at, excluded.published_at),
           updated_at = excluded.updated_at`,
      )
      .bind(
        r.urlHash,
        r.platform.slice(0, 24),
        safeSourceKey,
        r.title.trim().slice(0, 180),
        r.url,
        r.author.trim().slice(0, 80),
        (r.pushLabel ?? '').trim().slice(0, 12),
        clampPushScore(r.pushScore),
        typeof r.commentCount === 'number' && Number.isFinite(r.commentCount) ? Math.max(0, Math.min(50_000, Math.round(r.commentCount))) : null,
        Number.isFinite(r.publishedAt) ? Math.floor(r.publishedAt) : now,
        now,
      );
  });
  await db.batch(stmts);
}

/** Loads cached compact Int8 BGE-M3 embeddings for all supplied feed cards that have a canonical public URL. */
export async function loadEmbeddingsForCards(
  db: Database,
  cards: readonly (NoteCard | TodoCard)[],
): Promise<Map<string, string>> {
  const hashToCards = new Map<string, string[]>();
  for (const card of cards) {
    const canon = canonicalPublicFeedUrl(card.feed?.url);
    if (!canon) continue;
    let ids = hashToCards.get(canon.urlHash);
    if (!ids) {
      ids = [];
      hashToCards.set(canon.urlHash, ids);
    }
    ids.push(card.id);
  }
  const out = new Map<string, string>();
  const hashes = [...hashToCards.keys()];
  const CHUNK = 80;
  for (let i = 0; i < hashes.length; i += CHUNK) {
    const slice = hashes.slice(i, i + CHUNK);
    const placeholders = slice.map(() => '?').join(',');
    const { results } = await db
      .prepare(`SELECT url_hash, embedding FROM feed_url_embeddings WHERE url_hash IN (${placeholders}) AND length(embedding) > 0`)
      .bind(...slice)
      .all<{ url_hash: string; embedding: string }>();
    for (const row of results) {
      const ids = hashToCards.get(row.url_hash);
      if (!ids || !row.embedding) continue;
      for (const id of ids) out.set(id, row.embedding);
    }
  }
  return out;
}

/**
 * Verifies which supplied cards originated from server-polled `kind = 'rss'` feeds inside open, unlocked,
 * visible, non-encrypted Spaces with `cloud_translate = 1` (defeats TOCTOU & blocks Push-bridge / private leaks).
 */
async function filterEligiblePublicRssCardIds(db: Database, cardIds: readonly string[]): Promise<Set<string>> {
  const allowed = new Set<string>();
  const CHUNK = 80;
  for (let i = 0; i < cardIds.length; i += CHUNK) {
    const slice = cardIds.slice(i, i + CHUNK);
    const placeholders = slice.map(() => '?').join(',');
    const { results } = await db
      .prepare(
        `SELECT DISTINCT sfi.card_id
         FROM space_feed_items sfi
         JOIN space_feeds sf ON sf.id = sfi.feed_id
         JOIN cards c ON c.id = sfi.card_id AND c.vault_id = sfi.vault_id
         JOIN vaults v ON v.id = c.vault_id
         WHERE sfi.card_id IN (${placeholders})
           AND sf.kind = 'rss'
           AND c.deleted = 0
           AND v.encryption IS NULL
           AND v.cloud_translate = 1
           AND v.lock = 'none'
           AND v.hidden = 0`,
      )
      .bind(...slice)
      .all<{ card_id: string }>();
    for (const r of results) allowed.add(r.card_id);
  }
  return allowed;
}

function embeddingTextForCard(card: NoteCard | TodoCard): string {
  const body = plainText(card.content).replace(/\s+/g, ' ').trim().slice(0, 650);
  const board = card.feed?.pttBoard
    ? `PTT ${card.feed.pttBoard}`
    : card.feed?.platform === 'dcard'
      ? `Dcard ${dcardForumDisplayName(card.feed.dcardForum, card.feed.dcardForumName) || ''}`.trim()
      : (card.feed?.source ?? '');
  return [board, card.title.trim(), body].filter(Boolean).join('\n').slice(0, 900);
}

/**
 * Ensures up to `maxNew` uncached public server-polled RSS/PTT cards have compact Int8 BGE-M3 embeddings in the shared cache.
 * Private Push-bridge cards and PIN-locked/hidden/encrypted Space cards are NEVER written to the shared table
 * (though they still benefit from read-only cache hits on matching public URLs).
 */
export async function ensureFeedEmbeddings(
  db: Database,
  ai: AiBinding | undefined,
  cards: readonly (NoteCard | TodoCard)[],
  now: number,
  maxNew = 10,
): Promise<Map<string, string>> {
  const cached = await loadEmbeddingsForCards(db, cards);
  if (!ai || maxNew <= 0) return cached;

  const candidateCards = cards.filter((c) => !cached.has(c.id) && !!c.feed?.url);
  if (!candidateCards.length) return cached;

  const eligibleIds = await filterEligiblePublicRssCardIds(
    db,
    candidateCards.map((c) => c.id),
  );
  if (!eligibleIds.size) return cached;

  const toEmbed: {
    card: NoteCard | TodoCard;
    url: string;
    urlHash: string;
    text: string;
    textHash: string;
  }[] = [];
  const seenHashes = new Set<string>();
  for (const card of candidateCards) {
    if (!eligibleIds.has(card.id)) continue;
    const canon = canonicalPublicFeedUrl(card.feed?.url);
    if (!canon || seenHashes.has(canon.urlHash)) continue;
    const platform = (card.feed?.platform ?? 'web').slice(0, 24);
    if (!isTrustedPublicRecord(platform, canon.url)) continue;
    const text = embeddingTextForCard(card);
    if (!text) continue;
    seenHashes.add(canon.urlHash);
    toEmbed.push({ card, url: canon.url, urlHash: canon.urlHash, text, textHash: hash64(text) });
    if (toEmbed.length >= maxNew) break;
  }
  if (!toEmbed.length) return cached;

  let vectors: number[][] | null = null;
  try {
    const out = (await ai.run(EMBED_MODEL, { text: toEmbed.map((x) => x.text) })) as { data?: unknown };
    if (Array.isArray(out?.data) && out.data.length === toEmbed.length) {
      vectors = out.data as number[][];
    }
  } catch {
    return cached;
  }
  if (!vectors) return cached;

  const stmts = [];
  const hashToEmb = new Map<string, string>();
  for (let i = 0; i < toEmbed.length; i++) {
    const item = toEmbed[i];
    const vec = Array.isArray(vectors[i]) ? vectors[i] : null;
    const b64 = vec ? quantizeEmbedding(vec) : null;
    if (!b64) continue;
    hashToEmb.set(item.urlHash, b64);
    const feed = item.card.feed;
    const platform = (feed?.platform ?? 'web').slice(0, 24);
    const pttParsed = platform === 'ptt' ? parsePttArticleUrl(item.url) : null;
    const dcardParsed = platform === 'dcard' ? parseDcardPostUrl(item.url) : null;
    const safeSourceKey = pttParsed
      ? `ptt:${pttParsed.board.toLowerCase()}`
      : dcardParsed?.forum
        ? `dcard:${dcardParsed.forum.toLowerCase()}`
        : feedSourceKey(feed).slice(0, 64);
    const eng = computeRawEngagement(feed);
    const rawCommentCount =
      typeof feed?.pttCommentCount === 'number' && Number.isFinite(feed.pttCommentCount)
        ? feed.pttCommentCount
        : typeof feed?.dcardCommentCount === 'number' && Number.isFinite(feed.dcardCommentCount)
          ? feed.dcardCommentCount
          : null;
    // On conflict, NEVER overwrite already-ingested public title/author/push metadata with a user's card text — only fill embedding/source_hash!
    stmts.push(
      db
        .prepare(
          `INSERT INTO feed_url_embeddings
           (url_hash, platform, source_key, title, url, author, push_label, push_score, comment_count, published_at, source_hash, embedding, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (url_hash) DO UPDATE SET
             source_hash = CASE WHEN length(feed_url_embeddings.embedding) = 0 THEN excluded.source_hash ELSE feed_url_embeddings.source_hash END,
             embedding = CASE WHEN length(feed_url_embeddings.embedding) = 0 THEN excluded.embedding ELSE feed_url_embeddings.embedding END,
             updated_at = excluded.updated_at`,
        )
        .bind(
          item.urlHash,
          platform,
          safeSourceKey,
          item.card.title.trim().slice(0, 180),
          item.url,
          (feed?.author ?? '').trim().slice(0, 80),
          (feed?.pttPushLabel ?? '').trim().slice(0, 12),
          clampPushScore(typeof feed?.pttPushScore === 'number' ? feed.pttPushScore : eng),
          rawCommentCount !== null ? Math.max(0, Math.min(50_000, Math.round(rawCommentCount))) : null,
          Number.isFinite(item.card.createdAt) ? Math.floor(item.card.createdAt) : now,
          item.textHash,
          b64,
          now,
        ),
    );
  }
  if (stmts.length) {
    await db.batch(stmts);
    for (const card of cards) {
      if (cached.has(card.id)) continue;
      const canon = canonicalPublicFeedUrl(card.feed?.url);
      if (!canon) continue;
      const b64 = hashToEmb.get(canon.urlHash);
      if (b64) cached.set(card.id, b64);
    }
  }
  return cached;
}

/** Loads recent (7-day) verified `www.ptt.cc` public posts from the shared cache for unfollowed-board discovery. */
export async function loadRecentPublicPttItems(
  db: Database,
  now: number,
  limit = 90,
): Promise<FeedPublicPreviewItem[]> {
  const since = now - 7 * 86_400_000;
  const { results } = await db
    .prepare(
      `SELECT url_hash, platform, source_key, title, url, author, push_label, push_score, comment_count, published_at, embedding
       FROM feed_url_embeddings
       WHERE platform = 'ptt' AND published_at >= ? AND length(title) > 0 AND url LIKE 'https://www.ptt.cc/bbs/%'
       ORDER BY published_at DESC
       LIMIT ?`,
    )
    .bind(since, limit)
    .all<{
      url_hash: string;
      platform: string;
      source_key: string;
      title: string;
      url: string;
      author: string;
      push_label: string;
      push_score: number | null;
      comment_count: number | null;
      published_at: number;
      embedding: string;
    }>();
  const out: FeedPublicPreviewItem[] = [];
  for (const r of results) {
    const parsed = parsePttArticleUrl(r.url);
    if (!parsed) continue;
    out.push({
      urlHash: r.url_hash,
      platform: r.platform,
      sourceKey: `ptt:${parsed.board.toLowerCase()}`,
      title: r.title,
      url: `https://www.ptt.cc/bbs/${parsed.board}/${parsed.articleId}.html`,
      author: r.author,
      pushLabel: r.push_label,
      pushScore: clampPushScore(r.push_score),
      commentCount: r.comment_count,
      publishedAt: r.published_at,
      ...(r.embedding ? { embedding: r.embedding } : {}),
    });
  }
  return out;
}

/** Removes public embedding cache rows older than 30 days. */
export async function pruneStaleFeedUrlEmbeddings(db: Database, now: number): Promise<void> {
  await db
    .prepare(`DELETE FROM feed_url_embeddings WHERE updated_at < ?`)
    .bind(now - 30 * 86_400_000)
    .run()
    .catch(() => undefined);
}
