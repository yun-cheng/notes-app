import { useSyncExternalStore } from 'react';
import {
  normalizeTelemetryRoute,
  scrubClientErrorMessage,
  type ProductEventName,
  type TelemetryPlatform,
} from '../domain/telemetry';
import { fetchConfig, sendTelemetryError, sendTelemetryEvents } from '../sync/http';
import type { ConfigResponse } from '../sync/protocol';
import { APP_VERSION } from '../ui/reportDetails';
import { plainError } from './trail';

/**
 * Privacy-first client product analytics & crash reporting.
 *
 * - Sends only allowlisted event names, parameterized route templates, and scrubbed error metadata.
 * - Works out of the box via first-party daily counters (`/api/telemetry/events` and `/api/telemetry/errors`).
 * - Optionally forwards explicit events to PostHog (cookieless, no autocapture/replay) and errors to Sentry
 *   (errors-only Envelope API, zero SDK bloat) when configured on the server via `POSTHOG_KEY` / `SENTRY_DSN`.
 * - Respects the user's on-device opt-out toggle in Settings -> Privacy and security.
 */

const PREF_KEY = 'notes:telemetry';
const FLUSH_INTERVAL_MS = 30_000;
const MAX_ERRORS_PER_MIN = 8;
const DEDUP_ERROR_MS = 60_000;

const prefListeners = new Set<() => void>();

export function isTelemetryEnabled(): boolean {
  try {
    return typeof localStorage === 'undefined' || localStorage.getItem(PREF_KEY) !== 'off';
  } catch {
    return true;
  }
}

export function setTelemetryEnabled(enabled: boolean): void {
  try {
    if (typeof localStorage !== 'undefined') {
      if (enabled) localStorage.removeItem(PREF_KEY);
      else localStorage.setItem(PREF_KEY, 'off');
    }
  } catch {
    // Storage disabled or full.
  }
  if (!enabled) pending.clear();
  prefListeners.forEach((l) => l());
}

export function useTelemetryEnabled(): boolean {
  return useSyncExternalStore(
    (l) => (prefListeners.add(l), () => void prefListeners.delete(l)),
    isTelemetryEnabled,
    () => true,
  );
}

export function detectWebPlatform(): TelemetryPlatform {
  try {
    if (typeof window !== 'undefined' && window.matchMedia?.('(display-mode: standalone)').matches) return 'pwa';
  } catch {
    // Ignore media query failures.
  }
  return 'web';
}

interface ExternalConfig {
  posthogKey?: string;
  posthogHost: string;
  sentry?: { endpoint: string; key: string };
}

let external: ExternalConfig = { posthogHost: 'https://us.i.posthog.com' };
let sessionDistinctId: string | null = null;

function ephemeralId(): string {
  if (!sessionDistinctId) {
    sessionDistinctId = typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : `anon-${Math.random().toString(36).slice(2)}`;
  }
  return sessionDistinctId;
}

/** Parses a public Sentry DSN (`https://<key>@<host>/<projectId>`) into its Envelope ingest endpoint. */
export function parseSentryDsn(dsn: string | undefined): { endpoint: string; key: string } | null {
  if (!dsn) return null;
  try {
    const u = new URL(dsn.trim());
    if (u.protocol !== 'https:' || !u.username) return null;
    const projectId = u.pathname.replace(/^\/+/, '').split('/')[0];
    if (!projectId || !/^\d+$/.test(projectId)) return null;
    return { endpoint: `${u.origin}/api/${projectId}/envelope/`, key: u.username };
  } catch {
    return null;
  }
}

export function configureTelemetry(config: Pick<ConfigResponse, 'posthogKey' | 'posthogHost' | 'sentryDsn'>): void {
  const host = (config.posthogHost ?? 'https://us.i.posthog.com').trim().replace(/\/+$/, '');
  external = {
    posthogKey: config.posthogKey?.trim() || undefined,
    posthogHost: /^https:\/\//i.test(host) ? host : 'https://us.i.posthog.com',
    sentry: parseSentryDsn(config.sentryDsn) ?? undefined,
  };
}

const pending = new Map<string, { event: ProductEventName; route?: string; count: number }>();
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let started = false;

function scheduleFlush(): void {
  if (flushTimer || typeof window === 'undefined') return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    void flushTelemetry();
  }, FLUSH_INTERVAL_MS);
}

/** Records one allowlisted anonymous product event (batched for first-party rollups + optional cookieless PostHog). */
export function trackEvent(event: ProductEventName, pathname?: string): void {
  if (!isTelemetryEnabled()) return;
  const route = event === 'page_viewed' ? normalizeTelemetryRoute(pathname ?? (typeof location !== 'undefined' ? location.pathname : '/')) : undefined;
  const key = `${event}\0${route ?? ''}`;
  const cur = pending.get(key);
  if (cur) cur.count = Math.min(50, cur.count + 1);
  else pending.set(key, { event, ...(route ? { route } : {}), count: 1 });
  if (pending.size >= 15) void flushTelemetry();
  else scheduleFlush();
}

/** Flushes queued product events to first-party `/api/telemetry/events` and optional PostHog `/capture/`. */
export async function flushTelemetry(): Promise<void> {
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  if (!pending.size || !isTelemetryEnabled()) {
    pending.clear();
    return;
  }
  const batch = [...pending.values()];
  pending.clear();
  const platform = detectWebPlatform();

  const tasks: Promise<unknown>[] = [sendTelemetryEvents({ platform, events: batch })];

  if (external.posthogKey && typeof fetch === 'function') {
    const distinctId = ephemeralId();
    const nowIso = new Date().toISOString();
    const phBatch = batch.map((item) => ({
      event: item.event,
      properties: {
        distinct_id: distinctId,
        $process_person_profile: false,
        platform,
        app_version: APP_VERSION,
        ...(item.route ? { route: item.route } : {}),
        ...(item.count > 1 ? { count: item.count } : {}),
      },
      timestamp: nowIso,
    }));
    tasks.push(
      fetch(`${external.posthogHost}/batch/`, {
        method: 'POST',
        keepalive: true,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ api_key: external.posthogKey, batch: phBatch }),
      }).catch(() => undefined),
    );
  }

  await Promise.all(tasks);
}

const recentErrors = new Map<string, number>();
const errorWindow: number[] = [];

/** Reports a scrubbed frontend crash or uncaught exception to `/api/telemetry/errors` and optional Sentry Envelope API. */
export function reportClientError(error: unknown, pathname?: string): void {
  if (!isTelemetryEnabled()) return;
  const rawName = error instanceof Error && error.name ? error.name : 'Error';
  const rawMsg = error instanceof Error ? error.message : typeof error === 'string' ? error : 'Unknown error';
  if (/ResizeObserver loop/.test(rawMsg)) return;

  const now = Date.now();
  while (errorWindow.length && now - errorWindow[0] > 60_000) errorWindow.shift();
  if (errorWindow.length >= MAX_ERRORS_PER_MIN) return;

  const route = normalizeTelemetryRoute(pathname ?? (typeof location !== 'undefined' ? location.pathname : '/'));
  const errorName = rawName.replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 64) || 'Error';
  const message = scrubClientErrorMessage(rawMsg);
  const key = `${route}\0${errorName}\0${message}`;
  const prev = recentErrors.get(key);
  if (prev && now - prev < DEDUP_ERROR_MS) return;
  recentErrors.set(key, now);
  errorWindow.push(now);

  const platform = detectWebPlatform();
  void sendTelemetryError({ platform, appVersion: APP_VERSION, route, errorName, message });

  if (external.sentry && typeof fetch === 'function') {
    const eventId = (typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : ephemeralId()).replace(/-/g, '').slice(0, 32);
    const scrubbedStack = plainError(error);
    const envelopeHeader = JSON.stringify({
      event_id: eventId,
      sent_at: new Date(now).toISOString(),
      dsn: `${new URL(external.sentry.endpoint).origin.replace('://', `://${external.sentry.key}@`)}/${new URL(external.sentry.endpoint).pathname.split('/')[2]}`,
    });
    const itemHeader = JSON.stringify({ type: 'event' });
    const payload = JSON.stringify({
      event_id: eventId,
      timestamp: Math.floor(now / 1000),
      level: 'error',
      platform: 'javascript',
      release: APP_VERSION,
      tags: { app_platform: platform, route },
      exception: { values: [{ type: errorName, value: message }] },
      extra: { scrubbed_stack: scrubbedStack.slice(0, 1200) },
    });
    void fetch(`${external.sentry.endpoint}?sentry_key=${encodeURIComponent(external.sentry.key)}&sentry_version=7`, {
      method: 'POST',
      keepalive: true,
      headers: { 'content-type': 'application/x-sentry-envelope' },
      body: `${envelopeHeader}\n${itemHeader}\n${payload}\n`,
    }).catch(() => undefined);
  }
}

/** Starts global crash listeners, pagehide flush, and loads optional PostHog/Sentry config from `/api/config`. */
export function startClientTelemetry(): void {
  if (started || typeof window === 'undefined') return;
  started = true;

  void fetchConfig()
    .then((cfg) => configureTelemetry(cfg))
    .catch(() => undefined);

  window.addEventListener('error', (e) => {
    reportClientError(e.error ?? e.message);
  });
  window.addEventListener('unhandledrejection', (e) => {
    reportClientError(e.reason);
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') void flushTelemetry();
  });
  window.addEventListener('pagehide', () => {
    void flushTelemetry();
  });
}

/** Test-only helper to reset internal deduplication & queue state between unit tests. */
export function _resetTelemetryForTest(): void {
  pending.clear();
  recentErrors.clear();
  errorWindow.length = 0;
  external = { posthogHost: 'https://us.i.posthog.com' };
  sessionDistinctId = null;
  if (flushTimer) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
}
