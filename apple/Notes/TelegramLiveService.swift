import CoreImage
import Foundation
import NotesKit
import Observation

#if os(macOS)
import AppKit
#else
import UIKit
#endif

/// Device-only storage for Telegram MTProto 2.0 auth keys (never backed up or sent to the Notes server).
/// Delegates to `Keychain` so ad-hoc signed macOS builds survive Sparkle updates without CDHash Keychain lockouts.
private enum TelegramKeychain {
    private static let service = AppBuild.kept(AppBuild.id + ".telegram")

    static func authKey(for account: String) -> String? {
        Keychain.secret(service: service, account: account)
    }

    @discardableResult
    static func save(_ authKeyBase64: String, for account: String) -> Bool {
        Keychain.saveSecret(authKeyBase64, service: service, account: account)
    }

    static func clear(for account: String) {
        Keychain.clearSecret(service: service, account: account)
    }
}

/// Raw values (`"scroll"`, `"all"`) are persisted in `telegram-live-*.json`.
enum TelegramSyncMode: String, Codable, Sendable, CaseIterable {
    case scroll
    case all

    var label: String {
        switch self {
        case .scroll: "As I scroll"
        case .all: "Everything"
        }
    }
}

struct TelegramLinkedChat: Codable, Sendable, Hashable, Identifiable {
    var id: String { "\(peerType.rawValue):\(peerId)" }
    var chatId: String
    var vaultId: String
    var peerType: TelegramPeerType
    var peerId: Int64
    var accessHash: Int64
    var name: String
    var mode: TelegramSyncMode
    var complete: Bool
    var oldestId: Int32
    var newestId: Int32
    var unlinked: Bool
    /// When the chat was last linked (ms). Only my entries written since then are sent to Telegram on retry.
    var linkedAt: Int64? = nil
}

enum TelegramLiveError: LocalizedError, Sendable {
    case notConfigured
    case notConnected
    case missingVerificationHash

    var errorDescription: String? {
        switch self {
        case .notConfigured: "Telegram API keys are not set in this build."
        case .notConnected: "Telegram is not connected on this device."
        case .missingVerificationHash: "Telegram did not return a verification hash."
        }
    }
}

@MainActor
@Observable
final class TelegramLiveService {
    enum ConnectionState: Equatable {
        case disconnected
        case connecting
        case connected(userId: Int64, name: String)
        case needs2FA
        case error(String)
    }

    struct PendingTelegramDelete: Codable, Sendable, Equatable {
        var cardId: String
        var vaultId: String
        var chatId: String
        var msgId: Int32
        var queuedAt: Int64
    }

    private struct PersistedState: Codable {
        var session: TelegramSessionState
        var linked: [TelegramLinkedChat]
        var pendingDeletes: [PendingTelegramDelete]? = nil
        var held: [String: String]? = nil
    }

    private(set) var accountId: String = ""
    private(set) var state: ConnectionState = .disconnected
    private(set) var session = TelegramSessionState()
    private(set) var linked: [TelegramLinkedChat] = []
    private(set) var dialogs: [TelegramLiveChat] = []
    private(set) var loadingDialogs = false
    private(set) var qrImage: PlatformImage?
    private(set) var syncingChatIds: Set<String> = []
    private(set) var loadingEarlierVaultIds: Set<String> = []
    /// Live Telegram presence, read receipts (`readOutboxMaxId`), typing indicators, and cached chat avatars by vault ID.
    private(set) var chatPresence: [String: TelegramChatPresence] = [:]
    /// Cached Telegram group-sender profile photos keyed by export author ID (e.g. `"user12345"`).
    private(set) var senderAvatars: [String: Data] = [:]

    @ObservationIgnored private var typingExpiryTasks: [String: Task<Void, Never>] = [:]
    @ObservationIgnored private var onlineExpiryTasks: [String: Task<Void, Never>] = [:]
    @ObservationIgnored private var userNamesById: [Int64: String] = [:]
    @ObservationIgnored private var downloadedPhotoKeys: Set<String> = []
    @ObservationIgnored private var readMaxIdByVault: [String: Int64] = [:]
    @ObservationIgnored private var typingVaultId: String?
    @ObservationIgnored private var typingLastSentAt: Date = .distantPast
    @ObservationIgnored private var typingIdleTask: Task<Void, Never>?

    @ObservationIgnored private var client: TelegramMtProtoClient?
    @ObservationIgnored private var clientSetupTask: Task<TelegramMtProtoClient, Error>?
    @ObservationIgnored private weak var boundModel: AppModel?
    @ObservationIgnored private var loadTask: Task<Void, Never>?
    @ObservationIgnored private var reconnectTask: Task<Void, Never>?
    @ObservationIgnored private var qrPollTask: Task<Void, Never>?
    @ObservationIgnored private var updateContinuation: AsyncStream<TlObject>.Continuation?
    @ObservationIgnored private var updateTask: Task<Void, Never>?
    @ObservationIgnored private var backfillTasks: [String: Task<Void, Never>] = [:]
    @ObservationIgnored private var earlierTasks: [String: Task<Void, Never>] = [:]
    @ObservationIgnored private var downloadWorkers: [UUID: Task<Void, Never>] = [:]
    @ObservationIgnored private var downloadRetryTask: Task<Void, Never>?
    @ObservationIgnored private var leaseTask: Task<Void, Never>?
    @ObservationIgnored private var isUploadLeader = false
    @ObservationIgnored private var activeLeaseDeviceId: String?
    @ObservationIgnored private var comingQueues: [String: [Int64]] = [:]
    @ObservationIgnored private var comingIdSets: [String: Set<Int64>] = [:]
    @ObservationIgnored private var mediaRefsByKey: [String: LiveMediaRef] = [:]
    @ObservationIgnored private var failedRetryAfter: [String: [Int64: Date]] = [:]
    @ObservationIgnored private var busyFiles: [String: Set<Int64>] = [:]
    @ObservationIgnored private var screenWant: TelegramFileOrder.Want?
    @ObservationIgnored private var writeBackInFlight: Set<String> = []
    @ObservationIgnored private var writeBackWaiters: [CheckedContinuation<Void, Never>] = []
    @ObservationIgnored private var justSentCards: [String: String] = [:]
    @ObservationIgnored private var pendingEditTasks: [String: Task<Void, Never>] = [:]
    @ObservationIgnored private var lastSentEditHash: [String: String] = [:]
    @ObservationIgnored private var pendingDeletes: [String: PendingTelegramDelete] = [:]
    @ObservationIgnored private var flushingDeletes = false
    @ObservationIgnored private var deleteFlushTask: Task<Void, Never>?
    @ObservationIgnored private var sendRetryTask: Task<Void, Never>?
    @ObservationIgnored private var retryAfterByCard: [String: Date] = [:]
    @ObservationIgnored private var unsentReasons: [String: String] = [:]
    /// Entries kept from Telegram for good, with why (`TelegramSendRule`): kept with the links, so each is told of once.
    @ObservationIgnored private var held: [String: String] = [:]
    /// Those of them not told of yet.
    @ObservationIgnored private var heldToTell: Set<String> = []
    @ObservationIgnored private var justSentSecondaryIds: [String: Set<Int64>] = [:]
    @ObservationIgnored private var savedAuthKey: String?
    /// Isolated MTProto client used during interactive QR/phone sign-in so an abandoned handshake never overwrites a saved session.
    @ObservationIgnored private var loginClient: TelegramMtProtoClient?
    /// Consecutive `getSelf() == nil` responses during reconnect before surfacing a session-expired message.
    @ObservationIgnored private var nullSelfStreak = 0
    /// Seconds before the next reconnect try after a failed one; doubles up to 5 minutes, back to 5 s once connected.
    @ObservationIgnored private var reconnectBackoff = 5
    /// The last queued state-file write; each write waits for the one before, so the newest state lands last.
    @ObservationIgnored private var storageTask: Task<Void, Never>?
    /// Bumped per account on each persist and on forget, so a queued write skips itself once a newer one is queued.
    @ObservationIgnored private var persistGen: [String: Int] = [:]

    private static let mostUnsentPerChat = 50
    /// How long a failed Telegram send or delete waits before it's tried again.
    private static let retryDelay: TimeInterval = 30
    /// How long until it's looked at again whether writing to Telegram has been switched back on.
    private static let offRetryDelay: TimeInterval = 300
    /// Outgoing typing: sent again at most this often while typing, cleared after this long idle.
    private static let typingResendInterval: TimeInterval = 3.5
    private static let typingIdleTimeout: Duration = .milliseconds(4500)
    /// How long an incoming Telegram typing indicator shows without a new update.
    private static let incomingTypingLifetimeMs: Int64 = 6_000
    private static let leaseHeartbeatSeconds: UInt64 = 25
    private static let leaderWaitSeconds: UInt64 = 15

    private static var uploadPlatform: String {
        #if os(macOS)
        return "mac_desktop"
        #else
        return "mobile_app"
        #endif
    }

    private static func stableDeviceId() -> String {
        let key = "notes.telegram.deviceId"
        if let existing = UserDefaults.standard.string(forKey: key), !existing.isEmpty { return existing }
        #if os(macOS)
        let prefix = "mac"
        #else
        let prefix = "ios"
        #endif
        let fresh = "\(prefix)-\(UUID().uuidString.lowercased())"
        UserDefaults.standard.set(fresh, forKey: key)
        return fresh
    }

    var isConfigured: Bool { AppBuild.telegramKeys != nil }

    var isConnected: Bool {
        if case .connected = state { return true }
        return false
    }

    var hasSavedSession: Bool {
        session.authKeyBase64?.isEmpty == false && session.userId != nil
    }

    var connectedName: String? {
        if case .connected(_, let name) = state { return name }
        return session.displayName
    }

    var connectedUserId: Int64? {
        if case .connected(let uid, _) = state { return uid }
        return session.userId
    }

    func linkedChat(forVault vaultId: String) -> TelegramLinkedChat? {
        linked.first { $0.vaultId == vaultId }
    }

    func linkedChat(forChatId chatId: String) -> TelegramLinkedChat? {
        linked.first { $0.chatId == chatId }
    }

    func linkedChat(peerType: TelegramPeerType, peerId: Int64) -> TelegramLinkedChat? {
        linked.first { $0.peerType == peerType && $0.peerId == peerId }
    }

    // MARK: - Account Lifecycle & Local Persistence

    func load(accountId: String, model: AppModel) {
        if self.accountId == accountId && self.boundModel === model { return }
        stopBackgroundTasks()
        closeClient()
        self.accountId = accountId
        self.boundModel = model
        self.dialogs = []
        self.qrImage = nil
        self.state = .disconnected
        self.session = TelegramSessionState()
        self.savedAuthKey = nil
        self.linked = []
        self.held = [:]
        self.heldToTell = []
        resetWriteBackQueues()
        self.reconnectBackoff = 5
        self.nullSelfStreak = 0
        clearLivePresence()

        guard !accountId.isEmpty else { return }
        let url = storeURL(for: accountId)
        let targetAccount = accountId
        let pendingWrites = storageTask
        loadTask = Task {
            // Read only after queued writes land, so switching back to an account sees its latest state.
            await pendingWrites?.value
            let (persisted, keychainKey): (PersistedState?, String?) = await runDetached(priority: .utility) {
                let state: PersistedState? = {
                    guard let data = try? Data(contentsOf: url) else { return nil }
                    return try? JSONDecoder().decode(PersistedState.self, from: data)
                }()
                return (state, TelegramKeychain.authKey(for: targetAccount))
            }
            guard !Task.isCancelled, self.accountId == targetAccount else { return }
            self.savedAuthKey = (keychainKey?.isEmpty == false) ? keychainKey : nil
            if var decoded = persisted {
                var needsPersist = false
                if let kc = keychainKey, !kc.isEmpty {
                    decoded.session.authKeyBase64 = kc
                } else if decoded.session.authKeyBase64?.isEmpty == false {
                    // Legacy plaintext authKeyBase64: persist() below moves it into Keychain and drops it from the JSON.
                    needsPersist = true
                }
                self.session = decoded.session
                self.linked = decoded.linked
                self.held = decoded.held ?? [:]
                self.pendingDeletes = Dictionary(
                    (decoded.pendingDeletes ?? []).map { ($0.cardId, $0) },
                    uniquingKeysWith: { _, latest in latest }
                )
                // Chats linked before link times were kept count from now, so older local entries are never sent.
                if self.linked.contains(where: { $0.linkedAt == nil }) {
                    let now = Int64(Date().timeIntervalSince1970 * 1000)
                    for i in self.linked.indices where self.linked[i].linkedAt == nil { self.linked[i].linkedAt = now }
                    needsPersist = true
                }
                if needsPersist { self.persist() }
                if decoded.session.authKeyBase64?.isEmpty == false, decoded.session.userId != nil {
                    self.scheduleReconnect(delaySeconds: 0)
                }
            }
        }
    }

    func forget(accountId: String) {
        if self.accountId == accountId {
            stopBackgroundTasks()
            closeClient()
            self.accountId = ""
            self.session = TelegramSessionState()
            self.savedAuthKey = nil
            self.linked = []
            resetWriteBackQueues()
            self.dialogs = []
            self.state = .disconnected
            clearLivePresence()
        }
        TelegramKeychain.clear(for: accountId)
        // Queued after any pending writes (which now skip themselves), so the file can't come back.
        persistGen[accountId, default: 0] &+= 1
        let url = storeURL(for: accountId)
        enqueueStorage {
            _ = try? FileManager.default.removeItem(at: url)
        }
    }

    private func enqueueStorage(_ work: @escaping @Sendable () async -> Void) {
        let prev = storageTask
        storageTask = Task.detached(priority: .utility) {
            await prev?.value
            await work()
        }
    }

    private func storeURL(for accountId: String) -> URL {
        let safe = accountId.replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "..", with: "_")
        return AppBuild.folder.appending(path: "telegram-live-\(safe).json")
    }

    private func persist() {
        guard !accountId.isEmpty else { return }
        let targetAccount = accountId
        let currentKey = (session.authKeyBase64?.isEmpty == false) ? session.authKeyBase64 : nil
        if currentKey != savedAuthKey {
            if let key = currentKey {
                if TelegramKeychain.save(key, for: targetAccount) {
                    savedAuthKey = key
                }
            } else {
                TelegramKeychain.clear(for: targetAccount)
                savedAuthKey = nil
            }
        }
        // Never write authKeyBase64 to disk JSON — Keychain holds it exclusively.
        var redacted = session
        redacted.authKeyBase64 = nil
        let payload = PersistedState(
            session: redacted,
            linked: linked,
            pendingDeletes: pendingDeletes.isEmpty ? nil : Array(pendingDeletes.values),
            held: held.isEmpty ? nil : held
        )
        let url = storeURL(for: targetAccount)
        persistGen[targetAccount, default: 0] &+= 1
        let gen = persistGen[targetAccount, default: 0]
        enqueueStorage { [weak self] in
            guard let self else { return }
            let latest = await MainActor.run { self.persistGen[targetAccount] == gen }
            guard latest else { return }
            guard let data = try? JSONEncoder().encode(payload) else { return }
            #if os(iOS)
            try? data.write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
            #else
            try? data.write(to: url, options: .atomic)
            #endif
            var target = url
            var vals = URLResourceValues()
            vals.isExcludedFromBackup = true
            try? target.setResourceValues(vals)
        }
    }

    private func persistNow() async {
        persist()
        await storageTask?.value
    }

    private func stopBackgroundTasks(preservingInteractiveLogin: Bool = false) {
        loadTask?.cancel()
        loadTask = nil
        reconnectTask?.cancel()
        reconnectTask = nil
        if !preservingInteractiveLogin {
            qrPollTask?.cancel()
            qrPollTask = nil
        }
        updateContinuation?.finish()
        updateContinuation = nil
        updateTask?.cancel()
        updateTask = nil
        for t in backfillTasks.values { t.cancel() }
        backfillTasks.removeAll()
        for t in earlierTasks.values { t.cancel() }
        earlierTasks.removeAll()
        loadingEarlierVaultIds.removeAll()
        for t in downloadWorkers.values { t.cancel() }
        downloadWorkers.removeAll()
        downloadRetryTask?.cancel()
        downloadRetryTask = nil
        leaseTask?.cancel()
        leaseTask = nil
        isUploadLeader = false
        if let devId = activeLeaseDeviceId, let api = boundModel?.api {
            activeLeaseDeviceId = nil
            Task { await api.releaseTelegramUploadLease(deviceId: devId) }
        } else {
            activeLeaseDeviceId = nil
        }
        cancelPendingEdits(clearHashes: true)
        deleteFlushTask?.cancel()
        deleteFlushTask = nil
        sendRetryTask?.cancel()
        sendRetryTask = nil
        comingQueues.removeAll()
        comingIdSets.removeAll()
        mediaRefsByKey.removeAll()
        failedRetryAfter.removeAll()
        busyFiles.removeAll()
    }

    private func cancelPendingEdits(clearHashes: Bool = false) {
        for t in pendingEditTasks.values { t.cancel() }
        pendingEditTasks.removeAll()
        if clearHashes { lastSentEditHash.removeAll() }
    }

    private func closeLiveClientOnly() {
        clientSetupTask?.cancel()
        clientSetupTask = nil
        let old = client
        client = nil
        if let old { Task { await old.close() } }
    }

    private func closeClient() {
        closeLiveClientOnly()
        let oldLogin = loginClient
        loginClient = nil
        if let oldLogin { Task { await oldLogin.close() } }
    }

    private func makeClient() throws -> TelegramMtProtoClient {
        guard let keys = AppBuild.telegramKeys else {
            throw TelegramLiveError.notConfigured
        }
        #if os(macOS)
        let device = "Mac"
        let sys = "macOS"
        #else
        let device = "iPhone"
        let sys = "iOS"
        #endif
        return TelegramMtProtoClient(
            apiId: keys.id,
            apiHash: keys.hash,
            deviceModel: device,
            systemVersion: sys,
            appVersion: AppBuild.version.isEmpty ? "1.0" : AppBuild.version
        )
    }

    private func ensureLoginClient() throws -> TelegramMtProtoClient {
        if let existing = loginClient { return existing }
        let fresh = try makeClient()
        loginClient = fresh
        return fresh
    }

    private enum AuthSource {
        case reconnect
        case qr
        case interactive
    }

    private func handleRevokedSession(persistImmediately: Bool) async {
        let targetAccount = accountId
        stopBackgroundTasks(preservingInteractiveLogin: true)
        closeLiveClientOnly()
        clearLivePresence()
        boundModel?.stickers.resetTelegramCache(clearDisk: true)
        session.authKeyBase64 = nil
        session.userId = nil
        resetWriteBackQueues()
        if persistImmediately {
            await persistNow()
            guard accountId == targetAccount else { return }
        } else {
            persist()
        }
        if loginClient == nil && qrPollTask == nil && state != .needs2FA {
            state = .disconnected
        }
        boundModel?.say("Telegram session ended on another device. Connect Telegram again.")
    }

    private func attachLiveCallbacks(to c: TelegramMtProtoClient, expectedAccount: String) async {
        await c.setCallbacks(
            onSessionChanged: { @MainActor [weak self, weak c] snap in
                guard let self, let c, self.accountId == expectedAccount, self.client === c else { return }
                // Never overwrite an existing authorized key with a different unauthorized handshake key.
                if let existingKey = self.session.authKeyBase64, !existingKey.isEmpty,
                   self.session.userId != nil,
                   snap.authKeyBase64 != existingKey {
                    return
                }
                self.session.dcId = snap.dcId
                self.session.authKeyBase64 = snap.authKeyBase64
                self.session.serverSalt = snap.serverSalt
                self.session.timeOffset = snap.timeOffset
                self.persist()
            },
            onUpdate: { @MainActor [weak self, weak c] update in
                guard let self, let c, self.client === c else { return }
                self.enqueueIncomingUpdate(update, expectedAccount: expectedAccount)
            },
            onDisconnect: { @MainActor [weak self, weak c] authInvalidated in
                guard let self, let c, self.accountId == expectedAccount, self.client === c else { return }
                self.cancelPendingEdits(clearHashes: authInvalidated)
                if authInvalidated {
                    await self.handleRevokedSession(persistImmediately: false)
                } else if self.isConnected {
                    self.scheduleReconnect(delaySeconds: 5)
                }
            }
        )
    }

    private func ensureClient() async throws -> TelegramMtProtoClient {
        if let inFlight = clientSetupTask { return try await inFlight.value }
        if let existing = client { return existing }
        let c = try makeClient()
        let currentSession = self.session
        let expectedAccount = self.accountId
        let setup = Task<TelegramMtProtoClient, Error> {
            await c.restoreSession(currentSession)
            await self.attachLiveCallbacks(to: c, expectedAccount: expectedAccount)
            return c
        }
        // Hand the client out only once its session and callbacks are in place.
        self.clientSetupTask = setup
        let result = await setup.result
        // closeClient/signOut drop the task meanwhile; don't bring back a client they let go.
        guard self.clientSetupTask == setup else { throw CancellationError() }
        self.clientSetupTask = nil
        let ready = try result.get()
        self.client = ready
        return ready
    }

    private func scheduleReconnect(delaySeconds: Int) {
        reconnectTask?.cancel()
        let targetAccount = accountId
        reconnectTask = Task {
            if delaySeconds > 0 { try? await Task.sleep(for: .seconds(delaySeconds)) }
            guard !Task.isCancelled, self.accountId == targetAccount else { return }
            await self.reconnectIfPossible()
        }
    }

    func ensureConnectedOnForeground() {
        guard isConfigured, hasSavedSession, !isConnected else { return }
        guard state != .needs2FA, loginClient == nil, qrPollTask == nil else { return }
        if case .connecting = state { return }
        reconnectBackoff = 5
        nullSelfStreak = 0
        scheduleReconnect(delaySeconds: 0)
    }

    func retryReconnectNow() {
        guard isConfigured, hasSavedSession else { return }
        reconnectTask?.cancel()
        reconnectTask = nil
        reconnectBackoff = 5
        nullSelfStreak = 0
        state = .connecting
        let existing = client
        let targetAccount = accountId
        reconnectTask = Task {
            await existing?.resetTransport()
            guard !Task.isCancelled, self.accountId == targetAccount else { return }
            await self.reconnectIfPossible()
        }
    }

    func reconnectIfPossible() async {
        guard isConfigured, hasSavedSession else { return }
        let targetAccount = accountId
        state = .connecting
        var attemptedClient: TelegramMtProtoClient?
        do {
            let c = try await ensureClient()
            attemptedClient = c
            try await c.connect()
            guard !Task.isCancelled, accountId == targetAccount, self.client === c else { return }
            if let me = try await c.getSelf() {
                guard !Task.isCancelled, accountId == targetAccount, self.client === c else { return }
                await finishAuth(user: me, from: c, source: .reconnect)
            } else {
                guard !Task.isCancelled, accountId == targetAccount, self.client === c else { return }
                await c.resetTransport()
                guard !Task.isCancelled, accountId == targetAccount, self.client === c, hasSavedSession else { return }
                nullSelfStreak += 1
                if nullSelfStreak < 3 {
                    state = .error("Reconnecting to Telegram…")
                    let delay = reconnectBackoff
                    reconnectBackoff = min(reconnectBackoff * 2, 300)
                    scheduleReconnect(delaySeconds: delay)
                } else {
                    state = .error("Telegram session expired. Try again or sign in again.")
                }
            }
        } catch is CancellationError {
            return
        } catch {
            guard !Task.isCancelled, accountId == targetAccount else { return }
            if let attempted = attemptedClient, self.client !== attempted { return }
            let rpc = error as? TelegramRpcError
            let revokedMessages: Set<String> = [
                "AUTH_KEY_UNREGISTERED",
                "SESSION_REVOKED",
                "USER_DEACTIVATED",
                "USER_DEACTIVATED_BAN",
            ]
            let revoked = rpc.map { revokedMessages.contains($0.rpcMessage) } ?? false
            if revoked {
                await handleRevokedSession(persistImmediately: true)
                return
            }
            await attemptedClient?.resetTransport()
            guard !Task.isCancelled, accountId == targetAccount, hasSavedSession else { return }
            if let attempted = attemptedClient, self.client !== attempted { return }
            state = .error(error.localizedDescription)
            // Keep trying while signed in (the network may come back); a revoked key won't, so stop there.
            let delay = reconnectBackoff
            reconnectBackoff = min(reconnectBackoff * 2, 300)
            scheduleReconnect(delaySeconds: delay)
        }
    }

    private func finishAuth(user: TelegramLiveUser, from activeClient: TelegramMtProtoClient? = nil, source: AuthSource) async {
        let targetAccount = accountId
        // Detach the caller's own task handle without cancelling itself; cancel only the competing task.
        switch source {
        case .reconnect:
            reconnectTask = nil
            qrPollTask?.cancel()
            qrPollTask = nil
        case .qr:
            reconnectTask?.cancel()
            reconnectTask = nil
            qrPollTask = nil
        case .interactive:
            reconnectTask?.cancel()
            reconnectTask = nil
            qrPollTask?.cancel()
            qrPollTask = nil
        }
        qrImage = nil
        if let adopted = activeClient, adopted !== self.client {
            clientSetupTask?.cancel()
            clientSetupTask = nil
            let old = self.client
            if self.loginClient === adopted { self.loginClient = nil }
            self.client = adopted
            if let old { Task { await old.close() } }
            await attachLiveCallbacks(to: adopted, expectedAccount: targetAccount)
            guard !Task.isCancelled, self.accountId == targetAccount, self.client === adopted else { return }
        }
        guard let expectedClient = activeClient ?? self.client, self.client === expectedClient else { return }
        // Close any leftover interactive login client if background reconnect succeeded first.
        if let unusedLogin = self.loginClient, unusedLogin !== expectedClient {
            self.loginClient = nil
            Task { await unusedLogin.close() }
        }
        let snap = await expectedClient.snapshotSession(userId: user.id, displayName: user.displayName, phone: user.phone)
        guard !Task.isCancelled, self.accountId == targetAccount, self.client === expectedClient else { return }
        guard let authKey = snap.authKeyBase64, !authKey.isEmpty else { return }
        session.dcId = snap.dcId
        session.authKeyBase64 = authKey
        session.serverSalt = snap.serverSalt
        session.timeOffset = snap.timeOffset
        let previousUserId = session.userId
        reconnectBackoff = 5
        nullSelfStreak = 0
        session.userId = user.id
        session.displayName = user.displayName
        session.phone = user.phone
        if source != .reconnect || (previousUserId != nil && previousUserId != user.id) {
            boundModel?.stickers.resetTelegramCache(clearDisk: previousUserId != nil && previousUserId != user.id)
        }
        await persistNow()
        guard !Task.isCancelled, self.accountId == targetAccount, self.client === expectedClient else { return }
        state = .connected(userId: user.id, name: user.displayName)
        startUploadLeaseLoop()
        Task {
            await self.reconcileSyncedLinks(user: user, expectedAccount: targetAccount)
            guard self.accountId == targetAccount, self.isConnected else { return }
            self.rebuildPendingComingQueues()
            self.startBackgroundSyncForLinked()
        }
        retryUnsentLocal()
        scheduleDeleteFlush()
        Task { await self.refreshDialogsPresence() }
    }

    private func startUploadLeaseLoop() {
        leaseTask?.cancel()
        guard let model = boundModel else { return }
        let devId = Self.stableDeviceId()
        activeLeaseDeviceId = devId
        let platform = Self.uploadPlatform
        let targetAccount = accountId
        leaseTask = Task { [weak self] in
            while !Task.isCancelled {
                guard let self, self.accountId == targetAccount, self.isConnected else { return }
                let status = await model.api.claimTelegramUploadLease(deviceId: devId, platform: platform)
                guard !Task.isCancelled, self.accountId == targetAccount else { return }
                let nextLeader = status?.isLeader ?? true
                let promoted = !self.isUploadLeader && nextLeader
                self.isUploadLeader = nextLeader
                if promoted { self.ensureDownloadWorkers() }
                try? await Task.sleep(for: .seconds(Int(Self.leaseHeartbeatSeconds)))
            }
        }
    }

    private func reconcileSyncedLinks(user: TelegramLiveUser, expectedAccount: String) async {
        guard let model = boundModel, let remote = await model.api.fetchTelegramSyncedLinks() else { return }
        guard accountId == expectedAccount, isConnected else { return }
        let remoteIds = Set(remote.map(\.chatId))
        var adoptedChatIds: [String] = []
        var changed = false

        var maxMsgByVault: [String: Int32] = [:]
        for card in model.index.live {
            guard let tg = card.telegram, let mid = Int32(exactly: tg.id) else { continue }
            if mid > (maxMsgByVault[card.vaultId] ?? 0) { maxMsgByVault[card.vaultId] = mid }
        }

        for r in remote {
            if let idx = linked.firstIndex(where: { $0.chatId == r.chatId }) {
                let localSince = linked[idx].linkedAt ?? 0
                if r.deleted {
                    if !linked[idx].unlinked && r.updatedAt > localSince {
                        linked[idx].unlinked = true
                        changed = true
                    }
                    continue
                }
                let nextMode: TelegramSyncMode = r.mode == "scroll" ? .scroll : .all
                if linked[idx].unlinked && r.updatedAt > localSince {
                    linked[idx].unlinked = false
                    linked[idx].mode = nextMode
                    changed = true
                } else if linked[idx].mode != nextMode && r.updatedAt > localSince {
                    linked[idx].mode = nextMode
                    changed = true
                }
            } else if !r.deleted {
                guard let vault = model.vaults.first(where: { !$0.isWithheld && ($0.id == r.vaultId || $0.chat?.telegram?.chat == r.chatId) }) else { continue }
                let last = maxMsgByVault[vault.id] ?? 0
                let peerType: TelegramPeerType = r.peerId <= -1_000_000_000_000 ? .channel : (r.peerId < 0 ? .chat : .user)
                linked.append(TelegramLinkedChat(
                    chatId: r.chatId,
                    vaultId: vault.id,
                    peerType: peerType,
                    peerId: r.peerId,
                    accessHash: 0,
                    name: r.name.isEmpty ? vault.name : r.name,
                    mode: r.mode == "scroll" ? .scroll : .all,
                    complete: last > 0,
                    oldestId: 0,
                    newestId: last,
                    unlinked: false,
                    linkedAt: r.since
                ))
                adoptedChatIds.append(r.chatId)
                changed = true
            }
        }

        if !adoptedChatIds.isEmpty, let c = try? await ensureClient(), let dlgs = try? await c.getDialogs(selfId: user.id) {
            guard accountId == expectedAccount, isConnected else { return }
            let byChat = Dictionary(dlgs.map { ($0.chatId, $0) }, uniquingKeysWith: { first, _ in first })
            for cid in adoptedChatIds {
                if let idx = linked.firstIndex(where: { $0.chatId == cid }), let dlg = byChat[cid] {
                    linked[idx].accessHash = dlg.accessHash
                    linked[idx].peerType = dlg.peerType
                    linked[idx].peerId = dlg.peerId
                }
            }
        }

        guard accountId == expectedAccount, isConnected else { return }
        if changed { persist() }

        for item in linked where !item.unlinked && !remoteIds.contains(item.chatId) {
            guard accountId == expectedAccount, isConnected else { return }
            let since = item.linkedAt ?? Int64(Date().timeIntervalSince1970 * 1000)
            await model.api.upsertTelegramSyncedLink(
                chatId: item.chatId,
                peerId: item.peerId,
                vaultId: item.vaultId,
                name: item.name,
                mode: item.mode.rawValue,
                since: since
            )
        }
    }

    func resetAuthFlow() {
        stopQRLogin()
        if let lc = loginClient {
            loginClient = nil
            Task { await lc.close() }
        }
        state = .disconnected
    }

    // MARK: - Auth: QR Code

    func startQRLogin() {
        qrPollTask?.cancel()
        qrImage = nil
        if !hasSavedSession {
            state = .connecting
        } else if case .error = state {
            state = .disconnected
        }
        let targetAccount = accountId
        qrPollTask = Task {
            do {
                let c = try ensureLoginClient()
                try await c.connect()
                while !Task.isCancelled && self.accountId == targetAccount && self.loginClient === c {
                    let res = try await c.exportLoginToken()
                    guard !Task.isCancelled, self.accountId == targetAccount, self.loginClient === c else { return }
                    switch res.name {
                    case "auth.loginToken":
                        if let token = res.bytes("token") {
                            let b64 = token.base64EncodedString()
                                .replacingOccurrences(of: "+", with: "-")
                                .replacingOccurrences(of: "/", with: "_")
                                .replacingOccurrences(of: "=", with: "")
                            let url = "tg://login?token=\(b64)"
                            qrImage = Self.makeQRImage(url)
                        }
                        try await Task.sleep(for: .seconds(3))
                    case "auth.loginTokenMigrateTo":
                        if let dc = res.int("dc_id"), let token = res.bytes("token") {
                            let imported = try await c.importLoginToken(dc: Int(dc), token: token)
                            guard !Task.isCancelled, self.accountId == targetAccount, self.loginClient === c else { return }
                            if imported.name == "auth.loginTokenSuccess", let me = try await c.getSelf() {
                                guard !Task.isCancelled, self.accountId == targetAccount, self.loginClient === c else { return }
                                await finishAuth(user: me, from: c, source: .qr)
                                return
                            }
                        }
                    case "auth.loginTokenSuccess":
                        if let me = try await c.getSelf() {
                            guard !Task.isCancelled, self.accountId == targetAccount, self.loginClient === c else { return }
                            await finishAuth(user: me, from: c, source: .qr)
                            return
                        }
                    default:
                        try await Task.sleep(for: .seconds(3))
                    }
                }
            } catch let rpc as TelegramRpcError where rpc.rpcMessage == "SESSION_PASSWORD_NEEDED" {
                guard !Task.isCancelled, self.accountId == targetAccount, !self.isConnected else { return }
                state = .needs2FA
            } catch is CancellationError {
                return
            } catch {
                if !Task.isCancelled, self.accountId == targetAccount, !self.isConnected {
                    state = .error(error.localizedDescription)
                }
            }
        }
    }

    func stopQRLogin(forceCloseLogin: Bool = false) {
        qrPollTask?.cancel()
        qrPollTask = nil
        if forceCloseLogin || state != .needs2FA {
            if let lc = loginClient {
                loginClient = nil
                Task { await lc.close() }
            }
            if forceCloseLogin && state == .needs2FA {
                state = .disconnected
            }
        }
        if case .connecting = state, !hasSavedSession { state = .disconnected }
        if forceCloseLogin, hasSavedSession, !isConnected, state == .disconnected {
            ensureConnectedOnForeground()
        }
    }

    private static func makeQRImage(_ text: String) -> PlatformImage? {
        guard let filter = CIFilter(name: "CIQRCodeGenerator") else { return nil }
        filter.setValue(Data(text.utf8), forKey: "inputMessage")
        filter.setValue("M", forKey: "inputCorrectionLevel")
        guard let output = filter.outputImage else { return nil }
        let scaled = output.transformed(by: CGAffineTransform(scaleX: 8, y: 8))
        let ctx = CIContext()
        guard let cg = ctx.createCGImage(scaled, from: scaled.extent) else { return nil }
        #if os(macOS)
        return NSImage(cgImage: cg, size: NSSize(width: scaled.extent.width, height: scaled.extent.height))
        #else
        return UIImage(cgImage: cg)
        #endif
    }

    // MARK: - Auth: Phone + Code + 2FA

    func sendPhoneCode(phone: String) async throws -> String {
        let c = try ensureLoginClient()
        try await c.connect()
        let res = try await c.sendCode(phone: phone)
        guard let hash = res.str("phone_code_hash") else {
            throw TelegramLiveError.missingVerificationHash
        }
        return hash
    }

    func verifyPhoneCode(phone: String, phoneCodeHash: String, code: String) async throws {
        let targetAccount = accountId
        let c = try ensureLoginClient()
        do {
            _ = try await c.signIn(phone: phone, phoneCodeHash: phoneCodeHash, code: code)
            guard accountId == targetAccount, loginClient === c else { return }
            if let me = try await c.getSelf() {
                guard accountId == targetAccount, loginClient === c else { return }
                await finishAuth(user: me, from: c, source: .interactive)
            }
        } catch let rpc as TelegramRpcError where rpc.rpcMessage == "SESSION_PASSWORD_NEEDED" {
            guard accountId == targetAccount, loginClient === c else { return }
            state = .needs2FA
        }
    }

    func verifyPassword(_ password: String) async throws {
        let targetAccount = accountId
        let c = try ensureLoginClient()
        _ = try await c.checkPassword(password)
        guard accountId == targetAccount, loginClient === c else { return }
        if let me = try await c.getSelf() {
            guard accountId == targetAccount, loginClient === c else { return }
            await finishAuth(user: me, from: c, source: .interactive)
        }
    }

    func signOut() async {
        // Cancel background workers and clear local session immediately so offline logOut() can't block, resurrect, or hit another account.
        let targetAccount = accountId
        stopBackgroundTasks()
        clearLivePresence()
        let c = client
        client = nil
        clientSetupTask?.cancel()
        clientSetupTask = nil
        let oldLogin = loginClient
        loginClient = nil
        if let oldLogin { Task { await oldLogin.close() } }
        session = TelegramSessionState()
        reconnectBackoff = 5
        nullSelfStreak = 0
        resetWriteBackQueues()
        dialogs = []
        state = .disconnected
        boundModel?.stickers.resetTelegramCache(clearDisk: true)
        await persistNow()
        if let c { Task { await c.logOut() } }
        guard accountId == targetAccount else { return }
        boundModel?.say("Signed out of Telegram")
    }

    // MARK: - Dialogs & Linking

    func loadDialogs() async {
        guard let uid = connectedUserId else { return }
        loadingDialogs = true
        defer { loadingDialogs = false }
        do {
            let c = try await ensureClient()
            dialogs = try await c.getDialogs(selfId: uid)
        } catch is CancellationError {
            return
        } catch {
            boundModel?.say("Couldn't load Telegram chats: \(error.localizedDescription)")
        }
    }

    func linkChats(_ picks: [(chat: TelegramLiveChat, mode: TelegramSyncMode)], model: AppModel) async {
        guard !picks.isEmpty, let uid = connectedUserId else { return }
        let targetAccount = accountId
        let repoRef = model.repo
        self.boundModel = model
        var linkedVaultIds: [String] = []

        for (chat, mode) in picks {
            guard !Task.isCancelled, accountId == targetAccount, model.repo === repoRef else { return }
            let vaultId: String
            if let existing = model.vaults.first(where: { !$0.isWithheld && $0.chat?.telegram?.chat == chat.chatId }) {
                vaultId = existing.id
            } else {
                let meta = Vault.TelegramMeta(
                    chat: chat.chatId,
                    me: "user\(uid)",
                    saved: chat.type == "saved_messages" ? true : nil,
                    personal: (chat.type == "personal_chat" || chat.type == "bot_chat") ? true : nil
                )
                let changes = VaultChanges(name: chat.name, chat: .some(Vault.ChatSettings(telegram: meta)))
                guard let created = try? await repoRef.createVaultLocal(ownerId: model.accountId, changes: changes) else { continue }
                guard !Task.isCancelled, accountId == targetAccount, model.repo === repoRef else { return }
                vaultId = created.id
                await model.refresh()
                guard !Task.isCancelled, accountId == targetAccount, model.repo === repoRef else { return }
            }
            linkedVaultIds.append(vaultId)

            if let idx = linked.firstIndex(where: { $0.peerType == chat.peerType && $0.peerId == chat.peerId }) {
                if linked[idx].unlinked || linked[idx].vaultId != vaultId {
                    linked[idx].linkedAt = Int64(Date().timeIntervalSince1970 * 1000)
                }
                linked[idx].vaultId = vaultId
                linked[idx].accessHash = chat.accessHash
                linked[idx].name = chat.name
                linked[idx].mode = mode
                linked[idx].unlinked = false
                if mode == .all { linked[idx].complete = false }
            } else {
                linked.append(TelegramLinkedChat(
                    chatId: chat.chatId,
                    vaultId: vaultId,
                    peerType: chat.peerType,
                    peerId: chat.peerId,
                    accessHash: chat.accessHash,
                    name: chat.name,
                    mode: mode,
                    complete: false,
                    oldestId: 0,
                    newestId: 0,
                    unlinked: false,
                    linkedAt: Int64(Date().timeIntervalSince1970 * 1000)
                ))
            }
        }

        if !linkedVaultIds.isEmpty {
            let updatedFolders = ChatFolder.withTelegramFolder(model.chatFolders, adding: linkedVaultIds)
            if updatedFolders != model.chatFolders {
                model.saveChatFolders(updatedFolders)
            }
        }
        persist()
        for (chat, mode) in picks {
            if let item = linked.first(where: { $0.chatId == chat.chatId }) {
                let since = item.linkedAt ?? Int64(Date().timeIntervalSince1970 * 1000)
                let api = model.api
                Task { await api.upsertTelegramSyncedLink(chatId: item.chatId, peerId: item.peerId, vaultId: item.vaultId, name: item.name, mode: mode.rawValue, since: since) }
            }
        }
        model.sync?.schedule(after: 0)
        rebuildPendingComingQueues()
        startBackgroundSyncForLinked()
        if !linkedVaultIds.isEmpty { model.trackEvent("telegram_linked") }
        model.say("Linked \(picks.count) Telegram \(picks.count == 1 ? "chat" : "chats")")
    }

    func unlink(chatId: String) {
        for idx in linked.indices where linked[idx].chatId == chatId {
            let key = linked[idx].id
            linked[idx].unlinked = true
            backfillTasks[key]?.cancel()
            backfillTasks.removeValue(forKey: key)
            comingQueues.removeValue(forKey: linked[idx].chatId)
            comingIdSets.removeValue(forKey: linked[idx].chatId)
            failedRetryAfter.removeValue(forKey: linked[idx].chatId)
        }
        pendingDeletes = pendingDeletes.filter { $0.value.chatId != chatId }
        justSentSecondaryIds.removeValue(forKey: chatId)
        persist()
        if let api = boundModel?.api {
            Task { await api.deleteTelegramSyncedLink(chatId: chatId) }
        }
    }

    func unlinkVault(_ vaultId: String) {
        let removedChatIds = linked.filter { $0.vaultId == vaultId }.map(\.chatId)
        for item in linked where item.vaultId == vaultId {
            backfillTasks[item.id]?.cancel()
            backfillTasks.removeValue(forKey: item.id)
            comingQueues.removeValue(forKey: item.chatId)
            comingIdSets.removeValue(forKey: item.chatId)
            failedRetryAfter.removeValue(forKey: item.chatId)
            justSentSecondaryIds.removeValue(forKey: item.chatId)
        }
        pendingDeletes = pendingDeletes.filter { $0.value.vaultId != vaultId }
        linked.removeAll { $0.vaultId == vaultId }
        persist()
        if let api = boundModel?.api, !removedChatIds.isEmpty {
            Task {
                for cid in removedChatIds { await api.deleteTelegramSyncedLink(chatId: cid) }
            }
        }
    }

    func linkAgain(chatId: String, mode: TelegramSyncMode) {
        guard let idx = linked.firstIndex(where: { $0.chatId == chatId }) else { return }
        if linked[idx].unlinked { linked[idx].linkedAt = Int64(Date().timeIntervalSince1970 * 1000) }
        linked[idx].unlinked = false
        linked[idx].mode = mode
        if mode == .all { linked[idx].complete = false }
        let item = linked[idx]
        persist()
        if let api = boundModel?.api {
            let since = item.linkedAt ?? Int64(Date().timeIntervalSince1970 * 1000)
            Task { await api.upsertTelegramSyncedLink(chatId: item.chatId, peerId: item.peerId, vaultId: item.vaultId, name: item.name, mode: mode.rawValue, since: since) }
        }
        rebuildPendingComingQueues()
        startBackgroundSyncForLinked()
    }

    func setMode(chatId: String, mode: TelegramSyncMode) {
        guard let idx = linked.firstIndex(where: { $0.chatId == chatId }) else { return }
        linked[idx].mode = mode
        let item = linked[idx]
        let key = item.id
        if mode == .all && !item.unlinked {
            linked[idx].complete = false
            startBackfill(for: linked[idx])
        } else {
            backfillTasks[key]?.cancel()
            backfillTasks.removeValue(forKey: key)
        }
        persist()
        if let api = boundModel?.api, !item.unlinked {
            let since = item.linkedAt ?? Int64(Date().timeIntervalSince1970 * 1000)
            Task { await api.upsertTelegramSyncedLink(chatId: item.chatId, peerId: item.peerId, vaultId: item.vaultId, name: item.name, mode: mode.rawValue, since: since) }
        }
    }

    // MARK: - History Sync ("Everything" & "As I scroll")

    private func startBackgroundSyncForLinked() {
        guard isConnected else { return }
        for item in linked where !item.unlinked {
            startBackfill(for: item)
        }
    }

    private func startBackfill(for item: TelegramLinkedChat) {
        let taskKey = item.id
        backfillTasks[taskKey]?.cancel()
        let prevNewest = item.newestId
        backfillTasks[taskKey] = Task { [weak self] in
            guard let self else { return }
            self.syncingChatIds.insert(item.chatId)
            defer { self.syncingChatIds.remove(item.chatId) }

            // Catch up to prevNewest before advancing newestId, so an interrupted run fetches the same gap again.
            var cursor: Int32 = 0
            var seenNewest: Int32 = 0
            for _ in 0..<20 {
                if Task.isCancelled { return }
                guard let page = await self.fetchPage(peerType: item.peerType, peerId: item.peerId, offsetId: cursor, limit: 50) else {
                    return // Transient error: do not mark complete
                }
                if let maxId = page.maxId, maxId > seenNewest { seenNewest = maxId }
                if page.count < 50 {
                    if prevNewest == 0, let idx = self.linked.firstIndex(where: { $0.id == taskKey }) {
                        self.linked[idx].complete = true
                        self.persist()
                    }
                    break
                }
                guard let minId = page.minId, prevNewest > 0, minId > prevNewest else { break }
                cursor = minId
                try? await Task.sleep(for: .milliseconds(250))
            }
            if Task.isCancelled { return }
            if let idx = self.linked.firstIndex(where: { $0.id == taskKey }), seenNewest > self.linked[idx].newestId {
                self.linked[idx].newestId = seenNewest
                self.persist()
            }

            while !Task.isCancelled {
                guard let current = self.linkedChat(peerType: item.peerType, peerId: item.peerId),
                      !current.unlinked,
                      current.mode == .all,
                      !current.complete,
                      current.oldestId > 0 else { break }
                guard let page = await self.fetchPage(peerType: item.peerType, peerId: item.peerId, offsetId: current.oldestId, limit: 50) else {
                    break // Transient error: retry next time
                }
                if page.count < 50 {
                    if let idx = self.linked.firstIndex(where: { $0.id == taskKey }) {
                        self.linked[idx].complete = true
                        self.persist()
                    }
                    break
                }
                try? await Task.sleep(for: .milliseconds(350))
            }
        }
    }

    func loadEarlierIfNeeded(vaultId: String) {
        guard isConnected,
              let item = linkedChat(forVault: vaultId),
              !item.unlinked,
              !item.complete,
              item.oldestId > 0,
              !loadingEarlierVaultIds.contains(vaultId) else { return }
        let targetAccount = accountId
        loadingEarlierVaultIds.insert(vaultId)
        earlierTasks[vaultId]?.cancel()
        earlierTasks[vaultId] = Task { [weak self] in
            defer {
                if let self, self.accountId == targetAccount {
                    self.loadingEarlierVaultIds.remove(vaultId)
                    self.earlierTasks.removeValue(forKey: vaultId)
                }
            }
            guard let self,
                  let page = await self.fetchPage(peerType: item.peerType, peerId: item.peerId, offsetId: item.oldestId, limit: 50) else {
                return // Transient error: leave complete = false
            }
            guard !Task.isCancelled, self.accountId == targetAccount else { return }
            if page.count < 50, let idx = self.linked.firstIndex(where: { $0.id == item.id }) {
                self.linked[idx].complete = true
                self.persist()
            }
        }
    }

    /// Advances `oldestId` on each page, but leaves `newestId` to callers that know no gap remains above it.
    private func fetchPage(peerType: TelegramPeerType, peerId: Int64, offsetId: Int32, limit: Int32) async -> (count: Int, minId: Int32?, maxId: Int32?)? {
        guard let item = linkedChat(peerType: peerType, peerId: peerId), !item.unlinked, let model = boundModel else { return nil }
        let targetAccount = accountId
        let repoRef = model.repo
        do {
            let c = try await ensureClient()
            guard !Task.isCancelled, accountId == targetAccount, model.repo === repoRef else { return nil }
            let (tlMsgs, names) = try await c.getHistory(
                peerType: item.peerType, peerId: item.peerId, accessHash: item.accessHash,
                offsetId: offsetId, limit: limit
            )
            guard !Task.isCancelled, accountId == targetAccount, model.repo === repoRef else { return nil }
            if tlMsgs.isEmpty { return (0, nil, nil) }
            let ids = tlMsgs.compactMap { $0.int("id") }
            if let minId = ids.min(),
               let idx = linked.firstIndex(where: { $0.id == item.id }),
               linked[idx].oldestId == 0 || minId < linked[idx].oldestId {
                linked[idx].oldestId = minId
                persist()
            }
            await ingest(tlMessages: tlMsgs, names: names, item: item, model: model)
            guard !Task.isCancelled, accountId == targetAccount else { return nil }
            return (tlMsgs.count, ids.min(), ids.max())
        } catch {
            return nil
        }
    }

    /// Advances `newestId` only if the page reaches the stored `newestId` (or covers the whole chat), avoiding gaps.
    private func fetchLatest(_ item: TelegramLinkedChat) async {
        let limit: Int32 = 10
        guard let page = await fetchPage(peerType: item.peerType, peerId: item.peerId, offsetId: 0, limit: limit),
              let minId = page.minId, let maxId = page.maxId,
              let idx = linked.firstIndex(where: { $0.id == item.id }) else { return }
        let stored = linked[idx].newestId
        let reachesStored = (stored > 0 && minId <= stored) || page.count < Int(limit)
        if reachesStored, maxId > stored {
            linked[idx].newestId = maxId
            persist()
        }
    }

    // MARK: - Card Lookup & Ingesting TL Messages

    private func existingCardIds(vaultId: String, chatId: String, model: AppModel) -> [Int64: String] {
        var map: [Int64: String] = [:]
        for c in model.index.live where c.vaultId == vaultId {
            if let tg = c.telegram, tg.chat == chatId, map[tg.id] == nil {
                map[tg.id] = c.id
            }
        }
        return map
    }

    private func finishWriteBackKeys(_ keys: [String]) {
        for k in keys { writeBackInFlight.remove(k) }
        if writeBackInFlight.isEmpty && !writeBackWaiters.isEmpty {
            let waiters = writeBackWaiters
            writeBackWaiters.removeAll()
            for cont in waiters { cont.resume() }
        }
    }

    private func awaitWriteBackSettled() async {
        while !writeBackInFlight.isEmpty {
            await withCheckedContinuation { cont in
                writeBackWaiters.append(cont)
            }
        }
    }

    private static func normalizeEchoText(_ text: String) -> String {
        text.split(whereSeparator: { $0.isWhitespace || $0.isNewline }).joined(separator: " ")
    }

    /// Matches an outgoing Telegram echo against a recently written local entry whose `telegram.id` hasn't synced yet
    /// (e.g. written on another device or echoed before the RPC reply returned), stamping `telegram` on that entry so
    /// a duplicate card isn't created.
    private func claimUnsentCard(
        vaultId: String,
        chatId: String,
        msg: TelegramImport.Message,
        model: AppModel
    ) async -> String? {
        guard msg.author.id == model.accountId else { return nil }
        let trimmed = Self.normalizeEchoText(Doc.plainText(["type": "doc", "content": .array(msg.content)]))
        guard !trimmed.isEmpty else { return nil }
        var best: Card?
        var bestDiff = Int64.max
        for c in model.index.live {
            guard c.vaultId == vaultId, !c.deleted, c.isEntry, !c.isService, !c.template, c.telegram == nil else { continue }
            guard c.author?.id == model.accountId || c.author == nil else { continue }
            let diff = abs(c.createdAt - msg.at)
            guard diff <= 5 * 60_000, diff < bestDiff else { continue }
            let words = TelegramToText.fromCard(c)
            guard Self.normalizeEchoText(words.text) == trimmed else { continue }
            best = c
            bestDiff = diff
        }
        guard let match = best else { return nil }
        justSentCards["\(vaultId):\(chatId):\(msg.id)"] = match.id
        lastSentEditHash[match.id] = TelegramToText.textKey(TelegramToText.fromCard(match))
        _ = try? await model.repo.update(match.id, auto: true) { c in
            if c.telegram == nil {
                c.telegram = TelegramSource(chat: chatId, id: msg.id)
            }
        }
        await model.caughtUp()
        model.sync?.schedule(after: 0)
        return match.id
    }

    private func findExistingCardId(vaultId: String, chatId: String, msgId: Int64, model: AppModel) -> String? {
        if let sent = justSentCards["\(vaultId):\(chatId):\(msgId)"] { return sent }
        let deterministic = TelegramImport.cardId(vaultId: vaultId, chatId: chatId, messageId: msgId)
        if model.index.byId[deterministic] != nil { return deterministic }
        return model.index.live.first { c in
            guard c.vaultId == vaultId, let tg = c.telegram else { return false }
            return tg.chat == chatId && tg.id == msgId
        }?.id
    }

    private func ingest(
        tlMessages: [TlObject],
        names: TelegramLiveMapper.PeerNames,
        item: TelegramLinkedChat,
        model: AppModel
    ) async {
        let targetAccount = accountId
        let repoRef = model.repo
        await awaitWriteBackSettled()
        guard !Task.isCancelled, accountId == targetAccount, model.repo === repoRef else { return }
        guard let selfUid = connectedUserId else { return }
        let accountAuthor = model.account.map { CardAuthor(id: $0.id, name: $0.name, picture: $0.picture) }
            ?? CardAuthor(id: model.accountId, name: "You")
        let meStr = "user\(selfUid)"

        var rawList: [[String: JSONValue]] = []
        var refsByMsgId: [Int64: LiveMediaRef] = [:]
        for tl in tlMessages {
            if let mapped = TelegramLiveMapper.mapMessage(
                tl, chatId: item.chatId, peerType: item.peerType, peerId: item.peerId, names: names, selfId: selfUid
            ) {
                rawList.append(mapped.raw)
                if let ref = mapped.mediaRef, let mid = mapped.raw["id"]?.intValue {
                    refsByMsgId[mid] = ref
                }
            }
        }
        guard !rawList.isEmpty else { return }

        let tempChat = TelegramImport.Chat(id: item.chatId, name: item.name, type: "personal_chat", messages: rawList)
        let parsed = TelegramImport.messages(from: tempChat, me: meStr, account: accountAuthor)
        var addedAny = false
        var newComingIds: [Int64] = []
        var knownCache: [Int64: String]? = nil
        func resolveExisting(_ msgId: Int64) -> String? {
            if let sent = justSentCards["\(item.vaultId):\(item.chatId):\(msgId)"] { return sent }
            let deterministic = TelegramImport.cardId(vaultId: item.vaultId, chatId: item.chatId, messageId: msgId)
            if model.index.byId[deterministic] != nil { return deterministic }
            if knownCache == nil {
                knownCache = existingCardIds(vaultId: item.vaultId, chatId: item.chatId, model: model)
            }
            return knownCache?[msgId]
        }

        for msg in parsed {
            guard !Task.isCancelled, accountId == targetAccount, model.repo === repoRef else { return }
            if justSentSecondaryIds[item.chatId]?.contains(msg.id) == true { continue }
            let cardId = TelegramImport.cardId(vaultId: item.vaultId, chatId: item.chatId, messageId: msg.id)
            if (try? await repoRef.isKept(cardId)) == true { continue }
            guard !Task.isCancelled, accountId == targetAccount, model.repo === repoRef else { return }
            // Also skip if already present under a local UUID (e.g. written locally via syncLocalSend).
            if resolveExisting(msg.id) != nil { continue }
            if let claimed = await claimUnsentCard(vaultId: item.vaultId, chatId: item.chatId, msg: msg, model: model) {
                guard !Task.isCancelled, accountId == targetAccount, model.repo === repoRef else { return }
                knownCache?[msg.id] = claimed
                continue
            }
            guard !Task.isCancelled, accountId == targetAccount, model.repo === repoRef else { return }

            var blocks: [JSONValue] = []
            var coming: TelegramComing? = nil
            if let med = msg.media, let ref = refsByMsgId[msg.id] {
                let key = TelegramFileOrder.fileKey(chatId: item.chatId, msgId: msg.id)
                mediaRefsByKey[key] = ref
                coming = TelegramComing(
                    kind: med.kind.rawValue,
                    look: med.look?.rawValue,
                    width: med.width,
                    height: med.height,
                    thumb: med.thumb
                )
                blocks.append([
                    "type": "paragraph",
                    "content": [["type": "text", "text": .string("📎 \(med.name) (in Telegram)")]],
                ])
                newComingIds.append(msg.id)
            }
            blocks.append(contentsOf: msg.content)
            if blocks.isEmpty { continue }

            let reply: CardReply? = msg.replyTo.map { replyId in
                let targetId = resolveExisting(replyId)
                    ?? TelegramImport.cardId(vaultId: item.vaultId, chatId: item.chatId, messageId: replyId)
                return CardReply(id: targetId)
            }
            let extra = msg.cardExtra(chatId: item.chatId, coming: coming, replyTo: reply)

            if (try? await repoRef.createNote(
                id: cardId, title: "",
                content: ["type": "doc", "content": .array(blocks)],
                vaultId: item.vaultId, createdAt: msg.at, extra: extra, group: nil, undoable: false
            )) != nil {
                guard !Task.isCancelled, accountId == targetAccount, model.repo === repoRef else { return }
                addedAny = true
                knownCache?[msg.id] = cardId
            }
        }

        guard !Task.isCancelled, accountId == targetAccount, model.repo === repoRef else { return }
        // Wait for the coalesced refresh BEFORE waking download workers so cards are visible in model.index.byId.
        if addedAny {
            await model.caughtUp()
            guard !Task.isCancelled, accountId == targetAccount, model.repo === repoRef else { return }
            model.sync?.schedule(after: 1.5)
        }

        if !newComingIds.isEmpty {
            enqueueComingIds(newComingIds, chatId: item.chatId)
        }
    }

    private static func mergeDescending(_ a: [Int64], _ b: [Int64]) -> [Int64] {
        var out: [Int64] = []
        out.reserveCapacity(a.count + b.count)
        var i = 0, j = 0
        while i < a.count && j < b.count {
            if a[i] > b[j] {
                out.append(a[i]); i += 1
            } else {
                out.append(b[j]); j += 1
            }
        }
        if i < a.count { out.append(contentsOf: a[i...]) }
        if j < b.count { out.append(contentsOf: b[j...]) }
        return out
    }

    private func enqueueComingIds(_ ids: [Int64], chatId: String) {
        guard !ids.isEmpty else { return }
        var idSet = comingIdSets[chatId] ?? []
        var fresh: [Int64] = []
        for id in ids where idSet.insert(id).inserted {
            fresh.append(id)
        }
        guard !fresh.isEmpty else {
            ensureDownloadWorkers()
            return
        }
        comingIdSets[chatId] = idSet
        var queue = comingQueues[chatId] ?? []
        if queue.isEmpty {
            fresh.sort(by: >)
            queue = fresh
        } else if fresh.count == 1 {
            let target = fresh[0]
            var lo = 0, hi = queue.count
            while lo < hi {
                let mid = (lo + hi) >> 1
                if queue[mid] > target { lo = mid + 1 } else { hi = mid }
            }
            queue.insert(target, at: lo)
        } else {
            fresh.sort(by: >)
            if let last = queue.last, let firstFresh = fresh.first, firstFresh < last {
                queue.append(contentsOf: fresh)
            } else {
                queue = Self.mergeDescending(queue, fresh)
            }
        }
        comingQueues[chatId] = queue
        ensureDownloadWorkers()
    }

    private func removeComingId(_ msgId: Int64, chatId: String) {
        comingIdSets.editDroppingEmpty(at: chatId) { $0.remove(msgId) }
        if var queue = comingQueues[chatId] {
            var lo = 0, hi = queue.count
            while lo < hi {
                let mid = (lo + hi) >> 1
                let v = queue[mid]
                if v == msgId {
                    queue.remove(at: mid)
                    break
                } else if v > msgId {
                    lo = mid + 1
                } else {
                    hi = mid
                }
            }
            if queue.isEmpty { comingQueues.removeValue(forKey: chatId) } else { comingQueues[chatId] = queue }
        }
    }

    private func rebuildPendingComingQueues() {
        guard let model = boundModel else { return }
        for item in linked where !item.unlinked {
            let pendingIds: [Int64] = model.index.live.compactMap { c in
                guard c.vaultId == item.vaultId, let tg = c.telegram, tg.coming != nil else { return nil }
                return tg.id
            }
            if !pendingIds.isEmpty {
                enqueueComingIds(pendingIds, chatId: item.chatId)
            }
        }
    }

    // MARK: - 4-Way On-Screen-First Media Downloader

    func reportOnScreen(chatId: String, msgId: Int64) {
        let now = Int64(Date().timeIntervalSince1970 * 1000)
        var ids = (screenWant?.chatId == chatId ? screenWant?.ids : nil) ?? []
        ids.removeAll { $0 == msgId }
        ids.insert(msgId, at: 0)
        if ids.count > 24 { ids = Array(ids.prefix(24)) }
        screenWant = TelegramFileOrder.Want(chatId: chatId, ids: ids, at: now)
        if let item = linkedChat(forChatId: chatId), !item.unlinked {
            failedRetryAfter.editDroppingEmpty(at: chatId) { $0.removeValue(forKey: msgId) }
            enqueueComingIds([msgId], chatId: item.chatId)
        } else {
            ensureDownloadWorkers()
        }
    }

    private func ensureDownloadWorkers() {
        guard isConnected, !comingQueues.isEmpty else { return }
        while downloadWorkers.count < TelegramFileOrder.downloadsAtOnce {
            let wid = UUID()
            let worker = Task<Void, Never> { [weak self] in
                await self?.downloadLoop(workerId: wid)
            }
            downloadWorkers[wid] = worker
        }
    }

    private func downloadLoop(workerId: UUID) async {
        defer {
            downloadWorkers.removeValue(forKey: workerId)
            if downloadWorkers.isEmpty && !Task.isCancelled && isConnected && !comingQueues.isEmpty {
                scheduleDownloadRetry()
            }
        }
        while !Task.isCancelled && isConnected {
            if !isUploadLeader {
                try? await Task.sleep(for: .seconds(Int(Self.leaderWaitSeconds)))
                continue
            }
            let nowDate = Date()
            let now = Int64(nowDate.timeIntervalSince1970 * 1000)
            var unavailable = busyFiles
            for (chatId, retries) in failedRetryAfter {
                for (mid, until) in retries where until > nowDate {
                    unavailable[chatId, default: []].insert(mid)
                }
            }
            guard let pick = TelegramFileOrder.nextFiles(
                coming: comingQueues,
                want: screenWant,
                now: now,
                busyByChat: unavailable,
                pendingByChat: comingIdSets
            ), let msgId = pick.ids.first else {
                break
            }
            busyFiles[pick.chatId, default: []].insert(msgId)
            let outcome = await downloadComingMedia(chatId: pick.chatId, msgId: msgId)
            busyFiles.editDroppingEmpty(at: pick.chatId) { $0.remove(msgId) }
            switch outcome {
            case .completed:
                failedRetryAfter.editDroppingEmpty(at: pick.chatId) { $0.removeValue(forKey: msgId) }
                removeComingId(msgId, chatId: pick.chatId)
            case .retryLater:
                if !Task.isCancelled {
                    failedRetryAfter[pick.chatId, default: [:]][msgId] = Date().addingTimeInterval(30)
                }
            }
        }
    }

    private func scheduleDownloadRetry() {
        let now = Date()
        var earliest: Date?
        for (chatId, retries) in failedRetryAfter {
            guard let pending = comingIdSets[chatId], !pending.isEmpty else { continue }
            for (mid, until) in retries where pending.contains(mid) {
                if earliest == nil || until < earliest! { earliest = until }
            }
        }
        guard let nextRetry = earliest else { return }
        downloadRetryTask?.cancel()
        let targetAccount = accountId
        let delaySeconds = max(1, Int(ceil(nextRetry.timeIntervalSince(now))))
        downloadRetryTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(delaySeconds))
            guard !Task.isCancelled, let self, self.accountId == targetAccount, self.isConnected else { return }
            self.downloadRetryTask = nil
            self.ensureDownloadWorkers()
        }
    }

    private enum MediaDownloadOutcome {
        case completed
        case retryLater
    }

    private enum FetchedComingMedia {
        case ready(bytes: Data, fileName: String)
        case noLongerPresent
        case retryLater
    }

    private func downloadComingMedia(chatId: String, msgId: Int64) async -> MediaDownloadOutcome {
        let targetAccount = accountId
        guard let model = boundModel, let item = linkedChat(forChatId: chatId), !item.unlinked else {
            return .completed
        }
        let repoRef = model.repo
        let cardId = findExistingCardId(vaultId: item.vaultId, chatId: chatId, msgId: msgId, model: model)
            ?? TelegramImport.cardId(vaultId: item.vaultId, chatId: chatId, messageId: msgId)
        guard let coming = await loadPendingComing(cardId: cardId, model: model) else {
            return .completed
        }
        guard !Task.isCancelled, accountId == targetAccount, model.repo === repoRef else {
            return .retryLater
        }
        guard let mid = Int32(exactly: msgId) else {
            return .completed
        }
        let key = TelegramFileOrder.fileKey(chatId: chatId, msgId: msgId)

        do {
            let fetched = try await fetchComingMediaBytes(key: key, item: item, msgId: mid)
            guard !Task.isCancelled, accountId == targetAccount, model.repo === repoRef else {
                return .retryLater
            }
            switch fetched {
            case .noLongerPresent:
                return .completed
            case .retryLater:
                return .retryLater
            case .ready(let bytes, let fileName):
                let attId = TelegramImport.attachmentId(vaultId: item.vaultId, chatId: chatId, messageId: msgId)
                let stored = try await storeComingAttachment(
                    bytes: bytes, fileName: fileName, coming: coming, vaultId: item.vaultId, attachmentId: attId, model: model
                )
                guard !Task.isCancelled, accountId == targetAccount, model.repo === repoRef else {
                    return .retryLater
                }
                try await applyDownloadedMedia(cardId: cardId, node: stored.node, mediaKind: stored.mediaKind, model: model)
                mediaRefsByKey.removeValue(forKey: key)
                return .completed
            }
        } catch {
            return .retryLater
        }
    }

    private func loadPendingComing(cardId: String, model: AppModel) async -> TelegramComing? {
        let card: Card?
        if let cached = model.index.byId[cardId] {
            card = cached
        } else {
            card = try? await model.repo.card(cardId)
        }
        return card?.telegram?.coming
    }

    private func fetchComingMediaBytes(
        key: String,
        item: TelegramLinkedChat,
        msgId: Int32
    ) async throws -> FetchedComingMedia {
        let c = try await ensureClient()
        var ref = mediaRefsByKey[key]
        if ref == nil {
            ref = try await refreshMediaRef(client: c, item: item, msgId: msgId)
            if let ref { mediaRefsByKey[key] = ref }
        }
        guard let activeRef = ref else { return .noLongerPresent }

        let bytes: Data
        do {
            bytes = try await c.downloadFile(dcId: activeRef.dcId, location: activeRef.location, expectedSize: activeRef.size)
        } catch let rpc as TelegramRpcError where rpc.rpcMessage.contains("FILE_REFERENCE") {
            guard let fresh = try await refreshMediaRef(client: c, item: item, msgId: msgId) else {
                return .retryLater
            }
            mediaRefsByKey[key] = fresh
            bytes = try await c.downloadFile(dcId: fresh.dcId, location: fresh.location, expectedSize: fresh.size)
        }

        let fileName = activeRef.path.split(separator: "/").last.map(String.init) ?? "file"
        return .ready(bytes: bytes, fileName: fileName)
    }

    private func storeComingAttachment(
        bytes: Data,
        fileName: String,
        coming: TelegramComing,
        vaultId: String,
        attachmentId: String,
        model: AppModel
    ) async throws -> (node: JSONValue, mediaKind: String) {
        let mime = TelegramImport.mimeOf(fileName)
        var node: JSONValue
        let mediaKind: String
        switch coming.kind {
        case "photo":
            do {
                node = try await Attachments.shared.addPhoto(bytes, vaultId: vaultId, model: model, id: attachmentId, fileName: fileName, keepOriginal: false)
                mediaKind = "photo"
            } catch Attachments.AddError.notAPicture {
                // Animated (.tgs) and video stickers aren't pictures: keep them as files, like the export import
                // does, instead of failing (and downloading again) every time.
                let fileMime = StickerFile.readLottieJSON(bytes) != nil ? StickerFile.animationMime : mime
                node = try await Attachments.shared.addFile(bytes, name: fileName, mime: fileMime, vaultId: vaultId, model: model, id: attachmentId)
                mediaKind = "file"
            }
        case "video":
            node = try await Attachments.shared.addVideo(bytes, name: fileName, mime: mime, vaultId: vaultId, model: model, id: attachmentId)
            mediaKind = "video"
        case "voice":
            node = try await Attachments.shared.addFile(bytes, name: fileName, mime: mime, vaultId: vaultId, model: model, extra: ["voice": .bool(true)], id: attachmentId)
            mediaKind = "audio"
        case "audio":
            node = try await Attachments.shared.addFile(bytes, name: fileName, mime: mime, vaultId: vaultId, model: model, id: attachmentId)
            mediaKind = "audio"
        default:
            node = try await Attachments.shared.addFile(bytes, name: fileName, mime: mime, vaultId: vaultId, model: model, id: attachmentId)
            mediaKind = "file"
        }
        if let look = coming.look {
            var attrs = node["attrs"]?.objectValue ?? [:]
            attrs["look"] = .string(look)
            node["attrs"] = .object(attrs)
        }
        return (node, mediaKind)
    }

    private func applyDownloadedMedia(
        cardId: String,
        node: JSONValue,
        mediaKind: String,
        model: AppModel
    ) async throws {
        _ = try await model.repo.update(cardId, auto: true) { card in
            var blocks = card.content["content"]?.arrayValue ?? []
            blocks.removeAll { block in
                block["type"]?.stringValue == "paragraph" &&
                Doc.plainText(["type": "doc", "content": [block]]).wholeMatch(of: TelegramToText.standInPattern) != nil
            }
            blocks.insert(node, at: 0)
            card.content = ["type": "doc", "content": .array(blocks)]
            card.media = mediaKind
            if var src = card.telegram {
                src.coming = nil
                card.telegram = src
            }
        }
        await model.caughtUp()
        model.sync?.schedule(after: 1.5)
    }

    private func refreshMediaRef(client: TelegramMtProtoClient, item: TelegramLinkedChat, msgId: Int32) async throws -> LiveMediaRef? {
        let (msgs, names) = try await client.getMessages(
            peerType: item.peerType, peerId: item.peerId, accessHash: item.accessHash, ids: [msgId]
        )
        guard let tl = msgs.first(where: { $0.int("id") == msgId }) else { return nil }
        return TelegramLiveMapper.mapMessage(
            tl, chatId: item.chatId, peerType: item.peerType, peerId: item.peerId, names: names, selfId: connectedUserId
        )?.mediaRef
    }

    // MARK: - Live Incoming Updates

    private func enqueueIncomingUpdate(_ update: TlObject, expectedAccount: String) {
        guard accountId == expectedAccount, client != nil else { return }
        if updateContinuation == nil {
            let (stream, continuation) = AsyncStream.makeStream(of: TlObject.self)
            updateContinuation = continuation
            updateTask = Task { [weak self] in
                for await item in stream {
                    guard !Task.isCancelled, let self, self.accountId == expectedAccount else { break }
                    await self.handleIncomingUpdate(item)
                }
            }
        }
        updateContinuation?.yield(update)
    }

    private func handleIncomingUpdate(_ tl: TlObject) async {
        let targetAccount = accountId
        guard let model = boundModel else { return }
        let repoRef = model.repo
        switch tl.name {
        case "updates", "updatesCombined":
            let names = TelegramMtProtoClient.extractNames(from: tl)
            for u in tl.objects("updates") {
                guard !Task.isCancelled, accountId == targetAccount, model.repo === repoRef else { return }
                await processSingleUpdate(u, names: names, model: model)
            }
        case "updateShort":
            if let u = tl.obj("update") {
                guard !Task.isCancelled, accountId == targetAccount, model.repo === repoRef else { return }
                await processSingleUpdate(u, names: TelegramLiveMapper.PeerNames(), model: model)
            }
        case "updateShortMessage":
            guard let uid = tl.long("user_id"), let item = linkedChat(peerType: .user, peerId: uid), !item.unlinked else { return }
            await fetchLatest(item)
        case "updateShortChatMessage":
            guard let cid = tl.long("chat_id"), let item = linkedChat(peerType: .chat, peerId: cid), !item.unlinked else { return }
            await fetchLatest(item)
        default:
            break
        }
    }

    private func processSingleUpdate(_ u: TlObject, names: TelegramLiveMapper.PeerNames, model: AppModel) async {
        switch u.name {
        case "updateNewMessage", "updateNewChannelMessage":
            guard let msg = u.obj("message"), let peer = msg.obj("peer_id"),
                  let (pType, pId) = Self.peerKey(from: peer),
                  let item = linkedChat(peerType: pType, peerId: pId), !item.unlinked else { return }
            await ingest(tlMessages: [msg], names: names, item: item, model: model)
        case "updateEditMessage", "updateEditChannelMessage":
            guard let msg = u.obj("message"), let peer = msg.obj("peer_id"),
                  let (pType, pId) = Self.peerKey(from: peer),
                  let item = linkedChat(peerType: pType, peerId: pId), !item.unlinked,
                  let msgId = msg.int("id").map(Int64.init),
                  let mapped = TelegramLiveMapper.mapMessage(msg, chatId: item.chatId, peerType: item.peerType, peerId: item.peerId, names: names, selfId: connectedUserId),
                  let cardId = findExistingCardId(vaultId: item.vaultId, chatId: item.chatId, msgId: msgId, model: model) else { return }
            let newBlocks = TelegramImport.textBlocks(text: mapped.raw["text"], entities: mapped.raw["text_entities"])
            let editAt = msg.int("edit_date").map { Int64($0) * 1000 }
            let updated = try? await model.repo.update(cardId, auto: true) { card in
                let existing = card.content["content"]?.arrayValue ?? []
                let preservedMedia = existing.filter { block in
                    let t = block["type"]?.stringValue ?? ""
                    if t == "photo" || t == "image" || t == "file" || t == "video" || t == "audio" { return true }
                    if t == "paragraph", card.telegram?.coming != nil,
                       Doc.plainText(["type": "doc", "content": [block]]).wholeMatch(of: TelegramToText.standInPattern) != nil {
                        return true
                    }
                    return false
                }
                let combined = preservedMedia + newBlocks
                if !combined.isEmpty {
                    card.content = ["type": "doc", "content": .array(combined)]
                }
                if let editAt { card.editedAt = editAt }
            }
            lastSentEditHash.removeValue(forKey: cardId)
            if updated != nil { await model.caughtUp() }
        case "updateMessageReactions":
            guard let peer = u.obj("peer"),
                  let (pType, pId) = Self.peerKey(from: peer),
                  let item = linkedChat(peerType: pType, peerId: pId), !item.unlinked,
                  let msgId = u.int("msg_id").map(Int64.init),
                  let reactionsObj = u.obj("reactions"),
                  let cardId = findExistingCardId(vaultId: item.vaultId, chatId: item.chatId, msgId: msgId, model: model) else { return }
            let updatedReactions = TelegramLiveMapper.mapCardReactions(
                reactionsObj, selfId: connectedUserId, accountId: model.accountId
            )
            let updated = try? await model.repo.update(cardId, auto: true) { card in
                card.setReactions(updatedReactions)
            }
            if updated != nil { await model.caughtUp() }
        case "updateDeleteMessages":
            let ids = u.list("messages").compactMap(\.intValue).map(Int64.init)
            // Non-channel messages share the account's global message ID space; never touch channels/supergroups here.
            let targets = linked.filter { !$0.unlinked && $0.peerType != .channel }
            await deleteMessages(ids, in: targets, model: model)
        case "updateDeleteChannelMessages":
            let ids = u.list("messages").compactMap(\.intValue).map(Int64.init)
            guard let channelId = u.long("channel_id") else { return }
            let targets = linked.filter { !$0.unlinked && $0.peerType == .channel && $0.peerId == channelId }
            await deleteMessages(ids, in: targets, model: model)
        case "updateReadHistoryOutbox":
            guard let peer = u.obj("peer"),
                  let (pType, pId) = Self.peerKey(from: peer),
                  let item = linkedChat(peerType: pType, peerId: pId), !item.unlinked,
                  let maxId = u.int("max_id").map(Int64.init), maxId > 0 else { return }
            updatePresence(vaultId: item.vaultId, peerId: item.peerId) { p in
                p.readOutboxMaxId = max(p.readOutboxMaxId, maxId)
            }
        case "updateReadChannelOutbox":
            guard let channelId = u.long("channel_id"),
                  let item = linkedChat(peerType: .channel, peerId: channelId), !item.unlinked,
                  let maxId = u.int("max_id").map(Int64.init), maxId > 0 else { return }
            updatePresence(vaultId: item.vaultId, peerId: item.peerId) { p in
                p.readOutboxMaxId = max(p.readOutboxMaxId, maxId)
            }
        case "updateUserStatus":
            guard let uid = u.long("user_id"),
                  let item = linkedChat(peerType: .user, peerId: uid), !item.unlinked,
                  !isSavedMessages(item),
                  let parsed = TelegramMtProtoClient.parseUserStatus(u.obj("status")) else { return }
            applyUserStatus(vaultId: item.vaultId, peerId: uid, status: parsed.status, lastOnlineAt: parsed.lastOnlineAt, nextOfflineAt: parsed.nextOfflineAt)
        case "updateUserTyping":
            guard let uid = u.long("user_id"),
                  let item = linkedChat(peerType: .user, peerId: uid), !item.unlinked,
                  !isSavedMessages(item) else { return }
            let who = userNamesById[uid] ?? item.name
            applyTypingUpdate(vaultId: item.vaultId, peerId: uid, typerId: "user\(uid)", typerName: who, actionObj: u.obj("action"))
        case "updateChatUserTyping":
            guard let cid = u.long("chat_id"),
                  let item = linkedChat(peerType: .chat, peerId: cid), !item.unlinked,
                  let fromPeer = u.obj("from_id"), let (_, fromId) = Self.peerKey(from: fromPeer) else { return }
            if let me = connectedUserId, fromId == me { return }
            let who = names.users[fromId] ?? userNamesById[fromId] ?? "Someone"
            applyTypingUpdate(vaultId: item.vaultId, peerId: cid, typerId: "user\(fromId)", typerName: who, actionObj: u.obj("action"))
        case "updateChannelUserTyping":
            guard let cid = u.long("channel_id"),
                  let item = linkedChat(peerType: .channel, peerId: cid), !item.unlinked,
                  let fromPeer = u.obj("from_id"), let (_, fromId) = Self.peerKey(from: fromPeer) else { return }
            if let me = connectedUserId, fromId == me { return }
            let who = names.users[fromId] ?? userNamesById[fromId] ?? "Someone"
            applyTypingUpdate(vaultId: item.vaultId, peerId: cid, typerId: "user\(fromId)", typerName: who, actionObj: u.obj("action"))
        default:
            break
        }
    }

    // MARK: - Live Presence, Read Receipts, Typing & Avatars

    func presence(forVault vaultId: String) -> TelegramChatPresence? {
        chatPresence[vaultId]
    }

    func senderAvatar(for authorId: String) -> Data? {
        if let hit = senderAvatars[authorId] { return hit }
        if authorId.hasPrefix("telegram:") {
            return senderAvatars[String(authorId.dropFirst("telegram:".count))]
        }
        return nil
    }

    func isChatOnline(vaultId: String) -> Bool {
        Presence.isTelegramOnline(chatPresence[vaultId])
    }

    /// Refreshes read watermarks (`read_outbox_max_id`), user online/last-seen status, and cached 160×160 chat/user photos.
    func refreshDialogsPresence() async {
        guard isConnected, let client else { return }
        let targetAccount = accountId
        guard let result = try? await client.getDialogsPresence(limit: 100),
              accountId == targetAccount else { return }

        for (uid, meta) in result.usersById {
            userNamesById[uid] = meta.name
        }

        var photoJobs: [(key: String, vaultId: String?, senderId: String?, peerType: TelegramPeerType, peerId: Int64, accessHash: Int64, photoId: Int64, dcId: Int)] = []

        for info in result.dialogs {
            guard let item = linkedChat(peerType: info.peerType, peerId: info.peerId), !item.unlinked,
                  !isSavedMessages(item) else { continue }
            if info.readOutboxMaxId > 0 {
                updatePresence(vaultId: item.vaultId, peerId: item.peerId) { p in
                    p.readOutboxMaxId = max(p.readOutboxMaxId, info.readOutboxMaxId)
                }
            }
            if let status = info.status {
                applyUserStatus(
                    vaultId: item.vaultId,
                    peerId: item.peerId,
                    status: status,
                    lastOnlineAt: info.lastOnlineAt,
                    nextOfflineAt: info.nextOfflineAt
                )
            }
            if let photoId = info.photoId, let dcId = info.photoDcId {
                let key = "chat:\(item.vaultId):\(photoId)"
                if !downloadedPhotoKeys.contains(key) {
                    downloadedPhotoKeys.insert(key)
                    photoJobs.append((key, item.vaultId, nil, info.peerType, info.peerId, info.accessHash, photoId, dcId))
                }
            }
        }

        // Also cache sender photos for users returned in dialogs.
        for (uid, meta) in result.usersById {
            guard let photoId = meta.photoId, let dcId = meta.photoDcId else { continue }
            let senderId = "user\(uid)"
            let key = "sender:\(senderId):\(photoId)"
            if !downloadedPhotoKeys.contains(key) {
                downloadedPhotoKeys.insert(key)
                photoJobs.append((key, nil, senderId, .user, uid, meta.accessHash, photoId, dcId))
            }
        }

        for job in photoJobs {
            guard isConnected, accountId == targetAccount, let activeClient = self.client else { break }
            if let data = try? await activeClient.downloadPeerPhoto(
                peerType: job.peerType,
                peerId: job.peerId,
                accessHash: job.accessHash,
                photoId: job.photoId,
                dcId: job.dcId
            ), !data.isEmpty {
                guard accountId == targetAccount else { break }
                if let vid = job.vaultId {
                    updatePresence(vaultId: vid, peerId: job.peerId) { $0.avatarData = data }
                }
                if let sid = job.senderId {
                    if senderAvatars.count >= 200, senderAvatars[sid] == nil, let evicted = senderAvatars.keys.first {
                        senderAvatars.removeValue(forKey: evicted)
                    }
                    senderAvatars[sid] = data
                }
            }
        }
    }

    /// Marks incoming messages up to `maxId` as read in Telegram (monotonic per vault, skipped for Saved Messages).
    func markChatRead(vaultId: String, maxId: Int64) {
        guard isConnected, maxId > 0,
              let item = linkedChat(forVault: vaultId), !item.unlinked,
              !isSavedMessages(item),
              maxId > (readMaxIdByVault[vaultId] ?? 0),
              let client else { return }
        readMaxIdByVault[vaultId] = maxId
        let clamped = Int32(min(maxId, Int64(Int32.max)))
        Task {
            try? await client.readHistory(peerType: item.peerType, peerId: item.peerId, accessHash: item.accessHash, maxId: clamped)
        }
    }

    /// Sends throttled outgoing typing indicators to Telegram while composing in a linked chat.
    func noteTyping(vaultId: String, hasText: Bool) {
        guard isConnected,
              let item = linkedChat(forVault: vaultId), !item.unlinked,
              !isSavedMessages(item) else {
            stopTyping()
            return
        }
        guard hasText else {
            stopTyping()
            return
        }
        typingIdleTask?.cancel()
        typingIdleTask = Task { [weak self] in
            try? await Task.sleep(for: Self.typingIdleTimeout)
            guard !Task.isCancelled else { return }
            self?.stopTyping()
        }
        let now = Date()
        if typingVaultId != vaultId || now.timeIntervalSince(typingLastSentAt) >= Self.typingResendInterval {
            if let prev = typingVaultId, prev != vaultId {
                sendTypingRaw(vaultId: prev, typing: false)
            }
            typingVaultId = vaultId
            typingLastSentAt = now
            sendTypingRaw(vaultId: vaultId, typing: true)
        }
    }

    func stopTyping() {
        typingIdleTask?.cancel()
        typingIdleTask = nil
        guard let vaultId = typingVaultId else { return }
        typingVaultId = nil
        typingLastSentAt = .distantPast
        sendTypingRaw(vaultId: vaultId, typing: false)
    }

    private func sendTypingRaw(vaultId: String, typing: Bool) {
        guard isConnected, let client,
              let item = linkedChat(forVault: vaultId), !item.unlinked else { return }
        Task {
            try? await client.setTyping(peerType: item.peerType, peerId: item.peerId, accessHash: item.accessHash, typing: typing)
        }
    }

    private func isSavedMessages(_ item: TelegramLinkedChat) -> Bool {
        if boundModel?.vault(item.vaultId)?.isSavedMessages == true { return true }
        return item.peerType == .user && connectedUserId != nil && item.peerId == connectedUserId
    }

    private func updatePresence(vaultId: String, peerId: Int64, _ mutate: (inout TelegramChatPresence) -> Void) {
        var cur = chatPresence[vaultId] ?? TelegramChatPresence(peerId: peerId)
        if cur.peerId == 0 { cur.peerId = peerId }
        mutate(&cur)
        chatPresence[vaultId] = cur
    }

    private func applyUserStatus(
        vaultId: String,
        peerId: Int64,
        status: TelegramOnlineStatus,
        lastOnlineAt: Int64?,
        nextOfflineAt: Int64?
    ) {
        updatePresence(vaultId: vaultId, peerId: peerId) { p in
            p.status = status
            p.lastOnlineAt = lastOnlineAt
            p.nextOfflineAt = nextOfflineAt
        }
        onlineExpiryTasks[vaultId]?.cancel()
        onlineExpiryTasks.removeValue(forKey: vaultId)
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        if status == .online, let exp = nextOfflineAt, exp > nowMs {
            let delayMs = max(100, exp - nowMs + 100)
            let targetAccount = accountId
            onlineExpiryTasks[vaultId] = Task { [weak self] in
                try? await Task.sleep(for: .milliseconds(delayMs))
                guard !Task.isCancelled, let self, self.accountId == targetAccount,
                      let cur = self.chatPresence[vaultId],
                      cur.status == .online, cur.nextOfflineAt == exp else { return }
                self.onlineExpiryTasks.removeValue(forKey: vaultId)
                self.updatePresence(vaultId: vaultId, peerId: peerId) { p in
                    p.status = .offline
                    p.lastOnlineAt = exp
                    p.nextOfflineAt = nil
                }
            }
        }
    }

    private func applyTypingUpdate(vaultId: String, peerId: Int64, typerId: String, typerName: String, actionObj: TlObject?) {
        let timerKey = "\(vaultId):\(typerId)"
        typingExpiryTasks[timerKey]?.cancel()
        typingExpiryTasks.removeValue(forKey: timerKey)

        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        guard let action = TelegramMtProtoClient.parseTypingAction(actionObj) else {
            updatePresence(vaultId: vaultId, peerId: peerId) { p in
                p.typing.removeAll { $0.id == typerId || $0.until <= nowMs }
            }
            return
        }
        let until = nowMs + Self.incomingTypingLifetimeMs
        updatePresence(vaultId: vaultId, peerId: peerId) { p in
            p.typing.removeAll { $0.id == typerId || $0.until <= nowMs }
            p.typing.append(TelegramTypingEntry(id: typerId, name: typerName, action: action, until: until))
        }
        let targetAccount = accountId
        typingExpiryTasks[timerKey] = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(Self.incomingTypingLifetimeMs + 100))
            guard !Task.isCancelled, let self, self.accountId == targetAccount else { return }
            let now = Int64(Date().timeIntervalSince1970 * 1000)
            self.updatePresence(vaultId: vaultId, peerId: peerId) { p in
                p.typing.removeAll { $0.id == typerId || $0.until <= now }
            }
            if self.chatPresence[vaultId]?.typing.contains(where: { $0.id == typerId && $0.until > now }) != true {
                self.typingExpiryTasks.removeValue(forKey: timerKey)
            }
        }
    }

    /// Drops queued Telegram deletes, send retries, refusals, and echo suppression (sign-out, account switch, revoked session).
    private func resetWriteBackQueues() {
        pendingDeletes = [:]
        flushingDeletes = false
        retryAfterByCard = [:]
        unsentReasons = [:]
        justSentSecondaryIds = [:]
        justSentCards = [:]
    }

    private func clearLivePresence() {
        for t in typingExpiryTasks.values { t.cancel() }
        typingExpiryTasks.removeAll()
        for t in onlineExpiryTasks.values { t.cancel() }
        onlineExpiryTasks.removeAll()
        typingIdleTask?.cancel()
        typingIdleTask = nil
        typingVaultId = nil
        typingLastSentAt = .distantPast
        readMaxIdByVault.removeAll()
        chatPresence.removeAll()
        senderAvatars.removeAll()
        downloadedPhotoKeys.removeAll()
        userNamesById.removeAll()
    }

    private func deleteMessages(_ ids: [Int64], in targets: [TelegramLinkedChat], model: AppModel) async {
        guard !ids.isEmpty, !targets.isEmpty else { return }
        let targetVaults = Set(targets.map(\.vaultId))
        var knownByVault: [String: [String: [Int64: String]]]? = nil
        var deletedAny = false
        for item in targets {
            for mid in ids {
                let deterministic = TelegramImport.cardId(vaultId: item.vaultId, chatId: item.chatId, messageId: mid)
                let cardId: String?
                if model.index.byId[deterministic] != nil {
                    cardId = deterministic
                } else {
                    if knownByVault == nil {
                        var built: [String: [String: [Int64: String]]] = [:]
                        for c in model.index.live where targetVaults.contains(c.vaultId) {
                            if let tg = c.telegram, built[c.vaultId]?[tg.chat]?[tg.id] == nil {
                                built[c.vaultId, default: [:]][tg.chat, default: [:]][tg.id] = c.id
                            }
                        }
                        knownByVault = built
                    }
                    cardId = knownByVault?[item.vaultId]?[item.chatId]?[mid]
                }
                if let cardId, (try? await model.repo.setDeleted(cardId, true)) != nil {
                    deletedAny = true
                }
            }
        }
        if deletedAny { await model.caughtUp() }
    }

    private static func peerKey(from peer: TlObject) -> (type: TelegramPeerType, id: Int64)? {
        switch peer.name {
        case "peerUser": return peer.long("user_id").map { (TelegramPeerType.user, $0) }
        case "peerChat": return peer.long("chat_id").map { (TelegramPeerType.chat, $0) }
        case "peerChannel": return peer.long("channel_id").map { (TelegramPeerType.channel, $0) }
        default: return nil
        }
    }

    // MARK: - Write-Back to Telegram

    func syncLocalSend(cardIds: [String], model: AppModel) {
        guard isConnected, !cardIds.isEmpty else { return }
        let cards = cardIds.compactMap { model.index.byId[$0] }.filter { card in
            !model.lockedVaults.contains(card.vaultId) && mayBeSent(card, model: model)
        }
        tellHeld(model)
        guard !cards.isEmpty else { return }
        Task { await sendCards(cards, model: model) }
    }

    /// Whether an entry goes to its linked chat as a new message (`TelegramSendRule`).
    private func mayBeSent(_ card: Card, model: AppModel) -> Bool {
        guard unsentReasons[card.id] == nil, held[card.id] == nil,
              let item = linkedChat(forVault: card.vaultId), !item.unlinked, let since = item.linkedAt else { return false }
        let why = TelegramSendRule.whyNot(
            card, me: model.accountId, since: since, now: Int64(Date().timeIntervalSince1970 * 1000),
            autoDelete: (model.vault(card.vaultId)?.chat?.autoDeleteSeconds ?? 0) > 0
        )
        // Kept, so renaming a copy later doesn't make it new. A blank entry has nothing to say wasn't sent.
        if let why, why == .copy || why == .old,
           !TelegramToText.fromCard(card).text.isEmpty || card.location != nil || !TelegramMediaOut.extract(from: card).isEmpty { hold(card.id, why.rawValue) }
        return why == nil
    }

    private func hold(_ id: String, _ why: String) {
        held[id] = why
        heldToTell.insert(id)
    }

    /// Keeps what was just held back, and says so.
    private func tellHeld(_ model: AppModel) {
        guard !heldToTell.isEmpty else { return }
        let old = heldToTell.filter { held[$0] == TelegramSendRule.NotSent.old.rawValue }.count
        let many = heldToTell.filter { held[$0] == Self.tooMany }.count
        heldToTell = []
        persist()
        if old > 0 { model.say(TelegramSendRule.heldForAge(old)) }
        if many > 0 { model.say(TelegramSendRule.heldForNumber(many)) }
    }

    private static let tooMany = "too-many"

    /// Retries sending `cardIds` to Telegram after `retryDelay`.
    private func retrySendLater(_ cardIds: [String]) {
        let retryAt = Date().addingTimeInterval(Self.retryDelay)
        for id in cardIds { retryAfterByCard[id] = retryAt }
        scheduleSendRetry()
    }

    private func recordSecondarySentId(_ msgId: Int64, chatId: String) {
        var set = justSentSecondaryIds[chatId] ?? []
        if set.count >= 256 { set.removeAll(keepingCapacity: true) }
        set.insert(msgId)
        justSentSecondaryIds[chatId] = set
    }

    private func retryUnsentLocal() {
        guard isConnected, let model = boundModel else { return }
        var cards: [Card] = []
        let now = Date()
        var soonestFutureRetry: Date? = nil
        for item in linked where !item.unlinked {
            var eligible: [Card] = []
            let waiting = model.index.live.filter { $0.vaultId == item.vaultId && mayBeSent($0, model: model) }
            for c in TelegramSendRule.heldAsTooMany(waiting, now: Int64(now.timeIntervalSince1970 * 1000)) { hold(c.id, Self.tooMany) }
            for c in waiting where held[c.id] == nil {
                if let retryAt = retryAfterByCard[c.id], retryAt > now {
                    soonestFutureRetry = soonestFutureRetry.map { min($0, retryAt) } ?? retryAt
                    continue
                }
                eligible.append(c)
            }
            let unsent = eligible
                .sorted { $0.createdAt < $1.createdAt }
                .prefix(Self.mostUnsentPerChat)
            cards.append(contentsOf: unsent)
        }
        tellHeld(model)
        if let soonest = soonestFutureRetry {
            scheduleSendRetry(afterSeconds: max(0.5, soonest.timeIntervalSince(now)))
        }
        guard !cards.isEmpty else { return }
        let targetAccount = accountId
        Task {
            guard isConnected, accountId == targetAccount else { return }
            let fresh = cards.compactMap { model.index.byId[$0.id] }
            await sendCards(fresh, model: model)
        }
    }

    private func scheduleSendRetry(afterSeconds seconds: TimeInterval = TelegramLiveService.retryDelay) {
        guard sendRetryTask == nil, isConnected else { return }
        let targetAccount = accountId
        sendRetryTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(seconds))
            guard !Task.isCancelled, let self else { return }
            self.sendRetryTask = nil
            guard self.accountId == targetAccount, self.isConnected else { return }
            self.retryUnsentLocal()
        }
    }

    /// Whether the owner still lets the apps write to Telegram (the `telegram_sync` switch in /admin).
    private func stillAllowed(_ model: AppModel) async -> Bool { await model.stillAllowed(FeatureFlags.telegramSync) }

    private func sendCards(_ cards: [Card], model: AppModel) async {
        let targetAccount = accountId
        guard await stillAllowed(model) else {
            // Nothing is lost: they're found again once it's back on.
            scheduleSendRetry(afterSeconds: Self.offRetryDelay)
            return
        }
        guard isConnected, accountId == targetAccount else { return }
        // Group pure visual batch entries (`card.batch` with ≥ 2 unsent entries) into Telegram media albums.
        var batchGroups: [String: (item: TelegramLinkedChat, entries: [(card: Card, media: TelegramMediaOut.OutgoingMedia, text: TelegramText)])] = [:]
        var singles: [(card: Card, item: TelegramLinkedChat)] = []

        for card in cards {
            guard mayBeSent(card, model: model), let item = linkedChat(forVault: card.vaultId), !item.unlinked else { continue }
            if let batch = card.batch, !batch.isEmpty, card.type == .note {
                let extracted = TelegramMediaOut.extract(from: card)
                if extracted.count == 1, TelegramMediaOut.isAlbumMedia(extracted[0]) {
                    let key = "\(card.vaultId):\(batch)"
                    var group = batchGroups[key] ?? (item: item, entries: [])
                    group.entries.append((card, extracted[0], TelegramToText.fromCard(card)))
                    batchGroups[key] = group
                    continue
                }
            }
            singles.append((card, item))
        }

        for (_, group) in batchGroups {
            guard isConnected, accountId == targetAccount else { return }
            if group.entries.count < 2 {
                for entry in group.entries { singles.append((entry.card, group.item)) }
            } else {
                let sorted = group.entries.sorted {
                    if $0.card.createdAt != $1.card.createdAt { return $0.card.createdAt < $1.card.createdAt }
                    return $0.card.id < $1.card.id
                }
                await sendAlbum(entries: sorted, item: group.item, model: model)
            }
        }

        for (card, item) in singles {
            guard isConnected, accountId == targetAccount else { return }
            guard let fresh = model.index.byId[card.id], fresh.telegram == nil, !fresh.deleted else { continue }
            await sendLocal(fresh, item: item, model: model)
        }
    }

    private func buildUploadedMedia(
        _ media: TelegramMediaOut.OutgoingMedia,
        client: TelegramMtProtoClient,
        model: AppModel
    ) async throws -> TlObject? {
        switch media {
        case .photo(let id):
            guard let bytes = await Attachments.shared.data(id, model: model), !bytes.isEmpty else { return nil }
            let fmt = TelegramMediaOut.inferImageFormat(bytes)
            let uploaded = try await client.uploadFile(bytes: bytes, fileName: "photo.\(fmt.ext)")
            return TlObject("inputMediaUploadedPhoto", ["file": .object(uploaded)])

        case .sticker(let id, let motionId, let isVideo, let isAnimatedFile, _, _, let name, let mime):
            let sourceId = motionId ?? id
            guard let bytes = await Attachments.shared.data(sourceId, model: model), !bytes.isEmpty else { return nil }
            let fileName: String
            let fileMime: String
            if motionId != nil || isAnimatedFile {
                fileName = "sticker.tgs"
                fileMime = StickerFile.animationMime
            } else if isVideo {
                fileName = name.flatMap { $0.isEmpty ? nil : $0 } ?? "sticker.webm"
                fileMime = mime ?? "video/webm"
            } else {
                let fmt = TelegramMediaOut.inferImageFormat(bytes)
                fileName = "sticker.\(fmt.ext)"
                fileMime = fmt.mime
            }
            let uploaded = try await client.uploadFile(bytes: bytes, fileName: fileName)
            let attrs = TelegramMediaOut.documentAttributes(for: media, fileNameOverride: fileName).map(TlValue.object)
            return TlObject("inputMediaUploadedDocument", [
                "file": .object(uploaded),
                "mime_type": .string(fileMime),
                "attributes": .vector(attrs),
            ])

        case .video(let id, let name, let mime, let poster, _, _, _, let look):
            guard let bytes = await Attachments.shared.data(id, model: model), !bytes.isEmpty else { return nil }
            let uploaded = try await client.uploadFile(bytes: bytes, fileName: name)
            var fields: [String: TlValue] = [
                "file": .object(uploaded),
                "mime_type": .string(mime),
                "attributes": .vector(TelegramMediaOut.documentAttributes(for: media).map(TlValue.object)),
            ]
            if look == .gif { fields["nosound_video"] = .bool(true) }
            if let poster, let thumbBytes = await Attachments.shared.data(poster, model: model),
               TelegramMediaOut.isUsableVideoThumb(thumbBytes) {
                let thumbFile = try await client.uploadFile(bytes: thumbBytes, fileName: "thumb.jpg")
                fields["thumb"] = .object(thumbFile)
            }
            return TlObject("inputMediaUploadedDocument", fields)

        case .voice(let id, let name, let mime, _, _),
             .audio(let id, let name, let mime, _),
             .document(let id, let name, let mime):
            guard let bytes = await Attachments.shared.data(id, model: model), !bytes.isEmpty else { return nil }
            let uploaded = try await client.uploadFile(bytes: bytes, fileName: name)
            return TlObject("inputMediaUploadedDocument", [
                "file": .object(uploaded),
                "mime_type": .string(mime),
                "attributes": .vector(TelegramMediaOut.documentAttributes(for: media).map(TlValue.object)),
            ])
        }
    }

    private func sendAlbum(
        entries: [(card: Card, media: TelegramMediaOut.OutgoingMedia, text: TelegramText)],
        item: TelegramLinkedChat,
        model: AppModel
    ) async {
        let targetAccount = accountId
        let keys = entries.map { "send:\($0.card.id)" }
        for k in keys where writeBackInFlight.contains(k) { return }
        for k in keys { writeBackInFlight.insert(k) }
        defer { finishWriteBackKeys(keys) }

        do {
            let c = try await ensureClient()
            guard accountId == targetAccount, isConnected else { return }
            var uploadedMedias: [TlObject] = []
            uploadedMedias.reserveCapacity(entries.count)
            for entry in entries {
                guard let raw = try await buildUploadedMedia(entry.media, client: c, model: model),
                      let albumMedia = try await c.uploadMediaForAlbum(
                          peerType: item.peerType, peerId: item.peerId, accessHash: item.accessHash, media: raw
                      ) else {
                    guard accountId == targetAccount else { return }
                    retrySendLater(entries.map(\.card.id))
                    return
                }
                guard accountId == targetAccount else { return }
                uploadedMedias.append(albumMedia)
            }

            let firstReplyId: Int32? = entries.first?.card.replyTo.flatMap { r in
                guard let tg = model.index.byId[r.id]?.telegram, tg.chat == item.chatId else { return nil }
                return Int32(exactly: tg.id)
            }

            var offset = 0
            while offset < entries.count {
                guard accountId == targetAccount, isConnected else { return }
                let end = min(entries.count, offset + TelegramMediaOut.maxAlbumItems)
                let slice = Array(entries[offset..<end])
                let mediaSlice = Array(uploadedMedias[offset..<end])
                var multiItems: [(media: TlObject, caption: TelegramText, randomId: Int64)] = []
                for i in slice.indices {
                    let text = slice[i].text
                    let cap = (!text.text.isEmpty && text.text.utf16.count <= TelegramMediaOut.maxCaption)
                        ? text
                        : TelegramText(text: "", entities: [])
                    multiItems.append((mediaSlice[i], cap, TelegramToText.randomId(slice[i].card.id)))
                }
                let sentMap = try await c.sendMultiMedia(
                    peerType: item.peerType, peerId: item.peerId, accessHash: item.accessHash,
                    items: multiItems, replyToMsgId: offset == 0 ? firstReplyId : nil
                )
                guard accountId == targetAccount else { return }
                for i in slice.indices {
                    let randId = multiItems[i].randomId
                    guard let sentId = sentMap[randId] else { continue }
                    let entry = slice[i]
                    if entry.text.text.utf16.count > TelegramMediaOut.maxCaption {
                        if let extraId = try? await c.sendMessage(
                            peerType: item.peerType, peerId: item.peerId, accessHash: item.accessHash,
                            text: entry.text.text, entities: entry.text.entities,
                            replyToMsgId: Int32(exactly: sentId),
                            randomId: TelegramToText.randomId("\(entry.card.id):text")
                        ) {
                            recordSecondarySentId(extraId, chatId: item.chatId)
                        }
                    }
                    guard accountId == targetAccount else { return }
                    await recordSentCard(entry.card.id, vaultId: item.vaultId, chatId: item.chatId, msgId: sentId, text: entry.text, model: model)
                }
                offset = end
            }
        } catch {
            guard accountId == targetAccount else { return }
            if TelegramMediaOut.shouldRetry(error) {
                retrySendLater(entries.map(\.card.id))
            } else {
                let code = (error as? TelegramRpcError)?.rpcMessage ?? "refused"
                for e in entries { unsentReasons[e.card.id] = code }
                model.say("Not sent to Telegram. \(TelegramMediaOut.refusalMessage(for: error))")
            }
        }
    }

    private func sendLocal(_ card: Card, item: TelegramLinkedChat, model: AppModel) async {
        guard mayBeSent(card, model: model) else { return }
        let targetAccount = accountId
        let tgText = TelegramToText.fromCard(card)
        let media = TelegramMediaOut.extract(from: card)
        let geoOnly = tgText.text.isEmpty && media.isEmpty && card.location != nil
        guard !tgText.text.isEmpty || !media.isEmpty || geoOnly else { return }

        let replyMsgId: Int32? = card.replyTo.flatMap { r in
            guard let tg = model.index.byId[r.id]?.telegram, tg.chat == item.chatId else { return nil }
            return Int32(exactly: tg.id)
        }
        let randId = TelegramToText.randomId(card.id)
        let key = "send:\(card.id)"
        guard writeBackInFlight.insert(key).inserted else { return }
        defer { finishWriteBackKeys([key]) }

        do {
            let c = try await ensureClient()
            guard accountId == targetAccount, isConnected else { return }
            if geoOnly, let loc = card.location {
                if let sentId = try await c.sendLocation(
                    peerType: item.peerType, peerId: item.peerId, accessHash: item.accessHash,
                    lat: loc.lat, lng: loc.lng, replyToMsgId: replyMsgId, randomId: randId
                ), accountId == targetAccount {
                    await recordSentCard(card.id, vaultId: item.vaultId, chatId: item.chatId, msgId: sentId, text: tgText, model: model)
                }
                return
            }

            if media.isEmpty {
                if let sentId = try await c.sendMessage(
                    peerType: item.peerType, peerId: item.peerId, accessHash: item.accessHash,
                    text: tgText.text, entities: tgText.entities, replyToMsgId: replyMsgId, randomId: randId
                ), accountId == targetAccount {
                    await recordSentCard(card.id, vaultId: item.vaultId, chatId: item.chatId, msgId: sentId, text: tgText, model: model)
                }
                return
            }

            if media.count == 1 {
                let single = media[0]
                let canCaption = !tgText.text.isEmpty && tgText.text.utf16.count <= TelegramMediaOut.maxCaption && TelegramMediaOut.supportsCaption(single)
                guard let tlMedia = try await buildUploadedMedia(single, client: c, model: model) else {
                    guard accountId == targetAccount else { return }
                    retrySendLater([card.id])
                    return
                }
                guard accountId == targetAccount else { return }
                let caption = canCaption ? tgText : TelegramText(text: "", entities: [])
                if let sentId = try await c.sendMedia(
                    peerType: item.peerType, peerId: item.peerId, accessHash: item.accessHash,
                    media: tlMedia, caption: caption, replyToMsgId: replyMsgId, randomId: randId
                ), accountId == targetAccount {
                    if !tgText.text.isEmpty && !canCaption {
                        if let extraId = try? await c.sendMessage(
                            peerType: item.peerType, peerId: item.peerId, accessHash: item.accessHash,
                            text: tgText.text, entities: tgText.entities,
                            replyToMsgId: Int32(exactly: sentId),
                            randomId: TelegramToText.randomId("\(card.id):text")
                        ) {
                            recordSecondarySentId(extraId, chatId: item.chatId)
                        }
                    }
                    guard accountId == targetAccount else { return }
                    await recordSentCard(card.id, vaultId: item.vaultId, chatId: item.chatId, msgId: sentId, text: tgText, model: model)
                }
                return
            }

            // Multiple inline attachments in one card.
            let allAlbum = media.allSatisfy(TelegramMediaOut.isAlbumMedia)
            var captionUsed = false
            var built: [(tlMedia: TlObject, caption: TelegramText)] = []
            built.reserveCapacity(media.count)
            for m in media {
                let useCap = !captionUsed && !tgText.text.isEmpty && tgText.text.utf16.count <= TelegramMediaOut.maxCaption && TelegramMediaOut.supportsCaption(m)
                if useCap { captionUsed = true }
                guard let raw = try await buildUploadedMedia(m, client: c, model: model) else {
                    guard accountId == targetAccount else { return }
                    retrySendLater([card.id])
                    return
                }
                guard accountId == targetAccount else { return }
                if allAlbum {
                    guard let albumMedia = try await c.uploadMediaForAlbum(
                        peerType: item.peerType, peerId: item.peerId, accessHash: item.accessHash, media: raw
                    ) else {
                        guard accountId == targetAccount else { return }
                        retrySendLater([card.id])
                        return
                    }
                    guard accountId == targetAccount else { return }
                    built.append((albumMedia, useCap ? tgText : TelegramText(text: "", entities: [])))
                } else {
                    built.append((raw, useCap ? tgText : TelegramText(text: "", entities: [])))
                }
            }

            var sentIds: [Int64] = []
            if allAlbum {
                var offset = 0
                while offset < built.count {
                    guard accountId == targetAccount else { return }
                    let end = min(built.count, offset + TelegramMediaOut.maxAlbumItems)
                    let multi = (offset..<end).map { idx in
                        (media: built[idx].tlMedia, caption: built[idx].caption, randomId: TelegramToText.randomId("\(card.id):\(idx)"))
                    }
                    let sentMap = try await c.sendMultiMedia(
                        peerType: item.peerType, peerId: item.peerId, accessHash: item.accessHash,
                        items: multi, replyToMsgId: offset == 0 ? replyMsgId : nil
                    )
                    sentIds += multi.compactMap { sentMap[$0.randomId] }
                    offset = end
                }
            } else {
                for (i, part) in built.enumerated() {
                    guard accountId == targetAccount else { return }
                    if let sid = try await c.sendMedia(
                        peerType: item.peerType, peerId: item.peerId, accessHash: item.accessHash,
                        media: part.tlMedia, caption: part.caption,
                        replyToMsgId: i == 0 ? replyMsgId : nil,
                        randomId: TelegramToText.randomId("\(card.id):\(i)")
                    ) {
                        sentIds.append(sid)
                    }
                }
            }

            guard accountId == targetAccount else { return }
            for extraSid in sentIds.dropFirst() {
                recordSecondarySentId(extraSid, chatId: item.chatId)
            }
            if !tgText.text.isEmpty && !captionUsed {
                let extraReply = sentIds.first.flatMap(Int32.init(exactly:)) ?? replyMsgId
                if let extraId = try? await c.sendMessage(
                    peerType: item.peerType, peerId: item.peerId, accessHash: item.accessHash,
                    text: tgText.text, entities: tgText.entities,
                    replyToMsgId: extraReply,
                    randomId: TelegramToText.randomId("\(card.id):text")
                ) {
                    recordSecondarySentId(extraId, chatId: item.chatId)
                }
            }
            if let primaryId = sentIds.first, accountId == targetAccount {
                await recordSentCard(card.id, vaultId: item.vaultId, chatId: item.chatId, msgId: primaryId, text: tgText, model: model)
            }
        } catch {
            guard accountId == targetAccount else { return }
            if TelegramMediaOut.shouldRetry(error) {
                retrySendLater([card.id])
            } else {
                unsentReasons[card.id] = (error as? TelegramRpcError)?.rpcMessage ?? "refused"
                model.say("Not sent to Telegram. \(TelegramMediaOut.refusalMessage(for: error))")
            }
        }
    }

    private func recordSentCard(_ cardId: String, vaultId: String, chatId: String, msgId: Int64, text: TelegramText, model: AppModel) async {
        justSentCards["\(vaultId):\(chatId):\(msgId)"] = cardId
        retryAfterByCard.removeValue(forKey: cardId)
        lastSentEditHash[cardId] = TelegramToText.textKey(text)
        _ = try? await model.repo.update(cardId, auto: true) { c in
            if c.telegram == nil {
                c.telegram = TelegramSource(chat: chatId, id: msgId)
            }
        }
        // If another connected device raced an echo card (`TelegramImport.cardId`) for this message, remove the duplicate.
        let dupId = TelegramImport.cardId(vaultId: vaultId, chatId: chatId, messageId: msgId)
        if dupId != cardId, (try? await model.repo.isKept(dupId)) == true {
            _ = try? await model.repo.update(dupId, auto: true) { c in
                c.deleted = true
            }
        }
        await model.caughtUp()
        model.sync?.schedule(after: 0)
    }

    func syncLocalEdit(before: Card?, after: Card, model: AppModel) {
        guard isConnected,
              !model.lockedVaults.contains(after.vaultId),
              after.call == nil, !after.isService, !after.template, !after.deleted,
              let tg = after.telegram,
              let msgId = Int32(exactly: tg.id),
              let item = linkedChat(forVault: after.vaultId),
              !item.unlinked,
              tg.chat == item.chatId,
              after.author?.id == model.accountId else { return }
        let cardId = after.id
        let nextText = TelegramToText.fromCard(after)
        let hasMedia = !TelegramMediaOut.extract(from: after).isEmpty || after.telegram?.coming != nil
        // A text-only message cannot be left empty, while a media caption can be cleared.
        guard !nextText.text.isEmpty || hasMedia else {
            pendingEditTasks.removeValue(forKey: cardId)?.cancel()
            return
        }
        // Seed from `before` so metadata-only card updates don't send a redundant editMessage.
        if lastSentEditHash[cardId] == nil, let before {
            lastSentEditHash[cardId] = TelegramToText.textKey(TelegramToText.fromCard(before))
        }
        let nextKey = TelegramToText.textKey(nextText)
        if lastSentEditHash[cardId] == nextKey {
            pendingEditTasks.removeValue(forKey: cardId)?.cancel()
            return
        }
        pendingEditTasks[cardId]?.cancel()
        let targetAccount = accountId
        pendingEditTasks[cardId] = Task { [weak self] in
            try? await Task.sleep(for: .seconds(2))
            guard !Task.isCancelled, let self, self.accountId == targetAccount, self.isConnected,
                  self.linkedChat(forVault: item.vaultId)?.unlinked == false else { return }
            self.pendingEditTasks.removeValue(forKey: cardId)
            guard self.lastSentEditHash[cardId] != nextKey, await self.stillAllowed(model) else { return }
            do {
                let c = try await self.ensureClient()
                guard !Task.isCancelled, self.accountId == targetAccount, self.isConnected,
                      self.linkedChat(forVault: item.vaultId)?.unlinked == false else { return }
                try await c.editMessage(
                    peerType: item.peerType, peerId: item.peerId, accessHash: item.accessHash,
                    msgId: msgId, text: nextText.text, entities: nextText.entities
                )
                self.lastSentEditHash[cardId] = nextKey
            } catch {
                if !TelegramMediaOut.shouldRetry(error),
                   (error as? TelegramRpcError)?.rpcMessage != "MESSAGE_NOT_MODIFIED" {
                    self.lastSentEditHash[cardId] = nextKey
                    model.say("Not changed in Telegram. \(TelegramMediaOut.refusalMessage(for: error))")
                }
            }
        }
    }

    func syncLocalReaction(card: Card, model: AppModel) {
        guard isConnected,
              let tg = card.telegram,
              let msgId = Int32(exactly: tg.id),
              let item = linkedChat(forVault: card.vaultId),
              !item.unlinked,
              tg.chat == item.chatId else { return }
        let mine = TelegramToText.myReactions(card.reactions, me: model.accountId)
        Task {
            guard await stillAllowed(model) else { return }
            do {
                let c = try await ensureClient()
                try await c.sendReaction(
                    peerType: item.peerType, peerId: item.peerId, accessHash: item.accessHash,
                    msgId: msgId, emojis: mine
                )
            } catch {
                if !TelegramMediaOut.shouldRetry(error) {
                    model.say(TelegramMediaOut.refusalMessage(for: error))
                }
            }
        }
    }

    /// Queues eligible trashed entries in linked Telegram chats to be deleted in Telegram after the 5-second Undo window.
    /// Call *after* setting `deleted = true` in the repository. Returns the queued card IDs.
    @discardableResult
    func queueDeletions(cards: [Card], model: AppModel) -> [String] {
        guard isConnected, !cards.isEmpty else { return [] }
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        var queued: [String] = []
        for card in cards {
            guard card.call == nil, let tg = card.telegram,
                  let msgId = Int32(exactly: tg.id),
                  let item = linkedChat(forVault: card.vaultId), !item.unlinked,
                  tg.chat == item.chatId,
                  TelegramMediaOut.canDeleteInTelegram(card: card, vault: model.vault(card.vaultId), accountId: model.accountId) else {
                continue
            }
            pendingDeletes[card.id] = PendingTelegramDelete(
                cardId: card.id,
                vaultId: card.vaultId,
                chatId: item.chatId,
                msgId: msgId,
                queuedAt: nowMs
            )
            queued.append(card.id)
        }
        if !queued.isEmpty {
            persist()
            scheduleDeleteFlush()
        }
        return queued
    }

    /// Cancels queued Telegram deletions (when the user taps Undo or "Keep in Telegram").
    /// Returns `true` if at least one queued deletion was still pending and cancelled.
    @discardableResult
    func cancelDeletions(cardIds: [String]) -> Bool {
        guard !cardIds.isEmpty else { return false }
        var changed = false
        for id in cardIds where pendingDeletes.removeValue(forKey: id) != nil {
            changed = true
        }
        if changed {
            persist()
            if pendingDeletes.isEmpty {
                deleteFlushTask?.cancel()
                deleteFlushTask = nil
            }
        }
        return changed
    }

    /// Drops any queued Telegram deletion whose card has been restored (e.g. via Undo or Restore from Trash).
    func cancelRestoredDeletions(model: AppModel) {
        guard !pendingDeletes.isEmpty else { return }
        let restored = pendingDeletes.keys.filter { id in
            if let card = model.index.byId[id], !card.deleted { return true }
            return false
        }
        if !restored.isEmpty { _ = cancelDeletions(cardIds: restored) }
    }

    /// Flushes queued Telegram deletes after `delay`, or once the soonest one's Undo window ends.
    private func scheduleDeleteFlush(after delay: Duration? = nil) {
        deleteFlushTask?.cancel()
        deleteFlushTask = nil
        guard isConnected, !pendingDeletes.isEmpty else { return }
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        let soonest = pendingDeletes.values.map { max(Int64(50), ($0.queuedAt + TelegramMediaOut.deleteGraceMs) - nowMs) }.min() ?? 50
        let wait = delay ?? .milliseconds(soonest)
        let targetAccount = accountId
        deleteFlushTask = Task { [weak self] in
            try? await Task.sleep(for: wait)
            guard !Task.isCancelled, let self, self.accountId == targetAccount, self.isConnected else { return }
            self.deleteFlushTask = nil
            await self.flushPendingDeletes()
        }
    }

    private func flushPendingDeletes() async {
        guard !flushingDeletes, isConnected, let model = boundModel, !pendingDeletes.isEmpty else { return }
        flushingDeletes = true
        defer { flushingDeletes = false }
        let targetAccount = accountId
        guard await stillAllowed(model) else {
            scheduleDeleteFlush(after: .seconds(Self.offRetryDelay))
            return
        }
        guard isConnected, accountId == targetAccount else { return }
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        var byChat: [String: (item: TelegramLinkedChat, entries: [PendingTelegramDelete])] = [:]
        var changed = false

        for (cardId, entry) in Array(pendingDeletes) {
            if entry.queuedAt + TelegramMediaOut.deleteGraceMs > nowMs { continue }
            guard let item = linkedChat(forVault: entry.vaultId), !item.unlinked, item.chatId == entry.chatId else {
                pendingDeletes.removeValue(forKey: cardId)
                changed = true
                continue
            }
            let dbCard = try? await model.repo.card(cardId)
            guard accountId == targetAccount, isConnected else { return }
            let isStillDeleted = dbCard?.deleted == true && dbCard?.telegram?.chat == entry.chatId
            guard isStillDeleted else {
                pendingDeletes.removeValue(forKey: cardId)
                changed = true
                continue
            }
            var bucket = byChat[item.chatId] ?? (item: item, entries: [])
            bucket.entries.append(entry)
            byChat[item.chatId] = bucket
        }

        var needsRetry = false
        for (_, bucket) in byChat {
            guard isConnected, accountId == targetAccount else { break }
            let ids = bucket.entries.map(\.msgId)
            do {
                let c = try await ensureClient()
                guard isConnected, accountId == targetAccount else { break }
                try await c.deleteMessages(
                    peerType: bucket.item.peerType, peerId: bucket.item.peerId, accessHash: bucket.item.accessHash,
                    ids: ids, revoke: true
                )
                guard accountId == targetAccount else { return }
                for e in bucket.entries {
                    pendingDeletes.removeValue(forKey: e.cardId)
                    changed = true
                }
            } catch {
                guard accountId == targetAccount else { return }
                if TelegramMediaOut.shouldRetry(error) {
                    needsRetry = true
                } else if bucket.entries.count > 1 {
                    var toldOnce = false
                    for e in bucket.entries {
                        guard isConnected, accountId == targetAccount else { break }
                        do {
                            let c = try await ensureClient()
                            try await c.deleteMessages(
                                peerType: bucket.item.peerType, peerId: bucket.item.peerId, accessHash: bucket.item.accessHash,
                                ids: [e.msgId], revoke: true
                            )
                            guard accountId == targetAccount else { return }
                            pendingDeletes.removeValue(forKey: e.cardId)
                            changed = true
                        } catch let singleErr {
                            guard accountId == targetAccount else { return }
                            if TelegramMediaOut.shouldRetry(singleErr) {
                                needsRetry = true
                            } else {
                                pendingDeletes.removeValue(forKey: e.cardId)
                                changed = true
                                if !toldOnce {
                                    toldOnce = true
                                    model.say(TelegramMediaOut.refusalMessage(for: singleErr))
                                }
                            }
                        }
                    }
                } else {
                    for e in bucket.entries {
                        pendingDeletes.removeValue(forKey: e.cardId)
                        changed = true
                    }
                    model.say(TelegramMediaOut.refusalMessage(for: error))
                }
            }
        }

        guard accountId == targetAccount else { return }
        if changed { persist() }
        if !pendingDeletes.isEmpty {
            scheduleDeleteFlush(after: needsRetry ? .seconds(Self.retryDelay) : nil)
        }
    }

    // MARK: - Telegram Sticker Packs

    func fetchStickerPacks() async throws -> [TelegramMtProtoClient.TelegramStickerSetSummary] {
        guard isConnected else { throw TelegramLiveError.notConnected }
        let c = try await ensureClient()
        return try await c.getAllStickers()
    }

    func fetchFavedStickers() async throws -> [TelegramMtProtoClient.TelegramStickerDoc] {
        guard isConnected else { throw TelegramLiveError.notConnected }
        let c = try await ensureClient()
        return try await c.getFavedStickers()
    }

    func fetchStickerSet(setId: Int64, accessHash: Int64) async throws -> [TelegramMtProtoClient.TelegramStickerDoc] {
        guard isConnected else { throw TelegramLiveError.notConnected }
        let c = try await ensureClient()
        return try await c.getStickerSet(setId: setId, accessHash: accessHash)
    }

    func downloadStickerBytes(dcId: Int, location: TlObject, maxBytes: Int = 6 * 1024 * 1024) async -> Data? {
        guard isConnected else { return nil }
        do {
            let c = try await ensureClient()
            return try await c.downloadFile(dcId: dcId, location: location, maxBytes: maxBytes)
        } catch {
            return nil
        }
    }
}

private extension Dictionary where Value: Collection {
    /// Edits the value at `key` if there is one, then drops the key once that value is empty.
    mutating func editDroppingEmpty(at key: Key, _ change: (inout Value) -> Void) {
        guard var value = self[key] else { return }
        change(&value)
        self[key] = value.isEmpty ? nil : value
    }
}
