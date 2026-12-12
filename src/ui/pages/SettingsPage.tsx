import { lazy, Suspense, useEffect, useRef, useState, type ChangeEvent, type ReactNode } from 'react';
import { Link, Navigate, useLocation, useParams } from 'react-router';
import { count } from '../../domain/plural';
import { formatClock } from '../../domain/dates';
import { makeBackup, markdownFiles, parseBackup, zipMarkdown } from '../../domain/backup';
import { filesFromZip, IMPORT_LIMIT, IMPORTABLE, readImport, type TextFile } from '../../domain/importNotes';
import { isDemoAccount } from '../../auth/account';
import { useAccount } from '../../auth/AuthContext';
import { useCards, useSyncStatus, useToday } from '../../state/CardsContext';
import { deviceTimeZone, describeNotify, effectiveNotify, NOTIFY_MODES, type NotifyMode } from '../../domain/notifications';
import { setNotifyDefaultLocal, useNotifyDefault } from '../../state/notifyDefault';
import { fetchChatPrivacy, updateAccountAvatar, updateChatPrivacy, updateNotifyDefault } from '../../sync/http';
import { Avatar } from '../Avatar';
import { describeSync } from '../../sync/engine';
import { Page, Section } from '../components';
import { AccountSwitcher } from '../AccountBadge';
import { ClipboardSection } from '../ClipboardSection';
import { LocationSection } from '../LocationSection';
import { Choice, LookSection, PrivacyDeviceSection } from '../DisplaySection';
import { Icon, type IconName } from '../Icon';
import { NotHere } from '../NotHere';
import { RemindersSection } from '../RemindersSection';
import { useReportsSummary } from '../../state/reports';
import { useToast } from '../Toast';
import { useSaveEntries } from '../useSaveEntry';
import { useUndo } from '../useUndo';
const AiAppsSection = lazy(() => import('./ai').then((m) => ({ default: m.AiAppsSection })));
import { DriveStorageSection, PhotosSection } from './photosSettings';
import { DeleteAccountSection } from '../DeleteAccountSection';
import { useTelegramStatus } from '../../telegram/status';

const PhotoLibraryImport = lazy(() => import('../PhotoLibraryImport').then((m) => ({ default: m.PhotoLibraryImport })));
const StickersSettingsSection = lazy(() => import('../StickersSettingsSection').then((m) => ({ default: m.StickersSettingsSection })));
const TelegramConnect = lazy(() => import('../TelegramConnect').then((m) => ({ default: m.TelegramConnect })));
const TelegramImport = lazy(() => import('../TelegramImport').then((m) => ({ default: m.TelegramImport })));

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

const GROUPS: readonly Group[] = [
  { to: '/settings/account', icon: 'settings', title: 'Account and sync', about: 'Profile photo, sync now, storage, sign out' },
  { to: '/vaults', icon: 'vault', title: 'Spaces and folders', about: 'Who can see a note, locks, people; the folder tabs and their order' },
  { to: '/tags', icon: 'tag', title: 'Tags', about: 'Groups, colors and pinned tags' },
  { to: '/settings/notifications', icon: 'bell', title: 'Notifications', about: 'Reminders on this device, and each shared space' },
  { to: '/settings/appearance', icon: 'image', title: 'Appearance', about: 'Theme, text size, previews, photo stacks, map, calendar' },
  { to: '/settings/writing', icon: 'edit', title: 'Writing', about: 'Copy as, paste as, location' },
  { to: '/settings/stickers', icon: 'sticker', title: 'Stickers', about: 'Make stickers from photos, manage saved favorites' },
  { to: '/settings/privacy', icon: 'lock', title: 'Privacy and security', about: 'Online & read status, locks, hidden spaces, AI apps' },
  { to: '/settings/data', icon: 'archive', title: 'Your data', about: 'Backup, restore, export, import, Google Drive' },
];

/** The groups of settings, as rows to their pages, then help and feedback, with Delete account apart at the end. */
function SettingsGroups() {
  const { unread } = useReportsSummary();
  return (
    <>
      <div className="list settings-groups">
        {GROUPS.map((g) => (
          <Link key={g.to} className="row row--link" to={g.to}>
            <span className="row__icon">
              <Icon name={g.icon} size={18} />
            </span>
            <span className="row__body">
              <span className="row__title">{g.title}</span>
              <span className="row__preview">{g.about}</span>
            </span>
          </Link>
        ))}
      </div>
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
        </Link>
        <Link className="row row--link row--danger" to="/settings/delete">
          <span className="row__icon">
            <Icon name="trash" size={18} />
          </span>
          <span className="row__body">
            <span className="row__title">Delete account</span>
          </span>
        </Link>
      </div>
    </>
  );
}

const GROUP_PAGES: Record<string, { title: string; body: () => ReactNode }> = {
  account: { title: 'Account and sync', body: () => <AccountSettings /> },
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
  privacy: { title: 'Privacy and security', body: () => <PrivacySettings /> },
  data: { title: 'Your data', body: () => <DataSettings /> },
  delete: { title: 'Delete account', body: () => <DeleteSettings /> },
};

/** One group of settings, at `/settings/<group>`. */
export function SettingsGroupPage() {
  const { group = '' } = useParams();
  const page = GROUP_PAGES[group];
  if (!page) {
    return (
      <Page title="Not found" viewOnly={false}>
        <NotHere thing="setting" away={{ to: '/settings', label: 'See all settings' }} />
      </Page>
    );
  }
  return (
    <Page title={page.title} up="/settings" viewOnly={false}>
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
      <ProfileAvatarSection />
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
      <DriveStorageSection />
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
          <div className="list">
            {shared.map((v) => (
              <Link key={v.id} className="row row--link" to={`/vault/${encodeURIComponent(v.id)}`}>
                <span className="row__icon">
                  <Icon name="comment" size={18} />
                </span>
                <span className="row__body">
                  <span className="row__title">{v.name}</span>
                  <span className="row__preview">
                    {v.notify?.mode ? 'Its own: ' : 'Default: '}
                    {describeNotify(effectiveNotify(v.notify, fallback), now, tz)}
                  </span>
                </span>
              </Link>
            ))}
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
        <label className="setting-toggle">
          <input
            type="checkbox"
            checked={shareOnline}
            disabled={saving || !privacy}
            onChange={(e) => void toggle('shareOnline', e.target.checked)}
          />
          <span>
            <strong>Share online status</strong>
            <span className="prose-note">
              Show when you’re online or last seen in shared spaces. Turning this off also hides others’ online status from you.
            </span>
          </span>
        </label>
        <label className="setting-toggle">
          <input
            type="checkbox"
            checked={shareRead}
            disabled={saving || !privacy}
            onChange={(e) => void toggle('shareRead', e.target.checked)}
          />
          <span>
            <strong>Share read status</strong>
            <span className="prose-note">
              Show double checks (✓✓) when you’ve read messages in shared spaces. Turning this off also hides whether others have read your messages.
            </span>
          </span>
        </label>
      </div>
    </Section>
  );
}

function PrivacySettings() {
  return (
    <>
      <ChatPrivacySection />
      <PrivacyDeviceSection />
      <Section title="Hidden spaces">
        <p className="prose-note">A hidden space stays out of the app until its PIN is entered.</p>
        <div className="button-row">
          <Link className="btn" to="/vaults/hidden">
            Open a hidden space
          </Link>
        </div>
      </Section>
      <Suspense fallback={null}>
        <AiAppsSection />
      </Suspense>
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

/** Storage, backups, export, import, and Google Drive for photos and files. */
/** Telegram live: this device signed in to the person's Telegram, keeping the chats they link up to date. */
function TelegramSection() {
  const { accountId } = useCards();
  const status = useTelegramStatus(accountId);
  const [open, setOpen] = useState(false);
  return (
    <Section title="Telegram">
      <p className="prose-note">
        {status.kind === 'on'
          ? `Connected as ${status.name}${status.phone ? ` (+${status.phone})` : ''}. Linked chats are kept up to date while the app is open.`
          : status.kind === 'starting'
            ? 'Connecting to Telegram…'
            : status.kind === 'problem'
              ? status.message
              : 'Connect your Telegram account to bring in your chats with people and groups, with their whole history, and keep them up to date as messages come in. This device talks to Telegram itself; nothing goes through this app’s server.'}
      </p>
      <div className="button-row">
        <button type="button" className={status.kind === 'on' ? 'btn' : 'btn btn--primary'} onClick={() => setOpen(true)}>
          {status.kind === 'on' || status.kind === 'starting' ? 'Choose chats' : 'Connect Telegram'}
        </button>
      </div>
      {open && (
        <Suspense fallback={null}>
          <TelegramConnect onClose={() => setOpen(false)} />
        </Suspense>
      )}
    </Section>
  );
}

function DataSettings() {
  const { index, repo, locked } = useCards();
  const today = useToday();
  const toast = useToast();
  const [persisted, setPersisted] = useState<boolean | null>(null);
  const [importingPhotos, setImportingPhotos] = useState(false);
  const [importingTelegram, setImportingTelegram] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const importInput = useRef<HTMLInputElement>(null);
  const { saveEntries } = useSaveEntries();
  const { undoButton } = useUndo();
  const exportMarkdown = useExportMarkdown();

  useEffect(() => {
    void navigator.storage?.persisted?.().then(setPersisted);
  }, []);

  const exportBackup = async () => {
    const { vaults, cards } = await repo.exportAll(locked);
    download(JSON.stringify(makeBackup(vaults, cards), null, 1), `notes-backup-${today}.json`, 'application/json');
    toast(`Backed up ${count(cards.length, 'card')}${locked.size ? '. Locked spaces were left out' : ''}`);
  };

  const restore = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      const r = await repo.importBackup(parseBackup(await file.text()));
      toast(`Restored: ${r.added} added, ${r.updated} updated, ${r.skipped} already current`);
    } catch (err) {
      toast(err instanceof Error ? err.message : 'That backup could not be restored.');
    }
  };

  const importFiles = async (e: ChangeEvent<HTMLInputElement>) => {
    const picked = [...(e.target.files ?? [])];
    e.target.value = '';
    if (!picked.length) return;
    try {
      const files: TextFile[] = [];
      for (const file of picked) {
        if (/\.zip$/i.test(file.name)) files.push(...filesFromZip(new Uint8Array(await file.arrayBuffer())));
        else if (IMPORTABLE.test(file.name)) files.push({ path: file.name, text: await file.text(), modified: file.lastModified || undefined });
      }
      if (!files.length) return toast('No Markdown or text files to import there');
      if (files.length > IMPORT_LIMIT) return toast(`That's ${files.length} files; import up to ${IMPORT_LIMIT} at a time`);
      const plan = readImport(files, index, repo.newId);
      const left = [plan.already && `${plan.already} already here`, plan.skipped && `${plan.skipped} skipped`].filter(Boolean).join(', ');
      if (!plan.entries.length) return toast(`Nothing new to import${left ? ` (${left})` : ''}`);
      const { saved, action } = await saveEntries(plan.entries, { writtenHere: false });
      if (!saved) return;
      toast(`Imported ${count(saved, 'entry', 'entries')}${left ? `; ${left}` : ''}`, action ? { action: undoButton(action) } : undefined);
    } catch (err) {
      console.error('Import failed', err);
      toast('Those files could not be imported.');
    }
  };

  return (
    <>
      <Section title="Storage">
        <p className="prose-note">
          {persisted === null && 'Checking how this browser stores your notes.'}
          {persisted === true && 'This browser has agreed to keep your notes when storage runs low.'}
          {persisted === false && 'This browser may clear your notes if storage runs low. Installing the app makes that less likely, and a backup protects you either way.'}
        </p>
      </Section>
      <Section title="Backup">
        <p className="prose-note">Your notes sync to your account. A backup is an extra copy you control. Unlock a private space first to include it.</p>
        <div className="button-row">
          <button type="button" className="btn btn--primary" onClick={() => void exportBackup()}>
            Download backup
          </button>
          <button type="button" className="btn" onClick={() => fileInput.current?.click()}>
            Restore from backup
          </button>
          <button type="button" className="btn" onClick={exportMarkdown}>
            Export as Markdown
          </button>
          <input ref={fileInput} type="file" accept="application/json,.json" hidden onChange={(e) => void restore(e)} />
        </div>
      </Section>
      <TelegramSection />
      <Section title="Import">
        <p className="prose-note">
          Bring in notes from Markdown or text files, or a zip of them, like a folder from Obsidian or Bear, or this app's Markdown export. Import a photo library from a Google Takeout ZIP, an iCloud Photos export, or a local folder — keeping dates taken, places, captions, favorites and Live Photos. Or bring in Telegram chats, with their whole history, from Telegram Desktop's export.
        </p>
        <div className="button-row">
          <button type="button" className="btn" onClick={() => importInput.current?.click()}>
            Import Markdown
          </button>
          <button type="button" className="btn" onClick={() => setImportingPhotos(true)}>
            Import photo library
          </button>
          <button type="button" className="btn" onClick={() => setImportingTelegram(true)}>
            Import from Telegram
          </button>
          <input ref={importInput} type="file" multiple accept=".md,.markdown,.mdown,.txt,.zip,text/markdown,text/plain,application/zip" hidden onChange={(e) => void importFiles(e)} />
        </div>
        {importingPhotos && (
          <Suspense fallback={null}>
            <PhotoLibraryImport onClose={() => setImportingPhotos(false)} />
          </Suspense>
        )}
        {importingTelegram && (
          <Suspense fallback={null}>
            <TelegramImport onClose={() => setImportingTelegram(false)} />
          </Suspense>
        )}
      </Section>
      <PhotosSection />
    </>
  );
}
