import { useRef, useState, type DragEvent, type ReactNode } from 'react';
import { useNavigate } from 'react-router';
import { canPostWithRole, slowSecondsFor } from '../domain/chatSettings';
import { count as plural } from '../domain/plural';
import type { JSONNode, MediaKind } from '../domain/types';
import { isAudioFile, probeAudio } from '../photos/audio';
import { isHeicFile } from '../photos/heic';
import { pairLivePhotoFiles } from '../photos/motionPhoto';
import { ANDROID_LOCATION_NOTE, isAndroidBrowser, isRawFile, mediaPickerAccept } from '../photos/raw';
import { fileProblem } from '../photos/service';
import { isVideoFile } from '../photos/video';
import { useCards } from '../state/CardsContext';
import { PUSH_LIMIT } from '../sync/protocol';
import { useToast } from './Toast';
import { useAuthor } from './useSaveEntry';
import { useUndo } from './useUndo';
import { useViewOnly } from './viewOnly';

const isPicture = (f: File) => (f.type.startsWith('image/') && f.type !== 'image/svg+xml') || isHeicFile(f) || isRawFile(f);

export interface DirectUploadOptions {
  vaultId?: string;
  across?: boolean;
  tagId?: string;
  mode: 'media' | 'files';
}

export interface DirectUpload {
  /** Whether the user can add photos/files straight into this space. */
  canUpload: boolean;
  /** True while dragging files over the page. */
  dragging: boolean;
  /** Active batch upload progress, if any. */
  progress: { done: number; total: number } | null;
  /** Opens the native file picker. */
  pick: () => void;
  /** Hidden `<input type="file">` to mount inside the page. */
  input: ReactNode;
  /** Drag-and-drop handlers to spread on the page container. */
  dropProps: {
    onDragEnter: (e: DragEvent) => void;
    onDragOver: (e: DragEvent) => void;
    onDragLeave: (e: DragEvent) => void;
    onDrop: (e: DragEvent) => void;
  };
}

/**
 * Direct upload of photos/videos (on a space's Photos page) or files (on a space's Files page), creating one pure
 * media entry per file in a single undoable action (since 2026-12-06).
 */
export function useDirectUpload({ vaultId, across, tagId, mode }: DirectUploadOptions): DirectUpload {
  const { repo, photos, vaults, locked } = useCards();
  const author = useAuthor();
  const viewOnly = useViewOnly();
  const toast = useToast();
  const { said } = useUndo();
  const navigate = useNavigate();
  const picker = useRef<HTMLInputElement>(null);
  const dragDepth = useRef(0);
  const [dragging, setDragging] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);

  const vault = vaultId && !across ? vaults.find((v) => v.id === vaultId) : undefined;
  const canUpload = !!vault && !locked.has(vault.id) && !vault.withheld && !viewOnly && canPostWithRole(vault.role, vault.chat);

  const addFiles = async (rawFiles: File[]) => {
    if (!canUpload || !vault || !rawFiles.length) return;
    const paired = mode === 'media' ? pairLivePhotoFiles(rawFiles).filter(({ file }) => isPicture(file) || isVideoFile(file)) : rawFiles.map((file) => ({ file, motionVideo: undefined }));
    if (!paired.length) {
      toast('Only photos and videos can be added here.');
      return;
    }

    // Slow mode lets several through only as one message, saved together and sent in one push.
    const together = slowSecondsFor(vault.role, vault.chat) > 0;
    if (together && paired.length > PUSH_LIMIT) {
      toast(`Slow mode is on: add up to ${PUSH_LIMIT} at once.`);
      return;
    }
    const waiting: (() => Promise<unknown>)[] = [];

    const sharePlaces = !!photos.places?.sharesPlaces(vault.id);
    const visualCount = mode === 'media' ? paired.length : 0;
    const batch = visualCount > 1 ? crypto.randomUUID() : null;
    const tagIds = tagId ? [tagId] : [];
    let action = '';
    let saved = 0;
    let photoCount = 0;
    let videoCount = 0;
    let missingPlace = 0;
    setProgress({ done: 0, total: paired.length });

    try {
      for (let i = 0; i < paired.length; i++) {
        const { file, motionVideo } = paired[i];
        try {
          let media: MediaKind;
          let node: JSONNode;
          if (mode === 'media' && isPicture(file)) {
            const { id, width, height, facts, place } = await photos.addPhoto(file, vault.id, { sharePlaces, motionVideo });
            if (place) await photos.places?.put(id, vault.id, place);
            if (!place?.lat && !place?.lng) missingPlace++;
            media = 'photo';
            node = { type: 'photo', attrs: { id, ...(width && height ? { width, height } : {}), ...facts } };
            photoCount++;
          } else if (mode === 'media' && isVideoFile(file)) {
            const { place, ...attrs } = await photos.addVideo(file, vault.id, { sharePlaces });
            if (place) await photos.places?.put(attrs.id, vault.id, place);
            if (!place?.lat && !place?.lng) missingPlace++;
            media = 'video';
            node = { type: 'file', attrs: { ...attrs } };
            videoCount++;
          } else if (isAudioFile(file)) {
            const problem = fileProblem(file);
            if (problem) throw new Error(problem);
            const facts = await probeAudio(file);
            const attrs = await photos.addFile(file, vault.id, facts.duration ?? null);
            media = 'audio';
            node = { type: 'file', attrs: { ...attrs, ...(facts.peaks.length ? { peaks: facts.peaks } : {}) } };
          } else {
            const attrs = await photos.addFile(file, vault.id);
            media = 'file';
            node = { type: 'file', attrs };
          }
          // Saved one by one, as each is ready, all one action to undo.
          action = repo.action({ more: action || undefined });
          const group = action;
          const save = () => {
            repo.action({ more: group });
            return repo.createNote({ title: '', content: { type: 'doc', content: [node] }, tags: tagIds, vaultId: vault.id, media, batch, author });
          };
          if (together) waiting.push(save);
          else await save();
          saved++;
        } catch (err) {
          console.error('Direct upload failed', err, (err as { inner?: unknown })?.inner);
          toast(err instanceof Error ? err.message : `Couldn't add ${file.name}.`);
        }
        setProgress({ done: i + 1, total: paired.length });
      }
      for (const save of waiting) await save();
    } finally {
      setProgress(null);
    }

    if (!saved) return;
    const label =
      mode === 'files'
        ? `Added ${plural(saved, 'file')}`
        : photoCount === saved
          ? `Added ${plural(saved, 'photo')}`
          : videoCount === saved
            ? `Added ${plural(saved, 'video')}`
            : `Added ${plural(saved, 'item')}`;
    said(missingPlace > 0 && isAndroidBrowser() ? `${label} · ${ANDROID_LOCATION_NOTE}` : label, action);

    await photos.upload();
    const { problem } = photos.getState();
    if (problem === 'needs_drive') {
      toast('Kept on this device until Google Drive is connected.', { action: { label: 'Settings', run: () => void navigate('/settings/data') } });
    } else if (problem === 'not_configured') {
      toast("Kept on this device for now: storage isn't set up on the server yet.");
    }
  };

  const hasFiles = (e: DragEvent) => [...(e.dataTransfer?.types ?? [])].includes('Files');

  const dropProps = {
    onDragEnter: (e: DragEvent) => {
      if (!canUpload || !hasFiles(e)) return;
      e.preventDefault();
      dragDepth.current++;
      setDragging(true);
    },
    onDragOver: (e: DragEvent) => {
      if (!canUpload || !hasFiles(e)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
    },
    onDragLeave: (e: DragEvent) => {
      if (!canUpload || !hasFiles(e)) return;
      dragDepth.current = Math.max(0, dragDepth.current - 1);
      if (dragDepth.current === 0) setDragging(false);
    },
    onDrop: (e: DragEvent) => {
      if (!canUpload) return;
      dragDepth.current = 0;
      setDragging(false);
      const dropped = [...(e.dataTransfer?.files ?? [])];
      if (!dropped.length) return;
      e.preventDefault();
      void addFiles(dropped);
    },
  };

  const input = canUpload ? (
    <input
      ref={picker}
      type="file"
      accept={mode === 'media' ? mediaPickerAccept() : undefined}
      multiple
      hidden
      onChange={(e) => {
        const picked = [...(e.target.files ?? [])];
        e.target.value = '';
        if (picked.length) void addFiles(picked);
      }}
    />
  ) : null;

  return {
    canUpload,
    dragging,
    progress,
    pick: () => picker.current?.click(),
    input,
    dropProps,
  };
}
