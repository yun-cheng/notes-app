import { detectFeedPlatform } from './feedParser';
import { normalizePttBoardName, normalizePttFilterList, parsePttBoardUrl } from './pttParser';
import type { FeedPlatform } from './types';

/**
 * Extensible catalog of Space feed sources used by the "+ New Space" wizard across platforms.
 * Adding a new feed source in the future only requires adding an entry here and handling its input builder.
 */

export type FeedSourcePresetId =
  | 'ptt'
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
  mode: 'ptt' | 'rss' | 'reddit' | 'push';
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

/** Suggests a clean default Space name for the currently selected feed source and input. */
export function suggestFeedSpaceName(
  presetId: FeedSourcePresetId,
  opts: { pttBoard?: string; url?: string; subreddit?: string } = {},
): string {
  const preset = getFeedSourcePreset(presetId);
  if (preset.mode === 'ptt') {
    const board = opts.pttBoard ? normalizePttBoardName(opts.pttBoard) ?? parsePttBoardUrl(opts.pttBoard)?.board : null;
    return board ? `PTT ${board}` : preset.defaultSpaceName;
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

export type BuiltFeedSpacePayload =
  | {
      ok: true;
      spaceName: string;
      feed: {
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
      };
    }
  | { ok: false; error: string };

/** Validates user input for a Feed Space wizard step and returns the exact `createSpaceFeed` payload. */
export function buildFeedSpacePayload(input: BuildFeedSpaceInput): BuiltFeedSpacePayload {
  const preset = getFeedSourcePreset(input.presetId);
  const intervalMinutes = input.intervalMinutes ?? 30;
  const customName = (input.spaceName ?? '').trim().slice(0, 80);

  if (preset.mode === 'ptt') {
    const raw = (input.pttBoard ?? '').trim();
    const board = normalizePttBoardName(raw) ?? parsePttBoardUrl(raw)?.board ?? null;
    if (!board) {
      return { ok: false, error: 'Pick a PTT board above or enter a valid board name (e.g. Gossiping, Stock, Soft_Job).' };
    }
    const spaceName = customName || `PTT ${board}`;
    return {
      ok: true,
      spaceName,
      feed: {
        kind: 'rss',
        platform: 'ptt',
        pttBoard: board,
        minPush: input.minPush ?? 0,
        skipAnnouncements: input.skipAnnouncements ?? true,
        titleTags: normalizePttFilterList(input.titleTags, { maxItems: 8, maxLen: 16, stripBrackets: true }),
        keywords: normalizePttFilterList(input.keywordsText, { maxItems: 8, maxLen: 32 }),
        authors: normalizePttFilterList(input.authorsText, { maxItems: 12, maxLen: 24, authorId: true }),
        intervalMinutes,
      },
    };
  }

  if (preset.mode === 'reddit') {
    const sub = normalizeRedditSubreddit(input.subreddit ?? '');
    if (!sub) {
      return { ok: false, error: 'Enter a valid subreddit name (e.g. LocalLLaMA or r/programming).' };
    }
    const spaceName = customName || `r/${sub}`;
    return {
      ok: true,
      spaceName,
      feed: {
        kind: 'rss',
        platform: 'reddit',
        url: `https://www.reddit.com/r/${sub}/.rss`,
        title: `r/${sub}`,
        intervalMinutes,
      },
    };
  }

  if (preset.mode === 'rss') {
    const parsedRes = parsePublicFeedUrl(input.url ?? '', preset.id);
    if ('error' in parsedRes) {
      return { ok: false, error: parsedRes.error };
    }
    const href = parsedRes.url.href;
    const platform = preset.id === 'youtube' ? 'youtube' : detectFeedPlatform(href);
    const spaceName = customName || suggestFeedSpaceName(preset.id, { url: href });
    return {
      ok: true,
      spaceName,
      feed: {
        kind: 'rss',
        platform,
        url: href,
        intervalMinutes,
      },
    };
  }

  // Push bridge preset (PTT Real-Time BBS, Instagram, Threads, X, Facebook)
  const spaceName = customName || preset.defaultSpaceName;
  return {
    ok: true,
    spaceName,
    feed: {
      kind: 'push',
      platform: preset.platform,
      title: preset.id === 'ptt-live' ? 'PyPtt Real-Time Bridge' : `${preset.name} Push Bridge`,
    },
  };
}
