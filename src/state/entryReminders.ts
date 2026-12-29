import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useNavigate } from 'react-router';
import { displayTitle } from '../domain/content';
import { effectiveExpiresAt } from '../domain/chatSettings';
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
const EMPTY_SNAPSHOT = { reminders: EMPTY_REMINDERS, scheduled: EMPTY_SCHEDULED, loaded: false } as const;
const NOOP_SUBSCRIBE = () => () => undefined;
const BACKOFF_MS = [5_000, 15_000, 45_000, 120_000];

let state: EntryRemindersState = { accountId: null, reminders: [], scheduled: [], loaded: false };
let generation = 0;
let inFlight: Promise<void> | null = null;
let inFlightAccount: string | null = null;
let clockOffsetMs = 0;

const byCard = new Map<string, EntryReminderItem[]>();
const listeners = new Set<() => void>();
const firedIds = new Set<string>();
const retryAfter = new Map<string, number>();
const retryAttempt = new Map<string, number>();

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

/** Vault IDs currently holding pending scheduled cards (used by AttachmentKeeper to skip trashing scheduled media). */
export function pendingScheduledVaultIds(): Set<string> {
  const ids = new Set<string>();
  for (const s of state.scheduled) ids.add(s.vaultId);
  return ids;
}

export function resetEntryReminders(accountId: string | null) {
  if (state.accountId === accountId) return;
  generation++;
  inFlight = null;
  inFlightAccount = null;
  clockOffsetMs = 0;
  firedIds.clear();
  retryAfter.clear();
  retryAttempt.clear();
  state = { accountId, reminders: [], scheduled: [], loaded: false };
  emit();
}

export async function refreshEntryReminders(expectedAccountId?: string): Promise<void> {
  const targetAccount = expectedAccountId ?? state.accountId;
  if (!targetAccount) return;
  if (inFlight && inFlightAccount === targetAccount) return inFlight;
  const myGen = generation;
  let req: Promise<void> | null = null;
  req = (async () => {
    try {
      const res = await fetchEntryReminders();
      if (myGen !== generation || state.accountId !== targetAccount) return;
      if (typeof res.serverNow === 'number' && Number.isFinite(res.serverNow)) {
        clockOffsetMs = res.serverNow - Date.now();
      }
      const nextReminders = [...res.reminders].sort((a, b) => a.remindAt - b.remindAt);
      const nextScheduled = [...res.scheduled].sort((a, b) => a.sendAt - b.sendAt);
      // Drop retry state for items that are no longer pending.
      const alive = new Set<string>();
      for (const r of nextReminders) alive.add(r.id);
      for (const s of nextScheduled) alive.add(s.id);
      for (const id of retryAfter.keys()) {
        if (!alive.has(id)) {
          retryAfter.delete(id);
          retryAttempt.delete(id);
        }
      }
      state = {
        accountId: targetAccount,
        reminders: nextReminders,
        scheduled: nextScheduled,
        loaded: true,
      };
      emit();
    } catch {
      // Offline or session expired: keep current snapshot.
    } finally {
      if (inFlight === req) {
        inFlight = null;
        inFlightAccount = null;
      }
    }
  })();
  inFlight = req;
  inFlightAccount = targetAccount;
  return req;
}

export async function setEntryReminder(input: {
  cardId: string;
  vaultId: string;
  remindAt: number;
  scope?: EntryReminderScope;
  title?: string;
}): Promise<EntryReminderItem> {
  const myGen = generation;
  const { reminder } = await createEntryReminder(input);
  if (myGen !== generation) return reminder;
  firedIds.delete(reminder.id);
  retryAfter.delete(reminder.id);
  retryAttempt.delete(reminder.id);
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
  const myGen = generation;
  const { reminder } = await updateEntryReminder(id, patch);
  if (myGen !== generation) return reminder;
  firedIds.delete(reminder.id);
  retryAfter.delete(reminder.id);
  retryAttempt.delete(reminder.id);
  // If scope toggled on the server, any colliding same-scope row on this card was removed; mirror that locally.
  const next = state.reminders
    .filter((r) => {
      if (r.id === id) return false;
      if (r.cardId !== reminder.cardId) return true;
      if (reminder.scope === 'everyone' && r.scope === 'everyone') return false;
      if (reminder.scope === 'me' && r.scope === 'me' && r.userId === reminder.userId) return false;
      return true;
    })
    .concat(reminder)
    .sort((a, b) => a.remindAt - b.remindAt);
  state = { ...state, reminders: next };
  emit();
  return reminder;
}

export async function deleteEntryReminder(id: string): Promise<void> {
  const myGen = generation;
  await removeEntryReminder(id);
  if (myGen !== generation) return;
  firedIds.delete(id);
  retryAfter.delete(id);
  retryAttempt.delete(id);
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
  const myGen = generation;
  const { scheduled } = await scheduleCard(input);
  if (myGen !== generation) return scheduled;
  retryAfter.delete(scheduled.id);
  retryAttempt.delete(scheduled.id);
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
  const myGen = generation;
  const { scheduled } = await updateScheduledCard(id, patch);
  if (myGen !== generation) return scheduled;
  retryAfter.delete(scheduled.id);
  retryAttempt.delete(scheduled.id);
  const next = state.scheduled.map((s) => (s.id === id ? scheduled : s)).sort((a, b) => a.sendAt - b.sendAt);
  state = { ...state, scheduled: next };
  emit();
  return scheduled;
}

export async function sendScheduledCardNow(id: string): Promise<string> {
  const myGen = generation;
  const res = await publishScheduledCardNow(id);
  if (myGen !== generation) return res.cardId;
  retryAfter.delete(id);
  retryAttempt.delete(id);
  state = { ...state, scheduled: state.scheduled.filter((s) => s.id !== id) };
  emit();
  return res.cardId;
}

export async function deleteScheduledCard(id: string): Promise<void> {
  const myGen = generation;
  await cancelScheduledCard(id);
  if (myGen !== generation) return;
  retryAfter.delete(id);
  retryAttempt.delete(id);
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

/** Count of upcoming reminders + scheduled messages in one space (for the FilterBar compact icon+count chip). */
export function useVaultScheduleCounts(vaultId: string | undefined): { reminders: number; scheduled: number; total: number } {
  const snap = useSyncExternalStore(vaultId ? subscribe : NOOP_SUBSCRIBE, () => (vaultId ? state : EMPTY_SNAPSHOT));
  if (!vaultId) return { reminders: 0, scheduled: 0, total: 0 };
  let reminders = 0;
  let scheduled = 0;
  for (const r of snap.reminders) if (r.vaultId === vaultId) reminders++;
  for (const s of snap.scheduled) if (s.vaultId === vaultId) scheduled++;
  return { reminders, scheduled, total: reminders + scheduled };
}

/** Full list of upcoming entry reminders and scheduled messages across all spaces. Pass `enabled = false` to skip subscribing. */
export function useEntryRemindersState(enabled = true): {
  reminders: readonly EntryReminderItem[];
  scheduled: readonly ScheduledCardItem[];
  loaded: boolean;
} {
  const snap = useSyncExternalStore(enabled ? subscribe : NOOP_SUBSCRIBE, () => (enabled ? state : EMPTY_SNAPSHOT));
  if (!enabled) return EMPTY_SNAPSHOT;
  return {
    reminders: snap.reminders.length ? snap.reminders : EMPTY_REMINDERS,
    scheduled: snap.scheduled.length ? snap.scheduled : EMPTY_SCHEDULED,
    loaded: snap.loaded,
  };
}

function scheduleBackoff(ids: string[], nowMs: number) {
  for (const id of ids) {
    const attempt = retryAttempt.get(id) ?? 0;
    const wait = BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length - 1)];
    retryAttempt.set(id, attempt + 1);
    retryAfter.set(id, nowMs + wait);
  }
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
  const vaults = useCardsSelect((v) => v.vaults);
  const latestRef = useRef({ index, locked, vaults, toast, navigate, engine, accountId });
  latestRef.current = { index, locked, vaults, toast, navigate, engine, accountId };

  // Initial load + refresh on live wake (non-seq changes) / throttled focus / online.
  useEffect(() => {
    resetEntryReminders(accountId);
    let lastRefreshAt = Date.now();
    void refreshEntryReminders(accountId);
    const onOnline = () => {
      lastRefreshAt = Date.now();
      void refreshEntryReminders(accountId);
    };
    const onWake = (ev: Event) => {
      const detail = (ev as CustomEvent<{ accountId?: string }>).detail;
      if (detail?.accountId && detail.accountId !== accountId) return;
      lastRefreshAt = Date.now();
      void refreshEntryReminders(accountId);
    };
    const onVis = () => {
      if (document.visibilityState === 'visible' && Date.now() - lastRefreshAt >= 30_000) {
        lastRefreshAt = Date.now();
        void refreshEntryReminders(accountId);
      }
    };
    window.addEventListener('notes:live-wake', onWake);
    window.addEventListener('online', onOnline);
    document.addEventListener('visibilitychange', onVis);
    return () => {
      window.removeEventListener('notes:live-wake', onWake);
      window.removeEventListener('online', onOnline);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, [accountId]);

  // Immediately prune reminders whose cards were trashed locally so stale badges/toasts never linger.
  useEffect(() => {
    if (!snap.reminders.length) return;
    const hasDeleted = snap.reminders.some((r) => index.byId.get(r.cardId)?.deleted);
    if (!hasDeleted) return;
    state = {
      ...state,
      reminders: state.reminders.filter((r) => !index.byId.get(r.cardId)?.deleted),
    };
    emit();
  }, [index, snap.reminders]);

  // Exact-minute timer for the earliest upcoming reminder or scheduled card (clock-skew & backoff safe).
  useEffect(() => {
    const isSuppressed = (
      r: EntryReminderItem,
      idx: typeof index,
      byVault: ReadonlyMap<string, (typeof vaults)[number]>,
      nowSrv: number,
    ): boolean => {
      const card = idx.byId.get(r.cardId);
      if (!card) return false;
      if (card.deleted || (card.type !== 'tag' && card.viewOnce)) return true;
      const exp = effectiveExpiresAt(card, byVault.get(r.vaultId)?.chat);
      return exp !== null && exp <= nowSrv;
    };

    const hiddenLockedVaults = new Set(vaults.filter((v) => v.hidden && locked.has(v.id)).map((v) => v.id));
    const vaultByIdInit = new Map(vaults.map((v) => [v.id, v]));
    const localNow = Date.now();
    const nowServerInit = localNow + clockOffsetMs;
    const wakeTimes: number[] = [];
    for (const r of snap.reminders) {
      if (firedIds.has(r.id) || hiddenLockedVaults.has(r.vaultId) || isSuppressed(r, index, vaultByIdInit, nowServerInit)) continue;
      // Convert server target timestamp into local clock target, respecting any retry backoff.
      const targetLocal = r.remindAt - clockOffsetMs;
      const waitUntil = retryAfter.get(r.id) ?? 0;
      wakeTimes.push(Math.max(targetLocal, waitUntil));
    }
    for (const s of snap.scheduled) {
      const targetLocal = s.sendAt - clockOffsetMs;
      const waitUntil = retryAfter.get(s.id) ?? 0;
      wakeTimes.push(Math.max(targetLocal, waitUntil));
    }
    if (!wakeTimes.length) return;

    const earliest = Math.min(...wakeTimes);
    // Cap timeout at 1 hour so browser 32-bit setTimeout limits or sleep/wake never drift.
    const delay = Math.max(0, Math.min(earliest - localNow, 60 * 60_000));
    const timer = window.setTimeout(() => {
      const nowLocal = Date.now();
      const nowServer = nowLocal + clockOffsetMs;
      const { index: curIndex, locked: curLocked, vaults: curVaults, toast: showToast, navigate: go, engine: syncEngine, accountId: curAcc } = latestRef.current;
      const curHiddenLocked = new Set(curVaults.filter((v) => v.hidden && curLocked.has(v.id)).map((v) => v.id));

      const vaultById = new Map(curVaults.map((v) => [v.id, v]));
      const dueReminders = state.reminders.filter((r) => {
        if (firedIds.has(r.id) || curHiddenLocked.has(r.vaultId)) return false;
        const waitUntil = retryAfter.get(r.id) ?? 0;
        if (r.remindAt > nowServer || nowLocal < waitUntil) return false;
        if (isSuppressed(r, curIndex, vaultById, nowServer)) {
          firedIds.add(r.id);
          return false;
        }
        return true;
      });
      const dueScheduled = state.scheduled.filter((s) => {
        const waitUntil = retryAfter.get(s.id) ?? 0;
        return s.sendAt <= nowServer && nowLocal >= waitUntil;
      });

      const labelOf = (rem: EntryReminderItem) => {
        const card = curIndex.byId.get(rem.cardId);
        const vault = vaultById.get(rem.vaultId);
        // Of a private space even while it's open: the message stays on screen, past the space locking again.
        const isPrivate = curLocked.has(rem.vaultId) || !vault || vault.lock === 'pin' || !!vault.encryption;
        return isPrivate
          ? 'Private reminder'
          : (card && card.type !== 'tag' ? displayTitle(card) : '') || rem.title || 'Reminder';
      };

      const snoozeOne = (rem: EntryReminderItem, mins: number) => {
        // Snoozing a foreground toast always creates a personal reminder (`scope: 'me'`) so viewers never hit 403
        // and editors don't unexpectedly reschedule everyone else's reminder.
        void setEntryReminder({
          cardId: rem.cardId,
          vaultId: rem.vaultId,
          remindAt: Date.now() + clockOffsetMs + mins * 60_000,
          scope: 'me',
          title: rem.title,
        })
          .then(() => showToast(`Snoozed for ${mins >= 60 ? `${mins / 60}h` : `${mins}m`}`))
          .catch(() => showToast('Couldn’t snooze reminder'));
      };

      for (const rem of dueReminders) {
        firedIds.add(rem.id);
        if (typeof Notification !== 'undefined' && Notification.permission === 'granted' && document.visibilityState !== 'visible') {
          try {
            const label = labelOf(rem);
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

      if (dueReminders.length === 1) {
        const rem = dueReminders[0];
        showToast(`Reminder: ${labelOf(rem)}`, {
          sticky: true,
          actions: [
            { label: 'Open', run: () => void go(entryPath(rem.cardId)) },
            { label: 'Snooze 15m', run: () => snoozeOne(rem, 15) },
            { label: 'Snooze 1h', run: () => snoozeOne(rem, 60) },
            { label: 'Dismiss', run: () => undefined },
          ],
        });
      } else if (dueReminders.length > 1) {
        const first = dueReminders[0];
        const rest = dueReminders.length - 1;
        showToast(`${dueReminders.length} reminders due: ${labelOf(first)} (+${rest} more)`, {
          sticky: true,
          actions: [
            { label: 'View all', run: () => void go('/reminders') },
            {
              label: 'Snooze all 15m',
              run: () => {
                const targetAt = Date.now() + clockOffsetMs + 15 * 60_000;
                void Promise.allSettled(
                  dueReminders.map((r) =>
                    setEntryReminder({ cardId: r.cardId, vaultId: r.vaultId, remindAt: targetAt, scope: 'me', title: r.title }),
                  ),
                ).then(() => showToast(`Snoozed ${dueReminders.length} reminders for 15m`));
              },
            },
            { label: 'Dismiss', run: () => undefined },
          ],
        });
      }

      if (dueReminders.length || dueScheduled.length) {
        const myGen = generation;
        const dueIds = [...dueReminders.map((r) => r.id), ...dueScheduled.map((s) => s.id)];
        // Optimistically remove due reminders locally (toasts already shown); keep scheduled items until confirmed or backed off.
        if (dueReminders.length) {
          const remSet = new Set(dueReminders.map((r) => r.id));
          state = {
            ...state,
            reminders: state.reminders.filter((r) => !remSet.has(r.id)),
          };
          emit();
        }
        void deliverDueEntryReminders()
          .then((res) => {
            if (myGen !== generation) return;
            if (res.published > 0) void syncEngine.sync();
            // If server didn't publish/claim (clock skew or slow mode), back off instead of spinning at 0ms.
            if (res.published === 0 && dueScheduled.length > 0) {
              scheduleBackoff(
                dueScheduled.map((s) => s.id),
                Date.now(),
              );
            }
          })
          .catch(() => {
            if (myGen !== generation) return;
            scheduleBackoff(dueIds, Date.now());
          })
          .finally(() => {
            if (myGen !== generation) return;
            void refreshEntryReminders(curAcc).then(() => setTick((n) => n + 1));
          });
      } else {
        setTick((n) => n + 1);
      }
    }, delay);

    return () => window.clearTimeout(timer);
  }, [snap.reminders, snap.scheduled, vaults, locked, index, tick]);
}
