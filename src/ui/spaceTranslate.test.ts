import { describe, expect, it } from 'vitest';
import { matchesSkipLang, parseSkipLangsDraft, sameLanguageTag } from '../domain/translatePieces';
import { pickNextTranslateBatch, type PendingTranslateItem } from './spaceTranslate';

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
      ['far-unread', make('far-unread', 3000, { createdAt: 200, unread: true })],
      ['far-incoming', make('far-incoming', 3500, { createdAt: 300, incoming: true })],
      ['visible', make('visible', 200, { createdAt: 150 })],
    ]);

    const measure = (el: HTMLElement) => rects.get(el) ?? { top: 0, bottom: 50 };
    const batch = pickNextTranslateBatch(pending, { viewportHeight: 800, maxItems: 10, evictDistancePx: 1400, measure });
    expect(batch.map((x) => x.cardId)).toEqual(['visible', 'far-unread', 'far-incoming']);
    expect(pending.has('scrolled-past-read')).toBe(false);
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
});
