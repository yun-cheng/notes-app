import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  admitWaitingGuest,
  CallEventStream,
  callInviteUrl,
  callTranscribeStreamUrl,
  createCallInvite,
  declineCallSession,
  denyWaitingGuest,
  fetchActiveCalls,
  fetchIceServers,
  joinCallSession,
  kickCallParticipant,
  leaveCallSession,
  muteCallParticipant,
  postCallSignal,
  revokeCallInvite,
  setCallCoHost,
  startCallSession,
  isFatalCallStatus,
  summarizeCallTranscript,
  transcribeCallChunk,
  translateCallCaption,
  updateCallMediaState,
  updateCallSettings,
} from '../calls/api';
import type { CallCaptionEntry, CallCaptionsEngine } from '../calls/captions';
import type { CallControlPayload, CallParticipant, CallSession } from '../calls/protocol';
import { playCallCue } from '../calls/sounds';
import type { CallEngine, CallMediaSnapshot, CallRingtone, InitMediaOptions } from '../calls/webrtc';
import { canWriteIn } from '../domain/access';
import { callCardId, callPresentation, type CallInfo, type CallKind, type CallOutcome } from '../domain/calls';
import type { JSONNode } from '../domain/types';
import { useCardsSelect, useServices } from './CardsContext';
import { trackEvent } from './telemetry';

const HEARTBEAT_MS = 12_000;
const ACTIVE_POLL_MS = 15_000;
const PEER_VOLUMES_PREFIX = 'notes.call.peerVolumes';
const peerVolumesKey = (accountId: string) => `${PEER_VOLUMES_PREFIX}:${accountId}`;
const activeCallLeavers = new Map<string, () => Promise<void>>();

/** Cleanly leaves any active/ringing call for `accountId` BEFORE session logout revokes the cookie. */
export async function leaveActiveCallsBeforeSignOut(accountId: string): Promise<void> {
  const fn = activeCallLeavers.get(accountId);
  if (!fn) return;
  await fn().catch(() => undefined);
}

/** Removes per-account call preferences from localStorage (called on sign-out/account deletion). */
export function clearCallAccountStorage(accountId: string): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.removeItem(peerVolumesKey(accountId));
    localStorage.removeItem(PEER_VOLUMES_PREFIX);
  } catch {
    // Ignore storage errors.
  }
}
const PTT_KEY_STORAGE = 'notes.call.pttKey';
const CAPTION_TRANSLATE_KEY = 'notes.call.captionTranslateTo';
const CAPTION_SPOKEN_KEY = 'notes.call.captionSpokenLang';
const CAPTION_SHOW_ORIG_KEY = 'notes.call.captionShowOriginal';
const PTT_RELEASE_TAIL_MS = 150;

function loadStorageString(key: string, fallback = ''): string {
  try {
    return (typeof localStorage !== 'undefined' && localStorage.getItem(key)) || fallback;
  } catch {
    return fallback;
  }
}

function loadStorageBool(key: string, fallback: boolean): boolean {
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(key) : null;
    if (raw === 'true') return true;
    if (raw === 'false') return false;
    return fallback;
  } catch {
    return fallback;
  }
}

function loadPeerVolumes(accountId: string): Record<string, number> {
  try {
    const raw =
      typeof localStorage !== 'undefined'
        ? localStorage.getItem(peerVolumesKey(accountId)) ?? localStorage.getItem(PEER_VOLUMES_PREFIX)
        : null;
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 2) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

function loadPttKey(): string {
  try {
    return (typeof localStorage !== 'undefined' && localStorage.getItem(PTT_KEY_STORAGE)) || 'Space';
  } catch {
    return 'Space';
  }
}

const EMPTY_MEDIA: CallMediaSnapshot = {
  localStream: null,
  remoteStreams: new Map(),
  connectionStates: new Map(),
  speakingPeers: new Set(),
  localAudioLevel: 0,
  quality: null,
  rttMs: null,
  muted: false,
  noiseSuppression: true,
  video: false,
  screen: false,
  hasMic: false,
  hasCamera: false,
  safetyEmojis: null,
  devices: { audioInputs: [], videoInputs: [], audioOutputs: [] },
  selectedAudioIn: '',
  selectedVideoIn: '',
  selectedAudioOut: '',
  reconnecting: false,
  notice: null,
};

function makePeerId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `p-${crypto.randomUUID().slice(0, 12)}`;
  }
  return `p-${Math.random().toString(36).slice(2, 12)}`;
}

export const CALL_REACTION_EMOJIS = ['👍', '❤️', '👏', '😂', '🎉', '😮'] as const;

export interface CallReactionBurst {
  id: string;
  peerId: string;
  speaker: string;
  emoji: string;
  at: number;
}

export type GreenRoomTarget =
  | {
      mode: 'start';
      vaultId: string;
      vaultName: string;
      kind: CallKind;
      invite?: boolean;
      postInviteToChat?: boolean;
      dropIn?: boolean;
      roomName?: string;
    }
  | {
      mode: 'join';
      call: CallSession;
      initialVideo: boolean;
    };

export interface GreenRoomConfirmOptions extends InitMediaOptions {
  video: boolean;
  muted: boolean;
  waitingRoom?: boolean;
}

export interface CallContextValue {
  /** All currently ringing or active calls in spaces this account belongs to. */
  activeCalls: readonly CallSession[];
  /** Ringing incoming call that this user hasn't joined or declined yet. */
  incomingCall: CallSession | null;
  /** The call this tab is currently participating in (ringing outgoing or active). */
  currentCall: CallSession | null;
  /** This tab's peer ID inside `currentCall`. */
  peerId: string;
  /** Live WebRTC media & peer state for `currentCall`. */
  media: CallMediaSnapshot;
  /** Whether the active call overlay is collapsed to a floating PiP bar. */
  minimized: boolean;
  /** Whether the call overlay is docked side-by-side so the Space chat stays interactive. */
  docked: boolean;
  /** Discord-style deafen: mutes local mic and silences all remote participants. */
  deafened: boolean;
  /** Push-to-Talk mode (auto-mutes mic until `pttKey` is held). */
  pttEnabled: boolean;
  /** True while the user is actively holding `pttKey` to speak. */
  pttActive: boolean;
  /** KeyboardEvent.code bound to Push-to-Talk (default `'Space'`). */
  pttKey: string;
  /** Per-participant volume multipliers (0.0 to 2.0) keyed by `userId`. */
  peerVolumes: Readonly<Record<string, number>>;
  /** Whether live captions (CC) are currently active for this tab. */
  captionsEnabled: boolean;
  /** Target translation language code (`""` = off / original only). */
  captionTranslateTo: string;
  /** Optional spoken language hint for Web Speech API (`""` = auto). */
  captionSpokenLang: string;
  /** Show subtle original text below translated captions. */
  captionShowOriginal: boolean;
  /** Rolling live captions + full in-call transcript. */
  captions: readonly CallCaptionEntry[];
  /** Optional status notice from captions (e.g., encrypted space AI notice). */
  captionNotice: string | null;
  /** Busy flag while saving transcript / AI summary to Space. */
  savingTranscript: boolean;
  /** Transient floating emoji reactions rising across the call stage. */
  reactions: readonly CallReactionBurst[];
  /** Map of `peerId -> raisedAtMs` for participants with a raised hand. */
  raisedHands: Readonly<Record<string, number>>;
  /** Whether the local participant currently has their hand raised. */
  isHandRaised: boolean;
  /** Busy flag while initiating/joining a call. */
  busy: boolean;
  /** Transient error message (e.g., network failure starting a call). */
  error: string | null;
  /** Active invite URL if invite-to-call is enabled on `currentCall`. */
  inviteLink: string | null;
  /** True when the signed-in user started `currentCall` (enables host-only co-host management). */
  isHost: boolean;
  /** True when the signed-in user is the host OR a promoted co-host (enables room lock, waiting room, mute, kick). */
  isModerator: boolean;
  /** Guests currently knocking in the waiting room awaiting moderator approval. */
  waitingParticipants: readonly CallParticipant[];
  /** Non-null when the Pre-Call Green Room modal is open before starting or joining a call. */
  greenRoom: GreenRoomTarget | null;
  /** Transient banner message (e.g. "Muted by Host"). */
  callNotice: string | null;
  setMinimized: (next: boolean) => void;
  setDocked: (next: boolean) => void;
  dismissError: () => void;
  openGreenRoom: (target: GreenRoomTarget) => void;
  closeGreenRoom: () => void;
  confirmGreenRoom: (prefs: GreenRoomConfirmOptions) => Promise<void>;
  startCall: (
    vaultId: string,
    kind: CallKind,
    opts?: {
      invite?: boolean;
      postInviteToChat?: boolean;
      dropIn?: boolean;
      roomName?: string;
      waitingRoom?: boolean;
      media?: InitMediaOptions;
    },
  ) => Promise<void>;
  startVoiceRoom: (vaultId: string, roomName?: string) => Promise<void>;
  copyInviteLink: () => Promise<string | null>;
  revokeInviteLink: () => Promise<void>;
  setRoomLocked: (locked: boolean) => Promise<void>;
  setWaitingRoom: (enabled: boolean) => Promise<void>;
  admitGuest: (peerId: string) => Promise<void>;
  admitAllGuests: () => Promise<void>;
  denyGuest: (peerId: string) => Promise<void>;
  muteParticipant: (peerId: string) => Promise<void>;
  muteAllParticipants: () => Promise<void>;
  setCoHost: (userId: string, coHost: boolean) => Promise<void>;
  kickParticipant: (peerId: string) => Promise<void>;
  reconnectCall: () => Promise<void>;
  joinCall: (callId: string, withVideo: boolean, mediaOpts?: InitMediaOptions) => Promise<void>;
  declineCall: (callId: string) => Promise<void>;
  leaveCall: () => Promise<void>;
  toggleMute: () => Promise<void>;
  toggleDeafen: () => Promise<void>;
  toggleVideo: () => Promise<void>;
  toggleScreenShare: () => Promise<void>;
  switchCamera: () => Promise<void>;
  selectDevice: (kind: 'audioinput' | 'videoinput' | 'audiooutput', deviceId: string) => Promise<void>;
  setNoiseSuppression: (enabled: boolean) => Promise<void>;
  setPeerVolume: (userId: string, volume: number) => void;
  setPttEnabled: (enabled: boolean) => void;
  setPttKey: (code: string) => void;
  toggleCaptions: () => void;
  setCaptionTranslateTo: (lang: string) => void;
  setCaptionSpokenLang: (lang: string) => void;
  setCaptionShowOriginal: (show: boolean) => void;
  saveTranscriptToSpace: (withAiSummary: boolean) => Promise<boolean>;
  sendReaction: (emoji: string) => void;
  toggleRaiseHand: () => void;
  /** Active/ringing call in a given space, if any. */
  activeCallForVault: (vaultId: string) => CallSession | null;
  /** All active calls and drop-in voice rooms in a given space. */
  activeCallsForVault: (vaultId: string) => CallSession[];
}

const CallContext = createContext<CallContextValue | null>(null);

function buildCallInfo(session: CallSession): CallInfo {
  const seen = new Map<string, string>();
  for (const p of session.participants) {
    if ((p.state === 'joined' || p.state === 'left') && !seen.has(p.userId)) {
      seen.set(p.userId, p.name);
    }
  }
  const participantNames = [...seen.values()];
  let outcome: CallOutcome;
  let duration: number | undefined;
  if (session.answeredAt != null) {
    outcome = 'answered';
    const ended = session.endedAt ?? Date.now();
    duration = Math.max(1, Math.round((ended - session.answeredAt) / 1000));
  } else if (session.endReason === 'declined') {
    outcome = 'declined';
  } else if (session.endReason === 'missed') {
    outcome = 'missed';
  } else {
    outcome = 'cancelled';
  }
  return {
    callId: session.id,
    kind: session.kind,
    outcome,
    ...(duration !== undefined ? { duration } : {}),
    ...(session.mode === 'group' ? { group: true } : {}),
    ...(participantNames.length > 1 ? { participants: participantNames } : {}),
  };
}

export function CallProvider({ children }: { children: ReactNode }) {
  const services = useServices();
  const { accountId, repo, engine: syncEngine, latest } = services;
  const hasSharedSpaces = useCardsSelect((c) => c.vaults.some((v) => (v.members ?? 1) > 1 && !v.withheld));
  const vaults = useCardsSelect((c) => c.vaults);
  const locked = useCardsSelect((c) => c.locked);

  const [activeCalls, setActiveCalls] = useState<CallSession[]>([]);
  const [currentCall, setCurrentCall] = useState<CallSession | null>(null);
  const [media, setMedia] = useState<CallMediaSnapshot>(EMPTY_MEDIA);
  const [minimized, setMinimized] = useState(false);
  const [docked, setDocked] = useState(false);
  const [deafened, setDeafened] = useState(false);
  const [pttEnabled, setPttEnabledState] = useState(false);
  const [pttActive, setPttActive] = useState(false);
  const [pttKey, setPttKeyState] = useState<string>(loadPttKey);
  const [peerVolumes, setPeerVolumes] = useState<Record<string, number>>(() => loadPeerVolumes(accountId));
  useEffect(() => {
    setPeerVolumes(loadPeerVolumes(accountId));
  }, [accountId]);
  const [captionsEnabled, setCaptionsEnabled] = useState(false);
  const [captionTranslateTo, setCaptionTranslateToState] = useState<string>(() => loadStorageString(CAPTION_TRANSLATE_KEY));
  const [captionSpokenLang, setCaptionSpokenLangState] = useState<string>(() => loadStorageString(CAPTION_SPOKEN_KEY));
  const [captionShowOriginal, setCaptionShowOriginalState] = useState<boolean>(() => loadStorageBool(CAPTION_SHOW_ORIG_KEY, true));
  const [captions, setCaptions] = useState<CallCaptionEntry[]>([]);
  const [captionNotice, setCaptionNotice] = useState<string | null>(null);
  const [savingTranscript, setSavingTranscript] = useState(false);
  const [reactions, setReactions] = useState<CallReactionBurst[]>([]);
  const [raisedHands, setRaisedHands] = useState<Record<string, number>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [callNotice, setCallNotice] = useState<string | null>(null);
  const [greenRoom, setGreenRoom] = useState<GreenRoomTarget | null>(null);
  const [declinedIds, setDeclinedIds] = useState<ReadonlySet<string>>(() => new Set());
  const prevWaitingPeersRef = useRef<Set<string>>(new Set());
  const callNoticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const flashNotice = useCallback((msg: string) => {
    if (callNoticeTimerRef.current) clearTimeout(callNoticeTimerRef.current);
    setCallNotice(msg);
    callNoticeTimerRef.current = setTimeout(() => {
      callNoticeTimerRef.current = null;
      setCallNotice(null);
    }, 4000);
  }, []);

  const peerIdRef = useRef<string>(makePeerId());
  const sessionGenRef = useRef(0);
  const ringtoneGenRef = useRef(0);
  const busyRef = useRef(false);
  const mountedRef = useRef(true);
  const engineRef = useRef<CallEngine | null>(null);
  const captionsEngineRef = useRef<CallCaptionsEngine | null>(null);
  const captionsEnabledRef = useRef(false);
  captionsEnabledRef.current = captionsEnabled;
  const captionTranslateToRef = useRef(captionTranslateTo);
  captionTranslateToRef.current = captionTranslateTo;
  const captionSpokenLangRef = useRef(captionSpokenLang);
  captionSpokenLangRef.current = captionSpokenLang;
  const captionsRef = useRef<CallCaptionEntry[]>(captions);
  captionsRef.current = captions;
  const streamRef = useRef<CallEventStream | null>(null);
  const heartbeatRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const ringtoneRef = useRef<CallRingtone | null>(null);
  const currentCallRef = useRef<CallSession | null>(null);
  currentCallRef.current = currentCall;
  const deafenedRef = useRef(false);
  deafenedRef.current = deafened;
  const wasMutedBeforeDeafenRef = useRef(false);
  const pttReleaseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const prevRemotePeersRef = useRef<Set<string>>(new Set());
  const loggedCallsRef = useRef<Set<string>>(new Set());
  const raisedHandsRef = useRef<Record<string, number>>({});
  raisedHandsRef.current = raisedHands;
  const reactionTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const lastReactionSentRef = useRef(0);

  /** Persists a structured call-log card in the space once a call ends (deterministic ID prevents duplicates). */
  const recordCallCard = useCallback(
    async (session: CallSession) => {
      // Discord-style drop-in voice rooms stay quiet and never clutter the chat stream with call-log cards.
      if (session.dropIn) return;
      if (loggedCallsRef.current.has(session.id)) return;
      loggedCallsRef.current.add(session.id);

      const isCaller = session.createdBy === accountId;
      // Let the caller record immediately; a non-caller waits briefly as a fallback in case the caller closed their tab.
      if (!isCaller) {
        await new Promise((r) => setTimeout(r, 1200));
        await syncEngine.sync().catch(() => undefined);
      }

      const id = callCardId(session.id);
      if (await repo.isKept(id)) return;
      let cards;
      try {
        cards = latest();
      } catch {
        return;
      }
      const vault = cards.vaults.find((v) => v.id === session.vaultId);
      if (!vault || !canWriteIn(vault, cards.locked)) return;

      const info = buildCallInfo(session);
      const fallback = callPresentation(info, false, session.creatorName).title;
      repo.action({ auto: true });
      await repo
        .createNote({
          id,
          title: '',
          content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: fallback }] }] },
          tags: [],
          vaultId: session.vaultId,
          createdAt: session.createdAt,
          author: {
            id: session.createdBy,
            name: session.creatorName,
            ...(session.creatorPicture ? { picture: session.creatorPicture } : {}),
          },
          call: info,
        })
        .catch(() => undefined);
      void syncEngine.sync().catch(() => undefined);
    },
    [accountId, latest, repo, syncEngine],
  );

  const stopRingtone = useCallback(() => {
    ringtoneGenRef.current += 1;
    ringtoneRef.current?.stop();
  }, []);

  const playRingtone = useCallback(async (mode: 'incoming' | 'outgoing') => {
    const gen = ++ringtoneGenRef.current;
    try {
      if (!ringtoneRef.current) {
        const { CallRingtone } = await import('../calls/webrtc');
        if (gen !== ringtoneGenRef.current || !mountedRef.current) return;
        ringtoneRef.current = new CallRingtone();
      }
      if (gen !== ringtoneGenRef.current || !mountedRef.current) return;
      ringtoneRef.current.start(mode);
    } catch {
      // Ignore ringtone errors.
    }
  }, []);

  const teardownMedia = useCallback(() => {
    sessionGenRef.current += 1;
    if (heartbeatRef.current) {
      clearInterval(heartbeatRef.current);
      heartbeatRef.current = null;
    }
    if (pttReleaseTimerRef.current) {
      clearTimeout(pttReleaseTimerRef.current);
      pttReleaseTimerRef.current = null;
    }
    if (streamRef.current) {
      streamRef.current.stop();
      streamRef.current = null;
    }
    if (engineRef.current) {
      engineRef.current.destroy();
      engineRef.current = null;
    }
    if (captionsEngineRef.current) {
      captionsEngineRef.current.destroy();
      captionsEngineRef.current = null;
    }
    prevRemotePeersRef.current = new Set();
    prevWaitingPeersRef.current = new Set();
    if (callNoticeTimerRef.current) {
      clearTimeout(callNoticeTimerRef.current);
      callNoticeTimerRef.current = null;
    }
    for (const timer of reactionTimersRef.current.values()) clearTimeout(timer);
    reactionTimersRef.current.clear();
    raisedHandsRef.current = {};
    stopRingtone();
    setMedia(EMPTY_MEDIA);
    setCallNotice(null);
    setCaptionsEnabled(false);
    setCaptions([]);
    setCaptionNotice(null);
    setReactions([]);
    setRaisedHands({});
    setMinimized(false);
    setDocked(false);
    setDeafened(false);
    setPttActive(false);
  }, [stopRingtone]);

  const refreshActive = useCallback(async () => {
    if (!hasSharedSpaces && !currentCallRef.current) {
      setActiveCalls((prev) => (prev.length ? [] : prev));
      return;
    }
    try {
      const list = await fetchActiveCalls(accountId);
      setActiveCalls(list);
    } catch {
      // Ignore transient network errors.
    }
  }, [accountId, hasSharedSpaces]);

  // Initial fetch, live-wake refresh, visibility refresh, and gentle background poll.
  useEffect(() => {
    if (!hasSharedSpaces) return;
    void refreshActive();
    const onWake = (ev: Event) => {
      const detail = (ev as CustomEvent<{ accountId?: string }>).detail;
      if (!detail?.accountId || detail.accountId === accountId) void refreshActive();
    };
    const onVisible = () => {
      if (document.visibilityState === 'visible') void refreshActive();
    };
    window.addEventListener('notes:live-wake', onWake);
    document.addEventListener('visibilitychange', onVisible);
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') void refreshActive();
    }, ACTIVE_POLL_MS);
    return () => {
      window.removeEventListener('notes:live-wake', onWake);
      document.removeEventListener('visibilitychange', onVisible);
      clearInterval(timer);
    };
  }, [accountId, hasSharedSpaces, refreshActive]);

  // Incoming call: ringing call started by someone else that we haven't joined or declined.
  // Locked hidden spaces stay completely silent (no audible ring or banner linking to /vaults/hidden).
  const incomingCall = useMemo(() => {
    if (currentCall) return null;
    const hiddenLocked = new Set(vaults.filter((v) => v.hidden && locked.has(v.id)).map((v) => v.id));
    return (
      activeCalls.find(
        (c) =>
          c.state === 'ringing' &&
          c.createdBy !== accountId &&
          !hiddenLocked.has(c.vaultId) &&
          !declinedIds.has(c.id) &&
          !c.participants.some((p) => p.userId === accountId && (p.state === 'joined' || p.state === 'declined')),
      ) ?? null
    );
  }, [activeCalls, accountId, currentCall, declinedIds, vaults, locked]);

  // Ringtone lifecycle: incoming ring vs outgoing ringback (silent while waiting on an invite link).
  useEffect(() => {
    if (currentCall) {
      if (currentCall.state === 'ringing' && currentCall.createdBy === accountId && !currentCall.inviteToken) {
        void playRingtone('outgoing');
      } else {
        stopRingtone();
      }
      return;
    }
    if (incomingCall) {
      void playRingtone('incoming');
    } else {
      stopRingtone();
    }
  }, [accountId, currentCall, incomingCall, playRingtone, stopRingtone]);

  // Close Green Room automatically if its target space becomes locked.
  useEffect(() => {
    if (!greenRoom) return;
    const targetVaultId = greenRoom.mode === 'start' ? greenRoom.vaultId : greenRoom.call.vaultId;
    if (locked.has(targetVaultId)) {
      setGreenRoom(null);
    }
  }, [greenRoom, locked]);

  // Track mount status across React StrictMode cycles.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Clean up on unmount, account switch, or page close (both pagehide for Safari/bfcache and beforeunload).
  useEffect(() => {
    let beaconSentForCallId: string | null = null;
    const leaveNow = async (keepalive: boolean) => {
      const call = currentCallRef.current;
      if (call && call.state !== 'ended' && beaconSentForCallId !== call.id) {
        beaconSentForCallId = call.id;
        await leaveCallSession(accountId, call.id, peerIdRef.current, keepalive).catch(() => undefined);
      }
    };
    const sendLeaveBeacon = () => {
      void leaveNow(true);
    };
    const beforeLogout = async () => {
      await leaveNow(false);
      teardownMedia();
      setCurrentCall(null);
    };
    activeCallLeavers.set(accountId, beforeLogout);
    window.addEventListener('beforeunload', sendLeaveBeacon);
    window.addEventListener('pagehide', sendLeaveBeacon);
    return () => {
      if (activeCallLeavers.get(accountId) === beforeLogout) activeCallLeavers.delete(accountId);
      window.removeEventListener('beforeunload', sendLeaveBeacon);
      window.removeEventListener('pagehide', sendLeaveBeacon);
      sendLeaveBeacon();
      teardownMedia();
      setCurrentCall(null);
      setActiveCalls([]);
      setGreenRoom(null);
      setDeclinedIds(new Set());
      setError(null);
    };
  }, [accountId, teardownMedia]);

  const attachCallSession = useCallback(
    async (session: CallSession, myPeer: string, wantVideo: boolean, mediaOpts: InitMediaOptions = {}) => {
      teardownMedia();
      const gen = sessionGenRef.current;
      peerIdRef.current = myPeer;
      setCurrentCall(session);
      setGreenRoom(null);
      setMinimized(false);
      setError(null);

      const [{ CallEngine }, { CallCaptionsEngine }, iceServers] = await Promise.all([
        import('../calls/webrtc'),
        import('../calls/captions'),
        fetchIceServers(accountId).catch(() => [{ urls: 'stun:stun.cloudflare.com:3478' }]),
      ]);
      if (gen !== sessionGenRef.current || !mountedRef.current) return;

      const selfParticipant = session.participants.find((p) => p.peerId === myPeer);
      const getCallVault = () => {
        try {
          return latest().vaults.find((v) => v.id === session.vaultId);
        } catch {
          return undefined;
        }
      };
      // Fail closed if vault metadata is missing, encrypted, PIN-locked, or requires member PINs.
      const isPrivateCall = () => {
        const v = getCallVault();
        return !v || !!v.encryption || v.lock === 'pin' || !!v.members_need_pin;
      };
      const canCloudTranslate = () => {
        const v = getCallVault();
        return !isPrivateCall() && v?.cloud_translate !== false;
      };
      const webrtc = new CallEngine(
        myPeer,
        iceServers,
        async (toPeer, kind, payload) => {
          await postCallSignal(accountId, session.id, { fromPeer: myPeer, toPeer, kind, payload });
        },
        (snap) => {
          if (gen === sessionGenRef.current) setMedia(snap);
        },
        {
          refreshIceServers: () => fetchIceServers(accountId),
          onNetworkHandoff: () => streamRef.current?.reconnectNow(),
          onMediaStateChange: (state) => {
            if (gen === sessionGenRef.current && currentCallRef.current?.id === session.id) {
              void updateCallMediaState(accountId, session.id, myPeer, state).catch(() => undefined);
            }
          },
        },
      );
      engineRef.current = webrtc;

      const captionsEngine = new CallCaptionsEngine({
        myPeerId: myPeer,
        myName: selfParticipant?.name ?? 'You',
        sendCaption: async (payload) => {
          // Always send P2P over DTLS-encrypted DataChannel (~20-50ms, works in E2EE spaces too).
          const deliveredP2P = webrtc.broadcastCaption(payload as unknown as Record<string, unknown>);
          // Only fall back to D1 signaling for finalized lines when a peer lacks an open DataChannel.
          if (!deliveredP2P && payload.final && !isPrivateCall()) {
            await postCallSignal(accountId, session.id, { fromPeer: myPeer, kind: 'caption', payload });
          }
        },
        canUseServerTranscribe: () => !isPrivateCall(),
        streamTranscribeUrl: (lang) => (isPrivateCall() ? null : callTranscribeStreamUrl(accountId, session.id, lang)),
        transcribeChunk: (wav, lang) =>
          isPrivateCall()
            ? Promise.reject(new Error('Server transcription is disabled for private spaces'))
            : transcribeCallChunk(accountId, session.id, wav, lang),
        translateText: (text, to, from) =>
          !canCloudTranslate()
            ? Promise.reject(new Error('Cloud translation is disabled for this space'))
            : translateCallCaption(accountId, session.id, { text, to, from }),
        onChange: (entries) => {
          if (gen === sessionGenRef.current) setCaptions(entries);
        },
        onNotice: (msg) => {
          if (gen === sessionGenRef.current) setCaptionNotice(msg);
        },
      });
      captionsEngine.setTranslateTo(captionTranslateToRef.current);
      captionsEngine.setSpokenLang(captionSpokenLangRef.current);
      captionsEngineRef.current = captionsEngine;
      if (captionsEnabledRef.current) captionsEngine.setEnabled(true);
      webrtc.setCaptionListener((fromPeer, payload) => {
        const speaker = currentCallRef.current?.participants.find((p) => p.peerId === fromPeer)?.name ?? 'Participant';
        captionsEngineRef.current?.handleIncomingCaption(fromPeer, speaker, payload);
      });
      webrtc.setDataListener((fromPeer, payload) => {
        if (gen !== sessionGenRef.current) return;
        const kind = payload.kind;
        if (kind === 'reaction') {
          const emoji = typeof payload.emoji === 'string' ? payload.emoji.trim().slice(0, 8) : '';
          if (!emoji) return;
          const rawId = typeof payload.id === 'string' && payload.id ? payload.id : `${Date.now()}`;
          const id = `${fromPeer}:${rawId}`;
          const at = typeof payload.at === 'number' && Number.isFinite(payload.at) ? payload.at : Date.now();
          const speaker = currentCallRef.current?.participants.find((p) => p.peerId === fromPeer)?.name ?? 'Participant';
          setReactions((prev) => (prev.some((r) => r.id === id) ? prev : [...prev.slice(-15), { id, peerId: fromPeer, speaker, emoji, at }]));
          const t = setTimeout(() => {
            reactionTimersRef.current.delete(id);
            setReactions((prev) => prev.filter((r) => r.id !== id));
          }, 2800);
          reactionTimersRef.current.set(id, t);
        } else if (kind === 'hand') {
          const raised = payload.raised === true;
          const at = typeof payload.at === 'number' && Number.isFinite(payload.at) ? payload.at : Date.now();
          const wasRaised = Boolean(raisedHandsRef.current[fromPeer]);
          setRaisedHands((prev) => {
            if (raised) return { ...prev, [fromPeer]: at };
            if (!(fromPeer in prev)) return prev;
            const next = { ...prev };
            delete next[fromPeer];
            return next;
          });
          if (raised && !wasRaised && !deafenedRef.current) playCallCue('join');
        }
      });
      webrtc.setDataChannelOpenListener((remotePeer) => {
        if (gen !== sessionGenRef.current) return;
        const raisedAt = raisedHandsRef.current[myPeer];
        if (raisedAt) {
          webrtc.sendDataToPeer(remotePeer, { kind: 'hand', raised: true, at: raisedAt });
        }
      });

      const actual = await webrtc.initMedia(wantVideo, mediaOpts);
      if (gen !== sessionGenRef.current || !mountedRef.current) {
        webrtc.destroy();
        return;
      }
      // Sync initial actual hardware state (e.g., if camera/mic fell back, or PTT / Green Room starts muted).
      let initialMuted = actual.muted;
      if (pttEnabled && !initialMuted) {
        initialMuted = await webrtc.setMuted(true);
        if (gen !== sessionGenRef.current || !mountedRef.current) {
          webrtc.destroy();
          return;
        }
      }
      void updateCallMediaState(accountId, session.id, myPeer, {
        muted: initialMuted,
        deafened: false,
        video: actual.video,
        screen: false,
      }).catch(() => undefined);
      prevRemotePeersRef.current = new Set(
        session.participants.filter((p) => p.state === 'joined' && p.peerId !== myPeer).map((p) => p.peerId),
      );
      prevWaitingPeersRef.current = new Set(
        session.participants.filter((p) => p.state === 'waiting').map((p) => p.peerId),
      );
      if (session.dropIn || session.state === 'active') playCallCue('join');
      webrtc.syncParticipants(session.participants);

      const stream = CallEventStream.forMember(
        accountId,
        session.id,
        myPeer,
        (next) => {
          setCurrentCall(next);
          const selfRow = next.participants.find((p) => p.peerId === myPeer);
          if (next.state === 'ended' || selfRow?.state === 'left') {
            teardownMedia();
            setCurrentCall(null);
            if (next.state === 'ended') void recordCallCard(next);
            else setError('You were removed from the call.');
            void refreshActive();
            return;
          }
          const nextRemote = new Set(
            next.participants.filter((p) => p.state === 'joined' && p.peerId !== myPeer).map((p) => p.peerId),
          );
          if (!deafenedRef.current) {
            let joinedAny = false;
            let leftAny = false;
            for (const id of nextRemote) if (!prevRemotePeersRef.current.has(id)) joinedAny = true;
            for (const id of prevRemotePeersRef.current) if (!nextRemote.has(id)) leftAny = true;
            if (joinedAny) playCallCue('peerJoin');
            else if (leftAny) playCallCue('peerLeave');
          }
          prevRemotePeersRef.current = nextRemote;
          const nextWaiting = new Set(next.participants.filter((p) => p.state === 'waiting').map((p) => p.peerId));
          const amMod = next.createdBy === accountId || (next.coHosts?.includes(accountId) ?? false);
          if (amMod && !deafenedRef.current) {
            for (const wid of nextWaiting) {
              if (!prevWaitingPeersRef.current.has(wid)) {
                playCallCue('join');
                break;
              }
            }
          }
          prevWaitingPeersRef.current = nextWaiting;
          setRaisedHands((prev) => {
            const keys = Object.keys(prev);
            if (keys.length === 0) return prev;
            const kept: Record<string, number> = {};
            let changed = false;
            for (const k of keys) {
              if (k === myPeer || nextRemote.has(k)) kept[k] = prev[k];
              else changed = true;
            }
            return changed ? kept : prev;
          });
          webrtc.syncParticipants(next.participants);
        },
        (sig) => {
          if (sig.kind === 'caption') {
            const call = currentCallRef.current;
            const speaker = call?.participants.find((p) => p.peerId === sig.fromPeer)?.name ?? 'Participant';
            captionsEngineRef.current?.handleIncomingCaption(sig.fromPeer, speaker, sig.payload);
            return;
          }
          if (sig.kind === 'control') {
            const ctrl = sig.payload as CallControlPayload | null;
            if (ctrl?.action === 'mute') {
              wasMutedBeforeDeafenRef.current = true;
              setPttActive(false);
              if (pttReleaseTimerRef.current) {
                clearTimeout(pttReleaseTimerRef.current);
                pttReleaseTimerRef.current = null;
              }
              void webrtc.setMuted(true).then((muted) => {
                void updateCallMediaState(accountId, session.id, myPeer, { muted }).catch(() => undefined);
              });
              flashNotice(ctrl.by ? `Muted by ${ctrl.by}` : 'Muted by host');
            }
            return;
          }
          void webrtc.handleSignal(sig);
        },
      );
      streamRef.current = stream;
      stream.start();

      heartbeatRef.current = setInterval(() => {
        void updateCallMediaState(accountId, session.id, myPeer, {}).catch((err) => {
          if (gen === sessionGenRef.current && isFatalCallStatus(err)) {
            teardownMedia();
            setCurrentCall(null);
            setError('Call ended or access was revoked.');
            void refreshActive();
          }
        });
      }, HEARTBEAT_MS);
    },
    [accountId, pttEnabled, recordCallCard, refreshActive, teardownMedia],
  );

  const postInviteMessage = useCallback(
    async (session: CallSession, url: string) => {
      let cards;
      try {
        cards = latest();
      } catch {
        return;
      }
      const vault = cards.vaults.find((v) => v.id === session.vaultId);
      if (!vault || !canWriteIn(vault, cards.locked)) return;
      const emoji = session.kind === 'video' ? '📹' : '📞';
      const label = session.kind === 'video' ? 'video call' : 'voice call';
      const text = `${emoji} Join my ${label}: ${url}`;
      repo.action({ auto: true });
      await repo
        .createNote({
          title: '',
          content: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] },
          tags: [],
          vaultId: session.vaultId,
          author: {
            id: session.createdBy,
            name: session.creatorName,
            ...(session.creatorPicture ? { picture: session.creatorPicture } : {}),
          },
        })
        .catch(() => undefined);
      void syncEngine.sync().catch(() => undefined);
    },
    [latest, repo, syncEngine],
  );

  const startCall = useCallback(
    async (
      vaultId: string,
      kind: CallKind,
      opts?: {
        invite?: boolean;
        postInviteToChat?: boolean;
        dropIn?: boolean;
        roomName?: string;
        waitingRoom?: boolean;
        media?: InitMediaOptions;
      },
    ) => {
      if (busyRef.current || currentCallRef.current) return;
      if (locked.has(vaultId)) {
        setError('Unlock this space before starting a call.');
        return;
      }
      busyRef.current = true;
      setBusy(true);
      setError(null);
      const myPeer = makePeerId();
      const startGen = sessionGenRef.current;
      try {
        const session = await startCallSession(accountId, vaultId, kind, myPeer, {
          invite: !!opts?.invite,
          dropIn: !!opts?.dropIn,
          roomName: opts?.roomName,
          waitingRoom: !!opts?.waitingRoom,
          muted: !!opts?.media?.startMuted,
        });
        if (!mountedRef.current || startGen !== sessionGenRef.current) {
          void leaveCallSession(accountId, session.id, myPeer, true);
          return;
        }
        trackEvent('call_started');
        if (session.inviteToken) {
          const url = callInviteUrl(session.inviteToken);
          void navigator.clipboard?.writeText?.(url).catch(() => undefined);
          if (opts?.postInviteToChat) void postInviteMessage(session, url);
        }
        await attachCallSession(session, myPeer, kind === 'video', opts?.media);
        void refreshActive();
      } catch (err) {
        teardownMedia();
        setCurrentCall(null);
        setError(err instanceof Error ? err.message : 'Could not start the call.');
      } finally {
        busyRef.current = false;
        setBusy(false);
      }
    },
    [accountId, attachCallSession, locked, postInviteMessage, refreshActive, teardownMedia],
  );

  const startVoiceRoom = useCallback(
    async (vaultId: string, roomName?: string) => {
      await startCall(vaultId, 'voice', { dropIn: true, roomName });
    },
    [startCall],
  );

  const copyInviteLink = useCallback(async (): Promise<string | null> => {
    const call = currentCallRef.current;
    if (!call) return null;
    try {
      let token = call.inviteToken;
      if (!token) {
        const res = await createCallInvite(accountId, call.id);
        token = res.inviteToken;
        setCurrentCall(res.call);
      }
      const url = callInviteUrl(token);
      await navigator.clipboard?.writeText?.(url).catch(() => undefined);
      return url;
    } catch {
      return null;
    }
  }, [accountId]);

  const joinCall = useCallback(
    async (callId: string, withVideo: boolean, mediaOpts?: InitMediaOptions) => {
      if (busyRef.current || currentCallRef.current) return;
      const known = activeCalls.find((c) => c.id === callId);
      if (known && locked.has(known.vaultId)) {
        setError('Unlock this space before joining a call.');
        return;
      }
      busyRef.current = true;
      setBusy(true);
      setError(null);
      const myPeer = makePeerId();
      const startGen = sessionGenRef.current;
      try {
        const session = await joinCallSession(accountId, callId, myPeer, {
          video: withVideo,
          muted: !!mediaOpts?.startMuted,
        });
        if (!mountedRef.current || startGen !== sessionGenRef.current || locked.has(session.vaultId)) {
          void leaveCallSession(accountId, session.id, myPeer, true);
          return;
        }
        await attachCallSession(session, myPeer, withVideo, mediaOpts);
        void refreshActive();
      } catch (err) {
        teardownMedia();
        setCurrentCall(null);
        setError(err instanceof Error ? err.message : 'Could not join the call.');
        void refreshActive();
      } finally {
        busyRef.current = false;
        setBusy(false);
      }
    },
    [accountId, activeCalls, attachCallSession, locked, refreshActive, teardownMedia],
  );

  const openGreenRoom = useCallback(
    (target: GreenRoomTarget) => {
      if (currentCallRef.current) return;
      const targetVaultId = target.mode === 'start' ? target.vaultId : target.call.vaultId;
      if (locked.has(targetVaultId)) {
        setError('Unlock this space before starting or joining a call.');
        return;
      }
      setError(null);
      setGreenRoom(target);
    },
    [locked],
  );

  const closeGreenRoom = useCallback(() => {
    setGreenRoom(null);
  }, []);

  const confirmGreenRoom = useCallback(
    async (prefs: GreenRoomConfirmOptions) => {
      const target = greenRoom;
      if (!target) return;
      setGreenRoom(null);
      const mediaOpts: InitMediaOptions = {
        startMuted: prefs.muted,
        noiseSuppression: prefs.noiseSuppression,
        audioInputId: prefs.audioInputId,
        videoInputId: prefs.videoInputId,
        audioOutputId: prefs.audioOutputId,
      };
      if (target.mode === 'start') {
        await startCall(target.vaultId, prefs.video ? 'video' : 'voice', {
          invite: target.invite,
          postInviteToChat: target.postInviteToChat,
          dropIn: target.dropIn,
          roomName: target.roomName,
          waitingRoom: prefs.waitingRoom,
          media: mediaOpts,
        });
      } else {
        await joinCall(target.call.id, prefs.video, mediaOpts);
      }
    },
    [greenRoom, joinCall, startCall],
  );

  const declineCall = useCallback(
    async (callId: string) => {
      setDeclinedIds((prev) => new Set(prev).add(callId));
      stopRingtone();
      try {
        const session = await declineCallSession(accountId, callId, peerIdRef.current);
        if (session.state === 'ended') void recordCallCard(session);
      } catch {
        // Ignore if call already ended.
      } finally {
        void refreshActive();
      }
    },
    [accountId, recordCallCard, refreshActive, stopRingtone],
  );

  const leaveCall = useCallback(async () => {
    const call = currentCallRef.current;
    const myPeer = peerIdRef.current;
    if (call) playCallCue('leave');
    teardownMedia();
    setCurrentCall(null);
    if (!call) return;
    try {
      const updated = await leaveCallSession(accountId, call.id, myPeer);
      if (updated && updated.state === 'ended') void recordCallCard(updated);
    } catch {
      // Ignore network errors on hangup.
    } finally {
      void refreshActive();
    }
  }, [accountId, recordCallCard, refreshActive, teardownMedia]);

  const toggleMute = useCallback(async () => {
    const webrtc = engineRef.current;
    const call = currentCallRef.current;
    if (!webrtc || !call) return;
    const nextMuted = !webrtc.snapshot().muted;
    const muted = await webrtc.setMuted(nextMuted);
    // Unmuting while deafened automatically undeafens (Discord behavior).
    let nextDeafened = deafenedRef.current;
    if (!muted && nextDeafened) {
      nextDeafened = false;
      setDeafened(false);
    }
    playCallCue(muted ? 'mute' : 'unmute');
    void updateCallMediaState(accountId, call.id, peerIdRef.current, { muted, deafened: nextDeafened }).catch(
      () => undefined,
    );
  }, [accountId]);

  const toggleDeafen = useCallback(async () => {
    const webrtc = engineRef.current;
    const call = currentCallRef.current;
    if (!webrtc || !call) return;
    const nextDeafened = !deafenedRef.current;
    let muted: boolean;
    if (nextDeafened) {
      wasMutedBeforeDeafenRef.current = webrtc.snapshot().muted;
      muted = await webrtc.setMuted(true);
      setDeafened(true);
      playCallCue('deafen');
    } else {
      setDeafened(false);
      muted = await webrtc.setMuted(pttEnabled ? true : wasMutedBeforeDeafenRef.current);
      playCallCue('undeafen');
    }
    void updateCallMediaState(accountId, call.id, peerIdRef.current, { muted, deafened: nextDeafened }).catch(
      () => undefined,
    );
  }, [accountId, pttEnabled]);

  const setNoiseSuppression = useCallback(async (enabled: boolean) => {
    await engineRef.current?.setNoiseSuppression(enabled);
  }, []);

  const setPeerVolume = useCallback((userId: string, volume: number) => {
    const clamped = Math.round(Math.max(0, Math.min(2, volume)) * 100) / 100;
    setPeerVolumes((prev) => {
      const next = { ...prev, [userId]: clamped };
      try {
        localStorage.setItem(peerVolumesKey(accountId), JSON.stringify(next));
      } catch {
        // Ignore storage quota errors.
      }
      return next;
    });
  }, [accountId]);

  const setPttEnabled = useCallback(
    (enabled: boolean) => {
      setPttEnabledState(enabled);
      setPttActive(false);
      const webrtc = engineRef.current;
      const call = currentCallRef.current;
      if (enabled && webrtc && call && !webrtc.snapshot().muted) {
        void webrtc.setMuted(true).then((muted) => {
          void updateCallMediaState(accountId, call.id, peerIdRef.current, { muted }).catch(() => undefined);
        });
      }
    },
    [accountId],
  );

  const setPttKey = useCallback((code: string) => {
    if (!code) return;
    setPttKeyState(code);
    try {
      localStorage.setItem(PTT_KEY_STORAGE, code);
    } catch {
      // Ignore storage errors.
    }
  }, []);

  const currentCallId = currentCall?.id ?? null;

  // Push-to-Talk global key listener while in a call.
  // Depend on currentCallId (not currentCall object identity) so SSE state refreshes don't cancel the release tail timer.
  useEffect(() => {
    if (!currentCallId || !pttEnabled) {
      setPttActive(false);
      return;
    }
    const release = () => {
      if (pttReleaseTimerRef.current) {
        clearTimeout(pttReleaseTimerRef.current);
        pttReleaseTimerRef.current = null;
      }
      setPttActive(false);
      const webrtc = engineRef.current;
      const call = currentCallRef.current;
      if (webrtc && call && !webrtc.snapshot().muted) {
        void webrtc.setMuted(true).then((muted) => {
          void updateCallMediaState(accountId, call.id, peerIdRef.current, { muted }).catch(() => undefined);
        });
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.code !== pttKey || e.repeat || e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      if (target?.closest('input, textarea, select, [contenteditable="true"]')) return;
      if (e.code === 'Space') e.preventDefault();
      if (pttReleaseTimerRef.current) {
        clearTimeout(pttReleaseTimerRef.current);
        pttReleaseTimerRef.current = null;
      }
      setPttActive(true);
      const webrtc = engineRef.current;
      const call = currentCallRef.current;
      if (webrtc && call) {
        if (deafenedRef.current) setDeafened(false);
        void webrtc.setMuted(false).then((muted) => {
          void updateCallMediaState(accountId, call.id, peerIdRef.current, { muted, deafened: false }).catch(
            () => undefined,
          );
        });
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code !== pttKey) return;
      if (pttReleaseTimerRef.current) clearTimeout(pttReleaseTimerRef.current);
      pttReleaseTimerRef.current = setTimeout(release, PTT_RELEASE_TAIL_MS);
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', release);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', release);
      if (pttReleaseTimerRef.current) {
        clearTimeout(pttReleaseTimerRef.current);
        pttReleaseTimerRef.current = null;
      }
    };
  }, [accountId, currentCallId, pttEnabled, pttKey]);

  const toggleVideo = useCallback(async () => {
    const webrtc = engineRef.current;
    const call = currentCallRef.current;
    if (!webrtc || !call) return;
    const video = await webrtc.setVideo(!webrtc.snapshot().video);
    void updateCallMediaState(accountId, call.id, peerIdRef.current, { video }).catch(() => undefined);
  }, [accountId]);

  const toggleScreenShare = useCallback(async () => {
    const webrtc = engineRef.current;
    const call = currentCallRef.current;
    if (!webrtc || !call) return;
    const screen = await webrtc.toggleScreenShare();
    void updateCallMediaState(accountId, call.id, peerIdRef.current, { screen }).catch(() => undefined);
  }, [accountId]);

  const switchCamera = useCallback(async () => {
    await engineRef.current?.switchCamera();
  }, []);

  const selectDevice = useCallback(async (kind: 'audioinput' | 'videoinput' | 'audiooutput', deviceId: string) => {
    await engineRef.current?.selectDevice(kind, deviceId);
  }, []);

  const revokeInviteLink = useCallback(async () => {
    const call = currentCallRef.current;
    if (!call || !call.inviteToken) return;
    try {
      const updated = await revokeCallInvite(accountId, call.id);
      setCurrentCall(updated);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not revoke invite link.');
    }
  }, [accountId]);

  const kickParticipant = useCallback(
    async (targetPeerId: string) => {
      const call = currentCallRef.current;
      if (!call) return;
      try {
        const updated = await kickCallParticipant(accountId, call.id, targetPeerId);
        setCurrentCall(updated);
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Could not remove participant.');
      }
    },
    [accountId],
  );

  const setRoomLocked = useCallback(
    async (locked: boolean) => {
      const call = currentCallRef.current;
      if (!call) return;
      const prev = call.locked;
      setCurrentCall((cur) => (cur?.id === call.id ? { ...cur, locked } : cur));
      try {
        const updated = await updateCallSettings(accountId, call.id, { locked });
        setCurrentCall(updated);
        flashNotice(locked ? 'Room locked — no new participants can join' : 'Room unlocked');
      } catch (err) {
        setCurrentCall((cur) => (cur?.id === call.id ? { ...cur, locked: prev } : cur));
        setError(err instanceof Error ? err.message : 'Could not update room lock.');
      }
    },
    [accountId, flashNotice],
  );

  const setWaitingRoom = useCallback(
    async (enabled: boolean) => {
      const call = currentCallRef.current;
      if (!call) return;
      const prev = call.waitingRoom;
      setCurrentCall((cur) => (cur?.id === call.id ? { ...cur, waitingRoom: enabled } : cur));
      try {
        const updated = await updateCallSettings(accountId, call.id, { waitingRoom: enabled });
        setCurrentCall(updated);
        flashNotice(enabled ? 'Guest waiting room enabled' : 'Guest waiting room disabled');
      } catch (err) {
        setCurrentCall((cur) => (cur?.id === call.id ? { ...cur, waitingRoom: prev } : cur));
        setError(err instanceof Error ? err.message : 'Could not update waiting room.');
      }
    },
    [accountId, flashNotice],
  );

  const admitGuest = useCallback(
    async (targetPeerId: string) => {
      const call = currentCallRef.current;
      if (!call) return;
      try {
        const updated = await admitWaitingGuest(accountId, call.id, { peerId: targetPeerId });
        setCurrentCall(updated);
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Could not admit guest.');
      }
    },
    [accountId],
  );

  const admitAllGuests = useCallback(async () => {
    const call = currentCallRef.current;
    if (!call) return;
    try {
      const updated = await admitWaitingGuest(accountId, call.id, { all: true });
      setCurrentCall(updated);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not admit waiting guests.');
    }
  }, [accountId]);

  const denyGuest = useCallback(
    async (targetPeerId: string) => {
      const call = currentCallRef.current;
      if (!call) return;
      try {
        const updated = await denyWaitingGuest(accountId, call.id, targetPeerId);
        setCurrentCall(updated);
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Could not deny guest.');
      }
    },
    [accountId],
  );

  const muteParticipant = useCallback(
    async (targetPeerId: string) => {
      const call = currentCallRef.current;
      if (!call) return;
      try {
        const updated = await muteCallParticipant(accountId, call.id, { peerId: targetPeerId });
        setCurrentCall(updated);
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Could not mute participant.');
      }
    },
    [accountId],
  );

  const muteAllParticipants = useCallback(async () => {
    const call = currentCallRef.current;
    if (!call) return;
    try {
      const updated = await muteCallParticipant(accountId, call.id, { all: true });
      setCurrentCall(updated);
      flashNotice('Muted everyone in the call');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not mute participants.');
    }
  }, [accountId, flashNotice]);

  const setCoHost = useCallback(
    async (userId: string, coHost: boolean) => {
      const call = currentCallRef.current;
      if (!call) return;
      try {
        const updated = await setCallCoHost(accountId, call.id, userId, coHost);
        setCurrentCall(updated);
        flashNotice(coHost ? 'Co-host permissions granted' : 'Co-host permissions removed');
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Could not update co-host.');
      }
    },
    [accountId, flashNotice],
  );

  const reconnectCall = useCallback(async () => {
    await engineRef.current?.restartAllIce('Reconnecting call…', true);
  }, []);

  const activeCallForVault = useCallback(
    (vaultId: string) => activeCalls.find((c) => c.vaultId === vaultId) ?? null,
    [activeCalls],
  );

  const activeCallsForVault = useCallback(
    (vaultId: string) => activeCalls.filter((c) => c.vaultId === vaultId),
    [activeCalls],
  );

  // Keep live caption engine synchronized with active local/remote WebRTC audio streams and mute state.
  useEffect(() => {
    const cap = captionsEngineRef.current;
    if (!cap) return;
    cap.setMuted(media.muted || deafened);
    const remotes = new Map<string, { stream: MediaStream; speaker: string }>();
    for (const [pid, stream] of media.remoteStreams) {
      const speaker = currentCall?.participants.find((p) => p.peerId === pid)?.name ?? 'Participant';
      remotes.set(pid, { stream, speaker });
    }
    cap.updateStreams(media.localStream, remotes);
  }, [currentCall, deafened, media.localStream, media.muted, media.remoteStreams]);

  const toggleCaptions = useCallback(() => {
    setCaptionNotice(null);
    setCaptionsEnabled((prev) => {
      const next = !prev;
      captionsEngineRef.current?.setEnabled(next);
      return next;
    });
  }, []);

  const setCaptionTranslateTo = useCallback((lang: string) => {
    setCaptionTranslateToState(lang);
    try {
      localStorage.setItem(CAPTION_TRANSLATE_KEY, lang);
    } catch {
      // Ignore storage errors.
    }
    captionsEngineRef.current?.setTranslateTo(lang);
  }, []);

  const setCaptionSpokenLang = useCallback((lang: string) => {
    setCaptionSpokenLangState(lang);
    try {
      localStorage.setItem(CAPTION_SPOKEN_KEY, lang);
    } catch {
      // Ignore storage errors.
    }
    captionsEngineRef.current?.setSpokenLang(lang);
  }, []);

  const setCaptionShowOriginal = useCallback((show: boolean) => {
    setCaptionShowOriginalState(show);
    try {
      localStorage.setItem(CAPTION_SHOW_ORIG_KEY, show ? 'true' : 'false');
    } catch {
      // Ignore storage errors.
    }
  }, []);

  const saveTranscriptToSpace = useCallback(
    async (withAiSummary: boolean): Promise<boolean> => {
      const call = currentCallRef.current;
      const finals = captionsRef.current.filter((c) => c.final && c.text.trim());
      if (!call || finals.length === 0 || savingTranscript) return false;
      let cards;
      try {
        cards = latest();
      } catch {
        return false;
      }
      const vault = cards.vaults.find((v) => v.id === call.vaultId);
      if (!vault || !canWriteIn(vault, cards.locked)) {
        setCaptionNotice('You do not have write permission in this Space.');
        return false;
      }
      setSavingTranscript(true);
      setCaptionNotice(null);
      try {
        const blocks: JSONNode[] = [];
        const para = (text: string): JSONNode => ({ type: 'paragraph', content: [{ type: 'text', text }] });
        const heading = (text: string): JSONNode => ({ type: 'heading', attrs: { level: 3 }, content: [{ type: 'text', text }] });

        if (withAiSummary && !vault.encryption && vault.lock !== 'pin' && !vault.members_need_pin && vault.cloud_translate !== false) {
          try {
            const summary = await summarizeCallTranscript(accountId, call.id, {
              lines: finals.map((c) => ({ speaker: c.speaker, text: c.translated || c.text })),
              language: captionTranslateToRef.current || undefined,
            });
            if (summary.summary) {
              blocks.push(heading('Summary'));
              blocks.push(para(summary.summary));
            }
            if (summary.keyPoints.length > 0) {
              blocks.push(heading('Key Points'));
              blocks.push({
                type: 'bulletList',
                content: summary.keyPoints.map((pt) => ({ type: 'listItem', content: [para(pt)] })),
              });
            }
            if (summary.actionItems.length > 0) {
              blocks.push(heading('Action Items'));
              blocks.push({
                type: 'taskList',
                content: summary.actionItems.map((it) => ({
                  type: 'taskItem',
                  attrs: { checked: false },
                  content: [para(it)],
                })),
              });
            }
          } catch (err) {
            setCaptionNotice(err instanceof Error ? `${err.message} — saved raw transcript instead.` : 'AI summary unavailable — saved transcript.');
          }
        }

        blocks.push(heading('Transcript'));
        for (const line of finals) {
          const time = new Date(line.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
          const body =
            line.translated && line.translated !== line.text
              ? `${line.translated} (${line.text})`
              : line.text;
          blocks.push(para(`[${time}] ${line.speaker}: ${body}`));
        }

        const dateLabel = new Date(call.createdAt).toLocaleString([], {
          month: 'short',
          day: 'numeric',
          hour: '2-digit',
          minute: '2-digit',
        });
        const label = call.dropIn ? call.roomName ?? 'Voice Room' : 'Call';
        const self = call.participants.find((p) => p.userId === accountId);
        repo.action({ auto: true });
        await repo.createNote({
          title: `${label} Notes — ${dateLabel}`,
          content: { type: 'doc', content: blocks },
          tags: ['call-notes'],
          vaultId: call.vaultId,
          author: {
            id: accountId,
            name: self?.name ?? call.creatorName,
            ...(self?.picture ? { picture: self.picture } : {}),
          },
        });
        void syncEngine.sync().catch(() => undefined);
        return true;
      } catch {
        setCaptionNotice('Could not save transcript to Space.');
        return false;
      } finally {
        setSavingTranscript(false);
      }
    },
    [accountId, latest, repo, savingTranscript, syncEngine],
  );

  const inviteLink = currentCall?.inviteToken ? callInviteUrl(currentCall.inviteToken) : null;
  const isHost = !!currentCall && currentCall.createdBy === accountId;
  const isModerator = isHost || (!!currentCall && (currentCall.coHosts?.includes(accountId) ?? false));
  const waitingParticipants = useMemo(
    () => (currentCall ? currentCall.participants.filter((p) => p.state === 'waiting') : []),
    [currentCall],
  );

  const sendReaction = useCallback((emoji: string) => {
    const clean = emoji.trim().slice(0, 8);
    if (!clean || !currentCallRef.current) return;
    const now = Date.now();
    if (now - lastReactionSentRef.current < 150) return;
    lastReactionSentRef.current = now;
    const id = `r-${now.toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const myPeer = peerIdRef.current;
    setReactions((prev) => [...prev.slice(-15), { id, peerId: myPeer, speaker: 'You', emoji: clean, at: now }]);
    const t = setTimeout(() => {
      reactionTimersRef.current.delete(id);
      setReactions((prev) => prev.filter((r) => r.id !== id));
    }, 2800);
    reactionTimersRef.current.set(id, t);
    engineRef.current?.broadcastData({ kind: 'reaction', id, emoji: clean, at: now });
  }, []);

  const toggleRaiseHand = useCallback(() => {
    if (!currentCallRef.current) return;
    const myPeer = peerIdRef.current;
    const now = Date.now();
    const nextRaised = !raisedHandsRef.current[myPeer];
    setRaisedHands((prev) => {
      if (nextRaised) return { ...prev, [myPeer]: now };
      const next = { ...prev };
      delete next[myPeer];
      return next;
    });
    engineRef.current?.broadcastData({ kind: 'hand', raised: nextRaised, at: now });
  }, []);

  const isHandRaised = Boolean(raisedHands[peerIdRef.current]);

  const value = useMemo<CallContextValue>(
    () => ({
      activeCalls,
      incomingCall,
      currentCall,
      peerId: peerIdRef.current,
      media,
      minimized,
      docked,
      deafened,
      pttEnabled,
      pttActive,
      pttKey,
      peerVolumes,
      captionsEnabled,
      captionTranslateTo,
      captionSpokenLang,
      captionShowOriginal,
      captions,
      captionNotice,
      savingTranscript,
      reactions,
      raisedHands,
      isHandRaised,
      busy,
      error,
      inviteLink,
      isHost,
      isModerator,
      waitingParticipants,
      greenRoom,
      callNotice,
      setMinimized,
      setDocked,
      dismissError: () => setError(null),
      openGreenRoom,
      closeGreenRoom,
      confirmGreenRoom,
      startCall,
      startVoiceRoom,
      copyInviteLink,
      revokeInviteLink,
      setRoomLocked,
      setWaitingRoom,
      admitGuest,
      admitAllGuests,
      denyGuest,
      muteParticipant,
      muteAllParticipants,
      setCoHost,
      kickParticipant,
      reconnectCall,
      joinCall,
      declineCall,
      leaveCall,
      toggleMute,
      toggleDeafen,
      toggleVideo,
      toggleScreenShare,
      switchCamera,
      selectDevice,
      setNoiseSuppression,
      setPeerVolume,
      setPttEnabled,
      setPttKey,
      toggleCaptions,
      setCaptionTranslateTo,
      setCaptionSpokenLang,
      setCaptionShowOriginal,
      saveTranscriptToSpace,
      sendReaction,
      toggleRaiseHand,
      activeCallForVault,
      activeCallsForVault,
    }),
    [
      activeCalls,
      incomingCall,
      currentCall,
      media,
      minimized,
      docked,
      deafened,
      pttEnabled,
      pttActive,
      pttKey,
      peerVolumes,
      captionsEnabled,
      captionTranslateTo,
      captionSpokenLang,
      captionShowOriginal,
      captions,
      captionNotice,
      savingTranscript,
      reactions,
      raisedHands,
      isHandRaised,
      busy,
      error,
      inviteLink,
      isHost,
      isModerator,
      waitingParticipants,
      greenRoom,
      callNotice,
      openGreenRoom,
      closeGreenRoom,
      confirmGreenRoom,
      startCall,
      startVoiceRoom,
      copyInviteLink,
      revokeInviteLink,
      setRoomLocked,
      setWaitingRoom,
      admitGuest,
      admitAllGuests,
      denyGuest,
      muteParticipant,
      muteAllParticipants,
      setCoHost,
      kickParticipant,
      reconnectCall,
      joinCall,
      declineCall,
      leaveCall,
      toggleMute,
      toggleDeafen,
      toggleVideo,
      toggleScreenShare,
      switchCamera,
      selectDevice,
      setNoiseSuppression,
      setPeerVolume,
      setPttEnabled,
      setPttKey,
      toggleCaptions,
      setCaptionTranslateTo,
      setCaptionSpokenLang,
      setCaptionShowOriginal,
      saveTranscriptToSpace,
      sendReaction,
      toggleRaiseHand,
      activeCallForVault,
      activeCallsForVault,
    ],
  );

  return <CallContext.Provider value={value}>{children}</CallContext.Provider>;
}

export function useCalls(): CallContextValue {
  const ctx = useContext(CallContext);
  if (!ctx) throw new Error('useCalls must be used inside CallProvider');
  return ctx;
}
