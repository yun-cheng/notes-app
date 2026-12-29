import { lazy, Suspense, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { useLeave } from '../useLeave';
import { AiAccessField, useVaultSaver } from '../AiAccessField';
import { useEndAiSessionOnLock } from '../AiSession';
import { count as plural } from '../../domain/plural';
import { Link, Navigate, useLocation, useNavigate, useParams, useSearchParams } from 'react-router';
import { clearFeedCommentsCacheForVault } from '../feedCommentsCache';
import { clearFeedDigestCacheForVault } from '../feedDigestCache';
import { SpaceMenu, useSpaceBack } from '../FilterPanel';
import { biometricAvailable, biometricKey, enrollBiometric } from '../../auth/biometric';
import { ARCHIVE_DONE_OPTIONS, AUTO_DELETE_OPTIONS, FEED_DEFAULT_MODE_OPTIONS, formatDuration, isFeedSpace, isSavedMessages, isVaultAdmin, parseVaultChatSettings, SLOW_MODE_OPTIONS, SPACE_LAYOUT_OPTIONS, type SpaceLayout, type VaultChatSettings } from '../../domain/chatSettings';
import { isBuiltInVault, isDefaultVault, isReportsVault } from '../../domain/locks';
import { parseLockedDisplay, resolveLockedDisplay, type LockedDisplayStyle } from '../../domain/lockedDisplay';
import {
  CLOUD_TRANSLATE_LABEL,
  HIDDEN_LOSES,
  PHOTO_OCR_LABEL,
  PRIVACY_TIERS,
  PRIVACY_TIERS_NOTE,
  PRIVACY_TIERS_NOTE_KEY,
  SHARED_MEMBERS_LOSES,
  vaultPrivacyTier,
  type PrivacyTier,
} from '../../domain/privacyTiers';
import { PrivacyTierPicker } from '../PrivacyTierPicker';
import { FeedAlgorithmSection } from '../FeedAlgorithmSection';
import { FeedReaderPrefsSection, FeedSourcesSection } from '../FeedSourcesSection';
import { dcardForumDisplayName } from '../../domain/dcardParser';
import { NewSpaceWizard } from '../NewSpaceWizard';
import { SCROLL_PAGE, type LinkMode } from '../../telegram/scroll';
import { askLink, unlinkHere, useTelegramLink } from '../../telegram/spaceLink';
import { useTelegramStatus } from '../../telegram/status';
const TelegramConnect = lazy(() => import('../TelegramConnect').then((m) => ({ default: m.TelegramConnect })));
import { isMemberCopy } from '../../crypto/vaultKeys';
import { hashPin, MIN_PIN_LENGTH, verifyPin } from '../../domain/pin';
import type { Vault } from '../../domain/types';
import { useCards, useCardsSelect, useServices } from '../../state/CardsContext';
import { useFeature } from '../../state/features';
import { trackEvent } from '../../state/telemetry';
import { SyncOffline } from '../../sync/engine';
import { deleteVault, type VaultChanges } from '../../sync/http';
import { fileAttachments, photoIds } from '../../domain/content';
import { Page, Section } from '../components';
import { SettingToggle } from '../DisplaySection';
import { NotHere } from '../NotHere';
import { Icon, type IconName } from '../Icon';
import { KeyCode } from '../KeyCode';
import { LockedVault } from '../LockedVault';
import { useToast } from '../Toast';
import { PinInput, PinStrength } from '../PinInput';
import { RecoveryKeyDialog } from '../RecoveryKeyDialog';
import { VaultNotifyEditor } from '../VaultNotifyPanel';
import { NeedsPin, SealedOutOfReach, useVaultEncryption } from '../useVaultEncryption';
import { VaultPeopleSection } from './people';
import { SharePlacesField } from '../SharePlacesField';
import { askForPlace, setPlaceChoice, usePlaceChoices } from '../location';
import { useDisplayPrefs } from '../displayPrefs';
import { FoldersListContent } from './folders';

const pinError = `Use at least ${MIN_PIN_LENGTH} characters.`;

function UnlockHiddenForm() {
  const { vaults, locked, locks } = useCards();
  const crypt = useVaultEncryption();
  const leave = useLeave('/vaults/spaces');
  const [pin, setPin] = useState('');
  const [recovering, setRecovering] = useState(false);
  const [recoveryKey, setRecoveryKey] = useState('');
  const [newPin, setNewPin] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const hasEncryptedHidden = vaults.some((v) => v.hidden && locked.has(v.id) && !!v.encryption && !isMemberCopy(v.encryption));

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!pin || busy) return;
    setBusy(true);
    setError(null);
    try {
      const result = await locks.tryUnlockAny(vaults.filter((v) => v.hidden && locked.has(v.id)), pin);
      setPin('');
      if (result === 'wrong') setError("That PIN isn't right.");
      if (result === 'throttled') setError('Too many tries. Wait 30 seconds and try again.');
      if (result !== 'wrong' && result !== 'throttled') leave();
    } finally {
      setBusy(false);
    }
  };

  const recoverHidden = async (e: FormEvent) => {
    e.preventDefault();
    if (!recoveryKey.trim() || busy) return;
    if (newPin.length < MIN_PIN_LENGTH) return setError(pinError);
    setBusy(true);
    setError(null);
    try {
      const candidates = vaults.filter((v) => v.hidden && locked.has(v.id) && !!v.encryption && !isMemberCopy(v.encryption));
      for (const candidate of candidates) {
        if (await crypt.recover(candidate, recoveryKey.trim(), newPin)) {
          leave();
          return;
        }
      }
      setError("That recovery key isn't right.");
    } catch {
      setError("Couldn't set a new PIN. Try again.");
    } finally {
      setBusy(false);
    }
  };

  if (recovering) {
    return (
      <form className="vault-form" onSubmit={(e) => void recoverHidden(e)}>
        <input
          className="text-input"
          value={recoveryKey}
          autoComplete="off"
          placeholder="XXXX-XXXX-…"
          aria-label="Recovery key"
          onChange={(e) => setRecoveryKey(e.target.value)}
        />
        <PinInput value={newPin} placeholder="New PIN" aria-label="New PIN" onChange={(e) => setNewPin(e.target.value)} />
        <PinStrength pin={newPin} />
        <div className="button-row">
          <button type="submit" className="btn btn--primary" disabled={!recoveryKey.trim() || !newPin || busy}>
            Unlock and set PIN
          </button>
          <button
            type="button"
            className="btn btn--quiet"
            onClick={() => {
              setRecovering(false);
              setError(null);
            }}
          >
            Back
          </button>
        </div>
        {error && <p className="lock-panel__error">{error}</p>}
      </form>
    );
  }

  return (
    <div className="vault-form">
      <form className="lock-panel__row" onSubmit={(e) => void submit(e)}>
        <PinInput value={pin} placeholder="PIN" aria-label="PIN for a hidden space" onChange={(e) => setPin(e.target.value)} />
        <button type="submit" className="btn" disabled={!pin || busy}>
          Unlock
        </button>
      </form>
      {hasEncryptedHidden && (
        <button type="button" className="btn btn--quiet" onClick={() => setRecovering(true)}>
          Forgot PIN?
        </button>
      )}
      {error && <p className="lock-panel__error">{error}</p>}
    </div>
  );
}

/**
 * Spaces and folders, directly segmented into Spaces | Folders so opening it lands straight on your spaces list with
 * one click to switch to folder tabs (while keeping `/vaults/spaces` and `/folders` routes intact).
 */
export function VaultsPage() {
  const [params, setParams] = useSearchParams();
  const tab = params.get('tab') === 'folders' ? 'folders' : 'spaces';
  const setTab = (next: 'spaces' | 'folders') => {
    setParams(next === 'folders' ? { tab: 'folders' } : {}, { replace: true });
  };
  return (
    <Page title="Spaces and folders" up="/settings" viewOnly={false}>
      <div className="segmented vaults-tabs" role="group" aria-label="Spaces and folders">
        <button type="button" aria-pressed={tab === 'spaces'} onClick={() => setTab('spaces')}>
          Spaces
        </button>
        <button type="button" aria-pressed={tab === 'folders'} onClick={() => setTab('folders')}>
          Folders
        </button>
      </div>
      {tab === 'spaces' ? <SpacesListContent /> : <FoldersListContent />}
    </Page>
  );
}

/** Shared Spaces list body used by both `VaultsPage` and `/vaults/spaces`. */
function SpacesListContent() {
  const { index, vaults, locked } = useCards();
  const [query, setQuery] = useState('');
  const words = query.trim().toLowerCase();
  const counts = useMemo(() => {
    const map = new Map<string, number>();
    for (const c of index.live) map.set(c.vaultId, (map.get(c.vaultId) ?? 0) + 1);
    return map;
  }, [index.live]);
  // Search matches what the row shows: a locked space's discreet display name, never its real one.
  const shown = useMemo(
    () =>
      vaults.filter((v) => {
        const isLocked = locked.has(v.id);
        if (v.hidden && isLocked) return false;
        return !words || resolveLockedDisplay(v, isLocked).name.toLowerCase().includes(words);
      }),
    [vaults, locked, words],
  );
  return (
    <>
      <input className="text-input list-search" type="search" value={query} placeholder="Search spaces" aria-label="Search spaces" onChange={(e) => setQuery(e.target.value)} />
      <div className="list">
        {!words && (
          <Link className="row row--link row--add" to="/vaults/new">
            <span className="row__icon">
              <Icon name="plus" size={18} />
            </span>
            <span className="row__body">
              <span className="row__title">New space</span>
            </span>
          </Link>
        )}
        {shown.map((v) => {
          const isLocked = locked.has(v.id);
          const display = resolveLockedDisplay(v, isLocked);
          const count = counts.get(v.id) ?? 0;
          const waitingIn = v.encryption && isMemberCopy(v.encryption) && v.encryption.member;
          const state = isLocked
            ? [display.preview]
            : [
                v.withheld ? (waitingIn ? 'Waiting to be let in' : 'Needs your PIN') : `${count.toLocaleString()} ${count === 1 ? 'card' : 'cards'}`,
                v.encryption && 'Encrypted',
                v.waiting && `${v.waiting} waiting to be let in`,
              ];
          return (
            <Link className="row row--link" key={v.id} to={`/vault/${encodeURIComponent(v.id)}`}>
              <span className="row__icon">
                <Icon name={isLocked ? (display.showLockIcon ? 'lock' : 'notes') : v.lock === 'pin' ? 'lock' : 'notes'} size={18} />
              </span>
              <span className="row__body">
                <span className="row__title">{display.name}</span>
                {state.filter(Boolean).length > 0 && <span className="row__preview">{state.filter(Boolean).join(' · ')}</span>}
              </span>
              <span className="row__chevron" aria-hidden="true">
                <Icon name="right" size={16} />
              </span>
            </Link>
          );
        })}
        {words && !shown.length && <p className="prose-note">No space is called that.</p>}
        {!words && (
          <Link className="row row--link row--quiet" to="/vaults/hidden">
            <span className="row__icon">
              <Icon name="lock" size={18} />
            </span>
            <span className="row__body">
              <span className="row__title">Open a hidden space</span>
            </span>
          </Link>
        )}
      </div>
      <p className="prose-note">A space decides who can see a note. Use tags for topics.</p>
    </>
  );
}

/** Every space, found by name: New space first, each to its settings, Open a hidden space last. */
export function SpacesListPage() {
  return (
    <Page title="Spaces" up="/vaults" viewOnly={false}>
      <SpacesListContent />
    </Page>
  );
}

/** A new space: either a normal space (with optional PIN/E2EE) or created directly from a feed source. */
export function NewSpacePage() {
  return (
    <Page title="New space" up="/vaults/spaces" viewOnly={false}>
      <NewSpaceWizard />
    </Page>
  );
}

/** A hidden space, out of the app until its PIN is typed here. */
export function HiddenSpacePage() {
  return (
    <Page title="Open a hidden space" up="/vaults/spaces" viewOnly={false}>
      <p className="prose-note">A hidden space stays out of the app until its PIN is entered here.</p>
      <UnlockHiddenForm />
    </Page>
  );
}

const UPGRADE_TIERS: readonly PrivacyTier[] = ['locked', 'encrypted'];
const FEED_UPGRADE_TIERS: readonly PrivacyTier[] = ['locked'];

/** A once-per-device flag kept in localStorage (unreadable storage counts as not set). */
function readFlag(key: string): boolean {
  try {
    return localStorage.getItem(key) === '1';
  } catch {
    return false;
  }
}

function writeFlag(key: string) {
  try {
    localStorage.setItem(key, '1');
  } catch {
    // Private mode or full storage: shown again next time.
  }
}

function VaultSettings({ vault }: { vault: Vault }) {
  const { repo } = useCards();
  const { accountId } = useServices();
  const save = useVaultSaver();
  const toast = useToast();
  const [pin, setPin] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [canUseFingerprint, setCanUseFingerprint] = useState(false);
  const [fingerprintOn, setFingerprintOn] = useState(false);
  const change = (changes: VaultChanges, done: string) => save(vault.id, changes, done);
  // Each member's lock is their own; only the owner changes encryption & AI access. Renaming is in This space.
  const owner = (vault.role ?? 'owner') === 'owner';
  const alone = (vault.members ?? 1) <= 1;
  const isPrivate = vault.lock === 'pin';
  const encrypted = !!vault.encryption;
  const crypt = useVaultEncryption();
  const [busy, setBusy] = useState<string | null>(null);
  const busyRef = useRef(false);
  const [recoveryKey, setRecoveryKey] = useState<string | null>(null);
  const [currentPin, setCurrentPin] = useState('');
  const feedSpace = isFeedSpace(vault);
  const [targetPrivateTier, setTargetPrivateTier] = useState<'locked' | 'encrypted'>('locked');
  const encryptNew = !feedSpace && targetPrivateTier === 'encrypted';
  const [stopping, setStopping] = useState(false);
  const [stopPin, setStopPin] = useState('');
  const [editingPin, setEditingPin] = useState(false);
  const [encryptingNow, setEncryptingNow] = useState(false);
  const [encryptError, setEncryptError] = useState<string | null>(null);
  const [disguiseName, setDisguiseName] = useState(vault.locked_display?.name ?? '');
  const [disguiseIcon, setDisguiseIcon] = useState(vault.locked_display?.icon ?? '');
  const [disguisePreview, setDisguisePreview] = useState(vault.locked_display?.preview ?? '');
  const [tiersNoteSeen, setTiersNoteSeen] = useState(() => readFlag(PRIVACY_TIERS_NOTE_KEY));
  const dismissTiersNote = () => {
    writeFlag(PRIVACY_TIERS_NOTE_KEY);
    setTiersNoteSeen(true);
  };

  /** Runs a step that may take a while, reporting any failure. */
  const step = async (label: string, work: () => Promise<void>): Promise<boolean> => {
    if (busyRef.current) return false;
    busyRef.current = true;
    setBusy(label);
    try {
      await work();
      return true;
    } catch (err) {
      toast(err instanceof NeedsPin || err instanceof SealedOutOfReach ? err.message : err instanceof SyncOffline ? 'Connect to the internet to change a space.' : "That didn't work. Try again.");
      return false;
    } finally {
      busyRef.current = false;
      setBusy(null);
    }
  };

  const [stopError, setStopError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    setEditingPin(false);
    setEncryptingNow(false);
    setStopping(false);
    setStopPin('');
    setStopError(null);
    setPin('');
    setCurrentPin('');
    setError(null);
    setEncryptError(null);
    void biometricAvailable().then((v) => {
      if (active) setCanUseFingerprint(v);
    });
    void repo.getMeta(biometricKey(vault.id)).then((value) => {
      if (active) setFingerprintOn(typeof value === 'string');
    });
    return () => {
      active = false;
    };
  }, [repo, vault.id]);

  const ldName = vault.locked_display?.name ?? '';
  const ldIcon = vault.locked_display?.icon ?? '';
  const ldPreview = vault.locked_display?.preview ?? '';
  useEffect(() => {
    setDisguiseName(ldName);
    setDisguiseIcon(ldIcon);
    setDisguisePreview(ldPreview);
  }, [vault.id, ldName, ldIcon, ldPreview]);

  const submitPin = async (e: FormEvent) => {
    e.preventDefault();
    if (busyRef.current) return;
    if (pin.length < MIN_PIN_LENGTH) {
      setError(pinError);
      return;
    }
    setError(null);
    const next = pin;
    setPin('');
    let ok: boolean;
    if (encrypted) {
      ok = await step('Changing the PIN…', async () => {
        await crypt.rewrap(vault, next);
        toast('PIN changed');
      });
    } else if (!isPrivate && owner && encryptNew) {
      ok = await step('Encrypting…', async () => {
        setRecoveryKey(await crypt.encrypt(vault, next));
        trackEvent('space_encrypted');
      });
    } else {
      const doneMessage = isPrivate ? 'PIN changed' : owner ? 'Space is private' : 'Locked with your PIN';
      busyRef.current = true;
      setBusy('Saving PIN…');
      try {
        ok = await change({ pin: await hashPin(next) }, doneMessage);
      } finally {
        busyRef.current = false;
        setBusy(null);
      }
    }
    if (ok) setEditingPin(false);
  };

  const encryptNow = async (e: FormEvent) => {
    e.preventDefault();
    if (busyRef.current) return;
    const entered = currentPin;
    setCurrentPin('');
    busyRef.current = true;
    setBusy('Checking PIN…');
    let verified = false;
    try {
      verified = !!vault.pin && (await verifyPin(entered, vault.pin));
    } finally {
      busyRef.current = false;
      setBusy(null);
    }
    if (!verified) {
      setEncryptError("That PIN isn't right.");
      return;
    }
    setEncryptError(null);
    const ok = await step('Encrypting…', async () => {
      setRecoveryKey(await crypt.encrypt(vault, entered));
      trackEvent('space_encrypted');
    });
    if (ok) setEncryptingNow(false);
  };

  /** Keeps the space locked by PIN, storing the cards readable again so the server can work on them. */
  const stopEncrypting = (e?: FormEvent) => {
    e?.preventDefault();
    if (busyRef.current) return;
    const needsNewPin = !vault.pin;
    if (needsNewPin && stopPin.length < MIN_PIN_LENGTH) {
      setStopError(pinError);
      return;
    }
    setStopError(null);
    const chosenPin = stopPin;
    return step('Decrypting…', async () => {
      await crypt.decrypt(vault, { keepPin: true, pin: needsNewPin ? chosenPin : undefined });
      setStopping(false);
      setStopPin('');
      toast('Space is no longer encrypted');
    });
  };

  const removePin = async () => {
    if (busyRef.current) return;
    if (encrypted && !confirm(`Remove the PIN from ${vault.name}? Its cards, photos and files will be decrypted and stored readable again.`)) return;
    if (encrypted) await step('Decrypting…', async () => (await crypt.decrypt(vault), toast('Space is no longer private')));
    else await change({ pin: null }, owner ? 'Space is no longer private' : 'Your PIN is removed');
  };

  const toggleFingerprint = async (on: boolean) => {
    try {
      await crypt.rememberOnDevice(vault, on);
      await repo.setMeta(biometricKey(vault.id), on ? await enrollBiometric(vault.name) : null);
      setFingerprintOn(on);
    } catch (err) {
      toast(err instanceof NeedsPin ? err.message : "Fingerprint couldn't be set up on this device.");
    }
  };

  const currentTier = vaultPrivacyTier(vault);
  const currentTierInfo = PRIVACY_TIERS.find((t) => t.id === currentTier)!;
  // What encrypting would turn off; the line about others in it only when there are others.
  const encryptLoses = PRIVACY_TIERS.find((t) => t.id === 'encrypted')!.loses.filter((item) => !alone || item !== SHARED_MEMBERS_LOSES);
  const privateSpacesOn = useFeature('private_spaces');
  const aiMcpOn = useFeature('ai_mcp') && !feedSpace;
  const showLockControls = isPrivate || encrypted || privateSpacesOn;
  if (!showLockControls && (!owner || !aiMcpOn || encrypted)) return null;

  const buildDisguise = () =>
    parseLockedDisplay({
      style: 'disguise',
      name: disguiseName.trim() || undefined,
      icon: disguiseIcon.trim() || undefined,
      preview: disguisePreview.trim() || undefined,
    });
  const cannotLock = owner && (isDefaultVault(vault) || isReportsVault(vault));

  return (
    // Who can see it and how it's locked: the owner's to change, but each member's lock their own.
    <Section title="Privacy">

      {!owner && showLockControls && (
        <p className="prose-note">
          {isPrivate ? 'You lock this space with a PIN of your own, on your devices. No one else in it needs it.' : 'Lock this space with a PIN of your own, on your devices. No one else in it needs it, and theirs don’t lock it for you.'}
        </p>
      )}
      {showLockControls && !cannotLock && (
        editingPin ? (
          <>
            {!isPrivate && owner && (
              <div className="vault-gap">
                <PrivacyTierPicker
                  name="upgrade-privacy-tier"
                  label="Choose a privacy level"
                  tiers={feedSpace ? FEED_UPGRADE_TIERS : UPGRADE_TIERS}
                  value={feedSpace ? 'locked' : targetPrivateTier}
                  onChange={(next) => setTargetPrivateTier(!feedSpace && next === 'encrypted' ? 'encrypted' : 'locked')}
                />
              </div>
            )}
            <form className={`lock-panel__row${owner ? ' vault-gap' : ''}`} onSubmit={(e) => void submitPin(e)}>
              <PinInput value={pin} placeholder={isPrivate ? 'New PIN' : 'PIN'} aria-label={isPrivate ? 'New PIN' : 'PIN'} onChange={(e) => setPin(e.target.value)} />
              <button type="submit" className="btn btn--primary" disabled={!pin || !!busy}>
                {isPrivate ? 'Save PIN' : owner ? 'Make private' : 'Lock with PIN'}
              </button>
              <button
                type="button"
                className="btn btn--quiet"
                onClick={() => {
                  setEditingPin(false);
                  setPin('');
                  setError(null);
                }}
              >
                Cancel
              </button>
            </form>
            {(encrypted || (!isPrivate && owner && encryptNew)) && <PinStrength pin={pin} />}
            {error && <p className="lock-panel__error">{error}</p>}
            {!isPrivate && owner && !alone && (
              <p className="prose-note vault-gap">
                {encryptNew
                  ? 'The PIN is yours. Encrypted, the others in this space see nothing in it until each sets a PIN of their own, which asks you for its key, and you let them in here.'
                  : 'The PIN is yours: the others in this space see it without it, unless you then ask each of them for a PIN of their own.'}
              </p>
            )}
          </>
        ) : (
          <div className={`setting-value-row${owner ? ' vault-gap' : ''}`}>
            <span className="setting-value-row__label">
              <strong>Privacy level</strong>
              <span className="prose-note">{currentTierInfo.label}</span>
            </span>
            <button type="button" className="btn" disabled={!!busy} onClick={() => setEditingPin(true)}>
              {isPrivate ? 'Change PIN' : owner ? 'Make private' : 'Lock with PIN'}
            </button>
          </div>
        )
      )}

      {isPrivate && encrypted && !owner && (
        <p className="access-note vault-gap">End-to-end encrypted. Only devices where the PIN of someone let in is entered can read this space. Your PIN holds your copy of its key.</p>
      )}
      {isPrivate && encrypted && owner && (
        <div className="encrypt-box vault-gap">
          <p className="access-note">End-to-end encrypted. Only devices where the PIN is entered{alone ? '' : ', yours or that of someone you let in,'} can read this space.</p>
          {stopping ? (
            <>
              <p className="prose-note">
                Its cards, photos and files will be stored readable again, on the server and in Google Drive too. A PIN still locks it in the app, and voice transcripts, link previews and sharing start working in it.
              </p>
              <form className="lock-panel__row" onSubmit={(e) => void stopEncrypting(e)}>
                {!vault.pin && (
                  <PinInput value={stopPin} placeholder="PIN to keep locking it" aria-label="PIN to keep locking this space" onChange={(e) => setStopPin(e.target.value)} />
                )}
                <button type="submit" className="btn btn--primary" disabled={!!busy || (!vault.pin && stopPin.length < MIN_PIN_LENGTH)}>
                  Stop encrypting
                </button>
                <button
                  type="button"
                  className="btn"
                  disabled={!!busy}
                  onClick={() => {
                    setStopping(false);
                    setStopPin('');
                    setStopError(null);
                  }}
                >
                  Cancel
                </button>
              </form>
              {stopError && <p className="lock-panel__error">{stopError}</p>}
            </>
          ) : (
            <button type="button" className="btn" disabled={!!busy} onClick={() => setStopping(true)}>
              Stop encrypting…
            </button>
          )}
        </div>
      )}
      {isPrivate && !encrypted && owner && !feedSpace && (
        <div className="encrypt-box vault-gap">
          <p className="prose-note">
            Screen-Locked by PIN: keeps shared-device users out while the server can still work on this space. Upgrading to End-to-End Encrypted guarantees even the server admin cannot read this space, but turns off:
          </p>
          <ul className="privacy-tier__list privacy-tier__list--lose vault-gap">
            {encryptLoses.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
          {encryptingNow ? (
            <form onSubmit={(e) => void encryptNow(e)}>
              <div className="lock-panel__row">
                <PinInput value={currentPin} placeholder="Current PIN" aria-label="Current PIN to encrypt with" onChange={(e) => setCurrentPin(e.target.value)} />
                <button type="submit" className="btn btn--primary" disabled={!currentPin || !!busy}>
                  Encrypt
                </button>
                <button
                  type="button"
                  className="btn btn--quiet"
                  onClick={() => {
                    setEncryptingNow(false);
                    setCurrentPin('');
                    setEncryptError(null);
                  }}
                >
                  Cancel
                </button>
              </div>
              <PinStrength pin={currentPin} />
              {encryptError && <p className="lock-panel__error">{encryptError}</p>}
            </form>
          ) : (
            <button type="button" className="btn" disabled={!!busy} onClick={() => setEncryptingNow(true)}>
              Encrypt this space
            </button>
          )}
        </div>
      )}
      {isPrivate && !encrypted && owner && !feedSpace && (
        <div className="encrypt-choice vault-gap">
          <SettingToggle
            label="Everyone in it needs a PIN of their own to see it"
            note={
              vault.members_need_pin
                ? 'Until someone sets one, the server sends them nothing in this space.'
                : 'Your PIN locks it only for you. With this on, anyone you share it with sees nothing in it until they lock it with a PIN of their own.'
            }
            checked={!!vault.members_need_pin}
            onChange={(on) => void change({ members_need_pin: on }, on ? 'Everyone needs a PIN of their own now' : 'A PIN is up to each person now')}
          />
        </div>
      )}
      {busy && <p className="prose-note vault-gap" role="status">{busy}</p>}
      {recoveryKey && <RecoveryKeyDialog recoveryKey={recoveryKey} onClose={() => setRecoveryKey(null)} />}

      {isPrivate && !encrypted && owner && !tiersNoteSeen && (
        <div className="privacy-tiers-note vault-gap" role="note">
          <p className="prose-note">{PRIVACY_TIERS_NOTE}</p>
          <button type="button" className="btn" onClick={dismissTiersNote}>
            Got it
          </button>
        </div>
      )}
      {!encrypted && owner && (
        <div className="setting-toggles vault-gap">
          <SettingToggle
            label={CLOUD_TRANSLATE_LABEL}
            note={
              vault.cloud_translate !== false
                ? 'The server translates this space’s text and keeps the translations on the server. Turn off to translate on this device only.'
                : 'Off for this space. Only on-device translation is used, and translations kept on the server are deleted.'
            }
            checked={vault.cloud_translate !== false}
            onChange={(on) => {
              if (!on) {
                clearFeedDigestCacheForVault(accountId, vault.id);
                clearFeedCommentsCacheForVault(accountId, vault.id);
              }
              void change(
                { cloud_translate: on },
                on ? 'Cloud translation turned on' : 'Cloud translation turned off (on-device only)',
              );
            }}
          />
          <SettingToggle
            label={PHOTO_OCR_LABEL}
            note={
              vault.photo_ocr !== false
                ? 'The server reads photos in this space for text and objects so you can search them when unlocked.'
                : 'Off for this space. Photos here aren’t sent to be read, and what was read in them is deleted from the server.'
            }
            checked={vault.photo_ocr !== false}
            onChange={(on) =>
              void change(
                { photo_ocr: on },
                on ? 'Photo search & OCR turned on' : 'Photo search & OCR turned off',
              )
            }
          />
        </div>
      )}

      {!encrypted && owner && aiMcpOn && (
        <div className="vault-gap">
          <AiAccessField vault={vault} />
        </div>
      )}

      {isPrivate && (
        <div className="vault-options">
          <SettingToggle
            label="Hide this space until it is unlocked"
            checked={vault.hidden}
            onChange={(on) => void change({ hidden: on }, on ? 'Space hidden until unlocked' : 'Space shown in the list')}
          />
          <ul className="privacy-tier__list privacy-tier__list--lose">
            {HIDDEN_LOSES.map((item) => (
              <li key={item}>{item}</li>
            ))}
          </ul>
          {!vault.hidden && (
          <div className="vault-gap">
            <label className="field-row">
              <span className="field-row__label">When locked</span>
              <select
                aria-label="When locked"
                value={vault.locked_display?.style ?? 'discreet'}
                onChange={(e) => {
                  const style = e.target.value as LockedDisplayStyle;
                  if (style === 'discreet') {
                    void change({ locked_display: null }, 'Locked appearance set to discreet');
                  } else if (style === 'locked') {
                    void change({ locked_display: { style: 'locked' } }, 'Locked appearance set to show as locked');
                  } else {
                    void change({ locked_display: buildDisguise() ?? { style: 'disguise' } }, 'Locked appearance set to disguised');
                  }
                }}
              >
                <option value="discreet">Discreet (normal look, no preview)</option>
                <option value="disguise">Disguised (custom name, icon &amp; preview)</option>
                <option value="locked">Show as locked (padlock)</option>
              </select>
            </label>
            <p className="prose-note">
              {(vault.locked_display?.style ?? 'discreet') === 'disguise'
                ? 'While locked, this space shows your chosen cover name, icon, and preview in the sidebar, header, and notifications.'
                : (vault.locked_display?.style ?? 'discreet') === 'locked'
                  ? 'Shows a padlock icon and “Locked” in the sidebar while locked.'
                  : 'Looks like an ordinary space in the sidebar while locked, with no padlock or message preview.'}
            </p>
            {vault.locked_display?.style === 'disguise' && (
              <form
                className="vault-form vault-gap"
                onSubmit={(e) => {
                  e.preventDefault();
                  const next = buildDisguise();
                  if (next !== undefined) void change({ locked_display: next }, 'Disguise saved');
                }}
              >
                <input
                  className="text-input"
                  value={disguiseName}
                  maxLength={60}
                  placeholder="Disguised name (e.g. Groceries)"
                  aria-label="Disguised name"
                  onChange={(e) => setDisguiseName(e.target.value)}
                />
                <input
                  className="text-input"
                  value={disguiseIcon}
                  maxLength={16}
                  placeholder="Disguised icon / emoji (e.g. 🛒)"
                  aria-label="Disguised icon"
                  onChange={(e) => setDisguiseIcon(e.target.value)}
                />
                <input
                  className="text-input"
                  value={disguisePreview}
                  maxLength={80}
                  placeholder="Disguised preview text (optional)"
                  aria-label="Disguised preview"
                  onChange={(e) => setDisguisePreview(e.target.value)}
                />
                <div>
                  <button type="submit" className="btn">
                    Save disguise
                  </button>
                </div>
              </form>
            )}
          </div>
          )}
          {canUseFingerprint && (
            <SettingToggle
              label="Unlock with fingerprint on this device"
              note="Anyone with a fingerprint enrolled on it can then open this space, and family members often have theirs enrolled."
              checked={fingerprintOn}
              onChange={(on) => void toggleFingerprint(on)}
            />
          )}
          {!owner && encrypted ? (
            <p className="prose-note">Your PIN holds your copy of its key, so it can be changed but not removed. To give the space up, leave it.</p>
          ) : owner || !vault.members_need_pin ? (
            <button type="button" className="btn vault-gap" disabled={!!busy} onClick={() => void removePin()}>
              Remove PIN
            </button>
          ) : (
            <p className="prose-note">Its owner asks everyone in it to keep a PIN on it, so yours can be changed but not removed.</p>
          )}
        </div>
      )}
    </Section>
  );
}

/**
 * What a member sees of a vault before the server sends them anything in it: one whose owner asks everyone for a PIN
 * of their own, until they set theirs, or an encrypted one, until they've set a PIN, which asks for its key, and its
 * owner has let them in.
 */
export function SetOwnPin({ vault }: { vault: Vault }) {
  const { locks, engine } = useCards();
  const save = useVaultSaver();
  const crypt = useVaultEncryption();
  const toast = useToast();
  const [pin, setPin] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [again, setAgain] = useState(false);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const sealed = vault.encryption && isMemberCopy(vault.encryption) ? vault.encryption : null;
  const asked = sealed?.member && !again ? sealed.member : null;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (busyRef.current) return;
    if (pin.length < MIN_PIN_LENGTH) return setError(pinError);
    setError(null);
    const next = pin;
    setPin('');
    busyRef.current = true;
    setBusy(true);
    try {
      if (sealed) {
        // It saves the vault itself, keyring and all.
        try {
          await crypt.askForKey(vault, next);
          toast('Asked for its key');
          setAgain(false);
        } catch (err) {
          toast(err instanceof SyncOffline ? 'Connect to the internet to change a space.' : "That change couldn't be saved.");
        }
        return;
      }
      const hashed = await hashPin(next);
      if (!(await save(vault.id, { pin: hashed }, 'Locked with your PIN'))) return;
      // Just typed, so open here; its cards come with the next sync.
      locks.unlockVerified(vault.id);
      void engine.sync();
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  if (asked) {
    return (
      <div className="lock-panel">
        <div className="lock-panel__title">
          <Icon name="lock" size={16} /> Waiting to be let in to {vault.name}
        </div>
        <p className="prose-note">
          You asked for its key. Its owner lets you in from the space’s page, on a device where it’s open. Before they do, check together that they see this code beside your name:
        </p>
        <p>
          <KeyCode publicKey={asked.public} />
        </p>
        <p className="prose-note">If it isn’t the same, someone may have put their key in place of yours: they shouldn’t let you in. Your PIN opens it here once they have.</p>
        <button type="button" className="btn btn--quiet" onClick={() => setAgain(true)}>
          Forgot the PIN? Ask again
        </button>
      </div>
    );
  }

  return (
    <div className="lock-panel">
      <div className="lock-panel__title">
        <Icon name="lock" size={16} /> Set your own PIN to see {vault.name}
      </div>
      <p className="prose-note">
        {sealed
          ? 'It’s end-to-end encrypted, so its key comes to you sealed for your PIN alone. Setting one asks its owner for it, and once they let you in, your PIN opens it on your devices. No one else needs yours.'
          : 'Its owner asks everyone in it to lock it with a PIN of their own. Yours is only yours: no one else in the space needs it, and it locks the space on your devices.'}
      </p>
      <form className="lock-panel__row" onSubmit={(e) => void submit(e)}>
        <PinInput value={pin} placeholder="New PIN" aria-label={`New PIN for ${vault.name}`} onChange={(e) => setPin(e.target.value)} />
        <button type="submit" className="btn btn--primary" disabled={busy || !pin}>
          {busy ? 'Saving…' : sealed ? 'Set PIN and ask' : 'Set PIN'}
        </button>
      </form>
      {sealed && <PinStrength pin={pin} />}
      {error && <p className="lock-panel__error">{error}</p>}
      {again && (
        <button type="button" className="btn btn--quiet vault-gap" onClick={() => setAgain(false)}>
          Back
        </button>
      )}
    </div>
  );
}

/** Whether a space has any of the settings of a room shared with others set, which a space of one keeps showing. */
const hasRoomSettings = (chat: VaultChatSettings | null | undefined) => !!(chat?.description || chat?.onlyAdminsPost || chat?.onlyAdminsPin || chat?.slowModeSeconds);

/** How long a done todo stays before it's archived, in words: "after a week". */
const layoutLabel = (id: SpaceLayout) => SPACE_LAYOUT_OPTIONS.find((o) => o.id === id)?.label ?? 'List';

/** Default reader tab when opening a Feed Space: For You (Adaptive) or Latest. */
function DefaultFeedModeField({ vault }: { vault: Vault }) {
  const save = useVaultSaver();
  const current: 'for-you' | 'latest' = vault.chat?.feed?.defaultMode === 'latest' ? 'latest' : 'for-you';
  const label = FEED_DEFAULT_MODE_OPTIONS.find((o) => o.id === current)?.label ?? 'For You (Adaptive)';
  if (!isVaultAdmin(vault.role)) {
    return <p className="prose-note">Opens on {label} by default.</p>;
  }
  const set = (next: 'for-you' | 'latest') => {
    const nextFeed = { ...(vault.chat?.feed ?? {}), enabled: true as const, defaultMode: next };
    const chat = parseVaultChatSettings({ ...(vault.chat ?? {}), feed: nextFeed });
    const nextLabel = FEED_DEFAULT_MODE_OPTIONS.find((o) => o.id === next)?.label ?? next;
    if (chat !== undefined) void save(vault.id, { chat }, `Opens on ${nextLabel}`);
  };
  return (
    <>
      <label className="field-row">
        <span className="field-row__label">Default view</span>
        <select aria-label="Default feed view" value={current} onChange={(e) => set(e.target.value === 'latest' ? 'latest' : 'for-you')}>
          {FEED_DEFAULT_MODE_OPTIONS.map((o) => (
            <option key={o.id} value={o.id}>
              {o.label}
            </option>
          ))}
        </select>
      </label>
      <p className="prose-note">Which tab opens first in this Feed Space. You can switch between For You, Latest, and Trends anytime.</p>
    </>
  );
}

/**
 * Which layout opens first when opening this space (since 2026-12-06): List by default, or Photos for a camera roll,
 * Files for documents, Map for places, and so on. Owners and admins set it; other members see it when non-default.
 */
function DefaultLayoutField({ vault }: { vault: Vault }) {
  const boardsOn = useFeature('boards');
  const planningOn = useFeature('planning');
  const save = useVaultSaver();
  const current: SpaceLayout = vault.chat?.defaultLayout ?? 'list';
  if (!isVaultAdmin(vault.role)) {
    if (current === 'list') return null;
    return <p className="prose-note">Opens in {layoutLabel(current)} layout by default.</p>;
  }
  const set = (next: SpaceLayout) => {
    const chat = parseVaultChatSettings({ ...vault.chat, defaultLayout: next });
    if (chat !== undefined) void save(vault.id, { chat }, `Opens in ${layoutLabel(next)} layout`);
  };
  return (
    <>
      <label className="field-row">
        <span className="field-row__label">Default layout</span>
        <select aria-label="Default layout" value={current} onChange={(e) => set(e.target.value as SpaceLayout)}>
          {SPACE_LAYOUT_OPTIONS.filter((o) => {
            if (o.id === current) return true;
            if (o.id === 'board' && !boardsOn) return false;
            if ((o.id === 'calendar' || o.id === 'timeline') && !planningOn) return false;
            return true;
          }).map((o) => (
            <option key={o.id} value={o.id}>
              {o.label}
            </option>
          ))}
        </select>
      </label>
      <p className="prose-note">What opens first when you open this space. You can still switch layouts anytime from its filter bar.</p>
    </>
  );
}

const archiveAfter = (days: number) => ARCHIVE_DONE_OPTIONS.find((o) => o.days === days)?.label.toLowerCase() ?? `after ${days} days`;

/**
 * Archiving done todos on their own, a setting of the space's, as everyone in it sees the same Archive: owners and
 * admins set it; the others are told what it is, when it's on.
 */
function ArchiveDoneField({ vault }: { vault: Vault }) {
  const save = useVaultSaver();
  const days = vault.chat?.archiveDoneDays ?? 0;
  if (!isVaultAdmin(vault.role)) {
    if (!days) return null;
    return <p className="prose-note">Done todos left unchanged move to the Archive {archiveAfter(days)}.</p>;
  }
  const set = (next: number) => {
    const chat = parseVaultChatSettings({ ...vault.chat, archiveDoneDays: next });
    if (chat !== undefined) void save(vault.id, { chat }, next ? `Done todos archived ${archiveAfter(next)}` : 'Done todos stay where they are');
  };
  return (
    <>
      <label className="field-row">
        <span className="field-row__label">Archive done todos</span>
        <select aria-label="Archive done todos" value={days} onChange={(e) => set(Number(e.target.value))}>
          {ARCHIVE_DONE_OPTIONS.map((o) => (
            <option key={o.days} value={o.days}>
              {o.label}
            </option>
          ))}
          {!ARCHIVE_DONE_OPTIONS.some((o) => o.days === days) && <option value={days}>After {days} days</option>}
        </select>
      </label>
      <p className="prose-note">
        A todo left done and unchanged that long moves to the Archive, for everyone in this space: still found by search, and brought back from its menu.
      </p>
    </>
  );
}

const autoDeleteLabel = (sec: number) => AUTO_DELETE_OPTIONS.find((o) => o.seconds === sec)?.label ?? `After ${formatDuration(sec)}`;

/** Space-wide auto-delete timer for disappearing entries: admins set it; members see when it's on. */
function AutoDeleteField({ vault }: { vault: Vault }) {
  const save = useVaultSaver();
  const seconds = vault.chat?.autoDeleteSeconds ?? 0;
  if (!isVaultAdmin(vault.role)) {
    if (!seconds) return null;
    return <p className="prose-note">New entries auto-delete after {autoDeleteLabel(seconds).toLowerCase()} (pinned entries are kept).</p>;
  }
  const set = (next: number) => {
    const chat = parseVaultChatSettings({ ...vault.chat, autoDeleteSeconds: next });
    if (chat !== undefined) {
      void save(vault.id, { chat }, next ? `Auto-delete set to ${autoDeleteLabel(next)}` : 'Auto-delete turned off');
    }
  };
  return (
    <>
      <label className="field-row">
        <span className="field-row__label">Auto-delete messages</span>
        <select aria-label="Auto-delete messages" value={seconds} onChange={(e) => set(Number(e.target.value))}>
          {AUTO_DELETE_OPTIONS.map((o) => (
            <option key={o.seconds} value={o.seconds}>
              {o.label}
            </option>
          ))}
          {seconds > 0 && !AUTO_DELETE_OPTIONS.some((o) => o.seconds === seconds) && (
            <option value={seconds}>After {formatDuration(seconds)}</option>
          )}
        </select>
      </label>
      <p className="prose-note">
        Automatically deletes unpinned entries after this time for everyone in this space.
      </p>
    </>
  );
}

/** A shared space's description and room rules: admins set them, the others read them. */
function RoomFields({ vault }: { vault: Vault }) {
  const save = useVaultSaver();
  const admin = isVaultAdmin(vault.role);
  const chat = vault.chat ?? {};
  const [description, setDescription] = useState(chat.description ?? '');
  const [editingDesc, setEditingDesc] = useState(false);

  useEffect(() => {
    setDescription(vault.chat?.description ?? '');
    setEditingDesc(false);
  }, [vault.id, vault.chat?.description]);

  // Kept as the server keeps them: nothing set is null, and settings it would refuse aren't sent.
  const updateChat = (patch: Partial<VaultChatSettings>, done?: string) => {
    const next = parseVaultChatSettings({ ...chat, ...patch });
    if (next !== undefined) void save(vault.id, { chat: next }, done);
  };

  if (!admin) {
    const rules: string[] = [];
    if (chat.onlyAdminsPost) rules.push('Only admins can post');
    if (chat.onlyAdminsPin) rules.push('Only admins can pin messages');
    if (chat.slowModeSeconds) rules.push(`Slow mode: ${formatDuration(chat.slowModeSeconds)}`);
    if (!chat.description && !rules.length) return null;
    return (
      <>
        {chat.description && <p className="prose-note">{chat.description}</p>}
        {rules.length > 0 && <p className="prose-note">{rules.join(' · ')}</p>}
      </>
    );
  }

  return (
    <div className="vault-gap">
      {editingDesc ? (
        <form
          className="lock-panel__row"
          onSubmit={(e) => {
            e.preventDefault();
            updateChat({ description: description.trim() || null }, 'Description updated');
            setEditingDesc(false);
          }}
        >
          <input
            className="text-input"
            value={description}
            placeholder="What this space is for…"
            aria-label="Description"
            maxLength={280}
            autoFocus
            onChange={(e) => setDescription(e.target.value)}
          />
          <button type="submit" className="btn btn--primary" disabled={description.trim() === (chat.description ?? '')}>
            Save
          </button>
          <button
            type="button"
            className="btn btn--quiet"
            onClick={() => {
              setDescription(chat.description ?? '');
              setEditingDesc(false);
            }}
          >
            Cancel
          </button>
        </form>
      ) : (
        <div className="setting-value-row">
          <span className="setting-value-row__label">
            <strong>Description</strong>
            <span className="prose-note">{chat.description || 'Not set'}</span>
          </span>
          <button type="button" className="btn" onClick={() => setEditingDesc(true)}>
            {chat.description ? 'Edit' : 'Add'}
          </button>
        </div>
      )}
      <div className="vault-options vault-gap">
        <SettingToggle
          label="Only admins can post"
          checked={!!chat.onlyAdminsPost}
          onChange={(on) => updateChat({ onlyAdminsPost: on }, on ? 'Broadcast mode on (only admins can post)' : 'Everyone who can edit can post again')}
        />
        <SettingToggle
          label="Only admins can pin messages"
          checked={!!chat.onlyAdminsPin}
          onChange={(on) => updateChat({ onlyAdminsPin: on }, on ? 'Only admins can pin messages' : 'Anyone who can edit can pin messages')}
        />
        <label className="field-row">
          <span className="field-row__label">Slow mode (non-admins)</span>
          <select
            aria-label="Slow mode"
            value={chat.slowModeSeconds ?? 0}
            onChange={(e) => {
              const sec = Number(e.target.value);
              updateChat({ slowModeSeconds: sec || undefined }, sec ? `Slow mode: ${formatDuration(sec)}` : 'Slow mode off');
            }}
          >
            {SLOW_MODE_OPTIONS.map((o) => (
              <option key={o.seconds} value={o.seconds}>
                {o.label}
              </option>
            ))}
          </select>
        </label>
      </div>
    </div>
  );
}

/**
 * What the space is, the same for everyone in it, which its owner and admins change: its name, a shared space's
 * description and rules, archiving done todos. The others read it, when there's something to read.
 */
function ThisSpaceSection({ vault }: { vault: Vault }) {
  const save = useVaultSaver();
  const admin = isVaultAdmin(vault.role);
  const feedSpace = isFeedSpace(vault);
  const [name, setName] = useState(vault.name);
  const [editingName, setEditingName] = useState(false);
  useEffect(() => {
    setName(vault.name);
    setEditingName(false);
  }, [vault.id, vault.name]);
  const room = !feedSpace && ((vault.members ?? 1) > 1 || hasRoomSettings(vault.chat));
  if (!admin && !feedSpace && !vault.chat?.description && !vault.chat?.defaultLayout && !hasRoomSettings(vault.chat) && !vault.chat?.archiveDoneDays && (vault.members ?? 1) < 2) return null;
  return (
    <Section title="This space">
      {admin &&
        (editingName ? (
          <form
            className="lock-panel__row"
            onSubmit={(e) => {
              e.preventDefault();
              if (name.trim() && name.trim() !== vault.name) {
                void save(vault.id, { name: name.trim() }, 'Space renamed');
                setEditingName(false);
              }
            }}
          >
            <input className="text-input" value={name} aria-label="Space name" maxLength={80} autoFocus onChange={(e) => setName(e.target.value)} />
            <button type="submit" className="btn btn--primary" disabled={!name.trim() || name.trim() === vault.name}>
              Save
            </button>
            <button
              type="button"
              className="btn btn--quiet"
              onClick={() => {
                setName(vault.name);
                setEditingName(false);
              }}
            >
              Cancel
            </button>
          </form>
        ) : (
          <div className="setting-value-row">
            <span className="setting-value-row__label">
              <strong>Name</strong>
              <span className="setting-value-row__value">{vault.name}</span>
            </span>
            <button type="button" className="btn" onClick={() => setEditingName(true)}>
              Rename
            </button>
          </div>
        ))}
      {admin && <SpaceIconField vault={vault} />}
      {room && <RoomFields vault={vault} />}
      {feedSpace ? (
        <div className="vault-gap">
          <DefaultFeedModeField vault={vault} />
        </div>
      ) : (
        <>
          <div className="vault-gap">
            <DefaultLayoutField vault={vault} />
          </div>
          <div className="vault-gap">
            <ArchiveDoneField vault={vault} />
          </div>
          <div className="vault-gap">
            <AutoDeleteField vault={vault} />
          </div>
          {((vault.members ?? 1) > 1 || !!vault.chat?.sharePlaces) && (
            <div className="vault-gap">
              <SharePlacesField vault={vault} />
            </div>
          )}
        </>
      )}
    </Section>
  );
}

const SPACE_ICON_PICKS = ['🏡', '💼', '✈️', '📚', '🎉', '💡', '🍳', '🏃', '🎵', '🌱'] as const;

function SpaceIconField({ vault }: { vault: Vault }) {
  const save = useVaultSaver();
  const current = vault.chat?.icon ?? '';
  const [custom, setCustom] = useState(current);
  const [pickingCustom, setPickingCustom] = useState(false);
  useEffect(() => {
    setCustom(vault.chat?.icon ?? '');
    setPickingCustom(false);
  }, [vault.id, vault.chat?.icon]);
  const pick = (icon: string | null) => {
    const nextChat = parseVaultChatSettings({ ...(vault.chat ?? {}), icon });
    if (nextChat === undefined) return;
    setCustom(icon ?? '');
    setPickingCustom(false);
    void save(vault.id, { chat: nextChat }, icon ? 'Space icon updated' : 'Space icon cleared');
  };
  const isCustom = !!current && !SPACE_ICON_PICKS.some((emoji) => emoji === current);
  return (
    <div className="vault-gap space-icon-field">
      <span className="field__label">Space icon</span>
      <div className="avatar-picker__emojis" role="group" aria-label="Space icon choices">
        {SPACE_ICON_PICKS.map((emoji) => (
          <button
            key={emoji}
            type="button"
            className={`space-icon-chip${current === emoji ? ' is-active' : ''}`}
            onClick={() => pick(current === emoji ? null : emoji)}
          >
            {emoji}
          </button>
        ))}
        {pickingCustom ? (
          <>
            <input
              type="text"
              className="text-input space-icon-field__input"
              value={custom}
              maxLength={12}
              placeholder="Emoji"
              aria-label="Custom space icon"
              autoFocus
              onChange={(e) => setCustom(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  const trimmed = custom.trim();
                  if (trimmed !== current) pick(trimmed || null);
                  else setPickingCustom(false);
                } else if (e.key === 'Escape') {
                  setCustom(current);
                  setPickingCustom(false);
                }
              }}
            />
            <button
              type="button"
              className="btn btn--primary"
              disabled={custom.trim() === current}
              onClick={() => pick(custom.trim() || null)}
            >
              Save
            </button>
            <button
              type="button"
              className="btn btn--quiet"
              onClick={() => {
                setCustom(current);
                setPickingCustom(false);
              }}
            >
              Cancel
            </button>
          </>
        ) : (
          <button type="button" className={`btn btn--quiet${isCustom ? ' is-active' : ''}`} onClick={() => setPickingCustom(true)}>
            {isCustom ? `${current} Custom` : '+ Custom'}
          </button>
        )}
        {current && (
          <button type="button" className="btn btn--quiet" onClick={() => pick(null)}>
            Clear
          </button>
        )}
      </div>
    </div>
  );
}

/**
 * What's this member's alone, on their devices: being told of what's new (a shared space's), and whether entries
 * written here get where they were written. Each starts as the default, with a way to it.
 */
function JustForYouSection({ vault }: { vault: Vault }) {
  const shared = (vault.members ?? 1) > 1;
  return (
    <Section title="Just for you">
      {shared && <VaultNotifyEditor vault={vault} />}
      <div className={shared ? 'vault-gap' : undefined}>
        <PlaceChoiceField vault={vault} />
      </div>
    </Section>
  );
}

/** Add location to new entries for this space, on this device: as the default, or on or off whatever it is. */
function PlaceChoiceField({ vault }: { vault: Vault }) {
  const choices = usePlaceChoices();
  const prefs = useDisplayPrefs();
  const toast = useToast();
  const own = choices[vault.id];
  const pick = async (value: string) => {
    if (value === 'on' && !(await askForPlace())) return toast('Location access was refused. Allow it for this site in the browser, then try again.');
    setPlaceChoice(vault.id, value === 'on' || value === 'off' ? value : null);
  };
  return (
    <>
      <label className="field-row">
        <span className="field-row__label">Add location to new entries</span>
        <select aria-label="Add location to new entries" value={own ?? 'default'} onChange={(e) => void pick(e.target.value)}>
          <option value="default">Default ({prefs.addPlace === 'on' ? 'On' : 'Off'})</option>
          <option value="on">On</option>
          <option value="off">Off</option>
        </select>
      </label>
      <p className="prose-note">
        {own ? 'This space’s own, on this device, whatever the default.' : 'As your default on this device.'} <Link to="/settings/writing">Change the default</Link>
        {(own ?? prefs.addPlace) === 'on' && (vault.members ?? 1) > 1 ? ' Everyone in this space sees where entries were written.' : ''}
      </p>
    </>
  );
}

/** How long the tab keeping the chats up to date has to say it heard, before the space says nobody did. */
const NO_ANSWER_MS = 5000;

/**
 * A space brought in from Telegram (since 2026-12-10, the owner's ask): that it is, whether it's kept up to date on
 * this device and how (`spaceLink.ts`), Unlink, Link again, and Everything or As I scroll. Linking happens on this
 * device alone, so another device shows its own.
 */
function TelegramLinkSection({ vault }: { vault: Vault }) {
  const { repo, accountId } = useCards();
  const chat = vault.chat!.telegram!.chat;
  const status = useTelegramStatus(accountId);
  const { link, answer, setAnswer } = useTelegramLink(repo, accountId, chat);
  const toast = useToast();
  const [mode, setMode] = useState<LinkMode>('all');
  const [connecting, setConnecting] = useState(false);
  // Connected on this device: the tab keeping the chats up to date may be another one, where this one only sees it starting.
  const on = status.kind === 'on' || status.kind === 'starting';
  const busy = answer?.type === 'working';

  useEffect(() => {
    if (answer?.type !== 'linked') return;
    toast(answer.saved ? `Brought in ${plural(answer.saved, 'message')} from Telegram` : 'Linked to Telegram');
    setAnswer(null);
  }, [answer]);

  const ask = (what: Parameters<typeof askLink>[1]) => {
    setAnswer(null);
    askLink(accountId, what);
    // No tab heard: the Telegram connection isn't running anywhere just now.
    setTimeout(() => setAnswer((a) => a ?? { type: 'failed', chat, message: 'Telegram isn’t connected in any open tab just now. Try again in a moment.' }), NO_ANSWER_MS);
  };
  const unlink = async () => {
    await unlinkHere(repo, chat, accountId);
    toast('Unlinked. What’s here stays.');
  };

  if (link === undefined) return null;
  const saved = isSavedMessages(vault);
  const shownMode = link?.mode ?? mode;
  return (
    <Section title="Telegram">
      <p className="prose-note">
        {saved ? 'Your Saved Messages, from Telegram. ' : 'A chat from Telegram. '}
        {link
          ? on
            ? 'Linked on this device: new messages, edits and reactions come in while the app is open, and what you write here goes to Telegram.'
            : `Linked on this device. ${status.kind === 'problem' ? status.message : 'Telegram isn’t connected here, so nothing comes in or goes out until it is.'}`
          : on
            ? 'Not linked on this device: nothing new comes in, and what you write here stays here. Linking again brings in what was missed.'
            : 'Not linked on this device. Connect Telegram here to link it again.'}
      </p>
      {(link || on) && (
        <label className="field-row">
          <span className="field-row__label">Bring in</span>
          <select
            aria-label="Bring in"
            value={shownMode}
            disabled={busy || (!!link && !on)}
            onChange={(e) => {
              const next = e.target.value as LinkMode;
              if (link) ask({ type: 'mode', chat, mode: next });
              else setMode(next);
            }}
          >
            <option value="all">Everything</option>
            <option value="scroll">As I scroll</option>
          </select>
        </label>
      )}
      {(link || on) && (
        <p className="prose-note">
          {shownMode === 'all'
            ? 'Its whole history: search, Photos and the Map find all of it.'
            : link?.complete
              ? 'Earlier messages come as you scroll up to them. All of it is in now.'
              : `The latest ${SCROLL_PAGE} messages, then earlier ones as you scroll up to them, kept once in. Search finds only what’s in.`}
        </p>
      )}
      {busy && (
        <p className="prose-note" role="status">
          Bringing it in from Telegram…
        </p>
      )}
      {answer?.type === 'failed' && (
        <p className="prose-note" role="alert">
          {answer.message}
        </p>
      )}
      <div className="button-row">
        {link && (
          <button type="button" className="btn" disabled={busy} onClick={() => void unlink()}>
            Unlink
          </button>
        )}
        {link ? null : on ? (
          <button type="button" className="btn btn--primary" disabled={busy} onClick={() => ask({ type: 'link', chat, mode })}>
            Link again
          </button>
        ) : null}
        {!on && (
          <button type="button" className="btn btn--primary" onClick={() => setConnecting(true)}>
            Connect Telegram
          </button>
        )}
      </div>
      {connecting && (
        <Suspense fallback={null}>
          <TelegramConnect onClose={() => setConnecting(false)} />
        </Suspense>
      )}
    </Section>
  );
}

/**
 * Deleting the space, for everyone in it, by its owner; never one the account comes with. Asked in place, as
 * GitHub's and Slack's danger zones do: how much goes, and whether its photos and files go from Google Drive too
 * (ticked, as deleting means). Once it's gone from the server, every device lets it and its entries go at its next
 * sync (this one at once).
 */
function DeleteSpaceSection({ vault }: { vault: Vault }) {
  const { accountId, engine, repo, latest } = useServices();
  const toast = useToast();
  const navigate = useNavigate();
  const [asking, setAsking] = useState<{ entries: number; files: number } | null>(null);
  const [fromDrive, setFromDrive] = useState(true);
  const [busy, setBusy] = useState(false);
  if (vault.owner_id !== accountId || isBuiltInVault(vault)) return null;
  const others = (vault.members ?? 1) - 1;
  const telegram = vault.chat?.telegram?.chat;

  const ask = () => {
    let entries = 0;
    let files = 0;
    for (const card of latest().index.byId.values()) {
      if (card.vaultId !== vault.id || card.deleted) continue;
      entries++;
      for (const page of [card.content, ...(card.pages ?? [])]) if (page) files += photoIds(page).length + fileAttachments(page).length;
    }
    setFromDrive(true);
    setAsking({ entries, files });
  };

  const remove = async () => {
    setBusy(true);
    try {
      await deleteVault(vault.id, asking?.files ? fromDrive : false);
    } catch (err) {
      setBusy(false);
      return toast(err instanceof SyncOffline ? 'Connect to the internet to delete a space.' : 'The space couldn’t be deleted. Try again in a moment.');
    }
    if (telegram) await unlinkHere(repo, telegram, accountId);
    void navigate('/vaults/spaces', { replace: true });
    toast(asking?.files && fromDrive ? `${vault.name} deleted. Its photos and files are being deleted from Google Drive.` : `${vault.name} deleted`);
    void engine.sync();
  };

  return (
    <Section title="Delete space">
      {!asking ? (
        <>
          <p className="prose-note">
            {others ? 'Deletes it for everyone in it, with all its entries, on every device.' : 'Deletes it with all its entries, on every device.'} This can’t be undone.
            {telegram ? ' The chat stays in Telegram.' : ''}
          </p>
          <div className="button-row">
            <button type="button" className="btn btn--danger" onClick={ask}>
              Delete {vault.name}…
            </button>
          </div>
        </>
      ) : (
        <div className="delete-space" role="alertdialog" aria-labelledby="delete-space-title">
          <p id="delete-space-title" className="delete-space__title">
            Delete {vault.name}
            {others ? ` for you and the ${plural(others, 'other person', 'other people')} in it` : ''}?
          </p>
          <p className="prose-note">
            {asking.entries ? `Its ${plural(asking.entries, 'entry', 'entries')} go from every device` : 'It goes from every device'}, and this can’t be undone.
            {telegram ? ' The chat stays in Telegram.' : ''}
            {asking.files ? ' Photos and files of entries moved to other spaces stay with them.' : ''}
          </p>
          {asking.files > 0 && (
            <SettingToggle
              label={`Also delete its ${plural(asking.files, 'photo or file', 'photos and files')} from your Google Drive`}
              note={fromDrive ? 'Google Drive keeps them in its own trash for 30 days.' : 'They stay in the app’s folder in your Google Drive, where you can delete them yourself.'}
              checked={fromDrive}
              onChange={setFromDrive}
            />
          )}
          <div className="button-row">
            {/* Focused first, so Enter doesn't delete by mistake. */}
            <button type="button" className="btn" disabled={busy} autoFocus onClick={() => setAsking(null)}>
              Cancel
            </button>
            <button type="button" className="btn btn--danger" disabled={busy} onClick={() => void remove()}>
              Delete for good
            </button>
          </div>
        </div>
      )}
    </Section>
  );
}

type VaultSettingsGroup = {
  slug: 'feeds' | 'reader' | 'algorithm' | 'general' | 'people' | 'privacy' | 'preferences';
  icon: IconName;
  title: string;
  about: string;
};

function summarizeVaultPrivacy(vault: Vault): string {
  const tier = vaultPrivacyTier(vault);
  const tierLabel = tier === 'encrypted' ? 'Encrypted' : tier === 'locked' ? 'Locked with PIN' : 'Open';
  const extras: string[] = [];
  if (vault.hidden) extras.push('Hidden');
  if (vault.ai_access && vault.ai_access !== 'off') extras.push(`AI: ${vault.ai_access}`);
  return [tierLabel, ...extras].join(' · ');
}

function summarizeVaultPeople(vault: Vault): string {
  const members = vault.members ?? 1;
  const parts = [members <= 1 ? 'Just you' : `${members} members`];
  if (vault.waiting && vault.waiting > 0) parts.push(`${vault.waiting} waiting`);
  return parts.join(' · ');
}

function summarizeFeedSources(vault: Vault): string {
  const boards = vault.chat?.feed?.dcardBoards;
  if (boards?.length) {
    const labels = boards.slice(0, 3).map((b) => dcardForumDisplayName(b));
    const more = boards.length > 3 ? ` +${boards.length - 3}` : '';
    return `Dcard: ${labels.join(', ')}${more} · extension, refetch & clear`;
  }
  return 'Connected RSS, PTT, Dcard & push bridges, refetch & clear';
}

function summarizeFeedReader(vault: Vault): string {
  const feed = vault.chat?.feed;
  const parts = [feed?.defaultMode === 'latest' ? 'Latest view' : 'For You view'];
  if (feed?.retentionDays) parts.push(`Auto-prune ${feed.retentionDays}d`);
  if (feed?.calmMode) parts.push('Calm mode');
  const mutes = (feed?.mutedKeywords?.length ?? 0) + (feed?.mutedAuthors?.length ?? 0);
  if (mutes > 0) parts.push(`${mutes} muted`);
  return parts.join(' · ');
}

export function VaultPage() {
  const { id } = useParams();
  const { vaults, locked, locks } = useCards();
  const endAiSessionOnLock = useEndAiSessionOnLock();
  const navigate = useNavigate();
  const vault = vaults.find((v) => v.id === id);
  const feedSpace = isFeedSpace(vault);
  const hasLegacyFeedCards = useCardsSelect(
    (v) => !!vault && !feedSpace && v.index.live.some((c) => c.type !== 'tag' && c.vaultId === vault.id && !!c.feed),
  );
  const showFeedSources = feedSpace || hasLegacyFeedCards;
  const fromSpace = !!(useLocation().state as { fromSpace?: boolean } | null)?.fromSpace;
  const spaceBack = useSpaceBack({ vaultId: id });
  const isLockedHidden = !!vault && locked.has(vault.id) && vault.hidden;

  useEffect(() => {
    if (isLockedHidden) void navigate('/journal', { replace: true });
  }, [isLockedHidden, navigate]);

  if (!vault) {
    return (
      <Page title="Not found" viewOnly={false}>
        <NotHere thing="vault" away={{ to: '/vaults', label: 'See your spaces' }} />
      </Page>
    );
  }
  if (locked.has(vault.id)) {
    if (vault.hidden) return null;
    const display = resolveLockedDisplay(vault, true);
    return (
      <Page className="page--space" title={display.name} viewOnly={false}>
        <LockedVault vault={vault} />
      </Page>
    );
  }

  const base = `/vault/${encodeURIComponent(vault.id)}`;
  const admin = isVaultAdmin(vault.role);
  const sections: { title: string; groups: VaultSettingsGroup[] }[] = [];
  if (!vault.withheld && showFeedSources) {
    const feedGroups: VaultSettingsGroup[] = [];
    if (admin) {
      feedGroups.push({
        slug: 'feeds',
        icon: 'rss',
        title: 'Sources & sync',
        about: summarizeFeedSources(vault),
      });
      if (!vault.encryption) {
        feedGroups.push({
          slug: 'reader',
          icon: 'filter',
          title: 'Reader',
          about: summarizeFeedReader(vault),
        });
      }
    }
    feedGroups.push({
      slug: 'algorithm',
      icon: 'sparkle',
      title: 'Feed algorithm',
      about: 'Interest prompt, AI digest automation, morning briefing, source weights',
    });
    sections.push({ title: 'Feeds', groups: feedGroups });
  }
  if (!vault.withheld) {
    sections.push({
      title: 'Space',
      groups: [
        {
          slug: 'general',
          icon: 'settings',
          title: 'General',
          about: feedSpace
            ? 'Name, icon, delete space'
            : vault.chat?.telegram
              ? 'Name, icon, layout, Telegram link, delete space'
              : 'Name, icon, layout, room rules, auto-archive, delete space',
        },
        {
          slug: 'people',
          icon: 'personAdd',
          title: 'People & sharing',
          about: summarizeVaultPeople(vault),
        },
      ],
    });
    sections.push({
      title: 'Privacy & device',
      groups: [
        {
          slug: 'privacy',
          icon: 'lock',
          title: 'Privacy & AI',
          about: summarizeVaultPrivacy(vault),
        },
        {
          slug: 'preferences',
          icon: 'bell',
          title: 'Just for you',
          about: 'Notifications for this space, location on this device',
        },
      ],
    });
  } else {
    sections.push({
      title: 'Space',
      groups: [
        {
          slug: 'people',
          icon: 'personAdd',
          title: 'People & sharing',
          about: summarizeVaultPeople(vault),
        },
      ],
    });
  }

  return (
    <Page
      back={fromSpace ? spaceBack : undefined}
      up="/vaults/spaces"
      title={`${vault.name} · Settings`}
      actions={
        <>
          {vault.lock === 'pin' && (
            <button
              type="button"
              className="btn"
              onClick={() => {
                locks.lock(vault.id);
                endAiSessionOnLock(vault);
              }}
            >
              Lock now
            </button>
          )}
          {!vault.withheld && <SpaceMenu vault={vault} />}
        </>
      }
    >
      {vault.withheld && <SetOwnPin key={`pin-${vault.id}`} vault={vault} />}
      {sections.map((section) => (
        <section key={section.title} className="settings-section">
          <h2 className="settings-group-heading">{section.title}</h2>
          <div className="list settings-groups">
            {section.groups.map((g) => (
              <Link
                key={g.slug}
                className="row row--link"
                to={`${base}/${g.slug}`}
                state={fromSpace ? { fromSpace: true } : undefined}
              >
                <span className="row__icon">
                  <Icon name={g.icon} size={18} />
                </span>
                <span className="row__body">
                  <span className="row__title">{g.title}</span>
                  <span className="row__preview">{g.about}</span>
                </span>
                <span className="row__chevron" aria-hidden="true">
                  <Icon name="right" size={16} />
                </span>
              </Link>
            ))}
          </div>
        </section>
      ))}
    </Page>
  );
}

const VAULT_SECTION_TITLES: Record<string, string> = {
  feeds: 'Sources & sync',
  reader: 'Reader',
  algorithm: 'Feed algorithm',
  general: 'General',
  people: 'People & sharing',
  privacy: 'Privacy & AI',
  preferences: 'Just for you',
};

export function VaultSectionPage() {
  const { id, section } = useParams();
  const { vaults, locked, locks } = useCards();
  const endAiSessionOnLock = useEndAiSessionOnLock();
  const navigate = useNavigate();
  const vault = vaults.find((v) => v.id === id);
  const feedSpace = isFeedSpace(vault);
  const hasLegacyFeedCards = useCardsSelect(
    (v) => !!vault && !feedSpace && v.index.live.some((c) => c.type !== 'tag' && c.vaultId === vault.id && !!c.feed),
  );
  const showFeedSources = feedSpace || hasLegacyFeedCards;
  const isLockedHidden = !!vault && locked.has(vault.id) && vault.hidden;

  useEffect(() => {
    if (isLockedHidden) void navigate('/journal', { replace: true });
  }, [isLockedHidden, navigate]);

  if (!vault) {
    return (
      <Page title="Not found" viewOnly={false}>
        <NotHere thing="vault" away={{ to: '/vaults', label: 'See your spaces' }} />
      </Page>
    );
  }
  if (locked.has(vault.id)) {
    if (vault.hidden) return null;
    const display = resolveLockedDisplay(vault, true);
    return (
      <Page className="page--space" title={display.name} viewOnly={false}>
        <LockedVault vault={vault} />
      </Page>
    );
  }

  const hubPath = `/vault/${encodeURIComponent(vault.id)}`;
  const sectionTitle = section ? VAULT_SECTION_TITLES[section] : undefined;
  if (!section || !sectionTitle) {
    return <Navigate to={hubPath} replace />;
  }
  if ((section === 'feeds' || section === 'reader' || section === 'algorithm') && !showFeedSources) {
    return <Navigate to={hubPath} replace />;
  }
  const admin = isVaultAdmin(vault.role);
  if ((section === 'feeds' || section === 'reader') && !admin) {
    return <Navigate to={hubPath} replace />;
  }
  if (section === 'reader' && vault.encryption) {
    return <Navigate to={hubPath} replace />;
  }
  if (vault.withheld && section !== 'people') {
    return <Navigate to={hubPath} replace />;
  }

  return (
    <Page
      up={hubPath}
      title={`${vault.name} · ${sectionTitle}`}
      actions={
        <>
          {vault.lock === 'pin' && (
            <button
              type="button"
              className="btn"
              onClick={() => {
                locks.lock(vault.id);
                endAiSessionOnLock(vault);
              }}
            >
              Lock now
            </button>
          )}
          {!vault.withheld && <SpaceMenu vault={vault} />}
        </>
      }
    >
      {section === 'feeds' && <FeedSourcesSection key={`feeds-${vault.id}`} vault={vault} />}
      {section === 'reader' && (
        <>
          {feedSpace && (
            <Section title="View">
              <DefaultFeedModeField vault={vault} />
            </Section>
          )}
          <FeedReaderPrefsSection key={`reader-${vault.id}`} vault={vault} />
        </>
      )}
      {section === 'algorithm' && <FeedAlgorithmSection key={`algo-${vault.id}`} vaultId={vault.id} standalone />}
      {section === 'general' && (
        <>
          <ThisSpaceSection key={`space-${vault.id}`} vault={vault} />
          {vault.chat?.telegram && <TelegramLinkSection key={`telegram-${vault.id}`} vault={vault} />}
          <DeleteSpaceSection key={`delete-${vault.id}`} vault={vault} />
        </>
      )}
      {section === 'people' && <VaultPeopleSection key={`people-${vault.id}`} vault={vault} />}
      {section === 'privacy' && <VaultSettings key={vault.id} vault={vault} />}
      {section === 'preferences' && <JustForYouSection vault={vault} />}
    </Page>
  );
}
