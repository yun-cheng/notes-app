import NotesKit
import SwiftUI
import UniformTypeIdentifiers

/// 4-stage bulk photo/video importer supporting Google Takeout, iCloud Photos, and local folders.
struct PhotoLibraryImportSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(WindowState.self) private var window
    @Environment(\.dismiss) private var dismiss

    var initialVaultId: String? = nil

    enum Stage { case source, review, importing, done }

    private struct ExistingCheckKey: Equatable {
        let vaultId: String?
        let indexVersion: Int
        let planVersion: Int
    }

    private struct ExistingKeys {
        let vaultId: String
        let indexVersion: Int
        let keys: Set<String>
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

    /// The import keys already in a space, as of one index version; nil until worked out.
    @State private var existingKeys: ExistingKeys?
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
            // Running tasks release security-scoped URLs after cancelling so in-flight reads don't lose access.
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
                    .prominentOnAccent()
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
                .segmentedAccentTint()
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
                        .prominentOnAccent()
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
                existingKeys = nil
                alreadyDone = 0
                return
            }
            if existingKeys?.vaultId != vaultId {
                alreadyDone = 0
            }
            let liveCards = model.index.live
            let items = plan.items
            let computed = await runDetached(priority: .userInitiated) {
                let keys = Self.collectLiveKeys(in: vaultId, from: liveCards)
                let count = Self.countAlreadyImported(items: items, keys: keys)
                return (keys: keys, count: count)
            }
            guard !Task.isCancelled else { return }
            existingKeys = ExistingKeys(vaultId: vaultId, indexVersion: key.indexVersion, keys: computed.keys)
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
                            window.page = .photos(StreamFilter(vaultId: vid))
                            dismiss()
                        }
                        .prominentOnAccent()
                    }
                }
            }
        }
        .formStyle(.grouped)
    }

    // MARK: - Scanning & Importing

    private var resolvedExistingVaultId: String? {
        guard !createNewSpace else { return nil }
        let id = targetVaultId.isEmpty ? writableVaults.first?.id : targetVaultId
        return id.flatMap { picked in writableVaults.contains(where: { $0.id == picked }) ? picked : nil }
    }

    private var existingCheckKey: ExistingCheckKey {
        // Subscribe to `index` (`indexVersion` is @ObservationIgnored) so `.task(id:)` re-runs on index updates.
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
            let built: (plan: PhotoImport.Plan, map: [String: ImportFileSource], error: String?) = await runDetached {
                var refs: [PhotoImport.SourceRef] = []
                var map: [String: ImportFileSource] = [:]
                var counter = 0

                do {
                    try ImportFileSource.walk(urls: urls) { file in
                        counter += 1
                        let id = "src-\(counter)"
                        refs.append(PhotoImport.SourceRef(id: id, path: file.path, name: file.name, size: file.size))
                        map[id] = file.source
                    }
                } catch is CancellationError {
                    return (PhotoImport.Plan(), [:], nil)
                } catch {
                    return (PhotoImport.Plan(), [:], error.localizedDescription)
                }
                if Task.isCancelled { return (PhotoImport.Plan(), [:], nil) }

                let plan = PhotoImport.buildPlan(files: refs) { ref in
                    guard !Task.isCancelled else { return nil }
                    return map[ref.id]?.readUTF8(maxBytes: 4 * 1024 * 1024)
                }
                return (plan, map, nil)
            }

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
                existingKeys = nil
                alreadyDone = 0
                sourcesById = built.map
                stage = .review
            }
        }
    }

    private func loadBytes(_ ref: PhotoImport.SourceRef) async -> Data? {
        guard let src = sourcesById[ref.id] else { return nil }
        return await runDetached { try? src.read() }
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
            let shouldLog = (items.count + newAlbumCount) <= Repository.logLimit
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
        if let existingKeys, existingKeys.vaultId == vaultId, existingKeys.indexVersion == model.indexVersion {
            return existingKeys.keys
        }
        let liveCards = model.index.live
        return await runDetached(priority: .userInitiated) {
            Self.collectLiveKeys(in: vaultId, from: liveCards)
        }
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
                undoable: context.shouldLog,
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
            undoable: shouldLog,
            notify: false
        ) else {
            return nil
        }
        cache[key] = createdTag.id
        return createdTag.id
    }
}
