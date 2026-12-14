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
  if (path === '/vaults/new' || path === '/vaults/hidden' || path === '/vaults/spaces') return path;
  if (path.startsWith('/vaults/')) return '/vaults';
  if (path.startsWith('/folders/')) return '/folders/:id';
  if (path.startsWith('/feedback/')) return '/feedback/:id';
  if (/^\/card\/[^/]+\/history$/.test(path)) return '/card/:id/history';
  if (path.startsWith('/card/')) return '/card/:id';
  if (path.startsWith('/day/')) return '/day/:date';
  if (path.startsWith('/s/')) return '/s/:token';
  if (path.startsWith('/call/')) return '/call/:token';
  if (path.startsWith('/join/')) return '/join/:token';
  return '/other';
}

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const LONG_TOKEN_RE = /[A-Za-z0-9_-]{24,}/g;

/** Scrubs quoted text, URLs, emails, UUIDs, and long tokens from a client error message so no private data leaks. */
export function scrubClientErrorMessage(raw: unknown): string {
  if (typeof raw !== 'string') return 'Unknown error';
  const cleaned = raw
    .split('\n')[0]
    .replace(/["'“”`][^\n]*?["'“”`]/g, '"…"')
    .replace(/https?:\/\/\S+/gi, 'https://…')
    .replace(/\?\S+/g, '?…')
    .replace(/[^\s@]+@[^\s@]+\.[^\s@]+/g, '…@…')
    .replace(UUID_RE, ':id')
    .replace(LONG_TOKEN_RE, ':token')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[^\x20-\x7E]/g, '')
    .trim()
    .slice(0, 120);
  return cleaned || 'Unknown error';
}
