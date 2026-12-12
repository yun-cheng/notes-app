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
    @ObservationIgnored private var spacePollTasks: [String: Task<Void, Never>] = [:]
    @ObservationIgnored private var spacePollRefs: [String: Int] = [:]
    @ObservationIgnored private var reportedReadAt: [String: Int64] = [:]
    @ObservationIgnored private var activeTypingVaultId: String?
    @ObservationIgnored private var lastTypingSentAt: Date = .distantPast
    @ObservationIgnored private var typingIdleTask: Task<Void, Never>?
    @ObservationIgnored private var appActive = true

    static let onlinePollInterval: Duration = .seconds(30)
    static let spacePollInterval: Duration = .milliseconds(2500)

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
        onlineTask = Task { [weak self, weak model] in
            while !Task.isCancelled {
                guard let self, let model, model.phase == .signedIn, self.appActive else { break }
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

    func stopOnlinePolling() {
        onlineTask?.cancel()
        onlineTask = nil
    }

    func refreshOnlineSpaces(model: AppModel) async {
        guard model.phase == .signedIn else { return }
        let api = model.api
        try? await api.pingPresence()
        if let res = try? await api.fetchOnlineSpaces() {
            onlineVaultIds = Set(res.onlineVaultIds)
        }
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
            spacePollTasks[vaultId]?.cancel()
            spacePollTasks.removeValue(forKey: vaultId)
        } else {
            spacePollRefs[vaultId] = next
        }
    }

    private func startSpacePoll(_ vaultId: String, model: AppModel) {
        spacePollTasks[vaultId]?.cancel()
        spacePollTasks[vaultId] = Task { [weak self, weak model] in
            while !Task.isCancelled {
                guard let self, let model, model.phase == .signedIn, self.appActive else { break }
                if let res = try? await model.api.fetchSpacePresence(vaultId) {
                    guard !Task.isCancelled else { break }
                    self.byVault[vaultId] = res
                    let anyOnline = res.members.contains { $0.isYou != true && $0.online == true }
                    if anyOnline { self.onlineVaultIds.insert(vaultId) }
                    else { self.onlineVaultIds.remove(vaultId) }
                }
                try? await Task.sleep(for: Self.spacePollInterval)
            }
        }
    }

    /// Reports the newest message timestamp read in a shared space (monotonic, deduplicated per vault).
    func reportRead(vaultId: String, at: Int64, model: AppModel) {
        guard at > 0, at > (reportedReadAt[vaultId] ?? 0) else { return }
        reportedReadAt[vaultId] = at
        let api = model.api
        Task {
            try? await api.reportVaultRead(vaultId, at: at)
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
            try? await Task.sleep(for: .milliseconds(4500))
            guard !Task.isCancelled, let self, let model else { return }
            self.stopTyping(model: model)
        }
        let now = Date()
        if activeTypingVaultId != vaultId || now.timeIntervalSince(lastTypingSentAt) >= 3.5 {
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
        guard let res = try? await model.api.fetchChatPrivacy() else { return nil }
        privacy = res
        return res
    }

    @discardableResult
    func updatePrivacy(shareOnline: Bool? = nil, shareRead: Bool? = nil, model: AppModel) async throws -> ChatPrivacy {
        let res = try await model.api.updateChatPrivacy(shareOnline: shareOnline, shareRead: shareRead)
        privacy = res
        if !res.shareOnline { onlineVaultIds = [] }
        return res
    }

    @discardableResult
    func updateAvatar(_ avatar: String?, model: AppModel) async throws -> ChatPrivacy {
        let res = try await model.api.updateAccountAvatar(avatar)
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
        onlineVaultIds = []
        byVault = [:]
        privacy = nil
        AvatarImageCache.clear()
    }
}
