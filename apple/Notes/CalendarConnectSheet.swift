import NotesKit
import SwiftUI
import UniformTypeIdentifiers

private let calendarLinksMetaKey = "calendar:links"

@MainActor
enum CalendarSyncEngine {
    static func readLocalLinks(model: AppModel) async -> [CalendarImport.LinkedCalendarSource] {
        (try? await model.repo.meta(calendarLinksMetaKey, as: [CalendarImport.LinkedCalendarSource].self)) ?? []
    }

    static func writeLocalLinks(model: AppModel, links: [CalendarImport.LinkedCalendarSource]) async {
        try? await model.repo.setMeta(calendarLinksMetaKey, links)
    }

    static func syncLinksRegistry(model: AppModel) async -> [CalendarImport.LinkedCalendarSource] {
        let local = await readLocalLinks(model: model)
        let api = model.api
        async let gcalRemote = api.fetchIntegrationSyncedLinks(provider: "google_calendar")
        async let icsRemote = api.fetchIntegrationSyncedLinks(provider: "ics")
        let g = await gcalRemote
        let i = await icsRemote
        guard g != nil || i != nil else { return local }
        let res = CalendarImport.reconcileLinks(local: local, remote: (g ?? []) + (i ?? []))
        if res.changed { await writeLocalLinks(model: model, links: res.next) }
        for item in res.pushToServer {
            await model.api.upsertIntegrationSyncedLink(
                provider: item.provider,
                sourceId: item.id,
                sourceType: item.provider == "ics" ? "feed" : "calendar",
                title: item.title,
                vaultId: item.vaultId,
                lastSyncedAt: item.lastSyncedAt,
                meta: ["sourceKey": .string(item.sourceKey)]
            )
        }
        return res.next
    }

    static func applyEvents(
        model: AppModel,
        vaultId: String,
        sourceId: String,
        calendarName: String,
        events: [CalendarImport.Event]
    ) async throws -> (added: Int, updated: Int, removed: Int) {
        guard let vault = model.vault(vaultId),
              !vault.isWithheld,
              !model.lockedVaults.contains(vault.id),
              vault.canPost else {
            throw IntegrationAPIError(message: "Unlock “\(model.vault(vaultId)?.name ?? "the destination space")” first.")
        }
        var tagCache: [String: String] = [:]
        let tagIds = await resolveImportTagIds(model: model, vaultId: vaultId, names: [calendarName], cache: &tagCache, group: nil, undoable: false)
        let meAuthor = model.account.map { CardAuthor(id: $0.id, name: $0.name, picture: $0.picture) }
        var added = 0
        var updated = 0
        var removed = 0

        for ev in events {
            let cid = CalendarImport.eventCardId(vaultId: vaultId, sourceId: sourceId, eventUid: ev.uid)
            let kept = (try? await model.repo.isKept(cid)) == true
            if ev.cancelled {
                if kept {
                    _ = try await model.repo.update(cid, auto: true, undoable: false, notify: false) { card in
                        card.deleted = true
                    }
                    removed += 1
                }
                continue
            }
            if ev.startDate.isEmpty { continue }
            let due = (!ev.endDate.isEmpty && ev.endDate >= ev.startDate) ? ev.endDate : ev.startDate
            let start: String? = (!ev.endDate.isEmpty && ev.endDate > ev.startDate) ? ev.startDate : nil
            let dueTime: String? = ev.allDay ? nil : ev.startTime
            let doc = CalendarImport.eventToDoc(ev)

            let titleSnap = ev.summary
            if kept {
                _ = try await model.repo.update(cid, auto: true, undoable: false, notify: false) { card in
                    guard card.type == .todo else { return }
                    card.title = titleSnap
                    card.content = doc
                    card.payload["due"] = .string(due)
                    card.payload["dueTime"] = dueTime.map(JSONValue.string) ?? .null
                    card.payload["start"] = start.map(JSONValue.string) ?? .null
                    if !tagIds.isEmpty {
                        var merged = card.tags
                        for t in tagIds where !merged.contains(t) { merged.append(t) }
                        card.tags = merged
                    }
                }
                updated += 1
            } else {
                var extra: [String: JSONValue] = [:]
                if let meAuthor { extra["author"] = meAuthor.json }
                _ = try await model.repo.createTodo(
                    id: cid,
                    title: titleSnap,
                    due: due,
                    dueTime: dueTime,
                    start: start,
                    content: doc,
                    tags: tagIds,
                    vaultId: vaultId,
                    done: false,
                    createdAt: ev.createdAt,
                    extra: extra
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
        let events: [CalendarImport.Event] = if source.provider == "google_calendar" {
            try await model.api.pullGoogleCalendarEvents(calendarId: source.sourceKey)
        } else {
            CalendarImport.parseIcs(try await model.api.fetchIcsFeed(url: source.sourceKey), fallbackName: source.title).events
        }
        return try await applyEvents(model: model, vaultId: source.vaultId, sourceId: source.id, calendarName: source.title, events: events)
    }
}

/// Desktop-first background Google Calendar & `.ics` auto-sync coordinator on macOS (`mac_desktop`, priority 30).
@MainActor
final class CalendarAutoSyncService {
    private var accountId: String = ""
    private weak var boundModel: AppModel?
    private var loopTask: Task<Void, Never>?
    private var activeDeviceId: String?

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
        self.accountId = accountId
        self.boundModel = model
        guard !accountId.isEmpty else { return }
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
        #endif
    }

    func stop() {
        loopTask?.cancel()
        loopTask = nil
        if let devId = activeDeviceId, let api = boundModel?.api {
            activeDeviceId = nil
            Task { await api.releaseIntegrationSyncLease(provider: "google_calendar", deviceId: devId) }
        } else {
            activeDeviceId = nil
        }
        accountId = ""
        boundModel = nil
    }

    private func runPass(model: AppModel, deviceId: String, expectedAccount: String) async {
        guard self.accountId == expectedAccount else { return }
        let links = await CalendarSyncEngine.syncLinksRegistry(model: model)
        guard self.accountId == expectedAccount, !links.isEmpty else { return }
        guard let lease = await model.api.claimIntegrationSyncLease(provider: "google_calendar", deviceId: deviceId, platform: Self.platformName),
              self.accountId == expectedAccount,
              lease.isLeader else { return }
        var updatedLinks = links
        for idx in updatedLinks.indices {
            guard self.accountId == expectedAccount else { return }
            let src = updatedLinks[idx]
            guard let vault = model.vault(src.vaultId), !vault.isWithheld, !model.lockedVaults.contains(vault.id), vault.canPost else {
                continue
            }
            if (try? await CalendarSyncEngine.syncSource(model: model, source: src)) != nil {
                guard self.accountId == expectedAccount else { return }
                let now = Int64(Date().timeIntervalSince1970 * 1000)
                let next = CalendarImport.LinkedCalendarSource(
                    id: src.id, provider: src.provider, sourceKey: src.sourceKey, title: src.title, vaultId: src.vaultId, lastSyncedAt: now, updatedAt: now
                )
                updatedLinks[idx] = next
                await CalendarSyncEngine.writeLocalLinks(model: model, links: updatedLinks)
                await model.api.upsertIntegrationSyncedLink(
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
                                    .disabled(busyId != nil)
                                Button("Unlink", role: .destructive) {
                                    Task {
                                        links.removeAll { $0.id == link.id }
                                        await CalendarSyncEngine.writeLocalLinks(model: model, links: links)
                                        await model.api.deleteIntegrationSyncedLink(provider: link.provider, sourceId: link.id)
                                    }
                                }
                                .buttonStyle(.plain)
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
                                    .buttonStyle(.borderedProminent)
                                Button("I finished signing in") { Task { await reload() } }
                                    .buttonStyle(.bordered)
                            }
                        }
                    } else {
                        Section {
                            HStack {
                                LabeledContent("Account", value: status?.email ?? "Connected")
                                Spacer()
                                Button("Disconnect", role: .destructive) {
                                    Task {
                                        do {
                                            try await model.api.disconnectGoogleCalendar()
                                            await reload()
                                        } catch {
                                            errorMessage = error.localizedDescription
                                        }
                                    }
                                }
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
                                    .disabled(busyId != nil || destVaultId == nil)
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
                                .buttonStyle(.borderedProminent)
                                .disabled(icsUrl.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || destVaultId == nil || busyId != nil)
                            Button("Import .ics file") { pickingIcs = true }
                                .buttonStyle(.bordered)
                                .disabled(destVaultId == nil || busyId != nil)
                        }
                    }
                }
            }
            .themedForm()
            .navigationTitle("Google Calendar & .ics")
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Close") { dismiss() }
                }
            }
        }
        #if os(macOS)
        .frame(minWidth: 520, minHeight: 480)
        #endif
        .fileImporter(isPresented: $pickingIcs, allowedContentTypes: [UTType(filenameExtension: "ics") ?? .plainText, .plainText, .item]) { result in
            guard case .success(let url) = result else { return }
            importLocalIcs(url)
        }
        .task {
            if destVaultId == nil { destVaultId = writableVaults.first?.id }
            await reload()
        }
    }

    private func reload() async {
        loading = true
        errorMessage = nil
        do {
            let st = try await model.api.googleCalendarStatus()
            status = st
            links = await CalendarSyncEngine.syncLinksRegistry(model: model)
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
        let cleanUrl = raw.replacingOccurrences(of: #"^webcal://"#, with: "https://", options: [.regularExpression, .caseInsensitive])
        let custom = icsName.trimmingCharacters(in: .whitespacesAndNewlines)
        let title = custom.isEmpty ? (URL(string: cleanUrl)?.host() ?? "Calendar feed") : custom
        let sid = CalendarImport.sourceId(kind: "ics", key: cleanUrl)
        icsUrl = ""
        icsName = ""
        syncSource(CalendarImport.LinkedCalendarSource(
            id: sid, provider: "ics", sourceKey: cleanUrl, title: title, vaultId: vid,
            lastSyncedAt: 0, updatedAt: Int64(Date().timeIntervalSince1970 * 1000)
        ))
    }

    private func syncSource(_ source: CalendarImport.LinkedCalendarSource) {
        busyId = source.id
        errorMessage = nil
        Task {
            do {
                let (added, updated, removed) = try await CalendarSyncEngine.syncSource(model: model, source: source)
                let now = Int64(Date().timeIntervalSince1970 * 1000)
                let nextLink = CalendarImport.LinkedCalendarSource(
                    id: source.id, provider: source.provider, sourceKey: source.sourceKey, title: source.title, vaultId: source.vaultId, lastSyncedAt: now, updatedAt: now
                )
                links.removeAll { $0.id == source.id }
                links.insert(nextLink, at: 0)
                await CalendarSyncEngine.writeLocalLinks(model: model, links: links)
                await model.api.upsertIntegrationSyncedLink(
                    provider: nextLink.provider, sourceId: nextLink.id, sourceType: nextLink.provider == "ics" ? "feed" : "calendar",
                    title: nextLink.title, vaultId: nextLink.vaultId, lastSyncedAt: now, meta: ["sourceKey": .string(nextLink.sourceKey)]
                )
                model.say("\(source.title): \(added) added, \(updated) updated" + (removed > 0 ? ", \(removed) cancelled" : ""))
            } catch {
                errorMessage = error.localizedDescription
            }
            busyId = nil
        }
    }

    private func importLocalIcs(_ url: URL) {
        guard let vid = destVaultId else { return }
        busyId = "ics-file"
        errorMessage = nil
        Task {
            do {
                let (name, text) = try await runDetached(priority: .userInitiated) { () throws -> (String, String) in
                    let accessed = url.startAccessingSecurityScopedResource()
                    defer { if accessed { url.stopAccessingSecurityScopedResource() } }
                    let data = try Data(contentsOf: url)
                    guard let s = String(data: data, encoding: .utf8) else {
                        throw IntegrationAPIError(message: "Could not read that .ics file as UTF-8.")
                    }
                    return (url.lastPathComponent, s)
                }
                let parsed = CalendarImport.parseIcs(text, fallbackName: name)
                if parsed.events.isEmpty { throw IntegrationAPIError(message: "No events found in that .ics file.") }
                let sid = CalendarImport.sourceId(kind: "ics", key: "file:\(name)")
                let (added, updated, _) = try await CalendarSyncEngine.applyEvents(
                    model: model, vaultId: vid, sourceId: sid, calendarName: parsed.name, events: parsed.events
                )
                model.say("Imported \(added) added, \(updated) updated from \(parsed.name)")
            } catch {
                errorMessage = error.localizedDescription
            }
            busyId = nil
        }
    }
}
