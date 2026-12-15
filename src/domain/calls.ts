/**
 * Structured call records & verification helpers (since 2026-12-12):
 * Shared by live WebRTC voice/video/group calls in `notes-app` AND imported Telegram calls (`telegramImport.ts`),
 * stored directly inside the card payload (`NoteCard.call`) so call history syncs offline and stays end-to-end
 * encrypted inside E2EE spaces with zero extra server schema for history.
 */

export type CallKind = 'voice' | 'video';

export type CallOutcome = 'answered' | 'missed' | 'declined' | 'cancelled' | 'busy' | 'started';

export interface CallInfo {
  /** Voice or video call. */
  kind: CallKind;
  /** True for group calls in spaces with >2 members. */
  group?: boolean;
  /** Final outcome of the call. */
  outcome: CallOutcome;
  /** Duration in seconds when answered (omitted or 0 when unanswered). */
  duration?: number;
  /** Server call ID for live calls started in `notes-app` (prevents duplicate call log cards). */
  callId?: string;
  /** Display names of participants who joined (optional, useful for group calls). */
  participants?: string[];
}

const OUTCOMES: readonly CallOutcome[] = ['answered', 'missed', 'declined', 'cancelled', 'busy', 'started'];

/** Validates and normalizes an unknown `call` payload field, returning null if malformed. */
export function normalizeCallInfo(raw: unknown): CallInfo | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const kind: CallKind = r.kind === 'video' ? 'video' : 'voice';
  const outcome = typeof r.outcome === 'string' && (OUTCOMES as readonly string[]).includes(r.outcome) ? (r.outcome as CallOutcome) : null;
  if (!outcome) return null;
  const duration = typeof r.duration === 'number' && Number.isFinite(r.duration) && r.duration > 0 ? Math.round(r.duration) : undefined;
  const callId = typeof r.callId === 'string' && r.callId.trim() ? r.callId.trim() : undefined;
  const participants = Array.isArray(r.participants)
    ? r.participants.filter((p): p is string => typeof p === 'string' && p.trim().length > 0).map((p) => p.trim()).slice(0, 20)
    : undefined;
  return {
    kind,
    ...(r.group === true ? { group: true } : {}),
    outcome,
    ...(duration !== undefined ? { duration } : {}),
    ...(callId ? { callId } : {}),
    ...(participants?.length ? { participants } : {}),
  };
}

/** Deterministic card ID for a live call's history record so multiple participants never create duplicate cards. */
export const callCardId = (callId: string): string => `call-${callId}`;

/** Human-readable call duration: "42 s", "3 min 15 s", "1 h 4 min". */
export function formatCallDuration(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s} s`;
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  if (h > 0) return m > 0 ? `${h} h ${m} min` : `${h} h`;
  return rem > 0 ? `${m} min ${rem} s` : `${m} min`;
}

/** Timer format shown inside an active call overlay: "00:42", "1:04:09". */
export function formatCallTimer(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const two = (n: number) => String(n).padStart(2, '0');
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  return h > 0 ? `${h}:${two(m)}:${two(sec)}` : `${two(m)}:${two(sec)}`;
}

/**
 * Presentation copy for a structured call card relative to the current viewer (`outgoing`: true if the viewer started
 * the call). Used by `CallBubble` and `displayTitle`.
 */
export function callPresentation(
  call: CallInfo,
  outgoing: boolean,
  callerName?: string,
): { title: string; subtitle: string; missed: boolean } {
  const kindWord = call.kind === 'video' ? 'video call' : 'voice call';
  if (call.group) {
    const title = call.kind === 'video' ? 'Group video call' : 'Group voice call';
    const parts: string[] = [];
    if (call.duration) parts.push(formatCallDuration(call.duration));
    if (call.participants && call.participants.length > 1) parts.push(`${call.participants.length} people`);
    if (!parts.length && callerName) parts.push(`Started by ${outgoing ? 'you' : callerName}`);
    return { title, subtitle: parts.join(' · '), missed: false };
  }

  const missed = !outgoing && (call.outcome === 'missed' || call.outcome === 'cancelled');
  if (call.outcome === 'missed') {
    return {
      title: outgoing ? `Unanswered ${kindWord}` : `Missed ${kindWord}`,
      subtitle: outgoing ? 'No answer' : 'Tap to call back',
      missed: !outgoing,
    };
  }
  if (call.outcome === 'declined' || call.outcome === 'busy') {
    return {
      title: outgoing ? `Declined ${kindWord}` : `Declined ${kindWord}`,
      subtitle: call.outcome === 'busy' ? 'Busy' : 'Declined',
      missed: false,
    };
  }
  if (call.outcome === 'cancelled') {
    return {
      title: outgoing ? `Cancelled ${kindWord}` : `Missed ${kindWord}`,
      subtitle: outgoing ? 'Cancelled' : 'Tap to call back',
      missed,
    };
  }
  const title = outgoing ? `Outgoing ${kindWord}` : `Incoming ${kindWord}`;
  const subtitle = call.duration ? formatCallDuration(call.duration) : 'Connected';
  return { title, subtitle, missed: false };
}

/** 64 distinct, visually unmistakable emojis for 4-emoji DTLS-SRTP call verification (24 bits of visual entropy). */
const SAFETY_EMOJIS = [
  '🐶', '🐱', '🦊', '🐻', '🐼', '🦁', '🐸', '🐵',
  '🦉', '🦆', '🐧', '🐢', '🐙', '🦋', '🐝', '🐞',
  '🌸', '🌻', '🌲', '🌵', '🍀', '🍎', '🍋', '🍉',
  '🍓', '🥑', '🍕', '🍩', '☕', '🍵', '⚽', '🏀',
  '🎸', '🎺', '🎨', '🎯', '🚀', '✈️', '⛵', '🚲',
  '🚂', '🏠', '🏰', '⛺', '🌋', '🌙', '⭐', '☀️',
  '🌈', '❄️', '🔥', '💧', '💎', '🔑', '🔔', '🎁',
  '🎈', '📚', '✏️', '🧭', '⚓', '🧩', '🎲', '👑',
] as const;

/**
 * Derives 4 deterministic verification emojis from two WebRTC DTLS certificate fingerprints (order-independent),
 * so both ends of a 1-on-1 call see the exact same 4 emojis to confirm end-to-end DTLS-SRTP integrity.
 */
export async function deriveCallSafetyEmojis(fingerprintA: string, fingerprintB: string): Promise<string[]> {
  const pair = [fingerprintA.trim().toLowerCase(), fingerprintB.trim().toLowerCase()].sort().join('|');
  const bytes = new TextEncoder().encode(pair);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return [
    SAFETY_EMOJIS[digest[0] & 63],
    SAFETY_EMOJIS[digest[1] & 63],
    SAFETY_EMOJIS[digest[2] & 63],
    SAFETY_EMOJIS[digest[3] & 63],
  ];
}

/** Extracts the `a=fingerprint:` value from an SDP string, or null if absent. */
export function extractSdpFingerprint(sdp: string | undefined | null): string | null {
  if (!sdp) return null;
  const match = /^a=fingerprint:([^\r\n]+)/m.exec(sdp);
  return match ? match[1].trim() : null;
}

/** What decides whether a space offers its drop-in voice room. */
export interface VoiceRoomVisibility {
  shared: boolean;
  meetingsOn: boolean;
  hasActiveRoom: boolean;
  inThisRoom: boolean;
}

/** Drop-in voice rooms can only be started in shared spaces with Meetings enabled, while active/joined rooms always stay reachable. */
export function canShowVoiceRoom({ shared, meetingsOn, hasActiveRoom, inThisRoom }: VoiceRoomVisibility): boolean {
  return (shared && meetingsOn) || hasActiveRoom || inThisRoom;
}
