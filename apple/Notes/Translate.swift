import NaturalLanguage
import NotesKit
import SwiftUI
import Translation

/// Whole-space & per-entry translation engine on macOS/iOS, matching Web (`src/ui/translate.ts` + `spaceTranslate.tsx`)
/// and Android (`SpaceTranslate.kt`), sharing the exact same server endpoints, D1 `card_translations` cache, and synced
/// `drafts` (`kind = "translate"`).
@MainActor
@Observable
final class Translations {
    static let shared = Translations()

    enum State: Hashable {
        case working
        case done(SavedTranslation)
        case onDevice(pieces: [String], to: String, auto: Bool, persist: Bool)
    }

    enum SpaceStatus: Hashable { case idle, working, limit, unavailable, failed }

    struct DraftTranslateResult: Sendable {
        var kind: String // "done" | "same" | "limit" | "failed"
        var from: String = "und"
        var to: String = ""
        var pieces: [String] = []
        var via: TranslationEngine? = nil
        var sig: String? = nil
    }

    private static let cursorKey = "translations:since"
    private static let maxEntryPieces = 60
    private static let maxEntryChars = 8000
    private static let batchSize = 8
    private static let batchMaxChars = 10_000

    /// Reactive per-card translation states observed by bubbles, reply quotes, and pinned banners.
    var states: [String: State] = [:]
    /// Per-space configs synced via `Drafts` (`kind = "translate"`, `key = vaultId`).
    var spaceConfigs: [String: SpaceTranslateConfig] = [:]
    /// Account-wide "Do not auto-translate" language list synced via `Drafts` (`key = "_prefs"`).
    var skipLangs: [String] = []
    /// Daily server Gemma 4 quota (`used / limit`).
    var usage: TranslateUsage? = nil
    /// Bumped on any translation or config mutation so sidebar previews and selectors recompute.
    var revision: Int = 0

    /// Live status for each space's auto-translation drain loop.
    var spaceStatus: [String: SpaceStatus] = [:]
    var spaceWorkingCount: [String: Int] = [:]
    var spaceTranslatingAll: [String: Bool] = [:]

    private struct SameMemo {
        var source: String
        var to: String
        var from: String
        var skipKey: String
    }

    private struct PendingItem {
        var cardId: String
        var vaultId: String
        var pieces: [String]
        var createdAt: Int64
        var upgradeDevice: Bool = false
    }

    @ObservationIgnored private var sameCache: [String: SameMemo] = [:]
    @ObservationIgnored private var pendingByVault: [String: [String: PendingItem]] = [:]
    @ObservationIgnored private var failedByVault: [String: Set<String>] = [:]
    @ObservationIgnored private var drainTasks: [String: Task<Void, Never>] = [:]
    @ObservationIgnored private var haltedVaults: Set<String> = []
    @ObservationIgnored private var prefetchedSpace: Set<String> = []
    @ObservationIgnored private var boundRepo: Repository?
    @ObservationIgnored private var boundAccountId: String = ""
    @ObservationIgnored private var forgetGen: Int = 0

    private func bump() {
        revision &+= 1
    }

    /// Synchronously clears all account-scoped translation state on sign-out or account switch.
    func detachAccount() {
        boundRepo = nil
        boundAccountId = ""
        forgetGen &+= 1
        for t in drainTasks.values { t.cancel() }
        drainTasks.removeAll()
        pendingByVault.removeAll()
        failedByVault.removeAll()
        haltedVaults.removeAll()
        prefetchedSpace.removeAll()
        spaceStatus.removeAll()
        spaceWorkingCount.removeAll()
        spaceTranslatingAll.removeAll()
        states.removeAll()
        sameCache.removeAll()
        spaceConfigs.removeAll()
        skipLangs = []
        usage = nil
        bump()
    }

    /// Binds to the active account's SQLite repository, hydrates persisted translations and synced translate drafts.
    func bindAccount(repo: Repository?, accountId: String) async {
        detachAccount()
        boundRepo = repo
        boundAccountId = accountId
        loadDraftConfigs()
        if let repo {
            let saved = (try? await repo.listTranslations()) ?? []
            guard boundAccountId == accountId else { return }
            for t in saved {
                if t.same || t.pieces.isEmpty {
                    sameCache[t.cardId] = SameMemo(source: t.source, to: t.to, from: t.from, skipKey: t.skipKey)
                } else {
                    states[t.cardId] = .done(t)
                }
            }
            bump()
        }
    }

    /// Loads per-space translation configs and `skipLangs` from `Drafts`.
    func loadDraftConfigs() {
        spaceConfigs.removeAll()
        skipLangs = []
        for (key, raw) in Drafts.shared.list(TranslationCore.draftKind) {
            if key == TranslationCore.prefsKey {
                skipLangs = TranslationCore.parseSkipLangsDraft(raw)
            } else {
                spaceConfigs[key] = TranslationCore.parseSpaceTranslate(raw)
            }
        }
        bump()
    }

    /// Applies a remote `translate` draft update arriving from Web, Android, or another Apple device.
    func applyRemoteDraft(key: String, value: JSONValue?) {
        if key == TranslationCore.prefsKey {
            skipLangs = TranslationCore.parseSkipLangsDraft(value)
        } else if let value {
            spaceConfigs[key] = TranslationCore.parseSpaceTranslate(value)
        } else {
            spaceConfigs.removeValue(forKey: key)
        }
        bump()
    }

    func configFor(_ vaultId: String?) -> SpaceTranslateConfig {
        guard let vaultId, !vaultId.isEmpty else { return SpaceTranslateConfig() }
        if let hit = spaceConfigs[vaultId] { return hit }
        return TranslationCore.parseSpaceTranslate(Drafts.shared.get(TranslationCore.draftKind, vaultId))
    }

    func updateSpaceConfig(_ vaultId: String, _ transform: (inout SpaceTranslateConfig) -> Void) {
        let current = configFor(vaultId)
        var next = current
        transform(&next)
        guard next != current else { return }
        spaceConfigs[vaultId] = next
        Drafts.shared.set(TranslationCore.draftKind, vaultId, TranslationCore.encodeSpaceTranslate(next))
        if !next.enabled {
            stopTranslateAll(vaultId: vaultId)
            spaceStatus[vaultId] = .idle
        } else if next.to != current.to {
            haltedVaults.remove(vaultId)
            failedByVault.removeValue(forKey: vaultId)
            prefetchedSpace.remove("\(boundAccountId):\(vaultId):\(next.to)")
        }
        bump()
    }

    func toggleSkipLang(_ code: String) {
        var next = skipLangs
        if TranslationCore.matchesSkipLang(code, skip: next) {
            next.removeAll { TranslationCore.sameLanguageCode($0, code) }
        } else {
            next.append(code)
        }
        skipLangs = TranslationCore.parseSkipLangsDraft(TranslationCore.encodeSkipLangsDraft(next))
        Drafts.shared.set(TranslationCore.draftKind, TranslationCore.prefsKey, TranslationCore.encodeSkipLangsDraft(skipLangs))
        bump()
    }

    func savedOf(_ cardId: String) -> SavedTranslation? {
        if case .done(let kept)? = states[cardId] { return kept }
        return nil
    }

    func isWorking(_ cardId: String) -> Bool {
        if case .working? = states[cardId] { return true }
        return false
    }

    func onDeviceStateOf(_ cardId: String) -> (pieces: [String], to: String, auto: Bool, persist: Bool)? {
        if case .onDevice(let pieces, let to, let auto, let persist)? = states[cardId] {
            return (pieces, to, auto, persist)
        }
        return nil
    }

    func detectedFromOf(_ cardId: String) -> String? {
        if let f = savedOf(cardId)?.from, !f.isEmpty, f != "und" { return f }
        if let f = sameCache[cardId]?.from, !f.isEmpty, f != "und" { return f }
        return nil
    }

    private func isKnownSame(cardId: String, source: String, to: String, skip: [String]) -> Bool {
        guard let hit = sameCache[cardId], hit.source == source else { return false }
        if hit.from != "und" {
            if TranslationCore.sameLanguageCode(hit.from, to) { return true }
            if TranslationCore.matchesSkipLang(hit.from, skip: skip) { return true }
        }
        return TranslationCore.sameLanguageCode(hit.to, to) && hit.skipKey == TranslationCore.skipKeyOf(skip)
    }

    private func persist(_ t: SavedTranslation, keep: Bool) {
        guard keep, let repo = boundRepo else { return }
        Task { try? await repo.putTranslation(t) }
    }

    private func persistBatch(_ items: [SavedTranslation]) {
        guard !items.isEmpty, let repo = boundRepo else { return }
        Task { try? await repo.putTranslations(items) }
    }

    private func saveSame(cardId: String, memo: SameMemo, keep: Bool) {
        sameCache[cardId] = memo
        guard keep, let repo = boundRepo else { return }
        let row = SavedTranslation(
            cardId: cardId,
            source: memo.source,
            pieces: [],
            from: memo.from,
            to: memo.to,
            shown: false,
            auto: true,
            same: true,
            skipKey: memo.skipKey,
            via: nil,
            savedAt: Int64(Date().timeIntervalSince1970 * 1000)
        )
        Task { try? await repo.putTranslation(row) }
    }

    func show(_ cardId: String, _ shown: Bool, manual: Bool = false) {
        guard var cur = savedOf(cardId) else { return }
        cur.shown = shown
        if manual { cur.auto = false }
        states[cardId] = .done(cur)
        if cur.savedAt > 0 { persist(cur, keep: true) }
        bump()
    }

    func seedLocal(
        cardId: String,
        source: String,
        pieces: [String],
        from: String,
        to: String,
        shown: Bool = true,
        auto: Bool = false,
        via: TranslationEngine? = nil,
        keep: Bool = false
    ) {
        let made = SavedTranslation(
            cardId: cardId,
            source: source,
            pieces: pieces,
            from: from,
            to: to,
            shown: shown,
            auto: auto,
            via: via,
            savedAt: keep ? Int64(Date().timeIntervalSince1970 * 1000) : 0
        )
        states[cardId] = .done(made)
        persist(made, keep: keep)
        bump()
    }

    func finishOnDevice(cardId: String, source: String, pieces: [String], from: String, to: String, auto: Bool, persist keep: Bool) {
        sameCache.removeValue(forKey: cardId)
        seedLocal(cardId: cardId, source: source, pieces: pieces, from: from, to: to, shown: true, auto: auto, via: .device, keep: keep)
    }

    func failOnDevice(cardId: String) {
        if case .onDevice? = states[cardId] {
            states.removeValue(forKey: cardId)
            bump()
        }
    }

    /// Cancels queued/in-flight translation tasks for `vaultIds` and clears matching memory/disk translations.
    func forgetVaults(_ vaultIds: Set<String>, includeMemory: Bool = true, drop: (String) -> Bool) {
        guard !vaultIds.isEmpty else { return }
        forgetGen &+= 1
        for vid in vaultIds {
            drainTasks.removeValue(forKey: vid)?.cancel()
            pendingByVault.removeValue(forKey: vid)
            spaceWorkingCount.removeValue(forKey: vid)
            spaceTranslatingAll.removeValue(forKey: vid)
        }
        withoutActuallyEscaping(drop) { escapingDrop in
            forget(includeMemory: includeMemory, drop: escapingDrop)
        }
        bump()
    }

    /// Clears translations from memory (and optionally disk for matching cards when a private space locks or signs out).
    func forget(includeMemory: Bool = true, drop: ((String) -> Bool)? = nil) {
        guard let drop else {
            forgetGen &+= 1
            for t in drainTasks.values { t.cancel() }
            drainTasks.removeAll()
            pendingByVault.removeAll()
            spaceWorkingCount.removeAll()
            spaceTranslatingAll.removeAll()
            states.removeAll()
            sameCache.removeAll()
            bump()
            return
        }
        var gone: [String] = []
        var diskGone: [String] = []
        for (id, st) in states {
            guard drop(id) else { continue }
            let onDisk: Bool = {
                if case .done(let kept) = st { return kept.savedAt > 0 }
                return false
            }()
            if includeMemory || onDisk {
                gone.append(id)
                if onDisk { diskGone.append(id) }
            }
        }
        for id in sameCache.keys where drop(id) {
            sameCache.removeValue(forKey: id)
            diskGone.append(id)
        }
        if !gone.isEmpty || !diskGone.isEmpty {
            forgetGen &+= 1
            for id in gone { states.removeValue(forKey: id) }
            if !diskGone.isEmpty, let repo = boundRepo {
                let unique = Array(Set(diskGone))
                Task { try? await repo.deleteTranslations(unique) }
            }
            bump()
        }
    }

    /// Purges disallowed persisted translations when space privacy settings change:
    /// encrypted spaces never keep disk rows; cloud-translate-off spaces drop cached server rows while keeping on-device ones.
    func purgeDisallowedVaults(_ vaults: [Vault], vaultOf: (String) -> String?) {
        let encryptedIds = Set(vaults.filter(\.isEncrypted).map(\.id))
        let cloudOffIds = Set(vaults.filter { !$0.isEncrypted && !$0.allowsCloudTranslate }.map(\.id))
        guard !encryptedIds.isEmpty || !cloudOffIds.isEmpty else { return }
        var memGone: [String] = []
        var diskGone: [String] = []
        for (id, st) in states {
            guard let vid = vaultOf(id), case .done(var saved) = st else { continue }
            if encryptedIds.contains(vid) && saved.savedAt > 0 {
                diskGone.append(id)
                saved.savedAt = 0
                states[id] = .done(saved)
            } else if cloudOffIds.contains(vid) && saved.via == .server {
                memGone.append(id)
                if saved.savedAt > 0 { diskGone.append(id) }
            }
        }
        for id in sameCache.keys where vaultOf(id).map({ encryptedIds.contains($0) }) == true {
            diskGone.append(id)
        }
        if !memGone.isEmpty || !diskGone.isEmpty {
            for id in memGone { states.removeValue(forKey: id) }
            if !diskGone.isEmpty, let repo = boundRepo {
                let unique = Array(Set(diskGone))
                Task { try? await repo.deleteTranslations(unique) }
            }
            bump()
        }
    }

    /// Merges durable Gemma 4 translations pulled from D1 into memory and SQLite (batched in one transaction).
    @discardableResult
    func hydrateSynced(_ items: [SyncedTranslation], auto: Bool = true, vaultOf: (String) -> String? = { _ in nil }) -> Int {
        guard !items.isEmpty else { return 0 }
        var updated = 0
        var toPersist: [SavedTranslation] = []
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        for item in items {
            if item.pieces.isEmpty {
                let prev = sameCache[item.cardId]
                if prev == nil || prev?.source != item.source || prev?.to != item.to || prev?.from != item.from {
                    sameCache[item.cardId] = SameMemo(source: item.source, to: item.to, from: item.from, skipKey: "")
                    toPersist.append(SavedTranslation(
                        cardId: item.cardId, source: item.source, pieces: [], from: item.from, to: item.to,
                        shown: false, auto: true, same: true, skipKey: "", via: nil, savedAt: nowMs
                    ))
                    updated += 1
                }
                continue
            }
            if case .working? = states[item.cardId] { continue }
            let existing = savedOf(item.cardId)
            // In shared spaces where another member translates into a different language, keep our space's active target.
            if let existing, existing.source == item.source,
               let vid = vaultOf(item.cardId),
               let cfg = spaceConfigs[vid], cfg.enabled,
               TranslationCore.sameLanguageCode(existing.to, cfg.to),
               !TranslationCore.sameLanguageCode(item.to, cfg.to) {
                continue
            }
            let sameTarget = existing != nil && existing?.source == item.source && TranslationCore.sameLanguageCode(existing?.to ?? "", item.to)
            let next = SavedTranslation(
                cardId: item.cardId,
                source: item.source,
                pieces: item.pieces,
                from: item.from,
                to: item.to,
                shown: sameTarget ? (existing?.shown ?? true) : true,
                auto: sameTarget ? (existing?.auto ?? auto) : auto,
                via: .server,
                savedAt: nowMs
            )
            if let existing,
               existing.source == next.source,
               existing.to == next.to,
               existing.from == next.from,
               existing.shown == next.shown,
               existing.auto == next.auto,
               existing.via == next.via,
               existing.pieces == next.pieces {
                continue
            }
            states[item.cardId] = .done(next)
            toPersist.append(next)
            updated += 1
        }
        persistBatch(toPersist)
        if updated > 0 { bump() }
        return updated
    }

    /// Incrementally pulls durable Gemma 4 translations from D1 across devices & shared-space members.
    func syncFromServer(model: AppModel) async {
        let acc = boundAccountId
        guard !acc.isEmpty, let repo = boundRepo, model.api.token != nil else { return }
        var since = (try? await repo.meta(Self.cursorKey, as: Int64.self)) ?? 0
        for _ in 0..<5 {
            guard let res = await model.api.fetchTranslations(since: since) else { break }
            guard boundAccountId == acc else { return }
            hydrateSynced(res.translations, auto: true, vaultOf: { model.card($0)?.vaultId })
            if res.next > since {
                since = res.next
                try? await repo.setMeta(Self.cursorKey, since)
            }
            if !res.more { break }
        }
    }

    /// Pre-fetches durable D1 translations for a single space & target language before lazy batching runs.
    func loadSpaceFromServer(model: AppModel, vaultId: String, to: String) async {
        let acc = boundAccountId
        guard !acc.isEmpty, model.api.token != nil else { return }
        guard let vault = model.vault(vaultId), vault.allowsCloudTranslate else { return }
        guard let res = await model.api.fetchTranslations(vaultId: vaultId, to: to) else { return }
        guard boundAccountId == acc else { return }
        hydrateSynced(res.translations, auto: true, vaultOf: { model.card($0)?.vaultId })
    }

    func refreshUsage(model: AppModel) async {
        guard model.api.token != nil else { return }
        if let got = await model.api.fetchTranslateUsage() {
            usage = got
        }
    }

    /// Single-entry manual translation: server Gemma 4 when allowed, else Apple on-device fallback.
    func translate(_ card: Card, model: AppModel, explicitTo: String? = nil) {
        guard let pieces = TranslationCore.extractCardTranslationPieces(card, titleOf: model.index.titleOf) else { return }
        let source = pieces.joined(separator: "\n")
        let vault = model.vault(card.vaultId)
        let allowCloud = vault?.allowsCloudTranslate != false
        let target = explicitTo ?? TranslationCore.deviceLanguage()
        let otherwise = explicitTo != nil ? nil : (TranslationCore.sameLanguageCode(target, "en") ? nil : "en")
        let startGen = forgetGen
        let acc = boundAccountId
        states[card.id] = .working
        bump()

        Task {
            if allowCloud && model.api.token != nil {
                switch await model.api.translate(cardId: card.id, pieces: pieces, to: target, otherwise: otherwise, vaultId: card.vaultId) {
                case .done(let from, let to, let out, _, let u):
                    if let u { usage = u }
                    guard boundAccountId == acc && forgetGen == startGen else { return }
                    let made = SavedTranslation(
                        cardId: card.id, source: source, pieces: out, from: from, to: to,
                        shown: true, auto: false, via: .server,
                        savedAt: Int64(Date().timeIntervalSince1970 * 1000)
                    )
                    sameCache.removeValue(forKey: card.id)
                    states[card.id] = .done(made)
                    persist(made, keep: true)
                    bump()
                    return
                case .same(let from, let u):
                    if let u { usage = u }
                    guard boundAccountId == acc && forgetGen == startGen else { return }
                    states.removeValue(forKey: card.id)
                    bump()
                    model.say("It's in \(TranslationCore.languageName(from.isEmpty ? target : from)) already.")
                    return
                case .limit(let u):
                    if let u { usage = u }
                case .failed:
                    break
                }
            }
            // Fallback to Apple on-device translation (installed headless first, else SwiftUI `.translationTask` prompt).
            let persistDevice = !allowCloud && vault?.isEncrypted != true
            if let dev = await runInstalledOnDevice(pieces: pieces, to: target, skip: [], explicitTo: explicitTo) {
                guard boundAccountId == acc && forgetGen == startGen else { return }
                if dev.same {
                    states.removeValue(forKey: card.id)
                    bump()
                    model.say("It's in \(TranslationCore.languageName(dev.from)) already.")
                    return
                }
                sameCache.removeValue(forKey: card.id)
                seedLocal(cardId: card.id, source: source, pieces: dev.pieces, from: dev.from, to: dev.to, shown: true, auto: false, via: .device, keep: persistDevice)
                return
            }
            guard boundAccountId == acc && forgetGen == startGen else { return }
            states[card.id] = .onDevice(pieces: pieces, to: target, auto: false, persist: persistDevice)
            bump()
        }
    }

    /// Translates unsaved composer text ("Translate on send"), returning server Gemma 4 proof `sig` when from server.
    func translateDraftText(pieces: [String], to: String, allowCloud: Bool, model: AppModel) async -> DraftTranslateResult {
        guard TranslationCore.hasTranslatableText(pieces) else {
            return DraftTranslateResult(kind: "same", from: to, to: to)
        }
        var hitLimit = false
        if allowCloud && model.api.token != nil {
            switch await model.api.translateText(pieces: pieces, to: to) {
            case .done(let from, let outTo, let outPieces, let sig, let u):
                if let u { usage = u }
                return DraftTranslateResult(kind: "done", from: from, to: outTo, pieces: outPieces, via: .server, sig: sig)
            case .same(let from, let u):
                if let u { usage = u }
                return DraftTranslateResult(kind: "same", from: from, to: to, via: .server)
            case .limit(let u):
                if let u { usage = u }
                hitLimit = true
            case .failed:
                break
            }
        }
        if let dev = await runInstalledOnDevice(pieces: pieces, to: to, skip: [], explicitTo: to) {
            if dev.same { return DraftTranslateResult(kind: "same", from: dev.from, to: to, via: .device) }
            return DraftTranslateResult(kind: "done", from: dev.from, to: dev.to, pieces: dev.pieces, via: .device)
        }
        return DraftTranslateResult(kind: hitLimit ? "limit" : "failed")
    }

    /// Enqueues a visible/incoming entry for whole-space auto-translation.
    func requestAutoTranslate(card: Card, pieces: [String], model: AppModel, upgradeDevice: Bool = false) {
        guard !card.viewOnce else { return }
        let vaultId = card.vaultId
        let cfg = configFor(vaultId)
        guard cfg.enabled, !haltedVaults.contains(vaultId) else { return }
        if !upgradeDevice && failedByVault[vaultId]?.contains(card.id) == true { return }
        let totalChars = pieces.reduce(0) { $0 + $1.count }
        guard !pieces.isEmpty, pieces.count <= Self.maxEntryPieces, totalChars <= Self.maxEntryChars else { return }
        guard TranslationCore.hasTranslatableText(pieces) else { return }
        let source = pieces.joined(separator: "\n")
        if isKnownSame(cardId: card.id, source: source, to: cfg.to, skip: skipLangs) { return }
        if case .working? = states[card.id] { return }
        if let existing = savedOf(card.id), existing.source == source, TranslationCore.sameLanguageCode(existing.to, cfg.to) {
            let allowCloud = model.vault(vaultId)?.allowsCloudTranslate != false
            if !(upgradeDevice && allowCloud && existing.via == .device) { return }
        }
        var map = pendingByVault[vaultId] ?? [:]
        map[card.id] = PendingItem(cardId: card.id, vaultId: vaultId, pieces: pieces, createdAt: card.createdAt, upgradeDevice: upgradeDevice)
        pendingByVault[vaultId] = map
        scheduleDrain(vaultId: vaultId, model: model)
    }

    func translateAll(vaultId: String, cards: [Card], model: AppModel) {
        let cfg = configFor(vaultId)
        guard cfg.enabled else { return }
        haltedVaults.remove(vaultId)
        failedByVault.removeValue(forKey: vaultId)
        var added = 0
        for card in cards where !card.viewOnce {
            guard let pieces = TranslationCore.extractCardTranslationPieces(card, titleOf: model.index.titleOf) else { continue }
            requestAutoTranslate(card: card, pieces: pieces, model: model)
            added += 1
        }
        if added > 0 || !(pendingByVault[vaultId]?.isEmpty ?? true) {
            spaceTranslatingAll[vaultId] = true
            scheduleDrain(vaultId: vaultId, model: model, immediate: true)
        }
    }

    func stopTranslateAll(vaultId: String) {
        pendingByVault.removeValue(forKey: vaultId)
        drainTasks.removeValue(forKey: vaultId)?.cancel()
        spaceTranslatingAll[vaultId] = false
        spaceWorkingCount[vaultId] = 0
        if spaceStatus[vaultId] == .working { spaceStatus[vaultId] = .idle }
    }

    func retrySpace(vaultId: String, cards: [Card], model: AppModel) {
        haltedVaults.remove(vaultId)
        failedByVault.removeValue(forKey: vaultId)
        spaceStatus[vaultId] = .idle
        for card in cards.suffix(40) {
            guard let pieces = TranslationCore.extractCardTranslationPieces(card, titleOf: model.index.titleOf) else { continue }
            requestAutoTranslate(card: card, pieces: pieces, model: model)
        }
        scheduleDrain(vaultId: vaultId, model: model, immediate: true)
    }

    /// Upgrades any in-memory on-device fallback entries to server Gemma 4 after reconnecting / syncing.
    func upgradeDeviceFallbacksIfNeeded(model: AppModel) {
        guard model.api.token != nil else { return }
        if let u = usage, u.used >= u.limit { return }
        for (vaultId, cfg) in spaceConfigs {
            guard cfg.enabled, !haltedVaults.contains(vaultId) else { continue }
            guard let vault = model.vault(vaultId), vault.allowsCloudTranslate else { continue }
            failedByVault.removeValue(forKey: vaultId)
            var foundAny = false
            for card in model.index.live where card.vaultId == vaultId {
                guard let existing = savedOf(card.id), existing.via == .device, TranslationCore.sameLanguageCode(existing.to, cfg.to) else { continue }
                guard let pieces = TranslationCore.extractCardTranslationPieces(card, titleOf: model.index.titleOf),
                      pieces.joined(separator: "\n") == existing.source else { continue }
                requestAutoTranslate(card: card, pieces: pieces, model: model, upgradeDevice: true)
                foundAny = true
            }
            if foundAny {
                Task {
                    await loadSpaceFromServer(model: model, vaultId: vaultId, to: cfg.to)
                    scheduleDrain(vaultId: vaultId, model: model, immediate: true)
                }
            }
        }
    }

    private func scheduleDrain(vaultId: String, model: AppModel, immediate: Bool = false) {
        if drainTasks[vaultId] != nil {
            spaceWorkingCount[vaultId] = pendingByVault[vaultId]?.count ?? 0
            return
        }
        let acc = boundAccountId
        drainTasks[vaultId] = Task { [weak self] in
            defer { self?.drainTasks.removeValue(forKey: vaultId) }
            guard let self else { return }
            if !immediate { try? await Task.sleep(for: .milliseconds(220)) }
            guard !Task.isCancelled, boundAccountId == acc else { return }
            let cfg = configFor(vaultId)
            let allowCloud = model.vault(vaultId)?.allowsCloudTranslate != false
            let spaceKey = "\(acc):\(vaultId):\(cfg.to)"
            if allowCloud && !prefetchedSpace.contains(spaceKey) {
                prefetchedSpace.insert(spaceKey)
                await loadSpaceFromServer(model: model, vaultId: vaultId, to: cfg.to)
            }
            while !Task.isCancelled && boundAccountId == acc && !haltedVaults.contains(vaultId) {
                guard var queue = pendingByVault[vaultId], !queue.isEmpty else { break }
                let liveCfg = configFor(vaultId)
                if !liveCfg.enabled {
                    pendingByVault.removeValue(forKey: vaultId)
                    break
                }
                var batch: [PendingItem] = []
                var chars = 0
                let ordered = queue.values.sorted { $0.createdAt > $1.createdAt }
                for item in ordered {
                    queue.removeValue(forKey: item.cardId)
                    let source = item.pieces.joined(separator: "\n")
                    if isKnownSame(cardId: item.cardId, source: source, to: liveCfg.to, skip: skipLangs) { continue }
                    if let cur = savedOf(item.cardId), cur.source == source, TranslationCore.sameLanguageCode(cur.to, liveCfg.to) {
                        if !(item.upgradeDevice && allowCloud && cur.via == .device) { continue }
                    }
                    let len = item.pieces.reduce(0) { $0 + $1.count }
                    if !batch.isEmpty && (batch.count >= Self.batchSize || chars + len > Self.batchMaxChars) {
                        queue[item.cardId] = item
                        break
                    }
                    batch.append(item)
                    chars += len
                }
                pendingByVault[vaultId] = queue
                if batch.isEmpty { continue }
                batch.sort { $0.createdAt < $1.createdAt }

                spaceStatus[vaultId] = .working
                spaceWorkingCount[vaultId] = batch.count + queue.count
                let outcome = await runBatch(batch: batch, to: liveCfg.to, allowCloud: allowCloud, vaultId: vaultId, model: model)
                guard boundAccountId == acc else { return }
                switch outcome {
                case .limit:
                    haltedVaults.insert(vaultId)
                    pendingByVault.removeValue(forKey: vaultId)
                    spaceWorkingCount[vaultId] = 0
                    spaceTranslatingAll[vaultId] = false
                    spaceStatus[vaultId] = .limit
                    return
                case .failed:
                    var f = failedByVault[vaultId] ?? []
                    for item in batch { f.insert(item.cardId) }
                    failedByVault[vaultId] = f
                    spaceStatus[vaultId] = .failed
                    let rem = pendingByVault[vaultId]?.count ?? 0
                    spaceWorkingCount[vaultId] = rem
                    if rem == 0 {
                        spaceTranslatingAll[vaultId] = false
                        return
                    }
                default:
                    break
                }
            }
            if boundAccountId == acc && !haltedVaults.contains(vaultId) {
                spaceWorkingCount[vaultId] = 0
                spaceTranslatingAll[vaultId] = false
                spaceStatus[vaultId] = .idle
            }
        }
    }

    private func runBatch(batch: [PendingItem], to: String, allowCloud: Bool, vaultId: String, model: AppModel) async -> SpaceStatus {
        let startGen = forgetGen
        let acc = boundAccountId
        var prev: [String: State] = [:]
        var markedWorking = false
        for item in batch {
            let cur = states[item.cardId]
            if let cur { prev[item.cardId] = cur }
            let curSaved = savedOf(item.cardId)
            if !(item.upgradeDevice && curSaved?.via == .device) {
                states[item.cardId] = .working
                markedWorking = true
            }
        }
        if markedWorking { bump() }

        func restore(_ cardId: String) {
            if case .done(let kept)? = prev[cardId] {
                states[cardId] = .done(kept)
            } else {
                states.removeValue(forKey: cardId)
            }
        }

        var fallback = !allowCloud
        var hitLimit = false
        let currentSkip = skipLangs

        if allowCloud && model.api.token != nil {
            let inputs = batch.map { ServerAPI.BatchTranslateInput(cardId: $0.cardId, pieces: $0.pieces) }
            switch await model.api.translateBatch(items: inputs, to: to, vaultId: vaultId, skipLangs: currentSkip) {
            case .ok(let results, let u):
                if let u { usage = u }
                guard boundAccountId == acc && forgetGen == startGen else {
                    // Never call restore() after a vault lock or account detach: prev may hold forgotten plaintext.
                    bump()
                    return .failed
                }
                var byId: [String: ServerAPI.BatchTranslateItem] = [:]
                for r in results {
                    switch r {
                    case .done(let cid, _, _, _): byId[cid] = r
                    case .same(let cid, _): byId[cid] = r
                    case .skipped(let cid, _): byId[cid] = r
                    }
                }
                let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
                for item in batch {
                    let source = item.pieces.joined(separator: "\n")
                    switch byId[item.cardId] {
                    case .done(_, let from, let outTo, let outPieces)?:
                        sameCache.removeValue(forKey: item.cardId)
                        let made = SavedTranslation(
                            cardId: item.cardId, source: source, pieces: outPieces, from: from, to: outTo,
                            shown: true, auto: true, via: .server, savedAt: nowMs
                        )
                        states[item.cardId] = .done(made)
                        persist(made, keep: true)
                    case .same(_, let from)?:
                        saveSame(cardId: item.cardId, memo: SameMemo(source: source, to: to, from: from, skipKey: TranslationCore.skipKeyOf(currentSkip)), keep: true)
                        restore(item.cardId)
                    default:
                        restore(item.cardId)
                    }
                }
                bump()
                return .idle
            case .limit(let u):
                if let u { usage = u }
                hitLimit = true
                fallback = true
            case .failed:
                fallback = true
            }
        }

        if fallback {
            var anyWorked = false
            let vault = model.vault(vaultId)
            let persistFallback = !allowCloud && vault?.isEncrypted != true
            for item in batch {
                guard boundAccountId == acc && forgetGen == startGen else {
                    bump()
                    return .failed
                }
                if case .done(let oldDone)? = prev[item.cardId], item.upgradeDevice && oldDone.via == .device {
                    restore(item.cardId)
                    continue
                }
                let source = item.pieces.joined(separator: "\n")
                let dev = await runInstalledOnDevice(pieces: item.pieces, to: to, skip: currentSkip, explicitTo: to)
                guard boundAccountId == acc && forgetGen == startGen else {
                    bump()
                    return .failed
                }
                if let dev {
                    if dev.same {
                        saveSame(cardId: item.cardId, memo: SameMemo(source: source, to: to, from: dev.from, skipKey: TranslationCore.skipKeyOf(currentSkip)), keep: persistFallback)
                        restore(item.cardId)
                    } else {
                        sameCache.removeValue(forKey: item.cardId)
                        let made = SavedTranslation(
                            cardId: item.cardId, source: source, pieces: dev.pieces, from: dev.from, to: dev.to,
                            shown: true, auto: true, via: .device,
                            savedAt: persistFallback ? Int64(Date().timeIntervalSince1970 * 1000) : 0
                        )
                        states[item.cardId] = .done(made)
                        persist(made, keep: persistFallback)
                    }
                    anyWorked = true
                } else {
                    restore(item.cardId)
                }
            }
            bump()
            if anyWorked { return .idle }
            return hitLimit ? .limit : .failed
        }

        for item in batch { restore(item.cardId) }
        bump()
        return hitLimit ? .limit : .failed
    }

    /// Returns a translated 1-line snippet for `card` (used by sidebar previews, reply quotes, and pinned banner).
    func translatedSnippetForCard(_ card: Card, model: AppModel, maxLen: Int = 140) -> String? {
        guard !card.viewOnce else { return nil }
        let cfg = configFor(card.vaultId)
        guard cfg.enabled else { return nil }
        guard let pieces = TranslationCore.extractCardTranslationPieces(card, titleOf: model.index.titleOf) else { return nil }
        let source = pieces.joined(separator: "\n")
        if let saved = savedOf(card.id), saved.source == source, TranslationCore.sameLanguageCode(saved.to, cfg.to) {
            if TranslationCore.matchesSkipLang(saved.from, skip: skipLangs) { return nil }
            let snip = TranslationCore.translatedSnippet(saved.pieces, maxLen: maxLen)
            return snip.isEmpty ? nil : snip
        }
        if let sent = TranslationCore.validSentTranslation(card.sentTranslation, pieces: pieces), TranslationCore.sameLanguageCode(sent.to, cfg.to) {
            let snip = TranslationCore.translatedSnippet(sent.pieces, maxLen: maxLen)
            return snip.isEmpty ? nil : snip
        }
        return nil
    }

    /// Returns a translated snippet for a reply quote header or composer reply bar when space translation is enabled.
    func translatedSnippetForReply(_ reply: CardReply, live: Card?, model: AppModel) -> String {
        if live?.viewOnce == true { return "View-once message" }
        let raw = reply.displaySnippet(live: live)
        if reply.quote != nil { return raw }
        if let live, let translated = translatedSnippetForCard(live, model: model) {
            return translated
        }
        return raw
    }

    @ObservationIgnored private var installedPairCache: [String: Bool] = [:]

    /// Instant (~20-40 ms) on-device Apple `TranslationSession` helper for live call captions.
    /// Uses already-installed system language packs (works offline and in E2EE spaces) without prompting.
    func translateCaptionOnDevice(
        text: String,
        fromHint: String?,
        toLang: String
    ) async -> (text: String, from: String)? {
        let clean = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty, !toLang.isEmpty else { return nil }
        let hinted = fromHint?.trimmingCharacters(in: .whitespacesAndNewlines)
        let from: String? = {
            if let hinted, !hinted.isEmpty, hinted.lowercased() != "multi" {
                return TranslationCore.canonicalLang(hinted)
            }
            if let nl = NLLanguageRecognizer.dominantLanguage(for: clean)?.rawValue {
                return TranslationCore.canonicalLang(nl)
            }
            return TranslationCore.detectScriptLanguage(clean)
        }()
        guard let sourceCode = from, !sourceCode.isEmpty else { return nil }
        if TranslationCore.sameLanguageCode(sourceCode, toLang) {
            return (clean, sourceCode)
        }
        let pairKey = "\(sourceCode)->\(toLang)"
        let srcLang = Locale.Language(identifier: sourceCode)
        let dstLang = Locale.Language(identifier: toLang)
        let installed: Bool
        if let cached = installedPairCache[pairKey] {
            installed = cached
        } else {
            let status = await LanguageAvailability().status(from: srcLang, to: dstLang)
            let ok = (status == .installed)
            installedPairCache[pairKey] = ok
            installed = ok
        }
        guard installed else { return nil }
        nonisolated(unsafe) let session = TranslationSession(installedSource: srcLang, target: dstLang)
        do {
            let (out, resolvedFrom) = try await Self.runSession(session, [clean])
            guard let first = out.first, !first.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
            return (first, resolvedFrom.isEmpty ? sourceCode : resolvedFrom)
        } catch {
            installedPairCache.removeValue(forKey: pairKey)
            return nil
        }
    }

    private struct DeviceOut: Sendable {
        var from: String
        var to: String
        var pieces: [String]
        var same: Bool
    }

    /// Headless on-device translation using Apple's `NLLanguageRecognizer` + `TranslationSession(installedSource:target:)`
    /// when the required language pack is already installed on this Mac/iPhone/iPad.
    private func runInstalledOnDevice(pieces: [String], to: String, skip: [String], explicitTo: String?) async -> DeviceOut? {
        let joined = pieces.joined(separator: "\n")
        let detected: String? = {
            if let nl = NLLanguageRecognizer.dominantLanguage(for: joined)?.rawValue {
                return TranslationCore.canonicalLang(nl)
            }
            return TranslationCore.detectScriptLanguage(joined)
        }()
        guard let from = detected, !from.isEmpty else { return nil }
        if explicitTo != nil && TranslationCore.matchesSkipLang(from, skip: skip) {
            return DeviceOut(from: from, to: to, pieces: [], same: true)
        }
        let isSame = TranslationCore.sameLanguageCode(from, to)
        let actualTo: String
        if let explicitTo {
            if isSame { return DeviceOut(from: from, to: to, pieces: [], same: true) }
            actualTo = explicitTo
        } else if isSame {
            if TranslationCore.sameLanguageCode(to, "en") { return DeviceOut(from: from, to: to, pieces: [], same: true) }
            actualTo = "en"
        } else {
            actualTo = to
        }
        let srcLang = Locale.Language(identifier: from)
        let dstLang = Locale.Language(identifier: actualTo)
        let availability = LanguageAvailability()
        let status = await availability.status(from: srcLang, to: dstLang)
        guard status == .installed else { return nil }
        nonisolated(unsafe) let session = TranslationSession(installedSource: srcLang, target: dstLang)
        do {
            let (out, resolvedFrom) = try await Self.runSession(session, pieces)
            return DeviceOut(from: resolvedFrom.isEmpty ? from : resolvedFrom, to: actualTo, pieces: out, same: false)
        } catch {
            return nil
        }
    }

    /// Runs a batch of pieces through an Apple `TranslationSession` in order.
    nonisolated static func runSession(_ session: TranslationSession, _ pieces: [String]) async throws -> ([String], String) {
        let requests = pieces.enumerated().map {
            TranslationSession.Request(sourceText: $0.element.isEmpty ? " " : $0.element, clientIdentifier: String($0.offset))
        }
        let responses = try await session.translations(from: requests)
        let sorted = responses.sorted { (Int($0.clientIdentifier ?? "0") ?? 0) < (Int($1.clientIdentifier ?? "0") ?? 0) }
        let out = sorted.enumerated().map { idx, resp in
            idx < pieces.count && pieces[idx].trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "" : resp.targetText
        }
        let from = sorted.first?.sourceLanguage.minimalIdentifier ?? ""
        return (out, TranslationCore.canonicalLang(from))
    }
}

/// Compact sticky whole-space translation bar matching Web's `SpaceTranslateBar` and Android's `SpaceTranslateBar`.
struct SpaceTranslateBar: View {
    @Environment(AppModel.self) private var model
    @Environment(WindowState.self) private var window
    let vault: Vault
    let cards: [Card]

    @State private var moreOpen = false
    @State private var skipExpanded = false

    var body: some View {
        let tr = Translations.shared
        let _ = tr.revision
        let cfg = tr.configFor(vault.id)
        if cfg.enabled {
            let allowCloud = vault.allowsCloudTranslate
            let status = tr.spaceStatus[vault.id] ?? .idle
            let workingCount = tr.spaceWorkingCount[vault.id] ?? 0
            let translatingAll = tr.spaceTranslatingAll[vault.id] == true
            let skipLangs = tr.skipLangs
            let usage = tr.usage

            HStack(spacing: 8) {
                Image(systemName: "translate")
                    .font(.system(size: 13))
                    .foregroundStyle(Theme.accent)

                Menu {
                    ForEach(TranslationCore.languages) { opt in
                        Button {
                            tr.updateSpaceConfig(vault.id) {
                                $0.to = opt.code
                                $0.enabled = true
                            }
                        } label: {
                            if TranslationCore.sameLanguageCode(opt.code, cfg.to) {
                                Label(TranslationCore.languageOptionLabel(opt.code), systemImage: "checkmark")
                            } else {
                                Text(TranslationCore.languageOptionLabel(opt.code))
                            }
                        }
                    }
                } label: {
                    HStack(spacing: 4) {
                        Text(TranslationCore.languageOptionLabel(cfg.to))
                            .font(.system(size: 12, weight: .medium))
                            .lineLimit(1)
                        Image(systemName: "chevron.down")
                            .font(.system(size: 9, weight: .semibold))
                            .foregroundStyle(Theme.muted)
                    }
                    .foregroundStyle(Theme.text)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 4)
                    .background(RoundedRectangle(cornerRadius: 6).fill(Theme.sunken))
                }
                .menuStyle(.button)
                .buttonStyle(.plain)
                .menuIndicator(.hidden)
                .fixedSize()

                HStack(spacing: 2) {
                    ForEach(TranslateDisplayMode.allCases, id: \.self) { mode in
                        let active = cfg.mode == mode
                        Button {
                            tr.updateSpaceConfig(vault.id) { $0.mode = mode }
                        } label: {
                            Text(mode.label)
                                .font(.system(size: 11.5, weight: active ? .semibold : .regular))
                                .foregroundStyle(active ? Theme.text : Theme.muted)
                                .padding(.horizontal, 7)
                                .padding(.vertical, 3)
                                .background(RoundedRectangle(cornerRadius: 5).fill(active ? Theme.surface : .clear))
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(2)
                .background(RoundedRectangle(cornerRadius: 7).fill(Theme.sunken))

                switch status {
                case .working:
                    Text(workingCount > 1 ? "Translating \(workingCount)…" : "Translating…")
                        .font(.system(size: 11))
                        .foregroundStyle(Theme.muted)
                        .lineLimit(1)
                case .limit:
                    Text("Limit\(usage.map { " (\($0.used)/\($0.limit))" } ?? "")")
                        .font(.system(size: 11))
                        .foregroundStyle(Theme.alert)
                        .lineLimit(1)
                case .failed:
                    Button("Retry") { tr.retrySpace(vaultId: vault.id, cards: cards, model: model) }
                        .buttonStyle(.plain)
                        .font(.system(size: 11.5, weight: .semibold))
                        .foregroundStyle(Theme.alert)
                default:
                    EmptyView()
                }

                Spacer(minLength: 4)

                Button {
                    moreOpen = true
                    if allowCloud { Task { await tr.refreshUsage(model: model) } }
                } label: {
                    Image(systemName: "ellipsis")
                        .font(.system(size: 13))
                        .foregroundStyle((cfg.sendEnabled || !skipLangs.isEmpty || translatingAll) ? Theme.accent : Theme.muted)
                        .frame(width: 26, height: 26)
                        .contentShape(Circle())
                }
                .buttonStyle(.plain)
                .help("More translation options")
                #if os(macOS)
                .popover(isPresented: $moreOpen, arrowEdge: .bottom) {
                    moreOptionsContent(cfg: cfg, allowCloud: allowCloud, translatingAll: translatingAll, skipLangs: skipLangs, usage: usage)
                        .frame(width: 300)
                }
                #else
                .sheet(isPresented: $moreOpen) {
                    NavigationStack {
                        moreOptionsContent(cfg: cfg, allowCloud: allowCloud, translatingAll: translatingAll, skipLangs: skipLangs, usage: usage)
                            .navigationTitle("Translation options")
                            .navigationBarTitleDisplayMode(.inline)
                            .toolbar {
                                ToolbarItem(placement: .confirmationAction) {
                                    Button("Done") { moreOpen = false }
                                }
                            }
                    }
                    .presentationDetents([.medium, .large])
                }
                #endif

                Button {
                    tr.updateSpaceConfig(vault.id) { $0.enabled = false }
                } label: {
                    Image(systemName: "xmark")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundStyle(Theme.muted)
                        .frame(width: 24, height: 24)
                        .contentShape(Circle())
                }
                .buttonStyle(.plain)
                .help("Turn off space translation")
            }
            .padding(.horizontal, 10)
            .padding(.vertical, 6)
            .background(RoundedRectangle(cornerRadius: 10).fill(Theme.surface))
            .overlay(RoundedRectangle(cornerRadius: 10).stroke(Theme.line))
            .padding(.horizontal, 12)
            .padding(.vertical, 4)
        }
    }

    private func sendTarget(for cfg: SpaceTranslateConfig) -> InferredSendLanguage {
        if cfg.sendTo != TranslationCore.sendLangAuto {
            return InferredSendLanguage(code: cfg.sendTo, inferred: false, source: "manual")
        }
        return TranslationCore.inferSendLanguage(
            cards: cards,
            replyToId: window.replyingTo?.card.id,
            accountId: model.accountId,
            myAliasId: vault.my_alias_id,
            readingTo: cfg.to,
            detectedFrom: { Translations.shared.detectedFromOf($0) },
            fallback: TranslationCore.defaultSendLanguage(readingTo: cfg.to),
            titleOf: model.index.titleOf
        )
    }

    @ViewBuilder
    private func moreOptionsContent(
        cfg: SpaceTranslateConfig,
        allowCloud: Bool,
        translatingAll: Bool,
        skipLangs: [String],
        usage: TranslateUsage?
    ) -> some View {
        let tr = Translations.shared
        let target = sendTarget(for: cfg)
        ScrollView {
            VStack(alignment: .leading, spacing: 10) {
                Button {
                    if translatingAll { tr.stopTranslateAll(vaultId: vault.id) }
                    else { tr.translateAll(vaultId: vault.id, cards: cards, model: model) }
                    moreOpen = false
                } label: {
                    HStack {
                        Text(translatingAll ? "Stop translating all" : "Translate all messages")
                            .font(.system(size: 13.5))
                            .foregroundStyle(Theme.text)
                        Spacer()
                        if translatingAll {
                            Text("Running").font(.caption).foregroundStyle(Theme.accent)
                        }
                    }
                    .padding(.vertical, 4)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)

                Toggle(isOn: Binding(
                    get: { cfg.sendEnabled },
                    set: { on in tr.updateSpaceConfig(vault.id) { $0.sendEnabled = on } }
                )) {
                    VStack(alignment: .leading, spacing: 1) {
                        Text("Translate on send").font(.system(size: 13.5)).foregroundStyle(Theme.text)
                        if cfg.sendEnabled {
                            Text(cfg.sendTo == TranslationCore.sendLangAuto
                                 ? "→ Auto (\(TranslationCore.languageName(target.code)))"
                                 : "→ \(TranslationCore.languageName(target.code))")
                                .font(.caption)
                                .foregroundStyle(Theme.muted)
                        }
                    }
                }
                .toggleStyle(.automatic)

                Divider()

                Button {
                    withAnimation(.easeOut(duration: 0.15)) { skipExpanded.toggle() }
                } label: {
                    HStack {
                        Text("Do not auto-translate").font(.system(size: 13.5)).foregroundStyle(Theme.text)
                        Spacer()
                        Text("\(skipLangs.isEmpty ? "None" : "\(skipLangs.count)") \(skipExpanded ? "▾" : "▸")")
                            .font(.caption)
                            .foregroundStyle(Theme.muted)
                    }
                    .padding(.vertical, 2)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)

                if skipExpanded {
                    VStack(alignment: .leading, spacing: 4) {
                        ForEach(TranslationCore.languages) { opt in
                            let checked = TranslationCore.matchesSkipLang(opt.code, skip: skipLangs)
                            let isTarget = TranslationCore.sameLanguageCode(opt.code, cfg.to)
                            Button {
                                tr.toggleSkipLang(opt.code)
                            } label: {
                                HStack(spacing: 8) {
                                    Image(systemName: checked ? "checkmark.square.fill" : "square")
                                        .font(.system(size: 14))
                                        .foregroundStyle(checked ? Theme.accent : Theme.muted)
                                    Text(TranslationCore.languageOptionLabel(opt.code))
                                        .font(.system(size: 12.5))
                                        .foregroundStyle(Theme.text)
                                    Spacer()
                                    if isTarget {
                                        Text("Target")
                                            .font(.system(size: 10.5))
                                            .foregroundStyle(Theme.muted)
                                    }
                                }
                                .padding(.vertical, 2)
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    .padding(.leading, 4)
                }

                Text("Shared across all spaces. Right-click or long-press any message to translate it manually.")
                    .font(.caption2)
                    .foregroundStyle(Theme.muted)

                Divider()

                if allowCloud {
                    if let usage {
                        VStack(alignment: .leading, spacing: 4) {
                            HStack {
                                Text("Daily server limit").font(.system(size: 12.5)).foregroundStyle(Theme.text)
                                Spacer()
                                Text("\(usage.used) / \(usage.limit)")
                                    .font(.system(size: 12.5, weight: .semibold))
                                    .foregroundStyle(usage.used >= usage.limit ? Theme.alert : Theme.text)
                            }
                            ProgressView(value: min(1.0, Double(usage.used) / Double(max(1, usage.limit))))
                                .tint(usage.used >= usage.limit ? Theme.alert : Theme.accent)
                            Text("Resets daily (UTC) · saved translations don’t count")
                                .font(.caption2)
                                .foregroundStyle(Theme.muted)
                        }
                    }
                } else {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("Apple (on-device) only")
                            .font(.system(size: 12.5, weight: .semibold))
                            .foregroundStyle(Theme.text)
                        Text(vault.isEncrypted
                             ? "Encrypted space · text never leaves this device and doesn’t use your daily server limit."
                             : "Cloud translation is off for this space · turn it on in Space settings to use Gemma 4.")
                            .font(.caption2)
                            .foregroundStyle(Theme.muted)
                    }
                }
            }
            .padding(14)
        }
    }
}

/// Styled bilingual translation block shown under the original text inside a bubble.
struct BilingualBlock: View {
    let pieces: [String]
    var maxLines: Int? = nil

    var body: some View {
        let title = pieces.first?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let bodyText = pieces.dropFirst().filter { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }.joined(separator: "\n")
        if !title.isEmpty || !bodyText.isEmpty {
            VStack(alignment: .leading, spacing: 2) {
                if !title.isEmpty {
                    Text(title)
                        .fontWeight(.semibold)
                        .foregroundStyle(Theme.text.opacity(0.9))
                }
                if !bodyText.isEmpty {
                    Text(bodyText)
                        .foregroundStyle(Theme.text.opacity(0.88))
                        .lineLimit(maxLines)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            .padding(.leading, 9)
            .padding(.top, 5)
            .padding(.bottom, 1)
            .overlay(alignment: .top) {
                Rectangle().fill(Theme.line.opacity(0.75)).frame(height: 1)
            }
            .overlay(alignment: .leading) {
                Rectangle().fill(Theme.accent.opacity(0.55)).frame(width: 2).padding(.top, 3)
            }
            .padding(.top, 5)
        }
    }
}

/// Compact translate icon placed in `BubbleMeta` beside the timestamp; tapping opens engine info & actions.
/// Also hosts Apple's `.translationTask` when on-device translation needs a system language pack session.
struct TranslateIconMark: View {
    @Environment(AppModel.self) private var model
    let card: Card
    let resolved: ResolvedBubbleTranslation
    let working: Bool
    let onDeviceState: (pieces: [String], to: String, auto: Bool, persist: Bool)?
    let autoOn: Bool
    let onToggle: () -> Void
    let onSavePage: (() -> Void)?
    let onTranslateSpace: (() -> Void)?

    @State private var open = false
    @State private var sessionConfig: TranslationSession.Configuration?

    var body: some View {
        if let dev = onDeviceState {
            ProgressView()
                .controlSize(.mini)
                .onAppear {
                    sessionConfig = TranslationSession.Configuration(source: nil, target: Locale.Language(identifier: dev.to))
                }
                .translationTask(sessionConfig) { session in
                    do {
                        nonisolated(unsafe) let only = session
                        let (out, from) = try await Translations.runSession(only, dev.pieces)
                        Translations.shared.finishOnDevice(
                            cardId: card.id,
                            source: dev.pieces.joined(separator: "\n"),
                            pieces: out,
                            from: from.isEmpty ? "und" : from,
                            to: dev.to,
                            auto: dev.auto,
                            persist: dev.persist
                        )
                    } catch {
                        Translations.shared.failOnDevice(cardId: card.id)
                        if !dev.auto { model.say("This device can't translate it.") }
                    }
                }
        } else if working {
            ProgressView().controlSize(.mini)
        } else if let active = resolved.done ?? resolved.kept {
            let shown = resolved.done != nil
            let from = (!active.from.isEmpty && active.from != "und") ? TranslationCore.languageName(active.from) : nil
            let to = TranslationCore.languageName(active.to)
            let engine = translationEngineLabel(active.via, deviceLabel: "Apple (on-device)")
            let helpText: String = {
                var base = shown ? (from.map { "Translated from \($0)" } ?? "Translated to \(to)") : "Translation hidden (\(to))"
                if let engine { base += " · \(engine)" }
                return base
            }()

            Button { open = true } label: {
                Image(systemName: "translate")
                    .font(.system(size: 11))
                    .foregroundStyle(shown ? Theme.accent : Theme.muted)
                    .frame(width: 18, height: 18)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .help(helpText)
            .accessibilityLabel(helpText)
            .popover(isPresented: $open, arrowEdge: .bottom) {
                VStack(alignment: .leading, spacing: 6) {
                    VStack(alignment: .leading, spacing: 1) {
                        Text(from.map { "From \($0) → \(to)" } ?? "In \(to)")
                            .font(.system(size: 11.5, weight: .semibold))
                            .foregroundStyle(Theme.muted)
                        if let engine {
                            Text("Translated by \(engine)")
                                .font(.system(size: 11))
                                .foregroundStyle(Theme.muted.opacity(0.85))
                        }
                    }
                    Divider()
                    Button {
                        open = false
                        onToggle()
                    } label: {
                        Text(shown ? "Show original" : "Show in \(to)")
                            .font(.system(size: 13))
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .buttonStyle(.plain)
                    if shown, let onSavePage {
                        Button {
                            open = false
                            onSavePage()
                        } label: {
                            Text("Save as a page")
                                .font(.system(size: 13))
                                .frame(maxWidth: .infinity, alignment: .leading)
                        }
                        .buttonStyle(.plain)
                    }
                    if shown && !autoOn, let onTranslateSpace {
                        Button {
                            open = false
                            onTranslateSpace()
                        } label: {
                            Text("Translate space")
                                .font(.system(size: 13))
                                .frame(maxWidth: .infinity, alignment: .leading)
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(12)
                .frame(minWidth: 190)
                .presentationCompactAdaptation(.popover)
            }
        }
    }
}

/// Shared wiring wrapper around `TranslateIconMark` used by both text bubbles and media caption bubbles.
struct BubbleTranslateMark: View {
    @Environment(AppModel.self) private var model
    let card: Card
    let trPieces: [String]?
    let resolved: ResolvedBubbleTranslation
    let working: Bool
    let onDeviceState: (pieces: [String], to: String, auto: Bool, persist: Bool)?
    let spaceConfig: SpaceTranslateConfig

    var body: some View {
        let tr = Translations.shared
        TranslateIconMark(
            card: card,
            resolved: resolved,
            working: working,
            onDeviceState: onDeviceState,
            autoOn: spaceConfig.enabled,
            onToggle: {
                guard let pieces = trPieces else { return }
                let source = pieces.joined(separator: "\n")
                let nextShown = resolved.done == nil
                if let saved = tr.savedOf(card.id), saved.source == source {
                    tr.show(card.id, nextShown, manual: true)
                } else if let active = resolved.done ?? resolved.kept {
                    tr.seedLocal(cardId: card.id, source: source, pieces: active.pieces, from: active.from, to: active.to, shown: nextShown, auto: false, via: active.via, keep: false)
                }
            },
            onSavePage: (model.canEdit(card) && resolved.done != nil) ? {
                guard let done = resolved.done else { return }
                let doc = Doc.fromText(done.pieces.filter { !$0.trimmingCharacters(in: .whitespaces).isEmpty }.joined(separator: "\n"))
                model.update(card.id) { c in c.morePages = c.morePages.filter { !Doc.isBlank($0) } + [doc] }
                model.say("Saved as page \(card.turnPages.count + 2)", undoable: true)
            } : nil,
            onTranslateSpace: (!spaceConfig.enabled && trPieces != nil) ? {
                tr.updateSpaceConfig(card.vaultId) { $0.enabled = true }
            } : nil
        )
    }
}

/// Compact "Translate on send" bar above `JournalBox`, with Auto detection, localized picker, and non-destructive Preview.
struct ComposerTranslateBar: View {
    let sendTo: String
    let effectiveTarget: InferredSendLanguage
    let previewText: String?
    let previewEngine: TranslationEngine?
    let previewing: Bool
    let canPreview: Bool
    let onPickTarget: (String) -> Void
    let onPreview: () -> Void
    let onDismissPreview: () -> Void
    let onTurnOff: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 6) {
                Image(systemName: "translate")
                    .font(.system(size: 12))
                    .foregroundStyle(Theme.accent)
                Text("Translate on send")
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(Theme.text)
                Menu {
                    Button {
                        onPickTarget(TranslationCore.sendLangAuto)
                    } label: {
                        if sendTo == TranslationCore.sendLangAuto {
                            Label("Auto (\(TranslationCore.languageName(effectiveTarget.code)))", systemImage: "checkmark")
                        } else {
                            Text("Auto (\(TranslationCore.languageName(effectiveTarget.code)))")
                        }
                    }
                    Divider()
                    ForEach(TranslationCore.languages) { opt in
                        let selected = sendTo != TranslationCore.sendLangAuto && TranslationCore.sameLanguageCode(opt.code, sendTo)
                        Button {
                            onPickTarget(opt.code)
                        } label: {
                            if selected {
                                Label(TranslationCore.languageOptionLabel(opt.code), systemImage: "checkmark")
                            } else {
                                Text(TranslationCore.languageOptionLabel(opt.code))
                            }
                        }
                    }
                } label: {
                    let label = sendTo == TranslationCore.sendLangAuto
                        ? "Auto (\(TranslationCore.languageName(effectiveTarget.code)))"
                        : TranslationCore.languageOptionLabel(sendTo)
                    HStack(spacing: 3) {
                        Text(label).font(.system(size: 11.5)).lineLimit(1)
                        Image(systemName: "chevron.down").font(.system(size: 8.5, weight: .semibold)).foregroundStyle(Theme.muted)
                    }
                    .foregroundStyle(Theme.text)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 3)
                    .background(RoundedRectangle(cornerRadius: 6).fill(Theme.surface))
                }
                .menuStyle(.button)
                .buttonStyle(.plain)
                .menuIndicator(.hidden)
                .fixedSize()

                Spacer(minLength: 4)

                if canPreview {
                    Button {
                        onPreview()
                    } label: {
                        Text(previewing ? "…" : "Preview")
                            .font(.system(size: 12, weight: .semibold))
                            .foregroundStyle(Theme.accent)
                    }
                    .buttonStyle(.plain)
                    .disabled(previewing)
                }

                Button { onTurnOff() } label: {
                    Image(systemName: "xmark")
                        .font(.system(size: 10.5, weight: .semibold))
                        .foregroundStyle(Theme.muted)
                        .frame(width: 20, height: 20)
                }
                .buttonStyle(.plain)
                .help("Turn off translate on send")
            }
            .padding(.horizontal, 9)
            .padding(.vertical, 5)
            .background(RoundedRectangle(cornerRadius: 10).fill(Theme.accentSoft.opacity(0.45)))
            .overlay(RoundedRectangle(cornerRadius: 10).stroke(Theme.accent.opacity(0.28)))

            if let previewText, !previewText.isEmpty {
                let engine = translationEngineLabel(previewEngine, deviceLabel: "Apple (on-device)")
                HStack(alignment: .top, spacing: 8) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("→ \(TranslationCore.languageName(effectiveTarget.code))\(engine.map { " · \($0)" } ?? "")")
                            .font(.system(size: 11, weight: .semibold))
                            .foregroundStyle(Theme.accent)
                        Text(previewText)
                            .font(.system(size: 13))
                            .foregroundStyle(Theme.text)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    Spacer(minLength: 0)
                    Button { onDismissPreview() } label: {
                        Image(systemName: "xmark")
                            .font(.system(size: 10, weight: .semibold))
                            .foregroundStyle(Theme.muted)
                            .frame(width: 20, height: 20)
                    }
                    .buttonStyle(.plain)
                    .help("Dismiss preview")
                }
                .padding(.horizontal, 10)
                .padding(.vertical, 6)
                .background(RoundedRectangle(cornerRadius: 8).fill(Theme.surface))
                .overlay(RoundedRectangle(cornerRadius: 8).stroke(Theme.line))
            }
        }
    }
}
