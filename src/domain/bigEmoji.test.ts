import { describe, expect, it } from 'vitest';
import { bigEmojiOf, emojiOnlyCount } from './bigEmoji';
import type { JSONNode, NoteCard } from './types';

const note = (content: JSONNode[], extra: Partial<NoteCard> = {}): NoteCard =>
  ({ id: 'n', type: 'note', vaultId: 'v', title: '', content: { type: 'doc', content }, tags: [], createdAt: 0, updatedAt: 0, deleted: false, seq: 0, ...extra }) as NoteCard;
const para = (text: string, marks?: JSONNode['marks']): JSONNode => ({ type: 'paragraph', content: [{ type: 'text', text, ...(marks ? { marks } : {}) }] });

describe('big emoji', () => {
  it('counts emoji as they are seen, up to three', () => {
    expect(emojiOnlyCount('😀')).toBe(1);
    expect(emojiOnlyCount(' 👍🏽 ❤️ ')).toBe(2);
    expect(emojiOnlyCount('👨‍👩‍👧🇯🇵1️⃣')).toBe(3);
    expect(emojiOnlyCount('🏴󠁧󠁢󠁳󠁣󠁴󠁿')).toBe(1);
    expect(emojiOnlyCount('😀😀😀😀')).toBe(0);
  });

  it('is not big with anything else in it', () => {
    expect(emojiOnlyCount('ok 👍')).toBe(0);
    expect(emojiOnlyCount('1')).toBe(0);
    expect(emojiOnlyCount('©')).toBe(0);
    expect(emojiOnlyCount('')).toBe(0);
  });

  it('is a note of emoji alone', () => {
    expect(bigEmojiOf(note([para('🎉')]))).toEqual({ text: '🎉', count: 1 });
    expect(bigEmojiOf(note([para('🎉'), { type: 'paragraph' }]))).toEqual({ text: '🎉', count: 1 });
    expect(bigEmojiOf(note([para('🎉'), para('🎉')]))).toBeNull();
    expect(bigEmojiOf(note([para('🎉', [{ type: 'hidden' }])]))).toBeNull();
    expect(bigEmojiOf(note([para('🎉')], { title: 'Party' }))).toBeNull();
    expect(bigEmojiOf(note([para('🎉')], { forwardedFrom: 'Sam' }))).toBeNull();
    expect(bigEmojiOf(note([para('🎉')], { service: true }))).toBeNull();
  });
});
