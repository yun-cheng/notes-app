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
    #endif

    static func isEnabled(for accountId: String) -> Bool {
        guard !accountId.isEmpty else { return false }
        return UserDefaults.standard.bool(forKey: "\(driveAutoBackupPrefix)\(accountId)")
    }

    static func setEnabled(_ enabled: Bool, for accountId: String) {
        guard !accountId.isEmpty else { return }
        UserDefaults.standard.set(enabled, forKey: "\(driveAutoBackupPrefix)\(accountId)")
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
        guard Self.isEnabled(for: expectedAccount), self.accountId == expectedAccount, !model.viewOnly, let api = activeAPI else { return }
        guard let st = try? await api.driveBackupStatus(),
              self.accountId == expectedAccount,
              st.driveConnected else { return }
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        if let last = st.lastBackupAt, nowMs - last < 24 * 60 * 60 * 1000 { return }

        guard let lease = await api.claimIntegrationSyncLease(provider: "drive_backup", deviceId: deviceId, platform: "mac_desktop"),
              self.accountId == expectedAccount,
              lease.isLeader else { return }
        defer {
            Task { await api.releaseIntegrationSyncLease(provider: "drive_backup", deviceId: deviceId) }
        }

        // Never upload PIN-locked or E2E-encrypted spaces in plaintext to Google Drive.
        let excluded = model.lockedVaults.union(model.vaults.filter { $0.isPrivate || $0.isEncrypted }.map(\.id))
        let vaults = model.vaults.filter { !excluded.contains($0.id) }
        let cards = model.cards.filter { !excluded.contains($0.vaultId) && !$0.sealed }
        guard !cards.isEmpty else { return }
        let data = try? await runDetached(priority: .utility) { try Backup.make(vaults: vaults, cards: cards) }
        guard let data, let jsonText = String(data: data, encoding: .utf8), self.accountId == expectedAccount else { return }
        let filename = "notes-backup-\(DateKey.today()).json"
        _ = try? await api.uploadDriveBackup(jsonText: jsonText, filename: filename)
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
    @State private var feedVaultId: String = ""
    @State private var driveStatus: DriveBackupStatus?
    #if os(macOS)
    @State private var autoBackup = false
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
        if scope == "all" { return model.index.live }
        return model.index.live.filter { $0.vaultId == scope }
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
            contentType: exporting?.type ?? .zip,
            defaultFilename: exporting?.name
        ) { result in
            if case .failure(let err) = result {
                errorMessage = err.localizedDescription
            }
            exporting = nil
        }
        .task {
            #if os(macOS)
            autoBackup = DriveAutoBackupService.isEnabled(for: model.accountId)
            #endif
            if let f = try? await model.api.calendarFeedStatus() {
                feed = f
                feedVaultId = f.vaultId ?? ""
            }
            driveStatus = try? await model.api.driveBackupStatus()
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
        busy = "md-zip"
        progress = "Collecting attachments…"
        errorMessage = nil
        let indexSnap = model.index
        let cardsSnap = scopedCards
        let fileName = "\(slug)-markdown-\(DateKey.today()).zip"
        Task {
            var assets: [String: RichExport.AssetData] = [:]
            var refs: [(id: String, name: String?)] = []
            var seen = Set<String>()
            for card in cardsSnap {
                for r in RichExport.heldAttachments(card) where seen.insert(r.id).inserted {
                    refs.append(r)
                }
            }
            for (idx, r) in refs.enumerated() {
                progress = "Loading media \(idx + 1)/\(refs.count)…"
                if let data = await Attachments.shared.data(r.id, model: model), !data.isEmpty {
                    assets[r.id] = RichExport.AssetData(data: data, name: r.name)
                }
            }
            progress = "Building archive…"
            let assetsSnap = assets
            let res = await runDetached(priority: .userInitiated) {
                RichExport.markdownMediaZip(index: indexSnap, cards: cardsSnap, assets: assetsSnap)
            }
            progress = nil
            busy = nil
            exporting = ExportFile(data: res.zipData, type: .zip, name: fileName)
            model.say("Prepared \(res.cardCount) entries and \(res.assetCount) media files")
        }
    }

    private func exportHtml() {
        busy = "html"
        errorMessage = nil
        let indexSnap = model.index
        let cardsSnap = scopedCards
        let titleSnap = scopeLabel
        let fileName = "\(slug)-\(DateKey.today()).html"
        Task {
            let html = await runDetached(priority: .userInitiated) {
                RichExport.cardsToPrintableHtml(index: indexSnap, cards: cardsSnap, title: titleSnap)
            }
            busy = nil
            exporting = ExportFile(data: Data(html.utf8), type: .html, name: fileName)
        }
    }

    private func exportIcs() {
        busy = "ics"
        errorMessage = nil
        let cardsSnap = scopedCards
        let titleSnap = scopeLabel
        let doneSnap = includeDoneIcs
        let fileName = "\(slug)-todos-\(DateKey.today()).ics"
        Task {
            let ics = await runDetached(priority: .userInitiated) {
                RichExport.todosToIcs(cards: cardsSnap, calendarName: titleSnap, includeDone: doneSnap)
            }
            busy = nil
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
        // Never upload PIN-locked or E2E-encrypted spaces in plaintext to Google Drive.
        let excluded = model.lockedVaults.union(model.vaults.filter { $0.isPrivate || $0.isEncrypted }.map(\.id))
        let vaults = model.vaults.filter { !excluded.contains($0.id) }
        let cards = model.cards.filter { !excluded.contains($0.vaultId) && !$0.sealed }
        Task {
            do {
                let data = try await runDetached(priority: .userInitiated) { try Backup.make(vaults: vaults, cards: cards) }
                guard let jsonText = String(data: data, encoding: .utf8) else {
                    throw IntegrationAPIError(message: "Could not encode backup JSON.")
                }
                let res = try await model.api.uploadDriveBackup(jsonText: jsonText, filename: "notes-backup-\(DateKey.today()).json")
                driveStatus = DriveBackupStatus(driveConnected: true, lastBackupAt: res.lastBackupAt, filename: res.filename, bytes: res.bytes, fileId: res.fileId)
                model.say("Backed up \(cards.count) cards to Google Drive")
            } catch {
                errorMessage = error.localizedDescription
            }
            busy = nil
        }
    }
}
