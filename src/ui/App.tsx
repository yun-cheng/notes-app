import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { useBubbleWordsCopy } from './bubbleWords';
import { useNoBrowserMenu } from './browserMenu';
import { Navigate, Outlet, Route, Routes, useLocation, useNavigate } from 'react-router';
import { registerSW } from 'virtual:pwa-register';
import { AuthGate, useAccount } from '../auth/AuthContext';
import { resolveLockedDisplay } from '../domain/lockedDisplay';
import { missingFromFilter } from '../domain/stream';
import { useCardsSelect, useServices, useSyncStatus } from '../state/CardsContext';
import { LockedVault } from './LockedVault';
import { useQuickNotes } from './quickNotes';
import { useAutoArchive } from './autoArchive';
import { useNotionAutoSync } from './useNotionAutoSync';
import { useCalendarAutoSync } from './useCalendarAutoSync';
import { useTelegramLive } from './useTelegramLive';
import { flushActiveTelegramStorage } from '../telegram/status';
import { useTabTitle } from './tabTitle';
import { Page, useNewNote } from './components';
import { Icon } from './Icon';
import { JournalPage, OldNoteRedirect } from './pages/journal';
import { FilterPanel, useFilterPath, useJournalFilter } from './FilterPanel';
import { NotHere } from './NotHere';
import { SidebarAccount } from './AccountBadge';
import { journalPath, type SheetState } from './paths';
import { BackStack } from './backStack';
import { isMac, MOD, ShortcutsDialog } from './Shortcuts';
import { setSidebarHidden, toggleSidebar, useSidebarHidden } from './sidebarState';
import { CrashScreen } from './CrashScreen';
import { ReportHost } from './ReportDialog';
import { reportHere } from './reportHere';
import { note, plainPage } from '../state/trail';
import { trackEvent } from '../state/telemetry';
import { ToastProvider, useToast } from './Toast';
import { useUndo } from './useUndo';
import { useDriveAutoBackup } from './useDriveAutoBackup';
import { CallProvider, useCalls } from '../state/CallContext';
import { SpaceFocusLock } from './spaceFocusLock';

const CallOverlay = lazy(() => import('./CallOverlay'));
const CommandPalette = lazy(() => import('./CommandPalette').then((m) => ({ default: m.CommandPalette })));
const EntrySheet = lazy(() => import('./EntrySheet').then((m) => ({ default: m.EntrySheet })));
const PairPage = lazy(() => import('../auth/PairPage').then((m) => ({ default: m.PairPage })));
const ConnectPage = lazy(() => import('./pages/ai').then((m) => ({ default: m.ConnectPage })));
const PublicPage = lazy(() => import('./pages/public').then((m) => ({ default: m.PublicPage })));
const GuestCallPage = lazy(() => import('./pages/guestCall').then((m) => ({ default: m.GuestCallPage })));
const CardPage = lazy(() => import('./pages/cards').then((m) => ({ default: m.CardPage })));
const DayPage = lazy(() => import('./pages/cards').then((m) => ({ default: m.DayPage })));
const ChangesPage = lazy(() => import('./pages/changes').then((m) => ({ default: m.ChangesPage })));
const HistoryPage = lazy(() => import('./pages/history').then((m) => ({ default: m.HistoryPage })));
const SettingsPage = lazy(() => import('./pages/SettingsPage').then((m) => ({ default: m.SettingsPage })));
const SettingsGroupPage = lazy(() => import('./pages/SettingsPage').then((m) => ({ default: m.SettingsGroupPage })));
const VaultsPage = lazy(() => import('./pages/vaults').then((m) => ({ default: m.VaultsPage })));
const VaultPage = lazy(() => import('./pages/vaults').then((m) => ({ default: m.VaultPage })));
const NewSpacePage = lazy(() => import('./pages/vaults').then((m) => ({ default: m.NewSpacePage })));
const HiddenSpacePage = lazy(() => import('./pages/vaults').then((m) => ({ default: m.HiddenSpacePage })));
const SpacesListPage = lazy(() => import('./pages/vaults').then((m) => ({ default: m.SpacesListPage })));
const FoldersPage = lazy(() => import('./pages/folders').then((m) => ({ default: m.FoldersPage })));
const FolderPage = lazy(() => import('./pages/folders').then((m) => ({ default: m.FolderPage })));
const TagsPage = lazy(() => import('./pages/tags').then((m) => ({ default: m.TagsPage })));
const TrashPage = lazy(() => import('./pages/trash').then((m) => ({ default: m.TrashPage })));
const SearchPage = lazy(() => import('./pages/views').then((m) => ({ default: m.SearchPage })));
const CalendarPage = lazy(() => import('./pages/calendar').then((m) => ({ default: m.CalendarPage })));
const TimelinePage = lazy(() => import('./pages/timeline').then((m) => ({ default: m.TimelinePage })));
const FilesPage = lazy(() => import('./pages/library').then((m) => ({ default: m.FilesPage })));
const LinksPage = lazy(() => import('./pages/library').then((m) => ({ default: m.LinksPage })));
const PhotosPage = lazy(() => import('./pages/photos').then((m) => ({ default: m.PhotosPage })));
const MapPage = lazy(() => import('./pages/map').then((m) => ({ default: m.MapPage })));
const FeedbackPage = lazy(() => import('./pages/feedback').then((m) => ({ default: m.FeedbackPage })));
const ReportPage = lazy(() => import('./pages/feedback').then((m) => ({ default: m.ReportPage })));
const AdminHealthPage = lazy(() => import('./pages/admin').then((m) => ({ default: m.AdminHealthPage })));
const JoinPage = lazy(() => import('./pages/join').then((m) => ({ default: m.JoinPage })));
const CapturePage = lazy(() => import('./CapturePage').then((m) => ({ default: m.CapturePage })));

/** How often an open app looks for a new version of itself. */
const UPDATE_EVERY_MS = 30 * 60 * 1000;

function Sidebar({ onCommands }: { onCommands: () => void }) {
  const newNote = useNewNote();
  return (
    <aside className="sidebar">
      <div className="sidebar__top">
        <div className="sidebar__brand">Notes</div>
        <button type="button" className="icon-btn sidebar__hide" aria-label="Hide sidebar" title={`Hide sidebar (${MOD}\\)`} onClick={() => setSidebarHidden(true)}>
          <Icon name="sidebar" size={18} />
        </button>
      </div>
      <button type="button" className="btn btn--primary sidebar__new" onClick={() => void newNote()}>
        New note
      </button>
      <button type="button" className="nav-item sidebar__commands" onClick={onCommands}>
        <Icon name="search" />
        <span>Search</span>
        <kbd>{isMac ? '⌘K' : 'Ctrl K'}</kbd>
      </button>
      <FilterPanel />
      <SidebarAccount />
    </aside>
  );
}

function SessionBanner() {
  const { state } = useSyncStatus();
  const { signOut } = useAccount();
  if (state !== 'expired') return null;
  return (
    <div className="banner" role="alert">
      <span>Your session ended. Your notes are safe here, but they won't sync until you sign in again.</span>
      <button type="button" className="btn" onClick={() => void signOut()}>
        Sign in again
      </button>
    </div>
  );
}

function Layout() {
  useQuickNotes();
  useAutoArchive();
  useTelegramLive();
  useNotionAutoSync();
  useCalendarAutoSync();
  useDriveAutoBackup();
  useTabTitle();
  const toast = useToast();
  const { locks } = useServices();
  const [commands, setCommands] = useState(false);
  const [shortcuts, setShortcuts] = useState(false);
  const sidebarHidden = useSidebarHidden();
  const undoing = useUndo();
  const undo = useRef(undoing);
  undo.current = undoing;

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const key = e.key.toLowerCase();
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && key === 'k') {
        e.preventDefault();
        setCommands((open) => !open);
        return;
      }
      // Cmd+Shift+L / Ctrl+Shift+L locks all unlocked private spaces immediately from anywhere.
      if ((e.metaKey || e.ctrlKey) && e.shiftKey && !e.altKey && key === 'l') {
        e.preventDefault();
        locks.lockAll();
        return;
      }
      // Hides or shows a computer's sidebar, from anywhere, typing included, as other apps do.
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key === '\\' && window.matchMedia('(min-width: 860px)').matches) {
        e.preventDefault();
        toggleSidebar();
        return;
      }
      const typing = e.target instanceof HTMLElement && e.target.closest('input, textarea, select, [contenteditable="true"]');
      // Undo and redo for the whole app. A text box keeps its own, for what is typed in it.
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !typing && !e.defaultPrevented) {
        const redo = (key === 'z' && e.shiftKey) || (!isMac && key === 'y' && !e.shiftKey);
        if (redo || (key === 'z' && !e.shiftKey)) {
          e.preventDefault();
          void (redo ? undo.current.redo() : undo.current.undo());
          return;
        }
      }
      // `!` reports what's on screen, over anything that's open.
      if (e.key === '!' && !typing && !e.defaultPrevented && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault();
        reportHere('bug');
        return;
      }
      // `/` opens it too, and `?` the list of shortcuts, when they aren't being typed into something.
      if (typing || e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || document.querySelector('.dialog-backdrop')) return;
      if (e.key === '/' || e.key === '?') {
        e.preventDefault();
        if (e.key === '/') setCommands(true);
        else setShortcuts(true);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [locks]);

  useEffect(() => {
    const onFailure = (e: PromiseRejectionEvent) => {
      console.error(e.reason);
      toast("Something couldn't be saved. Try again, and download a backup if it keeps happening.", { sticky: true, action: { label: 'Report', run: () => reportHere('bug') } });
    };
    window.addEventListener('unhandledrejection', onFailure);
    return () => window.removeEventListener('unhandledrejection', onFailure);
  }, [toast]);

  useEffect(() => {
    let active = true;
    let registered: ServiceWorkerRegistration | undefined;
    let pollTimer: number | undefined;
    let stopVisibility: (() => void) | undefined;
    // Reload takes the newest version in one go. One still downloading (a second deploy since the toast) is waited
    // for first: taking the one before it reloaded onto that and asked again, and its start threw out the newer one's
    // copy of the app, so the next Reload could fail to open the page at all. With nothing left waiting (another tab
    // took it), a plain reload.
    const reload = async () => {
      // Flush any buffered @mtcute IndexedDB state (e.g. dc_main) before the service worker reloads the page.
      await Promise.race([flushActiveTelegramStorage(), new Promise<void>((done) => window.setTimeout(done, 1_500))]);
      const installing = registered?.installing;
      if (installing) {
        await new Promise<void>((done) => {
          let finished = false;
          const finish = () => {
            if (finished) return;
            finished = true;
            window.clearTimeout(timer);
            installing.removeEventListener('statechange', settled);
            done();
          };
          const settled = () => {
            if (installing.state !== 'installing') finish();
          };
          const timer = window.setTimeout(finish, 15_000);
          installing.addEventListener('statechange', settled);
          settled();
        });
      }
      const waiting = registered?.waiting;
      if (waiting) {
        let reloaded = false;
        const doReload = () => {
          if (reloaded) return;
          reloaded = true;
          location.reload();
        };
        navigator.serviceWorker?.addEventListener('controllerchange', doReload, { once: true });
        waiting.postMessage({ type: 'SKIP_WAITING' });
        window.setTimeout(doReload, 3_000);
      } else {
        location.reload();
      }
    };
    registerSW({
      onNeedRefresh: () => active && toast('A new version is ready', { sticky: true, action: { label: 'Reload', run: () => void reload() } }),
      // The browser looks for a new version only when the app is opened, so an open tab or the installed app ran an
      // old one for days, fixes and all, never offering Reload. It looks every half hour, and on coming back to it.
      onRegisteredSW: (_url, registration) => {
        if (!active) return;
        registered = registration;
        if (!registration) return;
        const look = () => {
          if (document.visibilityState === 'visible' && navigator.onLine && !registration.installing) void registration.update().catch(() => undefined);
        };
        pollTimer = window.setInterval(look, UPDATE_EVERY_MS);
        document.addEventListener('visibilitychange', look);
        stopVisibility = () => document.removeEventListener('visibilitychange', look);
      },
    });
    return () => {
      active = false;
      if (pollTimer !== undefined) window.clearInterval(pollTimer);
      stopVisibility?.();
    };
  }, [toast]);

  return (
    <div className={`app${sidebarHidden ? ' is-sidebar-hidden' : ''}`}>
      {sidebarHidden ? (
        // At the top left, as other apps put it, out of the way of the title.
        <button type="button" className="icon-btn only-desktop app__show-sidebar" aria-label="Show sidebar" title={`Show sidebar (${MOD}\\)`} onClick={() => setSidebarHidden(false)}>
          <Icon name="sidebar" size={18} />
        </button>
      ) : (
        <Sidebar onCommands={() => setCommands(true)} />
      )}
      <main className="main">
        <SessionBanner />
        <Suspense fallback={null}>
          <PageOrNotHere />
        </Suspense>
      </main>
      {commands && (
        <Suspense fallback={null}>
          <CommandPalette onClose={() => setCommands(false)} onShortcuts={() => setShortcuts(true)} />
        </Suspense>
      )}
      {shortcuts && <ShortcutsDialog onClose={() => setShortcuts(false)} />}
      <ReportHost />
    </div>
  );
}

/**
 * The page, unless its filter names a vault or a tag this account doesn't have, as a link from another account
 * does, or the address left over from switching accounts. Then it says so instead of showing nothing, and the
 * journal box, which would write into that vault, isn't there.
 */
function PageOrNotHere() {
  const filter = useJournalFilter();
  const filterPath = useFilterPath();
  const location = useLocation();
  const navigate = useNavigate();
  const missing = useCardsSelect((v) =>
    missingFromFilter(filter, {
      vault: (id) => v.vaults.some((x) => x.id === id),
      card: (id) => v.index.byId.has(id) || v.index.lockedCards.has(id),
    }),
  );
  const activeVault = useCardsSelect((v) => (filter.vaultId ? v.vaults.find((x) => x.id === filter.vaultId) : undefined));
  const activeLocked = useCardsSelect((v) => (filter.vaultId ? v.locked.has(filter.vaultId) : false));
  // If a hidden space locks while open, leave it immediately so its name and URL don't linger on screen.
  useEffect(() => {
    if (activeLocked && activeVault?.hidden) {
      void navigate('/journal', { replace: true });
    }
  }, [activeLocked, activeVault?.hidden, navigate]);

  if (missing) {
    return (
      <Page title="Not found" viewOnly={false}>
        <NotHere thing={missing} away={{ to: filterPath({ ...filter, vaultId: undefined, tagId: undefined }), label: 'Show without it' }} />
      </Page>
    );
  }
  if (activeLocked && activeVault?.hidden) return null;
  // Gate all non-Journal space layouts (Calendar, Timeline, Photos, Map, Links, Files, Trash, History) behind the quiet unlock view.
  const isJournalRoute = location.pathname === '/journal' || location.pathname.startsWith('/journal/') || location.pathname === '/archive';
  if (activeLocked && activeVault && !isJournalRoute) {
    const display = resolveLockedDisplay(activeVault, true);
    return (
      <Page className="page--space" title={display.name} viewOnly={false}>
        <LockedVault vault={activeVault} />
      </Page>
    );
  }
  return <Outlet />;
}

/** Keeps the pages opened, for a report to say what came before it. */
function PageTrail() {
  const { pathname, search } = useLocation();
  useEffect(() => {
    note('page', plainPage(pathname, search));
    trackEvent('page_viewed', pathname);
  }, [pathname, search]);
  return null;
}

export function App() {
  useBubbleWordsCopy();
  useNoBrowserMenu();
  return (
    <ToastProvider>
      <PageTrail />
      <CrashScreen>
        <Suspense fallback={null}>
          <Routes>
            {/* Public card links and guest call links need no account, so they sit outside sign-in. */}
            <Route path="s/:token" element={<PublicPage />} />
            <Route path="call/:token" element={<GuestCallPage />} />
            <Route path="*" element={<SignedInApp />} />
          </Routes>
        </Suspense>
      </CrashScreen>
      {/* After the routes, so what a page opens registers before it looks. */}
      <BackStack />
    </ToastProvider>
  );
}

function CallOverlayHost() {
  const { currentCall, incomingCall, error } = useCalls();
  if (!currentCall && !incomingCall && !error) return null;
  return (
    <Suspense fallback={null}>
      <CallOverlay />
    </Suspense>
  );
}

function SignedInApp() {
  const location = useLocation();
  // A sheet opened from a page keeps that page underneath it.
  const background = (location.state as SheetState | null)?.background;
  return (
    <AuthGate>
      <CallProvider>
        <Routes location={background ?? location}>
          <Route path="oauth/authorize" element={<ConnectPage />} />
          <Route path="pair" element={<PairPage />} />
          <Route element={<Layout />}>
            <Route index element={<Navigate to="/journal" replace />} />
            <Route path="today" element={<Navigate to={journalPath({ status: 'today' })} replace />} />
            <Route path="upcoming" element={<Navigate to={journalPath({ status: 'upcoming' })} replace />} />
            <Route path="calendar" element={<CalendarPage />} />
            <Route path="timeline" element={<TimelinePage />} />
            <Route path="photos" element={<PhotosPage />} />
            <Route path="map" element={<MapPage />} />
            <Route path="links" element={<LinksPage />} />
            <Route path="files" element={<FilesPage />} />
            {/* Templates were a page of their own until they became a journal filter. */}
            <Route path="templates" element={<Navigate to={journalPath({ template: true })} replace />} />
            <Route path="journal" element={<JournalPage />}>
              <Route path=":id" element={<EntrySheet />} />
            </Route>
            <Route path="archive" element={<JournalPage />} />
            <Route path="trash" element={<TrashPage />} />
            <Route path="history" element={<ChangesPage />} />
            <Route path="notes/:id?" element={<OldNoteRedirect />} />
            <Route path="tags" element={<TagsPage />} />
            <Route path="vaults" element={<VaultsPage />} />
            <Route path="vault/:id" element={<VaultPage />} />
            <Route path="join/:token" element={<JoinPage />} />
            <Route path="vaults/new" element={<NewSpacePage />} />
            <Route path="vaults/hidden" element={<HiddenSpacePage />} />
            <Route path="vaults/spaces" element={<SpacesListPage />} />
            <Route path="folders" element={<FoldersPage />} />
            <Route path="folders/:id" element={<FolderPage />} />
            <Route path="search" element={<SearchPage />} />
            <Route path="capture" element={<CapturePage />} />
            <Route path="settings" element={<SettingsPage />} />
            <Route path="settings/:group" element={<SettingsGroupPage />} />
            <Route path="feedback" element={<FeedbackPage />} />
            <Route path="feedback/:id" element={<ReportPage />} />
            <Route path="admin" element={<AdminHealthPage />} />
            <Route path="card/:id" element={<CardPage />} />
            <Route path="card/:id/history" element={<HistoryPage />} />
            <Route path="day/:date" element={<DayPage />} />
            <Route path="*" element={<Navigate to="/journal" replace />} />
          </Route>
        </Routes>
        {background && (
          <Routes>
            <Route path="journal/:id" element={<EntrySheet />} />
          </Routes>
        )}
        <SpaceFocusLock />
        <CallOverlayHost />
      </CallProvider>
    </AuthGate>
  );
}
