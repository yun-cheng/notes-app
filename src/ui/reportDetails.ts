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

/** About the app and device, with `more` from where it's asked; never what's in the notes. */
export async function reportDetails(more: Record<string, Rows> = {}): Promise<ReportDetails> {
  const before = trail();
  const [storage, worker] = await Promise.all([
    navigator.storage?.estimate?.().catch(() => undefined),
    navigator.serviceWorker?.getRegistration().catch(() => undefined),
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
