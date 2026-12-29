import type { Hono } from 'hono';
import { effectiveExpiresAt, parseVaultChatSettings } from '../src/domain/chatSettings';
import { plainText } from '../src/domain/content';
import {
  canonicalDcardExternalId,
  dcardForumDisplayName,
  isDirectDcardHost,
  MAX_DCARD_COMMENTS,
  MAX_DCARD_SUBCOMMENTS_PER_COMMENT,
  MAX_DCARD_SUBCOMMENTS_TOTAL,
  normalizeDcardForumAlias,
  normalizeDcardGender,
  parseDcardImpressions,
  parseDcardPostUrl,
  parseDcardRssHubForum,
  sanitizeDcardAvatarUrl,
  sanitizeDcardComments,
  sanitizeDcardImpressionLabel,
  sanitizeDcardQuotedPosts,
  sanitizeDcardTopics,
} from '../src/domain/dcardParser';
import { feedImageDedupeKey, isGenericAnonymousAuthor } from '../src/domain/feedDisplay';
import {
  computeAdaptivePollMinutes,
  feedSourceKey,
  normalizeSourceKey,
  sanitizeReadingBudget,
  sanitizeSourceStats,
  type FeedReadingBudget,
  type FeedSourceStat,
} from '../src/domain/feedAdaptive';
import { sanitizeWeightMap } from '../src/domain/feedDigest';
import {
  detectFeedPlatform,
  discoverFeedLinks,
  feedHtmlToMarkdown,
  isFeedPlatform,
  parseFeedDocument,
  type ParsedFeedItem,
} from '../src/domain/feedParser';
import { fromMarkdown } from '../src/domain/markdownIn';
import { parsePayload } from '../src/domain/payload';
import {
  buildPttBoardUrl,
  extractPttAuthorId,
  formatPttPushLabel,
  matchesPttBoardFilters,
  normalizePttBoardName,
  normalizePttFilterList,
  parsePttArticleHtml,
  parsePttArticleUrl,
  parsePttBoardIndex,
  parsePttBoardUrl,
  parsePttBodyHtmlToDoc,
  type ParsedPttBoardUrl,
  type PttComment,
  type PttCommentTag,
} from '../src/domain/pttParser';
import { docHasPttStyle, docHasUserEdits, hasPttAnsiCodes, parsePttAnsiText } from '../src/domain/pttStyle';
import { isShortMediaHostedUrl, parseShortMediaLink } from '../src/domain/shortMediaLink';
import type { CardFeedSource, CardRecord, DcardComment, DcardGender, DcardQuotedPost, DcardSubComment, FeedPlatform, NoteCard } from '../src/domain/types';
import { isAllowedShortMediaHost, resolveShortMediaLink, sanitizeShortMediaPassword } from './shortMedia';
import {
  MAX_PAYLOAD_BYTES,
  PUSH_LIMIT,
  type ClearSpaceFeedsResponse,
  type CreateSpaceFeedResponse,
  type FeedFetchLogItem,
  type FeedFetchLogKind,
  type FeedFetchLogStatus,
  type PttCommentsResponse,
  type PttCommentsSummaryResponse,
  type RefetchFeedCardResponse,
  type SpaceFeedItem,
  type SpaceFeedKind,
  type SpaceFeedListResponse,
  type SpaceFeedLogsResponse,
  type SyncSpaceFeedResponse,
} from '../src/sync/protocol';
import { CAN_WRITE_ACCESS } from './access';
import { hashToken, randomToken } from './auth';
import { jsonColumn, type AppEnv, type Bindings, type Database } from './db';
import { canonicalPublicFeedUrl, feedIngestSourceHash, trustedRssOriginHost, upsertPublicFeedMetadata } from './feedEmbeddings';
import {
  autoDigestVaultCards,
  getFeedAiUsageForAt,
  summarizeDcardCommentsWithAi,
  summarizePttCommentsWithAi,
} from './feedDigest';
import { notifyVaultMembers } from './live';
import { pushRecords } from './sync';
import { isPublicWebUrl, type WebFetch } from './unfurl';

/**
 * Feed-Linked Spaces:
 * - Pull mode (`kind = 'rss'`): subscribes any non-encrypted Space to RSS 2.0, Atom 1.0, or JSON Feed 1.x URLs
 *   (including self-hosted RSSHub / RSS-Bridge routes for Instagram, Threads, X, Facebook, YouTube, Reddit, Bluesky).
 * - Push mode (`kind = 'push'`): issues a per-feed bearer token for `POST /api/feeds/push` so external open-source
 *   bridges (`instagrapi`, `twikit`, Chrome extensions, webhooks) can push normalized posts straight into a Space.
 */

const MAX_FEEDS_PER_VAULT = 25;
const MAX_FEED_BYTES = 512 * 1024;
const MAX_PTT_HTML_BYTES = 1024 * 1024;
const MAX_PTT_ARTICLES_PER_POLL = 5;
const MAX_PTT_ARTICLES_PER_CRON = 4;
const MAX_PTT_ARTICLES_PER_CRON_TICK = 8;
const MAX_WEB_PTT_COMMENTS_RETURNED = 500;
const MAX_PTT_PUSH_REFRESH_PER_SYNC = 4;
const PTT_ARTICLE_CONCURRENCY = 2;
const CRON_FEED_CONCURRENCY = 2;
const PTT_COMMENTS_CACHE_TTL_MS = 15_000;
const PTT_COMMENTS_CACHE_MAX = 15;
const BBS_SNAPSHOT_FRESH_MS = 60_000;
const BBS_SNAPSHOT_RETENTION_MS = 30 * 86_400_000;
/**
 * How stale an imported post's `last_seen_at` may get before a poll that sees it again writes a fresh one. Daily
 * cleanup only drops posts unseen for 180 days, so a daily stamp is enough, and stamping every post on every poll
 * made feed polling the largest share of D1's daily write limit.
 */
const LAST_SEEN_REFRESH_MS = 86_400_000;

/** Stamps already-imported posts a poll saw again, so the 180-day cleanup never drops a post that's still live. */
function touchSeenFeedItems(db: Database, vaultId: string, externalIds: readonly string[], now: number) {
  return db
    .prepare(
      `UPDATE space_feed_items SET last_seen_at = ?
       WHERE vault_id = ? AND external_id IN (SELECT value FROM json_each(?)) AND last_seen_at < ?`,
    )
    .bind(now, vaultId, JSON.stringify(externalIds), now - LAST_SEEN_REFRESH_MS);
}
const MAX_BBS_SNAPSHOT_COMMENTS = 400;
const MAX_BBS_COMMENT_JSON_BYTES = 128 * 1024;
const MAX_PUSH_BODY_BYTES = 512 * 1024;
const MAX_FEED_REDIRECTS = 3;
const FEED_FETCH_TIMEOUT_MS = 8_000;
const MAX_IMPORT_PER_POLL = 25;
const MAX_PUSH_BATCH = PUSH_LIMIT;
const MAX_CRON_FEEDS_PER_TICK = 5;
const MIN_INTERVAL_MINUTES = 15;
const MAX_INTERVAL_MINUTES = 24 * 60;
const MAX_BACKOFF_MS = 24 * 60 * 60_000;
const MAX_TITLE_CHARS = 120;
const MAX_ERROR_CHARS = 240;
const MAX_PUSH_HTML_CHARS = 64_000;
const MIN_VALID_EPOCH_MS = Date.UTC(1995, 0, 1);

const MAX_FETCH_LOGS_PER_VAULT = 100;

/** Keeps each space's newest fetches. Run once a day: after every fetch it read 100 rows to delete one. */
export function removeOldFetchLogs(db: Database) {
  return db
    .prepare(
      `DELETE FROM feed_fetch_logs WHERE id IN (
         SELECT id FROM (SELECT id, row_number() OVER (PARTITION BY vault_id ORDER BY created_at DESC) AS n FROM feed_fetch_logs)
         WHERE n > ?
       )`,
    )
    .bind(MAX_FETCH_LOGS_PER_VAULT);
}

async function recordFeedFetchLog(
  db: Database,
  entry: {
    vaultId: string;
    feedId?: string | null;
    kind: FeedFetchLogKind;
    platform: FeedPlatform | 'web';
    target: string;
    source?: string;
    status?: FeedFetchLogStatus;
    imported?: number;
    updated?: number;
    count?: number;
    message?: string | null;
    at: number;
  },
): Promise<void> {
  const target = entry.target.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 120);
  if (!target) return;
  const message =
    typeof entry.message === 'string' && entry.message.trim()
      ? entry.message.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, MAX_ERROR_CHARS)
      : null;
  const id = crypto.randomUUID();
  const source = (entry.source || 'server').slice(0, 32);
  const status: FeedFetchLogStatus = entry.status ?? 'ok';
  const imported = Math.max(0, Math.round(entry.imported ?? 0));
  const updated = Math.max(0, Math.round(entry.updated ?? 0));
  const itemCount = Math.max(0, Math.round(entry.count ?? imported + updated));
  try {
    await db
      .prepare(
        `INSERT INTO feed_fetch_logs
         (id, vault_id, feed_id, kind, platform, target, source, status, imported, updated, item_count, message, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        id,
        entry.vaultId,
        entry.feedId ?? null,
        entry.kind,
        entry.platform,
        target,
        source,
        status,
        imported,
        updated,
        itemCount,
        message,
        entry.at,
      )
      .run();
  } catch {
    // Logging must never break feed ingestion or polling.
  }
}

const REJECTED_MIME_RE = /^(?:image\/|video\/|audio\/|font\/|application\/(?:octet-stream|pdf|zip|gzip|x-gzip|x-tar|wasm|vnd\.))/i;

interface SpaceFeedRow {
  id: string;
  vault_id: string;
  user_id: string;
  kind: string;
  platform: string;
  url: string | null;
  title: string;
  token_hash: string | null;
  etag: string | null;
  last_modified: string | null;
  interval_minutes: number;
  next_poll_at: number;
  last_polled_at: number | null;
  last_error: string | null;
  last_item_count: number;
  error_streak: number;
  paused: number;
  created_at: number;
  updated_at: number;
}

const toFeedItem = (r: SpaceFeedRow): SpaceFeedItem => ({
  id: r.id,
  vaultId: r.vault_id,
  kind: r.kind === 'push' ? 'push' : 'rss',
  platform: isFeedPlatform(r.platform) ? r.platform : 'web',
  url: r.url,
  title: r.title,
  intervalMinutes: r.interval_minutes,
  nextPollAt: r.next_poll_at,
  lastPolledAt: r.last_polled_at,
  lastError: r.last_error,
  lastItemCount: r.last_item_count,
  paused: r.paused !== 0,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

function clampInterval(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return 30;
  return Math.max(MIN_INTERVAL_MINUTES, Math.min(MAX_INTERVAL_MINUTES, Math.round(raw)));
}

function backoffDelayMs(intervalMinutes: number, streak: number): number {
  return Math.min(intervalMinutes * 60_000 * Math.pow(2, Math.min(Math.max(0, streak - 1), 4)), MAX_BACKOFF_MS);
}

function bearerSecret(header: string | undefined): string | null {
  const m = header?.match(/^Bearer\s+(.+)$/i);
  const tok = m?.[1]?.trim();
  return tok && tok.length >= 16 && tok.length <= 256 ? tok : null;
}

async function requireVaultFeedAdmin(
  db: Database,
  vaultId: string,
  userId: string,
): Promise<{ ok: true; encrypted: boolean } | { ok: false; status: 403 | 404; error: string }> {
  const row = await db
    .prepare(
      `SELECT v.encryption, m.role
       FROM vaults v
       LEFT JOIN vault_access m ON m.vault_id = v.id AND m.user_id = ?
       WHERE v.id = ?`,
    )
    .bind(userId, vaultId)
    .first<{ encryption: string | null; role: string | null }>();
  if (!row || !row.role) return { ok: false, status: 404, error: 'Space not found' };
  if (row.role !== 'owner' && row.role !== 'admin') {
    return { ok: false, status: 403, error: 'Only space owners and admins can manage feeds' };
  }
  return { ok: true, encrypted: !!row.encryption };
}

/** Feeds can only ingest into unencrypted Spaces while their bound user is still an owner or admin (also exempt from slow mode). */
async function userCanAdminUnencryptedVault(db: Database, vaultId: string, userId: string): Promise<boolean> {
  const row = await db
    .prepare(
      `SELECT v.encryption FROM vaults v
       JOIN vault_access m ON m.vault_id = v.id
       WHERE v.id = ? AND m.user_id = ? AND m.role IN ('owner', 'admin')`,
    )
    .bind(vaultId, userId)
    .first<{ encryption: string | null }>();
  return !!row && !row.encryption;
}

async function readUpToBytes(res: Response, limit: number): Promise<Uint8Array> {
  if (!res.body) return new Uint8Array();
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      size += value.byteLength;
      if (size >= limit) break;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  const capped = Math.min(size, limit);
  const bytes = new Uint8Array(capped);
  let at = 0;
  for (const c of chunks) {
    if (at >= capped) break;
    const slice = at + c.byteLength > capped ? c.subarray(0, capped - at) : c;
    bytes.set(slice, at);
    at += slice.byteLength;
  }
  return bytes;
}

type FetchFeedResult =
  | { status: 'not_modified'; etag: string | null; lastModified: string | null }
  | { status: 'ok'; body: string; finalUrl: string; etag: string | null; lastModified: string | null }
  | { status: 'error'; message: string };

function isPttHost(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'https:') return false;
    const host = u.hostname.toLowerCase();
    return host === 'www.ptt.cc' || host === 'ptt.cc';
  } catch {
    return false;
  }
}

async function fetchFeedDocument(
  url: string,
  fetcher: WebFetch,
  cond: { etag: string | null; lastModified: string | null },
  opts: { maxBytes?: number; onlyPttHost?: boolean } = {},
): Promise<FetchFeedResult> {
  const maxBytes = opts.maxBytes ?? MAX_FEED_BYTES;
  const onlyPttHost = opts.onlyPttHost === true;
  let current: string;
  let initialOrigin: string;
  try {
    const u = new URL(url);
    u.hash = '';
    current = u.href;
    initialOrigin = u.origin;
  } catch {
    return { status: 'error', message: 'Feed URL must be a public http(s) address' };
  }
  const deadline = Date.now() + FEED_FETCH_TIMEOUT_MS;

  for (let hop = 0; hop <= MAX_FEED_REDIRECTS; hop++) {
    if (!isPublicWebUrl(current)) {
      return { status: 'error', message: 'Feed URL must be a public http(s) address' };
    }
    const ptt = isPttHost(current);
    if (onlyPttHost && !ptt) {
      return { status: 'error', message: 'PTT request redirected off ptt.cc' };
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return { status: 'error', message: 'Feed request timed out' };
    }
    const headers: Record<string, string> = ptt
      ? {
          accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'accept-language': 'zh-TW,zh;q=0.9,en-US;q=0.8,en;q=0.7',
          'user-agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
          cookie: 'over18=1',
        }
      : {
          accept:
            'application/feed+json, application/json;q=0.9, application/atom+xml, application/rss+xml, application/xml;q=0.8, text/xml;q=0.8, */*;q=0.5',
          'user-agent': 'Mozilla/5.0 (compatible; notes-app feed reader)',
        };
    const sameOrigin = new URL(current).origin === initialOrigin;
    if (sameOrigin && cond.etag) headers['if-none-match'] = cond.etag;
    if (sameOrigin && cond.lastModified) headers['if-modified-since'] = cond.lastModified;

    let res: Response;
    try {
      res = await fetcher(current, {
        redirect: 'manual',
        headers,
        signal: AbortSignal.timeout(remaining),
      });
    } catch (err) {
      return { status: 'error', message: err instanceof Error ? err.message.slice(0, MAX_ERROR_CHARS) : 'Network error' };
    }

    const next = res.headers.get('location');
    if (res.status >= 300 && res.status < 400 && res.status !== 304 && next) {
      await res.body?.cancel().catch(() => undefined);
      try {
        const nextUrl = new URL(next, current);
        nextUrl.hash = '';
        current = nextUrl.href;
      } catch {
        return { status: 'error', message: 'Invalid redirect URL' };
      }
      continue;
    }

    if (res.status === 304) {
      await res.body?.cancel().catch(() => undefined);
      return {
        status: 'not_modified',
        etag: res.headers.get('etag') ?? cond.etag,
        lastModified: res.headers.get('last-modified') ?? cond.lastModified,
      };
    }

    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      if (ptt && res.status === 403) {
        return {
          status: 'error',
          message: 'PTT web (www.ptt.cc) returned HTTP 403 from this server — retry later or use the PyPtt BBS bridge',
        };
      }
      return { status: 'error', message: `Feed returned HTTP ${res.status}` };
    }

    const contentType = (res.headers.get('content-type') ?? '').split(';')[0].trim();
    if (contentType && REJECTED_MIME_RE.test(contentType)) {
      await res.body?.cancel().catch(() => undefined);
      return { status: 'error', message: `Unsupported feed content type (${contentType})` };
    }

    try {
      const bytes = await readUpToBytes(res, maxBytes);
      return {
        status: 'ok',
        body: new TextDecoder().decode(bytes),
        finalUrl: current,
        etag: res.headers.get('etag'),
        lastModified: res.headers.get('last-modified'),
      };
    } catch (err) {
      return {
        status: 'error',
        message: err instanceof Error ? err.message.slice(0, MAX_ERROR_CHARS) : 'Failed reading feed response',
      };
    }
  }
  return { status: 'error', message: 'Too many redirects' };
}

const DIRECT_DCARD_ERROR =
  'Direct www.dcard.tw URLs are blocked by Cloudflare on the server. Use a Dcard Browser Extension Push Bridge instead, or paste your self-hosted RSSHub Dcard URL.';

function buildFeedCardPayload(
  item: ParsedFeedItem,
  opts: { platform: FeedPlatform; sourceTitle: string; now: number },
): string {
  const rawTitle = item.title.trim();
  const rawBody = item.markdown.trim();
  const norm = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase();
  const normTitle = norm(rawTitle).replace(/…$/, '').trim();
  const normBody = norm(rawBody);
  // Social posts (IG/Threads/X) often copy the caption start into <title>; avoid showing it twice unless very short.
  const titleDuplicatesBody =
    !!normTitle &&
    !!normBody &&
    (normTitle === normBody || (normTitle.length >= 6 && normBody.startsWith(normTitle)));

  const title = titleDuplicatesBody ? '' : rawTitle;
  // Escape `attachment:` syntax in untrusted feed Markdown so feed content cannot synthesize internal Drive attachment nodes.
  const safeBodyMd = rawBody.replace(/\(attachment:/gi, '(attachment\\:');
  const content = item.contentDoc ?? fromMarkdown(safeBodyMd);
  const published = item.publishedAt >= MIN_VALID_EPOCH_MS ? item.publishedAt : opts.now;
  const createdAt = Math.min(published, opts.now + 60_000);
  const feedMeta: CardFeedSource = {
    platform: opts.platform,
    ...(opts.sourceTitle ? { source: opts.sourceTitle } : {}),
    ...(item.author ? { author: item.author } : {}),
    ...(item.url ? { url: item.url } : {}),
    ...(item.images.length ? { images: item.images } : {}),
    ...(item.pttBoard ? { pttBoard: item.pttBoard } : {}),
    ...(item.pttPushLabel ? { pttPushLabel: item.pttPushLabel } : {}),
    ...(typeof item.pttPushScore === 'number' ? { pttPushScore: item.pttPushScore } : {}),
    ...(typeof item.pttCommentCount === 'number' ? { pttCommentCount: item.pttCommentCount } : {}),
    ...(item.dcardForum ? { dcardForum: item.dcardForum } : {}),
    ...(item.dcardForumName ? { dcardForumName: item.dcardForumName } : {}),
    ...(typeof item.dcardLikeCount === 'number' ? { dcardLikeCount: item.dcardLikeCount } : {}),
    ...(typeof item.dcardCommentCount === 'number' ? { dcardCommentCount: item.dcardCommentCount } : {}),
    ...(typeof item.dcardCollectionCount === 'number' ? { dcardCollectionCount: item.dcardCollectionCount } : {}),
    ...(typeof item.dcardImpressions === 'number' ? { dcardImpressions: item.dcardImpressions } : {}),
    ...(item.dcardImpressionLabel ? { dcardImpressionLabel: item.dcardImpressionLabel } : {}),
    ...(item.dcardAuthorGender ? { dcardAuthorGender: item.dcardAuthorGender } : {}),
    ...(item.dcardAuthorAvatar ? { dcardAuthorAvatar: item.dcardAuthorAvatar } : {}),
    ...(item.dcardTopics?.length ? { dcardTopics: item.dcardTopics } : {}),
    ...(item.dcardQuotedPosts?.length ? { dcardQuotedPosts: item.dcardQuotedPosts } : {}),
    ...(item.dcardComments?.length ? { dcardComments: item.dcardComments } : {}),
    ...(typeof item.dcardDetailSyncedAt === 'number' && item.dcardDetailSyncedAt > 0
      ? { dcardDetailSyncedAt: item.dcardDetailSyncedAt }
      : {}),
    syncedAt: opts.now,
    // The moment itself, not `opts.now`, which a sweep over many feeds fixes as it starts: a post imported late in one
    // would then look older than a visit made while it ran, and never count as new.
    importedAt: Date.now(),
    externalId: item.externalId,
  };
  const payload: Omit<NoteCard, 'id' | 'vaultId' | 'updatedAt' | 'deleted' | 'seq'> = {
    type: 'note',
    title,
    content,
    tags: [],
    createdAt,
    feed: feedMeta,
  };
  let currentPayload = payload;
  let encoded = JSON.stringify(currentPayload);
  if (item.contentDoc && new TextEncoder().encode(encoded).byteLength > MAX_PAYLOAD_BYTES) {
    currentPayload = { ...currentPayload, content: fromMarkdown(safeBodyMd) };
    encoded = JSON.stringify(currentPayload);
  }
  if (feedMeta.dcardComments?.length && new TextEncoder().encode(encoded).byteLength > MAX_PAYLOAD_BYTES) {
    const trimmedSubs = feedMeta.dcardComments.map((c) =>
      c.subComments?.length ? { ...c, subComments: c.subComments.slice(0, 3) } : c,
    );
    encoded = JSON.stringify({ ...currentPayload, feed: { ...feedMeta, dcardComments: trimmedSubs } });
    if (new TextEncoder().encode(encoded).byteLength > MAX_PAYLOAD_BYTES) {
      const noSubs = trimmedSubs.map(({ subComments: _drop, ...rest }) => rest);
      encoded = JSON.stringify({ ...currentPayload, feed: { ...feedMeta, dcardComments: noSubs } });
    }
  }
  return encoded;
}

/**
 * Atomically deduplicates `items` against `space_feed_items` in a single D1 batch and publishes new entries
 * into the feed's Space via `pushRecords` (generating normal sync `seq` numbers and live SSE wakes).
 */
async function ingestFeedItems(
  db: Database,
  feed: SpaceFeedRow,
  items: { item: ParsedFeedItem; platform?: FeedPlatform }[],
  now: number,
): Promise<{
  imported: number;
  skipped: number;
  rejected: number;
  rejectedExternalIds: string[];
  existingExternalIds: string[];
  cardIds: string[];
}> {
  if (!items.length) {
    return { imported: 0, skipped: 0, rejected: 0, rejectedExternalIds: [], existingExternalIds: [], cardIds: [] };
  }

  // Deduplicate within this incoming batch and sort oldest-first so chronological chat stream reads top-to-bottom.
  const uniqueInBatch: { item: ParsedFeedItem; platform?: FeedPlatform }[] = [];
  const seenExt = new Set<string>();
  let dupInBatch = 0;
  for (const entry of items) {
    if (seenExt.has(entry.item.externalId)) {
      dupInBatch++;
      continue;
    }
    seenExt.add(entry.item.externalId);
    uniqueInBatch.push(entry);
  }
  const ordered = uniqueInBatch.sort((a, b) => a.item.publishedAt - b.item.publishedAt);

  // Batch-claim all externalIds in a single D1 batch (avoids N+1 subrequests on Workers Free Tier).
  const candidateIds = ordered.map(() => crypto.randomUUID());
  const claimOutcomes = await db.batch<{ card_id: string }>(
    ordered.map(({ item }, i) =>
      db
        .prepare(
          `INSERT OR IGNORE INTO space_feed_items (vault_id, feed_id, external_id, card_id, published_at, created_at, last_seen_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           RETURNING card_id`,
        )
        .bind(feed.vault_id, feed.id, item.externalId, candidateIds[i], item.publishedAt, now, now),
    ),
  );

  const claimed: { externalId: string; record: CardRecord }[] = [];
  const existingExternalIds: string[] = [];
  const oversizedToRelease: { externalId: string; cardId: string }[] = [];
  let skipped = dupInBatch;

  for (let i = 0; i < ordered.length; i++) {
    const claimedRow = claimOutcomes[i]?.results?.[0];
    const { item, platform: itemPlatform } = ordered[i];
    if (!claimedRow) {
      skipped++;
      existingExternalIds.push(item.externalId);
      continue;
    }

    const effectivePlatform =
      itemPlatform && isFeedPlatform(itemPlatform)
        ? itemPlatform
        : isFeedPlatform(feed.platform)
          ? feed.platform
          : 'web';

    const payload = buildFeedCardPayload(item, {
      platform: effectivePlatform,
      sourceTitle: feed.title,
      now,
    });
    if (new TextEncoder().encode(payload).byteLength > MAX_PAYLOAD_BYTES) {
      oversizedToRelease.push({ externalId: item.externalId, cardId: candidateIds[i] });
      skipped++;
      continue;
    }

    claimed.push({
      externalId: item.externalId,
      record: {
        id: candidateIds[i],
        vault_id: feed.vault_id,
        updated_at: now + i,
        deleted: false,
        seq: 0,
        payload,
      },
    });
  }

  const housekeep: ReturnType<Database['prepare']>[] = [];
  if (existingExternalIds.length) housekeep.push(touchSeenFeedItems(db, feed.vault_id, existingExternalIds, now));
  for (const ov of oversizedToRelease) {
    housekeep.push(
      db
        .prepare(`DELETE FROM space_feed_items WHERE vault_id = ? AND external_id = ? AND card_id = ?`)
        .bind(feed.vault_id, ov.externalId, ov.cardId),
    );
  }
  if (housekeep.length) await db.batch(housekeep);

  if (!claimed.length) {
    return {
      imported: 0,
      skipped,
      rejected: 0,
      rejectedExternalIds: [] as string[],
      existingExternalIds,
      cardIds: [],
    };
  }

  try {
    const pushResults = await pushRecords(
      db,
      feed.user_id,
      claimed.map((c) => c.record),
      now,
      null,
      null,
    );
    const rejectedIds = new Set(pushResults.filter((r) => r.status !== 'ok').map((r) => r.id));
    const rejectedExternalIds: string[] = [];
    if (rejectedIds.size > 0) {
      const rejectedClaimed = claimed.filter((c) => rejectedIds.has(c.record.id));
      for (const c of rejectedClaimed) rejectedExternalIds.push(c.externalId);
      await db.batch(
        rejectedClaimed.map((c) =>
          db
            .prepare(`DELETE FROM space_feed_items WHERE vault_id = ? AND external_id = ? AND card_id = ?`)
            .bind(feed.vault_id, c.externalId, c.record.id),
        ),
      );
    }
    const acceptedClaimed = claimed.filter((c) => !rejectedIds.has(c.record.id));
    const accepted = acceptedClaimed.map((c) => c.record.id);
    // Index strictly public RSS/PTT URL metadata for shared embedding dedup & cross-board discovery
    // (only for open, unlocked, visible Spaces with cloud AI enabled AND strictly public non-token-gated feed subscription URLs).
    if (feed.kind === 'rss' && feed.url && canonicalPublicFeedUrl(feed.url) !== null && acceptedClaimed.length > 0) {
      const isTrustedPttBoardFeed = parsePttBoardUrl(feed.url) !== null;
      const vaultRow = await db
        .prepare(`SELECT encryption, cloud_translate, lock, hidden FROM vaults WHERE id = ?`)
        .bind(feed.vault_id)
        .first<{ encryption: string | null; cloud_translate: number; lock: string; hidden: number }>()
        .catch(() => null);
      if (vaultRow && !vaultRow.encryption && vaultRow.cloud_translate === 1 && vaultRow.lock === 'none' && vaultRow.hidden === 0) {
        const publicMeta = (
          await Promise.all(
            acceptedClaimed.map(async (c) => {
              try {
                const p = JSON.parse(c.record.payload) as {
                  title?: string;
                  content?: NoteCard['content'];
                  createdAt?: number;
                  feed?: CardFeedSource;
                };
                if (!p.feed?.url || !p.title) return null;
                // Never allow a non-`www.ptt.cc` RSS feed to inject PTT records into global `feed_url_embeddings`.
                if (p.feed.platform === 'ptt') {
                  if (!isTrustedPttBoardFeed) return null;
                } else if (!trustedRssOriginHost(feed.url!, p.feed.url)) {
                  // Blocks cross-domain spoofing, subdomain->parent spoofing, and multi-tenant hosts (e.g. medium.com, github.com).
                  return null;
                }
                const sourceHash = await feedIngestSourceHash({
                  title: p.title,
                  content: p.content ?? { type: 'doc', content: [] },
                  feed: p.feed,
                });
                return {
                  url: p.feed.url,
                  platform: p.feed.platform,
                  sourceKey: feedSourceKey(p.feed),
                  title: p.title,
                  author: p.feed.author ?? '',
                  pushLabel: p.feed.pttPushLabel ?? '',
                  pushScore: typeof p.feed.pttPushScore === 'number' ? p.feed.pttPushScore : null,
                  commentCount:
                    typeof p.feed.pttCommentCount === 'number'
                      ? p.feed.pttCommentCount
                      : typeof p.feed.dcardCommentCount === 'number'
                        ? p.feed.dcardCommentCount
                        : null,
                  publishedAt: typeof p.createdAt === 'number' ? p.createdAt : now,
                  sourceHash,
                };
              } catch {
                return null;
              }
            }),
          )
        ).filter((x): x is NonNullable<typeof x> => x !== null);
        if (publicMeta.length) {
          await upsertPublicFeedMetadata(db, publicMeta, now).catch(() => undefined);
        }
      }
    }
    return {
      imported: accepted.length,
      skipped,
      rejected: rejectedIds.size,
      rejectedExternalIds,
      existingExternalIds,
      cardIds: accepted,
    };
  } catch (err) {
    await db
      .batch(
        claimed.map((c) =>
          db
            .prepare(`DELETE FROM space_feed_items WHERE vault_id = ? AND external_id = ? AND card_id = ?`)
            .bind(feed.vault_id, c.externalId, c.record.id),
        ),
      )
      .catch(() => undefined);
    throw err;
  }
}

interface PttSnapshotInput {
  externalId: string;
  board: string;
  articleId: string;
  url: string;
  author: string;
  title: string;
  publishedAt: number;
  pushCount: number;
  booCount: number;
  arrowCount: number;
  netScore: number;
  pushLabel: string;
  totalCount: number;
  comments: PttComment[];
  source: 'bbs' | 'web';
}

interface PttMetricUpdate {
  externalId: string;
  pttPushLabel?: string;
  pttPushScore?: number;
  pttCommentCount?: number;
  /** Optional styled TipTap document from live `www.ptt.cc` fetch to upgrade older plain-text PTT cards in place. */
  contentDoc?: NoteCard['content'];
}

function serializeCappedComments(comments: readonly PttComment[]): string {
  const encoder = new TextEncoder();
  const capped = comments.slice(-MAX_BBS_SNAPSHOT_COMMENTS);
  let json = JSON.stringify(capped);
  if (encoder.encode(json).byteLength <= MAX_BBS_COMMENT_JSON_BYTES) return json;
  // Keep newest comments when a mega-thread exceeds the per-snapshot byte cap.
  let lo = 0;
  let hi = capped.length;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    const trial = JSON.stringify(capped.slice(-mid));
    if (encoder.encode(trial).byteLength <= MAX_BBS_COMMENT_JSON_BYTES) {
      lo = mid;
      json = trial;
    } else {
      hi = mid - 1;
    }
  }
  return lo > 0 ? JSON.stringify(capped.slice(-lo)) : '[]';
}

async function upsertPttCommentsSnapshots(
  db: Database,
  vaultId: string,
  snapshots: readonly PttSnapshotInput[],
  now: number,
): Promise<void> {
  if (!snapshots.length) return;
  const stmts = snapshots.map((s) =>
    db
      .prepare(
        `INSERT INTO ptt_comments_snapshots
         (vault_id, external_id, board, article_id, url, author, title, published_at,
          push_count, boo_count, arrow_count, net_score, push_label, total_count, comments_json, source, fetched_at)
         SELECT v.id, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
         FROM vaults v
         WHERE v.id = ? AND v.encryption IS NULL
         ON CONFLICT(vault_id, external_id) DO UPDATE SET
           board = excluded.board,
           article_id = excluded.article_id,
           url = excluded.url,
           author = CASE WHEN excluded.author != '' THEN excluded.author ELSE ptt_comments_snapshots.author END,
           title = CASE WHEN excluded.title != '' THEN excluded.title ELSE ptt_comments_snapshots.title END,
           published_at = CASE WHEN excluded.published_at > 0 THEN excluded.published_at ELSE ptt_comments_snapshots.published_at END,
           push_count = excluded.push_count,
           boo_count = excluded.boo_count,
           arrow_count = excluded.arrow_count,
           net_score = excluded.net_score,
           push_label = excluded.push_label,
           total_count = excluded.total_count,
           comments_json = excluded.comments_json,
           source = excluded.source,
           fetched_at = excluded.fetched_at
         WHERE excluded.fetched_at >= ptt_comments_snapshots.fetched_at`,
      )
      .bind(
        s.externalId,
        s.board,
        s.articleId,
        s.url,
        s.author,
        s.title,
        s.publishedAt,
        s.pushCount,
        s.booCount,
        s.arrowCount,
        s.netScore,
        s.pushLabel,
        s.totalCount,
        serializeCappedComments(s.comments),
        s.source,
        now,
        vaultId,
      ),
  );
  await db.batch(stmts);
}

/**
 * Updates PTT live push badges & comment counts on already-imported cards without overwriting
 * any user edits, pins, tags, or body content. Uses optimistic `AND seq = ?` + wakes live SSE clients.
 */
async function refreshExistingPttCardMetrics(
  db: Database,
  vaultId: string,
  updates: readonly PttMetricUpdate[],
  now: number,
  opts: { forceTouchSyncedAt?: boolean } = {},
): Promise<{ updated: number; cardIds: string[] }> {
  if (!updates.length) return { updated: 0, cardIds: [] };
  const byExtId = new Map<string, PttMetricUpdate>();
  for (const u of updates) byExtId.set(u.externalId, u);
  const extIds = [...byExtId.keys()];

  const { results: rows } = await db
    .prepare(
      `SELECT sfi.external_id, c.id, c.seq, c.payload
       FROM space_feed_items sfi
       JOIN cards c ON c.id = sfi.card_id AND c.vault_id = sfi.vault_id
       WHERE sfi.vault_id = ? AND c.deleted = 0
         AND sfi.external_id IN (SELECT value FROM json_each(?))`,
    )
    .bind(vaultId, JSON.stringify(extIds))
    .all<{ external_id: string; id: string; seq: number; payload: string }>();

  const toApply: { id: string; seq: number; payload: string }[] = [];
  for (const r of rows) {
    const upd = byExtId.get(r.external_id);
    if (!upd) continue;
    let obj: Record<string, unknown> | null = null;
    try {
      obj = JSON.parse(r.payload) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (!obj || typeof obj !== 'object' || !obj.feed || typeof obj.feed !== 'object') continue;
    const feedObj = obj.feed as Record<string, unknown>;
    if (feedObj.platform !== 'ptt') continue;

    let changed = false;
    const nextFeed: Record<string, unknown> = { ...feedObj };
    const prevScore = typeof feedObj.pttPushScore === 'number' ? feedObj.pttPushScore : undefined;
    const prevLabel = typeof feedObj.pttPushLabel === 'string' ? feedObj.pttPushLabel : '';
    const isCappedBoom = upd.pttPushLabel === '爆' && upd.pttPushScore === 100 && prevScore !== undefined && prevScore >= 100;
    const isCappedBoo = upd.pttPushLabel === 'XX' && upd.pttPushScore === -100 && prevScore !== undefined && prevScore <= -100;
    const xBandMatch = upd.pttPushLabel?.match(/^X([1-9])$/);
    const isCoarseXBand =
      !!xBandMatch &&
      prevScore !== undefined &&
      upd.pttPushScore === -Number(xBandMatch[1]) * 10 &&
      prevScore <= upd.pttPushScore &&
      prevScore > upd.pttPushScore - 10;
    if (!isCappedBoom && !isCappedBoo && !isCoarseXBand && typeof upd.pttPushScore === 'number' && prevScore !== upd.pttPushScore) {
      nextFeed.pttPushScore = upd.pttPushScore;
      changed = true;
    }
    if (upd.pttPushLabel !== undefined && prevLabel !== upd.pttPushLabel) {
      if (upd.pttPushLabel) nextFeed.pttPushLabel = upd.pttPushLabel;
      else delete nextFeed.pttPushLabel;
      changed = true;
    }
    if (typeof upd.pttCommentCount === 'number' && feedObj.pttCommentCount !== upd.pttCommentCount) {
      const prevCount = typeof feedObj.pttCommentCount === 'number' ? feedObj.pttCommentCount : -1;
      if (upd.pttCommentCount > prevCount || changed) {
        nextFeed.pttCommentCount = upd.pttCommentCount;
        changed = true;
      }
    }
    const nextObj: Record<string, unknown> = { ...obj, feed: nextFeed };
    let upgradedContent = false;
    if (upd.contentDoc && docHasPttStyle(upd.contentDoc)) {
      const prevDoc = obj.content as NoteCard['content'] | undefined;
      if (!docHasPttStyle(prevDoc) && !docHasUserEdits(prevDoc)) {
        const normalizeCompare = (s: string) => s.replace(/\s+/g, ' ').trim();
        const prevPlain = normalizeCompare(prevDoc ? plainText(prevDoc) : '');
        const nextPlain = normalizeCompare(plainText(upd.contentDoc));
        // Only upgrade when the body is untouched (empty or same article text) so upstream deletions/edits never clobber archived text.
        if (!prevPlain || (!!nextPlain && prevPlain === nextPlain)) {
          const archivedBlocks = collectSavedAttachmentBlocks(prevDoc);
          const candidateDoc = archivedBlocks.length
            ? { type: 'doc', content: [...archivedBlocks, ...(upd.contentDoc.content ?? [])] }
            : upd.contentDoc;
          if (JSON.stringify(candidateDoc) !== JSON.stringify(prevDoc)) {
            nextObj.content = candidateDoc;
            upgradedContent = true;
            changed = true;
          }
        }
      }
    }
    if (!changed && !opts.forceTouchSyncedAt) continue;
    nextFeed.syncedAt = now;
    let nextPayload = JSON.stringify(nextObj);
    if (new TextEncoder().encode(nextPayload).byteLength > MAX_PAYLOAD_BYTES) {
      if (!upgradedContent) continue;
      // Fall back to saving fresh feed metrics without the oversized styled doc.
      const metricsOnly = JSON.stringify({ ...obj, feed: nextFeed });
      if (metricsOnly === r.payload || new TextEncoder().encode(metricsOnly).byteLength > MAX_PAYLOAD_BYTES) continue;
      nextPayload = metricsOnly;
    }
    toApply.push({ id: r.id, seq: r.seq, payload: nextPayload });
  }

  if (!toApply.length) return { updated: 0, cardIds: [] };

  const stmts = [
    db.prepare(`UPDATE seq_counter SET value = value + ? WHERE id = 1`).bind(toApply.length),
    ...toApply.map((row, i) => {
      const offset = toApply.length - 1 - i;
      return db
        .prepare(
          `UPDATE cards
           SET payload = ?, updated_at = MAX(updated_at + 1, ?), seq = (SELECT value FROM seq_counter WHERE id = 1) - ?
           WHERE id = ? AND vault_id = ? AND deleted = 0 AND seq = ?
             AND EXISTS (SELECT 1 FROM vaults v WHERE v.id = cards.vault_id AND v.encryption IS NULL)
           RETURNING id`,
        )
        .bind(row.payload, now + i, offset, row.id, vaultId, row.seq);
    }),
  ];
  const results = await db.batch<{ id: string }>(stmts);
  const updatedIds: string[] = [];
  for (let i = 1; i < results.length; i++) {
    const hit = results[i]?.results?.[0];
    if (hit?.id) updatedIds.push(hit.id);
  }
  if (updatedIds.length > 0) {
    await notifyVaultMembers(db, [vaultId], updatedIds).catch(() => undefined);
  }
  return { updated: updatedIds.length, cardIds: updatedIds };
}

interface DcardMetricUpdate {
  externalId: string;
  author?: string;
  url?: string;
  markdown?: string;
  images?: string[];
  dcardForum?: string;
  dcardForumName?: string;
  dcardLikeCount?: number;
  dcardCommentCount?: number;
  dcardCollectionCount?: number;
  dcardImpressions?: number;
  dcardImpressionLabel?: string;
  dcardAuthorGender?: DcardGender;
  dcardAuthorAvatar?: string;
  dcardTopics?: string[];
  dcardQuotedPosts?: DcardQuotedPost[];
  dcardComments?: DcardComment[];
  dcardDetailSyncedAt?: number;
}

function mergeDcardSubComments(
  prevSubs: readonly DcardSubComment[] | undefined,
  nextSubs: readonly DcardSubComment[] | undefined,
): DcardSubComment[] | undefined {
  const bySub = new Map<number, DcardSubComment>();
  for (const s of prevSubs ?? []) bySub.set(s.subFloor, s);
  for (const s of nextSubs ?? []) {
    const existing = bySub.get(s.subFloor);
    if (!existing) {
      bySub.set(s.subFloor, s);
    } else {
      const upgradedContent =
        s.content.includes('\n') && !existing.content.includes('\n')
          ? s.content
          : s.content.length >= existing.content.length
            ? s.content
            : existing.content;
      bySub.set(s.subFloor, {
        ...existing,
        ...s,
        content: upgradedContent,
        author: !isGenericAnonymousAuthor(s.author)
          ? s.author
          : !isGenericAnonymousAuthor(existing.author)
            ? existing.author
            : s.author,
        gender: s.gender ?? existing.gender,
        avatar: s.avatar ?? existing.avatar,
        authorKey: s.authorKey ?? existing.authorKey,
        createdAt: s.createdAt ?? existing.createdAt,
        likeCount: Math.max(existing.likeCount ?? 0, s.likeCount ?? 0) || undefined,
        isHost: existing.isHost || s.isHost ? true : undefined,
      });
    }
  }
  const merged = [...bySub.values()].sort((a, b) => a.subFloor - b.subFloor).slice(0, MAX_DCARD_SUBCOMMENTS_PER_COMMENT);
  return merged.length ? merged : undefined;
}

function mergeDcardCommentsByFloor(prevRaw: unknown, nextComments: readonly DcardComment[]): DcardComment[] {
  const byFloor = new Map<number, DcardComment>();
  for (const c of sanitizeDcardComments(prevRaw)) {
    byFloor.set(c.floor, c);
  }
  for (const c of nextComments) {
    const existing = byFloor.get(c.floor);
    if (!existing) {
      byFloor.set(c.floor, c);
    } else {
      const upgradedContent =
        c.content.includes('\n') && !existing.content.includes('\n')
          ? c.content
          : c.content.length >= existing.content.length
            ? c.content
            : existing.content;
      const mergedSubs = mergeDcardSubComments(existing.subComments, c.subComments);
      const mergedSubCount =
        Math.max(existing.subCommentCount ?? 0, c.subCommentCount ?? 0, mergedSubs?.length ?? 0) || undefined;
      byFloor.set(c.floor, {
        ...existing,
        ...c,
        content: upgradedContent,
        author: !isGenericAnonymousAuthor(c.author)
          ? c.author
          : !isGenericAnonymousAuthor(existing.author)
            ? existing.author
            : c.author,
        gender: c.gender ?? existing.gender,
        avatar: c.avatar ?? existing.avatar,
        authorKey: c.authorKey ?? existing.authorKey,
        isPinned: existing.isPinned || c.isPinned ? true : undefined,
        isPopular: existing.isPopular || c.isPopular ? true : undefined,
        createdAt: c.createdAt ?? existing.createdAt,
        likeCount: Math.max(existing.likeCount ?? 0, c.likeCount ?? 0) || undefined,
        isHost: existing.isHost || c.isHost ? true : undefined,
        subCommentCount: mergedSubCount,
        ...(mergedSubs ? { subComments: mergedSubs } : {}),
      });
    }
  }
  // Preserve OP-pinned and popular comments even beyond floor 50, filling remaining slots by lowest floor,
  // and enforce the same total subcomment budget (`MAX_DCARD_SUBCOMMENTS_TOTAL`) as `sanitizeDcardComments`.
  const prioritized = [...byFloor.values()]
    .sort((a, b) => {
      const pA = a.isPinned ? 2 : a.isPopular ? 1 : 0;
      const pB = b.isPinned ? 2 : b.isPopular ? 1 : 0;
      if (pA !== pB) return pB - pA;
      return a.floor - b.floor;
    })
    .slice(0, MAX_DCARD_COMMENTS)
    .sort((a, b) => a.floor - b.floor);

  let remainingSubs = MAX_DCARD_SUBCOMMENTS_TOTAL;
  return prioritized.map((c) => {
    if (!c.subComments?.length) return c;
    if (remainingSubs <= 0) {
      const { subComments: _drop, ...rest } = c;
      return rest;
    }
    const kept = c.subComments.slice(0, remainingSubs);
    remainingSubs -= kept.length;
    return kept.length === c.subComments.length ? c : { ...c, subComments: kept };
  });
}

function collectSavedAttachmentBlocks(doc: NoteCard['content'] | undefined): NoteCard['content'][] {
  const out: NoteCard['content'][] = [];
  const walk = (node: NoteCard['content'] | undefined) => {
    if (!node) return;
    if (node.type === 'photo' || node.type === 'file') {
      out.push(node);
      return;
    }
    if (Array.isArray(node.content)) {
      for (const child of node.content) walk(child);
    }
  };
  walk(doc);
  return out;
}

/**
 * Refreshes ❤️ likes, 💬 comment counts, forum metadata, full article body/images (when upgrading from a forum-list excerpt),
 * and merged B1/B2 comments in place on already-imported Dcard cards (only for non-encrypted Spaces, with
 * optimistic `seq` locking and without touching user pins/tags/status).
 */
async function refreshExistingDcardCardMetrics(
  db: Database,
  vaultId: string,
  updates: readonly DcardMetricUpdate[],
  now: number,
): Promise<{ updated: number; cardIds: string[] }> {
  if (!updates.length) return { updated: 0, cardIds: [] };
  const maxOpt = (a: number | undefined, b: number | undefined) =>
    a === undefined ? b : b === undefined ? a : Math.max(a, b);
  const byExtId = new Map<string, DcardMetricUpdate>();
  for (const u of updates) {
    const prev = byExtId.get(u.externalId);
    if (!prev) {
      byExtId.set(u.externalId, u);
      continue;
    }
    const prevAuthor = prev.author?.trim() || '';
    const nextAuthor = u.author?.trim() || '';
    const mergedAuthor =
      nextAuthor && !isGenericAnonymousAuthor(nextAuthor)
        ? nextAuthor
        : prevAuthor || nextAuthor || undefined;
    const prevUrlForum = prev.url ? parseDcardPostUrl(prev.url)?.forum : undefined;
    const nextUrlForum = u.url ? parseDcardPostUrl(u.url)?.forum : undefined;
    const mergedUrl = nextUrlForum ? u.url : prevUrlForum ? prev.url : (u.url || prev.url);
    const mergedMarkdown =
      (u.markdown?.trim().length ?? 0) > (prev.markdown?.trim().length ?? 0) ? u.markdown : (prev.markdown || u.markdown);
    const mergedImages = (() => {
      const combined = [...(prev.images ?? []), ...(u.images ?? [])];
      if (!combined.length) return undefined;
      const seen = new Set<string>();
      const out: string[] = [];
      for (const img of combined) {
        const key = feedImageDedupeKey(img) || img;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(img);
        if (out.length >= 6) break;
      }
      return out;
    })();
    const mergedTopics = (() => {
      const combined = [...(prev.dcardTopics ?? []), ...(u.dcardTopics ?? [])];
      return combined.length ? [...new Set(combined)].slice(0, 8) : undefined;
    })();
    const mergedQuoted = (() => {
      const combined = [...(prev.dcardQuotedPosts ?? []), ...(u.dcardQuotedPosts ?? [])];
      if (!combined.length) return undefined;
      const qMap = new Map<string, DcardQuotedPost>();
      for (const q of combined) qMap.set(q.postId, { ...(qMap.get(q.postId) ?? {}), ...q });
      return [...qMap.values()].slice(0, 3);
    })();
    const mergedComments =
      prev.dcardComments?.length && u.dcardComments?.length
        ? mergeDcardCommentsByFloor(prev.dcardComments, u.dcardComments)
        : u.dcardComments?.length
          ? u.dcardComments
          : prev.dcardComments;
    const prevImpLabel = parseDcardImpressions(prev.dcardImpressionLabel) ?? 0;
    const nextImpLabel = parseDcardImpressions(u.dcardImpressionLabel) ?? 0;
    byExtId.set(u.externalId, {
      externalId: u.externalId,
      author: mergedAuthor,
      url: mergedUrl,
      markdown: mergedMarkdown,
      images: mergedImages,
      dcardForum: u.dcardForum || prev.dcardForum,
      dcardForumName: u.dcardForumName || prev.dcardForumName,
      dcardLikeCount: maxOpt(prev.dcardLikeCount, u.dcardLikeCount),
      dcardCommentCount: maxOpt(prev.dcardCommentCount, u.dcardCommentCount),
      dcardCollectionCount: maxOpt(prev.dcardCollectionCount, u.dcardCollectionCount),
      dcardImpressions: maxOpt(prev.dcardImpressions, u.dcardImpressions),
      dcardImpressionLabel:
        nextImpLabel >= prevImpLabel && u.dcardImpressionLabel
          ? u.dcardImpressionLabel
          : (prev.dcardImpressionLabel || u.dcardImpressionLabel),
      dcardAuthorGender: u.dcardAuthorGender || prev.dcardAuthorGender,
      dcardAuthorAvatar: u.dcardAuthorAvatar || prev.dcardAuthorAvatar,
      dcardTopics: mergedTopics,
      dcardQuotedPosts: mergedQuoted,
      dcardComments: mergedComments,
      dcardDetailSyncedAt: maxOpt(prev.dcardDetailSyncedAt, u.dcardDetailSyncedAt),
    });
  }
  const extIds = [...byExtId.keys()];

  const { results: rows } = await db
    .prepare(
      `SELECT sfi.external_id, c.id, c.seq, c.payload
       FROM space_feed_items sfi
       JOIN cards c ON c.id = sfi.card_id AND c.vault_id = sfi.vault_id
       WHERE sfi.vault_id = ? AND c.deleted = 0
         AND sfi.external_id IN (SELECT value FROM json_each(?))`,
    )
    .bind(vaultId, JSON.stringify(extIds))
    .all<{ external_id: string; id: string; seq: number; payload: string }>();

  const toApply: { id: string; seq: number; payload: string }[] = [];
  for (const r of rows) {
    const upd = byExtId.get(r.external_id);
    if (!upd) continue;
    let obj: Record<string, unknown> | null = null;
    try {
      obj = JSON.parse(r.payload) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (!obj || typeof obj !== 'object' || !obj.feed || typeof obj.feed !== 'object') continue;
    const feedObj = obj.feed as Record<string, unknown>;
    if (feedObj.platform !== 'dcard') continue;

    let changed = false;
    const nextObj: Record<string, unknown> = { ...obj };
    const nextFeed: Record<string, unknown> = { ...feedObj };
    // Upgrade missing or generic "匿名" author when a richer push captures the real school / job / nickname identity.
    const nextAuthor = typeof upd.author === 'string' ? upd.author.trim() : '';
    if (nextAuthor && !isGenericAnonymousAuthor(nextAuthor)) {
      const prevAuthor = typeof feedObj.author === 'string' ? feedObj.author.trim() : '';
      // The extension before 0.15.4 took the letter in someone's picture ("K"), or their account ("@k17"), for their name.
      const standsIn = (name: string) => [...name].length === 1 || /^@[A-Za-z0-9_.-]+$/.test(name);
      // A name of one character ("璵") is told from such a letter only when the old one is a Latin letter or an account.
      const isLatin = (name: string) => /^@?[A-Za-z0-9_.-]+$/.test(name);
      const nameIsBetter = standsIn(prevAuthor) && (!standsIn(nextAuthor) || (isLatin(prevAuthor) && !isLatin(nextAuthor)));
      if (!prevAuthor || isGenericAnonymousAuthor(prevAuthor) || nameIsBetter) {
        nextFeed.author = nextAuthor;
        changed = true;
      }
    }
    if (upd.dcardForum && !feedObj.dcardForum) {
      nextFeed.dcardForum = upd.dcardForum;
      changed = true;
    }
    if (upd.dcardForumName && !feedObj.dcardForumName) {
      nextFeed.dcardForumName = upd.dcardForumName;
      changed = true;
    }
    // Upgrade bare /p/<id> URL to /f/<forum>/p/<id> once the forum becomes known.
    if (upd.url) {
      const prevParsed = typeof feedObj.url === 'string' ? parseDcardPostUrl(feedObj.url) : null;
      const nextParsed = parseDcardPostUrl(upd.url);
      if (nextParsed?.forum && (!prevParsed || !prevParsed.forum)) {
        nextFeed.url = nextParsed.canonicalUrl;
        changed = true;
      }
    }
    // Upgrade forum-list excerpt to full article body when the article tab is opened (only if untouched excerpt),
    // preserving any Drive-archived photo/file blocks in `obj.content` and skipping no-op Markdown re-pushes.
    const incomingMd = (upd.markdown ?? '').trim();
    if (incomingMd) {
      const prevDoc = obj.content as NoteCard['content'] | undefined;
      const prevPlain = prevDoc ? plainText(prevDoc).trim() : '';
      const safeBodyMd = incomingMd.replace(/\(attachment:/gi, '(attachment\\:');
      const parsedDoc = fromMarkdown(safeBodyMd);
      const nextPlain = plainText(parsedDoc).trim();
      const countDocHttpUrls = (doc: NoteCard['content'] | undefined): number => {
        if (!doc) return 0;
        const urls = new Set<string>();
        const visit = (node: NoteCard['content']) => {
          if (node.type === 'text') {
            if (Array.isArray(node.marks)) {
              for (const m of node.marks) {
                if (m.type === 'link' && typeof m.attrs?.href === 'string' && /^https?:\/\//i.test(m.attrs.href)) {
                  urls.add(m.attrs.href);
                }
              }
            }
            if (typeof node.text === 'string') {
              for (const match of node.text.matchAll(/https?:\/\/[^\s<>"']+/gi)) {
                urls.add(match[0]);
              }
            }
          }
          if (Array.isArray(node.content)) {
            for (const child of node.content) visit(child);
          }
        };
        visit(doc);
        return urls.size;
      };
      const prevUrlCount = countDocHttpUrls(prevDoc);
      const nextUrlCount = countDocHttpUrls(parsedDoc);
      const prevCleanPrefix = prevPlain.replace(/(?:\.\.\.|…)+$/, '').trim().slice(0, Math.min(40, prevPlain.length));
      const untouchedByUser = !docHasUserEdits(prevDoc);
      const matchesExcerptOrShort =
        prevPlain.length <= 420 || (prevCleanPrefix.length > 0 && nextPlain.startsWith(prevCleanPrefix));
      const looksLikeExcerptUpgrade =
        (prevPlain.length === 0 && nextPlain.length > 0) ||
        (untouchedByUser &&
          matchesExcerptOrShort &&
          nextUrlCount > prevUrlCount &&
          nextPlain.length > prevPlain.length) ||
        (untouchedByUser &&
          prevPlain.length <= 420 &&
          nextPlain.length > prevPlain.length &&
          (nextPlain.length > prevPlain.length + 20 ||
            nextUrlCount > prevUrlCount ||
            (prevCleanPrefix.length > 0 && nextPlain.startsWith(prevCleanPrefix)))) ||
        (untouchedByUser &&
          nextPlain.length > prevPlain.length + 20 &&
          prevCleanPrefix.length > 0 &&
          nextPlain.startsWith(prevCleanPrefix));
      if (looksLikeExcerptUpgrade) {
        const archivedBlocks = collectSavedAttachmentBlocks(prevDoc);
        const candidateDoc = archivedBlocks.length
          ? { type: 'doc', content: [...archivedBlocks, ...(parsedDoc.content ?? [])] }
          : parsedDoc;
        if (JSON.stringify(candidateDoc) !== JSON.stringify(prevDoc)) {
          nextObj.content = candidateDoc;
          changed = true;
        }
      }
    }
    if (upd.images && upd.images.length > 0) {
      const archivedKeys = new Set<string>();
      if (Array.isArray(feedObj.archivedImages)) {
        for (const raw of feedObj.archivedImages) {
          if (typeof raw !== 'string' || !raw) continue;
          const k = feedImageDedupeKey(raw);
          if (k) archivedKeys.add(k);
        }
      }
      const prevImgs = Array.isArray(feedObj.images)
        ? feedObj.images.filter((u): u is string => typeof u === 'string')
        : [];
      const rankDcardVariant = (url: string): number => {
        if (/\/orig\.[a-z]+(?:[?#]|$)/i.test(url)) return 4;
        if (/\/full\.[a-z]+(?:[?#]|$)/i.test(url)) return 3;
        if (/\/1280\.[a-z]+(?:[?#]|$)/i.test(url)) return 2;
        if (/\/(?:640|320|160)\.[a-z]+(?:[?#]|$)/i.test(url)) return 1;
        if (/^https?:\/\/(?:megapx-assets|megapx)\.dcard\.tw\/(?:v1\/)?images\/[a-z0-9_-]{8,80}\/?$/i.test(url)) return 0;
        return 2;
      };
      const byKey = new Map<string, string>();
      const order: string[] = [];
      const pushImg = (img: string) => {
        const key = feedImageDedupeKey(img) || img;
        if (archivedKeys.has(key)) return;
        const existing = byKey.get(key);
        if (!existing) {
          byKey.set(key, img);
          order.push(key);
        } else if (rankDcardVariant(img) > rankDcardVariant(existing)) {
          byKey.set(key, img);
        }
      };
      for (const img of prevImgs) pushImg(img);
      for (const img of upd.images) pushImg(img);
      const mergedImgs = order.map((k) => byKey.get(k)!).slice(0, 6);
      if (
        mergedImgs.length !== prevImgs.length ||
        mergedImgs.some((img, idx) => img !== prevImgs[idx])
      ) {
        nextFeed.images = mergedImgs;
        changed = true;
      }
    }
    if (typeof upd.dcardLikeCount === 'number' && feedObj.dcardLikeCount !== upd.dcardLikeCount) {
      const prev = typeof feedObj.dcardLikeCount === 'number' ? feedObj.dcardLikeCount : -1;
      if (upd.dcardLikeCount > prev) {
        nextFeed.dcardLikeCount = upd.dcardLikeCount;
        changed = true;
      }
    }
    if (typeof upd.dcardCommentCount === 'number' && feedObj.dcardCommentCount !== upd.dcardCommentCount) {
      const prev = typeof feedObj.dcardCommentCount === 'number' ? feedObj.dcardCommentCount : -1;
      if (upd.dcardCommentCount > prev) {
        nextFeed.dcardCommentCount = upd.dcardCommentCount;
        changed = true;
      }
    }
    if (typeof upd.dcardCollectionCount === 'number' && feedObj.dcardCollectionCount !== upd.dcardCollectionCount) {
      const prev = typeof feedObj.dcardCollectionCount === 'number' ? feedObj.dcardCollectionCount : -1;
      if (upd.dcardCollectionCount > prev) {
        nextFeed.dcardCollectionCount = upd.dcardCollectionCount;
        changed = true;
      }
    }
    if (typeof upd.dcardImpressions === 'number' && feedObj.dcardImpressions !== upd.dcardImpressions) {
      const prev = typeof feedObj.dcardImpressions === 'number' ? feedObj.dcardImpressions : -1;
      if (upd.dcardImpressions > prev) {
        nextFeed.dcardImpressions = upd.dcardImpressions;
        // Clear any older, lower impression label so display never contradicts the fresher numeric count.
        const existingLabelCount = parseDcardImpressions(nextFeed.dcardImpressionLabel) ?? 0;
        if (nextFeed.dcardImpressionLabel && !upd.dcardImpressionLabel && upd.dcardImpressions > existingLabelCount) {
          delete nextFeed.dcardImpressionLabel;
        }
        changed = true;
      }
    }
    if (upd.dcardImpressionLabel && feedObj.dcardImpressionLabel !== upd.dcardImpressionLabel) {
      const prevParsed = Math.max(
        parseDcardImpressions(feedObj.dcardImpressionLabel) ?? 0,
        typeof nextFeed.dcardImpressions === 'number' ? nextFeed.dcardImpressions : 0,
      );
      const nextParsed = parseDcardImpressions(upd.dcardImpressionLabel) ?? 0;
      if (!feedObj.dcardImpressionLabel || nextParsed >= prevParsed) {
        nextFeed.dcardImpressionLabel = upd.dcardImpressionLabel;
        changed = true;
      }
    }
    if (upd.dcardAuthorGender && !feedObj.dcardAuthorGender) {
      nextFeed.dcardAuthorGender = upd.dcardAuthorGender;
      changed = true;
    }
    if (upd.dcardAuthorAvatar && feedObj.dcardAuthorAvatar !== upd.dcardAuthorAvatar) {
      nextFeed.dcardAuthorAvatar = upd.dcardAuthorAvatar;
      changed = true;
    }
    if (upd.dcardTopics && upd.dcardTopics.length > 0) {
      const prevTopics = sanitizeDcardTopics(feedObj.dcardTopics);
      if (JSON.stringify(prevTopics) !== JSON.stringify(upd.dcardTopics)) {
        nextFeed.dcardTopics = upd.dcardTopics;
        changed = true;
      }
    }
    if (upd.dcardQuotedPosts && upd.dcardQuotedPosts.length > 0) {
      const prevQuoted = sanitizeDcardQuotedPosts(feedObj.dcardQuotedPosts);
      const byId = new Map<string, DcardQuotedPost>();
      for (const q of prevQuoted) byId.set(q.postId, q);
      for (const q of upd.dcardQuotedPosts) byId.set(q.postId, { ...(byId.get(q.postId) ?? {}), ...q });
      const mergedQuoted = [...byId.values()].slice(0, 3);
      if (JSON.stringify(prevQuoted) !== JSON.stringify(mergedQuoted)) {
        nextFeed.dcardQuotedPosts = mergedQuoted;
        changed = true;
      }
    }
    if (upd.dcardComments && upd.dcardComments.length > 0) {
      const prevComments = sanitizeDcardComments(feedObj.dcardComments);
      const mergedComments = mergeDcardCommentsByFloor(prevComments, upd.dcardComments);
      if (JSON.stringify(prevComments) !== JSON.stringify(mergedComments)) {
        nextFeed.dcardComments = mergedComments;
        changed = true;
      }
    }
    if (
      typeof upd.dcardDetailSyncedAt === 'number' &&
      upd.dcardDetailSyncedAt > 0 &&
      (typeof feedObj.dcardDetailSyncedAt !== 'number' || upd.dcardDetailSyncedAt > feedObj.dcardDetailSyncedAt)
    ) {
      nextFeed.dcardDetailSyncedAt = upd.dcardDetailSyncedAt;
      changed = true;
    }
    if (!changed) continue;
    nextFeed.syncedAt = now;
    let nextPayload = JSON.stringify({ ...nextObj, feed: nextFeed });
    // If rich subcomments pushed the card payload past MAX_PAYLOAD_BYTES, trim nested replies gracefully instead of dropping the update.
    if (new TextEncoder().encode(nextPayload).byteLength > MAX_PAYLOAD_BYTES && Array.isArray(nextFeed.dcardComments)) {
      const trimmedSubs = (nextFeed.dcardComments as DcardComment[]).map((c) =>
        c.subComments?.length ? { ...c, subComments: c.subComments.slice(0, 3) } : c,
      );
      nextFeed.dcardComments = trimmedSubs;
      nextPayload = JSON.stringify({ ...nextObj, feed: nextFeed });
      if (new TextEncoder().encode(nextPayload).byteLength > MAX_PAYLOAD_BYTES) {
        nextFeed.dcardComments = trimmedSubs.map(({ subComments: _drop, ...rest }) => rest);
        nextPayload = JSON.stringify({ ...nextObj, feed: nextFeed });
      }
    }
    if (new TextEncoder().encode(nextPayload).byteLength > MAX_PAYLOAD_BYTES) continue;
    toApply.push({ id: r.id, seq: r.seq, payload: nextPayload });
  }

  if (!toApply.length) return { updated: 0, cardIds: [] };

  const stmts = [
    db.prepare(`UPDATE seq_counter SET value = value + ? WHERE id = 1`).bind(toApply.length),
    ...toApply.map((row, i) => {
      const offset = toApply.length - 1 - i;
      return db
        .prepare(
          `UPDATE cards
           SET payload = ?, updated_at = MAX(updated_at + 1, ?), seq = (SELECT value FROM seq_counter WHERE id = 1) - ?
           WHERE id = ? AND vault_id = ? AND deleted = 0 AND seq = ?
             AND EXISTS (SELECT 1 FROM vaults v WHERE v.id = cards.vault_id AND v.encryption IS NULL)
           RETURNING id`,
        )
        .bind(row.payload, now + i, offset, row.id, vaultId, row.seq);
    }),
  ];
  const results = await db.batch<{ id: string }>(stmts);
  const updatedIds: string[] = [];
  for (let i = 1; i < results.length; i++) {
    const hit = results[i]?.results?.[0];
    if (hit?.id) updatedIds.push(hit.id);
  }
  if (updatedIds.length > 0) {
    await notifyVaultMembers(db, [vaultId], updatedIds).catch(() => undefined);
  }
  return { updated: updatedIds.length, cardIds: updatedIds };
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIdx = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (nextIdx < items.length) {
      const idx = nextIdx++;
      results[idx] = await fn(items[idx]);
    }
  });
  await Promise.all(workers);
  return results;
}

/**
 * Polls a native Taiwan PTT board (`https://www.ptt.cc/bbs/<Board>/index.html`),
 * filters by push threshold & announcements, skips already-imported articles before fetching
 * full article HTML, and ingests new posts with full text, images, and push counts.
 */
async function syncPttBoardFeed(
  db: Database,
  feed: SpaceFeedRow,
  pttBoard: ParsedPttBoardUrl,
  fetcher: WebFetch,
  now: number,
  maxArticlesPerPoll = MAX_PTT_ARTICLES_PER_POLL,
  allowLookback = true,
): Promise<{ feed: SpaceFeedRow; imported: number; skipped: number; cardIds?: string[] }> {
  const fetched = await fetchFeedDocument(
    pttBoard.fetchUrl,
    fetcher,
    { etag: null, lastModified: null },
    { maxBytes: MAX_PTT_HTML_BYTES, onlyPttHost: true },
  );
  if (fetched.status === 'error') {
    const streak = feed.error_streak + 1;
    const nextPoll = now + backoffDelayMs(feed.interval_minutes, streak);
    const errText = fetched.message.slice(0, MAX_ERROR_CHARS);
    await db
      .prepare(
        `UPDATE space_feeds SET last_polled_at = ?, next_poll_at = ?, last_error = ?, error_streak = ?, updated_at = ? WHERE id = ?`,
      )
      .bind(now, nextPoll, errText, streak, now, feed.id)
      .run();
    await recordFeedFetchLog(db, {
      vaultId: feed.vault_id,
      feedId: feed.id,
      kind: 'board',
      platform: isFeedPlatform(feed.platform) ? feed.platform : 'rss',
      target: feed.title || feed.url || 'Feed',
      source: 'server',
      status: 'error',
      message: errText,
      at: now,
    });
    return {
      feed: { ...feed, last_polled_at: now, next_poll_at: nextPoll, last_error: errText, error_streak: streak, updated_at: now },
      imported: 0,
      skipped: 0,
    };
  }

  const nextPoll = now + feed.interval_minutes * 60_000;
  if (fetched.status === 'not_modified') {
    await db
      .prepare(
        `UPDATE space_feeds SET last_polled_at = ?, next_poll_at = ?, last_error = NULL, error_streak = 0, updated_at = ? WHERE id = ?`,
      )
      .bind(now, nextPoll, now, feed.id)
      .run();
    return {
      feed: { ...feed, last_polled_at: now, next_poll_at: nextPoll, last_error: null, error_streak: 0, updated_at: now },
      imported: 0,
      skipped: 0,
    };
  }

  const index = parsePttBoardIndex(fetched.body, pttBoard.board, now);
  // Note: www.ptt.cc serves 18+ boards (Gossiping, Beauty, etc.) with a client-side `<script>` containing `/ask/over18`
  // even on valid 200 OK board pages, so only treat it as an age gate when no board markup or entries were returned.
  const hasBoardMarkup =
    index.entries.length > 0 || index.prevPageUrl !== null || /r-list-container|r-ent/i.test(fetched.body);
  const hitAgeGate = !hasBoardMarkup && /over18-notice|over18-button|\/ask\/over18/i.test(fetched.body);
  if (hitAgeGate || !hasBoardMarkup) {
    const streak = feed.error_streak + 1;
    const backoffNext = now + backoffDelayMs(feed.interval_minutes, streak);
    const errText = hitAgeGate
      ? `PTT board "${pttBoard.board}" returned an age verification gate`
      : `Could not parse PTT board "${pttBoard.board}"`;
    await db
      .prepare(
        `UPDATE space_feeds SET last_polled_at = ?, next_poll_at = ?, last_error = ?, error_streak = ?, updated_at = ? WHERE id = ?`,
      )
      .bind(now, backoffNext, errText, streak, now, feed.id)
      .run();
    return {
      feed: { ...feed, last_polled_at: now, next_poll_at: backoffNext, last_error: errText, error_streak: streak, updated_at: now },
      imported: 0,
      skipped: 0,
    };
  }

  const allEntries = [...index.entries];
  const seenExtIds = new Set(allEntries.map((e) => e.externalId));
  const matchesFilter = (e: (typeof allEntries)[number]) => matchesPttBoardFilters(e, pttBoard);

  let matching = allEntries.filter(matchesFilter);

  const hasAnyFilter =
    pttBoard.minPush > 0 ||
    pttBoard.titleTags.length > 0 ||
    pttBoard.keywords.length > 0 ||
    pttBoard.authors.length > 0;

  // When any board filter is active on interactive sync and the latest page has few matches, look back 1 page.
  if (
    allowLookback &&
    hasAnyFilter &&
    matching.length < maxArticlesPerPoll &&
    index.prevPageUrl &&
    isPttHost(index.prevPageUrl)
  ) {
    const prevFetched = await fetchFeedDocument(
      index.prevPageUrl,
      fetcher,
      { etag: null, lastModified: null },
      { maxBytes: MAX_PTT_HTML_BYTES, onlyPttHost: true },
    );
    if (prevFetched.status === 'ok') {
      const prevIndex = parsePttBoardIndex(prevFetched.body, pttBoard.board, now);
      for (const e of prevIndex.entries) {
        if (seenExtIds.has(e.externalId)) continue;
        seenExtIds.add(e.externalId);
        if (matchesFilter(e)) matching.push(e);
      }
    }
  }

  // Skip already-imported articles BEFORE fetching individual article pages (using json_each to avoid D1's 100-param limit).
  const existingIds = new Set<string>();
  if (matching.length > 0) {
    const extIdsJson = JSON.stringify(matching.map((e) => e.externalId));
    const { results: existingRows } = await db
      .prepare(
        `SELECT external_id FROM space_feed_items WHERE vault_id = ? AND external_id IN (SELECT value FROM json_each(?))`,
      )
      .bind(feed.vault_id, extIdsJson)
      .all<{ external_id: string }>();
    for (const r of existingRows) existingIds.add(r.external_id);
    if (existingIds.size > 0) {
      await touchSeenFeedItems(db, feed.vault_id, [...existingIds], now).run();

      // Refresh push badges on already-imported articles from page 1 using zero extra HTTP requests.
      const pushRefreshes = matching
        .filter((e) => existingIds.has(e.externalId) && (e.pushScore !== 0 || e.pushLabel !== ''))
        .sort((a, b) => b.publishedAt - a.publishedAt)
        .slice(0, MAX_PTT_PUSH_REFRESH_PER_SYNC)
        .map((e) => ({
          externalId: e.externalId,
          pttPushLabel: e.pushLabel,
          pttPushScore: e.pushScore,
        }));
      if (pushRefreshes.length > 0) {
        await refreshExistingPttCardMetrics(db, feed.vault_id, pushRefreshes, now).catch(() => undefined);
      }
    }
  }

  const unimported = matching
    .filter((e) => !existingIds.has(e.externalId))
    .sort((a, b) => b.publishedAt - a.publishedAt)
    .slice(0, maxArticlesPerPoll);

  const fetchedItems = await mapWithConcurrency(
    unimported,
    PTT_ARTICLE_CONCURRENCY,
    async (entry): Promise<{ item: ParsedFeedItem; platform: FeedPlatform } | null> => {
      const artRes = await fetchFeedDocument(
        entry.url,
        fetcher,
        { etag: null, lastModified: null },
        { maxBytes: MAX_PTT_HTML_BYTES, onlyPttHost: true },
      );
      if (artRes.status === 'ok') {
        const parsed = parsePttArticleHtml(artRes.body, entry.url, now, { skipComments: true });
        if (parsed) {
          const totalComments = parsed.pushCount + parsed.booCount + parsed.arrowCount;
          const hasComments = totalComments > 0;
          return {
            platform: 'ptt' as const,
            item: {
              externalId: entry.externalId,
              title: parsed.title || entry.title,
              markdown: parsed.markdown,
              ...(parsed.hasStyles ? { contentDoc: parsed.contentDoc } : {}),
              url: parsed.url,
              author: parsed.author || entry.author,
              publishedAt: parsed.publishedAt || entry.publishedAt,
              images: parsed.images,
              pttBoard: pttBoard.board,
              pttPushLabel: hasComments ? parsed.pushLabel : entry.pushLabel,
              pttPushScore: hasComments ? parsed.netScore : entry.pushScore,
              pttCommentCount: totalComments,
            },
          };
        }
      }
      // Skip transient article fetch errors so the next poll can retry instead of permanently importing an empty stub.
      return null;
    },
  );
  const items = fetchedItems.filter((x): x is { item: ParsedFeedItem; platform: FeedPlatform } => x !== null);

  const result = await ingestFeedItems(db, feed, items, now);
  const lastErr = result.rejected > 0 ? `Could not save ${result.rejected} feed item(s); will retry` : null;

  await db
    .prepare(
      `UPDATE space_feeds
       SET last_polled_at = ?, next_poll_at = ?, last_error = ?, error_streak = 0,
           last_item_count = last_item_count + ?, updated_at = ?
       WHERE id = ?`,
    )
    .bind(now, nextPoll, lastErr, result.imported, now, feed.id)
    .run();

  const updated = (await db.prepare(`SELECT * FROM space_feeds WHERE id = ?`).bind(feed.id).first<SpaceFeedRow>()) ?? {
    ...feed,
    last_polled_at: now,
    next_poll_at: nextPoll,
    last_error: lastErr,
    error_streak: 0,
    last_item_count: feed.last_item_count + result.imported,
    updated_at: now,
  };

  await recordFeedFetchLog(db, {
    vaultId: feed.vault_id,
    feedId: feed.id,
    kind: 'board',
    platform: 'ptt',
    target: `PTT ${pttBoard.board}`,
    source: 'server',
    status: lastErr ? 'error' : 'ok',
    imported: result.imported,
    count: items.length,
    message: lastErr,
    at: now,
  });

  return {
    feed: updated,
    imported: result.imported,
    skipped: existingIds.size + result.skipped,
    cardIds: result.cardIds,
  };
}

/** Fetches one RSS/Atom/JSON feed (or native PTT board), imports new posts into its Space, and updates poll metadata. */
export async function syncSpaceFeed(
  db: Database,
  feed: SpaceFeedRow,
  fetcher: WebFetch,
  now: number,
  opts: {
    ignoreConditional?: boolean;
    autoTitle?: boolean;
    allowDiscover?: boolean;
    explicitPlatform?: boolean;
    maxPttArticlesPerPoll?: number;
    allowPttLookback?: boolean;
  } = {},
): Promise<{ feed: SpaceFeedRow; imported: number; skipped: number; cardIds?: string[]; duplicateUrl?: string }> {
  if (feed.kind !== 'rss' || !feed.url) {
    return { feed, imported: 0, skipped: 0 };
  }

  const writable = await userCanAdminUnencryptedVault(db, feed.vault_id, feed.user_id);
  if (!writable) {
    const nextPoll = now + Math.max(feed.interval_minutes, 60) * 60_000;
    const msg = 'Paused: space is encrypted or feed owner is no longer a space admin';
    await db
      .prepare(
        `UPDATE space_feeds SET paused = 1, last_polled_at = ?, next_poll_at = ?, last_error = ?, updated_at = ? WHERE id = ?`,
      )
      .bind(now, nextPoll, msg, now, feed.id)
      .run();
    return {
      feed: { ...feed, paused: 1, last_polled_at: now, next_poll_at: nextPoll, last_error: msg, updated_at: now },
      imported: 0,
      skipped: 0,
    };
  }

  if (isDirectDcardHost(feed.url)) {
    const nextPoll = now + Math.max(feed.interval_minutes, 60) * 60_000;
    await db
      .prepare(
        `UPDATE space_feeds SET paused = 1, last_polled_at = ?, next_poll_at = ?, last_error = ?, updated_at = ? WHERE id = ?`,
      )
      .bind(now, nextPoll, DIRECT_DCARD_ERROR.slice(0, MAX_ERROR_CHARS), now, feed.id)
      .run();
    return {
      feed: {
        ...feed,
        paused: 1,
        last_polled_at: now,
        next_poll_at: nextPoll,
        last_error: DIRECT_DCARD_ERROR.slice(0, MAX_ERROR_CHARS),
        updated_at: now,
      },
      imported: 0,
      skipped: 0,
    };
  }

  const pttBoard = parsePttBoardUrl(feed.url);
  if (pttBoard) {
    return syncPttBoardFeed(
      db,
      feed,
      pttBoard,
      fetcher,
      now,
      opts.maxPttArticlesPerPoll ?? MAX_PTT_ARTICLES_PER_POLL,
      opts.allowPttLookback ?? true,
    );
  }

  const fetched = await fetchFeedDocument(feed.url, fetcher, {
    etag: opts.ignoreConditional ? null : feed.etag,
    lastModified: opts.ignoreConditional ? null : feed.last_modified,
  });

  if (fetched.status === 'error') {
    const streak = feed.error_streak + 1;
    const nextPoll = now + backoffDelayMs(feed.interval_minutes, streak);
    const errText = fetched.message.slice(0, MAX_ERROR_CHARS);
    await db
      .prepare(
        `UPDATE space_feeds SET last_polled_at = ?, next_poll_at = ?, last_error = ?, error_streak = ?, updated_at = ? WHERE id = ?`,
      )
      .bind(now, nextPoll, errText, streak, now, feed.id)
      .run();
    await recordFeedFetchLog(db, {
      vaultId: feed.vault_id,
      feedId: feed.id,
      kind: 'board',
      platform: isFeedPlatform(feed.platform) ? feed.platform : 'rss',
      target: feed.title || feed.url || 'Feed',
      source: 'server',
      status: 'error',
      message: errText,
      at: now,
    });
    return {
      feed: { ...feed, last_polled_at: now, next_poll_at: nextPoll, last_error: errText, error_streak: streak, updated_at: now },
      imported: 0,
      skipped: 0,
    };
  }

  const nextPoll = now + feed.interval_minutes * 60_000;
  if (fetched.status === 'not_modified') {
    await db
      .prepare(
        `UPDATE space_feeds SET etag = ?, last_modified = ?, last_polled_at = ?, next_poll_at = ?, last_error = NULL, error_streak = 0, updated_at = ? WHERE id = ?`,
      )
      .bind(fetched.etag, fetched.lastModified, now, nextPoll, now, feed.id)
      .run();
    return {
      feed: {
        ...feed,
        etag: fetched.etag,
        last_modified: fetched.lastModified,
        last_polled_at: now,
        next_poll_at: nextPoll,
        last_error: null,
        error_streak: 0,
        updated_at: now,
      },
      imported: 0,
      skipped: 0,
    };
  }

  let activeFeed = feed;
  let activeFetched = fetched;
  let parsed = parseFeedDocument(fetched.body, fetched.finalUrl, now);

  if (!parsed && opts.allowDiscover) {
    // Feedly-style URL auto-discovery: probe up to 3 <link rel="alternate"> candidates before mutating `space_feeds.url`.
    const discovered = discoverFeedLinks(fetched.body, fetched.finalUrl);
    let probed = 0;
    let dupCandidateUrl: string | undefined;
    for (const candidate of discovered) {
      if (probed >= 3) break;
      if (!isPublicWebUrl(candidate.url) || candidate.url === feed.url || candidate.url === fetched.finalUrl) continue;
      probed++;
      const candFetched = await fetchFeedDocument(candidate.url, fetcher, { etag: null, lastModified: null });
      if (candFetched.status !== 'ok') continue;
      const candParsed = parseFeedDocument(candFetched.body, candFetched.finalUrl, now);
      if (!candParsed) continue;

      const resolvedUrl = candFetched.finalUrl;
      const dup = await db
        .prepare(`SELECT id FROM space_feeds WHERE vault_id = ? AND kind = 'rss' AND url IN (?, ?) AND id != ?`)
        .bind(feed.vault_id, candidate.url, resolvedUrl, feed.id)
        .first<{ id: string }>();
      if (dup) {
        dupCandidateUrl = dupCandidateUrl ?? candidate.url;
        continue;
      }

      const nextPlatform = opts.explicitPlatform
        ? feed.platform
        : detectFeedPlatform(resolvedUrl, candParsed.title ?? candidate.title ?? feed.title);
      const nextTitle = opts.autoTitle && (candParsed.title || candidate.title)
        ? (candParsed.title || candidate.title || feed.title).slice(0, MAX_TITLE_CHARS)
        : feed.title;
      try {
        await db
          .prepare(`UPDATE space_feeds SET url = ?, platform = ?, title = ?, updated_at = ? WHERE id = ?`)
          .bind(resolvedUrl, nextPlatform, nextTitle, now, feed.id)
          .run();
      } catch (err) {
        if (/UNIQUE constraint failed/i.test(err instanceof Error ? err.message : String(err))) {
          dupCandidateUrl = dupCandidateUrl ?? resolvedUrl;
          continue;
        }
        throw err;
      }
      activeFeed = { ...feed, url: resolvedUrl, platform: nextPlatform, title: nextTitle };
      activeFetched = candFetched;
      parsed = candParsed;
      break;
    }

    if (!parsed && dupCandidateUrl) {
      return { feed, imported: 0, skipped: 0, duplicateUrl: dupCandidateUrl };
    }
  }

  if (!parsed) {
    const streak = feed.error_streak + 1;
    const backoffNext = now + backoffDelayMs(feed.interval_minutes, streak);
    const errText = 'Unrecognized feed format (expected RSS, Atom, or JSON Feed)';
    await db
      .prepare(
        `UPDATE space_feeds SET last_polled_at = ?, next_poll_at = ?, last_error = ?, error_streak = ?, updated_at = ? WHERE id = ?`,
      )
      .bind(now, backoffNext, errText, streak, now, feed.id)
      .run();
    return {
      feed: { ...feed, last_polled_at: now, next_poll_at: backoffNext, last_error: errText, error_streak: streak, updated_at: now },
      imported: 0,
      skipped: 0,
    };
  }

  // Keep only the newest MAX_IMPORT_PER_POLL items so subscribing to a massive archive doesn't flood the Space.
  const newest = [...parsed.items]
    .sort((a, b) => b.publishedAt - a.publishedAt)
    .slice(0, MAX_IMPORT_PER_POLL);

  const urlHost = new URL(activeFeed.url!).hostname;
  const shouldUseParsedTitle = opts.autoTitle || (!activeFeed.last_polled_at && (!activeFeed.title || activeFeed.title === urlHost));
  const resolvedTitle =
    (shouldUseParsedTitle && parsed.title ? parsed.title.slice(0, MAX_TITLE_CHARS) : activeFeed.title) || urlHost;

  const rssHubDcardForum =
    activeFeed.platform === 'dcard' && activeFeed.url
      ? parseDcardRssHubForum(activeFeed.url, resolvedTitle)
      : null;

  const result = await ingestFeedItems(
    db,
    { ...activeFeed, title: resolvedTitle },
    newest.map((item) => ({
      item:
        rssHubDcardForum && !item.dcardForum
          ? {
              ...item,
              dcardForum: rssHubDcardForum,
              dcardForumName: item.dcardForumName || dcardForumDisplayName(rssHubDcardForum),
            }
          : item,
    })),
    now,
  );

  // If any claimed items were rejected by pushRecords, don't advance conditional headers so a later poll can retry.
  const nextEtag = result.rejected > 0 ? activeFeed.etag : activeFetched.etag;
  const nextLastMod = result.rejected > 0 ? activeFeed.last_modified : activeFetched.lastModified;
  const lastErr = result.rejected > 0 ? `Could not save ${result.rejected} feed item(s); will retry` : null;

  // Only overwrite `title` when auto-titling actually resolved a parsed feed title, so concurrent admin renames are never reverted.
  const writeTitle = shouldUseParsedTitle && !!parsed.title && resolvedTitle !== activeFeed.title;
  if (writeTitle) {
    await db
      .prepare(
        `UPDATE space_feeds
         SET title = ?, etag = ?, last_modified = ?, last_polled_at = ?, next_poll_at = ?, last_error = ?,
             error_streak = 0, last_item_count = last_item_count + ?, updated_at = ?
         WHERE id = ?`,
      )
      .bind(resolvedTitle, nextEtag, nextLastMod, now, nextPoll, lastErr, result.imported, now, activeFeed.id)
      .run();
  } else {
    await db
      .prepare(
        `UPDATE space_feeds
         SET etag = ?, last_modified = ?, last_polled_at = ?, next_poll_at = ?, last_error = ?,
             error_streak = 0, last_item_count = last_item_count + ?, updated_at = ?
         WHERE id = ?`,
      )
      .bind(nextEtag, nextLastMod, now, nextPoll, lastErr, result.imported, now, activeFeed.id)
      .run();
  }

  const updated = (await db.prepare(`SELECT * FROM space_feeds WHERE id = ?`).bind(activeFeed.id).first<SpaceFeedRow>()) ?? {
    ...activeFeed,
    title: resolvedTitle,
    etag: nextEtag,
    last_modified: nextLastMod,
    last_polled_at: now,
    next_poll_at: nextPoll,
    last_error: lastErr,
    error_streak: 0,
    last_item_count: activeFeed.last_item_count + result.imported,
    updated_at: now,
  };

  await recordFeedFetchLog(db, {
    vaultId: activeFeed.vault_id,
    feedId: activeFeed.id,
    kind: 'board',
    platform: isFeedPlatform(activeFeed.platform) ? activeFeed.platform : 'rss',
    target: resolvedTitle,
    source: 'server',
    status: lastErr ? 'error' : 'ok',
    imported: result.imported,
    count: newest.length,
    message: lastErr,
    at: now,
  });

  return {
    feed: updated,
    imported: result.imported,
    skipped: result.skipped,
    cardIds: result.cardIds,
  };
}

/** Cron entrypoint: polls up to 5 due RSS/Atom/JSON feeds concurrently per 5-minute tick with poison-pill backoff protection. */
export async function pollDueSpaceFeeds(
  env: Pick<Bindings, 'DB'>,
  now: number,
  fetcher: WebFetch = (url, init) => fetch(url, init),
): Promise<{ polled: number; imported: number }> {
  const { results } = await env.DB.prepare(
    `SELECT * FROM space_feeds
     WHERE kind = 'rss' AND paused = 0 AND next_poll_at <= ?
     ORDER BY next_poll_at ASC
     LIMIT ?`,
  )
    .bind(now, MAX_CRON_FEEDS_PER_TICK)
    .all<SpaceFeedRow>();

  const ownerIds = [...new Set(results.map((r) => r.user_id))];
  const ownerTaste = new Map<
    string,
    {
      sourceStats: Record<string, FeedSourceStat>;
      sourceWeights: Record<string, number>;
      readingBudget: FeedReadingBudget;
    }
  >();
  if (ownerIds.length) {
    const { results: tasteRows } = await env.DB.prepare(
      `SELECT user_id, source_stats, source_weights, reading_budget FROM feed_taste_profiles WHERE user_id IN (SELECT value FROM json_each(?))`,
    )
      .bind(JSON.stringify(ownerIds))
      .all<{ user_id: string; source_stats: string | null; source_weights: string | null; reading_budget: string | null }>()
      .catch(() => ({ results: [] }));
    for (const tr of tasteRows) {
      let sourceStats: Record<string, FeedSourceStat> = {};
      let sourceWeights: Record<string, number> = {};
      let readingBudget: FeedReadingBudget = { emaDailyReads: 0, todayDay: '', todayReads: 0 };
      try {
        if (tr.source_stats) sourceStats = sanitizeSourceStats(JSON.parse(tr.source_stats));
      } catch {
        // Ignore malformed JSON.
      }
      try {
        if (tr.source_weights) sourceWeights = sanitizeWeightMap(JSON.parse(tr.source_weights), -3, 3, normalizeSourceKey);
      } catch {
        // Ignore malformed JSON.
      }
      try {
        if (tr.reading_budget) readingBudget = sanitizeReadingBudget(JSON.parse(tr.reading_budget));
      } catch {
        // Ignore malformed JSON.
      }
      ownerTaste.set(tr.user_id, { sourceStats, sourceWeights, readingBudget });
    }
  }

  // Cap total PTT article fetches across all due boards in one 5-minute tick to stay within Workers Free Tier subrequest/CPU budgets.
  const pttFeedsCount = results.filter((r) => !!r.url && parsePttBoardUrl(r.url) !== null).length;
  const perBoardPttCap = pttFeedsCount > 0 ? Math.max(1, Math.min(MAX_PTT_ARTICLES_PER_CRON, Math.floor(MAX_PTT_ARTICLES_PER_CRON_TICK / pttFeedsCount))) : MAX_PTT_ARTICLES_PER_CRON;

  const settled = await mapWithConcurrency(results, CRON_FEED_CONCURRENCY, async (row) => {
    try {
      const outcome = await syncSpaceFeed(env.DB, row, fetcher, now, {
        maxPttArticlesPerPoll: perBoardPttCap,
        allowPttLookback: false,
      });
      // Adapt next_poll_at to the user's engagement with this board/source & overall reading cadence.
      if (outcome.feed.error_streak === 0 && !outcome.feed.paused && !outcome.feed.last_error) {
        const taste = ownerTaste.get(row.user_id);
        if (taste) {
          const liveFeed = outcome.feed;
          const pttParsed = liveFeed.url ? parsePttBoardUrl(liveFeed.url) : null;
          const platform = isFeedPlatform(liveFeed.platform) ? liveFeed.platform : 'web';
          const dcardForum = platform === 'dcard' ? parseDcardRssHubForum(liveFeed.url, liveFeed.title) ?? undefined : undefined;
          const srcKey = feedSourceKey({
            platform,
            url: liveFeed.url ?? undefined,
            source: liveFeed.title,
            pttBoard: pttParsed?.board,
            dcardForum,
          });
          const adaptiveMin = computeAdaptivePollMinutes({
            baseMinutes: liveFeed.interval_minutes,
            sourceStat: srcKey ? taste.sourceStats[srcKey] : undefined,
            explicitWeight: srcKey ? taste.sourceWeights[srcKey] : undefined,
            lastImported: outcome.imported,
            readingBudget: taste.readingBudget,
            now,
          });
          if (adaptiveMin !== liveFeed.interval_minutes) {
            const adaptiveNext = now + adaptiveMin * 60_000;
            await env.DB.prepare(`UPDATE space_feeds SET next_poll_at = ? WHERE id = ? AND paused = 0 AND error_streak = 0`)
              .bind(adaptiveNext, liveFeed.id)
              .run()
              .catch(() => undefined);
          }
        }
      }
      return outcome;
    } catch (err) {
      // Never leave a crashing feed stuck at the front of the cron queue.
      const streak = row.error_streak + 1;
      const nextPoll = now + backoffDelayMs(row.interval_minutes, streak);
      const msg = (err instanceof Error ? err.message : 'Unexpected sync error').slice(0, MAX_ERROR_CHARS);
      await env.DB.prepare(
        `UPDATE space_feeds SET last_polled_at = ?, next_poll_at = ?, last_error = ?, error_streak = ?, updated_at = ? WHERE id = ?`,
      )
        .bind(now, nextPoll, msg, streak, now, row.id)
        .run()
        .catch(() => undefined);
      return { feed: row, imported: 0, skipped: 0 };
    }
  });

  let imported = 0;
  for (const s of settled) imported += s.imported;
  return { polled: results.length, imported };
}

const MAX_PRUNE_PER_VAULT = 100;

function hasSavedAttachmentNode(node: unknown): boolean {
  if (!node || typeof node !== 'object') return false;
  const n = node as { type?: unknown; content?: unknown };
  if (n.type === 'photo' || n.type === 'file') return true;
  if (Array.isArray(n.content)) {
    for (const child of n.content) {
      if (hasSavedAttachmentNode(child)) return true;
    }
  }
  return false;
}

/**
 * Daily cleanup for per-Space feed retention (`chat_settings.feed.retentionDays`):
 * soft-deletes old untouched feed-imported notes while bumping `seq_counter` and waking live clients.
 * Anything the user acted on (pinned, converted to todo, tagged, reacted, archived, commented, reminded,
 * shared, edited recently, or with photos/files saved to Drive) is kept forever.
 */
const MAX_PRUNE_VAULTS_PER_TICK = 25;

export async function pruneExpiredFeedCards(db: Database, now: number): Promise<number> {
  // Select only retention-enabled vaults that actually contain old feed cards, rotated via RANDOM() so vaults beyond
  // the oldest 25 are never permanently starved across daily cron ticks.
  const { results: vaults } = await db
    .prepare(
      `SELECT v.id, v.chat_settings FROM vaults v
       WHERE v.encryption IS NULL
         AND v.chat_settings LIKE '%"retentionDays"%'
         AND EXISTS (
           SELECT 1 FROM cards c
           WHERE c.vault_id = v.id AND c.deleted = 0
             AND substr(c.payload, 1, 1) = '{'
             AND json_valid(c.payload)
             AND json_type(c.payload, '$.feed') = 'object'
             AND c.updated_at < ?
         )
       ORDER BY RANDOM()
       LIMIT ?`,
    )
    .bind(now - 86_400_000, MAX_PRUNE_VAULTS_PER_TICK)
    .all<{ id: string; chat_settings: string | null }>();

  let prunedTotal = 0;
  const touchedVaults: string[] = [];
  const prunedCardIds: string[] = [];

  for (const v of vaults) {
    let parsedChat: ReturnType<typeof parseVaultChatSettings> = null;
    try {
      parsedChat = v.chat_settings ? parseVaultChatSettings(JSON.parse(v.chat_settings)) : null;
    } catch {
      parsedChat = null;
    }
    const days = parsedChat?.feed?.retentionDays ?? 0;
    if (!days || days <= 0) continue;

    const cutoff = now - days * 86_400_000;
    let candidates: { id: string; seq: number; payload: string; updated_at: number }[] = [];
    try {
      // Push all eligibility & JSON guards into SQL so partial index `idx_cards_feed_vault_created` is used,
      // stray non-JSON rows cannot throw, and kept tagged/reacted/Drive-saved cards never starve the LIMIT window.
      const res = await db
        .prepare(
          `SELECT c.id, c.seq, c.payload, c.updated_at FROM cards c
           WHERE c.vault_id = ? AND c.deleted = 0
             AND substr(c.payload, 1, 1) = '{'
             AND json_valid(c.payload)
             AND json_type(c.payload, '$.feed') = 'object'
             AND json_extract(c.payload, '$.type') = 'note'
             AND coalesce(json_extract(c.payload, '$.pinnedAt'), 0) <= 0
             AND coalesce(json_extract(c.payload, '$.archived'), 0) = 0
             AND coalesce(json_extract(c.payload, '$.viewOnly'), 0) = 0
             AND coalesce(json_array_length(c.payload, '$.tags'), 0) = 0
             AND (json_type(c.payload, '$.reactions') IS NULL OR NOT EXISTS (SELECT 1 FROM json_each(c.payload, '$.reactions')))
             AND c.payload NOT LIKE '%"type":"photo"%'
             AND c.payload NOT LIKE '%"type":"file"%'
             AND c.updated_at < ?
             AND coalesce(json_extract(c.payload, '$.createdAt'), 0) < ?
             AND NOT EXISTS (SELECT 1 FROM comments cm WHERE cm.card_id = c.id)
             AND NOT EXISTS (SELECT 1 FROM entry_reminders er WHERE er.card_id = c.id)
             AND NOT EXISTS (SELECT 1 FROM card_shares cs WHERE cs.card_id = c.id)
             AND NOT EXISTS (
               SELECT 1 FROM feed_feedback ff
               JOIN vault_access va ON va.vault_id = c.vault_id AND va.user_id = ff.user_id
               WHERE ff.card_id = c.id AND ff.saved = 1
             )
           ORDER BY coalesce(json_extract(c.payload, '$.createdAt'), c.updated_at) ASC
           LIMIT ?`,
        )
        .bind(v.id, cutoff, cutoff, MAX_PRUNE_PER_VAULT * 2)
        .all<{ id: string; seq: number; payload: string; updated_at: number }>();
      candidates = res.results;
    } catch {
      continue;
    }

    const toPrune: { id: string; seq: number }[] = [];
    for (const c of candidates) {
      if (toPrune.length >= MAX_PRUNE_PER_VAULT) break;
      try {
        const obj = JSON.parse(c.payload) as {
          type?: unknown;
          createdAt?: unknown;
          pinnedAt?: unknown;
          archived?: unknown;
          viewOnly?: unknown;
          tags?: unknown;
          reactions?: unknown;
          content?: unknown;
          feed?: unknown;
        };
        if (!obj || typeof obj !== 'object' || !obj.feed || obj.type !== 'note') continue;
        if (typeof obj.pinnedAt === 'number' && obj.pinnedAt > 0) continue;
        if (obj.archived || obj.viewOnly) continue;
        if (Array.isArray(obj.tags) && obj.tags.length > 0) continue;
        if (obj.reactions && typeof obj.reactions === 'object' && Object.keys(obj.reactions).length > 0) continue;
        if (hasSavedAttachmentNode(obj.content)) continue;
        const createdAt = typeof obj.createdAt === 'number' ? obj.createdAt : c.updated_at;
        if (Math.max(createdAt, c.updated_at) < cutoff) {
          toPrune.push({ id: c.id, seq: c.seq });
        }
      } catch {
        continue;
      }
    }
    if (!toPrune.length) continue;

    // Optimistic `AND seq = ?` prevents overwriting a concurrent pin, edit, or Save-to-Drive.
    const stmts = [
      db.prepare(`UPDATE seq_counter SET value = value + ? WHERE id = 1`).bind(toPrune.length),
      ...toPrune.map((row, i) => {
        const offset = toPrune.length - 1 - i;
        return db
          .prepare(
            `UPDATE cards
             SET deleted = 1, updated_at = ?, seq = (SELECT value FROM seq_counter WHERE id = 1) - ?
             WHERE id = ? AND vault_id = ? AND deleted = 0 AND seq = ?
               AND NOT EXISTS (
                 SELECT 1 FROM feed_feedback ff
                 JOIN vault_access va ON va.vault_id = cards.vault_id AND va.user_id = ff.user_id
                 WHERE ff.card_id = cards.id AND ff.saved = 1
               )
             RETURNING id`,
          )
          .bind(now, offset, row.id, v.id, row.seq);
      }),
    ];
    const results = await db.batch<{ id: string }>(stmts);
    let prunedHere = 0;
    for (let i = 1; i < results.length; i++) {
      const hit = results[i]?.results?.[0];
      if (hit?.id) {
        prunedHere++;
        prunedCardIds.push(hit.id);
      }
    }
    if (prunedHere > 0) {
      prunedTotal += prunedHere;
      touchedVaults.push(v.id);
    }
  }

  if (prunedCardIds.length > 0) {
    const idsJson = JSON.stringify(prunedCardIds);
    const vaultsJson = JSON.stringify(touchedVaults);
    await db
      .batch([
        db.prepare(`DELETE FROM feed_card_ai WHERE card_id IN (SELECT value FROM json_each(?))`).bind(idsJson),
        db.prepare(`DELETE FROM feed_feedback WHERE card_id IN (SELECT value FROM json_each(?))`).bind(idsJson),
        db
          .prepare(
            `DELETE FROM feed_briefings
             WHERE user_id IN (
               SELECT user_id FROM vault_members WHERE vault_id IN (SELECT value FROM json_each(?))
               UNION
               SELECT owner_id FROM vaults WHERE id IN (SELECT value FROM json_each(?))
             )`,
          )
          .bind(vaultsJson, vaultsJson),
      ])
      .catch(() => undefined);
  }

  if (touchedVaults.length > 0) {
    await notifyVaultMembers(db, touchedVaults, prunedCardIds).catch(() => undefined);
  }
  await db
    .prepare(`DELETE FROM ptt_comments_snapshots WHERE fetched_at < ?`)
    .bind(now - BBS_SNAPSHOT_RETENTION_MS)
    .run()
    .catch(() => undefined);
  return prunedTotal;
}

function normalizePushedItem(
  raw: unknown,
  now: number,
  feedPlatform?: FeedPlatform | null,
): { item: ParsedFeedItem; platform?: FeedPlatform; pttSnapshot?: PttSnapshotInput; commentsOnly?: boolean } | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const rawExternalId = typeof o.externalId === 'string' ? o.externalId.trim().slice(0, 240) : '';
  if (!rawExternalId) return null;

  const title = typeof o.title === 'string' ? o.title.replace(/\s+/g, ' ').trim().slice(0, 240) : '';
  const rawHtml = typeof o.html === 'string' ? o.html.slice(0, MAX_PUSH_HTML_CHARS) : '';
  const rawMd = typeof o.markdown === 'string' ? o.markdown : typeof o.text === 'string' ? o.text : '';
  const url =
    typeof o.url === 'string' && isPublicWebUrl(o.url.trim())
      ? (() => {
          try {
            return new URL(o.url.trim()).href;
          } catch {
            return undefined;
          }
        })()
      : undefined;
  const markdown = rawMd ? rawMd.trim().slice(0, 8_000) : rawHtml ? feedHtmlToMarkdown(rawHtml, url) : '';
  // Dcard's badge for a first post under a job title, "成為 工程師 的第一篇內容", came with the title from the extension
  // before 0.15.4: only the title is the author's.
  const rawAuthor =
    typeof o.author === 'string'
      ? o.author.replace(/\s+/g, ' ').trim().replace(/^成為\s*(.+?)\s*的第一篇內容(?:\s*\1)?$/, '$1').slice(0, 120)
      : undefined;
  const author =
    rawAuthor &&
    !/^\[object\s+\w+\]$/i.test(rawAuthor) &&
    !/^\d+(?:[.,]\d+)?\s*[kKmM萬億]?\+?\s*(?:次(?:曝光|瀏覽|觀看|閱讀|點擊|查看)|人(?:看過|瀏覽|觀看)|views?|impressions?)$/i.test(rawAuthor)
      ? rawAuthor
      : undefined;

  let publishedAt = now;
  if (typeof o.publishedAt === 'number' && Number.isFinite(o.publishedAt) && o.publishedAt > 0) {
    const ms = o.publishedAt < 1e12 ? Math.round(o.publishedAt * 1000) : Math.round(o.publishedAt);
    if (ms >= MIN_VALID_EPOCH_MS) publishedAt = ms;
  } else if (typeof o.publishedAt === 'string' && o.publishedAt.trim()) {
    const parsed = Date.parse(o.publishedAt.trim());
    if (Number.isFinite(parsed) && parsed >= MIN_VALID_EPOCH_MS) publishedAt = parsed;
  }

  const images: string[] = [];
  if (Array.isArray(o.images)) {
    const seenKeys = new Set<string>();
    for (const img of o.images) {
      if (typeof img !== 'string') continue;
      const trimmed = img.trim();
      if ((!trimmed.startsWith('https://') && !trimmed.startsWith('http://')) || !isPublicWebUrl(trimmed)) continue;
      let normalizedImg = '';
      try {
        normalizedImg = new URL(trimmed).href;
      } catch {
        continue;
      }
      const dedupeKey = feedImageDedupeKey(normalizedImg) || normalizedImg;
      if (
        (normalizedImg.startsWith('https://') || normalizedImg.startsWith('http://')) &&
        !isShortMediaHostedUrl(normalizedImg) &&
        !seenKeys.has(dedupeKey)
      ) {
        seenKeys.add(dedupeKey);
        images.push(normalizedImg);
        if (images.length >= 6) break;
      }
    }
  }

  const isCommentsOnly = o.commentsOnly === true;
  const hasRawDcardComments = Array.isArray(o.dcardComments) && o.dcardComments.length > 0;
  if (!title && !markdown && !images.length && !url && !(isCommentsOnly && hasRawDcardComments)) return null;
  const platform = isFeedPlatform(o.platform) ? o.platform : undefined;
  const parsedPttUrl = url ? parsePttArticleUrl(url) : null;
  const parsedDcardUrl = url ? parseDcardPostUrl(url) : null;
  // Canonicalize PTT bridge externalId board casing (`ptt:<Board>:<articleId>`) and Dcard post-ID externalId (`dcard:<postId>`).
  const externalId = parsedDcardUrl
    ? canonicalDcardExternalId(parsedDcardUrl.postId) || rawExternalId
    : parsedPttUrl && /^ptt:[^:]+:(M\.\d+\.A\.[A-Za-z0-9]+)$/i.test(rawExternalId)
      ? `ptt:${parsedPttUrl.board}:${parsedPttUrl.articleId}`
      : rawExternalId;
  const pttBoard =
    (typeof o.pttBoard === 'string' ? normalizePttBoardName(o.pttBoard) : null) ??
    parsedPttUrl?.board ??
    undefined;
  const dcardForum =
    (typeof o.dcardForum === 'string' ? normalizeDcardForumAlias(o.dcardForum) : null) ??
    parsedDcardUrl?.forum ??
    undefined;
  const dcardForumName = dcardForum
    ? dcardForumDisplayName(dcardForum, typeof o.dcardForumName === 'string' ? o.dcardForumName : undefined)
    : typeof o.dcardForumName === 'string' && o.dcardForumName.trim()
      ? o.dcardForumName.replace(/\s+/g, ' ').trim().slice(0, 40)
      : undefined;
  // No Dcard post has a million likes. The extension before 0.15.4 read "42m", how long ago, as 42 million, and the
  // likes as the comments, so neither is kept.
  const misreadCounts = typeof o.dcardLikeCount === 'number' && o.dcardLikeCount >= 1_000_000;
  const dcardLikeCount =
    typeof o.dcardLikeCount === 'number' && Number.isFinite(o.dcardLikeCount) && o.dcardLikeCount >= 0 && !misreadCounts
      ? Math.round(o.dcardLikeCount)
      : undefined;
  const dcardCollectionCount =
    typeof o.dcardCollectionCount === 'number' && Number.isFinite(o.dcardCollectionCount) && o.dcardCollectionCount >= 0 && !misreadCounts
      ? Math.min(1_000_000, Math.round(o.dcardCollectionCount))
      : undefined;
  const dcardImpressionLabel = sanitizeDcardImpressionLabel(o.dcardImpressionLabel);
  const dcardImpressions = parseDcardImpressions(o.dcardImpressions) ?? parseDcardImpressions(dcardImpressionLabel);
  const dcardAuthorGender = normalizeDcardGender(o.dcardAuthorGender);
  const dcardAuthorAvatar = sanitizeDcardAvatarUrl(o.dcardAuthorAvatar);
  const dcardTopics = sanitizeDcardTopics(o.dcardTopics);
  const dcardQuotedPosts = sanitizeDcardQuotedPosts(o.dcardQuotedPosts);
  const dcardComments = sanitizeDcardComments(o.dcardComments);
  if (!title && !markdown && !images.length && !url && dcardComments.length === 0) return null;
  const rawDcardCommentCount =
    typeof o.dcardCommentCount === 'number' && Number.isFinite(o.dcardCommentCount) && o.dcardCommentCount >= 0 && !misreadCounts
      ? Math.min(100_000, Math.round(o.dcardCommentCount))
      : undefined;
  const dcardCommentCount =
    rawDcardCommentCount !== undefined
      ? Math.max(rawDcardCommentCount, dcardComments.length)
      : dcardComments.length > 0
        ? dcardComments.length
        : undefined;

  const explicitPushLabel =
    typeof o.pttPushLabel === 'string' && o.pttPushLabel.trim() ? o.pttPushLabel.trim().slice(0, 12) : undefined;
  const explicitPushScore =
    typeof o.pttPushScore === 'number' && Number.isFinite(o.pttPushScore)
      ? Math.max(-999, Math.min(9999, Math.round(o.pttPushScore)))
      : undefined;
  const explicitCommentCount =
    typeof o.pttCommentCount === 'number' && Number.isFinite(o.pttCommentCount) && o.pttCommentCount >= 0
      ? Math.min(100_000, Math.round(o.pttCommentCount))
      : undefined;

  // Optional real-time BBS 推文 snapshot pushed by bridges/ptt_bbs_bridge.py (require non-empty array so [] never wipes existing comments).
  let pttSnapshot: PttSnapshotInput | undefined;
  let derivedPushScore: number | undefined;
  let derivedPushLabel: string | undefined;
  let derivedCommentCount: number | undefined;
  if (Array.isArray(o.pttComments) && o.pttComments.length > 0 && parsedPttUrl) {
    const rawSlice =
      o.pttComments.length > MAX_BBS_SNAPSHOT_COMMENTS
        ? o.pttComments.slice(-MAX_BBS_SNAPSHOT_COMMENTS)
        : o.pttComments;
    const comments: PttComment[] = [];
    let pushCount = 0;
    let booCount = 0;
    let arrowCount = 0;
    for (const entry of rawSlice) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const cObj = entry as Record<string, unknown>;
      const userId = typeof cObj.userId === 'string' ? cObj.userId.trim().slice(0, 40) : '';
      if (!userId) continue;
      const rawTag = typeof cObj.tag === 'string' ? cObj.tag.trim() : '';
      const tag: PttCommentTag = rawTag === '推' ? '推' : rawTag === '噓' ? '噓' : '→';
      const content = typeof cObj.content === 'string' ? cObj.content.replace(/\s+/g, ' ').trim().slice(0, 300) : '';
      const time = typeof cObj.time === 'string' ? cObj.time.replace(/\s+/g, ' ').trim().slice(0, 32) : '';
      if (tag === '推') pushCount++;
      else if (tag === '噓') booCount++;
      else arrowCount++;
      comments.push({ tag, userId, content, time });
    }
    if (comments.length > 0) {
      const sliceNetScore = pushCount - booCount;
      const finalNetScore = explicitPushScore ?? sliceNetScore;
      const finalPushLabel = explicitPushLabel ?? formatPttPushLabel(finalNetScore);
      const totalCount = Math.max(explicitCommentCount ?? 0, comments.length);
      derivedPushScore = finalNetScore;
      derivedPushLabel = finalPushLabel;
      derivedCommentCount = totalCount;
      pttSnapshot = {
        externalId,
        board: pttBoard ?? parsedPttUrl.board,
        articleId: parsedPttUrl.articleId,
        url: parsedPttUrl.canonicalUrl,
        author: author ?? '',
        title,
        publishedAt,
        pushCount:
          typeof o.pttPushCount === 'number' && Number.isFinite(o.pttPushCount) && o.pttPushCount >= pushCount
            ? Math.min(100_000, Math.round(o.pttPushCount))
            : pushCount,
        booCount:
          typeof o.pttBooCount === 'number' && Number.isFinite(o.pttBooCount) && o.pttBooCount >= booCount
            ? Math.min(100_000, Math.round(o.pttBooCount))
            : booCount,
        arrowCount:
          typeof o.pttArrowCount === 'number' && Number.isFinite(o.pttArrowCount) && o.pttArrowCount >= arrowCount
            ? Math.min(100_000, Math.round(o.pttArrowCount))
            : arrowCount,
        netScore: finalNetScore,
        pushLabel: finalPushLabel,
        totalCount,
        comments,
        source: 'bbs',
      };
    }
  }

  const pttPushLabel = explicitPushLabel ?? (derivedPushLabel || undefined);
  const pttPushScore = explicitPushScore ?? derivedPushScore;
  const pttCommentCount = explicitCommentCount ?? derivedCommentCount;

  let finalMarkdown = markdown;
  let contentDoc: NoteCard['content'] | undefined;
  if (platform === 'ptt' || feedPlatform === 'ptt' || !!parsedPttUrl) {
    if (rawMd && hasPttAnsiCodes(rawMd)) {
      const ansi = parsePttAnsiText(rawMd.slice(0, 16_000));
      finalMarkdown = ansi.markdown;
      if (ansi.hasStyles) contentDoc = ansi.doc;
    } else if (!rawMd && rawHtml) {
      const styled = parsePttBodyHtmlToDoc(rawHtml);
      if (styled.hasStyles) contentDoc = styled.doc;
    }
  }

  return {
    item: {
      externalId,
      title,
      markdown: finalMarkdown,
      ...(contentDoc ? { contentDoc } : {}),
      url: parsedDcardUrl?.canonicalUrl ?? parsedPttUrl?.canonicalUrl ?? url,
      author,
      publishedAt,
      images,
      ...(pttBoard ? { pttBoard } : {}),
      ...(pttPushLabel ? { pttPushLabel } : {}),
      ...(pttPushScore !== undefined ? { pttPushScore } : {}),
      ...(pttCommentCount !== undefined ? { pttCommentCount } : {}),
      ...(dcardForum ? { dcardForum } : {}),
      ...(dcardForumName ? { dcardForumName } : {}),
      ...(dcardLikeCount !== undefined ? { dcardLikeCount } : {}),
      ...(dcardCommentCount !== undefined ? { dcardCommentCount } : {}),
      ...(dcardCollectionCount !== undefined ? { dcardCollectionCount } : {}),
      ...(dcardImpressions !== undefined ? { dcardImpressions } : {}),
      ...(dcardImpressionLabel ? { dcardImpressionLabel } : {}),
      ...(dcardAuthorGender ? { dcardAuthorGender } : {}),
      ...(dcardAuthorAvatar ? { dcardAuthorAvatar } : {}),
      ...(dcardTopics.length ? { dcardTopics } : {}),
      ...(dcardQuotedPosts.length ? { dcardQuotedPosts } : {}),
      ...(dcardComments.length ? { dcardComments } : {}),
      ...(typeof o.dcardDetailSyncedAt === 'number' && Number.isFinite(o.dcardDetailSyncedAt) && o.dcardDetailSyncedAt > 0
        ? { dcardDetailSyncedAt: Math.min(Math.floor(o.dcardDetailSyncedAt), now + 60_000) }
        : {}),
    },
    platform,
    ...(pttSnapshot ? { pttSnapshot } : {}),
    ...(o.commentsOnly === true ? { commentsOnly: true } : {}),
  };
}

/**
 * Public bearer-token route for external open-source bridges (`instagrapi`, `twikit`, browser extensions, webhooks)
 * to push normalized posts into their bound Space.
 */
export function spaceFeedPublicRoutes(app: Hono<AppEnv>, now: () => number) {
  const pushCorsHeaders = {
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'POST, OPTIONS',
    'access-control-allow-headers': 'Authorization, Content-Type',
    'access-control-max-age': '86400',
  };

  app.options('/feeds/push', () => new Response(null, { status: 204, headers: pushCorsHeaders }));

  app.post('/feeds/push', async (c) => {
    for (const [k, v] of Object.entries(pushCorsHeaders)) c.header(k, v);
    const secret = bearerSecret(c.req.header('Authorization'));
    if (!secret) return c.json({ error: 'Missing bearer feed token' }, 401);

    const contentLen = Number(c.req.header('content-length') ?? '0');
    if (Number.isFinite(contentLen) && contentLen > MAX_PUSH_BODY_BYTES) {
      return c.json({ error: 'Push payload exceeds 512 KB limit' }, 413);
    }

    const tokenHash = await hashToken(secret);
    const feed = await c.env.DB.prepare(`SELECT * FROM space_feeds WHERE token_hash = ? AND kind = 'push'`)
      .bind(tokenHash)
      .first<SpaceFeedRow>();
    if (!feed) return c.json({ error: 'Invalid feed token' }, 401);
    if (feed.paused) return c.json({ error: 'This feed bridge is paused' }, 403);

    const writable = await userCanAdminUnencryptedVault(c.env.DB, feed.vault_id, feed.user_id);
    if (!writable) {
      return c.json({ error: 'Target space is encrypted or feed owner is no longer a space admin' }, 409);
    }

    const bodyBytes = await readUpToBytes(c.req.raw as unknown as Response, MAX_PUSH_BODY_BYTES + 1);
    if (bodyBytes.byteLength > MAX_PUSH_BODY_BYTES) {
      return c.json({ error: 'Push payload exceeds 512 KB limit' }, 413);
    }
    const rawBody = new TextDecoder().decode(bodyBytes);
    let body: { items?: unknown } | null = null;
    try {
      body = JSON.parse(rawBody) as { items?: unknown };
    } catch {
      body = null;
    }
    if (!body || !Array.isArray(body.items)) {
      return c.json({ error: 'Expected JSON body with an items array' }, 400);
    }
    if (body.items.length > MAX_PUSH_BATCH) {
      return c.json({ error: `At most ${MAX_PUSH_BATCH} items per push request` }, 400);
    }

    const at = now();
    const feedPlatform = isFeedPlatform(feed.platform) ? feed.platform : undefined;
    const normalized = body.items
      .map((raw) => normalizePushedItem(raw, at, feedPlatform))
      .filter(
        (x): x is { item: ParsedFeedItem; platform?: FeedPlatform; pttSnapshot?: PttSnapshotInput; commentsOnly?: boolean } =>
          x !== null,
      );

    if (!normalized.length) {
      return c.json({
        imported: 0,
        updated: 0,
        skipped: body.items.length,
        rejected: 0,
        rejectedExternalIds: [],
        cardIds: [],
      });
    }

    const ingestCandidates = normalized.filter((n) => !n.commentsOnly);
    const result =
      ingestCandidates.length > 0
        ? await ingestFeedItems(c.env.DB, feed, ingestCandidates, at)
        : {
            imported: 0,
            skipped: normalized.length,
            rejected: 0,
            rejectedExternalIds: [] as string[],
            existingExternalIds: [] as string[],
            cardIds: [] as string[],
          };
    const rejectedSet = new Set(result.rejectedExternalIds);

    // Upsert fresh BBS 推文 snapshots for both new and existing PTT articles (never for commentsOnly Dcard updates).
    const snapshots = normalized
      .filter((n) => !n.commentsOnly)
      .map((n) => n.pttSnapshot)
      .filter((s): s is PttSnapshotInput => !!s && !rejectedSet.has(s.externalId));
    if (snapshots.length > 0) {
      await upsertPttCommentsSnapshots(c.env.DB, feed.vault_id, snapshots, at).catch((err) =>
        console.error('Failed saving PTT BBS comments snapshot', err),
      );
    }

    // Refresh push badges / comment counts only on pre-existing PTT cards when pushed again with fresher metrics.
    const existingSet = new Set(result.existingExternalIds);
    const pttMetricUpdates: PttMetricUpdate[] = normalized
      .filter(
        (n) =>
          existingSet.has(n.item.externalId) &&
          (n.platform === 'ptt' || feed.platform === 'ptt') &&
          !rejectedSet.has(n.item.externalId) &&
          (n.item.pttPushScore !== undefined || n.item.pttPushLabel !== undefined || n.item.pttCommentCount !== undefined),
      )
      .map((n) => ({
        externalId: n.item.externalId,
        pttPushLabel: n.item.pttPushLabel,
        pttPushScore: n.item.pttPushScore,
        pttCommentCount: n.item.pttCommentCount,
      }));
    const refreshed =
      pttMetricUpdates.length > 0
        ? await refreshExistingPttCardMetrics(c.env.DB, feed.vault_id, pttMetricUpdates, at).catch(() => ({
            updated: 0,
            cardIds: [] as string[],
          }))
        : { updated: 0, cardIds: [] as string[] };

    const dcardMetricUpdates: DcardMetricUpdate[] = normalized
      .filter((n) => {
        if ((n.platform !== 'dcard' && feed.platform !== 'dcard') || rejectedSet.has(n.item.externalId)) return false;
        if (n.commentsOnly) {
          return (
            (n.item.dcardComments && n.item.dcardComments.length > 0) ||
            n.item.dcardCommentCount !== undefined ||
            (typeof n.item.dcardDetailSyncedAt === 'number' && n.item.dcardDetailSyncedAt > 0) ||
            !!n.item.dcardForum
          );
        }
        if (!existingSet.has(n.item.externalId)) return false;
        return (
          n.item.dcardLikeCount !== undefined ||
          n.item.dcardCommentCount !== undefined ||
          n.item.dcardCollectionCount !== undefined ||
          n.item.dcardImpressions !== undefined ||
          !!n.item.dcardImpressionLabel ||
          !!n.item.dcardAuthorGender ||
          !!n.item.dcardAuthorAvatar ||
          (n.item.dcardTopics && n.item.dcardTopics.length > 0) ||
          (n.item.dcardQuotedPosts && n.item.dcardQuotedPosts.length > 0) ||
          (n.item.dcardComments && n.item.dcardComments.length > 0) ||
          (typeof n.item.dcardDetailSyncedAt === 'number' && n.item.dcardDetailSyncedAt > 0) ||
          (!!n.item.author && !isGenericAnonymousAuthor(n.item.author)) ||
          !!n.item.dcardForum ||
          !!n.item.markdown ||
          n.item.images.length > 0
        );
      })
      .map((n) =>
        n.commentsOnly
          ? {
              externalId: n.item.externalId,
              url: n.item.url,
              dcardForum: n.item.dcardForum,
              dcardForumName: n.item.dcardForumName,
              dcardCommentCount: n.item.dcardCommentCount,
              dcardComments: n.item.dcardComments,
              dcardDetailSyncedAt: n.item.dcardDetailSyncedAt,
            }
          : {
              externalId: n.item.externalId,
              author: n.item.author,
              url: n.item.url,
              markdown: n.item.markdown,
              images: n.item.images,
              dcardForum: n.item.dcardForum,
              dcardForumName: n.item.dcardForumName,
              dcardLikeCount: n.item.dcardLikeCount,
              dcardCommentCount: n.item.dcardCommentCount,
              dcardCollectionCount: n.item.dcardCollectionCount,
              dcardImpressions: n.item.dcardImpressions,
              dcardImpressionLabel: n.item.dcardImpressionLabel,
              dcardAuthorGender: n.item.dcardAuthorGender,
              dcardAuthorAvatar: n.item.dcardAuthorAvatar,
              dcardTopics: n.item.dcardTopics,
              dcardQuotedPosts: n.item.dcardQuotedPosts,
              dcardComments: n.item.dcardComments,
              dcardDetailSyncedAt: n.item.dcardDetailSyncedAt,
            },
      );
    const dcardRefreshed =
      dcardMetricUpdates.length > 0
        ? await refreshExistingDcardCardMetrics(c.env.DB, feed.vault_id, dcardMetricUpdates, at).catch(() => ({
            updated: 0,
            cardIds: [] as string[],
          }))
        : { updated: 0, cardIds: [] as string[] };
    const totalRefreshed = refreshed.updated + dcardRefreshed.updated;

    await c.env.DB.prepare(
      `UPDATE space_feeds
       SET last_polled_at = ?, last_error = ?, error_streak = 0, last_item_count = last_item_count + ?, updated_at = ?
       WHERE id = ?`,
    )
      .bind(
        at,
        result.rejected > 0 ? `Could not save ${result.rejected} item(s)` : null,
        result.imported,
        at,
        feed.id,
      )
      .run();

    if (result.imported > 0 && c.env.AI) {
      const work = autoDigestVaultCards(c.env.DB, c.env.AI, feed.vault_id, result.cardIds, at).catch((err) =>
        console.error('Background feed auto-digest failed', err),
      );
      try {
        c.executionCtx.waitUntil(work);
      } catch {
        await work;
      }
    }

    const pushPlatform: FeedPlatform = isFeedPlatform(feed.platform) ? feed.platform : 'web';
    const isSingleCommentsOnly = normalized.length === 1 && normalized[0].commentsOnly === true;
    const isSingleDetailedPost =
      !isSingleCommentsOnly &&
      normalized.length === 1 &&
      (Boolean(normalized[0].item.dcardComments?.length) ||
        Boolean(normalized[0].item.dcardDetailSyncedAt) ||
        ((normalized[0].platform === 'dcard' || feed.platform === 'dcard') && Boolean(normalized[0].item.markdown)));
    const pushForums = [
      ...new Set(
        normalized
          .map((n) => n.item.dcardForumName || n.item.dcardForum || n.item.pttBoard)
          .filter((s): s is string => typeof s === 'string' && s.length > 0),
      ),
    ];
    const pushTarget =
      isSingleCommentsOnly || isSingleDetailedPost
        ? normalized[0].item.title || feed.title
        : pushForums.length > 0
          ? pushForums.slice(0, 3).join(', ')
          : feed.title;
    await recordFeedFetchLog(c.env.DB, {
      vaultId: feed.vault_id,
      feedId: feed.id,
      kind: isSingleCommentsOnly ? 'comments' : isSingleDetailedPost ? 'post' : 'board',
      platform: pushPlatform,
      target: pushTarget,
      source: 'push',
      status: result.rejected > 0 && result.imported === 0 && totalRefreshed === 0 ? 'error' : 'ok',
      imported: result.imported,
      updated: totalRefreshed,
      count: isSingleCommentsOnly ? (normalized[0].item.dcardComments?.length ?? 0) : normalized.length,
      message: result.rejected > 0 ? `${result.rejected} item(s) skipped` : null,
      at,
    });

    const skippedBase =
      ingestCandidates.length > 0
        ? result.skipped + (normalized.length - ingestCandidates.length)
        : result.skipped;

    return c.json({
      imported: result.imported,
      updated: totalRefreshed,
      skipped: Math.max(0, skippedBase - totalRefreshed) + result.rejected + (body.items.length - normalized.length),
      rejected: result.rejected,
      rejectedExternalIds: result.rejectedExternalIds,
      cardIds: result.cardIds,
    });
  });
}

/** Session-authenticated Space feed management routes (owners and admins only) + live PTT comments. */
const SHORT_MEDIA_RATE_WINDOW_MS = 60_000;
const SHORT_MEDIA_RATE_MAX_PER_WINDOW = 60;
const SHORT_MEDIA_RATE_MAX_USERS = 256;

const REFETCH_CARD_RATE_WINDOW_MS = 60_000;
const REFETCH_CARD_RATE_MAX_PER_WINDOW = 20;
const REFETCH_CARD_RATE_MAX_USERS = 256;

export function spaceFeedSessionRoutes(app: Hono<AppEnv>, webFetch: WebFetch, now: () => number) {
  const shortMediaRateByUser = new Map<string, number[]>();
  const refetchCardRateByUser = new Map<string, number[]>();
  const pttCommentsCache = new Map<
    string,
    { data: PttCommentsResponse; styledContentDoc?: NoteCard['content']; expiresAt: number }
  >();

  async function loadAuthorizedPttCard(
    db: Database,
    userId: string,
    cardId: string,
    requireCloudAi: boolean,
  ): Promise<
    | {
        ok: true;
        cardId: string;
        vaultId: string;
        articleUrl: string;
        externalId: string;
        cardTitle: string;
        canWrite: boolean;
        allowSharedCache: boolean;
        spaceSummaryLang?: string;
      }
    | { ok: false; status: 400 | 403 | 404 | 409; error: string }
  > {
    if (!cardId || cardId.length > 128) {
      return { ok: false, status: 400, error: 'Missing or invalid cardId' };
    }
    const at = now();
    const row = await db
      .prepare(
        `SELECT c.id, c.vault_id, c.payload, c.expires_at, v.chat_settings, v.encryption, v.cloud_translate, v.lock, v.hidden,
                vm.pin_hash, coalesce(vm.hidden, 0) AS member_hidden, ${CAN_WRITE_ACCESS('m')} AS can_write
         FROM cards c
         JOIN vaults v ON v.id = c.vault_id
         JOIN vault_access m ON m.vault_id = v.id AND m.user_id = ?
         LEFT JOIN vault_members vm ON vm.vault_id = v.id AND vm.user_id = ?
         WHERE c.id = ? AND c.deleted = 0 AND (c.expires_at IS NULL OR c.expires_at > ?)`,
      )
      .bind(userId, userId, cardId, at)
      .first<{
        id: string;
        vault_id: string;
        payload: string;
        expires_at: number | null;
        chat_settings: string | null;
        encryption: string | null;
        cloud_translate: number;
        lock: string;
        hidden: number;
        pin_hash: string | null;
        member_hidden: number;
        can_write: number;
      }>();
    if (!row) return { ok: false, status: 404, error: 'Card not found' };
    if (!row.payload.startsWith('e1:')) {
      try {
        const parsed = parsePayload(row.payload);
        if (parsed.viewOnce) return { ok: false, status: 404, error: 'Card not found' };
        const exp = effectiveExpiresAt(parsed, jsonColumn(row.chat_settings, parseVaultChatSettings));
        if (exp !== null && exp <= at) return { ok: false, status: 404, error: 'Card not found' };
      } catch {
        // Handled by downstream JSON parse.
      }
    }
    if (row.encryption) return { ok: false, status: 409, error: 'PTT comments are not available for encrypted spaces' };
    if (requireCloudAi && row.cloud_translate !== 1) {
      return { ok: false, status: 403, error: 'Enable cloud AI for this space to summarize PTT comments' };
    }
    const allowSharedCache =
      row.encryption === null &&
      row.cloud_translate === 1 &&
      row.lock === 'none' &&
      row.hidden === 0 &&
      !row.pin_hash &&
      row.member_hidden === 0;
    let payload: { title?: unknown; feed?: { url?: unknown; externalId?: unknown } } | null = null;
    try {
      payload = JSON.parse(row.payload) as { title?: unknown; feed?: { url?: unknown; externalId?: unknown } };
    } catch {
      payload = null;
    }
    const rawUrl = typeof payload?.feed?.url === 'string' ? payload.feed.url : '';
    const parsedArticle = parsePttArticleUrl(rawUrl);
    if (!parsedArticle) {
      return { ok: false, status: 400, error: 'This entry is not a PTT article' };
    }
    const externalId =
      typeof payload?.feed?.externalId === 'string' && payload.feed.externalId.trim()
        ? payload.feed.externalId.trim()
        : `ptt:${parsedArticle.board}:${parsedArticle.articleId}`;
    const spaceSummaryLang = jsonColumn(row.chat_settings, parseVaultChatSettings)?.feed?.summaryLang;
    return {
      ok: true,
      cardId: row.id,
      vaultId: row.vault_id,
      articleUrl: parsedArticle.canonicalUrl,
      externalId,
      cardTitle: typeof payload?.title === 'string' ? payload.title : '',
      canWrite: row.can_write === 1,
      allowSharedCache,
      ...(spaceSummaryLang ? { spaceSummaryLang } : {}),
    };
  }

  async function loadBbsCommentsSnapshot(
    db: Database,
    vaultId: string,
    externalId: string,
    articleUrl: string,
  ): Promise<{ data: PttCommentsResponse; totalCount: number } | null> {
    const snapshotCols = `board, article_id, url, author, title, published_at,
                push_count, boo_count, arrow_count, net_score, push_label, total_count, comments_json, source, fetched_at`;
    type SnapshotRow = {
      board: string;
      article_id: string;
      url: string;
      author: string;
      title: string;
      published_at: number;
      push_count: number;
      boo_count: number;
      arrow_count: number;
      net_score: number;
      push_label: string;
      total_count: number;
      comments_json: string;
      source: string;
      fetched_at: number;
    };
    const row =
      (await db
        .prepare(`SELECT ${snapshotCols} FROM ptt_comments_snapshots WHERE vault_id = ? AND external_id = ? LIMIT 1`)
        .bind(vaultId, externalId)
        .first<SnapshotRow>()
        .catch(() => null)) ??
      (await db
        .prepare(`SELECT ${snapshotCols} FROM ptt_comments_snapshots WHERE vault_id = ? AND url = ? ORDER BY fetched_at DESC LIMIT 1`)
        .bind(vaultId, articleUrl)
        .first<SnapshotRow>()
        .catch(() => null));
    if (!row) return null;
    let comments: PttComment[] = [];
    try {
      const parsed = JSON.parse(row.comments_json);
      if (Array.isArray(parsed)) comments = parsed as PttComment[];
    } catch {
      return null;
    }
    const totalCount = Math.max(row.total_count ?? 0, row.push_count + row.boo_count + row.arrow_count, comments.length);
    return {
      totalCount,
      data: {
        board: row.board,
        articleId: row.article_id,
        url: row.url,
        author: row.author,
        authorId: extractPttAuthorId(row.author),
        title: row.title,
        publishedAt: row.published_at,
        pushCount: row.push_count,
        booCount: row.boo_count,
        arrowCount: row.arrow_count,
        netScore: row.net_score,
        pushLabel: row.push_label,
        comments,
        fetchedAt: row.fetched_at,
        cached: true,
        source: row.source === 'bbs' ? 'bbs' : 'web',
      },
    };
  }

  const webTotalComments = (res: PttCommentsResponse): number =>
    Math.max(res.comments.length, res.pushCount + res.booCount + res.arrowCount);

  async function fetchLivePttComments(
    db: Database,
    auth: { vaultId: string; externalId: string; articleUrl: string },
    at: number,
    refresh: boolean,
  ): Promise<
    | { ok: true; data: PttCommentsResponse; styledContentDoc?: NoteCard['content'] }
    | { ok: false; status: 502; error: string }
  > {
    const bbsSnap = await loadBbsCommentsSnapshot(db, auth.vaultId, auth.externalId, auth.articleUrl);
    const cachedHit = !refresh ? pttCommentsCache.get(auth.articleUrl) : undefined;
    const validWebCache = cachedHit && cachedHit.expiresAt > at ? cachedHit : null;

    if (!refresh) {
      if (bbsSnap && at - bbsSnap.data.fetchedAt <= BBS_SNAPSHOT_FRESH_MS) {
        if (validWebCache && webTotalComments(validWebCache.data) > bbsSnap.totalCount) {
          return {
            ok: true,
            data: { ...validWebCache.data, cached: true },
            styledContentDoc: validWebCache.styledContentDoc,
          };
        }
        return { ok: true, data: bbsSnap.data, styledContentDoc: validWebCache?.styledContentDoc };
      }
      if (validWebCache) {
        const cachedTotal = webTotalComments(validWebCache.data);
        if (
          bbsSnap &&
          (bbsSnap.totalCount > cachedTotal ||
            (bbsSnap.totalCount === cachedTotal && bbsSnap.data.fetchedAt > validWebCache.data.fetchedAt))
        ) {
          return { ok: true, data: bbsSnap.data, styledContentDoc: validWebCache.styledContentDoc };
        }
        return {
          ok: true,
          data: { ...validWebCache.data, cached: true },
          styledContentDoc: validWebCache.styledContentDoc,
        };
      }
    }
    const fetched = await fetchFeedDocument(
      auth.articleUrl,
      webFetch,
      { etag: null, lastModified: null },
      { maxBytes: MAX_PTT_HTML_BYTES, onlyPttHost: true },
    );
    if (fetched.status !== 'ok') {
      if (bbsSnap) return { ok: true, data: bbsSnap.data };
      return { ok: false, status: 502, error: fetched.status === 'error' ? fetched.message : 'Could not fetch PTT article' };
    }
    const parsed = parsePttArticleHtml(fetched.body, auth.articleUrl, at);
    if (!parsed) {
      if (bbsSnap) return { ok: true, data: bbsSnap.data };
      return { ok: false, status: 502, error: 'Could not parse PTT article comments' };
    }
    const styledContentDoc = parsed.hasStyles ? parsed.contentDoc : undefined;
    const cappedComments =
      parsed.comments.length > MAX_WEB_PTT_COMMENTS_RETURNED
        ? parsed.comments.slice(-MAX_WEB_PTT_COMMENTS_RETURNED)
        : parsed.comments;
    const data: PttCommentsResponse = {
      board: parsed.board,
      articleId: parsed.articleId,
      url: parsed.url,
      author: parsed.author,
      authorId: parsed.authorId,
      title: parsed.title,
      publishedAt: parsed.publishedAt,
      pushCount: parsed.pushCount,
      booCount: parsed.booCount,
      arrowCount: parsed.arrowCount,
      netScore: parsed.netScore,
      pushLabel: parsed.pushLabel,
      comments: cappedComments,
      fetchedAt: at,
      cached: false,
      source: 'web',
    };
    if (pttCommentsCache.has(auth.articleUrl)) pttCommentsCache.delete(auth.articleUrl);
    if (pttCommentsCache.size >= PTT_COMMENTS_CACHE_MAX) {
      const oldestKey = pttCommentsCache.keys().next().value;
      if (oldestKey !== undefined) pttCommentsCache.delete(oldestKey);
    }
    pttCommentsCache.set(auth.articleUrl, { data, styledContentDoc, expiresAt: at + PTT_COMMENTS_CACHE_TTL_MS });

    // Prefer the real-time BBS bridge snapshot when it has more total comments than www.ptt.cc (using uncapped web totals).
    if (bbsSnap && bbsSnap.totalCount > webTotalComments(data)) {
      return { ok: true, data: bbsSnap.data, styledContentDoc };
    }
    return { ok: true, data, styledContentDoc };
  }

  app.get('/feeds/ptt/comments', async (c) => {
    const userId = c.get('user').id;
    const cardId = (c.req.query('cardId') ?? '').trim();
    const refresh = c.req.query('refresh') === '1' || c.req.query('refresh') === 'true';

    const auth = await loadAuthorizedPttCard(c.env.DB, userId, cardId, false);
    if (!auth.ok) return c.json({ error: auth.error }, auth.status);

    const at = now();
    const fetched = await fetchLivePttComments(c.env.DB, auth, at, refresh);
    if (!fetched.ok) return c.json({ error: fetched.error }, fetched.status);
    const totalComments = webTotalComments(fetched.data);
    if (auth.canWrite && (totalComments > 0 || !!fetched.styledContentDoc)) {
      await refreshExistingPttCardMetrics(
        c.env.DB,
        auth.vaultId,
        [
          {
            externalId: auth.externalId,
            ...(totalComments > 0
              ? {
                  pttPushLabel: fetched.data.pushLabel,
                  pttPushScore: fetched.data.netScore,
                  pttCommentCount: totalComments,
                }
              : {}),
            ...(fetched.styledContentDoc ? { contentDoc: fetched.styledContentDoc } : {}),
          },
        ],
        at,
      ).catch(() => undefined);
    }
    if (!fetched.data.cached) {
      await recordFeedFetchLog(c.env.DB, {
        vaultId: auth.vaultId,
        kind: 'comments',
        platform: 'ptt',
        target: auth.cardTitle || `${fetched.data.board} ${fetched.data.articleId}`,
        source: fetched.data.source || 'web',
        status: 'ok',
        count: totalComments,
        message: `${totalComments} comments`,
        at,
      });
    }
    return c.json<PttCommentsResponse>(fetched.data);
  });

  app.post('/feeds/ptt/comments/summarize', async (c) => {
    const userId = c.get('user').id;
    const body = await c.req
      .json<{ cardId?: unknown; lang?: unknown; refresh?: unknown; force?: unknown }>()
      .catch(() => null);
    if (!body) return c.json({ error: 'Invalid JSON body' }, 400);

    const cardId = typeof body.cardId === 'string' ? body.cardId.trim() : '';
    const lang = typeof body.lang === 'string' ? body.lang.trim() : undefined;
    const refresh = body.refresh === true;
    const force = body.force === true || refresh;

    const auth = await loadAuthorizedPttCard(c.env.DB, userId, cardId, true);
    if (!auth.ok) return c.json({ error: auth.error }, auth.status);
    if (!c.env.AI) return c.json({ error: 'Cloud AI is not configured on this server' }, 501);

    const at = now();
    const fetched = await fetchLivePttComments(c.env.DB, auth, at, refresh);
    if (!fetched.ok) return c.json({ error: fetched.error }, fetched.status);

    // Only mark `trustedWebSource` when BOTH the comments and article title came directly from `www.ptt.cc`,
    // never from user-editable `auth.cardTitle` (prevents poisoning `graceHit` on headerless PTT articles).
    const verifiedWebTitle = fetched.data.title.trim();
    const summary = await summarizePttCommentsWithAi(c.env.DB, c.env.AI, userId, {
      cardId: auth.cardId,
      board: fetched.data.board,
      title: verifiedWebTitle || auth.cardTitle,
      pushCount: fetched.data.pushCount,
      booCount: fetched.data.booCount,
      arrowCount: fetched.data.arrowCount,
      comments: fetched.data.comments,
      articleUrl: auth.articleUrl,
      allowSharedCache: auth.allowSharedCache,
      trustedWebSource: fetched.data.source === 'web' && verifiedWebTitle.length > 0,
      force,
      lang,
      spaceSummaryLang: auth.spaceSummaryLang,
      at,
    });
    if (!summary.ok) {
      return c.json({ error: summary.error, ...(summary.usage ? { usage: summary.usage } : {}) }, summary.status);
    }
    return c.json<PttCommentsSummaryResponse>(summary.data);
  });

  app.post('/feeds/dcard/comments/summarize', async (c) => {
    const userId = c.get('user').id;
    const body = await c.req.json<{ cardId?: unknown; lang?: unknown; force?: unknown }>().catch(() => null);
    if (!body) return c.json({ error: 'Invalid JSON body' }, 400);

    const cardId = typeof body.cardId === 'string' ? body.cardId.trim() : '';
    const lang = typeof body.lang === 'string' ? body.lang.trim() : undefined;
    const force = body.force === true;
    if (!cardId || cardId.length > 128) {
      return c.json({ error: 'Missing or invalid cardId' }, 400);
    }

    const at = now();
    const row = await c.env.DB.prepare(
      `SELECT c.id, c.vault_id, c.payload, c.expires_at, v.chat_settings, v.encryption, v.cloud_translate, v.lock, v.hidden,
              vm.pin_hash, coalesce(vm.hidden, 0) AS member_hidden
       FROM cards c
       JOIN vaults v ON v.id = c.vault_id
       JOIN vault_access m ON m.vault_id = v.id AND m.user_id = ?
       LEFT JOIN vault_members vm ON vm.vault_id = v.id AND vm.user_id = ?
       WHERE c.id = ? AND c.deleted = 0 AND (c.expires_at IS NULL OR c.expires_at > ?)`,
    )
      .bind(userId, userId, cardId, at)
      .first<{
        id: string;
        vault_id: string;
        payload: string;
        expires_at: number | null;
        chat_settings: string | null;
        encryption: string | null;
        cloud_translate: number;
        lock: string;
        hidden: number;
        pin_hash: string | null;
        member_hidden: number;
      }>();
    if (!row) return c.json({ error: 'Card not found' }, 404);
    if (!row.payload.startsWith('e1:')) {
      try {
        const parsed = parsePayload(row.payload);
        if (parsed.viewOnce) return c.json({ error: 'Card not found' }, 404);
        const exp = effectiveExpiresAt(parsed, jsonColumn(row.chat_settings, parseVaultChatSettings));
        if (exp !== null && exp <= at) return c.json({ error: 'Card not found' }, 404);
      } catch {
        // Handled by downstream JSON parse.
      }
    }
    if (row.encryption) return c.json({ error: 'Dcard comments are not available for encrypted spaces' }, 409);
    if (row.cloud_translate !== 1) {
      return c.json({ error: 'Enable cloud AI for this space to summarize Dcard comments' }, 403);
    }
    if (!c.env.AI) return c.json({ error: 'Cloud AI is not configured on this server' }, 501);

    let payload: { title?: unknown; feed?: CardFeedSource } | null = null;
    try {
      payload = JSON.parse(row.payload) as { title?: unknown; feed?: CardFeedSource };
    } catch {
      return c.json({ error: 'Could not read card metadata' }, 400);
    }
    const feed = payload?.feed;
    if (!feed || feed.platform !== 'dcard') {
      return c.json({ error: 'This entry is not a Dcard post' }, 400);
    }
    const comments = sanitizeDcardComments(feed.dcardComments);
    if (comments.length === 0) {
      const currentUsage = await getFeedAiUsageForAt(c.env.DB, userId, at);
      return c.json<PttCommentsSummaryResponse>({
        summary: 'No synced comments yet. Open this post on Dcard with the browser extension to capture replies.',
        highlights: [],
        contrarian: '',
        commentCount: 0,
        usage: currentUsage,
      });
    }

    const parsedDcard = parseDcardPostUrl(feed.url);
    const allowSharedCache =
      !!parsedDcard &&
      row.encryption === null &&
      row.cloud_translate === 1 &&
      row.lock === 'none' &&
      row.hidden === 0 &&
      !row.pin_hash &&
      row.member_hidden === 0;

    const spaceSummaryLang = jsonColumn(row.chat_settings, parseVaultChatSettings)?.feed?.summaryLang;
    const summary = await summarizeDcardCommentsWithAi(c.env.DB, c.env.AI, userId, {
      cardId: row.id,
      forum: dcardForumDisplayName(feed.dcardForum, feed.dcardForumName) || 'Dcard',
      title: typeof payload?.title === 'string' ? payload.title : '',
      likeCount: typeof feed.dcardLikeCount === 'number' ? feed.dcardLikeCount : 0,
      commentCount: typeof feed.dcardCommentCount === 'number' ? feed.dcardCommentCount : comments.length,
      comments,
      articleUrl: parsedDcard?.canonicalUrl,
      allowSharedCache,
      force,
      lang,
      spaceSummaryLang,
      at,
    });
    if (!summary.ok) {
      return c.json({ error: summary.error, ...(summary.usage ? { usage: summary.usage } : {}) }, summary.status);
    }
    return c.json<PttCommentsSummaryResponse>(summary.data);
  });

  app.get('/vaults/:vaultId/feeds', async (c) => {
    const vaultId = c.req.param('vaultId');
    const auth = await requireVaultFeedAdmin(c.env.DB, vaultId, c.get('user').id);
    if (!auth.ok) return c.json({ error: auth.error }, auth.status);

    const { results } = await c.env.DB.prepare(
      `SELECT * FROM space_feeds WHERE vault_id = ? ORDER BY created_at DESC`,
    )
      .bind(vaultId)
      .all<SpaceFeedRow>();

    return c.json<SpaceFeedListResponse>({ feeds: results.map(toFeedItem) });
  });

  app.post('/vaults/:vaultId/feeds', async (c) => {
    const vaultId = c.req.param('vaultId');
    const userId = c.get('user').id;
    const auth = await requireVaultFeedAdmin(c.env.DB, vaultId, userId);
    if (!auth.ok) return c.json({ error: auth.error }, auth.status);
    if (auth.encrypted) {
      return c.json({ error: 'Feed sources cannot be connected to an end-to-end encrypted space' }, 409);
    }

    const countRow = await c.env.DB.prepare(`SELECT COUNT(*) AS n FROM space_feeds WHERE vault_id = ?`)
      .bind(vaultId)
      .first<{ n: number }>();
    if ((countRow?.n ?? 0) >= MAX_FEEDS_PER_VAULT) {
      return c.json({ error: `A space can have at most ${MAX_FEEDS_PER_VAULT} feeds` }, 400);
    }

    const body = await c.req
      .json<{
        kind?: unknown;
        url?: unknown;
        title?: unknown;
        platform?: unknown;
        intervalMinutes?: unknown;
        syncNow?: unknown;
        pttBoard?: unknown;
        minPush?: unknown;
        skipAnnouncements?: unknown;
        titleTags?: unknown;
        keywords?: unknown;
        authors?: unknown;
      }>()
      .catch(() => null);
    if (!body) return c.json({ error: 'Invalid JSON body' }, 400);

    const kind: SpaceFeedKind = body.kind === 'push' ? 'push' : 'rss';
    const at = now();
    const id = crypto.randomUUID();
    const rawTitle = typeof body.title === 'string' ? body.title.replace(/\s+/g, ' ').trim().slice(0, MAX_TITLE_CHARS) : '';

    if (kind === 'push') {
      const platform: FeedPlatform = isFeedPlatform(body.platform) ? body.platform : 'instagram';
      const title = rawTitle || `${platform.toUpperCase()} Push Bridge`;
      const rawToken = randomToken();
      const tokenHash = await hashToken(rawToken);
      await c.env.DB.prepare(
        `INSERT INTO space_feeds
         (id, vault_id, user_id, kind, platform, url, title, token_hash, interval_minutes, next_poll_at, created_at, updated_at)
         VALUES (?, ?, ?, 'push', ?, NULL, ?, ?, 30, 0, ?, ?)`,
      )
        .bind(id, vaultId, userId, platform, title, tokenHash, at, at)
        .run();

      const row = (await c.env.DB.prepare(`SELECT * FROM space_feeds WHERE id = ?`).bind(id).first<SpaceFeedRow>())!;
      const origin = new URL(c.req.url).origin;
      return c.json<CreateSpaceFeedResponse>(
        {
          feed: toFeedItem(row),
          token: rawToken,
          pushUrl: `${origin}/api/feeds/push`,
        },
        201,
      );
    }

    const rawUrl = typeof body.url === 'string' ? body.url.trim() : '';
    const rawPttBoard = typeof body.pttBoard === 'string' ? body.pttBoard.trim() : '';
    const parsedFromUrl = rawUrl ? parsePttBoardUrl(rawUrl) : null;
    let url = rawUrl;
    let pttConfig: ParsedPttBoardUrl | null = null;

    if (rawPttBoard || parsedFromUrl) {
      const board = rawPttBoard ? normalizePttBoardName(rawPttBoard) : parsedFromUrl!.board;
      if (!board) {
        return c.json({ error: 'Enter a valid PTT board name (e.g. Gossiping, Stock, Soft_Job)' }, 400);
      }
      const minPush =
        typeof body.minPush === 'number' && Number.isFinite(body.minPush)
          ? Math.max(0, Math.min(100, Math.round(body.minPush)))
          : parsedFromUrl?.minPush ?? 0;
      const skipAnnouncements =
        typeof body.skipAnnouncements === 'boolean'
          ? body.skipAnnouncements
          : parsedFromUrl?.skipAnnouncements ?? true;
      const titleTags =
        Array.isArray(body.titleTags) || typeof body.titleTags === 'string'
          ? normalizePttFilterList(body.titleTags as string[] | string, { maxItems: 8, maxLen: 16, stripBrackets: true })
          : parsedFromUrl?.titleTags ?? [];
      const keywords =
        Array.isArray(body.keywords) || typeof body.keywords === 'string'
          ? normalizePttFilterList(body.keywords as string[] | string, { maxItems: 8, maxLen: 32 })
          : parsedFromUrl?.keywords ?? [];
      const authors =
        Array.isArray(body.authors) || typeof body.authors === 'string'
          ? normalizePttFilterList(body.authors as string[] | string, { maxItems: 12, maxLen: 24, authorId: true })
          : parsedFromUrl?.authors ?? [];
      const builtUrl = buildPttBoardUrl(board, { minPush, skipAnnouncements, titleTags, keywords, authors });
      if (!builtUrl) {
        return c.json({ error: 'PTT board filters are too long — shorten tags or keywords and try again' }, 400);
      }
      url = builtUrl;
      pttConfig = parsePttBoardUrl(url);
    }

    if (!isPublicWebUrl(url)) {
      return c.json({ error: 'Enter a valid public http(s) feed URL' }, 400);
    }
    try {
      url = new URL(url).href;
    } catch {
      return c.json({ error: 'Enter a valid public http(s) feed URL' }, 400);
    }
    if (isDirectDcardHost(url)) {
      return c.json({ error: DIRECT_DCARD_ERROR }, 400);
    }

    if (pttConfig) {
      const { results: existingVaultFeeds } = await c.env.DB.prepare(
        `SELECT url FROM space_feeds WHERE vault_id = ? AND kind = 'rss' AND url IS NOT NULL`,
      )
        .bind(vaultId)
        .all<{ url: string }>();
      const boardLower = pttConfig.board.toLowerCase();
      if (existingVaultFeeds.some((r) => parsePttBoardUrl(r.url)?.board.toLowerCase() === boardLower)) {
        return c.json({ error: `PTT board "${pttConfig.board}" is already connected to this space` }, 409);
      }
    } else {
      const existingDup = await c.env.DB.prepare(
        `SELECT id FROM space_feeds WHERE vault_id = ? AND kind = 'rss' AND url = ?`,
      )
        .bind(vaultId, url)
        .first<{ id: string }>();
      if (existingDup) {
        return c.json({ error: 'That feed URL is already connected to this space' }, 409);
      }
    }

    const platform: FeedPlatform = pttConfig
      ? 'ptt'
      : isFeedPlatform(body.platform)
        ? body.platform
        : detectFeedPlatform(url, rawTitle);
    const intervalMinutes = clampInterval(body.intervalMinutes);
    const defaultPttTitle = pttConfig
      ? `PTT ${pttConfig.board}${pttConfig.minPush >= 100 ? ' (爆)' : pttConfig.minPush > 0 ? ` (≥${pttConfig.minPush}推)` : ''}`
      : '';
    const fallbackTitle = rawTitle || defaultPttTitle || new URL(url).hostname;

    try {
      await c.env.DB.prepare(
        `INSERT INTO space_feeds
         (id, vault_id, user_id, kind, platform, url, title, token_hash, interval_minutes, next_poll_at, created_at, updated_at)
         VALUES (?, ?, ?, 'rss', ?, ?, ?, NULL, ?, ?, ?, ?)`,
      )
        .bind(id, vaultId, userId, platform, url, fallbackTitle, intervalMinutes, at, at, at)
        .run();
    } catch (err) {
      const msg = err instanceof Error ? err.message : '';
      if (/UNIQUE constraint failed/i.test(msg)) {
        return c.json({ error: 'That feed URL is already connected to this space' }, 409);
      }
      throw err;
    }

    const created = (await c.env.DB.prepare(`SELECT * FROM space_feeds WHERE id = ?`).bind(id).first<SpaceFeedRow>())!;
    if (body.syncNow === false) {
      return c.json<CreateSpaceFeedResponse>({ feed: toFeedItem(created), imported: 0, skipped: 0 }, 201);
    }

    const synced = await syncSpaceFeed(c.env.DB, created, webFetch, at, {
      ignoreConditional: true,
      autoTitle: !rawTitle,
      allowDiscover: true,
      explicitPlatform: isFeedPlatform(body.platform),
    });
    if (synced.duplicateUrl) {
      await c.env.DB.prepare(`DELETE FROM space_feeds WHERE id = ?`).bind(id).run();
      return c.json({ error: 'That feed URL is already connected to this space' }, 409);
    }
    if (synced.imported > 0 && synced.cardIds?.length && c.env.AI) {
      const work = autoDigestVaultCards(c.env.DB, c.env.AI, vaultId, synced.cardIds, at).catch((err) =>
        console.error('Background feed auto-digest failed', err),
      );
      try {
        c.executionCtx.waitUntil(work);
      } catch {
        await work;
      }
    }
    return c.json<CreateSpaceFeedResponse>(
      {
        feed: toFeedItem(synced.feed),
        imported: synced.imported,
        skipped: synced.skipped,
      },
      201,
    );
  });

  app.patch('/vaults/:vaultId/feeds/:feedId', async (c) => {
    const vaultId = c.req.param('vaultId');
    const feedId = c.req.param('feedId');
    const userId = c.get('user').id;
    const auth = await requireVaultFeedAdmin(c.env.DB, vaultId, userId);
    if (!auth.ok) return c.json({ error: auth.error }, auth.status);

    const existing = await c.env.DB.prepare(`SELECT * FROM space_feeds WHERE id = ? AND vault_id = ?`)
      .bind(feedId, vaultId)
      .first<SpaceFeedRow>();
    if (!existing) return c.json({ error: 'Feed not found' }, 404);

    const body = await c.req
      .json<{
        title?: unknown;
        platform?: unknown;
        paused?: unknown;
        intervalMinutes?: unknown;
        rotateToken?: unknown;
        minPush?: unknown;
        skipAnnouncements?: unknown;
        titleTags?: unknown;
        keywords?: unknown;
        authors?: unknown;
      }>()
      .catch(() => null);
    if (!body) return c.json({ error: 'Invalid JSON body' }, 400);

    const resuming = body.paused === false && existing.paused !== 0;
    const rotating = body.rotateToken === true && existing.kind === 'push';
    if (auth.encrypted && (resuming || rotating)) {
      return c.json({ error: 'Feed sources cannot be active on an end-to-end encrypted space' }, 409);
    }

    const existingPtt = existing.kind === 'rss' && existing.url ? parsePttBoardUrl(existing.url) : null;
    const hasPttFilterUpdate =
      existingPtt !== null &&
      (body.minPush !== undefined ||
        body.skipAnnouncements !== undefined ||
        body.titleTags !== undefined ||
        body.keywords !== undefined ||
        body.authors !== undefined);

    let nextUrl = existing.url;
    if (hasPttFilterUpdate && existingPtt) {
      const nextMinPush =
        typeof body.minPush === 'number' && Number.isFinite(body.minPush)
          ? Math.max(0, Math.min(100, Math.round(body.minPush)))
          : existingPtt.minPush;
      const nextSkipAnn =
        typeof body.skipAnnouncements === 'boolean' ? body.skipAnnouncements : existingPtt.skipAnnouncements;
      const nextTitleTags =
        body.titleTags !== undefined
          ? normalizePttFilterList(body.titleTags as string[] | string, { maxItems: 8, maxLen: 16, stripBrackets: true })
          : existingPtt.titleTags;
      const nextKeywords =
        body.keywords !== undefined
          ? normalizePttFilterList(body.keywords as string[] | string, { maxItems: 8, maxLen: 32 })
          : existingPtt.keywords;
      const nextAuthors =
        body.authors !== undefined
          ? normalizePttFilterList(body.authors as string[] | string, { maxItems: 12, maxLen: 24, authorId: true })
          : existingPtt.authors;
      const built = buildPttBoardUrl(existingPtt.board, {
        minPush: nextMinPush,
        skipAnnouncements: nextSkipAnn,
        titleTags: nextTitleTags,
        keywords: nextKeywords,
        authors: nextAuthors,
      });
      if (!built || !isPublicWebUrl(built)) {
        return c.json({ error: 'PTT board filters are too long — shorten tags or keywords and try again' }, 400);
      }
      nextUrl = built;
    }

    const title =
      typeof body.title === 'string' && body.title.trim()
        ? body.title.replace(/\s+/g, ' ').trim().slice(0, MAX_TITLE_CHARS)
        : existing.title;
    const platform = isFeedPlatform(body.platform) ? body.platform : existing.platform;
    const paused = typeof body.paused === 'boolean' ? (body.paused ? 1 : 0) : existing.paused;
    const intervalMinutes = body.intervalMinutes !== undefined ? clampInterval(body.intervalMinutes) : existing.interval_minutes;
    const at = now();

    let newToken: string | undefined;
    let tokenHash = existing.token_hash;
    if (rotating) {
      newToken = randomToken();
      tokenHash = await hashToken(newToken);
    }

    // When another admin resumes or rotates a feed, adopt ownership so a departed/demoted original creator doesn't brick it.
    const nextUserId = resuming || rotating ? userId : existing.user_id;
    const nextError = resuming ? null : existing.last_error;
    const nextStreak = resuming ? 0 : existing.error_streak;
    const nextPollAt = resuming || hasPttFilterUpdate ? at : existing.next_poll_at;

    try {
      await c.env.DB.prepare(
        `UPDATE space_feeds
         SET user_id = ?, url = ?, title = ?, platform = ?, paused = ?, interval_minutes = ?, token_hash = ?,
             last_error = ?, error_streak = ?, next_poll_at = ?, updated_at = ?
         WHERE id = ? AND vault_id = ?`,
      )
        .bind(nextUserId, nextUrl, title, platform, paused, intervalMinutes, tokenHash, nextError, nextStreak, nextPollAt, at, feedId, vaultId)
        .run();
    } catch (err) {
      const msg = err instanceof Error ? err.message : '';
      if (/UNIQUE constraint failed/i.test(msg)) {
        return c.json({ error: 'That feed URL is already connected to this space' }, 409);
      }
      throw err;
    }

    const updated = (await c.env.DB.prepare(`SELECT * FROM space_feeds WHERE id = ?`).bind(feedId).first<SpaceFeedRow>())!;
    const origin = new URL(c.req.url).origin;
    return c.json<CreateSpaceFeedResponse>({
      feed: toFeedItem(updated),
      ...(newToken ? { token: newToken, pushUrl: `${origin}/api/feeds/push` } : {}),
    });
  });

  // Returns recent per-space fetch logs (boards, posts, comments) in reverse-chronological order.
  // Registered before `/vaults/:vaultId/feeds/:feedId` so `DELETE .../logs` never matches `:feedId = 'logs'`.
  app.get('/vaults/:vaultId/feeds/logs', async (c) => {
    const vaultId = c.req.param('vaultId');
    const auth = await requireVaultFeedAdmin(c.env.DB, vaultId, c.get('user').id);
    if (!auth.ok) return c.json({ error: auth.error }, auth.status);
    if (auth.encrypted) {
      return c.json<SpaceFeedLogsResponse>({ logs: [] });
    }
    const rawKind = (c.req.query('kind') ?? '').trim();
    const kindFilter =
      rawKind === 'board' || rawKind === 'post' || rawKind === 'comments' || rawKind === 'topic' ? rawKind : null;
    const rawLimit = Number(c.req.query('limit') ?? '80');
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(MAX_FETCH_LOGS_PER_VAULT, Math.round(rawLimit))) : 80;

    const stmt = kindFilter
      ? c.env.DB.prepare(
          `SELECT id, kind, platform, target, source, status, imported, updated, item_count, message, created_at
           FROM feed_fetch_logs
           WHERE vault_id = ? AND kind = ?
           ORDER BY created_at DESC
           LIMIT ?`,
        ).bind(vaultId, kindFilter, limit)
      : c.env.DB.prepare(
          `SELECT id, kind, platform, target, source, status, imported, updated, item_count, message, created_at
           FROM feed_fetch_logs
           WHERE vault_id = ?
           ORDER BY created_at DESC
           LIMIT ?`,
        ).bind(vaultId, limit);

    const { results } = await stmt.all<{
      id: string;
      kind: string;
      platform: string;
      target: string;
      source: string;
      status: string;
      imported: number;
      updated: number;
      item_count: number;
      message: string | null;
      created_at: number;
    }>();

    const logs: FeedFetchLogItem[] = results.map((r) => ({
      id: r.id,
      at: r.created_at,
      kind:
        r.kind === 'board' || r.kind === 'post' || r.kind === 'comments' || r.kind === 'topic' ? r.kind : 'board',
      platform: isFeedPlatform(r.platform) ? r.platform : 'web',
      target: r.target,
      source: r.source || 'server',
      status:
        r.status === 'ok' ||
        r.status === 'rate_limited' ||
        r.status === 'verify' ||
        r.status === 'error' ||
        r.status === 'skipped'
          ? r.status
          : 'ok',
      ...(r.imported > 0 ? { imported: r.imported } : {}),
      ...(r.updated > 0 ? { updated: r.updated } : {}),
      ...(r.item_count > 0 ? { count: r.item_count } : {}),
      ...(r.message ? { message: r.message } : {}),
    }));
    return c.json<SpaceFeedLogsResponse>({ logs });
  });

  app.delete('/vaults/:vaultId/feeds/logs', async (c) => {
    const vaultId = c.req.param('vaultId');
    const auth = await requireVaultFeedAdmin(c.env.DB, vaultId, c.get('user').id);
    if (!auth.ok) return c.json({ error: auth.error }, auth.status);
    await c.env.DB.prepare(`DELETE FROM feed_fetch_logs WHERE vault_id = ?`).bind(vaultId).run();
    return c.json({ ok: true });
  });

  app.delete('/vaults/:vaultId/feeds/:feedId', async (c) => {
    const vaultId = c.req.param('vaultId');
    const feedId = c.req.param('feedId');
    const auth = await requireVaultFeedAdmin(c.env.DB, vaultId, c.get('user').id);
    if (!auth.ok) return c.json({ error: auth.error }, auth.status);

    await c.env.DB.prepare(`DELETE FROM space_feeds WHERE id = ? AND vault_id = ?`).bind(feedId, vaultId).run();
    return c.json({ ok: true });
  });

  app.post('/vaults/:vaultId/feeds/:feedId/sync', async (c) => {
    const vaultId = c.req.param('vaultId');
    const feedId = c.req.param('feedId');
    const userId = c.get('user').id;
    const auth = await requireVaultFeedAdmin(c.env.DB, vaultId, userId);
    if (!auth.ok) return c.json({ error: auth.error }, auth.status);
    if (auth.encrypted) {
      return c.json({ error: 'Feed sources cannot sync into an end-to-end encrypted space' }, 409);
    }

    const existing = await c.env.DB.prepare(`SELECT * FROM space_feeds WHERE id = ? AND vault_id = ?`)
      .bind(feedId, vaultId)
      .first<SpaceFeedRow>();
    if (!existing) return c.json({ error: 'Feed not found' }, 404);
    if (existing.kind !== 'rss') {
      return c.json({ error: 'Push bridges receive items externally instead of polling' }, 400);
    }
    if (existing.paused) {
      return c.json({ error: 'Resume this feed before syncing' }, 409);
    }

    // If the acting admin differs from a demoted/departed original creator, adopt ownership for this sync.
    const activeFeed =
      existing.user_id !== userId ? { ...existing, user_id: userId } : existing;
    if (existing.user_id !== userId) {
      await c.env.DB.prepare(`UPDATE space_feeds SET user_id = ? WHERE id = ?`).bind(userId, feedId).run();
    }

    const syncAt = now();
    const synced = await syncSpaceFeed(c.env.DB, activeFeed, webFetch, syncAt, {
      ignoreConditional: true,
    });
    if (synced.imported > 0 && synced.cardIds?.length && c.env.AI) {
      const work = autoDigestVaultCards(c.env.DB, c.env.AI, vaultId, synced.cardIds, syncAt).catch((err) =>
        console.error('Background feed auto-digest failed', err),
      );
      try {
        c.executionCtx.waitUntil(work);
      } catch {
        await work;
      }
    }
    return c.json<SyncSpaceFeedResponse>({
      feed: toFeedItem(synced.feed),
      imported: synced.imported,
      skipped: synced.skipped,
    });
  });

  app.post('/vaults/:vaultId/feeds/clear', async (c) => {
    const vaultId = c.req.param('vaultId');
    const userId = c.get('user').id;
    const auth = await requireVaultFeedAdmin(c.env.DB, vaultId, userId);
    if (!auth.ok) return c.json({ error: auth.error }, auth.status);
    if (auth.encrypted) {
      return c.json({ error: 'Feed clearing is not available on end-to-end encrypted spaces' }, 409);
    }

    const body = (await c.req.json().catch(() => ({}))) as { keepPinned?: unknown };
    const keepPinned = body?.keepPinned !== false;
    const at = now();

    // Bound each clear call so large spaces (1,500+ feed cards) stay well inside Cloudflare Workers subrequest/CPU limits.
    // Push the `keepPinned` filter into SQL so pinned cards never starve clearable rows or cause an infinite `hasMore` loop.
    const CLEAR_LIMIT = 400;
    // Someone's saved post is kept as a pinned one is: refetching makes a new card, which nobody has saved.
    const savedSql = `EXISTS (
      SELECT 1 FROM feed_feedback ff
      JOIN vault_access va ON va.vault_id = cards.vault_id AND va.user_id = ff.user_id
      WHERE ff.card_id = cards.id AND ff.saved = 1
    )`;
    const pinnedSql = `coalesce(json_extract(payload, '$.pinnedAt'), 0) > 0`;
    const keepGuardSql = keepPinned ? `AND NOT (${pinnedSql}) AND NOT ${savedSql}` : '';
    const [{ results: feedRows }, keptRow] = await Promise.all([
      c.env.DB.prepare(
        `SELECT id, seq
         FROM cards
         WHERE vault_id = ? AND deleted = 0
           AND substr(payload, 1, 1) = '{'
           AND json_valid(payload)
           AND json_type(payload, '$.feed') = 'object'
           ${keepGuardSql}
         LIMIT ?`,
      )
        .bind(vaultId, CLEAR_LIMIT + 1)
        .all<{ id: string; seq: number }>(),
      keepPinned
        ? c.env.DB.prepare(
            `SELECT coalesce(SUM(pinned), 0) AS pinned, coalesce(SUM(NOT pinned), 0) AS saved
             FROM (
               SELECT ${pinnedSql} AS pinned
               FROM cards
               WHERE vault_id = ? AND deleted = 0
                 AND substr(payload, 1, 1) = '{'
                 AND json_valid(payload)
                 AND json_type(payload, '$.feed') = 'object'
                 AND (${pinnedSql} OR ${savedSql})
             )`,
          )
            .bind(vaultId)
            .first<{ pinned: number; saved: number }>()
        : Promise.resolve(null),
    ]);

    const hasMore = feedRows.length > CLEAR_LIMIT;
    const toClear = hasMore ? feedRows.slice(0, CLEAR_LIMIT) : feedRows;
    const keptPinned = Number(keptRow?.pinned ?? 0);
    const keptSaved = Number(keptRow?.saved ?? 0);

    // Soft-delete feed cards in batches guarded by `AND seq = ? RETURNING id` so a card pinned or edited
    // concurrently between SELECT and UPDATE is never silently deleted, and track only actually cleared IDs.
    const BATCH = 40;
    const clearedIds: string[] = [];
    for (let i = 0; i < toClear.length; i += BATCH) {
      const slice = toClear.slice(i, i + BATCH);
      const batchRes = await c.env.DB.batch([
        c.env.DB.prepare(`UPDATE seq_counter SET value = value + ? WHERE id = 1`).bind(slice.length),
        ...slice.map((item, idx) => {
          const offset = slice.length - 1 - idx;
          return c.env.DB.prepare(
            `UPDATE cards
             SET deleted = 1, updated_at = MAX(updated_at + 1, ?), seq = (SELECT value FROM seq_counter WHERE id = 1) - ?
             WHERE id = ? AND vault_id = ? AND deleted = 0 AND seq = ? ${keepPinned ? `AND NOT ${savedSql}` : ''}
             RETURNING id`,
          ).bind(at, offset, item.id, vaultId, item.seq);
        }),
      ]);
      const batchCleared: string[] = [];
      for (let j = 1; j < batchRes.length; j++) {
        const rows = (batchRes[j]?.results ?? []) as { id?: string }[];
        for (const r of rows) {
          if (typeof r?.id === 'string') batchCleared.push(r.id);
        }
      }
      if (batchCleared.length > 0) {
        clearedIds.push(...batchCleared);
        const batchJson = JSON.stringify(batchCleared);
        await c.env.DB.batch([
          c.env.DB.prepare(
            `DELETE FROM space_feed_items WHERE vault_id = ? AND card_id IN (SELECT value FROM json_each(?))`,
          ).bind(vaultId, batchJson),
          c.env.DB.prepare(
            `DELETE FROM feed_card_ai WHERE vault_id = ? AND card_id IN (SELECT value FROM json_each(?))`,
          ).bind(vaultId, batchJson),
        ]);
      }
    }

    // Also prune any orphaned dedup rows pointing to already-deleted cards, reset RSS conditional headers,
    // and invalidate cached briefings for vault members so briefings don't reference cleared cards.
    const cleanupStmts = [
      c.env.DB.prepare(
        `DELETE FROM space_feed_items
         WHERE vault_id = ?
           AND NOT EXISTS (SELECT 1 FROM cards c WHERE c.id = space_feed_items.card_id AND c.deleted = 0)`,
      ).bind(vaultId),
      c.env.DB.prepare(
        `UPDATE space_feeds
         SET etag = NULL, last_modified = NULL, last_item_count = 0, updated_at = ?
         WHERE vault_id = ?`,
      ).bind(at, vaultId),
    ];
    // One pinned or saved meanwhile was kept too, though not counted.
    if (!hasMore && keptPinned + keptSaved === 0 && clearedIds.length === toClear.length) {
      cleanupStmts.push(
        c.env.DB.prepare(`DELETE FROM ptt_comments_snapshots WHERE vault_id = ?`).bind(vaultId),
      );
    } else {
      cleanupStmts.push(
        c.env.DB.prepare(
          `DELETE FROM ptt_comments_snapshots
           WHERE vault_id = ?
             AND NOT EXISTS (
               SELECT 1 FROM space_feed_items sfi
               WHERE sfi.vault_id = ptt_comments_snapshots.vault_id
                 AND sfi.external_id = ptt_comments_snapshots.external_id
             )`,
        ).bind(vaultId),
      );
    }
    if (clearedIds.length > 0) {
      cleanupStmts.push(
        c.env.DB.prepare(
          `DELETE FROM feed_briefings
           WHERE user_id IN (
             SELECT user_id FROM vault_members WHERE vault_id = ?
             UNION SELECT owner_id FROM vaults WHERE id = ?
           )`,
        ).bind(vaultId, vaultId),
      );
    }
    await c.env.DB.batch(cleanupStmts);

    if (clearedIds.length > 0) {
      await notifyVaultMembers(c.env.DB, [vaultId], clearedIds).catch(() => undefined);
    }

    return c.json<ClearSpaceFeedsResponse>({
      cleared: clearedIds.length,
      keptPinned,
      keptSaved,
      ...(hasMore ? { hasMore: true } : {}),
    });
  });

  // Refetches a single feed post on demand (PTT live article + comments, or RSS/Atom/JSON feed refresh + syncedAt stamp).
  app.post('/vaults/:vaultId/feeds/refetch-card', async (c) => {
    const vaultId = c.req.param('vaultId');
    const userId = c.get('user').id;
    const at = now();
    const prevHits = (refetchCardRateByUser.get(userId) ?? []).filter((t) => at - t < REFETCH_CARD_RATE_WINDOW_MS);
    if (prevHits.length >= REFETCH_CARD_RATE_MAX_PER_WINDOW) {
      return c.json({ error: 'Too many refetch requests — please wait a moment and try again.' }, 429);
    }
    if (refetchCardRateByUser.has(userId)) refetchCardRateByUser.delete(userId);
    else if (refetchCardRateByUser.size >= REFETCH_CARD_RATE_MAX_USERS) {
      const oldest = refetchCardRateByUser.keys().next().value;
      if (oldest !== undefined) refetchCardRateByUser.delete(oldest);
    }
    refetchCardRateByUser.set(userId, [...prevHits, at]);

    const body = await c.req.json<{ cardId?: unknown }>().catch(() => null);
    const cardId = typeof body?.cardId === 'string' ? body.cardId.trim() : '';
    if (!cardId || cardId.length > 128) {
      return c.json({ error: 'Missing or invalid cardId' }, 400);
    }

    const row = await c.env.DB.prepare(
      `SELECT c.id, c.vault_id, c.seq, c.payload, v.encryption, m.role, ${CAN_WRITE_ACCESS('m')} AS can_write
       FROM cards c
       JOIN vaults v ON v.id = c.vault_id
       JOIN vault_access m ON m.vault_id = v.id AND m.user_id = ?
       WHERE c.id = ? AND c.vault_id = ? AND c.deleted = 0`,
    )
      .bind(userId, cardId, vaultId)
      .first<{
        id: string;
        vault_id: string;
        seq: number;
        payload: string;
        encryption: string | null;
        role: string;
        can_write: number;
      }>();

    if (!row) return c.json({ error: 'Feed post not found' }, 404);
    if (row.can_write !== 1) return c.json({ error: 'You do not have permission to refetch posts in this space' }, 403);
    if (row.encryption) return c.json({ error: 'Feed refetching is not available on encrypted spaces' }, 409);

    let obj: Record<string, unknown> | null = null;
    try {
      obj = JSON.parse(row.payload) as Record<string, unknown>;
    } catch {
      obj = null;
    }
    if (!obj || typeof obj !== 'object' || !obj.feed || typeof obj.feed !== 'object') {
      return c.json({ error: 'This entry is not a feed post' }, 400);
    }
    const feedObj = obj.feed as Record<string, unknown>;
    const platform: FeedPlatform = isFeedPlatform(feedObj.platform) ? feedObj.platform : 'web';
    const cardTitle = typeof obj.title === 'string' && obj.title.trim() ? obj.title.trim() : 'Feed post';

    if (platform === 'dcard') {
      return c.json({ error: 'Dcard posts refetch through the Notes Chrome extension.' }, 400);
    }

    // 1. Native PTT article: live-refresh article body/ANSI styles, push score, and comments.
    const rawUrl = typeof feedObj.url === 'string' ? feedObj.url : '';
    const parsedPtt = platform === 'ptt' ? parsePttArticleUrl(rawUrl) : null;
    if (parsedPtt) {
      const authPtt = await loadAuthorizedPttCard(c.env.DB, userId, cardId, false);
      if (!authPtt.ok) return c.json({ error: authPtt.error }, authPtt.status);
      const fetched = await fetchLivePttComments(c.env.DB, authPtt, at, true);
      if (!fetched.ok) {
        await recordFeedFetchLog(c.env.DB, {
          vaultId,
          kind: 'post',
          platform: 'ptt',
          target: cardTitle,
          source: 'refetch',
          status: 'error',
          message: fetched.error,
          at,
        });
        return c.json({ error: fetched.error }, fetched.status);
      }
      const totalComments = webTotalComments(fetched.data);
      const refreshed = await refreshExistingPttCardMetrics(
        c.env.DB,
        vaultId,
        [
          {
            externalId: authPtt.externalId,
            ...(totalComments > 0
              ? {
                  pttPushLabel: fetched.data.pushLabel,
                  pttPushScore: fetched.data.netScore,
                  pttCommentCount: totalComments,
                }
              : {}),
            ...(fetched.styledContentDoc ? { contentDoc: fetched.styledContentDoc } : {}),
          },
        ],
        at,
        { forceTouchSyncedAt: true },
      );
      let persisted = refreshed.updated > 0;
      if (!persisted) {
        // Card was moved or its space_feed_items row was removed — update syncedAt/metrics directly by cardId with seq lock.
        const nextFeed: Record<string, unknown> = {
          ...feedObj,
          syncedAt: at,
          ...(totalComments > 0
            ? {
                pttPushLabel: fetched.data.pushLabel,
                pttPushScore: fetched.data.netScore,
                pttCommentCount: totalComments,
              }
            : {}),
        };
        const directPayload = JSON.stringify({ ...obj, feed: nextFeed });
        if (new TextEncoder().encode(directPayload).byteLength <= MAX_PAYLOAD_BYTES) {
          const directRes = await c.env.DB.batch<{ id: string }>([
            c.env.DB.prepare(`UPDATE seq_counter SET value = value + 1 WHERE id = 1`),
            c.env.DB.prepare(
              `UPDATE cards
               SET payload = ?, updated_at = MAX(updated_at + 1, ?), seq = (SELECT value FROM seq_counter WHERE id = 1)
               WHERE id = ? AND vault_id = ? AND deleted = 0 AND seq = ?
                 AND EXISTS (SELECT 1 FROM vaults v WHERE v.id = cards.vault_id AND v.encryption IS NULL)
               RETURNING id`,
            ).bind(directPayload, at, cardId, vaultId, row.seq),
          ]);
          const updatedId = directRes[1]?.results?.[0]?.id;
          if (updatedId) {
            persisted = true;
            await notifyVaultMembers(c.env.DB, [vaultId], [updatedId]).catch(() => undefined);
          }
        }
      }
      await recordFeedFetchLog(c.env.DB, {
        vaultId,
        kind: 'post',
        platform: 'ptt',
        target: cardTitle,
        source: 'refetch',
        status: 'ok',
        updated: persisted ? 1 : 0,
        count: totalComments,
        message: totalComments > 0 ? `${totalComments} comments` : null,
        at,
      });
      return c.json<RefetchFeedCardResponse>({
        ok: true,
        syncedAt: at,
        updated: persisted,
        commentCount: totalComments,
      });
    }

    // 2. RSS / Atom / JSON / Web feed post: requires space owner/admin + an active, unpaused RSS source feed.
    if (row.role !== 'owner' && row.role !== 'admin') {
      return c.json({ error: 'Only space owners and admins can refetch RSS feed sources' }, 403);
    }
    const feedLink = await c.env.DB.prepare(
      `SELECT sf.*
       FROM space_feed_items sfi
       JOIN space_feeds sf ON sf.id = sfi.feed_id
       WHERE sfi.vault_id = ? AND sfi.card_id = ?
       LIMIT 1`,
    )
      .bind(vaultId, cardId)
      .first<SpaceFeedRow>()
      .catch(() => null);

    if (!feedLink || feedLink.kind !== 'rss' || !feedLink.url) {
      return c.json({ error: 'This post comes from a push bridge or removed source and cannot be refetched from the server.' }, 400);
    }
    if (feedLink.paused) {
      return c.json({ error: 'Resume this feed source in Space settings before refetching.' }, 409);
    }

    let refreshedContentDoc: NoteCard['content'] | null = null;
    let refreshedTitle: string | null = null;
    let refreshedImages: string[] | null = null;
    const fetchedDoc = await fetchFeedDocument(feedLink.url, webFetch, { etag: null, lastModified: null });
    if (fetchedDoc.status === 'ok') {
      const parsedFeed = parseFeedDocument(fetchedDoc.body, fetchedDoc.finalUrl, at);
      if (parsedFeed) {
        const extId = typeof feedObj.externalId === 'string' ? feedObj.externalId : '';
        const match = parsedFeed.items.find(
          (it) => (extId && it.externalId === extId) || (rawUrl && it.url === rawUrl),
        );
        if (match) {
          if (match.title && match.title.trim()) refreshedTitle = match.title.trim().slice(0, 240);
          if (match.markdown) refreshedContentDoc = fromMarkdown(match.markdown);
          if (match.images?.length) refreshedImages = match.images.slice(0, 6);
        }
      }
    } else if (fetchedDoc.status === 'error') {
      await recordFeedFetchLog(c.env.DB, {
        vaultId,
        feedId: feedLink.id,
        kind: 'post',
        platform,
        target: cardTitle,
        source: 'refetch',
        status: 'error',
        message: fetchedDoc.message,
        at,
      });
      return c.json({ error: fetchedDoc.message || 'Could not reach feed source' }, 502);
    }

    const nextFeed: Record<string, unknown> = { ...feedObj, syncedAt: at };
    if (refreshedImages?.length) nextFeed.images = refreshedImages;
    const nextObj: Record<string, unknown> = { ...obj, feed: nextFeed };
    if (refreshedTitle && typeof obj.title === 'string' && !docHasUserEdits(obj.content as NoteCard['content'] | undefined)) {
      nextObj.title = refreshedTitle;
    }
    if (refreshedContentDoc && !docHasUserEdits(obj.content as NoteCard['content'] | undefined)) {
      const archivedBlocks = collectSavedAttachmentBlocks(obj.content as NoteCard['content'] | undefined);
      nextObj.content = archivedBlocks.length
        ? { type: 'doc', content: [...archivedBlocks, ...(refreshedContentDoc.content ?? [])] }
        : refreshedContentDoc;
    }
    let persisted = false;
    const nextPayload = JSON.stringify(nextObj);
    if (new TextEncoder().encode(nextPayload).byteLength <= MAX_PAYLOAD_BYTES) {
      const updateRes = await c.env.DB.batch<{ id: string }>([
        c.env.DB.prepare(`UPDATE seq_counter SET value = value + 1 WHERE id = 1`),
        c.env.DB.prepare(
          `UPDATE cards
           SET payload = ?, updated_at = MAX(updated_at + 1, ?), seq = (SELECT value FROM seq_counter WHERE id = 1)
           WHERE id = ? AND vault_id = ? AND deleted = 0 AND seq = ?
             AND EXISTS (SELECT 1 FROM vaults v WHERE v.id = cards.vault_id AND v.encryption IS NULL)
           RETURNING id`,
        ).bind(nextPayload, at, cardId, vaultId, row.seq),
      ]);
      const updatedId = updateRes[1]?.results?.[0]?.id;
      if (updatedId) {
        persisted = true;
        await notifyVaultMembers(c.env.DB, [vaultId], [updatedId]).catch(() => undefined);
      }
    }

    await recordFeedFetchLog(c.env.DB, {
      vaultId,
      feedId: feedLink.id,
      kind: 'post',
      platform,
      target: refreshedTitle || cardTitle,
      source: 'refetch',
      status: 'ok',
      updated: persisted ? 1 : 0,
      at,
    });
    return c.json<RefetchFeedCardResponse>({
      ok: true,
      syncedAt: at,
      updated: persisted,
    });
  });

  // SSRF-safe short-media resolver (`lurl.cc` / `myppt.cc`) with optional date/user password unlock and per-user rate limit.
  app.post('/feeds/resolve-short-media', async (c) => {
    const userId = c.get('user').id;
    const at = now();
    const cutoff = at - SHORT_MEDIA_RATE_WINDOW_MS;
    const prevHits = shortMediaRateByUser.get(userId);
    const recentHits = prevHits ? prevHits.filter((t) => t > cutoff) : [];
    if (recentHits.length >= SHORT_MEDIA_RATE_MAX_PER_WINDOW) {
      // Refresh LRU position on 429 too so throttled users cannot evict their own window.
      shortMediaRateByUser.delete(userId);
      shortMediaRateByUser.set(userId, recentHits);
      const retryAfterSec = Math.max(1, Math.ceil((recentHits[0] + SHORT_MEDIA_RATE_WINDOW_MS - at) / 1000));
      c.header('Retry-After', String(retryAfterSec));
      return c.json({ error: 'Too many link preview requests. Please wait a moment and try again.' }, 429);
    }
    recentHits.push(at);
    if (shortMediaRateByUser.has(userId)) shortMediaRateByUser.delete(userId);
    else if (shortMediaRateByUser.size >= SHORT_MEDIA_RATE_MAX_USERS) {
      const oldestUser = shortMediaRateByUser.keys().next().value;
      if (oldestUser !== undefined) shortMediaRateByUser.delete(oldestUser);
    }
    shortMediaRateByUser.set(userId, recentHits);

    const body = await c.req
      .json<{ url?: unknown; password?: unknown; candidatePasswords?: unknown }>()
      .catch(() => null);
    const rawUrl = typeof body?.url === 'string' ? body.url.trim() : '';
    const parsedShort = isPublicWebUrl(rawUrl) ? parseShortMediaLink(rawUrl) : null;
    if (!parsedShort || !isAllowedShortMediaHost(parsedShort.host)) {
      return c.json({ error: 'Only lurl.cc, myppt.cc, ppt.cc, duk.tw, risu.io, drrop.cc, oktw.cc, liurl.cc, urlo.cc, and meee.com.tw share links are supported.' }, 400);
    }
    let password: string | undefined;
    if (body?.password !== undefined && body.password !== null) {
      const cleanPwd = sanitizeShortMediaPassword(body.password);
      if (!cleanPwd) {
        return c.json({ error: 'Password must be 1 to 32 printable characters.' }, 400);
      }
      password = cleanPwd;
    }
    const candidatePasswords = Array.isArray(body?.candidatePasswords)
      ? body.candidatePasswords.filter((v): v is string => typeof v === 'string').slice(0, 4)
      : undefined;
    const result = await resolveShortMediaLink(rawUrl, webFetch, {
      password,
      candidatePasswords,
      now: now(),
    });
    if (!result) {
      return c.json({ error: 'Only lurl.cc, myppt.cc, ppt.cc, duk.tw, risu.io, drrop.cc, oktw.cc, liurl.cc, urlo.cc, and meee.com.tw share links are supported.' }, 400);
    }
    return c.json(result);
  });
}
