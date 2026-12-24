import { useEffect, useRef, useState } from 'react';
import { sanitizeDcardAvatarUrl } from '../domain/dcardParser';
import { feedAvatarInitial, isGenericAnonymousAuthor } from '../domain/feedDisplay';
import { senderColor } from '../domain/senderColor';
import type { DcardGender } from '../domain/types';
import { useFeedImageSrc } from './useFeedImageSrc';

function GenderSilhouette({ gender }: { gender: 'M' | 'F' }) {
  if (gender === 'F') {
    // Dcard-inspired female silhouette (pink avatar icon)
    return (
      <svg viewBox="0 0 24 24" width="66%" height="66%" fill="currentColor" aria-hidden="true">
        <path d="M12 3.2c-2.9 0-5 2.1-5 5.1 0 1.4.4 2.8.9 3.6.2.3.5.4.8.2.2-.1.3-.4.2-.7-.3-.6-.6-1.6-.6-2.5 0-2 1.5-3.4 3.7-3.4s3.7 1.4 3.7 3.4c0 .9-.3 1.9-.6 2.5-.1.3 0 .6.2.7.3.2.6.1.8-.2.5-.8.9-2.2.9-3.6 0-3-2.1-5.1-5-5.1Z" />
        <circle cx="12" cy="9.1" r="2.9" />
        <path d="M6.2 19.6c.4-2.8 2.8-4.7 5.8-4.7s5.4 1.9 5.8 4.7c.1.5-.3.9-.8.9H7c-.5 0-.9-.4-.8-.9Z" />
      </svg>
    );
  }
  // Dcard-inspired male silhouette (blue avatar icon)
  return (
    <svg viewBox="0 0 24 24" width="66%" height="66%" fill="currentColor" aria-hidden="true">
      <circle cx="12" cy="8.4" r="3.6" />
      <path d="M5.6 19.6c.5-3.1 3.1-5.2 6.4-5.2s5.9 2.1 6.4 5.2c.1.5-.3.9-.8.9H6.4c-.5 0-.9-.4-.8-.9Z" />
    </svg>
  );
}

function CustomAvatarImg({
  src,
  className,
  fallback,
  proxyOnError = false,
}: {
  src: string;
  className: string;
  fallback: React.ReactNode;
  proxyOnError?: boolean;
}) {
  const { displaySrc, broken, onError } = useFeedImageSrc(src, { proxyOnError });
  const imgRef = useRef<HTMLImageElement | null>(null);
  const [loadedSrc, setLoadedSrc] = useState<string | null>(null);
  const loaded = !!displaySrc && loadedSrc === displaySrc;

  useEffect(() => {
    const el = imgRef.current;
    if (displaySrc && el && el.complete && el.naturalWidth > 0) {
      setLoadedSrc(displaySrc);
    }
  }, [displaySrc]);

  if (broken || !displaySrc) return <>{fallback}</>;
  return (
    <span
      className={`${className} feed-avatar--img${loaded ? ' is-loaded' : ''}`}
      data-has-custom-avatar="true"
      aria-hidden="true"
    >
      {!loaded && <span className="feed-avatar__fallback-underlay">{fallback}</span>}
      <img
        ref={imgRef}
        src={displaySrc}
        alt=""
        loading="lazy"
        referrerPolicy="no-referrer"
        className="feed-avatar__img"
        onLoad={() => setLoadedSrc(displaySrc)}
        onError={onError}
      />
    </span>
  );
}

/**
 * Shared feed/comment avatar: renders a persona's custom avatar photo when available (with automatic
 * fallback on error), otherwise renders Dcard's gender silhouette for anonymous (`匿名`) authors or
 * the author's first character on Dcard's blue (M) / pink (F) gender color (or a deterministic sender
 * color when gender is unknown).
 */
export function FeedAvatar({
  name,
  seed,
  gender,
  avatarUrl,
  className,
  proxyOnError = false,
}: {
  name?: string | null;
  seed?: string | null;
  gender?: DcardGender | null;
  avatarUrl?: string | null;
  className: string;
  /** Only enable `/api/fetch-image` fallback for non-encrypted, cloud-enabled spaces (never E2EE/private spaces). */
  proxyOnError?: boolean;
}) {
  const safeAvatar = sanitizeDcardAvatarUrl(avatarUrl);
  const initial = feedAvatarInitial(name);
  const anonymous = isGenericAnonymousAuthor(name);
  const fallback =
    gender === 'M' || gender === 'F' ? (
      <span
        className={`${className} ${gender === 'M' ? 'feed-avatar--gender-m' : 'feed-avatar--gender-f'}`}
        data-gender={gender}
        data-avatar-style={anonymous ? 'silhouette' : 'initial'}
        aria-hidden="true"
      >
        {anonymous ? <GenderSilhouette gender={gender} /> : initial}
      </span>
    ) : (
      <span
        className={`${className} sender--${senderColor((seed || name || 'feed').toLowerCase())}`}
        aria-hidden="true"
      >
        {initial}
      </span>
    );

  if (safeAvatar) {
    return <CustomAvatarImg src={safeAvatar} className={className} fallback={fallback} proxyOnError={proxyOnError} />;
  }
  return fallback;
}
