import { useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react';
import { createPortal } from 'react-dom';
import { useNavigate } from 'react-router';
import { VaultSealed } from '../crypto/keyring';
import { canPostWithRole, isFeedSpace, slowSecondsFor } from '../domain/chatSettings';
import { chatKind, chatKindTabs, chatMatches, sortChats, type ChatKind, type ChatOrder } from '../domain/chatSearch';
import { resolveLockedDisplay } from '../domain/lockedDisplay';
import { count as plural } from '../domain/plural';
import { chatSummary, guessMe, canBringIn, joinExports, readTelegramExport, sendersOf, telegramMessages, type TelegramChat, type TelegramExport } from '../domain/telegramImport';
import type { Vault } from '../domain/types';
import { readZip } from '../domain/unzip';
import { MAX_VIDEO_BYTES, VaultClosed } from '../photos/service';
import { useCards } from '../state/CardsContext';
import { chatSpace, saveMessage, savePin, type Saving } from '../telegram/saveMessages';
import { LOG_LIMIT } from '../storage/repository';
import { useBackToClose } from './backStack';
import { ChatKindTabs, ChatListTools } from './ChatListTools';
import { Icon } from './Icon';
import { spacePath } from './paths';
import { useToast } from './Toast';
import { useBackdropClose } from './useBackdrop';
import { useDialogFocus } from './useDialogFocus';
import { useEscapeToClose } from './useEscapeToClose';
import { useAuthor } from './useSaveEntry';
import { useUndo } from './useUndo';
import { useViewOnly, VIEW_ONLY_NOTE } from './viewOnly';

type Stage = 'pick' | 'review' | 'importing' | 'done';
/** Which of a chat's senders is the one importing, by Telegram ID; `NOT_ME` for a chat they didn't write in. */
const NOT_ME = '';
/** Who the importer was in the last chat they said, so the next export asks only when it can't tell. */
const ME_KEY = 'telegram:me';

interface Opened {
  exported: TelegramExport;
  /** Every file picked, by its path, opened only when its message is saved. */
  files: Map<string, () => Promise<File>>;
}

interface ChatResult {
  chat: TelegramChat;
  vault?: Vault;
  imported: number;
  had: number;
  failed: number;
  problem?: string;
}

const MAX_ZIP_ENTRIES = 50_000;
const MAX_RESULT_JSON_BYTES = 100 * 1024 * 1024;
const isQuotaError = (err: unknown) => /quota/i.test(`${(err as { name?: unknown })?.name ?? ''} ${(err as { message?: unknown })?.message ?? ''}`);

const norm = (path: string) => path.replace(/\\/g, '/').replace(/^\/+/, '');
const dirOf = (path: string) => (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '');
const typeLabel = (type: string) =>
  ({ personal_chat: 'Chat', bot_chat: 'Bot', saved_messages: 'Saved Messages', private_group: 'Group', private_supergroup: 'Group', public_supergroup: 'Public group', private_channel: 'Channel', public_channel: 'Public channel' })[type] ?? 'Chat';
/** What an export holds that isn't imported yet: "2 channels and a bot". */
function laterText(chats: TelegramChat[]): string {
  const count = (types: string[]) => chats.filter((c) => types.includes(c.type)).length;
  const channels = count(['public_channel', 'private_channel']);
  const bots = count(['bot_chat']);
  const parts = [channels ? plural(channels, 'channel') : '', bots ? plural(bots, 'bot') : ''].filter(Boolean);
  const rest = chats.length - channels - bots;
  if (rest) parts.push(plural(rest, 'other chat'));
  return parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}` : (parts[0] ?? '');
}

const day = (at?: number) => (at ? new Date(at).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : '');

/**
 * Brings in Telegram chats from Telegram Desktop's export (since 2026-12-10): each chat into a space of its own that
 * shows as a chat, every message an entry at the time it was sent, by who sent it, with its photos, videos, voice
 * messages and files, replies, forwards, edits, reactions, pins and places. Importing the same chat again, from a later
 * export, adds only what's new. See `telegramImport.ts`.
 */
export function TelegramImport({ onClose }: { onClose: () => void }) {
  const { repo, photos, engine, accountId, vaults, locked, locks, keyring } = useCards();
  const author = useAuthor();
  const account = useMemo(() => author ?? { id: accountId, name: 'You' }, [author, accountId]);
  const viewOnly = useViewOnly();
  const navigate = useNavigate();
  const toast = useToast();
  const { said } = useUndo();

  const [stage, setStage] = useState<Stage>('pick');
  const [reading, setReading] = useState(false);
  const [opened, setOpened] = useState<Opened | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [me, setMe] = useState<Record<string, string>>({});
  const [progress, setProgress] = useState({ done: 0, total: 0, chat: '' });
  const [results, setResults] = useState<ChatResult[]>([]);
  const [stopped, setStopped] = useState(false);
  const [query, setQuery] = useState('');
  const [order, setOrder] = useState<ChatOrder>('latest');
  const [kind, setKind] = useState<ChatKind>('all');

  const mountedRef = useRef(true);
  const inFlightRef = useRef(false);
  const cancelledRef = useRef(false);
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

  /** The space each chat went into before (including locked/withheld spaces so we never duplicate into a new unencrypted space). */
  const spaceFor = (chatId: string) => vaults.find((v) => v.chat?.telegram?.chat === chatId);
  const writable = (v: Vault) =>
    !v.withheld &&
    !locked.has(v.id) &&
    (!v.encryption || !!keyring.key(v.id)) &&
    !isFeedSpace(v) &&
    canPostWithRole(v.role, v.chat) &&
    !slowSecondsFor(v.role, v.chat);
  const isVaultClosedLive = (v: Vault) =>
    (v.lock !== 'none' && !locks.getOpen().has(v.id)) || (!!v.encryption && !keyring.key(v.id));

  const closeSafe = () => {
    if (stage === 'importing') return stop();
    onClose();
  };
  const dialogRef = useRef<HTMLDivElement>(null);
  const backdrop = useBackdropClose(closeSafe);
  useBackToClose(closeSafe);
  useDialogFocus(dialogRef);
  useEscapeToClose(() => {
    // A search typed is cleared first, as a search field's Escape does.
    if (query && stage === 'review') return setQuery('');
    closeSafe();
  });

  const handlePicked = async (e: ChangeEvent<HTMLInputElement>) => {
    const chosen = [...(e.target.files ?? [])];
    e.target.value = '';
    if (!chosen.length) return;
    setReading(true);
    try {
      const files = new Map<string, () => Promise<File>>();
      const fileSizes = new Map<string, number>();
      let totalEntries = 0;
      for (const file of chosen) {
        if (/\.zip$/i.test(file.name) || file.type === 'application/zip' || file.type === 'application/x-zip-compressed') {
          const entries = await readZip(file);
          totalEntries += entries.length;
          if (totalEntries > MAX_ZIP_ENTRIES) {
            throw new Error(`That ZIP has more than ${MAX_ZIP_ENTRIES.toLocaleString()} entries and can’t be imported in one archive.`);
          }
          for (const entry of entries) {
            const path = norm(entry.path);
            if (path.endsWith('/') || path.includes('__MACOSX/')) continue;
            const name = path.split('/').pop()!;
            const limit = /(^|\/)result\.json$/i.test(path) ? MAX_RESULT_JSON_BYTES : MAX_VIDEO_BYTES;
            fileSizes.set(path, entry.size);
            files.set(path, async () => {
              if (entry.size > limit) throw new Error(`${name} exceeds the maximum file size.`);
              return new File([await entry.open(limit)], name);
            });
          }
          continue;
        }
        const path = norm((file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name);
        fileSizes.set(path, file.size);
        files.set(path, async () => {
          if (file.size > MAX_VIDEO_BYTES) throw new Error(`${file.name} exceeds the maximum file size.`);
          return file;
        });
      }
      const exports: TelegramExport[] = [];
      for (const [path, open] of files) {
        if (!/(^|\/)result\.json$/i.test(path)) continue;
        if ((fileSizes.get(path) ?? 0) > MAX_RESULT_JSON_BYTES) continue;
        try {
          const f = await open();
          if (f.size > MAX_RESULT_JSON_BYTES) continue;
          const read = readTelegramExport(JSON.parse(await f.text()), dirOf(path));
          if (read) exports.push(read);
        } catch {
          // Not one of Telegram's.
        }
      }
      if (!mountedRef.current) return;
      const exported = joinExports(exports);
      if (exported.chats.length && !exported.chats.some(canBringIn)) {
        toast(`That export has ${laterText(exported.chats)}, which can’t be imported yet: only chats with people, groups and Saved Messages.`, { sticky: true });
        return;
      }
      if (!exported.chats.length) {
        const html = [...files.keys()].some((p) => /(^|\/)messages\d*\.html$/i.test(p));
        toast(
          html
            ? 'That export is in HTML. Export the chat again in Telegram Desktop and choose “Machine-readable JSON” as the format.'
            : 'No Telegram export was found. In Telegram Desktop, open the chat’s ⋮ menu, Export chat history, and choose JSON.',
          { sticky: true },
        );
        return;
      }
      // Who the importer is in each chat: the export's own, else the one chosen before, else a guess.
      const known = exported.me ?? ((await repo.getMeta(ME_KEY).catch(() => undefined)) as string | undefined);
      if (!mountedRef.current) return;
      const guessed: Record<string, string> = {};
      for (const chat of exported.chats) {
        // A whole account's export says who exported it, which holds in every chat, written in or not.
        const id = spaceFor(chat.id)?.chat?.telegram?.me ?? exported.me ?? guessMe(chat, known);
        if (id) guessed[chat.id] = id;
      }
      setMe(guessed);
      setPicked(new Set(exported.chats.filter(canBringIn).map((c) => c.id)));
      setOpened({ exported, files });
      setStage('review');
    } catch (err) {
      if (mountedRef.current) toast(err instanceof Error ? err.message : 'Couldn’t read that export.');
    } finally {
      if (mountedRef.current) setReading(false);
    }
  };

  // Every chat in the export, in tabs by kind; those that can come in (chats, groups, Saved Messages) to tick, channels
  // and bots shown as coming later.
  const summaries = useMemo(() => new Map((opened?.exported.chats ?? []).map((c) => [c.id, chatSummary(c)])), [opened]);
  const every = opened?.exported.chats ?? [];
  const chats = every.filter(canBringIn);
  const later = every.filter((c) => !canBringIn(c));
  const tabs = chatKindTabs(every.map((c) => c.type));
  const inTab = tabs.some((t) => t.id === kind) ? kind : 'all';
  const chosen = chats.filter((c) => picked.has(c.id));
  const shown = sortChats(
    every.filter((c) => (inTab === 'all' || chatKind(c.type) === inTab) && chatMatches(c.name, query)),
    order,
    (c) => c.name,
    (c) => summaries.get(c.id)?.to ?? 0,
  );
  // Select all picks the chats shown, as a filtered list's does; ones picked before stay picked.
  const pickable = shown.filter(canBringIn);
  const allShown = pickable.length > 0 && pickable.every((c) => picked.has(c.id));
  const narrowed = !!query || inTab !== 'all';
  // A chat with more than one sender needs to know which is the importer, or that it's nobody.
  const unsure = chosen.filter((c) => me[c.id] === undefined && sendersOf(c).length > 1);

  const startImport = async () => {
    if (!opened || !chosen.length || inFlightRef.current) return;
    if (viewOnly) {
      toast(VIEW_ONLY_NOTE);
      return;
    }
    inFlightRef.current = true;
    cancelledRef.current = false;
    setStopped(false);
    setStage('importing');
    let done = 0;
    let total = 0;
    const out: ChatResult[] = [];
    try {
      const mine = Object.values(me).find((id) => id && id !== NOT_ME);
      if (mine) await repo.setMeta(ME_KEY, mine).catch(() => undefined);

      const planned = chosen.map((chat) => ({ chat, messages: telegramMessages(chat, me[chat.id] || undefined, account) }));
      // Messages are counted as the review counted them; the lines about the chat come in with them, uncounted.
      total = planned.reduce((n, p) => n + p.messages.filter((m) => !m.service).length, 0);
      const actionRef = { current: '' };
      let imported = 0;
      let sinceUpload = 0;

      for (const { chat, messages } of planned) {
        if (cancelledRef.current || !mountedRef.current) break;
        const result: ChatResult = { chat, imported: 0, had: 0, failed: 0 };
        out.push(result);
        if (mountedRef.current) setProgress({ done, total, chat: chat.name });
        let vault = spaceFor(chat.id);
        if (vault && !writable(vault)) {
          const label = vault.hidden && locked.has(vault.id) ? 'this space' : `“${resolveLockedDisplay(vault, locked.has(vault.id)).name}”`;
          result.problem = `Unlock ${label} first, then import again.`;
          done += messages.filter((m) => !m.service).length;
          continue;
        }
        try {
          vault = await chatSpace(repo, accountId, vault, chat, me[chat.id] || undefined);
          // A new space, or one newly in the Telegram folder, to the other devices.
          void engine.sync();
        } catch {
          result.problem = 'Couldn’t make a space for it.';
          done += messages.filter((m) => !m.service).length;
          continue;
        }
        result.vault = vault;

        const saving: Saving = { repo, photos, vaultId: vault.id, chatId: chat.id, files: opened.files, known: new Map(messages.map((m) => [m.id, m])), action: actionRef };
        const pins: { target: number; at: number }[] = [];
        for (const m of messages) {
          if (cancelledRef.current || !mountedRef.current) break;
          if (isVaultClosedLive(vault)) {
            result.problem = 'Space was locked during import. Unlock it and import again to continue.';
            break;
          }
          if (!m.service && ++done % 25 === 0 && mountedRef.current) setProgress({ done, total, chat: chat.name });
          try {
            const outcome = await saveMessage(saving, m, (one) => (one.album !== undefined ? `telegram-${chat.id}-${one.album}` : undefined));
            if (outcome === 'had') {
              if (!m.service) result.had++;
              continue;
            }
            if (m.pins !== undefined) pins.push({ target: m.pins, at: m.at });
            if (!m.service) result.imported++;
            imported++;
            // Sent up as it goes, so the device holds a few files at a time rather than the whole chat's.
            if (outcome === 'saved-file' && ++sinceUpload % 10 === 0 && !cancelledRef.current && mountedRef.current) {
              await Promise.race([photos.upload().catch(() => undefined), new Promise<void>((wake) => (wakeRef.current = wake))]);
            }
          } catch (err) {
            if (err instanceof VaultSealed || err instanceof VaultClosed) {
              result.problem = 'Space was locked during import. Unlock it and import again to continue.';
              break;
            }
            if (!m.service) result.failed++;
            if (isQuotaError(err)) {
              result.problem = 'This device is out of space. Import again once there’s room: it goes on from here.';
              cancelledRef.current = true;
            }
          }
        }
        // A pinned message stays pinned, from when it was pinned; only by a line brought in now, so one unpinned here stays so.
        if (!cancelledRef.current && mountedRef.current && !isVaultClosedLive(vault)) {
          for (const pin of pins) {
            if (cancelledRef.current || !mountedRef.current || isVaultClosedLive(vault)) break;
            await savePin(saving, pin.target, pin.at).catch(() => undefined);
          }
        }
      }

      if (imported > 0) {
        void photos.upload();
        void engine.sync();
        if (mountedRef.current) {
          const text = `Imported ${plural(out.reduce((n, r) => n + r.imported, 0), 'message')} from Telegram`;
          if (imported <= LOG_LIMIT) said(text, actionRef.current);
          else toast(text);
        }
      }
      if (mountedRef.current) {
        setStopped(cancelledRef.current);
        setResults(out);
        setProgress({ done, total, chat: '' });
        setStage('done');
      }
    } catch (err) {
      if (mountedRef.current) {
        toast(err instanceof Error ? err.message : 'Telegram import failed.');
        setStage('review');
      }
    } finally {
      inFlightRef.current = false;
    }
  };

  const pct = progress.total ? Math.round((progress.done / progress.total) * 100) : 0;

  return createPortal(
    <div className="dialog-backdrop" {...backdrop}>
      <div ref={dialogRef} tabIndex={-1} className="dialog photo-import telegram-import" role="dialog" aria-modal="true" aria-label="Import from Telegram">
        <div className="dialog__head">
          <h2>Import from Telegram</h2>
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
        <input ref={filesInput} type="file" multiple accept=".zip,application/zip,application/x-zip-compressed" hidden onChange={(e) => void handlePicked(e)} />

        {stage === 'pick' && (
          <div className="photo-import__body">
            <p className="prose-note">Each chat comes in as a space of its own, with every message at the time it was sent, by who sent it: photos, videos, voice messages and files, replies, forwards, reactions and pins. Import a later export of the same chat to add what’s new.</p>
            <ol className="telegram-import__steps">
              <li>
                In <strong>Telegram Desktop</strong> on a computer, open the chat, then <strong>⋮ → Export chat history</strong>. For all your chats, use <strong>Settings → Advanced → Export Telegram data</strong>.
              </li>
              <li>
                Tick photos, videos, voice messages and files, and choose <strong>Machine-readable JSON</strong> as the format.
              </li>
              <li>Choose the folder it made here, or a ZIP of it.</li>
            </ol>
            {reading ? (
              <p className="photo-import__reading" role="status">
                Reading the export…
              </p>
            ) : (
              <div className="photo-import__picks">
                <button type="button" className="btn btn--primary" onClick={() => folderInput.current?.click()}>
                  <Icon name="folder" size={16} />
                  Choose folder
                </button>
                <button type="button" className="btn" onClick={() => filesInput.current?.click()}>
                  <Icon name="attach" size={16} />
                  Choose ZIP
                </button>
              </div>
            )}
          </div>
        )}

        {stage === 'review' && opened && (
          <div className="photo-import__body">
            <ChatKindTabs tabs={tabs} kind={inTab} onKind={setKind} />
            <ChatListTools count={every.length} query={query} onQuery={setQuery} order={order} onOrder={setOrder} />
            {pickable.length > 1 && (
              <div className="telegram-import__all">
                <span>{chosen.length === chats.length ? `All ${chats.length} chats` : `${chosen.length} of ${chats.length} chats`}</span>
                <button
                  type="button"
                  className="btn btn--quiet"
                  onClick={() =>
                    setPicked((cur) => {
                      const next = new Set(cur);
                      for (const c of pickable) {
                        if (allShown) next.delete(c.id);
                        else next.add(c.id);
                      }
                      return next;
                    })
                  }
                >
                  {allShown ? (narrowed ? 'Select none of these' : 'Select none') : narrowed ? `Select these ${pickable.length}` : 'Select all'}
                </button>
              </div>
            )}
            {query && !shown.length && <p className="prose-note">No chats called “{query.trim()}”.</p>}
            <ul className="telegram-import__chats" hidden={!shown.length}>
              {shown.map((chat) => {
                const sum = summaries.get(chat.id) ?? chatSummary(chat);
                const senders = sendersOf(chat);
                const before = spaceFor(chat.id);
                const beforeVisible = before && !(before.hidden && locked.has(before.id)) ? before : undefined;
                const beforeLabel = beforeVisible ? resolveLockedDisplay(beforeVisible, locked.has(beforeVisible.id)).name : '';
                const can = canBringIn(chat);
                const on = can && picked.has(chat.id);
                return (
                  <li key={chat.id} className={`telegram-import__chat${can ? '' : ' is-later'}`}>
                    <label className="telegram-import__pick">
                      <input
                        type="checkbox"
                        disabled={!can}
                        checked={on}
                        onChange={() => setPicked((cur) => (cur.has(chat.id) ? new Set([...cur].filter((id) => id !== chat.id)) : new Set([...cur, chat.id])))}
                      />
                      <span className="telegram-import__name">{chat.name}</span>
                      <span className="telegram-import__facts">
                        {typeLabel(chat.type)} · {plural(sum.messages, 'message')}
                        {sum.media ? ` · ${plural(sum.media, 'photo or file', 'photos and files')}` : ''}
                        {sum.from ? ` · ${day(sum.from)}${sum.to && day(sum.to) !== day(sum.from) ? ` – ${day(sum.to)}` : ''}` : ''}
                        {beforeVisible ? ` · adds what’s new to “${beforeLabel}”` : ''}
                        {can ? '' : ` · ${chatKind(chat.type) === 'bots' ? 'bots' : 'channels'} come later`}
                      </span>
                    </label>
                    {on && senders.length > 1 && (
                      <label className="telegram-import__me">
                        <span>Which one is you?</span>
                        <select value={me[chat.id] ?? '?'} onChange={(e) => setMe((cur) => ({ ...cur, [chat.id]: e.target.value }))}>
                          {me[chat.id] === undefined && (
                            <option value="?" disabled>
                              Choose…
                            </option>
                          )}
                          {senders.map((s) => (
                            <option key={s.id} value={s.id}>
                              {s.name} ({plural(s.messages, 'message')})
                            </option>
                          ))}
                          <option value={NOT_ME}>None, I didn’t write in it</option>
                        </select>
                      </label>
                    )}
                  </li>
                );
              })}
            </ul>
            {later.length > 0 && inTab === 'all' && !query && <p className="prose-note">Not imported yet: {laterText(later)}. Channels and bots come later.</p>}
            <p className="prose-note">
              Your messages show on the right, as yours; everyone else’s on the left with their name. Files are uploaded to your Google Drive in the background.{' '}
              {chosen.reduce((n, c) => n + c.messages.length, 0) <= LOG_LIMIT ? 'You can undo the whole import in one step. ' : ''}Stopped partway, import again to go on from there.
            </p>
            <div className="photo-import__actions">
              <button type="button" className="btn btn--quiet" onClick={() => (setOpened(null), setStage('pick'))}>
                Back
              </button>
              <button type="button" className="btn btn--primary" disabled={!chosen.length || unsure.length > 0} title={unsure.length ? `Say which one is you in ${unsure[0].name}` : undefined} onClick={() => void startImport()}>
                Import {chosen.length === 1 ? chosen[0].name : plural(chosen.length, 'chat')}
              </button>
            </div>
          </div>
        )}

        {stage === 'importing' && (
          <div className="photo-import__body">
            <div className="dups-progress" role="status">
              <p>
                Importing {progress.done.toLocaleString()} of {plural(progress.total, 'message')}…
              </p>
              <div className="dups-progress__track" aria-hidden="true">
                <div className="dups-progress__fill" style={{ width: `${pct}%` }} />
              </div>
              {progress.chat && <p className="prose-note photo-import__file">{progress.chat}</p>}
            </div>
            <div className="photo-import__actions">
              <button type="button" className="btn btn--quiet" onClick={stop}>
                Stop
              </button>
            </div>
          </div>
        )}

        {stage === 'done' && (
          <div className="photo-import__body">
            {stopped && <p className="photo-import__done">Import stopped. Import again to go on from there.</p>}
            <ul className="telegram-import__chats">
              {results.map((r) => (
                <li key={r.chat.id} className="telegram-import__chat telegram-import__chat--done">
                  <span className="telegram-import__name">{r.vault?.name ?? r.chat.name}</span>
                  <span className="telegram-import__facts">
                    {r.problem ??
                      [r.imported || !r.had ? `${plural(r.imported, 'message')} imported` : 'nothing new', r.had ? `${r.had.toLocaleString()} already here` : '', r.failed ? `${r.failed.toLocaleString()} couldn’t be imported` : ''].filter(Boolean).join(' · ')}
                  </span>
                  {r.vault && (r.imported > 0 || r.had > 0) && (
                    <button
                      type="button"
                      className="btn btn--quiet"
                      onClick={() => {
                        onClose();
                        void navigate(spacePath(r.vault!));
                      }}
                    >
                      Open
                    </button>
                  )}
                </li>
              ))}
            </ul>
            <div className="photo-import__actions">
              <button type="button" className="btn btn--primary" onClick={onClose}>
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
