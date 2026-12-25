import NotesKit
import SwiftUI
import UniformTypeIdentifiers

/// Horizontal capsule filter bar for Telegram chat types, shared by export import and live connect sheets.
struct TelegramChatTabBar: View {
    let chatTypes: [String]
    @Binding var activeTab: TelegramImport.ChatTab

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                ForEach(TelegramImport.ChatTab.allCases) { tab in
                    let count = chatTypes.filter { tab.matches(type: $0) }.count
                    if tab == .all || count > 0 {
                        Button {
                            activeTab = tab
                        } label: {
                            Text("\(tab.rawValue) (\(count))")
                                .font(.caption.weight(activeTab == tab ? .semibold : .regular))
                                .padding(.horizontal, 10)
                                .padding(.vertical, 5)
                                .background(Capsule().fill(activeTab == tab ? Theme.accent.opacity(0.18) : Theme.sunken))
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
            .padding(.vertical, 2)
        }
    }
}

/// Guided Telegram Desktop JSON export importer (single chat or full account export, folder or ZIP).
struct TelegramImportSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(WindowState.self) private var window
    @Environment(\.dismiss) private var dismiss

    private enum Stage { case pick, review, importing, done }
    private enum SortBy: String, CaseIterable { case latest = "Latest", name = "Name" }

    private enum SuffixMatch: Sendable {
        case unique(ImportFileSource)
        case ambiguous
    }

    private struct ReplyPreview: Sendable {
        let author: String
        let preview: String
    }

    private struct ScanResult: Sendable {
        let export: TelegramImport.Export
        let summaries: [String: TelegramImport.ChatSummary]
        let senders: [String: [TelegramImport.Sender]]
        let files: [String: ImportFileSource]
        let suffixes: [String: SuffixMatch]
        let error: String?

        static func failure(_ message: String?) -> ScanResult {
            ScanResult(
                export: TelegramImport.Export(chats: []),
                summaries: [:],
                senders: [:],
                files: [:],
                suffixes: [:],
                error: message
            )
        }
    }

    private struct PreparedChat: Sendable {
        let parsed: [TelegramImport.Message]
        let previewByMsgId: [Int64: ReplyPreview]
        let pinnedAtByMsgId: [Int64: Int64]
    }

    private struct PendingPin: Sendable {
        let cardId: String
        let pinAt: Int64
    }

    private enum MediaImportResult {
        case attached(JSONValue, mediaKind: String)
        case fallback(String)
        case failed
    }

    @State private var stage: Stage = .pick
    @State private var showImporter = false
    @State private var scanning = false
    @State private var scanError: String?

    @State private var exportData = TelegramImport.Export(chats: [])
    @State private var summariesByChat: [String: TelegramImport.ChatSummary] = [:]
    @State private var sendersByChat: [String: [TelegramImport.Sender]] = [:]
    @State private var filesByRelPath: [String: ImportFileSource] = [:]
    @State private var filesBySuffix: [String: SuffixMatch] = [:]
    @State private var securityScope = SecurityScopedURLs()

    @State private var selectedChatIds: Set<String> = []
    @State private var meByChat: [String: String] = [:]
    @State private var activeTab: TelegramImport.ChatTab = .all
    @State private var sortBy: SortBy = .latest
    @State private var searchText = ""

    @State private var currentChatName = ""
    @State private var doneMessages = 0
    @State private var totalMessages = 0
    @State private var importedCount = 0
    @State private var skippedExisting = 0
    @State private var failedCount = 0
    @State private var firstVaultId: String?
    @State private var cancelled = false
    @State private var scanTask: Task<Void, Never>?
    @State private var importTask: Task<Void, Never>?

    var body: some View {
        NavigationStack {
            Group {
                switch stage {
                case .pick: pickView
                case .review: reviewView
                case .importing: importingView
                case .done: doneView
                }
            }
            .navigationTitle("Import from Telegram")
            #if os(iOS)
            .navigationBarTitleDisplayMode(.inline)
            #endif
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    if stage == .importing {
                        Button("Stop") {
                            cancelled = true
                            importTask?.cancel()
                        }
                    } else {
                        Button("Close") { dismiss() }
                    }
                }
            }
        }
        #if os(macOS)
        .frame(minWidth: 460, minHeight: 480)
        #endif
        .interactiveDismissDisabled(stage == .importing || scanning)
        .fileImporter(
            isPresented: $showImporter,
            allowedContentTypes: [.folder, .zip, .json],
            allowsMultipleSelection: true
        ) { result in
            guard case .success(let urls) = result, !urls.isEmpty else { return }
            scan(urls)
        }
        .onDisappear {
            cancelled = true
            scanTask?.cancel()
            importTask?.cancel()
            // Running tasks release security-scoped URLs after cancelling so in-flight reads don't lose access.
            if scanTask == nil && importTask == nil {
                releaseSecurityURLs()
            }
        }
    }

    // MARK: - Stage 1: Pick

    private var pickView: some View {
        Form {
            Section {
                Text("In Telegram Desktop, open a chat (or Settings → Advanced → Export Telegram data) and choose **Machine-readable JSON**. Pick the exported folder, ZIP archive, or `result.json` here.")
                    .font(.subheadline)
                    .foregroundStyle(Theme.muted)
                Button {
                    showImporter = true
                } label: {
                    Label(scanning ? "Reading export…" : "Choose export folder or ZIP…", systemImage: "folder.badge.plus")
                }
                .prominentOnAccent()
                .disabled(scanning)
                if scanning {
                    HStack(spacing: 8) {
                        ProgressView().controlSize(.small)
                        Text("Scanning Telegram export…").font(.caption).foregroundStyle(Theme.muted)
                    }
                }
                if let scanError {
                    Text(scanError).font(.caption).foregroundStyle(Theme.alert)
                }
            } header: {
                Text("Export files")
            } footer: {
                Text("Everything stays on your device until it syncs to your account. Re-importing the same chat skips messages already here.")
            }
        }
        .formStyle(.grouped)
    }

    // MARK: - Stage 2: Review & pick chats

    private var shownChats: [TelegramImport.Chat] {
        let q = searchText.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let filtered = exportData.chats.filter { chat in
            guard activeTab.matches(type: chat.type) else { return false }
            if q.isEmpty { return true }
            return chat.name.lowercased().contains(q)
        }
        switch sortBy {
        case .name:
            return filtered.sorted { $0.name.localizedCaseInsensitiveCompare($1.name) == .orderedAscending }
        case .latest:
            return filtered.sorted { a, b in
                let ta = summariesByChat[a.id]?.to ?? 0
                let tb = summariesByChat[b.id]?.to ?? 0
                if ta != tb { return ta > tb }
                return a.name.localizedCaseInsensitiveCompare(b.name) == .orderedAscending
            }
        }
    }

    private var reviewView: some View {
        let shown = shownChats
        let importableShown = shown.filter(\.canBringIn)
        let allShownSelected = !importableShown.isEmpty && importableShown.allSatisfy { selectedChatIds.contains($0.id) }
        let selectedChats = exportData.chats.filter { selectedChatIds.contains($0.id) }
        let groupChatsNeedingMe = selectedChats.filter { !$0.isSavedMessages && (sendersByChat[$0.id]?.count ?? 0) > 1 }

        return Form {
            Section {
                TelegramChatTabBar(chatTypes: exportData.chats.map(\.type), activeTab: $activeTab)
                if exportData.chats.count >= 6 {
                    TextField("Search chats…", text: $searchText)
                }
                HStack {
                    Picker("Sort", selection: $sortBy) {
                        ForEach(SortBy.allCases, id: \.self) { Text($0.rawValue).tag($0) }
                    }
                    .pickerStyle(.segmented)
                    .segmentedAccentTint()
                    .frame(maxWidth: 180)
                    Spacer()
                    if !importableShown.isEmpty {
                        Button(allShownSelected ? "Clear shown" : "Select all shown") {
                            if allShownSelected {
                                for c in importableShown { selectedChatIds.remove(c.id) }
                            } else {
                                for c in importableShown { selectedChatIds.insert(c.id) }
                            }
                        }
                        .font(.caption)
                    }
                }
            }

            Section("Chats (\(selectedChatIds.count) selected)") {
                if shown.isEmpty {
                    Text("No chats match.").foregroundStyle(Theme.muted)
                } else {
                    ForEach(shown) { chat in
                        let sum = summariesByChat[chat.id] ?? TelegramImport.ChatSummary()
                        let existing = existingVault(forChatId: chat.id)
                        HStack(spacing: 10) {
                            if chat.canBringIn {
                                Toggle(isOn: Binding(
                                    get: { selectedChatIds.contains(chat.id) },
                                    set: { on in
                                        if on { selectedChatIds.insert(chat.id) } else { selectedChatIds.remove(chat.id) }
                                    }
                                )) {
                                    chatRowLabel(chat: chat, summary: sum, existing: existing)
                                }
                            } else {
                                chatRowLabel(chat: chat, summary: sum, existing: existing)
                                Spacer()
                                Text("Coming later")
                                    .font(.caption2)
                                    .foregroundStyle(Theme.muted)
                                    .padding(.horizontal, 8)
                                    .padding(.vertical, 3)
                                    .background(Capsule().fill(Theme.sunken))
                            }
                        }
                    }
                }
            }

            if !groupChatsNeedingMe.isEmpty {
                Section("Which one is you?") {
                    ForEach(groupChatsNeedingMe) { chat in
                        let senders = sendersByChat[chat.id] ?? []
                        Picker(chat.name, selection: Binding(
                            get: { meByChat[chat.id] ?? "" },
                            set: { meByChat[chat.id] = $0 }
                        )) {
                            Text("None of these").tag("")
                            ForEach(senders) { s in
                                Text("\(s.name) (\(s.messages))").tag(s.id)
                            }
                        }
                    }
                }
            }

            Section {
                Button {
                    startImport()
                } label: {
                    let msgCount = selectedChats.reduce(0) { $0 + (summariesByChat[$1.id]?.messages ?? 0) }
                    Text("Import \(selectedChats.count) \(selectedChats.count == 1 ? "chat" : "chats") (\(msgCount.formatted()) messages)")
                }
                .prominentOnAccent()
                .disabled(selectedChats.isEmpty)
            }
        }
        .formStyle(.grouped)
    }

    private func chatRowLabel(chat: TelegramImport.Chat, summary: TelegramImport.ChatSummary, existing: Vault?) -> some View {
        VStack(alignment: .leading, spacing: 2) {
            HStack(spacing: 6) {
                Text(chat.name).fontWeight(.medium)
                if existing != nil {
                    Text("Updates space")
                        .font(.caption2)
                        .foregroundStyle(Theme.accent)
                }
            }
            Text("\(summary.messages.formatted()) messages" + (summary.media > 0 ? " · \(summary.media.formatted()) media" : ""))
                .font(.caption)
                .foregroundStyle(Theme.muted)
        }
    }

    // MARK: - Stage 3: Importing

    private var importingView: some View {
        VStack(spacing: 16) {
            Spacer()
            ProgressView(value: Double(doneMessages), total: Double(max(1, totalMessages)))
                .frame(maxWidth: 320)
            Text("Importing \(currentChatName)…").font(.headline)
            Text("\(doneMessages.formatted()) of \(totalMessages.formatted()) messages")
                .font(.subheadline)
                .foregroundStyle(Theme.muted)
            Spacer()
        }
        .padding()
    }

    // MARK: - Stage 4: Done

    private var doneView: some View {
        Form {
            Section("Import complete") {
                LabeledContent("Imported", value: "\(importedCount.formatted())")
                if skippedExisting > 0 {
                    LabeledContent("Skipped (already imported)", value: "\(skippedExisting.formatted())")
                }
                if failedCount > 0 {
                    LabeledContent("Failed", value: "\(failedCount.formatted())")
                }
            }
            Section {
                if let vid = firstVaultId {
                    Button("Open imported space") {
                        window.page = .journal(StreamFilter(vaultId: vid))
                        dismiss()
                    }
                    .prominentOnAccent()
                }
                Button("Done") { dismiss() }
            }
        }
        .formStyle(.grouped)
    }

    // MARK: - Helpers

    private func existingVault(forChatId chatId: String) -> Vault? {
        model.vaults.first { !$0.isWithheld && $0.chat?.telegram?.chat == chatId }
    }

    private func releaseSecurityURLs() {
        securityScope.release()
        filesByRelPath = [:]
        filesBySuffix = [:]
    }

    private func scan(_ urls: [URL]) {
        scanTask?.cancel()
        scanning = true
        scanError = nil
        releaseSecurityURLs()
        securityScope.acquire(urls)
        scanTask = Task {
            defer { scanTask = nil }
            let result = await runDetached { Self.scanExports(urls: urls) }
            scanning = false
            if Task.isCancelled {
                releaseSecurityURLs()
                return
            }
            if let err = result.error {
                scanError = err
                return
            }
            applyScanResult(result)
        }
    }

    private func applyScanResult(_ result: ScanResult) {
        exportData = result.export
        summariesByChat = result.summaries
        sendersByChat = result.senders
        filesByRelPath = result.files
        filesBySuffix = result.suffixes
        var guessed: [String: String] = [:]
        for chat in result.export.chats {
            if let me = TelegramImport.guessMe(chat, known: result.export.me) {
                guessed[chat.id] = me
            }
        }
        meByChat = guessed
        selectedChatIds = Set(result.export.chats.filter(\.canBringIn).map(\.id))
        stage = .review
    }

    private nonisolated static func scanExports(urls: [URL]) -> ScanResult {
        var exports: [TelegramImport.Export] = []
        var files: [String: ImportFileSource] = [:]
        var totalJsonBytes = 0
        let maxCumulativeJsonBytes = 256 * 1024 * 1024
        let decoder = JSONDecoder()

        func parseExport(from source: ImportFileSource, folder: String) {
            let remaining = maxCumulativeJsonBytes - totalJsonBytes
            guard !Task.isCancelled, remaining > 0,
                  let data = try? source.read(maxBytes: min(128 * 1024 * 1024, remaining)),
                  let json = try? decoder.decode(JSONValue.self, from: data),
                  let parsed = TelegramImport.readExport(json: json, folder: folder) else { return }
            totalJsonBytes += data.count
            exports.append(parsed)
        }

        // Each picked folder or ZIP gets its own root in the keys, so two exports' `photos/1.jpg` don't collide.
        do {
            try ImportFileSource.walk(urls: urls, uniqueRoots: true, includeSizes: false) { file in
                if file.isStandalone {
                    if case .disk(let url) = file.source, url.pathExtension.lowercased() == "json" {
                        parseExport(from: file.source, folder: "")
                    }
                    return
                }
                files[file.path] = file.source
                if file.name.lowercased() == "result.json" {
                    let folder = file.path.split(separator: "/").dropLast().joined(separator: "/")
                    parseExport(from: file.source, folder: folder)
                }
            }
        } catch is CancellationError {
            return .failure(nil)
        } catch {
            return .failure(error.localizedDescription)
        }
        if Task.isCancelled { return .failure(nil) }

        let joined = TelegramImport.joinExports(exports)
        if joined.chats.isEmpty {
            return .failure("No Telegram result.json chats were found in what you chose.")
        }
        var summaries: [String: TelegramImport.ChatSummary] = [:]
        var senders: [String: [TelegramImport.Sender]] = [:]
        for chat in joined.chats {
            summaries[chat.id] = TelegramImport.summary(of: chat)
            senders[chat.id] = TelegramImport.sendersOf(chat)
        }
        guard let suffixes = buildSuffixIndex(from: files) else {
            return .failure(nil)
        }
        return ScanResult(
            export: joined,
            summaries: summaries,
            senders: senders,
            files: files,
            suffixes: suffixes,
            error: nil
        )
    }

    /// Indexes path suffixes (up to the last 6 path segments per file) so media refs resolve under nested archive roots
    /// without quadratic memory blowup on adversarial deep paths, rejecting ambiguous hits.
    private nonisolated static func buildSuffixIndex(from files: [String: ImportFileSource]) -> [String: SuffixMatch]? {
        var suffixes: [String: SuffixMatch] = [:]
        suffixes.reserveCapacity(min(files.count * 2, 200_000))
        let maxSegmentsPerFile = 6
        for (rel, src) in files {
            if Task.isCancelled { return nil }
            let segments = rel.split(separator: "/").filter { !$0.isEmpty }
            guard segments.count >= 2 else { continue }
            let start = max(1, segments.count - maxSegmentsPerFile)
            for i in start..<segments.count {
                let key = segments[i...].joined(separator: "/")
                if suffixes[key] == nil {
                    suffixes[key] = .unique(src)
                } else {
                    suffixes[key] = .ambiguous
                }
            }
        }
        return suffixes
    }

    /// Reads a file of the export, up to `maxBytes`. `unreadable` is true when the export has it but it couldn't be read.
    private func loadBytes(_ relPath: String, maxBytes: Int) async -> (data: Data?, unreadable: Bool) {
        let clean = ImportFileSource.normalizePath(relPath)
        let src: ImportFileSource? = {
            if let exact = filesByRelPath[clean] { return exact }
            if let hit = filesBySuffix[clean], case .unique(let match) = hit { return match }
            return nil
        }()
        guard let src else { return (nil, false) }
        let data = await runDetached { try? src.read(maxBytes: maxBytes) }
        return (data, data == nil)
    }

    private func startImport() {
        guard !model.viewOnly else {
            model.say("Turn off View only to import Telegram chats.")
            return
        }
        let chosen = exportData.chats.filter { selectedChatIds.contains($0.id) && $0.canBringIn }
        guard !chosen.isEmpty else { return }
        let startAccount = model.accountId
        stage = .importing
        cancelled = false
        doneMessages = 0
        importedCount = 0
        skippedExisting = 0
        failedCount = 0
        totalMessages = chosen.reduce(0) { $0 + $1.messages.count }
        // Each pin also logs a change to the pinned card, so it counts toward the undo log too.
        let pinEvents = chosen.reduce(0) { sum, chat in
            sum + chat.messages.filter { $0["action"]?.stringValue == "pin_message" }.count
        }

        let accountAuthor = model.account.map { CardAuthor(id: $0.id, name: $0.name, picture: $0.picture) }
            ?? CardAuthor(id: startAccount, name: "You")

        importTask = Task {
            defer {
                importTask = nil
                if cancelled { releaseSecurityURLs() }
            }
            var createdOrUpdatedVaultIds: [String] = []
            let shouldLog = totalMessages + pinEvents <= Repository.logLimit
            let undoGroup: String? = shouldLog ? model.repo.action() : nil

            for chat in chosen {
                if cancelled || Task.isCancelled || model.accountId != startAccount { break }
                if let vaultId = await importChat(
                    chat,
                    accountAuthor: accountAuthor,
                    startAccount: startAccount,
                    undoGroup: undoGroup,
                    shouldLog: shouldLog
                ) {
                    createdOrUpdatedVaultIds.append(vaultId)
                }
            }

            guard model.accountId == startAccount else { return }
            if !createdOrUpdatedVaultIds.isEmpty {
                let updatedFolders = ChatFolder.withTelegramFolder(model.chatFolders, adding: createdOrUpdatedVaultIds)
                if updatedFolders != model.chatFolders {
                    model.saveChatFolders(updatedFolders)
                }
            }
            await model.refresh()
            model.sync?.schedule(after: 0)
            stage = .done
            if importedCount > 0 {
                model.say("Imported \(importedCount.formatted()) Telegram \(importedCount == 1 ? "message" : "messages")", undoable: shouldLog)
            }
        }
    }

    private func importChat(
        _ chat: TelegramImport.Chat,
        accountAuthor: CardAuthor,
        startAccount: String,
        undoGroup: String?,
        shouldLog: Bool
    ) async -> String? {
        guard model.accountId == startAccount else { return nil }
        currentChatName = chat.name
        let me = meByChat[chat.id].flatMap { $0.isEmpty ? nil : $0 }
        guard let vaultId = await resolveVault(for: chat, me: me) else { return nil }
        if firstVaultId == nil { firstVaultId = vaultId }

        let prepared = await runDetached(priority: .userInitiated) {
            Self.prepareChat(chat, me: me, account: accountAuthor)
        }
        if cancelled || Task.isCancelled || model.accountId != startAccount { return vaultId }

        var pendingPins: [PendingPin] = []
        for msg in prepared.parsed {
            if cancelled || Task.isCancelled || model.accountId != startAccount || model.lockedVaults.contains(vaultId) { break }
            doneMessages += 1
            model.touchVaults()
            await importMessage(
                msg,
                in: vaultId,
                chatId: chat.id,
                prepared: prepared,
                undoGroup: undoGroup,
                shouldLog: shouldLog,
                pendingPins: &pendingPins
            )
        }
        guard model.accountId == startAccount && !model.lockedVaults.contains(vaultId) else { return vaultId }
        await applyPendingPins(pendingPins, undoGroup: undoGroup, shouldLog: shouldLog)
        return vaultId
    }

    private func resolveVault(for chat: TelegramImport.Chat, me: String?) async -> String? {
        if let existing = existingVault(forChatId: chat.id) {
            if !isWriteOrImportTarget(existing, lockedVaults: model.lockedVaults) {
                failedCount += chat.messages.count
                model.say("Unlock \(existing.name) first to import into it.")
                return nil
            }
            return existing.id
        }
        let tgMeta = Vault.TelegramMeta(
            chat: chat.id,
            me: me,
            saved: chat.isSavedMessages ? true : nil,
            personal: chat.isPersonal ? true : nil
        )
        let changes = VaultChanges(
            name: chat.name,
            chat: .some(Vault.ChatSettings(telegram: tgMeta))
        )
        guard let created = try? await model.repo.createVaultLocal(ownerId: model.accountId, changes: changes) else {
            failedCount += chat.messages.count
            return nil
        }
        await model.refresh()
        return created.id
    }

    private nonisolated static func prepareChat(
        _ chat: TelegramImport.Chat,
        me: String?,
        account: CardAuthor
    ) -> PreparedChat {
        let parsed = TelegramImport.messages(from: chat, me: me, account: account)
        var previewByMsgId: [Int64: ReplyPreview] = [:]
        previewByMsgId.reserveCapacity(parsed.count)
        var pinnedAtByMsgId: [Int64: Int64] = [:]
        for message in parsed {
            if let pinTarget = message.pins { pinnedAtByMsgId[pinTarget] = message.at }
            let doc: JSONValue = ["type": "doc", "content": .array(message.content)]
            let plain = Doc.plainText(doc).trimmingCharacters(in: .whitespacesAndNewlines)
            let preview = plain.isEmpty ? (message.media?.name ?? "Media") : String(plain.prefix(120))
            previewByMsgId[message.id] = ReplyPreview(author: message.author.name, preview: preview)
        }
        return PreparedChat(
            parsed: parsed,
            previewByMsgId: previewByMsgId,
            pinnedAtByMsgId: pinnedAtByMsgId
        )
    }

    private func importMessage(
        _ msg: TelegramImport.Message,
        in vaultId: String,
        chatId: String,
        prepared: PreparedChat,
        undoGroup: String?,
        shouldLog: Bool,
        pendingPins: inout [PendingPin]
    ) async {
        if model.lockedVaults.contains(vaultId) {
            failedCount += 1
            return
        }
        let cardId = TelegramImport.cardId(vaultId: vaultId, chatId: chatId, messageId: msg.id)
        if (try? await model.repo.isKept(cardId)) == true {
            skippedExisting += 1
            return
        }
        if let pinTarget = msg.pins {
            pendingPins.append(PendingPin(
                cardId: TelegramImport.cardId(vaultId: vaultId, chatId: chatId, messageId: pinTarget),
                pinAt: msg.at
            ))
        }

        var blocks: [JSONValue] = []
        var mediaKindStr: String? = nil

        if let media = msg.media {
            let attId = TelegramImport.attachmentId(vaultId: vaultId, chatId: chatId, messageId: msg.id)
            switch await importMedia(media, into: vaultId, attachmentId: attId) {
            case .attached(let node, let mediaKind):
                blocks.append(node)
                mediaKindStr = mediaKind
            case .fallback(let text):
                blocks.append(Self.paragraphBlock(text))
            case .failed:
                failedCount += 1
                return
            }
        } else if let missing = msg.missing {
            blocks.append(Self.paragraphBlock("📎 \(missing) (not in the export)"))
        }

        blocks.append(contentsOf: msg.content)
        if blocks.isEmpty { return }

        let reply: CardReply? = msg.replyTo.map { replyMsgId in
            let targetCardId = TelegramImport.cardId(vaultId: vaultId, chatId: chatId, messageId: replyMsgId)
            let info = prepared.previewByMsgId[replyMsgId]
            return CardReply(id: targetCardId, authorName: info?.author, preview: info?.preview)
        }
        let extra = msg.cardExtra(
            chatId: chatId,
            mediaKind: mediaKindStr,
            replyTo: reply,
            pinnedAt: prepared.pinnedAtByMsgId[msg.id]
        )

        do {
            _ = try await model.repo.createNote(
                id: cardId,
                title: "",
                content: ["type": "doc", "content": .array(blocks)],
                vaultId: vaultId,
                createdAt: msg.at,
                extra: extra,
                group: undoGroup,
                undoable: shouldLog,
                notify: false
            )
            importedCount += 1
        } catch {
            failedCount += 1
        }
    }

    private func importMedia(_ media: TelegramImport.Media, into vaultId: String, attachmentId: String) async -> MediaImportResult {
        do {
            let uploaded: (node: JSONValue?, mediaKind: String?, unreadable: Bool)
            switch media.kind {
            case .photo:
                uploaded = try await uploadPhotoMedia(media, into: vaultId, attachmentId: attachmentId)
            case .video:
                let loaded = await loadBytes(media.path, maxBytes: Attachments.maxVideoBytes)
                if let bytes = loaded.data {
                    let node = try await Attachments.shared.addVideo(
                        bytes, name: media.name, mime: media.mime ?? "video/mp4",
                        vaultId: vaultId, model: model, id: attachmentId
                    )
                    uploaded = (node, "video", loaded.unreadable)
                } else {
                    uploaded = (nil, nil, loaded.unreadable)
                }
            case .voice, .audio, .file:
                let isFile = media.kind == .file
                let mime = media.mime ?? (isFile ? "application/octet-stream" : "audio/ogg")
                let maxBytes = mime.hasPrefix("video/") ? Attachments.maxVideoBytes : Attachments.maxFileBytes
                let loaded = await loadBytes(media.path, maxBytes: maxBytes)
                if let bytes = loaded.data {
                    let node = try await Attachments.shared.addFile(
                        bytes, name: media.name, mime: mime,
                        vaultId: vaultId, model: model,
                        duration: isFile ? nil : media.duration,
                        extra: media.kind == .voice ? ["voice": .bool(true)] : [:],
                        id: attachmentId
                    )
                    uploaded = (node, isFile ? "file" : "audio", loaded.unreadable)
                } else {
                    uploaded = (nil, nil, loaded.unreadable)
                }
            }

            if var node = uploaded.node, let mediaKind = uploaded.mediaKind {
                if let look = media.look {
                    var attrs = node["attrs"]?.objectValue ?? [:]
                    attrs["look"] = .string(look.rawValue)
                    node["attrs"] = .object(attrs)
                }
                return .attached(node, mediaKind: mediaKind)
            }
            if uploaded.unreadable {
                // The file is there but couldn't be read: leave the message out so a re-import tries again.
                return .failed
            }
            let fallbackText = (media.look == .sticker) ? (media.emoji ?? "Sticker") : "📎 \(media.name) (not in the export)"
            return .fallback(fallbackText)
        } catch {
            // Leave the message unsaved on upload failure rather than saving a missing-file placeholder, so re-import retries.
            return .failed
        }
    }

    private func uploadPhotoMedia(
        _ media: TelegramImport.Media,
        into vaultId: String,
        attachmentId: String
    ) async throws -> (node: JSONValue?, mediaKind: String?, unreadable: Bool) {
        var unreadable = false
        var motionTuple: (data: Data, mime: String)? = nil
        if let animPath = media.animation {
            let anim = await loadBytes(animPath, maxBytes: Attachments.maxFileBytes)
            unreadable = unreadable || anim.unreadable
            if let animBytes = anim.data, StickerFile.readLottieJSON(animBytes) != nil {
                motionTuple = (animBytes, StickerFile.animationMime)
            }
        }
        var img: (data: Data?, unreadable: Bool) = (nil, false)
        if !media.path.isEmpty {
            img = await loadBytes(media.path, maxBytes: Attachments.maxOriginalBytes)
        }
        unreadable = unreadable || img.unreadable
        if let imgBytes = img.data {
            let node = try await Attachments.shared.addPhoto(
                imgBytes, vaultId: vaultId, model: model, id: attachmentId,
                fileName: media.name, keepOriginal: false, motionVideo: motionTuple
            )
            return (node, "photo", unreadable)
        }
        if let motionTuple {
            let node = try await Attachments.shared.addFile(
                motionTuple.data, name: media.name, mime: motionTuple.mime,
                vaultId: vaultId, model: model, id: attachmentId
            )
            return (node, "file", unreadable)
        }
        return (nil, nil, unreadable)
    }

    private static func paragraphBlock(_ text: String) -> JSONValue {
        ["type": "paragraph", "content": [["type": "text", "text": .string(text)]]]
    }

    private func applyPendingPins(_ pins: [PendingPin], undoGroup: String?, shouldLog: Bool) async {
        // Update previously imported cards pinned by newly imported pin_message events.
        for pin in pins {
            _ = try? await model.repo.update(pin.cardId, group: undoGroup, undoable: shouldLog, notify: false) { card in
                if card.pinnedAt == nil || pin.pinAt > (card.pinnedAt ?? 0) {
                    card.pinnedAt = pin.pinAt
                }
            }
        }
    }
}
