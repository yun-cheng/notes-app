import Foundation
import NotesKit
import SwiftUI

// MARK: - Batched Implicit Feed Signals (`src/ui/useFeedSignals.ts`)

/// Batches implicit reading/interaction signals (`open`, `dwell`, `expand_summary`, `skip`) to
/// `POST /api/feeds/feedback/batch` with per-account isolation, engagement suppression, and fail-closed privacy guards.
@MainActor
final class FeedSignalsStore {
    static let shared = FeedSignalsStore()

    static let flushDelayMs: Int = 3_500
    static let flushBatchSize: Int = 8
    static let maxBatchPerRequest: Int = 20
    static let dwellThresholdSeconds: TimeInterval = 6.0
    static let maxEngagedCards: Int = 2_000
    static let maxSentSignals: Int = 2_000

    private struct QueuedSignal {
        let event: FeedFeedbackEvent
        let vaultId: String?
    }

    private var activeAccountId: String = ""
    private var accountGeneration: UInt64 = 0
    private var pendingQueue: [QueuedSignal] = []
    private var sentSignals: Set<String> = []
    private var sentOrder: [String] = []
    private var engagedCards: Set<String> = []
    private var engagedOrder: [String] = []
    private var flushTimerTask: Task<Void, Never>?
    private var inflightFlushTask: Task<Void, Never>?
    private var lastApi: ServerAPI?
    private var lastIsCurrentAccount: (@MainActor @Sendable () -> Bool)?

    private init() {}

    /// Strict client-side privacy gate matching `canTrackCardSignals` in `FeedNewsroom.tsx`.
    static func canTrackCard(
        _ card: Card?,
        vault: Vault?,
        viewOnly: Bool,
        lockedVaults: Set<String>,
        keyring: Keyring? = nil
    ) -> Bool {
        guard !viewOnly,
              let card,
              card.feed != nil,
              !card.deleted,
              !card.archived,
              !card.template,
              !card.viewOnce,
              card.seq > 0,
              let v = vault else {
            return false
        }
        if let keyring, keyring.isEncrypted(v.id) || keyring.key(v.id) != nil {
            return false
        }
        return FeedDigestCacheEngine.isVaultEligible(v, lockedVaults: lockedVaults)
    }

    func setAccount(_ accountId: String) {
        guard accountId != activeAccountId else { return }
        activeAccountId = accountId
        resetInternal()
    }

    func resetSession() {
        resetInternal()
    }

    private func resetInternal() {
        accountGeneration &+= 1
        flushTimerTask?.cancel()
        flushTimerTask = nil
        inflightFlushTask?.cancel()
        inflightFlushTask = nil
        pendingQueue.removeAll()
        sentSignals.removeAll()
        sentOrder.removeAll()
        engagedCards.removeAll()
        engagedOrder.removeAll()
        lastApi = nil
        lastIsCurrentAccount = nil
    }

    func recordEngaged(cardId: String) {
        guard !cardId.isEmpty else { return }
        FeedPassStore.shared.forget(accountId: activeAccountId, cardId: cardId)
        if !engagedCards.contains(cardId) {
            engagedCards.insert(cardId)
            engagedOrder.append(cardId)
            while engagedOrder.count > Self.maxEngagedCards {
                let oldest = engagedOrder.removeFirst()
                engagedCards.remove(oldest)
            }
        }
        pendingQueue.removeAll { $0.event.cardId == cardId && $0.event.signal == "skip" }
        if pendingQueue.isEmpty {
            flushTimerTask?.cancel()
            flushTimerTask = nil
        }
    }

    /// Drops queued implicit signals belonging to vaults that became ineligible (E2EE, PIN-locked, hidden, withheld, Cloud-AI-off).
    func purgeVaults(_ vaultIds: Set<String>) {
        guard !vaultIds.isEmpty, !pendingQueue.isEmpty else { return }
        pendingQueue.removeAll { item in
            guard let vid = item.vaultId else { return false }
            return vaultIds.contains(vid)
        }
        if pendingQueue.isEmpty {
            flushTimerTask?.cancel()
            flushTimerTask = nil
        }
    }

    func isEngaged(cardId: String) -> Bool {
        engagedCards.contains(cardId)
    }

    /// Whether it was queued: each signal once for a post, a skip once until the feed is refreshed.
    @discardableResult
    func queue(
        accountId: String,
        cardId: String,
        vaultId: String? = nil,
        signal: String,
        api: ServerAPI,
        isCurrentAccount: @escaping @MainActor @Sendable () -> Bool
    ) -> Bool {
        guard !accountId.isEmpty, accountId != "local", !cardId.isEmpty, isCurrentAccount() else { return false }
        if activeAccountId != accountId {
            setAccount(accountId)
        }
        if signal != "skip" && signal != "dismiss" && signal != "vote_down" {
            recordEngaged(cardId: cardId)
        } else if signal == "skip" && engagedCards.contains(cardId) {
            return false
        }

        let dedupeKey = "\(cardId):\(signal)"
        guard !sentSignals.contains(dedupeKey) else { return false }
        sentSignals.insert(dedupeKey)
        sentOrder.append(dedupeKey)
        while sentOrder.count > Self.maxSentSignals {
            let oldest = sentOrder.removeFirst()
            sentSignals.remove(oldest)
        }

        let event = FeedFeedbackEvent(cardId: cardId, signal: signal, passed: signal == "skip" ? true : nil)
        pendingQueue.append(QueuedSignal(event: event, vaultId: vaultId))
        lastApi = api
        lastIsCurrentAccount = isCurrentAccount

        if pendingQueue.count >= Self.flushBatchSize && inflightFlushTask == nil {
            flushTimerTask?.cancel()
            flushTimerTask = nil
            flushNow()
        } else if flushTimerTask == nil {
            let gen = accountGeneration
            flushTimerTask = Task { @MainActor [weak self] in
                try? await Task.sleep(for: .milliseconds(Self.flushDelayMs))
                guard let self, !Task.isCancelled, self.accountGeneration == gen else { return }
                self.flushTimerTask = nil
                self.flushNow()
            }
        }
        return true
    }

    /// These posts were ranked anew, so scrolling past one counts once more.
    func startPassRound(_ cardIds: [String]) {
        let skips = Set(cardIds.map { "\($0):skip" })
        sentSignals.subtract(skips)
        sentOrder.removeAll(where: skips.contains)
    }

    /// Sends what's waiting, for the ranking asked for next to count it. Gives up after two seconds.
    func settle() async {
        let deadline = ContinuousClock.now + .seconds(2)
        while inflightFlushTask != nil || !pendingQueue.isEmpty, ContinuousClock.now < deadline, !Task.isCancelled {
            flushNow()
            try? await Task.sleep(for: .milliseconds(50))
        }
    }

    func flushNow() {
        flushTimerTask?.cancel()
        flushTimerTask = nil
        guard !pendingQueue.isEmpty, inflightFlushTask == nil, let api = lastApi else { return }
        let accId = activeAccountId
        let gen = accountGeneration
        let checkAccount = lastIsCurrentAccount
        guard !accId.isEmpty, accId != "local", checkAccount?() ?? true else { return }

        inflightFlushTask = Task { @MainActor [weak self] in
            defer {
                if let self, self.accountGeneration == gen {
                    self.inflightFlushTask = nil
                }
            }
            while let self, !Task.isCancelled, self.accountGeneration == gen, !self.pendingQueue.isEmpty {
                guard checkAccount?() ?? true else {
                    self.pendingQueue.removeAll()
                    return
                }
                let takeCount = min(Self.maxBatchPerRequest, self.pendingQueue.count)
                let batch = self.pendingQueue.prefix(takeCount).map(\.event)
                self.pendingQueue.removeFirst(takeCount)
                do {
                    let res = try await api.sendFeedFeedbackBatch(events: batch)
                    guard !Task.isCancelled, self.accountGeneration == gen, checkAccount?() ?? true else { return }
                    FeedInteractionsStore.shared.updateProfile(accountId: accId, profile: res.profile)
                    FeedDigestCacheStore.shared.patchProfile(accountId: accId, profile: res.profile)
                } catch {
                    // Drop batch on transient error rather than infinitely retrying stale implicit signals.
                    return
                }
            }
        }
    }
}

// MARK: - On-Demand AI Briefing & Ask My Feed Sheet (`FeedNewsroom.tsx`)

enum FeedBriefingWindowOption: String, CaseIterable, Identifiable {
    case hours24 = "24h"
    case days7 = "7d"
    case days30 = "30d"

    var id: String { rawValue }
    var label: String {
        switch self {
        case .hours24: "Last 24h"
        case .days7: "Last 7 days"
        case .days30: "Overall (30d)"
        }
    }
}

struct FeedNewsroomBriefingSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss

    let vaultId: String?
    var onOpenCard: (String) -> Void
    var onSelectTopic: ((String) -> Void)?

    @State private var windowOption: FeedBriefingWindowOption
    @State private var selectedLabel: String?
    @State private var briefing: FeedBriefing?
    @State private var briefingLoading = false
    @State private var briefingError: String?
    @State private var usage: FeedAiUsage?
    @State private var briefingSeq = 0

    @State private var askQuestion = ""
    @State private var askResult: FeedAskResponse?
    @State private var askLoading = false
    @State private var askError: String?
    @State private var askSeq = 0

    init(
        vaultId: String?, window: FeedBriefingWindowOption = .days7,
        onOpenCard: @escaping (String) -> Void, onSelectTopic: ((String) -> Void)? = nil
    ) {
        self.vaultId = vaultId
        self.onOpenCard = onOpenCard
        self.onSelectTopic = onSelectTopic
        _windowOption = State(initialValue: window)
    }

    private var vault: Vault? { vaultId.flatMap { model.vault($0) } }

    private var cloudAiAllowed: Bool {
        guard !model.viewOnly else { return false }
        if let vaultId {
            guard let v = model.vault(vaultId) else { return false }
            guard !model.repo.keyring.isEncrypted(vaultId) && model.repo.keyring.key(vaultId) == nil else { return false }
            return FeedDigestCacheEngine.isVaultEligible(v, lockedVaults: model.lockedVaults)
        }
        return model.vaults.contains { v in
            !model.repo.keyring.isEncrypted(v.id)
                && model.repo.keyring.key(v.id) == nil
                && FeedDigestCacheEngine.isVaultEligible(v, lockedVaults: model.lockedVaults)
        }
    }

    /// The PIN, hidden and other people's feeds a briefing over all feeds may be about.
    private var privateSpaces: [String] { vaultId == nil ? model.unlockedPrivateFeeds : [] }

    /// Which feeds are open, and which of those have no PIN: what's shown is asked for again when either changes.
    private var feedsKey: String {
        guard vaultId == nil else { return "" }
        return model.vaults.filter { $0.isFeedSpace && !model.lockedVaults.contains($0.id) }
            .map { "\($0.id)\($0.allowsFeedAi ? 1 : 0)\($0.isOpenToFeedAi ? 1 : 0)" }.joined(separator: ",")
    }

    private var spaceSummaryLang: String {
        FeedDigest.canonicalFeedLang(vault?.chat?.feed?.summaryLang)
    }

    private var spacePlatforms: [String] {
        guard let vaultId else { return [] }
        var set = Set<String>()
        if !(vault?.chat?.feed?.dcardBoards ?? []).isEmpty { set.insert("dcard") }
        for card in model.index.live where card.vaultId == vaultId && !card.deleted && !card.archived && !card.template {
            if let p = card.feed?.platform, !p.isEmpty { set.insert(p.lowercased()) }
        }
        return Array(set)
    }

    private var effectiveLang: String {
        let profileLang = FeedAutoSummarizeStore.shared.prefs(for: model.accountId)?.lang
            ?? FeedInteractionsStore.shared.cachedProfile(accountId: model.accountId)?.lang
        return FeedDigest.resolveFeedSpaceDefaultLang(
            spaceSummaryLang: spaceSummaryLang,
            profileLang: profileLang,
            browserLang: TranslationCore.deviceLanguage(),
            platforms: spacePlatforms
        )
    }

    var body: some View {
        NavigationStack {
            Group {
                if !cloudAiAllowed {
                    ContentUnavailableView(
                        "AI Briefing unavailable",
                        systemImage: "lock.shield",
                        description: Text("AI Briefing and Ask My Feed need an unlocked space that isn't end-to-end encrypted, with Cloud translation on.")
                    )
                } else {
                    ScrollView {
                        VStack(alignment: .leading, spacing: 16) {
                            controlsBar
                            briefingSection
                            Divider()
                            askSection
                        }
                        .padding(16)
                    }
                    .background(Theme.bg)
                }
            }
            .navigationTitle(vault.map { "\($0.name) · Briefing" } ?? "Feed Briefing")
            #if os(iOS)
            .navigationBarTitleDisplayMode(.inline)
            #endif
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Done") { dismiss() }
                }
            }
        }
        #if os(macOS)
        .frame(minWidth: 520, idealWidth: 620, minHeight: 520, idealHeight: 680)
        #endif
        .task(id: "\(model.accountId):\(vaultId ?? "all"):\(windowOption.rawValue):\(selectedLabel ?? ""):\(effectiveLang):\(cloudAiAllowed):\(model.lockEpoch):\(feedsKey)") {
            briefingSeq &+= 1
            askSeq &+= 1
            briefing = nil
            briefingError = nil
            briefingLoading = false
            usage = nil
            askResult = nil
            askError = nil
            askLoading = false
            guard cloudAiAllowed else { return }
            await loadBriefing(force: false)
        }
        .onChange(of: model.lockEpoch) { _, _ in
            // The topic picked may be from the space that was locked.
            if vaultId == nil { selectedLabel = nil }
            if !cloudAiAllowed {
                briefingSeq &+= 1
                askSeq &+= 1
                briefing = nil
                briefingError = nil
                usage = nil
                askResult = nil
                askError = nil
            }
        }
    }

    @ViewBuilder
    private var controlsBar: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                ForEach(FeedBriefingWindowOption.allCases) { opt in
                    let active = windowOption == opt
                    Button(opt.label) {
                        windowOption = opt
                    }
                    .font(.caption.weight(active ? .semibold : .regular))
                    .padding(.horizontal, 10)
                    .padding(.vertical, 5)
                    .background(active ? Theme.accentSoft : Theme.sunken, in: Capsule())
                    .foregroundStyle(active ? Theme.accent : Theme.muted)
                    .buttonStyle(.plain)
                }
                Spacer(minLength: 4)
                Button {
                    Task { await loadBriefing(force: true) }
                } label: {
                    // "Refreshing…" broke onto two lines on an iPhone; "Generating briefing…" shows below meanwhile.
                    Label("Refresh", systemImage: "arrow.clockwise")
                        .font(.caption.weight(.medium))
                        .lineLimit(1)
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
                .disabled(briefingLoading)
            }

            HStack(spacing: 8) {
                if let selectedLabel {
                    Button {
                        self.selectedLabel = nil
                    } label: {
                        Label("Topic: #\(selectedLabel)", systemImage: "xmark.circle.fill")
                            .font(.caption.weight(.medium))
                            .padding(.horizontal, 9)
                            .padding(.vertical, 3)
                            .background(Theme.accentSoft, in: Capsule())
                            .foregroundStyle(Theme.accent)
                    }
                    .buttonStyle(.plain)
                }
                if let usage {
                    Text("AI today: \(usage.used)/\(usage.limit)")
                        .font(.caption2.monospacedDigit())
                        .foregroundStyle(Theme.muted)
                }
                Spacer()
            }
        }
    }

    @ViewBuilder
    private var briefingSection: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 6) {
                Label("AI trend briefing", systemImage: "sparkles")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(Theme.accent)
                Spacer()
                if let b = briefing {
                    if b.cached == true {
                        Text("Cached")
                            .font(.caption2.weight(.semibold))
                            .foregroundStyle(Theme.muted)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(Theme.sunken, in: Capsule())
                    }
                    if b.cardCount > 0 {
                        Text("\(b.cardCount) posts")
                            .font(.caption2.monospacedDigit())
                            .foregroundStyle(Theme.muted)
                    }
                }
            }

            if briefingLoading && briefing == nil {
                HStack(spacing: 8) {
                    ProgressView().controlSize(.small)
                    Text("Generating briefing…")
                        .font(.callout)
                        .foregroundStyle(Theme.muted)
                }
                .padding(.vertical, 10)
            } else if let briefingError, briefing == nil {
                VStack(alignment: .leading, spacing: 6) {
                    Text(briefingError)
                        .font(.callout)
                        .foregroundStyle(Theme.alert)
                    Button("Retry") { Task { await loadBriefing(force: false) } }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                }
            } else if let b = briefing {
                VStack(alignment: .leading, spacing: 10) {
                    if !b.headline.isEmpty {
                        Text(b.headline)
                            .font(.headline)
                            .foregroundStyle(Theme.text)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    if !b.summary.isEmpty {
                        Text(b.summary)
                            .font(.callout)
                            .foregroundStyle(Theme.text.opacity(0.9))
                            .lineSpacing(3)
                            .textSelection(.enabled)
                            .fixedSize(horizontal: false, vertical: true)
                    }

                    if !b.highlights.isEmpty {
                        VStack(alignment: .leading, spacing: 8) {
                            ForEach(b.highlights) { item in
                                VStack(alignment: .leading, spacing: 6) {
                                    Text(item.title)
                                        .font(.subheadline.weight(.semibold))
                                        .foregroundStyle(Theme.text)
                                        .fixedSize(horizontal: false, vertical: true)
                                    if !item.summary.isEmpty {
                                        Text(item.summary)
                                            .font(.callout)
                                            .foregroundStyle(Theme.text.opacity(0.88))
                                            .lineSpacing(2)
                                            .fixedSize(horizontal: false, vertical: true)
                                    }
                                    if !item.labels.isEmpty {
                                        FlowLayout(spacing: 5, fits: true) {
                                            ForEach(item.labels, id: \.self) { lbl in
                                                Button {
                                                    if let onSelectTopic {
                                                        onSelectTopic(lbl)
                                                        dismiss()
                                                    } else {
                                                        selectedLabel = lbl
                                                    }
                                                } label: {
                                                    Text("#\(lbl)")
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
                                    let citedCards = item.cardIds.compactMap { cid in
                                        visibleCitationCard(cid)
                                    }
                                    if !citedCards.isEmpty {
                                        FlowLayout(spacing: 5, fits: true) {
                                            ForEach(citedCards, id: \.id) { c in
                                                citationChip(card: c, note: nil)
                                            }
                                        }
                                    }
                                }
                                .padding(10)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .background(Theme.sunken.opacity(0.75), in: RoundedRectangle(cornerRadius: 9, style: .continuous))
                            }
                        }
                    }

                    if !b.contrarian.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        VStack(alignment: .leading, spacing: 4) {
                            Label("Counterpoint", systemImage: "arrow.triangle.branch")
                                .font(.caption.weight(.semibold))
                                .foregroundStyle(Theme.muted)
                            Text(b.contrarian)
                                .font(.callout)
                                .foregroundStyle(Theme.text.opacity(0.9))
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        .padding(10)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(Theme.surface, in: RoundedRectangle(cornerRadius: 9, style: .continuous))
                        .overlay(RoundedRectangle(cornerRadius: 9, style: .continuous).strokeBorder(Theme.line, lineWidth: 1))
                    }

                    if let briefingError {
                        Text(briefingError)
                            .font(.caption)
                            .foregroundStyle(Theme.alert)
                    }
                }
            }
        }
        .padding(12)
        .background(Theme.surface, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(Theme.line, lineWidth: 1))
    }

    @ViewBuilder
    private var askSection: some View {
        VStack(alignment: .leading, spacing: 10) {
            Label("Ask My Feed", systemImage: "text.bubble")
                .font(.subheadline.weight(.semibold))
                .foregroundStyle(Theme.text)
            Text("Ask a question across recent posts in \(windowOption.label.lowercased()).")
                .font(.caption)
                .foregroundStyle(Theme.muted)

            HStack(spacing: 8) {
                TextField("e.g. What are people saying about…", text: $askQuestion)
                    .textFieldStyle(.roundedBorder)
                    .onSubmit {
                        if askQuestion.trimmingCharacters(in: .whitespacesAndNewlines).count >= 2 && !askLoading {
                            Task { await submitAsk() }
                        }
                    }
                Button(askLoading ? "Thinking…" : "Ask") {
                    Task { await submitAsk() }
                }
                .prominentOnAccent()
                .controlSize(.small)
                .disabled(askLoading || askQuestion.trimmingCharacters(in: .whitespacesAndNewlines).count < 2)
            }

            if let askError {
                Text(askError)
                    .font(.caption)
                    .foregroundStyle(Theme.alert)
            }

            if let res = askResult {
                VStack(alignment: .leading, spacing: 8) {
                    Text(res.answer)
                        .font(.callout)
                        .foregroundStyle(Theme.text)
                        .lineSpacing(3)
                        .textSelection(.enabled)
                        .fixedSize(horizontal: false, vertical: true)

                    if !res.citations.isEmpty {
                        FlowLayout(spacing: 6, fits: true) {
                            ForEach(res.citations) { citation in
                                if let c = visibleCitationCard(citation.cardId) {
                                    citationChip(card: c, note: citation.note)
                                }
                            }
                        }
                    }
                }
                .padding(10)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Theme.sunken.opacity(0.75), in: RoundedRectangle(cornerRadius: 9, style: .continuous))
            }
        }
        .padding(12)
        .background(Theme.surface, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(Theme.line, lineWidth: 1))
    }

    private func visibleCitationCard(_ cardId: String) -> Card? {
        guard model.index.lockedCards[cardId] == nil,
              let c = model.card(cardId),
              !c.deleted, !c.archived, !c.viewOnce,
              let v = model.vault(c.vaultId),
              !c.isExpired(chat: v.chat),
              !FeedDigest.isFeedCardSensitive(c.feed, settings: v.chat?.feed),
              !model.repo.keyring.isEncrypted(v.id),
              model.repo.keyring.key(v.id) == nil,
              FeedDigestCacheEngine.isVaultEligible(v, lockedVaults: model.lockedVaults) else {
            return nil
        }
        if let vaultId, c.vaultId != vaultId { return nil }
        return c
    }

    @ViewBuilder
    private func citationChip(card: Card, note: String?) -> some View {
        let baseTitle = card.title.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty
            ?? card.feed?.author?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty
            ?? "Source"
        let snippet = note?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty
        let labelText: String = {
            let shortTitle = String(baseTitle.prefix(32))
            if let snippet {
                return "\(shortTitle) — \(String(snippet.prefix(44)))"
            }
            return shortTitle
        }()
        Button {
            dismiss()
            onOpenCard(card.id)
        } label: {
            Label(labelText, systemImage: "doc.text")
                .font(.caption2.weight(.medium))
                .lineLimit(1)
                .foregroundStyle(Theme.accent)
                .padding(.horizontal, 8)
                .padding(.vertical, 4)
                .background(Theme.surface, in: Capsule())
                .overlay(Capsule().strokeBorder(Theme.accent.opacity(0.35), lineWidth: 1))
        }
        .buttonStyle(.plain)
    }

    @MainActor
    private func loadBriefing(force: Bool) async {
        guard cloudAiAllowed else { return }
        let expectedAcc = model.accountId
        let expectedVault = vaultId
        let expectedWindow = windowOption.rawValue
        let expectedLabel = selectedLabel
        let lang = effectiveLang
        // Reuse pre-generated Morning Briefing from GET /api/feeds/digest when opening global 24h view,
        // verifying language, 24h freshness, and that all cited cards remain privacy-eligible & visible.
        if !force,
           expectedVault == nil,
           windowOption == .hours24,
           expectedLabel == nil,
           // It never has a PIN or hidden feed's posts, so it isn't the last 24 hours' while one is unlocked.
           !model.vaults.contains(where: { $0.isFeedSpace && !$0.isOpenToFeedAi && FeedDigestCacheEngine.isVaultEligible($0, lockedVaults: model.lockedVaults) }),
           let cachedMorning = FeedDigestCacheStore.shared.entry(accountId: expectedAcc, vaultId: nil)?.latestMorningBriefing,
           TranslationCore.sameLanguageCode(cachedMorning.lang, lang),
           Repository.milliseconds() - cachedMorning.generatedAt <= 86_400_000,
           cachedMorning.highlights.flatMap(\.cardIds).allSatisfy({ visibleCitationCard($0) != nil }) {
            briefing = cachedMorning
            briefingError = nil
            return
        }
        briefingSeq &+= 1
        let seq = briefingSeq
        briefingLoading = true
        briefingError = nil
        defer {
            if seq == briefingSeq && model.accountId == expectedAcc {
                briefingLoading = false
            }
        }
        do {
            let res = try await model.api.fetchFeedBriefing(
                windowKey: expectedWindow,
                label: expectedLabel,
                vaultId: expectedVault,
                privateSpaces: privateSpaces,
                lang: lang,
                force: force
            )
            guard !Task.isCancelled,
                  seq == briefingSeq,
                  model.accountId == expectedAcc,
                  vaultId == expectedVault,
                  windowOption.rawValue == expectedWindow,
                  selectedLabel == expectedLabel,
                  cloudAiAllowed else { return }
            briefing = res.briefing
            usage = res.usage
        } catch {
            guard !Task.isCancelled,
                  seq == briefingSeq,
                  model.accountId == expectedAcc,
                  vaultId == expectedVault,
                  windowOption.rawValue == expectedWindow,
                  selectedLabel == expectedLabel,
                  cloudAiAllowed else { return }
            briefingError = PttFeeds.friendlyError(error, fallback: "Could not load AI briefing.")
        }
    }

    @MainActor
    private func submitAsk() async {
        let q = askQuestion.trimmingCharacters(in: .whitespacesAndNewlines)
        guard cloudAiAllowed, q.count >= 2, !askLoading else { return }
        let expectedAcc = model.accountId
        let expectedVault = vaultId
        let expectedWindow = windowOption.rawValue
        let expectedLabel = selectedLabel
        let lang = effectiveLang
        askSeq &+= 1
        let seq = askSeq
        askLoading = true
        askError = nil
        defer {
            if seq == askSeq && model.accountId == expectedAcc {
                askLoading = false
            }
        }
        do {
            let res = try await model.api.askMyFeed(
                question: q,
                windowKey: expectedWindow,
                label: expectedLabel,
                vaultId: expectedVault,
                privateSpaces: privateSpaces,
                lang: lang
            )
            guard !Task.isCancelled,
                  seq == askSeq,
                  model.accountId == expectedAcc,
                  vaultId == expectedVault,
                  windowOption.rawValue == expectedWindow,
                  selectedLabel == expectedLabel,
                  cloudAiAllowed else { return }
            askResult = res
            usage = res.usage
        } catch {
            guard !Task.isCancelled,
                  seq == askSeq,
                  model.accountId == expectedAcc,
                  vaultId == expectedVault,
                  windowOption.rawValue == expectedWindow,
                  selectedLabel == expectedLabel,
                  cloudAiAllowed else { return }
            askError = PttFeeds.friendlyError(error, fallback: "Could not answer question.")
        }
    }
}

// MARK: - Feed Fetch Logs Section (`GET/DELETE /vaults/:vaultId/feeds/logs`)

struct FeedFetchLogsSection: View {
    @Environment(AppModel.self) private var model
    let vaultId: String

    private enum LogKindFilter: String, CaseIterable, Identifiable {
        case all = "All"
        case board = "Boards"
        case post = "Posts"
        case comments = "Comments"

        var id: String { rawValue }
        var matchKind: String? {
            switch self {
            case .all: nil
            case .board: "board"
            case .post: "post"
            case .comments: "comments"
            }
        }
    }

    @State private var logs: [FeedFetchLogItem] = []
    @State private var loading = false
    @State private var clearing = false
    @State private var errorMessage: String?
    @State private var filter: LogKindFilter = .all
    @State private var loadSeq = 0

    private var vault: Vault? { model.vault(vaultId) }
    private var allowed: Bool {
        guard !model.viewOnly, let v = vault else { return false }
        guard !model.repo.keyring.isEncrypted(v.id) && model.repo.keyring.key(v.id) == nil else { return false }
        return v.isAdmin && !v.isEncrypted && !v.isWithheld && !model.lockedVaults.contains(v.id)
    }

    private var filteredLogs: [FeedFetchLogItem] {
        guard let kind = filter.matchKind else { return logs }
        return logs.filter { $0.kind.lowercased() == kind }
    }

    var body: some View {
        if allowed {
            Section {
                VStack(alignment: .leading, spacing: 8) {
                    HStack(spacing: 6) {
                        ForEach(LogKindFilter.allCases) { tab in
                            let active = filter == tab
                            Button(tab.rawValue) { filter = tab }
                                .font(.caption.weight(active ? .semibold : .regular))
                                .padding(.horizontal, 8)
                                .padding(.vertical, 3)
                                .background(active ? Theme.accentSoft : Theme.sunken, in: Capsule())
                                .foregroundStyle(active ? Theme.accent : Theme.muted)
                                .buttonStyle(.plain)
                        }
                        Spacer(minLength: 4)
                        Button {
                            Task { await loadLogs() }
                        } label: {
                            Image(systemName: "arrow.clockwise")
                                .font(.caption)
                        }
                        .buttonStyle(.borderless)
                        .disabled(loading || clearing)
                        .accessibilityLabel("Refresh fetch logs")

                        if !logs.isEmpty {
                            Button(clearing ? "Clearing…" : "Clear", role: .destructive) {
                                Task { await clearLogs() }
                            }
                            .font(.caption)
                            .buttonStyle(.borderless)
                            .disabled(loading || clearing)
                        }
                    }

                    if loading && logs.isEmpty {
                        HStack(spacing: 6) {
                            ProgressView().controlSize(.small)
                            Text("Loading fetch history…").font(.caption).foregroundStyle(Theme.muted)
                        }
                    } else if let errorMessage {
                        Text(errorMessage).font(.caption).foregroundStyle(Theme.alert)
                    } else if filteredLogs.isEmpty {
                        Text("No fetch activity recorded yet. Sync a board, refetch a post, or browse Dcard to see recent fetches here.")
                            .font(.caption)
                            .foregroundStyle(Theme.muted)
                    } else {
                        LazyVStack(alignment: .leading, spacing: 6) {
                            ForEach(Array(filteredLogs.prefix(40))) { item in
                                logRow(item)
                            }
                        }
                    }
                }
                .padding(.vertical, 2)
            } header: {
                Text("Fetch log")
            }
            .task(id: "\(model.accountId):\(vaultId):\(allowed)") {
                loadSeq &+= 1
                logs = []
                errorMessage = nil
                loading = false
                clearing = false
                guard allowed else { return }
                await loadLogs()
            }
        }
    }

    @ViewBuilder
    private func logRow(_ item: FeedFetchLogItem) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            HStack(spacing: 6) {
                Text(kindLabel(item.kind))
                    .font(.caption2.weight(.semibold))
                    .foregroundStyle(Theme.muted)
                    .padding(.horizontal, 5)
                    .padding(.vertical, 1)
                    .background(Theme.sunken, in: RoundedRectangle(cornerRadius: 4, style: .continuous))
                Text(item.target.isEmpty ? item.platform.uppercased() : item.target)
                    .font(.caption.weight(.medium))
                    .foregroundStyle(Theme.text)
                    .lineLimit(1)
                Spacer(minLength: 4)
                statusPill(item.status)
            }
            HStack(spacing: 6) {
                Text(sourceLabel(item.source))
                    .font(.caption2)
                    .foregroundStyle(Theme.muted)
                let summaryParts = countSummary(item)
                if !summaryParts.isEmpty {
                    Text("·").font(.caption2).foregroundStyle(Theme.muted).accessibilityHidden(true)
                    Text(summaryParts)
                        .font(.caption2.monospacedDigit())
                        .foregroundStyle(Theme.muted)
                }
                Spacer(minLength: 4)
                Text(Self.formatTimestamp(item.at))
                    .font(.caption2.monospacedDigit())
                    .foregroundStyle(Theme.muted)
            }
            if let msg = item.message?.trimmingCharacters(in: .whitespacesAndNewlines), !msg.isEmpty {
                Text(msg)
                    .font(.caption2)
                    .foregroundStyle(item.status == "error" ? Theme.alert : Theme.muted)
                    .lineLimit(2)
            }
        }
        .padding(.vertical, 4)
    }

    private func kindLabel(_ raw: String) -> String {
        switch raw.lowercased() {
        case "board": "Board"
        case "post": "Post"
        case "comments": "Comments"
        case "topic": "Topic"
        default: raw.capitalized
        }
    }

    private func sourceLabel(_ raw: String) -> String {
        switch raw {
        case "passive": "Passive"
        case "passive-only": "Passive only"
        case "spa-passive", "spa-click": "SPA click"
        case "board-sync": "Board sync"
        case "auto": "Auto"
        case "api": "Extension"
        case "dom": "DOM"
        case "push": "Bridge"
        case "refetch": "Refetch"
        case "server", "": "Server"
        default: raw
        }
    }

    private func countSummary(_ item: FeedFetchLogItem) -> String {
        var parts: [String] = []
        if let imp = item.imported, imp > 0 { parts.append("+\(imp) new") }
        if let upd = item.updated, upd > 0 { parts.append("\(upd) updated") }
        if parts.isEmpty, let cnt = item.count, cnt > 0 {
            let unit = item.kind.lowercased() == "comments" ? (cnt == 1 ? "comment" : "comments") : (cnt == 1 ? "item" : "items")
            parts.append("\(cnt) \(unit)")
        }
        return parts.joined(separator: ", ")
    }

    @ViewBuilder
    private func statusPill(_ status: String) -> some View {
        let lower = status.lowercased()
        let (label, color): (String, Color) = switch lower {
        case "ok": ("OK", Theme.accent)
        case "rate_limited": ("Rate limited", .orange)
        case "verify": ("Verify", .orange)
        case "error": ("Error", Theme.alert)
        default: (status.capitalized, Theme.muted)
        }
        Text(label)
            .font(.system(size: 10, weight: .semibold))
            .foregroundStyle(color)
            .padding(.horizontal, 6)
            .padding(.vertical, 1)
            .background(color.opacity(0.14), in: Capsule())
    }

    private static func formatTimestamp(_ ms: Int64) -> String {
        let date = Date(timeIntervalSince1970: Double(ms) / 1000.0)
        return date.formatted(.dateTime.month(.abbreviated).day().hour().minute().second())
    }

    @MainActor
    private func loadLogs() async {
        guard allowed else { return }
        let expectedAccount = model.accountId
        let targetVaultId = vaultId
        loadSeq &+= 1
        let seq = loadSeq
        loading = true
        errorMessage = nil
        defer {
            if seq == loadSeq && model.accountId == expectedAccount && vaultId == targetVaultId {
                loading = false
            }
        }
        do {
            let fetched = try await model.api.listSpaceFeedLogs(vaultId: targetVaultId, limit: 80)
            guard !Task.isCancelled, seq == loadSeq, model.accountId == expectedAccount, vaultId == targetVaultId, allowed else { return }
            logs = fetched
        } catch {
            guard !Task.isCancelled, seq == loadSeq, model.accountId == expectedAccount, vaultId == targetVaultId else { return }
            errorMessage = PttFeeds.friendlyError(error, fallback: "Could not load fetch logs.")
        }
    }

    @MainActor
    private func clearLogs() async {
        guard allowed, !clearing else { return }
        let expectedAccount = model.accountId
        let targetVaultId = vaultId
        clearing = true
        defer {
            if model.accountId == expectedAccount && vaultId == targetVaultId {
                clearing = false
            }
        }
        do {
            try await model.api.clearSpaceFeedLogs(vaultId: targetVaultId)
            guard !Task.isCancelled, model.accountId == expectedAccount, vaultId == targetVaultId else { return }
            logs = []
            model.say("Fetch log cleared")
        } catch {
            guard !Task.isCancelled, model.accountId == expectedAccount, vaultId == targetVaultId else { return }
            model.say(PttFeeds.friendlyError(error, fallback: "Could not clear fetch log."))
        }
    }
}
