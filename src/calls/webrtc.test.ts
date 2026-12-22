import { afterEach, describe, expect, it, vi } from 'vitest';
import { CallEventStream, CallHttpError, isFatalCallStatus } from './api';
import { CallEngine } from './webrtc';

function makeMockTrack(kind: 'audio' | 'video', id: string) {
  let stopped = false;
  const track = {
    id,
    kind,
    enabled: true,
    readyState: 'live' as MediaStreamTrackState,
    onended: null as (() => void) | null,
    stop: vi.fn(() => {
      stopped = true;
      track.readyState = 'ended';
    }),
    getSettings: () => ({ deviceId: `${kind}-dev-1` }),
    applyConstraints: vi.fn(async () => undefined),
    get stopped() {
      return stopped;
    },
  };
  return track as unknown as MediaStreamTrack & { stopped: boolean; stop: ReturnType<typeof vi.fn> };
}

function makeMockStream(tracks: MediaStreamTrack[]) {
  return {
    getTracks: () => [...tracks],
    getAudioTracks: () => tracks.filter((t) => t.kind === 'audio'),
    getVideoTracks: () => tracks.filter((t) => t.kind === 'video'),
    addTrack: (t: MediaStreamTrack) => {
      if (!tracks.includes(t)) tracks.push(t);
    },
    removeTrack: (t: MediaStreamTrack) => {
      const idx = tracks.indexOf(t);
      if (idx >= 0) tracks.splice(idx, 1);
    },
  } as unknown as MediaStream;
}

function installMockWebRtcGlobals() {
  const createdPcs: FakePeerConnection[] = [];

  class FakePeerConnection {
    signalingState: RTCSignalingState = 'stable';
    connectionState: RTCPeerConnectionState = 'new';
    iceConnectionState: RTCIceConnectionState = 'new';
    localDescription: RTCSessionDescription | null = null;
    remoteDescription: RTCSessionDescription | null = null;
    currentLocalDescription: RTCSessionDescription | null = null;
    currentRemoteDescription: RTCSessionDescription | null = null;
    onicecandidate: ((ev: RTCPeerConnectionIceEvent) => void) | null = null;
    ontrack: ((ev: RTCTrackEvent) => void) | null = null;
    ondatachannel: ((ev: RTCDataChannelEvent) => void) | null = null;
    onnegotiationneeded: (() => void) | null = null;
    onconnectionstatechange: (() => void) | null = null;
    oniceconnectionstatechange: (() => void) | null = null;
    onsignalingstatechange: (() => void) | null = null;
    addedIce: RTCIceCandidateInit[] = [];
    setRemoteCalls: { desc: RTCSessionDescriptionInit; gate?: Promise<void> }[] = [];
    nextRemoteGate: Promise<void> | null = null;
    restartIce = vi.fn();
    setConfiguration = vi.fn();
    close = vi.fn(() => {
      this.connectionState = 'closed';
      this.signalingState = 'closed';
    });
    transceivers: { receiver: { track: { kind: string } }; sender: { replaceTrack: ReturnType<typeof vi.fn> }; direction: string }[] = [];

    constructor() {
      createdPcs.push(this);
    }

    addTrack(track: MediaStreamTrack) {
      const sender = { replaceTrack: vi.fn(async () => undefined) };
      this.transceivers.push({ receiver: { track: { kind: track.kind } }, sender, direction: 'sendrecv' });
      return sender as unknown as RTCRtpSender;
    }

    addTransceiver(kind: string) {
      const sender = { replaceTrack: vi.fn(async () => undefined) };
      const tr = { receiver: { track: { kind } }, sender, direction: 'recvonly' };
      this.transceivers.push(tr);
      return tr as unknown as RTCRtpTransceiver;
    }

    getTransceivers() {
      return this.transceivers as unknown as RTCRtpTransceiver[];
    }

    createDataChannel(label: string) {
      return { label, readyState: 'connecting', send: vi.fn(), close: vi.fn() } as unknown as RTCDataChannel;
    }

    async createOffer() {
      return { type: 'offer', sdp: 'v=0\r\n' } as RTCSessionDescriptionInit;
    }

    async setLocalDescription(desc?: RTCSessionDescriptionInit) {
      const d = desc ?? { type: this.remoteDescription?.type === 'offer' ? 'answer' : 'offer', sdp: 'v=0\r\n' };
      this.localDescription = { ...d, toJSON: () => d } as unknown as RTCSessionDescription;
      this.currentLocalDescription = this.localDescription;
      this.signalingState = d.type === 'offer' ? 'have-local-offer' : 'stable';
    }

    async setRemoteDescription(desc: RTCSessionDescriptionInit) {
      const gate = this.nextRemoteGate;
      this.nextRemoteGate = null;
      this.setRemoteCalls.push({ desc, gate: gate ?? undefined });
      if (gate) await gate;
      this.remoteDescription = { ...desc, toJSON: () => desc } as unknown as RTCSessionDescription;
      this.currentRemoteDescription = this.remoteDescription;
      this.signalingState = desc.type === 'offer' ? 'have-remote-offer' : 'stable';
    }

    async addIceCandidate(cand: RTCIceCandidateInit) {
      if (!this.remoteDescription) throw new Error('No remoteDescription');
      this.addedIce.push(cand);
    }

    async getStats() {
      return new Map();
    }
  }

  vi.stubGlobal('MediaStream', function (tracks: MediaStreamTrack[] = []) {
    return makeMockStream(tracks);
  });
  vi.stubGlobal('RTCPeerConnection', FakePeerConnection);
  return { createdPcs };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('CallEngine hardening', () => {
  it('stops late-resolving getDisplayMedia/getUserMedia tracks when destroyed mid-prompt', async () => {
    installMockWebRtcGlobals();
    let resolveDisplay!: (s: MediaStream) => void;
    const displayTrack = makeMockTrack('video', 'screen-1');
    const getDisplayMedia = vi.fn(
      () =>
        new Promise<MediaStream>((r) => {
          resolveDisplay = r;
        }),
    );
    const getUserMedia = vi.fn(async () => makeMockStream([makeMockTrack('audio', 'mic-1')]));
    vi.stubGlobal('navigator', {
      mediaDevices: {
        getUserMedia,
        getDisplayMedia,
        enumerateDevices: vi.fn(async () => []),
      },
    });

    const engine = new CallEngine('p-1', [], vi.fn(async () => undefined), vi.fn());
    await engine.initMedia(false);
    const pendingShare = engine.toggleScreenShare();
    engine.destroy();
    resolveDisplay(makeMockStream([displayTrack]));
    expect(await pendingShare).toBe(false);
    expect(displayTrack.stop).toHaveBeenCalledTimes(1);
  });

  it('does not turn webcam on when selecting a videoinput device while camera is off', async () => {
    installMockWebRtcGlobals();
    const getUserMedia = vi.fn(async () => makeMockStream([makeMockTrack('audio', 'mic-1')]));
    vi.stubGlobal('navigator', {
      mediaDevices: {
        getUserMedia,
        enumerateDevices: vi.fn(async () => []),
      },
    });

    const engine = new CallEngine('p-1', [], vi.fn(async () => undefined), vi.fn());
    await engine.initMedia(false);
    getUserMedia.mockClear();

    await engine.selectDevice('videoinput', 'cam-2');
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(engine.snapshot().video).toBe(false);
    expect(engine.snapshot().selectedVideoIn).toBe('cam-2');
    engine.destroy();
  });

  it('serializes handleSignal per peer so ICE candidates wait for in-flight setRemoteDescription', async () => {
    const { createdPcs } = installMockWebRtcGlobals();
    vi.stubGlobal('navigator', { mediaDevices: { enumerateDevices: vi.fn(async () => []) } });

    const sent: { to: string; kind: string }[] = [];
    const engine = new CallEngine(
      'p-a',
      [],
      async (to, kind) => {
        sent.push({ to, kind });
      },
      vi.fn(),
    );
    engine.syncParticipants([
      { peerId: 'p-a', state: 'joined' },
      { peerId: 'p-z', state: 'joined' },
    ]);
    const pc = createdPcs[0];
    let releaseRemote!: () => void;
    pc.nextRemoteGate = new Promise<void>((r) => {
      releaseRemote = r;
    });

    const offerPromise = engine.handleSignal({
      id: 1,
      callId: 'c1',
      fromPeer: 'p-z',
      fromUser: 'u-z',
      kind: 'offer',
      payload: { type: 'offer', sdp: 'v=0\r\n' },
      createdAt: 1,
    });
    const icePromise = engine.handleSignal({
      id: 2,
      callId: 'c1',
      fromPeer: 'p-z',
      fromUser: 'u-z',
      kind: 'ice',
      payload: { candidate: 'candidate:1' },
      createdAt: 2,
    });

    // While offer setRemoteDescription is still pending, ICE must not race ahead.
    expect(pc.addedIce).toEqual([]);
    releaseRemote();
    await Promise.all([offerPromise, icePromise]);
    expect(pc.addedIce).toEqual([{ candidate: 'candidate:1' }]);
    expect(sent.some((s) => s.kind === 'answer')).toBe(true);
    engine.destroy();
  });

  it('clears handoff reconnecting banner after restartAllIce when all peers stay connected', async () => {
    const { createdPcs } = installMockWebRtcGlobals();
    vi.stubGlobal('navigator', { mediaDevices: { enumerateDevices: vi.fn(async () => []) } });

    const engine = new CallEngine('p-z', [], vi.fn(async () => undefined), vi.fn());
    engine.syncParticipants([
      { peerId: 'p-z', state: 'joined' },
      { peerId: 'p-a', state: 'joined' },
    ]);
    createdPcs[0].connectionState = 'connected';
    await engine.restartAllIce('Network changed — reconnecting…', true);
    expect(engine.snapshot().reconnecting).toBe(false);
    expect(engine.snapshot().notice).toBeNull();
    engine.destroy();
  });

  it('drops stale signals from departed or unknown peers instead of recreating zombie peer connections', async () => {
    const { createdPcs } = installMockWebRtcGlobals();
    vi.stubGlobal('navigator', { mediaDevices: { enumerateDevices: vi.fn(async () => []) } });

    const engine = new CallEngine('p-a', [], vi.fn(async () => undefined), vi.fn());
    engine.syncParticipants([
      { peerId: 'p-a', state: 'joined' },
      { peerId: 'p-z', state: 'joined' },
    ]);
    expect(createdPcs).toHaveLength(1);

    // Peer leaves and is pruned.
    engine.syncParticipants([{ peerId: 'p-a', state: 'joined' }]);
    expect(createdPcs[0].close).toHaveBeenCalledTimes(1);

    // Late-arriving offer/ice from departed peer must be dropped without creating a zombie PC.
    await engine.handleSignal({
      id: 10,
      callId: 'c1',
      fromPeer: 'p-z',
      fromUser: 'u-z',
      kind: 'offer',
      payload: { type: 'offer', sdp: 'v=0\r\n' },
      createdAt: 10,
    });
    expect(createdPcs).toHaveLength(1);
    engine.destroy();
  });

  it('still applies ICE candidates during glare (ignoreOffer) while suppressing rejected ICE errors', async () => {
    const { createdPcs } = installMockWebRtcGlobals();
    vi.stubGlobal('navigator', { mediaDevices: { enumerateDevices: vi.fn(async () => []) } });

    // 'p-z' > 'p-a' -> impolite peer, so colliding remote offer sets ignoreOffer = true.
    const engine = new CallEngine('p-z', [], vi.fn(async () => undefined), vi.fn());
    engine.syncParticipants([
      { peerId: 'p-z', state: 'joined' },
      { peerId: 'p-a', state: 'joined' },
    ]);
    const pc = createdPcs[0];
    // Simulate local offer already in progress (have-local-offer) + remoteDescription already present from earlier negotiation.
    await pc.setRemoteDescription({ type: 'answer', sdp: 'v=0\r\n' });
    await pc.setLocalDescription({ type: 'offer', sdp: 'v=0\r\n' });

    await engine.handleSignal({
      id: 1,
      callId: 'c1',
      fromPeer: 'p-a',
      fromUser: 'u-a',
      kind: 'offer',
      payload: { type: 'offer', sdp: 'v=0\r\n' },
      createdAt: 1,
    });
    // Subsequent ICE candidate from p-a must still be passed to addIceCandidate (not silently dropped).
    await engine.handleSignal({
      id: 2,
      callId: 'c1',
      fromPeer: 'p-a',
      fromUser: 'u-a',
      kind: 'ice',
      payload: { candidate: 'candidate:glare-1' },
      createdAt: 2,
    });
    expect(pc.addedIce).toEqual([{ candidate: 'candidate:glare-1' }]);
    engine.destroy();
  });
});

describe('CallEventStream hardening', () => {
  it('ignores stale onerror callbacks from an EventSource replaced by reconnectNow()', () => {
    vi.useFakeTimers();
    const instances: FakeEventSource[] = [];
    class FakeEventSource {
      closed = false;
      onerror: (() => void) | null = null;
      listeners = new Map<string, ((ev: MessageEvent) => void)[]>();
      constructor(public url: string) {
        instances.push(this);
      }
      addEventListener(type: string, fn: (ev: MessageEvent) => void) {
        const list = this.listeners.get(type) ?? [];
        list.push(fn);
        this.listeners.set(type, list);
      }
      emit(type: string, data: unknown) {
        for (const fn of this.listeners.get(type) ?? []) fn({ data: JSON.stringify(data) } as MessageEvent);
      }
      close() {
        this.closed = true;
      }
    }
    vi.stubGlobal('EventSource', FakeEventSource);

    const onSignal = vi.fn();
    const stream = CallEventStream.forMember('acct', 'call-1', 'p-1', vi.fn(), onSignal);
    stream.start();
    expect(instances).toHaveLength(1);
    const first = instances[0];

    // Deduplicate replayed signals by monotonic signal ID.
    first.emit('signal', { id: 5, callId: 'call-1', fromPeer: 'p-2', fromUser: 'u-2', kind: 'ice', payload: {}, createdAt: 1 });
    first.emit('signal', { id: 5, callId: 'call-1', fromPeer: 'p-2', fromUser: 'u-2', kind: 'ice', payload: {}, createdAt: 1 });
    expect(onSignal).toHaveBeenCalledTimes(1);

    stream.reconnectNow();
    expect(first.closed).toBe(true);
    expect(instances).toHaveLength(2);

    // Stale async events/errors on replaced EventSource must be ignored.
    first.emit('signal', { id: 6, callId: 'call-1', fromPeer: 'p-2', fromUser: 'u-2', kind: 'ice', payload: {}, createdAt: 2 });
    expect(onSignal).toHaveBeenCalledTimes(1);

    first.onerror?.();
    vi.advanceTimersByTime(5000);
    expect(instances).toHaveLength(2);

    stream.stop();
    expect(instances[1].closed).toBe(true);
    vi.useRealTimers();
  });

  it('classifies fatal call HTTP statuses accurately', () => {
    expect(isFatalCallStatus(new CallHttpError(404, 'gone'))).toBe(true);
    expect(isFatalCallStatus(new CallHttpError(403, 'denied'))).toBe(true);
    expect(isFatalCallStatus(new CallHttpError(401, 'unauth'))).toBe(true);
    expect(isFatalCallStatus(new CallHttpError(410, 'ended'))).toBe(true);
    expect(isFatalCallStatus(new CallHttpError(500, 'server'))).toBe(false);
    expect(isFatalCallStatus(new Error('network'))).toBe(false);
  });
});
