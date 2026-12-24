import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { safeHttpHref } from '../domain/feedParser';
import { buildDatePasswordCandidates, type ParsedShortMediaLink } from '../domain/shortMediaLink';
import type { ShortMediaResolveResponse } from '../sync/protocol';
import { FeedPhotoLightbox } from './FeedPhotoLightbox';
import { Icon } from './Icon';
import {
  isNotesExtensionKnownInstalled,
  openShortMediaWithDateViaExtension,
  pingDcardExtension,
} from './dcardExtensionBridge';
import {
  getCachedShortMedia,
  resolveShortMediaWithCache,
  useCachedShortMedia,
  useShortMediaGroup,
  type ShortMediaMemberStatus,
} from './shortMediaStore';
import { useToast } from './Toast';
import { isPublicFeedImageUrl, useFeedImageSrc } from './useFeedImageSrc';
import { useViewOnly } from './viewOnly';

function ResolvedShortImage({
  src,
  alt,
  fallbackUrl,
  onOpen,
  onBroken,
}: {
  src: string;
  alt: string;
  fallbackUrl: string;
  onOpen: (src: string) => void;
  onBroken: (src: string) => void;
}) {
  const { displaySrc, broken, onError } = useFeedImageSrc(src, { proxyOnError: true });
  useEffect(() => {
    if (broken) onBroken(src);
  }, [broken, src, onBroken]);

  if (broken || !displaySrc) {
    return (
      <p className="short-media-card__img-fallback">
        <span>Preview image could not be displayed.</span>{' '}
        <a href={fallbackUrl} target="_blank" rel="noopener noreferrer" onClick={(e) => e.stopPropagation()}>
          Open link ↗
        </a>
      </p>
    );
  }
  return (
    <button
      type="button"
      className="short-media-card__img-btn"
      aria-label={`View ${alt}`}
      onClick={(e) => {
        e.stopPropagation();
        onOpen(src);
      }}
    >
      <img
        src={displaySrc}
        alt={alt}
        loading="lazy"
        referrerPolicy="no-referrer"
        className="short-media-card__img"
        onError={onError}
      />
    </button>
  );
}

function ResolvedShortVideo({
  src,
  poster,
  fallbackUrl,
  label,
  preferNewTab = false,
  hideDirectLink = false,
  dateHint,
  onOpenWithDate,
}: {
  src: string;
  poster?: string;
  fallbackUrl: string;
  label: string;
  preferNewTab?: boolean;
  hideDirectLink?: boolean;
  dateHint?: string;
  onOpenWithDate?: () => void;
}) {
  const [failed, setFailed] = useState(preferNewTab);
  useEffect(() => {
    setFailed(preferNewTab);
  }, [src, preferNewTab]);

  if (failed) {
    return (
      <div className="short-media-card__img-fallback short-media-card__video-fallback">
        <span>
          {label} videos can’t be embedded directly — open in a new tab{dateHint ? ` with date (${dateHint})` : ''}.
        </span>
        <div className="short-media-card__video-fallback-actions">
          {onOpenWithDate ? (
            <button
              type="button"
              className="btn btn--quiet short-media-card__load"
              onClick={(e) => {
                e.stopPropagation();
                onOpenWithDate();
              }}
            >
              <span>{dateHint ? `Open & unlock (${dateHint}) ↗` : `Open & unlock on ${label} ↗`}</span>
            </button>
          ) : (
            <a href={fallbackUrl} target="_blank" rel="noopener noreferrer" onClick={(e) => e.stopPropagation()}>
              Open {label} ↗
            </a>
          )}
          {!hideDirectLink && (
            <a href={src} target="_blank" rel="noopener noreferrer" onClick={(e) => e.stopPropagation()}>
              Direct video ↗
            </a>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="short-media-card__video-wrap" onClick={(e) => e.stopPropagation()}>
      <video
        className="short-media-card__video"
        src={src}
        poster={poster}
        controls
        playsInline
        preload="metadata"
        onError={() => setFailed(true)}
      />
      {(onOpenWithDate || !hideDirectLink) && (
        <div className="short-media-card__video-bar">
          {onOpenWithDate && (
            <button
              type="button"
              className="btn btn--quiet short-media-card__load"
              onClick={(e) => {
                e.stopPropagation();
                onOpenWithDate();
              }}
            >
              {dateHint ? `Open & unlock (${dateHint}) ↗` : `Open on ${label} ↗`}
            </button>
          )}
          {!hideDirectLink && (
            <a href={src} target="_blank" rel="noopener noreferrer">
              Direct video link ↗
            </a>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * Global preview card for Taiwan `lurl.cc` and `myppt.cc` links across personal notes, todos, chat entries,
 * feed posts, and comments:
 * - Fails closed when `allowServerPreview` is false (e.g. E2E-encrypted spaces or missing vaults): never reads
 *   the cross-space cache, never sends URLs to the server, and renders only a local external link.
 * - Auto-loads and tries Taiwan `MMDD` date passwords immediately when `autoLoad` & `allowServerPreview` are true,
 *   showing rich page info (title, upload date, file size, media counts) and unlocked images/videos inline.
 * - Coordinates with `ShortMediaGroupProvider` so entering or discovering a password on one link unlocks all
 *   sibling locked links in the same entry.
 * - Clearly marks expired links as "Expired" without showing broken buttons.
 */
export function ShortMediaLinkCard({
  link,
  postCreatedAt,
  compact = false,
  autoLoad = false,
  allowServerPreview = false,
}: {
  link: ParsedShortMediaLink;
  postCreatedAt?: number;
  compact?: boolean;
  /** Automatically resolve and try date passwords on mount (enabled inside opened non-encrypted entries). */
  autoLoad?: boolean;
  /** Must be explicitly true (non-encrypted visible space) before reading cache or calling `/api/feeds/resolve-short-media`. */
  allowServerPreview?: boolean;
}) {
  const memberId = useId();
  const viewOnly = useViewOnly();
  const toast = useToast();
  const canFetch = allowServerPreview && !viewOnly;
  const group = useShortMediaGroup();
  const cached = useCachedShortMedia(allowServerPreview ? link.canonicalUrl : null);

  const [loading, setLoading] = useState(false);
  const [localResult, setLocalResult] = useState<ShortMediaResolveResponse | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [hidden, setHidden] = useState(false);
  const [passwordInput, setPasswordInput] = useState('');
  const [brokenImages, setBrokenImages] = useState<Set<string>>(() => new Set());
  const [viewingUrl, setViewingUrl] = useState<string | null>(null);

  // Shared cache takes precedence over transient local results so unlocking in one view updates all cards for this URL.
  const result = allowServerPreview ? (cached ?? localResult) : null;

  const mountedRef = useRef(true);
  const seqRef = useRef(0);
  const abortControllerRef = useRef<AbortController | null>(null);
  const autoAttemptedForRef = useRef<string | null>(null);
  const unreachableRetriedRef = useRef(false);
  const retryTimerRef = useRef<number | null>(null);
  const triedSharedPwdsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortControllerRef.current?.abort();
      abortControllerRef.current = null;
      if (retryTimerRef.current !== null) {
        window.clearTimeout(retryTimerRef.current);
        retryTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    seqRef.current++;
    abortControllerRef.current?.abort();
    abortControllerRef.current = null;
    if (retryTimerRef.current !== null) {
      window.clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
    setLoading(false);
    setLocalResult(null);
    setErrorMsg(null);
    setHidden(false);
    setPasswordInput('');
    setBrokenImages(new Set());
    setViewingUrl(null);
    triedSharedPwdsRef.current = new Set();
    autoAttemptedForRef.current = null;
    unreachableRetriedRef.current = false;
  }, [link.canonicalUrl]);

  // Clear transient uncached localResult once a canonical cached result arrives.
  useEffect(() => {
    if (cached) {
      setLocalResult(null);
      if (Array.isArray(cached.triedPasswords)) {
        for (const p of cached.triedPasswords) triedSharedPwdsRef.current.add(p);
      }
      if (cached.unlockedWith) triedSharedPwdsRef.current.add(cached.unlockedWith);
    }
  }, [cached]);

  const runResolve = useCallback(
    async (opts: { explicitPassword?: string; fromGroupBroadcast?: boolean; force?: boolean } = {}) => {
      if (!canFetch) return;
      const trimmedPwd = opts.explicitPassword !== undefined ? opts.explicitPassword.trim() : undefined;
      if (opts.explicitPassword !== undefined && !trimmedPwd) return;
      if (trimmedPwd) triedSharedPwdsRef.current.add(trimmedPwd);

      const seq = ++seqRef.current;
      abortControllerRef.current?.abort();
      const ac = new AbortController();
      abortControllerRef.current = ac;
      setLoading(true);
      setErrorMsg(null);
      setHidden(false);
      try {
        const res = await resolveShortMediaWithCache({
          url: link.canonicalUrl,
          signal: ac.signal,
          ...(trimmedPwd
            ? { password: trimmedPwd, queued: Boolean(opts.fromGroupBroadcast) }
            : {
                getCandidatePasswords: () => {
                  const out: string[] = [];
                  for (const p of group?.getSharedPasswords() ?? []) {
                    if (p && !out.includes(p) && out.length < 4) out.push(p);
                  }
                  for (const p of buildDatePasswordCandidates({ postCreatedAt })) {
                    if (p && !out.includes(p) && out.length < 4) out.push(p);
                  }
                  return out;
                },
              }),
          force: opts.force,
        });
        if (!mountedRef.current || seq !== seqRef.current) return;
        if (res.status === 'external_only' && res.reason === 'unreachable') {
          // Do not poison `triedSharedPwdsRef` on transient rate-limit/unreachable errors so a retry or broadcast succeeds.
          if (trimmedPwd) triedSharedPwdsRef.current.delete(trimmedPwd);
          setLocalResult(res);
          // When a cached `password_required` result already exists, `cached ?? localResult` hides `localResult`;
          // surface the transient timeout/rate-limit error explicitly below the password form.
          if (getCachedShortMedia(link.canonicalUrl)) {
            setErrorMsg(res.message || `${link.label} is temporarily unreachable — try again in a moment.`);
          }
          // On auto-load or group broadcast, automatically retry once after a short backoff if myppt.cc briefly throttled.
          if ((!trimmedPwd || opts.fromGroupBroadcast) && !opts.force && !unreachableRetriedRef.current) {
            unreachableRetriedRef.current = true;
            if (retryTimerRef.current !== null) window.clearTimeout(retryTimerRef.current);
            retryTimerRef.current = window.setTimeout(() => {
              retryTimerRef.current = null;
              if (mountedRef.current && seq === seqRef.current) {
                void runResolveRef.current(
                  trimmedPwd && opts.fromGroupBroadcast
                    ? { explicitPassword: trimmedPwd, fromGroupBroadcast: true }
                    : {},
                );
              }
            }, 900);
          }
          return;
        }
        if (Array.isArray(res.triedPasswords)) {
          for (const p of res.triedPasswords) triedSharedPwdsRef.current.add(p);
        }
        if (res.unlockedWith) triedSharedPwdsRef.current.add(res.unlockedWith);
        setLocalResult(null);
        setBrokenImages(new Set());
        if (res.status === 'ok') {
          setPasswordInput('');
          const verifiedPwd = res.unlockedWith || (res.passwordProtected ? trimmedPwd : undefined);
          if (verifiedPwd && !opts.fromGroupBroadcast) {
            group?.broadcastPassword(verifiedPwd, link.canonicalUrl, { verified: true });
          }
        } else if (res.status === 'external_only' && res.reason === 'video' && res.unlockedWith && !opts.fromGroupBroadcast) {
          group?.broadcastPassword(res.unlockedWith, link.canonicalUrl, { verified: true });
        } else if (res.status === 'password_required' && group && (!trimmedPwd || opts.fromGroupBroadcast)) {
          // If a sibling link in this entry already unlocked with a verified password we haven't tried, try it once!
          const shared = group.getSharedPasswords().find((p) => !triedSharedPwdsRef.current.has(p));
          if (shared) {
            triedSharedPwdsRef.current.add(shared);
            void runResolve({ explicitPassword: shared, fromGroupBroadcast: true });
            return;
          }
        }
      } catch (err) {
        if (!mountedRef.current || seq !== seqRef.current) return;
        if (trimmedPwd) triedSharedPwdsRef.current.delete(trimmedPwd);
        if (err instanceof Error && (err.message === 'Cancelled' || err.message === 'Account changed')) return;
        setErrorMsg(err instanceof Error && err.message ? err.message : `Could not load ${link.label} right now.`);
      } finally {
        if (mountedRef.current && seq === seqRef.current) {
          setLoading(false);
        }
      }
    },
    [canFetch, link.canonicalUrl, link.label, postCreatedAt, group],
  );

  const runResolveRef = useRef(runResolve);
  runResolveRef.current = runResolve;

  // Auto-load & try date passwords immediately when the user opens an unencrypted entry (`autoLoad={true}`).
  useEffect(() => {
    if (!autoLoad || !canFetch) return;
    if (autoAttemptedForRef.current === link.canonicalUrl) return;
    autoAttemptedForRef.current = link.canonicalUrl;
    if (cached) {
      if (Array.isArray(cached.triedPasswords)) {
        for (const p of cached.triedPasswords) triedSharedPwdsRef.current.add(p);
      }
      if (
        (cached.status === 'ok' || (cached.status === 'external_only' && cached.reason === 'video')) &&
        cached.unlockedWith
      ) {
        triedSharedPwdsRef.current.add(cached.unlockedWith);
        group?.broadcastPassword(cached.unlockedWith, link.canonicalUrl, { verified: true });
      } else if (cached.status === 'password_required' && group) {
        const shared = group.getSharedPasswords().find((p) => !triedSharedPwdsRef.current.has(p));
        if (shared) {
          triedSharedPwdsRef.current.add(shared);
          void runResolveRef.current({ explicitPassword: shared, fromGroupBroadcast: true });
        }
      }
      return;
    }
    void runResolveRef.current();
  }, [autoLoad, canFetch, link.canonicalUrl, cached, group]);

  // Register live status with the entry's shared-password group so filling a password unlocks all links in the same entry.
  const memberStatus: ShortMediaMemberStatus = loading
    ? 'loading'
    : result?.status === 'ok'
      ? 'ok'
      : result?.status === 'password_required'
        ? 'password_required'
        : result?.status === 'external_only' && result.reason === 'unreachable'
          ? 'unreachable'
          : result?.status === 'external_only'
            ? 'external_only'
            : 'idle';

  useEffect(() => {
    if (!group || !canFetch) return;
    const applyShared = (pwd: string) => {
      if (triedSharedPwdsRef.current.has(pwd)) return;
      triedSharedPwdsRef.current.add(pwd);
      void runResolveRef.current({ explicitPassword: pwd, fromGroupBroadcast: true });
    };
    group.reportMember(memberId, link.canonicalUrl, memberStatus, applyShared);
  }, [group, canFetch, memberId, link.canonicalUrl, memberStatus]);

  useEffect(() => {
    if (!group || !canFetch) return;
    return () => group.unregisterMember(memberId);
  }, [group, canFetch, memberId]);

  const images =
    result?.status === 'ok' && Array.isArray(result.images)
      ? result.images
          .map((u) => (typeof u === 'string' ? safeHttpHref(u) : null))
          .filter((u): u is string => !!u && isPublicFeedImageUrl(u))
      : [];
  const videos =
    result?.status === 'ok' && Array.isArray(result.videos)
      ? result.videos
          .map((u) => (typeof u === 'string' ? safeHttpHref(u) : null))
          .filter((u): u is string => !!u && u.startsWith('https://') && isPublicFeedImageUrl(u))
      : [];
  const safePoster = result?.poster ? safeHttpHref(result.poster) : null;
  const poster =
    safePoster && safePoster.startsWith('https://') && isPublicFeedImageUrl(safePoster)
      ? safePoster
      : undefined;

  const visibleImages = images.filter((u) => !brokenImages.has(u));
  const isUnlocked = result?.status === 'ok' && (images.length > 0 || videos.length > 0);
  const needsPassword = canFetch && result?.status === 'password_required';
  const isExpired = result?.status === 'external_only' && result.reason === 'expired';
  const isExternalOnly = result?.status === 'external_only' && !isExpired;
  const groupLockedCount = group?.lockedCount ?? 0;

  const metaParts: string[] = [];
  if (result?.uploadDate) metaParts.push(result.uploadDate);
  if (result?.fileSize) metaParts.push(result.fileSize);
  if (isUnlocked) {
    const mediaBits: string[] = [];
    if (images.length > 0) mediaBits.push(`${images.length} ${images.length === 1 ? 'photo' : 'photos'}`);
    if (videos.length > 0) mediaBits.push(`${videos.length} ${videos.length === 1 ? 'video' : 'videos'}`);
    if (mediaBits.length) metaParts.push(mediaBits.join(' · '));
  } else if (result?.mediaKind === 'video') {
    metaParts.push('Video');
  }
  if (result?.expiresText && !isExpired) metaParts.push(`Expires ${result.expiresText}`);

  const markBroken = useCallback((u: string) => {
    setBrokenImages((prev) => {
      if (prev.has(u)) return prev;
      const next = new Set(prev);
      next.add(u);
      return next;
    });
  }, []);

  const handlePasswordSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const clean = passwordInput.trim();
    if (!clean || loading || !canFetch) return;
    // Verify against this link first; on `status === 'ok'`, `runResolve` broadcasts `{ verified: true }` to all locked siblings.
    void runResolve({ explicitPassword: clean });
  };

  const dateUnlockCandidates = (() => {
    const out: string[] = [];
    const push = (v?: string | null) => {
      const clean = (v ?? '').trim();
      if (!clean || out.includes(clean) || out.length >= 4) return;
      out.push(clean);
    };
    push(result?.unlockedWith);
    push(passwordInput);
    if (result?.uploadDate) {
      const m = result.uploadDate.match(/(?:20\d{2}[/-])?(\d{1,2})[/-](\d{1,2})/);
      if (m) push(`${String(Number(m[1])).padStart(2, '0')}${String(Number(m[2])).padStart(2, '0')}`);
    }
    for (const c of buildDatePasswordCandidates({ postCreatedAt })) push(c);
    return out;
  })();
  const primaryDateHint = dateUnlockCandidates[0];

  useEffect(() => {
    if (canFetch && isNotesExtensionKnownInstalled() === null) {
      void pingDcardExtension(400);
    }
  }, [canFetch]);

  const handleOpenWithDateInNewTab = useCallback(() => {
    const cands = dateUnlockCandidates;
    const primary = cands[0];
    const openFallback = () => {
      if (primary && navigator.clipboard?.writeText) {
        void navigator.clipboard
          .writeText(primary)
          .then(() => toast(`Copied date password ${primary} — paste on ${link.label}`))
          .catch(() => undefined);
      }
      window.open(link.canonicalUrl, '_blank', 'noopener,noreferrer');
    };
    // Only take the async extension path when the extension is already confirmed installed;
    // otherwise open synchronously in the click gesture so popup blockers never swallow the tab.
    if (isNotesExtensionKnownInstalled() !== true) {
      openFallback();
      return;
    }
    void (async () => {
      const extRes = await openShortMediaWithDateViaExtension({
        url: link.canonicalUrl,
        passwords: cands,
      });
      if (extRes?.ok && extRes.opened) {
        if (primary) toast(`Opened ${link.label} in a new tab · trying date ${primary}`);
        return;
      }
      openFallback();
    })();
  }, [dateUnlockCandidates, link.canonicalUrl, link.label, toast]);

  return (
    <div
      className={`short-media-card${compact ? ' short-media-card--compact' : ''}${isUnlocked && !hidden ? ' is-unlocked' : ''}${isExpired ? ' short-media-card--expired' : ''}`}
      data-short-media-status={isExpired ? 'expired' : memberStatus}
      onClick={(e) => {
        if (!compact) e.stopPropagation();
        else if ((e.target as HTMLElement | null)?.closest('button, a, input, form, video')) e.stopPropagation();
      }}
    >
      <div className="short-media-card__bar">
        <span className="short-media-card__host">{link.label}</span>
        <a
          className="short-media-card__url"
          href={link.canonicalUrl}
          target="_blank"
          rel="noopener noreferrer"
          title={link.canonicalUrl}
        >
          {result?.title ? result.title : link.canonicalUrl.replace(/^https?:\/\//, '')}
        </a>
        {isExpired && (
          <span className="short-media-card__expired-badge" role="status">
            Expired
          </span>
        )}
        {result?.unlockedWith && isUnlocked && (
          <span className="short-media-card__badge" title={`Unlocked using password ${result.unlockedWith}`}>
            Unlocked · {result.unlockedWith}
          </span>
        )}
        <div className="short-media-card__actions">
          {canFetch && !isUnlocked && !isExpired && (
            <button
              type="button"
              className="btn btn--quiet short-media-card__load"
              disabled={loading}
              onClick={() => void runResolve({ force: true })}
            >
              <Icon name="image" size={13} />
              <span>{loading ? 'Loading…' : needsPassword ? 'Retry date' : 'Load preview'}</span>
            </button>
          )}
          {isUnlocked && (
            <button
              type="button"
              className="btn btn--quiet short-media-card__load"
              onClick={() => setHidden((v) => !v)}
            >
              {hidden ? (videos.length > 0 && images.length === 0 ? 'Show video' : 'Show media') : 'Hide'}
            </button>
          )}
          <a
            className="btn btn--quiet short-media-card__ext"
            href={link.canonicalUrl}
            target="_blank"
            rel="noopener noreferrer"
            aria-label={`Open ${link.label} link in new tab`}
          >
            ↗
          </a>
        </div>
      </div>

      {(metaParts.length > 0 || result?.description) && (
        <div className="short-media-card__info">
          {metaParts.length > 0 && <div className="short-media-card__meta">{metaParts.join(' · ')}</div>}
          {result?.description && <p className="short-media-card__desc">{result.description}</p>}
        </div>
      )}

      {loading && !isUnlocked && (
        <div className="short-media-card__loading" role="status" aria-live="polite">
          <span className="short-media-card__spinner" aria-hidden="true" />
          <span>
            {passwordInput.trim()
              ? `Unlocking ${link.label}…`
              : `Checking ${link.label} & trying date password…`}
          </span>
        </div>
      )}

      {isExpired && (
        <div className="short-media-card__status short-media-card__status--expired" role="status">
          <span>This {link.label} link has expired or been removed.</span>
        </div>
      )}

      {needsPassword && !loading && (
        <form className="short-media-card__pwd" onSubmit={handlePasswordSubmit}>
          <p className="short-media-card__hint" role="status">
            {result.message || 'This link requires a password to view.'}
          </p>
          <div className="short-media-card__pwd-row">
            {/* Plain text input (not type="password") to respect macOS Secure Input rules while unlocking public share links. */}
            <input
              type="text"
              className="short-media-card__pwd-input"
              value={passwordInput}
              onChange={(e) => setPasswordInput(e.target.value)}
              placeholder="Enter password (e.g. 1221)"
              autoComplete="off"
              spellCheck={false}
              maxLength={32}
              aria-label={`Password for ${link.canonicalUrl.replace(/^https?:\/\//, '')}`}
              disabled={loading}
            />
            <button
              type="submit"
              className="btn btn--quiet short-media-card__unlock-btn"
              disabled={loading || !passwordInput.trim()}
            >
              {groupLockedCount > 1 ? `Unlock all (${groupLockedCount})` : 'Unlock'}
            </button>
          </div>
          {groupLockedCount > 1 && (
            <p className="short-media-card__group-hint">
              Applies the same password to all {groupLockedCount} locked links in this entry.
            </p>
          )}
        </form>
      )}

      {(isExternalOnly || errorMsg) && !loading && (
        <div className="short-media-card__status" role="status">
          <span>{errorMsg || result?.message || `Open ${link.label} directly to view.`}</span>
          {result?.reason === 'video' ? (
            <button
              type="button"
              className="btn btn--quiet short-media-card__load"
              onClick={handleOpenWithDateInNewTab}
            >
              {primaryDateHint ? `Open & unlock (${primaryDateHint}) ↗` : `Open on ${link.label} ↗`}
            </button>
          ) : (
            <a href={link.canonicalUrl} target="_blank" rel="noopener noreferrer">
              Open on {link.label} ↗
            </a>
          )}
        </div>
      )}

      {isUnlocked && !hidden && (
        <div className="short-media-card__media">
          {videos.map((videoUrl, idx) => (
            <ResolvedShortVideo
              key={videoUrl}
              src={videoUrl}
              poster={idx === 0 ? poster : undefined}
              fallbackUrl={link.canonicalUrl}
              label={link.label}
              preferNewTab={link.host === 'myppt.cc'}
              hideDirectLink={link.host === 'myppt.cc'}
              dateHint={primaryDateHint}
              onOpenWithDate={handleOpenWithDateInNewTab}
            />
          ))}
          {images.map((src, idx) => (
            <ResolvedShortImage
              key={src}
              src={src}
              alt={result?.title ? `${result.title} (${idx + 1})` : `${link.label} image ${idx + 1}`}
              fallbackUrl={link.canonicalUrl}
              onOpen={setViewingUrl}
              onBroken={markBroken}
            />
          ))}
        </div>
      )}

      {viewingUrl && visibleImages.length > 0 && (
        <FeedPhotoLightbox
          urls={visibleImages}
          proxyOnError
          startUrl={viewingUrl}
          onClose={() => setViewingUrl(null)}
        />
      )}
    </div>
  );
}
