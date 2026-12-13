import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  CallEventStream,
  callInviteUrl,
  createCallInvite,
  declineCallSession,
  fetchActiveCalls,
  fetchIceServers,
  joinCallSession,
  kickCallParticipant,
  leaveCallSession,
  postCallSignal,
  revokeCallInvite,
  startCallSession,
  updateCallMediaState,
} from '../calls/api';
import type { CallSession } from '../calls/protocol';
import type { CallEngine, CallMediaSnapshot, CallRingtone } from '../calls/webrtc';
import { canWriteIn } from '../domain/access';
import { callCardId, callPresentation, type CallInfo, type CallKind, type CallOutcome } from '../domain/calls';
import { useCardsSelect, useServices } from './CardsContext';
import { trackEvent } from './telemetry';

const HEARTBEAT_MS = 12_000;
const ACTIVE_POLL_MS = 15_000;

const EMPTY_MEDIA: CallMediaSnapshot = {
  localStream: null,
  remoteStreams: new Map(),
  connectionStates: new Map(),
  speakingPeers: new Set(),
  quality: null,
  rttMs: null,
  muted: false,
  video: false,
  screen: false,
  hasMic: false,
  hasCamera: false,
  safetyEmojis: null,
  devices: { audioInputs: [], videoInputs: [], audioOutputs: [] },
  selectedAudioIn: '',
  selectedVideoIn: '',
  selectedAudioOut: '',
  notice: null,
};

function makePeerId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `p-${crypto.randomUUID().slice(0, 12)}`;
  }
  return `p-${Math.random().toString(36).slice(2, 12)}`;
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
  /** Busy flag while initiating/joining a call. */
  busy: boolean;
  /** Transient error message (e.g., network failure starting a call). */
  error: string | null;
  /** Active invite URL if invite-to-call is enabled on `currentCall`. */
  inviteLink: string | null;
  /** True when the signed-in user started `currentCall` (enables host moderation). */
  isHost: boolean;
  setMinimized: (next: boolean) => void;
  dismissError: () => void;
  startCall: (vaultId: string, kind: CallKind, opts?: { invite?: boolean; postInviteToChat?: boolean }) => Promise<void>;
  copyInviteLink: () => Promise<string | null>;
  revokeInviteLink: () => Promise<void>;
  kickParticipant: (peerId: string) => Promise<void>;
  joinCall: (callId: string, withVideo: boolean) => Promise<void>;
  declineCall: (callId: string) => Promise<void>;
  leaveCall: () => Promise<void>;
  toggleMute: () => Promise<void>;
  toggleVideo: () => Promise<void>;
  toggleScreenShare: () => Promise<void>;
  switchCamera: () => Promise<void>;
  selectDevice: (kind: 'audioinput' | 'videoinput' | 'audiooutput', deviceId: string) => Promise<void>;
  /** Active/ringing call in a given space, if any. */
  activeCallForVault: (vaultId: string) => CallSession | null;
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

  const [activeCalls, setActiveCalls] = useState<CallSession[]>([]);
  const [currentCall, setCurrentCall] = useState<CallSession | null>(null);
  const [media, setMedia] = useState<CallMediaSnapshot>(EMPTY_MEDIA);
  const [minimized, setMinimized] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [declinedIds, setDeclinedIds] = useState<ReadonlySet<string>>(() => new Set());

  const peerIdRef = useRef<string>(makePeerId());
  const sessionGenRef = useRef(0);
  const engineRef = useRef<CallEngine | null>(null);
  const streamRef = useRef<CallEventStream | null>(null);
  const heartbeatRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const ringtoneRef = useRef<CallRingtone | null>(null);
  const currentCallRef = useRef<CallSession | null>(null);
  currentCallRef.current = currentCall;
  const loggedCallsRef = useRef<Set<string>>(new Set());

  /** Persists a structured call-log card in the space once a call ends (deterministic ID prevents duplicates). */
  const recordCallCard = useCallback(
    async (session: CallSession) => {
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
    ringtoneRef.current?.stop();
  }, []);

  const playRingtone = useCallback(async (mode: 'incoming' | 'outgoing') => {
    try {
      if (!ringtoneRef.current) {
        const { CallRingtone } = await import('../calls/webrtc');
        ringtoneRef.current = new CallRingtone();
      }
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
    if (streamRef.current) {
      streamRef.current.stop();
      streamRef.current = null;
    }
    if (engineRef.current) {
      engineRef.current.destroy();
      engineRef.current = null;
    }
    stopRingtone();
    setMedia(EMPTY_MEDIA);
    setMinimized(false);
  }, [stopRingtone]);

  const refreshActive = useCallback(async () => {
    if (!hasSharedSpaces) {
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
  const incomingCall = useMemo(() => {
    if (currentCall) return null;
    return (
      activeCalls.find(
        (c) =>
          c.state === 'ringing' &&
          c.createdBy !== accountId &&
          !declinedIds.has(c.id) &&
          !c.participants.some((p) => p.userId === accountId && (p.state === 'joined' || p.state === 'declined')),
      ) ?? null
    );
  }, [activeCalls, accountId, currentCall, declinedIds]);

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

  // Clean up on unmount or page close.
  useEffect(() => {
    const onBeforeUnload = () => {
      const call = currentCallRef.current;
      if (call && call.state !== 'ended') {
        void leaveCallSession(accountId, call.id, peerIdRef.current, true);
      }
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => {
      window.removeEventListener('beforeunload', onBeforeUnload);
      teardownMedia();
    };
  }, [accountId, teardownMedia]);

  const attachCallSession = useCallback(
    async (session: CallSession, wantVideo: boolean) => {
      teardownMedia();
      const gen = sessionGenRef.current;
      const myPeer = peerIdRef.current;
      setCurrentCall(session);
      setMinimized(false);
      setError(null);

      const [{ CallEngine }, iceServers] = await Promise.all([
        import('../calls/webrtc'),
        fetchIceServers(accountId).catch(() => [{ urls: 'stun:stun.cloudflare.com:3478' }]),
      ]);
      if (gen !== sessionGenRef.current) return;

      const webrtc = new CallEngine(
        myPeer,
        iceServers,
        async (toPeer, kind, payload) => {
          await postCallSignal(accountId, session.id, { fromPeer: myPeer, toPeer, kind, payload });
        },
        (snap) => {
          if (gen === sessionGenRef.current) setMedia(snap);
        },
      );
      engineRef.current = webrtc;

      const actual = await webrtc.initMedia(wantVideo);
      if (gen !== sessionGenRef.current) {
        webrtc.destroy();
        return;
      }
      // Sync initial actual hardware state (e.g., if camera/mic fell back).
      void updateCallMediaState(accountId, session.id, myPeer, { muted: actual.muted, video: actual.video, screen: false }).catch(
        () => undefined,
      );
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
          webrtc.syncParticipants(next.participants);
        },
        (sig) => {
          void webrtc.handleSignal(sig);
        },
      );
      streamRef.current = stream;
      stream.start();

      heartbeatRef.current = setInterval(() => {
        void updateCallMediaState(accountId, session.id, myPeer, {}).catch(() => undefined);
      }, HEARTBEAT_MS);
    },
    [accountId, recordCallCard, refreshActive, teardownMedia],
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
    async (vaultId: string, kind: CallKind, opts?: { invite?: boolean; postInviteToChat?: boolean }) => {
      if (busy || currentCallRef.current) return;
      setBusy(true);
      setError(null);
      peerIdRef.current = makePeerId();
      try {
        const session = await startCallSession(accountId, vaultId, kind, peerIdRef.current, !!opts?.invite);
        trackEvent('call_started');
        if (session.inviteToken) {
          const url = callInviteUrl(session.inviteToken);
          void navigator.clipboard?.writeText?.(url).catch(() => undefined);
          if (opts?.postInviteToChat) void postInviteMessage(session, url);
        }
        await attachCallSession(session, kind === 'video');
        void refreshActive();
      } catch (err) {
        teardownMedia();
        setCurrentCall(null);
        setError(err instanceof Error ? err.message : 'Could not start the call.');
      } finally {
        setBusy(false);
      }
    },
    [accountId, attachCallSession, busy, postInviteMessage, refreshActive, teardownMedia],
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
    async (callId: string, withVideo: boolean) => {
      if (busy || currentCallRef.current) return;
      setBusy(true);
      setError(null);
      peerIdRef.current = makePeerId();
      try {
        const session = await joinCallSession(accountId, callId, peerIdRef.current, { video: withVideo });
        await attachCallSession(session, withVideo);
        void refreshActive();
      } catch (err) {
        teardownMedia();
        setCurrentCall(null);
        setError(err instanceof Error ? err.message : 'Could not join the call.');
        void refreshActive();
      } finally {
        setBusy(false);
      }
    },
    [accountId, attachCallSession, busy, refreshActive, teardownMedia],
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
    const muted = await webrtc.setMuted(!webrtc.snapshot().muted);
    void updateCallMediaState(accountId, call.id, peerIdRef.current, { muted }).catch(() => undefined);
  }, [accountId]);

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

  const activeCallForVault = useCallback(
    (vaultId: string) => activeCalls.find((c) => c.vaultId === vaultId) ?? null,
    [activeCalls],
  );

  const inviteLink = currentCall?.inviteToken ? callInviteUrl(currentCall.inviteToken) : null;
  const isHost = !!currentCall && currentCall.createdBy === accountId;

  const value = useMemo<CallContextValue>(
    () => ({
      activeCalls,
      incomingCall,
      currentCall,
      peerId: peerIdRef.current,
      media,
      minimized,
      busy,
      error,
      inviteLink,
      isHost,
      setMinimized,
      dismissError: () => setError(null),
      startCall,
      copyInviteLink,
      revokeInviteLink,
      kickParticipant,
      joinCall,
      declineCall,
      leaveCall,
      toggleMute,
      toggleVideo,
      toggleScreenShare,
      switchCamera,
      selectDevice,
      activeCallForVault,
    }),
    [
      activeCalls,
      incomingCall,
      currentCall,
      media,
      minimized,
      busy,
      error,
      inviteLink,
      isHost,
      startCall,
      copyInviteLink,
      revokeInviteLink,
      kickParticipant,
      joinCall,
      declineCall,
      leaveCall,
      toggleMute,
      toggleVideo,
      toggleScreenShare,
      switchCamera,
      selectDevice,
      activeCallForVault,
    ],
  );

  return <CallContext.Provider value={value}>{children}</CallContext.Provider>;
}

export function useCalls(): CallContextValue {
  const ctx = useContext(CallContext);
  if (!ctx) throw new Error('useCalls must be used inside CallProvider');
  return ctx;
}
