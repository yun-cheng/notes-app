import { dcardForumDisplayName, isDirectDcardHost, MAX_DCARD_BOARDS, normalizeDcardForumAlias } from './dcardParser';
import { detectFeedPlatform } from './feedParser';
import { normalizePttBoardName, normalizePttFilterList, parsePttBoardUrl } from './pttParser';
import type { FeedPlatform } from './types';

/**
 * Extensible catalog of Space feed sources used by the "+ New Space" wizard across platforms.
 * Adding a new feed source in the future only requires adding an entry here and handling its input builder.
 */

export type FeedSourcePresetId =
  | 'ptt'
  | 'dcard'
  | 'rss'
  | 'youtube'
  | 'reddit'
  | 'ptt-live'
  | 'instagram'
  | 'threads'
  | 'x'
  | 'facebook';

export type FeedSourceGroup = 'direct' | 'bridge';

export interface FeedSourceCatalogItem {
  id: FeedSourcePresetId;
  group: FeedSourceGroup;
  mode: 'ptt' | 'dcard' | 'rss' | 'reddit' | 'push';
  platform: FeedPlatform;
  name: string;
  subtitle: string;
  badge: string;
  defaultSpaceName: string;
  placeholder?: string;
}

export const FEED_SOURCE_CATALOG: readonly FeedSourceCatalogItem[] = [
  {
    id: 'ptt',
    group: 'direct',
    mode: 'ptt',
    platform: 'ptt',
    name: 'PTT 批踢踢',
    subtitle: 'Taiwan BBS boards with full posts & live 推文',
    badge: 'Zero-login',
    defaultSpaceName: 'PTT',
    placeholder: 'Board name or URL (e.g. Gossiping, Stock, Soft_Job)',
  },
  {
    id: 'dcard',
    group: 'bridge',
    mode: 'dcard',
    platform: 'dcard',
    name: 'Dcard 低卡',
    subtitle: 'Taiwan Dcard forums with ❤️ likes & B1/B2 comments via browser extension or RSSHub',
    badge: 'Extension / RSSHub',
    defaultSpaceName: 'Dcard',
    placeholder: 'Optional self-hosted RSSHub Dcard URL (e.g. https://rsshub.example/dcard/forum/tech_job/popular)',
  },
  {
    id: 'rss',
    group: 'direct',
    mode: 'rss',
    platform: 'rss',
    name: 'RSS / Website',
    subtitle: 'Blogs, Substacks, news sites, or self-hosted RSSHub',
    badge: 'Auto-discover',
    defaultSpaceName: 'News',
    placeholder: 'https://blog.example.com or feed URL',
  },
  {
    id: 'youtube',
    group: 'direct',
    mode: 'rss',
    platform: 'youtube',
    name: 'YouTube Channel',
    subtitle: 'Follow any YouTube channel page or channel Atom feed',
    badge: 'Zero-login',
    defaultSpaceName: 'YouTube',
    placeholder: 'https://www.youtube.com/@channel or channel feed URL',
  },
  {
    id: 'reddit',
    group: 'direct',
    mode: 'reddit',
    platform: 'reddit',
    name: 'Reddit Subreddit',
    subtitle: 'Subscribe to any public subreddit via its RSS feed',
    badge: 'Zero-login',
    defaultSpaceName: 'Reddit',
    placeholder: 'Subreddit name (e.g. LocalLLaMA, programming)',
  },
  {
    id: 'ptt-live',
    group: 'bridge',
    mode: 'push',
    platform: 'ptt',
    name: 'PTT 即時 BBS',
    subtitle: 'Zero-lag PyPtt WebSocket bridge using your PTT account',
    badge: 'Real-time',
    defaultSpaceName: 'PTT Live',
  },
  {
    id: 'instagram',
    group: 'bridge',
    mode: 'push',
    platform: 'instagram',
    name: 'Instagram',
    subtitle: 'Sync your logged-in feed via browser extension or instagrapi',
    badge: 'Push bridge',
    defaultSpaceName: 'Instagram',
  },
  {
    id: 'threads',
    group: 'bridge',
    mode: 'push',
    platform: 'threads',
    name: 'Threads',
    subtitle: 'Sync your logged-in Threads feed via browser extension',
    badge: 'Push bridge',
    defaultSpaceName: 'Threads',
  },
  {
    id: 'x',
    group: 'bridge',
    mode: 'push',
    platform: 'x',
    name: 'X (Twitter)',
    subtitle: 'Sync your Following timeline via browser extension or twikit',
    badge: 'Push bridge',
    defaultSpaceName: 'X',
  },
  {
    id: 'facebook',
    group: 'bridge',
    mode: 'push',
    platform: 'facebook',
    name: 'Facebook',
    subtitle: 'Capture posts from logged-in Facebook tabs via browser extension',
    badge: 'Push bridge',
    defaultSpaceName: 'Facebook',
  },
];

const REDDIT_HOSTS = new Set([
  'reddit.com',
  'www.reddit.com',
  'old.reddit.com',
  'new.reddit.com',
  'sh.reddit.com',
  'm.reddit.com',
]);

const YOUTUBE_HOSTS = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'youtu.be']);
const URI_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const YOUTUBE_HANDLE_RE = /^@[A-Za-z0-9._-]{2,40}$/;

export function getFeedSourcePreset(id: string | null | undefined): FeedSourceCatalogItem {
  return FEED_SOURCE_CATALOG.find((item) => item.id === id) ?? FEED_SOURCE_CATALOG[0];
}

/** Extracts a valid subreddit name from `LocalLLaMA`, `r/LocalLLaMA`, `/r/LocalLLaMA`, or a reddit.com URL. */
export function normalizeRedditSubreddit(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const bareMatch = trimmed.match(/^(?:\/?r\/)?([A-Za-z0-9][A-Za-z0-9_]{1,29})\/?$/i);
  if (bareMatch) return bareMatch[1];
  if (URI_SCHEME_RE.test(trimmed) && !/^https?:\/\//i.test(trimmed)) return null;
  try {
    const u = new URL(/^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`);
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password) return null;
    if (!REDDIT_HOSTS.has(u.hostname.toLowerCase())) return null;
    const m = u.pathname.match(/^\/r\/([A-Za-z0-9][A-Za-z0-9_]{1,29})(?:\/|$)/i);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

/** Normalizes and validates a public http(s) URL for RSS/Website or YouTube feeds. */
function parsePublicFeedUrl(raw: string, presetId: FeedSourcePresetId): { url: URL } | { error: string } {
  let cleanUrl = raw.trim();
  if (!cleanUrl) {
    return {
      error:
        presetId === 'youtube'
          ? 'Paste a YouTube channel URL, @handle, or channel feed URL.'
          : 'Paste a website, RSS, Atom, JSON Feed, or RSSHub URL.',
    };
  }
  if (presetId === 'youtube' && YOUTUBE_HANDLE_RE.test(cleanUrl)) {
    cleanUrl = `https://www.youtube.com/${cleanUrl}`;
  } else if (!URI_SCHEME_RE.test(cleanUrl)) {
    cleanUrl = `https://${cleanUrl}`;
  }
  let parsed: URL;
  try {
    parsed = new URL(cleanUrl);
  } catch {
    return { error: 'Enter a valid public http(s) URL.' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { error: 'Enter a valid public http(s) URL.' };
  }
  if (parsed.username || parsed.password || !parsed.hostname.includes('.')) {
    return { error: 'Enter a valid public http(s) URL.' };
  }
  if (presetId === 'youtube' && !YOUTUBE_HOSTS.has(parsed.hostname.toLowerCase())) {
    return { error: 'Enter a valid YouTube channel URL or @handle (e.g. @3blue1brown).' };
  }
  return { url: parsed };
}

export const DEFAULT_FEED_SPACE_RETENTION_DAYS = 14;
export const MAX_MULTI_PTT_BOARDS = 12;
export const MAX_MULTI_DCARD_FORUMS = 12;

/** Deduplicates and normalizes one or more Dcard forum aliases/labels/URLs entered in the wizard. */
export function resolveDcardForumSelection(forums: readonly string[] = [], extraRaw = '', maxItems = MAX_MULTI_DCARD_FORUMS): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const pushOne = (raw: string) => {
    const clean = raw.trim();
    if (!clean) return;
    const resolved = normalizeDcardForumAlias(clean);
    if (!resolved || seen.has(resolved) || out.length >= maxItems) return;
    seen.add(resolved);
    out.push(resolved);
  };
  for (const f of forums) pushOne(f);
  for (const part of extraRaw.split(/[,，\s]+/)) pushOne(part);
  return out;
}

/** The boards picked and typed, and the first typed one that isn't a board. */
export function dcardBoardChoice(picked: readonly string[], typed: string): { boards: string[]; invalid: string | null } {
  const invalid = typed.split(/[,，\s]+/).find((part) => part && !normalizeDcardForumAlias(part)) ?? null;
  return { boards: resolveDcardForumSelection(picked, typed), invalid };
}

/** When a source was last checked, as its row says it. */
export function formatSyncedAgo(at: number | null, now: number): string {
  if (!at) return 'Not synced yet';
  const minutes = Math.floor(Math.max(0, now - at) / 60_000);
  if (minutes < 1) return 'Just now';
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h ago` : `${Math.floor(hours / 24)}d ago`;
}

/** Deduplicates and normalizes one or more PTT board names/URLs entered in the wizard. */
export function resolvePttBoardSelection(boards: readonly string[] = [], extraRaw = '', maxItems = MAX_MULTI_PTT_BOARDS): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const pushOne = (raw: string) => {
    const clean = raw.trim();
    if (!clean) return;
    const resolved = normalizePttBoardName(clean) ?? parsePttBoardUrl(clean)?.board ?? null;
    if (!resolved) return;
    const key = resolved.toLowerCase();
    if (seen.has(key) || out.length >= maxItems) return;
    seen.add(key);
    out.push(resolved);
  };
  for (const b of boards) pushOne(b);
  for (const part of extraRaw.split(/[,，\s]+/)) pushOne(part);
  return out;
}

/** Suggests a clean default Space name for the currently selected feed source and input. */
export function suggestFeedSpaceName(
  presetId: FeedSourcePresetId,
  opts: { pttBoard?: string; pttBoards?: readonly string[]; dcardForums?: readonly string[]; dcardForum?: string; url?: string; subreddit?: string } = {},
): string {
  const preset = getFeedSourcePreset(presetId);
  if (preset.mode === 'ptt') {
    const boards = resolvePttBoardSelection(opts.pttBoards, opts.pttBoard ?? '');
    if (boards.length === 1) return `PTT ${boards[0]}`;
    return preset.defaultSpaceName;
  }
  if (preset.mode === 'dcard') {
    const forums = resolveDcardForumSelection(opts.dcardForums, opts.dcardForum ?? '');
    if (forums.length === 1) return `Dcard ${dcardForumDisplayName(forums[0])}`;
    return preset.defaultSpaceName;
  }

  if (preset.mode === 'reddit') {
    const sub = opts.subreddit ? normalizeRedditSubreddit(opts.subreddit) : null;
    return sub ? `r/${sub}` : preset.defaultSpaceName;
  }
  if (preset.mode === 'rss' && opts.url?.trim()) {
    const raw = opts.url.trim();
    if (preset.id === 'youtube' && YOUTUBE_HANDLE_RE.test(raw)) {
      return `YouTube ${raw}`;
    }
    const parsed = parsePublicFeedUrl(raw, preset.id);
    if ('url' in parsed) {
      if (preset.id === 'youtube') {
        const handle = parsed.url.pathname.match(/^\/(@[A-Za-z0-9._-]{2,40})/);
        if (handle) return `YouTube ${handle[1]}`;
        return 'YouTube';
      }
      const host = parsed.url.hostname.replace(/^www\./i, '');
      if (host) return host.slice(0, 60);
    }
  }
  return preset.defaultSpaceName;
}

export interface BuildFeedSpaceInput {
  presetId: FeedSourcePresetId;
  pttBoard?: string;
  pttBoards?: readonly string[];
  dcardForums?: readonly string[];
  dcardForum?: string;
  minPush?: number;
  skipAnnouncements?: boolean;
  titleTags?: readonly string[];
  keywordsText?: string;
  authorsText?: string;
  url?: string;
  subreddit?: string;
  intervalMinutes?: number;
  spaceName?: string;
}

export interface BuiltSpaceFeedSpec {
  kind: 'rss' | 'push';
  platform?: FeedPlatform;
  url?: string;
  title?: string;
  intervalMinutes?: number;
  pttBoard?: string;
  minPush?: number;
  skipAnnouncements?: boolean;
  titleTags?: string[];
  keywords?: string[];
  authors?: string[];
}

export type BuiltFeedSpacePayload =
  | {
      ok: true;
      spaceName: string;
      feed: BuiltSpaceFeedSpec;
      feeds: BuiltSpaceFeedSpec[];
    }
  | { ok: false; error: string };

/** Validates user input for a Feed Space wizard step and returns the exact `createSpaceFeed` payload(s). */
export function buildFeedSpacePayload(input: BuildFeedSpaceInput): BuiltFeedSpacePayload {
  const preset = getFeedSourcePreset(input.presetId);
  const intervalMinutes = input.intervalMinutes ?? 30;
  const customName = (input.spaceName ?? '').trim().slice(0, 80);

  if (preset.mode === 'ptt') {
    const rawExtra = (input.pttBoard ?? '').trim();
    // If the user typed something in the custom board input, validate every token so typos aren't silently dropped.
    if (rawExtra) {
      const tokens = rawExtra.split(/[,，\s]+/).filter(Boolean);
      const invalid = tokens.find((t) => !(normalizePttBoardName(t) ?? parsePttBoardUrl(t)?.board));
      if (invalid) {
        return { ok: false, error: `“${invalid}” isn't a valid PTT board name (e.g. Gossiping, Stock, Soft_Job).` };
      }
    }
    const allBoards = resolvePttBoardSelection(input.pttBoards, rawExtra, MAX_MULTI_PTT_BOARDS + 1);
    if (allBoards.length > MAX_MULTI_PTT_BOARDS) {
      return { ok: false, error: `Pick up to ${MAX_MULTI_PTT_BOARDS} PTT boards at once (you can add more later in Space Settings).` };
    }
    const boards = allBoards;
    if (!boards.length) {
      return { ok: false, error: 'Pick at least one PTT board above or enter a board name (e.g. Gossiping, Stock, Soft_Job).' };
    }
    const spaceName = customName || (boards.length === 1 ? `PTT ${boards[0]}` : preset.defaultSpaceName);
    const titleTags = normalizePttFilterList(input.titleTags, { maxItems: 8, maxLen: 16, stripBrackets: true });
    const keywords = normalizePttFilterList(input.keywordsText, { maxItems: 8, maxLen: 32 });
    const authors = normalizePttFilterList(input.authorsText, { maxItems: 12, maxLen: 24, authorId: true });
    const feeds: BuiltSpaceFeedSpec[] = boards.map((board) => ({
      kind: 'rss',
      platform: 'ptt',
      pttBoard: board,
      minPush: input.minPush ?? 0,
      skipAnnouncements: input.skipAnnouncements ?? true,
      titleTags,
      keywords,
      authors,
      intervalMinutes,
    }));
    return {
      ok: true,
      spaceName,
      feed: feeds[0],
      feeds,
    };
  }

  if (preset.mode === 'dcard') {
    const rawRsshubUrl = (input.url ?? '').trim();
    const rawExtra = (input.dcardForum ?? '').trim();
    if (rawExtra) {
      const tokens = rawExtra.split(/[,，\s]+/).filter(Boolean);
      const invalid = tokens.find((t) => !normalizeDcardForumAlias(t));
      if (invalid) {
        return {
          ok: false,
          error: `“${invalid}” isn't a valid Dcard forum alias or URL (e.g. tech_job, stock, 科技業).`,
        };
      }
    }
    const allForums = resolveDcardForumSelection(input.dcardForums, rawExtra, MAX_DCARD_BOARDS + 1);
    if (allForums.length > MAX_DCARD_BOARDS) {
      return {
        ok: false,
        error: `Pick up to ${MAX_DCARD_BOARDS} Dcard forums for one space.`,
      };
    }
    const forums = allForums;
    const spaceName =
      customName || (forums.length === 1 ? `Dcard ${dcardForumDisplayName(forums[0])}` : preset.defaultSpaceName);
    if (rawRsshubUrl) {
      const parsedRes = parsePublicFeedUrl(rawRsshubUrl, preset.id);
      if ('error' in parsedRes) {
        return { ok: false, error: parsedRes.error };
      }
      if (isDirectDcardHost(parsedRes.url.href)) {
        return {
          ok: false,
          error:
            'Direct www.dcard.tw URLs are blocked by Cloudflare on the server. Leave the RSSHub URL blank to create a Browser Extension Push Bridge instead, or paste your self-hosted RSSHub Dcard URL.',
        };
      }
      const feed: BuiltSpaceFeedSpec = {
        kind: 'rss',
        platform: 'dcard',
        url: parsedRes.url.href,
        title: forums.length === 1 ? `Dcard ${dcardForumDisplayName(forums[0])}` : 'Dcard RSSHub',
        intervalMinutes,
      };
      return { ok: true, spaceName, feed, feeds: [feed] };
    }
    const feed: BuiltSpaceFeedSpec = {
      kind: 'push',
      platform: 'dcard',
      title: forums.length === 1 ? `Dcard ${dcardForumDisplayName(forums[0])}` : 'Dcard Browser Bridge',
    };
    return { ok: true, spaceName, feed, feeds: [feed] };
  }

  if (preset.mode === 'reddit') {
    const sub = normalizeRedditSubreddit(input.subreddit ?? '');
    if (!sub) {
      return { ok: false, error: 'Enter a valid subreddit name (e.g. LocalLLaMA or r/programming).' };
    }
    const spaceName = customName || `r/${sub}`;
    const feed: BuiltSpaceFeedSpec = {
      kind: 'rss',
      platform: 'reddit',
      url: `https://www.reddit.com/r/${sub}/.rss`,
      title: `r/${sub}`,
      intervalMinutes,
    };
    return { ok: true, spaceName, feed, feeds: [feed] };
  }

  if (preset.mode === 'rss') {
    const parsedRes = parsePublicFeedUrl(input.url ?? '', preset.id);
    if ('error' in parsedRes) {
      return { ok: false, error: parsedRes.error };
    }
    const href = parsedRes.url.href;
    const platform = preset.id === 'youtube' ? 'youtube' : detectFeedPlatform(href);
    const spaceName = customName || suggestFeedSpaceName(preset.id, { url: href });
    const feed: BuiltSpaceFeedSpec = {
      kind: 'rss',
      platform,
      url: href,
      intervalMinutes,
    };
    return { ok: true, spaceName, feed, feeds: [feed] };
  }

  // Push bridge preset (PTT Real-Time BBS, Instagram, Threads, X, Facebook)
  const spaceName = customName || preset.defaultSpaceName;
  const feed: BuiltSpaceFeedSpec = {
    kind: 'push',
    platform: preset.platform,
    title: preset.id === 'ptt-live' ? 'PyPtt Real-Time Bridge' : `${preset.name} Push Bridge`,
  };
  return { ok: true, spaceName, feed, feeds: [feed] };
}
