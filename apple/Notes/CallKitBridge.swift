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

    func setCallbacks(_ callbacks: Callbacks) {
        self.callbacks = callbacks
    }

    func reportIncomingCall(callId: String, callerName: String, hasVideo: Bool) {
        guard let provider, uuidByCallId[callId] == nil else { return }
        let uuid = UUID()
        uuidByCallId[callId] = uuid
        callIdByUUID[uuid] = callId
        videoByUUID[uuid] = hasVideo

        let update = CXCallUpdate()
        update.remoteHandle = CXHandle(type: .generic, value: callerName)
        update.localizedCallerName = callerName
        update.hasVideo = hasVideo
        update.supportsGrouping = false
        update.supportsUngrouping = false
        update.supportsHolding = false
        update.supportsDTMF = false

        provider.reportNewIncomingCall(with: uuid, update: update) { _ in }
    }

    func startOutgoingCall(callId: String, title: String, hasVideo: Bool) {
        guard let callController, uuidByCallId[callId] == nil else { return }
        let uuid = UUID()
        uuidByCallId[callId] = uuid
        callIdByUUID[uuid] = callId
        videoByUUID[uuid] = hasVideo

        let handle = CXHandle(type: .generic, value: title)
        let action = CXStartCallAction(call: uuid, handle: handle)
        action.isVideo = hasVideo
        action.contactIdentifier = title
        callController.request(CXTransaction(action: action)) { _ in }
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

    func endCall(callId: String, reason: CXCallEndedReason = .remoteEnded) {
        guard let uuid = uuidByCallId.removeValue(forKey: callId) else { return }
        callIdByUUID.removeValue(forKey: uuid)
        videoByUUID.removeValue(forKey: uuid)
        provider?.reportCall(with: uuid, endedAt: Date(), reason: reason)
    }

    func endAllCalls() {
        for callId in Array(uuidByCallId.keys) {
            endCall(callId: callId, reason: .remoteEnded)
        }
    }
}

extension CallKitBridge: CXProviderDelegate {
    nonisolated func providerDidReset(_ provider: CXProvider) {
        Task { @MainActor [weak self] in
            self?.uuidByCallId.removeAll()
            self?.callIdByUUID.removeAll()
            self?.videoByUUID.removeAll()
        }
    }

    nonisolated func provider(_ provider: CXProvider, perform action: CXStartCallAction) {
        action.fulfill()
    }

    nonisolated func provider(_ provider: CXProvider, perform action: CXAnswerCallAction) {
        let uuid = action.callUUID
        Task { @MainActor [weak self] in
            if let self, let callId = self.callIdByUUID[uuid] {
                let hasVideo = self.videoByUUID[uuid] ?? false
                self.callbacks?.onAnswer(callId, hasVideo)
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
        RTCAudioSession.sharedInstance().audioSessionDidActivate(audioSession)
    }

    nonisolated func provider(_ provider: CXProvider, didDeactivate audioSession: AVAudioSession) {
        RTCAudioSession.sharedInstance().audioSessionDidDeactivate(audioSession)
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

    func setCallbacks(_ callbacks: Callbacks) {}
    func reportIncomingCall(callId: String, callerName: String, hasVideo: Bool) {}
    func startOutgoingCall(callId: String, title: String, hasVideo: Bool) {}
    func reportOutgoingConnected(callId: String) {}
    func reportMuted(callId: String, muted: Bool) {}
    func endCall(callId: String) {}
    func endAllCalls() {}
}

#endif
