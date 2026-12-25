import Foundation
import NotesKit
import Observation

struct CallCaptionEntry: Identifiable, Sendable, Hashable {
    var id: String
    var peerId: String
    var speaker: String
    var isLocal: Bool
    var text: String
    var lang: String?
    var translated: String?
    var translatedTo: String?
    var final: Bool
    var at: Int64
}

struct CallReactionBurst: Identifiable, Sendable, Hashable {
    var id: String
    var peerId: String
    var speaker: String
    var emoji: String
    var at: Int64
}

enum CallGreenRoomTarget: Identifiable {
    case start(vault: Vault, kind: CallKind)
    case join(call: CallSession, initialVideo: Bool)

    var id: String {
        switch self {
        case .start(let vault, let kind): return "start-\(vault.id)-\(kind.rawValue)"
        case .join(let call, _): return "join-\(call.id)"
        }
    }
}

/// Manages live voice, video, and group calls across shared spaces, Telegram chats,
/// solo invite-link rooms, and `/call/:token` guest links.
@MainActor
@Observable
final class CallController {
    static let reactionPalette = ["👍", "❤️", "👏", "😂", "🎉", "😮"]

    private(set) var activeCalls: [CallSession] = []
    private(set) var currentCall: CallSession?
    private(set) var currentGuestCall: (token: String, session: PublicCallSession)?
    private(set) var guestWaiting = false
    var greenRoom: CallGreenRoomTarget?
    private(set) var localPeerId: String = ""
    var minimized = false
    private(set) var muted = false
    private(set) var deafened = false
    private(set) var peerVolumes: [String: Double] = CallController.loadPeerVolumes()
    private(set) var captionsEnabled = false
    private(set) var captionSpokenLang: String = CallController.loadCaptionSpokenLang()
    private(set) var captionTranslateTo: String = CallController.loadCaptionTranslateTo()
    private(set) var captions: [CallCaptionEntry] = []
    var captionNotice: String?
    private(set) var floatingReactions: [CallReactionBurst] = []
    /// Map of `peerId -> raisedAtMs` for participants with a raised hand (sorted oldest-first in UI).
    private(set) var raisedHands: [String: Int64] = [:]
    var isHandRaised: Bool { !localPeerId.isEmpty && raisedHands[localPeerId] != nil }
    private(set) var videoOn = false
    private(set) var screenOn = false
    private(set) var speakerOn = true
    /// 4-emoji DTLS-SRTP E2EE verification code for 1-on-1 calls.
    private(set) var safetyEmojis: [String] = []
    private(set) var elapsedSeconds = 0
    var statusNotice: String?

    let engine = WebRtcCallEngine()
    @ObservationIgnored private let ringtone = CallRingtonePlayer()
    @ObservationIgnored private let callKit = CallKitBridge()
    @ObservationIgnored private var callKitWired = false
    @ObservationIgnored private var activeIncomingCallKitId: String?
    @ObservationIgnored private var wasMutedBeforeDeafen = false
    @ObservationIgnored private var prevRemotePeers: Set<String> = []
    @ObservationIgnored private var prevWaitingPeers: Set<String> = []
    @ObservationIgnored private var guestMediaStarted = false
    @ObservationIgnored private var guestMediaReady = false
    @ObservationIgnored private var pendingGuestSignals: [CallSignalEvent] = []
    @ObservationIgnored private var captionStream: AppleCallCaptionStreamClient?
    @ObservationIgnored private var lastInterimBroadcastMs: Int64 = 0
    @ObservationIgnored private var lastInterimBroadcastId: String = ""
    @ObservationIgnored private var lastReactionSentMs: Int64 = 0
    @ObservationIgnored private var wavUploadInFlight = false
    @ObservationIgnored private var pendingWavChunk: Data?

    @ObservationIgnored private var pollGen: UInt64 = 0
    @ObservationIgnored private var callGen: UInt64 = 0
    @ObservationIgnored private var connectGen: UInt64 = 0
    @ObservationIgnored private var appActive = false
    @ObservationIgnored private var pollTask: Task<Void, Never>?
    @ObservationIgnored private var bgRingPollTask: Task<Void, Never>?
    @ObservationIgnored private var timerTask: Task<Void, Never>?
    @ObservationIgnored private var heartbeatTask: Task<Void, Never>?
    @ObservationIgnored private var memberStream: CallEventStream<CallSession>?
    @ObservationIgnored private var guestStream: CallEventStream<PublicCallSession>?
    /// Dismissed incoming ring IDs (observable so IncomingCallBanner hides immediately even offline).
    private var dismissedIncomingIds: Set<String> = []
    @ObservationIgnored private var connecting = false
    @ObservationIgnored private var loggedCallIds: Set<String> = []
    @ObservationIgnored private weak var activeModel: AppModel?

    var isInCall: Bool { currentCall != nil || currentGuestCall != nil }

    /// Returns a privacy-safe call title that never exposes hidden or disguised space names.
    /// Pass `forceLocked: true` for OS surfaces (CallKit / Lock Screen) that persist or display when locked.
    static func safeCallTitle(vaultId: String, fallback: String, model: AppModel?, forceLocked: Bool = false) -> String {
        guard let model, let vault = model.vault(vaultId) else { return fallback }
        let isLocked = forceLocked || model.lockedVaults.contains(vaultId)
        if vault.hidden && isLocked {
            return "Notes call"
        }
        if isLocked || (forceLocked && (vault.isPrivate || vault.isEncrypted)) {
            return vault.resolveLockedDisplay(locked: true).name
        }
        return vault.name
    }

    /// The joined call's title: room + space for drop-in voice rooms, space name, or host name for guest links.
    var displayTitle: String {
        if let currentCall {
            let spaceName = Self.safeCallTitle(vaultId: currentCall.vaultId, fallback: currentCall.vaultName, model: activeModel)
            let isLocked = activeModel?.lockedVaults.contains(currentCall.vaultId) == true
            if currentCall.dropIn == true && !isLocked {
                return "\(currentCall.roomName ?? "Voice Room") · \(spaceName)"
            }
            return spaceName
        }
        if let currentGuestCall { return "\(currentGuestCall.session.hostName)’s call" }
        return "Call"
    }

    /// Dismisses call pre-join sheets and withdraws CallKit incoming rings when spaces are locked.
    func onVaultsLocked(_ lockedIds: Set<String>, model: AppModel) {
        guard !lockedIds.isEmpty else { return }
        if let green = greenRoom {
            let targetVaultId: String
            switch green {
            case .start(let vault, _): targetVaultId = vault.id
            case .join(let call, _): targetVaultId = call.vaultId
            }
            if lockedIds.contains(targetVaultId) {
                greenRoom = nil
            }
        }
        syncRingtoneAndCallKit(model: model)
    }

    /// Incoming ringing call from another member (when not already in a call, not dismissed, and vault is visible/unlocked).
    func incomingCall(for accountId: String, model: AppModel) -> CallSession? {
        guard !isInCall, !accountId.isEmpty else { return nil }
        return activeCalls.first { call in
            let hasResponded = call.participants.contains { $0.userId == accountId && ($0.state == .joined || $0.state == .declined) }
            guard call.state == .ringing,
                  call.createdBy != accountId,
                  !dismissedIncomingIds.contains(call.id),
                  !hasResponded else {
                return false
            }
            if let vault = model.vault(call.vaultId), vault.isWithheld || model.lockedVaults.contains(vault.id) {
                return false
            }
            return true
        }
    }

    /// Active or ringing call currently open in `vaultId` (for SpaceCallBanner).
    func activeCall(inVault vaultId: String) -> CallSession? {
        activeCalls.first { $0.vaultId == vaultId && $0.state != .ended }
    }

    /// All active calls and drop-in voice rooms currently open in `vaultId`.
    func activeCalls(inVault vaultId: String) -> [CallSession] {
        activeCalls.filter { $0.vaultId == vaultId && $0.state != .ended }
    }

    /// Drop-in voice rooms can only be started in shared spaces with Meetings enabled, while active/joined rooms always stay reachable.
    func canShowVoiceRoom(for vault: Vault, meetingsEnabled: Bool) -> Bool {
        Self.canShowVoiceRoom(
            isShared: (vault.members ?? 1) > 1,
            meetingsEnabled: meetingsEnabled,
            hasActiveRoom: activeCalls(inVault: vault.id).contains { $0.dropIn == true },
            inThisRoom: currentCall?.vaultId == vault.id && currentCall?.dropIn == true
        )
    }

    /// The voice-room rule on its own, as the web's `canShowVoiceRoom`.
    nonisolated static func canShowVoiceRoom(isShared: Bool, meetingsEnabled: Bool, hasActiveRoom: Bool, inThisRoom: Bool) -> Bool {
        (isShared && meetingsEnabled) || hasActiveRoom || inThisRoom
    }

    func setAppActive(_ active: Bool, model: AppModel) {
        activeModel = model
        wireCallKitIfNeeded(model: model)
        guard appActive != active else {
            if active { startPollingIfNeeded(model: model) }
            return
        }
        appActive = active
        if active {
            bgRingPollTask?.cancel()
            bgRingPollTask = nil
            startPollingIfNeeded(model: model)
        } else {
            pollTask?.cancel()
            pollTask = nil
            // If an incoming call is actively ringing in CallKit when backgrounded/locked, keep a bounded poll
            // so remote caller cancel immediately dismisses CallKit on the lock screen.
            if activeIncomingCallKitId != nil {
                startBackgroundRingPoll(model: model)
            }
        }
    }

    private func startBackgroundRingPoll(model: AppModel) {
        bgRingPollTask?.cancel()
        let expectedAccount = model.account?.id
        bgRingPollTask = Task { [weak self, weak model] in
            for _ in 0..<20 {
                try? await Task.sleep(for: .seconds(3))
                guard !Task.isCancelled, let self, let model,
                      !self.appActive, self.activeIncomingCallKitId != nil,
                      model.account?.id == expectedAccount else { break }
                await self.refreshActiveCalls(model: model)
            }
        }
    }

    func startPollingIfNeeded(model: AppModel) {
        activeModel = model
        wireCallKitIfNeeded(model: model)
        guard appActive, model.phase == .signedIn, pollTask == nil else { return }
        startPolling(model: model)
    }

    private func wireCallKitIfNeeded(model: AppModel) {
        guard !callKitWired else { return }
        callKitWired = true
        callKit.setCallbacks(
            CallKitBridge.Callbacks(
                onAnswer: { [weak self, weak model] callId, hasVideo in
                    guard let self, let model else { return }
                    guard self.currentCall?.id != callId else { return }
                    guard let call = self.activeCalls.first(where: { $0.id == callId }) else {
                        self.callKit.endCallFailed(callId: callId)
                        return
                    }
                    if let vault = model.vault(call.vaultId), vault.isWithheld || model.lockedVaults.contains(vault.id) {
                        self.callKit.endCall(callId: callId)
                        return
                    }
                    Task {
                        await self.joinCall(call, video: hasVideo, model: model)
                        if self.currentCall?.id != callId {
                            self.callKit.endCallFailed(callId: callId)
                        }
                    }
                },
                onEnd: { [weak self, weak model] callId in
                    guard let self, let model else { return }
                    if self.currentCall?.id == callId || self.currentGuestCall?.session.id == callId {
                        Task { await self.leaveCall(model: model) }
                    } else if let incoming = self.activeCalls.first(where: { $0.id == callId }) {
                        Task { await self.declineCall(incoming, model: model) }
                    }
                },
                onSetMuted: { [weak self, weak model] _, isMuted in
                    guard let self, let model, self.muted != isMuted else { return }
                    self.toggleMute(model: model)
                }
            )
        )
    }

    private func syncRingtoneAndCallKit(model: AppModel?) {
        if let call = currentCall {
            if call.state == .ringing, call.createdBy == model?.account?.id, (call.inviteToken ?? "").isEmpty {
                ringtone.start(.outgoing)
            } else {
                ringtone.stop()
            }
            if call.state == .active {
                callKit.reportOutgoingConnected(callId: call.id)
            }
            return
        }
        if currentGuestCall != nil {
            ringtone.stop()
            return
        }
        if let model, let accountId = model.account?.id, let ring = incomingCall(for: accountId, model: model) {
            if let prev = activeIncomingCallKitId, prev != ring.id {
                callKit.endCall(callId: prev)
            }
            activeIncomingCallKitId = ring.id
            // On iOS when CallKit is active, CallKit owns the native ringtone (avoid playing a duplicate AVAudioEngine ring).
            if !callKit.isAvailable {
                ringtone.start(.incoming)
            }
            let vault = model.vault(ring.vaultId)
            let isLocked = model.lockedVaults.contains(ring.vaultId)
            let callerLabel: String
            if vault?.hidden == true {
                callerLabel = "Incoming call"
            } else if let vault, isLocked || vault.isPrivate || vault.isEncrypted {
                callerLabel = vault.resolveLockedDisplay(locked: true).name
            } else {
                callerLabel = ring.creatorName.isEmpty ? ring.vaultName : ring.creatorName
            }
            callKit.reportIncomingCall(
                callId: ring.id,
                callerName: callerLabel,
                hasVideo: ring.kind == .video
            )
            if !appActive, bgRingPollTask == nil {
                startBackgroundRingPoll(model: model)
            }
        } else {
            ringtone.stop()
            bgRingPollTask?.cancel()
            bgRingPollTask = nil
            if let stale = activeIncomingCallKitId {
                activeIncomingCallKitId = nil
                callKit.endCall(callId: stale)
            }
        }
    }

    func reset() {
        pollTask?.cancel()
        pollTask = nil
        bgRingPollTask?.cancel()
        bgRingPollTask = nil
        connecting = false
        greenRoom = nil
        teardownLocalCall()
        activeCalls = []
        dismissedIncomingIds.removeAll()
        loggedCallIds.removeAll()
    }

    private func startPolling(model: AppModel) {
        pollTask?.cancel()
        guard appActive, model.phase == .signedIn else { pollTask = nil; return }
        pollGen &+= 1
        let gen = pollGen
        let expectedAccount = model.account?.id
        pollTask = Task { [weak self, weak model] in
            defer {
                if let self, self.pollGen == gen { self.pollTask = nil }
            }
            while !Task.isCancelled {
                guard let self, let model, model.phase == .signedIn, model.account?.id == expectedAccount, self.appActive else { break }
                let hasShared = model.vaults.contains { ($0.members ?? 1) > 1 && !$0.isWithheld }
                if hasShared || self.currentCall != nil {
                    await self.refreshActiveCalls(model: model)
                } else if !self.activeCalls.isEmpty {
                    self.activeCalls = []
                }
                try? await Task.sleep(for: Self.pollInterval)
            }
        }
    }

    func refreshActiveCalls(model: AppModel) async {
        guard model.phase == .signedIn else { return }
        let expectedAccount = model.account?.id
        if let calls = try? await model.api.fetchActiveCalls(), model.account?.id == expectedAccount {
            activeCalls = calls
            syncRingtoneAndCallKit(model: model)
        }
    }

    // MARK: - Starting, Joining, Declining & Leaving Authenticated Calls

    /// Starts a voice or video call in `vault`.
    /// Shared spaces start a direct/group call; Telegram chats and solo spaces start an invite-link room,
    /// copy the `/call/:token` link, and post the join link into linked Telegram chats.
    func openGreenRoom(_ target: CallGreenRoomTarget) {
        guard !isInCall else { return }
        if let model = activeModel {
            let vid: String
            switch target {
            case .start(let v, _): vid = v.id
            case .join(let c, _): vid = c.vaultId
            }
            if model.lockedVaults.contains(vid) || model.vault(vid)?.isWithheld == true {
                model.say("Unlock this space before starting or joining a call")
                return
            }
        }
        greenRoom = target
    }

    func closeGreenRoom() {
        greenRoom = nil
    }

    func confirmGreenRoom(video: Bool, startMuted: Bool, waitingRoom: Bool, model: AppModel) async {
        guard let target = greenRoom else { return }
        greenRoom = nil
        switch target {
        case .start(let vault, _):
            await startCall(
                in: vault,
                kind: video ? .video : .voice,
                waitingRoom: waitingRoom,
                startMuted: startMuted,
                model: model
            )
        case .join(let call, _):
            await joinCall(call, video: video, startMuted: startMuted, model: model)
        }
    }

    func startCall(
        in vault: Vault,
        kind: CallKind,
        waitingRoom: Bool = false,
        startMuted: Bool = false,
        model: AppModel
    ) async {
        guard !isInCall, !connecting else {
            minimized = false
            return
        }
        if model.lockedVaults.contains(vault.id) || vault.isWithheld {
            model.say("Unlock this space before starting a call")
            return
        }
        connectGen &+= 1
        let myConnectGen = connectGen
        connecting = true
        defer { if connectGen == myConnectGen { connecting = false } }
        activeModel = model
        let expectedAccount = model.account?.id
        let api = model.api
        let startGen = callGen
        let isInviteSpace = (vault.members ?? 1) <= 1 || vault.chat?.telegram != nil
        let peerId = Self.makePeerId()
        do {
            let session = try await api.startCallSession(
                vaultId: vault.id,
                kind: kind,
                peerId: peerId,
                invite: isInviteSpace,
                waitingRoom: waitingRoom,
                muted: startMuted
            )
            if callGen != startGen || model.account?.id != expectedAccount || model.lockedVaults.contains(session.vaultId) {
                _ = try? await api.leaveCallSession(callId: session.id, peerId: peerId)
                return
            }
            model.trackEvent("call_started")
            let ice = (try? await api.fetchIceServers()) ?? Self.defaultIce
            if callGen != startGen || model.account?.id != expectedAccount || model.lockedVaults.contains(session.vaultId) {
                _ = try? await api.leaveCallSession(callId: session.id, peerId: peerId)
                return
            }
            await beginMemberCall(
                session: session,
                peerId: peerId,
                ice: ice,
                wantVideo: kind == .video,
                startMuted: startMuted,
                model: model
            )
            guard currentCall?.id == session.id,
                  model.account?.id == expectedAccount,
                  !model.lockedVaults.contains(vault.id) else { return }
            if let token = session.inviteToken, !token.isEmpty {
                let url = Calls.inviteURL(site: api.site, token: token).absoluteString
                Clipboard.copy(url)
                if vault.chat?.telegram != nil {
                    let label = kind == .video ? "Join my video call" : "Join my voice call"
                    let entry = Entry(
                        kind: .note,
                        title: "",
                        content: Doc.fromText("\(label): \(url)"),
                        tags: []
                    )
                    _ = await model.save([entry], SaveOptions(vaultId: vault.id))
                    model.say("Call started · invite link sent & copied")
                } else {
                    model.say("Call started · invite link copied")
                }
            }
        } catch {
            if model.account?.id == expectedAccount {
                model.say("Couldn’t start call: \(error.localizedDescription)")
            }
        }
    }

    /// Opens or joins a Discord-style drop-in voice room in `vault` (never rings other members).
    func startVoiceRoom(in vault: Vault, roomName: String = "Lounge", model: AppModel) async {
        guard !isInCall, !connecting else {
            minimized = false
            return
        }
        if model.lockedVaults.contains(vault.id) || vault.isWithheld {
            model.say("Unlock this space before opening a voice room")
            return
        }
        connectGen &+= 1
        let myConnectGen = connectGen
        connecting = true
        defer { if connectGen == myConnectGen { connecting = false } }
        activeModel = model
        let expectedAccount = model.account?.id
        let api = model.api
        let startGen = callGen
        let peerId = Self.makePeerId()
        do {
            let session = try await api.startCallSession(
                vaultId: vault.id,
                kind: .voice,
                peerId: peerId,
                invite: false,
                dropIn: true,
                roomName: roomName
            )
            if callGen != startGen || model.account?.id != expectedAccount || model.lockedVaults.contains(session.vaultId) {
                _ = try? await api.leaveCallSession(callId: session.id, peerId: peerId)
                return
            }
            model.trackEvent("call_started")
            let ice = (try? await api.fetchIceServers()) ?? Self.defaultIce
            if callGen != startGen || model.account?.id != expectedAccount || model.lockedVaults.contains(session.vaultId) {
                _ = try? await api.leaveCallSession(callId: session.id, peerId: peerId)
                return
            }
            await beginMemberCall(
                session: session,
                peerId: peerId,
                ice: ice,
                wantVideo: false,
                startMuted: false,
                model: model
            )
            guard model.account?.id == expectedAccount else { return }
            await refreshActiveCalls(model: model)
        } catch {
            if model.account?.id == expectedAccount {
                model.say("Couldn’t open voice room: \(error.localizedDescription)")
            }
        }
    }

    func joinCall(_ call: CallSession, video: Bool, startMuted: Bool = false, model: AppModel) async {
        guard !isInCall, !connecting else {
            minimized = false
            return
        }
        if model.lockedVaults.contains(call.vaultId) || model.vault(call.vaultId)?.isWithheld == true {
            model.say("Unlock this space before joining this call")
            return
        }
        connectGen &+= 1
        let myConnectGen = connectGen
        connecting = true
        defer { if connectGen == myConnectGen { connecting = false } }
        activeModel = model
        let expectedAccount = model.account?.id
        let api = model.api
        let startGen = callGen
        let peerId = Self.makePeerId()
        do {
            let session = try await api.joinCallSession(
                callId: call.id,
                peerId: peerId,
                video: video,
                muted: startMuted
            )
            if callGen != startGen || model.account?.id != expectedAccount || model.lockedVaults.contains(session.vaultId) || dismissedIncomingIds.contains(call.id) {
                _ = try? await api.leaveCallSession(callId: session.id, peerId: peerId)
                return
            }
            let ice = (try? await api.fetchIceServers()) ?? Self.defaultIce
            if callGen != startGen || model.account?.id != expectedAccount || model.lockedVaults.contains(session.vaultId) || dismissedIncomingIds.contains(call.id) {
                _ = try? await api.leaveCallSession(callId: session.id, peerId: peerId)
                return
            }
            await beginMemberCall(
                session: session,
                peerId: peerId,
                ice: ice,
                wantVideo: video,
                startMuted: startMuted,
                model: model
            )
        } catch {
            if model.account?.id == expectedAccount {
                model.say("Couldn’t join call: \(error.localizedDescription)")
            }
        }
    }

    func declineCall(_ call: CallSession, model: AppModel) async {
        dismissedIncomingIds.insert(call.id)
        if activeIncomingCallKitId == call.id { activeIncomingCallKitId = nil }
        ringtone.stop()
        callKit.endCall(callId: call.id)
        let peerId = Self.makePeerId()
        if let updated = try? await model.api.declineCallSession(callId: call.id, peerId: peerId), updated.state == .ended {
            await recordCallHistoryCard(updated, model: model)
        }
        await refreshActiveCalls(model: model)
    }

    func createOrCopyInviteLink(model: AppModel) async {
        guard let call = currentCall else { return }
        if let existing = call.inviteToken, !existing.isEmpty {
            Clipboard.copy(Calls.inviteURL(site: model.api.site, token: existing).absoluteString)
            model.say("Call invite link copied")
            return
        }
        do {
            let invite = try await model.api.createCallInvite(callId: call.id)
            guard currentCall?.id == call.id else { return }
            currentCall = invite.call
            Clipboard.copy(Calls.inviteURL(site: model.api.site, token: invite.inviteToken).absoluteString)
            model.say("Call invite link copied")
        } catch {
            model.say("Couldn’t create invite link")
        }
    }

    func isHost(for model: AppModel) -> Bool {
        guard let call = currentCall, let me = model.account?.id else { return false }
        return call.createdBy == me
    }

    func isModerator(for model: AppModel) -> Bool {
        guard let call = currentCall, let me = model.account?.id else { return false }
        return call.createdBy == me || (call.coHosts?.contains(me) == true)
    }

    var waitingParticipants: [CallParticipant] {
        currentCall?.waitingParticipants ?? []
    }

    func setRoomLocked(_ locked: Bool, model: AppModel) async {
        guard let call = currentCall else { return }
        do {
            let updated = try await model.api.updateCallSettings(callId: call.id, locked: locked)
            guard currentCall?.id == call.id else { return }
            currentCall = updated
            model.say(locked ? "Room locked" : "Room unlocked")
        } catch {
            model.say("Couldn’t update room lock")
        }
    }

    func setWaitingRoom(_ enabled: Bool, model: AppModel) async {
        guard let call = currentCall else { return }
        do {
            let updated = try await model.api.updateCallSettings(callId: call.id, waitingRoom: enabled)
            guard currentCall?.id == call.id else { return }
            currentCall = updated
            model.say(enabled ? "Guest waiting room enabled" : "Guest waiting room disabled")
        } catch {
            model.say("Couldn’t update waiting room")
        }
    }

    func admitGuest(peerId: String, model: AppModel) async {
        guard let call = currentCall else { return }
        do {
            let updated = try await model.api.admitWaitingGuest(callId: call.id, peerId: peerId)
            guard currentCall?.id == call.id else { return }
            currentCall = updated
        } catch {
            model.say("Couldn’t admit guest")
        }
    }

    func admitAllGuests(model: AppModel) async {
        guard let call = currentCall else { return }
        do {
            let updated = try await model.api.admitWaitingGuest(callId: call.id, all: true)
            guard currentCall?.id == call.id else { return }
            currentCall = updated
        } catch {
            model.say("Couldn’t admit waiting guests")
        }
    }

    func denyGuest(peerId: String, model: AppModel) async {
        guard let call = currentCall else { return }
        do {
            let updated = try await model.api.denyWaitingGuest(callId: call.id, peerId: peerId)
            guard currentCall?.id == call.id else { return }
            currentCall = updated
        } catch {
            model.say("Couldn’t deny guest")
        }
    }

    func muteParticipant(peerId: String, model: AppModel) async {
        guard let call = currentCall else { return }
        do {
            let updated = try await model.api.muteCallParticipant(callId: call.id, peerId: peerId)
            guard currentCall?.id == call.id else { return }
            currentCall = updated
        } catch {
            model.say("Couldn’t mute participant")
        }
    }

    func muteAllParticipants(model: AppModel) async {
        guard let call = currentCall else { return }
        do {
            let updated = try await model.api.muteCallParticipant(callId: call.id, all: true)
            guard currentCall?.id == call.id else { return }
            currentCall = updated
            model.say("Muted everyone in the call")
        } catch {
            model.say("Couldn’t mute participants")
        }
    }

    func setCoHost(userId: String, coHost: Bool, model: AppModel) async {
        guard let call = currentCall else { return }
        do {
            let updated = try await model.api.setCallCoHost(callId: call.id, userId: userId, coHost: coHost)
            guard currentCall?.id == call.id else { return }
            currentCall = updated
            model.say(coHost ? "Co-host permissions granted" : "Co-host permissions removed")
        } catch {
            model.say("Couldn’t update co-host")
        }
    }

    func reconnectCall() async {
        await engine.restartAllIce(reason: "Reconnecting call…", force: true)
    }

    func revokeInviteLink(model: AppModel) async {
        guard let call = currentCall, !(call.inviteToken ?? "").isEmpty else { return }
        do {
            let updated = try await model.api.revokeCallInvite(callId: call.id)
            guard currentCall?.id == call.id else { return }
            currentCall = updated
            model.say("Invite link revoked")
        } catch {
            model.say("Couldn’t revoke invite link")
        }
    }

    func kickParticipant(peerId: String, model: AppModel) async {
        guard let call = currentCall else { return }
        do {
            let updated = try await model.api.kickCallParticipant(callId: call.id, peerId: peerId)
            guard currentCall?.id == call.id else { return }
            currentCall = updated
        } catch {
            model.say("Couldn’t remove participant")
        }
    }

    func leaveCall(model: AppModel) async {
        // Snapshot and tear down local media/UI immediately so slow/offline `/leave` never traps the user.
        // Skip starting cueEngine right before teardownLocalCall() so iOS AVAudioSession deactivates cleanly.
        if let call = currentCall {
            let peerId = localPeerId
            let api = model.api
            teardownLocalCall()
            let ended = try? await api.leaveCallSession(callId: call.id, peerId: peerId)
            let finalSession = ended ?? call
            if finalSession.state == .ended {
                await recordCallHistoryCard(finalSession, model: model)
            }
            await refreshActiveCalls(model: model)
            return
        }
        if let guest = currentGuestCall {
            let peerId = localPeerId
            let api = model.api
            teardownLocalCall()
            _ = try? await api.leavePublicCall(token: guest.token, peerId: peerId)
        }
    }

    // MARK: - Joining Public Guest Call Links (`/call/:token`)

    func joinGuestCall(token: String, name: String, video: Bool, muted startMuted: Bool, model: AppModel) async throws {
        guard !isInCall, !connecting else {
            minimized = false
            return
        }
        connectGen &+= 1
        let myConnectGen = connectGen
        connecting = true
        defer { if connectGen == myConnectGen { connecting = false } }
        activeModel = model
        let api = model.api
        let startGen = callGen
        let peerId = Self.makePeerId(prefix: "guest")
        let (_, ice) = try await api.fetchPublicCall(token: token)
        guard callGen == startGen else { return }
        let session = try await api.joinPublicCall(
            token: token,
            name: name,
            peerId: peerId,
            video: video,
            muted: startMuted
        )
        if callGen != startGen {
            _ = try? await api.leavePublicCall(token: token, peerId: peerId)
            return
        }
        await beginGuestCall(
            token: token,
            session: session,
            peerId: peerId,
            ice: ice.isEmpty ? Self.defaultIce : ice,
            wantVideo: video,
            startMuted: startMuted,
            model: model
        )
    }

    // MARK: - In-Call Media Controls

    func toggleMute(model: AppModel) {
        muted.toggle()
        engine.setMuted(muted)
        if !muted && deafened {
            deafened = false
            engine.setDeafened(false)
        }
        ringtone.playCue(muted ? .mute : .unmute)
        if let id = currentCall?.id ?? currentGuestCall?.session.id {
            callKit.reportMuted(callId: id, muted: muted)
        }
        pushMediaState(model: model)
    }

    func toggleDeafen(model: AppModel) {
        let want = !deafened
        if want {
            wasMutedBeforeDeafen = muted
            muted = true
            deafened = true
            engine.setMuted(true)
            engine.setDeafened(true)
            ringtone.playCue(.deafen)
        } else {
            deafened = false
            muted = wasMutedBeforeDeafen
            engine.setDeafened(false)
            engine.setMuted(muted)
            ringtone.playCue(.undeafen)
        }
        if let id = currentCall?.id ?? currentGuestCall?.session.id {
            callKit.reportMuted(callId: id, muted: muted)
        }
        pushMediaState(model: model)
    }

    func setPeerVolume(_ volume: Double, userId: String, peerId: String, persist: Bool = false) {
        let clamped = min(max(volume, 0.0), 2.0)
        peerVolumes[userId] = clamped
        engine.setPeerVolume(clamped, for: peerId)
        if persist { Self.savePeerVolumes(peerVolumes) }
    }

    func persistPeerVolumes() {
        Self.savePeerVolumes(peerVolumes)
    }

    func toggleVideo(model: AppModel) {
        let next = !videoOn
        let gen = callGen
        videoOn = next
        Task {
            await engine.setVideoEnabled(next)
            guard callGen == gen else { return }
            videoOn = engine.localVideoActive
            pushMediaState(model: model)
        }
    }

    func toggleScreenShare(model: AppModel) {
        let want = !screenOn
        let gen = callGen
        Task {
            let active = await engine.setScreenShareEnabled(want)
            guard callGen == gen else { return }
            screenOn = active
            if want && !active {
                model.say("Screen sharing couldn’t start")
            }
            pushMediaState(model: model)
        }
    }

    func switchCamera() {
        engine.switchCamera()
    }

    func toggleSpeaker() {
        speakerOn.toggle()
        engine.setSpeaker(speakerOn)
    }

    private func pushMediaState(model: AppModel) {
        let isMuted = muted
        let isDeafened = deafened
        let isVideoOn = videoOn
        let isScreenOn = screenOn
        let peerId = localPeerId
        if let call = currentCall {
            Task {
                try? await model.api.updateCallMediaState(
                    callId: call.id,
                    peerId: peerId,
                    muted: isMuted,
                    deafened: isDeafened,
                    video: isVideoOn,
                    screen: isScreenOn
                )
            }
        } else if let guest = currentGuestCall {
            Task {
                try? await model.api.updatePublicCallState(
                    token: guest.token,
                    peerId: peerId,
                    muted: isMuted,
                    deafened: isDeafened,
                    video: isVideoOn,
                    screen: isScreenOn
                )
            }
        }
    }

    // MARK: - Internal Lifecycle

    private static let defaultIce: [IceServerEntry] = [
        IceServerEntry(urls: ["stun:stun.cloudflare.com:3478"]),
        IceServerEntry(urls: ["stun:stun.l.google.com:19302"]),
    ]
    private static let pollInterval: Duration = .seconds(90)
    private static let heartbeatInterval: Duration = .seconds(15)

    private static func makePeerId(prefix: String = "apple") -> String {
        "\(prefix)-\(UUID().uuidString.prefix(12).lowercased())"
    }

    /// The engine while call generation `gen` is still the live one, so late SSE signals from a torn-down call are dropped.
    private func currentEngine(forGeneration gen: UInt64) -> WebRtcCallEngine? {
        callGen == gen ? engine : nil
    }

    /// Buffers guest signals that arrive while the waiting-room guest is starting its WebRTC engine after admission.
    private func routeGuestSignal(_ signal: CallSignalEvent, forGeneration gen: UInt64) -> WebRtcCallEngine? {
        guard callGen == gen else { return nil }
        if !guestMediaReady {
            if pendingGuestSignals.count < 64 {
                pendingGuestSignals.append(signal)
            }
            return nil
        }
        return engine
    }

    private func startEngineForCall(
        peerId: String,
        ice: [IceServerEntry],
        wantVideo: Bool,
        startMuted: Bool,
        remotePeerIds: Set<String>,
        gen: UInt64,
        model: AppModel,
        onSignal: @escaping @MainActor (String, CallSignalKind, JSONValue) -> Void
    ) async -> Bool {
        localPeerId = peerId
        minimized = false
        muted = startMuted
        speakerOn = wantVideo
        safetyEmojis = []
        statusNotice = nil

        await engine.start(
            localPeerId: peerId,
            iceServers: ice,
            wantVideo: wantVideo,
            startMuted: startMuted,
            speakerOn: speakerOn,
            callbacks: WebRtcCallEngine.Callbacks(
                onSignal: onSignal,
                onSafetyEmojis: { [weak self] emojis in
                    guard let self, self.callGen == gen else { return }
                    self.safetyEmojis = emojis
                },
                onDataMessage: { [weak self, weak model] fromPeer, payload in
                    guard let self, let model, self.callGen == gen else { return }
                    self.handleIncomingDataMessage(fromPeer: fromPeer, payload: payload, model: model)
                },
                onDataChannelOpen: { [weak self] remotePeerId in
                    guard let self, self.callGen == gen else { return }
                    if let raisedAt = self.raisedHands[self.localPeerId] {
                        self.engine.sendData(
                            ["kind": "hand", "raised": .bool(true), "at": .int(raisedAt)],
                            to: remotePeerId
                        )
                    }
                },
                onNetworkHandoff: { [weak self] in
                    guard let self, self.callGen == gen else { return }
                    let mStream = self.memberStream
                    let gStream = self.guestStream
                    Task {
                        await mStream?.reconnectNow()
                        await gStream?.reconnectNow()
                    }
                },
                onSpeakerRouteChanged: { [weak self] isSpeaker in
                    guard let self, self.callGen == gen else { return }
                    self.speakerOn = isSpeaker
                }
            )
        )
        guard callGen == gen else { return false }
        videoOn = engine.localVideoActive
        if !engine.hasLocalAudio {
            statusNotice = "Microphone unavailable — listening only"
        }
        engine.syncPeers(remotePeerIds)
        return true
    }

    private func beginMemberCall(
        session: CallSession,
        peerId: String,
        ice: [IceServerEntry],
        wantVideo: Bool,
        startMuted: Bool,
        model: AppModel
    ) async {
        // Preserve the CallKit session for `session.id` so answering an incoming CallKit call never hangs itself up.
        let wasIncomingCallKit = activeIncomingCallKitId == session.id
        teardownLocalCall(preservingCallKitId: session.id)
        let gen = callGen
        currentCall = session
        currentGuestCall = nil
        if wasIncomingCallKit {
            callKit.answerIncomingCall(callId: session.id)
        } else if session.createdBy == model.account?.id, session.dropIn != true {
            let callKitTitle = Self.safeCallTitle(vaultId: session.vaultId, fallback: session.vaultName, model: model, forceLocked: true)
            callKit.startOutgoingCall(callId: session.id, title: callKitTitle, hasVideo: wantVideo)
        }
        syncRingtoneAndCallKit(model: model)

        let remotes = Set(session.joinedParticipants.map(\.peerId)).subtracting([peerId])
        prevRemotePeers = remotes
        for p in session.joinedParticipants where p.peerId != peerId {
            if let vol = peerVolumes[p.userId] {
                engine.setPeerVolume(vol, for: p.peerId)
            }
        }
        if session.dropIn == true || session.state == .active {
            ringtone.playCue(.join)
        }
        let ready = await startEngineForCall(
            peerId: peerId,
            ice: ice,
            wantVideo: wantVideo,
            startMuted: startMuted,
            remotePeerIds: remotes,
            gen: gen,
            model: model
        ) { [weak self, weak model] toPeer, kind, payload in
            guard let self, let model, self.callGen == gen, let call = self.currentCall else { return }
            let from = self.localPeerId
            Task {
                _ = try? await model.api.postCallSignal(
                    callId: call.id,
                    fromPeer: from,
                    toPeer: toPeer,
                    kind: kind,
                    payload: payload
                )
            }
        }
        guard ready else { return }

        if let token = model.api.token {
            let stream = CallEventStream<CallSession>.forMember(
                site: model.api.site,
                token: token,
                callId: session.id,
                peerId: peerId,
                onState: { [weak self, weak model] updated in
                    await MainActor.run {
                        guard let self, let model, self.callGen == gen, self.currentCall?.id == updated.id else { return }
                        self.handleMemberStateUpdate(updated, model: model)
                    }
                },
                onSignal: { [weak self, weak model] signal in
                    if signal.kind == .caption {
                        await MainActor.run {
                            guard let self, let model, self.callGen == gen else { return }
                            self.handleIncomingCaption(fromPeer: signal.fromPeer, payload: signal.payload, model: model)
                        }
                        return
                    }
                    if signal.kind == .control {
                        await MainActor.run {
                            guard let self, let model, self.callGen == gen else { return }
                            self.handleIncomingControl(payload: signal.payload, model: model)
                        }
                        return
                    }
                    guard let engine = await self?.currentEngine(forGeneration: gen) else { return }
                    await engine.handleSignal(signal)
                },
                onFatalClose: { [weak self, weak model] _ in
                    await MainActor.run {
                        guard let self, let model, self.callGen == gen else { return }
                        self.teardownLocalCall()
                        model.say("The call ended")
                        Task { await self.refreshActiveCalls(model: model) }
                    }
                }
            )
            memberStream = stream
            await stream.start()
        }

        startCallTimers(model: model, gen: gen)
    }

    private func handleIncomingControl(payload: JSONValue, model: AppModel) {
        guard let action = payload["action"]?.stringValue else { return }
        switch action {
        case "mute":
            wasMutedBeforeDeafen = true
            muted = true
            engine.setMuted(true)
            pushMediaState(model: model)
            let by = payload["by"]?.stringValue
            let msg = (by?.isEmpty == false) ? "Muted by \(by!)" : "Muted by host"
            statusNotice = msg
            model.say(msg)
        case "denied":
            teardownLocalCall()
            model.say("The host declined your request to join")
        default:
            break
        }
    }

    private func startGuestMediaIfNeeded(
        activeSession: PublicCallSession,
        token: String,
        peerId: String,
        ice: [IceServerEntry],
        wantVideo: Bool,
        startMuted: Bool,
        gen: UInt64,
        model: AppModel
    ) async {
        guard callGen == gen, !guestMediaStarted else { return }
        guestMediaStarted = true
        let remotes = Set(activeSession.joinedParticipants.map(\.peerId)).subtracting([peerId])
        let ready = await startEngineForCall(
            peerId: peerId,
            ice: ice,
            wantVideo: wantVideo,
            startMuted: startMuted,
            remotePeerIds: remotes,
            gen: gen,
            model: model
        ) { [weak self, weak model] toPeer, kind, payload in
            guard let self, let model, self.callGen == gen, let guest = self.currentGuestCall else { return }
            let from = self.localPeerId
            Task {
                _ = try? await model.api.postPublicCallSignal(
                    token: guest.token,
                    fromPeer: from,
                    toPeer: toPeer,
                    kind: kind,
                    payload: payload
                )
            }
        }
        guard ready, callGen == gen else { return }
        guestMediaReady = true
        let queued = pendingGuestSignals
        pendingGuestSignals.removeAll()
        for sig in queued {
            guard callGen == gen else { return }
            await engine.handleSignal(sig)
        }
    }

    private func beginGuestCall(
        token: String,
        session: PublicCallSession,
        peerId: String,
        ice: [IceServerEntry],
        wantVideo: Bool,
        startMuted: Bool,
        model: AppModel
    ) async {
        teardownLocalCall()
        let gen = callGen
        currentCall = nil
        currentGuestCall = (token, session)
        localPeerId = peerId
        let initialSelf = session.participants.first(where: { $0.peerId == peerId })
        guestWaiting = initialSelf?.state == .waiting
        guestMediaStarted = false

        if !guestWaiting {
            await startGuestMediaIfNeeded(
                activeSession: session,
                token: token,
                peerId: peerId,
                ice: ice,
                wantVideo: wantVideo,
                startMuted: startMuted,
                gen: gen,
                model: model
            )
            guard callGen == gen else { return }
        }

        let stream = CallEventStream<PublicCallSession>.forGuest(
            site: model.api.site,
            inviteToken: token,
            peerId: peerId,
            onState: { [weak self, weak model] updated in
                await MainActor.run {
                    guard let self, let model, self.callGen == gen, self.currentGuestCall?.token == token else { return }
                    let selfRow = updated.participants.first(where: { $0.peerId == self.localPeerId })
                    if updated.state == .ended || selfRow?.state == .left {
                        self.teardownLocalCall()
                    } else if selfRow?.state == .declined {
                        self.teardownLocalCall()
                        model.say("The host declined your request to join")
                    } else {
                        self.currentGuestCall = (token, updated)
                        if selfRow?.state == .joined {
                            self.guestWaiting = false
                            if !self.guestMediaStarted {
                                Task {
                                    await self.startGuestMediaIfNeeded(
                                        activeSession: updated,
                                        token: token,
                                        peerId: peerId,
                                        ice: ice,
                                        wantVideo: wantVideo,
                                        startMuted: startMuted,
                                        gen: gen,
                                        model: model
                                    )
                                }
                            } else {
                                let others = Set(updated.joinedParticipants.map(\.peerId)).subtracting([self.localPeerId])
                                self.pruneRaisedHands(activePeers: others.union([self.localPeerId]))
                                self.engine.syncPeers(others)
                            }
                        }
                    }
                }
            },
            onSignal: { [weak self, weak model] signal in
                if signal.kind == .caption {
                    await MainActor.run {
                        guard let self, let model, self.callGen == gen else { return }
                        self.handleIncomingCaption(fromPeer: signal.fromPeer, payload: signal.payload, model: model)
                    }
                    return
                }
                if signal.kind == .control {
                    await MainActor.run {
                        guard let self, let model, self.callGen == gen else { return }
                        self.handleIncomingControl(payload: signal.payload, model: model)
                    }
                    return
                }
                guard let engine = await self?.routeGuestSignal(signal, forGeneration: gen) else { return }
                await engine.handleSignal(signal)
            },
            onFatalClose: { [weak self, weak model] _ in
                await MainActor.run {
                    guard let self, let model, self.callGen == gen else { return }
                    self.teardownLocalCall()
                    model.say("The call ended")
                }
            }
        )
        guestStream = stream
        await stream.start()
        startCallTimers(model: model, gen: gen)
    }

    private func handleMemberStateUpdate(_ updated: CallSession, model: AppModel) {
        let selfRow = updated.participants.first(where: { $0.peerId == localPeerId })
        if updated.state == .ended || selfRow?.state == .left {
            teardownLocalCall()
            Task {
                if updated.state == .ended {
                    await recordCallHistoryCard(updated, model: model)
                } else {
                    model.say("You were removed from the call")
                }
                await refreshActiveCalls(model: model)
            }
            return
        }
        currentCall = updated
        syncRingtoneAndCallKit(model: model)
        let nextWaiting = Set(updated.waitingParticipants.map(\.peerId))
        if isModerator(for: model), !deafened, !nextWaiting.subtracting(prevWaitingPeers).isEmpty {
            ringtone.playCue(.join)
        }
        prevWaitingPeers = nextWaiting
        let remotes = Set(updated.joinedParticipants.map(\.peerId)).subtracting([localPeerId])
        if !deafened {
            if !remotes.subtracting(prevRemotePeers).isEmpty {
                ringtone.playCue(.peerJoin)
            } else if !prevRemotePeers.subtracting(remotes).isEmpty {
                ringtone.playCue(.peerLeave)
            }
        }
        prevRemotePeers = remotes
        pruneRaisedHands(activePeers: remotes.union([localPeerId]))
        for p in updated.joinedParticipants where p.peerId != localPeerId {
            if let vol = peerVolumes[p.userId] {
                engine.setPeerVolume(vol, for: p.peerId)
            }
        }
        engine.syncPeers(remotes)
    }

    private func startCallTimers(model: AppModel, gen: UInt64) {
        timerTask?.cancel()
        elapsedSeconds = 0
        timerTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(1))
                guard !Task.isCancelled, let self, self.callGen == gen, self.isInCall else { break }
                if let answeredAt = self.currentCall?.answeredAt ?? self.currentGuestCall?.session.answeredAt {
                    self.elapsedSeconds = max(0, Int((Repository.milliseconds() - answeredAt) / 1000))
                } else {
                    self.elapsedSeconds += 1
                }
            }
        }
        heartbeatTask?.cancel()
        heartbeatTask = Task { [weak self, weak model] in
            while !Task.isCancelled {
                try? await Task.sleep(for: Self.heartbeatInterval)
                guard !Task.isCancelled, let self, let model, self.callGen == gen, self.isInCall else { break }
                self.pushMediaState(model: model)
            }
        }
    }

    private func teardownLocalCall(preservingCallKitId: String? = nil) {
        callGen &+= 1
        stopCaptionCapture()
        bgRingPollTask?.cancel()
        bgRingPollTask = nil
        timerTask?.cancel()
        timerTask = nil
        heartbeatTask?.cancel()
        heartbeatTask = nil
        if let stream = memberStream { Task { await stream.stop() } }
        memberStream = nil
        if let stream = guestStream { Task { await stream.stop() } }
        guestStream = nil
        ringtone.stop()
        activeIncomingCallKitId = nil
        callKit.endAllCalls(except: preservingCallKitId)
        engine.stop()
        currentCall = nil
        currentGuestCall = nil
        guestWaiting = false
        guestMediaStarted = false
        guestMediaReady = false
        pendingGuestSignals.removeAll()
        prevWaitingPeers.removeAll()
        localPeerId = ""
        minimized = false
        muted = false
        deafened = false
        captionsEnabled = false
        captions = []
        captionNotice = nil
        floatingReactions = []
        raisedHands = [:]
        prevRemotePeers = []
        videoOn = false
        screenOn = false
        safetyEmojis = []
        elapsedSeconds = 0
        statusNotice = nil
    }

    /// Writes a deterministic structured `CallInfo` history card (`call-<id>`) in the call's space
    /// so history syncs offline and stays end-to-end encrypted inside E2EE spaces.
    func recordCallHistoryCard(_ call: CallSession, model: AppModel) async {
        // Discord-style drop-in voice rooms stay quiet and never clutter the chat stream.
        guard call.dropIn != true else { return }
        let expectedAccount = model.account?.id
        let repoRef = model.repo
        guard let vault = model.vault(call.vaultId),
              !model.lockedVaults.contains(call.vaultId),
              !vault.isWithheld,
              vault.canPost else { return }
        guard loggedCallIds.insert(call.id).inserted else { return }
        let cid = Calls.cardId(for: call.id)

        // Let the caller write the canonical call card first (matching web `CallContext.tsx`) to avoid duplicate conflicts.
        if call.createdBy != model.accountId {
            try? await Task.sleep(for: .milliseconds(1200))
            guard model.account?.id == expectedAccount, model.repo === repoRef else { return }
            await model.sync?.sync()
            await model.caughtUp()
        }
        guard model.account?.id == expectedAccount,
              model.repo === repoRef,
              let liveVault = model.vault(call.vaultId),
              !model.lockedVaults.contains(call.vaultId),
              !liveVault.isWithheld,
              liveVault.canPost else { return }
        if model.index.byId[cid] != nil { return }
        if (try? await repoRef.isKept(cid)) == true { return }
        guard model.account?.id == expectedAccount, model.repo === repoRef else { return }

        let outcome: CallOutcome = {
            if let answeredAt = call.answeredAt, answeredAt > 0 { return .answered }
            switch call.endReason {
            case .missed: return .missed
            case .declined: return .declined
            case .cancelled: return .cancelled
            case .ended, nil: return call.answeredAt != nil ? .answered : .cancelled
            }
        }()
        let duration: Int? = {
            guard let answeredAt = call.answeredAt, let endedAt = call.endedAt, endedAt > answeredAt else { return nil }
            return max(1, Int((endedAt - answeredAt) / 1000))
        }()
        var seenUsers = Set<String>()
        let names = call.participants
            .filter { $0.state == .joined || $0.state == .left }
            .filter { seenUsers.insert($0.userId).inserted }
            .map(\.name)
        let info = CallInfo(
            kind: call.kind,
            group: call.mode == .group ? true : nil,
            outcome: outcome,
            duration: duration,
            callId: call.id,
            participants: names.count > 1 ? names : nil
        )
        let fallback = Calls.presentation(call: info, outgoing: false, callerName: call.creatorName)
        let text = fallback.subtitle.isEmpty ? fallback.title : "\(fallback.title) · \(fallback.subtitle)"
        let author = CardAuthor(id: call.createdBy, name: call.creatorName, picture: call.creatorPicture)
        let extra: [String: JSONValue] = [
            "author": author.json,
            "call": info.json,
        ]
        _ = try? await model.repo.createNote(
            id: cid,
            title: "",
            content: Doc.fromText(text),
            vaultId: call.vaultId,
            createdAt: call.createdAt,
            extra: extra,
            group: nil,
            undoable: false
        )
        await model.caughtUp()
        model.sync?.schedule(after: 1.0)
    }

    // MARK: - Floating Reactions & Raise Hand (P2P DataChannel)

    func sendReaction(_ emoji: String) {
        guard isInCall, !localPeerId.isEmpty else { return }
        let trimmed = emoji.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        let now = Repository.milliseconds()
        guard now - lastReactionSentMs >= 150 else { return }
        lastReactionSentMs = now
        let rid = "r-\(now)-\(UUID().uuidString.prefix(4))"
        appendReactionBurst(id: rid, peerId: localPeerId, speaker: "You", emoji: trimmed, at: now)
        engine.broadcastData([
            "kind": "reaction",
            "id": .string(rid),
            "emoji": .string(trimmed),
            "at": .int(now),
        ])
    }

    func toggleRaiseHand() {
        guard isInCall, !localPeerId.isEmpty else { return }
        let now = Repository.milliseconds()
        let nextRaised = raisedHands[localPeerId] == nil
        if nextRaised {
            raisedHands[localPeerId] = now
        } else {
            raisedHands.removeValue(forKey: localPeerId)
        }
        engine.broadcastData([
            "kind": "hand",
            "raised": .bool(nextRaised),
            "at": .int(now),
        ])
    }

    private func pruneRaisedHands(activePeers: Set<String>) {
        guard !raisedHands.isEmpty else { return }
        raisedHands = raisedHands.filter { activePeers.contains($0.key) }
    }

    private func appendReactionBurst(id: String, peerId: String, speaker: String, emoji: String, at: Int64) {
        guard !floatingReactions.contains(where: { $0.id == id }) else { return }
        let burst = CallReactionBurst(id: id, peerId: peerId, speaker: speaker, emoji: emoji, at: at)
        floatingReactions.append(burst)
        if floatingReactions.count > 16 {
            floatingReactions.removeFirst(floatingReactions.count - 16)
        }
        let gen = callGen
        Task { @MainActor [weak self] in
            try? await Task.sleep(for: .milliseconds(2800))
            guard let self, self.callGen == gen else { return }
            self.floatingReactions.removeAll { $0.id == id }
        }
    }

    private func handleIncomingDataMessage(fromPeer: String, payload: JSONValue, model: AppModel) {
        let kind = payload["kind"]?.stringValue ?? "caption"
        switch kind {
        case "reaction":
            guard let emoji = payload["emoji"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !emoji.isEmpty else { return }
            let rid = payload["id"]?.stringValue ?? "r-\(fromPeer)-\(Repository.milliseconds())"
            let at = payload["at"]?.intValue ?? Repository.milliseconds()
            let speaker = speakerName(for: fromPeer)
            appendReactionBurst(id: "\(fromPeer):\(rid)", peerId: fromPeer, speaker: speaker, emoji: String(emoji.prefix(8)), at: at)
        case "hand":
            let raised = payload["raised"]?.boolValue == true
            let wasRaised = raisedHands[fromPeer] != nil
            if raised {
                raisedHands[fromPeer] = payload["at"]?.intValue ?? Repository.milliseconds()
                if !wasRaised && !deafened {
                    ringtone.playCue(.peerJoin)
                }
            } else {
                raisedHands.removeValue(forKey: fromPeer)
            }
        default:
            handleIncomingCaption(fromPeer: fromPeer, payload: payload, model: model)
        }
    }

    private func speakerName(for peerId: String) -> String {
        if peerId == localPeerId { return "You" }
        return currentCall?.participants.first(where: { $0.peerId == peerId })?.name
            ?? currentGuestCall?.session.participants.first(where: { $0.peerId == peerId })?.name
            ?? "Participant"
    }

    // MARK: - Live Captions & Instant Translation

    private func isCurrentCallPrivate(model: AppModel) -> Bool {
        guard let vid = currentCall?.vaultId, let v = model.vault(vid) else { return false }
        return v.isPrivate || v.isEncrypted
    }

    func toggleCaptions(model: AppModel) {
        captionsEnabled.toggle()
        captionNotice = nil
        if captionsEnabled {
            startCaptionCapture(gen: callGen, model: model)
            if !captionTranslateTo.isEmpty {
                let gen = callGen
                let target = captionTranslateTo
                let recent = captions.filter { $0.final && $0.translatedTo != target }.suffix(5)
                for entry in recent {
                    translateCaptionEntry(gen: gen, id: entry.id, text: entry.text, fromLang: entry.lang, toLang: target, model: model)
                }
            }
        } else {
            stopCaptionCapture()
        }
    }

    private func buildCaptionStreamTarget(model: AppModel) -> (url: URL, bearer: String?)? {
        guard var comps = URLComponents(url: model.api.site, resolvingAgainstBaseURL: false) else { return nil }
        if comps.scheme == "https" {
            comps.scheme = "wss"
        } else if comps.scheme == "http" {
            comps.scheme = "ws"
        } else {
            return nil
        }
        let spoken = captionSpokenLang.trimmingCharacters(in: .whitespacesAndNewlines)
        let basePath = comps.path.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        let prefix = basePath.isEmpty ? "" : "/\(basePath)"
        if let call = currentCall {
            guard let token = model.api.token, !token.isEmpty else { return nil }
            comps.path = "\(prefix)/api/calls/\(call.id)/transcribe/stream"
            comps.queryItems = spoken.isEmpty ? nil : [URLQueryItem(name: "lang", value: spoken)]
            guard let url = comps.url else { return nil }
            return (url, token)
        }
        if let guest = currentGuestCall {
            comps.path = "\(prefix)/api/public/calls/\(guest.token)/transcribe/stream"
            var items = [URLQueryItem(name: "peer", value: localPeerId)]
            if !spoken.isEmpty { items.append(URLQueryItem(name: "lang", value: spoken)) }
            comps.queryItems = items
            guard let url = comps.url else { return nil }
            return (url, nil)
        }
        return nil
    }

    private func startCaptionCapture(gen: UInt64, model: AppModel) {
        stopCaptionCapture()
        guard isInCall else { return }
        if isCurrentCallPrivate(model: model) {
            captionNotice = "Private/encrypted spaces don’t send audio to server AI. P2P captions from peers still appear."
            return
        }
        guard engine.hasLocalAudio else { return }
        if let target = buildCaptionStreamTarget(model: model) {
            let client = AppleCallCaptionStreamClient(
                url: target.url,
                bearerToken: target.bearer,
                onTranscript: { [weak self, weak model] rawId, text, detectedLang, isFinal in
                    Task { @MainActor [weak self, weak model] in
                        guard let self, let model, self.callGen == gen, self.captionsEnabled else { return }
                        let lang = detectedLang ?? (self.captionSpokenLang.isEmpty ? nil : self.captionSpokenLang)
                        self.emitLocalCaption(gen: gen, rawId: rawId, text: text, detectedLang: lang, isFinal: isFinal, model: model)
                    }
                },
                onFallback: { [weak self, weak model] in
                    Task { @MainActor [weak self, weak model] in
                        guard let self, let model, self.callGen == gen, self.captionsEnabled else { return }
                        self.captionStream?.close()
                        self.captionStream = nil
                        self.captionNotice = "Using Whisper batch fallback (streaming captions unavailable)."
                        self.startBatchWhisperFallback(gen: gen, model: model)
                    }
                }
            )
            captionStream = client
            client.start()
            let started = engine.startCaptionAudioCapture(
                onPcm: { pcm in client.sendPcm(pcm) },
                onWavChunk: nil
            )
            if !started {
                client.close()
                captionStream = nil
                captionNotice = "Local microphone captions unavailable on this audio route; peer captions still appear."
            }
        } else {
            startBatchWhisperFallback(gen: gen, model: model)
        }
    }

    private func startBatchWhisperFallback(gen: UInt64, model: AppModel) {
        let started = engine.startCaptionAudioCapture(
            onPcm: nil,
            onWavChunk: { [weak self, weak model] wav in
                Task { @MainActor [weak self, weak model] in
                    guard let self, let model, self.callGen == gen, self.captionsEnabled else { return }
                    self.enqueueLocalCaptionWav(gen: gen, wav: wav, model: model)
                }
            }
        )
        if !started {
            captionNotice = "Local microphone captions unavailable on this audio route; peer captions still appear."
        }
    }

    private func enqueueLocalCaptionWav(gen: UInt64, wav: Data, model: AppModel) {
        if wavUploadInFlight {
            pendingWavChunk = wav
            return
        }
        wavUploadInFlight = true
        Task { @MainActor [weak self, weak model] in
            var current: Data? = wav
            defer {
                self?.wavUploadInFlight = false
                self?.pendingWavChunk = nil
            }
            while let chunk = current, let self, let model, self.callGen == gen, self.captionsEnabled {
                await self.uploadLocalCaptionWav(gen: gen, wav: chunk, model: model)
                current = self.pendingWavChunk
                self.pendingWavChunk = nil
            }
        }
    }

    private func uploadLocalCaptionWav(gen: UInt64, wav: Data, model: AppModel) async {
        let spoken = captionSpokenLang.isEmpty ? nil : captionSpokenLang
        let memberCallId = currentCall?.id
        let guestTok = currentGuestCall?.token
        let myPeer = localPeerId
        let result: CallTranscribeResult?
        do {
            if let memberCallId {
                result = try await model.api.transcribeCallChunk(callId: memberCallId, wav: wav, lang: spoken)
            } else if let guestTok {
                result = try await model.api.transcribePublicCallChunk(token: guestTok, peerId: myPeer, wav: wav, lang: spoken)
            } else {
                result = nil
            }
        } catch {
            if callGen == gen && captionsEnabled {
                captionNotice = "Live captions unavailable"
            }
            return
        }
        guard callGen == gen, let result else { return }
        let text = result.text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        let lang = (result.language?.isEmpty == false ? result.language : nil) ?? spoken
        let rawId = "c-\(Repository.milliseconds())-\(UUID().uuidString.prefix(4))"
        emitLocalCaption(gen: gen, rawId: rawId, text: text, detectedLang: lang, isFinal: true, model: model)
    }

    private func stopCaptionCapture() {
        engine.stopCaptionAudioCapture()
        captionStream?.close()
        captionStream = nil
        lastInterimBroadcastId = ""
        lastInterimBroadcastMs = 0
        pendingWavChunk = nil
    }

    private func emitLocalCaption(
        gen: UInt64,
        rawId: String,
        text: String,
        detectedLang: String?,
        isFinal: Bool,
        model: AppModel
    ) {
        let clean = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty, callGen == gen else { return }
        let myPeer = localPeerId
        let fullId = "\(myPeer):\(rawId)"
        let at = Repository.milliseconds()
        captionNotice = nil

        // 1. Render locally immediately.
        let entry = CallCaptionEntry(
            id: fullId,
            peerId: myPeer,
            speaker: "You",
            isLocal: true,
            text: clean,
            lang: detectedLang,
            translated: nil,
            translatedTo: nil,
            final: isFinal,
            at: at
        )
        if let idx = captions.firstIndex(where: { $0.id == fullId }) {
            captions[idx].text = entry.text
            if let l = entry.lang { captions[idx].lang = l }
            captions[idx].final = entry.final
            captions[idx].at = entry.at
        } else {
            captions.append(entry)
            if captions.count > 200 { captions.removeFirst(captions.count - 200) }
        }
        if captionsEnabled && isFinal && !captionTranslateTo.isEmpty {
            translateCaptionEntry(gen: gen, id: fullId, text: clean, fromLang: detectedLang, toLang: captionTranslateTo, model: model)
        }

        // 2. Broadcast over DTLS-encrypted P2P DataChannel (~20-50 ms); throttle interims to 250 ms.
        if !isFinal {
            if rawId == lastInterimBroadcastId && at - lastInterimBroadcastMs < 250 { return }
            lastInterimBroadcastId = rawId
            lastInterimBroadcastMs = at
        }
        let payload: JSONValue = [
            "kind": "caption",
            "id": .string(rawId),
            "text": .string(clean),
            "lang": detectedLang.map(JSONValue.string) ?? .null,
            "final": .bool(isFinal),
            "at": .int(at),
        ]
        let deliveredP2P = engine.broadcastData(payload)

        // 3. Fall back to signaling server ONLY for finalized lines when a peer lacks an open DataChannel.
        if isFinal && !deliveredP2P && !isCurrentCallPrivate(model: model) {
            let memberCallId = currentCall?.id
            let guestTok = currentGuestCall?.token
            Task { [weak model] in
                guard let model else { return }
                if let memberCallId {
                    _ = try? await model.api.postCallSignal(callId: memberCallId, fromPeer: myPeer, toPeer: nil, kind: .caption, payload: payload)
                } else if let guestTok {
                    _ = try? await model.api.postPublicCallSignal(token: guestTok, fromPeer: myPeer, toPeer: nil, kind: .caption, payload: payload)
                }
            }
        }
    }

    func setCaptionSpokenLang(_ lang: String, model: AppModel) {
        captionSpokenLang = lang
        Self.saveCaptionSpokenLang(lang)
        if captionsEnabled && isInCall {
            startCaptionCapture(gen: callGen, model: model)
        }
        guard !captionTranslateTo.isEmpty, captionsEnabled else { return }
        let gen = callGen
        let target = captionTranslateTo
        captions = captions.map { e in
            var copy = e
            copy.translated = nil
            copy.translatedTo = nil
            return copy
        }
        let recent = captions.filter(\.final).suffix(5)
        for entry in recent {
            translateCaptionEntry(gen: gen, id: entry.id, text: entry.text, fromLang: lang.isEmpty ? entry.lang : lang, toLang: target, model: model)
        }
    }

    func setCaptionTranslateTo(_ lang: String, model: AppModel) {
        captionTranslateTo = lang
        Self.saveCaptionTranslateTo(lang)
        // Always clear stale translations from any previous target language first.
        captions = captions.map { e in
            var copy = e
            copy.translated = nil
            copy.translatedTo = nil
            return copy
        }
        guard !lang.isEmpty, captionsEnabled else { return }
        let gen = callGen
        let recent = captions.filter(\.final).suffix(5)
        for entry in recent {
            translateCaptionEntry(gen: gen, id: entry.id, text: entry.text, fromLang: entry.lang, toLang: lang, model: model)
        }
    }

    func formattedTranscript() -> String {
        captions
            .filter { $0.final && !$0.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
            .map { line in
                if let tr = line.translated, !tr.isEmpty, tr != line.text {
                    return "\(line.speaker): \(tr) (\(line.text))"
                }
                return "\(line.speaker): \(line.text)"
            }
            .joined(separator: "\n")
    }

    private func handleIncomingCaption(fromPeer: String, payload: JSONValue, model: AppModel) {
        guard let text = payload["text"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines),
              !text.isEmpty else { return }
        let rawId = payload["id"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines)
        let id = "\(fromPeer):\(rawId?.isEmpty == false ? rawId! : "\(Repository.milliseconds())")"
        let lang = payload["lang"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines)
        let isFinal = payload["final"]?.boolValue ?? true
        if let existing = captions.first(where: { $0.id == id }), existing.final, (!isFinal || existing.text == text) {
            return
        }
        let at = payload["at"]?.intValue ?? Repository.milliseconds()
        let speaker = currentCall?.participants.first(where: { $0.peerId == fromPeer })?.name
            ?? currentGuestCall?.session.participants.first(where: { $0.peerId == fromPeer })?.name
            ?? "Participant"
        let entry = CallCaptionEntry(
            id: id,
            peerId: fromPeer,
            speaker: speaker,
            isLocal: false,
            text: text,
            lang: lang?.isEmpty == true ? nil : lang,
            translated: nil,
            translatedTo: nil,
            final: isFinal,
            at: at
        )
        if let idx = captions.firstIndex(where: { $0.id == id }) {
            captions[idx].text = entry.text
            if let l = entry.lang { captions[idx].lang = l }
            captions[idx].final = entry.final
            captions[idx].at = entry.at
        } else {
            captions.append(entry)
            if captions.count > 200 { captions.removeFirst(captions.count - 200) }
        }
        if captionsEnabled && isFinal && !captionTranslateTo.isEmpty {
            let fromHint = captionSpokenLang.isEmpty ? entry.lang : captionSpokenLang
            translateCaptionEntry(gen: callGen, id: id, text: text, fromLang: fromHint, toLang: captionTranslateTo, model: model)
        }
    }

    private func translateCaptionEntry(
        gen: UInt64,
        id: String,
        text: String,
        fromLang: String?,
        toLang: String,
        model: AppModel
    ) {
        guard !toLang.isEmpty else { return }
        let isPrivate = isCurrentCallPrivate(model: model)
        if let fromLang, !fromLang.isEmpty, Self.normLang(fromLang) == Self.normLang(toLang) { return }
        let memberCallId = currentCall?.id
        let guestTok = currentGuestCall?.token
        let myPeer = localPeerId
        Task { [weak self, weak model] in
            guard let model else { return }
            // 1. Try instant on-device Apple TranslationSession first (~20-40 ms, works offline and in E2EE spaces).
            if let local = await Translations.shared.translateCaptionOnDevice(text: text, fromHint: fromLang, toLang: toLang) {
                let unchanged = local.text.trimmingCharacters(in: .whitespacesAndNewlines) == text.trimmingCharacters(in: .whitespacesAndNewlines)
                    || Self.normLang(local.from) == Self.normLang(toLang)
                await MainActor.run {
                    guard let self, self.callGen == gen, self.captionTranslateTo == toLang else { return }
                    guard let idx = self.captions.firstIndex(where: { $0.id == id }) else { return }
                    if !local.from.isEmpty { self.captions[idx].lang = local.from }
                    if !unchanged {
                        self.captions[idx].translated = local.text
                        self.captions[idx].translatedTo = toLang
                    }
                }
                return
            }
            // 2. Never send private/E2EE space call captions to the server for translation.
            guard !isPrivate else { return }
            let result: CallTranslateResult?
            if let memberCallId {
                result = try? await model.api.translateCallCaption(callId: memberCallId, text: text, to: toLang, from: fromLang)
            } else if let guestTok {
                result = try? await model.api.translatePublicCallCaption(token: guestTok, peerId: myPeer, text: text, to: toLang, from: fromLang)
            } else {
                result = nil
            }
            guard let result else { return }
            await MainActor.run {
                guard let self, self.callGen == gen, self.captionTranslateTo == toLang else { return }
                guard let idx = self.captions.firstIndex(where: { $0.id == id }) else { return }
                if !result.from.isEmpty { self.captions[idx].lang = result.from }
                if !result.unchanged {
                    self.captions[idx].translated = result.text
                    self.captions[idx].translatedTo = toLang
                }
            }
        }
    }

    private static func normLang(_ code: String) -> String {
        let lower = code.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if lower.hasPrefix("zh-tw") || lower.hasPrefix("zh-hk") || lower.hasPrefix("zh-mo") || lower.hasPrefix("zh-hant") {
            return "zh-hant"
        }
        if lower.hasPrefix("zh") { return "zh" }
        return String(lower.split(separator: "-").first ?? Substring(lower))
    }

    private static let peerVolumesDefaultsKey = "notes.call.peerVolumes"
    private static let captionTranslateDefaultsKey = "notes.call.captionTranslateTo"
    private static let captionSpokenDefaultsKey = "notes.call.captionSpokenLang"

    private static func loadCaptionTranslateTo() -> String {
        UserDefaults.standard.string(forKey: captionTranslateDefaultsKey) ?? ""
    }

    private static func saveCaptionTranslateTo(_ lang: String) {
        UserDefaults.standard.set(lang, forKey: captionTranslateDefaultsKey)
    }

    private static func loadCaptionSpokenLang() -> String {
        UserDefaults.standard.string(forKey: captionSpokenDefaultsKey) ?? ""
    }

    private static func saveCaptionSpokenLang(_ lang: String) {
        UserDefaults.standard.set(lang, forKey: captionSpokenDefaultsKey)
    }

    private static func loadPeerVolumes() -> [String: Double] {
        guard let raw = UserDefaults.standard.dictionary(forKey: peerVolumesDefaultsKey) as? [String: Double] else {
            return [:]
        }
        return raw.mapValues { min(max($0, 0.0), 2.0) }
    }

    private static func savePeerVolumes(_ volumes: [String: Double]) {
        UserDefaults.standard.set(volumes, forKey: peerVolumesDefaultsKey)
    }
}

/// Real-time 16 kHz Int16 LE PCM WebSocket client for `/api/calls/:id/transcribe/stream`
/// (Cloudflare Workers AI `@cf/deepgram/nova-3`) using Foundation `URLSessionWebSocketTask`.
private final class AppleCallCaptionStreamClient: @unchecked Sendable {
    private let url: URL
    private let bearerToken: String?
    private let onTranscript: @Sendable (String, String, String?, Bool) -> Void
    private let onFallback: @Sendable () -> Void

    private let lock = NSLock()
    private var closed = false
    private var task: URLSessionWebSocketTask?
    private var keepAliveTask: Task<Void, Never>?
    private var receiveTask: Task<Void, Never>?
    private var reconnectTask: Task<Void, Never>?
    private var everOpened = false
    private var reconnectAttempts = 0
    private var utteranceId: String = AppleCallCaptionStreamClient.nextUtteranceId()
    private var committedPrefix = ""
    private var inFlightSends = 0

    init(
        url: URL,
        bearerToken: String?,
        onTranscript: @escaping @Sendable (String, String, String?, Bool) -> Void,
        onFallback: @escaping @Sendable () -> Void
    ) {
        self.url = url
        self.bearerToken = bearerToken
        self.onTranscript = onTranscript
        self.onFallback = onFallback
    }

    func start() {
        connect()
    }

    private func connect() {
        lock.lock()
        guard !closed else {
            lock.unlock()
            return
        }
        var request = URLRequest(url: url)
        request.timeoutInterval = 15
        if let token = bearerToken, !token.isEmpty {
            request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }
        let ws = URLSession.shared.webSocketTask(with: request)
        task = ws
        inFlightSends = 0
        committedPrefix = ""
        utteranceId = Self.nextUtteranceId()
        ws.resume()

        keepAliveTask?.cancel()
        keepAliveTask = Task.detached { [weak self, weak ws] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(7500))
                guard !Task.isCancelled, let self, let ws, self.isCurrent(ws) else { break }
                try? await ws.send(.string(#"{"type":"KeepAlive"}"#))
            }
        }

        receiveTask?.cancel()
        receiveTask = Task.detached { [weak self, weak ws] in
            guard let self, let ws else { return }
            while !Task.isCancelled && self.isCurrent(ws) {
                do {
                    let message = try await ws.receive()
                    self.markOpened(ws)
                    if case .string(let text) = message {
                        self.handleDeepgramMessage(text)
                    } else if case .data(let data) = message, let text = String(data: data, encoding: .utf8) {
                        self.handleDeepgramMessage(text)
                    }
                } catch {
                    self.handleDisconnect(ws)
                    break
                }
            }
        }
        lock.unlock()
    }

    private func isCurrent(_ ws: URLSessionWebSocketTask) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return !closed && task === ws
    }

    private func markOpened(_ ws: URLSessionWebSocketTask) {
        lock.lock()
        if !closed && task === ws {
            everOpened = true
            reconnectAttempts = 0
        }
        lock.unlock()
    }

    func sendPcm(_ pcm: Data) {
        guard !pcm.isEmpty else { return }
        lock.lock()
        guard !closed, let ws = task, inFlightSends < 24 else {
            lock.unlock()
            return
        }
        inFlightSends += 1
        lock.unlock()

        ws.send(.data(pcm)) { [weak self] _ in
            guard let self else { return }
            self.lock.lock()
            self.inFlightSends = max(0, self.inFlightSends - 1)
            self.lock.unlock()
        }
    }

    func close() {
        lock.lock()
        guard !closed else {
            lock.unlock()
            return
        }
        closed = true
        let ws = task
        task = nil
        keepAliveTask?.cancel()
        keepAliveTask = nil
        receiveTask?.cancel()
        receiveTask = nil
        reconnectTask?.cancel()
        reconnectTask = nil
        lock.unlock()

        if let ws {
            ws.send(.string(#"{"type":"CloseStream"}"#)) { _ in }
            ws.cancel(with: .normalClosure, reason: nil)
        }
    }

    private func handleDisconnect(_ ws: URLSessionWebSocketTask) {
        var shouldFallback = false
        var reconnectDelayMs: Int?
        lock.lock()
        guard !closed, task === ws else {
            lock.unlock()
            return
        }
        task = nil
        keepAliveTask?.cancel()
        keepAliveTask = nil
        if everOpened && reconnectAttempts < 2 {
            reconnectAttempts += 1
            reconnectDelayMs = reconnectAttempts * 1000
        } else {
            shouldFallback = true
        }
        lock.unlock()

        if let delayMs = reconnectDelayMs {
            lock.lock()
            reconnectTask?.cancel()
            reconnectTask = Task.detached { [weak self] in
                try? await Task.sleep(for: .milliseconds(delayMs))
                self?.connect()
            }
            lock.unlock()
        } else if shouldFallback {
            onFallback()
        }
    }

    private func handleDeepgramMessage(_ raw: String) {
        guard let data = raw.data(using: .utf8),
              let root = try? JSONDecoder().decode(JSONValue.self, from: data) else { return }
        if let type = root["type"]?.stringValue, type != "Results" { return }
        guard let channel = root["channel"],
              let alt = channel["alternatives"]?.arrayValue?.first else { return }
        let transcript = alt["transcript"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let isFinal = root["is_final"]?.boolValue == true
        let speechFinal = root["speech_final"]?.boolValue == true
        let detectedLang: String? = {
            if let l = channel["detected_language"]?.stringValue, !l.isEmpty { return l }
            if let l = alt["languages"]?.arrayValue?.first?.stringValue, !l.isEmpty { return l }
            return nil
        }()

        var emit: (String, String, Bool)?
        lock.lock()
        if !transcript.isEmpty {
            let combined = Self.joinTranscriptSegments(committedPrefix, transcript)
            if isFinal {
                committedPrefix = combined
                if speechFinal || combined.count >= 160 {
                    emit = (utteranceId, combined, true)
                    committedPrefix = ""
                    utteranceId = Self.nextUtteranceId()
                } else {
                    emit = (utteranceId, combined, false)
                }
            } else {
                emit = (utteranceId, combined, false)
            }
        } else if speechFinal && !committedPrefix.isEmpty {
            emit = (utteranceId, committedPrefix, true)
            committedPrefix = ""
            utteranceId = Self.nextUtteranceId()
        }
        lock.unlock()

        if let (id, text, finalFlag) = emit {
            onTranscript(id, text, detectedLang, finalFlag)
        }
    }

    private static func nextUtteranceId() -> String {
        "s-\(Repository.milliseconds())-\(UUID().uuidString.prefix(4))"
    }

    private static func isCjkScalar(_ scalar: UnicodeScalar) -> Bool {
        let v = scalar.value
        return (0x4E00...0x9FFF).contains(v)
            || (0x3400...0x4DBF).contains(v)
            || (0x3040...0x30FF).contains(v)
            || (0x3000...0x303F).contains(v)
            || (0xFF00...0xFFEF).contains(v)
    }

    private static func joinTranscriptSegments(_ prefix: String, _ next: String) -> String {
        guard !prefix.isEmpty else { return next }
        if let last = prefix.unicodeScalars.last, isCjkScalar(last) { return prefix + next }
        if let first = next.unicodeScalars.first, isCjkScalar(first) { return prefix + next }
        return "\(prefix) \(next)"
    }
}
