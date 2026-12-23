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
                let res = try await api.fetchFeedDigest(limit: 1)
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
    private var prefs: FeedAutoSummarizePrefs? {
        _ = store.revision
        return cloudAiAllowed ? store.prefs(for: model.accountId) : nil
    }
    private var resolvedLang: String? {
        prefs?.resolvedLang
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
        .task(id: "\(model.accountId):\(card.id):\(cloudAiAllowed)") {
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
                    .font(.callout)
                    .foregroundStyle(Theme.text)
                    .textSelection(.enabled)
                    .fixedSize(horizontal: false, vertical: true)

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
        if let resolvedLang, let current = ai, !current.lang.isEmpty,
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
    var allowProxy: Bool = true

    @State private var loadedImage: CGImage?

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
        ZStack {
            if let loadedImage {
                Image(decorative: loadedImage, scale: 1.0)
                    .resizable()
                    .aspectRatio(contentMode: .fill)
                    .frame(width: size, height: size)
                    .clipShape(Circle())
            } else {
                Circle()
                    .fill(colors.bg)
                    .overlay(Circle().strokeBorder(colors.border, lineWidth: 1))
                Text(FeedDisplay.avatarInitial(name))
                    .font(.system(size: size * 0.44, weight: .semibold))
                    .foregroundStyle(colors.fg)
            }
        }
        .frame(width: size, height: size)
        .task(id: avatarUrl) {
            loadedImage = nil
            guard let safeUrl = DcardFeeds.sanitizeAvatarURL(avatarUrl) else { return }
            let api = allowProxy && !model.viewOnly ? model.api : nil
            let loaded = await PttCommentThumbLoader.shared.load(url: safeUrl, proxyAPI: api)
            guard !Task.isCancelled else { return }
            loadedImage = loaded
        }
    }
}

// MARK: - Remote Feed Image with Proxy & Megapx Fallback + Lightbox

struct FeedLightboxItem: Identifiable {
    let id = UUID()
    let url: String
    let cgImage: CGImage?
}

struct FeedRemoteImageView: View {
    @Environment(AppModel.self) private var model
    let urlString: String
    var allowProxy: Bool = true
    var maxHeight: CGFloat = 340
    var compactThumb: Bool = false
    var onTapImage: ((FeedLightboxItem) -> Void)? = nil

    @State private var cgImage: CGImage?
    @State private var failed = false
    @State private var resolvedUrl: String = ""

    var body: some View {
        Group {
            if let cgImage {
                let img = Image(decorative: cgImage, scale: 1.0)
                if compactThumb {
                    img
                        .resizable()
                        .aspectRatio(contentMode: .fill)
                        .frame(width: 140, height: 100)
                        .clipped()
                        .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                        .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).strokeBorder(Theme.line, lineWidth: 1))
                        .contentShape(Rectangle())
                        .onTapGesture { onTapImage?(FeedLightboxItem(url: resolvedUrl.isEmpty ? urlString : resolvedUrl, cgImage: cgImage)) }
                } else {
                    img
                        .resizable()
                        .aspectRatio(contentMode: .fit)
                        .frame(maxWidth: .infinity, maxHeight: maxHeight, alignment: .leading)
                        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                        .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(Theme.line, lineWidth: 1))
                        .contentShape(Rectangle())
                        .onTapGesture { onTapImage?(FeedLightboxItem(url: resolvedUrl.isEmpty ? urlString : resolvedUrl, cgImage: cgImage)) }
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
            resolvedUrl = urlString
            guard let clean = FeedDisplay.cleanPublicHttpUrl(urlString) else {
                failed = true
                return
            }
            let api = allowProxy && !model.viewOnly ? model.api : nil
            let candidates = [clean] + FeedDisplay.dcardMegapxFallbackUrls(clean)
            for candidate in candidates {
                guard !Task.isCancelled, let u = URL(string: candidate) else { break }
                if let loaded = await PttCommentThumbLoader.shared.load(url: u, proxyAPI: api) {
                    guard !Task.isCancelled else { return }
                    cgImage = loaded
                    resolvedUrl = candidate
                    return
                }
            }
            guard !Task.isCancelled else { return }
            failed = true
        }
    }
}

struct FeedImageLightboxSheet: View {
    @Environment(\.dismiss) private var dismiss
    let item: FeedLightboxItem

    var body: some View {
        NavigationStack {
            ZStack {
                Color.black.ignoresSafeArea()
                if let cg = item.cgImage {
                    Image(decorative: cg, scale: 1.0)
                        .resizable()
                        .aspectRatio(contentMode: .fit)
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                        .padding(12)
                } else {
                    Text("Image unavailable").foregroundStyle(.white.opacity(0.7))
                }
            }
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Done") { dismiss() }
                }
                if let url = PttFeeds.safeHttpURL(item.url) {
                    ToolbarItem(placement: .primaryAction) {
                        Link(destination: url) {
                            Label("Open original", systemImage: "arrow.up.right.square")
                        }
                    }
                }
            }
        }
        #if os(macOS)
        .frame(minWidth: 600, minHeight: 460)
        #endif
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
    let link: ParsedShortMediaLink
    let allowServerPreview: Bool
    var postCreatedAt: Int64? = nil
    var compact: Bool = false
    var group: ShortMediaGroupCoordinator? = nil
    var onTapImage: ((FeedLightboxItem) -> Void)? = nil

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
        if let exp = r.expiresText, !exp.isEmpty { parts.append("Expires \(exp)") }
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
                        Text("\(link.host)/\(link.code)")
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
                    guard !Task.isCancelled, resolvedCanonicalUrl == link.canonicalUrl else { return }
                    let extra = group?.verifiedPasswords ?? []
                    let dateCands = ShortMediaLink.buildDatePasswordCandidates(postCreatedAt: postCreatedAt)
                    var merged: [String] = []
                    for p in extra + dateCands where !merged.contains(p) { merged.append(p) }
                    await resolve(password: nil, candidates: Array(merged.prefix(4)))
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
                    Link(result?.title?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false ? result!.title! : "\(link.host)/\(link.code)", destination: dest)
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
                    Button(showMedia ? "Hide" : "Show media") { showMedia.toggle() }
                        .font(.caption)
                        .buttonStyle(.borderless)
                } else if result?.reason != "expired" {
                    Button("Retry") {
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
            if let errorMessage {
                Text(errorMessage).font(.caption).foregroundStyle(Theme.alert)
            }

            if result?.status == "password_required" {
                VStack(alignment: .leading, spacing: 6) {
                    if result?.wrongPassword == true {
                        Text("Incorrect password. Try another password.").font(.caption).foregroundStyle(Theme.alert)
                    }
                    HStack(spacing: 8) {
                        // Plain TextField (never SecureField) matching Web's non-password input invariant.
                        TextField("Enter password (e.g. 1221)", text: $passwordInput)
                            .textFieldStyle(.roundedBorder)
                            .autocorrectionDisabled()
                            #if os(iOS)
                            .textInputAutocapitalization(.never)
                            #endif
                            .onSubmit { submitManualPassword() }
                        let lockedCount = group?.lockedCount ?? 1
                        Button(lockedCount > 1 ? "Unlock all (\(lockedCount))" : "Unlock") {
                            submitManualPassword()
                        }
                        .buttonStyle(.borderedProminent)
                        .controlSize(.small)
                        .disabled(loading || passwordInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }
                }
            }

            if showMedia, result?.status == "ok", let r = result {
                let safeImages = (r.images ?? []).compactMap { FeedDisplay.cleanPublicHttpUrl($0) }
                let safeVideos = (r.videos ?? []).compactMap { FeedDisplay.cleanPublicHttpUrl($0) }
                if !safeVideos.isEmpty {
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
                                        .buttonStyle(.borderedProminent)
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
                                maxHeight: compact ? 140 : 280,
                                compactThumb: compact || safeImages.count > 1,
                                onTapImage: onTapImage
                            )
                        }
                    }
                }
            } else if result?.status == "external_only", let msg = result?.message, !msg.isEmpty {
                Text(msg).font(.caption).foregroundStyle(Theme.muted)
            }
        }
        .padding(10)
        .background(Theme.surface, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(Theme.line, lineWidth: 1))
    }

    private func submitManualPassword() {
        let pwd = passwordInput.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !pwd.isEmpty, !loading else { return }
        group?.broadcastPassword(pwd, verified: false, from: link.canonicalUrl)
        Task { await resolve(password: pwd, candidates: nil) }
    }

    @MainActor
    private func resolve(password: String?, candidates: [String]?, fromBroadcast: Bool = false) async {
        guard allowServerPreview, !model.viewOnly else { return }
        let targetUrl = link.canonicalUrl
        loading = true
        errorMessage = nil
        defer { if targetUrl == link.canonicalUrl { loading = false } }
        let gen = await ShortMediaCache.shared.currentGeneration()
        guard !Task.isCancelled, targetUrl == link.canonicalUrl else { return }
        do {
            let res = try await model.api.resolveShortMedia(
                url: targetUrl,
                password: password,
                candidatePasswords: candidates
            )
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
    var allowProxy: Bool = true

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
                        Text("›").foregroundStyle(Theme.muted)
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
    @Environment(WindowState.self) private var window
    let card: Card
    let currentSpaceName: String?
    var muteReason: String? = nil
    var onFilterSource: ((String) -> Void)? = nil
    var onFilterCategory: ((String) -> Void)? = nil
    var onFilterTopic: ((String) -> Void)? = nil
    var onOpenDetail: ((_ scrollToComments: Bool) -> Void)? = nil

    @State private var peeking = false
    @State private var lightbox: FeedLightboxItem?

    private var feed: CardFeedSource {
        card.feed ?? CardFeedSource(platform: "rss")
    }

    private var vault: Vault? { model.vault(card.vaultId) }
    private var allowProxy: Bool { !model.viewOnly && vault?.isEncrypted == false && vault?.isWithheld == false }
    private var isRead: Bool { model.isFeedCardRead(card.id) }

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
        .sheet(item: $lightbox) { item in
            FeedImageLightboxSheet(item: item)
        }
    }

    private func mutedStub(reason: String, author: String) -> some View {
        HStack(spacing: 8) {
            Image(systemName: "speaker.slash")
                .font(.caption)
                .foregroundStyle(Theme.muted)
            Text("Muted (\(reason)) · \(author)")
                .font(.caption)
                .foregroundStyle(Theme.muted)
                .lineLimit(1)
            Spacer()
            Button("Peek") { peeking = true }
                .font(.caption.weight(.semibold))
                .buttonStyle(.borderless)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
        .background(Theme.sunken, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(Theme.line, lineWidth: 1))
        .contentShape(Rectangle())
        .onTapGesture { peeking = true }
    }

    private func cardBody(header: FeedHeaderInfo, displayTitle: String) -> some View {
        let excerpt = FeedDisplay.feedPreviewExcerpt(content: card.content, feedImages: feed.images, maxChars: 360, platform: feed.platform)
        let previewImages = Array(feed.images.compactMap { FeedDisplay.resolveInlineImageUrl($0, feedImageSet: Set(feed.images)) }.prefix(4))
        let commentCount = FeedDisplay.effectiveCommentCount(feed)
        let impressions = DcardFeeds.formatImpressionsDisplay(count: feed.dcardImpressions, rawLabel: feed.dcardImpressionLabel)

        return HStack(alignment: .top, spacing: 12) {
            FeedAvatarView(
                name: header.primary,
                seed: header.primaryTitle ?? header.primary,
                gender: feed.dcardAuthorGender,
                avatarUrl: feed.dcardAuthorAvatar,
                size: 36,
                allowProxy: allowProxy
            )

            VStack(alignment: .leading, spacing: 6) {
                // Header row: who › Board › Category · timestamp · ✓ · pin · ⋯
                HStack(spacing: 5) {
                    Text(header.primary)
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(isRead ? Theme.muted : Theme.text)
                        .lineLimit(1)
                    if let dest = header.destination {
                        Text("›").font(.caption).foregroundStyle(Theme.muted)
                        Button {
                            onFilterSource?(header.sourceLabel)
                        } label: {
                            Text(dest)
                                .font(.caption.weight(.medium))
                                .foregroundStyle(Theme.muted)
                                .lineLimit(1)
                        }
                        .buttonStyle(.plain)
                    }
                    if let cat = header.category {
                        Text("›").font(.caption).foregroundStyle(Theme.muted)
                        Button {
                            onFilterCategory?(cat)
                        } label: {
                            Text(cat)
                                .font(.caption.weight(.medium))
                                .foregroundStyle(Theme.accent)
                                .lineLimit(1)
                        }
                        .buttonStyle(.plain)
                    }
                    Text("·").font(.caption).foregroundStyle(Theme.muted)
                    Text(FeedDisplay.formatRelativeTime(ms: card.createdAt))
                        .font(.caption)
                        .foregroundStyle(Theme.muted)
                    if isRead {
                        Image(systemName: "checkmark")
                            .font(.system(size: 10, weight: .semibold))
                            .foregroundStyle(Theme.muted)
                            .help("Read")
                    }
                    if card.pinnedAt != nil {
                        Image(systemName: "pin.fill")
                            .font(.system(size: 10))
                            .foregroundStyle(Theme.accent)
                    }
                    Spacer(minLength: 4)
                    if muteReason != nil && peeking {
                        Button("Hide") { peeking = false }
                            .font(.caption)
                            .buttonStyle(.borderless)
                    }
                    feedOverflowMenu(header: header)
                }

                // Title
                if !displayTitle.isEmpty {
                    Text(displayTitle)
                        .font(.system(size: 15.5, weight: isRead ? .medium : .semibold))
                        .foregroundStyle(isRead ? Theme.muted : Theme.text)
                        .fixedSize(horizontal: false, vertical: true)
                }

                // Preview excerpt
                if !excerpt.isEmpty {
                    Text(excerpt)
                        .font(.system(size: 14))
                        .foregroundStyle(isRead ? Theme.muted.opacity(0.85) : Theme.text.opacity(0.88))
                        .lineLimit(5)
                        .fixedSize(horizontal: false, vertical: true)
                }

                // Media strip
                if !previewImages.isEmpty {
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 8) {
                            ForEach(previewImages, id: \.self) { imgUrl in
                                FeedRemoteImageView(
                                    urlString: imgUrl,
                                    allowProxy: allowProxy,
                                    maxHeight: 160,
                                    compactThumb: previewImages.count > 1,
                                    onTapImage: { lightbox = $0 }
                                )
                            }
                        }
                    }
                }

                // Clickable #topic chips (up to 3)
                if !feed.dcardTopics.isEmpty {
                    FlowLayout(spacing: 5, fits: true) {
                        ForEach(Array(feed.dcardTopics.prefix(3)), id: \.self) { topic in
                            Button {
                                onFilterTopic?(topic)
                            } label: {
                                Text("#\(topic)")
                                    .font(.caption2.weight(.medium))
                                    .foregroundStyle(Theme.accent)
                                    .padding(.horizontal, 7)
                                    .padding(.vertical, 2)
                                    .background(Theme.accentSoft, in: Capsule())
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }

                // Footer stats row
                HStack(spacing: 14) {
                    if feed.platform.lowercased() == "ptt" {
                        PttPushBadgeView(label: feed.pttPushLabel, score: feed.pttPushScore)
                    }
                    if let likes = feed.dcardLikeCount, likes > 0 {
                        Label(DcardFeeds.formatCountLabel(likes), systemImage: "heart")
                            .font(.caption)
                            .foregroundStyle(Theme.muted)
                    }
                    if commentCount > 0 || feed.isPttArticle || feed.isDcardPost {
                        Button {
                            openCard(scrollToComments: true)
                        } label: {
                            Label(commentCount > 0 ? DcardFeeds.formatCountLabel(commentCount) : "Comments", systemImage: "bubble.right")
                                .font(.caption)
                                .foregroundStyle(Theme.muted)
                        }
                        .buttonStyle(.plain)
                    }
                    if let saved = feed.dcardCollectionCount, saved > 0 {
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
                }
                .padding(.top, 2)
            }
        }
        .padding(12)
        .background(isRead ? Theme.sunken.opacity(0.7) : Theme.surface, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(Theme.line, lineWidth: 1))
        .contentShape(Rectangle())
        .onTapGesture { openCard(scrollToComments: false) }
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
    private func feedOverflowMenu(header: FeedHeaderInfo) -> some View {
        let nonFeedTargets = model.shownVaults.filter { !$0.isFeedSpace && !$0.isWithheld && $0.canPost && $0.id != card.vaultId }
        let authorKey = feed.platform.lowercased() == "ptt" ? PttFeeds.extractAuthorId(feed.author) : (feed.author ?? "")
        let canMuteAuthor = !FeedDisplay.isGenericAnonymousAuthor(authorKey) && (vault?.isAdmin == true)
        let isAuthorMuted: Bool = {
            guard canMuteAuthor else { return false }
            let lower = authorKey.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            return (vault?.chat?.feed?.mutedAuthors ?? []).contains { $0.lowercased() == lower }
        }()

        Menu {
            Button("Open") { openCard(scrollToComments: false) }
            if let urlStr = feed.url, let url = PttFeeds.safeHttpURL(urlStr) {
                Link("Open original ↗", destination: url)
            }
            Button(isRead ? "Mark as unread" : "Mark as read") {
                if isRead { model.markFeedCardUnread(card.id) } else { model.markFeedCardRead(card.id) }
            }
            if !nonFeedTargets.isEmpty {
                Menu("Save to Space…") {
                    ForEach(nonFeedTargets) { target in
                        Button(target.name) {
                            Task { await model.saveFeedCardToSpace(card, targetVaultId: target.id) }
                        }
                    }
                }
            }
            if model.canPin(card) {
                Button(card.pinnedAt == nil ? "Pin" : "Unpin") {
                    model.pin([card], card.pinnedAt == nil)
                }
            }
            if !model.viewOnly {
                Button("Remind…") { window.panel = .remind(card.id) }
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
        } label: {
            Image(systemName: "ellipsis")
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(Theme.muted)
                .frame(width: 26, height: 24)
                .contentShape(Rectangle())
        }
        .menuStyle(.borderlessButton)
        .fixedSize()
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
    let cardId: String
    var scrollToComments: Bool = false
    var onClose: (() -> Void)? = nil
    var onSelectTopic: ((String) -> Void)? = nil

    @State private var originalLineBreaks = false
    @State private var lightbox: FeedLightboxItem?
    @State private var shortMediaGroup = ShortMediaGroupCoordinator()
    @State private var postSummaryTrigger: ManualPostSummaryTrigger?
    @State private var postSummaryStatus = FeedPostAiSummaryStatus()

    private var card: Card? { model.card(cardId) }
    private var vault: Vault? { card.flatMap { model.vault($0.vaultId) } }
    private var allowServerPreview: Bool {
        guard !model.viewOnly, let v = vault else { return false }
        return !v.isEncrypted && !v.isWithheld && !model.lockedVaults.contains(v.id)
    }
    private var feedPostAiAllowed: Bool {
        guard let card, let v = vault, !model.viewOnly else { return false }
        guard !v.isEncrypted, !v.isWithheld, !model.lockedVaults.contains(v.id), v.allowsCloudTranslate else { return false }
        guard !model.repo.keyring.isEncrypted(card.vaultId) && model.repo.keyring.key(card.vaultId) == nil else { return false }
        return !card.deleted && !card.archived && !card.template && card.seq > 0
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
        .sheet(item: $lightbox) { item in
            FeedImageLightboxSheet(item: item)
        }
        #if os(iOS)
        .sheet(item: Binding(get: { window.panel }, set: { window.panel = $0 })) { panel in
            EntryPanelView(panel: panel)
        }
        #endif
        .task(id: cardId) {
            originalLineBreaks = false
            postSummaryStatus = FeedPostAiSummaryStatus()
            model.markFeedCardRead(cardId)
        }
        .onChange(of: feedPostAiAllowed) { _, allowed in
            if !allowed { postSummaryStatus = FeedPostAiSummaryStatus() }
        }
    }

    private func closeView() {
        if let onClose { onClose() } else { window.openEntry = nil }
    }

    private func detailContent(card: Card, feed: CardFeedSource) -> some View {
        let header = FeedDisplay.formatFeedHeader(feed, currentSpaceName: vault?.name, alwaysShowSource: true, title: card.title)
        let parsedTitle = FeedDisplay.parseFeedTitle(feed: feed, rawTitle: card.title)
        let impressions = DcardFeeds.formatImpressionsDisplay(count: feed.dcardImpressions, rawLabel: feed.dcardImpressionLabel)
        let nonFeedTargets = model.shownVaults.filter { !$0.isFeedSpace && !$0.isWithheld && $0.canPost && $0.id != card.vaultId }

        return VStack(spacing: 0) {
            // Sticky top bar
            HStack(spacing: 10) {
                Button { closeView() } label: {
                    Label("Back", systemImage: "chevron.left")
                        .font(.body.weight(.medium))
                }
                .buttonStyle(.plain)
                .foregroundStyle(Theme.accent)

                Spacer(minLength: 8)

                Text(vault?.name ?? header.sourceLabel)
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(Theme.muted)
                    .lineLimit(1)

                Spacer(minLength: 8)

                Menu {
                    if let urlStr = feed.url, let url = PttFeeds.safeHttpURL(urlStr) {
                        Link("Open original ↗", destination: url)
                    }
                    if feed.platform.lowercased() == "ptt" {
                        Toggle("Original line breaks", isOn: $originalLineBreaks)
                    }
                    if model.canPin(card) {
                        Button(card.pinnedAt == nil ? "Pin" : "Unpin") {
                            model.pin([card], card.pinnedAt == nil)
                        }
                    }
                    if !nonFeedTargets.isEmpty {
                        Menu("Save to Space…") {
                            ForEach(nonFeedTargets) { target in
                                Button(target.name) {
                                    Task { await model.saveFeedCardToSpace(card, targetVaultId: target.id) }
                                }
                            }
                        }
                    }
                    if !model.viewOnly {
                        Button("Remind…") { window.panel = .remind(card.id) }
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
                    if model.canManage(card) {
                        Divider()
                        Button("Move to Trash", role: .destructive) {
                            model.trash([card.id])
                            closeView()
                        }
                    }
                } label: {
                    Image(systemName: "ellipsis.circle")
                        .font(.system(size: 18))
                        .foregroundStyle(Theme.muted)
                }
                .menuStyle(.borderlessButton)
                .fixedSize()
            }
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
                                allowProxy: allowServerPreview
                            )
                            VStack(alignment: .leading, spacing: 2) {
                                HStack(spacing: 5) {
                                    Text(header.primary).font(.subheadline.weight(.semibold))
                                    if let dest = header.destination {
                                        Text("›").foregroundStyle(Theme.muted)
                                        Text(dest).foregroundStyle(Theme.muted)
                                    }
                                    if let cat = header.category {
                                        Text("›").foregroundStyle(Theme.muted)
                                        Text(cat).foregroundStyle(Theme.accent)
                                    }
                                }
                                .font(.caption)
                                .lineLimit(2)
                                HStack(spacing: 8) {
                                    Text(FeedDisplay.formatRelativeTime(ms: card.createdAt))
                                        .font(.caption)
                                        .foregroundStyle(Theme.muted)
                                    if feed.platform.lowercased() == "ptt" {
                                        PttPushBadgeView(label: feed.pttPushLabel, score: feed.pttPushScore)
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
                            shortMediaGroup: shortMediaGroup,
                            onTapImage: { lightbox = $0 }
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
                                            .font(.caption.weight(.medium))
                                            .foregroundStyle(Theme.accent)
                                            .padding(.horizontal, 9)
                                            .padding(.vertical, 4)
                                            .background(Theme.accentSoft, in: Capsule())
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

                        // Action bar
                        FlowLayout(spacing: 8, fits: true) {
                            if model.canPin(card) {
                                Button {
                                    model.pin([card], card.pinnedAt == nil)
                                } label: {
                                    Label(card.pinnedAt == nil ? "Pin" : "Pinned", systemImage: card.pinnedAt == nil ? "pin" : "pin.fill")
                                }
                                .buttonStyle(.bordered)
                                .controlSize(.small)
                            }
                            if !nonFeedTargets.isEmpty {
                                Menu {
                                    ForEach(nonFeedTargets) { target in
                                        Button(target.name) {
                                            Task { await model.saveFeedCardToSpace(card, targetVaultId: target.id) }
                                        }
                                    }
                                } label: {
                                    Label("Save to Space", systemImage: "folder.badge.plus")
                                }
                                .menuStyle(.button)
                                .buttonStyle(.bordered)
                                .controlSize(.small)
                            }
                            if feedPostAiAllowed && !postSummaryStatus.hasSummary {
                                Button {
                                    postSummaryTrigger = ManualPostSummaryTrigger(
                                        cardId: card.id,
                                        seq: (postSummaryTrigger?.seq ?? 0) + 1
                                    )
                                } label: {
                                    Label(postSummaryStatus.summarizing ? "Summarizing…" : "Summarize post", systemImage: "sparkles")
                                }
                                .buttonStyle(.bordered)
                                .controlSize(.small)
                                .disabled(postSummaryStatus.summarizing)
                            }
                            if !model.viewOnly {
                                Button {
                                    window.panel = .remind(card.id)
                                } label: {
                                    Label("Remind", systemImage: "bell")
                                }
                                .buttonStyle(.bordered)
                                .controlSize(.small)
                            }
                            if let urlStr = feed.url, let url = PttFeeds.safeHttpURL(urlStr) {
                                Link(destination: url) {
                                    Label("Open original", systemImage: "arrow.up.right")
                                        .font(.caption.weight(.semibold))
                                }
                                .padding(.leading, 4)
                            }
                        }

                        Divider()

                        // Comments & Series sections
                        VStack(alignment: .leading, spacing: 12) {
                            if feed.isPttArticle {
                                PttSeriesView(card: card)
                                PttCommentsView(card: card, allowServerPreview: allowServerPreview, shortMediaGroup: shortMediaGroup)
                            } else if feed.isDcardPost {
                                DcardCommentsSection(
                                    card: card,
                                    feed: feed,
                                    allowServerPreview: allowServerPreview,
                                    shortMediaGroup: shortMediaGroup,
                                    onTapImage: { lightbox = $0 }
                                )
                            }
                        }
                        .id("feed-comments-anchor")
                    }
                    .padding(16)
                    .frame(maxWidth: 720, alignment: .leading)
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
    let shortMediaGroup: ShortMediaGroupCoordinator
    var onTapImage: ((FeedLightboxItem) -> Void)? = nil

    private enum ReaderItem: Identifiable {
        case text(id: String, attr: AttributedString, isQuote: Bool, isCode: Bool, headingLevel: Int)
        case image(id: String, url: String)
        case youtube(id: String, info: YouTubeEmbedInfo)
        case shortMedia(id: String, link: ParsedShortMediaLink)
        case quotedPost(id: String, post: DcardQuotedPost)

        var id: String {
            switch self {
            case .text(let id, _, _, _, _): id
            case .image(let id, _): id
            case .youtube(let id, _): id
            case .shortMedia(let id, _): id
            case .quotedPost(let id, _): id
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
                    FeedRemoteImageView(urlString: url, allowProxy: allowServerPreview, onTapImage: onTapImage)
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
                    DcardQuotedPostCardView(quoted: post, vaultId: card.vaultId, allowProxy: allowServerPreview)
                }
            }

            // Remaining non-inline enclosure images (deduplicated)
            if !built.trailingImages.isEmpty {
                VStack(alignment: .leading, spacing: 8) {
                    ForEach(built.trailingImages, id: \.self) { url in
                        FeedRemoteImageView(urlString: url, allowProxy: allowServerPreview, onTapImage: onTapImage)
                    }
                }
            }

            // Remaining non-inline Dcard quoted posts
            if !built.trailingQuoted.isEmpty {
                VStack(alignment: .leading, spacing: 8) {
                    ForEach(built.trailingQuoted) { q in
                        DcardQuotedPostCardView(quoted: q, vaultId: card.vaultId, allowProxy: allowServerPreview)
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
                   let clean = FeedDisplay.resolveInlineImageUrl(src, feedImageSet: feedImageSet) ?? FeedDisplay.cleanPublicHttpUrl(src) {
                    let key = FeedDisplay.feedImageDedupeKey(clean)
                    if renderedImageKeys.insert(key).inserted {
                        items.append(.image(id: nextId("img"), url: clean))
                    }
                }
            case "heading":
                let level = obj["attrs"]?.objectValue?["level"]?.intValue.map(Int.init) ?? 2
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

                for line in lines {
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
                    if !mediaHits.embeds.isEmpty {
                        flushText()
                        items.append(contentsOf: mediaHits.embeds)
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
            if ShortMediaLink.isHostedURL(resolved) { continue }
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

struct DcardCommentsSection: View {
    @Environment(AppModel.self) private var model
    let card: Card
    let feed: CardFeedSource
    let allowServerPreview: Bool
    let shortMediaGroup: ShortMediaGroupCoordinator
    var onTapImage: ((FeedLightboxItem) -> Void)? = nil

    private static let initialVisibleComments = 40
    private static let initialVisibleReplies = 2

    @State private var sortMode: DcardCommentSortMode = .dcard
    @State private var filterMode: DcardCommentFilterMode = .all
    @State private var showSearch = false
    @State private var searchQuery = ""
    @State private var highlightedAuthorKey: String?
    @State private var focusAuthor: (key: String, label: String)?
    @State private var expandedFloors: Set<Int> = []
    @State private var peekedBlockedKeys: Set<String> = []
    @State private var showAll = false

    @State private var summary: PttCommentsSummaryResponse?
    @State private var summarizing = false
    @State private var summaryError: String?
    @State private var summarySeq = 0
    @State private var autoSummarizedForCardId: String?

    private var vault: Vault? { model.vault(card.vaultId) }
    private var cloudAiAllowed: Bool {
        guard let v = vault, !model.viewOnly else { return false }
        guard !v.isEncrypted, !v.isWithheld, !model.lockedVaults.contains(v.id), v.allowsCloudTranslate else { return false }
        guard !model.repo.keyring.isEncrypted(card.vaultId) && model.repo.keyring.key(card.vaultId) == nil else { return false }
        return !card.deleted && !card.archived && !card.template && card.seq > 0
    }
    private var mutedAuthorsLower: Set<String> {
        Set((vault?.chat?.feed?.mutedAuthors ?? []).map { $0.lowercased() })
    }

    private func isBlocked(authorKey: String?, author: String) -> Bool {
        guard let key = authorKey, key != "op" else { return false }
        let handle = key.hasPrefix("persona:") ? String(key.dropFirst(8)) : author.lowercased()
        return mutedAuthorsLower.contains(handle.lowercased()) || mutedAuthorsLower.contains(author.trimmingCharacters(in: CharacterSet(charactersIn: "@ ")).lowercased())
    }

    private func matchesSearch(_ comment: DcardComment, query: String) -> Bool {
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !q.isEmpty else { return true }
        // Floor syntax: B5 or B5-2
        if q.hasPrefix("b") {
            let rest = String(q.dropFirst())
            let parts = rest.split(separator: "-")
            if parts.count == 2, let f = Int(parts[0]), let sf = Int(parts[1]) {
                return comment.floor == f && comment.subComments.contains { $0.subFloor == sf }
            }
            if parts.count == 1, let f = Int(parts[0]) {
                return comment.floor == f
            }
        }
        if comment.content.lowercased().contains(q) || comment.author.lowercased().contains(q) { return true }
        return comment.subComments.contains {
            $0.content.lowercased().contains(q) || $0.author.lowercased().contains(q)
        }
    }

    private var filteredSections: [OrderedDcardCommentSection] {
        var base = feed.dcardComments
        if let focus = focusAuthor {
            base = base.filter { c in
                let k = DcardFeeds.uniqueCommentAuthorKey(isHost: c.isHost, authorKey: c.authorKey, author: c.author)
                if k == focus.key { return true }
                return c.subComments.contains {
                    DcardFeeds.uniqueCommentAuthorKey(isHost: $0.isHost, authorKey: $0.authorKey, author: $0.author) == focus.key
                }
            }
        }
        let q = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
        if !q.isEmpty {
            base = base.filter { matchesSearch($0, query: q) }
        }
        return DcardFeeds.orderComments(base, sort: sortMode, filter: filterMode)
    }

    var body: some View {
        let totalCount = FeedDisplay.effectiveCommentCount(feed)
        let sections = filteredSections
        let allOrderedCount = sections.reduce(0) { $0 + $1.comments.count }
        let showSectionHeaders = sections.count > 1

        VStack(alignment: .leading, spacing: 10) {
            // Header toolbar
            HStack(spacing: 8) {
                Text("Comments (\(totalCount))")
                    .font(.headline)
                Spacer()
                Menu {
                    ForEach(DcardCommentSortMode.allCases, id: \.self) { mode in
                        Button {
                            sortMode = mode
                        } label: {
                            if sortMode == mode {
                                Label(mode.label, systemImage: "checkmark")
                            } else {
                                Text(mode.label)
                            }
                        }
                    }
                } label: {
                    Label(sortMode.label, systemImage: "arrow.up.arrow.down")
                        .font(.caption)
                }
                .menuStyle(.borderlessButton)

                Button {
                    showSearch.toggle()
                    if !showSearch { searchQuery = "" }
                } label: {
                    Image(systemName: "magnifyingglass")
                        .font(.caption)
                        .foregroundStyle(showSearch ? Theme.accent : Theme.muted)
                }
                .buttonStyle(.plain)

                if cloudAiAllowed && !feed.dcardComments.isEmpty {
                    Button {
                        Task { await runSummary(force: summary != nil) }
                    } label: {
                        Label(summarizing ? "Summarizing…" : "Summarize", systemImage: "sparkles")
                            .font(.caption.weight(.medium))
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .disabled(summarizing)
                }
            }

            if feed.dcardComments.count >= 6 || focusAuthor != nil {
                HStack(spacing: 6) {
                    if feed.dcardComments.count >= 6 {
                        ForEach(DcardCommentFilterMode.allCases, id: \.self) { mode in
                            let active = filterMode == mode
                            Button(mode.label) { filterMode = mode }
                                .font(.caption.weight(active ? .semibold : .regular))
                                .padding(.horizontal, 9)
                                .padding(.vertical, 4)
                                .background(active ? Theme.accentSoft : Theme.sunken, in: Capsule())
                                .foregroundStyle(active ? Theme.accent : Theme.muted)
                                .buttonStyle(.plain)
                        }
                    }
                    if let focus = focusAuthor {
                        Button {
                            focusAuthor = nil
                        } label: {
                            Label("Author: \(focus.label)", systemImage: "xmark.circle.fill")
                                .font(.caption)
                                .padding(.horizontal, 8)
                                .padding(.vertical, 4)
                                .background(Theme.accentSoft, in: Capsule())
                                .foregroundStyle(Theme.accent)
                        }
                        .buttonStyle(.plain)
                    }
                    Spacer()
                }
            }

            if showSearch {
                TextField("Search comments, author, or floor (e.g. B5, B5-2)…", text: $searchQuery)
                    .textFieldStyle(.roundedBorder)
            }

            if let summaryError {
                Text(summaryError).font(.caption).foregroundStyle(Theme.alert)
            }

            if let summary {
                dcardSummaryCard(summary)
            }

            if feed.dcardComments.isEmpty {
                Text("No synced Dcard comments for this post yet.")
                    .font(.caption)
                    .foregroundStyle(Theme.muted)
                    .padding(.vertical, 4)
            } else if sections.isEmpty {
                Text("No comments match the current filter.")
                    .font(.caption)
                    .foregroundStyle(Theme.muted)
                    .padding(.vertical, 4)
            } else {
                let visibleSections = Self.sliceSections(sections, limit: showAll ? Int.max : Self.initialVisibleComments)
                ForEach(visibleSections, id: \.kind) { section in
                    if showSectionHeaders {
                        Text(section.kind.label)
                            .font(.caption.weight(.semibold))
                            .foregroundStyle(Theme.muted)
                            .padding(.top, 4)
                    }
                    ForEach(section.comments) { comment in
                        dcardCommentRow(comment)
                    }
                }
                if !showAll && allOrderedCount > Self.initialVisibleComments {
                    Button("Show all \(allOrderedCount) comments (\(allOrderedCount - Self.initialVisibleComments) more)") {
                        showAll = true
                    }
                    .font(.caption.weight(.semibold))
                    .buttonStyle(.bordered)
                }
            }
        }
        .padding(12)
        .background(Theme.sunken.opacity(0.6), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(Theme.line, lineWidth: 1))
        .task(id: "\(model.accountId):\(card.id)") {
            summarySeq += 1
            summary = nil
            summaryError = nil
            summarizing = false
            autoSummarizedForCardId = nil
            focusAuthor = nil
            highlightedAuthorKey = nil
            expandedFloors = []
            peekedBlockedKeys = []
            showAll = false
            guard cloudAiAllowed else { return }
            _ = await FeedAutoSummarizeStore.shared.ensurePrefsLoaded(accountId: model.accountId, api: model.api)
            guard !Task.isCancelled else { return }
            maybeAutoSummarizeComments()
        }
        .onChange(of: FeedAutoSummarizeStore.shared.revision) { _, _ in
            maybeAutoSummarizeComments()
        }
        .onChange(of: feed.dcardComments.count) { _, _ in
            maybeAutoSummarizeComments()
        }
    }

    private static func sliceSections(_ sections: [OrderedDcardCommentSection], limit: Int) -> [OrderedDcardCommentSection] {
        var remaining = limit
        var out: [OrderedDcardCommentSection] = []
        for section in sections {
            guard remaining > 0 else { break }
            let slice = Array(section.comments.prefix(remaining))
            if !slice.isEmpty {
                out.append(OrderedDcardCommentSection(kind: section.kind, comments: slice))
                remaining -= slice.count
            }
        }
        return out
    }

    @ViewBuilder
    private func dcardSummaryCard(_ res: PttCommentsSummaryResponse) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack {
                Label("Comment summary", systemImage: "sparkles")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(Theme.accent)
                Spacer()
                if res.cached == true {
                    Text("Cached")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(Theme.muted)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 1)
                        .background(Theme.sunken, in: Capsule())
                        .help("Loaded from cache (0 AI quota used)")
                }
                Text("\(res.commentCount) comments · AI \(res.usage.used)/\(res.usage.limit)")
                    .font(.caption2.monospacedDigit())
                    .foregroundStyle(Theme.muted)
                Button(summarizing ? "Refreshing…" : "Refresh") { Task { await runSummary(force: true) } }
                    .font(.caption2)
                    .buttonStyle(.borderless)
                    .disabled(summarizing)
            }
            Text(res.summary).font(.callout).foregroundStyle(Theme.text)
            if !res.highlights.isEmpty {
                VStack(alignment: .leading, spacing: 3) {
                    ForEach(res.highlights, id: \.self) { h in
                        Text("• \(h)").font(.caption).foregroundStyle(Theme.text)
                    }
                }
            }
            if !res.contrarian.isEmpty {
                Text("Different angle: \(res.contrarian)")
                    .font(.caption)
                    .foregroundStyle(Theme.muted)
            }
        }
        .padding(10)
        .background(Theme.surface, in: RoundedRectangle(cornerRadius: 8))
        .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(Theme.accent.opacity(0.35), lineWidth: 1))
    }

    @ViewBuilder
    private func dcardCommentRow(_ c: DcardComment) -> some View {
        let key = DcardFeeds.uniqueCommentAuthorKey(isHost: c.isHost, authorKey: c.authorKey, author: c.author)
        let blocked = isBlocked(authorKey: key, author: c.author)
        let peekKey = "\(c.floor)"
        let peeking = peekedBlockedKeys.contains(peekKey)
        let highlighted = key != nil && highlightedAuthorKey == key

        VStack(alignment: .leading, spacing: 6) {
            if blocked && !peeking {
                HStack(spacing: 8) {
                    Text("B\(c.floor) · This comment is blocked")
                        .font(.caption)
                        .foregroundStyle(Theme.muted)
                    Spacer()
                    Button("Show") { peekedBlockedKeys.insert(peekKey) }
                        .font(.caption)
                        .buttonStyle(.borderless)
                    if let key, vault?.isAdmin == true {
                        Button("Unblock") { toggleBlockAuthor(authorKey: key, author: c.author, currentlyBlocked: true) }
                            .font(.caption)
                            .buttonStyle(.borderless)
                    }
                }
                .padding(8)
                .background(Theme.surface.opacity(0.6), in: RoundedRectangle(cornerRadius: 8))
            } else {
                HStack(alignment: .top, spacing: 8) {
                    FeedAvatarView(name: c.author, gender: c.gender, avatarUrl: c.avatar, size: 28, allowProxy: allowServerPreview)
                    VStack(alignment: .leading, spacing: 4) {
                        HStack(spacing: 5) {
                            Text("B\(c.floor)").font(.caption2.monospacedDigit()).foregroundStyle(Theme.muted)
                            if let key {
                                Button {
                                    highlightedAuthorKey = highlightedAuthorKey == key ? nil : key
                                } label: {
                                    Text(c.author).font(.caption.weight(.semibold)).foregroundStyle(Theme.accent)
                                }
                                .buttonStyle(.plain)
                            } else {
                                Text(c.author).font(.caption.weight(.semibold)).foregroundStyle(Theme.text)
                            }
                            if c.isHost == true {
                                Text("OP")
                                    .font(.system(size: 9.5, weight: .bold))
                                    .foregroundStyle(Theme.accent)
                                    .padding(.horizontal, 4)
                                    .padding(.vertical, 1)
                                    .background(Theme.accentSoft, in: RoundedRectangle(cornerRadius: 4))
                            }
                            if c.isPinned == true {
                                Text("Pinned")
                                    .font(.system(size: 9.5, weight: .semibold))
                                    .foregroundStyle(Theme.muted)
                                    .padding(.horizontal, 4)
                                    .padding(.vertical, 1)
                                    .background(Theme.sunken, in: RoundedRectangle(cornerRadius: 4))
                            }
                            if let ts = c.createdAt {
                                Text(FeedDisplay.formatRelativeTime(ms: ts))
                                    .font(.caption2)
                                    .foregroundStyle(Theme.muted)
                            }
                            Spacer(minLength: 4)
                            if let likes = c.likeCount, likes > 0 {
                                Label(DcardFeeds.formatCountLabel(likes), systemImage: "heart")
                                    .font(.caption2)
                                    .foregroundStyle(Theme.muted)
                            }
                            if blocked && peeking {
                                Button("Hide") { peekedBlockedKeys.remove(peekKey) }
                                    .font(.caption2)
                                    .buttonStyle(.borderless)
                            }
                            if let key {
                                commentAuthorMenu(authorKey: key, author: c.author, isBlocked: blocked)
                            }
                        }
                        CommentMediaTextView(
                            text: c.content,
                            allowServerPreview: allowServerPreview,
                            postCreatedAt: card.createdAt,
                            shortMediaGroup: shortMediaGroup,
                            onTapImage: onTapImage
                        )
                    }
                }
                .padding(8)
                .background(highlighted ? Theme.accentSoft : Theme.surface, in: RoundedRectangle(cornerRadius: 8))
            }

            // Nested subcomments (B1-1)
            let totalSubCount = max(c.subCommentCount ?? 0, c.subComments.count)
            if totalSubCount > 0 {
                let autoExpand = expandedFloors.contains(c.floor) || focusAuthor != nil || !searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || filterMode == .host
                let visibleSubs = autoExpand ? c.subComments : Array(c.subComments.prefix(Self.initialVisibleReplies))
                VStack(alignment: .leading, spacing: 6) {
                    ForEach(visibleSubs, id: \.subFloor) { sub in
                        dcardSubCommentRow(parentFloor: c.floor, sub: sub)
                    }
                    let hiddenLocal = c.subComments.count - visibleSubs.count
                    let uncached = max(0, totalSubCount - c.subComments.count)
                    HStack(spacing: 10) {
                        if hiddenLocal > 0 {
                            Button("View \(hiddenLocal) more \(hiddenLocal == 1 ? "reply" : "replies")") {
                                expandedFloors.insert(c.floor)
                            }
                            .font(.caption)
                            .buttonStyle(.borderless)
                        } else if expandedFloors.contains(c.floor) && c.subComments.count > Self.initialVisibleReplies {
                            Button("Hide replies") {
                                expandedFloors.remove(c.floor)
                            }
                            .font(.caption)
                            .buttonStyle(.borderless)
                        }
                        if uncached > 0, let urlStr = feed.url, let url = PttFeeds.safeHttpURL(urlStr) {
                            Link("View \(uncached) more on Dcard ↗", destination: url)
                                .font(.caption)
                        }
                    }
                }
                .padding(.leading, 32)
            }
        }
    }

    @ViewBuilder
    private func dcardSubCommentRow(parentFloor: Int, sub: DcardSubComment) -> some View {
        let key = DcardFeeds.uniqueCommentAuthorKey(isHost: sub.isHost, authorKey: sub.authorKey, author: sub.author)
        let blocked = isBlocked(authorKey: key, author: sub.author)
        let peekKey = "\(parentFloor)-\(sub.subFloor)"
        let peeking = peekedBlockedKeys.contains(peekKey)
        let highlighted = key != nil && highlightedAuthorKey == key

        if blocked && !peeking {
            HStack(spacing: 8) {
                Text("B\(parentFloor)-\(sub.subFloor) · This reply is blocked")
                    .font(.caption2)
                    .foregroundStyle(Theme.muted)
                Spacer()
                Button("Show") { peekedBlockedKeys.insert(peekKey) }
                    .font(.caption2)
                    .buttonStyle(.borderless)
                if let key, vault?.isAdmin == true {
                    Button("Unblock") { toggleBlockAuthor(authorKey: key, author: sub.author, currentlyBlocked: true) }
                        .font(.caption2)
                        .buttonStyle(.borderless)
                }
            }
            .padding(6)
            .background(Theme.surface.opacity(0.5), in: RoundedRectangle(cornerRadius: 6))
        } else {
            HStack(alignment: .top, spacing: 6) {
                FeedAvatarView(name: sub.author, gender: sub.gender, avatarUrl: sub.avatar, size: 22, allowProxy: allowServerPreview)
                VStack(alignment: .leading, spacing: 3) {
                    HStack(spacing: 4) {
                        Text("B\(parentFloor)-\(sub.subFloor)").font(.caption2.monospacedDigit()).foregroundStyle(Theme.muted)
                        if let key {
                            Button {
                                highlightedAuthorKey = highlightedAuthorKey == key ? nil : key
                            } label: {
                                Text(sub.author).font(.caption2.weight(.semibold)).foregroundStyle(Theme.accent)
                            }
                            .buttonStyle(.plain)
                        } else {
                            Text(sub.author).font(.caption2.weight(.semibold)).foregroundStyle(Theme.text)
                        }
                        if sub.isHost == true {
                            Text("OP")
                                .font(.system(size: 9, weight: .bold))
                                .foregroundStyle(Theme.accent)
                                .padding(.horizontal, 4)
                                .background(Theme.accentSoft, in: RoundedRectangle(cornerRadius: 3))
                        }
                        if let ts = sub.createdAt {
                            Text(FeedDisplay.formatRelativeTime(ms: ts)).font(.caption2).foregroundStyle(Theme.muted)
                        }
                        Spacer(minLength: 4)
                        if let likes = sub.likeCount, likes > 0 {
                            Label(DcardFeeds.formatCountLabel(likes), systemImage: "heart")
                                .font(.caption2)
                                .foregroundStyle(Theme.muted)
                        }
                        if blocked && peeking {
                            Button("Hide") { peekedBlockedKeys.remove(peekKey) }
                                .font(.caption2)
                                .buttonStyle(.borderless)
                        }
                        if let key {
                            commentAuthorMenu(authorKey: key, author: sub.author, isBlocked: blocked)
                        }
                    }
                    CommentMediaTextView(
                        text: sub.content,
                        allowServerPreview: allowServerPreview,
                        postCreatedAt: card.createdAt,
                        shortMediaGroup: shortMediaGroup,
                        onTapImage: onTapImage
                    )
                }
            }
            .padding(6)
            .background(highlighted ? Theme.accentSoft : Theme.surface.opacity(0.85), in: RoundedRectangle(cornerRadius: 6))
        }
    }

    @ViewBuilder
    private func commentAuthorMenu(authorKey: String, author: String, isBlocked: Bool) -> some View {
        Menu {
            Button(highlightedAuthorKey == authorKey ? "Clear highlight" : "Highlight comments by \(author)") {
                highlightedAuthorKey = highlightedAuthorKey == authorKey ? nil : authorKey
            }
            Button(focusAuthor?.key == authorKey ? "Show all authors" : "Only comments by \(author)") {
                focusAuthor = focusAuthor?.key == authorKey ? nil : (authorKey, author)
            }
            if authorKey != "op", vault?.isFeedSpace == true, vault?.isAdmin == true, !model.viewOnly {
                Divider()
                Button(isBlocked ? "Unblock \(author)" : "Block \(author)", role: isBlocked ? nil : .destructive) {
                    toggleBlockAuthor(authorKey: authorKey, author: author, currentlyBlocked: isBlocked)
                }
            }
        } label: {
            Image(systemName: "ellipsis")
                .font(.caption2)
                .foregroundStyle(Theme.muted)
                .frame(width: 22, height: 18)
                .contentShape(Rectangle())
        }
        .menuStyle(.borderlessButton)
        .fixedSize()
    }

    private func toggleBlockAuthor(authorKey: String, author: String, currentlyBlocked: Bool) {
        guard let vault, vault.isFeedSpace, vault.isAdmin, !model.viewOnly else { return }
        let handle = authorKey.hasPrefix("persona:") ? String(authorKey.dropFirst(8)) : author.trimmingCharacters(in: CharacterSet(charactersIn: "@ "))
        guard !handle.isEmpty else { return }
        Task {
            var chat = vault.chat ?? Vault.ChatSettings()
            var fs = chat.feed ?? Vault.FeedSettings(enabled: true)
            var list = fs.mutedAuthors ?? []
            if currentlyBlocked {
                list.removeAll { $0.lowercased() == handle.lowercased() }
            } else if !list.contains(where: { $0.lowercased() == handle.lowercased() }) {
                list.append(handle)
            }
            fs.mutedAuthors = list.isEmpty ? nil : list
            chat.feed = fs.normalized ?? Vault.FeedSettings(enabled: true)
            do {
                try await VaultEncryption(model: model).save(vault, VaultChanges(chat: .some(chat.normalized)))
                model.say(currentlyBlocked ? "Unblocked \(author)" : "Blocked \(author)")
            } catch {
                model.say(PttFeeds.friendlyError(error, fallback: "Could not update blocked authors."))
            }
        }
    }

    @MainActor
    private func maybeAutoSummarizeComments() {
        guard cloudAiAllowed,
              !summarizing,
              summary == nil,
              autoSummarizedForCardId != card.id,
              let prefs = FeedAutoSummarizeStore.shared.prefs(for: model.accountId) else { return }
        guard FeedDigest.shouldAutoSummarizeComments(
            autoSummarizeComments: prefs.autoSummarizeComments,
            autoSummarizeSources: prefs.autoSummarizeSources,
            feed: card.feed,
            commentCount: feed.dcardComments.count
        ) else { return }
        autoSummarizedForCardId = card.id
        Task { await runSummary(force: false) }
    }

    @MainActor
    private func runSummary(force: Bool) async {
        guard cloudAiAllowed, !summarizing else { return }
        let targetCardId = card.id
        let targetAccountId = model.accountId
        let lang = FeedAutoSummarizeStore.shared.prefs(for: targetAccountId)?.resolvedLang
        summarySeq += 1
        let seq = summarySeq
        autoSummarizedForCardId = targetCardId
        summarizing = true
        summaryError = nil
        defer {
            if seq == summarySeq && targetCardId == card.id && targetAccountId == model.accountId {
                summarizing = false
            }
        }
        do {
            let res = try await model.api.summarizeDcardComments(cardId: targetCardId, lang: lang, force: force)
            guard !Task.isCancelled, seq == summarySeq, targetCardId == card.id, targetAccountId == model.accountId, cloudAiAllowed else { return }
            summary = res
        } catch {
            guard !Task.isCancelled, seq == summarySeq, targetCardId == card.id, targetAccountId == model.accountId, cloudAiAllowed else { return }
            summaryError = PttFeeds.friendlyError(error, fallback: "Could not summarize comments.")
        }
    }
}

// MARK: - Shared Comment Media Body (inline images, YouTube, ShortMedia)

struct CommentMediaTextView: View {
    let text: String
    let allowServerPreview: Bool
    var postCreatedAt: Int64? = nil
    var shortMediaGroup: ShortMediaGroupCoordinator? = nil
    var onTapImage: ((FeedLightboxItem) -> Void)? = nil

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
                    if shortLinks.count < 2 && seenShort.insert(short.canonicalUrl).inserted {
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
                    .font(.system(size: 13.5))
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
