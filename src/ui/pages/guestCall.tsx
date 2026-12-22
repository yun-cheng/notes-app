import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useParams } from 'react-router';
import {
  CallEventStream,
  fetchPublicCall,
  isFatalCallStatus,
  joinPublicCall,
  leavePublicCall,
  postPublicCallSignal,
  publicCallTranscribeStreamUrl,
  transcribePublicCallChunk,
  translatePublicCallCaption,
  updatePublicCallState,
} from '../../calls/api';
import {
  CAPTION_SPOKEN_LANGUAGES,
  CAPTION_TRANSLATE_LANGUAGES,
  captionLangBadge,
  type CallCaptionEntry,
  type CallCaptionsEngine,
} from '../../calls/captions';
import type { CallControlPayload, CallSignalEvent, IceServerEntry, PublicCallParticipant, PublicCallSession } from '../../calls/protocol';
import type { CallEngine, CallMediaSnapshot, InitMediaOptions } from '../../calls/webrtc';
import { formatCallTimer } from '../../domain/calls';
import { CALL_REACTION_EMOJIS, type CallReactionBurst } from '../../state/CallContext';
import { CallGreenRoomPreview, type GreenRoomPrefs } from '../CallGreenRoom';
import { Icon } from '../Icon';
import { languageOptionLabel } from '../translate';

const HEARTBEAT_MS = 12_000;
const NAME_STORAGE_KEY = 'notes-app:guest-call-name';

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
    return `g-${crypto.randomUUID().slice(0, 12)}`;
  }
  return `g-${Math.random().toString(36).slice(2, 12)}`;
}

function StreamVideo({
  stream,
  muted,
  mirror,
  fit,
  className,
}: {
  stream: MediaStream | null;
  muted?: boolean;
  mirror?: boolean;
  fit?: boolean;
  className?: string;
}) {
  const ref = useRef<HTMLVideoElement | null>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (el.srcObject !== stream) el.srcObject = stream;
    if (stream) void el.play().catch(() => undefined);
  }, [stream]);
  return (
    <video
      ref={ref}
      className={`${className ?? 'call-tile__video'}${mirror ? ' is-mirrored' : ''}${fit ? ' is-fit' : ''}`}
      autoPlay
      playsInline
      muted={muted}
    />
  );
}

function RemoteAudio({ stream, sinkId }: { stream: MediaStream; sinkId: string }) {
  const ref = useRef<HTMLAudioElement | null>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (el.srcObject !== stream) el.srcObject = stream;
    void el.play().catch(() => undefined);
  }, [stream]);
  useEffect(() => {
    const el = ref.current as (HTMLAudioElement & { setSinkId?: (id: string) => Promise<void> }) | null;
    if (el && sinkId && typeof el.setSinkId === 'function') {
      void el.setSinkId(sinkId).catch(() => undefined);
    }
  }, [sinkId]);
  return <audio ref={ref} autoPlay playsInline />;
}

function AvatarCircle({ name, picture, size = 72 }: { name: string; picture?: string; size?: number }) {
  const [broken, setBroken] = useState(false);
  const initial = (name.trim()[0] || '?').toUpperCase();
  if (picture && !broken) {
    return (
      <img
        className="call-avatar"
        src={picture}
        alt=""
        width={size}
        height={size}
        style={{ width: size, height: size }}
        referrerPolicy="no-referrer"
        onError={() => setBroken(true)}
      />
    );
  }
  return (
    <span className="call-avatar call-avatar--initial" style={{ width: size, height: size, fontSize: Math.round(size * 0.4) }} aria-hidden="true">
      {initial}
    </span>
  );
}

function hasLiveVideo(stream: MediaStream | null | undefined): boolean {
  if (!stream) return false;
  return stream.getVideoTracks().some((t) => t.readyState === 'live' && t.enabled);
}

function PeerTile({
  participant,
  stream,
  speaking,
  handRaised,
  connectionState,
  isLocal,
  mirror,
  isPinned,
  compact,
  onTogglePin,
}: {
  participant: Pick<PublicCallParticipant, 'name' | 'picture' | 'muted' | 'video' | 'screen' | 'isGuest'>;
  stream: MediaStream | null;
  speaking: boolean;
  handRaised?: boolean;
  connectionState?: RTCPeerConnectionState;
  isLocal?: boolean;
  mirror?: boolean;
  isPinned?: boolean;
  compact?: boolean;
  onTogglePin?: () => void;
}) {
  const showVideo = (participant.video || participant.screen) && hasLiveVideo(stream);
  const statusLabel =
    connectionState === 'connecting' || connectionState === 'new'
      ? 'Connecting…'
      : connectionState === 'disconnected'
        ? 'Reconnecting…'
        : null;

  return (
    <div
      className={`call-tile${speaking ? ' is-speaking' : ''}${showVideo ? ' has-video' : ''}${participant.screen ? ' is-screen' : ''}${compact ? ' call-tile--compact' : ''}${isPinned ? ' is-pinned' : ''}`}
      onDoubleClick={
        onTogglePin
          ? (e) => {
              if ((e.target as HTMLElement).closest('button, input')) return;
              onTogglePin();
            }
          : undefined
      }
    >
      {showVideo ? (
        <StreamVideo stream={stream} muted mirror={mirror && !participant.screen} fit={participant.screen} />
      ) : (
        <div className="call-tile__avatar-wrap">
          <AvatarCircle name={participant.name} picture={participant.picture} size={compact ? 52 : 84} />
          {statusLabel && <span className="call-tile__status">{statusLabel}</span>}
        </div>
      )}
      {handRaised && (
        <span className="call-tile__hand" aria-label="Hand raised" title="Hand raised">
          ✋
        </span>
      )}
      <div className="call-tile__label">
        <span>{isLocal ? 'You' : participant.name}</span>
        {participant.screen && <span className="call-tile__badge">Screen</span>}
        {participant.muted && (
          <span className="call-tile__muted" aria-label="Muted" title="Muted">
            <Icon name="micOff" size={13} />
          </span>
        )}
      </div>
      {onTogglePin && (
        <div className="call-tile__tools">
          <button
            type="button"
            className={`call-tile__tool${isPinned ? ' is-pinned' : ''}`}
            aria-pressed={isPinned}
            aria-label={isPinned ? `Unpin ${isLocal ? 'yourself' : participant.name}` : `Pin ${isLocal ? 'yourself' : participant.name}`}
            title={isPinned ? 'Unpin' : 'Pin to spotlight'}
            onClick={onTogglePin}
          >
            <Icon name="pin" size={14} />
          </button>
        </div>
      )}
    </div>
  );
}

function useElapsedSeconds(since: number | undefined): number {
  const [secs, setSecs] = useState(() => (since ? Math.max(0, Math.floor((Date.now() - since) / 1000)) : 0));
  useEffect(() => {
    if (!since) {
      setSecs(0);
      return;
    }
    const tick = () => setSecs(Math.max(0, Math.floor((Date.now() - since) / 1000)));
    tick();
    const id = setInterval(tick, 1000);
    return () => clearInterval(id);
  }, [since]);
  return secs;
}

/** Public guest call page (`/call/:token`): lets anyone with the invite link join without signing in. */
export function GuestCallPage() {
  const { token = '' } = useParams();
  const [phase, setPhase] = useState<'loading' | 'lobby' | 'waiting' | 'incall' | 'denied' | 'ended' | 'error'>('loading');
  const [call, setCall] = useState<PublicCallSession | null>(null);
  const [iceServers, setIceServers] = useState<IceServerEntry[]>([{ urls: 'stun:stun.cloudflare.com:3478' }]);
  const [errorMsg, setErrorMsg] = useState<string>('');
  const [callNotice, setCallNotice] = useState<string | null>(null);
  const [name, setName] = useState(() => {
    try {
      return localStorage.getItem(NAME_STORAGE_KEY) ?? '';
    } catch {
      return '';
    }
  });
  const [wantVideo, setWantVideo] = useState(false);
  const [joining, setJoining] = useState(false);
  const [media, setMedia] = useState<CallMediaSnapshot>(EMPTY_MEDIA);
  const [showSafety, setShowSafety] = useState(false);
  const [showDevices, setShowDevices] = useState(false);
  const [showReactions, setShowReactions] = useState(false);
  const [captionsEnabled, setCaptionsEnabled] = useState(false);
  const [captionSpokenLang, setCaptionSpokenLang] = useState('');
  const [captionTranslateTo, setCaptionTranslateTo] = useState('');
  const [captions, setCaptions] = useState<CallCaptionEntry[]>([]);
  const [reactions, setReactions] = useState<CallReactionBurst[]>([]);
  const [raisedHands, setRaisedHands] = useState<Record<string, number>>({});
  const [pinnedId, setPinnedId] = useState<string | null>(null);
  const [dismissedAutoSpot, setDismissedAutoSpot] = useState<string | null>(null);

  const peerIdRef = useRef<string>(makePeerId());
  const pendingPrefsRef = useRef<GreenRoomPrefs | null>(null);
  const webrtcStartedRef = useRef(false);
  const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const engineRef = useRef<CallEngine | null>(null);
  const captionsEngineRef = useRef<CallCaptionsEngine | null>(null);
  const captionsEnabledRef = useRef(captionsEnabled);
  captionsEnabledRef.current = captionsEnabled;
  const captionSpokenLangRef = useRef(captionSpokenLang);
  captionSpokenLangRef.current = captionSpokenLang;
  const captionTranslateToRef = useRef(captionTranslateTo);
  captionTranslateToRef.current = captionTranslateTo;
  const mountedRef = useRef(true);
  const joinGenRef = useRef(0);
  const pendingSignalsRef = useRef<CallSignalEvent[]>([]);
  const callRef = useRef<PublicCallSession | null>(null);
  callRef.current = call;
  const raisedHandsRef = useRef<Record<string, number>>({});
  raisedHandsRef.current = raisedHands;
  const reactionTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const lastReactionSentRef = useRef(0);
  const streamRef = useRef<CallEventStream<PublicCallSession> | null>(null);
  const heartbeatRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const inCallRef = useRef(false);
  inCallRef.current = phase === 'incall' || phase === 'waiting';

  const flashNotice = useCallback((msg: string) => {
    if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
    setCallNotice(msg);
    noticeTimerRef.current = setTimeout(() => {
      noticeTimerRef.current = null;
      setCallNotice(null);
    }, 4000);
  }, []);

  const teardown = useCallback(() => {
    joinGenRef.current++;
    webrtcStartedRef.current = false;
    pendingSignalsRef.current = [];
    if (noticeTimerRef.current) {
      clearTimeout(noticeTimerRef.current);
      noticeTimerRef.current = null;
    }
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
    if (captionsEngineRef.current) {
      captionsEngineRef.current.destroy();
      captionsEngineRef.current = null;
    }
    for (const timer of reactionTimersRef.current.values()) clearTimeout(timer);
    reactionTimersRef.current.clear();
    raisedHandsRef.current = {};
    setCaptionsEnabled(false);
    setCaptions([]);
    setReactions([]);
    setRaisedHands({});
    setShowReactions(false);
    setCallNotice(null);
    setMedia(EMPTY_MEDIA);
    setJoining(false);
  }, []);

  // Load lobby metadata and preload WebRTC/captions chunks so joining/admission doesn't race incoming offers.
  useEffect(() => {
    let active = true;
    setPhase('loading');
    void import('../../calls/webrtc').catch(() => undefined);
    void import('../../calls/captions').catch(() => undefined);
    fetchPublicCall(token)
      .then((res) => {
        if (!active) return;
        callRef.current = res.call;
        setCall(res.call);
        setIceServers(res.iceServers);
        setWantVideo(res.call.kind === 'video');
        setPhase(res.call.state === 'ended' ? 'ended' : 'lobby');
      })
      .catch((err) => {
        if (!active) return;
        setErrorMsg(err instanceof Error ? err.message : 'This call link is invalid or has expired.');
        setPhase('error');
      });
    return () => {
      active = false;
    };
  }, [token]);

  // Leave cleanly on tab close / unmount (both pagehide for Safari/bfcache and beforeunload).
  useEffect(() => {
    mountedRef.current = true;
    const onUnload = () => {
      if (inCallRef.current && token) {
        void leavePublicCall(token, peerIdRef.current, true);
      }
    };
    window.addEventListener('beforeunload', onUnload);
    window.addEventListener('pagehide', onUnload);
    return () => {
      mountedRef.current = false;
      window.removeEventListener('beforeunload', onUnload);
      window.removeEventListener('pagehide', onUnload);
      if (inCallRef.current && token) void leavePublicCall(token, peerIdRef.current, true);
      teardown();
    };
  }, [teardown, token]);

  const startGuestWebRtc = useCallback(
    async (session: PublicCallSession, myPeer: string, cleanName: string, prefs: GreenRoomPrefs, gen: number) => {
      if (webrtcStartedRef.current || !token || !mountedRef.current || gen !== joinGenRef.current) return;
      webrtcStartedRef.current = true;
      setPhase('incall');

      const [{ CallEngine }, { CallCaptionsEngine }] = await Promise.all([
        import('../../calls/webrtc'),
        import('../../calls/captions'),
      ]);
      if (!webrtcStartedRef.current || !mountedRef.current || gen !== joinGenRef.current) return;

      const webrtc = new CallEngine(
        myPeer,
        iceServers,
        async (toPeer, kind, payload) => {
          await postPublicCallSignal(token, { fromPeer: myPeer, toPeer, kind, payload });
        },
        (snap) => {
          if (mountedRef.current && gen === joinGenRef.current) setMedia(snap);
        },
        {
          refreshIceServers: () => fetchPublicCall(token).then((r) => r.iceServers),
          onNetworkHandoff: () => streamRef.current?.reconnectNow(),
          onMediaStateChange: (state) => {
            if (webrtcStartedRef.current && mountedRef.current && gen === joinGenRef.current) {
              void updatePublicCallState(token, myPeer, state).catch(() => undefined);
            }
          },
        },
      );

      const capEngine = new CallCaptionsEngine({
        myPeerId: myPeer,
        myName: cleanName,
        sendCaption: async (payload) => {
          const deliveredP2P = webrtc.broadcastCaption(payload as unknown as Record<string, unknown>);
          if (!deliveredP2P && payload.final) {
            await postPublicCallSignal(token, { fromPeer: myPeer, kind: 'caption', payload });
          }
        },
        streamTranscribeUrl: (lang) => publicCallTranscribeStreamUrl(token, myPeer, lang),
        transcribeChunk: (wav, lang) => transcribePublicCallChunk(token, myPeer, wav, lang),
        translateText: (text, to, from) => translatePublicCallCaption(token, myPeer, { text, to, from }),
        onChange: (entries) => {
          if (mountedRef.current && gen === joinGenRef.current) setCaptions(entries);
        },
      });
      capEngine.setSpokenLang(captionSpokenLangRef.current);
      capEngine.setTranslateTo(captionTranslateToRef.current);
      webrtc.setCaptionListener((fromPeer, payload) => {
        const speaker = callRef.current?.participants.find((p) => p.peerId === fromPeer)?.name ?? 'Participant';
        captionsEngineRef.current?.handleIncomingCaption(fromPeer, speaker, payload);
      });
      webrtc.setDataListener((fromPeer, payload) => {
        if (!mountedRef.current || gen !== joinGenRef.current) return;
        const kind = payload.kind;
        if (kind === 'reaction') {
          const emoji = typeof payload.emoji === 'string' ? payload.emoji.trim().slice(0, 8) : '';
          if (!emoji) return;
          const rawId = typeof payload.id === 'string' && payload.id ? payload.id : `${Date.now()}`;
          const id = `${fromPeer}:${rawId}`;
          const at = typeof payload.at === 'number' && Number.isFinite(payload.at) ? payload.at : Date.now();
          const speaker = callRef.current?.participants.find((p) => p.peerId === fromPeer)?.name ?? 'Participant';
          setReactions((prev) => (prev.some((r) => r.id === id) ? prev : [...prev.slice(-15), { id, peerId: fromPeer, speaker, emoji, at }]));
          const t = setTimeout(() => {
            reactionTimersRef.current.delete(id);
            setReactions((prev) => prev.filter((r) => r.id !== id));
          }, 2800);
          reactionTimersRef.current.set(id, t);
        } else if (kind === 'hand') {
          const raised = payload.raised === true;
          const at = typeof payload.at === 'number' && Number.isFinite(payload.at) ? payload.at : Date.now();
          setRaisedHands((prev) => {
            if (raised) return { ...prev, [fromPeer]: at };
            if (!(fromPeer in prev)) return prev;
            const next = { ...prev };
            delete next[fromPeer];
            return next;
          });
        }
      });
      webrtc.setDataChannelOpenListener((remotePeer) => {
        const raisedAt = raisedHandsRef.current[myPeer];
        if (raisedAt) {
          webrtc.sendDataToPeer(remotePeer, { kind: 'hand', raised: true, at: raisedAt });
        }
      });

      const initOpts: InitMediaOptions = {
        startMuted: prefs.muted,
        noiseSuppression: prefs.noiseSuppression,
        audioInputId: prefs.audioInputId,
        videoInputId: prefs.videoInputId,
        audioOutputId: prefs.audioOutputId,
      };
      const actual = await webrtc.initMedia(prefs.video, initOpts);
      if (!webrtcStartedRef.current || !mountedRef.current || gen !== joinGenRef.current) {
        webrtc.destroy();
        capEngine.destroy();
        return;
      }
      void updatePublicCallState(token, myPeer, { muted: actual.muted, video: actual.video, screen: false }).catch(() => undefined);
      webrtc.syncParticipants(callRef.current?.participants ?? session.participants);
      engineRef.current = webrtc;
      captionsEngineRef.current = capEngine;
      if (captionsEnabledRef.current) capEngine.setEnabled(true);
      // Flush any SSE offer/ICE/control/caption signals that arrived while WebRTC/media initialized (in exact order).
      const queued = pendingSignalsRef.current.splice(0);
      for (const sig of queued) {
        if (!mountedRef.current || gen !== joinGenRef.current) break;
        if (sig.kind === 'caption') {
          const speaker = callRef.current?.participants.find((p) => p.peerId === sig.fromPeer)?.name ?? 'Participant';
          capEngine.handleIncomingCaption(sig.fromPeer, speaker, sig.payload);
        } else if (sig.kind === 'control') {
          const ctrl = sig.payload as CallControlPayload | null;
          if (ctrl?.action === 'mute') {
            void webrtc.setMuted(true).then((muted) => {
              void updatePublicCallState(token, myPeer, { muted }).catch(() => undefined);
            });
            flashNotice(ctrl.by ? `Muted by ${ctrl.by}` : 'Muted by host');
          }
        } else {
          void webrtc.handleSignal(sig);
        }
      }
    },
    [flashNotice, iceServers, token],
  );

  const onJoin = async (prefs: GreenRoomPrefs) => {
    const cleanName = name.trim();
    if (!cleanName || joining || !token) return;
    setJoining(true);
    setErrorMsg('');
    try {
      localStorage.setItem(NAME_STORAGE_KEY, cleanName);
    } catch {
      // Ignore storage failures.
    }
    const gen = ++joinGenRef.current;
    pendingSignalsRef.current = [];
    const myPeer = makePeerId();
    peerIdRef.current = myPeer;
    pendingPrefsRef.current = prefs;
    try {
      const session = await joinPublicCall(token, cleanName, myPeer, { video: prefs.video, muted: prefs.muted });
      if (!mountedRef.current || gen !== joinGenRef.current) {
        void leavePublicCall(token, myPeer, true);
        return;
      }
      callRef.current = session;
      setCall(session);
      const selfRow = session.participants.find((p) => p.peerId === myPeer);
      const isWaiting = selfRow?.state === 'waiting';

      const stream = CallEventStream.forGuest(
        token,
        myPeer,
        (next) => {
          if (!mountedRef.current || gen !== joinGenRef.current) return;
          callRef.current = next;
          setCall(next);
          const me = next.participants.find((p) => p.peerId === myPeer);
          if (next.state === 'ended' || me?.state === 'left') {
            teardown();
            setPhase('ended');
            return;
          }
          if (me?.state === 'declined') {
            teardown();
            setPhase('denied');
            return;
          }
          if (me?.state === 'joined' && !webrtcStartedRef.current && pendingPrefsRef.current) {
            void startGuestWebRtc(next, myPeer, cleanName, pendingPrefsRef.current, gen);
          }
          const activeSet = new Set(next.participants.filter((p) => p.state === 'joined').map((p) => p.peerId));
          setRaisedHands((prev) => {
            const keys = Object.keys(prev);
            if (keys.length === 0) return prev;
            const kept: Record<string, number> = {};
            let changed = false;
            for (const k of keys) {
              if (k === myPeer || activeSet.has(k)) kept[k] = prev[k];
              else changed = true;
            }
            return changed ? kept : prev;
          });
          engineRef.current?.syncParticipants(next.participants);
        },
        (sig) => {
          if (!mountedRef.current || gen !== joinGenRef.current) return;
          if (sig.kind === 'control') {
            const ctrl = sig.payload as CallControlPayload | null;
            if (ctrl?.action === 'denied') {
              teardown();
              setPhase('denied');
              return;
            }
            if (!engineRef.current) {
              pendingSignalsRef.current.push(sig);
              return;
            }
            if (ctrl?.action === 'mute') {
              void engineRef.current.setMuted(true).then((muted) => {
                void updatePublicCallState(token, myPeer, { muted }).catch(() => undefined);
              });
              flashNotice(ctrl.by ? `Muted by ${ctrl.by}` : 'Muted by host');
            }
            return;
          }
          if (!engineRef.current) {
            // Buffer offer/answer/ice/caption signals arriving before WebRTC finishes initializing so
            // impolite hosts never deadlock in have-local-offer waiting on dropped initial offers.
            if (pendingSignalsRef.current.length < 200) pendingSignalsRef.current.push(sig);
            return;
          }
          if (sig.kind === 'caption') {
            const speaker = callRef.current?.participants.find((p) => p.peerId === sig.fromPeer)?.name ?? 'Participant';
            captionsEngineRef.current?.handleIncomingCaption(sig.fromPeer, speaker, sig.payload);
            return;
          }
          void engineRef.current.handleSignal(sig);
        },
      );
      streamRef.current = stream;
      stream.start();

      heartbeatRef.current = setInterval(() => {
        void updatePublicCallState(token, myPeer, {}).catch((err) => {
          if (mountedRef.current && gen === joinGenRef.current && isFatalCallStatus(err)) {
            teardown();
            setPhase('ended');
          }
        });
      }, HEARTBEAT_MS);

      if (isWaiting) {
        setPhase('waiting');
      } else {
        await startGuestWebRtc(session, myPeer, cleanName, prefs, gen);
      }
    } catch (err) {
      if (!mountedRef.current || gen !== joinGenRef.current) return;
      teardown();
      setErrorMsg(err instanceof Error ? err.message : 'Could not join the call.');
      setPhase('lobby');
    } finally {
      if (mountedRef.current && gen === joinGenRef.current) setJoining(false);
    }
  };

  const onLeave = async () => {
    teardown();
    setPhase('ended');
    if (token) {
      await leavePublicCall(token, peerIdRef.current).catch(() => undefined);
    }
  };

  const toggleMute = async () => {
    const webrtc = engineRef.current;
    if (!webrtc || !token) return;
    const muted = await webrtc.setMuted(!webrtc.snapshot().muted);
    void updatePublicCallState(token, peerIdRef.current, { muted }).catch(() => undefined);
  };

  const toggleVideo = async () => {
    const webrtc = engineRef.current;
    if (!webrtc || !token) return;
    const video = await webrtc.setVideo(!webrtc.snapshot().video);
    void updatePublicCallState(token, peerIdRef.current, { video }).catch(() => undefined);
  };

  const sendReaction = (emoji: string) => {
    const clean = emoji.trim().slice(0, 8);
    if (!clean) return;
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
  };

  const toggleRaiseHand = () => {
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
  };

  const isHandRaised = Boolean(raisedHands[peerIdRef.current]);

  const toggleScreen = async () => {
    const webrtc = engineRef.current;
    if (!webrtc || !token) return;
    const screen = await webrtc.toggleScreenShare();
    void updatePublicCallState(token, peerIdRef.current, { screen }).catch(() => undefined);
  };

  const elapsed = useElapsedSeconds(call?.answeredAt);
  const joinedPeers = useMemo(() => (call ? call.participants.filter((p) => p.state === 'joined') : []), [call]);
  const remotePeers = useMemo(() => joinedPeers.filter((p) => p.peerId !== peerIdRef.current), [joinedPeers]);

  useEffect(() => {
    const cap = captionsEngineRef.current;
    if (!cap) return;
    cap.setMuted(media.muted);
    const remotes = new Map<string, { stream: MediaStream; speaker: string }>();
    for (const [pid, stream] of media.remoteStreams) {
      const speaker = call?.participants.find((p) => p.peerId === pid)?.name ?? 'Participant';
      remotes.set(pid, { stream, speaker });
    }
    cap.updateStreams(media.localStream, remotes);
  }, [call, media.localStream, media.muted, media.remoteStreams]);
  const autoSpotId = useMemo(
    () => remotePeers.find((p) => p.screen)?.peerId ?? (media.screen ? 'local' : null),
    [media.screen, remotePeers],
  );
  useEffect(() => {
    if (!autoSpotId || (dismissedAutoSpot && dismissedAutoSpot !== autoSpotId)) {
      setDismissedAutoSpot(null);
    }
  }, [autoSpotId, dismissedAutoSpot]);

  if (phase === 'loading') {
    return (
      <div className="guest-call">
        <div className="guest-call__card">
          <div className="guest-call__sub">Connecting to call…</div>
        </div>
      </div>
    );
  }

  if (phase === 'error' || !call) {
    return (
      <div className="guest-call">
        <div className="guest-call__card">
          <h1 className="guest-call__title">Call not found</h1>
          <p className="guest-call__sub">{errorMsg || 'This call link is invalid or has expired.'}</p>
          <Link className="btn btn--primary" to="/">
            Open Notes
          </Link>
        </div>
      </div>
    );
  }

  if (phase === 'ended') {
    return (
      <div className="guest-call">
        <div className="guest-call__card">
          <AvatarCircle name={call.hostName} picture={call.hostPicture} size={72} />
          <h1 className="guest-call__title">Call ended</h1>
          <p className="guest-call__sub">Your {call.kind} call with {call.hostName} has ended.</p>
          <div className="guest-call__actions">
            {call.state !== 'ended' && (
              <button type="button" className="btn btn--primary" onClick={() => setPhase('lobby')}>
                Rejoin call
              </button>
            )}
            <Link className="btn" to="/">
              Open Notes
            </Link>
          </div>
        </div>
      </div>
    );
  }

  if (phase === 'denied') {
    return (
      <div className="guest-call">
        <div className="guest-call__card">
          <AvatarCircle name={call.hostName} picture={call.hostPicture} size={72} />
          <h1 className="guest-call__title">Request declined</h1>
          <p className="guest-call__sub">{call.hostName} declined your request to join this call.</p>
          <div className="guest-call__actions">
            <Link className="btn btn--primary" to="/">
              Open Notes
            </Link>
          </div>
        </div>
      </div>
    );
  }

  if (phase === 'waiting') {
    return (
      <div className="guest-call">
        <div className="guest-call__card" role="status" aria-live="polite">
          <div className="call-waiting__pulse">
            <AvatarCircle name={call.hostName} picture={call.hostPicture} size={80} />
          </div>
          <h1 className="guest-call__title">Waiting to be admitted…</h1>
          <p className="guest-call__sub">
            {call.hostName} has been notified that <strong>{name.trim()}</strong> wants to join. You’ll connect automatically once approved.
          </p>
          <div className="guest-call__actions">
            <button
              type="button"
              className="btn"
              onClick={() => {
                teardown();
                setPhase('lobby');
                if (token) void leavePublicCall(token, peerIdRef.current).catch(() => undefined);
              }}
            >
              Cancel
            </button>
          </div>
        </div>
      </div>
    );
  }

  if (phase === 'lobby') {
    const joinedCount = call.joinedCount ?? call.participants.filter((p) => p.state === 'joined').length;
    const submitLabel = call.waitingRoom
      ? 'Ask to join'
      : wantVideo
        ? 'Join video call'
        : 'Join voice call';
    return (
      <div className="guest-call">
        <div className="guest-call__card guest-call__card--greenroom">
          <div className="guest-call__head">
            <AvatarCircle name={call.hostName} picture={call.hostPicture} size={56} />
            <div>
              <h1 className="guest-call__title">
                {call.hostName} invited you to a {call.kind} call
              </h1>
              <p className="guest-call__sub">
                {joinedCount === 1 ? '1 person waiting in the call' : `${joinedCount} people in the call`} · End-to-end encrypted
                {call.waitingRoom ? ' · Host approval required' : ''}
              </p>
            </div>
          </div>

          <CallGreenRoomPreview
            initialVideo={wantVideo}
            displayName={name.trim() || 'Guest'}
            locked={Boolean(call.locked)}
            submitLabel={submitLabel}
            submitIcon={wantVideo ? 'video' : 'phone'}
            busy={joining}
            disabled={!name.trim()}
            onConfirm={(prefs) => void onJoin(prefs)}
            extraFields={
              <>
                <label className="guest-call__field">
                  <span>Your name</span>
                  <input
                    type="text"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    placeholder="Enter your name"
                    maxLength={40}
                    required
                    autoFocus
                  />
                </label>
                {errorMsg && (
                  <div className="guest-call__err" role="alert">
                    {errorMsg}
                  </div>
                )}
              </>
            }
          />
        </div>
      </div>
    );
  }

  // Active guest call stage (mirrors CallOverlay).
  const isGroup = remotePeers.length > 1;
  const localParticipant = {
    name: name.trim() || 'You',
    isGuest: true,
    muted: media.muted,
    video: media.video,
    screen: media.screen,
  };
  const showSelfPip = !isGroup && (media.video || media.screen) && hasLiveVideo(media.localStream);
  const gridClass = joinedPeers.length <= 2 ? 'call-grid--2' : joinedPeers.length <= 4 ? 'call-grid--4' : 'call-grid--many';
  const validPinnedId =
    pinnedId && (pinnedId === 'local' || remotePeers.some((p) => p.peerId === pinnedId)) ? pinnedId : null;
  const spotlightId =
    isGroup && remotePeers.length >= 1
      ? (validPinnedId ?? (autoSpotId && autoSpotId !== dismissedAutoSpot ? autoSpotId : null))
      : null;
  const togglePin = (id: string) => {
    if (spotlightId === id) {
      setPinnedId(null);
      if (autoSpotId === id) setDismissedAutoSpot(id);
    } else {
      setPinnedId(id);
    }
  };
  const groupTileIds = [...remotePeers.map((p) => p.peerId), 'local'];
  const renderStageTile = (id: string, options?: { isPinned?: boolean; compact?: boolean; allowPin?: boolean }) => {
    const onTogglePin = options?.allowPin ? () => togglePin(id) : undefined;
    if (id === 'local') {
      return (
        <PeerTile
          key="local"
          participant={localParticipant}
          stream={media.localStream}
          speaking={media.speakingPeers.has('local')}
          handRaised={isHandRaised}
          isLocal
          mirror
          isPinned={options?.isPinned}
          compact={options?.compact}
          onTogglePin={onTogglePin}
        />
      );
    }
    const p = remotePeers.find((peer) => peer.peerId === id);
    if (!p) return null;
    return (
      <PeerTile
        key={p.peerId}
        participant={p}
        stream={media.remoteStreams.get(p.peerId) ?? null}
        speaking={media.speakingPeers.has(p.peerId)}
        handRaised={Boolean(raisedHands[p.peerId])}
        connectionState={media.connectionStates.get(p.peerId)}
        isPinned={options?.isPinned}
        compact={options?.compact}
        onTogglePin={onTogglePin}
      />
    );
  };

  return (
    <div className="call-overlay" role="dialog" aria-modal="true" aria-label={`Call with ${call.hostName}`}>
      <div className="sr-only" aria-hidden="true">
        {remotePeers.map((p) => {
          const s = media.remoteStreams.get(p.peerId);
          return s ? <RemoteAudio key={p.peerId} stream={s} sinkId={media.selectedAudioOut} /> : null;
        })}
      </div>

      <header className="call-overlay__top">
        <div className="call-overlay__heading">
          <strong className="call-overlay__space">Call with {call.hostName}</strong>
          <span className="call-overlay__status">
            <span className="call-dot is-live" aria-hidden="true" />
            {call.answeredAt ? formatCallTimer(elapsed) : 'Connecting…'}
            {joinedPeers.length > 1 && ` · ${joinedPeers.length} in call`}
          </span>
        </div>
        <div className="call-overlay__top-actions">
          {media.safetyEmojis && (
            <div className="call-popover-anchor">
              <button
                type="button"
                className="call-safety-pill"
                aria-expanded={showSafety}
                aria-label={`End-to-end encryption code: ${media.safetyEmojis.join(' ')}`}
                onClick={() => {
                  setShowSafety((v) => !v);
                  setShowDevices(false);
                }}
              >
                <Icon name="shield" size={15} />
                <span className="call-safety-pill__emojis">{media.safetyEmojis.join(' ')}</span>
              </button>
              {showSafety && (
                <div className="call-popover" role="dialog" aria-label="Call encryption verification">
                  <div className="call-popover__emojis">{media.safetyEmojis.join(' ')}</div>
                  <p className="call-popover__text">
                    End-to-end encrypted via DTLS-SRTP. If these 4 emoji match on both devices, your call is verified.
                  </p>
                </div>
              )}
            </div>
          )}
        </div>
      </header>

      {(media.notice || callNotice || media.reconnecting) && (
        <div className={`call-notice${media.reconnecting ? ' call-notice--reconnecting' : ''}`} role="status">
          <span>{callNotice ?? media.notice ?? 'Connection unstable — reconnecting…'}</span>
          {media.reconnecting && (
            <button
              type="button"
              className="call-notice__btn"
              onClick={() => void engineRef.current?.restartAllIce('Reconnecting call…', true)}
            >
              <Icon name="sync" size={13} /> Reconnect now
            </button>
          )}
        </div>
      )}

      {Object.keys(raisedHands).length > 0 && (
        <div className="call-hands-queue" role="status" aria-live="polite">
          <span className="call-hands-queue__icon" aria-hidden="true">✋</span>
          <span className="call-hands-queue__names">
            {Object.entries(raisedHands)
              .sort((a, b) => a[1] - b[1])
              .map(([pid]) => (pid === peerIdRef.current ? 'You' : joinedPeers.find((p) => p.peerId === pid)?.name ?? 'Participant'))
              .join(', ')}
          </span>
          {isHandRaised && (
            <button type="button" className="call-hands-queue__lower" onClick={toggleRaiseHand}>
              Lower hand
            </button>
          )}
        </div>
      )}

      <div className="call-stage">
        {!isGroup && remotePeers.length === 1 ? (
          <div className="call-stage__single">
            <PeerTile
              participant={remotePeers[0]}
              stream={media.remoteStreams.get(remotePeers[0].peerId) ?? null}
              speaking={media.speakingPeers.has(remotePeers[0].peerId)}
              handRaised={Boolean(raisedHands[remotePeers[0].peerId])}
              connectionState={media.connectionStates.get(remotePeers[0].peerId)}
            />
          </div>
        ) : spotlightId ? (
          <div className="call-spotlight">
            <div className="call-spotlight__main">
              {renderStageTile(spotlightId, { isPinned: true, allowPin: true })}
            </div>
            <div className="call-strip">
              {groupTileIds
                .filter((id) => id !== spotlightId)
                .map((id) => renderStageTile(id, { compact: true, allowPin: true }))}
            </div>
          </div>
        ) : (
          <div className={`call-grid ${gridClass}`}>
            {groupTileIds.map((id) => renderStageTile(id, { allowPin: remotePeers.length >= 1 }))}
          </div>
        )}

        {showSelfPip && (
          <div className={`call-self-pip${media.speakingPeers.has('local') ? ' is-speaking' : ''}`}>
            <StreamVideo
              stream={media.localStream}
              muted
              mirror={!media.screen}
              fit={media.screen}
              className="call-self-pip__video"
            />
            {isHandRaised && <span className="call-tile__hand" aria-label="Hand raised">✋</span>}
            <span className="call-self-pip__tag">{media.screen ? 'Sharing screen' : 'You'}</span>
          </div>
        )}

        {reactions.length > 0 && (
          <div className="call-reactions-layer" aria-hidden="true">
            {reactions.map((r) => {
              let hash = 0;
              for (let i = 0; i < r.id.length; i += 1) hash = (hash * 31 + r.id.charCodeAt(i)) | 0;
              return (
                <div
                  key={r.id}
                  className="call-reaction-float"
                  style={{ left: `${14 + (Math.abs(hash) % 72)}%` }}
                >
                  <span className="call-reaction-float__emoji">{r.emoji}</span>
                  <span className="call-reaction-float__who">{r.speaker}</span>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {captionsEnabled && (
        <div className="call-captions" role="region" aria-label="Live captions" aria-live="polite">
          <div className="call-captions__bar">
            <span className="call-captions__pill">
              <Icon name="captions" size={13} />
              <span>CC</span>
            </span>
            <label className="call-captions__lang" title="Speaker's original language">
              <Icon name="mic" size={13} />
              <select
                aria-label="Speaker language"
                value={captionSpokenLang}
                onChange={(e) => {
                  const next = e.target.value;
                  setCaptionSpokenLang(next);
                  captionsEngineRef.current?.setSpokenLang(next);
                }}
              >
                {CAPTION_SPOKEN_LANGUAGES.map((opt) => (
                  <option key={opt.code || 'auto'} value={opt.code}>
                    {opt.code ? languageOptionLabel(opt.code) : opt.label}
                  </option>
                ))}
              </select>
            </label>
            <label className="call-captions__lang" title="Translate captions into">
              <Icon name="translate" size={13} />
              <select
                aria-label="Translate captions to"
                value={captionTranslateTo}
                onChange={(e) => {
                  const next = e.target.value;
                  setCaptionTranslateTo(next);
                  captionsEngineRef.current?.setTranslateTo(next);
                }}
              >
                {CAPTION_TRANSLATE_LANGUAGES.map((opt) => (
                  <option key={opt.code || 'off'} value={opt.code}>
                    {opt.code ? `→ ${languageOptionLabel(opt.code)}` : 'Original'}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <div className="call-captions__lines">
            {captions.length === 0 ? (
              <div className="call-captions__empty">
                {captionTranslateTo
                  ? `Listening… live translation (${captionLangBadge(captionTranslateTo)}) ready`
                  : 'Listening for speech…'}
              </div>
            ) : (
              captions.slice(-3).map((line) => {
                const hasTranslation = Boolean(line.translated && line.translated !== line.text);
                return (
                  <div key={line.id} className={`call-captions__line${line.final ? '' : ' is-draft'}`}>
                    <div className="call-captions__meta">
                      <strong>{line.isLocal ? 'You' : line.speaker}</strong>
                    </div>
                    <div className="call-captions__text">{hasTranslation ? line.translated : line.text}</div>
                    {hasTranslation && <div className="call-captions__orig">{line.text}</div>}
                  </div>
                );
              })
            )}
          </div>
        </div>
      )}

      <footer className="call-controls">
        <button
          type="button"
          className={`call-ctrl${media.muted ? ' is-off' : ''}`}
          aria-pressed={media.muted}
          aria-label={media.muted ? 'Unmute microphone' : 'Mute microphone'}
          onClick={() => void toggleMute()}
        >
          <Icon name={media.muted ? 'micOff' : 'mic'} size={22} />
          <span>{media.muted ? 'Unmute' : 'Mute'}</span>
        </button>

        <button
          type="button"
          className={`call-ctrl${media.video ? ' is-on' : ''}`}
          aria-pressed={media.video}
          aria-label={media.video ? 'Turn camera off' : 'Turn camera on'}
          onClick={() => void toggleVideo()}
        >
          <Icon name={media.video ? 'video' : 'videoOff'} size={22} />
          <span>{media.video ? 'Camera' : 'Camera off'}</span>
        </button>

        {media.devices.videoInputs.length > 1 && media.video && (
          <button type="button" className="call-ctrl" aria-label="Switch camera" onClick={() => void engineRef.current?.switchCamera()}>
            <Icon name="repeat" size={22} />
            <span>Flip</span>
          </button>
        )}

        <button
          type="button"
          className={`call-ctrl${media.screen ? ' is-active' : ''}`}
          aria-pressed={media.screen}
          aria-label={media.screen ? 'Stop screen sharing' : 'Share screen'}
          onClick={() => void toggleScreen()}
        >
          <Icon name="screenShare" size={22} />
          <span>{media.screen ? 'Stop share' : 'Share'}</span>
        </button>

        <button
          type="button"
          className={`call-ctrl${captionsEnabled ? ' is-active' : ''}`}
          aria-pressed={captionsEnabled}
          aria-label={captionsEnabled ? 'Turn off live captions' : 'Turn on live captions'}
          onClick={() => {
            setCaptionsEnabled((prev) => {
              const next = !prev;
              captionsEngineRef.current?.setEnabled(next);
              return next;
            });
          }}
        >
          <Icon name="captions" size={22} />
          <span>{captionsEnabled ? 'CC on' : 'Captions'}</span>
        </button>

        <div className="call-popover-anchor">
          <button
            type="button"
            className={`call-ctrl${showReactions || isHandRaised ? ' is-active' : ''}`}
            aria-expanded={showReactions}
            aria-label="Send reaction or raise hand"
            onClick={() => {
              setShowReactions((v) => !v);
              setShowDevices(false);
              setShowSafety(false);
            }}
          >
            <span className="call-ctrl__emoji" aria-hidden="true">{isHandRaised ? '✋' : '😊'}</span>
            <span>{isHandRaised ? 'Hand up' : 'React'}</span>
          </button>
          {showReactions && (
            <div className="call-popover call-popover--up call-react-bar" role="dialog" aria-label="Call reactions">
              <div className="call-react-bar__emojis">
                {CALL_REACTION_EMOJIS.map((emoji) => (
                  <button
                    key={emoji}
                    type="button"
                    className="call-react-bar__btn"
                    aria-label={`React with ${emoji}`}
                    onClick={() => {
                      sendReaction(emoji);
                      setShowReactions(false);
                    }}
                  >
                    {emoji}
                  </button>
                ))}
              </div>
              <button
                type="button"
                className={`call-react-bar__hand${isHandRaised ? ' is-raised' : ''}`}
                aria-pressed={isHandRaised}
                onClick={() => {
                  toggleRaiseHand();
                  setShowReactions(false);
                }}
              >
                <span>✋</span>
                <span>{isHandRaised ? 'Lower hand' : 'Raise hand'}</span>
              </button>
            </div>
          )}
        </div>

        <div className="call-popover-anchor">
          <button
            type="button"
            className={`call-ctrl${showDevices ? ' is-active' : ''}`}
            aria-expanded={showDevices}
            aria-label="Audio and video devices"
            onClick={() => {
              setShowDevices((v) => !v);
              setShowSafety(false);
              setShowReactions(false);
            }}
          >
            <Icon name="settings" size={22} />
            <span>Devices</span>
          </button>
          {showDevices && (
            <div className="call-popover call-popover--up" role="dialog" aria-label="Call devices">
              <label className="call-device-field">
                <span>Microphone</span>
                <select value={media.selectedAudioIn} onChange={(e) => void engineRef.current?.selectDevice('audioinput', e.target.value)}>
                  {media.devices.audioInputs.length === 0 && <option value="">Default microphone</option>}
                  {media.devices.audioInputs.map((d, i) => (
                    <option key={d.deviceId || i} value={d.deviceId}>
                      {d.label || `Microphone ${i + 1}`}
                    </option>
                  ))}
                </select>
              </label>
              <label className="call-device-field">
                <span>Camera</span>
                <select value={media.selectedVideoIn} onChange={(e) => void engineRef.current?.selectDevice('videoinput', e.target.value)}>
                  {media.devices.videoInputs.length === 0 && <option value="">Default camera</option>}
                  {media.devices.videoInputs.map((d, i) => (
                    <option key={d.deviceId || i} value={d.deviceId}>
                      {d.label || `Camera ${i + 1}`}
                    </option>
                  ))}
                </select>
              </label>
            </div>
          )}
        </div>

        <button type="button" className="call-ctrl call-ctrl--end" aria-label="Leave call" onClick={() => void onLeave()}>
          <Icon name="phoneOff" size={22} />
          <span>Leave</span>
        </button>
      </footer>
    </div>
  );
}
