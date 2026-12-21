import { useCallback, useEffect, useRef, useState } from 'react';
import { safeHttpHref } from '../domain/feedParser';
import { buildDatePasswordCandidates, type ParsedShortMediaLink } from '../domain/shortMediaLink';
import { resolveShortMedia, type ShortMediaResolveResponse } from '../sync/http';
import { FeedPhotoLightbox } from './FeedPhotoLightbox';
import { Icon } from './Icon';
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

/**
 * Click-to-load inline preview card for Taiwan `lurl.cc` and `myppt.cc` links.
 * Never auto-fetches on mount; when the user clicks "Load image", asks the authenticated server resolver
 * to try Taiwan `MMDD` date hints (post date / today, e.g. `1221`) if password-protected, or prompts
 * cleanly for a manual password with a direct external link fallback.
 */
export function ShortMediaLinkCard({
  link,
  postCreatedAt,
  compact = false,
}: {
  link: ParsedShortMediaLink;
  postCreatedAt?: number;
  compact?: boolean;
}) {
  const viewOnly = useViewOnly();
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<ShortMediaResolveResponse | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [hidden, setHidden] = useState(false);
  const [passwordInput, setPasswordInput] = useState('');
  const [brokenImages, setBrokenImages] = useState<Set<string>>(() => new Set());
  const [viewingUrl, setViewingUrl] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const seqRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    seqRef.current++;
    setLoading(false);
    setResult(null);
    setErrorMsg(null);
    setHidden(false);
    setPasswordInput('');
    setBrokenImages(new Set());
    setViewingUrl(null);
  }, [link.canonicalUrl]);

  const handleLoad = useCallback(
    async (explicitPassword?: string) => {
      if (viewOnly || loading) return;
      const trimmedPwd = explicitPassword !== undefined ? explicitPassword.trim() : undefined;
      if (explicitPassword !== undefined && !trimmedPwd) return;

      const seq = ++seqRef.current;
      setLoading(true);
      setErrorMsg(null);
      setHidden(false);
      try {
        const res = await resolveShortMedia({
          url: link.canonicalUrl,
          ...(trimmedPwd
            ? { password: trimmedPwd }
            : { candidatePasswords: buildDatePasswordCandidates({ postCreatedAt }) }),
        });
        if (!mountedRef.current || seq !== seqRef.current) return;
        setResult(res);
        setBrokenImages(new Set());
        if (res.status === 'ok') {
          setPasswordInput('');
        }
      } catch (err) {
        if (!mountedRef.current || seq !== seqRef.current) return;
        setErrorMsg(err instanceof Error && err.message ? err.message : `Could not load ${link.label} right now.`);
      } finally {
        if (mountedRef.current && seq === seqRef.current) {
          setLoading(false);
        }
      }
    },
    [viewOnly, loading, link.canonicalUrl, link.label, postCreatedAt],
  );

  const images =
    result?.status === 'ok' && Array.isArray(result.images)
      ? result.images
          .map((u) => (typeof u === 'string' ? safeHttpHref(u) : null))
          .filter((u): u is string => !!u && isPublicFeedImageUrl(u))
      : [];
  const visibleImages = images.filter((u) => !brokenImages.has(u));
  const isUnlocked = result?.status === 'ok' && images.length > 0;
  const needsPassword = result?.status === 'password_required';
  const isExternalOnly = result?.status === 'external_only';

  const markBroken = useCallback((u: string) => {
    setBrokenImages((prev) => {
      if (prev.has(u)) return prev;
      const next = new Set(prev);
      next.add(u);
      return next;
    });
  }, []);

  return (
    <div
      className={`short-media-card${compact ? ' short-media-card--compact' : ''}${isUnlocked && !hidden ? ' is-unlocked' : ''}`}
      onClick={(e) => e.stopPropagation()}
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
          {link.label}/{link.code}
        </a>
        {result?.unlockedWith && isUnlocked && (
          <span className="short-media-card__badge" title={`Unlocked using password ${result.unlockedWith}`}>
            Unlocked · {result.unlockedWith}
          </span>
        )}
        <div className="short-media-card__actions">
          {!viewOnly && !isUnlocked && (
            <button
              type="button"
              className="btn btn--quiet short-media-card__load"
              disabled={loading}
              onClick={() => void handleLoad()}
            >
              <Icon name="image" size={13} />
              <span>{loading ? 'Loading…' : needsPassword ? 'Retry date' : 'Load image'}</span>
            </button>
          )}
          {isUnlocked && (
            <button
              type="button"
              className="btn btn--quiet short-media-card__load"
              onClick={() => setHidden((v) => !v)}
            >
              {hidden ? 'Show image' : 'Hide'}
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

      {needsPassword && (
        <form
          className="short-media-card__pwd"
          onSubmit={(e) => {
            e.preventDefault();
            void handleLoad(passwordInput);
          }}
        >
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
              aria-label={`Password for ${link.label}/${link.code}`}
              disabled={loading}
            />
            <button
              type="submit"
              className="btn btn--quiet short-media-card__unlock-btn"
              disabled={loading || !passwordInput.trim()}
            >
              {loading ? 'Unlocking…' : 'Unlock'}
            </button>
          </div>
        </form>
      )}

      {(isExternalOnly || errorMsg) && (
        <div className="short-media-card__status" role="status">
          <span>{errorMsg || result?.message || `Open ${link.label} directly to view.`}</span>
          <a href={link.canonicalUrl} target="_blank" rel="noopener noreferrer">
            Open on {link.label} ↗
          </a>
        </div>
      )}

      {isUnlocked && !hidden && (
        <div className="short-media-card__media">
          {images.map((src, idx) => (
            <ResolvedShortImage
              key={`${idx}-${src}`}
              src={src}
              alt={result.title ? `${result.title} (${idx + 1})` : `${link.label} image ${idx + 1}`}
              fallbackUrl={link.canonicalUrl}
              onOpen={setViewingUrl}
              onBroken={markBroken}
            />
          ))}
        </div>
      )}

      {viewingUrl && visibleImages.length > 0 && (
        <FeedPhotoLightbox urls={visibleImages} startUrl={viewingUrl} proxyOnError onClose={() => setViewingUrl(null)} />
      )}
    </div>
  );
}
