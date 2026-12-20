import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SavedTranslation, TranslationStore } from '../storage/types';
import {
  deviceLanguage,
  forgetTranslations,
  googleSearchUrl,
  googleTranslateUrl,
  hasTranslatableText,
  hydrateSyncedTranslations,
  isKnownSameLanguage,
  keepTranslationsIn,
  sameLanguageCode,
  showTranslation,
  syncTranslationsFromServer,
  translateEntriesBatch,
  translateEntry,
  translatesOnDevice,
  translationEngineLabel,
  translationOf,
} from './translate';

const g = globalThis as Record<string, unknown>;
const stub = (detected: string, fail = false, ready = 'available') => {
  g.LanguageDetector = { create: async () => ({ detect: async () => [{ detectedLanguage: detected, confidence: 0.9 }] }) };
  g.Translator = {
    availability: async () => ready,
    create: async ({ targetLanguage }: { targetLanguage: string }) => ({
      translate: async (t: string) => {
        if (fail) throw new Error('no');
        return `${targetLanguage}: ${t}`;
      },
    }),
  };
};

/** The server, answering `/api/translate` with each piece named by the language asked for. */
const server = () => {
  const asked: { cardId: string; to: string; otherwise?: string }[] = [];
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    const body = JSON.parse(init.body as string) as { cardId: string; pieces: string[]; to: string; otherwise?: string };
    asked.push({ cardId: body.cardId, to: body.to, otherwise: body.otherwise });
    return Response.json({ kind: 'done', from: 'ja', to: body.to, pieces: body.pieces.map((p) => `server ${body.to}: ${p}`) });
  });
  return asked;
};

afterEach(() => {
  delete g.LanguageDetector;
  delete g.Translator;
  vi.unstubAllGlobals();
});

describe('translating', () => {
  it('names the device’s language as the translator does', () => {
    expect(deviceLanguage('en-US')).toBe('en');
    expect(deviceLanguage('zh-TW')).toBe('zh-Hant');
    expect(deviceLanguage('zh-CN')).toBe('zh');
    expect(deviceLanguage('ja')).toBe('ja');
  });

  it('opens Google with the words, cut to what an address carries', () => {
    expect(googleSearchUrl(' kintsugi bowl ')).toBe('https://www.google.com/search?q=kintsugi%20bowl');
    expect(googleTranslateUrl('水餃', 'zh-Hant')).toBe('https://translate.google.com/?sl=auto&tl=zh-TW&op=translate&text=%E6%B0%B4%E9%A4%83');
    expect(googleTranslateUrl('x'.repeat(9000), 'en').length).toBeLessThan(4200);
  });

  it('translates on the device into its language, or into English when it’s in that already', async () => {
    expect(translatesOnDevice()).toBe(false);
    expect(await translateEntry('a', ['Hi'])).toEqual({ kind: 'unavailable' });
    stub('ja');
    expect(translatesOnDevice()).toBe(true);
    const mine = deviceLanguage();
    expect(await translateEntry('a', ['こんにちは', ''])).toEqual({ kind: 'done', from: 'ja', to: mine === 'ja' ? 'en' : mine, via: 'device' });
    stub(mine);
    expect(await translateEntry('b', ['Hello'])).toEqual(mine === 'en' ? { kind: 'same', language: 'en' } : { kind: 'done', from: mine, to: 'en', via: 'device' });
    stub('ja', true);
    expect(await translateEntry('c', ['こんにちは'])).toEqual({ kind: 'failed' });
  });

  it('asks the server first, and the device where the server can’t', async () => {
    const asked = server();
    const mine = deviceLanguage();
    stub('ja');
    expect(await translateEntry('d', ['こんにちは'], { server: true })).toEqual({ kind: 'done', from: 'ja', to: mine, via: 'server' });
    expect(asked).toEqual([{ cardId: 'd', to: mine, otherwise: mine === 'en' ? undefined : 'en' }]);
    expect(translationOf('d')).toMatchObject({ pieces: [`server ${mine}: こんにちは`] });
    // Offline: the device does it.
    vi.stubGlobal('fetch', async () => {
      throw new TypeError('offline');
    });
    expect(await translateEntry('e', ['こんにちは'], { server: true })).toMatchObject({ kind: 'done', from: 'ja' });
    expect(translationOf('e')).toMatchObject({ pieces: [expect.stringMatching(/^(en|[a-z-]+): こんにちは$/)] });
  });

  it('says when the day’s translations are used up, unless the device can do it', async () => {
    vi.stubGlobal('fetch', async () => Response.json({ error: 'used up' }, { status: 429 }));
    expect(await translateEntry('f', ['こんにちは'], { server: true })).toEqual({ kind: 'limit' });
    stub('ja');
    expect(await translateEntry('g', ['こんにちは'], { server: true })).toMatchObject({ kind: 'done' });
    stub('ja', true);
    expect(await translateEntry('h', ['こんにちは'], { server: true })).toEqual({ kind: 'limit' });
  });

  it('keeps a translation after Show original, to show again without asking', async () => {
    stub('ja');
    await translateEntry('k', ['こんにちは']);
    expect(translationOf('k')).toMatchObject({ shown: true, from: 'ja' });
    showTranslation('k', false);
    expect(translationOf('k')).toMatchObject({ shown: false, pieces: [expect.stringContaining('こんにちは')] });
    showTranslation('k', true);
    expect(translationOf('k')).toMatchObject({ shown: true });
  });

  it('keeps translations durably on the device for the account until an entry is sealed', async () => {
    const rows = new Map<string, SavedTranslation>();
    const db: TranslationStore = {
      listTranslations: async () => [...rows.values()],
      putTranslation: async (t) => void rows.set(t.cardId, t),
      deleteTranslations: async (ids) => ids.forEach((id) => rows.delete(id)),
    };
    const old = { cardId: 'old', source: 'x', pieces: ['x'], from: 'ja', to: 'en', shown: true, savedAt: Date.now() - 100 * 86_400_000 };
    rows.set('old', old);
    await keepTranslationsIn(db);
    // Durable translations are kept beyond 90 days (not evicted like a short-lived cache).
    expect(translationOf('old')).toMatchObject({ pieces: ['x'], from: 'ja', to: 'en', saved: true });
    expect(rows.has('old')).toBe(true);

    stub('ja');
    await translateEntry('m', ['こんにちは'], { keep: true });
    await translateEntry('n', ['こんにちは']);
    expect([...rows.keys()].sort()).toEqual(['m', 'old']);
    showTranslation('m', false);
    await Promise.resolve();
    expect(rows.get('m')).toMatchObject({ shown: false, from: 'ja', source: 'こんにちは' });

    // Another account, then this one again: what was kept comes back as it was left, and only that.
    await keepTranslationsIn(null);
    expect(translationOf('m')).toBeUndefined();
    await keepTranslationsIn(db);
    expect(translationOf('m')).toMatchObject({ shown: false, saved: true });
    expect(translationOf('n')).toBeUndefined();

    forgetTranslations((id) => id === 'm' || id === 'old');
    await Promise.resolve();
    expect(translationOf('m')).toBeUndefined();
    expect(rows.size).toBe(0);
    await keepTranslationsIn(null);
  });

  it('hydrates synced D1 translations incrementally while preserving local Hide overrides', async () => {
    const rows = new Map<string, SavedTranslation>();
    const db: TranslationStore = {
      listTranslations: async () => [...rows.values()],
      putTranslation: async (t) => void rows.set(t.cardId, t),
      deleteTranslations: async (ids) => ids.forEach((id) => rows.delete(id)),
    };
    await keepTranslationsIn(db);
    const meta = new Map<string, unknown>();
    const metaStore = {
      getMeta: async (k: string) => meta.get(k),
      setMeta: async (k: string, v: unknown) => void meta.set(k, v),
    };

    vi.stubGlobal('fetch', async (url: string) => {
      expect(url).toContain('/api/translations');
      return Response.json({
        translations: [{ cardId: 'sync-1', source: 'おはよう', from: 'ja', to: 'en', pieces: ['Good morning'], updatedAt: 5000 }],
        next: 5000,
        more: false,
      });
    });

    const synced = await syncTranslationsFromServer(metaStore);
    expect(synced).toBe(1);
    expect(meta.get('translations:since')).toBe(5000);
    expect(translationOf('sync-1')).toMatchObject({ pieces: ['Good morning'], shown: true, auto: true, saved: true });

    // User hides this single card locally; re-hydrating the same translation from server keeps it hidden.
    showTranslation('sync-1', false);
    hydrateSyncedTranslations([{ cardId: 'sync-1', source: 'おはよう', from: 'ja', to: 'en', pieces: ['Good morning'], updatedAt: 6000 }]);
    expect(translationOf('sync-1')).toMatchObject({ shown: false });

    await keepTranslationsIn(null);
  });

  it('drops an in-flight translation if the account switches before it finishes', async () => {
    const rowsA = new Map<string, SavedTranslation>();
    const rowsB = new Map<string, SavedTranslation>();
    const makeDb = (rows: Map<string, SavedTranslation>): TranslationStore => ({
      listTranslations: async () => [...rows.values()],
      putTranslation: async (t) => void rows.set(t.cardId, t),
      deleteTranslations: async (ids) => ids.forEach((id) => rows.delete(id)),
    });
    const dbA = makeDb(rowsA);
    const dbB = makeDb(rowsB);
    await keepTranslationsIn(dbA);
    let release!: () => void;
    vi.stubGlobal('fetch', async () => {
      await new Promise<void>((r) => (release = r));
      return Response.json({ kind: 'done', from: 'ja', to: 'en', pieces: ['Secret from A'] });
    });
    const pending = translateEntry('card-a', ['秘密'], { server: true, keep: true });
    await keepTranslationsIn(dbB);
    release();
    await pending;
    expect(translationOf('card-a')).toBeUndefined();
    expect(rowsB.size).toBe(0);
    await keepTranslationsIn(null);
  });

  it('detects translatable text and compares Simplified vs Traditional Chinese distinctly', () => {
    expect(hasTranslatableText(['', '🎉🔥', '12345', 'https://example.com'])).toBe(false);
    expect(hasTranslatableText(['', 'こんにちは'])).toBe(true);
    expect(sameLanguageCode('en', 'en-US')).toBe(true);
    expect(sameLanguageCode('zh-Hans', 'zh-Hant')).toBe(false);
    expect(sameLanguageCode('zh-TW', 'zh-Hant')).toBe(true);
    expect(sameLanguageCode('zh-CN', 'zh-Hans')).toBe(true);
  });

  it('batch-translates entries, skips non-text and known same-language entries, and re-translates on target switch', async () => {
    const requests: { to: string; cardIds: string[] }[] = [];
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      const body = JSON.parse(init.body as string) as { to: string; items: { cardId: string; pieces: string[] }[] };
      requests.push({ to: body.to, cardIds: body.items.map((i) => i.cardId) });
      return Response.json({
        results: body.items.map((it) =>
          it.cardId === 'same-1'
            ? { cardId: it.cardId, kind: 'same', from: body.to }
            : { cardId: it.cardId, kind: 'done', from: 'ja', to: body.to, pieces: it.pieces.map((p) => (p ? `${body.to}:${p}` : '')) },
        ),
      });
    });

    const out1 = await translateEntriesBatch(
      [
        { cardId: 'b1', pieces: ['おはよう'] },
        { cardId: 'same-1', pieces: ['Already English'] },
        { cardId: 'emoji-1', pieces: ['🎉'] },
      ],
      { to: 'en', server: true },
    );
    expect(out1).toEqual({ kind: 'ok', translated: 1, same: 1 });
    expect(requests).toEqual([{ to: 'en', cardIds: ['b1', 'same-1'] }]);
    expect(translationOf('b1')).toMatchObject({ from: 'ja', to: 'en', pieces: ['en:おはよう'], shown: true });
    expect(isKnownSameLanguage('same-1', 'Already English', 'en')).toBe(true);

    // Repeating the same batch with same target sends zero network requests.
    const out2 = await translateEntriesBatch(
      [
        { cardId: 'b1', pieces: ['おはよう'] },
        { cardId: 'same-1', pieces: ['Already English'] },
      ],
      { to: 'en', server: true },
    );
    expect(out2).toEqual({ kind: 'ok', translated: 0, same: 0 });
    expect(requests).toHaveLength(1);

    // Switching target language to fr re-translates b1 into fr.
    const out3 = await translateEntriesBatch([{ cardId: 'b1', pieces: ['おはよう'] }], { to: 'fr', server: true });
    expect(out3).toEqual({ kind: 'ok', translated: 1, same: 0 });
    expect(translationOf('b1')).toMatchObject({ to: 'fr', pieces: ['fr:おはよう'] });
  });

  it('does not abort unrelated in-flight batch translations on a no-op forgetTranslations, and cleans up working state on a real lock', async () => {
    let release!: () => void;
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      const body = JSON.parse(init.body as string) as { to: string; items: { cardId: string; pieces: string[] }[] };
      await new Promise<void>((r) => (release = r));
      return Response.json({
        results: body.items.map((it) => ({ cardId: it.cardId, kind: 'done', from: 'ja', to: body.to, pieces: ['Translated'] })),
      });
    });

    // No-op forgetTranslations must NOT abort an unrelated unlocked batch translation.
    const pendingOk = translateEntriesBatch([{ cardId: 'open-1', pieces: ['こんにちは'] }], { to: 'en', server: true });
    forgetTranslations((id) => id === 'other-locked-card', true);
    release();
    expect(await pendingOk).toEqual({ kind: 'ok', translated: 1, same: 0 });
    expect(translationOf('open-1')).toMatchObject({ pieces: ['Translated'] });

    // Forgetting an in-flight card aborts the batch and restores any non-forgotten working state cleanly.
    const pendingAbort = translateEntriesBatch(
      [
        { cardId: 'priv-1', pieces: ['秘密'] },
        { cardId: 'open-2', pieces: ['世界'] },
      ],
      { to: 'en', server: true },
    );
    forgetTranslations((id) => id === 'priv-1', true);
    release();
    expect(await pendingAbort).toEqual({ kind: 'failed', translated: 0, same: 0 });
    expect(translationOf('priv-1')).toBeUndefined();
    expect(translationOf('open-2')).toBeUndefined();
  });

  it('tracks and persists which translation tool (server Gemma 4 vs browser on-device) produced each entry', async () => {
    expect(translationEngineLabel('server')).toBe('Gemma 4');
    expect(translationEngineLabel('device')).toBe('Browser (on-device)');
    expect(translationEngineLabel(undefined)).toBeUndefined();

    const saved = new Map<string, SavedTranslation>();
    const fakeStore: TranslationStore = {
      listTranslations: async () => [...saved.values()],
      putTranslation: async (t) => {
        saved.set(t.cardId, t);
      },
      deleteTranslations: async (ids) => {
        for (const id of ids) saved.delete(id);
      },
    };
    await keepTranslationsIn(fakeStore);

    // 1. Server single entry translation records via: 'server'.
    server();
    const serverRes = await translateEntry('eng-srv', ['こんにちは'], { server: true, keep: true, to: 'en' });
    expect(serverRes).toEqual({ kind: 'done', from: 'ja', to: 'en', via: 'server' });
    expect(translationOf('eng-srv')).toMatchObject({ via: 'server', from: 'ja', to: 'en' });
    expect(saved.get('eng-srv')?.via).toBe('server');

    // 2. Transient on-device fallback in a cloud-enabled space (`server: true`) stays in memory only (not saved to IndexedDB).
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 503 })));
    stub('ja');
    const deviceRes = await translateEntry('eng-dev', ['こんばんは'], { server: true, keep: true, to: 'en' });
    expect(deviceRes).toEqual({ kind: 'done', from: 'ja', to: 'en', via: 'device' });
    expect(translationOf('eng-dev')).toMatchObject({ via: 'device', from: 'ja', to: 'en', saved: false });
    expect(saved.has('eng-dev')).toBe(false);

    // Explicitly device-only (`server: false, keep: true`) still persists `via: 'device'` locally.
    const localOnlyRes = await translateEntry('eng-local', ['さようなら'], { server: false, keep: true, to: 'en' });
    expect(localOnlyRes).toEqual({ kind: 'done', from: 'ja', to: 'en', via: 'device' });
    expect(saved.get('eng-local')?.via).toBe('device');

    // 3. Reloading from local store preserves `via` for persisted entries and drops transient cloud fallback.
    await keepTranslationsIn(fakeStore);
    expect(translationOf('eng-srv')).toMatchObject({ via: 'server' });
    expect(translationOf('eng-local')).toMatchObject({ via: 'device' });
    expect(translationOf('eng-dev')).toBeUndefined();

    // 4. Durable D1 hydration always marks via: 'server' (backfilling legacy local entries without via).
    saved.set('eng-legacy', { cardId: 'eng-legacy', source: 'ありがとう', pieces: ['Thanks'], from: 'ja', to: 'en', shown: true, savedAt: 1 });
    await keepTranslationsIn(fakeStore);
    expect(translationOf('eng-legacy')).toMatchObject({ pieces: ['Thanks'] });
    expect((translationOf('eng-legacy') as { via?: string } | undefined)?.via).toBeUndefined();
    hydrateSyncedTranslations([{ cardId: 'eng-legacy', source: 'ありがとう', pieces: ['Thanks'], from: 'ja', to: 'en', updatedAt: 2 }]);
    expect(translationOf('eng-legacy')).toMatchObject({ via: 'server' });
    expect(saved.get('eng-legacy')?.via).toBe('server');

    // 5. Batch translation records via: 'server' on server success, keeps transient device fallback in memory only,
    //    and upgrades that in-memory device fallback to server Gemma 4 cleanly without flickering when `upgradeDevice: true`.
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          results: [{ cardId: 'eng-batch-srv', kind: 'done', from: 'ja', to: 'en', pieces: ['Batch server'] }],
        }),
      ),
    );
    expect(await translateEntriesBatch([{ cardId: 'eng-batch-srv', pieces: ['おはよう'] }], { to: 'en', server: true, keep: true })).toEqual({
      kind: 'ok',
      translated: 1,
      same: 0,
    });
    expect(translationOf('eng-batch-srv')).toMatchObject({ via: 'server', from: 'ja', to: 'en', saved: true });
    expect(saved.get('eng-batch-srv')?.via).toBe('server');

    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 503 })));
    stub('ja');
    expect(await translateEntriesBatch([{ cardId: 'eng-batch-dev', pieces: ['おやすみ'] }], { to: 'en', server: true, keep: true })).toEqual({
      kind: 'ok',
      translated: 1,
      same: 0,
    });
    expect(translationOf('eng-batch-dev')).toMatchObject({ via: 'device', from: 'ja', to: 'en', saved: false });
    expect(saved.has('eng-batch-dev')).toBe(false);

    // Reconnect upgrade: keeps existing device translation visible (not 'working') while upgrading to server Gemma 4.
    let releaseUpgrade!: () => void;
    vi.stubGlobal(
      'fetch',
      vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            releaseUpgrade = () =>
              resolve(
                Response.json({
                  results: [{ cardId: 'eng-batch-dev', kind: 'done', from: 'ja', to: 'en', pieces: ['Good night (Gemma 4)'] }],
                }),
              );
          }),
      ),
    );
    const upgrading = translateEntriesBatch([{ cardId: 'eng-batch-dev', pieces: ['おやすみ'] }], {
      to: 'en',
      server: true,
      keep: true,
      upgradeDevice: true,
    });
    expect(translationOf('eng-batch-dev')).toMatchObject({ via: 'device', pieces: ['en: おやすみ'] });
    releaseUpgrade();
    expect(await upgrading).toEqual({ kind: 'ok', translated: 1, same: 0 });
    expect(translationOf('eng-batch-dev')).toMatchObject({ via: 'server', pieces: ['Good night (Gemma 4)'], saved: true });
    expect(saved.get('eng-batch-dev')?.via).toBe('server');
  });

  it('wipes sameLanguageCache from IndexedDB, synthetic quote/reply IDs, and in-flight batches on forgetTranslations', async () => {
    const saved = new Map<string, SavedTranslation>();
    const deletedIds: string[] = [];
    const fakeStore: TranslationStore = {
      listTranslations: async () => [...saved.values()],
      putTranslation: async (t) => void saved.set(t.cardId, t),
      deleteTranslations: async (ids) => {
        for (const id of ids) {
          deletedIds.push(id);
          saved.delete(id);
        }
      },
    };
    await keepTranslationsIn(fakeStore);

    // Seed a saved same-language entry and a synthetic `:quote` translation for card `c-secret`.
    hydrateSyncedTranslations([
      { cardId: 'c-same', source: 'Secret English plaintext', from: 'en', to: 'en', pieces: [], updatedAt: 1 },
      { cardId: 'c-secret:quote', source: '秘密', from: 'ja', to: 'en', pieces: ['Secret'], updatedAt: 2 },
    ]);
    expect(saved.has('c-same')).toBe(true);
    expect(saved.has('c-secret:quote')).toBe(true);

    // Forgetting base IDs wipes BOTH the same-language IndexedDB row and synthetic `:quote` translation!
    forgetTranslations((id) => id === 'c-same' || id === 'c-secret', false);
    await Promise.resolve();
    expect(isKnownSameLanguage('c-same', 'Secret English plaintext', 'en')).toBe(false);
    expect(translationOf('c-secret:quote')).toBeUndefined();
    expect(saved.has('c-same')).toBe(false);
    expect(saved.has('c-secret:quote')).toBe(false);
    expect(deletedIds).toContain('c-same');
    expect(deletedIds).toContain('c-secret:quote');

    // In-flight batch aborted even when `includeMemory = false` (e.g. toggling cloud_translate off).
    let release!: () => void;
    vi.stubGlobal('fetch', async () => {
      await new Promise<void>((r) => (release = r));
      return Response.json({ results: [{ cardId: 'c-flight', kind: 'done', from: 'ja', to: 'en', pieces: ['Leaked'] }] });
    });
    const inflight = translateEntriesBatch([{ cardId: 'c-flight', pieces: ['秘密'] }], { to: 'en', server: true, keep: true });
    forgetTranslations((id) => id === 'c-flight', false);
    release();
    await inflight;
    expect(translationOf('c-flight')).toBeUndefined();
    expect(saved.has('c-flight')).toBe(false);
    await keepTranslationsIn(null);
  });

  it('prevents cross-account abortBatch leaks, preserves local language on global sync, destroys on-device handles, and releases working markers on signal abort', async () => {
    const makeDb = (): TranslationStore => ({
      listTranslations: async () => [],
      putTranslation: async () => undefined,
      deleteTranslations: async () => undefined,
    });
    const dbA = makeDb();
    const dbB = makeDb();

    // 1. Account A's in-flight batch must NEVER clobber Account B's active translation for the same cardId.
    await keepTranslationsIn(dbA);
    hydrateSyncedTranslations([{ cardId: 'shared-card', source: 'こんにちは', from: 'ja', to: 'en', pieces: ['Account A old'], updatedAt: 1 }]);
    let releaseA!: () => void;
    let releaseB!: () => void;
    let callNum = 0;
    vi.stubGlobal('fetch', async () => {
      const n = ++callNum;
      await new Promise<void>((r) => (n === 1 ? (releaseA = r) : (releaseB = r)));
      return Response.json({ results: [{ cardId: 'shared-card', kind: 'done', from: 'ja', to: 'fr', pieces: [n === 1 ? 'From A' : 'From B'] }] });
    });
    const batchA = translateEntriesBatch([{ cardId: 'shared-card', pieces: ['こんにちは'] }], { to: 'fr', server: true });
    await keepTranslationsIn(dbB);
    const batchB = translateEntriesBatch([{ cardId: 'shared-card', pieces: ['こんにちは'] }], { to: 'fr', server: true });
    releaseA();
    await batchA;
    // Account B's entry must still be 'working' (NOT overwritten with Account A's previous 'Account A old'!).
    expect(translationOf('shared-card')).toBe('working');
    releaseB();
    await batchB;
    expect(translationOf('shared-card')).toMatchObject({ pieces: ['From B'] });

    // 2. Global sync (`preserveOtherLang: true`) does not clobber local target language with another member's language.
    hydrateSyncedTranslations([{ cardId: 'shared-card', source: 'こんにちは', from: 'ja', to: 'de', pieces: ['German'], updatedAt: 2 }], { preserveOtherLang: true });
    expect(translationOf('shared-card')).toMatchObject({ to: 'fr', pieces: ['From B'] });

    // 3. Aborting a batch via AbortSignal immediately frees 'working' so a new target language runs without stranding cards.
    const ctrl = new AbortController();
    let releaseEn!: () => void;
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      const body = JSON.parse(init.body as string) as { to: string };
      if (body.to === 'en') await new Promise<void>((r) => (releaseEn = r));
      return Response.json({ results: [{ cardId: 'switch-1', kind: 'done', from: 'ja', to: body.to, pieces: [`${body.to}: ok`] }] });
    });
    const enBatch = translateEntriesBatch([{ cardId: 'switch-1', pieces: ['こんにちは'] }], { to: 'en', server: true, signal: ctrl.signal });
    expect(translationOf('switch-1')).toBe('working');
    ctrl.abort();
    expect(translationOf('switch-1')).toBeUndefined();
    const frBatch = translateEntriesBatch([{ cardId: 'switch-1', pieces: ['こんにちは'] }], { to: 'fr', server: true });
    releaseEn();
    await Promise.all([enBatch, frBatch]);
    expect(translationOf('switch-1')).toMatchObject({ to: 'fr', pieces: ['fr: ok'] });

    // 4. On-device translator destroys native handles and rejects 'und' instead of miscaching as English.
    const destroyDetector = vi.fn();
    const destroyTranslator = vi.fn();
    g.LanguageDetector = { create: async () => ({ detect: async () => [{ detectedLanguage: 'und', confidence: 0 }], destroy: destroyDetector }) };
    g.Translator = {
      availability: async () => 'available',
      create: async () => ({ translate: async (t: string) => t, destroy: destroyTranslator }),
    };
    expect(await translateEntry('und-1', ['???'])).toEqual({ kind: 'failed' });
    expect(destroyDetector).toHaveBeenCalledOnce();
    expect(isKnownSameLanguage('und-1', '???', 'en')).toBe(false);
    await keepTranslationsIn(null);
  });
});
