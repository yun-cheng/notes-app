import { useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react';
import { createPortal } from 'react-dom';
import { useNavigate } from 'react-router';
import { VaultSealed } from '../crypto/keyring';
import { diaryVault, quickNotesVault } from '../domain/access';
import { canPostWithRole, isFeedSpace, slowSecondsFor } from '../domain/chatSettings';
import { dayOneCardId, isDayOneJson, parseDayOneExport, type ParsedDayOneEntry } from '../domain/dayOneImport';
import { hasNotionUuid, IMPORTABLE, IMPORT_LIMIT, MAX_ZIP_BYTES, readImport, type ImportPlan, type TextFile } from '../domain/importNotes';
import { isKeepNoteJson, keepCardId, parseKeepNote, type ParsedKeepNote } from '../domain/keepImport';
import { count as plural } from '../domain/plural';
import { isGroupName } from '../domain/tagGroups';
import { tagNamedIn } from '../domain/tagScope';
import { classifyWhatsAppMedia, inferMimeType } from '../domain/whatsappImport';
import type { JSONNode, Vault } from '../domain/types';
import { readZip } from '../domain/unzip';
import { probeAudio } from '../photos/audio';
import { MAX_VIDEO_BYTES, VaultClosed } from '../photos/service';
import { useCards } from '../state/CardsContext';
import { LOG_LIMIT } from '../storage/repository';
import { useBackToClose } from './backStack';
import { collectPhotoNodeBlobIds } from './feedMediaSave';
import { Icon } from './Icon';
import { spacePath } from './paths';
import { authorForVault } from './spaceMembers';
import { useToast } from './Toast';
import { useBackdropClose } from './useBackdrop';
import { useDialogFocus } from './useDialogFocus';
import { useEscapeToClose } from './useEscapeToClose';
import { useAuthor, useSaveEntries } from './useSaveEntry';
import { useUndo } from './useUndo';
import { useViewOnly, VIEW_ONLY_NOTE } from './viewOnly';

type Stage = 'pick' | 'review' | 'importing' | 'done';
type DetectedKind = 'keep' | 'dayone' | 'notion' | 'markdown';

const MAX_JSON_BYTES = 25 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 50_000;
const isQuotaError = (err: unknown) => /quota/i.test(`${(err as { name?: unknown })?.name ?? ''} ${(err as { message?: unknown })?.message ?? ''}`);

interface PreparedNotes {
  kind: DetectedKind;
  label: string;
  keepNotes: ParsedKeepNote[];
  dayOneEntries: ParsedDayOneEntry[];
  mdPlan?: ImportPlan;
  /** Normalized full path -> lazy File reader. */
  filesByPath: Map<string, () => Promise<File>>;
  /** Lowercased basename -> lazy File reader (fallback for Keep / Obsidian / Day One). */
  filesByBase: Map<string, () => Promise<File>>;
  /** Lowercased filename stem (without extension) -> lazy File reader (O(1) fallback for Day One MD5 & Keep .jpeg/.jpg). */
  filesByStem: Map<string, () => Promise<File>>;
  attachmentCount: number;
  skippedTrashed: number;
}

const norm = (path: string) => path.replace(/\\/g, '/').replace(/^\/+/, '');
const baseOf = (path: string) => norm(path).split('/').pop() ?? path;
const stemOf = (name: string) => {
  const dot = name.lastIndexOf('.');
  return (dot > 0 ? name.slice(0, dot) : name).toLowerCase();
};
const hasHiddenSegment = (path: string) => norm(path).split('/').some((seg) => seg.startsWith('.') || seg === '__MACOSX');

/**
 * Auto-detects Google Keep Takeout (`.zip`/`.json`), Day One JSON ZIPs, Notion Markdown+CSV ZIPs
 * (stripping 32-char UUIDs & importing images/files), and Obsidian / Bear / plain Markdown exports.
 */
export function NotesImport({ onClose }: { onClose: () => void }) {
  const { index, repo, photos, engine, accountId, vaults, locked, locks, keyring, sharedInto } = useCards();
  const author = useAuthor();
  const viewOnly = useViewOnly();
  const { saveEntries } = useSaveEntries();
  const navigate = useNavigate();
  const toast = useToast();
  const { said } = useUndo();

  const [stage, setStage] = useState<Stage>('pick');
  const [reading, setReading] = useState(false);
  const [prepared, setPrepared] = useState<PreparedNotes | null>(null);
  const [targetVaultId, setTargetVaultId] = useState<string>('');
  const [newSpaceName, setNewSpaceName] = useState('');
  const [includeArchived, setIncludeArchived] = useState(true);
  const [progress, setProgress] = useState({ done: 0, total: 0 });
  const [result, setResult] = useState<{ vault?: Vault; imported: number; already: number; skipped: number; stopped: boolean } | null>(null);

  const mountedRef = useRef(true);
  const inFlightRef = useRef(false);
  const cancelledRef = useRef(false);
  const dialogRef = useRef<HTMLDivElement>(null);
  const filesInput = useRef<HTMLInputElement>(null);
  const folderInput = useRef<HTMLInputElement>(null);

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

  const isVaultClosedLive = (v: Vault) =>
    (v.lock !== 'none' && !locks.getOpen().has(v.id)) || (!!v.encryption && !keyring.key(v.id));

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      cancelledRef.current = true;
    };
  }, []);

  const closeSafe = () => {
    if (stage === 'importing') {
      cancelledRef.current = true;
      return;
    }
    onClose();
  };
  const backdrop = useBackdropClose(closeSafe);
  useBackToClose(closeSafe);
  useDialogFocus(dialogRef);
  useEscapeToClose(() => {
    if (stage === 'importing') cancelledRef.current = true;
    else onClose();
  });

  const handlePicked = async (e: ChangeEvent<HTMLInputElement>) => {
    const chosen = [...(e.target.files ?? [])];
    e.target.value = '';
    if (!chosen.length) return;
    setReading(true);
    try {
      const filesByPath = new Map<string, () => Promise<File>>();
      const filesByBase = new Map<string, () => Promise<File>>();
      const filesByStem = new Map<string, () => Promise<File>>();
      const mdFiles: TextFile[] = [];
      const jsonReaders: { path: string; size?: number; open: () => Promise<File> }[] = [];

      const register = (path: string, open: () => Promise<File>, size?: number, modified?: number) => {
        const clean = norm(path);
        const base = baseOf(clean);
        if (!base || hasHiddenSegment(clean)) return;
        filesByPath.set(clean.toLowerCase(), open);
        const lowBase = base.toLowerCase();
        if (!filesByBase.has(lowBase)) filesByBase.set(lowBase, open);
        // Index only binary/media attachments by stem so note `.json`/`.html`/`.md` files never shadow media with the same name.
        if (!/\.(json|html?|md|markdown|mdown|txt)$/i.test(base)) {
          const stem = stemOf(base);
          if (stem && !filesByStem.has(stem)) filesByStem.set(stem, open);
        }
        if (/\.json$/i.test(base)) {
          if (size === undefined || size <= MAX_JSON_BYTES) jsonReaders.push({ path: clean, size, open });
        } else if (IMPORTABLE.test(base)) {
          mdFiles.push({ path: clean, text: '', modified });
        }
      };

      let totalEntries = 0;
      for (const file of chosen) {
        if (/\.zip$/i.test(file.name) || file.type === 'application/zip' || file.type === 'application/x-zip-compressed') {
          const entries = await readZip(file);
          totalEntries += entries.length;
          if (totalEntries > MAX_ZIP_ENTRIES) {
            throw new Error(`That ZIP has more than ${MAX_ZIP_ENTRIES.toLocaleString()} entries and can’t be imported in one archive.`);
          }
          for (const entry of entries) {
            if (entry.path.endsWith('/')) continue;
            const name = baseOf(entry.path);
            const mime = inferMimeType(name);
            const limit = /\.(json|md|markdown|mdown|txt)$/i.test(name) ? MAX_JSON_BYTES : MAX_VIDEO_BYTES;
            register(
              entry.path,
              async () => {
                if (entry.size > limit) throw new Error(`${name} exceeds the maximum file size.`);
                return new File([await entry.open(limit)], name, mime ? { type: mime } : undefined);
              },
              entry.size,
            );
          }
          continue;
        }
        const path = (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name;
        const name = baseOf(path);
        const mime = file.type || inferMimeType(name);
        register(
          path,
          async () => {
            if (file.size > MAX_VIDEO_BYTES) throw new Error(`${name} exceeds the maximum file size.`);
            return file.type ? file : new File([file], name, mime ? { type: mime } : undefined);
          },
          file.size,
          file.lastModified || undefined,
        );
      }

      // Inspect JSON files for Google Keep Takeout or Day One Journal.json.
      const keepNotes: ParsedKeepNote[] = [];
      let skippedTrashed = 0;
      const dayOneEntries: ParsedDayOneEntry[] = [];
      let totalTextBytes = 0;

      for (const jr of jsonReaders) {
        try {
          if (jr.size !== undefined && totalTextBytes + jr.size > MAX_ZIP_BYTES) continue;
          const f = await jr.open();
          if (f.size > MAX_JSON_BYTES || totalTextBytes + f.size > MAX_ZIP_BYTES) continue;
          totalTextBytes += f.size;
          const parsed = JSON.parse(await f.text()) as unknown;
          if (isDayOneJson(parsed)) {
            dayOneEntries.push(...parseDayOneExport(parsed));
          } else if (isKeepNoteJson(parsed)) {
            const note = parseKeepNote(parsed);
            if (!note) continue;
            if (note.trashed) {
              skippedTrashed++;
              continue;
            }
            keepNotes.push(note);
          }
        } catch {
          // Non-Keep/non-DayOne JSON (e.g. Takeout archive_browser metadata): ignore safely.
        }
      }
      if (!mountedRef.current) return;

      if (keepNotes.length > 0) {
        const attachmentCount = keepNotes.reduce((sum, n) => sum + n.attachments.length, 0);
        setPrepared({
          kind: 'keep',
          label: 'Google Keep',
          keepNotes,
          dayOneEntries: [],
          filesByPath,
          filesByBase,
          filesByStem,
          attachmentCount,
          skippedTrashed,
        });
        setTargetVaultId(quickNotesVault(writableVaults, accountId)?.id ?? writableVaults[0]?.id ?? '__new__');
        setNewSpaceName('Google Keep');
        setStage('review');
        return;
      }

      if (dayOneEntries.length > 0) {
        const attachmentCount = dayOneEntries.reduce((sum, d) => sum + d.media.length, 0);
        const diary = diaryVault(writableVaults, accountId);
        setPrepared({
          kind: 'dayone',
          label: 'Day One',
          keepNotes: [],
          dayOneEntries,
          filesByPath,
          filesByBase,
          filesByStem,
          attachmentCount,
          skippedTrashed: 0,
        });
        setTargetVaultId(diary?.id ?? quickNotesVault(writableVaults, accountId)?.id ?? '__new__');
        setNewSpaceName('Day One Journal');
        setStage('review');
        return;
      }

      if (mdFiles.length > IMPORT_LIMIT) {
        toast(`That's ${mdFiles.length} files; import up to ${IMPORT_LIMIT} at a time.`);
        return;
      }
      if (!mdFiles.length) {
        toast('No Google Keep, Day One, Notion, or Markdown notes found there.');
        return;
      }

      // Read Markdown file texts and build the import plan once.
      const loadedMd: TextFile[] = [];
      for (const f of mdFiles) {
        const reader = filesByPath.get(f.path.toLowerCase());
        if (!reader) continue;
        const file = await reader();
        if (file.size > MAX_JSON_BYTES || totalTextBytes + file.size > MAX_ZIP_BYTES) {
          throw new Error('That export’s text files exceed the 100 MB per-import limit. Split it into smaller batches.');
        }
        totalTextBytes += file.size;
        loadedMd.push({ path: f.path, text: await file.text(), modified: f.modified });
      }
      if (!mountedRef.current) return;
      const isNotion = loadedMd.some((f) => hasNotionUuid(f.path));
      const hasFile = (ref: { resolved: string; basename: string }) =>
        filesByPath.has(ref.resolved.toLowerCase()) || filesByBase.has(ref.basename.toLowerCase());
      const mdPlan = readImport(loadedMd, index, repo.newId, Date.now(), hasFile);
      const attachmentCount = mdPlan.entries.reduce((sum, en) => sum + (en.mediaRefs?.length ?? 0), 0);

      setPrepared({
        kind: isNotion ? 'notion' : 'markdown',
        label: isNotion ? 'Notion' : 'Markdown / Obsidian',
        keepNotes: [],
        dayOneEntries: [],
        mdPlan,
        filesByPath,
        filesByBase,
        filesByStem,
        attachmentCount,
        skippedTrashed: 0,
      });
      setTargetVaultId(isNotion ? '__new__' : (quickNotesVault(writableVaults, accountId)?.id ?? writableVaults[0]?.id ?? '__new__'));
      setNewSpaceName(isNotion ? 'Notion Import' : 'Imported Notes');
      setStage('review');
    } catch (err) {
      if (mountedRef.current) toast(err instanceof Error ? err.message : 'Could not read those files.');
    } finally {
      if (mountedRef.current) setReading(false);
    }
  };

  /** Resolves or creates tag IDs for a list of tag names inside `vaultId`, respecting tag scope & tag group names. */
  const resolveTagIds = async (names: readonly string[], vaultId: string, createdTags: Map<string, string>, actionId: string): Promise<string[]> => {
    const ids: string[] = [];
    for (const raw of names) {
      const clean = raw.trim();
      if (!clean || isGroupName(clean, index.tagGroups.groups)) continue;
      const key = `${vaultId}:${clean.toLowerCase()}`;
      let tagId = createdTags.get(key);
      if (!tagId) {
        const existing = tagNamedIn(index.tags, clean, vaultId, sharedInto);
        if (existing) {
          tagId = existing.id;
        } else {
          repo.action({ more: actionId });
          const created = await repo.createTag({ title: clean, vaultId });
          tagId = created.id;
        }
        createdTags.set(key, tagId);
      }
      if (!ids.includes(tagId)) ids.push(tagId);
    }
    return ids;
  };

  const attachFileBlock = async (
    rawFile: File,
    vaultId: string,
    explicitMime?: string,
  ): Promise<{ node: JSONNode; media: 'photo' | 'video' | 'audio' | 'file' }> => {
    const mime = explicitMime || rawFile.type || inferMimeType(rawFile.name);
    const file = rawFile.type === mime || !mime ? rawFile : new File([rawFile], rawFile.name, { type: mime });
    const kind = classifyWhatsAppMedia(file.name, mime);
    if (kind === 'photo' || kind === 'sticker' || kind === 'video') {
      const media = kind === 'video' ? 'video' : 'photo';
      const added = await photos.addBlock(media, file, vaultId);
      return { node: added.node, media };
    }
    if (kind === 'audio') {
      const facts = await probeAudio(file).catch(() => ({ duration: null, peaks: [] as number[] }));
      const attrs = await photos.addFile(file, vaultId, facts.duration ?? null);
      return { node: { type: 'file', attrs: { ...attrs, ...(facts.peaks.length ? { peaks: facts.peaks } : {}) } }, media: 'audio' };
    }
    const attrs = await photos.addFile(file, vaultId);
    return { node: { type: 'file', attrs }, media: 'file' };
  };

  const runImport = async () => {
    if (!prepared || inFlightRef.current) return;
    if (viewOnly) {
      toast(VIEW_ONLY_NOTE);
      return;
    }
    if (prepared.kind !== 'keep' && prepared.kind !== 'dayone' && !prepared.mdPlan?.entries.length) {
      setResult({ imported: 0, already: prepared.mdPlan?.already ?? 0, skipped: prepared.mdPlan?.skipped ?? 0, stopped: false });
      setStage('done');
      return;
    }
    inFlightRef.current = true;
    cancelledRef.current = false;
    setStage('importing');

    let vault: Vault | undefined;
    let imported = 0;
    let already = 0;
    let skipped = 0;
    try {
      if (targetVaultId === '__new__') {
        vault = await repo.createVaultLocal(accountId, { name: newSpaceName.trim() || prepared.label });
      } else {
        vault = writableVaults.find((v) => v.id === targetVaultId);
      }
      if (!vault || isVaultClosedLive(vault)) {
        if (mountedRef.current) {
          toast('Choose an unlocked space to import into.');
          setStage('review');
        }
        return;
      }

      const vaultAuthor = authorForVault(author, vault);
      const createdTags = new Map<string, string>();

      const bumpProgress = (done: number, total: number) => {
        if (mountedRef.current && (done % 5 === 0 || done === total)) setProgress({ done, total });
      };

      if (prepared.kind === 'keep') {
        const notes = prepared.keepNotes.filter((n) => includeArchived || !n.archived);
        if (mountedRef.current) setProgress({ done: 0, total: notes.length });
        const actionId = repo.action();
        for (let i = 0; i < notes.length; i++) {
          if (cancelledRef.current || !mountedRef.current) break;
          if (isVaultClosedLive(vault)) {
            cancelledRef.current = true;
            toast(`“${vault.name}” was locked. Import stopped early.`);
            break;
          }
          const n = notes[i];
          try {
            const id = await keepCardId(vault.id, n.dedupSeed);
            if (await repo.isKept(id)) {
              already++;
              bumpProgress(i + 1, notes.length);
              continue;
            }
            const mediaNodes: JSONNode[] = [];
            const addedBlobIds: string[] = [];
            const forgetAddedBlobs = async () => {
              for (const bid of addedBlobIds) await photos.forget(bid).catch(() => undefined);
            };
            let firstMedia: 'photo' | 'video' | 'audio' | 'file' | undefined;
            try {
              for (const att of n.attachments) {
                if (cancelledRef.current || !mountedRef.current) break;
                const reader =
                  prepared.filesByPath.get(norm(att.filePath).toLowerCase()) ??
                  prepared.filesByBase.get(baseOf(att.filePath).toLowerCase()) ??
                  prepared.filesByStem.get(stemOf(baseOf(att.filePath)));
                if (!reader) continue;
                try {
                  const added = await attachFileBlock(await reader(), vault.id, att.mimetype);
                  addedBlobIds.push(...collectPhotoNodeBlobIds(added.node));
                  mediaNodes.push(added.node);
                  firstMedia ??= added.media;
                } catch (err) {
                  if (err instanceof VaultSealed || err instanceof VaultClosed) throw err;
                  if (isQuotaError(err)) {
                    if (mountedRef.current) toast('Device storage is full. Import stopped early.');
                    cancelledRef.current = true;
                    break;
                  }
                }
              }
              if (cancelledRef.current || !mountedRef.current || isVaultClosedLive(vault)) {
                await forgetAddedBlobs();
                if (!cancelledRef.current && isVaultClosedLive(vault)) {
                  cancelledRef.current = true;
                  if (mountedRef.current) toast(`“${vault.name}” was locked. Import stopped early.`);
                }
                break;
              }
              const tagIds = await resolveTagIds(n.tags, vault.id, createdTags, actionId);
              const content: JSONNode = mediaNodes.length
                ? { type: 'doc', content: [...mediaNodes, ...(n.content.content ?? [])] }
                : n.content;
              repo.action({ more: actionId });
              await repo.createNote({
                id,
                title: n.title,
                content,
                tags: tagIds,
                vaultId: vault.id,
                createdAt: n.createdAt,
                ...(vaultAuthor ? { author: vaultAuthor } : {}),
                ...(n.color ? { color: n.color } : {}),
                ...(n.pinnedAt ? { pinnedAt: n.pinnedAt } : {}),
                ...(n.archived ? { archived: true } : {}),
                ...(n.editedAt ? { editedAt: n.editedAt } : {}),
                ...(firstMedia ? { media: firstMedia } : {}),
              });
              imported++;
              if (firstMedia && imported % 12 === 0) await photos.upload().catch(() => undefined);
            } catch (innerErr) {
              await forgetAddedBlobs();
              throw innerErr;
            }
          } catch (err) {
            if (err instanceof VaultSealed || err instanceof VaultClosed) {
              cancelledRef.current = true;
              if (mountedRef.current) toast(`“${vault.name}” was locked. Import stopped early.`);
              break;
            }
            if (isQuotaError(err)) {
              if (mountedRef.current) toast('Device storage is full. Import stopped early.');
              cancelledRef.current = true;
              break;
            }
            skipped++;
          }
          bumpProgress(i + 1, notes.length);
        }
        if (imported > 0) {
          void photos.upload();
          void engine.sync();
          if (mountedRef.current) {
            if (imported <= LOG_LIMIT) said(`Imported ${plural(imported, 'Google Keep note')}`, actionId);
            else toast(`Imported ${plural(imported, 'Google Keep note')}`);
          }
        }
      } else if (prepared.kind === 'dayone') {
        const list = prepared.dayOneEntries;
        if (mountedRef.current) setProgress({ done: 0, total: list.length });
        const actionId = repo.action();
        for (let i = 0; i < list.length; i++) {
          if (cancelledRef.current || !mountedRef.current) break;
          if (isVaultClosedLive(vault)) {
            cancelledRef.current = true;
            toast(`“${vault.name}” was locked. Import stopped early.`);
            break;
          }
          const e = list[i];
          try {
            const id = await dayOneCardId(vault.id, e.uuid);
            if (await repo.isKept(id)) {
              already++;
              bumpProgress(i + 1, list.length);
              continue;
            }
            const mediaNodes: JSONNode[] = [];
            const addedBlobIds: string[] = [];
            const forgetAddedBlobs = async () => {
              for (const bid of addedBlobIds) await photos.forget(bid).catch(() => undefined);
            };
            let firstMedia: 'photo' | 'video' | 'audio' | 'file' | undefined;
            try {
              for (const m of e.media) {
                if (cancelledRef.current || !mountedRef.current) break;
                const candidates = [`${m.kind}s/${m.md5}.${m.ext}`, `${m.md5}.${m.ext}`];
                const reader =
                  candidates
                    .map((c) => prepared.filesByPath.get(c.toLowerCase()) ?? prepared.filesByBase.get(baseOf(c).toLowerCase()))
                    .find(Boolean) ?? prepared.filesByStem.get(m.md5.toLowerCase());
                if (!reader) continue;
                try {
                  const added = await attachFileBlock(await reader(), vault.id);
                  addedBlobIds.push(...collectPhotoNodeBlobIds(added.node));
                  mediaNodes.push(added.node);
                  firstMedia ??= added.media;
                } catch (err) {
                  if (err instanceof VaultSealed || err instanceof VaultClosed) throw err;
                  if (isQuotaError(err)) {
                    if (mountedRef.current) toast('Device storage is full. Import stopped early.');
                    cancelledRef.current = true;
                    break;
                  }
                }
              }
              if (cancelledRef.current || !mountedRef.current || isVaultClosedLive(vault)) {
                await forgetAddedBlobs();
                if (!cancelledRef.current && isVaultClosedLive(vault)) {
                  cancelledRef.current = true;
                  if (mountedRef.current) toast(`“${vault.name}” was locked. Import stopped early.`);
                }
                break;
              }
              const tagIds = await resolveTagIds(e.tags, vault.id, createdTags, actionId);
              const content: JSONNode = mediaNodes.length
                ? { type: 'doc', content: [...mediaNodes, ...(e.content.content ?? [])] }
                : e.content;
              repo.action({ more: actionId });
              await repo.createNote({
                id,
                title: e.title,
                content,
                tags: tagIds,
                vaultId: vault.id,
                createdAt: e.createdAt,
                ...(vaultAuthor ? { author: vaultAuthor } : {}),
                ...(e.location ? { location: e.location } : {}),
                ...(e.pinnedAt ? { pinnedAt: e.pinnedAt } : {}),
                ...(e.editedAt ? { editedAt: e.editedAt } : {}),
                ...(firstMedia ? { media: firstMedia } : {}),
              });
              imported++;
              if (firstMedia && imported % 10 === 0) await photos.upload().catch(() => undefined);
            } catch (innerErr) {
              await forgetAddedBlobs();
              throw innerErr;
            }
          } catch (err) {
            if (err instanceof VaultSealed || err instanceof VaultClosed) {
              cancelledRef.current = true;
              if (mountedRef.current) toast(`“${vault.name}” was locked. Import stopped early.`);
              break;
            }
            if (isQuotaError(err)) {
              if (mountedRef.current) toast('Device storage is full. Import stopped early.');
              cancelledRef.current = true;
              break;
            }
            skipped++;
          }
          bumpProgress(i + 1, list.length);
        }
        if (imported > 0) {
          void photos.upload();
          void engine.sync();
          if (mountedRef.current) {
            if (imported <= LOG_LIMIT) said(`Imported ${plural(imported, 'Day One entry', 'Day One entries')}`, actionId);
            else toast(`Imported ${plural(imported, 'Day One entry', 'Day One entries')}`);
          }
        }
      } else if (prepared.mdPlan) {
        // Notion / Obsidian / Bear / Markdown with embedded local attachments, saved incrementally to bound memory.
        const plan = prepared.mdPlan;
        already = plan.already;
        skipped = plan.skipped;
        if (mountedRef.current) setProgress({ done: 0, total: plan.entries.length });
        const actionId = repo.action();
        let mediaImported = 0;

        for (let i = 0; i < plan.entries.length; i++) {
          if (cancelledRef.current || !mountedRef.current) break;
          if (isVaultClosedLive(vault)) {
            cancelledRef.current = true;
            if (mountedRef.current) toast(`“${vault.name}” was locked. Import stopped early.`);
            break;
          }
          const entry = { ...plan.entries[i] };
          const mediaNodes: JSONNode[] = [];
          const addedBlobIds: string[] = [];
          const forgetAddedBlobs = async () => {
            for (const bid of addedBlobIds) await photos.forget(bid).catch(() => undefined);
          };
          let firstMedia: 'photo' | 'video' | 'audio' | 'file' | undefined;
          try {
            for (const ref of entry.mediaRefs ?? []) {
              if (cancelledRef.current || !mountedRef.current) break;
              const reader =
                prepared.filesByPath.get(ref.resolved.toLowerCase()) ??
                prepared.filesByBase.get(ref.basename.toLowerCase());
              if (!reader) continue;
              try {
                const added = await attachFileBlock(await reader(), vault.id);
                addedBlobIds.push(...collectPhotoNodeBlobIds(added.node));
                mediaNodes.push(added.node);
                firstMedia ??= added.media;
              } catch (err) {
                if (err instanceof VaultSealed || err instanceof VaultClosed) throw err;
                if (isQuotaError(err)) {
                  if (mountedRef.current) toast('Device storage is full. Import stopped early.');
                  cancelledRef.current = true;
                  break;
                }
              }
            }
            if (cancelledRef.current || !mountedRef.current || isVaultClosedLive(vault)) {
              await forgetAddedBlobs();
              if (!cancelledRef.current && isVaultClosedLive(vault)) {
                cancelledRef.current = true;
                if (mountedRef.current) toast(`“${vault.name}” was locked. Import stopped early.`);
              }
              break;
            }
            if (mediaNodes.length) {
              entry.content = { type: 'doc', content: [...mediaNodes, ...(entry.content.content ?? [])] };
              entry.media = firstMedia;
            }
            delete entry.mediaRefs;
            // Resolve tag IDs through the shared `createdTags` map so incremental saves never create duplicate tag cards.
            const tagIds = await resolveTagIds(entry.tags, vault.id, createdTags, actionId);
            entry.tags = [];
            const res = await saveEntries([entry], { vaultId: vault.id, writtenHere: false, action: actionId, tags: tagIds });
            if (res.unlock) {
              await forgetAddedBlobs();
              cancelledRef.current = true;
              if (mountedRef.current) toast(`Unlock “${vault.name}” before importing notes into it.`);
              break;
            }
            if (res.saved > 0) {
              imported += res.saved;
              if (firstMedia && ++mediaImported % 10 === 0) await photos.upload().catch(() => undefined);
            } else {
              await forgetAddedBlobs();
              skipped++;
            }
          } catch (err) {
            await forgetAddedBlobs();
            if (err instanceof VaultSealed || err instanceof VaultClosed) {
              cancelledRef.current = true;
              if (mountedRef.current) toast(`“${vault.name}” was locked. Import stopped early.`);
              break;
            }
            if (isQuotaError(err)) {
              if (mountedRef.current) toast('Device storage is full. Import stopped early.');
              cancelledRef.current = true;
              break;
            }
            skipped++;
          }
          bumpProgress(i + 1, plan.entries.length);
        }
        if (imported > 0) {
          void photos.upload();
          void engine.sync();
          if (mountedRef.current) {
            if (imported <= LOG_LIMIT) said(`Imported ${plural(imported, 'entry', 'entries')}`, actionId);
            else toast(`Imported ${plural(imported, 'entry', 'entries')}`);
          }
        }
      }

      if (mountedRef.current) {
        setResult({ vault, imported, already, skipped, stopped: cancelledRef.current });
        setStage('done');
      }
    } catch (err) {
      if (mountedRef.current) {
        toast(err instanceof Error ? err.message : 'Notes import failed.');
        setStage('review');
      }
    } finally {
      inFlightRef.current = false;
    }
  };

  const countToImport = prepared
    ? prepared.kind === 'keep'
      ? prepared.keepNotes.filter((n) => includeArchived || !n.archived).length
      : prepared.kind === 'dayone'
        ? prepared.dayOneEntries.length
        : (prepared.mdPlan?.entries.length ?? 0)
    : 0;

  const pct = progress.total ? Math.min(100, Math.round((progress.done / progress.total) * 100)) : 0;

  const heading = 'Import notes & journals';

  return createPortal(
    <div className="dialog-backdrop" {...backdrop}>
      <div ref={dialogRef} className="dialog" role="dialog" aria-modal="true" aria-label={heading} style={{ maxWidth: 480 }}>
        <div className="dialog__head">
          <h2>{heading}</h2>
          <button type="button" className="icon-btn" aria-label="Close" onClick={closeSafe}>
            <Icon name="close" size={18} />
          </button>
        </div>

        {stage === 'pick' && (
          <div className="vault-gap">
            <p className="prose-note">
              Pick a <strong>.zip</strong> export, folder, or files from <strong>Notion</strong> (Markdown &amp; CSV), <strong>Google Keep</strong> (Google Takeout), <strong>Obsidian</strong>, <strong>Bear</strong>, or <strong>Day One</strong> (JSON). Embedded images, checklists, tags, colors, pins, and dates come along automatically.
            </p>
            <div className="button-row">
              <button type="button" className="btn btn--primary" disabled={reading} onClick={() => filesInput.current?.click()}>
                {reading ? 'Reading files…' : 'Choose export (.zip, .md, .json)'}
              </button>
              <button type="button" className="btn" disabled={reading} onClick={() => folderInput.current?.click()}>
                Choose folder
              </button>
              <input
                ref={filesInput}
                type="file"
                multiple
                accept=".zip,.md,.markdown,.mdown,.txt,.json,application/zip,application/json,text/markdown,text/plain"
                hidden
                onChange={(e) => void handlePicked(e)}
              />
              <input
                ref={folderInput}
                type="file"
                multiple
                // @ts-expect-error webkitdirectory is standard in Chromium/Safari/Firefox
                webkitdirectory=""
                hidden
                onChange={(e) => void handlePicked(e)}
              />
            </div>
          </div>
        )}

        {stage === 'review' && prepared && (
          <div className="vault-gap">
            <p className="prose-note">
              Detected <strong>{prepared.label}</strong> export · <strong>{plural(countToImport, 'note')}</strong>
              {prepared.attachmentCount ? ` and ${plural(prepared.attachmentCount, 'attachment')}` : ''}
              {prepared.skippedTrashed ? ` (${prepared.skippedTrashed} trashed skipped)` : ''}.
            </p>
            <label className="field-row">
              <span className="field-row__label">Destination space</span>
              <select value={targetVaultId} onChange={(e) => setTargetVaultId(e.target.value)}>
                <option value="__new__">Create new space</option>
                {writableVaults.map((v) => (
                  <option key={v.id} value={v.id}>
                    {v.name}
                  </option>
                ))}
              </select>
            </label>
            {targetVaultId === '__new__' && (
              <label className="field-row">
                <span className="field-row__label">Space name</span>
                <input className="text-input" value={newSpaceName} maxLength={60} onChange={(e) => setNewSpaceName(e.target.value)} />
              </label>
            )}
            {prepared.kind === 'keep' && prepared.keepNotes.some((n) => n.archived) && (
              <label className="check-row">
                <input type="checkbox" checked={includeArchived} onChange={(e) => setIncludeArchived(e.target.checked)} />
                <span>Include archived Keep notes</span>
              </label>
            )}
            <div className="button-row">
              <button type="button" className="btn btn--primary" disabled={countToImport === 0} onClick={() => void runImport()}>
                Import {plural(countToImport, 'note')}
              </button>
              <button type="button" className="btn btn--quiet" onClick={() => setStage('pick')}>
                Back
              </button>
            </div>
          </div>
        )}

        {stage === 'importing' && (
          <div className="vault-gap">
            <p className="prose-note">
              Importing… {progress.done} of {progress.total}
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
              Imported <strong>{plural(result.imported, 'entry', 'entries')}</strong>
              {result.already ? `, ${result.already} already here` : ''}
              {result.skipped ? `, ${result.skipped} skipped` : ''}.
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
