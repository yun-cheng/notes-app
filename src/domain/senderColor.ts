/**
 * Which of seven colors a sender's name is drawn in, in a chat (since 2026-12-10): each person their own, the same
 * everywhere, as Telegram and WhatsApp color names in a group. One imported from Telegram (`telegram:user123`) gets
 * the color Telegram gives them, by their ID; anyone else one picked by their ID. The colors are Telegram's order:
 * red, orange, violet, green, cyan, blue, pink.
 */
export const SENDER_COLORS = 7;

export function senderColor(authorId: string): number {
  const telegram = /^telegram:(?:user|chat|channel)(\d+)$/.exec(authorId);
  if (telegram) return Number(BigInt(telegram[1]) % BigInt(SENDER_COLORS));
  let hash = 0;
  for (let i = 0; i < authorId.length; i++) hash = (hash * 31 + authorId.charCodeAt(i)) >>> 0;
  return hash % SENDER_COLORS;
}
