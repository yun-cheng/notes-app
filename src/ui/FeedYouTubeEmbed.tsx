import { useEffect, useState } from 'react';
import type { YouTubeEmbedInfo } from '../domain/feedDisplay';

function formatStartSeconds(secs?: number): string {
  if (!secs || secs <= 0) return '';
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  const s = secs % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}

/**
 * Privacy-enhanced click-to-play YouTube embed for feed entries and comments:
 * shows a lightweight thumbnail preview first and only mounts the `youtube-nocookie.com` iframe on click.
 */
export function FeedYouTubeEmbed({
  embed,
  compact = false,
}: {
  embed: YouTubeEmbedInfo;
  compact?: boolean;
}) {
  const [playing, setPlaying] = useState(false);
  const [thumbBroken, setThumbBroken] = useState(false);
  useEffect(() => {
    setPlaying(false);
    setThumbBroken(false);
  }, [embed.videoId]);
  const timeLabel = formatStartSeconds(embed.startSeconds);

  return (
    <div
      className={`feed-yt${compact ? ' feed-yt--compact' : ''}`}
      data-youtube-id={embed.videoId}
      onClick={(e) => e.stopPropagation()}
      onPointerDown={(e) => e.stopPropagation()}
    >
      {playing ? (
        <div className="feed-yt__frame-wrap">
          <iframe
            className="feed-yt__frame"
            src={embed.embedUrl}
            title="YouTube video player"
            allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share"
            allowFullScreen
            referrerPolicy="strict-origin-when-cross-origin"
          />
        </div>
      ) : (
        <button
          type="button"
          className="feed-yt__facade"
          aria-label={`Play YouTube video${timeLabel ? ` from ${timeLabel}` : ''}`}
          onClick={(e) => {
            e.stopPropagation();
            setPlaying(true);
          }}
        >
          {!thumbBroken && (
            <img
              src={embed.thumbnailUrl}
              alt="YouTube video thumbnail"
              loading="lazy"
              referrerPolicy="no-referrer"
              className="feed-yt__thumb"
              onError={() => setThumbBroken(true)}
            />
          )}
          <span className="feed-yt__scrim" aria-hidden="true" />
          <span className="feed-yt__play" aria-hidden="true">
            <svg viewBox="0 0 24 24" width={compact ? 18 : 22} height={compact ? 18 : 22} fill="currentColor">
              <path d="M8 5.14v13.72a1 1 0 0 0 1.52.85l10.76-6.86a1 1 0 0 0 0-1.7L9.52 4.29A1 1 0 0 0 8 5.14Z" />
            </svg>
          </span>
          <span className="feed-yt__badge" aria-hidden="true">
            {embed.isShort ? 'YouTube Shorts' : 'YouTube'}
            {timeLabel ? ` · ${timeLabel}` : ''}
          </span>
        </button>
      )}
      {!playing && (
        <a
          className="feed-yt__ext"
          href={embed.canonicalUrl}
          target="_blank"
          rel="noopener noreferrer"
          title="Open on YouTube"
          aria-label="Open on YouTube"
          onClick={(e) => e.stopPropagation()}
        >
          ↗
        </a>
      )}
    </div>
  );
}
