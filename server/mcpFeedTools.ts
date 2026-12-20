import { isVaultAdmin, type VaultRole } from '../src/domain/chatSettings';
import { displayTitle, plainText } from '../src/domain/content';
import {
  applyTasteDelta,
  clampBriefingHour,
  clampSerendipity,
  clampTzOffsetMinutes,
  computeLabelTrends,
  DEFAULT_FEED_TASTE_PROFILE,
  FEED_CONTENT_KINDS,
  feedAuthorKey,
  feedLabelKey,
  groupAndRankFeedCards,
  isFeedContentKind,
  sanitizeTimeZone,
  sanitizeWeightMap,
  VOTE_WEIGHT,
  type FeedBriefingWindow,
  type FeedCardAi,
  type FeedTasteProfile,
} from '../src/domain/feedDigest';
import { isDirectDcardHost } from '../src/domain/dcardParser';
import { detectFeedPlatform, isFeedPlatform } from '../src/domain/feedParser';
import type { NoteCard, TodoCard } from '../src/domain/types';
import type { Database } from './db';
import { notifyVaultMembers } from './live';
import {
  aiMayChangeSettings,
  bool,
  enumArg,
  findVault,
  intArg,
  isConstraintError,
  limit,
  names,
  rowToCard,
  SETTINGS_REFUSED,
  settingsVault,
  str,
  titleOf,
  when,
  type RawCardRow,
  type Scope,
  type Tool,
} from './mcpHelpers';
import { ToolError, type Json } from './mcpRpc';
import { isPublicWebUrl } from './unfurl';

const IN_JSON = '(SELECT value FROM json_each(?))';
const MAX_FEEDS_PER_VAULT = 25;
const MIN_INTERVAL_MINUTES = 15;
const MAX_INTERVAL_MINUTES = 24 * 60;
const MAX_INTEREST_PROMPT_CHARS = 800;
const MAX_DIGEST_SCAN = 250;

const WINDOW_MS: Record<FeedBriefingWindow, number> = {
  '24h': 86_400_000,
  '7d': 7 * 86_400_000,
  '30d': 30 * 86_400_000,
};

const BRIEFING_TTL_MS: Record<FeedBriefingWindow, number> = {
  '24h': 2 * 3_600_000,
  '7d': 6 * 3_600_000,
  '30d': 6 * 3_600_000,
};

interface SpaceFeedRow {
  id: string;
  vault_id: string;
  kind: string;
  platform: string;
  url: string | null;
  title: string;
  interval_minutes: number;
  last_polled_at: number | null;
  last_error: string | null;
  last_item_count: number;
  paused: number;
}

interface FeedTasteRow {
  lang: string;
  interest_prompt: string;
  label_weights: string;
  author_weights: string;
  kind_weights: string;
  learned_labels: string;
  learned_authors: string;
  learned_kinds: string;
  serendipity: number;
  auto_digest: number;
  morning_briefing_hour: number | null;
  tz_offset_minutes: number;
  time_zone: string;
  morning_briefing_push: number;
  last_morning_briefing_day: string;
  checkin_dismissed_at: number;
  updated_at: number;
}

interface FeedCardAiRow {
  card_id: string;
  vault_id: string;
  lang: string;
  labels: string;
  summary: string;
  cluster_key: string;
  cluster_title: string;
  kind: string;
  quality: number;
  entities: string;
  updated_at: number;
}

function parseJsonObject<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as T) : fallback;
  } catch {
    return fallback;
  }
}

function parseStringArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

async function loadTasteProfile(db: Database, userId: string): Promise<FeedTasteProfile> {
  const row = await db
    .prepare(
      `SELECT lang, interest_prompt, label_weights, author_weights, kind_weights,
              learned_labels, learned_authors, learned_kinds, serendipity,
              auto_digest, morning_briefing_hour, tz_offset_minutes, time_zone,
              morning_briefing_push, last_morning_briefing_day, checkin_dismissed_at, updated_at
       FROM feed_taste_profiles WHERE user_id = ?`,
    )
    .bind(userId)
    .first<FeedTasteRow>();
  if (!row) return { ...DEFAULT_FEED_TASTE_PROFILE };
  return {
    lang: row.lang || '',
    interestPrompt: row.interest_prompt || '',
    labelWeights: sanitizeWeightMap(parseJsonObject(row.label_weights, {}), -3, 3, feedLabelKey),
    authorWeights: sanitizeWeightMap(parseJsonObject(row.author_weights, {}), -3, 3, feedAuthorKey),
    kindWeights: sanitizeWeightMap(parseJsonObject(row.kind_weights, {}), -3, 3, (k) => (isFeedContentKind(k) ? k : '')),
    learnedLabels: sanitizeWeightMap(parseJsonObject(row.learned_labels, {}), -2, 2, feedLabelKey),
    learnedAuthors: sanitizeWeightMap(parseJsonObject(row.learned_authors, {}), -2, 2, feedAuthorKey),
    learnedKinds: sanitizeWeightMap(parseJsonObject(row.learned_kinds, {}), -2, 2, (k) => (isFeedContentKind(k) ? k : '')),
    serendipity: clampSerendipity(row.serendipity),
    autoDigest: row.auto_digest !== 0,
    morningBriefingHour: clampBriefingHour(row.morning_briefing_hour),
    tzOffsetMinutes: typeof row.tz_offset_minutes === 'number' ? row.tz_offset_minutes : 0,
    timeZone: sanitizeTimeZone(row.time_zone),
    morningBriefingPush: row.morning_briefing_push !== 0,
    lastMorningBriefingDay: row.last_morning_briefing_day || '',
    checkinDismissedAt: typeof row.checkin_dismissed_at === 'number' ? row.checkin_dismissed_at : 0,
    updatedAt: row.updated_at || 0,
  };
}

async function saveTasteProfile(db: Database, userId: string, profile: FeedTasteProfile, at: number): Promise<void> {
  await db
    .prepare(
      `INSERT INTO feed_taste_profiles (
         user_id, lang, interest_prompt, label_weights, author_weights, kind_weights,
         learned_labels, learned_authors, learned_kinds, serendipity,
         auto_digest, morning_briefing_hour, tz_offset_minutes, time_zone,
         morning_briefing_push, last_morning_briefing_day, checkin_dismissed_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         lang = excluded.lang,
         interest_prompt = excluded.interest_prompt,
         label_weights = excluded.label_weights,
         author_weights = excluded.author_weights,
         kind_weights = excluded.kind_weights,
         learned_labels = excluded.learned_labels,
         learned_authors = excluded.learned_authors,
         learned_kinds = excluded.learned_kinds,
         serendipity = excluded.serendipity,
         auto_digest = excluded.auto_digest,
         morning_briefing_hour = excluded.morning_briefing_hour,
         tz_offset_minutes = excluded.tz_offset_minutes,
         time_zone = excluded.time_zone,
         morning_briefing_push = excluded.morning_briefing_push,
         checkin_dismissed_at = excluded.checkin_dismissed_at,
         updated_at = excluded.updated_at`,
    )
    .bind(
      userId,
      profile.lang,
      profile.interestPrompt,
      JSON.stringify(profile.labelWeights),
      JSON.stringify(profile.authorWeights),
      JSON.stringify(profile.kindWeights),
      JSON.stringify(profile.learnedLabels),
      JSON.stringify(profile.learnedAuthors),
      JSON.stringify(profile.learnedKinds),
      profile.serendipity,
      profile.autoDigest ? 1 : 0,
      profile.morningBriefingHour,
      profile.tzOffsetMinutes,
      profile.timeZone,
      profile.morningBriefingPush ? 1 : 0,
      profile.lastMorningBriefingDay,
      profile.checkinDismissedAt,
      at,
    )
    .run();
}

function toFeedCardAi(row: FeedCardAiRow): FeedCardAi {
  return {
    cardId: row.card_id,
    vaultId: row.vault_id,
    lang: row.lang,
    labels: parseStringArray(row.labels),
    summary: row.summary || '',
    clusterKey: row.cluster_key || '',
    clusterTitle: row.cluster_title || '',
    kind: isFeedContentKind(row.kind) ? row.kind : 'news',
    quality: Math.max(1, Math.min(5, row.quality || 3)),
    entities: parseStringArray(row.entities),
    updatedAt: row.updated_at,
  };
}

function offsetMinutesForZone(timeZone: string, at: number): number {
  if (!timeZone) return 0;
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
    }).formatToParts(new Date(at));
    const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
    const localMs = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour'), get('minute'));
    const utcMin = Math.floor(at / 60_000) * 60_000;
    return clampTzOffsetMinutes(Math.round((localMs - utcMin) / 60_000));
  } catch {
    return 0;
  }
}

function formatFeedEntryLines(
  scope: Scope,
  card: NoteCard | TodoCard,
  ai: FeedCardAi | undefined,
  vote: -1 | 0 | 1,
  opts: { heading?: string; exploratory?: boolean; extras?: string[] } = {},
): string[] {
  const space = scope.vaults.get(card.vaultId)?.name ?? 'space';
  const meta = [
    card.feed?.platform,
    card.feed?.author || card.feed?.source,
    `space: ${space}`,
    ai ? `quality ${ai.quality}/5` : '',
    ai?.kind,
    opts.exploratory ? 'explore pick' : '',
    vote === 1 ? 'upvoted' : vote === -1 ? 'downvoted' : '',
    `id: ${card.id}`,
  ].filter(Boolean);
  const out = [`- ${opts.heading || displayTitle(card)} (${meta.join(', ')})`];
  const desc = ai?.summary || plainText(card.content, titleOf(scope)).slice(0, 160);
  if (desc) out.push(`  ${desc}`);
  if (opts.extras?.length) out.push(`  ${opts.extras.join(' · ')}`);
  if (card.feed?.url) out.push(`  URL: ${card.feed.url}`);
  return out;
}

function parseFeedUrl(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length > 2048 || !isPublicWebUrl(trimmed)) {
    throw new ToolError('"url" must be a public http:// or https:// feed URL.');
  }
  return new URL(trimmed).toString();
}

function formatWeightList(weights: Record<string, number>, sign: 'pos' | 'neg'): string[] {
  return Object.entries(weights)
    .filter(([, v]) => (sign === 'pos' ? v > 0 : v < 0))
    .sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]))
    .slice(0, 15)
    .map(([k, v]) => `${k} (${v > 0 ? `+${v}` : v})`);
}

function applyWeightEdits(
  current: Record<string, number>,
  opts: { boost?: string[]; mute?: string[]; clear?: string[] },
  normalizeKey: (k: string) => string,
): Record<string, number> {
  const next = { ...current };
  for (const raw of opts.clear ?? []) {
    const key = normalizeKey(raw);
    if (key) delete next[key];
  }
  for (const raw of opts.boost ?? []) {
    const key = normalizeKey(raw);
    if (key) next[key] = 2;
  }
  for (const raw of opts.mute ?? []) {
    const key = normalizeKey(raw);
    if (key) next[key] = -2;
  }
  return sanitizeWeightMap(next, -3, 3, normalizeKey);
}

export const FEED_TOOLS: Tool[] = [
  {
    name: 'list_feeds',
    title: 'List connected space feeds',
    description:
      'Lists RSS/Atom/JSON and social push feeds connected to spaces open to AI, including status, poll interval, item counts, and recent errors (never exposing push bridge tokens).',
    cards: false,
    inputSchema: {
      type: 'object',
      properties: {
        vault: { type: 'string', description: 'Optional space name or ID (from list_vaults)' },
      },
    },
    run: async (args, { scope, db }) => {
      const vaultRef = str(args, 'vault', { optional: true });
      const vault = vaultRef?.trim() ? findVault(scope, vaultRef) : undefined;
      const openVaultIds = vault ? [vault.id] : [...scope.vaults.keys()];
      if (!openVaultIds.length) return 'No spaces are open to AI.';

      const { results } = await db
        .prepare(
          `SELECT id, vault_id, kind, platform, url, title, interval_minutes, last_polled_at, last_error, last_item_count, paused
           FROM space_feeds
           WHERE vault_id IN ${IN_JSON}
           ORDER BY vault_id, created_at, id`,
        )
        .bind(JSON.stringify(openVaultIds))
        .all<SpaceFeedRow>();

      if (!results.length) {
        return vault ? `No feeds are connected to "${vault.name}".` : 'No feeds are connected to spaces open to AI.';
      }
      const roleByVaultId = new Map(scope.all.map((v) => [v.id, v.role]));
      return results
        .map((f) => {
          const spaceEntry = scope.vaults.get(f.vault_id);
          const space = spaceEntry?.name ?? 'space';
          const canSeeAdminDetails = isVaultAdmin(roleByVaultId.get(f.vault_id) as VaultRole | undefined);
          const parts = [
            f.kind === 'push' ? 'push bridge' : 'rss',
            f.platform,
            `space: ${space}`,
            f.paused ? 'paused' : `every ${f.interval_minutes}m`,
            f.last_polled_at ? `last synced ${when(f.last_polled_at)} (${f.last_item_count} items)` : 'not synced yet',
            `id: ${f.id}`,
          ];
          const details: string[] = [`- ${f.title} (${parts.join(', ')})`];
          // RSS URLs can embed private tokens (RSSHub keys, Substack/Patreon tokens); restrict URL & upstream error details to space admins.
          if (canSeeAdminDetails) {
            if (f.kind === 'rss' && f.url) details.push(`  URL: ${f.url}`);
            if (f.last_error) details.push(`  Last error: ${f.last_error}`);
          }
          return details.join('\n');
        })
        .join('\n');
    },
  },
  {
    name: 'manage_feed',
    title: 'Add, update, or remove an RSS feed in a space',
    description:
      'Manages RSS/Atom/JSON feed subscriptions in a writable space (requires "Let AI apps change settings" and owner/admin access): add an RSS URL, pause/resume/rename/change interval on an existing feed, or remove a feed. Push bridge tokens are never created or exposed via MCP.',
    write: true,
    destructive: true,
    cards: false,
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['add', 'update', 'remove'] },
        vault: { type: 'string', description: 'For add: space name or ID (from list_vaults)' },
        id: { type: 'string', description: 'For update / remove: feed ID from list_feeds' },
        url: { type: 'string', description: 'For add: public http:// or https:// RSS, Atom, or JSON Feed URL' },
        title: { type: 'string', maxLength: 120, description: 'Optional display title (defaults to URL hostname when adding)' },
        platform: { type: 'string', description: 'Optional platform label (web, rss, ptt, dcard, youtube, reddit, bluesky, mastodon, x, instagram, threads, facebook)' },
        interval_minutes: { type: 'integer', minimum: MIN_INTERVAL_MINUTES, maximum: MAX_INTERVAL_MINUTES, description: 'Poll interval in minutes (15 to 1440, default 30)' },
        paused: { type: 'boolean', description: 'For update: pause (true) or resume (false) polling' },
      },
      required: ['action'],
    },
    run: async (args, w) => {
      const action = enumArg(args, 'action', ['add', 'update', 'remove'] as const, 'add');
      if (!(await aiMayChangeSettings(w))) throw new ToolError(SETTINGS_REFUSED);
      const at = w.now();

      if (action === 'add') {
        const vaultRef = str(args, 'vault');
        const found = findVault(w.scope, vaultRef!);
        const vault = await settingsVault(w, found.id, { write: true });
        if (!isVaultAdmin(vault.role)) throw new ToolError(`Only the owner or an admin of "${vault.name}" can manage feeds.`);

        const url = parseFeedUrl(str(args, 'url', { max: 2048 })!);
        if (isDirectDcardHost(url)) {
          throw new ToolError(
            'Direct www.dcard.tw URLs are blocked by Cloudflare on the server. Create a Dcard Browser Extension Push Bridge in the app instead, or subscribe to a self-hosted RSSHub Dcard URL.',
          );
        }
        const rawTitle = str(args, 'title', { optional: true, max: 120 })?.trim();
        const title = rawTitle || new URL(url).hostname.replace(/^www\./, '').slice(0, 120);
        const rawPlatform = str(args, 'platform', { optional: true })?.trim().toLowerCase();
        if (rawPlatform && !isFeedPlatform(rawPlatform)) {
          throw new ToolError(`Unknown feed platform "${rawPlatform}".`);
        }
        const platform = rawPlatform ? rawPlatform : detectFeedPlatform(url, title);
        const interval =
          args.interval_minutes !== undefined
            ? intArg(args, 'interval_minutes', { min: MIN_INTERVAL_MINUTES, max: MAX_INTERVAL_MINUTES })
            : 30;

        const [countRow, dupRow] = await Promise.all([
          w.db.prepare(`SELECT COUNT(*) AS n FROM space_feeds WHERE vault_id = ?`).bind(vault.id).first<{ n: number }>(),
          w.db.prepare(`SELECT id, title FROM space_feeds WHERE vault_id = ? AND kind = 'rss' AND url = ?`).bind(vault.id, url).first<{ id: string; title: string }>(),
        ]);
        if (dupRow) throw new ToolError(`"${dupRow.title}" is already subscribed to that URL in "${vault.name}" (id: ${dupRow.id}).`);
        if ((countRow?.n ?? 0) >= MAX_FEEDS_PER_VAULT) {
          throw new ToolError(`"${vault.name}" already has the maximum of ${MAX_FEEDS_PER_VAULT} feeds.`);
        }

        const id = crypto.randomUUID();
        try {
          await w.db
            .prepare(
              `INSERT INTO space_feeds (
                 id, vault_id, user_id, kind, platform, url, title, interval_minutes,
                 next_poll_at, last_item_count, error_streak, paused, created_at, updated_at
               ) VALUES (?, ?, ?, 'rss', ?, ?, ?, ?, ?, 0, 0, 0, ?, ?)`,
            )
            .bind(id, vault.id, w.caller.user.id, platform, url, title, interval, at, at, at)
            .run();
        } catch (err) {
          if (isConstraintError(err)) throw new ToolError(`That feed URL is already subscribed in "${vault.name}".`);
          throw err;
        }
        await notifyVaultMembers(w.db, [vault.id]).catch(() => undefined);
        return `Subscribed "${vault.name}" to RSS feed "${title}" (${platform}, every ${interval}m, id: ${id}). It will poll on the next sync cycle.`;
      }

      const feedId = str(args, 'id', { max: 120 })!.trim();
      const row = await w.db
        .prepare(`SELECT id, vault_id, kind, title, interval_minutes, paused FROM space_feeds WHERE id = ?`)
        .bind(feedId)
        .first<{ id: string; vault_id: string; kind: string; title: string; interval_minutes: number; paused: number }>();
      if (!row || !w.scope.vaults.has(row.vault_id)) throw new ToolError(`No visible feed with ID ${feedId}.`);
      const vault = await settingsVault(w, row.vault_id, { write: true });
      if (!isVaultAdmin(vault.role)) throw new ToolError(`Only the owner or an admin of "${vault.name}" can manage feeds.`);

      if (action === 'remove') {
        await w.db.prepare(`DELETE FROM space_feeds WHERE id = ? AND vault_id = ?`).bind(row.id, row.vault_id).run();
        await notifyVaultMembers(w.db, [row.vault_id]).catch(() => undefined);
        return `Removed feed "${row.title}" from "${vault.name}".`;
      }

      const nextTitle = str(args, 'title', { optional: true, max: 120 })?.trim();
      if (args.title !== undefined && !nextTitle) throw new ToolError('"title" cannot be empty.');
      const nextPaused = bool(args, 'paused');
      const nextInterval =
        args.interval_minutes !== undefined
          ? intArg(args, 'interval_minutes', { min: MIN_INTERVAL_MINUTES, max: MAX_INTERVAL_MINUTES })
          : undefined;
      if (nextInterval !== undefined && row.kind === 'push') {
        throw new ToolError('Push bridges do not poll on an interval.');
      }
      if (nextTitle === undefined && nextPaused === undefined && nextInterval === undefined) {
        throw new ToolError('Give at least one of "title", "paused", or "interval_minutes" to update.');
      }
      const sets: string[] = ['updated_at = ?'];
      const binds: unknown[] = [at];
      const changes: string[] = [];
      if (nextTitle !== undefined) {
        sets.push('title = ?');
        binds.push(nextTitle);
        changes.push('title');
      }
      if (nextPaused !== undefined) {
        sets.push('paused = ?');
        binds.push(nextPaused ? 1 : 0);
        if (!nextPaused) {
          sets.push('next_poll_at = ?');
          binds.push(at);
        }
        changes.push(nextPaused ? 'paused' : 'resumed');
      }
      if (nextInterval !== undefined) {
        sets.push('interval_minutes = ?');
        binds.push(nextInterval);
        changes.push(`interval (${nextInterval}m)`);
      }
      await w.db
        .prepare(`UPDATE space_feeds SET ${sets.join(', ')} WHERE id = ? AND vault_id = ?`)
        .bind(...binds, row.id, row.vault_id)
        .run();
      await notifyVaultMembers(w.db, [row.vault_id]).catch(() => undefined);
      return `Updated feed "${nextTitle ?? row.title}" in "${vault.name}" (${changes.join(', ')}).`;
    },
  },
  {
    name: 'get_feed_digest',
    title: 'Read AI Personal Newsroom digest',
    description:
      'Returns AI-ranked feed stories, clusters, topic trends, and 1-line summaries across Feed-Linked Spaces open to AI. Supports "for_you" (personalized), "explore" (fresh perspectives), and "latest" modes, time windows (24h, 7d, 30d), and topic label filters.',
    cards: false,
    inputSchema: {
      type: 'object',
      properties: {
        vault: { type: 'string', description: 'Optional space name or ID (from list_vaults)' },
        mode: { type: 'string', enum: ['for_you', 'explore', 'latest'], default: 'for_you' },
        window: { type: 'string', enum: ['24h', '7d', '30d'], default: '7d' },
        label: { type: 'string', description: 'Optional topic label to filter by (e.g. "AI", "Photography")' },
        high_signal_only: { type: 'boolean', default: false, description: 'Only include high-signal items (quality 4–5)' },
        limit: { type: 'integer', minimum: 1, maximum: 40, default: 15 },
      },
    },
    run: async (args, { scope, db, caller, now }) => {
      const vaultRef = str(args, 'vault', { optional: true });
      const vault = vaultRef?.trim() ? findVault(scope, vaultRef) : undefined;
      const mode = enumArg(args, 'mode', ['for_you', 'explore', 'latest'] as const, 'for_you');
      const windowKey = enumArg(args, 'window', ['24h', '7d', '30d'] as const, '7d');
      const filterLabel = str(args, 'label', { optional: true, max: 80 })?.trim() || undefined;
      const highSignalOnly = bool(args, 'high_signal_only') === true;
      const max = limit(args, 15, 40);

      const openVaultIds = vault ? [vault.id] : [...scope.vaults.keys()];
      if (!openVaultIds.length) return 'No spaces are open to AI.';

      const at = now();
      const sinceMs = at - WINDOW_MS[windowKey];
      const userId = caller.user.id;

      const [{ results: cardRows }, profile] = await Promise.all([
        db
          .prepare(
            `SELECT id, vault_id, updated_at, deleted, seq, payload
             FROM cards
             WHERE deleted = 0
               AND vault_id IN ${IN_JSON}
               AND substr(payload, 1, 1) = '{'
               AND json_type(payload, '$.feed') = 'object'
               AND COALESCE(json_extract(payload, '$.createdAt'), updated_at) >= ?
             ORDER BY COALESCE(json_extract(payload, '$.createdAt'), updated_at) DESC
             LIMIT ?`,
          )
          .bind(JSON.stringify(openVaultIds), sinceMs, MAX_DIGEST_SCAN)
          .all<RawCardRow>(),
        loadTasteProfile(db, userId),
      ]);

      const feedCards: (NoteCard | TodoCard)[] = [];
      for (const row of cardRows) {
        try {
          const { card } = rowToCard(row);
          if ((card.type === 'note' || card.type === 'todo') && card.feed && !card.archived && !card.template) {
            feedCards.push(card);
          }
        } catch {
          // Skip unreadable payloads.
        }
      }

      if (!feedCards.length) {
        return vault
          ? `No feed items found in "${vault.name}" in the last ${windowKey}.`
          : `No feed items found across AI-open spaces in the last ${windowKey}.`;
      }

      const cardIdsJson = JSON.stringify(feedCards.map((c) => c.id));
      const preferredLang = profile.lang || 'en';
      const [{ results: aiRows }, { results: fbRows }] = await Promise.all([
        db
          .prepare(
            `SELECT card_id, vault_id, lang, labels, summary, cluster_key, cluster_title, kind, quality, entities, updated_at
             FROM feed_card_ai
             WHERE card_id IN ${IN_JSON}
             ORDER BY CASE WHEN lang = ? THEN 0 WHEN lang = 'en' THEN 1 ELSE 2 END, updated_at DESC`,
          )
          .bind(cardIdsJson, preferredLang)
          .all<FeedCardAiRow>(),
        db
          .prepare(`SELECT card_id, vote FROM feed_feedback WHERE user_id = ? AND card_id IN ${IN_JSON}`)
          .bind(userId, cardIdsJson)
          .all<{ card_id: string; vote: number }>(),
      ]);

      const aiByCard = new Map<string, FeedCardAi>();
      for (const r of aiRows) {
        if (!aiByCard.has(r.card_id)) aiByCard.set(r.card_id, toFeedCardAi(r));
      }
      const votes = new Map<string, -1 | 0 | 1>();
      for (const r of fbRows) {
        votes.set(r.card_id, r.vote === 1 ? 1 : r.vote === -1 ? -1 : 0);
      }

      // Only show a cached briefing when scoped to one AI-open space or when zero spaces are closed to AI.
      let cachedBriefing: { headline: string; summary: string; generated_at: number } | null = null;
      const allSpacesOpen = scope.all.length === scope.vaults.size;
      if (vault || allSpacesOpen) {
        const labelKey = filterLabel ? feedLabelKey(filterLabel) : 'all';
        const scopeKey = JSON.stringify([windowKey, vault ? vault.id : 'all', labelKey, preferredLang]);
        cachedBriefing = await db
          .prepare(`SELECT headline, summary, generated_at FROM feed_briefings WHERE user_id = ? AND scope_key = ?`)
          .bind(userId, scopeKey)
          .first<{ headline: string; summary: string; generated_at: number }>();
      }

      const lines: string[] = [
        `# Feed digest (${mode}, ${windowKey}${vault ? ` — ${vault.name}` : ' — All open spaces'}${filterLabel ? ` · topic: ${filterLabel}` : ''})`,
        '',
      ];

      if (cachedBriefing?.headline && at - cachedBriefing.generated_at < BRIEFING_TTL_MS[windowKey]) {
        lines.push(`## Cached briefing (${when(cachedBriefing.generated_at)})`, `**${cachedBriefing.headline}**`);
        if (cachedBriefing.summary) lines.push(cachedBriefing.summary);
        lines.push('');
      }

      if (!filterLabel) {
        const trends = computeLabelTrends(feedCards, aiByCard, at, WINDOW_MS[windowKey]).slice(0, 8);
        if (trends.length) {
          lines.push(
            '## Trending topics',
            trends.map((t) => `- ${t.label} (${t.totalCount} posts, ${t.status})`).join('\n'),
            '',
          );
        }
      }

      if (mode === 'latest') {
        const labelKey = filterLabel ? feedLabelKey(filterLabel) : '';
        const filtered = feedCards
          .filter((c) => {
            const ai = aiByCard.get(c.id);
            if (labelKey && !ai?.labels.some((l) => feedLabelKey(l) === labelKey)) return false;
            if (highSignalOnly && (ai?.quality ?? 3) < 4) return false;
            return true;
          })
          .slice(0, max);
        if (!filtered.length) return `No feed items match those filters in the last ${windowKey}.`;
        lines.push(`## Latest items (${filtered.length})`);
        for (const card of filtered) {
          const ai = aiByCard.get(card.id);
          const extras = ai?.labels.length ? [`Topics: ${ai.labels.join(', ')}`] : [];
          lines.push(...formatFeedEntryLines(scope, card, ai, votes.get(card.id) ?? 0, { extras }));
        }
        return lines.join('\n').trim();
      }

      const clusters = groupAndRankFeedCards(feedCards, aiByCard, profile, votes, at, {
        filterLabel,
        highSignalOnly,
        exploreMode: mode === 'explore',
      }).slice(0, max);

      if (!clusters.length) return `No feed items match those filters in the last ${windowKey}.`;

      lines.push(`## Top stories (${clusters.length} clusters from ${feedCards.length} posts)`);
      for (const cluster of clusters) {
        const { card, ai, vote, reasons } = cluster.primary;
        const extras: string[] = [];
        if (cluster.labels.length) extras.push(`Topics: ${cluster.labels.join(', ')}`);
        if (cluster.related.length) {
          extras.push(`+${cluster.related.length} related (${cluster.related.slice(0, 3).map((r) => r.card.id).join(', ')})`);
        }
        if (reasons.length) extras.push(`Why: ${reasons.slice(0, 2).map((r) => r.text).join(', ')}`);
        lines.push(...formatFeedEntryLines(scope, card, ai, vote, { heading: cluster.headline, exploratory: cluster.exploratory, extras }));
      }
      return lines.join('\n').trim();
    },
  },
  {
    name: 'rate_feed_item',
    title: 'Upvote or downvote a feed item',
    description:
      'Records a thumbs-up ("up"), thumbs-down ("down"), or "clear" vote on a feed post in a writable space, teaching the AI Personal Newsroom ranking profile.',
    write: true,
    cards: false,
    inputSchema: {
      type: 'object',
      properties: {
        card_id: { type: 'string', description: 'Feed card ID (from get_feed_digest or search_cards)' },
        vote: { type: 'string', enum: ['up', 'down', 'clear'] },
      },
      required: ['card_id', 'vote'],
    },
    run: async (args, w) => {
      const cardId = str(args, 'card_id', { max: 120 })!.trim();
      const voteStr = enumArg(args, 'vote', ['up', 'down', 'clear'] as const, 'up');
      const nextVote: -1 | 0 | 1 = voteStr === 'up' ? 1 : voteStr === 'down' ? -1 : 0;

      const row = await w.db
        .prepare(`SELECT id, vault_id, updated_at, deleted, seq, payload FROM cards WHERE id = ?`)
        .bind(cardId)
        .first<RawCardRow>();
      if (!row || row.deleted || row.payload.startsWith('e1:')) throw new ToolError(`No visible feed card with ID ${cardId}.`);
      const vault = w.scope.vaults.get(row.vault_id);
      if (!vault) throw new ToolError(`No visible feed card with ID ${cardId}.`);
      if (!vault.write) throw new ToolError(`"${vault.name}" is open to AI to read only.`);
      const { card } = rowToCard(row);
      if (!card.feed) throw new ToolError(`"${displayTitle(card)}" is not a feed item.`);

      const userId = w.caller.user.id;
      const at = w.now();
      const [prevRow, aiRow, profile] = await Promise.all([
        w.db.prepare(`SELECT vote, signals FROM feed_feedback WHERE user_id = ? AND card_id = ?`).bind(userId, cardId).first<{ vote: number; signals: string }>(),
        w.db
          .prepare(`SELECT labels, kind FROM feed_card_ai WHERE card_id = ? ORDER BY updated_at DESC LIMIT 1`)
          .bind(cardId)
          .first<{ labels: string; kind: string }>(),
        loadTasteProfile(w.db, userId),
      ]);

      const prevVote: -1 | 0 | 1 = prevRow?.vote === 1 ? 1 : prevRow?.vote === -1 ? -1 : 0;
      const signals = parseStringArray(prevRow?.signals);
      const signalName = nextVote === 1 ? 'vote_up' : nextVote === -1 ? 'vote_down' : 'vote_clear';
      if (!signals.includes(signalName)) signals.push(signalName);

      await w.db
        .prepare(
          `INSERT INTO feed_feedback (user_id, card_id, vote, signals, updated_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(user_id, card_id) DO UPDATE SET vote = excluded.vote, signals = excluded.signals, updated_at = excluded.updated_at`,
        )
        .bind(userId, cardId, nextVote, JSON.stringify(signals.slice(-20)), at)
        .run();

      const weightOf = (v: -1 | 0 | 1) => (v === 1 ? VOTE_WEIGHT[1] : v === -1 ? VOTE_WEIGHT['-1'] : VOTE_WEIGHT[0]);
      const delta = weightOf(nextVote) - weightOf(prevVote);
      if (Math.abs(delta) >= 0.001) {
        const ai = aiRow ? { labels: parseStringArray(aiRow.labels), kind: isFeedContentKind(aiRow.kind) ? aiRow.kind : ('news' as const) } : null;
        const nextProfile = applyTasteDelta(profile, ai, card.feed.author || card.feed.source, delta, at, { skipDecay: nextVote === 0 });
        await saveTasteProfile(w.db, userId, nextProfile, at);
      }

      const verb = nextVote === 1 ? 'Upvoted' : nextVote === -1 ? 'Downvoted' : 'Cleared vote on';
      return `${verb} "${displayTitle(card)}" and updated your feed ranking preferences.`;
    },
  },
  {
    name: 'get_feed_taste',
    title: 'Show AI Newsroom taste profile',
    description:
      'Shows the user’s AI Personal Newsroom ranking profile: interest steering prompt, boosted/muted topics, authors and content kinds, learned preferences, serendipity, auto-digest, and scheduled Morning Briefing.',
    cards: false,
    inputSchema: { type: 'object', properties: {} },
    run: async (_args, w) => {
      const [profile, allowed] = await Promise.all([
        loadTasteProfile(w.db, w.caller.user.id),
        aiMayChangeSettings(w),
      ]);
      const lines = [
        '# AI Newsroom taste profile',
        '',
        `Interest prompt: ${profile.interestPrompt || '(none)'}`,
        `Language: ${profile.lang || 'auto'} · Serendipity: ${Math.round(profile.serendipity * 100)}%`,
        `Auto-digest new feed posts: ${profile.autoDigest ? 'on' : 'off'}`,
        `Scheduled Morning Briefing: ${profile.morningBriefingHour !== null ? `${String(profile.morningBriefingHour).padStart(2, '0')}:00 (${profile.timeZone || 'UTC'}${profile.morningBriefingPush ? ', push on' : ''})` : 'off'}`,
      ];
      const boostedTopics = formatWeightList(profile.labelWeights, 'pos');
      const mutedTopics = formatWeightList(profile.labelWeights, 'neg');
      const boostedAuthors = formatWeightList(profile.authorWeights, 'pos');
      const mutedAuthors = formatWeightList(profile.authorWeights, 'neg');
      const kindOverrides = Object.entries(profile.kindWeights).map(([k, v]) => `${k} (${v > 0 ? `+${v}` : v})`);
      const learnedTopics = formatWeightList(profile.learnedLabels, 'pos').slice(0, 8);

      if (boostedTopics.length) lines.push(`Boosted topics: ${boostedTopics.join(', ')}`);
      if (mutedTopics.length) lines.push(`Muted topics: ${mutedTopics.join(', ')}`);
      if (boostedAuthors.length) lines.push(`Boosted authors: ${boostedAuthors.join(', ')}`);
      if (mutedAuthors.length) lines.push(`Muted authors: ${mutedAuthors.join(', ')}`);
      if (kindOverrides.length) lines.push(`Content kind overrides: ${kindOverrides.join(', ')}`);
      if (learnedTopics.length) lines.push(`Learned favorite topics: ${learnedTopics.join(', ')}`);
      lines.push(
        '',
        allowed
          ? 'AI apps may update this profile via update_feed_taste.'
          : 'AI apps may not change settings yet (user can enable it in Settings → Privacy and security → AI apps).',
      );
      return lines.join('\n');
    },
  },
  {
    name: 'update_feed_taste',
    title: 'Tune AI Newsroom taste profile',
    description:
      'Updates the user’s AI Personal Newsroom ranking preferences (requires "Let AI apps change settings"): set the interest prompt, serendipity (0 to 0.5), boost/mute/clear topics or authors, adjust content kind weights, or toggle auto-digest and scheduled Morning Briefing.',
    write: true,
    cards: false,
    inputSchema: {
      type: 'object',
      properties: {
        interest_prompt: { type: 'string', maxLength: MAX_INTEREST_PROMPT_CHARS, description: 'Plain-English steering prompt (empty string clears it)' },
        serendipity: { type: 'number', minimum: 0, maximum: 0.5, description: 'Share of exploratory stories (0 to 0.5)' },
        boost_labels: { type: 'array', items: { type: 'string' }, description: 'Topic labels to boost (+2)' },
        mute_labels: { type: 'array', items: { type: 'string' }, description: 'Topic labels to mute (-2)' },
        clear_labels: { type: 'array', items: { type: 'string' }, description: 'Topic label overrides to reset to neutral' },
        boost_authors: { type: 'array', items: { type: 'string' }, description: 'Authors or sources to boost (+2)' },
        mute_authors: { type: 'array', items: { type: 'string' }, description: 'Authors or sources to mute (-2)' },
        clear_authors: { type: 'array', items: { type: 'string' }, description: 'Author/source overrides to reset to neutral' },
        kind_weights: {
          type: 'object',
          description: `Map of content kind (${FEED_CONTENT_KINDS.join(', ')}) to weight (-3 to 3; 0 clears)`,
        },
        auto_digest: { type: 'boolean', description: 'Automatically enrich new feed posts in the background' },
        morning_briefing_hour: { type: ['integer', 'null'], minimum: 0, maximum: 23, description: 'Local hour (0–23) for daily Morning Briefing, or null to disable' },
        time_zone: { type: 'string', maxLength: 64, description: 'Optional IANA time zone (e.g. America/Los_Angeles, Asia/Taipei)' },
      },
    },
    run: async (args, w) => {
      if (!(await aiMayChangeSettings(w))) throw new ToolError(SETTINGS_REFUSED);
      const userId = w.caller.user.id;
      const at = w.now();
      const profile = await loadTasteProfile(w.db, userId);
      const next: FeedTasteProfile = { ...profile };
      const changes: string[] = [];

      const prompt = str(args, 'interest_prompt', { optional: true, max: MAX_INTEREST_PROMPT_CHARS });
      if (prompt !== undefined) {
        next.interestPrompt = prompt.trim();
        changes.push('interest prompt');
      }

      if (args.serendipity !== undefined) {
        if (typeof args.serendipity !== 'number' || !Number.isFinite(args.serendipity) || args.serendipity < 0 || args.serendipity > 0.5) {
          throw new ToolError('"serendipity" must be a number between 0 and 0.5.');
        }
        next.serendipity = clampSerendipity(args.serendipity);
        changes.push('serendipity');
      }

      const boostLabels = names(args, 'boost_labels');
      const muteLabels = names(args, 'mute_labels');
      const clearLabels = names(args, 'clear_labels');
      if (boostLabels || muteLabels || clearLabels) {
        next.labelWeights = applyWeightEdits(next.labelWeights, { boost: boostLabels, mute: muteLabels, clear: clearLabels }, feedLabelKey);
        changes.push('topic weights');
      }

      const boostAuthors = names(args, 'boost_authors');
      const muteAuthors = names(args, 'mute_authors');
      const clearAuthors = names(args, 'clear_authors');
      if (boostAuthors || muteAuthors || clearAuthors) {
        next.authorWeights = applyWeightEdits(next.authorWeights, { boost: boostAuthors, mute: muteAuthors, clear: clearAuthors }, feedAuthorKey);
        changes.push('author weights');
      }

      if (args.kind_weights !== undefined) {
        if (!args.kind_weights || typeof args.kind_weights !== 'object' || Array.isArray(args.kind_weights)) {
          throw new ToolError('"kind_weights" must be an object mapping content kinds to numbers from -3 to 3.');
        }
        const merged = { ...next.kindWeights };
        for (const [k, v] of Object.entries(args.kind_weights as Json)) {
          if (!isFeedContentKind(k)) throw new ToolError(`Unknown content kind "${k}". Use: ${FEED_CONTENT_KINDS.join(', ')}.`);
          if (typeof v !== 'number' || !Number.isFinite(v) || v < -3 || v > 3) {
            throw new ToolError(`Weight for "${k}" must be a number from -3 to 3.`);
          }
          if (v === 0) delete merged[k];
          else merged[k] = Math.round(v);
        }
        next.kindWeights = sanitizeWeightMap(merged, -3, 3, (k) => (isFeedContentKind(k) ? k : ''));
        changes.push('content kind weights');
      }

      const autoDigest = bool(args, 'auto_digest');
      if (autoDigest !== undefined) {
        next.autoDigest = autoDigest;
        changes.push(autoDigest ? 'auto-digest on' : 'auto-digest off');
      }

      if (args.morning_briefing_hour !== undefined) {
        if (args.morning_briefing_hour === null) {
          next.morningBriefingHour = null;
          next.morningBriefingPush = false;
          changes.push('morning briefing off');
        } else {
          const hr = intArg(args, 'morning_briefing_hour', { min: 0, max: 23 });
          next.morningBriefingHour = hr;
          changes.push(`morning briefing (${String(hr).padStart(2, '0')}:00)`);
        }
      }

      const tz = str(args, 'time_zone', { optional: true, max: 64 });
      if (tz !== undefined) {
        const cleanTz = sanitizeTimeZone(tz);
        if (tz.trim() && !cleanTz) throw new ToolError(`"${tz}" is not a valid IANA time zone (e.g. America/Los_Angeles).`);
        next.timeZone = cleanTz;
        next.tzOffsetMinutes = offsetMinutesForZone(cleanTz, at);
        changes.push('time zone');
      }

      if (!changes.length) throw new ToolError('Give at least one preference to update.');
      next.updatedAt = at;
      await saveTasteProfile(w.db, userId, next, at);
      if (changes.some((c) => c === 'interest prompt' || c === 'topic weights' || c === 'author weights' || c === 'content kind weights' || c === 'language')) {
        await w.db.prepare(`DELETE FROM feed_briefings WHERE user_id = ?`).bind(userId).run();
      }
      return `Updated AI Newsroom taste profile (${changes.join(', ')}).`;
    },
  },
];
