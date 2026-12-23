import NotesKit
import SwiftUI
import UniformTypeIdentifiers

/// Guided WhatsApp `.zip` / `.txt` importer for iOS and macOS, matching Web & Android byte-for-byte on card IDs.
struct WhatsAppImportSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(WindowState.self) private var window
    @Environment(\.dismiss) private var dismiss

    private struct OpenedWhatsApp: Sendable {
        let parsed: WhatsAppImport.ParsedChat
        let mediaByLowerName: [String: Data]
    }

    @State private var picking = false
    @State private var reading = false
    @State private var opened: OpenedWhatsApp?
    @State private var spaceName = ""
    @State private var existingVaultId: String? = nil
    @State private var meSender: String? = nil
    @State private var importing = false
    @State private var cancelled = false
    @State private var doneCount = 0
    @State private var totalCount = 0
    @State private var errorMessage: String?
    @State private var resultSummary: (vaultId: String, message: String)?

    private var writableVaults: [Vault] {
        model.vaults.filter { !$0.isWithheld && !model.lockedVaults.contains($0.id) && $0.canPost }
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Text("In WhatsApp, open any chat → Export chat (with or without media) and choose the .zip or .txt file here. Re-importing skips messages already brought in.")
                        .font(.callout)
                        .foregroundStyle(Theme.muted)
                }

                if let errorMessage {
                    Section {
                        Text(errorMessage).foregroundStyle(.red).font(.callout)
                    }
                }

                if reading {
                    Section {
                        HStack(spacing: 10) {
                            ProgressView()
                            Text("Reading WhatsApp export…")
                        }
                    }
                } else if importing {
                    Section {
                        VStack(alignment: .leading, spacing: 8) {
                            Text("Importing \(doneCount) of \(totalCount) messages…")
                            ProgressView(value: totalCount > 0 ? Double(doneCount) / Double(totalCount) : 0)
                        }
                    }
                } else if let res = resultSummary {
                    Section {
                        Text(res.message).fontWeight(.medium)
                        HStack(spacing: 10) {
                            Button("Open chat space") {
                                window.page = .journal(StreamFilter(vaultId: res.vaultId))
                                dismiss()
                            }
                            .buttonStyle(.borderedProminent)
                            Button("Import another") {
                                opened = nil
                                resultSummary = nil
                            }
                            .buttonStyle(.bordered)
                        }
                    }
                } else if let cur = opened {
                    Section("Export summary") {
                        let p = cur.parsed
                        Text("\(p.messages.count) messages · \(p.mediaCount) attachments · \(p.personal ? "1-on-1 chat" : "\(p.senders.count) people")")
                    }

                    if !cur.parsed.senders.isEmpty {
                        Section("Which sender is you?") {
                            Picker("You", selection: $meSender) {
                                Text("None of these").tag(String?.none)
                                ForEach(cur.parsed.senders, id: \.name) { s in
                                    Text("\(s.name) (\(s.count))").tag(Optional(s.name))
                                }
                            }
                        }
                    }

                    Section("Destination space") {
                        Picker("Space", selection: $existingVaultId) {
                            Text("New chat space").tag(String?.none)
                            ForEach(writableVaults) { v in
                                Text(v.name).tag(Optional(v.id))
                            }
                        }
                        if existingVaultId == nil {
                            TextField("New space name", text: $spaceName)
                        }
                    }

                    Section {
                        HStack(spacing: 10) {
                            Button("Import") { startImport() }
                                .buttonStyle(.borderedProminent)
                            Button("Choose another file") {
                                opened = nil
                                errorMessage = nil
                                picking = true
                            }
                            .buttonStyle(.bordered)
                        }
                    }
                } else {
                    Section {
                        Button("Choose WhatsApp .zip or .txt") { picking = true }
                            .buttonStyle(.borderedProminent)
                    }
                }
            }
            .themedForm()
            .navigationTitle("Import WhatsApp chat")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    if importing {
                        Button("Stop") { cancelled = true }
                    } else {
                        Button("Close") { dismiss() }
                    }
                }
            }
        }
        #if os(macOS)
        .frame(minWidth: 480, minHeight: 420)
        #endif
        .interactiveDismissDisabled(importing)
        .onDisappear { cancelled = true }
        .fileImporter(isPresented: $picking, allowedContentTypes: [.zip, .plainText, .item]) { result in
            guard case .success(let url) = result else { return }
            scanURL(url)
        }
    }

    private func scanURL(_ url: URL) {
        reading = true
        errorMessage = nil
        resultSummary = nil
        let accountName = model.account?.name ?? ""
        let existingVaults = writableVaults
        Task {
            do {
                let got = try await runDetached(priority: .userInitiated) { () throws -> OpenedWhatsApp in
                    let accessed = url.startAccessingSecurityScopedResource()
                    defer { if accessed { url.stopAccessingSecurityScopedResource() } }
                    let name = url.lastPathComponent
                    if name.lowercased().hasSuffix(".zip") {
                        let zip = try ZipReader(url: url)
                        var chatText: String?
                        var chatTxtName: String?
                        var media: [String: Data] = [:]
                        var totalRead = 0
                        let maxTotal = 512 * 1024 * 1024
                        // Scan `.txt` chat transcripts first so large media folders (>512 MB) never prevent finding `_chat.txt`.
                        for entry in zip.entries {
                            let norm = entry.path.replacingOccurrences(of: "\\", with: "/").trimmingCharacters(in: CharacterSet(charactersIn: "/"))
                            let base = norm.split(separator: "/").last.map(String.init) ?? ""
                            if norm.contains("__MACOSX/") || base.hasPrefix("._") || base.isEmpty { continue }
                            guard base.lowercased().hasSuffix(".txt"),
                                  entry.uncompressedSize <= 50 * 1024 * 1024,
                                  let data = try? zip.read(entry, maxBytes: 50 * 1024 * 1024) else { continue }
                            if chatText == nil || base.lowercased() == "_chat.txt" || base.lowercased().hasPrefix("whatsapp chat") {
                                chatText = String(data: data, encoding: .utf8)
                                chatTxtName = base
                            }
                        }
                        for entry in zip.entries {
                            let norm = entry.path.replacingOccurrences(of: "\\", with: "/").trimmingCharacters(in: CharacterSet(charactersIn: "/"))
                            let base = norm.split(separator: "/").last.map(String.init) ?? ""
                            if norm.contains("__MACOSX/") || base.hasPrefix("._") || base.isEmpty || base.lowercased().hasSuffix(".txt") { continue }
                            if entry.uncompressedSize > 100 * 1024 * 1024 { continue }
                            guard let data = try? zip.read(entry, maxBytes: 100 * 1024 * 1024) else { continue }
                            totalRead += data.count
                            if totalRead > maxTotal { break }
                            media[base.lowercased()] = data
                            media[norm.lowercased()] = data
                        }
                        guard let text = chatText else {
                            throw IntegrationAPIError(message: "No WhatsApp chat .txt file found inside that zip.")
                        }
                        let fallback = (chatTxtName != nil && chatTxtName!.lowercased() != "_chat.txt") ? chatTxtName! : name
                        let parsed = WhatsAppImport.parse(text, fallbackName: fallback)
                        if parsed.messages.isEmpty {
                            throw IntegrationAPIError(message: "No WhatsApp messages could be read from that export.")
                        }
                        return OpenedWhatsApp(parsed: parsed, mediaByLowerName: media)
                    } else {
                        let maxTxtBytes = 50 * 1024 * 1024
                        if let size = (try? url.resourceValues(forKeys: [.fileSizeKey]))?.fileSize, size > maxTxtBytes {
                            throw IntegrationAPIError(message: "That text file is larger than 50 MB.")
                        }
                        let data = try Data(contentsOf: url)
                        if data.count > maxTxtBytes {
                            throw IntegrationAPIError(message: "That text file is larger than 50 MB.")
                        }
                        guard let text = String(data: data, encoding: .utf8) else {
                            throw IntegrationAPIError(message: "Could not read that text file as UTF-8.")
                        }
                        let parsed = WhatsAppImport.parse(text, fallbackName: name)
                        if parsed.messages.isEmpty {
                            throw IntegrationAPIError(message: "No WhatsApp messages could be read from that file.")
                        }
                        return OpenedWhatsApp(parsed: parsed, mediaByLowerName: [:])
                    }
                }
                opened = got
                spaceName = got.parsed.name
                existingVaultId = existingVaults.first(where: { $0.chat?.whatsapp?.chat == got.parsed.chatKey })?.id
                meSender = got.parsed.senders.first(where: { $0.name.caseInsensitiveCompare(accountName) == .orderedSame })?.name
                    ?? got.parsed.senders.first?.name
            } catch {
                errorMessage = error.localizedDescription
            }
            reading = false
        }
    }

    private func startImport() {
        guard !model.viewOnly else {
            errorMessage = "Turn off View only to import WhatsApp chats."
            return
        }
        guard let cur = opened else { return }
        let startAccount = model.accountId
        let repo = model.repo
        let parsed = cur.parsed
        importing = true
        cancelled = false
        errorMessage = nil
        doneCount = 0
        totalCount = parsed.messages.count

        Task {
            var added = 0
            defer {
                importing = false
                if added > 0 && model.accountId == startAccount {
                    Task { @MainActor in
                        await model.refresh()
                        await Attachments.shared.upload(model: model)
                        model.sync?.schedule(after: 0)
                    }
                }
            }
            do {
                let targetVault: Vault
                if let vid = existingVaultId, let v = writableVaults.first(where: { $0.id == vid }) {
                    targetVault = v
                } else {
                    let cleanName = spaceName.trimmingCharacters(in: .whitespacesAndNewlines)
                    let meta = Vault.WhatsAppMeta(chat: parsed.chatKey, me: meSender, personal: parsed.personal)
                    let changes = VaultChanges(
                        name: cleanName.isEmpty ? parsed.name : cleanName,
                        chat: .some(Vault.ChatSettings(whatsapp: meta))
                    )
                    targetVault = try await repo.createVaultLocal(ownerId: startAccount, changes: changes)
                    guard model.accountId == startAccount else { return }
                    await model.refresh()
                }

                let meAuthor = model.account.map { CardAuthor(id: $0.id, name: $0.name, picture: $0.picture) }
                    ?? CardAuthor(id: startAccount, name: "You")
                let undoable = parsed.messages.count <= 500
                let group: String? = undoable ? repo.action() : nil
                var occurrences: [String: Int] = [:]
                var skipped = 0
                var mediaAttached = 0

                for msg in parsed.messages {
                    if cancelled || Task.isCancelled || model.accountId != startAccount || model.lockedVaults.contains(targetVault.id) { break }
                    model.touchVaults()
                    let occKey = "\(msg.at)\u{0000}\(msg.sender ?? "")\u{0000}\(msg.text)\u{0000}\(msg.attachment?.filename ?? "")"
                    let occ = occurrences[occKey] ?? 0
                    occurrences[occKey] = occ + 1
                    let cardId = WhatsAppImport.cardId(vaultId: targetVault.id, chatKey: parsed.chatKey, msg: msg, occurrence: occ)
                    if (try? await repo.isKept(cardId)) == true {
                        skipped += 1
                        doneCount += 1
                        continue
                    }

                    var mediaNode: JSONValue? = nil
                    var mediaType: String? = nil
                    if let att = msg.attachment, let raw = cur.mediaByLowerName[att.filename.lowercased()], !raw.isEmpty {
                        let mime = WhatsAppImport.mimeOf(att.filename)
                        let safeMime = mime.isEmpty ? "application/octet-stream" : mime
                        switch att.kind {
                        case .photo, .sticker:
                            if var node = try? await Attachments.shared.addPhoto(
                                raw, vaultId: targetVault.id, model: model, fileName: att.filename,
                                keepOriginal: att.kind != .sticker
                            ) {
                                if att.kind == .sticker {
                                    var attrs = node["attrs"]?.objectValue ?? [:]
                                    attrs["look"] = "sticker"
                                    node["attrs"] = .object(attrs)
                                }
                                mediaNode = node
                                mediaType = "photo"
                                mediaAttached += 1
                            }
                        case .video:
                            if let node = try? await Attachments.shared.addVideo(raw, name: att.filename, mime: safeMime, vaultId: targetVault.id, model: model) {
                                mediaNode = node
                                mediaType = "video"
                                mediaAttached += 1
                            }
                        case .audio:
                            if let node = try? await Attachments.shared.addFile(raw, name: att.filename, mime: safeMime, vaultId: targetVault.id, model: model) {
                                mediaNode = node
                                mediaType = "audio"
                                mediaAttached += 1
                            }
                        case .file:
                            if let node = try? await Attachments.shared.addFile(raw, name: att.filename, mime: safeMime, vaultId: targetVault.id, model: model) {
                                mediaNode = node
                                mediaType = "file"
                                mediaAttached += 1
                            }
                        }
                    }
                    if cancelled || model.accountId != startAccount || model.lockedVaults.contains(targetVault.id) { break }

                    var blocks: [JSONValue] = []
                    if let mediaNode { blocks.append(mediaNode) }
                    if !msg.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                       let textBlocks = WhatsAppImport.doc(text: msg.text)["content"]?.arrayValue {
                        blocks.append(contentsOf: textBlocks)
                    }
                    if let att = msg.attachment, mediaNode == nil {
                        blocks.append(["type": "paragraph", "content": [["type": "text", "text": .string("📎 \(att.filename) (not in export)")]]])
                    }
                    if blocks.isEmpty { blocks.append(["type": "paragraph"]) }
                    let doc: JSONValue = ["type": "doc", "content": .array(blocks)]

                    var extra: [String: JSONValue] = [:]
                    if msg.service {
                        extra["service"] = .bool(true)
                    } else if let senderName = msg.sender, !senderName.isEmpty {
                        extra["author"] = WhatsAppImport.author(sender: senderName, meName: meSender, account: meAuthor).json
                    }
                    if msg.edited { extra["editedAt"] = .int(msg.at) }
                    if let loc = msg.location { extra["location"] = loc.json }
                    if let mediaType { extra["media"] = .string(mediaType) }

                    _ = try await repo.createNote(
                        id: cardId,
                        title: "",
                        content: doc,
                        tags: [],
                        vaultId: targetVault.id,
                        createdAt: msg.at,
                        extra: extra,
                        group: group,
                        undoable: undoable,
                        notify: false
                    )
                    added += 1
                    doneCount += 1
                    if mediaAttached > 0 && mediaAttached % 10 == 0 && model.accountId == startAccount {
                        await Attachments.shared.upload(model: model)
                    }
                }

                guard model.accountId == startAccount else { return }
                var msg = "Imported \(added) \(added == 1 ? "message" : "messages")"
                if mediaAttached > 0 { msg += " (\(mediaAttached) with media)" }
                if skipped > 0 { msg += " · \(skipped) already here" }
                if cancelled { msg += " · stopped early" }
                resultSummary = (targetVault.id, msg)
                model.say(msg, undoable: undoable && added > 0)
            } catch {
                if model.accountId == startAccount {
                    errorMessage = error.localizedDescription
                }
            }
        }
    }
}
