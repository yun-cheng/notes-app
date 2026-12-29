import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { canMaintainVault, canWriteIn, permissions } from '../domain/access';
import { daysLeft, isFile, TRASH_DAYS, type StoredAttachment } from '../domain/attachments';
import { displayTitle, isMotion, isOriginal, isPoster, isVideo, motionId, originalId, posterId, type PhotoFacts } from '../domain/content';
import type { JSONNode } from '../domain/types';
import { useCards, useServices } from '../state/CardsContext';
import { SyncOffline } from '../sync/engine';
import { PhotoViewer } from './Attachments';
import { usePhotoUrl } from './editor/photo';
import { extensionLabel, fileIcon, showsInTab, useFileActions } from './files';
import { fileSize } from '../photos/service';
import { readPhotoFacts } from '../photos/exif';
import { Icon } from './Icon';
import { useToast } from './Toast';
import { useViewOnly, VIEW_ONLY_NOTE } from './viewOnly';
import { VideoMark } from './video';

const isVideoItem = (a: StoredAttachment) => isVideo(a);
/** What the server kept of a video's shape and length, for its block when it's put back. */
const videoFacts = (a: StoredAttachment) => ({ ...(a.width && a.height ? { width: a.width, height: a.height } : {}), ...(a.duration ? { duration: a.duration } : {}) });

/**
 * Photos, videos and files taken out of every entry, on the Trash page (a video's still goes with it): each with the entry it was in and the days left
 * before it's deleted, to Google Drive's trash. Restore puts it back at the end of that entry, or in a new note when
 * the entry can't take it; Delete forever, pressed twice, deletes it now. Asks for a fresh check when it opens.
 * `vaultId` narrows it to one vault, as the sidebar's vault does the Trash.
 */
export function TrashedAttachments({ vaultId }: { vaultId?: string }) {
  const { attachments, vaults, locked, keyring } = useCards();
  const { trash, problem } = useSyncExternalStore(attachments.subscribe, attachments.getState);
  const [viewing, setViewing] = useState<number | null>(null);
  useEffect(() => void attachments.sweep(true), [attachments]);

  const vaultById = new Map(vaults.map((v) => [v.id, v]));
  // A video's still goes where the video goes, and a photo's original/motion clip where the photo goes, so none is listed on its own.
  // Attachments in locked, withheld, unknown, or unkeyed E2EE spaces stay hidden until unlocked and accessible.
  const shown = (trash ?? []).filter((a) => {
    const v = vaultById.get(a.vault_id);
    if (!v || locked.has(v.id) || v.withheld || (v.encryption && !keyring.key(v.id))) return false;
    return (!vaultId || a.vault_id === vaultId) && !isPoster(a.id) && !isOriginal(a.id) && !isMotion(a.id);
  });
  if (!shown.length) return null;
  const photos = shown.filter((a) => !isFile(a));
  const canRestoreAttachment = (a: StoredAttachment) => {
    const vault = vaultById.get(a.vault_id);
    return !!vault && canWriteIn(vault, locked) && (!vault.encryption || !!keyring.key(vault.id));
  };
  const canDeleteAttachment = (a: StoredAttachment) => {
    const vault = vaultById.get(a.vault_id);
    return !!vault && canMaintainVault(vault, locked);
  };

  return (
    <section className="section trash-held" aria-label="Photos and files in the Trash">
      <h2>Photos and files</h2>
      <p className="trash-held__note">
        Taken out of their entries. Each is deleted {TRASH_DAYS} days after. Google Drive then keeps it in its own trash for 30 days.
        {problem === 'offline' && ' Offline: this may not be the latest.'}
      </p>
      <ul className="trash-held__items">
        {shown.map((a) => (
          <TrashedItem
            key={a.id}
            item={a}
            canRestore={canRestoreAttachment(a)}
            canDelete={canDeleteAttachment(a)}
            onView={() => setViewing(photos.indexOf(a))}
          />
        ))}
      </ul>
      {viewing !== null && photos[viewing] && <PhotoViewer ids={photos.map((p) => p.id)} start={viewing} onClose={() => setViewing(null)} />}
    </section>
  );
}

function TrashedItem({ item, canRestore, canDelete, onView }: { item: StoredAttachment; canRestore: boolean; canDelete: boolean; onView: () => void }) {
  const { index, attachments } = useCards();
  const { trash } = useSyncExternalStore(attachments.subscribe, attachments.getState);
  const still = isVideoItem(item) && trash?.some((a) => a.id === posterId(item.id)) ? posterId(item.id) : null;
  const putBack = usePutBack();
  const deleteForever = useDeleteForever();
  const from = item.trashed_from ? index.byId.get(item.trashed_from) : undefined;
  const left = daysLeft(item.trashed_at!, Date.now());
  const file = isFile(item);
  return (
    <li className="trash-held__item">
      {still ? (
        <TrashedVideo item={item} still={still} />
      ) : file ? (
        <TrashedFile item={item} />
      ) : (
        <button type="button" className="trash-held__thumb" aria-label="Show the photo" onClick={onView}>
          <TrashedPhoto id={item.id} />
        </button>
      )}
      <span className="trash-held__from" title={from ? displayTitle(from) || 'Untitled' : undefined}>
        {from ? `From “${displayTitle(from) || 'Untitled'}”` : 'From an entry'}
      </span>
      <span className="trash-held__left">{left === 0 ? 'Deleted at the next check' : left === 1 ? '1 day left' : `${left} days left`}</span>
      {(canRestore || canDelete) && (
        <span className="trash-held__actions">
          {canRestore && (
            <button type="button" className="btn" onClick={() => void putBack(item)}>
              <Icon name="undo" size={16} />
              Restore
            </button>
          )}
          {canDelete && <ConfirmDelete what={isVideoItem(item) ? 'video' : file ? 'file' : 'photo'} onDelete={() => void deleteForever(item)} />}
        </span>
      )}
    </li>
  );
}

/** A file, as a tile the size of a photo's: its kind, name and size, pressed to open or download it. */
function TrashedFile({ item }: { item: StoredAttachment }) {
  const act = useFileActions();
  const file = { id: item.id, name: item.name ?? 'Untitled', mime: item.mime, size: item.size };
  return (
    <button type="button" className="trash-held__thumb trash-held__file" title={showsInTab(file.mime) ? `Open ${file.name}` : `Download ${file.name}`} onClick={() => void act(file)}>
      <span className="file-chip__icon" aria-hidden="true">
        <Icon name={fileIcon(file)} size={18} />
      </span>
      <span className="trash-held__file-name">{file.name}</span>
      <span className="trash-held__file-detail">
        {fileSize(file.size)} · {extensionLabel(file.name)}
      </span>
    </button>
  );
}

/** A video, as its still with its mark, pressed to open it in a tab of its own. */
function TrashedVideo({ item, still }: { item: StoredAttachment; still: string }) {
  const act = useFileActions();
  const name = item.name ?? 'Video';
  return (
    <button type="button" className="trash-held__thumb thumb--video" title={`Open ${name}`} onClick={() => void act({ id: item.id, name, mime: item.mime, size: item.size })}>
      <TrashedPhoto id={still} />
      <VideoMark duration={item.duration} />
    </button>
  );
}

function TrashedPhoto({ id }: { id: string }) {
  const { url } = usePhotoUrl(id, 400);
  const [broken, setBroken] = useState(false);
  useEffect(() => {
    setBroken(false);
  }, [url]);
  return url && !broken ? (
    <img src={url} alt="" draggable={false} onError={() => setBroken(true)} />
  ) : (
    <Icon name="image" size={20} />
  );
}

/** Delete forever, pressed twice: the first press asks, for a few seconds; it can't be undone. */
function ConfirmDelete({ what, onDelete }: { what: string; onDelete: () => void }) {
  const [asking, setAsking] = useState(false);
  useEffect(() => {
    if (!asking) return;
    const timer = setTimeout(() => setAsking(false), 4000);
    return () => clearTimeout(timer);
  }, [asking]);
  return asking ? (
    <button type="button" className="btn btn--danger" onClick={onDelete} onBlur={() => setAsking(false)} autoFocus>
      Delete for good?
    </button>
  ) : (
    <button type="button" className="icon-btn" aria-label={`Delete this ${what} forever`} title="Delete forever. Google Drive keeps it in its own trash for 30 days" onClick={() => setAsking(true)}>
      <Icon name="trash" />
    </button>
  );
}

/** Puts a photo or file back: at the end of the entry it was in, or in a new note in its vault when that can't take it. */
function usePutBack() {
  const { repo, attachments, photos } = useCards();
  const { latest, keyring } = useServices();
  const viewOnly = useViewOnly();
  const viewOnlyRef = useRef(viewOnly);
  viewOnlyRef.current = viewOnly;
  const toast = useToast();
  return async (a: StoredAttachment) => {
    const checkVault = () => {
      if (viewOnlyRef.current) {
        toast(VIEW_ONLY_NOTE);
        return null;
      }
      const snap = latest();
      const v = snap.vaults.find((x) => x.id === a.vault_id);
      if (!v || !canWriteIn(v, snap.locked) || (v.encryption && !keyring.key(v.id))) {
        toast('Unlock or check access to this space before restoring.');
        return null;
      }
      return snap;
    };
    if (!checkVault()) return;
    // A video comes back with its still, if that's in the Trash with it.
    const still = isVideoItem(a) && attachments.getState().trash?.some((t) => t.id === posterId(a.id)) ? posterId(a.id) : null;
    // A photo comes back with its original, and what that says of when and how it was taken.
    const kept = isFile(a) ? undefined : attachments.getState().trash?.find((t) => t.id === originalId(a.id));
    const keptMotion = isFile(a) ? undefined : attachments.getState().trash?.find((t) => t.id === motionId(a.id));
    // Where it was taken isn't put in the entry: its own record (`PhotoPlaces`) keeps it, by the photo's ID.
    const { place: _place, ...facts }: PhotoFacts = kept ? await photos.blob(kept.id).then((b): Promise<PhotoFacts> | PhotoFacts => (b ? readPhotoFacts(b) : {}), (): PhotoFacts => ({})) : {};
    const snap = checkVault();
    if (!snap) return;
    const original = kept && { id: kept.id, name: kept.name ?? 'Photo', mime: kept.mime, size: kept.size, width: kept.width ?? null, height: kept.height ?? null };
    const motion = keptMotion && { id: keptMotion.id, mime: keptMotion.mime, size: keptMotion.size, ...(keptMotion.duration ? { duration: keptMotion.duration } : {}) };
    const node: JSONNode = isFile(a)
      ? { type: 'file', attrs: { id: a.id, name: a.name ?? 'Untitled', mime: a.mime, size: a.size, ...(still ? { poster: still } : {}), ...(isVideoItem(a) ? videoFacts(a) : {}) } }
      : { type: 'photo', attrs: { id: a.id, ...(a.width && a.height ? { width: a.width, height: a.height } : {}), ...facts, ...(original ? { original } : {}), ...(motion ? { motion } : {}) } };
    const from = a.trashed_from ? snap.index.byId.get(a.trashed_from) : undefined;
    // Only re-attach into `from` if it is still in the SAME vault (prevents E2EE/plain cross-vault attachment corruption) and not a read-only feed post.
    if (
      from &&
      from.type !== 'tag' &&
      !from.deleted &&
      !from.feed &&
      from.vaultId === a.vault_id &&
      permissions(from, snap.vaults, snap.shared).edit
    ) {
      await repo.update(from.id, { content: { ...from.content, content: [...(from.content.content ?? []), node] } });
      toast(`Put back in “${displayTitle(from) || 'Untitled'}”`);
    } else {
      await repo.createNote({ vaultId: a.vault_id, content: { type: 'doc', content: [node] } });
      toast('Put back, in a new note');
    }
    await attachments.restore(a.id);
    if (still) await attachments.restore(still);
    if (original) await attachments.restore(original.id);
    if (motion) await attachments.restore(motion.id);
  };
}

function useDeleteForever() {
  const { attachments } = useCards();
  const { latest } = useServices();
  const viewOnly = useViewOnly();
  const viewOnlyRef = useRef(viewOnly);
  viewOnlyRef.current = viewOnly;
  const toast = useToast();
  return async (a: StoredAttachment) => {
    if (viewOnlyRef.current) return toast(VIEW_ONLY_NOTE);
    const snap = latest();
    const vault = snap.vaults.find((v) => v.id === a.vault_id);
    if (!vault || !canMaintainVault(vault, snap.locked)) {
      toast('Unlock or check access to this space first.');
      return;
    }
    const what = isVideoItem(a) ? 'video' : isFile(a) ? 'file' : 'photo';
    try {
      const result = await attachments.deleteForever(a.id);
      // Its still, original or motion clip with it.
      for (const along of [posterId(a.id), originalId(a.id), motionId(a.id)])
        if ((result === 'ok' || result === 'gone') && attachments.getState().trash?.some((t) => t.id === along)) await attachments.deleteForever(along).catch(() => undefined);
      toast(
        result === 'ok' || result === 'gone'
          ? `Deleted the ${what} for good`
          : result === 'in_use'
            ? `It's in an entry again, so the ${what} was kept`
            : result === 'needs_drive'
              ? "Google Drive isn't connected for its space's owner, so it can't be deleted yet"
              : `Couldn't delete the ${what}. Try again later.`,
      );
    } catch (err) {
      toast(err instanceof SyncOffline ? `You're offline. Delete the ${what} when you're back online.` : `Couldn't delete the ${what}. Try again later.`);
    }
  };
}
