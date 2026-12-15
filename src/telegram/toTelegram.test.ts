import { describe, expect, it } from 'vitest';
import type { JSONNode } from '../domain/types';
import { myReactions, randomIdHex, telegramText } from './toTelegram';

const doc = (...content: JSONNode[]) => ({ type: 'note' as const, title: '', content: { type: 'doc', content } });
const p = (...content: JSONNode[]): JSONNode => ({ type: 'paragraph', content });
const t = (text: string, ...marks: JSONNode['marks'] & object): JSONNode => ({ type: 'text', text, ...(marks.length ? { marks } : {}) });

describe('telegramText', () => {
  it('writes a line a paragraph, with formatting as entities at UTF-16 offsets', () => {
    const out = telegramText(doc(p(t('Hi '), t('🎉 there', { type: 'bold' }), t(' you', { type: 'bold' }, { type: 'italic' })), p(), p(t('see '), t('this', { type: 'link', attrs: { href: 'https://x.org' } }))));
    expect(out.text).toBe('Hi 🎉 there you\n\nsee this');
    expect(out.entities).toEqual([
      { _: 'messageEntityBold', offset: 3, length: 12 },
      { _: 'messageEntityItalic', offset: 11, length: 4 },
      { _: 'messageEntityTextUrl', offset: 21, length: 4, url: 'https://x.org' },
    ]);
  });

  it('leaves a link that is its own words for Telegram to find, and hidden words as a spoiler', () => {
    const out = telegramText(doc(p(t('x.org', { type: 'link', attrs: { href: 'https://x.org' } }), t(' '), t('shh', { type: 'hidden' }))));
    expect(out.entities).toEqual([{ _: 'messageEntitySpoiler', offset: 6, length: 3 }]);
  });

  it('keeps code blocks and quotes as blocks, and writes lists out', () => {
    const out = telegramText(
      doc(
        { type: 'codeBlock', attrs: { language: 'js' }, content: [t('a()')] },
        { type: 'blockquote', content: [p(t('wise')), p(t('words'))] },
        { type: 'bulletList', content: [{ type: 'listItem', content: [p(t('eggs'))] }, { type: 'listItem', content: [p(t('milk'))] }] },
        { type: 'taskList', content: [{ type: 'taskItem', attrs: { checked: true }, content: [p(t('done'))] }] },
      ),
    );
    expect(out.text).toBe('a()\nwise\nwords\n• eggs\n• milk\n☑ done');
    expect(out.entities).toEqual([
      { _: 'messageEntityPre', offset: 0, length: 3, language: 'js' },
      { _: 'messageEntityBlockquote', offset: 4, length: 10 },
    ]);
  });

  it('sends a photo’s caption, not the photo or what stands in for one', () => {
    const out = telegramText(doc({ type: 'image', attrs: { photoId: 'p' } }, p(t('Lunch')), p(t('📎 Photo (in Telegram)'))));
    expect(out).toEqual({ text: 'Lunch', entities: [] });
  });

  it('writes a todo as its box and title', () => {
    expect(telegramText({ type: 'todo', title: 'Buy bread', status: 'done', content: { type: 'doc', content: [] } }).text).toBe('☑ Buy bread');
  });

  it('sends translated text on top with original quoted underneath when sentTranslation matches', () => {
    const out = telegramText({
      ...doc(p(t('明天'), t('三点', { type: 'bold' }), t('见'))),
      sentTranslation: {
        from: 'zh-Hans',
        to: 'en',
        source: '\n明天三点见',
        pieces: ['', 'See you tomorrow at 3'],
      },
    });
    expect(out.text).toBe('See you tomorrow at 3\n明天三点见');
    const shift = 'See you tomorrow at 3\n'.length;
    expect(out.entities).toEqual([
      { _: 'messageEntityBlockquote', offset: shift, length: '明天三点见'.length },
      { _: 'messageEntityBold', offset: shift + 2, length: 2 },
    ]);
  });

  it('ignores stale sentTranslation after the card text has been edited', () => {
    const out = telegramText({
      ...doc(p(t('改为四点见'))),
      sentTranslation: {
        from: 'zh-Hans',
        to: 'en',
        source: '\n明天三点见',
        pieces: ['', 'See you tomorrow at 3'],
      },
    });
    expect(out).toEqual({ text: '改为四点见', entities: [] });
  });

  it('falls back to translated text alone when combined bilingual output exceeds Telegram limit', () => {
    const longOrig = '你'.repeat(2500);
    const longTr = 'A'.repeat(2500);
    const out = telegramText({
      ...doc(p(t(longOrig))),
      sentTranslation: {
        from: 'zh-Hans',
        to: 'en',
        source: `\n${longOrig}`,
        pieces: ['', longTr],
      },
    });
    expect(out).toEqual({ text: longTr, entities: [] });
  });
});

describe('the rest', () => {
  it('lists one’s own reactions, and gives an entry the same random ID every time', () => {
    expect(myReactions({ '👍': ['u1', 'telegram:user2'], '🔥': ['telegram:user2'], '❤️': ['u1'] }, 'u1')).toEqual(['❤️', '👍'].sort());
    expect(randomIdHex('3f1c9d2a-0b4e-4c7a-9e21-77aa00bb11cc')).toBe('3f1c9d2a0b4e4c7a');
    expect(randomIdHex('demo-x')).toBe(randomIdHex('demo-x'));
    expect(randomIdHex('demo-x')).toHaveLength(16);
  });
});
