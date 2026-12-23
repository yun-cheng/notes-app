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
        }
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
        case advanced = "Bridge & OPML"
    }

    private enum BusyAction: Equatable { case sync, pause, rotate, remove, saveFilters }

    private struct RevealedToken: Equatable {
        let title: String
        let token: String
        let pushUrl: String
    }

    private static let maxFeedsPerVault = 25
    private static let intervalOptions: [(minutes: Int, label: String)] = [
        (15, "Every 15m"),
        (30, "Every 30m"),
        (60, "Every 1h"),
        (360, "Every 6h"),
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

    // Personal AI on-open auto-summarize preferences (per board)
    private enum OnOpenSummaryKind: String { case post, comments }
    @State private var aiProfile: FeedTasteProfile?
    @State private var lastConfirmedAiProfile: FeedTasteProfile?
    @State private var aiAvailable = false
    @State private var aiSavingCounts: [String: Int] = [:]
    @State private var aiSaveQueue: Task<Void, Never>?
    @State private var aiSeq = 0

    private var vault: Vault? { model.vault(vaultId) }
    private var remainingSlots: Int { max(0, Self.maxFeedsPerVault - feeds.count) }
    private var cloudAiEnabled: Bool {
        guard let vault else { return false }
        return !vault.isEncrypted && vault.allowsCloudTranslate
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
        .onChange(of: model.lockEpoch) { _, _ in
            revealedToken = nil
            if let v = vault, model.lockedVaults.contains(v.id) {
                aiSeq &+= 1
                aiSaveQueue?.cancel()
                aiSaveQueue = nil
                aiProfile = nil
                lastConfirmedAiProfile = nil
                aiAvailable = false
                aiSavingCounts = [:]
            }
        }
        .onDisappear {
            aiSaveQueue?.cancel()
            aiSaveQueue = nil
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
                        Text("Loading feed sources…").foregroundStyle(Theme.muted)
                    }
                } else if let loadError {
                    VStack(alignment: .leading, spacing: 6) {
                        Text(loadError).font(.callout).foregroundStyle(Theme.alert)
                        Button("Retry") { Task { await loadFeeds() } }
                    }
                } else if feeds.isEmpty && !adding {
                    VStack(alignment: .leading, spacing: 6) {
                        Text("No feed sources connected").font(.subheadline.weight(.medium))
                        Text("Follow RSS websites, YouTube, Reddit, PTT boards, Dcard forums, or push bridges in this space.")
                            .font(.caption)
                            .foregroundStyle(Theme.muted)
                        Button("Add feed source") { startAdding() }
                            .buttonStyle(.borderedProminent)
                            .controlSize(.small)
                            .padding(.top, 2)
                    }
                    .padding(.vertical, 4)
                } else {
                    ForEach(feeds) { feed in
                        feedRow(feed)
                    }
                    if !adding && remainingSlots > 0 {
                        Button(action: startAdding) {
                            Label("Add feed source", systemImage: "plus")
                        }
                    }
                    if !cloudAiEnabled {
                        Text("Enable Cloud AI in Privacy & AI to turn on per-board auto-summaries when opening posts.")
                            .font(.caption)
                            .foregroundStyle(Theme.muted)
                    }
                }
            } header: {
                HStack {
                    Text("Connected sources")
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
                Button("Remove", role: .destructive) {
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
                Button("Rotate token", role: .destructive) {
                    pendingRotate = nil
                    Task { await rotateToken(target) }
                }
            }
            Button("Cancel", role: .cancel) { pendingRotate = nil }
        } message: {
            Text("The previous bridge token stops working immediately. You'll get a new one-time token to copy.")
        }
    }

    private func hasDcardContext(_ vault: Vault) -> Bool {
        if feeds.contains(where: { $0.platform.lowercased() == "dcard" }) { return true }
        return !(vault.chat?.feed?.dcardBoards ?? []).isEmpty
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
        dcardPrefHotLimit = fs?.dcardHotPrefetchLimit ?? 10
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
                    Label("One-time bridge token", systemImage: "key.fill")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(Theme.accent)
                    Spacer()
                    Button("Dismiss") { revealedToken = nil }
                        .font(.caption)
                        .buttonStyle(.borderless)
                }
                Text("Save this token for \(revealed.title) now — it won't be shown again.")
                    .font(.caption)
                    .foregroundStyle(Theme.muted)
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
                    .buttonStyle(.borderedProminent)
                    .controlSize(.small)
                    Button("Copy push URL") {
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
            let statusLine: String = {
                if isPush { return "Push bridge · \(feed.lastItemCount) imported" }
                let polled = feed.lastPolledAt.map { " · synced \(FeedDisplay.formatRelativeTime(ms: $0))" } ?? ""
                return "Every \(feed.intervalMinutes)m\(polled) · \(feed.lastItemCount) imported"
            }()
            Text(statusLine)
                .font(.caption)
                .foregroundStyle(Theme.muted)
            if aiAvailable, let aiProfile,
               !(isPush && feed.platform.lowercased() == "dcard" && !(vault?.chat?.feed?.dcardBoards ?? []).isEmpty) {
                let sourceKey = FeedDigest.spaceFeedSourceKey(feed)
                if !sourceKey.isEmpty {
                    let pttBoard = PttFeeds.parseBoardURL(feed.url)
                    let label = pttBoard.map { "PTT \($0)" } ?? feed.title
                    let supportsComments = feed.platform.lowercased() == "ptt" || feed.platform.lowercased() == "dcard"
                    onOpenAutoSummarizeRow(
                        sourceKey: sourceKey,
                        boardLabel: label,
                        profile: aiProfile,
                        supportsComments: supportsComments
                    )
                }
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
                    Button(editingFilterFeedId == feed.id ? "Done" : "Filters") {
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
            Picker("Min push", selection: $editMinPush) {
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
                .buttonStyle(.borderedProminent)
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
                .buttonStyle(.borderedProminent)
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
        case .rss: "Add & sync"
        case .ptt: "Add PTT board"
        case .dcard: dcardRsshubUrl.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "Create Dcard bridge" : "Add Dcard RSSHub"
        case .advanced: "Create push bridge"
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
                .buttonStyle(.borderedProminent)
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
        Section("Dcard boards & sync preferences") {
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
                Text("Every 30m").tag(30)
                Text("Every 1h").tag(60)
                Text("Every 3h").tag(180)
            }
            Picker("Hot-post prefetch", selection: $dcardPrefHotLimit) {
                Text("Off").tag(0)
                Text("Top 10").tag(10)
                Text("Top 30").tag(30)
            }
            Button(savingDcardPrefs ? "Saving…" : "Save Dcard preferences") {
                Task { await saveDcardPreferences(vault) }
            }
            .disabled(savingDcardPrefs)

            if aiAvailable, let aiProfile, let configuredBoards = vault.chat?.feed?.dcardBoards, !configuredBoards.isEmpty {
                VStack(alignment: .leading, spacing: 8) {
                    Text("Auto-summarize on open (per Dcard board)")
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(Theme.muted)
                    ForEach(configuredBoards, id: \.self) { alias in
                        let sourceKey = "dcard:\(alias.lowercased())"
                        let label = "Dcard \(DcardFeeds.forumDisplayName(alias: alias))"
                        VStack(alignment: .leading, spacing: 4) {
                            Text(label)
                                .font(.caption.weight(.medium))
                                .foregroundStyle(Theme.text)
                            onOpenAutoSummarizeRow(
                                sourceKey: sourceKey,
                                boardLabel: label,
                                profile: aiProfile,
                                supportsComments: true,
                                showPrefix: false
                            )
                        }
                        .padding(.vertical, 2)
                    }
                }
                .padding(.top, 4)
            }
        }
    }

    @ViewBuilder
    private func onOpenAutoSummarizeRow(
        sourceKey: String,
        boardLabel: String,
        profile: FeedTasteProfile,
        supportsComments: Bool,
        showPrefix: Bool = true
    ) -> some View {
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
        let postSaving = (aiSavingCounts["\(sourceKey):post"] ?? 0) > 0
        let commentsSaving = (aiSavingCounts["\(sourceKey):comments"] ?? 0) > 0
        FlowLayout(spacing: 6, fits: true) {
            if showPrefix {
                Text("On open:")
                    .font(.caption2.weight(.medium))
                    .foregroundStyle(Theme.muted)
            }
            Button {
                toggleBoardOnOpenSummary(sourceKey: sourceKey, boardLabel: boardLabel, kind: .post, nextOn: !postOn)
            } label: {
                Text("Post summary")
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
                    toggleBoardOnOpenSummary(sourceKey: sourceKey, boardLabel: boardLabel, kind: .comments, nextOn: !commentsOn)
                } label: {
                    Text("Comments summary")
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
        .padding(.vertical, 1)
    }

    private var allBoardSourceKeys: [String] {
        var set = Set<String>()
        var openVaultIds = Set<String>()
        for v in model.vaults {
            if v.isEncrypted || !v.allowsCloudTranslate { continue }
            if v.id != vaultId && (v.hidden || v.lock == .pin || model.lockedVaults.contains(v.id)) { continue }
            openVaultIds.insert(v.id)
            for b in v.chat?.feed?.dcardBoards ?? [] {
                let k = FeedDigest.normalizeSourceKey("dcard:\(b)")
                if !k.isEmpty { set.insert(k) }
            }
        }
        for f in feeds {
            if f.kind == "push" && f.platform.lowercased() == "dcard" { continue }
            let k = FeedDigest.spaceFeedSourceKey(f)
            if !k.isEmpty { set.insert(k) }
        }
        for c in model.index.live {
            guard c.type != .tag, let feed = c.feed, openVaultIds.contains(c.vaultId) else { continue }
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

    private static func fetchFeedsResult(api: ServerAPI, vaultId targetId: String) async -> Result<[SpaceFeedItem], Error> {
        do { return .success(try await api.listSpaceFeeds(vaultId: targetId)) }
        catch { return .failure(error) }
    }

    private static func fetchDigestIfNeeded(api: ServerAPI, vaultId targetId: String, allowed: Bool) async -> FeedDigestStateResponse? {
        guard allowed else { return nil }
        return try? await api.fetchFeedDigest(vaultId: targetId, limit: 1)
    }

    @MainActor
    private func loadFeedsAndAiPrefs(_ vault: Vault) async {
        let targetId = vault.id
        let expectedAccount = model.accountId
        let api = model.api
        let shouldLoadAi = vault.isAdmin && !model.viewOnly && !vault.isEncrypted && vault.allowsCloudTranslate
        aiSeq &+= 1
        let seq = aiSeq
        loading = true
        loadError = nil
        if !shouldLoadAi {
            aiProfile = nil
            lastConfirmedAiProfile = nil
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
                aiAvailable = res.aiAvailable
                FeedAutoSummarizeStore.shared.updatePrefs(accountId: expectedAccount, profile: res.profile)
            } else {
                aiAvailable = false
            }
        }
    }

    @MainActor
    private func toggleBoardOnOpenSummary(sourceKey: String, boardLabel: String, kind: OnOpenSummaryKind, nextOn: Bool) {
        guard !model.viewOnly, aiAvailable, !model.lockedVaults.contains(vaultId), let cur = aiProfile else { return }
        let targetVaultId = vaultId
        let expectedAccount = model.accountId
        aiSeq &+= 1
        let seq = aiSeq
        let known = allBoardSourceKeys

        var optimistic = cur
        switch kind {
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

        aiProfile = optimistic
        FeedAutoSummarizeStore.shared.updatePrefs(accountId: expectedAccount, profile: optimistic)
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
                  !model.lockedVaults.contains(targetVaultId),
                  let latest = aiProfile else { return }
            let patch = FeedTasteProfilePatch(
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
                    let kindText = kind == .post ? "post" : "comments"
                    model.say("\(nextOn ? "Enabled" : "Disabled") auto-summarize \(kindText) on open for \(boardLabel)")
                }
            } catch {
                guard !Task.isCancelled,
                      vaultId == targetVaultId,
                      model.accountId == expectedAccount,
                      !model.lockedVaults.contains(targetVaultId) else { return }
                if seq == aiSeq, let confirmed = lastConfirmedAiProfile {
                    aiProfile = confirmed
                    FeedAutoSummarizeStore.shared.updatePrefs(accountId: expectedAccount, profile: confirmed)
                }
                model.say(PttFeeds.friendlyError(error, fallback: "Could not update auto-summarize setting."))
            }
        }
    }

    @ViewBuilder
    private func refetchAndClearSection(_ vault: Vault) -> some View {
        Section("Maintenance") {
            let activeRss = feeds.filter { $0.kind == "rss" && !$0.paused }
            Button(refetchingAll ? "Refetching all…" : "Refetch & update posts") {
                Task { await refetchAll(activeRss) }
            }
            .disabled(refetchingAll || activeRss.isEmpty)

            if confirmClear {
                VStack(alignment: .leading, spacing: 8) {
                    Text("Clear imported feed posts in \(vault.name)?")
                        .font(.subheadline.weight(.semibold))
                    Toggle("Keep pinned posts", isOn: $clearKeepPinned)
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
                            .buttonStyle(.borderedProminent)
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
                    if !dcardBoards.isEmpty && vault.isFeedSpace {
                        var chat = vault.chat ?? Vault.ChatSettings()
                        var fs = chat.feed ?? Vault.FeedSettings(enabled: true)
                        fs.enabled = true
                        fs.dcardBoards = dcardBoards
                        chat.feed = fs
                        try? await VaultEncryption(model: model).save(vault, VaultChanges(chat: .some(chat.normalized)))
                        dcardPrefBoards = dcardBoards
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
        let targetId = vault.id
        savingDcardPrefs = true
        defer { if targetId == vaultId { savingDcardPrefs = false } }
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
            if targetId == vaultId { model.say("Dcard preferences saved") }
        } catch {
            if targetId == vaultId { model.say(PttFeeds.friendlyError(error, fallback: "Could not save Dcard preferences.")) }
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
            await model.sync?.sync()
            if refetchAfter && !activeRss.isEmpty {
                await refetchAll(activeRss)
            } else {
                let keptNote = res.keptPinned > 0 ? " (kept \(res.keptPinned) pinned)" : ""
                model.say("Cleared \(res.cleared) feed posts\(keptNote)")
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
                                updateFeedSettings(vault, done: "Default view updated") { $0.defaultMode = next == "latest" ? "latest" : nil }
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
                                updateFeedSettings(vault, done: days > 0 ? "Auto-prune set to \(days) days" : "Auto-prune off") {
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
                                updateFeedSettings(vault, done: on ? "Calm mode on" : "Calm mode off") {
                                    $0.calmMode = on ? true : nil
                                }
                            }
                        )) {
                            Text("Calm mode")
                            Text("Hides automatic unread badges and unread dividers for this space.")
                        }
                        .disabled(saving)
                    } header: {
                        Text("Reader preferences")
                    } footer: {
                        Text("Auto-prune always keeps pinned, commented, reminded, tagged, todo, and Drive-saved posts.")
                    }

                    Section {
                        VStack(alignment: .leading, spacing: 4) {
                            Text("Soft-mute keywords").font(.caption).foregroundStyle(Theme.muted)
                            TextField("spoilers, giveaway, …", text: $keywordsText, axis: .vertical)
                                .lineLimit(2...4)
                        }
                        VStack(alignment: .leading, spacing: 4) {
                            Text("Soft-mute authors or sources").font(.caption).foregroundStyle(Theme.muted)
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
                            updateFeedSettings(vault, done: "Soft-mute mufflers saved") {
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
    let vaultId: String

    private enum WeightBucket { case sources, kinds, labels, authors }

    private static let langOptions: [(code: String, label: String)] = [
        ("", "Follow device language"),
        ("zh-Hant", "繁體中文"),
        ("zh-Hans", "简体中文"),
        ("en", "English"),
        ("ja", "日本語"),
        ("ko", "한국어"),
    ]

    @State private var loading = true
    @State private var loadError: String?
    @State private var profile: FeedTasteProfile?
    @State private var usage: FeedAiUsage?
    @State private var aiAvailable = false
    @State private var saving = false
    @State private var resetting = false

    @State private var interestPrompt = ""
    @State private var aiLang = ""
    @State private var serendipity: Double = 0.15
    @State private var autoDigest = false
    @State private var autoDigestSources: [String] = []
    @State private var autoSummarizePosts = false
    @State private var autoSummarizePostSources: [String] = []
    @State private var autoSummarize = false
    @State private var autoSummarizeSources: [String] = []
    @State private var morningHour: Int = -1 // -1 = Off
    @State private var morningPush = false
    @State private var spaceFeeds: [SpaceFeedItem] = []
    @State private var weightQueue: Task<Void, Never>?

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
                } else if vault.isWithheld || model.viewOnly {
                    ContentUnavailableView("Feed algorithm unavailable", systemImage: "lock")
                } else {
                    algorithmForm
                }
            } else {
                ContentUnavailableView("Space not found", systemImage: "questionmark.folder")
            }
        }
        .navigationTitle("Feed algorithm")
        #if os(iOS)
        .navigationBarTitleDisplayMode(.inline)
        #endif
        .onChange(of: vaultId) { _, _ in
            weightQueue?.cancel()
            weightQueue = nil
            saving = false
            resetting = false
            profile = nil
            spaceFeeds = []
        }
        .onChange(of: model.accountId) { _, _ in
            weightQueue?.cancel()
            weightQueue = nil
            saving = false
            resetting = false
            profile = nil
            spaceFeeds = []
        }
        .onDisappear {
            weightQueue?.cancel()
            weightQueue = nil
        }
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
                if let usage {
                    Section {
                        HStack {
                            Label("AI daily quota", systemImage: "sparkles")
                            Spacer()
                            Text("AI today: \(usage.used)/\(usage.limit)")
                                .font(.caption.monospacedDigit())
                                .foregroundStyle(Theme.muted)
                        }
                        if let budget = profile.readingBudget, budget.emaDailyReads > 0 {
                            let pace = budget.emaDailyReads < 8 ? "Light" : (budget.emaDailyReads < 25 ? "Steady" : "Avid")
                            HStack {
                                Text("Adaptive pace")
                                Spacer()
                                Text("\(pace) reader · ~\(Int(round(budget.emaDailyReads))) posts/day")
                                    .font(.caption)
                                    .foregroundStyle(Theme.muted)
                            }
                        }
                    }
                }

                Section("Personalization") {
                    VStack(alignment: .leading, spacing: 4) {
                        Text("Interest prompt").font(.caption).foregroundStyle(Theme.muted)
                        TextField("Describe topics, industries, or writing styles you want prioritized…", text: $interestPrompt, axis: .vertical)
                            .lineLimit(3...6)
                    }
                    Picker("AI labels & summaries language", selection: $aiLang) {
                        ForEach(Self.langOptions, id: \.code) { opt in
                            Text(opt.label).tag(opt.code)
                        }
                    }
                    VStack(alignment: .leading, spacing: 4) {
                        HStack {
                            Text("Serendipity / Exploration")
                            Spacer()
                            Text("\(Int(round(serendipity * 100)))%")
                                .font(.caption.monospacedDigit())
                                .foregroundStyle(Theme.muted)
                        }
                        Slider(value: $serendipity, in: 0.0...0.5, step: 0.05)
                    }
                }

                if aiAvailable {
                    Section("Hands-free automation (Gemma 4)") {
                        Toggle("Auto-digest new feed posts in background", isOn: $autoDigest)
                        if autoDigest {
                            sourceScopeRow(title: "Auto-digest boards", selected: $autoDigestSources, profile: profile)
                        }
                        Toggle(isOn: $autoSummarizePosts) {
                            Text("Auto-summarize post when opening a post")
                            Text("120+ chars · reuses shared cache for 0 quota when available")
                        }
                        if autoSummarizePosts {
                            sourceScopeRow(title: "Auto-summarize post boards", selected: $autoSummarizePostSources, profile: profile)
                        }
                        Toggle("Auto-summarize comments when opening a post (5+ comments)", isOn: $autoSummarize)
                        if autoSummarize {
                            sourceScopeRow(title: "Auto-summarize comments boards", selected: $autoSummarizeSources, profile: profile)
                        }
                        Picker("Scheduled Morning Briefing", selection: $morningHour) {
                            Text("Off").tag(-1)
                            ForEach(0..<24, id: \.self) { h in
                                Text(formatHour(h)).tag(h)
                            }
                        }
                        Toggle("Send push notification when ready", isOn: $morningPush)
                            .disabled(morningHour < 0)
                    }
                }

                Section {
                    Button(saving ? "Saving…" : "Save algorithm preferences") {
                        Task { await savePreferences() }
                    }
                    .buttonStyle(.borderedProminent)
                    .disabled(saving || resetting)

                    Button(resetting ? "Resetting…" : "Reset learned signals", role: .destructive) {
                        Task { await resetLearned() }
                    }
                    .disabled(saving || resetting)
                }

                weightSection(title: "Boards & sources", prefix: "", bucket: .sources, explicit: profile.sourceWeights ?? [:], learned: derivedSourceLearned(profile))
                weightSection(title: "Content kinds", prefix: "", bucket: .kinds, explicit: profile.kindWeights, learned: profile.learnedKinds)
                weightSection(title: "Topic labels", prefix: "#", bucket: .labels, explicit: profile.labelWeights, learned: profile.learnedLabels)
                weightSection(title: "Authors & sources", prefix: "@", bucket: .authors, explicit: profile.authorWeights, learned: profile.learnedAuthors)
            }
        }
        .themedForm()
        .task(id: "\(model.accountId):\(vaultId)") { await loadState() }
    }

    private func knownSources(for profile: FeedTasteProfile) -> [String] {
        var seen = Set<String>()
        var ordered: [String] = []
        func add(_ raw: String) {
            let k = FeedDigest.normalizeSourceKey(raw)
            guard !k.isEmpty, seen.insert(k).inserted else { return }
            ordered.append(k)
        }
        for k in (profile.sourceWeights?.keys.sorted() ?? []) { add(k) }
        for k in (profile.sourceStats?.keys.sorted() ?? []) { add(k) }
        for k in (profile.autoDigestSources ?? []) { add(k) }
        for k in (profile.autoSummarizePostSources ?? []) { add(k) }
        for k in (profile.autoSummarizeSources ?? []) { add(k) }
        for k in autoDigestSources { add(k) }
        for k in autoSummarizePostSources { add(k) }
        for k in autoSummarizeSources { add(k) }

        for sf in spaceFeeds {
            if sf.kind == "push" && sf.platform.lowercased() == "dcard" { continue }
            add(FeedDigest.spaceFeedSourceKey(sf))
        }

        var allowedVaultIds = Set<String>()
        let relevantVaults: [Vault] = vault.map { [$0] } ?? model.vaults
        for v in relevantVaults {
            if v.isEncrypted || !v.allowsCloudTranslate { continue }
            if v.id != vaultId && (v.hidden || v.lock == .pin || model.lockedVaults.contains(v.id)) { continue }
            allowedVaultIds.insert(v.id)
            for alias in v.chat?.feed?.dcardBoards ?? [] {
                add("dcard:\(alias)")
            }
        }
        for c in model.index.live {
            guard c.type != .tag, !c.deleted, !c.archived, !c.template,
                  let feed = c.feed, allowedVaultIds.contains(c.vaultId) else { continue }
            add(FeedDigest.feedSourceKey(feed))
        }
        return Array(ordered.prefix(32))
    }

    @ViewBuilder
    private func sourceScopeRow(title: String, selected: Binding<[String]>, profile: FeedTasteProfile) -> some View {
        let available = knownSources(for: profile)
        VStack(alignment: .leading, spacing: 6) {
            Text(selected.wrappedValue.isEmpty ? "\(title): All boards" : "\(title): \(selected.wrappedValue.count) selected")
                .font(.caption)
                .foregroundStyle(Theme.muted)
            if !available.isEmpty {
                FlowLayout(spacing: 5) {
                    Button {
                        selected.wrappedValue = []
                    } label: {
                        Text("All boards")
                            .font(.caption.weight(selected.wrappedValue.isEmpty ? .semibold : .regular))
                            .padding(.horizontal, 8)
                            .padding(.vertical, 3)
                            .background(selected.wrappedValue.isEmpty ? Theme.accentSoft : Theme.sunken, in: Capsule())
                    }
                    .buttonStyle(.plain)
                    ForEach(available, id: \.self) { key in
                        let active = selected.wrappedValue.contains(key)
                        Button {
                            if active { selected.wrappedValue.removeAll { $0 == key } } else { selected.wrappedValue.append(key) }
                        } label: {
                            let label = FeedDigest.formatSourceKeyLabel(key)
                            Text(label.isEmpty ? key : label)
                                .font(.caption.weight(active ? .semibold : .regular))
                                .padding(.horizontal, 8)
                                .padding(.vertical, 3)
                                .background(active ? Theme.accentSoft : Theme.sunken, in: Capsule())
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
        }
    }

    private func derivedSourceLearned(_ profile: FeedTasteProfile) -> [String: Double] {
        var out: [String: Double] = [:]
        for (k, st) in profile.sourceStats ?? [:] {
            let total = st.a + st.b
            guard total > 0 else { continue }
            out[k] = (st.a / total - 0.5) * 4.0
        }
        return out
    }

    @ViewBuilder
    private func weightSection(title: String, prefix: String, bucket: WeightBucket, explicit: [String: Double], learned: [String: Double]) -> some View {
        let keys = Array(Set(explicit.keys).union(learned.keys)).sorted { a, b in
            let wa = abs(explicit[a] ?? 0) + abs(learned[a] ?? 0)
            let wb = abs(explicit[b] ?? 0) + abs(learned[b] ?? 0)
            return wa != wb ? wa > wb : a < b
        }
        if !keys.isEmpty {
            Section {
                FlowLayout(spacing: 6) {
                    ForEach(keys.prefix(24), id: \.self) { key in
                        let exp = explicit[key] ?? 0
                        let lrn = learned[key] ?? 0
                        let badge: String = {
                            if exp > 0 { return "+\(Int(exp))" }
                            if exp < 0 { return "\(Int(exp))" }
                            if abs(lrn) >= 0.05 { return String(format: "auto %+.1f", lrn) }
                            return "0"
                        }()
                        let fg: Color = exp > 0 ? Color.green : (exp < 0 ? Theme.alert : Theme.text)
                        let bg: Color = exp > 0 ? Color.green.opacity(0.14) : (exp < 0 ? Theme.alert.opacity(0.14) : Theme.sunken)
                        Button {
                            cycleWeight(bucket: bucket, key: key)
                        } label: {
                            HStack(spacing: 4) {
                                Text("\(prefix)\(key)")
                                Text(badge).font(.caption2.monospacedDigit()).foregroundStyle(fg)
                            }
                            .font(.caption.weight(exp != 0 ? .semibold : .regular))
                            .padding(.horizontal, 9)
                            .padding(.vertical, 4)
                            .background(bg, in: Capsule())
                        }
                        .buttonStyle(.plain)
                    }
                }
            } header: {
                Text(title)
            } footer: {
                Text("Tap a chip to cycle Normal → Boost (+2) → Less (-2) → Normal.")
            }
        }
    }

    private func formatHour(_ hour: Int) -> String {
        let h12 = hour % 12 == 0 ? 12 : hour % 12
        return "\(h12):00 \(hour < 12 ? "AM" : "PM")"
    }

    private func syncFields(from p: FeedTasteProfile) {
        interestPrompt = p.interestPrompt
        aiLang = p.lang
        serendipity = min(0.5, max(0.0, p.serendipity))
        autoDigest = p.autoDigest
        autoDigestSources = FeedDigest.sanitizeSourceKeyList(p.autoDigestSources)
        autoSummarizePosts = p.autoSummarizePosts ?? false
        autoSummarizePostSources = FeedDigest.sanitizeSourceKeyList(p.autoSummarizePostSources)
        autoSummarize = p.autoSummarizeComments ?? false
        autoSummarizeSources = FeedDigest.sanitizeSourceKeyList(p.autoSummarizeSources)
        morningHour = p.morningBriefingHour ?? -1
        morningPush = p.morningBriefingPush
    }

    private static func fetchSpaceFeedsForScope(api: ServerAPI, vaultId targetVaultId: String, allowed: Bool) async -> [SpaceFeedItem] {
        guard allowed else { return [] }
        return (try? await api.listSpaceFeeds(vaultId: targetVaultId)) ?? []
    }

    @MainActor
    private func loadState() async {
        let expectedAccount = model.accountId
        let targetVaultId = vaultId
        let api = model.api
        let canLoadFeeds = !model.viewOnly && (vault?.isEncrypted == false) && (vault?.isAdmin == true)
        loading = true
        loadError = nil
        async let feedsResult = Self.fetchSpaceFeedsForScope(api: api, vaultId: targetVaultId, allowed: canLoadFeeds)
        do {
            let res = try await api.fetchFeedDigest(vaultId: targetVaultId, limit: 1)
            let loadedFeeds = await feedsResult
            guard !Task.isCancelled, model.accountId == expectedAccount, vaultId == targetVaultId else { return }
            profile = res.profile
            usage = res.usage
            aiAvailable = res.aiAvailable
            spaceFeeds = loadedFeeds
            syncFields(from: res.profile)
            FeedAutoSummarizeStore.shared.updatePrefs(accountId: expectedAccount, profile: res.profile)
        } catch {
            _ = await feedsResult
            guard !Task.isCancelled, model.accountId == expectedAccount, vaultId == targetVaultId else { return }
            loadError = PttFeeds.friendlyError(error, fallback: "Could not load algorithm preferences.")
        }
        if model.accountId == expectedAccount && vaultId == targetVaultId {
            loading = false
        }
    }

    @MainActor
    private func savePreferences() async {
        let expectedAccount = model.accountId
        let targetVaultId = vaultId
        saving = true
        defer { if model.accountId == expectedAccount && vaultId == targetVaultId { saving = false } }
        let tz = TimeZone.current
        let patch = FeedTasteProfilePatch(
            lang: aiLang,
            interestPrompt: interestPrompt,
            serendipity: serendipity,
            autoDigest: autoDigest,
            autoDigestSources: autoDigestSources,
            autoSummarizePosts: autoSummarizePosts,
            autoSummarizePostSources: autoSummarizePostSources,
            autoSummarizeComments: autoSummarize,
            autoSummarizeSources: autoSummarizeSources,
            morningBriefingHour: morningHour >= 0 ? .some(morningHour) : .some(nil),
            tzOffsetMinutes: tz.secondsFromGMT() / 60,
            timeZone: tz.identifier,
            morningBriefingPush: morningHour >= 0 ? morningPush : false
        )
        do {
            let saved = try await model.api.saveFeedTasteProfile(patch)
            guard !Task.isCancelled, model.accountId == expectedAccount, vaultId == targetVaultId else { return }
            profile = saved
            syncFields(from: saved)
            FeedAutoSummarizeStore.shared.updatePrefs(accountId: expectedAccount, profile: saved)
            model.say("Algorithm preferences saved")
        } catch {
            guard !Task.isCancelled, model.accountId == expectedAccount, vaultId == targetVaultId else { return }
            model.say(PttFeeds.friendlyError(error, fallback: "Could not save preferences."))
        }
    }

    @MainActor
    private func resetLearned() async {
        let expectedAccount = model.accountId
        let targetVaultId = vaultId
        resetting = true
        defer { if model.accountId == expectedAccount && vaultId == targetVaultId { resetting = false } }
        do {
            let saved = try await model.api.saveFeedTasteProfile(FeedTasteProfilePatch(resetLearned: true))
            guard !Task.isCancelled, model.accountId == expectedAccount, vaultId == targetVaultId else { return }
            profile = saved
            syncFields(from: saved)
            FeedAutoSummarizeStore.shared.updatePrefs(accountId: expectedAccount, profile: saved)
            model.say("Learned signals reset")
        } catch {
            guard !Task.isCancelled, model.accountId == expectedAccount, vaultId == targetVaultId else { return }
            model.say(PttFeeds.friendlyError(error, fallback: "Could not reset learned signals."))
        }
    }

    @MainActor
    private func cycleWeight(bucket: WeightBucket, key: String) {
        let expectedAccount = model.accountId
        let targetVaultId = vaultId
        let prevTask = weightQueue
        weightQueue = Task { @MainActor in
            await prevTask?.value
            guard !Task.isCancelled, model.accountId == expectedAccount, vaultId == targetVaultId else { return }
            guard let previousProfile = profile else { return }
            var cur = previousProfile
            var dict: [String: Double]
            switch bucket {
            case .sources: dict = cur.sourceWeights ?? [:]
            case .kinds: dict = cur.kindWeights
            case .labels: dict = cur.labelWeights
            case .authors: dict = cur.authorWeights
            }
            let currentVal = dict[key] ?? 0
            let nextVal: Double = currentVal == 0 ? 2 : (currentVal > 0 ? -2 : 0)
            if nextVal == 0 { dict.removeValue(forKey: key) } else { dict[key] = nextVal }

            var patch = FeedTasteProfilePatch()
            switch bucket {
            case .sources: cur.sourceWeights = dict; patch.sourceWeights = dict
            case .kinds: cur.kindWeights = dict; patch.kindWeights = dict
            case .labels: cur.labelWeights = dict; patch.labelWeights = dict
            case .authors: cur.authorWeights = dict; patch.authorWeights = dict
            }
            profile = cur
            do {
                let updated = try await model.api.saveFeedTasteProfile(patch)
                guard !Task.isCancelled, model.accountId == expectedAccount, vaultId == targetVaultId else { return }
                profile = updated
            } catch {
                guard !Task.isCancelled, model.accountId == expectedAccount, vaultId == targetVaultId else { return }
                profile = previousProfile
                model.say(PttFeeds.friendlyError(error, fallback: "Could not update weight."))
            }
        }
    }
}
