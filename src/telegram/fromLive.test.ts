import type { Message, MessageEntity } from '@mtcute/web';
import { describe, expect, it } from 'vitest';
import { readTelegramExport, telegramMessages } from '../domain/telegramImport';
import { exportChatId, exportEntities, exportMessage, MOST_LIVE_FILE_BYTES } from './fromLive';

const ann = { type: 'user', id: 11, displayName: 'Ann Lee', isBot: false } as const;
const sam = { type: 'user', id: 22, displayName: 'Sam', isBot: false } as const;
const entity = (kind: string, offset: number, length: number, more: Record<string, unknown> = {}) => ({ kind, offset, length, params: { kind, ...more } }) as unknown as MessageEntity;
const users = new Map<number, unknown>([[22, { _: 'user', firstName: 'Sam' }], [33, { _: 'user', firstName: 'Kim', lastName: 'Ng' }]]);
const message = (more: Record<string, unknown>) =>
  ({
    id: 5,
    date: new Date(1_796_879_206_000),
    isService: false,
    sender: ann,
    text: '',
    entities: [],
    media: null,
    replyToMessage: null,
    forward: null,
    editDate: null,
    hideEditMark: false,
    reactions: null,
    action: null,
    _peers: { user: (id: number) => users.get(id) ?? { _: 'userEmpty' } },
    ...more,
  }) as unknown as Message;

/** Read as an import reads it, with Sam the one linking. */
const read = (raw: Record<string, unknown>) => telegramMessages(readTelegramExport({ id: 1, name: 'Chat', type: 'personal_chat', messages: [raw] })!.chats[0], 'user22', { id: 'acct', name: 'You' })[0];

describe('exportChatId', () => {
  it('is a person’s own ID, and a group’s or channel’s without its mark', () => {
    expect(exportChatId(123)).toBe('123');
    expect(exportChatId(-456)).toBe('456');
    expect(exportChatId(-1_001_234_567_890)).toBe('1234567890');
  });
});

describe('exportEntities', () => {
  it('cuts words where a kind starts or ends, keeping every kind on each piece', () => {
    const text = 'big bold words';
    expect(exportEntities(text, [entity('bold', 0, 8), entity('italic', 4, 10)])).toEqual([
      { type: 'bold', text: 'big ' },
      { type: 'bold', types: ['bold', 'italic'], text: 'bold' },
      { type: 'italic', text: ' words' },
    ]);
  });

  it('makes a code block and a quote parts of their own, and a bare link a link', () => {
    const text = 'see x.test\nnpm i\nend';
    expect(exportEntities(text, [entity('url', 4, 6), entity('pre', 11, 5, { language: 'sh' })])).toEqual([
      { type: 'plain', text: 'see ' },
      { type: 'text_link', href: 'https://x.test', text: 'x.test' },
      { type: 'plain', text: '\n' },
      { type: 'pre', text: 'npm i', language: 'sh' },
      { type: 'plain', text: '\nend' },
    ]);
  });
});

describe('exportMessage', () => {
  it('reads as an import reads it: words with both looks, a reply, a forward, an edit and reactions', () => {
    const { raw, file } = exportMessage(
      message({
        text: 'hi there',
        entities: [entity('bold', 0, 8), entity('italic', 3, 5)],
        replyToMessage: { id: 4, origin: 'same_chat' },
        forward: { sender: { displayName: 'Park news' } },
        editDate: new Date(1_796_879_266_000),
        reactions: { reactions: [{ emoji: '👍', isPaid: false, count: 3 }], recentReactions: [{ emoji: '👍', peer: sam }] },
      }),
    );
    expect(file).toBeUndefined();
    const m = read(raw);
    expect(m).toMatchObject({ id: 5, at: 1_796_879_206_000, author: { id: 'telegram:user11', name: 'Ann Lee' }, replyTo: 4, forwardedFrom: 'Park news', editedAt: 1_796_879_266_000 });
    expect(m.content).toEqual([{ type: 'paragraph', content: [{ type: 'text', text: 'hi ', marks: [{ type: 'bold' }] }, { type: 'text', text: 'there', marks: [{ type: 'bold' }, { type: 'italic' }] }] }]);
    expect(m.reactions).toEqual({ '👍': ['acct', 'telegram:someone-1', 'telegram:someone-2'] });
  });

  it('puts the linking person’s own messages as theirs', () => {
    expect(read(exportMessage(message({ sender: sam, text: 'mine' })).raw).author).toEqual({ id: 'acct', name: 'You' });
  });

  it('names a photo, a voice message, a round video and a sticker as the export does, with where to fetch each', () => {
    const photo = { type: 'photo', width: 800, height: 600 };
    const one = exportMessage(message({ media: photo }));
    expect(one.file).toEqual({ path: 'tg/5/photo.jpg', location: photo });
    expect(read(one.raw).media).toMatchObject({ kind: 'photo', path: 'tg/5/photo.jpg' });

    const doc = (type: string, more: Record<string, unknown>) => ({ type, fileName: null, raw: { size: 1000 }, ...more });
    const voice = exportMessage(message({ media: doc('voice', { mimeType: 'audio/ogg', duration: 3.4 }) }));
    expect(read(voice.raw).media).toMatchObject({ kind: 'voice', path: 'tg/5/Voice message.ogg', duration: 3 });
    const round = exportMessage(message({ media: doc('video', { mimeType: 'video/mp4', duration: 9, isRound: true, isAnimation: false, isLegacyGif: false }) }));
    expect(read(round.raw).media).toMatchObject({ kind: 'video', look: 'round' });
    const sticker = exportMessage(message({ media: doc('sticker', { mimeType: 'application/x-tgsticker', emoji: '🐱' }) }));
    expect(read(sticker.raw).media).toMatchObject({ look: 'sticker', animation: 'tg/5/sticker.tgs', emoji: '🐱' });
  });

  it('keeps a photo’s and a video’s shape, and Telegram’s tiny picture of one, to stand in until it comes', () => {
    const stripped = { _: 'photoStrippedSize', type: 'i', bytes: new Uint8Array([1, 30, 40, 0xab, 0xcd]) };
    const photo = { type: 'photo', width: 1280, height: 960, getThumbnail: (t: string) => (t === 'i' ? { raw: stripped } : null) };
    const media = read(exportMessage(message({ media: photo })).raw).media!;
    expect(media).toMatchObject({ width: 1280, height: 960 });
    const jpeg = atob(media.thumb!.replace('data:image/jpeg;base64,', ''));
    expect([jpeg.charCodeAt(0), jpeg.charCodeAt(1)]).toEqual([0xff, 0xd8]);
    const video = { type: 'video', fileName: null, raw: { size: 1000 }, mimeType: 'video/mp4', duration: 4, isRound: false, isAnimation: false, isLegacyGif: false, width: 720, height: 1280, getThumbnail: () => null };
    expect(read(exportMessage(message({ media: video })).raw).media).toMatchObject({ kind: 'video', width: 720, height: 1280 });
    expect(read(exportMessage(message({ media: video })).raw).media).not.toHaveProperty('thumb');
  });

  it('leaves a file too big to bring named, not fetched', () => {
    const big = exportMessage(message({ media: { type: 'document', fileName: 'film.mkv', mimeType: 'video/x-matroska', raw: { size: MOST_LIVE_FILE_BYTES + 1 } } }));
    expect(big.file).toBeUndefined();
    expect(read(big.raw)).toMatchObject({ missing: 'film.mkv' });
  });

  it('keeps a place and a poll', () => {
    const venue = exportMessage(message({ media: { type: 'venue', location: { latitude: 47.5, longitude: 8.5 }, title: 'Trailhead', address: 'Hill road' } }));
    expect(read(venue.raw).location).toEqual({ lat: 47.5, lng: 8.5, label: 'Trailhead, Hill road' });
    const poll = exportMessage(message({ media: { type: 'poll', question: 'Lunch?', isClosed: false, voters: 3, answers: [{ text: 'Yes', voters: 2 }, { text: 'No', voters: 1 }] } }));
    expect(read(poll.raw).content.map((b) => b.content?.map((t) => t.text).join(''))).toEqual(['📊 Lunch?', '• Yes — 2 votes', '• No — 1 vote']);
  });

  it('makes lines of what happened in the chat, naming who', () => {
    const line = (action: Record<string, unknown>, more: Record<string, unknown> = {}) => read(exportMessage(message({ isService: true, action, ...more })).raw)?.content[0].content?.[0].text;
    expect(line({ type: 'users_added', users: [22, 33] })).toBe('Ann Lee added Sam and Kim Ng');
    expect(line({ type: 'title_changed', title: 'Hikers' })).toBe('Ann Lee changed the group name to “Hikers”');
    expect(line({ type: 'call', duration: 0, reason: { _: 'phoneCallDiscardReasonMissed' } })).toBe('📞 Missed call from Ann Lee');
    expect(read(exportMessage(message({ isService: true, action: { type: 'call', duration: 95, isVideo: true, reason: { _: 'phoneCallDiscardReasonHangup' } } })).raw)).toMatchObject({
      call: { kind: 'video', outcome: 'answered', duration: 95 },
    });
    expect(read(exportMessage(message({ isService: true, action: { type: 'group_call_ended', duration: 420 } })).raw)).toMatchObject({
      call: { kind: 'video', group: true, outcome: 'answered', duration: 420 },
    });
    expect(read(exportMessage(message({ isService: true, action: { type: 'message_pinned' }, replyToMessage: { id: 3, origin: 'same_chat' } })).raw)).toMatchObject({ service: true, pins: 3 });
    expect(line({ type: 'no_such_thing' })).toBeUndefined();
  });

  it('never downloads view-once (ttlSeconds) media, propagates message ttlPeriod, and rejects >25MB or 0-byte non-video files', () => {
    const viewOncePhoto = exportMessage(message({ media: { type: 'photo', width: 800, height: 600, ttlSeconds: 10 }, text: 'peek' }));
    expect(viewOncePhoto.file).toBeUndefined();
    expect(read(viewOncePhoto.raw)).toMatchObject({ viewOnce: true, missing: 'Photo' });

    const viewOnceRawDoc = exportMessage(
      message({
        media: { type: 'document', fileName: 'secret.bin', mimeType: 'application/octet-stream', raw: { size: 123 } },
        raw: { media: { ttlSeconds: 5 } },
      }),
    );
    expect(viewOnceRawDoc.file).toBeUndefined();
    expect(read(viewOnceRawDoc.raw)).toMatchObject({ viewOnce: true, missing: 'Media' });

    const expiring = exportMessage(message({ text: 'burn me', ttlPeriod: 60 }));
    expect(read(expiring.raw)).toMatchObject({ expiresAt: 1_796_879_206_000 + 60_000 });

    const over25MbDoc = exportMessage(message({ media: { type: 'document', fileName: 'deck.pdf', mimeType: 'application/pdf', raw: { size: 30 * 1024 * 1024 } } }));
    expect(over25MbDoc.file).toBeUndefined();
    expect(read(over25MbDoc.raw)).toMatchObject({ missing: 'deck.pdf', missingReason: 'over 25 MB, in Telegram' });

    const zeroByteDoc = exportMessage(message({ media: { type: 'document', fileName: 'empty.txt', mimeType: 'text/plain', raw: { size: 0 } } }));
    expect(zeroByteDoc.file).toBeUndefined();
    expect(read(zeroByteDoc.raw)).toMatchObject({ missing: 'empty.txt', missingReason: 'empty file, in Telegram' });
  });

  it('falls back safely when mtcute sender, forward, or reaction peer getters throw on missing _peers entries', () => {
    const broken = message({
      text: 'still readable',
      reactions: {
        reactions: [{ emoji: '🔥', isPaid: false, count: 1 }],
        recentReactions: [
          {
            emoji: '🔥',
            get peer() {
              throw new Error('Peer not in _peers');
            },
          },
        ],
      },
    });
    Object.defineProperty(broken, 'sender', {
      get() {
        throw new Error('Sender missing');
      },
    });
    Object.defineProperty(broken, 'forward', {
      get() {
        return {
          get sender() {
            throw new Error('Forward sender missing');
          },
        };
      },
    });
    const { raw } = exportMessage(broken);
    const parsed = read(raw);
    expect(parsed.author).toEqual({ id: 'telegram:unknown', name: 'Deleted Account' });
    expect(parsed.content[0].content?.[0].text).toBe('still readable');
    expect(parsed.reactions).toEqual({ '🔥': ['telegram:someone-0'] });
  });
});
