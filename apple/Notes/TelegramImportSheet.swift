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

    @State private var stage: Stage = .pick
    @State private var showImporter = false
    @State private var scanning = false
    @State private var scanError: String?

    @State private var exportData = TelegramImport.Export(chats: [])
    @State private var filesByRelPath: [String: FileSource] = [:]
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
                        Button("Stop") { cancelled = true }
                    } else {
                        Button("Close") { dismiss() }
                    }
                }
            }
        }
        .frame(minWidth: 460, minHeight: 480)
        .fileImporter(
            isPresented: $showImporter,
            allowedContentTypes: [.folder, .zip, .json],
            allowsMultipleSelection: true
        ) { result in
            guard case .success(let urls) = result, !urls.isEmpty else { return }
            scan(urls)
        }
        .onDisappear { releaseSecurityURLs() }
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
                let ta = TelegramImport.summary(of: a).to ?? 0
                let tb = TelegramImport.summary(of: b).to ?? 0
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
        let groupChatsNeedingMe = selectedChats.filter { !$0.isSavedMessages && TelegramImport.sendersOf($0).count > 1 }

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
                        let sum = TelegramImport.summary(of: chat)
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
                        let senders = TelegramImport.sendersOf(chat)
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
                    let msgCount = selectedChats.reduce(0) { $0 + TelegramImport.summary(of: $1).messages }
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
        model.vaults.first { $0.chat?.telegram?.chat == chatId }
    }

    private func releaseSecurityURLs() {
        for u in securityURLs { u.stopAccessingSecurityScopedResource() }
        securityURLs = []
        filesByRelPath = [:]
    }

    private func scan(_ urls: [URL]) {
        scanning = true
        scanError = nil
        releaseSecurityURLs()
        for u in urls {
            if u.startAccessingSecurityScopedResource() { securityURLs.append(u) }
        }
        Task {
            let result: (export: TelegramImport.Export, files: [String: FileSource], error: String?) = await Task.detached {
                var exports: [TelegramImport.Export] = []
                var files: [String: FileSource] = [:]
                let fm = FileManager.default
                let decoder = JSONDecoder()

                func normalize(_ p: String) -> String {
                    p.replacingOccurrences(of: "\\", with: "/").trimmingCharacters(in: CharacterSet(charactersIn: "/"))
                }

                for url in urls {
                    let isDir = (try? url.resourceValues(forKeys: [.isDirectoryKey]).isDirectory) ?? false
                    if isDir {
                        let base = url.path
                        let en = fm.enumerator(at: url, includingPropertiesForKeys: [.isRegularFileKey], options: [.skipsHiddenFiles])
                        while let fileURL = en?.nextObject() as? URL {
                            guard (try? fileURL.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile) == true else { continue }
                            let rel = normalize(String(fileURL.path.dropFirst(base.count)))
                            files[rel] = .disk(fileURL)
                            if fileURL.lastPathComponent.lowercased() == "result.json",
                               let data = try? Data(contentsOf: fileURL),
                               let json = try? decoder.decode(JSONValue.self, from: data) {
                                let folder = rel.contains("/") ? String(rel.prefix(while: { _ in true }).split(separator: "/").dropLast().joined(separator: "/")) : ""
                                if let parsed = TelegramImport.readExport(json: json, folder: folder) {
                                    exports.append(parsed)
                                }
                            }
                        }
                    } else if url.pathExtension.lowercased() == "zip" {
                        guard let reader = try? ZipReader(url: url) else {
                            return (TelegramImport.Export(chats: []), [:], "Couldn't read ZIP archive \(url.lastPathComponent).")
                        }
                        for entry in reader.entries {
                            let rel = normalize(entry.path)
                            files[rel] = .zip(reader, entry)
                            if rel.lowercased().hasSuffix("/result.json") || rel.lowercased() == "result.json",
                               let data = try? reader.read(entry, maxBytes: 128 * 1024 * 1024),
                               let json = try? decoder.decode(JSONValue.self, from: data) {
                                let folder = rel.contains("/") ? rel.split(separator: "/").dropLast().joined(separator: "/") : ""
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
                    return (joined, files, "No Telegram result.json chats were found in what you chose.")
                }
                return (joined, files, nil)
            }.value

            scanning = false
            if let err = result.error {
                scanError = err
            } else {
                exportData = result.export
                filesByRelPath = result.files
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

    private func loadBytes(_ relPath: String) async -> Data? {
        let clean = relPath.replacingOccurrences(of: "\\", with: "/").trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        guard let src = filesByRelPath[clean] ?? filesByRelPath.first(where: { $0.key.hasSuffix("/\(clean)") })?.value else {
            return nil
        }
        return await Task.detached {
            switch src {
            case .disk(let u): return try? Data(contentsOf: u)
            case .zip(let reader, let entry): return try? reader.read(entry, maxBytes: 100 * 1024 * 1024)
            }
        }.value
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

        let accountAuthor = model.account.map { CardAuthor(id: $0.id, name: $0.name, picture: $0.picture) }
            ?? CardAuthor(id: model.accountId, name: "You")

        Task {
            var createdOrUpdatedVaultIds: [String] = []
            let undoGroup: String? = totalMessages <= 500 ? model.repo.action() : nil

            for chat in chosen {
                if cancelled || Task.isCancelled { break }
                currentChatName = chat.name

                let me = meByChat[chat.id].flatMap { $0.isEmpty ? nil : $0 }
                let vaultId: String
                if let existing = existingVault(forChatId: chat.id) {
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

                let parsed = TelegramImport.messages(from: chat, me: me, account: accountAuthor)
                // Build preview map for reply quotes & pin timestamps.
                var previewByMsgId: [Int64: (author: String, preview: String)] = [:]
                var pinnedAtByMsgId: [Int64: Int64] = [:]
                for m in parsed {
                    if let pinTarget = m.pins { pinnedAtByMsgId[pinTarget] = m.at }
                    let doc: JSONValue = ["type": "doc", "content": .array(m.content)]
                    let plain = Doc.plainText(doc).trimmingCharacters(in: .whitespacesAndNewlines)
                    let prev = plain.isEmpty ? (m.media?.name ?? "Media") : String(plain.prefix(120))
                    previewByMsgId[m.id] = (m.author.name, prev)
                }

                for msg in parsed {
                    if cancelled || Task.isCancelled { break }
                    doneMessages += 1
                    let cardId = TelegramImport.cardId(vaultId: vaultId, chatId: chat.id, messageId: msg.id)
                    if (try? await model.repo.isKept(cardId)) == true {
                        skippedExisting += 1
                        continue
                    }

                    var blocks: [JSONValue] = []
                    var mediaKindStr: String? = nil

                    if let med = msg.media {
                        do {
                            var node: JSONValue? = nil
                            switch med.kind {
                            case .photo:
                                var motionTuple: (data: Data, mime: String)? = nil
                                if let animPath = med.animation, let animBytes = await loadBytes(animPath) {
                                    motionTuple = (animBytes, StickerFile.animationMime)
                                }
                                if !med.path.isEmpty, let imgBytes = await loadBytes(med.path) {
                                    node = try await Attachments.shared.addPhoto(
                                        imgBytes, vaultId: vaultId, model: model,
                                        fileName: med.name, keepOriginal: false, motionVideo: motionTuple
                                    )
                                } else if let motionTuple {
                                    // Animated sticker without a still thumbnail: store as file so it isn't lost.
                                    node = try await Attachments.shared.addFile(
                                        motionTuple.data, name: med.name, mime: motionTuple.mime,
                                        vaultId: vaultId, model: model
                                    )
                                }
                                mediaKindStr = "photo"
                            case .video:
                                if let bytes = await loadBytes(med.path) {
                                    node = try await Attachments.shared.addVideo(
                                        bytes, name: med.name, mime: med.mime ?? "video/mp4",
                                        vaultId: vaultId, model: model
                                    )
                                    mediaKindStr = "video"
                                }
                            case .voice, .audio:
                                if let bytes = await loadBytes(med.path) {
                                    var extra: [String: JSONValue] = [:]
                                    if med.kind == .voice { extra["voice"] = .bool(true) }
                                    node = try await Attachments.shared.addFile(
                                        bytes, name: med.name, mime: med.mime ?? "audio/ogg",
                                        vaultId: vaultId, model: model, duration: med.duration, extra: extra
                                    )
                                    mediaKindStr = med.kind == .voice ? "voice" : "audio"
                                }
                            case .file:
                                if let bytes = await loadBytes(med.path) {
                                    node = try await Attachments.shared.addFile(
                                        bytes, name: med.name, mime: med.mime ?? "application/octet-stream",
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
                            }
                        } catch {
                            blocks.append([
                                "type": "paragraph",
                                "content": [["type": "text", "text": .string("📎 \(med.name) (not in the export)")]],
                            ])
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
                            group: undoGroup
                        )
                        importedCount += 1
                    } catch {
                        failedCount += 1
                    }
                }
            }

            if !createdOrUpdatedVaultIds.isEmpty {
                let updatedFolders = ChatFolder.withTelegramFolder(model.chatFolders, vaultIds: createdOrUpdatedVaultIds)
                if updatedFolders != model.chatFolders {
                    model.saveChatFolders(updatedFolders)
                }
            }
            await model.refresh()
            model.sync?.schedule(after: 0)
            stage = .done
            if importedCount > 0 {
                model.say("Imported \(importedCount.formatted()) Telegram \(importedCount == 1 ? "message" : "messages")", undoable: undoGroup != nil)
            }
        }
    }
}
