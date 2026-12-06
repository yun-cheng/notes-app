import { useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react';
import { createPortal } from 'react-dom';
import { useNavigate } from 'react-router';
import { canPostWithRole } from '../domain/chatSettings';
import { collectImportItems, type ImportPlan } from '../domain/photoImport';
import { count as plural } from '../domain/plural';
import type { JSONNode, Vault } from '../domain/types';
import { RAW_ACCEPT } from '../photos/raw';
import { useCards } from '../state/CardsContext';
import { useBackToClose } from './backStack';
import { Icon } from './Icon';
import { spacePath } from './paths';
import { useToast } from './Toast';
import { useBackdropClose } from './useBackdrop';
import { useUndo } from './useUndo';

const NEW_SPACE = '__new__';
const PICK_ACCEPT = `.zip,application/zip,application/x-zip-compressed,image/*,.heic,.heif,${RAW_ACCEPT},video/*,.json,application/json`;

type Stage = 'pick' | 'review' | 'importing' | 'done';

/**
 * Guided bulk photo & video library importer (since 2026-12-06): accepts a Google Takeout ZIP or folder (keeping
 * `.json` sidecar dates taken, places, captions, and favourites), an iCloud Photos export (pairing Live Photo stills
 * with companion `.MOV` clips), or any local folder, creating pure media entries in one undoable action.
 */
export function PhotoLibraryImport({ defaultVaultId, onClose }: { defaultVaultId?: string; onClose: () => void }) {
  const { repo, photos, engine, accountId, vaults, locked } = useCards();
  const navigate = useNavigate();
  const toast = useToast();
  const { said } = useUndo();

  const [stage, setStage] = useState<Stage>('pick');
  const [reading, setReading] = useState(false);
  const [plan, setPlan] = useState<ImportPlan | null>(null);
  const [progress, setProgress] = useState({ done: 0, total: 0, current: '' });
  const [result, setResult] = useState<{ imported: number; failed: number; cancelled: boolean; vault: Vault } | null>(null);

  const cancelledRef = useRef(false);
  const filesInput = useRef<HTMLInputElement>(null);
  const folderInput = useRef<HTMLInputElement>(null);

  const writableVaults = useMemo(
    () => vaults.filter((v) => !locked.has(v.id) && !v.withheld && canPostWithRole(v.role, v.chat)),
    [vaults, locked],
  );

  const initialTarget = useMemo(() => {
    if (defaultVaultId && writableVaults.some((v) => v.id === defaultVaultId)) return defaultVaultId;
    const photoSpace = writableVaults.find((v) => v.chat?.defaultLayout === 'photos');
    return photoSpace?.id ?? writableVaults[0]?.id ?? NEW_SPACE;
  }, [defaultVaultId, writableVaults]);

  const [targetId, setTargetId] = useState(initialTarget);
  useEffect(() => {
    setTargetId((cur) => (cur === NEW_SPACE || writableVaults.some((v) => v.id === cur) ? cur : initialTarget));
  }, [initialTarget, writableVaults]);

  const closeSafe = () => {
    if (stage === 'importing') {
      cancelledRef.current = true;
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
    if (!plan || !plan.items.length) return;
    cancelledRef.current = false;
    setStage('importing');
    setProgress({ done: 0, total: plan.items.length, current: '' });

    let vault: Vault | undefined = writableVaults.find((v) => v.id === targetId);
    if (!vault) {
      try {
        const created = await repo.createVaultLocal(accountId, { name: 'Imported photos', pin: null, encryption: null });
        await repo.updateVaultLocal(created.id, { chat: { defaultLayout: 'photos' } });
        void engine.sync();
        vault = { ...created, chat: { defaultLayout: 'photos' } };
      } catch {
        toast("Couldn't create the new space.");
        setStage('review');
        return;
      }
    }

    const sharePlaces = !!photos.places?.sharesPlaces(vault.id);
    const drafts: { content: JSONNode; media: 'photo' | 'video' }[] = [];
    let failed = 0;

    for (let i = 0; i < plan.items.length; i++) {
      if (cancelledRef.current) break;
      const item = plan.items[i];
      setProgress({ done: i, total: plan.items.length, current: item.file.name });
      try {
        const captionNode: JSONNode[] = item.meta?.description
          ? [{ type: 'paragraph', content: [{ type: 'text', text: item.meta.description }] }]
          : [];

        if (item.kind === 'photo') {
          const { id, width, height, facts, place } = await photos.addPhoto(item.file, vault.id, {
            sharePlaces,
            motionVideo: item.motionVideo,
          });
          const mergedPlace =
            item.meta?.lat != null && item.meta?.lng != null
              ? { ...(place ?? {}), lat: item.meta.lat, lng: item.meta.lng }
              : place;
          if (mergedPlace) await photos.places?.put(id, vault.id, mergedPlace);

          const mergedFacts = {
            ...facts,
            ...(item.meta?.taken ? { taken: item.meta.taken } : {}),
            ...(item.meta?.favorite ? { favorite: true } : {}),
          };
          const node: JSONNode = {
            type: 'photo',
            attrs: { id, ...(width && height ? { width, height } : {}), ...mergedFacts },
          };
          drafts.push({ content: { type: 'doc', content: [node, ...captionNode] }, media: 'photo' });
        } else {
          const { place, ...attrs } = await photos.addVideo(item.file, vault.id, { sharePlaces });
          const mergedPlace =
            item.meta?.lat != null && item.meta?.lng != null
              ? { ...(place ?? {}), lat: item.meta.lat, lng: item.meta.lng }
              : place;
          if (mergedPlace) await photos.places?.put(attrs.id, vault.id, mergedPlace);

          const node: JSONNode = {
            type: 'file',
            attrs: {
              ...attrs,
              ...(item.meta?.taken ? { taken: item.meta.taken } : {}),
              ...(item.meta?.favorite ? { favorite: true } : {}),
            },
          };
          drafts.push({ content: { type: 'doc', content: [node, ...captionNode] }, media: 'video' });
        }
      } catch {
        failed++;
      }
      setProgress({ done: i + 1, total: plan.items.length, current: item.file.name });
    }

    const imported = drafts.length;
    if (imported > 0) {
      // Request all creates synchronously under one `repo.action()` so a single Undo reverts the whole import.
      const action = repo.action();
      await Promise.all(
        drafts.map((d) =>
          repo.createNote({
            title: '',
            content: d.content,
            tags: [],
            vaultId: vault.id,
            media: d.media,
          }),
        ),
      );
      void photos.upload();
      said(`Imported ${plural(imported, 'item')} into ${vault.name}`, action);
    }
    setResult({ imported, failed, cancelled: cancelledRef.current, vault });
    setStage('done');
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
              Bring in a <strong>Google Takeout</strong> ZIP or folder (keeping dates taken, places, captions and favourites from its <code>.json</code> files), an <strong>iCloud Photos</strong> export (pairing Live Photos automatically), or any local folder.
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
              <select aria-label="Import into space" value={targetId} onChange={(e) => setTargetId(e.target.value)}>
                {writableVaults.map((v) => (
                  <option key={v.id} value={v.id}>
                    {v.name}
                  </option>
                ))}
                <option value={NEW_SPACE}>+ New “Imported photos” space</option>
              </select>
            </label>
            <p className="prose-note">
              Each photo or video becomes its own entry in that space and uploads to your Google Drive in the background. You can undo the whole import in one step.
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
              <button type="button" className="btn btn--quiet" onClick={() => (cancelledRef.current = true)}>
                Stop
              </button>
            </div>
          </div>
        )}

        {stage === 'done' && result && (
          <div className="photo-import__body">
            <p className="photo-import__done" role="status">
              {result.cancelled ? 'Import stopped. ' : ''}
              Imported {plural(result.imported, 'item')} into <strong>{result.vault.name}</strong>.
              {result.failed > 0 ? ` ${plural(result.failed, 'file')} couldn’t be read.` : ''}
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
