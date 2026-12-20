/**
 * Shared metadata-only product analytics & client crash schema used by both the web app and Worker.
 *
 * Privacy contract:
 * - Only fixed allowlisted event names and parameterized route templates are accepted.
 * - Never includes note text, titles, search terms, space names, user IDs, emails, or raw entity IDs.
 */

export const PRODUCT_EVENTS = [
  'page_viewed',
  'entry_created',
  'todo_completed',
  'space_created',
  'space_encrypted',
  'sticker_sent',
  'call_started',
  'search_used',
  'backup_exported',
  'report_submitted',
  'telegram_linked',
  'notion_connected',
  'google_photos_connected',
  'ai_app_connected',
] as const;

export type ProductEventName = (typeof PRODUCT_EVENTS)[number];

export const PRODUCT_EVENT_SET: ReadonlySet<string> = new Set(PRODUCT_EVENTS);

export const TELEMETRY_PLATFORMS = ['web', 'pwa', 'ios', 'macos', 'android'] as const;
export type TelemetryPlatform = (typeof TELEMETRY_PLATFORMS)[number];
const PLATFORM_SET: ReadonlySet<string> = new Set(TELEMETRY_PLATFORMS);

export function normalizePlatform(raw: unknown): TelemetryPlatform {
  return typeof raw === 'string' && PLATFORM_SET.has(raw) ? (raw as TelemetryPlatform) : 'web';
}

const STATIC_ROUTES = new Set([
  '/journal',
  '/calendar',
  '/timeline',
  '/photos',
  '/map',
  '/links',
  '/files',
  '/archive',
  '/trash',
  '/history',
  '/tags',
  '/vaults',
  '/folders',
  '/search',
  '/settings',
  '/feedback',
  '/admin',
  '/oauth/authorize',
  '/pair',
  '/today',
  '/upcoming',
  '/capture',
]);

const SETTINGS_GROUPS = new Set(['account', 'features', 'notifications', 'appearance', 'writing', 'stickers', 'privacy', 'data', 'delete']);

/** Maps a pathname to a fixed parameterized route template so IDs, dates, and invite/share tokens never leak. */
export function normalizeTelemetryRoute(raw: unknown): string {
  if (typeof raw !== 'string') return '/other';
  const path = raw.split('?')[0].split('#')[0].replace(/\/+$/, '') || '/';
  if (path === '/') return '/journal';
  if (STATIC_ROUTES.has(path)) return path;
  if (path.startsWith('/settings/')) {
    const group = path.slice('/settings/'.length).split('/')[0];
    return SETTINGS_GROUPS.has(group) ? `/settings/${group}` : '/settings/:group';
  }
  if (path.startsWith('/journal/')) return '/journal/:id';
  if (path.startsWith('/vault/')) return '/vault/:id';
  // Collapse /vaults/hidden into /vaults so hidden-vault usage is never exposed to telemetry.
  if (path === '/vaults/new' || path === '/vaults/spaces') return path;
  if (path.startsWith('/vaults/')) return '/vaults';
  if (path.startsWith('/folders/')) return '/folders/:id';
  if (path.startsWith('/feedback/')) return '/feedback/:id';
  if (/^\/card\/[^/]+\/history$/.test(path)) return '/card/:id/history';
  if (path.startsWith('/card/')) return '/card/:id';
  if (path.startsWith('/day/')) return '/day/:date';
  if (path.startsWith('/s/')) return '/s/:token';
  if (path.startsWith('/call/')) return '/call/:token';
  if (path.startsWith('/join/')) return '/join/:token';
  if (path.startsWith('/join-folder/')) return '/join-folder/:token';
  if (path.startsWith('/public/calls/')) return '/public/calls/:token';
  if (path.startsWith('/public/calendar/')) return '/public/calendar/:token';
  if (path.startsWith('/public/')) return '/public/:token';
  if (path.startsWith('/invite-links/')) return '/invite-links/:token';
  if (path.startsWith('/folder-invites/')) return '/folder-invites/:token';
  return '/other';
}

const MAX_SCRUB_INPUT = 2048;
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const JWT_RE = /eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}(?:\.[A-Za-z0-9_-]*)?/g;
const LONG_TOKEN_RE = /[A-Za-z0-9+/=_-]{24,}/g;
const EMAIL_RE = /[A-Za-z0-9._%+-]+(?:@|%40)[A-Za-z0-9.-]+\.[A-Za-z]{2,}/gi;
const URL_RE = /(?:https?|wss?|file|notesapp(?:-dev)?):\/\/\S+/gi;
const AUTH_KV_RE = /\b(?:authorization|cookie|session|access_token|refresh_token|id_token|client_secret|code|state|token|pin|password|secret)\s*[:=]\s*[^\s&;,]+/gi;
const BEARER_RE = /\bBearer\s+\S+/gi;
const SENSITIVE_PATH_RE = /(\/(?:s|join|join-folder|call|invite-links|folder-invites|links|invites|shares|telegram\/links|public\/calls|public\/calendar|public)\/)[^/\s?#]+(?:\/[^/\s?#]+)?/gi;
const HOME_PATH_RE = /(\/(?:Users|home)\/)[^/\s]+/g;

/** Scrubs error class names strictly to safe identifier characters (no URLs, paths, emails, or tokens). */
export function scrubErrorName(raw: unknown, fallback = 'Error'): string {
  if (typeof raw !== 'string') return fallback;
  const first = raw.slice(0, 256).split(/\r?\n/)[0].trim();
  if (!first || EMAIL_RE.test(first) || URL_RE.test(first)) {
    EMAIL_RE.lastIndex = 0;
    URL_RE.lastIndex = 0;
    return fallback;
  }
  EMAIL_RE.lastIndex = 0;
  URL_RE.lastIndex = 0;
  const cleaned = first
    .replace(UUID_RE, '')
    .replace(JWT_RE, '')
    .replace(/[^A-Za-z0-9_.-]/g, '')
    .slice(0, 64);
  if (!cleaned || cleaned.length >= 24 && !/[A-Z]/.test(cleaned)) return fallback;
  return cleaned;
}

/** Scrubs quoted text, URLs, emails (literal & %40), auth/OAuth secrets, paths, UUIDs, and tokens from a client error message. */
export function scrubClientErrorMessage(raw: unknown): string {
  if (typeof raw !== 'string') return 'Unknown error';
  const QUOTE_SENTINEL = '\uE000';
  const cleaned = raw
    .slice(0, MAX_SCRUB_INPUT)
    .split(/\r?\n/)[0]
    .replace(/\bJSON input:.*$/i, 'JSON input: ...')
    .replace(/"[^"\n]*"/g, QUOTE_SENTINEL)
    .replace(/“[^”\n]*”/g, QUOTE_SENTINEL)
    .replace(/`[^`\n]*`/g, QUOTE_SENTINEL)
    .replace(/(?<![A-Za-z0-9])'[^'\n]*'(?![A-Za-z0-9])/g, QUOTE_SENTINEL)
    // Also scrub unclosed quotes truncated across a newline or buffer boundary without matching already-scrubbed quotes.
    .replace(/"[^"\n]*$/g, QUOTE_SENTINEL)
    .replace(/“[^”\n]*$/g, QUOTE_SENTINEL)
    .replace(/`[^`\n]*$/g, QUOTE_SENTINEL)
    .replace(/(?:^|(?<=[\s=:(,]))'[^'\n]*$/g, QUOTE_SENTINEL)
    .replaceAll(QUOTE_SENTINEL, '"..."')
    .replace(BEARER_RE, 'Bearer :token')
    .replace(AUTH_KV_RE, ':secret')
    .replace(URL_RE, 'https://...')
    .replace(HOME_PATH_RE, '$1:user')
    .replace(SENSITIVE_PATH_RE, '$1:token')
    .replace(/#\S+/g, '#...')
    .replace(/\?\S+/g, '?...')
    .replace(EMAIL_RE, '...@...')
    .replace(UUID_RE, ':id')
    .replace(JWT_RE, ':token')
    .replace(LONG_TOKEN_RE, ':token')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[^\x20-\x7E]/g, '')
    .trim()
    .slice(0, 120);
  return cleaned || 'Unknown error';
}
