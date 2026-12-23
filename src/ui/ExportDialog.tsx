import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { isExportHiddenCard, makeBackup } from '../domain/backup';
import { linkTitle } from '../domain/cardIndex';
import { buildMarkdownMediaZip, cardsToPrintableHtml, collectPhotoRefs, SAFE_RASTER_MIMES, todosToIcs } from '../domain/richExport';
import { useCards, useToday } from '../state/CardsContext';
import { isSealed } from '../storage/repository';
import {
  disableCalendarFeed,
  enableCalendarFeed,
  fetchCalendarFeedStatus,
  fetchDriveBackupStatus,
  getRequestAccount,
  uploadDriveBackup,
  type CalendarFeedStatus,
  type DriveBackupStatus,
} from '../sync/http';
import { useBackToClose } from './backStack';
import { Icon } from './Icon';
import { useToast } from './Toast';
import { useBackdropClose } from './useBackdrop';
import { useDialogFocus } from './useDialogFocus';
import { useEscapeToClose } from './useEscapeToClose';
import { cloudExcludedVaultIds, isDriveAutoBackupEnabled, setDriveAutoBackupEnabled } from './useDriveAutoBackup';
import { useViewOnly, VIEW_ONLY_NOTE } from './viewOnly';

function driveStatusNote(driveStatus: DriveBackupStatus | null, driveStatusError: boolean): string {
  if (driveStatus?.driveConnected) {
    return driveStatus.lastBackupAt
      ? `Last backed up ${new Date(driveStatus.lastBackupAt).toLocaleString()}${driveStatus.bytes ? ` (${formatBytes(driveStatus.bytes)})` : ''}. Private/encrypted spaces stay local-only.`
      : 'Google Drive is connected. No backup snapshot uploaded yet. Private/encrypted spaces stay local-only.';
  }
  if (driveStatusError) return 'Could not check Google Drive status while offline.';
  if (driveStatus === null) return 'Checking Google Drive…';
  return 'Connect Google Drive in Settings → Your data to enable cloud backup snapshots.';
}

function downloadBytes(data: BlobPart, filename: string, mime: string) {
  const url = URL.createObjectURL(new Blob([data], { type: mime }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** Prints a self-contained HTML document via a sandboxed hidden iframe (`allow-same-origin allow-modals`, no scripts). */
function printHtmlInSandbox(html: string, onFallback: () => void) {
  const iframe = document.createElement('iframe');
  iframe.setAttribute('sandbox', 'allow-same-origin allow-modals');
  iframe.style.position = 'fixed';
  iframe.style.right = '0';
  iframe.style.bottom = '0';
  iframe.style.width = '0';
  iframe.style.height = '0';
  iframe.style.border = '0';
  iframe.srcdoc = html;
  const cleanup = () => iframe.remove();
  iframe.onload = () => {
    try {
      const win = iframe.contentWindow;
      if (!win) {
        cleanup();
        onFallback();
        return;
      }
      win.addEventListener('afterprint', cleanup, { once: true });
      win.focus();
      win.print();
      // Fallback cleanup for browsers that don't fire `afterprint`.
      setTimeout(cleanup, 60_000);
    } catch {
      cleanup();
      onFallback();
    }
  };
  document.body.appendChild(iframe);
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

async function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ''));
    reader.onerror = () => reject(reader.error ?? new Error('Read failed'));
    reader.readAsDataURL(blob);
  });
}

export function ExportDialog({
  onClose,
  initialVaultId,
  singleCardId,
}: {
  onClose: () => void;
  initialVaultId?: string;
  singleCardId?: string;
}) {
  const { index, repo, photos, vaults, locked, keyring, accountId } = useCards();
  const today = useToday();
  const viewOnly = useViewOnly();
  const toast = useToast();
  const dialogRef = useRef<HTMLDivElement>(null);
  const mountedRef = useRef(true);
  const abortRef = useRef<AbortController | null>(null);
  const latestRef = useRef({ locked, keyring, accountId, vaults });
  latestRef.current = { locked, keyring, accountId, vaults };

  const unlockedVaults = useMemo(
    () => vaults.filter((v) => !v.withheld && !locked.has(v.id) && (!v.encryption || !!keyring.key(v.id))),
    [vaults, locked, keyring],
  );
  const [scope, setScope] = useState<string>(singleCardId ? `card:${singleCardId}` : initialVaultId ?? 'all');
  const [includeDoneIcs, setIncludeDoneIcs] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [progress, setProgress] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [feed, setFeed] = useState<CalendarFeedStatus | null>(null);
  const [feedError, setFeedError] = useState(false);
  const [feedVaultId, setFeedVaultId] = useState<string>('');
  const [driveStatus, setDriveStatus] = useState<DriveBackupStatus | null>(null);
  const [driveStatusError, setDriveStatusError] = useState(false);
  const [autoBackup, setAutoBackup] = useState(() => isDriveAutoBackupEnabled(accountId));

  const unencryptedVaults = useMemo(
    () => vaults.filter((v) => !v.withheld && !v.hidden && v.lock === 'none' && !v.encryption),
    [vaults],
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort();
    };
  }, []);

  useEffect(() => {
    setAutoBackup(isDriveAutoBackupEnabled(accountId));
  }, [accountId]);

  const closeSafe = useCallback(() => {
    if (!busy) onClose();
  }, [busy, onClose]);
  useBackToClose(closeSafe);
  useDialogFocus(dialogRef);
  useEscapeToClose(closeSafe);
  const backdrop = useBackdropClose(closeSafe);

  useEffect(() => {
    let active = true;
    const startedAccount = accountId;
    void Promise.allSettled([fetchCalendarFeedStatus(startedAccount), fetchDriveBackupStatus(startedAccount)]).then(([fRes, dRes]) => {
      if (!active || latestRef.current.accountId !== startedAccount) return;
      if (fRes.status === 'fulfilled') {
        setFeed(fRes.value);
        setFeedVaultId(fRes.value.vaultId ?? '');
        setFeedError(false);
      } else {
        setFeedError(true);
      }
      if (dRes.status === 'fulfilled') {
        setDriveStatus(dRes.value);
        setDriveStatusError(false);
      } else {
        setDriveStatusError(true);
      }
    });
    return () => {
      active = false;
    };
  }, [accountId]);

  // Reset stale feedVaultId if that space was deleted, hidden, PIN-locked, or encrypted.
  useEffect(() => {
    if (!vaults.length) return;
    if (feedVaultId && !unencryptedVaults.some((v) => v.id === feedVaultId)) {
      setFeedVaultId('');
    }
  }, [feedVaultId, unencryptedVaults, vaults.length]);

  // Reset stale export scope if the chosen space locks, is withheld, or loses its E2EE key.
  useEffect(() => {
    if (!vaults.length || scope === 'all' || scope.startsWith('card:')) return;
    if (!unlockedVaults.some((v) => v.id === scope)) {
      setScope('all');
    }
  }, [scope, unlockedVaults, vaults.length]);

  const unlockedVaultIds = useMemo(() => new Set(unlockedVaults.map((v) => v.id)), [unlockedVaults]);

  const scopedCards = useMemo(() => {
    const now = Date.now();
    const eligible = (c: (typeof index.live)[number]) =>
      !c.deleted && !index.lockedCards.has(c.id) && unlockedVaultIds.has(c.vaultId) && !isSealed(c) && !isExportHiddenCard(c, now);
    if (scope.startsWith('card:')) {
      const id = scope.slice(5);
      const card = index.byId.get(id);
      return card && eligible(card) ? [card] : [];
    }
    if (scope === 'all') return index.live.filter(eligible);
    if (!unlockedVaultIds.has(scope)) return [];
    return index.live.filter((c) => c.vaultId === scope && eligible(c));
  }, [index, scope, unlockedVaultIds]);

  const scopeLabel = useMemo(() => {
    if (scope.startsWith('card:')) {
      return scopedCards[0]?.title || 'Entry';
    }
    if (scope === 'all') return 'All spaces';
    return unlockedVaults.find((v) => v.id === scope)?.name ?? 'Space';
  }, [scope, scopedCards, unlockedVaults]);

  const safeSlug = scopeLabel.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'notes';

  const isScopeStillUnlocked = (vaultIds: ReadonlySet<string>, startedAccount: string): boolean => {
    const cur = latestRef.current;
    if (!mountedRef.current || cur.accountId !== startedAccount) return false;
    for (const vid of vaultIds) {
      if (cur.locked.has(vid)) return false;
      const v = cur.vaults.find((x) => x.id === vid);
      if (!v || v.withheld || (v.encryption && !cur.keyring.key(vid))) return false;
    }
    return true;
  };

  const handleExportMarkdownMedia = async () => {
    const startedAccount = accountId;
    const exportedVaultIds = new Set(scopedCards.map((c) => c.vaultId));
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setBusy('md-zip');
    setProgress(null);
    setError(null);
    try {
      const res = await buildMarkdownMediaZip(
        index,
        scopedCards,
        (id) => photos.blob(id),
        (done, total) => {
          if (!isScopeStillUnlocked(exportedVaultIds, startedAccount)) {
            ctrl.abort();
            return;
          }
          setProgress(`Bundling media ${done}/${total}…`);
        },
        { signal: ctrl.signal },
      );
      if (!isScopeStillUnlocked(exportedVaultIds, startedAccount)) {
        if (mountedRef.current) setError('A space was locked during export. Unlock it and try again.');
        return;
      }
      downloadBytes(res.zipBytes as BlobPart, `${safeSlug}-markdown-${today}.zip`, 'application/zip');
      const skipNote = res.skippedAssets ? ` (${res.skippedAssets} oversized media skipped)` : '';
      toast(`Exported ${res.cardCount} entries and ${res.assetCount} media files${skipNote}`);
    } catch (err) {
      if (mountedRef.current && !ctrl.signal.aborted) {
        setError(err instanceof Error ? err.message : 'Export failed.');
      }
    } finally {
      if (abortRef.current === ctrl) abortRef.current = null;
      if (mountedRef.current) {
        setBusy(null);
        setProgress(null);
      }
    }
  };

  const handleExportHtml = async (printNow: boolean) => {
    const startedAccount = accountId;
    const exportedVaultIds = new Set(scopedCards.map((c) => c.vaultId));
    setBusy(printNow ? 'print' : 'html');
    setProgress(null);
    setError(null);
    try {
      const imgMap = new Map<string, string>();
      // Cap inline base64 data URLs (60 photos, 4 MiB each, 32 MiB total) to keep HTML archival and Print-to-PDF responsive.
      const capped = collectPhotoRefs(scopedCards).slice(0, 60);
      const MAX_INLINE_TOTAL = 32 * 1024 * 1024;
      let totalImgBytes = 0;
      let done = 0;
      for (const p of capped) {
        if (!isScopeStillUnlocked(exportedVaultIds, startedAccount)) {
          if (mountedRef.current) setError('A space was locked during export. Unlock it and try again.');
          return;
        }
        const blob = await photos.blob(p.fetchId).catch(() => null);
        const mime = (blob?.type ?? '').split(';')[0].trim().toLowerCase();
        if (blob && SAFE_RASTER_MIMES.has(mime) && blob.size <= 4 * 1024 * 1024 && totalImgBytes + blob.size <= MAX_INLINE_TOTAL) {
          const dataUrl = await blobToDataUrl(blob).catch(() => '');
          if (dataUrl) {
            imgMap.set(p.refId, dataUrl);
            totalImgBytes += blob.size;
          }
        }
        done++;
        if (mountedRef.current && capped.length > 5) setProgress(`Embedding images ${done}/${capped.length}…`);
      }
      if (!isScopeStillUnlocked(exportedVaultIds, startedAccount)) {
        if (mountedRef.current) setError('A space was locked during export. Unlock it and try again.');
        return;
      }
      const html = cardsToPrintableHtml(index, scopedCards, { title: scopeLabel, imageDataUrls: imgMap });
      if (printNow) {
        printHtmlInSandbox(html, () => {
          downloadBytes(html, `${safeSlug}-${today}.html`, 'text/html;charset=utf-8');
          toast('Downloaded HTML — open it to Print / Save as PDF.');
        });
      } else {
        downloadBytes(html, `${safeSlug}-${today}.html`, 'text/html;charset=utf-8');
        toast(`Exported ${scopeLabel} as HTML`);
      }
    } catch (err) {
      if (mountedRef.current) setError(err instanceof Error ? err.message : 'HTML export failed.');
    } finally {
      if (mountedRef.current) {
        setBusy(null);
        setProgress(null);
      }
    }
  };

  const handleExportIcs = () => {
    const ics = todosToIcs(scopedCards, {
      calendarName: scopeLabel,
      includeDone: includeDoneIcs,
      titleOf: (id, fallback) => {
        const target = index.byId.get(id);
        if (target && isExportHiddenCard(target)) return 'Private';
        return linkTitle(index, id, fallback);
      },
    });
    downloadBytes(ics, `${safeSlug}-todos-${today}.ics`, 'text/calendar;charset=utf-8');
    toast(`Exported todos calendar (.ics)`);
  };

  const handleSaveFeed = async (rotate = false) => {
    if (viewOnly) {
      setError(VIEW_ONLY_NOTE);
      return;
    }
    const startedAccount = accountId;
    setBusy('feed');
    setError(null);
    try {
      const next = await enableCalendarFeed({ vaultId: feedVaultId || null, rotate }, startedAccount);
      if (!mountedRef.current || latestRef.current.accountId !== startedAccount) return;
      setFeed(next);
      toast(rotate ? 'Calendar link rotated' : 'Live calendar feed enabled');
    } catch (err) {
      if (mountedRef.current && latestRef.current.accountId === startedAccount) {
        setError(err instanceof Error ? err.message : 'Could not update calendar feed.');
      }
    } finally {
      if (mountedRef.current) setBusy(null);
    }
  };

  const handleDisableFeed = async () => {
    if (viewOnly) {
      setError(VIEW_ONLY_NOTE);
      return;
    }
    const startedAccount = accountId;
    setBusy('feed');
    setError(null);
    try {
      await disableCalendarFeed(startedAccount);
      if (!mountedRef.current || latestRef.current.accountId !== startedAccount) return;
      setFeed({ enabled: false, url: null, vaultId: null });
      toast('Live calendar feed disabled');
    } catch (err) {
      if (mountedRef.current && latestRef.current.accountId === startedAccount) {
        setError(err instanceof Error ? err.message : 'Could not disable calendar feed.');
      }
    } finally {
      if (mountedRef.current) setBusy(null);
    }
  };

  const handleBackupToDrive = async () => {
    if (viewOnly) {
      setError(VIEW_ONLY_NOTE);
      return;
    }
    const startedAccount = accountId;
    setBusy('drive-backup');
    setError(null);
    try {
      const excluded = cloudExcludedVaultIds(vaults, locked);
      const { vaults: expVaults, cards } = await repo.exportAll(excluded);
      if (!mountedRef.current || latestRef.current.accountId !== startedAccount || getRequestAccount() !== startedAccount) return;
      // Re-filter against store-fresh vault flags and sealed/ephemeral checks before uploading to Drive.
      const storeExcluded = cloudExcludedVaultIds(expVaults, latestRef.current.locked);
      const safeVaults = expVaults.filter((v) => !storeExcluded.has(v.id));
      const safeCards = cards.filter((c) => !storeExcluded.has(c.vaultId) && !isSealed(c) && !isExportHiddenCard(c));
      if (safeCards.length === 0) {
        setError('No unencrypted cards are available to back up to Google Drive.');
        return;
      }
      const json = JSON.stringify(makeBackup(safeVaults, safeCards));
      if (!mountedRef.current || latestRef.current.accountId !== startedAccount || getRequestAccount() !== startedAccount) return;
      const res = await uploadDriveBackup(json, `notes-backup-${today}.json`, startedAccount);
      if (!mountedRef.current || latestRef.current.accountId !== startedAccount) return;
      setDriveStatus({
        driveConnected: true,
        lastBackupAt: res.lastBackupAt,
        filename: res.filename,
        bytes: res.bytes,
        fileId: res.fileId,
      });
      toast(`Backed up ${safeCards.length} cards (${formatBytes(res.bytes)}) to Google Drive`);
    } catch (err) {
      if (mountedRef.current && latestRef.current.accountId === startedAccount) {
        setError(err instanceof Error ? err.message : 'Could not back up to Google Drive.');
      }
    } finally {
      if (mountedRef.current) setBusy(null);
    }
  };

  return createPortal(
    <div className="dialog-backdrop" {...backdrop}>
      <div ref={dialogRef} className="dialog" role="dialog" aria-modal="true" aria-label="Rich export & backup" style={{ maxWidth: 560 }}>
        <div className="dialog__head">
          <h2>Rich export & calendar feed</h2>
          <button type="button" className="icon-btn" aria-label="Close" disabled={busy !== null} onClick={closeSafe}>
            <Icon name="close" size={18} />
          </button>
        </div>

        <div className="vault-gap">
          {error && <p className="form-error">{error}</p>}
          {progress && <p className="prose-note">{progress}</p>}

          <label className="field">
            <span className="field__label">What to export</span>
            <select value={scope} onChange={(e) => setScope(e.target.value)} disabled={busy !== null}>
              {singleCardId && <option value={`card:${singleCardId}`}>This entry only</option>}
              <option value="all">All unlocked spaces ({index.live.length} cards)</option>
              {unlockedVaults.map((v) => (
                <option key={v.id} value={v.id}>
                  Space: {v.name}
                </option>
              ))}
            </select>
          </label>

          <div className="stack" style={{ gap: '0.5rem' }}>
            <strong style={{ fontSize: '0.9rem' }}>Export files</strong>
            <div className="button-row">
              <button type="button" className="btn btn--primary" disabled={busy !== null || !scopedCards.length} onClick={() => void handleExportMarkdownMedia()}>
                {busy === 'md-zip' ? 'Exporting…' : 'Markdown + Media (.zip)'}
              </button>
              <button type="button" className="btn" disabled={busy !== null || !scopedCards.length} onClick={() => void handleExportHtml(true)}>
                {busy === 'print' ? 'Preparing…' : 'Print / Save PDF'}
              </button>
              <button type="button" className="btn" disabled={busy !== null || !scopedCards.length} onClick={() => void handleExportHtml(false)}>
                {busy === 'html' ? 'Exporting…' : 'HTML file'}
              </button>
            </div>
            <div className="button-row" style={{ alignItems: 'center' }}>
              <button type="button" className="btn" disabled={busy !== null || !scopedCards.length} onClick={handleExportIcs}>
                Download Todos (.ics)
              </button>
              <label style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', fontSize: '0.85rem' }}>
                <input type="checkbox" checked={includeDoneIcs} onChange={(e) => setIncludeDoneIcs(e.target.checked)} />
                Include completed todos
              </label>
            </div>
          </div>

          <hr style={{ border: 0, borderTop: '1px solid var(--line)', margin: '0.25rem 0' }} />

          <div className="stack" style={{ gap: '0.5rem' }}>
            <strong style={{ fontSize: '0.9rem' }}>Live calendar subscription (Apple / Google Calendar)</strong>
            <p className="prose-note">
              Subscribe to your open dated todos from any calendar app via a private read-only .ics URL. Encrypted spaces are never included.
            </p>
            <label className="field">
              <span className="field__label">Spaces included in feed</span>
              <select value={feedVaultId} onChange={(e) => setFeedVaultId(e.target.value)} disabled={busy !== null || viewOnly}>
                <option value="">All non-encrypted spaces</option>
                {unencryptedVaults.map((v) => (
                  <option key={v.id} value={v.id}>
                    {v.name} only
                  </option>
                ))}
              </select>
            </label>
            {feed?.enabled && feed.url ? (
              <div className="stack" style={{ gap: '0.4rem' }}>
                <input type="text" readOnly value={feed.url} onFocus={(e) => e.target.select()} />
                <div className="button-row">
                  <button
                    type="button"
                    className="btn btn--primary"
                    onClick={() => {
                      if (!navigator.clipboard?.writeText) {
                        toast('Could not copy URL — select and copy it manually.');
                        return;
                      }
                      void navigator.clipboard
                        .writeText(feed.url!)
                        .then(() => toast('Calendar subscription URL copied'))
                        .catch(() => toast('Could not copy URL — select and copy it manually.'));
                    }}
                  >
                    Copy feed URL
                  </button>
                  <button type="button" className="btn" disabled={busy !== null || viewOnly} title={viewOnly ? VIEW_ONLY_NOTE : undefined} onClick={() => void handleSaveFeed(false)}>
                    Update scope
                  </button>
                  <button type="button" className="btn" disabled={busy !== null || viewOnly} title={viewOnly ? VIEW_ONLY_NOTE : undefined} onClick={() => void handleSaveFeed(true)}>
                    Rotate link
                  </button>
                  <button type="button" className="btn" disabled={busy !== null || viewOnly} title={viewOnly ? VIEW_ONLY_NOTE : undefined} onClick={() => void handleDisableFeed()}>
                    Disable
                  </button>
                </div>
              </div>
            ) : feedError ? (
              <p className="prose-note">Could not load live calendar feed status while offline.</p>
            ) : (
              <div className="button-row">
                <button type="button" className="btn" disabled={busy !== null || viewOnly} title={viewOnly ? VIEW_ONLY_NOTE : undefined} onClick={() => void handleSaveFeed(false)}>
                  {busy === 'feed' ? 'Enabling…' : 'Enable live .ics feed'}
                </button>
              </div>
            )}
          </div>

          <hr style={{ border: 0, borderTop: '1px solid var(--line)', margin: '0.25rem 0' }} />

          <div className="stack" style={{ gap: '0.5rem' }}>
            <div className="row-between">
              <strong style={{ fontSize: '0.9rem' }}>Automatic Google Drive backup</strong>
              <label style={{ display: 'flex', alignItems: 'center', gap: '0.4rem', fontSize: '0.85rem' }}>
                <input
                  type="checkbox"
                  checked={autoBackup}
                  disabled={viewOnly}
                  onChange={(e) => {
                    if (viewOnly) return;
                    setAutoBackup(e.target.checked);
                    setDriveAutoBackupEnabled(accountId, e.target.checked);
                  }}
                />
                Auto-backup daily on desktop
              </label>
            </div>
            <p className="prose-note">{driveStatusNote(driveStatus, driveStatusError)}</p>
            <div className="button-row">
              <button
                type="button"
                className="btn"
                disabled={busy !== null || viewOnly || !driveStatus?.driveConnected}
                title={viewOnly ? VIEW_ONLY_NOTE : undefined}
                onClick={() => void handleBackupToDrive()}
              >
                {busy === 'drive-backup' ? 'Uploading…' : 'Back up to Google Drive now'}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}
