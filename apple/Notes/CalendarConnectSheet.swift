import NotesKit
import SwiftUI
import UniformTypeIdentifiers

private let calendarLinksMetaKey = "calendar:links"
private let maxLocalIcsBytes = 10 * 1024 * 1024

@MainActor
enum CalendarSyncEngine {
    static func readLocalLinks(repo: Repository) async -> [CalendarImport.LinkedCalendarSource] {
        (try? await repo.meta(calendarLinksMetaKey, as: [CalendarImport.LinkedCalendarSource].self)) ?? []
    }

    static func writeLocalLinks(repo: Repository, links: [CalendarImport.LinkedCalendarSource]) async {
        try? await repo.setMeta(calendarLinksMetaKey, links)
    }

    static func syncLinksRegistry(model: AppModel) async -> [CalendarImport.LinkedCalendarSource] {
        let repo = model.repo
        let api = model.api
        let local = await readLocalLinks(repo: repo)
        async let gcalRemote = api.fetchIntegrationSyncedLinks(provider: "google_calendar")
        async let icsRemote = api.fetchIntegrationSyncedLinks(provider: "ics")
        let g = await gcalRemote
        let i = await icsRemote
        guard g != nil || i != nil else { return local }

        let localGcal = local.filter { $0.provider == "google_calendar" }
        let localIcs = local.filter { $0.provider == "ics" }
        let gRes = g.map { CalendarImport.reconcileLinks(local: localGcal, remote: $0) }
            ?? CalendarImport.CalendarReconcileResult(next: localGcal, changed: false, pushToServer: [])
        let iRes = i.map { CalendarImport.reconcileLinks(local: localIcs, remote: $0) }
            ?? CalendarImport.CalendarReconcileResult(next: localIcs, changed: false, pushToServer: [])

        let merged = (gRes.next + iRes.next).sorted { max($0.updatedAt, $0.lastSyncedAt) > max($1.updatedAt, $1.lastSyncedAt) }
        if gRes.changed || iRes.changed { await writeLocalLinks(repo: repo, links: merged) }
        for item in gRes.pushToServer + iRes.pushToServer {
            await api.upsertIntegrationSyncedLink(
                provider: item.provider,
                sourceId: item.id,
                sourceType: item.provider == "ics" ? "feed" : "calendar",
                title: item.title,
                vaultId: item.vaultId,
                lastSyncedAt: item.lastSyncedAt,
                meta: ["sourceKey": .string(item.sourceKey)]
            )
        }
        return merged
    }

    static func applyEvents(
        model: AppModel,
        vaultId: String,
        sourceId: String,
        calendarName: String,
        events: [CalendarImport.Event]
    ) async throws -> (added: Int, updated: Int, removed: Int) {
        guard !model.viewOnly else {
            throw IntegrationAPIError(message: "This device is in view-only mode.")
        }
        guard let vault = model.vault(vaultId),
              !vault.isWithheld,
              !model.lockedVaults.contains(vault.id),
              vault.canPost else {
            throw IntegrationAPIError(message: "Unlock “\(model.vault(vaultId)?.name ?? "the destination space")” first.")
        }
        let repo = model.repo
        var cachedTagIds: [String]? = nil
        func ensureTagIds() async -> [String] {
            if let cachedTagIds { return cachedTagIds }
            var tagCache: [String: String] = [:]
            let resolved = await resolveImportTagIds(
                model: model, vaultId: vaultId, names: [calendarName], cache: &tagCache, group: nil, undoable: false
            )
            cachedTagIds = resolved
            return resolved
        }

        let vaultAuthor = model.author(forVault: vaultId)
        var added = 0
        var updated = 0
        var removed = 0

        for ev in events {
            let cid = CalendarImport.eventCardId(vaultId: vaultId, sourceId: sourceId, eventUid: ev.uid)
            let existing = try? await repo.card(cid)
            if existing?.sealed == true { continue }

            if ev.cancelled {
                if let existing, !existing.deleted {
                    _ = try await repo.update(cid, auto: true, undoable: false, notify: false) { card in
                        card.deleted = true
                    }
                    removed += 1
                }
                continue
            }
            if ev.startDate.isEmpty { continue }
            // Never resurrect a card the user already trashed in Notes.
            if existing?.deleted == true { continue }

            let due = (!ev.endDate.isEmpty && ev.endDate >= ev.startDate) ? ev.endDate : ev.startDate
            let start: String? = (!ev.endDate.isEmpty && ev.endDate > ev.startDate) ? ev.startDate : nil
            let dueTime: String? = ev.allDay ? nil : ev.startTime
            let doc = CalendarImport.eventToDoc(ev)
            let tagIds = await ensureTagIds()
            let titleSnap = ev.summary

            if let existing {
                guard existing.type == .todo else { continue }
                let after = try await repo.update(cid, auto: true, undoable: false, notify: false) { card in
                    guard card.type == .todo else { return }
                    card.title = titleSnap
                    card.content = doc
                    card.payload["due"] = .string(due)
                    if let dueTime { card.payload["dueTime"] = .string(dueTime) }
                    else { card.payload.removeValue(forKey: "dueTime") }
                    if let start { card.payload["start"] = .string(start) }
                    else { card.payload.removeValue(forKey: "start") }
                    if !tagIds.isEmpty {
                        var merged = card.tags
                        for t in tagIds where !merged.contains(t) { merged.append(t) }
                        card.tags = merged
                    }
                }
                if let after, after.payload != existing.payload {
                    updated += 1
                }
            } else {
                var extra: [String: JSONValue] = [:]
                if let vaultAuthor { extra["author"] = vaultAuthor.json }
                _ = try await repo.createTodo(
                    id: cid,
                    title: titleSnap,
                    due: due,
                    dueTime: dueTime,
                    start: start,
                    content: doc,
                    tags: tagIds,
                    vaultId: vaultId,
                    done: false,
                    extra: extra,
                    auto: true,
                    undoable: false,
                    notify: false
                )
                added += 1
            }
        }
        if added > 0 || updated > 0 || removed > 0 {
            await model.refresh()
            model.sync?.schedule(after: 0)
        }
        return (added, updated, removed)
    }

    static func syncSource(
        model: AppModel,
        source: CalendarImport.LinkedCalendarSource
    ) async throws -> (added: Int, updated: Int, removed: Int) {
        let events: [CalendarImport.Event]
        if source.provider == "google_calendar" {
            events = try await model.api.pullGoogleCalendarEvents(
                calendarId: source.sourceKey,
                timeZone: TimeZone.current.identifier
            )
        } else {
            let rawIcs = try await model.api.fetchIcsFeed(url: source.sourceKey)
            let fallback = source.title
            events = await runDetached(priority: .utility) {
                CalendarImport.parseIcs(rawIcs, fallbackName: fallback).events
            }
        }
        return try await applyEvents(model: model, vaultId: source.vaultId, sourceId: source.id, calendarName: source.title, events: events)
    }
}

/// Desktop-first background Google Calendar & `.ics` auto-sync coordinator on macOS (`mac_desktop`, priority 30).
@MainActor
final class CalendarAutoSyncService {
    private var accountId: String = ""
    private weak var boundModel: AppModel?
    private var activeAPI: ServerAPI?
    private var activeRepo: Repository?
    private var loopTask: Task<Void, Never>?
    private var leaseTask: Task<Void, Never>?
    private var activeDeviceId: String?
    private var hasLinkedSources = false

    private static var platformName: String {
        #if os(macOS)
        return "mac_desktop"
        #else
        return "mobile_app"
        #endif
    }

    private static func stableDeviceId() -> String {
        let key = "notes.calendar.deviceId"
        if let existing = UserDefaults.standard.string(forKey: key), !existing.isEmpty { return existing }
        #if os(macOS)
        let prefix = "mac"
        #else
        let prefix = "ios"
        #endif
        let fresh = "\(prefix)-\(UUID().uuidString.lowercased())"
        UserDefaults.standard.set(fresh, forKey: key)
        return fresh
    }

    func load(accountId: String, model: AppModel) {
        if self.accountId == accountId && self.boundModel === model { return }
        stop()
        guard !accountId.isEmpty else { return }
        self.accountId = accountId
        self.boundModel = model
        self.activeAPI = model.api
        self.activeRepo = model.repo
        #if os(macOS)
        let devId = Self.stableDeviceId()
        activeDeviceId = devId
        let targetAccount = accountId
        loopTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(16))
            while !Task.isCancelled {
                guard let self, self.accountId == targetAccount, let m = self.boundModel else { return }
                await self.runPass(model: m, deviceId: devId, expectedAccount: targetAccount)
                try? await Task.sleep(for: .seconds(600))
            }
        }
        // Keep the 60s mac_desktop lease warm every 25s while this Mac owns calendar auto-sync.
        leaseTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(40))
            while !Task.isCancelled {
                guard let self, self.accountId == targetAccount, let m = self.boundModel, let api = self.activeAPI else { return }
                if self.hasLinkedSources && !m.viewOnly {
                    _ = await api.claimIntegrationSyncLease(provider: "google_calendar", deviceId: devId, platform: Self.platformName)
                }
                try? await Task.sleep(for: .seconds(25))
            }
        }
        #endif
    }

    func stop() {
        loopTask?.cancel()
        loopTask = nil
        leaseTask?.cancel()
        leaseTask = nil
        hasLinkedSources = false
        if let devId = activeDeviceId, let api = activeAPI {
            activeDeviceId = nil
            Task { await api.releaseIntegrationSyncLease(provider: "google_calendar", deviceId: devId) }
        } else {
            activeDeviceId = nil
        }
        activeAPI = nil
        activeRepo = nil
        accountId = ""
        boundModel = nil
    }

    private func runPass(model: AppModel, deviceId: String, expectedAccount: String) async {
        guard self.accountId == expectedAccount, !model.viewOnly else { return }
        let links = await CalendarSyncEngine.syncLinksRegistry(model: model)
        guard self.accountId == expectedAccount else { return }
        hasLinkedSources = !links.isEmpty
        guard !links.isEmpty, let api = activeAPI, let repo = activeRepo else { return }
        guard let lease = await api.claimIntegrationSyncLease(provider: "google_calendar", deviceId: deviceId, platform: Self.platformName),
              self.accountId == expectedAccount,
              lease.isLeader else { return }
        for src in links {
            guard self.accountId == expectedAccount, !model.viewOnly else { return }
            guard let vault = model.vault(src.vaultId), !vault.isWithheld, !model.lockedVaults.contains(vault.id), vault.canPost else {
                continue
            }
            if (try? await CalendarSyncEngine.syncSource(model: model, source: src)) != nil {
                guard self.accountId == expectedAccount else { return }
                // Re-read fresh links so we never overwrite a link added/unlinked in the UI mid-sync.
                var fresh = await CalendarSyncEngine.readLocalLinks(repo: repo)
                guard let idx = fresh.firstIndex(where: { $0.id == src.id }) else { continue }
                let now = Int64(Date().timeIntervalSince1970 * 1000)
                let next = CalendarImport.LinkedCalendarSource(
                    id: src.id, provider: src.provider, sourceKey: src.sourceKey, title: src.title, vaultId: src.vaultId, lastSyncedAt: now, updatedAt: now
                )
                fresh[idx] = next
                await CalendarSyncEngine.writeLocalLinks(repo: repo, links: fresh)
                await api.upsertIntegrationSyncedLink(
                    provider: next.provider, sourceId: next.id, sourceType: next.provider == "ics" ? "feed" : "calendar",
                    title: next.title, vaultId: next.vaultId, lastSyncedAt: now, meta: ["sourceKey": .string(next.sourceKey)]
                )
            }
        }
    }
}

struct CalendarConnectSheet: View {
    @Environment(AppModel.self) private var model
    @Environment(\.openURL) private var openURL
    @Environment(\.dismiss) private var dismiss

    private enum Tab: String, CaseIterable {
        case gcal = "Google Calendar"
        case ics = ".ics Feed / File"
    }

    @State private var tab: Tab = .gcal
    @State private var status: GoogleCalendarStatus?
    @State private var calendars: [GoogleCalendarInfo] = []
    @State private var links: [CalendarImport.LinkedCalendarSource] = []
    @State private var destVaultId: String? = nil
    @State private var icsUrl = ""
    @State private var icsName = ""
    @State private var pickingIcs = false
    @State private var loading = true
    @State private var busyId: String? = nil
    @State private var errorMessage: String?

    private var writableVaults: [Vault] {
        model.vaults.filter { !$0.isWithheld && !model.lockedVaults.contains($0.id) && $0.canPost }
    }

    var body: some View {
        NavigationStack {
            Form {
                if let errorMessage {
                    Section { Text(errorMessage).foregroundStyle(.red).font(.callout) }
                }

                Section {
                    Picker("Source", selection: $tab) {
                        ForEach(Tab.allCases, id: \.self) { t in
                            Text(t.rawValue).tag(t)
                        }
                    }
                    .pickerStyle(.segmented)
                    .segmentedAccentTint()
                    Picker("Sync into", selection: $destVaultId) {
                        ForEach(writableVaults) { v in
                            Text(v.name).tag(Optional(v.id))
                        }
                    }
                }

                if !links.isEmpty {
                    Section("Synced calendars across your devices") {
                        ForEach(links) { link in
                            let spaceName = model.vault(link.vaultId)?.name ?? "Space"
                            HStack {
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(link.title).lineLimit(1)
                                    Text("\(link.provider == "ics" ? ".ics feed" : "Google Calendar") · \(spaceName)")
                                        .font(.caption)
                                        .foregroundStyle(Theme.muted)
                                }
                                Spacer()
                                Button(busyId == link.id ? "Syncing…" : "Sync") { syncSource(link) }
                                    .buttonStyle(.bordered)
                                    .disabled(loading || busyId != nil)
                                Button("Unlink", role: .destructive) {
                                    Task {
                                        let repo = model.repo
                                        var fresh = await CalendarSyncEngine.readLocalLinks(repo: repo)
                                        fresh.removeAll { $0.id == link.id }
                                        links = fresh
                                        await CalendarSyncEngine.writeLocalLinks(repo: repo, links: fresh)
                                        await model.api.deleteIntegrationSyncedLink(provider: link.provider, sourceId: link.id)
                                    }
                                }
                                .buttonStyle(.plain)
                                .disabled(loading || busyId != nil)
                            }
                        }
                    }
                }

                if tab == .gcal {
                    if loading {
                        Section {
                            HStack(spacing: 10) {
                                ProgressView()
                                Text("Checking Google Calendar…")
                            }
                        }
                    } else if status?.configured != true {
                        Section { Text("Google Calendar isn’t configured on this server yet.").foregroundStyle(Theme.muted) }
                    } else if status?.connected != true {
                        Section {
                            Text("Connect Google Calendar to pull events into Calendar, Timeline, and Today and keep them synced across devices.")
                                .font(.callout)
                                .foregroundStyle(Theme.muted)
                            HStack(spacing: 10) {
                                Button("Connect Google Calendar") { startConnect() }
                                    .prominentOnAccent()
                                    .disabled(busyId != nil)
                                Button("I finished signing in") { Task { await reload() } }
                                    .buttonStyle(.bordered)
                                    .disabled(busyId != nil)
                            }
                        }
                    } else {
                        Section {
                            HStack {
                                LabeledContent("Account", value: status?.email ?? "Connected")
                                Spacer()
                                Button(busyId == "disconnect" ? "Disconnecting…" : "Disconnect", role: .destructive) {
                                    busyId = "disconnect"
                                    errorMessage = nil
                                    Task {
                                        do {
                                            try await model.api.disconnectGoogleCalendar()
                                            busyId = nil
                                            await reload()
                                        } catch {
                                            errorMessage = error.localizedDescription
                                            busyId = nil
                                        }
                                    }
                                }
                                .disabled(loading || busyId != nil)
                            }
                        }
                        Section("Calendars") {
                            ForEach(calendars) { cal in
                                HStack {
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(cal.summary + (cal.primary ? " (Primary)" : "")).lineLimit(1)
                                        Text(cal.timeZone ?? cal.id).font(.caption).foregroundStyle(Theme.muted).lineLimit(1)
                                    }
                                    Spacer()
                                    Button("Sync") {
                                        guard let vid = destVaultId else { return }
                                        let sid = CalendarImport.sourceId(kind: "gcal", key: cal.id)
                                        syncSource(CalendarImport.LinkedCalendarSource(
                                            id: sid, provider: "google_calendar", sourceKey: cal.id, title: cal.summary, vaultId: vid,
                                            lastSyncedAt: 0, updatedAt: Int64(Date().timeIntervalSince1970 * 1000)
                                        ))
                                    }
                                    .buttonStyle(.bordered)
                                    .disabled(loading || busyId != nil || destVaultId == nil)
                                }
                            }
                        }
                    }
                } else {
                    Section("Subscribe to a calendar URL") {
                        TextField("https://… or webcal://…", text: $icsUrl)
                        TextField("Calendar name (optional)", text: $icsName)
                        HStack(spacing: 10) {
                            Button("Subscribe & sync") { subscribeIcs() }
                                .prominentOnAccent()
                                .disabled(loading || icsUrl.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || destVaultId == nil || busyId != nil)
                            Button("Import .ics file") { pickingIcs = true }
                                .buttonStyle(.bordered)
                                .disabled(loading || destVaultId == nil || busyId != nil)
                        }
                    }
                }
            }
            .themedForm()
            .navigationTitle("Google Calendar & .ics")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close") { dismiss() }
                        .disabled(busyId != nil)
                }
            }
        }
        .interactiveDismissDisabled(busyId != nil)
        #if os(macOS)
        .frame(minWidth: 520, minHeight: 480)
        #endif
        .fileImporter(isPresented: $pickingIcs, allowedContentTypes: [UTType(filenameExtension: "ics") ?? .plainText, .plainText, .item]) { result in
            guard case .success(let url) = result else { return }
            importLocalIcs(url)
        }
        .onChange(of: writableVaults.map(\.id)) { _, ids in
            if let cur = destVaultId, !ids.contains(cur) { destVaultId = ids.first }
            else if destVaultId == nil { destVaultId = ids.first }
        }
        .task {
            if destVaultId == nil { destVaultId = writableVaults.first?.id }
            await reload()
        }
    }

    private func reload() async {
        loading = true
        errorMessage = nil
        links = await CalendarSyncEngine.syncLinksRegistry(model: model)
        do {
            let st = try await model.api.googleCalendarStatus()
            status = st
            calendars = st.connected ? ((try? await model.api.listGoogleCalendars()) ?? []) : []
        } catch {
            errorMessage = error.localizedDescription
        }
        loading = false
    }

    private func startConnect() {
        Task {
            do {
                let url = try await model.api.startGoogleCalendarConnectURL()
                openURL(url)
            } catch {
                errorMessage = error.localizedDescription
            }
        }
    }

    private func subscribeIcs() {
        guard let vid = destVaultId else { return }
        let raw = icsUrl.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !raw.isEmpty else { return }
        let cleanUrl = raw.replacingOccurrences(of: #"^webcals?://"#, with: "https://", options: [.regularExpression, .caseInsensitive])
        let custom = icsName.trimmingCharacters(in: .whitespacesAndNewlines)
        let title = custom.isEmpty ? (URL(string: cleanUrl)?.host() ?? "Calendar feed") : custom
        let sid = CalendarImport.sourceId(kind: "ics", key: cleanUrl)
        syncSource(
            CalendarImport.LinkedCalendarSource(
                id: sid, provider: "ics", sourceKey: cleanUrl, title: title, vaultId: vid,
                lastSyncedAt: 0, updatedAt: Int64(Date().timeIntervalSince1970 * 1000)
            ),
            onSuccess: {
                icsUrl = ""
                icsName = ""
            }
        )
    }

    private func syncSource(_ source: CalendarImport.LinkedCalendarSource, onSuccess: (@MainActor () -> Void)? = nil) {
        guard busyId == nil, !model.viewOnly else { return }
        let startAccount = model.accountId
        let repo = model.repo
        let api = model.api
        busyId = source.id
        errorMessage = nil
        Task {
            defer {
                if model.accountId == startAccount && busyId == source.id { busyId = nil }
            }
            do {
                let (added, updated, removed) = try await CalendarSyncEngine.syncSource(model: model, source: source)
                guard model.accountId == startAccount else { return }
                let now = Int64(Date().timeIntervalSince1970 * 1000)
                let nextLink = CalendarImport.LinkedCalendarSource(
                    id: source.id, provider: source.provider, sourceKey: source.sourceKey, title: source.title, vaultId: source.vaultId, lastSyncedAt: now, updatedAt: now
                )
                var fresh = await CalendarSyncEngine.readLocalLinks(repo: repo)
                guard model.accountId == startAccount else { return }
                fresh.removeAll { $0.id == source.id }
                fresh.insert(nextLink, at: 0)
                links = fresh
                await CalendarSyncEngine.writeLocalLinks(repo: repo, links: fresh)
                await api.upsertIntegrationSyncedLink(
                    provider: nextLink.provider, sourceId: nextLink.id, sourceType: nextLink.provider == "ics" ? "feed" : "calendar",
                    title: nextLink.title, vaultId: nextLink.vaultId, lastSyncedAt: now, meta: ["sourceKey": .string(nextLink.sourceKey)]
                )
                guard model.accountId == startAccount else { return }
                onSuccess?()
                var parts: [String] = []
                if added > 0 { parts.append("\(added) added") }
                if updated > 0 { parts.append("\(updated) updated") }
                if removed > 0 { parts.append("\(removed) cancelled") }
                model.say(parts.isEmpty ? "\(source.title) is up to date" : "\(source.title): \(parts.joined(separator: ", "))")
            } catch {
                if model.accountId == startAccount {
                    errorMessage = error.localizedDescription
                }
            }
        }
    }

    private func importLocalIcs(_ url: URL) {
        guard let vid = destVaultId, busyId == nil else { return }
        busyId = "ics-file"
        errorMessage = nil
        Task {
            do {
                let parsed = try await runDetached(priority: .userInitiated) { () throws -> (name: String, parsed: CalendarImport.ParsedIcs) in
                    let accessed = url.startAccessingSecurityScopedResource()
                    defer { if accessed { url.stopAccessingSecurityScopedResource() } }
                    if let size = (try? url.resourceValues(forKeys: [.fileSizeKey]))?.fileSize, size > maxLocalIcsBytes {
                        throw IntegrationAPIError(message: "That .ics file is larger than 10 MB.")
                    }
                    let data = try Data(contentsOf: url)
                    if data.count > maxLocalIcsBytes {
                        throw IntegrationAPIError(message: "That .ics file is larger than 10 MB.")
                    }
                    guard let text = String(data: data, encoding: .utf8) else {
                        throw IntegrationAPIError(message: "Could not read that .ics file as UTF-8.")
                    }
                    let fileName = url.lastPathComponent
                    return (fileName, CalendarImport.parseIcs(text, fallbackName: fileName))
                }
                if parsed.parsed.events.isEmpty { throw IntegrationAPIError(message: "No events found in that .ics file.") }
                let sid = CalendarImport.sourceId(kind: "ics", key: "file:\(parsed.name)")
                let (added, updated, _) = try await CalendarSyncEngine.applyEvents(
                    model: model, vaultId: vid, sourceId: sid, calendarName: parsed.parsed.name, events: parsed.parsed.events
                )
                model.say("Imported \(added) added, \(updated) updated from \(parsed.parsed.name)")
            } catch {
                errorMessage = error.localizedDescription
            }
            busyId = nil
        }
    }
}
