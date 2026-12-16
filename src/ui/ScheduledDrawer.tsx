import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useLocation, useNavigate } from 'react-router';
import { cardPayloadTitle, formatReminderTime, scheduledPayloadPreview } from '../domain/entryReminders';
import { resolveLockedDisplay } from '../domain/lockedDisplay';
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
import { Page } from './components';
import { Icon } from './Icon';
import { entryPath } from './paths';
import { ReminderPicker } from './ReminderPicker';
import { useToast } from './Toast';
import { useBackToClose } from './backStack';
import { useBackdropClose } from './useBackdrop';
import { useDialogFocus } from './useDialogFocus';

function useDecodedScheduledPreview(item: ScheduledCardItem, locked: boolean): string {
  const { keyring } = useServices();
  const [text, setText] = useState(() => (locked ? 'Private scheduled message' : scheduledPayloadPreview(item.payload)));

  useEffect(() => {
    if (locked) {
      setText('Private scheduled message');
      return;
    }
    if (!item.payload.startsWith('e1:')) {
      setText(scheduledPayloadPreview(item.payload));
      return;
    }
    let live = true;
    void keyring
      .decode(item.payload, { id: item.id, vaultId: item.vaultId })
      .then((decoded) => {
        if (!live) return;
        if (!decoded) {
          setText('Encrypted scheduled message');
          return;
        }
        setText(cardPayloadTitle(decoded) || 'Scheduled entry');
      })
      .catch(() => live && setText('Encrypted scheduled message'));
    return () => {
      live = false;
    };
  }, [item.id, item.vaultId, item.payload, locked, keyring]);

  return text;
}

function ScheduledCardRow({
  item,
  spaceName,
  locked,
  canRemindEveryone,
  onDone,
}: {
  item: ScheduledCardItem;
  spaceName?: string;
  locked: boolean;
  canRemindEveryone: boolean;
  onDone?: () => void;
}) {
  const { engine } = useServices();
  const toast = useToast();
  const preview = useDecodedScheduledPreview(item, locked);
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);

  const sendNow = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await sendScheduledCardNow(item.id);
      void engine.sync();
      toast('Sent');
      onDone?.();
    } catch {
      toast('Couldn’t send scheduled message');
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await deleteScheduledCard(item.id);
      toast('Scheduled message cancelled');
    } catch {
      toast('Couldn’t cancel scheduled message');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="sched-row">
      <div className="sched-row__main">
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
      </div>
      <div className="sched-row__actions">
        <button type="button" className="btn btn--quiet" disabled={busy} onClick={() => void sendNow()}>
          Send now
        </button>
        <button type="button" className="icon-btn" aria-label="Reschedule" title="Reschedule" disabled={busy} onClick={() => setEditing((v) => !v)}>
          <Icon name="calendar" size={15} />
        </button>
        <button type="button" className="icon-btn" aria-label="Cancel scheduled message" title="Cancel" disabled={busy} onClick={() => void remove()}>
          <Icon name="trash" size={15} />
        </button>
      </div>
      {editing && (
        <div className="sched-row__edit">
          <ReminderPicker
            mode="schedule"
            initialAt={item.sendAt}
            initialScope={item.remindScope}
            initialRemind={item.remind}
            canRemindEveryone={canRemindEveryone}
            submitLabel="Update"
            onPick={async ({ at, scope, remind }) => {
              await editScheduledCard(item.id, { sendAt: at, remindScope: scope, remind });
              toast(`Rescheduled · ${formatReminderTime(at)}`);
              setEditing(false);
            }}
          />
        </div>
      )}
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
      {canEdit && (
        <div className="sched-row__actions">
          <button type="button" className="icon-btn" aria-label="Change reminder time" title="Change time" disabled={busy} onClick={() => setEditing((v) => !v)}>
            <Icon name="calendar" size={15} />
          </button>
          <button type="button" className="icon-btn" aria-label="Clear reminder" title="Clear" disabled={busy} onClick={() => void remove()}>
            <Icon name="trash" size={15} />
          </button>
        </div>
      )}
      {editing && canEdit && (
        <div className="sched-row__edit">
          <ReminderPicker
            mode="remind"
            initialAt={item.remindAt}
            initialScope={item.scope}
            canRemindEveryone={canRemindEveryone}
            submitLabel="Save"
            onPick={async ({ at, scope }) => {
              await rescheduleEntryReminder(item.id, { remindAt: at, scope });
              toast(`Reminder updated · ${formatReminderTime(at)}`);
              setEditing(false);
            }}
            onClear={async () => {
              await deleteEntryReminder(item.id);
              toast('Reminder cleared');
              setEditing(false);
            }}
          />
        </div>
      )}
    </div>
  );
}

/** Shared body used by both the space ScheduledDrawer modal and the global `/reminders` page. */
function ScheduledAndRemindersBody({
  vaultId,
  onClose,
}: {
  vaultId?: string;
  onClose?: () => void;
}) {
  const { accountId } = useServices();
  const vaults = useCardsSelect((v) => v.vaults);
  const locked = useCardsSelect((v) => v.locked);
  const { reminders, scheduled } = useEntryRemindersState();
  const navigate = useNavigate();
  const location = useLocation();

  const vaultById = new Map(vaults.map((v) => [v.id, v]));
  const visibleScheduled = scheduled.filter((s) => {
    if (vaultId && s.vaultId !== vaultId) return false;
    const v = vaultById.get(s.vaultId);
    if (v?.hidden && locked.has(v.id)) return false;
    return true;
  });
  const visibleReminders = reminders.filter((r) => {
    if (vaultId && r.vaultId !== vaultId) return false;
    const v = vaultById.get(r.vaultId);
    if (v?.hidden && locked.has(v.id)) return false;
    return true;
  });

  const spaceNameOf = (vid: string) => {
    if (vaultId) return undefined;
    const v = vaultById.get(vid);
    if (!v) return undefined;
    return resolveLockedDisplay(v, locked.has(v.id)).name;
  };

  const jump = (cardId: string) => {
    onClose?.();
    void navigate(entryPath(cardId), { state: { background: location } });
  };

  if (!visibleScheduled.length && !visibleReminders.length) {
    return (
      <p className="sched-empty">
        No upcoming reminders or scheduled messages. Right-click any entry to set a reminder, or right-click Send to schedule a message.
      </p>
    );
  }

  return (
    <div className="sched-list">
      {visibleScheduled.length > 0 && (
        <section className="sched-section">
          <h3 className="sched-section__title">
            <Icon name="clock" size={14} />
            <span>Scheduled messages ({visibleScheduled.length})</span>
          </h3>
          {visibleScheduled.map((item) => {
            const v = vaultById.get(item.vaultId);
            const canRemindEveryone = !!v && (v.members ?? 1) > 1 && v.role !== 'viewer';
            return (
              <ScheduledCardRow
                key={item.id}
                item={item}
                spaceName={spaceNameOf(item.vaultId)}
                locked={locked.has(item.vaultId)}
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
            const canRemindEveryone = !!v && (v.members ?? 1) > 1 && v.role !== 'viewer';
            const canEdit = item.userId === accountId || (item.scope === 'everyone' && !!v && v.role !== 'viewer');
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
  );
}

/** Modal drawer opened from the composer's Telegram-style schedule badge button for one space. */
export function ScheduledDrawer({ vaultId, onClose }: { vaultId: string; onClose: () => void }) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const backdrop = useBackdropClose(onClose);
  useDialogFocus(dialogRef);
  useBackToClose(onClose);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [onClose]);

  return createPortal(
    <div className="dialog-backdrop" role="presentation" {...backdrop}>
      <div ref={dialogRef} className="dialog sched-dialog" role="dialog" aria-modal="true" aria-label="Scheduled & reminders" tabIndex={-1}>
        <div className="sched-dialog__head">
          <h2>Scheduled &amp; reminders</h2>
          <button type="button" className="icon-btn" aria-label="Close" onClick={onClose}>
            <Icon name="close" size={18} />
          </button>
        </div>
        <ScheduledAndRemindersBody vaultId={vaultId} onClose={onClose} />
      </div>
    </div>,
    document.body,
  );
}

/** Global `/reminders` page reachable from the sidebar More tab. */
export function RemindersPage() {
  return (
    <Page title="Reminders" viewOnly={false}>
      <div className="sched-page">
        <ScheduledAndRemindersBody />
      </div>
    </Page>
  );
}
