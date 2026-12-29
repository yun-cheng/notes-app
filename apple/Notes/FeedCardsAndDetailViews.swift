import AVKit
import Foundation
import NotesKit
import SwiftUI

// MARK: - Short Media Cache & Entry-Wide Password Coordinator

actor ShortMediaCache {
    static let shared = ShortMediaCache()
    private static let ttlSeconds: TimeInterval = 15 * 60
    private static let maxEntries = 200

    private struct Entry {
        let response: ShortMediaResolveResponse
        let storedAt: Date
    }

    private var entries: [String: Entry] = [:]
    private var order: [String] = []
    private var generation: UInt64 = 0

    func currentGeneration() -> UInt64 { generation }

    func get(_ canonicalUrl: String) -> ShortMediaResolveResponse? {
        guard let entry = entries[canonicalUrl] else { return nil }
        if Date().timeIntervalSince(entry.storedAt) > Self.ttlSeconds {
            entries.removeValue(forKey: canonicalUrl)
            order.removeAll { $0 == canonicalUrl }
            return nil
        }
        if let idx = order.firstIndex(of: canonicalUrl) { order.remove(at: idx) }
        order.append(canonicalUrl)
        return entry.response
    }

    func set(_ canonicalUrl: String, response: ShortMediaResolveResponse, expectedGeneration: UInt64) {
        guard expectedGeneration == generation else { return }
        if response.status == "external_only" && response.reason == "unreachable" { return }
        if entries[canonicalUrl] != nil {
            order.removeAll { $0 == canonicalUrl }
        }
        entries[canonicalUrl] = Entry(response: response, storedAt: Date())
        order.append(canonicalUrl)
        while order.count > Self.maxEntries {
            let oldest = order.removeFirst()
            entries.removeValue(forKey: oldest)
        }
    }

    func clear() {
        generation &+= 1
        entries.removeAll()
        order.removeAll()
    }
}

/// Serializes automatic short-media unlock requests (`MAX_AUTO_CONCURRENCY = 1`, `280ms` spacing)
/// so multi-link posts don't burst upstream hosts and trigger rate limits.
@MainActor
final class ShortMediaAutoQueue {
    static let shared = ShortMediaAutoQueue()
    private var busy = false
    private var waiters: [(id: UUID, cont: CheckedContinuation<Bool, Never>)] = []
    private var cancelledIds = Set<UUID>()

    func acquire() async -> Bool {
        if Task.isCancelled { return false }
        if !busy {
            busy = true
            return true
        }
        let id = UUID()
        return await withTaskCancellationHandler {
            await withCheckedContinuation { cont in
                if Task.isCancelled || cancelledIds.remove(id) != nil {
                    cont.resume(returning: false)
                    return
                }
                waiters.append((id, cont))
            }
        } onCancel: {
            Task { @MainActor in
                let q = ShortMediaAutoQueue.shared
                if let idx = q.waiters.firstIndex(where: { $0.id == id }) {
                    let removed = q.waiters.remove(at: idx)
                    removed.cont.resume(returning: false)
                } else {
                    q.cancelledIds.insert(id)
                }
            }
        }
    }

    func release(spaceMs: Int = 280) {
        if spaceMs > 0 {
            Task { @MainActor in
                try? await Task.sleep(for: .milliseconds(spaceMs))
                self.advance()
            }
        } else {
            advance()
        }
    }

    private func advance() {
        if !waiters.isEmpty {
            let next = waiters.removeFirst()
            next.cont.resume(returning: true)
            return
        }
        busy = false
        cancelledIds.removeAll()
    }
}

// MARK: - Per-Account Reactive Feed Like / Save / Top-Post Store (`src/ui/feedInteractions.ts`, `src/ui/feedSpaceSession.ts`)

@MainActor
@Observable
final class FeedInteractionsStore {
    static let shared = FeedInteractionsStore()

    struct HydrationToken: Sendable, Equatable {
        let mutationVersion: UInt64
    }

    @MainActor
    private final class AccountBucket {
        var votes: [String: Int] = [:]
        var confirmedVotes: [String: Int] = [:]
        var saved: [String: Int64] = [:]
        var confirmedSaved: [String: Int64] = [:]
        var voteSeq: [String: UInt64] = [:]
        var saveSeq: [String: UInt64] = [:]
        var voteMutatedAt: [String: UInt64] = [:]
        var saveMutatedAt: [String: UInt64] = [:]
        var cardVaults: [String: String] = [:]
        var voteQueue: [String: Task<Void, Never>] = [:]
        var saveQueue: [String: Task<Void, Never>] = [:]
        var hydratedScopes: Set<String> = []
        var inflightHydrate: [String: Task<Void, Never>] = [:]
        var profile: FeedTasteProfile?
        var nextSeq: UInt64 = 0
        var mutationVersion: UInt64 = 0
    }

    private(set) var revision: UInt64 = 0
    private(set) var topPostRevision: UInt64 = 0

    @ObservationIgnored private var buckets: [String: AccountBucket] = [:]
    @ObservationIgnored private var topCardByAccount: [String: [String: String]] = [:]

    private func bump() { revision &+= 1 }

    private func bucket(for accountId: String) -> AccountBucket {
        if let existing = buckets[accountId] { return existing }
        let created = AccountBucket()
        buckets[accountId] = created
        return created
    }

    private func isBucketCurrent(_ accountId: String, _ b: AccountBucket) -> Bool {
        buckets[accountId] === b
    }

    /// Whether a feed card is eligible for server-synced Like & Save interactions (not in an encrypted, withheld, locked or Cloud-AI-off space, or view-only).
    static func canInteract(card: Card?, vault: Vault?, viewOnly: Bool, lockedVaults: Set<String>) -> Bool {
        guard !viewOnly,
              let card, card.feed != nil, !card.deleted, !card.archived, !card.template, card.seq > 0,
              let vault,
              FeedDigestCacheEngine.isVaultEligible(vault, lockedVaults: lockedVaults) else {
            return false
        }
        return true
    }

    func vote(accountId: String, cardId: String) -> Int {
        _ = revision
        guard !accountId.isEmpty, accountId != "local" else { return 0 }
        return buckets[accountId]?.votes[cardId] ?? 0
    }

    func isSaved(accountId: String, cardId: String) -> Bool {
        _ = revision
        guard !accountId.isEmpty, accountId != "local" else { return false }
        return (buckets[accountId]?.saved[cardId] ?? 0) > 0
    }

    func savedMap(accountId: String) -> [String: Int64] {
        _ = revision
        guard !accountId.isEmpty, accountId != "local" else { return [:] }
        return buckets[accountId]?.saved ?? [:]
    }

    func votesMap(accountId: String) -> [String: Int] {
        _ = revision
        guard !accountId.isEmpty, accountId != "local" else { return [:] }
        return buckets[accountId]?.votes ?? [:]
    }

    func cachedProfile(accountId: String) -> FeedTasteProfile? {
        _ = revision
        guard !accountId.isEmpty, accountId != "local" else { return nil }
        return buckets[accountId]?.profile
    }

    func topFeedCardIds(accountId: String) -> [String: String] {
        _ = topPostRevision
        guard !accountId.isEmpty else { return [:] }
        return topCardByAccount[accountId] ?? [:]
    }

    func rememberTopFeedCard(accountId: String, vaultId: String, cardId: String?) {
        guard !accountId.isEmpty, !vaultId.isEmpty else { return }
        var map = topCardByAccount[accountId] ?? [:]
        let prev = map[vaultId]
        if prev == cardId { return }
        if let cardId, !cardId.isEmpty {
            map[vaultId] = cardId
        } else {
            map.removeValue(forKey: vaultId)
        }
        topCardByAccount[accountId] = map
        topPostRevision &+= 1
    }

    func captureHydrationToken(accountId: String) -> HydrationToken {
        guard !accountId.isEmpty, accountId != "local" else { return HydrationToken(mutationVersion: 0) }
        return HydrationToken(mutationVersion: buckets[accountId]?.mutationVersion ?? 0)
    }

    /// Preserves any votes/saves mutated in this session after `since` so an in-flight `/api/feeds/digest`
    /// response never overwrites fresh local clicks when persisted to SWR disk cache. Strictly scoped to
    /// `vaultId` (or `allowedVaultIds`) so cross-vault mutations never leak into another space's cache entry.
    func overlayMutatedInteractions(
        accountId: String,
        since token: HydrationToken,
        votes: [String: Int],
        saved: [String: Int64]?,
        vaultId: String? = nil,
        allowedVaultIds: Set<String>? = nil,
        knownScopeCardIds: Set<String> = []
    ) -> (votes: [String: Int], saved: [String: Int64]?) {
        guard !accountId.isEmpty, accountId != "local", let b = buckets[accountId] else {
            return (votes, saved)
        }
        func belongsToScope(_ cid: String) -> Bool {
            if let vaultId {
                if let recorded = b.cardVaults[cid] { return recorded == vaultId }
                return knownScopeCardIds.contains(cid) || votes[cid] != nil || saved?[cid] != nil
            }
            if let allowedVaultIds {
                if let recorded = b.cardVaults[cid] { return allowedVaultIds.contains(recorded) }
                return knownScopeCardIds.contains(cid)
            }
            return true
        }
        var outVotes = votes
        for (cid, ver) in b.voteMutatedAt where ver > token.mutationVersion && belongsToScope(cid) {
            let live = b.votes[cid] ?? 0
            if live == 0 { outVotes.removeValue(forKey: cid) } else { outVotes[cid] = live }
        }
        var outSaved = saved
        if !b.saveMutatedAt.isEmpty {
            var map = outSaved ?? [:]
            var touched = false
            for (cid, ver) in b.saveMutatedAt where ver > token.mutationVersion && belongsToScope(cid) {
                touched = true
                if let ts = b.saved[cid], ts > 0 { map[cid] = ts } else { map.removeValue(forKey: cid) }
            }
            if touched { outSaved = map }
        }
        return (outVotes, outSaved)
    }

    func hydrate(
        accountId: String,
        votes: [String: Int],
        saved: [String: Int64]?,
        profile: FeedTasteProfile? = nil,
        scopeKey: String? = nil,
        fullScope: Bool = false,
        scopedCardIds: Set<String>? = nil,
        startedToken: HydrationToken? = nil
    ) {
        guard !accountId.isEmpty, accountId != "local" else { return }
        let b = bucket(for: accountId)
        var changed = false

        func isVoteProtected(_ cid: String) -> Bool {
            if (b.voteSeq[cid] ?? 0) != 0 { return true }
            if let token = startedToken, (b.voteMutatedAt[cid] ?? 0) > token.mutationVersion { return true }
            return false
        }

        func isSaveProtected(_ cid: String) -> Bool {
            if (b.saveSeq[cid] ?? 0) != 0 { return true }
            if let token = startedToken, (b.saveMutatedAt[cid] ?? 0) > token.mutationVersion { return true }
            return false
        }

        if let profile {
            b.profile = profile
            changed = true
        }

        if fullScope || scopedCardIds != nil {
            for existingId in Array(b.confirmedVotes.keys) where votes[existingId] == nil {
                guard fullScope || scopedCardIds?.contains(existingId) == true else { continue }
                guard !isVoteProtected(existingId) else { continue }
                b.confirmedVotes.removeValue(forKey: existingId)
                if b.votes.removeValue(forKey: existingId) != nil { changed = true }
            }
        }
        for (cid, v) in votes {
            guard !isVoteProtected(cid) else { continue }
            let clamped = v > 0 ? 1 : (v < 0 ? -1 : 0)
            if clamped == 0 {
                b.confirmedVotes.removeValue(forKey: cid)
            } else {
                b.confirmedVotes[cid] = clamped
            }
            let cur = b.votes[cid] ?? 0
            if cur != clamped {
                if clamped == 0 { b.votes.removeValue(forKey: cid) } else { b.votes[cid] = clamped }
                changed = true
            }
        }

        if let saved {
            if fullScope || scopedCardIds != nil {
                for existingId in Array(b.confirmedSaved.keys) where saved[existingId] == nil {
                    guard fullScope || scopedCardIds?.contains(existingId) == true else { continue }
                    guard !isSaveProtected(existingId) else { continue }
                    b.confirmedSaved.removeValue(forKey: existingId)
                    if b.saved.removeValue(forKey: existingId) != nil { changed = true }
                }
            }
            for (cid, at) in saved {
                guard !isSaveProtected(cid) else { continue }
                let ts = at > 0 ? at : 1
                b.confirmedSaved[cid] = ts
                if b.saved[cid] != ts {
                    b.saved[cid] = ts
                    changed = true
                }
            }
        }

        if let scopeKey { b.hydratedScopes.insert(scopeKey) }
        if changed { bump() }
    }

    func updateProfile(accountId: String, profile: FeedTasteProfile) {
        guard !accountId.isEmpty, accountId != "local" else { return }
        let b = bucket(for: accountId)
        b.profile = profile
        bump()
    }

    func ensureHydrated(
        accountId: String,
        vaultId: String?,
        privateSpaces: [String],
        api: ServerAPI,
        isCurrentAccount: @escaping @MainActor @Sendable () -> Bool
    ) async {
        guard !accountId.isEmpty, accountId != "local", isCurrentAccount() else { return }
        let scopeKey = vaultId.map { "vault:\($0)" } ?? "all"
        let b = bucket(for: accountId)
        if b.hydratedScopes.contains(scopeKey) || b.hydratedScopes.contains("all") { return }
        if let existing = b.inflightHydrate[scopeKey] {
            await existing.value
            return
        }
        let startedToken = captureHydrationToken(accountId: accountId)
        let task = Task { @MainActor [weak self] in
            defer {
                if let self, self.isBucketCurrent(accountId, b) {
                    b.inflightHydrate.removeValue(forKey: scopeKey)
                }
            }
            do {
                let res = try await api.fetchFeedDigest(vaultId: vaultId, limit: 250, privateSpaces: privateSpaces)
                guard let self, !Task.isCancelled, isCurrentAccount(), self.isBucketCurrent(accountId, b) else { return }
                self.hydrate(
                    accountId: accountId,
                    votes: res.votes,
                    saved: res.saved,
                    profile: res.profile,
                    scopeKey: scopeKey,
                    fullScope: vaultId == nil,
                    startedToken: startedToken
                )
                FeedAutoSummarizeStore.shared.updatePrefs(accountId: accountId, profile: res.profile)
                if !res.enrichments.isEmpty {
                    FeedAutoSummarizeStore.shared.putCachedCardAiBatch(accountId: accountId, items: res.enrichments)
                }
            } catch {
                // Keep scope unhydrated so a later visit retries cleanly once back online.
            }
        }
        b.inflightHydrate[scopeKey] = task
        await task.value
    }

    func setVote(
        accountId: String,
        cardId: String,
        vaultId: String? = nil,
        nextVote: Int,
        saysTakenBack: Bool = true,
        api: ServerAPI,
        isCurrentAccount: @escaping @MainActor @Sendable () -> Bool,
        onToast: (@MainActor @Sendable (String) -> Void)? = nil
    ) {
        guard !accountId.isEmpty, accountId != "local", !cardId.isEmpty, isCurrentAccount() else { return }
        let clamped = nextVote > 0 ? 1 : (nextVote < 0 ? -1 : 0)
        let b = bucket(for: accountId)
        let previousVote = b.votes[cardId] ?? 0
        b.nextSeq &+= 1
        let seq = b.nextSeq
        b.voteSeq[cardId] = seq
        b.mutationVersion &+= 1
        b.voteMutatedAt[cardId] = b.mutationVersion
        if let vaultId, !vaultId.isEmpty { b.cardVaults[cardId] = vaultId }

        if clamped == 0 {
            b.votes.removeValue(forKey: cardId)
        } else {
            b.votes[cardId] = clamped
        }
        bump()

        let signal = clamped > 0 ? "vote_up" : (clamped < 0 ? "vote_down" : "vote_clear")
        let prev = b.voteQueue[cardId]
        let task = Task { @MainActor [weak self] in
            await prev?.value
            guard let self, !Task.isCancelled, isCurrentAccount(), self.isBucketCurrent(accountId, b) else { return }
            do {
                let res = try await api.sendFeedFeedback(cardId: cardId, signal: signal)
                guard !Task.isCancelled, isCurrentAccount(), self.isBucketCurrent(accountId, b) else { return }
                let serverVote = res.vote > 0 ? 1 : (res.vote < 0 ? -1 : 0)
                if serverVote == 0 { b.confirmedVotes.removeValue(forKey: cardId) } else { b.confirmedVotes[cardId] = serverVote }
                b.mutationVersion &+= 1
                b.voteMutatedAt[cardId] = b.mutationVersion
                b.profile = res.profile
                FeedDigestCacheStore.shared.patchVote(accountId: accountId, cardId: cardId, vote: serverVote, vaultId: vaultId, profile: res.profile)
                if b.voteSeq[cardId] == seq {
                    b.voteSeq.removeValue(forKey: cardId)
                    if serverVote == 0 { b.votes.removeValue(forKey: cardId) } else { b.votes[cardId] = serverVote }
                    self.bump()
                    if let said = FeedVote.toast(from: previousVote, to: clamped, saysTakenBack: saysTakenBack) { onToast?(said) }
                }
            } catch {
                guard isCurrentAccount(), self.isBucketCurrent(accountId, b) else { return }
                if b.voteSeq[cardId] == seq {
                    b.voteSeq.removeValue(forKey: cardId)
                    let confirmed = b.confirmedVotes[cardId] ?? 0
                    if confirmed == 0 { b.votes.removeValue(forKey: cardId) } else { b.votes[cardId] = confirmed }
                    self.bump()
                    onToast?(PttFeeds.friendlyError(error, fallback: "Could not save feedback."))
                }
            }
        }
        b.voteQueue[cardId] = task
    }

    func setSaved(
        accountId: String,
        cardId: String,
        vaultId: String? = nil,
        nextSaved: Bool,
        api: ServerAPI,
        isCurrentAccount: @escaping @MainActor @Sendable () -> Bool,
        onToast: (@MainActor @Sendable (String) -> Void)? = nil
    ) {
        guard !accountId.isEmpty, accountId != "local", !cardId.isEmpty, isCurrentAccount() else { return }
        let b = bucket(for: accountId)
        b.nextSeq &+= 1
        let seq = b.nextSeq
        b.saveSeq[cardId] = seq
        b.mutationVersion &+= 1
        b.saveMutatedAt[cardId] = b.mutationVersion
        if let vaultId, !vaultId.isEmpty { b.cardVaults[cardId] = vaultId }

        let optimisticAt = Int64(Date().timeIntervalSince1970 * 1000)
        if nextSaved {
            b.saved[cardId] = b.confirmedSaved[cardId] ?? optimisticAt
        } else {
            b.saved.removeValue(forKey: cardId)
        }
        bump()

        let signal = nextSaved ? "save" : "unsave"
        let prev = b.saveQueue[cardId]
        let task = Task { @MainActor [weak self] in
            await prev?.value
            guard let self, !Task.isCancelled, isCurrentAccount(), self.isBucketCurrent(accountId, b) else { return }
            do {
                let res = try await api.sendFeedFeedback(cardId: cardId, signal: signal)
                guard !Task.isCancelled, isCurrentAccount(), self.isBucketCurrent(accountId, b) else { return }
                let serverSaved = res.saved ?? nextSaved
                b.mutationVersion &+= 1
                b.saveMutatedAt[cardId] = b.mutationVersion
                if serverSaved {
                    let savedAt = b.confirmedSaved[cardId] ?? optimisticAt
                    b.confirmedSaved[cardId] = savedAt
                    FeedDigestCacheStore.shared.patchSaved(accountId: accountId, cardId: cardId, savedAt: savedAt, vaultId: vaultId)
                } else {
                    b.confirmedSaved.removeValue(forKey: cardId)
                    FeedDigestCacheStore.shared.patchSaved(accountId: accountId, cardId: cardId, savedAt: 0, vaultId: vaultId)
                }
                if b.saveSeq[cardId] == seq {
                    b.saveSeq.removeValue(forKey: cardId)
                    if serverSaved {
                        b.saved[cardId] = b.confirmedSaved[cardId] ?? optimisticAt
                    } else {
                        b.saved.removeValue(forKey: cardId)
                    }
                    self.bump()
                    onToast?(serverSaved ? "Saved post" : "Removed from saved")
                }
            } catch {
                guard isCurrentAccount(), self.isBucketCurrent(accountId, b) else { return }
                if b.saveSeq[cardId] == seq {
                    b.saveSeq.removeValue(forKey: cardId)
                    if let confirmed = b.confirmedSaved[cardId], confirmed > 0 {
                        b.saved[cardId] = confirmed
                    } else {
                        b.saved.removeValue(forKey: cardId)
                    }
                    self.bump()
                    onToast?(PttFeeds.friendlyError(error, fallback: "Could not update saved post."))
                }
            }
        }
        b.saveQueue[cardId] = task
    }

    func purgeLockedVaults(_ lockedIds: Set<String>, cardVault: (String) -> String?) {
        guard !lockedIds.isEmpty else { return }
        var changed = false
        var topChanged = false
        for b in buckets.values {
            for vid in lockedIds {
                let scope = "vault:\(vid)"
                b.hydratedScopes.remove(scope)
                b.inflightHydrate.removeValue(forKey: scope)?.cancel()
            }
            let voteIds = Set(b.votes.keys)
                .union(b.confirmedVotes.keys)
                .union(b.voteSeq.keys)
                .union(b.voteQueue.keys)
                .union(b.voteMutatedAt.keys)
            for cid in voteIds {
                if let vid = cardVault(cid), lockedIds.contains(vid) {
                    b.votes.removeValue(forKey: cid)
                    b.confirmedVotes.removeValue(forKey: cid)
                    b.voteSeq.removeValue(forKey: cid)
                    b.voteMutatedAt.removeValue(forKey: cid)
                    b.voteQueue.removeValue(forKey: cid)?.cancel()
                    changed = true
                }
            }
            let saveIds = Set(b.saved.keys)
                .union(b.confirmedSaved.keys)
                .union(b.saveSeq.keys)
                .union(b.saveQueue.keys)
                .union(b.saveMutatedAt.keys)
            for cid in saveIds {
                if let vid = cardVault(cid), lockedIds.contains(vid) {
                    b.saved.removeValue(forKey: cid)
                    b.confirmedSaved.removeValue(forKey: cid)
                    b.saveSeq.removeValue(forKey: cid)
                    b.saveMutatedAt.removeValue(forKey: cid)
                    b.saveQueue.removeValue(forKey: cid)?.cancel()
                    changed = true
                }
            }
            for (cid, vid) in b.cardVaults where lockedIds.contains(vid) {
                b.cardVaults.removeValue(forKey: cid)
            }
        }
        for (acc, var map) in topCardByAccount {
            var removedAny = false
            for vid in lockedIds where map.removeValue(forKey: vid) != nil {
                removedAny = true
            }
            if removedAny {
                topCardByAccount[acc] = map
                topChanged = true
            }
        }
        if changed { bump() }
        if topChanged { topPostRevision &+= 1 }
    }

    func clear(accountId: String? = nil) {
        if let accountId {
            if let b = buckets.removeValue(forKey: accountId) {
                for t in b.inflightHydrate.values { t.cancel() }
                for t in b.voteQueue.values { t.cancel() }
                for t in b.saveQueue.values { t.cancel() }
            }
            topCardByAccount.removeValue(forKey: accountId)
        } else {
            for b in buckets.values {
                for t in b.inflightHydrate.values { t.cancel() }
                for t in b.voteQueue.values { t.cancel() }
                for t in b.saveQueue.values { t.cancel() }
            }
            buckets.removeAll()
            topCardByAccount.removeAll()
        }
        bump()
        topPostRevision &+= 1
    }
}

// MARK: - Per-Space SWR Feed Cache Store (`src/ui/feedDigestCache.ts`)

@MainActor
@Observable
final class FeedDigestCacheStore {
    static let shared = FeedDigestCacheStore()

    private(set) var revision: Int = 0
    /// Why a feed's summaries couldn't be loaded, by account and feed, when none were kept or the reader asked.
    private var loadFailures: [String: String] = [:]

    func loadFailure(accountId: String, vaultId: String?) -> String? { loadFailures["\(accountId):\(vaultId ?? "all")"] }

    /// Nil once they're asked for again.
    private func setLoadFailure(_ error: (any Error)?, accountId: String, vaultId: String?) {
        let key = "\(accountId):\(vaultId ?? "all")"
        guard let error else {
            if loadFailures[key] != nil { loadFailures[key] = nil }
            return
        }
        if Task.isCancelled || error is CancellationError || (error as? URLError)?.code == .cancelled { return }
        loadFailures[key] = error.localizedDescription.nilIfEmpty ?? "Could not load AI feed digest."
    }
    @ObservationIgnored private var engine = FeedDigestCacheEngine()
    @ObservationIgnored private var hydratedAccounts = Set<String>()
    /// Each account's spaces whose summaries may be written to the device. Until they're known, nothing is.
    @ObservationIgnored private var openVaultIds: [String: Set<String>] = [:]
    @ObservationIgnored private var inflight: [String: (token: UInt64, task: Task<Void, Never>)] = [:]
    @ObservationIgnored private var nextInflightToken: UInt64 = 0

    private static var storageKeyPrefix: String {
        AppBuild.kept("feedDigestCache.v1:")
    }

    private static func storageKey(for accountId: String) -> String {
        AppBuild.kept("feedDigestCache.v1:\(accountId)")
    }

    private func bump() {
        revision &+= 1
    }

    private func ensureDiskHydrated(accountId: String) {
        guard !accountId.isEmpty, accountId != "local", !hydratedAccounts.contains(accountId) else { return }
        hydratedAccounts.insert(accountId)
        if let data = UserDefaults.standard.data(forKey: Self.storageKey(for: accountId)) {
            engine.hydrate(accountId: accountId, persistedData: data, nowMs: Repository.milliseconds())
        }
    }

    private func persist(accountId: String) {
        guard !accountId.isEmpty, accountId != "local", let open = openVaultIds[accountId] else { return }
        let key = Self.storageKey(for: accountId)
        if let data = engine.encodePersisted(accountId: accountId, openVaultIds: open, nowMs: Repository.milliseconds()) {
            UserDefaults.standard.set(data, forKey: key)
        } else {
            UserDefaults.standard.removeObject(forKey: key)
        }
    }

    /// Synchronously reads cached SWR entry for `(accountId, vaultId)` (hydrating from disk on first access)
    /// so Feed Spaces paint summaries & For You ranking at t=0ms with zero flash.
    func entry(
        accountId: String,
        vaultId: String?,
        expectedLang: String? = nil,
        expectedSpaceSummaryLang: String? = nil
    ) -> FeedDigestCacheEntry? {
        _ = revision
        ensureDiskHydrated(accountId: accountId)
        return engine.entry(
            accountId: accountId,
            vaultId: vaultId,
            expectedLang: expectedLang,
            expectedSpaceSummaryLang: expectedSpaceSummaryLang
        )
    }

    /// Resolves the strict cache-lookup language for a Feed Space:
    /// - Explicit per-space `summaryLang` -> that canonical tag
    /// - `"auto"` -> `nil` (validated via `expectedSpaceSummaryLang: "auto"`)
    /// - Inheriting account default (`""`) -> resolved space default ONLY once `profile.lang` has hydrated,
    ///   or `nil` on cold start / offline so persisted disk summaries still render at t=0ms.
    static func cacheExpectedLang(
        accountId: String,
        spaceSummaryLang: String,
        platforms: [String]
    ) -> String? {
        let canonSpace = FeedDigest.canonicalFeedLang(spaceSummaryLang)
        if !canonSpace.isEmpty {
            return canonSpace == FeedDigest.summaryLangAuto ? nil : canonSpace
        }
        guard let knownProfileLang = FeedAutoSummarizeStore.shared.prefs(for: accountId)?.lang
            ?? FeedInteractionsStore.shared.cachedProfile(accountId: accountId)?.lang else {
            return nil
        }
        return FeedDigest.resolveFeedSpaceDefaultLang(
            spaceSummaryLang: "",
            profileLang: knownProfileLang,
            browserLang: TranslationCore.deviceLanguage(),
            platforms: platforms
        )
    }

    /// SWR revalidation for a single Feed Space: skips network when `< 30s` fresh (unless `force == true`),
    /// preserves the frozen `rankingSnapshot` on background revalidation, and hydrates `FeedInteractionsStore` &
    /// `FeedAutoSummarizeStore`. Not even a forced one moves the posts: that's for whoever asked for it, once they know that
    /// nobody is reading.
    func revalidateIfNeeded(
        accountId: String,
        vault: Vault,
        lockedVaults: Set<String>,
        api: ServerAPI,
        expectedLang: String? = nil,
        platforms: [String] = [],
        privateSpaces: [String],
        force: Bool = false,
        isCurrentAccount: @escaping @MainActor @Sendable () -> Bool,
        isStillEligible: (@MainActor @Sendable () -> Bool)? = nil
    ) async {
        guard !accountId.isEmpty, accountId != "local", isCurrentAccount() else { return }
        let eligible = FeedDigestCacheEngine.isVaultEligible(vault, lockedVaults: lockedVaults)
        guard eligible, isStillEligible?() ?? true else { return }
        ensureDiskHydrated(accountId: accountId)

        let spaceSummaryLang = FeedDigest.canonicalFeedLang(vault.chat?.feed?.summaryLang)
        let profileLang = FeedAutoSummarizeStore.shared.prefs(for: accountId)?.lang
            ?? FeedInteractionsStore.shared.cachedProfile(accountId: accountId)?.lang
        let cacheLookupLang = expectedLang?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty
            ?? Self.cacheExpectedLang(accountId: accountId, spaceSummaryLang: spaceSummaryLang, platforms: platforms)
        let reqLang = expectedLang?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty
            ?? FeedDigest.resolveFeedSpaceDefaultLang(
                spaceSummaryLang: spaceSummaryLang,
                profileLang: profileLang,
                browserLang: TranslationCore.deviceLanguage(),
                platforms: platforms
            )

        let nowMs = Repository.milliseconds()
        let existing = engine.entry(
            accountId: accountId,
            vaultId: vault.id,
            expectedLang: cacheLookupLang,
            expectedSpaceSummaryLang: spaceSummaryLang
        )
        let hadCache = existing != nil
        if let existing {
            FeedInteractionsStore.shared.hydrate(
                accountId: accountId,
                votes: existing.votes,
                saved: existing.saved,
                profile: existing.profile,
                scopeKey: nil,
                fullScope: false,
                startedToken: FeedInteractionsStore.HydrationToken(mutationVersion: 0)
            )
            if !existing.enrichments.isEmpty {
                FeedAutoSummarizeStore.shared.putCachedCardAiBatch(
                    accountId: accountId,
                    items: Array(existing.enrichments.values)
                )
            }
        }
        if !force && FeedDigestCacheEngine.isFresh(existing, nowMs: nowMs) {
            return
        }

        let inflightKey = "\(accountId):\(vault.id):\(spaceSummaryLang)"
        if !force, let running = inflight[inflightKey] {
            await running.task.value
            return
        }
        if force {
            inflight.removeValue(forKey: inflightKey)?.task.cancel()
        }

        let startedToken = FeedInteractionsStore.shared.captureHydrationToken(accountId: accountId)
        nextInflightToken &+= 1
        let token = nextInflightToken
        let task = Task { @MainActor [weak self] in
            defer {
                if let self, self.inflight[inflightKey]?.token == token {
                    self.inflight.removeValue(forKey: inflightKey)
                }
            }
            self?.setLoadFailure(nil, accountId: accountId, vaultId: vault.id)
            do {
                let res = try await api.fetchFeedDigest(vaultId: vault.id, limit: 300, lang: reqLang, privateSpaces: privateSpaces)
                guard let self, !Task.isCancelled, isCurrentAccount(), isStillEligible?() ?? true else { return }
                FeedPassStore.shared.take(accountId: accountId, res.passes, spaces: [vault.id]) { _ in vault.id }
                self.ensureDiskHydrated(accountId: accountId)
                let prior = self.engine.entry(accountId: accountId, vaultId: vault.id, expectedLang: nil)
                var scopeKnownIds = Set(res.enrichments.map(\.cardId))
                if let prior { scopeKnownIds.formUnion(prior.enrichments.keys) }
                let overlaid = FeedInteractionsStore.shared.overlayMutatedInteractions(
                    accountId: accountId,
                    since: startedToken,
                    votes: res.votes,
                    saved: res.saved,
                    vaultId: vault.id,
                    knownScopeCardIds: scopeKnownIds
                )
                let mergedResponse = FeedDigestStateResponse(
                    enrichments: res.enrichments,
                    profile: res.profile,
                    votes: overlaid.votes,
                    saved: overlaid.saved,
                    unenrichedCount: res.unenrichedCount,
                    usage: res.usage,
                    aiAvailable: res.aiAvailable,
                    configuredSources: res.configuredSources,
                    latestMorningBriefing: res.latestMorningBriefing,
                    embeddings: res.embeddings,
                    discoveries: res.discoveries
                )
                let resolvedLang = FeedDigest.resolveFeedSpaceDefaultLang(
                    spaceSummaryLang: spaceSummaryLang,
                    profileLang: res.profile.lang,
                    browserLang: TranslationCore.deviceLanguage(),
                    platforms: platforms
                )
                self.engine.put(
                    accountId: accountId,
                    vaultId: vault.id,
                    response: mergedResponse,
                    lang: resolvedLang,
                    spaceSummaryLang: spaceSummaryLang,
                    persistable: true,
                    preserveRankingSnapshot: hadCache,
                    seededFromGlobal: false,
                    nowMs: Repository.milliseconds()
                )
                self.persist(accountId: accountId)
                self.bump()
                var scopedIds = Set(res.enrichments.map(\.cardId))
                if let prior {
                    scopedIds.formUnion(prior.votes.keys)
                    scopedIds.formUnion(prior.saved.keys)
                    scopedIds.formUnion(prior.enrichments.keys)
                }
                FeedInteractionsStore.shared.hydrate(
                    accountId: accountId,
                    votes: res.votes,
                    saved: res.saved,
                    profile: res.profile,
                    scopeKey: "vault:\(vault.id)",
                    fullScope: false,
                    scopedCardIds: scopedIds,
                    startedToken: startedToken
                )
                FeedAutoSummarizeStore.shared.updatePrefs(accountId: accountId, profile: res.profile)
                if !res.enrichments.isEmpty {
                    FeedAutoSummarizeStore.shared.putCachedCardAiBatch(accountId: accountId, items: res.enrichments)
                }
            } catch {
                // With summaries kept, a load in the background that fails says nothing.
                if isCurrentAccount(), force || !hadCache { self?.setLoadFailure(error, accountId: accountId, vaultId: vault.id) }
            }
        }
        inflight[inflightKey] = (token: token, task: task)
        await task.value
    }

    /// All feeds' own answer, which has the morning briefing and the boards suggested there. What it says of the posts goes
    /// to their spaces too.
    func revalidateAllFeeds(model: AppModel, force: Bool = false) async {
        let accId = model.accountId
        guard !accId.isEmpty, accId != "local", !model.viewOnly,
              model.vaults.contains(where: { $0.isFeedSpace && FeedDigestCacheEngine.isVaultEligible($0, lockedVaults: model.lockedVaults) }),
              force || !FeedDigestCacheEngine.isFresh(entry(accountId: accId, vaultId: nil), nowMs: Repository.milliseconds())
        else { return }
        let lang = FeedAutoSummarizeStore.shared.prefs(for: accId)?.resolvedLang ?? TranslationCore.deviceLanguage()
        let startedToken = FeedInteractionsStore.shared.captureHydrationToken(accountId: accId)
        let hadCache = entry(accountId: accId, vaultId: nil) != nil
        setLoadFailure(nil, accountId: accId, vaultId: nil)
        do {
            let res = try await model.api.fetchFeedDigest(vaultId: nil, limit: 300, lang: lang, privateSpaces: model.unlockedPrivateFeeds)
            guard !Task.isCancelled, model.accountId == accId, !model.viewOnly else { return }
            let stillEligible = Set(
                model.vaults
                    .filter { $0.isFeedSpace && FeedDigestCacheEngine.isVaultEligible($0, lockedVaults: model.lockedVaults) }
                    .map(\.id)
            )
            guard !stillEligible.isEmpty else { return }
            FeedPassStore.shared.take(accountId: accId, res.passes, spaces: stillEligible) { model.index.byId[$0]?.vaultId }
            self.ensureDiskHydrated(accountId: accId)
            let eligibleEnrichIds = Set(res.enrichments.filter { stillEligible.contains($0.vaultId) }.map(\.cardId))
            let overlaid = FeedInteractionsStore.shared.overlayMutatedInteractions(
                accountId: accId,
                since: startedToken,
                votes: res.votes,
                saved: res.saved,
                allowedVaultIds: stillEligible,
                knownScopeCardIds: eligibleEnrichIds
            )
            let mergedResponse = FeedDigestStateResponse(
                enrichments: res.enrichments,
                profile: res.profile,
                votes: overlaid.votes,
                saved: overlaid.saved,
                unenrichedCount: res.unenrichedCount,
                usage: res.usage,
                aiAvailable: res.aiAvailable,
                configuredSources: res.configuredSources,
                latestMorningBriefing: res.latestMorningBriefing,
                embeddings: res.embeddings,
                discoveries: res.discoveries
            )
            let resolvedLang = res.profile.lang.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty ?? lang
            var platformsByVault: [String: Set<String>] = [:]
            for card in model.index.live where !card.deleted && !card.archived && !card.template && stillEligible.contains(card.vaultId) {
                if let p = card.feed?.platform.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(), !p.isEmpty {
                    platformsByVault[card.vaultId, default: []].insert(p)
                }
            }
            for v in model.vaults where stillEligible.contains(v.id) {
                if !(v.chat?.feed?.dcardBoards ?? []).isEmpty {
                    platformsByVault[v.id, default: []].insert("dcard")
                }
            }
            let spaceLangMap = Dictionary(
                uniqueKeysWithValues: model.vaults.compactMap { v -> (String, String)? in
                    guard stillEligible.contains(v.id) else { return nil }
                    return (v.id, FeedDigest.canonicalFeedLang(v.chat?.feed?.summaryLang))
                }
            )
            let effectiveLangMap = Dictionary(
                uniqueKeysWithValues: model.vaults.compactMap { v -> (String, String)? in
                    guard stillEligible.contains(v.id) else { return nil }
                    let eff = FeedDigest.resolveFeedSpaceDefaultLang(
                        spaceSummaryLang: v.chat?.feed?.summaryLang,
                        profileLang: res.profile.lang,
                        browserLang: TranslationCore.deviceLanguage(),
                        platforms: Array(platformsByVault[v.id] ?? [])
                    )
                    return (v.id, eff)
                }
            )
            self.engine.seedFromGlobal(
                accountId: accId,
                response: mergedResponse,
                eligibleFeedVaultIds: stillEligible,
                lang: resolvedLang,
                spaceSummaryLangByVault: spaceLangMap,
                effectiveLangByVault: effectiveLangMap,
                preserveRankingSnapshot: true,
                nowMs: Repository.milliseconds()
            )
            self.persist(accountId: accId)
            self.bump()
            let eligibleItems = res.enrichments.filter { stillEligible.contains($0.vaultId) }
            let eligibleItemIds = Set(eligibleItems.map(\.cardId))
            let allEligibleVaultIds = Set(
                model.vaults
                    .filter { FeedDigestCacheEngine.isVaultEligible($0, lockedVaults: model.lockedVaults) }
                    .map(\.id)
            )
            let isCardEligible: (String) -> Bool = { cid in
                guard model.index.lockedCards[cid] == nil else { return false }
                if eligibleItemIds.contains(cid) { return true }
                if let card = model.index.byId[cid] { return allEligibleVaultIds.contains(card.vaultId) }
                return false
            }
            let filteredVotes = res.votes.filter { isCardEligible($0.key) }
            let filteredSaved = res.saved?.filter { isCardEligible($0.key) }
            FeedInteractionsStore.shared.hydrate(
                accountId: accId,
                votes: filteredVotes,
                saved: filteredSaved,
                profile: res.profile,
                scopeKey: nil,
                fullScope: false,
                startedToken: startedToken
            )
            FeedAutoSummarizeStore.shared.updatePrefs(accountId: accId, profile: res.profile)
            if !eligibleItems.isEmpty {
                FeedAutoSummarizeStore.shared.putCachedCardAiBatch(accountId: accId, items: eligibleItems)
            }
        } catch {
            if model.accountId == accId, force || !hadCache { setLoadFailure(error, accountId: accId, vaultId: nil) }
        }
    }

    func patchEnrichments(accountId: String, items: [FeedCardAi], persistableVaultIds: Set<String>) {
        guard !accountId.isEmpty, accountId != "local", !items.isEmpty else { return }
        ensureDiskHydrated(accountId: accountId)
        engine.patchEnrichments(accountId: accountId, items: items, persistableVaultIds: persistableVaultIds)
        persist(accountId: accountId)
        bump()
    }

    func patchProfile(accountId: String, profile: FeedTasteProfile, rerankScopeKey: String? = nil, rerankAll: Bool = false) {
        guard !accountId.isEmpty, accountId != "local" else { return }
        ensureDiskHydrated(accountId: accountId)
        engine.patchProfile(
            accountId: accountId,
            profile: profile,
            rerankScopeKey: rerankScopeKey,
            rerankAll: rerankAll,
            nowMs: Repository.milliseconds()
        )
        persist(accountId: accountId)
        bump()
    }

    /// Ranks these spaces' feeds anew, all as of one moment: All feeds goes by the latest of theirs, which would otherwise
    /// change, and its order with it, as the space ranked last locks.
    func rankAgain(accountId: String, vaultIds: [String], profile: FeedTasteProfile) {
        guard !accountId.isEmpty, accountId != "local", !vaultIds.isEmpty else { return }
        ensureDiskHydrated(accountId: accountId)
        let now = Repository.milliseconds()
        for id in vaultIds { engine.patchProfile(accountId: accountId, profile: profile, rerankScopeKey: id, nowMs: now) }
        persist(accountId: accountId)
        bump()
    }

    /// Once a suggested board is followed, it's no longer suggested anywhere.
    func forgetDiscovery(accountId: String, board: String) {
        engine.forgetDiscovery(accountId: accountId, board: board)
        bump()
    }

    func patchVote(accountId: String, cardId: String, vote: Int, vaultId: String? = nil, profile: FeedTasteProfile? = nil) {
        guard !accountId.isEmpty, accountId != "local", !cardId.isEmpty else { return }
        ensureDiskHydrated(accountId: accountId)
        engine.patchVote(accountId: accountId, cardId: cardId, vote: vote, vaultId: vaultId, profile: profile)
        persist(accountId: accountId)
        bump()
    }

    func patchSaved(accountId: String, cardId: String, savedAt: Int64, vaultId: String? = nil) {
        guard !accountId.isEmpty, accountId != "local", !cardId.isEmpty else { return }
        ensureDiskHydrated(accountId: accountId)
        engine.patchSaved(accountId: accountId, cardId: cardId, savedAt: savedAt, vaultId: vaultId)
        persist(accountId: accountId)
        bump()
    }

    func clearForVault(accountId: String, vaultId: String) {
        guard !accountId.isEmpty, accountId != "local", !vaultId.isEmpty else { return }
        ensureDiskHydrated(accountId: accountId)
        let prefix = "\(accountId):\(vaultId)"
        for key in Array(inflight.keys) where key == prefix || key.hasPrefix("\(prefix):") {
            inflight.removeValue(forKey: key)?.task.cancel()
        }
        engine.clearForVault(accountId: accountId, vaultId: vaultId)
        persist(accountId: accountId)
        bump()
    }

    func pruneMismatchedSpaceLangs(accountId: String, spaceSummaryLangByVault: [String: String]) {
        guard !accountId.isEmpty, accountId != "local" else { return }
        ensureDiskHydrated(accountId: accountId)
        let prefix = "\(accountId):"
        for key in Array(inflight.keys) where key.hasPrefix(prefix) {
            let rest = String(key.dropFirst(prefix.count))
            let parts = rest.split(separator: ":", maxSplits: 1, omittingEmptySubsequences: false).map(String.init)
            let vid = parts[0]
            let inflightLang = parts.count > 1 ? parts[1] : ""
            if let liveRaw = spaceSummaryLangByVault[vid] {
                let expected = FeedDigest.canonicalFeedLang(liveRaw)
                if inflightLang != expected {
                    inflight.removeValue(forKey: key)?.task.cancel()
                }
            }
        }
        if engine.pruneMismatchedSpaceLangs(accountId: accountId, spaceSummaryLangByVault: spaceSummaryLangByVault) {
            persist(accountId: accountId)
            bump()
        }
    }

    /// Drops what's kept of spaces that are locked or no longer allow feed AI, and from the device what isn't in `openVaultIds`:
    /// a space given a PIN keeps its summaries in memory while it's unlocked, but not on disk.
    func pruneIneligible(accountId: String, eligibleVaultIds: Set<String>, openVaultIds open: Set<String>) {
        guard !accountId.isEmpty, accountId != "local" else { return }
        ensureDiskHydrated(accountId: accountId)
        let prefix = "\(accountId):"
        for key in Array(inflight.keys) where key.hasPrefix(prefix) {
            let rest = String(key.dropFirst(prefix.count))
            let vid = rest.split(separator: ":", maxSplits: 1).first.map(String.init) ?? rest
            if !eligibleVaultIds.contains(vid) {
                inflight.removeValue(forKey: key)?.task.cancel()
            }
        }
        let openChanged = openVaultIds.updateValue(open, forKey: accountId) != open
        let pruned = engine.pruneIneligible(accountId: accountId, eligibleVaultIds: eligibleVaultIds)
        if openChanged || pruned { persist(accountId: accountId) }
        if pruned { bump() }
    }

    func clearMemoryOnLock(accountId: String, lockedVaultIds: Set<String>, spaceOf: (String) -> String? = { _ in nil }) {
        guard !lockedVaultIds.isEmpty else { return }
        FeedOrders.forget(spaces: lockedVaultIds, spaceOf: spaceOf)
        for entry in inflight.values { entry.task.cancel() }
        inflight.removeAll()
        if !accountId.isEmpty, accountId != "local" {
            ensureDiskHydrated(accountId: accountId)
            for vid in lockedVaultIds {
                engine.clearForVault(accountId: accountId, vaultId: vid)
            }
            persist(accountId: accountId)
        }
        engine.clearMemoryOnLock(lockedVaultIds: lockedVaultIds)
        bump()
    }

    /// Drops only in-memory scopes & tasks (keeping persisted per-account disk caches intact across cold starts).
    func clearMemory() {
        FeedOrders.forgetAll()
        for entry in inflight.values { entry.task.cancel() }
        inflight.removeAll()
        engine.clear()
        hydratedAccounts.removeAll()
        bump()
    }

    func clear(accountId: String? = nil) {
        FeedOrders.forgetAll()
        if let accountId {
            for key in Array(inflight.keys) where key.hasPrefix("\(accountId):") {
                inflight.removeValue(forKey: key)?.task.cancel()
            }
            engine.clear(accountId: accountId)
            openVaultIds.removeValue(forKey: accountId)
            hydratedAccounts.remove(accountId)
            UserDefaults.standard.removeObject(forKey: Self.storageKey(for: accountId))
        } else {
            for entry in inflight.values { entry.task.cancel() }
            inflight.removeAll()
            let prefix = Self.storageKeyPrefix
            for key in UserDefaults.standard.dictionaryRepresentation().keys where key.hasPrefix(prefix) {
                UserDefaults.standard.removeObject(forKey: key)
            }
            engine.clear()
            openVaultIds.removeAll()
            hydratedAccounts.removeAll()
        }
        bump()
    }
}

// MARK: - Per-Account Auto-Summarize Prefs & Post Summary Cache (`src/ui/feedAutoSummarizePrefs.ts`)

struct FeedAutoSummarizePrefs: Equatable, Sendable {
    var autoSummarizePosts: Bool = false
    var autoSummarizePostSources: [String] = []
    var autoSummarizeComments: Bool = false
    var autoSummarizeSources: [String] = []
    var lang: String = ""

    static func merge(prev: FeedAutoSummarizePrefs?, from profile: FeedTasteProfile) -> FeedAutoSummarizePrefs {
        FeedAutoSummarizePrefs(
            autoSummarizePosts: profile.autoSummarizePosts ?? prev?.autoSummarizePosts ?? false,
            autoSummarizePostSources: profile.autoSummarizePostSources.map { FeedDigest.sanitizeSourceKeyList($0) }
                ?? prev?.autoSummarizePostSources ?? [],
            autoSummarizeComments: profile.autoSummarizeComments ?? prev?.autoSummarizeComments ?? false,
            autoSummarizeSources: profile.autoSummarizeSources.map { FeedDigest.sanitizeSourceKeyList($0) }
                ?? prev?.autoSummarizeSources ?? [],
            lang: profile.lang
        )
    }

    var resolvedLang: String {
        lang.isEmpty ? TranslationCore.deviceLanguage() : lang
    }
}

@MainActor
@Observable
final class FeedAutoSummarizeStore {
    static let shared = FeedAutoSummarizeStore()

    private static let prefsTTLSeconds: TimeInterval = 5 * 60
    private static let maxCachedCardAi = 500

    private struct PrefsEntry {
        let prefs: FeedAutoSummarizePrefs
        let fetchedAt: Date
    }

    private struct CardAiCache {
        var byCardId: [String: FeedCardAi] = [:]
        var order: [String] = []
    }

    private struct InflightEntry {
        let token: UInt64
        let task: Task<FeedAutoSummarizePrefs?, Never>
    }

    /// Bumped whenever preferences or cached summaries mutate so observing views re-evaluate immediately.
    private(set) var revision: UInt64 = 0

    @ObservationIgnored private var prefsByAccount: [String: PrefsEntry] = [:]
    @ObservationIgnored private var inflightByAccount: [String: InflightEntry] = [:]
    @ObservationIgnored private var cardAiByAccount: [String: CardAiCache] = [:]
    @ObservationIgnored private var mutationVersion: UInt64 = 0
    @ObservationIgnored private var nextInflightToken: UInt64 = 0

    private func bump() {
        revision &+= 1
    }

    func prefs(for accountId: String) -> FeedAutoSummarizePrefs? {
        guard !accountId.isEmpty, accountId != "local" else { return nil }
        return prefsByAccount[accountId]?.prefs
    }

    func updatePrefs(accountId: String, profile: FeedTasteProfile) {
        guard !accountId.isEmpty, accountId != "local" else { return }
        mutationVersion &+= 1
        inflightByAccount.removeValue(forKey: accountId)?.task.cancel()
        let prev = prefsByAccount[accountId]?.prefs
        let next = FeedAutoSummarizePrefs.merge(prev: prev, from: profile)
        if let prev, !TranslationCore.sameLanguageCode(prev.lang, next.lang) && prev.lang != next.lang {
            cardAiByAccount.removeValue(forKey: accountId)
        }
        prefsByAccount[accountId] = PrefsEntry(prefs: next, fetchedAt: Date())
        bump()
    }

    func ensurePrefsLoaded(accountId: String, api: ServerAPI) async -> FeedAutoSummarizePrefs? {
        guard !accountId.isEmpty, accountId != "local", api.token != nil else { return nil }
        if let cached = prefsByAccount[accountId], Date().timeIntervalSince(cached.fetchedAt) < Self.prefsTTLSeconds {
            return cached.prefs
        }
        if let inflight = inflightByAccount[accountId] {
            return await inflight.task.value
        }
        let startVersion = mutationVersion
        nextInflightToken &+= 1
        let token = nextInflightToken
        let task = Task<FeedAutoSummarizePrefs?, Never> { @MainActor [weak self] in
            defer {
                if self?.inflightByAccount[accountId]?.token == token {
                    self?.inflightByAccount.removeValue(forKey: accountId)
                }
            }
            do {
                let res = try await api.fetchFeedDigest(limit: 1, privateSpaces: [])
                guard let self, !Task.isCancelled else { return nil }
                if self.mutationVersion != startVersion {
                    return self.prefsByAccount[accountId]?.prefs
                }
                let prev = self.prefsByAccount[accountId]?.prefs
                let next = FeedAutoSummarizePrefs.merge(prev: nil, from: res.profile)
                if let prev, prev.lang != next.lang {
                    self.cardAiByAccount.removeValue(forKey: accountId)
                }
                self.prefsByAccount[accountId] = PrefsEntry(prefs: next, fetchedAt: Date())
                self.bump()
                return next
            } catch {
                return self?.prefsByAccount[accountId]?.prefs
            }
        }
        inflightByAccount[accountId] = InflightEntry(token: token, task: task)
        return await task.value
    }

    func cachedCardAi(accountId: String, cardId: String, expectedLang: String?) -> FeedCardAi? {
        guard !accountId.isEmpty, accountId != "local", !cardId.isEmpty else { return nil }
        guard let entry = cardAiByAccount[accountId]?.byCardId[cardId] else { return nil }
        if let expectedLang, !expectedLang.isEmpty, !entry.lang.isEmpty,
           !TranslationCore.sameLanguageCode(entry.lang, expectedLang) {
            return nil
        }
        return entry
    }

    func putCachedCardAiBatch(accountId: String, items: [FeedCardAi]) {
        guard !accountId.isEmpty, accountId != "local", !items.isEmpty else { return }
        var cache = cardAiByAccount[accountId] ?? CardAiCache()
        var changed = false
        for item in items {
            guard !item.cardId.isEmpty, !item.summary.isEmpty else { continue }
            if cache.byCardId[item.cardId] != nil {
                cache.order.removeAll { $0 == item.cardId }
            }
            cache.byCardId[item.cardId] = item
            cache.order.append(item.cardId)
            changed = true
        }
        while cache.order.count > Self.maxCachedCardAi {
            let oldest = cache.order.removeFirst()
            cache.byCardId.removeValue(forKey: oldest)
        }
        cardAiByAccount[accountId] = cache
        if changed { bump() }
    }

    func clearForVault(accountId: String, vaultId: String) {
        guard !accountId.isEmpty, accountId != "local", !vaultId.isEmpty else { return }
        guard var cache = cardAiByAccount[accountId] else { return }
        let removeSet = Set(cache.byCardId.values.filter { $0.vaultId == vaultId }.map(\.cardId))
        guard !removeSet.isEmpty else { return }
        for id in removeSet { cache.byCardId.removeValue(forKey: id) }
        cache.order.removeAll { removeSet.contains($0) }
        cardAiByAccount[accountId] = cache
        bump()
    }

    func purgeLockedVaults(_ lockedIds: Set<String>) {
        guard !lockedIds.isEmpty else { return }
        var changed = false
        for (acc, var cache) in cardAiByAccount {
            let toRemove = cache.byCardId.values.filter { lockedIds.contains($0.vaultId) }.map(\.cardId)
            guard !toRemove.isEmpty else { continue }
            let removeSet = Set(toRemove)
            for id in removeSet { cache.byCardId.removeValue(forKey: id) }
            cache.order.removeAll { removeSet.contains($0) }
            cardAiByAccount[acc] = cache
            changed = true
        }
        if changed { bump() }
    }

    func clear(accountId: String? = nil) {
        mutationVersion &+= 1
        if let accountId {
            inflightByAccount.removeValue(forKey: accountId)?.task.cancel()
            prefsByAccount.removeValue(forKey: accountId)
            cardAiByAccount.removeValue(forKey: accountId)
        } else {
            for entry in inflightByAccount.values { entry.task.cancel() }
            inflightByAccount.removeAll()
            prefsByAccount.removeAll()
            cardAiByAccount.removeAll()
        }
        bump()
    }
}

// MARK: - In-Post AI Summary View (`src/ui/FeedPostAiSummary.tsx`)

struct ManualPostSummaryTrigger: Equatable {
    let cardId: String
    let seq: Int
}

struct FeedPostAiSummaryStatus: Equatable {
    var hasSummary: Bool = false
    var summarizing: Bool = false
}

struct FeedPostAiSummaryView: View {
    @Environment(AppModel.self) private var model
    let card: Card
    let cloudAiAllowed: Bool
    var manualTrigger: ManualPostSummaryTrigger? = nil
    var onStatusChange: ((FeedPostAiSummaryStatus) -> Void)? = nil

    @State private var ai: FeedCardAi?
    @State private var cached = false
    @State private var summarizing = false
    @State private var errorMessage: String?
    @State private var requestSeq = 0
    @State private var activeTask: Task<Void, Never>?
    @State private var autoSummarizedForCardId: String?
    @State private var lastHandledManualSeq = 0

    private var store: FeedAutoSummarizeStore { FeedAutoSummarizeStore.shared }
    private var vault: Vault? { model.vault(card.vaultId) }
    private var spaceSummaryLang: String {
        FeedDigest.canonicalFeedLang(vault?.chat?.feed?.summaryLang)
    }
    private var prefs: FeedAutoSummarizePrefs? {
        _ = store.revision
        return cloudAiAllowed ? store.prefs(for: model.accountId) : nil
    }
    private var resolvedLang: String {
        FeedDigest.resolveFeedCardSummaryLang(
            spaceSummaryLang: spaceSummaryLang,
            profileLang: prefs?.lang,
            browserLang: TranslationCore.deviceLanguage(),
            platform: card.feed?.platform,
            title: card.title,
            text: Doc.plainText(card.content),
            url: card.feed?.url
        )
    }
    private var bodyLength: Int {
        Doc.plainText(card.content).trimmingCharacters(in: .whitespacesAndNewlines).count
    }

    var body: some View {
        Group {
            if cloudAiAllowed {
                contentView
            }
        }
        .task(id: "\(model.accountId):\(card.id):\(cloudAiAllowed):\(spaceSummaryLang)") {
            resetForCurrentCard()
            guard cloudAiAllowed else { return }
            _ = await store.ensurePrefsLoaded(accountId: model.accountId, api: model.api)
            guard !Task.isCancelled else { return }
            syncCacheAndMaybeAutoSummarize()
        }
        .onChange(of: store.revision) { _, _ in
            guard cloudAiAllowed else { return }
            syncCacheAndMaybeAutoSummarize()
        }
        .onChange(of: model.lockEpoch) { _, _ in
            if !cloudAiAllowed {
                cancelAndClear()
            }
        }
        .onChange(of: manualTrigger) { _, trigger in
            guard cloudAiAllowed,
                  let trigger,
                  trigger.cardId == card.id,
                  trigger.seq > lastHandledManualSeq else { return }
            lastHandledManualSeq = trigger.seq
            startSummarize(force: false)
        }
        .onChange(of: ai?.summary) { _, _ in notifyStatus() }
        .onChange(of: summarizing) { _, _ in notifyStatus() }
        .onDisappear {
            activeTask?.cancel()
            activeTask = nil
        }
    }

    @ViewBuilder
    private var contentView: some View {
        if summarizing && (ai?.summary.isEmpty ?? true) {
            HStack(spacing: 8) {
                ProgressView().controlSize(.small)
                Text("Summarizing post…")
                    .font(.caption)
                    .foregroundStyle(Theme.muted)
                Spacer()
            }
            .padding(10)
            .background(Theme.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(Theme.line, lineWidth: 1))
        } else if let errorMessage, (ai?.summary.isEmpty ?? true) {
            HStack(spacing: 8) {
                Text(errorMessage)
                    .font(.caption)
                    .foregroundStyle(Theme.alert)
                Spacer()
                Button("Retry") { startSummarize(force: false) }
                    .font(.caption.weight(.medium))
                    .buttonStyle(.bordered)
                    .controlSize(.small)
            }
            .padding(10)
            .background(Theme.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(Theme.alert.opacity(0.35), lineWidth: 1))
        } else if let ai, !ai.summary.isEmpty {
            VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 6) {
                    Label("AI post summary", systemImage: "sparkles")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(Theme.accent)
                    Spacer()
                    if cached {
                        Text("Cached")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(Theme.muted)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(Theme.sunken, in: Capsule())
                            .help("Loaded from cache (0 AI quota used)")
                    }
                    Button(summarizing ? "Refreshing…" : "Refresh") {
                        startSummarize(force: true)
                    }
                    .font(.caption2.weight(.medium))
                    .buttonStyle(.borderless)
                    .disabled(summarizing)
                    .accessibilityLabel("Refresh post summary")
                    .help("Regenerate fresh post summary")
                }

                Text(ai.summary)
                    .font(.callout.weight(.medium))
                    .foregroundStyle(Theme.text)
                    .textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)

                if let detail = ai.detailSummary?.trimmingCharacters(in: .whitespacesAndNewlines), !detail.isEmpty {
                    Divider()
                        .overlay(Theme.accent.opacity(0.2))
                    Text(detail)
                        .font(.callout)
                        .foregroundStyle(Theme.text.opacity(0.92))
                        .lineSpacing(3)
                        .textSelection(.enabled)
                        .fixedSize(horizontal: false, vertical: true)
                }

                if !ai.labels.isEmpty {
                    FlowLayout(spacing: 5, fits: true) {
                        ForEach(Array(ai.labels.prefix(4)), id: \.self) { lbl in
                            Text("#\(lbl)")
                                .font(.caption2.weight(.medium))
                                .foregroundStyle(Theme.muted)
                                .padding(.horizontal, 7)
                                .padding(.vertical, 2)
                                .background(Theme.sunken, in: Capsule())
                        }
                    }
                }

                if let errorMessage {
                    Text(errorMessage)
                        .font(.caption)
                        .foregroundStyle(Theme.alert)
                }
            }
            .padding(12)
            .background(Theme.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(Theme.accent.opacity(0.35), lineWidth: 1))
            .accessibilityElement(children: .contain)
            .accessibilityLabel("AI post summary")
        }
    }

    private func notifyStatus() {
        onStatusChange?(FeedPostAiSummaryStatus(
            hasSummary: !(ai?.summary.isEmpty ?? true),
            summarizing: summarizing
        ))
    }

    private func cancelAndClear() {
        requestSeq &+= 1
        activeTask?.cancel()
        activeTask = nil
        ai = nil
        cached = false
        summarizing = false
        errorMessage = nil
        autoSummarizedForCardId = nil
        notifyStatus()
    }

    private func resetForCurrentCard() {
        requestSeq &+= 1
        activeTask?.cancel()
        activeTask = nil
        autoSummarizedForCardId = nil
        summarizing = false
        errorMessage = nil
        if cloudAiAllowed, let pre = store.cachedCardAi(accountId: model.accountId, cardId: card.id, expectedLang: resolvedLang) {
            ai = pre
            cached = true
        } else {
            ai = nil
            cached = false
        }
        notifyStatus()
    }

    private func syncCacheAndMaybeAutoSummarize() {
        guard cloudAiAllowed else { return }
        if let current = ai, !current.lang.isEmpty,
           !TranslationCore.sameLanguageCode(current.lang, resolvedLang) {
            let match = store.cachedCardAi(accountId: model.accountId, cardId: card.id, expectedLang: resolvedLang)
            ai = match
            cached = match != nil
            if match == nil { autoSummarizedForCardId = nil }
        } else if ai == nil, let pre = store.cachedCardAi(accountId: model.accountId, cardId: card.id, expectedLang: resolvedLang) {
            ai = pre
            cached = true
        }

        guard !summarizing,
              (ai?.summary.isEmpty ?? true),
              autoSummarizedForCardId != card.id,
              let prefs else { return }
        if FeedDigest.shouldAutoSummarizePost(
            autoSummarizePosts: prefs.autoSummarizePosts,
            autoSummarizePostSources: prefs.autoSummarizePostSources,
            feed: card.feed,
            textLength: bodyLength
        ) {
            startSummarize(force: false)
        }
    }

    private func startSummarize(force: Bool) {
        guard cloudAiAllowed, !summarizing else { return }
        let targetCardId = card.id
        let targetVaultId = card.vaultId
        let targetAccountId = model.accountId
        let targetLang = resolvedLang
        requestSeq &+= 1
        let seq = requestSeq
        autoSummarizedForCardId = targetCardId
        summarizing = true
        errorMessage = nil
        notifyStatus()

        activeTask?.cancel()
        activeTask = Task { @MainActor in
            defer {
                if seq == requestSeq {
                    activeTask = nil
                    if card.id == targetCardId && model.accountId == targetAccountId {
                        summarizing = false
                        notifyStatus()
                    }
                }
            }
            do {
                let res = try await model.api.enrichFeedDigest(
                    cardIds: [targetCardId],
                    vaultId: targetVaultId,
                    lang: targetLang,
                    maxItems: 1,
                    force: force
                )
                guard !Task.isCancelled,
                      seq == requestSeq,
                      card.id == targetCardId,
                      model.accountId == targetAccountId,
                      cloudAiAllowed else { return }
                if let match = res.enriched.first(where: { $0.cardId == targetCardId }), !match.summary.isEmpty {
                    ai = match
                    cached = (res.cacheHits ?? 0) > 0 && (res.freshCount ?? 0) == 0
                    store.putCachedCardAiBatch(accountId: targetAccountId, items: [match])
                    if let v = model.vault(targetVaultId),
                       FeedDigestCacheEngine.isVaultEligible(v, lockedVaults: model.lockedVaults) {
                        FeedDigestCacheStore.shared.patchEnrichments(
                            accountId: targetAccountId,
                            items: [match],
                            persistableVaultIds: [targetVaultId]
                        )
                    }
                } else {
                    errorMessage = "Could not generate a summary for this post."
                }
            } catch {
                guard !Task.isCancelled,
                      seq == requestSeq,
                      card.id == targetCardId,
                      model.accountId == targetAccountId,
                      cloudAiAllowed else { return }
                errorMessage = PttFeeds.friendlyError(error, fallback: "Could not summarize this post.")
            }
        }
    }
}

@MainActor
@Observable
final class ShortMediaGroupCoordinator {
    struct Broadcast: Equatable {
        let id: UUID
        let password: String
        let verified: Bool
        let sourceUrl: String
    }

    private(set) var lockedUrls: Set<String> = []
    private(set) var verifiedPasswords: [String] = []
    private(set) var latestBroadcast: Broadcast?

    var lockedCount: Int { lockedUrls.count }

    func setLocked(_ canonicalUrl: String, locked: Bool) {
        if locked {
            lockedUrls.insert(canonicalUrl)
        } else {
            lockedUrls.remove(canonicalUrl)
        }
    }

    func broadcastPassword(_ password: String, verified: Bool, from sourceUrl: String) {
        let clean = password.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty else { return }
        if verified {
            verifiedPasswords.removeAll { $0 == clean }
            verifiedPasswords.insert(clean, at: 0)
            if verifiedPasswords.count > 5 { verifiedPasswords = Array(verifiedPasswords.prefix(5)) }
        }
        latestBroadcast = Broadcast(id: UUID(), password: clean, verified: verified, sourceUrl: sourceUrl)
    }
}

// MARK: - PTT ANSI Palette (`src/ui/styles.css`)

enum PttAnsiPalette {
    static func style(for attrs: PttStyleAttrs, scheme: ColorScheme) -> (fg: Color?, bg: Color?, weight: Font.Weight?) {
        let isDark = scheme == .dark
        let hl = attrs.hl == true

        // With ANSI background b0..b7
        if let bg = attrs.bg {
            let bgColor: Color
            let defaultFg: Color
            switch bg {
            case "b0": bgColor = hex(0x18181B); defaultFg = hex(0xF4F4F5)
            case "b1": bgColor = hex(0x991B1B); defaultFg = hex(0xFEF2F2)
            case "b2": bgColor = hex(0x166534); defaultFg = hex(0xF0FDF4)
            case "b3": bgColor = hex(0x854D0E); defaultFg = hex(0xFEFCE8)
            case "b4": bgColor = hex(0x1E40AF); defaultFg = hex(0xEFF6FF)
            case "b5": bgColor = hex(0x7E22CE); defaultFg = hex(0xFAF5FF)
            case "b6": bgColor = hex(0x155E75); defaultFg = hex(0xECFEFF)
            case "b7": bgColor = hex(isDark ? 0xE4E4E7 : 0xE5E2D9); defaultFg = hex(0x18181B)
            default: bgColor = Theme.sunken; defaultFg = Theme.text
            }

            let fgColor: Color
            if let fg = attrs.fg {
                if bg == "b7" {
                    switch fg {
                    case "f0": fgColor = hex(0x111827)
                    case "f1": fgColor = hex(0xB91C1C)
                    case "f2": fgColor = hex(0x15803D)
                    case "f3": fgColor = hex(0x9A5B08)
                    case "f4": fgColor = hex(0x1D4ED8)
                    case "f5": fgColor = hex(0x86198F)
                    case "f6": fgColor = hex(0x0E7490)
                    default: fgColor = defaultFg
                    }
                } else {
                    switch fg {
                    case "f0": fgColor = hex(0xE4E4E7)
                    case "f1": fgColor = hex(0xFCA5A5)
                    case "f2": fgColor = hex(0x86EFAC)
                    case "f3": fgColor = hex(0xFDE047)
                    case "f4": fgColor = hex(0x93C5FD)
                    case "f5": fgColor = hex(0xF0ABFC)
                    case "f6": fgColor = hex(0x67E8F9)
                    case "f7": fgColor = hex(0xFFFFFF)
                    default: fgColor = defaultFg
                    }
                }
            } else {
                fgColor = defaultFg
            }
            return (fgColor, bgColor, hl ? .semibold : nil)
        }

        // Without ANSI background
        if let fg = attrs.fg {
            switch fg {
            case "f0":
                if hl { return (hex(isDark ? 0xA1A7B3 : 0x525866), nil, .medium) }
                return (Theme.muted, Theme.sunken, nil)
            case "f1": return (hex(hl ? (isDark ? 0xFF6B6B : 0xDC2626) : (isDark ? 0xF87171 : 0xB91C1C)), nil, hl ? .semibold : nil)
            case "f2": return (hex(hl ? (isDark ? 0x6EE7B7 : 0x14532D) : (isDark ? 0x4ADE80 : 0x15803D)), nil, hl ? .semibold : nil)
            case "f3": return (hex(hl ? (isDark ? 0xFDE047 : 0xB45309) : (isDark ? 0xEAB308 : 0x9A5B08)), nil, hl ? .semibold : nil)
            case "f4": return (hex(hl ? (isDark ? 0x93C5FD : 0x2563EB) : (isDark ? 0x60A5FA : 0x1D4ED8)), nil, hl ? .semibold : nil)
            case "f5": return (hex(hl ? (isDark ? 0xF0ABFC : 0xA21CAF) : (isDark ? 0xE879F9 : 0x86198F)), nil, hl ? .semibold : nil)
            case "f6": return (hex(hl ? (isDark ? 0x67E8F9 : 0x155E75) : (isDark ? 0x22D3EE : 0x0E7490)), nil, hl ? .semibold : nil)
            case "f7": return (hex(hl ? 0xFFFFFF : 0xF8FAFC), nil, hl ? .semibold : nil)
            default: return (nil, nil, hl ? .semibold : nil)
            }
        }

        // Lone hl: bold default text
        if hl { return (nil, nil, .bold) }
        return (nil, nil, nil)
    }

    static func hex(_ value: UInt32) -> Color {
        Color(
            red: Double((value >> 16) & 0xFF) / 255.0,
            green: Double((value >> 8) & 0xFF) / 255.0,
            blue: Double(value & 0xFF) / 255.0
        )
    }

    static let viralPurple = Theme.color(0x7C3AED, 0xC4B5FD)
}

// MARK: - Feed Avatar (`FeedAvatar.tsx`)

struct FeedAvatarView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.colorScheme) private var scheme
    let name: String
    var seed: String? = nil
    var gender: DcardGender? = nil
    var avatarUrl: String? = nil
    var size: CGFloat = 36
    var allowProxy: Bool = false

    @State private var loadedImage: CGImage?
    @State private var loadedForUrl: String?

    private static let senderColors: [Color] = [
        Theme.color(0xC62828, 0xF87171),
        Theme.color(0xC2410C, 0xFB923C),
        Theme.color(0x6D28D9, 0xA78BFA),
        Theme.color(0x15803D, 0x4ADE80),
        Theme.color(0x0E7490, 0x22D3EE),
        Theme.color(0x1D4ED8, 0x60A5FA),
        Theme.color(0xBE185D, 0xF472B6),
    ]

    private var palette: (fg: Color, bg: Color, border: Color) {
        let isDark = scheme == .dark
        switch gender {
        case .M:
            return (
                PttAnsiPalette.hex(isDark ? 0x7CC0FF : 0x1D6FD6),
                isDark ? Color(red: 59 / 255, green: 130 / 255, blue: 246 / 255, opacity: 0.2) : PttAnsiPalette.hex(0xE6F1FE),
                isDark ? Color(red: 96 / 255, green: 165 / 255, blue: 250 / 255, opacity: 0.34) : PttAnsiPalette.hex(0xBFD9FB)
            )
        case .F:
            return (
                PttAnsiPalette.hex(isDark ? 0xF9A8C6 : 0xD63B73),
                isDark ? Color(red: 236 / 255, green: 72 / 255, blue: 153 / 255, opacity: 0.2) : PttAnsiPalette.hex(0xFDEAF1),
                isDark ? Color(red: 244 / 255, green: 114 / 255, blue: 182 / 255, opacity: 0.34) : PttAnsiPalette.hex(0xF8C2D6)
            )
        case .D, .none:
            let idx = FeedDisplay.senderColorIndex(seed ?? name)
            let c = Self.senderColors[idx % Self.senderColors.count]
            return (c, c.opacity(0.15), c.opacity(0.28))
        }
    }

    var body: some View {
        let colors = palette
        let isAnonymousGender = (gender == .M || gender == .F) && FeedDisplay.isGenericAnonymousAuthor(name)
        let activeImage = loadedForUrl == avatarUrl ? loadedImage : nil
        ZStack {
            // Keep the fallback underlay behind the image until decoded so there is zero broken-image flash.
            if activeImage == nil {
                Circle()
                    .fill(colors.bg)
                    .overlay(Circle().strokeBorder(colors.border, lineWidth: 1))
                if isAnonymousGender {
                    Image(systemName: "person.fill")
                        .font(.system(size: size * 0.48, weight: .medium))
                        .foregroundStyle(colors.fg)
                } else {
                    Text(FeedDisplay.avatarInitial(name))
                        .font(.system(size: size * 0.44, weight: .semibold))
                        .foregroundStyle(colors.fg)
                        .accessibilityHidden(true)
                }
            }
            if let activeImage {
                Image(decorative: activeImage, scale: 1.0)
                    .resizable()
                    .aspectRatio(contentMode: .fill)
                    .frame(width: size, height: size)
                    .clipShape(Circle())
                    .overlay(Circle().strokeBorder(colors.border.opacity(0.6), lineWidth: 0.75))
            }
        }
        .frame(width: size, height: size)
        .task(id: "\(avatarUrl ?? "")|\(allowProxy)") {
            let targetUrl = avatarUrl
            loadedImage = nil
            loadedForUrl = nil
            guard let safeUrl = DcardFeeds.sanitizeAvatarURL(targetUrl) else { return }
            let api = allowProxy && !model.viewOnly ? model.api : nil
            let loaded = await PttCommentThumbLoader.shared.load(url: safeUrl, proxyAPI: api)
            guard !Task.isCancelled, avatarUrl == targetUrl else { return }
            loadedImage = loaded
            loadedForUrl = targetUrl
        }
    }
}

// MARK: - Remote Feed Image with Proxy & Megapx Fallback + Lightbox

struct FeedRemoteImageView: View {
    @Environment(AppModel.self) private var model
    let urlString: String
    var allowProxy: Bool = true
    var maxHeight: CGFloat = 340
    var compactThumb: Bool = false
    /// Fills its place in a grid, 4 by 3.
    var fillsTile: Bool = false
    /// An opened post's photo: whole, across the column, and no bigger than it is.
    var inPost: Bool = false
    var stickerMaxEdge: CGFloat = 160
    /// Those it's paged with in the viewer, or nil for all of its post's.
    var among: [String]? = nil
    var onTapImage: ((FeedPhotoPress) -> Void)? = nil

    @State private var cgImage: CGImage?
    @State private var failed = false

    private var isSticker: Bool {
        FeedDisplay.isDcardStickerUrl(urlString)
    }

    var body: some View {
        Group {
            if let cgImage {
                let img = Image(decorative: cgImage, scale: 1.0)
                if isSticker {
                    img
                        .resizable()
                        .aspectRatio(contentMode: .fit)
                        .frame(maxWidth: stickerMaxEdge, maxHeight: stickerMaxEdge, alignment: .leading)
                        .contentShape(Rectangle())
                        .accessibilityLabel("View sticker")
                        .onTapGesture { onTapImage?(FeedPhotoPress(url: urlString, among: among)) }
                } else if fillsTile {
                    Color.clear
                        .aspectRatio(4 / 3, contentMode: .fit)
                        .overlay { img.resizable().aspectRatio(contentMode: .fill) }
                        .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                        .contentShape(Rectangle())
                        .onTapGesture { onTapImage?(FeedPhotoPress(url: urlString, among: among)) }
                } else if compactThumb {
                    img
                        .resizable()
                        .aspectRatio(contentMode: .fill)
                        .frame(width: 140, height: 100)
                        .clipped()
                        .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                        .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(Theme.line, lineWidth: 1))
                        .contentShape(Rectangle())
                        .onTapGesture { onTapImage?(FeedPhotoPress(url: urlString, among: among)) }
                } else if inPost {
                    img
                        .resizable()
                        .aspectRatio(contentMode: .fit)
                        .frame(maxWidth: CGFloat(cgImage.width), maxHeight: 620)
                        .frame(maxWidth: .infinity)
                        .background(Theme.sunken)
                        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                        .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(Theme.line, lineWidth: 1))
                        .contentShape(Rectangle())
                        .onTapGesture { onTapImage?(FeedPhotoPress(url: urlString, among: among)) }
                } else {
                    img
                        .resizable()
                        .aspectRatio(contentMode: .fit)
                        .frame(maxWidth: .infinity, maxHeight: maxHeight, alignment: .leading)
                        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                        .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(Theme.line, lineWidth: 1))
                        .contentShape(Rectangle())
                        .onTapGesture { onTapImage?(FeedPhotoPress(url: urlString, among: among)) }
                }
            } else if failed, let safe = PttFeeds.safeHttpURL(urlString) {
                Link(destination: safe) {
                    Label(safe.host() ?? "Open image", systemImage: "photo")
                        .font(.caption)
                        .foregroundStyle(Theme.accent)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .background(Theme.sunken, in: RoundedRectangle(cornerRadius: 8))
                }
            } else if isSticker {
                Color.clear
                    .frame(width: min(stickerMaxEdge, 100), height: min(stickerMaxEdge, 100))
                    .overlay { ProgressView().controlSize(.small) }
            } else if fillsTile {
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .fill(Theme.sunken)
                    .aspectRatio(4 / 3, contentMode: .fit)
                    .overlay { ProgressView().controlSize(.small) }
            } else {
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .fill(Theme.sunken)
                    .frame(width: compactThumb ? 140 : nil, height: compactThumb ? 100 : 120)
                    .frame(maxWidth: compactThumb ? 140 : .infinity)
                    .overlay { ProgressView().controlSize(.small) }
            }
        }
        .task(id: urlString) {
            cgImage = nil
            failed = false
            let loaded = await FeedPhotos.image(urlString, pixels: pixels, proxy: allowProxy, model: model)
            guard !Task.isCancelled else { return }
            cgImage = loaded
            failed = loaded == nil
        }
    }

    /// Enough for how big it's shown.
    private var pixels: Int {
        if inPost { return PttCommentThumbLoader.postPixels }
        return compactThumb || fillsTile || isSticker ? PttCommentThumbLoader.thumbPixels : 1200
    }
}

// MARK: - YouTube Card (`FeedYouTubeEmbed.tsx`)

struct FeedYouTubeCardView: View {
    let info: YouTubeEmbedInfo
    var compact: Bool = false

    private var badgeText: String {
        let base = info.isShort ? "YouTube Shorts" : "YouTube"
        guard let s = info.startSeconds, s > 0 else { return base }
        let m = s / 60, sec = s % 60
        return "\(base) · \(m):\(String(format: "%02d", sec))"
    }

    var body: some View {
        if let dest = URL(string: info.canonicalUrl) {
            Link(destination: dest) {
                ZStack(alignment: .bottomLeading) {
                    FeedRemoteImageView(urlString: info.thumbnailUrl, allowProxy: false, maxHeight: compact ? 150 : 260)
                        .allowsHitTesting(false)
                    Color.black.opacity(0.22)
                    Image(systemName: "play.circle.fill")
                        .font(.system(size: compact ? 34 : 46))
                        .foregroundStyle(.white.opacity(0.95))
                        .shadow(radius: 6)
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                    HStack(spacing: 6) {
                        Text(badgeText)
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(.white)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 3)
                            .background(.black.opacity(0.65), in: Capsule())
                        Spacer()
                        Image(systemName: "arrow.up.right")
                            .font(.caption.weight(.bold))
                            .foregroundStyle(.white)
                            .padding(6)
                            .background(.black.opacity(0.55), in: Circle())
                    }
                    .padding(8)
                }
                .frame(maxWidth: compact ? 260 : 480)
                .frame(height: compact ? 146 : 240)
                .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(Theme.line, lineWidth: 1))
            }
            .buttonStyle(.plain)
        }
    }
}

// MARK: - Short Media Link Card (`ShortMediaLinkCard.tsx`)

struct ShortMediaLinkCardView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.openURL) private var openURL
    let link: ParsedShortMediaLink
    let allowServerPreview: Bool
    var postCreatedAt: Int64? = nil
    var compact: Bool = false
    var autoLoad: Bool = true
    var group: ShortMediaGroupCoordinator? = nil
    var onTapImage: ((FeedPhotoPress) -> Void)? = nil

    @State private var loading = false
    @State private var result: ShortMediaResolveResponse?
    @State private var errorMessage: String?
    @State private var passwordInput = ""
    @State private var showMedia = true
    @State private var expandedVideoUrl: URL?
    @State private var videoPlayer: AVPlayer?
    @State private var resolvedCanonicalUrl = ""

    private var metaLine: String? {
        guard let r = result else { return nil }
        var parts: [String] = []
        if let d = r.uploadDate, !d.isEmpty { parts.append(d) }
        if let s = r.fileSize, !s.isEmpty { parts.append(s) }
        let imgCount = (r.images ?? []).filter { FeedDisplay.cleanPublicHttpUrl($0) != nil }.count
        let vidCount = (r.videos ?? []).filter { FeedDisplay.cleanPublicHttpUrl($0) != nil }.count
        if imgCount > 0 { parts.append("\(imgCount) \(imgCount == 1 ? "photo" : "photos")") }
        if vidCount > 0 { parts.append("\(vidCount) \(vidCount == 1 ? "video" : "videos")") }
        if r.status != "ok", r.mediaKind == "video" { parts.append("Video") }
        if let exp = r.expiresText, !exp.isEmpty, r.reason != "expired" { parts.append("Expires \(exp)") }
        return parts.isEmpty ? nil : parts.joined(separator: " · ")
    }

    var body: some View {
        // Strict E2EE fail-closed invariant: encrypted vaults NEVER read cache or call /api/feeds/resolve-short-media.
        if !allowServerPreview {
            if let dest = URL(string: link.canonicalUrl) {
                Link(destination: dest) {
                    HStack(spacing: 6) {
                        Text(link.host)
                            .font(.caption2.weight(.semibold))
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(Theme.sunken, in: Capsule())
                        Text(link.displayPath)
                            .font(.caption)
                            .lineLimit(1)
                        Spacer(minLength: 4)
                        Image(systemName: "arrow.up.right")
                            .font(.caption2)
                    }
                    .foregroundStyle(Theme.accent)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 8)
                    .background(Theme.surface, in: RoundedRectangle(cornerRadius: 8))
                    .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(Theme.line, lineWidth: 1))
                }
                .buttonStyle(.plain)
            }
        } else {
            cardContent
                .task(id: link.canonicalUrl) {
                    guard resolvedCanonicalUrl != link.canonicalUrl else { return }
                    resolvedCanonicalUrl = link.canonicalUrl
                    result = nil
                    errorMessage = nil
                    videoPlayer?.pause()
                    videoPlayer = nil
                    expandedVideoUrl = nil
                    if let cached = await ShortMediaCache.shared.get(link.canonicalUrl) {
                        guard !Task.isCancelled, resolvedCanonicalUrl == link.canonicalUrl else { return }
                        applyResult(cached, isManual: false)
                        return
                    }
                    guard autoLoad else { return }
                    guard !Task.isCancelled, resolvedCanonicalUrl == link.canonicalUrl else { return }
                    guard await ShortMediaAutoQueue.shared.acquire() else { return }
                    var didNetwork = false
                    defer { ShortMediaAutoQueue.shared.release(spaceMs: didNetwork ? 280 : 0) }
                    guard !Task.isCancelled, resolvedCanonicalUrl == link.canonicalUrl else { return }
                    if let cached = await ShortMediaCache.shared.get(link.canonicalUrl) {
                        guard !Task.isCancelled, resolvedCanonicalUrl == link.canonicalUrl else { return }
                        applyResult(cached, isManual: false)
                        return
                    }
                    // Lazily inherit passwords verified by earlier cards right before our turn runs.
                    let extra = group?.verifiedPasswords ?? []
                    let dateCands = ShortMediaLink.buildDatePasswordCandidates(postCreatedAt: postCreatedAt)
                    var merged: [String] = []
                    for p in extra + dateCands where !merged.contains(p) { merged.append(p) }
                    didNetwork = true
                    await resolve(password: nil, candidates: Array(merged.prefix(4)), retryOnceOnTransient: true)
                }
                .onChange(of: group?.latestBroadcast) { _, broadcast in
                    guard let b = broadcast, b.sourceUrl != link.canonicalUrl else { return }
                    guard result?.status == "password_required" || (result == nil && !loading) else { return }
                    Task { await resolve(password: b.password, candidates: nil, fromBroadcast: true) }
                }
                .onDisappear {
                    group?.setLocked(link.canonicalUrl, locked: false)
                    videoPlayer?.pause()
                    videoPlayer = nil
                    expandedVideoUrl = nil
                }
        }
    }

    private var cardContent: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                Text(link.host)
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(Theme.accent)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(Theme.accentSoft, in: Capsule())
                if let dest = URL(string: link.canonicalUrl) {
                    Link(result?.title?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false ? result!.title! : link.displayPath, destination: dest)
                        .font(.caption.weight(.semibold))
                        .lineLimit(1)
                }
                if result?.reason == "expired" {
                    Text("Expired")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(Theme.alert)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 1)
                        .background(Theme.alert.opacity(0.14), in: Capsule())
                } else if let pwd = result?.unlockedWith, !pwd.isEmpty {
                    Text("Unlocked · \(pwd)")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(Color.green)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 1)
                        .background(Color.green.opacity(0.14), in: Capsule())
                }
                Spacer(minLength: 4)
                if loading {
                    ProgressView().controlSize(.small)
                } else if result?.status == "ok" {
                    Button(showMedia ? "Hide" : result?.mediaKind == "video" ? "Show video" : "Show media") { showMedia.toggle() }
                        .font(.caption)
                        .buttonStyle(.borderless)
                } else if result?.reason != "expired" {
                    Button(result?.status == "password_required" ? "Retry date" : "Load preview") {
                        Task { await resolve(password: nil, candidates: ShortMediaLink.buildDatePasswordCandidates(postCreatedAt: postCreatedAt)) }
                    }
                    .font(.caption)
                    .buttonStyle(.borderless)
                }
            }

            if let meta = metaLine {
                Text(meta).font(.caption2).foregroundStyle(Theme.muted)
            }
            if let desc = result?.description, !desc.isEmpty {
                Text(desc).font(.caption).foregroundStyle(Theme.text).lineLimit(3)
            }
            if loading {
                Text(passwordInput.isEmpty ? "Checking \(link.host) & trying date password…" : "Unlocking \(link.host)…")
                    .font(.caption)
                    .foregroundStyle(Theme.muted)
            } else if let errorMessage {
                Text(errorMessage).font(.caption).foregroundStyle(Theme.alert)
            }

            if result?.status == "password_required", !loading {
                VStack(alignment: .leading, spacing: 6) {
                    let wrong = result?.wrongPassword == true
                    Text(wrong ? "Incorrect password. Try another password." : result?.message.flatMap { $0.isEmpty ? nil : $0 } ?? "This link requires a password to view.")
                        .font(.caption)
                        .foregroundStyle(wrong ? Theme.alert : Theme.muted)
                    HStack(spacing: 8) {
                        // Plain TextField (never SecureField) matching Web's non-password input invariant.
                        TextField("Enter password (e.g. 1221)", text: $passwordInput)
                            .textFieldStyle(.roundedBorder)
                            .accessibilityLabel("Password for \(link.displayPath)")
                            .autocorrectionDisabled()
                            #if os(iOS)
                            .textInputAutocapitalization(.never)
                            #endif
                            .onSubmit { submitManualPassword() }
                        let lockedCount = group?.lockedCount ?? 1
                        Button(lockedCount > 1 ? "Unlock all (\(lockedCount))" : "Unlock") {
                            submitManualPassword()
                        }
                        .prominentOnAccent()
                        .controlSize(.small)
                        .disabled(passwordInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }
                    if let locked = group?.lockedCount, locked > 1 {
                        Text("Applies the same password to all \(locked) locked links in this entry.").font(.caption2).foregroundStyle(Theme.muted)
                    }
                }
            }

            if showMedia, result?.status == "ok", let r = result {
                let safeImages = (r.images ?? []).compactMap { FeedDisplay.cleanPublicHttpUrl($0) }
                let safeVideos = (r.videos ?? []).compactMap { FeedDisplay.cleanPublicHttpUrl($0) }
                // myppt.cc plays its videos only on its own page.
                if !safeVideos.isEmpty, link.host == "myppt.cc" {
                    Text("This video plays only on \(link.host).").font(.caption).foregroundStyle(Theme.muted)
                    openOnSiteButton
                } else if !safeVideos.isEmpty {
                    ForEach(safeVideos, id: \.self) { vidStr in
                        if let vidUrl = URL(string: vidStr) {
                            VStack(alignment: .leading, spacing: 4) {
                                if expandedVideoUrl == vidUrl, let player = videoPlayer {
                                    VideoPlayer(player: player)
                                        .frame(height: compact ? 180 : 260)
                                        .clipShape(RoundedRectangle(cornerRadius: 8))
                                } else {
                                    HStack(spacing: 8) {
                                        Button {
                                            videoPlayer?.pause()
                                            let player = AVPlayer(url: vidUrl)
                                            videoPlayer = player
                                            expandedVideoUrl = vidUrl
                                            player.play()
                                        } label: {
                                            Label("Play video", systemImage: "play.fill")
                                        }
                                        .prominentOnAccent()
                                        .controlSize(.small)
                                        Link("Open video ↗", destination: vidUrl)
                                            .font(.caption)
                                    }
                                }
                            }
                        }
                    }
                }
                if !safeImages.isEmpty {
                    FlowLayout(spacing: 8, fits: true) {
                        ForEach(safeImages, id: \.self) { imgUrl in
                            FeedRemoteImageView(
                                urlString: imgUrl,
                                allowProxy: allowServerPreview,
                                compactThumb: compact,
                                inPost: !compact,
                                among: safeImages,
                                onTapImage: onTapImage
                            )
                        }
                    }
                }
            } else if result?.status == "external_only", !loading, errorMessage == nil {
                Text(
                    result?.reason == "expired" ? "This \(link.host) link has expired or been removed."
                        : result?.message.flatMap { $0.isEmpty ? nil : $0 } ?? "Open \(link.host) directly to view."
                )
                .font(.caption)
                .foregroundStyle(Theme.muted)
                if result?.reason == "video" { openOnSiteButton }
            }
        }
        .padding(10)
        .background(Theme.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(Theme.line, lineWidth: 1))
    }

    /// Opens the link on its own site, with the date it's likely locked by copied to paste there.
    @ViewBuilder
    private var openOnSiteButton: some View {
        if let url = URL(string: link.canonicalUrl) {
            let password = ShortMediaLink.likelyPassword(
                unlockedWith: result?.unlockedWith, typed: passwordInput, uploadDate: result?.uploadDate, postCreatedAt: postCreatedAt
            )
            Button(password.map { "Open & unlock (\($0)) ↗" } ?? "Open on \(link.host) ↗") {
                if let password {
                    FeedClipboard.copy(password)
                    model.say("Copied date password \(password) — paste on \(link.host)")
                }
                openURL(url)
            }
            .font(.caption)
            .buttonStyle(.borderless)
        }
    }

    private func submitManualPassword() {
        let pwd = passwordInput.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !pwd.isEmpty, !loading else { return }
        group?.broadcastPassword(pwd, verified: false, from: link.canonicalUrl)
        Task { await resolve(password: pwd, candidates: nil) }
    }

    @MainActor
    private func resolve(password: String?, candidates: [String]?, fromBroadcast: Bool = false, retryOnceOnTransient: Bool = false) async {
        guard allowServerPreview, !model.viewOnly else { return }
        let targetUrl = link.canonicalUrl
        guard !ShortMediaLink.isDestructiveURL(targetUrl) else { return }
        loading = true
        errorMessage = nil
        defer { if targetUrl == link.canonicalUrl { loading = false } }
        let gen = await ShortMediaCache.shared.currentGeneration()
        guard !Task.isCancelled, targetUrl == link.canonicalUrl else { return }
        do {
            var res = try await model.api.resolveShortMedia(
                url: targetUrl,
                password: password,
                candidatePasswords: candidates
            )
            if retryOnceOnTransient && res.status == "external_only" && res.reason == "unreachable" && !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(900))
                if !Task.isCancelled && targetUrl == link.canonicalUrl {
                    if let retried = try? await model.api.resolveShortMedia(url: targetUrl, password: password, candidatePasswords: candidates) {
                        res = retried
                    }
                }
            }
            await ShortMediaCache.shared.set(targetUrl, response: res, expectedGeneration: gen)
            guard !Task.isCancelled, targetUrl == link.canonicalUrl else { return }
            applyResult(res, isManual: password != nil && !fromBroadcast)
        } catch {
            guard !Task.isCancelled, targetUrl == link.canonicalUrl else { return }
            errorMessage = PttFeeds.friendlyError(error, fallback: "Could not load short-media preview.")
        }
    }

    @MainActor
    private func applyResult(_ res: ShortMediaResolveResponse, isManual: Bool) {
        result = res
        let isLocked = res.status == "password_required"
        group?.setLocked(link.canonicalUrl, locked: isLocked)
        if res.status == "ok", let pwd = res.unlockedWith, !pwd.isEmpty {
            group?.broadcastPassword(pwd, verified: true, from: link.canonicalUrl)
            if isManual { passwordInput = "" }
        }
    }
}

// MARK: - Dcard Quoted Post Card (`DcardQuotedPostCard.tsx`)

struct DcardQuotedPostCardView: View {
    @Environment(AppModel.self) private var model
    @Environment(WindowState.self) private var window
    let quoted: DcardQuotedPost
    let vaultId: String
    var allowProxy: Bool = false

    private var syncedCard: Card? {
        let ext = "dcard:\(quoted.postId)"
        return model.index.live.first { c in
            guard c.vaultId == vaultId, let f = c.feed, f.isDcardPost else { return false }
            if f.externalId == ext { return true }
            if let u = f.url, DcardFeeds.parsePostURL(u)?.postId == quoted.postId { return true }
            return false
        }
    }

    var body: some View {
        let inSpace = syncedCard
        let content = VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 8) {
                FeedAvatarView(
                    name: quoted.author ?? quoted.forumName ?? "Dcard",
                    gender: quoted.gender,
                    avatarUrl: quoted.avatar,
                    size: 24,
                    allowProxy: allowProxy
                )
                HStack(spacing: 4) {
                    Text(quoted.author ?? "匿名").font(.caption.weight(.semibold)).foregroundStyle(Theme.text)
                    if let forum = quoted.forumName ?? quoted.forum.map({ DcardFeeds.forumDisplayName(alias: $0) }) {
                        Text("›").foregroundStyle(Theme.muted).accessibilityHidden(true)
                        Text(forum).foregroundStyle(Theme.muted)
                    }
                }
                .font(.caption)
                .lineLimit(1)
                Spacer(minLength: 4)
                Text(inSpace != nil ? "In Space" : "Dcard ↗")
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(inSpace != nil ? Theme.accent : Theme.muted)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 2)
                    .background(inSpace != nil ? Theme.accentSoft : Theme.sunken, in: Capsule())
            }
            Text(quoted.title)
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(Theme.text)
                .lineLimit(2)
            if let excerpt = quoted.excerpt, !excerpt.isEmpty {
                Text(excerpt)
                    .font(.caption)
                    .foregroundStyle(Theme.muted)
                    .lineLimit(3)
            }
            if (quoted.likeCount ?? 0) > 0 || (quoted.commentCount ?? 0) > 0 {
                HStack(spacing: 10) {
                    if let likes = quoted.likeCount, likes > 0 {
                        Label(DcardFeeds.formatCountLabel(likes), systemImage: "heart")
                    }
                    if let comments = quoted.commentCount, comments > 0 {
                        Label(DcardFeeds.formatCountLabel(comments), systemImage: "bubble.right")
                    }
                }
                .font(.caption2)
                .foregroundStyle(Theme.muted)
            }
        }
        .padding(10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Theme.sunken, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(Theme.line, lineWidth: 1))

        if let inSpace {
            Button {
                window.openEntry = inSpace.id
            } label: {
                content
            }
            .buttonStyle(.plain)
        } else if let url = PttFeeds.safeHttpURL(quoted.url) {
            Link(destination: url) { content }.buttonStyle(.plain)
        } else {
            content
        }
    }
}

// MARK: - Threads-Style Feed Space Card (`FeedStreamCardView`)

struct FeedStreamCardView: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(WindowState.self) private var window
    let card: Card
    let currentSpaceName: String?
    var muteReason: String? = nil
    var isSensitive: Bool = false
    var ai: FeedCardAi? = nil
    /// Its score and why, in the views that rank.
    var ranked: RankedFeedItem? = nil
    var place: Place = .alone
    /// For You says nothing when a like is taken back.
    var inForYou: Bool = false
    var isAiExpanded: Bool = false
    var generatingFullerSummary: Bool = false
    var onToggleAiExpanded: (() -> Void)? = nil
    var onGenerateFullerSummary: (() -> Void)? = nil
    var onFilterSource: (() -> Void)? = nil
    var onFilterCategory: ((String) -> Void)? = nil
    var onFilterTopic: ((String) -> Void)? = nil
    var onFilterLabel: ((String) -> Void)? = nil
    var onOpenDetail: ((_ scrollToComments: Bool) -> Void)? = nil
    /// Starts picking posts, from this one. Only in Latest.
    var onSelect: (() -> Void)? = nil

    /// On its own, at the head of a story, among the story's other posts, on the Visual Wall, or in Latest, which has no
    /// face, score or summary but the post's links.
    enum Place { case alone, story, related, wall, latest }

    @Environment(\.openURL) private var openURL
    @Environment(\.feedEdgeToEdge) private var edgeToEdge
    @AppStorage("linkStyle") private var deviceLinkStyle = LinkStyle.card.rawValue
    private var linkStyle: LinkStyle {
        card.payload["preview"]?["links"]?.stringValue.flatMap(LinkStyle.init(rawValue:)) ?? LinkStyle(rawValue: deviceLinkStyle) ?? .card
    }

    @State private var peeking = false
    @State private var whyOpen = false
    @State private var pressedPhoto: FeedPhotoPress?

    private var feed: CardFeedSource {
        card.feed ?? CardFeedSource(platform: "rss")
    }

    private var vault: Vault? { model.vault(card.vaultId) }
    private var allowProxy: Bool {
        guard !model.viewOnly, let v = vault else { return false }
        return FeedDigestCacheEngine.isVaultEligible(v, lockedVaults: model.lockedVaults)
    }
    private var canInteract: Bool {
        FeedInteractionsStore.canInteract(card: card, vault: vault, viewOnly: model.viewOnly, lockedVaults: model.lockedVaults)
    }
    private var isRead: Bool { model.isFeedCardRead(card.id) }
    /// The ranked views' posts are parts of one surface (`FeedSurface`); the others are cards of their own.
    private var onSurface: Bool { place == .alone || place == .story }
    /// Cloud AI may read this post's comments, and it has some (PTT's are only known once asked for).
    private var canSummarizeComments: Bool {
        guard !model.viewOnly, card.seq > 0, let vault,
              FeedDigestCacheEngine.isVaultEligible(vault, lockedVaults: model.lockedVaults),
              !model.repo.keyring.isEncrypted(vault.id), model.repo.keyring.key(vault.id) == nil else { return false }
        return feed.isPttArticle || (feed.isDcardPost && FeedDisplay.effectiveCommentCount(feed) > 0)
    }

    var body: some View {
        let header = FeedDisplay.formatFeedHeader(feed, currentSpaceName: currentSpaceName, title: card.title)
        let parsedTitle = FeedDisplay.parseFeedTitle(feed: feed, rawTitle: card.title)

        Group {
            if let muteReason, !peeking {
                mutedStub(reason: muteReason, author: header.primary)
            } else {
                cardBody(header: header, displayTitle: parsedTitle.displayTitle)
            }
        }
        .frame(maxWidth: 640, alignment: .leading)
        .frame(maxWidth: .infinity, alignment: .center)
        .feedPhotoViewer($pressedPhoto, card: card, proxy: allowProxy)
    }

    private func mutedStub(reason: String, author: String) -> some View {
        HStack(spacing: 8) {
            Image(systemName: "speaker.slash")
                .font(.caption)
                .foregroundStyle(Theme.muted)
            Text(author.isEmpty ? "Muted (\(reason))" : "Muted (\(reason)) · \(author)")
                .font(.caption)
                .foregroundStyle(Theme.muted)
                .lineLimit(1)
            Spacer()
            Button("Peek") { peeking = true }
                .font(.caption.weight(.semibold))
                .buttonStyle(.borderless)
        }
        .padding(.horizontal, onSurface ? 18 : 12)
        .padding(.vertical, onSurface ? 12 : 8)
        .background {
            if !onSurface {
                let shape = RoundedRectangle(cornerRadius: 10, style: .continuous)
                shape.fill(Theme.sunken).overlay(shape.strokeBorder(Theme.line, lineWidth: 1))
            }
        }
        .contentShape(Rectangle())
        .onTapGesture { peeking = true }
    }

    private func cardBody(header: FeedHeaderInfo, displayTitle: String) -> some View {
        Group {
            if place == .wall {
                wallBody(header: header, displayTitle: displayTitle)
            } else {
                postBody(header: header, displayTitle: displayTitle)
            }
        }
        .contentShape(Rectangle())
        .onTapGesture { openCard(scrollToComments: false) }
        .contextMenu { feedMenuItems }
    }

    private func postBody(header: FeedHeaderInfo, displayTitle: String) -> some View {
        let related = place == .related, latest = place == .latest
        let links = latest && linkStyle != .off ? FeedPostMedia.linksToCard(title: card.title, content: card.content, feed: feed) : []
        let shownLinks = Array(links.prefix(FeedPostMedia.maxLinkCards))
        // With links under it, more of the text is read, as the lines that are only their addresses go.
        let most = related ? 180 : links.isEmpty ? 360 : 1200
        let excerpt = FeedPostMedia.excerpt(
            FeedDisplay.feedPreviewExcerpt(content: card.content, feedImages: feed.images, maxChars: most, platform: feed.platform), without: shownLinks
        )
        let summary = allowProxy && !latest ? ai?.summary.trimmingCharacters(in: .whitespacesAndNewlines) ?? "" : ""
        let previewImages = related ? [] : previewImages(limit: .max)

        return HStack(alignment: .top, spacing: edgeToEdge ? 10 : 12) {
            if !related && !latest {
                FeedAvatarView(
                    name: header.primary,
                    seed: header.primaryTitle ?? header.primary,
                    gender: feed.dcardAuthorGender,
                    avatarUrl: feed.dcardAuthorAvatar,
                    size: edgeToEdge ? 32 : 36,
                    allowProxy: allowProxy
                )
            }

            VStack(alignment: .leading, spacing: 6) {
                headerRow(header)
                // Beside the name there's only room for a letter or two of each.
                if largeText { HStack(spacing: 5) { headerPlace(header) } }
                if let ai, !summary.isEmpty { expandableAiSummaryBox(ai) }

                if !displayTitle.isEmpty {
                    Text(displayTitle)
                        .scaledFont(15.5, weight: isRead ? .medium : .semibold)
                        .foregroundStyle(isRead ? Theme.muted : Theme.text)
                        .lineLimit(latest ? 2 : nil)
                        .fixedSize(horizontal: false, vertical: true)
                }

                if !excerpt.isEmpty, excerpt.lowercased() != summary.lowercased() {
                    Text(excerpt)
                        .scaledFont(14)
                        .foregroundStyle(isRead ? Theme.muted.opacity(0.85) : Theme.text.opacity(0.88))
                        .lineLimit(related ? 3 : 5)
                        .fixedSize(horizontal: false, vertical: true)
                }

                if !previewImages.isEmpty { photoGrid(previewImages) }

                if !related { EntryPhotos(card: card) }

                topicRow
                ForEach(shownLinks, id: \.self) { url in
                    LinkCard(url: url, compact: linkStyle == .compact, previewing: allowProxy, embedded: true)
                }
                if links.count > shownLinks.count {
                    Text("and \(links.count - shownLinks.count) more \(links.count - shownLinks.count == 1 ? "link" : "links")")
                        .font(.caption)
                        .foregroundStyle(Theme.muted)
                }
                if whyOpen, let ranked, !related { FeedWhyRankedView(ranked: ranked) }
                actionRow
            }
        }
        .padding(.horizontal, related ? 0 : latest ? 12 : edgeToEdge ? 16 : 18)
        .padding(.vertical, onSurface ? 14 : 12)
        .background {
            let shape = RoundedRectangle(cornerRadius: latest ? 12 : 0, style: .continuous)
            if isRead { shape.fill(Theme.sunken.opacity(0.48)).background(Theme.surface, in: shape) } else if latest { shape.fill(Theme.surface) }
        }
        .overlay {
            if latest { RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(Theme.line, lineWidth: 1) }
        }
    }

    /// One as it is; two side by side, or from 120 points each when there are more, all 4 by 3.
    @ViewBuilder
    private func photoGrid(_ urls: [String]) -> some View {
        let photo = { (url: String) in
            FeedRemoteImageView(urlString: url, allowProxy: allowProxy, fillsTile: urls.count > 1, stickerMaxEdge: 140, onTapImage: { pressedPhoto = $0 })
        }
        if urls.count == 1 {
            photo(urls[0])
        } else {
            let columns = urls.count == 2
                ? Array(repeating: GridItem(.flexible(), spacing: 6), count: 2)
                : [GridItem(.adaptive(minimum: 120), spacing: 6)]
            LazyVGrid(columns: columns, alignment: .leading, spacing: 6) {
                ForEach(urls, id: \.self) { photo($0) }
            }
        }
    }

    /// A tile of the Visual Wall: its picture first, then who, a caption and what can be done with it.
    private func wallBody(header: FeedHeaderInfo, displayTitle: String) -> some View {
        let summary = allowProxy ? ai?.summary.trimmingCharacters(in: .whitespacesAndNewlines) ?? "" : ""
        let caption = [
            summary, displayTitle, FeedDisplay.feedPreviewExcerpt(content: card.content, feedImages: feed.images, maxChars: 140, platform: feed.platform),
        ].first { !$0.isEmpty } ?? ""
        let images = previewImages(limit: 4)
        let photos = Doc.photoIds(card.content)
        return VStack(alignment: .leading, spacing: 0) {
            if let first = images.first {
                FeedRemoteImageView(
                    urlString: first, allowProxy: allowProxy, maxHeight: 280, stickerMaxEdge: 160, onTapImage: { pressedPhoto = $0 }
                )
                .frame(maxWidth: .infinity)
                .background(Theme.sunken)
                .overlay(alignment: .bottomTrailing) { moreCount(images.count - 1) }
            } else if let photo = photos.first {
                PhotoThumb(media: .photo(photo), vaultId: card.vaultId, size: 260)
                    .frame(maxWidth: .infinity)
                    .background(Theme.sunken)
                    .overlay(alignment: .bottomTrailing) { moreCount(photos.count - 1) }
            }
            VStack(alignment: .leading, spacing: 7) {
                headerRow(header)
                // Beside the name there's only room for a letter or two of each.
                if largeText { HStack(spacing: 5) { headerPlace(header) } }
                if !caption.isEmpty {
                    Text(caption)
                        .scaledFont(13, weight: isRead ? .regular : .medium)
                        .foregroundStyle(isRead ? Theme.muted : Theme.text)
                        .fixedSize(horizontal: false, vertical: true)
                }
                topicRow
                actionRow
            }
            .padding(EdgeInsets(top: 10, leading: 12, bottom: 12, trailing: 12))
        }
        .background(isRead ? Theme.sunken.opacity(0.7) : Theme.surface)
        .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(Theme.line, lineWidth: 1))
    }

    @ViewBuilder
    private func moreCount(_ n: Int) -> some View {
        if n > 0 {
            Text("+\(n)")
                .font(.caption2.weight(.semibold))
                .foregroundStyle(.white)
                .padding(.horizontal, 7)
                .padding(.vertical, 3)
                .background(.black.opacity(0.6), in: Capsule())
                .padding(8)
                .accessibilityLabel("\(n) more \(n == 1 ? "photo" : "photos")")
        }
    }

    private func previewImages(limit: Int) -> [String] {
        let all = Set(feed.images)
        return Array(feed.images.compactMap { FeedDisplay.resolveInlineImageUrl($0, feedImageSet: all) }.prefix(limit))
    }

    private var largeText: Bool { typeSize.isAccessibilitySize }

    /// Where a post is from, after its author's name: its board or site, then its category there.
    @ViewBuilder
    private func headerPlace(_ header: FeedHeaderInfo) -> some View {
        if let dest = header.destination {
            Text("›").font(.caption).foregroundStyle(Theme.muted).accessibilityHidden(true)
            Button {
                onFilterSource?()
            } label: {
                Text(dest)
                    .font(.caption.weight(.medium))
                    .foregroundStyle(Theme.muted)
                    .lineLimit(1)
            }
            .buttonStyle(.plain)
        }
        if let cat = header.category {
            Text("›").font(.caption).foregroundStyle(Theme.muted).accessibilityHidden(true)
            Button {
                onFilterCategory?(cat)
            } label: {
                Text(cat)
                    .font(.caption.weight(.medium))
                    .foregroundStyle(Theme.muted)
                    .lineLimit(1)
            }
            .buttonStyle(.plain)
        }
    }

    /// Who › board › category, its age and marks; at the right its score and ⋯.
    private func headerRow(_ header: FeedHeaderInfo) -> some View {
        HStack(spacing: 5) {
            let who = Text(header.primary)
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(isRead ? Theme.muted : Theme.text)
            if header.primaryIsSource, let onFilterSource {
                Button(action: onFilterSource) { who.lineLimit(1) }.buttonStyle(.plain)
            } else {
                who.lineLimit(1)
            }
            if !largeText { headerPlace(header) }
            if place != .latest {
                Text("·").font(.caption).foregroundStyle(Theme.muted).accessibilityHidden(true)
                Text(FeedDisplay.formatRelativeTime(ms: card.createdAt))
                    .font(.caption)
                    .foregroundStyle(Theme.muted)
                    .lineLimit(1)
                    .fixedSize()
            }
            if isRead {
                Image(systemName: "checkmark")
                    .scaledFont(10, weight: .semibold)
                    .foregroundStyle(Theme.muted)
                    .help("Read")
                    .accessibilityLabel("Read")
                    .accessibilityRemoveTraits(.isSelected)
            }
            if card.pinnedAt != nil {
                Image(systemName: "pin.fill")
                    .scaledFont(10)
                    .foregroundStyle(Theme.accent)
                    .accessibilityLabel("Pinned")
            }
            if isSensitive {
                Text("Sensitive")
                    .scaledFont(10, weight: .semibold)
                    .foregroundStyle(Theme.alert)
                    .lineLimit(1)
                    .fixedSize()
                    .padding(.horizontal, 6)
                    .padding(.vertical, 1)
                    .background(Theme.alert.opacity(0.14), in: Capsule())
            }
            if allowProxy, place != .latest, let ai, let kindLabel = FeedDigest.kindLabel(ai.kind) {
                Text(kindLabel)
                    .scaledFont(10, weight: .semibold)
                    .foregroundStyle(Theme.muted)
                    .lineLimit(1)
                    .fixedSize()
                    .padding(.horizontal, 6)
                    .padding(.vertical, 1)
                    .background(Theme.sunken, in: Capsule())
                    .overlay(Capsule().strokeBorder(Theme.line, lineWidth: 1))
            }
            Spacer(minLength: 4)
            if let ranked, place != .related, place != .wall {
                Button { whyOpen.toggle() } label: {
                    Text("★ \(ranked.score)")
                        .scaledFont(10.5, weight: .semibold)
                        .monospacedDigit()
                        .lineLimit(1)
                        .fixedSize()
                        .foregroundStyle(whyOpen ? Theme.accent : Theme.muted)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 2)
                        .background(whyOpen ? Theme.accentSoft : Theme.sunken, in: Capsule())
                        .overlay(Capsule().strokeBorder(whyOpen ? Theme.accent : Theme.line, lineWidth: 1))
                        .contentShape(Capsule())
                }
                .buttonStyle(.plain)
                .help("Why this post is ranked here")
                .accessibilityLabel("Score \(ranked.score). Why this post is ranked here")
            }
            if muteReason != nil && peeking {
                Button("Hide") { peeking = false }
                    .font(.caption)
                    .buttonStyle(.borderless)
            }
            if place != .latest {
                feedOverflowMenu
            } else if let url = feed.url.flatMap({ PttFeeds.safeHttpURL($0) }) {
                Button {
                    model.markFeedCardRead(card.id)
                    openURL(url)
                } label: {
                    Image(systemName: "arrow.up.right")
                        .scaledFont(12, weight: .semibold)
                        .foregroundStyle(Theme.muted)
                        .frame(width: 26, height: 24)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .help("Open original post")
                .accessibilityLabel("Open original post")
            }
        }
    }

    /// Up to 3 of Dcard's own tags, then up to 3 AI topics.
    @ViewBuilder
    private var topicRow: some View {
        let topicChips = Array(feed.dcardTopics.prefix(3))
        let topicKeySet = Set(topicChips.map { FeedDigest.feedLabelKey($0) })
        let aiLabelChips: [String] = {
            guard allowProxy, place != .latest, let ai else { return [] }
            var seen = topicKeySet
            var out: [String] = []
            for raw in ai.labels {
                let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
                let key = FeedDigest.feedLabelKey(trimmed)
                guard !trimmed.isEmpty, !key.isEmpty, seen.insert(key).inserted else { continue }
                out.append(trimmed)
            }
            return out
        }()
        if !topicChips.isEmpty || !aiLabelChips.isEmpty {
            FlowLayout(spacing: 5, fits: true) {
                ForEach(topicChips, id: \.self) { topic in
                    Button {
                        onFilterTopic?(topic)
                    } label: {
                        Text("#\(topic)")
                            .feedTopicPill()
                    }
                    .buttonStyle(.plain)
                }
                ForEach(aiLabelChips, id: \.self) { label in
                    Button {
                        if let onFilterLabel {
                            onFilterLabel(label)
                        } else {
                            onFilterTopic?(label)
                        }
                    } label: {
                        Text("#\(label)")
                            .feedTopicPill()
                    }
                    .buttonStyle(.plain)
                }
            }
        }
    }

    @ViewBuilder
    private var actionRow: some View {
        let commentCount = FeedDisplay.effectiveCommentCount(feed)
        let impressions = DcardFeeds.formatImpressionsDisplay(count: feed.dcardImpressions, rawLabel: feed.dcardImpressionLabel)
        let vote = FeedInteractionsStore.shared.vote(accountId: model.accountId, cardId: card.id)
        let isLiked = vote > 0
        let isSaved = FeedInteractionsStore.shared.isSaved(accountId: model.accountId, cardId: card.id)
        HStack(spacing: 14) {
            if canInteract {
                Button {
                    pickVote(1)
                } label: {
                    HStack(spacing: 3) {
                        Image(systemName: isLiked ? "heart.fill" : "heart")
                        if let likes = feed.dcardLikeCount, likes > 0 {
                            Text(DcardFeeds.formatCountLabel(likes))
                        }
                    }
                    .font(.caption.weight(isLiked ? .semibold : .regular))
                    .foregroundStyle(isLiked ? Theme.alert : Theme.muted)
                }
                .smallButton(across: 7, along: 12)
                .accessibilityLabel(isLiked ? "Unlike post" : "Like post")
                .accessibilityValue(feed.dcardLikeCount.map { $0 > 0 ? "\($0) likes" : "" } ?? "")
            } else if let likes = feed.dcardLikeCount, likes > 0 {
                Label(DcardFeeds.formatCountLabel(likes), systemImage: "heart")
                    .font(.caption)
                    .foregroundStyle(Theme.muted)
            }
            if place == .latest, feed.platform.lowercased() == "ptt" {
                PttPushBadgeView(label: feed.pttPushLabel, score: feed.pttPushScore)
            }
            if commentCount > 0 || feed.isPttArticle {
                Button {
                    openCard(scrollToComments: true)
                } label: {
                    Label(commentCount > 0 ? DcardFeeds.formatCountLabel(commentCount) : "Comments", systemImage: "bubble.right")
                        .font(.caption)
                        .foregroundStyle(Theme.muted)
                }
                .smallButton(across: 7, along: 12)
                .accessibilityLabel(commentCount > 0 ? "\(commentCount) \(commentCount == 1 ? "comment" : "comments")" : "Comments")
            }
            if canInteract {
                Button {
                    let appModel = model
                    let accId = appModel.accountId
                    if !isSaved { FeedSignalsStore.shared.recordEngaged(cardId: card.id) }
                    FeedInteractionsStore.shared.setSaved(
                        accountId: accId,
                        cardId: card.id,
                        vaultId: card.vaultId,
                        nextSaved: !isSaved,
                        api: appModel.api,
                        isCurrentAccount: { appModel.accountId == accId },
                        onToast: { appModel.say($0) }
                    )
                } label: {
                    HStack(spacing: 3) {
                        Image(systemName: isSaved ? "bookmark.fill" : "bookmark")
                        if let savedCount = feed.dcardCollectionCount, savedCount > 0 {
                            Text(DcardFeeds.formatCountLabel(savedCount))
                        }
                    }
                    .font(.caption.weight(isSaved ? .semibold : .regular))
                    .foregroundStyle(isSaved ? Theme.accent : Theme.muted)
                }
                .smallButton(across: 7, along: 12)
                .accessibilityLabel(isSaved ? "Remove from saved" : "Save post")
                .accessibilityValue(feed.dcardCollectionCount.map { $0 > 0 ? "\($0) saves" : "" } ?? "")
            } else if let saved = feed.dcardCollectionCount, saved > 0 {
                Label(DcardFeeds.formatCountLabel(saved), systemImage: "bookmark")
                    .font(.caption)
                    .foregroundStyle(Theme.muted)
            }
            if let imp = impressions {
                Label(imp.compact, systemImage: "eye")
                    .font(.caption.weight(imp.isViral ? .semibold : .regular))
                    .foregroundStyle(imp.isViral ? PttAnsiPalette.viralPurple : Theme.muted)
            }
            Spacer(minLength: 0)
            if place == .latest {
                Text(Date(timeIntervalSince1970: Double(card.createdAt) / 1000), format: .dateTime.hour().minute())
                    .font(.caption)
                    .foregroundStyle(Theme.muted)
                    .lineLimit(1)
                    .fixedSize()
                    .help(FeedDisplay.formatRelativeTime(ms: card.createdAt))
            }
        }
        .padding(.top, 2)
    }

    /// Like or More like this (1), Less like this (-1); picking the one that's on takes it back.
    private func pickVote(_ picked: Int) {
        let appModel = model
        let accId = appModel.accountId
        let next = FeedVote.after(FeedInteractionsStore.shared.vote(accountId: accId, cardId: card.id), picking: picked)
        if next > 0 { FeedSignalsStore.shared.recordEngaged(cardId: card.id) }
        FeedInteractionsStore.shared.setVote(
            accountId: accId,
            cardId: card.id,
            vaultId: card.vaultId,
            nextVote: next,
            saysTakenBack: !inForYou,
            api: appModel.api,
            isCurrentAccount: { appModel.accountId == accId },
            onToast: { appModel.say($0) }
        )
    }

    private func openCard(scrollToComments: Bool) {
        model.markFeedCardRead(card.id)
        if let onOpenDetail {
            onOpenDetail(scrollToComments)
        } else {
            window.openEntryScrollToComments = scrollToComments
            window.openEntry = card.id
        }
    }

    @ViewBuilder
    private var feedMenuItems: some View {
        let nonFeedTargets = model.shownVaults.filter { $0.id != card.vaultId && isWriteOrImportTarget($0, lockedVaults: model.lockedVaults) }
        let authorKey = feed.platform.lowercased() == "ptt" ? PttFeeds.extractAuthorId(feed.author) : (feed.author ?? "")
        let canMuteAuthor = !FeedDisplay.isGenericAnonymousAuthor(authorKey) && (vault?.isAdmin == true)
        let isAuthorMuted: Bool = {
            guard canMuteAuthor else { return false }
            let lower = authorKey.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            return (vault?.chat?.feed?.mutedAuthors ?? []).contains { $0.lowercased() == lower }
        }()

        Button("Open") { openCard(scrollToComments: false) }
        if let urlStr = feed.url, let url = PttFeeds.safeHttpURL(urlStr) {
            Button("Open original") {
                model.markFeedCardRead(card.id)
                openURL(url)
            }
        }
        Button(isRead ? "Mark as unread" : "Mark as read") {
            if isRead { model.markFeedCardUnread(card.id) } else { model.markFeedCardRead(card.id) }
        }
        if !nonFeedTargets.isEmpty {
            Button("Save to Space…") { window.panel = .saveToSpace(card.id) }
        }
        SaveFeedPhotosButton(card: card)
        if model.canPin(card) {
            Button(card.pinnedAt == nil ? "Pin" : "Unpin") {
                model.pin([card], card.pinnedAt == nil)
            }
        }
        if !model.viewOnly {
            let reminder = model.entryReminders.remindersForCard(card.id).first
            Button(reminder.map { "Reminder · \(EntryReminders.formatReminderBadge($0.remindAt))" } ?? "Remind…") { window.panel = .remind(card.id) }
        }
        if let onSelect { Button("Select", action: onSelect) }
        if canInteract {
            let vote = FeedInteractionsStore.shared.vote(accountId: model.accountId, cardId: card.id)
            Divider()
            Button { pickVote(1) } label: {
                Label("More like this", systemImage: vote > 0 ? "checkmark" : "hand.thumbsup")
            }
            .accessibilityAddTraits(vote > 0 ? .isSelected : [])
            Button { pickVote(-1) } label: {
                Label("Less like this", systemImage: vote < 0 ? "checkmark" : "hand.thumbsdown")
            }
            .accessibilityAddTraits(vote < 0 ? .isSelected : [])
        }
        Divider()
        Button("Copy") {
            let text = [card.title, Doc.plainText(card.content)].filter { !$0.isEmpty }.joined(separator: "\n\n")
            FeedClipboard.copy(text)
            model.say("Copied")
        }
        if let urlStr = feed.url, !urlStr.isEmpty {
            Button("Copy original link") {
                FeedClipboard.copy(urlStr)
                model.say("Link copied")
            }
        }
        if model.canManage(card) { Button("Share…") { window.panel = .share(card.id) } }
        if canMuteAuthor, let vault {
            Button(isAuthorMuted ? "Show posts from \(authorKey)" : "Hide posts from \(authorKey)") {
                toggleMuteAuthor(authorKey, in: vault, currentlyMuted: isAuthorMuted)
            }
        }
        if model.canManage(card) {
            Divider()
            Button("Move to Trash", role: .destructive) {
                model.trash([card.id])
            }
        }
    }

    private var feedOverflowMenu: some View {
        Menu {
            feedMenuItems
        } label: {
            Image(systemName: "ellipsis")
                .scaledFont(13, weight: .semibold)
                .foregroundStyle(Theme.muted)
                .frame(width: 26, height: 24)
                .contentShape(Rectangle())
        }
        .menuStyle(.button)
        .buttonStyle(.plain)
        .menuIndicator(.hidden)
        .fixedSize()
    }

    @ViewBuilder
    private func expandableAiSummaryBox(_ ai: FeedCardAi) -> some View {
        let summaryText = ai.summary.trimmingCharacters(in: .whitespacesAndNewlines)
        let detailText = ai.detailSummary?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        VStack(alignment: .leading, spacing: 6) {
            Button {
                onToggleAiExpanded?()
            } label: {
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Text(summaryText)
                        .scaledFont(13.5)
                        .foregroundStyle(Theme.text)
                        .multilineTextAlignment(.leading)
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    Image(systemName: isAiExpanded ? "chevron.up" : "chevron.down")
                        .scaledFont(10, weight: .semibold)
                        .foregroundStyle(Theme.muted)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel(isAiExpanded ? "Collapse AI summary" : "Expand fuller AI summary")

            if isAiExpanded {
                Divider()
                    .overlay(Theme.accent.opacity(0.22))
                if !detailText.isEmpty {
                    Text(detailText)
                        .scaledFont(13)
                        .foregroundStyle(Theme.text.opacity(0.9))
                        .lineSpacing(3)
                        .multilineTextAlignment(.leading)
                        .textSelection(.enabled)
                        .fixedSize(horizontal: false, vertical: true)
                } else {
                    Text("Full breakdown not generated for this older summary yet.")
                        .font(.caption)
                        .foregroundStyle(Theme.muted)
                    if !model.viewOnly, let onGenerateFullerSummary {
                        Button(generatingFullerSummary ? "Generating…" : "Generate fuller summary") {
                            onGenerateFullerSummary()
                        }
                        .font(.caption.weight(.semibold))
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                        .disabled(generatingFullerSummary)
                    }
                }
                if canSummarizeComments {
                    FeedCardCommentSummaryView(card: card) { openCard(scrollToComments: true) }
                }
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 7)
        .background(Theme.accent.opacity(0.07), in: RoundedRectangle(cornerRadius: 9, style: .continuous))
        .overlay(alignment: .leading) {
            RoundedRectangle(cornerRadius: 1.5)
                .fill(Theme.accent)
                .frame(width: 3)
                .padding(.vertical, 3)
        }
        .contentShape(Rectangle())
        .onTapGesture {}
    }

    private func toggleMuteAuthor(_ author: String, in vault: Vault, currentlyMuted: Bool) {
        Task {
            var chat = vault.chat ?? Vault.ChatSettings()
            var fs = chat.feed ?? Vault.FeedSettings(enabled: vault.isFeedSpace ? true : nil)
            var list = fs.mutedAuthors ?? []
            if currentlyMuted {
                list.removeAll { $0.lowercased() == author.lowercased() }
            } else if !list.contains(where: { $0.lowercased() == author.lowercased() }) {
                list.append(author)
            }
            fs.mutedAuthors = list.isEmpty ? nil : list
            chat.feed = fs.normalized ?? (vault.isFeedSpace ? Vault.FeedSettings(enabled: true) : nil)
            do {
                try await VaultEncryption(model: model).save(vault, VaultChanges(chat: .some(chat.normalized)))
                model.say(currentlyMuted ? "Showing posts from \(author)" : "Hiding posts from \(author)")
            } catch {
                model.say(PttFeeds.friendlyError(error, fallback: "Could not update muted authors."))
            }
        }
    }
}

// MARK: - Full-Page Feed Post Detail View (`FeedPostDetailView`)

struct FeedPostDetailView: View {
    @Environment(AppModel.self) private var model
    @Environment(WindowState.self) private var window
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.openURL) private var openURL
    #if os(iOS)
    @Environment(\.horizontalSizeClass) private var sizeClass
    #endif
    let cardId: String
    var scrollToComments: Bool = false
    var onClose: (() -> Void)? = nil
    var onSelectTopic: ((String) -> Void)? = nil

    @State private var originalLineBreaks = false
    @State private var pressedPhoto: FeedPhotoPress?
    @State private var shortMediaGroup = ShortMediaGroupCoordinator()
    @State private var postSummaryTrigger: ManualPostSummaryTrigger?
    @State private var postSummaryStatus = FeedPostAiSummaryStatus()
    @State private var refetchingPost = false
    @State private var pttRefreshSeq = 0
    @State private var dwellVisibleAccumulated: TimeInterval = 0
    @State private var dwellResumeInstant: ContinuousClock.Instant?
    @State private var dwellSentForCardId: String?
    @State private var dwellTask: Task<Void, Never>?

    private var card: Card? { model.card(cardId) }
    private var vault: Vault? { card.flatMap { model.vault($0.vaultId) } }
    private var allowServerPreview: Bool {
        guard !model.viewOnly, let v = vault else { return false }
        return !v.isEncrypted && !v.isWithheld && !model.lockedVaults.contains(v.id)
    }
    private var allowAvatarProxy: Bool {
        guard !model.viewOnly, let v = vault else { return false }
        return FeedDigestCacheEngine.isVaultEligible(v, lockedVaults: model.lockedVaults)
    }
    private var canInteract: Bool {
        FeedInteractionsStore.canInteract(card: card, vault: vault, viewOnly: model.viewOnly, lockedVaults: model.lockedVaults)
    }
    private var canTrackSignals: Bool {
        FeedSignalsStore.canTrackCard(card, vault: vault, viewOnly: model.viewOnly, lockedVaults: model.lockedVaults, keyring: model.repo.keyring)
    }
    private var feedPostAiAllowed: Bool {
        guard let card, let v = vault, !model.viewOnly else { return false }
        guard !v.isEncrypted, !v.isWithheld, !model.lockedVaults.contains(v.id), v.allowsCloudTranslate else { return false }
        guard !model.repo.keyring.isEncrypted(card.vaultId) && model.repo.keyring.key(card.vaultId) == nil else { return false }
        return !card.deleted && !card.archived && !card.template && card.seq > 0
    }
    private var canRefetchFeedPost: Bool {
        guard let card, let feed = card.feed, let v = vault, !model.viewOnly else { return false }
        guard !v.isEncrypted, !v.isWithheld, !model.lockedVaults.contains(v.id) else { return false }
        guard !model.repo.keyring.isEncrypted(card.vaultId) && model.repo.keyring.key(card.vaultId) == nil else { return false }
        guard !card.deleted, !card.archived, !card.template, card.seq > 0 else { return false }
        let platform = feed.platform.lowercased()
        // Dcard posts refetch only through the Chrome extension; server endpoint rejects them with 400.
        if platform == "dcard" { return false }
        if platform == "ptt" { return v.canPost }
        return v.isAdmin
    }

    var body: some View {
        Group {
            if let card, let feed = card.feed {
                detailContent(card: card, feed: feed)
            } else {
                ContentUnavailableView("Post not found", systemImage: "doc.text")
            }
        }
        .background(Theme.bg)
        .feedPhotoViewer($pressedPhoto, card: card, proxy: allowServerPreview)
        #if os(iOS)
        .sheet(item: Binding(get: { window.panel }, set: { window.panel = $0 })) { panel in
            EntryPanelView(panel: panel)
        }
        // The window's own messages are behind this sheet.
        .overlay(alignment: .bottom) { ToastView() }
        #endif
        .task(id: "\(model.accountId):\(cardId)") {
            originalLineBreaks = false
            postSummaryStatus = FeedPostAiSummaryStatus()
            refetchingPost = false
            pttRefreshSeq = 0
            resetDwellTracking()
            model.markFeedCardRead(cardId)
            if canTrackSignals {
                let appModel = model
                let accId = appModel.accountId
                FeedSignalsStore.shared.queue(
                    accountId: accId,
                    cardId: cardId,
                    vaultId: card?.vaultId,
                    signal: "open",
                    api: appModel.api,
                    isCurrentAccount: { appModel.accountId == accId }
                )
                resumeDwellTrackingIfActive()
            }
            if canInteract, let vid = card?.vaultId {
                let appModel = model
                let accId = appModel.accountId
                await FeedInteractionsStore.shared.ensureHydrated(
                    accountId: accId,
                    vaultId: vid,
                    privateSpaces: appModel.unlockedPrivateFeeds,
                    api: appModel.api,
                    isCurrentAccount: { appModel.accountId == accId }
                )
            }
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active {
                resumeDwellTrackingIfActive()
            } else {
                pauseDwellTracking()
                FeedSignalsStore.shared.flushNow()
            }
        }
        .onChange(of: feedPostAiAllowed) { _, allowed in
            if !allowed { postSummaryStatus = FeedPostAiSummaryStatus() }
        }
        .onDisappear {
            pauseDwellTracking()
            FeedSignalsStore.shared.flushNow()
        }
    }

    private func resetDwellTracking() {
        dwellTask?.cancel()
        dwellTask = nil
        dwellVisibleAccumulated = 0
        dwellResumeInstant = nil
        dwellSentForCardId = nil
    }

    private func elapsedSeconds(since start: ContinuousClock.Instant) -> TimeInterval {
        let d = start.duration(to: ContinuousClock.now)
        return Double(d.components.seconds) + Double(d.components.attoseconds) / 1e18
    }

    private func pauseDwellTracking() {
        dwellTask?.cancel()
        dwellTask = nil
        if let start = dwellResumeInstant {
            dwellVisibleAccumulated += max(0, elapsedSeconds(since: start))
            dwellResumeInstant = nil
        }
    }

    private func resumeDwellTrackingIfActive() {
        guard scenePhase == .active, canTrackSignals, dwellSentForCardId != cardId else { return }
        if dwellVisibleAccumulated >= FeedSignalsStore.dwellThresholdSeconds {
            emitDwellSignal()
            return
        }
        guard dwellResumeInstant == nil else { return }
        let remaining = max(0.05, FeedSignalsStore.dwellThresholdSeconds - dwellVisibleAccumulated)
        let sleepMs = max(50, Int(ceil(remaining * 1000.0)))
        dwellResumeInstant = ContinuousClock.now
        let targetCardId = cardId
        let targetAccountId = model.accountId
        dwellTask?.cancel()
        dwellTask = Task { @MainActor in
            try? await Task.sleep(for: .milliseconds(sleepMs))
            guard !Task.isCancelled, cardId == targetCardId, model.accountId == targetAccountId, scenePhase == .active else { return }
            if let start = dwellResumeInstant {
                dwellVisibleAccumulated += max(0, elapsedSeconds(since: start))
                dwellResumeInstant = nil
            }
            if dwellVisibleAccumulated >= FeedSignalsStore.dwellThresholdSeconds {
                emitDwellSignal()
            } else {
                resumeDwellTrackingIfActive()
            }
        }
    }

    private func emitDwellSignal() {
        guard canTrackSignals, dwellSentForCardId != cardId else { return }
        dwellSentForCardId = cardId
        dwellTask?.cancel()
        dwellTask = nil
        let appModel = model
        let accId = appModel.accountId
        FeedSignalsStore.shared.queue(
            accountId: accId,
            cardId: cardId,
            vaultId: card?.vaultId,
            signal: "dwell",
            api: appModel.api,
            isCurrentAccount: { appModel.accountId == accId }
        )
    }

    @MainActor
    private func refetchCurrentPost(_ card: Card) async {
        guard canRefetchFeedPost, !refetchingPost else { return }
        let targetAccount = model.accountId
        let targetCardId = card.id
        let targetVaultId = card.vaultId
        let isPtt = card.feed?.platform.lowercased() == "ptt"
        refetchingPost = true
        defer {
            if model.accountId == targetAccount && cardId == targetCardId {
                refetchingPost = false
            }
        }
        do {
            let res = try await model.api.refetchFeedCard(vaultId: targetVaultId, cardId: targetCardId)
            guard !Task.isCancelled, model.accountId == targetAccount, cardId == targetCardId else { return }
            await model.sync?.sync()
            guard !Task.isCancelled, model.accountId == targetAccount, cardId == targetCardId else { return }
            if isPtt {
                pttRefreshSeq &+= 1
                if let c = res.commentCount {
                    model.say("Refetched post · \(c) comment\(c == 1 ? "" : "s")")
                } else {
                    model.say("Refetched latest PTT post")
                }
            } else {
                model.say("Refetched latest post")
            }
        } catch {
            guard !Task.isCancelled, model.accountId == targetAccount, cardId == targetCardId else { return }
            model.say(PttFeeds.friendlyError(error, fallback: "Could not refetch this post."))
        }
    }

    private func closeView() {
        if let onClose { onClose() } else { window.openEntry = nil }
    }

    /// The bar's buttons say their names where there's room.
    private func barButton(_ name: String, icon: String, says: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 5) {
                Image(systemName: icon).scaledFont(barHasRoom ? 12 : 16, weight: .medium)
                if barHasRoom { Text(name).scaledFont(13, weight: .medium) }
            }
            .foregroundStyle(Theme.muted)
            .frame(minWidth: 34, minHeight: 34)
            .padding(.horizontal, barHasRoom ? 6 : 0)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(says)
        .help(says)
    }

    private var barHasRoom: Bool {
        #if os(macOS)
        true
        #else
        sizeClass == .regular
        #endif
    }

    private func syncedLabel(_ ms: Int64) -> String {
        Date(timeIntervalSince1970: Double(ms) / 1000).formatted(.dateTime.month(.abbreviated).day().hour().minute())
    }

    private func detailContent(card: Card, feed: CardFeedSource) -> some View {
        let header = FeedDisplay.formatFeedHeader(feed, currentSpaceName: vault?.name, alwaysShowSource: true, title: card.title)
        let parsedTitle = FeedDisplay.parseFeedTitle(feed: feed, rawTitle: card.title)
        let impressions = DcardFeeds.formatImpressionsDisplay(count: feed.dcardImpressions, rawLabel: feed.dcardImpressionLabel)
        let nonFeedTargets = model.shownVaults.filter { $0.id != card.vaultId && isWriteOrImportTarget($0, lockedVaults: model.lockedVaults) }
        let safeFeedUrl = feed.url.flatMap { PttFeeds.safeHttpURL($0) }
        let activeReminder = model.entryReminders.remindersForCard(card.id).first
        let remindLabel: String = {
            guard let rem = activeReminder else { return "Remind…" }
            return "Remind (\(EntryReminders.formatReminderBadge(rem.remindAt)))"
        }()

        return VStack(spacing: 0) {
            // Sticky top bar with promoted Summarize / Refetch / Original actions + cleaned More menu (#136, #140)
            HStack(spacing: 8) {
                Button { closeView() } label: {
                    Label("Back", systemImage: "chevron.left")
                        .font(.body.weight(.medium))
                        .lineLimit(1).fixedSize()
                }
                .buttonStyle(.plain)
                .foregroundStyle(Theme.accent)

                Text(vault?.name ?? header.sourceLabel)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(Theme.muted)
                    .lineLimit(1)
                    .frame(maxWidth: .infinity, alignment: .leading)

                HStack(spacing: 6) {
                    if feedPostAiAllowed && !postSummaryStatus.hasSummary {
                        barButton(postSummaryStatus.summarizing ? "Summarizing…" : "Summarize", icon: "sparkles", says: "Summarize post") {
                            postSummaryTrigger = ManualPostSummaryTrigger(cardId: card.id, seq: (postSummaryTrigger?.seq ?? 0) + 1)
                        }
                        .disabled(postSummaryStatus.summarizing)
                    }
                    if canRefetchFeedPost {
                        barButton(refetchingPost ? "Refetching…" : "Refetch", icon: "arrow.clockwise", says: "Refetch post") {
                            Task { await refetchCurrentPost(card) }
                        }
                        .disabled(refetchingPost)
                    }
                    if let safeFeedUrl {
                        barButton("Original", icon: "arrow.up.right", says: "Open original") { openURL(safeFeedUrl) }
                    }

                    Menu {
                        if !model.viewOnly && !card.deleted && !card.viewOnce && !nonFeedTargets.isEmpty {
                            Button("Save to Space…", systemImage: "folder.badge.plus") { window.panel = .saveToSpace(card.id) }
                        }
                        if feed.platform.lowercased() == "ptt" {
                            Toggle("Original line breaks", systemImage: "text.alignleft", isOn: $originalLineBreaks)
                        }
                        if model.canPin(card) {
                            Button(card.pinnedAt == nil ? "Pin" : "Unpin", systemImage: card.pinnedAt == nil ? "pin" : "pin.slash") {
                                model.pin([card], card.pinnedAt == nil)
                            }
                        }
                        if !model.viewOnly && !card.archived {
                            Button(remindLabel, systemImage: "bell") { window.panel = .remind(card.id) }
                        }
                        if canInteract {
                            let vote = FeedInteractionsStore.shared.vote(accountId: model.accountId, cardId: card.id)
                            Toggle("Less like this", systemImage: "hand.thumbsdown", isOn: Binding(
                                get: { vote < 0 },
                                set: { _ in
                                    let appModel = model
                                    let accId = appModel.accountId
                                    FeedInteractionsStore.shared.setVote(
                                        accountId: accId,
                                        cardId: card.id,
                                        vaultId: card.vaultId,
                                        nextVote: FeedVote.after(vote, picking: -1),
                                        api: appModel.api,
                                        isCurrentAccount: { appModel.accountId == accId },
                                        onToast: { appModel.say($0) }
                                    )
                                }
                            ))
                        }
                        Divider()
                        Button("Copy", systemImage: "doc.on.doc") {
                            let text = [card.title, Doc.plainText(card.content)].filter { !$0.isEmpty }.joined(separator: "\n\n")
                            FeedClipboard.copy(text)
                            model.say("Copied")
                        }
                        if let urlStr = feed.url, !urlStr.isEmpty {
                            Button("Copy original link", systemImage: "link") {
                                FeedClipboard.copy(urlStr)
                                model.say("Link copied")
                            }
                        }
                        if model.canManage(card) {
                            Button("Share", systemImage: "square.and.arrow.up") { window.panel = .share(card.id) }
                            Divider()
                            Button("Move to Trash", systemImage: "trash", role: .destructive) {
                                model.trash([card.id])
                                closeView()
                            }
                        }
                    } label: {
                        Image(systemName: "ellipsis.circle")
                            .scaledFont(18)
                            .foregroundStyle(Theme.muted)
                    }
                    .menuStyle(.borderlessButton)
                    .menuIndicator(.hidden)
                    .fixedSize()
                    .accessibilityLabel("More options")
                }
            }
            // As far as the system's own bars grow with larger text.
            .dynamicTypeSize(...DynamicTypeSize.xxLarge)
            .padding(.horizontal, 16)
            .padding(.vertical, 10)
            .background(Theme.surface)
            .overlay(alignment: .bottom) { Divider() }

            ScrollViewReader { proxy in
                ScrollView {
                    VStack(alignment: .leading, spacing: 14) {
                        // Author & breadcrumb header
                        HStack(alignment: .center, spacing: 10) {
                            FeedAvatarView(
                                name: header.primary,
                                seed: header.primaryTitle ?? header.primary,
                                gender: feed.dcardAuthorGender,
                                avatarUrl: feed.dcardAuthorAvatar,
                                size: 40,
                                allowProxy: allowAvatarProxy
                            )
                            VStack(alignment: .leading, spacing: 2) {
                                // One run of text, so a long name and place wrap as a sentence does.
                                (Text(header.primary).font(.subheadline.weight(.semibold))
                                    + Text(header.destination.map { "  ›  \($0)" } ?? "").foregroundStyle(Theme.muted)
                                    + Text(header.category == nil ? "" : "  ›  ").foregroundStyle(Theme.muted)
                                    + Text(header.category ?? "").foregroundStyle(Theme.accent))
                                .font(.caption)
                                .lineLimit(2)
                                .fixedSize(horizontal: false, vertical: true)
                                HStack(spacing: 8) {
                                    Text("\(FeedDisplay.formatRelativeTime(ms: card.createdAt)) · Synced \(syncedLabel(card.feedSyncedAt))")
                                        .font(.caption)
                                        .foregroundStyle(Theme.muted)
                                    if FeedDigest.isFeedCardSensitive(feed, settings: vault?.chat?.feed) {
                                        Text("Sensitive")
                                            .scaledFont(10, weight: .semibold)
                                            .foregroundStyle(Theme.alert)
                                            .padding(.horizontal, 6)
                                            .padding(.vertical, 1)
                                            .background(Theme.alert.opacity(0.14), in: Capsule())
                                    }
                                }
                            }
                            Spacer()
                        }

                        // Display title
                        if !parsedTitle.displayTitle.isEmpty {
                            Text(parsedTitle.displayTitle)
                                .font(.title2.weight(.bold))
                                .foregroundStyle(Theme.text)
                                .textSelection(.enabled)
                        }

                        // In-post AI summary (auto-summarizes on open when enabled, or triggered manually)
                        if feedPostAiAllowed {
                            FeedPostAiSummaryView(
                                card: card,
                                cloudAiAllowed: feedPostAiAllowed,
                                manualTrigger: postSummaryTrigger,
                                onStatusChange: { postSummaryStatus = $0 }
                            )
                        }

                        // Interleaved rich reader body (PTT ANSI/reflow, inline images, YouTube, ShortMedia, quoted posts)
                        FeedReaderBodyView(
                            card: card,
                            feed: feed,
                            originalLineBreaks: originalLineBreaks,
                            allowServerPreview: allowServerPreview,
                            allowAvatarProxy: allowAvatarProxy,
                            shortMediaGroup: shortMediaGroup,
                            onTapImage: { pressedPhoto = $0 }
                        )

                        // Clickable Dcard #topic chips
                        if !feed.dcardTopics.isEmpty {
                            FlowLayout(spacing: 6, fits: true) {
                                ForEach(Array(feed.dcardTopics.prefix(DcardFeeds.maxTopics)), id: \.self) { topic in
                                    Button {
                                        onSelectTopic?(topic)
                                        closeView()
                                    } label: {
                                        Text("#\(topic)")
                                            .scaledFont(12)
                                            .foregroundStyle(Theme.muted)
                                            .padding(.horizontal, 9)
                                            .padding(.vertical, 4)
                                            .background(Theme.sunken, in: Capsule())
                                            .overlay(Capsule().strokeBorder(Theme.line, lineWidth: 1))
                                    }
                                    .buttonStyle(.plain)
                                }
                            }
                        }

                        // Full Dcard engagement stats row (with 紫爆)
                        if feed.isDcardPost {
                            HStack(spacing: 14) {
                                if let likes = feed.dcardLikeCount, likes > 0 {
                                    Label(DcardFeeds.formatCountLabel(likes), systemImage: "heart")
                                }
                                let cCount = FeedDisplay.effectiveCommentCount(feed)
                                if cCount > 0 {
                                    Label(DcardFeeds.formatCountLabel(cCount), systemImage: "bubble.right")
                                }
                                if let saved = feed.dcardCollectionCount, saved > 0 {
                                    Label(DcardFeeds.formatCountLabel(saved), systemImage: "bookmark")
                                }
                                if let imp = impressions {
                                    Label(imp.full, systemImage: "eye")
                                        .font(.caption.weight(imp.isViral ? .semibold : .regular))
                                        .foregroundStyle(imp.isViral ? PttAnsiPalette.viralPurple : Theme.muted)
                                }
                                Spacer()
                            }
                            .font(.caption)
                            .foregroundStyle(Theme.muted)
                        }

                        // Like and Save are the only buttons under the post: the rest are at the top and in its menu.
                        let isLiked = FeedInteractionsStore.shared.vote(accountId: model.accountId, cardId: card.id) > 0
                        let isSaved = FeedInteractionsStore.shared.isSaved(accountId: model.accountId, cardId: card.id)
                        if canInteract {
                            HStack(spacing: 8) {
                                Button {
                                    let appModel = model
                                    let accId = appModel.accountId
                                    FeedInteractionsStore.shared.setVote(
                                        accountId: accId,
                                        cardId: card.id,
                                        vaultId: card.vaultId,
                                        nextVote: isLiked ? 0 : 1,
                                        api: appModel.api,
                                        isCurrentAccount: { appModel.accountId == accId },
                                        onToast: { appModel.say($0) }
                                    )
                                } label: {
                                    Label(isLiked ? "Liked" : "Like", systemImage: isLiked ? "heart.fill" : "heart")
                                        .foregroundStyle(isLiked ? Theme.alert : Theme.text)
                                }
                                .buttonStyle(.bordered)
                                .controlSize(.small)

                                Button {
                                    let appModel = model
                                    let accId = appModel.accountId
                                    FeedInteractionsStore.shared.setSaved(
                                        accountId: accId,
                                        cardId: card.id,
                                        vaultId: card.vaultId,
                                        nextSaved: !isSaved,
                                        api: appModel.api,
                                        isCurrentAccount: { appModel.accountId == accId },
                                        onToast: { appModel.say($0) }
                                    )
                                } label: {
                                    Label(isSaved ? "Saved" : "Save", systemImage: isSaved ? "bookmark.fill" : "bookmark")
                                        .foregroundStyle(isSaved ? Theme.accent : Theme.text)
                                }
                                .buttonStyle(.bordered)
                                .controlSize(.small)
                            }
                            .tint(Theme.muted)
                        }

                        VStack(alignment: .leading, spacing: 12) {
                            if feed.isPttArticle {
                                PttSeriesView(card: card)
                                PttCommentsView(
                                    card: card,
                                    allowServerPreview: allowServerPreview,
                                    shortMediaGroup: shortMediaGroup,
                                    externalRefreshSeq: pttRefreshSeq
                                )
                            } else if feed.isDcardPost {
                                DcardCommentsSection(
                                    card: card,
                                    feed: feed,
                                    allowServerPreview: allowServerPreview,
                                    allowAvatarProxy: allowAvatarProxy,
                                    shortMediaGroup: shortMediaGroup,
                                    onTapImage: { pressedPhoto = $0 }
                                )
                                .id("\(model.accountId):\(card.id)")
                            }
                        }
                        .id("feed-comments-anchor")
                    }
                    .padding(16)
                    .frame(maxWidth: 640, alignment: .leading)
                    .frame(maxWidth: .infinity, alignment: .center)
                }
                .onAppear {
                    if scrollToComments {
                        DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) {
                            withAnimation { proxy.scrollTo("feed-comments-anchor", anchor: .top) }
                        }
                    }
                }
            }
        }
    }
}

// MARK: - Feed Reader Body (`FeedReaderBody.tsx`)

struct FeedReaderBodyView: View {
    @Environment(\.colorScheme) private var scheme
    let card: Card
    let feed: CardFeedSource
    let originalLineBreaks: Bool
    let allowServerPreview: Bool
    var allowAvatarProxy: Bool = false
    let shortMediaGroup: ShortMediaGroupCoordinator
    var onTapImage: ((FeedPhotoPress) -> Void)? = nil

    // Drawn again when the device's setting changes; an entry's own comes first (`BubbleLinks.style`).
    @AppStorage("linkStyle") private var deviceLinkStyle = LinkStyle.card.rawValue
    private var linkStyle: LinkStyle {
        _ = deviceLinkStyle
        return BubbleLinks.style(card)
    }

    private enum ReaderItem: Identifiable {
        case text(id: String, attr: AttributedString, isQuote: Bool, isCode: Bool, headingLevel: Int)
        case image(id: String, url: String)
        case youtube(id: String, info: YouTubeEmbedInfo)
        case shortMedia(id: String, link: ParsedShortMediaLink)
        case quotedPost(id: String, post: DcardQuotedPost)
        case link(id: String, url: String)

        var id: String {
            switch self {
            case .text(let id, _, _, _, _): id
            case .image(let id, _): id
            case .youtube(let id, _): id
            case .shortMedia(let id, _): id
            case .quotedPost(let id, _): id
            case .link(let id, _): id
            }
        }
    }

    var body: some View {
        let built = buildItems()
        VStack(alignment: .leading, spacing: 10) {
            ForEach(built.items) { item in
                switch item {
                case .text(_, let attr, let isQuote, let isCode, let headingLevel):
                    if isCode {
                        Text(attr)
                            .font(.system(.callout, design: .monospaced))
                            .textSelection(.enabled)
                            .padding(10)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(Theme.sunken, in: RoundedRectangle(cornerRadius: 8))
                    } else if isQuote {
                        Text(attr)
                            .font(.body)
                            .foregroundStyle(Theme.muted)
                            .textSelection(.enabled)
                            .padding(.leading, 10)
                            .overlay(alignment: .leading) {
                                Rectangle().fill(Theme.line).frame(width: 3)
                            }
                    } else {
                        Text(attr)
                            .font(headingLevel == 1 ? .title3.weight(.bold) : headingLevel == 2 ? .headline : .body)
                            .textSelection(.enabled)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                case .image(_, let url):
                    FeedRemoteImageView(urlString: url, allowProxy: allowServerPreview, inPost: true, onTapImage: onTapImage)
                case .youtube(_, let info):
                    FeedYouTubeCardView(info: info)
                case .shortMedia(_, let link):
                    ShortMediaLinkCardView(
                        link: link,
                        allowServerPreview: allowServerPreview,
                        postCreatedAt: card.createdAt,
                        group: shortMediaGroup,
                        onTapImage: onTapImage
                    )
                case .quotedPost(_, let post):
                    DcardQuotedPostCardView(quoted: post, vaultId: card.vaultId, allowProxy: allowAvatarProxy)
                case .link(_, let url):
                    LinkCard(url: url, compact: linkStyle == .compact, previewing: allowServerPreview, inPost: true)
                }
            }

            // Remaining non-inline enclosure images (deduplicated)
            if !built.trailingImages.isEmpty {
                VStack(alignment: .leading, spacing: 8) {
                    ForEach(built.trailingImages, id: \.self) { url in
                        FeedRemoteImageView(urlString: url, allowProxy: allowServerPreview, inPost: true, onTapImage: onTapImage)
                    }
                }
            }

            // Remaining non-inline Dcard quoted posts
            if !built.trailingQuoted.isEmpty {
                VStack(alignment: .leading, spacing: 8) {
                    ForEach(built.trailingQuoted) { q in
                        DcardQuotedPostCardView(quoted: q, vaultId: card.vaultId, allowProxy: allowAvatarProxy)
                    }
                }
            }
        }
    }

    private func buildItems() -> (items: [ReaderItem], trailingImages: [String], trailingQuoted: [DcardQuotedPost]) {
        let feedImageSet = Set(feed.images)
        let archivedKeys = Set(feed.archivedImages.map(FeedDisplay.feedImageDedupeKey))
        let quotedById = Dictionary(feed.dcardQuotedPosts.map { ($0.postId, $0) }, uniquingKeysWith: { a, _ in a })

        let effectiveDoc: JSONValue = (feed.platform.lowercased() == "ptt" && !originalLineBreaks)
            ? PttReflow.reflowDoc(card.content) { FeedDisplay.resolveInlineImageUrl($0, feedImageSet: feedImageSet) != nil }
            : card.content

        var items: [ReaderItem] = []
        var renderedImageKeys = archivedKeys
        var renderedQuotedIds = Set<String>()
        var renderedShortMedia = Set<String>()
        var renderedYouTube = Set<String>()
        var links = FeedLinkPlacer(feed: feed, cardsAllowed: linkStyle != .off)
        var seq = 0

        func nextId(_ prefix: String) -> String {
            seq += 1
            return "\(prefix)-\(seq)"
        }

        func walkBlock(_ node: JSONValue, inQuote: Bool) {
            guard let obj = node.objectValue, let type = obj["type"]?.stringValue else { return }
            switch type {
            case "doc":
                for child in obj["content"]?.arrayValue ?? [] { walkBlock(child, inQuote: inQuote) }
            case "blockquote":
                for child in obj["content"]?.arrayValue ?? [] { walkBlock(child, inQuote: true) }
            case "bulletList", "orderedList", "listItem", "taskList", "taskItem":
                for child in obj["content"]?.arrayValue ?? [] { walkBlock(child, inQuote: inQuote) }
            case "codeBlock":
                let plain = (obj["content"]?.arrayValue ?? []).compactMap { $0.objectValue?["text"]?.stringValue }.joined()
                if !plain.isEmpty {
                    items.append(.text(id: nextId("code"), attr: AttributedString(plain), isQuote: false, isCode: true, headingLevel: 0))
                }
            case "image":
                if let src = obj["attrs"]?.objectValue?["src"]?.stringValue,
                   let clean = FeedDisplay.resolveInlineImageUrl(src, feedImageSet: feedImageSet) ?? FeedDisplay.cleanPublicHttpUrl(src),
                   !ShortMediaLink.isHostedURL(clean),
                   !ShortMediaLink.isDestructiveURL(clean) {
                    let key = FeedDisplay.feedImageDedupeKey(clean)
                    if renderedImageKeys.insert(key).inserted {
                        items.append(.image(id: nextId("img"), url: clean))
                    }
                }
            case "heading":
                let level = obj["attrs"]?.objectValue?["level"]?.intValue.map(Int.init) ?? 2
                links.noteLinks(in: obj["content"]?.arrayValue ?? [])
                let attr = renderInlineText(obj["content"]?.arrayValue ?? [])
                if !attr.characters.isEmpty {
                    items.append(.text(id: nextId("h"), attr: attr, isQuote: inQuote, isCode: false, headingLevel: level))
                }
            case "paragraph":
                let lines = PttReflow.splitInlineIntoLines(obj["content"]?.arrayValue ?? [])
                var pendingLines: [AttributedString] = []
                func flushText() {
                    guard !pendingLines.isEmpty else { return }
                    var combined = AttributedString()
                    for (idx, line) in pendingLines.enumerated() {
                        if idx > 0 { combined.append(AttributedString("\n")) }
                        combined.append(line)
                    }
                    if !String(combined.characters).trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        items.append(.text(id: nextId("p"), attr: combined, isQuote: inQuote, isCode: false, headingLevel: 0))
                    }
                    pendingLines.removeAll()
                }

                for (at, written) in lines.enumerated() {
                    let (line, cards) = links.place(written, next: at + 1 < lines.count ? lines[at + 1] : nil)
                    let mediaHits = extractLineEmbeds(
                        line: line,
                        feedImageSet: feedImageSet,
                        quotedById: quotedById,
                        renderedImageKeys: &renderedImageKeys,
                        renderedQuotedIds: &renderedQuotedIds,
                        renderedShortMedia: &renderedShortMedia,
                        renderedYouTube: &renderedYouTube
                    )
                    let textAttr = renderInlineText(line, stripUrls: mediaHits.strippedUrls)
                    if !String(textAttr.characters).trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        pendingLines.append(textAttr)
                    }
                    if !mediaHits.embeds.isEmpty || !cards.isEmpty {
                        flushText()
                        items.append(contentsOf: mediaHits.embeds)
                        for url in cards { items.append(.link(id: nextId("link"), url: url)) }
                    }
                }
                flushText()
            default:
                for child in obj["content"]?.arrayValue ?? [] { walkBlock(child, inQuote: inQuote) }
            }
        }

        walkBlock(effectiveDoc, inQuote: false)

        var trailingImages: [String] = []
        for raw in feed.images {
            guard let resolved = FeedDisplay.resolveInlineImageUrl(raw, feedImageSet: feedImageSet) ?? FeedDisplay.cleanPublicHttpUrl(raw) else { continue }
            if ShortMediaLink.isHostedURL(resolved) || ShortMediaLink.isDestructiveURL(resolved) { continue }
            let key = FeedDisplay.feedImageDedupeKey(resolved)
            if renderedImageKeys.insert(key).inserted {
                trailingImages.append(resolved)
            }
        }
        let trailingQuoted = feed.dcardQuotedPosts.filter { !renderedQuotedIds.contains($0.postId) }
        return (items, trailingImages, trailingQuoted)
    }

    private func extractLineEmbeds(
        line: [JSONValue],
        feedImageSet: Set<String>,
        quotedById: [String: DcardQuotedPost],
        renderedImageKeys: inout Set<String>,
        renderedQuotedIds: inout Set<String>,
        renderedShortMedia: inout Set<String>,
        renderedYouTube: inout Set<String>
    ) -> (embeds: [ReaderItem], strippedUrls: Set<String>) {
        var embeds: [ReaderItem] = []
        var stripped = Set<String>()
        var urls: [String] = []

        for node in line {
            guard let obj = node.objectValue, obj["type"]?.stringValue == "text" else { continue }
            if let marks = obj["marks"]?.arrayValue,
               let link = marks.first(where: { $0.objectValue?["type"]?.stringValue == "link" }),
               let href = link.objectValue?["attrs"]?.objectValue?["href"]?.stringValue {
                urls.append(href)
            } else if let text = obj["text"]?.stringValue {
                urls.append(contentsOf: FeedDisplay.extractBareUrls(text))
            }
        }

        for raw in urls {
            if let short = ShortMediaLink.parse(raw) {
                stripped.insert(raw)
                if renderedShortMedia.insert(short.canonicalUrl).inserted {
                    embeds.append(.shortMedia(id: "sm-\(short.canonicalUrl)", link: short))
                }
                continue
            }
            if let yt = FeedDisplay.parseYouTubeEmbed(raw) {
                stripped.insert(raw)
                if renderedYouTube.insert(yt.videoId).inserted {
                    renderedImageKeys.insert("ytimg:\(yt.videoId)")
                    embeds.append(.youtube(id: "yt-\(yt.videoId)", info: yt))
                }
                continue
            }
            if let dcardPost = DcardFeeds.parsePostURL(raw), let quoted = quotedById[dcardPost.postId] {
                stripped.insert(raw)
                if renderedQuotedIds.insert(quoted.postId).inserted {
                    embeds.append(.quotedPost(id: "dq-\(quoted.postId)", post: quoted))
                }
                continue
            }
            if let imgUrl = FeedDisplay.resolveInlineImageUrl(raw, feedImageSet: feedImageSet) {
                stripped.insert(raw)
                let key = FeedDisplay.feedImageDedupeKey(imgUrl)
                if renderedImageKeys.insert(key).inserted {
                    embeds.append(.image(id: "img-\(key)-\(embeds.count)", url: imgUrl))
                }
            }
        }
        return (embeds, stripped)
    }

    private func renderInlineText(_ nodes: [JSONValue], stripUrls: Set<String> = []) -> AttributedString {
        var out = AttributedString()
        for node in nodes {
            guard let obj = node.objectValue, let type = obj["type"]?.stringValue else { continue }
            if type == "cardLink" {
                let label = obj["attrs"]?.objectValue?["label"]?.stringValue ?? "Linked card"
                var piece = AttributedString(label)
                piece.foregroundColor = Theme.accent
                out.append(piece)
                continue
            }
            guard type == "text", var text = obj["text"]?.stringValue, !text.isEmpty else { continue }
            let marks = obj["marks"]?.arrayValue ?? []
            var linkHref: String?
            var pttStyle: PttStyleAttrs?
            var isBold = false
            var isItalic = false
            var isStrike = false
            var isCode = false

            for m in marks {
                guard let mObj = m.objectValue, let mType = mObj["type"]?.stringValue else { continue }
                switch mType {
                case "link": linkHref = mObj["attrs"]?.objectValue?["href"]?.stringValue
                case "pttStyle": pttStyle = PttStyleAttrs(mark: m)
                case "bold": isBold = true
                case "italic": isItalic = true
                case "strike": isStrike = true
                case "code": isCode = true
                default: break
                }
            }

            if let href = linkHref, stripUrls.contains(href),
               text.trimmingCharacters(in: .whitespacesAndNewlines) == href.trimmingCharacters(in: .whitespacesAndNewlines) {
                continue
            }
            if linkHref == nil && !stripUrls.isEmpty {
                for u in stripUrls {
                    text = text.replacingOccurrences(of: u, with: "")
                }
                if text.trimmingCharacters(in: .whitespaces).isEmpty { continue }
            }

            if let href = linkHref, let safeUrl = PttFeeds.safeHttpURL(href) {
                var piece = AttributedString(text)
                piece.link = safeUrl
                piece.foregroundColor = Theme.accent
                piece.underlineStyle = .single
                applyMarkStyle(to: &piece, pttStyle: pttStyle, bold: isBold, italic: isItalic, strike: isStrike, code: isCode)
                out.append(piece)
            } else {
                for part in Doc.splitLinks(text) {
                    var piece = AttributedString(part.text)
                    if let href = part.href, let safeUrl = PttFeeds.safeHttpURL(href) {
                        piece.link = safeUrl
                        piece.foregroundColor = Theme.accent
                        piece.underlineStyle = .single
                    }
                    applyMarkStyle(to: &piece, pttStyle: pttStyle, bold: isBold, italic: isItalic, strike: isStrike, code: isCode)
                    out.append(piece)
                }
            }
        }
        return out
    }

    private func applyMarkStyle(to piece: inout AttributedString, pttStyle: PttStyleAttrs?, bold: Bool, italic: Bool, strike: Bool, code: Bool) {
        if let pttStyle {
            let styled = PttAnsiPalette.style(for: pttStyle, scheme: scheme)
            if let fg = styled.fg { piece.foregroundColor = fg }
            if let bg = styled.bg { piece.backgroundColor = bg }
            if let w = styled.weight {
                piece.font = .body.weight(w)
            }
        }
        if bold { piece.inlinePresentationIntent = (piece.inlinePresentationIntent ?? []).union(.stronglyEmphasized) }
        if italic { piece.inlinePresentationIntent = (piece.inlinePresentationIntent ?? []).union(.emphasized) }
        if strike { piece.strikethroughStyle = .single }
        if code { piece.font = .system(.callout, design: .monospaced) }
    }
}

// MARK: - Dcard Comments Section (`DcardComments.tsx`)

// MARK: - Shared Comment Media Body (inline images, YouTube, ShortMedia)

struct CommentMediaTextView: View {
    let text: String
    let allowServerPreview: Bool
    var postCreatedAt: Int64? = nil
    var shortMediaGroup: ShortMediaGroupCoordinator? = nil
    var onTapImage: ((FeedPhotoPress) -> Void)? = nil

    private var parsed: (attr: AttributedString, images: [String], youtubes: [YouTubeEmbedInfo], shortLinks: [ParsedShortMediaLink]) {
        var images: [String] = []
        var youtubes: [YouTubeEmbedInfo] = []
        var shortLinks: [ParsedShortMediaLink] = []
        var seenImg = Set<String>()
        var seenYt = Set<String>()
        var seenShort = Set<String>()

        var attr = AttributedString()
        for part in Doc.splitLinks(text) {
            if let href = part.href {
                if let short = ShortMediaLink.parse(href) {
                    if shortLinks.count < 8 && seenShort.insert(short.canonicalUrl).inserted {
                        shortLinks.append(short)
                    }
                    continue
                }
                if let yt = FeedDisplay.parseYouTubeEmbed(href) {
                    if youtubes.count < 2 && seenYt.insert(yt.videoId).inserted {
                        youtubes.append(yt)
                    }
                    continue
                }
                if let img = FeedDisplay.resolveInlineImageUrl(href) {
                    if images.count < 3 && seenImg.insert(FeedDisplay.feedImageDedupeKey(img)).inserted {
                        images.append(img)
                    }
                    continue
                }
                var piece = AttributedString(part.text)
                if let safe = PttFeeds.safeHttpURL(href) {
                    piece.link = safe
                    piece.foregroundColor = Theme.accent
                    piece.underlineStyle = .single
                }
                attr.append(piece)
            } else {
                attr.append(AttributedString(part.text))
            }
        }
        return (attr, images, youtubes, shortLinks)
    }

    var body: some View {
        let data = parsed
        VStack(alignment: .leading, spacing: 6) {
            if !String(data.attr.characters).trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                Text(data.attr)
                    .scaledFont(13.5)
                    .foregroundStyle(Theme.text)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if !data.images.isEmpty {
                FlowLayout(spacing: 6, fits: true) {
                    ForEach(data.images, id: \.self) { imgUrl in
                        FeedRemoteImageView(
                            urlString: imgUrl,
                            allowProxy: allowServerPreview,
                            compactThumb: true,
                            stickerMaxEdge: 120,
                            among: data.images,
                            onTapImage: onTapImage
                        )
                    }
                }
            }
            ForEach(data.youtubes, id: \.videoId) { yt in
                FeedYouTubeCardView(info: yt, compact: true)
            }
            ForEach(data.shortLinks, id: \.canonicalUrl) { link in
                ShortMediaLinkCardView(
                    link: link,
                    allowServerPreview: allowServerPreview,
                    postCreatedAt: postCreatedAt,
                    compact: true,
                    group: shortMediaGroup,
                    onTapImage: onTapImage
                )
            }
        }
    }
}
