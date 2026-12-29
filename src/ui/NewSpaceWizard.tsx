import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import { createVaultKey } from '../crypto/vaultKeys';
import { DCARD_FORUM_PRESETS, dcardForumDisplayName, dcardForumUrl } from '../domain/dcardParser';
import {
  configureDcardExtension,
  pingDcardExtension,
  syncDcardBoardsViaExtension,
  type DcardExtensionStatus,
} from './dcardExtensionBridge';
import {
  buildFeedSpacePayload,
  DEFAULT_FEED_SPACE_RETENTION_DAYS,
  FEED_SOURCE_CATALOG,
  getFeedSourcePreset,
  resolveDcardForumSelection,
  suggestFeedSpaceName,
  type FeedSourcePresetId,
} from '../domain/feedSourcesCatalog';
import { hashPin, MIN_PIN_LENGTH } from '../domain/pin';
import type { PrivacyTier } from '../domain/privacyTiers';
import { PTT_BOARD_PRESETS } from '../domain/pttParser';
import { useCards } from '../state/CardsContext';
import { useFeature } from '../state/features';
import { trackEvent } from '../state/telemetry';
import { SyncAuthExpired, SyncOffline } from '../sync/engine';
import { createSpaceFeed, createVault, deleteVault } from '../sync/http';
import { journalPath } from './paths';
import { PinInput, PinStrength } from './PinInput';
import { PrivacyTierPicker } from './PrivacyTierPicker';
import { RecoveryKeyDialog } from './RecoveryKeyDialog';
import { useToast } from './Toast';

const pinError = `Use at least ${MIN_PIN_LENGTH} characters.`;

type SpaceKind = 'normal' | 'feed';

export function NewSpaceWizard() {
  const { repo, engine, accountId, keyring, locks, vaults } = useCards();
  const privateSpacesOn = useFeature('private_spaces');
  const toast = useToast();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();

  const initialSourceParam = searchParams.get('source');
  const initialKind: SpaceKind =
    searchParams.get('kind') === 'feed' || FEED_SOURCE_CATALOG.some((s) => s.id === initialSourceParam)
      ? 'feed'
      : 'normal';
  const initialPreset: FeedSourcePresetId = FEED_SOURCE_CATALOG.some((s) => s.id === initialSourceParam)
    ? (initialSourceParam as FeedSourcePresetId)
    : 'ptt';

  const mountedRef = useRef(true);
  const submittingRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const [spaceKind, setSpaceKind] = useState<SpaceKind>(initialKind);

  // Normal space state
  const [name, setName] = useState('');
  const [tier, setTier] = useState<PrivacyTier>('standard');
  const [pin, setPin] = useState('');
  const [recovery, setRecovery] = useState<{ key: string; vaultId: string } | null>(null);

  // Feed space state (zero-config onboarding: just pick boards/source and go)
  const [presetId, setPresetId] = useState<FeedSourcePresetId>(initialPreset);
  const [feedSpaceName, setFeedSpaceName] = useState(() => suggestFeedSpaceName(initialPreset));
  const [feedNameTouched, setFeedNameTouched] = useState(false);
  const [pttBoards, setPttBoards] = useState<string[]>([]);
  const [pttBoard, setPttBoard] = useState('');
  const [dcardForums, setDcardForums] = useState<string[]>([]);
  const [dcardForum, setDcardForum] = useState('');
  const [dcardRsshubUrl, setDcardRsshubUrl] = useState('');
  const [feedUrl, setFeedUrl] = useState('');
  const [subreddit, setSubreddit] = useState('');

  // Shared submission & bridge token state
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [createdBridge, setCreatedBridge] = useState<{
    vaultId: string;
    spaceName: string;
    presetId: FeedSourcePresetId;
    token: string;
    pushUrl: string;
    dcardForums?: string[];
  } | null>(null);
  const [extStatus, setExtStatus] = useState<DcardExtensionStatus | null>(null);
  const [extConnected, setExtConnected] = useState(false);
  const [extBusy, setExtBusy] = useState<'connect' | 'sync' | null>(null);

  useEffect(() => {
    if (presetId !== 'dcard' && (!createdBridge || createdBridge.presetId !== 'dcard')) return;
    let cancelled = false;
    setExtConnected(false);
    setExtBusy(null);
    void pingDcardExtension().then((status) => {
      if (!cancelled && mountedRef.current) setExtStatus(status);
    });
    return () => {
      cancelled = true;
    };
  }, [presetId, createdBridge]);

  const preset = getFeedSourcePreset(presetId);
  const directSources = FEED_SOURCE_CATALOG.filter((s) => s.group === 'direct');
  const bridgeSources = FEED_SOURCE_CATALOG.filter((s) => s.group === 'bridge');

  const updateSuggestedName = (
    nextPreset: FeedSourcePresetId,
    nextOpts: {
      pttBoard?: string;
      pttBoards?: readonly string[];
      dcardForum?: string;
      dcardForums?: readonly string[];
      url?: string;
      subreddit?: string;
    },
    forceReset = false,
  ) => {
    if (feedNameTouched && !forceReset) return;
    setFeedSpaceName(suggestFeedSpaceName(nextPreset, nextOpts));
  };

  const selectPreset = (nextId: FeedSourcePresetId) => {
    setPresetId(nextId);
    setError(null);
    updateSuggestedName(nextId, { pttBoard, pttBoards, dcardForum, dcardForums, url: feedUrl, subreddit });
  };

  const toggleDcardForum = (alias: string) => {
    const low = alias.toLowerCase();
    const next = dcardForums.some((f) => f.toLowerCase() === low)
      ? dcardForums.filter((f) => f.toLowerCase() !== low)
      : [...dcardForums, alias];
    setDcardForums(next);
    setError(null);
    updateSuggestedName('dcard', { dcardForum, dcardForums: next });
  };

  const togglePttBoard = (board: string) => {
    const low = board.toLowerCase();
    const next = pttBoards.some((b) => b.toLowerCase() === low)
      ? pttBoards.filter((b) => b.toLowerCase() !== low)
      : [...pttBoards, board];
    setPttBoards(next);
    setError(null);
    updateSuggestedName('ptt', { pttBoard, pttBoards: next });
  };

  const onKindKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (submitting) return;
    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft' || e.key === 'Home' || e.key === 'End') {
      e.preventDefault();
      const next: SpaceKind =
        e.key === 'Home' ? 'normal' : e.key === 'End' ? 'feed' : spaceKind === 'normal' ? 'feed' : 'normal';
      setSpaceKind(next);
      setError(null);
      const tabs = e.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]');
      tabs[next === 'normal' ? 0 : 1]?.focus();
    }
  };

  const copyText = (value: string, label: string) => {
    void navigator.clipboard?.writeText(value).then(
      () => toast(`${label} copied`),
      () => toast('Could not copy to clipboard'),
    );
  };

  // Normal space submit (exact existing offline-first behavior)
  const needsPin = tier !== 'standard';
  const encrypt = tier === 'encrypted';

  const submitNormal = async (e: FormEvent) => {
    e.preventDefault();
    if (submittingRef.current || submitting || !name.trim()) return;
    if (needsPin && pin.length < MIN_PIN_LENGTH) return setError(pinError);
    setError(null);
    submittingRef.current = true;
    setSubmitting(true);
    try {
      const sealed = encrypt ? await createVaultKey(pin) : null;
      const hashed = tier === 'locked' ? await hashPin(pin) : null;
      const created = await repo.createVaultLocal(accountId, {
        name: name.trim(),
        pin: hashed,
        encryption: sealed?.encryption ?? null,
      });
      trackEvent('space_created');
      if (sealed) trackEvent('space_encrypted');
      if (sealed) {
        keyring.setVaults([...vaults, created]);
        keyring.set(created.id, sealed.key);
      }
      if (needsPin) locks.unlockVerified(created.id);
      void engine.sync();
      toast(`Created “${created.name}”`);
      if (!mountedRef.current) return;
      if (sealed) setRecovery({ key: sealed.recoveryKey, vaultId: created.id });
      else void navigate(journalPath({ vaultId: created.id }), { replace: true });
    } catch {
      if (mountedRef.current) toast("That space couldn't be created.");
    } finally {
      submittingRef.current = false;
      if (mountedRef.current) setSubmitting(false);
    }
  };

  // Feed space submit: create server vault (14-day default Auto-Prune) -> attach feed(s) -> persist locally -> sync -> open space
  const submitFeed = async (e: FormEvent) => {
    e.preventDefault();
    if (submittingRef.current || submitting) return;
    setError(null);
    const built = buildFeedSpacePayload({
      presetId,
      pttBoard,
      pttBoards,
      dcardForum,
      dcardForums,
      url: preset.mode === 'dcard' ? dcardRsshubUrl : feedUrl,
      subreddit,
      spaceName: feedSpaceName,
    });
    if (!built.ok) {
      setError(built.error);
      return;
    }

    submittingRef.current = true;
    setSubmitting(true);
    let createdVaultId: string | null = null;
    try {
      const resolvedDcardBoards = presetId === 'dcard' ? resolveDcardForumSelection(dcardForums, dcardForum) : [];
      const created = await createVault({
        name: built.spaceName,
        chat: {
          feed: {
            enabled: true,
            retentionDays: DEFAULT_FEED_SPACE_RETENTION_DAYS,
            ...(resolvedDcardBoards.length ? { dcardBoards: resolvedDcardBoards } : {}),
          },
        },
      });
      createdVaultId = created.id;

      let totalImported = 0;
      let firstSyncError: string | null = null;
      const failedAttachLabels: string[] = [];
      let bridgeToken: string | undefined;
      let bridgePushUrl: string | undefined;
      let attachedCount = 0;

      // Attach feeds sequentially so multi-board PTT gets a fresh Worker request & CPU budget per board.
      for (const spec of built.feeds) {
        try {
          const res = await createSpaceFeed(created.id, spec);
          attachedCount++;
          // Once at least one feed is attached, never roll back the vault if a later board or sync blips.
          createdVaultId = null;
          totalImported += res.imported ?? 0;
          if (!firstSyncError && res.feed.lastError) firstSyncError = res.feed.lastError;
          if (spec.kind === 'push' && res.token && res.pushUrl) {
            bridgeToken = res.token;
            bridgePushUrl = res.pushUrl;
          }
        } catch (err) {
          if (attachedCount === 0) throw err;
          failedAttachLabels.push(spec.pttBoard || spec.title || 'feed');
          if (!firstSyncError) {
            firstSyncError = err instanceof Error ? err.message : 'failed to attach';
          }
        }
      }

      trackEvent('space_created');
      await repo.putVaults([created]).catch(() => undefined);
      await engine.sync().catch(() => undefined);
      if (!mountedRef.current) return;

      if (built.feed.kind === 'push' && bridgeToken && bridgePushUrl) {
        const targetBoards =
          presetId === 'dcard'
            ? resolvedDcardBoards.length
              ? resolvedDcardBoards
              : ['trending', 'tech_job', 'stock']
            : [];
        // When the Chrome extension is installed, auto-pair Dcard silently — zero copy-paste token screen!
        if (presetId === 'dcard') {
          const ext = extStatus?.installed ? extStatus : await pingDcardExtension();
          if (ext?.installed) {
            const replacedOther = !!ext.dcardVaultId && ext.dcardVaultId !== created.id;
            const prevLabel = ext.dcardSpaceName || 'your previous Dcard space';
            const paired = await configureDcardExtension({
              pushUrl: bridgePushUrl,
              token: bridgeToken,
              vaultId: created.id,
              spaceName: created.name,
              boards: targetBoards,
              postsPerBoard: 20,
              autoSyncMinutes: 0,
            });
            if (!mountedRef.current) return;
            if (paired.ok) {
              void syncDcardBoardsViaExtension({ vaultId: created.id, boards: targetBoards, postsPerBoard: 20 }).then((r) => {
                if (r.ok) void engine.sync().catch(() => undefined);
              });
              toast(
                replacedOther
                  ? `Created “${created.name}” · switched Chrome extension from ${prevLabel}`
                  : `Created “${created.name}” · Chrome extension connected automatically`,
              );
              void navigate(journalPath({ vaultId: created.id }), { replace: true });
              return;
            }
          }
        }
        setCreatedBridge({
          vaultId: created.id,
          spaceName: created.name,
          presetId,
          token: bridgeToken,
          pushUrl: bridgePushUrl,
          ...(presetId === 'dcard' ? { dcardForums: targetBoards } : {}),
        });
        toast(`Created “${created.name}” — copy your bridge token`);
        return;
      }

      if (failedAttachLabels.length > 0) {
        toast(`Created “${created.name}”, but couldn't attach ${failedAttachLabels.join(', ')} (${firstSyncError ?? 'error'})`);
      } else if (firstSyncError) {
        toast(`Created “${created.name}”, but first sync had an issue: ${firstSyncError}`);
      } else {
        toast(
          totalImported > 0
            ? `Created “${created.name}” · imported ${totalImported} ${totalImported === 1 ? 'post' : 'posts'}`
            : `Created “${created.name}”`,
        );
      }
      void navigate(journalPath({ vaultId: created.id }), { replace: true });
    } catch (err) {
      if (createdVaultId) {
        await deleteVault(createdVaultId).catch(() => undefined);
      }
      if (!mountedRef.current) return;
      if (err instanceof SyncOffline) {
        setError("You're offline — reconnect to create a feed-linked space.");
      } else if (err instanceof SyncAuthExpired) {
        setError('Your session expired — sign in again to create a feed-linked space.');
      } else {
        setError(err instanceof Error ? err.message : "That feed space couldn't be created.");
      }
    } finally {
      submittingRef.current = false;
      if (mountedRef.current) setSubmitting(false);
    }
  };

  if (createdBridge) {
    const snippet =
      createdBridge.presetId === 'ptt-live'
        ? `pip install PyPtt requests\nNOTES_PUSH_URL="${createdBridge.pushUrl}" \\\nNOTES_FEED_TOKEN="${createdBridge.token}" \\\nPTT_ID="your_ptt_id" PTT_PASSWORD="your_ptt_password" \\\nPTT_BOARDS="Stock,Soft_Job,Lifeismoney" \\\npython3 bridges/ptt_bbs_bridge.py --watch`
        : `curl -X POST "${createdBridge.pushUrl}" \\\n  -H "Authorization: Bearer ${createdBridge.token}" \\\n  -H "Content-Type: application/json" \\\n  -d '{"items":[{"externalId":"demo-1","author":"@handle","text":"Hello from my feed!"}]}'`;
    return (
      <div className="new-space__done" role="region" aria-label="Feed bridge created">
        <div className="feed-cfg__token">
          <div className="feed-cfg__token-head">
            <strong>{createdBridge.spaceName} is ready — save this token now (shown once)</strong>
          </div>
          <div className="feed-cfg__token-line">
            <code data-testid="new-space-bridge-token">{createdBridge.token}</code>
            <button type="button" className="btn" onClick={() => copyText(createdBridge.token, 'Token')}>
              Copy token
            </button>
          </div>
          <div className="feed-cfg__token-line">
            <code data-testid="new-space-bridge-url">{createdBridge.pushUrl}</code>
            <button type="button" className="btn" onClick={() => copyText(createdBridge.pushUrl, 'Push URL')}>
              Copy URL
            </button>
          </div>
          {createdBridge.presetId === 'dcard' && (() => {
            const targetBoards = createdBridge.dcardForums?.length ? createdBridge.dcardForums : ['trending', 'tech_job', 'stock'];
            const handleConnectExt = async () => {
              if (extBusy) return;
              setExtBusy('connect');
              try {
                const res = await configureDcardExtension({
                  pushUrl: createdBridge.pushUrl,
                  token: createdBridge.token,
                  vaultId: createdBridge.vaultId,
                  spaceName: createdBridge.spaceName,
                  boards: targetBoards,
                  postsPerBoard: 20,
                  autoSyncMinutes: 0,
                });
                if (!mountedRef.current) return;
                if (res.ok) {
                  setExtConnected(true);
                  toast('Chrome extension connected to this Dcard space');
                } else {
                  toast(res.error || 'Could not connect Chrome extension.');
                }
              } finally {
                if (mountedRef.current) setExtBusy(null);
              }
            };
            const handleSyncExtBoards = async () => {
              if (extBusy) return;
              setExtBusy('sync');
              try {
                const res = await syncDcardBoardsViaExtension({ vaultId: createdBridge.vaultId, boards: targetBoards });
                if (!mountedRef.current) return;
                if (res.ok) {
                  await engine.sync().catch(() => undefined);
                  if (!mountedRef.current) return;
                  const count = res.boardsSynced || targetBoards.length;
                  const refusedNote = res.blocked ? ' · Dcard refused some boards' : '';
                  toast(
                    res.imported
                      ? `Synced ${count} Dcard ${count === 1 ? 'board' : 'boards'} · ${res.imported} new ${res.imported === 1 ? 'post' : 'posts'}${refusedNote}`
                      : `Dcard boards synced${refusedNote}`,
                  );
                } else {
                  toast(res.error || 'Could not sync Dcard boards.');
                }
              } finally {
                if (mountedRef.current) setExtBusy(null);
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
                      onClick={() => void (extConnected ? handleSyncExtBoards() : handleConnectExt())}
                    >
                      {extBusy === 'connect'
                        ? 'Connecting…'
                        : extBusy === 'sync'
                          ? 'Syncing boards…'
                          : extConnected
                            ? 'Sync boards now'
                            : 'Connect Chrome Extension (1-click)'}
                    </button>
                    <span className="prose-note">
                      {extConnected
                        ? 'Connected — syncs boards in the background and fetches posts when you click them.'
                        : 'Extension detected — pair token & boards automatically without copy-pasting.'}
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
          <details className="feed-cfg__curl" open={createdBridge.presetId === 'ptt-live'}>
            <summary>
              {createdBridge.presetId === 'ptt-live' ? 'Real-time PyPtt BBS bridge command' : 'Example push request'}
            </summary>
            <pre>{snippet}</pre>
            <button
              type="button"
              className="btn"
              onClick={() => copyText(snippet, createdBridge.presetId === 'ptt-live' ? 'PyPtt command' : 'curl snippet')}
            >
              Copy command
            </button>
          </details>
        </div>
        <button
          type="button"
          className="btn btn--primary"
          onClick={() => void navigate(journalPath({ vaultId: createdBridge.vaultId }), { replace: true })}
        >
          Open “{createdBridge.spaceName}” →
        </button>
      </div>
    );
  }

  return (
    <div className="new-space">
      <div className="new-space__kind-grid" role="tablist" aria-label="Space type" onKeyDown={onKindKeyDown}>
        <button
          type="button"
          role="tab"
          aria-selected={spaceKind === 'normal'}
          tabIndex={spaceKind === 'normal' ? 0 : -1}
          className={`new-space__kind-card${spaceKind === 'normal' ? ' is-active' : ''}`}
          disabled={submitting}
          onClick={() => {
            setSpaceKind('normal');
            setError(null);
          }}
        >
          <strong>Normal space</strong>
          <span>Personal or shared notes, todos, and chat. Supports PIN lock & E2EE.</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={spaceKind === 'feed'}
          tabIndex={spaceKind === 'feed' ? 0 : -1}
          className={`new-space__kind-card${spaceKind === 'feed' ? ' is-active' : ''}`}
          disabled={submitting}
          onClick={() => {
            setSpaceKind('feed');
            setError(null);
          }}
        >
          <strong>From a feed source</strong>
          <span>Auto-sync PTT boards, RSS, YouTube, Reddit, or social bridges into a space.</span>
        </button>
      </div>

      {spaceKind === 'normal' ? (
        <form className="vault-form" onSubmit={(e) => void submitNormal(e)}>
          <input
            className="text-input"
            value={name}
            placeholder="Space name"
            aria-label="Space name"
            maxLength={80}
            disabled={submitting}
            onChange={(e) => setName(e.target.value)}
          />
          {privateSpacesOn && (
            <>
              <PrivacyTierPicker
                value={tier}
                onChange={(next) => {
                  setTier(next);
                  setError(null);
                  if (next === 'standard') setPin('');
                }}
              />
              {needsPin && (
                <>
                  <PinInput
                    value={pin}
                    placeholder="Set a PIN for this space"
                    aria-label="PIN"
                    onChange={(e) => setPin(e.target.value)}
                  />
                  {encrypt && <PinStrength pin={pin} />}
                </>
              )}
            </>
          )}
          <button
            type="submit"
            className="btn btn--primary"
            disabled={submitting || !name.trim() || (needsPin && !pin)}
          >
            {submitting ? 'Creating…' : 'Create space'}
          </button>
          {error && (
            <p className="lock-panel__error" role="alert">
              {error}
            </p>
          )}
          {recovery && (
            <RecoveryKeyDialog
              recoveryKey={recovery.key}
              onClose={() => void navigate(journalPath({ vaultId: recovery.vaultId }), { replace: true })}
            />
          )}
        </form>
      ) : (
        <form className="vault-form new-space__feed-form" noValidate onSubmit={(e) => void submitFeed(e)}>
          <div className="new-space__radiogroup" role="radiogroup" aria-label="Feed source">
            <div className="new-space__group" role="group" aria-labelledby="new-space-direct-label">
              <span id="new-space-direct-label" className="new-space__group-label">
                Direct feeds (zero-login)
              </span>
              <div className="new-space__sources">
                {directSources.map((src) => {
                  const active = presetId === src.id;
                  return (
                    <button
                      key={src.id}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      className={`new-space__source-card${active ? ' is-active' : ''}`}
                      disabled={submitting}
                      onClick={() => selectPreset(src.id)}
                    >
                      <div className="new-space__source-top">
                        <strong>{src.name}</strong>
                        <span className="new-space__source-badge">{src.badge}</span>
                      </div>
                      <span className="new-space__source-sub">{src.subtitle}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="new-space__group" role="group" aria-labelledby="new-space-bridge-label">
              <span id="new-space-bridge-label" className="new-space__group-label">
                Logged-in & real-time bridges
              </span>
              <div className="new-space__sources">
                {bridgeSources.map((src) => {
                  const active = presetId === src.id;
                  return (
                    <button
                      key={src.id}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      className={`new-space__source-card${active ? ' is-active' : ''}`}
                      disabled={submitting}
                      onClick={() => selectPreset(src.id)}
                    >
                      <div className="new-space__source-top">
                        <strong>{src.name}</strong>
                        <span className="new-space__source-badge">{src.badge}</span>
                      </div>
                      <span className="new-space__source-sub">{src.subtitle}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          </div>

          <div className="new-space__config">
            {preset.mode === 'ptt' && (
              <div className="feed-cfg__ptt">
                <p className="prose-note">
                  Pick one or more popular boards to follow{pttBoards.length > 0 ? ` (${pttBoards.length} selected)` : ''}:
                </p>
                <div className="feed-cfg__ptt-presets" role="group" aria-label="Popular PTT boards">
                  {PTT_BOARD_PRESETS.map((b) => {
                    const selected = pttBoards.some((x) => x.toLowerCase() === b.board.toLowerCase());
                    return (
                      <button
                        key={b.board}
                        type="button"
                        aria-pressed={selected}
                        className={`feed-cfg__ptt-chip${selected ? ' is-active' : ''}`}
                        disabled={submitting}
                        onClick={() => togglePttBoard(b.board)}
                      >
                        <strong>{b.board}</strong>
                        {b.label !== b.board && <span>{b.label}</span>}
                      </button>
                    );
                  })}
                </div>
                <input
                  type="text"
                  className="text-input"
                  aria-label="PTT board name"
                  placeholder="Other board name or URL (optional)"
                  value={pttBoard}
                  maxLength={120}
                  disabled={submitting}
                  onChange={(e) => {
                    const next = e.target.value;
                    setPttBoard(next);
                    updateSuggestedName('ptt', { pttBoard: next, pttBoards });
                  }}
                />
              </div>
            )}

            {preset.mode === 'dcard' && (
              <div className="feed-cfg__ptt">
                <p className="prose-note">
                  Pick the Dcard forums you plan to follow{dcardForums.length > 0 ? ` (${dcardForums.length} selected)` : ''}:
                </p>
                <div className="feed-cfg__ptt-presets" role="group" aria-label="Popular Dcard forums">
                  {DCARD_FORUM_PRESETS.map((f) => {
                    const selected = dcardForums.some((x) => x.toLowerCase() === f.alias.toLowerCase());
                    return (
                      <button
                        key={f.alias}
                        type="button"
                        aria-pressed={selected}
                        className={`feed-cfg__ptt-chip${selected ? ' is-active' : ''}`}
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
                  onChange={(e) => {
                    const next = e.target.value;
                    setDcardForum(next);
                    updateSuggestedName('dcard', { dcardForum: next, dcardForums });
                  }}
                />
                <p className="prose-note">
                  Dcard blocks direct server scrapers via Cloudflare, so this creates a scoped Push Bridge token for our Chrome
                  extension (works directly inside your browser tabs — syncing posts, ❤️ likes, and B1/B2 comments).
                </p>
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

            {preset.mode === 'reddit' && (
              <input
                type="text"
                className="text-input"
                aria-label="Reddit subreddit"
                placeholder={preset.placeholder}
                value={subreddit}
                maxLength={120}
                disabled={submitting}
                onChange={(e) => {
                  const next = e.target.value;
                  setSubreddit(next);
                  updateSuggestedName('reddit', { subreddit: next });
                }}
              />
            )}

            {preset.mode === 'rss' && (
              <input
                type="text"
                inputMode="url"
                className="text-input"
                aria-label="Feed or site URL"
                placeholder={preset.placeholder}
                value={feedUrl}
                disabled={submitting}
                onChange={(e) => {
                  const next = e.target.value;
                  setFeedUrl(next);
                  updateSuggestedName(preset.id, { url: next });
                }}
              />
            )}

            {preset.mode === 'push' && (
              <p className="prose-note">
                {preset.id === 'ptt-live'
                  ? 'Creates a dedicated space + scoped Push bridge token ready for bridges/ptt_bbs_bridge.py --watch (instant BBS posts & live 推文).'
                  : `Creates a dedicated ${preset.name} space + scoped Push bridge token for our Chrome/Edge browser extension or local bridge script.`}
              </p>
            )}

            <input
              type="text"
              className="text-input"
              aria-label="Space name"
              placeholder="Space name"
              maxLength={80}
              value={feedSpaceName}
              disabled={submitting}
              onChange={(e) => {
                setFeedSpaceName(e.target.value);
                setFeedNameTouched(e.target.value.trim().length > 0);
              }}
            />

            <p className="prose-note">
              Untouched posts auto-prune after {DEFAULT_FEED_SPACE_RETENTION_DAYS} days (anything you pin, save, or edit
              stays forever). You can add or remove sources anytime in Space Settings.
            </p>
          </div>

          <button type="submit" className="btn btn--primary" disabled={submitting}>
            {submitting
              ? preset.mode === 'push' || (preset.mode === 'dcard' && !dcardRsshubUrl.trim())
                ? extStatus?.installed && preset.mode === 'dcard'
                  ? 'Creating & connecting…'
                  : 'Creating space & token…'
                : 'Creating & syncing…'
              : preset.mode === 'push' || (preset.mode === 'dcard' && !dcardRsshubUrl.trim())
                ? extStatus?.installed && preset.mode === 'dcard'
                  ? 'Create space & connect extension'
                  : 'Create space & get token'
                : 'Create space & sync'}
          </button>
          {error && (
            <p className="lock-panel__error" role="alert">
              {error}
            </p>
          )}
        </form>
      )}
    </div>
  );
}
