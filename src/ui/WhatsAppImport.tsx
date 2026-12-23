import { useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react';
import { createPortal } from 'react-dom';
import { useNavigate } from 'react-router';
import { VaultSealed } from '../crypto/keyring';
import { canPostWithRole, isFeedSpace, isVaultAdmin, slowSecondsFor } from '../domain/chatSettings';
import { resolveLockedDisplay } from '../domain/lockedDisplay';
import { count as plural } from '../domain/plural';
import {
  inferMimeType,
  inferWhatsAppChatName,
  parseWhatsAppChat,
  whatsappAuthor,
  whatsappCardId,
  whatsappDoc,
  type ParsedWhatsAppChat,
} from '../domain/whatsappImport';
import type { JSONNode, Vault } from '../domain/types';
import { readZip } from '../domain/unzip';
import { probeAudio } from '../photos/audio';
import { MAX_FILE_BYTES, MAX_VIDEO_BYTES, VaultClosed } from '../photos/service';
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
import { useAuthor } from './useSaveEntry';
import { useUndo } from './useUndo';
import { useViewOnly, VIEW_ONLY_NOTE } from './viewOnly';

type Stage = 'pick' | 'review' | 'importing' | 'done';

interface OpenedWhatsApp {
  chat: ParsedWhatsAppChat;
  /** Lowercased basename -> lazy File reader (with optional declared size) for attached media inside the ZIP or folder. */
  files: Map<string, { size?: number; open: () => Promise<File> }>;
}

const MAX_ZIP_ENTRIES = 50_000;
const MAX_WHATSAPP_TXT_BYTES = 50 * 1024 * 1024;
const isQuotaError = (err: unknown) => /quota/i.test(`${(err as { name?: unknown })?.name ?? ''} ${(err as { message?: unknown })?.message ?? ''}`);

const norm = (path: string) => path.replace(/\\/g, '/').replace(/^\/+/, '');
const baseOf = (path: string) => norm(path).split('/').pop() ?? path;
const hasHiddenSegment = (path: string) => norm(path).split('/').some((seg) => seg.startsWith('.') || seg === '__MACOSX');
const dayLabel = (at?: number) => (at ? new Date(at).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : '');

/**
 * Brings in a WhatsApp chat from its built-in Export Chat `.zip` or `.txt` (iOS & Android): creates a chat space
 * (or updates an existing one), preserves timestamps, sender alignment, photos, videos, voice notes, stickers, files,
 * and locations, and deduplicates safely on re-import.
 */
export function WhatsAppImport({ onClose }: { onClose: () => void }) {
  const { repo, photos, engine, accountId, vaults, locked, locks, keyring } = useCards();
  const author = useAuthor();
  const account = useMemo(() => author ?? { id: accountId, name: 'You' }, [author, accountId]);
  const viewOnly = useViewOnly();
  const navigate = useNavigate();
  const toast = useToast();
  const { said } = useUndo();

  const [stage, setStage] = useState<Stage>('pick');
  const [reading, setReading] = useState(false);
  const [opened, setOpened] = useState<OpenedWhatsApp | null>(null);
  const [spaceName, setSpaceName] = useState('');
  const [meSender, setMeSender] = useState('');
  const [targetVaultId, setTargetVaultId] = useState<string>('__new__');
  const [progress, setProgress] = useState({ done: 0, total: 0 });
  const [result, setResult] = useState<{ vault?: Vault; imported: number; had: number; failed: number; stopped: boolean } | null>(null);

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
      const filesByBase = new Map<string, { size?: number; open: () => Promise<File> }>();
      const txtCandidates: { name: string; priority: number; size?: number; open: () => Promise<File> }[] = [];
      let inferredName = 'WhatsApp Chat';
      let totalEntries = 0;

      const pushEntry = (name: string, open: () => Promise<File>, size?: number) => {
        if (/\.txt$/i.test(name)) {
          const priority = /^_chat\.txt$/i.test(name) ? 0 : /^whatsapp chat/i.test(name) ? 1 : 2;
          txtCandidates.push({ name, priority, size, open });
        }
        if (!filesByBase.has(name.toLowerCase())) filesByBase.set(name.toLowerCase(), { size, open });
      };

      for (const file of chosen) {
        if (/\.zip$/i.test(file.name) || file.type === 'application/zip' || file.type === 'application/x-zip-compressed') {
          inferredName = inferWhatsAppChatName(file.name);
          const entries = await readZip(file);
          totalEntries += entries.length;
          if (totalEntries > MAX_ZIP_ENTRIES) {
            throw new Error(`That ZIP has more than ${MAX_ZIP_ENTRIES.toLocaleString()} entries and can’t be imported in one archive.`);
          }
          for (const entry of entries) {
            const path = norm(entry.path);
            if (path.endsWith('/') || hasHiddenSegment(path)) continue;
            const name = baseOf(path);
            const mime = inferMimeType(name);
            const limit = /\.txt$/i.test(name) ? MAX_WHATSAPP_TXT_BYTES : MAX_VIDEO_BYTES;
            pushEntry(name, async () => new File([await entry.open(limit)], name, mime ? { type: mime } : undefined), entry.size);
          }
          continue;
        }
        const path = (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name;
        if (hasHiddenSegment(path)) continue;
        const name = baseOf(path);
        const mime = file.type || inferMimeType(name);
        pushEntry(name, async () => (file.type ? file : new File([file], name, mime ? { type: mime } : undefined)), file.size);
      }

      if (!txtCandidates.length) {
        if (mountedRef.current) toast('No WhatsApp chat .txt file found there. Export a chat from WhatsApp first.');
        return;
      }

      // Prefer `_chat.txt` / `WhatsApp Chat*.txt`, falling back to whichever `.txt` actually parses WhatsApp messages.
      txtCandidates.sort((a, b) => a.priority - b.priority);
      let chat: ParsedWhatsAppChat | null = null;
      let chosenTxtName: string | null = null;
      for (const cand of txtCandidates) {
        if (cand.size !== undefined && cand.size > MAX_WHATSAPP_TXT_BYTES) continue;
        const txtFile = await cand.open();
        if (txtFile.size > MAX_WHATSAPP_TXT_BYTES) continue;
        const text = await txtFile.text();
        const candidateName = inferredName !== 'WhatsApp Chat' ? inferredName : inferWhatsAppChatName(cand.name);
        const parsed = parseWhatsAppChat(text, candidateName);
        if (parsed.messages.length > 0) {
          chat = parsed;
          chosenTxtName = cand.name;
          break;
        }
      }
      if (!mountedRef.current) return;
      if (!chat) {
        toast('No WhatsApp messages could be read from that file.');
        return;
      }
      // Keep every other `.txt` file as a potential attachment, removing only the transcript file itself.
      if (chosenTxtName) filesByBase.delete(chosenTxtName.toLowerCase());

      // Auto-match an existing WhatsApp space if this chat was imported before.
      const existing = writableVaults.find((v) => v.chat?.whatsapp?.chat === chat.chatKey);
      const guessedMe =
        existing?.chat?.whatsapp?.me ??
        chat.senders.find((s) => s.name.toLowerCase() === account.name.toLowerCase())?.name ??
        chat.senders[0]?.name ??
        '';

      setOpened({ chat, files: filesByBase });
      setSpaceName(existing?.name ?? chat.name);
      setMeSender(guessedMe);
      setTargetVaultId(existing?.id ?? '__new__');
      setStage('review');
    } catch (err) {
      if (mountedRef.current) toast(err instanceof Error ? err.message : 'Could not read that WhatsApp export.');
    } finally {
      if (mountedRef.current) setReading(false);
    }
  };

  const lockedExistingSpace = useMemo(() => {
    if (!opened) return undefined;
    const anyMatch = vaults.find((v) => v.chat?.whatsapp?.chat === opened.chat.chatKey);
    if (!anyMatch || writableVaults.some((v) => v.id === anyMatch.id)) return undefined;
    return anyMatch;
  }, [opened, vaults, writableVaults]);

  const runImport = async () => {
    if (!opened || inFlightRef.current) return;
    if (viewOnly) {
      toast(VIEW_ONLY_NOTE);
      return;
    }
    inFlightRef.current = true;
    cancelledRef.current = false;
    setStage('importing');
    const { chat, files } = opened;
    const total = chat.messages.length;
    setProgress({ done: 0, total });

    let vault: Vault | undefined;
    let imported = 0;
    let had = 0;
    let failed = 0;
    try {
      const safeMe = meSender.trim().slice(0, 120);
      if (targetVaultId === '__new__') {
        vault = await repo.createVaultLocal(accountId, {
          name: spaceName.trim() || chat.name,
          chat: { whatsapp: { chat: chat.chatKey, ...(safeMe ? { me: safeMe } : {}), personal: chat.personal } },
        });
      } else {
        vault = writableVaults.find((v) => v.id === targetVaultId);
        if (vault && isVaultAdmin(vault.role)) {
          const curWa = vault.chat?.whatsapp;
          if (!curWa || (safeMe && curWa.me !== safeMe)) {
            const nextWa = {
              chat: curWa?.chat ?? chat.chatKey,
              ...(safeMe ? { me: safeMe } : curWa?.me ? { me: curWa.me } : {}),
              personal: curWa?.personal ?? chat.personal,
            };
            await repo.updateVaultLocal(vault.id, { chat: { ...(vault.chat ?? {}), whatsapp: nextWa } });
          }
        }
      }
      if (!vault || isVaultClosedLive(vault)) {
        if (mountedRef.current) {
          toast('Choose an unlocked space to import into.');
          setStage('review');
        }
        return;
      }

      const dedupChatKey = vault.chat?.whatsapp?.chat ?? chat.chatKey;
      const myAuthor = authorForVault(account, vault) ?? account;
      const actionId = repo.action();
      const seenKeys = new Map<string, number>();

      for (let i = 0; i < chat.messages.length; i++) {
        if (cancelledRef.current || !mountedRef.current) break;
        if (isVaultClosedLive(vault)) {
          cancelledRef.current = true;
          toast(`“${vault.name}” was locked. Import stopped early.`);
          break;
        }
        const msg = chat.messages[i];
        const dupKey = `${msg.at}\0${msg.sender ?? ''}\0${msg.text}\0${msg.attachment?.filename ?? ''}`;
        const occ = seenKeys.get(dupKey) ?? 0;
        seenKeys.set(dupKey, occ + 1);

        try {
          const id = await whatsappCardId(vault.id, dedupChatKey, msg, occ);
          if (await repo.isKept(id)) {
            had++;
            if (mountedRef.current && ((i + 1) % 5 === 0 || i === total - 1)) setProgress({ done: i + 1, total });
            continue;
          }

          let mediaNode: JSONNode | undefined;
          let mediaFlag: 'photo' | 'video' | 'audio' | 'file' | undefined;
          const addedBlobIds: string[] = [];
          const forgetAddedBlobs = async () => {
            for (const bid of addedBlobIds) await photos.forget(bid).catch(() => undefined);
          };
          let text = msg.text;
          try {
            if (msg.attachment) {
              const entry = files.get(msg.attachment.filename.toLowerCase());
              const maxBytes = msg.attachment.kind === 'video' || msg.attachment.kind === 'photo' || msg.attachment.kind === 'sticker' ? MAX_VIDEO_BYTES : MAX_FILE_BYTES;
              if (entry && (entry.size === undefined || entry.size <= maxBytes)) {
                const file = await entry.open();
                if (cancelledRef.current || !mountedRef.current) break;
                if (msg.attachment.kind === 'photo' || msg.attachment.kind === 'sticker' || msg.attachment.kind === 'video') {
                  const kind = msg.attachment.kind === 'video' ? 'video' : 'photo';
                  const added = await photos.addBlock(kind, file, vault.id);
                  addedBlobIds.push(...collectPhotoNodeBlobIds(added.node));
                  mediaNode =
                    msg.attachment.kind === 'sticker'
                      ? { ...added.node, attrs: { ...added.node.attrs, look: 'sticker' } }
                      : added.node;
                  mediaFlag = kind;
                } else if (msg.attachment.kind === 'audio') {
                  const facts = await probeAudio(file).catch(() => ({ duration: null, peaks: [] as number[] }));
                  const attrs = await photos.addFile(file, vault.id, facts.duration ?? null);
                  if (attrs.id) addedBlobIds.push(attrs.id);
                  mediaNode = { type: 'file', attrs: { ...attrs, ...(facts.peaks.length ? { peaks: facts.peaks } : {}) } };
                  mediaFlag = 'audio';
                } else {
                  const attrs = await photos.addFile(file, vault.id);
                  if (attrs.id) addedBlobIds.push(attrs.id);
                  mediaNode = { type: 'file', attrs };
                  mediaFlag = 'file';
                }
              } else if (!text) {
                text = `[Attachment: ${msg.attachment.filename}]`;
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
            const doc = whatsappDoc(text, mediaNode);
            repo.action({ more: actionId });
            await repo.createNote({
              id,
              title: '',
              content: doc,
              tags: [],
              vaultId: vault.id,
              createdAt: msg.at,
              ...(msg.sender ? { author: whatsappAuthor(msg.sender, meSender, myAuthor) } : {}),
              ...(msg.service ? { service: true } : {}),
              ...(msg.location ? { location: msg.location } : {}),
              ...(msg.edited ? { editedAt: msg.at } : {}),
              ...(mediaFlag ? { media: mediaFlag } : {}),
            });
            imported++;
            if (mediaFlag && imported % 12 === 0) await photos.upload().catch(() => undefined);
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
            if (mountedRef.current) toast('Device storage is full. Import stopped early so existing messages stay safe.');
            cancelledRef.current = true;
            break;
          }
          console.warn('WhatsApp message import skipped:', err);
          failed++;
        }
        if (mountedRef.current && ((i + 1) % 5 === 0 || i === total - 1)) setProgress({ done: i + 1, total });
      }

      if (imported > 0) {
        void photos.upload();
        void engine.sync();
        if (mountedRef.current) {
          if (imported <= LOG_LIMIT) said(`Imported ${plural(imported, 'WhatsApp message')}`, actionId);
          else toast(`Imported ${plural(imported, 'WhatsApp message')}`);
        }
      }

      if (mountedRef.current) {
        setResult({ vault, imported, had, failed, stopped: cancelledRef.current });
        setStage('done');
      }
    } catch (err) {
      if (mountedRef.current) {
        toast(err instanceof Error ? err.message : 'WhatsApp import failed.');
        setStage('review');
      }
    } finally {
      inFlightRef.current = false;
    }
  };

  const pct = progress.total ? Math.min(100, Math.round((progress.done / progress.total) * 100)) : 0;

  return createPortal(
    <div className="dialog-backdrop" {...backdrop}>
      <div ref={dialogRef} className="dialog" role="dialog" aria-modal="true" aria-label="Import from WhatsApp" style={{ maxWidth: 480 }}>
        <div className="dialog__head">
          <h2>Import from WhatsApp</h2>
          <button type="button" className="icon-btn" aria-label="Close" onClick={closeSafe}>
            <Icon name="close" size={18} />
          </button>
        </div>

        {stage === 'pick' && (
          <div className="vault-gap">
            <p className="prose-note">
              In WhatsApp, open any chat → <strong>Export Chat</strong> (with or without media). Pick the exported <code>.zip</code>, <code>_chat.txt</code>, or unzipped folder below. Re-importing a newer export safely adds only new messages.
            </p>
            <div className="button-row">
              <button type="button" className="btn btn--primary" disabled={reading} onClick={() => filesInput.current?.click()}>
                {reading ? 'Reading export…' : 'Choose .zip or .txt'}
              </button>
              <button type="button" className="btn" disabled={reading} onClick={() => folderInput.current?.click()}>
                Choose folder
              </button>
              <input ref={filesInput} type="file" multiple accept=".zip,.txt,application/zip,text/plain" hidden onChange={(e) => void handlePicked(e)} />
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

        {stage === 'review' && opened && (
          <div className="vault-gap">
            <p className="prose-note">
              Found <strong>{plural(opened.chat.messages.length, 'message')}</strong>
              {opened.chat.mediaCount ? ` and ${plural(opened.chat.mediaCount, 'attachment')}` : ''}
              {opened.chat.firstAt ? ` (${dayLabel(opened.chat.firstAt)} – ${dayLabel(opened.chat.lastAt)})` : ''}.
            </p>
            {lockedExistingSpace && !lockedExistingSpace.hidden && (
              <p className="prose-note">
                An earlier space for this chat (“{resolveLockedDisplay(lockedExistingSpace, locked.has(lockedExistingSpace.id)).name}”) is locked or read-only. Unlock it first to merge new messages into it instead of creating a duplicate space.
              </p>
            )}
            <label className="field-row">
              <span className="field-row__label">Destination space</span>
              <select value={targetVaultId} onChange={(e) => setTargetVaultId(e.target.value)}>
                <option value="__new__">New chat space</option>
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
                <input className="text-input" value={spaceName} maxLength={60} onChange={(e) => setSpaceName(e.target.value)} />
              </label>
            )}
            {opened.chat.senders.length > 0 && (
              <label className="field-row">
                <span className="field-row__label">Which sender is you?</span>
                <select value={meSender} onChange={(e) => setMeSender(e.target.value)}>
                  <option value="">None (treat everyone as other senders)</option>
                  {opened.chat.senders.map((s) => (
                    <option key={s.name} value={s.name}>
                      {s.name} ({s.count})
                    </option>
                  ))}
                </select>
              </label>
            )}
            <div className="button-row">
              <button type="button" className="btn btn--primary" onClick={() => void runImport()}>
                Import {plural(opened.chat.messages.length, 'message')}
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
              Importing messages… {progress.done} of {progress.total}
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
              Imported <strong>{plural(result.imported, 'message')}</strong>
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
