import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { isVaultAdmin } from '../domain/chatSettings';
import { vaultAllowsCloudTranslate } from '../domain/privacyTiers';
import {
  computeAdaptiveReadingPace,
  decayedSourceStat,
  DEFAULT_FEED_READING_BUDGET,
  feedSourceKey,
  formatFeedSourceKeyLabel,
  normalizeSourceKey,
} from '../domain/feedAdaptive';
import {
  DEFAULT_FEED_TASTE_PROFILE,
  FEED_CONTENT_KINDS,
  FEED_KIND_LABELS,
  feedAuthorKey,
  feedLabelKey,
  sanitizeSourceKeyList,
  spaceFeedSourceKey,
  type FeedCardAi,
  type FeedContentKind,
  type FeedTasteProfile,
} from '../domain/feedDigest';
import { useCardsSelect, useServices } from '../state/CardsContext';
import { fetchFeedDigestState, getRequestAccount, listSpaceFeeds, saveFeedTasteProfile, type SpaceFeedItem } from '../sync/http';
import type { FeedAiUsage } from '../sync/protocol';
import { Section } from './components';
import { updateFeedAutoSummarizePrefs } from './feedAutoSummarizePrefs';
import { useToast } from './Toast';
import { defaultTargetLanguage, TRANSLATE_LANGUAGES } from './translate';
import { resetFeedSignalsSession } from './useFeedSignals';
import { useViewOnly } from './viewOnly';

const BRIEFING_HOURS = Array.from({ length: 24 }, (_, h) => {
  const suffix = h < 12 ? 'AM' : 'PM';
  const display = h === 0 ? 12 : h > 12 ? h - 12 : h;
  return { value: String(h), label: `${display}:00 ${suffix}` };
});

function browserTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || '';
  } catch {
    return '';
  }
}

function WeightChipGroup({
  title,
  items,
  explicit,
  learned,
  prefix = '',
  disabled = false,
  onCycle,
}: {
  title: string;
  items: readonly { key: string; label: string }[];
  explicit: Record<string, number>;
  learned: Record<string, number>;
  prefix?: string;
  disabled?: boolean;
  onCycle: (key: string, label: string, nextVal: number) => void;
}) {
  if (!items.length) return null;
  return (
    <div className="newsroom-taste__group">
      <span className="newsroom-taste__sub">{title}</span>
      <div className="newsroom-weight-chips">
        {items.map(({ key, label }) => {
          const exp = explicit[key] ?? 0;
          const lrn = learned[key] ?? 0;
          const nextVal = exp > 0 ? -2 : exp < 0 ? 0 : 2;
          const stateLabel = exp > 0 ? 'boosted' : exp < 0 ? 'dialed down' : 'normal';
          const nextAction = nextVal > 0 ? 'boost' : nextVal < 0 ? 'dial down' : 'reset';
          return (
            <button
              key={key}
              type="button"
              disabled={disabled}
              aria-label={`${prefix}${label}: ${stateLabel}, click to ${nextAction}`}
              className={`newsroom-weight-chip${exp > 0 ? ' is-boost' : exp < 0 ? ' is-less' : ''}`}
              onClick={() => onCycle(key, label, nextVal)}
            >
              <span>
                {prefix}
                {label}
              </span>
              {exp !== 0 ? (
                <strong>{exp > 0 ? `+${exp}` : exp}</strong>
              ) : lrn !== 0 ? (
                <em>auto {lrn > 0 ? `+${lrn.toFixed(1)}` : lrn.toFixed(1)}</em>
              ) : null}
            </button>
          );
        })}
      </div>
    </div>
  );
}

function BoardScopeChips({
  groupLabel,
  items,
  selected,
  disabled,
  onChange,
}: {
  groupLabel: string;
  items: readonly { key: string; label: string }[];
  selected: readonly string[];
  disabled: boolean;
  onChange: (next: string[]) => void;
}) {
  if (!items.length) return null;
  const allSelected = selected.length === 0;
  const toggleKey = (key: string) => {
    if (selected.includes(key)) {
      onChange(selected.filter((k) => k !== key));
    } else {
      onChange([...selected, key]);
    }
  };
  return (
    <div className="newsroom-taste__board-scope" role="group" aria-label={groupLabel}>
      <span className="prose-note">
        {allSelected ? 'Applies to all boards & sources (click boards to limit):' : `Selected (${selected.length}):`}
      </span>
      <div className="newsroom-weight-chips">
        <button
          type="button"
          disabled={disabled}
          aria-pressed={allSelected}
          className={`newsroom-weight-chip${allSelected ? ' is-boost' : ''}`}
          onClick={() => onChange([])}
        >
          All boards
        </button>
        {items.map(({ key, label }) => {
          const on = selected.includes(key);
          return (
            <button
              key={key}
              type="button"
              disabled={disabled}
              aria-pressed={on}
              className={`newsroom-weight-chip${on ? ' is-boost' : ''}`}
              onClick={() => toggleKey(key)}
            >
              {label}
            </button>
          );
        })}
      </div>
    </div>
  );
}

/**
 * Personal Feed Algorithm & AI Digest preferences section, mounted in Feed Space Settings and App Settings
 * so the reading screen stays distraction-free.
 */
export function FeedAlgorithmSection({ vaultId, standalone = false }: { vaultId?: string; standalone?: boolean }) {
  const viewOnly = useViewOnly();
  const toast = useToast();
  const { accountId } = useServices();
  const liveCards = useCardsSelect((v) => v.index.live);
  const vaults = useCardsSelect((v) => v.vaults);
  const currentVault = useMemo(() => (vaultId ? vaults.find((v) => v.id === vaultId) : undefined), [vaults, vaultId]);
  const [spaceFeeds, setSpaceFeeds] = useState<SpaceFeedItem[]>([]);

  const mountedRef = useRef(true);
  const loadReqRef = useRef(0);
  const profileSeqRef = useRef(0);
  const profileRef = useRef<FeedTasteProfile>(DEFAULT_FEED_TASTE_PROFILE);
  const lastConfirmedProfileRef = useRef<FeedTasteProfile>(DEFAULT_FEED_TASTE_PROFILE);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const [loading, setLoading] = useState(true);
  const [profileLoaded, setProfileLoaded] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [aiAvailable, setAiAvailable] = useState(true);
  const [usage, setUsage] = useState<FeedAiUsage | null>(null);
  const [enrichments, setEnrichments] = useState<FeedCardAi[]>([]);
  const [profile, setProfile] = useState<FeedTasteProfile>(DEFAULT_FEED_TASTE_PROFILE);

  const [promptDraft, setPromptDraft] = useState('');
  const [langDraft, setLangDraft] = useState('');
  const [serendipityDraft, setSerendipityDraft] = useState(0.15);
  const [autoDigestDraft, setAutoDigestDraft] = useState(false);
  const [autoDigestSourcesDraft, setAutoDigestSourcesDraft] = useState<string[]>([]);
  const [autoSummarizePostsDraft, setAutoSummarizePostsDraft] = useState(false);
  const [autoSummarizePostSourcesDraft, setAutoSummarizePostSourcesDraft] = useState<string[]>([]);
  const [autoSummarizeDraft, setAutoSummarizeDraft] = useState(false);
  const [autoSummarizeSourcesDraft, setAutoSummarizeSourcesDraft] = useState<string[]>([]);
  const [morningHourDraft, setMorningHourDraft] = useState('');
  const [morningPushDraft, setMorningPushDraft] = useState(false);
  const [saving, setSaving] = useState(false);

  const syncDraftsFromProfile = useCallback(
    (raw: FeedTasteProfile) => {
      const p: FeedTasteProfile = { ...DEFAULT_FEED_TASTE_PROFILE, ...raw };
      profileRef.current = p;
      lastConfirmedProfileRef.current = p;
      setProfile(p);
      setPromptDraft(p.interestPrompt);
      setLangDraft(p.lang);
      setSerendipityDraft(p.serendipity);
      setAutoDigestDraft(Boolean(p.autoDigest));
      setAutoDigestSourcesDraft(sanitizeSourceKeyList(p.autoDigestSources));
      setAutoSummarizePostsDraft(Boolean(p.autoSummarizePosts));
      setAutoSummarizePostSourcesDraft(sanitizeSourceKeyList(p.autoSummarizePostSources));
      setAutoSummarizeDraft(Boolean(p.autoSummarizeComments));
      setAutoSummarizeSourcesDraft(sanitizeSourceKeyList(p.autoSummarizeSources));
      setMorningHourDraft(p.morningBriefingHour != null ? String(p.morningBriefingHour) : '');
      setMorningPushDraft(Boolean(p.morningBriefingPush));
      updateFeedAutoSummarizePrefs(accountId, p);
    },
    [accountId],
  );

  const applyServerProfile = useCallback((raw: FeedTasteProfile, seq: number) => {
    const p: FeedTasteProfile = { ...DEFAULT_FEED_TASTE_PROFILE, ...raw };
    lastConfirmedProfileRef.current = p;
    if (!mountedRef.current || seq !== profileSeqRef.current) return;
    profileRef.current = p;
    setProfile(p);
  }, []);

  const load = useCallback(async () => {
    const reqId = ++loadReqRef.current;
    const profSeq = ++profileSeqRef.current;
    setLoading(true);
    setLoadError(null);
    try {
      const browserLang = defaultTargetLanguage(typeof navigator === 'undefined' ? 'en' : navigator.language);
      const res = await fetchFeedDigestState({ vaultId, limit: 200, lang: browserLang }, accountId);
      if (!mountedRef.current || reqId !== loadReqRef.current) return;
      setEnrichments(res.enrichments);
      setUsage(res.usage);
      setAiAvailable(res.aiAvailable);
      if (profSeq === profileSeqRef.current) syncDraftsFromProfile(res.profile);
      setProfileLoaded(true);
    } catch (err) {
      if (mountedRef.current && reqId === loadReqRef.current) {
        setLoadError(err instanceof Error ? err.message : 'Could not load feed algorithm preferences.');
      }
    } finally {
      if (mountedRef.current && reqId === loadReqRef.current) setLoading(false);
    }
  }, [vaultId, syncDraftsFromProfile]);

  useEffect(() => {
    if (viewOnly) return;
    void load();
  }, [load, viewOnly]);

  // Also load configured RSS/PTT feeds for this space so newly subscribed boards appear even before syncing cards.
  useEffect(() => {
    if (viewOnly || !vaultId || !currentVault || currentVault.encryption || currentVault.withheld || !isVaultAdmin(currentVault.role)) {
      setSpaceFeeds([]);
      return;
    }
    let cancelled = false;
    void listSpaceFeeds(vaultId)
      .then((list) => {
        if (!cancelled && mountedRef.current) setSpaceFeeds(list);
      })
      .catch(() => {
        if (!cancelled && mountedRef.current) setSpaceFeeds([]);
      });
    return () => {
      cancelled = true;
    };
  }, [viewOnly, vaultId, currentVault?.id, currentVault?.encryption, currentVault?.withheld, currentVault?.role]);

  const canMutate = !viewOnly && profileLoaded && !loadError && !loading;

  const allowedVaultIds = useMemo(() => {
    const ids = new Set<string>();
    const relevant = vaultId ? (currentVault ? [currentVault] : []) : vaults;
    for (const v of relevant) {
      if (v.encryption || v.lock === 'pin' || v.pin || v.hidden || v.members_need_pin || v.withheld || !vaultAllowsCloudTranslate(v)) continue;
      ids.add(v.id);
    }
    return ids;
  }, [vaults, vaultId, currentVault]);

  const feedCards = useMemo(
    () =>
      liveCards.filter(
        (c) =>
          c.type !== 'tag' &&
          !c.deleted &&
          !c.archived &&
          !c.template &&
          !!c.feed &&
          allowedVaultIds.has(c.vaultId),
      ),
    [liveCards, allowedVaultIds],
  );

  const knownLabels = useMemo(() => {
    const map = new Map<string, string>();
    for (const e of enrichments) {
      for (const lbl of e.labels) {
        const k = feedLabelKey(lbl);
        if (k && !map.has(k)) map.set(k, lbl);
      }
    }
    for (const k of [...Object.keys(profile.labelWeights), ...Object.keys(profile.learnedLabels)]) {
      if (!map.has(k)) map.set(k, k);
    }
    return [...map.entries()].slice(0, 24).map(([key, label]) => ({ key, label }));
  }, [enrichments, profile.labelWeights, profile.learnedLabels]);

  const knownAuthors = useMemo(() => {
    const set = new Set<string>([...Object.keys(profile.authorWeights), ...Object.keys(profile.learnedAuthors)]);
    return [...set].slice(0, 16).map((key) => ({ key, label: key }));
  }, [profile.authorWeights, profile.learnedAuthors]);

  const { knownSources, learnedSourceScores } = useMemo(() => {
    const now = Date.now();
    const keys = new Set<string>([
      ...Object.keys(profile.sourceWeights ?? {}),
      ...Object.keys(profile.sourceStats ?? {}),
      ...(profile.autoDigestSources ?? []),
      ...(profile.autoSummarizePostSources ?? []),
      ...(profile.autoSummarizeSources ?? []),
      ...autoDigestSourcesDraft,
      ...autoSummarizePostSourcesDraft,
      ...autoSummarizeSourcesDraft,
    ]);
    for (const sf of spaceFeeds) {
      // Dcard push bridges expand into individual configured `dcard:<board>` keys below.
      if (sf.kind === 'push' && sf.platform === 'dcard') continue;
      const k = spaceFeedSourceKey(sf);
      if (k) keys.add(k);
    }
    const relevantVaults = vaultId ? (currentVault ? [currentVault] : []) : vaults;
    for (const v of relevantVaults) {
      if (!allowedVaultIds.has(v.id)) continue;
      for (const alias of v.chat?.feed?.dcardBoards ?? []) {
        const norm = normalizeSourceKey(`dcard:${alias}`);
        if (norm) keys.add(norm);
      }
    }
    for (const c of feedCards) {
      if (c.type === 'tag') continue;
      const k = feedSourceKey(c.feed);
      if (k) keys.add(k);
    }
    const scores: Record<string, number> = {};
    for (const [k, stat] of Object.entries(profile.sourceStats ?? {})) {
      const { a, b } = decayedSourceStat(stat, now);
      if (a + b > 4.2) {
        const s = Math.round((a / (a + b) - 0.5) * 4 * 100) / 100;
        if (Math.abs(s) >= 0.08) scores[k] = s;
      }
    }
    const items = [...keys].slice(0, 32).map((key) => ({ key, label: formatFeedSourceKeyLabel(key) || key }));
    return { knownSources: items, learnedSourceScores: scores };
  }, [
    profile.sourceWeights,
    profile.sourceStats,
    profile.autoDigestSources,
    profile.autoSummarizePostSources,
    profile.autoSummarizeSources,
    autoDigestSourcesDraft,
    autoSummarizePostSourcesDraft,
    autoSummarizeSourcesDraft,
    spaceFeeds,
    vaultId,
    currentVault,
    vaults,
    allowedVaultIds,
    feedCards,
  ]);

  const readingPace = useMemo(
    () => computeAdaptiveReadingPace(profile.readingBudget ?? DEFAULT_FEED_READING_BUDGET),
    [profile.readingBudget],
  );

  const kindItems = useMemo(
    () => FEED_CONTENT_KINDS.map((k: FeedContentKind) => ({ key: k, label: FEED_KIND_LABELS[k] })),
    [],
  );

  const langOptions = useMemo(() => {
    const base = [
      { code: '', label: 'Follow browser language' },
      ...TRANSLATE_LANGUAGES.map((l) => ({ code: l.code, label: l.label })),
    ];
    if (langDraft && !base.some((o) => o.code === langDraft)) {
      base.push({ code: langDraft, label: langDraft });
    }
    return base;
  }, [langDraft]);

  const handleSave = async (e: FormEvent) => {
    e.preventDefault();
    if (saving || !canMutate) return;
    const seq = ++profileSeqRef.current;
    setSaving(true);
    try {
      const parsedHour = morningHourDraft === '' ? null : Number(morningHourDraft);
      const tzOffsetMinutes = Math.round(-new Date().getTimezoneOffset());
      const tz = browserTimeZone();
      const res = await saveFeedTasteProfile({
        interestPrompt: promptDraft,
        lang: langDraft,
        serendipity: serendipityDraft,
        ...(aiAvailable
          ? {
              autoDigest: autoDigestDraft,
              autoDigestSources: autoDigestSourcesDraft,
              autoSummarizePosts: autoSummarizePostsDraft,
              autoSummarizePostSources: autoSummarizePostSourcesDraft,
              autoSummarizeComments: autoSummarizeDraft,
              autoSummarizeSources: autoSummarizeSourcesDraft,
              morningBriefingHour: parsedHour,
              tzOffsetMinutes,
              ...(tz ? { timeZone: tz } : {}),
              morningBriefingPush: parsedHour !== null ? morningPushDraft : false,
            }
          : {}),
      });
      if (!mountedRef.current) return;
      if (seq === profileSeqRef.current) syncDraftsFromProfile(res.profile);
      toast('Algorithm preferences saved');
    } catch (err) {
      if (mountedRef.current) toast(err instanceof Error ? err.message : 'Could not save preferences.');
    } finally {
      if (mountedRef.current) setSaving(false);
    }
  };

  const weightQueueRef = useRef<Promise<void>>(Promise.resolve());
  const adjustWeight = (
    bucket: 'labelWeights' | 'authorWeights' | 'kindWeights' | 'sourceWeights',
    rawKey: string,
    nextVal: number,
    toastLabel: string,
  ): Promise<void> => {
    if (!canMutate) return Promise.resolve();
    const key =
      bucket === 'authorWeights'
        ? feedAuthorKey(rawKey)
        : bucket === 'labelWeights'
          ? feedLabelKey(rawKey)
          : bucket === 'sourceWeights'
            ? normalizeSourceKey(rawKey)
            : rawKey;
    if (!key) return Promise.resolve();
    const targetAccountId = accountId;
    const seq = ++profileSeqRef.current;
    const cur = profileRef.current;
    const curBucketMap = cur[bucket] ?? {};
    const nextMapSnapshot = { ...curBucketMap };
    if (nextVal === 0) delete nextMapSnapshot[key];
    else nextMapSnapshot[key] = nextVal;
    const optimistic = { ...cur, [bucket]: nextMapSnapshot };
    profileRef.current = optimistic;
    setProfile(optimistic);

    // Serialize weight saves so rapid toggles in the same bucket never overwrite each other on the server.
    const run = async () => {
      if (targetAccountId && targetAccountId !== 'local' && getRequestAccount() !== targetAccountId) return;
      const latestBucketMap = { ...(profileRef.current[bucket] ?? {}) };
      try {
        const res = await saveFeedTasteProfile({ [bucket]: latestBucketMap }, targetAccountId);
        applyServerProfile(res.profile, seq);
        if (mountedRef.current) toast(toastLabel);
      } catch (err) {
        if (seq === profileSeqRef.current) {
          const confirmed = lastConfirmedProfileRef.current;
          profileRef.current = confirmed;
          if (mountedRef.current) setProfile(confirmed);
        }
        if (mountedRef.current) toast(err instanceof Error ? err.message : 'Could not update weight.');
      }
    };
    const queued = weightQueueRef.current.then(run, run);
    weightQueueRef.current = queued;
    return queued;
  };

  const handleResetLearned = async () => {
    if (!canMutate || saving) return;
    const seq = ++profileSeqRef.current;
    setSaving(true);
    try {
      const res = await saveFeedTasteProfile({ resetLearned: true });
      if (mountedRef.current) {
        resetFeedSignalsSession();
        applyServerProfile(res.profile, seq);
        toast('Cleared learned reading signals');
      }
    } catch (err) {
      if (mountedRef.current) toast(err instanceof Error ? err.message : 'Could not reset signals.');
    } finally {
      if (mountedRef.current) setSaving(false);
    }
  };

  if (viewOnly) {
    if (!standalone) return null;
    return (
      <Section title="Feed algorithm">
        <p className="prose-note">Turn off view-only mode to change feed algorithm preferences.</p>
      </Section>
    );
  }

  return (
    <Section title="Feed algorithm">
      <div id="feed-algorithm" className="newsroom-taste newsroom-taste--settings">
        <div className="newsroom-taste__head">
          <p className="prose-note">
            Applies across your Feed Spaces. Tell your For You feed what you want more or less of; pins, opens, and votes also tune ranking automatically.
          </p>
          {usage && (
            <span className="newsroom-quota" title={`Resets at ${usage.resetsAt}`}>
              AI today: {usage.used}/{usage.limit}
            </span>
          )}
        </div>

        {loadError && (
          <div className="feed-cfg__load-error" role="alert">
            <span className="feed-cfg__error">{loadError}</span>
            <button type="button" className="btn btn--quiet" onClick={() => void load()}>
              Retry
            </button>
          </div>
        )}

        <form className="newsroom-taste__form" onSubmit={(e) => void handleSave(e)}>
          <label className="feed-cfg__mute-field">
            <span>What do you want to read? (plain-English interest prompt)</span>
            <textarea
              className="text-input newsroom-taste__prompt"
              rows={2}
              aria-label="Interest prompt"
              placeholder="e.g. More deep engineering breakdowns, camera/ISP tech, and close friends' updates; less crypto hype and promos"
              value={promptDraft}
              onChange={(e) => setPromptDraft(e.target.value)}
            />
          </label>

          <div className="newsroom-taste__row">
            <label className="feed-cfg__mute-field">
              <span>AI labels &amp; summaries language</span>
              <select aria-label="Digest language" value={langDraft} onChange={(e) => setLangDraft(e.target.value)}>
                {langOptions.map((opt) => (
                  <option key={opt.code || 'auto'} value={opt.code}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </label>

            <label className="feed-cfg__mute-field">
              <span>Serendipity / Exploration ({Math.round(serendipityDraft * 100)}%)</span>
              <input
                type="range"
                min={0}
                max={0.5}
                step={0.05}
                aria-label="Serendipity"
                value={serendipityDraft}
                onChange={(e) => setSerendipityDraft(Number(e.target.value))}
              />
            </label>
          </div>

          {aiAvailable && (
            <div className="newsroom-taste__automation">
              <span className="newsroom-taste__sub">Hands-free automation (Gemma 4)</span>
              <label className="newsroom-toggle-row">
                <input
                  type="checkbox"
                  aria-label="Background AI auto-digest"
                  disabled={!canMutate || saving}
                  checked={autoDigestDraft}
                  onChange={(e) => setAutoDigestDraft(e.target.checked)}
                />
                <span>
                  Auto-digest new feed posts in the background{' '}
                  <small className="prose-note">(reuses shared public cache for 0 quota; pauses at 20 calls remaining)</small>
                </span>
              </label>

              {autoDigestDraft && (
                <BoardScopeChips
                  groupLabel="Auto-digest boards"
                  items={knownSources}
                  selected={autoDigestSourcesDraft}
                  disabled={!canMutate || saving}
                  onChange={setAutoDigestSourcesDraft}
                />
              )}

              <label className="newsroom-toggle-row">
                <input
                  type="checkbox"
                  aria-label="Auto-summarize post on open"
                  disabled={!canMutate || saving}
                  checked={autoSummarizePostsDraft}
                  onChange={(e) => setAutoSummarizePostsDraft(e.target.checked)}
                />
                <span>
                  Auto-summarize post when opening a post{' '}
                  <small className="prose-note">(120+ chars · reuses shared cache for 0 quota when available)</small>
                </span>
              </label>

              {autoSummarizePostsDraft && (
                <BoardScopeChips
                  groupLabel="Auto-summarize post boards"
                  items={knownSources}
                  selected={autoSummarizePostSourcesDraft}
                  disabled={!canMutate || saving}
                  onChange={setAutoSummarizePostSourcesDraft}
                />
              )}

              <label className="newsroom-toggle-row">
                <input
                  type="checkbox"
                  aria-label="Auto-summarize comments on open"
                  disabled={!canMutate || saving}
                  checked={autoSummarizeDraft}
                  onChange={(e) => setAutoSummarizeDraft(e.target.checked)}
                />
                <span>
                  Auto-summarize comments when opening a post{' '}
                  <small className="prose-note">(5+ comments · reuses shared cache for 0 quota when available)</small>
                </span>
              </label>

              {autoSummarizeDraft && (
                <BoardScopeChips
                  groupLabel="Auto-summarize comment boards"
                  items={knownSources}
                  selected={autoSummarizeSourcesDraft}
                  disabled={!canMutate || saving}
                  onChange={setAutoSummarizeSourcesDraft}
                />
              )}

              <div className="newsroom-taste__row">
                <label className="feed-cfg__mute-field">
                  <span>Scheduled Morning Briefing (local time)</span>
                  <select
                    aria-label="Morning briefing hour"
                    disabled={!canMutate || saving}
                    value={morningHourDraft}
                    onChange={(e) => {
                      setMorningHourDraft(e.target.value);
                      if (e.target.value === '') setMorningPushDraft(false);
                    }}
                  >
                    <option value="">Off</option>
                    {BRIEFING_HOURS.map((h) => (
                      <option key={h.value} value={h.value}>
                        Daily at {h.label}
                      </option>
                    ))}
                  </select>
                </label>

                <label
                  className={`newsroom-toggle-row newsroom-toggle-row--inline${morningHourDraft === '' ? ' is-disabled' : ''}`}
                >
                  <input
                    type="checkbox"
                    aria-label="Morning briefing push notification"
                    disabled={!canMutate || saving || morningHourDraft === ''}
                    checked={morningHourDraft !== '' && morningPushDraft}
                    onChange={(e) => setMorningPushDraft(e.target.checked)}
                  />
                  <span>Send push notification when ready</span>
                </label>
              </div>
            </div>
          )}

          <div className="newsroom-taste__actions">
            <button type="submit" className="btn btn--primary" disabled={!canMutate || saving}>
              {saving ? 'Saving…' : 'Save algorithm preferences'}
            </button>
            <button
              type="button"
              className="btn btn--quiet"
              disabled={!canMutate || saving}
              onClick={() => void handleResetLearned()}
            >
              Reset learned signals
            </button>
          </div>
        </form>

        {readingPace.dailyReads > 0 && (
          <div className="newsroom-pace-pill">
            <strong>Adaptive pace:</strong>{' '}
            <span>
              {readingPace.pace === 'light' ? 'Light' : readingPace.pace === 'avid' ? 'Avid' : 'Steady'} reader (~
              {readingPace.dailyReads} {readingPace.dailyReads === 1 ? 'post' : 'posts'}/day) · auto-tuning board priority, keywords &amp; poll freshness
            </span>
          </div>
        )}

        <WeightChipGroup
          title="Boards & sources (click to cycle Boost / Normal / Less)"
          items={knownSources}
          explicit={profile.sourceWeights ?? {}}
          learned={learnedSourceScores}
          disabled={!canMutate}
          onCycle={(key, label, nextVal) =>
            void adjustWeight(
              'sourceWeights',
              key,
              nextVal,
              nextVal > 0 ? `Boosted ${label}` : nextVal < 0 ? `Dialed down ${label}` : `Reset ${label}`,
            )
          }
        />
        <WeightChipGroup
          title="Content kinds (click to cycle Boost / Normal / Less)"
          items={kindItems}
          explicit={profile.kindWeights}
          learned={profile.learnedKinds}
          disabled={!canMutate}
          onCycle={(key, label, nextVal) =>
            void adjustWeight(
              'kindWeights',
              key,
              nextVal,
              nextVal > 0 ? `Boosted ${label}` : nextVal < 0 ? `Dialed down ${label}` : `Reset ${label}`,
            )
          }
        />
        <WeightChipGroup
          title="Topic labels (click to cycle Boost / Normal / Less)"
          items={knownLabels}
          explicit={profile.labelWeights}
          learned={profile.learnedLabels}
          prefix="#"
          disabled={!canMutate}
          onCycle={(_key, label, nextVal) =>
            void adjustWeight(
              'labelWeights',
              label,
              nextVal,
              nextVal > 0 ? `Boosted #${label}` : nextVal < 0 ? `Dialed down #${label}` : `Reset #${label}`,
            )
          }
        />
        <WeightChipGroup
          title="Authors & sources (explicit + learned)"
          items={knownAuthors}
          explicit={profile.authorWeights}
          learned={profile.learnedAuthors}
          prefix="@"
          disabled={!canMutate}
          onCycle={(key, _label, nextVal) =>
            void adjustWeight(
              'authorWeights',
              key,
              nextVal,
              nextVal > 0 ? `Boosted @${key}` : nextVal < 0 ? `Dialed down @${key}` : `Reset @${key}`,
            )
          }
        />
      </div>
    </Section>
  );
}
