import { useSyncExternalStore } from 'react';
import { matchesSkipLang } from '../domain/translatePieces';
import type { TranslationEngine, TranslationStore } from '../storage/types';
export type { TranslationEngine };
import { fetchTranslateUsage, fetchTranslations, translateBatchOnServer, translateOnServer, translateTextOnServer } from '../sync/http';
import type { SyncedTranslation, TranslateUsage } from '../sync/protocol';

/**
 * Translating an entry's words, shown in its bubble. The server translates it (server/translate.ts), with a model
 * that reads a whole note better than a browser's, except for an entry in an encrypted vault, whose words never go
 * there. Where the server can't (offline, or this account's translations for the day are used up), the browser
 * does it on the device if it can (Chrome's built-in Translator and LanguageDetector), and the text never leaves
 * it. When neither can, Google Translate opens in a new tab with the text, which then goes to Google: the menu
 * says so ("with Google").
 */

interface Detector {
  detect(text: string): Promise<{ detectedLanguage: string; confidence: number }[]>;
  destroy?: () => void;
}
interface TranslatorInstance {
  translate(text: string): Promise<string>;
  destroy?: () => void;
}
interface TranslatorApi {
  availability(o: { sourceLanguage: string; targetLanguage: string }): Promise<'unavailable' | 'downloadable' | 'downloading' | 'available'>;
  create(o: { sourceLanguage: string; targetLanguage: string }): Promise<TranslatorInstance>;
}
interface DetectorApi {
  create(): Promise<Detector>;
}

const api = () => {
  const g = globalThis as unknown as { Translator?: TranslatorApi; LanguageDetector?: DetectorApi };
  return g.Translator && g.LanguageDetector ? { translator: g.Translator, detector: g.LanguageDetector } : null;
};

/** Whether this browser translates on the device. */
export const translatesOnDevice = () => !!api();

/** Common target languages offered in the whole-space translation picker (device language is always ensured present). */
export const TRANSLATE_LANGUAGES: readonly { code: string; label: string }[] = [
  { code: 'en', label: 'English' },
  { code: 'zh-Hans', label: '简体中文' },
  { code: 'zh-Hant', label: '繁體中文' },
  { code: 'ja', label: '日本語' },
  { code: 'ko', label: '한국어' },
  { code: 'es', label: 'Español' },
  { code: 'fr', label: 'Français' },
  { code: 'de', label: 'Deutsch' },
  { code: 'pt', label: 'Português' },
  { code: 'ru', label: 'Русский' },
  { code: 'it', label: 'Italiano' },
  { code: 'ar', label: 'العربية' },
  { code: 'hi', label: 'हिन्दी' },
  { code: 'vi', label: 'Tiếng Việt' },
  { code: 'th', label: 'ไทย' },
  { code: 'id', label: 'Bahasa Indonesia' },
  { code: 'tr', label: 'Türkçe' },
  { code: 'nl', label: 'Nederlands' },
  { code: 'pl', label: 'Polski' },
  { code: 'uk', label: 'Українська' },
];

/** The language to translate into: this device's, as the translator names it (Traditional Chinese is zh-Hant). */
export function deviceLanguage(lang = navigator.language): string {
  const lower = lang.toLowerCase();
  if (/^zh-(tw|hk|mo|hant)/.test(lower)) return 'zh-Hant';
  return lower.split('-')[0] || 'en';
}

/** Normalized default target code for the language picker (maps bare `zh` to `zh-Hans` so Simplified/Traditional are clear). */
export function defaultTargetLanguage(lang = navigator.language): string {
  const code = deviceLanguage(lang);
  return code === 'zh' ? 'zh-Hans' : code;
}

/** Whether two BCP 47 language codes represent the same target language (keeps zh-Hans vs zh-Hant distinct). */
export function sameLanguageCode(a: string, b: string): boolean {
  const al = a.toLowerCase();
  const bl = b.toLowerCase();
  const aBase = al.split('-')[0];
  const bBase = bl.split('-')[0];
  if (aBase === 'zh' && bBase === 'zh') {
    const aHant = /^zh-(tw|hk|mo|hant)/.test(al);
    const aHans = /^zh-(cn|sg|hans)/.test(al);
    const bHant = /^zh-(tw|hk|mo|hant)/.test(bl);
    const bHans = /^zh-(cn|sg|hans)/.test(bl);
    if ((aHant && bHans) || (aHans && bHant)) return false;
    return true;
  }
  return aBase === bBase;
}

/** Returns true when `pieces` contain actual letters worth translating (skips blank, emoji-only, pure URLs/numbers). */
export function hasTranslatableText(pieces: readonly string[]): boolean {
  const stripped = pieces
    .join(' ')
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/www\.\S+/gi, ' ')
    .replace(/•+/g, ' ')
    .trim();
  return /\p{L}/u.test(stripped);
}

export function languageName(code: string, inLang = navigator.language): string {
  try {
    return new Intl.DisplayNames([inLang], { type: 'language' }).of(code) ?? code;
  } catch {
    return code;
  }
}

/**
 * Human-readable language option label shown in language pickers: always starts with the language's name in the
 * user's own UI language so users can pick languages they can't read, appending the native name when different
 * (e.g. `Japanese · 日本語`, `Thai · ไทย`, `English`).
 */
export function languageOptionLabel(code: string, inLang = navigator.language): string {
  const localized = languageName(code, inLang);
  const native = TRANSLATE_LANGUAGES.find((l) => sameLanguageCode(l.code, code))?.label ?? languageName(code, code);
  if (!native || native.toLowerCase() === localized.toLowerCase()) return localized;
  return `${localized} · ${native}`;
}

/** Google Translate with the text, into the device's language. Long text is cut to what an address can carry. */
export function googleTranslateUrl(text: string, to = deviceLanguage()): string {
  const target = to === 'zh-Hant' ? 'zh-TW' : to;
  return `https://translate.google.com/?sl=auto&tl=${encodeURIComponent(target)}&op=translate&text=${encodeURIComponent(text.slice(0, 4000))}`;
}

export const googleSearchUrl = (text: string) => `https://www.google.com/search?q=${encodeURIComponent(text.trim().slice(0, 500))}`;

/** Human-readable name for the translation tool that produced an entry's translation. */
export function translationEngineLabel(via?: TranslationEngine): string | undefined {
  if (via === 'server') return 'Gemma 4';
  if (via === 'device') return 'Browser (on-device)';
  return undefined;
}

/** A translation of an entry's words: the pieces in order, and the languages. */
export interface Translation {
  /** What was translated, so a changed entry shows its own words again. */
  source: string;
  pieces: string[];
  from: string;
  to: string;
  /** Showing in the bubble; Show original hides it, kept, so showing it again asks nothing. */
  shown: boolean;
  /** Kept on this device too, not only while the app is open. */
  saved: boolean;
  /** True when created by whole-space auto-translation (stays hidden when space translation is off). */
  auto?: boolean;
  /** Which translation engine produced this translation (Gemma 4 on server vs browser on-device). */
  via?: TranslationEngine;
}

type State = Translation | 'working';

const translations = new Map<string, State>();
/** In-memory memo of entries already detected as matching a target/skipped language, so auto-translate never re-asks. */
const sameLanguageCache = new Map<string, { source: string; to: string; from: string; skipKey: string }>();
let translateUsage: TranslateUsage | null = null;
const usageListeners = new Set<() => void>();
const notifyUsage = () => usageListeners.forEach((l) => l());
const subscribeUsage = (l: () => void) => (usageListeners.add(l), () => usageListeners.delete(l));
let usageFetchInFlight: Promise<TranslateUsage | null> | null = null;

function recordTranslateUsage(next: TranslateUsage | undefined): void {
  if (!next || typeof next.used !== 'number' || typeof next.limit !== 'number') return;
  if (translateUsage && translateUsage.day === next.day && translateUsage.used === next.used && translateUsage.limit === next.limit) {
    return;
  }
  translateUsage = next;
  notifyUsage();
}

/** Reactive hook returning the current account's daily server translation usage & limit (`used / limit`), rolling over cleanly at UTC midnight. */
export function useTranslateUsage(): TranslateUsage | null {
  const raw = useSyncExternalStore(subscribeUsage, () => translateUsage);
  if (!raw) return null;
  const todayUtc = new Date().toISOString().slice(0, 10);
  if (raw.day !== todayUtc) return { used: 0, limit: raw.limit, day: todayUtc };
  return raw;
}

/** Loads the current account's daily server translation usage from `/api/translate/usage`. */
export async function refreshTranslateUsage(): Promise<TranslateUsage | null> {
  if (usageFetchInFlight) return usageFetchInFlight;
  const startStoreGen = storeGen;
  const req = within(fetchTranslateUsage(), 10_000)
    .then((u) => {
      if (storeGen === startStoreGen) recordTranslateUsage(u);
      return u;
    })
    .catch(() => null)
    .finally(() => {
      if (usageFetchInFlight === req) usageFetchInFlight = null;
    });
  usageFetchInFlight = req;
  return req;
}
const listeners = new Set<() => void>();
let revision = 0;
const changed = () => {
  revision++;
  listeners.forEach((l) => l());
};
const subscribe = (l: () => void) => (listeners.add(l), () => listeners.delete(l));
const skipKeyOf = (skipLangs: readonly string[]) => [...skipLangs].sort().join(',');

/** Monotonic revision counter bumped whenever any translation or detected-language entry updates. */
export function useTranslationsRevision(): number {
  return useSyncExternalStore(subscribe, () => revision);
}

/** Returns the detected source language for `id` from cached translations or same-language detections, if known (matching `source` when provided). */
export function detectedFromOf(id: string, source?: string): string | undefined {
  const tr = translations.get(id);
  if (tr && tr !== 'working' && tr.from && tr.from !== 'und' && (source === undefined || tr.source === source)) return tr.from;
  const same = sameLanguageCache.get(id);
  if (same && same.from && same.from !== 'und' && (source === undefined || same.source === source)) return same.from;
  return undefined;
}

export function isKnownSameLanguage(id: string, source: string, to: string, skipLangs: readonly string[] = []): boolean {
  const hit = sameLanguageCache.get(id);
  if (!hit || hit.source !== source) return false;
  if (sameLanguageCode(hit.from, to)) return true;
  if (matchesSkipLang(hit.from, skipLangs)) return true;
  return hit.from === 'und' && sameLanguageCode(hit.to, to) && hit.skipKey === skipKeyOf(skipLangs);
}

/** The signed-in account's database, where translations are kept durably on this device. */
let store: TranslationStore | null = null;
/** Resolves once the current account's local IndexedDB translations have finished loading into memory. */
let localLoadPromise: Promise<void> = Promise.resolve();
/** True once initial local DB + server translation sync has settled for the current account. */
let translationsHydrated = false;
const sidebarFailed = new Set<string>();
interface SidebarQueueItem {
  cardId: string;
  vaultId: string;
  pieces: string[];
  to: string;
  server: boolean;
  keep: boolean;
  skipLangs: readonly string[];
}
const sidebarQueue = new Map<string, SidebarQueueItem>();
let sidebarTimer: ReturnType<typeof setTimeout> | null = null;
let sidebarDraining = false;
let forgetGen = 0;
let storeGen = 0;
/** Tracks which in-flight batch owns a card's `'working'` marker so target-language switches cancel cleanly. */
const workingOwner = new Map<string, symbol>();

export function waitForLocalTranslations(): Promise<void> {
  return localLoadPromise;
}

export function isTranslationsHydrated(): boolean {
  return translationsHydrated;
}

export function useTranslationsHydrated(): boolean {
  return useSyncExternalStore(subscribe, isTranslationsHydrated);
}

export function markTranslationsHydrated(): void {
  if (translationsHydrated) return;
  translationsHydrated = true;
  changed();
}

async function drainSidebarQueue(): Promise<void> {
  if (sidebarDraining || !translationsHydrated || sidebarQueue.size === 0) return;
  sidebarDraining = true;
  const startStoreGen = storeGen;
  try {
    while (sidebarQueue.size > 0 && storeGen === startStoreGen) {
      // Group queued sidebar previews by (to, server, keep, skipKey) so multiple spaces share one batch call.
      const first = sidebarQueue.values().next().value as SidebarQueueItem | undefined;
      if (!first) break;
      const firstSkipKey = skipKeyOf(first.skipLangs);
      const group: SidebarQueueItem[] = [];
      for (const [id, item] of sidebarQueue) {
        if (group.length >= 10) break;
        if (item.to !== first.to || item.server !== first.server || item.keep !== first.keep || skipKeyOf(item.skipLangs) !== firstSkipKey) {
          continue;
        }
        sidebarQueue.delete(id);
        const source = item.pieces.join('\n');
        if (isKnownSameLanguage(item.cardId, source, item.to, item.skipLangs)) continue;
        const cur = translations.get(item.cardId);
        if (cur === 'working' || (cur && cur.source === source && sameLanguageCode(cur.to, item.to))) continue;
        group.push(item);
      }
      if (!group.length) continue;
      const vaultIds = new Set(group.map((g) => g.vaultId));
      const outcome = await translateEntriesBatch(
        group.map((g) => ({ cardId: g.cardId, pieces: g.pieces })),
        {
          to: first.to,
          server: first.server,
          keep: first.keep,
          vaultId: vaultIds.size === 1 ? first.vaultId : undefined,
          skipLangs: first.skipLangs,
        },
      );
      if (storeGen !== startStoreGen) return;
      if (outcome.kind === 'limit' || outcome.kind === 'unavailable') {
        sidebarQueue.clear();
        return;
      }
      if (outcome.kind === 'failed') {
        for (const g of group) sidebarFailed.add(`${g.cardId}\0${g.to}\0${g.pieces.join('\n')}`);
      }
    }
  } finally {
    sidebarDraining = false;
    // If an account switch queued new items while the previous account's drain was finishing, kick off a fresh drain.
    if (sidebarQueue.size > 0 && translationsHydrated && !sidebarTimer) {
      sidebarTimer = setTimeout(() => {
        sidebarTimer = null;
        void drainSidebarQueue();
      }, 50);
    }
  }
}

/**
 * Queues a space's latest message for lazy sidebar translation once initial D1/IndexedDB hydration finishes.
 * Batches multiple spaces sharing a target language into a single `/api/translate/batch` call (which checks D1 first).
 */
export function requestSidebarTranslate(item: SidebarQueueItem): void {
  if (!translationsHydrated) return;
  const source = item.pieces.join('\n');
  if (!hasTranslatableText(item.pieces)) return;
  if (sidebarFailed.has(`${item.cardId}\0${item.to}\0${source}`)) return;
  if (isKnownSameLanguage(item.cardId, source, item.to, item.skipLangs)) return;
  const cur = translations.get(item.cardId);
  if (cur === 'working') return;
  if (cur && cur.source === source && sameLanguageCode(cur.to, item.to)) return;
  if (!item.server && !translatesOnDevice()) return;

  sidebarQueue.set(item.cardId, item);
  if (sidebarDraining) return;
  if (!sidebarTimer) {
    sidebarTimer = setTimeout(() => {
      sidebarTimer = null;
      void drainSidebarQueue();
    }, 300);
  }
}

const save = (id: string, t: Translation) =>
  void store
    ?.putTranslation({
      cardId: id,
      source: t.source,
      pieces: t.pieces,
      from: t.from,
      to: t.to,
      shown: t.shown,
      ...(t.auto ? { auto: true } : {}),
      ...(t.via ? { via: t.via } : {}),
      savedAt: Date.now(),
    })
    .catch(() => undefined);

const saveSame = (id: string, entry: { source: string; to: string; from: string; skipKey: string }, keep: boolean) => {
  sameLanguageCache.set(id, entry);
  if (!keep) return;
  void store
    ?.putTranslation({
      cardId: id,
      source: entry.source,
      pieces: [],
      from: entry.from,
      to: entry.to,
      shown: false,
      auto: true,
      same: true,
      skipKey: entry.skipKey,
      savedAt: Date.now(),
    })
    .catch(() => undefined);
};

/**
 * Keeps translations in an account's database from now on, and shows those kept there; null when no account is
 * open. Each account has its own, and they go with its database when it signs out.
 */
export function keepTranslationsIn(next: TranslationStore | null): Promise<void> {
  store = next;
  const myStoreGen = ++storeGen;
  translationsHydrated = false;
  translations.clear();
  workingOwner.clear();
  sameLanguageCache.clear();
  translateUsage = null;
  usageFetchInFlight = null;
  notifyUsage();
  sidebarQueue.clear();
  sidebarFailed.clear();
  if (sidebarTimer) {
    clearTimeout(sidebarTimer);
    sidebarTimer = null;
  }
  changed();
  if (!next) {
    localLoadPromise = Promise.resolve();
    return localLoadPromise;
  }
  const load = (async () => {
    const kept = await next.listTranslations().catch(() => []);
    if (storeGen !== myStoreGen) return;
    for (const t of kept) {
      if (t.same || t.pieces.length === 0) {
        if (!sameLanguageCache.has(t.cardId)) {
          sameLanguageCache.set(t.cardId, { source: t.source, to: t.to, from: t.from, skipKey: t.skipKey ?? '' });
        }
        continue;
      }
      if (!translations.has(t.cardId)) {
        translations.set(t.cardId, {
          source: t.source,
          pieces: t.pieces,
          from: t.from,
          to: t.to,
          shown: t.shown,
          saved: true,
          ...(t.auto ? { auto: true } : {}),
          ...(t.via ? { via: t.via } : {}),
        });
      }
    }
    changed();
  })();
  localLoadPromise = load;
  return load;
}

/**
 * Merges durable translations synced from D1 into memory and the local account DB, preserving any local
 * per-entry `shown: false` hide override or manual promotion for the exact same source + target language.
 * Pass `preserveOtherLang: true` for unfiltered global sync so another member's language doesn't clobber ours.
 */
export function hydrateSyncedTranslations(
  items: readonly SyncedTranslation[],
  { auto = true, preserveOtherLang = false } = {},
): number {
  if (!items.length) return 0;
  let updated = 0;
  for (const item of items) {
    if (item.pieces.length === 0) {
      const prev = sameLanguageCache.get(item.cardId);
      if (!prev || prev.source !== item.source || prev.to !== item.to || prev.from !== item.from) {
        saveSame(item.cardId, { source: item.source, to: item.to, from: item.from, skipKey: '' }, true);
        updated++;
      }
      continue;
    }
    const existing = translations.get(item.cardId);
    if (existing === 'working') continue;
    if (preserveOtherLang && existing && existing.source === item.source && !sameLanguageCode(existing.to, item.to)) {
      continue;
    }
    const sameTarget = existing && existing.source === item.source && sameLanguageCode(existing.to, item.to);
    const next: Translation = {
      source: item.source,
      pieces: item.pieces,
      from: item.from,
      to: item.to,
      shown: sameTarget ? existing.shown : true,
      saved: true,
      auto: sameTarget ? existing.auto : auto,
      // Durable D1 translations are guaranteed to come from server Gemma 4 (server/translate.ts).
      via: 'server',
    };
    if (
      existing &&
      existing.source === next.source &&
      existing.to === next.to &&
      existing.from === next.from &&
      existing.shown === next.shown &&
      existing.auto === next.auto &&
      existing.via === next.via &&
      existing.pieces.length === next.pieces.length &&
      existing.pieces.every((p, i) => p === next.pieces[i])
    ) {
      continue;
    }
    translations.set(item.cardId, next);
    save(item.cardId, next);
    updated++;
  }
  if (updated) changed();
  return updated;
}

/** Pre-fetches durable D1 translations for a single space & target language before lazy batching runs. */
export async function loadSpaceTranslations(vaultId: string, to: string): Promise<number> {
  const startStoreGen = storeGen;
  const startForgetGen = forgetGen;
  try {
    const res = await within(fetchTranslations({ vaultId, to }), 15_000);
    if (storeGen !== startStoreGen || forgetGen !== startForgetGen) return 0;
    return hydrateSyncedTranslations(res.translations, { auto: true });
  } catch {
    return 0;
  }
}

const TRANSLATIONS_CURSOR_KEY = 'translations:since';

/** Incrementally pulls durable D1 translations created on other devices (or by shared-space members) into local DB. */
export async function syncTranslationsFromServer(meta: {
  getMeta(key: string): Promise<unknown>;
  setMeta(key: string, value: unknown): Promise<void>;
}): Promise<number> {
  const startStoreGen = storeGen;
  if (!store) return 0;
  let since = Number(await meta.getMeta(TRANSLATIONS_CURSOR_KEY)) || 0;
  let total = 0;
  try {
    for (let page = 0; page < 5; page++) {
      const startForgetGen = forgetGen;
      const res = await within(fetchTranslations({ since }), 15_000);
      if (storeGen !== startStoreGen || forgetGen !== startForgetGen) return total;
      total += hydrateSyncedTranslations(res.translations, { auto: true, preserveOtherLang: true });
      if (res.next > since) {
        since = res.next;
        await meta.setMeta(TRANSLATIONS_CURSOR_KEY, since);
      }
      if (!res.more) break;
    }
  } catch {
    // Offline or transient network error: keep local translations and retry next startup.
  }
  return total;
}

const baseCardId = (id: string) => id.replace(/:(quote|reply|composer-quote)$/, '');

/** Forgets translations of entries `drop` picks (e.g. encrypted or newly locked spaces). Pass `includeMemory = true` to also clear in-memory E2EE/private translations. */
export function forgetTranslations(drop: (cardId: string) => boolean, includeMemory = false) {
  const matches = (id: string) => drop(id) || drop(baseCardId(id));
  const gone: string[] = [];
  const savedGone = new Set<string>();
  let anyMatched = false;

  for (const [id, t] of translations) {
    if (!matches(id)) continue;
    anyMatched = true;
    if (includeMemory || t === 'working' || t.saved) {
      gone.push(id);
      if (t !== 'working' && t.saved) savedGone.add(id);
    }
  }
  for (const id of [...sameLanguageCache.keys()]) {
    if (!matches(id)) continue;
    anyMatched = true;
    sameLanguageCache.delete(id);
    // `saveSame` persists plaintext `source` in IndexedDB (`same: true`), so always delete it from disk too.
    savedGone.add(id);
  }
  for (const id of [...sidebarQueue.keys()]) {
    if (!matches(id)) continue;
    anyMatched = true;
    sidebarQueue.delete(id);
  }
  if (!anyMatched) return;
  // Invalidate in-flight translation/hydration writes whenever any matching entry was forgotten.
  forgetGen++;
  for (const id of gone) {
    translations.delete(id);
    workingOwner.delete(id);
  }
  changed();
  if (savedGone.size) void store?.deleteTranslations([...savedGone]).catch(() => undefined);
}

/** An entry's translation, kept on this device, or 'working' while it's being made. */
export function useTranslation(id: string): State | undefined {
  return useSyncExternalStore(subscribe, () => translationOf(id));
}

export const translationOf = (id: string): State | undefined => translations.get(id);

/** Shows an entry's translation in its bubble again, or its own words, keeping the translation either way. */
export function showTranslation(id: string, shown: boolean, manual = false) {
  const kept = translations.get(id);
  if (!kept || kept === 'working') return;
  const next: Translation = { ...kept, shown, ...(manual ? { auto: false } : {}) };
  translations.set(id, next);
  changed();
  if (next.saved) save(id, next);
}

export function clearTranslation(id: string) {
  translations.delete(id);
  sameLanguageCache.delete(id);
  changed();
  void store?.deleteTranslations([id]).catch(() => undefined);
}

/** How long the device gets to detect and translate, its language models fetched the first time included. */
const TIME_LIMIT = 60_000;

/** A promise that gives up after a while: a browser can wait on a model it never gets. */
const within = <T>(work: Promise<T>, ms = TIME_LIMIT): Promise<T> => {
  // Prevent unhandled rejections if `work` rejects after the timeout has already won the race.
  void work.catch(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error('Took too long')), ms)));
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
};

export type TranslateResult =
  | { kind: 'done'; from: string; to: string; via: TranslationEngine }
  | { kind: 'same'; language: string }
  | { kind: 'unavailable' }
  | { kind: 'failed' }
  /** The server's translations for today are used up, and the device couldn't either. */
  | { kind: 'limit' };

type Outcome = { kind: 'done'; from: string; to: string; pieces: string[] } | Exclude<TranslateResult, { kind: 'done' }>;

/**
 * The device's translation: when `explicitTo` is set, translates directly into that language (returning `same` if
 * already in it); otherwise translates into the device's language, or into English when it's in that already.
 */
async function onDevice(
  { translator, detector: detectors }: NonNullable<ReturnType<typeof api>>,
  pieces: string[],
  explicitTo?: string,
  skipLangs: readonly string[] = [],
): Promise<Outcome> {
  let detector: Detector | undefined;
  let instance: TranslatorInstance | undefined;
  try {
    detector = await within(detectors.create());
    const [best] = await within(detector.detect(pieces.join('\n')));
    if (!best?.detectedLanguage || best.detectedLanguage === 'und') return { kind: 'failed' };
    const from = best.detectedLanguage;
    if (explicitTo && matchesSkipLang(from, skipLangs)) return { kind: 'same', language: from };
    const mine = explicitTo ?? deviceLanguage();
    const same = sameLanguageCode(from, mine);
    const to = explicitTo ? (same ? null : explicitTo) : same ? (mine === 'en' ? null : 'en') : mine;
    if (!to) return { kind: 'same', language: from };
    const targetLang = to === 'zh-Hans' ? 'zh' : to;
    if ((await within(translator.availability({ sourceLanguage: from, targetLanguage: targetLang }))) === 'unavailable') return { kind: 'unavailable' };
    instance = await within(translator.create({ sourceLanguage: from, targetLanguage: targetLang }));
    const out = await within(Promise.all(pieces.map((p) => (p.trim() ? instance!.translate(p) : Promise.resolve(p)))));
    return { kind: 'done', from, to, pieces: out };
  } finally {
    instance?.destroy?.();
    detector?.destroy?.();
  }
}

/** The server's translation, into `explicitTo` (when given) or the device's language (or English when already in it). */
async function onServer(id: string, pieces: string[], startStoreGen: number, explicitTo?: string, vaultId?: string): Promise<Outcome> {
  const target = explicitTo ?? deviceLanguage();
  const otherwise = explicitTo ? undefined : target === 'en' ? undefined : 'en';
  try {
    const out = await within(translateOnServer(id, pieces, target, otherwise, vaultId), 30_000);
    if (storeGen === startStoreGen) recordTranslateUsage(out.usage);
    return out.kind === 'same' ? { kind: 'same', language: out.from } : out;
  } catch {
    return { kind: 'failed' };
  }
}

/**
 * Translates an entry's pieces of text (its title, lines and so on): with `server`, by the server, and where it
 * can't, on the device where the browser can. Unavailable where neither may. With `keep`, it's kept on this device
 * after the app closes; never for an entry in an encrypted vault, which this device keeps only encrypted.
 */
export async function translateEntry(
  id: string,
  pieces: string[],
  { server = false, keep = false, to, vaultId }: { server?: boolean; keep?: boolean; to?: string; vaultId?: string } = {},
): Promise<TranslateResult> {
  const found = api();
  if (!found && !server) return { kind: 'unavailable' };
  const startStoreGen = storeGen;
  const startGen = forgetGen;
  const token = Symbol('translateEntry');
  const source = pieces.join('\n');
  translations.set(id, 'working');
  workingOwner.set(id, token);
  changed();
  const isStale = () => storeGen !== startStoreGen || (forgetGen !== startGen && workingOwner.get(id) !== token);
  const abortSingle = (): TranslateResult => {
    if (storeGen === startStoreGen && workingOwner.get(id) === token && translations.get(id) === 'working') {
      translations.delete(id);
      workingOwner.delete(id);
      changed();
    }
    return { kind: 'failed' };
  };
  let out: Outcome = server ? await onServer(id, pieces, startStoreGen, to, vaultId) : { kind: 'unavailable' };
  let via: TranslationEngine = 'server';
  if (isStale()) return abortSingle();
  if (found && (out.kind === 'unavailable' || out.kind === 'failed' || out.kind === 'limit')) {
    const device = await onDevice(found, pieces, to).catch((): Outcome => ({ kind: 'failed' }));
    if (isStale()) return abortSingle();
    // Used up on the server and not possible here either: that's the one to say.
    if (out.kind !== 'limit' || device.kind === 'done' || device.kind === 'same') {
      out = device;
      via = 'device';
    }
  }
  if (out.kind !== 'done') {
    const persistSame = keep && (!server || via === 'server');
    if (out.kind === 'same' && to) saveSame(id, { source, to, from: out.language, skipKey: '' }, persistSame);
    if (workingOwner.get(id) === token) {
      translations.delete(id);
      workingOwner.delete(id);
    }
    changed();
    return out;
  }
  sameLanguageCache.delete(id);
  workingOwner.delete(id);
  // In cloud-enabled spaces (`server: true`), keep transient on-device fallbacks in memory only so reconnecting or
  // reloading automatically upgrades them to server Gemma 4 + D1.
  const persist = keep && (!server || via === 'server');
  const made: Translation = { source, pieces: out.pieces, from: out.from, to: out.to, shown: true, saved: persist, via };
  translations.set(id, made);
  changed();
  if (persist) save(id, made);
  return { kind: 'done', from: out.from, to: out.to, via };
}

export interface BatchEntryInput {
  cardId: string;
  pieces: string[];
}

export interface BatchTranslateOutcome {
  kind: 'ok' | 'limit' | 'unavailable' | 'failed';
  translated: number;
  same: number;
}

/**
 * Translates a batch of entries for whole-space auto-translation. Uses one `POST /api/translate/batch` call when
 * allowed (falling back to Chrome's on-device Translator when offline/capped or for encrypted vaults).
 */
export async function translateEntriesBatch(
  entries: BatchEntryInput[],
  {
    to,
    server = false,
    keep = false,
    vaultId,
    skipLangs = [],
    upgradeDevice = false,
    signal,
  }: {
    to: string;
    server?: boolean;
    keep?: boolean;
    vaultId?: string;
    skipLangs?: readonly string[];
    /** When true with `server: true`, upgrades existing in-memory on-device fallback entries to server Gemma 4 without flickering. */
    upgradeDevice?: boolean;
    /** Optional abort signal (e.g. target-language change) that releases `'working'` markers immediately. */
    signal?: AbortSignal;
  },
): Promise<BatchTranslateOutcome> {
  if (signal?.aborted) return { kind: 'failed', translated: 0, same: 0 };
  const found = api();
  const todo = entries.filter((e) => {
    const source = e.pieces.join('\n');
    if (!hasTranslatableText(e.pieces)) return false;
    if (isKnownSameLanguage(e.cardId, source, to, skipLangs)) return false;
    const cur = translations.get(e.cardId);
    if (cur === 'working') return false;
    if (cur && cur.source === source && sameLanguageCode(cur.to, to)) {
      if (!(upgradeDevice && server && cur.via === 'device')) return false;
    }
    return true;
  });
  if (!todo.length) return { kind: 'ok', translated: 0, same: 0 };
  if (!found && !server) return { kind: 'unavailable', translated: 0, same: 0 };

  const startStoreGen = storeGen;
  const startGen = forgetGen;
  const token = Symbol('translateBatch');
  const previous = new Map<string, State | undefined>();
  let markedWorking = false;
  for (const e of todo) {
    const cur = translations.get(e.cardId);
    previous.set(e.cardId, cur);
    // Keep existing on-device fallback text visible while upgrading in the background (no flicker).
    if (!(upgradeDevice && cur && cur !== 'working' && cur.via === 'device')) {
      translations.set(e.cardId, 'working');
      workingOwner.set(e.cardId, token);
      markedWorking = true;
    }
  }
  if (markedWorking) changed();

  const restore = (id: string) => {
    if (workingOwner.get(id) === token) workingOwner.delete(id);
    const prev = previous.get(id);
    if (prev && prev !== 'working') translations.set(id, prev);
    else translations.delete(id);
  };
  let translated = 0;
  let same = 0;
  const releaseWorking = () => {
    if (storeGen !== startStoreGen) return;
    let restored = false;
    for (const e of todo) {
      if (workingOwner.get(e.cardId) === token && translations.get(e.cardId) === 'working') {
        restore(e.cardId);
        restored = true;
      }
    }
    if (restored) changed();
  };
  const onSignalAbort = () => releaseWorking();
  signal?.addEventListener('abort', onSignalAbort, { once: true });

  const isStale = () => storeGen !== startStoreGen || forgetGen !== startGen || !!signal?.aborted;
  const abortBatch = (): BatchTranslateOutcome => {
    signal?.removeEventListener('abort', onSignalAbort);
    // Never mutate Account B's `translations` map after an account switch!
    if (storeGen === startStoreGen) releaseWorking();
    return { kind: 'failed', translated, same };
  };

  let fallback = !server;
  let hitLimit = false;

  try {
    if (server) {
      try {
        const res = await within(translateBatchOnServer(todo, to, vaultId, skipLangs), 45_000);
        if (isStale()) return abortBatch();
        recordTranslateUsage(res.usage);
        if ('kind' in res && res.kind === 'limit') {
          hitLimit = true;
          fallback = !!found;
        } else if ('results' in res) {
          const byId = new Map(res.results.map((r) => [r.cardId, r]));
          for (const e of todo) {
            const source = e.pieces.join('\n');
            const r = byId.get(e.cardId);
            if (r?.kind === 'done') {
              sameLanguageCache.delete(e.cardId);
              workingOwner.delete(e.cardId);
              const made: Translation = { source, pieces: r.pieces, from: r.from, to: r.to, shown: true, saved: keep, auto: true, via: 'server' };
              translations.set(e.cardId, made);
              if (keep) save(e.cardId, made);
              translated++;
            } else if (r?.kind === 'same') {
              saveSame(e.cardId, { source, to, from: r.from, skipKey: skipKeyOf(skipLangs) }, keep);
              restore(e.cardId);
              same++;
            } else {
              restore(e.cardId);
            }
          }
          changed();
          return { kind: 'ok', translated, same };
        }
      } catch {
        if (isStale()) return abortBatch();
        fallback = !!found;
      }
    }

    if (fallback && found) {
      let anyWorked = false;
      // In cloud-enabled spaces (`server: true`), keep transient browser fallbacks in memory only so reconnecting or
      // reloading automatically upgrades them to Gemma 4 + D1.
      const persistFallback = keep && !server;
      for (const e of todo) {
        if (isStale()) return abortBatch();
        const prev = previous.get(e.cardId);
        if (upgradeDevice && prev && prev !== 'working' && prev.via === 'device') {
          restore(e.cardId);
          continue;
        }
        const source = e.pieces.join('\n');
        const out = await onDevice(found, e.pieces, to, skipLangs).catch((): Outcome => ({ kind: 'failed' }));
        if (isStale()) return abortBatch();
        if (out.kind === 'done') {
          sameLanguageCache.delete(e.cardId);
          workingOwner.delete(e.cardId);
          const made: Translation = { source, pieces: out.pieces, from: out.from, to: out.to, shown: true, saved: persistFallback, auto: true, via: 'device' };
          translations.set(e.cardId, made);
          if (persistFallback) save(e.cardId, made);
          translated++;
          anyWorked = true;
        } else if (out.kind === 'same') {
          saveSame(e.cardId, { source, to, from: out.language, skipKey: skipKeyOf(skipLangs) }, persistFallback);
          restore(e.cardId);
          same++;
          anyWorked = true;
        } else {
          restore(e.cardId);
        }
      }
      changed();
      if (anyWorked) return { kind: 'ok', translated, same };
      return { kind: hitLimit ? 'limit' : 'failed', translated, same };
    }

    if (storeGen === startStoreGen) {
      for (const e of todo) restore(e.cardId);
      changed();
    }
    return { kind: hitLimit ? 'limit' : 'failed', translated: 0, same: 0 };
  } finally {
    signal?.removeEventListener('abort', onSignalAbort);
  }
}

export interface DraftTranslateResult {
  kind: 'done' | 'same' | 'limit' | 'unavailable' | 'failed';
  from?: string;
  to?: string;
  pieces?: string[];
  language?: string;
  /** Whether the translation came from server Gemma 4 (`server`) or local browser fallback (`device`). */
  via?: 'server' | 'device';
  /** Server HMAC proof for Gemma 4 provenance when `via === 'server'`. */
  sig?: string;
}

/**
 * Translates unsaved composer text ("translate as you send"). Uses the server when allowed (`server: true`),
 * falling back to Chrome's on-device Translator when offline/capped or for encrypted spaces.
 */
export async function translateDraftText(
  pieces: string[],
  { to, server = false }: { to: string; server?: boolean },
): Promise<DraftTranslateResult> {
  if (!hasTranslatableText(pieces)) return { kind: 'same', language: to };
  const found = api();
  if (!found && !server) return { kind: 'unavailable' };

  const startStoreGen = storeGen;
  let out: Outcome = { kind: 'unavailable' };
  let via: 'server' | 'device' = 'server';
  let sig: string | undefined;
  if (server) {
    try {
      const res = await within(translateTextOnServer(pieces, to), 30_000);
      if (storeGen === startStoreGen) recordTranslateUsage(res.usage);
      if (res.kind === 'done') sig = res.sig;
      out = res.kind === 'same' ? { kind: 'same', language: res.from } : res;
    } catch {
      out = { kind: 'failed' };
    }
  }
  if (found && (out.kind === 'unavailable' || out.kind === 'failed' || out.kind === 'limit')) {
    const device = await onDevice(found, pieces, to).catch((): Outcome => ({ kind: 'failed' }));
    if (out.kind !== 'limit' || device.kind === 'done' || device.kind === 'same') {
      out = device;
      via = 'device';
      sig = undefined;
    }
  }
  if (out.kind === 'done') return { kind: 'done', from: out.from, to: out.to, pieces: out.pieces, via, ...(sig ? { sig } : {}) };
  if (out.kind === 'same') return { kind: 'same', language: out.language, via };
  return { kind: out.kind };
}

/** Seeds a known translation for a newly sent card (e.g. keeping the sender's original text in bilingual view). */
export function seedLocalTranslation(
  cardId: string,
  {
    source,
    pieces,
    from,
    to,
    keep = false,
    auto = true,
    shown = true,
    via,
  }: { source: string; pieces: string[]; from: string; to: string; keep?: boolean; auto?: boolean; shown?: boolean; via?: TranslationEngine },
) {
  const made: Translation = { source, pieces, from, to, shown, saved: keep, auto, ...(via ? { via } : {}) };
  translations.set(cardId, made);
  changed();
  if (keep) save(cardId, made);
}

/** Opens a page in a new tab, with nothing of this app's sent along. */
export const openOutside = (url: string) => void window.open(url, '_blank', 'noopener,noreferrer');
