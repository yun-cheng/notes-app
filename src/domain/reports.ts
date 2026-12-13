/** Problems and suggestions people send from inside the app, as the server and every app know them. */

export type ReportKind = 'bug' | 'idea';
export type ReportStatus = 'open' | 'planned' | 'doing' | 'done' | 'closed';

export const REPORT_KINDS: Record<ReportKind, string> = { bug: 'Problem', idea: 'Suggestion' };
export const REPORT_STATUSES: Record<ReportStatus, string> = { open: 'New', planned: 'Planned', doing: 'In progress', done: 'Done', closed: 'Closed' };

/** What the person who sent it reads: "New" is the owner's word for it. */
export const statusForReporter = (status: ReportStatus) => (status === 'open' ? 'Received' : REPORT_STATUSES[status]);

export const isReportKind = (v: unknown): v is ReportKind => typeof v === 'string' && Object.hasOwn(REPORT_KINDS, v);
export const isReportStatus = (v: unknown): v is ReportStatus => typeof v === 'string' && Object.hasOwn(REPORT_STATUSES, v);
export const isResolved = (status: ReportStatus) => status === 'done' || status === 'closed';

export const REPORT_WORDS = 5000;
export const REPORT_SHOTS = 4;
/** A screenshot's longest side, and the most bytes it's sent as: a D1 value holds 2 MB, and it's kept as base64. */
export const SHOT_SIDE = 2000;
export const SHOT_BYTES = 700_000;
export const DETAILS_LENGTH = 40_000;

/** One thing that happened before a report: a page opened, a press, a request that failed, an error. `ago` in seconds. */
export interface TrailStep {
  ago: number;
  kind: 'page' | 'press' | 'request' | 'error';
  what: string;
}

/** About the app and device, never what's in the notes: rows by heading, and what happened just before. */
export interface ReportDetails {
  facts: Record<string, Record<string, string | number | boolean>>;
  trail: TrailStep[];
}

export interface NewShot {
  mime: string;
  width: number;
  height: number;
  /** Base64. */
  data: string;
}

export interface NewReport {
  client_id: string;
  kind: ReportKind;
  body: string;
  details: ReportDetails | null;
  platform: string;
  version: string;
  shots: NewShot[];
}

export interface ReportShot {
  id: string;
  width: number;
  height: number;
}

export interface ReportMessage {
  id: number;
  author: 'reporter' | 'owner' | 'note';
  app: string | null;
  body: string;
  created_at: number;
  shots: ReportShot[];
}

export interface Report {
  id: number;
  kind: ReportKind;
  body: string;
  status: ReportStatus;
  platform: string;
  version: string;
  created_at: number;
  updated_at: number;
  /** Something new for whoever is asking. */
  unread: boolean;
  from: { name: string; email: string };
  /** Sent by the account asking. */
  mine: boolean;
  shots: ReportShot[];
}

export interface FullReport extends Report {
  details: ReportDetails | null;
  messages: ReportMessage[];
}

/** How many of an account's reports have something new for it, plus whether this account is an app owner. */
export interface ReportsSummary {
  unread: number;
  owner?: boolean;
}

const ago = (s: number) => (s < 60 ? `${s}s` : s < 3600 ? `${Math.round(s / 60)}m` : `${Math.round(s / 360) / 10}h`);

/** The details as plain text: what the person sees they're sending, and what an AI app reads. */
export function detailsText(details: ReportDetails): string {
  const facts = Object.entries(details.facts).map(([heading, rows]) => [heading, ...Object.entries(rows).map(([k, v]) => `  ${k}: ${v}`)].join('\n'));
  const trail = details.trail.map((s) => `  ${ago(s.ago)} before, ${s.kind}: ${s.what.replace(/\n/g, '\n    ')}`);
  return [...facts, trail.length ? ['What happened before', ...trail].join('\n') : ''].filter(Boolean).join('\n\n');
}

/** The details as sent by an app, or null when they aren't in that shape or are too long. */
export function parseDetails(value: unknown): ReportDetails | null {
  const v = value as Partial<ReportDetails> | null;
  if (!v || typeof v !== 'object' || !v.facts || typeof v.facts !== 'object' || !Array.isArray(v.trail)) return null;
  const facts: ReportDetails['facts'] = {};
  for (const [heading, rows] of Object.entries(v.facts)) {
    if (!rows || typeof rows !== 'object') continue;
    facts[heading] = Object.fromEntries(Object.entries(rows).filter(([, x]) => ['string', 'number', 'boolean'].includes(typeof x)));
  }
  const trail = v.trail.filter(
    (s): s is TrailStep => !!s && typeof s === 'object' && typeof s.ago === 'number' && typeof s.what === 'string' && ['page', 'press', 'request', 'error'].includes(s.kind),
  );
  const out = { facts, trail: trail.map(({ ago, kind, what }) => ({ ago, kind, what })) };
  return JSON.stringify(out).length <= DETAILS_LENGTH ? out : null;
}
