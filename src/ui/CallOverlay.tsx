import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router';
import {
  CAPTION_SPOKEN_LANGUAGES,
  CAPTION_TRANSLATE_LANGUAGES,
  captionLangBadge,
} from '../calls/captions';
import type { CallParticipant } from '../calls/protocol';
import { formatCallTimer } from '../domain/calls';
import { resolveLockedDisplay } from '../domain/lockedDisplay';
import { useCardsSelect } from '../state/CardsContext';
import { CALL_REACTION_EMOJIS, useCalls } from '../state/CallContext';
import { useFeature } from '../state/features';
import { CallGreenRoomPreview } from './CallGreenRoom';
import { Icon } from './Icon';
import { languageOptionLabel } from './translate';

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

/** Dedicated audio element per remote peer with Discord-style deafen and 0%–200% per-user volume boost. */
function RemoteAudio({
  stream,
  sinkId,
  deafened,
  volume,
}: {
  stream: MediaStream;
  sinkId: string;
  deafened: boolean;
  volume: number;
}) {
  const ref = useRef<HTMLAudioElement | null>(null);
  const boostRef = useRef<{ ctx: AudioContext; gain: GainNode } | null>(null);
  const needsBoost = !deafened && volume > 1.01;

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
    const boostCtx = boostRef.current?.ctx as (AudioContext & { setSinkId?: (id: string) => Promise<void> }) | undefined;
    if (boostCtx && sinkId && typeof boostCtx.setSinkId === 'function') {
      void boostCtx.setSinkId(sinkId).catch(() => undefined);
    }
  }, [sinkId]);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (deafened) {
      el.muted = true;
      if (boostRef.current) boostRef.current.gain.gain.value = 0;
      return;
    }
    if (!needsBoost) {
      el.muted = false;
      el.volume = Math.max(0, Math.min(1, volume));
      if (boostRef.current) {
        void boostRef.current.ctx.close().catch(() => undefined);
        boostRef.current = null;
      }
      return;
    }
    // >100% boost via Web Audio GainNode (mute native <audio> element so there is no double playback).
    const AudioCtx =
      typeof window !== 'undefined'
        ? window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
        : undefined;
    if (!AudioCtx) {
      el.muted = false;
      el.volume = 1;
      return;
    }
    try {
      if (!boostRef.current || boostRef.current.ctx.state === 'closed') {
        const ctx = new AudioCtx();
        const sinkCtx = ctx as AudioContext & { setSinkId?: (id: string) => Promise<void> };
        if (sinkId && typeof sinkCtx.setSinkId === 'function') {
          void sinkCtx.setSinkId(sinkId).catch(() => undefined);
        }
        const src = ctx.createMediaStreamSource(stream);
        const gain = ctx.createGain();
        src.connect(gain);
        gain.connect(ctx.destination);
        boostRef.current = { ctx, gain };
      }
      if (boostRef.current.ctx.state === 'suspended') void boostRef.current.ctx.resume().catch(() => undefined);
      boostRef.current.gain.gain.value = Math.max(0, Math.min(2, volume));
      el.muted = true;
    } catch {
      el.muted = false;
      el.volume = 1;
    }
  }, [deafened, needsBoost, sinkId, stream, volume]);

  useEffect(() => {
    return () => {
      if (boostRef.current) {
        void boostRef.current.ctx.close().catch(() => undefined);
        boostRef.current = null;
      }
    };
  }, [stream]);

  return <audio ref={ref} autoPlay playsInline muted={deafened || needsBoost} />;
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

function formatKeyCode(code: string): string {
  if (code === 'Space') return 'Space';
  if (code.startsWith('Key')) return code.slice(3);
  if (code.startsWith('Digit')) return code.slice(5);
  return code;
}

function MicLevelBars({ level, muted }: { level: number; muted: boolean }) {
  if (muted) {
    return (
      <span className="call-mic-meter is-muted" title="Microphone muted" aria-label="Microphone muted">
        <Icon name="micOff" size={12} />
      </span>
    );
  }
  const clamped = Math.max(0, Math.min(1, level));
  const live = clamped > 0.05;
  return (
    <span
      className={`call-mic-meter${live ? ' is-live' : ''}`}
      title={live ? 'Speaking' : 'Microphone active'}
      aria-label={live ? 'Speaking' : 'Microphone active'}
    >
      <Icon name="mic" size={12} />
      <i style={{ height: `${Math.round(3 + clamped * 0.65 * 8)}px` }} />
      <i style={{ height: `${Math.round(3 + clamped * 8)}px` }} />
      <i style={{ height: `${Math.round(3 + clamped * 0.8 * 8)}px` }} />
    </span>
  );
}

function PeerTile({
  participant,
  stream,
  speaking,
  handRaised,
  roleLabel,
  connectionState,
  isLocal,
  mirror,
  isPinned,
  compact,
  onTogglePin,
  volume,
  onVolumeChange,
  onMute,
  isCoHost,
  onToggleCoHost,
  onKick,
}: {
  participant: Pick<CallParticipant, 'name' | 'picture' | 'muted' | 'deafened' | 'video' | 'screen' | 'isGuest'>;
  stream: MediaStream | null;
  speaking: boolean;
  handRaised?: boolean;
  roleLabel?: 'Host' | 'Co-host';
  connectionState?: RTCPeerConnectionState;
  isLocal?: boolean;
  mirror?: boolean;
  isPinned?: boolean;
  compact?: boolean;
  onTogglePin?: () => void;
  volume?: number;
  onVolumeChange?: (next: number) => void;
  onMute?: () => void;
  isCoHost?: boolean;
  onToggleCoHost?: () => void;
  onKick?: () => void;
}) {
  const [showVolume, setShowVolume] = useState(false);
  useEffect(() => {
    if (!showVolume) return;
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setShowVolume(false);
      }
    };
    window.addEventListener('keydown', onEsc, { capture: true });
    return () => window.removeEventListener('keydown', onEsc, { capture: true });
  }, [showVolume]);
  const pct = Math.round((volume ?? 1) * 100);
  const showVideo = (participant.video || participant.screen) && hasLiveVideo(stream);
  const statusLabel =
    connectionState === 'connecting' || connectionState === 'new'
      ? 'Connecting…'
      : connectionState === 'disconnected'
        ? 'Reconnecting…'
        : null;
  const hasTools = Boolean(onTogglePin || (!isLocal && (onVolumeChange || onMute || onToggleCoHost || onKick)));

  return (
    <div
      className={`call-tile${speaking ? ' is-speaking' : ''}${showVideo ? ' has-video' : ''}${participant.screen ? ' is-screen' : ''}${compact ? ' call-tile--compact' : ''}${isPinned ? ' is-pinned' : ''}${showVolume ? ' has-popover' : ''}`}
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
        {roleLabel && <span className="call-tile__badge call-tile__badge--host">{roleLabel}</span>}
        {!isLocal && participant.isGuest && <span className="call-tile__badge call-tile__badge--guest">Guest</span>}
        {participant.screen && <span className="call-tile__badge">Screen</span>}
        {participant.deafened && (
          <span className="call-tile__muted" aria-label="Deafened" title="Deafened">
            <Icon name="headphonesOff" size={13} />
          </span>
        )}
        {participant.muted ? (
          <span className="call-tile__muted" aria-label="Muted" title="Muted">
            <Icon name="micOff" size={13} />
          </span>
        ) : speaking ? (
          <span className="call-tile__speaking" aria-label="Speaking" title="Speaking">
            <Icon name="mic" size={13} />
          </span>
        ) : null}
      </div>
      {hasTools && (
        <div className="call-tile__tools">
          {onTogglePin && (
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
          )}
          {!isLocal && onVolumeChange && (
            <div className="call-popover-anchor">
              <button
                type="button"
                className={`call-tile__tool${pct !== 100 ? ' is-custom' : ''}`}
                aria-expanded={showVolume}
                aria-label={`Volume for ${participant.name} (${pct}%)`}
                title={`User volume: ${pct}%`}
                onClick={() => setShowVolume((v) => !v)}
              >
                <Icon name={pct === 0 ? 'mute' : pct < 60 ? 'volumeLow' : 'volume'} size={14} />
              </button>
              {showVolume && (
                <div className="call-tile__vol-pop" role="dialog" aria-label={`${participant.name} volume`}>
                  <div className="call-tile__vol-head">
                    <span>User Volume</span>
                    <strong>{pct}%</strong>
                  </div>
                  <input
                    type="range"
                    min={0}
                    max={200}
                    step={5}
                    value={pct}
                    aria-label={`Volume slider for ${participant.name}`}
                    onChange={(e) => onVolumeChange(Number(e.target.value) / 100)}
                  />
                  {pct !== 100 && (
                    <button type="button" className="call-tile__vol-reset" onClick={() => onVolumeChange(1)}>
                      Reset to 100%
                    </button>
                  )}
                </div>
              )}
            </div>
          )}
          {!isLocal && onMute && !participant.muted && (
            <button
              type="button"
              className="call-tile__tool"
              aria-label={`Mute ${participant.name}`}
              title={`Mute ${participant.name}`}
              onClick={onMute}
            >
              <Icon name="micOff" size={14} />
            </button>
          )}
          {!isLocal && onToggleCoHost && (
            <button
              type="button"
              className={`call-tile__tool${isCoHost ? ' is-pinned' : ''}`}
              aria-pressed={isCoHost}
              aria-label={isCoHost ? `Remove ${participant.name} as co-host` : `Make ${participant.name} co-host`}
              title={isCoHost ? 'Remove co-host' : 'Make co-host'}
              onClick={onToggleCoHost}
            >
              <Icon name="shield" size={14} />
            </button>
          )}
          {!isLocal && onKick && (
            <button
              type="button"
              className="call-tile__tool call-tile__tool--kick"
              aria-label={`Remove ${participant.name} from call`}
              title={`Remove ${participant.name}`}
              onClick={onKick}
            >
              <Icon name="close" size={14} />
            </button>
          )}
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

export default function CallOverlay() {
  const meetingsOn = useFeature('meetings');
  const {
    incomingCall,
    currentCall,
    peerId,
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
    dismissError,
    openGreenRoom,
    closeGreenRoom,
    confirmGreenRoom,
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
  } = useCalls();

  const [showSafety, setShowSafety] = useState(false);
  const [showDevices, setShowDevices] = useState(false);
  const [showHostControls, setShowHostControls] = useState(false);
  const [showReactions, setShowReactions] = useState(false);
  const [showTranscript, setShowTranscript] = useState(false);
  const [copiedTranscript, setCopiedTranscript] = useState(false);
  const [savedTranscript, setSavedTranscript] = useState(false);
  const [capturingPtt, setCapturingPtt] = useState(false);
  const [copiedInvite, setCopiedInvite] = useState(false);
  const [pinnedId, setPinnedId] = useState<string | null>(null);
  const [dismissedAutoSpot, setDismissedAutoSpot] = useState<string | null>(null);

  useEffect(() => {
    setPinnedId(null);
    setDismissedAutoSpot(null);
    setShowTranscript(false);
    setShowReactions(false);
    setShowHostControls(false);
  }, [currentCall?.id]);

  const callVaultId = currentCall?.vaultId ?? incomingCall?.vaultId ?? (greenRoom?.mode === 'start' ? greenRoom.vaultId : greenRoom?.call.vaultId) ?? null;
  const callVault = useCardsSelect((v) => (callVaultId ? v.vaults.find((x) => x.id === callVaultId) : undefined));
  const callVaultLocked = useCardsSelect((v) => (callVaultId ? v.locked.has(callVaultId) : false));
  const callLocked = !!callVault && callVaultLocked;

  // Escape closes Green Room modal or Host Controls popover cleanly.
  useEffect(() => {
    if ((!greenRoom && !showHostControls) || callLocked) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (showHostControls) {
        e.stopPropagation();
        setShowHostControls(false);
      } else if (greenRoom) {
        e.stopPropagation();
        closeGreenRoom();
      }
    };
    window.addEventListener('keydown', onKey, { capture: true });
    return () => window.removeEventListener('keydown', onKey, { capture: true });
  }, [callLocked, closeGreenRoom, greenRoom, showHostControls]);

  // Capture a custom Push-to-Talk keybinding when requested.
  useEffect(() => {
    if (!capturingPtt) return;
    const onCapture = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.key !== 'Escape') setPttKey(e.code);
      setCapturingPtt(false);
    };
    window.addEventListener('keydown', onCapture, { capture: true });
    return () => window.removeEventListener('keydown', onCapture, { capture: true });
  }, [capturingPtt, setPttKey]);

  const onCopyInvite = async () => {
    const url = await copyInviteLink();
    if (!url) return;
    setCopiedInvite(true);
    setTimeout(() => setCopiedInvite(false), 2500);
  };

  const elapsed = useElapsedSeconds(currentCall?.answeredAt);

  // Keyboard shortcuts while full overlay is open: M mute, D deafen, V video, Escape minimizes to PiP.
  useEffect(() => {
    if (!currentCall || minimized || callLocked || capturingPtt) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (pttEnabled && e.code === pttKey) return;
      const target = e.target as HTMLElement | null;
      if (target?.closest('input, textarea, select, [contenteditable="true"]')) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        if (showSafety || showDevices || showTranscript || showReactions) {
          setShowSafety(false);
          setShowDevices(false);
          setShowTranscript(false);
          setShowReactions(false);
        } else {
          setMinimized(true);
        }
        return;
      }
      const k = e.key.toLowerCase();
      if (k === 'm') {
        e.preventDefault();
        void toggleMute();
      } else if (k === 'd') {
        e.preventDefault();
        void toggleDeafen();
      } else if (k === 'v') {
        e.preventDefault();
        void toggleVideo();
      } else if (k === 'c' && meetingsOn) {
        e.preventDefault();
        toggleCaptions();
      } else if (k === 'h') {
        e.preventDefault();
        toggleRaiseHand();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [callLocked, capturingPtt, currentCall, meetingsOn, minimized, pttEnabled, pttKey, setMinimized, showDevices, showReactions, showSafety, showTranscript, toggleCaptions, toggleDeafen, toggleMute, toggleRaiseHand, toggleVideo]);

  const joinedPeers = useMemo(
    () => (currentCall ? currentCall.participants.filter((p) => p.state === 'joined') : []),
    [currentCall],
  );
  const remotePeers = useMemo(() => joinedPeers.filter((p) => p.peerId !== peerId), [joinedPeers, peerId]);
  const selfPeer = useMemo(() => joinedPeers.find((p) => p.peerId === peerId), [joinedPeers, peerId]);
  const autoSpotId = useMemo(
    () => remotePeers.find((p) => p.screen)?.peerId ?? (media.screen ? 'local' : null),
    [media.screen, remotePeers],
  );
  useEffect(() => {
    if (!autoSpotId || (dismissedAutoSpot && dismissedAutoSpot !== autoSpotId)) {
      setDismissedAutoSpot(null);
    }
  }, [autoSpotId, dismissedAutoSpot]);

  const remoteAudioElements = (
    <div className="sr-only" aria-hidden="true">
      {remotePeers.map((p) => {
        const s = media.remoteStreams.get(p.peerId);
        const vol = peerVolumes[p.userId] ?? 1;
        return s ? (
          <RemoteAudio key={p.peerId} stream={s} sinkId={media.selectedAudioOut} deafened={deafened} volume={vol} />
        ) : null;
      })}
    </div>
  );

  // Pre-Call Green Room Lobby modal (member camera/mic/device check before starting or joining).
  if (greenRoom && !currentCall) {
    const rawGreenRoomName = greenRoom.mode === 'start' ? greenRoom.vaultName : greenRoom.call.vaultName;
    const greenRoomVaultName = callVault ? (resolveLockedDisplay(callVault, callVaultLocked).name || callVault.name) : rawGreenRoomName;
    const safeRoomName = callVaultLocked
      ? 'Voice Room'
      : greenRoom.mode === 'start'
        ? (greenRoom.roomName ?? 'Voice Room')
        : (greenRoom.call.roomName ?? 'Voice Room');
    const title =
      greenRoom.mode === 'start'
        ? greenRoom.dropIn
          ? `Ready to join ${safeRoomName}?`
          : `Ready to start call in ${greenRoomVaultName}?`
        : `Ready to join ${greenRoom.call.dropIn ? safeRoomName : greenRoomVaultName}?`;
    const initialVideo = greenRoom.mode === 'start' ? greenRoom.kind === 'video' : greenRoom.initialVideo;
    const isLocked = greenRoom.mode === 'join' && Boolean(greenRoom.call.locked);
    const submitLabel =
      greenRoom.mode === 'start'
        ? greenRoom.dropIn
          ? 'Drop in'
          : 'Start call'
        : greenRoom.call.dropIn
          ? 'Drop in'
          : 'Join call';
    return (
      <div className="call-greenroom-backdrop" role="dialog" aria-modal="true" aria-label={title}>
        <div className="call-greenroom-modal" style={{ colorScheme: 'dark' }}>
          <header className="call-greenroom-modal__head">
            <div>
              <h2 className="call-greenroom-modal__title">{title}</h2>
              <p className="call-greenroom-modal__sub">
                Check your microphone, camera, and audio devices before entering.
              </p>
            </div>
            <button type="button" className="call-top-btn" aria-label="Close preview" onClick={closeGreenRoom}>
              <Icon name="close" size={18} />
            </button>
          </header>
          <CallGreenRoomPreview
            initialVideo={initialVideo}
            displayName={greenRoomVaultName || 'You'}
            showWaitingRoomToggle={greenRoom.mode === 'start' && !greenRoom.dropIn}
            initialWaitingRoom={false}
            locked={isLocked}
            submitLabel={submitLabel}
            submitIcon={initialVideo ? 'video' : 'phone'}
            busy={busy}
            onConfirm={(prefs) => void confirmGreenRoom(prefs)}
            onCancel={closeGreenRoom}
          />
        </div>
      </div>
    );
  }

  // Transient error toast if starting/joining failed.
  if (!currentCall && !incomingCall) {
    if (!error) return null;
    return (
      <div className="call-error" role="alert">
        <span>{error}</span>
        <button type="button" className="icon-btn" aria-label="Dismiss" onClick={dismissError}>
          <Icon name="close" size={16} />
        </button>
      </div>
    );
  }

  // Incoming call ring card (floating top-right).
  if (incomingCall && !currentCall) {
    const incomingVault = callVault;
    const incomingLocked = !!incomingVault && callVaultLocked;
    const incomingDisplay = incomingVault ? resolveLockedDisplay(incomingVault, incomingLocked) : null;
    const hideCaller = incomingLocked && (!!incomingVault?.hidden || incomingDisplay?.style === 'disguise');
    const incomingSpaceName = incomingVault ? (incomingDisplay?.name || incomingVault.name) : incomingCall.vaultName;
    const callerLabel = hideCaller ? 'Incoming call' : incomingCall.creatorName;
    const label = incomingCall.mode === 'group'
      ? `Group ${incomingCall.kind} call`
      : incomingCall.kind === 'video'
        ? 'Incoming video call'
        : 'Incoming voice call';
    return (
      <div className="call-incoming" role="alertdialog" aria-label={hideCaller ? 'Incoming call' : `${callerLabel} is calling`}>
        <div className="call-incoming__who">
          <div className="call-incoming__avatar-pulse">
            <AvatarCircle name={callerLabel} picture={hideCaller ? undefined : incomingCall.creatorPicture} size={48} />
          </div>
          <div className="call-incoming__meta">
            <div className="call-incoming__name">{callerLabel}</div>
            <div className="call-incoming__sub">
              {incomingLocked && incomingVault?.hidden ? label : `${label} · ${incomingSpaceName}`}
            </div>
          </div>
        </div>
        <div className="call-incoming__actions">
          <button
            type="button"
            className="call-btn call-btn--danger"
            disabled={busy}
            aria-label="Decline call"
            title="Decline"
            onClick={() => void declineCall(incomingCall.id)}
          >
            <Icon name="phoneOff" size={18} />
            <span>Decline</span>
          </button>
          {incomingLocked ? (
            <Link
              className="call-btn call-btn--accept"
              to={incomingVault?.hidden ? '/vaults/hidden' : `/journal?vault=${encodeURIComponent(incomingCall.vaultId)}`}
            >
              {incomingDisplay?.showLockIcon && <Icon name="lock" size={18} />}
              <span>{incomingDisplay?.showLockIcon ? 'Unlock to answer' : 'Open'}</span>
            </Link>
          ) : (
            <>
              <button
                type="button"
                className="call-btn"
                disabled={busy}
                aria-label="Preview mic and camera before answering"
                title="Check mic & camera first"
                onClick={() => openGreenRoom({ mode: 'join', call: incomingCall, initialVideo: incomingCall.kind === 'video' })}
              >
                <Icon name="settings" size={16} />
                <span>Preview</span>
              </button>
              <button
                type="button"
                className="call-btn call-btn--accept"
                disabled={busy}
                aria-label="Accept with audio"
                title="Answer with voice"
                onClick={() => void joinCall(incomingCall.id, false)}
              >
                <Icon name="phone" size={18} />
                <span>{incomingCall.kind === 'video' ? 'Voice' : 'Accept'}</span>
              </button>
              {incomingCall.kind === 'video' && (
                <button
                  type="button"
                  className="call-btn call-btn--accept"
                  disabled={busy}
                  aria-label="Accept with video"
                  title="Answer with video"
                  onClick={() => void joinCall(incomingCall.id, true)}
                >
                  <Icon name="video" size={18} />
                  <span>Video</span>
                </button>
              )}
            </>
          )}
        </div>
      </div>
    );
  }

  if (!currentCall) return null;

  const isGroup = currentCall.mode === 'group' || remotePeers.length > 1;
  const statusText =
    currentCall.state === 'ringing'
      ? currentCall.inviteToken
        ? 'Waiting to join…'
        : 'Ringing…'
      : currentCall.answeredAt
        ? formatCallTimer(elapsed)
        : 'Connecting…';

  const activeVault = callVault;
  const activeLocked = !!activeVault && callVaultLocked;
  const activeDisplay = activeVault ? resolveLockedDisplay(activeVault, activeLocked) : null;
  const hideActivePeer = activeLocked && (!!activeVault?.hidden || activeDisplay?.style === 'disguise');
  const activeVaultName = activeVault
    ? (activeDisplay?.name || activeVault.name)
    : currentCall.vaultName;

  // Minimized floating PiP pill (also enforced whenever a private/PIN/hidden space locks mid-call so peer video/names/transcripts never leak).
  if (minimized || activeLocked) {
    const primary = remotePeers[0];
    const primaryStream = primary ? media.remoteStreams.get(primary.peerId) ?? null : null;
    const primaryHasVideo = !activeLocked && !hideActivePeer && primary && (primary.video || primary.screen) && hasLiveVideo(primaryStream);
    return (
      <>
        {remoteAudioElements}
        <div className="call-pip" role="region" aria-label={`Active call in ${activeVaultName}`}>
          <button
            type="button"
            className="call-pip__main"
            aria-label={activeLocked ? 'Space locked' : 'Return to call'}
            disabled={activeLocked}
            onClick={() => {
              if (!activeLocked) setMinimized(false);
            }}
          >
            {primaryHasVideo ? (
              <StreamVideo stream={primaryStream} muted fit={primary?.screen} className="call-pip__thumb" />
            ) : (
              <AvatarCircle
                name={activeLocked || hideActivePeer ? activeVaultName : (primary?.name ?? activeVaultName)}
                picture={activeLocked || hideActivePeer ? undefined : primary?.picture}
                size={36}
              />
            )}
            <span className="call-pip__info">
              <strong className="call-pip__title">
                {currentCall.dropIn && !activeLocked ? `${currentCall.roomName ?? 'Voice Room'} · ${activeVaultName}` : activeVaultName}
              </strong>
              <span className="call-pip__time">{activeLocked ? 'Locked · Unlock space to view' : statusText}</span>
            </span>
          </button>
          <div className="call-pip__actions">
            <button
              type="button"
              className={`call-pip__btn${media.muted ? ' is-off' : media.speakingPeers.has('local') ? ' is-speaking' : ''}`}
              aria-label={media.muted ? 'Unmute microphone' : 'Mute microphone'}
              title={media.muted ? 'Unmute' : 'Mute'}
              onClick={() => void toggleMute()}
            >
              <Icon name={media.muted ? 'micOff' : 'mic'} size={16} />
            </button>
            <button
              type="button"
              className={`call-pip__btn${deafened ? ' is-off' : ''}`}
              aria-label={deafened ? 'Undeafen audio' : 'Deafen audio'}
              title={deafened ? 'Undeafen' : 'Deafen'}
              onClick={() => void toggleDeafen()}
            >
              <Icon name={deafened ? 'headphonesOff' : 'headphones'} size={16} />
            </button>
            {!activeLocked && (
              <button
                type="button"
                className="call-pip__btn"
                aria-label="Expand call"
                title="Expand"
                onClick={() => setMinimized(false)}
              >
                <Icon name="maximize" size={16} />
              </button>
            )}
            <button
              type="button"
              className="call-pip__btn call-pip__btn--end"
              aria-label="End call"
              title="End call"
              onClick={() => void leaveCall()}
            >
              <Icon name="phoneOff" size={16} />
            </button>
          </div>
        </div>
      </>
    );
  }

  // Full call stage dialog.
  const localParticipant = {
    name: selfPeer?.name ?? 'You',
    picture: selfPeer?.picture,
    muted: media.muted,
    deafened,
    video: media.video,
    screen: media.screen,
  };
  const showSelfPip = !isGroup && (media.video || media.screen) && hasLiveVideo(media.localStream);
  const gridCount = joinedPeers.length;
  const gridClass = gridCount <= 2 ? 'call-grid--2' : gridCount <= 4 ? 'call-grid--4' : 'call-grid--many';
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
  const roleForUser = (uid: string): 'Host' | 'Co-host' | undefined => {
    if (uid === currentCall.createdBy) return 'Host';
    if (currentCall.coHosts?.includes(uid)) return 'Co-host';
    return undefined;
  };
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
          roleLabel={selfPeer ? roleForUser(selfPeer.userId) : undefined}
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
    const pIsHost = p.userId === currentCall.createdBy;
    const pIsCoHost = currentCall.coHosts?.includes(p.userId) ?? false;
    const canKickPeer = isModerator && (isHost || !pIsHost);
    return (
      <PeerTile
        key={p.peerId}
        participant={p}
        stream={media.remoteStreams.get(p.peerId) ?? null}
        speaking={media.speakingPeers.has(p.peerId)}
        handRaised={Boolean(raisedHands[p.peerId])}
        roleLabel={roleForUser(p.userId)}
        connectionState={media.connectionStates.get(p.peerId)}
        isPinned={options?.isPinned}
        compact={options?.compact}
        onTogglePin={onTogglePin}
        volume={peerVolumes[p.userId] ?? 1}
        onVolumeChange={options?.compact ? undefined : (v) => setPeerVolume(p.userId, v)}
        onMute={isModerator && !options?.compact ? () => void muteParticipant(p.peerId) : undefined}
        isCoHost={pIsCoHost}
        onToggleCoHost={isHost && !p.isGuest && !pIsHost && !options?.compact ? () => void setCoHost(p.userId, !pIsCoHost) : undefined}
        onKick={canKickPeer && !options?.compact ? () => void kickParticipant(p.peerId) : undefined}
      />
    );
  };
  const groupTileIds = [...remotePeers.map((p) => p.peerId), 'local'];
  const visibleRoomName = activeLocked ? 'Voice Room' : (currentCall.roomName ?? 'Voice Room');
  const headingTitle = currentCall.dropIn
    ? `${visibleRoomName} · ${activeVaultName}`
    : activeVaultName;

  return (
    <>
      {remoteAudioElements}
      <div
        className={`call-overlay${docked ? ' call-overlay--docked' : ''}`}
        style={{ colorScheme: 'dark' }}
        role="dialog"
        aria-modal={!docked}
        aria-label={currentCall.dropIn ? `Voice room ${visibleRoomName} in ${activeVaultName}` : `Call in ${activeVaultName}`}
      >
        <header className="call-overlay__top">
          <div className="call-overlay__heading">
            <strong className="call-overlay__space">
              {currentCall.dropIn && <Icon name="volume" size={16} />}
              <span>{headingTitle}</span>
            </strong>
            <span className="call-overlay__status">
              <span className={`call-dot${currentCall.state === 'active' ? ' is-live' : ''}`} aria-hidden="true" />
              {statusText}
              {joinedPeers.length > 1 && ` · ${joinedPeers.length} in ${currentCall.dropIn ? 'room' : 'call'}`}
              {currentCall.locked && (
                <span className="call-locked-pill" title="Room is locked — no new participants can join">
                  <Icon name="lock" size={12} /> Locked
                </span>
              )}
              {deafened && ' · Deafened'}
              {media.quality && (
                <span
                  className={`call-signal call-signal--${media.quality}`}
                  title={`Connection: ${media.quality}${media.rttMs != null ? ` (${media.rttMs} ms)` : ''}`}
                  aria-label={`Connection quality: ${media.quality}`}
                >
                  <i />
                  <i />
                  <i />
                </span>
              )}
              <MicLevelBars level={media.localAudioLevel} muted={media.muted} />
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
                  title="End-to-end encryption verification"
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
            {meetingsOn && (
              <button
                type="button"
                className={`call-invite-pill${copiedInvite ? ' is-copied' : ''}`}
                aria-label="Copy call invite link"
                title="Copy link to invite anyone (no account needed)"
                onClick={() => void onCopyInvite()}
              >
                <Icon name={copiedInvite ? 'check' : 'link'} size={15} />
                <span>{copiedInvite ? 'Link copied' : 'Invite link'}</span>
              </button>
            )}
            {meetingsOn && isModerator && (
              <div className="call-popover-anchor">
                <button
                  type="button"
                  className={`call-invite-pill${currentCall.locked || currentCall.waitingRoom || waitingParticipants.length > 0 ? ' is-host-active' : ''}`}
                  aria-expanded={showHostControls}
                  aria-label="Host controls"
                  title="Host controls (lock room, waiting room, mute all)"
                  onClick={() => {
                    setShowHostControls((v) => !v);
                    setShowSafety(false);
                    setShowDevices(false);
                    setShowReactions(false);
                  }}
                >
                  <Icon name="shield" size={15} />
                  <span>Host</span>
                  {waitingParticipants.length > 0 && (
                    <span className="call-host-badge" aria-label={`${waitingParticipants.length} waiting`}>
                      {waitingParticipants.length}
                    </span>
                  )}
                </button>
                {showHostControls && (
                  <div className="call-popover call-popover--host" role="dialog" aria-label="Host moderation controls">
                    <div className="call-popover__heading">Host controls</div>
                    <label className="call-device-toggle">
                      <input
                        type="checkbox"
                        checked={Boolean(currentCall.locked)}
                        onChange={(e) => void setRoomLocked(e.target.checked)}
                      />
                      <span>Lock room (block new joiners)</span>
                    </label>
                    <label className="call-device-toggle">
                      <input
                        type="checkbox"
                        checked={Boolean(currentCall.waitingRoom)}
                        onChange={(e) => void setWaitingRoom(e.target.checked)}
                      />
                      <span>Guest waiting room (approve knocks)</span>
                    </label>
                    <div className="call-host-actions">
                      <button
                        type="button"
                        className="call-host-btn"
                        disabled={remotePeers.length === 0}
                        onClick={() => {
                          void muteAllParticipants();
                          setShowHostControls(false);
                        }}
                      >
                        <Icon name="micOff" size={14} />
                        <span>Mute everyone</span>
                      </button>
                      {inviteLink && (
                        <button
                          type="button"
                          className="call-host-btn call-host-btn--danger"
                          onClick={() => {
                            void revokeInviteLink();
                            setShowHostControls(false);
                          }}
                        >
                          <Icon name="lock" size={14} />
                          <span>Revoke invite link</span>
                        </button>
                      )}
                    </div>
                  </div>
                )}
              </div>
            )}
            <button
              type="button"
              className={`call-top-btn call-top-btn--dock${docked ? ' is-on' : ''}`}
              aria-pressed={docked}
              aria-label={docked ? 'Expand call to full view' : 'Open Space chat side by side'}
              title={docked ? 'Full view' : 'Show Space chat side by side'}
              onClick={() => setDocked(!docked)}
            >
              <Icon name="comment" size={17} />
            </button>
            <button
              type="button"
              className="call-top-btn"
              aria-label="Minimize call"
              title="Minimize (Esc)"
              onClick={() => setMinimized(true)}
            >
              <Icon name="minimize" size={18} />
            </button>
          </div>
        </header>

        {(media.notice || callNotice || media.reconnecting) && (
          <div className={`call-notice${media.reconnecting ? ' call-notice--reconnecting' : ''}`} role="status">
            <span>{callNotice ?? media.notice ?? 'Connection unstable — reconnecting…'}</span>
            {media.reconnecting && (
              <button type="button" className="call-notice__btn" onClick={() => void reconnectCall()}>
                <Icon name="sync" size={13} /> Reconnect now
              </button>
            )}
          </div>
        )}
        {isModerator && waitingParticipants.length > 0 && (
          <div className="call-waiting-bar" role="region" aria-label="Guest waiting room">
            <div className="call-waiting-bar__head">
              <strong>
                {waitingParticipants.length === 1
                  ? `${waitingParticipants[0].name} wants to join`
                  : `${waitingParticipants.length} guests waiting to join`}
              </strong>
              {waitingParticipants.length > 1 && (
                <button type="button" className="call-waiting-bar__admit" onClick={() => void admitAllGuests()}>
                  Admit all
                </button>
              )}
            </div>
            <div className="call-waiting-bar__list">
              {waitingParticipants.map((wp) => (
                <div key={wp.peerId} className="call-waiting-bar__item">
                  <span>{wp.name}</span>
                  <div className="call-waiting-bar__btns">
                    <button
                      type="button"
                      className="call-waiting-bar__deny"
                      aria-label={`Deny ${wp.name}`}
                      onClick={() => void denyGuest(wp.peerId)}
                    >
                      Deny
                    </button>
                    <button
                      type="button"
                      className="call-waiting-bar__admit"
                      aria-label={`Admit ${wp.name}`}
                      onClick={() => void admitGuest(wp.peerId)}
                    >
                      Admit
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
        {pttEnabled && (
          <div className={`call-ptt-pill${pttActive ? ' is-talking' : ''}`} role="status">
            <Icon name={pttActive ? 'mic' : 'micOff'} size={14} />
            <span>{pttActive ? 'Talking…' : `Push-to-Talk: hold ${formatKeyCode(pttKey)}`}</span>
          </div>
        )}
        {Object.keys(raisedHands).length > 0 && (
          <div className="call-hands-queue" role="status" aria-live="polite">
            <span className="call-hands-queue__icon" aria-hidden="true">✋</span>
            <span className="call-hands-queue__names">
              {Object.entries(raisedHands)
                .sort((a, b) => a[1] - b[1])
                .map(([pid]) => (pid === peerId ? 'You' : joinedPeers.find((p) => p.peerId === pid)?.name ?? 'Participant'))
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
          {!isGroup && remotePeers.length === 0 ? (
            <div className="call-waiting">
              <div className="call-waiting__pulse">
                <AvatarCircle name={activeVaultName} size={96} />
              </div>
              <div className="call-waiting__title">{activeVaultName}</div>
              <div className="call-waiting__sub">
                {inviteLink
                  ? 'Share the link below — anyone can join in their browser, no account needed.'
                  : currentCall.state === 'ringing'
                    ? 'Ringing…'
                    : 'Waiting for others to join…'}
              </div>
              {meetingsOn && inviteLink && (
                <div className="call-waiting__invite">
                  <code className="call-waiting__link">{inviteLink}</code>
                  <button type="button" className="call-btn call-btn--accept" onClick={() => void onCopyInvite()}>
                    <Icon name={copiedInvite ? 'check' : 'copy'} size={16} />
                    <span>{copiedInvite ? 'Copied!' : 'Copy link'}</span>
                  </button>
                </div>
              )}
            </div>
          ) : !isGroup && remotePeers.length === 1 ? (
            <div className="call-stage__single">
              <PeerTile
                participant={remotePeers[0]}
                stream={media.remoteStreams.get(remotePeers[0].peerId) ?? null}
                speaking={media.speakingPeers.has(remotePeers[0].peerId)}
                handRaised={Boolean(raisedHands[remotePeers[0].peerId])}
                roleLabel={roleForUser(remotePeers[0].userId)}
                connectionState={media.connectionStates.get(remotePeers[0].peerId)}
                volume={peerVolumes[remotePeers[0].userId] ?? 1}
                onVolumeChange={(v) => setPeerVolume(remotePeers[0].userId, v)}
                onMute={isModerator ? () => void muteParticipant(remotePeers[0].peerId) : undefined}
                isCoHost={currentCall.coHosts?.includes(remotePeers[0].userId) ?? false}
                onToggleCoHost={
                  isHost && !remotePeers[0].isGuest && remotePeers[0].userId !== currentCall.createdBy
                    ? () => void setCoHost(remotePeers[0].userId, !(currentCall.coHosts?.includes(remotePeers[0].userId) ?? false))
                    : undefined
                }
                onKick={
                  isModerator && (isHost || remotePeers[0].userId !== currentCall.createdBy)
                    ? () => void kickParticipant(remotePeers[0].peerId)
                    : undefined
                }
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

          {showTranscript && (
            <div className="call-transcript" role="dialog" aria-label="Call transcript">
              <div className="call-transcript__head">
                <strong>Call Transcript</strong>
                <button
                  type="button"
                  className="call-tile__tool"
                  aria-label="Close transcript"
                  onClick={() => setShowTranscript(false)}
                >
                  <Icon name="close" size={14} />
                </button>
              </div>
              <div className="call-transcript__controls">
                <label className="call-device-field">
                  <span>Translate to</span>
                  <select value={captionTranslateTo} onChange={(e) => setCaptionTranslateTo(e.target.value)}>
                    {CAPTION_TRANSLATE_LANGUAGES.map((opt) => (
                      <option key={opt.code || 'off'} value={opt.code}>
                        {opt.code ? languageOptionLabel(opt.code) : opt.label}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="call-device-field">
                  <span>My spoken language</span>
                  <select value={captionSpokenLang} onChange={(e) => setCaptionSpokenLang(e.target.value)}>
                    {CAPTION_SPOKEN_LANGUAGES.map((opt) => (
                      <option key={opt.code || 'auto'} value={opt.code}>
                        {opt.code ? languageOptionLabel(opt.code) : opt.label}
                      </option>
                    ))}
                  </select>
                </label>
                {captionTranslateTo && (
                  <label className="call-device-toggle">
                    <input
                      type="checkbox"
                      checked={captionShowOriginal}
                      onChange={(e) => setCaptionShowOriginal(e.target.checked)}
                    />
                    <span>Show original below translation</span>
                  </label>
                )}
              </div>
              <div className="call-transcript__list">
                {captions.filter((c) => c.final).length === 0 ? (
                  <div className="call-captions__empty">Spoken captions will appear here automatically.</div>
                ) : (
                  captions
                    .filter((c) => c.final)
                    .map((line) => (
                      <div key={line.id} className="call-transcript__row">
                        <div className="call-transcript__row-meta">
                          <strong>{line.isLocal ? 'You' : line.speaker}</strong>
                          <span>{new Date(line.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
                        </div>
                        <div className="call-transcript__row-text">
                          {line.translated && line.translated !== line.text ? line.translated : line.text}
                        </div>
                        {line.translated && line.translated !== line.text && (
                          <div className="call-transcript__row-orig">{line.text}</div>
                        )}
                      </div>
                    ))
                )}
              </div>
              <div className="call-transcript__foot">
                <button
                  type="button"
                  className="call-captions__btn"
                  disabled={captions.filter((c) => c.final).length === 0}
                  onClick={() => {
                    const text = captions
                      .filter((c) => c.final)
                      .map((c) =>
                        c.translated && c.translated !== c.text
                          ? `${c.speaker}: ${c.translated} (${c.text})`
                          : `${c.speaker}: ${c.text}`,
                      )
                      .join('\n');
                    void navigator.clipboard?.writeText(text).then(() => {
                      setCopiedTranscript(true);
                      setTimeout(() => setCopiedTranscript(false), 2000);
                    }).catch(() => undefined);
                  }}
                >
                  <Icon name={copiedTranscript ? 'check' : 'copy'} size={13} />
                  <span>{copiedTranscript ? 'Copied' : 'Copy'}</span>
                </button>
                <button
                  type="button"
                  className="call-captions__btn"
                  disabled={savingTranscript || captions.filter((c) => c.final).length === 0}
                  onClick={async () => {
                    const ok = await saveTranscriptToSpace(false);
                    if (ok) {
                      setSavedTranscript(true);
                      setTimeout(() => setSavedTranscript(false), 2500);
                    }
                  }}
                >
                  <Icon name={savedTranscript ? 'check' : 'note'} size={13} />
                  <span>{savedTranscript ? 'Saved!' : 'Save note'}</span>
                </button>
                <button
                  type="button"
                  className="call-captions__btn call-captions__btn--primary"
                  disabled={savingTranscript || captions.filter((c) => c.final).length === 0}
                  onClick={async () => {
                    const ok = await saveTranscriptToSpace(true);
                    if (ok) {
                      setSavedTranscript(true);
                      setTimeout(() => setSavedTranscript(false), 2500);
                    }
                  }}
                >
                  <span>{savingTranscript ? 'Summarizing…' : 'AI Summary + Save'}</span>
                </button>
              </div>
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
                  onChange={(e) => setCaptionSpokenLang(e.target.value)}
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
                  onChange={(e) => setCaptionTranslateTo(e.target.value)}
                >
                  {CAPTION_TRANSLATE_LANGUAGES.map((opt) => (
                    <option key={opt.code || 'off'} value={opt.code}>
                      {opt.code ? `→ ${languageOptionLabel(opt.code)}` : 'Original'}
                    </option>
                  ))}
                </select>
              </label>
              <button
                type="button"
                className={`call-captions__btn${showTranscript ? ' is-on' : ''}`}
                aria-expanded={showTranscript}
                title="Open full transcript & AI summary"
                onClick={() => setShowTranscript((v) => !v)}
              >
                <Icon name="transcript" size={13} />
                <span>Transcript{captions.length > 0 ? ` (${captions.filter((c) => c.final).length})` : ''}</span>
              </button>
            </div>
            {captionNotice && <div className="call-captions__notice">{captionNotice}</div>}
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
                  const fromBadge = captionLangBadge(line.lang);
                  const toBadge = hasTranslation ? captionLangBadge(line.translatedTo) : '';
                  return (
                    <div key={line.id} className={`call-captions__line${line.final ? '' : ' is-draft'}`}>
                      <div className="call-captions__meta">
                        <strong>{line.isLocal ? 'You' : line.speaker}</strong>
                        {fromBadge && (
                          <span className="call-captions__badge">
                            {toBadge ? `${fromBadge} → ${toBadge}` : fromBadge}
                          </span>
                        )}
                      </div>
                      <div className="call-captions__text">{hasTranslation ? line.translated : line.text}</div>
                      {hasTranslation && captionShowOriginal && (
                        <div className="call-captions__orig">{line.text}</div>
                      )}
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
            className={`call-ctrl${media.muted ? ' is-off' : media.speakingPeers.has('local') || media.localAudioLevel > 0.05 ? ' is-speaking' : ''}`}
            aria-pressed={media.muted}
            aria-label={media.muted ? 'Unmute microphone' : 'Mute microphone'}
            title={media.muted ? 'Unmute (M)' : 'Mute (M)'}
            onClick={() => void toggleMute()}
          >
            <Icon name={media.muted ? 'micOff' : 'mic'} size={22} />
            <span>{media.muted ? 'Unmute' : 'Mute'}</span>
          </button>

          <button
            type="button"
            className={`call-ctrl${deafened ? ' is-off' : ''}`}
            aria-pressed={deafened}
            aria-label={deafened ? 'Undeafen audio' : 'Deafen audio'}
            title={deafened ? 'Undeafen (D)' : 'Deafen — mute mic & room audio (D)'}
            onClick={() => void toggleDeafen()}
          >
            <Icon name={deafened ? 'headphonesOff' : 'headphones'} size={22} />
            <span>{deafened ? 'Undeafen' : 'Deafen'}</span>
          </button>

          <button
            type="button"
            className={`call-ctrl${media.video ? ' is-on' : ''}`}
            aria-pressed={media.video}
            aria-label={media.video ? 'Turn camera off' : 'Turn camera on'}
            title={media.video ? 'Camera off (V)' : 'Camera on (V)'}
            onClick={() => void toggleVideo()}
          >
            <Icon name={media.video ? 'video' : 'videoOff'} size={22} />
            <span>{media.video ? 'Camera' : 'Camera off'}</span>
          </button>

          {media.devices.videoInputs.length > 1 && media.video && (
            <button
              type="button"
              className="call-ctrl"
              aria-label="Switch camera"
              title="Switch camera"
              onClick={() => void switchCamera()}
            >
              <Icon name="repeat" size={22} />
              <span>Flip</span>
            </button>
          )}

          {meetingsOn && (
            <button
              type="button"
              className={`call-ctrl${media.screen ? ' is-active' : ''}`}
              aria-pressed={media.screen}
              aria-label={media.screen ? 'Stop screen sharing' : 'Share screen'}
              title={media.screen ? 'Stop sharing' : 'Share screen'}
              onClick={() => void toggleScreenShare()}
            >
              <Icon name="screenShare" size={22} />
              <span>{media.screen ? 'Stop share' : 'Share'}</span>
            </button>
          )}

          {meetingsOn && (
            <button
              type="button"
              className={`call-ctrl${captionsEnabled ? ' is-active' : ''}`}
              aria-pressed={captionsEnabled}
              aria-label={captionsEnabled ? 'Turn off live captions' : 'Turn on live captions'}
              title={captionsEnabled ? 'Captions off (C)' : 'Live captions & translate (C)'}
              onClick={toggleCaptions}
            >
              <Icon name="captions" size={22} />
              <span>{captionsEnabled ? 'CC on' : 'Captions'}</span>
            </button>
          )}

          <div className="call-popover-anchor">
            <button
              type="button"
              className={`call-ctrl${showReactions || isHandRaised ? ' is-active' : ''}`}
              aria-expanded={showReactions}
              aria-label="Send reaction or raise hand"
              title="React or raise hand (H)"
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
                  <span>{isHandRaised ? 'Lower hand' : 'Raise hand (H)'}</span>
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
              title="Devices"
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
                  <select
                    value={media.selectedAudioIn}
                    onChange={(e) => void selectDevice('audioinput', e.target.value)}
                  >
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
                  <select
                    value={media.selectedVideoIn}
                    onChange={(e) => void selectDevice('videoinput', e.target.value)}
                  >
                    {media.devices.videoInputs.length === 0 && <option value="">Default camera</option>}
                    {media.devices.videoInputs.map((d, i) => (
                      <option key={d.deviceId || i} value={d.deviceId}>
                        {d.label || `Camera ${i + 1}`}
                      </option>
                    ))}
                  </select>
                </label>
                {media.devices.audioOutputs.length > 0 && (
                  <label className="call-device-field">
                    <span>Speaker</span>
                    <select
                      value={media.selectedAudioOut}
                      onChange={(e) => void selectDevice('audiooutput', e.target.value)}
                    >
                      {media.devices.audioOutputs.map((d, i) => (
                        <option key={d.deviceId || i} value={d.deviceId}>
                          {d.label || `Speaker ${i + 1}`}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                <div className="call-audio-prefs">
                  <label className="call-audio-toggle">
                    <input
                      type="checkbox"
                      checked={media.noiseSuppression}
                      onChange={(e) => void setNoiseSuppression(e.target.checked)}
                    />
                    <span>Noise suppression</span>
                  </label>
                  <label className="call-audio-toggle">
                    <input
                      type="checkbox"
                      checked={pttEnabled}
                      onChange={(e) => setPttEnabled(e.target.checked)}
                    />
                    <span>Push-to-Talk</span>
                  </label>
                  {pttEnabled && (
                    <div className="call-ptt-bind">
                      <span>Shortcut</span>
                      <button
                        type="button"
                        className={`call-ptt-bind__btn${capturingPtt ? ' is-capturing' : ''}`}
                        onClick={() => setCapturingPtt(true)}
                      >
                        {capturingPtt ? 'Press a key…' : formatKeyCode(pttKey)}
                      </button>
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>

          <button
            type="button"
            className="call-ctrl call-ctrl--end"
            aria-label={currentCall.dropIn ? 'Leave voice room' : isGroup ? 'Leave call' : 'End call'}
            title={currentCall.dropIn ? 'Leave voice room' : isGroup ? 'Leave call' : 'End call'}
            onClick={() => void leaveCall()}
          >
            <Icon name="phoneOff" size={22} />
            <span>{currentCall.dropIn || isGroup ? 'Leave' : 'End'}</span>
          </button>
        </footer>
      </div>
    </>
  );
}
