import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { normalizeTelemetryRoute, scrubClientErrorMessage } from '../domain/telemetry';
import { setRequestAccount } from '../sync/http';
import {
  _resetTelemetryForTest,
  configureTelemetry,
  flushTelemetry,
  parseSentryDsn,
  reportClientError,
  setTelemetryEnabled,
  trackEvent,
} from './telemetry';

describe('client telemetry (first-party + optional PostHog/Sentry)', () => {
  const storage = new Map<string, string>();
  const mockLocalStorage = {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => void storage.set(k, v),
    removeItem: (k: string) => void storage.delete(k),
  };

  beforeEach(() => {
    storage.clear();
    vi.stubGlobal('localStorage', mockLocalStorage);
    _resetTelemetryForTest();
    setTelemetryEnabled(true);
    setRequestAccount('acc-1');
  });

  afterEach(() => {
    setRequestAccount(null);
    _resetTelemetryForTest();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('normalizes routes, scrubs sensitive error messages, and parses Sentry DSNs safely', () => {
    expect(normalizeTelemetryRoute('/vault/abc-123-def?search=secret')).toBe('/vault/:id');
    expect(normalizeTelemetryRoute('/s/secret-share-token')).toBe('/s/:token');
    expect(normalizeTelemetryRoute('/settings/privacy')).toBe('/settings/privacy');
    expect(normalizeTelemetryRoute('/day/2026-12-13')).toBe('/day/:date');

    const scrubbed = scrubClientErrorMessage('Failed parsing "Secret Note" for bob@example.com at https://app.test/x?k=1');
    expect(scrubbed).not.toContain('Secret Note');
    expect(scrubbed).not.toContain('bob@example.com');
    expect(scrubbed).not.toContain('k=1');

    expect(parseSentryDsn('https://pub123@o456.ingest.us.sentry.io/789')).toEqual({
      endpoint: 'https://o456.ingest.us.sentry.io/api/789/envelope/',
      key: 'pub123',
    });
    expect(parseSentryDsn('http://insecure@example.com/123')).toBeNull();
    expect(parseSentryDsn('not-a-url')).toBeNull();
  });

  it('batches product events and forwards to first-party + PostHog, and respects opt-out toggle', async () => {
    const calls: { url: string; body: string }[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push({ url, body: String(init?.body ?? '') });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }),
    );

    configureTelemetry({ posthogKey: 'phc_test_key', posthogHost: 'https://eu.i.posthog.com' });
    trackEvent('page_viewed', '/vault/secret-vault-id');
    trackEvent('page_viewed', '/vault/another-vault-id');
    trackEvent('entry_created');
    await flushTelemetry();

    expect(calls).toHaveLength(2);
    const firstParty = calls.find((c) => c.url === '/api/telemetry/events');
    const posthog = calls.find((c) => c.url === 'https://eu.i.posthog.com/batch/');
    expect(firstParty).toBeDefined();
    expect(posthog).toBeDefined();
    expect(JSON.parse(firstParty!.body).events).toEqual([
      { event: 'page_viewed', route: '/vault/:id', count: 2 },
      { event: 'entry_created', count: 1 },
    ]);
    expect(posthog!.body).toContain('"$process_person_profile":false');
    expect(posthog!.body).not.toContain('secret-vault-id');

    // Turning off telemetry suppresses all outgoing analytics & crash traffic.
    calls.length = 0;
    setTelemetryEnabled(false);
    trackEvent('entry_created');
    reportClientError(new TypeError('boom'), '/journal');
    await flushTelemetry();
    expect(calls).toHaveLength(0);
  });

  it('deduplicates repeated client errors and forwards scrubbed envelopes to Sentry when configured', async () => {
    const calls: { url: string; body: string }[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push({ url, body: String(init?.body ?? '') });
        return new Response('', { status: 200 });
      }),
    );

    configureTelemetry({ sentryDsn: 'https://key123@o1.ingest.sentry.io/42' });
    reportClientError(new TypeError('Bad "Private Title" for me@test.com'), '/card/12345');
    // Identical error within 60s should be deduplicated.
    reportClientError(new TypeError('Bad "Private Title" for me@test.com'), '/card/67890');
    await new Promise((r) => setTimeout(r, 10));

    expect(calls).toHaveLength(2);
    expect(calls[0].url).toBe('/api/telemetry/errors');
    expect(calls[1].url).toContain('https://o1.ingest.sentry.io/api/42/envelope/');
    const combined = calls.map((c) => c.body).join('\n');
    expect(combined).toContain('/card/:id');
    expect(combined).not.toContain('Private Title');
    expect(combined).not.toContain('me@test.com');
  });
});
