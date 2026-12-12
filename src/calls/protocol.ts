import type { CallKind } from '../domain/calls';

/** Server-side call session state. */
export type CallSessionState = 'ringing' | 'active' | 'ended';
export type CallMode = 'direct' | 'group';
export type CallEndReason = 'ended' | 'missed' | 'declined' | 'cancelled';
export type CallSignalKind = 'offer' | 'answer' | 'ice' | 'bye';
export type ParticipantState = 'joined' | 'declined' | 'left';

export interface CallParticipant {
  userId: string;
  peerId: string;
  name: string;
  picture?: string;
  state: ParticipantState;
  muted: boolean;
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
  createdBy: string;
  creatorName: string;
  creatorPicture?: string;
  state: CallSessionState;
  createdAt: number;
  answeredAt?: number;
  endedAt?: number;
  endReason?: CallEndReason;
  participants: CallParticipant[];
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
