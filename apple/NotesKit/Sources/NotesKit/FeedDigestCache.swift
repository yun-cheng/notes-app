import Foundation

/// Frozen For You ranking inputs captured when a Feed Space cache entry is created or explicitly refreshed,
/// preventing cards from jumping mid-scroll during background SWR revalidation or while voting.
public struct FeedRankingSnapshot: Codable, Sendable, Equatable {
    public let profile: FeedTasteProfile
    public let votes: [String: Int]
    public let nowMs: Int64

    public init(profile: FeedTasteProfile, votes: [String: Int], nowMs: Int64) {
        self.profile = profile
        self.votes = votes
        self.nowMs = nowMs
    }
}

/// Per-scope in-memory SWR entry for a Feed Space (or the `"__all__"` global warmup scope).
public struct FeedDigestCacheEntry: Sendable, Equatable {
    public let scopeKey: String
    public let lang: String
    /// Canonical per-space `vault.chat.feed.summaryLang` (`""` when inheriting account default, `"auto"`, or BCP-47 tag).
    public let spaceSummaryLang: String
    /// `0` when hydrated from disk so the UI renders immediately at t=0ms and triggers one background revalidation.
    public var fetchedAt: Int64
    public var aiAvailable: Bool
    public var profile: FeedTasteProfile
    public var enrichments: [String: FeedCardAi]
    public var votes: [String: Int]
    public var saved: [String: Int64]
    public var rankingSnapshot: FeedRankingSnapshot
    public var seededFromGlobal: Bool
    public var persistable: Bool
    public var latestMorningBriefing: FeedBriefing?
    /// In memory only: too big to keep on the device, and fetched again with the rest.
    public var embeddings: [String: String]
    /// In memory only, like the embeddings.
    public var discoveries: [FeedBoardDiscovery]

    public init(
        scopeKey: String,
        lang: String,
        spaceSummaryLang: String = "",
        fetchedAt: Int64,
        aiAvailable: Bool,
        profile: FeedTasteProfile,
        enrichments: [String: FeedCardAi],
        votes: [String: Int],
        saved: [String: Int64],
        rankingSnapshot: FeedRankingSnapshot,
        seededFromGlobal: Bool,
        persistable: Bool,
        latestMorningBriefing: FeedBriefing? = nil,
        embeddings: [String: String] = [:],
        discoveries: [FeedBoardDiscovery] = []
    ) {
        self.scopeKey = scopeKey
        self.lang = lang
        self.spaceSummaryLang = FeedDigest.canonicalFeedLang(spaceSummaryLang)
        self.fetchedAt = fetchedAt
        self.aiAvailable = aiAvailable
        self.profile = profile
        self.enrichments = enrichments
        self.votes = votes
        self.saved = saved
        self.rankingSnapshot = rankingSnapshot
        self.seededFromGlobal = seededFromGlobal
        self.persistable = persistable
        self.latestMorningBriefing = latestMorningBriefing
        self.embeddings = embeddings
        self.discoveries = discoveries
    }
}

public struct PersistedFeedDigestScope: Codable, Sendable, Equatable {
    public let scopeKey: String
    public let lang: String
    public let spaceSummaryLang: String?
    public let fetchedAt: Int64
    public let aiAvailable: Bool
    public let profile: FeedTasteProfile
    public let enrichments: [FeedCardAi]
    public let votes: [String: Int]
    public let saved: [String: Int64]?
    public let seededFromGlobal: Bool?

    public init(
        scopeKey: String,
        lang: String,
        spaceSummaryLang: String? = nil,
        fetchedAt: Int64,
        aiAvailable: Bool,
        profile: FeedTasteProfile,
        enrichments: [FeedCardAi],
        votes: [String: Int],
        saved: [String: Int64]? = nil,
        seededFromGlobal: Bool? = nil
    ) {
        self.scopeKey = scopeKey
        self.lang = lang
        let canon = FeedDigest.canonicalFeedLang(spaceSummaryLang)
        self.spaceSummaryLang = canon.isEmpty ? nil : canon
        self.fetchedAt = fetchedAt
        self.aiAvailable = aiAvailable
        self.profile = profile
        self.enrichments = enrichments
        self.votes = votes
        self.saved = saved
        self.seededFromGlobal = seededFromGlobal
    }
}

public struct PersistedFeedDigestAccount: Codable, Sendable, Equatable {
    public let v: Int
    public let savedAt: Int64
    public let scopes: [PersistedFeedDigestScope]

    public init(v: Int = 1, savedAt: Int64, scopes: [PersistedFeedDigestScope]) {
        self.v = v
        self.savedAt = savedAt
        self.scopes = scopes
    }
}

/// Pure-Swift per-account, per-space SWR cache engine matching Web's `src/ui/feedDigestCache.ts`.
public struct FeedDigestCacheEngine: Sendable {
    public static let freshMs: Int64 = 300_000
    public static let maxScopesPerAccount = 16
    public static let maxPersistedScopes = 16
    public static let maxPersistedEnrichmentsPerScope = 200
    public static let maxPersistedVotesPerScope = 250
    public static let persistedMaxAgeMs: Int64 = 7 * 86_400_000
    public static let allScopeKey = "__all__"

    private struct AccountState: Sendable {
        var scopes: [String: FeedDigestCacheEntry] = [:]
        var lruOrder: [String] = []
    }

    private var accounts: [String: AccountState] = [:]

    public init() {}

    public static func scopeKey(for vaultId: String?) -> String {
        guard let vaultId, !vaultId.isEmpty else { return allScopeKey }
        return vaultId
    }

    /// Whether a space's summaries may be made, shown and kept in memory: a PIN or hidden one's too, while it's unlocked.
    /// Only an open one's are written to the device (`encodePersisted`).
    public static func isVaultEligible(_ vault: Vault, lockedVaults: Set<String>) -> Bool {
        vault.allowsFeedAi && !lockedVaults.contains(vault.id)
    }

    public static func isFresh(_ entry: FeedDigestCacheEntry?, nowMs: Int64) -> Bool {
        guard let entry, entry.fetchedAt > 0, !entry.seededFromGlobal else { return false }
        let age = nowMs - entry.fetchedAt
        return age >= 0 && age < freshMs
    }

    private static func isValidAccount(_ accountId: String) -> Bool {
        !accountId.isEmpty && accountId != "local"
    }

    public func entry(
        accountId: String,
        vaultId: String?,
        expectedLang: String? = nil,
        expectedSpaceSummaryLang: String? = nil
    ) -> FeedDigestCacheEntry? {
        guard Self.isValidAccount(accountId), let acc = accounts[accountId] else { return nil }
        let key = Self.scopeKey(for: vaultId)
        guard let hit = acc.scopes[key] else { return nil }
        if let expectedSpaceSummaryLang {
            let expectedCanon = FeedDigest.canonicalFeedLang(expectedSpaceSummaryLang)
            if hit.spaceSummaryLang != expectedCanon {
                return nil
            }
        }
        if let expectedLang, !expectedLang.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
           !hit.lang.isEmpty,
           !TranslationCore.sameLanguageCode(hit.lang, expectedLang) {
            return nil
        }
        return hit
    }

    public mutating func hydrate(accountId: String, persistedData: Data, nowMs: Int64) {
        guard Self.isValidAccount(accountId) else { return }
        guard let payload = try? JSONDecoder().decode(PersistedFeedDigestAccount.self, from: persistedData),
              payload.v == 1 else { return }
        if nowMs - payload.savedAt > Self.persistedMaxAgeMs { return }
        var state = accounts[accountId] ?? AccountState()
        for scope in payload.scopes {
            // Never overwrite an already-live RAM entry with older disk data.
            if let existing = state.scopes[scope.scopeKey], existing.fetchedAt > 0 { continue }
            var enrichMap: [String: FeedCardAi] = [:]
            enrichMap.reserveCapacity(scope.enrichments.count)
            for item in scope.enrichments where !item.cardId.isEmpty {
                enrichMap[item.cardId] = item
            }
            let entry = FeedDigestCacheEntry(
                scopeKey: scope.scopeKey,
                lang: scope.lang,
                spaceSummaryLang: scope.spaceSummaryLang ?? "",
                fetchedAt: 0,
                aiAvailable: scope.aiAvailable,
                profile: scope.profile,
                enrichments: enrichMap,
                votes: scope.votes,
                saved: scope.saved ?? [:],
                rankingSnapshot: FeedRankingSnapshot(profile: scope.profile, votes: scope.votes, nowMs: nowMs),
                seededFromGlobal: scope.seededFromGlobal ?? false,
                persistable: true
            )
            state.scopes[scope.scopeKey] = entry
            touchLRU(&state, scopeKey: scope.scopeKey)
        }
        trimRAM(&state)
        accounts[accountId] = state
    }

    /// What's written to the device, where it stays while spaces are locked: so only what's from `openVaultIds`, the spaces
    /// with no PIN that aren't hidden (`Vault.isOpenToFeedAi`).
    public func encodePersisted(accountId: String, openVaultIds: Set<String>, nowMs: Int64) -> Data? {
        guard Self.isValidAccount(accountId), let state = accounts[accountId] else { return nil }
        let candidates: [FeedDigestCacheEntry] = state.scopes.values.compactMap { entry in
            guard entry.persistable else { return nil }
            guard entry.scopeKey == Self.allScopeKey else { return openVaultIds.contains(entry.scopeKey) ? entry : nil }
            var all = entry
            all.enrichments = entry.enrichments.filter { openVaultIds.contains($0.value.vaultId) }
            guard !all.enrichments.isEmpty else { return nil }
            all.votes = entry.votes.filter { all.enrichments[$0.key] != nil }
            all.saved = entry.saved.filter { all.enrichments[$0.key] != nil }
            return all
        }
        guard !candidates.isEmpty else { return nil }
        // Never let empty background-warmed spaces evict active spaces that hold summaries.
        let ordered = candidates.sorted { a, b in
            let aHas = !a.enrichments.isEmpty ? 1 : 0
            let bHas = !b.enrichments.isEmpty ? 1 : 0
            if aHas != bHas { return aHas > bHas }
            if a.fetchedAt != b.fetchedAt { return a.fetchedAt > b.fetchedAt }
            return a.scopeKey < b.scopeKey
        }
        let persistedScopes: [PersistedFeedDigestScope] = ordered.prefix(Self.maxPersistedScopes).map { entry in
            let cappedEnrichments = Array(
                entry.enrichments.values
                    .sorted { $0.updatedAt != $1.updatedAt ? $0.updatedAt > $1.updatedAt : $0.cardId < $1.cardId }
                    .prefix(Self.maxPersistedEnrichmentsPerScope)
            )
            let cappedVotes: [String: Int] = {
                guard entry.votes.count > Self.maxPersistedVotesPerScope else { return entry.votes }
                var out: [String: Int] = [:]
                out.reserveCapacity(Self.maxPersistedVotesPerScope)
                for (k, v) in entry.votes.sorted(by: { $0.key < $1.key }).prefix(Self.maxPersistedVotesPerScope) {
                    out[k] = v
                }
                return out
            }()
            let cappedSaved: [String: Int64]? = {
                guard !entry.saved.isEmpty else { return nil }
                guard entry.saved.count > Self.maxPersistedVotesPerScope else { return entry.saved }
                var out: [String: Int64] = [:]
                out.reserveCapacity(Self.maxPersistedVotesPerScope)
                for (k, v) in entry.saved.sorted(by: { $0.value > $1.value }).prefix(Self.maxPersistedVotesPerScope) {
                    out[k] = v
                }
                return out
            }()
            return PersistedFeedDigestScope(
                scopeKey: entry.scopeKey,
                lang: entry.lang,
                spaceSummaryLang: entry.spaceSummaryLang.isEmpty ? nil : entry.spaceSummaryLang,
                fetchedAt: entry.fetchedAt,
                aiAvailable: entry.aiAvailable,
                profile: entry.profile,
                enrichments: cappedEnrichments,
                votes: cappedVotes,
                saved: cappedSaved,
                seededFromGlobal: entry.seededFromGlobal
            )
        }
        let payload = PersistedFeedDigestAccount(v: 1, savedAt: nowMs, scopes: persistedScopes)
        return try? JSONEncoder().encode(payload)
    }

    public mutating func put(
        accountId: String,
        vaultId: String?,
        response: FeedDigestStateResponse,
        lang: String,
        spaceSummaryLang: String = "",
        persistable: Bool,
        preserveRankingSnapshot: Bool,
        seededFromGlobal: Bool = false,
        nowMs: Int64
    ) {
        guard Self.isValidAccount(accountId) else { return }
        let key = Self.scopeKey(for: vaultId)
        var state = accounts[accountId] ?? AccountState()
        let existing = state.scopes[key]
        var enrichMap: [String: FeedCardAi] = [:]
        enrichMap.reserveCapacity(response.enrichments.count)
        for item in response.enrichments where !item.cardId.isEmpty {
            enrichMap[item.cardId] = item
        }
        let snapshot: FeedRankingSnapshot = (preserveRankingSnapshot && existing != nil)
            ? existing!.rankingSnapshot
            : FeedRankingSnapshot(profile: response.profile, votes: response.votes, nowMs: nowMs)
        let entry = FeedDigestCacheEntry(
            scopeKey: key,
            lang: lang,
            spaceSummaryLang: spaceSummaryLang,
            fetchedAt: nowMs,
            aiAvailable: response.aiAvailable,
            profile: response.profile,
            enrichments: enrichMap,
            votes: response.votes,
            saved: response.saved ?? [:],
            rankingSnapshot: snapshot,
            seededFromGlobal: seededFromGlobal,
            persistable: persistable,
            latestMorningBriefing: response.latestMorningBriefing,
            embeddings: response.embeddings ?? [:],
            discoveries: response.discoveries ?? []
        )
        state.scopes[key] = entry
        touchLRU(&state, scopeKey: key)
        trimRAM(&state)
        accounts[accountId] = state
    }

    /// Seeds `"__all__"` and per-space scopes from a boot-time global `GET /api/feeds/digest` response,
    /// strictly filtering to `eligibleFeedVaultIds`, never downgrading fresher direct per-space entries,
    /// and never persisting empty background-warmed spaces to disk.
    public mutating func seedFromGlobal(
        accountId: String,
        response: FeedDigestStateResponse,
        eligibleFeedVaultIds: Set<String>,
        lang: String,
        spaceSummaryLangByVault: [String: String] = [:],
        effectiveLangByVault: [String: String] = [:],
        preserveRankingSnapshot: Bool = true,
        nowMs: Int64
    ) {
        guard Self.isValidAccount(accountId), !eligibleFeedVaultIds.isEmpty else { return }
        var state = accounts[accountId] ?? AccountState()

        var byVault: [String: [String: FeedCardAi]] = [:]
        var allEnrichments: [String: FeedCardAi] = [:]
        for item in response.enrichments {
            guard !item.cardId.isEmpty, eligibleFeedVaultIds.contains(item.vaultId) else { continue }
            byVault[item.vaultId, default: [:]][item.cardId] = item
            allEnrichments[item.cardId] = item
        }

        let eligibleCardIds = Set(allEnrichments.keys)
        let allVotes = response.votes.filter { eligibleCardIds.contains($0.key) }
        let allSaved = (response.saved ?? [:]).filter { eligibleCardIds.contains($0.key) }

        let existingAll = state.scopes[Self.allScopeKey]
        let allSnap: FeedRankingSnapshot = (preserveRankingSnapshot && existingAll != nil)
            ? existingAll!.rankingSnapshot
            : FeedRankingSnapshot(profile: response.profile, votes: allVotes, nowMs: nowMs)
        state.scopes[Self.allScopeKey] = FeedDigestCacheEntry(
            scopeKey: Self.allScopeKey,
            lang: lang,
            spaceSummaryLang: "",
            fetchedAt: nowMs,
            aiAvailable: response.aiAvailable,
            profile: response.profile,
            enrichments: allEnrichments,
            votes: allVotes,
            saved: allSaved,
            rankingSnapshot: allSnap,
            seededFromGlobal: false,
            persistable: !allEnrichments.isEmpty,
            latestMorningBriefing: response.latestMorningBriefing,
            embeddings: (response.embeddings ?? [:]).filter { eligibleCardIds.contains($0.key) },
            discoveries: response.discoveries ?? []
        )
        touchLRU(&state, scopeKey: Self.allScopeKey)

        for vid in eligibleFeedVaultIds.sorted() {
            let existing = state.scopes[vid]
            let vaultSummaryLang = FeedDigest.canonicalFeedLang(spaceSummaryLangByVault[vid])
            let effectiveScopeLang: String = {
                if let explicit = effectiveLangByVault[vid]?.trimmingCharacters(in: .whitespacesAndNewlines), !explicit.isEmpty {
                    return explicit
                }
                if !vaultSummaryLang.isEmpty && vaultSummaryLang != FeedDigest.summaryLangAuto {
                    return vaultSummaryLang
                }
                return lang
            }()
            // Never downgrade a fresher direct per-space cache entry matching the current space language.
            if let existing, !existing.seededFromGlobal, Self.isFresh(existing, nowMs: nowMs),
               existing.spaceSummaryLang == vaultSummaryLang {
                continue
            }
            var merged: [String: FeedCardAi] = [:]
            if let existing, existing.spaceSummaryLang == vaultSummaryLang,
               TranslationCore.sameLanguageCode(existing.lang, effectiveScopeLang) || existing.lang.isEmpty || effectiveScopeLang.isEmpty {
                merged = existing.enrichments
            }
            if let incoming = byVault[vid] {
                for (cid, item) in incoming {
                    merged[cid] = item
                }
            }
            let scopedCardIds = Set(merged.keys)
            let scopedVotes = response.votes.filter { scopedCardIds.contains($0.key) }
            let scopedSaved: [String: Int64]
            if let incomingSaved = response.saved {
                scopedSaved = incomingSaved.filter { scopedCardIds.contains($0.key) }
            } else {
                scopedSaved = (existing?.saved ?? [:]).filter { scopedCardIds.contains($0.key) }
            }
            let snap: FeedRankingSnapshot = (preserveRankingSnapshot && existing != nil)
                ? existing!.rankingSnapshot
                : FeedRankingSnapshot(profile: response.profile, votes: scopedVotes, nowMs: nowMs)
            state.scopes[vid] = FeedDigestCacheEntry(
                scopeKey: vid,
                lang: effectiveScopeLang,
                spaceSummaryLang: vaultSummaryLang,
                fetchedAt: nowMs,
                aiAvailable: response.aiAvailable,
                profile: response.profile,
                enrichments: merged,
                votes: scopedVotes,
                saved: scopedSaved,
                rankingSnapshot: snap,
                seededFromGlobal: true,
                persistable: !merged.isEmpty,
                embeddings: (response.embeddings ?? [:]).filter { scopedCardIds.contains($0.key) }
            )
            touchLRU(&state, scopeKey: vid)
        }

        trimRAM(&state)
        accounts[accountId] = state
    }

    public mutating func patchEnrichments(
        accountId: String,
        items: [FeedCardAi],
        persistableVaultIds: Set<String>
    ) {
        guard Self.isValidAccount(accountId), !items.isEmpty else { return }
        guard var state = accounts[accountId] else { return }
        var changed = false
        for item in items where !item.cardId.isEmpty {
            let isPersistable = persistableVaultIds.contains(item.vaultId)
            guard isPersistable else {
                // Never persist or retain an ineligible vault's enrichments in SWR cache (per-space or "__all__").
                if state.scopes.removeValue(forKey: item.vaultId) != nil {
                    state.lruOrder.removeAll { $0 == item.vaultId }
                    changed = true
                }
                if var all = state.scopes[Self.allScopeKey],
                   all.enrichments.values.contains(where: { $0.vaultId == item.vaultId }) {
                    all.enrichments = all.enrichments.filter { $0.value.vaultId != item.vaultId }
                    let remainingIds = Set(all.enrichments.keys)
                    all.votes = all.votes.filter { remainingIds.contains($0.key) }
                    all.saved = all.saved.filter { remainingIds.contains($0.key) }
                    all.persistable = !all.enrichments.isEmpty
                    state.scopes[Self.allScopeKey] = all
                    changed = true
                }
                continue
            }
            if var scoped = state.scopes[item.vaultId] {
                let scopedAllowsPerPostLang = scoped.spaceSummaryLang == FeedDigest.summaryLangAuto
                    || (scoped.spaceSummaryLang.isEmpty && FeedDigest.canonicalFeedLang(scoped.profile.lang).isEmpty)
                if scopedAllowsPerPostLang || scoped.lang.isEmpty || item.lang.isEmpty || TranslationCore.sameLanguageCode(scoped.lang, item.lang) {
                    scoped.enrichments[item.cardId] = item
                    scoped.persistable = true
                    state.scopes[item.vaultId] = scoped
                    changed = true
                }
            }
            if var all = state.scopes[Self.allScopeKey] {
                let allAllowsPerPostLang = FeedDigest.canonicalFeedLang(all.profile.lang).isEmpty
                    || !(state.scopes[item.vaultId]?.spaceSummaryLang.isEmpty ?? true)
                if allAllowsPerPostLang || all.lang.isEmpty || item.lang.isEmpty || TranslationCore.sameLanguageCode(all.lang, item.lang) {
                    all.enrichments[item.cardId] = item
                    all.persistable = true
                    state.scopes[Self.allScopeKey] = all
                    changed = true
                }
            }
        }
        if changed { accounts[accountId] = state }
    }

    public mutating func patchProfile(
        accountId: String,
        profile: FeedTasteProfile,
        rerankScopeKey: String? = nil,
        rerankAll: Bool = false,
        nowMs: Int64
    ) {
        guard Self.isValidAccount(accountId), var state = accounts[accountId] else { return }
        let nextLang = FeedDigest.canonicalFeedLang(profile.lang)
        var toRemove: [String] = []
        for (key, var entry) in state.scopes {
            let prevProfileLang = FeedDigest.canonicalFeedLang(entry.profile.lang)
            let profileLangChanged = prevProfileLang != nextLang
            // Global profile.lang changes invalidate "__all__" and every space inheriting account default
            // (spaceSummaryLang.isEmpty), while preserving spaces with an explicit per-space override.
            let inheritsProfileLang = (key == Self.allScopeKey) || entry.spaceSummaryLang.isEmpty
            if inheritsProfileLang {
                if profileLangChanged
                    || (!nextLang.isEmpty && !entry.lang.isEmpty && !TranslationCore.sameLanguageCode(entry.lang, nextLang)) {
                    toRemove.append(key)
                    continue
                }
            }
            entry.profile = profile
            if rerankAll || rerankScopeKey == key {
                entry.rankingSnapshot = FeedRankingSnapshot(profile: profile, votes: entry.votes, nowMs: nowMs)
            }
            state.scopes[key] = entry
        }
        for key in toRemove {
            state.scopes.removeValue(forKey: key)
            state.lruOrder.removeAll { $0 == key }
        }
        accounts[accountId] = state
    }

    /// Evicts any cached space whose persisted `vault.chat.feed.summaryLang` changed (e.g. via sync from another device).
    @discardableResult
    public mutating func pruneMismatchedSpaceLangs(accountId: String, spaceSummaryLangByVault: [String: String]) -> Bool {
        guard Self.isValidAccount(accountId), var state = accounts[accountId] else { return false }
        var evictedVaultIds = Set<String>()
        for (key, entry) in state.scopes where key != Self.allScopeKey {
            let expected = FeedDigest.canonicalFeedLang(spaceSummaryLangByVault[key])
            if entry.spaceSummaryLang != expected {
                evictedVaultIds.insert(key)
            }
        }
        guard !evictedVaultIds.isEmpty else { return false }
        for vid in evictedVaultIds {
            state.scopes.removeValue(forKey: vid)
            state.lruOrder.removeAll { $0 == vid }
        }
        if var all = state.scopes[Self.allScopeKey] {
            all.enrichments = all.enrichments.filter { !evictedVaultIds.contains($0.value.vaultId) }
            let remainingIds = Set(all.enrichments.keys)
            all.votes = all.votes.filter { remainingIds.contains($0.key) }
            all.saved = all.saved.filter { remainingIds.contains($0.key) }
            all.persistable = !all.enrichments.isEmpty
            all.latestMorningBriefing = nil
            state.scopes[Self.allScopeKey] = all
        }
        accounts[accountId] = state
        return true
    }

    /// Promotes an already-fetched RAM entry to persistable once vault metadata syncs and confirms eligibility.
    @discardableResult
    public mutating func promoteToPersistableIfEligible(accountId: String, vaultId: String, expectedSpaceSummaryLang: String) -> Bool {
        guard Self.isValidAccount(accountId), !vaultId.isEmpty, var state = accounts[accountId] else { return false }
        guard var entry = state.scopes[vaultId], !entry.persistable, entry.fetchedAt > 0 else { return false }
        let canon = FeedDigest.canonicalFeedLang(expectedSpaceSummaryLang)
        guard entry.spaceSummaryLang == canon else { return false }
        entry.persistable = true
        state.scopes[vaultId] = entry
        accounts[accountId] = state
        return true
    }

    /// Once a suggested board is followed, it's no longer suggested anywhere.
    public mutating func forgetDiscovery(accountId: String, board: String) {
        guard var state = accounts[accountId] else { return }
        for key in Array(state.scopes.keys) { state.scopes[key]?.discoveries.removeAll { $0.board == board } }
        accounts[accountId] = state
    }

    public mutating func patchVote(
        accountId: String,
        cardId: String,
        vote: Int,
        vaultId: String? = nil,
        profile: FeedTasteProfile? = nil
    ) {
        guard Self.isValidAccount(accountId), !cardId.isEmpty, var state = accounts[accountId] else { return }
        let clamped = vote > 0 ? 1 : (vote < 0 ? -1 : 0)
        for (key, var entry) in state.scopes {
            let shouldUpdateCard: Bool
            if let vaultId, !vaultId.isEmpty {
                shouldUpdateCard = (key == vaultId) || (key == Self.allScopeKey && entry.enrichments[cardId] != nil)
            } else {
                shouldUpdateCard = entry.enrichments[cardId] != nil || entry.votes[cardId] != nil || entry.saved[cardId] != nil
            }
            if shouldUpdateCard {
                if clamped == 0 {
                    entry.votes.removeValue(forKey: cardId)
                } else {
                    entry.votes[cardId] = clamped
                }
            }
            if let profile { entry.profile = profile }
            state.scopes[key] = entry
        }
        accounts[accountId] = state
    }

    public mutating func patchSaved(
        accountId: String,
        cardId: String,
        savedAt: Int64,
        vaultId: String? = nil
    ) {
        guard Self.isValidAccount(accountId), !cardId.isEmpty, var state = accounts[accountId] else { return }
        for (key, var entry) in state.scopes {
            let shouldUpdateCard: Bool
            if let vaultId, !vaultId.isEmpty {
                shouldUpdateCard = (key == vaultId) || (key == Self.allScopeKey && entry.enrichments[cardId] != nil)
            } else {
                shouldUpdateCard = entry.enrichments[cardId] != nil || entry.votes[cardId] != nil || entry.saved[cardId] != nil
            }
            if shouldUpdateCard {
                if savedAt > 0 {
                    entry.saved[cardId] = savedAt
                } else {
                    entry.saved.removeValue(forKey: cardId)
                }
                state.scopes[key] = entry
            }
        }
        accounts[accountId] = state
    }

    public mutating func clearForVault(accountId: String, vaultId: String) {
        guard Self.isValidAccount(accountId), !vaultId.isEmpty, var state = accounts[accountId] else { return }
        state.scopes.removeValue(forKey: vaultId)
        state.lruOrder.removeAll { $0 == vaultId }
        if var all = state.scopes[Self.allScopeKey] {
            all.enrichments = all.enrichments.filter { $0.value.vaultId != vaultId }
            let remainingIds = Set(all.enrichments.keys)
            all.votes = all.votes.filter { remainingIds.contains($0.key) }
            all.saved = all.saved.filter { remainingIds.contains($0.key) }
            all.persistable = !all.enrichments.isEmpty
            all.latestMorningBriefing = nil
            state.scopes[Self.allScopeKey] = all
        }
        accounts[accountId] = state
    }

    /// Strips any scopes or enrichments of vaults that are locked, or no longer allow feed AI.
    @discardableResult
    public mutating func pruneIneligible(accountId: String, eligibleVaultIds: Set<String>) -> Bool {
        guard Self.isValidAccount(accountId), var state = accounts[accountId] else { return false }
        var changed = false
        for key in Array(state.scopes.keys) where key != Self.allScopeKey {
            if !eligibleVaultIds.contains(key) {
                state.scopes.removeValue(forKey: key)
                state.lruOrder.removeAll { $0 == key }
                changed = true
            }
        }
        if var all = state.scopes[Self.allScopeKey] {
            let before = all.enrichments.count
            let removedIds = Set(all.enrichments.values.filter { !eligibleVaultIds.contains($0.vaultId) }.map(\.cardId))
            all.enrichments = all.enrichments.filter { eligibleVaultIds.contains($0.value.vaultId) }
            let remainingIds = Set(all.enrichments.keys)
            let prevVotes = all.votes.count
            let prevSaved = all.saved.count
            all.votes = all.votes.filter { !removedIds.contains($0.key) && (remainingIds.isEmpty ? false : remainingIds.contains($0.key)) }
            all.saved = all.saved.filter { !removedIds.contains($0.key) && (remainingIds.isEmpty ? false : remainingIds.contains($0.key)) }
            let scopeMutated = changed || all.enrichments.count != before || all.votes.count != prevVotes || all.saved.count != prevSaved
            if scopeMutated {
                all.persistable = !all.enrichments.isEmpty
                all.latestMorningBriefing = nil
                state.scopes[Self.allScopeKey] = all
                changed = true
            }
        }
        if changed { accounts[accountId] = state }
        return changed
    }

    /// Forgets the locked spaces', in every account. The rest stay: another PIN space still unlocked has no copy on the
    /// device to come back from.
    public mutating func clearMemoryOnLock(lockedVaultIds: Set<String>) {
        for accountId in Array(accounts.keys) {
            for vaultId in lockedVaultIds { clearForVault(accountId: accountId, vaultId: vaultId) }
        }
    }

    public mutating func clear(accountId: String? = nil) {
        if let accountId {
            accounts.removeValue(forKey: accountId)
        } else {
            accounts.removeAll()
        }
    }

    private mutating func touchLRU(_ state: inout AccountState, scopeKey: String) {
        state.lruOrder.removeAll { $0 == scopeKey }
        state.lruOrder.append(scopeKey)
    }

    private mutating func trimRAM(_ state: inout AccountState) {
        while state.scopes.count > Self.maxScopesPerAccount {
            // Prefer evicting oldest empty scope first so empty warmed spaces never evict active summaries.
            if let emptyIdx = state.lruOrder.firstIndex(where: { key in
                key != Self.allScopeKey && (state.scopes[key]?.enrichments.isEmpty ?? true)
            }) {
                let evicted = state.lruOrder.remove(at: emptyIdx)
                state.scopes.removeValue(forKey: evicted)
            } else if let oldest = state.lruOrder.first {
                state.lruOrder.removeFirst()
                state.scopes.removeValue(forKey: oldest)
            } else {
                break
            }
        }
    }
}
