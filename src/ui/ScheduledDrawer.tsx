import { useEffect, useState } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { plainText } from '../domain/content';
import { cardPayloadTitle, formatReminderTime, scheduledPayloadPreview } from '../domain/entryReminders';
import { resolveLockedDisplay } from '../domain/lockedDisplay';
import { parsePayload } from '../domain/payload';
import type { CardPayload } from '../domain/types';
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
import { ReminderDialog } from './ReminderPicker';
import { useToast } from './Toast';

interface DecodedScheduledView {
  title: string;
  body: string;
  preview: string;
}

function viewFromPayload(decoded: CardPayload): DecodedScheduledView {
  if (decoded.type === 'tag') {
    const title = decoded.title || 'Scheduled entry';
    return { title, body: '', preview: title };
  }
  const title = decoded.title?.trim() ?? '';
  const body = plainText(decoded.content).trim();
  const preview = cardPayloadTitle(decoded) || title || body || 'Scheduled entry';
  return { title, body: body && body !== title ? body : !title ? preview : '', preview };
}

function initialScheduledView(item: ScheduledCardItem, locked: boolean): DecodedScheduledView {
  if (locked) return { title: '', body: 'Private scheduled message', preview: 'Private scheduled message' };
  if (item.payload.startsWith('e1:')) return { title: '', body: 'Encrypted scheduled message', preview: 'Encrypted scheduled message' };
  try {
    return viewFromPayload(parsePayload(item.payload));
  } catch {
    const preview = scheduledPayloadPreview(item.payload);
    return { title: '', body: preview, preview };
  }
}

function useDecodedScheduledView(item: ScheduledCardItem, locked: boolean): DecodedScheduledView {
  const { keyring } = useServices();
  const [view, setView] = useState<DecodedScheduledView>(() => initialScheduledView(item, locked));

  useEffect(() => {
    if (locked || !item.payload.startsWith('e1:')) {
      setView(initialScheduledView(item, locked));
      return;
    }
    let live = true;
    void keyring
      .decode(item.payload, { id: item.id, vaultId: item.vaultId })
      .then((decoded) => {
        if (!live) return;
        if (!decoded) {
          setView({ title: '', body: 'Encrypted scheduled message', preview: 'Encrypted scheduled message' });
          return;
        }
        setView(viewFromPayload(decoded));
      })
      .catch(() => live && setView({ title: '', body: 'Encrypted scheduled message', preview: 'Encrypted scheduled message' }));
    return () => {
      live = false;
    };
  }, [item.id, item.vaultId, item.payload, locked, keyring]);

  return view;
}

/** One scheduled message rendered in the journal's native entry bubble style (inside `<Stream tail={...}>`). */
function ScheduledBubbleItem({
  item,
  spaceName,
  locked,
  canRemindEveryone,
  chatRoom,
}: {
  item: ScheduledCardItem;
  spaceName?: string;
  locked: boolean;
  canRemindEveryone: boolean;
  chatRoom: boolean;
}) {
  const { engine } = useServices();
  const toast = useToast();
  const view = useDecodedScheduledView(item, locked);
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);

  const sendNow = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await sendScheduledCardNow(item.id);
      void engine.sync();
      toast('Sent');
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Couldn’t send scheduled message');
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
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Couldn’t cancel scheduled message');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={`stream__item${chatRoom ? ' stream__item--mine' : ''}`}>
      <div className={`stream__entry${chatRoom ? ' stream__entry--mine' : ''}`}>
        <article className={`bubble bubble--scheduled${chatRoom ? ' bubble--mine' : ''}`} aria-label={`Scheduled message: ${view.preview}`}>
          <div className="bubble__body">
            {view.title && <div className="bubble__title">{view.title}</div>}
            {view.body && <p className="bubble__text bubble__lines">{view.body}</p>}
          </div>
          <div className="bubble__meta bubble__sched-meta">
            <span className="bubble__rem-btn bubble__sched-time">
              <Icon name="clock" size={11} />
              <span>Sends {formatReminderTime(item.sendAt)}</span>
            </span>
            {item.remind && (
              <span className="bubble__sched-pill">
                {item.remindScope === 'everyone' ? 'Notify everyone' : 'Notify me'}
              </span>
            )}
            {spaceName && <span className="bubble__sched-pill">{spaceName}</span>}
            <span className="bubble__sched-actions">
              <button type="button" className="bubble__sched-act" disabled={busy} onClick={() => void sendNow()}>
                Send now
              </button>
              <button type="button" className="bubble__sched-act" disabled={busy} onClick={() => setEditing(true)}>
                Reschedule
              </button>
              <button type="button" className="bubble__sched-act is-danger" disabled={busy} onClick={() => void remove()}>
                Cancel
              </button>
            </span>
          </div>
        </article>
      </div>
      {editing && (
        <ReminderDialog
          title="Reschedule message"
          subtitle={view.preview}
          onClose={() => setEditing(false)}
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
      )}
    </div>
  );
}

/** Renders pending scheduled messages in native `.stream__group` / `.bubble` style inside `<Stream>`. */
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
  if (!items.length) return null;
  const vaultById = new Map(vaults.map((v) => [v.id, v]));

  return (
    <section className="stream__group" aria-label="Scheduled messages">
      <p className="stream__day">Scheduled</p>
      {items.map((item) => {
        const v = vaultById.get(item.vaultId);
        const isLocked = locked.has(item.vaultId);
        const canRemindEveryone = !!v && (v.members ?? 1) > 1 && v.role !== 'viewer';
        const spaceName = showSpace && v ? resolveLockedDisplay(v, isLocked).name : undefined;
        return (
          <ScheduledBubbleItem
            key={item.id}
            item={item}
            spaceName={spaceName}
            locked={isLocked}
            canRemindEveryone={canRemindEveryone}
            chatRoom={chatRoom}
          />
        );
      })}
    </section>
  );
}

function ScheduledCardRow({
  item,
  spaceName,
  locked,
  canRemindEveryone,
}: {
  item: ScheduledCardItem;
  spaceName?: string;
  locked: boolean;
  canRemindEveryone: boolean;
}) {
  const { engine } = useServices();
  const toast = useToast();
  const view = useDecodedScheduledView(item, locked);
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);

  const sendNow = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await sendScheduledCardNow(item.id);
      void engine.sync();
      toast('Sent');
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Couldn’t send scheduled message');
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
    } catch (err) {
      toast(err instanceof Error ? err.message : 'Couldn’t cancel scheduled message');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="sched-row">
      <div className="sched-row__main">
        <div className="sched-row__top">
          <span className="sched-row__title">{view.preview}</span>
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
        <button type="button" className="icon-btn" aria-label="Reschedule" title="Reschedule" disabled={busy} onClick={() => setEditing(true)}>
          <Icon name="calendar" size={15} />
        </button>
        <button type="button" className="icon-btn" aria-label="Cancel scheduled message" title="Cancel" disabled={busy} onClick={() => void remove()}>
          <Icon name="trash" size={15} />
        </button>
      </div>
      {editing && (
        <ReminderDialog
          title="Reschedule message"
          subtitle={view.preview}
          onClose={() => setEditing(false)}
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
          <button type="button" className="icon-btn" aria-label="Change reminder time" title="Change time" disabled={busy} onClick={() => setEditing(true)}>
            <Icon name="calendar" size={15} />
          </button>
          <button type="button" className="icon-btn" aria-label="Clear reminder" title="Clear" disabled={busy} onClick={() => void remove()}>
            <Icon name="trash" size={15} />
          </button>
        </div>
      )}
      {editing && canEdit && (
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
            toast(`Reminder updated · ${formatReminderTime(at)}`);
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
  const { reminders, scheduled } = useEntryRemindersState();
  const navigate = useNavigate();
  const location = useLocation();

  const vaultById = new Map(vaults.map((v) => [v.id, v]));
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
        )}
      </div>
    </Page>
  );
}
