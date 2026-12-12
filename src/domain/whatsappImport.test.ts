import { describe, expect, it } from 'vitest';
import {
  classifyWhatsAppMedia,
  inferWhatsAppChatName,
  parseWhatsAppChat,
  whatsappAuthor,
  whatsappCardId,
} from './whatsappImport';

describe('whatsappImport', () => {
  it('parses iOS exports with multi-line messages, attachments, edits, locations, and skips encryption/deleted notices', () => {
    const sample = [
      '\ufeff\u200e[12/31/25, 10:30:15\u202fPM] Messages and calls are end-to-end encrypted.',
      '[12/31/25, 10:31:00\u202fPM] Alice: Happy New Year!',
      'Second line of the message',
      '[12/31/25, 10:32:10\u202fPM] Bob: \u200e<attached: 00000012-PHOTO-2025-12-31.jpg>',
      'Fireworks from the roof',
      '[12/31/25, 10:33:00\u202fPM] Alice: Typo fixed <This message was edited>',
      '[12/31/25, 10:34:00\u202fPM] Bob: You deleted this message',
      '[12/31/25, 10:35:00\u202fPM] Alice: location: https://maps.google.com/?q=37.7749,-122.4194',
    ].join('\n');

    const parsed = parseWhatsAppChat(sample, inferWhatsAppChatName('WhatsApp Chat with Alice.zip'));
    expect(parsed.name).toBe('Alice');
    expect(parsed.personal).toBe(true);
    expect(parsed.mediaCount).toBe(1);
    expect(parsed.messages).toHaveLength(4);

    expect(parsed.messages[0]).toMatchObject({
      sender: 'Alice',
      text: 'Happy New Year!\nSecond line of the message',
    });
    expect(new Date(parsed.messages[0].at).getFullYear()).toBe(2025);
    expect(new Date(parsed.messages[0].at).getMonth()).toBe(11);
    expect(new Date(parsed.messages[0].at).getDate()).toBe(31);
    expect(new Date(parsed.messages[0].at).getHours()).toBe(22);

    expect(parsed.messages[1]).toMatchObject({
      sender: 'Bob',
      text: 'Fireworks from the roof',
      attachment: { filename: '00000012-PHOTO-2025-12-31.jpg', kind: 'photo' },
    });
    expect(parsed.messages[2]).toMatchObject({
      sender: 'Alice',
      text: 'Typo fixed',
      edited: true,
    });
    expect(parsed.messages[3]).toMatchObject({
      sender: 'Alice',
      text: '',
      location: { lat: 37.7749, lng: -122.4194 },
    });
  });

  it('parses Android DMY exports, group chats, voice notes, stickers, and service lines', () => {
    const sample = [
      '25/12/2025, 09:15 - Alice created group "Family Trip"',
      '25/12/2025, 09:16 - Alice: PTT-20251225-WA0001.opus (file attached)',
      '25/12/2025, 09:17 - Bob: STK-20251225-WA0002.webp (file attached)',
      '25/12/2025, 09:18 - Carol: See you there!',
    ].join('\n');

    const parsed = parseWhatsAppChat(sample, inferWhatsAppChatName('WhatsApp Chat - Family Trip.txt'));
    expect(parsed.name).toBe('Family Trip');
    expect(parsed.personal).toBe(false);
    expect(parsed.senders.map((s) => s.name)).toEqual(['Alice', 'Bob', 'Carol']);
    expect(parsed.messages[0]).toMatchObject({ service: true, sender: null, text: 'Alice created group "Family Trip"' });
    expect(parsed.messages[1].attachment).toEqual({ filename: 'PTT-20251225-WA0001.opus', kind: 'audio' });
    expect(parsed.messages[2].attachment).toEqual({ filename: 'STK-20251225-WA0002.webp', kind: 'sticker' });
    expect(new Date(parsed.messages[1].at).getDate()).toBe(25);
    expect(new Date(parsed.messages[1].at).getMonth()).toBe(11);
  });

  it('generates stable deduplication IDs and maps authors cleanly', async () => {
    const msg = { at: 1700000000000, sender: 'Alice', text: 'hello' };
    const id1 = await whatsappCardId('v1', 'wa:alice', msg, 0);
    const id2 = await whatsappCardId('v1', 'wa:alice', msg, 0);
    const id3 = await whatsappCardId('v1', 'wa:alice', msg, 1);
    expect(id1).toBe(id2);
    expect(id1).not.toBe(id3);
    expect(id1.startsWith('wa-')).toBe(true);

    const me = { id: 'u-1', name: 'Me' };
    expect(whatsappAuthor('Alice', 'Alice', me)).toEqual(me);
    expect(whatsappAuthor('Bob', 'Alice', me).id).toMatch(/^wa:bob-[0-9a-f]{8}$/);
    // Non-Latin senders get distinct deterministic IDs instead of colliding on `wa:member`.
    expect(whatsappAuthor('小明', 'Alice', me).id).not.toBe(whatsappAuthor('小红', 'Alice', me).id);
    expect(classifyWhatsAppMedia('doc.pdf')).toBe('file');
    expect(classifyWhatsAppMedia('clip.mp4')).toBe('video');
    expect(classifyWhatsAppMedia('memo.3gp', 'audio/3gpp')).toBe('audio');

    // LatAm spaced AM/PM (`p. m.`) parses cleanly.
    const es = parseWhatsAppChat('[14/03/2026, 10:30 p.\u00a0m.] Ana: ¡Hola!');
    expect(es.messages).toHaveLength(1);
    expect(new Date(es.messages[0].at).getHours()).toBe(22);
  });
});
