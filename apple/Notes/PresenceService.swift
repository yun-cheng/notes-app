import Foundation
import NotesKit
import Observation

/// Live chat presence, read receipts (`✓` / `✓✓`), typing indicators, and reciprocal privacy settings
/// for shared spaces. Mirrors the web app's `spacePresence.ts`.
@MainActor
@Observable
final class PresenceService {
    /// Shared vault IDs where at least one other member is currently online (drives sidebar green dots).
    private(set) var onlineVaultIds: Set<String> = []
    /// Per-space live presence, read watermarks, and typing indicators for open shared spaces.
    private(set) var byVault: [String: SpacePresenceResponse] = [:]
    /// Cached account privacy toggles & custom avatar.
    private(set) var privacy: ChatPrivacy?

    @ObservationIgnored private var onlineTask: Task<Void, Never>?
    @ObservationIgnored private var onlineGen: UInt64 = 0
    @ObservationIgnored private var spacePollTasks: [String: Task<Void, Never>] = [:]
    @ObservationIgnored private var spacePollGen: [String: UInt64] = [:]
    @ObservationIgnored private var spacePollRefs: [String: Int] = [:]
    @ObservationIgnored private var reportedReadAt: [String: Int64] = [:]
    @ObservationIgnored private var inFlightReadAt: [String: Int64] = [:]
    @ObservationIgnored private var activeTypingVaultId: String?
    @ObservationIgnored private var lastTypingSentAt: Date = .distantPast
    @ObservationIgnored private var typingIdleTask: Task<Void, Never>?
    @ObservationIgnored private var appActive = true

    private static let onlinePollInterval: Duration = .seconds(90)
    private static let spacePollInterval: Duration = .milliseconds(7500)
    /// Typing is sent again at most this often while typing, and cleared after this long idle.
    private static let typingResendInterval: TimeInterval = 3.5
    private static let typingIdleTimeout: Duration = .milliseconds(4500)

    func presence(for vaultId: String) -> SpacePresenceResponse? {
        byVault[vaultId]
    }

    func setAppActive(_ active: Bool, model: AppModel) {
        guard appActive != active else { return }
        appActive = active
        if active {
            startOnlinePolling(model: model)
            for vaultId in spacePollRefs.keys where spacePollTasks[vaultId] == nil {
                startSpacePoll(vaultId, model: model)
            }
        } else {
            stopOnlinePolling()
            for task in spacePollTasks.values { task.cancel() }
            spacePollTasks.removeAll()
            stopTyping(model: model)
        }
    }

    func startOnlinePolling(model: AppModel) {
        guard appActive, model.phase == .signedIn, onlineTask == nil else { return }
        onlineGen &+= 1
        let gen = onlineGen
        onlineTask = Task { [weak self, weak model] in
            defer {
                if let self, self.onlineGen == gen {
                    self.onlineTask = nil
                }
            }
            while !Task.isCancelled {
                guard let self, let model, self.onlineGen == gen, model.phase == .signedIn, self.appActive else { break }
                let hasShared = model.vaults.contains { ($0.members ?? 1) > 1 && !$0.isWithheld }
                if hasShared {
                    await self.refreshOnlineSpaces(model: model)
                } else {
                    self.onlineVaultIds = []
                }
                try? await Task.sleep(for: Self.onlinePollInterval)
            }
        }
    }

    private func stopOnlinePolling() {
        onlineGen &+= 1
        onlineTask?.cancel()
        onlineTask = nil
    }

    func refreshOnlineSpaces(model: AppModel) async {
        guard model.phase == .signedIn, let expectedAccount = model.account?.id else { return }
        // GET /api/presence/online updates last_seen_at on the server, so no separate /presence/ping is needed.
        let api = model.api
        if let res = try? await api.fetchOnlineSpaces(), model.account?.id == expectedAccount {
            onlineVaultIds = Set(res.onlineVaultIds)
        }
    }

    func clearVault(_ vaultId: String) {
        spacePollGen[vaultId, default: 0] &+= 1
        spacePollTasks[vaultId]?.cancel()
        spacePollTasks.removeValue(forKey: vaultId)
        byVault.removeValue(forKey: vaultId)
        onlineVaultIds.remove(vaultId)
        reportedReadAt.removeValue(forKey: vaultId)
        inFlightReadAt.removeValue(forKey: vaultId)
    }

    /// Reference-counted subscription so multiple Mac tabs/windows viewing the same shared space share one poll loop.
    func retainSpace(_ vaultId: String, model: AppModel) {
        spacePollRefs[vaultId, default: 0] += 1
        if appActive, spacePollTasks[vaultId] == nil {
            startSpacePoll(vaultId, model: model)
        }
    }

    func releaseSpace(_ vaultId: String) {
        let next = (spacePollRefs[vaultId] ?? 0) - 1
        if next <= 0 {
            spacePollRefs.removeValue(forKey: vaultId)
            spacePollGen[vaultId, default: 0] &+= 1
            spacePollTasks[vaultId]?.cancel()
            spacePollTasks.removeValue(forKey: vaultId)
        } else {
            spacePollRefs[vaultId] = next
        }
    }

    private func startSpacePoll(_ vaultId: String, model: AppModel) {
        spacePollGen[vaultId, default: 0] &+= 1
        let gen = spacePollGen[vaultId, default: 0]
        spacePollTasks[vaultId]?.cancel()
        let task = Task { [weak self, weak model] in
            defer {
                if let self, self.spacePollGen[vaultId] == gen {
                    self.spacePollTasks.removeValue(forKey: vaultId)
                }
            }
            while !Task.isCancelled {
                guard let self, let model, self.spacePollGen[vaultId] == gen,
                      model.phase == .signedIn, self.appActive,
                      !model.lockedVaults.contains(vaultId),
                      let expectedAccount = model.account?.id else { break }
                if let res = try? await model.api.fetchSpacePresence(vaultId) {
                    guard !Task.isCancelled, self.spacePollGen[vaultId] == gen,
                          model.account?.id == expectedAccount,
                          !model.lockedVaults.contains(vaultId) else { break }
                    self.byVault[vaultId] = res
                    let anyOnline = res.members.contains { $0.isYou != true && $0.online == true }
                    if anyOnline {
                        self.onlineVaultIds.insert(vaultId)
                    } else {
                        self.onlineVaultIds.remove(vaultId)
                    }
                }
                try? await Task.sleep(for: Self.spacePollInterval)
            }
        }
        spacePollTasks[vaultId] = task
    }

    /// Reports the newest message timestamp read in a shared space (monotonic, deduplicated per vault).
    func reportRead(vaultId: String, at: Int64, model: AppModel) {
        let already = max(reportedReadAt[vaultId] ?? 0, inFlightReadAt[vaultId] ?? 0)
        guard at > 0, at > already, let expectedAccount = model.account?.id else { return }
        inFlightReadAt[vaultId] = at
        let api = model.api
        Task { [weak self, weak model] in
            let ok = (try? await api.reportVaultRead(vaultId, at: at)) != nil
            guard let self, model?.account?.id == expectedAccount else { return }
            if self.inFlightReadAt[vaultId] == at {
                self.inFlightReadAt.removeValue(forKey: vaultId)
            }
            if ok {
                self.reportedReadAt[vaultId] = max(self.reportedReadAt[vaultId] ?? 0, at)
            }
        }
    }

    /// Throttled typing indicator: fires at most once per 3.5s while typing, auto-clears after 4.5s idle.
    func noteTyping(vaultId: String, hasText: Bool, model: AppModel) {
        guard hasText else {
            stopTyping(model: model)
            return
        }
        typingIdleTask?.cancel()
        typingIdleTask = Task { [weak self, weak model] in
            try? await Task.sleep(for: Self.typingIdleTimeout)
            guard !Task.isCancelled, let self, let model else { return }
            self.stopTyping(model: model)
        }
        let now = Date()
        if activeTypingVaultId != vaultId || now.timeIntervalSince(lastTypingSentAt) >= Self.typingResendInterval {
            if let prev = activeTypingVaultId, prev != vaultId {
                let api = model.api
                Task { try? await api.sendVaultTyping(prev, typing: false) }
            }
            activeTypingVaultId = vaultId
            lastTypingSentAt = now
            let api = model.api
            Task { try? await api.sendVaultTyping(vaultId, typing: true) }
        }
    }

    func stopTyping(model: AppModel) {
        typingIdleTask?.cancel()
        typingIdleTask = nil
        guard let vaultId = activeTypingVaultId else { return }
        activeTypingVaultId = nil
        lastTypingSentAt = .distantPast
        let api = model.api
        Task { try? await api.sendVaultTyping(vaultId, typing: false) }
    }

    // MARK: - Privacy & Custom Avatar

    func loadPrivacy(model: AppModel) async -> ChatPrivacy? {
        guard let expectedAccount = model.account?.id,
              let res = try? await model.api.fetchChatPrivacy(),
              model.account?.id == expectedAccount else { return nil }
        privacy = res
        return res
    }

    @discardableResult
    func updatePrivacy(shareOnline: Bool? = nil, shareRead: Bool? = nil, model: AppModel) async throws -> ChatPrivacy {
        let expectedAccount = model.account?.id
        let res = try await model.api.updateChatPrivacy(shareOnline: shareOnline, shareRead: shareRead)
        guard model.account?.id == expectedAccount else { return res }
        privacy = res
        if !res.shareOnline { onlineVaultIds = [] }
        if !res.shareOnline || !res.shareRead {
            for vid in byVault.keys {
                guard var snap = byVault[vid] else { continue }
                snap.shareOnline = res.shareOnline
                snap.shareRead = res.shareRead
                snap.members = snap.members.map { m in
                    var copy = m
                    if !res.shareOnline { copy.online = nil; copy.lastSeenAt = nil }
                    if !res.shareRead { copy.readAt = nil }
                    return copy
                }
                byVault[vid] = snap
            }
        }
        return res
    }

    @discardableResult
    func updateAvatar(_ avatar: String?, model: AppModel) async throws -> ChatPrivacy {
        let expectedAccount = model.account?.id
        let res = try await model.api.updateAccountAvatar(avatar)
        guard model.account?.id == expectedAccount else { return res }
        privacy = res
        model.updateAccountPicture(res.effectivePicture)
        return res
    }

    func reset() {
        stopOnlinePolling()
        for task in spacePollTasks.values { task.cancel() }
        spacePollTasks.removeAll()
        spacePollRefs.removeAll()
        typingIdleTask?.cancel()
        typingIdleTask = nil
        activeTypingVaultId = nil
        lastTypingSentAt = .distantPast
        reportedReadAt.removeAll()
        inFlightReadAt.removeAll()
        onlineVaultIds = []
        byVault = [:]
        privacy = nil
        AvatarImageCache.clear()
    }
}
