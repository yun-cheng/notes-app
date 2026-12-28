import NotesKit
import SwiftUI

/// The journal: every note and todo as compact bubbles like a chat, under day badges, with a box to write the next one,
/// as the web app's `journal.tsx`. A filter row narrows it; the sidebar narrows it to a tag or a vault.
struct JournalView: View {
    @Environment(AppModel.self) private var model
    @Environment(WindowState.self) private var window
    #if os(iOS)
    @Environment(\.horizontalSizeClass) private var sizeClass
    @Environment(\.phoneHeader) private var phoneHeader
    #endif
    @State var filter: StreamFilter
    @State private var searching = false
    @State private var query = ""
    @State private var shown = JournalView.pageSize
    /// Opened at its end: from then on, a button for more entries coming into view draws them by itself, as the web's.
    @State private var settled = false
    @State private var picked: Set<String> = []
    @State private var pickDates = false
    /// The date picker opened from a day's badge, at that day.
    @State private var datesFrom: String?
    /// The entry the keyboard is on: ↑ ↓ move, Space picks, Enter opens.
    @State private var focusedEntry: String?
    @State private var showNotify = false
    @State private var showRoomInfo = false
    @State private var showRoomSettings = false
    @State private var pendingRoomInfoAction: RoomInfoAction?
    private enum RoomInfoAction { case notify, settings }
    @State private var pinnedIndex = 0
    @State private var showAllPinned = false
    @State private var feedViewMode: FeedNewsroomMode = .forYou
    @State private var feedStories = FeedStoryList()
    @State private var openStoryIds: Set<String> = []
    @State private var feedReadFilter: FeedReadFilter = resolveSpaceChromeVisibility().defaultFeedReadFilter
    @State private var feedSortMode: FeedStreamSortMode = .newest
    @State private var feedReadSort: FeedReadSort = .time
    @State private var feedTimeRange: FeedTimeRange = .all
    @State private var feedSourceFilter: String?
    @State private var feedCategoryFilter: String?
    @State private var feedTopicFilter: String?
    @State private var feedLabelFilter: String?
    @State private var feedGenderFilter: FeedGenderFilter = .all
    @State private var feedPinnedOnly = false
    @State private var feedSavedOnly = false
    @State private var feedShowSensitive = false
    @State private var feedModeVaultId: String?
    @State private var expandedAiCardIds: Set<String> = []
    @State private var enrichingDetailCardIds: Set<String> = []
    @State private var feedBriefingTarget: FeedBriefingTarget?
    @State private var feedCardVisibleSince: [String: Int64] = [:]
    @State private var refreshingFeed = false
    @State private var syncingFeeds = false
    @State private var feedRefreshTask: Task<Void, Never>?
    @State private var feedSyncTask: Task<Void, Never>?
    @State private var feedRefreshToken = UUID()
    @State private var feedSyncToken = UUID()
    /// The posts already read when the feed was opened, refreshed, or its Unread picked again: those Unread leaves out,
    /// so one read since stays where it is. Nil until then.
    @State private var feedReadBefore: Set<String>?
    @State private var feedRefreshes = 0

    private struct FeedBriefingTarget: Identifiable {
        /// Nil for all feeds.
        let vaultId: String?
        /// The last 24 hours', which the morning briefing is of.
        var morning = false
        var id: String { vaultId ?? "all" }
    }

    @FocusState private var streamFocused: Bool
    /// Where each entry is, for picking with a box and for the keys' "the entry in the middle" (`BoxPick`).
    @State private var places = StreamPlaces()
    /// The box being dragged from empty space, and whether this drag started somewhere a box can't.
    @State private var box: PickBox?
    @State private var boxRefused = false
    /// The pointer as the box was last dragged, in the scroll view's own space, to follow scrolling under it.
    @State private var boxPointer: CGPoint?
    /// Non-observable scroll-frame geometry & resize bookkeeping so 60–120Hz scroll frames don't re-evaluate `body`.
    @State private var scrollState = JournalScrollState()
    /// Clicks that end a box drag don't also pick or stop picking.
    @State private var quietUntil = Date.distantPast
    /// Well away from the end the journal opens at, where the button back to it shows.
    @State private var awayFromEnd = false
    /// Bottom-pin tracking state (non-observable box so scroll frames don't re-evaluate body).
    @State private var pin = BottomPinState()
    /// Where the page is, for the rail beside it: its own object, so the stream isn't drawn again as it scrolls.
    @State private var railPlace = RailPlace()
    /// Briefly rings an entry scrolled to from a quoted reply.
    @State private var highlightedEntry: String?
    @State private var earlierScrollTask: Task<Void, Never>?
    /// A scroll put off until the rows just changed are laid out, dropped when the filter changes or the view goes.
    @State private var deferredScrollTask: Task<Void, Never>?
    /// Snapshot of the unread divider on entering an unfiltered written-order chat space, before `markVaultSeen` runs.
    @State private var unreadSnapshot: (key: String, visit: Int, divider: VaultSeen.UnreadDivider?)?
    @State private var unreadDismissedVisit = 0
    /// What the space that's open marks as seen.
    @State private var visit = SpaceVisit()
    /// The space reads were last reported for, to tell opening it from what arrives while it's open.
    @State private var reportedSpace = ""

    static let pageSize = 150
    private static let holdUntilCancelled: Duration = .seconds(86_400 * 365)
    private static let unreadDividerID = "unread-divider"
    private static let bottomPinTolerance: CGFloat = 44
    private static let minAutoPinGrowth: CGFloat = 4

    /**
     * Draws the entries before those drawn, keeping in place the one at the top: the list would otherwise stay put
     * while they come in above, pushing what's being read down by a page.
     */
    private func showEarlier(_ proxy: ScrollViewProxy, keep: String?) {
        earlierScrollTask?.cancel()
        earlierScrollTask = nil
        railPlace.hold()
        shown += Self.pageSize
        if let keep {
            earlierScrollTask = Task {
                await Task.yield()
                guard !Task.isCancelled else { return }
                withAnimation(nil) { proxy.scrollTo(keep, anchor: .top) }
                // Re-anchor once newly prepended LazyVStack rows settle their heights.
                try? await Task.sleep(for: .milliseconds(50))
                guard !Task.isCancelled else { return }
                withAnimation(nil) { proxy.scrollTo(keep, anchor: .top) }
            }
        }
    }

    /// Scrolls to `id` once the rows just changed are laid out. A newer call drops one not yet done.
    /// Draws enough rows that the entry at `index` in `all` is laid out.
    private func drawThrough(_ index: Int, of all: [StreamItem]) {
        let need = chat ? all.count - index : index + 1
        if need > shown { shown = min(all.count, need + Self.pageSize / 2) }
    }

    private func scrollSoon(_ proxy: ScrollViewProxy, to id: String, anchor: UnitPoint) {
        deferredScrollTask?.cancel()
        deferredScrollTask = Task {
            await Task.yield()
            guard !Task.isCancelled else { return }
            withAnimation(nil) { proxy.scrollTo(id, anchor: anchor) }
        }
    }

    init(filter: StreamFilter) {
        _filter = State(initialValue: filter)
    }

    /// Open, unlocked, non-withheld Feed Spaces visible to `All Feeds`.
    private var openVisibleFeedVaults: [Vault] {
        model.vaults.filter { v in
            v.isFeedSpace && !v.isWithheld && !model.lockedVaults.contains(v.id)
        }
    }

    private func isSourceKeySensitiveInCurrentScope(_ key: String) -> Bool {
        if let settings = openReadableVault?.chat?.feed {
            return FeedDigest.isFeedSourceKeySensitive(key, settings: settings)
        }
        guard filter.feeds else { return false }
        return openVisibleFeedVaults.contains { FeedDigest.isFeedSourceKeySensitive(key, settings: $0.chat?.feed) }
    }

    private var isSelectedSourceSensitive: Bool {
        guard isFeedSpaceStream, let src = feedSourceFilter, !src.isEmpty else { return false }
        return isSourceKeySensitiveInCurrentScope(src)
    }

    private var effectiveFeedShowSensitive: Bool {
        feedShowSensitive || isSelectedSourceSensitive
    }

    private var baseFeedSpaceItems: [StreamItem] {
        guard isFeedSpaceStream else { return [] }
        let nowMs = Repository.milliseconds()
        let vaultById = Dictionary(model.vaults.map { ($0.id, $0) }, uniquingKeysWith: { _, b in b })
        // Global All Feeds aggregates all unlocked Feed Spaces regardless of the currently picked sidebar folder tab.
        let effectiveFilter = filter.feeds ? filter : window.scoped(filter, in: model)
        return Stream.items(model.index, effectiveFilter, today: model.today, sharedInto: model.sharedInto)
            .filter { item in
                guard let v = vaultById[item.card.vaultId], !v.isWithheld, !model.lockedVaults.contains(v.id) else {
                    return false
                }
                if filter.feeds && !v.isFeedSpace { return false }
                return !item.card.isExpired(chat: v.chat, now: nowMs)
            }
    }

    private func isCardSensitiveInCurrentSpace(_ card: Card) -> Bool {
        if FeedDigest.isFeedCardSensitive(card.feed, settings: openReadableVault?.chat?.feed) { return true }
        if card.vaultId != openReadableVault?.id,
           FeedDigest.isFeedCardSensitive(card.feed, settings: model.vault(card.vaultId)?.chat?.feed) {
            return true
        }
        return false
    }

    private func resolvedCardAi(for card: Card) -> FeedCardAi? {
        guard let cardVault = model.vault(card.vaultId),
              FeedDigestCacheEngine.isVaultEligible(cardVault, lockedVaults: model.lockedVaults) else {
            return nil
        }
        let accId = model.accountId
        let spaceSummaryLang = FeedDigest.canonicalFeedLang(cardVault.chat?.feed?.summaryLang)
        let profileLang = FeedAutoSummarizeStore.shared.prefs(for: accId)?.lang
        let cacheExpectedLang = FeedDigestCacheStore.cacheExpectedLang(
            accountId: accId,
            spaceSummaryLang: spaceSummaryLang,
            platforms: feedSpacePlatforms(for: cardVault)
        )
        let cachedScope = FeedDigestCacheStore.shared.entry(
            accountId: accId,
            vaultId: cardVault.id,
            expectedLang: cacheExpectedLang,
            expectedSpaceSummaryLang: spaceSummaryLang
        )
        let cardExpectedLang = FeedDigest.resolveFeedCardSummaryLang(
            spaceSummaryLang: cardVault.chat?.feed?.summaryLang,
            profileLang: profileLang,
            browserLang: TranslationCore.deviceLanguage(),
            platform: card.feed?.platform,
            title: card.title,
            text: Doc.plainText(card.content),
            url: card.feed?.url
        )
        return cachedScope?.enrichments[card.id]
            ?? FeedAutoSummarizeStore.shared.cachedCardAi(accountId: accId, cardId: card.id, expectedLang: cardExpectedLang)
    }

    /// What the feed is ranked by, kept as it was when opened or refreshed, so it doesn't reorder while it's read. All
    /// feeds go by the latest of theirs.
    private func feedRanking() -> (snapshot: FeedRankingSnapshot, ready: Bool, embeddings: [String: String]) {
        let account = model.accountId
        let vaults = openReadableVault.map { [$0] } ?? model.vaults.filter(\.isFeedSpace)
        let withAi = vaults.filter { FeedDigestCacheEngine.isVaultEligible($0, lockedVaults: model.lockedVaults) }
        let entries = withAi.compactMap { vault in
            let lang = FeedDigest.canonicalFeedLang(vault.chat?.feed?.summaryLang)
            return FeedDigestCacheStore.shared.entry(
                accountId: account, vaultId: vault.id,
                expectedLang: FeedDigestCacheStore.cacheExpectedLang(
                    accountId: account, spaceSummaryLang: lang, platforms: feedSpacePlatforms(for: vault)
                ),
                expectedSpaceSummaryLang: lang
            )
        }
        let ready = model.viewOnly || entries.count { $0.fetchedAt > 0 } == withAi.count
        guard let latest = entries.map(\.rankingSnapshot).max(by: { $0.nowMs < $1.nowMs }) else {
            let kept = FeedOrders.fallback(feedOrderKey) {
                FeedRankingSnapshot(
                    profile: FeedInteractionsStore.shared.cachedProfile(accountId: account) ?? FeedTasteProfile(),
                    votes: FeedInteractionsStore.shared.votesMap(accountId: account), nowMs: Repository.milliseconds()
                )
            }
            return (kept, ready, [:])
        }
        let votes = entries.reduce(into: [String: Int]()) { $0.merge($1.rankingSnapshot.votes) { a, _ in a } }
        return (
            FeedRankingSnapshot(profile: latest.profile, votes: votes, nowMs: latest.nowMs), ready,
            entries.reduce(into: [:]) { $0.merge($1.embeddings) { a, _ in a } }
        )
    }

    private var feedOrderKey: String { "\(model.accountId):\(openReadableVault?.id ?? "all")" }

    private struct FeedSourceOption: Identifiable {
        let key: String
        let label: String
        let sensitive: Bool
        var id: String { key }
    }

    private struct FeedTopicOption: Identifiable {
        let key: String
        let label: String
        let count: Int
        var id: String { key }
    }

    private struct FeedFilterMeta {
        let sourceOptions: [FeedSourceOption]
        let topicOptions: [FeedTopicOption]
        let hasDcard: Bool
        let hasPinned: Bool
        let hasSaved: Bool
        let sensitiveHiddenCount: Int
        let hasSensitiveBoards: Bool
    }

    private func computeFeedFilterMeta(from base: [StreamItem]) -> FeedFilterMeta {
        let settings = openReadableVault?.chat?.feed
        let savedMap = FeedInteractionsStore.shared.savedMap(accountId: model.accountId)
        var sourceSet = Set<String>()
        var topicCounts: [String: (label: String, count: Int)] = [:]
        var hasDcard = !(settings?.dcardBoards ?? []).isEmpty
        var hasPinned = false
        var hasSaved = false
        var sensitiveHiddenCount = 0
        for item in base {
            guard let feed = item.card.feed else { continue }
            if feed.isDcardPost { hasDcard = true }
            let key = FeedDigest.feedSourceKey(feed)
            if !key.isEmpty { sourceSet.insert(key) }
            let isSens = isCardSensitiveInCurrentSpace(item.card)
            if isSens { sensitiveHiddenCount += 1 }
            if !isSens || effectiveFeedShowSensitive {
                if item.card.pinnedAt != nil { hasPinned = true }
                if (savedMap[item.card.id] ?? 0) > 0 { hasSaved = true }
                var cardLabels: [String] = []
                if let ai = resolvedCardAi(for: item.card) {
                    cardLabels.append(contentsOf: ai.labels)
                }
                cardLabels.append(contentsOf: feed.dcardTopics)
                var seenOnCard = Set<String>()
                for rawLabel in cardLabels {
                    let trimmed = rawLabel.trimmingCharacters(in: .whitespacesAndNewlines)
                    let norm = FeedDigest.feedLabelKey(trimmed)
                    guard !trimmed.isEmpty, !norm.isEmpty, seenOnCard.insert(norm).inserted else { continue }
                    if let existing = topicCounts[norm] {
                        topicCounts[norm] = (existing.label, existing.count + 1)
                    } else {
                        topicCounts[norm] = (trimmed, 1)
                    }
                }
            }
        }
        if let selected = feedSourceFilter, !selected.isEmpty { sourceSet.insert(selected) }
        let options: [FeedSourceOption] = sourceSet.sorted().map { key in
            let label = FeedDigest.formatSourceKeyLabel(key)
            let sens = isSourceKeySensitiveInCurrentScope(key)
            return FeedSourceOption(key: key, label: label.isEmpty ? key : label, sensitive: sens)
        }
        var topicList: [FeedTopicOption] = topicCounts.map { entry in
            FeedTopicOption(key: entry.key, label: entry.value.label, count: entry.value.count)
        }
        topicList.sort { a, b in
            if a.count != b.count { return a.count > b.count }
            return a.label.localizedCaseInsensitiveCompare(b.label) == .orderedAscending
        }
        let topics = Array(topicList.prefix(24))
        let hasSensitiveBoards: Bool = {
            if let settings { return !(settings.sensitiveSources ?? []).isEmpty }
            guard filter.feeds else { return false }
            return openVisibleFeedVaults.contains { !($0.chat?.feed?.sensitiveSources ?? []).isEmpty }
        }()
        return FeedFilterMeta(
            sourceOptions: options,
            topicOptions: topics,
            hasDcard: hasDcard,
            hasPinned: hasPinned,
            hasSaved: hasSaved,
            sensitiveHiddenCount: sensitiveHiddenCount,
            hasSensitiveBoards: hasSensitiveBoards
        )
    }

    private var hasActiveFeedFilters: Bool {
        let defaultRead = chromeVisibility.defaultFeedReadFilter
        let hideSensitiveToggle = isSelectedSourceSensitive
        return feedSourceFilter != nil
            || feedCategoryFilter != nil
            || feedTopicFilter != nil
            || feedLabelFilter != nil
            || feedGenderFilter != .all
            || feedReadFilter != defaultRead
            || feedTimeRange != .all
            || feedPinnedOnly
            || feedSavedOnly
            || (feedShowSensitive && !hideSensitiveToggle)
    }

    @ViewBuilder
    private func feedFilterBar(baseItems: [StreamItem]) -> some View {
        let meta = computeFeedFilterMeta(from: baseItems)
        let chrome = chromeVisibility
        let activeViewMode = effectiveFeedViewMode
        let hideSensitiveToggle = isSelectedSourceSensitive
        let showSensitiveChip = !hideSensitiveToggle && (meta.hasSensitiveBoards || feedShowSensitive || meta.sensitiveHiddenCount > 0)
        let showGenderChip = meta.hasDcard || feedGenderFilter != .all
        let hasActiveFilter = hasActiveFeedFilters

        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                feedViewModeMenu(activeViewMode: activeViewMode)
                if meta.sourceOptions.count > 1 || feedSourceFilter != nil {
                    feedSourceMenu(options: meta.sourceOptions)
                }
                if showGenderChip {
                    feedGenderMenu
                }
                feedReadStatusMenu(defaultFilter: chrome.defaultFeedReadFilter)
                feedTimeRangeMenu
                if !meta.topicOptions.isEmpty || feedLabelFilter != nil {
                    feedTopicMenu(options: meta.topicOptions)
                }
                if feedSavedOnly || feedReadFilter == .read {
                    feedReadSortMenu
                } else if activeViewMode == .stream && !filter.feeds {
                    feedSortMenu
                }
                feedSecondaryChips(
                    meta: meta,
                    showSensitiveChip: showSensitiveChip,
                    hasActiveFilter: hasActiveFilter,
                    defaultReadFilter: chrome.defaultFeedReadFilter
                )
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 7)
        }
        .background(Theme.surface)
        .overlay(alignment: .bottom) { Divider() }
        .sheet(item: $feedBriefingTarget, onDismiss: { window.flushPendingOpenEntry() }) { target in
            FeedNewsroomBriefingSheet(
                vaultId: target.vaultId,
                window: target.morning ? .hours24 : .days7,
                onOpenCard: { cid in
                    model.markFeedCardRead(cid)
                    window.openEntryScrollToComments = false
                    window.openEntryAfterDismiss(cid)
                },
                onSelectTopic: { topic in
                    feedTopicFilter = topic
                }
            )
        }
        .onAppear { syncFeedSpaceModeIfNeeded() }
        .onChange(of: filter) { _, _ in feedCardVisibleSince.removeAll() }
        .onChange(of: feedViewMode) { _, _ in feedCardVisibleSince.removeAll() }
        .onChange(of: model.accountId) { _, _ in feedCardVisibleSince.removeAll() }
        .onChange(of: model.lockEpoch) { _, _ in feedCardVisibleSince.removeAll() }
        .onChange(of: "\(feedReadFilter.rawValue)|\(feedTimeRange.rawValue)|\(feedSourceFilter ?? "")|\(feedCategoryFilter ?? "")|\(feedTopicFilter ?? "")|\(feedLabelFilter ?? "")|\(feedGenderFilter.rawValue)|\(feedPinnedOnly)|\(feedSavedOnly)|\(feedShowSensitive)") { _, _ in
            feedCardVisibleSince.removeAll()
        }
        .onDisappear { feedCardVisibleSince.removeAll() }
        .onChange(of: window.pendingFeedTopic) { _, topic in
            guard let topic, !topic.isEmpty else { return }
            feedTopicFilter = topic
            window.pendingFeedTopic = nil
        }
        .task(id: "\(model.accountId):\(openReadableVault?.id ?? (filter.feeds ? "__all_feeds__\(model.unlockedPrivateFeeds.joined(separator: ","))" : "")):\(FeedDigest.canonicalFeedLang(openReadableVault?.chat?.feed?.summaryLang))") {
            guard isFeedSpaceStream, !model.viewOnly else { return }
            let appModel = model
            let accId = appModel.accountId
            let targetVaults: [Vault] = {
                if let vault = openReadableVault { return [vault] }
                if filter.feeds {
                    return appModel.vaults.filter {
                        $0.isFeedSpace && FeedDigestCacheEngine.isVaultEligible($0, lockedVaults: appModel.lockedVaults)
                    }
                }
                return []
            }()
            if filter.feeds, openReadableVault == nil { await FeedDigestCacheStore.shared.revalidateAllFeeds(model: appModel) }
            for vault in targetVaults {
                guard !Task.isCancelled, appModel.accountId == accId else { return }
                guard FeedDigestCacheEngine.isVaultEligible(vault, lockedVaults: appModel.lockedVaults) else { continue }
                let targetVaultId = vault.id
                let expectedSpaceLangTag = FeedDigest.canonicalFeedLang(vault.chat?.feed?.summaryLang)
                let platforms = feedSpacePlatforms(for: vault)
                await FeedDigestCacheStore.shared.revalidateIfNeeded(
                    accountId: accId,
                    vault: vault,
                    lockedVaults: appModel.lockedVaults,
                    api: appModel.api,
                    expectedLang: nil,
                    platforms: platforms,
                    privateSpaces: appModel.unlockedPrivateFeeds,
                    force: false,
                    isCurrentAccount: { appModel.accountId == accId },
                    isStillEligible: {
                        guard !appModel.viewOnly, let liveVault = appModel.vault(targetVaultId) else { return false }
                        guard FeedDigest.canonicalFeedLang(liveVault.chat?.feed?.summaryLang) == expectedSpaceLangTag else { return false }
                        return FeedDigestCacheEngine.isVaultEligible(liveVault, lockedVaults: appModel.lockedVaults)
                    }
                )
            }
        }
    }

    private func feedViewModeMenu(activeViewMode: FeedNewsroomMode) -> some View {
        Menu {
            ForEach(FeedNewsroomMode.allCases, id: \.self) { mode in
                if mode != .briefing || canOpenBriefing {
                    Button {
                        // The briefing opens over the posts rather than in their place.
                        if mode == .briefing {
                            feedBriefingTarget = FeedBriefingTarget(vaultId: openReadableVault?.id)
                        } else {
                            feedModeVaultId = openReadableVault?.id
                            feedViewMode = mode
                        }
                    } label: {
                        if activeViewMode == mode {
                            Label(mode.label, systemImage: "checkmark")
                        } else {
                            Text(mode.label)
                        }
                    }
                }
            }
        } label: {
            HStack(spacing: 4) {
                Text(activeViewMode.label)
                Image(systemName: "chevron.down").font(.system(size: 9, weight: .semibold))
            }
            .font(.caption.weight(.semibold))
            .padding(.horizontal, 10)
            .padding(.vertical, 4)
            .background(Theme.accentSoft, in: Capsule())
            .foregroundStyle(Theme.accent)
        }
        .menuStyle(.borderlessButton)
    }

    private func feedSourceMenu(options: [FeedSourceOption]) -> some View {
        let currentLabel: String = {
            guard let src = feedSourceFilter else { return "Source" }
            let formatted = FeedDigest.formatSourceKeyLabel(src)
            return formatted.isEmpty ? src : formatted
        }()
        return Menu {
            Button {
                feedSourceFilter = nil
            } label: {
                if feedSourceFilter == nil {
                    Label("All sources", systemImage: "checkmark")
                } else {
                    Text("All sources")
                }
            }
            ForEach(options) { opt in
                Button {
                    feedSourceFilter = opt.key
                } label: {
                    let title = opt.sensitive ? "\(opt.label) · Sensitive" : opt.label
                    if feedSourceFilter == opt.key {
                        Label(title, systemImage: "checkmark")
                    } else {
                        Text(title)
                    }
                }
            }
        } label: {
            HStack(spacing: 4) {
                Text(currentLabel).lineLimit(1)
                Image(systemName: "chevron.down").font(.system(size: 9, weight: .semibold))
            }
            .font(.caption.weight(feedSourceFilter != nil ? .semibold : .regular))
            .padding(.horizontal, 10)
            .padding(.vertical, 4)
            .background(feedSourceFilter != nil ? Theme.accentSoft : Theme.sunken, in: Capsule())
            .foregroundStyle(feedSourceFilter != nil ? Theme.accent : Theme.text)
        }
        .menuStyle(.borderlessButton)
    }

    private var feedGenderMenu: some View {
        let activeGender = feedGenderFilter != .all
        return Menu {
            ForEach(FeedGenderFilter.allCases, id: \.self) { opt in
                Button {
                    feedGenderFilter = opt
                } label: {
                    if feedGenderFilter == opt {
                        Label(opt.menuLabel, systemImage: "checkmark")
                    } else {
                        Text(opt.menuLabel)
                    }
                }
            }
        } label: {
            HStack(spacing: 3) {
                switch feedGenderFilter {
                case .all:
                    Image(systemName: "person.2")
                        .font(.caption.weight(.medium))
                case .male:
                    Text("♂")
                        .font(.caption.weight(.bold))
                case .female:
                    Text("♀")
                        .font(.caption.weight(.bold))
                case .other:
                    Image(systemName: "person.2")
                        .font(.caption.weight(.medium))
                    Text("Other")
                        .font(.caption.weight(.semibold))
                }
                Image(systemName: "chevron.down").font(.system(size: 9, weight: .semibold))
            }
            .padding(.horizontal, 9)
            .padding(.vertical, 4)
            .background(activeGender ? Theme.accentSoft : Theme.sunken, in: Capsule())
            .foregroundStyle(activeGender ? Theme.accent : Theme.text)
        }
        .menuStyle(.borderlessButton)
        .accessibilityLabel("Author gender filter: \(feedGenderFilter.menuLabel)")
        .help(feedGenderFilter.menuLabel)
    }

    private func feedReadStatusMenu(defaultFilter: FeedReadFilter) -> some View {
        let isNonDefault = feedReadFilter != defaultFilter
        return Menu {
            ForEach(FeedReadFilter.allCases, id: \.self) { mode in
                Button {
                    feedReadFilter = mode
                    startFeedAgain()
                } label: {
                    if feedReadFilter == mode {
                        Label(mode.label, systemImage: "checkmark")
                    } else {
                        Text(mode.label)
                    }
                }
            }
        } label: {
            HStack(spacing: 4) {
                Text(feedReadFilter.label)
                Image(systemName: "chevron.down").font(.system(size: 9, weight: .semibold))
            }
            .font(.caption.weight(isNonDefault ? .semibold : .regular))
            .padding(.horizontal, 10)
            .padding(.vertical, 4)
            .background(isNonDefault ? Theme.accentSoft : Theme.sunken, in: Capsule())
            .foregroundStyle(isNonDefault ? Theme.accent : Theme.text)
        }
        .menuStyle(.borderlessButton)
        .accessibilityLabel("Read status: \(feedReadFilter.label)")
    }

    private var feedTimeRangeMenu: some View {
        let isSet = feedTimeRange != .all
        return Menu {
            ForEach(FeedTimeRange.allCases, id: \.self) { range in
                Button {
                    feedTimeRange = range
                } label: {
                    if feedTimeRange == range {
                        Label(range.label, systemImage: "checkmark")
                    } else {
                        Text(range.label)
                    }
                }
            }
        } label: {
            HStack(spacing: 4) {
                Text(feedTimeRange.shortLabel)
                Image(systemName: "chevron.down").font(.system(size: 9, weight: .semibold))
            }
            .font(.caption.weight(isSet ? .semibold : .regular))
            .padding(.horizontal, 10)
            .padding(.vertical, 4)
            .background(isSet ? Theme.accentSoft : Theme.sunken, in: Capsule())
            .foregroundStyle(isSet ? Theme.accent : Theme.text)
        }
        .menuStyle(.borderlessButton)
        .accessibilityLabel("Time filter: \(feedTimeRange.label)")
    }

    private func feedTopicMenu(options: [FeedTopicOption]) -> some View {
        let activeLabel = feedLabelFilter
        return Menu {
            Button {
                feedLabelFilter = nil
            } label: {
                if activeLabel == nil {
                    Label("All topics", systemImage: "checkmark")
                } else {
                    Text("All topics")
                }
            }
            ForEach(options) { opt in
                Button {
                    feedLabelFilter = opt.label
                } label: {
                    let title = "#\(opt.label) (\(opt.count))"
                    if let activeLabel, FeedDigest.feedLabelKey(activeLabel) == opt.key {
                        Label(title, systemImage: "checkmark")
                    } else {
                        Text(title)
                    }
                }
            }
        } label: {
            HStack(spacing: 4) {
                Text(activeLabel.map { "#\($0)" } ?? "Topic").lineLimit(1)
                Image(systemName: "chevron.down").font(.system(size: 9, weight: .semibold))
            }
            .font(.caption.weight(activeLabel != nil ? .semibold : .regular))
            .padding(.horizontal, 10)
            .padding(.vertical, 4)
            .background(activeLabel != nil ? Theme.accentSoft : Theme.sunken, in: Capsule())
            .foregroundStyle(activeLabel != nil ? Theme.accent : Theme.text)
        }
        .menuStyle(.borderlessButton)
        .accessibilityLabel("Topic filter: \(activeLabel ?? "All topics")")
    }

    /// Posts already read, or saved, by when they were or by rank, in place of Latest's sort.
    private var feedReadSortMenu: some View {
        Menu {
            Picker("Sort", selection: $feedReadSort) {
                ForEach(FeedReadSort.allCases, id: \.self) { Text($0.label(saved: feedSavedOnly)).tag($0) }
            }
            .pickerStyle(.inline)
            .labelsHidden()
        } label: {
            Label(feedReadSort.label(saved: feedSavedOnly), systemImage: "arrow.up.arrow.down")
                .font(.caption.weight(.medium))
                .padding(.horizontal, 10)
                .padding(.vertical, 4)
                .background(Theme.sunken, in: Capsule())
                .foregroundStyle(Theme.text)
        }
        .menuStyle(.borderlessButton)
        .accessibilityLabel(feedSavedOnly ? "Sort saved posts" : "Sort read posts")
    }

    private var feedSortMenu: some View {
        Menu {
            ForEach(FeedStreamSortMode.allCases, id: \.self) { mode in
                Button {
                    feedSortMode = mode
                } label: {
                    if feedSortMode == mode {
                        Label(mode.rawValue, systemImage: "checkmark")
                    } else {
                        Text(mode.rawValue)
                    }
                }
            }
        } label: {
            Label(feedSortMode.rawValue, systemImage: "arrow.up.arrow.down")
                .font(.caption.weight(.medium))
                .padding(.horizontal, 10)
                .padding(.vertical, 4)
                .background(Theme.sunken, in: Capsule())
                .foregroundStyle(Theme.text)
        }
        .menuStyle(.borderlessButton)
    }

    @ViewBuilder
    private func feedSecondaryChips(
        meta: FeedFilterMeta,
        showSensitiveChip: Bool,
        hasActiveFilter: Bool,
        defaultReadFilter: FeedReadFilter
    ) -> some View {
        if let cat = feedCategoryFilter {
            Button { feedCategoryFilter = nil } label: {
                Label("[\(cat)]", systemImage: "xmark.circle.fill")
                    .font(.caption.weight(.medium))
                    .padding(.horizontal, 9)
                    .padding(.vertical, 4)
                    .background(Theme.accentSoft, in: Capsule())
                    .foregroundStyle(Theme.accent)
            }
            .buttonStyle(.plain)
        }
        if let topic = feedTopicFilter {
            Button { feedTopicFilter = nil } label: {
                Label("#\(topic)", systemImage: "xmark.circle.fill")
                    .font(.caption.weight(.medium))
                    .padding(.horizontal, 9)
                    .padding(.vertical, 4)
                    .background(Theme.accentSoft, in: Capsule())
                    .foregroundStyle(Theme.accent)
            }
            .buttonStyle(.plain)
        }
        if meta.hasPinned || feedPinnedOnly {
            Button {
                feedPinnedOnly.toggle()
            } label: {
                Label("Pinned", systemImage: feedPinnedOnly ? "pin.fill" : "pin")
                    .font(.caption.weight(feedPinnedOnly ? .semibold : .regular))
                    .padding(.horizontal, 10)
                    .padding(.vertical, 4)
                    .background(feedPinnedOnly ? Theme.accentSoft : Theme.sunken, in: Capsule())
                    .foregroundStyle(feedPinnedOnly ? Theme.accent : Theme.muted)
            }
            .buttonStyle(.plain)
            .accessibilityAddTraits(feedPinnedOnly ? .isSelected : [])
        }
        if meta.hasSaved || feedSavedOnly {
            Button {
                feedSavedOnly.toggle()
            } label: {
                Label("Saved", systemImage: feedSavedOnly ? "bookmark.fill" : "bookmark")
                    .font(.caption.weight(feedSavedOnly ? .semibold : .regular))
                    .padding(.horizontal, 10)
                    .padding(.vertical, 4)
                    .background(feedSavedOnly ? Theme.accentSoft : Theme.sunken, in: Capsule())
                    .foregroundStyle(feedSavedOnly ? Theme.accent : Theme.muted)
            }
            .buttonStyle(.plain)
            .accessibilityAddTraits(feedSavedOnly ? .isSelected : [])
        }
        if showSensitiveChip {
            Button {
                feedShowSensitive.toggle()
            } label: {
                Text("Sensitive")
                    .font(.caption.weight(feedShowSensitive ? .semibold : .regular))
                    .padding(.horizontal, 10)
                    .padding(.vertical, 4)
                    .background(feedShowSensitive ? Theme.alert.opacity(0.16) : Theme.sunken, in: Capsule())
                    .foregroundStyle(feedShowSensitive ? Theme.alert : Theme.muted)
            }
            .buttonStyle(.plain)
            .accessibilityAddTraits(feedShowSensitive ? .isSelected : [])
        }
        if hasActiveFilter {
            Button("Clear all") {
                feedReadFilter = defaultReadFilter
                startFeedAgain()
                feedTimeRange = .all
                feedSourceFilter = nil
                feedCategoryFilter = nil
                feedTopicFilter = nil
                feedLabelFilter = nil
                feedGenderFilter = .all
                feedPinnedOnly = false
                feedSavedOnly = false
                feedShowSensitive = false
                feedReadSort = .time
            }
            .font(.caption)
            .buttonStyle(.borderless)
            .foregroundStyle(Theme.muted)
        }
    }

    private func feedSpacePlatforms(for vault: Vault?) -> [String] {
        guard let vault else { return [] }
        var set = Set<String>()
        if !(vault.chat?.feed?.dcardBoards ?? []).isEmpty { set.insert("dcard") }
        for card in model.index.live where card.vaultId == vault.id && !card.deleted && !card.archived && !card.template {
            if let p = card.feed?.platform.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(), !p.isEmpty {
                set.insert(p)
            }
        }
        return Array(set)
    }

    @MainActor
    private func generateFullerSummary(for card: Card) {
        guard !model.viewOnly,
              !enrichingDetailCardIds.contains(card.id),
              let vault = model.vault(card.vaultId),
              FeedDigestCacheEngine.isVaultEligible(vault, lockedVaults: model.lockedVaults) else {
            return
        }
        let targetCardId = card.id
        let targetVaultId = card.vaultId
        let targetAccountId = model.accountId
        let lang = FeedDigest.resolveFeedCardSummaryLang(
            spaceSummaryLang: vault.chat?.feed?.summaryLang,
            profileLang: FeedAutoSummarizeStore.shared.prefs(for: targetAccountId)?.lang,
            browserLang: TranslationCore.deviceLanguage(),
            platform: card.feed?.platform,
            title: card.title,
            text: Doc.plainText(card.content),
            url: card.feed?.url
        )
        enrichingDetailCardIds.insert(targetCardId)
        Task { @MainActor in
            defer {
                if model.accountId == targetAccountId {
                    enrichingDetailCardIds.remove(targetCardId)
                }
            }
            do {
                let res = try await model.api.enrichFeedDigest(
                    cardIds: [targetCardId],
                    vaultId: targetVaultId,
                    lang: lang,
                    maxItems: 1,
                    force: true
                )
                guard !Task.isCancelled, model.accountId == targetAccountId else { return }
                guard let currentVault = model.vault(targetVaultId),
                      FeedDigestCacheEngine.isVaultEligible(currentVault, lockedVaults: model.lockedVaults) else {
                    return
                }
                if let match = res.enriched.first(where: { $0.cardId == targetCardId }), !match.summary.isEmpty {
                    FeedAutoSummarizeStore.shared.putCachedCardAiBatch(accountId: targetAccountId, items: [match])
                    FeedDigestCacheStore.shared.patchEnrichments(
                        accountId: targetAccountId,
                        items: [match],
                        persistableVaultIds: [targetVaultId]
                    )
                } else {
                    model.say("Could not generate a fuller summary yet.")
                }
            } catch {
                guard model.accountId == targetAccountId else { return }
                model.say(PttFeeds.friendlyError(error, fallback: "Could not generate fuller summary."))
            }
        }
    }

    @MainActor
    private func refreshFeedView() {
        guard !refreshingFeed else { return }
        let expectedAccount = model.accountId
        let expectedScopeVaultId = openReadableVault?.id
        let expectedFeedsFlag = filter.feeds
        let targetVaultIds: [String] = {
            if let v = openReadableVault { return [v.id] }
            if filter.feeds {
                return model.vaults
                    .filter { $0.isFeedSpace && FeedDigestCacheEngine.isVaultEligible($0, lockedVaults: model.lockedVaults) }
                    .map(\.id)
            }
            return []
        }()
        feedRefreshTask?.cancel()
        let token = UUID()
        feedRefreshToken = token
        refreshingFeed = true
        let cleared = feedReadsToClear
        feedRefreshTask = Task { @MainActor in
            defer {
                if feedRefreshToken == token {
                    refreshingFeed = false
                    feedRefreshTask = nil
                }
            }
            let engine = model.sync
            let pullsBefore = engine?.pulls ?? 0
            await engine?.sync()
            let checked = (engine?.pulls ?? 0) != pullsBefore
            guard !Task.isCancelled, feedRefreshToken == token, model.accountId == expectedAccount,
                  openReadableVault?.id == expectedScopeVaultId, filter.feeds == expectedFeedsFlag else { return }
            if !model.viewOnly {
                let appModel = model
                if expectedFeedsFlag, expectedScopeVaultId == nil {
                    await FeedDigestCacheStore.shared.revalidateAllFeeds(model: appModel, force: true)
                }
                for vid in targetVaultIds {
                    guard !Task.isCancelled, feedRefreshToken == token, appModel.accountId == expectedAccount,
                          openReadableVault?.id == expectedScopeVaultId, filter.feeds == expectedFeedsFlag else { return }
                    guard let live = appModel.vault(vid),
                          FeedDigestCacheEngine.isVaultEligible(live, lockedVaults: appModel.lockedVaults) else { continue }
                    await FeedDigestCacheStore.shared.revalidateIfNeeded(
                        accountId: expectedAccount,
                        vault: live,
                        lockedVaults: appModel.lockedVaults,
                        api: appModel.api,
                        expectedLang: nil,
                        platforms: feedSpacePlatforms(for: live),
                        privateSpaces: appModel.unlockedPrivateFeeds,
                        force: true,
                        isCurrentAccount: { appModel.accountId == expectedAccount },
                        isStillEligible: {
                            guard !appModel.viewOnly, let current = appModel.vault(vid) else { return false }
                            return FeedDigestCacheEngine.isVaultEligible(current, lockedVaults: appModel.lockedVaults)
                        }
                    )
                }
            }
            guard !Task.isCancelled, feedRefreshToken == token, model.accountId == expectedAccount,
                  openReadableVault?.id == expectedScopeVaultId, filter.feeds == expectedFeedsFlag else { return }
            startFeedAgain()
            feedRefreshes += 1
            if !checked {
                model.say("Couldn't check for new posts. Showing what's on this device.")
            } else {
                model.say(cleared > 0 ? "Refreshed feed · cleared \(cleared) read" : "Feed refreshed")
            }
        }
    }

    @MainActor
    private func syncFeedSpace(vaultId: String) {
        guard !syncingFeeds, !model.viewOnly else { return }
        guard let vault = model.vault(vaultId), vault.isFeedSpace, vault.isAdmin, !vault.isWithheld, !model.lockedVaults.contains(vaultId) else {
            return
        }
        let expectedAccount = model.accountId
        feedSyncTask?.cancel()
        let token = UUID()
        feedSyncToken = token
        syncingFeeds = true
        feedSyncTask = Task { @MainActor in
            defer {
                if feedSyncToken == token {
                    syncingFeeds = false
                    feedSyncTask = nil
                }
            }
            do {
                let feeds = try await model.api.listSpaceFeeds(vaultId: vaultId)
                guard !Task.isCancelled, feedSyncToken == token, model.accountId == expectedAccount, openReadableVault?.id == vaultId,
                      !model.viewOnly, !model.lockedVaults.contains(vaultId) else { return }
                let syncable = feeds.filter { !$0.paused && $0.kind != "push" }
                var totalImported = 0
                var failedCount = 0
                for feed in syncable {
                    guard !Task.isCancelled, feedSyncToken == token, model.accountId == expectedAccount, openReadableVault?.id == vaultId,
                          !model.viewOnly, !model.lockedVaults.contains(vaultId) else { return }
                    do {
                        let res = try await model.api.syncSpaceFeedNow(vaultId: vaultId, feedId: feed.id)
                        totalImported += res.imported
                    } catch {
                        failedCount += 1
                    }
                }
                guard !Task.isCancelled, feedSyncToken == token, model.accountId == expectedAccount, openReadableVault?.id == vaultId,
                      !model.viewOnly, !model.lockedVaults.contains(vaultId) else { return }
                await model.sync?.sync()
                guard !Task.isCancelled, feedSyncToken == token, model.accountId == expectedAccount, openReadableVault?.id == vaultId,
                      !model.lockedVaults.contains(vaultId) else { return }
                startFeedAgain()
                feedRefreshes += 1
                if syncable.isEmpty {
                    model.say("No active RSS feeds to sync")
                } else if totalImported > 0 {
                    model.say("Synced \(totalImported) new \(totalImported == 1 ? "post" : "posts")")
                } else if failedCount > 0 {
                    model.say("Feed sync completed with \(failedCount) error\(failedCount == 1 ? "" : "s")")
                } else {
                    model.say("Feeds are up to date")
                }
            } catch {
                guard !Task.isCancelled, feedSyncToken == token, model.accountId == expectedAccount, openReadableVault?.id == vaultId,
                      !model.lockedVaults.contains(vaultId) else { return }
                model.say(PttFeeds.friendlyError(error, fallback: "Could not sync feeds."))
            }
        }
    }

    private func syncFeedSpaceModeIfNeeded(force: Bool = false) {
        let vid = openReadableVault?.id
        guard force || feedModeVaultId != vid else { return }
        feedModeVaultId = vid
        feedViewMode = openReadableVault?.chat?.feed?.defaultMode == "latest" ? .stream : .forYou
    }

    private var title: String {
        if let locked = lockedVault {
            return locked.resolveLockedDisplay(locked: true).name
        }
        if filter.feeds { return "Feeds" }
        if filter.archived {
            if let vault = filter.vaultId, !filter.across { return "\(model.vault(vault)?.name ?? "Space") · Archive" }
            return "Archive"
        }
        if filter.template { return "Templates" }
        if filter.reminder && filter.vaultId == nil { return "Reminders" }
        if let vault = filter.vaultId { return model.vault(vault)?.name ?? "Space" }
        if let tag = filter.tagId { return model.card(tag)?.displayTitle ?? "Tag" }
        // A view across spaces is named by what it shows: Due today, Waiting, a day.
        if let status = filter.status { return StreamLabels.status[status] ?? "Todos" }
        if let when = filter.when { return StreamLabels.when(when, today: model.today) }
        return "Journal"
    }

    private var visibleScheduled: [ScheduledCardItem] {
        guard filter.reminder else { return [] }
        let scoped = window.scoped(filter, in: model)
        let allowed = scoped.vaultId == nil ? scoped.vaultIds : nil
        let needle = searching ? query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() : ""
        let needsFilter = scoped.has != nil || scoped.when != nil || scoped.tagId != nil || !needle.isEmpty
        let matchCard = needsFilter
            ? Stream.matcher(scoped.with { $0.when = nil; $0.reminder = false }, today: model.today, sharedInto: model.sharedInto)
            : nil
        let schedRange = scoped.when.map { EntryReminders.whenRangeForScheduled($0, today: model.today) }
        let out = model.entryReminders.scheduled.filter { s in
            if let vid = scoped.vaultId, s.vaultId != vid { return false }
            if scoped.vaultId == nil, let allowed, !allowed.contains(s.vaultId) { return false }
            if let sv = model.vault(s.vaultId), sv.hidden && model.lockedVaults.contains(sv.id) { return false }
            if needsFilter {
                guard let decoded = EntryReminders.decodeScheduledCard(keyring: model.repo.keyring, item: s, locked: model.lockedVaults.contains(s.vaultId)) else {
                    return false
                }
                if let matchCard, !matchCard(decoded, nil) { return false }
                if let schedRange {
                    let day = DateKey.of(Date(ms: s.sendAt))
                    if day < schedRange.0 || day > schedRange.1 { return false }
                }
                if !needle.isEmpty && !EntryReminders.searchableText(decoded).contains(needle) {
                    return false
                }
            }
            return true
        }
        return filter.sort == .newest ? out.reversed() : out
    }

    private var items: [StreamItem] {
        var items: [StreamItem]
        if filter.reminder {
            let scoped = window.scoped(filter, in: model)
            let allowed = scoped.vaultId == nil ? scoped.vaultIds : nil
            var remIds = Set<String>()
            for r in model.entryReminders.reminders {
                if let vid = scoped.vaultId, r.vaultId != vid { continue }
                if scoped.vaultId == nil, let allowed, !allowed.contains(r.vaultId) { continue }
                if let rv = model.vault(r.vaultId), rv.hidden && model.lockedVaults.contains(rv.id) { continue }
                remIds.insert(r.cardId)
            }
            let remFilter = scoped.with { $0.reminder = false }
            items = Stream.items(model.index, remFilter, today: model.today, sharedInto: model.sharedInto).filter { remIds.contains($0.card.id) }
        } else {
            let effectiveFilter = filter.feeds ? filter : window.scoped(filter, in: model)
            items = Stream.items(model.index, effectiveFilter, today: model.today, sharedInto: model.sharedInto)
        }
        let nowMs = Repository.milliseconds()
        let vaultById = Dictionary(model.vaults.map { ($0.id, $0) }, uniquingKeysWith: { _, b in b })
        items = items.filter { item in
            if let v = vaultById[item.card.vaultId] {
                if v.isWithheld || model.lockedVaults.contains(v.id) { return false }
                if filter.feeds && !v.isFeedSpace { return false }
            } else if filter.feeds {
                return false
            }
            guard !item.card.isExpired(chat: vaultById[item.card.vaultId]?.chat, now: nowMs) else { return false }
            if !(isFeedSpaceStream && effectiveFeedShowSensitive) {
                if FeedDigest.isFeedCardSensitive(item.card.feed, settings: vaultById[item.card.vaultId]?.chat?.feed) {
                    return false
                }
                if FeedDigest.isFeedCardSensitive(item.card.feed, settings: openReadableVault?.chat?.feed) {
                    return false
                }
            }
            return true
        }
        let activeSearch = searching && !query.trimmingCharacters(in: .whitespaces).isEmpty
        if activeSearch {
            let includeSens = isFeedSpaceStream ? effectiveFeedShowSensitive : false
            let hits = Set(model.searchHits(query, includeSensitive: includeSens).map(\.card.id))
            items = items.filter { hits.contains($0.card.id) }
        } else {
            items = Stream.foldStacks(items, stackOf: model.index.stackOf)
        }
        if !activeSearch,
           !isFeedSpaceStream,
           filter.sort == .written,
           !filter.archived,
           !filter.template,
           !filter.reminder,
           filter.board == nil,
           filter.type == nil,
           filter.status == nil,
           filter.tagId == nil,
           filter.has == nil,
           filter.when == nil,
           let vault = liveSharedVault,
           let events = model.spaceEventsByVault[vault.id],
           !events.isEmpty {
            items = SpaceEvents.withEvents(items, events: events, me: model.accountId)
        }
        if isFeedSpaceStream {
            items = applyFeedStreamFilters(items)
        }
        return items
    }

    /// Whether Unread leaves a post out: read before this visit or refresh, and still read.
    private func isLeftOutAsRead(_ cardId: String) -> Bool {
        model.isFeedCardRead(cardId) && feedReadBefore?.contains(cardId) != false
    }

    private func leaveOutReadPosts() {
        feedReadBefore = Set(model.feedReadTracker.times.keys)
    }

    /// Starts the list again, as a refresh does: without the posts read by now, and ranked afresh.
    private func startFeedAgain() {
        leaveOutReadPosts()
        FeedOrders.forget(feedOrderKey)
    }

    /// Posts read since the last refresh, which the next one takes out of Unread.
    private var feedReadsToClear: Int {
        guard feedReadFilter == .unread, !feedSavedOnly, !feedPinnedOnly, let before = feedReadBefore else { return 0 }
        return baseFeedSpaceItems.count { model.isFeedCardRead($0.card.id) && !before.contains($0.card.id) }
    }

    /// Posts read on another device leave Unread as the app is opened or come back to, while nothing is being read yet.
    /// After that they're only marked, and go at the next refresh, as those read here do.
    private func takeRemoteReads(_ change: AppModel.RemoteFeedReads) {
        guard isFeedSpaceStream, !awayFromEnd, window.openEntry == nil,
              Repository.milliseconds() - model.activeSince < SpaceVisit.settlesMs, let before = feedReadBefore else { return }
        feedReadBefore = before.union(change.read).subtracting(change.unread)
    }

    private func matchesFeedFilters(
        _ item: StreamItem,
        savedMap: [String: Int64],
        cutoffMs: Int64?,
        ignoreReadFilter: Bool = false,
        ignoreSensitiveFilter: Bool = false
    ) -> Bool {
        if !ignoreSensitiveFilter && !effectiveFeedShowSensitive && isCardSensitiveInCurrentSpace(item.card) {
            return false
        }
        if feedPinnedOnly && item.card.pinnedAt == nil {
            return false
        }
        if let cutoffMs, item.card.createdAt < cutoffMs {
            return false
        }
        if feedSavedOnly && (savedMap[item.card.id] ?? 0) <= 0 {
            return false
        }
        if !ignoreReadFilter {
            switch feedReadFilter {
            case .all: break
            case .unread:
                // Saved or pinned filters bypass unread auto-hide so saved/pinned read posts stay visible.
                if !feedSavedOnly && !feedPinnedOnly && isLeftOutAsRead(item.card.id) {
                    return false
                }
            case .read:
                if !model.isFeedCardRead(item.card.id) {
                    return false
                }
            }
        }
        if let src = feedSourceFilter, !src.isEmpty {
            let normSrc = FeedDigest.normalizeSourceKey(src)
            guard let f = item.card.feed else { return false }
            let key = FeedDigest.feedSourceKey(f)
            if key != normSrc && FeedDisplay.formatSourceLabel(f).lowercased() != normSrc {
                return false
            }
        }
        if feedGenderFilter != .all {
            let g = item.card.feed?.dcardAuthorGender
            switch feedGenderFilter {
            case .all: break
            case .male: if g != .M { return false }
            case .female: if g != .F { return false }
            case .other: if g == .M || g == .F { return false }
            }
        }
        if let cat = feedCategoryFilter?.lowercased(), !cat.isEmpty,
           FeedDisplay.parseFeedTitle(feed: item.card.feed, rawTitle: item.card.title).category?.lowercased() != cat {
            return false
        }
        if let topic = feedTopicFilter?.lowercased(), !topic.isEmpty,
           item.card.feed?.dcardTopics.contains(where: { $0.lowercased() == topic }) != true {
            return false
        }
        if let label = feedLabelFilter, !label.isEmpty {
            let targetKey = FeedDigest.feedLabelKey(label)
            let matchesAi = resolvedCardAi(for: item.card)?.labels.contains(where: { FeedDigest.feedLabelKey($0) == targetKey }) == true
            let matchesTopic = item.card.feed?.dcardTopics.contains(where: { FeedDigest.feedLabelKey($0) == targetKey }) == true
            if !matchesAi && !matchesTopic { return false }
        }
        return true
    }

    private func applyFeedStreamFilters(_ input: [StreamItem]) -> [StreamItem] {
        let savedMap = FeedInteractionsStore.shared.savedMap(accountId: model.accountId)
        let cutoffMs: Int64? = feedTimeRange == .all ? nil : (Repository.milliseconds() - feedTimeRange.durationMs)
        var list = input.filter { matchesFeedFilters($0, savedMap: savedMap, cutoffMs: cutoffMs) }
        let ranksRead = feedSavedOnly || feedReadFilter == .read
        // Saved posts go by when they were saved, as those read do by when they were read.
        let sortTimes: [String: Int64]? = !ranksRead || feedReadSort == .rank ? nil : feedSavedOnly ? savedMap : model.feedReadTracker.times
        if effectiveFeedViewMode != .stream {
            return rankedFeedItems(list, sortTimes: sortTimes)
        } else if let sortTimes {
            return FeedOrder.byTime(list, times: sortTimes)
        } else if ranksRead {
            return FeedOrder.byHeat(list, nowMs: Repository.milliseconds())
        } else {
            // Feeds, across spaces, is always newest first.
            switch filter.feeds ? .newest : feedSortMode {
            case .newest:
                list.sort { $0.card.createdAt != $1.card.createdAt ? $0.card.createdAt > $1.card.createdAt : $0.card.id > $1.card.id }
            case .oldest:
                list.sort { $0.card.createdAt != $1.card.createdAt ? $0.card.createdAt < $1.card.createdAt : $0.card.id < $1.card.id }
            case .hot:
                return FeedOrder.byHeat(list, nowMs: Repository.milliseconds())
            }
        }
        return list
    }

    /// One item for each story, by its best post, or on the Visual Wall each post with a picture.
    private func rankedFeedItems(_ list: [StreamItem], sortTimes: [String: Int64]?) -> [StreamItem] {
        let mode = effectiveFeedViewMode
        let ranking = feedRanking()
        let vaultById = Dictionary(model.vaults.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        var seen = Hasher()
        for item in list {
            seen.combine(item.card.id)
            seen.combine(item.card.updatedAt)
        }
        let filters: [String] = [
            mode.rawValue, feedReadFilter.rawValue, "\(feedReadSort)", feedTimeRange.rawValue, feedSourceFilter ?? "",
            feedCategoryFilter ?? "", feedTopicFilter ?? "", feedLabelFilter ?? "", feedGenderFilter.rawValue,
            "\(feedPinnedOnly) \(feedSavedOnly) \(feedShowSensitive)", searching ? query : "",
        ]
        let input = FeedStoryList.Input(
            feed: feedOrderKey, view: filters.joined(separator: "|"), mode: mode, cards: seen.finalize(),
            revisions: [
                Int(truncatingIfNeeded: FeedAutoSummarizeStore.shared.revision), Int(truncatingIfNeeded: FeedDigestCacheStore.shared.revision),
                FeedOrders.generation,
            ],
            picksFromOutside: mode != .explore && feedLabelFilter == nil, ranking: ranking.snapshot, ready: ranking.ready,
            settings: vaultById.compactMapValues { $0.chat?.feed }
        )
        let openSettings = openReadableVault?.chat?.feed
        feedStories.rank(
            input,
            cards: { list.map(\.card) },
            ai: { resolvedCardAi(for: $0) },
            isMuted: { card in
                FeedDisplay.feedMuteReason(
                    feed: card.feed, textHaystack: "\(card.title) \(Doc.plainText(card.content))",
                    settings: openSettings ?? vaultById[card.vaultId]?.chat?.feed
                ) != nil
            },
            embeddings: { ranking.embeddings }
        )
        let ids: [String]
        if mode == .visual {
            let wall = feedStories.visual
            ids = (sortTimes.map { times in
                wall.sorted { a, b in
                    let x = times[a.card.id] ?? 0, y = times[b.card.id] ?? 0
                    if x != y { return x > y }
                    return a.score != b.score ? a.score > b.score : a.card.createdAt > b.card.createdAt
                }
            } ?? wall).map(\.card.id)
        } else {
            let stories = sortTimes.map { FeedRanking.byTime(feedStories.stories, times: $0) } ?? feedStories.stories
            ids = stories.map(\.primary.card.id) + feedStories.muted
        }
        let byId = Dictionary(list.map { ($0.card.id, $0) }, uniquingKeysWith: { first, _ in first })
        return ids.compactMap { byId[$0] }
    }

    /// The view it shows, for the place kept when it's left (`KeptPlaces`).
    private var placeKey: String { "\(model.accountId) journal \(filter)" }

    #if os(macOS)
    /// Keeps a chat at its newest entries when the window's height changes a lot in one go, if it was there: SwiftUI
    /// keeps the end in view, then moves the list back to about its old offset, and there sometimes draws no entries
    /// until the window grows. Read further up, it keeps the place itself. Whether it was at the end is as kept before
    /// the change (`KeptPlaces` keeps none there), not as the resize left it, and it goes there once the height has
    /// stayed put a moment.
    private func holdPlace(_ height: CGFloat, visible: [StreamItem], batchLead: [String: String], proxy: ScrollViewProxy) {
        guard chat, height > 0 else { return }
        if scrollState.beforeResize.height == 0 { scrollState.beforeResize.height = height }
        if abs(height - scrollState.beforeResize.height) < 1 {
            if scrollState.beforeResize.settle == nil { scrollState.beforeResize.atEnd = KeptPlaces.place(placeKey) == nil }
            return
        }
        let from = scrollState.beforeResize.height, atEnd = scrollState.beforeResize.atEnd
        scrollState.beforeResize.settle?.cancel()
        scrollState.beforeResize.settle = Task {
            try? await Task.sleep(for: .milliseconds(150))
            guard !Task.isCancelled else { return }
            if atEnd, abs(height - from) > 120, let end = visible.last {
                let target = scrollTarget(for: end.card.id, batchLead: batchLead)
                for wait in [0, 200] {
                    try? await Task.sleep(for: .milliseconds(wait))
                    guard !Task.isCancelled else { return }
                    withAnimation(nil) { proxy.scrollTo(target, anchor: .bottom) }
                }
            }
            scrollState.beforeResize = BeforeResize(height: height, atEnd: atEnd)
        }
    }
    #endif

    private var currentSpaceVault: Vault? {
        guard let vid = filter.vaultId, !filter.across else { return nil }
        return model.vault(vid)
    }

    private var hasArchivedInFeedSpace: Bool {
        guard let vault = currentSpaceVault, vault.isFeedSpace else { return false }
        return model.index.live.contains { $0.isEntry && $0.archived && $0.vaultId == vault.id }
    }

    private var effectiveFeedViewMode: FeedNewsroomMode {
        if let vid = openReadableVault?.id, feedModeVaultId != vid {
            return openReadableVault?.chat?.feed?.defaultMode == "latest" ? .stream : .forYou
        }
        return feedViewMode
    }

    /// Canonical host-screen chrome visibility from `spec/ui-visibility.json`.
    private var chromeVisibility: SpaceChromeVisibility {
        let vault = currentSpaceVault
        let feedDefault: FeedDefaultMode = vault?.chat?.feed?.defaultMode == "latest" ? .latest : .forYou
        let canOpenAi = vault.map { $0.aiSession() != nil || $0.canOpenTempAi } ?? false
        return resolveSpaceChromeVisibility(
            SpaceChromeInput(
                hasSpace: vault != nil,
                isFeedSpace: vault?.isFeedSpace == true,
                isAllFeedsView: filter.feeds,
                isLocked: lockedVault != nil,
                isWithheld: vault?.isWithheld == true,
                isArchivedView: filter.archived,
                isTemplatesView: filter.template,
                isScheduleView: filter.reminder,
                isBoardView: filter.board != nil,
                viewOnly: model.viewOnly,
                canPost: vault?.canPost ?? true,
                isAdmin: vault?.isAdmin ?? false,
                isSharedSpace: (vault?.members ?? 1) > 1,
                hasPinLock: vault?.isPrivate == true,
                hasArchivedInFeedSpace: hasArchivedInFeedSpace,
                feedDefaultMode: feedDefault,
                newsroomMode: effectiveFeedViewMode,
                aiMcpEnabled: model.isFeatureEnabled(FeatureFlags.aiMcp),
                canOpenAiSession: canOpenAi
            )
        )
    }

    /// Whether this journal is displaying a dedicated Feed Space or All Feeds hub (driven by `spec/ui-visibility.json`).
    private var isFeedSpaceStream: Bool { chromeVisibility.showFeedNewsroom }

    /// Whether the stream reads like a chat, newest at the bottom.
    private var chat: Bool { !isFeedSpaceStream && (filter.sort == .written || filter.sort == .edited) }

    /// Whether viewing a chat space (shared or Telegram, not Saved Messages) in chronological order, where own messages align right.
    private var chatRoom: Bool {
        guard filter.sort == .written, filter.board == nil, let vaultId = filter.vaultId, let vault = model.vault(vaultId) else { return false }
        return vault.isChatSpace && !vault.isSavedMessages
    }

    private var oneOnOne: Bool {
        guard let vaultId = filter.vaultId, let vault = model.vault(vaultId) else { return false }
        // Keep sender headers visible in anonymous spaces so aliases and colors stay clear.
        if vault.my_alias != nil || vault.peer?.anonymous == true { return false }
        // Counting the other writers is left to the last rule, so most spaces never ask for it.
        return vault.isOneOnOne(others: model.otherAuthorsCount(in: vaultId))
    }

    /// The open shared vault currently shown, for fast chat sync and space info.
    private var liveSharedVault: Vault? {
        guard let vaultId = filter.vaultId, !model.lockedVaults.contains(vaultId), let vault = model.vault(vaultId), (vault.members ?? 1) > 1, vault.withheld != true else { return nil }
        return vault
    }

    /// Any unlocked, non-withheld vault currently open in the live journal stream (not Archive or Templates).
    /// This feed has a briefing and Ask, or over all feeds, any does that isn't locked.
    private var canOpenBriefing: Bool {
        guard !model.viewOnly, openReadableVault != nil || filter.feeds else { return false }
        return (openReadableVault.map { [$0] } ?? model.vaults.filter(\.isFeedSpace)).contains {
            FeedDigestCacheEngine.isVaultEligible($0, lockedVaults: model.lockedVaults)
                && !model.repo.keyring.isEncrypted($0.id) && model.repo.keyring.key($0.id) == nil
        }
    }

    private var openReadableVault: Vault? {
        guard !filter.archived, !filter.template,
              let vaultId = filter.vaultId, !model.lockedVaults.contains(vaultId),
              let vault = model.vault(vaultId), vault.withheld != true else { return nil }
        return vault
    }

    /// Whether opening this space tracks read watermarks automatically (shared spaces, Telegram chats, and Feed Spaces).
    private var tracksReadState: Bool {
        guard let vault = openReadableVault else { return false }
        return (vault.members ?? 1) > 1 || (vault.isChatSpace && !vault.isSavedMessages) || vault.isFeedSpace
    }

    /// Scope key for showing an unread divider when entering an unfiltered written-order chat space.
    private var unreadScopeKey: String? {
        let activeSearch = searching && !query.trimmingCharacters(in: .whitespaces).isEmpty
        guard tracksReadState, let vault = openReadableVault,
              !filter.isNarrowed, filter.sort == .written, filter.board == nil, !activeSearch else { return nil }
        return "\(model.accountId):\(vault.id)"
    }

    private var activeUnreadDivider: VaultSeen.UnreadDivider? {
        guard let scope = unreadScopeKey,
              let snap = unreadSnapshot,
              snap.key == scope,
              unreadDismissedVisit != snap.visit else { return nil }
        return snap.divider
    }

    /// Pinned entries in the currently open vault, newest-pinned first.
    private var pinnedEntries: [Card] {
        guard let vaultId = filter.vaultId, !model.lockedVaults.contains(vaultId), let vault = model.vault(vaultId), vault.withheld != true,
              !filter.archived, !filter.template, filter.board == nil else { return [] }
        let hideSensitive = !(isFeedSpaceStream && effectiveFeedShowSensitive)
        return model.index.live
            .filter {
                $0.isEntry && !$0.archived && !$0.template && $0.pinnedAt != nil
                    && ($0.vaultId == vaultId || model.sharedInto[$0.id]?.contains(vaultId) == true)
                    && (!hideSensitive || (
                        !FeedDigest.isFeedCardSensitive($0.feed, settings: vault.chat?.feed)
                            && !FeedDigest.isFeedCardSensitive($0.feed, settings: model.vault($0.vaultId)?.chat?.feed)
                    ))
            }
            .sorted { ($0.pinnedAt ?? 0) > ($1.pinnedAt ?? 0) }
    }

    private func isGrouped(_ item: StreamItem, after prev: StreamItem?) -> Bool {
        !isFeedSpaceStream && ChatDisplay.isGrouped(current: item, after: prev, accountId: model.accountId, sort: filter.sort)
    }

    private var presenceSubtitle: String? {
        if lockedVault != nil { return nil }
        if let vault = liveSharedVault,
           let sub = Presence.sharedHeaderSubtitle(vault: vault, presence: model.presence.presence(for: vault.id)) {
            return sub.label
        }
        if let vault = openReadableVault, vault.chat?.telegram != nil, !vault.isSavedMessages {
            let tgStatus = Presence.formatTelegramStatus(model.telegram.presence(forVault: vault.id))
            if !tgStatus.label.isEmpty { return tgStatus.label }
        }
        return nil
    }

    private var activeTypingLabel: String? {
        guard picked.isEmpty, !model.viewOnly else { return nil }
        if let vault = liveSharedVault,
           let typing = model.presence.presence(for: vault.id)?.typing,
           !typing.isEmpty {
            return Presence.formatTyping(typing)
        }
        if let vault = openReadableVault, vault.chat?.telegram != nil, !vault.isSavedMessages,
           let typing = model.telegram.presence(forVault: vault.id)?.typing,
           !typing.isEmpty {
            return Presence.formatTelegramTyping(typing)
        }
        return nil
    }

    @ViewBuilder
    private func pinnedBanner(_ pinned: [Card], hideSender: Bool) -> some View {
        let _ = Translations.shared.revision
        let safeIdx = pinnedIndex % max(1, pinned.count)
        let current = pinned[safeIdx]
        let pinText = Translations.shared.translatedSnippetForCard(current, model: model) ?? current.displayTitle
        let preview = (!hideSender ? current.author.map { "\($0.name): \(pinText)" } : nil) ?? pinText
        HStack(spacing: 8) {
            Button {
                window.jumpToEntry = (current.id, (window.jumpToEntry?.n ?? 0) + 1)
                if pinned.count > 1 { pinnedIndex = (safeIdx + 1) % pinned.count }
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: "pin.fill")
                        .font(.system(size: 12))
                        .foregroundStyle(Theme.accent)
                    VStack(alignment: .leading, spacing: 1) {
                        Text(pinned.count > 1 ? "Pinned message \(safeIdx + 1) of \(pinned.count)" : "Pinned message")
                            .font(.system(size: 11, weight: .semibold))
                            .foregroundStyle(Theme.accent)
                        Text(preview)
                            .font(.system(size: 13))
                            .foregroundStyle(Theme.text)
                            .lineLimit(1)
                    }
                    Spacer(minLength: 0)
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            if pinned.count > 1 {
                Button { showAllPinned = true } label: {
                    Image(systemName: "list.bullet")
                        .font(.system(size: 13))
                        .foregroundStyle(Theme.muted)
                }
                .buttonStyle(.plain)
                .help("View all pinned messages")
                .accessibilityLabel("View all pinned messages")
            }
            if model.canPin(current) {
                Button {
                    model.pin([current], false)
                } label: {
                    Image(systemName: "xmark")
                        .font(.system(size: 12))
                        .foregroundStyle(Theme.muted)
                }
                .buttonStyle(.plain)
                .help("Unpin")
                .accessibilityLabel("Unpin")
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 7)
        .background(Theme.surface)
        .overlay(alignment: .leading) {
            Rectangle().fill(Theme.accent).frame(width: 3)
        }
        .clipShape(RoundedRectangle(cornerRadius: 8))
        .overlay(RoundedRectangle(cornerRadius: 8).stroke(Theme.line, lineWidth: 1))
        .padding(.horizontal, 14)
        .padding(.vertical, 4)
    }

    var body: some View {
        let all = items
        let chrome = chromeVisibility
        let visible = chat ? Array(all.suffix(shown)) : Array(all.prefix(shown))
        let locked = lockedVault
        let hideSender = oneOnOne
        let pickableVisibleIds = visible.filter { !SpaceEvents.isEventLine($0.card.id) }.map(\.card.id)
        let pickableAllIds = all.filter { !SpaceEvents.isEventLine($0.card.id) }.map(\.card.id)
        let visibleGroups = groups(visible)
        let batchInfo = batchMaps(for: visibleGroups)
        let batchLead = batchInfo.leadByCard
        let batchMembers = batchInfo.membersByLead
        #if os(macOS)
        let macCount = macCountText(all: all, pickableCount: pickableAllIds.count)
        #else
        let macCount: String? = nil
        #endif
        let navSubtitle: String? = {
            guard picked.isEmpty, !chrome.showFeedNewsroom else { return nil }
            #if os(iOS)
            // On iOS, liveSharedVault renders its own tappable .principal header with the subtitle.
            if liveSharedVault != nil && chrome.showSpaceMenuRoomInfo && !searching { return nil }
            #endif
            return presenceSubtitle
        }()
        let spaceBackVaultId: String? = (picked.isEmpty && locked == nil && filter.archived && !filter.across) ? filter.vaultId : nil
        let feedBase = isFeedSpaceStream ? baseFeedSpaceItems : []
        let publishableTopFeedId: String? = {
            guard isFeedSpaceStream,
                  let vault = openReadableVault,
                  vault.chat?.feed?.defaultMode != "latest",
                  effectiveFeedViewMode == .forYou,
                  !effectiveFeedShowSensitive,
                  !feedSavedOnly,
                  !feedPinnedOnly,
                  feedTimeRange == .all,
                  feedSourceFilter == nil,
                  feedCategoryFilter == nil,
                  feedTopicFilter == nil,
                  feedLabelFilter == nil,
                  feedGenderFilter == .all,
                  (feedReadFilter == .all || feedReadFilter == .unread),
                  !(searching && !query.trimmingCharacters(in: .whitespaces).isEmpty) else {
                return nil
            }
            return all.first(where: { !model.isFeedCardRead($0.card.id) })?.card.id ?? all.first?.card.id
        }()
        VStack(spacing: 0) {
            if chrome.showFeedFilterBar {
                feedFilterBar(baseItems: feedBase)
            } else if chrome.showGenericFilterBar {
                FilterRow(filter: $filter, pickDates: $pickDates, mode: filter.archived ? .archive : .journal, space: filter.vaultId == nil || filter.across) {
                    HStack(spacing: 2) {
                        if chrome.showSortMenu || filter.board != nil {
                            SortOrColumnsMenu(filter: $filter)
                        }
                        if chrome.showLayoutMenu {
                            LayoutMenu(current: filter.board != nil ? .board : .list, filter: filter, onlyLists: filter.archived || filter.template || filter.reminder)
                        }
                    }
                    .padding(.trailing, 8)
                }
            }
            if let desc = liveSharedVault?.chat?.description, !chrome.showFeedNewsroom, !filter.archived, !filter.template, !filter.reminder {
                Text(desc)
                    .font(.caption)
                    .foregroundStyle(Theme.muted)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 16)
                    .padding(.vertical, 3)
            }
            let pinned = pinnedEntries
            if !pinned.isEmpty && !chrome.showFeedNewsroom {
                pinnedBanner(pinned, hideSender: hideSender)
            }
            if let vault = openReadableVault, chrome.showHeaderCallButtons, !model.viewOnly, !filter.reminder {
                ForEach(model.calls.activeCalls(inVault: vault.id)) { activeCall in
                    SpaceCallBanner(call: activeCall)
                }
            }
            if let vault = openReadableVault, !filter.archived, !filter.template, !filter.reminder {
                let allCards = all.map(\.card)
                SpaceTranslateBar(vault: vault, cards: allCards)
                if !chrome.showFeedNewsroom {
                    LiveLocationBannerView(vaultId: vault.id, cards: allCards)
                }
            }
            VoiceBar()
            if let locked {
                UnlockView(vault: locked)
            } else if let withheld = currentSpaceVault, withheld.isWithheld {
                ContentUnavailableView {
                    Label(
                        withheld.isEncrypted ? "Waiting to be let in" : "Set a PIN to view",
                        systemImage: "lock.shield"
                    )
                } description: {
                    Text(
                        withheld.isEncrypted
                            ? "This space is end-to-end encrypted. Open Space settings to request or finish access."
                            : "This space requires your own PIN before its entries can be shown on this device."
                    )
                } actions: {
                    Button("Open Space settings") {
                        window.page = .spaceSettings(withheld.id)
                    }
                    .prominentOnAccent()
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            } else if !chrome.showFeedNewsroom, let board = filter.board {
                BoardView(filter: filter, board: board)
            } else if filter.template {
                TemplateGalleryView(
                    cards: all.map(\.card),
                    filter: filter,
                    searching: searching,
                    onNewTemplate: createTemplate
                )
            } else {
                ScrollViewReader { proxy in
                    ScrollView {
                        LazyVStack(alignment: .leading, spacing: 8) {
                            earlierEntriesHeader(all: all, visible: visible, proxy: proxy)
                            let scheduledOnTop = filter.reminder && !visibleScheduled.isEmpty && filter.sort == .newest
                            if scheduledOnTop {
                                Section {
                                    ForEach(visibleScheduled) { schedItem in
                                        ScheduledBubbleItem(
                                            item: schedItem,
                                            mine: chatRoom,
                                            showSpace: filter.vaultId == nil
                                        )
                                    }
                                } header: {
                                    HStack {
                                        Spacer()
                                        Text("Scheduled")
                                            .font(.caption.weight(.medium))
                                            .foregroundStyle(Theme.muted)
                                            .padding(.horizontal, 10)
                                            .padding(.vertical, 2)
                                            .background(Capsule().fill(Theme.sunken))
                                        Spacer()
                                    }
                                    .padding(.top, 14)
                                }
                            }
                            if isFeedSpaceStream {
                                FeedTopCards(
                                    vaultId: openReadableVault?.id, mode: effectiveFeedViewMode, topic: feedTopicFilter,
                                    cards: feedBase.map(\.card), ai: resolvedCardAi(for:)
                                ) {
                                    feedBriefingTarget = FeedBriefingTarget(vaultId: nil, morning: true)
                                }
                                // What was put away comes back when another feed is opened.
                                .id("feed-top-cards \(feedOrderKey)")
                            }
                            if isFeedSpaceStream, effectiveFeedViewMode == .visual {
                                LazyVGrid(columns: [GridItem(.adaptive(minimum: 260), spacing: 12, alignment: .top)], spacing: 12) {
                                    ForEach(visible, id: \.card.id) { item in
                                        feedPostCard(item.card, place: .wall).streamPlace(item.card.id).id(item.card.id)
                                    }
                                }
                            }
                            ForEach(isFeedSpaceStream && effectiveFeedViewMode == .visual ? [] : visibleGroups, id: \.id) { group in
                                let units = group.units
                                Section {
                                    ForEach(Array(units.enumerated()), id: \.element.id) { idx, unit in
                                        let prev = idx > 0 ? trailingItem(of: units[idx - 1]) : nil
                                        if let divider = activeUnreadDivider, unitContains(unit, cardId: divider.beforeId) {
                                            UnreadDividerView(label: divider.label)
                                                .id(Self.unreadDividerID)
                                        }
                                        streamUnitRow(
                                            unit,
                                            after: prev,
                                            hideSender: hideSender,
                                            pickableVisibleIds: pickableVisibleIds
                                        )
                                    }
                                } header: {
                                    if chrome.showDayBadges {
                                        DayBadge(day: group.day, sort: filter.sort) { day in
                                            // Opens the date picker at that day, as on the web: Show picks it, another press makes a range.
                                            datesFrom = day
                                        }
                                    }
                                }
                            }
                            if filter.reminder && !visibleScheduled.isEmpty && filter.sort != .newest {
                                Section {
                                    ForEach(visibleScheduled) { schedItem in
                                        ScheduledBubbleItem(
                                            item: schedItem,
                                            mine: chatRoom,
                                            showSpace: filter.vaultId == nil
                                        )
                                    }
                                } header: {
                                    HStack {
                                        Spacer()
                                        Text("Scheduled")
                                            .font(.caption.weight(.medium))
                                            .foregroundStyle(Theme.muted)
                                            .padding(.horizontal, 10)
                                            .padding(.vertical, 2)
                                            .background(Capsule().fill(Theme.sunken))
                                        Spacer()
                                    }
                                    .padding(.top, 14)
                                }
                            }
                            if !chat && all.count > visible.count {
                                Button("Show more entries") { shown += Self.pageSize }.buttonStyle(.borderless).frame(maxWidth: .infinity)
                                    .onAppear { if settled { shown += Self.pageSize } }
                            }
                            if all.isEmpty && visibleScheduled.isEmpty && model.loaded {
                                if searching && !query.trimmingCharacters(in: .whitespaces).isEmpty && model.readySearch == nil {
                                    Text("Searching…").foregroundStyle(Theme.muted).frame(maxWidth: .infinity).padding(.vertical, 60)
                                } else if isFeedSpaceStream {
                                    let activeSearch = searching && !query.trimmingCharacters(in: .whitespaces).isEmpty
                                    let savedMap = FeedInteractionsStore.shared.savedMap(accountId: model.accountId)
                                    let cutoffMs: Int64? = feedTimeRange == .all ? nil : (Repository.milliseconds() - feedTimeRange.durationMs)
                                    let searchHitIds: Set<String>? = activeSearch ? Set(model.searchHits(query, includeSensitive: true).map(\.card.id)) : nil
                                    let hiddenSens: Int = (!effectiveFeedShowSensitive && !feedSavedOnly) ? feedBase.filter { item in
                                        guard isCardSensitiveInCurrentSpace(item.card) else { return false }
                                        if let searchHitIds, !searchHitIds.contains(item.card.id) { return false }
                                        return matchesFeedFilters(item, savedMap: savedMap, cutoffMs: cutoffMs, ignoreSensitiveFilter: true)
                                    }.count : 0
                                    let readUnderCurrentFilters: Int = {
                                        guard feedReadFilter == .unread, !activeSearch, !feedSavedOnly, !feedPinnedOnly else { return 0 }
                                        return feedBase.count { item in
                                            matchesFeedFilters(item, savedMap: savedMap, cutoffMs: cutoffMs, ignoreReadFilter: true)
                                        }
                                    }()
                                    // The view itself found nothing among posts there are.
                                    let nothingInView = effectiveFeedViewMode != .stream && feedStories.hasPosts
                                    if nothingInView, let why = effectiveFeedViewMode.nothingFound {
                                        Text(why)
                                            .font(.subheadline)
                                            .foregroundStyle(Theme.muted)
                                            .multilineTextAlignment(.center)
                                            .frame(maxWidth: 480)
                                            .frame(maxWidth: .infinity)
                                            .padding(.vertical, 48)
                                    } else if hiddenSens > 0 {
                                        VStack(spacing: 10) {
                                            Text("\(hiddenSens) \(hiddenSens == 1 ? "post" : "posts") from sensitive boards \(hiddenSens == 1 ? "is" : "are") hidden.")
                                                .font(.subheadline)
                                                .foregroundStyle(Theme.muted)
                                            Button("Show sensitive") {
                                                feedShowSensitive = true
                                            }
                                            .buttonStyle(.bordered)
                                            .controlSize(.small)
                                        }
                                        .frame(maxWidth: .infinity)
                                        .padding(.vertical, 48)
                                    } else if readUnderCurrentFilters > 0 {
                                        VStack(spacing: 10) {
                                            Text("You’re all caught up (\(readUnderCurrentFilters) read \(readUnderCurrentFilters == 1 ? "post" : "posts")).")
                                                .font(.subheadline)
                                                .foregroundStyle(Theme.muted)
                                            Button("Show read posts") {
                                                feedReadFilter = .read
                                                startFeedAgain()
                                            }
                                            .buttonStyle(.bordered)
                                            .controlSize(.small)
                                        }
                                        .frame(maxWidth: .infinity)
                                        .padding(.vertical, 48)
                                    } else {
                                        EmptyJournal(
                                            filter: filter,
                                            searching: searching,
                                            isFeedSpace: currentSpaceVault?.isFeedSpace == true,
                                            isAllFeeds: filter.feeds,
                                            isFeedNarrowed: hasActiveFeedFilters
                                        )
                                    }
                                } else {
                                    EmptyJournal(
                                        filter: filter,
                                        searching: searching,
                                        isFeedSpace: currentSpaceVault?.isFeedSpace == true,
                                        isAllFeeds: filter.feeds,
                                        isFeedNarrowed: false
                                    )
                                }
                            }
                        }
                        .padding(.horizontal, 16)
                        // Clear of the filter bar above the first post.
                        .padding(.top, isFeedSpaceStream ? 8 : 0)
                        .padding(.bottom, 10)
                        .frame(maxWidth: 720)
                        .frame(maxWidth: .infinity)
                        // Where each entry is: for picking with a box on a Mac, and everywhere for the place kept as
                        // the page is left (`KeptPlaces`).
                        .coordinateSpace(.named(StreamPlaces.space))
                        .environment(\.streamPlaces, places)
                        #if os(macOS)
                        .overlay(alignment: .topLeading) {
                            if let box, box.rect.width + box.rect.height > 6 { PickBoxShape(rect: box.rect) }
                        }
                        .onGeometryChange(for: CGPoint.self) { $0.frame(in: .named("journalViewport")).origin } action: { origin in
                            scrollState.streamOrigin = origin
                            // Scrolling under a box moves its far corner with the stream, as the web's.
                            if let at = boxPointer { dragBox(to: at, ids: pickableVisibleIds, batchMembers: batchMembers) }
                        }
                        #endif
                        // The stream as a whole, for the scroll bar to go part of the way down it.
                        .id(StreamPlaces.space)
                    }
                    .defaultScrollAnchor(chat ? .bottom : .top)
                    // Made again once there's something in it: a list laid out empty, before the cards are read, keeps
                    // an offset that the anchor doesn't move, past the end of what then arrives.
                    .id(all.isEmpty && visibleScheduled.isEmpty)
                    .focusable()
                    .focused($streamFocused)
                    .focusEffectDisabled()
                    .onKeyPress { press in keys(press, pickableVisibleIds, all: pickableAllIds, proxy: proxy) }
                    #if os(macOS)
                    // A click in a bubble's words takes the keys; they give them back.
                    .environment(\.refocusJournal, { streamFocused = true })
                    .coordinateSpace(.named("journalViewport"))
                    .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { scrollState.viewportHeight = $0 }
                    // A drag from empty space picks with a box, and a click there stops picking, as the web's.
                    .simultaneousGesture(
                        DragGesture(minimumDistance: 6, coordinateSpace: .named("journalViewport"))
                            .onChanged { drag in startOrDragBox(drag, ids: pickableVisibleIds, batchMembers: batchMembers) }
                            // The last stretch of a quick drag comes only with the release.
                            .onEnded { drag in dragBox(to: drag.location, ids: pickableVisibleIds, batchMembers: batchMembers); endBox() }
                    )
                    .onTapGesture { clickEmpty() }
                    #endif
                    .overlay(alignment: .trailing) {
                        if chrome.showDayBadges {
                            PageRail(keys: all.map(\.day), name: { DayBadge.label($0, sort: filter.sort, model: model) }, place: railPlace) { to, x in
                                railGo(to, index: min(all.count - 1, Int(x)), all: all, visible: visible, proxy: proxy)
                            } slide: { to in
                                withAnimation(nil) { proxy.scrollTo(StreamPlaces.space, anchor: UnitPoint(x: 0, y: to)) }
                            }
                            .padding(.vertical, 8)
                            #if os(iOS)
                            // Clear of where the button back to the newest entries comes and goes, kept always so the
                            // rail doesn't shrink and every mark move as it shows, as the web's on a phone.
                            .padding(.bottom, 52)
                            #endif
                            .zIndex(10)
                        }
                    }
                    // Where the page is: on a Mac by the entry at its reading line, as the web's; elsewhere by how far
                    // it's scrolled.
                    .onScrollGeometryChange(for: RailPlace.Geometry.self) { RailPlace.Geometry($0) } action: { _, g in
                        let ids = visible.map(\.card.id)
                        #if os(macOS)
                        railPlace.update(g, ids: ids, first: chat ? all.count - visible.count : 0, count: all.count, rows: places.rows)
                        #else
                        railPlace.update(g, ids: ids, first: chat ? all.count - visible.count : 0, count: all.count, rows: [:])
                        #endif
                        // Once it's opened where it was, where it is now, for coming back to.
                        if settled { KeptPlaces.keep(placeKey, ids: ids, rows: places.rows, offset: g.offset, height: g.height, scrollable: g.scrollable, chat: chat) }
                        #if os(macOS)
                        holdPlace(g.height, visible: visible, batchLead: batchLead, proxy: proxy)
                        #endif
                    }
                    // Again once it comes to rest, when the rows that came in while it scrolled have said where they are.
                    .onScrollPhaseChange { _, phase, context in
                        scrollState.isScrolling = (phase != .idle)
                        guard settled, phase == .idle else { return }
                        let g = RailPlace.Geometry(context.geometry)
                        KeptPlaces.keep(placeKey, ids: visible.map(\.card.id), rows: places.rows, offset: g.offset, height: g.height, scrollable: g.scrollable, chat: chat, atRest: true)
                    }
                    .railInsteadOfBar()
                    .scrollDismissesKeyboard(.interactively)
                    // A round button back to the newest entries, as the web's `ScrollJump`: once the list is more than
                    // 400 points from the end it opens at (the foot in a chat, the top otherwise), just above the box.
                    .onScrollGeometryChange(for: Bool.self) { g in
                        (chat ? g.contentSize.height - g.visibleRect.maxY : g.visibleRect.minY) > 400
                    } action: { _, away in awayFromEnd = away }
                    .onScrollGeometryChange(for: BottomPinMetrics.self) { BottomPinMetrics($0) } action: { _, metrics in
                        updateBottomPin(metrics, visible: visible, batchLead: batchLead, proxy: proxy)
                    }
                    .overlay(alignment: .bottomTrailing) {
                        if awayFromEnd, let end = chat ? visible.last : visible.first {
                            let target = scrollTarget(for: end.card.id, batchLead: batchLead)
                            ScrollJump(down: chat) { withAnimation(nil) { proxy.scrollTo(target, anchor: chat ? .bottom : .top) } }
                                // On a Mac, beside the rail rather than over it, as the web's sits in the page's column.
                                #if os(macOS)
                                .padding(.trailing, 46)
                                #else
                                .padding(.trailing, 14)
                                #endif
                                .padding(.bottom, 10)
                                .zIndex(11)
                        }
                    }
                    // The anchor places the end by estimated heights; once the entries are drawn, go to the newest for
                    // real, or a list opened at the bottom can sit past its end, blank.
                    .task(id: "\(all.isEmpty && visibleScheduled.isEmpty)|\(filter.sort)") {
                        settled = false
                        if let divider = activeUnreadDivider,
                           let at = all.firstIndex(where: { $0.card.id == divider.beforeId }) {
                            drawThrough(at, of: all)
                            for wait in [60, 150] {
                                try? await Task.sleep(for: .milliseconds(wait))
                                guard !Task.isCancelled else { return }
                                withAnimation(nil) { proxy.scrollTo(Self.unreadDividerID, anchor: .center) }
                            }
                        } else if let kept = KeptPlaces.place(placeKey), let at = all.firstIndex(where: { $0.card.id == kept.id }) {
                            // Where it was left: drawn far enough to reach it, put back as far down the screen, and
                            // again once the entries around it are measured.
                            drawThrough(at, of: all)
                            for wait in [60, 150] {
                                try? await Task.sleep(for: .milliseconds(wait))
                                guard !Task.isCancelled else { return }
                                withAnimation(nil) { proxy.scrollTo(kept.id, anchor: KeptPlaces.anchor(kept, height: railPlace.height)) }
                            }
                        } else if chat, let last = visible.last.map({ scrollTarget(for: $0.card.id, batchLead: batchLead) }) {
                            try? await Task.sleep(for: .milliseconds(60))
                            guard !Task.isCancelled else { return }
                            withAnimation(nil) { proxy.scrollTo(last, anchor: .bottom) }
                        }
                        // Not while it opens: a list drawn from its top for a moment would draw hundreds more.
                        try? await Task.sleep(for: .milliseconds(400))
                        guard !Task.isCancelled else { return }
                        settled = true
                    }
                    .onChange(of: publishableTopFeedId, initial: true) { _, topId in
            if let vid = openReadableVault?.id, isFeedSpaceStream, let topId {
                FeedInteractionsStore.shared.rememberTopFeedCard(accountId: model.accountId, vaultId: vid, cardId: topId)
            }
        }
        .onChange(of: unreadSnapshot?.visit) { _, _ in
                        guard let divider = activeUnreadDivider,
                              let at = all.firstIndex(where: { $0.card.id == divider.beforeId }) else { return }
                        drawThrough(at, of: all)
                        scrollSoon(proxy, to: Self.unreadDividerID, anchor: .center)
                    }
                    // Keep reading position stable when older entries (e.g. Telegram backfill) prepend above.
                    .onChange(of: all.first?.card.id) { prev, next in
                        if chat, settled, !pin.pinnedToBottom, let anchor = prev, let next, anchor != next {
                            scrollSoon(proxy, to: scrollTarget(for: anchor, batchLead: batchLead), anchor: .top)
                        }
                    }
                    .onChange(of: window.lastSaved) { _, id in
                        if let id {
                            let target = scrollTarget(for: id, batchLead: batchLead)
                            withAnimation(nil) { proxy.scrollTo(target, anchor: .bottom) }
                        }
                    }
                    .onChange(of: window.jumpToEntry?.n) { _, _ in
                        guard let id = window.jumpToEntry?.id else { return }
                        if let at = all.firstIndex(where: { $0.card.id == id }) {
                            let need = chat ? all.count - at : at + 1
                            if need > shown { shown = min(all.count, need + 20) }
                            let target = scrollTarget(for: id, batchLead: batchLead)
                            DispatchQueue.main.async {
                                withAnimation(nil) { proxy.scrollTo(target, anchor: .center) }
                            }
                            highlightedEntry = id
                            Task {
                                try? await Task.sleep(for: .seconds(2))
                                if highlightedEntry == id { highlightedEntry = nil }
                            }
                        } else if model.card(id) != nil {
                            window.openEntry = id
                        }
                    }
                    .onChange(of: filter) { _, next in
                        earlierScrollTask?.cancel()
                        earlierScrollTask = nil
                        deferredScrollTask?.cancel()
                        deferredScrollTask = nil
                        window.replyingTo = nil
                        if next.reminder { model.entryReminders.refresh(model: model) }
                    }
                    .task(id: filter.reminder) {
                        if filter.reminder { model.entryReminders.refresh(model: model) }
                    }
                    .onDisappear {
                        earlierScrollTask?.cancel()
                        earlierScrollTask = nil
                        deferredScrollTask?.cancel()
                        deferredScrollTask = nil
                        feedRefreshTask?.cancel()
                        feedRefreshTask = nil
                        feedSyncTask?.cancel()
                        feedSyncTask = nil
                        refreshingFeed = false
                        syncingFeeds = false
                    }
                    #if os(iOS)
                    // While picking, the back arrow and its swipe give way to the batch bar's Done, as Mail's editing
                    // does: back never leaves a page with entries picked.
                    .navigationBarBackButtonHidden(!picked.isEmpty)
                    #endif
                }
                if let typingText = activeTypingLabel {
                    TypingIndicatorBar(label: typingText)
                }
                if !picked.isEmpty {
                    BatchBar(picked: $picked, all: pickableAllIds)
                } else if model.viewOnly && (chrome.showGenericFilterBar || chrome.showFeedNewsroom) {
                    ViewOnlyBar()
                } else if chrome.showReadOnlyBar, let v = currentSpaceVault {
                    Text(v.chat?.onlyAdminsPost == true && v.role != .viewer ? "Only admins can post in this space." : "You have view-only access to this space.")
                        .font(.callout)
                        .foregroundStyle(Theme.muted)
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 12)
                        .background(Theme.surface)
                } else if chrome.showComposer {
                    JournalBox(filter: filter, onSent: {
                        if let visit = unreadSnapshot?.visit { unreadDismissedVisit = visit }
                    })
                }
            }
        }
        .pageBackground()
        .pageSearchBar(
            isPresented: $searching,
            when: locked == nil && currentSpaceVault?.isWithheld != true && picked.isEmpty,
            query: $query,
            placeholder: "Search \(title)"
        )
        .toolbar { toolbar(all: pickableAllIds) }
        .macSerifTitle(
            picked.isEmpty ? title : "\(picked.count) selected",
            subtitle: navSubtitle,
            count: macCount,
            inlineOnIOS: true,
            backVaultId: spaceBackVaultId
        )
        // Pasting stops picking, so the box shows to take what's pasted, as the web's.
        .onChange(of: window.pastedToBox) { _, pasted in if pasted != nil { picked = [] } }
        .onChange(of: window.clearSelectionTick) { _, _ in picked = [] }
        .onChange(of: window.previewSeedPicked, initial: true) { _, seeded in
            if let seeded {
                // A locked space shows no entries to pick, as picking stops when it locks (below).
                if locked == nil { picked = seeded }
                window.previewSeedPicked = nil
            }
        }
        .onChange(of: locked?.id) { _, id in
            if id != nil {
                picked = []
                searching = false
                query = ""
            }
        }
        #if os(iOS)
        .preference(key: PlacesPhoneHeader.self, value: phoneHeader != nil)
        .preference(key: PlacesPageStatus.self, value: phoneHeader != nil)
        #endif
        .sheet(isPresented: $pickDates) { DatesDialog(filter: $filter) }
        .sheet(id: $datesFrom) { day in DatesDialog(filter: $filter, startDay: day) }
        .sheet(isPresented: $showNotify) {
            if let vault = liveSharedVault { VaultNotifySheet(vaultId: vault.id) }
        }
        #if os(iOS)
        .sheet(isPresented: $showRoomInfo, onDismiss: {
            if let action = pendingRoomInfoAction {
                pendingRoomInfoAction = nil
                switch action {
                case .notify: showNotify = true
                case .settings: showRoomSettings = true
                }
            }
        }) {
            if let vault = liveSharedVault {
                NavigationStack {
                    RoomInfoPopoverView(
                        vault: vault,
                        presence: model.presence.presence(for: vault.id),
                        members: model.spaceMembersByVault[vault.id] ?? [],
                        onDismiss: { showRoomInfo = false },
                        onOpenNotify: { pendingRoomInfoAction = .notify },
                        onOpenSettings: { pendingRoomInfoAction = .settings }
                    )
                    .navigationTitle(vault.name)
                    .navigationBarTitleDisplayMode(.inline)
                    .toolbar {
                        ToolbarItem(placement: .confirmationAction) { Button("Done") { showRoomInfo = false } }
                    }
                }
                .presentationDetents([.medium, .large])
            }
        }
        #endif
        .sheet(isPresented: $showRoomSettings) {
            if let vault = liveSharedVault {
                NavigationStack {
                    VaultDetail(id: vault.id)
                        .toolbar {
                            ToolbarItem(placement: .confirmationAction) { Button("Done") { showRoomSettings = false } }
                        }
                }
                #if os(macOS)
                .frame(minWidth: 480, minHeight: 480)
                #endif
            }
        }
        .sheet(isPresented: $showAllPinned) {
            NavigationStack {
                List {
                    ForEach(pinnedEntries) { entry in
                        HStack {
                            Button {
                                showAllPinned = false
                                window.jumpToEntry = (entry.id, (window.jumpToEntry?.n ?? 0) + 1)
                            } label: {
                                Text((!hideSender ? entry.author.map { "\($0.name): \(entry.displayTitle)" } : nil) ?? entry.displayTitle)
                                    .lineLimit(2)
                                    .foregroundStyle(Theme.text)
                            }
                            .buttonStyle(.plain)
                            Spacer()
                            if model.canPin(entry) {
                                Button("Unpin") {
                                    model.pin([entry], false)
                                }
                                .buttonStyle(.borderless)
                                .foregroundStyle(Theme.muted)
                            }
                        }
                    }
                }
                .navigationTitle("Pinned messages (\(pinnedEntries.count))")
                .toolbar {
                    ToolbarItem(placement: .confirmationAction) { Button("Done") { showAllPinned = false } }
                }
            }
            #if os(macOS)
            .frame(minWidth: 380, minHeight: 300)
            #endif
        }
        .onChange(of: filter) { _, f in
            shown = Self.pageSize
            if f.template || f.board != nil { picked = [] }
            window.page = .journal(f)
        }
        .task(id: "\(liveSharedVault?.id ?? "")|\(liveSharedVault?.members ?? 0)|\(liveSharedVault?.name ?? "")") {
            guard let vault = liveSharedVault else { return }
            await model.loadSpaceEvents(vault.id)
            await model.loadSpaceMembers(vault.id)
        }
        .task(id: liveSharedVault?.id ?? "") {
            guard let vault = liveSharedVault else { return }
            model.presence.retainSpace(vault.id, model: model)
            defer { model.presence.releaseSpace(vault.id) }
            // Holds the presence subscription until SwiftUI cancels this task (space change or view gone).
            try? await Task.sleep(for: Self.holdUntilCancelled)
        }
        .task(id: readStateTaskID(all: all)) { updateReadState(all: all) }
        .onAppear {
            guard feedReadBefore == nil else { return }
            leaveOutReadPosts()
            bringBackFeedFilters()
        }
        .onChange(of: feedFilters) { _, filters in
            if let key = feedFiltersKey { KeptFeedFilters.shared.keep(key, filters) }
        }
        .onChange(of: model.remoteFeedReads) { _, change in takeRemoteReads(change) }
        .onChange(of: model.accountId) { _, _ in
            resetFeedTransientState()
            syncFeedSpaceModeIfNeeded(force: true)
        }
        .onChange(of: filter.vaultId) { _, _ in
            resetFeedTransientState()
            syncFeedSpaceModeIfNeeded(force: true)
            bringBackFeedFilters()
        }
        .onChange(of: filter.feeds) { _, _ in
            resetFeedTransientState()
            syncFeedSpaceModeIfNeeded(force: true)
            bringBackFeedFilters()
        }
        .onChange(of: openReadableVault?.chat?.feed?.defaultMode) { _, _ in
            syncFeedSpaceModeIfNeeded(force: true)
        }
        .onChange(of: locked != nil) { _, isLocked in
            if isLocked {
                searching = false
                query = ""
                resetFeedTransientState()
            }
        }
        .onChange(of: currentSpaceVault?.isWithheld == true) { _, isWithheld in
            if isWithheld {
                picked = []
                searching = false
                query = ""
                resetFeedTransientState()
            }
        }
    }

    /// Which feed's filters are kept, nil where there are none to keep.
    private var feedFiltersKey: String? {
        guard lockedVault == nil else { return nil }
        if filter.feeds { return "\(model.accountId):all" }
        return openReadableVault.flatMap { $0.isFeedSpace ? "\(model.accountId):\($0.id)" : nil }
    }

    private var feedFilters: FeedFilters {
        let usual: FeedNewsroomMode = openReadableVault?.chat?.feed?.defaultMode == "latest" ? .stream : .forYou
        return FeedFilters(
            mode: effectiveFeedViewMode == usual ? nil : effectiveFeedViewMode,
            read: feedReadFilter == chromeVisibility.defaultFeedReadFilter ? nil : feedReadFilter,
            source: feedSourceFilter, category: feedCategoryFilter, time: feedTimeRange, gender: feedGenderFilter,
            pinnedOnly: feedPinnedOnly, savedOnly: feedSavedOnly, readSort: feedReadSort, latestSort: feedSortMode
        )
    }

    private func bringBackFeedFilters() {
        guard let key = feedFiltersKey else { return }
        let kept = KeptFeedFilters.shared.of(key)
        if let mode = kept.mode {
            feedModeVaultId = openReadableVault?.id
            feedViewMode = mode
        }
        feedReadFilter = kept.read ?? chromeVisibility.defaultFeedReadFilter
        feedSourceFilter = kept.source
        feedCategoryFilter = kept.category
        feedTimeRange = kept.time
        feedGenderFilter = kept.gender
        feedPinnedOnly = kept.pinnedOnly
        feedSavedOnly = kept.savedOnly
        feedReadSort = kept.readSort
        feedSortMode = kept.latestSort
    }

    private func resetFeedTransientState() {
        feedRefreshToken = UUID()
        feedSyncToken = UUID()
        feedRefreshTask?.cancel()
        feedRefreshTask = nil
        feedSyncTask?.cancel()
        feedSyncTask = nil
        leaveOutReadPosts()
        feedReadFilter = resolveSpaceChromeVisibility().defaultFeedReadFilter
        feedTimeRange = .all
        feedSourceFilter = nil
        feedCategoryFilter = nil
        feedTopicFilter = nil
        feedLabelFilter = nil
        feedGenderFilter = .all
        feedPinnedOnly = false
        feedSavedOnly = false
        feedShowSensitive = false
        expandedAiCardIds.removeAll()
        enrichingDetailCardIds.removeAll()
        refreshingFeed = false
        syncingFeeds = false
    }

    #if os(macOS)
    /// The count beside the Mac's serif title: nothing in a locked space, "of N" while picking (after "3 selected"),
    /// else how many entries there are, counting only todos on the state board since that board shows nothing else.
    private func macCountText(all: [StreamItem], pickableCount: Int) -> String? {
        if lockedVault != nil || currentSpaceVault?.isWithheld == true {
            return nil
        } else if !picked.isEmpty {
            return "of \(pickableCount.formatted())"
        } else if !chromeVisibility.showFeedNewsroom && filter.board == Board.state {
            return all.count(where: { $0.card.type == .todo }).formatted()
        } else if chromeVisibility.showFeedNewsroom, effectiveFeedViewMode != .stream, effectiveFeedViewMode != .visual {
            // The posts, not the stories they're in.
            return feedStories.postCount.formatted()
        } else {
            return pickableCount.formatted()
        }
    }
    #endif

    /// What the read-state task depends on: the space, the unread scope, the newest entry shown and, in a feed, whose
    /// filters can hide what came, the cards and refreshes.
    private func readStateTaskID(all: [StreamItem]) -> String {
        let feed = isFeedSpaceStream ? "\(model.cardsVersion)|\(feedRefreshes)" : ""
        return "\(model.loaded)|\(openReadableVault?.id ?? "")|\(unreadScopeKey ?? "")|\(all.count)|\(all.last?.card.createdAt ?? 0)|\(feed)"
    }

    /// Snapshots the unread divider on entering a space, then marks it seen and reports reads to members or Telegram.
    private func updateReadState(all: [StreamItem]) {
        guard model.loaded else { return }
        if let scope = unreadScopeKey {
            if unreadSnapshot?.key != scope, !all.isEmpty, let vault = openReadableVault {
                let prevSeen = model.vaultSeen[vault.id]
                let divider = VaultSeen.unreadDivider(items: all, vault: vault, prevSeen: prevSeen, accountId: model.accountId)
                unreadSnapshot = (key: scope, visit: (unreadSnapshot?.visit ?? 0) + 1, divider: divider)
            }
        } else if unreadSnapshot != nil {
            unreadSnapshot = nil
        }
        guard let vault = openReadableVault else {
            visit = SpaceVisit()
            reportedSpace = ""
            return
        }
        // A feed's filters hide posts that count all the same (sensitive ones, say), so it goes by all it holds.
        let newest = isFeedSpaceStream ? model.newest(in: vault.id) : VaultSeen.newest(of: all.lazy.map(\.card), encrypted: vault.isEncrypted)
        let latestAt = newest.at
        let justOpened = reportedSpace != vault.id
        reportedSpace = vault.id
        let manual = model.isVaultManuallyUnread(vault.id)
        if let seen = visit.update(
            vaultId: vault.id, newest: newest, counts: tracksReadState || newest.feedAt > 0, markedUnread: manual,
            refreshes: feedRefreshes, revisitedAt: model.revisitedAt(vault.id), now: Repository.milliseconds()
        ) {
            model.markVaultSeen(vault.id, at: seen.at, feedAt: seen.feedAt)
        }
        let canReportRead = !filter.isNarrowed && (!manual || justOpened)
        if canReportRead && liveSharedVault?.id == vault.id && latestAt > 0 {
            model.presence.reportRead(vaultId: vault.id, at: latestAt, model: model)
        } else if canReportRead && vault.chat?.telegram != nil && !vault.isSavedMessages {
            let maxTgId = all.compactMap { $0.card.telegram?.id }.max() ?? 0
            if maxTgId > 0 {
                model.telegram.markChatRead(vaultId: vault.id, maxId: maxTgId)
            }
        }
    }

    @ViewBuilder
    private func earlierEntriesHeader(all: [StreamItem], visible: [StreamItem], proxy: ScrollViewProxy) -> some View {
        if chat && all.count > visible.count {
            Button("Show earlier entries") { showEarlier(proxy, keep: visible.first?.card.id) }
                .buttonStyle(.borderless)
                .frame(maxWidth: .infinity)
                // Drawn as it nears the screen, as the web's: scrolling up goes on into older entries.
                .onAppear { if settled { showEarlier(proxy, keep: visible.first?.card.id) } }
        } else if let vaultId = filter.vaultId,
                  let link = model.activeTelegramLink(forVault: vaultId),
                  !link.complete, model.telegram.isConnected {
            telegramEarlierHeader(vaultId: vaultId)
        }
    }

    private func telegramEarlierHeader(vaultId: String) -> some View {
        HStack(spacing: 6) {
            if model.telegram.loadingEarlierVaultIds.contains(vaultId) {
                ProgressView().controlSize(.small)
                Text("Loading earlier from Telegram…").font(.caption).foregroundStyle(Theme.muted)
            } else {
                Button("Load earlier from Telegram") { model.telegram.loadEarlierIfNeeded(vaultId: vaultId) }
                    .buttonStyle(.borderless)
            }
        }
        .frame(maxWidth: .infinity)
        .onAppear { if settled { model.telegram.loadEarlierIfNeeded(vaultId: vaultId) } }
    }

    private func leadItem(of unit: MediaEntry.StreamUnit) -> StreamItem? {
        switch unit {
        case .single(let item): item
        case .batch(_, let items): items.first
        }
    }

    private func trailingItem(of unit: MediaEntry.StreamUnit) -> StreamItem? {
        switch unit {
        case .single(let item): item
        case .batch(_, let items): items.last
        }
    }

    private func unitContains(_ unit: MediaEntry.StreamUnit, cardId: String) -> Bool {
        switch unit {
        case .single(let item): item.card.id == cardId
        case .batch(_, let items): items.contains { $0.card.id == cardId }
        }
    }

    @ViewBuilder
    private func streamUnitRow(
        _ unit: MediaEntry.StreamUnit,
        after prev: StreamItem?,
        hideSender: Bool,
        pickableVisibleIds: [String]
    ) -> some View {
        if let lead = leadItem(of: unit) {
            let mine = chatRoom && Presence.isOwnAuthor(lead.card.author?.id, accountId: model.accountId, vault: openReadableVault)
            let grouped = isGrouped(lead, after: prev)
            switch unit {
            case .single(let item):
                singleUnitRow(
                    item,
                    mine: mine,
                    grouped: grouped,
                    hideSender: hideSender,
                    pickableVisibleIds: pickableVisibleIds
                )
            case .batch(_, let batchItems):
                batchUnitRow(
                    batchItems,
                    lead: lead,
                    mine: mine,
                    grouped: grouped,
                    hideSender: hideSender,
                    pickableVisibleIds: pickableVisibleIds
                )
            }
        }
    }

    @ViewBuilder
    private func singleUnitRow(
        _ item: StreamItem,
        mine: Bool,
        grouped: Bool,
        hideSender: Bool,
        pickableVisibleIds: [String]
    ) -> some View {
        let card = item.card
        let isPicked = picked.contains(card.id)
        if card.isService {
            if SpaceEvents.isEventLine(card.id) {
                ServiceLineView(card: card)
                    .id(card.id)
            } else {
                PickRow(
                    picked: isPicked,
                    picking: !picked.isEmpty,
                    pick: { shift in clickPick(card.id, range: shift ? pickableVisibleIds : nil) }
                ) {
                    ServiceLineView(card: card)
                }
                .streamPlace(card.id)
                .id(card.id)
            }
        } else if isFeedSpaceStream && !chromeVisibility.showDayBadges {
            // In For You mode, disable drag/double-click selection chrome (chronological Latest mode keeps selection).
            VStack(alignment: mine ? .trailing : .leading, spacing: 4) {
                entryBubble(
                    card: card,
                    mine: mine,
                    grouped: grouped,
                    hideSender: hideSender,
                    pickableVisibleIds: pickableVisibleIds
                )
            }
            .padding(.top, grouped ? -5 : 0)
            .streamPlace(card.id)
            .id(card.id)
        } else {
            PickRow(
                picked: isPicked,
                picking: !picked.isEmpty,
                pick: { shift in clickPick(card.id, range: shift ? pickableVisibleIds : nil) }
            ) {
                VStack(alignment: mine ? .trailing : .leading, spacing: 4) {
                    entryBubble(
                        card: card,
                        mine: mine,
                        grouped: grouped,
                        hideSender: hideSender,
                        pickableVisibleIds: pickableVisibleIds
                    )
                    if card.isStack, window.openStacks.contains(card.id) {
                        StackCardsView(stack: card).streamPlace(card.id, part: "stack")
                    }
                }
            }
            .padding(.top, grouped ? -5 : 0)
            .streamPlace(card.id)
            .overlay(alignment: .leading) {
                if focusedEntry == card.id {
                    RoundedRectangle(cornerRadius: 2).fill(Theme.accent).frame(width: 3).offset(x: -8)
                }
            }
            .id(card.id)
        }
    }

    @ViewBuilder
    private func entryBubble(
        card: Card,
        mine: Bool,
        grouped: Bool,
        hideSender: Bool,
        pickableVisibleIds: [String]
    ) -> some View {
        let highlighted = highlightedEntry == card.id
        let isPicked = picked.contains(card.id)
        let isPicking = !picked.isEmpty
        let selection = Array(picked)
        let onPick: () -> Void = { clickPick(card.id, range: nil) }
        let onPickRange: () -> Void = { clickPick(card.id, range: pickableVisibleIds) }
        let stopPicking: () -> Void = { picked = [] }

        if isFeedSpaceStream && card.feed != nil && !isPicking {
            feedRow(card)
        } else if isFeedSpaceStream && card.feed != nil {
            // Picking, a post keeps its look, and anywhere on it picks it.
            feedPostCard(card, place: effectiveFeedViewMode == .stream ? .latest : .alone)
                .allowsHitTesting(false)
                .overlay {
                    let shape = RoundedRectangle(cornerRadius: 12, style: .continuous)
                    if isPicked { shape.fill(Theme.accent.opacity(0.12)).overlay(shape.strokeBorder(Theme.accent, lineWidth: 2)) }
                }
                .contentShape(Rectangle())
                #if os(iOS)
                .onTapGesture(perform: onPick)
                #endif
                .accessibilityElement(children: .combine)
                .accessibilityAddTraits(isPicked ? [.isButton, .isSelected] : .isButton)
                .accessibilityAction(named: isPicked ? "Unselect" : "Select", onPick)
        } else if MediaEntry.isPureMedia(card) {
            MediaBubbleView(
                card: card, mine: mine, grouped: grouped, hideSender: hideSender, chatRoom: chatRoom,
                highlighted: highlighted, picked: isPicked, onPick: onPick, onPickRange: onPickRange,
                picking: isPicking, selection: selection, stopPicking: stopPicking
            )
        } else if card.feed == nil, let big = BigEmoji.of(card), Translations.shared.savedOf(card.id)?.shown != true {
            BigEmojiBubbleView(
                card: card, match: big, mine: mine, grouped: grouped, hideSender: hideSender,
                highlighted: highlighted, picked: isPicked, onPick: onPick, onPickRange: onPickRange,
                picking: isPicking, selection: selection, stopPicking: stopPicking
            )
        } else {
            BubbleView(
                card: card, mine: mine, grouped: grouped, hideSender: hideSender, chatRoom: chatRoom,
                highlighted: highlighted, picked: isPicked, onPick: onPick, onPickRange: onPickRange,
                picking: isPicking, selection: selection, stopPicking: stopPicking
            )
        }
    }

    /// Posts passed over say something about taste only where the list is ranked by it.
    private var tracksFeedSkips: Bool { [.forYou, .highSignal, .explore].contains(effectiveFeedViewMode) }

    @ViewBuilder
    private func feedRow(_ card: Card) -> some View {
        let story = effectiveFeedViewMode == .stream ? nil : feedStories.story(card.id)
        if let story, story.ribbon != nil || story.exploratory {
            FeedStoryCardView(story: story, isOpen: openStoryIds.contains(story.id)) {
                openStoryIds.formSymmetricDifference([story.id])
            } primary: {
                feedPostCard(card, ranked: story.primary, place: .story)
            } related: { item in
                feedPostCard(item.card, ranked: item, place: .related)
            }
        } else {
            feedPostCard(card, ranked: story?.primary, place: effectiveFeedViewMode == .stream ? .latest : .alone)
        }
    }

    @ViewBuilder
    private func feedPostCard(_ card: Card, ranked: RankedFeedItem? = nil, place: FeedStreamCardView.Place = .alone) -> some View {
        let _ = FeedDigestCacheStore.shared.revision
        let _ = FeedAutoSummarizeStore.shared.revision
        let cardVault = model.vault(card.vaultId)
        let muteReason = FeedDisplay.feedMuteReason(
            feed: card.feed,
            textHaystack: "\(card.title) \(Doc.plainText(card.content))",
            settings: openReadableVault?.chat?.feed ?? cardVault?.chat?.feed
        )
        let cardSourceKey = FeedDigest.feedSourceKey(card.feed)
        let accId = model.accountId
        let cardAi = resolvedCardAi(for: card)
        FeedStreamCardView(
            card: card,
            currentSpaceName: openReadableVault?.name,
            muteReason: muteReason,
            isSensitive: isCardSensitiveInCurrentSpace(card),
            ai: cardAi,
            ranked: ranked,
            place: place,
            inForYou: effectiveFeedViewMode != .stream,
            isAiExpanded: expandedAiCardIds.contains(card.id),
            generatingFullerSummary: enrichingDetailCardIds.contains(card.id),
            onToggleAiExpanded: {
                let willOpen = !expandedAiCardIds.contains(card.id)
                if willOpen {
                    expandedAiCardIds.insert(card.id)
                    // The summary is the post, for many. One already read keeps its time, or it would jump in the
                    // Read list, which goes by that, while it's being read.
                    if !model.isFeedCardRead(card.id) { model.markFeedCardRead(card.id) }
                    if FeedSignalsStore.canTrackCard(card, vault: cardVault, viewOnly: model.viewOnly, lockedVaults: model.lockedVaults, keyring: model.repo.keyring) {
                        let appModel = model
                        FeedSignalsStore.shared.queue(
                            accountId: accId,
                            cardId: card.id,
                            vaultId: card.vaultId,
                            signal: "expand_summary",
                            api: appModel.api,
                            isCurrentAccount: { appModel.accountId == accId }
                        )
                    }
                } else {
                    expandedAiCardIds.remove(card.id)
                }
            },
            onGenerateFullerSummary: {
                generateFullerSummary(for: card)
            },
            onFilterSource: { _ in
                guard !cardSourceKey.isEmpty else { return }
                feedSourceFilter = feedSourceFilter == cardSourceKey ? nil : cardSourceKey
            },
            onFilterCategory: { cat in feedCategoryFilter = feedCategoryFilter == cat ? nil : cat },
            onFilterTopic: { topic in feedTopicFilter = feedTopicFilter == topic ? nil : topic },
            onFilterLabel: { label in
                if let cur = feedLabelFilter, FeedDigest.feedLabelKey(cur) == FeedDigest.feedLabelKey(label) {
                    feedLabelFilter = nil
                } else {
                    feedLabelFilter = label
                }
            },
            onSelect: place == .latest ? { picked = [card.id] } : nil
        )
        .onAppear {
            guard tracksFeedSkips, place == .alone || place == .story,
                  FeedSignalsStore.canTrackCard(card, vault: cardVault, viewOnly: model.viewOnly, lockedVaults: model.lockedVaults, keyring: model.repo.keyring) else { return }
            feedCardVisibleSince[card.id] = Repository.milliseconds()
        }
        .onDisappear {
            guard let appearedAt = feedCardVisibleSince.removeValue(forKey: card.id),
                  tracksFeedSkips,
                  window.page == .journal(filter),
                  (openReadableVault?.id == card.vaultId || filter.feeds),
                  window.openEntry != card.id,
                  !FeedSignalsStore.shared.isEngaged(cardId: card.id),
                  FeedSignalsStore.canTrackCard(card, vault: cardVault, viewOnly: model.viewOnly, lockedVaults: model.lockedVaults, keyring: model.repo.keyring) else { return }
            let visibleMs = Repository.milliseconds() - appearedAt
            if visibleMs >= FeedSignalsStore.skipVisibleMinMs {
                let appModel = model
                FeedSignalsStore.shared.queue(
                    accountId: accId,
                    cardId: card.id,
                    vaultId: card.vaultId,
                    signal: "skip",
                    api: appModel.api,
                    isCurrentAccount: { appModel.accountId == accId }
                )
            }
        }
    }

    private func batchUnitRow(
        _ batchItems: [StreamItem],
        lead: StreamItem,
        mine: Bool,
        grouped: Bool,
        hideSender: Bool,
        pickableVisibleIds: [String]
    ) -> some View {
        let batchIds = batchItems.map(\.card.id)
        let allBatchPicked = batchIds.allSatisfy { picked.contains($0) }
        let pickBatch: (_ shift: Bool) -> Void = { shift in
            if shift {
                clickPick(lead.card.id, range: pickableVisibleIds)
            } else if allBatchPicked {
                picked.subtract(batchIds)
            } else {
                picked.formUnion(batchIds)
            }
        }
        return PickRow(picked: allBatchPicked, picking: !picked.isEmpty, pick: pickBatch) {
            MediaBatchBubbleView(
                items: batchItems, mine: mine, grouped: grouped, hideSender: hideSender, chatRoom: chatRoom,
                highlightedId: highlightedEntry, picked: picked,
                onPick: { cid in clickPick(cid, range: nil) },
                onPickBatch: pickBatch,
                picking: !picked.isEmpty, selection: Array(picked), stopPicking: { picked = [] }
            )
        }
        .padding(.top, grouped ? -5 : 0)
        .streamPlace(lead.card.id)
        .id(lead.card.id)
    }

    private func scrollTarget(for cardId: String, batchLead: [String: String]) -> String {
        batchLead[cardId] ?? cardId
    }

    private func updateBottomPin(
        _ metrics: BottomPinMetrics,
        visible: [StreamItem],
        batchLead: [String: String],
        proxy: ScrollViewProxy
    ) {
        if pin.step(
            metrics: metrics,
            chat: chat,
            settled: settled,
            isScrolling: scrollState.isScrolling,
            tolerance: Self.bottomPinTolerance,
            minGrowth: Self.minAutoPinGrowth
        ), let end = visible.last {
            scrollSoon(proxy, to: scrollTarget(for: end.card.id, batchLead: batchLead), anchor: .bottom)
        }
    }

    /// The vault the journal is narrowed to, while it's locked on this device.
    private var lockedVault: Vault? {
        guard let id = filter.vaultId, model.lockedVaults.contains(id) else { return nil }
        return model.vault(id)
    }

    /// The journal's keys, as the web app's `useEntryShortcuts`.
    private func keys(_ press: KeyPress, _ ids: [String], all: [String], proxy: ScrollViewProxy) -> KeyPress.Result {
        // An open entry over the journal has the keys; none of these act on the journal behind it.
        guard window.openEntry == nil else { return .ignored }
        let command = press.modifiers.contains(.command)
        func move(_ by: Int) {
            guard !ids.isEmpty else { return }
            let next: String
            if let f = focusedEntry, let at = ids.firstIndex(of: f) {
                next = ids[max(0, min(ids.count - 1, at + by))]
                // With Shift, picking from here to there, the entry it starts from too, as the web's.
                if press.modifiers.contains(.shift) {
                    if !picked.contains(f) { togglePick(f) }
                    togglePick(next, range: ids)
                }
            } else {
                // With none focused, from the entry in the middle of the screen: Space focuses it, and an arrow the one
                // after or before it, as the web's. Home and End go to the first and the last.
                let middle = abs(by) > 1 ? nil : middleEntry(ids)
                let at = middle.flatMap { ids.firstIndex(of: $0) } ?? (by > 0 ? -1 : ids.count)
                next = ids[max(0, min(ids.count - 1, at + by))]
                if press.modifiers.contains(.shift) { togglePick(next) }
            }
            focusedEntry = next
            withAnimation(nil) { proxy.scrollTo(next, anchor: .center) }
        }
        switch press.key {
        case .leftArrow, .rightArrow:
            // The focused entry's previous or next page, round from the last to the first, as the web's.
            guard let f = focusedEntry else { return .ignored }
            window.turnPage = (f, press.key == .leftArrow ? -1 : 1, (window.turnPage?.n ?? 0) + 1)
        case .downArrow: move(1)
        case .upArrow: move(-1)
        case .home: move(-ids.count)
        case .end: move(ids.count)
        case .space:
            if let f = focusedEntry { togglePick(f) } else { move(0) }
        case .return:
            if let f = focusedEntry, model.card(f)?.isService != true, model.card(f)?.viewOnce != true { window.openEntry = f } else { return .ignored }
        case .delete, .deleteForward:
            let ids = picked.isEmpty ? focusedEntry.map { [$0] } ?? [] : Array(picked)
            guard !ids.isEmpty else { return .ignored }
            model.trash(ids.filter { model.card($0).map(model.canManage) ?? false })
            picked = []
        case .escape:
            if !picked.isEmpty { picked = [] } else if focusedEntry != nil { focusedEntry = nil } else { return .ignored }
        default:
            if command && press.characters == "a" {
                picked = Set(all)
            } else if command && (press.characters == "c" || press.characters == "x"), !picked.isEmpty {
                let cards = picked.compactMap { model.card($0) }.sorted { $0.createdAt < $1.createdAt }
                let cutting = press.characters == "x"
                Clipboard.copyEntries(cards, model: model, announce: !cutting)
                if cutting { model.trash(cards.filter(model.canManage).map(\.id)) }
                picked = []
            } else if command && press.characters == "v" {
                // Anything pasted here goes to the writing box to look over before saving, as the web's; entries
                // copied from the journal come back whole there.
                #if os(macOS)
                guard let text = NSPasteboard.general.string(forType: .string), !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return .ignored }
                #else
                guard let text = UIPasteboard.general.string, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return .ignored }
                #endif
                picked = []
                window.pastedToBox = text
            } else if press.characters == "?" {
                window.showShortcuts = true
            } else {
                return .ignored
            }
        }
        return .handled
    }

    /// On a phone's narrow layout, where the web has no room for the board switch.
    private var phone: Bool {
        #if os(iOS)
        sizeClass == .compact
        #else
        false
        #endif
    }

    @State private var pickedLast: String?

    /// The entry in the middle of what's shown, on a Mac.
    private func middleEntry(_ ids: [String]) -> String? {
        #if os(macOS)
        let top = -scrollState.streamOrigin.y
        return places.middle(of: ids, shown: top...(top + scrollState.viewportHeight))
        #else
        return nil
        #endif
    }

    /// A click that picks, unless it's the end of a box drag.
    private func clickPick(_ id: String, range: [String]?) {
        guard Date() >= quietUntil else { return }
        togglePick(id, range: range)
    }

    #if os(macOS)
    /// A drag over the stream: one that starts on empty space picks every entry its box touches as it moves, with what
    /// was picked before when Shift or Cmd was held as it started, as the web's `useBoxSelect`.
    private func startOrDragBox(_ drag: DragGesture.Value, ids: [String], batchMembers: [String: [String]]) {
        guard chromeVisibility.showDayBadges, !boxRefused else { return }
        if box == nil {
            let start = CGPoint(x: drag.startLocation.x - scrollState.streamOrigin.x, y: drag.startLocation.y - scrollState.streamOrigin.y)
            guard !places.isSolid(start, among: ids) else { boxRefused = true; return }
            box = PickBox(start: start, end: start, before: PickKeys.adding ? picked : [])
        }
        dragBox(to: drag.location, ids: ids, batchMembers: batchMembers)
    }

    /// Moves the box's far corner to the pointer (in the scroll view's space) and picks what it touches.
    private func dragBox(to pointer: CGPoint, ids: [String], batchMembers: [String: [String]]) {
        guard var b = box else { return }
        boxPointer = pointer
        b.end = CGPoint(x: pointer.x - scrollState.streamOrigin.x, y: pointer.y - scrollState.streamOrigin.y)
        box = b
        let rect = b.rect
        var next = b.before
        for id in ids where places.rows[id]?.intersects(rect) == true {
            if let members = batchMembers[id] { next.formUnion(members) } else { next.insert(id) }
        }
        picked = next
    }

    private func endBox() {
        if box != nil {
            quietUntil = Date().addingTimeInterval(0.3)
            streamFocused = true
        }
        box = nil
        boxPointer = nil
        boxRefused = false
    }

    /// A click on empty space stops picking, as the web's, and gives the stream the keys.
    private func clickEmpty() {
        guard Date() >= quietUntil else { return }
        picked = []
        streamFocused = true
    }
    #endif

    /// Goes to a place on the rail (0 at the top, 1 at the foot), the entry at `index`: drawing it first if it's past
    /// those drawn, placed as far down the view as the place is down the rail, so the top and the foot of the rail are
    /// the top and the foot of the journal.
    private func railGo(_ to: Double, index: Int, all: [StreamItem], visible: [StreamItem], proxy: ScrollViewProxy) {
        guard !all.isEmpty, index >= 0 else { return }
        let id = all[index].card.id
        let anchor = UnitPoint(x: 0, y: to)
        let need = chat ? all.count - index : index + 1
        if need > shown {
            shown = min(all.count, need + Self.pageSize / 2)
            DispatchQueue.main.async { withAnimation(nil) { proxy.scrollTo(id, anchor: anchor) } }
        } else {
            withAnimation(nil) { proxy.scrollTo(id, anchor: anchor) }
        }
    }

    /// Picks or unpicks an entry; with `range` (the entries in order, for a Shift-click), every one from the last picked
    /// to it, as the web's.
    private func togglePick(_ id: String, range: [String]? = nil) {
        if let range, let last = pickedLast, let a = range.firstIndex(of: last), let b = range.firstIndex(of: id) {
            for i in min(a, b)...max(a, b) { picked.insert(range[i]) }
        } else if picked.contains(id) {
            picked.remove(id)
        } else {
            picked.insert(id)
        }
        pickedLast = id
    }

    private func createTemplate() {
        let canCreate = !model.viewOnly && (filter.vaultId.flatMap { model.vault($0).map { isWriteOrImportTarget($0, lockedVaults: model.lockedVaults) } } ?? true)
        guard canCreate else { return }
        let targetVaultId = filter.vaultId ?? model.quickNotesVault?.id
        let tags = filter.tagId.map { [$0] } ?? []
        let isTodo = filter.effectiveType == .todo
        let targetWindow = window
        model.perform { repo in
            let card = try await repo.createEntry(
                todo: isTodo,
                title: "",
                content: Doc.empty,
                tags: tags,
                vaultId: targetVaultId,
                extra: ["template": true]
            )
            await MainActor.run { targetWindow.openEntry = card.id }
        }
    }

    @ToolbarContentBuilder
    private func toolbar(all: [String]) -> some ToolbarContent {
        let chrome = chromeVisibility
        if !picked.isEmpty {
            // Picking, as the web's: Select all and Done in place of the page's buttons.
            ToolbarItemGroup(placement: .primaryAction) {
                Button("Select all") { picked = Set(all) }.help("Select all (⌘A)")
                Button("Done") { picked = [] }.buttonStyle(.bordered)
            }
        } else if lockedVault != nil || currentSpaceVault?.isWithheld == true {
            // When locked or withheld, hide all non-working buttons (Search, View only, Calls, Notify, ⋯).
            ToolbarItemGroup(placement: .primaryAction) {
                SyncBadge()
            }
        } else {
        #if os(iOS)
        if let vault = liveSharedVault, chrome.showSpaceMenuRoomInfo, !searching {
            ToolbarItem(placement: .principal) {
                Button { showRoomInfo = true } label: {
                    VStack(spacing: 1) {
                        Text(title)
                            .font(.headline)
                            .foregroundStyle(Theme.text)
                            .lineLimit(1)
                        let sub = Presence.sharedHeaderSubtitle(vault: vault, presence: model.presence.presence(for: vault.id))?.label ?? "\(vault.members ?? 1) members"
                        Text(sub)
                            .font(.caption2)
                            .foregroundStyle(Theme.muted)
                            .lineLimit(1)
                    }
                }
                .buttonStyle(.plain)
            }
        }
        #endif
        ToolbarItemGroup(placement: .primaryAction) {
            PageStatus(eye: !chrome.showFeedNewsroom)
            if chrome.showHeaderRefreshFeedButton {
                Button {
                    refreshFeedView()
                } label: {
                    Label("Refresh feed", systemImage: "arrow.clockwise")
                }
                .disabled(refreshingFeed)
                .help("Refresh feed")
            }
            if chrome.showHeaderFeedSettingsButton {
                Button {
                    window.openFeedSettings = true
                    window.page = .settings
                } label: {
                    Label("Feed settings", systemImage: "gearshape")
                }
                .help("Feed algorithm settings")
            }
            if chrome.showHeaderAiSessionBadge, model.isFeatureEnabled(FeatureFlags.aiMcp), let vault = openReadableVault {
                AiSessionBadge(vault: vault)
            }
            if chrome.showHeaderLockButton, let vault = currentSpaceVault {
                Button {
                    model.lockNow(vault.id)
                    model.say("Space locked")
                } label: {
                    Label("Lock space", systemImage: "lock")
                }
                .help("Lock this space")
            }
            let isCompactPhone: Bool = {
                #if os(iOS)
                sizeClass == .compact
                #else
                false
                #endif
            }()
            let canCall = chrome.showHeaderCallButtons && !model.viewOnly && (openReadableVault?.canPost ?? false) && model.isFeatureEnabled(FeatureFlags.calls)
            let hasActiveCall = openReadableVault.map { model.calls.activeCall(inVault: $0.id) != nil } ?? false
            if let vault = openReadableVault, canCall, !isCompactPhone || hasActiveCall {
                if model.calls.canShowVoiceRoom(for: vault, meetingsEnabled: model.isFeatureEnabled(FeatureFlags.meetings)) {
                    Button {
                        Task { await model.calls.startVoiceRoom(in: vault, roomName: "Lounge", model: model) }
                    } label: {
                        Label("Voice room", systemImage: "headphones")
                    }
                    .help("Drop into voice room (no ringing)")
                }
                Button {
                    Task { await model.calls.startCall(in: vault, kind: .voice, model: model) }
                } label: {
                    Label("Voice call", systemImage: "phone")
                }
                .help(vault.chat?.telegram != nil || (vault.members ?? 1) <= 1 ? "Start voice call with invite link" : "Start voice call")
                Button {
                    Task { await model.calls.startCall(in: vault, kind: .video, model: model) }
                } label: {
                    Label("Video call", systemImage: "video")
                }
                .help(vault.chat?.telegram != nil || (vault.members ?? 1) <= 1 ? "Start video call with invite link" : "Start video call")
                if model.isFeatureEnabled(FeatureFlags.meetings), !model.calls.isInCall {
                    Button {
                        if let activeCall = model.calls.activeCall(inVault: vault.id) {
                            model.calls.openGreenRoom(.join(call: activeCall, initialVideo: activeCall.kind == .video))
                        } else {
                            model.calls.openGreenRoom(.start(vault: vault, kind: .video))
                        }
                    } label: {
                        Label("Call lobby preview", systemImage: "slider.horizontal.3")
                    }
                    .help("Preview mic, camera & waiting room before calling")
                }
            }
            if let vault = liveSharedVault, !isCompactPhone {
                if chrome.showHeaderNotifyButton {
                    let silenced = vault.notify?.isMuted() ?? false
                    Button { showNotify = true } label: {
                        Label("Notifications", systemImage: silenced ? "bell.slash" : "bell")
                    }
                    .help("Notifications: \(vault.notify?.describe() ?? "All messages")")
                }
                if chrome.showSpaceMenuRoomInfo {
                    Button { showRoomInfo.toggle() } label: {
                        #if os(macOS)
                        HStack(spacing: 4) {
                            Image(systemName: "person.2")
                            Text("\(vault.members ?? 1)")
                                .font(.caption.weight(.medium))
                                .monospacedDigit()
                        }
                        #else
                        Label("About this space", systemImage: "info.circle")
                        #endif
                    }
                    .help("Room info: members, quick actions and settings")
                    #if os(macOS)
                    .popover(isPresented: $showRoomInfo, arrowEdge: .bottom) {
                        RoomInfoPopoverView(
                            vault: vault,
                            presence: model.presence.presence(for: vault.id),
                            members: model.spaceMembersByVault[vault.id] ?? [],
                            onDismiss: { showRoomInfo = false },
                            onOpenNotify: { showNotify = true },
                            onOpenSettings: { showRoomSettings = true }
                        )
                    }
                    #endif
                }
            }
            if lockedVault == nil && !searching {
                Button { searching = true } label: { Label("Search", systemImage: "magnifyingglass") }
                    .keyboardShortcut("/", modifiers: [])
            }
            if chrome.showHeaderSpaceMenu, let vaultId = filter.vaultId, !filter.across {
                let compactShared = isCompactPhone && liveSharedVault != nil
                SpaceMenuButton(
                    vaultId: vaultId,
                    here: filter.archived ? .archive : nil,
                    includeCalls: isCompactPhone && canCall && !hasActiveCall,
                    onNotify: (compactShared && chrome.showSpaceMenuNotify) ? { showNotify = true } : nil,
                    onRoomInfo: (compactShared && chrome.showSpaceMenuRoomInfo) ? { showRoomInfo = true } : nil,
                    onSyncFeeds: chrome.showSpaceMenuSyncFeeds ? { syncFeedSpace(vaultId: vaultId) } : nil,
                    syncingFeeds: syncingFeeds
                )
            }
        }
        }
    }

    struct DayGroup {
        var id: String
        var day: String
        var units: [MediaEntry.StreamUnit]
    }

    private func groups(_ items: [StreamItem]) -> [DayGroup] {
        var byDay: [(day: String, items: [StreamItem])] = []
        for item in items {
            if byDay.last?.day == item.day {
                byDay[byDay.count - 1].items.append(item)
            } else {
                byDay.append((item.day, [item]))
            }
        }
        return byDay.enumerated().map { idx, entry in
            let units = MediaEntry.groupBatches(entry.items)
            let leadId = units.first?.id ?? "\(idx)"
            return DayGroup(id: "\(entry.day)#\(leadId)", day: entry.day, units: units)
        }
    }

    private func batchMaps(for groups: [DayGroup]) -> (leadByCard: [String: String], membersByLead: [String: [String]]) {
        var leadByCard: [String: String] = [:]
        var membersByLead: [String: [String]] = [:]
        for g in groups {
            for unit in g.units {
                if case .batch(_, let its) = unit, let lead = its.first?.card.id {
                    let ids = its.map(\.card.id)
                    membersByLead[lead] = ids
                    for cid in ids { leadByCard[cid] = lead }
                }
            }
        }
        return (leadByCard, membersByLead)
    }
}

/// A day's badge over its entries, pinned under the title bar while they scroll past. Pressing it narrows the journal
/// to that day, or back.
struct DayBadge: View {
    @Environment(AppModel.self) private var model
    let day: String
    let sort: StreamFilter.Sort
    let pick: (String) -> Void

    /// What a day (or a group sort's tag) is called, on its badge and on the rail.
    static func label(_ day: String, sort: StreamFilter.Sort, model: AppModel) -> String {
        if case .group = sort { return model.card(day)?.displayTitle ?? "No tag" }
        if day.isEmpty { return "No due date" }
        return DateKey.relativeDay(day, today: model.today)
    }

    var body: some View {
        let label = Self.label(day, sort: sort, model: model)
        HStack {
            Spacer()
            Button { if DateKey.isKey(day) { pick(day) } } label: {
                Text(label)
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(Theme.muted)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 2)
                    .background(Capsule().fill(Theme.sunken).shadow(color: .black.opacity(0.08), radius: 2, y: 1))
            }
            .buttonStyle(.plain)
            Spacer()
        }
        .padding(.top, 14)
    }
}

struct EmptyJournal: View {
    @Environment(AppModel.self) private var model
    @Environment(WindowState.self) private var window
    let filter: StreamFilter
    let searching: Bool
    var isFeedSpace: Bool = false
    var isAllFeeds: Bool = false
    var isFeedNarrowed: Bool = false

    var body: some View {
        // In a space that's only read, there's no box below to write in.
        let vault = filter.vaultId.flatMap { model.vault($0) }
        let feedSpace = isFeedSpace || (vault?.isFeedSpace == true && !filter.archived && !filter.template && !filter.reminder)
        let allFeeds = isAllFeeds || filter.feeds
        let writes = vault?.canPost ?? true
        let narrowed = (feedSpace || allFeeds) ? isFeedNarrowed : filter.isNarrowed
        let desc: String = {
            if searching { return "Try other words." }
            if feedSpace {
                if narrowed { return "No feed posts match the current filters." }
                return "No feed posts yet. Add or sync a feed source in this space’s settings to start reading."
            }
            if allFeeds {
                if narrowed { return "No feed posts match the current filters." }
                return "No feed posts yet. Create a Feed Space from + New space → From a feed source to subscribe to PTT, Dcard, RSS, or social feeds."
            }
            if filter.reminder {
                if filter.has != nil || filter.when != nil || filter.tagId != nil {
                    return "No scheduled messages or reminders match these filters."
                }
                return "No scheduled messages or reminders yet. Right-click or long-press any entry to set a reminder, or right-click Send to schedule a message."
            }
            if filter.isNarrowed { return "No entries match this filter." }
            return writes ? "Write a note below, or [] for a todo." : "What’s written in this space shows here."
        }()
        ContentUnavailableView {
            Label(
                searching ? "Nothing found" : narrowed ? "Nothing here" : "Nothing yet",
                systemImage: searching ? "magnifyingglass" : ((feedSpace || allFeeds) ? "newspaper" : "text.bubble"))
        } description: {
            Text(desc)
        } actions: {
            if feedSpace, !narrowed, !searching, !model.viewOnly, let vault, vault.isAdmin {
                Button("Manage feed sources") {
                    window.page = .spaceSettings(vault.id)
                    window.spaceSettingsRoute = .feeds
                }
            }
        }
        .padding(.top, 60)
    }
}

/// Compact search field placed in the navigation/title bar while in-page search is active, matching web `PageSearch`.
/// Esc clears a non-empty query first, then closes the search field.
struct PageSearchField: View {
    @Binding var query: String
    var placeholder = "Search"
    let close: () -> Void
    @FocusState private var focused: Bool

    var body: some View {
        HStack(spacing: 6) {
            Image(systemName: "magnifyingglass")
                .font(.subheadline)
                .foregroundStyle(Theme.muted)
                .accessibilityHidden(true)
            TextField(placeholder, text: $query)
                .textFieldStyle(.plain)
                .font(.subheadline)
                .focused($focused)
                .onSubmit {}
                .onKeyPress(.escape) {
                    if !query.isEmpty {
                        query = ""
                    } else {
                        close()
                    }
                    return .handled
                }
            Button(action: close) {
                Image(systemName: "xmark.circle.fill")
                    .font(.subheadline)
                    .foregroundStyle(Theme.muted)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Close search")
        }
        .padding(.horizontal, 10)
        .frame(minHeight: 30)
        #if os(macOS)
        .frame(minWidth: 200, maxWidth: 340)
        #else
        .frame(maxWidth: .infinity)
        #endif
        .background(Capsule().fill(Theme.surface).stroke(focused ? Theme.accent : Theme.line))
        .onAppear { focused = true }
    }
}

private struct PageSearchBarModifier: ViewModifier {
    @Binding var isPresented: Bool
    let allowed: Bool
    @Binding var query: String
    let placeholder: String

    func body(content: Content) -> some View {
        content.toolbar {
            if isPresented && allowed {
                ToolbarItem(placement: .principal) {
                    PageSearchField(query: $query, placeholder: placeholder) {
                        isPresented = false
                        query = ""
                    }
                }
            }
        }
    }
}

extension View {
    /// Replaces the navigation bar's principal title area with an inline search field while `isPresented && when`.
    func pageSearchBar(isPresented: Binding<Bool>, when allowed: Bool = true, query: Binding<String>, placeholder: String) -> some View {
        modifier(PageSearchBarModifier(isPresented: isPresented, allowed: allowed, query: query, placeholder: placeholder))
    }
}

/// In the writing box's place while view only is on, as the web's: says so, with a way back to writing.
struct ViewOnlyBar: View {
    @Environment(AppModel.self) private var model

    var body: some View {
        HStack(spacing: 10) {
            Image(systemName: "eye").font(.system(size: 17)).foregroundStyle(Theme.muted)
            Text("View only. Entries can be read and copied, not changed.").foregroundStyle(Theme.muted)
            Spacer(minLength: 8)
            Button("Turn off") { model.viewOnly = false }.buttonStyle(.borderless)
        }
        .entryBodyFont()
        .padding(.horizontal, 14).padding(.vertical, 10)
        .background(RoundedRectangle(cornerRadius: 20).fill(Theme.surface))
        .overlay(RoundedRectangle(cornerRadius: 20).stroke(Theme.line))
        .frame(maxWidth: 720)
        .padding(.horizontal, 12).padding(.bottom, 8)
    }
}

/// An entry's row in the journal: on macOS, double-clicking empty space beside a bubble starts selection mode
/// (single-click toggles once already selecting; Shift/Cmd-click always selects), with trailing pick circles overlaid
/// only while picking so bubble width never shifts.
struct PickRow<Content: View>: View {
    let picked: Bool
    let picking: Bool
    let pick: (_ shift: Bool) -> Void
    @ViewBuilder let content: () -> Content

    var body: some View {
        #if os(macOS)
        HStack(alignment: .center, spacing: 10) {
            if picking {
                Button { pick(NSEvent.modifierFlags.contains(.shift)) } label: {
                    ZStack {
                        Circle().fill(picked ? Theme.accent : Theme.bg)
                        Circle().strokeBorder(picked ? Theme.accent : Theme.muted, lineWidth: 2)
                        if picked { Image(systemName: "checkmark").font(.system(size: 10, weight: .bold)).foregroundStyle(Theme.onAccent) }
                    }
                    .frame(width: 20, height: 20)
                }
                .buttonStyle(.plain)
                .help("Select (Shift-click for a range)")
                .accessibilityLabel(picked ? "Unselect" : "Select")
            }
            content()
                .frame(maxWidth: .infinity, alignment: .leading)
        }
        .contentShape(Rectangle())
        .onTapGesture(count: 2) {
            if !picking { pick(false) }
        }
        .onTapGesture {
            let flags = NSEvent.modifierFlags
            if picking || flags.contains(.shift) || flags.contains(.command) {
                pick(flags.contains(.shift))
            }
        }
        #else
        content()
        #endif
    }
}

/// Centered "N unread messages" separator shown above the first unread entry when entering a space.
private struct UnreadDividerView: View {
    let label: String

    var body: some View {
        HStack(spacing: 10) {
            Rectangle().fill(Theme.accent.opacity(0.35)).frame(height: 1)
            Text(label)
                .font(.caption.weight(.semibold))
                .foregroundStyle(Theme.accent)
                .lineLimit(1)
                .fixedSize(horizontal: true, vertical: false)
                .padding(.horizontal, 10)
                .padding(.vertical, 3)
                .background(Capsule().fill(Theme.accentSoft))
                .layoutPriority(1)
            Rectangle().fill(Theme.accent.opacity(0.35)).frame(height: 1)
        }
        .padding(.vertical, 6)
        .accessibilityElement(children: .combine)
        .accessibilityLabel(label)
    }
}

/// Live typing indicator row shown right above the journal composer.
private struct TypingIndicatorBar: View {
    let label: String

    var body: some View {
        HStack(spacing: 6) {
            HStack(spacing: 3) {
                ForEach(0..<3, id: \.self) { _ in
                    Circle()
                        .fill(Theme.accent.opacity(0.75))
                        .frame(width: 4, height: 4)
                }
            }
            Text(label)
                .font(.caption)
                .foregroundStyle(Theme.muted)
                .lineLimit(1)
            Spacer(minLength: 0)
        }
        .frame(maxWidth: 720)
        .padding(.horizontal, 20)
        .padding(.vertical, 3)
        .accessibilityLabel(label)
    }
}

/// The round button back to the end the journal opens at, as the web's `ScrollJump`.
struct ScrollJump: View {
    let down: Bool
    let jump: () -> Void

    var body: some View {
        Button(action: jump) {
            Image(systemName: down ? "arrow.down" : "arrow.up")
                .font(.system(size: 15, weight: .semibold))
                .foregroundStyle(Theme.muted)
                .frame(width: 38, height: 38)
                .background(Circle().fill(Theme.surface))
                .overlay(Circle().stroke(Theme.line))
                .shadow(color: .black.opacity(0.1), radius: 5, y: 2)
        }
        .buttonStyle(.plain)
        .help(down ? "Scroll to bottom" : "Scroll to top")
        .accessibilityLabel(down ? "Scroll to bottom" : "Scroll to top")
    }
}

/// Whether the journal was at its newest entries before the window's height changed, and the wait for it to stop.
struct BeforeResize {
    var height: CGFloat = 0
    var atEnd = false
    var settle: Task<Void, Never>?
}

/// Non-observable scroll-frame geometry & resize state so 60–120Hz scroll updates never invalidate `JournalView.body`.
@MainActor
final class JournalScrollState {
    var streamOrigin: CGPoint = .zero
    var viewportHeight: CGFloat = 0
    var beforeResize = BeforeResize()
    var isScrolling = false
}

/// Non-observable scroll-frame bookkeeping so geometry updates don't re-evaluate `JournalView.body`.
@MainActor
final class BottomPinState {
    private(set) var pinnedToBottom = true
    private var lastContentHeight: CGFloat = 0
    private var lastVisibleHeight: CGFloat = 0
    /// Accumulates content growth and viewport shrink across multi-frame animations until `scrollSoon` catches up.
    private(set) var pendingDelta: CGFloat = 0

    func step(
        metrics: BottomPinMetrics,
        chat: Bool,
        settled: Bool,
        isScrolling: Bool,
        tolerance: CGFloat,
        minGrowth: CGFloat
    ) -> Bool {
        let grew = lastContentHeight > 0 ? max(0, metrics.contentHeight - lastContentHeight) : 0
        let shrank = lastVisibleHeight > 0 ? max(0, lastVisibleHeight - metrics.visibleHeight) : 0
        let delta = grew + shrank
        if isScrolling { pendingDelta = 0 }
        let totalDelta = pendingDelta + delta
        let shouldPin = chat && settled && !isScrolling && pinnedToBottom
            && delta > minGrowth
            && metrics.distanceFromBottom <= tolerance + totalDelta
        if shouldPin {
            pendingDelta = totalDelta
        } else if metrics.distanceFromBottom <= tolerance {
            pendingDelta = 0
        }
        lastContentHeight = metrics.contentHeight
        lastVisibleHeight = metrics.visibleHeight
        pinnedToBottom = shouldPin || metrics.distanceFromBottom <= tolerance
        return shouldPin
    }
}

struct BottomPinMetrics: Equatable, Sendable {
    let distanceFromBottom: CGFloat
    let contentHeight: CGFloat
    let visibleHeight: CGFloat
}

extension BottomPinMetrics {
    init(_ geometry: ScrollGeometry) {
        self.init(
            distanceFromBottom: max(0, geometry.contentSize.height - geometry.visibleRect.maxY),
            contentHeight: geometry.contentSize.height,
            visibleHeight: geometry.visibleRect.height
        )
    }
}

/// Reusable templates laid out as a gallery of cards instead of dated chat bubbles.
private struct TemplateGalleryView: View {
    @Environment(AppModel.self) private var model
    #if os(iOS)
    @Environment(\.horizontalSizeClass) private var sizeClass
    #endif
    let cards: [Card]
    let filter: StreamFilter
    let searching: Bool
    let onNewTemplate: () -> Void

    private var columns: [GridItem] {
        #if os(iOS)
        if sizeClass == .compact {
            return [GridItem(.flexible(), spacing: 12, alignment: .top)]
        }
        #endif
        return [
            GridItem(.flexible(), spacing: 12, alignment: .top),
            GridItem(.flexible(), spacing: 12, alignment: .top),
        ]
    }

    var body: some View {
        let narrowed = filter.with { $0.template = false }.isNarrowed
        let canCreate = !model.viewOnly && (filter.vaultId.flatMap { model.vault($0).map { isWriteOrImportTarget($0, lockedVaults: model.lockedVaults) } } ?? true)
        if cards.isEmpty && model.loaded {
            ContentUnavailableView {
                Label(
                    searching ? "No templates found" : narrowed ? "No matching templates" : "No templates yet",
                    systemImage: searching ? "magnifyingglass" : "doc.on.doc"
                )
            } description: {
                Text(
                    searching
                        ? "Try other words."
                        : narrowed
                            ? "Take a filter off above, or pick another."
                            : "Save reusable checklists, meeting notes, or daily plans as templates to start from in one tap."
                )
            } actions: {
                if canCreate && !searching && !narrowed {
                    Button(action: onNewTemplate) {
                        Label("New template", systemImage: "plus")
                    }
                    .prominentOnAccent()
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    HStack(spacing: 10) {
                        Text(cards.count == 1 ? "1 template" : "\(cards.count.formatted()) templates")
                            .font(.subheadline)
                            .foregroundStyle(Theme.muted)
                        Spacer()
                        if canCreate {
                            Button(action: onNewTemplate) {
                                Label("New template", systemImage: "plus")
                                    .font(.subheadline.weight(.medium))
                                    .padding(.horizontal, 10)
                                    .padding(.vertical, 5)
                                    .background(Capsule().fill(Theme.accentSoft))
                                    .foregroundStyle(Theme.accent)
                            }
                            .buttonStyle(.plain)
                            .help("Create a new template")
                        }
                    }
                    LazyVGrid(columns: columns, alignment: .leading, spacing: 12) {
                        ForEach(cards) { card in
                            TemplateCardView(card: card)
                        }
                    }
                }
                .padding(16)
                .frame(maxWidth: 820, alignment: .leading)
                .frame(maxWidth: .infinity)
            }
        }
    }
}

/// One template card in the Templates gallery: title, body preview, tags, checklist count, space badge, and Use action.
private struct TemplateCardView: View {
    @Environment(AppModel.self) private var model
    @Environment(WindowState.self) private var window
    let card: Card

    private var previewText: String {
        let lines = Doc.previewLines(card.content, titleOf: model.index.titleOf, hidden: .mask)
            .map { $0.trimmingCharacters(in: .whitespaces) }
            .filter { !$0.isEmpty }
        let bodyLines: ArraySlice<String> = card.title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            ? lines.dropFirst()
            : lines[...]
        return bodyLines.prefix(5).joined(separator: "\n")
    }

    var body: some View {
        let tags = model.index.resolveTags(model.index.tagGroups.order(card.tags))
        let checklist = Doc.checklistProgress(card.content)
        let canUse = !model.viewOnly && !card.deleted && (model.vault(card.vaultId).map { isWriteOrImportTarget($0, lockedVaults: model.lockedVaults) } ?? true)
        let fill: Color = card.color.map { Theme.tint($0).opacity(0.12) } ?? Theme.surface
        let stroke: Color = card.color.map { Theme.tint($0).opacity(0.45) } ?? Theme.line
        VStack(alignment: .leading, spacing: 10) {
            VStack(alignment: .leading, spacing: 6) {
                HStack(alignment: .top, spacing: 6) {
                    if card.type == .todo {
                        Image(systemName: "checkmark.circle")
                            .font(.subheadline)
                            .foregroundStyle(Theme.accent)
                            .padding(.top, 2)
                    }
                    Text(card.displayTitle)
                        .font(.headline)
                        .foregroundStyle(Theme.text)
                        .lineLimit(2)
                        .multilineTextAlignment(.leading)
                }
                if !previewText.isEmpty {
                    Text(previewText)
                        .font(.callout)
                        .foregroundStyle(Theme.muted)
                        .lineLimit(5)
                        .multilineTextAlignment(.leading)
                }
            }
            Spacer(minLength: 0)
            if !tags.isEmpty {
                FlowLayout(spacing: 5) {
                    ForEach(tags) { tag in TagChip(tag: tag) }
                }
            }
            HStack(spacing: 8) {
                if let progress = checklist {
                    Label("\(progress.done)/\(progress.total)", systemImage: "checklist")
                        .font(.caption)
                        .monospacedDigit()
                        .foregroundStyle(Theme.muted)
                }
                VaultLabel(card: card)
                    .font(.caption)
                    .foregroundStyle(Theme.muted)
                Spacer(minLength: 4)
                if canUse {
                    Button {
                        model.startFrom(card, window: window)
                    } label: {
                        Label("Use", systemImage: "doc.on.doc")
                            .font(.caption.weight(.semibold))
                            .padding(.horizontal, 10)
                            .padding(.vertical, 5)
                            .background(Capsule().fill(Theme.accentSoft))
                            .foregroundStyle(Theme.accent)
                    }
                    .buttonStyle(.plain)
                    .help("Start a new entry from this template")
                }
            }
        }
        .padding(14)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(RoundedRectangle(cornerRadius: 14).fill(fill))
        .overlay(RoundedRectangle(cornerRadius: 14).stroke(stroke, lineWidth: 1))
        .contentShape(RoundedRectangle(cornerRadius: 14))
        .onTapGesture { window.openEntry = card.id }
        .contextMenu {
            if canUse {
                Button { model.startFrom(card, window: window) } label: {
                    Label("Use this template", systemImage: "doc.on.doc")
                }
            }
            Button { window.openEntry = card.id } label: {
                Label(model.canEdit(card) ? "Edit" : "Open", systemImage: model.canEdit(card) ? "pencil" : "arrow.up.forward.square")
            }
            if !model.viewOnly && model.canWrite(card) {
                Button { model.saveAsTemplate(card) } label: {
                    Label("Duplicate", systemImage: "plus.square.on.square")
                }
            }
            if model.canManage(card) {
                Divider()
                Button(role: .destructive) { model.trash([card.id]) } label: {
                    Label("Move to Trash", systemImage: "trash")
                }
            }
        }
    }
}
