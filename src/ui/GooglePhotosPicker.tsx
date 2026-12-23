import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useNavigate } from 'react-router';
import { quickNotesVault } from '../domain/access';
import { canPostWithRole, isFeedSpace, slowSecondsFor } from '../domain/chatSettings';
import { count as plural } from '../domain/plural';
import type { Vault } from '../domain/types';
import { useCards } from '../state/CardsContext';
import { trackEvent } from '../state/telemetry';
import { LOG_LIMIT } from '../storage/repository';
import { SyncAuthExpired, SyncHttpError, SyncOffline } from '../sync/engine';
import {
  closeGooglePhotosSession,
  createGooglePhotosSession,
  disconnectGooglePhotos,
  downloadGooglePickedBlob,
  fetchGooglePhotosStatus,
  getRequestAccount,
  pollGooglePhotosSession,
  startGooglePhotosConnect,
  type GooglePickedMediaItem,
  type GooglePhotosStatus,
} from '../sync/http';
import { useBackToClose } from './backStack';
import { Icon } from './Icon';
import { spacePath } from './paths';
import { authorForVault } from './spaceMembers';
import { useToast } from './Toast';
import { useBackdropClose } from './useBackdrop';
import { useDialogFocus } from './useDialogFocus';
import { useEscapeToClose } from './useEscapeToClose';
import { useAuthor } from './useSaveEntry';
import { useUndo } from './useUndo';
import { useViewOnly, VIEW_ONLY_NOTE } from './viewOnly';

type Stage = 'ready' | 'picking' | 'importing' | 'done';

/** Deterministic ID for a Google Photos picked item inside a space so picking the same photo twice skips duplicates. */
async function googlePhotoCardId(vaultId: string, itemId: string): Promise<string> {
  const bytes = new TextEncoder().encode(`gphotos:${vaultId}\0${itemId}`);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  let hex = '';
  for (let i = 0; i < 12; i++) hex += digest[i].toString(16).padStart(2, '0');
  return `gp-${hex}`;
}

/** Deterministic attachment ID for a Google Photos item so concurrent picks never upload duplicate Drive files. */
async function googlePhotoAttachmentId(vaultId: string, itemId: string): Promise<string> {
  const bytes = new TextEncoder().encode(`gphotos-att:${vaultId}\0${itemId}`);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  let hex = '';
  for (let i = 0; i < 10; i++) hex += digest[i].toString(16).padStart(2, '0');
  return `gpatt-${hex}`;
}

/**
 * Direct Google Photos Picker modal (official `photospicker.mediaitems.readonly` API):
 * connects once via Google OAuth, opens Google Photos' native picker, pulls chosen originals with dates & EXIF/GPS
 * intact, and stores them directly in the chosen space (including encrypted spaces).
 */
export function GooglePhotosPicker({ onClose }: { onClose: () => void }) {
  const { repo, photos, engine, accountId, vaults, locked, keyring } = useCards();
  const author = useAuthor();
  const viewOnly = useViewOnly();
  const navigate = useNavigate();
  const toast = useToast();
  const { said } = useUndo();

  const [status, setStatus] = useState<GooglePhotosStatus | null>(null);
  const [stage, setStage] = useState<Stage>('ready');
  const [opening, setOpening] = useState(false);
  const [popupBlocked, setPopupBlocked] = useState(false);
  const [targetVaultId, setTargetVaultId] = useState<string>('');
  const [pickerUri, setPickerUri] = useState<string | null>(null);
  const [progress, setProgress] = useState({ done: 0, total: 0 });
  const [result, setResult] = useState<{ vault?: Vault; imported: number; had: number; failed: number; stopped: boolean } | null>(null);

  const mountedRef = useRef(true);
  const dialogRef = useRef<HTMLDivElement>(null);
  const sessionIdRef = useRef<string | null>(null);
  const sessionAccountRef = useRef<string | null>(null);
  const pollTimerRef = useRef<number | undefined>(undefined);
  const cancelledRef = useRef(false);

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

  const latestRef = useRef({ writableVaults, targetVaultId, repo, photos, engine, author, accountId, viewOnly, keyring });
  latestRef.current = { writableVaults, targetVaultId, repo, photos, engine, author, accountId, viewOnly, keyring };

  // Keep targetVaultId pointing at an actually writable vault (resets if a space is locked/removed).
  useEffect(() => {
    if (!writableVaults.length) {
      if (targetVaultId) setTargetVaultId('');
      return;
    }
    if (!writableVaults.some((v) => v.id === targetVaultId)) {
      setTargetVaultId(quickNotesVault(writableVaults, accountId)?.id ?? writableVaults[0].id);
    }
  }, [writableVaults, targetVaultId, accountId]);

  const stopPolling = () => {
    if (pollTimerRef.current !== undefined) {
      window.clearTimeout(pollTimerRef.current);
      pollTimerRef.current = undefined;
    }
    if (sessionIdRef.current) {
      const sid = sessionIdRef.current;
      const acct = sessionAccountRef.current;
      sessionIdRef.current = null;
      sessionAccountRef.current = null;
      void closeGooglePhotosSession(sid, acct).catch(() => undefined);
    }
  };

  const closeSafe = () => {
    if (stage === 'importing') {
      cancelledRef.current = true;
      return;
    }
    cancelledRef.current = true;
    stopPolling();
    onClose();
  };
  const backdrop = useBackdropClose(closeSafe);
  useBackToClose(closeSafe);
  useDialogFocus(dialogRef);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      cancelledRef.current = true;
      stopPolling();
    };
  }, []);

  useEscapeToClose(() => {
    if (stage === 'importing') {
      cancelledRef.current = true;
    } else {
      cancelledRef.current = true;
      stopPolling();
      onClose();
    }
  });

  useEffect(() => {
    let alive = true;
    const startedAccount = accountId;
    setStatus(null);
    fetchGooglePhotosStatus(startedAccount)
      .then((s) => {
        if (alive && latestRef.current.accountId === startedAccount) setStatus(s);
      })
      .catch(() => {
        if (alive && latestRef.current.accountId === startedAccount) setStatus({ connected: false, email: null, configured: false });
      });
    return () => {
      alive = false;
    };
  }, [accountId]);

  const connect = async () => {
    const startedAccount = accountId;
    try {
      const { url } = await startGooglePhotosConnect(startedAccount);
      if (!mountedRef.current || latestRef.current.accountId !== startedAccount) return;
      trackEvent('google_photos_connected');
      window.location.href = url;
    } catch (err) {
      if (mountedRef.current) toast(err instanceof Error ? err.message : 'Could not connect Google Photos.');
    }
  };

  const disconnect = async () => {
    const startedAccount = accountId;
    try {
      await disconnectGooglePhotos(startedAccount);
      if (!mountedRef.current || latestRef.current.accountId !== startedAccount) return;
      setStatus((prev) => ({ connected: false, email: null, configured: prev?.configured ?? true }));
      toast('Disconnected Google Photos');
    } catch {
      if (mountedRef.current) toast('Could not disconnect Google Photos.');
    }
  };

  const importPickedItems = async (items: GooglePickedMediaItem[], sid: string, startedAccount: string, chosenVaultId: string) => {
    try {
      const init = latestRef.current;
      if (init.viewOnly || init.accountId !== startedAccount) {
        if (mountedRef.current) {
          if (init.viewOnly) toast(VIEW_ONLY_NOTE);
          setStage('ready');
        }
        return;
      }
      const vault = init.writableVaults.find((v) => v.id === chosenVaultId);
      if (!vault) {
        if (mountedRef.current) {
          toast('Choose an unlocked space first.');
          setStage('ready');
        }
        return;
      }
      if (!mountedRef.current) return;
      setStage('importing');
      setProgress({ done: 0, total: items.length });
      cancelledRef.current = false;

      const vaultAuthor = authorForVault(init.author, vault);
      let imported = 0;
      let had = 0;
      let failed = 0;
      const actionId = init.repo.action();
      const batch = items.length > 1 ? crypto.randomUUID() : undefined;

      for (let i = 0; i < items.length; i++) {
        if (cancelledRef.current || !mountedRef.current) break;
        const live = latestRef.current;
        if (live.viewOnly || live.accountId !== startedAccount || !live.writableVaults.some((v) => v.id === vault.id) || (vault.encryption && !live.keyring.key(vault.id))) {
          cancelledRef.current = true;
          if (mountedRef.current) toast(`“${vault.name}” was locked or became unavailable. Import stopped.`);
          break;
        }
        const item = items[i];
        try {
          const cardId = await googlePhotoCardId(vault.id, item.id);
          if (await live.repo.isKept(cardId)) {
            had++;
            if (mountedRef.current) setProgress({ done: i + 1, total: items.length });
            continue;
          }
          const blob = await downloadGooglePickedBlob(item.baseUrl, item.type, startedAccount);
          if (cancelledRef.current || !mountedRef.current || getRequestAccount() !== startedAccount) break;
          const post = latestRef.current;
          if (post.viewOnly || post.accountId !== startedAccount || !post.writableVaults.some((v) => v.id === vault.id) || (vault.encryption && !post.keyring.key(vault.id))) {
            cancelledRef.current = true;
            if (mountedRef.current) toast(`“${vault.name}” was locked or became unavailable. Import stopped.`);
            break;
          }
          if (!blob) {
            failed++;
            if (mountedRef.current) setProgress({ done: i + 1, total: items.length });
            continue;
          }
          const file = new File([blob], item.filename, { type: item.mimeType || blob.type });
          const kind = item.type === 'VIDEO' ? 'video' : 'photo';
          const attId = await googlePhotoAttachmentId(vault.id, item.id);
          const { node } = await post.photos.addBlock(kind, file, vault.id, { id: attId });
          const createdAt = item.createTime ? Date.parse(item.createTime) || Date.now() : Date.now();

          post.repo.action({ more: actionId });
          await post.repo.createNote({
            id: cardId,
            title: '',
            content: { type: 'doc', content: [node] },
            tags: [],
            vaultId: vault.id,
            createdAt,
            media: kind,
            ...(batch ? { batch } : {}),
            ...(vaultAuthor ? { author: vaultAuthor } : {}),
          });
          imported++;
          if (imported % 8 === 0) await post.photos.upload().catch(() => undefined);
        } catch (err) {
          if (/quota/i.test(`${(err as Error)?.name} ${(err as Error)?.message}`)) {
            toast('Device storage is full. Import stopped early.');
            cancelledRef.current = true;
            break;
          }
          failed++;
        }
        if (mountedRef.current) setProgress({ done: i + 1, total: items.length });
      }

      const end = latestRef.current;
      if (imported > 0 && end.accountId === startedAccount) {
        void end.photos.upload();
        void end.engine.sync();
        if (mountedRef.current && getRequestAccount() === startedAccount) {
          if (imported <= LOG_LIMIT) said(`Imported ${plural(imported, 'item')} from Google Photos`, actionId);
          else toast(`Imported ${plural(imported, 'item')} from Google Photos`);
        }
      }
      if (mountedRef.current) {
        setResult({ vault, imported, had, failed, stopped: cancelledRef.current });
        setStage('done');
      }
    } catch (err) {
      if (mountedRef.current) {
        toast(err instanceof Error ? err.message : 'Google Photos import failed.');
        setStage('ready');
      }
    } finally {
      if (sessionIdRef.current === sid) {
        sessionIdRef.current = null;
        sessionAccountRef.current = null;
      }
      void closeGooglePhotosSession(sid, startedAccount).catch(() => undefined);
    }
  };

  const openPicker = async () => {
    if (opening) return;
    if (viewOnly) {
      toast(VIEW_ONLY_NOTE);
      return;
    }
    const startedAccount = accountId;
    const chosenVaultId = targetVaultId;
    setOpening(true);
    try {
      const session = await createGooglePhotosSession(startedAccount);
      if (!mountedRef.current || latestRef.current.accountId !== startedAccount || getRequestAccount() !== startedAccount) {
        void closeGooglePhotosSession(session.id, startedAccount).catch(() => undefined);
        return;
      }
      sessionIdRef.current = session.id;
      sessionAccountRef.current = startedAccount;
      setPickerUri(session.pickerUri);
      setStage('picking');
      const win = window.open(session.pickerUri, '_blank', 'noopener,noreferrer');
      setPopupBlocked(!win);

      let transientErrors = 0;
      const poll = async () => {
        if (!mountedRef.current || sessionIdRef.current !== session.id || latestRef.current.accountId !== startedAccount) return;
        let nextDelay = session.pollingIntervalMs;
        try {
          const res = await pollGooglePhotosSession(session.id, undefined, startedAccount);
          transientErrors = 0;
          if (!mountedRef.current || sessionIdRef.current !== session.id || latestRef.current.accountId !== startedAccount) return;
          if (res.ready) {
            const allItems = [...res.items];
            let nextToken = res.nextPageToken;
            // Fetch any remaining pages for large selections (>500 items).
            for (let extra = 0; extra < 4 && nextToken; extra++) {
              if (!mountedRef.current || sessionIdRef.current !== session.id || latestRef.current.accountId !== startedAccount) return;
              const more = await pollGooglePhotosSession(session.id, nextToken, startedAccount);
              allItems.push(...more.items);
              nextToken = more.nextPageToken;
            }
            if (!mountedRef.current || sessionIdRef.current !== session.id || latestRef.current.accountId !== startedAccount) return;
            if (!allItems.length) {
              toast('No photos were selected.');
              stopPolling();
              setStage('ready');
              return;
            }
            await importPickedItems(allItems, session.id, startedAccount, chosenVaultId);
            return;
          }
        } catch (err) {
          if (!mountedRef.current || sessionIdRef.current !== session.id) return;
          const isPermanent =
            err instanceof SyncAuthExpired ||
            (err instanceof SyncHttpError && (err.status === 400 || err.status === 404 || err.status === 409));
          if (err instanceof SyncHttpError && err.status === 409) {
            setStatus((prev) => ({ connected: false, email: null, configured: prev?.configured ?? true }));
          }
          const isTransient = !isPermanent && (err instanceof SyncOffline || (err instanceof SyncHttpError && (err.status === 429 || err.status >= 500)));
          if (isTransient && ++transientErrors <= 5) {
            nextDelay = Math.min(session.pollingIntervalMs * Math.pow(2, transientErrors), 30_000);
          } else {
            toast(err instanceof Error ? err.message : 'Google Photos picker session ended.');
            stopPolling();
            setStage('ready');
            return;
          }
        }
        if (mountedRef.current && sessionIdRef.current === session.id) {
          pollTimerRef.current = window.setTimeout(() => void poll(), nextDelay);
        }
      };
      pollTimerRef.current = window.setTimeout(() => void poll(), session.pollingIntervalMs);
    } catch (err) {
      if (err instanceof SyncHttpError && err.status === 409 && mountedRef.current) {
        setStatus((prev) => ({ connected: false, email: null, configured: prev?.configured ?? true }));
      }
      if (mountedRef.current) toast(err instanceof Error ? err.message : 'Could not open Google Photos picker.');
    } finally {
      if (mountedRef.current) setOpening(false);
    }
  };

  const pct = progress.total ? Math.min(100, Math.round((progress.done / progress.total) * 100)) : 0;

  return createPortal(
    <div className="dialog-backdrop" {...backdrop}>
      <div ref={dialogRef} className="dialog" role="dialog" aria-modal="true" aria-label="Import from Google Photos" style={{ maxWidth: 460 }}>
        <div className="dialog__head">
          <h2>Google Photos</h2>
          <button type="button" className="icon-btn" aria-label="Close" onClick={closeSafe}>
            <Icon name="close" size={18} />
          </button>
        </div>

        {!status && <p className="prose-note">Checking Google Photos connection…</p>}

        {status && !status.configured && (
          <p className="prose-note">
            Direct Google Photos picking requires Google OAuth credentials on the server. You can still import any Google Takeout ZIP via <strong>Import photo library</strong>.
          </p>
        )}

        {status && status.configured && !status.connected && (
          <div className="vault-gap">
            <p className="prose-note">
              Connect Google Photos to pick photos and videos directly — keeping original quality, dates taken, and locations without exporting a Takeout ZIP.
            </p>
            <div className="button-row">
              <button type="button" className="btn btn--primary" onClick={() => void connect()}>
                Connect Google Photos
              </button>
            </div>
          </div>
        )}

        {status?.connected && stage === 'ready' && (
          <div className="vault-gap">
            <div className="integration-bar">
              <span className="prose-note" style={{ margin: 0 }}>
                Connected{status.email ? ` as ${status.email}` : ''}
              </span>
              <button type="button" className="btn btn--quiet" disabled={opening} onClick={() => void disconnect()}>
                Disconnect
              </button>
            </div>
            {writableVaults.length > 0 ? (
              <>
                <label className="field-row">
                  <span className="field-row__label">Import into space</span>
                  <select value={targetVaultId} onChange={(e) => setTargetVaultId(e.target.value)}>
                    {writableVaults.map((v) => (
                      <option key={v.id} value={v.id}>
                        {v.name}
                      </option>
                    ))}
                  </select>
                </label>
                <div className="button-row">
                  <button type="button" className="btn btn--primary" disabled={!targetVaultId || opening} onClick={() => void openPicker()}>
                    {opening ? 'Opening Google Photos…' : 'Pick from Google Photos'}
                  </button>
                </div>
              </>
            ) : (
              <p className="prose-note">Unlock a writable space first to import photos into it.</p>
            )}
          </div>
        )}

        {stage === 'picking' && (
          <div className="vault-gap">
            <p className="prose-note">
              {popupBlocked
                ? 'Your browser blocked the Google Photos popup. Click below to open Google Photos, choose your items, and click Done.'
                : 'Waiting for your selection in Google Photos… Choose your photos or videos there and click Done.'}
            </p>
            <div className="button-row">
              {pickerUri && (
                <a className={popupBlocked ? 'btn btn--primary' : 'btn'} href={pickerUri} target="_blank" rel="noopener noreferrer">
                  {popupBlocked ? 'Open Google Photos' : 'Re-open Google Photos'}
                </a>
              )}
              <button
                type="button"
                className="btn btn--quiet"
                onClick={() => {
                  stopPolling();
                  setStage('ready');
                }}
              >
                Cancel
              </button>
            </div>
          </div>
        )}

        {stage === 'importing' && (
          <div className="vault-gap">
            <p className="prose-note">
              Downloading &amp; saving… {progress.done} of {progress.total}
            </p>
            <div className="dups-progress__track" role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
              <div className="dups-progress__fill" style={{ width: `${pct}%` }} />
            </div>
            <div className="button-row">
              <button type="button" className="btn" onClick={() => (cancelledRef.current = true)}>
                Stop
              </button>
            </div>
          </div>
        )}

        {stage === 'done' && result && (
          <div className="vault-gap">
            <p className="prose-note">
              {result.stopped ? 'Stopped early. ' : ''}
              Imported <strong>{plural(result.imported, 'item')}</strong>
              {result.had ? `, ${result.had} already here` : ''}
              {result.failed ? `, ${result.failed} skipped` : ''}.
            </p>
            <div className="button-row">
              {result.vault && (
                <button
                  type="button"
                  className="btn btn--primary"
                  onClick={() => {
                    onClose();
                    void navigate(spacePath(result.vault!));
                  }}
                >
                  Open {result.vault.name}
                </button>
              )}
              <button type="button" className="btn" onClick={onClose}>
                Done
              </button>
            </div>
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
}
