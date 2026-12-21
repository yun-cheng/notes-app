import { sanitizeDcardAvatarUrl } from '../domain/dcardParser';
import { feedAvatarInitial } from '../domain/feedDisplay';
import { senderColor } from '../domain/senderColor';
import type { DcardGender } from '../domain/types';
import { useFeedImageSrc } from './useFeedImageSrc';

function CustomAvatarImg({
  src,
  className,
  fallback,
}: {
  src: string;
  className: string;
  fallback: React.ReactNode;
}) {
  const { displaySrc, broken, onError } = useFeedImageSrc(src);
  if (broken || !displaySrc) return <>{fallback}</>;
  return (
    <span className={`${className} feed-avatar--img`} data-has-custom-avatar="true" aria-hidden="true">
      <img
        src={displaySrc}
        alt=""
        loading="lazy"
        referrerPolicy="no-referrer"
        className="feed-avatar__img"
        onError={onError}
      />
    </span>
  );
}

/**
 * Shared feed/comment avatar: renders a persona's custom avatar photo when available (with automatic
 * fallback on error), otherwise renders the author's first character on Dcard's blue (M) / pink (F)
 * gender color (or a deterministic sender color when gender is unknown).
 */
export function FeedAvatar({
  name,
  seed,
  gender,
  avatarUrl,
  className,
}: {
  name?: string | null;
  seed?: string | null;
  gender?: DcardGender | null;
  avatarUrl?: string | null;
  className: string;
}) {
  const safeAvatar = sanitizeDcardAvatarUrl(avatarUrl);
  const initial = feedAvatarInitial(name);
  const fallback =
    gender === 'M' || gender === 'F' ? (
      <span
        className={`${className} ${gender === 'M' ? 'feed-avatar--gender-m' : 'feed-avatar--gender-f'}`}
        data-gender={gender}
        aria-hidden="true"
      >
        {initial}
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
    return <CustomAvatarImg src={safeAvatar} className={className} fallback={fallback} />;
  }
  return fallback;
}
