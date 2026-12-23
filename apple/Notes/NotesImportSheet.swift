import NotesKit
import SwiftUI
import UniformTypeIdentifiers

// MARK: - Shared Import Helpers (Keep, Day One, Notion, Markdown)

@MainActor
func resolveImportTagIds(
    model: AppModel,
    vaultId: String,
    names: [String],
    cache: inout [String: String],
    group: String?,
    undoable: Bool
) async -> [String] {
    guard !names.isEmpty else { return [] }
    if cache.isEmpty {
        for t in model.index.tags {
            if t.vaultId == vaultId || t.payload["scope"]?.stringValue != "vault" {
                cache[t.title.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()] = t.id
            }
        }
    }
    var out: [String] = []
    for raw in names {
        let clean = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if clean.isEmpty { continue }
        let key = clean.lowercased()
        let id: String
        if let existing = cache[key] {
            id = existing
        } else if let created = try? await model.repo.createTag(title: clean, vaultId: vaultId, group: group, undoable: undoable, notify: false) {
            cache[key] = created.id
            id = created.id
        } else {
            continue
        }
        if !out.contains(id) { out.append(id) }
    }
    return out
}

@MainActor
func attachImportedMediaData(
    _ data: Data,
    displayName: String,
    mimeHint: String?,
    vaultId: String,
    model: AppModel,
    givenId: String? = nil
) async -> (node: JSONValue, mediaKind: String)? {
    guard !data.isEmpty else { return nil }
    let inferred = WhatsAppImport.mimeOf(displayName, explicitMime: mimeHint)
    let mime = inferred.isEmpty ? "application/octet-stream" : inferred
    let kind = WhatsAppImport.classifyMedia(displayName, mime: mime)
    switch kind {
    case .photo, .sticker:
        guard let node = try? await Attachments.shared.addPhoto(data, vaultId: vaultId, model: model, id: givenId, fileName: displayName) else { return nil }
        return (node, "photo")
    case .video:
        guard let node = try? await Attachments.shared.addVideo(data, name: displayName, mime: mime, vaultId: vaultId, model: model, id: givenId) else { return nil }
        return (node, "video")
    case .audio:
        guard let node = try? await Attachments.shared.addFile(data, name: displayName, mime: mime, vaultId: vaultId, model: model, id: givenId) else { return nil }
        return (node, "audio")
    case .file:
        guard let node = try? await Attachments.shared.addFile(data, name: displayName, mime: mime, vaultId: vaultId, model: model, id: givenId) else { return nil }
        return (node, "file")
    }
}

// MARK: - Unified Notes & Journals Importer (Keep, Day One, Notion ZIP, Obsidian/Markdown)

struct NotesImportSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(WindowState.self) private var window
    @Environment(\.dismiss) private var dismiss

    private enum Kind: String, Sendable {
        case keep = "Google Keep Takeout"
        case dayOne = "Day One Journal"
        case notionZip = "Notion Export (ZIP)"
        case markdown = "Markdown / Obsidian"
    }

    private struct MdFile: Sendable {
        let path: String
        let text: String
    }

    private struct Scanned: Sendable {
        let kind: Kind
        let keepNotes: [ExternalImporters.ParsedKeepNote]
        let dayOneEntries: [ExternalImporters.ParsedDayOneEntry]
        let markdownFiles: [MdFile]
        let mediaByPath: [String: Data]
        let mediaByBase: [String: Data]
    }

    @State private var picking = false
    @State private var reading = false
    @State private var scanned: Scanned?
    @State private var destVaultId: String? = nil
    @State private var includeArchived = true
    @State private var importing = false
    @State private var cancelled = false
    @State private var doneCount = 0
    @State private var totalCount = 0
    @State private var errorMessage: String?
    @State private var summary: (vaultId: String, message: String)?

    private var writableVaults: [Vault] {
        model.vaults.filter { !$0.isWithheld && !model.lockedVaults.contains($0.id) && $0.canPost }
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Text("Pick a Google Keep Takeout .zip, Day One .zip/.json, Notion Markdown .zip, or Obsidian/Markdown files. Format and embedded attachments are detected automatically.")
                        .font(.callout)
                        .foregroundStyle(Theme.muted)
                }

                if let errorMessage {
                    Section { Text(errorMessage).foregroundStyle(.red).font(.callout) }
                }

                if reading {
                    Section {
                        HStack(spacing: 10) {
                            ProgressView()
                            Text("Inspecting files…")
                        }
                    }
                } else if importing {
                    Section {
                        VStack(alignment: .leading, spacing: 8) {
                            Text("Importing \(doneCount) of \(totalCount)…")
                            ProgressView(value: totalCount > 0 ? Double(doneCount) / Double(totalCount) : 0)
                        }
                    }
                } else if let res = summary {
                    Section {
                        Text(res.message).fontWeight(.medium)
                        HStack(spacing: 10) {
                            Button("Open space") {
                                window.page = .journal(StreamFilter(vaultId: res.vaultId))
                                dismiss()
                            }
                            .buttonStyle(.borderedProminent)
                            Button("Import more") {
                                scanned = nil
                                summary = nil
                            }
                            .buttonStyle(.bordered)
                        }
                    }
                } else if let s = scanned {
                    let count: Int = switch s.kind {
                    case .keep: s.keepNotes.filter { includeArchived || !$0.archived }.count
                    case .dayOne: s.dayOneEntries.count
                    case .notionZip, .markdown: s.markdownFiles.count
                    }
                    Section("Detected") {
                        Text("\(s.kind.rawValue) (\(count) \(count == 1 ? "item" : "items"))")
                        if s.kind == .keep {
                            let archived = s.keepNotes.filter(\.archived).count
                            if archived > 0 {
                                Toggle("Include \(archived) archived Keep notes", isOn: $includeArchived)
                            }
                        }
                    }
                    Section("Destination space") {
                        Picker("Space", selection: $destVaultId) {
                            ForEach(writableVaults) { v in
                                Text(v.name).tag(Optional(v.id))
                            }
                        }
                    }
                    Section {
                        HStack(spacing: 10) {
                            Button("Import") { startImport() }
                                .buttonStyle(.borderedProminent)
                                .disabled(destVaultId == nil)
                            Button("Choose other files") {
                                scanned = nil
                                errorMessage = nil
                                picking = true
                            }
                            .buttonStyle(.bordered)
                        }
                    }
                } else {
                    Section {
                        Button("Choose .zip, .json, or .md files") { picking = true }
                            .buttonStyle(.borderedProminent)
                    }
                }
            }
            .themedForm()
            .navigationTitle("Import notes & journals")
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
        .frame(minWidth: 480, minHeight: 400)
        #endif
        .interactiveDismissDisabled(importing)
        .onAppear {
            if destVaultId == nil { destVaultId = writableVaults.first?.id }
        }
        .onDisappear {
            cancelled = true
        }
        .fileImporter(
            isPresented: $picking,
            allowedContentTypes: [.zip, .json, .plainText, UTType(filenameExtension: "md") ?? .plainText, .item],
            allowsMultipleSelection: true
        ) { result in
            guard case .success(let urls) = result, !urls.isEmpty else { return }
            scanURLs(urls)
        }
    }

    private func scanURLs(_ urls: [URL]) {
        reading = true
        errorMessage = nil
        summary = nil
        Task {
            do {
                let got = try await runDetached(priority: .userInitiated) { () throws -> Scanned in
                    var keepNotes: [ExternalImporters.ParsedKeepNote] = []
                    var dayOneEntries: [ExternalImporters.ParsedDayOneEntry] = []
                    var mdFiles: [MdFile] = []
                    var mediaByPath: [String: Data] = [:]
                    var mediaByBase: [String: Data] = [:]
                    var totalBytes = 0
                    let maxTotal = 512 * 1024 * 1024

                    func handleFile(_ relPath: String, _ data: Data) {
                        let norm = relPath.replacingOccurrences(of: "\\", with: "/").trimmingCharacters(in: CharacterSet(charactersIn: "/"))
                        let base = norm.split(separator: "/").last.map(String.init) ?? ""
                        if norm.contains("__MACOSX/") || base.hasPrefix("._") || base.isEmpty { return }
                        let lower = base.lowercased()
                        if lower.hasSuffix(".json") {
                            if let el = try? JSONDecoder().decode(JSONValue.self, from: data) {
                                if ExternalImporters.isKeepNoteJSON(el), let n = ExternalImporters.parseKeepNote(el), !n.trashed {
                                    keepNotes.append(n)
                                } else if ExternalImporters.isDayOneJSON(el) {
                                    dayOneEntries.append(contentsOf: ExternalImporters.parseDayOneExport(el))
                                }
                            }
                        } else if lower.hasSuffix(".md") || lower.hasSuffix(".markdown") || lower.hasSuffix(".mdown") || lower.hasSuffix(".txt") {
                            if let text = String(data: data, encoding: .utf8) {
                                mdFiles.append(MdFile(path: norm, text: text))
                            }
                        } else {
                            mediaByPath[norm.lowercased()] = data
                            mediaByBase[base.lowercased()] = data
                        }
                    }

                    for url in urls {
                        let accessed = url.startAccessingSecurityScopedResource()
                        defer { if accessed { url.stopAccessingSecurityScopedResource() } }
                        let name = url.lastPathComponent
                        if name.lowercased().hasSuffix(".zip") {
                            let zip = try ZipReader(url: url)
                            for entry in zip.entries {
                                if entry.uncompressedSize > 100 * 1024 * 1024 { continue }
                                guard let data = try? zip.read(entry, maxBytes: 100 * 1024 * 1024) else { continue }
                                totalBytes += data.count
                                if totalBytes > maxTotal { break }
                                handleFile(entry.path, data)
                            }
                        } else {
                            if let size = (try? url.resourceValues(forKeys: [.fileSizeKey]))?.fileSize,
                               size > 50 * 1024 * 1024 {
                                continue
                            }
                            if let data = try? Data(contentsOf: url), data.count <= 50 * 1024 * 1024 {
                                totalBytes += data.count
                                if totalBytes > maxTotal { break }
                                handleFile(name, data)
                            }
                        }
                    }

                    if !keepNotes.isEmpty {
                        return Scanned(kind: .keep, keepNotes: keepNotes, dayOneEntries: [], markdownFiles: [], mediaByPath: mediaByPath, mediaByBase: mediaByBase)
                    }
                    if !dayOneEntries.isEmpty {
                        return Scanned(kind: .dayOne, keepNotes: [], dayOneEntries: dayOneEntries, markdownFiles: [], mediaByPath: mediaByPath, mediaByBase: mediaByBase)
                    }
                    if !mdFiles.isEmpty {
                        let isNotion = mdFiles.contains { ExternalImporters.hasNotionUuid($0.path) }
                        return Scanned(kind: isNotion ? .notionZip : .markdown, keepNotes: [], dayOneEntries: [], markdownFiles: mdFiles, mediaByPath: mediaByPath, mediaByBase: mediaByBase)
                    }
                    throw IntegrationAPIError(message: "No Google Keep, Day One, Notion, or Markdown notes were found in those files.")
                }
                scanned = got
                if destVaultId == nil { destVaultId = writableVaults.first?.id }
            } catch {
                errorMessage = error.localizedDescription
            }
            reading = false
        }
    }

    private func startImport() {
        guard !model.viewOnly else {
            errorMessage = "Turn off View only to import notes."
            return
        }
        let candidateId = destVaultId ?? writableVaults.first?.id
        guard let cur = scanned,
              let vaultId = candidateId,
              writableVaults.contains(where: { $0.id == vaultId }) else {
            errorMessage = "Unlock a writable space first."
            return
        }
        let startAccount = model.accountId
        let repo = model.repo
        importing = true
        cancelled = false
        errorMessage = nil
        doneCount = 0

        Task {
            var added = 0
            var skipped = 0
            var mediaCount = 0
            var batchUndoable = false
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
                var tagCache: [String: String] = [:]
                let meAuthor = model.account.map { CardAuthor(id: $0.id, name: $0.name, picture: $0.picture) }

                switch cur.kind {
                case .keep:
                    let list = cur.keepNotes.filter { includeArchived || !$0.archived }
                    totalCount = list.count
                    let undoable = list.count <= 500
                    batchUndoable = undoable
                    let group: String? = undoable ? repo.action() : nil
                    for note in list {
                        if cancelled || Task.isCancelled || model.accountId != startAccount || model.lockedVaults.contains(vaultId) { break }
                        model.touchVaults()
                        let cid = ExternalImporters.keepCardId(vaultId: vaultId, dedupSeed: note.dedupSeed)
                        if (try? await repo.isKept(cid)) == true {
                            skipped += 1; doneCount += 1; continue
                        }
                        var mediaNodes: [JSONValue] = []
                        var firstKind: String? = nil
                        for att in note.attachments {
                            if cancelled || model.accountId != startAccount || model.lockedVaults.contains(vaultId) { break }
                            let base = att.filePath.split(separator: "/").last.map(String.init) ?? att.filePath
                            guard let data = cur.mediaByPath[att.filePath.lowercased()] ?? cur.mediaByBase[base.lowercased()] else { continue }
                            if let saved = await attachImportedMediaData(data, displayName: base, mimeHint: att.mimetype, vaultId: vaultId, model: model) {
                                mediaNodes.append(saved.node)
                                if firstKind == nil { firstKind = saved.mediaKind }
                                mediaCount += 1
                            }
                        }
                        if cancelled || model.accountId != startAccount || model.lockedVaults.contains(vaultId) { break }
                        let baseBlocks = note.content["content"]?.arrayValue ?? []
                        let allBlocks = mediaNodes + baseBlocks
                        let doc: JSONValue = ["type": "doc", "content": .array(allBlocks.isEmpty ? [["type": "paragraph"]] : allBlocks)]
                        let tagIds = await resolveImportTagIds(model: model, vaultId: vaultId, names: note.tags, cache: &tagCache, group: group, undoable: undoable)
                        var extra: [String: JSONValue] = [:]
                        if let meAuthor { extra["author"] = meAuthor.json }
                        if let c = note.color { extra["color"] = .string(c) }
                        if let p = note.pinnedAt { extra["pinnedAt"] = .int(p) }
                        if let e = note.editedAt { extra["editedAt"] = .int(e) }
                        if note.archived { extra["archived"] = .bool(true) }
                        if let k = firstKind { extra["media"] = .string(k) }
                        _ = try await repo.createNote(id: cid, title: note.title, content: doc, tags: tagIds, vaultId: vaultId, createdAt: note.createdAt, extra: extra, group: group, undoable: undoable, notify: false)
                        added += 1; doneCount += 1
                    }

                case .dayOne:
                    totalCount = cur.dayOneEntries.count
                    let undoable = cur.dayOneEntries.count <= 500
                    batchUndoable = undoable
                    let group: String? = undoable ? repo.action() : nil
                    for entry in cur.dayOneEntries {
                        if cancelled || Task.isCancelled || model.accountId != startAccount || model.lockedVaults.contains(vaultId) { break }
                        model.touchVaults()
                        let cid = ExternalImporters.dayOneCardId(vaultId: vaultId, uuid: entry.uuid)
                        if (try? await repo.isKept(cid)) == true {
                            skipped += 1; doneCount += 1; continue
                        }
                        var mediaNodes: [JSONValue] = []
                        var firstKind: String? = nil
                        for m in entry.media {
                            if cancelled || model.accountId != startAccount || model.lockedVaults.contains(vaultId) { break }
                            let cand = "\(m.md5).\(m.ext)".lowercased()
                            let hit = cur.mediaByBase[cand].map { (cand, $0) }
                                ?? cur.mediaByBase.first(where: { $0.key.hasPrefix(m.md5.lowercased()) }).map { ($0.key, $0.value) }
                            guard let (fname, data) = hit else { continue }
                            if let saved = await attachImportedMediaData(data, displayName: fname, mimeHint: nil, vaultId: vaultId, model: model) {
                                mediaNodes.append(saved.node)
                                if firstKind == nil { firstKind = saved.mediaKind }
                                mediaCount += 1
                            }
                        }
                        if cancelled || model.accountId != startAccount || model.lockedVaults.contains(vaultId) { break }
                        let baseBlocks = entry.content["content"]?.arrayValue ?? []
                        let allBlocks = mediaNodes + baseBlocks
                        let doc: JSONValue = ["type": "doc", "content": .array(allBlocks.isEmpty ? [["type": "paragraph"]] : allBlocks)]
                        let tagIds = await resolveImportTagIds(model: model, vaultId: vaultId, names: entry.tags, cache: &tagCache, group: group, undoable: undoable)
                        var extra: [String: JSONValue] = [:]
                        if let meAuthor { extra["author"] = meAuthor.json }
                        if let p = entry.pinnedAt { extra["pinnedAt"] = .int(p) }
                        if let e = entry.editedAt { extra["editedAt"] = .int(e) }
                        if let loc = entry.location { extra["location"] = loc.json }
                        if let k = firstKind { extra["media"] = .string(k) }
                        _ = try await repo.createNote(id: cid, title: entry.title, content: doc, tags: tagIds, vaultId: vaultId, createdAt: entry.createdAt, extra: extra, group: group, undoable: undoable, notify: false)
                        added += 1; doneCount += 1
                    }

                case .notionZip, .markdown:
                    totalCount = cur.markdownFiles.count
                    let undoable = cur.markdownFiles.count <= 500
                    batchUndoable = undoable
                    let group: String? = undoable ? repo.action() : nil
                    // Pre-extract local media references and parse the full batch together so cross-note `[[wikilinks]]`,
                    // front-matter tags, todos, due dates, pages, and creation timestamps are preserved.
                    let prepared: [(mf: MdFile, cleanedMd: String, refs: [ExternalImporters.LocalMediaRef])] = cur.markdownFiles.map { mf in
                        let (cleanedMd, refs) = ExternalImporters.extractLocalMediaRefs(markdown: mf.text, filePath: mf.path) { ref in
                            cur.mediaByPath[ref.resolved.lowercased()] != nil || cur.mediaByBase[ref.basename.lowercased()] != nil
                        }
                        return (mf, cleanedMd, refs)
                    }
                    let alignedBatch = MarkdownImport.entriesAligned(prepared.map { ($0.mf.path, $0.cleanedMd) }, today: model.today)
                    for (idx, item) in prepared.enumerated() {
                        if cancelled || Task.isCancelled || model.accountId != startAccount || model.lockedVaults.contains(vaultId) { break }
                        model.touchVaults()
                        let aligned = alignedBatch[idx]
                        let parsed: Entry?
                        switch aligned {
                        case .skippedTag:
                            skipped += 1; doneCount += 1; continue
                        case .skippedBlank:
                            if item.refs.isEmpty {
                                skipped += 1; doneCount += 1; continue
                            }
                            parsed = nil
                        case .entry(let e):
                            parsed = e
                        }
                        var mediaNodes: [JSONValue] = []
                        var firstKind: String? = nil
                        for ref in item.refs {
                            if cancelled || model.accountId != startAccount || model.lockedVaults.contains(vaultId) { break }
                            guard let data = cur.mediaByPath[ref.resolved.lowercased()] ?? cur.mediaByBase[ref.basename.lowercased()] else { continue }
                            if let saved = await attachImportedMediaData(data, displayName: ref.basename, mimeHint: nil, vaultId: vaultId, model: model) {
                                mediaNodes.append(saved.node)
                                if firstKind == nil { firstKind = saved.mediaKind }
                                mediaCount += 1
                            }
                        }
                        if cancelled || model.accountId != startAccount || model.lockedVaults.contains(vaultId) { break }
                        if parsed == nil && mediaNodes.isEmpty {
                            skipped += 1; doneCount += 1; continue
                        }
                        let fallbackTitle = (item.mf.path as NSString).lastPathComponent.replacingOccurrences(of: #"\.[^.]+$"#, with: "", options: .regularExpression)
                        let rawTitle = (parsed?.title.isEmpty == false) ? parsed!.title : fallbackTitle
                        let title = cur.kind == .notionZip ? ExternalImporters.stripNotionUuid(rawTitle) : rawTitle
                        let bodyDoc = parsed?.content ?? MarkdownImport.doc(item.cleanedMd)
                        let baseBlocks = bodyDoc["content"]?.arrayValue ?? []
                        let allBlocks = mediaNodes + baseBlocks
                        let doc: JSONValue = ["type": "doc", "content": .array(allBlocks.isEmpty ? [["type": "paragraph"]] : allBlocks)]
                        let tagIds = await resolveImportTagIds(model: model, vaultId: vaultId, names: parsed?.tags ?? [], cache: &tagCache, group: group, undoable: undoable)
                        var extra: [String: JSONValue] = [:]
                        if let meAuthor { extra["author"] = meAuthor.json }
                        if let k = firstKind { extra["media"] = .string(k) }
                        if parsed?.template == true { extra["template"] = .bool(true) }
                        _ = try await repo.createEntry(
                            todo: parsed?.kind == .todo,
                            id: parsed?.id,
                            title: title,
                            content: doc,
                            pages: parsed?.pages ?? [],
                            tags: tagIds,
                            vaultId: vaultId,
                            due: parsed?.due,
                            dueTime: parsed?.dueTime,
                            start: parsed?.start,
                            repeat: parsed?.repeat,
                            done: parsed?.done ?? false,
                            createdAt: parsed?.createdAt,
                            extra: extra,
                            group: group,
                            undoable: undoable
                        )
                        added += 1; doneCount += 1
                    }
                }

                guard model.accountId == startAccount else { return }
                var msg = "Imported \(added) \(added == 1 ? "note" : "notes")"
                if mediaCount > 0 { msg += " (\(mediaCount) media files)" }
                if skipped > 0 { msg += " · \(skipped) already here" }
                if cancelled { msg += " · stopped early" }
                summary = (vaultId, msg)
                model.say(msg, undoable: batchUndoable && added > 0)
            } catch {
                if model.accountId == startAccount {
                    errorMessage = error.localizedDescription
                }
            }
        }
    }
}
