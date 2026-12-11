import NotesKit
import SwiftUI
import UniformTypeIdentifiers

/// Guided 4-stage bulk photo & video library importer matching the web app:
/// supports Google Takeout ZIPs/folders (`.json` sidecars for dates taken, GPS places, captions & favorites),
/// iCloud Photos exports (Live Photo `.MOV` pairing), and local folders, resumable across runs and undoable up to 500 items.
struct PhotoLibraryImportSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss

    /// Optional preselected space when opened from an empty Photos page.
    var initialVaultId: String? = nil

    enum Stage { case source, review, importing, done }

    private enum BackingSource {
        case disk(URL)
        case zip(ZipReader, ZipReader.Entry)
    }

    private struct ExistingCheckKey: Equatable {
        let vaultId: String?
        let indexVersion: Int
        let planVersion: Int
    }

    @State private var stage: Stage = .source
    @State private var pickingFiles = false
    @State private var scanning = false
    @State private var scanError: String?
    @State private var plan = PhotoImport.Plan()
    @State private var planVersion = 0
    @State private var sourcesById: [String: BackingSource] = [:]
    @State private var securityURLs: [URL] = []

    @State private var existingKeys: Set<String> = []
    @State private var existingKeysVaultId: String?
    @State private var existingKeysIndexVersion = -1
    @State private var alreadyDone = 0

    @State private var createNewSpace = true
    @State private var newSpaceName = "Photos"
    @State private var targetVaultId = ""
    @State private var tagAlbums = false

    @State private var imported = 0
    @State private var skippedExisting = 0
    @State private var failed = 0
    @State private var currentIndex = 0
    @State private var totalToImport = 0
    @State private var cancelled = false
    @State private var finishedVaultId: String?
    @State private var canUndo = false
    @State private var scanTask: Task<Void, Never>?
    @State private var importTask: Task<Void, Never>?

    private var writableVaults: [Vault] {
        model.shownVaults.filter { !$0.isWithheld && $0.canPost && !model.lockedVaults.contains($0.id) }
    }

    var body: some View {
        NavigationStack {
            Group {
                switch stage {
                case .source: sourceView
                case .review: reviewView
                case .importing: importingView
                case .done: doneView
                }
            }
            .navigationTitle("Import photo library")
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
        .frame(minWidth: 500, minHeight: 420)
        #endif
        .interactiveDismissDisabled(stage == .importing || scanning)
        .onAppear {
            if let initial = initialVaultId, writableVaults.contains(where: { $0.id == initial }) {
                createNewSpace = false
                targetVaultId = initial
            } else if let first = writableVaults.first {
                targetVaultId = first.id
            }
        }
        .onChange(of: writableVaults.map(\.id)) { _, ids in
            // Keep the picked space one that can still take the import, e.g. after it was locked.
            if !ids.contains(targetVaultId) { targetVaultId = ids.first ?? "" }
        }
        .onDisappear {
            cancelled = true
            scanTask?.cancel()
            importTask?.cancel()
            if scanTask == nil && importTask == nil {
                releaseSecurityURLs()
            }
        }
        .fileImporter(
            isPresented: $pickingFiles,
            allowedContentTypes: [.folder, .zip, .image, .movie],
            allowsMultipleSelection: true
        ) { result in
            guard case .success(let urls) = result, !urls.isEmpty else { return }
            scan(urls)
        }
    }

    // MARK: - Stage 1: Source

    private var sourceView: some View {
        Form {
            Section {
                VStack(alignment: .leading, spacing: 8) {
                    Text("Bring in photos and videos from Google Takeout (ZIP or folder), iCloud Photos export, or any local folder.")
                        .font(.callout)
                    Text("Google Takeout `.json` sidecars restore original dates taken, GPS places, captions, and favorites. Apple Live Photo `.MOV` pairs combine automatically. Re-running an interrupted import picks up where it left off.")
                        .font(.caption)
                        .foregroundStyle(Theme.muted)
                }
                .padding(.vertical, 4)
                if scanning {
                    HStack(spacing: 10) {
                        ProgressView()
                        Text("Scanning files and pairing Live Photos…").foregroundStyle(Theme.muted)
                    }
                } else {
                    Button {
                        pickingFiles = true
                    } label: {
                        Label("Choose folder, ZIP, or files…", systemImage: "folder.badge.plus")
                    }
                    .buttonStyle(.borderedProminent)
                }
                if let scanError {
                    Text(scanError).font(.callout).foregroundStyle(Theme.alert)
                }
            }
        }
        .formStyle(.grouped)
    }

    // MARK: - Stage 2: Review

    private var reviewView: some View {
        Form {
            Section("Found") {
                LabeledContent("Photos", value: "\(plan.photos)")
                LabeledContent("Videos", value: "\(plan.videos)")
                if plan.livePhotos > 0 {
                    LabeledContent("Live Photos paired", value: "\(plan.livePhotos)")
                }
                if plan.withSidecar > 0 {
                    LabeledContent("Takeout sidecars matched", value: "\(plan.withSidecar)")
                }
                if plan.skipped > 0 {
                    LabeledContent("Non-media files skipped", value: "\(plan.skipped)")
                }
                if alreadyDone > 0 {
                    Text("\(alreadyDone) already imported into this space will be skipped.")
                        .font(.caption)
                        .foregroundStyle(Theme.muted)
                }
            }
            Section("Destination space") {
                Picker("Where to put them", selection: $createNewSpace) {
                    Text("New Photos space").tag(true)
                    if !writableVaults.isEmpty {
                        Text("Existing space").tag(false)
                    }
                }
                .pickerStyle(.segmented)
                if createNewSpace {
                    TextField("Space name", text: $newSpaceName)
                } else {
                    Picker("Space", selection: $targetVaultId) {
                        ForEach(writableVaults) { v in
                            Text(v.name).tag(v.id)
                        }
                    }
                }
                Toggle("Tag entries by album folder name", isOn: $tagAlbums)
            }
            Section {
                if let scanError {
                    Text(scanError).font(.callout).foregroundStyle(Theme.alert)
                }
                HStack {
                    Button("Choose different files") {
                        stage = .source
                        releaseSecurityURLs()
                    }
                    Spacer()
                    Button("Start import") { startImport() }
                        .buttonStyle(.borderedProminent)
                        .disabled(
                            plan.items.isEmpty ||
                            (createNewSpace ? newSpaceName.trimmingCharacters(in: .whitespaces).isEmpty : resolvedExistingVaultId == nil)
                        )
                }
            }
        }
        .formStyle(.grouped)
        .task(id: existingCheckKey) {
            let key = existingCheckKey
            guard let vaultId = key.vaultId else {
                existingKeys = []
                existingKeysVaultId = nil
                existingKeysIndexVersion = -1
                alreadyDone = 0
                return
            }
            if existingKeysVaultId != vaultId {
                alreadyDone = 0
            }
            let liveCards = model.index.live
            let items = plan.items
            let computed = await Task.detached(priority: .userInitiated) {
                let keys = Self.collectLiveKeys(in: vaultId, from: liveCards)
                let count = Self.countAlreadyImported(items: items, keys: keys)
                return (keys: keys, count: count)
            }.value
            guard !Task.isCancelled else { return }
            existingKeys = computed.keys
            existingKeysVaultId = vaultId
            existingKeysIndexVersion = key.indexVersion
            alreadyDone = computed.count
        }
    }

    // MARK: - Stage 3: Importing

    private var importingView: some View {
        VStack(spacing: 16) {
            ProgressView(value: Double(currentIndex), total: Double(max(1, totalToImport)))
                .progressViewStyle(.linear)
                .padding(.horizontal, 24)
            Text("Importing \(currentIndex) of \(totalToImport)…")
                .font(.headline)
                .monospacedDigit()
            Text("Imported \(imported) · Skipped \(skippedExisting)\(failed > 0 ? " · Failed \(failed)" : "")")
                .font(.callout)
                .foregroundStyle(Theme.muted)
            Text("Each photo saves as it goes on the day it was taken. Stopping now keeps everything imported so far, and a re-run continues from here.")
                .font(.caption)
                .foregroundStyle(Theme.muted)
                .multilineTextAlignment(.center)
                .padding(.horizontal, 24)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
    }

    // MARK: - Stage 4: Done

    private var doneView: some View {
        Form {
            Section(cancelled ? "Import stopped" : "Import complete") {
                LabeledContent("Imported", value: "\(imported)")
                if skippedExisting > 0 { LabeledContent("Already imported (skipped)", value: "\(skippedExisting)") }
                if failed > 0 { LabeledContent("Could not import", value: "\(failed)") }
            }
            Section {
                HStack(spacing: 12) {
                    if canUndo && imported > 0 {
                        Button("Undo import") {
                            model.undo()
                            canUndo = false
                        }
                    }
                    Spacer()
                    if let vid = finishedVaultId {
                        Button("Open Photos") {
                            model.page = .photos(StreamFilter(vaultId: vid))
                            dismiss()
                        }
                        .buttonStyle(.borderedProminent)
                    }
                }
            }
        }
        .formStyle(.grouped)
    }

    // MARK: - Scanning & Importing

    /// The existing space the import goes into, or nil when it's a new space or the picked one can't take it.
    private var resolvedExistingVaultId: String? {
        guard !createNewSpace else { return nil }
        let id = targetVaultId.isEmpty ? writableVaults.first?.id : targetVaultId
        return id.flatMap { picked in writableVaults.contains(where: { $0.id == picked }) ? picked : nil }
    }

    private var existingCheckKey: ExistingCheckKey {
        _ = model.index
        return ExistingCheckKey(
            vaultId: resolvedExistingVaultId,
            indexVersion: model.indexVersion,
            planVersion: planVersion
        )
    }

    private nonisolated static func collectLiveKeys(in vaultId: String, from liveCards: [Card]) -> Set<String> {
        var keys = Set<String>()
        for card in liveCards where card.vaultId == vaultId && card.isEntry && !card.deleted {
            if let fp = card.payload["importFingerprint"]?.stringValue, !fp.isEmpty {
                keys.insert(fp)
            }
            for page in [card.content] + card.morePages {
                let facts = Doc.mediaFacts(page)
                for (_, f) in facts {
                    if let name = f.original?.name, let size = f.original?.size {
                        keys.insert(PhotoImport.resumeFingerprint(path: name, size: size))
                    }
                }
                for file in Doc.files(page) {
                    if !file.name.isEmpty, let size = file.size {
                        keys.insert(PhotoImport.resumeFingerprint(path: file.name, size: size))
                    }
                }
            }
        }
        return keys
    }

    private nonisolated static func countAlreadyImported(items: [PhotoImport.PlannedItem], keys: Set<String>) -> Int {
        guard !keys.isEmpty else { return 0 }
        return items.filter { keys.contains($0.fingerprint) || keys.contains($0.nameFingerprint) }.count
    }

    private func releaseSecurityURLs() {
        for u in securityURLs { u.stopAccessingSecurityScopedResource() }
        securityURLs = []
        sourcesById = [:]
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
            let built: (plan: PhotoImport.Plan, map: [String: BackingSource], error: String?) = await Task.detached {
                var refs: [PhotoImport.SourceRef] = []
                var map: [String: BackingSource] = [:]
                var counter = 0
                let fm = FileManager.default

                func nextId() -> String { counter += 1; return "src-\(counter)" }

                for url in urls {
                    if Task.isCancelled { return (PhotoImport.Plan(), [:], nil) }
                    let isDir = (try? url.resourceValues(forKeys: [.isDirectoryKey]).isDirectory) ?? false
                    if isDir {
                        let basePath = url.standardizedFileURL.resolvingSymlinksInPath().path
                        let enumerator = fm.enumerator(at: url, includingPropertiesForKeys: [.isRegularFileKey, .fileSizeKey], options: [.skipsHiddenFiles])
                        while let fileURL = enumerator?.nextObject() as? URL {
                            if Task.isCancelled { return (PhotoImport.Plan(), [:], nil) }
                            guard (try? fileURL.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile) == true else { continue }
                            let resolved = fileURL.standardizedFileURL.resolvingSymlinksInPath().path
                            let rel: String
                            if resolved.hasPrefix(basePath) {
                                rel = String(resolved.dropFirst(basePath.count)).trimmingCharacters(in: CharacterSet(charactersIn: "/"))
                            } else {
                                rel = fileURL.lastPathComponent
                            }
                            let relPath = rel.isEmpty ? fileURL.lastPathComponent : "\(url.lastPathComponent)/\(rel)"
                            let size = Int64((try? fileURL.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0)
                            let id = nextId()
                            refs.append(PhotoImport.SourceRef(id: id, path: relPath, name: fileURL.lastPathComponent, size: size))
                            map[id] = .disk(fileURL)
                        }
                    } else if url.pathExtension.lowercased() == "zip" {
                        guard let reader = try? ZipReader(url: url) else {
                            return (PhotoImport.Plan(), [:], "Could not read ZIP archive \(url.lastPathComponent).")
                        }
                        for entry in reader.entries {
                            let name = PhotoImport.baseName(entry.path)
                            let id = nextId()
                            refs.append(PhotoImport.SourceRef(id: id, path: entry.path, name: name, size: Int64(entry.uncompressedSize)))
                            map[id] = .zip(reader, entry)
                        }
                    } else {
                        let size = Int64((try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0)
                        let id = nextId()
                        refs.append(PhotoImport.SourceRef(id: id, path: url.lastPathComponent, name: url.lastPathComponent, size: size))
                        map[id] = .disk(url)
                    }
                }

                let plan = PhotoImport.buildPlan(files: refs) { ref in
                    guard let src = map[ref.id] else { return nil }
                    switch src {
                    case .disk(let u):
                        return try? String(contentsOf: u, encoding: .utf8)
                    case .zip(let reader, let entry):
                        guard let data = try? reader.read(entry, maxBytes: 4 * 1024 * 1024) else { return nil }
                        return String(data: data, encoding: .utf8)
                    }
                }
                return (plan, map, nil)
            }.value

            scanning = false
            if Task.isCancelled {
                releaseSecurityURLs()
                return
            }
            if let err = built.error {
                scanError = err
            } else if built.plan.items.isEmpty {
                scanError = "No photos or videos were found there."
            } else {
                plan = built.plan
                planVersion += 1
                existingKeys = []
                existingKeysVaultId = nil
                existingKeysIndexVersion = -1
                alreadyDone = 0
                sourcesById = built.map
                stage = .review
            }
        }
    }

    private func loadBytes(_ ref: PhotoImport.SourceRef) async -> Data? {
        guard let src = sourcesById[ref.id] else { return nil }
        return await Task.detached {
            switch src {
            case .disk(let u):
                return try? Data(contentsOf: u)
            case .zip(let reader, let entry):
                return try? reader.read(entry, maxBytes: 256 * 1024 * 1024)
            }
        }.value
    }

    private func startImport() {
        let items = plan.items
        guard !items.isEmpty else { return }
        stage = .importing
        imported = 0
        skippedExisting = 0
        failed = 0
        currentIndex = 0
        totalToImport = items.count
        cancelled = false
        scanError = nil

        let makeNew = createNewSpace
        let spaceTitle = newSpaceName.trimmingCharacters(in: .whitespacesAndNewlines)
        // The same space the Start button and the skip count were based on.
        let chosenVault = resolvedExistingVaultId ?? ""
        let addAlbumTags = tagAlbums

        importTask = Task {
            defer {
                importTask = nil
                if cancelled { releaseSecurityURLs() }
            }
            let vaultId: String
            if makeNew {
                let chat = Vault.ChatSettings(defaultLayout: "photos")
                let changes = VaultChanges(name: spaceTitle.isEmpty ? "Photos" : spaceTitle, chat: .some(chat))
                guard let created = try? await model.repo.createVaultLocal(ownerId: model.accountId, changes: changes) else {
                    failed = items.count
                    stage = .done
                    return
                }
                vaultId = created.id
                await model.refresh()
                model.sync?.schedule(after: 0)
            } else {
                guard !chosenVault.isEmpty,
                      let v = model.vault(chosenVault),
                      !v.isWithheld, v.canPost, !model.lockedVaults.contains(chosenVault) else {
                    scanError = "The chosen space is locked or read-only."
                    stage = .review
                    return
                }
                vaultId = chosenVault
            }
            finishedVaultId = vaultId

            var seenKeys: Set<String>
            if makeNew {
                seenKeys = []
            } else if existingKeysVaultId == vaultId && existingKeysIndexVersion == model.indexVersion {
                seenKeys = existingKeys
            } else {
                let liveCards = model.index.live
                seenKeys = await Task.detached(priority: .userInitiated) {
                    Self.collectLiveKeys(in: vaultId, from: liveCards)
                }.value
            }
            let scopedTags = tagsFor(model.index.tags, vaultId: vaultId, model.sharedInto)
            var tagIdByLowerName: [String: String] = Dictionary(
                scopedTags.map { ($0.title.lowercased(), $0.id) },
                uniquingKeysWith: { a, _ in a }
            )
            let newAlbumCount: Int = {
                guard addAlbumTags else { return 0 }
                let needed = Set(items.compactMap { $0.meta?.album?.lowercased() })
                return needed.subtracting(tagIdByLowerName.keys).count
            }()
            // Undoable as one action only when cards + created tags fit inside Repository's 500-entry log limit.
            let shouldLog = (items.count + newAlbumCount) <= 500
            let undoGroup: String? = shouldLog ? model.repo.action() : nil
            let author = model.account.map { CardAuthor(id: $0.id, name: $0.name, picture: $0.picture) }

            for item in items {
                if Task.isCancelled || cancelled { break }
                currentIndex += 1
                model.touchVaults()
                if model.lockedVaults.contains(vaultId) {
                    failed += 1
                    continue
                }
                let nameKey = item.nameFingerprint
                if seenKeys.contains(item.fingerprint) || seenKeys.contains(nameKey) {
                    skippedExisting += 1
                    continue
                }
                guard let raw = await loadBytes(item.primary) else {
                    failed += 1
                    continue
                }

                do {
                    let placeOverride: PhotoPlace? = {
                        if let lat = item.meta?.lat, let lng = item.meta?.lng { return PhotoPlace(lat: lat, lng: lng) }
                        return nil
                    }()
                    var block: JSONValue
                    if item.kind == .photo {
                        var motionTuple: (data: Data, mime: String)? = nil
                        if let mRef = item.motionVideo, let mBytes = await loadBytes(mRef) {
                            motionTuple = (mBytes, mRef.mime)
                        }
                        block = try await Attachments.shared.addPhoto(
                            raw,
                            vaultId: vaultId,
                            model: model,
                            fileName: item.primary.name,
                            keepOriginal: true,
                            motionVideo: motionTuple,
                            placeOverride: placeOverride
                        )
                    } else {
                        block = try await Attachments.shared.addVideo(
                            raw,
                            name: item.primary.name,
                            mime: item.primary.mime,
                            vaultId: vaultId,
                            model: model,
                            placeOverride: placeOverride
                        )
                    }

                    var attrs = block["attrs"]?.objectValue ?? [:]
                    let exifTaken = attrs["taken"]?.stringValue
                    let reconciledTaken = PhotoImport.takenFrom(file: exifTaken, record: item.meta?.taken)
                    if let reconciledTaken {
                        attrs["taken"] = .string(reconciledTaken)
                    }
                    if item.meta?.favorite == true {
                        attrs["favorite"] = .bool(true)
                    }
                    block["attrs"] = .object(attrs)

                    var contentBlocks: [JSONValue] = [block]
                    if let desc = item.meta?.description, let cap = MediaEntry.captionParagraph(desc) {
                        contentBlocks.append(cap)
                    }
                    let doc: JSONValue = ["type": "doc", "content": .array(contentBlocks)]

                    var tagIds: [String] = []
                    if addAlbumTags, let album = item.meta?.album {
                        let key = album.lowercased()
                        if let tid = tagIdByLowerName[key] {
                            tagIds = [tid]
                        } else if let createdTag = try? await model.repo.createTag(title: album, vaultId: vaultId, group: undoGroup, log: shouldLog, notify: false) {
                            tagIdByLowerName[key] = createdTag.id
                            tagIds = [createdTag.id]
                        }
                    }

                    let createdAtMs: Int64? = reconciledTaken.flatMap { PhotoImport.parseISO($0) }.map { Int64($0.timeIntervalSince1970 * 1000) }
                    var extra: [String: JSONValue] = [
                        "media": .string(item.kind.rawValue),
                        "importFingerprint": .string(item.fingerprint),
                    ]
                    if let author { extra["author"] = author.json }

                    _ = try await model.repo.createNote(
                        title: "",
                        content: doc,
                        tags: tagIds,
                        vaultId: vaultId,
                        createdAt: createdAtMs,
                        extra: extra,
                        group: undoGroup,
                        log: shouldLog,
                        notify: false
                    )
                    seenKeys.insert(item.fingerprint)
                    seenKeys.insert(nameKey)
                    imported += 1
                } catch {
                    failed += 1
                }
            }

            await model.refresh()
            model.sync?.schedule(after: 0)
            canUndo = shouldLog && imported > 0
            stage = .done
        }
    }
}
