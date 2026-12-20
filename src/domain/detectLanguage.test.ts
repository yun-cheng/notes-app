import { describe, expect, it } from 'vitest';
import { detectScriptLanguage, inferSendLanguage } from './detectLanguage';
import type { NoteCard } from './types';

function note(id: string, text: string, opts: { authorId?: string; createdAt?: number; sentFrom?: string } = {}): NoteCard {
  return {
    id,
    vaultId: 'v1',
    type: 'note',
    title: '',
    content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] },
    tags: [],
    createdAt: opts.createdAt ?? 1000,
    updatedAt: opts.createdAt ?? 1000,
    deleted: false,
    seq: 1,
    ...(opts.authorId ? { author: { id: opts.authorId, name: opts.authorId } } : {}),
    ...(opts.sentFrom
      ? { sentTranslation: { from: opts.sentFrom, to: 'en', pieces: ['', 'translated'], source: `\n${text}` } }
      : {}),
  };
}

describe('detectScriptLanguage', () => {
  it('identifies distinctive non-Latin scripts and leaves plain Latin to model detection', () => {
    expect(detectScriptLanguage('おはようございます')).toBe('ja');
    expect(detectScriptLanguage('明日の会議は3時です')).toBe('ja');
    expect(detectScriptLanguage('안녕하세요 오늘 만나요')).toBe('ko');
    expect(detectScriptLanguage('明天几点开会？')).toBe('zh-Hans');
    expect(detectScriptLanguage('這件事情我們明天再說會比較好')).toBe('zh-Hant');
    expect(detectScriptLanguage('สวัสดีครับ เจอกันพรุ่งนี้')).toBe('th');
    expect(detectScriptLanguage('مرحبا كيف حالك')).toBe('ar');
    expect(detectScriptLanguage('नमस्ते कैसे हैं आप')).toBe('hi');
    expect(detectScriptLanguage('Привет как дела')).toBe('ru');
    expect(detectScriptLanguage('Привіт як справи і що нового')).toBe('uk');
    expect(detectScriptLanguage('Xin chào, hẹn gặp bạn ngày mai ở đâu')).toBe('vi');
    expect(detectScriptLanguage('Hello see you at 5pm https://example.com')).toBeNull();
  });
});

describe('inferSendLanguage', () => {
  it('infers the dominant language of other participants in the space', () => {
    const cards = [
      note('m1', 'おはようございます', { authorId: 'bob', createdAt: 1000 }),
      note('m2', '駅はどこですか', { authorId: 'bob', createdAt: 2000 }),
      note('m3', 'Sure, on my way', { authorId: 'me', createdAt: 3000 }),
    ];
    const res = inferSendLanguage({
      cards,
      accountId: 'me',
      readingTo: 'en',
      detectedFrom: () => undefined,
      fallback: 'zh-Hans',
    });
    expect(res).toEqual({ code: 'ja', inferred: true, source: 'chat' });
  });

  it('prioritizes the replied message language when replying in a multilingual chat', () => {
    const cards = [
      note('m1', 'おはようございます', { authorId: 'bob', createdAt: 1000 }),
      note('m2', '明日の会議です', { authorId: 'bob', createdAt: 2000 }),
      note('m3', '안녕하세요', { authorId: 'min', createdAt: 1500 }),
    ];
    const res = inferSendLanguage({
      cards,
      replyToId: 'm3',
      accountId: 'me',
      readingTo: 'en',
      detectedFrom: () => undefined,
      fallback: 'zh-Hans',
    });
    expect(res).toEqual({ code: 'ko', inferred: true, source: 'reply' });
  });

  it('uses cached LLM detections for Latin languages and skips the user’s reading language', () => {
    const cards = [
      note('m1', 'Bonjour tout le monde', { authorId: 'claire', createdAt: 1000 }),
      note('m2', 'On se retrouve à 17h', { authorId: 'claire', createdAt: 2000 }),
      note('m3', 'Sounds great', { authorId: 'dan', createdAt: 2500 }),
    ];
    const fromMap: Record<string, string> = { m1: 'fr', m2: 'fr-FR', m3: 'en' };
    const res = inferSendLanguage({
      cards,
      accountId: 'me',
      readingTo: 'en',
      detectedFrom: (id) => fromMap[id],
      fallback: 'zh-Hans',
    });
    expect(res).toEqual({ code: 'fr', inferred: true, source: 'chat' });
  });

  it('falls back gracefully when no foreign language has been detected yet', () => {
    const cards = [note('m1', 'Hello team', { authorId: 'bob', createdAt: 1000 })];
    const res = inferSendLanguage({
      cards,
      accountId: 'me',
      readingTo: 'en',
      detectedFrom: () => 'en',
      fallback: 'zh-Hans',
    });
    expect(res).toEqual({ code: 'zh-Hans', inferred: false, source: 'fallback' });
  });

  it('ignores viewOnce cards and stale sentTranslation / detectedFrom values after edits', () => {
    const edited = note('m-edit', 'Hello now in English', { authorId: 'bob', createdAt: 2000 });
    edited.sentTranslation = { from: 'fr', to: 'en', pieces: ['', 'Old'], source: '\nBonjour avant' };
    const secretViewOnce = note('m-vo', 'おはようございます', { authorId: 'bob', createdAt: 3000 });
    secretViewOnce.viewOnce = true;

    const res = inferSendLanguage({
      cards: [edited, secretViewOnce],
      accountId: 'me',
      readingTo: 'en',
      detectedFrom: (_id, source) => (source === '\nBonjour avant' ? 'fr' : undefined),
      fallback: 'zh-Hans',
    });
    expect(res).toEqual({ code: 'zh-Hans', inferred: false, source: 'fallback' });
  });
});
