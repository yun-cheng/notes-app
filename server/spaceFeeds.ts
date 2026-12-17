import type { Hono } from 'hono';
import { parseVaultChatSettings } from '../src/domain/chatSettings';
import {
  detectFeedPlatform,
  discoverFeedLinks,
  feedHtmlToMarkdown,
  isFeedPlatform,
  parseFeedDocument,
  type ParsedFeedItem,
} from '../src/domain/feedParser';
import { fromMarkdown } from '../src/domain/markdownIn';
import type { CardFeedSource, CardRecord, FeedPlatform, NoteCard } from '../src/domain/types';
import {
  MAX_PAYLOAD_BYTES,
  PUSH_LIMIT,
  type CreateSpaceFeedResponse,
  type SpaceFeedItem,
  type SpaceFeedKind,
  type SpaceFeedListResponse,
  type SyncSpaceFeedResponse,
} from '../src/sync/protocol';
import { hashToken, randomToken } from './auth';
import type { AppEnv, Bindings, Database } from './db';
import { autoDigestVaultCards } from './feedDigest';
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
const MAX_PUSH_BODY_BYTES = 256 * 1024;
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

async function fetchFeedDocument(
  url: string,
  fetcher: WebFetch,
  cond: { etag: string | null; lastModified: string | null },
): Promise<FetchFeedResult> {
  let current = url;
  let initialOrigin: string;
  try {
    initialOrigin = new URL(url).origin;
  } catch {
    return { status: 'error', message: 'Feed URL must be a public http(s) address' };
  }
  const deadline = Date.now() + FEED_FETCH_TIMEOUT_MS;

  for (let hop = 0; hop <= MAX_FEED_REDIRECTS; hop++) {
    if (!isPublicWebUrl(current)) {
      return { status: 'error', message: 'Feed URL must be a public http(s) address' };
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return { status: 'error', message: 'Feed request timed out' };
    }

    const headers: Record<string, string> = {
      accept: 'application/feed+json, application/json;q=0.9, application/atom+xml, application/rss+xml, application/xml;q=0.8, text/xml;q=0.8, */*;q=0.5',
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
        current = new URL(next, current).href;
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
      return { status: 'error', message: `Feed returned HTTP ${res.status}` };
    }

    const contentType = (res.headers.get('content-type') ?? '').split(';')[0].trim();
    if (contentType && REJECTED_MIME_RE.test(contentType)) {
      await res.body?.cancel().catch(() => undefined);
      return { status: 'error', message: `Unsupported feed content type (${contentType})` };
    }

    try {
      const bytes = await readUpToBytes(res, MAX_FEED_BYTES);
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
  const content = fromMarkdown(safeBodyMd);
  const published = item.publishedAt >= MIN_VALID_EPOCH_MS ? item.publishedAt : opts.now;
  const createdAt = Math.min(published, opts.now + 60_000);
  const feedMeta: CardFeedSource = {
    platform: opts.platform,
    ...(opts.sourceTitle ? { source: opts.sourceTitle } : {}),
    ...(item.author ? { author: item.author } : {}),
    ...(item.url ? { url: item.url } : {}),
    ...(item.images.length ? { images: item.images } : {}),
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
  return JSON.stringify(payload);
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
): Promise<{ imported: number; skipped: number; rejected: number; rejectedExternalIds: string[]; cardIds: string[] }> {
  if (!items.length) return { imported: 0, skipped: 0, rejected: 0, rejectedExternalIds: [], cardIds: [] };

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

  // Touch `last_seen_at` on already-imported items so active posts are never re-imported after 180-day cleanup.
  const housekeep: ReturnType<Database['prepare']>[] = [];
  if (existingExternalIds.length) {
    housekeep.push(
      db
        .prepare(
          `UPDATE space_feed_items SET last_seen_at = ? WHERE vault_id = ? AND external_id IN (${existingExternalIds.map(() => '?').join(',')})`,
        )
        .bind(now, feed.vault_id, ...existingExternalIds),
    );
  }
  for (const ov of oversizedToRelease) {
    housekeep.push(
      db
        .prepare(`DELETE FROM space_feed_items WHERE vault_id = ? AND external_id = ? AND card_id = ?`)
        .bind(feed.vault_id, ov.externalId, ov.cardId),
    );
  }
  if (housekeep.length) await db.batch(housekeep);

  if (!claimed.length) return { imported: 0, skipped, rejected: 0, rejectedExternalIds: [] as string[], cardIds: [] };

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
    const accepted = claimed.filter((c) => !rejectedIds.has(c.record.id)).map((c) => c.record.id);
    return { imported: accepted.length, skipped, rejected: rejectedIds.size, rejectedExternalIds, cardIds: accepted };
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

/** Fetches one RSS/Atom/JSON feed, imports new posts into its Space, and updates poll metadata. */
export async function syncSpaceFeed(
  db: Database,
  feed: SpaceFeedRow,
  fetcher: WebFetch,
  now: number,
  opts: { ignoreConditional?: boolean; autoTitle?: boolean; allowDiscover?: boolean; explicitPlatform?: boolean } = {},
): Promise<{ feed: SpaceFeedRow; imported: number; skipped: number; duplicateUrl?: string }> {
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
      await db
        .prepare(`UPDATE space_feeds SET url = ?, platform = ?, title = ?, updated_at = ? WHERE id = ?`)
        .bind(resolvedUrl, nextPlatform, nextTitle, now, feed.id)
        .run();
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

  const result = await ingestFeedItems(
    db,
    { ...activeFeed, title: resolvedTitle },
    newest.map((item) => ({ item })),
    now,
  );

  // If any claimed items were rejected by pushRecords, don't advance conditional headers so a later poll can retry.
  const nextEtag = result.rejected > 0 ? activeFeed.etag : activeFetched.etag;
  const nextLastMod = result.rejected > 0 ? activeFeed.last_modified : activeFetched.lastModified;
  const lastErr = result.rejected > 0 ? `Could not save ${result.rejected} feed item(s); will retry` : null;

  await db
    .prepare(
      `UPDATE space_feeds
       SET title = ?, etag = ?, last_modified = ?, last_polled_at = ?, next_poll_at = ?, last_error = ?,
           error_streak = 0, last_item_count = last_item_count + ?, updated_at = ?
       WHERE id = ?`,
    )
    .bind(resolvedTitle, nextEtag, nextLastMod, now, nextPoll, lastErr, result.imported, now, activeFeed.id)
    .run();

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

  return {
    feed: updated,
    imported: result.imported,
    skipped: result.skipped,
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

  const settled = await Promise.allSettled(
    results.map(async (row) => {
      try {
        return await syncSpaceFeed(env.DB, row, fetcher, now);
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
    }),
  );

  let imported = 0;
  for (const s of settled) {
    if (s.status === 'fulfilled') imported += s.value.imported;
  }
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
export async function pruneExpiredFeedCards(db: Database, now: number): Promise<number> {
  const { results: vaults } = await db
    .prepare(
      `SELECT id, chat_settings FROM vaults
       WHERE encryption IS NULL AND chat_settings LIKE '%"retentionDays"%'`,
    )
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
    // Push primary eligibility into SQL so pinned/archived/todo/freshly-imported cards never starve the LIMIT window.
    const { results: candidates } = await db
      .prepare(
        `SELECT c.id, c.seq, c.payload, c.updated_at FROM cards c
         WHERE c.vault_id = ? AND c.deleted = 0
           AND json_type(c.payload, '$.feed') = 'object'
           AND json_extract(c.payload, '$.type') = 'note'
           AND coalesce(json_extract(c.payload, '$.pinnedAt'), 0) <= 0
           AND coalesce(json_extract(c.payload, '$.archived'), 0) = 0
           AND coalesce(json_extract(c.payload, '$.viewOnly'), 0) = 0
           AND c.updated_at < ?
           AND coalesce(json_extract(c.payload, '$.createdAt'), 0) < ?
           AND NOT EXISTS (SELECT 1 FROM comments cm WHERE cm.card_id = c.id)
           AND NOT EXISTS (SELECT 1 FROM entry_reminders er WHERE er.card_id = c.id)
           AND NOT EXISTS (SELECT 1 FROM card_shares cs WHERE cs.card_id = c.id)
         ORDER BY c.updated_at ASC
         LIMIT ?`,
      )
      .bind(v.id, cutoff, cutoff, MAX_PRUNE_PER_VAULT * 2)
      .all<{ id: string; seq: number; payload: string; updated_at: number }>();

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
  return prunedTotal;
}

function normalizePushedItem(raw: unknown, now: number): { item: ParsedFeedItem; platform?: FeedPlatform } | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const externalId = typeof o.externalId === 'string' ? o.externalId.trim().slice(0, 240) : '';
  if (!externalId) return null;

  const title = typeof o.title === 'string' ? o.title.replace(/\s+/g, ' ').trim().slice(0, 240) : '';
  const rawHtml = typeof o.html === 'string' ? o.html.slice(0, MAX_PUSH_HTML_CHARS) : '';
  const rawMd = typeof o.markdown === 'string' ? o.markdown : typeof o.text === 'string' ? o.text : '';
  const url = typeof o.url === 'string' && isPublicWebUrl(o.url.trim()) ? o.url.trim() : undefined;
  const markdown = rawMd ? rawMd.trim().slice(0, 8_000) : rawHtml ? feedHtmlToMarkdown(rawHtml, url) : '';
  const author = typeof o.author === 'string' ? o.author.replace(/\s+/g, ' ').trim().slice(0, 120) : undefined;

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
    const seen = new Set<string>();
    for (const img of o.images) {
      if (typeof img !== 'string') continue;
      const trimmed = img.trim();
      if (trimmed.startsWith('https://') && isPublicWebUrl(trimmed) && !seen.has(trimmed)) {
        seen.add(trimmed);
        images.push(trimmed);
        if (images.length >= 6) break;
      }
    }
  }

  if (!title && !markdown && !images.length && !url) return null;
  const platform = isFeedPlatform(o.platform) ? o.platform : undefined;
  return {
    item: { externalId, title, markdown, url, author, publishedAt, images },
    platform,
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
      return c.json({ error: 'Push payload exceeds 256 KB limit' }, 413);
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

    const rawBody = await c.req.text();
    if (new TextEncoder().encode(rawBody).byteLength > MAX_PUSH_BODY_BYTES) {
      return c.json({ error: 'Push payload exceeds 256 KB limit' }, 413);
    }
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
    const normalized = body.items
      .map((raw) => normalizePushedItem(raw, at))
      .filter((x): x is { item: ParsedFeedItem; platform?: FeedPlatform } => x !== null);

    if (!normalized.length) {
      return c.json({ imported: 0, skipped: body.items.length, rejected: 0, rejectedExternalIds: [], cardIds: [] });
    }

    const result = await ingestFeedItems(c.env.DB, feed, normalized, at);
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

    return c.json({
      imported: result.imported,
      skipped: result.skipped + result.rejected + (body.items.length - normalized.length),
      rejected: result.rejected,
      rejectedExternalIds: result.rejectedExternalIds,
      cardIds: result.cardIds,
    });
  });
}

/** Session-authenticated Space feed management routes (owners and admins only). */
export function spaceFeedSessionRoutes(app: Hono<AppEnv>, webFetch: WebFetch, now: () => number) {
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

    const url = typeof body.url === 'string' ? body.url.trim() : '';
    if (!isPublicWebUrl(url)) {
      return c.json({ error: 'Enter a valid public http(s) feed URL' }, 400);
    }
    const existingDup = await c.env.DB.prepare(
      `SELECT id FROM space_feeds WHERE vault_id = ? AND kind = 'rss' AND url = ?`,
    )
      .bind(vaultId, url)
      .first<{ id: string }>();
    if (existingDup) {
      return c.json({ error: 'That feed URL is already connected to this space' }, 409);
    }

    const platform: FeedPlatform = isFeedPlatform(body.platform) ? body.platform : detectFeedPlatform(url, rawTitle);
    const intervalMinutes = clampInterval(body.intervalMinutes);
    const fallbackTitle = rawTitle || new URL(url).hostname;

    await c.env.DB.prepare(
      `INSERT INTO space_feeds
       (id, vault_id, user_id, kind, platform, url, title, token_hash, interval_minutes, next_poll_at, created_at, updated_at)
       VALUES (?, ?, ?, 'rss', ?, ?, ?, NULL, ?, ?, ?, ?)`,
    )
      .bind(id, vaultId, userId, platform, url, fallbackTitle, intervalMinutes, at, at, at)
      .run();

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
      }>()
      .catch(() => null);
    if (!body) return c.json({ error: 'Invalid JSON body' }, 400);

    const resuming = body.paused === false && existing.paused !== 0;
    const rotating = body.rotateToken === true && existing.kind === 'push';
    if (auth.encrypted && (resuming || rotating)) {
      return c.json({ error: 'Feed sources cannot be active on an end-to-end encrypted space' }, 409);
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
    const nextPollAt = resuming ? at : existing.next_poll_at;

    await c.env.DB.prepare(
      `UPDATE space_feeds
       SET user_id = ?, title = ?, platform = ?, paused = ?, interval_minutes = ?, token_hash = ?,
           last_error = ?, error_streak = ?, next_poll_at = ?, updated_at = ?
       WHERE id = ? AND vault_id = ?`,
    )
      .bind(nextUserId, title, platform, paused, intervalMinutes, tokenHash, nextError, nextStreak, nextPollAt, at, feedId, vaultId)
      .run();

    const updated = (await c.env.DB.prepare(`SELECT * FROM space_feeds WHERE id = ?`).bind(feedId).first<SpaceFeedRow>())!;
    const origin = new URL(c.req.url).origin;
    return c.json<CreateSpaceFeedResponse>({
      feed: toFeedItem(updated),
      ...(newToken ? { token: newToken, pushUrl: `${origin}/api/feeds/push` } : {}),
    });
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

    const synced = await syncSpaceFeed(c.env.DB, activeFeed, webFetch, now(), {
      ignoreConditional: true,
    });
    return c.json<SyncSpaceFeedResponse>({
      feed: toFeedItem(synced.feed),
      imported: synced.imported,
      skipped: synced.skipped,
    });
  });
}
