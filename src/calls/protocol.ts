import type { CallKind } from '../domain/calls';

/** Server-side call session state. */
export type CallSessionState = 'ringing' | 'active' | 'ended';
export type CallMode = 'direct' | 'group';
export type CallEndReason = 'ended' | 'missed' | 'declined' | 'cancelled';
export type CallSignalKind = 'offer' | 'answer' | 'ice' | 'bye' | 'caption' | 'control';
export type ParticipantState = 'waiting' | 'joined' | 'declined' | 'left';

/** Payload delivered inside a `kind: 'control'` call signal (e.g. host remote mute or waiting-room denial). */
export interface CallControlPayload {
  action: 'mute' | 'denied';
  by?: string;
}

/** Payload broadcast inside a `kind: 'caption'` call signal. */
export interface CallCaptionPayload {
  id: string;
  text: string;
  lang?: string | null;
  final: boolean;
  at: number;
}

export interface CallTranscribeResponse {
  text: string;
  language: string | null;
}

export interface CallTranslateResponse {
  text: string;
  from: string;
  to: string;
  unchanged: boolean;
}

export interface CallSummaryResponse {
  summary: string;
  keyPoints: string[];
  actionItems: string[];
}

export interface CallParticipant {
  userId: string;
  peerId: string;
  name: string;
  picture?: string;
  isGuest?: boolean;
  state: ParticipantState;
  muted: boolean;
  deafened?: boolean;
  video: boolean;
  screen: boolean;
  joinedAt: number;
  lastSeen: number;
}

export interface CallSession {
  id: string;
  vaultId: string;
  vaultName: string;
  kind: CallKind;
  mode: CallMode;
  /** True for Discord-style drop-in voice rooms (starts active immediately, never rings). */
  dropIn?: boolean;
  /** Optional display name for a drop-in voice room (e.g. "Lounge", "Standup"). */
  roomName?: string;
  createdBy: string;
  creatorName: string;
  creatorPicture?: string;
  state: CallSessionState;
  createdAt: number;
  answeredAt?: number;
  endedAt?: number;
  endReason?: CallEndReason;
  /** Unguessable guest invite token when invite-to-call is enabled for this call. */
  inviteToken?: string;
  /** When true, no new participants or guests may join while existing participants stay connected. */
  locked?: boolean;
  /** When true, guests joining via `/call/:token` enter `state: 'waiting'` until admitted by a host or co-host. */
  waitingRoom?: boolean;
  /** Signed-in user IDs granted co-host moderation permissions by the host. */
  coHosts?: string[];
  participants: CallParticipant[];
}

/** Sanitized call view returned to unauthenticated guests on `/call/:token` (omits vault/user IDs). */
export interface PublicCallParticipant {
  peerId: string;
  name: string;
  picture?: string;
  isGuest: boolean;
  state: ParticipantState;
  muted: boolean;
  deafened?: boolean;
  video: boolean;
  screen: boolean;
  joinedAt: number;
}

export interface PublicCallSession {
  id: string;
  kind: CallKind;
  mode: CallMode;
  dropIn?: boolean;
  roomName?: string;
  hostName: string;
  hostPicture?: string;
  state: CallSessionState;
  createdAt: number;
  answeredAt?: number;
  endedAt?: number;
  endReason?: CallEndReason;
  locked?: boolean;
  waitingRoom?: boolean;
  /** Number of currently joined participants (always accurate even when `participants` is redacted while waiting). */
  joinedCount?: number;
  participants: PublicCallParticipant[];
}

export interface CallSignalEvent {
  id: number;
  callId: string;
  fromPeer: string;
  fromUser: string;
  toPeer?: string;
  kind: CallSignalKind;
  payload: unknown;
  createdAt: number;
}

export interface IceServerEntry {
  urls: string | string[];
  username?: string;
  credential?: string;
}
