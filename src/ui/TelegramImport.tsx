import { useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react';
import { createPortal } from 'react-dom';
import { useNavigate } from 'react-router';
import { canPostWithRole, slowSecondsFor } from '../domain/chatSettings';
import { count as plural } from '../domain/plural';
import { chatSummary, guessMe, isChatOrGroup, joinExports, readTelegramExport, sendersOf, telegramCardId, telegramMessages, type TelegramChat, type TelegramExport, type TelegramMedia, type TelegramMessage } from '../domain/telegramImport';
import { readSticker } from '../domain/stickerFile';
import { STICKER_ANIMATION_MIME } from '../domain/content';
import type { CardReply, JSONNode, MediaKind, Vault } from '../domain/types';
import { readZip } from '../domain/unzip';
import { voiceName } from '../domain/voice';
import { probeAudio } from '../photos/audio';
import { useCards } from '../state/CardsContext';
import { LOG_LIMIT } from '../storage/repository';
import { useBackToClose } from './backStack';
import { Icon } from './Icon';
import { spacePath } from './paths';
import { useToast } from './Toast';
import { useBackdropClose } from './useBackdrop';
import { useAuthor } from './useSaveEntry';
import { useUndo } from './useUndo';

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

const norm = (path: string) => path.replace(/\\/g, '/').replace(/^\/+/, '');
const dirOf = (path: string) => (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '');
const typeLabel = (type: string) =>
  ({ personal_chat: 'Chat', bot_chat: 'Bot', saved_messages: 'Saved Messages', private_group: 'Group', private_supergroup: 'Group', public_supergroup: 'Public group', private_channel: 'Channel', public_channel: 'Public channel' })[type] ?? 'Chat';
/** What an export holds that isn't imported yet: "2 channels, a bot and Saved Messages". */
function laterText(chats: TelegramChat[]): string {
  const count = (types: string[]) => chats.filter((c) => types.includes(c.type)).length;
  const channels = count(['public_channel', 'private_channel']);
  const bots = count(['bot_chat']);
  const parts = [channels ? plural(channels, 'channel') : '', bots ? plural(bots, 'bot') : '', count(['saved_messages']) ? 'Saved Messages' : ''].filter(Boolean);
  const rest = chats.length - channels - bots - count(['saved_messages']);
  if (rest) parts.push(plural(rest, 'other chat'));
  return parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}` : (parts[0] ?? '');
}

const day = (at?: number) => (at ? new Date(at).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : '');

/** What a reply shows of the message it answers: its first words, else what it holds. */
function previewOf(m: TelegramMessage): string {
  const words = m.content
    .flatMap((b) => (b.type === 'paragraph' || b.type === 'codeBlock' ? [b] : (b.content ?? [])))
    .map((b) => (b.content ?? []).map((t) => t.text ?? '').join(''))
    .join(' ')
    .trim();
  if (words) return words.slice(0, 120);
  if (m.media?.look) return { sticker: 'Sticker', round: 'Video message', gif: 'GIF' }[m.media.look];
  return { photo: 'Photo', video: 'Video', voice: 'Voice message', audio: m.media?.name ?? 'Audio', file: m.media?.name ?? 'File' }[m.media?.kind ?? 'file'] ?? 'Message';
}

/**
 * Brings in Telegram chats from Telegram Desktop's export (since 2026-12-10): each chat into a space of its own that
 * shows as a chat, every message an entry at the time it was sent, by who sent it, with its photos, videos, voice
 * messages and files, replies, forwards, edits, reactions, pins and places. Importing the same chat again, from a later
 * export, adds only what's new. See `telegramImport.ts`.
 */
export function TelegramImport({ onClose }: { onClose: () => void }) {
  const { repo, photos, engine, accountId, vaults, locked } = useCards();
  const author = useAuthor();
  const account = useMemo(() => author ?? { id: accountId, name: 'You' }, [author, accountId]);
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

  const cancelledRef = useRef(false);
  const wakeRef = useRef<() => void>(() => {});
  const stop = () => {
    cancelledRef.current = true;
    wakeRef.current();
  };
  const filesInput = useRef<HTMLInputElement>(null);
  const folderInput = useRef<HTMLInputElement>(null);

  /** The space each chat went into before, if it's still one this account can write in. */
  const spaceFor = (chatId: string) => vaults.find((v) => v.chat?.telegram?.chat === chatId && !v.withheld);
  const writable = (v: Vault) => !locked.has(v.id) && canPostWithRole(v.role, v.chat) && !slowSecondsFor(v.role, v.chat);

  const closeSafe = () => {
    if (stage === 'importing') return stop();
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
    const chosen = [...(e.target.files ?? [])];
    e.target.value = '';
    if (!chosen.length) return;
    setReading(true);
    try {
      const files = new Map<string, () => Promise<File>>();
      for (const file of chosen) {
        if (/\.zip$/i.test(file.name) || file.type === 'application/zip' || file.type === 'application/x-zip-compressed') {
          for (const entry of await readZip(file)) {
            const path = norm(entry.path);
            if (path.endsWith('/') || path.includes('__MACOSX/')) continue;
            const name = path.split('/').pop()!;
            files.set(path, async () => new File([await entry.open()], name));
          }
          continue;
        }
        const path = norm((file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name);
        files.set(path, async () => file);
      }
      const exports: TelegramExport[] = [];
      for (const [path, open] of files) {
        if (!/(^|\/)result\.json$/i.test(path)) continue;
        try {
          const read = readTelegramExport(JSON.parse(await (await open()).text()), dirOf(path));
          if (read) exports.push(read);
        } catch {
          // Not one of Telegram's.
        }
      }
      const exported = joinExports(exports);
      if (exported.chats.length && !exported.chats.some(isChatOrGroup)) {
        toast(`That export has ${laterText(exported.chats)}, which can’t be imported yet: only chats with people and groups.`, { sticky: true });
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
      const known = exported.me ?? ((await repo.getMeta(ME_KEY)) as string | undefined);
      const guessed: Record<string, string> = {};
      for (const chat of exported.chats) {
        // A whole account's export says who exported it, which holds in every chat, written in or not.
        const id = spaceFor(chat.id)?.chat?.telegram?.me ?? exported.me ?? guessMe(chat, known);
        if (id) guessed[chat.id] = id;
      }
      setMe(guessed);
      setPicked(new Set(exported.chats.filter(isChatOrGroup).map((c) => c.id)));
      setOpened({ exported, files });
      setStage('review');
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Couldn’t read that export.');
    } finally {
      setReading(false);
    }
  };

  // Chats with people and groups, the latest first, as Telegram lists them; channels, bots and Saved Messages wait.
  const summaries = useMemo(() => new Map((opened?.exported.chats ?? []).map((c) => [c.id, chatSummary(c)])), [opened]);
  const chats = useMemo(() => (opened?.exported.chats ?? []).filter(isChatOrGroup).sort((a, b) => (summaries.get(b.id)?.to ?? 0) - (summaries.get(a.id)?.to ?? 0)), [opened, summaries]);
  const later = (opened?.exported.chats ?? []).filter((c) => !isChatOrGroup(c));
  const chosen = chats.filter((c) => picked.has(c.id));
  // A chat with more than one sender needs to know which is the importer, or that it's nobody.
  const unsure = chosen.filter((c) => me[c.id] === undefined && sendersOf(c).length > 1);

  /** Saves one message's photo or file, returning its block and the kind of entry it makes. */
  const saveMedia = async (m: TelegramMessage, vault: Vault): Promise<{ node: JSONNode; media: MediaKind } | null> => {
    if (!m.media) return null;
    if (m.media.animation) return saveAnimatedSticker(m.media, vault);
    const open = opened!.files.get(norm(m.media.path));
    if (!open) return null;
    const raw = await open();
    // A voice message is named as one recorded here is, by when it was sent, rather than Telegram's file name.
    const name = m.media.kind === 'voice' ? voiceName(new Date(m.at), m.media.name.split('.').pop() || 'ogg') : m.media.name;
    const file = new File([raw], name, { type: m.media.mime ?? raw.type });
    if (m.media.kind === 'photo' || m.media.kind === 'video') {
      const { node } = await photos.addBlock(m.media.kind, file, vault.id);
      return { node: m.media.look ? { ...node, attrs: { ...node.attrs, look: m.media.look } } : node, media: m.media.kind };
    }
    if (m.media.kind === 'voice' || m.media.kind === 'audio') {
      const facts = await probeAudio(file).catch(() => ({ duration: null, peaks: [] as number[] }));
      const attrs = await photos.addFile(file, vault.id, facts.duration ?? m.media.duration ?? null);
      return { node: { type: 'file', attrs: { ...attrs, ...(facts.peaks.length ? { peaks: facts.peaks } : {}) } }, media: 'audio' };
    }
    return { node: { type: 'file', attrs: await photos.addFile(file, vault.id) }, media: 'file' };
  };

  /**
   * An animated sticker: its still drawn from its animation (or Telegram's own small one), the animation kept beside
   * it as a Live Photo's clip is, so it goes where the still goes. Null if neither can be read, to come in as its emoji.
   */
  const saveAnimatedSticker = async (media: TelegramMedia, vault: Vault): Promise<{ node: JSONNode; media: MediaKind } | null> => {
    const raw = await opened!.files.get(norm(media.animation!))?.();
    const json = raw ? await readSticker(raw) : null;
    const drawn = json ? await import('./stickerAnimation').then(({ stickerStill }) => stickerStill(json)).catch(() => null) : null;
    const still = drawn ?? (media.path ? await opened!.files.get(norm(media.path))?.() : null);
    if (!still) return null;
    const animation = json && raw ? new File([raw], media.name, { type: STICKER_ANIMATION_MIME }) : undefined;
    const { node } = await photos.addBlock('photo', new File([still], 'Sticker.webp', { type: still.type || 'image/webp' }), vault.id, { motionVideo: animation });
    return { node: { ...node, attrs: { ...node.attrs, look: 'sticker' } }, media: 'photo' };
  };

  const startImport = async () => {
    if (!opened || !chosen.length) return;
    cancelledRef.current = false;
    setStopped(false);
    setStage('importing');
    const mine = Object.values(me).find((id) => id && id !== NOT_ME);
    if (mine) await repo.setMeta(ME_KEY, mine);

    const planned = chosen.map((chat) => ({ chat, messages: telegramMessages(chat, me[chat.id] || undefined, account) }));
    // Messages are counted as the review counted them; the lines about the chat come in with them, uncounted.
    const total = planned.reduce((n, p) => n + p.messages.filter((m) => !m.service).length, 0);
    let done = 0;
    let action = '';
    let imported = 0;
    let sinceUpload = 0;
    const out: ChatResult[] = [];

    for (const { chat, messages } of planned) {
      if (cancelledRef.current) break;
      const result: ChatResult = { chat, imported: 0, had: 0, failed: 0 };
      out.push(result);
      setProgress({ done, total, chat: chat.name });
      const telegram = { chat: chat.id, ...(me[chat.id] ? { me: me[chat.id] } : {}) };
      let vault = spaceFor(chat.id);
      if (vault && !writable(vault)) {
        result.problem = `Unlock “${vault.name}” first, then import again.`;
        done += messages.filter((m) => !m.service).length;
        continue;
      }
      try {
        if (!vault) {
          const created = await repo.createVaultLocal(accountId, { name: chat.name, pin: null, encryption: null });
          vault = await repo.updateVaultLocal(created.id, { chat: { telegram } });
          void engine.sync();
        } else if (vault.chat?.telegram?.me !== telegram.me) {
          vault = await repo.updateVaultLocal(vault.id, { chat: { ...vault.chat, telegram } });
        }
      } catch {
        result.problem = 'Couldn’t make a space for it.';
        done += messages.filter((m) => !m.service).length;
        continue;
      }
      result.vault = vault;

      const byTelegram = new Map<number, TelegramMessage>(messages.map((m) => [m.id, m]));
      const pins: { target: number; at: number }[] = [];
      for (const m of messages) {
        if (cancelledRef.current) break;
        if (!m.service && ++done % 25 === 0) setProgress({ done, total, chat: chat.name });
        try {
          const id = await telegramCardId(vault.id, chat.id, m.id);
          // One deleted (an import undone) comes in again, as the photo import's does.
          if (await repo.isKept(id)) {
            if (!m.service) result.had++;
            continue;
          }
          const saved = await saveMedia(m, vault);
          // A sticker that can't be shown is its emoji, as Telegram shows it where it can't draw one.
          const fallback = !saved && m.media?.emoji ? m.media.emoji : undefined;
          const missing = m.missing ?? (m.media && !saved && !fallback ? m.media.name : undefined);
          const content: JSONNode[] = [
            ...(saved ? [saved.node] : []),
            ...(fallback ? [{ type: 'paragraph', content: [{ type: 'text', text: fallback }] }] : []),
            ...m.content,
            ...(missing ? [{ type: 'paragraph', content: [{ type: 'text', text: `📎 ${missing} (not in the export)` }] }] : []),
          ];
          let replyTo: CardReply | undefined;
          if (m.replyTo !== undefined) {
            const to = byTelegram.get(m.replyTo);
            replyTo = { id: await telegramCardId(vault.id, chat.id, m.replyTo), ...(to ? { authorName: to.author.name, preview: previewOf(to) } : {}) };
          }
          if (m.pins !== undefined) pins.push({ target: m.pins, at: m.at });
          action = repo.action({ more: action || undefined });
          await repo.createNote({
            id,
            title: '',
            content: { type: 'doc', content: content.length ? content : [{ type: 'paragraph' }] },
            tags: [],
            vaultId: vault.id,
            createdAt: m.at,
            author: m.author,
            telegram: { chat: chat.id, id: m.id },
            ...(saved ? { media: saved.media } : {}),
            ...(m.album !== undefined && saved && (saved.media === 'photo' || saved.media === 'video') ? { batch: `telegram-${chat.id}-${m.album}` } : {}),
            ...(replyTo ? { replyTo } : {}),
            ...(m.forwardedFrom ? { forwardedFrom: m.forwardedFrom } : {}),
            ...(m.editedAt ? { editedAt: m.editedAt } : {}),
            ...(m.location ? { location: m.location } : {}),
            ...(m.reactions ? { reactions: m.reactions } : {}),
            ...(m.service ? { service: true } : {}),
          });
          if (!m.service) result.imported++;
          imported++;
          // Sent up as it goes, so the device holds a few files at a time rather than the whole chat's.
          if (saved && ++sinceUpload % 10 === 0 && !cancelledRef.current) await Promise.race([photos.upload(), new Promise<void>((wake) => (wakeRef.current = wake))]);
        } catch (err) {
          if (!m.service) result.failed++;
          if (/quota/i.test(`${(err as Error)?.name} ${(err as Error)?.message}`)) {
            result.problem = 'This device is out of space. Import again once there’s room: it goes on from here.';
            cancelledRef.current = true;
          }
        }
      }
      // A pinned message stays pinned, from when it was pinned; only by a line brought in now, so one unpinned here stays so.
      for (const pin of pins) {
        const target = await telegramCardId(vault.id, chat.id, pin.target);
        if (!(await repo.isKept(target))) continue;
        repo.action({ more: action || undefined });
        await repo.update(target, { pinnedAt: pin.at });
      }
    }

    if (imported > 0) {
      void photos.upload();
      void engine.sync();
      const text = `Imported ${plural(out.reduce((n, r) => n + r.imported, 0), 'message')} from Telegram`;
      if (imported <= LOG_LIMIT) said(text, action);
      else toast(text);
    }
    setStopped(cancelledRef.current);
    setResults(out);
    setProgress({ done, total, chat: '' });
    setStage('done');
  };

  const pct = progress.total ? Math.round((progress.done / progress.total) * 100) : 0;

  return createPortal(
    <div className="dialog-backdrop" {...backdrop}>
      <div className="dialog photo-import telegram-import" role="dialog" aria-modal="true" aria-label="Import from Telegram">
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
            {chats.length > 1 && (
              <div className="telegram-import__all">
                <span>{chosen.length === chats.length ? `All ${chats.length} chats` : `${chosen.length} of ${chats.length} chats`}</span>
                <button type="button" className="btn btn--quiet" onClick={() => setPicked(chosen.length === chats.length ? new Set() : new Set(chats.map((c) => c.id)))}>
                  {chosen.length === chats.length ? 'Select none' : 'Select all'}
                </button>
              </div>
            )}
            <ul className="telegram-import__chats">
              {chats.map((chat) => {
                const sum = summaries.get(chat.id) ?? chatSummary(chat);
                const senders = sendersOf(chat);
                const before = spaceFor(chat.id);
                const on = picked.has(chat.id);
                return (
                  <li key={chat.id} className="telegram-import__chat">
                    <label className="telegram-import__pick">
                      <input
                        type="checkbox"
                        checked={on}
                        onChange={() => setPicked((cur) => (cur.has(chat.id) ? new Set([...cur].filter((id) => id !== chat.id)) : new Set([...cur, chat.id])))}
                      />
                      <span className="telegram-import__name">{chat.name}</span>
                      <span className="telegram-import__facts">
                        {typeLabel(chat.type)} · {plural(sum.messages, 'message')}
                        {sum.media ? ` · ${plural(sum.media, 'photo or file', 'photos and files')}` : ''}
                        {sum.from ? ` · ${day(sum.from)}${sum.to && day(sum.to) !== day(sum.from) ? ` – ${day(sum.to)}` : ''}` : ''}
                        {before ? ` · adds what’s new to “${before.name}”` : ''}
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
            {later.length > 0 && <p className="prose-note">Not imported yet: {laterText(later)}. Only chats with people and groups come in for now.</p>}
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
