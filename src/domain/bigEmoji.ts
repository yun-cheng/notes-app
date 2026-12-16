import { graphemes } from './reactions';
import type { NoteCard, TodoCard } from './types';

/** The most emoji a message can be and still show large, as Telegram's. */
export const BIG_EMOJI_MOST = 3;

/** Whole emoji: a picture, a flag, a keycap, with the joiners, skin tones, tags and variation marks they're built of. */
const PARTS = /[\p{Extended_Pictographic}\p{Emoji_Modifier}\p{Regional_Indicator}‍️⃣\u{E0020}-\u{E007F}]/gu;
// Shown as an emoji rather than a symbol: a picture that is one by default, or asked to be one (FE0F), a flag, a
// keycap, or one with a skin tone. A bare ©, ™ or ↔ is text.
const DRAWN = /\p{Emoji_Presentation}|️|\p{Emoji_Modifier}|\p{Regional_Indicator}{2}|⃣/u;

/** One emoji as a person sees it ("👨‍👩‍👧", "👍🏽", "🇯🇵", "1️⃣"), and nothing else. */
function isWholeEmoji(g: string): boolean {
  if (/^[#*0-9]️?⃣$/u.test(g)) return true;
  return DRAWN.test(g) && g.replace(PARTS, '') === '';
}

/**
 * How many emoji `text` is, when it's emoji alone (spaces between them allowed) and no more than three: 0 when it
 * has anything else in it, is empty, or has more.
 */
export function emojiOnlyCount(text: string): number {
  let count = 0;
  for (const g of graphemes(text.trim())) {
    if (/^\s+$/u.test(g)) continue;
    if (!isWholeEmoji(g) || ++count > BIG_EMOJI_MOST) return 0;
  }
  return count;
}

/**
 * The emoji a message is, and how many, when it shows them large with no bubble, as Telegram does: a note of one to
 * three emoji with nothing else, no name, no other page, no look on its words (a link, a hidden word), not forwarded
 * and no line about the chat.
 */
export function bigEmojiOf(card: NoteCard | TodoCard): { text: string; count: number } | null {
  if (card.type !== 'note' || card.service || card.forwardedFrom || card.feed || card.title.trim() || card.pages?.length) return null;
  const blocks = (card.content.content ?? []).filter((b) => !(b.type === 'paragraph' && !b.content?.length));
  if (blocks.length !== 1 || blocks[0].type !== 'paragraph') return null;
  let text = '';
  for (const node of blocks[0].content ?? []) {
    if (node.type !== 'text' || node.marks?.length) return null;
    text += node.text ?? '';
  }
  const count = emojiOnlyCount(text);
  return count ? { text: text.trim(), count } : null;
}
