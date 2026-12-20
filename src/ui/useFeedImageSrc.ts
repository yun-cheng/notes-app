import { useCallback, useEffect, useState } from 'react';
import { SyncAuthExpired, SyncOffline } from '../sync/engine';
import { fetchWebPicture } from '../sync/http';
import { useViewOnly } from './viewOnly';

/**
 * Resolves external feed image URLs cleanly on HTTPS pages, including legacy `http://` image links
 * commonly pasted in Taiwan PTT / Dcard posts:
 * - `https://` URLs load directly with zero overhead.
 * - `http://` URLs first try an `https://` upgrade (zero mixed-content warnings and zero server load
 *   for HTTPS-capable hosts), and if that fails, fall back automatically to the authenticated SSRF-safe
 *   `POST /api/fetch-image` proxy with a bounded LRU in-memory object-URL cache so full-screen PhotoViewer
 *   reuses the already-fetched image immediately.
 */

const MAX_PROXY_CACHE = 60;
const MAX_FAILED_CACHE = 200;

const proxyCache = new Map<string, string>();
const inflightProxy = new Map<string, Promise<string>>();
const failedProxy = new Set<string>();

function touchProxyCache(url: string, blobUrl: string) {
  if (proxyCache.has(url)) proxyCache.delete(url);
  proxyCache.set(url, blobUrl);
  while (proxyCache.size > MAX_PROXY_CACHE) {
    const oldest = proxyCache.entries().next().value as [string, string] | undefined;
    if (!oldest) break;
    proxyCache.delete(oldest[0]);
    try {
      URL.revokeObjectURL(oldest[1]);
    } catch {
      // Ignore revoke errors in non-DOM test environments.
    }
  }
}

function readProxyCache(url: string): string | undefined {
  const hit = proxyCache.get(url);
  if (!hit) return undefined;
  // Refresh LRU recency so actively viewed images aren't evicted before lazy decode.
  proxyCache.delete(url);
  proxyCache.set(url, hit);
  return hit;
}

function markProxyFailed(url: string) {
  if (failedProxy.size >= MAX_FAILED_CACHE) {
    const first = failedProxy.values().next().value as string | undefined;
    if (first !== undefined) failedProxy.delete(first);
  }
  failedProxy.add(url);
}

function loadProxiedHttpImage(httpUrl: string): Promise<string> {
  const cached = readProxyCache(httpUrl);
  if (cached) return Promise.resolve(cached);
  const existing = inflightProxy.get(httpUrl);
  if (existing) return existing;
  const req = fetchWebPicture(httpUrl)
    .then((blob) => {
      const objectUrl = URL.createObjectURL(blob);
      touchProxyCache(httpUrl, objectUrl);
      return objectUrl;
    })
    .catch((err) => {
      // Never poison the session cache on transient offline or auth-refresh errors.
      if (!(err instanceof SyncOffline) && !(err instanceof SyncAuthExpired)) {
        markProxyFailed(httpUrl);
      }
      throw err;
    })
    .finally(() => {
      inflightProxy.delete(httpUrl);
    });
  inflightProxy.set(httpUrl, req);
  return req;
}

/** Returns the initial `<img src>` to try for an external feed URL (preferring cached proxy blob or HTTPS upgrade for `http://`). */
export function initialFeedImageSrc(rawUrl: string | undefined): string | undefined {
  if (!rawUrl) return undefined;
  const cached = readProxyCache(rawUrl);
  if (cached) return cached;
  if (/^http:\/\//i.test(rawUrl)) {
    return rawUrl.replace(/^http:\/\//i, 'https://');
  }
  return rawUrl;
}

interface FeedImgState {
  forUrl: string | undefined;
  src: string | undefined;
  triedProxy: boolean;
  retriedEvicted: boolean;
  broken: boolean;
}

function initStateFor(rawUrl: string | undefined): FeedImgState {
  const isHttp = !!rawUrl && /^http:\/\//i.test(rawUrl);
  // Always check `proxyCache` regardless of scheme so Referer-protected `https://` short-media images
  // reuse their cached proxy blob immediately across Hide/Show toggles and inside PhotoViewer.
  const cached = rawUrl ? readProxyCache(rawUrl) : undefined;
  return {
    forUrl: rawUrl,
    src: cached ?? (isHttp && rawUrl ? rawUrl.replace(/^http:\/\//i, 'https://') : rawUrl),
    triedProxy: !!cached,
    retriedEvicted: false,
    broken: false,
  };
}

export function useFeedImageSrc(
  rawUrl: string | undefined,
  opts: { proxyOnError?: boolean } = {},
): {
  displaySrc: string | undefined;
  broken: boolean;
  onError: () => void;
} {
  const viewOnly = useViewOnly();
  const isHttp = !!rawUrl && /^http:\/\//i.test(rawUrl);
  const proxyAllowed = isHttp || Boolean(opts.proxyOnError && rawUrl && /^https:\/\//i.test(rawUrl));

  const [state, setState] = useState<FeedImgState>(() => initStateFor(rawUrl));

  const current = state.forUrl === rawUrl ? state : initStateFor(rawUrl);

  useEffect(() => {
    // Only reset when `rawUrl` actually changed so passive effects never clobber an early `onError` (incl. StrictMode).
    setState((prev) => (prev.forUrl === rawUrl ? prev : initStateFor(rawUrl)));
  }, [rawUrl]);

  const onError = useCallback(() => {
    if (!rawUrl) return;
    const evictedBlob = Boolean(current.src?.startsWith('blob:') && !proxyCache.has(rawUrl));
    const canTryProxy =
      proxyAllowed &&
      !viewOnly &&
      !failedProxy.has(rawUrl) &&
      (!current.triedProxy || (evictedBlob && !current.retriedEvicted));

    if (canTryProxy) {
      const isEvictionRetry = current.triedProxy && evictedBlob;
      setState((prev) => {
        const base = prev.forUrl === rawUrl ? prev : initStateFor(rawUrl);
        return { ...base, triedProxy: true, retriedEvicted: base.retriedEvicted || isEvictionRetry };
      });
      void loadProxiedHttpImage(rawUrl)
        .then((blobUrl) => {
          setState((prev) =>
            prev.forUrl === rawUrl ? { ...prev, src: blobUrl, triedProxy: true, broken: false } : prev,
          );
        })
        .catch(() => {
          setState((prev) =>
            prev.forUrl === rawUrl ? { ...prev, triedProxy: true, broken: true } : prev,
          );
        });
      return;
    }

    setState((prev) => {
      const base = prev.forUrl === rawUrl ? prev : initStateFor(rawUrl);
      return { ...base, triedProxy: true, broken: true };
    });
  }, [rawUrl, proxyAllowed, viewOnly, current.src, current.triedProxy, current.retriedEvicted]);

  return {
    displaySrc: current.src,
    broken: current.broken,
    onError,
  };
}
