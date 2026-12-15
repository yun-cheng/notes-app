import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useCards } from '../state/CardsContext';
import type { Drafts } from '../state/drafts';
import { Icon } from './Icon';
import {
  defaultTargetLanguage,
  hasTranslatableText,
  isKnownSameLanguage,
  languageName,
  loadSpaceTranslations,
  sameLanguageCode,
  TRANSLATE_LANGUAGES,
  translateEntriesBatch,
  translatesOnDevice,
  translationOf,
  type BatchEntryInput,
} from './translate';

/**
 * Turrit-style whole-space translation: per-user, per-space preference synced across the user's own devices via
 * `drafts` (`kind: 'translate'`, zero D1 migrations). Supports Bilingual (original + translation underneath) and
 * Translated (inline replacement) display modes, with viewport-aware lazy batching to keep Workers AI fast and light.
 */

export type TranslateDisplayMode = 'bilingual' | 'replace';

export interface SpaceTranslateConfig {
  enabled: boolean;
  to: string;
  mode: TranslateDisplayMode;
  /** Turrit-style "translate as you send": translates outgoing composer text into `sendTo` before sending. */
  sendEnabled: boolean;
  sendTo: string;
}

const VALID_LANG = /^[a-z]{2,3}(-[A-Za-z0-9]{2,8})*$/;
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
    sendTo: defaultSendLanguage(defTo),
  };
  if (!raw || typeof raw !== 'object') return def;
  const o = raw as Partial<SpaceTranslateConfig>;
  const enabled = o.enabled === true;
  const to = typeof o.to === 'string' && VALID_LANG.test(o.to) ? o.to : def.to;
  const mode: TranslateDisplayMode = o.mode === 'replace' ? 'replace' : 'bilingual';
  const sendEnabled = o.sendEnabled === true;
  const sendTo = typeof o.sendTo === 'string' && VALID_LANG.test(o.sendTo) ? o.sendTo : defaultSendLanguage(to);
  return { enabled, to, mode, sendEnabled, sendTo };
}

export function readSpaceTranslate(drafts: Drafts, vaultId: string): SpaceTranslateConfig {
  return parseSpaceTranslate(drafts.get('translate', vaultId));
}

export function saveSpaceTranslate(drafts: Drafts, vaultId: string, config: SpaceTranslateConfig): void {
  drafts.set('translate', vaultId, config);
  notifyLocal();
}

/** Reads and updates this user's synced whole-space translation preference for `vaultId`. */
export function useSpaceTranslateConfig(vaultId: string | null | undefined) {
  const { drafts } = useCards();
  const [config, setConfig] = useState<SpaceTranslateConfig>(() =>
    vaultId ? readSpaceTranslate(drafts, vaultId) : parseSpaceTranslate(undefined),
  );

  useEffect(() => {
    if (!vaultId) {
      setConfig(parseSpaceTranslate(undefined));
      return;
    }
    const refresh = () => setConfig(readSpaceTranslate(drafts, vaultId));
    refresh();
    const unsubDrafts = drafts.subscribe((kind, key) => {
      if (kind === 'translate' && key === vaultId) refresh();
    });
    localListeners.add(refresh);
    return () => {
      unsubDrafts();
      localListeners.delete(refresh);
    };
  }, [drafts, vaultId]);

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

export interface SpaceTranslateContextValue {
  vaultId: string;
  enabled: boolean;
  to: string;
  mode: TranslateDisplayMode;
  sendEnabled: boolean;
  sendTo: string;
  enable: (to?: string) => void;
  disable: () => void;
  setTarget: (to: string) => void;
  setMode: (mode: TranslateDisplayMode) => void;
  setSendEnabled: (enabled: boolean) => void;
  setSendTo: (to: string) => void;
  requestAutoTranslate: (cardId: string, pieces: string[]) => void;
}

interface SpaceTranslateStatusValue {
  status: AutoTranslateStatus;
  workingCount: number;
  retry: () => void;
}

const SpaceTranslateContext = createContext<SpaceTranslateContextValue | null>(null);
const SpaceTranslateStatusContext = createContext<SpaceTranslateStatusValue>({ status: 'idle', workingCount: 0, retry: () => undefined });

export function useSpaceTranslateContext(): SpaceTranslateContextValue | null {
  return useContext(SpaceTranslateContext);
}

const BATCH_SIZE = 10;
const BATCH_MAX_CHARS = 10_000;
const MAX_ENTRY_CHARS = 7800;
const MAX_ENTRY_PIECES = 60;
const DEBOUNCE_MS = 120;

/**
 * Provides whole-space auto-translation state & viewport-aware lazy batching for a single readable space.
 */
export function SpaceTranslateProvider({
  vaultId,
  encrypted,
  children,
}: {
  vaultId: string | null | undefined;
  encrypted: boolean;
  children: ReactNode;
}) {
  const { config, update } = useSpaceTranslateConfig(vaultId);
  const [status, setStatus] = useState<AutoTranslateStatus>('idle');
  const [workingCount, setWorkingCount] = useState(0);
  const [retryEpoch, setRetryEpoch] = useState(0);

  const pendingRef = useRef<Map<string, string[]>>(new Map());
  const failedRef = useRef<Set<string>>(new Set());
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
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
        const batch: BatchEntryInput[] = [];
        let chars = 0;
        for (const [cardId, pieces] of pendingRef.current) {
          const len = pieces.join('').length;
          if (batch.length > 0 && (batch.length >= BATCH_SIZE || chars + len > BATCH_MAX_CHARS)) break;
          pendingRef.current.delete(cardId);
          if (len > MAX_ENTRY_CHARS || pieces.length > MAX_ENTRY_PIECES) continue;
          const existing = translationOf(cardId);
          if (existing && existing !== 'working' && existing.source === pieces.join('\n') && sameLanguageCode(existing.to, config.to)) {
            continue;
          }
          batch.push({ cardId, pieces });
          chars += len;
        }
        if (!batch.length) continue;

        setStatus('working');
        setWorkingCount(batch.length + pendingRef.current.size);
        const outcome = await translateEntriesBatch(batch, {
          to: config.to,
          server: !encrypted,
          keep: !encrypted,
          vaultId,
        });
        if (genRef.current !== myGen) return;

        if (outcome.kind === 'limit' || outcome.kind === 'unavailable') {
          haltedRef.current = true;
          pendingRef.current.clear();
          setWorkingCount(0);
          setStatus(outcome.kind);
          return;
        }
        if (outcome.kind === 'failed') {
          for (const b of batch) failedRef.current.add(b.cardId);
          setStatus('failed');
          setWorkingCount(pendingRef.current.size);
          // Do not permanently halt on a single transient batch error so scrolling to more entries still translates.
          if (pendingRef.current.size === 0) return;
          continue;
        }
      }
      if (genRef.current === myGen && !haltedRef.current) {
        setWorkingCount(0);
        setStatus('idle');
      }
    } finally {
      if (genRef.current === myGen) drainingRef.current = false;
    }
  }, [vaultId, config.enabled, config.to, encrypted]);

  // Reset queue and pre-fetch any durable D1 translations for this space + target language before draining new batches.
  useEffect(() => {
    const myGen = ++genRef.current;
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
    if (config.enabled && encrypted && !translatesOnDevice()) {
      setStatus('unavailable');
      haltedRef.current = true;
    } else if (config.enabled && vaultId && !encrypted) {
      setStatus('idle');
      hydratingRef.current = true;
      void loadSpaceTranslations(vaultId, config.to).finally(() => {
        if (genRef.current !== myGen) return;
        hydratingRef.current = false;
        if (pendingRef.current.size > 0) void drain();
      });
    } else {
      setStatus('idle');
    }
    return () => {
      genRef.current += 1;
      hydratingRef.current = false;
      if (timerRef.current) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };
  }, [vaultId, config.enabled, config.to, encrypted, retryEpoch, drain]);

  const requestAutoTranslate = useCallback(
    (cardId: string, pieces: string[]) => {
      if (!vaultId || !config.enabled || haltedRef.current) return;
      if (failedRef.current.has(cardId)) return;
      if (pieces.length === 0 || pieces.length > MAX_ENTRY_PIECES || pieces.join('').length > MAX_ENTRY_CHARS) return;
      if (!hasTranslatableText(pieces)) return;
      const source = pieces.join('\n');
      if (isKnownSameLanguage(cardId, source, config.to)) return;
      const existing = translationOf(cardId);
      if (existing === 'working') return;
      // If we already have a translation for these exact words in the target language (even if manually hidden), don't re-ask.
      if (existing && existing.source === source && sameLanguageCode(existing.to, config.to)) return;

      pendingRef.current.set(cardId, pieces);
      if (hydratingRef.current) return;
      if (drainingRef.current) {
        setWorkingCount((c) => Math.max(c, pendingRef.current.size));
        return;
      }
      if (!timerRef.current) {
        timerRef.current = setTimeout(() => {
          timerRef.current = null;
          void drain();
        }, DEBOUNCE_MS);
      }
    },
    // Include retryEpoch so visible bubbles re-enqueue automatically when the user clicks Retry.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [vaultId, config.enabled, config.to, drain, retryEpoch],
  );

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
            to: config.to,
            mode: config.mode,
            sendEnabled: config.sendEnabled,
            sendTo: config.sendTo,
            enable,
            disable,
            setTarget,
            setMode,
            setSendEnabled,
            setSendTo,
            requestAutoTranslate,
          }
        : null,
    [vaultId, config.enabled, config.to, config.mode, config.sendEnabled, config.sendTo, enable, disable, setTarget, setMode, setSendEnabled, setSendTo, requestAutoTranslate],
  );

  const statusValue = useMemo<SpaceTranslateStatusValue>(
    () => ({ status, workingCount, retry }),
    [status, workingCount, retry],
  );

  return (
    <SpaceTranslateContext.Provider value={value}>
      <SpaceTranslateStatusContext.Provider value={statusValue}>{children}</SpaceTranslateStatusContext.Provider>
    </SpaceTranslateContext.Provider>
  );
}

/**
 * Turrit-style sticky bar below the space header while whole-space translation is enabled.
 * Lets users switch target language, toggle Bilingual vs Translated mode, see live progress, or turn it off.
 */
export function SpaceTranslateBar() {
  const ctx = useSpaceTranslateContext();
  const { status, workingCount, retry } = useContext(SpaceTranslateStatusContext);
  if (!ctx || !ctx.enabled) return null;

  const options = TRANSLATE_LANGUAGES.some((l) => l.code === ctx.to)
    ? TRANSLATE_LANGUAGES
    : [{ code: ctx.to, label: languageName(ctx.to) }, ...TRANSLATE_LANGUAGES];

  const statusNode =
    status === 'working' ? (
      <span className="translate-bar__status">Translating{workingCount > 1 ? ` ${workingCount}` : ''}…</span>
    ) : status === 'limit' ? (
      <span className="translate-bar__status translate-bar__status--warn">Daily limit reached</span>
    ) : status === 'unavailable' ? (
      <span className="translate-bar__status translate-bar__status--warn">Encrypted space · needs Chrome on-device translator</span>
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
              {opt.label}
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
      <button
        type="button"
        className={`translate-bar__send-toggle${ctx.sendEnabled ? ' is-active' : ''}`}
        aria-pressed={ctx.sendEnabled}
        onClick={() => ctx.setSendEnabled(!ctx.sendEnabled)}
        title={ctx.sendEnabled ? `Translating outgoing messages to ${languageName(ctx.sendTo)}` : 'Automatically translate messages you send'}
      >
        {ctx.sendEnabled ? `Send → ${languageName(ctx.sendTo)}` : 'Translate on send'}
      </button>
      {statusNode}
      <button
        type="button"
        className="translate-bar__close"
        aria-label="Turn off space translation"
        title="Turn off space translation"
        onClick={ctx.disable}
      >
        <Icon name="close" size={14} />
      </button>
    </div>
  );
}
