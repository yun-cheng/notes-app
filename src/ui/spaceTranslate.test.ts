import { describe, expect, it } from 'vitest';
import { matchesSkipLang, parseSkipLangsDraft, sameLanguageTag, validSentTranslation } from '../domain/translatePieces';
import { resolveSidebarPreview } from './FilterPanel';
import { parseSpaceTranslate, pickNextTranslateBatch, resolveTranslatedCardSnippet, SEND_LANG_AUTO, type PendingTranslateItem } from './spaceTranslate';
import { languageOptionLabel } from './translate';

function fakeEl(connected = true): HTMLElement {
  return { isConnected: connected } as unknown as HTMLElement;
}

function item(
  cardId: string,
  opts: Partial<PendingTranslateItem> = {},
): PendingTranslateItem {
  return {
    cardId,
    pieces: ['hello'],
    createdAt: 1000,
    unread: false,
    incoming: false,
    el: fakeEl(true),
    ...opts,
  };
}

describe('pickNextTranslateBatch priority ordering', () => {
  it('prioritizes live incoming > viewport unread > viewport read > offscreen unread (reading order) > near-viewport buffer', () => {
    const rects = new Map<HTMLElement, { top: number; bottom: number }>();
    const make = (cardId: string, top: number, opts: Partial<PendingTranslateItem> = {}) => {
      const el = fakeEl(true);
      rects.set(el, { top, bottom: top + 60 });
      return item(cardId, { el, ...opts });
    };

    const list = [
      make('buffer-far', -450, { createdAt: 100 }),
      make('buffer-near', -80, { createdAt: 200 }),
      make('vp-read-bottom', 500, { createdAt: 300 }),
      make('vp-read-top', 100, { createdAt: 400 }),
      make('vp-unread-2', 350, { createdAt: 500, unread: true }),
      make('vp-unread-1', 220, { createdAt: 450, unread: true }),
      make('offscreen-unread-2', 1100, { createdAt: 650, unread: true }),
      make('offscreen-unread-1', 900, { createdAt: 600, unread: true }),
      make('live-incoming', 1200, { createdAt: 900, incoming: true }),
    ];

    const pending = new Map(list.map((x) => [x.cardId, x]));
    const measure = (el: HTMLElement) => rects.get(el) ?? { top: 0, bottom: 50 };

    // Batch 1 (maxItems = 3): live-incoming (Tier 0), vp-unread-1, vp-unread-2 (Tier 1 unread)
    const b1 = pickNextTranslateBatch(pending, { viewportHeight: 800, maxItems: 3, measure });
    expect(b1.map((x) => x.cardId)).toEqual(['vp-unread-1', 'vp-unread-2', 'live-incoming']); // sorted chronologically for LLM context

    // Batch 2 (maxItems = 2): vp-read-top, vp-read-bottom (Tier 1 read)
    const b2 = pickNextTranslateBatch(pending, { viewportHeight: 800, maxItems: 2, measure });
    expect(b2.map((x) => x.cardId)).toEqual(['vp-read-bottom', 'vp-read-top']); // createdAt 300, 400

    // Batch 3 (maxItems = 2): offscreen-unread-1, offscreen-unread-2 (Tier 2 unread in reading order)
    const b3 = pickNextTranslateBatch(pending, { viewportHeight: 800, maxItems: 2, measure });
    expect(b3.map((x) => x.cardId)).toEqual(['offscreen-unread-1', 'offscreen-unread-2']);

    // Batch 4 (maxItems = 1): buffer-near beats buffer-far (Tier 3 closest to viewport edge)
    const b4 = pickNextTranslateBatch(pending, { viewportHeight: 800, maxItems: 1, measure });
    expect(b4.map((x) => x.cardId)).toEqual(['buffer-near']);

    const b5 = pickNextTranslateBatch(pending, { viewportHeight: 800, maxItems: 1, measure });
    expect(b5.map((x) => x.cardId)).toEqual(['buffer-far']);
    expect(pending.size).toBe(0);
  });

  it('evicts far-off-screen read items scrolled past while preserving unread and live incoming items', () => {
    const rects = new Map<HTMLElement, { top: number; bottom: number }>();
    const make = (cardId: string, top: number, opts: Partial<PendingTranslateItem> = {}) => {
      const el = fakeEl(true);
      rects.set(el, { top, bottom: top + 50 });
      return item(cardId, { el, ...opts });
    };

    const pending = new Map([
      ['scrolled-past-read', make('scrolled-past-read', -2500, { createdAt: 100 })],
      ['force-all-old', make('force-all-old', -3000, { createdAt: 50, forceAll: true })],
      ['far-unread', make('far-unread', 3000, { createdAt: 200, unread: true })],
      ['far-incoming', make('far-incoming', 3500, { createdAt: 300, incoming: true })],
      ['visible', make('visible', 200, { createdAt: 150 })],
    ]);

    const measure = (el: HTMLElement) => rects.get(el) ?? { top: 0, bottom: 50 };
    const batch = pickNextTranslateBatch(pending, { viewportHeight: 800, maxItems: 3, evictDistancePx: 1400, measure });
    expect(batch.map((x) => x.cardId)).toEqual(['visible', 'far-unread', 'far-incoming']);
    expect(pending.has('scrolled-past-read')).toBe(false);
    // Explicitly queued "Translate all" items stay in the queue for the next batch instead of being evicted.
    expect(pending.has('force-all-old')).toBe(true);
    const nextBatch = pickNextTranslateBatch(pending, { viewportHeight: 800, maxItems: 3, evictDistancePx: 1400, measure });
    expect(nextBatch.map((x) => x.cardId)).toEqual(['force-all-old']);
  });
});

describe('resolveSidebarPreview', () => {
  it('shows translated sidebar preview with sender prefix, honoring space toggle, skipLangs, and manual override', () => {
    const pieces = ['', '明日の会議は3時です'];
    const autoTr = {
      source: '\n明日の会議は3時です',
      pieces: ['', 'Tomorrow’s meeting is at 3'],
      from: 'ja',
      to: 'en',
      shown: true,
      saved: true,
      auto: true,
    };

    // Space translation ON → translated preview preserving group sender prefix.
    expect(
      resolveSidebarPreview({
        fallback: 'Mia: 明日の会議は3時です',
        senderPrefix: 'Mia',
        pieces,
        translation: autoTr,
        enabled: true,
        to: 'en',
        skipLangs: [],
      }),
    ).toBe('Mia: Tomorrow’s meeting is at 3');

    // Space translation OFF → auto-translation hides and restores original.
    expect(
      resolveSidebarPreview({
        fallback: 'Mia: 明日の会議は3時です',
        senderPrefix: 'Mia',
        pieces,
        translation: autoTr,
        enabled: false,
        to: 'en',
        skipLangs: [],
      }),
    ).toBe('Mia: 明日の会議は3時です');

    // Skipped language hides auto-translation in sidebar too.
    expect(
      resolveSidebarPreview({
        fallback: 'Mia: 明日の会議は3時です',
        senderPrefix: 'Mia',
        pieces,
        translation: autoTr,
        enabled: true,
        to: 'en',
        skipLangs: ['ja'],
      }),
    ).toBe('Mia: 明日の会議は3時です');

    // Manual override (auto: false) stays visible even if language is in skipLangs.
    expect(
      resolveSidebarPreview({
        fallback: 'Mia: 明日の会議は3時です',
        senderPrefix: 'Mia',
        pieces,
        translation: { ...autoTr, auto: false },
        enabled: true,
        to: 'en',
        skipLangs: ['ja'],
      }),
    ).toBe('Mia: Tomorrow’s meeting is at 3');
  });
});

describe('Do-Not-Translate language helpers', () => {
  it('parses, deduplicates, and matches languages while keeping zh-Hans and zh-Hant distinct', () => {
    const parsed = parseSkipLangsDraft(JSON.stringify({ skipLangs: ['zh-Hans', 'zh-CN', 'en-US', 'invalid!', 'zh-Hant'] }));
    expect(parsed).toEqual(['zh-Hans', 'en-US', 'zh-Hant']);

    expect(sameLanguageTag('zh-CN', 'zh-Hans')).toBe(true);
    expect(sameLanguageTag('zh-TW', 'zh-Hant')).toBe(true);
    expect(sameLanguageTag('zh-Hans', 'zh-Hant')).toBe(false);
    expect(matchesSkipLang('en', ['en-US'])).toBe(true);
    expect(matchesSkipLang('ja', ['zh-Hans', 'en'])).toBe(false);
    expect(matchesSkipLang('zh-TW', ['zh-Hans'])).toBe(false);
    expect(matchesSkipLang('zh-TW', ['zh-Hant'])).toBe(true);
  });

  it('defaults sendTo to auto and renders language options in the user UI language', () => {
    expect(parseSpaceTranslate(undefined).sendTo).toBe(SEND_LANG_AUTO);
    expect(parseSpaceTranslate({ enabled: true, to: 'en', sendTo: 'ja' }).sendTo).toBe('ja');
    expect(parseSpaceTranslate({ enabled: true, to: 'en', sendTo: 'auto' }).sendTo).toBe(SEND_LANG_AUTO);

    expect(languageOptionLabel('en', 'en-US')).toBe('English');
    expect(languageOptionLabel('ja', 'en-US')).toBe('Japanese · 日本語');
    expect(languageOptionLabel('th', 'en-US')).toBe('Thai · ไทย');
    expect(languageOptionLabel('zh-Hans', 'zh-CN')).toBe('简体中文');

    // validSentTranslation rejects stale, malformed, or same-language payloads cleanly.
    expect(
      validSentTranslation({ from: 'ja', to: 'en', source: '\nこんにちは', pieces: ['', 'Hello'] }, ['', 'こんにちは']),
    ).toEqual({ from: 'ja', to: 'en', source: '\nこんにちは', pieces: ['', 'Hello'] });
    expect(
      validSentTranslation({ from: 'ja', to: 'en', source: '\nold', pieces: ['', 'Hello'] }, ['', 'こんにちは']),
    ).toBeNull();
    expect(
      validSentTranslation({ from: 'en', to: 'en-US', source: '\nHello', pieces: ['', 'Hi'] }, ['', 'Hello']),
    ).toBeNull();
    expect(
      validSentTranslation({ from: 'ja', to: 'en', source: '\nこんにちは', pieces: ['', 123 as unknown as string] }, ['', 'こんにちは']),
    ).toBeNull();
  });

  it('resolves translated snippets for quoted replies and pinned banners from cache or sentTranslation', () => {
    const pieces = ['', '明日の会議は3時です'];
    const tr = {
      source: '\n明日の会議は3時です',
      pieces: ['', 'Tomorrow’s meeting is at 3'],
      from: 'ja',
      to: 'en',
      shown: true,
      saved: true,
      auto: true,
    };
    expect(
      resolveTranslatedCardSnippet({ pieces, translation: tr, enabled: true, to: 'en', skipLangs: [], fallback: '明日の会議は3時です' }),
    ).toBe('Tomorrow’s meeting is at 3');
    // Respects Show original (shown: false), Do-Not-Translate, and space-off.
    expect(
      resolveTranslatedCardSnippet({ pieces, translation: { ...tr, shown: false }, enabled: true, to: 'en', skipLangs: [], fallback: '明日の会議は3時です' }),
    ).toBe('明日の会議は3時です');
    expect(
      resolveTranslatedCardSnippet({ pieces, translation: tr, enabled: true, to: 'en', skipLangs: ['ja'], fallback: '明日の会議は3時です' }),
    ).toBe('明日の会議は3時です');
    expect(
      resolveTranslatedCardSnippet({ pieces, translation: tr, enabled: false, to: 'en', skipLangs: [], fallback: '明日の会議は3時です' }),
    ).toBe('明日の会議は3時です');
    // Falls back to card.sentTranslation when space translation is off or matches target.
    const cardWithSent = {
      id: 'c1',
      vaultId: 'v1',
      type: 'note' as const,
      title: '',
      content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: '了解' }] }] },
      tags: [],
      createdAt: 1,
      updatedAt: 1,
      deleted: false,
      seq: 1,
      sentTranslation: { from: 'ja', to: 'en', source: '\n了解', pieces: ['', 'Understood'] },
    };
    expect(
      resolveTranslatedCardSnippet({ card: cardWithSent, pieces: ['', '了解'], translation: undefined, enabled: false, to: 'en', skipLangs: [], fallback: '了解' }),
    ).toBe('Understood');
  });
});
