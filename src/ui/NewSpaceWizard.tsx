import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import { createVaultKey } from '../crypto/vaultKeys';
import {
  buildFeedSpacePayload,
  FEED_SOURCE_CATALOG,
  getFeedSourcePreset,
  suggestFeedSpaceName,
  type FeedSourcePresetId,
} from '../domain/feedSourcesCatalog';
import { hashPin, MIN_PIN_LENGTH } from '../domain/pin';
import type { PrivacyTier } from '../domain/privacyTiers';
import { PTT_BOARD_PRESETS, PTT_COMMON_TAGS, PTT_MIN_PUSH_OPTIONS } from '../domain/pttParser';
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

const INTERVAL_OPTIONS = [
  { minutes: 15, label: 'Every 15 min' },
  { minutes: 30, label: 'Every 30 min' },
  { minutes: 60, label: 'Every hour' },
  { minutes: 360, label: 'Every 6 hours' },
] as const;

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

  // Feed space state
  const [presetId, setPresetId] = useState<FeedSourcePresetId>(initialPreset);
  const [feedSpaceName, setFeedSpaceName] = useState(() => suggestFeedSpaceName(initialPreset));
  const [feedNameTouched, setFeedNameTouched] = useState(false);
  const [pttBoard, setPttBoard] = useState('');
  const [pttMinPush, setPttMinPush] = useState(0);
  const [pttSkipAnn, setPttSkipAnn] = useState(true);
  const [pttTags, setPttTags] = useState<string[]>([]);
  const [pttKeywords, setPttKeywords] = useState('');
  const [pttAuthors, setPttAuthors] = useState('');
  const [feedUrl, setFeedUrl] = useState('');
  const [subreddit, setSubreddit] = useState('');
  const [intervalMinutes, setIntervalMinutes] = useState(30);

  // Shared submission & bridge token state
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [createdBridge, setCreatedBridge] = useState<{
    vaultId: string;
    spaceName: string;
    presetId: FeedSourcePresetId;
    token: string;
    pushUrl: string;
  } | null>(null);

  const preset = getFeedSourcePreset(presetId);
  const directSources = FEED_SOURCE_CATALOG.filter((s) => s.group === 'direct');
  const bridgeSources = FEED_SOURCE_CATALOG.filter((s) => s.group === 'bridge');

  const updateSuggestedName = (
    nextPreset: FeedSourcePresetId,
    nextOpts: { pttBoard?: string; url?: string; subreddit?: string },
    forceReset = false,
  ) => {
    if (feedNameTouched && !forceReset) return;
    setFeedSpaceName(suggestFeedSpaceName(nextPreset, nextOpts));
  };

  const selectPreset = (nextId: FeedSourcePresetId) => {
    setPresetId(nextId);
    setError(null);
    updateSuggestedName(nextId, { pttBoard, url: feedUrl, subreddit });
  };

  const onKindKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (submitting) return;
    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft' || e.key === 'Home' || e.key === 'End') {
      e.preventDefault();
      const next: SpaceKind =
        e.key === 'Home' ? 'normal' : e.key === 'End' ? 'feed' : spaceKind === 'normal' ? 'feed' : 'normal';
      setSpaceKind(next);
      setError(null);
    }
  };

  const toggleTag = (tag: string) => {
    const low = tag.toLowerCase();
    setPttTags((cur) => (cur.some((t) => t.toLowerCase() === low) ? cur.filter((t) => t.toLowerCase() !== low) : [...cur, tag]));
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

  // Feed space submit: create server vault -> attach feed -> persist locally -> sync -> open space (or show one-time push token)
  const submitFeed = async (e: FormEvent) => {
    e.preventDefault();
    if (submittingRef.current || submitting) return;
    setError(null);
    const built = buildFeedSpacePayload({
      presetId,
      pttBoard,
      minPush: pttMinPush,
      skipAnnouncements: pttSkipAnn,
      titleTags: pttTags,
      keywordsText: pttKeywords,
      authorsText: pttAuthors,
      url: feedUrl,
      subreddit,
      intervalMinutes,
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
      const created = await createVault({ name: built.spaceName });
      createdVaultId = created.id;
      const res = await createSpaceFeed(created.id, built.feed);
      // Feed is attached — never roll back the vault if a subsequent local persist or sync blips.
      createdVaultId = null;
      trackEvent('space_created');
      await repo.putVaults([created]).catch(() => undefined);
      await engine.sync().catch(() => undefined);
      if (!mountedRef.current) return;

      if (built.feed.kind === 'push' && res.token && res.pushUrl) {
        setCreatedBridge({
          vaultId: created.id,
          spaceName: created.name,
          presetId,
          token: res.token,
          pushUrl: res.pushUrl,
        });
        toast(`Created “${created.name}” — copy your bridge token`);
        return;
      }

      const count = res.imported ?? 0;
      if (res.feed.lastError) {
        toast(`Created “${created.name}”, but first sync failed: ${res.feed.lastError}`);
      } else {
        toast(
          count > 0
            ? `Created “${created.name}” · imported ${count} ${count === 1 ? 'post' : 'posts'}`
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
                <div className="feed-cfg__ptt-presets" role="group" aria-label="Popular PTT boards">
                  {PTT_BOARD_PRESETS.map((b) => {
                    const selected = pttBoard.trim().toLowerCase() === b.board.toLowerCase();
                    return (
                      <button
                        key={b.board}
                        type="button"
                        aria-pressed={selected}
                        className={`feed-cfg__ptt-chip${selected ? ' is-active' : ''}`}
                        disabled={submitting}
                        onClick={() => {
                          setPttBoard(b.board);
                          setError(null);
                          updateSuggestedName('ptt', { pttBoard: b.board });
                        }}
                      >
                        <strong>{b.board}</strong>
                        <span>{b.label}</span>
                      </button>
                    );
                  })}
                </div>
                <div className="feed-cfg__row">
                  <input
                    type="text"
                    className="text-input"
                    aria-label="PTT board name"
                    placeholder={preset.placeholder}
                    value={pttBoard}
                    maxLength={120}
                    disabled={submitting}
                    onChange={(e) => {
                      const next = e.target.value;
                      setPttBoard(next);
                      updateSuggestedName('ptt', { pttBoard: next });
                    }}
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
                  <span>Skip pinned [公告] announcements (live 推文 included)</span>
                </label>
                <details className="feed-cfg__ptt-adv">
                  <summary>
                    Advanced board filters (tags, keywords, authors)
                    {(pttTags.length > 0 || pttKeywords.trim() || pttAuthors.trim()) && ' · active'}
                  </summary>
                  <div className="feed-cfg__ptt-adv-body">
                    <div className="feed-cfg__ptt-tags" role="group" aria-label="Filter by PTT title tags">
                      {PTT_COMMON_TAGS.map((tag) => {
                        const active = pttTags.some((t) => t.toLowerCase() === tag.toLowerCase());
                        return (
                          <button
                            key={tag}
                            type="button"
                            aria-pressed={active}
                            className={`ptt-filter-chip${active ? ' is-active' : ''}`}
                            disabled={submitting}
                            onClick={() => toggleTag(tag)}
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
                        placeholder="Title keywords (optional, e.g. 台積電, 特價)"
                        value={pttKeywords}
                        disabled={submitting}
                        onChange={(e) => setPttKeywords(e.target.value)}
                      />
                      <input
                        type="text"
                        className="text-input"
                        aria-label="PTT author IDs"
                        placeholder="Author IDs (optional)"
                        value={pttAuthors}
                        disabled={submitting}
                        onChange={(e) => setPttAuthors(e.target.value)}
                      />
                    </div>
                  </div>
                </details>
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

            <div className="feed-cfg__row">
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
              {preset.mode !== 'push' && (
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
            </div>

            <p className="prose-note">
              Feed-linked spaces use standard (non-encrypted) storage so the server can sync new posts. You can add more
              feeds or adjust filters anytime in Space Settings.
            </p>
          </div>

          <button type="submit" className="btn btn--primary" disabled={submitting}>
            {submitting
              ? preset.mode === 'push'
                ? 'Creating space & token…'
                : 'Creating & syncing…'
              : preset.mode === 'push'
                ? 'Create space & get token'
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
