import { plainText } from '../src/domain/content';
import { dcardForumDisplayName, parseDcardPostUrl } from '../src/domain/dcardParser';
import type { FeedPublicPreviewItem } from '../src/domain/feedAdaptive';
import { quantizeEmbedding } from '../src/domain/photoVision';
import { parsePttArticleUrl, parsePttBoardUrl } from '../src/domain/pttParser';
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

const SHARED_CACHE_SCHEMA_VERSION = 'v2';

/** Multi-tenant / user-generated hosting domains where an attacker's feed could forge URLs belonging to other authors. */
const MULTI_TENANT_FEED_HOSTS = new Set([
  'github.com',
  'github.io',
  'gitlab.com',
  'medium.com',
  'reddit.com',
  'youtube.com',
  'youtu.be',
  'vocus.cc',
  'substack.com',
  'pages.dev',
  'workers.dev',
  'vercel.app',
  'netlify.app',
  'blogspot.com',
  'wordpress.com',
  'tumblr.com',
  'notion.site',
  'mirror.xyz',
  'matters.town',
  'hackmd.io',
  'dev.to',
  'pixnet.net',
  'bsky.app',
  'mastodon.social',
  'facebook.com',
  'fb.com',
  'instagram.com',
  'threads.net',
  'x.com',
  'twitter.com',
]);

export function isMultiTenantHost(host: string): boolean {
  const normalized = host.toLowerCase().replace(/^www\./, '');
  if (MULTI_TENANT_FEED_HOSTS.has(normalized)) return true;
  for (const base of MULTI_TENANT_FEED_HOSTS) {
    if (normalized.endsWith(`.${base}`)) return true;
  }
  return false;
}

/**
 * Verifies a non-PTT RSS item host belongs to the same single-tenant feed origin (stripping a leading `www.`
 * so `www.example.com/rss` and `example.com/post` stay symmetric, while blocking subdomain->parent spoofing
 * and multi-tenant hosts). Returns the canonical base feed host or null.
 */
export function trustedRssOriginHost(feedOriginUrl: string, itemUrl: string): string | null {
  try {
    const feedHost = new URL(feedOriginUrl).hostname.toLowerCase();
    const itemHost = new URL(itemUrl).hostname.toLowerCase();
    if (!feedHost || !itemHost) return null;
    if (isMultiTenantHost(feedHost) || isMultiTenantHost(itemHost)) return null;
    const baseFeed = feedHost.replace(/^www\./, '');
    const baseItem = itemHost.replace(/^www\./, '');
    if (!baseFeed || !baseItem) return null;
    if (baseItem === baseFeed || baseItem.endsWith(`.${baseFeed}`)) {
      return baseFeed;
    }
    return null;
  } catch {
    return null;
  }
}

/** Cryptographic SHA-256 hex digest for cross-user shared cache keys & anti-poisoning content hashes. */
export async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  const view = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < view.length; i++) hex += view[i].toString(16).padStart(2, '0');
  return hex;
}

/** Deterministic 64-bit FNV-1a hex fingerprint for canonical URL lookups. */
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
  /** Hash of the server-ingested embedding text so later user body edits cannot poison the shared embedding cache. */
  sourceHash?: string;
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
    const title = r.title.trim().slice(0, 180);
    const author = r.author.trim().slice(0, 80);
    const pushLabel = (r.pushLabel ?? '').trim().slice(0, 12);
    const pushScore = clampPushScore(r.pushScore);
    const commentCount =
      typeof r.commentCount === 'number' && Number.isFinite(r.commentCount)
        ? Math.max(0, Math.min(50_000, Math.round(r.commentCount)))
        : null;
    const publishedAt = Number.isFinite(r.publishedAt) ? Math.floor(r.publishedAt) : now;
    const sourceHash = (r.sourceHash ?? '').trim().slice(0, 64);
    // Only trusted native `www.ptt.cc` board polls may refresh mutable push/comment counts on conflict;
    // non-PTT RSS origins use DO NOTHING on conflict so an attacker-controlled feed can never overwrite another site's metadata.
    const sql = pttParsed
      ? `INSERT INTO feed_url_embeddings
         (url_hash, platform, source_key, title, url, author, push_label, push_score, comment_count, published_at, source_hash, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (url_hash) DO UPDATE SET
           push_label = CASE WHEN length(excluded.push_label) > 0 THEN excluded.push_label ELSE feed_url_embeddings.push_label END,
           push_score = COALESCE(excluded.push_score, feed_url_embeddings.push_score),
           comment_count = COALESCE(excluded.comment_count, feed_url_embeddings.comment_count),
           published_at = MAX(feed_url_embeddings.published_at, excluded.published_at),
           source_hash = CASE WHEN length(feed_url_embeddings.source_hash) != 64 THEN excluded.source_hash ELSE feed_url_embeddings.source_hash END,
           updated_at = excluded.updated_at
         WHERE feed_url_embeddings.platform = 'ptt'`
      : `INSERT INTO feed_url_embeddings
         (url_hash, platform, source_key, title, url, author, push_label, push_score, comment_count, published_at, source_hash, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (url_hash) DO NOTHING`;
    return db
      .prepare(sql)
      .bind(
        r.urlHash,
        r.platform.slice(0, 24),
        safeSourceKey,
        title,
        r.url,
        author,
        pushLabel,
        pushScore,
        commentCount,
        publishedAt,
        sourceHash,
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
 * visible, non-encrypted Spaces with `cloud_translate = 1`, returning each eligible card's verified `space_feeds.url`
 * so PTT cards can be checked against genuine `www.ptt.cc` origins (defeats TOCTOU & blocks Push-bridge / forged-origin leaks).
 */
async function filterEligiblePublicRssCardOrigins(db: Database, cardIds: readonly string[]): Promise<Map<string, string>> {
  const allowed = new Map<string, string>();
  const CHUNK = 80;
  for (let i = 0; i < cardIds.length; i += CHUNK) {
    const slice = cardIds.slice(i, i + CHUNK);
    const { results } = await db
      .prepare(
        `SELECT DISTINCT sfi.card_id, sf.url AS feed_url
         FROM space_feed_items sfi
         JOIN space_feeds sf ON sf.id = sfi.feed_id
         JOIN cards c ON c.id = sfi.card_id AND c.vault_id = sfi.vault_id
         JOIN vaults v ON v.id = c.vault_id
         WHERE sfi.card_id IN (SELECT value FROM json_each(?))
           AND sf.kind = 'rss'
           AND sf.url IS NOT NULL
           AND c.deleted = 0
           AND v.encryption IS NULL
           AND v.cloud_translate = 1
           AND v.lock = 'none'
           AND v.hidden = 0`,
      )
      .bind(JSON.stringify(slice))
      .all<{ card_id: string; feed_url: string }>();
    for (const r of results) allowed.set(r.card_id, r.feed_url);
  }
  return allowed;
}

/** Loads trusted server-ingested titles & body hashes for candidate `url_hash` values so `ensureFeedEmbeddings` never embeds forged or user-edited cards. */
async function loadTrustedMetadataByHash(
  db: Database,
  urlHashes: readonly string[],
): Promise<Map<string, { title: string; platform: string; sourceHash: string }>> {
  const out = new Map<string, { title: string; platform: string; sourceHash: string }>();
  if (!urlHashes.length) return out;
  const CHUNK = 80;
  for (let i = 0; i < urlHashes.length; i += CHUNK) {
    const slice = urlHashes.slice(i, i + CHUNK);
    const { results } = await db
      .prepare(
        `SELECT url_hash, title, platform, source_hash
         FROM feed_url_embeddings
         WHERE url_hash IN (SELECT value FROM json_each(?)) AND length(embedding) = 0`,
      )
      .bind(JSON.stringify(slice))
      .all<{ url_hash: string; title: string; platform: string; source_hash: string | null }>();
    for (const r of results) {
      out.set(r.url_hash, { title: r.title, platform: r.platform, sourceHash: r.source_hash ?? '' });
    }
  }
  return out;
}

function embeddingTextForCard(card: Pick<NoteCard | TodoCard, 'title' | 'content' | 'feed'>): string {
  const body = plainText(card.content).replace(/\s+/g, ' ').trim().slice(0, 650);
  // Omit user-editable `card.feed.source` (custom `space_feeds.title`) so private feed names never leak into shared embeddings.
  const board = card.feed?.pttBoard
    ? `PTT ${card.feed.pttBoard}`
    : card.feed?.platform === 'dcard'
      ? `Dcard ${dcardForumDisplayName(card.feed.dcardForum, card.feed.dcardForumName) || ''}`.trim()
      : '';
  return [board, card.title.trim(), body].filter(Boolean).join('\n').slice(0, 900);
}

/**
 * Cryptographic SHA-256 fingerprint of all server-ingested fields used by shared embeddings & `feed_url_ai`.
 * Deliberately excludes user-editable `card.feed.source` (`space_feeds.title`) so custom feed names never leak
 * or split cross-user caches, and covers platform, author, image presence, title, and 1,200 chars of body text.
 */
export async function feedIngestSourceHash(
  card: Pick<NoteCard | TodoCard, 'title' | 'content' | 'feed'>,
  precomputedBody?: string,
): Promise<string> {
  const platform = (card.feed?.platform ?? 'web').slice(0, 24);
  const author = (card.feed?.author || (card.feed?.pttBoard ? `PTT ${card.feed.pttBoard}` : '')).replace(/\s+/g, ' ').trim().slice(0, 80);
  const hasImages = card.feed?.images?.length ? '1' : '0';
  const title = card.title.trim().slice(0, 180);
  const body = (precomputedBody ?? plainText(card.content)).replace(/\s+/g, ' ').trim().slice(0, 1200);
  if (!title && !body) return '';
  return sha256Hex(`${SHARED_CACHE_SCHEMA_VERSION}\n${platform}\n${author}\n${hasImages}\n${title}\n${body}`);
}

/**
 * Ensures up to `maxNew` uncached public server-polled RSS/PTT cards have compact Int8 BGE-M3 embeddings in the shared cache.
 * Strictly attaches embeddings ONLY to pre-existing server-ingested rows in `feed_url_embeddings` whose title and
 * full SHA-256 `source_hash` match the card (never inserting forged/user-edited rows or trusting token-gated/non-`www.ptt.cc` origins).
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

  const eligibleOrigins = await filterEligiblePublicRssCardOrigins(
    db,
    candidateCards.map((c) => c.id),
  );
  if (!eligibleOrigins.size) return cached;

  const preCandidates: { card: NoteCard | TodoCard; url: string; urlHash: string; platform: string }[] = [];
  const seenHashes = new Set<string>();
  for (const card of candidateCards) {
    const feedOrigin = eligibleOrigins.get(card.id);
    if (!feedOrigin || !canonicalPublicFeedUrl(feedOrigin)) continue;
    const canon = canonicalPublicFeedUrl(card.feed?.url);
    if (!canon || seenHashes.has(canon.urlHash)) continue;
    const platform = (card.feed?.platform ?? 'web').slice(0, 24);
    if (!isTrustedPublicRecord(platform, canon.url)) continue;
    // PTT items may only be embedded from genuine www.ptt.cc board subscriptions, never attacker-controlled RSS feeds.
    if (platform === 'ptt') {
      if (!parsePttBoardUrl(feedOrigin)) continue;
    } else if (!trustedRssOriginHost(feedOrigin, canon.url)) {
      continue;
    }
    seenHashes.add(canon.urlHash);
    preCandidates.push({ card, url: canon.url, urlHash: canon.urlHash, platform });
  }
  if (!preCandidates.length) return cached;

  // Verify each target already exists as a trusted server-ingested metadata row and its title/body were not altered by a user edit.
  const trustedMeta = await loadTrustedMetadataByHash(
    db,
    preCandidates.map((p) => p.urlHash),
  );
  if (!trustedMeta.size) return cached;

  const toEmbed: {
    card: NoteCard | TodoCard;
    url: string;
    urlHash: string;
    text: string;
    sourceHash: string;
  }[] = [];
  for (const cand of preCandidates) {
    const meta = trustedMeta.get(cand.urlHash);
    if (!meta || meta.platform !== cand.platform) continue;
    if (cand.card.title.trim().slice(0, 180) !== meta.title) continue;
    const text = embeddingTextForCard(cand.card);
    if (!text) continue;
    const ingestHash = await feedIngestSourceHash(cand.card);
    // Reject empty/legacy `source_hash` and any post-ingest edits so user notes can never poison the shared embedding cache.
    if (!meta.sourceHash || !ingestHash || meta.sourceHash !== ingestHash) continue;
    toEmbed.push({ card: cand.card, url: cand.url, urlHash: cand.urlHash, text, sourceHash: ingestHash });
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
    // UPDATE-only: never inserts new rows from user-editable card payloads and never overwrites already-cached embeddings.
    stmts.push(
      db
        .prepare(
          `UPDATE feed_url_embeddings
           SET embedding = ?, updated_at = ?
           WHERE url_hash = ? AND length(embedding) = 0 AND source_hash = ?`,
        )
        .bind(b64, now, item.urlHash, item.sourceHash),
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
