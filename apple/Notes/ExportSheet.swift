import NotesKit
import SwiftUI
import UniformTypeIdentifiers
#if os(macOS)
import AppKit
#else
import UIKit
#endif

private let driveAutoBackupPrefix = "notes.drive.autoBackup."

/// Desktop-first daily automatic Google Drive backup coordinator on macOS (`mac_desktop`, priority 30).
/// Always excludes PIN-locked and E2E-encrypted spaces so private plaintext never touches the server.
@MainActor
final class DriveAutoBackupService {
    private var accountId: String = ""
    private weak var boundModel: AppModel?
    private var activeAPI: ServerAPI?
    #if os(macOS)
    private var loopTask: Task<Void, Never>?
    private var inFlight = false
    private var tooLargeForSession = false
    #endif

    static func isEnabled(for accountId: String) -> Bool {
        guard !accountId.isEmpty else { return false }
        return UserDefaults.standard.bool(forKey: AppBuild.kept("\(driveAutoBackupPrefix)\(accountId)"))
    }

    static func setEnabled(_ enabled: Bool, for accountId: String) {
        guard !accountId.isEmpty else { return }
        UserDefaults.standard.set(enabled, forKey: AppBuild.kept("\(driveAutoBackupPrefix)\(accountId)"))
    }

    static func forget(accountId: String) {
        guard !accountId.isEmpty else { return }
        UserDefaults.standard.removeObject(forKey: AppBuild.kept("\(driveAutoBackupPrefix)\(accountId)"))
    }

    #if os(macOS)
    private static func stableDeviceId() -> String {
        let key = "notes.drivebackup.deviceId"
        if let existing = UserDefaults.standard.string(forKey: key), !existing.isEmpty { return existing }
        let fresh = "mac-\(UUID().uuidString.lowercased())"
        UserDefaults.standard.set(fresh, forKey: key)
        return fresh
    }
    #endif

    func load(accountId: String, model: AppModel) {
        if self.accountId == accountId && self.boundModel === model { return }
        stop()
        guard !accountId.isEmpty else { return }
        self.accountId = accountId
        self.boundModel = model
        self.activeAPI = model.api
        #if os(macOS)
        startLoop(accountId: accountId)
        #endif
    }

    func wake() {
        #if os(macOS)
        guard !accountId.isEmpty, let model = boundModel else { return }
        let devId = Self.stableDeviceId()
        let targetAccount = accountId
        Task { [weak self] in
            await self?.runPass(model: model, deviceId: devId, expectedAccount: targetAccount)
        }
        #endif
    }

    func stop() {
        #if os(macOS)
        loopTask?.cancel()
        loopTask = nil
        inFlight = false
        tooLargeForSession = false
        #endif
        activeAPI = nil
        accountId = ""
        boundModel = nil
    }

    #if os(macOS)
    private func startLoop(accountId targetAccount: String) {
        let devId = Self.stableDeviceId()
        loopTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(30))
            while !Task.isCancelled {
                guard let self, self.accountId == targetAccount, let m = self.boundModel else { return }
                await self.runPass(model: m, deviceId: devId, expectedAccount: targetAccount)
                try? await Task.sleep(for: .seconds(3600))
            }
        }
    }

    private func runPass(model: AppModel, deviceId: String, expectedAccount: String) async {
        guard !inFlight, !tooLargeForSession else { return }
        guard Self.isEnabled(for: expectedAccount), self.accountId == expectedAccount, !model.viewOnly, let api = activeAPI else { return }
        inFlight = true
        defer { inFlight = false }

        guard let st = try? await api.driveBackupStatus(),
              self.accountId == expectedAccount,
              st.driveConnected else { return }
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        if let last = st.lastBackupAt, nowMs - last < 24 * 60 * 60 * 1000 { return }

        guard let lease = await api.claimIntegrationSyncLease(provider: "drive_backup", deviceId: deviceId, platform: "mac_desktop"),
              lease.isLeader else { return }
        defer {
            Task { await api.releaseIntegrationSyncLease(provider: "drive_backup", deviceId: deviceId) }
        }
        guard self.accountId == expectedAccount else { return }

        // Never upload PIN-locked, E2E-encrypted, withheld, view-once, expired, or foreign-vault shared cards to Google Drive.
        let vaults = model.vaults.filter { !$0.isWithheld && !$0.isPrivate && !$0.isEncrypted && !model.lockedVaults.contains($0.id) }
        let vaultById = Dictionary(uniqueKeysWithValues: vaults.map { ($0.id, $0) })
        let cards = model.cards.filter { card in
            guard let vault = vaultById[card.vaultId] else { return false }
            return !card.sealed && !card.viewOnce && !card.isExpired(chat: vault.chat, now: nowMs)
        }
        guard !cards.isEmpty else { return }
        let data = try? await runDetached(priority: .utility) { try Backup.make(vaults: vaults, cards: cards) }
        guard let data, self.accountId == expectedAccount else { return }
        if data.count > 20 * 1024 * 1024 {
            tooLargeForSession = true
            return
        }
        let filename = "notes-backup-\(DateKey.today()).json"
        do {
            _ = try await api.uploadDriveBackup(jsonData: data, filename: filename)
        } catch let err as IntegrationAPIError where err.status == 413 {
            tooLargeForSession = true
        } catch {
            // Silent background retry on next hourly tick.
        }
    }
    #endif
}

struct ExportSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.dismiss) private var dismiss

    let initialVaultId: String?

    @State private var scope: String
    @State private var includeDoneIcs = false
    @State private var busy: String? = nil
    @State private var progress: String? = nil
    @State private var errorMessage: String?
    @State private var exporting: ExportFile?

    @State private var feed: CalendarFeedStatus?
    @State private var feedError = false
    @State private var feedVaultId: String = ""
    @State private var driveStatus: DriveBackupStatus?
    @State private var driveError = false
    @State private var pendingTempURL: URL?
    @State private var exportTask: Task<Void, Never>?
    #if os(macOS)
    @State private var autoBackup = false
    @State private var autoBackupLoaded = false
    #endif

    init(initialVaultId: String? = nil) {
        self.initialVaultId = initialVaultId
        _scope = State(initialValue: initialVaultId ?? "all")
    }

    private var unlockedVaults: [Vault] {
        model.vaults.filter { !$0.isWithheld && !model.lockedVaults.contains($0.id) }
    }

    private var unencryptedVaults: [Vault] {
        model.vaults.filter { !$0.isWithheld && !$0.isPrivate && !$0.isEncrypted }
    }

    private var scopedCards: [Card] {
        let now = Repository.milliseconds()
        let allowed = model.index.live.filter { !$0.viewOnce && !$0.isExpired(chat: model.vault($0.vaultId)?.chat, now: now) }
        if scope == "all" { return allowed }
        return allowed.filter { $0.vaultId == scope }
    }

    private var scopeLabel: String {
        if scope == "all" { return "All unlocked spaces" }
        return model.vault(scope)?.name ?? "Space"
    }

    private var slug: String {
        let s = scopeLabel.lowercased().replacing(/[^a-z0-9]+/, with: "-").trimmingCharacters(in: CharacterSet(charactersIn: "-"))
        return s.isEmpty ? "notes" : s
    }

    var body: some View {
        NavigationStack {
            Form {
                if let errorMessage {
                    Section { Text(errorMessage).foregroundStyle(.red).font(.callout) }
                }
                if let progress {
                    Section {
                        HStack(spacing: 10) {
                            ProgressView()
                            Text(progress).font(.callout)
                        }
                    }
                }

                Section("Export files") {
                    Picker("Scope", selection: $scope) {
                        Text("All unlocked spaces (\(model.index.live.count))").tag("all")
                        ForEach(unlockedVaults) { v in
                            Text("Space: \(v.name)").tag(v.id)
                        }
                    }
                    .disabled(busy != nil)

                    HStack(spacing: 10) {
                        Button(busy == "md-zip" ? "Bundling…" : "Markdown + Media (.zip)") { exportMarkdownMedia() }
                            .buttonStyle(.borderedProminent)
                            .disabled(busy != nil || scopedCards.isEmpty)
                        Button(busy == "html" ? "Exporting…" : "HTML / Print") { exportHtml() }
                            .buttonStyle(.bordered)
                            .disabled(busy != nil || scopedCards.isEmpty)
                    }

                    HStack(spacing: 10) {
                        Button(busy == "ics" ? "Exporting…" : "Todos (.ics)") { exportIcs() }
                            .buttonStyle(.bordered)
                            .disabled(busy != nil || scopedCards.isEmpty)
                        Toggle("Include completed", isOn: $includeDoneIcs)
                            .disabled(busy != nil)
                    }
                }

                Section {
                    Picker("Feed space", selection: $feedVaultId) {
                        Text("All non-encrypted spaces").tag("")
                        ForEach(unencryptedVaults) { v in
                            Text("\(v.name) only").tag(v.id)
                        }
                    }
                    .disabled(busy != nil)

                    if let feed, feed.enabled, let feedUrl = feed.url, !feedUrl.isEmpty {
                        Text(feedUrl)
                            .font(.caption.monospaced())
                            .textSelection(.enabled)
                            .foregroundStyle(Theme.muted)
                        HStack(spacing: 10) {
                            Button("Copy URL") {
                                copyString(feedUrl)
                                model.say("Calendar feed URL copied")
                            }
                            .buttonStyle(.borderedProminent)
                            Button("Save scope") { enableFeed(rotate: false) }
                                .buttonStyle(.bordered)
                                .disabled(busy != nil)
                            Button("Rotate") { enableFeed(rotate: true) }
                                .buttonStyle(.bordered)
                                .disabled(busy != nil)
                            Button("Disable", role: .destructive) { disableFeed() }
                                .disabled(busy != nil)
                        }
                    } else if feedError {
                        Text("Could not load live calendar feed status while offline.")
                            .font(.callout)
                            .foregroundStyle(Theme.muted)
                    } else if feed == nil {
                        Text("Checking live calendar feed…")
                            .font(.callout)
                            .foregroundStyle(Theme.muted)
                    } else {
                        Button(busy == "feed" ? "Enabling…" : "Enable live .ics feed") { enableFeed(rotate: false) }
                            .buttonStyle(.bordered)
                            .disabled(busy != nil)
                    }
                } header: {
                    Text("Live calendar subscription")
                } footer: {
                    Text("Subscribe to your open dated todos from Apple Calendar or Google Calendar via a private read-only .ics URL. Private and encrypted spaces are never included.")
                }

                Section {
                    #if os(macOS)
                    Toggle("Auto-backup daily on this Mac", isOn: $autoBackup)
                        .onChange(of: autoBackup) { _, on in
                            // Ignore the initial .task sync so opening the sheet doesn't fire a spurious wake().
                            guard autoBackupLoaded else { return }
                            DriveAutoBackupService.setEnabled(on, for: model.accountId)
                            if on { model.driveAutoBackup.wake() }
                        }
                    #endif
                    if let ds = driveStatus {
                        if !ds.driveConnected {
                            Text("Connect Google Drive in Settings → Your data to enable cloud backups.")
                                .font(.callout)
                                .foregroundStyle(Theme.muted)
                        } else if let last = ds.lastBackupAt {
                            Text("Last backed up \(Date(ms: last).formatted(date: .abbreviated, time: .shortened)). Private/encrypted spaces stay local-only.")
                                .font(.callout)
                                .foregroundStyle(Theme.muted)
                        } else {
                            Text("Google Drive is connected. No backup snapshot uploaded yet. Private/encrypted spaces stay local-only.")
                                .font(.callout)
                                .foregroundStyle(Theme.muted)
                        }
                    } else if driveError {
                        Text("Could not check Google Drive status while offline.")
                            .font(.callout)
                            .foregroundStyle(Theme.muted)
                    } else {
                        Text("Checking Google Drive…").font(.callout).foregroundStyle(Theme.muted)
                    }
                    Button(busy == "drive" ? "Uploading…" : "Back up to Google Drive now") { backupToDrive() }
                        .buttonStyle(.bordered)
                        .disabled(busy != nil || driveStatus?.driveConnected != true)
                } header: {
                    Text("Google Drive backup snapshot")
                }
            }
            .themedForm()
            .navigationTitle("Rich export & backup")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close") { dismiss() }
                        .disabled(busy != nil)
                }
            }
        }
        .interactiveDismissDisabled(busy != nil)
        #if os(macOS)
        .frame(minWidth: 540, minHeight: 520)
        #endif
        .fileExporter(
            isPresented: Binding(get: { exporting != nil }, set: { if !$0 { exporting = nil } }),
            document: exporting,
            contentTypes: [exporting?.type ?? .zip],
            defaultFilename: exporting?.name
        ) { result in
            if case .failure(let err) = result {
                errorMessage = err.localizedDescription
            }
            clearExporting()
        } onCancellation: {
            clearExporting()
        }
        .onDisappear {
            exportTask?.cancel()
            exportTask = nil
            clearExporting()
        }
        .onChange(of: model.lockEpoch) { _, _ in
            exportTask?.cancel()
            exportTask = nil
            clearExporting()
        }
        .onChange(of: model.accountId) { _, _ in
            exportTask?.cancel()
            exportTask = nil
            clearExporting()
        }
        .task {
            #if os(macOS)
            autoBackup = DriveAutoBackupService.isEnabled(for: model.accountId)
            autoBackupLoaded = true
            #endif
            let api = model.api
            async let feedReq = api.calendarFeedStatus()
            async let driveReq = api.driveBackupStatus()
            let f = try? await feedReq
            let d = try? await driveReq
            if let f {
                feed = f
                let saved = f.vaultId ?? ""
                feedVaultId = unencryptedVaults.contains(where: { $0.id == saved }) ? saved : ""
                feedError = false
            } else {
                feedError = true
            }
            if let d {
                driveStatus = d
                driveError = false
            } else {
                driveError = true
            }
        }
    }

    private func clearExporting() {
        exporting = nil
        if let tmp = pendingTempURL {
            try? FileManager.default.removeItem(at: tmp)
            pendingTempURL = nil
        }
    }

    private func copyString(_ s: String) {
        #if os(macOS)
        let pb = NSPasteboard.general
        pb.clearContents()
        pb.setString(s, forType: .string)
        #else
        UIPasteboard.general.string = s
        #endif
    }

    private func exportMarkdownMedia() {
        exportTask?.cancel()
        busy = "md-zip"
        progress = "Preparing archive…"
        errorMessage = nil
        let indexSnap = model.index
        let cardsSnap = scopedCards
        let startEpoch = model.lockEpoch
        let startAccount = model.accountId
        let fileName = "\(slug)-markdown-\(DateKey.today()).zip"
        let exportsDir = Attachments.tempMediaDir.appending(path: "exports", directoryHint: .isDirectory)
        try? FileManager.default.createDirectory(at: exportsDir, withIntermediateDirectories: true)
        let tempURL = exportsDir.appendingPathComponent("notes-export-\(UUID().uuidString).zip")
        exportTask = Task {
            let live = cardsSnap.filter { !$0.deleted && !$0.sealed }
            var refs: [RichExport.AssetRef] = []
            var seenIds = Set<String>()
            for card in live {
                for ref in RichExport.markdownAttachments(card) where seenIds.insert(ref.refId).inserted {
                    refs.append(ref)
                }
            }
            do {
                let writer = try RichExport.ZipFileWriter(url: tempURL)
                do {
                    var assetMap: [String: String] = [:]
                    var fetchedByBlob: [String: String] = [:]
                    var usedAssets = Set<String>()
                    for (idx, ref) in refs.enumerated() {
                        guard !Task.isCancelled, model.lockEpoch == startEpoch, model.accountId == startAccount else {
                            throw CancellationError()
                        }
                        if let reused = fetchedByBlob[ref.fetchId] {
                            assetMap[ref.refId] = reused
                            continue
                        }
                        progress = "Bundling media \(idx + 1)/\(refs.count)…"
                        guard let data = await Attachments.shared.data(ref.fetchId, model: model), !data.isEmpty else {
                            continue
                        }
                        let fname = RichExport.nextAssetFilename(for: ref, mime: ref.mime ?? "application/octet-stream", data: data, used: &usedAssets)
                        try await writer.add(path: "assets/\(fname)", data: data)
                        fetchedByBlob[ref.fetchId] = fname
                        assetMap[ref.refId] = fname
                    }
                    guard !Task.isCancelled, model.lockEpoch == startEpoch, model.accountId == startAccount else {
                        throw CancellationError()
                    }
                    progress = "Writing Markdown…"
                    let finalAssetMap = assetMap
                    let mdFiles = await runDetached(priority: .userInitiated) {
                        RichExport.renderMarkdownFiles(index: indexSnap, cards: live, assetMap: finalAssetMap)
                    }
                    guard !Task.isCancelled, model.lockEpoch == startEpoch, model.accountId == startAccount else {
                        throw CancellationError()
                    }
                    for file in mdFiles {
                        guard !Task.isCancelled, model.lockEpoch == startEpoch, model.accountId == startAccount else {
                            throw CancellationError()
                        }
                        try await writer.add(path: file.path, data: file.data)
                    }
                    try await writer.finish()
                    guard !Task.isCancelled, model.lockEpoch == startEpoch, model.accountId == startAccount else {
                        throw CancellationError()
                    }
                    progress = nil
                    busy = nil
                    if let old = pendingTempURL { try? FileManager.default.removeItem(at: old) }
                    pendingTempURL = tempURL
                    exporting = ExportFile(fileURL: tempURL, type: .zip, name: fileName)
                    model.say("Prepared \(live.count) entries and \(fetchedByBlob.count) media files")
                } catch {
                    await writer.close()
                    throw error
                }
            } catch is CancellationError {
                try? FileManager.default.removeItem(at: tempURL)
                progress = nil
                busy = nil
            } catch {
                try? FileManager.default.removeItem(at: tempURL)
                progress = nil
                busy = nil
                errorMessage = error.localizedDescription
            }
        }
    }

    private func exportHtml() {
        busy = "html"
        errorMessage = nil
        let startAccount = model.accountId
        let startEpoch = model.lockEpoch
        let indexSnap = model.index
        let cardsSnap = scopedCards
        let titleSnap = scopeLabel
        let fileName = "\(slug)-\(DateKey.today()).html"
        exportTask?.cancel()
        exportTask = Task {
            defer {
                if model.accountId == startAccount && busy == "html" { busy = nil }
            }
            let html = await runDetached(priority: .userInitiated) {
                RichExport.cardsToPrintableHtml(index: indexSnap, cards: cardsSnap, title: titleSnap)
            }
            guard !Task.isCancelled, model.accountId == startAccount, model.lockEpoch == startEpoch else { return }
            exporting = ExportFile(data: Data(html.utf8), type: .html, name: fileName)
        }
    }

    private func exportIcs() {
        busy = "ics"
        errorMessage = nil
        let startAccount = model.accountId
        let startEpoch = model.lockEpoch
        let indexSnap = model.index
        let cardsSnap = scopedCards
        let titleSnap = scopeLabel
        let doneSnap = includeDoneIcs
        let fileName = "\(slug)-todos-\(DateKey.today()).ics"
        exportTask?.cancel()
        exportTask = Task {
            defer {
                if model.accountId == startAccount && busy == "ics" { busy = nil }
            }
            let ics = await runDetached(priority: .userInitiated) {
                RichExport.todosToIcs(cards: cardsSnap, calendarName: titleSnap, includeDone: doneSnap, titleOf: indexSnap.titleOf)
            }
            guard !Task.isCancelled, model.accountId == startAccount, model.lockEpoch == startEpoch else { return }
            let icsType = UTType(filenameExtension: "ics") ?? .plainText
            exporting = ExportFile(data: Data(ics.utf8), type: icsType, name: fileName)
        }
    }

    private func enableFeed(rotate: Bool) {
        busy = "feed"
        errorMessage = nil
        let vid = feedVaultId.isEmpty ? nil : feedVaultId
        Task {
            do {
                let next = try await model.api.enableCalendarFeed(vaultId: vid, rotate: rotate)
                feed = next
                model.say(rotate ? "Calendar link rotated" : "Calendar feed updated")
            } catch {
                errorMessage = error.localizedDescription
            }
            busy = nil
        }
    }

    private func disableFeed() {
        busy = "feed"
        errorMessage = nil
        Task {
            do {
                try await model.api.disableCalendarFeed()
                feed = CalendarFeedStatus(enabled: false)
                model.say("Live calendar feed disabled")
            } catch {
                errorMessage = error.localizedDescription
            }
            busy = nil
        }
    }

    private func backupToDrive() {
        busy = "drive"
        errorMessage = nil
        let startAccount = model.accountId
        let startEpoch = model.lockEpoch
        let api = model.api
        let nowMs = Repository.milliseconds()
        // Never upload PIN-locked, E2E-encrypted, withheld, view-once, expired, or foreign-vault shared cards to Google Drive.
        let vaults = model.vaults.filter { !$0.isWithheld && !$0.isPrivate && !$0.isEncrypted && !model.lockedVaults.contains($0.id) }
        let vaultById = Dictionary(uniqueKeysWithValues: vaults.map { ($0.id, $0) })
        let cards = model.cards.filter { card in
            guard let vault = vaultById[card.vaultId] else { return false }
            return !card.sealed && !card.viewOnce && !card.isExpired(chat: vault.chat, now: nowMs)
        }
        exportTask?.cancel()
        exportTask = Task {
            defer {
                if model.accountId == startAccount && busy == "drive" { busy = nil }
            }
            do {
                let data = try await runDetached(priority: .userInitiated) { try Backup.make(vaults: vaults, cards: cards) }
                guard !Task.isCancelled, model.accountId == startAccount, model.lockEpoch == startEpoch else { return }
                let res = try await api.uploadDriveBackup(jsonData: data, filename: "notes-backup-\(DateKey.today()).json")
                guard !Task.isCancelled, model.accountId == startAccount else { return }
                driveStatus = DriveBackupStatus(driveConnected: true, lastBackupAt: res.lastBackupAt, filename: res.filename, bytes: res.bytes, fileId: res.fileId)
                model.say("Backed up \(cards.count) cards to Google Drive")
            } catch {
                if model.accountId == startAccount && !Task.isCancelled {
                    errorMessage = error.localizedDescription
                }
            }
        }
    }
}
