import Foundation

#if os(iOS)
import AVFoundation
import CallKit
@preconcurrency import WebRTC

/// Bridges active and incoming calls to iOS CallKit (`CXProvider` + `CXCallController`) for lock-screen UI,
/// AirPods/CarPlay answer & hang-up buttons, and OS-level audio priority (skipped during XCTest runs).
@MainActor
final class CallKitBridge: NSObject {
    struct Callbacks {
        let onAnswer: @MainActor (_ callId: String, _ hasVideo: Bool) -> Void
        let onEnd: @MainActor (_ callId: String) -> Void
        let onSetMuted: @MainActor (_ callId: String, _ muted: Bool) -> Void
    }

    private let provider: CXProvider?
    private let callController: CXCallController?
    private var callbacks: Callbacks?
    private var uuidByCallId: [String: UUID] = [:]
    private var callIdByUUID: [UUID: String] = [:]
    private var videoByUUID: [UUID: Bool] = [:]
    private var answeredUUIDs: Set<UUID> = []

    override init() {
        let isTesting = ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] != nil
        if isTesting {
            self.provider = nil
            self.callController = nil
            super.init()
            return
        }
        let config = CXProviderConfiguration()
        config.supportsVideo = true
        config.maximumCallGroups = 1
        config.maximumCallsPerCallGroup = 8
        config.supportedHandleTypes = [.generic]
        config.includesCallsInRecents = false

        let p = CXProvider(configuration: config)
        self.provider = p
        self.callController = CXCallController()
        super.init()
        p.setDelegate(self, queue: nil)
    }

    var isAvailable: Bool { provider != nil }

    func setCallbacks(_ callbacks: Callbacks) {
        self.callbacks = callbacks
    }

    private func syncManualAudioMode() {
        let rtcSession = RTCAudioSession.sharedInstance()
        let hasCallKitCall = !uuidByCallId.isEmpty
        rtcSession.useManualAudio = hasCallKitCall
        if !hasCallKitCall {
            rtcSession.isAudioEnabled = true
        }
    }

    func reportIncomingCall(callId: String, callerName: String, hasVideo: Bool) {
        guard let provider, uuidByCallId[callId] == nil else { return }
        let uuid = UUID()
        uuidByCallId[callId] = uuid
        callIdByUUID[uuid] = callId
        videoByUUID[uuid] = hasVideo
        syncManualAudioMode()

        let update = CXCallUpdate()
        update.remoteHandle = CXHandle(type: .generic, value: callerName)
        update.localizedCallerName = callerName
        update.hasVideo = hasVideo
        update.supportsGrouping = false
        update.supportsUngrouping = false
        update.supportsHolding = false
        update.supportsDTMF = false

        provider.reportNewIncomingCall(with: uuid, update: update) { [weak self] error in
            guard error != nil else { return }
            Task { @MainActor [weak self] in
                guard let self, self.uuidByCallId[callId] == uuid else { return }
                self.uuidByCallId.removeValue(forKey: callId)
                self.callIdByUUID.removeValue(forKey: uuid)
                self.videoByUUID.removeValue(forKey: uuid)
                self.syncManualAudioMode()
            }
        }
    }

    func answerIncomingCall(callId: String) {
        guard let callController, let uuid = uuidByCallId[callId], !answeredUUIDs.contains(uuid) else { return }
        answeredUUIDs.insert(uuid)
        let action = CXAnswerCallAction(call: uuid)
        callController.request(CXTransaction(action: action)) { _ in }
    }

    func startOutgoingCall(callId: String, title: String, hasVideo: Bool) {
        guard let callController, uuidByCallId[callId] == nil else { return }
        let uuid = UUID()
        uuidByCallId[callId] = uuid
        callIdByUUID[uuid] = callId
        videoByUUID[uuid] = hasVideo
        syncManualAudioMode()

        let handle = CXHandle(type: .generic, value: title)
        let action = CXStartCallAction(call: uuid, handle: handle)
        action.isVideo = hasVideo
        action.contactIdentifier = title
        callController.request(CXTransaction(action: action)) { [weak self] error in
            guard error != nil else { return }
            Task { @MainActor [weak self] in
                guard let self, self.uuidByCallId[callId] == uuid else { return }
                self.uuidByCallId.removeValue(forKey: callId)
                self.callIdByUUID.removeValue(forKey: uuid)
                self.videoByUUID.removeValue(forKey: uuid)
                self.syncManualAudioMode()
            }
        }
    }

    func reportOutgoingConnected(callId: String) {
        guard let provider, let uuid = uuidByCallId[callId] else { return }
        provider.reportOutgoingCall(with: uuid, connectedAt: Date())
    }

    func reportMuted(callId: String, muted: Bool) {
        guard let callController, let uuid = uuidByCallId[callId] else { return }
        let action = CXSetMutedCallAction(call: uuid, muted: muted)
        callController.request(CXTransaction(action: action)) { _ in }
    }

    func endCall(callId: String) {
        endCallInternal(callId: callId, reason: .remoteEnded)
    }

    func endCallFailed(callId: String) {
        endCallInternal(callId: callId, reason: .failed)
    }

    private func endCallInternal(callId: String, reason: CXCallEndedReason) {
        guard let uuid = uuidByCallId.removeValue(forKey: callId) else { return }
        callIdByUUID.removeValue(forKey: uuid)
        videoByUUID.removeValue(forKey: uuid)
        answeredUUIDs.remove(uuid)
        provider?.reportCall(with: uuid, endedAt: Date(), reason: reason)
        syncManualAudioMode()
    }

    func endAllCalls(except preservingCallId: String? = nil) {
        for callId in Array(uuidByCallId.keys) where callId != preservingCallId {
            endCallInternal(callId: callId, reason: .remoteEnded)
        }
    }
}

extension CallKitBridge: CXProviderDelegate {
    private nonisolated static func configureVoiceAudioSession() {
        let rtcSession = RTCAudioSession.sharedInstance()
        rtcSession.lockForConfiguration()
        defer { rtcSession.unlockForConfiguration() }
        try? rtcSession.setCategory(.playAndRecord, mode: .voiceChat, options: [.allowBluetoothHFP, .allowBluetoothA2DP])
    }

    nonisolated func providerDidReset(_ provider: CXProvider) {
        Task { @MainActor [weak self] in
            self?.uuidByCallId.removeAll()
            self?.callIdByUUID.removeAll()
            self?.videoByUUID.removeAll()
            self?.answeredUUIDs.removeAll()
            self?.syncManualAudioMode()
        }
    }

    nonisolated func provider(_ provider: CXProvider, perform action: CXStartCallAction) {
        Self.configureVoiceAudioSession()
        action.fulfill()
    }

    nonisolated func provider(_ provider: CXProvider, perform action: CXAnswerCallAction) {
        Self.configureVoiceAudioSession()
        let uuid = action.callUUID
        Task { @MainActor [weak self] in
            if let self, let callId = self.callIdByUUID[uuid] {
                // Skip duplicate onAnswer when answerIncomingCall(callId:) already triggered an in-app answer.
                if self.answeredUUIDs.insert(uuid).inserted {
                    let hasVideo = self.videoByUUID[uuid] ?? false
                    self.callbacks?.onAnswer(callId, hasVideo)
                }
            }
        }
        action.fulfill()
    }

    nonisolated func provider(_ provider: CXProvider, perform action: CXEndCallAction) {
        let uuid = action.callUUID
        Task { @MainActor [weak self] in
            if let self, let callId = self.callIdByUUID.removeValue(forKey: uuid) {
                self.uuidByCallId.removeValue(forKey: callId)
                self.videoByUUID.removeValue(forKey: uuid)
                self.answeredUUIDs.remove(uuid)
                self.syncManualAudioMode()
                self.callbacks?.onEnd(callId)
            }
        }
        action.fulfill()
    }

    nonisolated func provider(_ provider: CXProvider, perform action: CXSetMutedCallAction) {
        let uuid = action.callUUID
        let muted = action.isMuted
        Task { @MainActor [weak self] in
            if let self, let callId = self.callIdByUUID[uuid] {
                self.callbacks?.onSetMuted(callId, muted)
            }
        }
        action.fulfill()
    }

    nonisolated func provider(_ provider: CXProvider, didActivate audioSession: AVAudioSession) {
        let rtcSession = RTCAudioSession.sharedInstance()
        rtcSession.audioSessionDidActivate(audioSession)
        rtcSession.isAudioEnabled = true
    }

    nonisolated func provider(_ provider: CXProvider, didDeactivate audioSession: AVAudioSession) {
        let rtcSession = RTCAudioSession.sharedInstance()
        rtcSession.isAudioEnabled = false
        rtcSession.audioSessionDidDeactivate(audioSession)
    }
}

#else

/// No-op stub on macOS (CallKit is iOS-only).
@MainActor
final class CallKitBridge {
    struct Callbacks {
        let onAnswer: @MainActor (_ callId: String, _ hasVideo: Bool) -> Void
        let onEnd: @MainActor (_ callId: String) -> Void
        let onSetMuted: @MainActor (_ callId: String, _ muted: Bool) -> Void
    }

    var isAvailable: Bool { false }
    func setCallbacks(_ callbacks: Callbacks) {}
    func reportIncomingCall(callId: String, callerName: String, hasVideo: Bool) {}
    func answerIncomingCall(callId: String) {}
    func startOutgoingCall(callId: String, title: String, hasVideo: Bool) {}
    func reportOutgoingConnected(callId: String) {}
    func reportMuted(callId: String, muted: Bool) {}
    func endCall(callId: String) {}
    func endCallFailed(callId: String) {}
    func endAllCalls(except preservingCallId: String? = nil) {}
}

#endif
