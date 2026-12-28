import { useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react';
import { createPortal } from 'react-dom';
import { useLocation, useNavigate } from 'react-router';
import { displayTitle, formatLocation, plainText } from '../domain/content';
import { canPostWithRole } from '../domain/chatSettings';
import { canRemindEveryone as vaultAllowsRemindEveryone, cardPayloadTitle, cardToPayload, formatReminderTime, scheduledPayloadPreview, scheduledToCard } from '../domain/entryReminders';
import { resolveLockedDisplay } from '../domain/lockedDisplay';
import { detectPureMediaKind } from '../domain/mediaEntry';
import { parsePayload } from '../domain/payload';
import type { CardColor, CardLocation, CardPayload, JSONNode, NoteCard, TodoCard } from '../domain/types';
import { useCardsSelect, useServices } from '../state/CardsContext';
import {
  deleteEntryReminder,
  deleteScheduledCard,
  editScheduledCard,
  rescheduleEntryReminder,
  sendScheduledCardNow,
  useEntryRemindersState,
} from '../state/entryReminders';
import type { EntryReminderItem, ScheduledCardItem } from '../sync/protocol';
import { EntryBubble, ScheduledBubbleContext } from './bubbles';
import { Page, TagChips, TagPicker, TitleField } from './components';
import { composing } from './composing';
import { Editor } from './editor/Editor';
import { writeClipboard } from './entryActions';
import { ContextMenu, Item } from './EntryMenu';
import { ColorSwatches } from './EntryStyle';
import { Icon } from './Icon';
import { entryPath } from './paths';
import { PlacePicker } from './PlacePicker';
import { ReminderDialog } from './ReminderPicker';
import { useSayReminderSet } from './useSayReminderSet';
import { useToast } from './Toast';
import { useBackToClose } from './backStack';
import { SelectionProvider } from './selection';
import { useBackdropClose } from './useBackdrop';
import { useDialogFocus } from './useDialogFocus';
import { useViewOnly } from './viewOnly';

type ScheduledEditableCard = NoteCard | TodoCard;

/**
 * Decodes a scheduled card into a real `NoteCard | TodoCard` (synchronously for plaintext/locked so there is never
 * a 1-frame flash on lock or redundant mount parse; asynchronously via `keyring.decode` for `e1:` ciphertext).
 * Caches decoded `CardPayload` by `(id, payload)` and clears plaintext state immediately on lock.
 */
function useDecodedScheduledCard(item: ScheduledCardItem, locked: boolean): ScheduledEditableCard | null {
  const { keyring } = useServices();
  const isCipher = item.payload.startsWith('e1:');
  const cacheKey = `${item.id}:${item.payload}`;
  const [decodedCipher, setDecodedCipher] = useState<{ key: string; payload: CardPayload | null } | null>(null);

  const syncPayload = useMemo<CardPayload | null>(() => {
    if (locked || isCipher) return null;
    try {
      return parsePayload(item.payload);
    } catch {
      return null;
    }
  }, [item.payload, isCipher, locked]);

  useEffect(() => {
    if (locked || !isCipher) {
      setDecodedCipher((prev) => (prev ? null : prev));
      return;
    }
    let live = true;
    void keyring
      .decode(item.payload, { id: item.id, vaultId: item.vaultId })
      .then((decoded) => {
        if (!live) return;
        setDecodedCipher({ key: cacheKey, payload: decoded });
      })
      .catch(() => live && setDecodedCipher({ key: cacheKey, payload: null }));
    return () => {
      live = false;
    };
  }, [item.id, item.vaultId, item.payload, isCipher, locked, keyring, cacheKey]);

  const payload = locked ? null : isCipher ? (decodedCipher?.key === cacheKey ? decodedCipher.payload : null) : syncPayload;
  return useMemo(
    () => (payload ? scheduledToCard(item, payload) : null),
    [item.id, item.vaultId, item.sendAt, item.updatedAt, payload],
  );
}

/** Full entry editor sheet for a scheduled note/todo (reuses `<TitleField>`, `<Editor>`, tags, type switch, color, location). */
function ScheduledEntrySheet({
  item,
  card,
  busy,
  onSaveCard,
  onReschedule,
  onSendNow,
  onCancel,
  onClose,
}: {
  item: ScheduledCardItem;
  card: ScheduledEditableCard;
  busy: boolean;
  onSaveCard: (next: ScheduledEditableCard) => Promise<void>;
  onReschedule: () => void;
  onSendNow: (overrideCard?: ScheduledEditableCard) => Promise<boolean>;
  onCancel: () => Promise<boolean>;
  onClose: () => void;
}) {
  const [draft, setDraft] = useState<ScheduledEditableCard>(card);
  const draftRef = useRef<ScheduledEditableCard>(card);
  const [dirty, setDirty] = useState(false);
  const updateDraft = (updater: ScheduledEditableCard | ((prev: ScheduledEditableCard) => ScheduledEditableCard)) => {
    setDraft((prev) => {
      const next = typeof updater === 'function' ? updater(prev) : updater;
      draftRef.current = next;
      return next;
    });
    setDirty(true);
  };
  const [tools, setTools] = useState(false);
  const [tagging, setTagging] = useState(false);
  const [placing, setPlacing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [toolbarHost, setToolbarHost] = useState<HTMLDivElement | null>(null);
  const [historyHost, setHistoryHost] = useState<HTMLSpanElement | null>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const backdrop = useBackdropClose(onClose);
  useDialogFocus(dialogRef);
  useBackToClose(onClose);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || composing(e) || document.querySelectorAll('.dialog-backdrop').length >= 2) return;
      const inText = e.target instanceof Element && !!e.target.closest('.ProseMirror');
      if (e.defaultPrevented && !inText) return;
      e.preventDefault();
      closeRef.current();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const isTodo = draft.type === 'todo';
  const toggleType = () => {
    updateDraft((prev) => {
      if (prev.type === 'note') {
        return {
          ...prev,
          type: 'todo',
          status: 'open',
          due: null,
          completedAt: null,
        };
      }
      const { status: _s, due: _d, dueTime: _dt, start: _st, repeat: _r, completedAt: _c, waiting: _w, ...rest } = prev;
      return { ...rest, type: 'note' };
    });
  };

  const commit = async (): Promise<boolean> => {
    if (saving || busy) return false;
    setSaving(true);
    try {
      await onSaveCard(draftRef.current);
      setDirty(false);
      onClose();
      return true;
    } catch {
      return false;
    } finally {
      setSaving(false);
    }
  };

  const handleSendNow = async () => {
    if (saving || busy) return;
    setSaving(true);
    try {
      if (dirty) {
        // For E2EE entries, hand draftRef directly to onSendNow so it encrypts once with createdAt = now (never clobbering edits with stale card).
        if (item.payload.startsWith('e1:')) {
          setDirty(false);
          if (await onSendNow(draftRef.current)) onClose();
          return;
        }
        await onSaveCard(draftRef.current);
        setDirty(false);
      }
      if (await onSendNow()) onClose();
    } catch {
      // Error already toasted by onSaveCard/onSendNow.
    } finally {
      setSaving(false);
    }
  };

  const handleCancel = async () => {
    if (saving || busy) return;
    if (await onCancel()) onClose();
  };

  return createPortal(
    <div
      className="dialog-backdrop rem-dialog-backdrop"
      role="presentation"
      onPointerDown={(e) => {
        e.stopPropagation();
        backdrop.onPointerDown(e);
      }}
      onMouseDown={(e) => e.stopPropagation()}
      onClick={(e) => {
        e.stopPropagation();
        backdrop.onClick(e);
      }}
      onContextMenu={(e) => e.stopPropagation()}
    >
      <div
        ref={dialogRef}
        className="dialog note-sheet"
        role="dialog"
        aria-modal="true"
        aria-label="Edit scheduled entry"
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="sched-sheet__bar">
          <button
            type="button"
            className="sched-sheet__time"
            title="Change scheduled time"
            onClick={onReschedule}
          >
            <Icon name="clock" size={13} />
            <span>Sends {formatReminderTime(item.sendAt)}</span>
          </button>
          <div className="sched-sheet__actions">
            <span ref={setHistoryHost} className="note-sheet__history" />
            <button
              type="button"
              className="btn btn--quiet"
              disabled={busy || saving}
              onClick={() => void handleSendNow()}
            >
              Send now
            </button>
            <button
              type="button"
              className="icon-btn"
              aria-label="Cancel scheduled message"
              title="Cancel scheduled message"
              disabled={busy || saving}
              onClick={() => void handleCancel()}
            >
              <Icon name="trash" size={16} />
            </button>
            <button type="button" className="icon-btn" aria-label="Close" onClick={onClose}>
              <Icon name="close" size={18} />
            </button>
          </div>
        </div>

        <div className={`title-row${isTodo ? ' title-row--todo' : ''}`}>
          {isTodo && (
            <label className="check check--large">
              <input
                type="checkbox"
                checked={draft.status === 'done'}
                aria-label={`Mark ${draft.status === 'done' ? 'not done' : 'done'}`}
                onChange={() =>
                  updateDraft((prev) =>
                    prev.type === 'todo'
                      ? {
                          ...prev,
                          status: prev.status === 'done' ? 'open' : 'done',
                          completedAt: prev.status === 'done' ? null : Date.now(),
                        }
                      : prev,
                  )
                }
              />
            </label>
          )}
          <TitleField
            value={draft.title}
            saveDelay={0}
            onSave={(title) =>
              updateDraft((prev) =>
                prev.type === 'note' && prev.media && title.trim()
                  ? { ...prev, title, media: null, batch: null }
                  : { ...prev, title },
              )
            }
          />
        </div>

        <div className="note-sheet__page">
          <Editor
            content={draft.content}
            selfId={draft.id}
            vaultId={draft.vaultId}
            editable
            toolbar={tools}
            toolbarHost={toolbarHost}
            historyHost={historyHost}
            autofocus
            saveDelay={0}
            placeholder={isTodo ? 'Details' : 'Note'}
            onChange={(content: JSONNode) =>
              updateDraft((prev) => {
                if (prev.type !== 'note') return { ...prev, content };
                const pure = prev.title.trim() ? null : detectPureMediaKind(content);
                if (pure) return { ...prev, content, media: pure };
                return prev.media ? { ...prev, content, media: null, batch: null } : { ...prev, content };
              })
            }
          />
        </div>

        {draft.location && (
          <div className="note-sheet__place">
            <button type="button" className="chip" onClick={() => setPlacing(true)}>
              <Icon name="location" size={13} />
              <span>{draft.location.label?.trim() || formatLocation(draft.location)}</span>
            </button>
          </div>
        )}

        {tagging ? (
          <TagPicker
            tagIds={draft.tags}
            vaultId={draft.vaultId}
            onChange={(tags) => updateDraft((prev) => ({ ...prev, tags }))}
          />
        ) : (
          <div className="note-sheet__tags">
            <TagChips
              tagIds={draft.tags}
              onChange={(tags) => updateDraft((prev) => ({ ...prev, tags }))}
              inSheet
            />
          </div>
        )}

        {placing && (
          <PlacePicker
            initial={draft.location}
            onSave={(location: CardLocation | null) => {
              updateDraft((prev) => ({ ...prev, location: location ?? undefined }));
              setPlacing(false);
            }}
            onClose={() => setPlacing(false)}
          />
        )}

        <div className="note-sheet__bar">
          <div ref={setToolbarHost} className="note-sheet__format" />
          <button
            type="button"
            className="icon-btn"
            aria-label={isTodo ? 'Make a note' : 'Make a todo'}
            title={isTodo ? 'Make a note' : 'Make a todo'}
            onClick={toggleType}
          >
            <Icon name={isTodo ? 'note' : 'todo'} size={17} />
          </button>
          <button
            type="button"
            className={`icon-btn icon-btn--text${tools ? ' is-active' : ''}`}
            aria-pressed={tools}
            aria-label="Formatting"
            title="Formatting"
            onClick={() => setTools((v) => !v)}
          >
            Aa
          </button>
          <button
            type="button"
            className={`icon-btn${tagging ? ' is-active' : ''}`}
            aria-pressed={tagging}
            aria-label="Tags"
            title="Tags"
            onClick={() => setTagging((v) => !v)}
          >
            <Icon name="tag" />
          </button>
          <button
            type="button"
            className={`icon-btn${draft.location ? ' is-active' : ''}`}
            aria-label={draft.location ? 'Edit location' : 'Location'}
            title={draft.location ? 'Edit location' : 'Location'}
            onClick={() => setPlacing(true)}
          >
            <Icon name="location" />
          </button>
          <span className="note-sheet__spacer" />
          <button type="button" className="btn btn--quiet" onClick={onClose}>
            Cancel
          </button>
          <button type="button" className="btn btn--primary" disabled={saving || busy} onClick={() => void commit()}>
            {saving ? 'Saving…' : 'Save'}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

/** Full right-click context menu for a scheduled entry (reuses `EntryMenu`'s `<ContextMenu>` + `<Item>`). */
function ScheduledEntryMenu({
  at,
  item,
  card,
  readOnly,
  onClose,
  onEdit,
  onReschedule,
  onSendNow,
  onCancel,
  onSaveCard,
}: {
  at: { x: number; y: number };
  item: ScheduledCardItem;
  card: ScheduledEditableCard;
  readOnly: boolean;
  onClose: () => void;
  onEdit: () => void;
  onReschedule: () => void;
  onSendNow: () => void;
  onCancel: () => void;
  onSaveCard: (next: ScheduledEditableCard) => Promise<void>;
}) {
  const toast = useToast();
  const [panel, setPanel] = useState<'tags' | null>(null);
  const [localTags, setLocalTags] = useState<string[]>(card.tags);
  useEffect(() => {
    setLocalTags(card.tags);
  }, [card.tags]);

  if (panel === 'tags' && !readOnly) {
    return (
      <ContextMenu at={at} label="Tags" onClose={onClose} wide layout="tags">
        <div className="context-menu__head">
          <button type="button" className="icon-btn" aria-label="Back" onClick={() => setPanel(null)}>
            <Icon name="left" size={16} />
          </button>
          <span>Tags</span>
        </div>
        <div className="context-menu__panel">
          <TagPicker
            tagIds={localTags}
            vaultId={card.vaultId}
            onChange={(tags) => {
              setLocalTags(tags);
              void onSaveCard({ ...card, tags }).catch(() => setLocalTags(card.tags));
            }}
          />
        </div>
      </ContextMenu>
    );
  }

  const isTodo = card.type === 'todo';
  const copyText = [card.title.trim(), plainText(card.content).trim()].filter(Boolean).join('\n\n') || displayTitle(card);

  if (readOnly) {
    return (
      <ContextMenu at={at} label="Scheduled entry actions" onClose={onClose}>
        <div className="style-menu__group">
          <Item
            icon="copy"
            onClick={() => {
              onClose();
              void writeClipboard(copyText).then((ok) => toast(ok ? 'Copied' : "Couldn't copy here."));
            }}
          >
            Copy
          </Item>
        </div>
      </ContextMenu>
    );
  }

  return (
    <ContextMenu at={at} label="Scheduled entry actions" onClose={onClose}>
      <div className="style-menu__group">
        <Item icon="send" onClick={() => (onClose(), onSendNow())}>
          Send now
        </Item>
        <Item icon="clock" hint={formatReminderTime(item.sendAt)} onClick={() => (onClose(), onReschedule())}>
          Reschedule…
        </Item>
        <Item icon="edit" onClick={() => (onClose(), onEdit())}>
          Edit
        </Item>
      </div>
      <div className="style-menu__group">
        <Item icon="tag" onClick={() => setPanel('tags')}>
          Tags
        </Item>
        <Item
          icon={isTodo ? 'note' : 'todo'}
          onClick={() => {
            onClose();
            if (card.type === 'note') {
              void onSaveCard({ ...card, type: 'todo', status: 'open', due: null, completedAt: null }).catch(() => undefined);
            } else {
              const { status: _s, due: _d, dueTime: _dt, start: _st, repeat: _r, completedAt: _c, waiting: _w, ...rest } = card;
              void onSaveCard({ ...rest, type: 'note' }).catch(() => undefined);
            }
          }}
        >
          {isTodo ? 'Make a note' : 'Make a todo'}
        </Item>
        <Item
          icon="copy"
          onClick={() => {
            onClose();
            void writeClipboard(copyText).then((ok) => toast(ok ? 'Copied' : "Couldn't copy here."));
          }}
        >
          Copy
        </Item>
      </div>
      <div className="style-menu__group">
        <ColorSwatches
          value={card.color}
          onPick={(color: CardColor | null) => {
            onClose();
            void onSaveCard({ ...card, color: color ?? undefined }).catch(() => undefined);
          }}
        />
      </div>
      <div className="style-menu__group">
        <Item icon="trash" danger onClick={() => (onClose(), onCancel())}>
          Cancel scheduled message
        </Item>
      </div>
    </ContextMenu>
  );
}

/** Shared actions, reschedule dialog, and payload save logic for a scheduled card (journal bubbles + `/reminders` rows). */
function useScheduledCardActions(
  item: ScheduledCardItem,
  card: ScheduledEditableCard | null,
  preview: string,
  canRemindEveryone: boolean,
) {
  const { engine, keyring } = useServices();
  const toast = useToast();
  const [rescheduling, setRescheduling] = useState(false);
  const [editingSheet, setEditingSheet] = useState(false);
  const [busy, setBusy] = useState(false);
  const saveQueueRef = useRef<Promise<void>>(Promise.resolve());
  const latestSendAtRef = useRef(item.sendAt);
  latestSendAtRef.current = item.sendAt;

  const sendNow = async (overrideCard?: ScheduledEditableCard): Promise<boolean> => {
    if (busy) return false;
    setBusy(true);
    try {
      await saveQueueRef.current;
      // E2EE payloads are opaque to the server, so stamp createdAt = now before immediate publish.
      const target = overrideCard ?? card;
      if (item.payload.startsWith('e1:') && target) {
        const encoded = await keyring.encode(cardToPayload({ ...target, createdAt: Date.now() }), { id: item.id, vaultId: item.vaultId });
        await editScheduledCard(item.id, { payload: encoded });
      }
      await sendScheduledCardNow(item.id);
      void engine.sync();
      toast('Sent');
      return true;
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Couldn’t send scheduled message');
      return false;
    } finally {
      setBusy(false);
    }
  };

  const remove = async (): Promise<boolean> => {
    if (busy) return false;
    setBusy(true);
    try {
      await deleteScheduledCard(item.id);
      toast('Scheduled message cancelled');
      return true;
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Couldn’t cancel scheduled message');
      return false;
    } finally {
      setBusy(false);
    }
  };

  const saveCard = (next: ScheduledEditableCard): Promise<void> => {
    const run = saveQueueRef.current.then(async () => {
      setBusy(true);
      try {
        const stamped: ScheduledEditableCard = { ...next, createdAt: latestSendAtRef.current };
        const encoded = await keyring.encode(cardToPayload(stamped), { id: item.id, vaultId: item.vaultId });
        await editScheduledCard(item.id, { payload: encoded });
        toast('Scheduled message updated');
      } catch (err) {
        toast(err instanceof Error ? err.message : 'Couldn’t update scheduled message');
        throw err;
      } finally {
        setBusy(false);
      }
    });
    saveQueueRef.current = run.catch(() => undefined);
    return run;
  };

  const toggleTodo = card?.type === 'todo'
    ? () => {
        const done = card.status === 'done';
        void saveCard({ ...card, status: done ? 'open' : 'done', completedAt: done ? null : Date.now() }).catch(() => undefined);
      }
    : undefined;

  const rescheduleDialog = rescheduling ? (
    <ReminderDialog
      title="Reschedule message"
      subtitle={preview}
      onClose={() => setRescheduling(false)}
      mode="schedule"
      initialAt={item.sendAt}
      initialScope={item.remindScope}
      initialRemind={item.remind}
      canRemindEveryone={canRemindEveryone}
      submitLabel="Update"
      onPick={async ({ at, scope, remind }) => {
        let payload: string | undefined;
        if (item.payload.startsWith('e1:') && card) {
          payload = await keyring.encode(cardToPayload({ ...card, createdAt: at }), { id: item.id, vaultId: item.vaultId });
        }
        await editScheduledCard(item.id, { sendAt: at, remindScope: scope, remind, ...(payload ? { payload } : {}) });
        toast(`Rescheduled · ${formatReminderTime(at)}`);
        setRescheduling(false);
      }}
    />
  ) : null;

  const editSheet = editingSheet && card ? (
    <ScheduledEntrySheet
      item={item}
      card={card}
      busy={busy}
      onSaveCard={saveCard}
      onReschedule={() => setRescheduling(true)}
      onSendNow={sendNow}
      onCancel={remove}
      onClose={() => setEditingSheet(false)}
    />
  ) : null;

  return {
    busy,
    openReschedule: () => setRescheduling(true),
    openEdit: () => setEditingSheet(true),
    sendNow,
    remove,
    saveCard,
    toggleTodo,
    rescheduleDialog,
    editSheet,
  };
}

/** One scheduled message rendered using the real `<EntryBubble>` + right-click `<ContextMenu>` + `<ScheduledEntrySheet>`. */
function ScheduledBubbleItem({
  item,
  spaceName,
  locked,
  readOnly,
  canRemindEveryone,
  chatRoom,
}: {
  item: ScheduledCardItem;
  spaceName?: string;
  locked: boolean;
  readOnly: boolean;
  canRemindEveryone: boolean;
  chatRoom: boolean;
}) {
  const card = useDecodedScheduledCard(item, locked);
  const preview = locked
    ? 'Private scheduled message'
    : card
      ? displayTitle(card) || 'Scheduled entry'
      : scheduledPayloadPreview(item.payload);
  const { busy, openReschedule, openEdit, sendNow, remove, saveCard, toggleTodo, rescheduleDialog, editSheet } =
    useScheduledCardActions(item, card, preview, canRemindEveryone);
  const [menuAt, setMenuAt] = useState<{ x: number; y: number } | null>(null);

  const onContextMenu = (e: ReactMouseEvent) => {
    if (locked || !card) return;
    e.preventDefault();
    e.stopPropagation();
    setMenuAt({ x: e.clientX, y: e.clientY });
  };

  const ctx = useMemo(
    () => ({
      item,
      locked,
      readOnly,
      spaceName,
      busy,
      onEdit: openEdit,
      onReschedule: openReschedule,
      onSendNow: () => void sendNow(),
      onToggleTodo: readOnly ? undefined : toggleTodo,
      onContextMenu,
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [item, locked, readOnly, spaceName, busy, card],
  );

  return (
    <div className={`stream__item${chatRoom ? ' stream__item--mine' : ''}`}>
      <div className={`stream__entry${chatRoom ? ' stream__entry--mine' : ''}`}>
        {card && !locked ? (
          <ScheduledBubbleContext.Provider value={ctx}>
            <EntryBubble card={card} at={item.sendAt} mine={chatRoom} />
          </ScheduledBubbleContext.Provider>
        ) : (
          <article className={`bubble bubble--scheduled${chatRoom ? ' bubble--mine' : ''}`} aria-label={preview}>
            <p className="bubble__text">{preview}</p>
            <span className="bubble__meta">
              <span className="bubble__end">
                {spaceName && <span className="bubble__sched-pill">{spaceName}</span>}
                <span className="bubble__sched-time">
                  <Icon name="clock" size={11} />
                  <span>Sends {formatReminderTime(item.sendAt)}</span>
                </span>
              </span>
            </span>
          </article>
        )}
      </div>
      {menuAt && card && !locked && (
        <ScheduledEntryMenu
          at={menuAt}
          item={item}
          card={card}
          readOnly={readOnly}
          onClose={() => setMenuAt(null)}
          onEdit={openEdit}
          onReschedule={openReschedule}
          onSendNow={() => void sendNow()}
          onCancel={() => void remove()}
          onSaveCard={saveCard}
        />
      )}
      {!locked && !readOnly && editSheet}
      {!locked && !readOnly && rescheduleDialog}
    </div>
  );
}

/** Renders pending scheduled messages as real `<EntryBubble>` items inside `<Stream>`. */
export function ScheduledStreamGroup({
  items,
  chatRoom,
  showSpace,
}: {
  items: readonly ScheduledCardItem[];
  chatRoom: boolean;
  showSpace: boolean;
}) {
  const vaults = useCardsSelect((v) => v.vaults);
  const locked = useCardsSelect((v) => v.locked);
  const viewOnly = useViewOnly();
  const vaultById = useMemo(() => new Map(vaults.map((v) => [v.id, v])), [vaults]);
  if (!items.length) return null;

  return (
    <SelectionProvider value={null}>
      <section className="stream__group" aria-label="Scheduled messages">
        <p className="stream__day">Scheduled</p>
        {items.map((item) => {
          const v = vaultById.get(item.vaultId);
          const isLocked = locked.has(item.vaultId);
          const readOnly = viewOnly || !v || !!v.withheld || !canPostWithRole(v.role, v.chat);
          const canRemindEveryone = vaultAllowsRemindEveryone(v);
          const spaceName = showSpace && v ? resolveLockedDisplay(v, isLocked).name : undefined;
          return (
            <ScheduledBubbleItem
              key={item.id}
              item={item}
              spaceName={spaceName}
              locked={isLocked}
              readOnly={readOnly}
              canRemindEveryone={canRemindEveryone}
              chatRoom={chatRoom}
            />
          );
        })}
      </section>
    </SelectionProvider>
  );
}

function ScheduledCardRow({
  item,
  spaceName,
  locked,
  readOnly,
  canRemindEveryone,
}: {
  item: ScheduledCardItem;
  spaceName?: string;
  locked: boolean;
  readOnly: boolean;
  canRemindEveryone: boolean;
}) {
  const card = useDecodedScheduledCard(item, locked);
  const preview = locked
    ? 'Private scheduled message'
    : card
      ? displayTitle(card) || 'Scheduled entry'
      : scheduledPayloadPreview(item.payload);
  const { busy, openReschedule, openEdit, sendNow, remove, rescheduleDialog, editSheet } =
    useScheduledCardActions(item, card, preview, canRemindEveryone);

  return (
    <div className="sched-row">
      <button
        type="button"
        className="sched-row__main sched-row__jump"
        disabled={locked || readOnly || !card}
        onClick={openEdit}
      >
        <div className="sched-row__top">
          <span className="sched-row__title">{preview}</span>
          {spaceName && <span className="sched-row__space">{spaceName}</span>}
        </div>
        <div className="sched-row__meta">
          <Icon name="clock" size={12} />
          <span>Sends {formatReminderTime(item.sendAt)}</span>
          {item.remind && (
            <span className="sched-row__tag">
              {item.remindScope === 'everyone' ? 'Notify everyone' : 'Notify me'}
            </span>
          )}
        </div>
      </button>
      {!locked && !readOnly && (
        <div className="sched-row__actions">
          <button type="button" className="btn btn--quiet" disabled={busy} onClick={() => void sendNow()}>
            Send now
          </button>
          <button type="button" className="icon-btn" aria-label="Reschedule" title="Reschedule" disabled={busy} onClick={openReschedule}>
            <Icon name="calendar" size={15} />
          </button>
          <button type="button" className="icon-btn" aria-label="Cancel scheduled message" title="Cancel" disabled={busy} onClick={() => void remove()}>
            <Icon name="trash" size={15} />
          </button>
        </div>
      )}
      {!locked && !readOnly && editSheet}
      {!locked && !readOnly && rescheduleDialog}
    </div>
  );
}

function EntryReminderRow({
  item,
  spaceName,
  locked,
  canEdit,
  canRemindEveryone,
  onJump,
}: {
  item: EntryReminderItem;
  spaceName?: string;
  locked: boolean;
  canEdit: boolean;
  canRemindEveryone: boolean;
  onJump: (cardId: string) => void;
}) {
  const toast = useToast();
  const sayReminderSet = useSayReminderSet();
  const card = useCardsSelect((v) => v.index.byId.get(item.cardId));
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);

  const label = locked
    ? 'Private reminder'
    : (card ? cardPayloadTitle(card) : '') || item.title || 'Entry reminder';

  const remove = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await deleteEntryReminder(item.id);
      toast('Reminder cleared');
    } catch {
      toast('Couldn’t clear reminder');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="sched-row">
      <button type="button" className="sched-row__main sched-row__jump" onClick={() => onJump(item.cardId)}>
        <div className="sched-row__top">
          <span className="sched-row__title">{label}</span>
          {spaceName && <span className="sched-row__space">{spaceName}</span>}
        </div>
        <div className="sched-row__meta">
          <Icon name="bell" size={12} />
          <span>{formatReminderTime(item.remindAt)}</span>
          <span className="sched-row__tag">{item.scope === 'everyone' ? 'Everyone' : 'Only me'}</span>
        </div>
      </button>
      {canEdit && !locked && (
        <div className="sched-row__actions">
          <button type="button" className="icon-btn" aria-label="Change reminder time" title="Change time" disabled={busy} onClick={() => setEditing(true)}>
            <Icon name="calendar" size={15} />
          </button>
          <button type="button" className="icon-btn" aria-label="Clear reminder" title="Clear" disabled={busy} onClick={() => void remove()}>
            <Icon name="trash" size={15} />
          </button>
        </div>
      )}
      {editing && canEdit && !locked && (
        <ReminderDialog
          title="Edit reminder"
          subtitle={label}
          onClose={() => setEditing(false)}
          mode="remind"
          initialAt={item.remindAt}
          initialScope={item.scope}
          canRemindEveryone={canRemindEveryone}
          submitLabel="Save"
          onPick={async ({ at, scope }) => {
            await rescheduleEntryReminder(item.id, { remindAt: at, scope });
            sayReminderSet(`Reminder updated · ${formatReminderTime(at)}`);
            setEditing(false);
          }}
          onClear={async () => {
            await deleteEntryReminder(item.id);
            toast('Reminder cleared');
            setEditing(false);
          }}
        />
      )}
    </div>
  );
}

/** Cross-space overview used by the global `/reminders` page in the sidebar More tab. */
export function RemindersPage() {
  const { accountId } = useServices();
  const vaults = useCardsSelect((v) => v.vaults);
  const locked = useCardsSelect((v) => v.locked);
  const viewOnly = useViewOnly();
  const { reminders, scheduled } = useEntryRemindersState();
  const navigate = useNavigate();
  const location = useLocation();

  const vaultById = useMemo(() => new Map(vaults.map((v) => [v.id, v])), [vaults]);
  const visibleScheduled = scheduled.filter((s) => {
    const v = vaultById.get(s.vaultId);
    return !(v?.hidden && locked.has(v.id));
  });
  const visibleReminders = reminders.filter((r) => {
    const v = vaultById.get(r.vaultId);
    return !(v?.hidden && locked.has(v.id));
  });

  const spaceNameOf = (vid: string) => {
    const v = vaultById.get(vid);
    return v ? resolveLockedDisplay(v, locked.has(v.id)).name : undefined;
  };

  const jump = (cardId: string) => {
    void navigate(entryPath(cardId), { state: { background: location } });
  };

  return (
    <Page title="Reminders" viewOnly={false}>
      <div className="sched-page">
        {!visibleScheduled.length && !visibleReminders.length ? (
          <p className="sched-empty">
            No upcoming reminders or scheduled messages. Right-click any entry to set a reminder, or right-click Send to schedule a message.
          </p>
        ) : (
          <div className="sched-list">
            {visibleScheduled.length > 0 && (
              <section className="sched-section">
                <h3 className="sched-section__title">
                  <Icon name="clock" size={14} />
                  <span>Scheduled messages ({visibleScheduled.length})</span>
                </h3>
                {visibleScheduled.map((item) => {
                  const v = vaultById.get(item.vaultId);
                  const readOnly = viewOnly || !v || !!v.withheld || !canPostWithRole(v.role, v.chat);
                  const canRemindEveryone = vaultAllowsRemindEveryone(v);
                  return (
                    <ScheduledCardRow
                      key={item.id}
                      item={item}
                      spaceName={spaceNameOf(item.vaultId)}
                      locked={locked.has(item.vaultId)}
                      readOnly={readOnly}
                      canRemindEveryone={canRemindEveryone}
                    />
                  );
                })}
              </section>
            )}

            {visibleReminders.length > 0 && (
              <section className="sched-section">
                <h3 className="sched-section__title">
                  <Icon name="bell" size={14} />
                  <span>Reminders ({visibleReminders.length})</span>
                </h3>
                {visibleReminders.map((item) => {
                  const v = vaultById.get(item.vaultId);
                  const canPost = !!v && !v.withheld && canPostWithRole(v.role, v.chat);
                  const canRemindEveryone = canPost && vaultAllowsRemindEveryone(v);
                  const canEdit = !viewOnly && (item.userId === accountId || (item.scope === 'everyone' && canPost));
                  return (
                    <EntryReminderRow
                      key={item.id}
                      item={item}
                      spaceName={spaceNameOf(item.vaultId)}
                      locked={locked.has(item.vaultId)}
                      canEdit={canEdit}
                      canRemindEveryone={canRemindEveryone}
                      onJump={jump}
                    />
                  );
                })}
              </section>
            )}
          </div>
        )}
      </div>
    </Page>
  );
}
