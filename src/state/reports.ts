import { useSyncExternalStore } from 'react';
import type { NewReport, ReportKind, ReportsSummary } from '../domain/reports';
import { SyncAuthExpired, SyncHttpError, SyncOffline } from '../sync/engine';
import { fetchReportsSummary, sendReport } from '../sync/http';
import { trackEvent } from './telemetry';
import type { Shot } from '../ui/screenshots';

/** The report form asked for, from anywhere, with the picture of the screen it's about when it was asked for there. */
export interface Asked {
  kind: ReportKind;
  screen?: Promise<Shot | null>;
}
let asked: Asked | null = null;
const formListeners = new Set<() => void>();
export function askForReport(next: Asked | null) {
  // One form at a time: asked for again, it stays as it is.
  if (asked && next) return;
  asked = next;
  formListeners.forEach((l) => l());
}
export const useAskedReport = () =>
  useSyncExternalStore(
    (l) => (formListeners.add(l), () => void formListeners.delete(l)),
    () => asked,
  );

/** How many of this account's reports have something new: an answer, or a change in where it stands. */
const NONE: ReportsSummary = { unread: 0 };
const LOOK_EVERY = 5 * 60_000;
let summary = NONE;
let summaryOf: string | null = null;
let lookedAt = 0;
let lookingFor: string | null = null;
let requestSeq = 0;
const summaryListeners = new Set<() => void>();
export const useReportsSummary = () =>
  useSyncExternalStore(
    (l) => (summaryListeners.add(l), () => void summaryListeners.delete(l)),
    () => summary,
  );

const setSummary = (next: ReportsSummary) => {
  summary = next;
  summaryListeners.forEach((l) => l());
};

export async function lookForReports(accountId: string, now = false) {
  if (summaryOf !== accountId) {
    summaryOf = accountId;
    lookedAt = 0;
    setSummary(NONE);
  }
  if (!now && (lookingFor === accountId || Date.now() - lookedAt < LOOK_EVERY)) return;
  const seq = ++requestSeq;
  lookingFor = accountId;
  try {
    const next = await fetchReportsSummary().catch(() => null);
    if (next && seq === requestSeq && summaryOf === accountId) {
      lookedAt = Date.now();
      setSummary(next);
    }
  } finally {
    if (seq === requestSeq && lookingFor === accountId) lookingFor = null;
  }
}

/** Where reports wait on this device when they can't be sent, as a writer's account keeps its other things. */
interface Kept {
  getMeta(key: string): Promise<unknown>;
  setMeta(key: string, value: unknown): Promise<void>;
}
const OUTBOX = 'reportOutbox';
const waiting = async (kept: Kept) => ((await kept.getMeta(OUTBOX)) as NewReport[] | undefined) ?? [];

/** Trouble that passes: no connection, a session that ended, the server in trouble. Anything else it turned down. */
const passing = (err: unknown) => err instanceof SyncOffline || err instanceof SyncAuthExpired || (err instanceof SyncHttpError && err.status >= 500);

/** Sends a report, or keeps it to send later. Throws a sentence when the server turned it down. */
export async function sendOrKeep(kept: Kept, report: NewReport): Promise<'sent' | 'kept'> {
  try {
    await sendReport(report);
    trackEvent('report_submitted');
    return 'sent';
  } catch (err) {
    if (!passing(err)) throw err;
    await kept.setMeta(OUTBOX, [...(await waiting(kept)), report]);
    return 'kept';
  }
}

let sending = false;

/** Sends what's waiting. Gives how many went. One sent twice, by another tab, is kept once by the server. */
export async function sendWaiting(kept: Kept): Promise<number> {
  if (sending) return 0;
  sending = true;
  let sent = 0;
  try {
    for (const report of await waiting(kept)) {
      try {
        await sendReport(report);
        sent++;
      } catch (err) {
        if (passing(err) || (err instanceof SyncHttpError && err.status === 429)) break;
        // Turned down for good: asking again would only hold up the rest.
      }
      await kept.setMeta(OUTBOX, (await waiting(kept)).filter((r) => r.client_id !== report.client_id));
    }
  } finally {
    sending = false;
  }
  return sent;
}
