import { useCallback, useEffect, useState } from 'react';
import { dcardMegapxFallbackUrls, normalizeDcardMegapxImageUrl } from '../domain/feedDisplay';
import { vaultAllowsCloudTranslate } from '../domain/privacyTiers';
import type { Vault } from '../domain/types';
import { SyncAuthExpired, SyncOffline } from '../sync/engine';
import { fetchWebPicture } from '../sync/http';
import { useViewOnly } from './viewOnly';

/**
 * Fail-closed gate for server-side `/api/fetch-image` proxying: never leak image URLs from
 * encrypted, PIN-locked, hidden, withheld, `members_need_pin`, or Cloud-AI-disabled spaces.
 */
export function canProxyFeedImageForVault(
  vault: Vault | null | undefined,
  isKeyringEncrypted = false,
): boolean {
  if (!vault || isKeyringEncrypted) return false;
  if (vault.encryption || vault.lock === 'pin' || vault.pin || vault.hidden || vault.members_need_pin || vault.withheld) {
    return false;
  }
  return vaultAllowsCloudTranslate(vault);
}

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

const PRIVATE_V4 = [
  /^0\./,
  /^10\./,
  /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./,
  /^127\./,
  /^169\.254\./,
  /^172\.(1[6-9]|2\d|3[01])\./,
  /^192\.0\.0\./,
  /^192\.0\.2\./,
  /^192\.88\.99\./,
  /^192\.168\./,
  /^198\.1[89]\./,
  /^198\.51\.100\./,
  /^203\.0\.113\./,
  /^22[4-9]\./,
  /^2[3-5]\d\./,
];

/** Defense-in-depth check ensuring direct `<img>` tags only load public `http:`/`https:` hosts (never private/LAN/non-HTTP URLs). */
export function isPublicFeedImageUrl(raw: string | undefined): raw is string {
  if (!raw) return false;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  if (url.username || url.password) return false;
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!host || (!host.includes('.') && !host.includes(':'))) return false;
  if (
    host === 'localhost' ||
    host === 'metadata.goog' ||
    /\.(localhost|local|localdomain|internal|intranet|corp|lan|home|private|arpa)$/.test(host)
  ) {
    return false;
  }
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) return !PRIVATE_V4.some((r) => r.test(host));
  if (host.includes(':')) {
    if (host.includes('%')) return false;
    const first = host.split(':')[0];
    if (!first) return false;
    const h0 = parseInt(first, 16);
    if (!Number.isFinite(h0) || (h0 & 0xe000) !== 0x2000) return false;
    if (/^(2001:db8:|2001:0?0?0?0?:|2002:|3fff:0?)/i.test(host)) return false;
  }
  return true;
}

const proxyCache = new Map<string, string>();
const inflightProxy = new Map<string, Promise<string>>();
const failedProxy = new Set<string>();
let proxyEpoch = 0;

function revokeSafe(blobUrl: string) {
  try {
    URL.revokeObjectURL(blobUrl);
  } catch {
    // Ignore revoke errors in non-DOM test environments.
  }
}

/** Revokes all cached proxy blob URLs and clears failure/in-flight state on account switch or sign-out. */
export function clearFeedImageProxyCache(): void {
  proxyEpoch++;
  for (const blobUrl of proxyCache.values()) revokeSafe(blobUrl);
  proxyCache.clear();
  inflightProxy.clear();
  failedProxy.clear();
}

function touchProxyCache(url: string, blobUrl: string) {
  if (proxyCache.has(url)) proxyCache.delete(url);
  proxyCache.set(url, blobUrl);
  while (proxyCache.size > MAX_PROXY_CACHE) {
    const oldest = proxyCache.entries().next().value as [string, string] | undefined;
    if (!oldest) break;
    proxyCache.delete(oldest[0]);
    revokeSafe(oldest[1]);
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
  if (!isPublicFeedImageUrl(httpUrl)) return Promise.reject(new Error('Unsafe image URL'));
  const cached = readProxyCache(httpUrl);
  if (cached) return Promise.resolve(cached);
  const existing = inflightProxy.get(httpUrl);
  if (existing) return existing;
  const myEpoch = proxyEpoch;
  const req = fetchWebPicture(httpUrl)
    .then((blob) => {
      if (myEpoch !== proxyEpoch) throw new Error('Account switched');
      const objectUrl = URL.createObjectURL(blob);
      touchProxyCache(httpUrl, objectUrl);
      return objectUrl;
    })
    .catch((err) => {
      // Never poison the session cache on transient offline, auth-refresh, or account-switch errors.
      if (myEpoch === proxyEpoch && !(err instanceof SyncOffline) && !(err instanceof SyncAuthExpired)) {
        markProxyFailed(httpUrl);
      }
      throw err;
    })
    .finally(() => {
      if (inflightProxy.get(httpUrl) === req) inflightProxy.delete(httpUrl);
    });
  inflightProxy.set(httpUrl, req);
  return req;
}

/** Returns the initial `<img src>` to try for an external feed URL (preferring cached proxy blob, Dcard megapx variant normalization, or HTTPS upgrade for `http://`). */
export function initialFeedImageSrc(rawUrl: string | undefined): string | undefined {
  if (!isPublicFeedImageUrl(rawUrl)) return undefined;
  const normalized = normalizeDcardMegapxImageUrl(rawUrl) ?? rawUrl;
  const cached = readProxyCache(normalized) ?? readProxyCache(rawUrl);
  if (cached) return cached;
  if (/^http:\/\//i.test(normalized)) {
    return normalized.replace(/^http:\/\//i, 'https://');
  }
  return normalized;
}

interface FeedImgState {
  forUrl: string | undefined;
  src: string | undefined;
  fallbackQueue: string[];
  triedProxy: boolean;
  retriedEvicted: boolean;
  broken: boolean;
}

function initStateFor(rawUrl: string | undefined): FeedImgState {
  if (!rawUrl) {
    return { forUrl: rawUrl, src: undefined, fallbackQueue: [], triedProxy: false, retriedEvicted: false, broken: false };
  }
  if (!isPublicFeedImageUrl(rawUrl)) {
    return { forUrl: rawUrl, src: undefined, fallbackQueue: [], triedProxy: true, retriedEvicted: true, broken: true };
  }
  const normalized = normalizeDcardMegapxImageUrl(rawUrl) ?? rawUrl;
  const isHttp = /^http:\/\//i.test(normalized);
  // Always check `proxyCache` regardless of scheme so Referer-protected `https://` short-media images
  // reuse their cached proxy blob immediately across Hide/Show toggles and inside PhotoViewer.
  const cached = readProxyCache(normalized) ?? readProxyCache(rawUrl);
  return {
    forUrl: rawUrl,
    src: cached ?? (isHttp ? normalized.replace(/^http:\/\//i, 'https://') : normalized),
    fallbackQueue: cached ? [] : dcardMegapxFallbackUrls(normalized),
    triedProxy: !!cached,
    retriedEvicted: false,
    broken: false,
  };
}

export function useFeedImageSrc(
  rawUrl: string | undefined,
  opts: { proxyOnError?: boolean; allowHttpProxy?: boolean } = {},
): {
  displaySrc: string | undefined;
  broken: boolean;
  onError: () => void;
} {
  const viewOnly = useViewOnly();
  const safe = isPublicFeedImageUrl(rawUrl);
  const normalized = safe ? (normalizeDcardMegapxImageUrl(rawUrl) ?? rawUrl) : undefined;
  const isHttp = !!normalized && /^http:\/\//i.test(normalized);
  // Respect explicit `allowHttpProxy: false` OR `proxyOnError: false` so E2EE/PIN-locked/hidden/no-AI spaces never leak http:// URLs to `/api/fetch-image`.
  const allowHttpProxy = opts.allowHttpProxy ?? (opts.proxyOnError !== false);
  const proxyAllowed =
    !!normalized && ((isHttp && allowHttpProxy) || Boolean(opts.proxyOnError && /^https:\/\//i.test(normalized)));

  const [state, setState] = useState<FeedImgState>(() => initStateFor(rawUrl));

  const current = state.forUrl === rawUrl ? state : initStateFor(rawUrl);

  useEffect(() => {
    // Only reset when `rawUrl` actually changed so passive effects never clobber an early `onError` (incl. StrictMode).
    setState((prev) => (prev.forUrl === rawUrl ? prev : initStateFor(rawUrl)));
  }, [rawUrl]);

  const onError = useCallback(() => {
    if (!rawUrl || !normalized) return;
    if (current.fallbackQueue.length > 0) {
      const [nextSrc, ...rest] = current.fallbackQueue;
      setState((prev) => {
        const base = prev.forUrl === rawUrl ? prev : initStateFor(rawUrl);
        return { ...base, src: nextSrc, fallbackQueue: rest, broken: false };
      });
      return;
    }
    const evictedBlob = Boolean(current.src?.startsWith('blob:') && !proxyCache.has(normalized));
    const canTryProxy =
      proxyAllowed &&
      !viewOnly &&
      !failedProxy.has(normalized) &&
      (!current.triedProxy || (evictedBlob && !current.retriedEvicted));

    if (canTryProxy) {
      const isEvictionRetry = current.triedProxy && evictedBlob;
      setState((prev) => {
        const base = prev.forUrl === rawUrl ? prev : initStateFor(rawUrl);
        return { ...base, triedProxy: true, retriedEvicted: base.retriedEvicted || isEvictionRetry };
      });
      void loadProxiedHttpImage(normalized)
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
  }, [rawUrl, normalized, proxyAllowed, viewOnly, current.src, current.fallbackQueue, current.triedProxy, current.retriedEvicted]);

  return {
    displaySrc: current.src,
    broken: current.broken,
    onError,
  };
}
