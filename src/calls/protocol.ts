import type { CallKind } from '../domain/calls';

/** Server-side call session state. */
export type CallSessionState = 'ringing' | 'active' | 'ended';
export type CallMode = 'direct' | 'group';
export type CallEndReason = 'ended' | 'missed' | 'declined' | 'cancelled';
export type CallSignalKind = 'offer' | 'answer' | 'ice' | 'bye' | 'caption';
export type ParticipantState = 'joined' | 'declined' | 'left';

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
