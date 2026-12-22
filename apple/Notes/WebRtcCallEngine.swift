import AVFoundation
import CoreMedia
import Foundation
import Network
import NotesKit
import Observation
import SwiftUI
@preconcurrency import WebRTC

#if os(macOS)
import AppKit
#else
import UIKit
#endif

/// Native WebRTC mesh engine using `stasel/WebRTC` with MDN Perfect Negotiation,
/// multi-peer video/audio tracks, camera switching, speaker routing, graceful mic/camera fallbacks,
/// and DTLS-SRTP SDP fingerprint extraction for 4-emoji E2EE verification.
@MainActor
@Observable
final class WebRtcCallEngine {
    struct Callbacks {
        let onSignal: @MainActor (_ toPeer: String, _ kind: CallSignalKind, _ payload: JSONValue) -> Void
        let onSafetyEmojis: @MainActor (_ emojis: [String]) -> Void
        let onDataMessage: @MainActor (_ fromPeer: String, _ payload: JSONValue) -> Void
        let onDataChannelOpen: @MainActor (_ peerId: String) -> Void
        let onNetworkHandoff: @MainActor () -> Void
        let onSpeakerRouteChanged: (@MainActor (_ speakerOn: Bool) -> Void)?
    }

    enum CallQuality: String, Sendable {
        case good, fair, poor
    }

    private(set) var localVideoTrack: RTCVideoTrack?
    private(set) var remoteVideoTracks: [String: RTCVideoTrack] = [:]
    private(set) var speakingPeers: Set<String> = []
    private(set) var localAudioLevel: Double = 0
    private(set) var quality: CallQuality?
    private(set) var rttMs: Int?
    private(set) var hasLocalAudio = false
    private(set) var localVideoActive = false
    private(set) var screenShareActive = false
    private(set) var reconnecting = false
    private(set) var handoffNotice: String?

    @ObservationIgnored private var statsTask: Task<Void, Never>?
    @ObservationIgnored private var pathMonitor: NWPathMonitor?
    @ObservationIgnored private var pathHandoffTask: Task<Void, Never>?
    @ObservationIgnored private var lastPathSignature: String?
    @ObservationIgnored private var lastIceRestartAt: TimeInterval = 0
    @ObservationIgnored private var handoffActive = false
    @ObservationIgnored private var soloAudioEngine: AVAudioEngine?
    @ObservationIgnored private var captionAudioEngine: AVAudioEngine?
    @ObservationIgnored private var captionTapState: CaptionAudioTapState?
    @ObservationIgnored private var localSpeakUntil: TimeInterval = 0
    @ObservationIgnored private var peerSpeakUntil: [String: TimeInterval] = [:]
    @ObservationIgnored private var screenCapturer: CallScreenCapturer?
    @ObservationIgnored private var screenVideoTrack: RTCVideoTrack?

    @ObservationIgnored private static var sslInitialized = false
    @ObservationIgnored private var factory: RTCPeerConnectionFactory?
    @ObservationIgnored private var localAudioTrack: RTCAudioTrack?
    @ObservationIgnored private var capturer: RTCCameraVideoCapturer?
    @ObservationIgnored private var currentCameraPosition: AVCaptureDevice.Position = .front
    @ObservationIgnored private var currentMacCameraIndex = 0
    @ObservationIgnored private var localPeerId = ""
    @ObservationIgnored private var iceServers: [RTCIceServer] = []
    @ObservationIgnored private var callbacks: Callbacks?
    @ObservationIgnored private var peers: [String: PeerSlot] = [:]
    @ObservationIgnored private var remoteAudioTracks: [String: RTCAudioTrack] = [:]
    @ObservationIgnored private var peerVolumes: [String: Double] = [:]
    @ObservationIgnored private var deafened = false
    @ObservationIgnored private var userMuted = false
    @ObservationIgnored private var audioInterrupted = false
    @ObservationIgnored private var desiredSpeakerOn = true
    @ObservationIgnored private var interruptionObserver: NSObjectProtocol?
    @ObservationIgnored private var routeChangeObserver: NSObjectProtocol?
    @ObservationIgnored private var isActive = false
    @ObservationIgnored private var engineGen: UInt64 = 0
    @ObservationIgnored private var audioSessionConfigured = false
    @ObservationIgnored private var screenShareStarting = false

    fileprivate final class PeerSlot: NSObject, @unchecked Sendable {
        let remotePeerId: String
        let polite: Bool
        let connection: RTCPeerConnection
        var makingOffer = false
        var settingRemoteOffer = false
        var ignoreOffer = false
        var pendingIce: [RTCIceCandidate] = []
        var localFingerprint: String?
        var remoteFingerprint: String?
        var disconnectTask: Task<Void, Never>?
        var captionChannel: RTCDataChannel?
        var prevLost: Double = 0
        var prevRecv: Double = 0
        weak var owner: WebRtcCallEngine?

        init(remotePeerId: String, polite: Bool, connection: RTCPeerConnection, owner: WebRtcCallEngine) {
            self.remotePeerId = remotePeerId
            self.polite = polite
            self.connection = connection
            self.owner = owner
            super.init()
            connection.delegate = self
        }
    }

    /// Initializes WebRTC factory and local audio/video tracks (with graceful fallback when hardware/permissions are absent).
    func start(
        localPeerId: String,
        iceServers: [IceServerEntry],
        wantVideo: Bool,
        startMuted: Bool,
        speakerOn: Bool,
        callbacks: Callbacks
    ) async {
        stop()
        engineGen &+= 1
        let gen = engineGen
        isActive = true
        self.localPeerId = localPeerId
        self.callbacks = callbacks
        self.iceServers = iceServers.map { entry in
            if let user = entry.username, let cred = entry.credential {
                return RTCIceServer(urlStrings: entry.urls, username: user, credential: cred)
            }
            return RTCIceServer(urlStrings: entry.urls)
        }

        if !Self.sslInitialized {
            RTCInitializeSSL()
            Self.sslInitialized = true
        }
        let encoder = RTCDefaultVideoEncoderFactory()
        let decoder = RTCDefaultVideoDecoderFactory()
        let f = RTCPeerConnectionFactory(encoderFactory: encoder, decoderFactory: decoder)
        self.factory = f
        self.userMuted = startMuted
        self.desiredSpeakerOn = speakerOn
        self.audioInterrupted = false

        configureAudioSession(speakerOn: speakerOn, explicitUserChoice: false)
        installAudioSessionObservers()

        let audioAllowed = await requestMediaPermission(for: .audio)
        guard isActive, engineGen == gen, self.factory != nil else { return }
        if audioAllowed {
            let audioSource = f.audioSource(with: RTCMediaConstraints(mandatoryConstraints: nil, optionalConstraints: nil))
            let track = f.audioTrack(with: audioSource, trackId: "audio0")
            track.isEnabled = !startMuted
            self.localAudioTrack = track
            self.hasLocalAudio = true
        } else {
            self.hasLocalAudio = false
        }

        if wantVideo {
            await enableLocalVideo()
            guard isActive, engineGen == gen else { return }
        }
        if hasLocalAudio && !startMuted && peers.isEmpty {
            startSoloMicMonitor()
        }
        updateProximityMonitoring()
        startStatsMonitor()
        startNetworkPathMonitor()
    }

    private func startNetworkPathMonitor() {
        stopNetworkPathMonitor()
        let monitor = NWPathMonitor()
        self.pathMonitor = monitor
        monitor.pathUpdateHandler = { [weak self] path in
            let sig: String
            if path.status == .satisfied {
                // Key only on the primary active interface so idle VPN/utun churn never causes spurious ICE restarts.
                let primary = path.availableInterfaces.first.map { "\(String(describing: $0.type)):\($0.name)" } ?? "none"
                sig = "ok|\(primary)"
            } else {
                sig = "down"
            }
            Task { @MainActor [weak self] in
                self?.handleNetworkPathSignature(sig)
            }
        }
        monitor.start(queue: DispatchQueue(label: "dev.notesapp.call.nwpath", qos: .utility))
    }

    private func stopNetworkPathMonitor() {
        pathHandoffTask?.cancel()
        pathHandoffTask = nil
        pathMonitor?.cancel()
        pathMonitor = nil
        lastPathSignature = nil
    }

    private func handleNetworkPathSignature(_ sig: String) {
        let prev = lastPathSignature
        lastPathSignature = sig
        guard isActive, let prev, prev != sig, sig.hasPrefix("ok|"), !peers.isEmpty else { return }
        pathHandoffTask?.cancel()
        pathHandoffTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .milliseconds(750))
            guard !Task.isCancelled, let self, self.isActive else { return }
            await self.restartAllIce(reason: "Network switched — reconnecting…")
        }
    }

    /// Triggers bidirectional ICE restart across ALL active peers (polite & impolite) after a Wi-Fi ↔ 5G switch.
    func restartAllIce(reason: String = "Reconnecting…", force: Bool = false) async {
        guard isActive else { return }
        let now = Date().timeIntervalSinceReferenceDate
        if !force && now - lastIceRestartAt < 1.5 { return }
        lastIceRestartAt = now
        if !peers.isEmpty {
            handoffActive = true
            handoffNotice = reason
            refreshReconnectingFlag()
        }
        callbacks?.onNetworkHandoff()
        let slots = Array(peers.values)
        for slot in slots {
            await restartPeerIce(slot)
        }
        refreshReconnectingFlag()
    }

    fileprivate func restartPeerIce(_ slot: PeerSlot) async {
        guard isActive, isCurrent(slot) else { return }
        if slot.connection.signalingState == .stable {
            await negotiate(slot: slot, iceRestart: true)
        } else {
            slot.connection.restartIce()
        }
    }

    fileprivate func refreshReconnectingFlag() {
        let anyDown = peers.values.contains {
            let s = $0.connection.iceConnectionState
            return s == .disconnected || s == .failed
        }
        if !anyDown && !peers.isEmpty {
            let allGood = peers.values.allSatisfy {
                let s = $0.connection.iceConnectionState
                return s == .connected || s == .completed
            }
            if allGood {
                handoffActive = false
                handoffNotice = nil
            }
        }
        reconnecting = handoffActive || anyDown
    }

    func stop() {
        engineGen &+= 1
        isActive = false
        stopNetworkPathMonitor()
        handoffActive = false
        handoffNotice = nil
        reconnecting = false
        removeAudioSessionObservers()
        audioInterrupted = false
        stopCaptionAudioCapture()
        stopSoloMicMonitor()
        statsTask?.cancel()
        statsTask = nil
        speakingPeers = []
        localAudioLevel = 0
        localSpeakUntil = 0
        peerSpeakUntil.removeAll()
        quality = nil
        rttMs = nil
        capturer?.stopCapture()
        capturer = nil
        localVideoTrack?.isEnabled = false
        localVideoTrack = nil
        if let sc = screenCapturer {
            Task { await sc.stop() }
        }
        screenCapturer = nil
        screenVideoTrack?.isEnabled = false
        screenVideoTrack = nil
        screenShareActive = false
        screenShareStarting = false
        localAudioTrack?.isEnabled = false
        localAudioTrack = nil
        for (_, slot) in peers {
            slot.disconnectTask?.cancel()
            slot.disconnectTask = nil
            slot.captionChannel?.delegate = nil
            slot.captionChannel?.close()
            slot.captionChannel = nil
            slot.connection.delegate = nil
            slot.connection.close()
        }
        peers.removeAll()
        remoteVideoTracks.removeAll()
        remoteAudioTracks.removeAll()
        deafened = false
        hasLocalAudio = false
        localVideoActive = false
        factory = nil
        callbacks = nil
        if audioSessionConfigured {
            deactivateAudioSession()
        }
        updateProximityMonitoring()
    }

    func setMuted(_ muted: Bool) {
        userMuted = muted
        captionTapState?.setSilenced(userMuted || audioInterrupted)
        localAudioTrack?.isEnabled = !muted && !audioInterrupted
        if muted {
            localAudioLevel = 0
            localSpeakUntil = 0
            speakingPeers.remove(localPeerId)
        } else if hasLocalAudio && peers.isEmpty {
            startSoloMicMonitor()
        }
    }

    func setDeafened(_ next: Bool) {
        deafened = next
        for (pid, track) in remoteAudioTracks {
            applyRemoteAudio(track, peerId: pid)
        }
    }

    func setPeerVolume(_ volume: Double, for peerId: String) {
        let clamped = min(max(volume, 0.0), 2.0)
        peerVolumes[peerId] = clamped
        if let track = remoteAudioTracks[peerId] {
            applyRemoteAudio(track, peerId: peerId)
        }
    }

    fileprivate func registerRemoteAudio(_ track: RTCAudioTrack, peerId: String) {
        remoteAudioTracks[peerId] = track
        applyRemoteAudio(track, peerId: peerId)
    }

    fileprivate func clearRemoteAudio(peerId: String) {
        remoteAudioTracks.removeValue(forKey: peerId)
    }

    private func applyRemoteAudio(_ track: RTCAudioTrack, peerId: String) {
        let silenced = deafened || audioInterrupted
        track.isEnabled = !silenced
        let vol = silenced ? 0.0 : (peerVolumes[peerId] ?? 1.0)
        track.source.volume = vol
    }

    func setVideoEnabled(_ enabled: Bool) async {
        guard isActive else { return }
        let gen = engineGen
        if enabled {
            if localVideoTrack == nil {
                await enableLocalVideo()
                guard isActive, engineGen == gen, self.factory != nil else { return }
                if !screenShareActive { attachVideoTrackToExistingPeers(localVideoTrack) }
            } else {
                localVideoTrack?.isEnabled = true
                startCameraCapture()
                localVideoActive = true
                if !screenShareActive { attachVideoTrackToExistingPeers(localVideoTrack) }
            }
        } else {
            localVideoTrack?.isEnabled = false
            await capturer?.stopCapture()
            guard isActive, engineGen == gen else { return }
            localVideoActive = false
            if !screenShareActive { attachVideoTrackToExistingPeers(nil) }
        }
        updateProximityMonitoring()
    }

    func setScreenShareEnabled(_ enabled: Bool) async -> Bool {
        guard isActive else { return false }
        let gen = engineGen
        if enabled {
            guard !screenShareActive, !screenShareStarting, let factory else { return screenShareActive }
            screenShareStarting = true
            defer { if engineGen == gen { screenShareStarting = false } }
            let src = factory.videoSource()
            let track = factory.videoTrack(with: src, trackId: "screen0")
            track.isEnabled = true
            let cap = CallScreenCapturer(videoSource: src)
            let ok = await cap.start()
            guard ok, isActive, engineGen == gen, screenShareStarting, !screenShareActive else {
                await cap.stop()
                return screenShareActive
            }
            if let oldCap = screenCapturer {
                await oldCap.stop()
            }
            screenCapturer = cap
            screenVideoTrack = track
            screenShareActive = true
            attachVideoTrackToExistingPeers(track)
            updateProximityMonitoring()
            return true
        } else {
            screenShareStarting = false
            if let cap = screenCapturer {
                await cap.stop()
            }
            guard engineGen == gen else { return false }
            screenCapturer = nil
            screenVideoTrack?.isEnabled = false
            screenVideoTrack = nil
            screenShareActive = false
            if isActive {
                attachVideoTrackToExistingPeers(localVideoActive ? localVideoTrack : nil)
                updateProximityMonitoring()
            }
            return false
        }
    }

    func switchCamera() {
        guard isActive, localVideoActive else { return }
        #if os(iOS)
        currentCameraPosition = (currentCameraPosition == .front) ? .back : .front
        #else
        let devices = RTCCameraVideoCapturer.captureDevices()
        if devices.count > 1 {
            currentMacCameraIndex = (currentMacCameraIndex + 1) % devices.count
        }
        #endif
        startCameraCapture()
    }

    func setSpeaker(_ on: Bool) {
        desiredSpeakerOn = on
        configureAudioSession(speakerOn: on, explicitUserChoice: true)
        updateProximityMonitoring()
    }

    /// Synchronizes our mesh peer connections with the currently joined remote peer IDs.
    func syncPeers(_ remotePeerIds: Set<String>) {
        guard isActive else { return }
        let removed = Set(peers.keys).subtracting(remotePeerIds)
        for pid in removed {
            closePeer(pid)
        }
        for pid in remotePeerIds where pid != localPeerId && peers[pid] == nil {
            _ = ensurePeer(pid)
        }
        if peers.count != 1 {
            callbacks?.onSafetyEmojis([])
        }
    }

    /// Processes an incoming signaling message (`offer`, `answer`, `ice`, `bye`) from a remote peer.
    func handleSignal(_ signal: CallSignalEvent) async {
        guard isActive, signal.fromPeer != localPeerId else { return }
        if let to = signal.toPeer, !to.isEmpty, to != localPeerId { return }

        switch signal.kind {
        case .caption, .control:
            break
        case .bye:
            closePeer(signal.fromPeer)
        case .offer, .answer:
            guard let slot = ensurePeer(signal.fromPeer) else { return }
            let sdpString = signal.payload["sdp"]?.stringValue ?? ""
            guard !sdpString.isEmpty else { return }
            let type: RTCSdpType = (signal.kind == .offer) ? .offer : .answer
            let desc = RTCSessionDescription(type: type, sdp: sdpString)
            let offerCollision = (type == .offer) && (slot.makingOffer || slot.connection.signalingState != .stable)
            slot.ignoreOffer = !slot.polite && offerCollision
            if slot.ignoreOffer { return }
            if type == .offer { slot.settingRemoteOffer = true }
            defer { if type == .offer { slot.settingRemoteOffer = false } }
            do {
                if offerCollision && slot.connection.signalingState == .haveLocalOffer {
                    try await setLocalDescription(slot.connection, RTCSessionDescription(type: .rollback, sdp: ""))
                    guard isCurrent(slot) else { return }
                }
                do {
                    try await setRemoteDescription(slot.connection, desc)
                } catch {
                    // Polite peer glare recovery: if a concurrent createOffer transitioned to haveLocalOffer before
                    // setRemoteDescription ran, roll back and apply the remote offer cleanly.
                    guard type == .offer, slot.polite, isCurrent(slot),
                          slot.connection.signalingState == .haveLocalOffer else {
                        throw error
                    }
                    try await setLocalDescription(slot.connection, RTCSessionDescription(type: .rollback, sdp: ""))
                    guard isCurrent(slot) else { return }
                    try await setRemoteDescription(slot.connection, desc)
                }
                guard isCurrent(slot) else { return }
                slot.remoteFingerprint = Calls.extractSdpFingerprint(sdpString)
                maybeEmitSafetyEmojis(for: slot)
                await flushPendingIce(for: slot)
                guard isCurrent(slot) else { return }
                if type == .offer {
                    let answer = try await createAnswer(slot.connection)
                    guard isCurrent(slot) else { return }
                    try await setLocalDescription(slot.connection, answer)
                    guard isCurrent(slot) else { return }
                    slot.localFingerprint = Calls.extractSdpFingerprint(answer.sdp)
                    maybeEmitSafetyEmojis(for: slot)
                    callbacks?.onSignal(signal.fromPeer, .answer, [
                        "type": "answer",
                        "sdp": .string(answer.sdp),
                    ])
                }
            } catch {
                // Ignore glare/transient SDP race; next renegotiation recovers.
            }
        case .ice:
            guard let slot = ensurePeer(signal.fromPeer) else { return }
            guard let candStr = signal.payload["candidate"]?.stringValue, !candStr.isEmpty else { return }
            let mid = signal.payload["sdpMid"]?.stringValue
            let lineIdx = Int32(signal.payload["sdpMLineIndex"]?.intValue ?? 0)
            let candidate = RTCIceCandidate(sdp: candStr, sdpMLineIndex: lineIdx, sdpMid: mid)
            if slot.connection.remoteDescription == nil {
                slot.pendingIce.append(candidate)
            } else {
                try? await addIceCandidate(slot.connection, candidate)
            }
        }
    }

    // MARK: - Peer Connection Setup

    private func ensurePeer(_ remotePeerId: String) -> PeerSlot? {
        if let existing = peers[remotePeerId] { return existing }
        stopSoloMicMonitor()
        guard let factory else { return nil }
        let config = RTCConfiguration()
        config.iceServers = iceServers
        config.sdpSemantics = .unifiedPlan
        config.continualGatheringPolicy = .gatherContinually
        let constraints = RTCMediaConstraints(mandatoryConstraints: nil, optionalConstraints: nil)
        guard let pc = factory.peerConnection(with: config, constraints: constraints, delegate: nil) else { return nil }

        // Attach delegate and register PeerSlot BEFORE adding tracks/transceivers so initial
        // `peerConnectionShouldNegotiate` fires on the live slot instead of being dropped into `nil`.
        let polite = localPeerId < remotePeerId
        let slot = PeerSlot(remotePeerId: remotePeerId, polite: polite, connection: pc, owner: self)
        peers[remotePeerId] = slot

        let streamIds = ["stream0"]
        if let audio = localAudioTrack {
            pc.add(audio, streamIds: streamIds)
        } else {
            let rxInit = RTCRtpTransceiverInit()
            rxInit.direction = .recvOnly
            pc.addTransceiver(of: .audio, init: rxInit)
        }
        let outgoingVideo = screenShareActive ? screenVideoTrack : (localVideoActive ? localVideoTrack : nil)
        if let video = outgoingVideo {
            pc.add(video, streamIds: streamIds)
        } else {
            let rxInit = RTCRtpTransceiverInit()
            rxInit.direction = .recvOnly
            pc.addTransceiver(of: .video, init: rxInit)
        }
        if !polite {
            let dcConfig = RTCDataChannelConfiguration()
            if let dc = pc.dataChannel(forLabel: "captions", configuration: dcConfig) {
                attachCaptionChannel(dc, to: slot)
            }
        }
        return slot
    }

    private func attachCaptionChannel(_ channel: RTCDataChannel, to slot: PeerSlot) {
        if slot.captionChannel === channel { return }
        slot.captionChannel?.delegate = nil
        slot.captionChannel?.close()
        slot.captionChannel = channel
        channel.delegate = slot
        // Incoming data channels delivered via didOpen may already be .open, so notify listeners immediately.
        if channel.readyState == .open {
            callbacks?.onDataChannelOpen(slot.remotePeerId)
        }
    }

    /// Starts lightweight local microphone tapping for live captions (~100 ms 16 kHz linear16 PCM frames for
    /// Deepgram Nova-3 WebSocket streaming, or tightened VAD WAV chunks for Whisper fallback).
    /// Returns `true` if audio capture started cleanly, `false` if unavailable on this device/route.
    @discardableResult
    func startCaptionAudioCapture(
        onPcm: (@Sendable (Data) -> Void)? = nil,
        onWavChunk: (@Sendable (Data) -> Void)? = nil
    ) -> Bool {
        stopCaptionAudioCapture()
        guard isActive,
              hasLocalAudio,
              onPcm != nil || onWavChunk != nil,
              ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] == nil else { return false }
        // Avoid running two simultaneous AVAudioEngine mic taps when solo (caption tap also drives local RMS meter).
        stopSoloMicMonitor()
        let audioEngine = AVAudioEngine()
        let input = audioEngine.inputNode
        let format = input.outputFormat(forBus: 0)
        guard format.channelCount > 0, format.sampleRate > 0 else {
            if peers.isEmpty && !userMuted { startSoloMicMonitor() }
            return false
        }
        let state = CaptionAudioTapState(
            silenced: userMuted || audioInterrupted,
            onPcm: onPcm,
            onWavChunk: onWavChunk
        )
        input.installTap(onBus: 0, bufferSize: 2048, format: format) { [weak self] buffer, _ in
            let rms = state.ingest(buffer: buffer, sampleRate: format.sampleRate)
            Task { @MainActor [weak self] in
                self?.applyLocalMicRms(rms)
            }
        }
        do {
            try audioEngine.start()
            captionAudioEngine = audioEngine
            captionTapState = state
            return true
        } catch {
            input.removeTap(onBus: 0)
            if peers.isEmpty && !userMuted { startSoloMicMonitor() }
            return false
        }
    }

    func stopCaptionAudioCapture() {
        captionTapState?.stop()
        captionTapState = nil
        if let audioEngine = captionAudioEngine {
            audioEngine.inputNode.removeTap(onBus: 0)
            audioEngine.stop()
            captionAudioEngine = nil
        }
        if isActive && peers.isEmpty && hasLocalAudio && !userMuted {
            startSoloMicMonitor()
        }
    }

    /// Broadcasts a JSON payload (`caption`, `reaction`, or `hand`) over the DTLS-encrypted `"captions"` DataChannel.
    /// Returns `true` when delivered to every active peer (or in a solo call with no remote peers yet).
    @discardableResult
    func broadcastData(_ payload: JSONValue) -> Bool {
        guard isActive else { return false }
        if peers.isEmpty { return true }
        guard let data = try? JSONEncoder().encode(payload) else { return false }
        let buffer = RTCDataBuffer(data: data, isBinary: false)
        var allDelivered = true
        for (_, slot) in peers {
            if let dc = slot.captionChannel, dc.readyState == .open, dc.bufferedAmount < 262_144 {
                if !dc.sendData(buffer) { allDelivered = false }
            } else {
                allDelivered = false
            }
        }
        return allDelivered
    }

    /// Sends a JSON payload to a single peer over its `"captions"` DataChannel (used to sync raised-hand state to late joiners).
    @discardableResult
    func sendData(_ payload: JSONValue, to peerId: String) -> Bool {
        guard isActive, let dc = peers[peerId]?.captionChannel, dc.readyState == .open, dc.bufferedAmount < 262_144 else {
            return false
        }
        guard let data = try? JSONEncoder().encode(payload) else { return false }
        return dc.sendData(RTCDataBuffer(data: data, isBinary: false))
    }

    /// Whether `slot` still belongs to the live call, so work resumed after an `await` can drop a replaced or closed peer.
    private func isCurrent(_ slot: PeerSlot) -> Bool {
        isActive && peers[slot.remotePeerId] === slot
    }

    private func closePeer(_ peerId: String) {
        if let slot = peers.removeValue(forKey: peerId) {
            slot.disconnectTask?.cancel()
            slot.disconnectTask = nil
            slot.captionChannel?.delegate = nil
            slot.captionChannel?.close()
            slot.captionChannel = nil
            slot.connection.delegate = nil
            slot.connection.close()
        }
        remoteVideoTracks.removeValue(forKey: peerId)
        remoteAudioTracks.removeValue(forKey: peerId)
        peerVolumes.removeValue(forKey: peerId)
        peerSpeakUntil.removeValue(forKey: peerId)
        if peers.isEmpty && isActive && hasLocalAudio && localAudioTrack?.isEnabled == true {
            startSoloMicMonitor()
        }
        if peers.count != 1 {
            callbacks?.onSafetyEmojis([])
        }
    }

    private func attachVideoTrackToExistingPeers(_ track: RTCVideoTrack?) {
        for (_, slot) in peers {
            if let existing = slot.connection.transceivers.first(where: { $0.mediaType == .video }) {
                let wasSending = existing.direction == .sendRecv || existing.direction == .sendOnly
                let wantDir: RTCRtpTransceiverDirection = track != nil ? .sendRecv : .recvOnly
                existing.sender.track = track
                existing.setDirection(wantDir, error: nil)
                if track != nil && !wasSending && slot.connection.signalingState == .stable {
                    Task { await self.negotiate(slot: slot) }
                }
            } else if let track {
                slot.connection.add(track, streamIds: ["stream0"])
            }
        }
    }

    private func negotiate(slot: PeerSlot, iceRestart: Bool = false) async {
        guard isCurrent(slot) else { return }
        // Let the impolite peer send the initial offer (matching `src/calls/webrtc.ts`) to avoid opening glare.
        if !iceRestart && slot.polite && slot.connection.localDescription == nil && slot.connection.remoteDescription == nil {
            return
        }
        guard !slot.makingOffer, !slot.settingRemoteOffer, slot.connection.signalingState == .stable else { return }
        slot.makingOffer = true
        defer { slot.makingOffer = false }
        do {
            let offer = try await createOffer(slot.connection, iceRestart: iceRestart)
            guard isCurrent(slot), !slot.settingRemoteOffer, slot.connection.signalingState == .stable else { return }
            try await setLocalDescription(slot.connection, offer)
            guard isCurrent(slot) else { return }
            slot.localFingerprint = Calls.extractSdpFingerprint(offer.sdp)
            maybeEmitSafetyEmojis(for: slot)
            callbacks?.onSignal(slot.remotePeerId, .offer, [
                "type": "offer",
                "sdp": .string(offer.sdp),
            ])
        } catch {
            // Glare or closed connection.
        }
    }

    private func flushPendingIce(for slot: PeerSlot) async {
        guard !slot.pendingIce.isEmpty else { return }
        let queued = slot.pendingIce
        slot.pendingIce.removeAll()
        for c in queued {
            guard isCurrent(slot) else { return }
            try? await addIceCandidate(slot.connection, c)
        }
    }

    private func startSoloMicMonitor() {
        guard isActive,
              soloAudioEngine == nil,
              captionAudioEngine == nil,
              peers.isEmpty,
              hasLocalAudio,
              localAudioTrack?.isEnabled == true,
              ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] == nil else { return }
        let engine = AVAudioEngine()
        let input = engine.inputNode
        let format = input.outputFormat(forBus: 0)
        guard format.channelCount > 0, format.sampleRate > 0 else { return }
        input.installTap(onBus: 0, bufferSize: 4096, format: format) { [weak self] buffer, _ in
            let rms = WebRtcCallEngine.computeRms(buffer)
            Task { @MainActor [weak self] in
                self?.applyLocalMicRms(rms)
            }
        }
        do {
            try engine.start()
            soloAudioEngine = engine
        } catch {
            input.removeTap(onBus: 0)
        }
    }

    private func stopSoloMicMonitor() {
        guard let engine = soloAudioEngine else { return }
        engine.inputNode.removeTap(onBus: 0)
        engine.stop()
        soloAudioEngine = nil
    }

    nonisolated private static func computeRms(_ buffer: AVAudioPCMBuffer) -> Double {
        let count = Int(buffer.frameLength)
        guard count > 0, let channel = buffer.floatChannelData?[0] else { return 0 }
        var sumSq = 0.0
        for i in 0..<count {
            let s = Double(channel[i])
            sumSq += s * s
        }
        return sqrt(sumSq / Double(count))
    }

    private func applyLocalMicRms(_ rms: Double) {
        guard isActive, localAudioTrack?.isEnabled == true else {
            if localAudioLevel != 0 { localAudioLevel = 0 }
            if speakingPeers.contains(localPeerId) { speakingPeers.remove(localPeerId) }
            return
        }
        let now = Date().timeIntervalSinceReferenceDate
        let target = rms < 0.008 ? 0.0 : min(1.0, (rms - 0.008) / 0.16)
        let smoothed = target > localAudioLevel
            ? (localAudioLevel * 0.35 + target * 0.65)
            : (localAudioLevel * 0.60 + target * 0.40)
        let nextLevel = smoothed < 0.02 ? 0.0 : smoothed
        if rms > 0.015 {
            localSpeakUntil = now + 0.4
        }
        if abs(nextLevel - localAudioLevel) >= 0.04 || (nextLevel == 0 && localAudioLevel != 0) {
            localAudioLevel = nextLevel
        }
        let shouldSpeak = now < localSpeakUntil
        if shouldSpeak && !speakingPeers.contains(localPeerId) {
            speakingPeers.insert(localPeerId)
        } else if !shouldSpeak && speakingPeers.contains(localPeerId) {
            speakingPeers.remove(localPeerId)
        }
    }

    private func startStatsMonitor() {
        statsTask?.cancel()
        statsTask = Task { [weak self] in
            var tick = 0
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(250))
                guard !Task.isCancelled, let self, self.isActive else { break }
                tick += 1
                await self.pollStats(includeQuality: tick % 6 == 0)
            }
        }
    }

    private func pollStats(includeQuality: Bool) async {
        let now = Date().timeIntervalSinceReferenceDate
        let currentPeers = Array(peers)
        if currentPeers.isEmpty {
            if quality != nil { quality = nil }
            if rttMs != nil { rttMs = nil }
            // Keep solo mic indicator active; only clear expired local hold.
            if localAudioTrack?.isEnabled != true || now >= localSpeakUntil {
                if speakingPeers.contains(localPeerId) { speakingPeers.remove(localPeerId) }
                if localAudioTrack?.isEnabled != true && localAudioLevel != 0 { localAudioLevel = 0 }
            }
            return
        }
        var worstRtt: Int?
        var worstLoss = 0.0
        var localLevelSample: Double?
        for (peerId, slot) in currentPeers {
            let report: RTCStatisticsReport = await withCheckedContinuation { cont in
                slot.connection.statistics { r in
                    cont.resume(returning: r)
                }
            }
            var lost = 0.0
            var recv = 0.0
            for (_, stat) in report.statistics {
                let values = stat.values
                if includeQuality, stat.type == "candidate-pair", (values["state"] as? String) == "succeeded",
                   let rtt = (values["currentRoundTripTime"] as? NSNumber)?.doubleValue {
                    let ms = Int((rtt * 1000.0).rounded())
                    if worstRtt == nil || ms > worstRtt! { worstRtt = ms }
                } else if stat.type == "inbound-rtp" {
                    let kind = (values["kind"] as? String) ?? (values["mediaType"] as? String)
                    if includeQuality && (kind == "audio" || kind == "video") {
                        if let l = (values["packetsLost"] as? NSNumber)?.doubleValue { lost += max(0, l) }
                        if let r = (values["packetsReceived"] as? NSNumber)?.doubleValue { recv += max(0, r) }
                    }
                    if kind == "audio", let level = (values["audioLevel"] as? NSNumber)?.doubleValue, level > 0.015 {
                        peerSpeakUntil[peerId] = now + 0.45
                    }
                } else if stat.type == "media-source", (values["kind"] as? String) == "audio",
                          let level = (values["audioLevel"] as? NSNumber)?.doubleValue,
                          localAudioTrack?.isEnabled == true {
                    localLevelSample = max(localLevelSample ?? 0.0, level)
                }
            }
            if includeQuality {
                let dLost = max(0.0, lost - slot.prevLost)
                let dRecv = max(0.0, recv - slot.prevRecv)
                slot.prevLost = lost
                slot.prevRecv = recv
                if dRecv + dLost > 10 {
                    worstLoss = max(worstLoss, dLost / (dRecv + dLost))
                }
            }
        }
        guard isActive else { return }
        if let sample = localLevelSample {
            applyLocalMicRms(sample)
        } else if localAudioTrack?.isEnabled != true {
            applyLocalMicRms(0)
        }
        var nextSpeaking = Set<String>()
        if localAudioTrack?.isEnabled == true && now < localSpeakUntil {
            nextSpeaking.insert(localPeerId)
        }
        for (pid, until) in peerSpeakUntil where now < until && peers[pid] != nil {
            nextSpeaking.insert(pid)
        }
        if speakingPeers != nextSpeaking { speakingPeers = nextSpeaking }
        if includeQuality {
            let nextQuality: CallQuality? = {
                guard let rtt = worstRtt else { return nil }
                if rtt > 350 || worstLoss > 0.08 { return .poor }
                if rtt > 160 || worstLoss > 0.03 { return .fair }
                return .good
            }()
            if quality != nextQuality { quality = nextQuality }
            if rttMs != worstRtt { rttMs = worstRtt }
        }
    }

    private func maybeEmitSafetyEmojis(for slot: PeerSlot) {
        guard peers.count == 1 else {
            callbacks?.onSafetyEmojis([])
            return
        }
        guard let localFp = slot.localFingerprint,
              let remoteFp = slot.remoteFingerprint else { return }
        callbacks?.onSafetyEmojis(Calls.safetyEmojis(fingerprintA: localFp, fingerprintB: remoteFp))
    }

    // MARK: - Media Capture & Audio Routing

    private func enableLocalVideo() async {
        let gen = engineGen
        let allowed = await requestMediaPermission(for: .video)
        guard isActive, engineGen == gen, let factory = self.factory else { return }
        guard allowed else {
            localVideoActive = false
            return
        }
        let videoSource = factory.videoSource()
        let track = factory.videoTrack(with: videoSource, trackId: "video0")
        track.isEnabled = true
        self.localVideoTrack = track
        self.capturer = RTCCameraVideoCapturer(delegate: videoSource)
        startCameraCapture()
        localVideoActive = true
    }

    private func startCameraCapture() {
        guard let capturer else { return }
        let devices = RTCCameraVideoCapturer.captureDevices()
        guard !devices.isEmpty else { return }
        let chosen: AVCaptureDevice
        #if os(iOS)
        chosen = devices.first { $0.position == currentCameraPosition } ?? devices[0]
        #else
        let idx = currentMacCameraIndex % devices.count
        chosen = devices[idx]
        #endif

        let formats = RTCCameraVideoCapturer.supportedFormats(for: chosen)
        let targetW: Int32 = 1280
        let targetH: Int32 = 720
        let bestFormat = formats.min { a, b in
            let da = CMVideoFormatDescriptionGetDimensions(a.formatDescription)
            let db = CMVideoFormatDescriptionGetDimensions(b.formatDescription)
            let diffA = abs(da.width - targetW) + abs(da.height - targetH)
            let diffB = abs(db.width - targetW) + abs(db.height - targetH)
            return diffA < diffB
        } ?? formats.first
        guard let bestFormat else { return }
        let maxFps = bestFormat.videoSupportedFrameRateRanges.map(\.maxFrameRate).max() ?? 30
        let fps = max(15, min(30, Int(maxFps.rounded())))
        capturer.startCapture(with: chosen, format: bestFormat, fps: fps)
    }

    private func requestMediaPermission(for mediaType: AVMediaType) async -> Bool {
        // Never pop an interactive OS mic/camera dialog during automated XCTest runs.
        if ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] != nil {
            return false
        }
        switch AVCaptureDevice.authorizationStatus(for: mediaType) {
        case .authorized:
            return true
        case .notDetermined:
            return await AVCaptureDevice.requestAccess(for: mediaType)
        default:
            return false
        }
    }

    #if os(iOS)
    private func hasExternalAudioOutput() -> Bool {
        AVAudioSession.sharedInstance().currentRoute.outputs.contains {
            $0.portType == .bluetoothHFP || $0.portType == .bluetoothA2DP || $0.portType == .bluetoothLE ||
                $0.portType == .headphones || $0.portType == .headsetMic || $0.portType == .usbAudio
        }
    }
    #endif

    private func configureAudioSession(speakerOn: Bool, explicitUserChoice: Bool = false) {
        #if os(iOS)
        let rtcSession = RTCAudioSession.sharedInstance()
        rtcSession.lockForConfiguration()
        defer { rtcSession.unlockForConfiguration() }
        do {
            var options: AVAudioSession.CategoryOptions = [.allowBluetoothHFP, .allowBluetoothA2DP]
            if speakerOn { options.insert(.defaultToSpeaker) }
            try rtcSession.setCategory(.playAndRecord, mode: .voiceChat, options: options)
            // When CallKit owns manual audio activation, avoid calling setActive(true) directly before didActivate.
            if !rtcSession.useManualAudio {
                try rtcSession.setActive(true)
            }
            // Never rip audio away from connected AirPods/Bluetooth/wired headsets unless the user explicitly tapped Speaker.
            let shouldOverrideSpeaker = speakerOn && (explicitUserChoice || !hasExternalAudioOutput())
            try rtcSession.overrideOutputAudioPort(shouldOverrideSpeaker ? .speaker : .none)
            desiredSpeakerOn = shouldOverrideSpeaker
            audioSessionConfigured = true
        } catch {
            // Audio session may fail on Simulator without audio hardware.
        }
        #endif
    }

    private func deactivateAudioSession() {
        #if os(iOS)
        audioSessionConfigured = false
        let rtcSession = RTCAudioSession.sharedInstance()
        rtcSession.lockForConfiguration()
        defer { rtcSession.unlockForConfiguration() }
        try? rtcSession.setActive(false)
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        #endif
    }

    private func installAudioSessionObservers() {
        #if os(iOS)
        removeAudioSessionObservers()
        let nc = NotificationCenter.default
        interruptionObserver = nc.addObserver(
            forName: AVAudioSession.interruptionNotification,
            object: nil,
            queue: .main
        ) { [weak self] note in
            let typeRaw = (note.userInfo?[AVAudioSessionInterruptionTypeKey] as? NSNumber)?.uintValue
            Task { @MainActor [weak self] in
                guard let self, self.isActive, let typeRaw,
                      let kind = AVAudioSession.InterruptionType(rawValue: typeRaw) else { return }
                switch kind {
                case .began:
                    self.audioInterrupted = true
                    self.captionTapState?.setSilenced(true)
                    self.localAudioTrack?.isEnabled = false
                    for (pid, track) in self.remoteAudioTracks {
                        self.applyRemoteAudio(track, peerId: pid)
                    }
                case .ended:
                    self.audioInterrupted = false
                    self.captionTapState?.setSilenced(self.userMuted)
                    self.configureAudioSession(speakerOn: self.desiredSpeakerOn, explicitUserChoice: false)
                    self.localAudioTrack?.isEnabled = !self.userMuted
                    for (pid, track) in self.remoteAudioTracks {
                        self.applyRemoteAudio(track, peerId: pid)
                    }
                    // Restart AVAudioEngines that iOS stopped during the interruption so captions & mic meter recover.
                    if let capEng = self.captionAudioEngine, !capEng.isRunning {
                        try? capEng.start()
                    }
                    if let soloEng = self.soloAudioEngine, !soloEng.isRunning {
                        try? soloEng.start()
                    }
                    self.syncSpeakerFromCurrentRoute()
                    self.updateProximityMonitoring()
                @unknown default:
                    break
                }
            }
        }
        routeChangeObserver = nc.addObserver(
            forName: AVAudioSession.routeChangeNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                guard let self, self.isActive else { return }
                self.syncSpeakerFromCurrentRoute()
                self.updateProximityMonitoring()
            }
        }
        #endif
    }

    #if os(iOS)
    private func syncSpeakerFromCurrentRoute() {
        let outputs = AVAudioSession.sharedInstance().currentRoute.outputs
        let usingSpeaker = outputs.contains { $0.portType == .builtInSpeaker }
        if desiredSpeakerOn != usingSpeaker {
            desiredSpeakerOn = usingSpeaker
            callbacks?.onSpeakerRouteChanged?(usingSpeaker)
        }
    }
    #endif

    private func removeAudioSessionObservers() {
        #if os(iOS)
        let nc = NotificationCenter.default
        if let obs = interruptionObserver { nc.removeObserver(obs) }
        if let obs = routeChangeObserver { nc.removeObserver(obs) }
        interruptionObserver = nil
        routeChangeObserver = nil
        #endif
    }

    private func updateProximityMonitoring() {
        #if os(iOS)
        let outputs = AVAudioSession.sharedInstance().currentRoute.outputs
        let usingExternal = outputs.contains {
            $0.portType == .bluetoothHFP || $0.portType == .bluetoothA2DP || $0.portType == .bluetoothLE ||
                $0.portType == .headphones || $0.portType == .headsetMic || $0.portType == .usbAudio
        }
        let usingSpeaker = desiredSpeakerOn || outputs.contains { $0.portType == .builtInSpeaker }
        let wantProximity = isActive && !localVideoActive && !screenShareActive && !usingSpeaker && !usingExternal
        UIDevice.current.isProximityMonitoringEnabled = wantProximity
        UIApplication.shared.isIdleTimerDisabled = isActive && !wantProximity
        #endif
    }

    // MARK: - Async Wrappers for RTCPeerConnection Completion APIs

    private func createOffer(_ pc: RTCPeerConnection, iceRestart: Bool = false) async throws -> RTCSessionDescription {
        var mandatory: [String: String] = ["OfferToReceiveAudio": "true", "OfferToReceiveVideo": "true"]
        if iceRestart { mandatory["IceRestart"] = "true" }
        let constraints = RTCMediaConstraints(
            mandatoryConstraints: mandatory,
            optionalConstraints: nil
        )
        return try await withCheckedThrowingContinuation { cont in
            pc.offer(for: constraints) { desc, err in
                if let err { cont.resume(throwing: err) }
                else if let desc { cont.resume(returning: desc) }
                else { cont.resume(throwing: CancellationError()) }
            }
        }
    }

    private func createAnswer(_ pc: RTCPeerConnection) async throws -> RTCSessionDescription {
        let constraints = RTCMediaConstraints(
            mandatoryConstraints: ["OfferToReceiveAudio": "true", "OfferToReceiveVideo": "true"],
            optionalConstraints: nil
        )
        return try await withCheckedThrowingContinuation { cont in
            pc.answer(for: constraints) { desc, err in
                if let err { cont.resume(throwing: err) }
                else if let desc { cont.resume(returning: desc) }
                else { cont.resume(throwing: CancellationError()) }
            }
        }
    }

    private func setLocalDescription(_ pc: RTCPeerConnection, _ desc: RTCSessionDescription) async throws {
        try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Void, Error>) in
            pc.setLocalDescription(desc) { err in
                if let err { cont.resume(throwing: err) } else { cont.resume() }
            }
        }
    }

    private func setRemoteDescription(_ pc: RTCPeerConnection, _ desc: RTCSessionDescription) async throws {
        try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Void, Error>) in
            pc.setRemoteDescription(desc) { err in
                if let err { cont.resume(throwing: err) } else { cont.resume() }
            }
        }
    }

    private func addIceCandidate(_ pc: RTCPeerConnection, _ candidate: RTCIceCandidate) async throws {
        try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Void, Error>) in
            pc.add(candidate) { err in
                if let err { cont.resume(throwing: err) } else { cont.resume() }
            }
        }
    }
}

// MARK: - RTCPeerConnectionDelegate Bridge

extension WebRtcCallEngine.PeerSlot: RTCPeerConnectionDelegate {
    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didChange stateChanged: RTCSignalingState) {}

    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didAdd stream: RTCMediaStream) {
        let videoTrack = stream.videoTracks.first
        let audioTrack = stream.audioTracks.first
        let pid = remotePeerId
        Task { @MainActor [weak owner, weak self] in
            guard let owner, let self, owner.isCurrent(self) else { return }
            if let videoTrack { owner.remoteVideoTracks[pid] = videoTrack }
            if let audioTrack { owner.registerRemoteAudio(audioTrack, peerId: pid) }
        }
    }

    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didRemove stream: RTCMediaStream) {
        let removedVideo = stream.videoTracks
        let removedAudio = stream.audioTracks
        let pid = remotePeerId
        Task { @MainActor [weak owner, weak self] in
            guard let owner, let self, owner.isCurrent(self) else { return }
            if let curVideo = owner.remoteVideoTracks[pid], removedVideo.contains(where: { $0 === curVideo }) {
                owner.remoteVideoTracks.removeValue(forKey: pid)
            }
            if let curAudio = owner.remoteAudioTracks[pid], removedAudio.contains(where: { $0 === curAudio }) {
                owner.clearRemoteAudio(peerId: pid)
            }
        }
    }

    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didAdd rtpReceiver: RTCRtpReceiver, streams mediaStreams: [RTCMediaStream]) {
        let videoTrack = rtpReceiver.track as? RTCVideoTrack
        let audioTrack = rtpReceiver.track as? RTCAudioTrack
        guard videoTrack != nil || audioTrack != nil else { return }
        let pid = remotePeerId
        Task { @MainActor [weak owner, weak self] in
            guard let owner, let self, owner.isCurrent(self) else { return }
            if let videoTrack { owner.remoteVideoTracks[pid] = videoTrack }
            if let audioTrack { owner.registerRemoteAudio(audioTrack, peerId: pid) }
        }
    }

    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didRemove rtpReceiver: RTCRtpReceiver) {
        let videoTrack = rtpReceiver.track as? RTCVideoTrack
        let audioTrack = rtpReceiver.track as? RTCAudioTrack
        guard videoTrack != nil || audioTrack != nil else { return }
        let pid = remotePeerId
        Task { @MainActor [weak owner, weak self] in
            guard let owner, let self, owner.isCurrent(self) else { return }
            if let videoTrack, owner.remoteVideoTracks[pid] === videoTrack {
                owner.remoteVideoTracks.removeValue(forKey: pid)
            }
            if let audioTrack, owner.remoteAudioTracks[pid] === audioTrack {
                owner.clearRemoteAudio(peerId: pid)
            }
        }
    }

    nonisolated func peerConnectionShouldNegotiate(_ peerConnection: RTCPeerConnection) {
        Task { @MainActor [weak owner, weak self] in
            guard let owner, let self, owner.isCurrent(self) else { return }
            await owner.negotiate(slot: self)
        }
    }

    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didChange newState: RTCIceConnectionState) {
        Task { @MainActor [weak owner, weak self] in
            guard let owner, let self, owner.isCurrent(self) else { return }
            self.disconnectTask?.cancel()
            self.disconnectTask = nil
            owner.refreshReconnectingFlag()
            if newState == .failed {
                await owner.restartPeerIce(self)
            } else if newState == .disconnected {
                let graceMs = self.polite ? 3200 : 2500
                self.disconnectTask = Task { @MainActor [weak owner, weak self] in
                    try? await Task.sleep(for: .milliseconds(graceMs))
                    guard !Task.isCancelled, let owner, let self, owner.isCurrent(self),
                          self.connection.iceConnectionState == .disconnected else { return }
                    await owner.restartPeerIce(self)
                }
            }
        }
    }

    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didChange newState: RTCIceGatheringState) {}

    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didGenerate candidate: RTCIceCandidate) {
        let pid = remotePeerId
        let payload: JSONValue = [
            "candidate": .string(candidate.sdp),
            "sdpMid": candidate.sdpMid.map(JSONValue.string) ?? .null,
            "sdpMLineIndex": .int(Int64(candidate.sdpMLineIndex)),
        ]
        Task { @MainActor [weak owner, weak self] in
            guard let owner, let self, owner.isCurrent(self) else { return }
            owner.callbacks?.onSignal(pid, .ice, payload)
        }
    }

    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didRemove candidates: [RTCIceCandidate]) {}

    nonisolated func peerConnection(_ peerConnection: RTCPeerConnection, didOpen dataChannel: RTCDataChannel) {
        guard dataChannel.label == "captions" else { return }
        // Attach delegate synchronously on the WebRTC signaling thread so an immediate first caption isn't dropped.
        dataChannel.delegate = self
        Task { @MainActor [weak owner, weak self] in
            guard let owner, let self, owner.isCurrent(self) else { return }
            owner.attachCaptionChannel(dataChannel, to: self)
        }
    }
}

extension WebRtcCallEngine.PeerSlot: RTCDataChannelDelegate {
    nonisolated func dataChannelDidChangeState(_ dataChannel: RTCDataChannel) {
        guard dataChannel.readyState == .open else { return }
        let pid = remotePeerId
        Task { @MainActor [weak owner, weak self] in
            guard let owner, let self, owner.isCurrent(self) else { return }
            owner.callbacks?.onDataChannelOpen(pid)
        }
    }

    nonisolated func dataChannel(_ dataChannel: RTCDataChannel, didReceiveMessageWith buffer: RTCDataBuffer) {
        guard !buffer.isBinary else { return }
        let pid = remotePeerId
        guard let payload = try? JSONDecoder().decode(JSONValue.self, from: buffer.data) else { return }
        if let kind = payload["kind"]?.stringValue, kind != "caption" && kind != "reaction" && kind != "hand" { return }
        Task { @MainActor [weak owner, weak self] in
            guard let owner, let self, owner.isCurrent(self) else { return }
            owner.callbacks?.onDataMessage(pid, payload)
        }
    }
}

/// Thread-safe audio tap buffer that converts `AVAudioPCMBuffer` frames into 16 kHz Int16 LE PCM frames (~100 ms)
/// for real-time streaming STT and/or tightened VAD WAV chunks (450 ms silence / 2.5 s max) for batch fallback.
private final class CaptionAudioTapState: @unchecked Sendable {
    private let lock = NSLock()
    private var silenced: Bool
    private var stopped = false
    private let onPcm: (@Sendable (Data) -> Void)?
    private let onWavChunk: (@Sendable (Data) -> Void)?
    private var pcmBuf = Data()
    private var wavSamples: [Float] = []
    private var hasSpeech = false
    private var firstSpeechAt: TimeInterval = 0
    private var lastSpeechAt: TimeInterval = 0

    init(
        silenced: Bool,
        onPcm: (@Sendable (Data) -> Void)?,
        onWavChunk: (@Sendable (Data) -> Void)?
    ) {
        self.silenced = silenced
        self.onPcm = onPcm
        self.onWavChunk = onWavChunk
        self.pcmBuf.reserveCapacity(4096)
        self.wavSamples.reserveCapacity(Voice.rate * 3)
    }

    func setSilenced(_ next: Bool) {
        lock.lock()
        silenced = next
        if next {
            pcmBuf.removeAll(keepingCapacity: true)
        }
        lock.unlock()
    }

    func stop() {
        lock.lock()
        stopped = true
        pcmBuf.removeAll(keepingCapacity: false)
        wavSamples.removeAll(keepingCapacity: false)
        hasSpeech = false
        lock.unlock()
    }

    @discardableResult
    func ingest(buffer: AVAudioPCMBuffer, sampleRate: Double) -> Double {
        let count = Int(buffer.frameLength)
        guard count > 0, sampleRate > 0, let channel = buffer.floatChannelData?[0] else { return 0 }

        // Box-averaged anti-aliased resampling to 16 kHz mono off the main thread (preserves sibilants for STT).
        let targetRate = Double(Voice.rate)
        let ratio = sampleRate / targetRate
        let outLen = max(1, Int((Double(count) / ratio).rounded(.down)))
        var resampled = [Float](repeating: 0, count: outLen)
        var sumSq = 0.0
        if sampleRate > targetRate {
            for i in 0..<outLen {
                let start = min(count - 1, max(0, Int(Double(i) * ratio)))
                let end = min(count, max(start + 1, Int(Double(i + 1) * ratio)))
                var acc: Float = 0
                for j in start..<end { acc += channel[j] }
                let s = acc / Float(end - start)
                resampled[i] = s
                sumSq += Double(s) * Double(s)
            }
        } else {
            for i in 0..<outLen {
                let pos = Double(i) * ratio
                let idx = min(count - 1, max(0, Int(pos)))
                let next = min(count - 1, idx + 1)
                let frac = Float(pos - Double(idx))
                let s = channel[idx] + (channel[next] - channel[idx]) * frac
                resampled[i] = s
                sumSq += Double(s) * Double(s)
            }
        }
        let rms = sqrt(sumSq / Double(outLen))

        var pcmToSend: Data?
        var wavToSend: Data?
        let now = Date().timeIntervalSinceReferenceDate

        lock.lock()
        defer {
            lock.unlock()
            if let pcm = pcmToSend { onPcm?(pcm) }
            if let wav = wavToSend { onWavChunk?(wav) }
        }
        guard !stopped else { return 0 }

        if silenced {
            if hasSpeech, onWavChunk != nil {
                wavToSend = flushWavLocked()
            }
            return 0
        }

        if onPcm != nil {
            for s in resampled {
                let c = max(-1.0 as Float, min(1.0 as Float, s))
                let v = Int16(c < 0 ? c * 32768.0 : c * 32767.0)
                var le = v.littleEndian
                withUnsafeBytes(of: &le) { pcmBuf.append(contentsOf: $0) }
            }
            if pcmBuf.count >= 3200 { // ~100 ms @ 16 kHz Int16
                pcmToSend = pcmBuf
                pcmBuf = Data()
                pcmBuf.reserveCapacity(4096)
            }
        }

        if onWavChunk != nil {
            if rms > 0.015 {
                if !hasSpeech {
                    hasSpeech = true
                    firstSpeechAt = now
                }
                lastSpeechAt = now
            }
            if hasSpeech {
                wavSamples.append(contentsOf: resampled)
                let silenceSec = now - lastSpeechAt
                let spanSec = now - firstSpeechAt
                // Give batch Whisper full phrase context (700ms pause / 4.5s max) so fallback never chops mid-word.
                if silenceSec >= 0.70 || spanSec >= 4.5 || wavSamples.count >= Voice.rate * 5 {
                    wavToSend = flushWavLocked()
                }
            }
        }
        return rms
    }

    private func flushWavLocked() -> Data? {
        let count = wavSamples.count
        let out: Data? = count >= (Voice.rate * 30) / 100
            ? Voice.wav(wavSamples[...], rate: Voice.rate)
            : nil
        wavSamples.removeAll(keepingCapacity: true)
        hasSpeech = false
        firstSpeechAt = 0
        lastSpeechAt = 0
        return out
    }
}

// MARK: - Cross-Platform SwiftUI WebRTC Video Surface

#if os(iOS)
struct WebRtcVideoView: UIViewRepresentable {
    let track: RTCVideoTrack?
    var mirrored: Bool = false
    var fit: Bool = false

    final class Coordinator {
        var attachedTrack: RTCVideoTrack?
    }

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeUIView(context: Context) -> RTCMTLVideoView {
        let view = RTCMTLVideoView()
        view.videoContentMode = fit ? .scaleAspectFit : .scaleAspectFill
        view.clipsToBounds = true
        if let track {
            track.add(view)
            context.coordinator.attachedTrack = track
        }
        view.transform = mirrored ? CGAffineTransform(scaleX: -1, y: 1) : .identity
        return view
    }

    func updateUIView(_ uiView: RTCMTLVideoView, context: Context) {
        if context.coordinator.attachedTrack !== track {
            context.coordinator.attachedTrack?.remove(uiView)
            track?.add(uiView)
            context.coordinator.attachedTrack = track
        }
        uiView.videoContentMode = fit ? .scaleAspectFit : .scaleAspectFill
        uiView.transform = mirrored ? CGAffineTransform(scaleX: -1, y: 1) : .identity
    }

    static func dismantleUIView(_ uiView: RTCMTLVideoView, coordinator: Coordinator) {
        coordinator.attachedTrack?.remove(uiView)
        coordinator.attachedTrack = nil
    }
}
#else
struct WebRtcVideoView: NSViewRepresentable {
    let track: RTCVideoTrack?
    var mirrored: Bool = false
    var fit: Bool = false

    final class Coordinator {
        var attachedTrack: RTCVideoTrack?
    }

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeNSView(context: Context) -> RTCMTLNSVideoView {
        let view = RTCMTLNSVideoView()
        view.wantsLayer = true
        applyMirror(to: view)
        if let track {
            track.add(view)
            context.coordinator.attachedTrack = track
        }
        return view
    }

    func updateNSView(_ nsView: RTCMTLNSVideoView, context: Context) {
        if context.coordinator.attachedTrack !== track {
            context.coordinator.attachedTrack?.remove(nsView)
            track?.add(nsView)
            context.coordinator.attachedTrack = track
        }
        applyMirror(to: nsView)
    }

    private func applyMirror(to view: RTCMTLNSVideoView) {
        guard let layer = view.layer else { return }
        if mirrored {
            var t = CATransform3DIdentity
            t = CATransform3DTranslate(t, view.bounds.width, 0, 0)
            t = CATransform3DScale(t, -1, 1, 1)
            layer.sublayerTransform = t
        } else {
            layer.sublayerTransform = CATransform3DIdentity
        }
    }

    static func dismantleNSView(_ nsView: RTCMTLNSVideoView, coordinator: Coordinator) {
        coordinator.attachedTrack?.remove(nsView)
        coordinator.attachedTrack = nil
    }
}
#endif
