import { Extension, wrappingInputRule, type Editor as TiptapEditor, type Range } from '@tiptap/core';
import { TaskItem, TaskList } from '@tiptap/extension-list';
import { Plugin } from '@tiptap/pm/state';
import { ScrollJump, toEnd } from './ScrollJump';
import { useBackToClose } from './backStack';
import { composing } from './composing';
import { useEscapeToClose } from './useEscapeToClose';
import { useKeyboardLift } from './useKeyboardLift';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import { EditorContent, useEditor } from '@tiptap/react';
import { StarterKit } from '@tiptap/starter-kit';
import { Placeholder } from '@tiptap/extensions';
import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { canWriteIn, diaryVault, quickNotesVault } from '../domain/access';
import { STICKER_ANIMATION_MIME } from '../domain/content';
import { readSticker } from '../domain/stickerFile';
import type { PickedSticker } from './StickerPicker';

const StickerPicker = lazy(() => import('./StickerPicker').then((m) => ({ default: m.StickerPicker })));
import { DISAPPEAR_OPTIONS, formatDuration, isChatSpace, isSavedMessages, LIVE_LOCATION_OPTIONS, slowSecondsFor } from '../domain/chatSettings';
import { mentionHandle, MENTION_TOKEN } from '../domain/aliases';
import { addDays, formatTime, parseDateKey, parseTime, relativeDay } from '../domain/dates';
import { DUE, dueWord, entriesFromDoc, parseDue, TAG, type Entry } from '../domain/entry';
import { captionParagraph, extractShortCaption, splitPureMediaEntries } from '../domain/mediaEntry';
import { count as plural } from '../domain/plural';
import { parseRepeat, REPEAT_CHOICES, repeatLabel, repeatWord } from '../domain/repeat';
import { isGroupName, settleTags } from '../domain/tagGroups';
import { effectiveType, type StreamFilter } from '../domain/stream';
import { displayTitle, formatLocation, previewParts } from '../domain/content';
import { applyEntriesPieces, extractEntriesPieces } from '../domain/translateDoc';
import { trackEvent } from '../state/telemetry';
import { vaultAllowsCloudTranslate } from '../domain/privacyTiers';
import { cardPayloadTitle, formatReminderTime } from '../domain/entryReminders';
import { EMPTY_DOC, type CardLocation, type CardPayload, type CardReply, type JSONNode, type NoteCard, type TodoCard } from '../domain/types';
import type { EntryReminderScope, GifItem } from '../sync/protocol';
import { fetchGifBlob } from '../sync/http';
import { startLiveLocationTracking } from '../state/chatWave';
import { addScheduledCard, setEntryReminder } from '../state/entryReminders';
import { ReminderDialog } from './ReminderPicker';
import { authorForVault } from './spaceMembers';
import { useAuthor } from './useSaveEntry';
import { getCurrentLocation, warmPlace } from './location';
import { ANDROID_LOCATION_NOTE, isAndroidBrowser } from '../photos/raw';
import { MediaSendSheet, type MediaSendOptions, type StagedMediaSendItem } from './MediaSendSheet';
import { PlacePicker } from './PlacePicker';
import { usePlaceName } from './placeNames';
import { useCards, useServices, useToday } from '../state/CardsContext';
import { linkTitle } from '../domain/cardIndex';
import { clipboardProps, titleResolver } from './editor/clipboardStyle';
import { ClipboardChoices } from './editor/clipboardChoices';
import { useEditorMenu } from './editor/editorMenu';
import { FileVault } from './files';
import { CodeHighlight } from './editor/codeHighlight';
import { FileBlock } from './editor/file';
import { PttStyle } from './editor/pttStyle';
import { Photo } from './editor/photo';
import { usePhotoInput } from './editor/photoInput';
import { commonSlashItems, slashBlock, typeahead, useTypeaheadMenu, type MenuItem } from './editor/suggest';
import { rememberRecentEmoji, searchEmojiEntries } from './emojiData';
import { Icon } from './Icon';
import { LockedVault } from './LockedVault';
import { useSayReminderSet } from './useSayReminderSet';
import { useToast } from './Toast';
import { useKeptHere } from './useKeptHere';
import { useUndo } from './useUndo';
import { BOX_PASTE, type ForwardedPaste } from './useEntryShortcuts';
import { journalDefaults, useSaveEntries } from './useSaveEntry';
import { journalPath } from './paths';
import { tagNamedIn, tagsFor } from '../domain/tagScope';
import type { SpaceMemberItem } from './spaceMembers';
import { sendVaultTyping } from '../sync/http';
import { sendTelegramTyping } from '../telegram/presence';
import { SEND_LANG_AUTO, useSpaceSendTarget, useSpaceTranslateContext, useTranslatedSnippet } from './spaceTranslate';
import { hasTranslatableText, languageName, languageOptionLabel, refreshTranslateUsage, TRANSLATE_LANGUAGES, translateDraftText, translationEngineLabel, useTranslateUsage } from './translate';

/** Enter saves on a computer. On a phone, Return makes a new line and the button saves. */
const enterSaves = () => !window.matchMedia('(pointer: coarse)').matches;

const EMPTY: JSONNode = { type: 'doc', content: [{ type: 'paragraph' }] };
const EMPTY_TODO: JSONNode = { type: 'doc', content: [{ type: 'taskList', content: [{ type: 'taskItem', attrs: { checked: false }, content: [{ type: 'paragraph' }] }] }] };

/** `TODO ` at the start of a line makes a checkbox, like `[] ` does. */
const TodoWord = Extension.create({
  name: 'todoWord',
  addInputRules() {
    return [wrappingInputRule({ find: /^\s*TODO\s$/, type: this.editor.schema.nodes.taskItem, getAttributes: () => ({ checked: false }) })];
  },
});

/** Shows `#tags`, `@dates` (and times/repeats), and `@mentions` as they're typed. */
function tokenHighlight(today: () => string, mentionHandles: () => ReadonlySet<string>) {
  return Extension.create({
    name: 'tokenHighlight',
    addProseMirrorPlugins() {
      return [
        new Plugin({
          props: {
            decorations: (state) => {
              const marks: Decoration[] = [];
              const handles = mentionHandles();
              state.doc.descendants((node, pos) => {
                // Code is saved as typed (see `entriesFromDoc`), so nothing in it is shown as a marker.
                if (node.type.name === 'codeBlock') return false;
                if (!node.isText || !node.text || node.marks.some((m) => m.type.name === 'code')) return;
                // The word with its sign: after the space the pattern matched first.
                const mark = (m: RegExpMatchArray, kind: string) => {
                  const from = pos + (m.index ?? 0) + m[1].length;
                  marks.push(Decoration.inline(from, from + 1 + m[2].length, { class: `token token--${kind}` }));
                };
                for (const m of node.text.matchAll(TAG)) mark(m, 'tag');
                for (const m of node.text.matchAll(DUE)) if (dueWord(m[2], today())) mark(m, 'date');
                if (handles.size) {
                  for (const m of node.text.matchAll(MENTION_TOKEN)) {
                    if (!dueWord(m[2], today()) && handles.has(m[2].toLowerCase())) mark(m, 'mention');
                  }
                }
              });
              return DecorationSet.create(state.doc, marks);
            },
          },
        }),
      ];
    },
  });
}

/** An entry being replied to, optionally quoting a highlighted passage from it. */
export interface ReplyTarget {
  card: NoteCard | TodoCard;
  quote?: string;
}

/** Normalizes a highlighted passage for a quoted reply. */
export function normalizeReplyQuote(quote?: string): string | undefined {
  const clean = quote?.replace(/\s+/g, ' ').trim();
  return clean ? clean.slice(0, 240) : undefined;
}

/** What an entry keeps of the one it replies to. */
export function replyOf(target: ReplyTarget): CardReply {
  const { card } = target;
  if (card.viewOnce) {
    return {
      id: card.id,
      ...(card.author?.name ? { authorName: card.author.name } : {}),
      preview: 'View-once message',
    };
  }
  const quote = normalizeReplyQuote(target.quote);
  return {
    id: card.id,
    ...(card.author?.name ? { authorName: card.author.name } : {}),
    preview: (quote ?? displayTitle(card)).slice(0, 120),
    ...(quote ? { quote } : {}),
  };
}

const matches = (words: string, query: string) => words.toLowerCase().includes(query.trim().toLowerCase());

/**
 * The box at the bottom of the journal: a small editor that formats as you type. `[] ` or `TODO ` makes a
 * checkbox, `#` suggests tags, `@` suggests due dates and `/` lists what can be added. Each checkbox saves as
 * a todo and the rest as a note (see `entriesFromDoc`), into whatever the journal is narrowed to: its tag and
 * vault, a todo when it shows todos (due today when it shows what's due today), and the day it shows.
 */
export function JournalBox({
  filter,
  replyTo,
  onClearReply,
  onSent,
  members = [],
  vaultAlias,
  typingVaultId,
  telegramTypingVaultId,
}: {
  filter: StreamFilter;
  replyTo?: ReplyTarget | null;
  onClearReply?: () => void;
  onSent?: () => void;
  members?: readonly SpaceMemberItem[];
  vaultAlias?: string | null;
  typingVaultId?: string | null;
  telegramTypingVaultId?: string | null;
}) {
  const { index, vaults, accountId, locked, drafts, sharedInto, photos, repo, engine } = useCards();
  const { keyring } = useServices();
  const author = useAuthor();
  const today = useToday();
  const keptHere = useKeptHere();
  useKeyboardLift();
  const toast = useToast();
  const sayReminderSet = useSayReminderSet();
  const { said } = useUndo();
  const { saveEntries } = useSaveEntries();
  const menu = useTypeaheadMenu();
  const [, redraw] = useState(0);
  // The vault to unlock before the text can be saved (a `#diary` line, say); its PIN is asked for right above the box.
  const [unlock, setUnlock] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [translatingDraft, setTranslatingDraft] = useState(false);
  const [draftPreview, setDraftPreview] = useState<{
    docJson: string;
    to: string;
    from: string;
    text: string;
    pieces: string[];
    via?: 'server' | 'device';
    sig?: string;
  } | null>(null);
  const spaceTranslate = useSpaceTranslateContext();
  const translateUsage = useTranslateUsage();
  const activeSendTarget = useSpaceSendTarget(replyTo?.card.id);
  const effectiveSendTo = activeSendTarget.code;
  useEffect(() => {
    if (spaceTranslate?.sendEnabled) void refreshTranslateUsage();
  }, [spaceTranslate?.sendEnabled]);
  const replyPreviewText = useTranslatedSnippet({
    card: replyTo && !replyTo.quote ? replyTo.card : undefined,
    customId: replyTo?.quote ? `${replyTo.card.id}:composer-quote` : undefined,
    customText: replyTo?.quote,
    vaultId: replyTo?.card.vaultId,
    createdAt: replyTo?.card.createdAt ?? 0,
    fallback: replyTo ? (replyTo.quote || displayTitle(replyTo.card)) : '',
  });
  const [stagedMedia, setStagedMedia] = useState<{ files: File[]; caption: string; items?: StagedMediaSendItem[]; opts?: MediaSendOptions; waiting?: boolean } | null>(null);
  const [sendProgress, setSendProgress] = useState<{ done: number; total: number } | null>(null);
  const [plusOpen, setPlusOpen] = useState(false);
  const [stickersOpen, setStickersOpen] = useState(false);
  const [sendMenuMode, setSendMenuMode] = useState<'choices' | 'schedule' | 'remind' | 'disappear' | null>(null);
  const [disappearSec, setDisappearSec] = useState(0);
  const [viewOnce, setViewOnce] = useState(false);
  const [liveLocMenuOpen, setLiveLocMenuOpen] = useState(false);
  const [location, setLocation] = useState<CardLocation | null>(null);
  // Where it's written, picked on a map instead of where the device is (`PlacePicker`).
  const [placing, setPlacing] = useState(false);
  const placeName = usePlaceName(location);
  const [locating, setLocating] = useState(false);
  const [slowUntil, setSlowUntil] = useState<number>(0);
  const [nowSec, setNowSec] = useState(() => Date.now());
  const plusRef = useRef<HTMLDivElement>(null);
  const sendMenuRef = useRef<HTMLDivElement>(null);
  const disappearMenuRef = useRef<HTMLDivElement>(null);
  const longPressRef = useRef<number | null>(null);
  const longPressedRef = useRef(false);
  const longPressOriginRef = useRef<{ x: number; y: number } | null>(null);
  const clearLongPress = () => {
    if (longPressRef.current) {
      window.clearTimeout(longPressRef.current);
      longPressRef.current = null;
    }
    longPressOriginRef.current = null;
  };
  useEffect(() => clearLongPress, []);

  const activeVault = filter.vaultId ? vaults.find((v) => v.id === filter.vaultId) : undefined;
  const placeholderText =
    activeVault && isChatSpace(activeVault) && !isSavedMessages(activeVault)
      ? `Message ${activeVault.name}…`
      : 'Write a note…';
  const slowSeconds = activeVault ? slowSecondsFor(activeVault.role, activeVault.chat) : 0;
  const slowRemaining = slowSeconds > 0 && slowUntil > nowSec ? Math.ceil((slowUntil - nowSec) / 1000) : 0;

  useEffect(() => {
    if (slowRemaining <= 0) return;
    const id = window.setInterval(() => setNowSec(Date.now()), 500);
    return () => window.clearInterval(id);
  }, [slowRemaining > 0]);

  const attachLocation = async () => {
    if (locating) return;
    setLocating(true);
    try {
      setLocation(await getCurrentLocation());
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Could not get your current location.');
    } finally {
      setLocating(false);
    }
  };

  useBackToClose(() => setPlusOpen(false), plusOpen);
  useEscapeToClose(() => setPlusOpen(false), plusOpen);

  useEffect(() => {
    if (!plusOpen) return;
    const onDown = (e: PointerEvent) => {
      if (plusRef.current && !plusRef.current.contains(e.target as Node)) setPlusOpen(false);
    };
    document.addEventListener('pointerdown', onDown);
    return () => {
      document.removeEventListener('pointerdown', onDown);
    };
  }, [plusOpen]);

  const sendMenuOpen = sendMenuMode === 'choices' || sendMenuMode === 'disappear';
  useBackToClose(() => setSendMenuMode(null), sendMenuOpen);
  useEscapeToClose(() => {
    setSendMenuMode(null);
    editorRef.current?.commands.focus();
  }, sendMenuOpen);

  useEffect(() => {
    if (!sendMenuOpen) return;
    // Move keyboard focus into the active menu so pressing Enter selects the first item cleanly.
    requestAnimationFrame(() => {
      const container = sendMenuMode === 'disappear' ? disappearMenuRef.current : sendMenuRef.current;
      container?.querySelector<HTMLButtonElement>('button')?.focus();
    });
    const onDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (sendMenuRef.current?.contains(target) || disappearMenuRef.current?.contains(target)) return;
      setSendMenuMode(null);
    };
    document.addEventListener('pointerdown', onDown);
    return () => {
      document.removeEventListener('pointerdown', onDown);
    };
  }, [sendMenuMode, sendMenuOpen]);

  const todoFirst = effectiveType(filter) === 'todo';
  const start = todoFirst ? EMPTY_TODO : EMPTY;
  const photoVault = filter.vaultId ?? quickNotesVault(vaults, accountId)?.id;
  const scheduleVault = photoVault ? vaults.find((v) => v.id === photoVault) : undefined;
  const canRemindEveryoneHere = !!scheduleVault && (scheduleVault.members ?? 1) > 1 && scheduleVault.role !== 'viewer';
  const latest = useRef({ index, today, photoVault, filter, saving, translatingDraft, vaults, locked, sharedInto, location, replyTo, onClearReply, onSent, slowSeconds, slowRemaining, members, typingVaultId, telegramTypingVaultId, spaceTranslate, effectiveSendTo, draftPreview, disappearSec, viewOnce, placeholderText });
  latest.current = { index, today, photoVault, filter, saving, translatingDraft, vaults, locked, sharedInto, location, replyTo, onClearReply, onSent, slowSeconds, slowRemaining, members, typingVaultId, telegramTypingVaultId, spaceTranslate, effectiveSendTo, draftPreview, disappearSec, viewOnce, placeholderText };

  // Throttled typing indicator in shared spaces and linked Telegram chats: fires at most once per 3.5s while typing, and clears on send/blur/idle.
  const typingRef = useRef<{ vaultId: string | null; mode: 'shared' | 'telegram' | null; active: boolean; lastSent: number; timer: number | undefined }>({
    vaultId: null,
    mode: null,
    active: false,
    lastSent: 0,
    timer: undefined,
  });
  const sendTypingSignal = (vaultId: string, mode: 'shared' | 'telegram', active: boolean) => {
    if (mode === 'telegram') sendTelegramTyping(accountId, vaultId, active);
    else void sendVaultTyping(vaultId, active).catch(() => undefined);
  };
  const stopTyping = () => {
    const st = typingRef.current;
    if (st.timer !== undefined) {
      window.clearTimeout(st.timer);
      st.timer = undefined;
    }
    if (st.active && st.vaultId && st.mode) {
      const id = st.vaultId;
      const mode = st.mode;
      st.active = false;
      st.vaultId = null;
      st.mode = null;
      sendTypingSignal(id, mode, false);
    }
  };
  const noteTyping = (hasText: boolean) => {
    const target = latest.current.typingVaultId ?? latest.current.telegramTypingVaultId ?? null;
    const mode: 'shared' | 'telegram' | null = latest.current.typingVaultId ? 'shared' : latest.current.telegramTypingVaultId ? 'telegram' : null;
    if (!target || !mode || !hasText) {
      stopTyping();
      return;
    }
    const st = typingRef.current;
    if (st.timer !== undefined) window.clearTimeout(st.timer);
    st.timer = window.setTimeout(() => stopTyping(), 6_500);
    const now = Date.now();
    if (!st.active || st.vaultId !== target || st.mode !== mode || now - st.lastSent >= 5_000) {
      if (st.active && st.vaultId && st.mode && (st.vaultId !== target || st.mode !== mode)) {
        sendTypingSignal(st.vaultId, st.mode, false);
      }
      st.vaultId = target;
      st.mode = mode;
      st.active = true;
      st.lastSent = now;
      sendTypingSignal(target, mode, true);
    }
  };
  useEffect(() => () => stopTyping(), [typingVaultId, telegramTypingVaultId]);
  // What's written is kept as it's typed, one draft for each view of the journal, as the box is new in each, and
  // follows the account to its other devices.
  const draftKey = journalPath({ ...filter, sort: undefined });
  const keepDraft = (doc: JSONNode) => {
    const { filter: f, today: day, vaults: vs, viewOnce: isViewOnce, disappearSec: dispSec } = latest.current;
    const entries = entriesFromDoc(doc, day);
    if (!entries.length) return drafts.set('journal', draftKey, null);
    // Drafts bound for private, encrypted, view-once, disappearing, or auto-delete spaces stay memory-only and never persist or sync.
    const diaryOf = diaryVault(vs, accountId)?.id;
    const home = f.vaultId ?? quickNotesVault(vs, accountId)?.id;
    const isPrivate =
      isViewOnce ||
      dispSec > 0 ||
      entries.some((e) => {
        const target = vs.find((v) => v.id === (e.diary && diaryOf ? diaryOf : home));
        return !target || !!target.encryption || target.lock === 'pin' || (target.chat?.autoDeleteSeconds ?? 0) > 0;
      });
    drafts.set('journal', draftKey, doc, isPrivate);
  };
  const [draft] = useState(() => {
    const kept = drafts.get('journal', draftKey) as JSONNode | undefined;
    return kept?.type === 'doc' ? kept : undefined;
  });
  const editorRef = useRef<TiptapEditor | null>(null);

  const stageVisual = (files: File[]): boolean => {
    const ed = editorRef.current;
    // A template keeps its photos inside it.
    if (!ed || latest.current.filter.template) return false;
    const shortCaption = extractShortCaption(ed.getJSON() as JSONNode);
    if (shortCaption === null) return false;
    setStagedMedia({ files, caption: shortCaption });
    return true;
  };
  const photoInput = usePhotoInput(editorRef, () => latest.current.photoVault, stageVisual);
  const linkTitleOf = () => (id: string, label: string) => linkTitle(latest.current.index, id, label);
  const resolveLink = () => titleResolver(latest.current.index.live);
  const clipboard = useRef(clipboardProps(linkTitleOf, (message, actions) => toast(message, { actions }), resolveLink)).current;
  const textMenu = useEditorMenu({ paste: clipboard.paste, addFiles: (files) => void photoInputRef.current.add(files), vaultId: () => latest.current.photoVault });
  const photoInputRef = useRef(photoInput);
  photoInputRef.current = photoInput;

  /** What was in the box is saved: it's empty again, and the journal shows its end. */
  const sent = (
    f: StreamFilter,
    clearReply?: () => void,
    { triggerSlow = true, expectedDocJson }: { triggerSlow?: boolean; expectedDocJson?: string } = {},
  ) => {
    stopTyping();
    const savedDraftKey = journalPath({ ...f, sort: undefined });
    const ed = editorRef.current;
    // If the user switched spaces / unmounted while save was in flight, only drop the saved space's draft.
    if (!ed || ed.isDestroyed) {
      drafts.set('journal', savedDraftKey, null);
      return;
    }
    const unchanged = !expectedDocJson || JSON.stringify(ed.getJSON()) === expectedDocJson;
    if (unchanged) {
      ed.commands.setContent(start, { emitUpdate: false });
      drafts.set('journal', savedDraftKey, null);
    }
    setDraftPreview(null);
    setLocation(null);
    setDisappearSec(0);
    setViewOnce(false);
    clearReply?.();
    latest.current.onSent?.();
    if (triggerSlow && latest.current.slowSeconds > 0) {
      const t = Date.now();
      setNowSec(t);
      setSlowUntil(t + latest.current.slowSeconds * 1000);
    }
    const sentSort = f.sort ?? 'written';
    if (sentSort === 'written') requestAnimationFrame(() => toEnd('bottom'));
    else if (sentSort === 'newest') requestAnimationFrame(() => toEnd('top'));
  };

  const targetVaultIds = (entries: readonly Entry[], f: StreamFilter, vs: typeof vaults) => {
    const diaryOf = diaryVault(vs, accountId)?.id;
    const home = f.vaultId ?? quickNotesVault(vs, accountId)?.id;
    return entries.map((e) => (e.diary && diaryOf ? diaryOf : home)).filter((id): id is string => !!id);
  };

  // Whether a draft's text may go to the server to be translated: only when every space it goes to allows Cloud translation.
  const cloudTranslates = (entries: readonly Entry[], f: StreamFilter, vs: typeof vaults) =>
    targetVaultIds(entries, f, vs).every((id) => vaultAllowsCloudTranslate(vs.find((x) => x.id === id)));

  const bubblePiecesOf = (e: Entry) => {
    const parts = previewParts(e.content, linkTitleOf(), { hidden: 'mask' });
    return [e.title.trim(), ...parts.flatMap((p) => (p.kind === 'text' ? [p.lines.join('\n')] : []))];
  };

  const previewTranslate = async () => {
    const editor = editorRef.current;
    const st = latest.current.spaceTranslate;
    if (!editor || !st || !st.sendEnabled || latest.current.saving || latest.current.translatingDraft) return;
    const doc = editor.getJSON() as JSONNode;
    const beforeJson = JSON.stringify(doc);
    const f = latest.current.filter;
    const read = entriesFromDoc(doc, latest.current.today);
    const origEntries = f.template ? read : splitPureMediaEntries(read, () => crypto.randomUUID());
    const pieces = extractEntriesPieces(origEntries);
    if (!hasTranslatableText(pieces)) return;
    const server = cloudTranslates(origEntries, f, latest.current.vaults);
    const targetTo = latest.current.effectiveSendTo;
    setTranslatingDraft(true);
    try {
      const res = await translateDraftText(pieces, { to: targetTo, server });
      if (editor.isDestroyed) return;
      if (res.kind === 'done' && res.pieces) {
        if (JSON.stringify(editor.getJSON()) !== beforeJson) return;
        const previewText = res.pieces.filter((p) => p.trim()).join('\n');
        setDraftPreview({
          docJson: beforeJson,
          to: targetTo,
          from: res.from ?? 'und',
          text: previewText,
          pieces: res.pieces,
          via: res.via,
          sig: res.sig,
        });
      } else if (res.kind === 'same') {
        setDraftPreview(null);
        toast(`Already in ${languageName(targetTo)}`);
      } else if (res.kind === 'limit') {
        toast("That's all the translating for today. More tomorrow.");
      } else if (res.kind === 'unavailable') {
        toast('Private spaces translate on-device only (supported in Chrome).');
      } else {
        toast("Couldn't translate right now.");
      }
    } finally {
      setTranslatingDraft(false);
    }
  };

  const submittingRef = useRef(false);
  /** Blocks doc-changing transactions during an in-flight submit/schedule without blurring or dismissing mobile keyboards. */
  const lockingComposerRef = useRef(false);
  const submit = async (
    skipOutgoingTranslate = false,
    afterSaveReminder?: { at: number; scope: EntryReminderScope },
    extraOpts?: { silent?: boolean },
  ) => {
    const editor = editorRef.current;
    if (!editor || submittingRef.current || latest.current.saving || latest.current.translatingDraft) return;
    const { filter: f, today: day, location: loc, replyTo: target, onClearReply: clearReply, vaults: vs, spaceTranslate: st } = latest.current;
    const docJsonObj = editor.getJSON() as JSONNode;
    const read = entriesFromDoc(docJsonObj, day);
    // A template stays one, however many photos it starts with.
    let entries = f.template ? read : splitPureMediaEntries(read, () => crypto.randomUUID());
    if (!entries.length && loc) {
      entries = [
        editor.isActive('taskList')
          ? { kind: 'todo', title: formatLocation(loc), content: EMPTY, tags: [], due: null, diary: false }
          : { kind: 'note', title: '', content: EMPTY, tags: [], due: null, diary: false },
      ];
    }
    if (!entries.length) return;
    // In `Type: Reminders`, submitting a non-empty draft opens the Schedule / Send & remind choice menu directly.
    if (!afterSaveReminder && !skipOutgoingTranslate && f.reminder) {
      setSendMenuMode('choices');
      return;
    }
    if (latest.current.slowRemaining > 0) {
      toast(`Slow mode is on — wait ${latest.current.slowRemaining}s before sending again.`);
      return;
    }

    // Ask to unlock a locked target vault before spending translation quota or latency.
    const lockedTarget = targetVaultIds(entries, f, vs).find((id) => latest.current.locked.has(id));
    if (lockedTarget) {
      setUnlock(lockedTarget);
      return;
    }

    submittingRef.current = true;
    lockingComposerRef.current = true;
    const docJsonStr = JSON.stringify(docJsonObj);
    try {
      const server = cloudTranslates(entries, f, vs);
      const targetTo = latest.current.effectiveSendTo;
      const previewHit =
        latest.current.draftPreview &&
        st?.sendEnabled &&
        latest.current.draftPreview.to === targetTo &&
        latest.current.draftPreview.docJson === docJsonStr
          ? latest.current.draftPreview
          : null;

      if (!skipOutgoingTranslate && st?.sendEnabled && !f.template && !latest.current.viewOnce) {
        const pieces = extractEntriesPieces(entries);
        if (hasTranslatableText(pieces)) {
          let translatedPieces: string[] | null = previewHit ? previewHit.pieces : null;
          let detectedFrom: string = previewHit ? previewHit.from : 'und';
          let translatedVia: 'server' | 'device' | undefined = previewHit?.via;
          let translatedSig: string | undefined = previewHit?.sig;
          if (!translatedPieces) {
            setSaving(true);
            let res;
            try {
              res = await translateDraftText(pieces, { to: targetTo, server });
            } catch {
              res = { kind: 'failed' as const };
            }
            if (editor.isDestroyed) return;
            if (res.kind === 'done' && res.pieces) {
              translatedPieces = res.pieces;
              detectedFrom = res.from ?? 'und';
              translatedVia = res.via;
              translatedSig = res.sig;
            } else if (res.kind !== 'same') {
              const msg =
                res.kind === 'limit'
                  ? "That's all the translating for today."
                  : res.kind === 'unavailable'
                    ? 'Encrypted spaces translate on-device only (supported in Chrome).'
                    : "Couldn't translate before sending.";
              toast(msg, { action: { label: 'Send as written', run: () => void submitRef.current(true, afterSaveReminder, extraOpts) } });
              return;
            }
          }
          if (translatedPieces) {
            // Preserve the sender's exact original text on the card and attach `sentTranslation` so in-app views
            // render natively while external Telegram chats receive both translated and original text.
            const translatedEntries = applyEntriesPieces(entries, translatedPieces);
            entries = entries.map((orig, i) => {
              const trEntry = translatedEntries[i];
              if (!trEntry) return orig;
              const origBubble = bubblePiecesOf(orig);
              const trBubble = bubblePiecesOf(trEntry);
              if (origBubble.length !== trBubble.length || !trBubble.some((p, k) => p.trim() !== origBubble[k].trim())) {
                return orig;
              }
              return {
                ...orig,
                sentTranslation: {
                  from: detectedFrom,
                  to: targetTo,
                  pieces: trBubble,
                  source: origBubble.join('\n'),
                  ...(translatedVia ? { via: translatedVia } : {}),
                  ...(translatedSig ? { sig: translatedSig } : {}),
                },
              };
            });
          }
        }
      }

      setSaving(true);
      const disp = latest.current.disappearSec;
      const isViewOnce = latest.current.viewOnce;
      const result = await saveEntries(entries, {
        ...journalDefaults(f, day),
        location: loc ?? undefined,
        replyTo: target ? replyOf(target) : undefined,
        ...(extraOpts?.silent ? { silent: true } : {}),
        ...(disp > 0 ? { expiresAt: Date.now() + disp * 1000 } : {}),
        ...(isViewOnce ? { viewOnce: true } : {}),
      });
      setUnlock(result.saved ? null : (result.unlock ?? null));
      if (result.saved) {
        if (afterSaveReminder && result.ids[0]) {
          const targetVaultId = targetVaultIds(entries, f, vs)[0] ?? latest.current.photoVault;
          const targetVaultObj = targetVaultId ? vs.find((v) => v.id === targetVaultId) : undefined;
          const firstEntry = entries[0];
          const previewTitle = targetVaultObj?.encryption
            ? ''
            : firstEntry
              ? firstEntry.title || cardPayloadTitle({ type: 'note', title: firstEntry.title, content: firstEntry.content, tags: [], createdAt: Date.now() })
              : '';
          if (targetVaultId) {
            void setEntryReminder({
              cardId: result.ids[0],
              vaultId: targetVaultId,
              remindAt: afterSaveReminder.at,
              scope: afterSaveReminder.scope,
              title: previewTitle,
            })
              .then(() =>
                sayReminderSet(
                  afterSaveReminder.scope === 'everyone'
                    ? `Sent · reminder set for everyone (${formatReminderTime(afterSaveReminder.at)})`
                    : `Sent · reminder set (${formatReminderTime(afterSaveReminder.at)})`,
                ),
              )
              .catch(() => toast('Sent, but couldn’t set reminder'));
          }
        }
        lockingComposerRef.current = false;
        sent(f, clearReply, { expectedDocJson: docJsonStr });
      }
    } catch (err) {
      console.error('Saving failed', err);
      // Part of it may have been saved, so the text stays to compare against.
      toast("Couldn't save all of it. Check the journal before saving again.");
    } finally {
      lockingComposerRef.current = false;
      submittingRef.current = false;
      setSaving(false);
    }
  };
  const submitRef = useRef(submit);
  submitRef.current = submit;

  /** Schedules the current composer draft to publish automatically at `sendAt` (Telegram-style Schedule message). */
  const scheduleDraft = async ({ at: sendAt, scope, remind = true }: { at: number; scope: EntryReminderScope; remind?: boolean }) => {
    const editor = editorRef.current;
    if (!editor || submittingRef.current || latest.current.saving) return;
    const {
      filter: f,
      today: day,
      location: loc,
      replyTo: target,
      onClearReply: clearReply,
      vaults: vs,
      photoVault: fallbackVault,
      index: curIndex,
      sharedInto: curSharedInto,
      spaceTranslate: st,
    } = latest.current;
    const docJsonObj = editor.getJSON() as JSONNode;
    const docJson = JSON.stringify(docJsonObj);
    const read = entriesFromDoc(docJsonObj, day);
    let entries: Entry[] = f.template ? read : splitPureMediaEntries(read, () => crypto.randomUUID());
    if (!entries.length && loc) {
      entries = [{ kind: 'note', title: '', content: EMPTY_DOC, tags: [], due: null, done: false, diary: false }];
    }
    if (!entries.length) {
      toast('Type a message first to schedule it.');
      return;
    }

    const targets = entries.map((e) => targetVaultIds([e], f, vs)[0] ?? fallbackVault);
    const checkScheduleTargets = (curVaults: typeof vs, curLocked: ReadonlySet<string>): string | null => {
      const lockedTarget = targets.find((vid) => {
        if (!vid) return false;
        const v = curVaults.find((x) => x.id === vid);
        return curLocked.has(vid) || (!!v?.encryption && !keyring.key(vid));
      });
      if (lockedTarget) {
        setUnlock(lockedTarget);
        setSendMenuMode(null);
        return 'locked';
      }
      for (const vid of targets) {
        if (!vid) continue;
        const v = curVaults.find((x) => x.id === vid);
        if (!v || !canWriteIn(v, curLocked)) {
          toast('You can’t schedule entries in this space.');
          return 'denied';
        }
      }
      return null;
    };
    if (checkScheduleTargets(vs, latest.current.locked)) return;

    const defaults = journalDefaults(f, day);
    const { groups, groupOf } = curIndex.tagGroups;
    const resolveTagIds = (names: string[], vaultId: string) => {
      const ids = [...new Set([...(defaults.tagId ? [defaults.tagId] : []), ...(defaults.tags ?? [])])];
      for (const name of names) {
        if (isGroupName(name, groups)) continue;
        const found = tagNamedIn(curIndex.tags, name, vaultId, curSharedInto)?.id;
        if (found && !ids.includes(found)) ids.push(found);
      }
      return settleTags(ids, groupOf);
    };

    submittingRef.current = true;
    lockingComposerRef.current = true;
    setSaving(true);
    try {
      // Preserve Translate-on-send parity for scheduled drafts when enabled in this space.
      if (st?.sendEnabled && !f.template) {
        const pieces = extractEntriesPieces(entries);
        const targetTo = latest.current.effectiveSendTo;
        if (hasTranslatableText(pieces)) {
          const cached = latest.current.draftPreview;
          let translatedPieces: string[] | null = null;
          let detectedFrom = 'und';
          let translatedVia: 'server' | 'device' | undefined;
          let translatedSig: string | undefined;
          if (cached && cached.docJson === docJson && cached.to === targetTo && cached.pieces.length === pieces.length) {
            translatedPieces = cached.pieces;
            detectedFrom = cached.from;
            translatedVia = cached.via;
            translatedSig = cached.sig;
          } else {
            const server = cloudTranslates(entries, f, vs);
            const res = await translateDraftText(pieces, { to: targetTo, server });
            if (res.kind === 'done' && res.pieces) {
              translatedPieces = res.pieces;
              detectedFrom = res.from ?? 'und';
              translatedVia = res.via;
              translatedSig = res.sig;
            }
          }
          if (translatedPieces) {
            const translatedEntries = applyEntriesPieces(entries, translatedPieces);
            entries = entries.map((orig, i) => {
              const trEntry = translatedEntries[i];
              if (!trEntry) return orig;
              const origBubble = bubblePiecesOf(orig);
              const trBubble = bubblePiecesOf(trEntry);
              if (origBubble.length !== trBubble.length || !trBubble.some((p, k) => p.trim() !== origBubble[k].trim())) {
                return orig;
              }
              return {
                ...orig,
                sentTranslation: {
                  from: detectedFrom,
                  to: targetTo,
                  pieces: trBubble,
                  source: origBubble.join('\n'),
                  ...(translatedVia ? { via: translatedVia } : {}),
                  ...(translatedSig ? { sig: translatedSig } : {}),
                },
              };
            });
          }
        }
      }

      // Re-validate after awaiting translation in case a target space locked or the editor unmounted mid-flight.
      if (editor.isDestroyed || checkScheduleTargets(latest.current.vaults, latest.current.locked)) return;

      let scheduledCount = 0;
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i];
        const targetVaultId = targets[i];
        if (!targetVaultId) continue;
        const targetVaultObj = vs.find((v) => v.id === targetVaultId);
        const cardId = entry.id ?? crypto.randomUUID();
        const entryAt = sendAt + i;
        const common = {
          createdAt: entryAt,
          title: entry.title,
          content: entry.content,
          tags: resolveTagIds(entry.tags, targetVaultId),
          ...(entry.pages?.length ? { pages: entry.pages } : {}),
          ...(loc ? { location: loc } : {}),
          ...(authorForVault(author, targetVaultObj) ? { author: authorForVault(author, targetVaultObj) } : {}),
          ...(i === 0 && target ? { replyTo: replyOf(target) } : {}),
          ...(entry.sentTranslation ? { sentTranslation: entry.sentTranslation } : {}),
        };
        const cardPayload: CardPayload =
          entry.kind === 'todo'
            ? {
                ...common,
                type: 'todo',
                status: entry.done ? 'done' : 'open',
                due: entry.due ?? defaults.due ?? null,
                completedAt: entry.done ? entryAt : null,
                ...(entry.start ? { start: entry.start } : {}),
                ...(entry.dueTime ? { dueTime: entry.dueTime } : {}),
                ...(entry.repeat ? { repeat: entry.repeat } : {}),
                ...(defaults.waiting ? { waiting: true } : {}),
              }
            : {
                ...common,
                type: 'note',
                ...(entry.media ? { media: entry.media } : {}),
                ...(entry.batch ? { batch: entry.batch } : {}),
              };
        const encoded = await keyring.encode(cardPayload, { id: cardId, vaultId: targetVaultId });
        await addScheduledCard({
          id: cardId,
          vaultId: targetVaultId,
          sendAt: entryAt,
          payload: encoded,
          // Only trigger the reminder notification once on multi-entry drafts.
          remind: remind && i === 0,
          remindScope: scope,
        });
        scheduledCount++;
      }
      if (scheduledCount > 0) {
        setSendMenuMode(null);
        lockingComposerRef.current = false;
        sent(f, clearReply, { triggerSlow: false, expectedDocJson: docJson });
        toast(
          scheduledCount > 1
            ? `Scheduled ${scheduledCount} entries · ${formatReminderTime(sendAt)}`
            : `Scheduled · ${formatReminderTime(sendAt)}`,
        );
      }
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Couldn’t schedule message.');
    } finally {
      lockingComposerRef.current = false;
      submittingRef.current = false;
      setSaving(false);
    }
  };

  const sendSticker = async (picked: PickedSticker) => {
    if (submittingRef.current || latest.current.saving) return;
    if (latest.current.slowRemaining > 0) {
      toast(`Slow mode is on — wait ${latest.current.slowRemaining}s before sending again.`);
      return;
    }
    const { filter: f, today: day, photoVault: vault, replyTo: target, onClearReply: clearReply } = latest.current;
    if (!vault) return;
    if (latest.current.locked.has(vault)) {
      setUnlock(vault);
      setStickersOpen(false);
      return;
    }
    submittingRef.current = true;
    setSaving(true);
    try {
      let node: JSONNode;
      let mediaKind: 'photo' | 'video' = 'photo';
      if (picked.kind === 'local') {
        const { sticker } = picked;
        const blob = await photos.blob(sticker.id);
        if (!blob) {
          toast('That sticker isn’t available on this device yet.');
          return;
        }
        const stickerKey = sticker.sourceId ?? sticker.id;
        if (sticker.isVideo) {
          mediaKind = 'video';
          const file = new File([blob], 'Sticker.webm', { type: blob.type || 'video/webm' });
          const added = await photos.addBlock('video', file, vault);
          node = { ...added.node, attrs: { ...added.node.attrs, look: 'sticker', stickerKey, ...(sticker.emoji ? { emoji: sticker.emoji } : {}) } };
        } else {
          const motionBlob = sticker.motionId ? await photos.blob(sticker.motionId).catch(() => null) : null;
          const motionVideo = motionBlob ? new File([motionBlob], 'sticker.tgs', { type: STICKER_ANIMATION_MIME }) : undefined;
          const file = new File([blob], 'Sticker.webp', { type: blob.type || 'image/webp' });
          const added = await photos.addBlock('photo', file, vault, { motionVideo });
          node = { ...added.node, attrs: { ...added.node.attrs, look: 'sticker', stickerKey, ...(sticker.emoji ? { emoji: sticker.emoji } : {}) } };
        }
      } else {
        const { item } = picked;
        const full = await item.downloadFull();
        if (!full) {
          toast('Couldn’t load that sticker from Telegram.');
          return;
        }
        const stickerKey = `tg:${item.uniqueId}`;
        if (item.sourceType === 'animated') {
          const json = await readSticker(full);
          const drawn = json ? await import('./stickerAnimation').then(({ stickerStill }) => stickerStill(json)).catch(() => null) : null;
          const still = drawn ?? (await item.downloadThumb());
          if (!still) {
            toast('Couldn’t draw that animated sticker.');
            return;
          }
          const motionVideo = new File([full], 'sticker.tgs', { type: STICKER_ANIMATION_MIME });
          const added = await photos.addBlock('photo', new File([still], 'Sticker.webp', { type: still.type || 'image/webp' }), vault, { motionVideo });
          node = { ...added.node, attrs: { ...added.node.attrs, look: 'sticker', stickerKey, tgFileId: item.fileId, ...(item.emoji ? { emoji: item.emoji } : {}) } };
        } else if (item.sourceType === 'video') {
          mediaKind = 'video';
          const added = await photos.addBlock('video', new File([full], 'Sticker.webm', { type: item.mime || 'video/webm' }), vault);
          node = { ...added.node, attrs: { ...added.node.attrs, look: 'sticker', stickerKey, tgFileId: item.fileId, ...(item.emoji ? { emoji: item.emoji } : {}) } };
        } else {
          const added = await photos.addBlock('photo', new File([full], 'Sticker.webp', { type: item.mime || 'image/webp' }), vault);
          node = { ...added.node, attrs: { ...added.node.attrs, look: 'sticker', stickerKey, tgFileId: item.fileId, ...(item.emoji ? { emoji: item.emoji } : {}) } };
        }
      }
      const entry: Entry = { kind: 'note', title: '', content: { type: 'doc', content: [node] }, tags: [], due: null, media: mediaKind, diary: false };
      const result = await saveEntries([entry], { ...journalDefaults(f, day), replyTo: target ? replyOf(target) : undefined });
      setUnlock(result.saved ? null : (result.unlock ?? null));
      if (result.saved) {
        trackEvent('sticker_sent');
        setStickersOpen(false);
        clearReply?.();
        latest.current.onSent?.();
        if (latest.current.slowSeconds > 0) {
          const t = Date.now();
          setNowSec(t);
          setSlowUntil(t + latest.current.slowSeconds * 1000);
        }
        const sentSort = f.sort ?? 'written';
        if (sentSort === 'written') requestAnimationFrame(() => toEnd('bottom'));
        else if (sentSort === 'newest') requestAnimationFrame(() => toEnd('top'));
        if (result.action) said('Sticker sent', result.action);
      }
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Couldn’t send that sticker.');
    } finally {
      submittingRef.current = false;
      setSaving(false);
    }
  };

  const sendGif = async (gif: GifItem): Promise<boolean> => {
    if (submittingRef.current || latest.current.saving) return false;
    if (latest.current.slowRemaining > 0) {
      toast(`Slow mode is on — wait ${latest.current.slowRemaining}s before sending again.`);
      return false;
    }
    const { filter: f, today: day, photoVault: vault, replyTo: target, onClearReply: clearReply } = latest.current;
    if (!vault) return false;
    if (latest.current.locked.has(vault)) {
      setUnlock(vault);
      setStickersOpen(false);
      return false;
    }
    submittingRef.current = true;
    setSaving(true);
    try {
      const { blob, mime } = await fetchGifBlob(gif.url);
      const isVideo = mime.startsWith('video/');
      const ext = isVideo ? 'mp4' : mime.includes('webp') ? 'webp' : 'gif';
      const file = new File([blob], `gif.${ext}`, { type: mime });
      const added = await photos.addBlock(isVideo ? 'video' : 'photo', file, vault);
      const node: JSONNode = { ...added.node, attrs: { ...added.node.attrs, look: 'gif' } };
      const entry: Entry = {
        kind: 'note',
        title: '',
        content: { type: 'doc', content: [node] },
        tags: [],
        due: null,
        media: isVideo ? 'video' : 'photo',
        diary: false,
      };
      const disp = latest.current.disappearSec;
      const result = await saveEntries([entry], {
        ...journalDefaults(f, day),
        replyTo: target ? replyOf(target) : undefined,
        ...(disp > 0 ? { expiresAt: Date.now() + disp * 1000 } : {}),
      });
      setUnlock(result.saved ? null : (result.unlock ?? null));
      if (result.saved) {
        setStickersOpen(false);
        setDisappearSec(0);
        clearReply?.();
        latest.current.onSent?.();
        if (latest.current.slowSeconds > 0) {
          const t = Date.now();
          setNowSec(t);
          setSlowUntil(t + latest.current.slowSeconds * 1000);
        }
        const sentSort = f.sort ?? 'written';
        if (sentSort === 'written') requestAnimationFrame(() => toEnd('bottom'));
        else if (sentSort === 'newest') requestAnimationFrame(() => toEnd('top'));
        if (result.action) said('GIF sent', result.action);
        void photos.upload();
        return true;
      }
      return false;
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Couldn’t send that GIF.');
      return false;
    } finally {
      submittingRef.current = false;
      setSaving(false);
    }
  };

  const shareLiveLocation = async (minutes: number) => {
    if (submittingRef.current || latest.current.saving || locating) return;
    if (latest.current.slowRemaining > 0) {
      toast(`Slow mode is on — wait ${latest.current.slowRemaining}s before sending again.`);
      return;
    }
    const { filter: f, today: day, photoVault: vault, replyTo: target, onClearReply: clearReply } = latest.current;
    if (!vault) return;
    if (latest.current.locked.has(vault)) {
      setUnlock(vault);
      return;
    }
    submittingRef.current = true;
    setLocating(true);
    try {
      const initial = await getCurrentLocation();
      const now = Date.now();
      const expiresAt = now + minutes * 60_000;
      const entry: Entry = {
        kind: 'note',
        title: 'Live location',
        content: EMPTY_DOC,
        tags: [],
        due: null,
        diary: false,
      };
      const result = await saveEntries([entry], {
        ...journalDefaults(f, day),
        location: initial,
        liveLocation: { active: true, expiresAt, updatedAt: now },
        replyTo: target ? replyOf(target) : undefined,
      });
      if (result.saved && result.ids[0]) {
        startLiveLocationTracking({
          cardId: result.ids[0],
          vaultId: vault,
          expiresAt,
          initialLocation: initial,
          updateCard: async (cardId, nextLoc, nextLive) => {
            await repo.update(cardId, { location: nextLoc, liveLocation: nextLive });
            void engine.sync();
          },
        });
        clearReply?.();
        latest.current.onSent?.();
        if (latest.current.slowSeconds > 0) {
          const t = Date.now();
          setNowSec(t);
          setSlowUntil(t + latest.current.slowSeconds * 1000);
        }
        const sentSort = f.sort ?? 'written';
        if (sentSort === 'written') requestAnimationFrame(() => toEnd('bottom'));
        else if (sentSort === 'newest') requestAnimationFrame(() => toEnd('top'));
        toast(`Sharing live location for ${formatDuration(minutes * 60)}`);
      }
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Could not get your current location.');
    } finally {
      submittingRef.current = false;
      setLocating(false);
    }
  };

  const sendStagedMedia = async (items: StagedMediaSendItem[], opts?: MediaSendOptions) => {
    if (!items.length || submittingRef.current || latest.current.saving) return;
    if (latest.current.slowRemaining > 0) {
      toast(`Slow mode is on — wait ${latest.current.slowRemaining}s before sending again.`);
      return;
    }
    const { filter: f, today: day, photoVault: vault, location: loc, replyTo: target, onClearReply: clearReply } = latest.current;
    if (!vault) return;
    if (latest.current.locked.has(vault)) {
      // Kept, captions and options, until it's unlocked.
      setStagedMedia((was) => was && { ...was, items, opts, waiting: true });
      setUnlock(vault);
      return;
    }
    submittingRef.current = true;
    setSaving(true);
    setSendProgress({ done: 0, total: items.length });
    const batch = items.length > 1 ? crypto.randomUUID() : undefined;
    const entries: Entry[] = [];
    const failed: StagedMediaSendItem[] = [];
    let photoCount = 0;
    let videoCount = 0;
    let missingPlace = 0;
    try {
      const targetVault = latest.current.vaults.find((v) => v.id === vault);
      const skipVision = !!(opts?.viewOnce || (opts?.disappearSeconds ?? 0) > 0 || targetVault?.chat?.autoDeleteSeconds);
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        try {
          const { node, placed } = await photos.addBlock(item.kind, item.file, vault, { motionVideo: item.motionVideo, skipVision });
          if (!placed) missingPlace++;
          if (item.kind === 'photo') photoCount++;
          else videoCount++;
          const cap = captionParagraph(item.caption);
          // Its #tags are tags, as typed in the box; anything else it could mean there (a todo) is just its words.
          const read = cap ? entriesFromDoc({ type: 'doc', content: [cap] }, day) : [];
          const said = read.length === 1 && read[0].kind === 'note' && !read[0].diary ? read[0] : null;
          entries.push({
            kind: 'note',
            title: '',
            content: { type: 'doc', content: [node, ...(said ? (said.content.content ?? []) : cap ? [cap] : [])] },
            tags: said?.tags ?? [],
            due: null,
            diary: false,
            media: item.kind,
            ...(batch ? { batch } : {}),
          });
        } catch (err) {
          console.error('Preparing media failed', err);
          failed.push(item);
          toast(err instanceof Error ? err.message : `Couldn't add ${item.file.name}.`);
        }
        setSendProgress({ done: i + 1, total: items.length });
      }
      if (!entries.length) return;
      const dispSec = opts?.disappearSeconds ?? 0;
      const result = await saveEntries(entries, {
        ...journalDefaults(f, day),
        location: loc ?? undefined,
        replyTo: target ? replyOf(target) : undefined,
        ...(opts?.silent ? { silent: true } : {}),
        ...(opts?.viewOnce ? { viewOnce: true } : {}),
        ...(dispSec > 0 ? { expiresAt: Date.now() + dispSec * 1000 } : {}),
      });
      setUnlock(result.saved ? null : (result.unlock ?? null));
      if (result.saved) {
        // Any that couldn't be added stay in the sheet, captions and options intact, to try again or take out.
        setStagedMedia(failed.length ? { files: [], caption: '', items: failed, opts } : null);
        sent(f, clearReply);
        const label =
          photoCount === result.saved
            ? `Sent ${plural(result.saved, 'photo')}`
            : videoCount === result.saved
              ? `Sent ${plural(result.saved, 'video')}`
              : `Sent ${plural(result.saved, 'item')}`;
        if (result.action) {
          said(missingPlace > 0 && isAndroidBrowser() ? `${label} · ${ANDROID_LOCATION_NOTE}` : label, result.action);
        }
        void photos.upload().then(() => keptHere(result.saved > 1 ? 'These stay' : 'This stays', vault, result.action));
      }
    } finally {
      submittingRef.current = false;
      setSaving(false);
      setSendProgress(null);
    }
  };

  const emojiItems = (query: string): MenuItem[] => {
    if (query.length < 2 || !/^[a-z0-9_+-]+$/i.test(query)) return [];
    const normalized = query.replace(/[_-]+/g, ' ');
    return searchEmojiEntries(normalized)
      .slice(0, 8)
      .map((e) => {
        const primary = e.words.split(' ')[0] || query;
        return {
          id: `emoji:${e.char}`,
          label: `${e.char} ${primary}`,
          hint: `:${primary}:`,
          run: (ed, range) => {
            rememberRecentEmoji(e.char);
            ed.chain().focus().insertContentAt(range, e.char).run();
          },
        };
      });
  };

  const slashItems = (query: string): MenuItem[] => {
    const replace = (text: string): MenuItem['run'] => (editor, range) => editor.chain().focus().insertContentAt(range, text).run();
    const all: (MenuItem & { words: string })[] = [
      { id: 'todo', label: 'Todo', hint: '[]', icon: 'todo', words: 'todo task checkbox', run: slashBlock((e) => e.chain().focus().toggleTaskList().run()) },
      { id: 'tag', label: 'Tag', hint: '#', icon: 'tag', words: 'tag file folder', run: replace('#') },
      { id: 'due', label: 'Due date', hint: '@', icon: 'calendar', words: 'due date when deadline', run: replace('@') },
      { id: 'diary', label: 'Diary', hint: '#diary', icon: 'diary', words: 'diary journal private', run: replace('#diary ') },
      ...commonSlashItems(photoInput.pick, photoInput.pickFile, photoInput.record),
      { id: 'location', label: 'Location', icon: 'location', words: 'location place gps map coordinates here', run: slashBlock(() => void attachLocation()) },
      { id: 'heading', label: 'Heading', hint: '#', words: 'heading title', run: slashBlock((e) => e.chain().focus().toggleHeading({ level: 2 }).run()) },
    ];
    return all.filter((i) => matches(`${i.label} ${i.words}`, query));
  };

  const tagItems = (query: string): MenuItem[] => {
    const q = query.trim().toLowerCase();
    // Those offered where the box writes; a `#diary` line still finds its own when saved (`useSaveEntry`).
    const tags = tagsFor(latest.current.index.tags, latest.current.photoVault, latest.current.sharedInto);
    const found = tags
      .filter((t) => t.title.toLowerCase().includes(q))
      .sort((a, b) => Number(b.title.toLowerCase().startsWith(q)) - Number(a.title.toLowerCase().startsWith(q)) || Number(b.pinned) - Number(a.pinned))
      .slice(0, 6)
      .map<MenuItem>((t) => ({
        id: t.id,
        label: `#${t.title}`,
        hint: latest.current.index.tagGroups.groupOf.get(t.id)?.title,
        icon: 'tag',
        run: (e, range) => e.chain().focus().insertContentAt(range, `#${t.title} `).run(),
      }));
    // A group's name (Priority) isn't a tag, so it isn't offered as a new one.
    const exact = tags.some((t) => t.title.toLowerCase() === q) || ['todo', 'diary'].includes(q) || isGroupName(q, latest.current.index.tagGroups.groups);
    if (q && !exact && /^[\p{L}\p{N}_-]+$/u.test(q)) {
      found.push({ id: 'new', label: `#${query.trim()}`, hint: 'new tag', icon: 'plus', run: (e, range) => e.chain().focus().insertContentAt(range, `#${query.trim()} `).run() });
    }
    return found;
  };

  const atItems = (query: string): MenuItem[] => {
    const q = query.trim().toLowerCase();
    const insert = (w: string) => (e: TiptapEditor, range: Range) => e.chain().focus().insertContentAt(range, `@${w} `).run();

    // In shared spaces, `@` offers people (including anonymous aliases) alongside todo due dates.
    const people: MenuItem[] = latest.current.members
      .filter((m) => !q || m.name.toLowerCase().includes(q) || m.handle.toLowerCase().includes(q))
      .sort((a, b) => Number(a.isYou) - Number(b.isYou) || a.name.localeCompare(b.name))
      .slice(0, 6)
      .map<MenuItem>((m) => ({
        id: `member:${m.id}`,
        label: m.name,
        hint: m.anonymous ? `@${m.handle} · Anonymous` : `@${m.handle}`,
        icon: 'comment',
        run: insert(m.handle),
      }));

    const day = latest.current.today;
    const weekday = (d: string) => parseDateKey(d).toLocaleDateString(undefined, { weekday: 'long' }).toLowerCase();
    const words = ['today', 'tomorrow', ...[2, 3, 4, 5, 6, 7].map((n) => weekday(addDays(day, n)))];
    const typedDate = /^\d{4}-\d{2}-\d{2}$/.test(query) && parseDue(query, day) ? [query] : [];
    const dates = [...words, ...typedDate]
      .filter((w) => w.startsWith(q))
      .map<MenuItem>((w) => ({ id: w, label: `@${w}`, hint: relativeDay(parseDue(w, day)!, day), icon: 'calendar', run: insert(w) }));
    // A typed time (3pm, 15:00) is offered as it's typed; repeats once their first letters are.
    const time = parseTime(query);
    const times = time ? [{ id: 'time', label: `@${q}`, hint: formatTime(time), icon: 'today' as const, run: insert(q) }] : [];
    const repeats = query
      ? REPEAT_CHOICES.map(repeatWord)
          .filter((w) => w.startsWith(q))
          .map<MenuItem>((w) => ({ id: w, label: `@${w}`, hint: repeatLabel(parseRepeat(w)!), icon: 'repeat', run: insert(w) }))
      : [];
    return [...people, ...dates, ...times, ...repeats];
  };

  const editor = useEditor({
    extensions: [
      // No empty line kept after a list or a code block: in a one-line box a todo would show as two rows, and Enter
      // on an empty item leaves the list here anyway.
      StarterKit.configure({ heading: { levels: [2, 3] }, link: { openOnClick: false, autolink: true, defaultProtocol: 'https' }, trailingNode: false }),
      Photo,
      FileBlock,
      CodeHighlight,
      PttStyle,
      TaskList,
      ClipboardChoices,
      TaskItem.configure({ nested: true }),
      Placeholder.configure({
        placeholder: () => latest.current.placeholderText,
        includeChildren: true,
      }),
      TodoWord,
      tokenHighlight(
        () => latest.current.today,
        () => new Set(latest.current.members.map((m) => m.handle.toLowerCase())),
      ),
      typeahead('slashMenu', '/', slashItems, menu.render('Add')),
      typeahead('tagMenu', '#', tagItems, menu.render('Tags')),
      typeahead('dateMenu', '@', atItems, menu.render('Mention or due date')),
      typeahead('emojiMenu', ':', emojiItems, menu.render('Emoji'), { allowSpaces: false }),
      Extension.create({
        name: 'submitLock',
        addProseMirrorPlugins() {
          return [new Plugin({ filterTransaction: (tr) => !lockingComposerRef.current || !tr.docChanged })];
        },
      }),
    ],
    content: draft ?? start,
    onUpdate: ({ editor: e }) => {
      if (latest.current.draftPreview) setDraftPreview(null);
      keepDraft(e.getJSON() as JSONNode);
      noteTyping(e.getText().trim().length > 0);
    },
    onBlur: () => stopTyping(),
    // With Add location on, where the device is is found as writing starts, so saving has it at once.
    onFocus: () => warmPlace(latest.current.photoVault),
    editorProps: {
      attributes: { class: 'composer__prose', 'aria-label': 'Write in the journal', role: 'textbox', 'aria-multiline': 'true' },
      handleKeyDown: (_view, event) => {
        if (event.key !== 'Enter' || composing(event) || menu.open()) return false;
        const ed = editorRef.current;
        if (!ed) return false;
        // In code, Enter is a new line, as in any code editor; three in a row leave the block. Cmd+Enter still saves.
        if (ed.isActive('codeBlock') && !event.metaKey && !event.ctrlKey) {
          if (event.shiftKey) ed.commands.newlineInCode();
          return event.shiftKey;
        }
        if (event.metaKey || event.ctrlKey || (!event.shiftKey && enterSaves())) {
          event.preventDefault();
          void submitRef.current();
          return true;
        }
        if (event.shiftKey) {
          // A new line, which in a checklist is the next checkbox.
          ed.commands.first(({ commands }) => [() => commands.splitListItem('taskItem'), () => commands.splitListItem('listItem'), () => commands.splitBlock()]);
          return true;
        }
        return false;
      },
      ...photoInput.editorProps,
      handleDOMEvents: { ...clipboard.handleDOMEvents, contextmenu: (view, event) => textMenu.contextmenu(view, event) },
      clipboardTextSerializer: clipboard.clipboardTextSerializer,
      handlePaste: (view, event) => photoInput.editorProps.handlePaste(view, event) || clipboard.handlePaste(view, event),
    },
    onTransaction: () => redraw((n) => n + 1),
  });
  editorRef.current = editor;

  const prevPlaceholderRef = useRef(placeholderText);
  // Refresh TipTap v3 Placeholder decorations when the active space name loads, renames, or switches.
  useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    if (prevPlaceholderRef.current === placeholderText) return;
    prevPlaceholderRef.current = placeholderText;
    editor.view.dispatch(editor.state.tr.setSelection(editor.state.selection));
  }, [editor, placeholderText]);

  // Pasted outside the box (not copied entries, which are pasted as they are): into the box, at the end.
  useEffect(() => {
    if (!editor) return;
    const take = (e: Event) => {
      const { text, html, files } = (e as CustomEvent<ForwardedPaste>).detail;
      editor.commands.focus('end');
      if (files.length) void photoInputRef.current.add(files);
      else clipboard.paste(editor.view, { text, html });
    };
    window.addEventListener(BOX_PASTE, take);
    return () => window.removeEventListener(BOX_PASTE, take);
  }, [editor]);

  // Re-evaluate draft privacy when View-Once, disappearing timer, or space auto-delete changes mid-draft so any
  // previously persisted/synced plaintext is immediately purged from localStorage and server drafts.
  useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    const doc = editor.getJSON() as JSONNode;
    if (entriesFromDoc(doc, latest.current.today).length) keepDraft(doc);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editor, viewOnce, disappearSec, scheduleVault?.chat?.autoDeleteSeconds]);

  // If a vault transitions unlocked -> locked (e.g. Cmd+Shift+L or auto-lock while typing `#diary secret`),
  // immediately clear the editor and in-memory draft even when focused so locked-space plaintext never lingers.
  const prevLockedRef = useRef(locked);
  useEffect(() => {
    const prev = prevLockedRef.current;
    prevLockedRef.current = locked;
    if (!editor || editor.isDestroyed) return;
    const newlyLocked = new Set<string>();
    for (const id of locked) if (!prev.has(id)) newlyLocked.add(id);
    if (!newlyLocked.size) return;
    const doc = editor.getJSON() as JSONNode;
    const entries = entriesFromDoc(doc, latest.current.today);
    if (!entries.length) return;
    const targets = targetVaultIds(entries, latest.current.filter, latest.current.vaults);
    if (targets.some((id) => newlyLocked.has(id))) {
      editor.commands.setContent(start, { emitUpdate: false });
      setDraftPreview(null);
      drafts.set('journal', draftKey, null);
    }
  }, [locked, editor, start, drafts, draftKey]);

  // A draft from another device shows here, unless something is being written here: the last to reach the server wins.
  useEffect(() => {
    if (!editor) return;
    return drafts.subscribe((kind, key) => {
      if (kind !== 'journal' || key !== draftKey || editor.isDestroyed) return;
      if (editor.isFocused && entriesFromDoc(editor.getJSON() as JSONNode, latest.current.today).length) return;
      const kept = drafts.get('journal', draftKey) as JSONNode | undefined;
      editor.commands.setContent(kept?.type === 'doc' ? kept : start, { emitUpdate: false });
    });
  }, [editor, drafts, draftKey, start]);

  // After unlocking, back to the box to save again.
  const unlocked = !!unlock && !locked.has(unlock);
  useEffect(() => {
    if (unlocked) editor?.commands.focus('end');
  }, [unlocked, editor]);

  // Replying to an entry focuses the box so typing starts right away.
  useEffect(() => {
    if (replyTo) editor?.commands.focus('end');
  }, [replyTo, editor]);


  const empty = (!editor || entriesFromDoc(editor.getJSON() as JSONNode, today).length === 0) && !location;
  useEffect(() => {
    if (empty) setSendMenuMode((m) => (m === 'disappear' ? m : null));
  }, [empty]);
  const todo = !!editor?.isActive('taskList');
  return (
    <>
      {unlock && locked.has(unlock) && (() => {
        const lockedVault = vaults.find((v) => v.id === unlock);
        return lockedVault ? (
          <div className="composer__unlock">
            <LockedVault vault={lockedVault} compact />
          </div>
        ) : null;
      })()}
      {replyTo && (
        <div className="composer__reply">
          <div className="composer__reply-body">
            <span className="composer__reply-label">Replying to {replyTo.card.author?.name || 'entry'}</span>
            <span className="composer__reply-preview">{replyTo.quote ? `“${replyPreviewText}”` : replyPreviewText}</span>
          </div>
          <button type="button" className="composer__reply-close" aria-label="Cancel reply" onClick={() => onClearReply?.()}>
            <Icon name="close" size={14} />
          </button>
        </div>
      )}
      {(locating || location || disappearSec > 0 || viewOnce) && (
        <div className="composer__chips">
          {(locating || location) && (
            <span className="location-chip">
              <button type="button" className="location-chip__edit" title="Change where it's written" disabled={locating} onClick={() => setPlacing(true)}>
                <Icon name="location" size={14} />
                <span>{locating ? 'Getting location…' : (location!.label?.trim() || placeName || formatLocation(location!))}</span>
              </button>
              {location && !locating && (
                <button type="button" className="location-chip__clear" aria-label="Remove location" onClick={() => setLocation(null)}>
                  <Icon name="close" size={12} />
                </button>
              )}
            </span>
          )}
          {disappearSec > 0 && (
            <span className="location-chip composer__chip--ephemeral">
              <button type="button" className="location-chip__edit" onClick={() => setSendMenuMode('disappear')}>
                <Icon name="hourglass" size={13} />
                <span>Disappears in {formatDuration(disappearSec)}</span>
              </button>
              <button type="button" className="location-chip__clear" aria-label="Turn off disappearing timer" onClick={() => setDisappearSec(0)}>
                <Icon name="close" size={12} />
              </button>
            </span>
          )}
          {viewOnce && (
            <span className="location-chip composer__chip--ephemeral">
              <span className="location-chip__edit">
                <Icon name="eye" size={13} />
                <span>View once</span>
              </span>
              <button type="button" className="location-chip__clear" aria-label="Turn off view once" onClick={() => setViewOnce(false)}>
                <Icon name="close" size={12} />
              </button>
            </span>
          )}
        </div>
      )}
      {placing && <PlacePicker initial={location} onSave={setLocation} onClose={() => setPlacing(false)} />}
      {stagedMedia && !(stagedMedia.waiting && unlock && locked.has(unlock)) && (
        <MediaSendSheet
          key={stagedMedia.items?.map((i) => i.file.name).join('|')}
          initialItems={stagedMedia.items}
          initialFiles={stagedMedia.files}
          initialCaption={stagedMedia.caption}
          initialOptions={stagedMedia.opts ?? { viewOnce, disappearSeconds: disappearSec }}
          sending={saving}
          progress={sendProgress}
          onSend={sendStagedMedia}
          onClose={() => setStagedMedia(null)}
        />
      )}
      {slowSeconds > 0 && (
        <div className="composer__slow" role="status">
          {slowRemaining > 0 ? `Slow mode · wait ${slowRemaining}s` : `Slow mode · 1 message per ${formatDuration(slowSeconds)}`}
        </div>
      )}
      {vaultAlias && (
        <div className="composer__alias" role="status">
          Posting anonymously as <strong>{vaultAlias}</strong>
          {mentionHandle(vaultAlias) ? ` (@${mentionHandle(vaultAlias)})` : ''}
        </div>
      )}
      {spaceTranslate?.sendEnabled && !filter.template && (
        <div className="composer__translate-wrap">
          <div className="composer__translate" role="region" aria-label="Translate on send">
            <Icon name="translate" size={13} />
            <span className="composer__translate-label">Send in</span>
            <select
              className="composer__translate-select"
              aria-label="Translate outgoing message to"
              value={spaceTranslate.sendTo}
              onChange={(e) => {
                setDraftPreview(null);
                spaceTranslate.setSendTo(e.target.value);
              }}
            >
              <option value={SEND_LANG_AUTO}>
                Auto ({languageName(effectiveSendTo)}
                {activeSendTarget?.source === 'reply' ? ' · reply' : ''})
              </option>
              {(spaceTranslate.sendTo === SEND_LANG_AUTO || TRANSLATE_LANGUAGES.some((l) => l.code === spaceTranslate.sendTo)
                ? TRANSLATE_LANGUAGES
                : [{ code: spaceTranslate.sendTo, label: languageName(spaceTranslate.sendTo) }, ...TRANSLATE_LANGUAGES]
              ).map((opt) => (
                <option key={opt.code} value={opt.code}>
                  {languageOptionLabel(opt.code)}
                </option>
              ))}
            </select>
            <button
              type="button"
              className="composer__translate-preview"
              disabled={empty || saving || translatingDraft}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => void previewTranslate()}
              title="Preview the translated text without replacing your original draft"
            >
              {translatingDraft ? 'Translating…' : 'Preview'}
            </button>
            {translateUsage && (
              <span
                className={`composer__translate-quota${translateUsage.used >= translateUsage.limit ? ' is-limit' : translateUsage.used / translateUsage.limit >= 0.8 ? ' is-warn' : ''}`}
                title={`${translateUsage.used} of ${translateUsage.limit} daily server translations used today · resets daily (UTC)`}
              >
                {translateUsage.used}/{translateUsage.limit}
              </span>
            )}
            <button
              type="button"
              className="composer__translate-close"
              aria-label="Turn off translate on send"
              title="Turn off translate on send"
              onClick={() => {
                setDraftPreview(null);
                spaceTranslate.setSendEnabled(false);
              }}
            >
              <Icon name="close" size={13} />
            </button>
          </div>
          {draftPreview && draftPreview.to === effectiveSendTo && (
            <div className="composer__translate-preview-box" role="status" aria-label="Translation preview">
              <span className="composer__translate-preview-lang">
                → {languageName(draftPreview.to)}
                {translationEngineLabel(draftPreview.via) ? ` · ${translationEngineLabel(draftPreview.via)}` : ''}
              </span>
              <span className="composer__translate-preview-text">{draftPreview.text}</span>
              <button
                type="button"
                className="composer__translate-close"
                aria-label="Dismiss translation preview"
                onClick={() => setDraftPreview(null)}
              >
                <Icon name="close" size={12} />
              </button>
            </div>
          )}
        </div>
      )}
      {stickersOpen && (
        <Suspense fallback={null}>
          <StickerPicker
            vaultId={photoVault}
            busy={saving}
            onSend={sendSticker}
            onSendGif={sendGif}
            onPickEmoji={(emoji) => editor?.chain().focus().insertContent(emoji).run()}
            onClose={() => setStickersOpen(false)}
          />
        </Suspense>
      )}
      <form
        className="composer"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <div className="composer__plus" ref={plusRef}>
          <button
            type="button"
            className={`composer__kind${todo ? ' is-active' : ''}`}
            aria-haspopup="menu"
            aria-expanded={plusOpen}
            aria-label="Add"
            title={todo ? 'Add · writing todos' : 'Add'}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => setPlusOpen((o) => !o)}
          >
            <Icon name="plus" size={20} />
          </button>
          {plusOpen && (
            <div className="style-menu style-menu--up composer__menu" role="menu">
              <div className="style-menu__group">
                <button
                  type="button"
                  role="menuitemcheckbox"
                  aria-checked={todo}
                  className="composer__menu-item"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => {
                    setPlusOpen(false);
                    editor?.chain().focus().toggleTaskList().run();
                  }}
                >
                  <Icon name="todo" size={18} />
                  <span>Todo</span>
                  {todo && <Icon name="check" size={16} />}
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="composer__menu-item"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => {
                    setPlusOpen(false);
                    photoInput.pick();
                  }}
                >
                  <Icon name="image" size={18} />
                  <span>Photo or video</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="composer__menu-item"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => {
                    setPlusOpen(false);
                    photoInput.pickFile();
                  }}
                >
                  <Icon name="attach" size={18} />
                  <span>Attach a file</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="composer__menu-item"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => {
                    setPlusOpen(false);
                    void attachLocation();
                  }}
                >
                  <Icon name="location" size={18} />
                  <span>{location ? 'Update location' : 'Current location'}</span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  className="composer__menu-item"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => {
                    setPlusOpen(false);
                    setPlacing(true);
                  }}
                >
                  <Icon name="map" size={18} />
                  <span>Choose on map</span>
                </button>
                {!filter.template && (
                  <>
                    <button
                      type="button"
                      role="menuitem"
                      className="composer__menu-item"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => setLiveLocMenuOpen((o) => !o)}
                    >
                      <Icon name="locate" size={18} />
                      <span>Share live location…</span>
                    </button>
                    {liveLocMenuOpen && (
                      <div className="composer__submenu">
                        {LIVE_LOCATION_OPTIONS.map((opt) => (
                          <button
                            key={opt.minutes}
                            type="button"
                            className="composer__menu-item composer__menu-item--sub"
                            onMouseDown={(e) => e.preventDefault()}
                            onClick={() => {
                              setLiveLocMenuOpen(false);
                              setPlusOpen(false);
                              void shareLiveLocation(opt.minutes);
                            }}
                          >
                            <span>For {opt.label}</span>
                          </button>
                        ))}
                      </div>
                    )}
                    <button
                      type="button"
                      role="menuitemcheckbox"
                      aria-checked={viewOnce}
                      className="composer__menu-item"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => {
                        setPlusOpen(false);
                        setViewOnce((v) => !v);
                      }}
                    >
                      <Icon name="eye" size={18} />
                      <span>View once</span>
                      {viewOnce && <Icon name="check" size={16} />}
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      className="composer__menu-item"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => {
                        setPlusOpen(false);
                        setSendMenuMode('disappear');
                      }}
                    >
                      <Icon name="hourglass" size={18} />
                      <span>{disappearSec > 0 ? `Disappears in ${formatDuration(disappearSec)}` : 'Disappearing timer…'}</span>
                    </button>
                  </>
                )}
                {!empty && !filter.template && (
                  <>
                    <button
                      type="button"
                      role="menuitem"
                      className="composer__menu-item"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => {
                        setPlusOpen(false);
                        setSendMenuMode('schedule');
                      }}
                    >
                      <Icon name="clock" size={18} />
                      <span>Schedule message…</span>
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      className="composer__menu-item"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => {
                        setPlusOpen(false);
                        setSendMenuMode('remind');
                      }}
                    >
                      <Icon name="bell" size={18} />
                      <span>Send &amp; set reminder…</span>
                    </button>
                  </>
                )}
                {spaceTranslate && !filter.template && (
                  <button
                    type="button"
                    role="menuitemcheckbox"
                    aria-checked={spaceTranslate.sendEnabled}
                    className="composer__menu-item"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => {
                      setPlusOpen(false);
                      spaceTranslate.setSendEnabled(!spaceTranslate.sendEnabled);
                    }}
                  >
                    <Icon name="translate" size={18} />
                    <span>
                      {spaceTranslate.sendEnabled
                        ? `Translate on send · ${spaceTranslate.sendTo === SEND_LANG_AUTO ? `Auto (${languageName(effectiveSendTo)})` : languageName(effectiveSendTo)}`
                        : 'Translate on send'}
                    </span>
                    {spaceTranslate.sendEnabled && <Icon name="check" size={16} />}
                  </button>
                )}
              </div>
              {isAndroidBrowser() && <span className="context-menu__note">Android removes photo locations from browser uploads</span>}
            </div>
          )}
        </div>
        {/* Its voice messages are transcribed here, before it's saved, for the vault it will be saved in. */}
        <FileVault.Provider value={photoVault}>
          <EditorContent editor={editor} className="composer__editor" />
        </FileVault.Provider>
        {textMenu.view}
        <button
          type="button"
          className={`composer__kind${stickersOpen ? ' is-active' : ''}`}
          aria-label="Emoji & stickers"
          aria-expanded={stickersOpen}
          title="Emoji & stickers"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => setStickersOpen((o) => !o)}
        >
          <Icon name="sticker" size={20} />
        </button>
        <button type="button" className={`composer__kind${photoInput.recording ? ' is-active' : ''}`} aria-label="Record a voice message" title="Record a voice message" onMouseDown={(e) => e.preventDefault()} onClick={photoInput.record}>
          <Icon name="mic" size={20} />
        </button>
        {!empty && (
          <div ref={sendMenuRef} className="composer__send-wrap">
            <button
              type="submit"
              className="composer__send"
              aria-label={
                filter.reminder
                  ? 'Schedule or set reminder'
                  : spaceTranslate?.sendEnabled && !filter.template
                    ? `Translate to ${languageName(effectiveSendTo)} and send`
                    : 'Save'
              }
              title={
                filter.template
                  ? 'Save template'
                  : filter.reminder
                    ? 'Schedule message or send with reminder'
                    : spaceTranslate?.sendEnabled
                      ? `Translate to ${languageName(effectiveSendTo)} and send (right-click to schedule)`
                      : 'Send (right-click or hold to schedule / remind)'
              }
              disabled={saving || translatingDraft}
              onContextMenu={(e) => {
                if (filter.template) return;
                e.preventDefault();
                clearLongPress();
                longPressedRef.current = false;
                setSendMenuMode('choices');
              }}
              onPointerDown={(e) => {
                if (filter.template || e.pointerType === 'mouse') return;
                longPressedRef.current = false;
                clearLongPress();
                longPressOriginRef.current = { x: e.clientX, y: e.clientY };
                longPressRef.current = window.setTimeout(() => {
                  longPressRef.current = null;
                  longPressedRef.current = true;
                  setSendMenuMode('choices');
                }, 450);
              }}
              onPointerMove={(e) => {
                const origin = longPressOriginRef.current;
                if (!origin || !longPressRef.current) return;
                if (Math.hypot(e.clientX - origin.x, e.clientY - origin.y) > 10) clearLongPress();
              }}
              onPointerLeave={clearLongPress}
              onPointerUp={clearLongPress}
              onPointerCancel={clearLongPress}
              onClick={(e) => {
                if (longPressedRef.current) {
                  longPressedRef.current = false;
                  e.preventDefault();
                }
              }}
            >
              <Icon name={filter.reminder ? 'clock' : 'send'} size={20} />
            </button>
            {sendMenuMode === 'choices' && !filter.template && (
              <div className="composer__send-menu" role="dialog" aria-label="Send options">
                <div className="style-menu__group">
                  <button
                    type="button"
                    className="composer__menu-item"
                    onClick={() => {
                      setSendMenuMode(null);
                      void submit(false, undefined, { silent: true });
                    }}
                  >
                    <Icon name="bellOff" size={16} />
                    <span>Send without sound</span>
                  </button>
                  <button type="button" className="composer__menu-item" onClick={() => setSendMenuMode('schedule')}>
                    <Icon name="clock" size={16} />
                    <span>Schedule message…</span>
                  </button>
                  <button type="button" className="composer__menu-item" onClick={() => setSendMenuMode('remind')}>
                    <Icon name="bell" size={16} />
                    <span>Send &amp; set reminder…</span>
                  </button>
                  <button type="button" className="composer__menu-item" onClick={() => setSendMenuMode('disappear')}>
                    <Icon name="hourglass" size={16} />
                    <span>{disappearSec > 0 ? `Disappears in ${formatDuration(disappearSec)}` : 'Disappearing timer…'}</span>
                  </button>
                  <button
                    type="button"
                    className="composer__menu-item"
                    onClick={() => {
                      setViewOnce((v) => !v);
                      setSendMenuMode(null);
                    }}
                  >
                    <Icon name="eye" size={16} />
                    <span>{viewOnce ? 'Disable view once' : 'View once'}</span>
                  </button>
                </div>
              </div>
            )}
            {(sendMenuMode === 'schedule' || sendMenuMode === 'remind') && !filter.template && (
              <ReminderDialog
                key={sendMenuMode}
                title={sendMenuMode === 'schedule' ? 'Schedule message' : 'Send & set reminder'}
                onClose={() => setSendMenuMode(null)}
                mode={sendMenuMode === 'schedule' ? 'schedule' : 'remind'}
                canRemindEveryone={canRemindEveryoneHere}
                submitLabel={sendMenuMode === 'schedule' ? 'Schedule' : 'Send & remind'}
                note={
                  sendMenuMode === 'schedule' && scheduleVault?.chat?.telegram
                    ? 'Publishes to Notes at the scheduled time; bridges to Telegram while this app is open.'
                    : undefined
                }
                onPick={async (picked) => {
                  if (sendMenuMode === 'schedule') {
                    await scheduleDraft(picked);
                  } else {
                    setSendMenuMode(null);
                    await submit(false, { at: picked.at, scope: picked.scope });
                  }
                }}
              />
            )}
          </div>
        )}
        {sendMenuMode === 'disappear' && !filter.template && (
          <div ref={disappearMenuRef} className="composer__send-menu composer__send-menu--floating" role="dialog" aria-label="Disappearing timer">
            <div className="style-menu__group">
              {DISAPPEAR_OPTIONS.map((opt) => (
                <button
                  key={opt.seconds}
                  type="button"
                  className="composer__menu-item"
                  onClick={() => {
                    setDisappearSec(opt.seconds);
                    setSendMenuMode(null);
                  }}
                >
                  <Icon name="hourglass" size={15} />
                  <span>{opt.label}</span>
                  {disappearSec === opt.seconds && <Icon name="check" size={15} />}
                </button>
              ))}
            </div>
          </div>
        )}
        {photoInput.input}
        {/* Back to where the newest entries are: the bottom in a chat, the top in other orders. */}
        <ScrollJump to={(filter.sort ?? 'written') === 'written' ? 'bottom' : 'top'} />
      </form>
      {menu.view}
    </>
  );
}
