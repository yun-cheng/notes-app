import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { isFeedSpace, isVaultAdmin, parseVaultChatSettings, type SpaceFeedSettings } from '../domain/chatSettings';
import { vaultAllowsFeedAi } from '../domain/privacyTiers';
import {
  computeAdaptiveReadingPace,
  decayedSourceStat,
  DEFAULT_FEED_READING_BUDGET,
  feedSourceKey,
  formatFeedSourceKeyLabel,
  normalizeSourceKey,
} from '../domain/feedAdaptive';
import {
  canonicalFeedLang,
  DEFAULT_FEED_TASTE_PROFILE,
  FEED_CONTENT_KINDS,
  FEED_KIND_LABELS,
  FEED_SUMMARY_LANG_AUTO,
  feedAuthorKey,
  feedLabelKey,
  isSourceAutoSummarizeEnabled,
  boardAi,
  MAX_CHOSEN_SOURCES,
  NO_MORE_SOURCES,
  noRoomForSources,
  resolveFeedSpaceDefaultLang,
  sourceKeySupportsComments,
  spaceFeedSourceKey,
  toggleBatchAutoSummarize,
  togglePerBoardAutoSummarize,
  type FeedCardAi,
  type FeedContentKind,
  type FeedTasteProfile,
} from '../domain/feedDigest';
import { useCardsSelect, useServices } from '../state/CardsContext';
import { fetchFeedDigestState, getRequestAccount, listSpaceFeeds, saveFeedTasteProfile, type SpaceFeedItem } from '../sync/http';
import type { FeedAiUsage } from '../sync/protocol';
import { useVaultSaver } from './AiAccessField';
import { Section } from './components';
import { clearCachedFeedCardAiForVault, updateFeedAutoSummarizePrefs } from './feedAutoSummarizePrefs';
import { clearCachedCommentSummaries, clearFeedCommentsCacheForVault } from './feedCommentsCache';
import { clearFeedDigestCacheForVault, patchFeedDigestCacheProfile, unlockedPrivateFeedSpaces } from './feedDigestCache';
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

/** How many boards are listed one by one. What's done to all of them goes for the rest too. */
const SOURCES_SHOWN = 32;

type BoardAiKind = 'digest' | 'post' | 'comments';

function PerBoardAiList({
  items,
  profile,
  scopedToSpace,
  disabled,
  savingKeys,
  onToggleBoard,
  onToggleAll,
}: {
  items: readonly { key: string; label: string }[];
  profile: FeedTasteProfile;
  scopedToSpace: boolean;
  disabled: boolean;
  savingKeys: Record<string, number>;
  onToggleBoard: (key: string, label: string, kind: BoardAiKind, nextOn: boolean) => void;
  onToggleAll: (kind: BoardAiKind, nextOn: boolean) => void;
}) {
  if (!items.length) {
    return (
      <p className="prose-note">
        {scopedToSpace
          ? 'Add boards in Sources & sync to configure per-board AI summaries for this space.'
          : 'Add boards in a Feed Space’s Sources & sync settings to configure per-board AI summaries.'}
      </p>
    );
  }

  const shown = items.slice(0, SOURCES_SHOWN);
  const commentItems = items.filter((item) => sourceKeySupportsComments(item.key)).slice(0, SOURCES_SHOWN);
  // Only so many can be chosen by name. With no room for the rest, some on counts as all on, so they can be turned off again.
  const allOn = (list: typeof items, enabled: boolean | undefined, chosen: readonly string[] | undefined) => {
    const on = list.filter((item) => isSourceAutoSummarizeEnabled(enabled, chosen, item.key)).length;
    return on > 0 && (on === list.length || (chosen?.length ?? 0) >= MAX_CHOSEN_SOURCES);
  };
  const allDigestOn = allOn(shown, profile.autoDigest, profile.autoDigestSources);
  const allPostOn = allOn(shown, profile.autoSummarizePosts, profile.autoSummarizePostSources);
  const allCommentsOn = allOn(commentItems, profile.autoSummarizeComments, profile.autoSummarizeSources);
  const batchBusy = !!savingKeys['__all__:digest'] || !!savingKeys['__all__:post'] || !!savingKeys['__all__:comments'];

  return (
    <div className="newsroom-board-ai" role="region" aria-label="Per-board AI summaries">
      <p className="prose-note newsroom-board-ai__hint">
        <strong>Auto-digest</strong> runs in the background (pauses at 20 calls left) · <strong>Post on open</strong>{' '}
        (120+ chars) · <strong>Comments on open</strong> (5+ comments) · Shared cache uses 0 quota.
      </p>
      {items.length >= 2 && (
        <div className="newsroom-board-ai__all" role="group" aria-label="Toggle AI summaries for all boards shown">
          <span className="newsroom-board-ai__all-label">
            {scopedToSpace ? `All in this space (${items.length})` : `All boards (${items.length})`}
          </span>
          <div className="feed-cfg__ai-row">
            <button
              type="button"
              aria-pressed={allDigestOn}
              aria-label={`Background auto-digest for all ${scopedToSpace ? 'boards in this space' : 'boards'}`}
              disabled={disabled || batchBusy}
              className={`feed-cfg__ai-pill${allDigestOn ? ' is-active' : ''}`}
              onClick={() => onToggleAll('digest', !allDigestOn)}
            >
              Auto-digest
            </button>
            <button
              type="button"
              aria-pressed={allPostOn}
              aria-label={`Auto-summarize post on open for all ${scopedToSpace ? 'boards in this space' : 'boards'}`}
              disabled={disabled || batchBusy}
              className={`feed-cfg__ai-pill${allPostOn ? ' is-active' : ''}`}
              onClick={() => onToggleAll('post', !allPostOn)}
            >
              Post on open
            </button>
            {commentItems.length > 0 && (
              <button
                type="button"
                aria-pressed={allCommentsOn}
                aria-label={`Auto-summarize comments on open for all ${scopedToSpace ? 'boards in this space' : 'boards'}`}
                disabled={disabled || batchBusy}
                className={`feed-cfg__ai-pill${allCommentsOn ? ' is-active' : ''}`}
                onClick={() => onToggleAll('comments', !allCommentsOn)}
              >
                Comments on open
              </button>
            )}
          </div>
        </div>
      )}
      <ul className="feed-cfg__dcard-ai-list">
        {shown.map(({ key, label }) => {
          const digestOn = isSourceAutoSummarizeEnabled(profile.autoDigest, profile.autoDigestSources, key);
          const postOn = isSourceAutoSummarizeEnabled(profile.autoSummarizePosts, profile.autoSummarizePostSources, key);
          const commentsOn = isSourceAutoSummarizeEnabled(profile.autoSummarizeComments, profile.autoSummarizeSources, key);
          const supportsComments = sourceKeySupportsComments(key);
          return (
            <li key={key} className="feed-cfg__dcard-ai-row newsroom-board-ai__row">
              <span className="feed-cfg__dcard-ai-name">{label}</span>
              <div className="feed-cfg__ai-row" role="group" aria-label={`AI summaries for ${label}`}>
                <button
                  type="button"
                  aria-pressed={digestOn}
                  aria-label={`Background auto-digest for ${label}`}
                  title="Auto-digest new posts in the background (pauses at 20 calls remaining; shared cache = 0 quota)"
                  disabled={disabled || batchBusy || !!savingKeys[`${key}:digest`]}
                  className={`feed-cfg__ai-pill${digestOn ? ' is-active' : ''}`}
                  onClick={() => onToggleBoard(key, label, 'digest', !digestOn)}
                >
                  Auto-digest
                </button>
                <button
                  type="button"
                  aria-pressed={postOn}
                  aria-label={`Auto-summarize post on open for ${label}`}
                  title="Auto-summarize the post when you click inside (120+ chars; shared cache = 0 quota)"
                  disabled={disabled || batchBusy || !!savingKeys[`${key}:post`]}
                  className={`feed-cfg__ai-pill${postOn ? ' is-active' : ''}`}
                  onClick={() => onToggleBoard(key, label, 'post', !postOn)}
                >
                  Post on open
                </button>
                {supportsComments && (
                  <button
                    type="button"
                    aria-pressed={commentsOn}
                    aria-label={`Auto-summarize comments on open for ${label}`}
                    title="Auto-summarize comments when you click inside (5+ comments; shared cache = 0 quota)"
                    disabled={disabled || batchBusy || !!savingKeys[`${key}:comments`]}
                    className={`feed-cfg__ai-pill${commentsOn ? ' is-active' : ''}`}
                    onClick={() => onToggleBoard(key, label, 'comments', !commentsOn)}
                  >
                    Comments on open
                  </button>
                )}
              </div>
            </li>
          );
        })}
      </ul>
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
  const services = useServices();
  const { accountId } = services;
  const saveVault = useVaultSaver();
  const liveCards = useCardsSelect((v) => v.index.live);
  const vaults = useCardsSelect((v) => v.vaults);
  const locked = useCardsSelect((v) => v.locked);
  const currentVault = useMemo(() => (vaultId ? vaults.find((v) => v.id === vaultId) : undefined), [vaults, vaultId]);
  const [spaceFeeds, setSpaceFeeds] = useState<SpaceFeedItem[]>([]);
  const [configuredSources, setConfiguredSources] = useState<Array<{ vaultId: string; key: string }>>([]);
  const [savingSpaceLang, setSavingSpaceLang] = useState(false);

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
  const [morningHourDraft, setMorningHourDraft] = useState('');
  const [morningPushDraft, setMorningPushDraft] = useState(false);
  const [saving, setSaving] = useState(false);
  const [aiSavingKeys, setAiSavingKeys] = useState<Record<string, number>>({});

  const syncDraftsFromProfile = useCallback(
    (raw: FeedTasteProfile) => {
      const p: FeedTasteProfile = { ...DEFAULT_FEED_TASTE_PROFILE, ...raw };
      profileRef.current = p;
      lastConfirmedProfileRef.current = p;
      setProfile(p);
      setPromptDraft(p.interestPrompt);
      setLangDraft(p.lang);
      setSerendipityDraft(p.serendipity);
      setMorningHourDraft(p.morningBriefingHour != null ? String(p.morningBriefingHour) : '');
      setMorningPushDraft(Boolean(p.morningBriefingPush));
      updateFeedAutoSummarizePrefs(accountId, p);
    },
    [accountId],
  );

  useEffect(() => {
    setAiSavingKeys({});
    setConfiguredSources([]);
  }, [accountId]);

  const applyServerProfile = useCallback(
    (raw: FeedTasteProfile, seq: number, targetAccountId?: string) => {
      if (targetAccountId && targetAccountId !== 'local' && getRequestAccount() !== targetAccountId) return;
      const p: FeedTasteProfile = { ...DEFAULT_FEED_TASTE_PROFILE, ...raw };
      lastConfirmedProfileRef.current = p;
      if (seq !== profileSeqRef.current) return;
      profileRef.current = p;
      const acct = targetAccountId ?? accountId;
      updateFeedAutoSummarizePrefs(acct, p);
      patchFeedDigestCacheProfile(acct, p, { rerankAll: true });
      if (!mountedRef.current) return;
      setProfile(p);
    },
    [accountId],
  );

  const draftsOfRef = useRef('');
  // A space unlocked or locked with this page open changes what may be named on it. Loading again for that takes only the names,
  // and leaves alone the choices, being saved or not, and what's being typed.
  const privateKey = vaultId ? '' : unlockedPrivateFeedSpaces(vaults, locked).join(',');
  const load = useCallback(async () => {
    const reqId = ++loadReqRef.current;
    const draftsOf = `${accountId}|${vaultId ?? ''}`;
    const again = draftsOfRef.current === draftsOf;
    const profSeq = again ? profileSeqRef.current : ++profileSeqRef.current;
    if (!again) setLoading(true);
    setLoadError(null);
    try {
      const browserLang = defaultTargetLanguage(typeof navigator === 'undefined' ? 'en' : navigator.language);
      const res = await fetchFeedDigestState({ vaultId, limit: 200, lang: browserLang, privateSpaces: privateKey.split(',').filter(Boolean) }, accountId);
      if (!mountedRef.current || reqId !== loadReqRef.current) return;
      setEnrichments(res.enrichments);
      setUsage(res.usage);
      setAiAvailable(res.aiAvailable);
      setConfiguredSources(res.configuredSources ?? []);
      if (!again && profSeq === profileSeqRef.current) syncDraftsFromProfile(res.profile);
      draftsOfRef.current = draftsOf;
      setProfileLoaded(true);
    } catch (err) {
      // What was loaded before still holds.
      if (mountedRef.current && reqId === loadReqRef.current && !again) {
        setLoadError(err instanceof Error ? err.message : 'Could not load feed algorithm preferences.');
      }
    } finally {
      if (mountedRef.current && reqId === loadReqRef.current) setLoading(false);
    }
  }, [vaultId, accountId, privateKey, syncDraftsFromProfile]);

  useEffect(() => {
    if (viewOnly) return;
    void load();
  }, [load, viewOnly]);

  // Load configured RSS/PTT feeds for this space so newly subscribed boards appear even before syncing cards.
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
  }, [viewOnly, vaultId, accountId, currentVault?.id, currentVault?.encryption, currentVault?.withheld, currentVault?.role]);

  const canMutate = !viewOnly && profileLoaded && !loadError && !loading;
  const spaceCloudAiAllowed =
    !vaultId || vaultAllowsFeedAi(currentVault);

  // The spaces whose boards may be named here: those that allow AI and aren't locked now.
  const allOpenVaultIds = useMemo(
    () => new Set(vaults.filter((v) => vaultAllowsFeedAi(v) && !locked.has(v.id)).map((v) => v.id)),
    [vaults, locked],
  );
  // A space locked with this page open: its summaries go at once, even if loading again fails.
  useEffect(() => {
    if (!vaultId) setEnrichments((cur) => (cur.every((e) => allOpenVaultIds.has(e.vaultId)) ? cur : cur.filter((e) => allOpenVaultIds.has(e.vaultId))));
  }, [vaultId, allOpenVaultIds]);
  // Weights, set or learned, don't say from which space. While a private one is locked, only those also in an unlocked one are shown.
  const someLocked = vaults.some((v) => isFeedSpace(v) && locked.has(v.id));

  // Scoped vault IDs for DISPLAY: when `vaultId` is set, strictly THIS Space only (even if Cloud AI is off, so zero-AI board
  // ranking weights still work, while never bleeding Dcard or other Spaces' boards into a PTT Space).
  const scopedVaultIds = useMemo(() => {
    if (!vaultId) return allOpenVaultIds;
    return currentVault && !currentVault.encryption && !currentVault.withheld ? new Set([vaultId]) : new Set<string>();
  }, [vaultId, currentVault, allOpenVaultIds]);

  const scopedFeedCards = useMemo(
    () =>
      liveCards.filter(
        (c) =>
          c.type !== 'tag' &&
          !c.deleted &&
          !c.archived &&
          !c.template &&
          !!c.feed &&
          scopedVaultIds.has(c.vaultId),
      ),
    [liveCards, scopedVaultIds],
  );

  // Active open-space source keys (strictly filtered to `allOpenVaultIds` so locked, encrypted and no-AI spaces never leak).
  const openSpaceSourceKeys = useMemo(() => {
    const keys = new Set<string>();
    if (!vaultId || allOpenVaultIds.has(vaultId)) {
      for (const sf of spaceFeeds) {
        if (sf.kind === 'push' && sf.platform === 'dcard' && (currentVault?.chat?.feed?.dcardBoards?.length ?? 0) > 0) {
          continue;
        }
        const k = spaceFeedSourceKey(sf);
        if (k) keys.add(k);
      }
    }
    for (const cs of configuredSources) {
      if (cs.key && allOpenVaultIds.has(cs.vaultId)) keys.add(cs.key);
    }
    for (const v of vaults) {
      if (!allOpenVaultIds.has(v.id)) continue;
      for (const alias of v.chat?.feed?.dcardBoards ?? []) {
        const norm = normalizeSourceKey(`dcard:${alias}`);
        if (norm) keys.add(norm);
      }
    }
    for (const c of liveCards) {
      if (c.type === 'tag' || c.deleted || c.archived || c.template || !c.feed || !allOpenVaultIds.has(c.vaultId)) continue;
      const k = feedSourceKey(c.feed);
      if (k) keys.add(k);
    }
    return [...keys];
  }, [vaultId, spaceFeeds, configuredSources, currentVault, vaults, allOpenVaultIds, liveCards]);

  // Full cross-space source key inventory (internal only) so turning OFF a board from `"All boards"` (`[]`)
  // keeps boards in other Feed Spaces enabled instead of collapsing to `false`.
  // Active open-space boards come FIRST so historical `sourceWeights`/`sourceStats` never push active boards past caps.
  const allUserSourceKeys = useMemo(() => {
    const keys = new Set<string>(openSpaceSourceKeys);
    // Locked spaces' too, or turning one board off would turn theirs off with it.
    for (const cs of configuredSources) if (cs.key) keys.add(cs.key);
    for (const v of vaults) {
      for (const alias of vaultAllowsFeedAi(v) ? (v.chat?.feed?.dcardBoards ?? []) : []) {
        const norm = normalizeSourceKey(`dcard:${alias}`);
        if (norm) keys.add(norm);
      }
    }
    for (const k of profile.autoDigestSources ?? []) keys.add(k);
    for (const k of profile.autoSummarizePostSources ?? []) keys.add(k);
    for (const k of profile.autoSummarizeSources ?? []) keys.add(k);
    for (const k of Object.keys(profile.sourceWeights ?? {})) keys.add(k);
    for (const k of Object.keys(profile.sourceStats ?? {})) keys.add(k);
    return [...keys];
  }, [
    openSpaceSourceKeys,
    configuredSources,
    vaults,
    profile.autoDigestSources,
    profile.autoSummarizePostSources,
    profile.autoSummarizeSources,
    profile.sourceWeights,
    profile.sourceStats,
  ]);

  const knownLabels = useMemo(() => {
    const map = new Map<string, string>();
    for (const e of enrichments) {
      if (vaultId ? e.vaultId !== vaultId : !allOpenVaultIds.has(e.vaultId)) continue;
      for (const lbl of e.labels) {
        const k = feedLabelKey(lbl);
        if (k && !map.has(k)) map.set(k, lbl);
      }
    }
    if (!vaultId && !someLocked) {
      for (const k of [...Object.keys(profile.labelWeights), ...Object.keys(profile.learnedLabels)]) {
        if (!map.has(k)) map.set(k, k);
      }
    }
    return [...map.entries()].slice(0, 24).map(([key, label]) => ({ key, label }));
  }, [enrichments, vaultId, allOpenVaultIds, someLocked, profile.labelWeights, profile.learnedLabels]);

  const knownAuthors = useMemo(() => {
    const set = new Set<string>();
    if (vaultId || someLocked) {
      for (const c of scopedFeedCards) {
        if (c.type === 'tag') continue;
        const k = feedAuthorKey(c.feed?.author || '');
        if (k && (profile.authorWeights[k] || profile.learnedAuthors[k])) set.add(k);
      }
    } else {
      for (const k of [...Object.keys(profile.authorWeights), ...Object.keys(profile.learnedAuthors)]) {
        set.add(k);
      }
    }
    return [...set].slice(0, 16).map((key) => ({ key, label: key }));
  }, [vaultId, someLocked, scopedFeedCards, profile.authorWeights, profile.learnedAuthors]);

  // Visible boards/sources: strictly THIS Space when `vaultId` is set (zero cross-space Dcard/PTT bleed),
  // or all open Feed Spaces on global `/settings/feeds`.
  const { knownSources, learnedSourceScores } = useMemo(() => {
    const now = Date.now();
    const keys = new Set<string>();
    if (vaultId) {
      for (const sf of spaceFeeds) {
        // Dcard push bridges expand into individual configured `dcard:<board>` keys below.
        if (sf.kind === 'push' && sf.platform === 'dcard' && (currentVault?.chat?.feed?.dcardBoards?.length ?? 0) > 0) {
          continue;
        }
        const k = spaceFeedSourceKey(sf);
        if (k) keys.add(k);
      }
      for (const cs of configuredSources) {
        if (cs.vaultId === vaultId && cs.key) keys.add(cs.key);
      }
      if (currentVault && scopedVaultIds.has(currentVault.id)) {
        for (const alias of currentVault.chat?.feed?.dcardBoards ?? []) {
          const norm = normalizeSourceKey(`dcard:${alias}`);
          if (norm) keys.add(norm);
        }
      }
      for (const c of scopedFeedCards) {
        if (c.type === 'tag') continue;
        const k = feedSourceKey(c.feed);
        if (k) keys.add(k);
      }
    } else {
      // Global `/settings/feeds`: strictly show boards from open, non-encrypted, Cloud-AI-enabled spaces
      // (never raw `profile.sourceStats`/`sourceWeights` keys that could belong to locked, encrypted or no-AI spaces).
      for (const k of openSpaceSourceKeys) keys.add(k);
    }

    const scores: Record<string, number> = {};
    for (const [k, stat] of Object.entries(profile.sourceStats ?? {})) {
      const { a, b } = decayedSourceStat(stat, now);
      if (a + b > 4.2) {
        const s = Math.round((a / (a + b) - 0.5) * 4 * 100) / 100;
        if (Math.abs(s) >= 0.08) scores[k] = s;
      }
    }
    const items = [...keys].map((key) => ({ key, label: formatFeedSourceKeyLabel(key) || key }));
    return { knownSources: items, learnedSourceScores: scores };
  }, [vaultId, spaceFeeds, configuredSources, currentVault, scopedVaultIds, scopedFeedCards, openSpaceSourceKeys, profile.sourceStats]);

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
      { code: '', label: 'Auto (follow post / browser language)' },
      ...TRANSLATE_LANGUAGES.map((l) => ({ code: l.code, label: l.label })),
    ];
    if (langDraft && !base.some((o) => o.code === langDraft)) {
      base.push({ code: langDraft, label: langDraft });
    }
    return base;
  }, [langDraft]);

  const currentSpaceSummaryLang = canonicalFeedLang(currentVault?.chat?.feed?.summaryLang);
  const isCurrentFeedSpace = !!vaultId && !!currentVault && isFeedSpace(currentVault);
  const canEditSpaceSettings = isCurrentFeedSpace && !viewOnly && isVaultAdmin(currentVault.role);
  const resolvedSpaceAutoLangLabel = useMemo(() => {
    const browserLang = defaultTargetLanguage(typeof navigator === 'undefined' ? 'en' : navigator.language);
    const spacePlatforms = knownSources.map((s) => s.key.split(':')[0] ?? '').filter(Boolean);
    const resolved = resolveFeedSpaceDefaultLang({
      spaceSummaryLang: undefined,
      profileLang: profile.lang,
      browserLang,
      platforms: spacePlatforms,
    });
    return TRANSLATE_LANGUAGES.find((l) => l.code === resolved)?.label ?? resolved;
  }, [knownSources, profile.lang]);

  const spaceLangOptions = useMemo(() => {
    const base = [
      {
        code: '',
        label: profile.lang
          ? `Account default (${resolvedSpaceAutoLangLabel})`
          : `Auto (${resolvedSpaceAutoLangLabel})`,
      },
      { code: FEED_SUMMARY_LANG_AUTO, label: "Match each post's language" },
      ...TRANSLATE_LANGUAGES.map((l) => ({ code: l.code, label: l.label })),
    ];
    if (currentSpaceSummaryLang && !base.some((o) => o.code === currentSpaceSummaryLang)) {
      base.push({ code: currentSpaceSummaryLang, label: currentSpaceSummaryLang });
    }
    return base;
  }, [profile.lang, resolvedSpaceAutoLangLabel, currentSpaceSummaryLang]);

  const handleSpaceSummaryLangChange = async (nextVal: string) => {
    if (!vaultId || !currentVault || !isCurrentFeedSpace || !canEditSpaceSettings || savingSpaceLang) return;
    const clean = canonicalFeedLang(nextVal);
    if (clean === currentSpaceSummaryLang) return;
    const targetAccountId = accountId;
    const nextFeed: SpaceFeedSettings = {
      ...(currentVault.chat?.feed ?? {}),
      enabled: true,
      ...(clean ? { summaryLang: clean } : { summaryLang: undefined }),
    };
    const nextChat = parseVaultChatSettings({ ...(currentVault.chat ?? {}), feed: nextFeed });
    if (nextChat === undefined) {
      toast('Could not save summary language.');
      return;
    }
    setSavingSpaceLang(true);
    try {
      const ok = await saveVault(vaultId, { chat: nextChat });
      if (targetAccountId && targetAccountId !== 'local' && getRequestAccount() !== targetAccountId) return;
      if (!ok) {
        if (mountedRef.current) toast('Could not save summary language.');
        return;
      }
      // Invalidate caches even if the user already navigated back to the Space while `saveVault` synced.
      clearFeedDigestCacheForVault(targetAccountId, vaultId);
      clearCachedFeedCardAiForVault(targetAccountId, vaultId);
      clearFeedCommentsCacheForVault(targetAccountId, vaultId);
      if (!mountedRef.current) return;
      const label = spaceLangOptions.find((o) => o.code === clean)?.label ?? (clean || 'Auto');
      toast(`Summary language set to ${label}`);
    } finally {
      if (mountedRef.current) setSavingSpaceLang(false);
    }
  };

  const mutationQueueRef = useRef<Promise<void>>(Promise.resolve());

  const handleSave = (e: FormEvent) => {
    e.preventDefault();
    if (saving || !canMutate) return;
    const targetAccountId = accountId;
    const seq = ++profileSeqRef.current;
    const parsedHour = morningHourDraft === '' ? null : Number(morningHourDraft);
    const tzOffsetMinutes = Math.round(-new Date().getTimezoneOffset());
    const tz = browserTimeZone();
    const promptSnap = promptDraft;
    const langSnap = langDraft;
    const serendipitySnap = serendipityDraft;
    const morningPushSnap = morningPushDraft;
    const includeBriefing = aiAvailable && spaceCloudAiAllowed;
    setSaving(true);

    const run = async () => {
      try {
        if (targetAccountId && targetAccountId !== 'local' && getRequestAccount() !== targetAccountId) return;
        const res = await saveFeedTasteProfile(
          {
            interestPrompt: promptSnap,
            ...(vaultId ? {} : { lang: langSnap }),
            serendipity: serendipitySnap,
            ...(includeBriefing
              ? {
                  morningBriefingHour: parsedHour,
                  tzOffsetMinutes,
                  ...(tz ? { timeZone: tz } : {}),
                  morningBriefingPush: parsedHour !== null ? morningPushSnap : false,
                }
              : {}),
          },
          targetAccountId,
        );
        if (targetAccountId && targetAccountId !== 'local' && getRequestAccount() !== targetAccountId) return;
        const confirmed: FeedTasteProfile = { ...DEFAULT_FEED_TASTE_PROFILE, ...res.profile };
        const prevGlobalLang = lastConfirmedProfileRef.current.lang ?? '';
        lastConfirmedProfileRef.current = confirmed;
        updateFeedAutoSummarizePrefs(targetAccountId, confirmed);
        patchFeedDigestCacheProfile(targetAccountId, confirmed, { rerankAll: true });
        if (!vaultId && (confirmed.lang ?? '') !== prevGlobalLang) {
          clearCachedCommentSummaries(targetAccountId);
        }
        if (!mountedRef.current) return;
        if (seq === profileSeqRef.current) syncDraftsFromProfile(res.profile);
        toast('Algorithm preferences saved');
      } catch (err) {
        if (mountedRef.current) toast(err instanceof Error ? err.message : 'Could not save preferences.');
      } finally {
        if (mountedRef.current) setSaving(false);
      }
    };
    const queued = mutationQueueRef.current.then(run, run);
    mutationQueueRef.current = queued;
  };

  /** A toast that names a topic, author or board, which may be of a space locked since it was pressed. */
  const toastUnlessLockedSince = (before: ReadonlySet<string>, label: string) => {
    if (mountedRef.current && [...services.latest().locked].every((id) => before.has(id))) toast(label);
  };

  const persistAiBoardPatch = (
    savingTag: string,
    optimistic: FeedTasteProfile,
    toastLabel: string,
  ): Promise<void> => {
    const targetAccountId = accountId;
    const lockedBefore = services.latest().locked;
    const seq = ++profileSeqRef.current;
    profileRef.current = optimistic;
    setProfile(optimistic);
    updateFeedAutoSummarizePrefs(targetAccountId, optimistic);
    setAiSavingKeys((prev) => ({ ...prev, [savingTag]: (prev[savingTag] ?? 0) + 1 }));

    const run = async () => {
      try {
        if (targetAccountId && targetAccountId !== 'local' && getRequestAccount() !== targetAccountId) return;
        const latest = profileRef.current;
        const res = await saveFeedTasteProfile(
          {
            autoDigest: Boolean(latest.autoDigest),
            autoDigestSources: latest.autoDigestSources ?? [],
            autoSummarizePosts: Boolean(latest.autoSummarizePosts),
            autoSummarizePostSources: latest.autoSummarizePostSources ?? [],
            autoSummarizeComments: Boolean(latest.autoSummarizeComments),
            autoSummarizeSources: latest.autoSummarizeSources ?? [],
          },
          targetAccountId,
        );
        applyServerProfile(res.profile, seq, targetAccountId);
        if (seq === profileSeqRef.current) toastUnlessLockedSince(lockedBefore, toastLabel);
      } catch (err) {
        if (seq === profileSeqRef.current) {
          const confirmed = lastConfirmedProfileRef.current;
          profileRef.current = confirmed;
          if (targetAccountId && getRequestAccount() === targetAccountId) {
            updateFeedAutoSummarizePrefs(targetAccountId, confirmed);
          }
          if (mountedRef.current) setProfile(confirmed);
        }
        if (mountedRef.current) toast(err instanceof Error ? err.message : 'Could not update AI board setting.');
      } finally {
        if (mountedRef.current) {
          setAiSavingKeys((prev) => {
            const nextCount = (prev[savingTag] ?? 1) - 1;
            if (nextCount <= 0) {
              const { [savingTag]: _drop, ...rest } = prev;
              return rest;
            }
            return { ...prev, [savingTag]: nextCount };
          });
        }
      }
    };
    const queued = mutationQueueRef.current.then(run, run);
    mutationQueueRef.current = queued;
    return queued;
  };

  const toggleBoardAi = (sourceKey: string, boardLabel: string, kind: BoardAiKind, nextOn: boolean) => {
    if (!canMutate || !aiAvailable) return;
    const cur = profileRef.current;
    const knownForKind = kind === 'comments' ? allUserSourceKeys.filter(sourceKeySupportsComments) : allUserSourceKeys;
    const before = boardAi(cur, kind);
    const toggle = togglePerBoardAutoSummarize(before.enabled, before.sources, knownForKind, sourceKey, nextOn);
    if (nextOn && noRoomForSources(before, toggle)) return toast(NO_MORE_SOURCES);
    const optimistic: FeedTasteProfile =
      kind === 'digest'
        ? { ...cur, autoDigest: toggle.enabled, autoDigestSources: toggle.sources }
        : kind === 'post'
          ? { ...cur, autoSummarizePosts: toggle.enabled, autoSummarizePostSources: toggle.sources }
          : { ...cur, autoSummarizeComments: toggle.enabled, autoSummarizeSources: toggle.sources };
    const kindLabel =
      kind === 'digest' ? 'background auto-digest' : kind === 'post' ? 'post summary on open' : 'comments summary on open';
    void persistAiBoardPatch(`${sourceKey}:${kind}`, optimistic, `${nextOn ? 'Enabled' : 'Disabled'} ${kindLabel} for ${boardLabel}`);
  };

  const toggleAllVisibleBoardsAi = (kind: BoardAiKind, nextOn: boolean) => {
    if (!canMutate || !aiAvailable || knownSources.length === 0) return;
    const cur = profileRef.current;
    const targets =
      kind === 'comments'
        ? knownSources.filter((s) => sourceKeySupportsComments(s.key)).map((s) => s.key)
        : knownSources.map((s) => s.key);
    if (!targets.length) return;
    const knownForKind = kind === 'comments' ? allUserSourceKeys.filter(sourceKeySupportsComments) : allUserSourceKeys;
    const before = boardAi(cur, kind);
    const toggle = toggleBatchAutoSummarize(before.enabled, before.sources, knownForKind, targets, nextOn);
    if (nextOn && noRoomForSources(before, toggle)) return toast(NO_MORE_SOURCES);
    const optimistic: FeedTasteProfile =
      kind === 'digest'
        ? { ...cur, autoDigest: toggle.enabled, autoDigestSources: toggle.sources }
        : kind === 'post'
          ? { ...cur, autoSummarizePosts: toggle.enabled, autoSummarizePostSources: toggle.sources }
          : { ...cur, autoSummarizeComments: toggle.enabled, autoSummarizeSources: toggle.sources };
    const kindLabel =
      kind === 'digest' ? 'background auto-digest' : kind === 'post' ? 'post summary on open' : 'comments summary on open';
    const scopeLabel = vaultId ? 'all boards in this space' : 'all boards';
    void persistAiBoardPatch(`__all__:${kind}`, optimistic, `${nextOn ? 'Enabled' : 'Disabled'} ${kindLabel} for ${scopeLabel}`);
  };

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
    const lockedBefore = services.latest().locked;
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
        applyServerProfile(res.profile, seq, targetAccountId);
        toastUnlessLockedSince(lockedBefore, toastLabel);
      } catch (err) {
        if (seq === profileSeqRef.current) {
          const confirmed = lastConfirmedProfileRef.current;
          profileRef.current = confirmed;
          if (mountedRef.current) setProfile(confirmed);
        }
        if (mountedRef.current) toast(err instanceof Error ? err.message : 'Could not update weight.');
      }
    };
    const queued = mutationQueueRef.current.then(run, run);
    mutationQueueRef.current = queued;
    return queued;
  };

  const handleResetLearned = () => {
    if (!canMutate || saving) return;
    const targetAccountId = accountId;
    const seq = ++profileSeqRef.current;
    setSaving(true);
    const run = async () => {
      try {
        if (targetAccountId && targetAccountId !== 'local' && getRequestAccount() !== targetAccountId) return;
        const res = await saveFeedTasteProfile({ resetLearned: true }, targetAccountId);
        if (targetAccountId && targetAccountId !== 'local' && getRequestAccount() !== targetAccountId) return;
        if (mountedRef.current) {
          resetFeedSignalsSession();
          applyServerProfile(res.profile, seq, targetAccountId);
          toast('Cleared learned reading signals');
        }
      } catch (err) {
        if (mountedRef.current) toast(err instanceof Error ? err.message : 'Could not reset signals.');
      } finally {
        if (mountedRef.current) setSaving(false);
      }
    };
    const queued = mutationQueueRef.current.then(run, run);
    mutationQueueRef.current = queued;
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
            {vaultId
              ? 'Summary language and boards below apply to this space only. Interest prompt and ranking weights apply across your Feed Spaces.'
              : 'Applies across all your Feed Spaces. Individual Feed Spaces can override the AI summary language in Space settings.'}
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

        {aiAvailable && spaceCloudAiAllowed ? (
          <div className="newsroom-taste__automation">
            {isCurrentFeedSpace && (
              <div className="newsroom-taste__space-lang">
                <label className="feed-cfg__mute-field">
                  <span>AI summary language (this space)</span>
                  <select
                    aria-label="Space summary language"
                    disabled={!canEditSpaceSettings || savingSpaceLang}
                    value={currentSpaceSummaryLang}
                    onChange={(e) => void handleSpaceSummaryLangChange(e.target.value)}
                  >
                    {spaceLangOptions.map((opt) => (
                      <option key={opt.code || 'default'} value={opt.code}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </label>
                {!canEditSpaceSettings && !viewOnly && (
                  <p className="prose-note">Only space admins can change this space’s AI summary language.</p>
                )}
              </div>
            )}
            <span className="newsroom-taste__sub">
              {vaultId ? 'Per-board AI summaries (this space)' : 'Per-board AI summaries'}
            </span>
            <PerBoardAiList
              items={knownSources}
              profile={profile}
              scopedToSpace={!!vaultId}
              disabled={!canMutate || saving}
              savingKeys={aiSavingKeys}
              onToggleBoard={toggleBoardAi}
              onToggleAll={toggleAllVisibleBoardsAi}
            />
          </div>
        ) : aiAvailable && vaultId && currentVault ? (
          <p className="prose-note">
            {currentVault.encryption
              ? 'End-to-end encrypted spaces do not use Cloud AI summaries.'
              : 'Enable Cloud AI in Privacy & AI to turn on per-board auto-digest and on-open summaries for this space.'}
          </p>
        ) : null}

        <form className="newsroom-taste__form" onSubmit={(e) => void handleSave(e)}>
          <label className="feed-cfg__mute-field">
            <span>What do you want to read? (plain-English interest prompt)</span>
            <textarea
              className="text-input newsroom-taste__prompt"
              rows={3}
              aria-label="Interest prompt"
              placeholder="e.g. More deep engineering breakdowns, camera/ISP tech, and close friends' updates; less crypto hype and promos"
              value={promptDraft}
              onChange={(e) => setPromptDraft(e.target.value)}
            />
          </label>

          <div className="newsroom-taste__row">
            {!vaultId && (
              <label className="feed-cfg__mute-field">
                <span>Default AI summary language (all Feed Spaces)</span>
                <select aria-label="Digest language" value={langDraft} onChange={(e) => setLangDraft(e.target.value)}>
                  {langOptions.map((opt) => (
                    <option key={opt.code || 'auto'} value={opt.code}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </label>
            )}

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

          {aiAvailable && spaceCloudAiAllowed && (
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
          title={vaultId ? 'Boards in this space (click to cycle Boost / Normal / Less)' : 'Boards & sources (click to cycle Boost / Normal / Less)'}
          items={knownSources.slice(0, SOURCES_SHOWN)}
          explicit={profile.sourceWeights ?? {}}
          learned={learnedSourceScores}
          disabled={!canMutate || saving}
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
          disabled={!canMutate || saving}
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
          disabled={!canMutate || saving}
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
          disabled={!canMutate || saving}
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
