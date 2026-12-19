import { useCallback, useEffect, useRef, useState } from 'react';
import type { CallDeviceList, InitMediaOptions } from '../calls/webrtc';
import { Icon } from './Icon';

export interface GreenRoomPrefs extends InitMediaOptions {
  video: boolean;
  muted: boolean;
  waitingRoom?: boolean;
}

interface CallGreenRoomPreviewProps {
  initialVideo: boolean;
  initialMuted?: boolean;
  displayName: string;
  picture?: string;
  showWaitingRoomToggle?: boolean;
  initialWaitingRoom?: boolean;
  locked?: boolean;
  lockedMessage?: string;
  submitLabel: string;
  submitIcon: 'phone' | 'video';
  busy?: boolean;
  disabled?: boolean;
  onConfirm: (prefs: GreenRoomPrefs) => void;
  onCancel?: () => void;
  /** Optional extra fields (e.g., guest display name input) rendered above the action bar. */
  extraFields?: React.ReactNode;
}

/**
 * Google Meet / Zoom-style Pre-Call Green Room preview.
 * Captures local camera & mic preview with a live audio level meter and device selectors,
 * stopping preview tracks cleanly before handing off chosen preferences to `CallEngine`.
 */
export function CallGreenRoomPreview({
  initialVideo,
  initialMuted = false,
  displayName,
  picture,
  showWaitingRoomToggle = false,
  initialWaitingRoom = false,
  locked = false,
  lockedMessage = 'This call is locked by the host.',
  submitLabel,
  submitIcon,
  busy = false,
  disabled = false,
  onConfirm,
  onCancel,
  extraFields,
}: CallGreenRoomPreviewProps) {
  const [videoOn, setVideoOn] = useState(initialVideo);
  const [muted, setMuted] = useState(initialMuted);
  const [noiseSuppression, setNoiseSuppression] = useState(true);
  const [waitingRoom, setWaitingRoom] = useState(initialWaitingRoom);
  const [devices, setDevices] = useState<CallDeviceList>({ audioInputs: [], videoInputs: [], audioOutputs: [] });
  const [selectedAudioIn, setSelectedAudioIn] = useState('');
  const [selectedVideoIn, setSelectedVideoIn] = useState('');
  const [selectedAudioOut, setSelectedAudioOut] = useState('');
  const [micLevel, setMicLevel] = useState(0);
  const [previewNotice, setPreviewNotice] = useState<string | null>(null);
  const [hasLiveVideo, setHasLiveVideo] = useState(false);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const videoTrackRef = useRef<MediaStreamTrack | null>(null);
  const audioTrackRef = useRef<MediaStreamTrack | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const meterTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const mountedRef = useRef(true);
  const previewGenRef = useRef(0);
  const mutedRef = useRef(muted);
  mutedRef.current = muted;

  const stopAudioPreview = useCallback(() => {
    if (meterTimerRef.current) {
      clearInterval(meterTimerRef.current);
      meterTimerRef.current = null;
    }
    if (audioCtxRef.current) {
      void audioCtxRef.current.close().catch(() => undefined);
      audioCtxRef.current = null;
    }
    audioTrackRef.current?.stop();
    audioTrackRef.current = null;
    setMicLevel(0);
  }, []);

  const stopVideoPreview = useCallback(() => {
    videoTrackRef.current?.stop();
    videoTrackRef.current = null;
    if (videoRef.current) videoRef.current.srcObject = null;
    setHasLiveVideo(false);
  }, []);

  const stopAllPreviews = useCallback(() => {
    previewGenRef.current += 1;
    stopAudioPreview();
    stopVideoPreview();
  }, [stopAudioPreview, stopVideoPreview]);

  const refreshDevices = useCallback(async () => {
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.enumerateDevices) return;
    try {
      const all = await navigator.mediaDevices.enumerateDevices();
      if (!mountedRef.current) return;
      setDevices({
        audioInputs: all.filter((d) => d.kind === 'audioinput'),
        videoInputs: all.filter((d) => d.kind === 'videoinput'),
        audioOutputs: all.filter((d) => d.kind === 'audiooutput'),
      });
    } catch {
      // Ignore enumeration errors.
    }
  }, []);

  // Track mount lifecycle and hot-plug device changes.
  useEffect(() => {
    mountedRef.current = true;
    void refreshDevices();
    const onDevChange = () => void refreshDevices();
    navigator.mediaDevices?.addEventListener?.('devicechange', onDevChange);
    return () => {
      mountedRef.current = false;
      navigator.mediaDevices?.removeEventListener?.('devicechange', onDevChange);
      stopAllPreviews();
    };
  }, [refreshDevices, stopAllPreviews]);

  // Acquire & meter preview microphone track.
  useEffect(() => {
    let cancelled = false;
    const gen = previewGenRef.current;
    stopAudioPreview();
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) return;

    const constraints: MediaTrackConstraints = {
      ...(selectedAudioIn ? { deviceId: { ideal: selectedAudioIn } } : {}),
      echoCancellation: true,
      noiseSuppression,
      autoGainControl: true,
    };

    void navigator.mediaDevices
      .getUserMedia({ audio: constraints, video: false })
      .then((stream) => {
        const track = stream.getAudioTracks()[0] ?? null;
        if (cancelled || gen !== previewGenRef.current || !mountedRef.current || !track) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        audioTrackRef.current = track;
        track.enabled = !mutedRef.current;
        void refreshDevices();

        const AudioCtx =
          window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
        if (AudioCtx) {
          try {
            const ctx = new AudioCtx();
            audioCtxRef.current = ctx;
            const src = ctx.createMediaStreamSource(new MediaStream([track]));
            const analyser = ctx.createAnalyser();
            analyser.fftSize = 256;
            src.connect(analyser);
            const buf = new Uint8Array(analyser.frequencyBinCount);
            meterTimerRef.current = setInterval(() => {
              if (!mountedRef.current) return;
              if (mutedRef.current) {
                setMicLevel(0);
                return;
              }
              if (ctx.state === 'suspended') void ctx.resume().catch(() => undefined);
              analyser.getByteTimeDomainData(buf);
              let sum = 0;
              for (let i = 0; i < buf.length; i++) {
                const v = (buf[i] - 128) / 128;
                sum += v * v;
              }
              const rms = Math.sqrt(sum / buf.length);
              const lvl = rms < 0.01 ? 0 : Math.min(1, (rms - 0.01) / 0.16);
              setMicLevel(lvl);
            }, 100);
          } catch {
            // AudioContext unavailable — skip meter.
          }
        }
      })
      .catch(() => {
        if (!cancelled && mountedRef.current) {
          setPreviewNotice((prev) => prev ?? 'Microphone unavailable — you can still join in listen-only mode.');
        }
      });

    return () => {
      cancelled = true;
      stopAudioPreview();
    };
  }, [noiseSuppression, refreshDevices, selectedAudioIn, stopAudioPreview]);

  // Keep mic track enabled flag synced with mute toggle.
  useEffect(() => {
    if (audioTrackRef.current) audioTrackRef.current.enabled = !muted;
    if (muted) setMicLevel(0);
  }, [muted]);

  // Acquire preview camera track when camera is toggled on.
  useEffect(() => {
    let cancelled = false;
    const gen = previewGenRef.current;
    stopVideoPreview();
    if (!videoOn) return;
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
      setPreviewNotice('Camera unavailable in this browser.');
      return;
    }

    const videoConstraints: MediaTrackConstraints = {
      ...(selectedVideoIn ? { deviceId: { ideal: selectedVideoIn } } : { facingMode: 'user' }),
      width: { ideal: 1280 },
      height: { ideal: 720 },
    };

    void navigator.mediaDevices
      .getUserMedia({ video: videoConstraints, audio: false })
      .then((stream) => {
        const track = stream.getVideoTracks()[0] ?? null;
        if (cancelled || gen !== previewGenRef.current || !mountedRef.current || !track) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        videoTrackRef.current = track;
        setHasLiveVideo(true);
        setPreviewNotice(null);
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
          void videoRef.current.play().catch(() => undefined);
        }
        void refreshDevices();
      })
      .catch(() => {
        if (!cancelled && mountedRef.current) {
          setVideoOn(false);
          setPreviewNotice('Camera unavailable — continuing with voice only.');
        }
      });

    return () => {
      cancelled = true;
      stopVideoPreview();
    };
  }, [refreshDevices, selectedVideoIn, stopVideoPreview, videoOn]);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (locked || busy || disabled) return;
    stopAllPreviews();
    onConfirm({
      video: videoOn,
      muted,
      startMuted: muted,
      noiseSuppression,
      audioInputId: selectedAudioIn || undefined,
      videoInputId: selectedVideoIn || undefined,
      audioOutputId: selectedAudioOut || undefined,
      waitingRoom: showWaitingRoomToggle ? waitingRoom : undefined,
    });
  };

  const initial = (displayName.trim()[0] || '?').toUpperCase();
  const micBars = [0.55, 1, 0.8, 0.45].map((scale) => Math.round(4 + Math.min(1, micLevel) * scale * 12));

  return (
    <form className="call-greenroom" style={{ colorScheme: 'dark' }} onSubmit={handleSubmit}>
      <div className={`call-greenroom__stage${hasLiveVideo ? ' has-video' : ''}`}>
        <video
          ref={videoRef}
          className={`call-greenroom__video is-mirrored${hasLiveVideo ? '' : ' is-hidden'}`}
          autoPlay
          playsInline
          muted
        />
        {!hasLiveVideo && (
          <div className="call-greenroom__placeholder">
            {picture ? (
              <img className="call-avatar" src={picture} alt="" width={76} height={76} style={{ width: 76, height: 76 }} referrerPolicy="no-referrer" />
            ) : (
              <span className="call-avatar call-avatar--initial" style={{ width: 76, height: 76, fontSize: 30 }} aria-hidden="true">
                {initial}
              </span>
            )}
            <span className="call-greenroom__cam-label">{videoOn ? 'Starting camera…' : 'Camera is off'}</span>
          </div>
        )}

        <div className="call-greenroom__meter" aria-label={muted ? 'Microphone muted' : 'Microphone level'}>
          <Icon name={muted ? 'micOff' : 'mic'} size={13} />
          {muted ? (
            <span>Muted</span>
          ) : (
            <span className="call-greenroom__bars" aria-hidden="true">
              {micBars.map((h, idx) => (
                <i key={idx} style={{ height: `${h}px` }} />
              ))}
            </span>
          )}
        </div>

        <div className="call-greenroom__media-btns">
          <button
            type="button"
            className={`call-ctrl call-ctrl--sm${muted ? ' is-off' : ''}`}
            aria-pressed={muted}
            aria-label={muted ? 'Unmute microphone' : 'Mute microphone'}
            onClick={() => setMuted((m) => !m)}
          >
            <Icon name={muted ? 'micOff' : 'mic'} size={18} />
          </button>
          <button
            type="button"
            className={`call-ctrl call-ctrl--sm${!videoOn ? ' is-off' : ' is-active'}`}
            aria-pressed={videoOn}
            aria-label={videoOn ? 'Turn camera off' : 'Turn camera on'}
            onClick={() => setVideoOn((v) => !v)}
          >
            <Icon name={videoOn ? 'video' : 'videoOff'} size={18} />
          </button>
        </div>
      </div>

      {previewNotice && (
        <div className="call-greenroom__notice" role="status">
          {previewNotice}
        </div>
      )}

      {extraFields}

      <div className="call-greenroom__devices">
        {devices.audioInputs.length > 0 && (
          <label className="call-device-row">
            <span>Microphone</span>
            <select value={selectedAudioIn} onChange={(e) => setSelectedAudioIn(e.target.value)}>
              <option value="">Default microphone</option>
              {devices.audioInputs.map((d, i) => (
                <option key={d.deviceId || i} value={d.deviceId}>
                  {d.label || `Microphone ${i + 1}`}
                </option>
              ))}
            </select>
          </label>
        )}
        {devices.videoInputs.length > 0 && (
          <label className="call-device-row">
            <span>Camera</span>
            <select value={selectedVideoIn} onChange={(e) => setSelectedVideoIn(e.target.value)}>
              <option value="">Default camera</option>
              {devices.videoInputs.map((d, i) => (
                <option key={d.deviceId || i} value={d.deviceId}>
                  {d.label || `Camera ${i + 1}`}
                </option>
              ))}
            </select>
          </label>
        )}
        {devices.audioOutputs.length > 0 && (
          <label className="call-device-row">
            <span>Speaker</span>
            <select value={selectedAudioOut} onChange={(e) => setSelectedAudioOut(e.target.value)}>
              <option value="">Default speaker</option>
              {devices.audioOutputs.map((d, i) => (
                <option key={d.deviceId || i} value={d.deviceId}>
                  {d.label || `Speaker ${i + 1}`}
                </option>
              ))}
            </select>
          </label>
        )}
        <label className="call-device-toggle">
          <input type="checkbox" checked={noiseSuppression} onChange={(e) => setNoiseSuppression(e.target.checked)} />
          <span>Noise suppression</span>
        </label>
        {showWaitingRoomToggle && (
          <label className="call-device-toggle">
            <input type="checkbox" checked={waitingRoom} onChange={(e) => setWaitingRoom(e.target.checked)} />
            <span>Guest waiting room (approve external guests before entry)</span>
          </label>
        )}
      </div>

      {locked && (
        <div className="guest-call__err" role="alert">
          <Icon name="lock" size={14} /> {lockedMessage}
        </div>
      )}

      <div className="call-greenroom__actions">
        {onCancel && (
          <button
            type="button"
            className="btn"
            onClick={() => {
              stopAllPreviews();
              onCancel();
            }}
          >
            Cancel
          </button>
        )}
        <button
          type="submit"
          className="call-btn call-btn--accept guest-call__join"
          disabled={locked || busy || disabled}
        >
          <Icon name={submitIcon} size={18} />
          <span>{busy ? 'Connecting…' : submitLabel}</span>
        </button>
      </div>
    </form>
  );
}
