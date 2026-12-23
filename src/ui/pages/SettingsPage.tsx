import { lazy, Suspense, useEffect, useMemo, useRef, useState, type ChangeEvent, type ReactNode } from 'react';
import { Link, Navigate, useLocation, useNavigate, useParams } from 'react-router';
import { canWriteIn } from '../../domain/access';
import { count } from '../../domain/plural';
import { formatClock } from '../../domain/dates';
import { filterRestorableBackup, makeBackup, markdownFiles, parseBackup, zipMarkdown } from '../../domain/backup';
import { activeGoalsFromResolved, FEATURE_META, overridesFromGoals, USAGE_GOALS, type UsageGoalId, type UserFeatureKey } from '../../domain/features';
import { saveFeaturePreferences, useFeature, useFeatures } from '../../state/features';
import { makeWebClipperBookmarklet } from '../../domain/richExport';
import { isDemoAccount } from '../../auth/account';
import { useAccount } from '../../auth/AuthContext';
import { useCards, useServices, useSyncStatus, useToday } from '../../state/CardsContext';
import { deviceTimeZone, describeNotify, effectiveNotify, NOTIFY_MODES, type NotifyMode } from '../../domain/notifications';
import { resolveLockedDisplay } from '../../domain/lockedDisplay';
import { setNotifyDefaultLocal, useNotifyDefault } from '../../state/notifyDefault';
import { fetchChatPrivacy, updateAccountAvatar, updateChatPrivacy, updateNotifyDefault } from '../../sync/http';
import { Avatar } from '../Avatar';
import { describeSync } from '../../sync/engine';
import { Page, Section } from '../components';
import { AccountSwitcher } from '../AccountBadge';
import { ClipboardSection } from '../ClipboardSection';
import { LocationSection } from '../LocationSection';
import { Choice, LookSection, PrivacyDeviceSection, SettingToggle } from '../DisplaySection';
import { Icon, type IconName } from '../Icon';
import { NotHere } from '../NotHere';
import { RemindersSection } from '../RemindersSection';
import { useReportsSummary } from '../../state/reports';
import { setTelemetryEnabled, trackEvent, useTelemetryEnabled } from '../../state/telemetry';
import { useToast } from '../Toast';
import { useViewOnly, VIEW_ONLY_NOTE } from '../viewOnly';
const AiAppsSection = lazy(() => import('./ai').then((m) => ({ default: m.AiAppsSection })));
import { DriveStorageSection, PhotosSection } from './photosSettings';
import { DeleteAccountSection } from '../DeleteAccountSection';
import { applyAppUpdate, checkForAppUpdates, useAppUpdate } from '../appUpdate';
import { APP_VERSION } from '../reportDetails';
import { useTelegramStatus } from '../../telegram/status';
import { aiSessionListVaults } from '../../domain/privacyTiers';
import type { Vault } from '../../domain/types';
import { useAiSessions } from '../AiSession';

const GooglePhotosPicker = lazy(() => import('../GooglePhotosPicker').then((m) => ({ default: m.GooglePhotosPicker })));
const NotesImport = lazy(() => import('../NotesImport').then((m) => ({ default: m.NotesImport })));
const NotionConnect = lazy(() => import('../NotionConnect').then((m) => ({ default: m.NotionConnect })));
const CalendarConnect = lazy(() => import('../CalendarConnect').then((m) => ({ default: m.CalendarConnect })));
const ExportDialog = lazy(() => import('../ExportDialog').then((m) => ({ default: m.ExportDialog })));
const PhotoLibraryImport = lazy(() => import('../PhotoLibraryImport').then((m) => ({ default: m.PhotoLibraryImport })));
const FeedAlgorithmSection = lazy(() => import('../FeedAlgorithmSection').then((m) => ({ default: m.FeedAlgorithmSection })));
const StickersSettingsSection = lazy(() => import('../StickersSettingsSection').then((m) => ({ default: m.StickersSettingsSection })));
const TelegramConnect = lazy(() => import('../TelegramConnect').then((m) => ({ default: m.TelegramConnect })));
const TelegramImport = lazy(() => import('../TelegramImport').then((m) => ({ default: m.TelegramImport })));
const WhatsAppImport = lazy(() => import('../WhatsAppImport').then((m) => ({ default: m.WhatsAppImport })));

/**
 * Settings, grouped: who's signed in and the others to switch to, then a row for each group, each to a page of its own.
 * A computer opens it from the gear at the sidebar's foot; a phone has it as its Account tab.
 */
export function SettingsPage() {
  // Back from connecting Google Drive, whose answer the server sends here: it's said where Drive is, Your data.
  const { search } = useLocation();
  if (new URLSearchParams(search).has('drive')) return <Navigate to={`/settings/data${search}`} replace />;
  return (
    <Page title="Settings" viewOnly={false}>
      <AccountSwitcher />
      <SettingsGroups />
    </Page>
  );
}

/** A phone's Account tab, at the foot of its list of spaces: the account, then the groups of settings. */
export function AccountTab() {
  return (
    <div className="account-tab">
      <AccountSwitcher />
      <SettingsGroups />
    </div>
  );
}

type Group = { to: string; icon: IconName; title: string; about: string };

const SETTINGS_SECTIONS: readonly { title: string; groups: readonly Group[] }[] = [
  {
    title: 'Workspace',
    groups: [
      { to: '/settings/account', icon: 'settings', title: 'Account and sync', about: 'Profile photo, sync now, storage, sign out' },
      { to: '/settings/features', icon: 'filter', title: 'Features', about: 'Choose which specialized tools to show — boards, timeline, meeting tools, templates, locks' },
      { to: '/vaults', icon: 'vault', title: 'Spaces and folders', about: 'Who can see a note, locks, people; the folder tabs and their order' },
      { to: '/tags', icon: 'tag', title: 'Tags', about: 'Groups, colors and pinned tags' },
    ],
  },
  {
    title: 'Experience',
    groups: [
      { to: '/settings/notifications', icon: 'bell', title: 'Notifications', about: 'Reminders on this device, and each shared space' },
      { to: '/settings/appearance', icon: 'image', title: 'Appearance', about: 'Theme, text size, previews, photo stacks, map, calendar' },
      { to: '/settings/writing', icon: 'edit', title: 'Writing', about: 'Copy as, paste as, location' },
      { to: '/settings/feeds', icon: 'sparkle', title: 'Feeds', about: 'Interest prompt, AI digest automation, morning briefing, source weights' },
      { to: '/settings/stickers', icon: 'sticker', title: 'Stickers', about: 'Make stickers from photos, manage saved favorites' },
    ],
  },
  {
    title: 'Trust & data',
    groups: [
      { to: '/settings/privacy', icon: 'lock', title: 'Privacy and security', about: 'Online & read status, locks, hidden spaces, AI apps' },
      { to: '/settings/data', icon: 'archive', title: 'Your data', about: 'Backup, restore, Telegram, Notion, Google Photos, WhatsApp, Keep, Drive' },
    ],
  },
];

/** The groups of settings, followed by help and feedback and app version. */
function SettingsGroups() {
  const { unread, owner } = useReportsSummary();
  return (
    <>
      {SETTINGS_SECTIONS.map((section) => (
        <section key={section.title} className="settings-section">
          <h2 className="settings-group-heading">{section.title}</h2>
          <div className="list settings-groups">
            {section.groups.map((g) => (
              <Link key={g.to} className="row row--link" to={g.to}>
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
      <div className="list settings-groups">
        <Link className="row row--link" to="/feedback">
          <span className="row__icon">
            <Icon name="comment" size={18} />
          </span>
          <span className="row__body">
            <span className="row__title">Help and feedback</span>
            <span className="row__preview">Report a problem, suggest something, see the answers</span>
          </span>
          {unread > 0 && <span className="new-dot" role="img" aria-label={`${unread} new`} title={`${unread} new`} />}
          <span className="row__chevron" aria-hidden="true">
            <Icon name="right" size={16} />
          </span>
        </Link>
        {owner && (
          <Link className="row row--link" to="/admin">
            <span className="row__icon">
              <Icon name="info" size={18} />
            </span>
            <span className="row__body">
              <span className="row__title">Monitoring &amp; health</span>
              <span className="row__preview">Active users, MCP telemetry, and server errors</span>
            </span>
            <span className="row__chevron" aria-hidden="true">
              <Icon name="right" size={16} />
            </span>
          </Link>
        )}
      </div>
      <AppVersionSection />
    </>
  );
}

/** The running build as shown in Settings: a release version (`YYYY.MM.DD[.N]`), a local commit SHA shortened to 7 characters, or `dev` / `unknown`. */
const SHORT_APP_VERSION = /^[0-9a-f]{8,}$/i.test(APP_VERSION) ? APP_VERSION.slice(0, 7) : APP_VERSION;

/** Shows the running web build version and lets the user manually check for or apply PWA updates. */
function AppVersionSection() {
  const update = useAppUpdate();
  const isError = update.step === 'error';
  return (
    <section className="settings-section">
      <h2 className="settings-group-heading">App version</h2>
      <div className="section__card">
        <div className="setting-value-row">
          <span className="setting-value-row__label">
            <strong>Notes {SHORT_APP_VERSION}</strong>
            {/* Always mounted so screen readers announce each new status; errors go to a separate alert. */}
            <span className="prose-note" role="status">
              {!isError && update.message}
            </span>
            {isError && (
              <span className="prose-note" role="alert">
                {update.message}
              </span>
            )}
          </span>
          {update.step === 'available' || update.step === 'applying' ? (
            <button
              type="button"
              className="btn btn--primary"
              disabled={update.step === 'applying'}
              onClick={() => void applyAppUpdate()}
            >
              {update.step === 'applying' ? 'Updating…' : 'Update now'}
            </button>
          ) : (
            <button
              type="button"
              className="btn"
              disabled={update.step === 'checking'}
              onClick={() => void checkForAppUpdates()}
            >
              {update.step === 'checking' ? 'Checking…' : 'Check for updates'}
            </button>
          )}
        </div>
      </div>
    </section>
  );
}

const GROUP_PAGES: Record<string, { title: string; body: () => ReactNode }> = {
  account: { title: 'Account and sync', body: () => <AccountSettings /> },
  features: { title: 'Features', body: () => <FeaturesSettings /> },
  notifications: { title: 'Notifications', body: () => <NotificationSettings /> },
  appearance: { title: 'Appearance', body: () => <LookSection /> },
  writing: {
    title: 'Writing',
    body: () => (
      <>
        <ClipboardSection />
        <LocationSection />
      </>
    ),
  },
  stickers: {
    title: 'Stickers',
    body: () => (
      <Suspense fallback={null}>
        <StickersSettingsSection />
      </Suspense>
    ),
  },
  feeds: {
    title: 'Feeds',
    body: () => (
      <Suspense fallback={null}>
        <FeedAlgorithmSection standalone />
      </Suspense>
    ),
  },
  privacy: { title: 'Privacy and security', body: () => <PrivacySettings /> },
  ai: {
    title: 'AI apps',
    body: () => (
      <Suspense fallback={null}>
        <AiAppsSection />
      </Suspense>
    ),
  },
  data: { title: 'Your data', body: () => <DataSettings /> },
  delete: { title: 'Delete account', body: () => <DeleteSettings /> },
};

/** Whether `/settings/<group>` resolves to an available settings page given feature gates. */
export function isSettingsGroupAvailable(group: string, aiMcpOn: boolean): boolean {
  if (group === 'ai' && !aiMcpOn) return false;
  return Object.prototype.hasOwnProperty.call(GROUP_PAGES, group);
}

/**
 * Counts owned, unencrypted, currently unlocked spaces that allow permanent AI access. Hidden spaces need no clause of
 * their own: they are always PIN-locked, so the lock check already leaves them out while they're locked.
 */
export function countAiOpenSpaces(
  vaults: readonly Pick<Vault, 'id' | 'role' | 'encryption' | 'lock' | 'ai_access'>[],
  locked: ReadonlySet<string>,
): number {
  return vaults.filter(
    (v) =>
      (v.role ?? 'owner') === 'owner' &&
      !v.encryption &&
      (v.lock === 'none' || !locked.has(v.id)) &&
      v.ai_access !== 'off',
  ).length;
}

/** One group of settings, at `/settings/<group>`. */
export function SettingsGroupPage() {
  const { group = '' } = useParams();
  const aiMcpOn = useFeature('ai_mcp');
  const page = isSettingsGroupAvailable(group, aiMcpOn) ? GROUP_PAGES[group] : undefined;
  if (!page) {
    return (
      <Page title="Not found" viewOnly={false}>
        <NotHere thing="setting" away={{ to: '/settings', label: 'See all settings' }} />
      </Page>
    );
  }
  const back = group === 'delete' ? '/settings/account' : group === 'ai' ? '/settings/privacy' : '/settings';
  return (
    <Page title={page.title} up={back} viewOnly={false}>
      {page.body()}
    </Page>
  );
}

const PROFILE_EMOJIS = ['🦊', '🐻', '🦉', '🌿', '🚀', '✨', '🎨', '☕', '🌊', '🎵'];

/** Crops an uploaded image file to a centered 128×128 square data URL under 64 KB. */
async function resizeAvatarFile(file: File): Promise<string> {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Could not read that image.'));
      el.src = url;
    });
    const size = 128;
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Image processing is not available here.');
    const side = Math.min(img.naturalWidth, img.naturalHeight);
    const sx = Math.floor((img.naturalWidth - side) / 2);
    const sy = Math.floor((img.naturalHeight - side) / 2);
    ctx.drawImage(img, sx, sy, side, side, 0, 0, size, size);
    const webp = canvas.toDataURL('image/webp', 0.82);
    if (webp.startsWith('data:image/webp') && webp.length <= 65_536) return webp;
    const jpeg = canvas.toDataURL('image/jpeg', 0.8);
    if (jpeg.length <= 65_536) return jpeg;
    return canvas.toDataURL('image/jpeg', 0.6);
  } finally {
    URL.revokeObjectURL(url);
  }
}

function ProfileAvatarSection() {
  const { account, updateProfilePicture } = useAccount();
  const toast = useToast();
  const fileRef = useRef<HTMLInputElement>(null);
  const [saving, setSaving] = useState(false);

  const saveAvatar = async (next: string | null) => {
    setSaving(true);
    try {
      const res = await updateAccountAvatar(next);
      updateProfilePicture(res.avatar ?? res.googlePicture);
      toast(next ? 'Profile icon updated' : 'Profile icon reset');
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Could not update profile icon.');
    } finally {
      setSaving(false);
    }
  };

  const onFile = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setSaving(true);
    try {
      const dataUrl = await resizeAvatarFile(file);
      const res = await updateAccountAvatar(dataUrl);
      updateProfilePicture(res.avatar ?? res.googlePicture);
      toast('Profile photo updated');
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Could not update profile photo.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Section title="Profile photo & icon">
      <div className="avatar-picker">
        <Avatar account={account} size={52} />
        <div className="avatar-picker__controls">
          <div className="button-row">
            <button type="button" className="btn" disabled={saving} onClick={() => fileRef.current?.click()}>
              Upload photo
            </button>
            {account.picture && (
              <button type="button" className="btn btn--quiet" disabled={saving} onClick={() => void saveAvatar(null)}>
                Reset
              </button>
            )}
            <input ref={fileRef} type="file" accept="image/*" hidden onChange={(e) => void onFile(e)} />
          </div>
          <div className="avatar-picker__emojis" role="group" aria-label="Quick profile icons">
            {PROFILE_EMOJIS.map((em) => (
              <button
                key={em}
                type="button"
                className={`space-icon-chip${account.picture === em ? ' is-active' : ''}`}
                disabled={saving}
                aria-label={`Use ${em} as profile icon`}
                onClick={() => void saveAvatar(em)}
              >
                {em}
              </button>
            ))}
          </div>
        </div>
      </div>
      <p className="prose-note">Shown next to your messages and in shared spaces. Spaces you join anonymously always show a random alias instead.</p>
    </Section>
  );
}

function AccountSettings() {
  const { engine } = useCards();
  const { account, signOut } = useAccount();
  const sync = useSyncStatus();
  return (
    <>
      <Section title="Account">
        <p className="prose-note">
          Signed in as {account.name} ({account.email}). {describeSync(sync)}
          {sync.lastSyncedAt ? `, last synced at ${formatClock(sync.lastSyncedAt)}` : ''}.
        </p>
        {isDemoAccount(account) && (
          <div className="banner">
            <span>
              This is the demo account on your local server, for trying the app. Running <code>npm run demo</code> puts its sample notes
              back as they were and keeps anything you added, but keep notes that matter in your own account: sign out, then sign in
              with Google.
            </span>
          </div>
        )}
        <div className="button-row">
          <button type="button" className="btn" disabled={sync.state === 'syncing'} onClick={() => void engine.sync()}>
            Sync now
          </button>
          <button type="button" className="btn" onClick={() => void signOut()}>
            Sign out
          </button>
        </div>
      </Section>
      <ProfileAvatarSection />
      <DriveStorageSection />
      <Section title="Danger zone">
        <div className="list">
          <Link className="row row--link row--danger" to="/settings/delete">
            <span className="row__icon">
              <Icon name="trash" size={18} />
            </span>
            <span className="row__body">
              <span className="row__title">Delete account</span>
              <span className="row__preview">Permanently erase your account and all synced notes</span>
            </span>
            <span className="row__chevron" aria-hidden="true">
              <Icon name="right" size={16} />
            </span>
          </Link>
        </div>
      </Section>
    </>
  );
}

/**
 * Reminders on this device, then the default for shared spaces, which each follows unless given its own, and each of
 * them, saying which follow it, opened from here to set its own.
 */
function NotificationSettings() {
  const { vaults, locked, accountId } = useCards();
  const toast = useToast();
  const fallback = useNotifyDefault();
  const shared = vaults.filter((v) => (v.members ?? 1) > 1 && !(v.hidden && locked.has(v.id)));
  const now = Date.now();
  const tz = deviceTimeZone();
  const pick = async (mode: NotifyMode) => {
    const was = fallback;
    setNotifyDefaultLocal(accountId, mode);
    try {
      await updateNotifyDefault(mode);
    } catch {
      setNotifyDefaultLocal(accountId, was);
      toast('Connect to the internet to change the default.');
    }
  };
  return (
    <>
      <RemindersSection />
      <Section title="Shared spaces">
        <Choice label="Notify me of" options={NOTIFY_MODES} value={fallback} onPick={(mode: NotifyMode) => void pick(mode)} />
        <p className="prose-note">The default for every shared space. A space can have its own instead, from its settings.</p>
        {shared.length ? (
          <div className="list notify-spaces-list">
            {shared.map((v) => {
              const display = resolveLockedDisplay(v, locked.has(v.id));
              return (
                <Link key={v.id} className="row row--link" to={`/vault/${encodeURIComponent(v.id)}`}>
                  <span className="row__icon">
                    <Icon name="comment" size={18} />
                  </span>
                  <span className="row__body">
                    <span className="row__title">{display.name}</span>
                    <span className="row__preview">
                      {v.notify?.mode ? 'Its own: ' : 'Default: '}
                      {describeNotify(effectiveNotify(v.notify, fallback), now, tz)}
                    </span>
                  </span>
                  <span className="row__chevron" aria-hidden="true">
                    <Icon name="right" size={16} />
                  </span>
                </Link>
              );
            })}
          </div>
        ) : (
          <p className="prose-note">No shared spaces yet. Their messages and replies notify you here once you have some.</p>
        )}
      </Section>
    </>
  );
}

function ChatPrivacySection() {
  const toast = useToast();
  const [privacy, setPrivacy] = useState<{ shareOnline: boolean; shareRead: boolean } | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    let alive = true;
    fetchChatPrivacy()
      .then((res) => {
        if (alive) setPrivacy(res);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);

  const toggle = async (key: 'shareOnline' | 'shareRead', value: boolean) => {
    const prev = privacy ?? { shareOnline: true, shareRead: true };
    setPrivacy({ ...prev, [key]: value });
    setSaving(true);
    try {
      const updated = await updateChatPrivacy({ [key]: value });
      setPrivacy(updated);
    } catch {
      setPrivacy(prev);
      toast('Connect to the internet to change chat privacy.');
    } finally {
      setSaving(false);
    }
  };

  const shareOnline = privacy?.shareOnline ?? true;
  const shareRead = privacy?.shareRead ?? true;

  return (
    <Section title="Shared spaces activity">
      <div className="setting-toggles">
        <SettingToggle
          label="Share online status"
          note="Show when you’re online or last seen in shared spaces. Turning this off also hides others’ online status from you."
          checked={shareOnline}
          disabled={saving || !privacy}
          onChange={(on) => void toggle('shareOnline', on)}
        />
        <SettingToggle
          label="Share read status"
          note="Show double checks (✓✓) when you’ve read messages in shared spaces. Turning this off also hides whether others have read your messages."
          checked={shareRead}
          disabled={saving || !privacy}
          onChange={(on) => void toggle('shareRead', on)}
        />
      </div>
    </Section>
  );
}

function DiagnosticsSection() {
  const enabled = useTelemetryEnabled();
  return (
    <Section title="Anonymous usage & crash reports">
      <div className="setting-toggles">
        <SettingToggle
          label="Share anonymous diagnostics"
          note="Counts pages visited, features used, and scrubbed crash errors on this device so we can fix bugs and improve the app. Never includes your notes, titles, search words, space names, or personal data."
          checked={enabled}
          onChange={setTelemetryEnabled}
        />
      </div>
    </Section>
  );
}

function FeaturesSettings() {
  const state = useFeatures();
  const toast = useToast();
  const [saving, setSaving] = useState(false);

  const activeGoals = activeGoalsFromResolved(state.resolved);

  const toggleGoal = async (goalId: UsageGoalId) => {
    setSaving(true);
    try {
      let nextGoals: UsageGoalId[];
      if (goalId === 'simple') {
        nextGoals = ['simple'];
      } else {
        const current = activeGoals.filter((g) => g !== 'simple');
        nextGoals = current.includes(goalId) ? current.filter((g) => g !== goalId) : [...current, goalId];
        if (nextGoals.length === 0) nextGoals = ['simple'];
      }
      const nextOverrides = overridesFromGoals(nextGoals);
      await saveFeaturePreferences({ goals: nextGoals, overrides: nextOverrides });
    } catch {
      toast('Could not save feature preferences.');
    } finally {
      setSaving(false);
    }
  };

  const toggleFeature = async (key: UserFeatureKey, enabled: boolean) => {
    setSaving(true);
    try {
      const nextResolved = { ...state.resolved, [key]: enabled };
      await saveFeaturePreferences({ overrides: { [key]: enabled }, goals: activeGoalsFromResolved(nextResolved) });
    } catch {
      toast('Could not save feature preference.');
    } finally {
      setSaving(false);
    }
  };

  const userFeatures = FEATURE_META.filter((m) => m.userToggleable);

  return (
    <>
      <Section title="What do you mainly use Notes for?">
        <p className="prose-note">
          Core basics always stay on. Pick your main uses below to toggle specialized tools together.
        </p>
        <div className="button-row" role="group" aria-label="Main usage goals" style={{ flexWrap: 'wrap', gap: 8 }}>
          {USAGE_GOALS.map((goal) => {
            const active = activeGoals.includes(goal.id);
            return (
              <button
                key={goal.id}
                type="button"
                className={`btn${active ? ' btn--primary' : ''}`}
                aria-pressed={active}
                disabled={saving}
                title={goal.hint}
                onClick={() => void toggleGoal(goal.id)}
              >
                {goal.label}
              </button>
            );
          })}
        </div>
      </Section>

      <Section title="Specialized features">
        <p className="prose-note">
          Hiding a feature only removes it from menus and sidebars — your notes and spaces stay intact.
        </p>
        <div className="stack">
          {userFeatures.map((meta) => {
            const key = meta.key as UserFeatureKey;
            const adminDisabled = !state.serverAllowed[key];
            const on = state.resolved[key];
            return (
              <div key={key} className="feature-row" style={{ paddingBottom: 12, borderBottom: '1px solid var(--border)' }}>
                <Choice
                  label={meta.title}
                  options={{ on: 'On', off: 'Off' }}
                  value={on ? 'on' : 'off'}
                  onPick={(v) => {
                    if (adminDisabled || saving) return;
                    void toggleFeature(key, v === 'on');
                  }}
                />
                <p className="prose-note" style={{ marginTop: 4 }}>
                  {meta.description}
                  {adminDisabled ? ' (Currently turned off by the app administrator.)' : ''}
                </p>
              </div>
            );
          })}
        </div>
      </Section>
    </>
  );
}

function AiAppsLinkSection() {
  const { vaults, locked } = useCards();
  const candidates = useMemo(() => aiSessionListVaults(vaults, locked), [vaults, locked]);
  const sessions = useAiSessions(candidates);
  const openCount = countAiOpenSpaces(vaults, locked);
  const summary =
    sessions.length > 0
      ? `${count(sessions.length, 'active temporary session')} · Manage AI apps and space access`
      : openCount > 0
        ? `Connect Claude, ChatGPT or other AI apps · ${count(openCount, 'space')} open`
        : 'Connect Claude, ChatGPT or other AI apps';
  return (
    <Section title="AI apps">
      <div className="list">
        <Link className="row row--link" to="/settings/ai">
          <span className="row__icon">
            <Icon name="sparkle" size={18} />
          </span>
          <span className="row__body">
            <span className="row__title">AI apps</span>
            <span className="row__preview">{summary}</span>
          </span>
          <span className="row__chevron" aria-hidden="true">
            <Icon name="right" size={16} />
          </span>
        </Link>
      </div>
    </Section>
  );
}

function PrivacySettings() {
  const { vaults } = useCards();
  const privateSpacesOn = useFeature('private_spaces');
  const aiMcpOn = useFeature('ai_mcp');
  const hasPrivate = vaults.some((v) => v.lock === 'pin' || !!v.encryption);
  const hasHidden = vaults.some((v) => v.hidden);
  return (
    <>
      <ChatPrivacySection />
      {(privateSpacesOn || hasPrivate) && <PrivacyDeviceSection />}
      <DiagnosticsSection />
      {(privateSpacesOn || hasHidden) && (
        <Section title="Hidden spaces">
          <p className="prose-note">A hidden space stays out of the app until its PIN is entered.</p>
          <div className="button-row">
            <Link className="btn" to="/vaults/hidden">
              Open a hidden space
            </Link>
          </div>
        </Section>
      )}
      {aiMcpOn && <AiAppsLinkSection />}
      <Section title="Settings history">
        <p className="prose-note">What was changed in settings, by you, by others in shared spaces and by AI apps, with a way to change most of it back.</p>
        <div className="button-row">
          <Link className="btn" to="/history?settings=1">
            See settings history
          </Link>
        </div>
      </Section>
    </>
  );
}

/** Downloads `data` as a file named `name`. */
function download(data: BlobPart, name: string, type: string) {
  const url = URL.createObjectURL(new Blob([data], { type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** Every card the account can read, as a zip of Markdown files. */
function useExportMarkdown() {
  const { index } = useCards();
  const today = useToday();
  const toast = useToast();
  return () => {
    const files = markdownFiles(index);
    download(zipMarkdown(files) as BlobPart, `notes-markdown-${today}.zip`, 'application/zip');
    toast(`Exported ${count(files.length, 'card')} as Markdown`);
  };
}

function DeleteSettings() {
  return <DeleteAccountSection onExport={useExportMarkdown()} />;
}

type DataModal =
  | null
  | 'export-dialog'
  | 'telegram-connect'
  | 'notion-connect'
  | 'calendar-connect'
  | 'google-photos'
  | 'whatsapp-import'
  | 'notes-import'
  | 'photos-import'
  | 'telegram-import';

/** One clickable row inside the Connect & Import hub in Settings → Your data. */
function HubRow({
  icon,
  title,
  about,
  onClick,
}: {
  icon: IconName;
  title: string;
  about: string;
  onClick: () => void;
}) {
  return (
    <button type="button" className="row row--btn" onClick={onClick}>
      <span className="row__icon">
        <Icon name={icon} size={18} />
      </span>
      <span className="row__body">
        <span className="row__title">{title}</span>
        <span className="row__preview">{about}</span>
      </span>
      <span className="row__chevron" aria-hidden="true">
        <Icon name="right" size={16} />
      </span>
    </button>
  );
}

/** Storage, backups, live connections, one-time imports, and Google Drive for photos and files. */
function DataSettings() {
  const telegramOn = useFeature('telegram_sync');
  const integrationsOn = useFeature('integrations');
  const { repo, accountId } = useCards();
  const { latest, keyring } = useServices();
  const viewOnly = useViewOnly();
  const viewOnlyRef = useRef(viewOnly);
  viewOnlyRef.current = viewOnly;
  const today = useToday();
  const toast = useToast();
  const { search } = useLocation();
  const navigate = useNavigate();
  const tgStatus = useTelegramStatus(accountId);
  const [persisted, setPersisted] = useState<boolean | null>(null);
  const [modal, setModal] = useState<DataModal>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const clipperRef = useRef<HTMLAnchorElement>(null);
  const exportMarkdown = useExportMarkdown();

  useEffect(() => {
    // React 19 sanitizes `javascript:` in JSX `href`; set directly on the DOM anchor so drag-to-bookmarks works.
    if (clipperRef.current) {
      clipperRef.current.setAttribute('href', makeWebClipperBookmarklet(window.location.origin));
    }
  }, []);

  useEffect(() => {
    void navigator.storage?.persisted?.().then(setPersisted);
  }, []);

  // Handle OAuth return params from Notion or Google Photos so the user lands right back in the modal.
  useEffect(() => {
    const params = new URLSearchParams(search);
    const notionParam = params.get('notion');
    const gphotosParam = params.get('gphotos');
    const gcalParam = params.get('gcal');
    if (!notionParam && !gphotosParam && !gcalParam) return;
    if (notionParam === 'connected') {
      toast('Notion connected');
      setModal('notion-connect');
    } else if (notionParam === 'error') {
      toast('Notion connection did not finish. Try again.');
    }
    if (gphotosParam === 'connected') {
      toast('Google Photos connected');
      setModal('google-photos');
    } else if (gphotosParam === 'error') {
      toast('Google Photos connection did not finish. Try again.');
    }
    if (gcalParam === 'connected') {
      toast('Google Calendar connected');
      setModal('calendar-connect');
    } else if (gcalParam === 'error') {
      toast('Google Calendar connection did not finish. Try again.');
    }
    params.delete('notion');
    params.delete('gphotos');
    params.delete('gcal');
    const rest = params.toString();
    void navigate(`/settings/data${rest ? `?${rest}` : ''}`, { replace: true });
  }, [search, navigate, toast]);

  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, [repo]);

  const exportBackup = async () => {
    const startSnap = latest();
    const initialExcluded = new Set<string>(startSnap.locked);
    for (const v of startSnap.vaults) {
      if (v.withheld || (v.encryption && !keyring.key(v.id))) initialExcluded.add(v.id);
    }
    const { vaults: expVaults, cards } = await repo.exportAll(initialExcluded);
    if (!mountedRef.current) return;
    // Re-check live lock/key state after async export so a space locked mid-export is never written to disk.
    const liveSnap = latest();
    const liveExcluded = new Set<string>(liveSnap.locked);
    for (const v of [...expVaults, ...liveSnap.vaults]) {
      if (v.withheld || (v.encryption && !keyring.key(v.id))) liveExcluded.add(v.id);
    }
    const safeVaults = expVaults.filter((v) => !liveExcluded.has(v.id));
    const safeCards = cards.filter((c) => !liveExcluded.has(c.vaultId));
    const backup = makeBackup(safeVaults, safeCards);
    download(JSON.stringify(backup, null, 1), `notes-backup-${today}.json`, 'application/json');
    trackEvent('backup_exported');
    toast(`Backed up ${count(backup.cards.length, 'card')}${liveExcluded.size ? '. Locked spaces were left out' : ''}`);
  };

  const restore = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (viewOnlyRef.current) {
      toast(VIEW_ONLY_NOTE);
      return;
    }
    if (file.size > 100 * 1024 * 1024) {
      toast('That backup file is too large to restore in one pass (over 100 MB).');
      return;
    }
    try {
      const parsed = parseBackup(await file.text());
      if (!mountedRef.current) return;
      if (viewOnlyRef.current) {
        toast(VIEW_ONLY_NOTE);
        return;
      }
      const snap = latest();
      const { backup, skippedPrivate } = filterRestorableBackup(parsed, snap.vaults);
      const excluded = new Set<string>(snap.locked);
      for (const v of snap.vaults) {
        if (!canWriteIn(v, snap.locked) || (v.encryption && !keyring.key(v.id))) excluded.add(v.id);
      }
      const r = await repo.importBackup(backup, excluded);
      if (!mountedRef.current) return;
      const totalSkipped = r.skipped + skippedPrivate;
      const notes: string[] = [];
      if (excluded.size) notes.push('locked/read-only spaces skipped');
      if (skippedPrivate) notes.push(`${skippedPrivate} from deleted private spaces skipped`);
      toast(`Restored: ${r.added} added, ${r.updated} updated, ${totalSkipped} skipped${notes.length ? ` (${notes.join('; ')})` : ''}`);
    } catch (err) {
      if (mountedRef.current) toast(err instanceof Error ? err.message : 'That backup could not be restored.');
    }
  };

  const telegramSummary =
    tgStatus.kind === 'on'
      ? `Connected as ${tgStatus.name}${tgStatus.phone ? ` (+${tgStatus.phone})` : ''}. Choose chats to keep in sync.`
      : tgStatus.kind === 'starting'
        ? 'Connecting to Telegram…'
        : tgStatus.kind === 'problem'
          ? tgStatus.message
          : 'Live 2-way chat sync directly from this device (nothing goes through this app’s server).';

  return (
    <>
      <Section title="Storage">
        <p className="prose-note">
          {persisted === null && 'Checking how this browser stores your notes.'}
          {persisted === true && 'This browser has agreed to keep your notes when storage runs low.'}
          {persisted === false && 'This browser may clear your notes if storage runs low. Installing the app makes that less likely, and a backup protects you either way.'}
        </p>
      </Section>
      <Section title="Backup & export">
        <p className="prose-note">Download a local copy or export. Unlock a Screen-Locked space first to include it.</p>
        <div className="button-row">
          <button type="button" className="btn btn--primary" onClick={() => setModal('export-dialog')}>
            Rich export & calendar feed…
          </button>
          <button type="button" className="btn" onClick={() => void exportBackup()}>
            Download backup
          </button>
          <button type="button" className="btn" onClick={() => fileInput.current?.click()}>
            Restore from backup
          </button>
          <button type="button" className="btn" onClick={exportMarkdown}>
            Quick Markdown
          </button>
          <input ref={fileInput} type="file" accept="application/json,.json" hidden onChange={(e) => void restore(e)} />
        </div>
      </Section>
      <Section title="Quick capture & Web Clipper">
        <p className="prose-note">
          Drag “Clip to Notes” to your bookmarks bar to save webpages or quotes in one click.
        </p>
        <div className="button-row">
          <a
            ref={clipperRef}
            className="btn btn--primary"
            href="/capture"
            onClick={(e) => {
              e.preventDefault();
              toast('Drag this button onto your bookmarks bar to install the Web Clipper.');
            }}
          >
            Clip to Notes
          </a>
          <Link className="btn" to="/capture">
            Open Quick Capture
          </Link>
          <button
            type="button"
            className="btn"
            onClick={() => {
              void navigator.clipboard
                .writeText('notesapp://capture?title=Quick+Note&text=Hello&url=')
                .then(() => toast('Copied app deep-link template for Shortcuts & Raycast'))
                .catch(() => toast('Could not access clipboard.'));
            }}
          >
            Copy Shortcuts deep-link
          </button>
        </div>
      </Section>
      {(telegramOn || integrationsOn) && (
        <Section title="Connect & sync">
          <p className="prose-note">Stay connected to other apps to pull updates or pick photos directly.</p>
          <div className="list">
            {telegramOn && (
              <HubRow
                icon="comment"
                title="Telegram"
                about={telegramSummary}
                onClick={() => setModal('telegram-connect')}
              />
            )}
            {integrationsOn && (
              <>
                <HubRow
                  icon="sync"
                  title="Notion"
                  about="Connect via Notion OAuth or personal token to pull pages & databases and re-sync updates."
                  onClick={() => setModal('notion-connect')}
                />
                <HubRow
                  icon="calendar"
                  title="Google Calendar & .ics"
                  about="Sync Google Calendar or subscribe to any .ics / webcal:// feed straight into Calendar, Timeline, and Today."
                  onClick={() => setModal('calendar-connect')}
                />
                <HubRow
                  icon="image"
                  title="Google Photos"
                  about="Pick photos and videos directly from Google Photos with dates & GPS intact — no Takeout ZIP needed."
                  onClick={() => setModal('google-photos')}
                />
              </>
            )}
          </div>
        </Section>
      )}
      <Section title="Import from another app">
        <p className="prose-note">Bring in exports from chats, note apps, journals, and photo libraries. Re-importing WhatsApp, Telegram, Google Keep, Day One, or this app’s exports skips duplicates automatically.</p>
        <div className="list">
          <HubRow
            icon="comment"
            title="WhatsApp chat"
            about="Import an iOS or Android WhatsApp export (.zip or .txt) with photos, videos, voice notes, and chat layout."
            onClick={() => setModal('whatsapp-import')}
          />
          <HubRow
            icon="notes"
            title="Notes & journals"
            about="Notion ZIP, Google Keep Takeout, Obsidian, Bear, Day One JSON, or Markdown — including embedded images."
            onClick={() => setModal('notes-import')}
          />
          <HubRow
            icon="aperture"
            title="Photo library"
            about="Google Takeout ZIP, iCloud Photos export, or local folder — keeping dates, places, captions, and Live Photos."
            onClick={() => setModal('photos-import')}
          />
          <HubRow
            icon="download"
            title="Telegram export"
            about="Import a Telegram Desktop JSON export folder or result.json with full history and media."
            onClick={() => setModal('telegram-import')}
          />
        </div>
      </Section>
      <PhotosSection />
      {modal && (
        <Suspense fallback={null}>
          {modal === 'export-dialog' && <ExportDialog onClose={() => setModal(null)} />}
          {modal === 'telegram-connect' && <TelegramConnect onClose={() => setModal(null)} />}
          {modal === 'notion-connect' && <NotionConnect onClose={() => setModal(null)} />}
          {modal === 'calendar-connect' && <CalendarConnect onClose={() => setModal(null)} />}
          {modal === 'google-photos' && <GooglePhotosPicker onClose={() => setModal(null)} />}
          {modal === 'whatsapp-import' && <WhatsAppImport onClose={() => setModal(null)} />}
          {modal === 'notes-import' && <NotesImport onClose={() => setModal(null)} />}
          {modal === 'photos-import' && <PhotoLibraryImport onClose={() => setModal(null)} />}
          {modal === 'telegram-import' && <TelegramImport onClose={() => setModal(null)} />}
        </Suspense>
      )}
    </>
  );
}
