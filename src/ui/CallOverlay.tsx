import { useEffect, useMemo, useRef, useState } from 'react';
import type { CallParticipant } from '../calls/protocol';
import { formatCallTimer } from '../domain/calls';
import { useCalls } from '../state/CallContext';
import { Icon } from './Icon';

function StreamVideo({
  stream,
  muted,
  mirror,
  className,
}: {
  stream: MediaStream | null;
  muted?: boolean;
  mirror?: boolean;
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
      className={`${className ?? 'call-tile__video'}${mirror ? ' is-mirrored' : ''}`}
      autoPlay
      playsInline
      muted={muted}
    />
  );
}

/** Dedicated audio element per remote peer so audio keeps playing smoothly across video toggles & PiP minimize. */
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
  connectionState,
  isLocal,
  mirror,
  onKick,
}: {
  participant: Pick<CallParticipant, 'name' | 'picture' | 'muted' | 'video' | 'screen' | 'isGuest'>;
  stream: MediaStream | null;
  speaking: boolean;
  connectionState?: RTCPeerConnectionState;
  isLocal?: boolean;
  mirror?: boolean;
  onKick?: () => void;
}) {
  const showVideo = (participant.video || participant.screen) && hasLiveVideo(stream);
  const statusLabel =
    connectionState === 'connecting' || connectionState === 'new'
      ? 'Connecting…'
      : connectionState === 'disconnected'
        ? 'Reconnecting…'
        : null;

  return (
    <div className={`call-tile${speaking ? ' is-speaking' : ''}${showVideo ? ' has-video' : ''}`}>
      {showVideo ? (
        <StreamVideo stream={stream} muted mirror={mirror && !participant.screen} />
      ) : (
        <div className="call-tile__avatar-wrap">
          <AvatarCircle name={participant.name} picture={participant.picture} size={84} />
          {statusLabel && <span className="call-tile__status">{statusLabel}</span>}
        </div>
      )}
      <div className="call-tile__label">
        <span>{isLocal ? 'You' : participant.name}</span>
        {!isLocal && participant.isGuest && <span className="call-tile__badge call-tile__badge--guest">Guest</span>}
        {participant.screen && <span className="call-tile__badge">Screen</span>}
        {participant.muted && (
          <span className="call-tile__muted" aria-label="Muted" title="Muted">
            <Icon name="micOff" size={13} />
          </span>
        )}
      </div>
      {onKick && !isLocal && (
        <button
          type="button"
          className="call-tile__kick"
          aria-label={`Remove ${participant.name} from call`}
          title={`Remove ${participant.name}`}
          onClick={onKick}
        >
          <Icon name="close" size={14} />
        </button>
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
  const {
    incomingCall,
    currentCall,
    peerId,
    media,
    minimized,
    busy,
    error,
    inviteLink,
    isHost,
    setMinimized,
    dismissError,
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
  } = useCalls();

  const [showSafety, setShowSafety] = useState(false);
  const [showDevices, setShowDevices] = useState(false);
  const [copiedInvite, setCopiedInvite] = useState(false);

  const onCopyInvite = async () => {
    const url = await copyInviteLink();
    if (!url) return;
    setCopiedInvite(true);
    setTimeout(() => setCopiedInvite(false), 2500);
  };

  const elapsed = useElapsedSeconds(currentCall?.answeredAt);

  // Keyboard shortcuts while full overlay is open: M mute, V video, Escape minimizes to PiP.
  useEffect(() => {
    if (!currentCall || minimized) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      if (target?.closest('input, textarea, select, [contenteditable="true"]')) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        if (showSafety || showDevices) {
          setShowSafety(false);
          setShowDevices(false);
        } else {
          setMinimized(true);
        }
        return;
      }
      const k = e.key.toLowerCase();
      if (k === 'm') {
        e.preventDefault();
        void toggleMute();
      } else if (k === 'v') {
        e.preventDefault();
        void toggleVideo();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [currentCall, minimized, setMinimized, showDevices, showSafety, toggleMute, toggleVideo]);

  const joinedPeers = useMemo(
    () => (currentCall ? currentCall.participants.filter((p) => p.state === 'joined') : []),
    [currentCall],
  );
  const remotePeers = useMemo(() => joinedPeers.filter((p) => p.peerId !== peerId), [joinedPeers, peerId]);
  const selfPeer = useMemo(() => joinedPeers.find((p) => p.peerId === peerId), [joinedPeers, peerId]);

  const remoteAudioElements = (
    <div className="sr-only" aria-hidden="true">
      {remotePeers.map((p) => {
        const s = media.remoteStreams.get(p.peerId);
        return s ? <RemoteAudio key={p.peerId} stream={s} sinkId={media.selectedAudioOut} /> : null;
      })}
    </div>
  );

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
    const label = incomingCall.mode === 'group'
      ? `Group ${incomingCall.kind} call`
      : incomingCall.kind === 'video'
        ? 'Incoming video call'
        : 'Incoming voice call';
    return (
      <div className="call-incoming" role="alertdialog" aria-label={`${incomingCall.creatorName} is calling`}>
        <div className="call-incoming__who">
          <div className="call-incoming__avatar-pulse">
            <AvatarCircle name={incomingCall.creatorName} picture={incomingCall.creatorPicture} size={48} />
          </div>
          <div className="call-incoming__meta">
            <div className="call-incoming__name">{incomingCall.creatorName}</div>
            <div className="call-incoming__sub">
              {label} · {incomingCall.vaultName}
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

  // Minimized floating PiP pill.
  if (minimized) {
    const primary = remotePeers[0];
    const primaryStream = primary ? media.remoteStreams.get(primary.peerId) ?? null : null;
    const primaryHasVideo = primary && (primary.video || primary.screen) && hasLiveVideo(primaryStream);
    return (
      <>
        {remoteAudioElements}
        <div className="call-pip" role="region" aria-label={`Active call in ${currentCall.vaultName}`}>
          <button
            type="button"
            className="call-pip__main"
            aria-label="Return to call"
            onClick={() => setMinimized(false)}
          >
            {primaryHasVideo ? (
              <StreamVideo stream={primaryStream} muted className="call-pip__thumb" />
            ) : (
              <AvatarCircle
                name={primary?.name ?? currentCall.vaultName}
                picture={primary?.picture}
                size={36}
              />
            )}
            <span className="call-pip__info">
              <strong className="call-pip__title">{currentCall.vaultName}</strong>
              <span className="call-pip__time">{statusText}</span>
            </span>
          </button>
          <div className="call-pip__actions">
            <button
              type="button"
              className={`call-pip__btn${media.muted ? ' is-off' : ''}`}
              aria-label={media.muted ? 'Unmute microphone' : 'Mute microphone'}
              title={media.muted ? 'Unmute' : 'Mute'}
              onClick={() => void toggleMute()}
            >
              <Icon name={media.muted ? 'micOff' : 'mic'} size={16} />
            </button>
            <button
              type="button"
              className="call-pip__btn"
              aria-label="Expand call"
              title="Expand"
              onClick={() => setMinimized(false)}
            >
              <Icon name="maximize" size={16} />
            </button>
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
    video: media.video,
    screen: media.screen,
  };
  const showSelfPip = !isGroup && (media.video || media.screen) && hasLiveVideo(media.localStream);
  const gridCount = joinedPeers.length;
  const gridClass = gridCount <= 2 ? 'call-grid--2' : gridCount <= 4 ? 'call-grid--4' : 'call-grid--many';

  return (
    <>
      {remoteAudioElements}
      <div className="call-overlay" role="dialog" aria-modal="true" aria-label={`Call in ${currentCall.vaultName}`}>
        <header className="call-overlay__top">
          <div className="call-overlay__heading">
            <strong className="call-overlay__space">{currentCall.vaultName}</strong>
            <span className="call-overlay__status">
              <span className={`call-dot${currentCall.state === 'active' ? ' is-live' : ''}`} aria-hidden="true" />
              {statusText}
              {joinedPeers.length > 1 && ` · ${joinedPeers.length} in call`}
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
            {isHost && inviteLink && (
              <button
                type="button"
                className="call-top-btn"
                aria-label="Revoke invite link"
                title="Revoke invite link so no new guests can join"
                onClick={() => void revokeInviteLink()}
              >
                <Icon name="lock" size={16} />
              </button>
            )}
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

        {media.notice && (
          <div className="call-notice" role="status">
            {media.notice}
          </div>
        )}

        <div className="call-stage">
          {!isGroup && remotePeers.length === 0 ? (
            <div className="call-waiting">
              <div className="call-waiting__pulse">
                <AvatarCircle name={currentCall.vaultName} size={96} />
              </div>
              <div className="call-waiting__title">{currentCall.vaultName}</div>
              <div className="call-waiting__sub">
                {inviteLink
                  ? 'Share the link below — anyone can join in their browser, no account needed.'
                  : currentCall.state === 'ringing'
                    ? 'Ringing…'
                    : 'Waiting for others to join…'}
              </div>
              {inviteLink && (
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
                connectionState={media.connectionStates.get(remotePeers[0].peerId)}
                onKick={isHost ? () => void kickParticipant(remotePeers[0].peerId) : undefined}
              />
            </div>
          ) : (
            <div className={`call-grid ${gridClass}`}>
              {remotePeers.map((p) => (
                <PeerTile
                  key={p.peerId}
                  participant={p}
                  stream={media.remoteStreams.get(p.peerId) ?? null}
                  speaking={media.speakingPeers.has(p.peerId)}
                  connectionState={media.connectionStates.get(p.peerId)}
                  onKick={isHost ? () => void kickParticipant(p.peerId) : undefined}
                />
              ))}
              <PeerTile
                participant={localParticipant}
                stream={media.localStream}
                speaking={media.speakingPeers.has('local')}
                isLocal
                mirror
              />
            </div>
          )}

          {showSelfPip && (
            <div className={`call-self-pip${media.speakingPeers.has('local') ? ' is-speaking' : ''}`}>
              <StreamVideo stream={media.localStream} muted mirror={!media.screen} className="call-self-pip__video" />
              <span className="call-self-pip__tag">{media.screen ? 'Sharing screen' : 'You'}</span>
            </div>
          )}
        </div>

        <footer className="call-controls">
          <button
            type="button"
            className={`call-ctrl${media.muted ? ' is-off' : ''}`}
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
              </div>
            )}
          </div>

          <button
            type="button"
            className="call-ctrl call-ctrl--end"
            aria-label={isGroup ? 'Leave call' : 'End call'}
            title={isGroup ? 'Leave call' : 'End call'}
            onClick={() => void leaveCall()}
          >
            <Icon name="phoneOff" size={22} />
            <span>{isGroup ? 'Leave' : 'End'}</span>
          </button>
        </footer>
      </div>
    </>
  );
}
