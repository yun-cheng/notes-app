import Foundation
import NotesKit
import SwiftUI
import UniformTypeIdentifiers
#if os(macOS)
import AppKit
#else
import UIKit
#endif

// MARK: - Helpers

enum FeedClipboard {
    static func copy(_ text: String) {
        #if os(macOS)
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
        #else
        UIPasteboard.general.string = text
        #endif
    }
}

struct OpmlFileDocument: FileDocument {
    static var opmlContentTypes: [UTType] {
        var types: [UTType] = [.xml, .plainText]
        if let opml = UTType(filenameExtension: "opml") {
            types.insert(opml, at: 0)
        }
        return types
    }
    static var readableContentTypes: [UTType] { opmlContentTypes }
    var text: String

    init(text: String) {
        self.text = text
    }

    init(configuration: ReadConfiguration) throws {
        if let data = configuration.file.regularFileContents,
           let str = String(data: data, encoding: .utf8) {
            self.text = str
        } else {
            self.text = ""
        }
    }

    func fileWrapper(configuration: WriteConfiguration) throws -> FileWrapper {
        FileWrapper(regularFileWithContents: Data(text.utf8))
    }
}

/// The three kinds of AI summary that are turned on board by board.
private enum BoardAiKind: String {
    case digest, post, comments

    /// Whether turning boards on changed nothing as 40 are chosen already (`FeedDigest.noMoreSources`).
    func hasNoRoom(from before: FeedTasteProfile, to after: FeedTasteProfile) -> Bool {
        let (old, new) = (boards(before), boards(after))
        return FeedDigest.noRoomForSources(before: old, after: (new.enabled == true, new.sources ?? []))
    }

    private func boards(_ profile: FeedTasteProfile) -> (enabled: Bool?, sources: [String]?) {
        switch self {
        case .digest: (profile.autoDigest, profile.autoDigestSources)
        case .post: (profile.autoSummarizePosts, profile.autoSummarizePostSources)
        case .comments: (profile.autoSummarizeComments, profile.autoSummarizeSources)
        }
    }
}

/// A compact hub row matching Web's Grouped Space Settings (`icon` + `title` + `summary`).
struct SpaceSettingsHubRow: View {
    let icon: String
    let title: String
    let summary: String
    var tint: Color = Theme.accent

    var body: some View {
        HStack(spacing: 12) {
            Image(systemName: icon)
                .font(.system(size: 15, weight: .semibold))
                .foregroundStyle(tint)
                .frame(width: 28, height: 28)
                .background(tint.opacity(0.14), in: RoundedRectangle(cornerRadius: 7, style: .continuous))
            VStack(alignment: .leading, spacing: 2) {
                Text(title)
                    .font(.body.weight(.medium))
                    .foregroundStyle(Theme.text)
                Text(summary)
                    .font(.caption)
                    .foregroundStyle(Theme.muted)
                    .lineLimit(2)
            }
            Spacer(minLength: 0)
            #if os(macOS)
            Image(systemName: "chevron.right")
                .font(.footnote.weight(.semibold))
                .foregroundStyle(Theme.muted.opacity(0.6))
            #endif
        }
        .contentShape(Rectangle())
        .padding(.vertical, 2)
    }
}

// MARK: - Feed Sources & Sync Hub (`Sources & sync`)

struct FeedSourcesHubView: View {
    @Environment(AppModel.self) private var model
    let vaultId: String

    private enum AddTab: String, CaseIterable {
        case rss = "RSS / Web"
        case ptt = "PTT Board"
        case dcard = "Dcard"
        case advanced = "Advanced / Import"
    }

    private enum BusyAction: Equatable { case sync, pause, rotate, remove, saveFilters }

    private struct RevealedToken: Equatable {
        let title: String
        let token: String
        let pushUrl: String
    }

    private static let maxFeedsPerVault = 25
    private static let intervalOptions: [(minutes: Int, label: String)] = [
        (15, "Every 15 min"),
        (30, "Every 30 min"),
        (60, "Every hour"),
        (360, "Every 6 hours"),
    ]
    private static let platformOptions: [(id: String, label: String)] = [
        ("rss", "RSS / Website"),
        ("youtube", "YouTube"),
        ("reddit", "Reddit"),
        ("bluesky", "Bluesky"),
        ("mastodon", "Mastodon"),
        ("instagram", "Instagram"),
        ("threads", "Threads"),
        ("x", "X (Twitter)"),
        ("facebook", "Facebook"),
        ("ptt", "PTT"),
        ("dcard", "Dcard"),
    ]

    @State private var feeds: [SpaceFeedItem] = []
    @State private var loading = true
    @State private var loadError: String?
    @State private var errorMessage: String?

    @State private var adding = false
    @State private var addTab: AddTab = .rss
    @State private var rssUrl = ""
    @State private var rssLabel = ""
    @State private var rssPlatform = "rss"
    @State private var rssInterval = 30

    @State private var pttBoard = ""
    @State private var pttLabel = ""
    @State private var pttInterval = 30
    @State private var pttMinPush = 0
    @State private var pttSkipAnn = true
    @State private var pttShowAdvanced = false
    @State private var pttTags: [String] = []
    @State private var pttKeywords = ""
    @State private var pttAuthors = ""

    @State private var dcardBoards: [String] = []
    @State private var dcardCustomBoard = ""
    @State private var dcardRsshubUrl = ""
    @State private var dcardLabel = ""
    @State private var dcardInterval = 30

    @State private var pushPlatform = "instagram"
    @State private var pushLabel = ""

    @State private var submitting = false
    @State private var busyById: [String: BusyAction] = [:]
    @State private var pendingRemove: SpaceFeedItem?
    @State private var pendingRotate: SpaceFeedItem?
    @State private var revealedToken: RevealedToken?
    @State private var showCurlExample = false

    // Inline PTT filter editor
    @State private var editingFilterFeedId: String?
    @State private var editMinPush = 0
    @State private var editSkipAnn = true
    @State private var editTags: [String] = []
    @State private var editKeywords = ""
    @State private var editAuthors = ""

    // OPML import & export
    @State private var showingOpmlImporter = false
    @State private var showingOpmlExporter = false
    @State private var opmlExportDoc = OpmlFileDocument(text: "")
    @State private var opmlEntries: [OpmlFeedEntry] = []
    @State private var opmlSelectedUrls: Set<String> = []
    @State private var opmlImporting = false

    // Dcard sync prefs
    @State private var dcardPrefBoards: [String] = []
    @State private var dcardPrefCustom = ""
    @State private var dcardPrefPerBoard = 20
    @State private var dcardPrefAutoSync = 0
    @State private var dcardPrefHotLimit = 10
    @State private var savingDcardPrefs = false

    // Refetch & Clear
    @State private var refetchingAll = false
    @State private var confirmClear = false
    @State private var clearKeepPinned = true
    @State private var clearingMode: String?

    // Personal AI automation preferences (per board: Auto-digest, Post on open, Comments on open)
    @State private var aiProfile: FeedTasteProfile?
    @State private var lastConfirmedAiProfile: FeedTasteProfile?
    @State private var configuredAiSources: [FeedConfiguredSource] = []
    @State private var aiAvailable = false
    @State private var aiSavingCounts: [String: Int] = [:]
    @State private var aiSaveQueue: Task<Void, Never>?
    @State private var aiSeq = 0

    // Per-board sensitive filter state (`vault.chat.feed.sensitiveSources`)
    @State private var sensitiveSourcesLocal: [String] = []
    @State private var sensitiveSavingCounts: [String: Int] = [:]
    @State private var sensitiveSaveQueue: Task<Void, Never>?
    @State private var sensitiveSeq = 0

    private var vault: Vault? { model.vault(vaultId) }
    private var remainingSlots: Int { max(0, Self.maxFeedsPerVault - feeds.count) }
    private var cloudAiEnabled: Bool {
        vault?.allowsFeedAi == true
    }
    private var cloudAiDisabledMessage: String? {
        guard let vault else { return nil }
        if vault.isEncrypted {
            return "End-to-end encrypted spaces do not use Cloud AI summaries."
        }
        if !vault.allowsCloudTranslate {
            return "Enable Cloud AI in Privacy & AI to turn on per-board auto-digest and on-open summaries for this space."
        }
        return nil
    }
    private var activeSensitiveSettings: Vault.FeedSettings {
        Vault.FeedSettings(sensitiveSources: sensitiveSourcesLocal)
    }

    var body: some View {
        Group {
            if let vault {
                if model.lockedVaults.contains(vault.id) {
                    if vault.hidden {
                        ContentUnavailableView("Space locked", systemImage: "lock")
                    } else {
                        UnlockView(vault: vault)
                    }
                } else if !vault.isAdmin || vault.isWithheld || model.viewOnly {
                    ContentUnavailableView("Admin access required", systemImage: "lock")
                } else if vault.isEncrypted {
                    Form {
                        Section("Sources & sync") {
                            Text("Feed sources aren't available in end-to-end encrypted spaces because feeds sync on the server.")
                                .font(.callout)
                                .foregroundStyle(Theme.muted)
                        }
                    }
                    .themedForm()
                } else {
                    sourcesForm(vault)
                }
            } else {
                ContentUnavailableView("Space not found", systemImage: "questionmark.folder")
            }
        }
        .onChange(of: model.lockedVaults) { _, locked in
            revealedToken = nil
            if let v = vault, locked.contains(v.id) {
                aiSeq &+= 1
                aiSaveQueue?.cancel()
                aiSaveQueue = nil
                aiProfile = nil
                lastConfirmedAiProfile = nil
                configuredAiSources = []
                aiAvailable = false
                aiSavingCounts = [:]
                sensitiveSeq &+= 1
                sensitiveSaveQueue?.cancel()
                sensitiveSaveQueue = nil
                sensitiveSavingCounts = [:]
            }
        }
        .onChange(of: model.accountId) { _, _ in
            aiSeq &+= 1
            aiSaveQueue?.cancel()
            aiSaveQueue = nil
            aiProfile = nil
            lastConfirmedAiProfile = nil
            configuredAiSources = []
            aiAvailable = false
            aiSavingCounts = [:]
            sensitiveSeq &+= 1
            sensitiveSaveQueue?.cancel()
            sensitiveSaveQueue = nil
            sensitiveSavingCounts = [:]
            sensitiveSourcesLocal = FeedDigest.normalizeSensitiveSources(vault?.chat?.feed?.sensitiveSources)
        }
        .onChange(of: vaultId) { _, _ in
            aiSeq &+= 1
            aiSaveQueue?.cancel()
            aiSaveQueue = nil
            configuredAiSources = []
            sensitiveSeq &+= 1
            sensitiveSaveQueue?.cancel()
            sensitiveSaveQueue = nil
            sensitiveSavingCounts = [:]
            sensitiveSourcesLocal = FeedDigest.normalizeSensitiveSources(vault?.chat?.feed?.sensitiveSources)
        }
        .onChange(of: vault?.chat?.feed?.sensitiveSources) { _, next in
            if sensitiveSavingCounts.isEmpty {
                sensitiveSourcesLocal = FeedDigest.normalizeSensitiveSources(next)
            }
        }
        .onDisappear {
            aiSaveQueue?.cancel()
            aiSaveQueue = nil
            sensitiveSaveQueue?.cancel()
            sensitiveSaveQueue = nil
        }
        .navigationTitle("Sources & sync")
        #if os(iOS)
        .navigationBarTitleDisplayMode(.inline)
        #endif
    }

    @ViewBuilder
    private func sourcesForm(_ vault: Vault) -> some View {
        Form {
            if let revealed = revealedToken {
                revealedTokenSection(revealed)
            }

            Section {
                if loading {
                    HStack(spacing: 8) {
                        ProgressView()
                        Text("Loading feeds…").foregroundStyle(Theme.muted)
                    }
                } else if let loadError {
                    VStack(alignment: .leading, spacing: 6) {
                        Text(loadError).font(.callout).foregroundStyle(Theme.alert)
                        Button("Retry") { Task { await loadFeeds() } }
                        // Adding one doesn't need the list.
                        if !adding { addSourceButton }
                    }
                } else if feeds.isEmpty && !adding {
                    VStack(alignment: .leading, spacing: 6) {
                        Text("None connected").font(.subheadline.weight(.medium))
                        Text("Follow RSS feeds, blogs, or boards in this space.")
                            .font(.caption)
                            .foregroundStyle(Theme.muted)
                        addSourceButton
                            .prominentOnAccent()
                            .controlSize(.small)
                            .padding(.top, 2)
                    }
                    .padding(.vertical, 4)
                } else {
                    ForEach(feeds) { feed in
                        feedRow(feed)
                    }
                    if !adding && remainingSlots > 0 {
                        addSourceButton
                    }
                    if let disabledMsg = cloudAiDisabledMessage {
                        Text(disabledMsg)
                            .font(.caption)
                            .foregroundStyle(Theme.muted)
                    }
                }
            } header: {
                HStack {
                    Text("Feed sources")
                    Spacer()
                    Text("\(feeds.count)/\(Self.maxFeedsPerVault)")
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(Theme.muted)
                }
            }

            if adding {
                addSourceSection(vault)
            }

            if !opmlEntries.isEmpty {
                opmlSelectionSection
            }

            if hasDcardContext(vault) {
                dcardPreferencesSection(vault)
            }

            refetchAndClearSection(vault)

            FeedFetchLogsSection(vaultId: vault.id)
        }
        .themedForm()
        .task(id: "\(model.accountId):\(vaultId):\(cloudAiEnabled)") {
            resetForVault(vault)
            await loadFeedsAndAiPrefs(vault)
        }
        .fileImporter(
            isPresented: $showingOpmlImporter,
            allowedContentTypes: OpmlFileDocument.opmlContentTypes,
            allowsMultipleSelection: false
        ) { result in
            handleOpmlImportSelection(result)
        }
        .fileExporter(
            isPresented: $showingOpmlExporter,
            document: opmlExportDoc,
            contentType: .xml,
            defaultFilename: "\(vault.name)-feeds.opml"
        ) { result in
            if case .success = result {
                model.say("Exported OPML file")
            } else if case .failure(let err) = result {
                model.say(err.localizedDescription)
            }
        }
        .confirmationDialog(
            pendingRemove.map { "Remove \($0.title)?" } ?? "Remove feed?",
            isPresented: Binding(get: { pendingRemove != nil }, set: { if !$0 { pendingRemove = nil } }),
            titleVisibility: .visible
        ) {
            if let target = pendingRemove {
                Button("Confirm remove", role: .destructive) {
                    pendingRemove = nil
                    Task { await removeFeed(target) }
                }
            }
            Button("Cancel", role: .cancel) { pendingRemove = nil }
        } message: {
            Text("New posts will stop syncing. Entries already imported into this space will stay.")
        }
        .confirmationDialog(
            pendingRotate.map { "Rotate push token for \($0.title)?" } ?? "Rotate token?",
            isPresented: Binding(get: { pendingRotate != nil }, set: { if !$0 { pendingRotate = nil } }),
            titleVisibility: .visible
        ) {
            if let target = pendingRotate {
                Button("Replace old token", role: .destructive) {
                    pendingRotate = nil
                    Task { await rotateToken(target) }
                }
            }
            Button("Cancel", role: .cancel) { pendingRotate = nil }
        } message: {
            Text("The previous bridge token stops working immediately. You'll get a new one-time token to copy.")
        }
    }

    private var addSourceButton: some View {
        Button(action: startAdding) { Label("Add feed source", systemImage: "plus") }
    }

    private func hasDcardContext(_ vault: Vault) -> Bool {
        if feeds.contains(where: { $0.platform.lowercased() == "dcard" }) { return true }
        return !managedDcardBoardAliases(for: vault).isEmpty
    }

    private func resetForVault(_ vault: Vault) {
        feeds = []
        loading = true
        loadError = nil
        errorMessage = nil
        adding = false
        submitting = false
        busyById = [:]
        pendingRemove = nil
        pendingRotate = nil
        revealedToken = nil
        editingFilterFeedId = nil
        opmlEntries = []
        opmlSelectedUrls = []
        opmlImporting = false
        savingDcardPrefs = false
        refetchingAll = false
        confirmClear = false
        clearingMode = nil
        aiSaveQueue?.cancel()
        aiSaveQueue = nil
        aiSeq &+= 1
        aiProfile = nil
        lastConfirmedAiProfile = nil
        aiAvailable = false
        aiSavingCounts = [:]
        let fs = vault.chat?.feed
        dcardPrefBoards = fs?.dcardBoards ?? []
        dcardBoards = fs?.dcardBoards ?? []
        dcardPrefPerBoard = fs?.dcardPostsPerBoard ?? 20
        dcardPrefAutoSync = fs?.dcardAutoSyncMinutes ?? 0
        dcardPrefHotLimit = fs?.dcardHotPrefetchLimit ?? 0
    }

    private func startAdding() {
        errorMessage = nil
        adding = true
        if let v = vault {
            dcardBoards = v.chat?.feed?.dcardBoards ?? []
        }
    }

    @ViewBuilder
    private func revealedTokenSection(_ revealed: RevealedToken) -> some View {
        Section {
            VStack(alignment: .leading, spacing: 8) {
                HStack {
                    Label("\(revealed.title) — save this token now (shown once)", systemImage: "key.fill")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(Theme.accent)
                    Spacer()
                    Button("Done") { revealedToken = nil }
                        .font(.caption)
                        .buttonStyle(.borderless)
                }
                Text(revealed.token)
                    .font(.system(.caption, design: .monospaced))
                    .textSelection(.enabled)
                    .padding(8)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(Theme.sunken, in: RoundedRectangle(cornerRadius: 6))
                HStack(spacing: 10) {
                    Button("Copy token") {
                        FeedClipboard.copy(revealed.token)
                        model.say("Bridge token copied")
                    }
                    .prominentOnAccent()
                    .controlSize(.small)
                    Button("Copy URL") {
                        FeedClipboard.copy(revealed.pushUrl)
                        model.say("Push URL copied")
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                }
                DisclosureGroup("Example curl command", isExpanded: $showCurlExample) {
                    let cmd = """
                    curl -X POST "\(revealed.pushUrl)" \\
                      -H "Authorization: Bearer \(revealed.token)" \\
                      -H "Content-Type: application/json" \\
                      -d '{"items":[{"externalId":"demo-1","title":"Hello","text":"From bridge"}]}'
                    """
                    Text(cmd)
                        .font(.system(.caption2, design: .monospaced))
                        .textSelection(.enabled)
                        .padding(6)
                        .background(Theme.sunken, in: RoundedRectangle(cornerRadius: 6))
                }
                .font(.caption)
            }
            .padding(.vertical, 4)
        }
    }

    @ViewBuilder
    private func feedRow(_ feed: SpaceFeedItem) -> some View {
        let busyAction = busyById[feed.id]
        let isBusy = busyAction != nil
        let isPtt = feed.platform.lowercased() == "ptt"
        let isPush = feed.kind == "push"
        let skipDcardBridge = isPush && feed.platform.lowercased() == "dcard" && !(vault?.chat?.feed?.dcardBoards ?? []).isEmpty
        let sourceKey = skipDcardBridge ? "" : FeedDigest.spaceFeedSourceKey(feed)
        let isSensitive = !sourceKey.isEmpty && FeedDigest.isFeedSourceKeySensitive(sourceKey, settings: activeSensitiveSettings)
        VStack(alignment: .leading, spacing: 5) {
            HStack(spacing: 6) {
                Text(PttFeeds.platformLabel(feed.platform))
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(isPtt ? Theme.accent : Theme.text)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 2)
                    .background(isPtt ? Theme.accentSoft : Theme.sunken, in: Capsule())
                Text(feed.title)
                    .font(.subheadline.weight(.semibold))
                    .lineLimit(1)
                if isSensitive {
                    Text("Sensitive")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(Theme.alert)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 1)
                        .background(Theme.alert.opacity(0.14), in: Capsule())
                }
                if feed.paused {
                    Text("Paused")
                        .font(.caption2.weight(.semibold))
                        .foregroundStyle(Theme.muted)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 1)
                        .background(Theme.sunken, in: Capsule())
                }
                Spacer(minLength: 0)
            }
            if skipDcardBridge, let boards = vault?.chat?.feed?.dcardBoards {
                Text("Boards: \(boards.map { DcardFeeds.forumDisplayName(alias: $0) }.joined(separator: ", "))")
                    .font(.caption)
                    .foregroundStyle(Theme.accent)
            }
            if isPtt, let summary = FeedDisplay.pttFilterSummary(feed.url) {
                Text(summary)
                    .font(.caption)
                    .foregroundStyle(Theme.accent)
            }
            if let url = feed.url, !url.isEmpty {
                Text(url)
                    .font(.caption2)
                    .foregroundStyle(Theme.muted)
                    .lineLimit(1)
                    .truncationMode(.middle)
            }
            let kind = isPush ? "Push bridge" : "Every \(feed.intervalMinutes)m"
            let statusLine = "\(kind) · \(FeedDisplay.syncedAgo(feed.lastPolledAt)) · \(feed.lastItemCount) imported"
            Text(statusLine)
                .font(.caption)
                .foregroundStyle(Theme.muted)
            if !sourceKey.isEmpty {
                let pttBoard = PttFeeds.parseBoardURL(feed.url)
                let label = pttBoard.map { "PTT \($0)" } ?? feed.title
                boardControlsRow(
                    sourceKey: sourceKey,
                    boardLabel: label,
                    profile: aiAvailable ? aiProfile : nil,
                    supportsComments: FeedDigest.sourceKeySupportsComments(sourceKey)
                )
            }
            if let err = feed.lastError, !err.isEmpty {
                Text(err)
                    .font(.caption)
                    .foregroundStyle(Theme.alert)
            }

            HStack(spacing: 14) {
                if isPush {
                    Button(busyAction == .rotate ? "Rotating…" : "Rotate token") {
                        pendingRotate = feed
                    }
                    .disabled(isBusy)
                } else {
                    Button(busyAction == .sync ? "Syncing…" : "Sync") {
                        Task { await syncFeed(feed) }
                    }
                    .disabled(isBusy || feed.paused)
                }
                if isPtt && !isPush {
                    Button("Filters") {
                        if editingFilterFeedId == feed.id {
                            editingFilterFeedId = nil
                        } else {
                            let f = FeedDisplay.parsePttFeedUrlFilters(feed.url)
                            editMinPush = f.minPush
                            editSkipAnn = f.skipAnnouncements
                            editTags = f.titleTags
                            editKeywords = f.keywords.joined(separator: ", ")
                            editAuthors = f.authors.joined(separator: ", ")
                            editingFilterFeedId = feed.id
                        }
                    }
                    .disabled(isBusy)
                }
                Button(feed.paused ? "Resume" : "Pause") {
                    Task { await togglePause(feed) }
                }
                .disabled(isBusy)
                Button(busyAction == .remove ? "Removing…" : "Remove", role: .destructive) {
                    pendingRemove = feed
                }
                .disabled(isBusy)
            }
            .font(.callout)
            .buttonStyle(.borderless)

            if editingFilterFeedId == feed.id {
                inlinePttFilterEditor(feed)
            }
        }
        .padding(.vertical, 3)
    }

    @ViewBuilder
    private func inlinePttFilterEditor(_ feed: SpaceFeedItem) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Picker("Minimum push count", selection: $editMinPush) {
                ForEach(PttFeeds.minPushOptions, id: \.value) { opt in
                    Text(opt.label).tag(opt.value)
                }
            }
            Toggle("Skip pinned [公告]", isOn: $editSkipAnn)
            FlowLayout(spacing: 5) {
                ForEach(PttFeeds.commonTags, id: \.self) { tag in
                    let active = editTags.contains(tag)
                    Button {
                        if active { editTags.removeAll { $0 == tag } } else if editTags.count < 8 { editTags.append(tag) }
                    } label: {
                        Text("[\(tag)]")
                            .font(.caption.weight(active ? .semibold : .regular))
                            .padding(.horizontal, 7)
                            .padding(.vertical, 3)
                            .background(active ? Theme.accentSoft : Theme.sunken, in: Capsule())
                            .overlay(Capsule().strokeBorder(active ? Theme.accent : Theme.line, lineWidth: 1))
                    }
                    .buttonStyle(.plain)
                }
            }
            TextField("Title keywords (comma-separated, max 8)", text: $editKeywords)
                .textFieldStyle(.roundedBorder)
            TextField("Authors (comma-separated, max 12)", text: $editAuthors)
                .textFieldStyle(.roundedBorder)
            HStack {
                Button("Save filters") {
                    Task { await savePttFilters(feed) }
                }
                .prominentOnAccent()
                .controlSize(.small)
                .disabled(busyById[feed.id] != nil)
                Button("Cancel") { editingFilterFeedId = nil }
                    .buttonStyle(.borderless)
                    .foregroundStyle(Theme.muted)
            }
        }
        .padding(10)
        .background(Theme.sunken, in: RoundedRectangle(cornerRadius: 8))
    }

    @ViewBuilder
    private func addSourceSection(_ vault: Vault) -> some View {
        Section("Add feed source") {
            Picker("Source type", selection: $addTab) {
                ForEach(AddTab.allCases, id: \.self) { tab in
                    Text(tab.rawValue).tag(tab)
                }
            }
            .pickerStyle(.segmented)
            .segmentedAccentTint()
            .disabled(submitting)

            switch addTab {
            case .rss:
                TextField("Website, RSS, Atom, JSON Feed, YouTube, or Reddit URL", text: $rssUrl)
                    .autocorrectionDisabled()
                    #if os(iOS)
                    .textInputAutocapitalization(.never)
                    .keyboardType(.URL)
                    #endif
                    .onChange(of: rssUrl) { _, next in
                        let detected = FeedOpml.detectFeedPlatform(url: next)
                        if detected != "rss" { rssPlatform = detected }
                    }
                TextField("Label (optional)", text: $rssLabel)
                Picker("Platform", selection: $rssPlatform) {
                    ForEach(Self.platformOptions, id: \.id) { opt in
                        Text(opt.label).tag(opt.id)
                    }
                }
                Picker("Check frequency", selection: $rssInterval) {
                    ForEach(Self.intervalOptions, id: \.minutes) { opt in
                        Text(opt.label).tag(opt.minutes)
                    }
                }
            case .ptt:
                FlowLayout(spacing: 6) {
                    ForEach(PttFeeds.boardPresets) { preset in
                        let active = pttBoard.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == preset.board.lowercased()
                        Button {
                            pttBoard = preset.board
                            errorMessage = nil
                        } label: {
                            Text("\(preset.board) \(preset.label)")
                                .font(.caption.weight(active ? .semibold : .regular))
                                .padding(.horizontal, 8)
                                .padding(.vertical, 4)
                                .background(active ? Theme.accentSoft : Theme.sunken, in: Capsule())
                                .overlay(Capsule().strokeBorder(active ? Theme.accent : Theme.line, lineWidth: 1))
                        }
                        .buttonStyle(.plain)
                    }
                }
                TextField("PTT board name or URL (e.g. Stock, Soft_Job)", text: $pttBoard)
                    .autocorrectionDisabled()
                    #if os(iOS)
                    .textInputAutocapitalization(.never)
                    #endif
                Picker("Minimum push count", selection: $pttMinPush) {
                    ForEach(PttFeeds.minPushOptions, id: \.value) { opt in
                        Text(opt.label).tag(opt.value)
                    }
                }
                Toggle("Skip pinned [公告]", isOn: $pttSkipAnn)
                DisclosureGroup("Advanced filters (tags, keywords, authors)", isExpanded: $pttShowAdvanced) {
                    FlowLayout(spacing: 5) {
                        ForEach(PttFeeds.commonTags, id: \.self) { tag in
                            let active = pttTags.contains(tag)
                            Button {
                                if active { pttTags.removeAll { $0 == tag } } else if pttTags.count < 8 { pttTags.append(tag) }
                            } label: {
                                Text("[\(tag)]")
                                    .font(.caption.weight(active ? .semibold : .regular))
                                    .padding(.horizontal, 7)
                                    .padding(.vertical, 3)
                                    .background(active ? Theme.accentSoft : Theme.sunken, in: Capsule())
                                    .overlay(Capsule().strokeBorder(active ? Theme.accent : Theme.line, lineWidth: 1))
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    TextField("Title keywords (comma-separated, max 8)", text: $pttKeywords)
                    TextField("Authors (comma-separated, max 12)", text: $pttAuthors)
                }
                TextField("Label (optional)", text: $pttLabel)
                Picker("Check frequency", selection: $pttInterval) {
                    ForEach(Self.intervalOptions, id: \.minutes) { opt in
                        Text(opt.label).tag(opt.minutes)
                    }
                }
            case .dcard:
                Text("Select Dcard forums (up to \(DcardFeeds.maxBoards))")
                    .font(.caption)
                    .foregroundStyle(Theme.muted)
                FlowLayout(spacing: 6) {
                    ForEach(DcardFeeds.forumPresets) { preset in
                        let active = dcardBoards.contains(preset.alias)
                        Button {
                            toggleDcardBoard(preset.alias, in: &dcardBoards)
                        } label: {
                            Text(preset.name)
                                .font(.caption.weight(active ? .semibold : .regular))
                                .padding(.horizontal, 8)
                                .padding(.vertical, 4)
                                .background(active ? Theme.accentSoft : Theme.sunken, in: Capsule())
                                .overlay(Capsule().strokeBorder(active ? Theme.accent : Theme.line, lineWidth: 1))
                        }
                        .buttonStyle(.plain)
                    }
                }
                HStack {
                    TextField("Custom forum alias or dcard.tw/f/… URL", text: $dcardCustomBoard)
                        .autocorrectionDisabled()
                        #if os(iOS)
                        .textInputAutocapitalization(.never)
                        #endif
                    Button("Add") {
                        if let alias = DcardFeeds.normalizeForumAlias(dcardCustomBoard) {
                            toggleDcardBoard(alias, in: &dcardBoards, addOnly: true)
                            dcardCustomBoard = ""
                        } else {
                            errorMessage = "Enter a valid Dcard forum alias or URL."
                        }
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                }
                TextField("Self-hosted RSSHub URL (optional — leave blank for Push Bridge)", text: $dcardRsshubUrl)
                    .autocorrectionDisabled()
                    #if os(iOS)
                    .textInputAutocapitalization(.never)
                    #endif
                TextField("Label (optional)", text: $dcardLabel)
                if !dcardRsshubUrl.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    Picker("Check frequency", selection: $dcardInterval) {
                        ForEach(Self.intervalOptions, id: \.minutes) { opt in
                            Text(opt.label).tag(opt.minutes)
                        }
                    }
                }
            case .advanced:
                Picker("Push bridge platform", selection: $pushPlatform) {
                    ForEach(Self.platformOptions, id: \.id) { opt in
                        Text(opt.label).tag(opt.id)
                    }
                }
                TextField("Bridge name (optional)", text: $pushLabel)
                Divider()
                HStack(spacing: 12) {
                    Button {
                        showingOpmlImporter = true
                    } label: {
                        Label("Import OPML…", systemImage: "square.and.arrow.down")
                    }
                    .buttonStyle(.bordered)
                    .disabled(opmlImporting || remainingSlots == 0)

                    Button {
                        opmlExportDoc = OpmlFileDocument(text: FeedOpml.build(title: vault.name, feeds: feeds))
                        showingOpmlExporter = true
                    } label: {
                        Label("Export OPML", systemImage: "square.and.arrow.up")
                    }
                    .buttonStyle(.bordered)
                    .disabled(feeds.filter { $0.url != nil }.isEmpty)
                }
            }

            if let errorMessage {
                Text(errorMessage).font(.callout).foregroundStyle(Theme.alert)
            }

            HStack(spacing: 12) {
                Button(submitting ? "Adding…" : addSubmitTitle) {
                    Task { await submitAddSource(vault) }
                }
                .prominentOnAccent()
                .disabled(submitting)

                Button("Cancel") {
                    adding = false
                    errorMessage = nil
                }
                .buttonStyle(.borderless)
                .foregroundStyle(Theme.muted)
                .disabled(submitting)
            }
        }
    }

    private var addSubmitTitle: String {
        switch addTab {
        case .rss, .ptt: "Add & sync"
                case .dcard: dcardRsshubUrl.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "Create bridge" : "Add & sync"
        case .advanced: "Create bridge"
        }
    }

    @ViewBuilder
    private var opmlSelectionSection: some View {
        Section("OPML import (\(opmlSelectedUrls.count) selected · \(remainingSlots) slots left)") {
            ForEach(opmlEntries) { entry in
                let selected = opmlSelectedUrls.contains(entry.url)
                Button {
                    if selected {
                        opmlSelectedUrls.remove(entry.url)
                    } else if opmlSelectedUrls.count < remainingSlots {
                        opmlSelectedUrls.insert(entry.url)
                    }
                } label: {
                    HStack(spacing: 10) {
                        Image(systemName: selected ? "checkmark.circle.fill" : "circle")
                            .foregroundStyle(selected ? Theme.accent : Theme.muted)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(entry.title).font(.subheadline).foregroundStyle(Theme.text)
                            Text(entry.folder.map { "\($0) · \(entry.url)" } ?? entry.url)
                                .font(.caption2)
                                .foregroundStyle(Theme.muted)
                                .lineLimit(1)
                        }
                    }
                }
                .buttonStyle(.plain)
            }
            HStack {
                Button(opmlImporting ? "Importing…" : "Import selected") {
                    Task { await runOpmlImport() }
                }
                .prominentOnAccent()
                .disabled(opmlImporting || opmlSelectedUrls.isEmpty)
                Button("Cancel") {
                    opmlEntries = []
                    opmlSelectedUrls = []
                }
                .buttonStyle(.borderless)
                .foregroundStyle(Theme.muted)
                .disabled(opmlImporting)
            }
        }
    }

    @ViewBuilder
    private func dcardPreferencesSection(_ vault: Vault) -> some View {
        Section("Dcard boards & extension") {
            FlowLayout(spacing: 6) {
                ForEach(DcardFeeds.forumPresets) { preset in
                    let active = dcardPrefBoards.contains(preset.alias)
                    Button {
                        toggleDcardBoard(preset.alias, in: &dcardPrefBoards)
                    } label: {
                        Text(preset.name)
                            .font(.caption.weight(active ? .semibold : .regular))
                            .padding(.horizontal, 8)
                            .padding(.vertical, 4)
                            .background(active ? Theme.accentSoft : Theme.sunken, in: Capsule())
                            .overlay(Capsule().strokeBorder(active ? Theme.accent : Theme.line, lineWidth: 1))
                    }
                    .buttonStyle(.plain)
                }
            }
            HStack {
                TextField("Add custom Dcard forum…", text: $dcardPrefCustom)
                    .autocorrectionDisabled()
                    #if os(iOS)
                    .textInputAutocapitalization(.never)
                    #endif
                Button("Add") {
                    if let alias = DcardFeeds.normalizeForumAlias(dcardPrefCustom) {
                        toggleDcardBoard(alias, in: &dcardPrefBoards, addOnly: true)
                        dcardPrefCustom = ""
                    } else {
                        model.say("Enter a valid Dcard forum alias or URL.")
                    }
                }
                .buttonStyle(.bordered)
                .controlSize(.small)
            }
            Picker("Posts per board", selection: $dcardPrefPerBoard) {
                Text("10 posts").tag(10)
                Text("20 posts").tag(20)
                Text("30 posts").tag(30)
            }
            Picker("Background auto-sync", selection: $dcardPrefAutoSync) {
                Text("Off (manual)").tag(0)
                Text("Every 30 min").tag(30)
                Text("Every hour").tag(60)
                Text("Every 3 hours").tag(180)
            }
            Picker("Hot-post prefetch", selection: $dcardPrefHotLimit) {
                Text("Off · Passive capture only (Recommended)").tag(0)
                Text("Slow click · Top 10 visible").tag(10)
                Text("Slow click · Top 30 visible").tag(30)
            }
            #if os(iOS)
            .pickerStyle(.navigationLink)
            #endif
            Text("Getting posts needs the Notes Social Feed Bridge extension in Chrome on a computer.")
                .font(.caption)
                .foregroundStyle(Theme.muted)
            Button(savingDcardPrefs ? "Saving…" : "Save Dcard settings") {
                Task { await saveDcardPreferences(vault) }
            }
            .disabled(savingDcardPrefs)

            let managedDcardBoards = managedDcardBoardAliases(for: vault)
            if !managedDcardBoards.isEmpty {
                VStack(alignment: .leading, spacing: 8) {
                    Text("Per-board options (Dcard)")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(Theme.muted)
                    ForEach(managedDcardBoards, id: \.self) { alias in
                        let sourceKey = "dcard:\(alias.lowercased())"
                        let label = "Dcard \(DcardFeeds.forumDisplayName(alias: alias))"
                        let isSens = FeedDigest.isFeedSourceKeySensitive(sourceKey, settings: activeSensitiveSettings)
                        VStack(alignment: .leading, spacing: 4) {
                            HStack(spacing: 6) {
                                Text(label)
                                    .font(.caption.weight(.medium))
                                    .foregroundStyle(Theme.text)
                                if isSens {
                                    Text("Sensitive")
                                        .font(.caption2.weight(.semibold))
                                        .foregroundStyle(Theme.alert)
                                        .padding(.horizontal, 6)
                                        .padding(.vertical, 1)
                                        .background(Theme.alert.opacity(0.14), in: Capsule())
                                }
                            }
                            boardControlsRow(
                                sourceKey: sourceKey,
                                boardLabel: label,
                                profile: aiAvailable ? aiProfile : nil,
                                supportsComments: true
                            )
                        }
                        .padding(.vertical, 2)
                    }
                }
                .padding(.top, 4)
            }
        }
    }

    private func managedDcardBoardAliases(for vault: Vault) -> [String] {
        var seen = Set<String>()
        var out: [String] = []
        func add(_ raw: String?) {
            guard let alias = raw.flatMap({ DcardFeeds.normalizeForumAlias($0) }),
                  seen.insert(alias).inserted else { return }
            out.append(alias)
        }
        for alias in vault.chat?.feed?.dcardBoards ?? [] { add(alias) }
        for card in model.index.live where card.vaultId == vault.id && card.type != .tag && !card.deleted && !card.archived && !card.template {
            if let f = card.feed, f.platform.lowercased() == "dcard" {
                add(f.dcardForum ?? DcardFeeds.parsePostURL(f.url)?.forum)
            }
        }
        for key in sensitiveSourcesLocal where key.hasPrefix("dcard:") {
            add(String(key.dropFirst(6)))
        }
        return out
    }

    @ViewBuilder
    private func boardControlsRow(
        sourceKey: String,
        boardLabel: String,
        profile: FeedTasteProfile?,
        supportsComments: Bool
    ) -> some View {
        let normKey = FeedDigest.normalizeSourceKey(sourceKey)
        // Use exact key membership on the toggle pill so a bare-platform entry (e.g. `"dcard"`) doesn't invert clicking a specific board.
        let isExplicitSens = sensitiveSourcesLocal.contains(normKey)
        let sensSaving = (sensitiveSavingCounts[normKey] ?? 0) > 0

        FlowLayout(spacing: 6, fits: true) {
            Button {
                toggleBoardSensitive(sourceKey: sourceKey, boardLabel: boardLabel)
            } label: {
                Text(isExplicitSens ? "Sensitive" : "Mark sensitive")
                    .font(.caption2.weight(isExplicitSens ? .semibold : .regular))
                    .foregroundStyle(isExplicitSens ? Theme.alert : Theme.muted)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
                    .background(isExplicitSens ? Theme.alert.opacity(0.14) : Theme.sunken, in: Capsule())
                    .overlay(Capsule().strokeBorder(isExplicitSens ? Theme.alert : Theme.line, lineWidth: 1))
            }
            .buttonStyle(.plain)
            .disabled(sensSaving || model.viewOnly)
            .accessibilityLabel("\(isExplicitSens ? "Unmark" : "Mark") \(boardLabel) as sensitive")
            .accessibilityAddTraits(isExplicitSens ? .isSelected : [])

            if let profile {
                let digestOn = FeedDigest.isSourceAutoSummarizeEnabled(
                    enabled: profile.autoDigest,
                    selectedSources: profile.autoDigestSources,
                    sourceKey: sourceKey
                )
                let postOn = FeedDigest.isSourceAutoSummarizeEnabled(
                    enabled: profile.autoSummarizePosts,
                    selectedSources: profile.autoSummarizePostSources,
                    sourceKey: sourceKey
                )
                let commentsOn = FeedDigest.isSourceAutoSummarizeEnabled(
                    enabled: profile.autoSummarizeComments,
                    selectedSources: profile.autoSummarizeSources,
                    sourceKey: sourceKey
                )
                let digestSaving = (aiSavingCounts["\(sourceKey):digest"] ?? 0) > 0
                let postSaving = (aiSavingCounts["\(sourceKey):post"] ?? 0) > 0
                let commentsSaving = (aiSavingCounts["\(sourceKey):comments"] ?? 0) > 0

                Button {
                    toggleBoardAiSetting(sourceKey: sourceKey, boardLabel: boardLabel, kind: .digest, nextOn: !digestOn)
                } label: {
                    Text("Auto-digest")
                        .font(.caption2.weight(digestOn ? .semibold : .regular))
                        .foregroundStyle(digestOn ? Theme.accent : Theme.muted)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 3)
                        .background(digestOn ? Theme.accentSoft : Theme.sunken, in: Capsule())
                        .overlay(Capsule().strokeBorder(digestOn ? Theme.accent : Theme.line, lineWidth: 1))
                }
                .buttonStyle(.plain)
                .disabled(digestSaving || model.viewOnly)
                .accessibilityLabel("Auto-digest in background for \(boardLabel)")
                .accessibilityAddTraits(digestOn ? .isSelected : [])

                Button {
                    toggleBoardAiSetting(sourceKey: sourceKey, boardLabel: boardLabel, kind: .post, nextOn: !postOn)
                } label: {
                    Text("Post on open")
                        .font(.caption2.weight(postOn ? .semibold : .regular))
                        .foregroundStyle(postOn ? Theme.accent : Theme.muted)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 3)
                        .background(postOn ? Theme.accentSoft : Theme.sunken, in: Capsule())
                        .overlay(Capsule().strokeBorder(postOn ? Theme.accent : Theme.line, lineWidth: 1))
                }
                .buttonStyle(.plain)
                .disabled(postSaving || model.viewOnly)
                .accessibilityLabel("Auto-summarize post on open for \(boardLabel)")
                .accessibilityAddTraits(postOn ? .isSelected : [])

                if supportsComments {
                    Button {
                        toggleBoardAiSetting(sourceKey: sourceKey, boardLabel: boardLabel, kind: .comments, nextOn: !commentsOn)
                    } label: {
                        Text("Comments on open")
                            .font(.caption2.weight(commentsOn ? .semibold : .regular))
                            .foregroundStyle(commentsOn ? Theme.accent : Theme.muted)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 3)
                            .background(commentsOn ? Theme.accentSoft : Theme.sunken, in: Capsule())
                            .overlay(Capsule().strokeBorder(commentsOn ? Theme.accent : Theme.line, lineWidth: 1))
                    }
                    .buttonStyle(.plain)
                    .disabled(commentsSaving || model.viewOnly)
                    .accessibilityLabel("Auto-summarize comments on open for \(boardLabel)")
                    .accessibilityAddTraits(commentsOn ? .isSelected : [])
                }
            }
        }
        .padding(.vertical, 1)
    }

    private var allBoardSourceKeys: [String] {
        var set = Set<String>()
        var openVaultIds = Set<String>()
        for v in model.vaults {
            // A locked one's too: this list isn't shown, and a board left out of it would be turned off.
            if !v.allowsFeedAi { continue }
            openVaultIds.insert(v.id)
            for b in v.chat?.feed?.dcardBoards ?? [] {
                let k = FeedDigest.normalizeSourceKey("dcard:\(b)")
                if !k.isEmpty { set.insert(k) }
            }
        }
        let hasDcardBoards = !(vault?.chat?.feed?.dcardBoards ?? []).isEmpty
        for f in feeds {
            if f.kind == "push" && f.platform.lowercased() == "dcard" && hasDcardBoards { continue }
            let k = FeedDigest.spaceFeedSourceKey(f)
            if !k.isEmpty { set.insert(k) }
        }
        for cs in configuredAiSources {
            let k = FeedDigest.normalizeSourceKey(cs.key)
            if !k.isEmpty { set.insert(k) }
        }
        for c in model.index.live {
            guard c.type != .tag, !c.deleted, !c.archived, !c.template, let feed = c.feed, openVaultIds.contains(c.vaultId) else { continue }
            let k = FeedDigest.feedSourceKey(feed)
            if !k.isEmpty { set.insert(k) }
        }
        if let p = aiProfile {
            for k in (p.sourceWeights?.keys.map { $0 } ?? []) { set.insert(k) }
            for k in (p.sourceStats?.keys.map { $0 } ?? []) { set.insert(k) }
            for k in (p.autoDigestSources ?? []) { set.insert(k) }
            for k in (p.autoSummarizePostSources ?? []) { set.insert(k) }
            for k in (p.autoSummarizeSources ?? []) { set.insert(k) }
        }
        return Array(set)
    }

    @MainActor
    private func toggleBoardSensitive(sourceKey: String, boardLabel: String) {
        guard !model.viewOnly, let currentVault = vault, currentVault.isAdmin, !model.lockedVaults.contains(vaultId) else { return }
        let targetVaultId = currentVault.id
        let expectedAccount = model.accountId
        let normKey = FeedDigest.normalizeSourceKey(sourceKey)
        guard !normKey.isEmpty else { return }

        sensitiveSeq &+= 1
        let seq = sensitiveSeq
        let nextList = FeedDigest.toggleSensitiveSource(sensitiveSourcesLocal, sourceKey: normKey)
        let nowSensitive = nextList.contains(normKey)
        sensitiveSourcesLocal = nextList
        sensitiveSavingCounts[normKey, default: 0] += 1

        let prevTask = sensitiveSaveQueue
        sensitiveSaveQueue = Task { @MainActor in
            await prevTask?.value
            defer {
                if vaultId == targetVaultId && model.accountId == expectedAccount {
                    let left = (sensitiveSavingCounts[normKey] ?? 1) - 1
                    if left <= 0 { sensitiveSavingCounts.removeValue(forKey: normKey) }
                    else { sensitiveSavingCounts[normKey] = left }
                }
            }
            guard !Task.isCancelled,
                  vaultId == targetVaultId,
                  model.accountId == expectedAccount,
                  !model.lockedVaults.contains(targetVaultId),
                  let latestVault = model.vault(targetVaultId) else { return }
            let desired = sensitiveSourcesLocal
            var chat = latestVault.chat ?? Vault.ChatSettings()
            var fs = chat.feed ?? Vault.FeedSettings(enabled: latestVault.isFeedSpace ? true : nil)
            fs.sensitiveSources = desired.isEmpty ? nil : desired
            chat.feed = fs.normalized ?? (latestVault.isFeedSpace ? Vault.FeedSettings(enabled: true) : nil)
            do {
                try await VaultEncryption(model: model).save(latestVault, VaultChanges(chat: .some(chat.normalized)))
                guard !Task.isCancelled, vaultId == targetVaultId, model.accountId == expectedAccount else { return }
                if seq == sensitiveSeq {
                    model.say(nowSensitive ? "\(boardLabel) marked as sensitive (hidden by default)" : "\(boardLabel) unmarked as sensitive")
                }
            } catch {
                guard vaultId == targetVaultId, model.accountId == expectedAccount else { return }
                if seq == sensitiveSeq {
                    sensitiveSourcesLocal = FeedDigest.normalizeSensitiveSources(model.vault(targetVaultId)?.chat?.feed?.sensitiveSources)
                }
                model.say(PttFeeds.friendlyError(error, fallback: "Could not update sensitive board setting."))
            }
        }
    }

    private static func fetchFeedsResult(api: ServerAPI, vaultId targetId: String) async -> Result<[SpaceFeedItem], Error> {
        do { return .success(try await api.listSpaceFeeds(vaultId: targetId)) }
        catch { return .failure(error) }
    }

    private static func fetchDigestIfNeeded(api: ServerAPI, vaultId targetId: String, allowed: Bool) async -> FeedDigestStateResponse? {
        guard allowed else { return nil }
        return try? await api.fetchFeedDigest(vaultId: targetId, limit: 1, privateSpaces: [])
    }

    @MainActor
    private func loadFeedsAndAiPrefs(_ vault: Vault) async {
        let targetId = vault.id
        let expectedAccount = model.accountId
        let api = model.api
        let shouldLoadAi = vault.isAdmin
            && !model.viewOnly
            && vault.allowsFeedAi
        if sensitiveSavingCounts.isEmpty {
            sensitiveSourcesLocal = FeedDigest.normalizeSensitiveSources(vault.chat?.feed?.sensitiveSources)
        }
        aiSeq &+= 1
        let seq = aiSeq
        loading = true
        loadError = nil
        if !shouldLoadAi {
            aiProfile = nil
            lastConfirmedAiProfile = nil
            configuredAiSources = []
            aiAvailable = false
            aiSavingCounts = [:]
        }

        async let feedsOutcome = Self.fetchFeedsResult(api: api, vaultId: targetId)
        async let digestOutcome = Self.fetchDigestIfNeeded(api: api, vaultId: targetId, allowed: shouldLoadAi)

        let (feedsRes, digestRes) = await (feedsOutcome, digestOutcome)
        guard !Task.isCancelled, targetId == vaultId, expectedAccount == model.accountId else { return }

        switch feedsRes {
        case .success(let list):
            feeds = list
        case .failure(let err):
            loadError = PttFeeds.friendlyError(err, fallback: "Could not load feed sources.")
        }
        loading = false

        if shouldLoadAi && seq == aiSeq && !model.lockedVaults.contains(targetId) {
            if let res = digestRes {
                aiProfile = res.profile
                lastConfirmedAiProfile = res.profile
                configuredAiSources = res.configuredSources ?? []
                aiAvailable = res.aiAvailable
                FeedAutoSummarizeStore.shared.updatePrefs(accountId: expectedAccount, profile: res.profile)
                FeedInteractionsStore.shared.updateProfile(accountId: expectedAccount, profile: res.profile)
                FeedDigestCacheStore.shared.patchProfile(accountId: expectedAccount, profile: res.profile)
            } else {
                aiAvailable = false
            }
        }
    }

    @MainActor
    private func toggleBoardAiSetting(sourceKey: String, boardLabel: String, kind: BoardAiKind, nextOn: Bool) {
        guard !model.viewOnly, aiAvailable, cloudAiEnabled, !model.lockedVaults.contains(vaultId), let cur = aiProfile else { return }
        let targetVaultId = vaultId
        let expectedAccount = model.accountId
        let known = kind == .comments ? allBoardSourceKeys.filter { FeedDigest.sourceKeySupportsComments($0) } : allBoardSourceKeys

        var optimistic = cur
        switch kind {
        case .digest:
            let next = FeedDigest.togglePerBoardAutoSummarize(
                enabled: cur.autoDigest,
                selectedSources: cur.autoDigestSources,
                allKnownKeys: known,
                rawBoardKey: sourceKey,
                nextOn: nextOn
            )
            optimistic.autoDigest = next.enabled
            optimistic.autoDigestSources = next.sources
        case .post:
            let next = FeedDigest.togglePerBoardAutoSummarize(
                enabled: cur.autoSummarizePosts,
                selectedSources: cur.autoSummarizePostSources,
                allKnownKeys: known,
                rawBoardKey: sourceKey,
                nextOn: nextOn
            )
            optimistic.autoSummarizePosts = next.enabled
            optimistic.autoSummarizePostSources = next.sources
        case .comments:
            let next = FeedDigest.togglePerBoardAutoSummarize(
                enabled: cur.autoSummarizeComments,
                selectedSources: cur.autoSummarizeSources,
                allKnownKeys: known,
                rawBoardKey: sourceKey,
                nextOn: nextOn
            )
            optimistic.autoSummarizeComments = next.enabled
            optimistic.autoSummarizeSources = next.sources
        }

        if nextOn && kind.hasNoRoom(from: cur, to: optimistic) {
            model.say(FeedDigest.noMoreSources)
            return
        }
        aiSeq &+= 1
        let seq = aiSeq
        aiProfile = optimistic
        FeedAutoSummarizeStore.shared.updatePrefs(accountId: expectedAccount, profile: optimistic)
        FeedInteractionsStore.shared.updateProfile(accountId: expectedAccount, profile: optimistic)
        let savingTag = "\(sourceKey):\(kind.rawValue)"
        aiSavingCounts[savingTag, default: 0] += 1

        let prevTask = aiSaveQueue
        aiSaveQueue = Task { @MainActor in
            await prevTask?.value
            defer {
                if vaultId == targetVaultId && model.accountId == expectedAccount {
                    let nextCount = (aiSavingCounts[savingTag] ?? 1) - 1
                    if nextCount <= 0 {
                        aiSavingCounts.removeValue(forKey: savingTag)
                    } else {
                        aiSavingCounts[savingTag] = nextCount
                    }
                }
            }
            guard !Task.isCancelled,
                  vaultId == targetVaultId,
                  model.accountId == expectedAccount,
                  cloudAiEnabled,
                  !model.lockedVaults.contains(targetVaultId),
                  let latest = aiProfile else { return }
            let patch = FeedTasteProfilePatch(
                autoDigest: latest.autoDigest,
                autoDigestSources: latest.autoDigestSources ?? [],
                autoSummarizePosts: latest.autoSummarizePosts ?? false,
                autoSummarizePostSources: latest.autoSummarizePostSources ?? [],
                autoSummarizeComments: latest.autoSummarizeComments ?? false,
                autoSummarizeSources: latest.autoSummarizeSources ?? []
            )
            do {
                let saved = try await model.api.saveFeedTasteProfile(patch)
                guard !Task.isCancelled,
                      vaultId == targetVaultId,
                      model.accountId == expectedAccount,
                      !model.lockedVaults.contains(targetVaultId) else { return }
                lastConfirmedAiProfile = saved
                if seq == aiSeq {
                    aiProfile = saved
                    FeedAutoSummarizeStore.shared.updatePrefs(accountId: expectedAccount, profile: saved)
                    FeedInteractionsStore.shared.updateProfile(accountId: expectedAccount, profile: saved)
                    FeedDigestCacheStore.shared.patchProfile(accountId: expectedAccount, profile: saved, rerankAll: true)
                    let kindText: String = switch kind {
                    case .digest: "auto-digest"
                    case .post: "post summary on open"
                    case .comments: "comments summary on open"
                    }
                    model.say("\(nextOn ? "Enabled" : "Disabled") \(kindText) for \(boardLabel)")
                }
            } catch {
                guard !Task.isCancelled,
                      vaultId == targetVaultId,
                      model.accountId == expectedAccount,
                      !model.lockedVaults.contains(targetVaultId) else { return }
                if seq == aiSeq, let confirmed = lastConfirmedAiProfile {
                    aiProfile = confirmed
                    FeedAutoSummarizeStore.shared.updatePrefs(accountId: expectedAccount, profile: confirmed)
                    FeedInteractionsStore.shared.updateProfile(accountId: expectedAccount, profile: confirmed)
                }
                model.say(PttFeeds.friendlyError(error, fallback: "Could not update AI summary setting."))
            }
        }
    }

    @ViewBuilder
    private func refetchAndClearSection(_ vault: Vault) -> some View {
        Section("Refetch & clear") {
            let activeRss = feeds.filter { $0.kind == "rss" && !$0.paused }
            Button(refetchingAll ? "Refetching all…" : "Refetch & update posts") {
                Task { await refetchAll(activeRss) }
            }
            .disabled(loading || refetchingAll || activeRss.isEmpty)

            if confirmClear {
                VStack(alignment: .leading, spacing: 8) {
                    Text("Clear imported feed posts in this space?")
                        .font(.subheadline.weight(.semibold))
                    Toggle("Keep pinned and saved posts", isOn: $clearKeepPinned)
                    HStack(spacing: 10) {
                        Button(clearingMode == "clear" ? "Clearing…" : "Clear posts", role: .destructive) {
                            Task { await clearPosts(refetchAfter: false, activeRss: activeRss) }
                        }
                        .buttonStyle(.bordered)
                        .disabled(clearingMode != nil)
                        if !activeRss.isEmpty {
                            Button(clearingMode == "refetch" ? "Clearing & refetching…" : "Clear & refetch now", role: .destructive) {
                                Task { await clearPosts(refetchAfter: true, activeRss: activeRss) }
                            }
                            .prominentOnAccent(destructive: true)
                            .disabled(clearingMode != nil)
                        }
                        Button("Cancel") { confirmClear = false }
                            .buttonStyle(.borderless)
                            .foregroundStyle(Theme.muted)
                            .disabled(clearingMode != nil)
                    }
                }
                .padding(.vertical, 4)
            } else {
                Button("Clear feed posts…", role: .destructive) {
                    confirmClear = true
                }
            }
        }
    }

    private func toggleDcardBoard(_ alias: String, in list: inout [String], addOnly: Bool = false) {
        if let idx = list.firstIndex(of: alias) {
            if !addOnly { list.remove(at: idx) }
        } else if list.count < DcardFeeds.maxBoards {
            list.append(alias)
        } else {
            model.say("Choose up to \(DcardFeeds.maxBoards) Dcard boards per space.")
        }
    }

    // MARK: Actions

    @MainActor
    private func loadFeeds() async {
        let targetId = vaultId
        loading = true
        loadError = nil
        do {
            let list = try await model.api.listSpaceFeeds(vaultId: targetId)
            guard !Task.isCancelled, targetId == vaultId else { return }
            feeds = list
        } catch {
            guard !Task.isCancelled, targetId == vaultId else { return }
            loadError = PttFeeds.friendlyError(error, fallback: "Could not load feed sources.")
        }
        if targetId == vaultId { loading = false }
    }

    @MainActor
    private func submitAddSource(_ vault: Vault) async {
        guard !submitting else { return }
        errorMessage = nil
        let targetId = vault.id
        submitting = true
        defer { if targetId == vaultId { submitting = false } }

        do {
            let res: CreateSpaceFeedResponse
            switch addTab {
            case .rss:
                let raw = rssUrl.trimmingCharacters(in: .whitespacesAndNewlines)
                if DcardFeeds.isDirectDcardHost(raw) {
                    errorMessage = "Dcard blocks direct server scraping — use the Dcard tab to set up a Push Bridge or RSSHub URL."
                    return
                }
                guard let safe = PttFeeds.normalizeFeedURL(raw, presetId: rssPlatform == "youtube" ? "youtube" : "rss") else {
                    errorMessage = "Enter a valid public website or feed URL."
                    return
                }
                res = try await model.api.createRssFeed(
                    vaultId: targetId,
                    url: safe.absoluteString,
                    platform: rssPlatform,
                    title: rssLabel,
                    intervalMinutes: rssInterval
                )
            case .ptt:
                guard let board = PttFeeds.normalizeBoardName(pttBoard) else {
                    errorMessage = "Enter a valid PTT board name or URL (e.g. Stock, Soft_Job)."
                    return
                }
                res = try await model.api.createPttBoardFeed(
                    vaultId: targetId,
                    pttBoard: board,
                    minPush: pttMinPush,
                    skipAnnouncements: pttSkipAnn,
                    title: pttLabel,
                    intervalMinutes: pttInterval,
                    titleTags: pttTags,
                    keywords: splitCommaList(pttKeywords, cap: 8),
                    authors: splitCommaList(pttAuthors, cap: 12)
                )
            case .dcard:
                let rsshub = dcardRsshubUrl.trimmingCharacters(in: .whitespacesAndNewlines)
                if rsshub.isEmpty {
                    res = try await model.api.createPushBridge(
                        vaultId: targetId,
                        platform: "dcard",
                        title: dcardLabel.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "Dcard Push Bridge" : dcardLabel
                    )
                    if let fresh = model.vault(targetId), fresh.isFeedSpace {
                        var chat = fresh.chat ?? Vault.ChatSettings()
                        var fs = chat.feed ?? Vault.FeedSettings(enabled: true)
                        fs.enabled = true
                        let picked = dcardBoards.isEmpty ? (fs.dcardBoards ?? []) : dcardBoards
                        fs.dcardBoards = picked.isEmpty ? ["trending", "tech_job", "stock"] : picked
                        chat.feed = fs
                        try await VaultEncryption(model: model).save(fresh, VaultChanges(chat: .some(chat.normalized)))
                        if targetId == vaultId { dcardPrefBoards = fs.dcardBoards ?? [] }
                    }
                } else {
                    if DcardFeeds.isDirectDcardHost(rsshub) {
                        errorMessage = "Direct dcard.tw URLs aren't pollable — enter a self-hosted RSSHub URL or leave blank for Push Bridge."
                        return
                    }
                    guard let safe = PttFeeds.normalizeFeedURL(rsshub) else {
                        errorMessage = "Enter a valid public RSSHub URL."
                        return
                    }
                    res = try await model.api.createRssFeed(
                        vaultId: targetId,
                        url: safe.absoluteString,
                        platform: "dcard",
                        title: dcardLabel,
                        intervalMinutes: dcardInterval
                    )
                }
            case .advanced:
                res = try await model.api.createPushBridge(
                    vaultId: targetId,
                    platform: pushPlatform,
                    title: pushLabel
                )
            }
            guard !Task.isCancelled, targetId == vaultId else { return }
            feeds.insert(res.feed, at: 0)
            adding = false
            rssUrl = ""; rssLabel = ""
            pttBoard = ""; pttLabel = ""; pttTags = []; pttKeywords = ""; pttAuthors = ""
            dcardRsshubUrl = ""; dcardLabel = ""
            pushLabel = ""
            if let tok = res.token, !tok.isEmpty, let purl = res.pushUrl, !purl.isEmpty {
                revealedToken = RevealedToken(title: res.feed.title, token: tok, pushUrl: purl)
                model.say("Bridge created — copy your one-time token")
            } else {
                let count = res.imported ?? 0
                if count > 0 { await model.sync?.sync() }
                if let err = res.feed.lastError, !err.isEmpty {
                    model.say("Added \(res.feed.title), first sync failed: \(err)")
                } else if count > 0 {
                    model.say("Added \(res.feed.title) · imported \(count) posts")
                } else {
                    model.say("Added \(res.feed.title)")
                }
            }
        } catch {
            guard !Task.isCancelled, targetId == vaultId else { return }
            errorMessage = PttFeeds.friendlyError(error, fallback: "Could not add feed source.")
        }
    }

    @MainActor
    private func syncFeed(_ feed: SpaceFeedItem) async {
        let targetId = vaultId
        guard busyById[feed.id] == nil else { return }
        busyById[feed.id] = .sync
        defer { if targetId == vaultId { busyById.removeValue(forKey: feed.id) } }
        do {
            let res = try await model.api.syncSpaceFeedNow(vaultId: targetId, feedId: feed.id)
            guard !Task.isCancelled, targetId == vaultId else { return }
            feeds = feeds.map { $0.id == feed.id ? res.feed : $0 }
            if res.imported > 0 { await model.sync?.sync() }
            model.say(res.imported > 0 ? "Imported \(res.imported) new posts" : "Already up to date")
        } catch {
            guard !Task.isCancelled, targetId == vaultId else { return }
            model.say(PttFeeds.friendlyError(error, fallback: "Could not sync feed."))
        }
    }

    @MainActor
    private func togglePause(_ feed: SpaceFeedItem) async {
        let targetId = vaultId
        guard busyById[feed.id] == nil else { return }
        busyById[feed.id] = .pause
        defer { if targetId == vaultId { busyById.removeValue(forKey: feed.id) } }
        do {
            let res = try await model.api.updateSpaceFeed(vaultId: targetId, feedId: feed.id, patch: SpaceFeedPatch(paused: !feed.paused))
            guard !Task.isCancelled, targetId == vaultId else { return }
            feeds = feeds.map { $0.id == feed.id ? res.feed : $0 }
            model.say(res.feed.paused ? "Feed paused" : "Feed resumed")
        } catch {
            guard !Task.isCancelled, targetId == vaultId else { return }
            model.say(PttFeeds.friendlyError(error, fallback: "Could not update feed."))
        }
    }

    @MainActor
    private func rotateToken(_ feed: SpaceFeedItem) async {
        let targetId = vaultId
        guard busyById[feed.id] == nil else { return }
        busyById[feed.id] = .rotate
        defer { if targetId == vaultId { busyById.removeValue(forKey: feed.id) } }
        do {
            let res = try await model.api.updateSpaceFeed(vaultId: targetId, feedId: feed.id, patch: SpaceFeedPatch(rotateToken: true))
            guard !Task.isCancelled, targetId == vaultId else { return }
            feeds = feeds.map { $0.id == feed.id ? res.feed : $0 }
            if let tok = res.token, !tok.isEmpty, let purl = res.pushUrl, !purl.isEmpty {
                revealedToken = RevealedToken(title: res.feed.title, token: tok, pushUrl: purl)
                model.say("Token rotated — copy your new token")
            }
        } catch {
            guard !Task.isCancelled, targetId == vaultId else { return }
            model.say(PttFeeds.friendlyError(error, fallback: "Could not rotate token."))
        }
    }

    @MainActor
    private func savePttFilters(_ feed: SpaceFeedItem) async {
        let targetId = vaultId
        guard busyById[feed.id] == nil else { return }
        busyById[feed.id] = .saveFilters
        defer { if targetId == vaultId { busyById.removeValue(forKey: feed.id) } }
        do {
            let patch = SpaceFeedPatch(
                minPush: editMinPush,
                skipAnnouncements: editSkipAnn,
                titleTags: editTags,
                keywords: splitCommaList(editKeywords, cap: 8),
                authors: splitCommaList(editAuthors, cap: 12)
            )
            let res = try await model.api.updateSpaceFeed(vaultId: targetId, feedId: feed.id, patch: patch)
            guard !Task.isCancelled, targetId == vaultId else { return }
            feeds = feeds.map { $0.id == feed.id ? res.feed : $0 }
            editingFilterFeedId = nil
            model.say("PTT filters saved")
        } catch {
            guard !Task.isCancelled, targetId == vaultId else { return }
            model.say(PttFeeds.friendlyError(error, fallback: "Could not save PTT filters."))
        }
    }

    @MainActor
    private func removeFeed(_ feed: SpaceFeedItem) async {
        let targetId = vaultId
        guard busyById[feed.id] == nil else { return }
        busyById[feed.id] = .remove
        defer { if targetId == vaultId { busyById.removeValue(forKey: feed.id) } }
        do {
            try await model.api.deleteSpaceFeed(vaultId: targetId, feedId: feed.id)
            guard !Task.isCancelled, targetId == vaultId else { return }
            feeds.removeAll { $0.id == feed.id }
            model.say("Feed removed")
        } catch {
            guard !Task.isCancelled, targetId == vaultId else { return }
            model.say(PttFeeds.friendlyError(error, fallback: "Could not remove feed."))
        }
    }

    private func handleOpmlImportSelection(_ result: Result<[URL], Error>) {
        guard case .success(let urls) = result, let fileUrl = urls.first else { return }
        let secured = fileUrl.startAccessingSecurityScopedResource()
        defer { if secured { fileUrl.stopAccessingSecurityScopedResource() } }
        guard let data = try? Data(contentsOf: fileUrl), data.count <= FeedOpml.maxOpmlBytes,
              let xml = String(data: data, encoding: .utf8) else {
            model.say("Could not read OPML file (max 2 MB UTF-8).")
            return
        }
        let existing = Set(feeds.compactMap { $0.url?.lowercased() })
        let parsed = FeedOpml.parse(xml).filter { !existing.contains($0.url.lowercased()) }
        if parsed.isEmpty {
            model.say("No new public RSS feeds found in OPML file.")
            return
        }
        opmlEntries = parsed
        opmlSelectedUrls = Set(parsed.prefix(remainingSlots).map(\.url))
    }

    @MainActor
    private func runOpmlImport() async {
        let targetId = vaultId
        let chosen = opmlEntries.filter { opmlSelectedUrls.contains($0.url) }.prefix(remainingSlots)
        guard !chosen.isEmpty, !opmlImporting else { return }
        opmlImporting = true
        defer { if targetId == vaultId { opmlImporting = false } }
        var addedCount = 0
        var failedCount = 0
        for entry in chosen {
            guard !Task.isCancelled, targetId == vaultId else { break }
            do {
                let res = try await model.api.createRssFeed(
                    vaultId: targetId,
                    url: entry.url,
                    platform: entry.platform,
                    title: entry.title,
                    intervalMinutes: 30,
                    syncNow: false
                )
                guard targetId == vaultId else { break }
                feeds.insert(res.feed, at: 0)
                addedCount += 1
            } catch {
                failedCount += 1
                if case APIError.offline = error { break }
                if case APIError.signedOut = error { break }
            }
        }
        if targetId == vaultId {
            opmlEntries = []
            opmlSelectedUrls = []
            if addedCount > 0 { await model.sync?.sync() }
            model.say(failedCount > 0 ? "Imported \(addedCount) feeds (\(failedCount) failed)" : "Imported \(addedCount) feeds")
        }
    }

    @MainActor
    private func saveDcardPreferences(_ vault: Vault) async {
        guard vault.isFeedSpace, vault.isAdmin, !model.viewOnly else { return }
        guard !dcardPrefBoards.isEmpty else {
            model.say("Pick at least one Dcard board to sync.")
            return
        }
        let targetId = vault.id
        savingDcardPrefs = true
        defer { if targetId == vaultId { savingDcardPrefs = false } }
        let vault = model.vault(targetId) ?? vault // as it is now: its settings are saved whole
        var chat = vault.chat ?? Vault.ChatSettings()
        var fs = chat.feed ?? Vault.FeedSettings(enabled: true)
        fs.enabled = true
        fs.dcardBoards = dcardPrefBoards
        fs.dcardPostsPerBoard = dcardPrefPerBoard
        fs.dcardAutoSyncMinutes = dcardPrefAutoSync
        fs.dcardHotPrefetchLimit = dcardPrefHotLimit
        chat.feed = fs
        do {
            try await VaultEncryption(model: model).save(vault, VaultChanges(chat: .some(chat.normalized)))
            if targetId == vaultId { model.say("Dcard settings saved") }
        } catch {
            if targetId == vaultId { model.say(PttFeeds.friendlyError(error, fallback: "Could not save Dcard settings.")) }
        }
    }

    @MainActor
    private func refetchAll(_ activeRss: [SpaceFeedItem]) async {
        let targetId = vaultId
        guard !refetchingAll, !activeRss.isEmpty else { return }
        refetchingAll = true
        defer { if targetId == vaultId { refetchingAll = false } }
        var totalImported = 0
        for f in activeRss {
            guard !Task.isCancelled, targetId == vaultId else { break }
            if let res = try? await model.api.syncSpaceFeedNow(vaultId: targetId, feedId: f.id), targetId == vaultId {
                feeds = feeds.map { $0.id == f.id ? res.feed : $0 }
                totalImported += res.imported
            }
        }
        if targetId == vaultId {
            if totalImported > 0 { await model.sync?.sync() }
            model.say(totalImported > 0 ? "Refetched · imported \(totalImported) posts" : "All feeds up to date")
        }
    }

    @MainActor
    private func clearPosts(refetchAfter: Bool, activeRss: [SpaceFeedItem]) async {
        let targetId = vaultId
        guard clearingMode == nil else { return }
        clearingMode = refetchAfter ? "refetch" : "clear"
        defer { if targetId == vaultId { clearingMode = nil } }
        do {
            let res = try await model.api.clearSpaceFeedEntries(vaultId: targetId, keepPinned: clearKeepPinned)
            guard !Task.isCancelled, targetId == vaultId else { return }
            confirmClear = false
            FeedAutoSummarizeStore.shared.purgeLockedVaults([targetId])
            FeedDigestCacheStore.shared.clearForVault(accountId: model.accountId, vaultId: targetId)
            await model.sync?.sync()
            if refetchAfter && !activeRss.isEmpty {
                await refetchAll(activeRss)
            } else {
                let kept = res.keptPinned + (res.keptSaved ?? 0)
                let posts = "\(res.cleared) feed \(res.cleared == 1 ? "post" : "posts")"
                if res.cleared == 0 {
                    model.say(kept > 0 ? "No feed posts cleared (\(kept) pinned or saved kept)" : "No feed posts to clear")
                } else {
                    model.say("Cleared \(posts)" + (kept > 0 ? " (\(kept) pinned or saved kept)" : ""))
                }
            }
        } catch {
            guard !Task.isCancelled, targetId == vaultId else { return }
            model.say(PttFeeds.friendlyError(error, fallback: "Could not clear feed posts."))
        }
    }

    private func splitCommaList(_ raw: String, cap: Int) -> [String] {
        Array(
            raw.components(separatedBy: CharacterSet(charactersIn: ",，\n"))
                .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
                .filter { !$0.isEmpty }
                .prefix(cap)
        )
    }
}

// MARK: - Feed Reader Settings (`Reader`)

struct FeedReaderSettingsView: View {
    @Environment(AppModel.self) private var model
    let vaultId: String

    private static let retentionOptions: [(days: Int, label: String)] = [
        (0, "Keep forever"),
        (7, "After 7 days"),
        (14, "After 14 days"),
        (30, "After 30 days"),
        (90, "After 90 days"),
    ]

    @State private var keywordsText = ""
    @State private var authorsText = ""
    @State private var saving = false

    private var vault: Vault? { model.vault(vaultId) }

    var body: some View {
        Group {
            if let vault {
                if model.lockedVaults.contains(vault.id) {
                    if vault.hidden {
                        ContentUnavailableView("Space locked", systemImage: "lock")
                    } else {
                        UnlockView(vault: vault)
                    }
                } else if !vault.isAdmin || vault.isWithheld || model.viewOnly {
                    ContentUnavailableView("Admin access required", systemImage: "lock")
                } else if vault.isEncrypted || !vault.isFeedSpace {
                    ContentUnavailableView("Reader settings unavailable", systemImage: "line.3.horizontal.decrease.circle")
                } else {
                let fs = vault.chat?.feed ?? Vault.FeedSettings(enabled: true)
                Form {
                    Section("View") {
                        Picker("Default view", selection: Binding(
                            get: { fs.defaultMode == "latest" ? "latest" : "for-you" },
                            set: { next in
                                updateFeedSettings(vault, done: next == "latest" ? "Default view: Latest" : "Default view: For You") { $0.defaultMode = next == "latest" ? "latest" : nil }
                            }
                        )) {
                            Text("For You (Adaptive)").tag("for-you")
                            Text("Latest").tag("latest")
                        }
                        .disabled(saving)
                    }

                    Section {
                        Picker("Auto-prune old feed posts", selection: Binding(
                            get: { fs.retentionDays ?? 0 },
                            set: { days in
                                updateFeedSettings(vault, done: days > 0 ? "Feed posts auto-prune after \(days) days" : "Feed posts kept forever") {
                                    $0.retentionDays = days > 0 ? days : nil
                                }
                            }
                        )) {
                            ForEach(Self.retentionOptions, id: \.days) { opt in
                                Text(opt.label).tag(opt.days)
                            }
                        }
                        .disabled(saving)
                        Toggle(isOn: Binding(
                            get: { fs.calmMode == true },
                            set: { on in
                                updateFeedSettings(vault, done: on ? "Calm mode on (unread badges hidden)" : "Calm mode off") {
                                    $0.calmMode = on ? true : nil
                                }
                            }
                        )) {
                            Text("Calm mode")
                            Text("Hide unread counts and unread dividers on this space")
                        }
                        .disabled(saving)
                    } header: {
                        Text("Reader preferences")
                    } footer: {
                        Text("Auto-prune always keeps saved, pinned, commented, reacted, reminded, tagged, archived, shared, todo, and Drive-saved posts.")
                    }

                    Section {
                        VStack(alignment: .leading, spacing: 4) {
                            Text("Soft-mute keywords (comma-separated)").font(.caption).foregroundStyle(Theme.muted)
                            TextField("spoilers, giveaway, …", text: $keywordsText, axis: .vertical)
                                .lineLimit(2...4)
                        }
                        VStack(alignment: .leading, spacing: 4) {
                            Text("Soft-mute authors (comma-separated)").font(.caption).foregroundStyle(Theme.muted)
                            TextField("@noisybrand, spammer, …", text: $authorsText, axis: .vertical)
                                .lineLimit(2...4)
                                .autocorrectionDisabled()
                                #if os(iOS)
                                .textInputAutocapitalization(.never)
                                #endif
                        }
                        Button(saving ? "Saving…" : "Save mufflers") {
                            let kw = splitList(keywordsText)
                            let au = splitList(authorsText)
                            updateFeedSettings(vault, done: "Soft-mute mufflers updated") {
                                $0.mutedKeywords = kw.isEmpty ? nil : kw
                                $0.mutedAuthors = au.isEmpty ? nil : au
                            }
                        }
                        .disabled(saving)
                    } header: {
                        Text("Soft-mute mufflers")
                    } footer: {
                        Text("Matching posts collapse to a 1-line peekable stub instead of being deleted.")
                    }
                }
                .themedForm()
                .onAppear { syncDrafts(vault) }
                .onChange(of: vault.chat?.feed) { _, _ in syncDrafts(vault) }
                }
            } else {
                ContentUnavailableView("Space not found", systemImage: "questionmark.folder")
            }
        }
        .navigationTitle("Reader")
        #if os(iOS)
        .navigationBarTitleDisplayMode(.inline)
        #endif
    }

    private func syncDrafts(_ vault: Vault) {
        keywordsText = (vault.chat?.feed?.mutedKeywords ?? []).joined(separator: ", ")
        authorsText = (vault.chat?.feed?.mutedAuthors ?? []).joined(separator: ", ")
    }

    private func splitList(_ raw: String) -> [String] {
        raw.components(separatedBy: CharacterSet(charactersIn: ",，\n"))
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
    }

    private func updateFeedSettings(_ vault: Vault, done: String, mutate: (inout Vault.FeedSettings) -> Void) {
        guard !saving, vault.isFeedSpace, vault.isAdmin, !model.viewOnly, !model.lockedVaults.contains(vault.id) else { return }
        var chat = vault.chat ?? Vault.ChatSettings()
        var fs = chat.feed ?? Vault.FeedSettings(enabled: true)
        mutate(&fs)
        chat.feed = fs.normalized ?? Vault.FeedSettings(enabled: true)
        let changes = VaultChanges(chat: .some(chat.normalized))
        saving = true
        Task {
            defer { saving = false }
            do {
                try await VaultEncryption(model: model).save(vault, changes)
                model.say(done)
            } catch {
                model.say(PttFeeds.friendlyError(error, fallback: "Could not save reader settings."))
            }
        }
    }
}

// MARK: - Feed Algorithm Settings (`Feed algorithm`)

struct FeedAlgorithmSettingsView: View {
    @Environment(AppModel.self) private var model
    let vaultId: String?
    var showSettingsBack: Bool = false

    init(vaultId: String? = nil, showSettingsBack: Bool = false) {
        self.vaultId = vaultId
        self.showSettingsBack = showSettingsBack
    }

    private enum WeightBucket { case sources, kinds, labels, authors }

    /// How many boards are listed one by one. What's done to all of them goes for the rest too.
    private static let sourcesShown = 32

    private static let langOptions: [(code: String, label: String)] =
        [("", "Auto (follow post / device language)")] + TranslationCore.languages.map { ($0.code, $0.nativeLabel) }

    @State private var loading = true
    @State private var loadError: String?
    @State private var profile: FeedTasteProfile?
    @State private var lastConfirmedProfile: FeedTasteProfile?
    @State private var enrichments: [FeedCardAi] = []
    @State private var configuredSources: [FeedConfiguredSource] = []
    @State private var usage: FeedAiUsage?
    @State private var aiAvailable = false
    @State private var saving = false
    @State private var savingSpaceLang = false
    @State private var resetting = false

    @State private var interestPrompt = ""
    @State private var aiLang = ""
    @State private var spaceSummaryLang = ""
    @State private var serendipity: Double = 0.15
    @State private var morningHour: Int = -1 // -1 = Off
    @State private var morningPush = false
    @State private var spaceFeeds: [SpaceFeedItem] = []
    @State private var aiSavingCounts: [String: Int] = [:]
    @State private var profileSeq = 0
    @State private var mutationQueue: Task<Void, Never>?

    private var vault: Vault? { vaultId.flatMap { model.vault($0) } }

    private var spaceCloudAiAllowed: Bool {
        guard !model.viewOnly else { return false }
        guard let vaultId else { return true }
        guard let v = model.vault(vaultId) else { return false }
        return v.allowsFeedAi
    }

    private var cloudAiDisabledMessage: String? {
        guard let vaultId, let v = model.vault(vaultId) else { return nil }
        if v.isEncrypted {
            return "End-to-end encrypted spaces do not use Cloud AI summaries."
        }
        if !v.allowsCloudTranslate {
            return "Enable Cloud AI in Privacy & AI to turn on per-board auto-digest and on-open summaries for this space."
        }
        return nil
    }

    var body: some View {
        Group {
            if let vaultId {
                if let vault = model.vault(vaultId) {
                    if model.lockedVaults.contains(vault.id) {
                        if vault.hidden {
                            ContentUnavailableView("Space locked", systemImage: "lock")
                        } else {
                            UnlockView(vault: vault)
                        }
                    } else if vault.isWithheld || model.viewOnly {
                        unavailable
                    } else {
                        algorithmForm
                    }
                } else {
                    ContentUnavailableView("Space not found", systemImage: "questionmark.folder")
                }
            } else if model.viewOnly {
                unavailable
            } else {
                algorithmForm
            }
        }
        .macSerifTitle(vaultId == nil ? "Feeds" : "Feed algorithm", showSettingsBack: showSettingsBack)
        .onChange(of: vaultId) { _, _ in resetTransientState() }
        .onChange(of: model.accountId) { _, _ in resetTransientState() }
        .onChange(of: model.lockedVaults) { _, locked in
            if let vaultId, locked.contains(vaultId) { resetTransientState() }
        }
        .onDisappear {
            mutationQueue?.cancel()
            mutationQueue = nil
        }
    }

    private var unavailable: some View {
        ContentUnavailableView(
            "Feed algorithm unavailable",
            systemImage: "lock",
            description: model.viewOnly ? Text("Turn off view-only mode to change feed algorithm preferences.") : nil
        )
    }

    private func resetTransientState() {
        profileSeq &+= 1
        mutationQueue?.cancel()
        mutationQueue = nil
        loading = true
        saving = false
        savingSpaceLang = false
        resetting = false
        spaceSummaryLang = ""
        profile = nil
        lastConfirmedProfile = nil
        enrichments = []
        configuredSources = []
        spaceFeeds = []
        aiSavingCounts = [:]
    }

    private var spacePlatforms: [String] {
        guard let vaultId else { return [] }
        var set = Set<String>()
        for sf in spaceFeeds where !sf.platform.isEmpty { set.insert(sf.platform.lowercased()) }
        if !(vault?.chat?.feed?.dcardBoards ?? []).isEmpty { set.insert("dcard") }
        for c in model.index.live where c.vaultId == vaultId && !c.deleted && !c.archived && !c.template {
            if let p = c.feed?.platform, !p.isEmpty { set.insert(p.lowercased()) }
        }
        return Array(set)
    }

    private var resolvedSpaceAutoLangLabel: String {
        let resolved = FeedDigest.resolveFeedSpaceDefaultLang(
            spaceSummaryLang: "",
            profileLang: profile?.lang,
            browserLang: TranslationCore.deviceLanguage(),
            platforms: spacePlatforms
        )
        return FeedDigest.feedLangDisplayName(resolved)
    }

    private var spaceLangOptions: [(code: String, label: String)] {
        let hasAccountLang = !FeedDigest.canonicalFeedLang(profile?.lang).isEmpty
        let inheritLabel = hasAccountLang
            ? "Account default (\(resolvedSpaceAutoLangLabel))"
            : "Auto (\(resolvedSpaceAutoLangLabel))"
        var opts: [(code: String, label: String)] = [
            ("", inheritLabel),
            (FeedDigest.summaryLangAuto, "Match each post's language"),
        ] + TranslationCore.languages.map { ($0.code, $0.nativeLabel) }
        let saved = FeedDigest.canonicalFeedLang(spaceSummaryLang)
        if !saved.isEmpty && !opts.contains(where: { $0.code == saved }) {
            opts.append((saved, saved))
        }
        return opts
    }

    private var accountLangOptions: [(code: String, label: String)] {
        var opts = Self.langOptions
        let saved = FeedDigest.canonicalFeedLang(aiLang)
        if !saved.isEmpty && saved != FeedDigest.summaryLangAuto && !opts.contains(where: { $0.code == saved }) {
            opts.append((saved, saved))
        }
        return opts
    }

    private var algorithmForm: some View {
        Form {
            if loading {
                HStack(spacing: 8) {
                    ProgressView()
                    Text("Loading feed algorithm preferences…").foregroundStyle(Theme.muted)
                }
            } else if let loadError {
                VStack(alignment: .leading, spacing: 6) {
                    Text(loadError).font(.callout).foregroundStyle(Theme.alert)
                    Button("Retry") { Task { await loadState() } }
                }
            } else if let profile {
                Section {
                    Text(vaultId != nil
                        ? "Summary language and boards below apply to this space only. Interest prompt and ranking weights apply across your Feed Spaces."
                        : "Applies across all your Feed Spaces. Individual Feed Spaces can override the AI summary language in Space settings.")
                        .font(.callout)
                        .foregroundStyle(Theme.muted)
                    if let usage {
                        Text("AI today: \(usage.used)/\(usage.limit)")
                            .font(.callout.monospacedDigit())
                            .foregroundStyle(Theme.muted)
                    }
                }

                if let disabledMsg = cloudAiDisabledMessage, aiAvailable {
                    Section("Per-board AI summaries (this space)") {
                        Text(disabledMsg)
                            .font(.callout)
                            .foregroundStyle(Theme.muted)
                    }
                } else if aiAvailable, spaceCloudAiAllowed {
                    if let vault, vault.isFeedSpace {
                        Section { spaceLanguageRow(vault) }
                    }
                    perBoardAiSummariesSection(profile: profile)
                }

                Section("What do you want to read? (plain-English interest prompt)") {
                    TextField(
                        "e.g. More deep engineering breakdowns, camera/ISP tech, and close friends' updates; less crypto hype and promos",
                        text: $interestPrompt, axis: .vertical
                    )
                    .labelsHidden()
                    .lineLimit(3...6)
                    .accessibilityLabel("Interest prompt")
                    .onChange(of: interestPrompt) { _, text in
                        if text.count > 800 { interestPrompt = String(text.prefix(800)) }
                    }
                }

                Section {
                    if vaultId == nil {
                        Picker("Default AI summary language (all Feed Spaces)", selection: $aiLang) {
                            ForEach(accountLangOptions, id: \.code) { opt in
                                Text(opt.label).tag(opt.code)
                            }
                        }
                    }
                    VStack(alignment: .leading, spacing: 4) {
                        Text("Serendipity / Exploration (\(Int(round(serendipity * 100)))%)")
                        Slider(value: $serendipity, in: 0.0...0.5, step: 0.05)
                            .accessibilityLabel("Serendipity")
                    }
                }

                if aiAvailable, spaceCloudAiAllowed {
                    Section("Scheduled Morning Briefing (local time)") {
                        Picker("Time", selection: $morningHour) {
                            Text("Off").tag(-1)
                            ForEach(0..<24, id: \.self) { h in
                                Text("Daily at \(formatHour(h))").tag(h)
                            }
                        }
                        .onChange(of: morningHour) { _, hour in
                            if hour < 0 { morningPush = false }
                        }
                        Toggle("Send push notification when ready", isOn: $morningPush)
                            .disabled(morningHour < 0)
                    }
                }

                Section {
                    Button(saving ? "Saving…" : "Save algorithm preferences") {
                        enqueueSavePreferences()
                    }
                    .prominentOnAccent()
                    .disabled(saving || resetting)

                    Button("Reset learned signals", role: .destructive) {
                        enqueueResetLearned()
                    }
                    .disabled(saving || resetting)
                }

                if let budget = profile.readingBudget, budget.dailyReads > 0 {
                    Section {
                        Text("Adaptive pace: \(budget.pace.label) reader (~\(budget.dailyReads) \(budget.dailyReads == 1 ? "post" : "posts")/day) · auto-tuning board priority, keywords & poll freshness")
                            .font(.callout)
                            .foregroundStyle(Theme.muted)
                    }
                }

                let boards = scopedSpaceSourceKeys().prefix(Self.sourcesShown).map { (key: $0, label: boardLabel($0)) }
                let shownBoards = Set(boards.map(\.key))
                weightSection(
                    title: vaultId != nil ? "Boards in this space (tap to cycle Boost / Normal / Less)" : "Boards & sources (tap to cycle Boost / Normal / Less)",
                    bucket: .sources, items: boards,
                    explicit: normalizedSourceMap(profile.sourceWeights ?? [:], allowed: shownBoards),
                    learned: normalizedSourceMap(
                        FeedRanking.learnedSourceScores(profile.sourceStats ?? [:], nowMs: Int64(Date.now.timeIntervalSince1970 * 1000)),
                        allowed: shownBoards
                    )
                )
                weightSection(
                    title: "Content kinds (tap to cycle Boost / Normal / Less)", bucket: .kinds,
                    items: FeedDigest.contentKinds.map { (key: $0, label: FeedDigest.kindLabel($0) ?? $0) },
                    explicit: profile.kindWeights, learned: profile.learnedKinds
                )
                weightSection(
                    title: "Topic labels (tap to cycle Boost / Normal / Less)", bucket: .labels, items: shownLabels(profile),
                    explicit: profile.labelWeights, learned: profile.learnedLabels
                )
                weightSection(
                    title: "Authors & sources (explicit + learned)", bucket: .authors, items: shownAuthors(profile),
                    explicit: profile.authorWeights, learned: profile.learnedAuthors
                )
            }
        }
        .themedForm()
        .task(id: "\(model.accountId):\(vaultId ?? "__global__\(model.unlockedPrivateFeeds.joined(separator: ","))")") { await loadState() }
    }

    /// The language a Feed Space's summaries are in, for everyone in it: its admins choose, and it's saved at once.
    @ViewBuilder
    private func spaceLanguageRow(_ vault: Vault) -> some View {
        Picker(
            "AI summary language (this space)",
            selection: Binding(
                get: { spaceSummaryLang },
                set: { nextVal in
                    let target = FeedDigest.canonicalFeedLang(nextVal)
                    spaceSummaryLang = target
                    guard target != FeedDigest.canonicalFeedLang(vault.chat?.feed?.summaryLang) else { return }
                    Task { await saveSpaceSummaryLang(target, for: vault) }
                }
            )
        ) {
            ForEach(spaceLangOptions, id: \.code) { opt in
                Text(opt.label).tag(opt.code)
            }
        }
        .disabled(savingSpaceLang || !vault.isAdmin)
        .onChange(of: vault.chat?.feed?.summaryLang) { _, synced in
            guard !savingSpaceLang else { return }
            spaceSummaryLang = FeedDigest.canonicalFeedLang(synced)
        }
        if !vault.isAdmin {
            Text("Only space admins can change this space’s AI summary language.")
                .font(.callout)
                .foregroundStyle(Theme.muted)
        }
    }

    private func boardLabel(_ key: String) -> String {
        let label = FeedDigest.formatSourceKeyLabel(key)
        return label.isEmpty ? key : label
    }

    private func normalizedSourceMap(_ raw: [String: Double], allowed: Set<String>) -> [String: Double] {
        var out: [String: Double] = [:]
        for (k, v) in raw {
            let norm = FeedDigest.normalizeSourceKey(k)
            guard !norm.isEmpty, allowed.contains(norm) else { continue }
            if out[norm] == nil || k == norm {
                out[norm] = v
            }
        }
        return out
    }

    /// The Feed Spaces `Settings → Feeds` is about: those that allow feed AI and aren't locked, as nothing of a locked one shows.
    private func openGlobalCloudAiFeedVaults() -> [Vault] {
        model.vaults.filter { v in
            v.isFeedSpace && FeedDigestCacheEngine.isVaultEligible(v, lockedVaults: model.lockedVaults)
        }
    }

    /// Boards belonging strictly to THIS Space (or across all open Feed Spaces when `vaultId == nil`).
    private func scopedSpaceSourceKeys() -> [String] {
        var seen = Set<String>()
        var ordered: [String] = []
        func add(_ raw: String) {
            let k = FeedDigest.normalizeSourceKey(raw)
            guard !k.isEmpty, seen.insert(k).inserted else { return }
            ordered.append(k)
        }
        guard let targetVaultId = vaultId else {
            let openFeedVaults = openGlobalCloudAiFeedVaults()
            let openIds = Set(openFeedVaults.map(\.id))
            for cs in configuredSources where openIds.contains(cs.vaultId) {
                add(cs.key)
            }
            for v in openFeedVaults {
                for alias in v.chat?.feed?.dcardBoards ?? [] {
                    add("dcard:\(alias)")
                }
            }
            for c in model.index.live where openIds.contains(c.vaultId) && c.type != .tag && !c.deleted && !c.archived && !c.template {
                if let feed = c.feed { add(FeedDigest.feedSourceKey(feed)) }
            }
            return ordered
        }
        guard let v = vault, !v.isEncrypted, !v.isWithheld else { return [] }
        let hasDcardBoards = !(v.chat?.feed?.dcardBoards ?? []).isEmpty
        for sf in spaceFeeds {
            if sf.kind == "push" && sf.platform.lowercased() == "dcard" && hasDcardBoards { continue }
            add(FeedDigest.spaceFeedSourceKey(sf))
        }
        for cs in configuredSources where cs.vaultId == targetVaultId {
            add(cs.key)
        }
        for alias in v.chat?.feed?.dcardBoards ?? [] {
            add("dcard:\(alias)")
        }
        for c in model.index.live where c.vaultId == targetVaultId && c.type != .tag && !c.deleted && !c.archived && !c.template {
            guard let feed = c.feed else { continue }
            add(FeedDigest.feedSourceKey(feed))
        }
        return ordered
    }

    /// Account-wide open-space source keys used ONLY as `allKnownKeys` when expanding wildcards so empty boards in other Spaces are never dropped.
    private func allUserSourceKeys(for profile: FeedTasteProfile) -> [String] {
        var set = Set<String>()
        func add(_ raw: String) {
            let k = FeedDigest.normalizeSourceKey(raw)
            if !k.isEmpty { set.insert(k) }
        }
        for k in (profile.sourceWeights?.keys.map { $0 } ?? []) { add(k) }
        for k in (profile.sourceStats?.keys.map { $0 } ?? []) { add(k) }
        for k in (profile.autoDigestSources ?? []) { add(k) }
        for k in (profile.autoSummarizePostSources ?? []) { add(k) }
        for k in (profile.autoSummarizeSources ?? []) { add(k) }
        let hasDcardBoards = !(vault?.chat?.feed?.dcardBoards ?? []).isEmpty
        for sf in spaceFeeds {
            if sf.kind == "push" && sf.platform.lowercased() == "dcard" && hasDcardBoards { continue }
            add(FeedDigest.spaceFeedSourceKey(sf))
        }
        for cs in configuredSources { add(cs.key) }

        var openVaultIds = Set<String>()
        for v in model.vaults {
            // A locked one's too: this list isn't shown, and a board left out of it would be turned off.
            if !v.allowsFeedAi { continue }
            openVaultIds.insert(v.id)
            for alias in v.chat?.feed?.dcardBoards ?? [] { add("dcard:\(alias)") }
        }
        for c in model.index.live where c.type != .tag && !c.deleted && !c.archived && !c.template && openVaultIds.contains(c.vaultId) {
            if let feed = c.feed { add(FeedDigest.feedSourceKey(feed)) }
        }
        return Array(set)
    }

    /// The spaces what's shown may be from: this one, or every one with feed AI that isn't locked.
    private var shownVaultIds: Set<String> {
        guard let vaultId else { return Set(openGlobalCloudAiFeedVaults().map(\.id)) }
        guard let vault, !vault.isEncrypted, !vault.isWithheld else { return [] }
        return [vaultId]
    }

    /// With a space locked, what's boosted or learned may be from it: only what an open one also has is shown.
    private var showsOnlyWhatCardsHave: Bool {
        vaultId != nil || model.vaults.contains { $0.isFeedSpace && model.lockedVaults.contains($0.id) }
    }

    private func shownLabels(_ profile: FeedTasteProfile) -> [(key: String, label: String)] {
        var seen = Set<String>()
        var out: [(key: String, label: String)] = []
        func add(_ label: String) {
            let key = FeedDigest.feedLabelKey(label)
            if !key.isEmpty, seen.insert(key).inserted { out.append((key, "#\(label)")) }
        }
        let shown = shownVaultIds
        for e in enrichments where shown.contains(e.vaultId) { e.labels.forEach(add) }
        if !showsOnlyWhatCardsHave { Set(profile.labelWeights.keys).union(profile.learnedLabels.keys).sorted().forEach(add) }
        return Array(out.prefix(24))
    }

    private func shownAuthors(_ profile: FeedTasteProfile) -> [(key: String, label: String)] {
        var keys = Set(profile.authorWeights.keys).union(profile.learnedAuthors.keys)
        if showsOnlyWhatCardsHave {
            let shown = shownVaultIds
            keys.formIntersection(model.index.live.lazy
                .filter { shown.contains($0.vaultId) && $0.type != .tag && !$0.deleted && !$0.archived && !$0.template }
                .map { FeedRanking.authorKey($0.feed?.author) })
        }
        return keys.sorted().prefix(16).map { ($0, "@\($0)") }
    }

    @ViewBuilder
    private func perBoardAiSummariesSection(profile: FeedTasteProfile) -> some View {
        let items = scopedSpaceSourceKeys()
        let commentItems = items.filter { FeedDigest.sourceKeySupportsComments($0) }
        let listed = Array(items.prefix(Self.sourcesShown))
        let everyBoard = vaultId != nil ? "all boards in this space" : "all boards"
        let batchBusy = aiSavingCounts.keys.contains { $0.hasPrefix("__batch__") }
        Section {
            if items.isEmpty {
                Text(vaultId != nil
                    ? "Add boards in Sources & sync to configure per-board AI summaries for this space."
                    : "Add boards in a Feed Space’s Sources & sync settings to configure per-board AI summaries.")
                    .font(.callout)
                    .foregroundStyle(Theme.muted)
            } else {
                if items.count >= 2 {
                    let allDigestOn = FeedDigest.allSourcesOn(enabled: profile.autoDigest, chosen: profile.autoDigestSources, keys: listed)
                    let allPostOn = FeedDigest.allSourcesOn(enabled: profile.autoSummarizePosts, chosen: profile.autoSummarizePostSources, keys: listed)
                    let allCommentsOn = FeedDigest.allSourcesOn(
                        enabled: profile.autoSummarizeComments, chosen: profile.autoSummarizeSources, keys: Array(commentItems.prefix(Self.sourcesShown))
                    )
                    VStack(alignment: .leading, spacing: 6) {
                        Text(vaultId == nil ? "All boards (\(items.count))" : "All in this space (\(items.count))")
                            .font(.subheadline.weight(.semibold))
                        FlowLayout(spacing: 6, fits: true) {
                            aiTogglePill(
                                title: "Auto-digest",
                                active: allDigestOn,
                                busy: batchBusy,
                                accessibilityLabel: "Auto-digest for \(everyBoard)"
                            ) {
                                toggleBatchAiSetting(targets: items, kind: .digest, nextOn: !allDigestOn)
                            }
                            aiTogglePill(
                                title: "Post on open",
                                active: allPostOn,
                                busy: batchBusy,
                                accessibilityLabel: "Auto-summarize post on open for \(everyBoard)"
                            ) {
                                toggleBatchAiSetting(targets: items, kind: .post, nextOn: !allPostOn)
                            }
                            if !commentItems.isEmpty {
                                aiTogglePill(
                                    title: "Comments on open",
                                    active: allCommentsOn,
                                    busy: batchBusy,
                                    accessibilityLabel: "Auto-summarize comments on open for \(everyBoard)"
                                ) {
                                    toggleBatchAiSetting(targets: commentItems, kind: .comments, nextOn: !allCommentsOn)
                                }
                            }
                        }
                    }
                    .padding(.vertical, 3)
                }

                ForEach(listed, id: \.self) { key in
                    let displayLabel = boardLabel(key)
                    let digestOn = FeedDigest.isSourceAutoSummarizeEnabled(enabled: profile.autoDigest, selectedSources: profile.autoDigestSources, sourceKey: key)
                    let postOn = FeedDigest.isSourceAutoSummarizeEnabled(enabled: profile.autoSummarizePosts, selectedSources: profile.autoSummarizePostSources, sourceKey: key)
                    let commentsOn = FeedDigest.isSourceAutoSummarizeEnabled(enabled: profile.autoSummarizeComments, selectedSources: profile.autoSummarizeSources, sourceKey: key)
                    let supportsComments = FeedDigest.sourceKeySupportsComments(key)

                    VStack(alignment: .leading, spacing: 5) {
                        Text(displayLabel)
                            .font(.subheadline.weight(.medium))
                        FlowLayout(spacing: 6, fits: true) {
                            aiTogglePill(
                                title: "Auto-digest",
                                active: digestOn,
                                busy: batchBusy || (aiSavingCounts["\(key):digest"] ?? 0) > 0,
                                accessibilityLabel: "Auto-digest for \(displayLabel)"
                            ) {
                                toggleSingleBoardAiSetting(sourceKey: key, boardLabel: displayLabel, kind: .digest, nextOn: !digestOn)
                            }
                            aiTogglePill(
                                title: "Post on open",
                                active: postOn,
                                busy: batchBusy || (aiSavingCounts["\(key):post"] ?? 0) > 0,
                                accessibilityLabel: "Auto-summarize post on open for \(displayLabel)"
                            ) {
                                toggleSingleBoardAiSetting(sourceKey: key, boardLabel: displayLabel, kind: .post, nextOn: !postOn)
                            }
                            if supportsComments {
                                aiTogglePill(
                                    title: "Comments on open",
                                    active: commentsOn,
                                    busy: batchBusy || (aiSavingCounts["\(key):comments"] ?? 0) > 0,
                                    accessibilityLabel: "Auto-summarize comments on open for \(displayLabel)"
                                ) {
                                    toggleSingleBoardAiSetting(sourceKey: key, boardLabel: displayLabel, kind: .comments, nextOn: !commentsOn)
                                }
                            }
                        }
                    }
                    .padding(.vertical, 2)
                }
            }
        } header: {
            Text(vaultId != nil ? "Per-board AI summaries (this space)" : "Per-board AI summaries")
        } footer: {
            Text("Auto-digest runs in the background (pauses at 20 calls left) · Post on open (120+ chars) · Comments on open (5+ comments) · Shared cache uses 0 quota.")
        }
    }

    @ViewBuilder
    private func aiTogglePill(
        title: String,
        active: Bool,
        busy: Bool,
        accessibilityLabel: String,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            Text(title)
                .font(.caption2.weight(active ? .semibold : .regular))
                .foregroundStyle(active ? Theme.accent : Theme.muted)
                .padding(.horizontal, 8)
                .padding(.vertical, 3)
                .background(active ? Theme.accentSoft : Theme.sunken, in: Capsule())
                .overlay(Capsule().strokeBorder(active ? Theme.accent : Theme.line, lineWidth: 1))
        }
        .buttonStyle(.plain)
        .disabled(busy || saving || resetting || model.viewOnly)
        .accessibilityLabel(accessibilityLabel)
        .accessibilityAddTraits(active ? .isSelected : [])
    }

    /// Chips for what to see more or less of. Each press goes Normal, +2, −2, Normal; without one, what was learned shows.
    @ViewBuilder
    private func weightSection(
        title: String, bucket: WeightBucket, items: [(key: String, label: String)], explicit: [String: Double], learned: [String: Double]
    ) -> some View {
        if !items.isEmpty {
            Section(title) {
                FlowLayout(spacing: 6, fits: true) {
                    ForEach(items, id: \.key) { key, label in
                        let chosen = explicit[key] ?? 0
                        let auto = learned[key] ?? 0
                        let badge: String? = chosen != 0
                            ? (chosen > 0 ? "+" : "") + chosen.formatted(.number.locale(Locale(identifier: "en_US")))
                            : auto != 0 ? String(format: auto > 0 ? "auto +%.1f" : "auto %.1f", auto) : nil
                        let tint = chosen > 0 ? Theme.accent : chosen < 0 ? Theme.alert : Theme.muted
                        let fill = chosen > 0 ? Theme.accentSoft : chosen < 0 ? Theme.alert.opacity(0.12) : Theme.sunken
                        Button {
                            cycleWeight(bucket: bucket, key: key, label: label)
                        } label: {
                            HStack(spacing: 4) {
                                Text(label)
                                if let badge { Text(badge).font(.caption2.monospacedDigit()).foregroundStyle(tint) }
                            }
                            .font(.caption.weight(chosen != 0 ? .semibold : .regular))
                            .padding(.horizontal, 10)
                            .padding(.vertical, 6)
                            .background(fill, in: Capsule())
                            .overlay(Capsule().strokeBorder(chosen != 0 ? tint.opacity(0.4) : Theme.line, lineWidth: 1))
                        }
                        .buttonStyle(.plain)
                        .disabled(saving || resetting)
                        .accessibilityValue(chosen > 0 ? "boosted" : chosen < 0 ? "dialed down" : "normal")
                        .accessibilityHint(chosen > 0 ? "Dials down" : chosen < 0 ? "Resets" : "Boosts")
                    }
                }
            }
        }
    }

    private func formatHour(_ hour: Int) -> String {
        let h12 = hour % 12 == 0 ? 12 : hour % 12
        return "\(h12):00 \(hour < 12 ? "AM" : "PM")"
    }

    private func syncFields(from p: FeedTasteProfile) {
        interestPrompt = p.interestPrompt
        let canonProfile = FeedDigest.canonicalFeedLang(p.lang)
        aiLang = canonProfile == FeedDigest.summaryLangAuto ? "" : canonProfile
        spaceSummaryLang = FeedDigest.canonicalFeedLang(vault?.chat?.feed?.summaryLang)
        serendipity = min(0.5, max(0.0, p.serendipity))
        morningHour = p.morningBriefingHour ?? -1
        morningPush = p.morningBriefingPush
    }

    @MainActor
    private func saveSpaceSummaryLang(_ nextLang: String, for targetVault: Vault) async {
        guard targetVault.isAdmin, !model.viewOnly else { return }
        let expectedAccount = model.accountId
        let targetVaultId = targetVault.id
        savingSpaceLang = true
        defer {
            if model.accountId == expectedAccount && vaultId == targetVaultId {
                savingSpaceLang = false
            }
        }
        var chat = targetVault.chat ?? Vault.ChatSettings()
        var fs = chat.feed ?? Vault.FeedSettings(enabled: targetVault.isFeedSpace ? true : nil)
        fs.summaryLang = nextLang.isEmpty ? nil : nextLang
        chat.feed = fs.normalized ?? (targetVault.isFeedSpace ? Vault.FeedSettings(enabled: true) : nil)
        do {
            try await VaultEncryption(model: model).save(targetVault, VaultChanges(chat: .some(chat.normalized)), sync: false)
            await model.sync?.sync()
            guard !Task.isCancelled, model.accountId == expectedAccount, vaultId == targetVaultId else { return }
            FeedDigestCacheStore.shared.clearForVault(accountId: expectedAccount, vaultId: targetVaultId)
            FeedAutoSummarizeStore.shared.clearForVault(accountId: expectedAccount, vaultId: targetVaultId)
            model.say("Summary language set to \(spaceLangOptions.first { $0.code == nextLang }?.label ?? nextLang)")
        } catch {
            guard model.accountId == expectedAccount, vaultId == targetVaultId else { return }
            spaceSummaryLang = FeedDigest.canonicalFeedLang(vault?.chat?.feed?.summaryLang)
            model.say(PttFeeds.friendlyError(error, fallback: "Could not save summary language."))
        }
    }

    private static func fetchSpaceFeedsForScope(api: ServerAPI, vaultId targetVaultId: String?, allowed: Bool) async -> [SpaceFeedItem] {
        guard allowed, let targetVaultId else { return [] }
        return (try? await api.listSpaceFeeds(vaultId: targetVaultId)) ?? []
    }

    private func isTargetUnlocked(_ targetVaultId: String?) -> Bool {
        guard let targetVaultId else { return true }
        return !model.lockedVaults.contains(targetVaultId)
    }

    @MainActor
    private func loadState() async {
        let expectedAccount = model.accountId
        let targetVaultId = vaultId
        let api = model.api
        let canLoadFeeds = !model.viewOnly && targetVaultId != nil && (vault?.isEncrypted == false) && (vault?.isAdmin == true)
        // Loaded again as a space is unlocked or locked: what's typed and not saved yet stays.
        let first = lastConfirmedProfile == nil
        loading = first
        loadError = nil
        async let feedsResult = Self.fetchSpaceFeedsForScope(api: api, vaultId: targetVaultId, allowed: canLoadFeeds)
        do {
            let res = try await api.fetchFeedDigest(vaultId: targetVaultId, limit: 100, privateSpaces: model.unlockedPrivateFeeds)
            let loadedFeeds = await feedsResult
            guard !Task.isCancelled, model.accountId == expectedAccount, vaultId == targetVaultId, isTargetUnlocked(targetVaultId) else { return }
            profile = res.profile
            lastConfirmedProfile = res.profile
            enrichments = res.enrichments
            configuredSources = res.configuredSources ?? []
            usage = res.usage
            aiAvailable = res.aiAvailable
            spaceFeeds = loadedFeeds
            if first { syncFields(from: res.profile) }
            FeedAutoSummarizeStore.shared.updatePrefs(accountId: expectedAccount, profile: res.profile)
            FeedInteractionsStore.shared.updateProfile(accountId: expectedAccount, profile: res.profile)
            FeedDigestCacheStore.shared.patchProfile(accountId: expectedAccount, profile: res.profile)
        } catch {
            _ = await feedsResult
            guard !Task.isCancelled, model.accountId == expectedAccount, vaultId == targetVaultId else { return }
            if first { loadError = PttFeeds.friendlyError(error, fallback: "Could not load algorithm preferences.") }
        }
        if model.accountId == expectedAccount && vaultId == targetVaultId {
            loading = false
        }
    }

    /// Says what was done to a board, topic or author, unless a space was locked since: it may be one of that space's.
    private func sayUnlessLockedSince(_ before: Set<String>, _ words: String) {
        if model.lockedVaults.isSubset(of: before) { model.say(words) }
    }

    @MainActor
    private func toggleSingleBoardAiSetting(sourceKey: String, boardLabel: String, kind: BoardAiKind, nextOn: Bool) {
        guard spaceCloudAiAllowed, aiAvailable, let cur = profile else { return }
        let all = allUserSourceKeys(for: cur)
        let known = kind == .comments ? all.filter { FeedDigest.sourceKeySupportsComments($0) } : all
        var optimistic = cur
        switch kind {
        case .digest:
            let next = FeedDigest.togglePerBoardAutoSummarize(enabled: cur.autoDigest, selectedSources: cur.autoDigestSources, allKnownKeys: known, rawBoardKey: sourceKey, nextOn: nextOn)
            optimistic.autoDigest = next.enabled
            optimistic.autoDigestSources = next.sources
        case .post:
            let next = FeedDigest.togglePerBoardAutoSummarize(enabled: cur.autoSummarizePosts, selectedSources: cur.autoSummarizePostSources, allKnownKeys: known, rawBoardKey: sourceKey, nextOn: nextOn)
            optimistic.autoSummarizePosts = next.enabled
            optimistic.autoSummarizePostSources = next.sources
        case .comments:
            let next = FeedDigest.togglePerBoardAutoSummarize(enabled: cur.autoSummarizeComments, selectedSources: cur.autoSummarizeSources, allKnownKeys: known, rawBoardKey: sourceKey, nextOn: nextOn)
            optimistic.autoSummarizeComments = next.enabled
            optimistic.autoSummarizeSources = next.sources
        }
        if nextOn && kind.hasNoRoom(from: cur, to: optimistic) {
            model.say(FeedDigest.noMoreSources)
            return
        }
        let kindText: String = switch kind {
        case .digest: "background auto-digest"
        case .post: "post summary on open"
        case .comments: "comments summary on open"
        }
        persistAiBoardPatch(
            optimistic: optimistic,
            savingTag: "\(sourceKey):\(kind.rawValue)",
            successToast: "\(nextOn ? "Enabled" : "Disabled") \(kindText) for \(boardLabel)"
        )
    }

    @MainActor
    private func toggleBatchAiSetting(targets: [String], kind: BoardAiKind, nextOn: Bool) {
        guard spaceCloudAiAllowed, aiAvailable, !targets.isEmpty, let cur = profile else { return }
        let all = allUserSourceKeys(for: cur)
        let known = kind == .comments ? all.filter { FeedDigest.sourceKeySupportsComments($0) } : all
        var optimistic = cur
        switch kind {
        case .digest:
            let next = FeedDigest.toggleBatchAutoSummarize(enabled: cur.autoDigest, selectedSources: cur.autoDigestSources, allKnownKeys: known, rawTargetKeys: targets, nextOn: nextOn)
            optimistic.autoDigest = next.enabled
            optimistic.autoDigestSources = next.sources
        case .post:
            let next = FeedDigest.toggleBatchAutoSummarize(enabled: cur.autoSummarizePosts, selectedSources: cur.autoSummarizePostSources, allKnownKeys: known, rawTargetKeys: targets, nextOn: nextOn)
            optimistic.autoSummarizePosts = next.enabled
            optimistic.autoSummarizePostSources = next.sources
        case .comments:
            let next = FeedDigest.toggleBatchAutoSummarize(enabled: cur.autoSummarizeComments, selectedSources: cur.autoSummarizeSources, allKnownKeys: known, rawTargetKeys: targets, nextOn: nextOn)
            optimistic.autoSummarizeComments = next.enabled
            optimistic.autoSummarizeSources = next.sources
        }
        if nextOn && kind.hasNoRoom(from: cur, to: optimistic) {
            model.say(FeedDigest.noMoreSources)
            return
        }
        let kindText: String = switch kind {
        case .digest: "background auto-digest"
        case .post: "post summary on open"
        case .comments: "comments summary on open"
        }
        persistAiBoardPatch(
            optimistic: optimistic,
            savingTag: "__batch__:\(kind.rawValue)",
            successToast: "\(nextOn ? "Enabled" : "Disabled") \(kindText) for \(vaultId != nil ? "all boards in this space" : "all boards")"
        )
    }

    @MainActor
    private func persistAiBoardPatch(optimistic: FeedTasteProfile, savingTag: String, successToast: String) {
        let expectedAccount = model.accountId
        let lockedBefore = model.lockedVaults
        let targetVaultId = vaultId
        profileSeq &+= 1
        let seq = profileSeq
        profile = optimistic
        FeedAutoSummarizeStore.shared.updatePrefs(accountId: expectedAccount, profile: optimistic)
        FeedInteractionsStore.shared.updateProfile(accountId: expectedAccount, profile: optimistic)
        aiSavingCounts[savingTag, default: 0] += 1

        let prevTask = mutationQueue
        mutationQueue = Task { @MainActor in
            await prevTask?.value
            defer {
                if vaultId == targetVaultId && model.accountId == expectedAccount {
                    let left = (aiSavingCounts[savingTag] ?? 1) - 1
                    if left <= 0 { aiSavingCounts.removeValue(forKey: savingTag) }
                    else { aiSavingCounts[savingTag] = left }
                }
            }
            guard !Task.isCancelled,
                  model.accountId == expectedAccount,
                  vaultId == targetVaultId,
                  spaceCloudAiAllowed,
                  isTargetUnlocked(targetVaultId),
                  let latest = profile else { return }
            let patch = FeedTasteProfilePatch(
                autoDigest: latest.autoDigest,
                autoDigestSources: latest.autoDigestSources ?? [],
                autoSummarizePosts: latest.autoSummarizePosts ?? false,
                autoSummarizePostSources: latest.autoSummarizePostSources ?? [],
                autoSummarizeComments: latest.autoSummarizeComments ?? false,
                autoSummarizeSources: latest.autoSummarizeSources ?? []
            )
            do {
                let saved = try await model.api.saveFeedTasteProfile(patch)
                guard !Task.isCancelled,
                      model.accountId == expectedAccount,
                      vaultId == targetVaultId,
                      isTargetUnlocked(targetVaultId) else { return }
                lastConfirmedProfile = saved
                if seq == profileSeq {
                    profile = saved
                    FeedAutoSummarizeStore.shared.updatePrefs(accountId: expectedAccount, profile: saved)
                    FeedInteractionsStore.shared.updateProfile(accountId: expectedAccount, profile: saved)
                    FeedDigestCacheStore.shared.patchProfile(accountId: expectedAccount, profile: saved, rerankAll: true)
                    sayUnlessLockedSince(lockedBefore, successToast)
                }
            } catch {
                guard model.accountId == expectedAccount, vaultId == targetVaultId else { return }
                if seq == profileSeq, let confirmed = lastConfirmedProfile {
                    profile = confirmed
                    FeedAutoSummarizeStore.shared.updatePrefs(accountId: expectedAccount, profile: confirmed)
                    FeedInteractionsStore.shared.updateProfile(accountId: expectedAccount, profile: confirmed)
                }
                model.say(PttFeeds.friendlyError(error, fallback: "Could not update AI board setting."))
            }
        }
    }

    @MainActor
    private func enqueueSavePreferences() {
        let expectedAccount = model.accountId
        let targetVaultId = vaultId
        profileSeq &+= 1
        let seq = profileSeq
        saving = true

        let tz = TimeZone.current
        let promptCopy = interestPrompt
        let langCopy = aiLang
        let serendipityCopy = serendipity
        let morningHourCopy = morningHour
        let morningPushCopy = morningPush

        let prevTask = mutationQueue
        mutationQueue = Task { @MainActor in
            await prevTask?.value
            defer { if model.accountId == expectedAccount && vaultId == targetVaultId { saving = false } }
            guard !Task.isCancelled, model.accountId == expectedAccount, vaultId == targetVaultId, isTargetUnlocked(targetVaultId) else { return }
            let includeBriefing = spaceCloudAiAllowed && aiAvailable
            let patch = FeedTasteProfilePatch(
                lang: targetVaultId == nil ? langCopy : nil,
                interestPrompt: promptCopy,
                serendipity: serendipityCopy,
                morningBriefingHour: includeBriefing ? (morningHourCopy >= 0 ? .some(morningHourCopy) : .some(nil)) : nil,
                tzOffsetMinutes: includeBriefing ? tz.secondsFromGMT() / 60 : nil,
                timeZone: includeBriefing ? tz.identifier : nil,
                morningBriefingPush: includeBriefing ? (morningHourCopy >= 0 ? morningPushCopy : false) : nil
            )
            do {
                let saved = try await model.api.saveFeedTasteProfile(patch)
                guard !Task.isCancelled, model.accountId == expectedAccount, vaultId == targetVaultId, isTargetUnlocked(targetVaultId) else { return }
                lastConfirmedProfile = saved
                if seq == profileSeq {
                    profile = saved
                    syncFields(from: saved)
                    FeedAutoSummarizeStore.shared.updatePrefs(accountId: expectedAccount, profile: saved)
                    FeedInteractionsStore.shared.updateProfile(accountId: expectedAccount, profile: saved)
                    FeedDigestCacheStore.shared.patchProfile(accountId: expectedAccount, profile: saved, rerankAll: true)
                    model.say("Algorithm preferences saved")
                }
            } catch {
                guard model.accountId == expectedAccount, vaultId == targetVaultId else { return }
                model.say(PttFeeds.friendlyError(error, fallback: "Could not save preferences."))
            }
        }
    }

    @MainActor
    private func enqueueResetLearned() {
        let expectedAccount = model.accountId
        let targetVaultId = vaultId
        profileSeq &+= 1
        let seq = profileSeq
        resetting = true

        let prevTask = mutationQueue
        mutationQueue = Task { @MainActor in
            await prevTask?.value
            defer { if model.accountId == expectedAccount && vaultId == targetVaultId { resetting = false } }
            guard !Task.isCancelled, model.accountId == expectedAccount, vaultId == targetVaultId, isTargetUnlocked(targetVaultId) else { return }
            do {
                let saved = try await model.api.saveFeedTasteProfile(FeedTasteProfilePatch(resetLearned: true))
                guard !Task.isCancelled, model.accountId == expectedAccount, vaultId == targetVaultId, isTargetUnlocked(targetVaultId) else { return }
                lastConfirmedProfile = saved
                if seq == profileSeq {
                    profile = saved
                    syncFields(from: saved)
                    FeedSignalsStore.shared.resetSession()
                    FeedAutoSummarizeStore.shared.updatePrefs(accountId: expectedAccount, profile: saved)
                    FeedInteractionsStore.shared.updateProfile(accountId: expectedAccount, profile: saved)
                    FeedDigestCacheStore.shared.patchProfile(accountId: expectedAccount, profile: saved, rerankAll: true)
                    model.say("Cleared learned reading signals")
                }
            } catch {
                guard model.accountId == expectedAccount, vaultId == targetVaultId else { return }
                model.say(PttFeeds.friendlyError(error, fallback: "Could not reset signals."))
            }
        }
    }

    @MainActor
    private func cycleWeight(bucket: WeightBucket, key: String, label: String) {
        let expectedAccount = model.accountId
        let lockedBefore = model.lockedVaults
        let targetVaultId = vaultId
        profileSeq &+= 1
        let seq = profileSeq
        let prevTask = mutationQueue
        mutationQueue = Task { @MainActor in
            await prevTask?.value
            guard !Task.isCancelled, model.accountId == expectedAccount, vaultId == targetVaultId, isTargetUnlocked(targetVaultId) else { return }
            guard let previousProfile = profile else { return }
            var cur = previousProfile
            var dict: [String: Double]
            switch bucket {
            case .sources: dict = cur.sourceWeights ?? [:]
            case .kinds: dict = cur.kindWeights
            case .labels: dict = cur.labelWeights
            case .authors: dict = cur.authorWeights
            }
            let canonicalKey = bucket == .sources ? FeedDigest.normalizeSourceKey(key) : key
            let currentVal: Double = {
                if bucket == .sources {
                    if let exact = dict[canonicalKey] { return exact }
                    return dict.first { FeedDigest.normalizeSourceKey($0.key) == canonicalKey }?.value ?? 0
                }
                return dict[key] ?? 0
            }()
            let nextVal: Double = currentVal == 0 ? 2 : (currentVal > 0 ? -2 : 0)
            if bucket == .sources {
                for existingKey in Array(dict.keys) where FeedDigest.normalizeSourceKey(existingKey) == canonicalKey {
                    dict.removeValue(forKey: existingKey)
                }
                if nextVal != 0 { dict[canonicalKey] = nextVal }
            } else {
                if nextVal == 0 { dict.removeValue(forKey: key) } else { dict[key] = nextVal }
            }

            var patch = FeedTasteProfilePatch()
            switch bucket {
            case .sources: cur.sourceWeights = dict; patch.sourceWeights = dict
            case .kinds: cur.kindWeights = dict; patch.kindWeights = dict
            case .labels: cur.labelWeights = dict; patch.labelWeights = dict
            case .authors: cur.authorWeights = dict; patch.authorWeights = dict
            }
            profile = cur
            FeedInteractionsStore.shared.updateProfile(accountId: expectedAccount, profile: cur)
            do {
                let updated = try await model.api.saveFeedTasteProfile(patch)
                guard !Task.isCancelled, model.accountId == expectedAccount, vaultId == targetVaultId, isTargetUnlocked(targetVaultId) else { return }
                lastConfirmedProfile = updated
                if seq == profileSeq {
                    profile = updated
                    FeedAutoSummarizeStore.shared.updatePrefs(accountId: expectedAccount, profile: updated)
                    FeedInteractionsStore.shared.updateProfile(accountId: expectedAccount, profile: updated)
                    FeedDigestCacheStore.shared.patchProfile(accountId: expectedAccount, profile: updated, rerankAll: true)
                    sayUnlessLockedSince(lockedBefore, "\(nextVal > 0 ? "Boosted" : nextVal < 0 ? "Dialed down" : "Reset") \(label)")
                }
            } catch {
                guard model.accountId == expectedAccount, vaultId == targetVaultId else { return }
                if seq == profileSeq, let confirmed = lastConfirmedProfile {
                    profile = confirmed
                    FeedAutoSummarizeStore.shared.updatePrefs(accountId: expectedAccount, profile: confirmed)
                    FeedInteractionsStore.shared.updateProfile(accountId: expectedAccount, profile: confirmed)
                }
                model.say(PttFeeds.friendlyError(error, fallback: "Could not update weight."))
            }
        }
    }
}
