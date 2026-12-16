import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useNavigate } from 'react-router';
import { displayTitle } from '../domain/content';
import {
  cancelScheduledCard,
  createEntryReminder,
  deliverDueEntryReminders,
  fetchEntryReminders,
  publishScheduledCardNow,
  removeEntryReminder,
  scheduleCard,
  updateEntryReminder,
  updateScheduledCard,
} from '../sync/http';
import type { EntryReminderItem, EntryReminderScope, ScheduledCardItem } from '../sync/protocol';
import { useCardsSelect, useServices } from './CardsContext';
import { useToast } from '../ui/Toast';
import { entryPath } from '../ui/paths';

interface EntryRemindersState {
  accountId: string | null;
  reminders: EntryReminderItem[];
  scheduled: ScheduledCardItem[];
  loaded: boolean;
}

const EMPTY_REMINDERS: readonly EntryReminderItem[] = [];
const EMPTY_SCHEDULED: readonly ScheduledCardItem[] = [];

let state: EntryRemindersState = { accountId: null, reminders: [], scheduled: [], loaded: false };
const byCard = new Map<string, EntryReminderItem[]>();
const listeners = new Set<() => void>();
let inFlight: Promise<void> | null = null;
const firedIds = new Set<string>();

function rebuildIndexes() {
  byCard.clear();
  for (const r of state.reminders) {
    const list = byCard.get(r.cardId);
    if (list) list.push(r);
    else byCard.set(r.cardId, [r]);
  }
}

function emit() {
  rebuildIndexes();
  for (const l of listeners) l();
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

export function resetEntryReminders(accountId: string | null) {
  if (state.accountId === accountId) return;
  firedIds.clear();
  state = { accountId, reminders: [], scheduled: [], loaded: false };
  emit();
}

export async function refreshEntryReminders(expectedAccountId?: string): Promise<void> {
  const targetAccount = expectedAccountId ?? state.accountId;
  if (!targetAccount) return;
  if (inFlight) return inFlight;
  inFlight = (async () => {
    try {
      const res = await fetchEntryReminders();
      if (state.accountId !== targetAccount) return;
      state = {
        accountId: targetAccount,
        reminders: [...res.reminders].sort((a, b) => a.remindAt - b.remindAt),
        scheduled: [...res.scheduled].sort((a, b) => a.sendAt - b.sendAt),
        loaded: true,
      };
      emit();
    } catch {
      // Offline or session expired: keep current snapshot.
    } finally {
      inFlight = null;
    }
  })();
  return inFlight;
}

export async function setEntryReminder(input: {
  cardId: string;
  vaultId: string;
  remindAt: number;
  scope?: EntryReminderScope;
  title?: string;
}): Promise<EntryReminderItem> {
  const { reminder } = await createEntryReminder(input);
  firedIds.delete(reminder.id);
  const next = state.reminders.filter((r) => r.id !== reminder.id);
  next.push(reminder);
  next.sort((a, b) => a.remindAt - b.remindAt);
  state = { ...state, reminders: next, loaded: true };
  emit();
  return reminder;
}

export async function rescheduleEntryReminder(
  id: string,
  patch: { remindAt?: number; scope?: EntryReminderScope },
): Promise<EntryReminderItem> {
  const { reminder } = await updateEntryReminder(id, patch);
  firedIds.delete(reminder.id);
  const next = state.reminders.map((r) => (r.id === id ? reminder : r)).sort((a, b) => a.remindAt - b.remindAt);
  state = { ...state, reminders: next };
  emit();
  return reminder;
}

export async function deleteEntryReminder(id: string): Promise<void> {
  await removeEntryReminder(id);
  firedIds.delete(id);
  state = { ...state, reminders: state.reminders.filter((r) => r.id !== id) };
  emit();
}

export async function addScheduledCard(input: {
  id?: string;
  vaultId: string;
  sendAt: number;
  payload: string;
  remind?: boolean;
  remindScope?: EntryReminderScope;
}): Promise<ScheduledCardItem> {
  const { scheduled } = await scheduleCard(input);
  const next = state.scheduled.filter((s) => s.id !== scheduled.id);
  next.push(scheduled);
  next.sort((a, b) => a.sendAt - b.sendAt);
  state = { ...state, scheduled: next, loaded: true };
  emit();
  return scheduled;
}

export async function editScheduledCard(
  id: string,
  patch: { sendAt?: number; payload?: string; remind?: boolean; remindScope?: EntryReminderScope },
): Promise<ScheduledCardItem> {
  const { scheduled } = await updateScheduledCard(id, patch);
  const next = state.scheduled.map((s) => (s.id === id ? scheduled : s)).sort((a, b) => a.sendAt - b.sendAt);
  state = { ...state, scheduled: next };
  emit();
  return scheduled;
}

export async function sendScheduledCardNow(id: string): Promise<string> {
  const res = await publishScheduledCardNow(id);
  state = { ...state, scheduled: state.scheduled.filter((s) => s.id !== id) };
  emit();
  return res.cardId;
}

export async function deleteScheduledCard(id: string): Promise<void> {
  await cancelScheduledCard(id);
  state = { ...state, scheduled: state.scheduled.filter((s) => s.id !== id) };
  emit();
}

/** Upcoming entry reminders for one card (stable reference so unrelated bubbles never re-render). */
export function useCardReminders(cardId: string): readonly EntryReminderItem[] {
  return useSyncExternalStore(
    subscribe,
    () => byCard.get(cardId) ?? EMPTY_REMINDERS,
    () => EMPTY_REMINDERS,
  );
}

/** Count of upcoming reminders + scheduled messages in one space (for the composer Telegram-style schedule badge). */
export function useVaultScheduleCounts(vaultId: string | undefined): { reminders: number; scheduled: number; total: number } {
  const snap = useSyncExternalStore(subscribe, () => state);
  if (!vaultId) return { reminders: 0, scheduled: 0, total: 0 };
  let reminders = 0;
  let scheduled = 0;
  for (const r of snap.reminders) if (r.vaultId === vaultId) reminders++;
  for (const s of snap.scheduled) if (s.vaultId === vaultId) scheduled++;
  return { reminders, scheduled, total: reminders + scheduled };
}

/** Full list of upcoming entry reminders and scheduled messages across all spaces. */
export function useEntryRemindersState(): {
  reminders: readonly EntryReminderItem[];
  scheduled: readonly ScheduledCardItem[];
  loaded: boolean;
} {
  const snap = useSyncExternalStore(subscribe, () => state);
  return {
    reminders: snap.reminders.length ? snap.reminders : EMPTY_REMINDERS,
    scheduled: snap.scheduled.length ? snap.scheduled : EMPTY_SCHEDULED,
    loaded: snap.loaded,
  };
}

/**
 * Keeps entry reminders & scheduled messages synced and fires exact-minute foreground toasts (with Snooze + Open)
 * and exact-minute scheduled-send publishing while the app is open.
 */
export function useEntryRemindersWatcher() {
  const { accountId, engine } = useServices();
  const toast = useToast();
  const navigate = useNavigate();
  const snap = useSyncExternalStore(subscribe, () => state);
  const [tick, setTick] = useState(0);
  const index = useCardsSelect((v) => v.index);
  const locked = useCardsSelect((v) => v.locked);
  const latestRef = useRef({ index, locked, toast, navigate, engine, accountId });
  latestRef.current = { index, locked, toast, navigate, engine, accountId };

  // Initial load + refresh on live wake / focus / online.
  useEffect(() => {
    resetEntryReminders(accountId);
    void refreshEntryReminders(accountId);
    const onWake = () => void refreshEntryReminders(accountId);
    const onVis = () => {
      if (document.visibilityState === 'visible') void refreshEntryReminders(accountId);
    };
    window.addEventListener('notes:live-wake', onWake);
    window.addEventListener('online', onWake);
    document.addEventListener('visibilitychange', onVis);
    return () => {
      window.removeEventListener('notes:live-wake', onWake);
      window.removeEventListener('online', onWake);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, [accountId]);

  // Exact-minute timer for the earliest upcoming reminder or scheduled card.
  useEffect(() => {
    const times: number[] = [];
    for (const r of snap.reminders) {
      if (!firedIds.has(r.id)) times.push(r.remindAt);
    }
    for (const s of snap.scheduled) times.push(s.sendAt);
    if (!times.length) return;

    const earliest = Math.min(...times);
    // Cap timeout at 1 hour so browser 32-bit setTimeout limits or sleep/wake never drift.
    const delay = Math.max(0, Math.min(earliest - Date.now(), 60 * 60_000));
    const timer = window.setTimeout(() => {
      const now = Date.now();
      const { index: curIndex, locked: curLocked, toast: showToast, navigate: go, engine: syncEngine, accountId: curAcc } = latestRef.current;

      const dueReminders = state.reminders.filter((r) => r.remindAt <= now && !firedIds.has(r.id));
      const dueScheduled = state.scheduled.filter((s) => s.sendAt <= now);

      for (const rem of dueReminders) {
        firedIds.add(rem.id);
        const card = curIndex.byId.get(rem.cardId);
        const isLocked = curLocked.has(rem.vaultId);
        const label = isLocked
          ? 'Private reminder'
          : (card && card.type !== 'tag' ? displayTitle(card) : '') || rem.title || 'Reminder';
        const snooze = (mins: number) => {
          void setEntryReminder({
            cardId: rem.cardId,
            vaultId: rem.vaultId,
            remindAt: Date.now() + mins * 60_000,
            scope: rem.scope,
            title: rem.title,
          })
            .then(() => showToast(`Snoozed for ${mins >= 60 ? `${mins / 60}h` : `${mins}m`}`))
            .catch(() => showToast('Couldn’t snooze reminder'));
        };
        showToast(`Reminder: ${label}`, {
          sticky: true,
          actions: [
            {
              label: 'Open',
              run: () => void go(entryPath(rem.cardId)),
            },
            { label: 'Snooze 15m', run: () => snooze(15) },
            { label: 'Snooze 1h', run: () => snooze(60) },
            { label: 'Dismiss', run: () => undefined },
          ],
        });
        if (typeof Notification !== 'undefined' && Notification.permission === 'granted' && document.visibilityState !== 'visible') {
          try {
            const n = new Notification(label, {
              body: rem.scope === 'everyone' ? 'Shared reminder' : 'Reminder',
              tag: `erem:${rem.id}`,
              icon: '/pwa-192x192.png',
            });
            n.onclick = () => {
              window.focus();
              void go(entryPath(rem.cardId));
            };
          } catch {
            // Browser rejected foreground notification.
          }
        }
      }

      if (dueReminders.length || dueScheduled.length) {
        // Optimistically remove delivered items locally while asking the server to publish/claim immediately.
        const remSet = new Set(dueReminders.map((r) => r.id));
        const schedSet = new Set(dueScheduled.map((s) => s.id));
        state = {
          ...state,
          reminders: state.reminders.filter((r) => !remSet.has(r.id)),
          scheduled: state.scheduled.filter((s) => !schedSet.has(s.id)),
        };
        emit();
        void deliverDueEntryReminders()
          .then((res) => {
            if (res.published > 0) void syncEngine.sync();
          })
          .catch(() => undefined)
          .finally(() => {
            void refreshEntryReminders(curAcc);
          });
      } else {
        setTick((n) => n + 1);
      }
    }, delay);

    return () => window.clearTimeout(timer);
  }, [snap.reminders, snap.scheduled, tick]);
}
