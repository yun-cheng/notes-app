import { useLocation, useNavigate } from 'react-router';
import { formatDcardCountLabel, formatDcardLikeLabel, parseDcardPostUrl } from '../domain/dcardParser';
import type { DcardQuotedPost, NoteCard, TodoCard } from '../domain/types';
import { useCardsSelect } from '../state/CardsContext';
import { FeedAvatar } from './FeedAvatar';
import { Icon } from './Icon';
import { cardPath, sheetState } from './paths';

/**
 * Clickable embedded/quoted Dcard post card rendered inline at the exact spot the OP referenced it
 * (or at the bottom of the post for non-inline structured `quotePost` items).
 * Opens directly in-app when the referenced post is already synced in this Space.
 */
export function DcardQuotedPostCard({
  quoted,
  vaultId,
  inline = false,
}: {
  quoted: DcardQuotedPost;
  vaultId: string;
  inline?: boolean;
}) {
  const index = useCardsSelect((v) => v.index);
  const location = useLocation();
  const navigate = useNavigate();

  const safeUrl = parseDcardPostUrl(quoted.url)?.canonicalUrl ?? null;
  let syncedMatch: NoteCard | TodoCard | null = null;
  for (const candidate of index.byId.values()) {
    if (
      candidate.type !== 'tag' &&
      !candidate.deleted &&
      candidate.vaultId === vaultId &&
      candidate.feed?.externalId === `dcard:${quoted.postId}`
    ) {
      syncedMatch = candidate;
      break;
    }
  }

  const qLikes = formatDcardLikeLabel(quoted.likeCount);
  const qComments = formatDcardCountLabel(quoted.commentCount);
  const cardClass = `dcard-quoted-post${inline ? ' dcard-quoted-post--inline' : ''}`;

  const inner = (
    <>
      <div className="dcard-quoted-post__head">
        {(quoted.author || quoted.gender || quoted.avatar) && (
          <FeedAvatar
            name={quoted.author || quoted.forumName || 'Dcard'}
            seed={quoted.author || quoted.forum || 'dcard'}
            gender={quoted.gender}
            avatarUrl={quoted.avatar}
            className="dcard-quoted-post__avatar"
          />
        )}
        <span className="dcard-quoted-post__meta">
          {quoted.author ? <strong>{quoted.author}</strong> : null}
          {quoted.forumName ? (
            <span className="dcard-quoted-post__forum">
              {quoted.author ? ' › ' : ''}
              {quoted.forumName}
            </span>
          ) : null}
        </span>
        <span className="dcard-quoted-post__badge">{syncedMatch ? 'In Space' : 'Dcard ↗'}</span>
      </div>
      <div className="dcard-quoted-post__title">{quoted.title}</div>
      {quoted.excerpt && <p className="dcard-quoted-post__excerpt">{quoted.excerpt}</p>}
      {(qLikes || qComments) && (
        <div className="dcard-quoted-post__stats">
          {qLikes && (
            <span className="dcard-quoted-post__stat">
              <Icon name="heart" size={11} />
              <span>{qLikes}</span>
            </span>
          )}
          {qComments && (
            <span className="dcard-quoted-post__stat">
              <Icon name="comment" size={11} />
              <span>{qComments}</span>
            </span>
          )}
        </div>
      )}
    </>
  );

  if (syncedMatch) {
    const target = syncedMatch;
    return (
      <button
        type="button"
        className={cardClass}
        data-quoted-post-id={quoted.postId}
        onClick={(e) => {
          e.stopPropagation();
          void navigate(cardPath(target), { state: sheetState(location, target) });
        }}
      >
        {inner}
      </button>
    );
  }
  if (!safeUrl) return null;
  return (
    <a
      className={cardClass}
      data-quoted-post-id={quoted.postId}
      href={safeUrl}
      target="_blank"
      rel="noopener noreferrer"
      onClick={(e) => e.stopPropagation()}
    >
      {inner}
    </a>
  );
}
