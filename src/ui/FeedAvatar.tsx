import { feedAvatarInitial } from '../domain/feedDisplay';
import { senderColor } from '../domain/senderColor';
import type { DcardGender } from '../domain/types';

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

/**
 * Shared feed/comment avatar: renders Dcard's signature blue (M) / pink (F) gender icon
 * when `gender` is `'M'` or `'F'`, otherwise falls back to the app's colored initial badge.
 */
export function FeedAvatar({
  name,
  seed,
  gender,
  className,
}: {
  name?: string | null;
  seed?: string | null;
  gender?: DcardGender | null;
  className: string;
}) {
  if (gender === 'M' || gender === 'F') {
    const toneClass = gender === 'M' ? 'feed-avatar--gender-m' : 'feed-avatar--gender-f';
    return (
      <span className={`${className} ${toneClass}`} data-gender={gender} aria-hidden="true">
        <GenderSilhouette gender={gender} />
      </span>
    );
  }
  const initial = feedAvatarInitial(name);
  const colorSeed = (seed || name || 'feed').toLowerCase();
  return (
    <span className={`${className} sender--${senderColor(colorSeed)}`} aria-hidden="true">
      {initial}
    </span>
  );
}
