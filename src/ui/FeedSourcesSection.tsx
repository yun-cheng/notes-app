import { useCallback, useEffect, useRef, useState, type ChangeEvent, type FormEvent, type KeyboardEvent } from 'react';
import {
  DCARD_AUTO_SYNC_OPTIONS,
  DCARD_HOT_PREFETCH_OPTIONS,
  DCARD_POSTS_PER_BOARD_OPTIONS,
  FEED_RETENTION_OPTIONS,
  isFeedSourceKeySensitive,
  isVaultAdmin,
  normalizeFeedMuteList,
  normalizeSensitiveSources,
  parseVaultChatSettings,
  toggleSensitiveSource,
  type SpaceFeedSettings,
} from '../domain/chatSettings';
import {
  DCARD_FORUM_PRESETS,
  dcardForumDisplayName,
  dcardForumUrl,
  isDirectDcardHost,
  normalizeDcardForumAlias,
  parseDcardRssHubForum,
} from '../domain/dcardParser';
import { feedSourceKey, normalizeSourceKey } from '../domain/feedAdaptive';
import {
  DEFAULT_FEED_TASTE_PROFILE,
  isSourceAutoSummarizeEnabled,
  sourceKeySupportsComments,
  spaceFeedSourceKey,
  togglePerBoardAutoSummarize,
  type FeedTasteProfile,
} from '../domain/feedDigest';
import { isGenericAnonymousAuthor } from '../domain/feedDisplay';
import { detectFeedPlatform, FEED_PLATFORMS, feedPlatformLabel } from '../domain/feedParser';
import { vaultAllowsCloudTranslate } from '../domain/privacyTiers';
import { resolveDcardForumSelection } from '../domain/feedSourcesCatalog';
import { buildOpml, parseOpml, type OpmlFeedEntry } from '../domain/opml';
import {
  formatPttFilterSummary,
  normalizePttBoardName,
  normalizePttFilterList,
  parsePttBoardUrl,
  PTT_BOARD_PRESETS,
  PTT_COMMON_TAGS,
  PTT_MIN_PUSH_OPTIONS,
} from '../domain/pttParser';
import type { FeedPlatform, Vault } from '../domain/types';
import { useCards, useServices } from '../state/CardsContext';
import { SyncAuthExpired, SyncOffline } from '../sync/engine';
import {
  clearSpaceFeedLogs,
  clearSpaceFeeds,
  createSpaceFeed,
  deleteSpaceFeed,
  fetchFeedDigestState,
  getRequestAccount,
  listSpaceFeedLogs,
  listSpaceFeeds,
  saveFeedTasteProfile,
  syncSpaceFeedNow,
  updateSpaceFeed,
  type FeedFetchLogItem,
  type FeedFetchLogKind,
  type SpaceFeedItem,
} from '../sync/http';
import { useVaultSaver } from './AiAccessField';
import { Section } from './components';
import { clearCachedFeedCardAiForVault, updateFeedAutoSummarizePrefs } from './feedAutoSummarizePrefs';
import { clearFeedDigestCacheForVault } from './feedDigestCache';
import {
  clearDcardFetchLogViaExtension,
  configureDcardExtension,
  getDcardFetchLogViaExtension,
  isDcardExtensionLinkedToVault,
  pingDcardExtension,
  syncDcardBoardsViaExtension,
  syncDcardConfigToExtension,
  syncDcardPostsBatchViaExtension,
  type DcardExtensionStatus,
} from './dcardExtensionBridge';
import { SettingToggle } from './DisplaySection';
import { Icon } from './Icon';
import { useToast } from './Toast';
import { useViewOnly } from './viewOnly';

const INTERVAL_OPTIONS = [
  { minutes: 15, label: 'Every 15 min' },
  { minutes: 30, label: 'Every 30 min' },
  { minutes: 60, label: 'Every hour' },
  { minutes: 360, label: 'Every 6 hours' },
] as const;

function formatRelativePoll(at: number | null, now: number): string {
  if (!at) return 'Not synced yet';
  const diff = Math.max(0, now - at);
  const mins = Math.floor(diff / 60_000);
  if (mins < 1) return 'Just now';
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}

function formatFetchLogTime(at: number): string {
  if (!at || !Number.isFinite(at)) return '';
  return new Date(at).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
}

function formatFetchLogKindLabel(kind: FeedFetchLogKind): string {
  if (kind === 'board') return 'Board';
  if (kind === 'post') return 'Post';
  if (kind === 'comments') return 'Comments';
  return 'Topic';
}

function formatFetchLogSourceLabel(source: string): string {
  switch (source) {
    case 'passive':
      return 'Passive';
    case 'passive-only':
      return 'Passive only';
    case 'spa-passive':
    case 'spa-click':
      return 'SPA click';
    case 'board-sync':
      return 'Board sync';
    case 'auto':
      return 'Auto';
    case 'api':
      return 'Extension';
    case 'dom':
      return 'DOM';
    case 'push':
      return 'Bridge';
    case 'refetch':
      return 'Refetch';
    case 'server':
      return 'Server';
    default:
      return source || 'Server';
  }
}

function formatFetchLogStatusLabel(status: FeedFetchLogItem['status']): string {
  if (status === 'rate_limited') return 'Rate limited';
  if (status === 'verify') return 'Verify';
  if (status === 'error') return 'Error';
  if (status === 'skipped') return 'Skipped';
  return 'OK';
}

const MAX_FEEDS_PER_SPACE = 25;

function splitListInput(raw: string, stripLeadingAt = false): string[] {
  return normalizeFeedMuteList(raw.split(/[,\n]+/), { stripLeadingAt });
}

export function FeedSourcesSection({ vault }: { vault: Vault }) {
  const { index, vaults } = useCards();
  const { engine, accountId } = useServices();
  const saveVault = useVaultSaver();
  const toast = useToast();
  const viewOnly = useViewOnly();
  const admin = isVaultAdmin(vault.role);
  const cloudAiEnabled =
    !vault.encryption &&
    vault.lock !== 'pin' &&
    !vault.pin &&
    !vault.hidden &&
    !vault.members_need_pin &&
    !vault.withheld &&
    vaultAllowsCloudTranslate(vault);
  const [feeds, setFeeds] = useState<SpaceFeedItem[]>([]);
  const [aiProfile, setAiProfile] = useState<FeedTasteProfile | null>(null);
  const [aiAvailable, setAiAvailable] = useState(false);
  const [configuredAiSources, setConfiguredAiSources] = useState<Array<{ vaultId: string; key: string }>>([]);
  const [aiSavingKeys, setAiSavingKeys] = useState<Record<string, number>>({});
  const aiProfileRef = useRef<FeedTasteProfile>(DEFAULT_FEED_TASTE_PROFILE);
  const lastConfirmedAiProfileRef = useRef<FeedTasteProfile>(DEFAULT_FEED_TASTE_PROFILE);
  const aiSaveQueueRef = useRef<Promise<void>>(Promise.resolve());
  const aiSeqRef = useRef(0);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  // 'advanced' creates a push-bridge feed (kind 'push') and also hosts OPML import/export, hence the tab label.
  const [mode, setMode] = useState<'rss' | 'ptt' | 'dcard' | 'advanced'>('rss');
  const [url, setUrl] = useState('');
  const [dcardForums, setDcardForums] = useState<string[]>(() => vault.chat?.feed?.dcardBoards ?? []);
  const [dcardForum, setDcardForum] = useState('');
  const [dcardRsshubUrl, setDcardRsshubUrl] = useState('');
  const [dcardManagedBoards, setDcardManagedBoards] = useState<string[]>(() => vault.chat?.feed?.dcardBoards ?? []);
  const [dcardManagedExtra, setDcardManagedExtra] = useState('');
  const [dcardPostsPerBoard, setDcardPostsPerBoard] = useState<number>(() => vault.chat?.feed?.dcardPostsPerBoard ?? 20);
  const [dcardAutoSyncMinutes, setDcardAutoSyncMinutes] = useState<number>(() => vault.chat?.feed?.dcardAutoSyncMinutes ?? 0);
  const [dcardHotPrefetchLimit, setDcardHotPrefetchLimit] = useState<0 | 10 | 30>(() => vault.chat?.feed?.dcardHotPrefetchLimit ?? 0);
  const [dcardSettingsError, setDcardSettingsError] = useState<string | null>(null);
  const [dcardSaving, setDcardSaving] = useState(false);
  const [sensitiveSavingKeys, setSensitiveSavingKeys] = useState<Record<string, number>>({});
  const sensitiveSaveQueueRef = useRef<Promise<void>>(Promise.resolve());
  const pendingSensitiveSavesRef = useRef(0);
  const latestSensitiveRef = useRef<string[]>(normalizeSensitiveSources(vault.chat?.feed?.sensitiveSources ?? []));
  const lastConfirmedSensitiveRef = useRef<string[]>(normalizeSensitiveSources(vault.chat?.feed?.sensitiveSources ?? []));
  const vaultRef = useRef(vault);
  vaultRef.current = vault;
  const [extStatus, setExtStatus] = useState<DcardExtensionStatus | null>(null);
  const [extBusy, setExtBusy] = useState<'connect' | 'sync' | null>(null);
  const [refetchBusy, setRefetchBusy] = useState(false);
  const [clearConfirmOpen, setClearConfirmOpen] = useState(false);
  const [clearKeepPinned, setClearKeepPinned] = useState(true);
  const [clearBusy, setClearBusy] = useState<'clear' | 'clear-refetch' | null>(null);
  const [fetchLogs, setFetchLogs] = useState<FeedFetchLogItem[]>([]);
  const [fetchLogsLoading, setFetchLogsLoading] = useState(false);
  const [fetchLogsClearing, setFetchLogsClearing] = useState(false);
  const [fetchLogKind, setFetchLogKind] = useState<'all' | FeedFetchLogKind>('all');
  const fetchLogSeqRef = useRef(0);
  const [pttBoard, setPttBoard] = useState('');
  const [pttMinPush, setPttMinPush] = useState(0);
  const [pttSkipAnn, setPttSkipAnn] = useState(true);
  const [pttTags, setPttTags] = useState<string[]>([]);
  const [pttKeywordsText, setPttKeywordsText] = useState('');
  const [pttAuthorsText, setPttAuthorsText] = useState('');
  const [editingPttFeedId, setEditingPttFeedId] = useState<string | null>(null);
  const [editPttMinPush, setEditPttMinPush] = useState(0);
  const [editPttSkipAnn, setEditPttSkipAnn] = useState(true);
  const [editPttTags, setEditPttTags] = useState<string[]>([]);
  const [editPttKeywords, setEditPttKeywords] = useState('');
  const [editPttAuthors, setEditPttAuthors] = useState('');
  const [title, setTitle] = useState('');
  const [platform, setPlatform] = useState<FeedPlatform>('rss');
  const [platformTouched, setPlatformTouched] = useState(false);
  const [intervalMinutes, setIntervalMinutes] = useState(30);
  const [submitting, setSubmitting] = useState(false);
  const [busyById, setBusyById] = useState<Record<string, 'sync' | 'pause' | 'rotate' | 'remove' | 'edit'>>({});
  const [confirming, setConfirming] = useState<{ feedId: string; kind: 'remove' | 'rotate' } | null>(null);
  const [revealedToken, setRevealedToken] = useState<{
    feedId: string;
    title: string;
    platform: FeedPlatform;
    token: string;
    pushUrl: string;
    dcardForums?: string[];
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [nowTick, setNowTick] = useState(() => Date.now());

  // OPML import state
  const opmlInputRef = useRef<HTMLInputElement>(null);
  const tabRefs = useRef<Partial<Record<'rss' | 'ptt' | 'dcard' | 'advanced', HTMLButtonElement | null>>>({});
  const mountedRef = useRef(true);
  const vaultIdRef = useRef(vault.id);
  const loadSeqRef = useRef(0);
  vaultIdRef.current = vault.id;
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    void pingDcardExtension().then((status) => {
      if (!cancelled && mountedRef.current) setExtStatus(status);
    });
    return () => {
      cancelled = true;
    };
  }, [vault.id, revealedToken?.feedId]);

  // Load personal AI auto-summarize preferences so each board row can toggle post/comment summaries on open.
  useEffect(() => {
    const seq = ++aiSeqRef.current;
    const targetVaultId = vault.id;
    const targetAccountId = accountId;
    setAiSavingKeys({});
    if (!admin || viewOnly || !cloudAiEnabled) {
      setAiProfile(null);
      setAiAvailable(false);
      setConfiguredAiSources([]);
      return;
    }
    let cancelled = false;
    void fetchFeedDigestState({ vaultId: targetVaultId, limit: 1, profileOnly: true }, targetAccountId)
      .then((res) => {
        if (cancelled || !mountedRef.current || vaultIdRef.current !== targetVaultId || seq !== aiSeqRef.current) return;
        if (targetAccountId && targetAccountId !== 'local' && getRequestAccount() !== targetAccountId) return;
        const p: FeedTasteProfile = { ...DEFAULT_FEED_TASTE_PROFILE, ...res.profile };
        aiProfileRef.current = p;
        lastConfirmedAiProfileRef.current = p;
        setAiProfile(p);
        setAiAvailable(res.aiAvailable);
        setConfiguredAiSources(res.configuredSources ?? []);
        updateFeedAutoSummarizePrefs(targetAccountId, p);
      })
      .catch(() => {
        if (!cancelled && mountedRef.current && vaultIdRef.current === targetVaultId && seq === aiSeqRef.current) {
          setAiAvailable(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [admin, viewOnly, cloudAiEnabled, vault.id, accountId]);
  const [opmlCandidates, setOpmlCandidates] = useState<OpmlFeedEntry[] | null>(null);
  const [opmlSelected, setOpmlSelected] = useState<Set<string>>(() => new Set());
  const [opmlImporting, setOpmlImporting] = useState(false);

  // App-managed Dcard board & sync settings synced from primitive keys so background syncs never wipe typing.
  const currentFeedSettings = vault.chat?.feed;
  const savedDcardBoards = (currentFeedSettings?.dcardBoards ?? []).join(',');
  const savedDcardPostsPerBoard = currentFeedSettings?.dcardPostsPerBoard ?? 20;
  const savedDcardAutoSyncMinutes = currentFeedSettings?.dcardAutoSyncMinutes ?? 0;
  const savedDcardHotPrefetchLimit = currentFeedSettings?.dcardHotPrefetchLimit ?? 0;
  const savedSensitiveSourcesJson = JSON.stringify(normalizeSensitiveSources(currentFeedSettings?.sensitiveSources ?? []));
  const [sensitiveSources, setSensitiveSources] = useState<string[]>(() =>
    normalizeSensitiveSources(currentFeedSettings?.sensitiveSources ?? []),
  );

  useEffect(() => {
    pendingSensitiveSavesRef.current = 0;
    setSensitiveSavingKeys({});
    const next = normalizeSensitiveSources(vaultRef.current.chat?.feed?.sensitiveSources ?? []);
    setSensitiveSources(next);
    latestSensitiveRef.current = next;
    lastConfirmedSensitiveRef.current = next;
  }, [vault.id]);

  useEffect(() => {
    if (pendingSensitiveSavesRef.current > 0) return;
    const next = normalizeSensitiveSources(vaultRef.current.chat?.feed?.sensitiveSources ?? []);
    setSensitiveSources(next);
    latestSensitiveRef.current = next;
    lastConfirmedSensitiveRef.current = next;
  }, [savedSensitiveSourcesJson]);

  useEffect(() => {
    const boards = savedDcardBoards ? savedDcardBoards.split(',') : [];
    setDcardForums(boards);
    setDcardManagedBoards(boards);
    setDcardManagedExtra('');
    setDcardSettingsError(null);
  }, [vault.id, savedDcardBoards]);

  useEffect(() => {
    setDcardPostsPerBoard(savedDcardPostsPerBoard);
  }, [vault.id, savedDcardPostsPerBoard]);

  useEffect(() => {
    setDcardAutoSyncMinutes(savedDcardAutoSyncMinutes);
  }, [vault.id, savedDcardAutoSyncMinutes]);

  useEffect(() => {
    setDcardHotPrefetchLimit(savedDcardHotPrefetchLimit);
  }, [vault.id, savedDcardHotPrefetchLimit]);

  useEffect(() => {
    if (!confirming && !clearConfirmOpen) return;
    const onKeyDown = (ev: globalThis.KeyboardEvent) => {
      if (ev.key !== 'Escape' || ev.defaultPrevented) return;
      if (document.querySelector('[role="dialog"], .dialog-backdrop')) return;
      ev.preventDefault();
      setConfirming(null);
      setClearConfirmOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [confirming, clearConfirmOpen]);

  const loadFeeds = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    const targetVaultId = vault.id;
    if (!admin || vault.encryption) {
      if (mountedRef.current && seq === loadSeqRef.current) {
        setLoading(false);
        setLoadError(null);
      }
      return;
    }
    setLoading(true);
    setLoadError(null);
    try {
      const list = await listSpaceFeeds(targetVaultId);
      if (mountedRef.current && seq === loadSeqRef.current && vaultIdRef.current === targetVaultId) {
        setFeeds(list);
      }
    } catch (err) {
      if (mountedRef.current && seq === loadSeqRef.current && vaultIdRef.current === targetVaultId) {
        setLoadError(err instanceof Error ? err.message : 'Could not load feeds.');
      }
    } finally {
      if (mountedRef.current && seq === loadSeqRef.current && vaultIdRef.current === targetVaultId) {
        setLoading(false);
      }
    }
  }, [admin, vault.id, vault.encryption]);

  const savedDcardBoardsRef = useRef(savedDcardBoards);
  savedDcardBoardsRef.current = savedDcardBoards;

  const resetAddPanel = useCallback((opts?: { clearError?: boolean }) => {
    setAdding(false);
    setMode('rss');
    setPlatform('rss');
    setPlatformTouched(false);
    setDcardForums(savedDcardBoardsRef.current ? savedDcardBoardsRef.current.split(',') : []);
    setDcardForum('');
    setDcardRsshubUrl('');
    if (opts?.clearError) setError(null);
  }, []);

  const loadFetchLogs = useCallback(async () => {
    const seq = ++fetchLogSeqRef.current;
    const targetVaultId = vault.id;
    if (!admin || vault.encryption) {
      if (mountedRef.current && seq === fetchLogSeqRef.current) {
        setFetchLogs([]);
        setFetchLogsLoading(false);
      }
      return;
    }
    setFetchLogsLoading(true);
    try {
      const [serverLogs, extLogs] = await Promise.all([
        listSpaceFeedLogs(targetVaultId, { limit: 80 }).catch(() => [] as FeedFetchLogItem[]),
        getDcardFetchLogViaExtension({ vaultId: targetVaultId, limit: 80 }).catch(() => []),
      ]);
      if (!mountedRef.current || seq !== fetchLogSeqRef.current || vaultIdRef.current !== targetVaultId) return;
      const mappedExt: FeedFetchLogItem[] = extLogs.map((e) => ({
        id: `ext:${e.id}`,
        at: e.at,
        kind: e.kind,
        platform: 'dcard',
        target: e.target,
        source: e.source || 'extension',
        status: e.status,
        ...(e.imported !== undefined ? { imported: e.imported } : {}),
        ...(e.updated !== undefined ? { updated: e.updated } : {}),
        ...(e.count !== undefined ? { count: e.count } : {}),
        ...(e.message ? { message: e.message } : {}),
      }));
      // Deduplicate server-side Dcard `push` mirror rows when the extension already recorded the same sync within 15s.
      const dedupedServer = serverLogs.filter((srv) => {
        if (srv.platform !== 'dcard' || srv.source !== 'push') return true;
        return !mappedExt.some(
          (ext) =>
            ext.kind === srv.kind &&
            ext.target.toLowerCase() === srv.target.toLowerCase() &&
            Math.abs(ext.at - srv.at) < 15_000,
        );
      });
      const merged = [...mappedExt, ...dedupedServer]
        .sort((a, b) => b.at - a.at)
        .slice(0, 100);
      setFetchLogs(merged);
    } finally {
      if (mountedRef.current && seq === fetchLogSeqRef.current && vaultIdRef.current === targetVaultId) {
        setFetchLogsLoading(false);
      }
    }
  }, [admin, vault.id, vault.encryption]);

  const handleClearFetchLogs = async () => {
    if (fetchLogsClearing) return;
    const targetVaultId = vault.id;
    setFetchLogsClearing(true);
    try {
      const [serverRes] = await Promise.allSettled([
        clearSpaceFeedLogs(targetVaultId),
        clearDcardFetchLogViaExtension(targetVaultId),
      ]);
      if (!mountedRef.current || vaultIdRef.current !== targetVaultId) return;
      if (serverRes.status === 'rejected') {
        toast(serverRes.reason instanceof Error ? serverRes.reason.message : 'Could not clear server fetch log.');
        void loadFetchLogs();
        return;
      }
      setFetchLogs([]);
      toast('Fetch log cleared');
    } finally {
      if (mountedRef.current && vaultIdRef.current === targetVaultId) {
        setFetchLogsClearing(false);
      }
    }
  };

  useEffect(() => {
    setFeeds([]);
    setFetchLogs([]);
    setFetchLogKind('all');
    setFetchLogsClearing(false);
    resetAddPanel({ clearError: true });
    setSubmitting(false);
    setOpmlImporting(false);
    setOpmlSelected(new Set());
    setBusyById({});
    setExtBusy(null);
    setRefetchBusy(false);
    setClearConfirmOpen(false);
    setClearBusy(null);
    setDcardSaving(false);
    setConfirming(null);
    setRevealedToken(null);
    setEditingPttFeedId(null);
    setOpmlCandidates(null);
    void loadFeeds();
    void loadFetchLogs();
  }, [vault.id, loadFeeds, loadFetchLogs, resetAddPanel]);

  // Keep relative "Synced Nm ago" labels fresh while Space Settings stays open.
  useEffect(() => {
    if (!feeds.length) return;
    const id = window.setInterval(() => setNowTick(Date.now()), 60_000);
    return () => window.clearInterval(id);
  }, [feeds.length]);

  if (!admin) return null;

  if (vault.encryption) {
    return (
      <Section title="Feed sources">
        <p className="prose-note">
          Feed sources aren’t available on end-to-end encrypted spaces because feeds sync on the server. Use “Create a
          Feed Space…” (for example “Instagram” or “News”) to follow RSS, RSSHub, or social bridges.
        </p>
      </Section>
    );
  }

  const saveDcardPrefsToVault = async (
    targetVaultId: string,
    patch: Partial<
      Pick<
        SpaceFeedSettings,
        'dcardBoards' | 'dcardPostsPerBoard' | 'dcardAutoSyncMinutes' | 'dcardHotPrefetchLimit' | 'sensitiveSources'
      >
    >,
  ): Promise<boolean> => {
    const latestVault = vaultRef.current.id === targetVaultId ? vaultRef.current : vault;
    const nextFeed: SpaceFeedSettings = {
      ...(latestVault.chat?.feed ?? {}),
      ...(lastConfirmedSensitiveRef.current.length ? { sensitiveSources: lastConfirmedSensitiveRef.current } : { sensitiveSources: undefined }),
      ...patch,
      enabled: true,
    };
    const nextChat = parseVaultChatSettings({ ...(latestVault.chat ?? {}), feed: nextFeed });
    if (nextChat === undefined) {
      toast('Could not save feed settings — check values and try again.');
      return false;
    }
    return saveVault(targetVaultId, { chat: nextChat });
  };

  const getSpaceKnownSourceKeys = (): string[] => {
    const keys = new Set<string>();
    for (const f of feeds) {
      if (f.kind === 'push' && f.platform === 'dcard' && (vaultRef.current.chat?.feed?.dcardBoards?.length ?? 0) > 0) continue;
      const k = spaceFeedSourceKey(f);
      if (k) keys.add(k);
    }
    for (const b of vaultRef.current.chat?.feed?.dcardBoards ?? []) {
      const k = normalizeSourceKey(`dcard:${b}`);
      if (k) keys.add(k);
    }
    for (const c of index.live) {
      if (c.vaultId !== vaultRef.current.id || c.type === 'tag' || c.deleted || !c.feed) continue;
      const k = feedSourceKey(c.feed);
      if (k) keys.add(k);
    }
    return [...keys];
  };

  const toggleSensitiveBoard = (sourceKey: string, label: string) => {
    const targetVaultId = vault.id;
    const norm = normalizeSourceKey(sourceKey);
    if (!norm) return;
    const knownKeys = getSpaceKnownSourceKeys();
    const optimistic = toggleSensitiveSource(latestSensitiveRef.current, norm, knownKeys);
    latestSensitiveRef.current = optimistic;
    setSensitiveSources(optimistic);
    pendingSensitiveSavesRef.current += 1;
    setSensitiveSavingKeys((cur) => ({ ...cur, [norm]: (cur[norm] ?? 0) + 1 }));
    sensitiveSaveQueueRef.current = sensitiveSaveQueueRef.current
      .then(async () => {
        if (!mountedRef.current || vaultIdRef.current !== targetVaultId) return;
        // Recompute from `lastConfirmedSensitiveRef` at execution time so a failed earlier toggle is never persisted by a queued click.
        const toPersist = toggleSensitiveSource(lastConfirmedSensitiveRef.current, norm, getSpaceKnownSourceKeys());
        const turnedOn = isFeedSourceKeySensitive(norm, { sensitiveSources: toPersist });
        const ok = await saveDcardPrefsToVault(targetVaultId, {
          sensitiveSources: toPersist.length ? toPersist : undefined,
        });
        if (!mountedRef.current || vaultIdRef.current !== targetVaultId) return;
        if (ok) {
          lastConfirmedSensitiveRef.current = toPersist;
          if (pendingSensitiveSavesRef.current <= 1) {
            latestSensitiveRef.current = toPersist;
            setSensitiveSources(toPersist);
          }
          toast(turnedOn ? `${label} marked as sensitive (hidden by default)` : `${label} unmarked as sensitive`);
        } else if (pendingSensitiveSavesRef.current <= 1) {
          const rollback = lastConfirmedSensitiveRef.current;
          latestSensitiveRef.current = rollback;
          setSensitiveSources(rollback);
        }
      })
      .finally(() => {
        if (!mountedRef.current || vaultIdRef.current !== targetVaultId) return;
        pendingSensitiveSavesRef.current = Math.max(0, pendingSensitiveSavesRef.current - 1);
        setSensitiveSavingKeys((cur) => {
          const rem = (cur[norm] ?? 1) - 1;
          if (rem <= 0) {
            const { [norm]: _drop, ...rest } = cur;
            return rest;
          }
          return { ...cur, [norm]: rem };
        });
      });
  };

  const setBusy = (feedId: string, action: 'sync' | 'pause' | 'rotate' | 'remove' | 'edit' | null) => {
    setBusyById((cur) => {
      if (action === null) {
        const { [feedId]: _drop, ...rest } = cur;
        return rest;
      }
      return { ...cur, [feedId]: action };
    });
  };

  const hasTagCI = (list: readonly string[], tag: string) =>
    list.some((t) => t.toLowerCase() === tag.toLowerCase());

  const toggleTagIn = (setter: (fn: (cur: string[]) => string[]) => void, tag: string) => {
    const low = tag.toLowerCase();
    setter((cur) => (cur.some((t) => t.toLowerCase() === low) ? cur.filter((t) => t.toLowerCase() !== low) : [...cur, tag]));
  };

  const startEditingPttFeed = (feed: SpaceFeedItem) => {
    const parsed = feed.url ? parsePttBoardUrl(feed.url) : null;
    if (!parsed) return;
    setEditingPttFeedId(feed.id);
    setEditPttMinPush(parsed.minPush);
    setEditPttSkipAnn(parsed.skipAnnouncements);
    setEditPttTags(parsed.titleTags);
    setEditPttKeywords(parsed.keywords.join(', '));
    setEditPttAuthors(parsed.authors.join(', '));
  };

  const handleSavePttFilters = async (feed: SpaceFeedItem) => {
    if (busyById[feed.id]) return;
    const targetVaultId = vault.id;
    setBusy(feed.id, 'edit');
    try {
      const res = await updateSpaceFeed(targetVaultId, feed.id, {
        minPush: editPttMinPush,
        skipAnnouncements: editPttSkipAnn,
        titleTags: editPttTags,
        keywords: normalizePttFilterList(editPttKeywords, { maxItems: 8, maxLen: 32 }),
        authors: normalizePttFilterList(editPttAuthors, { maxItems: 12, maxLen: 24, authorId: true }),
      });
      if (!mountedRef.current || vaultIdRef.current !== targetVaultId) return;
      setFeeds((cur) => cur.map((f) => (f.id === feed.id ? res.feed : f)));
      setEditingPttFeedId(null);
      toast('PTT board filters updated');
    } catch (err) {
      if (mountedRef.current && vaultIdRef.current === targetVaultId) {
        toast(err instanceof Error ? err.message : 'Could not update PTT filters.');
      }
    } finally {
      if (mountedRef.current && vaultIdRef.current === targetVaultId) {
        setBusy(feed.id, null);
      }
    }
  };

  const switchMode = (next: 'rss' | 'ptt' | 'dcard' | 'advanced') => {
    setMode(next);
    setError(null);
    if (!platformTouched) {
      setPlatform(
        next === 'advanced'
          ? 'instagram'
          : next === 'ptt'
            ? 'ptt'
            : next === 'dcard'
              ? 'dcard'
              : url.trim()
                ? detectFeedPlatform(url, title)
                : 'rss',
      );
    }
  };

  const toggleDcardForum = (alias: string) => {
    const low = alias.toLowerCase();
    setDcardForums((cur) => (cur.some((f) => f.toLowerCase() === low) ? cur.filter((f) => f.toLowerCase() !== low) : [...cur, alias]));
    setError(null);
  };

  const handleAdd = async (e: FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    setError(null);
    const targetVaultId = vault.id;
    let cleanUrl = (mode === 'dcard' ? dcardRsshubUrl : url).trim();
    let resolvedPttBoard: string | null = null;
    let resolvedDcardForums: string[] = [];
    let isPushKind = mode === 'advanced';
    if (mode === 'ptt') {
      const raw = pttBoard.trim();
      resolvedPttBoard = normalizePttBoardName(raw) ?? parsePttBoardUrl(raw)?.board ?? null;
      if (!resolvedPttBoard) {
        setError('Enter a PTT board name (e.g. Gossiping, Stock, Soft_Job) or pick one above.');
        return;
      }
    } else if (mode === 'dcard') {
      const rawExtra = dcardForum.trim();
      if (rawExtra) {
        const tokens = rawExtra.split(/[,，\s]+/).filter(Boolean);
        const invalid = tokens.find((t) => !normalizeDcardForumAlias(t));
        if (invalid) {
          setError(`“${invalid}” isn't a valid Dcard forum alias or URL (e.g. tech_job, stock, 科技業).`);
          return;
        }
      }
      resolvedDcardForums = resolveDcardForumSelection(dcardForums, rawExtra);
      if (cleanUrl) {
        if (!/^https?:\/\//i.test(cleanUrl)) cleanUrl = `https://${cleanUrl}`;
        try {
          const parsed = new URL(cleanUrl);
          if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error();
          if (isDirectDcardHost(parsed.href)) {
            setError(
              'Direct www.dcard.tw URLs are blocked by Cloudflare on the server. Leave the RSSHub URL blank to create a Browser Extension Push Bridge instead, or paste your self-hosted RSSHub Dcard URL.',
            );
            return;
          }
        } catch {
          setError('Enter a valid public http(s) RSSHub URL.');
          return;
        }
        isPushKind = false;
      } else {
        isPushKind = true;
      }
    } else if (mode === 'rss') {
      if (!cleanUrl) {
        setError('Paste a website, RSS, Atom, JSON Feed, or RSSHub URL.');
        return;
      }
      if (!/^https?:\/\//i.test(cleanUrl)) {
        cleanUrl = `https://${cleanUrl}`;
      }
      try {
        const parsed = new URL(cleanUrl);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error();
        if (isDirectDcardHost(parsed.href)) {
          setError(
            'Direct www.dcard.tw URLs are blocked by Cloudflare on the server. Use the Dcard tab to create a Browser Extension Push Bridge or paste your self-hosted RSSHub Dcard URL instead.',
          );
          return;
        }
      } catch {
        setError('Enter a valid public http(s) URL.');
        return;
      }
    }
    setSubmitting(true);
    try {
      const rsshubForum = !isPushKind && mode === 'dcard' ? parseDcardRssHubForum(cleanUrl) : null;
      const defaultDcardTitle = rsshubForum
        ? `Dcard ${dcardForumDisplayName(rsshubForum)}`
        : resolvedDcardForums.length === 1
          ? `Dcard ${dcardForumDisplayName(resolvedDcardForums[0])}`
          : isPushKind
            ? 'Dcard Browser Bridge'
            : 'Dcard RSSHub';
      const res = await createSpaceFeed(targetVaultId, {
        kind: isPushKind ? 'push' : 'rss',
        ...(mode === 'ptt' && resolvedPttBoard
          ? {
              pttBoard: resolvedPttBoard,
              minPush: pttMinPush,
              skipAnnouncements: pttSkipAnn,
              titleTags: pttTags,
              keywords: normalizePttFilterList(pttKeywordsText, { maxItems: 8, maxLen: 32 }),
              authors: normalizePttFilterList(pttAuthorsText, { maxItems: 12, maxLen: 24, authorId: true }),
              intervalMinutes,
              platform: 'ptt' as const,
            }
          : mode === 'dcard'
            ? {
                ...(isPushKind ? {} : { url: cleanUrl, intervalMinutes }),
                platform: 'dcard' as const,
                title: title.trim() || defaultDcardTitle,
              }
            : mode === 'rss'
              ? { url: cleanUrl, intervalMinutes }
              : {}),
        ...(mode !== 'dcard' && title.trim() ? { title: title.trim() } : {}),
        ...(mode !== 'ptt' && mode !== 'dcard' && (platformTouched || mode === 'advanced') ? { platform } : {}),
      });
      if (!mountedRef.current || vaultIdRef.current !== targetVaultId) return;
      setFeeds((cur) => [res.feed, ...cur]);
      resetAddPanel();
      setLoadError(null);
      setUrl('');
      setPttBoard('');
      setPttTags([]);
      setPttKeywordsText('');
      setPttAuthorsText('');
      setTitle('');
      setNowTick(Date.now());
      if (isPushKind && res.token && res.pushUrl) {
        if (mode === 'dcard') {
          const boardsToUse = resolvedDcardForums.length
            ? resolvedDcardForums
            : vault.chat?.feed?.dcardBoards?.length
              ? vault.chat.feed.dcardBoards
              : ['trending', 'tech_job', 'stock'];
          await saveDcardPrefsToVault(targetVaultId, { dcardBoards: boardsToUse });
          const ext = extStatus ?? (await pingDcardExtension());
          if (!mountedRef.current || vaultIdRef.current !== targetVaultId) return;
          if (ext?.installed) {
            const replacedOther = !!ext.dcardVaultId && ext.dcardVaultId !== targetVaultId;
            const prevLabel = ext.dcardSpaceName || 'your previous Dcard space';
            const paired = await configureDcardExtension({
              pushUrl: res.pushUrl,
              token: res.token,
              vaultId: targetVaultId,
              spaceName: vault.name,
              boards: boardsToUse,
              postsPerBoard: savedDcardPostsPerBoard,
              autoSyncMinutes: savedDcardAutoSyncMinutes,
              hotPrefetchLimit: savedDcardHotPrefetchLimit,
            });
            if (!mountedRef.current || vaultIdRef.current !== targetVaultId) return;
            if (paired.ok) {
              const latest = await pingDcardExtension();
              if (mountedRef.current && vaultIdRef.current === targetVaultId && latest) setExtStatus(latest);
              toast(
                replacedOther
                  ? `Dcard connected (switched from ${prevLabel}) — syncing boards…`
                  : 'Dcard connected automatically — syncing boards in background…',
              );
              void syncDcardBoardsViaExtension({
                vaultId: targetVaultId,
                boards: boardsToUse,
                postsPerBoard: savedDcardPostsPerBoard,
              }).then(async (syncRes) => {
                if (syncRes.ok && (syncRes.imported || syncRes.updated)) {
                  await engine.sync().catch(() => undefined);
                }
                if (mountedRef.current && vaultIdRef.current === targetVaultId) {
                  void loadFeeds();
                }
              });
              return;
            }
          }
          setRevealedToken({
            feedId: res.feed.id,
            title: res.feed.title,
            platform: res.feed.platform,
            token: res.token,
            pushUrl: res.pushUrl,
            dcardForums: boardsToUse,
          });
          toast('Push bridge created — install the Chrome extension or copy your token below');
          return;
        }
        setRevealedToken({
          feedId: res.feed.id,
          title: res.feed.title,
          platform: res.feed.platform,
          token: res.token,
          pushUrl: res.pushUrl,
        });
        toast('Push bridge created — copy your token now');
      } else {
        const count = res.imported ?? 0;
        if (count > 0) void engine.sync();
        if (res.feed.lastError) {
          toast(`Feed added, but first sync failed: ${res.feed.lastError}`);
        } else {
          toast(count > 0 ? `Feed added · imported ${count} ${count === 1 ? 'post' : 'posts'}` : 'Feed added');
        }
      }
    } catch (err) {
      if (mountedRef.current && vaultIdRef.current === targetVaultId) {
        setError(err instanceof Error ? err.message : 'Could not add feed.');
      }
    } finally {
      if (mountedRef.current && vaultIdRef.current === targetVaultId) {
        setSubmitting(false);
      }
    }
  };

  const remainingFeedSlots = Math.max(0, MAX_FEEDS_PER_SPACE - feeds.length);

  const handleOpmlFile = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (file.size > 2 * 1024 * 1024) {
      toast('OPML file is too large (max 2 MB)');
      return;
    }
    const targetVaultId = vault.id;
    let text: string;
    try {
      text = await file.text();
    } catch {
      if (mountedRef.current && vaultIdRef.current === targetVaultId) toast('Could not read OPML file.');
      return;
    }
    if (!mountedRef.current || vaultIdRef.current !== targetVaultId) return;
    const existingUrls = new Set(feeds.map((f) => f.url).filter(Boolean));
    const parsed = parseOpml(text).filter((item) => !existingUrls.has(item.url));
    if (!parsed.length) {
      toast('No new feeds found in that OPML file');
      return;
    }
    setOpmlCandidates(parsed);
    setOpmlSelected(new Set(parsed.slice(0, remainingFeedSlots).map((p) => p.url)));
  };

  const handleOpmlImport = async () => {
    if (!opmlCandidates || opmlImporting) return;
    const chosen = opmlCandidates.filter((c) => opmlSelected.has(c.url)).slice(0, remainingFeedSlots);
    if (!chosen.length) {
      if (remainingFeedSlots === 0) toast(`This space already has the maximum of ${MAX_FEEDS_PER_SPACE} feeds.`);
      return;
    }
    const targetVaultId = vault.id;
    setOpmlImporting(true);
    let added = 0;
    let skipped = 0;
    let stopReason: string | null = null;
    const newFeeds: SpaceFeedItem[] = [];
    const importedUrls = new Set<string>();

    // Bounded concurrency (4 at a time) with immediate abort on offline, expired session, space switch, or cap errors.
    const CONCURRENCY = 4;
    for (let i = 0; i < chosen.length && !stopReason; i += CONCURRENCY) {
      if (!mountedRef.current || vaultIdRef.current !== targetVaultId) return;
      const batch = chosen.slice(i, i + CONCURRENCY);
      const settled = await Promise.all(
        batch.map(async (entry) => {
          try {
            const res = await createSpaceFeed(targetVaultId, {
              kind: 'rss',
              url: entry.url,
              title: entry.title,
              platform: entry.platform,
              syncNow: false,
            });
            return { ok: true as const, entry, feed: res.feed };
          } catch (err) {
            return { ok: false as const, entry, err };
          }
        }),
      );
      if (!mountedRef.current || vaultIdRef.current !== targetVaultId) return;
      for (const r of settled) {
        if (r.ok) {
          newFeeds.push(r.feed);
          importedUrls.add(r.entry.url);
          added++;
        } else {
          skipped++;
          if (r.err instanceof SyncOffline) {
            stopReason = 'You are offline — reconnect and try again.';
          } else if (r.err instanceof SyncAuthExpired) {
            stopReason = 'Your session expired — sign in again.';
          } else if (r.err instanceof Error && /at most \d+ feeds/i.test(r.err.message)) {
            stopReason = r.err.message;
          }
        }
      }
    }

    if (!mountedRef.current || vaultIdRef.current !== targetVaultId) return;
    if (newFeeds.length) setFeeds((cur) => [...newFeeds.reverse(), ...cur]);
    if (stopReason && added === 0) {
      // Keep candidates open so the user can retry once reconnected or after removing a feed.
      setOpmlImporting(false);
      toast(stopReason);
      return;
    }
    if (stopReason) {
      const remaining = opmlCandidates.filter((c) => !importedUrls.has(c.url));
      setOpmlCandidates(remaining.length ? remaining : null);
      setOpmlSelected((cur) => new Set([...cur].filter((u) => !importedUrls.has(u))));
    } else {
      setOpmlCandidates(null);
      setOpmlSelected(new Set());
      resetAddPanel();
    }
    setOpmlImporting(false);
    toast(
      stopReason
        ? `Imported ${added} ${added === 1 ? 'feed' : 'feeds'} before stopping: ${stopReason}`
        : skipped > 0
          ? `Imported ${added} ${added === 1 ? 'feed' : 'feeds'} (${skipped} skipped)`
          : `Imported ${added} ${added === 1 ? 'feed' : 'feeds'} — syncing in background`,
    );
  };

  const handleOpmlExport = () => {
    const rssFeeds = feeds.filter((f) => f.kind === 'rss' && f.url);
    if (!rssFeeds.length) {
      toast('No RSS feeds to export in this space');
      return;
    }
    const xml = buildOpml(vault.name, rssFeeds);
    const blob = new Blob([xml], { type: 'text/x-opml+xml;charset=utf-8' });
    const dlUrl = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = dlUrl;
    a.download = `${vault.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'space'}-feeds.opml`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(dlUrl), 1000);
    toast('Exported OPML file');
  };

  const handleSync = async (feed: SpaceFeedItem) => {
    if (busyById[feed.id] || feed.paused) return;
    const targetVaultId = vault.id;
    setBusy(feed.id, 'sync');
    try {
      const res = await syncSpaceFeedNow(targetVaultId, feed.id);
      if (!mountedRef.current || vaultIdRef.current !== targetVaultId) return;
      setFeeds((cur) => cur.map((f) => (f.id === feed.id ? res.feed : f)));
      setNowTick(Date.now());
      if (res.imported > 0) void engine.sync();
      if (res.feed.lastError) {
        toast(`Sync error: ${res.feed.lastError}`);
      } else {
        toast(res.imported > 0 ? `Imported ${res.imported} new ${res.imported === 1 ? 'post' : 'posts'}` : 'Already up to date');
      }
    } catch (err) {
      if (mountedRef.current && vaultIdRef.current === targetVaultId) {
        toast(err instanceof Error ? err.message : 'Could not sync feed.');
      }
    } finally {
      if (mountedRef.current && vaultIdRef.current === targetVaultId) setBusy(feed.id, null);
    }
  };

  const handleTogglePause = async (feed: SpaceFeedItem) => {
    if (busyById[feed.id]) return;
    const targetVaultId = vault.id;
    setBusy(feed.id, 'pause');
    try {
      const res = await updateSpaceFeed(targetVaultId, feed.id, { paused: !feed.paused });
      if (!mountedRef.current || vaultIdRef.current !== targetVaultId) return;
      setFeeds((cur) => cur.map((f) => (f.id === feed.id ? res.feed : f)));
      toast(res.feed.paused ? 'Feed paused' : 'Feed resumed');
    } catch (err) {
      if (mountedRef.current && vaultIdRef.current === targetVaultId) {
        toast(err instanceof Error ? err.message : 'Could not update feed.');
      }
    } finally {
      if (mountedRef.current && vaultIdRef.current === targetVaultId) setBusy(feed.id, null);
    }
  };

  const handleRotate = async (feed: SpaceFeedItem) => {
    if (busyById[feed.id]) return;
    const targetVaultId = vault.id;
    setConfirming(null);
    setBusy(feed.id, 'rotate');
    try {
      const res = await updateSpaceFeed(targetVaultId, feed.id, { rotateToken: true });
      if (!mountedRef.current || vaultIdRef.current !== targetVaultId) return;
      setFeeds((cur) => cur.map((f) => (f.id === feed.id ? res.feed : f)));
      if (res.token && res.pushUrl) {
        const inferredForum = res.feed.platform === 'dcard' ? parseDcardRssHubForum(null, res.feed.title) : null;
        setRevealedToken({
          feedId: res.feed.id,
          title: res.feed.title,
          platform: res.feed.platform,
          token: res.token,
          pushUrl: res.pushUrl,
          ...(inferredForum ? { dcardForums: [inferredForum] } : {}),
        });
        toast('New bridge token generated');
      }
    } catch (err) {
      if (mountedRef.current && vaultIdRef.current === targetVaultId) {
        toast(err instanceof Error ? err.message : 'Could not rotate token.');
      }
    } finally {
      if (mountedRef.current && vaultIdRef.current === targetVaultId) setBusy(feed.id, null);
    }
  };

  const handleSyncDcardExt = async (feed: SpaceFeedItem) => {
    if (busyById[feed.id] || extBusy) return;
    const targetVaultId = vault.id;
    setBusy(feed.id, 'sync');
    setExtBusy('sync');
    try {
      const boards = vault.chat?.feed?.dcardBoards?.length ? vault.chat.feed.dcardBoards : extStatus?.dcardBoards;
      if (boards?.length) {
        await syncDcardConfigToExtension({
          vaultId: targetVaultId,
          spaceName: vault.name,
          boards,
          postsPerBoard: savedDcardPostsPerBoard,
          autoSyncMinutes: savedDcardAutoSyncMinutes,
          hotPrefetchLimit: savedDcardHotPrefetchLimit,
        });
      }
      const res = await syncDcardBoardsViaExtension({
        vaultId: targetVaultId,
        boards,
        postsPerBoard: savedDcardPostsPerBoard,
      });
      if (!mountedRef.current || vaultIdRef.current !== targetVaultId) return;
      if (!res.ok) {
        toast(
          res.needsVerification
            ? 'Dcard needs browser verification — open www.dcard.tw in a tab once and retry.'
            : res.error || 'Could not sync Dcard boards.',
        );
        return;
      }
      await engine.sync().catch(() => undefined);
      await loadFeeds();
      if (!mountedRef.current || vaultIdRef.current !== targetVaultId) return;
      const syncedCount = res.boardsSynced || 1;
      const boardWord = syncedCount === 1 ? 'board' : 'boards';
      if (res.imported) {
        toast(`Synced ${syncedCount} Dcard ${boardWord} · ${res.imported} new ${res.imported === 1 ? 'post' : 'posts'}`);
      } else if (res.updated) {
        toast(`Synced ${syncedCount} Dcard ${boardWord} · ${res.updated} updated`);
      } else {
        toast('Dcard boards are up to date');
      }
    } finally {
      if (mountedRef.current && vaultIdRef.current === targetVaultId) {
        setBusy(feed.id, null);
        setExtBusy(null);
      }
    }
  };

  const allBoardSourceKeys = (() => {
    const set = new Set<string>();
    const openVaultIds = new Set<string>();
    for (const v of vaults) {
      if (v.encryption || v.withheld || v.members_need_pin || !vaultAllowsCloudTranslate(v)) continue;
      if (v.hidden || v.lock === 'pin' || v.pin) continue;
      openVaultIds.add(v.id);
      for (const b of v.chat?.feed?.dcardBoards ?? []) {
        const k = normalizeSourceKey(`dcard:${b}`);
        if (k) set.add(k);
      }
    }
    for (const f of feeds) {
      if (f.kind === 'push' && f.platform === 'dcard' && (vault.chat?.feed?.dcardBoards?.length ?? 0) > 0) continue;
      const k = spaceFeedSourceKey(f);
      if (k) set.add(k);
    }
    for (const cs of configuredAiSources) {
      if (cs.key && openVaultIds.has(cs.vaultId)) set.add(cs.key);
    }
    for (const c of index.live) {
      if (c.type === 'tag' || !c.feed || !openVaultIds.has(c.vaultId)) continue;
      const k = feedSourceKey(c.feed);
      if (k) set.add(k);
    }
    for (const k of aiProfile?.autoDigestSources ?? []) set.add(k);
    for (const k of aiProfile?.autoSummarizePostSources ?? []) set.add(k);
    for (const k of aiProfile?.autoSummarizeSources ?? []) set.add(k);
    for (const k of Object.keys(aiProfile?.sourceWeights ?? {})) set.add(k);
    for (const k of Object.keys(aiProfile?.sourceStats ?? {})) set.add(k);
    return [...set];
  })();

  const toggleBoardAiSetting = (
    sourceKey: string,
    boardLabel: string,
    kind: 'digest' | 'post' | 'comments',
    nextOn: boolean,
  ) => {
    if (viewOnly || !aiAvailable || !aiProfile) return;
    const targetVaultId = vault.id;
    const targetAccountId = accountId;
    const seq = ++aiSeqRef.current;
    const cur = aiProfileRef.current;
    const knownForKind = kind === 'comments' ? allBoardSourceKeys.filter(sourceKeySupportsComments) : allBoardSourceKeys;
    const toggle =
      kind === 'digest'
        ? togglePerBoardAutoSummarize(cur.autoDigest, cur.autoDigestSources, knownForKind, sourceKey, nextOn)
        : kind === 'post'
          ? togglePerBoardAutoSummarize(cur.autoSummarizePosts, cur.autoSummarizePostSources, knownForKind, sourceKey, nextOn)
          : togglePerBoardAutoSummarize(cur.autoSummarizeComments, cur.autoSummarizeSources, knownForKind, sourceKey, nextOn);
    const optimistic: FeedTasteProfile =
      kind === 'digest'
        ? { ...cur, autoDigest: toggle.enabled, autoDigestSources: toggle.sources }
        : kind === 'post'
          ? { ...cur, autoSummarizePosts: toggle.enabled, autoSummarizePostSources: toggle.sources }
          : { ...cur, autoSummarizeComments: toggle.enabled, autoSummarizeSources: toggle.sources };
    aiProfileRef.current = optimistic;
    setAiProfile(optimistic);
    updateFeedAutoSummarizePrefs(targetAccountId, optimistic);
    const savingTag = `${sourceKey}:${kind}`;
    setAiSavingKeys((prev) => ({ ...prev, [savingTag]: (prev[savingTag] ?? 0) + 1 }));

    const kindLabel = kind === 'digest' ? 'background auto-digest' : kind === 'post' ? 'post summary on open' : 'comments summary on open';
    const run = async () => {
      try {
        if (!targetAccountId || getRequestAccount() !== targetAccountId) return;
        const latest = aiProfileRef.current;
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
        if (getRequestAccount() !== targetAccountId) return;
        const p: FeedTasteProfile = { ...DEFAULT_FEED_TASTE_PROFILE, ...res.profile };
        lastConfirmedAiProfileRef.current = p;
        if (seq === aiSeqRef.current) {
          aiProfileRef.current = p;
          updateFeedAutoSummarizePrefs(targetAccountId, p);
          if (mountedRef.current && vaultIdRef.current === targetVaultId) {
            setAiProfile(p);
            toast(`${nextOn ? 'Enabled' : 'Disabled'} ${kindLabel} for ${boardLabel}`);
          }
        }
      } catch (err) {
        if (seq === aiSeqRef.current && getRequestAccount() === targetAccountId) {
          const confirmed = lastConfirmedAiProfileRef.current;
          aiProfileRef.current = confirmed;
          updateFeedAutoSummarizePrefs(targetAccountId, confirmed);
          if (mountedRef.current && vaultIdRef.current === targetVaultId) {
            setAiProfile(confirmed);
          }
        }
        if (mountedRef.current && vaultIdRef.current === targetVaultId) {
          toast(err instanceof Error ? err.message : 'Could not update AI board setting.');
        }
      } finally {
        if (mountedRef.current && vaultIdRef.current === targetVaultId) {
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
    aiSaveQueueRef.current = aiSaveQueueRef.current.then(run, run);
  };

  const dcardPushFeed = feeds.find((f) => f.kind === 'push' && f.platform === 'dcard') ?? null;
  const dcardExtLinked = isDcardExtensionLinkedToVault(extStatus, vault.id);
  const showDcardPanel = !!dcardPushFeed || (vault.chat?.feed?.dcardBoards?.length ?? 0) > 0;
  const staleDcardCards = [...index.byId.values()]
    .filter(
      (c) =>
        c.type !== 'tag' &&
        c.vaultId === vault.id &&
        !c.deleted &&
        c.feed?.platform === 'dcard' &&
        !!c.feed.url &&
        !(typeof c.feed.dcardDetailSyncedAt === 'number' && c.feed.dcardDetailSyncedAt > 0) &&
        (isGenericAnonymousAuthor(c.feed.author) || c.feed.dcardCollectionCount === undefined),
    )
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, 15);

  const handleConnectExistingDcardExt = async () => {
    if (!dcardPushFeed || extBusy || busyById[dcardPushFeed.id]) return;
    const targetVaultId = vault.id;
    setExtBusy('connect');
    setBusy(dcardPushFeed.id, 'rotate');
    try {
      const res = await updateSpaceFeed(targetVaultId, dcardPushFeed.id, { rotateToken: true });
      if (!mountedRef.current || vaultIdRef.current !== targetVaultId) return;
      setFeeds((cur) => cur.map((f) => (f.id === dcardPushFeed.id ? res.feed : f)));
      if (!res.token || !res.pushUrl) {
        toast('Could not generate a bridge token for the Chrome extension.');
        return;
      }
      const targetBoards = vault.chat?.feed?.dcardBoards?.length
        ? vault.chat.feed.dcardBoards
        : dcardManagedBoards.length
          ? dcardManagedBoards
          : ['trending', 'tech_job', 'stock'];
      const replacedOther = !!extStatus?.dcardVaultId && extStatus.dcardVaultId !== targetVaultId;
      const prevLabel = extStatus?.dcardSpaceName || 'your previous Dcard space';
      const paired = await configureDcardExtension({
        pushUrl: res.pushUrl,
        token: res.token,
        vaultId: targetVaultId,
        spaceName: vault.name,
        boards: targetBoards,
        postsPerBoard: savedDcardPostsPerBoard,
        autoSyncMinutes: savedDcardAutoSyncMinutes,
        hotPrefetchLimit: savedDcardHotPrefetchLimit,
      });
      if (!mountedRef.current || vaultIdRef.current !== targetVaultId) return;
      if (paired.ok) {
        const latest = await pingDcardExtension();
        if (mountedRef.current && vaultIdRef.current === targetVaultId && latest) setExtStatus(latest);
        toast(
          replacedOther
            ? `Chrome extension switched from ${prevLabel} to this space`
            : 'Chrome extension connected — no token copy-paste needed',
        );
      } else {
        setRevealedToken({
          feedId: res.feed.id,
          title: res.feed.title,
          platform: res.feed.platform,
          token: res.token,
          pushUrl: res.pushUrl,
          dcardForums: targetBoards,
        });
        toast(paired.error || 'Could not pair automatically — copy the token below.');
      }
    } catch (err) {
      if (mountedRef.current && vaultIdRef.current === targetVaultId) {
        toast(err instanceof Error ? err.message : 'Could not connect Chrome extension.');
      }
    } finally {
      if (mountedRef.current && vaultIdRef.current === targetVaultId) {
        setExtBusy(null);
        setBusy(dcardPushFeed.id, null);
      }
    }
  };

  const toggleManagedDcardBoard = (alias: string) => {
    const low = alias.toLowerCase();
    setDcardManagedBoards((cur) => {
      if (cur.some((f) => f.toLowerCase() === low)) {
        return cur.filter((f) => f.toLowerCase() !== low);
      }
      if (cur.length >= 8) {
        setDcardSettingsError('You can follow up to 8 Dcard boards in one space.');
        return cur;
      }
      return [...cur, alias];
    });
    setDcardSettingsError(null);
  };

  const handleSaveDcardSettings = async (e: FormEvent) => {
    e.preventDefault();
    if (dcardSaving) return;
    setDcardSettingsError(null);
    const rawExtra = dcardManagedExtra.trim();
    if (rawExtra) {
      const tokens = rawExtra.split(/[,，\s]+/).filter(Boolean);
      const invalid = tokens.find((t) => !normalizeDcardForumAlias(t));
      if (invalid) {
        setDcardSettingsError(`“${invalid}” isn't a valid Dcard forum alias or URL (e.g. tech_job, stock, 科技業).`);
        return;
      }
    }
    const resolved = resolveDcardForumSelection(dcardManagedBoards, rawExtra);
    if (!resolved.length) {
      setDcardSettingsError('Pick at least one Dcard board to sync.');
      return;
    }
    if (resolved.length > 8) {
      setDcardSettingsError('Choose up to 8 Dcard boards per space.');
      return;
    }
    const targetVaultId = vault.id;
    setDcardSaving(true);
    try {
      const ok = await saveDcardPrefsToVault(targetVaultId, {
        dcardBoards: resolved,
        dcardPostsPerBoard: dcardPostsPerBoard as 10 | 20 | 30,
        dcardAutoSyncMinutes: dcardAutoSyncMinutes as 0 | 30 | 60 | 180,
        dcardHotPrefetchLimit,
      });
      if (!ok || !mountedRef.current || vaultIdRef.current !== targetVaultId) return;
      setDcardManagedBoards(resolved);
      setDcardManagedExtra('');
      if (dcardExtLinked) {
        const synced = await syncDcardConfigToExtension({
          vaultId: targetVaultId,
          spaceName: vault.name,
          boards: resolved,
          postsPerBoard: dcardPostsPerBoard,
          autoSyncMinutes: dcardAutoSyncMinutes,
          hotPrefetchLimit: dcardHotPrefetchLimit,
        });
        if (mountedRef.current && vaultIdRef.current === targetVaultId) {
          const latest = await pingDcardExtension();
          if (mountedRef.current && vaultIdRef.current === targetVaultId && latest) setExtStatus(latest);
          toast(
            synced.ok
              ? 'Dcard settings saved & pushed to Chrome extension'
              : 'Dcard settings saved (extension will pick them up next sync)',
          );
        }
      } else {
        toast('Dcard settings saved');
      }
    } finally {
      if (mountedRef.current && vaultIdRef.current === targetVaultId) setDcardSaving(false);
    }
  };

  const handleRefetchAll = async (opts?: { skipStaleBatch?: boolean }) => {
    if (refetchBusy || clearBusy) return;
    const targetVaultId = vault.id;
    setRefetchBusy(true);
    let totalImported = 0;
    let totalUpdated = 0;
    let needsVerification = false;
    let hadError: string | null = null;
    try {
      const activeRss = feeds.filter((f) => f.kind === 'rss' && !f.paused);
      for (const feed of activeRss) {
        if (!mountedRef.current || vaultIdRef.current !== targetVaultId) return;
        try {
          const res = await syncSpaceFeedNow(targetVaultId, feed.id);
          totalImported += res.imported;
          if (res.feed.lastError) hadError = res.feed.lastError;
        } catch (err) {
          hadError = err instanceof Error ? err.message : 'Could not sync one or more RSS feeds.';
        }
      }
      if (!mountedRef.current || vaultIdRef.current !== targetVaultId) return;
      if (dcardPushFeed && !dcardPushFeed.paused && dcardExtLinked) {
        const boards = vault.chat?.feed?.dcardBoards?.length ? vault.chat.feed.dcardBoards : extStatus?.dcardBoards;
        let rateLimited = false;
        if (boards?.length) {
          await syncDcardConfigToExtension({
            vaultId: targetVaultId,
            spaceName: vault.name,
            boards,
            postsPerBoard: savedDcardPostsPerBoard,
            autoSyncMinutes: savedDcardAutoSyncMinutes,
            hotPrefetchLimit: savedDcardHotPrefetchLimit,
          });
          if (!mountedRef.current || vaultIdRef.current !== targetVaultId) return;
          const boardRes = await syncDcardBoardsViaExtension({
            vaultId: targetVaultId,
            boards,
            postsPerBoard: savedDcardPostsPerBoard,
          });
          if (!mountedRef.current || vaultIdRef.current !== targetVaultId) return;
          if (boardRes.ok) {
            totalImported += boardRes.imported ?? 0;
            totalUpdated += boardRes.updated ?? 0;
          }
          if (boardRes.rateLimited || boardRes.inCooldown) {
            rateLimited = true;
            hadError = boardRes.error || 'Dcard rate-limited requests (429) — automatic sync paused temporarily.';
          } else if (boardRes.needsVerification) {
            needsVerification = true;
          } else if (!boardRes.ok && boardRes.error) {
            hadError = boardRes.error;
          }
        }
        if (!opts?.skipStaleBatch && !needsVerification && !rateLimited && staleDcardCards.length > 0) {
          const batchRes = await syncDcardPostsBatchViaExtension(
            staleDcardCards.map((c) => ({
              url: c.type !== 'tag' ? c.feed?.url : undefined,
              forum: c.type !== 'tag' ? c.feed?.dcardForum : undefined,
            })),
            { vaultId: targetVaultId },
          );
          if (!mountedRef.current || vaultIdRef.current !== targetVaultId) return;
          if (batchRes.ok) {
            totalImported += batchRes.imported ?? 0;
            totalUpdated += batchRes.updated ?? 0;
          }
          if (batchRes.rateLimited || batchRes.inCooldown) {
            rateLimited = true;
            if (!hadError) hadError = batchRes.error || 'Dcard rate-limited requests (429) — automatic sync paused temporarily.';
          } else if (batchRes.needsVerification) {
            needsVerification = true;
          } else if (!batchRes.ok && batchRes.error && !hadError) {
            hadError = batchRes.error;
          }
        }
      }
      await engine.sync().catch(() => undefined);
      await loadFeeds();
      if (!mountedRef.current || vaultIdRef.current !== targetVaultId) return;
      if (needsVerification) {
        toast('Dcard needs browser verification — open www.dcard.tw in a tab once and retry.');
      } else if (totalImported > 0 || totalUpdated > 0) {
        const parts: string[] = [];
        if (totalImported > 0) parts.push(`${totalImported} new`);
        if (totalUpdated > 0) parts.push(`${totalUpdated} updated`);
        toast(`Refetched · ${parts.join(', ')}`);
      } else if (hadError) {
        toast(`Refetch finished with issue: ${hadError}`);
      } else {
        toast('All feed posts are already up to date');
      }
    } finally {
      if (mountedRef.current && vaultIdRef.current === targetVaultId) setRefetchBusy(false);
    }
  };

  const handleClearFeeds = async (andRefetch: boolean) => {
    if (clearBusy || refetchBusy) return;
    const targetVaultId = vault.id;
    setClearBusy(andRefetch ? 'clear-refetch' : 'clear');
    try {
      const res = await clearSpaceFeeds(targetVaultId, { keepPinned: clearKeepPinned });
      clearCachedFeedCardAiForVault(accountId, targetVaultId);
      clearFeedDigestCacheForVault(accountId, targetVaultId);
      await engine.sync().catch(() => undefined);
      await loadFeeds();
      if (!mountedRef.current || vaultIdRef.current !== targetVaultId) return;
      setClearConfirmOpen(false);
      if (andRefetch) {
        setClearBusy(null);
        toast(
          res.cleared > 0
            ? `Cleared ${res.cleared} feed ${res.cleared === 1 ? 'post' : 'posts'} — refetching now…`
            : 'Refetching feed posts…',
        );
        await handleRefetchAll({ skipStaleBatch: true });
        return;
      }
      const kept = res.keptPinned + (res.keptSaved ?? 0);
      if (res.cleared === 0) {
        toast(kept > 0 ? `No feed posts cleared (${kept} pinned or saved kept)` : 'No feed posts to clear');
      } else if (kept > 0) {
        toast(`Cleared ${res.cleared} feed ${res.cleared === 1 ? 'post' : 'posts'} (${kept} pinned or saved kept)`);
      } else {
        toast(`Cleared ${res.cleared} feed ${res.cleared === 1 ? 'post' : 'posts'}`);
      }
    } catch (err) {
      if (mountedRef.current && vaultIdRef.current === targetVaultId) {
        toast(err instanceof Error ? err.message : 'Could not clear feed posts.');
      }
    } finally {
      if (mountedRef.current && vaultIdRef.current === targetVaultId) setClearBusy(null);
    }
  };

  const handleRemove = async (feed: SpaceFeedItem) => {
    if (busyById[feed.id]) return;
    const targetVaultId = vault.id;
    setConfirming(null);
    setBusy(feed.id, 'remove');
    try {
      await deleteSpaceFeed(targetVaultId, feed.id);
      if (!mountedRef.current || vaultIdRef.current !== targetVaultId) return;
      setFeeds((cur) => cur.filter((f) => f.id !== feed.id));
      if (revealedToken?.feedId === feed.id) setRevealedToken(null);
      if (editingPttFeedId === feed.id) setEditingPttFeedId(null);
      toast('Feed removed');
    } catch (err) {
      if (mountedRef.current && vaultIdRef.current === targetVaultId) {
        toast(err instanceof Error ? err.message : 'Could not remove feed.');
      }
    } finally {
      if (mountedRef.current && vaultIdRef.current === targetVaultId) setBusy(feed.id, null);
    }
  };

  const copyText = (value: string, label: string) => {
    void navigator.clipboard?.writeText(value).then(
      () => toast(`${label} copied`),
      () => toast('Could not copy to clipboard'),
    );
  };

  const curlSnippet = revealedToken
    ? revealedToken.platform === 'ptt'
      ? `pip install PyPtt requests\nNOTES_PUSH_URL="${revealedToken.pushUrl}" \\\nNOTES_FEED_TOKEN="${revealedToken.token}" \\\nPTT_ID="your_ptt_id" PTT_PASSWORD="your_ptt_password" \\\nPTT_BOARDS="Stock,Soft_Job,Lifeismoney" \\\npython3 bridges/ptt_bbs_bridge.py --watch`
      : revealedToken.platform === 'dcard'
        ? `curl -X POST "${revealedToken.pushUrl}" \\\n  -H "Authorization: Bearer ${revealedToken.token}" \\\n  -H "Content-Type: application/json" \\\n  -d '{"items":[{"externalId":"dcard:256789012","platform":"dcard","dcardForum":"tech_job","author":"國立臺灣大學","title":"#請益 面試心得","text":"分享準備流程…","url":"https://www.dcard.tw/f/tech_job/p/256789012","dcardLikeCount":120,"dcardCommentCount":34}]}'`
        : `curl -X POST "${revealedToken.pushUrl}" \\\n  -H "Authorization: Bearer ${revealedToken.token}" \\\n  -H "Content-Type: application/json" \\\n  -d '{"items":[{"externalId":"demo-1","author":"@natgeo","text":"Hello from my social feed!","url":"https://instagram.com/p/demo"}]}'`
    : '';

  const hasRssFeeds = feeds.some((f) => f.kind === 'rss' && f.url);

  const showEmptyRow = !loading && !loadError && feeds.length === 0 && !adding && !revealedToken && !opmlCandidates;

  return (
    <>
      <Section title="Feed sources">
      {showEmptyRow && (
        <div className="setting-value-row">
          <span className="setting-value-row__label">
            <strong>None connected</strong>
            <span className="prose-note">Follow RSS feeds, blogs, or boards in this space.</span>
          </span>
          <button type="button" className="btn" onClick={() => setAdding(true)}>
            + Add feed source
          </button>
        </div>
      )}

      {adding && (
        <div className="feed-cfg__add">
          <div className="feed-cfg__bar">
            <div
              className="feed-cfg__tabs"
              role="tablist"
              aria-label="Feed source type"
              onKeyDown={(ev: KeyboardEvent<HTMLDivElement>) => {
                const order = ['rss', 'ptt', 'dcard', 'advanced'] as const;
                const idx = order.indexOf(mode);
                let nextIdx = -1;
                if (ev.key === 'ArrowRight') nextIdx = (idx + 1) % order.length;
                else if (ev.key === 'ArrowLeft') nextIdx = (idx - 1 + order.length) % order.length;
                else if (ev.key === 'Home') nextIdx = 0;
                else if (ev.key === 'End') nextIdx = order.length - 1;
                if (nextIdx >= 0) {
                  ev.preventDefault();
                  const next = order[nextIdx];
                  switchMode(next);
                  tabRefs.current[next]?.focus();
                }
              }}
            >
              {(
                [
                  ['rss', 'RSS / Web'],
                  ['ptt', 'PTT Board'],
                  ['dcard', 'Dcard'],
                  ['advanced', 'Advanced / Import'],
                ] as const
              ).map(([id, label]) => (
                <button
                  key={id}
                  ref={(el) => {
                    tabRefs.current[id] = el;
                  }}
                  id={`feed-cfg-tab-${id}`}
                  type="button"
                  role="tab"
                  aria-selected={mode === id}
                  aria-controls="feed-cfg-add-panel"
                  tabIndex={mode === id ? 0 : -1}
                  className={`feed-cfg__tab${mode === id ? ' is-active' : ''}`}
                  onClick={() => switchMode(id)}
                >
                  {label}
                </button>
              ))}
            </div>
            <button
              type="button"
              className="btn btn--quiet"
              disabled={submitting}
              onClick={() => resetAddPanel({ clearError: true })}
            >
              Cancel
            </button>
          </div>

          <div id="feed-cfg-add-panel" role="tabpanel" aria-labelledby={`feed-cfg-tab-${mode}`}>

          {mode === 'rss' && (
            <p className="prose-note">Paste a website, blog, or RSS / Atom / JSON feed link. Feeds are auto-discovered from regular site links.</p>
          )}
          {mode === 'dcard' && (
            <p className="prose-note">
              Dcard blocks direct server fetches via Cloudflare, so this creates a scoped Push Bridge token for our Chrome
              extension (syncing posts, ❤️ likes, and B1/B2 comments from your open Dcard tabs), or paste a self-hosted RSSHub Dcard URL below.
            </p>
          )}
          {mode === 'advanced' && (
            <>
              <p className="prose-note">
                Create a <strong>Push bridge token</strong> for our browser extension, <code>instagrapi</code>,{' '}
                <code>twikit</code>, or real-time <code>PyPtt</code> scripts. Self-hosted RSSHub links work directly under{' '}
                <strong>RSS / Web</strong>.
              </p>
              <div className="feed-cfg__opml-btns">
                <input
                  ref={opmlInputRef}
                  type="file"
                  accept=".opml,.xml,text/xml,application/xml,text/x-opml"
                  hidden
                  onChange={(e) => void handleOpmlFile(e)}
                />
                <button
                  type="button"
                  className="btn"
                  disabled={loading || opmlImporting}
                  onClick={() => opmlInputRef.current?.click()}
                >
                  Import OPML
                </button>
                {hasRssFeeds && (
                  <button type="button" className="btn btn--quiet" onClick={handleOpmlExport}>
                    Export OPML
                  </button>
                )}
              </div>
            </>
          )}

          <form className="feed-cfg__form" noValidate onSubmit={(e) => void handleAdd(e)}>
            {mode === 'rss' && (
              <input
                type="text"
                inputMode="url"
                className="text-input"
                aria-label="Feed URL"
                placeholder="https://blog.example.com or feed URL"
                value={url}
                disabled={submitting}
                onChange={(e) => {
                  const next = e.target.value;
                  setUrl(next);
                  if (!platformTouched) {
                    setPlatform(next.trim() ? detectFeedPlatform(next, title) : 'rss');
                  }
                }}
              />
            )}
            {mode === 'ptt' && (
              <div className="feed-cfg__ptt">
                <div className="feed-cfg__ptt-presets" role="group" aria-label="Popular PTT boards">
                  {PTT_BOARD_PRESETS.map((preset) => {
                    const selected = pttBoard.trim().toLowerCase() === preset.board.toLowerCase();
                    return (
                      <button
                        key={preset.board}
                        type="button"
                        aria-pressed={selected}
                        className={`feed-cfg__ptt-chip${selected ? ' is-active' : ''}`}
                        disabled={submitting}
                        onClick={() => {
                          setPttBoard(preset.board);
                          setError(null);
                        }}
                      >
                        <strong>{preset.board}</strong>
                        <span>{preset.label}</span>
                      </button>
                    );
                  })}
                </div>
                <div className="feed-cfg__row">
                  <input
                    type="text"
                    className="text-input"
                    aria-label="PTT board name"
                    placeholder="Board name or URL (e.g. Gossiping, Stock, Soft_Job)"
                    value={pttBoard}
                    maxLength={120}
                    disabled={submitting}
                    onChange={(e) => setPttBoard(e.target.value)}
                  />
                  <select
                    aria-label="Minimum push count"
                    value={pttMinPush}
                    disabled={submitting}
                    onChange={(e) => setPttMinPush(Number(e.target.value))}
                  >
                    {PTT_MIN_PUSH_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </div>
                <label className="feed-cfg__ptt-check">
                  <input
                    type="checkbox"
                    checked={pttSkipAnn}
                    disabled={submitting}
                    onChange={(e) => setPttSkipAnn(e.target.checked)}
                  />
                  <span>Skip pinned [公告] announcements (zero-login; live 推文 included)</span>
                </label>
                <details className="feed-cfg__ptt-adv">
                  <summary>
                    Advanced board filters (tags, keywords, authors)
                    {(pttTags.length > 0 || pttKeywordsText.trim() || pttAuthorsText.trim()) && ' · active'}
                  </summary>
                  <div className="feed-cfg__ptt-adv-body">
                    <div className="feed-cfg__ptt-tags" role="group" aria-label="Filter by PTT title tags">
                      {PTT_COMMON_TAGS.map((tag) => {
                        const active = hasTagCI(pttTags, tag);
                        return (
                          <button
                            key={tag}
                            type="button"
                            aria-pressed={active}
                            className={`ptt-filter-chip${active ? ' is-active' : ''}`}
                            disabled={submitting}
                            onClick={() => toggleTagIn(setPttTags, tag)}
                          >
                            [{tag}]
                          </button>
                        );
                      })}
                    </div>
                    <div className="feed-cfg__row">
                      <input
                        type="text"
                        className="text-input"
                        aria-label="PTT title keywords"
                        placeholder="Title keywords (optional, e.g. 台積電, 特價, AI)"
                        value={pttKeywordsText}
                        disabled={submitting}
                        onChange={(e) => setPttKeywordsText(e.target.value)}
                      />
                      <input
                        type="text"
                        className="text-input"
                        aria-label="PTT author IDs"
                        placeholder="Author IDs (optional, e.g. author1, author2)"
                        value={pttAuthorsText}
                        disabled={submitting}
                        onChange={(e) => setPttAuthorsText(e.target.value)}
                      />
                    </div>
                  </div>
                </details>
              </div>
            )}
            {mode === 'dcard' && (
              <div className="feed-cfg__ptt">
                <div className="feed-cfg__ptt-presets" role="group" aria-label="Popular Dcard forums">
                  {DCARD_FORUM_PRESETS.map((f) => {
                    const active = dcardForums.some((x) => x.toLowerCase() === f.alias.toLowerCase());
                    return (
                      <button
                        key={f.alias}
                        type="button"
                        aria-pressed={active}
                        className={`feed-cfg__ptt-chip${active ? ' is-active' : ''}`}
                        disabled={submitting}
                        onClick={() => toggleDcardForum(f.alias)}
                      >
                        <strong>{f.label}</strong>
                        <span>{f.alias}</span>
                      </button>
                    );
                  })}
                </div>
                <input
                  type="text"
                  className="text-input"
                  aria-label="Dcard forum alias"
                  placeholder="Other Dcard forum alias or URL (optional, e.g. tech_job)"
                  value={dcardForum}
                  maxLength={120}
                  disabled={submitting}
                  onChange={(e) => setDcardForum(e.target.value)}
                />
                <input
                  type="text"
                  inputMode="url"
                  className="text-input"
                  aria-label="Optional self-hosted RSSHub Dcard URL"
                  placeholder="Optional: paste a self-hosted RSSHub Dcard URL instead"
                  value={dcardRsshubUrl}
                  disabled={submitting}
                  onChange={(e) => setDcardRsshubUrl(e.target.value)}
                />
              </div>
            )}
            <div className="feed-cfg__row">
              <input
                type="text"
                className="text-input"
                aria-label="Feed label"
                placeholder={
                  mode === 'ptt'
                    ? 'Label (optional, e.g. PTT 股板)'
                    : mode === 'dcard'
                      ? 'Label (optional, e.g. Dcard 科技業)'
                      : mode === 'rss'
                        ? 'Label (optional, e.g. @natgeo)'
                        : 'Bridge name (e.g. My IG Home Feed)'
                }
                value={title}
                maxLength={120}
                disabled={submitting}
                onChange={(e) => {
                  const next = e.target.value;
                  setTitle(next);
                  if (!platformTouched && mode === 'rss' && (url.trim() || next.trim())) {
                    setPlatform(detectFeedPlatform(url, next));
                  }
                }}
              />
              {mode !== 'ptt' && mode !== 'dcard' && (
                <select
                  aria-label="Platform"
                  value={platform}
                  disabled={submitting}
                  onChange={(e) => {
                    setPlatform(e.target.value as FeedPlatform);
                    setPlatformTouched(true);
                  }}
                >
                  {FEED_PLATFORMS.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.label}
                    </option>
                  ))}
                </select>
              )}
              {mode !== 'advanced' && !(mode === 'dcard' && !dcardRsshubUrl.trim()) && (
                <select
                  aria-label="Poll interval"
                  value={intervalMinutes}
                  disabled={submitting}
                  onChange={(e) => setIntervalMinutes(Number(e.target.value))}
                >
                  {INTERVAL_OPTIONS.map((opt) => (
                    <option key={opt.minutes} value={opt.minutes}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              )}
              <button type="submit" className="btn btn--primary" disabled={submitting}>
                {submitting
                  ? 'Adding…'
                  : mode === 'advanced' || (mode === 'dcard' && !dcardRsshubUrl.trim())
                    ? 'Create bridge'
                    : 'Add & sync'}
              </button>
            </div>
            {error && (
              <p className="feed-cfg__error" role="alert">
                {error}
              </p>
            )}
          </form>
          </div>
        </div>
      )}

      {opmlCandidates && (
        <div className="feed-cfg__opml" role="region" aria-label="Import OPML feeds">
          <div className="feed-cfg__token-head">
            <strong>
              Found {opmlCandidates.length} new {opmlCandidates.length === 1 ? 'feed' : 'feeds'} in OPML
              {remainingFeedSlots < opmlCandidates.length
                ? ` (${remainingFeedSlots} ${remainingFeedSlots === 1 ? 'slot' : 'slots'} left in this space)`
                : ''}
            </strong>
            <button type="button" className="btn btn--quiet" disabled={opmlImporting} onClick={() => setOpmlCandidates(null)}>
              Cancel
            </button>
          </div>
          {remainingFeedSlots === 0 && (
            <p className="prose-note">This space already has {MAX_FEEDS_PER_SPACE} feeds. Remove one before importing more.</p>
          )}
          <ul className="feed-cfg__opml-list">
            {opmlCandidates.map((item) => {
              const checked = opmlSelected.has(item.url);
              const atCap = !checked && opmlSelected.size >= remainingFeedSlots;
              return (
                <li key={item.url}>
                  <label className="feed-cfg__opml-row">
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={opmlImporting || atCap}
                      onChange={(e) => {
                        setOpmlSelected((cur) => {
                          const next = new Set(cur);
                          if (e.target.checked) {
                            if (next.size < remainingFeedSlots) next.add(item.url);
                          } else {
                            next.delete(item.url);
                          }
                          return next;
                        });
                      }}
                    />
                    <span className={`bubble__feed-badge bubble__feed-badge--${item.platform}`}>
                      {feedPlatformLabel(item.platform)}
                    </span>
                    <span className="feed-cfg__opml-title">{item.title}</span>
                    {item.folder && <span className="feed-cfg__pill">{item.folder}</span>}
                  </label>
                </li>
              );
            })}
          </ul>
          <div className="feed-cfg__row">
            <button
              type="button"
              className="btn btn--primary"
              disabled={opmlImporting || opmlSelected.size === 0}
              onClick={() => void handleOpmlImport()}
            >
              {opmlImporting ? 'Importing…' : `Import ${opmlSelected.size} selected`}
            </button>
          </div>
        </div>
      )}

      {revealedToken && (
        <div className="feed-cfg__token" role="region" aria-label="Bridge token">
          <div className="feed-cfg__token-head">
            <strong>{revealedToken.title} — save this token now (shown once)</strong>
            <button type="button" className="btn btn--quiet" onClick={() => setRevealedToken(null)}>
              Done
            </button>
          </div>
          <div className="feed-cfg__token-line">
            <code data-testid="feed-bridge-token">{revealedToken.token}</code>
            <button type="button" className="btn" onClick={() => copyText(revealedToken.token, 'Token')}>
              Copy token
            </button>
          </div>
          <div className="feed-cfg__token-line">
            <code data-testid="feed-bridge-url">{revealedToken.pushUrl}</code>
            <button type="button" className="btn" onClick={() => copyText(revealedToken.pushUrl, 'Push URL')}>
              Copy URL
            </button>
          </div>
          {revealedToken.platform === 'dcard' && (() => {
            const targetBoards = revealedToken.dcardForums?.length
              ? revealedToken.dcardForums
              : vault.chat?.feed?.dcardBoards?.length
                ? vault.chat.feed.dcardBoards
                : ['trending', 'tech_job', 'stock'];
            const handleConnectExt = async () => {
              if (extBusy) return;
              const targetVaultId = vault.id;
              setExtBusy('connect');
              try {
                const res = await configureDcardExtension({
                  pushUrl: revealedToken.pushUrl,
                  token: revealedToken.token,
                  vaultId: targetVaultId,
                  spaceName: vault.name,
                  boards: targetBoards,
                  postsPerBoard: dcardPostsPerBoard,
                  autoSyncMinutes: dcardAutoSyncMinutes,
                  hotPrefetchLimit: dcardHotPrefetchLimit,
                });
                if (!mountedRef.current || vaultIdRef.current !== targetVaultId) return;
                if (res.ok) {
                  const latest = await pingDcardExtension();
                  if (mountedRef.current && vaultIdRef.current === targetVaultId && latest) setExtStatus(latest);
                  toast('Chrome extension connected — background sync & click-to-sync enabled');
                } else {
                  toast(res.error || 'Could not connect Chrome extension.');
                }
              } finally {
                if (mountedRef.current && vaultIdRef.current === targetVaultId) setExtBusy(null);
              }
            };
            return (
              <div className="dcard-quick-links">
                {extStatus?.installed && (
                  <div className="dcard-ext-bar">
                    <button
                      type="button"
                      className="btn btn--primary"
                      disabled={extBusy !== null}
                      onClick={() => void handleConnectExt()}
                    >
                      {extBusy === 'connect' ? 'Connecting…' : 'Connect Chrome Extension (1-click)'}
                    </button>
                    <span className="prose-note">
                      Pairs token &amp; boards automatically — syncs in the background without opening tabs.
                    </span>
                  </div>
                )}
                <p className="prose-note">
                  {extStatus?.installed
                    ? 'Or open any Dcard board below in a tab:'
                    : 'Paste the token into the Dcard field of our Chrome extension (extension/), then click Sync Dcard boards now (or Sync feeds in this space):'}
                </p>
                <div className="dcard-quick-links__row">
                  {targetBoards.map((alias) => (
                    <a
                      key={alias}
                      className="btn dcard-quick-links__btn"
                      href={dcardForumUrl(alias)}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      Dcard {dcardForumDisplayName(alias)} ↗
                    </a>
                  ))}
                </div>
              </div>
            );
          })()}
          <details className="feed-cfg__curl">
            <summary>
              {revealedToken.platform === 'ptt' ? 'Real-time PyPtt BBS bridge command' : 'Example curl request'}
            </summary>
            <pre>{curlSnippet}</pre>
            <button
              type="button"
              className="btn"
              onClick={() => copyText(curlSnippet, revealedToken.platform === 'ptt' ? 'PyPtt command' : 'curl snippet')}
            >
              {revealedToken.platform === 'ptt' ? 'Copy command' : 'Copy curl'}
            </button>
          </details>
        </div>
      )}

      {loading ? (
        <p className="prose-note">Loading feeds…</p>
      ) : loadError ? (
        <div className="feed-cfg__load-error">
          <span className="feed-cfg__error" role="alert">
            {loadError}
          </span>
          <button type="button" className="btn" onClick={() => void loadFeeds()}>
            Retry
          </button>
          {/* A failed list load shouldn't block adding a source: creating one doesn't depend on the list. */}
          {!adding && (
            <button type="button" className="btn" onClick={() => setAdding(true)}>
              + Add feed source
            </button>
          )}
        </div>
      ) : feeds.length === 0 ? null : (
        <>
          <ul className="feed-cfg__list">
            {feeds.map((feed) => {
              const busy = busyById[feed.id];
              const isConfirming = confirming?.feedId === feed.id ? confirming.kind : null;
              const pttParsed = feed.kind === 'rss' && feed.url ? parsePttBoardUrl(feed.url) : null;
              const pttFilterSummary = pttParsed ? formatPttFilterSummary(pttParsed) : '';
              const isEditingPtt = editingPttFeedId === feed.id && pttParsed !== null;
              return (
                <li key={feed.id} className="feed-cfg__item">
                  <div className="feed-cfg__item-main">
                    <div className="feed-cfg__item-top">
                      <span className={`bubble__feed-badge bubble__feed-badge--${feed.platform}`}>
                        {feedPlatformLabel(feed.platform)}
                      </span>
                      <strong className="feed-cfg__item-title">{feed.title}</strong>
                      {feed.paused && <span className="feed-cfg__pill">Paused</span>}
                      {(() => {
                        const sk = spaceFeedSourceKey(feed);
                        return sk && isFeedSourceKeySensitive(sk, { sensitiveSources }) ? (
                          <span className="feed-sensitive-badge">Sensitive</span>
                        ) : null;
                      })()}
                    </div>
                    {pttFilterSummary && <div className="feed-cfg__ptt-summary">{pttFilterSummary}</div>}
                    {feed.kind === 'push' && feed.platform === 'dcard' && vault.chat?.feed?.dcardBoards?.length ? (
                      <div className="feed-cfg__ptt-summary">
                        Boards: {vault.chat.feed.dcardBoards.map((b) => dcardForumDisplayName(b)).join(', ')}
                      </div>
                    ) : null}
                    {feed.url && <div className="feed-cfg__item-url">{feed.url}</div>}
                    <div className="feed-cfg__item-meta">
                      <span>{feed.kind === 'push' ? 'Push bridge' : `Every ${feed.intervalMinutes}m`}</span>
                      <span>·</span>
                      <span>{formatRelativePoll(feed.lastPolledAt, nowTick)}</span>
                      <span>·</span>
                      <span>{feed.lastItemCount} imported</span>
                    </div>
                    {!(feed.kind === 'push' && feed.platform === 'dcard' && (vault.chat?.feed?.dcardBoards?.length ?? 0) > 0) && (() => {
                      const sourceKey = spaceFeedSourceKey(feed);
                      if (!sourceKey) return null;
                      const isSens = isFeedSourceKeySensitive(sourceKey, { sensitiveSources });
                      const showAi = aiAvailable && !!aiProfile;
                      const digestOn = showAi
                        ? isSourceAutoSummarizeEnabled(aiProfile.autoDigest, aiProfile.autoDigestSources, sourceKey)
                        : false;
                      const postOn = showAi
                        ? isSourceAutoSummarizeEnabled(
                            aiProfile.autoSummarizePosts,
                            aiProfile.autoSummarizePostSources,
                            sourceKey,
                          )
                        : false;
                      const commentsOn = showAi
                        ? isSourceAutoSummarizeEnabled(
                            aiProfile.autoSummarizeComments,
                            aiProfile.autoSummarizeSources,
                            sourceKey,
                          )
                        : false;
                      const supportsComments = feed.platform === 'ptt' || feed.platform === 'dcard';
                      const label = pttParsed ? `PTT ${pttParsed.board}` : feed.title;
                      return (
                        <div className="feed-cfg__ai-row" role="group" aria-label={`Board options for ${label}`}>
                          <button
                            type="button"
                            aria-pressed={isSens}
                            aria-label={`Mark ${label} as sensitive`}
                            disabled={!!sensitiveSavingKeys[sourceKey]}
                            className={`feed-cfg__ai-pill feed-cfg__ai-pill--sensitive${isSens ? ' is-active' : ''}`}
                            onClick={() => toggleSensitiveBoard(sourceKey, label)}
                          >
                            {isSens ? 'Sensitive' : 'Mark sensitive'}
                          </button>
                          {showAi && (
                            <>
                              <span className="feed-cfg__ai-label">AI:</span>
                              <button
                                type="button"
                                aria-pressed={digestOn}
                                aria-label={`Background auto-digest for ${label}`}
                                title="Auto-digest new posts in the background (pauses at 20 calls remaining; shared cache = 0 quota)"
                                disabled={!!aiSavingKeys[`${sourceKey}:digest`]}
                                className={`feed-cfg__ai-pill${digestOn ? ' is-active' : ''}`}
                                onClick={() => toggleBoardAiSetting(sourceKey, label, 'digest', !digestOn)}
                              >
                                Auto-digest
                              </button>
                              <button
                                type="button"
                                aria-pressed={postOn}
                                aria-label={`Auto-summarize post on open for ${label}`}
                                title="Auto-summarize the post when you click inside (120+ chars; shared cache = 0 quota)"
                                disabled={!!aiSavingKeys[`${sourceKey}:post`]}
                                className={`feed-cfg__ai-pill${postOn ? ' is-active' : ''}`}
                                onClick={() => toggleBoardAiSetting(sourceKey, label, 'post', !postOn)}
                              >
                                Post on open
                              </button>
                              {supportsComments && (
                                <button
                                  type="button"
                                  aria-pressed={commentsOn}
                                  aria-label={`Auto-summarize comments on open for ${label}`}
                                  title="Auto-summarize comments when you click inside (5+ comments; shared cache = 0 quota)"
                                  disabled={!!aiSavingKeys[`${sourceKey}:comments`]}
                                  className={`feed-cfg__ai-pill${commentsOn ? ' is-active' : ''}`}
                                  onClick={() => toggleBoardAiSetting(sourceKey, label, 'comments', !commentsOn)}
                                >
                                  Comments on open
                                </button>
                              )}
                            </>
                          )}
                        </div>
                      );
                    })()}
                    {feed.lastError && <div className="feed-cfg__error">{feed.lastError}</div>}
                    {isEditingPtt && (
                      <div className="feed-cfg__ptt-edit">
                        <div className="feed-cfg__row">
                          <select
                            aria-label="Edit minimum push count"
                            value={editPttMinPush}
                            disabled={!!busy}
                            onChange={(e) => setEditPttMinPush(Number(e.target.value))}
                          >
                            {PTT_MIN_PUSH_OPTIONS.map((opt) => (
                              <option key={opt.value} value={opt.value}>
                                {opt.label}
                              </option>
                            ))}
                            {!PTT_MIN_PUSH_OPTIONS.some((o) => o.value === editPttMinPush) && (
                              <option value={editPttMinPush}>≥ {editPttMinPush} 推</option>
                            )}
                          </select>
                          <label className="feed-cfg__ptt-check">
                            <input
                              type="checkbox"
                              checked={editPttSkipAnn}
                              disabled={!!busy}
                              onChange={(e) => setEditPttSkipAnn(e.target.checked)}
                            />
                            <span>Skip [公告]</span>
                          </label>
                        </div>
                        <div className="feed-cfg__ptt-tags" role="group" aria-label="Edit PTT title tags">
                          {[
                            ...PTT_COMMON_TAGS,
                            ...editPttTags.filter((t) => !hasTagCI(PTT_COMMON_TAGS, t)),
                          ].map((tag) => {
                            const active = hasTagCI(editPttTags, tag);
                            return (
                              <button
                                key={tag}
                                type="button"
                                aria-pressed={active}
                                className={`ptt-filter-chip${active ? ' is-active' : ''}`}
                                disabled={!!busy}
                                onClick={() => toggleTagIn(setEditPttTags, tag)}
                              >
                                [{tag}]
                              </button>
                            );
                          })}
                        </div>
                        <div className="feed-cfg__row">
                          <input
                            type="text"
                            className="text-input"
                            aria-label="Edit PTT keywords"
                            placeholder="Keywords (comma-separated)"
                            value={editPttKeywords}
                            disabled={!!busy}
                            onChange={(e) => setEditPttKeywords(e.target.value)}
                          />
                          <input
                            type="text"
                            className="text-input"
                            aria-label="Edit PTT authors"
                            placeholder="Author IDs (comma-separated)"
                            value={editPttAuthors}
                            disabled={!!busy}
                            onChange={(e) => setEditPttAuthors(e.target.value)}
                          />
                        </div>
                        <div className="feed-cfg__row">
                          <button
                            type="button"
                            className="btn btn--primary"
                            disabled={!!busy}
                            onClick={() => void handleSavePttFilters(feed)}
                          >
                            {busy === 'edit' ? 'Saving…' : 'Save filters'}
                          </button>
                          <button
                            type="button"
                            className="btn btn--quiet"
                            disabled={!!busy}
                            onClick={() => setEditingPttFeedId(null)}
                          >
                            Cancel
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                  <div className="feed-cfg__item-actions">
                    {isConfirming === 'remove' ? (
                      <>
                        <button
                          type="button"
                          className="btn btn--danger"
                          disabled={!!busy}
                          onClick={() => void handleRemove(feed)}
                        >
                          {busy === 'remove' ? 'Removing…' : 'Confirm remove'}
                        </button>
                        <button type="button" className="btn btn--quiet" disabled={!!busy} onClick={() => setConfirming(null)}>
                          Cancel
                        </button>
                      </>
                    ) : isConfirming === 'rotate' ? (
                      <>
                        <button
                          type="button"
                          className="btn btn--primary"
                          disabled={!!busy}
                          onClick={() => void handleRotate(feed)}
                        >
                          {busy === 'rotate' ? 'Rotating…' : 'Replace old token'}
                        </button>
                        <button type="button" className="btn btn--quiet" disabled={!!busy} onClick={() => setConfirming(null)}>
                          Cancel
                        </button>
                      </>
                    ) : (
                      <>
                        {feed.kind === 'rss' ? (
                          <button
                            type="button"
                            className="btn"
                            disabled={!!busy || feed.paused}
                            title={feed.paused ? 'Resume feed to sync' : 'Sync feed now'}
                            onClick={() => void handleSync(feed)}
                          >
                            <Icon name="sync" size={14} />
                            <span>{busy === 'sync' ? 'Syncing…' : 'Sync'}</span>
                          </button>
                        ) : (
                          <>
                            {feed.platform === 'dcard' && isDcardExtensionLinkedToVault(extStatus, vault.id) && (
                              <button
                                type="button"
                                className="btn"
                                disabled={!!busy || feed.paused || extBusy !== null}
                                title={feed.paused ? 'Resume bridge to sync' : 'Sync Dcard boards in background via Chrome extension'}
                                onClick={() => void handleSyncDcardExt(feed)}
                              >
                                <Icon name="sync" size={14} />
                                <span>{busy === 'sync' ? 'Syncing…' : 'Sync boards'}</span>
                              </button>
                            )}
                            <button
                              type="button"
                              className="btn"
                              disabled={!!busy}
                              onClick={() => setConfirming({ feedId: feed.id, kind: 'rotate' })}
                            >
                              Rotate token
                            </button>
                          </>
                        )}
                        {pttParsed && (
                          <button
                            type="button"
                            className="btn btn--quiet"
                            aria-expanded={isEditingPtt}
                            disabled={!!busy}
                            onClick={() => (isEditingPtt ? setEditingPttFeedId(null) : startEditingPttFeed(feed))}
                          >
                            Filters
                          </button>
                        )}
                        <button
                          type="button"
                          className="btn btn--quiet"
                          disabled={!!busy}
                          onClick={() => void handleTogglePause(feed)}
                        >
                          {feed.paused ? 'Resume' : 'Pause'}
                        </button>
                        <button
                          type="button"
                          className="btn btn--quiet"
                          disabled={!!busy}
                          onClick={() => setConfirming({ feedId: feed.id, kind: 'remove' })}
                        >
                          Remove
                        </button>
                      </>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
          {!adding && (
            <div className="button-row vault-gap">
              <button type="button" className="btn" onClick={() => setAdding(true)}>
                + Add feed source
              </button>
            </div>
          )}
          {cloudAiEnabled && aiAvailable && feeds.some((f) => !(f.kind === 'push' && f.platform === 'dcard')) && (
            <p className="prose-note">
              AI per board: <strong>Auto-digest</strong> summarizes new posts in the background (pauses at 20 calls remaining) · <strong>Post on open</strong> (120+ chars) · <strong>Comments on open</strong> (5+ comments) · Shared cache uses 0 quota.
            </p>
          )}
          {!cloudAiEnabled && (
            <p className="prose-note">
              {vault.encryption
                ? 'End-to-end encrypted spaces do not use Cloud AI summaries.'
                : vault.lock === 'pin' || vault.pin || vault.hidden || vault.members_need_pin || vault.withheld
                  ? 'PIN-locked and hidden spaces do not use Cloud AI summaries.'
                  : 'Enable Cloud AI in Privacy & AI to turn on per-board auto-digest and on-open summaries.'}
            </p>
          )}
        </>
      )}
      </Section>

      {showDcardPanel && (
        <Section title="Dcard boards & extension">
          <div className="dcard-ext-bar">
            {dcardExtLinked ? (
              <>
                <span className="feed-cfg__pill">Chrome extension connected</span>
                {dcardPushFeed && (
                  <button
                    type="button"
                    className="btn"
                    disabled={extBusy !== null || !!busyById[dcardPushFeed.id] || dcardPushFeed.paused}
                    onClick={() => void handleSyncDcardExt(dcardPushFeed)}
                  >
                    <Icon name="sync" size={14} />
                    <span>{extBusy === 'sync' ? 'Syncing…' : 'Sync Dcard now'}</span>
                  </button>
                )}
              </>
            ) : extStatus?.installed && dcardPushFeed ? (
              <>
                <button
                  type="button"
                  className="btn btn--primary"
                  disabled={extBusy !== null || !!busyById[dcardPushFeed.id]}
                  onClick={() => void handleConnectExistingDcardExt()}
                >
                  {extBusy === 'connect' ? 'Connecting…' : 'Connect Chrome Extension'}
                </button>
                <span className="prose-note">Pairs this space automatically — no token copy-paste needed.</span>
              </>
            ) : (
              <span className="prose-note">
                Install the Notes Social Feed Bridge extension (<code>extension/</code>) in Chrome so this space can
                sync Dcard boards and clicked posts automatically.
              </span>
            )}
          </div>

          <form className="feed-cfg__form" onSubmit={(e) => void handleSaveDcardSettings(e)}>
            <div className="feed-cfg__ptt">
              <div className="feed-cfg__ptt-presets" role="group" aria-label="Dcard boards to sync">
                {DCARD_FORUM_PRESETS.map((f) => {
                  const active = dcardManagedBoards.some((x) => x.toLowerCase() === f.alias.toLowerCase());
                  return (
                    <button
                      key={f.alias}
                      type="button"
                      aria-pressed={active}
                      className={`feed-cfg__ptt-chip${active ? ' is-active' : ''}`}
                      disabled={dcardSaving}
                      onClick={() => toggleManagedDcardBoard(f.alias)}
                    >
                      <strong>{f.label}</strong>
                      <span>{f.alias}</span>
                    </button>
                  );
                })}
                {dcardManagedBoards
                  .filter((b) => !DCARD_FORUM_PRESETS.some((p) => p.alias.toLowerCase() === b.toLowerCase()))
                  .map((custom) => (
                    <button
                      key={custom}
                      type="button"
                      aria-pressed={true}
                      className="feed-cfg__ptt-chip is-active"
                      disabled={dcardSaving}
                      onClick={() => toggleManagedDcardBoard(custom)}
                    >
                      <strong>{dcardForumDisplayName(custom)}</strong>
                      <span>{custom} ×</span>
                    </button>
                  ))}
              </div>
              <input
                type="text"
                className="text-input"
                aria-label="Add custom Dcard board"
                placeholder="Add another board alias or URL (e.g. photography, talk)"
                value={dcardManagedExtra}
                maxLength={120}
                disabled={dcardSaving}
                onChange={(e) => {
                  setDcardManagedExtra(e.target.value);
                  setDcardSettingsError(null);
                }}
              />
            </div>

            <div className="feed-cfg__row">
              <label className="feed-cfg__mute-field">
                <span>Posts per board</span>
                <select
                  aria-label="Dcard posts per board"
                  value={dcardPostsPerBoard}
                  disabled={dcardSaving}
                  onChange={(e) => setDcardPostsPerBoard(Number(e.target.value))}
                >
                  {DCARD_POSTS_PER_BOARD_OPTIONS.map((opt) => (
                    <option key={opt.count} value={opt.count}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </label>
              <label className="feed-cfg__mute-field">
                <span>Background auto-sync</span>
                <select
                  aria-label="Dcard background auto-sync"
                  value={dcardAutoSyncMinutes}
                  disabled={dcardSaving}
                  onChange={(e) => setDcardAutoSyncMinutes(Number(e.target.value))}
                >
                  {DCARD_AUTO_SYNC_OPTIONS.map((opt) => (
                    <option key={opt.minutes} value={opt.minutes}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </label>
              <label className="feed-cfg__mute-field">
                <span>Hot-post prefetch</span>
                <select
                  aria-label="Dcard hot-post prefetch"
                  value={dcardHotPrefetchLimit}
                  disabled={dcardSaving}
                  onChange={(e) => {
                    const n = Number(e.target.value);
                    if (n === 0 || n === 10 || n === 30) setDcardHotPrefetchLimit(n);
                  }}
                >
                  {DCARD_HOT_PREFETCH_OPTIONS.map((opt) => (
                    <option key={opt.limit} value={opt.limit}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            {dcardSettingsError && (
              <p className="feed-cfg__error" role="alert">
                {dcardSettingsError}
              </p>
            )}

            <div className="feed-cfg__row">
              <button type="submit" className="btn btn--primary" disabled={dcardSaving}>
                {dcardSaving ? 'Saving…' : 'Save Dcard settings'}
              </button>
              <span className="prose-note">
                Saved in Notes and pushed automatically to the extension — no need to type boards in the popup.
              </span>
            </div>
          </form>

          {(() => {
            const seenBoards = new Set<string>();
            const boardAliases: string[] = [];
            const addBoard = (raw: string | undefined) => {
              const alias = raw ? normalizeDcardForumAlias(raw) : '';
              if (!alias) return;
              const low = alias.toLowerCase();
              if (seenBoards.has(low)) return;
              seenBoards.add(low);
              boardAliases.push(alias);
            };
            for (const b of vault.chat?.feed?.dcardBoards ?? []) addBoard(b);
            for (const c of index.live) {
              if (c.vaultId === vault.id && !c.deleted && c.feed?.platform === 'dcard' && c.feed.dcardForum) {
                addBoard(c.feed.dcardForum);
              }
            }
            for (const key of sensitiveSources) {
              if (key.startsWith('dcard:')) addBoard(key.slice(6));
            }
            if (!boardAliases.length) return null;
            return (
            <div className="feed-cfg__dcard-ai">
              <span className="newsroom-taste__sub">
                {aiAvailable && aiProfile ? 'Per-board settings (sensitive & AI summaries)' : 'Per-board sensitive label'}
              </span>
              {aiAvailable && aiProfile && (
                <p className="prose-note newsroom-board-ai__hint">
                  <strong>Auto-digest</strong> runs in the background (pauses at 20 calls left) · <strong>Post on open</strong> (120+ chars) · <strong>Comments on open</strong> (5+ comments) · Shared cache uses 0 quota.
                </p>
              )}
              <ul className="feed-cfg__dcard-ai-list">
                {boardAliases.map((alias) => {
                  const sourceKey = `dcard:${alias.toLowerCase()}`;
                  const label = `Dcard ${dcardForumDisplayName(alias)}`;
                  const isSens = isFeedSourceKeySensitive(sourceKey, { sensitiveSources });
                  const showAi = aiAvailable && !!aiProfile;
                  const digestOn = showAi
                    ? isSourceAutoSummarizeEnabled(aiProfile.autoDigest, aiProfile.autoDigestSources, sourceKey)
                    : false;
                  const postOn = showAi
                    ? isSourceAutoSummarizeEnabled(
                        aiProfile.autoSummarizePosts,
                        aiProfile.autoSummarizePostSources,
                        sourceKey,
                      )
                    : false;
                  const commentsOn = showAi
                    ? isSourceAutoSummarizeEnabled(
                        aiProfile.autoSummarizeComments,
                        aiProfile.autoSummarizeSources,
                        sourceKey,
                      )
                    : false;
                  return (
                    <li key={alias} className="feed-cfg__dcard-ai-row">
                      <span className="feed-cfg__dcard-ai-name">
                        {label}
                        {isSens && <span className="feed-sensitive-badge">Sensitive</span>}
                      </span>
                      <div className="feed-cfg__ai-row" role="group" aria-label={`Board settings for ${label}`}>
                        <button
                          type="button"
                          aria-pressed={isSens}
                          aria-label={`Mark ${label} as sensitive`}
                          disabled={!!sensitiveSavingKeys[sourceKey]}
                          className={`feed-cfg__ai-pill feed-cfg__ai-pill--sensitive${isSens ? ' is-active' : ''}`}
                          onClick={() => toggleSensitiveBoard(sourceKey, label)}
                        >
                          {isSens ? 'Sensitive' : 'Mark sensitive'}
                        </button>
                        {showAi && (
                          <>
                            <button
                              type="button"
                              aria-pressed={digestOn}
                              aria-label={`Background auto-digest for ${label}`}
                              title="Auto-digest new posts in the background (pauses at 20 calls remaining; shared cache = 0 quota)"
                              disabled={!!aiSavingKeys[`${sourceKey}:digest`]}
                              className={`feed-cfg__ai-pill${digestOn ? ' is-active' : ''}`}
                              onClick={() => toggleBoardAiSetting(sourceKey, label, 'digest', !digestOn)}
                            >
                              Auto-digest
                            </button>
                            <button
                              type="button"
                              aria-pressed={postOn}
                              aria-label={`Auto-summarize post on open for ${label}`}
                              title="Auto-summarize the post when you click inside (120+ chars; shared cache = 0 quota)"
                              disabled={!!aiSavingKeys[`${sourceKey}:post`]}
                              className={`feed-cfg__ai-pill${postOn ? ' is-active' : ''}`}
                              onClick={() => toggleBoardAiSetting(sourceKey, label, 'post', !postOn)}
                            >
                              Post on open
                            </button>
                            <button
                              type="button"
                              aria-pressed={commentsOn}
                              aria-label={`Auto-summarize comments on open for ${label}`}
                              title="Auto-summarize comments when you click inside (5+ comments; shared cache = 0 quota)"
                              disabled={!!aiSavingKeys[`${sourceKey}:comments`]}
                              className={`feed-cfg__ai-pill${commentsOn ? ' is-active' : ''}`}
                              onClick={() => toggleBoardAiSetting(sourceKey, label, 'comments', !commentsOn)}
                            >
                              Comments on open
                            </button>
                          </>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            </div>
            );
          })()}
        </Section>
      )}

      {(feeds.length > 0 || currentFeedSettings?.enabled) && (
        <Section title="Refetch & clear">
          <div className="feed-cfg__row">
            <button
              type="button"
              className="btn"
              disabled={loading || refetchBusy || clearBusy !== null}
              onClick={() => void handleRefetchAll()}
            >
              <Icon name="sync" size={14} />
              <span>{refetchBusy ? 'Refetching…' : 'Refetch & update posts'}</span>
            </button>
            {!clearConfirmOpen && (
              <button
                type="button"
                className="btn btn--quiet"
                disabled={refetchBusy || clearBusy !== null}
                onClick={() => setClearConfirmOpen(true)}
              >
                Clear feed posts…
              </button>
            )}
          </div>
          <p className="prose-note">
            {dcardExtLinked && staleDcardCards.length > 0
              ? `Refetches connected sources and updates up to ${staleDcardCards.length} older Dcard ${staleDcardCards.length === 1 ? 'post' : 'posts'} (real authors, likes, saved counts, and comments).`
              : 'Re-syncs active sources and updates existing posts when new metadata or fixes ship.'}
          </p>

          {clearConfirmOpen && (
            <div className="feed-cfg__add" role="region" aria-label="Confirm clear feed posts">
              <strong>Clear imported feed posts in this space?</strong>
              <p className="prose-note">
                Removes synced feed posts and resets sync history so the next fetch imports everything fresh with the
                latest parser. Your manual notes aren’t touched.
              </p>
              <label className="feed-cfg__ptt-check">
                <input
                  type="checkbox"
                  checked={clearKeepPinned}
                  disabled={clearBusy !== null}
                  onChange={(e) => setClearKeepPinned(e.target.checked)}
                />
                <span>Keep pinned and saved posts</span>
              </label>
              <div className="feed-cfg__row">
                <button
                  type="button"
                  className="btn btn--danger"
                  disabled={clearBusy !== null}
                  onClick={() => void handleClearFeeds(false)}
                >
                  {clearBusy === 'clear' ? 'Clearing…' : 'Clear posts'}
                </button>
                <button
                  type="button"
                  className="btn btn--primary"
                  disabled={clearBusy !== null}
                  onClick={() => void handleClearFeeds(true)}
                >
                  {clearBusy === 'clear-refetch' ? 'Clearing…' : 'Clear & refetch now'}
                </button>
                <button
                  type="button"
                  className="btn btn--quiet"
                  disabled={clearBusy !== null}
                  onClick={() => setClearConfirmOpen(false)}
                >
                  Cancel
                </button>
              </div>
            </div>
          )}
        </Section>
      )}

      {(feeds.length > 0 || currentFeedSettings?.enabled || fetchLogs.length > 0) && (
        <Section title="Fetch log">
          <div className="feed-fetch-log__bar">
            <div className="feed-fetch-log__tabs" role="tablist" aria-label="Filter fetch log by type">
              {(
                [
                  ['all', 'All'],
                  ['board', 'Boards'],
                  ['post', 'Posts'],
                  ['comments', 'Comments'],
                ] as const
              ).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  role="tab"
                  aria-selected={fetchLogKind === key}
                  className={`feed-cfg__tab${fetchLogKind === key ? ' is-active' : ''}`}
                  onClick={() => setFetchLogKind(key)}
                >
                  {label}
                </button>
              ))}
            </div>
            <div className="feed-fetch-log__actions">
              <button
                type="button"
                className="btn btn--quiet"
                disabled={fetchLogsLoading}
                onClick={() => void loadFetchLogs()}
              >
                <Icon name="sync" size={13} />
                <span>{fetchLogsLoading ? 'Loading…' : 'Refresh'}</span>
              </button>
              {fetchLogs.length > 0 && (
                <button
                  type="button"
                  className="btn btn--quiet"
                  disabled={fetchLogsClearing}
                  onClick={() => void handleClearFetchLogs()}
                >
                  {fetchLogsClearing ? 'Clearing…' : 'Clear'}
                </button>
              )}
            </div>
          </div>

          {(() => {
            const visibleLogs =
              fetchLogKind === 'all' ? fetchLogs : fetchLogs.filter((entry) => entry.kind === fetchLogKind);
            if (fetchLogsLoading && fetchLogs.length === 0) {
              return <p className="prose-note">Loading fetch history…</p>;
            }
            if (visibleLogs.length === 0) {
              return (
                <p className="prose-note">
                  No {fetchLogKind === 'all' ? '' : `${fetchLogKind} `}fetch activity recorded yet. Sync a board,
                  refetch a post, or browse Dcard to see recent fetches here.
                </p>
              );
            }
            return (
              <ul className="feed-fetch-log__list" aria-label="Recent feed fetches">
                {visibleLogs.map((entry) => {
                  const summaryBits: string[] = [];
                  if (entry.imported && entry.imported > 0) summaryBits.push(`+${entry.imported} new`);
                  if (entry.updated && entry.updated > 0) summaryBits.push(`${entry.updated} updated`);
                  if (!summaryBits.length && entry.count && entry.count > 0) {
                    summaryBits.push(
                      entry.kind === 'comments'
                        ? `${entry.count} ${entry.count === 1 ? 'comment' : 'comments'}`
                        : `${entry.count} ${entry.count === 1 ? 'item' : 'items'}`,
                    );
                  }
                  const exactTime = new Date(entry.at).toLocaleString();
                  return (
                    <li key={entry.id} className={`feed-fetch-log__item is-${entry.status}`}>
                      <div className="feed-fetch-log__top">
                        <span className={`feed-fetch-log__kind feed-fetch-log__kind--${entry.kind}`}>
                          {formatFetchLogKindLabel(entry.kind)}
                        </span>
                        <span className="feed-fetch-log__target" title={entry.target}>
                          {entry.target}
                        </span>
                        <span className={`feed-fetch-log__status is-${entry.status}`}>
                          {formatFetchLogStatusLabel(entry.status)}
                        </span>
                      </div>
                      <div className="feed-fetch-log__meta">
                        <span className="feed-fetch-log__source">{formatFetchLogSourceLabel(entry.source)}</span>
                        {summaryBits.length > 0 && (
                          <span className="feed-fetch-log__counts">· {summaryBits.join(', ')}</span>
                        )}
                        {entry.message && (
                          <span className="feed-fetch-log__msg" title={entry.message}>
                            · {entry.message}
                          </span>
                        )}
                        <time
                          className="feed-fetch-log__time"
                          dateTime={new Date(entry.at).toISOString()}
                          title={exactTime}
                        >
                          {formatFetchLogTime(entry.at)}
                        </time>
                      </div>
                    </li>
                  );
                })}
              </ul>
            );
          })()}
        </Section>
      )}
    </>
  );
}

export function FeedReaderPrefsSection({ vault }: { vault: Vault }) {
  const saveVault = useVaultSaver();
  const toast = useToast();
  const admin = isVaultAdmin(vault.role);
  const currentFeedSettings = vault.chat?.feed;
  const savedKeywords = (currentFeedSettings?.mutedKeywords ?? []).join(', ');
  const savedAuthors = (currentFeedSettings?.mutedAuthors ?? []).join(', ');
  const savedRetention = currentFeedSettings?.retentionDays ?? 0;
  const savedCalmMode = !!currentFeedSettings?.calmMode;
  const [retentionDays, setRetentionDays] = useState(savedRetention);
  const [calmMode, setCalmMode] = useState(savedCalmMode);
  const [mutedKeywordsText, setMutedKeywordsText] = useState(savedKeywords);
  const [mutedAuthorsText, setMutedAuthorsText] = useState(savedAuthors);
  const latestFeedPrefsRef = useRef<SpaceFeedSettings>(currentFeedSettings ?? {});

  const savedDcardBoardsJson = JSON.stringify(currentFeedSettings?.dcardBoards ?? []);
  const savedDcardPostsPerBoard = currentFeedSettings?.dcardPostsPerBoard;
  const savedDcardAutoSyncMinutes = currentFeedSettings?.dcardAutoSyncMinutes;
  const savedDcardHotPrefetchLimit = currentFeedSettings?.dcardHotPrefetchLimit;
  const savedDefaultMode = currentFeedSettings?.defaultMode;
  const savedSensitiveListJson = JSON.stringify(normalizeSensitiveSources(currentFeedSettings?.sensitiveSources ?? []));

  useEffect(() => {
    const parsedBoards = JSON.parse(savedDcardBoardsJson) as string[];
    const parsedSensitive = JSON.parse(savedSensitiveListJson) as string[];
    latestFeedPrefsRef.current = {
      ...latestFeedPrefsRef.current,
      dcardBoards: parsedBoards.length ? parsedBoards : undefined,
      dcardPostsPerBoard: savedDcardPostsPerBoard,
      dcardAutoSyncMinutes: savedDcardAutoSyncMinutes,
      dcardHotPrefetchLimit: savedDcardHotPrefetchLimit,
      defaultMode: savedDefaultMode,
      sensitiveSources: parsedSensitive.length ? parsedSensitive : undefined,
    };
  }, [
    vault.id,
    savedDcardBoardsJson,
    savedDcardPostsPerBoard,
    savedDcardAutoSyncMinutes,
    savedDcardHotPrefetchLimit,
    savedDefaultMode,
    savedSensitiveListJson,
  ]);

  useEffect(() => {
    setRetentionDays(savedRetention);
    latestFeedPrefsRef.current = { ...latestFeedPrefsRef.current, retentionDays: savedRetention || undefined };
  }, [vault.id, savedRetention]);

  useEffect(() => {
    setCalmMode(savedCalmMode);
    latestFeedPrefsRef.current = { ...latestFeedPrefsRef.current, calmMode: savedCalmMode || undefined };
  }, [vault.id, savedCalmMode]);

  useEffect(() => {
    setMutedKeywordsText(savedKeywords);
    latestFeedPrefsRef.current = {
      ...latestFeedPrefsRef.current,
      mutedKeywords: currentFeedSettings?.mutedKeywords,
    };
  }, [vault.id, savedKeywords]);

  useEffect(() => {
    setMutedAuthorsText(savedAuthors);
    latestFeedPrefsRef.current = {
      ...latestFeedPrefsRef.current,
      mutedAuthors: currentFeedSettings?.mutedAuthors,
    };
  }, [vault.id, savedAuthors]);

  if (!admin || vault.encryption) return null;

  const updateFeedPrefs = (patch: Partial<SpaceFeedSettings>, message: string) => {
    const nextFeed: SpaceFeedSettings = {
      ...latestFeedPrefsRef.current,
      ...(vault.chat?.feed?.defaultMode ? { defaultMode: vault.chat.feed.defaultMode } : {}),
      ...patch,
      enabled: true,
    };
    const nextChat = parseVaultChatSettings({ ...(vault.chat ?? {}), feed: nextFeed });
    if (nextChat === undefined) {
      toast('Could not save feed settings — check values and try again.');
      return;
    }
    latestFeedPrefsRef.current = nextChat?.feed ?? {};
    if ('retentionDays' in patch) setRetentionDays(nextFeed.retentionDays ?? 0);
    if ('calmMode' in patch) setCalmMode(!!nextFeed.calmMode);
    void saveVault(vault.id, { chat: nextChat }, message);
  };

  return (
    <Section title="Reader preferences">
      <label className="field-row">
        <span className="field-row__label">Auto-prune old feed posts</span>
        <select
          aria-label="Auto-prune old feed posts"
          value={retentionDays}
          onChange={(e) => {
            const days = Number(e.target.value);
            updateFeedPrefs(
              { retentionDays: days || undefined },
              days ? `Feed posts auto-prune after ${days} days` : 'Feed posts kept forever',
            );
          }}
        >
          {FEED_RETENTION_OPTIONS.map((o) => (
            <option key={o.days} value={o.days}>
              {o.label}
            </option>
          ))}
        </select>
      </label>
      <p className="prose-note">Pinned, commented, reminded, tagged, todo, and Drive-saved posts are always kept.</p>

      <SettingToggle
        label="Calm mode"
        note="Hide unread counts and unread dividers on this space"
        checked={calmMode}
        onChange={(on) =>
          updateFeedPrefs(
            { calmMode: on || undefined },
            on ? 'Calm mode on (unread badges hidden)' : 'Calm mode off',
          )
        }
      />

      <form
        className="feed-cfg__mutes"
        onSubmit={(e) => {
          e.preventDefault();
          updateFeedPrefs(
            {
              mutedKeywords: splitListInput(mutedKeywordsText, false),
              mutedAuthors: splitListInput(mutedAuthorsText, true),
            },
            'Soft-mute mufflers updated',
          );
        }}
      >
        <label className="feed-cfg__mute-field">
          <span>Soft-mute keywords (comma-separated)</span>
          <input
            type="text"
            className="text-input"
            aria-label="Muted keywords"
            placeholder="spoilers, giveaway, promo"
            value={mutedKeywordsText}
            onChange={(e) => setMutedKeywordsText(e.target.value)}
          />
        </label>
        <label className="feed-cfg__mute-field">
          <span>Soft-mute authors (comma-separated)</span>
          <input
            type="text"
            className="text-input"
            aria-label="Muted authors"
            placeholder="@noisyaccount, BrandName"
            value={mutedAuthorsText}
            onChange={(e) => setMutedAuthorsText(e.target.value)}
          />
        </label>
        <div className="feed-cfg__row">
          <button type="submit" className="btn">
            Save mufflers
          </button>
          <span className="prose-note">Matching posts collapse into a 1-line stub you can still peek at.</span>
        </div>
      </form>
    </Section>
  );
}
