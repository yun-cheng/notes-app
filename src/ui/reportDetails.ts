import { deviceName } from '../domain/device';
import type { ReportDetails } from '../domain/reports';
import { trail } from '../state/trail';
import { getDisplayPrefs } from './displayPrefs';

declare const __APP_VERSION__: string | undefined;
/** The commit this was built from, or "dev" on the dev server. */
export const APP_VERSION = typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : 'dev';
export const appPlatform = () => deviceName(navigator.userAgent, navigator.maxTouchPoints);

type Rows = Record<string, string | number | boolean>;

const yes = (query: string) => window.matchMedia(query).matches;
const DIAGNOSTICS_TIMEOUT_MS = 1_500;

/** Epoch ms of the latest account switch so prior-account trail entries never bleed into a new account's report. */
let accountSwitchAt = 0;
export function markReportAccountSwitch(at = Date.now()): void {
  accountSwitchAt = at;
}

const SENSITIVE_TRAIL_PATH_RE =
  /(\/(?:s|join|join-folder|call|invite-links|folder-invites|links|invites|shares|telegram\/links|public\/calls|public\/calendar|public)\/)[^/\s?#]+(?:\/[^/\s?#]+)?/gi;
const TRAIL_EMAIL_RE = /[A-Za-z0-9._%+-]+(?:@|%40)[A-Za-z0-9.-]+\.[A-Za-z]{2,}/gi;
const TRAIL_AUTH_KV_RE =
  /\b(?:authorization|cookie|session|access_token|refresh_token|id_token|client_secret|code|state|token|pin|password|secret)\s*[:=]\s*[^\s&;,]+/gi;
const TRAIL_BEARER_RE = /\bBearer\s+\S+/gi;
const TRAIL_JWT_RE = /eyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}(?:\.[A-Za-z0-9_-]*)?/g;
const TRAIL_LONG_TOKEN_RE = /[A-Za-z0-9+/=_-]{24,}/g;
const TRAIL_URL_RE = /(?:wss?|file|notesapp(?:-dev)?):\/\/\S+/gi;
const TRAIL_HOME_RE = /(\/(?:Users|home)\/)[^/\s]+/g;

/** Defense-in-depth sanitizer for trail steps: drops hidden-vault references and redacts tokens/emails/secrets. */
export function sanitizeTrailStep(what: string, hiddenVaultIds?: ReadonlySet<string>): string | null {
  if (/\/vaults\/hidden\b/i.test(what)) return null;
  if (hiddenVaultIds && hiddenVaultIds.size > 0) {
    for (const hid of hiddenVaultIds) {
      if (!hid) continue;
      if (what.includes(hid)) return null;
      if (hid.length > 12 && what.includes(`${hid.slice(0, 8)}…`)) return null;
    }
  }
  const QUOTE_SENTINEL = '\uE000';
  return what
    .slice(0, 1024)
    .replace(/"[^"\n]*"/g, QUOTE_SENTINEL)
    .replace(/“[^”\n]*”/g, QUOTE_SENTINEL)
    .replace(/`[^`\n]*`/g, QUOTE_SENTINEL)
    .replace(/(?<![A-Za-z0-9])'[^'\n]*'(?![A-Za-z0-9])/g, QUOTE_SENTINEL)
    .replace(/"[^"\n]*$/gm, QUOTE_SENTINEL)
    .replace(/“[^”\n]*$/gm, QUOTE_SENTINEL)
    .replace(/`[^`\n]*$/gm, QUOTE_SENTINEL)
    .replace(/(?:^|(?<=[\s=:(,]))'[^'\n]*$/gm, QUOTE_SENTINEL)
    .replaceAll(QUOTE_SENTINEL, '"…"')
    .replace(TRAIL_BEARER_RE, 'Bearer :token')
    .replace(TRAIL_AUTH_KV_RE, ':secret')
    .replace(TRAIL_URL_RE, 'url://…')
    .replace(TRAIL_HOME_RE, '$1:user')
    .replace(SENSITIVE_TRAIL_PATH_RE, '$1:token')
    .replace(/#\S+/g, '#…')
    .replace(TRAIL_EMAIL_RE, '…@…')
    .replace(TRAIL_JWT_RE, ':token')
    .replace(TRAIL_LONG_TOKEN_RE, ':token');
}

function withTimeout<T>(promise: Promise<T> | undefined, ms: number): Promise<T | undefined> {
  if (!promise) return Promise.resolve(undefined);
  return new Promise<T | undefined>((resolve) => {
    const timer = window.setTimeout(() => resolve(undefined), ms);
    promise.then(
      (v) => {
        window.clearTimeout(timer);
        resolve(v);
      },
      () => {
        window.clearTimeout(timer);
        resolve(undefined);
      },
    );
  });
}

/** About the app and device, with `more` from where it's asked; never what's in the notes. */
export async function reportDetails(
  more: Record<string, Rows> = {},
  opts?: { hiddenVaultIds?: ReadonlySet<string> },
): Promise<ReportDetails> {
  const maxAgeSec = accountSwitchAt > 0 ? Math.max(0, Math.floor((Date.now() - accountSwitchAt) / 1000)) : Number.POSITIVE_INFINITY;
  const before = trail()
    .filter((step) => step.ago <= maxAgeSec)
    .map((step) => {
      const clean = sanitizeTrailStep(step.what, opts?.hiddenVaultIds);
      return clean === null ? null : { ...step, what: clean };
    })
    .filter((step): step is NonNullable<typeof step> => step !== null);

  const [storage, worker] = await Promise.all([
    withTimeout(navigator.storage?.estimate?.(), DIAGNOSTICS_TIMEOUT_MS),
    withTimeout(navigator.serviceWorker?.getRegistration(), DIAGNOSTICS_TIMEOUT_MS),
  ]);
  return {
    facts: {
      App: { version: APP_VERSION, installed: yes('(display-mode: standalone)'), 'open for': `${Math.round(performance.now() / 60_000)} min`, 'newer version waiting': !!worker?.waiting },
      Device: {
        browser: navigator.userAgent,
        window: `${window.innerWidth} × ${window.innerHeight}`,
        screen: `${screen.width} × ${screen.height}, ${Math.round(devicePixelRatio * 100) / 100}x`,
        touch: yes('(pointer: coarse)'),
        dark: yes('(prefers-color-scheme: dark)'),
        'less motion': yes('(prefers-reduced-motion: reduce)'),
        language: navigator.language,
        'time zone': Intl.DateTimeFormat().resolvedOptions().timeZone,
        online: navigator.onLine,
        notifications: typeof Notification === 'undefined' ? 'not supported' : Notification.permission,
        ...(storage?.usage !== undefined && { 'storage used': `${Math.round(storage.usage / 1e6)} MB` }),
      },
      Settings: { ...getDisplayPrefs() },
      ...more,
    },
    trail: before,
  };
}
