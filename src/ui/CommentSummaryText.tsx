import type { PttCommentsSummaryResponse } from '../sync/http';

/** What the AI made of a post's comments: under the post's summary in the feed, and over the comments on its page. */
export function CommentSummaryText({ summary }: { summary: PttCommentsSummaryResponse }) {
  return (
    <>
      <p className="feed-comments__summary-text">{summary.summary}</p>
      {summary.highlights.length > 0 && (
        <ul className="feed-comments__summary-list">
          {summary.highlights.map((item, idx) => (
            <li key={idx}>{item}</li>
          ))}
        </ul>
      )}
      {summary.contrarian && (
        <p className="feed-comments__summary-contra">
          <strong>Different angle:</strong> {summary.contrarian}
        </p>
      )}
    </>
  );
}
