import { describe, expect, it } from 'vitest';
import { chatKindTabs, chatMatches, sortChats } from './chatSearch';

describe('chatMatches', () => {
  it('finds every word typed, in any order, case and marks aside', () => {
    expect(chatMatches('Ann Lee', 'lee ann')).toBe(true);
    expect(chatMatches('Zoë’s Bake Club', 'zoe bake')).toBe(true);
    expect(chatMatches('Hiking crew', '  ')).toBe(true);
    expect(chatMatches('Hiking crew', 'hike')).toBe(false);
  });
});

describe('sortChats', () => {
  const chats = [{ n: 'zoë', at: 3 }, { n: 'Ann', at: 1 }, { n: 'chat 10', at: 2 }, { n: 'chat 9', at: 2 }];
  it('puts the latest first, or orders by name as a person would', () => {
    expect(sortChats(chats, 'latest', (c) => c.n, (c) => c.at).map((c) => c.n)).toEqual(['zoë', 'chat 9', 'chat 10', 'Ann']);
    expect(sortChats(chats, 'name', (c) => c.n, (c) => c.at).map((c) => c.n)).toEqual(['Ann', 'chat 9', 'chat 10', 'zoë']);
  });
});

describe('chatKindTabs', () => {
  it('has All and each kind there is, in order, Saved Messages with the chats', () => {
    expect(chatKindTabs(['public_channel', 'personal_chat', 'saved_messages', 'private_supergroup', 'private_group']).map((t) => `${t.label} ${t.count}`)).toEqual([
      'All 5',
      'Chats 2',
      'Groups 2',
      'Channels 1',
    ]);
    expect(chatKindTabs(['personal_chat', 'saved_messages'])).toEqual([]);
  });
});
