import NotesKit
import SwiftUI
import UniformTypeIdentifiers

/// Shared disk/ZIP backing file source and directory/archive walker used by photo and Telegram importers.
enum ImportFileSource: Sendable {
    /// Matches `Repository.logLimit` (internal in NotesKit): bulk imports stay undoable as one
    /// action only while total logged writes fit inside the repository's undo log cap.
    static let undoLogLimit = 500

    case disk(URL)
    case zip(ZipReader, ZipReader.Entry)

    struct WalkedFile: Sendable {
        let path: String
        let name: String
        let size: Int64
        let source: ImportFileSource
        let isStandalone: Bool
    }

    func read(maxBytes: Int = 256 * 1024 * 1024) -> Data? {
        switch self {
        case .disk(let url):
            return try? Data(contentsOf: url)
        case .zip(let reader, let entry):
            return try? reader.read(entry, maxBytes: maxBytes)
        }
    }

    func readUTF8(maxBytes: Int = 4 * 1024 * 1024) -> String? {
        read(maxBytes: maxBytes).flatMap { String(data: $0, encoding: .utf8) }
    }

    static func normalizePath(_ path: String) -> String {
        path.replacingOccurrences(of: "\\", with: "/").trimmingCharacters(in: CharacterSet(charactersIn: "/"))
    }

    /// Walks picked folders, ZIP archives, and standalone files while honoring `Task.isCancelled`.
    /// When `uniqueRoots` is true, each picked folder or ZIP receives a unique root prefix so colliding
    /// relative paths across multiple exports remain distinct. Returns an error string if a ZIP cannot be read.
    static func walk(
        urls: [URL],
        uniqueRoots: Bool = false,
        includeSizes: Bool = true,
        visit: (WalkedFile) -> Void
    ) -> String? {
        let fm = FileManager.default
        var usedRoots = Set<String>()

        func nextUniqueRoot(for url: URL) -> String {
            let raw = normalizePath(url.lastPathComponent).replacingOccurrences(of: "/", with: "_")
            let stem = raw.isEmpty ? "export" : raw
            var name = stem
            var n = 2
            while usedRoots.contains(name) {
                name = "\(stem) \(n)"
                n += 1
            }
            usedRoots.insert(name)
            return name
        }

        let dirKeys: [URLResourceKey] = includeSizes ? [.isRegularFileKey, .fileSizeKey] : [.isRegularFileKey]

        for url in urls {
            if Task.isCancelled { return nil }
            let isDir = (try? url.resourceValues(forKeys: [.isDirectoryKey]).isDirectory) ?? false
            if isDir {
                let root = uniqueRoots ? nextUniqueRoot(for: url) : url.lastPathComponent
                let basePath = url.standardizedFileURL.resolvingSymlinksInPath().path
                let enumerator = fm.enumerator(at: url, includingPropertiesForKeys: dirKeys, options: [.skipsHiddenFiles])
                while let fileURL = enumerator?.nextObject() as? URL {
                    if Task.isCancelled { return nil }
                    guard (try? fileURL.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile) == true else { continue }
                    let resolved = fileURL.standardizedFileURL.resolvingSymlinksInPath().path
                    let inner: String
                    if resolved.hasPrefix(basePath) {
                        inner = normalizePath(String(resolved.dropFirst(basePath.count)))
                    } else {
                        inner = normalizePath(fileURL.lastPathComponent)
                    }
                    let relPath: String
                    if uniqueRoots {
                        relPath = "\(root)/\(inner)"
                    } else {
                        relPath = inner.isEmpty ? fileURL.lastPathComponent : "\(root)/\(inner)"
                    }
                    let size: Int64 = includeSizes ? Int64((try? fileURL.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0) : 0
                    visit(WalkedFile(
                        path: relPath,
                        name: fileURL.lastPathComponent,
                        size: size,
                        source: .disk(fileURL),
                        isStandalone: false
                    ))
                }
            } else if url.pathExtension.lowercased() == "zip" {
                guard let reader = try? ZipReader(url: url) else {
                    return "Could not read ZIP archive \(url.lastPathComponent)."
                }
                let root = uniqueRoots ? nextUniqueRoot(for: url) : nil
                for entry in reader.entries {
                    if Task.isCancelled { return nil }
                    let entryPath = normalizePath(entry.path)
                    let relPath = root.map { "\($0)/\(entryPath)" } ?? entry.path
                    let name = PhotoImport.baseName(entry.path)
                    visit(WalkedFile(
                        path: relPath,
                        name: name,
                        size: Int64(entry.uncompressedSize),
                        source: .zip(reader, entry),
                        isStandalone: false
                    ))
                }
            } else {
                let size: Int64 = includeSizes ? Int64((try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0) : 0
                visit(WalkedFile(
                    path: url.lastPathComponent,
                    name: url.lastPathComponent,
                    size: size,
                    source: .disk(url),
                    isStandalone: true
                ))
            }
        }
        return nil
    }
}

/// Manages active security-scoped resource tokens for picked import URLs.
struct SecurityScopedURLs: Sendable {
    private var active: [URL] = []

    mutating func acquire(_ urls: [URL]) {
        release()
        for url in urls where url.startAccessingSecurityScopedResource() {
            active.append(url)
        }
    }

    mutating func release() {
        for url in active { url.stopAccessingSecurityScopedResource() }
        active.removeAll()
    }
}

/// Guided 4-stage bulk photo & video library importer matching the web app:
/// supports Google Takeout ZIPs/folders (`.json` sidecars for dates taken, GPS places, captions & favorites),
/// iCloud Photos exports (Live Photo `.MOV` pairing), and local folders, resumable across runs and undoable up to 500 items.
struct PhotoLibraryImportSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss

    /// Optional preselected space when opened from an empty Photos page.
    var initialVaultId: String? = nil

    enum Stage { case source, review, importing, done }

    private struct ExistingCheckKey: Equatable {
        let vaultId: String?
        let indexVersion: Int
        let planVersion: Int
    }

    private struct ImportContext: Sendable {
        let vaultId: String
        let addAlbumTags: Bool
        let shouldLog: Bool
        let undoGroup: String?
        let author: CardAuthor?
    }

    private enum ItemImportOutcome {
        case imported
        case skipped
        case failed
    }

    @State private var stage: Stage = .source
    @State private var pickingFiles = false
    @State private var scanning = false
    @State private var scanError: String?
    @State private var plan = PhotoImport.Plan()
    @State private var planVersion = 0
    @State private var sourcesById: [String: ImportFileSource] = [:]
    @State private var securityScope = SecurityScopedURLs()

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
        securityScope.release()
        sourcesById = [:]
    }

    private func scan(_ urls: [URL]) {
        scanTask?.cancel()
        scanning = true
        scanError = nil
        releaseSecurityURLs()
        securityScope.acquire(urls)
        scanTask = Task {
            defer { scanTask = nil }
            let built: (plan: PhotoImport.Plan, map: [String: ImportFileSource], error: String?) = await Task.detached {
                var refs: [PhotoImport.SourceRef] = []
                var map: [String: ImportFileSource] = [:]
                var counter = 0

                let walkError = ImportFileSource.walk(urls: urls) { file in
                    counter += 1
                    let id = "src-\(counter)"
                    refs.append(PhotoImport.SourceRef(id: id, path: file.path, name: file.name, size: file.size))
                    map[id] = file.source
                }
                if let walkError { return (PhotoImport.Plan(), [:], walkError) }
                if Task.isCancelled { return (PhotoImport.Plan(), [:], nil) }

                let plan = PhotoImport.buildPlan(files: refs) { ref in
                    map[ref.id]?.readUTF8(maxBytes: 4 * 1024 * 1024)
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
        return await Task.detached { src.read() }.value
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
            guard let vaultId = await resolveDestinationVault(
                makeNew: makeNew,
                spaceTitle: spaceTitle,
                chosenVault: chosenVault,
                itemCount: items.count
            ) else { return }
            finishedVaultId = vaultId

            var seenKeys = await loadSeenKeys(for: vaultId, isNew: makeNew)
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
            // Undoable as one action only when cards + created tags fit inside Repository's undo log limit.
            let shouldLog = (items.count + newAlbumCount) <= ImportFileSource.undoLogLimit
            let undoGroup: String? = shouldLog ? model.repo.action() : nil
            let author = model.account.map { CardAuthor(id: $0.id, name: $0.name, picture: $0.picture) }
            let context = ImportContext(
                vaultId: vaultId,
                addAlbumTags: addAlbumTags,
                shouldLog: shouldLog,
                undoGroup: undoGroup,
                author: author
            )

            for item in items {
                if Task.isCancelled || cancelled { break }
                currentIndex += 1
                model.touchVaults()
                switch await importItem(item, context: context, seenKeys: &seenKeys, tagIdByLowerName: &tagIdByLowerName) {
                case .imported: imported += 1
                case .skipped: skippedExisting += 1
                case .failed: failed += 1
                }
            }

            await model.refresh()
            model.sync?.schedule(after: 0)
            canUndo = shouldLog && imported > 0
            stage = .done
        }
    }

    private func resolveDestinationVault(
        makeNew: Bool,
        spaceTitle: String,
        chosenVault: String,
        itemCount: Int
    ) async -> String? {
        if makeNew {
            let chat = Vault.ChatSettings(defaultLayout: "photos")
            let changes = VaultChanges(name: spaceTitle.isEmpty ? "Photos" : spaceTitle, chat: .some(chat))
            guard let created = try? await model.repo.createVaultLocal(ownerId: model.accountId, changes: changes) else {
                failed = itemCount
                stage = .done
                return nil
            }
            await model.refresh()
            model.sync?.schedule(after: 0)
            return created.id
        }
        guard !chosenVault.isEmpty,
              let vault = model.vault(chosenVault),
              !vault.isWithheld, vault.canPost, !model.lockedVaults.contains(chosenVault) else {
            scanError = "The chosen space is locked or read-only."
            stage = .review
            return nil
        }
        return chosenVault
    }

    private func loadSeenKeys(for vaultId: String, isNew: Bool) async -> Set<String> {
        if isNew { return [] }
        if existingKeysVaultId == vaultId && existingKeysIndexVersion == model.indexVersion {
            return existingKeys
        }
        let liveCards = model.index.live
        return await Task.detached(priority: .userInitiated) {
            Self.collectLiveKeys(in: vaultId, from: liveCards)
        }.value
    }

    private func importItem(
        _ item: PhotoImport.PlannedItem,
        context: ImportContext,
        seenKeys: inout Set<String>,
        tagIdByLowerName: inout [String: String]
    ) async -> ItemImportOutcome {
        if model.lockedVaults.contains(context.vaultId) { return .failed }
        let nameKey = item.nameFingerprint
        if seenKeys.contains(item.fingerprint) || seenKeys.contains(nameKey) { return .skipped }
        guard let raw = await loadBytes(item.primary) else { return .failed }

        do {
            let uploadedBlock = try await uploadMedia(for: item, raw: raw, vaultId: context.vaultId)
            let (block, reconciledTaken) = applyMetadata(to: uploadedBlock, meta: item.meta)

            var contentBlocks: [JSONValue] = [block]
            if let desc = item.meta?.description, let cap = MediaEntry.captionParagraph(desc) {
                contentBlocks.append(cap)
            }
            let doc: JSONValue = ["type": "doc", "content": .array(contentBlocks)]

            var tagIds: [String] = []
            if context.addAlbumTags, let album = item.meta?.album,
               let tagId = await resolveAlbumTag(
                   named: album,
                   in: context.vaultId,
                   cache: &tagIdByLowerName,
                   undoGroup: context.undoGroup,
                   shouldLog: context.shouldLog
               ) {
                tagIds = [tagId]
            }

            let createdAtMs: Int64? = reconciledTaken
                .flatMap { PhotoImport.parseISO($0) }
                .map { Int64($0.timeIntervalSince1970 * 1000) }
            var extra: [String: JSONValue] = [
                "media": .string(item.kind.rawValue),
                "importFingerprint": .string(item.fingerprint),
            ]
            if let author = context.author { extra["author"] = author.json }

            _ = try await model.repo.createNote(
                title: "",
                content: doc,
                tags: tagIds,
                vaultId: context.vaultId,
                createdAt: createdAtMs,
                extra: extra,
                group: context.undoGroup,
                log: context.shouldLog,
                notify: false
            )
            seenKeys.insert(item.fingerprint)
            seenKeys.insert(nameKey)
            return .imported
        } catch {
            return .failed
        }
    }

    private func uploadMedia(for item: PhotoImport.PlannedItem, raw: Data, vaultId: String) async throws -> JSONValue {
        let placeOverride: PhotoPlace? = {
            if let lat = item.meta?.lat, let lng = item.meta?.lng { return PhotoPlace(lat: lat, lng: lng) }
            return nil
        }()
        if item.kind == .photo {
            var motionTuple: (data: Data, mime: String)? = nil
            if let motionRef = item.motionVideo, let motionBytes = await loadBytes(motionRef) {
                motionTuple = (motionBytes, motionRef.mime)
            }
            return try await Attachments.shared.addPhoto(
                raw,
                vaultId: vaultId,
                model: model,
                fileName: item.primary.name,
                keepOriginal: true,
                motionVideo: motionTuple,
                placeOverride: placeOverride
            )
        }
        return try await Attachments.shared.addVideo(
            raw,
            name: item.primary.name,
            mime: item.primary.mime,
            vaultId: vaultId,
            model: model,
            placeOverride: placeOverride
        )
    }

    private func applyMetadata(
        to block: JSONValue,
        meta: PhotoImport.TakeoutMeta?
    ) -> (block: JSONValue, reconciledTaken: String?) {
        var updated = block
        var attrs = updated["attrs"]?.objectValue ?? [:]
        let exifTaken = attrs["taken"]?.stringValue
        let reconciledTaken = PhotoImport.takenFrom(file: exifTaken, record: meta?.taken)
        if let reconciledTaken {
            attrs["taken"] = .string(reconciledTaken)
        }
        if meta?.favorite == true {
            attrs["favorite"] = .bool(true)
        }
        updated["attrs"] = .object(attrs)
        return (updated, reconciledTaken)
    }

    private func resolveAlbumTag(
        named album: String,
        in vaultId: String,
        cache: inout [String: String],
        undoGroup: String?,
        shouldLog: Bool
    ) async -> String? {
        let key = album.lowercased()
        if let existingId = cache[key] { return existingId }
        guard let createdTag = try? await model.repo.createTag(
            title: album,
            vaultId: vaultId,
            group: undoGroup,
            log: shouldLog,
            notify: false
        ) else {
            return nil
        }
        cache[key] = createdTag.id
        return createdTag.id
    }
}
