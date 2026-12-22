import { deriveCallSafetyEmojis, extractSdpFingerprint } from '../domain/calls';
import type { CallParticipant, CallSignalEvent, CallSignalKind, IceServerEntry } from './protocol';

/**
 * WebRTC P2P mesh engine (lazily loaded only when a call is active).
 *
 * Implements MDN Perfect Negotiation (`polite = myPeerId < remotePeerId`), graceful media fallbacks
 * (video -> audio -> listen-only), screen sharing via `replaceTrack`, active-speaker RMS detection,
 * device switching, and 4-emoji DTLS-SRTP E2EE verification codes for 1-on-1 calls.
 */

export interface CallDeviceList {
  audioInputs: MediaDeviceInfo[];
  videoInputs: MediaDeviceInfo[];
  audioOutputs: MediaDeviceInfo[];
}

export type CallQuality = 'good' | 'fair' | 'poor';

export interface CallMediaSnapshot {
  localStream: MediaStream | null;
  remoteStreams: ReadonlyMap<string, MediaStream>;
  connectionStates: ReadonlyMap<string, RTCPeerConnectionState>;
  speakingPeers: ReadonlySet<string>;
  /** Live normalized local microphone level in `0..1` for real-time speaking indicators. */
  localAudioLevel: number;
  quality: CallQuality | null;
  rttMs: number | null;
  muted: boolean;
  noiseSuppression: boolean;
  video: boolean;
  screen: boolean;
  hasMic: boolean;
  hasCamera: boolean;
  safetyEmojis: string[] | null;
  devices: CallDeviceList;
  selectedAudioIn: string;
  selectedVideoIn: string;
  selectedAudioOut: string;
  /** True while one or more peers are disconnected/failed or an ICE network handoff is actively reconnecting. */
  reconnecting: boolean;
  notice: string | null;
}

export interface InitMediaOptions {
  startMuted?: boolean;
  audioInputId?: string;
  videoInputId?: string;
  audioOutputId?: string;
  noiseSuppression?: boolean;
}

export interface CallEngineHooks {
  /** Optional hook to fetch fresh TURN credentials before restarting ICE across a network switch. */
  refreshIceServers?: () => Promise<IceServerEntry[]>;
  /** Optional hook notified when a browser network switch triggers ICE handoff (e.g. to cycle SSE immediately). */
  onNetworkHandoff?: () => void;
  /** Optional hook notified when local media flags change asynchronously (e.g. browser "Stop sharing" or unplugged mic/camera). */
  onMediaStateChange?: (state: { muted: boolean; video: boolean; screen: boolean }) => void;
}

interface PeerSlot {
  peerId: string;
  pc: RTCPeerConnection;
  polite: boolean;
  makingOffer: boolean;
  ignoreOffer: boolean;
  isSettingRemoteAnswerPending: boolean;
  signalChain: Promise<void>;
  pendingIce: RTCIceCandidateInit[];
  remoteStream: MediaStream;
  audioSender: RTCRtpSender | null;
  videoSender: RTCRtpSender | null;
  captionChannel: RTCDataChannel | null;
  disconnectTimer: ReturnType<typeof setTimeout> | null;
  politeRecoveryTimer: ReturnType<typeof setTimeout> | null;
  prevLost: number;
  prevRecv: number;
}

type SignalSender = (toPeer: string, kind: CallSignalKind, payload: unknown) => Promise<void>;

/** Gentle synthesized ringtone (incoming) or subtle ringback (outgoing) with zero audio file assets. */
export class CallRingtone {
  private ctx: AudioContext | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;

  start(mode: 'incoming' | 'outgoing'): void {
    this.stop();
    if (typeof window === 'undefined') return;
    const AudioCtx = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    try {
      const ctx = new AudioCtx();
      this.ctx = ctx;
      const playBurst = () => {
        if (!this.ctx || this.ctx.state === 'closed') return;
        if (this.ctx.state === 'suspended') void this.ctx.resume().catch(() => undefined);
        const now = this.ctx.currentTime;
        const freqs = mode === 'incoming' ? [440, 554.37] : [425, 425];
        const dur = mode === 'incoming' ? 0.55 : 0.4;
        const vol = mode === 'incoming' ? 0.06 : 0.025;
        for (const f of freqs) {
          const osc = this.ctx.createOscillator();
          const gain = this.ctx.createGain();
          osc.type = 'sine';
          osc.frequency.setValueAtTime(f, now);
          gain.gain.setValueAtTime(0.0001, now);
          gain.gain.exponentialRampToValueAtTime(vol, now + 0.03);
          gain.gain.exponentialRampToValueAtTime(0.0001, now + dur);
          osc.connect(gain);
          gain.connect(this.ctx.destination);
          osc.start(now);
          osc.stop(now + dur + 0.02);
        }
      };
      playBurst();
      this.timer = setInterval(playBurst, mode === 'incoming' ? 2200 : 3200);
    } catch {
      // Autoplay blocked or AudioContext unavailable — fail silently.
    }
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.ctx) {
      void this.ctx.close().catch(() => undefined);
      this.ctx = null;
    }
  }
}

export class CallEngine {
  private peers = new Map<string, PeerSlot>();
  private cameraTrack: MediaStreamTrack | null = null;
  private micTrack: MediaStreamTrack | null = null;
  private screenTrack: MediaStreamTrack | null = null;
  private screenAudioTrack: MediaStreamTrack | null = null;
  private screenMixCtx: AudioContext | null = null;
  private screenMixMicGain: GainNode | null = null;
  private screenMixedAudioTrack: MediaStreamTrack | null = null;
  private localStream: MediaStream | null = null;
  private audioCtx: AudioContext | null = null;
  private analysers = new Map<string, { analyser: AnalyserNode; source: MediaStreamAudioSourceNode; data: Uint8Array<ArrayBuffer> }>();
  private speakTimer: ReturnType<typeof setInterval> | null = null;
  private statsTimer: ReturnType<typeof setInterval> | null = null;
  private onOnlineHandler: (() => void) | null = null;
  private onNetChangeHandler: (() => void) | null = null;
  private onDeviceChangeHandler: (() => void) | null = null;
  private handoffTimer: ReturnType<typeof setTimeout> | null = null;
  private lastIceRestartAt = 0;
  private handoffActive = false;
  private micOpGen = 0;
  private videoOpGen = 0;
  private screenOpGen = 0;
  private screenRequestInFlight = false;
  private speakingPeers = new Set<string>();
  private speakUntilMs = new Map<string, number>();
  private localAudioLevel = 0;
  private quality: CallQuality | null = null;
  private rttMs: number | null = null;
  private muted = false;
  private noiseSuppression = true;
  private video = false;
  private screen = false;
  private safetyEmojis: string[] | null = null;
  private safetyKey = '';
  private devices: CallDeviceList = { audioInputs: [], videoInputs: [], audioOutputs: [] };
  private selectedAudioIn = '';
  private selectedVideoIn = '';
  private selectedAudioOut = '';
  private notice: string | null = null;
  private captionListener: ((fromPeer: string, payload: unknown) => void) | null = null;
  private dataListener: ((fromPeer: string, payload: Record<string, unknown>) => void) | null = null;
  private dataChannelOpenListener: ((peerId: string) => void) | null = null;
  private joinedPeers: Set<string> | null = null;
  private destroyed = false;

  constructor(
    private myPeerId: string,
    private iceServers: IceServerEntry[],
    private sendSignal: SignalSender,
    private onChange: (snapshot: CallMediaSnapshot) => void,
    private hooks: CallEngineHooks = {},
  ) {}

  setCaptionListener(listener: ((fromPeer: string, payload: unknown) => void) | null): void {
    this.captionListener = listener;
  }

  setDataListener(listener: ((fromPeer: string, payload: Record<string, unknown>) => void) | null): void {
    this.dataListener = listener;
  }

  setDataChannelOpenListener(listener: ((peerId: string) => void) | null): void {
    this.dataChannelOpenListener = listener;
  }

  /**
   * Broadcasts a JSON payload (`caption`, `reaction`, or `hand`) directly over P2P DTLS-encrypted
   * WebRTC DataChannels (~20–50ms). Returns true when every connected peer had an open channel
   * (or when no remote peers exist).
   */
  broadcastData(payload: Record<string, unknown>): boolean {
    if (this.destroyed) return true;
    if (this.peers.size === 0) return true;
    const msg = JSON.stringify(payload);
    let allDelivered = true;
    for (const slot of this.peers.values()) {
      const dc = slot.captionChannel;
      if (dc && dc.readyState === 'open') {
        try {
          dc.send(msg);
          continue;
        } catch {
          // Fall through to mark undelivered.
        }
      }
      allDelivered = false;
    }
    return allDelivered;
  }

  /** Sends a JSON payload directly to a single peer over its open DataChannel (e.g., syncing raised hand to a late joiner). */
  sendDataToPeer(peerId: string, payload: Record<string, unknown>): boolean {
    if (this.destroyed) return false;
    const dc = this.peers.get(peerId)?.captionChannel;
    if (!dc || dc.readyState !== 'open') return false;
    try {
      dc.send(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  }

  /** Convenience wrapper for live caption payloads over the `"captions"` DataChannel. */
  broadcastCaption(payload: Record<string, unknown>): boolean {
    return this.broadcastData({ kind: 'caption', ...payload });
  }

  private attachCaptionChannel(slot: PeerSlot, dc: RTCDataChannel): void {
    if (slot.captionChannel && slot.captionChannel !== dc) {
      slot.captionChannel.onopen = null;
      slot.captionChannel.onmessage = null;
      slot.captionChannel.onclose = null;
      try {
        slot.captionChannel.close();
      } catch {
        // Ignore close errors.
      }
    }
    slot.captionChannel = dc;
    dc.onopen = () => {
      if (!this.destroyed && slot.captionChannel === dc) {
        this.dataChannelOpenListener?.(slot.peerId);
      }
    };
    dc.onmessage = (ev) => {
      if (this.destroyed || typeof ev.data !== 'string') return;
      try {
        const parsed = JSON.parse(ev.data) as Record<string, unknown>;
        if (!parsed || typeof parsed !== 'object') return;
        const kind = parsed.kind;
        if (kind === 'caption') {
          this.captionListener?.(slot.peerId, parsed);
          this.dataListener?.(slot.peerId, parsed);
        } else if (kind === 'reaction' || kind === 'hand') {
          this.dataListener?.(slot.peerId, parsed);
        }
      } catch {
        // Ignore malformed DataChannel frames.
      }
    };
    dc.onclose = () => {
      if (slot.captionChannel === dc) slot.captionChannel = null;
    };
    if (dc.readyState === 'open') {
      this.dataChannelOpenListener?.(slot.peerId);
    }
  }

  async initMedia(wantVideo: boolean, opts: InitMediaOptions = {}): Promise<{ muted: boolean; video: boolean }> {
    let stream: MediaStream | null = null;
    this.notice = null;
    if (typeof opts.noiseSuppression === 'boolean') this.noiseSuppression = opts.noiseSuppression;
    if (opts.audioInputId) this.selectedAudioIn = opts.audioInputId;
    if (opts.videoInputId) this.selectedVideoIn = opts.videoInputId;
    if (opts.audioOutputId) this.selectedAudioOut = opts.audioOutputId;
    const audioConstraints: MediaTrackConstraints = {
      ...(opts.audioInputId ? { deviceId: { ideal: opts.audioInputId } } : {}),
      echoCancellation: true,
      noiseSuppression: this.noiseSuppression,
      autoGainControl: true,
    };
    const videoConstraints: MediaTrackConstraints = {
      ...(opts.videoInputId ? { deviceId: { ideal: opts.videoInputId } } : { facingMode: 'user' }),
      width: { ideal: 1280 },
      height: { ideal: 720 },
    };
    if (typeof navigator !== 'undefined' && navigator.mediaDevices?.getUserMedia) {
      if (wantVideo) {
        try {
          stream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraints, video: videoConstraints });
        } catch {
          try {
            stream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraints, video: false });
            this.notice = 'Camera unavailable — joined with audio only.';
          } catch {
            this.notice = 'Microphone and camera unavailable — listening in receive-only mode.';
          }
        }
      } else {
        try {
          stream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraints, video: false });
        } catch {
          this.notice = 'Microphone unavailable — listening in receive-only mode.';
        }
      }
    } else {
      this.notice = 'Media devices unavailable in this browser — receive-only mode.';
    }

    if (this.destroyed) {
      stream?.getTracks().forEach((t) => t.stop());
      return { muted: true, video: false };
    }

    this.micTrack = stream?.getAudioTracks()[0] ?? null;
    this.cameraTrack = stream?.getVideoTracks()[0] ?? null;
    if (this.micTrack) this.bindMicTrackEnded(this.micTrack);
    if (this.cameraTrack) this.bindCameraTrackEnded(this.cameraTrack);
    this.muted = !this.micTrack || Boolean(opts.startMuted);
    if (this.micTrack) this.micTrack.enabled = !this.muted;
    this.video = !!this.cameraTrack;
    this.rebuildLocalStream();
    await this.refreshDevices();
    if (this.destroyed) return { muted: true, video: false };
    // If any peer connected while getUserMedia was still awaiting (e.g. fast guest join/admission),
    // attach the newly acquired mic/camera tracks so outbound media is never stuck recvonly.
    if (this.peers.size > 0) {
      if (this.micTrack) await this.replaceAudioTrack(this.micTrack);
      if (this.cameraTrack && !this.screenTrack) await this.replaceVideoTrack(this.cameraTrack);
      if (this.destroyed) return { muted: true, video: false };
    }
    this.startSpeakingMonitor();
    this.startQualityMonitor();
    this.emit();
    return { muted: this.muted, video: this.video };
  }

  private bindMicTrackEnded(track: MediaStreamTrack): void {
    track.onended = () => {
      if (this.destroyed || this.micTrack !== track) return;
      this.micTrack = null;
      this.muted = true;
      this.localAudioLevel = 0;
      this.speakUntilMs.delete('local');
      this.speakingPeers.delete('local');
      this.notice = 'Microphone disconnected.';
      this.teardownScreenAudioMix(false);
      this.rebuildLocalStream();
      void this.replaceAudioTrack(this.screenAudioTrack && this.screenAudioTrack.readyState === 'live' ? this.screenAudioTrack : null);
      this.emit();
      this.notifyMediaStateChange();
    };
  }

  private bindCameraTrackEnded(track: MediaStreamTrack): void {
    track.onended = () => {
      if (this.destroyed || this.cameraTrack !== track) return;
      this.cameraTrack = null;
      this.video = false;
      this.rebuildLocalStream();
      if (!this.screenTrack) void this.replaceVideoTrack(null);
      this.emit();
      this.notifyMediaStateChange();
    };
  }

  private notifyMediaStateChange(): void {
    if (!this.destroyed) {
      this.hooks.onMediaStateChange?.({ muted: this.muted, video: this.video, screen: this.screen });
    }
  }

  private rebuildLocalStream(): void {
    const tracks: MediaStreamTrack[] = [];
    if (this.micTrack && this.micTrack.readyState === 'live') tracks.push(this.micTrack);
    const activeVideo = this.screenTrack && this.screenTrack.readyState === 'live' ? this.screenTrack : this.cameraTrack && this.cameraTrack.readyState === 'live' ? this.cameraTrack : null;
    if (activeVideo) tracks.push(activeVideo);
    this.localStream = tracks.length ? new MediaStream(tracks) : null;
    if (this.localStream && this.micTrack) this.attachAnalyser('local', this.localStream);
    else this.detachAnalyser('local');
  }

  private async refreshDevices(): Promise<void> {
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.enumerateDevices) return;
    try {
      const all = await navigator.mediaDevices.enumerateDevices();
      this.devices = {
        audioInputs: all.filter((d) => d.kind === 'audioinput'),
        videoInputs: all.filter((d) => d.kind === 'videoinput'),
        audioOutputs: all.filter((d) => d.kind === 'audiooutput'),
      };
      if (!this.selectedAudioIn && this.micTrack) {
        this.selectedAudioIn = this.micTrack.getSettings().deviceId ?? '';
      }
      if (!this.selectedVideoIn && this.cameraTrack) {
        this.selectedVideoIn = this.cameraTrack.getSettings().deviceId ?? '';
      }
    } catch {
      // Ignore permission/enumeration errors.
    }
  }

  /** Synchronizes the WebRTC peer mesh with the server's joined participants list. */
  syncParticipants(participants: Pick<CallParticipant, 'peerId' | 'state'>[]): void {
    if (this.destroyed) return;
    const remoteJoined = new Set(
      participants.filter((p) => p.state === 'joined' && p.peerId !== this.myPeerId).map((p) => p.peerId),
    );
    this.joinedPeers = remoteJoined;
    for (const remotePeerId of remoteJoined) {
      if (!this.peers.has(remotePeerId)) {
        this.createPeer(remotePeerId);
      }
    }
    for (const peerId of [...this.peers.keys()]) {
      if (!remoteJoined.has(peerId)) {
        this.removePeer(peerId);
      }
    }
    void this.updateSafetyEmojis();
    this.emit();
  }

  private createPeer(remotePeerId: string): PeerSlot {
    const pc = new RTCPeerConnection({ iceServers: this.iceServers });
    const remoteStream = new MediaStream();
    const slot: PeerSlot = {
      peerId: remotePeerId,
      pc,
      polite: this.myPeerId < remotePeerId,
      makingOffer: false,
      ignoreOffer: false,
      isSettingRemoteAnswerPending: false,
      signalChain: Promise.resolve(),
      pendingIce: [],
      remoteStream,
      audioSender: null,
      videoSender: null,
      captionChannel: null,
      disconnectTimer: null,
      politeRecoveryTimer: null,
      prevLost: 0,
      prevRecv: 0,
    };

    // Attach local tracks (or recvonly transceivers so receive-only peers still negotiate cleanly).
    const activeAudio = this.activeOutgoingAudioTrack();
    if (activeAudio) {
      slot.audioSender = pc.addTrack(activeAudio, this.localStream ?? new MediaStream([activeAudio]));
    } else {
      pc.addTransceiver('audio', { direction: 'recvonly' });
    }
    const activeVideo = this.screenTrack ?? this.cameraTrack;
    if (activeVideo) {
      slot.videoSender = pc.addTrack(activeVideo, this.localStream ?? new MediaStream([activeVideo]));
    } else {
      pc.addTransceiver('video', { direction: 'recvonly' });
    }
    // Impolite peer creates the low-latency caption DataChannel before initial offer; polite peer receives it.
    if (!slot.polite && typeof pc.createDataChannel === 'function') {
      try {
        this.attachCaptionChannel(slot, pc.createDataChannel('captions', { ordered: true }));
      } catch {
        // Older mocks/browsers without DataChannel fall back cleanly to D1 signaling.
      }
    }
    pc.ondatachannel = (ev) => {
      if (!this.destroyed && ev.channel?.label === 'captions') {
        this.attachCaptionChannel(slot, ev.channel);
      }
    };

    pc.ontrack = (ev) => {
      if (this.destroyed) return;
      const incoming = ev.streams[0];
      if (incoming) {
        for (const t of incoming.getTracks()) {
          if (!slot.remoteStream.getTracks().some((x) => x.id === t.id)) slot.remoteStream.addTrack(t);
        }
      } else if (!slot.remoteStream.getTracks().some((x) => x.id === ev.track.id)) {
        slot.remoteStream.addTrack(ev.track);
      }
      if (ev.track.kind === 'audio') this.attachAnalyser(remotePeerId, slot.remoteStream);
      ev.track.onended = () => {
        slot.remoteStream.removeTrack(ev.track);
        this.emit();
      };
      this.emit();
    };

    pc.onicecandidate = (ev) => {
      if (this.destroyed || !ev.candidate) return;
      void this.sendSignal(remotePeerId, 'ice', ev.candidate.toJSON()).catch(() => undefined);
    };

    pc.onnegotiationneeded = async () => {
      if (this.destroyed || slot.makingOffer) return;
      // Only the impolite peer initiates the very first offer so both peers don't collide on startup;
      // subsequent renegotiations (camera on, screen share) can be triggered by either side safely.
      if (slot.polite && !pc.currentLocalDescription && !pc.currentRemoteDescription) return;
      if (pc.signalingState !== 'stable') return;
      await this.renegotiate(slot);
    };

    // If a polite peer (e.g. guest joining/admitted) missed the impolite peer's initial offer while initializing,
    // initiate a recovery offer after 2.5s so the connection never deadlocks in 'new'.
    if (slot.polite) {
      slot.politeRecoveryTimer = setTimeout(() => {
        slot.politeRecoveryTimer = null;
        if (
          !this.destroyed &&
          this.peers.get(remotePeerId) === slot &&
          !pc.currentLocalDescription &&
          !pc.currentRemoteDescription &&
          pc.signalingState === 'stable'
        ) {
          void this.renegotiate(slot);
        }
      }, 2500);
    }

    const maybeClearHandoff = () => {
      const anyDown = [...this.peers.values()].some(
        (p) => p.pc.connectionState === 'disconnected' || p.pc.connectionState === 'failed',
      );
      if (!anyDown) {
        this.handoffActive = false;
        if (this.notice?.startsWith('Network changed') || this.notice?.startsWith('Network restored') || this.notice?.startsWith('Reconnecting')) {
          this.notice = null;
        }
      }
    };

    pc.oniceconnectionstatechange = () => {
      if (this.destroyed) return;
      if (pc.iceConnectionState === 'connected' || pc.iceConnectionState === 'completed') {
        maybeClearHandoff();
        this.emit();
      }
    };

    pc.onconnectionstatechange = () => {
      if (this.destroyed) return;
      if (slot.disconnectTimer) {
        clearTimeout(slot.disconnectTimer);
        slot.disconnectTimer = null;
      }
      if (pc.connectionState === 'connected') {
        maybeClearHandoff();
      } else if (pc.connectionState === 'failed') {
        void this.recoverPeerConnection(slot);
      } else if (pc.connectionState === 'disconnected') {
        // Impolite peer recovers slightly sooner (2.5s); polite peer also recovers (3.2s) in case impolite lost network.
        const graceMs = slot.polite ? 3200 : 2500;
        slot.disconnectTimer = setTimeout(() => {
          slot.disconnectTimer = null;
          if (!this.destroyed && this.peers.get(remotePeerId) === slot && slot.pc.connectionState === 'disconnected') {
            void this.recoverPeerConnection(slot);
          }
        }, graceMs);
      }
      void this.updateSafetyEmojis();
      this.emit();
    };

    pc.onsignalingstatechange = () => {
      if (!this.destroyed) void this.updateSafetyEmojis();
    };

    this.peers.set(remotePeerId, slot);
    return slot;
  }

  private removePeer(remotePeerId: string): void {
    const slot = this.peers.get(remotePeerId);
    if (!slot) return;
    if (slot.disconnectTimer) {
      clearTimeout(slot.disconnectTimer);
      slot.disconnectTimer = null;
    }
    if (slot.politeRecoveryTimer) {
      clearTimeout(slot.politeRecoveryTimer);
      slot.politeRecoveryTimer = null;
    }
    this.peers.delete(remotePeerId);
    this.detachAnalyser(remotePeerId);
    this.speakingPeers.delete(remotePeerId);
    try {
      if (slot.captionChannel) {
        slot.captionChannel.onopen = null;
        slot.captionChannel.onmessage = null;
        slot.captionChannel.onclose = null;
        slot.captionChannel.close();
        slot.captionChannel = null;
      }
      slot.pc.onicecandidate = null;
      slot.pc.ontrack = null;
      slot.pc.ondatachannel = null;
      slot.pc.onnegotiationneeded = null;
      slot.pc.oniceconnectionstatechange = null;
      slot.pc.onconnectionstatechange = null;
      slot.pc.onsignalingstatechange = null;
      slot.pc.close();
    } catch {
      // Ignore close errors.
    }
    const anyDown = [...this.peers.values()].some(
      (p) => p.pc.connectionState === 'disconnected' || p.pc.connectionState === 'failed',
    );
    if (!anyDown) {
      this.handoffActive = false;
      if (this.notice?.startsWith('Network changed') || this.notice?.startsWith('Network restored') || this.notice?.startsWith('Reconnecting')) {
        this.notice = null;
      }
    }
  }

  handleSignal(sig: CallSignalEvent): Promise<void> {
    if (this.destroyed || sig.fromPeer === this.myPeerId) return Promise.resolve();
    if (sig.kind === 'bye') {
      this.removePeer(sig.fromPeer);
      void this.updateSafetyEmojis();
      this.emit();
      return Promise.resolve();
    }
    // Drop stale signals from departed/pruned peers so they cannot resurrect zombie RTCPeerConnections.
    if (this.joinedPeers !== null && !this.joinedPeers.has(sig.fromPeer)) return Promise.resolve();

    let slot = this.peers.get(sig.fromPeer);
    if (!slot) slot = this.createPeer(sig.fromPeer);
    const activeSlot = slot;
    // Serialize all SDP/ICE operations per peer so ICE-restart candidates wait for setRemoteDescription.
    const next = activeSlot.signalChain
      .then(() => this.processSignal(activeSlot, sig))
      .catch(() => undefined);
    activeSlot.signalChain = next;
    return next;
  }

  private async processSignal(slot: PeerSlot, sig: CallSignalEvent): Promise<void> {
    if (this.destroyed || this.peers.get(slot.peerId) !== slot) return;
    const { pc } = slot;
    if (pc.signalingState === 'closed') return;

    try {
      if (sig.kind === 'offer' || sig.kind === 'answer') {
        if (slot.politeRecoveryTimer) {
          clearTimeout(slot.politeRecoveryTimer);
          slot.politeRecoveryTimer = null;
        }
        const desc = sig.payload as RTCSessionDescriptionInit;
        const readyForOffer = !slot.makingOffer && (pc.signalingState === 'stable' || slot.isSettingRemoteAnswerPending);
        const offerCollision = desc.type === 'offer' && !readyForOffer;
        slot.ignoreOffer = !slot.polite && offerCollision;
        if (slot.ignoreOffer) return;

        slot.isSettingRemoteAnswerPending = desc.type === 'answer';
        try {
          await pc.setRemoteDescription(desc);
        } finally {
          slot.isSettingRemoteAnswerPending = false;
        }
        if (this.destroyed || this.peers.get(slot.peerId) !== slot) return;
        if (desc.type === 'offer') {
          await pc.setLocalDescription();
          if (pc.localDescription && !this.destroyed) {
            await this.sendSignal(sig.fromPeer, 'answer', pc.localDescription.toJSON());
          }
        }
        // Flush any ICE candidates that arrived before remoteDescription was applied.
        for (const cand of slot.pendingIce.splice(0)) {
          if (this.destroyed || this.peers.get(slot.peerId) !== slot) return;
          await pc.addIceCandidate(cand).catch(() => undefined);
        }
        void this.updateSafetyEmojis();
        this.emit();
      } else if (sig.kind === 'ice') {
        // Per MDN Perfect Negotiation: never drop ICE candidates when ignoreOffer is true (only suppress errors),
        // because valid candidates for the winning offer/answer can arrive before the answer clears ignoreOffer.
        const cand = sig.payload as RTCIceCandidateInit;
        if (!pc.remoteDescription) {
          slot.pendingIce.push(cand);
        } else {
          await pc.addIceCandidate(cand).catch((err) => {
            if (!slot.ignoreOffer) throw err;
          });
        }
      }
    } catch (err) {
      if (!slot.ignoreOffer) console.error('Signal handling error', err);
    }
  }

  private async updateSafetyEmojis(): Promise<void> {
    if (this.peers.size !== 1) {
      if (this.safetyEmojis) {
        this.safetyEmojis = null;
        this.safetyKey = '';
        this.emit();
      }
      return;
    }
    const [slot] = this.peers.values();
    const localFp = extractSdpFingerprint(slot.pc.localDescription?.sdp);
    const remoteFp = extractSdpFingerprint(slot.pc.remoteDescription?.sdp);
    if (!localFp || !remoteFp) return;
    const key = `${localFp}|${remoteFp}`;
    if (key === this.safetyKey) return;
    this.safetyKey = key;
    const emojis = await deriveCallSafetyEmojis(localFp, remoteFp);
    if (!this.destroyed && key === this.safetyKey) {
      this.safetyEmojis = emojis;
      this.emit();
    }
  }

  async setMuted(next: boolean): Promise<boolean> {
    if (this.destroyed) return true;
    const opGen = ++this.micOpGen;
    if (!this.micTrack && !next && navigator.mediaDevices?.getUserMedia) {
      try {
        const s = await navigator.mediaDevices.getUserMedia({ audio: this.selectedAudioIn ? { deviceId: { exact: this.selectedAudioIn } } : true, video: false });
        if (this.destroyed || opGen !== this.micOpGen) {
          s.getTracks().forEach((t) => t.stop());
          return this.muted;
        }
        this.micTrack = s.getAudioTracks()[0] ?? null;
        if (this.micTrack) {
          this.bindMicTrackEnded(this.micTrack);
          this.rebuildLocalStream();
          if (this.screenAudioTrack && this.screenAudioTrack.readyState === 'live') {
            await this.attachScreenAudio(this.screenAudioTrack);
          } else {
            await this.replaceAudioTrack(this.micTrack);
          }
          if (this.destroyed || opGen !== this.micOpGen) return this.muted;
        }
      } catch {
        if (this.destroyed) return true;
        this.notice = 'Could not access microphone.';
        this.emit();
        return true;
      }
    }
    if (this.destroyed) return true;
    if (this.micTrack) {
      this.micTrack.enabled = !next;
      this.muted = next;
      if (this.screenMixMicGain) this.screenMixMicGain.gain.value = next ? 0 : 1;
    } else {
      this.muted = true;
    }
    if (this.muted) {
      this.localAudioLevel = 0;
      this.speakUntilMs.delete('local');
      this.speakingPeers.delete('local');
    }
    this.emit();
    return this.muted;
  }

  async setVideo(next: boolean): Promise<boolean> {
    if (this.destroyed) return false;
    const opGen = ++this.videoOpGen;
    if (next) {
      if (this.cameraTrack && this.cameraTrack.readyState === 'live') {
        this.cameraTrack.enabled = true;
        this.video = true;
        if (!this.screenTrack) await this.replaceVideoTrack(this.cameraTrack);
      } else if (navigator.mediaDevices?.getUserMedia) {
        try {
          const s = await navigator.mediaDevices.getUserMedia({
            video: this.selectedVideoIn
              ? { deviceId: { exact: this.selectedVideoIn }, width: { ideal: 1280 }, height: { ideal: 720 } }
              : { facingMode: 'user', width: { ideal: 1280 }, height: { ideal: 720 } },
            audio: false,
          });
          if (this.destroyed || opGen !== this.videoOpGen) {
            s.getTracks().forEach((t) => t.stop());
            return this.video;
          }
          this.cameraTrack = s.getVideoTracks()[0] ?? null;
          if (this.cameraTrack) this.bindCameraTrackEnded(this.cameraTrack);
          this.video = !!this.cameraTrack;
          this.rebuildLocalStream();
          if (this.cameraTrack && !this.screenTrack) await this.replaceVideoTrack(this.cameraTrack);
          if (this.destroyed || opGen !== this.videoOpGen) return this.video;
          await this.refreshDevices();
        } catch {
          if (this.destroyed) return false;
          this.notice = 'Could not access camera.';
          this.video = false;
        }
      }
    } else {
      if (this.cameraTrack) {
        this.cameraTrack.onended = null;
        this.cameraTrack.stop();
        this.cameraTrack = null;
      }
      this.video = false;
      this.rebuildLocalStream();
      if (!this.screenTrack) await this.replaceVideoTrack(null);
    }
    if (this.destroyed) return false;
    this.emit();
    return this.video;
  }

  async toggleScreenShare(): Promise<boolean> {
    if (this.destroyed) return false;
    if (this.screenTrack) {
      this.screenOpGen += 1;
      this.stopScreenShare(false);
      return false;
    }
    if (this.screenRequestInFlight) return this.screen;
    if (!navigator.mediaDevices?.getDisplayMedia) {
      this.notice = 'Screen sharing is not supported in this browser.';
      this.emit();
      return false;
    }
    const opGen = ++this.screenOpGen;
    this.screenRequestInFlight = true;
    try {
      const display = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
      if (this.destroyed || opGen !== this.screenOpGen) {
        for (const t of display.getTracks()) {
          try {
            t.stop();
          } catch {
            // Ignore.
          }
        }
        return false;
      }
      const track = display.getVideoTracks()[0];
      if (!track) {
        for (const t of display.getTracks()) {
          try {
            t.stop();
          } catch {
            // Ignore.
          }
        }
        return false;
      }
      this.screenTrack = track;
      this.screen = true;
      track.onended = () => {
        if (!this.destroyed && this.screenTrack === track) this.stopScreenShare(true);
      };
      const tabAudio = display.getAudioTracks()[0] ?? null;
      if (tabAudio) {
        this.screenAudioTrack = tabAudio;
        tabAudio.onended = () => {
          if (!this.destroyed && this.screenAudioTrack === tabAudio) {
            this.teardownScreenAudioMix(true);
            void this.replaceAudioTrack(this.micTrack && this.micTrack.readyState === 'live' ? this.micTrack : null);
          }
        };
        await this.attachScreenAudio(tabAudio);
        if (this.destroyed || opGen !== this.screenOpGen || this.screenTrack !== track) {
          this.stopScreenShare(false);
          return false;
        }
      }
      this.rebuildLocalStream();
      await this.replaceVideoTrack(track);
      if (this.destroyed || opGen !== this.screenOpGen || this.screenTrack !== track) {
        this.stopScreenShare(false);
        return false;
      }
      this.emit();
      return true;
    } catch {
      if (this.screenTrack && opGen === this.screenOpGen) this.stopScreenShare(false);
      return false;
    } finally {
      this.screenRequestInFlight = false;
    }
  }

  private activeOutgoingAudioTrack(): MediaStreamTrack | null {
    if (this.screenMixedAudioTrack && this.screenMixedAudioTrack.readyState === 'live') {
      return this.screenMixedAudioTrack;
    }
    if (this.screenAudioTrack && this.screenAudioTrack.readyState === 'live' && !this.micTrack) {
      return this.screenAudioTrack;
    }
    return this.micTrack;
  }

  private teardownScreenAudioMix(stopSource: boolean): void {
    if (stopSource) {
      try {
        this.screenAudioTrack?.stop();
      } catch {
        // Ignore.
      }
      this.screenAudioTrack = null;
    }
    try {
      this.screenMixedAudioTrack?.stop();
    } catch {
      // Ignore.
    }
    if (this.screenMixCtx) {
      void this.screenMixCtx.close().catch(() => undefined);
    }
    this.screenMixedAudioTrack = null;
    this.screenMixMicGain = null;
    this.screenMixCtx = null;
  }

  private async attachScreenAudio(tabAudio: MediaStreamTrack): Promise<void> {
    this.teardownScreenAudioMix(false);
    if (!this.micTrack) {
      await this.replaceAudioTrack(tabAudio);
      return;
    }
    const AudioCtx =
      typeof window !== 'undefined'
        ? window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
        : undefined;
    if (!AudioCtx) {
      await this.replaceAudioTrack(tabAudio);
      return;
    }
    try {
      const ctx = new AudioCtx();
      if (ctx.state === 'suspended') void ctx.resume().catch(() => undefined);
      const dest = ctx.createMediaStreamDestination();
      const micSrc = ctx.createMediaStreamSource(new MediaStream([this.micTrack]));
      const micGain = ctx.createGain();
      micGain.gain.value = this.muted ? 0 : 1;
      micSrc.connect(micGain);
      micGain.connect(dest);
      const tabSrc = ctx.createMediaStreamSource(new MediaStream([tabAudio]));
      tabSrc.connect(dest);
      const mixed = dest.stream.getAudioTracks()[0];
      if (mixed) {
        this.screenMixCtx = ctx;
        this.screenMixMicGain = micGain;
        this.screenMixedAudioTrack = mixed;
        await this.replaceAudioTrack(mixed);
      } else {
        void ctx.close().catch(() => undefined);
      }
    } catch {
      // Fall back to keeping microphone audio if Web Audio mixing fails.
    }
  }

  private stopScreenShare(fromExternalEnd = false): void {
    if (!this.screenTrack) return;
    this.screenOpGen += 1;
    const t = this.screenTrack;
    this.screenTrack = null;
    this.screen = false;
    t.onended = null;
    try {
      t.stop();
    } catch {
      // Ignore.
    }
    if (this.screenAudioTrack || this.screenMixCtx || this.screenMixedAudioTrack) {
      this.teardownScreenAudioMix(true);
      void this.replaceAudioTrack(this.micTrack && this.micTrack.readyState === 'live' ? this.micTrack : null);
    }
    this.rebuildLocalStream();
    void this.replaceVideoTrack(this.cameraTrack && this.cameraTrack.readyState === 'live' ? this.cameraTrack : null);
    this.emit();
    if (fromExternalEnd) this.notifyMediaStateChange();
  }

  async switchCamera(): Promise<void> {
    await this.refreshDevices();
    const cams = this.devices.videoInputs;
    if (cams.length < 2) return;
    const idx = cams.findIndex((d) => d.deviceId === this.selectedVideoIn);
    const next = cams[(idx + 1) % cams.length];
    if (next) await this.selectDevice('videoinput', next.deviceId);
  }

  async selectDevice(kind: 'audioinput' | 'videoinput' | 'audiooutput', deviceId: string): Promise<void> {
    if (this.destroyed) return;
    if (kind === 'audiooutput') {
      this.selectedAudioOut = deviceId;
      this.emit();
      return;
    }
    if (kind === 'audioinput') {
      this.selectedAudioIn = deviceId;
      if (!navigator.mediaDevices?.getUserMedia || !this.micTrack) {
        this.emit();
        return;
      }
      const opGen = ++this.micOpGen;
      try {
        const s = await navigator.mediaDevices.getUserMedia({ audio: { deviceId: { exact: deviceId } }, video: false });
        if (this.destroyed || opGen !== this.micOpGen) {
          s.getTracks().forEach((t) => t.stop());
          return;
        }
        const track = s.getAudioTracks()[0];
        if (!track) return;
        if (this.micTrack) this.micTrack.onended = null;
        this.micTrack?.stop();
        track.enabled = !this.muted;
        this.micTrack = track;
        this.bindMicTrackEnded(track);
        this.rebuildLocalStream();
        if (this.screenAudioTrack && this.screenAudioTrack.readyState === 'live') {
          await this.attachScreenAudio(this.screenAudioTrack);
        } else {
          await this.replaceAudioTrack(track);
        }
        if (!this.destroyed) this.emit();
      } catch {
        if (!this.destroyed) {
          this.notice = 'Could not switch microphone.';
          this.emit();
        }
      }
      return;
    }
    if (kind === 'videoinput') {
      this.selectedVideoIn = deviceId;
      // Do not unexpectedly activate the webcam when picking a camera device while video is currently off.
      if (!this.video || !navigator.mediaDevices?.getUserMedia) {
        this.emit();
        return;
      }
      const opGen = ++this.videoOpGen;
      try {
        const s = await navigator.mediaDevices.getUserMedia({
          video: { deviceId: { exact: deviceId }, width: { ideal: 1280 }, height: { ideal: 720 } },
          audio: false,
        });
        if (this.destroyed || opGen !== this.videoOpGen || !this.video) {
          s.getTracks().forEach((t) => t.stop());
          return;
        }
        const track = s.getVideoTracks()[0];
        if (!track) return;
        if (this.cameraTrack) this.cameraTrack.onended = null;
        this.cameraTrack?.stop();
        this.cameraTrack = track;
        this.bindCameraTrackEnded(track);
        this.rebuildLocalStream();
        if (!this.screenTrack) await this.replaceVideoTrack(track);
        if (!this.destroyed) this.emit();
      } catch {
        if (!this.destroyed) {
          this.notice = 'Could not switch camera.';
          this.emit();
        }
      }
    }
  }

  private async replaceAudioTrack(track: MediaStreamTrack | null): Promise<void> {
    for (const slot of this.peers.values()) {
      if (this.destroyed) return;
      if (slot.audioSender) {
        await slot.audioSender.replaceTrack(track).catch(() => undefined);
      } else if (track) {
        const transceiver = slot.pc.getTransceivers().find((t) => t.receiver.track.kind === 'audio');
        if (transceiver) {
          slot.audioSender = transceiver.sender;
          await transceiver.sender.replaceTrack(track).catch(() => undefined);
          transceiver.direction = 'sendrecv';
        } else {
          slot.audioSender = slot.pc.addTrack(track, this.localStream ?? new MediaStream([track]));
        }
        await this.renegotiate(slot);
      }
    }
  }

  private async replaceVideoTrack(track: MediaStreamTrack | null): Promise<void> {
    for (const slot of this.peers.values()) {
      if (this.destroyed) return;
      if (slot.videoSender) {
        await slot.videoSender.replaceTrack(track).catch(() => undefined);
      } else if (track) {
        const transceiver = slot.pc.getTransceivers().find((t) => t.receiver.track.kind === 'video');
        if (transceiver) {
          slot.videoSender = transceiver.sender;
          await transceiver.sender.replaceTrack(track).catch(() => undefined);
          transceiver.direction = 'sendrecv';
        } else {
          slot.videoSender = slot.pc.addTrack(track, this.localStream ?? new MediaStream([track]));
        }
        await this.renegotiate(slot);
      }
    }
  }

  private renegotiate(slot: PeerSlot): Promise<void> {
    const next = slot.signalChain
      .then(async () => {
        if (this.destroyed || this.peers.get(slot.peerId) !== slot) return;
        if (slot.makingOffer || slot.pc.signalingState !== 'stable') return;
        try {
          slot.makingOffer = true;
          await slot.pc.setLocalDescription();
          if (!this.destroyed && this.peers.get(slot.peerId) === slot && slot.pc.localDescription?.type === 'offer') {
            await this.sendSignal(slot.peerId, 'offer', slot.pc.localDescription.toJSON()).catch(() => undefined);
          }
        } catch {
          // Perfect negotiation will recover on next signal if a glare occurs.
        } finally {
          slot.makingOffer = false;
        }
      })
      .catch(() => undefined);
    slot.signalChain = next;
    return next;
  }

  private attachAnalyser(key: string, stream: MediaStream): void {
    this.detachAnalyser(key);
    if (typeof window === 'undefined' || stream.getAudioTracks().length === 0) return;
    const AudioCtx = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    try {
      if (!this.audioCtx) this.audioCtx = new AudioCtx();
      const source = this.audioCtx.createMediaStreamSource(stream);
      const analyser = this.audioCtx.createAnalyser();
      analyser.fftSize = 256;
      source.connect(analyser);
      this.analysers.set(key, { analyser, source, data: new Uint8Array(new ArrayBuffer(analyser.frequencyBinCount)) });
    } catch {
      // Ignore AudioContext failures.
    }
  }

  private detachAnalyser(key: string): void {
    const entry = this.analysers.get(key);
    if (!entry) return;
    try {
      entry.source.disconnect();
    } catch {
      // Ignore.
    }
    this.analysers.delete(key);
  }

  private startSpeakingMonitor(): void {
    if (this.speakTimer) return;
    this.speakTimer = setInterval(() => {
      if (this.destroyed) return;
      if (this.audioCtx?.state === 'suspended') {
        void this.audioCtx.resume().catch(() => undefined);
      }
      const now = Date.now();
      const next = new Set<string>();
      let localRms = 0;
      for (const [key, { analyser, data }] of this.analysers) {
        if (key === 'local' && this.muted) continue;
        analyser.getByteTimeDomainData(data);
        let sum = 0;
        for (let i = 0; i < data.length; i++) {
          const v = (data[i] - 128) / 128;
          sum += v * v;
        }
        const rms = Math.sqrt(sum / data.length);
        if (key === 'local') localRms = rms;
        if (rms > 0.018) this.speakUntilMs.set(key, now + 350);
        if ((this.speakUntilMs.get(key) ?? 0) > now) next.add(key);
      }
      const targetLevel = this.muted || localRms < 0.008 ? 0 : Math.min(1, (localRms - 0.008) / 0.16);
      const smoothed =
        targetLevel > this.localAudioLevel
          ? this.localAudioLevel * 0.35 + targetLevel * 0.65
          : this.localAudioLevel * 0.6 + targetLevel * 0.4;
      const nextLevel = smoothed < 0.02 ? 0 : smoothed;
      const levelChanged =
        Math.abs(nextLevel - this.localAudioLevel) >= 0.04 || (nextLevel === 0 && this.localAudioLevel !== 0);
      const peersChanged = next.size !== this.speakingPeers.size || [...next].some((k) => !this.speakingPeers.has(k));
      if (peersChanged || levelChanged) {
        this.speakingPeers = next;
        this.localAudioLevel = nextLevel;
        this.emit();
      }
    }, 120);
  }

  private startQualityMonitor(): void {
    if (!this.onOnlineHandler && typeof window !== 'undefined') {
      this.onOnlineHandler = () => this.scheduleNetworkHandoff('Network restored — reconnecting…');
      window.addEventListener('online', this.onOnlineHandler);
    }
    const netConn =
      typeof navigator !== 'undefined'
        ? (navigator as Navigator & { connection?: EventTarget }).connection
        : undefined;
    if (!this.onNetChangeHandler && netConn && typeof netConn.addEventListener === 'function') {
      this.onNetChangeHandler = () => this.scheduleNetworkHandoff('Network changed — reconnecting…');
      netConn.addEventListener('change', this.onNetChangeHandler);
    }
    if (!this.onDeviceChangeHandler && typeof navigator !== 'undefined' && navigator.mediaDevices?.addEventListener) {
      this.onDeviceChangeHandler = () => {
        void this.refreshDevices().then(() => this.emit());
      };
      navigator.mediaDevices.addEventListener('devicechange', this.onDeviceChangeHandler);
    }
    if (this.statsTimer) return;
    this.statsTimer = setInterval(() => {
      void this.pollQuality();
    }, 3000);
  }

  private scheduleNetworkHandoff(reason: string): void {
    if (this.destroyed || this.peers.size === 0) return;
    if (this.handoffTimer) clearTimeout(this.handoffTimer);
    this.handoffTimer = setTimeout(() => {
      this.handoffTimer = null;
      void this.restartAllIce(reason);
    }, 650);
  }

  private async recoverPeerConnection(slot: PeerSlot): Promise<void> {
    if (this.destroyed || this.peers.get(slot.peerId) !== slot) return;
    const now = Date.now();
    // Refresh TURN credentials & SSE socket on silent drops (Safari/Firefox/VPN) at most once per 4s.
    if (now - this.lastIceRestartAt >= 4000) {
      this.lastIceRestartAt = now;
      this.hooks.onNetworkHandoff?.();
      if (this.hooks.refreshIceServers) {
        const fresh = await this.hooks.refreshIceServers().catch(() => null);
        if (!this.destroyed && fresh && fresh.length > 0) {
          this.iceServers = fresh;
          try {
            slot.pc.setConfiguration({ iceServers: fresh });
          } catch {
            // Proceed with current ICE servers if setConfiguration is rejected mid-negotiation.
          }
        }
      }
    }
    await this.restartPeerIce(slot);
  }

  private restartPeerIce(slot: PeerSlot): Promise<void> {
    const next = slot.signalChain
      .then(async () => {
        if (this.destroyed || this.peers.get(slot.peerId) !== slot) return;
        const { pc } = slot;
        if (pc.connectionState === 'closed' || pc.signalingState === 'closed') return;
        try {
          // Send a single explicit iceRestart offer when stable (avoid calling pc.restartIce() simultaneously,
          // which queues a competing onnegotiationneeded offer and causes self-glare).
          if (pc.signalingState === 'stable' && !slot.makingOffer) {
            slot.makingOffer = true;
            try {
              const offer = await pc.createOffer({ iceRestart: true });
              if (this.destroyed || this.peers.get(slot.peerId) !== slot || pc.signalingState !== 'stable') return;
              await pc.setLocalDescription(offer);
              if (!this.destroyed && this.peers.get(slot.peerId) === slot && pc.localDescription?.type === 'offer') {
                await this.sendSignal(slot.peerId, 'offer', pc.localDescription.toJSON()).catch(() => undefined);
              }
            } finally {
              slot.makingOffer = false;
            }
          } else if (typeof pc.restartIce === 'function') {
            pc.restartIce();
          }
        } catch {
          // Perfect negotiation will recover if glare occurred concurrently.
        }
      })
      .catch(() => undefined);
    slot.signalChain = next;
    return next;
  }

  /**
   * Triggers ICE restart across ALL active peer connections (polite & impolite) after a Wi-Fi / 5G switch
   * or manual reconnect click, refreshing TURN credentials and SSE signaling if hooks are supplied.
   */
  async restartAllIce(reason = 'Reconnecting…', force = false): Promise<void> {
    if (this.destroyed) return;
    const now = Date.now();
    if (!force && now - this.lastIceRestartAt < 1500) return;
    this.lastIceRestartAt = now;
    if (this.peers.size > 0) {
      this.handoffActive = true;
      this.notice = reason;
      this.emit();
    }
    this.hooks.onNetworkHandoff?.();
    if (this.hooks.refreshIceServers) {
      const fresh = await this.hooks.refreshIceServers().catch(() => null);
      if (!this.destroyed && fresh && fresh.length > 0) {
        this.iceServers = fresh;
        for (const slot of this.peers.values()) {
          try {
            slot.pc.setConfiguration({ iceServers: fresh });
          } catch {
            // Older browsers may reject setConfiguration while negotiating; proceed with existing servers.
          }
        }
      }
    }
    if (this.destroyed) return;
    await Promise.all([...this.peers.values()].map((slot) => this.restartPeerIce(slot)));
    if (this.destroyed) return;
    // If all peers stayed 'connected' across an in-place ICE restart, clear the handoff banner instead of leaving it stuck.
    const anyDown = [...this.peers.values()].some(
      (p) => p.pc.connectionState !== 'connected',
    );
    if (!anyDown) {
      this.handoffActive = false;
      if (this.notice === reason) this.notice = null;
      this.emit();
    }
  }

  private async pollQuality(): Promise<void> {
    if (this.destroyed || this.peers.size === 0) {
      if (this.quality !== null || this.rttMs !== null) {
        this.quality = null;
        this.rttMs = null;
        this.emit();
      }
      return;
    }
    let worstRttMs: number | null = null;
    let worstLoss = 0;
    for (const slot of this.peers.values()) {
      try {
        const stats = await slot.pc.getStats();
        let lost = 0;
        let recv = 0;
        stats.forEach((report) => {
          if (report.type === 'candidate-pair' && report.state === 'succeeded' && typeof report.currentRoundTripTime === 'number') {
            const ms = Math.round(report.currentRoundTripTime * 1000);
            if (worstRttMs === null || ms > worstRttMs) worstRttMs = ms;
          } else if (report.type === 'inbound-rtp' && (report.kind === 'audio' || report.kind === 'video')) {
            if (typeof report.packetsLost === 'number') lost += Math.max(0, report.packetsLost);
            if (typeof report.packetsReceived === 'number') recv += Math.max(0, report.packetsReceived);
          }
        });
        const dLost = Math.max(0, lost - slot.prevLost);
        const dRecv = Math.max(0, recv - slot.prevRecv);
        slot.prevLost = lost;
        slot.prevRecv = recv;
        if (dRecv + dLost > 10) {
          worstLoss = Math.max(worstLoss, dLost / (dRecv + dLost));
        }
      } catch {
        // Ignore transient stats errors.
      }
    }
    if (this.destroyed) return;
    const nextQuality: CallQuality | null =
      worstRttMs === null
        ? null
        : worstRttMs > 350 || worstLoss > 0.08
          ? 'poor'
          : worstRttMs > 160 || worstLoss > 0.03
            ? 'fair'
            : 'good';
    if (nextQuality !== this.quality || worstRttMs !== this.rttMs) {
      this.quality = nextQuality;
      this.rttMs = worstRttMs;
      this.emit();
    }
  }

  async setNoiseSuppression(enabled: boolean): Promise<boolean> {
    this.noiseSuppression = enabled;
    if (this.micTrack && typeof this.micTrack.applyConstraints === 'function') {
      try {
        await this.micTrack.applyConstraints({
          noiseSuppression: enabled,
          echoCancellation: true,
          autoGainControl: true,
        });
      } catch {
        // Some browsers ignore dynamic constraint updates; keep flag synced for next capture.
      }
    }
    this.emit();
    return this.noiseSuppression;
  }

  snapshot(): CallMediaSnapshot {
    const remoteStreams = new Map<string, MediaStream>();
    const connectionStates = new Map<string, RTCPeerConnectionState>();
    for (const [peerId, slot] of this.peers) {
      remoteStreams.set(peerId, slot.remoteStream);
      connectionStates.set(peerId, slot.pc.connectionState);
    }
    const reconnecting =
      this.handoffActive ||
      [...this.peers.values()].some(
        (slot) => slot.pc.connectionState === 'disconnected' || slot.pc.connectionState === 'failed',
      );
    return {
      localStream: this.localStream,
      remoteStreams,
      connectionStates,
      speakingPeers: new Set(this.speakingPeers),
      localAudioLevel: this.localAudioLevel,
      quality: this.quality,
      rttMs: this.rttMs,
      muted: this.muted,
      noiseSuppression: this.noiseSuppression,
      video: this.video,
      screen: this.screen,
      hasMic: !!this.micTrack,
      hasCamera: !!this.cameraTrack,
      safetyEmojis: this.safetyEmojis,
      devices: this.devices,
      selectedAudioIn: this.selectedAudioIn,
      selectedVideoIn: this.selectedVideoIn,
      selectedAudioOut: this.selectedAudioOut,
      reconnecting,
      notice: this.notice,
    };
  }

  private emit(): void {
    if (!this.destroyed) this.onChange(this.snapshot());
  }

  destroy(): void {
    this.destroyed = true;
    if (this.speakTimer) {
      clearInterval(this.speakTimer);
      this.speakTimer = null;
    }
    if (this.statsTimer) {
      clearInterval(this.statsTimer);
      this.statsTimer = null;
    }
    if (this.onOnlineHandler && typeof window !== 'undefined') {
      window.removeEventListener('online', this.onOnlineHandler);
      this.onOnlineHandler = null;
    }
    const netConn =
      typeof navigator !== 'undefined'
        ? (navigator as Navigator & { connection?: EventTarget }).connection
        : undefined;
    if (this.onNetChangeHandler && netConn && typeof netConn.removeEventListener === 'function') {
      netConn.removeEventListener('change', this.onNetChangeHandler);
      this.onNetChangeHandler = null;
    }
    if (this.onDeviceChangeHandler && typeof navigator !== 'undefined' && navigator.mediaDevices?.removeEventListener) {
      navigator.mediaDevices.removeEventListener('devicechange', this.onDeviceChangeHandler);
      this.onDeviceChangeHandler = null;
    }
    if (this.handoffTimer) {
      clearTimeout(this.handoffTimer);
      this.handoffTimer = null;
    }
    for (const peerId of [...this.peers.keys()]) this.removePeer(peerId);
    for (const key of [...this.analysers.keys()]) this.detachAnalyser(key);
    if (this.audioCtx) {
      void this.audioCtx.close().catch(() => undefined);
      this.audioCtx = null;
    }
    this.micTrack?.stop();
    this.cameraTrack?.stop();
    this.screenTrack?.stop();
    this.teardownScreenAudioMix(true);
    this.micTrack = null;
    this.cameraTrack = null;
    this.screenTrack = null;
    this.localStream = null;
    this.captionListener = null;
    this.dataListener = null;
    this.dataChannelOpenListener = null;
  }
}
