import type { CardFeedSource } from './types';

/** How often someone scrolled past a feed post without opening it. */
export interface FeedPass {
  times: number;
  /** Comments the post had the last time, or null if its source doesn't say. */
  comments: number | null;
}

/** More than this changes nothing. */
export const MAX_FEED_PASSES = 3;

/** What For You takes off a post's score, by times passed. Scores mostly run from 20 to 130. */
const PASS_DELTAS = [0, -12, -35, -120] as const;
const PASS_REASONS = ['', 'Scrolled past once', 'Scrolled past twice', 'Scrolled past 3 times or more'] as const;

export function feedCommentCount(feed: CardFeedSource | null | undefined): number | null {
  const count = feed?.dcardCommentCount ?? feed?.pttCommentCount;
  return typeof count === 'number' && Number.isFinite(count) && count >= 0 ? count : null;
}

/** Whether a post has gained so many comments since it was passed that it's worth another look: half as many again, and 20 or more. */
export function isFeedPassRevived(pass: FeedPass, commentsNow: number | null): boolean {
  if (pass.comments === null || commentsNow === null) return false;
  return commentsNow - pass.comments >= Math.max(20, pass.comments * 0.5);
}

/** What the times a post was passed take off its score, or null for nothing. One revived by comments counts one pass fewer. */
export function feedPassPenalty(
  pass: FeedPass | undefined,
  feed: CardFeedSource | null | undefined,
): { delta: number; text: string } | null {
  if (!pass) return null;
  const times = Math.min(MAX_FEED_PASSES, pass.times) - (isFeedPassRevived(pass, feedCommentCount(feed)) ? 1 : 0);
  return times > 0 ? { delta: PASS_DELTAS[times], text: PASS_REASONS[times] } : null;
}
