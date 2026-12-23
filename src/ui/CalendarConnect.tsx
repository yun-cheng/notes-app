import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react';
import { createPortal } from 'react-dom';
import { calendarSourceId, parseIcsCalendar, type LinkedCalendarSource } from '../domain/calendarImport';
import { canPostWithRole, isFeedSpace, slowSecondsFor } from '../domain/chatSettings';
import { resolveLockedDisplay } from '../domain/lockedDisplay';
import {
  applyCalendarEvents,
  isCalendarAutoSyncEnabled,
  loadSyncedCalendarLinks,
  makeLinkedCalendarSource,
  saveSyncedCalendarLink,
  setCalendarAutoSyncEnabled,
  syncCalendarSource,
  unlinkSyncedCalendarLink,
} from '../integrations/calendarSync';
import { useCards } from '../state/CardsContext';
import { SyncHttpError } from '../sync/engine';
import {
  disconnectGoogleCalendar,
  fetchGoogleCalendarStatus,
  listGoogleCalendars,
  startGoogleCalendarConnect,
  type GoogleCalendarInfo,
  type GoogleCalendarStatus,
} from '../sync/http';
import { useBackToClose } from './backStack';
import { Icon } from './Icon';
import { useToast } from './Toast';
import { useBackdropClose } from './useBackdrop';
import { useDialogFocus } from './useDialogFocus';
import { useEscapeToClose } from './useEscapeToClose';
import { useAuthor } from './useSaveEntry';
import { useViewOnly, VIEW_ONLY_NOTE } from './viewOnly';

export function CalendarConnect({ onClose }: { onClose: () => void }) {
  const { index, repo, engine, accountId, vaults, locked, keyring, sharedInto } = useCards();
  const toast = useToast();
  const author = useAuthor();
  const viewOnly = useViewOnly();
  const fileRef = useRef<HTMLInputElement>(null);

  const writableVaults = useMemo(
    () =>
      vaults.filter(
        (v) =>
          !v.withheld &&
          !locked.has(v.id) &&
          (!v.encryption || !!keyring.key(v.id)) &&
          !isFeedSpace(v) &&
          canPostWithRole(v.role, v.chat) &&
          !slowSecondsFor(v.role, v.chat),
      ),
    [vaults, locked, keyring],
  );

  const [tab, setTab] = useState<'gcal' | 'ics'>('gcal');
  const [status, setStatus] = useState<GoogleCalendarStatus | null>(null);
  const [calendars, setCalendars] = useState<GoogleCalendarInfo[]>([]);
  const [links, setLinks] = useState<LinkedCalendarSource[]>([]);
  const [destVaultId, setDestVaultId] = useState<string>(writableVaults[0]?.id ?? '');
  const [icsUrl, setIcsUrl] = useState('');
  const [icsName, setIcsName] = useState('');
  const [autoSync, setAutoSync] = useState(() => isCalendarAutoSyncEnabled());
  const [loading, setLoading] = useState(true);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const mountedRef = useRef(true);
  const loadGenRef = useRef(0);
  const busyRef = useRef(false);
  const linksRef = useRef(links);
  linksRef.current = links;
  const vaultStateRef = useRef({ vaults, locked, keyring, accountId });
  vaultStateRef.current = { vaults, locked, keyring, accountId };
  const isVaultOpen = useCallback((vaultId: string) => {
    const cur = vaultStateRef.current;
    const v = cur.vaults.find((x) => x.id === vaultId);
    return !!v && !v.withheld && !cur.locked.has(vaultId) && (!v.encryption || !!cur.keyring.key(vaultId));
  }, []);
  const closeSafe = useCallback(() => {
    if (!busyRef.current) onClose();
  }, [onClose]);
  useBackToClose(closeSafe);
  useDialogFocus(dialogRef);
  useEscapeToClose(closeSafe);
  const backdrop = useBackdropClose(closeSafe);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!writableVaults.length) {
      if (destVaultId) setDestVaultId('');
      return;
    }
    if (!writableVaults.some((v) => v.id === destVaultId)) setDestVaultId(writableVaults[0].id);
  }, [destVaultId, writableVaults]);

  const load = useCallback(async () => {
    const gen = ++loadGenRef.current;
    setLoading(true);
    setError(null);
    try {
      const syncedLinks = await loadSyncedCalendarLinks(repo, {
        accountId,
        isCancelled: () => !mountedRef.current || loadGenRef.current !== gen,
      }).catch(() => []);
      if (!mountedRef.current || loadGenRef.current !== gen) return;
      setLinks(syncedLinks);
      const st = await fetchGoogleCalendarStatus(accountId);
      if (!mountedRef.current || loadGenRef.current !== gen) return;
      setStatus(st);
      if (st.connected) {
        try {
          const cals = await listGoogleCalendars(accountId);
          if (!mountedRef.current || loadGenRef.current !== gen) return;
          setCalendars(cals);
        } catch (err) {
          if (!mountedRef.current || loadGenRef.current !== gen) return;
          setCalendars([]);
          if (err instanceof SyncHttpError && err.status === 409) {
            setStatus((prev) => (prev ? { ...prev, connected: false, email: null } : prev));
          }
          setError(err instanceof Error ? err.message : 'Could not list Google Calendars.');
        }
      } else {
        setCalendars([]);
      }
    } catch (err) {
      if (mountedRef.current && loadGenRef.current === gen) {
        setError(err instanceof Error ? err.message : 'Could not load calendar settings.');
      }
    } finally {
      if (mountedRef.current && loadGenRef.current === gen) setLoading(false);
    }
  }, [repo, accountId]);

  useEffect(() => {
    void load();
  }, [load]);

  const deps = useMemo(
    () => ({
      index,
      repo,
      sync: () => void engine.sync(),
      accountId,
      author,
      sharedInto,
      isCancelled: () => !mountedRef.current || vaultStateRef.current.accountId !== accountId,
      isVaultOpen,
    }),
    [index, repo, engine, accountId, author, sharedInto, isVaultOpen],
  );

  const runSync = async (source: LinkedCalendarSource, key: string): Promise<boolean> => {
    if (busyRef.current) return false;
    if (viewOnly) {
      setError(VIEW_ONLY_NOTE);
      return false;
    }
    const vault = writableVaults.find((v) => v.id === source.vaultId);
    if (!vault) {
      setError('Unlock the destination space first.');
      return false;
    }
    busyRef.current = true;
    setBusyKey(key);
    setError(null);
    try {
      const res = await syncCalendarSource(deps, vault, source, { tagWithCalendarName: true, auto: false });
      if (res.nextLink) {
        const nextLinks = await saveSyncedCalendarLink(repo, linksRef.current, res.nextLink, {
          accountId,
          isCancelled: () => !mountedRef.current || vaultStateRef.current.accountId !== accountId,
        });
        if (mountedRef.current) setLinks(nextLinks);
      }
      const parts: string[] = [];
      if (res.addedCount) parts.push(`${res.addedCount} added`);
      if (res.updatedCount) parts.push(`${res.updatedCount} updated`);
      if (res.removedCount) parts.push(`${res.removedCount} cancelled`);
      toast(parts.length ? `${source.title}: ${parts.join(', ')}` : `${source.title} is up to date`);
      return true;
    } catch (err) {
      if (err instanceof SyncHttpError && err.status === 409 && mountedRef.current) {
        setStatus((prev) => (prev ? { ...prev, connected: false, email: null } : prev));
        setCalendars([]);
      }
      if (mountedRef.current) setError(err instanceof Error ? err.message : 'Calendar sync failed.');
      return false;
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setBusyKey(null);
    }
  };

  const handleUnlink = async (link: LinkedCalendarSource) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusyKey(`unlink:${link.id}`);
    setError(null);
    try {
      const next = await unlinkSyncedCalendarLink(repo, linksRef.current, link, { accountId });
      if (mountedRef.current) setLinks(next);
    } catch (err) {
      if (mountedRef.current) setError(err instanceof Error ? err.message : 'Could not unlink calendar.');
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setBusyKey(null);
    }
  };

  const handleConnectGoogle = async () => {
    setError(null);
    try {
      const url = await startGoogleCalendarConnect(accountId);
      window.location.href = url;
    } catch (err) {
      if (mountedRef.current) setError(err instanceof Error ? err.message : 'Could not start Google Calendar sign-in.');
    }
  };

  const handleDisconnectGoogle = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusyKey('disconnect');
    setError(null);
    try {
      await disconnectGoogleCalendar(accountId);
      toast('Google Calendar disconnected');
      await load();
    } catch (err) {
      if (mountedRef.current) setError(err instanceof Error ? err.message : 'Could not disconnect Google Calendar.');
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setBusyKey(null);
    }
  };

  const handleSubscribeIcs = async () => {
    if (busyRef.current) return;
    const raw = icsUrl.trim();
    if (!raw || !destVaultId) return;
    const rawHttps = raw.replace(/^webcals?:\/\//i, 'https://');
    let normalizedUrl = rawHttps;
    let fallbackHost = 'Calendar feed';
    try {
      const parsed = new URL(rawHttps);
      normalizedUrl = parsed.toString();
      fallbackHost = parsed.hostname || 'Calendar feed';
    } catch {
      // Let server validation return a clean error message.
    }
    const title = icsName.trim() || fallbackHost;
    const src = await makeLinkedCalendarSource('ics', normalizedUrl, title, destVaultId);
    const ok = await runSync(src, 'ics:subscribe');
    if (ok && mountedRef.current) {
      setIcsUrl('');
      setIcsName('');
    }
  };

  const handleImportIcsFile = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file || !destVaultId || busyRef.current) return;
    if (viewOnly) {
      setError(VIEW_ONLY_NOTE);
      return;
    }
    const vault = writableVaults.find((v) => v.id === destVaultId);
    if (!vault) {
      setError('Unlock the destination space first.');
      return;
    }
    busyRef.current = true;
    setBusyKey('ics-file');
    setError(null);
    try {
      const parsed = parseIcsCalendar(await file.text(), file.name);
      if (!parsed.events.length) {
        if (mountedRef.current) setError('No calendar events were found in that .ics file.');
        return;
      }
      const sid = await calendarSourceId('ics', `file:${file.name}`);
      const res = await applyCalendarEvents(deps, vault, sid, parsed.name, parsed.events, {
        tagWithCalendarName: true,
        auto: false,
      });
      toast(`Imported ${res.addedCount} added, ${res.updatedCount} updated from ${parsed.name}`);
    } catch (err) {
      if (mountedRef.current) setError(err instanceof Error ? err.message : 'Could not read that .ics file.');
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setBusyKey(null);
    }
  };

  return createPortal(
    <div className="dialog-backdrop" {...backdrop}>
      <div ref={dialogRef} className="dialog" role="dialog" aria-modal="true" aria-label="Google Calendar & .ics sync" style={{ maxWidth: 540 }}>
        <div className="dialog__head">
          <h2>Google Calendar & .ics sync</h2>
          <button type="button" className="icon-btn" aria-label="Close" onClick={closeSafe}>
            <Icon name="close" size={18} />
          </button>
        </div>
        <div className="vault-gap">
        <p className="prose-note">
          Bring events from Google Calendar or any .ics / webcal:// calendar straight into your Calendar, Timeline, and Today views. Linked calendars stay in sync across devices automatically on desktop.
        </p>

        {error && <p className="form-error">{error}</p>}

        <div className="button-row">
          <button type="button" className={tab === 'gcal' ? 'btn btn--primary' : 'btn'} onClick={() => setTab('gcal')}>
            Google Calendar
          </button>
          <button type="button" className={tab === 'ics' ? 'btn btn--primary' : 'btn'} onClick={() => setTab('ics')}>
            .ics Feed or File
          </button>
        </div>

        <label className="field">
          <span className="field__label">Sync into space</span>
          <select value={destVaultId} onChange={(e) => setDestVaultId(e.target.value)} disabled={!writableVaults.length}>
            {writableVaults.map((v) => (
              <option key={v.id} value={v.id}>
                {v.name}
              </option>
            ))}
          </select>
        </label>

        {links.length > 0 && (
          <div className="stack" style={{ gap: '0.5rem' }}>
            <div className="row-between">
              <strong style={{ fontSize: '0.9rem' }}>Synced calendars across your devices</strong>
              <label style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', fontSize: '0.85rem' }}>
                <input
                  type="checkbox"
                  checked={autoSync}
                  onChange={(e) => {
                    setAutoSync(e.target.checked);
                    setCalendarAutoSyncEnabled(e.target.checked);
                  }}
                />
                Auto-sync on desktop
              </label>
            </div>
            {links.map((link) => {
              const foundSpace = vaults.find((v) => v.id === link.vaultId);
              const spaceLocked = !!foundSpace && locked.has(foundSpace.id);
              const space = foundSpace
                ? foundSpace.hidden && spaceLocked
                  ? 'Private space'
                  : resolveLockedDisplay(foundSpace, spaceLocked).name
                : 'Space';
              return (
                <div key={link.id} className="row-between" style={{ padding: '0.5rem 0.75rem', borderRadius: 10, background: 'var(--sunken)' }}>
                  <div>
                    <div style={{ fontWeight: 500 }}>{link.title}</div>
                    <div className="prose-note" style={{ fontSize: '0.8rem' }}>
                      {link.provider === 'google_calendar' ? 'Google Calendar' : '.ics feed'} · {space}
                    </div>
                  </div>
                  <div className="button-row">
                    <button type="button" className="btn" disabled={busyKey !== null} onClick={() => void runSync(link, `link:${link.id}`)}>
                      {busyKey === `link:${link.id}` ? 'Syncing…' : 'Sync'}
                    </button>
                    <button
                      type="button"
                      className="btn"
                      disabled={busyKey !== null}
                      onClick={() => void handleUnlink(link)}
                    >
                      Unlink
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {tab === 'gcal' ? (
          loading ? (
            <p className="prose-note">Checking Google Calendar…</p>
          ) : !status?.configured ? (
            <p className="prose-note">Google Calendar isn’t configured on this server yet.</p>
          ) : !status.connected ? (
            <div className="button-row">
              <button type="button" className="btn btn--primary" onClick={() => void handleConnectGoogle()}>
                Connect Google Calendar
              </button>
            </div>
          ) : (
            <div className="stack" style={{ gap: '0.75rem' }}>
              <div className="row-between">
                <span>
                  Connected{status.email ? ` as ${status.email}` : ''}
                </span>
                <button type="button" className="btn" disabled={busyKey !== null} onClick={() => void handleDisconnectGoogle()}>
                  {busyKey === 'disconnect' ? 'Disconnecting…' : 'Disconnect'}
                </button>
              </div>
              {calendars.length === 0 ? (
                <p className="prose-note">No calendars found on this Google account.</p>
              ) : (
                <div className="stack" style={{ gap: '0.4rem' }}>
                  {calendars.map((cal) => (
                    <div key={cal.id} className="row-between" style={{ padding: '0.4rem 0' }}>
                      <div>
                        <div style={{ fontWeight: 500 }}>
                          {cal.summary} {cal.primary ? '(Primary)' : ''}
                        </div>
                        <div className="prose-note" style={{ fontSize: '0.8rem' }}>
                          {cal.timeZone ?? cal.id}
                        </div>
                      </div>
                      <button
                        type="button"
                        className="btn"
                        disabled={busyKey !== null || !destVaultId}
                        onClick={async () => {
                          const src = await makeLinkedCalendarSource('google_calendar', cal.id, cal.summary, destVaultId);
                          await runSync(src, `cal:${cal.id}`);
                        }}
                      >
                        {busyKey === `cal:${cal.id}` ? 'Syncing…' : 'Sync calendar'}
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )
        ) : (
          <div className="stack" style={{ gap: '0.75rem' }}>
            <label className="field">
              <span className="field__label">Subscribe to a calendar URL (Apple iCloud, Outlook, Google public .ics, TripIt)</span>
              <input
                type="url"
                placeholder="https://… or webcal://…"
                value={icsUrl}
                onChange={(e) => setIcsUrl(e.target.value)}
              />
            </label>
            <label className="field">
              <span className="field__label">Calendar name (optional)</span>
              <input type="text" placeholder="Work holidays" value={icsName} onChange={(e) => setIcsName(e.target.value)} />
            </label>
            <div className="button-row">
              <button
                type="button"
                className="btn btn--primary"
                disabled={!icsUrl.trim() || !destVaultId || busyKey !== null}
                onClick={() => void handleSubscribeIcs()}
              >
                {busyKey === 'ics:subscribe' ? 'Syncing…' : 'Subscribe & sync'}
              </button>
              <button
                type="button"
                className="btn"
                disabled={!destVaultId || busyKey !== null}
                onClick={() => fileRef.current?.click()}
              >
                {busyKey === 'ics-file' ? 'Importing…' : 'Import local .ics file'}
              </button>
              <input ref={fileRef} type="file" accept=".ics,text/calendar" hidden onChange={(e) => void handleImportIcsFile(e)} />
            </div>
          </div>
        )}
        </div>
      </div>
    </div>,
    document.body,
  );
}
