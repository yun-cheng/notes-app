import { describe, expect, it } from 'vitest';
import { chatSummary, guessMe, canBringIn, joinExports, readTelegramExport, sendersOf, telegramCardId, telegramMessages, textBlocks } from './telegramImport';

const me = { id: 'acct-1', name: 'Ann' };
const at = (s: number) => ({ date: '2024-01-01T10:00:00', date_unixtime: String(1_704_103_200 + s) });

/** A group as Telegram Desktop exports one chat. */
const group = {
  name: 'Hiking crew',
  type: 'private_group',
  id: 4001,
  messages: [
    { id: 1, type: 'service', ...at(0), actor: 'Ann Lee', actor_id: 'user1', action: 'create_group', title: 'Hiking crew', members: ['Sam'], text: '', text_entities: [] },
    { id: 2, type: 'message', ...at(10), from: 'Sam', from_id: 'user2', text: 'Saturday?', text_entities: [{ type: 'plain', text: 'Saturday?' }] },
    {
      id: 3,
      type: 'message',
      ...at(20),
      from: 'Ann Lee',
      from_id: 'user1',
      reply_to_message_id: 2,
      edited: '2024-01-01T10:01:00',
      edited_unixtime: '1704103260',
      text: ['Yes, ', { type: 'bold', text: 'early' }, '!'],
      text_entities: [{ type: 'plain', text: 'Yes, ' }, { type: 'bold', text: 'early' }, { type: 'plain', text: '!' }],
      reactions: [{ type: 'emoji', count: 3, emoji: '👍', recent: [{ from: 'Sam', from_id: 'user2', date: '2024-01-01T10:02:00' }] }],
    },
    { id: 4, type: 'message', ...at(30), from: 'Sam', from_id: 'user2', photo: 'photos/photo_1@01-01-2024_10-00-30.jpg', width: 800, height: 600, text: 'Trail', text_entities: [{ type: 'plain', text: 'Trail' }] },
    { id: 5, type: 'message', ...at(30), from: 'Sam', from_id: 'user2', photo: 'photos/photo_2@01-01-2024_10-00-30.jpg', text: '', text_entities: [] },
    { id: 6, type: 'message', ...at(40), from: 'Ann Lee', from_id: 'user1', file: 'voice_messages/audio_1@01-01-2024_10-00-40.ogg', media_type: 'voice_message', mime_type: 'audio/ogg', duration_seconds: 4, text: '', text_entities: [] },
    { id: 7, type: 'service', ...at(50), actor: 'Ann Lee', actor_id: 'user1', action: 'pin_message', message_id: 2, text: '', text_entities: [] },
    { id: 8, type: 'message', ...at(60), from: 'Sam', from_id: 'user2', file: '(File exceeds maximum size. Change data exporting settings to download.)', file_name: 'map.pdf', text: '', text_entities: [] },
    { id: 9, type: 'message', ...at(70), from: 'Sam', from_id: 'user2', forwarded_from: 'Park news', location_information: { latitude: 47.5, longitude: 8.5 }, place_name: 'Trailhead', text: '', text_entities: [] },
    { id: 10, type: 'message', ...at(80), from: 'Sam', from_id: 'user2', file: 'stickers/sticker.tgs', media_type: 'sticker', sticker_emoji: '🥾', text: '', text_entities: [] },
    { id: 11, type: 'unsupported' },
  ],
};

describe('readTelegramExport', () => {
  it('reads one chat, and a whole account with who exported it', () => {
    const one = readTelegramExport(group, 'ChatExport_2024-01-02')!;
    expect(one.chats).toHaveLength(1);
    expect(one.chats[0]).toMatchObject({ id: '4001', name: 'Hiking crew', type: 'private_group', folder: 'ChatExport_2024-01-02' });
    const all = readTelegramExport({ personal_information: { user_id: 1 }, chats: { about: '', list: [group, { ...group, id: 5, messages: [] }] }, left_chats: { list: [] } })!;
    expect(all.me).toBe('user1');
    expect(all.chats.map((c) => c.id)).toEqual(['4001']);
    expect(readTelegramExport({ hello: 1 })).toBeNull();
  });

  it('joins a chat exported twice into one, each message once', () => {
    const later = { ...group, messages: [...group.messages.slice(1, 3), { id: 12, type: 'message', ...at(90), from: 'Sam', from_id: 'user2', text: 'See you' }] };
    const joined = joinExports([readTelegramExport(group, 'a')!, readTelegramExport(later, 'b')!]);
    expect(joined.chats).toHaveLength(1);
    const ids = joined.chats[0].messages.map((m) => m.id);
    expect(ids).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  });
});

describe('senders and who the importer is', () => {
  const chat = readTelegramExport(group)!.chats[0];
  it('lists senders, most messages first', () => {
    expect(sendersOf(chat).map((s) => [s.id, s.messages])).toEqual([
      ['user2', 6],
      ['user1', 2],
    ]);
  });
  it('guesses the importer in a chat of two, not in a group', () => {
    expect(guessMe(chat)).toBeUndefined();
    expect(guessMe(chat, 'user1')).toBe('user1');
    expect(guessMe({ ...chat, type: 'personal_chat', name: 'Sam' })).toBe('user1');
  });
});

describe('telegramMessages', () => {
  const chat = readTelegramExport(group, 'export')!.chats[0];
  const messages = telegramMessages(chat, 'user1', me);
  const byId = new Map(messages.map((m) => [m.id, m]));

  it('keeps time, sender, and the importer as their own account', () => {
    expect(byId.get(2)).toMatchObject({ at: 1_704_103_210_000, author: { id: 'telegram:user2', name: 'Sam' } });
    expect(byId.get(3)!.author).toEqual(me);
  });

  it('keeps replies, edits, formatting and reactions', () => {
    const reply = byId.get(3)!;
    expect(reply.replyTo).toBe(2);
    expect(reply.editedAt).toBe(1_704_103_260_000);
    expect(reply.content).toEqual([{ type: 'paragraph', content: [{ type: 'text', text: 'Yes, ' }, { type: 'text', text: 'early', marks: [{ type: 'bold' }] }, { type: 'text', text: '!' }] }]);
    expect(reply.reactions).toEqual({ '👍': ['telegram:user2', 'telegram:someone-1', 'telegram:someone-2'] });
  });

  it('makes photos sent together an album, with their files under the export', () => {
    expect(byId.get(4)).toMatchObject({ album: 4, media: { kind: 'photo', path: 'export/photos/photo_1@01-01-2024_10-00-30.jpg', mime: 'image/jpeg' } });
    expect(byId.get(5)!.album).toBe(4);
    expect(byId.get(6)!.media).toMatchObject({ kind: 'voice', duration: 4, mime: 'audio/ogg' });
  });

  it('says what happened in the chat, and what a pin pinned', () => {
    expect(byId.get(1)).toMatchObject({ service: true, author: me, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'You created the group “Hiking crew”' }] }] });
    expect(byId.get(7)).toMatchObject({ service: true, pins: 2 });
    const line = (action: Record<string, unknown>) => {
      const one = { ...group, messages: [{ id: 1, type: 'service', ...at(0), actor: 'Sam', actor_id: 'user2', ...action }] };
      return telegramMessages(readTelegramExport(one)!.chats[0], 'user1', me)[0]?.content[0].content?.[0].text;
    };
    expect(line({ action: 'set_messages_ttl', period: 604_800 })).toBe('Sam set messages to delete automatically after 1 week');
    expect(line({ action: 'set_messages_ttl', period: 0 })).toBe('Sam turned off deleting messages automatically');
    expect(line({ action: 'migrate_from_group', title: 'Hiking crew' })).toBe('The group was upgraded to a supergroup');
    expect(line({ action: 'no_such_action' })).toBeUndefined();
  });

  it('keeps a round video message, a GIF and a sticker as what they are, never in an album', () => {
    const file = (id: number, media_type: string, path: string, mime_type: string) => ({ id, type: 'message', ...at(90), from: 'Sam', from_id: 'user2', file: path, media_type, mime_type, text: '', text_entities: [] });
    const looks = { ...group, messages: [file(1, 'video_message', 'round_video_messages/a.mp4', 'video/mp4'), file(2, 'animation', 'video_files/b.mp4', 'video/mp4'), file(3, 'sticker', 'stickers/c.webp', 'image/webp')] };
    const out = telegramMessages(readTelegramExport(looks)!.chats[0], 'user1', me);
    expect(out.map((m) => [m.media?.kind, m.media?.look, m.album])).toEqual([
      ['video', 'round', undefined],
      ['video', 'gif', undefined],
      ['photo', 'sticker', undefined],
    ]);
  });

  it('keeps messages sent in the same second in the order they were sent', () => {
    expect(byId.get(4)!.at).toBe(1_704_103_230_000);
    expect(byId.get(5)!.at).toBe(1_704_103_230_001);
  });

  it('keeps every pin, each message pinned from the last time it was', () => {
    const pinning = (id: number, target: number) => ({ id, type: 'service', ...at(id), actor: 'Sam', actor_id: 'user2', action: 'pin_message', message_id: target });
    const many = { ...group, messages: [...group.messages.slice(0, 2), pinning(20, 2), pinning(21, 2), ...[22, 23, 24, 25].map((id) => pinning(id, id - 20))] };
    const pins = telegramMessages(readTelegramExport(many)!.chats[0], 'user1', me).filter((m) => m.pins !== undefined);
    expect(pins.map((m) => [m.id, m.pins])).toEqual([[22, 2], [23, 3], [24, 4], [25, 5]]);
  });

  it('brings in chats with a person, groups and Saved Messages, not channels or bots yet', () => {
    expect(['personal_chat', 'saved_messages', 'private_group', 'private_supergroup', 'public_supergroup'].every((type) => canBringIn({ type }))).toBe(true);
    expect(['public_channel', 'private_channel', 'bot_chat'].some((type) => canBringIn({ type }))).toBe(false);
  });

  it('names a file the export left out, and keeps a forwarded place', () => {
    expect(byId.get(8)).toMatchObject({ missing: 'map.pdf' });
    expect(byId.get(8)!.media).toBeUndefined();
    expect(byId.get(9)).toMatchObject({ forwardedFrom: 'Park news', location: { lat: 47.5, lng: 8.5, label: 'Trailhead' } });
    expect(byId.has(11)).toBe(false);
  });

  it('keeps an animated sticker as its animation, with Telegram\'s still when there is one, else its emoji', () => {
    expect(byId.get(10)!.media).toEqual({ kind: 'photo', path: '', name: 'sticker.tgs', mime: 'image/webp', look: 'sticker', animation: 'export/stickers/sticker.tgs', emoji: '🥾' });
    expect(byId.get(10)!.content).toEqual([]);
    const sticker = (file: string, thumbnail?: string) => ({ id: 1, type: 'message', ...at(0), from: 'Sam', from_id: 'user2', file, ...(thumbnail ? { thumbnail } : {}), media_type: 'sticker', mime_type: 'application/x-tgsticker', sticker_emoji: '🐱', text: '', text_entities: [] });
    const one = (m: Record<string, unknown>) => telegramMessages({ ...readTelegramExport({ ...group, messages: [m] })!.chats[0], folder: 'ex' }, 'user1', me)[0];
    expect(one(sticker('stickers/a.tgs', 'stickers/a.tgs_thumb.webp')).media).toMatchObject({ path: 'ex/stickers/a.tgs_thumb.webp', animation: 'ex/stickers/a.tgs' });
    const leftOut = '(File not included. Change data exporting settings to download.)';
    expect(one(sticker(leftOut, 'stickers/a.tgs_thumb.webp')).media).toEqual({ kind: 'photo', path: 'ex/stickers/a.tgs_thumb.webp', name: leftOut, mime: 'image/webp', look: 'sticker', emoji: '🐱' });
    expect(one(sticker(leftOut, leftOut)).content).toEqual([{ type: 'paragraph', content: [{ type: 'text', text: '🐱' }] }]);
  });

  it('sums up a chat', () => {
    expect(chatSummary(chat)).toEqual({ messages: 8, media: 4, from: 1_704_103_210_000, to: 1_704_103_280_000 });
  });
});

describe('textBlocks', () => {
  it('makes a paragraph of each line, and code and quotes blocks of their own', () => {
    expect(
      textBlocks(null, [
        { type: 'plain', text: 'Look:\n' },
        { type: 'pre', text: 'npm i', language: 'sh' },
        { type: 'plain', text: '\nthen ' },
        { type: 'text_link', text: 'docs', href: 'https://x.test' },
        { type: 'plain', text: ' and ' },
        { type: 'spoiler', text: 'secret' },
        { type: 'link', text: 'a.test' },
      ]),
    ).toEqual([
      { type: 'paragraph', content: [{ type: 'text', text: 'Look:' }] },
      { type: 'codeBlock', attrs: { language: 'sh' }, content: [{ type: 'text', text: 'npm i' }] },
      {
        type: 'paragraph',
        content: [
          { type: 'text', text: 'then ' },
          { type: 'text', text: 'docs', marks: [{ type: 'link', attrs: { href: 'https://x.test' } }] },
          { type: 'text', text: ' and ' },
          { type: 'text', text: 'secret', marks: [{ type: 'hidden' }] },
          { type: 'text', text: 'a.test', marks: [{ type: 'link', attrs: { href: 'https://a.test' } }] },
        ],
      },
    ]);
    expect(textBlocks('one\n\ntwo')).toEqual([{ type: 'paragraph', content: [{ type: 'text', text: 'one' }] }, { type: 'paragraph' }, { type: 'paragraph', content: [{ type: 'text', text: 'two' }] }]);
    expect(textBlocks('')).toEqual([]);

    // Blocks dangerous URI schemes (javascript:, data:) while preserving safe schemes.
    const links = textBlocks(null, [
      { type: 'text_link', text: 'xss', href: 'javascript:alert(1)' },
      { type: 'link', text: 'data:text/html,hi' },
      { type: 'text_link', text: 'tg', href: 'tg://resolve?domain=test' },
    ]);
    const nodes = links[0]?.content ?? [];
    expect(nodes[0]?.marks).toBeUndefined();
    expect(nodes[1]?.marks).toBeUndefined();
    expect(nodes[2]?.marks).toEqual([{ type: 'link', attrs: { href: 'tg://resolve?domain=test' } }]);
  });
});

describe('telegramMessages hardening', () => {
  it('caps reaction counts, rejects prototype keys, and skips out-of-range timestamps', () => {
    const msgs = telegramMessages(
      {
        id: 'c1',
        name: 'Chat',
        type: 'personal_chat',
        folder: '',
        messages: [
          { id: 1, type: 'message', date_unixtime: '999999999999999', from_id: 'u1', from: 'A', text: 'too far' },
          {
            id: 2,
            type: 'message',
            date_unixtime: '1700000000',
            from_id: 'u1',
            from: 'A',
            text: 'hi',
            reactions: [
              { emoji: '__proto__', count: 5 },
              { emoji: '👍', count: 50_000, recent: [] },
            ],
          },
        ],
      },
      undefined,
      { id: 'me', name: 'Me' },
    );
    expect(msgs).toHaveLength(1);
    expect(Object.hasOwn(msgs[0].reactions ?? {}, '__proto__')).toBe(false);
    expect(msgs[0].reactions?.['👍']?.length).toBe(500);
  });
});

describe('telegramCardId', () => {
  it('is the same for the same message in the same space, and a UUID', async () => {
    const a = await telegramCardId('v1', '4001', 3);
    expect(a).toBe(await telegramCardId('v1', '4001', 3));
    expect(a).not.toBe(await telegramCardId('v2', '4001', 3));
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });
});
