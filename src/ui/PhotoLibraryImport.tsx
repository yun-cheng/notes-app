import { useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react';
import { createPortal } from 'react-dom';
import { useNavigate } from 'react-router';
import { VaultSealed } from '../crypto/keyring';
import { toBase64 } from '../domain/base64';
import { canPostWithRole, isFeedSpace, slowSecondsFor } from '../domain/chatSettings';
import { fileAttachments, photoOriginals } from '../domain/content';
import { collectImportItems, takenFrom, type ImportPlan } from '../domain/photoImport';
import { count as plural } from '../domain/plural';
import type { JSONNode, Vault } from '../domain/types';
import { RAW_ACCEPT } from '../photos/raw';
import { MAX_VIDEO_BYTES, VaultClosed } from '../photos/service';
import { useCards } from '../state/CardsContext';
import { LOG_LIMIT } from '../storage/repository';
import { useBackToClose } from './backStack';
import { Icon } from './Icon';
import { spacePath } from './paths';
import { authorForVault } from './spaceMembers';
import { useToast } from './Toast';
import { useBackdropClose } from './useBackdrop';
import { useAuthor } from './useSaveEntry';
import { useUndo } from './useUndo';
import { useViewOnly, VIEW_ONLY_NOTE } from './viewOnly';

const NEW_SPACE = '__new__';
const PICK_ACCEPT = `.zip,application/zip,application/x-zip-compressed,image/*,.heic,.heif,${RAW_ACCEPT},video/*,.json,application/json`;
const isQuotaError = (err: unknown) => /quota/i.test(`${(err as { name?: unknown })?.name ?? ''} ${(err as { message?: unknown })?.message ?? ''}`);

type Stage = 'pick' | 'review' | 'importing' | 'done';

/**
 * Guided bulk photo & video library importer (since 2026-12-06): accepts a Google Takeout ZIP or folder (keeping
 * `.json` sidecar dates taken, places, captions, and favorites), an iCloud Photos export (pairing Live Photo stills
 * with companion `.MOV` clips), or any local folder, saving a pure media entry for each as it goes.
 */
export function PhotoLibraryImport({ defaultVaultId, onClose }: { defaultVaultId?: string; onClose: () => void }) {
  const { repo, photos, engine, accountId, vaults, locked, locks, keyring, index } = useCards();
  const author = useAuthor();
  const viewOnly = useViewOnly();
  const navigate = useNavigate();
  const toast = useToast();
  const { said } = useUndo();

  const [stage, setStage] = useState<Stage>('pick');
  const [reading, setReading] = useState(false);
  const [plan, setPlan] = useState<ImportPlan | null>(null);
  const [progress, setProgress] = useState({ done: 0, total: 0, current: '' });
  const [result, setResult] = useState<{ imported: number; failed: number; had: number; cancelled: boolean; vault: Vault } | null>(null);

  const mountedRef = useRef(true);
  const inFlightRef = useRef(false);
  const cancelledRef = useRef(false);
  // Ends a wait for uploads, so Stop doesn't wait behind a long video.
  const wakeRef = useRef<() => void>(() => {});
  const stop = () => {
    cancelledRef.current = true;
    wakeRef.current();
  };
  const filesInput = useRef<HTMLInputElement>(null);
  const folderInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      stop();
    };
  }, []);

  const writableVaults = useMemo(
    // Not one whose slow mode would refuse all but the first, and not an encrypted space whose key isn't loaded.
    () =>
      vaults.filter(
        (v) =>
          !locked.has(v.id) &&
          !v.withheld &&
          (!v.encryption || !!keyring.key(v.id)) &&
          !isFeedSpace(v) &&
          canPostWithRole(v.role, v.chat) &&
          !slowSecondsFor(v.role, v.chat),
      ),
    [vaults, locked, keyring],
  );

  const isVaultClosedLive = (v: Vault) =>
    (v.lock !== 'none' && !locks.getOpen().has(v.id)) || (!!v.encryption && !keyring.key(v.id));

  const initialTarget = useMemo(() => {
    if (defaultVaultId && writableVaults.some((v) => v.id === defaultVaultId)) return defaultVaultId;
    const photoSpace = writableVaults.find((v) => v.chat?.defaultLayout === 'photos');
    return photoSpace?.id ?? writableVaults[0]?.id ?? NEW_SPACE;
  }, [defaultVaultId, writableVaults]);

  const [targetId, setTargetId] = useState(initialTarget);
  const userPickedTargetRef = useRef(false);
  useEffect(() => {
    // Only auto-pick a default before the user explicitly selected a destination; never silently retarget a locked space.
    if (!userPickedTargetRef.current && targetId !== NEW_SPACE && !writableVaults.some((v) => v.id === targetId)) {
      setTargetId(initialTarget);
    }
  }, [initialTarget, targetId, writableVaults]);

  const closeSafe = () => {
    if (stage === 'importing') {
      stop();
      return;
    }
    onClose();
  };

  const backdrop = useBackdropClose(closeSafe);
  useBackToClose(closeSafe);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopImmediatePropagation();
      closeSafe();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stage, onClose]);

  const handlePicked = async (e: ChangeEvent<HTMLInputElement>) => {
    const picked = [...(e.target.files ?? [])];
    e.target.value = '';
    if (!picked.length) return;
    setReading(true);
    try {
      const next = await collectImportItems(picked);
      if (!next.items.length) {
        toast('No photos or videos were found in what you picked.');
        return;
      }
      setPlan(next);
      setStage('review');
    } catch (err) {
      toast(err instanceof Error ? err.message : "Couldn't read those files.");
    } finally {
      setReading(false);
    }
  };

  const startImport = async () => {
    if (!plan || !plan.items.length || inFlightRef.current) return;
    if (viewOnly) {
      toast(VIEW_ONLY_NOTE);
      return;
    }
    inFlightRef.current = true;
    cancelledRef.current = false;
    setStage('importing');
    setProgress({ done: 0, total: plan.items.length, current: '' });

    try {
      let vault: Vault | undefined;
      if (targetId === NEW_SPACE) {
        try {
          const created = await repo.createVaultLocal(accountId, { name: 'Imported photos', pin: null, encryption: null });
          await repo.updateVaultLocal(created.id, { chat: { defaultLayout: 'photos' } });
          void engine.sync();
          vault = { ...created, chat: { defaultLayout: 'photos' } };
        } catch {
          if (mountedRef.current) {
            toast("Couldn't create the new space.");
            setStage('review');
          }
          return;
        }
      } else {
        // Never silently create an unencrypted space if the chosen destination space locked or became unavailable.
        vault = writableVaults.find((v) => v.id === targetId);
        if (!vault || isVaultClosedLive(vault)) {
          if (mountedRef.current) {
            toast('Unlock the chosen space (or pick another destination) before importing.');
            setStage('review');
          }
          return;
        }
      }

      const vaultAuthor = authorForVault(author, vault);
      let failed = 0;
      let had = 0;
      let imported = 0;
      let action = '';
      // What's in the space already, by name and size: an import stopped partway goes on from there when it's run again,
      // and a photo Takeout has in an album too comes in once. What was undone or deleted since comes in again.
      const key = (name: string, size: number | null | undefined) => `${name}|${size}`;
      const here = new Set<string>();
      const live = new Set<string>();
      for (const card of index.live) {
        if (card.type === 'tag' || card.vaultId !== vault.id) continue;
        live.add(card.id);
        for (const f of [...photoOriginals(card.content), ...fileAttachments(card.content)]) here.add(key(f.name, f.size));
      }
      // A small PNG, WebP or GIF is kept as it is, without its name: this device remembers its entry, by a hash of the
      // name, so an encrypted space's file names aren't left readable.
      const unnamedKey = `photo-import:${vault.id}`;
      const unnamed = ((await repo.getMeta(unnamedKey).catch(() => undefined)) ?? {}) as Record<string, string>;
      const hashed = async (text: string) => toBase64(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${vault.id}|${text}`))).slice(0, 12));

      for (let i = 0; i < plan.items.length; i++) {
        if (cancelledRef.current || !mountedRef.current) break;
        if (isVaultClosedLive(vault)) {
          cancelledRef.current = true;
          toast(`“${vault.name}” was locked. Import stopped early.`);
          break;
        }
        const item = plan.items[i];
        if (mountedRef.current) setProgress({ done: i, total: plan.items.length, current: item.file.name });
        const name = key(item.file.name, item.file.size);
        const hash = item.kind === 'photo' ? await hashed(name) : '';
        if (here.has(name) || live.has(unnamed[hash])) {
          had++;
          if (mountedRef.current) setProgress({ done: i + 1, total: plan.items.length, current: item.file.name });
          continue;
        }
        try {
          if (item.file.size > MAX_VIDEO_BYTES) {
            failed++;
            if (mountedRef.current) setProgress({ done: i + 1, total: plan.items.length, current: item.file.name });
            continue;
          }
          const { file, motionVideo } = await item.open();
          if (cancelledRef.current || !mountedRef.current) break;
          const caption: JSONNode[] = item.meta?.description ? [{ type: 'paragraph', content: [{ type: 'text', text: item.meta.description }] }] : [];
          const at = item.meta?.lat != null && item.meta?.lng != null ? { lat: item.meta.lat, lng: item.meta.lng } : undefined;
          const { node } = await photos.addBlock(item.kind, file, vault.id, { motionVideo, at });
          const taken = takenFrom(node.attrs?.taken as string | undefined, item.meta?.taken);
          node.attrs = { ...node.attrs, ...(taken ? { taken } : {}), ...(item.meta?.favorite ? { favorite: true } : {}) };
          // Its entry is saved with it, on the day it was taken, so stopping partway, or closing the page, keeps what's
          // in; all of it one action to undo.
          const when = taken ? Date.parse(taken) : NaN;
          action = repo.action({ more: action || undefined });
          const card = await repo.createNote({ title: '', content: { type: 'doc', content: [node, ...caption] }, tags: [], vaultId: vault.id, media: item.kind, author: vaultAuthor, ...(Number.isFinite(when) ? { createdAt: when } : {}) });
          here.add(name);
          if (item.kind === 'photo' && !node.attrs?.original) {
            unnamed[hash] = card.id;
            await repo.setMeta(unnamedKey, unnamed).catch(() => undefined);
          }
          imported++;
        } catch (err) {
          if (err instanceof VaultSealed || err instanceof VaultClosed) {
            cancelledRef.current = true;
            toast(`“${vault.name}” was locked. Import stopped early.`);
            break;
          }
          failed++;
          if (isQuotaError(err)) {
            toast('This device is out of space. Run the import again once there’s room: it goes on from here.');
            failed += plan.items.length - i - 1;
            cancelledRef.current = true;
            break;
          }
        }
        if (mountedRef.current) setProgress({ done: i + 1, total: plan.items.length, current: item.file.name });
        // Sent up as it goes, so the device holds a few at a time rather than the whole library.
        if (imported > 0 && imported % 10 === 0 && !cancelledRef.current && mountedRef.current) {
          await Promise.race([photos.upload().catch(() => undefined), new Promise<void>((done) => (wakeRef.current = done))]);
        }
      }

      if (imported > 0) {
        void photos.upload();
        void engine.sync();
        // Only the newest changes are kept to undo: past that, Undo would take back some of it and leave the rest.
        const text = `Imported ${plural(imported, 'item')} into ${vault.name}`;
        if (imported <= LOG_LIMIT) said(text, action);
        else toast(text);
      }
      if (mountedRef.current) {
        setResult({ imported, failed, had, cancelled: cancelledRef.current, vault });
        setStage('done');
      }
    } catch (err) {
      if (mountedRef.current) {
        toast(err instanceof Error ? err.message : 'Photo import failed.');
        setStage('review');
      }
    } finally {
      inFlightRef.current = false;
    }
  };

  const pct = progress.total ? Math.round((progress.done / progress.total) * 100) : 0;

  return createPortal(
    <div className="dialog-backdrop" {...backdrop}>
      <div className="dialog photo-import" role="dialog" aria-modal="true" aria-label="Import photo library">
        <div className="dialog__head">
          <h2>Import photo library</h2>
          <button type="button" className="icon-btn" aria-label="Close" onClick={closeSafe}>
            <Icon name="close" size={18} />
          </button>
        </div>

        <input
          ref={folderInput}
          type="file"
          multiple
          hidden
          // @ts-expect-error non-standard directory picker attribute supported across Chromium/WebKit/Firefox
          webkitdirectory=""
          onChange={(e) => void handlePicked(e)}
        />
        <input
          ref={filesInput}
          type="file"
          multiple
          accept={PICK_ACCEPT}
          hidden
          onChange={(e) => void handlePicked(e)}
        />

        {stage === 'pick' && (
          <div className="photo-import__body">
            <p className="prose-note">
              Bring in a <strong>Google Takeout</strong> ZIP or folder (keeping dates taken, places, captions and favorites from its <code>.json</code> files), an <strong>iCloud Photos</strong> export (pairing Live Photos automatically), or any local folder.
            </p>
            {reading ? (
              <p className="photo-import__reading" role="status">
                Reading files and pairing metadata…
              </p>
            ) : (
              <div className="photo-import__picks">
                <button type="button" className="btn btn--primary" onClick={() => folderInput.current?.click()}>
                  <Icon name="folder" size={16} />
                  Choose folder
                </button>
                <button type="button" className="btn" onClick={() => filesInput.current?.click()}>
                  <Icon name="attach" size={16} />
                  Choose ZIP or files
                </button>
              </div>
            )}
          </div>
        )}

        {stage === 'review' && plan && (
          <div className="photo-import__body">
            <div className="photo-import__stats" role="status">
              {plan.photos > 0 && <span className="photo-import__stat">{plural(plan.photos, 'photo')}</span>}
              {plan.videos > 0 && <span className="photo-import__stat">{plural(plan.videos, 'video')}</span>}
              {plan.livePhotos > 0 && <span className="photo-import__stat">{plural(plan.livePhotos, 'Live Photo')}</span>}
              {plan.withSidecar > 0 && (
                <span className="photo-import__stat photo-import__stat--accent">
                  {plan.withSidecar} with Takeout dates/places
                </span>
              )}
              {plan.skipped > 0 && <span className="photo-import__stat photo-import__stat--muted">{plan.skipped} non-media skipped</span>}
            </div>
            <label className="field-row">
              <span className="field-row__label">Import into space</span>
              <select
                aria-label="Import into space"
                value={targetId}
                onChange={(e) => {
                  userPickedTargetRef.current = true;
                  setTargetId(e.target.value);
                }}
              >
                {writableVaults.map((v) => (
                  <option key={v.id} value={v.id}>
                    {v.name}
                  </option>
                ))}
                <option value={NEW_SPACE}>+ New “Imported photos” space</option>
              </select>
            </label>
            <p className="prose-note">
              Each photo or video becomes its own entry in that space and uploads to your Google Drive in the background. {plan.items.length <= LOG_LIMIT ? 'You can undo the whole import in one step. ' : ''}Stopped partway, run it again to go on from there.
            </p>
            <div className="photo-import__actions">
              <button type="button" className="btn btn--quiet" onClick={() => (setPlan(null), setStage('pick'))}>
                Back
              </button>
              <button type="button" className="btn btn--primary" onClick={() => void startImport()}>
                Import {plural(plan.items.length, 'item')}
              </button>
            </div>
          </div>
        )}

        {stage === 'importing' && (
          <div className="photo-import__body">
            <div className="dups-progress" role="status">
              <p>
                Importing {progress.done} of {progress.total}…
              </p>
              <div className="dups-progress__track" aria-hidden="true">
                <div className="dups-progress__fill" style={{ width: `${pct}%` }} />
              </div>
              {progress.current && <p className="prose-note photo-import__file">{progress.current}</p>}
            </div>
            <div className="photo-import__actions">
              <button type="button" className="btn btn--quiet" onClick={stop}>
                Stop
              </button>
            </div>
          </div>
        )}

        {stage === 'done' && result && (
          <div className="photo-import__body">
            <p className="photo-import__done" role="status">
              {result.cancelled ? 'Import stopped. ' : ''}
              {result.imported > 0 || !result.had ? `Imported ${plural(result.imported, 'item')} into ` : 'Nothing new for '}
              <strong>{result.vault.name}</strong>.
              {result.had > 0 ? ` ${plural(result.had, 'item')} ${result.had === 1 ? 'was' : 'were'} already there.` : ''}
              {result.failed > 0 ? ` ${plural(result.failed, 'file')} couldn’t be imported.` : ''}
            </p>
            <div className="photo-import__actions">
              <button type="button" className="btn btn--quiet" onClick={onClose}>
                Close
              </button>
              {result.imported > 0 && (
                <button
                  type="button"
                  className="btn btn--primary"
                  onClick={() => {
                    onClose();
                    void navigate(spacePath(result.vault));
                  }}
                >
                  Open {result.vault.name}
                </button>
              )}
            </div>
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
}
