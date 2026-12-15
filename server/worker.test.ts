import { describe, expect, it, vi } from 'vitest';
import type { AssetsBinding, Bindings, Database } from './db';
import { handleWorkerRequest, isStaticAssetPath } from './worker';

const fakeDb = {} as Database;

function makeEnv(assetsFetch?: AssetsBinding['fetch']): Bindings {
  return {
    DB: fakeDb,
    GOOGLE_CLIENT_ID: 'test-client',
    ...(assetsFetch ? { ASSETS: { fetch: assetsFetch } } : {}),
  };
}

describe('worker static asset 404 & SPA fallback routing', () => {
  it('identifies static asset paths accurately while leaving SPA routes untouched', () => {
    expect(isStaticAssetPath('/assets/index-Db7f_oZ5.js')).toBe(true);
    expect(isStaticAssetPath('/assets/index-BIdKsej7.css')).toBe(true);
    expect(isStaticAssetPath('/models/face/missing.bin')).toBe(true);
    expect(isStaticAssetPath('/places/cities.json')).toBe(true);
    expect(isStaticAssetPath('/workbox-2fbc6a65.js')).toBe(true);
    expect(isStaticAssetPath('/manifest.webmanifest')).toBe(true);
    expect(isStaticAssetPath('/sw.js')).toBe(true);

    expect(isStaticAssetPath('/')).toBe(false);
    expect(isStaticAssetPath('/journal')).toBe(false);
    expect(isStaticAssetPath('/journal/card-123')).toBe(false);
    expect(isStaticAssetPath('/settings/privacy')).toBe(false);
    expect(isStaticAssetPath('/s/public-token-123')).toBe(false);
    expect(isStaticAssetPath('/call/guest-token')).toBe(false);
    expect(isStaticAssetPath('/join/invite-token')).toBe(false);
    expect(isStaticAssetPath('/vaults/hidden')).toBe(false);
  });

  it('returns 404 (never 200 text/html) for missing static assets so Workbox precache cannot be poisoned', async () => {
    const assetsFetch = vi.fn(async () => new Response('<html></html>', { headers: { 'content-type': 'text/html' } }));
    const env = makeEnv(assetsFetch);

    for (const path of ['/assets/index-OLDHASH.js', '/assets/missing.css', '/workbox-old.js', '/favicon.ico', '/missing.html']) {
      const res = await handleWorkerRequest(new Request(`https://notes.test${path}`), env);
      expect(res.status).toBe(404);
      expect(res.headers.get('content-type')).toContain('text/plain');
      expect(res.headers.get('cache-control')).toBe('no-store');
    }
    expect(assetsFetch).not.toHaveBeenCalled();
  });

  it('serves / via ASSETS for client-side SPA routes', async () => {
    const assetsFetch = vi.fn(async (input: RequestInfo | URL) => {
      const req = input instanceof Request ? input : new Request(input);
      return new Response(`SPA:${new URL(req.url).pathname}`, {
        status: 200,
        headers: { 'content-type': 'text/html' },
      });
    });
    const env = makeEnv(assetsFetch);

    const res = await handleWorkerRequest(new Request('https://notes.test/journal?vault=v1'), env);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('SPA:/');
    expect(assetsFetch).toHaveBeenCalledTimes(1);
  });

  it('returns 404 for non-GET/HEAD requests outside /api and /.well-known', async () => {
    const assetsFetch = vi.fn(async () => new Response('ok'));
    const res = await handleWorkerRequest(new Request('https://notes.test/journal', { method: 'POST' }), makeEnv(assetsFetch));
    expect(res.status).toBe(404);
    expect(assetsFetch).not.toHaveBeenCalled();
  });

  it('delegates /api/* requests to the Hono app', async () => {
    const res = await handleWorkerRequest(new Request('https://notes.test/api/config'), makeEnv());
    expect(res.status).toBe(200);
    const body = (await res.json()) as { googleClientId?: string };
    expect(body.googleClientId).toBe('test-client');
  });
});
