import { useCallback, useContext, createContext, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { inferSendLanguage, type InferredSendLanguage } from '../domain/detectLanguage';
import { vaultAllowsCloudTranslate } from '../domain/privacyTiers';
import {
  extractCardTranslationPieces,
  isValidLanguageCode,
  matchesSkipLang,
  parseSkipLangsDraft,
  TRANSLATE_PREFS_KEY,
  translatedSnippet,
  validSentTranslation,
} from '../domain/translatePieces';
import type { Card } from '../domain/types';
import { useCards } from '../state/CardsContext';
import type { Drafts } from '../state/drafts';
import { Icon } from './Icon';
import {
  defaultTargetLanguage,
  detectedFromOf,
  hasTranslatableText,
  isKnownSameLanguage,
  languageName,
  languageOptionLabel,
  loadSpaceTranslations,
  refreshTranslateUsage,
  sameLanguageCode,
  TRANSLATE_LANGUAGES,
  translateEntriesBatch,
  translatesOnDevice,
  translationOf,
  useTranslateUsage,
  useTranslation,
  useTranslationsRevision,
  waitForLocalTranslations,
  type BatchEntryInput,
  type Translation,
} from './translate';

/**
 * Turrit-style whole-space translation: per-user, per-space preference synced across the user's own devices via
 * `drafts` (`kind: 'translate'`, zero D1 migrations). Supports Bilingual (original + translation underneath) and
 * Translated (inline replacement) display modes, with viewport-aware lazy batching to keep Workers AI fast and light.
 */

export type TranslateDisplayMode = 'bilingual' | 'replace';

/** Special `sendTo` value that automatically detects the space's conversation language. */
export const SEND_LANG_AUTO = 'auto';

export interface SpaceTranslateConfig {
  enabled: boolean;
  to: string;
  mode: TranslateDisplayMode;
  /** Turrit-style "translate as you send": translates outgoing composer text into `sendTo` (`'auto'` or BCP 47 code). */
  sendEnabled: boolean;
  sendTo: string;
}

const localListeners = new Set<() => void>();
const notifyLocal = () => localListeners.forEach((l) => l());

export function defaultSendLanguage(incomingTo: string): string {
  return sameLanguageCode(incomingTo, 'en') ? 'zh-Hans' : 'en';
}

export function parseSpaceTranslate(raw: unknown): SpaceTranslateConfig {
  const defTo = defaultTargetLanguage();
  const def: SpaceTranslateConfig = {
    enabled: false,
    to: defTo,
    mode: 'bilingual',
    sendEnabled: false,
    sendTo: SEND_LANG_AUTO,
  };
  if (!raw || typeof raw !== 'object') return def;
  const o = raw as Partial<SpaceTranslateConfig>;
  const enabled = o.enabled === true;
  const to = isValidLanguageCode(o.to) ? o.to : def.to;
  const mode: TranslateDisplayMode = o.mode === 'replace' ? 'replace' : 'bilingual';
  const sendEnabled = o.sendEnabled === true;
  const sendTo = o.sendTo === SEND_LANG_AUTO || isValidLanguageCode(o.sendTo) ? o.sendTo : SEND_LANG_AUTO;
  return { enabled, to, mode, sendEnabled, sendTo };
}

export function readSpaceTranslate(drafts: Drafts, vaultId: string): SpaceTranslateConfig {
  return parseSpaceTranslate(drafts.get('translate', vaultId));
}

export function saveSpaceTranslate(drafts: Drafts, vaultId: string, config: SpaceTranslateConfig): void {
  drafts.set('translate', vaultId, config);
  notifyLocal();
}

/** Reads this user's synced account-wide "Do not translate" language list. */
export function readSkipLangs(drafts: Drafts): string[] {
  return parseSkipLangsDraft(drafts.get('translate', TRANSLATE_PREFS_KEY));
}

/** Saves this user's synced account-wide "Do not translate" language list. */
export function saveSkipLangs(drafts: Drafts, skipLangs: readonly string[]): void {
  const clean = parseSkipLangsDraft({ skipLangs });
  drafts.set('translate', TRANSLATE_PREFS_KEY, clean.length ? { skipLangs: clean } : null);
  notifyLocal();
}

/** Reads and updates this user's synced account-wide "Do not translate" languages. */
export function useSkipLangs() {
  const { drafts } = useCards();
  const [skipLangs, setSkipLangs] = useState<string[]>(() => readSkipLangs(drafts));

  useEffect(() => {
    const refresh = () => setSkipLangs(readSkipLangs(drafts));
    refresh();
    const unsubDrafts = drafts.subscribe((kind, key) => {
      if (kind === 'translate' && key === TRANSLATE_PREFS_KEY) refresh();
    });
    localListeners.add(refresh);
    return () => {
      unsubDrafts();
      localListeners.delete(refresh);
    };
  }, [drafts]);

  const toggleSkipLang = useCallback(
    (code: string) => {
      const current = readSkipLangs(drafts);
      const next = matchesSkipLang(code, current)
        ? current.filter((c) => !sameLanguageCode(c, code))
        : [...current, code];
      saveSkipLangs(drafts, next);
    },
    [drafts],
  );

  return { skipLangs, toggleSkipLang };
}

/** Reads and updates this user's synced whole-space translation preference for `vaultId` synchronously across space switches. */
export function useSpaceTranslateConfig(vaultId: string | null | undefined) {
  const { drafts } = useCards();
  const [, setRev] = useState(0);

  useEffect(() => {
    if (!vaultId) return;
    const refresh = () => setRev((n) => n + 1);
    const unsubDrafts = drafts.subscribe((kind, key) => {
      if (kind === 'translate' && key === vaultId) refresh();
    });
    localListeners.add(refresh);
    return () => {
      unsubDrafts();
      localListeners.delete(refresh);
    };
  }, [drafts, vaultId]);

  const raw = vaultId ? readSpaceTranslate(drafts, vaultId) : parseSpaceTranslate(undefined);
  const config = useMemo(
    () => raw,
    // Keep object identity stable while updating synchronously whenever `vaultId` or persisted fields change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [raw.enabled, raw.to, raw.mode, raw.sendEnabled, raw.sendTo],
  );

  const update = useCallback(
    (patch: Partial<SpaceTranslateConfig>) => {
      if (!vaultId) return;
      const current = readSpaceTranslate(drafts, vaultId);
      const next: SpaceTranslateConfig = { ...current, ...patch };
      saveSpaceTranslate(drafts, vaultId, next);
    },
    [drafts, vaultId],
  );

  return { config, update };
}

export type AutoTranslateStatus = 'idle' | 'working' | 'limit' | 'unavailable' | 'failed';

export interface AutoTranslateRequestOptions {
  createdAt?: number;
  el?: HTMLElement | null;
}

export interface PendingTranslateItem {
  cardId: string;
  pieces: string[];
  createdAt: number;
  unread: boolean;
  incoming: boolean;
  /** Explicitly requested via "Translate all" so it is not evicted when off-screen. */
  forceAll?: boolean;
  /** Queued after reconnecting to upgrade an in-memory on-device fallback to server Gemma 4. */
  upgradeDevice?: boolean;
  el: HTMLElement | null;
}

export interface SpaceTranslateContextValue {
  vaultId: string;
  enabled: boolean;
  /** Whether server Gemma 4 translation is allowed for this space (false for E2EE or when Cloud translation is off). */
  allowCloud: boolean;
  /** True when the space is End-to-End Encrypted. */
  encrypted: boolean;
  to: string;
  mode: TranslateDisplayMode;
  sendEnabled: boolean;
  /** Raw configured send target (`'auto'` or explicit BCP 47 code). */
  sendTo: string;
  skipLangs: string[];
  openedAt: number;
  isUnread: (cardId: string) => boolean;
  enable: (to?: string) => void;
  disable: () => void;
  setTarget: (to: string) => void;
  setMode: (mode: TranslateDisplayMode) => void;
  setSendEnabled: (enabled: boolean) => void;
  setSendTo: (to: string) => void;
  toggleSkipLang: (code: string) => void;
  translateAll: () => void;
  stopTranslateAll: () => void;
  requestAutoTranslate: (cardId: string, pieces: string[], opts?: AutoTranslateRequestOptions) => void;
  /** Checks whether a specific card's owning space permits cloud translation (prevents shared private cards leaking). */
  canTranslateCardOnCloud?: (card: Card) => boolean;
}

const EMPTY_CARDS: readonly Card[] = [];
const SpaceTranslateCardsContext = createContext<readonly Card[]>(EMPTY_CARDS);

interface SpaceTranslateStatusValue {
  status: AutoTranslateStatus;
  workingCount: number;
  translatingAll: boolean;
  retry: () => void;
}

const SpaceTranslateContext = createContext<SpaceTranslateContextValue | null>(null);
const SpaceTranslateStatusContext = createContext<SpaceTranslateStatusValue>({
  status: 'idle',
  workingCount: 0,
  translatingAll: false,
  retry: () => undefined,
});

/**
 * Pure helper resolving the 1-line translated snippet for a quoted reply, composer reply bar, or pinned banner.
 * Uses cached/D1 translation first, then valid `card.sentTranslation`, honoring space toggle & Do-Not-Translate.
 */
export function resolveTranslatedCardSnippet({
  card,
  pieces,
  translation,
  enabled,
  to,
  skipLangs,
  fallback,
}: {
  card?: Card;
  pieces: readonly string[] | null;
  translation: Translation | 'working' | undefined;
  enabled: boolean;
  to: string;
  skipLangs: readonly string[];
  fallback: string;
}): string {
  if (!pieces || !pieces.length) return fallback;
  const source = pieces.join('\n');
  if (translation && translation !== 'working' && translation.source === source && translation.shown) {
    const langOk = !enabled || sameLanguageCode(translation.to, to);
    const modeOk = enabled || !translation.auto;
    const skipOk = !enabled || !translation.auto || !matchesSkipLang(translation.from, skipLangs);
    if (langOk && modeOk && skipOk) {
      const snip = translatedSnippet(translation.pieces);
      if (snip) return snip;
    }
  }
  if (card?.sentTranslation) {
    const sent = validSentTranslation(card.sentTranslation, pieces);
    if (sent && (!enabled || sameLanguageCode(sent.to, to))) {
      const snip = translatedSnippet(sent.pieces);
      if (snip) return snip;
    }
  }
  return fallback;
}

/**
 * Returns the translated 1-line preview for a quoted card or excerpt (`customText`), automatically queuing
 * an off-screen parent card or custom quote excerpt when whole-space translation is enabled.
 */
export function useTranslatedSnippet({
  card,
  customId,
  customText,
  vaultId,
  createdAt = 0,
  fallback,
  elRef,
}: {
  card?: Card;
  customId?: string;
  customText?: string;
  vaultId?: string;
  createdAt?: number;
  fallback: string;
  elRef?: RefObject<HTMLElement | null>;
}): string {
  const spaceTranslate = useSpaceTranslateContext();
  const targetId = card ? card.id : (customId ?? '');
  const pieces = useMemo(() => {
    if (card) return extractCardTranslationPieces(card);
    if (customText && customText.trim() && hasTranslatableText([customText])) return ['', customText];
    return null;
  }, [card, customText]);
  const translation = useTranslation(targetId);
  const cardCloudOk = !card || !spaceTranslate?.allowCloud || (spaceTranslate.canTranslateCardOnCloud?.(card) ?? true);
  const autoOn =
    !!spaceTranslate?.enabled &&
    !!targetId &&
    !!pieces &&
    cardCloudOk &&
    (!vaultId || spaceTranslate.vaultId === vaultId);
  const targetTo = autoOn ? spaceTranslate!.to : '';
  const sourceKey = pieces ? pieces.join('\n') : '';
  const alreadyCovered = useMemo(() => {
    if (!autoOn || !pieces) return true;
    if (
      translation &&
      translation !== 'working' &&
      translation.source === sourceKey &&
      sameLanguageCode(translation.to, targetTo)
    ) {
      return true;
    }
    if (card?.sentTranslation) {
      const sent = validSentTranslation(card.sentTranslation, pieces);
      if (sent && (sameLanguageCode(sent.to, targetTo) || (sent.from !== 'und' && sameLanguageCode(sent.from, targetTo)))) {
        return true;
      }
    }
    return false;
  }, [autoOn, pieces, translation, sourceKey, targetTo, card?.sentTranslation]);

  const requestAutoTranslate = spaceTranslate?.requestAutoTranslate;
  const piecesRef = useRef(pieces);
  piecesRef.current = pieces;
  useEffect(() => {
    if (!autoOn || !requestAutoTranslate || alreadyCovered || !piecesRef.current) return;
    const el = elRef?.current ?? null;
    const trigger = () => {
      if (piecesRef.current) requestAutoTranslate(targetId, piecesRef.current, { createdAt, el });
    };
    if (!el || typeof IntersectionObserver === 'undefined') {
      trigger();
      return;
    }
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) trigger();
      },
      { rootMargin: '500px 0px' },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [autoOn, requestAutoTranslate, alreadyCovered, targetId, createdAt, elRef, sourceKey, targetTo]);

  return resolveTranslatedCardSnippet({
    card,
    pieces,
    translation,
    enabled: !!spaceTranslate?.enabled,
    to: spaceTranslate?.to ?? '',
    skipLangs: spaceTranslate?.skipLangs ?? [],
    fallback,
  });
}

export function useSpaceTranslateContext(): SpaceTranslateContextValue | null {
  return useContext(SpaceTranslateContext);
}

/**
 * Resolves the active outgoing language for "Translate on send", kept outside `SpaceTranslateContext`
 * so translation-store updates never re-render chat bubbles and no inference work runs when send-translate is off.
 */
export function useSpaceSendTarget(replyToId?: string | null): InferredSendLanguage {
  const ctx = useSpaceTranslateContext();
  const allCards = useContext(SpaceTranslateCardsContext);
  const { accountId, vaults } = useCards();
  const translationsRev = useTranslationsRevision();
  const vaultId = ctx?.vaultId;
  const readingTo = ctx?.to ?? defaultTargetLanguage();
  const sendEnabled = !!ctx?.sendEnabled;
  const sendTo = ctx?.sendTo ?? SEND_LANG_AUTO;
  const myAliasId = useMemo(() => (vaultId ? vaults.find((v) => v.id === vaultId)?.my_alias_id ?? null : null), [vaults, vaultId]);
  const fallback = useMemo(() => defaultSendLanguage(readingTo), [readingTo]);

  return useMemo<InferredSendLanguage>(() => {
    if (sendTo !== SEND_LANG_AUTO) {
      return { code: sendTo, inferred: false, source: 'fallback' };
    }
    if (!sendEnabled) {
      return { code: fallback, inferred: false, source: 'fallback' };
    }
    void translationsRev;
    return inferSendLanguage({
      cards: allCards,
      replyToId,
      accountId,
      myAliasId,
      readingTo,
      detectedFrom: detectedFromOf,
      fallback,
    });
  }, [sendTo, sendEnabled, fallback, translationsRev, allCards, replyToId, accountId, myAliasId, readingTo]);
}

const BATCH_SIZE = 10;
const BATCH_MAX_CHARS = 10_000;
const MAX_ENTRY_CHARS = 7800;
const MAX_ENTRY_PIECES = 60;
const DEBOUNCE_MS = 120;
const INCOMING_DEBOUNCE_MS = 20;
const NEAR_VIEWPORT_PX = 600;
const EVICT_DISTANCE_PX = 1400;

export interface BatchPickOptions {
  viewportHeight?: number;
  maxItems?: number;
  maxChars?: number;
  evictDistancePx?: number;
  measure?: (el: HTMLElement) => { top: number; bottom: number };
}

/**
 * Selects the highest-priority batch of pending entries to translate next:
 *   Tier 0: Live incoming messages that arrived while this space is open
 *   Tier 1: Currently visible in the viewport (unread first, then top-to-bottom reading order)
 *   Tier 2: Off-screen unread messages (oldest-unread-first reading order)
 *   Tier 3: Near-viewport pre-fetch buffer (closest to the viewport edge first)
 *   Tier 4: Remaining queued items (newest first)
 *
 * Evicts far-off-screen already-read items so rapid scrolling never wastes AI calls on skipped history,
 * and sorts the final chosen batch chronologically (`createdAt` asc) for conversational LLM context.
 */
export function pickNextTranslateBatch(
  pending: Map<string, PendingTranslateItem>,
  opts: BatchPickOptions = {},
): PendingTranslateItem[] {
  const vh = opts.viewportHeight ?? (typeof window !== 'undefined' ? window.innerHeight || 800 : 800);
  const maxItems = opts.maxItems ?? BATCH_SIZE;
  const maxChars = opts.maxChars ?? BATCH_MAX_CHARS;
  const evictPx = opts.evictDistancePx ?? EVICT_DISTANCE_PX;
  const measure = opts.measure ?? ((el: HTMLElement) => el.getBoundingClientRect());

  type Scored = {
    item: PendingTranslateItem;
    tier: number;
    sub: number;
    order: number;
  };
  const scored: Scored[] = [];

  for (const [cardId, item] of pending) {
    const len = item.pieces.join('').length;
    if (len > MAX_ENTRY_CHARS || item.pieces.length > MAX_ENTRY_PIECES) {
      pending.delete(cardId);
      continue;
    }

    const connected = !!item.el && item.el.isConnected;
    if (item.el && !connected && !item.unread && !item.incoming && !item.forceAll) {
      pending.delete(cardId);
      continue;
    }

    let inViewport = false;
    let distance = Infinity;
    let rectTop = 0;
    if (connected && item.el) {
      const rect = measure(item.el);
      rectTop = rect.top;
      inViewport = rect.bottom >= 0 && rect.top <= vh;
      distance = inViewport ? 0 : rect.top > vh ? rect.top - vh : -rect.bottom;
    }

    if (!item.incoming && !item.unread && !item.forceAll && connected && distance > evictPx) {
      pending.delete(cardId);
      continue;
    }

    let tier: number;
    let sub: number;
    let order: number;
    if (item.incoming) {
      tier = 0;
      sub = inViewport ? 0 : 1;
      order = inViewport ? rectTop : -item.createdAt;
    } else if (inViewport) {
      tier = 1;
      sub = item.unread ? 0 : 1;
      order = rectTop;
    } else if (item.unread) {
      tier = 2;
      sub = 0;
      order = item.createdAt;
    } else if (distance <= NEAR_VIEWPORT_PX) {
      tier = 3;
      sub = 0;
      order = distance;
    } else {
      tier = 4;
      sub = 0;
      order = -item.createdAt;
    }

    scored.push({ item, tier, sub, order });
  }

  scored.sort((a, b) => a.tier - b.tier || a.sub - b.sub || a.order - b.order || a.item.createdAt - b.item.createdAt);

  const chosen: PendingTranslateItem[] = [];
  let chars = 0;
  for (const { item } of scored) {
    const len = item.pieces.join('').length;
    if (chosen.length > 0 && (chosen.length >= maxItems || chars + len > maxChars)) break;
    pending.delete(item.cardId);
    chosen.push(item);
    chars += len;
  }

  // Chronological order gives the LLM natural conversational context across neighboring messages.
  chosen.sort((a, b) => a.createdAt - b.createdAt);
  return chosen;
}

const EMPTY_UNREAD: ReadonlySet<string> = new Set();

/**
 * Provides whole-space auto-translation state & priority-ordered viewport/unread lazy batching for a single space.
 */
export function SpaceTranslateProvider({
  vaultId,
  encrypted,
  cloudTranslate,
  unreadIds = EMPTY_UNREAD,
  allCards = EMPTY_CARDS,
  children,
}: {
  vaultId: string | null | undefined;
  encrypted: boolean;
  /** Whether this space allows server Gemma 4 translation (defaults to `!encrypted`). */
  cloudTranslate?: boolean;
  unreadIds?: ReadonlySet<string>;
  allCards?: readonly Card[];
  children: ReactNode;
}) {
  // Encrypted spaces NEVER allow cloud translation, even if a caller passes `cloudTranslate: true`.
  const allowCloud = !encrypted && (cloudTranslate ?? true);
  const { vaults, keyring } = useCards();
  const vaultsRef = useRef(vaults);
  vaultsRef.current = vaults;
  const canTranslateCardOnCloud = useCallback(
    (card: Card): boolean => {
      if (keyring.isEncrypted(card.vaultId)) return false;
      const ownerVault = vaultsRef.current.find((v) => v.id === card.vaultId);
      if (!ownerVault) return card.vaultId === vaultId ? allowCloud : false;
      return !ownerVault.encryption && vaultAllowsCloudTranslate(ownerVault);
    },
    [keyring, vaultId, allowCloud],
  );
  const { config, update } = useSpaceTranslateConfig(vaultId);
  const { skipLangs, toggleSkipLang } = useSkipLangs();
  const skipLangsKey = skipLangs.join(',');
  const skipLangsRef = useRef<string[]>(skipLangs);
  skipLangsRef.current = skipLangs;
  const [status, setStatus] = useState<AutoTranslateStatus>('idle');
  const [workingCount, setWorkingCount] = useState(0);
  const [translatingAll, setTranslatingAll] = useState(false);
  const [retryEpoch, setRetryEpoch] = useState(0);
  const [openedAt, setOpenedAt] = useState(() => Date.now());

  const pendingRef = useRef<Map<string, PendingTranslateItem>>(new Map());
  const failedRef = useRef<Set<string>>(new Set());
  const unreadRef = useRef<ReadonlySet<string>>(unreadIds);
  unreadRef.current = unreadIds;
  const allCardsRef = useRef<readonly Card[]>(allCards);
  allCardsRef.current = allCards;
  const openedAtRef = useRef(openedAt);
  openedAtRef.current = openedAt;
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const drainingRef = useRef(false);
  const haltedRef = useRef(false);
  const hydratingRef = useRef(false);
  const genRef = useRef(0);

  const drain = useCallback(async () => {
    if (drainingRef.current || haltedRef.current || hydratingRef.current || !vaultId || !config.enabled) return;
    drainingRef.current = true;
    const myGen = genRef.current;

    try {
      while (pendingRef.current.size > 0 && genRef.current === myGen && !haltedRef.current) {
        // Refresh unread flags right before selection in case unread boundary updated.
        for (const item of pendingRef.current.values()) {
          if (unreadRef.current.has(item.cardId)) item.unread = true;
        }
        const picked = pickNextTranslateBatch(pendingRef.current);
        const batch: BatchEntryInput[] = [];
        let hasUpgrade = false;
        for (const item of picked) {
          const source = item.pieces.join('\n');
          if (isKnownSameLanguage(item.cardId, source, config.to, skipLangsRef.current)) continue;
          const existing = translationOf(item.cardId);
          if (existing && existing !== 'working' && existing.source === source && sameLanguageCode(existing.to, config.to)) {
            if (!(item.upgradeDevice && allowCloud && existing.via === 'device')) continue;
            hasUpgrade = true;
          }
          batch.push({ cardId: item.cardId, pieces: item.pieces });
        }
        if (!batch.length) continue;

        setStatus('working');
        setWorkingCount(batch.length + pendingRef.current.size);
        const outcome = await translateEntriesBatch(batch, {
          to: config.to,
          server: allowCloud,
          keep: allowCloud,
          vaultId,
          skipLangs: skipLangsRef.current,
          upgradeDevice: hasUpgrade,
          signal: abortRef.current?.signal,
        });
        if (genRef.current !== myGen) return;

        if (outcome.kind === 'limit' || outcome.kind === 'unavailable') {
          haltedRef.current = true;
          pendingRef.current.clear();
          setWorkingCount(0);
          setTranslatingAll(false);
          setStatus(outcome.kind);
          return;
        }
        if (outcome.kind === 'failed') {
          for (const b of batch) failedRef.current.add(b.cardId);
          setStatus('failed');
          setWorkingCount(pendingRef.current.size);
          // Do not permanently halt on a single transient batch error so scrolling to more entries still translates.
          if (pendingRef.current.size === 0) {
            setTranslatingAll(false);
            return;
          }
          continue;
        }
      }
      if (genRef.current === myGen && !haltedRef.current) {
        setWorkingCount(0);
        setTranslatingAll(false);
        // Preserve `'failed'` status if an earlier batch failed so Retry remains visible.
        setStatus(failedRef.current.size > 0 ? 'failed' : 'idle');
      }
    } finally {
      if (genRef.current === myGen) drainingRef.current = false;
    }
  }, [vaultId, config.enabled, config.to, allowCloud]);

  // Track when this translation session started so only messages arriving after it's active jump to Tier 0.
  useEffect(() => {
    const now = Date.now();
    openedAtRef.current = now;
    setOpenedAt(now);
  }, [vaultId, config.enabled, config.to]);

  // Reset queue and pre-fetch any durable D1 translations for this space + target language before draining new batches.
  useEffect(() => {
    const myGen = ++genRef.current;
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    pendingRef.current.clear();
    failedRef.current.clear();
    drainingRef.current = false;
    haltedRef.current = false;
    hydratingRef.current = false;
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    setWorkingCount(0);
    setTranslatingAll(false);
    if (config.enabled && !allowCloud && !translatesOnDevice()) {
      setStatus('unavailable');
      haltedRef.current = true;
    } else if (config.enabled && vaultId) {
      setStatus('idle');
      hydratingRef.current = true;
      // Always wait for local IndexedDB translations (including saved same-language detections) AND D1 space translations
      // before draining, so refreshing the page never re-translates entries already stored locally or in D1.
      void Promise.all([
        waitForLocalTranslations(),
        allowCloud ? loadSpaceTranslations(vaultId, config.to) : Promise.resolve(0),
      ]).finally(() => {
        if (genRef.current !== myGen) return;
        hydratingRef.current = false;
        if (pendingRef.current.size > 0) void drain();
      });
    } else {
      setStatus('idle');
    }
    return () => {
      genRef.current += 1;
      controller.abort();
      hydratingRef.current = false;
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, [vaultId, config.enabled, config.to, allowCloud, retryEpoch, drain]);

  // When reconnecting in a cloud-enabled space, automatically pull D1 translations and upgrade any in-memory
  // on-device fallback entries (or retry previously failed ones) to server Gemma 4 without user intervention.
  useEffect(() => {
    if (!allowCloud || !config.enabled || !vaultId || typeof window === 'undefined') return;
    const onOnline = () => {
      if (haltedRef.current) return;
      const myGen = genRef.current;
      const hadFailed = failedRef.current.size > 0;
      failedRef.current.clear();
      void loadSpaceTranslations(vaultId, config.to)
        .catch(() => 0)
        .finally(() => {
          if (genRef.current !== myGen || haltedRef.current) return;
          let added = 0;
          for (const card of allCardsRef.current) {
            if (card.type === 'tag') continue;
            if (!canTranslateCardOnCloud(card)) continue;
            const existing = translationOf(card.id);
            if (!existing || existing === 'working' || existing.via !== 'device') continue;
            if (!sameLanguageCode(existing.to, config.to)) continue;
            const pieces = extractCardTranslationPieces(card);
            if (!pieces || pieces.join('\n') !== existing.source) continue;
            if (pieces.length > MAX_ENTRY_PIECES || pieces.join('').length > MAX_ENTRY_CHARS) continue;
            const prev = pendingRef.current.get(card.id);
            pendingRef.current.set(card.id, {
              cardId: card.id,
              pieces,
              createdAt: card.createdAt,
              unread: unreadRef.current.has(card.id) || !!prev?.unread,
              incoming: !!prev?.incoming,
              forceAll: true,
              upgradeDevice: true,
              el: prev?.el ?? null,
            });
            added++;
          }
          if (hadFailed) setRetryEpoch((n) => n + 1);
          if (added > 0 && !hydratingRef.current && !drainingRef.current) {
            void drain();
          }
        });
    };
    window.addEventListener('online', onOnline);
    return () => window.removeEventListener('online', onOnline);
  }, [allowCloud, config.enabled, config.to, vaultId, drain, canTranslateCardOnCloud]);

  const isUnread = useCallback((cardId: string) => unreadRef.current.has(cardId), []);

  const requestAutoTranslate = useCallback(
    (cardId: string, pieces: string[], opts?: AutoTranslateRequestOptions) => {
      if (!vaultId || !config.enabled || haltedRef.current) return;
      if (failedRef.current.has(cardId)) return;
      if (pieces.length === 0 || pieces.length > MAX_ENTRY_PIECES || pieces.join('').length > MAX_ENTRY_CHARS) return;
      if (!hasTranslatableText(pieces)) return;
      const source = pieces.join('\n');
      if (isKnownSameLanguage(cardId, source, config.to, skipLangsRef.current)) return;
      const existing = translationOf(cardId);
      if (existing === 'working') return;
      // If we already have a translation for these exact words in the target language (even if manually hidden), don't re-ask.
      if (existing && existing.source === source && sameLanguageCode(existing.to, config.to)) return;

      const createdAt = opts?.createdAt ?? 0;
      const incoming = createdAt > 0 && createdAt >= openedAtRef.current - 5_000;
      const unread = unreadRef.current.has(cardId);
      const prev = pendingRef.current.get(cardId);
      pendingRef.current.set(cardId, {
        cardId,
        pieces,
        createdAt: createdAt || prev?.createdAt || 0,
        unread: unread || !!prev?.unread,
        incoming: incoming || !!prev?.incoming,
        forceAll: prev?.forceAll,
        el: opts?.el ?? prev?.el ?? null,
      });

      if (hydratingRef.current) return;
      if (drainingRef.current) {
        setWorkingCount((c) => Math.max(c, pendingRef.current.size));
        return;
      }
      const delay = incoming ? INCOMING_DEBOUNCE_MS : DEBOUNCE_MS;
      if (timerRef.current && incoming) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      if (!timerRef.current) {
        timerRef.current = setTimeout(() => {
          timerRef.current = null;
          void drain();
        }, delay);
      }
    },
    // Include retryEpoch & skipLangsKey so visible bubbles re-evaluate when Retry is clicked or Do-Not-Translate changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [vaultId, config.enabled, config.to, drain, retryEpoch, skipLangsKey],
  );

  const translateAll = useCallback(() => {
    if (!vaultId || !config.enabled || haltedRef.current) return;
    failedRef.current.clear();
    let added = 0;
    for (const card of allCardsRef.current) {
      if (card.type === 'tag') continue;
      // Never send shared cards originating from an encrypted or cloud_translate=false space to cloud translate.
      if (allowCloud && !canTranslateCardOnCloud(card)) continue;
      const pieces = extractCardTranslationPieces(card);
      if (!pieces || pieces.length > MAX_ENTRY_PIECES || pieces.join('').length > MAX_ENTRY_CHARS) continue;
      const source = pieces.join('\n');
      if (isKnownSameLanguage(card.id, source, config.to, skipLangsRef.current)) continue;
      const existing = translationOf(card.id);
      if (existing === 'working') continue;
      if (existing && existing.source === source && sameLanguageCode(existing.to, config.to)) continue;
      const prev = pendingRef.current.get(card.id);
      pendingRef.current.set(card.id, {
        cardId: card.id,
        pieces,
        createdAt: card.createdAt,
        unread: unreadRef.current.has(card.id) || !!prev?.unread,
        incoming: !!prev?.incoming,
        forceAll: true,
        el: prev?.el ?? null,
      });
      added++;
    }
    if (added === 0 && pendingRef.current.size === 0) return;
    setTranslatingAll(true);
    setWorkingCount((c) => Math.max(c, pendingRef.current.size));
    if (!hydratingRef.current && !drainingRef.current) {
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
      void drain();
    }
  }, [vaultId, config.enabled, config.to, drain, allowCloud, canTranslateCardOnCloud]);

  const stopTranslateAll = useCallback(() => {
    for (const [id, item] of pendingRef.current) {
      if (item.forceAll && !item.unread && !item.incoming) {
        pendingRef.current.delete(id);
      } else if (item.forceAll) {
        item.forceAll = false;
      }
    }
    setTranslatingAll(false);
    setWorkingCount(pendingRef.current.size);
  }, []);

  const enable = useCallback(
    (to?: string) => update({ enabled: true, ...(to ? { to } : {}) }),
    [update],
  );
  const disable = useCallback(() => update({ enabled: false }), [update]);
  const setTarget = useCallback((to: string) => update({ to, enabled: true }), [update]);
  const setMode = useCallback((mode: TranslateDisplayMode) => update({ mode }), [update]);
  const setSendEnabled = useCallback((sendEnabled: boolean) => update({ sendEnabled }), [update]);
  const setSendTo = useCallback((sendTo: string) => update({ sendTo, sendEnabled: true }), [update]);
  const retry = useCallback(() => setRetryEpoch((n) => n + 1), []);

  const value = useMemo<SpaceTranslateContextValue | null>(
    () =>
      vaultId
        ? {
            vaultId,
            enabled: config.enabled,
            allowCloud,
            encrypted,
            to: config.to,
            mode: config.mode,
            sendEnabled: config.sendEnabled,
            sendTo: config.sendTo,
            skipLangs,
            openedAt,
            isUnread,
            enable,
            disable,
            setTarget,
            setMode,
            setSendEnabled,
            setSendTo,
            toggleSkipLang,
            translateAll,
            stopTranslateAll,
            requestAutoTranslate,
            canTranslateCardOnCloud,
          }
        : null,
    [vaultId, config.enabled, allowCloud, encrypted, config.to, config.mode, config.sendEnabled, config.sendTo, skipLangs, openedAt, isUnread, enable, disable, setTarget, setMode, setSendEnabled, setSendTo, toggleSkipLang, translateAll, stopTranslateAll, requestAutoTranslate, canTranslateCardOnCloud],
  );

  const statusValue = useMemo<SpaceTranslateStatusValue>(
    () => ({ status, workingCount, translatingAll, retry }),
    [status, workingCount, translatingAll, retry],
  );

  return (
    <SpaceTranslateContext.Provider value={value}>
      <SpaceTranslateCardsContext.Provider value={allCards}>
        <SpaceTranslateStatusContext.Provider value={statusValue}>{children}</SpaceTranslateStatusContext.Provider>
      </SpaceTranslateCardsContext.Provider>
    </SpaceTranslateContext.Provider>
  );
}

/**
 * Turrit-style compact sticky bar below the space header while whole-space translation is enabled.
 * Keeps only target language, Bilingual/Translated mode, live status, a More (`⋯`) options menu
 * (Translate all, Translate on send, Do not auto-translate), and Close.
 */
export function SpaceTranslateBar() {
  const ctx = useSpaceTranslateContext();
  const sendTarget = useSpaceSendTarget();
  const usage = useTranslateUsage();
  const { status, workingCount, translatingAll, retry } = useContext(SpaceTranslateStatusContext);
  const [moreOpen, setMoreOpen] = useState(false);
  const [skipExpanded, setSkipExpanded] = useState(false);
  const moreRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (moreOpen && ctx?.allowCloud) void refreshTranslateUsage();
  }, [moreOpen, ctx?.allowCloud]);

  useEffect(() => {
    if (!moreOpen) return;
    const onDown = (e: PointerEvent) => {
      if (moreRef.current && !moreRef.current.contains(e.target as Node)) setMoreOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMoreOpen(false);
    };
    document.addEventListener('pointerdown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [moreOpen]);

  if (!ctx || !ctx.enabled) return null;

  const options = TRANSLATE_LANGUAGES.some((l) => l.code === ctx.to)
    ? TRANSLATE_LANGUAGES
    : [{ code: ctx.to, label: languageName(ctx.to) }, ...TRANSLATE_LANGUAGES];
  const activeSkipCount = ctx.skipLangs.length;
  const hasExtraOptions = ctx.sendEnabled || activeSkipCount > 0 || translatingAll;

  const statusNode =
    status === 'working' ? (
      <span className="translate-bar__status">Translating{workingCount > 1 ? ` ${workingCount}` : ''}…</span>
    ) : status === 'limit' ? (
      <span className="translate-bar__status translate-bar__status--warn">
        Daily limit reached{usage ? ` (${usage.used}/${usage.limit})` : ''}
      </span>
    ) : status === 'unavailable' ? (
      <span className="translate-bar__status translate-bar__status--warn">
        {ctx.encrypted ? 'Encrypted space' : 'Cloud translation is off'} · needs Chrome on-device translator
      </span>
    ) : status === 'failed' ? (
      <span className="translate-bar__status translate-bar__status--warn">
        Couldn’t translate{' '}
        <button type="button" className="translate-bar__retry" onClick={retry}>
          Retry
        </button>
      </span>
    ) : null;

  return (
    <div className="translate-bar" role="region" aria-label="Space translation">
      <span className="translate-bar__icon" aria-hidden="true">
        <Icon name="translate" size={14} />
      </span>
      <label className="translate-bar__lang">
        <span className="sr-only">Translate space to</span>
        <select
          className="translate-bar__select"
          aria-label="Translate space to"
          value={ctx.to}
          onChange={(e) => ctx.setTarget(e.target.value)}
        >
          {options.map((opt) => (
            <option key={opt.code} value={opt.code}>
              {languageOptionLabel(opt.code)}
            </option>
          ))}
        </select>
      </label>
      <div className="translate-bar__mode" role="group" aria-label="Translation display mode">
        <button
          type="button"
          className={`translate-bar__mode-btn${ctx.mode === 'bilingual' ? ' is-active' : ''}`}
          aria-pressed={ctx.mode === 'bilingual'}
          onClick={() => ctx.setMode('bilingual')}
          title="Show original text with translation underneath"
        >
          Bilingual
        </button>
        <button
          type="button"
          className={`translate-bar__mode-btn${ctx.mode === 'replace' ? ' is-active' : ''}`}
          aria-pressed={ctx.mode === 'replace'}
          onClick={() => ctx.setMode('replace')}
          title="Replace bubble text with translation"
        >
          Translated
        </button>
      </div>
      {statusNode}
      <div className="translate-bar__end">
        <div ref={moreRef} className="translate-bar__more">
          <button
            type="button"
            className={`translate-bar__icon-btn${hasExtraOptions ? ' is-active' : ''}`}
            aria-label="More translation options"
            aria-haspopup="dialog"
            aria-expanded={moreOpen}
            title="More translation options"
            onClick={() => setMoreOpen((v) => !v)}
          >
            <Icon name="more" size={14} />
          </button>
          {moreOpen && (
            <div className="translate-bar__more-menu" role="dialog" aria-label="More translation options">
              <button
                type="button"
                className="translate-bar__menu-item"
                onClick={() => {
                  if (translatingAll) ctx.stopTranslateAll();
                  else ctx.translateAll();
                  setMoreOpen(false);
                }}
              >
                <span>{translatingAll ? 'Stop translating all' : 'Translate all messages'}</span>
                {translatingAll && <span className="translate-bar__menu-meta">Running</span>}
              </button>
              <label className="translate-bar__menu-check">
                <input
                  type="checkbox"
                  checked={ctx.sendEnabled}
                  onChange={(e) => ctx.setSendEnabled(e.target.checked)}
                />
                <span>Translate on send</span>
                {ctx.sendEnabled && (
                  <span className="translate-bar__menu-meta">
                    → {ctx.sendTo === SEND_LANG_AUTO ? `Auto (${languageName(sendTarget.code)})` : languageName(sendTarget.code)}
                  </span>
                )}
              </label>
              <div className="translate-bar__menu-sep" />
              <button
                type="button"
                className="translate-bar__menu-item"
                aria-expanded={skipExpanded}
                onClick={() => setSkipExpanded((v) => !v)}
              >
                <span>Do not auto-translate</span>
                <span className="translate-bar__menu-meta">
                  {activeSkipCount > 0 ? `${activeSkipCount}` : 'None'} {skipExpanded ? '▾' : '▸'}
                </span>
              </button>
              {skipExpanded && (
                <div className="translate-bar__skip-list">
                  {TRANSLATE_LANGUAGES.map((opt) => {
                    const checked = matchesSkipLang(opt.code, ctx.skipLangs);
                    const isTarget = sameLanguageCode(opt.code, ctx.to);
                    return (
                      <label key={opt.code} className="translate-bar__skip-opt">
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => ctx.toggleSkipLang(opt.code)}
                        />
                        <span>{languageOptionLabel(opt.code)}</span>
                        {isTarget && <span className="translate-bar__menu-meta">Target</span>}
                      </label>
                    );
                  })}
                </div>
              )}
              <div className="translate-bar__skip-foot">Shared across all spaces. Right-click any message to translate it manually.</div>
              {ctx.allowCloud ? (
                usage && (
                  <>
                    <div className="translate-bar__menu-sep" />
                    <div
                      className={`translate-bar__usage${usage.used >= usage.limit ? ' is-limit' : usage.used / usage.limit >= 0.8 ? ' is-warn' : ''}`}
                      aria-label={`Daily server translation usage: ${usage.used} of ${usage.limit}`}
                    >
                      <div className="translate-bar__usage-head">
                        <span>Daily server limit</span>
                        <strong>
                          {usage.used} / {usage.limit}
                        </strong>
                      </div>
                      <div className="translate-bar__usage-bar" role="progressbar" aria-valuenow={usage.used} aria-valuemin={0} aria-valuemax={usage.limit}>
                        <div
                          className="translate-bar__usage-fill"
                          style={{ width: `${Math.min(100, Math.round((usage.used / Math.max(1, usage.limit)) * 100))}%` }}
                        />
                      </div>
                      <div className="translate-bar__usage-sub">Resets daily (UTC) · saved translations don’t count</div>
                    </div>
                  </>
                )
              ) : (
                <>
                  <div className="translate-bar__menu-sep" />
                  <div className="translate-bar__usage">
                    <div className="translate-bar__usage-head">
                      <span>Browser (on-device) only</span>
                    </div>
                    <div className="translate-bar__usage-sub">
                      {ctx.encrypted
                        ? 'Encrypted space · text never leaves this device and doesn’t use your daily server limit.'
                        : 'Cloud translation is off for this space · turn it on in Space settings to use Gemma 4.'}
                    </div>
                  </div>
                </>
              )}
            </div>
          )}
        </div>
        <button
          type="button"
          className="translate-bar__icon-btn"
          aria-label="Turn off space translation"
          title="Turn off space translation"
          onClick={ctx.disable}
        >
          <Icon name="close" size={14} />
        </button>
      </div>
    </div>
  );
}
