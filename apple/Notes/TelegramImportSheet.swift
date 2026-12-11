import NotesKit
import SwiftUI
import UniformTypeIdentifiers

/// Guided Telegram Desktop JSON export importer (single chat or full account export, folder or ZIP).
struct TelegramImportSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss

    private enum Stage { case pick, review, importing, done }
    private enum SortBy: String, CaseIterable { case latest = "Latest", name = "Name" }

    private enum FileSource: Sendable {
        case disk(URL)
        case zip(ZipReader, ZipReader.Entry)
    }

    private enum SuffixMatch: Sendable {
        case unique(FileSource)
        case ambiguous
    }

    private struct ReplyPreview: Sendable {
        let author: String
        let preview: String
    }

    @State private var stage: Stage = .pick
    @State private var showImporter = false
    @State private var scanning = false
    @State private var scanError: String?

    @State private var exportData = TelegramImport.Export(chats: [])
    @State private var summariesByChat: [String: TelegramImport.ChatSummary] = [:]
    @State private var sendersByChat: [String: [TelegramImport.Sender]] = [:]
    @State private var filesByRelPath: [String: FileSource] = [:]
    @State private var filesBySuffix: [String: SuffixMatch] = [:]
    @State private var securityURLs: [URL] = []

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
                .buttonStyle(.borderedProminent)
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
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        ForEach(TelegramImport.ChatTab.allCases) { tab in
                            let count = exportData.chats.filter { tab.matches(type: $0.type) }.count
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
                if exportData.chats.count >= 6 {
                    TextField("Search chats…", text: $searchText)
                }
                HStack {
                    Picker("Sort", selection: $sortBy) {
                        ForEach(SortBy.allCases, id: \.self) { Text($0.rawValue).tag($0) }
                    }
                    .pickerStyle(.segmented)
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
                .buttonStyle(.borderedProminent)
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
                        model.page = .journal(StreamFilter(vaultId: vid))
                        dismiss()
                    }
                    .buttonStyle(.borderedProminent)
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
        for u in securityURLs { u.stopAccessingSecurityScopedResource() }
        securityURLs = []
        filesByRelPath = [:]
        filesBySuffix = [:]
    }

    private func scan(_ urls: [URL]) {
        scanTask?.cancel()
        scanning = true
        scanError = nil
        releaseSecurityURLs()
        for u in urls {
            if u.startAccessingSecurityScopedResource() { securityURLs.append(u) }
        }
        scanTask = Task {
            defer { scanTask = nil }
            let result: (
                export: TelegramImport.Export,
                summaries: [String: TelegramImport.ChatSummary],
                senders: [String: [TelegramImport.Sender]],
                files: [String: FileSource],
                suffixes: [String: SuffixMatch],
                error: String?
            ) = await Task.detached {
                var exports: [TelegramImport.Export] = []
                var files: [String: FileSource] = [:]
                let fm = FileManager.default
                let decoder = JSONDecoder()

                func normalize(_ p: String) -> String {
                    p.replacingOccurrences(of: "\\", with: "/").trimmingCharacters(in: CharacterSet(charactersIn: "/"))
                }

                // Each picked folder or ZIP gets its own root in the keys, so two exports' `photos/1.jpg` don't collide.
                var roots = Set<String>()
                func rootName(_ url: URL) -> String {
                    let raw = normalize(url.lastPathComponent).replacingOccurrences(of: "/", with: "_")
                    let stem = raw.isEmpty ? "export" : raw
                    var name = stem
                    var n = 2
                    while roots.contains(name) {
                        name = "\(stem) \(n)"
                        n += 1
                    }
                    roots.insert(name)
                    return name
                }

                for url in urls {
                    if Task.isCancelled { return (TelegramImport.Export(chats: []), [:], [:], [:], [:], nil) }
                    let isDir = (try? url.resourceValues(forKeys: [.isDirectoryKey]).isDirectory) ?? false
                    if isDir {
                        let root = rootName(url)
                        let base = url.standardizedFileURL.resolvingSymlinksInPath().path
                        let en = fm.enumerator(at: url, includingPropertiesForKeys: [.isRegularFileKey], options: [.skipsHiddenFiles])
                        while let fileURL = en?.nextObject() as? URL {
                            if Task.isCancelled { return (TelegramImport.Export(chats: []), [:], [:], [:], [:], nil) }
                            guard (try? fileURL.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile) == true else { continue }
                            let resolved = fileURL.standardizedFileURL.resolvingSymlinksInPath().path
                            let inner = resolved.hasPrefix(base)
                                ? normalize(String(resolved.dropFirst(base.count)))
                                : normalize(fileURL.lastPathComponent)
                            let rel = "\(root)/\(inner)"
                            files[rel] = .disk(fileURL)
                            if fileURL.lastPathComponent.lowercased() == "result.json",
                               let data = try? Data(contentsOf: fileURL),
                               let json = try? decoder.decode(JSONValue.self, from: data) {
                                let folder = rel.split(separator: "/").dropLast().joined(separator: "/")
                                if let parsed = TelegramImport.readExport(json: json, folder: folder) {
                                    exports.append(parsed)
                                }
                            }
                        }
                    } else if url.pathExtension.lowercased() == "zip" {
                        guard let reader = try? ZipReader(url: url) else {
                            return (TelegramImport.Export(chats: []), [:], [:], [:], [:], "Couldn't read ZIP archive \(url.lastPathComponent).")
                        }
                        let root = rootName(url)
                        for entry in reader.entries {
                            let rel = "\(root)/\(normalize(entry.path))"
                            files[rel] = .zip(reader, entry)
                            if rel.lowercased().hasSuffix("/result.json"),
                               let data = try? reader.read(entry, maxBytes: 128 * 1024 * 1024),
                               let json = try? decoder.decode(JSONValue.self, from: data) {
                                let folder = rel.split(separator: "/").dropLast().joined(separator: "/")
                                if let parsed = TelegramImport.readExport(json: json, folder: folder) {
                                    exports.append(parsed)
                                }
                            }
                        }
                    } else if url.pathExtension.lowercased() == "json" {
                        if let data = try? Data(contentsOf: url),
                           let json = try? decoder.decode(JSONValue.self, from: data),
                           let parsed = TelegramImport.readExport(json: json, folder: "") {
                            exports.append(parsed)
                        }
                    }
                }

                let joined = TelegramImport.joinExports(exports)
                if joined.chats.isEmpty {
                    return (joined, [:], [:], files, [:], "No Telegram result.json chats were found in what you chose.")
                }
                var summaries: [String: TelegramImport.ChatSummary] = [:]
                var senders: [String: [TelegramImport.Sender]] = [:]
                for c in joined.chats {
                    summaries[c.id] = TelegramImport.summary(of: c)
                    senders[c.id] = TelegramImport.sendersOf(c)
                }
                var suffixes: [String: SuffixMatch] = [:]
                suffixes.reserveCapacity(files.count * 2)
                for (rel, src) in files {
                    if Task.isCancelled { return (TelegramImport.Export(chats: []), [:], [:], [:], [:], nil) }
                    var idx = rel.startIndex
                    while let slash = rel[idx...].firstIndex(of: "/") {
                        let next = rel.index(after: slash)
                        if next < rel.endIndex && rel[next] != "/" {
                            let key = String(rel[next...])
                            if suffixes[key] == nil {
                                suffixes[key] = .unique(src)
                            } else {
                                suffixes[key] = .ambiguous
                            }
                        }
                        idx = next
                    }
                }
                return (joined, summaries, senders, files, suffixes, nil)
            }.value

            scanning = false
            if Task.isCancelled {
                releaseSecurityURLs()
                return
            }
            if let err = result.error {
                scanError = err
            } else {
                exportData = result.export
                summariesByChat = result.summaries
                sendersByChat = result.senders
                filesByRelPath = result.files
                filesBySuffix = result.suffixes
                var guessed: [String: String] = [:]
                for c in result.export.chats {
                    if let g = TelegramImport.guessMe(c, known: result.export.me) {
                        guessed[c.id] = g
                    }
                }
                meByChat = guessed
                selectedChatIds = Set(result.export.chats.filter(\.canBringIn).map(\.id))
                stage = .review
            }
        }
    }

    /// Reads a file of the export, up to `maxBytes`. `unreadable` is true when the export has it but it couldn't be read.
    private func loadBytes(_ relPath: String, maxBytes: Int) async -> (data: Data?, unreadable: Bool) {
        let clean = relPath.replacingOccurrences(of: "\\", with: "/").trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        let src: FileSource? = {
            if let exact = filesByRelPath[clean] { return exact }
            if let hit = filesBySuffix[clean], case .unique(let match) = hit { return match }
            return nil
        }()
        guard let src else { return (nil, false) }
        let data: Data? = await Task.detached {
            switch src {
            case .disk(let u): return try? Data(contentsOf: u)
            case .zip(let reader, let entry): return try? reader.read(entry, maxBytes: maxBytes)
            }
        }.value
        return (data, data == nil)
    }

    private func startImport() {
        let chosen = exportData.chats.filter { selectedChatIds.contains($0.id) && $0.canBringIn }
        guard !chosen.isEmpty else { return }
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
            ?? CardAuthor(id: model.accountId, name: "You")

        importTask = Task {
            defer {
                importTask = nil
                if cancelled { releaseSecurityURLs() }
            }
            var createdOrUpdatedVaultIds: [String] = []
            let shouldLog = totalMessages + pinEvents <= 500
            let undoGroup: String? = shouldLog ? model.repo.action() : nil

            for chat in chosen {
                if cancelled || Task.isCancelled { break }
                currentChatName = chat.name

                let me = meByChat[chat.id].flatMap { $0.isEmpty ? nil : $0 }
                let vaultId: String
                if let existing = existingVault(forChatId: chat.id) {
                    if model.lockedVaults.contains(existing.id) || !existing.canPost {
                        failedCount += chat.messages.count
                        model.say("Unlock \(existing.name) first to import into it.")
                        continue
                    }
                    vaultId = existing.id
                } else {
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
                        continue
                    }
                    vaultId = created.id
                    await model.refresh()
                }
                createdOrUpdatedVaultIds.append(vaultId)
                if firstVaultId == nil { firstVaultId = vaultId }

                let prepared: (
                    parsed: [TelegramImport.Message],
                    previewByMsgId: [Int64: ReplyPreview],
                    pinnedAtByMsgId: [Int64: Int64]
                ) = await Task.detached(priority: .userInitiated) {
                    let parsed = TelegramImport.messages(from: chat, me: me, account: accountAuthor)
                    // Build preview map for reply quotes & pin timestamps.
                    var previewByMsgId: [Int64: ReplyPreview] = [:]
                    previewByMsgId.reserveCapacity(parsed.count)
                    var pinnedAtByMsgId: [Int64: Int64] = [:]
                    for m in parsed {
                        if let pinTarget = m.pins { pinnedAtByMsgId[pinTarget] = m.at }
                        let doc: JSONValue = ["type": "doc", "content": .array(m.content)]
                        let plain = Doc.plainText(doc).trimmingCharacters(in: .whitespacesAndNewlines)
                        let prev = plain.isEmpty ? (m.media?.name ?? "Media") : String(plain.prefix(120))
                        previewByMsgId[m.id] = ReplyPreview(author: m.author.name, preview: prev)
                    }
                    return (parsed, previewByMsgId, pinnedAtByMsgId)
                }.value
                if cancelled || Task.isCancelled { break }
                let parsed = prepared.parsed
                let previewByMsgId = prepared.previewByMsgId
                let pinnedAtByMsgId = prepared.pinnedAtByMsgId
                var newlyPinnedTargets: [(cardId: String, pinAt: Int64)] = []

                for msg in parsed {
                    if cancelled || Task.isCancelled { break }
                    doneMessages += 1
                    model.touchVaults()
                    if model.lockedVaults.contains(vaultId) {
                        failedCount += 1
                        continue
                    }
                    let cardId = TelegramImport.cardId(vaultId: vaultId, chatId: chat.id, messageId: msg.id)
                    if (try? await model.repo.isKept(cardId)) == true {
                        skippedExisting += 1
                        continue
                    }
                    if let pinTarget = msg.pins {
                        newlyPinnedTargets.append((TelegramImport.cardId(vaultId: vaultId, chatId: chat.id, messageId: pinTarget), msg.at))
                    }

                    var blocks: [JSONValue] = []
                    var mediaKindStr: String? = nil

                    if let med = msg.media {
                        // Set when the export has a file of this message but it couldn't be read.
                        var unreadable = false
                        do {
                            var node: JSONValue? = nil
                            switch med.kind {
                            case .photo:
                                var motionTuple: (data: Data, mime: String)? = nil
                                if let animPath = med.animation {
                                    let anim = await loadBytes(animPath, maxBytes: Attachments.maxFileBytes)
                                    unreadable = unreadable || anim.unreadable
                                    if let animBytes = anim.data, StickerFile.readLottieJSON(animBytes) != nil {
                                        motionTuple = (animBytes, StickerFile.animationMime)
                                    }
                                }
                                var img: (data: Data?, unreadable: Bool) = (nil, false)
                                if !med.path.isEmpty {
                                    img = await loadBytes(med.path, maxBytes: Attachments.maxOriginalBytes)
                                }
                                unreadable = unreadable || img.unreadable
                                if let imgBytes = img.data {
                                    node = try await Attachments.shared.addPhoto(
                                        imgBytes, vaultId: vaultId, model: model,
                                        fileName: med.name, keepOriginal: false, motionVideo: motionTuple
                                    )
                                    mediaKindStr = "photo"
                                } else if let motionTuple {
                                    node = try await Attachments.shared.addFile(
                                        motionTuple.data, name: med.name, mime: motionTuple.mime,
                                        vaultId: vaultId, model: model
                                    )
                                    mediaKindStr = "file"
                                }
                            case .video:
                                let loaded = await loadBytes(med.path, maxBytes: Attachments.maxVideoBytes)
                                unreadable = loaded.unreadable
                                if let bytes = loaded.data {
                                    node = try await Attachments.shared.addVideo(
                                        bytes, name: med.name, mime: med.mime ?? "video/mp4",
                                        vaultId: vaultId, model: model
                                    )
                                    mediaKindStr = "video"
                                }
                            case .voice, .audio:
                                let mime = med.mime ?? "audio/ogg"
                                let loaded = await loadBytes(med.path, maxBytes: mime.hasPrefix("video/") ? Attachments.maxVideoBytes : Attachments.maxFileBytes)
                                unreadable = loaded.unreadable
                                if let bytes = loaded.data {
                                    var extra: [String: JSONValue] = [:]
                                    if med.kind == .voice { extra["voice"] = .bool(true) }
                                    node = try await Attachments.shared.addFile(
                                        bytes, name: med.name, mime: mime,
                                        vaultId: vaultId, model: model, duration: med.duration, extra: extra
                                    )
                                    mediaKindStr = "audio"
                                }
                            case .file:
                                let mime = med.mime ?? "application/octet-stream"
                                let loaded = await loadBytes(med.path, maxBytes: mime.hasPrefix("video/") ? Attachments.maxVideoBytes : Attachments.maxFileBytes)
                                unreadable = loaded.unreadable
                                if let bytes = loaded.data {
                                    node = try await Attachments.shared.addFile(
                                        bytes, name: med.name, mime: mime,
                                        vaultId: vaultId, model: model
                                    )
                                    mediaKindStr = "file"
                                }
                            }
                            if var n = node {
                                if let look = med.look {
                                    var attrs = n["attrs"]?.objectValue ?? [:]
                                    attrs["look"] = .string(look.rawValue)
                                    n["attrs"] = .object(attrs)
                                }
                                blocks.append(n)
                            } else if unreadable {
                                // The file is there but couldn't be read: leave the message out so a re-import tries again.
                                failedCount += 1
                                continue
                            } else {
                                let fallbackText = (med.look == .sticker) ? (med.emoji ?? "Sticker") : "📎 \(med.name) (not in the export)"
                                blocks.append([
                                    "type": "paragraph",
                                    "content": [["type": "text", "text": .string(fallbackText)]],
                                ])
                            }
                        } catch {
                            // It couldn't be added (too big, not a picture, a locked space, a full disk): leave the message
                            // out rather than save a card that says the file is missing, so a re-import tries again.
                            failedCount += 1
                            continue
                        }
                    } else if let missing = msg.missing {
                        blocks.append([
                            "type": "paragraph",
                            "content": [["type": "text", "text": .string("📎 \(missing) (not in the export)")]],
                        ])
                    }

                    blocks.append(contentsOf: msg.content)
                    if blocks.isEmpty { continue }

                    var extra: [String: JSONValue] = [
                        "author": msg.author.json,
                        "telegram": TelegramSource(chat: chat.id, id: msg.id).json,
                    ]
                    if let mk = mediaKindStr { extra["media"] = .string(mk) }
                    if let album = msg.album { extra["batch"] = .string("tg-\(chat.id)-\(album)") }
                    if msg.service { extra["service"] = msg.pins != nil ? .string("pinned") : .bool(true) }
                    if let replyMsgId = msg.replyTo {
                        let targetCardId = TelegramImport.cardId(vaultId: vaultId, chatId: chat.id, messageId: replyMsgId)
                        let info = previewByMsgId[replyMsgId]
                        extra["replyTo"] = CardReply(id: targetCardId, authorName: info?.author, preview: info?.preview).json
                    }
                    if let fwd = msg.forwardedFrom { extra["forwardedFrom"] = .string(fwd) }
                    if let edited = msg.editedAt { extra["editedAt"] = .int(edited) }
                    if let loc = msg.location { extra["location"] = loc.json }
                    if let rx = msg.reactions, !rx.isEmpty {
                        extra["reactions"] = .object(rx.mapValues { .array($0.map(JSONValue.string)) })
                    }
                    if let pinnedAt = pinnedAtByMsgId[msg.id] {
                        extra["pinnedAt"] = .int(pinnedAt)
                    }

                    do {
                        _ = try await model.repo.createNote(
                            id: cardId,
                            title: "",
                            content: ["type": "doc", "content": .array(blocks)],
                            vaultId: vaultId,
                            createdAt: msg.at,
                            extra: extra,
                            group: undoGroup,
                            log: shouldLog,
                            notify: false
                        )
                        importedCount += 1
                    } catch {
                        failedCount += 1
                    }
                }

                // Update previously imported cards pinned by newly imported pin_message events.
                for pin in newlyPinnedTargets {
                    _ = try? await model.repo.update(pin.cardId, group: undoGroup, auto: !shouldLog, notify: false) { c in
                        if c.pinnedAt == nil || pin.pinAt > (c.pinnedAt ?? 0) {
                            c.pinnedAt = pin.pinAt
                        }
                    }
                }
            }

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
}
